import { prisma } from "./prisma.js";
import { subscription as sub } from "@liefero/shared";

/**
 * The plan as it applies to one subscription: the catalogue plan with the
 * trial this subscriber was actually given. Every period, cancellation and
 * withdrawal calculation goes through this, so a returning subscriber's
 * timeline has no trial in it.
 */
export function planFor(row: { planCode: string; trialDays: number }): sub.Plan | null {
  const plan = sub.PLANS[row.planCode];
  return plan ? { ...plan, trialDays: row.trialDays } : null;
}

/**
 * The subscription a customer has benefits from right now, if any.
 *
 * CANCELLING still counts. Under §312k BGB a cancellation takes effect at the
 * end of what was paid for, and the customer keeps the service until then —
 * withdrawing benefits the moment they press "cancel" would mean they paid for
 * a period they cannot use.
 *
 * An unpaid period counts only through the dunning grace week. Before, a failed
 * renewal left the benefits running indefinitely.
 */
export async function liveSubscription(userId: string, at: Date = new Date()) {
  const row = await prisma.subscription.findFirst({
    where: {
      userId,
      status: { in: ["TRIALING", "ACTIVE", "CANCELLING"] },
    },
    orderBy: { startedAt: "desc" },
  });
  if (!row) return null;
  if (row.cancelEffectiveAt && row.cancelEffectiveAt <= at) return null;
  if (row.startedAt > at) return null;

  const plan = planFor(row);
  if (!plan) return null;

  const period = sub.currentPeriod(plan, row.startedAt, at);
  if (!period.inTrial) {
    const invoice = await prisma.subscriptionInvoice.findUnique({
      where: { subscriptionId_periodStart: { subscriptionId: row.id, periodStart: period.start } },
      select: { status: true },
    });
    if (!sub.benefitsActive(period.start, invoice?.status ?? null, at)) return null;
  }

  return { subscription: row, plan };
}
