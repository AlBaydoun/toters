import { prisma } from "../lib/prisma.js";
import type { buildServer } from "../server.js";

/**
 * Self-contained fixtures for integration tests: a live zone, a store with a
 * sellable product, and customers who can check out. Everything is created
 * under a unique suffix so runs never depend on seed data or on each other.
 */

type App = Awaited<ReturnType<typeof buildServer>>;

export async function createStore(suffix: string, price = 1200) {
  const city = await prisma.city.create({
    data: { country: "DE", name: "Leipzig", slug: `leipzig-${suffix}`, isLive: true },
  });
  const zone = await prisma.deliveryZone.create({
    data: {
      cityId: city.id,
      name: `Zentrum ${suffix}`,
      boundaryWkt: "POLYGON((12.3400 51.3200, 12.4300 51.3200, 12.4300 51.3700, 12.3400 51.3700, 12.3400 51.3200))",
    },
  });
  const merchant = await prisma.merchant.create({
    data: {
      slug: `kueche-${suffix}`, name: `Testküche ${suffix}`, type: "RESTAURANT", status: "ACTIVE",
      cityId: city.id, zoneId: zone.id, street: "Karl-Liebknecht-Straße", houseNumber: "42",
      postalCode: "04275", addressCity: "Leipzig", latitude: 51.3305, longitude: 12.3747,
      legalName: "Test GmbH", legalAddress: "Leipzig", registrationNo: "HRB 1", vatId: "DE000000000",
      contactEmail: `kontakt-${suffix}@example.invalid`, contactPhone: "+49341000000",
    },
  });
  const product = await prisma.product.create({
    data: { merchantId: merchant.id, name: "Linsensuppe", price, vatCategory: "FOOD_REDUCED", allergenDataComplete: true },
  });
  return { merchantId: merchant.id, productId: product.id, price, cityId: city.id, zoneId: zone.id };
}

/** Another store in the same zone, `eastKm` east of the first. */
export async function createNeighbour(
  base: { cityId: string; zoneId: string },
  suffix: string,
  eastKm: number,
  type: "RESTAURANT" | "GROCERY" = "GROCERY",
) {
  const tag = `${suffix}-${Math.round(eastKm * 1000)}`;
  // At Leipzig's latitude a degree of longitude is about 69.6 km.
  const merchant = await prisma.merchant.create({
    data: {
      slug: `nachbar-${tag}`, name: `Nachbar ${tag}`, type, status: "ACTIVE",
      cityId: base.cityId, zoneId: base.zoneId, street: "Grimmaische Straße", houseNumber: "1",
      postalCode: "04109", addressCity: "Leipzig", latitude: 51.3305, longitude: 12.3747 + eastKm / 69.6,
      legalName: "Nachbar GmbH", legalAddress: "Leipzig", registrationNo: "HRB 2", vatId: "DE000000001",
      contactEmail: `nachbar-${tag}@example.invalid`, contactPhone: "+49341000001",
    },
  });
  const product = await prisma.product.create({
    data: { merchantId: merchant.id, name: "Hafermilch", price: 249, vatCategory: "FOOD_REDUCED", allergenDataComplete: true },
  });
  const staff = await prisma.merchantStaff.create({
    data: { merchantId: merchant.id, email: `staff-${tag}@example.invalid`, passwordHash: "x", role: "OWNER" },
  });
  return { merchantId: merchant.id, productId: product.id, staffId: staff.id };
}

let seq = 0;

/**
 * A customer with their own address (distinct, so no shared-address risk
 * signal) and a card. Established by default — verified, with an account and a
 * card that are weeks old — because a minutes-old unverified account with a
 * brand-new card is exactly what the risk engine is meant to stop. `fresh`
 * gives that new account, for flows that are only for new customers.
 */
export async function createCustomer(
  app: App,
  suffix: string,
  card = `pm_${suffix}`,
  options: { fresh?: boolean } = {},
) {
  const n = ++seq;
  const established = new Date(Date.now() - 60 * 86_400_000);
  const user = await prisma.user.create({
    data: options.fresh
      ? { email: `c${n}-${suffix}@example.invalid` }
      : { email: `c${n}-${suffix}@example.invalid`, emailVerifiedAt: established, createdAt: established },
  });
  const address = await prisma.address.create({
    data: {
      userId: user.id, street: "Teststraße", houseNumber: String(n), postalCode: "04109",
      city: "Leipzig", latitude: 51.34, longitude: 12.375, isDefault: true,
    },
  });
  await prisma.paymentMethod.create({
    data: {
      userId: user.id, type: "CARD", providerRef: card, isDefault: true,
      ...(options.fresh ? {} : { createdAt: established }),
    },
  });
  const token = app.jwt.sign({ sub: user.id, actor: "CUSTOMER" });

  const call = async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: unknown) => {
    const response = await app.inject({
      method, url, payload: payload as never, headers: { authorization: `Bearer ${token}` },
    });
    const text = response.body;
    return { status: response.statusCode, body: (text ? JSON.parse(text) : {}) as Record<string, any> };
  };

  return { userId: user.id, addressId: address.id, token, call };
}

export async function balances(userId: string) {
  return prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { creditBalance: true, purchasedBalance: true, grantedBalance: true },
  });
}

/**
 * A fully set-up staff account (password and second factor enrolled) and a
 * token for it. Staff tokens are checked against the account on every
 * request, so a hand-made token for a non-existent admin no longer works.
 */
export async function createAdmin(app: App, role: "OWNER" | "OPS" | "SUPPORT" = "OWNER") {
  const admin = await prisma.adminUser.create({
    data: {
      email: `admin-${role.toLowerCase()}-${Date.now().toString(36)}-${++seq}@example.invalid`,
      name: `Test ${role}`,
      role,
      passwordHash: "!",
      totpSecret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
    },
  });
  return { id: admin.id, token: app.jwt.sign({ sub: admin.id, actor: "ADMIN" }) };
}
