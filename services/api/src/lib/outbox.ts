import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "./prisma.js";
import {
  nextRetryAt, MAX_DELIVERY_ATTEMPTS,
  type EventName, type PayloadFor,
} from "@liefero/shared";

/**
 * Transactional outbox.
 *
 * The problem it solves: delivery settlement used to call loyalty and cashback
 * inside try/catch blocks that swallowed failures. A customer could be delivered
 * to and silently never credited, and nobody would ever know — the catch block
 * was the only record and it discarded the error.
 *
 * The fix is to write the event in the SAME transaction as the state change, so
 * the event cannot exist without its fact or the fact without its event, then
 * deliver it from a worker that retries. At-least-once instead of at-most-once,
 * which for money is the correct direction to fail in.
 */

export type TxClient = Prisma.TransactionClient | PrismaClient;

export interface EmitOptions {
  aggregate: string;
  aggregateId: string;
  correlationId?: string | null;
  actorType?: string | null;
  actorId?: string | null;
}

/**
 * Append an event inside a transaction.
 *
 * The sequence number is derived under the same transaction, so two concurrent
 * writers cannot both claim the same slot — the unique index on
 * (aggregate, aggregateId, sequence) turns a race into a retryable error rather
 * than a silently duplicated event.
 */
export async function emit<N extends EventName>(
  tx: TxClient,
  name: N,
  payload: PayloadFor<N>,
  options: EmitOptions,
): Promise<{ id: string; sequence: number }> {
  const last = await tx.domainEvent.findFirst({
    where: { aggregate: options.aggregate, aggregateId: options.aggregateId },
    orderBy: { sequence: "desc" },
    select: { sequence: true },
  });

  const event = await tx.domainEvent.create({
    data: {
      name,
      aggregate: options.aggregate,
      aggregateId: options.aggregateId,
      sequence: (last?.sequence ?? 0) + 1,
      payload: payload as unknown as Prisma.InputJsonValue,
      correlationId: options.correlationId ?? null,
      actorType: options.actorType ?? null,
      actorId: options.actorId ?? null,
      // Claimable immediately; the worker picks it up on its next tick.
      nextAttemptAt: new Date(),
    },
    select: { id: true, sequence: true },
  });

  return event;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

export interface HandlerContext {
  eventId: string;
  name: EventName;
  aggregateId: string;
  correlationId: string | null;
  occurredAt: Date;
}

export type Handler = (payload: unknown, ctx: HandlerContext) => Promise<void>;

interface Registration {
  name: string;
  events: EventName[];
  handle: Handler;
}

const registry: Registration[] = [];

/**
 * Register a handler.
 *
 * Handlers must be idempotent: at-least-once delivery means seeing the same
 * event twice is normal, not exceptional. The runner records each
 * (event, handler) pair and skips replays, but a handler that writes through a
 * path the runner cannot see still has to defend itself.
 */
export function on(name: string, events: EventName[], handle: Handler): void {
  if (registry.some((r) => r.name === name)) {
    throw new Error(`Duplicate event handler name: ${name}`);
  }
  registry.push({ name, events, handle });
}

export function registeredHandlers(): { name: string; events: EventName[] }[] {
  return registry.map((r) => ({ name: r.name, events: r.events }));
}

/** Test seam: drop registrations between suites. */
export function clearHandlers(): void {
  registry.length = 0;
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

export interface DeliveryReport {
  claimed: number;
  delivered: number;
  failed: number;
  parked: number;
}

/**
 * Deliver one batch of pending events.
 *
 * Claiming is done with a conditional update rather than a SELECT then UPDATE,
 * so two workers racing for the same event cannot both win it.
 */
export async function deliverBatch(batchSize = 50, now = new Date()): Promise<DeliveryReport> {
  const candidates = await prisma.domainEvent.findMany({
    where: {
      status: "PENDING",
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
    },
    // Oldest first, and by sequence, so one aggregate's events stay in order.
    orderBy: [{ occurredAt: "asc" }, { sequence: "asc" }],
    take: batchSize,
  });

  const report: DeliveryReport = { claimed: 0, delivered: 0, failed: 0, parked: 0 };

  for (const candidate of candidates) {
    // Conditional claim: only one worker can move it off this attempt count.
    const claim = await prisma.domainEvent.updateMany({
      where: { id: candidate.id, status: "PENDING", attempts: candidate.attempts },
      data: { attempts: { increment: 1 } },
    });
    if (claim.count === 0) continue;
    report.claimed += 1;

    const handlers = registry.filter((r) => r.events.includes(candidate.name as EventName));
    const ctx: HandlerContext = {
      eventId: candidate.id,
      name: candidate.name as EventName,
      aggregateId: candidate.aggregateId,
      correlationId: candidate.correlationId,
      occurredAt: candidate.occurredAt,
    };

    const errors: string[] = [];

    for (const handler of handlers) {
      // Skip a handler that already succeeded on this event. This is what makes
      // a partial failure safe to retry: the handlers that worked are not re-run.
      const previous = await prisma.eventHandlerRun.findUnique({
        where: { eventId_handler: { eventId: candidate.id, handler: handler.name } },
      });
      if (previous?.succeeded) continue;

      const startedAt = Date.now();
      try {
        await handler.handle(candidate.payload, ctx);
        await prisma.eventHandlerRun.upsert({
          where: { eventId_handler: { eventId: candidate.id, handler: handler.name } },
          create: {
            eventId: candidate.id, handler: handler.name,
            succeeded: true, durationMs: Date.now() - startedAt,
          },
          update: { succeeded: true, error: null, durationMs: Date.now() - startedAt },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`${handler.name}: ${message}`);
        await prisma.eventHandlerRun.upsert({
          where: { eventId_handler: { eventId: candidate.id, handler: handler.name } },
          create: {
            eventId: candidate.id, handler: handler.name,
            succeeded: false, error: message, durationMs: Date.now() - startedAt,
          },
          update: { succeeded: false, error: message, durationMs: Date.now() - startedAt },
        });
      }
    }

    if (errors.length === 0) {
      await prisma.domainEvent.update({
        where: { id: candidate.id },
        data: { status: "DELIVERED", deliveredAt: new Date(), lastError: null },
      });
      report.delivered += 1;
      continue;
    }

    const attempts = candidate.attempts + 1;
    const retryAt = nextRetryAt(attempts, now);

    if (retryAt) {
      await prisma.domainEvent.update({
        where: { id: candidate.id },
        data: { nextAttemptAt: retryAt, lastError: errors.join("; ") },
      });
      report.failed += 1;
    } else {
      // Parked, not dropped. A money event that quietly disappears is revenue
      // nobody notices is missing.
      await prisma.domainEvent.update({
        where: { id: candidate.id },
        data: { status: "PARKED", lastError: errors.join("; ") },
      });
      report.parked += 1;
    }
  }

  return report;
}

/** Operational view: what is stuck and why. */
export async function outboxHealth(now = new Date()) {
  const [pending, parked, oldest, failing] = await Promise.all([
    prisma.domainEvent.count({ where: { status: "PENDING" } }),
    prisma.domainEvent.count({ where: { status: "PARKED" } }),
    prisma.domainEvent.findFirst({
      where: { status: "PENDING" },
      orderBy: { occurredAt: "asc" },
      select: { occurredAt: true, name: true },
    }),
    prisma.domainEvent.count({ where: { status: "PENDING", attempts: { gte: 2 } } }),
  ]);

  const lagSeconds = oldest ? (now.getTime() - oldest.occurredAt.getTime()) / 1000 : 0;

  return {
    pending,
    parked,
    retrying: failing,
    oldestPendingEvent: oldest?.name ?? null,
    lagSeconds: Math.round(lagSeconds),
    // Parked events always need a human. Lag above a minute means the worker is
    // not keeping up, which for cashback and payouts is a customer-visible fault.
    healthy: parked === 0 && lagSeconds < 60,
    maxAttempts: MAX_DELIVERY_ATTEMPTS,
  };
}

/** Replay a parked event after the underlying bug is fixed. */
export async function replayParked(eventId: string) {
  const event = await prisma.domainEvent.findUnique({ where: { id: eventId } });
  if (!event) return null;

  await prisma.$transaction(async (tx) => {
    // Clear only the FAILED runs: handlers that already succeeded must not run
    // again, or a replay double-credits.
    await tx.eventHandlerRun.deleteMany({ where: { eventId, succeeded: false } });
    await tx.domainEvent.update({
      where: { id: eventId },
      data: { status: "PENDING", attempts: 0, nextAttemptAt: new Date(), lastError: null },
    });
  });

  return { replayed: true, eventId };
}
