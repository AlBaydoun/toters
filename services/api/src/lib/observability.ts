import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { prisma } from "./prisma.js";

/**
 * Tracing and metrics.
 *
 * Deliberately a thin abstraction rather than a full OpenTelemetry pipeline.
 * Two reasons: the SDK pulls a large dependency tree into a service that must
 * start fast, and a span API we control can be asserted on in tests. The shape
 * matches OTLP closely enough that exporting later is a wiring change, not a
 * rewrite.
 *
 * What this is NOT: a per-request log of everything. Access logs on a delivery
 * platform contain addresses and order contents, so spans carry ids and
 * durations, never payloads.
 */

export interface SpanContext {
  traceId: string;
  spanId: string;
  correlationId: string;
}

const storage = new AsyncLocalStorage<SpanContext>();

export function currentContext(): SpanContext | undefined {
  return storage.getStore();
}

export function correlationId(): string | null {
  return storage.getStore()?.correlationId ?? null;
}

/**
 * Run work inside a trace context. Everything emitted underneath inherits the
 * correlation id, which is what lets one customer complaint be traced across
 * checkout, payment, dispatch and the outbox.
 */
export function withContext<T>(ctx: Partial<SpanContext>, fn: () => T): T {
  const resolved: SpanContext = {
    traceId: ctx.traceId ?? randomUUID(),
    spanId: ctx.spanId ?? randomUUID(),
    correlationId: ctx.correlationId ?? ctx.traceId ?? randomUUID(),
  };
  return storage.run(resolved, fn);
}

export interface SpanResult {
  name: string;
  durationMs: number;
  ok: boolean;
  attributes: Record<string, string | number | boolean>;
}

type SpanSink = (span: SpanResult) => void;

const sinks: SpanSink[] = [];

export function onSpan(sink: SpanSink): void {
  sinks.push(sink);
}

/** Test seam. */
export function clearSinks(): void {
  sinks.length = 0;
}

/**
 * Time a unit of work. Records duration and outcome whether it throws or not —
 * a span that only records successes hides exactly the latency you need.
 */
export async function span<T>(
  name: string,
  fn: () => Promise<T>,
  attributes: Record<string, string | number | boolean> = {},
): Promise<T> {
  const startedAt = performance.now();
  let ok = true;
  try {
    return await fn();
  } catch (error) {
    ok = false;
    throw error;
  } finally {
    const result: SpanResult = {
      name,
      durationMs: Math.round(performance.now() - startedAt),
      ok,
      attributes,
    };
    for (const sink of sinks) {
      try {
        sink(result);
      } catch {
        // Observability must never break the thing it observes.
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

interface Accumulator {
  name: string;
  labels: Record<string, string>;
  values: number[];
}

/**
 * In-process buffer, flushed to MetricSample on a timer.
 *
 * Buffering is not an optimisation here: writing a row per observation would
 * mean the metrics table outgrows the orders table within a week, and it would
 * put a database write on the hot path of every request.
 */
const buffer = new Map<string, Accumulator>();

function bufferKey(name: string, labels: Record<string, string>): string {
  const sorted = Object.keys(labels).sort().map((k) => `${k}=${labels[k]}`).join(",");
  return `${name}|${sorted}`;
}

export function observe(
  name: string,
  value: number,
  labels: Record<string, string> = {},
): void {
  const key = bufferKey(name, labels);
  const existing = buffer.get(key);
  if (existing) {
    existing.values.push(value);
  } else {
    buffer.set(key, { name, labels, values: [value] });
  }
}

export function increment(name: string, labels: Record<string, string> = {}): void {
  observe(name, 1, labels);
}

export interface Percentiles {
  count: number;
  sum: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export function percentiles(values: number[]): Percentiles {
  if (values.length === 0) return { count: 0, sum: 0, p50: 0, p95: 0, p99: 0, max: 0 };

  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => {
    // Nearest-rank, clamped. For latency, p95 of 20 samples should be the 19th
    // value, not an interpolation nobody can reproduce by hand.
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return sorted[index]!;
  };

  return {
    count: sorted.length,
    sum: sorted.reduce((a, b) => a + b, 0),
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: sorted[sorted.length - 1]!,
  };
}

/** Flush the buffer into durable samples. Called on a timer and at shutdown. */
export async function flushMetrics(now = new Date()): Promise<{ flushed: number }> {
  if (buffer.size === 0) return { flushed: 0 };

  const snapshot = [...buffer.values()];
  buffer.clear();

  const bucketAt = new Date(now);
  bucketAt.setSeconds(0, 0);

  const rows = snapshot.flatMap((acc) => {
    const stats = percentiles(acc.values);
    // Store the aggregates a dashboard actually plots, not raw observations.
    return [
      { name: `${acc.name}.count`, value: stats.count },
      { name: `${acc.name}.sum`, value: stats.sum },
      { name: `${acc.name}.p50`, value: stats.p50 },
      { name: `${acc.name}.p95`, value: stats.p95 },
    ].map((metric) => ({
      name: metric.name,
      labels: acc.labels as never,
      value: metric.value,
      bucketAt,
    }));
  });

  await prisma.metricSample.createMany({ data: rows });
  return { flushed: rows.length };
}

let flushTimer: ReturnType<typeof setInterval> | null = null;

export function startMetricsFlush(intervalMs = 60_000): void {
  if (flushTimer) return;
  flushTimer = setInterval(() => {
    void flushMetrics().catch(() => undefined);
  }, intervalMs);
  // Must not hold the process open at shutdown.
  flushTimer.unref?.();
}

export function stopMetricsFlush(): void {
  if (flushTimer) clearInterval(flushTimer);
  flushTimer = null;
}

/** Wire spans into the metric buffer. */
export function installDefaultSpanSink(): void {
  onSpan((result) => {
    observe("span.duration_ms", result.durationMs, {
      span: result.name,
      ok: String(result.ok),
    });
  });
}

/** Query back for a dashboard or as model features. */
export async function readMetric(name: string, since: Date) {
  return prisma.metricSample.findMany({
    where: { name, bucketAt: { gte: since } },
    orderBy: { bucketAt: "asc" },
  });
}
