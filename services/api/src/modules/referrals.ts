import type { FastifyInstance } from "fastify";
import { randomInt } from "node:crypto";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { badRequest, conflict, notFound } from "../lib/errors.js";
import { emit } from "../lib/outbox.js";
import { correlationId } from "../lib/observability.js";
import { grantCredit } from "../lib/ledger.js";
import { gateReferral } from "./risk.js";
import { referral as ref } from "@liefero/shared";

/**
 * Referrals: "give €5, get €5".
 *
 * Both rewards are GRANTED credit — spendable, never paid out as money — and
 * neither is paid on signup, which is what every farmed programme pays for:
 *
 *  - The referee is rewarded when their first qualifying order is delivered,
 *    not when they register. An account that never orders earns nothing.
 *  - The referrer is rewarded only after that order has also stood unrefunded
 *    through the hold period, has passed the identity checks in
 *    risk.gateReferral (shared device, card, address, circularity), and is
 *    within the monthly cap.
 *
 * A code can be applied only by a genuinely new customer, within a short
 * window of signing up. Otherwise every existing customer would hunt for a
 * friend's code before their next order.
 */

/** A referee must apply a code within this many days of creating the account. */
export const APPLY_WINDOW_DAYS = 14;
/** …and place the qualifying order within this many days of applying it. */
export const QUALIFY_WINDOW_DAYS = 30;

export default async function referralRoutes(app: FastifyInstance) {
  const customer = { preHandler: app.requireActor("CUSTOMER") };

  app.get("/me/referral", customer, async (request) => {
    const userId = request.userId!;
    const code = await ensureCode(userId);
    const made = await prisma.referral.findMany({
      where: { referrerId: userId },
      select: { status: true, paidAt: true, referrerReward: true },
    });

    return {
      code,
      rewards: {
        friendGets: ref.REFEREE_REWARD,
        youGet: ref.REFERRER_REWARD,
        qualifyingOrderMinimum: ref.QUALIFYING_ORDER_MIN,
        holdDays: ref.REFERRER_HOLD_DAYS,
      },
      // Stated up front so nobody is surprised by the conditions afterwards.
      terms:
        `Dein Freund erhält ${euros(ref.REFEREE_REWARD)} Guthaben nach seiner ersten Bestellung ab ` +
        `${euros(ref.QUALIFYING_ORDER_MIN)}. Du erhältst ${euros(ref.REFERRER_REWARD)}, sobald diese ` +
        `Bestellung ${ref.REFERRER_HOLD_DAYS} Tage ohne Erstattung geblieben ist. ` +
        `Höchstens ${ref.MONTHLY_PAID_REFERRAL_CAP} Prämien pro Monat. Guthaben ist nicht auszahlbar.`,
      stats: {
        invited: made.length,
        pending: made.filter((r) => !r.paidAt && r.status !== "REJECTED").length,
        rewarded: made.filter((r) => r.paidAt).length,
        earned: made.reduce((sum, r) => sum + (r.paidAt ? r.referrerReward : 0), 0),
      },
    };
  });

  app.post("/me/referral/apply", customer, async (request, reply) => {
    const { code: raw } = z.object({ code: z.string().max(32) }).parse(request.body);
    const userId = request.userId!;

    if (!ref.isValidReferralCode(raw)) throw badRequest("REFERRAL_CODE_INVALID", "Dieser Code ist ungültig.");
    const code = ref.normaliseReferralCode(raw);

    const [me, referrer, existing, orders] = await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { createdAt: true } }),
      prisma.user.findUnique({ where: { referralCode: code }, select: { id: true } }),
      prisma.referral.findUnique({ where: { refereeId: userId } }),
      prisma.order.count({ where: { userId, status: { in: ["DELIVERED", "SETTLED"] } } }),
    ]);

    if (!referrer) throw notFound("Referral code");
    if (referrer.id === userId) throw badRequest("SELF_REFERRAL", "Du kannst deinen eigenen Code nicht verwenden.");
    if (existing) throw conflict("ALREADY_REFERRED", "Du hast bereits einen Empfehlungscode eingelöst.");
    if (orders > 0) {
      throw badRequest("NOT_A_NEW_CUSTOMER", "Empfehlungscodes gelten nur für Neukund:innen vor der ersten Bestellung.");
    }
    if (Date.now() - me.createdAt.getTime() > APPLY_WINDOW_DAYS * 86_400_000) {
      throw badRequest("APPLY_WINDOW_CLOSED", `Codes können nur in den ersten ${APPLY_WINDOW_DAYS} Tagen eingelöst werden.`);
    }

    try {
      const created = await prisma.$transaction(async (tx) => {
        const referral = await tx.referral.create({
          data: { referrerId: referrer.id, refereeId: userId, code },
        });
        await emit(tx, "referral.applied", { referrerId: referrer.id }, {
          aggregate: "referral", aggregateId: referral.id,
          correlationId: correlationId(), actorType: "CUSTOMER", actorId: userId,
        });
        return referral;
      });
      reply.code(201);
      return {
        id: created.id,
        status: created.status,
        reward: ref.REFEREE_REWARD,
        unlocksWith: `Deine erste Bestellung ab ${euros(ref.QUALIFYING_ORDER_MIN)}`,
      };
    } catch (error) {
      // Two taps racing: the unique refereeId lets exactly one through.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw conflict("ALREADY_REFERRED", "Du hast bereits einen Empfehlungscode eingelöst.");
      }
      throw error;
    }
  });
}

/** Issue a code on first request. Retries on the (rare) collision. */
export async function ensureCode(userId: string): Promise<string> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { referralCode: true } });
  if (user.referralCode) return user.referralCode;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = ref.generateReferralCode(() => randomInt(0, 1_000_000) / 1_000_000);
    const claimed = await prisma.user
      .updateMany({ where: { id: userId, referralCode: null }, data: { referralCode: code } })
      .catch((error: unknown) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return null;
        throw error;
      });
    if (claimed === null) continue; // Someone else holds that code.
    // count 0 means a concurrent request already issued one; return that.
    const fresh = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { referralCode: true } });
    if (fresh.referralCode) return fresh.referralCode;
  }
  throw new Error("Could not issue a unique referral code");
}

/**
 * On delivery: does this order qualify the referee, and if so reward them.
 *
 * Idempotent. The qualifying order is claimed with a conditional update, so a
 * replayed delivery event cannot reward twice or swap in a different order.
 */
export async function qualifyReferral(orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { id: true, userId: true, itemsSubtotal: true, discountTotal: true, deliveredAt: true },
  });
  if (!order?.deliveredAt) return null;

  const referral = await prisma.referral.findUnique({ where: { refereeId: order.userId } });
  if (!referral || referral.qualifyingOrderId) return null;
  if (order.deliveredAt.getTime() - referral.createdAt.getTime() > QUALIFY_WINDOW_DAYS * 86_400_000) return null;

  // The basket the customer chose, before discounts they did not pay for.
  const basket = order.itemsSubtotal - order.discountTotal;
  if (basket < ref.QUALIFYING_ORDER_MIN) return null;

  const claimed = await prisma.referral.updateMany({
    where: { id: referral.id, qualifyingOrderId: null },
    data: { qualifyingOrderId: order.id },
  });
  if (claimed.count !== 1) return null;

  // Identity checks now, when there is a real order to judge by.
  const verdict = await gateReferral(referral.id);
  if (!verdict.payable) return { qualified: true, refereeRewarded: false, reason: verdict.reason };

  const reward = ref.refereeRewardFor(true, basket);
  await prisma.$transaction(async (tx) => {
    const marked = await tx.referral.updateMany({
      where: { id: referral.id, refereeRewardedAt: null },
      data: { refereeRewardedAt: new Date(), refereeReward: reward },
    });
    if (marked.count !== 1) return;
    await grantCredit(tx, {
      userId: order.userId,
      orderId: order.id,
      amount: reward,
      reason: "REFERRAL",
      note: "Willkommensguthaben (Empfehlung)",
    });
  });
  return { qualified: true, refereeRewarded: true, reward };
}

/**
 * Pay referrers whose referee's order has stood through the hold period.
 * Safe to overlap with itself: each payout claims its row before granting.
 */
export async function runReferralPayouts(now = new Date()) {
  const due = await prisma.referral.findMany({
    where: { status: "APPROVED", paidAt: null, qualifyingOrderId: { not: null } },
    take: 500,
  });
  const report = { paid: 0, waiting: 0, declined: 0 };

  for (const referral of due) {
    const order = await prisma.order.findUnique({
      where: { id: referral.qualifyingOrderId! },
      include: { payments: true, creditEntries: { select: { reason: true } } },
    });
    const refunded =
      order == null ||
      order.status === "CANCELLED" ||
      order.payments.some((p) => p.refundedAmount > 0) ||
      order.creditEntries.some((e) => e.reason === "REFUND_GROCERY_ISSUE" || e.reason === "GOODWILL");

    const paidLast30d = await prisma.referral.count({
      where: { referrerId: referral.referrerId, paidAt: { gte: new Date(now.getTime() - 30 * 86_400_000) } },
    });

    const decision = ref.decideReferrerPayout({
      referrerId: referral.referrerId,
      refereeId: referral.refereeId,
      qualifyingOrderTotal: order ? order.itemsSubtotal - order.discountTotal : null,
      deliveredAt: order?.deliveredAt?.getTime() ?? null,
      refunded,
      paidReferralsLast30d: paidLast30d,
      riskPayable: referral.status === "APPROVED",
      now: now.getTime(),
    });

    if (!decision.pay) {
      if (decision.reason === "HOLD_PERIOD" || decision.reason === "MONTHLY_CAP_REACHED") {
        report.waiting += 1;
      } else {
        await prisma.referral.update({
          where: { id: referral.id },
          data: { status: "REJECTED", rejectReason: decision.reason },
        });
        report.declined += 1;
      }
      continue;
    }

    const paid = await prisma.$transaction(async (tx) => {
      const claimed = await tx.referral.updateMany({
        where: { id: referral.id, paidAt: null },
        data: { paidAt: now, referrerReward: ref.REFERRER_REWARD, status: "PAID" },
      });
      if (claimed.count !== 1) return false;
      await grantCredit(tx, {
        userId: referral.referrerId,
        amount: ref.REFERRER_REWARD,
        reason: "REFERRAL",
        note: "Empfehlungsprämie",
      });
      await emit(tx, "referral.paid", { referrerId: referral.referrerId, amount: ref.REFERRER_REWARD }, {
        aggregate: "referral", aggregateId: referral.id, correlationId: correlationId(),
      });
      return true;
    });
    if (paid) report.paid += 1;
  }

  return report;
}

function euros(cents: number) {
  return `${(cents / 100).toFixed(2).replace(".", ",")} €`;
}
