import { test } from "node:test";
import assert from "node:assert/strict";
import {
  nextRetryAt, handlerIdempotencyKey,
  MAX_DELIVERY_ATTEMPTS, RETRY_BACKOFF_SECONDS,
} from "./events.js";

test("retries back off exponentially and then stop", () => {
  const from = new Date("2026-11-30T12:00:00Z");

  const first = nextRetryAt(0, from);
  assert.equal((first!.getTime() - from.getTime()) / 1000, RETRY_BACKOFF_SECONDS[0]);

  const second = nextRetryAt(1, from);
  assert.ok(second!.getTime() > first!.getTime(), "backoff must increase");

  // Exhausted: null means park it for a human rather than retry forever.
  assert.equal(nextRetryAt(MAX_DELIVERY_ATTEMPTS, from), null);
  assert.equal(nextRetryAt(MAX_DELIVERY_ATTEMPTS + 5, from), null);
});

test("the backoff schedule is strictly increasing", () => {
  for (let i = 1; i < RETRY_BACKOFF_SECONDS.length; i++) {
    assert.ok(
      RETRY_BACKOFF_SECONDS[i]! > RETRY_BACKOFF_SECONDS[i - 1]!,
      `step ${i} must be longer than the previous`,
    );
  }
  // The last retry should be far enough out that a human can intervene first.
  assert.ok(RETRY_BACKOFF_SECONDS[RETRY_BACKOFF_SECONDS.length - 1]! >= 3600);
});

test("handler idempotency keys are unique per handler and per event", () => {
  const a = handlerIdempotencyKey("evt_1", "cashback.award");
  const b = handlerIdempotencyKey("evt_1", "loyalty.award");
  const c = handlerIdempotencyKey("evt_2", "cashback.award");

  // Two handlers on the same event must not collide, or one would skip the
  // other's work and the customer would lose a credit.
  assert.notEqual(a, b);
  assert.notEqual(a, c);
  assert.equal(a, handlerIdempotencyKey("evt_1", "cashback.award"));
});
