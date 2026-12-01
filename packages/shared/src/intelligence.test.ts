import { test } from "node:test";
import assert from "node:assert/strict";
import { solveAssignment, bruteForceAssignment, INFEASIBLE } from "./assignment.js";
import {
  cheapestInsertion, simulate, estimatedTravelSeconds, DEFAULT_INSERTION_OPTIONS,
  type CourierRoute, type NewOrder, type InsertionOptions, type Point, type Stop,
} from "./insertion.js";
import { planDispatch, type DispatchCourier, type DispatchOrder } from "./batch-dispatch.js";

/** Deterministic PRNG so property tests are reproducible. */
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

function randomMatrix(rand: () => number, rows: number, cols: number): number[][] {
  return Array.from({ length: rows }, () =>
    Array.from({ length: cols }, () => Math.round(rand() * 100)),
  );
}

// ---------------------------------------------------------------------------
// Assignment
// ---------------------------------------------------------------------------

test("hungarian solves the textbook example", () => {
  const cost = [
    [4, 1, 3],
    [2, 0, 5],
    [3, 2, 2],
  ];
  const result = solveAssignment(cost);
  assert.equal(result.totalCost, 5); // 1 + 2 + 2
  assert.deepEqual(result.rowToCol, [1, 0, 2]);
});

test("hungarian matches exhaustive search on 300 random square matrices", () => {
  const rand = rng(42);
  for (let trial = 0; trial < 300; trial++) {
    const n = 1 + Math.floor(rand() * 6);
    const cost = randomMatrix(rand, n, n);
    assert.equal(
      solveAssignment(cost).totalCost,
      bruteForceAssignment(cost),
      `trial ${trial}: ${JSON.stringify(cost)}`,
    );
  }
});

test("hungarian matches exhaustive search on rectangular matrices both ways", () => {
  const rand = rng(7);
  for (let trial = 0; trial < 300; trial++) {
    const rows = 1 + Math.floor(rand() * 6);
    const cols = 1 + Math.floor(rand() * 6);
    const cost = randomMatrix(rand, rows, cols);
    const result = solveAssignment(cost);

    assert.equal(result.totalCost, bruteForceAssignment(cost), `trial ${trial} ${rows}x${cols}`);

    // The shorter side is fully used and no column is used twice.
    const assigned = result.rowToCol.filter((c) => c >= 0);
    assert.equal(assigned.length, Math.min(rows, cols));
    assert.equal(new Set(assigned).size, assigned.length);
  }
});

test("an infeasible pair is never reported as an assignment", () => {
  const cost = [
    [INFEASIBLE, INFEASIBLE],
    [3, 8],
  ];
  const result = solveAssignment(cost);
  // Row 0 has no feasible courier at all: it must stay unassigned, not be forced
  // onto someone forty minutes away.
  assert.equal(result.rowToCol[0], -1);
  assert.equal(result.rowToCol[1], 0);
  assert.equal(result.totalCost, 3);
});

test("infeasible entries route the matching around them when possible", () => {
  const cost = [
    [1, INFEASIBLE],
    [2, 9],
  ];
  // Greedy would give row 0 → col 0 and row 1 → col 1 (cost 10). That IS the
  // only feasible full matching, so it must be found despite the cheap col 0
  // being contested.
  const result = solveAssignment(cost);
  assert.deepEqual(result.rowToCol, [0, 1]);
  assert.equal(result.totalCost, 10);
});

test("Infinity and NaN-free: infinite costs are treated as infeasible, not poison", () => {
  const cost = [
    [Number.POSITIVE_INFINITY, 4],
    [5, Number.POSITIVE_INFINITY],
  ];
  const result = solveAssignment(cost);
  assert.equal(result.totalCost, 9);
  assert.ok(Number.isFinite(result.totalCost));
});

test("empty inputs return an empty assignment", () => {
  assert.equal(solveAssignment([]).totalCost, 0);
  assert.deepEqual(solveAssignment([[]]).rowToCol, [-1]);
});

// ---------------------------------------------------------------------------
// Insertion
// ---------------------------------------------------------------------------

/** A 1-D city: each point is km east of the origin; 1 km = 1 minute. */
const P = (km: number): Point => ({ latitude: 0, longitude: km });
const oneMinutePerKm = (a: Point, b: Point) => Math.abs(a.longitude - b.longitude) * 60;

const opts: InsertionOptions = {
  ...DEFAULT_INSERTION_OPTIONS,
  travelSeconds: oneMinutePerKm,
  pickupServiceSeconds: 0,
  dropoffServiceSeconds: 0,
  maxRideSeconds: 30 * 60,
  maxOrders: 3,
  delayWeight: 1,
};

const T0 = 1_000_000_000_000;

function emptyRoute(km: number): CourierRoute {
  return { position: P(km), now: T0, stops: [], orders: [] };
}

test("an idle courier gets pickup then drop-off", () => {
  const order: NewOrder = { orderId: "a", pickup: P(2), dropoff: P(5), readyAt: T0 };
  const result = cheapestInsertion(emptyRoute(0), order, opts);

  assert.ok(result.feasible);
  if (!result.feasible) return;
  assert.deepEqual(result.sequence.map((s) => `${s.kind}:${s.orderId}`), ["PICKUP:a", "DROPOFF:a"]);
  assert.equal(result.addedRouteSeconds, 5 * 60); // 0 → 2 → 5
  assert.equal(result.batched, false);
});

test("the courier waits at the counter for food that isn't ready, and that time counts", () => {
  const order: NewOrder = { orderId: "a", pickup: P(1), dropoff: P(2), readyAt: T0 + 10 * 60_000 };
  const result = cheapestInsertion(emptyRoute(0), order, opts);
  assert.ok(result.feasible);
  if (!result.feasible) return;
  // Arrives at minute 1, waits until minute 10, delivers at minute 11.
  assert.equal(result.addedRouteSeconds, 11 * 60);
});

test("precedence: a drop-off before its pickup is infeasible", () => {
  const stops: Stop[] = [
    { orderId: "a", kind: "DROPOFF", location: P(3) },
    { orderId: "a", kind: "PICKUP", location: P(1), readyAt: T0 },
  ];
  const sim = simulate(P(0), T0, stops, new Map([["a", { orderId: "a" }]]), opts);
  assert.equal(sim.feasible, false);
  assert.equal(sim.violation, "PRECEDENCE");
});

test("two orders from the same restaurant to the same street batch almost for free", () => {
  const route: CourierRoute = {
    position: P(0),
    now: T0,
    stops: [
      { orderId: "a", kind: "PICKUP", location: P(2), readyAt: T0 },
      { orderId: "a", kind: "DROPOFF", location: P(6) },
    ],
    orders: [{ orderId: "a" }],
  };
  const order: NewOrder = { orderId: "b", pickup: P(2), dropoff: P(6), readyAt: T0 };
  const result = cheapestInsertion(route, order, opts);

  assert.ok(result.feasible);
  if (!result.feasible) return;
  assert.equal(result.batched, true);
  assert.equal(result.addedRouteSeconds, 0);
  assert.equal(result.delayToOthersSeconds, 0);
});

test("ride-time limit rejects a batch that would leave the first customer's food in the bag", () => {
  // Courier is already carrying order a (picked up at T0), dropping at km 10.
  const route: CourierRoute = {
    position: P(0),
    now: T0,
    stops: [{ orderId: "a", kind: "DROPOFF", location: P(10) }],
    orders: [{ orderId: "a", pickedUpAt: T0 }],
  };
  // A pickup 15 km the other way would make order a ride far longer than 30 min.
  const order: NewOrder = { orderId: "b", pickup: P(-15), dropoff: P(-16), readyAt: T0 };
  const tight = { ...opts, maxRideSeconds: 12 * 60 };
  const result = cheapestInsertion(route, order, tight);

  // The only feasible placement is after a's drop-off; anything before it
  // breaches a's ride limit.
  assert.ok(result.feasible);
  if (!result.feasible) return;
  assert.equal(result.sequence[0]!.orderId, "a", "the carried order must be delivered first");
});

test("capacity is enforced before any routing is attempted", () => {
  const route: CourierRoute = {
    position: P(0),
    now: T0,
    stops: [],
    orders: [{ orderId: "a", pickedUpAt: T0 }, { orderId: "b", pickedUpAt: T0 }, { orderId: "c", pickedUpAt: T0 }],
  };
  const result = cheapestInsertion(route, { orderId: "d", pickup: P(1), dropoff: P(2), readyAt: T0 }, opts);
  assert.equal(result.feasible, false);
  if (result.feasible) return;
  assert.equal(result.reason, "CAPACITY");
});

test("a promised deadline is never broken to make a batch work", () => {
  const route: CourierRoute = {
    position: P(0),
    now: T0,
    stops: [{ orderId: "a", kind: "DROPOFF", location: P(5) }],
    orders: [{ orderId: "a", pickedUpAt: T0, deadline: T0 + 6 * 60_000 }],
  };
  const result = cheapestInsertion(route, { orderId: "b", pickup: P(-10), dropoff: P(-12), readyAt: T0 }, opts);
  assert.ok(result.feasible);
  if (!result.feasible) return;
  // Order a must come first; its deadline is at minute 6 and it is 5 minutes away.
  assert.equal(result.sequence[0]!.orderId, "a");
  assert.ok(result.delayToOthersSeconds === 0);
});

test("cheapest insertion matches exhaustive search over all valid permutations", () => {
  const rand = rng(99);

  for (let trial = 0; trial < 60; trial++) {
    const existing: Stop[] = [];
    const orders: { orderId: string }[] = [];
    const count = Math.floor(rand() * 2) + 1;
    for (let k = 0; k < count; k++) {
      const id = `o${k}`;
      orders.push({ orderId: id });
      existing.push({ orderId: id, kind: "PICKUP", location: P(Math.round(rand() * 20 - 10)), readyAt: T0 });
      existing.push({ orderId: id, kind: "DROPOFF", location: P(Math.round(rand() * 20 - 10)) });
    }

    const route: CourierRoute = { position: P(0), now: T0, stops: existing, orders };
    const order: NewOrder = {
      orderId: "new",
      pickup: P(Math.round(rand() * 20 - 10)),
      dropoff: P(Math.round(rand() * 20 - 10)),
      readyAt: T0,
    };
    const loose = { ...opts, maxRideSeconds: 10_000 };

    const fast = cheapestInsertion(route, order, loose);

    // Reference: every placement of the two new stops into the fixed sequence.
    const all = new Map(orders.map((o) => [o.orderId, o]));
    all.set("new", { orderId: "new" });
    const base = simulate(route.position, T0, existing, new Map(orders.map((o) => [o.orderId, o])), loose);
    let bestCost = Number.POSITIVE_INFINITY;
    for (let i = 0; i <= existing.length; i++) {
      for (let j = i; j <= existing.length; j++) {
        const seq = [
          ...existing.slice(0, i),
          { orderId: "new", kind: "PICKUP" as const, location: order.pickup, readyAt: T0 },
          ...existing.slice(i, j),
          { orderId: "new", kind: "DROPOFF" as const, location: order.dropoff },
          ...existing.slice(j),
        ];
        const sim = simulate(route.position, T0, seq, all, loose);
        if (!sim.feasible) continue;
        let delay = 0;
        for (const o of orders) {
          delay += Math.max(0, (sim.dropoffAt.get(o.orderId) ?? 0) - (base.dropoffAt.get(o.orderId) ?? 0));
        }
        const c = (sim.endsAt - base.endsAt) / 1000 + loose.delayWeight * (delay / 1000);
        bestCost = Math.min(bestCost, c);
      }
    }

    assert.ok(fast.feasible, `trial ${trial} should be feasible`);
    if (!fast.feasible) continue;
    assert.ok(Math.abs(fast.cost - bestCost) < 1e-6, `trial ${trial}: ${fast.cost} vs ${bestCost}`);
  }
});

test("estimated travel uses a detour factor over straight-line distance", () => {
  const travel = estimatedTravelSeconds(16, 1.35);
  // Leipzig Hbf → Völkerschlachtdenkmal: ~4.35 km straight line, so
  // 4.35 × 1.35 detour at 16 km/h ≈ 22.0 minutes.
  const seconds = travel({ latitude: 51.3459, longitude: 12.381 }, { latitude: 51.3123, longitude: 12.4131 });
  const minutes = seconds / 60;
  assert.ok(minutes > 20 && minutes < 24, `got ${minutes}`);
});

// ---------------------------------------------------------------------------
// Batch dispatch
// ---------------------------------------------------------------------------

const dispatchOpts = {
  ...opts,
  fairnessSecondsPerEuro: 0,
  maxAcceptableCostSeconds: 60 * 60,
};

function courier(id: string, km: number, extra: Partial<DispatchCourier> = {}): DispatchCourier {
  return {
    courierId: id,
    route: emptyRoute(km),
    earningsDeficit: 0,
    ageCheckCertified: true,
    ...extra,
  };
}

function order(id: string, pickupKm: number, dropKm: number, extra: Partial<DispatchOrder> = {}): DispatchOrder {
  return { orderId: id, pickup: P(pickupKm), dropoff: P(dropKm), readyAt: T0, requiresAgeCheck: false, ...extra };
}

test("joint assignment beats greedy where greedy strands an order", () => {
  // Courier X at 0, courier Y at 10. Order 1 at km 1, order 2 at km −1... arranged
  // so that greedy-by-arrival gives order 1 the courier order 2 needed.
  const couriers = [courier("X", 0), courier("Y", 9)];
  const orders = [
    order("o1", 4, 4),   // X: 4 min, Y: 5 min — first in line, greedy takes X
    order("o2", 0, 0),   // X: 0 min, Y: 9 min — now stuck with Y
  ];

  const plan = planDispatch(orders, couriers, dispatchOpts);
  const byOrder = Object.fromEntries(plan.assignments.map((a) => [a.orderId, a.courierId]));

  // Greedy total: X→o1 (4) + Y→o2 (9) = 13. Joint: X→o2 (0) + Y→o1 (5) = 5.
  assert.equal(byOrder.o2, "X");
  assert.equal(byOrder.o1, "Y");
  assert.ok(plan.assignments.every((a) => a.reasonCodes.includes("JOINT_OPTIMUM")));
});

test("an age-restricted order is never given to an uncertified courier, however close", () => {
  const couriers = [
    courier("near-uncertified", 0, { ageCheckCertified: false }),
    courier("far-certified", 8),
  ];
  const plan = planDispatch([order("beer", 0, 1, { requiresAgeCheck: true })], couriers, dispatchOpts);
  assert.equal(plan.assignments[0]?.courierId, "far-certified");
});

test("an order with no reachable courier stays queued, with the reason", () => {
  const couriers = [courier("far", 200)];
  const plan = planDispatch([order("o1", 0, 1)], couriers, { ...dispatchOpts, maxAcceptableCostSeconds: 30 * 60 });
  assert.equal(plan.assignments.length, 0);
  assert.equal(plan.unassigned[0]?.orderId, "o1");
});

test("with no couriers on shift, every order reports why", () => {
  const plan = planDispatch([order("o1", 0, 1), order("o2", 1, 2)], [], dispatchOpts);
  assert.equal(plan.unassigned.length, 2);
  assert.ok(plan.unassigned.every((u) => u.reason === "NO_COURIERS_ON_SHIFT"));
});

test("fairness can tilt a close call but never turn a bad route into a good one", () => {
  // Two couriers equidistant; the one behind on earnings should get it.
  const tie = planDispatch(
    [order("o1", 5, 6)],
    [courier("ahead", 4), courier("behind", 6, { earningsDeficit: 2000 })],
    { ...dispatchOpts, fairnessSecondsPerEuro: 10 },
  );
  assert.equal(tie.assignments[0]?.courierId, "behind");
  assert.ok(tie.assignments[0]?.reasonCodes.includes("EARNINGS_BALANCE"));

  // But a huge deficit must not send a far courier over a near one.
  const clear = planDispatch(
    [order("o1", 0, 1)],
    [courier("near", 0), courier("far", 20, { earningsDeficit: 1_000_000 })],
    { ...dispatchOpts, fairnessSecondsPerEuro: 10 },
  );
  assert.equal(clear.assignments[0]?.courierId, "near");
});
