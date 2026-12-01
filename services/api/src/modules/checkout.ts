import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { orderReference } from "../lib/prisma.js";
import { badRequest, conflict, notFound } from "../lib/errors.js";
import { zoneForPoint } from "../lib/geo.js";
import { idempotent } from "../lib/idempotency.js";
import { gate } from "./risk.js";
import { placementEtaFeatures, predictEta } from "../lib/intelligence.js";
import { liveSubscription } from "../lib/subscription-state.js";
import { emit } from "../lib/outbox.js";
import { correlationId } from "../lib/observability.js";
import { spendWallet } from "./wallet.js";
import { InsufficientCreditError } from "../lib/ledger.js";
import {
  DROPOFF_OPTIONS,
  MAX_DROPOFF_NOTE,
  validateDropoff,
  dropoffProblemMessage,
  apportion,
  deliveryTreatmentFor,
  multiStore,
  subscription as sub,
  buildQuote,
  haversineKm,
  isOldEnough,
  type QuoteLine,
  type VatCategory,
} from "@liefero/shared";

const quoteBody = z.object({
  addressId: z.string(),
  promoCode: z.string().optional(),
  tipAmount: z.number().int().min(0).default(0),
  useCredit: z.boolean().default(false),
  fulfilmentMode: z.enum(["ASAP", "SCHEDULED"]).default("ASAP"),
  scheduledFor: z.string().datetime().optional(),
  /** "Leave at the door", "don't ring", plus a free-text note for the courier. */
  dropoff: z
    .object({
      options: z.array(z.enum(DROPOFF_OPTIONS)).max(DROPOFF_OPTIONS.length).default([]),
      note: z.string().trim().max(MAX_DROPOFF_NOTE).optional(),
    })
    .optional(),
});

export default async function checkoutRoutes(app: FastifyInstance) {
  /**
   * Quote and checkout share one code path. The client never supplies a total —
   * it is always recomputed server-side from the cart, because a client-supplied
   * price is a client-supplied discount.
   */
  app.post("/checkout/quote", { preHandler: app.requireAuth }, async (request) => {
    const body = quoteBody.parse(request.body);
    const { quote } = await priceCart(request.userId!, body);
    return quote;
  });

  /**
   * Idempotent: a retry from a flaky connection must not create a second order
   * and a second charge. The client sends an Idempotency-Key header and gets the
   * first response replayed.
   */
  app.post("/checkout", { preHandler: app.requireAuth }, idempotent("checkout", async (request, reply) => {
    const body = quoteBody.parse(request.body);
    const { order, lines, etaMinutes, riskDecision, riskAssessmentId } = await placeOrder(request.userId!, body, { kind: "CART" });

    reply.code(201);
    return {
      orderId: order.id,
      reference: order.reference,
      status: order.status,
      grandTotal: order.grandTotal,
      etaMinutes,
      // Non-perishable retail keeps the 14-day right; food does not. Either way
      // the notice is mandatory (§312g BGB).
      withdrawalNotice: lines.some((l) => l.vatCategory === "GOODS_STANDARD")
        ? "withdrawal.standard"
        : "withdrawal.perishable",
      /** The client now confirms payment with the PSP; SCA may be required. */
      nextAction: "CONFIRM_PAYMENT",
      riskReview: riskDecision === "REVIEW" ? riskAssessmentId : null,
    };
  }));
}

export type CheckoutInput = z.infer<typeof quoteBody>;

/**
 * Where a basket comes from. The customer's live cart, or a fixed list of
 * items — a recurring order's template, a group order's combined basket. The
 * fixed kind never reads or clears the customer's cart: a Tuesday grocery run
 * must not wipe what they were in the middle of choosing.
 */
export type Basket =
  | { kind: "CART" }
  | {
      kind: "ITEMS";
      merchantId: string;
      items: { productId: string; quantity: number; optionIds: string[]; note?: string | null }[];
      source: "RECURRING" | "GROUP";
      sourceId: string;
    };

/**
 * Place an order: every gate, the price recomputed server-side, credit spent
 * in the same transaction. Shared by checkout, recurring orders and group
 * orders so there is exactly one implementation of the rules.
 */
export async function placeOrder(
  userId: string,
  body: CheckoutInput,
  basket: Basket,
  options: {
    /**
     * What this customer is actually paying, when it is not the whole order.
     * A group host pays only their share; scoring them on everyone's food
     * would block hosts for being generous with invitations.
     */
    riskAmountCents?: number;
  } = {},
) {

    // One active order at a time. Concurrent orders make dispatch, support and
    // the cancellation policy ambiguous for very little upside.
    const active = await prisma.order.count({
      where: {
        userId,
        status: { in: ["PENDING_PAYMENT", "AWAITING_MERCHANT", "PREPARING", "AWAITING_COURIER", "OUT_FOR_DELIVERY"] },
      },
    });
    if (active > 0) {
      throw conflict("ACTIVE_ORDER_EXISTS", "You already have an order in progress.");
    }

    const { quote, cart, address, lines, user, merchant, subscriptionSavings, storeIds } = await priceCart(userId, body, basket);
    const isMultiStore = storeIds.length > 1;

    // --- LMIV hard gate. Cheaper to lose the order than to take a Bußgeld.
    const incomplete = cart.items.filter(
      (i) => isFood(i.product.vatCategory) && !i.product.allergenDataComplete,
    );
    if (incomplete.length > 0) {
      throw badRequest(
        "ALLERGEN_DATA_INCOMPLETE",
        "Mandatory allergen information is missing for one or more items and they cannot be sold.",
        { productIds: incomplete.map((i) => i.productId) },
      );
    }

    // --- JuSchG pre-gate. The binding check is still the courier's ID check.
    if (quote.requiredAge != null) {
      if (!user.dateOfBirth) {
        throw badRequest("DOB_REQUIRED", "This basket contains age-restricted items. Add your date of birth to continue.", {
          requiredAge: quote.requiredAge,
        });
      }
      if (!isOldEnough(user.dateOfBirth, quote.requiredAge)) {
        throw badRequest("AGE_RESTRICTED", "You do not meet the minimum age for one or more items.", {
          requiredAge: quote.requiredAge,
        });
      }
    }

    if (body.fulfilmentMode === "SCHEDULED" && !body.scheduledFor) {
      throw badRequest("SLOT_REQUIRED", "Pick a delivery slot.");
    }

    // Delivery instructions. Cash is checked again when the payment method is
    // chosen; here the age rule already applies.
    const dropoff = validateDropoff({
      options: body.dropoff?.options ?? [],
      note: body.dropoff?.note ?? null,
      requiredAge: quote.requiredAge,
      cashPayment: false,
    });
    if (!dropoff.ok) {
      throw badRequest(`DROPOFF_${dropoff.problem}`, dropoffProblemMessage(dropoff.problem));
    }

    // Risk gate. A BLOCK stops the order; a REVIEW is allowed through, because
    // holding a hungry customer's dinner behind a manual queue costs more trust
    // than the fraud it prevents. The review case is still opened, and the
    // decision is surfaced so support can see it.
    // "First-order promo" means a promotion that is itself restricted to first
    // orders — not "any promo while no order is in flight". The latter is true of
    // every checkout, since the guard above already rejects a second active
    // order, and it would have scored every loyal customer using a discount code
    // as a farming suspect.
    const firstOrderPromo = body.promoCode
      ? (await prisma.promotion.findUnique({
          where: { code: body.promoCode },
          select: { firstOrderOnly: true },
        }))?.firstOrderOnly === true
      : false;

    const risk = await gate("CHECKOUT", userId, {
      amountCents: options.riskAmountCents ?? quote.grandTotal,
      fullyCreditFunded: quote.creditApplied >= quote.grandTotal && quote.grandTotal > 0,
      promoCode: body.promoCode ?? null,
      firstOrderPromo,
      subjectType: basket.kind === "CART" ? "cart" : basket.source.toLowerCase(),
      subjectId: basket.kind === "CART" ? cart.id! : basket.sourceId,
    });

    if (risk.assessment.decision === "BLOCK") {
      throw badRequest(
        "RISK_BLOCKED",
        "Wir können diese Bestellung gerade nicht annehmen. Unser Support hilft dir weiter.",
        { assessmentId: risk.assessmentId, canRequestReview: true },
      );
    }

    // The promise and the exact features it came from, frozen together. The
    // model later trains on these same features, never on a recomputed set.
    const etaFeatures = await placementEtaFeatures({
      merchantId: merchant.id,
      merchantVertical: merchant.type,
      merchant: { latitude: merchant.latitude, longitude: merchant.longitude },
      destination: { latitude: address.latitude, longitude: address.longitude },
      cityId: merchant.cityId,
    });
    const etaPrediction = await predictEta(etaFeatures);

    const order = await prisma.$transaction(async (tx) => {
      const created = await tx.order.create({
        data: {
          reference: orderReference(),
          type: "MARKETPLACE",
          status: "PENDING_PAYMENT",
          userId,
          merchantId: cart.merchantId,
          addressId: address.id,
          fulfilmentMode: body.fulfilmentMode,
          scheduledFor: body.scheduledFor ? new Date(body.scheduledFor) : null,
          itemsSubtotal: quote.itemsSubtotal,
          deliveryFee: quote.deliveryFee + quote.smallBasketSurcharge,
          serviceFee: quote.serviceFee,
          depositTotal: quote.depositTotal,
          discountTotal: quote.discountTotal,
          creditApplied: quote.creditApplied,
          tipAmount: quote.tipAmount,
          grandTotal: quote.grandTotal,
          vatBreakdown: quote.vatBreakdown,
          requiredAge: quote.requiredAge,
          etaMinutes: etaPrediction.promised,
          etaFeatures: etaFeatures as never,
          subscriptionSavings: subscriptionSavings ?? undefined,
          multiStore: isMultiStore,
          dropoffOptions: dropoff.options,
          dropoffNote: body.dropoff?.note || null,
          // Each store sells its own goods and must invoice for them; Liefero
          // invoices the delivery (§14 UStG). One combined receipt cannot do.
          invoiceSplit: isMultiStore ? (invoicesFor(cart.items, storeIds, quote) as never) : undefined,
          fulfilments: isMultiStore ? { create: storeIds.map((merchantId) => ({ merchantId })) } : undefined,
          placedAt: new Date(),
          items: {
            create: cart.items.map((item) => ({
              productId: item.productId,
              merchantId: item.product.merchantId,
              nameSnapshot: item.product.name,
              unitPrice: item.product.price,
              quantity: item.quantity,
              vatCategory: item.product.vatCategory,
              depositPerUnit: depositCents(item.product.depositScheme),
              lineTotal:
                (item.product.price + optionsDelta(item)) * item.quantity,
              note: item.note,
              options: {
                create: item.options.map((o) => ({
                  optionId: o.optionId,
                  nameSnapshot: o.option.name,
                  priceDelta: o.option.priceDelta,
                })),
              },
            })),
          },
          events: {
            create: { status: "PENDING_PAYMENT", actorType: "CUSTOMER", actorId: userId },
          },
        },
      });

      // Inside the order's transaction: the order exists with its credit
      // discount only if the credit was actually taken. A concurrent checkout
      // that spent the same balance first makes this throw and the order roll
      // back, rather than both orders getting the discount.
      if (quote.creditApplied > 0) {
        await spendWallet(tx, userId, quote.creditApplied, created.id);
      }

      if (basket.kind === "CART" && cart.id) {
        await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
        await tx.cart.update({ where: { id: cart.id }, data: { merchantId: null, promoCode: null } });
      }

      await emit(
        tx,
        "order.placed",
        {
          userId,
          merchantId: cart.merchantId,
          zoneId: merchant.zoneId,
          itemsSubtotal: quote.itemsSubtotal,
          grandTotal: quote.grandTotal,
          itemCount: cart.items.length,
          fulfilmentMode: body.fulfilmentMode,
          scheduledFor: body.scheduledFor ?? null,
          promisedEtaMinutes: etaPrediction.promised,
        },
        { aggregate: "order", aggregateId: created.id, correlationId: correlationId(), actorType: "CUSTOMER", actorId: userId },
      );

      return created;
    }).catch((error: unknown) => {
      if (error instanceof InsufficientCreditError) {
        throw conflict("CREDIT_CHANGED", "Your balance changed while you were checking out. Please review your order again.");
      }
      throw error;
    });

    return {
      order,
      quote,
      lines,
      etaMinutes: etaPrediction.promised,
      riskDecision: risk.assessment.decision as string,
      riskAssessmentId: risk.assessmentId,
    };
}

export async function priceCart(userId: string, body: CheckoutInput, basket: Basket = { kind: "CART" }) {
  const [user, cart, address] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: userId } }),
    loadBasket(userId, basket),
    prisma.address.findFirst({ where: { id: body.addressId, userId } }),
  ]);

  if (!cart || cart.items.length === 0) throw badRequest("CART_EMPTY", "Your cart is empty.");
  if (!address) throw notFound("Address");
  if (!cart.merchantId) throw badRequest("CART_INVALID", "Cart has no merchant.");

  const merchant = await prisma.merchant.findUniqueOrThrow({
    where: { id: cart.merchantId },
    include: { zone: true },
  });

  // A basket may span two nearby stores (one delivery, one pickup each).
  // Re-checked here, not only when items were added: a store can move, close
  // or be swapped since, and the rule must hold for the basket being bought.
  const storeIds = [...new Set(cart.items.map((i) => i.product.merchantId))];
  const stores = storeIds.length > 1
    ? await prisma.merchant.findMany({
        where: { id: { in: storeIds }, status: "ACTIVE" },
        select: { id: true, type: true, latitude: true, longitude: true },
      })
    : [{ id: merchant.id, type: merchant.type, latitude: merchant.latitude, longitude: merchant.longitude }];
  if (storeIds.length > 1) {
    const check = multiStore.validateStores(
      stores.map((m) => ({ merchantId: m.id, type: m.type, latitude: m.latitude, longitude: m.longitude })),
    );
    if (stores.length !== storeIds.length || !check.ok) {
      throw badRequest("MULTI_STORE_INVALID", "These stores can no longer be delivered together.", {
        reason: check.ok ? "STORE_UNAVAILABLE" : check.reason,
      });
    }
  }

  const zone = await zoneForPoint(address.latitude, address.longitude);
  if (!zone) {
    throw badRequest("OUT_OF_ZONE", "We don't deliver to this address yet.");
  }

  // The furthest store sets the distance: the courier has to get from there.
  const distanceKm = Math.max(
    ...stores.map((m) =>
      haversineKm({ latitude: m.latitude, longitude: m.longitude }, { latitude: address.latitude, longitude: address.longitude }),
    ),
  );

  const promotion = body.promoCode
    ? await prisma.promotion.findFirst({
        where: {
          code: body.promoCode,
          isActive: true,
          startsAt: { lte: new Date() },
          endsAt: { gte: new Date() },
          OR: [{ merchantId: null }, { merchantId: merchant.id }],
        },
      })
    : null;

  if (body.promoCode && !promotion) {
    throw badRequest("PROMO_INVALID", "That promo code isn't valid.");
  }
  if (promotion) {
    const used = await prisma.promoRedemption.count({
      where: { promotionId: promotion.id, userId },
    });
    if (used >= promotion.perUserLimit) {
      throw badRequest("PROMO_USED", "You've already used that code.");
    }
    if (promotion.usageLimit != null && promotion.usageCount >= promotion.usageLimit) {
      throw badRequest("PROMO_EXHAUSTED", "That code has reached its limit.");
    }
  }

  const lines: QuoteLine[] = cart.items.map((item) => ({
    productId: item.productId,
    name: item.product.name,
    unitPrice: item.product.price,
    quantity: item.quantity,
    vatCategory: item.product.vatCategory as VatCategory,
    depositScheme: item.product.depositScheme,
    optionsDelta: optionsDelta(item),
    minimumAge: item.product.minimumAge,
  }));

  // Subscriber benefits still apply while a cancellation is pending — the
  // customer keeps what they paid for until the effective date.
  const live = await liveSubscription(userId);
  const benefits = sub.benefitsFor(live?.plan ?? null);
  const zoneThreshold = merchant.zone?.freeDeliveryAbove ?? null;
  const freeDeliveryAbove =
    benefits.freeDeliveryAbove != null && zoneThreshold != null
      ? Math.min(benefits.freeDeliveryAbove, zoneThreshold)
      : benefits.freeDeliveryAbove ?? zoneThreshold;

  // Marketplace orders: the merchant sells the goods and Liefero the delivery,
  // so the fees are Liefero's own standard-rated supply. See vat.ts.
  // Two sellers means the delivery cannot be ancillary to either one's goods:
  // it is Liefero's own supply, standard-rated. See vat.ts.
  const deliveryTreatment = stores.length > 1 ? "SEPARATE_SUPPLY" : deliveryTreatmentFor(merchant.type);

  const deliveryInput = {
    baseFee: multiStore.multiStoreDeliveryFee(merchant.zone?.baseDeliveryFee ?? 349, stores.length),
    distanceKm,
    demandRatio: 1,
    subtotal: 0,
    minimumBasket: merchant.minimumBasket ?? merchant.zone?.minimumBasket ?? 1000,
  };

  const quote = buildQuote({
    lines,
    deliveryTreatment,
    serviceFeeDiscountBps: benefits.serviceFeeDiscountBps,
    delivery: { ...deliveryInput, freeDeliveryAbove },
    promotion: promotion
      ? {
          type: promotion.type as "PERCENTAGE_OFF" | "FIXED_OFF" | "FREE_DELIVERY",
          value: promotion.value,
          maxDiscount: promotion.maxDiscount,
          minimumBasket: promotion.minimumBasket,
        }
      : null,
    // From the buckets, which are what a spend actually draws on. A bucket in
    // debt from a clawback counts as zero rather than reducing the other.
    creditAvailable: body.useCredit
      ? Math.max(0, user.purchasedBalance) + Math.max(0, user.grantedBalance)
      : 0,
    tipAmount: body.tipAmount,
    country: "DE",
  });

  // What Plus saved, against the same basket priced without it. Frozen now —
  // the fee depended on this moment's distance and demand and cannot be
  // reconstructed later for the subscriber's savings report.
  let subscriptionSavings: { deliveryFeeWaived: number; serviceFeeDiscount: number } | null = null;
  if (live) {
    const without = buildQuote({
      lines,
      deliveryTreatment,
      delivery: { ...deliveryInput, freeDeliveryAbove: zoneThreshold },
      promotion: promotion
        ? {
            type: promotion.type as "PERCENTAGE_OFF" | "FIXED_OFF" | "FREE_DELIVERY",
            value: promotion.value,
            maxDiscount: promotion.maxDiscount,
            minimumBasket: promotion.minimumBasket,
          }
        : null,
      country: "DE",
    });
    subscriptionSavings = {
      deliveryFeeWaived: Math.max(0, without.deliveryFee - quote.deliveryFee),
      serviceFeeDiscount: Math.max(0, without.serviceFee - quote.serviceFee),
    };
  }

  return {
    quote, cart, address, merchant, lines, user, subscriptionSavings, deliveryTreatment,
    dropped: cart.dropped,
    storeIds: stores.map((m) => m.id),
  };
}

/**
 * The basket in the cart's shape, so pricing has one input type.
 *
 * Fixed item lists are re-read from the catalogue at the moment of ordering:
 * a recurring template stores what to buy, never what it cost. Items that are
 * gone or unavailable are dropped and reported; the caller decides whether a
 * smaller basket is still worth ordering.
 */
async function loadBasket(userId: string, basket: Basket) {
  if (basket.kind === "CART") {
    const cart = await prisma.cart.findFirst({
      where: { userId },
      include: { items: { include: { product: true, options: { include: { option: true } } } } },
    });
    return cart ? { ...cart, dropped: [] as string[] } : null;
  }

  const productIds = [...new Set(basket.items.map((i) => i.productId))];
  const optionIds = [...new Set(basket.items.flatMap((i) => i.optionIds))];
  const [products, options] = await Promise.all([
    prisma.product.findMany({ where: { id: { in: productIds }, merchantId: basket.merchantId } }),
    prisma.option.findMany({ where: { id: { in: optionIds } } }),
  ]);

  const dropped: string[] = [];
  const items = basket.items.flatMap((item) => {
    const product = products.find((p) => p.id === item.productId);
    const chosen = item.optionIds.map((id) => options.find((o) => o.id === id));
    if (!product || !product.isAvailable || chosen.some((o) => o == null)) {
      dropped.push(item.productId);
      return [];
    }
    return [{
      id: `${basket.sourceId}:${item.productId}`,
      productId: product.id,
      product,
      quantity: item.quantity,
      note: item.note ?? null,
      options: chosen.map((option) => ({ optionId: option!.id, option: option! })),
    }];
  });

  return { id: null as string | null, merchantId: basket.merchantId as string | null, items, dropped };
}

/** Per-seller invoices for a multi-store order; the goods discount shared by each store's goods. */
function invoicesFor(
  items: { product: { merchantId: string; price: number; vatCategory: string; depositScheme: string }; quantity: number; options: { option: { priceDelta: number } }[] }[],
  storeIds: string[],
  quote: { discountTotal: number; deliveryFee: number; smallBasketSurcharge: number; serviceFee: number },
) {
  const goodsOf = (id: string) =>
    items.filter((i) => i.product.merchantId === id).reduce((s, i) => s + (i.product.price + optionsDelta(i)) * i.quantity, 0);
  const discounts = apportion(quote.discountTotal, storeIds.map(goodsOf));
  return multiStore.splitInvoices(
    storeIds.map((id, k) => {
      const mine = items.filter((i) => i.product.merchantId === id);
      return {
        merchantId: id,
        lines: mine.map((i) => ({ gross: (i.product.price + optionsDelta(i)) * i.quantity, category: i.product.vatCategory as VatCategory })),
        depositTotal: mine.reduce((s, i) => s + depositCents(i.product.depositScheme) * i.quantity, 0),
        discountShare: discounts[k] ?? 0,
      };
    }),
    quote.deliveryFee + quote.smallBasketSurcharge,
    quote.serviceFee,
  );
}

function optionsDelta(item: { options: { option: { priceDelta: number } }[] }): number {
  return item.options.reduce((sum, o) => sum + o.option.priceDelta, 0);
}

function depositCents(scheme: string): number {
  const map: Record<string, number> = {
    NONE: 0, ONE_WAY_025: 25, REUSABLE_008: 8, REUSABLE_015: 15, CRATE_150: 150,
  };
  return map[scheme] ?? 0;
}

function isFood(category: string): boolean {
  return category === "FOOD_REDUCED" || category === "BEVERAGE_STANDARD";
}
