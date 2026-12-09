/**
 * Loyalty point expiry.
 *
 * Points are earned in lots, each with its own expiry date, and spent from
 * whichever lot expires soonest — so a customer who redeems never loses points
 * they could have used instead. At any moment the points that expire are the
 * unspent remainder of lots whose date has passed.
 *
 * Expiry is recorded as a negative transaction like a redemption, so the same
 * calculation run again finds nothing more to expire: the sweep is idempotent
 * without any extra bookkeeping.
 *
 * Lifetime: three years, like cashback and the large German programmes. A much
 * shorter expiry in standard terms risks being an unreasonable disadvantage
 * under §307 BGB.
 */

export const POINTS_LIFETIME_DAYS = 3 * 365;
export const EXPIRY_REMINDER_DAYS = 30;

export interface Lot {
  points: number;
  /** Epoch ms; null never expires. */
  expiresAt: number | null;
  createdAt: number;
}

export interface ExpiryState {
  /** Points to expire now. */
  expireNow: number;
  /** Points that will expire within the reminder window, and the earliest date. */
  expiringSoon: { points: number; firstAt: number } | null;
  /** Spendable points left on lots, after spending and expiry so far. */
  remaining: number;
}

/**
 * @param consumed Points already used up: redemptions plus earlier expiries,
 *   as a positive number.
 */
export function expiryState(lots: Lot[], consumed: number, now: number, reminderDays = EXPIRY_REMINDER_DAYS): ExpiryState {
  const ordered = [...lots]
    .filter((l) => l.points > 0)
    .sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity) || a.createdAt - b.createdAt);

  let toAllocate = Math.max(0, consumed);
  let expireNow = 0;
  let soonPoints = 0;
  let soonFirst: number | null = null;
  let remaining = 0;
  const soonLimit = now + reminderDays * 86_400_000;

  for (const lot of ordered) {
    const used = Math.min(lot.points, toAllocate);
    toAllocate -= used;
    const left = lot.points - used;
    if (left <= 0) continue;
    if (lot.expiresAt != null && lot.expiresAt <= now) {
      expireNow += left;
    } else {
      remaining += left;
      if (lot.expiresAt != null && lot.expiresAt <= soonLimit) {
        soonPoints += left;
        soonFirst = soonFirst == null ? lot.expiresAt : Math.min(soonFirst, lot.expiresAt);
      }
    }
  }

  return {
    expireNow,
    expiringSoon: soonPoints > 0 && soonFirst != null ? { points: soonPoints, firstAt: soonFirst } : null,
    remaining,
  };
}
