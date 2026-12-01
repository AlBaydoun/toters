import type { Prisma } from "@prisma/client";

/**
 * The credit ledger. Every movement of customer balance goes through here.
 *
 * Why this file exists: credit used to be changed by hand in eight places, and
 * only one of them kept the balance buckets in step with the total. Cashback,
 * refunds and loyalty redemptions raised `creditBalance` but not
 * `grantedBalance`/`purchasedBalance`, while checkout SPENT through the buckets.
 * So the order was discounted by the credit and nothing was deducted — the
 * customer kept the balance and could spend it again on every order. Confirmed
 * against a real database before this fix.
 *
 * Three guarantees:
 *  1. The invariant creditBalance = purchasedBalance + grantedBalance cannot
 *     drift, because nothing outside this file touches those columns.
 *  2. A spend deducts the full amount or throws. It never returns a shortfall
 *     for a caller to ignore, and it runs inside the caller's transaction, so a
 *     failed spend rolls back the order that relied on it.
 *  3. No double spend. Decrements are conditional on sufficient balance, so two
 *     concurrent checkouts cannot both spend the same credit.
 */

export type Tx = Prisma.TransactionClient;
export type Bucket = "PURCHASED" | "GRANTED";

type Reason =
  | "TOPUP" | "TOPUP_BONUS" | "TOPUP_REFUND"
  | "CASHBACK" | "CASHBACK_CLAWBACK"
  | "REFUND_GROCERY_ISSUE" | "REFUND_CANCELLATION"
  | "GOODWILL" | "PROMOTION" | "REFERRAL" | "SPEND" | "EXPIRY";

/**
 * Which bucket a grant lands in.
 *
 * Money the customer actually paid stays PURCHASED: refunding a paid-for item as
 * credit must not quietly convert their money into balance they can no longer
 * get back. Anything we gave them — cashback, bonuses, promotions, goodwill — is
 * GRANTED: spendable, never cashable, which is what keeps the wallet inside the
 * ZAG limited-network exception.
 */
export function bucketForReason(reason: Reason): Bucket {
  switch (reason) {
    case "TOPUP":
    case "TOPUP_REFUND":
    case "REFUND_GROCERY_ISSUE":
    case "REFUND_CANCELLATION":
      return "PURCHASED";
    default:
      return "GRANTED";
  }
}

const column = (bucket: Bucket) => (bucket === "PURCHASED" ? "purchasedBalance" : "grantedBalance");

export class InsufficientCreditError extends Error {
  constructor(public requested: number, public available: number) {
    super(`Credit spend of ${requested} exceeds available ${available}`);
    this.name = "InsufficientCreditError";
  }
}

export interface GrantInput {
  userId: string;
  amount: number;
  reason: Reason;
  orderId?: string | null;
  note?: string | null;
  expiresAt?: Date | null;
  /** Override the bucket derived from the reason. Rarely right. */
  bucket?: Bucket;
}

export async function grantCredit(tx: Tx, input: GrantInput): Promise<void> {
  if (input.amount <= 0) return;
  const bucket = input.bucket ?? bucketForReason(input.reason);

  await tx.creditEntry.create({
    data: {
      userId: input.userId,
      orderId: input.orderId ?? null,
      bucket,
      amount: input.amount,
      reason: input.reason,
      note: input.note ?? null,
      expiresAt: input.expiresAt ?? null,
    },
  });
  await tx.user.update({
    where: { id: input.userId },
    data: {
      [column(bucket)]: { increment: input.amount },
      creditBalance: { increment: input.amount },
    },
  });
}

/**
 * Remove credit that was granted, such as cashback on a refunded order.
 *
 * Unguarded on purpose: a clawback may take the bucket negative. A customer who
 * already spent credit they should not keep still owes it, and clamping at zero
 * would make order-and-refund profitable.
 */
export async function debitCredit(
  tx: Tx,
  input: GrantInput & {
    bucket: Bucket;
    /**
     * Refuse to take the bucket below zero. Off for clawbacks (see above); on
     * for a payout, where two concurrent requests must not both pay out the
     * same balance.
     */
    requireBalance?: boolean;
  },
): Promise<void> {
  if (input.amount <= 0) return;
  if (input.requireBalance) {
    const field = column(input.bucket);
    const taken = await tx.user.updateMany({
      where: { id: input.userId, [field]: { gte: input.amount } },
      data: { [field]: { decrement: input.amount }, creditBalance: { decrement: input.amount } },
    });
    if (taken.count !== 1) throw new InsufficientCreditError(input.amount, 0);
    await tx.creditEntry.create({
      data: {
        userId: input.userId,
        orderId: input.orderId ?? null,
        bucket: input.bucket,
        amount: -input.amount,
        reason: input.reason,
        note: input.note ?? null,
      },
    });
    return;
  }
  await tx.creditEntry.create({
    data: {
      userId: input.userId,
      orderId: input.orderId ?? null,
      bucket: input.bucket,
      amount: -input.amount,
      reason: input.reason,
      note: input.note ?? null,
    },
  });
  await tx.user.update({
    where: { id: input.userId },
    data: {
      [column(input.bucket)]: { decrement: input.amount },
      creditBalance: { decrement: input.amount },
    },
  });
}

/**
 * Spend credit on an order: granted first, because it expires and purchased
 * balance does not.
 *
 * Each bucket is decremented with a conditional update that only matches while
 * the balance is still large enough. If a concurrent spend got there first the
 * update matches nothing and this throws, rolling back the caller's transaction.
 */
export async function spendCredit(
  tx: Tx,
  userId: string,
  amount: number,
  orderId: string,
): Promise<{ fromGranted: number; fromPurchased: number }> {
  if (amount <= 0) return { fromGranted: 0, fromPurchased: 0 };

  const user = await tx.user.findUniqueOrThrow({
    where: { id: userId },
    select: { grantedBalance: true, purchasedBalance: true },
  });
  const granted = Math.max(0, user.grantedBalance);
  const purchased = Math.max(0, user.purchasedBalance);
  if (granted + purchased < amount) throw new InsufficientCreditError(amount, granted + purchased);

  const fromGranted = Math.min(granted, amount);
  const fromPurchased = amount - fromGranted;

  for (const [bucket, take] of [["GRANTED", fromGranted], ["PURCHASED", fromPurchased]] as const) {
    if (take <= 0) continue;
    const field = column(bucket);
    const updated = await tx.user.updateMany({
      where: { id: userId, [field]: { gte: take } },
      data: { [field]: { decrement: take }, creditBalance: { decrement: take } },
    });
    if (updated.count !== 1) throw new InsufficientCreditError(amount, granted + purchased);

    await tx.creditEntry.create({
      data: { userId, orderId, bucket, amount: -take, reason: "SPEND" },
    });
  }

  return { fromGranted, fromPurchased };
}

/**
 * Give back credit that was spent on an order which will not be fulfilled.
 *
 * Returned to the bucket it came from — purchased first, so if only part comes
 * back (a cancellation fee kept out of credit) the customer keeps their own money
 * before ours. Restoring everything as GRANTED would quietly turn refundable
 * balance into non-cashable balance.
 */
export async function restoreSpentCredit(
  tx: Tx,
  userId: string,
  orderId: string,
  /**
   * The most this order should ever have restored, in total — not the amount
   * for this call. Stated as a total so a retry cannot restore the same slice
   * twice: a second run sees the first run's entries and gives nothing more.
   */
  totalLimit = Number.POSITIVE_INFINITY,
): Promise<number> {
  const entries = await tx.creditEntry.findMany({
    where: { userId, orderId },
    select: { bucket: true, amount: true, reason: true },
  });

  // Net spent per bucket, after anything already restored for this order.
  const spent = { PURCHASED: 0, GRANTED: 0 };
  let alreadyRestored = 0;
  for (const e of entries) {
    if (e.reason === "SPEND") spent[e.bucket] += -e.amount;
    if (e.reason === "REFUND_CANCELLATION") {
      spent[e.bucket] -= e.amount;
      alreadyRestored += e.amount;
    }
  }

  let remaining = Math.max(0, totalLimit - alreadyRestored);
  let restored = 0;
  for (const bucket of ["PURCHASED", "GRANTED"] as const) {
    const give = Math.min(Math.max(0, spent[bucket]), remaining);
    if (give <= 0) continue;
    await grantCredit(tx, { userId, amount: give, reason: "REFUND_CANCELLATION", orderId, bucket });
    remaining -= give;
    restored += give;
  }
  return restored;
}

/** True when the cached total agrees with its parts. For health checks and tests. */
export function invariantHolds(user: { creditBalance: number; purchasedBalance: number; grantedBalance: number }) {
  return user.creditBalance === user.purchasedBalance + user.grantedBalance;
}
