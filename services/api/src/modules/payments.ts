import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { AppError, badRequest, conflict, notFound } from "../lib/errors.js";
import { createPsp, OverCaptureError, type PspRail } from "../lib/psp.js";
import { apportion, applyBps, cancellationPolicyFor, dropoffProblemMessage, type OrderStatus } from "@liefero/shared";
import { clawbackCashback } from "./cashback.js";
import { grantCredit } from "../lib/ledger.js";
import { releaseOrderFunds, cancellationChargeFor, planUnwind } from "../lib/settlement.js";
import { idempotent } from "../lib/idempotency.js";
import { partiesOf, readGroupShares } from "../lib/parties.js";
import type { Prisma } from "@prisma/client";

const psp = createPsp();

/**
 * Money movement.
 *
 * The shape is authorise-at-placement / capture-at-delivery, which is the right
 * model for delivery: the amount owed is not knowable until the goods are
 * actually handed over. Substitutions, out-of-stock lines and Butler receipts
 * all change the total after the customer has committed.
 *
 * The rule that governs everything here: capturing MORE than was authorised is
 * never allowed silently. Under PSD2 it needs a fresh authorisation and a fresh
 * SCA, so the flow surfaces it to the customer instead.
 */
export default async function paymentRoutes(app: FastifyInstance) {
  /** Called by the client immediately after checkout creates the order. */
  app.post("/payments/authorise", { preHandler: app.requireAuth }, async (request) => {
    const { orderId, methodId } = z
      .object({ orderId: z.string(), methodId: z.string().optional() })
      .parse(request.body);
    return authoriseOrder(request.userId!, orderId, methodId ?? null);
  });

  /** The client calls this once the customer has completed the SCA challenge. */
  app.post("/payments/:id/confirm", { preHandler: app.requireAuth }, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);

    const payment = await prisma.payment.findFirst({
      where: { id, order: { userId: request.userId! } },
      include: { order: true },
    });
    if (!payment) throw notFound("Payment");
    if (payment.status === "AUTHORISED") {
      return { status: payment.status };
    }
    if (payment.status !== "REQUIRES_ACTION") {
      throw conflict("PAYMENT_NOT_PENDING", `Payment is ${payment.status}.`);
    }

    const updated = await prisma.payment.update({
      where: { id },
      data: { status: "AUTHORISED", authorisedAt: new Date() },
    });
    await advanceToMerchant(payment.orderId, payment.order.status as OrderStatus);

    return { status: updated.status };
  });

  /**
   * Capture on delivery. The captured amount is what was actually handed over,
   * which after substitutions may be less than authorised — and occasionally
   * more, which is the case that must never pass silently.
   */
  app.post("/payments/capture", { preHandler: app.requireService }, async (request) => {
    const { orderId, finalAmount } = z
      .object({ orderId: z.string(), finalAmount: z.number().int().min(0).optional() })
      .parse(request.body);

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { payments: true },
    });
    if (!order) throw notFound("Order");

    const payment = order.payments.find((p) => p.status === "AUTHORISED");
    if (!payment) throw badRequest("NO_AUTHORISED_PAYMENT", "No authorised payment to capture.");

    const amount = finalAmount ?? order.grandTotal;

    if (amount > payment.authorisedAmount) {
      // PSD2: over-capture needs a fresh mandate. Return the shortfall so the
      // client can ask the customer to approve it rather than failing opaquely.
      return {
        captured: false,
        requiresNewAuthorisation: true,
        authorisedAmount: payment.authorisedAmount,
        requestedAmount: amount,
        shortfall: amount - payment.authorisedAmount,
      };
    }

    // Cash orders have no PSP-side hold to capture against.
    if (!payment.providerRef) {
      const updated = await prisma.payment.update({
        where: { id: payment.id },
        data: { status: "CAPTURED", capturedAmount: amount, capturedAt: new Date() },
      });
      return { captured: true, capturedAmount: updated.capturedAmount };
    }

    try {
      const result = await psp.capture(payment.providerRef, amount, payment.authorisedAmount);
      const updated = await prisma.payment.update({
        where: { id: payment.id },
        data: {
          status: "CAPTURED",
          capturedAmount: result.capturedAmount,
          capturedAt: new Date(),
        },
      });
      return { captured: true, capturedAmount: updated.capturedAmount };
    } catch (error) {
      if (error instanceof OverCaptureError) {
        return {
          captured: false,
          requiresNewAuthorisation: true,
          authorisedAmount: payment.authorisedAmount,
          requestedAmount: amount,
          shortfall: amount - payment.authorisedAmount,
        };
      }
      throw error;
    }
  });

  /**
   * Refunds after the fact: a missing item, a damaged one, a goodwill gesture.
   * Cancellations do not come through here — they unwind through settlement.
   *
   * Staff only. This route used to accept any logged-in user and had no upper
   * bound when paying out as credit, so a customer could POST a refund of any
   * size against any order and mint wallet balance.
   *
   * Bounded by what the customer actually paid for the order — card captured
   * plus credit spent — less everything already refunded on it either way.
   *
   * Credit lands in the bucket the money came from. A grocery refund of a
   * card-paid order is the customer's money, so it is PURCHASED and stays
   * refundable to them; the slice that was paid with granted credit, and any
   * goodwill, is GRANTED. Refunding cashback-paid goods as purchased balance
   * would launder our marketing credit into money the customer can withdraw.
   */
  app.post("/payments/refund", { preHandler: app.requireAdmin("SUPPORT") }, idempotent("payments.refund", async (request) => {
    const { orderId, amount, reason, asCredit } = z
      .object({
        orderId: z.string(),
        amount: z.number().int().min(1),
        reason: z.enum(["REFUND_GROCERY_ISSUE", "GOODWILL"]),
        asCredit: z.boolean().default(true),
      })
      .parse(request.body);

    return refundOrder({ orderId, amount, reason, asCredit });
  }));

  /** Release a hold we will never capture — no courier found, ops intervention. */
  app.post("/payments/void", { preHandler: app.requireService }, async (request) => {
    const { orderId } = z.object({ orderId: z.string() }).parse(request.body);
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: { status: true, cancellationCharge: true },
    });
    if (!order) throw notFound("Order");
    // Only for an order that is already off the road. Unwinding a live or
    // delivered order would hand back the credit that paid for it.
    if (order.status !== "CANCELLED" && order.status !== "REJECTED") {
      throw conflict("ORDER_NOT_CANCELLED", `Order is ${order.status}; cancel it before releasing funds.`);
    }

    // A retry of the same unwind, with the charge fixed at cancellation.
    const unwind = await releaseOrderFunds(orderId, order.cancellationCharge ?? 0);
    return { voided: unwind.cardHoldReleased, creditRestored: unwind.creditRestored };
  });

  /** Compute what a cancellation costs, without performing it. */
  app.get("/payments/cancellation-preview/:orderId", { preHandler: app.requireAuth }, async (request) => {
    const { orderId } = z.object({ orderId: z.string() }).parse(request.params);
    const order = await prisma.order.findFirst({
      where: { id: orderId, userId: request.userId! },
      include: { payments: true },
    });
    if (!order) throw notFound("Order");

    const { policy, charge } = cancellationChargeFor(order);
    const card = order.payments.find((p) => p.status === "AUTHORISED");
    const plan = planUnwind({
      charge,
      cardAuthorised: card?.authorisedAmount ?? 0,
      creditApplied: order.creditApplied,
    });

    return {
      tier: policy.tier,
      customerMayCancel: policy.customerMayCancel,
      explanationKey: policy.explanationKey,
      charge,
      // Said separately because they go to different places: card money is
      // released back to the card, credit back to the wallet.
      cardHoldReleased: plan.cardReleased,
      chargedToCard: plan.capturedFromCard,
      creditRestored: plan.creditRestored,
    };
  });

  app.get("/me/payment-methods", { preHandler: app.requireAuth }, async (request) => {
    return prisma.paymentMethod.findMany({
      where: { userId: request.userId!, removedAt: null },
      // Never return providerRef or mandateRef to a client — they are credentials.
      select: {
        id: true, type: true, brand: true, last4: true,
        expiryMonth: true, expiryYear: true, isDefault: true, createdAt: true,
      },
      orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
    });
  });

  app.post("/me/payment-methods", { preHandler: app.requireAuth }, async (request, reply) => {
    const body = z
      .object({
        type: z.enum([
          "CARD", "SEPA_DIRECT_DEBIT", "PAYPAL", "KLARNA",
          "APPLE_PAY", "GOOGLE_PAY", "CASH_ON_DELIVERY",
        ]),
        providerRef: z.string().optional(),
        brand: z.string().optional(),
        last4: z.string().length(4).optional(),
        expiryMonth: z.number().int().min(1).max(12).optional(),
        expiryYear: z.number().int().optional(),
        mandateRef: z.string().optional(),
        isDefault: z.boolean().default(false),
      })
      .parse(request.body);

    const userId = request.userId!;

    // SEPA mandates must be referenced before they can be debited, and carry an
    // 8-week no-questions chargeback window the ledger has to reserve against.
    if (body.type === "SEPA_DIRECT_DEBIT" && !body.mandateRef) {
      throw badRequest("MANDATE_REQUIRED", "A SEPA mandate reference is required.");
    }

    const method = await prisma.$transaction(async (tx) => {
      const isFirst = (await tx.paymentMethod.count({ where: { userId, removedAt: null } })) === 0;
      const shouldDefault = body.isDefault || isFirst;
      if (shouldDefault) {
        await tx.paymentMethod.updateMany({ where: { userId }, data: { isDefault: false } });
      }
      return tx.paymentMethod.create({ data: { ...body, userId, isDefault: shouldDefault } });
    });

    reply.code(201);
    return { id: method.id, type: method.type, last4: method.last4, isDefault: method.isDefault };
  });

  /** Make this the card future orders use. */
  app.post("/me/payment-methods/:id/default", { preHandler: app.requireActor("CUSTOMER") }, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const userId = request.userId!;
    const method = await prisma.paymentMethod.findFirst({ where: { id, userId, removedAt: null } });
    if (!method) throw notFound("Payment method");
    await prisma.$transaction([
      prisma.paymentMethod.updateMany({ where: { userId }, data: { isDefault: false } }),
      prisma.paymentMethod.update({ where: { id }, data: { isDefault: true } }),
    ]);
    return { id, isDefault: true };
  });

  /**
   * Remove a saved payment method.
   *
   * The token is detached at the PSP and cleared here, so it can never be
   * charged again; the row stays because past payments refer to it. Anything
   * that was going to charge this card is moved to another one first — or, if
   * there is none, told plainly instead of failing quietly later.
   */
  app.delete("/me/payment-methods/:id", { preHandler: app.requireActor("CUSTOMER") }, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const userId = request.userId!;
    const method = await prisma.paymentMethod.findFirst({ where: { id, userId, removedAt: null } });
    if (!method) throw notFound("Payment method");

    const replacement = await prisma.paymentMethod.findFirst({
      where: { userId, removedAt: null, id: { not: id }, type: { notIn: ["CASH_ON_DELIVERY", "CREDIT"] } },
      orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
    });

    // Plus renews on its own card. Without another card there is nothing to
    // renew with, and a renewal that fails for that reason is our doing.
    const subscription = await prisma.subscription.findFirst({
      where: { userId, methodId: id, status: { in: ["TRIALING", "ACTIVE"] } },
    });
    if (subscription && !replacement) {
      throw conflict(
        "METHOD_IN_USE_BY_SUBSCRIPTION",
        "Plus wird über diese Karte abgerechnet. Füge zuerst eine andere Zahlungsart hinzu oder kündige Plus.",
      );
    }

    let pausedRecurring = 0;
    await prisma.$transaction(async (tx) => {
      await tx.paymentMethod.update({
        where: { id },
        data: { removedAt: new Date(), isDefault: false, providerRef: null, mandateRef: null },
      });
      if (subscription && replacement) {
        await tx.subscription.update({ where: { id: subscription.id }, data: { methodId: replacement.id } });
      }
      if (method.isDefault && replacement) {
        await tx.paymentMethod.update({ where: { id: replacement.id }, data: { isDefault: true } });
      }
      // Recurring orders charge the default card. With none left they would
      // fail every week; pausing says so and keeps the schedule for later.
      if (!replacement) {
        const paused = await tx.recurringOrder.updateMany({
          where: { userId, status: "ACTIVE" },
          data: { status: "PAUSED", nextRunAt: null },
        });
        pausedRecurring = paused.count;
      }
    });

    if (method.providerRef) {
      // After our own record is updated: if the PSP call fails, the token is
      // already unusable from our side, and support can retry the detach.
      await psp.detachMethod(method.providerRef).catch((err) => {
        request.log.warn({ err, methodId: id }, "PSP detach failed; method already removed locally");
      });
    }

    return {
      removed: true,
      newDefaultId: method.isDefault ? replacement?.id ?? null : undefined,
      subscriptionMovedTo: subscription ? replacement?.id ?? null : undefined,
      pausedRecurring,
    };
  });
}

/**
 * A funded order becomes the merchant's problem. Kept in one place so every
 * payment path releases the order identically.
 */
/**
 * Authorise the card hold for an order and release it to the merchant.
 *
 * Off-session is a run nobody is watching — a recurring order at 06:00. It
 * cannot complete an SCA challenge, so a hold that needs one is released and
 * reported as failed rather than left waiting for a customer who is asleep.
 */
export async function authoriseOrder(
  userId: string,
  orderId: string,
  methodId: string | null,
  options: { offSession?: boolean } = {},
) {
  const order = await prisma.order.findFirst({
    where: { id: orderId, userId: userId },
    include: { payments: true },
  });
  if (!order) throw notFound("Order");
  if (order.status !== "PENDING_PAYMENT") {
    throw conflict("ORDER_NOT_PAYABLE", `Order is ${order.status}, not awaiting payment.`);
  }

  // Idempotency: a retried authorise must not create a second hold on the
  // customer's card.
  const existing = order.payments.find(
    (p) => p.status === "AUTHORISED" || p.status === "REQUIRES_ACTION",
  );
  if (existing) {
    return {
      paymentId: existing.id,
      status: existing.status,
      requiresAction: existing.status === "REQUIRES_ACTION",
      actionToken: (existing.providerPayload as { actionToken?: string } | null)?.actionToken ?? null,
    };
  }

  const method = methodId
    ? await prisma.paymentMethod.findFirst({ where: { removedAt: null, id: methodId, userId: userId } })
    : await prisma.paymentMethod.findFirst({
        where: { removedAt: null, userId: userId, isDefault: true },
      });

  // Nobody is at the door to take cash from a bag left on the doormat.
  if (method?.type === "CASH_ON_DELIVERY" && order.dropoffOptions.includes("LEAVE_AT_DOOR")) {
    throw badRequest("DROPOFF_CASH_NEEDS_HANDOVER", dropoffProblemMessage("CASH_NEEDS_HANDOVER"));
  }

  // Cash still matters in Germany — it is a real acquisition lever, not a
  // legacy rail. There is nothing to authorise, so the order proceeds directly.
  if (method?.type === "CASH_ON_DELIVERY") {
    const payment = await prisma.payment.create({
      data: {
        orderId: order.id,
        methodId: method.id,
        status: "AUTHORISED",
        authorisedAmount: order.grandTotal,
        authorisedAt: new Date(),
      },
    });
    await advanceToMerchant(order.id, order.status as OrderStatus);
    return { paymentId: payment.id, status: payment.status, requiresAction: false, actionToken: null };
  }

  // A fully credit-funded order has nothing left to charge.
  if (order.grandTotal === 0) {
    const payment = await prisma.payment.create({
      data: {
        orderId: order.id,
        status: "CAPTURED",
        authorisedAmount: 0,
        capturedAmount: 0,
        authorisedAt: new Date(),
        capturedAt: new Date(),
      },
    });
    await advanceToMerchant(order.id, order.status as OrderStatus);
    return { paymentId: payment.id, status: payment.status, requiresAction: false, actionToken: null };
  }

  if (!method) throw badRequest("NO_PAYMENT_METHOD", "Add a payment method to continue.");

  const result = await psp.authorise({
    orderId: order.id,
    amount: order.grandTotal,
    rail: method.type as PspRail,
    methodRef: method.providerRef,
    customerRef: userId,
    // Keyed on the order so a network retry reuses the same hold.
    idempotencyKey: `auth_${order.id}`,
  });

  if (options.offSession && result.requiresAction) {
    await psp.void(result.providerRef, `offsession-void-${order.id}`);
    throw new AppError(402, "AUTHENTICATION_REQUIRED", "The bank asked for confirmation that only the customer can give.");
  }

  const payment = await prisma.payment.create({
    data: {
      orderId: order.id,
      methodId: method.id,
      status: result.requiresAction ? "REQUIRES_ACTION" : "AUTHORISED",
      authorisedAmount: result.authorisedAmount,
      providerRef: result.providerRef,
      providerPayload: { actionToken: result.actionToken },
      authorisedAt: result.requiresAction ? null : new Date(),
    },
  });

  // Only a completed authorisation releases the order to the merchant —
  // otherwise a kitchen starts cooking against a challenge that may fail.
  if (!result.requiresAction) {
    await advanceToMerchant(order.id, order.status as OrderStatus);
  }

  return {
    paymentId: payment.id,
    status: payment.status,
    requiresAction: result.requiresAction,
    actionToken: result.actionToken,
  };
}

/**
 * Refund part of a delivered order, as credit or back to the card.
 *
 * Shared by staff refunds and support cases. The cap check and the refund
 * itself run under a row lock on the order, so two refunds at the same moment
 * cannot each see the full amount still refundable.
 */
export async function refundOrder(input: {
  orderId: string;
  amount: number;
  reason: "REFUND_GROCERY_ISSUE" | "GOODWILL";
  asCredit: boolean;
}) {
  const { orderId, amount, reason, asCredit } = input;

  // What the order owner got back. On a group order that is only their part;
  // their cashback was earned on their own share, so only their part of the
  // refund reverses it.
  let ownerRefund = amount;
  await prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: { payments: true, creditEntries: true },
      });
      if (!order) throw notFound("Order");
      if (readGroupShares(order.groupShares)) {
        ownerRefund = await refundGroupOrder(tx, order, amount, reason, asCredit);
        return;
      }

      const payment = order.payments.find((p) => p.status === "CAPTURED" || p.status === "PARTIALLY_REFUNDED");
      const cardCaptured = order.payments.reduce((sum, p) => sum + p.capturedAmount, 0);
      const cardRefunded = order.payments.reduce((sum, p) => sum + p.refundedAmount, 0);

      const net = (r: string, bucket?: string) =>
        order.creditEntries
          .filter((e) => e.reason === r && (bucket == null || e.bucket === bucket))
          .reduce((sum, e) => sum + e.amount, 0);
      const spentPurchased = -net("SPEND", "PURCHASED") - net("REFUND_CANCELLATION", "PURCHASED");
      const spentGranted = -net("SPEND", "GRANTED") - net("REFUND_CANCELLATION", "GRANTED");
      const creditRefundedPurchased = net("REFUND_GROCERY_ISSUE", "PURCHASED") + net("GOODWILL", "PURCHASED");
      const creditRefundedGranted = net("REFUND_GROCERY_ISSUE", "GRANTED") + net("GOODWILL", "GRANTED");

      const paid = cardCaptured + Math.max(0, spentPurchased) + Math.max(0, spentGranted);
      const alreadyRefunded = cardRefunded + creditRefundedPurchased + creditRefundedGranted;
      const refundableTotal = Math.max(0, paid - alreadyRefunded);
      if (amount > refundableTotal) {
        throw badRequest("REFUND_EXCEEDS_PAID", "Cannot refund more than the customer paid for this order.", {
          refundable: refundableTotal,
        });
      }

      const cardRefundable = (payment?.capturedAmount ?? 0) - (payment?.refundedAmount ?? 0);
      if (!asCredit && (!payment?.providerRef || amount > cardRefundable)) {
        throw badRequest("REFUND_EXCEEDS_CAPTURE", "Cannot refund more than was captured to the card.", {
          refundable: payment?.providerRef ? cardRefundable : 0,
        });
      }

      if (asCredit) {
        // Money the customer paid in their own funds, not yet refunded.
        const ownMoneyLeft = Math.max(
          0,
          cardCaptured - cardRefunded + Math.max(0, spentPurchased) - creditRefundedPurchased,
        );
        const toPurchased = reason === "GOODWILL" ? 0 : Math.min(amount, ownMoneyLeft);
        await grantCredit(tx, { userId: order.userId, orderId: order.id, amount: toPurchased, reason, bucket: "PURCHASED" });
        await grantCredit(tx, { userId: order.userId, orderId: order.id, amount: amount - toPurchased, reason, bucket: "GRANTED" });
      } else {
        await psp.refund(payment!.providerRef!, amount, reason);
        const total = payment!.refundedAmount + amount;
        await tx.payment.update({
          where: { id: payment!.id },
          data: {
            refundedAmount: total,
            status: total >= payment!.capturedAmount ? "REFUNDED" : "PARTIALLY_REFUNDED",
          },
        });
      }
    },
    // The card path calls the PSP while holding the lock.
    { timeout: 20_000 },
  );

  // Reverse the cashback that was paid on the refunded goods. Without this,
  // order-and-refund is a way to mint credit. Not swallowed: a refund that
  // leaves its cashback in place is the leak this exists to close.
  const clawback = await clawbackCashback(orderId, ownerRefund);

  return { refunded: amount, asCredit, cashbackReversed: clawback?.reversed ?? 0 };
}

/**
 * A refund on a group order, person by person. It is split by what each person
 * still has to be refunded, and each part goes back to that person: to their
 * own card, or as credit to their own wallet. Refunding a guest's money into
 * the host's wallet would move value between users, which the platform must
 * not do (ZAG), and was what happened before shares were recorded.
 */
async function refundGroupOrder(
  tx: Prisma.TransactionClient,
  order: Prisma.OrderGetPayload<{ include: { payments: true; creditEntries: true } }>,
  amount: number,
  reason: "REFUND_GROCERY_ISSUE" | "GOODWILL",
  asCredit: boolean,
): Promise<number> {
  const parties = partiesOf(order).map((party) => {
    const mine = order.creditEntries.filter((e) => e.userId === party.userId);
    const net = (r: string, bucket?: string) =>
      mine.filter((e) => e.reason === r && (bucket == null || e.bucket === bucket)).reduce((sum, e) => sum + e.amount, 0);
    const spentPurchased = Math.max(0, -net("SPEND", "PURCHASED") - net("REFUND_CANCELLATION", "PURCHASED"));
    const spentGranted = Math.max(0, -net("SPEND", "GRANTED") - net("REFUND_CANCELLATION", "GRANTED"));
    const creditRefundedPurchased = net("REFUND_GROCERY_ISSUE", "PURCHASED") + net("GOODWILL", "PURCHASED");
    const creditRefunded = creditRefundedPurchased + net("REFUND_GROCERY_ISSUE", "GRANTED") + net("GOODWILL", "GRANTED");
    const cardCaptured = party.payments.reduce((sum, p) => sum + p.capturedAmount, 0);
    const cardRefunded = party.payments.reduce((sum, p) => sum + p.refundedAmount, 0);
    const refundable = Math.max(0, cardCaptured + spentPurchased + spentGranted - cardRefunded - creditRefunded);
    return {
      party,
      refundable,
      cardRefundable: Math.min(refundable, cardCaptured - cardRefunded),
      ownMoneyLeft: Math.max(0, cardCaptured - cardRefunded + spentPurchased - creditRefundedPurchased),
    };
  });

  const refundable = parties.reduce((sum, p) => sum + p.refundable, 0);
  if (amount > refundable) {
    throw badRequest("REFUND_EXCEEDS_PAID", "Cannot refund more than was paid for this order.", { refundable });
  }

  const ownerPart = (parts: number[]) =>
    parties.reduce((sum, p, i) => sum + (p.party.userId === order.userId ? parts[i]! : 0), 0);

  if (asCredit) {
    const parts = apportion(amount, parties.map((p) => p.refundable));
    for (const [i, p] of parties.entries()) {
      const part = parts[i]!;
      if (part <= 0) continue;
      const toPurchased = reason === "GOODWILL" ? 0 : Math.min(part, p.ownMoneyLeft);
      await grantCredit(tx, { userId: p.party.userId, orderId: order.id, amount: toPurchased, reason, bucket: "PURCHASED" });
      await grantCredit(tx, { userId: p.party.userId, orderId: order.id, amount: part - toPurchased, reason, bucket: "GRANTED" });
    }
    return ownerPart(parts);
  }

  const cardRefundable = parties.reduce((sum, p) => sum + p.cardRefundable, 0);
  if (amount > cardRefundable) {
    throw badRequest("REFUND_EXCEEDS_CAPTURE", "Cannot refund more than was captured to the cards.", { refundable: cardRefundable });
  }
  const parts = apportion(amount, parties.map((p) => p.cardRefundable));
  for (const [i, p] of parties.entries()) {
    let left = parts[i]!;
    for (const payment of p.party.payments) {
      if (left <= 0) break;
      const room = payment.capturedAmount - payment.refundedAmount;
      if (!payment.providerRef || room <= 0) continue;
      const take = Math.min(room, left);
      await psp.refund(payment.providerRef, take, reason);
      const total = payment.refundedAmount + take;
      await tx.payment.update({
        where: { id: payment.id },
        data: { refundedAmount: total, status: total >= payment.capturedAmount ? "REFUNDED" : "PARTIALLY_REFUNDED" },
      });
      left -= take;
    }
  }
  return ownerPart(parts);
}

async function advanceToMerchant(orderId: string, from: OrderStatus) {
  if (from !== "PENDING_PAYMENT") return;
  await prisma.$transaction(async (tx) => {
    await tx.order.update({ where: { id: orderId }, data: { status: "AWAITING_MERCHANT" } });
    await tx.orderEvent.create({
      data: { orderId, status: "AWAITING_MERCHANT", actorType: "SYSTEM" },
    });
  });
}
