import { prisma } from "./prisma.js";
import { createPsp } from "./psp.js";
import { restoreSpentCredit } from "./ledger.js";
import { applyBps, cancellationPolicyFor, type OrderStatus } from "@liefero/shared";

const psp = createPsp();

/**
 * Unwind the money on an order that will not be fulfilled.
 *
 * One function for every such path — customer cancellation, merchant rejection,
 * ops cancellation — because the hand-written versions had drifted into
 * different bugs:
 *
 *  - Cancellation never contacted the PSP. It credited the order value to the
 *    wallet and left the card hold in place, so cancelling an unaccepted order
 *    minted its full value as free credit while the hold quietly expired.
 *  - Rejection marked the payment FAILED in the database without releasing it,
 *    so the customer's money stayed held for days, and the risk engine counted
 *    every rejection as a decline.
 *  - None of them returned credit to the bucket it was spent from.
 *
 * The rule now: what is owed comes off the card first, the rest of the hold is
 * released, and spent credit goes back to its own bucket minus anything still
 * owed. Card money is never turned into wallet credit here.
 *
 * Safe to run more than once — the outbox retries it, and the request path runs
 * it eagerly. PSP calls carry idempotency keys, a payment that is no longer
 * AUTHORISED is not touched again, and the credit restore runs under a row lock
 * on the order and nets out anything already restored.
 */
/**
 * What a customer cancellation costs at the order's current stage. One
 * definition for the preview and the real thing, so the number shown on the
 * confirmation screen is the number charged.
 */
export function cancellationChargeFor(order: {
  status: string;
  itemsSubtotal: number;
  depositTotal: number;
  deliveryFee: number;
  serviceFee: number;
}) {
  const policy = cancellationPolicyFor(order.status as OrderStatus);
  const goods = applyBps(order.itemsSubtotal + order.depositTotal, policy.goodsChargeBps);
  const fees = policy.refundDeliveryFee ? 0 : order.deliveryFee + order.serviceFee;
  return { policy, charge: goods + fees };
}

/** The unwind releaseOrderFunds will perform, without performing it. */
export function planUnwind(input: { charge: number; cardAuthorised: number; creditApplied: number }) {
  const owed = Math.max(0, input.charge);
  const capturedFromCard = Math.min(owed, input.cardAuthorised);
  const retainedFromCredit = Math.min(owed - capturedFromCard, input.creditApplied);
  return {
    capturedFromCard,
    cardReleased: input.cardAuthorised - capturedFromCard,
    retainedFromCredit,
    creditRestored: input.creditApplied - retainedFromCredit,
    uncollected: owed - capturedFromCard - retainedFromCredit,
  };
}

export interface Unwind {
  capturedFromCard: number;
  retainedFromCredit: number;
  creditRestored: number;
  /** Owed but not collectable — e.g. a cash order cancelled before handover. */
  uncollected: number;
  cardHoldReleased: boolean;
}

export async function releaseOrderFunds(orderId: string, charge: number): Promise<Unwind> {
  const order = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { payments: true },
  });

  const owed = Math.max(0, charge);
  const open = order.payments.find((p) => p.status === "AUTHORISED" || p.status === "REQUIRES_ACTION");
  // On a retry the card leg may already be done; what it took still counts.
  const alreadyCaptured = order.payments
    .filter((p) => p.status === "CAPTURED")
    .reduce((sum, p) => sum + p.capturedAmount, 0);

  let capturedFromCard = alreadyCaptured;
  let cardHoldReleased = false;

  if (open?.providerRef) {
    if (open.status === "AUTHORISED" && owed > alreadyCaptured) {
      // A partial capture releases the remainder of the hold. A hold still
      // awaiting SCA was never authorised, so nothing can be taken from it.
      const take = Math.min(owed - alreadyCaptured, open.authorisedAmount);
      await psp.capture(open.providerRef, take, open.authorisedAmount, `unwind-capture-${open.id}`);
      capturedFromCard += take;
      cardHoldReleased = take < open.authorisedAmount;
      await prisma.payment.update({
        where: { id: open.id },
        data: { status: "CAPTURED", capturedAmount: take, capturedAt: new Date() },
      });
    } else {
      await psp.void(open.providerRef, `unwind-void-${open.id}`);
      cardHoldReleased = true;
      await prisma.payment.update({ where: { id: open.id }, data: { status: "VOIDED" } });
    }
  } else if (open) {
    // Cash, or a payment row that never reached the PSP.
    await prisma.payment.update({ where: { id: open.id }, data: { status: "VOIDED" } });
  }

  const fromCredit = Math.max(0, owed - capturedFromCard);
  const retainedFromCredit = Math.min(fromCredit, order.creditApplied);
  const uncollected = fromCredit - retainedFromCredit;

  const creditRestored = await prisma.$transaction(async (tx) => {
    // Serialise concurrent unwinds of the same order: the eager request-path
    // run and the outbox run must not both read "nothing restored yet".
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
    return restoreSpentCredit(tx, order.userId, orderId, order.creditApplied - retainedFromCredit);
  });

  return { capturedFromCard, retainedFromCredit, creditRestored, uncollected, cardHoldReleased };
}
