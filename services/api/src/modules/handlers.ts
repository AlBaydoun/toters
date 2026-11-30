import { on } from "../lib/outbox.js";
import { prisma } from "../lib/prisma.js";
import { observe, increment } from "../lib/observability.js";
import { awardOrderRewards } from "./loyalty.js";
import { awardCashback } from "./cashback.js";
import type { OrderDeliveredPayload } from "@liefero/shared";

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

  /** Cashback. Idempotent via the unique constraint on CashbackAward.orderId. */
  on("cashback.award", ["order.delivered"], async (_payload, ctx) => {
    const result = await awardCashback(ctx.aggregateId);
    if (result) observe("cashback.awarded_cents", result.amount);
  });

  /**
   * Feed delivery actuals into the prediction models.
   *
   * This is the only reason the ETA model is better than a constant: it needs a
   * record of what we promised against what happened.
   */
  on("prediction.record_actuals", ["order.delivered"], async (payload) => {
    const data = payload as OrderDeliveredPayload;

    if (data.promisedEtaMinutes != null) {
      // Signed error, so systematic optimism is visible rather than averaging
      // out against systematic pessimism.
      observe("eta.error_minutes", data.actualMinutes - data.promisedEtaMinutes, {
        merchantId: data.merchantId ?? "none",
      });
    }
    if (data.actualPrepSeconds != null && data.merchantId) {
      observe("prep.actual_seconds", data.actualPrepSeconds, { merchantId: data.merchantId });

      // Blend into the merchant's rolling estimate. Weighted towards history so
      // one slow Saturday does not reset the model.
      const merchant = await prisma.merchant.findUnique({ where: { id: data.merchantId } });
      if (merchant) {
        const blended = Math.round(merchant.avgPrepSeconds * 0.85 + data.actualPrepSeconds * 0.15);
        await prisma.merchant.update({
          where: { id: data.merchantId },
          data: { avgPrepSeconds: Math.max(120, Math.min(5400, blended)) },
        });
      }
    }
    if (data.actualTravelSeconds != null && data.distanceKm != null && data.distanceKm > 0) {
      const kmh = data.distanceKm / (data.actualTravelSeconds / 3600);
      // Filter implausible speeds: a GPS glitch or a courier on a train would
      // otherwise poison the speed model.
      if (kmh > 2 && kmh < 60) {
        observe("courier.speed_kmh", kmh);
      }
    }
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
