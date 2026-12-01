import { type Money, applyBps } from "./money.js";

/**
 * Liefero Plus — the subscription tier.
 *
 * German consumer law shapes this more than product preference does, and a
 * subscription that is merely "built" is very likely non-compliant. Three rules
 * are encoded here as code rather than as policy text:
 *
 *  - §312k BGB, the cancellation button (Kündigungsbutton, since July 2022).
 *    Cancelling must be as easy as subscribing: a permanently reachable
 *    "Verträge hier kündigen" button, a confirmation step, and an immediate
 *    confirmation on a durable medium stating when the cancellation was received
 *    and when it takes effect. Without it, the customer may cancel at any time
 *    with no notice at all.
 *  - §309 Nr. 9 BGB, as amended by the Faire-Verbraucherverträge-Gesetz (March
 *    2022). An initial term may not exceed two years; after it, a contract may
 *    only continue for an INDEFINITE period, cancellable at any time with at most
 *    one month's notice. An annual plan therefore may not silently renew for
 *    another year.
 *  - §356 / §357a BGB, the 14-day withdrawal right. If the customer expressly
 *    asked for the service to start immediately and then withdraws, they owe the
 *    value of what they used — pro rata by time. Without that express request,
 *    they owe nothing.
 */

export type PlanInterval = "MONTHLY" | "ANNUAL";

export interface Plan {
  code: string;
  interval: PlanInterval;
  /** Price per billing period, gross cents. */
  price: Money;
  /** Initial term in months. §309 Nr. 9(a) caps this at 24. */
  initialTermMonths: number;
  /**
   * What the contract becomes after the initial term. Always one month: under
   * §309 Nr. 9(b) it must continue indefinitely and be cancellable monthly.
   */
  renewalTermMonths: 1;
  /** Price per renewal month after the initial term, gross cents. */
  renewalMonthlyPrice: Money;
  benefits: PlanBenefits;
  trialDays: number;
}

export interface PlanBenefits {
  /** Delivery is free on baskets at or above this, gross cents. */
  freeDeliveryThreshold: Money;
  /** Discount on the service fee, basis points. */
  serviceFeeDiscountBps: number;
  /** Added to the customer's cashback rate, basis points. */
  cashbackBoostBps: number;
}

const PLUS_BENEFITS: PlanBenefits = {
  freeDeliveryThreshold: 1500,
  serviceFeeDiscountBps: 5000,
  cashbackBoostBps: 200,
};

export const PLANS: Record<string, Plan> = {
  PLUS_MONTHLY: {
    code: "PLUS_MONTHLY",
    interval: "MONTHLY",
    price: 499,
    initialTermMonths: 1,
    renewalTermMonths: 1,
    renewalMonthlyPrice: 499,
    benefits: PLUS_BENEFITS,
    trialDays: 30,
  },
  PLUS_ANNUAL: {
    code: "PLUS_ANNUAL",
    interval: "ANNUAL",
    price: 4788,
    initialTermMonths: 12,
    renewalTermMonths: 1,
    // After the first year the contract continues monthly at the annual
    // equivalent, not at the higher monthly list price. Disclosed at signup, and
    // it avoids anything that reads as a price rise hidden in a renewal.
    renewalMonthlyPrice: 399,
    benefits: PLUS_BENEFITS,
    trialDays: 0,
  },
};

/** Throws on a plan that would breach §309 Nr. 9 — a misconfiguration, not a runtime case. */
export function assertPlanCompliant(plan: Plan): void {
  if (plan.initialTermMonths > 24) {
    throw new Error(`${plan.code}: initial term over 24 months breaches §309 Nr. 9(a) BGB`);
  }
  if (plan.renewalTermMonths !== 1) {
    throw new Error(`${plan.code}: renewal must be monthly-cancellable under §309 Nr. 9(b) BGB`);
  }
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

/**
 * Add calendar months, clamping to the last day of the target month.
 *
 * 31 January + 1 month is 28/29 February, not 3 March. Naive Date arithmetic
 * rolls over, which bills someone on the wrong day and, compounded over months,
 * drifts their renewal date permanently.
 */
export function addMonths(date: Date, months: number): Date {
  const result = new Date(date.getTime());
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

export interface SubscriptionTimeline {
  startedAt: Date;
  trialEndsAt: Date | null;
  /** When paid service begins: after the trial, or at start. */
  paidFrom: Date;
  initialTermEndsAt: Date;
  /** Last moment the 14-day withdrawal right can be exercised. */
  withdrawalDeadline: Date;
}

export function timeline(plan: Plan, startedAt: Date): SubscriptionTimeline {
  const trialEndsAt = plan.trialDays > 0 ? addDays(startedAt, plan.trialDays) : null;
  const paidFrom = trialEndsAt ?? startedAt;
  return {
    startedAt,
    trialEndsAt,
    paidFrom,
    initialTermEndsAt: addMonths(paidFrom, plan.initialTermMonths),
    withdrawalDeadline: addDays(startedAt, 14),
  };
}

/** The current billing period containing `at`, and its price. */
export function currentPeriod(plan: Plan, startedAt: Date, at: Date): {
  start: Date;
  end: Date;
  price: Money;
  inInitialTerm: boolean;
  inTrial: boolean;
} {
  const t = timeline(plan, startedAt);

  if (t.trialEndsAt && at < t.trialEndsAt) {
    return { start: startedAt, end: t.trialEndsAt, price: 0, inInitialTerm: true, inTrial: true };
  }

  if (at < t.initialTermEndsAt) {
    // Initial term: one period for an annual plan, monthly periods for monthly.
    const months = plan.interval === "ANNUAL" ? plan.initialTermMonths : 1;
    let start = t.paidFrom;
    let end = addMonths(start, months);
    while (end <= at) {
      start = end;
      end = addMonths(start, months);
    }
    return { start, end, price: plan.price, inInitialTerm: true, inTrial: false };
  }

  // After the initial term: indefinite, monthly, at the renewal price.
  let start = t.initialTermEndsAt;
  let end = addMonths(start, 1);
  while (end <= at) {
    start = end;
    end = addMonths(start, 1);
  }
  return { start, end, price: plan.renewalMonthlyPrice, inInitialTerm: false, inTrial: false };
}

// ---------------------------------------------------------------------------
// Cancellation — §312k BGB
// ---------------------------------------------------------------------------

/** The exact labels §312k requires. Served by the API so a client cannot get them wrong. */
// ---------------------------------------------------------------------------
// Failed renewals (dunning)
// ---------------------------------------------------------------------------

/**
 * Retry a failed renewal one, three and six days into the period, and keep the
 * benefits for seven days while we do. Cards fail for dull reasons — a new card
 * number, a daily limit — and most recover within days.
 *
 * Without this a failed renewal left the subscription ACTIVE with the benefits
 * running indefinitely, and the failed invoice was never charged again.
 */
export const DUNNING_RETRY_DAYS = [1, 3, 6] as const;
export const DUNNING_GRACE_DAYS = 7;

export type DunningAction =
  /** Paid, or no charge due. */
  | { kind: "SETTLED" }
  /** Charge (first attempt or a retry that has come due). */
  | { kind: "CHARGE" }
  /** Failed, next retry not yet due. */
  | { kind: "WAIT"; nextAttemptAt: Date }
  /** Out of retries and past grace: the subscription ends for non-payment. */
  | { kind: "END" };

export function dunningAction(
  periodStart: Date,
  invoice: { status: string; attempts: number } | null,
  at: Date,
): DunningAction {
  if (invoice?.status === "PAID" || invoice?.status === "REFUNDED") return { kind: "SETTLED" };
  if (!invoice || invoice.attempts === 0) return { kind: "CHARGE" };

  const graceEnds = addDays(periodStart, DUNNING_GRACE_DAYS);
  const nextDay = DUNNING_RETRY_DAYS[invoice.attempts - 1];
  if (nextDay === undefined) return at >= graceEnds ? { kind: "END" } : { kind: "WAIT", nextAttemptAt: graceEnds };

  const nextAttemptAt = addDays(periodStart, nextDay);
  return at >= nextAttemptAt ? { kind: "CHARGE" } : { kind: "WAIT", nextAttemptAt };
}

/**
 * Whether the benefits apply in a paid period. Paid: yes. Unpaid: only within
 * the grace window — a renewal that has failed for a week is not a subscription.
 */
export function benefitsActive(periodStart: Date, invoiceStatus: string | null, at: Date): boolean {
  if (invoiceStatus === "PAID") return true;
  return at < addDays(periodStart, DUNNING_GRACE_DAYS);
}

export const CANCELLATION_BUTTON_LABEL = "Verträge hier kündigen";
export const CANCELLATION_CONFIRM_LABEL = "Jetzt kündigen";
/** §312j(3): a subscription that becomes paid must say so on the button. */
export const SUBSCRIBE_BUTTON_LABEL = "Zahlungspflichtig abonnieren";

export interface CancellationResult {
  /** When we received it. Must be stated in the confirmation. */
  receivedAt: Date;
  /** When service actually ends. */
  effectiveAt: Date;
  /** True when cancelling inside the trial: nothing will ever be charged. */
  duringTrial: boolean;
}

/**
 * When a cancellation takes effect.
 *
 * Inside the trial: immediately at trial end, and the customer is never charged.
 * Inside the initial term: at the end of the initial term — the customer
 * committed to it. After it: at the end of the current monthly period, which
 * satisfies the "at most one month's notice" rule of §309 Nr. 9(b).
 *
 * Service continues until the effective date. Cutting it off at the moment of
 * cancellation would mean the customer paid for a period they cannot use.
 */
export function cancel(plan: Plan, startedAt: Date, receivedAt: Date): CancellationResult {
  const t = timeline(plan, startedAt);
  const period = currentPeriod(plan, startedAt, receivedAt);

  if (period.inTrial) {
    return { receivedAt, effectiveAt: t.trialEndsAt!, duringTrial: true };
  }
  if (period.inInitialTerm) {
    return { receivedAt, effectiveAt: t.initialTermEndsAt, duringTrial: false };
  }
  return { receivedAt, effectiveAt: period.end, duringTrial: false };
}

// ---------------------------------------------------------------------------
// Withdrawal — §356, §357a BGB
// ---------------------------------------------------------------------------

export interface WithdrawalResult {
  allowed: boolean;
  /** What the customer gets back, gross cents. */
  refund: Money;
  /** Value of service used, owed only with express consent to start immediately. */
  retained: Money;
  reason: string;
}

/**
 * Exercise the 14-day withdrawal right.
 *
 * The deduction for service used applies only if the customer EXPRESSLY asked
 * for the service to start before the withdrawal period ended (§357a(2)). That
 * consent is a separate, recorded act at signup; without it, the full amount is
 * refunded even if they used the benefits.
 */
export function withdraw(
  plan: Plan,
  startedAt: Date,
  requestedAt: Date,
  amountPaid: Money,
  consentedToImmediateStart: boolean,
): WithdrawalResult {
  const t = timeline(plan, startedAt);

  if (requestedAt > t.withdrawalDeadline) {
    return { allowed: false, refund: 0, retained: 0, reason: "WITHDRAWAL_PERIOD_EXPIRED" };
  }
  if (!consentedToImmediateStart || amountPaid === 0) {
    return { allowed: true, refund: amountPaid, retained: 0, reason: "FULL_REFUND" };
  }

  const period = currentPeriod(plan, startedAt, requestedAt);
  const periodMs = period.end.getTime() - period.start.getTime();
  const usedMs = Math.max(0, requestedAt.getTime() - period.start.getTime());
  const usedFraction = periodMs > 0 ? Math.min(1, usedMs / periodMs) : 0;
  const retained = Math.round(amountPaid * usedFraction);

  return {
    allowed: true,
    refund: amountPaid - retained,
    retained,
    reason: "PRO_RATA_FOR_SERVICE_USED",
  };
}

// ---------------------------------------------------------------------------
// Benefits
// ---------------------------------------------------------------------------

/** Adjust the inputs to a quote for a subscriber. */
export function benefitsFor(plan: Plan | null): {
  freeDeliveryAbove: Money | null;
  serviceFeeDiscountBps: number;
  cashbackBoostBps: number;
} {
  if (!plan) return { freeDeliveryAbove: null, serviceFeeDiscountBps: 0, cashbackBoostBps: 0 };
  return {
    freeDeliveryAbove: plan.benefits.freeDeliveryThreshold,
    serviceFeeDiscountBps: plan.benefits.serviceFeeDiscountBps,
    cashbackBoostBps: plan.benefits.cashbackBoostBps,
  };
}

export interface SavingsReport {
  periodPrice: Money;
  deliveryFeesSaved: Money;
  serviceFeesSaved: Money;
  extraCashback: Money;
  totalSaved: Money;
  /** Savings minus price. Negative means the subscription cost more than it saved. */
  net: Money;
  paysForItself: boolean;
}

/**
 * What the subscription actually saved this period.
 *
 * Shown to the subscriber even when the answer is unflattering. With cancelling
 * one tap away under §312k anyway, hiding a negative number buys nothing except
 * a customer who feels misled when they work it out.
 */
export function savings(
  periodPrice: Money,
  orders: { deliveryFeeWaived: Money; serviceFeeDiscount: Money; cashbackBoost: Money }[],
): SavingsReport {
  const deliveryFeesSaved = orders.reduce((s, o) => s + o.deliveryFeeWaived, 0);
  const serviceFeesSaved = orders.reduce((s, o) => s + o.serviceFeeDiscount, 0);
  const extraCashback = orders.reduce((s, o) => s + o.cashbackBoost, 0);
  const totalSaved = deliveryFeesSaved + serviceFeesSaved + extraCashback;

  return {
    periodPrice,
    deliveryFeesSaved,
    serviceFeesSaved,
    extraCashback,
    totalSaved,
    net: totalSaved - periodPrice,
    paysForItself: totalSaved >= periodPrice,
  };
}

/** Service fee after a subscriber discount. */
export function discountedServiceFee(serviceFee: Money, discountBps: number): Money {
  return serviceFee - applyBps(serviceFee, discountBps);
}
