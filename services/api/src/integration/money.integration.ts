import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../lib/prisma.js";
import { buildServer } from "../server.js";
import { grantCredit, spendCredit, invariantHolds, InsufficientCreditError } from "../lib/ledger.js";
import { releaseOrderFunds } from "../lib/settlement.js";
import { deliverBatch } from "../lib/outbox.js";
import { awardCashback } from "../modules/cashback.js";
import { createAdmin } from "./fixtures.js";

/**
 * Money regression tests, driven through the real HTTP routes against Postgres.
 *
 * Each test here pins a bug that shipped:
 *  - cashback and refunds raised the balance total but not its buckets, while
 *    checkout spent through the buckets, so a credit discount deducted nothing
 *    and could be reused on every order;
 *  - checkout spent credit after the order committed, so a short spend left a
 *    discounted order behind;
 *  - cancelling an unaccepted order credited its full value to the wallet and
 *    left the card hold in place, minting free credit;
 *  - rejection marked a hold FAILED without releasing it;
 *  - any logged-in customer could POST an unbounded refund-as-credit.
 *
 * Self-contained under a unique suffix, so it never depends on seed data.
 */

const enabled = Boolean(process.env.DATABASE_URL);
const suffix = `money-${Date.now().toString(36)}`;

type App = Awaited<ReturnType<typeof buildServer>>;
let app: App;
let merchantId = "";
let productId = "";
let staffId = "";
const PRICE = 1200;

before(async () => {
  if (!enabled) return;
  app = await buildServer();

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
  merchantId = merchant.id;
  const product = await prisma.product.create({
    data: { merchantId, name: "Linsensuppe", price: PRICE, vatCategory: "FOOD_REDUCED", allergenDataComplete: true },
  });
  productId = product.id;
  const staff = await prisma.merchantStaff.create({
    data: { merchantId, email: `chef-${suffix}@example.invalid`, passwordHash: "x", role: "OWNER" },
  });
  staffId = staff.id;
});

after(async () => {
  if (!enabled) return;
  await app.close();
  await prisma.$disconnect();
});

let customerSeq = 0;
async function customer() {
  const user = await prisma.user.create({ data: { email: `c${++customerSeq}-${suffix}@example.invalid` } });
  const address = await prisma.address.create({
    data: {
      userId: user.id, street: "Teststraße", houseNumber: "1", postalCode: "04109",
      city: "Leipzig", latitude: 51.34, longitude: 12.375,
    },
  });
  await prisma.paymentMethod.create({
    data: { userId: user.id, type: "CARD", providerRef: `pm_${suffix}`, isDefault: true },
  });
  const token = app.jwt.sign({ sub: user.id, actor: "CUSTOMER" });
  return { userId: user.id, addressId: address.id, token };
}

async function call(token: string, method: "GET" | "POST", url: string, payload?: unknown) {
  const response = await app.inject({
    method, url, payload: payload as never,
    headers: { authorization: `Bearer ${token}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, unknown> };
}

async function place(c: Awaited<ReturnType<typeof customer>>, useCredit: boolean) {
  const added = await call(c.token, "POST", "/v1/cart/items", { productId, quantity: 2 });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const placed = await call(c.token, "POST", "/v1/checkout", { addressId: c.addressId, useCredit });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  return placed.body.orderId as string;
}

async function balances(userId: string) {
  const u = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { creditBalance: true, purchasedBalance: true, grantedBalance: true },
  });
  assert.ok(invariantHolds(u), `invariant broken: ${JSON.stringify(u)}`);
  return u;
}

/** A delivered order worth €50, to earn real cashback from. */
async function deliveredOrder(userId: string, addressId: string) {
  return prisma.order.create({
    data: {
      reference: `LF-${suffix}-${++customerSeq}`, status: "DELIVERED", userId, merchantId, addressId,
      itemsSubtotal: 5000, grandTotal: 5349, deliveryFee: 349, serviceFee: 0, vatBreakdown: [],
      deliveredAt: new Date(), placedAt: new Date(),
    },
  });
}

test("cashback credit is actually deducted when spent at checkout", { skip: !enabled }, async () => {
  const c = await customer();
  const earned = await deliveredOrder(c.userId, c.addressId);
  const award = await awardCashback(earned.id);
  assert.ok(award && award.amount > 0);

  const before = await balances(c.userId);
  assert.equal(before.grantedBalance, award.amount, "cashback must land in the granted bucket");

  const orderId = await place(c, true);
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
  assert.equal(order.creditApplied, award.amount);

  const afterSpend = await balances(c.userId);
  // The original bug: discounted by 250, deducted 0.
  assert.equal(afterSpend.creditBalance, before.creditBalance - order.creditApplied);
  assert.equal(afterSpend.grantedBalance, 0);
});

test("free-tier cancellation voids the hold and restores only the credit spent", { skip: !enabled }, async () => {
  const c = await customer();
  await prisma.$transaction((tx) => grantCredit(tx, { userId: c.userId, amount: 300, reason: "CASHBACK" }));
  const orderId = await place(c, true);

  const auth = await call(c.token, "POST", "/v1/payments/authorise", { orderId });
  assert.equal(auth.status, 200, JSON.stringify(auth.body));
  assert.equal(auth.body.status, "AUTHORISED");

  const cancelled = await call(c.token, "POST", `/v1/orders/${orderId}/cancel`, {});
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.charged, 0);
  assert.equal(cancelled.body.creditRestored, 300);

  const payment = await prisma.payment.findFirstOrThrow({ where: { orderId } });
  assert.equal(payment.status, "VOIDED", "the card hold must be released, not left to expire");
  assert.equal(payment.capturedAmount, 0);

  // Exactly what was there before — not that plus the order value as credit.
  const after = await balances(c.userId);
  assert.equal(after.creditBalance, 300);
  assert.equal(after.grantedBalance, 300, "restored to the bucket it came from");
});

test("goods-only cancellation captures goods from the card and mints no credit", { skip: !enabled }, async () => {
  const c = await customer();
  await prisma.$transaction((tx) => grantCredit(tx, { userId: c.userId, amount: 400, reason: "TOPUP" }));
  const orderId = await place(c, true);
  await call(c.token, "POST", "/v1/payments/authorise", { orderId });
  // The kitchen has started.
  await prisma.order.update({ where: { id: orderId }, data: { status: "PREPARING", acceptedAt: new Date() } });

  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { payments: true } });
  const goods = order.itemsSubtotal + order.depositTotal;
  const authorised = order.payments[0]!.authorisedAmount;

  const cancelled = await call(c.token, "POST", `/v1/orders/${orderId}/cancel`, {});
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.charged, goods);

  const payment = await prisma.payment.findFirstOrThrow({ where: { orderId } });
  const fromCard = Math.min(goods, authorised);
  assert.equal(payment.status, "CAPTURED");
  assert.equal(payment.capturedAmount, fromCard);

  // Whatever the card could not cover is kept from credit; the rest returns,
  // to the purchased bucket it was spent from.
  const retained = Math.min(goods - fromCard, order.creditApplied);
  const after = await balances(c.userId);
  assert.equal(after.creditBalance, 400 - retained);
  assert.equal(after.purchasedBalance, 400 - retained);
});

test("unwinding twice — eager path then outbox — restores credit once", { skip: !enabled }, async () => {
  const c = await customer();
  await prisma.$transaction((tx) => grantCredit(tx, { userId: c.userId, amount: 500, reason: "TOPUP" }));
  const orderId = await place(c, true);
  await call(c.token, "POST", "/v1/payments/authorise", { orderId });
  await call(c.token, "POST", `/v1/orders/${orderId}/cancel`, {});

  const once = await balances(c.userId);
  await releaseOrderFunds(orderId, 0);
  for (let i = 0; i < 5; i += 1) await deliverBatch(200);
  const twice = await balances(c.userId);

  assert.deepEqual(twice, once);
  assert.equal(twice.creditBalance, 500);
});

test("merchant rejection releases the hold and returns all spent credit", { skip: !enabled }, async () => {
  const c = await customer();
  await prisma.$transaction((tx) => grantCredit(tx, { userId: c.userId, amount: 200, reason: "CASHBACK" }));
  const orderId = await place(c, true);
  await call(c.token, "POST", "/v1/payments/authorise", { orderId });

  const merchantToken = app.jwt.sign({ sub: staffId, actor: "MERCHANT", merchantId });
  const rejected = await call(merchantToken, "POST", `/v1/merchant/orders/${orderId}/reject`, { reason: "TOO_BUSY" });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));

  const payment = await prisma.payment.findFirstOrThrow({ where: { orderId } });
  assert.equal(payment.status, "VOIDED", "not FAILED — a rejection is not a decline");
  assert.equal((await balances(c.userId)).creditBalance, 200);
});

test("refunds are staff-only and bounded by what was paid", { skip: !enabled }, async () => {
  const c = await customer();
  const order = await deliveredOrder(c.userId, c.addressId);
  await prisma.payment.create({
    data: { orderId: order.id, status: "CAPTURED", authorisedAmount: 5349, capturedAmount: 5349, capturedAt: new Date() },
  });

  // The hole: a customer token used to be enough, with no upper bound.
  const minted = await call(c.token, "POST", "/v1/payments/refund", {
    orderId: order.id, amount: 1_000_000, reason: "GOODWILL", asCredit: true,
  });
  assert.equal(minted.status, 403);

  const admin = (await createAdmin(app, "SUPPORT")).token;
  const tooMuch = await call(admin, "POST", "/v1/payments/refund", {
    orderId: order.id, amount: 5350, reason: "REFUND_GROCERY_ISSUE", asCredit: true,
  });
  assert.equal(tooMuch.status, 400);

  const ok = await call(admin, "POST", "/v1/payments/refund", {
    orderId: order.id, amount: 600, reason: "REFUND_GROCERY_ISSUE", asCredit: true,
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const goodwill = await call(admin, "POST", "/v1/payments/refund", {
    orderId: order.id, amount: 100, reason: "GOODWILL", asCredit: true,
  });
  assert.equal(goodwill.status, 200);

  const after = await balances(c.userId);
  // Card-paid goods come back as the customer's own money; goodwill is ours.
  assert.equal(after.purchasedBalance, 600);
  assert.equal(after.grantedBalance, 100);

  // The cap counts earlier refunds.
  const rest = await call(admin, "POST", "/v1/payments/refund", {
    orderId: order.id, amount: 5349 - 700 + 1, reason: "REFUND_GROCERY_ISSUE", asCredit: true,
  });
  assert.equal(rest.status, 400);
});

test("two concurrent spends cannot both use the same credit", { skip: !enabled }, async () => {
  const c = await customer();
  const order = await deliveredOrder(c.userId, c.addressId);
  await prisma.$transaction((tx) => grantCredit(tx, { userId: c.userId, amount: 250, reason: "CASHBACK" }));

  const attempt = () =>
    prisma.$transaction((tx) => spendCredit(tx, c.userId, 200, order.id)).then(
      () => "spent" as const,
      (error: unknown) => {
        assert.ok(error instanceof InsufficientCreditError, String(error));
        return "refused" as const;
      },
    );
  const outcomes = await Promise.all([attempt(), attempt(), attempt()]);

  assert.equal(outcomes.filter((o) => o === "spent").length, 1);
  assert.equal((await balances(c.userId)).creditBalance, 50);
});
