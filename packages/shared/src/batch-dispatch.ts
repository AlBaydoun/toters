import { solveAssignment, INFEASIBLE } from "./assignment.js";
import {
  cheapestInsertion,
  type CourierRoute, type NewOrder, type InsertionOptions, type Stop,
} from "./insertion.js";

/**
 * Batch dispatch: insertion cost for every (order, courier) pair, solved jointly.
 *
 * This runs as a rolling horizon. Each round assigns at most one new order per
 * courier, and the courier's route — now including that order — is the starting
 * point for the next round. That keeps each solve an exact assignment problem
 * while still letting runs grow to several orders over successive rounds.
 *
 * Fairness and transparency carry over from the earlier scorer: an earnings
 * deficit lowers a courier's cost slightly (it keeps the wage top-up bill down
 * and spreads slow jobs), and every assignment records the reasons that produced
 * it, because the Platform Work Directive gives couriers a right to an
 * explanation of automated decisions about their work.
 */

export interface DispatchCourier {
  courierId: string;
  route: CourierRoute;
  /** Cents below the shift's expected earnings. */
  earningsDeficit: number;
  ageCheckCertified: boolean;
}

export interface DispatchOrder extends NewOrder {
  requiresAgeCheck: boolean;
}

export interface DispatchOptions extends InsertionOptions {
  /** Seconds of cost removed per euro of earnings deficit. */
  fairnessSecondsPerEuro: number;
  /**
   * Costs above this are not worth taking: better to leave the order in the queue
   * for a courier who frees up nearby than to send someone across town.
   */
  maxAcceptableCostSeconds: number;
}

export interface DispatchAssignment {
  orderId: string;
  courierId: string;
  cost: number;
  sequence: Stop[];
  pickupAt: number;
  dropoffAt: number;
  batched: boolean;
  reasonCodes: string[];
}

export interface DispatchPlan {
  assignments: DispatchAssignment[];
  /** Orders left for the next round, with why — so ops can see a shortage forming. */
  unassigned: { orderId: string; reason: string }[];
}

export function planDispatch(
  orders: DispatchOrder[],
  couriers: DispatchCourier[],
  opts: DispatchOptions,
): DispatchPlan {
  if (orders.length === 0) return { assignments: [], unassigned: [] };
  if (couriers.length === 0) {
    return {
      assignments: [],
      unassigned: orders.map((o) => ({ orderId: o.orderId, reason: "NO_COURIERS_ON_SHIFT" })),
    };
  }

  // Keep each insertion so the winning pairs can be read back without
  // recomputing them.
  const insertions: (ReturnType<typeof cheapestInsertion> | null)[][] = [];
  const cost: number[][] = [];

  for (const order of orders) {
    const row: number[] = [];
    const insertRow: (ReturnType<typeof cheapestInsertion> | null)[] = [];

    for (const courier of couriers) {
      // Legal constraint first: an uncertified courier cannot complete an
      // age-restricted handover, so the pair is not merely expensive, it is
      // impossible.
      if (order.requiresAgeCheck && !courier.ageCheckCertified) {
        row.push(INFEASIBLE);
        insertRow.push(null);
        continue;
      }

      const result = cheapestInsertion(courier.route, order, opts);
      insertRow.push(result);

      if (!result.feasible || result.cost > opts.maxAcceptableCostSeconds) {
        row.push(INFEASIBLE);
        continue;
      }

      const fairness = (courier.earningsDeficit / 100) * opts.fairnessSecondsPerEuro;
      // Fairness can tilt a close call, never make a bad route look good.
      row.push(Math.max(0, result.cost - Math.min(fairness, result.cost * 0.25)));
    }

    cost.push(row);
    insertions.push(insertRow);
  }

  const solution = solveAssignment(cost);
  const assignments: DispatchAssignment[] = [];
  const unassigned: DispatchPlan["unassigned"] = [];

  orders.forEach((order, i) => {
    const j = solution.rowToCol[i]!;
    if (j < 0) {
      const reasons = insertions[i]!
        .filter((r): r is Exclude<typeof r, null> => r != null && !r.feasible)
        .map((r) => (r as { reason: string }).reason);
      unassigned.push({
        orderId: order.orderId,
        reason: reasons.length > 0 ? mostCommon(reasons) : "NO_COURIER_IN_RANGE",
      });
      return;
    }

    const insertion = insertions[i]![j]!;
    if (!insertion || !insertion.feasible) {
      unassigned.push({ orderId: order.orderId, reason: "NO_FEASIBLE_ROUTE" });
      return;
    }

    const courier = couriers[j]!;
    const reasonCodes: string[] = [];
    if (insertion.batched) reasonCodes.push("BATCHED_ON_ROUTE");
    if (courier.route.orders.length === 0) reasonCodes.push("IDLE");
    if (insertion.addedRouteSeconds < 600) reasonCodes.push("SHORT_DETOUR");
    if (courier.earningsDeficit > 500) reasonCodes.push("EARNINGS_BALANCE");
    reasonCodes.push("JOINT_OPTIMUM");

    assignments.push({
      orderId: order.orderId,
      courierId: courier.courierId,
      cost: cost[i]![j]!,
      sequence: insertion.sequence,
      pickupAt: insertion.pickupAt,
      dropoffAt: insertion.dropoffAt,
      batched: insertion.batched,
      reasonCodes,
    });
  });

  return { assignments, unassigned };
}

function mostCommon(values: string[]): string {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
}
