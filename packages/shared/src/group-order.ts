import { type Money, apportion } from "./money.js";
import { buildQuote, type QuoteLine, type DeliveryFeeInput, type PromotionInput } from "./pricing.js";
import { calculateVat, depositFor, type DeliveryTreatment } from "./vat.js";

/**
 * Group orders: several people add to one basket, one delivery, each pays their
 * own share.
 *
 * The money flow is the design decision that matters. Each participant pays THE
 * PLATFORM for their share; nobody pays anybody else. If participants paid the
 * host, the platform would be moving funds between users — a payment service
 * under the ZAG, which would forfeit the limited-network exception the wallet
 * depends on. Separate authorisations against one order avoid that entirely.
 *
 * Each participant is buying their own items, so each share is its own contract
 * with its own VAT breakdown. That is why per-share VAT can differ from the
 * whole-order VAT by a cent of rounding: each invoice has to stand on its own.
 */

export interface Participant {
  participantId: string;
  lines: QuoteLine[];
  /** Their own wallet balance, applied only to their own share. */
  creditAvailable?: Money;
  tipAmount?: Money;
}

export interface GroupInput {
  participants: Participant[];
  delivery: DeliveryFeeInput;
  promotion?: PromotionInput | null;
  deliveryTreatment: DeliveryTreatment;
  serviceFeeDiscountBps?: number;
}

export interface Share {
  participantId: string;
  itemsSubtotal: Money;
  depositTotal: Money;
  deliveryShare: Money;
  serviceShare: Money;
  discountShare: Money;
  creditApplied: Money;
  tipAmount: Money;
  /** What this participant authorises. */
  amountDue: Money;
  vatBreakdown: Record<string, Money>;
}

export interface GroupSplit {
  shares: Share[];
  /** The whole order, for the merchant and the courier. */
  itemsSubtotal: Money;
  deliveryFee: Money;
  serviceFee: Money;
  discountTotal: Money;
  /** Sum of every share before credit and tips. Equals the whole-order total. */
  orderTotal: Money;
  /** Strictest age requirement across everyone's items. It binds the whole handover. */
  requiredAge: number | null;
}

function lineGross(line: QuoteLine): Money {
  return (line.unitPrice + (line.optionsDelta ?? 0)) * line.quantity;
}

/**
 * Split a group basket into per-participant shares.
 *
 * Fees are shared in proportion to what each person ordered rather than equally:
 * someone adding a coffee to a colleague's family dinner should not pay half the
 * delivery. Largest-remainder apportionment makes the shares sum to the exact
 * cent, so the platform never collects a cent more or less than the order costs.
 */
export function splitGroupOrder(input: GroupInput): GroupSplit {
  const allLines = input.participants.flatMap((p) => p.lines);
  if (allLines.length === 0) throw new Error("A group order needs at least one item");

  // Fees, discount and surcharge are properties of the whole basket: the minimum
  // basket and free-delivery threshold apply to the group, not to each person.
  const whole = buildQuote({
    lines: allLines,
    delivery: input.delivery,
    promotion: input.promotion ?? null,
    deliveryTreatment: input.deliveryTreatment,
    serviceFeeDiscountBps: input.serviceFeeDiscountBps,
  });

  const shares = apportionShares({
    participants: input.participants,
    deliveryFee: whole.deliveryFee + whole.smallBasketSurcharge,
    serviceFee: whole.serviceFee,
    discountTotal: whole.discountTotal,
    deliveryTreatment: input.deliveryTreatment,
  });
  const orderTotal = shares.reduce(
    (s, sh) => s + sh.itemsSubtotal + sh.depositTotal + sh.deliveryShare + sh.serviceShare - sh.discountShare,
    0,
  );

  return {
    shares,
    itemsSubtotal: whole.itemsSubtotal,
    deliveryFee: whole.deliveryFee + whole.smallBasketSurcharge,
    serviceFee: whole.serviceFee,
    discountTotal: whole.discountTotal,
    orderTotal,
    requiredAge: whole.requiredAge,
  };
}

export interface ShareInput {
  participants: Participant[];
  /** Whole-order figures, already priced — delivery includes any small-basket surcharge. */
  deliveryFee: Money;
  serviceFee: Money;
  discountTotal: Money;
  deliveryTreatment: DeliveryTreatment;
}

/**
 * Share already-priced whole-order fees among participants.
 *
 * Separate from splitGroupOrder so the API can price the basket through its own
 * checkout (zone, distance, the host's subscription) and then split exactly
 * that quote. Splitting a second, independently computed quote is how shares
 * end up summing to a cent more or less than the order.
 */
export function apportionShares(input: ShareInput): Share[] {
  const subtotals = input.participants.map((p) => p.lines.reduce((s, l) => s + lineGross(l), 0));
  const deliveryParts = apportion(input.deliveryFee, subtotals);
  const serviceParts = apportion(input.serviceFee, subtotals);
  const discountParts = apportion(input.discountTotal, subtotals);

  const shares: Share[] = input.participants.map((p, i) => {
    const itemsSubtotal = subtotals[i]!;
    const depositTotal = p.lines.reduce(
      (s, l) => s + (l.depositScheme ? depositFor(l.depositScheme) * l.quantity : 0),
      0,
    );
    const deliveryShare = deliveryParts[i]!;
    const serviceShare = serviceParts[i]!;
    const discountShare = discountParts[i]!;

    const beforeCredit = Math.max(0, itemsSubtotal + depositTotal + deliveryShare + serviceShare - discountShare);
    // Your own wallet pays only your own share. Spending one participant's
    // balance on another's food would be a transfer between users.
    const creditApplied = Math.min(p.creditAvailable ?? 0, beforeCredit);
    const tipAmount = p.tipAmount ?? 0;

    const vat = calculateVat({
      lines: p.lines.map((l) => ({ gross: lineGross(l), category: l.vatCategory })),
      deliveryFee: deliveryShare,
      serviceFee: serviceShare,
      depositTotal,
      discountTotal: discountShare,
      tipAmount,
      deliveryTreatment: input.deliveryTreatment,
    });

    return {
      participantId: p.participantId,
      itemsSubtotal,
      depositTotal,
      deliveryShare,
      serviceShare,
      discountShare,
      creditApplied,
      tipAmount,
      amountDue: beforeCredit - creditApplied + tipAmount,
      vatBreakdown: vat.breakdown,
    };
  });

  return shares;
}

export type UnpaidPolicy = "DROP_ITEMS" | "HOST_COVERS";

/**
 * Someone did not confirm their share before the host locked the basket.
 *
 * Returns a new participant list rather than adjusting amounts in place; the
 * caller re-runs splitGroupOrder on it. Recomputing is what keeps every
 * invariant true — the minimum basket and free-delivery threshold may now
 * resolve differently, and patching numbers would miss that.
 *
 * HOST_COVERS moves the items to the host without the absent participant's
 * credit: that balance was theirs and they never agreed to spend it.
 */
export function resolveUnpaid(
  participants: Participant[],
  paidIds: Set<string>,
  hostId: string,
  policy: UnpaidPolicy,
): Participant[] {
  const unpaid = participants.filter((p) => p.participantId !== hostId && !paidIds.has(p.participantId));
  if (unpaid.length === 0) return participants;

  if (policy === "DROP_ITEMS") {
    return participants.filter((p) => p.participantId === hostId || paidIds.has(p.participantId));
  }

  const orphaned = unpaid.flatMap((p) => p.lines);
  return participants
    .filter((p) => p.participantId === hostId || paidIds.has(p.participantId))
    .map((p) => (p.participantId === hostId ? { ...p, lines: [...p.lines, ...orphaned] } : p));
}
