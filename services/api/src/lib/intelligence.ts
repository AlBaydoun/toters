import { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";
import { observe } from "./observability.js";
import {
  etaModel, prepModel, demandForecast,
  haversineKm,
  type Point,
} from "@liefero/shared";

/**
 * The intelligence layer's persistence and orchestration.
 *
 * The models themselves are pure functions in @liefero/shared. This file only
 * loads their state, feeds them, and writes the results back — and is careful
 * about two things the pure code cannot be: concurrent writers, and making sure
 * a model is trained on exactly the features it predicted from.
 */

const ETA_MODEL = "eta.v1";

// ---------------------------------------------------------------------------
// ETA
// ---------------------------------------------------------------------------

let etaCache: { state: etaModel.EtaModelState; version: number; loadedAt: number } | null = null;
const ETA_CACHE_MS = 30_000;

async function loadEta(): Promise<{ state: etaModel.EtaModelState; version: number }> {
  if (etaCache && Date.now() - etaCache.loadedAt < ETA_CACHE_MS) return etaCache;

  const row = await prisma.modelState.findUnique({ where: { name: ETA_MODEL } });
  const loaded = row
    ? { state: row.state as unknown as etaModel.EtaModelState, version: row.version }
    : { state: etaModel.initialState(), version: 0 };

  etaCache = { ...loaded, loadedAt: Date.now() };
  return loaded;
}

export async function predictEta(features: etaModel.EtaFeatures) {
  const { state } = await loadEta();
  return etaModel.predict(state, features);
}

/**
 * Apply one observation with optimistic concurrency.
 *
 * Read state and version, compute the update, write only if the version is
 * still the one read. On conflict another writer got there first: reload and
 * reapply rather than overwrite their update.
 */
export async function trainEta(
  features: etaModel.EtaFeatures,
  actualMinutes: number,
  promisedMinutes: number | null,
): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await prisma.modelState.findUnique({ where: { name: ETA_MODEL } });
    const current = row ? (row.state as unknown as etaModel.EtaModelState) : etaModel.initialState();
    const version = row?.version ?? 0;
    const next = etaModel.update(current, features, actualMinutes, promisedMinutes ?? undefined);

    if (!row) {
      try {
        await prisma.modelState.create({
          data: { name: ETA_MODEL, version: 1, state: next as never },
        });
        etaCache = null;
        return;
      } catch {
        continue; // Someone else created it first; retry as an update.
      }
    }

    const written = await prisma.modelState.updateMany({
      where: { name: ETA_MODEL, version },
      data: { version: version + 1, state: next as never },
    });
    if (written.count === 1) {
      etaCache = null;
      const health = etaModel.health(next);
      observe("eta.mae_minutes", health.mae);
      if (health.coverage != null) observe("eta.coverage", health.coverage);
      return;
    }
  }
  throw new Error("ETA model update lost five optimistic-concurrency races in a row");
}

export async function etaHealth() {
  const { state } = await loadEta();
  return etaModel.health(state);
}

/** Open orders per on-shift courier in a city. Shared by pricing and ETA. */
export async function demandRatio(cityId: string): Promise<number> {
  const [openOrders, onShift] = await Promise.all([
    prisma.order.count({
      where: {
        status: { in: ["AWAITING_MERCHANT", "PREPARING", "AWAITING_COURIER"] },
        merchant: { cityId },
      },
    }),
    prisma.courierShift.count({
      where: { endedAt: null, courier: { cityId, status: "ACTIVE" } },
    }),
  ]);
  // No supply data means "unknown", not "infinite demand": report balanced.
  if (onShift === 0) return 1;
  return Math.max(0.25, openOrders / (onShift * 2.5));
}

/**
 * Build the features for a promise at checkout.
 *
 * pickupKm is zero because no courier exists yet. That is not a gap to paper
 * over: training reads back these same stored features, so the model learns to
 * absorb average pickup distance into its other weights for placement-time
 * predictions, which is exactly the right thing for it to learn.
 */
export async function placementEtaFeatures(input: {
  merchantId: string;
  merchantVertical: string;
  merchant: Point;
  destination: Point;
  cityId: string;
  at?: Date;
}): Promise<etaModel.EtaFeatures> {
  const at = input.at ?? new Date();
  const [prepEstimate, ratio] = await Promise.all([
    predictPrep(input.merchantId, input.merchantVertical, at),
    demandRatio(input.cityId),
  ]);
  const calendar = etaModel.calendarFeatures(at);

  return {
    prepRemainingMin: prepEstimate.medianSeconds / 60,
    travelKm: haversineKm(input.merchant, input.destination),
    pickupKm: 0,
    peak: calendar.peak,
    weekend: calendar.weekend,
    demandRatio: Math.min(3, ratio),
  };
}

// ---------------------------------------------------------------------------
// Prep
// ---------------------------------------------------------------------------

function toStats(row: { n: number; sumLog: number; sumSqLog: number } | null): prepModel.LogStats {
  return row ? { n: row.n, sumLog: row.sumLog, sumSqLog: row.sumSqLog } : prepModel.EMPTY_STATS;
}

export async function predictPrep(merchantId: string, vertical: string, at: Date = new Date()) {
  const bucket = prepModel.bucketFor(at);
  const [verticalRow, merchantRow, cellRow] = await Promise.all([
    prisma.prepStat.findUnique({
      where: { scopeType_scopeId_bucket: { scopeType: "VERTICAL", scopeId: vertical, bucket: "ALL" } },
    }),
    prisma.prepStat.findUnique({
      where: { scopeType_scopeId_bucket: { scopeType: "MERCHANT", scopeId: merchantId, bucket: "ALL" } },
    }),
    prisma.prepStat.findUnique({
      where: { scopeType_scopeId_bucket: { scopeType: "MERCHANT", scopeId: merchantId, bucket } },
    }),
  ]);

  return prepModel.estimatePrep({
    vertical,
    verticalStats: toStats(verticalRow),
    merchantStats: toStats(merchantRow),
    cellStats: toStats(cellRow),
  });
}

/**
 * Record an actual prep time at all three levels of the hierarchy.
 *
 * Atomic increments rather than read-modify-write, so concurrent deliveries from
 * the same merchant cannot lose an observation.
 */
export async function recordPrep(
  merchantId: string,
  vertical: string,
  acceptedAt: Date,
  seconds: number,
): Promise<void> {
  // Outside a plausible range this is a data error (a merchant who forgot to
  // press "ready"), and learning from it would teach the model the error.
  if (seconds < 30 || seconds > 2 * 3600) return;

  const value = Math.log(Math.max(30, seconds));
  const bucket = prepModel.bucketFor(acceptedAt);
  const scopes: { scopeType: string; scopeId: string; bucket: string }[] = [
    { scopeType: "VERTICAL", scopeId: vertical, bucket: "ALL" },
    { scopeType: "MERCHANT", scopeId: merchantId, bucket: "ALL" },
    { scopeType: "MERCHANT", scopeId: merchantId, bucket },
  ];

  await Promise.all(
    scopes.map((scope) =>
      prisma.prepStat.upsert({
        where: { scopeType_scopeId_bucket: scope },
        create: { ...scope, n: 1, sumLog: value, sumSqLog: value * value },
        update: {
          n: { increment: 1 },
          sumLog: { increment: value },
          sumSqLog: { increment: value * value },
        },
      }),
    ),
  );

  observe("prep.actual_seconds", seconds, { vertical });
}

// ---------------------------------------------------------------------------
// Demand forecast
// ---------------------------------------------------------------------------

/**
 * Hourly order counts for a zone, with the empty hours filled in.
 *
 * The zeros matter. Holt-Winters reads position in the series as time; a series
 * that silently skips the quiet 4am hours would shift every seasonal phase and
 * forecast Tuesday dinner using Monday's.
 *
 * But only zeros AFTER the zone has real history. Hours before its first order
 * are not "zero demand", they are "no data". Filling them with zeros made a zone
 * launched yesterday look like six weeks of history: it was labelled as a fitted
 * model when it should have used the honest cold-start fallback, and the fake
 * zeros dragged its level down so it would under-forecast for weeks after launch.
 * Found by running this against a real database, not by the type checker.
 */
export async function hourlySeries(zoneId: string, weeks: number, until = new Date()): Promise<number[]> {
  const end = new Date(until);
  end.setMinutes(0, 0, 0);
  const windowStart = new Date(end.getTime() - weeks * demandForecast.HOURS_PER_WEEK * 3_600_000);

  const first = await prisma.order.findFirst({
    where: { merchant: { zoneId }, placedAt: { not: null } },
    orderBy: { placedAt: "asc" },
    select: { placedAt: true },
  });
  if (!first?.placedAt) return [];

  const firstHour = new Date(first.placedAt);
  firstHour.setMinutes(0, 0, 0);
  const start = firstHour > windowStart ? firstHour : windowStart;
  if (start >= end) return [];

  const rows = await prisma.$queryRaw<{ hour: Date; orders: bigint }[]>`
    SELECT h.hour, COUNT(o.id) AS orders
    FROM generate_series(${start}::timestamptz, ${end}::timestamptz - interval '1 hour', interval '1 hour') AS h(hour)
    LEFT JOIN "Merchant" m ON m."zoneId" = ${zoneId}
    LEFT JOIN "Order" o
      ON o."merchantId" = m.id
     AND o."placedAt" >= h.hour
     AND o."placedAt" <  h.hour + interval '1 hour'
    GROUP BY h.hour
    ORDER BY h.hour
  `;

  return rows.map((r) => Number(r.orders));
}

export async function refreshZoneForecast(
  zoneId: string,
  horizonHours = 36,
  economics: demandForecast.StaffingEconomics = demandForecast.DEFAULT_ECONOMICS,
) {
  const now = new Date();
  now.setMinutes(0, 0, 0);

  const series = await hourlySeries(zoneId, 6, now);
  const state = demandForecast.fitBest(series);
  const points = demandForecast.forecast(state, horizonHours);
  const staffing = demandForecast.recommendStaffing(points, economics);

  await prisma.$transaction(
    points.map((p, i) => {
      const hourStart = new Date(now.getTime() + (p.horizon - 1) * 3_600_000);
      return prisma.demandForecast.upsert({
        where: { zoneId_hourStart: { zoneId, hourStart } },
        create: {
          zoneId, hourStart,
          mean: p.mean, lower80: p.lower80, upper80: p.upper80,
          recommendedCouriers: staffing[i]!.couriers,
          method: state.method,
        },
        update: {
          mean: p.mean, lower80: p.lower80, upper80: p.upper80,
          recommendedCouriers: staffing[i]!.couriers,
          method: state.method,
          generatedAt: new Date(),
        },
      });
    }),
  );

  return {
    zoneId,
    method: state.method,
    params: state.params,
    historyHours: series.length,
    serviceLevel: staffing[0]?.serviceLevel ?? null,
    points: points.map((p, i) => ({
      hourStart: new Date(now.getTime() + (p.horizon - 1) * 3_600_000),
      forecastOrders: Math.round(p.mean * 10) / 10,
      lower80: Math.round(p.lower80 * 10) / 10,
      upper80: Math.round(p.upper80 * 10) / 10,
      couriers: staffing[i]!.couriers,
    })),
  };
}

/**
 * Zone centroids from PostGIS, for positioning advice.
 *
 * The optional filter is composed with Prisma.sql / Prisma.empty. Nesting a
 * second `prisma.$queryRaw` call here instead would not build a fragment — it
 * would execute a separate query and interpolate the pending promise as a bind
 * parameter, which type-checks and then fails at runtime.
 */
export async function zoneCentroids(cityId?: string) {
  const cityFilter = cityId ? Prisma.sql`AND z."cityId" = ${cityId}` : Prisma.empty;
  return prisma.$queryRaw<{ id: string; name: string; latitude: number; longitude: number }[]>`
    SELECT z.id, z.name,
           ST_Y(ST_Centroid(ST_GeomFromText(z."boundaryWkt", 4326))) AS latitude,
           ST_X(ST_Centroid(ST_GeomFromText(z."boundaryWkt", 4326))) AS longitude
    FROM "DeliveryZone" z
    WHERE z."isActive" = true
    ${cityFilter}
  `;
}
