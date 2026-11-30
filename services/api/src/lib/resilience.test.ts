import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CircuitBreaker, CircuitOpenError, CallTimeoutError, retry,
} from "./resilience.js";

const fail = () => Promise.reject(new Error("boom"));
const succeed = () => Promise.resolve("ok");

test("a closed breaker passes calls through", async () => {
  const cb = new CircuitBreaker("test");
  assert.equal(await cb.run(succeed), "ok");
  assert.equal(cb.snapshot().state, "CLOSED");
});

test("the breaker opens after the failure threshold and then fails fast", async () => {
  const cb = new CircuitBreaker("test", { failureThreshold: 3, resetAfterMs: 10_000 });

  for (let i = 0; i < 3; i++) {
    await assert.rejects(() => cb.run(fail));
  }
  assert.equal(cb.snapshot().state, "OPEN");

  // Now it should refuse without calling through at all.
  let called = false;
  await assert.rejects(
    () => cb.run(async () => { called = true; return "never"; }),
    CircuitOpenError,
  );
  assert.equal(called, false, "an open circuit must not invoke the dependency");
});

test("a fallback is used instead of throwing while open", async () => {
  const cb = new CircuitBreaker("test", { failureThreshold: 1, resetAfterMs: 10_000 });
  await assert.rejects(() => cb.run(fail));

  // This is the routing shape: an approximate answer beats no answer.
  const result = await cb.run(succeed, () => "fallback");
  assert.equal(result, "fallback");
});

test("after the reset window it probes once, and a failed probe re-opens immediately", async () => {
  const cb = new CircuitBreaker("test", { failureThreshold: 1, resetAfterMs: 1, successThreshold: 2 });
  await assert.rejects(() => cb.run(fail));
  assert.equal(cb.snapshot().state, "OPEN");

  await new Promise((r) => setTimeout(r, 5));

  // The probe fails: the dependency has already said it is still broken, so
  // waiting for the full threshold again would just prolong the outage.
  await assert.rejects(() => cb.run(fail));
  assert.equal(cb.snapshot().state, "OPEN");
});

test("the breaker closes only after enough consecutive successes", async () => {
  const cb = new CircuitBreaker("test", { failureThreshold: 1, resetAfterMs: 1, successThreshold: 2 });
  await assert.rejects(() => cb.run(fail));
  await new Promise((r) => setTimeout(r, 5));

  await cb.run(succeed);
  // One success is not proof of recovery.
  assert.equal(cb.snapshot().state, "HALF_OPEN");

  await cb.run(succeed);
  assert.equal(cb.snapshot().state, "CLOSED");
});

test("a hung call is a failure, not an indefinite wait", async () => {
  const cb = new CircuitBreaker("test", { timeoutMs: 20 });
  await assert.rejects(
    () => cb.run(() => new Promise((resolve) => setTimeout(() => resolve("late"), 500))),
    CallTimeoutError,
  );
  assert.equal(cb.snapshot().consecutiveFailures, 1);
});

test("a success resets the failure count, so intermittent errors do not accumulate", async () => {
  const cb = new CircuitBreaker("test", { failureThreshold: 3 });
  await assert.rejects(() => cb.run(fail));
  await assert.rejects(() => cb.run(fail));
  await cb.run(succeed);
  assert.equal(cb.snapshot().consecutiveFailures, 0);

  // Two more failures must not trip it, because the counter restarted.
  await assert.rejects(() => cb.run(fail));
  await assert.rejects(() => cb.run(fail));
  assert.equal(cb.snapshot().state, "CLOSED");
});

test("retry gives up after the attempt limit and surfaces the last error", async () => {
  let calls = 0;
  await assert.rejects(
    () => retry(async () => { calls += 1; throw new Error("nope"); }, { attempts: 3, baseMs: 1 }),
    /nope/,
  );
  assert.equal(calls, 3);
});

test("retry stops as soon as a call succeeds", async () => {
  let calls = 0;
  const result = await retry(
    async () => {
      calls += 1;
      if (calls < 2) throw new Error("transient");
      return "recovered";
    },
    { attempts: 5, baseMs: 1 },
  );
  assert.equal(result, "recovered");
  assert.equal(calls, 2);
});
