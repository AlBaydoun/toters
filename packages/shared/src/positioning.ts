/**
 * Where idle couriers should wait.
 *
 * Reactive dispatch sends the nearest courier after an order lands; predictive
 * positioning makes the nearest courier closer before it does. Every minute a
 * courier spends riding to a pickup is a minute added to someone's ETA.
 *
 * Greedy and sequential on purpose: placing couriers one at a time and counting
 * each placement against that zone's need stops the obvious failure where every
 * idle courier is sent to the single busiest zone.
 *
 * These are recommendations to employees during paid time, and they carry their
 * reason. Couriers are not penalised for ignoring one.
 */

import type { Point } from "./insertion.js";

export interface Hotspot {
  zoneId: string;
  centroid: Point;
  /** Forecast orders in the next hour. */
  forecastOrders: number;
  /** Couriers already working in or heading to this zone. */
  committedCouriers: number;
}

export interface IdleCourier {
  courierId: string;
  position: Point;
}

export interface PositioningOptions {
  dropsPerCourierHour: number;
  travelSeconds: (from: Point, to: Point) => number;
  /** Do not send anyone further than this to wait. */
  maxRepositionSeconds: number;
  /** Below this marginal benefit, staying put is the better advice. */
  minimumBenefit: number;
}

export interface PositioningAdvice {
  courierId: string;
  zoneId: string | null;
  travelSeconds: number;
  reason: string;
}

export function recommendPositions(
  couriers: IdleCourier[],
  hotspots: Hotspot[],
  opts: PositioningOptions,
): PositioningAdvice[] {
  const committed = new Map(hotspots.map((h) => [h.zoneId, h.committedCouriers]));
  const advice: PositioningAdvice[] = [];

  for (const courier of couriers) {
    let best: { hotspot: Hotspot; score: number; travel: number } | null = null;

    for (const hotspot of hotspots) {
      const travel = opts.travelSeconds(courier.position, hotspot.centroid);
      if (travel > opts.maxRepositionSeconds) continue;

      // Unmet demand in courier units after the couriers already placed there.
      const need = hotspot.forecastOrders / opts.dropsPerCourierHour;
      const gap = need - (committed.get(hotspot.zoneId) ?? 0);
      if (gap <= 0) continue;

      // Benefit of one more courier there, discounted by the ride to get there.
      const score = gap - travel / 1800;
      if (!best || score > best.score) best = { hotspot, score, travel };
    }

    if (!best || best.score < opts.minimumBenefit) {
      advice.push({
        courierId: courier.courierId,
        zoneId: null,
        travelSeconds: 0,
        reason: "STAY_PUT_NO_NEARBY_SHORTFALL",
      });
      continue;
    }

    committed.set(best.hotspot.zoneId, (committed.get(best.hotspot.zoneId) ?? 0) + 1);
    advice.push({
      courierId: courier.courierId,
      zoneId: best.hotspot.zoneId,
      travelSeconds: Math.round(best.travel),
      reason: "FORECAST_SHORTFALL",
    });
  }

  return advice;
}
