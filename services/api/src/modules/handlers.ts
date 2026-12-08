import { on } from "../lib/outbox.js";
import { prisma } from "../lib/prisma.js";
import { observe, increment } from "../lib/observability.js";
import { awardOrderRewards } from "./loyalty.js";
import { awardCashback } from "./cashback.js";
import { trainEta, recordPrep, predictPrep } from "../lib/intelligence.js";
import { releaseOrderFunds } from "../lib/settlement.js";
import { qualifyReferral } from "./referrals.js";
import { registerEmailHandlers } from "./emails.js";
import { registerNotificationHandlers } from "./notifications.js";
import type { OrderDeliveredPayload, etaModel } from "@liefero/shared";

/**
 * Event handlers.
 *
 * These replace the try/catch blocks that used to sit inline in delivery
 * settlement. The difference matters: a catch block that swallows a failure
 * means a delivered customer silently never gets credited and nobody finds out.
 * A handler that throws gets retried, and if it keeps failing the event is
 * parked where someone will see it.
 *
 * Every handler here must be idempotent. The runner skips handlers that already
 * succeeded for an event, but a handler whose own writes are not guarded would
 * still double-credit on a partial-failure retry.
 */
export function registerHandlers(): void {
  registerEmailHandlers();
  registerNotificationHandlers();

  /**
   * Loyalty points. Idempotent via awardOrderRewards' own check that the order
   * is delivered, plus the ledger being append-only per order.
   */
  on("loyalty.award", ["order.delivered"], async (_payload, ctx) => {
    const existing = await prisma.loyaltyTransaction.findFirst({
      where: { orderId: ctx.aggregateId, points: { gt: 0 } },
    });
    if (existing) return;

    const result = await awardOrderRewards(ctx.aggregateId);
    if (result) observe("loyalty.points_awarded", result.pointsAwarded);
  });

  /**
   * Unwind the money on an order that will not be fulfilled.
   *
   * The request path runs this eagerly; this handler is what makes it certain.
   * It was queued in the same transaction as the status change, so there is no
   * window in which an order is cancelled but its card hold and credit are
   * forgotten. releaseOrderFunds is idempotent, so the double run is harmless.
   */
  on("settlement.release", ["order.cancelled", "order.rejected"], async (payload, ctx) => {
    const charge = Number((payload as { charge?: unknown }).charge ?? 0);
    const unwind = await releaseOrderFunds(ctx.aggregateId, Number.isFinite(charge) ? charge : 0);
    if (unwind.uncollected > 0) observe("settlement.uncollected_cents", unwind.uncollected);
  });

  /** Referee reward on a first qualifying delivery. Idempotent via a claimed row. */
  on("referral.qualify", ["order.delivered"], async (_payload, ctx) => {
    const result = await qualifyReferral(ctx.aggregateId);
    if (result?.refereeRewarded) increment("referral.referee_rewarded");
  });

  /** Cashback. Idempotent via the unique constraint on CashbackAward.orderId. */
  on("cashback.award", ["order.delivered"], async (_payload, ctx) => {
    const result = await awardCashback(ctx.aggregateId);
    if (result) observe("cashback.awarded_cents", result.amount);
  });

  /**
   * Train the ETA model on what actually happened.
   *
   * Reads the features frozen on the order at checkout rather than rebuilding
   * them now. At checkout there was no courier and a different demand picture;
   * training on today's view of that order would teach the model from
   * information it never has when it makes a promise.
   */
  on("prediction.train_eta", ["order.delivered"], async (payload, ctx) => {
    const data = payload as OrderDeliveredPayload;
    const order = await prisma.order.findUnique({
      where: { id: ctx.aggregateId },
      select: { etaFeatures: true, etaMinutes: true },
    });
    if (!order?.etaFeatures) return; // Placed before the model existed.

    await trainEta(
      order.etaFeatures as unknown as etaModel.EtaFeatures,
      data.actualMinutes,
      order.etaMinutes,
    );

    if (data.promisedEtaMinutes != null) {
      // Signed, so systematic optimism is visible rather than averaging out.
      observe("eta.error_minutes", data.actualMinutes - data.promisedEtaMinutes, {
        merchantId: data.merchantId ?? "none",
      });
    }
  });

  /** Record actual prep time into the hierarchical prep model. */
  on("prediction.record_prep", ["order.delivered"], async (payload) => {
    const data = payload as OrderDeliveredPayload;
    if (!data.merchantId || data.actualPrepSeconds == null || !data.acceptedAt) return;

    const merchant = await prisma.merchant.findUnique({
      where: { id: data.merchantId },
      select: { type: true },
    });
    if (!merchant) return;

    await recordPrep(data.merchantId, merchant.type, new Date(data.acceptedAt), data.actualPrepSeconds);

    // Keep the merchant's cached all-day figure in step with the model. List
    // views read this one number per card instead of querying the model a
    // hundred times per page.
    const estimate = await predictPrep(data.merchantId, merchant.type, new Date(data.acceptedAt));
    await prisma.merchant.update({
      where: { id: data.merchantId },
      data: { avgPrepSeconds: estimate.medianSeconds },
    });
  });

  /** Observed courier speed, feeding the travel-time estimate. */
  on("prediction.record_speed", ["order.delivered"], async (payload) => {
    const data = payload as OrderDeliveredPayload;
    if (data.actualTravelSeconds == null || data.distanceKm == null || data.distanceKm <= 0) return;
    const kmh = data.distanceKm / (data.actualTravelSeconds / 3600);
    // A GPS glitch or a courier on a tram would otherwise poison the estimate.
    if (kmh > 2 && kmh < 60) observe("courier.speed_kmh", kmh);
  });

  /** Counters for the operational dashboard. */
  on("metrics.order_counters", ["order.placed", "order.delivered", "order.cancelled", "order.rejected"],
    async (_payload, ctx) => {
      increment("orders.by_event", { event: ctx.name });
    });

  on("metrics.money_counters", ["payment.captured", "wallet.topped_up", "cashback.awarded"],
    async (payload, ctx) => {
      const amount =
        typeof payload === "object" && payload !== null && "amount" in payload
          ? Number((payload as { amount: unknown }).amount)
          : 0;
      if (Number.isFinite(amount)) observe("money.by_event", amount, { event: ctx.name });
    });
}
