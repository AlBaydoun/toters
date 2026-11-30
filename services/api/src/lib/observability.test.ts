import { test } from "node:test";
import assert from "node:assert/strict";
import { percentiles, withContext, correlationId, span, onSpan, clearSinks } from "./observability.js";

test("percentiles use nearest-rank so results are reproducible by hand", () => {
  const values = Array.from({ length: 100 }, (_, i) => i + 1); // 1..100
  const stats = percentiles(values);

  assert.equal(stats.count, 100);
  assert.equal(stats.p50, 50);
  assert.equal(stats.p95, 95);
  assert.equal(stats.p99, 99);
  assert.equal(stats.max, 100);
  assert.equal(stats.sum, 5050);
});

test("percentiles on a small sample land on a real observation", () => {
  // p95 of 20 samples should be the 19th value, not an interpolation nobody
  // can check against the raw data.
  const stats = percentiles([1, 2, 3, 4, 5]);
  assert.equal(stats.p50, 3);
  assert.equal(stats.max, 5);
  assert.ok([4, 5].includes(stats.p95));
});

test("an empty sample yields zeros rather than NaN", () => {
  const stats = percentiles([]);
  assert.equal(stats.count, 0);
  assert.equal(stats.p50, 0);
  assert.equal(stats.sum, 0);
  assert.ok(!Number.isNaN(stats.p95));
});

test("correlation id propagates to nested async work", async () => {
  const seen: (string | null)[] = [];

  await withContext({ correlationId: "corr-123" }, async () => {
    seen.push(correlationId());
    await new Promise((r) => setTimeout(r, 1));
    // The point of AsyncLocalStorage: the id survives an await boundary.
    seen.push(correlationId());
  });

  assert.deepEqual(seen, ["corr-123", "corr-123"]);
  assert.equal(correlationId(), null, "context must not leak outside the scope");
});

test("spans record duration and outcome even when the work throws", async () => {
  clearSinks();
  const recorded: { name: string; ok: boolean }[] = [];
  onSpan((s) => recorded.push({ name: s.name, ok: s.ok }));

  await span("good", async () => "fine");
  await assert.rejects(() => span("bad", async () => { throw new Error("x"); }));

  // A span that only records successes hides exactly the latency you need.
  assert.deepEqual(recorded, [
    { name: "good", ok: true },
    { name: "bad", ok: false },
  ]);
  clearSinks();
});

test("a throwing sink cannot break the work it observes", async () => {
  clearSinks();
  onSpan(() => { throw new Error("sink exploded"); });
  assert.equal(await span("safe", async () => "value"), "value");
  clearSinks();
});
