import { test } from "node:test";
import assert from "node:assert/strict";
import * as eta from "./eta-model.js";
import * as prep from "./prep-model.js";
import * as fc from "./forecast.js";
import { recommendPositions, type Hotspot } from "./positioning.js";
import type { Point } from "./insertion.js";

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Standard normal via Box–Muller, seeded. */
function gaussian(rand: () => number) {
  return () => {
    const u = Math.max(1e-12, rand());
    const v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
}

function randomFeatures(rand: () => number): eta.EtaFeatures {
  return {
    prepRemainingMin: rand() * 25,
    travelKm: 0.3 + rand() * 6,
    pickupKm: rand() * 3,
    peak: rand() < 0.35 ? 1 : 0,
    weekend: rand() < 0.3 ? 1 : 0,
    demandRatio: 0.5 + rand() * 2,
  };
}

// ---------------------------------------------------------------------------
// ETA
// ---------------------------------------------------------------------------

test("cold start reproduces the legacy heuristic exactly", () => {
  const state = eta.initialState();
  const f: eta.EtaFeatures = {
    prepRemainingMin: 12, travelKm: 2.5, pickupKm: 1, peak: 1, weekend: 0, demandRatio: 1.4,
  };
  const legacy = 1.15 * (12 + 2.5 * (60 / 16) + 1 * (60 / 16)) + 4;
  // Deploying the model must change nothing until evidence arrives.
  assert.ok(Math.abs(eta.predictMean(state, f) - legacy) < 1e-9);
});

test("RLS recovers the true coefficients from data", () => {
  const rand = rng(11);
  const truth = { bias: 6, prep: 1.0, travel: 3.0, pickup: 2.5, peak: 5, weekend: 2, demand: 4 };
  let state = eta.initialState();

  for (let i = 0; i < 3000; i++) {
    const f = randomFeatures(rand);
    const y =
      truth.bias + truth.prep * f.prepRemainingMin + truth.travel * f.travelKm +
      truth.pickup * f.pickupKm + truth.peak * f.peak + truth.weekend * f.weekend +
      truth.demand * f.demandRatio;
    state = eta.update(state, f, y);
  }

  const w = eta.health(state).weights;
  // The legacy prior was wrong on every one of these; the model must have moved
  // off it to the truth.
  assert.ok(Math.abs(w.prepRemainingMin! - truth.prep) < 0.05, `prep ${w.prepRemainingMin}`);
  assert.ok(Math.abs(w.travelKm! - truth.travel) < 0.05, `travel ${w.travelKm}`);
  assert.ok(Math.abs(w.pickupKm! - truth.pickup) < 0.05, `pickup ${w.pickupKm}`);
  assert.ok(Math.abs(w.peak! - truth.peak) < 0.1, `peak ${w.peak}`);
  assert.ok(Math.abs(w.weekend! - truth.weekend) < 0.1, `weekend ${w.weekend}`);
  assert.ok(Math.abs(w.demandRatio! - truth.demand) < 0.1, `demand ${w.demandRatio}`);
});

test("the covariance cannot wind up when a feature stops varying", () => {
  const rand = rng(3);
  let state = eta.initialState();

  // A week of no weekend deliveries: that feature receives no information, and
  // without the guard its variance would grow by 1/λ every step.
  for (let i = 0; i < 20_000; i++) {
    const f = { ...randomFeatures(rand), weekend: 0 };
    state = eta.update(state, f, 30 + rand() * 5);
  }

  const d = Math.sqrt(state.covariance.length);
  let trace = 0;
  for (let i = 0; i < d; i++) trace += state.covariance[i * d + i]!;
  assert.ok(trace <= eta.MAX_TRACE * 1.0001, `trace ${trace}`);
  assert.ok(state.weights.every(Number.isFinite));
});

test("the promise is calibrated: about four in five arrive by the time shown", () => {
  const rand = rng(21);
  const noise = gaussian(rng(22));
  let state = eta.initialState();

  for (let i = 0; i < 4000; i++) {
    const f = randomFeatures(rand);
    const truth = 5 + 1.1 * f.prepRemainingMin + 3.2 * f.travelKm + 2.4 * f.pickupKm + 4 * f.peak;
    const actual = Math.max(5, truth + noise() * 6);
    // Use the promise exactly as a customer would have seen it.
    const promised = eta.predict(state, f).promised;
    state = eta.update(state, f, actual, promised);
  }

  const health = eta.health(state);
  assert.ok(health.coverage != null);
  assert.ok(
    health.coverage! >= eta.COVERAGE_FLOOR && health.coverage! <= eta.COVERAGE_CEILING,
    `coverage ${health.coverage}`,
  );
  assert.equal(health.calibrated, true);
  // With an unbiased model the signed error should be near zero.
  assert.ok(Math.abs(health.bias) < 1.5, `bias ${health.bias}`);
});

test("promises are rounded up to 5 minutes and never below the mean", () => {
  const state = eta.initialState();
  const prediction = eta.predict(state, {
    prepRemainingMin: 7, travelKm: 1.3, pickupKm: 0.4, peak: 0, weekend: 0, demandRatio: 1,
  });
  assert.equal(prediction.promised % 5, 0);
  assert.ok(prediction.promised >= prediction.mean);
});

test("a model that is systematically optimistic is reported as such", () => {
  let state = eta.initialState();
  const f: eta.EtaFeatures = {
    prepRemainingMin: 10, travelKm: 2, pickupKm: 1, peak: 0, weekend: 0, demandRatio: 1,
  };
  // Every delivery takes 20 minutes longer than the cold-start prediction, and
  // we promised the cold-start number each time.
  const promised = eta.predict(state, f).promised;
  for (let i = 0; i < 150; i++) {
    state = eta.update(state, f, eta.predictMean(eta.initialState(), f) + 20, promised);
  }
  const h = eta.health(state);
  assert.ok(h.coverage! < 0.2, `coverage ${h.coverage}`);
  assert.equal(h.calibrated, false);
});

test("calendar features follow Berlin time, not UTC", () => {
  // 17:30 UTC on a Saturday in December is 18:30 in Berlin: dinner peak.
  assert.deepEqual(eta.calendarFeatures(new Date("2026-12-05T17:30:00Z")), { peak: 1, weekend: 1 });
  // 10:30 UTC on a Tuesday is 11:30 in Berlin: lunch peak.
  assert.deepEqual(eta.calendarFeatures(new Date("2026-12-01T10:30:00Z")), { peak: 1, weekend: 0 });
  // 15:00 UTC Tuesday is 16:00 Berlin: off-peak.
  assert.deepEqual(eta.calendarFeatures(new Date("2026-12-01T15:00:00Z")), { peak: 0, weekend: 0 });
});

// ---------------------------------------------------------------------------
// Prep
// ---------------------------------------------------------------------------

function statsOf(values: number[]): prep.LogStats {
  return values.reduce((s, v) => prep.addObservation(s, v), prep.EMPTY_STATS);
}

test("a merchant with no data gets its vertical's prior, not a global constant", () => {
  const restaurant = prep.estimatePrep({
    vertical: "RESTAURANT",
    verticalStats: prep.EMPTY_STATS,
    merchantStats: prep.EMPTY_STATS,
    cellStats: prep.EMPTY_STATS,
  });
  const pharmacy = prep.estimatePrep({
    vertical: "PHARMACY",
    verticalStats: prep.EMPTY_STATS,
    merchantStats: prep.EMPTY_STATS,
    cellStats: prep.EMPTY_STATS,
  });

  assert.equal(restaurant.medianSeconds, prep.VERTICAL_PRIOR_SECONDS.RESTAURANT);
  assert.equal(pharmacy.medianSeconds, prep.VERTICAL_PRIOR_SECONDS.PHARMACY);
  assert.equal(restaurant.dominantLevel, "PRIOR");
});

test("estimates move from the parent toward the cell as evidence accumulates", () => {
  const merchant = statsOf(Array(40).fill(900)); // 15 minutes all day
  const estimates = [0, 2, 5, 20, 200].map((n) =>
    prep.estimatePrep({
      vertical: "RESTAURANT",
      verticalStats: prep.EMPTY_STATS,
      merchantStats: merchant,
      cellStats: statsOf(Array(n).fill(1800)), // but 30 minutes at dinner
    }).medianSeconds,
  );

  // Monotonic: each step closer to 1800.
  for (let i = 1; i < estimates.length; i++) {
    assert.ok(estimates[i]! >= estimates[i - 1]!, `not monotonic: ${estimates}`);
  }
  assert.ok(estimates[0]! < 1100, "no cell data should look like the merchant's day average");
  assert.ok(estimates[4]! > 1700, "abundant cell data should dominate");
});

test("one disastrous order barely moves the estimate — geometric, not arithmetic", () => {
  const values = [...Array(19).fill(600), 6000];
  const estimate = prep.estimatePrep({
    vertical: "RESTAURANT",
    verticalStats: prep.EMPTY_STATS,
    merchantStats: statsOf(values),
    cellStats: statsOf(values),
  });

  const arithmetic = values.reduce((a, b) => a + b, 0) / values.length; // 870
  assert.ok(estimate.medianSeconds < arithmetic, `${estimate.medianSeconds} vs ${arithmetic}`);
  assert.ok(estimate.p80Seconds > estimate.medianSeconds);
});

test("prep buckets are computed in Berlin time", () => {
  // Saturday 18:30 UTC → 19:30 Berlin.
  assert.equal(prep.bucketFor(new Date("2026-12-05T18:30:00Z")), "WEEKEND_DINNER");
  // Tuesday 11:30 UTC → 12:30 Berlin.
  assert.equal(prep.bucketFor(new Date("2026-12-01T11:30:00Z")), "WEEKDAY_LUNCH");
  // Tuesday 05:00 UTC → 06:00 Berlin.
  assert.equal(prep.bucketFor(new Date("2026-12-01T05:00:00Z")), "WEEKDAY_MORNING");
});

test("a zero-second prep is clamped rather than producing log(0)", () => {
  const stats = prep.addObservation(prep.EMPTY_STATS, 0);
  assert.ok(Number.isFinite(stats.sumLog));
});

// ---------------------------------------------------------------------------
// Forecast
// ---------------------------------------------------------------------------

function weeklyPattern(weeks: number): number[] {
  const out: number[] = [];
  for (let w = 0; w < weeks; w++) {
    for (let h = 0; h < fc.HOURS_PER_WEEK; h++) {
      const hourOfDay = h % 24;
      const day = Math.floor(h / 24);
      const dinner = hourOfDay >= 18 && hourOfDay < 21 ? 20 : 0;
      const lunch = hourOfDay >= 11 && hourOfDay < 14 ? 12 : 0;
      const weekendBoost = day >= 5 ? 6 : 0;
      out.push(2 + dinner + lunch + (dinner ? weekendBoost : 0));
    }
  }
  return out;
}

test("a clean weekly pattern is forecast exactly", () => {
  const series = weeklyPattern(3);
  const state = fc.fitBest(series);
  assert.equal(state.method, "HOLT_WINTERS");

  const points = fc.forecast(state, 48);
  const expected = weeklyPattern(4).slice(series.length, series.length + 48);
  points.forEach((p, i) => {
    assert.ok(Math.abs(p.mean - expected[i]!) < 1e-6, `hour ${i}: ${p.mean} vs ${expected[i]}`);
  });
});

test("forecasts are never negative, whatever the arithmetic says", () => {
  const rand = rng(5);
  const series = weeklyPattern(3).map((v) => Math.max(0, v + (rand() - 0.5) * 8));
  const points = fc.forecast(fc.fitBest(series), 168);
  assert.ok(points.every((p) => p.mean >= 0 && p.lower80 >= 0));
  assert.ok(points.every((p) => p.upper80 >= p.mean));
});

test("short histories fall back honestly and say so", () => {
  assert.equal(fc.fitBest(weeklyPattern(1)).method, "SEASONAL_NAIVE");
  assert.equal(fc.fitBest(Array(48).fill(5)).method, "MEAN");

  // One week of history: tomorrow should look like the same weekday last week.
  const week = weeklyPattern(1);
  const next = fc.forecast(fc.fitBest(week), 24);
  next.forEach((p, i) => assert.ok(Math.abs(p.mean - week[i]!) < 1e-6));
});

test("inverse normal CDF is correct at reference points", () => {
  assert.ok(Math.abs(fc.inverseNormalCdf(0.5)) < 1e-6);
  assert.ok(Math.abs(fc.inverseNormalCdf(0.975) - 1.959964) < 1e-4);
  assert.ok(Math.abs(fc.inverseNormalCdf(0.8) - 0.841621) < 1e-4);
  assert.ok(Math.abs(fc.inverseNormalCdf(0.1) + fc.inverseNormalCdf(0.9)) < 1e-6);
  assert.throws(() => fc.inverseNormalCdf(0));
  assert.throws(() => fc.inverseNormalCdf(1));
});

test("the staffing service level falls out of the unit economics", () => {
  const ratio = fc.criticalRatio(fc.DEFAULT_ECONOMICS);
  // 2.2 drops × €6.00 lost vs €17.40 for an idle employed courier-hour.
  assert.ok(Math.abs(ratio - 1320 / 3060) < 1e-9);
  // Below one half: with employed couriers and thin margins, the economically
  // optimal plan staffs slightly below the mean forecast, not at the 80th
  // percentile.
  assert.ok(ratio < 0.5);
});

test("valuing a lost order more raises staffing; a pricier courier-hour lowers it", () => {
  const points = fc.forecast(fc.fitBest(weeklyPattern(3)), 24);
  const total = (econ: fc.StaffingEconomics) =>
    fc.recommendStaffing(points, econ).reduce((s, r) => s + r.couriers, 0);

  const base = total(fc.DEFAULT_ECONOMICS);
  assert.ok(total({ ...fc.DEFAULT_ECONOMICS, lostOrderCents: 2000 }) >= base);
  assert.ok(total({ ...fc.DEFAULT_ECONOMICS, loadedCourierHourCents: 4000 }) <= base);
});

test("zero forecast demand staffs zero couriers", () => {
  const recs = fc.recommendStaffing(
    [{ horizon: 1, mean: 0, lower80: 0, upper80: 0, sigma: 0 }],
    fc.DEFAULT_ECONOMICS,
  );
  assert.equal(recs[0]!.couriers, 0);
});

// ---------------------------------------------------------------------------
// Positioning
// ---------------------------------------------------------------------------

const near = (a: Point, b: Point) => Math.abs(a.longitude - b.longitude) * 60;
const at = (km: number): Point => ({ latitude: 0, longitude: km });

const positionOpts = {
  dropsPerCourierHour: 2,
  travelSeconds: near,
  maxRepositionSeconds: 15 * 60,
  minimumBenefit: 0.2,
};

test("couriers spread across shortfalls instead of piling into the busiest zone", () => {
  const hotspots: Hotspot[] = [
    { zoneId: "A", centroid: at(1), forecastOrders: 2, committedCouriers: 0 }, // needs 1
    { zoneId: "B", centroid: at(2), forecastOrders: 2, committedCouriers: 0 }, // needs 1
  ];
  const advice = recommendPositions(
    [{ courierId: "c1", position: at(0) }, { courierId: "c2", position: at(0) }],
    hotspots,
    positionOpts,
  );
  const zones = advice.map((a) => a.zoneId).sort();
  assert.deepEqual(zones, ["A", "B"]);
});

test("no shortfall means stay put", () => {
  const advice = recommendPositions(
    [{ courierId: "c1", position: at(0) }],
    [{ zoneId: "A", centroid: at(1), forecastOrders: 2, committedCouriers: 3 }],
    positionOpts,
  );
  assert.equal(advice[0]!.zoneId, null);
  assert.equal(advice[0]!.reason, "STAY_PUT_NO_NEARBY_SHORTFALL");
});

test("nobody is sent beyond the repositioning radius", () => {
  const advice = recommendPositions(
    [{ courierId: "c1", position: at(0) }],
    [{ zoneId: "far", centroid: at(40), forecastOrders: 50, committedCouriers: 0 }],
    positionOpts,
  );
  assert.equal(advice[0]!.zoneId, null);
});
