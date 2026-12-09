/**
 * Domain events.
 *
 * Every meaningful state change in the system emits one of these. They exist for
 * three reasons that all matter:
 *
 *  1. Side effects stop being fire-and-forget. Delivery settlement used to call
 *     loyalty and cashback inside try/catch blocks that swallowed failures —
 *     meaning a customer could be delivered to and silently never credited.
 *     Events go through a transactional outbox instead: written in the same
 *     transaction as the state change, retried until they succeed.
 *  2. The intelligence layer needs a history to learn from. An ETA model trained
 *     on nothing is a constant.
 *  3. The risk engine needs a behavioural stream to score against. Fraud is a
 *     pattern across events, never a property of one request.
 *
 * Events are facts about the past, so they are named in the past tense and are
 * immutable once written.
 */
import type { RiskSurface, RiskDecision } from "./risk.js";

export type EventName =
  // Orders
  | "order.placed"
  | "order.accepted"
  | "order.rejected"
  | "order.partially_rejected"
  | "order.ready"
  | "order.picked_up"
  | "order.delivered"
  | "order.cancelled"
  | "order.settled"
  // Money
  | "payment.authorised"
  | "payment.captured"
  | "payment.failed"
  | "payment.refunded"
  | "wallet.topped_up"
  | "wallet.spent"
  | "wallet.refunded"
  | "cashback.awarded"
  | "cashback.clawed_back"
  | "tip.added"
  // Dispatch
  | "assignment.offered"
  | "assignment.accepted"
  | "assignment.declined"
  | "assignment.expired"
  | "courier.shift_started"
  | "courier.shift_ended"
  | "courier.location_recorded"
  // Catalogue
  | "product.unavailable"
  | "substitution.proposed"
  | "substitution.resolved"
  // Trust
  | "review.submitted"
  | "review.contested"
  | "risk.flagged"
  | "risk.blocked"
  // Identity
  | "user.registered"
  | "user.device_seen"
  // Subscriptions
  | "subscription.started"
  | "subscription.cancelled"
  | "subscription.trial_ending"
  // Growth and baskets
  | "referral.applied"
  | "referral.paid"
  | "group_order.placed"
  | "recurring.run"
  | "recurring.reminder"
  // Support and onboarding
  | "support.case_opened"
  | "support.case_resolved"
  | "onboarding.application_received"
  | "onboarding.approved";

/** Every event carries these. */
export interface EventEnvelope<T = unknown> {
  id: string;
  name: EventName;
  /** The aggregate this event is about, e.g. "order", "user". */
  aggregate: string;
  aggregateId: string;
  /** Monotonic per aggregate, so consumers can detect gaps and reordering. */
  sequence: number;
  occurredAt: Date;
  /** Correlates every event produced while handling one inbound request. */
  correlationId: string | null;
  /** Who caused it. */
  actorType: string | null;
  actorId: string | null;
  payload: T;
}

// ---------------------------------------------------------------------------
// Payloads
// ---------------------------------------------------------------------------

export interface OrderPlacedPayload {
  userId: string;
  merchantId: string | null;
  zoneId: string | null;
  itemsSubtotal: number;
  grandTotal: number;
  itemCount: number;
  fulfilmentMode: "ASAP" | "SCHEDULED";
  scheduledFor: string | null;
  /** For the ETA model: what we promised at placement. */
  promisedEtaMinutes: number | null;
}

export interface OrderDeliveredPayload {
  userId: string;
  merchantId: string | null;
  courierId: string | null;
  /** Actuals, which is what the prediction models train on. */
  placedAt: string;
  acceptedAt: string | null;
  readyAt: string | null;
  pickedUpAt: string | null;
  deliveredAt: string;
  promisedEtaMinutes: number | null;
  actualMinutes: number;
  /** Seconds the merchant actually took from accept to ready. */
  actualPrepSeconds: number | null;
  /** Seconds from pickup to doorstep. */
  actualTravelSeconds: number | null;
  distanceKm: number | null;
}

export interface WalletToppedUpPayload {
  userId: string;
  amount: number;
  bonusAmount: number;
  methodType: string;
  /** Needed by the risk engine: a fresh card funding a large top-up is a signal. */
  methodAgeDays: number | null;
}

export interface RiskFlaggedPayload {
  userId: string | null;
  /** Imported rather than restated: a duplicated union silently drifts. */
  surface: RiskSurface;
  score: number;
  decision: RiskDecision;
  reasons: string[];
}

export interface AssignmentOfferedPayload {
  /** So a push can open the offer directly. */
  assignmentId: string;
  orderId: string;
  courierId: string;
  score: number;
  reasonCodes: string[];
  /** Whether this offer batched onto an existing run. */
  batched: boolean;
}

export interface CourierLocationPayload {
  courierId: string;
  latitude: number;
  longitude: number;
  /** Null when not on a delivery. Used to measure real travel speed. */
  orderId: string | null;
}

/** Map of event name to payload type, for typed emit and handlers. */
export interface EventPayloads {
  "order.placed": OrderPlacedPayload;
  "order.delivered": OrderDeliveredPayload;
  "wallet.topped_up": WalletToppedUpPayload;
  "risk.flagged": RiskFlaggedPayload;
  "assignment.offered": AssignmentOfferedPayload;
  "courier.location_recorded": CourierLocationPayload;
}

/** Events with a declared payload shape get it; the rest are open records. */
export type PayloadFor<N extends EventName> = N extends keyof EventPayloads
  ? EventPayloads[N]
  : Record<string, unknown>;

// ---------------------------------------------------------------------------
// Delivery semantics
// ---------------------------------------------------------------------------

/**
 * Retry schedule for a failed handler, in seconds.
 *
 * Exponential with a ceiling, then the event is parked for a human. Retrying
 * forever turns one broken handler into an unbounded queue; dropping on first
 * failure loses money. Parking is the honest middle.
 */
export const RETRY_BACKOFF_SECONDS = [5, 30, 120, 600, 3600] as const;
export const MAX_DELIVERY_ATTEMPTS = RETRY_BACKOFF_SECONDS.length;

export function nextRetryAt(attempts: number, from: Date = new Date()): Date | null {
  if (attempts >= MAX_DELIVERY_ATTEMPTS) return null;
  const delay = RETRY_BACKOFF_SECONDS[attempts] ?? 3600;
  return new Date(from.getTime() + delay * 1000);
}

/**
 * Handlers must be idempotent, because at-least-once delivery means a handler
 * can legitimately see the same event twice. This key is what a handler records
 * to recognise a replay.
 */
export function handlerIdempotencyKey(eventId: string, handlerName: string): string {
  return `${handlerName}:${eventId}`;
}
