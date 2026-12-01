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
}

export interface InsertionOptions {
  /** Seconds to travel between two points. Injected so a real matrix can replace the estimate. */
  travelSeconds: (from: Point, to: Point) => number;
  maxRideSeconds: number;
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
  maxOrders: 3,
  pickupServiceSeconds: 90,
  dropoffServiceSeconds: 150,
  delayWeight: 1.5,
};

export interface Simulation {
  feasible: boolean;
  /** Epoch ms the last stop completes. */
  endsAt: number;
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

  for (const order of orders.values()) {
    if (order.pickedUpAt != null) pickupAt.set(order.orderId, order.pickedUpAt);
  }

  for (const stop of stops) {
    clock += opts.travelSeconds(here, stop.location) * 1000;
    here = stop.location;

    if (stop.kind === "PICKUP") {
      // Arriving early means standing at the counter; that time is real.
      if (stop.readyAt != null && clock < stop.readyAt) clock = stop.readyAt;
      clock += opts.pickupServiceSeconds * 1000;
      pickupAt.set(stop.orderId, clock);
    } else {
      if (!pickupAt.has(stop.orderId)) {
        return { feasible: false, endsAt: clock, pickupAt, dropoffAt, violation: "PRECEDENCE" };
      }
      clock += opts.dropoffServiceSeconds * 1000;
      dropoffAt.set(stop.orderId, clock);
    }
  }

  for (const [orderId, dropped] of dropoffAt) {
    const picked = pickupAt.get(orderId)!;
    if ((dropped - picked) / 1000 > opts.maxRideSeconds) {
      return { feasible: false, endsAt: clock, pickupAt, dropoffAt, violation: "RIDE_TIME" };
    }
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

  const pickupStop: Stop = {
    orderId: order.orderId,
    kind: "PICKUP",
    location: order.pickup,
    readyAt: order.readyAt,
  };
  const dropoffStop: Stop = {
    orderId: order.orderId,
    kind: "DROPOFF",
    location: order.dropoff,
  };

  const L = route.stops.length;
  let best: InsertionResult | null = null;
  let lastViolation: InsertionFailure["reason"] = "NO_FEASIBLE_POSITION";

  for (let i = 0; i <= L; i++) {
    for (let j = i; j <= L; j++) {
      // Pickup goes before original stop i; drop-off before original stop j,
      // which places it after the pickup by construction.
      const sequence: Stop[] = [
        ...route.stops.slice(0, i),
        pickupStop,
        ...route.stops.slice(i, j),
        dropoffStop,
        ...route.stops.slice(j),
      ];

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
  }

  return best ?? { feasible: false, reason: lastViolation };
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
