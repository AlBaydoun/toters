import { test } from "node:test";
import assert from "node:assert/strict";
import { expiryState } from "./points.js";

const DAY = 86_400_000;
const now = Date.parse("2027-06-01T00:00:00Z");
const lot = (points: number, expiresInDays: number | null, createdDaysAgo = 0) => ({
  points,
  expiresAt: expiresInDays == null ? null : now + expiresInDays * DAY,
  createdAt: now - createdDaysAgo * DAY,
});

test("points: spending uses the soonest-expiring lot first, so nothing usable is lost", () => {
  // 100 expiring yesterday, 100 expiring next year; 100 were redeemed.
  const s = expiryState([lot(100, 365, 10), lot(100, -1, 900)], 100, now);
  assert.equal(s.expireNow, 0, "the redemption used the old lot, so nothing expires");
  assert.equal(s.remaining, 100);
});

test("points: the unspent remainder of a lapsed lot expires, once", () => {
  const lots = [lot(100, -1, 900), lot(50, 365, 10)];
  const first = expiryState(lots, 30, now);
  assert.equal(first.expireNow, 70);
  // Recorded as consumption, the same run finds nothing more.
  assert.equal(expiryState(lots, 30 + 70, now).expireNow, 0);
  assert.equal(expiryState(lots, 100, now).remaining, 50);
});

test("points: a reminder window flags what expires soon", () => {
  const s = expiryState([lot(40, 10), lot(60, 25), lot(80, 200)], 0, now);
  assert.deepEqual(s.expiringSoon, { points: 100, firstAt: now + 10 * DAY });
  assert.equal(expiryState([lot(80, 200)], 0, now).expiringSoon, null);
  assert.equal(expiryState([lot(80, null)], 0, now).expireNow, 0, "lots without a date never expire");
});
