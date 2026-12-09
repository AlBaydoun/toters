import type { FastifyInstance } from "fastify";
import { randomInt } from "node:crypto";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { AppError, badRequest, conflict, forbidden, notFound } from "../lib/errors.js";
import { createPsp, type PspRail } from "../lib/psp.js";
import { emit } from "../lib/outbox.js";
import { correlationId } from "../lib/observability.js";
import { placeOrder, priceCart, type Basket, type CheckoutInput } from "./checkout.js";
import { gate } from "./risk.js";
import { spendWallet } from "./wallet.js";
import { InsufficientCreditError } from "../lib/ledger.js";
import { releaseOrderFunds } from "../lib/settlement.js";
import {
  groupOrder as group,
  referral as ref,
  isOldEnough,
  type QuoteLine,
  type VatCategory,
} from "@liefero/shared";

const psp = createPsp();
/** Host first, then guests in the order they joined: a stable order for shares. */
const JOIN_ORDER = [{ createdAt: "asc" as const }, { id: "asc" as const }];

/**
 * Group orders: one basket, one delivery, everyone pays their own share.
 *
 * Each participant authorises THEIR OWN share with the platform, on their own
 * card. Nobody pays the host, and the host never pays for anyone without saying
 * so: money moving between users would make the platform a payment service
 * under the ZAG. On the order this is simply several Payment rows, captured
 * across in proportion at delivery.
 *
 * Lifecycle: OPEN (people join and add items) → LOCKED (the host freezes the
 * basket; shares are priced; each guest authorises theirs) → PLACED (the host
 * authorises their own share and the order goes to the kitchen).
 *
 * Shares are always priced through checkout's own pricing and then split, so
 * they sum to the order to the cent.
 *
 * Anyone may put their own wallet credit toward their own share. A guest's is
 * reserved when they confirm (their card hold covers only the rest) and spent
 * from their own wallet when the host places the order; the host's is spent
 * then too. Who paid what is frozen on the order (`groupShares`), and every
 * later step (cancellation, delivery, substitution, refund) settles person by
 * person, so credit only ever goes back to whoever spent it.
 */

/** How long a group stays open before it is abandoned. */
export const GROUP_TTL_MS = 3 * 3_600_000;
export const MAX_PARTICIPANTS = 12;

const itemsSchema = z
  .array(
    z.object({
      productId: z.string(),
      quantity: z.number().int().min(1).max(20),
      optionIds: z.array(z.string()).max(20).default([]),
      note: z.string().max(300).optional(),
    }),
  )
  .max(40);

export default async function groupOrderRoutes(app: FastifyInstance) {
  const customer = { preHandler: app.requireActor("CUSTOMER") };

  app.post("/group-orders", customer, async (request, reply) => {
    const body = z.object({ merchantId: z.string(), addressId: z.string() }).parse(request.body);
    const userId = request.userId!;
    const address = await prisma.address.findFirst({ where: { id: body.addressId, userId } });
    if (!address) throw notFound("Address");
    const merchant = await prisma.merchant.findFirst({ where: { id: body.merchantId, status: "ACTIVE" } });
    if (!merchant) throw notFound("Merchant");

    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const created = await prisma.groupOrder.create({
          data: {
            hostId: userId,
            merchantId: merchant.id,
            addressId: address.id,
            joinCode: ref.generateReferralCode(() => randomInt(0, 1_000_000) / 1_000_000),
            expiresAt: new Date(Date.now() + GROUP_TTL_MS),
            participants: { create: { userId } },
          },
        });
        reply.code(201);
        return { id: created.id, joinCode: created.joinCode, expiresAt: created.expiresAt };
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") continue;
        throw error;
      }
    }
    throw new Error("Could not issue a unique join code");
  });

  app.post("/group-orders/join", customer, async (request) => {
    const { code } = z.object({ code: z.string().max(32) }).parse(request.body);
    const groupRow = await prisma.groupOrder.findUnique({
      where: { joinCode: ref.normaliseReferralCode(code) },
      include: { participants: true },
    });
    if (!groupRow || groupRow.status !== "OPEN" || groupRow.expiresAt < new Date()) throw notFound("Group order");
    const active = groupRow.participants.filter((p) => p.status !== "LEFT");
    if (active.length >= MAX_PARTICIPANTS) throw badRequest("GROUP_FULL", "Diese Gruppenbestellung ist voll.");

    await prisma.groupParticipant.upsert({
      where: { groupOrderId_userId: { groupOrderId: groupRow.id, userId: request.userId! } },
      create: { groupOrderId: groupRow.id, userId: request.userId! },
      update: { status: "JOINED" },
    });
    return view(groupRow.id, request.userId!);
  });

  app.get("/group-orders/:id", customer, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    return view(id, request.userId!);
  });

  /** Replace my items. Only while the basket is open. */
  app.put("/group-orders/:id/items", customer, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const items = itemsSchema.parse((request.body as { items?: unknown })?.items);
    const { groupRow, me } = await membership(id, request.userId!);
    if (groupRow.status !== "OPEN") throw conflict("GROUP_LOCKED", "The host has locked the basket.");

    const products = await prisma.product.findMany({
      where: { id: { in: items.map((i) => i.productId) }, merchantId: groupRow.merchantId, isAvailable: true },
      select: { id: true },
    });
    const missing = items.filter((i) => !products.some((p) => p.id === i.productId));
    if (missing.length > 0) {
      throw badRequest("ITEMS_UNAVAILABLE", "Some items are not available from this store.", {
        productIds: missing.map((i) => i.productId),
      });
    }

    await prisma.$transaction([
      prisma.groupItem.deleteMany({ where: { participantId: me.id } }),
      prisma.groupItem.createMany({
        data: items.map((i) => ({
          participantId: me.id, productId: i.productId, quantity: i.quantity, optionIds: i.optionIds, note: i.note ?? null,
        })),
      }),
    ]);
    return view(id, request.userId!);
  });

  app.delete("/group-orders/:id/me", customer, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const { groupRow, me } = await membership(id, request.userId!);
    if (groupRow.hostId === request.userId) throw badRequest("HOST_CANNOT_LEAVE", "Cancel the group order instead.");
    if (groupRow.status !== "OPEN") throw conflict("GROUP_LOCKED", "The basket is locked; ask the host to unlock it.");
    await prisma.$transaction([
      prisma.groupItem.deleteMany({ where: { participantId: me.id } }),
      prisma.groupParticipant.update({ where: { id: me.id }, data: { status: "LEFT" } }),
    ]);
    return { left: true };
  });

  /** Host: freeze the basket and price everyone's share. */
  app.post("/group-orders/:id/lock", customer, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const { unpaidPolicy } = z
      .object({ unpaidPolicy: z.enum(["DROP_ITEMS", "HOST_COVERS"]).default("DROP_ITEMS") })
      .parse(request.body ?? {});
    const groupRow = await hostGroup(id, request.userId!);
    if (groupRow.status !== "OPEN") throw conflict("GROUP_NOT_OPEN", `The group order is ${groupRow.status}.`);

    const priced = await priceShares(groupRow, null);
    await prisma.$transaction(async (tx) => {
      const moved = await tx.groupOrder.updateMany({
        where: { id, status: "OPEN" },
        data: { status: "LOCKED", lockedAt: new Date(), unpaidPolicy },
      });
      if (moved.count !== 1) throw conflict("GROUP_NOT_OPEN", "The group order changed.");
      for (const share of priced.shares) {
        await tx.groupParticipant.update({ where: { id: share.participantId }, data: { amountDue: share.amountDue } });
      }
    });
    return view(id, request.userId!);
  });

  /** Host: reopen. Every guest's hold is released and they confirm again. */
  app.post("/group-orders/:id/unlock", customer, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const groupRow = await hostGroup(id, request.userId!);
    if (groupRow.status !== "LOCKED") throw conflict("GROUP_NOT_LOCKED", "The basket is not locked.");
    await releaseGuestHolds(groupRow.participants);
    await prisma.$transaction([
      prisma.groupOrder.update({ where: { id }, data: { status: "OPEN", lockedAt: null } }),
      prisma.groupParticipant.updateMany({
        where: { groupOrderId: id, status: { in: ["CONFIRMED", "REQUIRES_ACTION"] } },
        data: { status: "JOINED", paymentRef: null, confirmedAt: null, amountDue: null, creditReserved: 0 },
      }),
    ]);
    return view(id, request.userId!);
  });

  /** Guest: authorise my own share on my own card. */
  app.post("/group-orders/:id/confirm", customer, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const { methodId, actionCompleted, useCredit } = z
      .object({
        methodId: z.string().optional(),
        actionCompleted: z.boolean().default(false),
        /** Put my own wallet credit toward my share; my card covers the rest. */
        useCredit: z.boolean().default(false),
      })
      .parse(request.body ?? {});
    const userId = request.userId!;
    const { groupRow, me } = await membership(id, userId);
    if (groupRow.hostId === userId) throw badRequest("HOST_CONFIRMS_BY_PLACING", "As host you confirm by placing the order.");
    if (groupRow.status !== "LOCKED") throw conflict("GROUP_NOT_LOCKED", "Wait for the host to lock the basket.");
    if (me.status === "CONFIRMED") return view(id, userId);
    if (me.amountDue == null || me.amountDue <= 0) throw badRequest("NOTHING_TO_PAY", "You have no items in this order.");

    // SCA completed in the app for a hold placed on the previous call.
    if (me.status === "REQUIRES_ACTION" && actionCompleted && me.paymentRef) {
      await prisma.groupParticipant.update({ where: { id: me.id }, data: { status: "CONFIRMED", confirmedAt: new Date() } });
      return view(id, userId);
    }

    // The age gate is per person: a guest's beer is checked against the guest.
    await assertOldEnough(userId, me.id);

    // So is risk. A guest is a payer like any other; joining someone else's
    // basket must not be a way round the checkout gate.
    const risk = await gate("CHECKOUT", userId, {
      amountCents: me.amountDue,
      methodId: methodId ?? null,
      subjectType: "group",
      subjectId: groupRow.id,
    });
    if (risk.assessment.decision === "BLOCK") {
      throw badRequest(
        "RISK_BLOCKED",
        "Wir können deinen Anteil gerade nicht annehmen. Unser Support hilft dir weiter.",
        { assessmentId: risk.assessmentId, canRequestReview: true },
      );
    }

    const creditReserved = useCredit ? Math.min(await spendableCredit(userId), me.amountDue) : 0;
    const cardPart = me.amountDue - creditReserved;
    if (cardPart === 0) {
      // Covered by credit alone: nothing to hold on a card.
      await prisma.groupParticipant.update({
        where: { id: me.id },
        data: { creditReserved, paymentRef: null, status: "CONFIRMED", confirmedAt: new Date() },
      });
      return view(id, userId);
    }

    const method = methodId
      ? await prisma.paymentMethod.findFirst({ where: { removedAt: null, id: methodId, userId } })
      : await prisma.paymentMethod.findFirst({ where: { removedAt: null, userId, isDefault: true } });
    if (!method || !method.providerRef || method.type === "CASH_ON_DELIVERY" || method.type === "CREDIT") {
      throw badRequest("CARD_REQUIRED", "Group shares are paid by card, SEPA or PayPal, plus credit if you like.");
    }

    const auth = await psp.authorise({
      orderId: `group_${groupRow.id}`,
      amount: cardPart,
      rail: method.type as PspRail,
      methodRef: method.providerRef,
      customerRef: userId,
      idempotencyKey: `group_${me.id}_${me.amountDue}_${creditReserved}`,
    });
    await prisma.groupParticipant.update({
      where: { id: me.id },
      data: {
        creditReserved,
        paymentRef: `${method.id}:${auth.providerRef}`,
        status: auth.requiresAction ? "REQUIRES_ACTION" : "CONFIRMED",
        confirmedAt: auth.requiresAction ? null : new Date(),
      },
    });
    return { ...(await view(id, userId)), requiresAction: auth.requiresAction, actionToken: auth.actionToken };
  });

  /**
   * Host: place the order. Guests who have not confirmed are handled by the
   * host's chosen policy; the basket is then re-priced. A confirmed guest whose
   * share would now exceed their hold — fewer people sharing the delivery fee —
   * is not charged more: the host is told, and that guest confirms again.
   */
  app.post("/group-orders/:id/place", customer, async (request, reply) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const { methodId, useCredit } = z
      .object({ methodId: z.string().optional(), useCredit: z.boolean().default(false) })
      .parse(request.body ?? {});
    const hostId = request.userId!;
    const groupRow = await hostGroup(id, hostId);
    if (groupRow.status !== "LOCKED") throw conflict("GROUP_NOT_LOCKED", "Lock the basket first.");

    // Confirmed with a card hold, or with credit covering the whole share.
    const confirmed = new Set(
      groupRow.participants
        .filter((p) => p.status === "CONFIRMED" && (p.paymentRef || p.creditReserved >= (p.amountDue ?? 0)))
        .map((p) => p.id),
    );
    const priced = await priceShares(groupRow, { confirmed, policy: groupRow.unpaidPolicy as group.UnpaidPolicy });

    const host = groupRow.participants.find((p) => p.userId === hostId)!;
    const exceeded = priced.shares.filter(
      (s) => s.participantId !== host.id && s.amountDue > (groupRow.participants.find((p) => p.id === s.participantId)?.amountDue ?? 0),
    );
    if (exceeded.length > 0) {
      throw badRequest("SHARES_INCREASED", "Some shares went up after others dropped out; those guests need to confirm again.", {
        participantIds: exceeded.map((s) => s.participantId),
      });
    }
    await assertOldEnough(hostId, host.id);

    // Each person's credit: what a guest reserved when confirming (never more
    // than their share, which can only have shrunk), and the host's now. A
    // guest who has since spent it elsewhere confirms again; their card hold
    // was sized for credit they no longer have.
    const credits = new Map<string, number>();
    const short: string[] = [];
    for (const share of priced.shares) {
      const participant = groupRow.participants.find((p) => p.id === share.participantId)!;
      const isHost = participant.id === host.id;
      const wanted = isHost ? (useCredit ? share.amountDue : 0) : Math.min(participant.creditReserved, share.amountDue);
      if (wanted <= 0) continue;
      const balance = await spendableCredit(participant.userId);
      if (isHost) credits.set(participant.id, Math.min(balance, wanted));
      else if (balance < wanted) short.push(participant.id);
      else credits.set(participant.id, wanted);
    }
    if (short.length > 0) {
      await releaseGuestHolds(groupRow.participants.filter((p) => short.includes(p.id)));
      await prisma.groupParticipant.updateMany({
        where: { id: { in: short } },
        data: { status: "JOINED", paymentRef: null, confirmedAt: null, creditReserved: 0 },
      });
      throw badRequest("CREDIT_CHANGED", "Some guests no longer have the credit they set aside; they need to confirm again.", {
        participantIds: short,
      });
    }
    const cardPartOf = (participantId: string, share: number) => share - (credits.get(participantId) ?? 0);

    const hostMethod = methodId
      ? await prisma.paymentMethod.findFirst({ where: { removedAt: null, id: methodId, userId: hostId } })
      : await prisma.paymentMethod.findFirst({ where: { removedAt: null, userId: hostId, isDefault: true } });
    const hostShare = priced.shares.find((s) => s.participantId === host.id)?.amountDue ?? 0;
    const hostCard = cardPartOf(host.id, hostShare);
    if (hostCard > 0 && (!hostMethod?.providerRef || hostMethod.type === "CASH_ON_DELIVERY")) {
      throw badRequest("CARD_REQUIRED", "Add a card to pay your share.");
    }

    // Claim the group before creating anything, so a double tap places once.
    const claimed = await prisma.groupOrder.updateMany({ where: { id, status: "LOCKED" }, data: { status: "PLACED" } });
    if (claimed.count !== 1) throw conflict("GROUP_NOT_LOCKED", "The group order changed.");

    let placedId: string | null = null;
    let holdsAttached = false;
    try {
      const { order } = await placeOrder(hostId, priced.input, priced.basket, { riskAmountCents: hostShare });
      placedId = order.id;
      if (order.grandTotal !== priced.total) {
        throw new AppError(409, "PRICE_CHANGED", "Prices changed while placing. Please lock the basket again.");
      }

      // Freeze who owes what and spend everyone's credit from their own
      // wallet, before any card is touched: if this fails, nothing was held.
      const groupShares = priced.shares
        .filter((s) => s.amountDue > 0)
        .map((s) => ({
          participantId: s.participantId,
          userId: groupRow.participants.find((p) => p.id === s.participantId)!.userId,
          share: s.amountDue,
          credit: credits.get(s.participantId) ?? 0,
        }));
      const creditTotal = groupShares.reduce((sum, g) => sum + g.credit, 0);
      await prisma.$transaction(async (tx) => {
        for (const g of groupShares) {
          if (g.credit > 0) await spendWallet(tx, g.userId, g.credit, order.id);
        }
        await tx.order.update({
          where: { id: order.id },
          data: { groupOrderId: id, groupShares, creditApplied: creditTotal, grandTotal: order.grandTotal - creditTotal },
        });
      });

      // The host's own card part, authorised now — the host is here to do SCA.
      const hostAuth = hostCard > 0
        ? await psp.authorise({
            orderId: order.id, amount: hostCard, rail: hostMethod!.type as PspRail,
            methodRef: hostMethod!.providerRef, customerRef: hostId, idempotencyKey: `auth_${order.id}_host`,
          })
        : null;

      await prisma.$transaction(async (tx) => {
        for (const share of priced.shares) {
          const card = cardPartOf(share.participantId, share.amountDue);
          if (card <= 0) continue;
          const participant = groupRow.participants.find((p) => p.id === share.participantId)!;
          const isHost = participant.id === host.id;
          const [guestMethodId, guestRef] = (participant.paymentRef ?? ":").split(":");
          // Recorded at the share, not the hold. A guest's hold was placed for
          // their locked share and a re-price can only have shrunk it (a rise
          // was refused above). Capture at delivery is split across payments in
          // proportion to this amount, so it must be what each person owes; the
          // excess of the real hold is released by the partial capture.
          await tx.payment.create({
            data: {
              orderId: order.id,
              methodId: isHost ? hostMethod!.id : guestMethodId || null,
              status: isHost && hostAuth?.requiresAction ? "REQUIRES_ACTION" : "AUTHORISED",
              authorisedAmount: card,
              providerRef: isHost ? hostAuth!.providerRef : guestRef || null,
              providerPayload: { groupParticipantId: participant.id, share: share.amountDue, credit: credits.get(participant.id) ?? 0 },
              authorisedAt: new Date(),
            },
          });
        }
        await tx.groupOrder.update({ where: { id }, data: { placedOrderId: order.id } });
        await emit(tx, "group_order.placed", { orderId: order.id, participants: priced.shares.length }, {
          aggregate: "group_order", aggregateId: id, correlationId: correlationId(), actorType: "CUSTOMER", actorId: hostId,
        });
      });

      holdsAttached = true;

      // Guests who dropped out keep nothing held, nor do those whose credit
      // now covers all of a share that shrank.
      await releaseGuestHolds(
        groupRow.participants.filter((p) => {
          const share = priced.shares.find((s) => s.participantId === p.id);
          return p.id !== host.id && (!share || cardPartOf(p.id, share.amountDue) <= 0);
        }),
      );

      if (!hostAuth?.requiresAction) {
        await prisma.$transaction([
          prisma.order.update({ where: { id: order.id }, data: { status: "AWAITING_MERCHANT" } }),
          prisma.orderEvent.create({ data: { orderId: order.id, status: "AWAITING_MERCHANT", actorType: "SYSTEM" } }),
        ]);
      }

      reply.code(201);
      return {
        orderId: order.id,
        reference: order.reference,
        grandTotal: order.grandTotal - creditTotal,
        creditApplied: creditTotal,
        shares: priced.shares.map((s) => ({
          participantId: s.participantId,
          amount: s.amountDue,
          credit: credits.get(s.participantId) ?? 0,
        })),
        requiresAction: hostAuth?.requiresAction ?? false,
        actionToken: hostAuth?.actionToken ?? null,
      };
    } catch (error) {
      // Undo cleanly: an order created before the failure is cancelled through
      // the normal unwind, and the group goes back to LOCKED so the host can
      // try again. Guests' holds stay; they are still valid for their shares.
      if (placedId) {
        const orderId = placedId;
        await prisma.$transaction(async (tx) => {
          await tx.order.updateMany({
            where: { id: orderId, status: "PENDING_PAYMENT" },
            data: { status: "CANCELLED", cancelledAt: new Date(), cancellationReason: "GROUP_PLACEMENT_FAILED", cancellationCharge: 0 },
          });
          await emit(tx, "order.cancelled", { charge: 0, reason: "GROUP_PLACEMENT_FAILED" }, {
            aggregate: "order", aggregateId: orderId, correlationId: correlationId(), actorType: "SYSTEM",
          });
        });
        // Give spent credit back now rather than when the outbox gets to it;
        // the unwind is idempotent, so the outbox run then finds nothing to do.
        await releaseOrderFunds(orderId, 0).catch(() => undefined);
      }
      // Once guests' holds are attached to the order, the order's unwind owns
      // them and will release them; the group cannot reuse them, so it ends.
      await prisma.groupOrder.update({
        where: { id },
        data: holdsAttached ? { status: "CANCELLED" } : { status: "LOCKED", placedOrderId: null },
      });
      if (error instanceof InsufficientCreditError) {
        throw badRequest("CREDIT_CHANGED", "Someone's credit changed while placing. Please try again.");
      }
      throw error;
    }
  });

  /** Host: abandon. Every hold is released. */
  app.delete("/group-orders/:id", customer, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const groupRow = await hostGroup(id, request.userId!);
    if (groupRow.status === "PLACED") throw conflict("GROUP_PLACED", "Cancel the order itself instead.");
    await releaseGuestHolds(groupRow.participants);
    await prisma.groupOrder.update({ where: { id }, data: { status: "CANCELLED" } });
    return { status: "CANCELLED" };
  });
}

type GroupRow = Prisma.GroupOrderGetPayload<{ include: { participants: { include: { items: true } } } }>;

async function membership(id: string, userId: string) {
  const groupRow = await prisma.groupOrder.findUnique({
    where: { id },
    include: { participants: { include: { items: true }, orderBy: JOIN_ORDER } },
  });
  const me = groupRow?.participants.find((p) => p.userId === userId && p.status !== "LEFT");
  if (!groupRow || !me) throw notFound("Group order");
  return { groupRow, me };
}

async function hostGroup(id: string, userId: string) {
  const { groupRow } = await membership(id, userId);
  if (groupRow.hostId !== userId) throw forbidden("Only the host can do that.");
  return groupRow;
}

/**
 * Price the group basket through checkout, then split that exact quote.
 * With `resolve`, unconfirmed guests are first dropped or moved to the host.
 */
async function priceShares(groupRow: GroupRow, resolve: { confirmed: Set<string>; policy: group.UnpaidPolicy } | null) {
  const active = groupRow.participants.filter((p) => p.status !== "LEFT" && p.items.length > 0);
  if (active.length === 0) throw badRequest("CART_EMPTY", "Nobody has added anything yet.");

  const productIds = [...new Set(active.flatMap((p) => p.items.map((i) => i.productId)))];
  const optionIds = [...new Set(active.flatMap((p) => p.items.flatMap((i) => i.optionIds)))];
  const [products, options] = await Promise.all([
    prisma.product.findMany({ where: { id: { in: productIds } } }),
    prisma.option.findMany({ where: { id: { in: optionIds } } }),
  ]);

  let participants: group.Participant[] = active.map((p) => ({
    participantId: p.id,
    lines: p.items.map((item): QuoteLine => {
      const product = products.find((x) => x.id === item.productId)!;
      return {
        productId: product.id,
        name: product.name,
        unitPrice: product.price,
        quantity: item.quantity,
        vatCategory: product.vatCategory as VatCategory,
        depositScheme: product.depositScheme,
        optionsDelta: item.optionIds.reduce((sum, oid) => sum + (options.find((o) => o.id === oid)?.priceDelta ?? 0), 0),
        minimumAge: product.minimumAge,
      };
    }),
  }));

  const hostParticipant = groupRow.participants.find((p) => p.userId === groupRow.hostId)!;
  if (resolve) {
    participants = group.resolveUnpaid(participants, resolve.confirmed, hostParticipant.id, resolve.policy);
  }
  // Items follow the participants that remain, so the order matches the shares.
  const itemsOf = (participantId: string) => {
    const original = active.find((p) => p.id === participantId);
    const kept = participants.find((p) => p.participantId === participantId);
    if (!kept) return [];
    const own = original?.items ?? [];
    // HOST_COVERS moved orphaned lines onto the host.
    const adopted = participantId === hostParticipant.id && resolve
      ? active.filter((p) => p.id !== hostParticipant.id && !resolve.confirmed.has(p.id)).flatMap((p) => p.items)
      : [];
    return [...own, ...(resolve?.policy === "HOST_COVERS" ? adopted : [])];
  };

  const basket: Basket = {
    kind: "ITEMS",
    merchantId: groupRow.merchantId,
    items: participants.flatMap((p) =>
      itemsOf(p.participantId).map((i) => ({ productId: i.productId, quantity: i.quantity, optionIds: i.optionIds, note: i.note })),
    ),
    source: "GROUP",
    sourceId: groupRow.id,
  };
  const input: CheckoutInput = { addressId: groupRow.addressId, tipAmount: 0, useCredit: false, fulfilmentMode: "ASAP" };
  const { quote, deliveryTreatment, dropped } = await priceCart(groupRow.hostId, input, basket);
  if (dropped.length > 0) {
    throw badRequest("ITEMS_UNAVAILABLE", "Some items are no longer available.", { productIds: dropped });
  }

  const shares = group.apportionShares({
    participants,
    deliveryFee: quote.deliveryFee + quote.smallBasketSurcharge,
    serviceFee: quote.serviceFee,
    discountTotal: quote.discountTotal,
    deliveryTreatment,
  });
  // Rounding inside a share's own floor can leave a cent; it goes to the host,
  // so guests are never charged more than their exact share.
  const sum = shares.reduce((s, x) => s + x.amountDue, 0);
  const drift = quote.grandTotal - sum;
  if (drift !== 0) {
    const hostShare = shares.find((s) => s.participantId === hostParticipant.id);
    if (hostShare) hostShare.amountDue += drift;
  }

  return { shares, total: quote.grandTotal, basket, input };
}

async function assertOldEnough(userId: string, participantId: string) {
  const items = await prisma.groupItem.findMany({ where: { participantId }, include: { product: { select: { minimumAge: true } } } });
  const requiredAge = items.reduce<number | null>((max, i) => {
    const age = i.product.minimumAge;
    return age != null && (max == null || age > max) ? age : max;
  }, null);
  if (requiredAge == null) return;
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { dateOfBirth: true } });
  if (!user.dateOfBirth || !isOldEnough(user.dateOfBirth, requiredAge)) {
    throw badRequest("AGE_RESTRICTED", "You do not meet the minimum age for one or more of your items.", { requiredAge });
  }
}

/** What a customer can spend from their wallet right now. */
async function spendableCredit(userId: string) {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { grantedBalance: true, purchasedBalance: true },
  });
  return Math.max(0, user.grantedBalance) + Math.max(0, user.purchasedBalance);
}

async function releaseGuestHolds(participants: { paymentRef: string | null }[]) {
  for (const p of participants) {
    const ref = p.paymentRef?.split(":")[1];
    if (ref) await psp.void(ref, `group-release-${ref}`).catch(() => undefined);
  }
}

async function view(id: string, userId: string) {
  const { groupRow } = await membership(id, userId);
  const isHost = groupRow.hostId === userId;
  return {
    id: groupRow.id,
    status: groupRow.status,
    joinCode: groupRow.status === "OPEN" ? groupRow.joinCode : null,
    expiresAt: groupRow.expiresAt,
    isHost,
    unpaidPolicy: groupRow.unpaidPolicy,
    placedOrderId: groupRow.placedOrderId,
    participants: groupRow.participants
      .filter((p) => p.status !== "LEFT")
      .map((p) => ({
        id: p.id,
        isYou: p.userId === userId,
        isHost: p.userId === groupRow.hostId,
        status: p.status,
        // Everyone sees what everyone ordered — it is one delivery. Amounts are
        // shown to their owner and the host only.
        items: p.items.map((i) => ({ productId: i.productId, quantity: i.quantity, optionIds: i.optionIds, note: i.note })),
        amountDue: p.userId === userId || isHost ? p.amountDue : null,
        creditReserved: p.userId === userId || isHost ? p.creditReserved : null,
      })),
  };
}

/** Abandoned groups: past expiry and never placed. Holds released. */
export async function expireGroupOrders(now = new Date()) {
  const stale = await prisma.groupOrder.findMany({
    where: { status: { in: ["OPEN", "LOCKED"] }, expiresAt: { lte: now } },
    include: { participants: true },
    take: 200,
  });
  for (const row of stale) {
    const moved = await prisma.groupOrder.updateMany({
      where: { id: row.id, status: { in: ["OPEN", "LOCKED"] } },
      data: { status: "CANCELLED" },
    });
    if (moved.count === 1) await releaseGuestHolds(row.participants);
  }
  return { expired: stale.length };
}
