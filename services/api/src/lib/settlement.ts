import { prisma } from "./prisma.js";
import { createPsp } from "./psp.js";
import { restoreSpentCredit } from "./ledger.js";
import { captured as capturedOf, held as heldOf, owedBy, partiesOf, readGroupShares } from "./parties.js";
import { apportion, applyBps, cancellationPolicyFor, type OrderStatus } from "@liefero/shared";
import type { Payment } from "@prisma/client";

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

/**
 * Take `amount` across an order's open card holds and release the rest.
 *
 * Usually one hold. A group order has one per participant, each their own
 * payment to the platform, so the amount is shared in proportion to what each
 * authorised: nobody's card is charged for someone else's food. A hold still
 * awaiting SCA was never authorised and is only ever released.
 *
 * Never captures more than a hold allows. If the amount exceeds what is held in
 * total, nothing is taken and the caller is told — that needs a new
 * authorisation, and under PSD2 a fresh SCA.
 */
export async function captureAcross(
  payments: Payment[],
  amount: number,
  keyPrefix: string,
): Promise<{ captured: number; released: boolean; requiresNewAuthorisation: boolean }> {
  const authorised = payments.filter((p) => p.status === "AUTHORISED");
  const pending = payments.filter((p) => p.status === "REQUIRES_ACTION");
  const held = authorised.reduce((sum, p) => sum + p.authorisedAmount, 0);
  if (amount > held) return { captured: 0, released: false, requiresNewAuthorisation: true };

  const parts = amount > 0 ? apportion(amount, authorised.map((p) => p.authorisedAmount)) : authorised.map(() => 0);
  let captured = 0;
  let released = pending.length > 0;

  for (const [i, payment] of authorised.entries()) {
    const take = Math.min(parts[i] ?? 0, payment.authorisedAmount);
    if (take > 0) {
      if (payment.providerRef) {
        // A partial capture releases the remainder of the hold.
        await psp.capture(payment.providerRef, take, payment.authorisedAmount, `${keyPrefix}-capture-${payment.id}`);
      }
      await prisma.payment.update({
        where: { id: payment.id },
        data: { status: "CAPTURED", capturedAmount: take, capturedAt: new Date() },
      });
      captured += take;
      if (take < payment.authorisedAmount) released = true;
    } else {
      if (payment.providerRef) await psp.void(payment.providerRef, `${keyPrefix}-void-${payment.id}`);
      await prisma.payment.update({ where: { id: payment.id }, data: { status: "VOIDED" } });
      released = true;
    }
  }
  for (const payment of pending) {
    if (payment.providerRef) await psp.void(payment.providerRef, `${keyPrefix}-void-${payment.id}`);
    await prisma.payment.update({ where: { id: payment.id }, data: { status: "VOIDED" } });
  }
  return { captured, released, requiresNewAuthorisation: false };
}

export async function releaseOrderFunds(orderId: string, charge: number): Promise<Unwind> {
  const order = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { payments: true },
  });
  if (readGroupShares(order.groupShares)) return releaseGroupFunds(order, charge);

  const owed = Math.max(0, charge);
  // On a retry the card leg may already be done; what it took still counts.
  const alreadyCaptured = order.payments
    .filter((p) => p.status === "CAPTURED")
    .reduce((sum, p) => sum + p.capturedAmount, 0);

  // Card first: whatever is owed and still held. Capped at what is held, so
  // the remainder falls to credit rather than failing the unwind.
  const held = order.payments
    .filter((p) => p.status === "AUTHORISED")
    .reduce((sum, p) => sum + p.authorisedAmount, 0);
  const fromCardNow = Math.min(Math.max(0, owed - alreadyCaptured), held);
  const card = await captureAcross(order.payments, fromCardNow, "unwind");
  const capturedFromCard = alreadyCaptured + card.captured;

  const fromCredit = Math.max(0, owed - capturedFromCard);
  const retainedFromCredit = Math.min(fromCredit, order.creditApplied);
  const uncollected = fromCredit - retainedFromCredit;

  const creditRestored = await prisma.$transaction(async (tx) => {
    // Serialise concurrent unwinds of the same order: the eager request-path
    // run and the outbox run must not both read "nothing restored yet".
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
    return restoreSpentCredit(tx, order.userId, orderId, order.creditApplied - retainedFromCredit);
  });

  return { capturedFromCard, retainedFromCredit, creditRestored, uncollected, cardHoldReleased: card.released };
}

type OrderWithPayments = Awaited<ReturnType<typeof loadOrder>>;
const loadOrder = (id: string) => prisma.order.findUniqueOrThrow({ where: { id }, include: { payments: true } });

/**
 * The unwind of a group order, person by person.
 *
 * Whatever is owed (a cancellation fee) is split by share, so nobody pays for
 * someone else's food. Each person's part comes off their own card first, then
 * their own credit, exactly as on a normal order; the rest of their credit goes
 * back to their own wallet. Safe to repeat for the same reasons as the normal
 * unwind: each person's card leg counts what it already took, and each credit
 * restore is capped by a total for that person and that order.
 */
async function releaseGroupFunds(order: OrderWithPayments, charge: number): Promise<Unwind> {
  const parties = partiesOf(order);
  const owed = owedBy(parties, charge);
  const total: Unwind = { capturedFromCard: 0, retainedFromCredit: 0, creditRestored: 0, uncollected: 0, cardHoldReleased: false };

  for (const [i, party] of parties.entries()) {
    const owedHere = owed[i]!;
    const already = capturedOf(party.payments);
    const fromCardNow = Math.min(Math.max(0, owedHere - already), heldOf(party.payments));
    const card = await captureAcross(party.payments, fromCardNow, "unwind");
    const fromCard = already + card.captured;
    const retained = Math.min(Math.max(0, owedHere - fromCard), party.credit);

    const restored = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${order.id} FOR UPDATE`;
      return restoreSpentCredit(tx, party.userId, order.id, party.credit - retained);
    });

    total.capturedFromCard += fromCard;
    total.retainedFromCredit += retained;
    total.creditRestored += restored;
    total.uncollected += owedHere - fromCard - retained;
    total.cardHoldReleased ||= card.released;
  }
  return total;
}

/**
 * Take payment for a delivered order.
 *
 * A normal order captures its total across its holds; its credit was settled
 * at checkout and on every re-price. A group order is settled per person: the
 * final total (after any substitutions) is split by share, each person's own
 * credit covers their part first, as it did at checkout, their card the rest,
 * and credit they no longer need goes back to their own wallet.
 *
 * If any one person's card part exceeds their hold, nothing is taken: that
 * needs a new authorisation, and under PSD2 a fresh SCA.
 */
export async function captureForDelivery(order: OrderWithPayments) {
  if (!readGroupShares(order.groupShares)) {
    if (!order.payments.some((p) => p.status === "AUTHORISED")) {
      return { attempted: false, captured: 0, requiresNewAuthorisation: false };
    }
    const capture = await captureAcross(order.payments, order.grandTotal, "delivery");
    return { attempted: true, captured: capture.captured, requiresNewAuthorisation: capture.requiresNewAuthorisation };
  }

  const parties = partiesOf(order);
  // What the order costs now, before credit. The tip, if any, is the host's.
  const goods = order.grandTotal + order.creditApplied - order.tipAmount;
  const owed = owedBy(parties, goods);
  const hostIndex = Math.max(0, parties.findIndex((p) => p.userId === order.userId));
  owed[hostIndex]! += order.tipAmount;

  const plan = parties.map((party, i) => {
    const fromCredit = Math.min(party.credit, owed[i]!);
    const alreadyCaptured = capturedOf(party.payments);
    const fromCard = Math.max(0, owed[i]! - fromCredit - alreadyCaptured);
    return { party, fromCredit, fromCard };
  });
  if (plan.some((p) => p.fromCard > heldOf(p.party.payments))) {
    return { attempted: true, captured: 0, requiresNewAuthorisation: true };
  }

  let capturedTotal = 0;
  for (const { party, fromCredit, fromCard } of plan) {
    const capture = await captureAcross(party.payments, fromCard, "delivery");
    capturedTotal += capture.captured;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${order.id} FOR UPDATE`;
      await restoreSpentCredit(tx, party.userId, order.id, party.credit - fromCredit);
    });
  }
  return { attempted: true, captured: capturedTotal, requiresNewAuthorisation: false };
}
