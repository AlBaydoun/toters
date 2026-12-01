/**
 * Route insertion for pickup-and-delivery batching.
 *
 * A courier already carrying an order can often take a second one cheaply — but
 * "cheaply" has to be measured, and the measurement has a catch that naive
 * batching ignores: every minute saved for the platform by batching is a minute
 * the first customer's food spends in a bag. So the cost of an insertion is the
 * extra route time PLUS the delay it imposes on customers already on the run,
 * and a hard ride-time limit stops food going cold no matter how efficient the
 * route looks.
 *
 * Constraints enforced on every candidate:
 *   - precedence: an order is picked up before it is dropped off
 *   - ride time: no order spends longer than `maxRideSeconds` between pickup and
 *     drop-off (food quality, and for groceries, the cold chain)
 *   - capacity: at most `maxOrders` orders on one run (bag size)
 *   - deadlines: an order with a promised time is not pushed past it
 */

export interface Point {
  latitude: number;
  longitude: number;
}

export type StopKind = "PICKUP" | "DROPOFF";

export interface Stop {
  orderId: string;
  kind: StopKind;
  location: Point;
  /** Pickups only: the courier cannot leave before the order is ready. */
  readyAt?: number;
  /**
   * Pickups only, for multi-store orders: which shop this collection is from.
   * Absent on ordinary single-pickup orders.
   */
  pickupKey?: string;
  /**
   * Pickups only. Ambient goods — groceries, pharmacy, retail — tolerate a longer
   * ride than hot food, so a multi-store run is not rejected just because the
   * groceries were collected first.
   */
  ambient?: boolean;
}

/** An order already on the courier's run. */
export interface RunOrder {
  orderId: string;
  /** Set when the courier has already collected it and is carrying it. */
  pickedUpAt?: number;
  /** Latest acceptable drop-off, epoch ms, if one was promised. */
  deadline?: number;
}

export interface CourierRoute {
  position: Point;
  /** Epoch ms the route is evaluated from. */
  now: number;
  /** Remaining stops in order. Picked-up orders have only their DROPOFF here. */
  stops: Stop[];
  orders: RunOrder[];
}

export interface NewOrder {
  orderId: string;
  pickup: Point;
  dropoff: Point;
  readyAt: number;
  deadline?: number;
  /**
   * Multi-store: every collection for this order, in the order they should be
   * made. When present it replaces `pickup`. All of them precede the single
   * drop-off, and the order stays ONE row for the assignment solver — split into
   * separate jobs, the halves could be handed to different couriers.
   */
  pickups?: { key: string; location: Point; readyAt: number; ambient: boolean }[];
}

export interface InsertionOptions {
  /** Seconds to travel between two points. Injected so a real matrix can replace the estimate. */
  travelSeconds: (from: Point, to: Point) => number;
  maxRideSeconds: number;
  /** Ride limit for ambient goods on a multi-store run. */
  maxAmbientRideSeconds: number;
  maxOrders: number;
  /** Handover at a counter. */
  pickupServiceSeconds: number;
  /** Handover at a door, stairs included. */
  dropoffServiceSeconds: number;
  /**
   * How heavily delay to existing customers counts against the platform's saved
   * route time. 1 means a minute of someone's food waiting costs the same as a
   * minute of courier time; above 1 favours the customer.
   */
  delayWeight: number;
}

export const DEFAULT_INSERTION_OPTIONS: Omit<InsertionOptions, "travelSeconds"> = {
  // 25 minutes is roughly where hot food stops being hot in an insulated bag.
  maxRideSeconds: 25 * 60,
  // Groceries and pharmacy can ride with the courier while they collect hot food.
  maxAmbientRideSeconds: 45 * 60,
  maxOrders: 3,
  pickupServiceSeconds: 90,
  dropoffServiceSeconds: 150,
  delayWeight: 1.5,
};

export interface Simulation {
  feasible: boolean;
  /** Epoch ms the last stop completes. */
  endsAt: number;
  /** Earliest pickup per order — when the courier first took responsibility for it. */
  pickupAt: Map<string, number>;
  dropoffAt: Map<string, number>;
  violation: string | null;
}

/** Walk the route forward in time, waiting at counters for food that isn't ready. */
export function simulate(
  start: Point,
  now: number,
  stops: Stop[],
  orders: Map<string, RunOrder>,
  opts: InsertionOptions,
): Simulation {
  let clock = now;
  let here = start;
  const pickupAt = new Map<string, number>();
  const dropoffAt = new Map<string, number>();
  /** Every individual collection, so each can be checked against its own limit. */
  const collections: { orderId: string; at: number; ambient: boolean }[] = [];

  for (const order of orders.values()) {
    if (order.pickedUpAt != null) {
      pickupAt.set(order.orderId, order.pickedUpAt);
      collections.push({ orderId: order.orderId, at: order.pickedUpAt, ambient: false });
    }
  }

  // How many collections each order still needs before it may be dropped off.
  const remaining = new Map<string, number>();
  for (const stop of stops) {
    if (stop.kind === "PICKUP") remaining.set(stop.orderId, (remaining.get(stop.orderId) ?? 0) + 1);
  }

  for (const stop of stops) {
    clock += opts.travelSeconds(here, stop.location) * 1000;
    here = stop.location;

    if (stop.kind === "PICKUP") {
      // Arriving early means standing at the counter; that time is real.
      if (stop.readyAt != null && clock < stop.readyAt) clock = stop.readyAt;
      clock += opts.pickupServiceSeconds * 1000;
      if (!pickupAt.has(stop.orderId)) pickupAt.set(stop.orderId, clock);
      collections.push({ orderId: stop.orderId, at: clock, ambient: stop.ambient === true });
      remaining.set(stop.orderId, (remaining.get(stop.orderId) ?? 1) - 1);
    } else {
      // A multi-store order may only be dropped off once every shop is collected.
      if (!pickupAt.has(stop.orderId) || (remaining.get(stop.orderId) ?? 0) > 0) {
        return { feasible: false, endsAt: clock, pickupAt, dropoffAt, violation: "PRECEDENCE" };
      }
      clock += opts.dropoffServiceSeconds * 1000;
      dropoffAt.set(stop.orderId, clock);
    }
  }

  for (const collection of collections) {
    const dropped = dropoffAt.get(collection.orderId);
    if (dropped == null) continue;
    const limit = collection.ambient ? opts.maxAmbientRideSeconds : opts.maxRideSeconds;
    if ((dropped - collection.at) / 1000 > limit) {
      return { feasible: false, endsAt: clock, pickupAt, dropoffAt, violation: "RIDE_TIME" };
    }
  }

  for (const [orderId, dropped] of dropoffAt) {
    const deadline = orders.get(orderId)?.deadline;
    if (deadline != null && dropped > deadline) {
      return { feasible: false, endsAt: clock, pickupAt, dropoffAt, violation: "DEADLINE" };
    }
  }

  return { feasible: true, endsAt: clock, pickupAt, dropoffAt, violation: null };
}

export interface InsertionResult {
  feasible: true;
  /** What the dispatcher minimises: added route time plus weighted delay to others. */
  cost: number;
  sequence: Stop[];
  addedRouteSeconds: number;
  delayToOthersSeconds: number;
  pickupAt: number;
  dropoffAt: number;
  /** True when this order joins a run that already has orders on it. */
  batched: boolean;
}

export interface InsertionFailure {
  feasible: false;
  reason: "CAPACITY" | "RIDE_TIME" | "DEADLINE" | "PRECEDENCE" | "NO_FEASIBLE_POSITION";
}

/**
 * Cheapest feasible insertion of one order into one courier's route.
 *
 * Exhaustive over positions — O(L²) candidates each simulated in O(L), for runs
 * of at most a handful of stops. Heuristics are for when exhaustive is too slow,
 * and here it is not.
 */
export function cheapestInsertion(
  route: CourierRoute,
  order: NewOrder,
  opts: InsertionOptions,
): InsertionResult | InsertionFailure {
  if (route.orders.length + 1 > opts.maxOrders) {
    return { feasible: false, reason: "CAPACITY" };
  }

  const existing = new Map(route.orders.map((o) => [o.orderId, o]));
  const baseline = simulate(route.position, route.now, route.stops, existing, opts);
  // A route that is already infeasible (a courier stuck in traffic) is the
  // reference point anyway; the question is only whether adding to it is worse.
  const baselineEnd = baseline.endsAt;

  const withNew = new Map(existing);
  withNew.set(order.orderId, { orderId: order.orderId, deadline: order.deadline });

  // The order's own stops, in the order they must happen: each collection, then
  // the drop-off. Ordinary orders have one collection.
  const collectStops: Stop[] = order.pickups && order.pickups.length > 0
    ? order.pickups.map((p) => ({
        orderId: order.orderId,
        kind: "PICKUP" as const,
        location: p.location,
        readyAt: p.readyAt,
        pickupKey: p.key,
        ambient: p.ambient,
      }))
    : [{ orderId: order.orderId, kind: "PICKUP" as const, location: order.pickup, readyAt: order.readyAt }];
  const newStops: Stop[] = [
    ...collectStops,
    { orderId: order.orderId, kind: "DROPOFF", location: order.dropoff },
  ];

  let best: InsertionResult | null = null;
  let lastViolation: InsertionFailure["reason"] = "NO_FEASIBLE_POSITION";

  // Every way to interleave the new stops into the existing route while keeping
  // both sequences in their own order: non-decreasing insertion positions.
  // C(L + m, m) candidates — 84 for a six-stop route and a two-shop order.
  for (const positions of nonDecreasing(newStops.length, route.stops.length)) {
    const sequence: Stop[] = [];
    let k = 0;
    for (let i = 0; i <= route.stops.length; i++) {
      while (k < newStops.length && positions[k] === i) sequence.push(newStops[k++]!);
      if (i < route.stops.length) sequence.push(route.stops[i]!);
    }

    const sim = simulate(route.position, route.now, sequence, withNew, opts);
    if (!sim.feasible) {
      lastViolation = (sim.violation as InsertionFailure["reason"]) ?? lastViolation;
      continue;
    }

    let delayToOthers = 0;
    for (const o of route.orders) {
      const before = baseline.dropoffAt.get(o.orderId);
      const after = sim.dropoffAt.get(o.orderId);
      if (before != null && after != null) delayToOthers += Math.max(0, after - before);
    }

    const addedRouteSeconds = (sim.endsAt - baselineEnd) / 1000;
    const delaySeconds = delayToOthers / 1000;
    const cost = addedRouteSeconds + opts.delayWeight * delaySeconds;

    if (!best || cost < best.cost) {
      best = {
        feasible: true,
        cost,
        sequence,
        addedRouteSeconds,
        delayToOthersSeconds: delaySeconds,
        pickupAt: sim.pickupAt.get(order.orderId)!,
        dropoffAt: sim.dropoffAt.get(order.orderId)!,
        batched: route.orders.length > 0,
      };
    }
  }

  return best ?? { feasible: false, reason: lastViolation };
}

/**
 * All non-decreasing sequences of `count` positions in [0, max]: where each new
 * stop goes, such that the new stops keep their own order.
 */
function* nonDecreasing(count: number, max: number, from = 0): Generator<number[]> {
  if (count === 0) {
    yield [];
    return;
  }
  for (let p = from; p <= max; p++) {
    for (const rest of nonDecreasing(count - 1, max, p)) yield [p, ...rest];
  }
}

/** Straight-line distance with a detour factor, at an assumed speed. */
export function estimatedTravelSeconds(kmh: number, detourFactor = 1.35) {
  return (from: Point, to: Point): number => {
    const R = 6371;
    const toRad = (d: number) => (d * Math.PI) / 180;
    const dLat = toRad(to.latitude - from.latitude);
    const dLon = toRad(to.longitude - from.longitude);
    const h =
      Math.sin(dLat / 2) ** 2 +
      Math.sin(dLon / 2) ** 2 * Math.cos(toRad(from.latitude)) * Math.cos(toRad(to.latitude));
    const km = 2 * R * Math.asin(Math.sqrt(h)) * detourFactor;
    return (km / kmh) * 3600;
  };
}
