import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import {
  etaHealth, refreshZoneForecast, zoneCentroids,
} from "../lib/intelligence.js";
import {
  recommendPositions, estimatedTravelSeconds, demandForecast,
  type Hotspot,
} from "@liefero/shared";

/**
 * The intelligence layer's operational surface.
 *
 * The scorecard comes first for a reason: a model nobody measures is a model
 * nobody can trust, and the number a customer actually feels is coverage —
 * whether the time we showed them was true.
 */
export default async function intelligenceRoutes(app: FastifyInstance) {
  const admin = { preHandler: app.requireActor("ADMIN") };

  app.get("/ops/models/eta", admin, async () => {
    const health = await etaHealth();
    return {
      ...health,
      target: "Coverage near 0.80 means about four in five deliveries arrive by the time shown.",
      verdict:
        health.calibrated == null
          ? "Not enough deliveries yet to judge calibration."
          : health.calibrated
            ? "Calibrated."
            : health.coverage! < 0.75
              ? "Over-promising: customers are being shown times that are too short."
              : "Over-cautious: times shown are longer than needed, which costs conversions.",
    };
  });

  app.get("/ops/models/prep/:merchantId", admin, async (request) => {
    const { merchantId } = z.object({ merchantId: z.string() }).parse(request.params);
    const stats = await prisma.prepStat.findMany({
      where: { scopeType: "MERCHANT", scopeId: merchantId },
      orderBy: { bucket: "asc" },
    });
    return stats.map((s) => ({
      bucket: s.bucket,
      observations: s.n,
      geometricMeanSeconds: s.n > 0 ? Math.round(Math.exp(s.sumLog / s.n)) : null,
    }));
  });

  /**
   * Refresh the forecast for a zone. Run nightly by the worker; exposed so a new
   * zone can be forecast immediately rather than waiting a day.
   */
  app.post("/ops/forecast/:zoneId/refresh", admin, async (request) => {
    const { zoneId } = z.object({ zoneId: z.string() }).parse(request.params);
    const econ = z
      .object({
        dropsPerCourierHour: z.number().positive().optional(),
        loadedCourierHourCents: z.number().int().positive().optional(),
        lostOrderCents: z.number().int().positive().optional(),
      })
      .parse(request.body ?? {});

    const economics = { ...demandForecast.DEFAULT_ECONOMICS, ...econ };
    const result = await refreshZoneForecast(zoneId, 36, economics);

    return {
      ...result,
      economics,
      // The service level is derived, not chosen — surfaced so the business can
      // see what its own unit economics are telling it to do.
      explanation:
        `Staffing to the ${Math.round(demandForecast.criticalRatio(economics) * 100)}th percentile of demand: ` +
        "the point where an idle courier-hour and an unserved order-hour cost the same.",
    };
  });

  app.get("/ops/forecast/:zoneId", admin, async (request) => {
    const { zoneId } = z.object({ zoneId: z.string() }).parse(request.params);
    const from = new Date();
    from.setMinutes(0, 0, 0);

    return prisma.demandForecast.findMany({
      where: { zoneId, hourStart: { gte: from } },
      orderBy: { hourStart: "asc" },
      take: 36,
    });
  });

  /**
   * Staffing plan across every zone in a city for the coming hours, against the
   * couriers actually on shift — the gap is what ops needs to act on.
   */
  app.get("/ops/staffing/:cityId", admin, async (request) => {
    const { cityId } = z.object({ cityId: z.string() }).parse(request.params);
    const from = new Date();
    from.setMinutes(0, 0, 0);
    const to = new Date(from.getTime() + 12 * 3_600_000);

    const [zones, onShift] = await Promise.all([
      prisma.deliveryZone.findMany({ where: { cityId, isActive: true }, select: { id: true, name: true } }),
      prisma.courierShift.count({ where: { endedAt: null, courier: { cityId, status: "ACTIVE" } } }),
    ]);

    const forecasts = await prisma.demandForecast.findMany({
      where: { zoneId: { in: zones.map((z) => z.id) }, hourStart: { gte: from, lt: to } },
      orderBy: { hourStart: "asc" },
    });

    const byHour = new Map<string, { orders: number; couriers: number }>();
    for (const f of forecasts) {
      const key = f.hourStart.toISOString();
      const entry = byHour.get(key) ?? { orders: 0, couriers: 0 };
      entry.orders += f.mean;
      entry.couriers += f.recommendedCouriers;
      byHour.set(key, entry);
    }

    return {
      cityId,
      couriersOnShiftNow: onShift,
      hours: [...byHour.entries()].map(([hourStart, v]) => ({
        hourStart,
        forecastOrders: Math.round(v.orders * 10) / 10,
        recommendedCouriers: v.couriers,
        gapVsNow: v.couriers - onShift,
      })),
    };
  });

  /**
   * Where an idle courier might wait. Advice, not an instruction, with its
   * reason attached — and ignoring it carries no penalty.
   */
  app.get("/couriers/me/positioning", { preHandler: app.requireActor("COURIER") }, async (request) => {
    const courier = await prisma.courier.findUniqueOrThrow({ where: { id: request.courierId! } });
    const fix = await prisma.courierLocation.findFirst({
      where: { courierId: courier.id },
      orderBy: { recordedAt: "desc" },
    });
    if (!fix) return { advice: null, reason: "NO_RECENT_LOCATION" };

    const now = new Date();
    now.setMinutes(0, 0, 0);

    const centroids = await zoneCentroids(courier.cityId);
    const forecasts = await prisma.demandForecast.findMany({
      where: { zoneId: { in: centroids.map((c) => c.id) }, hourStart: now },
    });
    const forecastByZone = new Map(forecasts.map((f) => [f.zoneId, f.mean]));

    // Couriers already committed to each zone: those with an active delivery
    // whose merchant sits in it.
    const committed = await prisma.order.groupBy({
      by: ["merchantId"],
      where: { courierId: { not: null }, status: { in: ["AWAITING_COURIER", "OUT_FOR_DELIVERY"] } },
      _count: true,
    });
    const merchantZones = await prisma.merchant.findMany({
      where: { id: { in: committed.map((c) => c.merchantId!).filter(Boolean) } },
      select: { id: true, zoneId: true },
    });
    const committedByZone = new Map<string, number>();
    for (const c of committed) {
      const zone = merchantZones.find((m) => m.id === c.merchantId)?.zoneId;
      if (zone) committedByZone.set(zone, (committedByZone.get(zone) ?? 0) + c._count);
    }

    const hotspots: Hotspot[] = centroids.map((c) => ({
      zoneId: c.id,
      centroid: { latitude: Number(c.latitude), longitude: Number(c.longitude) },
      forecastOrders: forecastByZone.get(c.id) ?? 0,
      committedCouriers: committedByZone.get(c.id) ?? 0,
    }));

    const [advice] = recommendPositions(
      [{ courierId: courier.id, position: { latitude: fix.latitude, longitude: fix.longitude } }],
      hotspots,
      {
        dropsPerCourierHour: demandForecast.DEFAULT_ECONOMICS.dropsPerCourierHour,
        travelSeconds: estimatedTravelSeconds(16),
        maxRepositionSeconds: 12 * 60,
        minimumBenefit: 0.3,
      },
    );

    const zone = centroids.find((c) => c.id === advice?.zoneId);
    return {
      advice: advice?.zoneId
        ? { zoneId: advice.zoneId, zoneName: zone?.name ?? null, travelMinutes: Math.round(advice.travelSeconds / 60) }
        : null,
      reason: advice?.reason ?? "STAY_PUT_NO_NEARBY_SHORTFALL",
      note: "Nur eine Empfehlung. Wenn du ihr nicht folgst, hat das keine Nachteile für dich.",
    };
  });
}
