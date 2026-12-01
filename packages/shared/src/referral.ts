import type { Money } from "./money.js";

/**
 * Referrals.
 *
 * Referral programmes are farmed by default, and the referrer's reward is the
 * expensive half — it is paid before the referred account has proven to be a
 * real customer. Two defences sit here; the identity checks (shared device,
 * shared card, circularity) are in risk.assessReferral.
 *
 *  - The referrer is paid only after the referee's first order has been
 *    delivered AND has stood unrefunded for a hold period. Order-then-refund was
 *    otherwise a free €5.
 *  - Paid referrals are capped per referrer per month. A genuinely popular
 *    referrer hitting the cap is a conversation, not a loss.
 *
 * Rewards are GRANTED balance: spendable, never refundable as money.
 */

/** No 0/O, 1/I/L, so a code read aloud or off a flyer cannot be mistyped. */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const CODE_LENGTH = 8;

export function generateReferralCode(random: () => number): string {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += ALPHABET[Math.floor(random() * ALPHABET.length)];
  }
  return code;
}

/** Normalise what a person typed: case, spaces, dashes. */
export function normaliseReferralCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]/g, "");
}

export function isValidReferralCode(input: string): boolean {
  const code = normaliseReferralCode(input);
  return code.length === CODE_LENGTH && [...code].every((c) => ALPHABET.includes(c));
}

export const REFEREE_REWARD: Money = 500;
export const REFERRER_REWARD: Money = 500;
/** The referee's first order must be at least this to unlock either reward. */
export const QUALIFYING_ORDER_MIN: Money = 1500;
/** Days the qualifying order must stand without a refund before the referrer is paid. */
export const REFERRER_HOLD_DAYS = 7;
export const MONTHLY_PAID_REFERRAL_CAP = 10;

export interface ReferrerPayoutInput {
  referrerId: string;
  refereeId: string;
  qualifyingOrderTotal: Money | null;
  deliveredAt: number | null;
  refunded: boolean;
  paidReferralsLast30d: number;
  /** From risk.assessReferral. */
  riskPayable: boolean;
  now: number;
}

export type PayoutDecision =
  | { pay: true }
  | { pay: false; reason: string; retryAfter?: number };

export function decideReferrerPayout(input: ReferrerPayoutInput): PayoutDecision {
  if (input.referrerId === input.refereeId) return { pay: false, reason: "SELF_REFERRAL" };
  if (!input.riskPayable) return { pay: false, reason: "RISK_HOLD" };
  if (input.qualifyingOrderTotal == null || input.deliveredAt == null) {
    return { pay: false, reason: "NO_QUALIFYING_ORDER_YET" };
  }
  if (input.qualifyingOrderTotal < QUALIFYING_ORDER_MIN) {
    return { pay: false, reason: "ORDER_BELOW_MINIMUM" };
  }
  if (input.refunded) return { pay: false, reason: "QUALIFYING_ORDER_REFUNDED" };

  const releaseAt = input.deliveredAt + REFERRER_HOLD_DAYS * 86_400_000;
  if (input.now < releaseAt) return { pay: false, reason: "HOLD_PERIOD", retryAfter: releaseAt };

  if (input.paidReferralsLast30d >= MONTHLY_PAID_REFERRAL_CAP) {
    return { pay: false, reason: "MONTHLY_CAP_REACHED" };
  }
  return { pay: true };
}

/**
 * The referee's reward: credit granted when their first qualifying order is
 * delivered — not at signup, so an account that never orders earns nothing.
 */
export function refereeRewardFor(isFirstOrder: boolean, basketTotal: Money): Money {
  return isFirstOrder && basketTotal >= QUALIFYING_ORDER_MIN ? REFEREE_REWARD : 0;
}
