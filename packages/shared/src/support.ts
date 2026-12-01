import { type Money } from "./money.js";

/**
 * "Something was wrong with my order": missing, wrong or damaged items.
 *
 * The customer chooses how they are made whole — money back to how they paid,
 * or wallet credit. Credit is never the only option. Under German sales law a
 * buyer of faulty goods is entitled to their money (§437, §439, §346 BGB);
 * credit-only refunds, common elsewhere, would be an unenforceable term here.
 *
 * Small, plausible claims are approved on the spot. Waiting two days for €3 of
 * missing yoghurt costs more goodwill than the yoghurt, and fraud at that size
 * is caught by the claim-rate limits rather than by making everyone wait. The
 * rest goes to a person, with a promise of an answer within 48 hours.
 */

export const ISSUE_KINDS = ["MISSING_ITEM", "WRONG_ITEM", "DAMAGED_ITEM", "QUALITY", "LATE", "OTHER"] as const;
export type IssueKind = (typeof ISSUE_KINDS)[number];

/** Kinds that name specific items and can be priced from the order lines. */
export const ITEM_KINDS: IssueKind[] = ["MISSING_ITEM", "WRONG_ITEM", "DAMAGED_ITEM"];

export type Remedy = "REFUND_TO_PAYMENT" | "CREDIT";

/** Self-service window after delivery. Legal rights last longer; this is only the in-app path. */
export const REPORT_WINDOW_HOURS = 48;
export const RESPONSE_PROMISE_HOURS = 48;
export const AUTO_APPROVE_MAX: Money = 1500;
/** Auto-approved claims per customer per 30 days before a human looks. */
export const AUTO_APPROVE_MAX_RECENT = 2;

export interface OrderLine {
  orderItemId: string;
  quantity: number;
  lineTotal: Money;
}

export interface ClaimedLine {
  orderItemId: string;
  quantity: number;
}

/**
 * What the claimed lines are worth: the unit price paid, times the claimed
 * quantity, never more than was on the order. Unknown lines are worth nothing.
 */
export function claimValue(lines: OrderLine[], claimed: ClaimedLine[]): Money {
  // Total claimed per line first, so the same line listed twice cannot be
  // claimed beyond its quantity.
  const wanted = new Map<string, number>();
  for (const c of claimed) wanted.set(c.orderItemId, (wanted.get(c.orderItemId) ?? 0) + Math.max(0, c.quantity));

  let total = 0;
  for (const [orderItemId, qty] of wanted) {
    const line = lines.find((l) => l.orderItemId === orderItemId);
    if (!line || line.quantity <= 0) continue;
    const take = Math.min(qty, line.quantity);
    // A whole line is exactly its total, so rounding never loses a cent.
    total += take === line.quantity ? line.lineTotal : Math.round((line.lineTotal * take) / line.quantity);
  }
  return total;
}

export type ClaimDecision =
  | { kind: "AUTO_APPROVE"; amount: Money }
  | { kind: "REVIEW"; reason: string };

export function decideClaim(input: {
  kind: IssueKind;
  amount: Money;
  remedy: Remedy;
  /** Claims this customer had approved in the last 30 days. */
  recentApproved: number;
  /** From the risk engine's REFUND surface. */
  riskAllows: boolean;
  /** A money refund needs a card payment to refund to; cash goes to a person. */
  refundableToPayment: boolean;
}): ClaimDecision {
  if (!ITEM_KINDS.includes(input.kind)) return { kind: "REVIEW", reason: "NOT_ITEM_SPECIFIC" };
  if (input.amount <= 0) return { kind: "REVIEW", reason: "NO_ITEMS_PRICED" };
  if (input.amount > AUTO_APPROVE_MAX) return { kind: "REVIEW", reason: "ABOVE_AUTO_LIMIT" };
  if (input.recentApproved >= AUTO_APPROVE_MAX_RECENT) return { kind: "REVIEW", reason: "FREQUENT_CLAIMS" };
  if (!input.riskAllows) return { kind: "REVIEW", reason: "RISK_REVIEW" };
  if (input.remedy === "REFUND_TO_PAYMENT" && !input.refundableToPayment) {
    return { kind: "REVIEW", reason: "NO_CARD_TO_REFUND" };
  }
  return { kind: "AUTO_APPROVE", amount: input.amount };
}

export function withinReportWindow(deliveredAt: number, now: number): boolean {
  return now - deliveredAt <= REPORT_WINDOW_HOURS * 3_600_000;
}
