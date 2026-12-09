import type { Payment, Prisma } from "@prisma/client";
import { apportion } from "@liefero/shared";

/**
 * The people who pay for an order, each with their own card holds and their
 * own wallet credit.
 *
 * A normal order has one. A group order has one per participant, frozen on the
 * order when it was placed (`groupShares`), because the platform must never
 * move value between users (ZAG): what one person put in, card or credit,
 * goes back only to them.
 */
export interface Party {
  userId: string;
  /** Null on a normal order. */
  participantId: string | null;
  /** Their share of the order when it was placed, card and credit together. */
  share: number;
  /** Wallet credit they spent on the order. */
  credit: number;
  payments: Payment[];
}

export interface GroupShare {
  participantId: string;
  userId: string;
  share: number;
  credit: number;
}

export function readGroupShares(value: Prisma.JsonValue | null | undefined): GroupShare[] | null {
  if (!Array.isArray(value)) return null;
  return value.map((v) => {
    const o = v as Record<string, unknown>;
    return {
      participantId: String(o.participantId),
      userId: String(o.userId),
      share: Number(o.share) || 0,
      credit: Number(o.credit) || 0,
    };
  });
}

function participantOf(payment: Payment): string | null {
  const payload = payment.providerPayload as Record<string, unknown> | null;
  const id = payload?.groupParticipantId;
  return typeof id === "string" ? id : null;
}

export function partiesOf(order: {
  userId: string;
  creditApplied: number;
  groupShares?: Prisma.JsonValue | null;
  payments: Payment[];
}): Party[] {
  const shares = readGroupShares(order.groupShares);
  if (!shares || shares.length === 0) {
    // A normal order, or a group order from before shares were recorded
    // (card only, so splitting the holds in proportion is already per person).
    const share = order.payments.reduce((s, p) => s + p.authorisedAmount, 0) + order.creditApplied;
    return [{ userId: order.userId, participantId: null, share, credit: order.creditApplied, payments: order.payments }];
  }
  const parties = shares.map((s) => ({
    userId: s.userId,
    participantId: s.participantId,
    share: s.share,
    credit: s.credit,
    payments: order.payments.filter((p) => participantOf(p) === s.participantId),
  }));
  // A payment that names nobody belongs to whoever placed the order.
  const host = parties.find((p) => p.userId === order.userId) ?? parties[0]!;
  for (const payment of order.payments) {
    if (!parties.some((p) => p.payments.includes(payment))) host.payments.push(payment);
  }
  return parties;
}

/** Split an amount owed by the whole order across its parties by share. */
export function owedBy(parties: Party[], amount: number): number[] {
  return apportion(Math.max(0, amount), parties.map((p) => p.share));
}

export const held = (payments: Payment[]) =>
  payments.filter((p) => p.status === "AUTHORISED").reduce((s, p) => s + p.authorisedAmount, 0);

export const captured = (payments: Payment[]) =>
  payments.filter((p) => p.status === "CAPTURED" || p.status === "PARTIALLY_REFUNDED" || p.status === "REFUNDED")
    .reduce((s, p) => s + p.capturedAmount, 0);
