import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { deliverBatch, outboxHealth, replayParked, registeredHandlers } from "../lib/outbox.js";
import { breakerStates } from "../lib/resilience.js";
import { flushMetrics, readMetric, percentiles } from "../lib/observability.js";
import { prisma } from "../lib/prisma.js";
import { notFound } from "../lib/errors.js";

/**
 * Operational surface.
 *
 * Admin-only. The outbox health endpoint is the one that matters: if events are
 * backing up, customers are not being credited and couriers are not being paid,
 * and nothing else in the system will tell you.
 */
export default async function opsRoutes(app: FastifyInstance) {
  const admin = { preHandler: app.requireActor("ADMIN") };

  app.get("/ops/health", admin, async () => {
    const [outbox, parkedSample] = await Promise.all([
      outboxHealth(),
      prisma.domainEvent.findMany({
        where: { status: "PARKED" },
        orderBy: { occurredAt: "desc" },
        take: 10,
        select: { id: true, name: true, aggregateId: true, lastError: true, occurredAt: true },
      }),
    ]);

    return {
      outbox,
      parkedEvents: parkedSample,
      circuits: breakerStates(),
      handlers: registeredHandlers(),
    };
  });

  /**
   * Drain the outbox. Normally driven by a worker loop; exposed so a deploy can
   * flush before shutdown and so an operator can force a drain after a fix.
   */
  app.post("/ops/outbox/drain", admin, async (request) => {
    const { batchSize } = z
      .object({ batchSize: z.coerce.number().int().min(1).max(500).default(50) })
      .parse(request.body ?? {});
    return deliverBatch(batchSize);
  });

  app.post("/ops/outbox/:id/replay", admin, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const result = await replayParked(id);
    if (!result) throw notFound("Event");
    return result;
  });

  app.post("/ops/metrics/flush", admin, async () => flushMetrics());

  app.get("/ops/metrics/:name", admin, async (request) => {
    const { name } = z.object({ name: z.string() }).parse(request.params);
    const { hours } = z
      .object({ hours: z.coerce.number().int().min(1).max(168).default(24) })
      .parse(request.query);

    const samples = await readMetric(name, new Date(Date.now() - hours * 3_600_000));
    return {
      name,
      samples: samples.map((s) => ({
        bucketAt: s.bucketAt,
        value: s.value,
        labels: s.labels,
      })),
      summary: percentiles(samples.map((s) => s.value)),
    };
  });

  /**
   * Event history for one aggregate.
   *
   * This is the answer to "what actually happened to order X" — far more useful
   * in a support conversation than the current status column, because it shows
   * the sequence and the timing.
   */
  app.get("/ops/events/:aggregate/:aggregateId", admin, async (request) => {
    const { aggregate, aggregateId } = z
      .object({ aggregate: z.string(), aggregateId: z.string() })
      .parse(request.params);

    const events = await prisma.domainEvent.findMany({
      where: { aggregate, aggregateId },
      orderBy: { sequence: "asc" },
      include: {
        handlerRuns: {
          select: { handler: true, succeeded: true, error: true, durationMs: true },
        },
      },
    });

    return events.map((e) => ({
      id: e.id,
      name: e.name,
      sequence: e.sequence,
      status: e.status,
      occurredAt: e.occurredAt,
      attempts: e.attempts,
      lastError: e.lastError,
      correlationId: e.correlationId,
      payload: e.payload,
      handlers: e.handlerRuns,
    }));
  });
}
