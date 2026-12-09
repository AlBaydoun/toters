import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../lib/prisma.js";
import { zoneForPoint, merchantsNear } from "../lib/geo.js";
import { hourlySeries, zoneCentroids, refreshZoneForecast, predictPrep, recordPrep } from "../lib/intelligence.js";

/**
 * Integration tests for the raw SQL.
 *
 * These cover what the type checker cannot: PostGIS calls, generate_series gap
 * filling, composed Prisma.sql fragments. Writing them against a real database
 * found a bug the unit tests could not — a demand series padded with pre-launch
 * zeros — so they run in CI against a PostGIS service, not only on a laptop.
 *
 * Self-contained: each run creates its own city, zone and merchant under a
 * unique suffix and removes them afterwards, so it never depends on seed data.
 */

const enabled = Boolean(process.env.DATABASE_URL);
const suffix = `it-${Date.now().toString(36)}`;
let cityId = "";
let zoneId = "";
let merchantId = "";
let userId = "";
let addressId = "";

before(async () => {
  if (!enabled) return;
  const city = await prisma.city.create({
    data: { country: "DE", name: "Leipzig", slug: `leipzig-${suffix}`, isLive: true },
  });
  cityId = city.id;
  const zone = await prisma.deliveryZone.create({
    data: {
      cityId,
      name: `Zentrum ${suffix}`,
      boundaryWkt: "POLYGON((12.3400 51.3200, 12.4300 51.3200, 12.4300 51.3700, 12.3400 51.3700, 12.3400 51.3200))",
    },
  });
  zoneId = zone.id;
  const merchant = await prisma.merchant.create({
    data: {
      slug: `kueche-${suffix}`, name: `Testküche ${suffix}`, type: "RESTAURANT", status: "ACTIVE",
      cityId, zoneId, street: "Karl-Liebknecht-Straße", houseNumber: "42", postalCode: "04275",
      addressCity: "Leipzig", latitude: 51.3305, longitude: 12.3747,
      legalName: "Test GmbH", legalAddress: "Leipzig", registrationNo: "HRB 1", vatId: "DE000000000",
      contactEmail: `kontakt-${suffix}@example.invalid`, contactPhone: "+49341000000",
    },
  });
  merchantId = merchant.id;
  const user = await prisma.user.create({ data: { email: `it-${suffix}@example.invalid` } });
  userId = user.id;
  const address = await prisma.address.create({
    data: {
      userId, street: "Teststraße", houseNumber: "1", postalCode: "04109",
      city: "Leipzig", latitude: 51.34, longitude: 12.375,
    },
  });
  addressId = address.id;
});

after(async () => {
  if (!enabled) return;
  await prisma.order.deleteMany({ where: { userId } });
  await prisma.address.deleteMany({ where: { id: addressId } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.demandForecast.deleteMany({ where: { zoneId } });
  await prisma.prepStat.deleteMany({ where: { scopeId: { in: [merchantId, "RESTAURANT"] } } });
  await prisma.merchant.deleteMany({ where: { id: merchantId } });
  await prisma.deliveryZone.deleteMany({ where: { id: zoneId } });
  await prisma.city.deleteMany({ where: { id: cityId } });
  await prisma.$disconnect();
});

test("ST_Contains places a point in the right zone", { skip: !enabled }, async () => {
  const inside = await zoneForPoint(51.34, 12.375);
  assert.ok(inside, "Leipzig centre should be inside the zone");
  // Berlin is well outside the Leipzig polygon.
  const zones = await prisma.deliveryZone.findMany({ where: { cityId } });
  const outside = await zoneForPoint(52.52, 13.405);
  assert.ok(!outside || !zones.some((z) => z.id === outside.id));
});

test("ST_DistanceSphere finds nearby active merchants with a real distance", { skip: !enabled }, async () => {
  // The search covers every shop in the database, and the other suites leave
  // theirs in central Leipzig. A spot of its own, somewhere in rural Saxony,
  // keeps this from depending on how many of those have piled up.
  const latitude = 50.9 + Math.random() * 0.2;
  const longitude = 13.0 + Math.random() * 0.3;
  const lone = await prisma.merchant.create({
    data: {
      slug: `einsam-${suffix}`, name: `Dorfladen ${suffix}`, type: "GROCERY", status: "ACTIVE",
      cityId, street: "Dorfstraße", houseNumber: "1", postalCode: "01000",
      addressCity: "Sachsen", latitude, longitude,
      legalName: "Test GmbH", legalAddress: "Sachsen", registrationNo: "HRB 2", vatId: "DE000000000",
      contactEmail: `dorf-${suffix}@example.invalid`, contactPhone: "+49341000000",
    },
  });
  try {
    // One kilometre due north: a degree of latitude is about 111.2 km.
    const near = await merchantsNear(latitude + 1 / 111.2, longitude, 6);
    const ours = near.find((m) => m.id === lone.id);
    assert.ok(ours, "the merchant 1 km away should be found");
    assert.ok(Math.abs(Number(ours.distance_km) - 1) < 0.02, `distance ${ours.distance_km}`);
    assert.equal((await merchantsNear(latitude + 7 / 111.2, longitude, 6)).some((m) => m.id === lone.id), false, "7 km is outside 6 km");
  } finally {
    await prisma.merchant.delete({ where: { id: lone.id } });
  }
});

test("zone centroids compose the optional city filter correctly", { skip: !enabled }, async () => {
  const filtered = await zoneCentroids(cityId);
  assert.equal(filtered.length, 1);
  assert.ok(Math.abs(Number(filtered[0]!.latitude) - 51.345) < 1e-3);
  assert.ok(Math.abs(Number(filtered[0]!.longitude) - 12.385) < 1e-3);
  assert.equal((await zoneCentroids("no-such-city")).length, 0);
});

test("a zone with no orders has no history and falls back honestly", { skip: !enabled }, async () => {
  assert.deepEqual(await hourlySeries(zoneId, 6), []);
  const forecast = await refreshZoneForecast(zoneId, 12);
  assert.equal(forecast.method, "MEAN");
  assert.equal(forecast.points.length, 12);
  assert.equal(await prisma.demandForecast.count({ where: { zoneId } }), 12);
});

test("the demand series starts at the first real order, gap-filled, counted once", { skip: !enabled }, async () => {
  const hour = 3_600_000;
  const now = Date.now();
  const offsets = [72, 71, 48, 30, 5, 1];
  for (const [i, h] of offsets.entries()) {
    await prisma.order.create({
      data: {
        reference: `LF-${suffix}-${i}`, userId, addressId, merchantId, status: "DELIVERED",
        itemsSubtotal: 1500, deliveryFee: 349, serviceFee: 120, grandTotal: 1969,
        vatBreakdown: {}, placedAt: new Date(now - h * hour - 10 * 60_000),
      },
    });
  }

  const series = await hourlySeries(zoneId, 6);
  // From the first order's hour to now — not six weeks of pre-launch zeros.
  assert.ok(series.length >= 72 && series.length <= 74, `length ${series.length}`);
  assert.equal(series.reduce((a, b) => a + b, 0), offsets.length);
  assert.ok(series.some((v) => v === 0), "quiet hours must be present as zeros");
});

test("prep statistics accumulate atomically and feed the estimate", { skip: !enabled }, async () => {
  const before = await predictPrep(merchantId, "RESTAURANT");
  assert.equal(before.dominantLevel, "PRIOR");

  const acceptedAt = new Date("2026-12-01T11:30:00Z"); // Tuesday lunch, Berlin
  await Promise.all(Array.from({ length: 12 }, () => recordPrep(merchantId, "RESTAURANT", acceptedAt, 600)));

  const cell = await prisma.prepStat.findUnique({
    where: { scopeType_scopeId_bucket: { scopeType: "MERCHANT", scopeId: merchantId, bucket: "WEEKDAY_LUNCH" } },
  });
  // Twelve concurrent writes, twelve observations: no lost updates.
  assert.equal(cell?.n, 12);

  const after = await predictPrep(merchantId, "RESTAURANT", acceptedAt);
  assert.ok(after.medianSeconds < before.medianSeconds, `${after.medianSeconds} vs ${before.medianSeconds}`);
});
