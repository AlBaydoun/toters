import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../lib/prisma.js";
import { buildServer } from "../server.js";
import { deliverBatch } from "../lib/outbox.js";
import { mailer, MemoryMailer } from "../lib/mailer.js";
import { captureAcross } from "../lib/settlement.js";
import { createStore, createCustomer, balances } from "./fixtures.js";

/**
 * The eight features Toters' public site lists that Liefero lacked: search,
 * recommendations, card management, delivery instructions, issue reports,
 * emailed receipts, and shop and courier applications.
 */

const enabled = Boolean(process.env.DATABASE_URL);
const suffix = `par-${Date.now().toString(36)}`;
type App = Awaited<ReturnType<typeof buildServer>>;
let app: App;
let store: Awaited<ReturnType<typeof createStore>>;
const here = { latitude: 51.34, longitude: 12.375 };
const outbox = (email: string) => (mailer() as MemoryMailer).sent.filter((m) => m.to === email);
const drain = async () => { for (let i = 0; i < 5; i += 1) await deliverBatch(200); };

before(async () => {
  if (!enabled) return;
  app = await buildServer();
  store = await createStore(suffix);
});
after(async () => {
  if (!enabled) return;
  await app.close();
  await prisma.$disconnect();
});

let seq = 0;
async function deliveredOrder(c: Awaited<ReturnType<typeof createCustomer>>, quantity = 2) {
  await c.call("POST", "/v1/cart/items", { productId: store.productId, quantity });
  const placed = await c.call("POST", "/v1/checkout", { addressId: c.addressId });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const orderId = placed.body.orderId as string;
  const auth = await c.call("POST", "/v1/payments/authorise", { orderId });
  assert.equal(auth.status, 200, JSON.stringify(auth.body));
  // The bank asked for SCA (the fake PSP does for amounts ending in 01 cents):
  // complete it, as the app would.
  if (auth.body.requiresAction) {
    assert.equal((await c.call("POST", `/v1/payments/${auth.body.paymentId}/confirm`, {})).status, 200);
  }
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { payments: true } });
  // Delivered: capture through the PSP exactly as settlement does, and record
  // the event that drives email.
  await captureAcross(order.payments, order.grandTotal, "test-delivery");
  await prisma.order.update({ where: { id: orderId }, data: { status: "DELIVERED", deliveredAt: new Date() } });
  await prisma.domainEvent.create({
    data: {
      name: "order.delivered", aggregate: "order", aggregateId: orderId, sequence: 900 + ++seq,
      payload: { actualMinutes: 30, merchantId: store.merchantId },
    },
  });
  return orderId;
}

test("search: finds Käse as 'kase' and 'kaese', across stores and within one", { skip: !enabled }, async () => {
  const kaese = await prisma.product.create({
    data: { merchantId: store.merchantId, name: "Bergkäse am Stück", price: 459, vatCategory: "FOOD_REDUCED", allergenDataComplete: true },
  });
  for (const q of ["kase", "kaese", "Käse", "BERGK"]) {
    const r = await app.inject({ method: "GET", url: `/v1/search?latitude=${here.latitude}&longitude=${here.longitude}&q=${encodeURIComponent(q)}` });
    assert.equal(r.statusCode, 200, r.body);
    assert.ok(r.json().results.some((x: { productId: string }) => x.productId === kaese.id), `"${q}" should find Bergkäse`);
  }
  const literal = await app.inject({ method: "GET", url: `/v1/search?latitude=${here.latitude}&longitude=${here.longitude}&q=${encodeURIComponent("%_")}` });
  assert.equal(literal.json().results.length, 0, "LIKE wildcards in the query are literal");
});

test("recommendations: order-again from history, explained, and switchable off", { skip: !enabled }, async () => {
  const c = await createCustomer(app, suffix);
  await deliveredOrder(c);

  const on = await c.call("GET", `/v1/me/recommendations?latitude=${here.latitude}&longitude=${here.longitude}`);
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.orderAgain[0].productId, store.productId);
  assert.match(on.body.orderAgain[0].reason, /bestellt/);
  assert.ok(on.body.mainParameters.length > 50, "DSA Art. 27 parameters are stated");

  assert.equal((await c.call("PATCH", "/v1/me/preferences", { personalisedRecommendations: false })).status, 200);
  const off = await c.call("GET", `/v1/me/recommendations?latitude=${here.latitude}&longitude=${here.longitude}`);
  assert.equal(off.body.personalised, false);
  assert.equal(off.body.orderAgain.length, 0, "nothing from their own history once they object");
});

test("cards: removing one moves the default and the subscription, and never charges it again", { skip: !enabled }, async () => {
  const c = await createCustomer(app, suffix);
  const first = (await c.call("GET", "/v1/me/payment-methods")).body as unknown as { id: string }[];
  const cardA = first[0]!.id;

  // Plus on card A, and no other card: removal is refused, not left to fail later.
  await prisma.subscription.create({ data: { userId: c.userId, planCode: "PLUS_MONTHLY", status: "ACTIVE", startedAt: new Date(), methodId: cardA } });
  const refused = await c.call("DELETE", `/v1/me/payment-methods/${cardA}`);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "METHOD_IN_USE_BY_SUBSCRIPTION");

  const added = await c.call("POST", "/v1/me/payment-methods", { type: "CARD", providerRef: `pm_b_${suffix}`, brand: "visa", last4: "4242" });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const removed = await c.call("DELETE", `/v1/me/payment-methods/${cardA}`);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.newDefaultId, added.body.id);
  assert.equal(removed.body.subscriptionMovedTo, added.body.id);

  const list = (await c.call("GET", "/v1/me/payment-methods")).body as unknown as { id: string; isDefault: boolean }[];
  assert.deepEqual(list.map((m) => m.id), [added.body.id]);
  assert.equal(list[0]!.isDefault, true);
  const gone = await prisma.paymentMethod.findUniqueOrThrow({ where: { id: cardA } });
  assert.ok(gone.removedAt);
  assert.equal(gone.providerRef, null, "the token is cleared, not just hidden");

  // A removed card cannot be charged — and choosing it is refused rather than
  // silently charging a different card than the one the customer picked.
  await c.call("POST", "/v1/cart/items", { productId: store.productId, quantity: 2 });
  const placed = await c.call("POST", "/v1/checkout", { addressId: c.addressId });
  const auth = await c.call("POST", "/v1/payments/authorise", { orderId: placed.body.orderId, methodId: cardA });
  assert.equal(auth.status, 400);
  assert.equal(auth.body.error.code, "NO_PAYMENT_METHOD");
  assert.equal(await prisma.payment.count({ where: { orderId: placed.body.orderId } }), 0);
  const byDefault = await c.call("POST", "/v1/payments/authorise", { orderId: placed.body.orderId });
  assert.equal(byDefault.status, 200);
  const payment = await prisma.payment.findFirstOrThrow({ where: { orderId: placed.body.orderId } });
  assert.equal(payment.methodId, added.body.id);
});

test("delivery instructions: stored for the courier; age-restricted and cash orders cannot be left at the door", { skip: !enabled }, async () => {
  const c = await createCustomer(app, suffix);
  await c.call("POST", "/v1/cart/items", { productId: store.productId, quantity: 2 });
  const placed = await c.call("POST", "/v1/checkout", {
    addressId: c.addressId,
    dropoff: { options: ["DONT_RING", "LEAVE_AT_DOOR"], note: "Hinterhaus, 2. Stock" },
  });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const order = await prisma.order.findUniqueOrThrow({ where: { id: placed.body.orderId } });
  assert.deepEqual(order.dropoffOptions, ["LEAVE_AT_DOOR", "DONT_RING"]);
  assert.equal(order.dropoffNote, "Hinterhaus, 2. Stock");

  // Paying cash for a bag on the doormat is refused at the payment step.
  const cash = await prisma.paymentMethod.create({ data: { userId: c.userId, type: "CASH_ON_DELIVERY" } });
  const refused = await c.call("POST", "/v1/payments/authorise", { orderId: order.id, methodId: cash.id });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, "DROPOFF_CASH_NEEDS_HANDOVER");
  await c.call("POST", `/v1/orders/${order.id}/cancel`, {});

  // Beer is handed to a person whose ID was checked.
  const beer = await prisma.product.create({
    data: { merchantId: store.merchantId, name: "Pils", price: 129, vatCategory: "BEVERAGE_STANDARD", minimumAge: 16, allergenDataComplete: true },
  });
  await prisma.user.update({ where: { id: c.userId }, data: { dateOfBirth: new Date("1990-01-01") } });
  await c.call("POST", "/v1/cart/items", { productId: beer.id, quantity: 6 });
  await c.call("POST", "/v1/cart/items", { productId: store.productId, quantity: 1 });
  const age = await c.call("POST", "/v1/checkout", { addressId: c.addressId, dropoff: { options: ["LEAVE_AT_DOOR"] } });
  assert.equal(age.status, 400);
  assert.equal(age.body.error.code, "DROPOFF_AGE_RESTRICTED_NEEDS_HANDOVER");
});

test("issue report: a small missing item is refunded at once, by the customer's chosen remedy", { skip: !enabled }, async () => {
  const c = await createCustomer(app, suffix);
  const orderId = await deliveredOrder(c, 3);
  const line = await prisma.orderItem.findFirstOrThrow({ where: { orderId } });

  const report = await c.call("POST", `/v1/orders/${orderId}/issues`, {
    kind: "MISSING_ITEM", remedy: "REFUND_TO_PAYMENT", items: [{ orderItemId: line.id, quantity: 1 }],
  });
  assert.equal(report.status, 201, JSON.stringify(report.body));
  assert.equal(report.body.status, "RESOLVED");
  assert.equal(report.body.refunded, store.price);

  const payment = await prisma.payment.findFirstOrThrow({ where: { orderId } });
  assert.equal(payment.refundedAmount, store.price, "money back to the card, not credit");
  assert.equal((await balances(c.userId)).creditBalance, 0);

  const again = await c.call("POST", `/v1/orders/${orderId}/issues`, {
    kind: "MISSING_ITEM", remedy: "CREDIT", items: [{ orderItemId: line.id, quantity: 5 }],
  });
  assert.equal(again.status, 201);
  // Capped at what was on the order: 3 ordered, 1 already refunded, so the
  // claim for 5 is priced at 3 and goes no further than what was paid.
  const cases = await prisma.supportCase.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } });
  assert.equal(cases[1]!.claimedAmount, store.price * 3);
});

test("issue report: a large claim waits for a person, who can approve or decline with a reason", { skip: !enabled }, async () => {
  const c = await createCustomer(app, suffix);
  const orderId = await deliveredOrder(c, 2);
  const line = await prisma.orderItem.findFirstOrThrow({ where: { orderId } });
  await prisma.orderItem.update({ where: { id: line.id }, data: { lineTotal: 2400, quantity: 2 } });
  const big = await prisma.product.create({
    data: { merchantId: store.merchantId, name: "Festtagsbraten", price: 2900, vatCategory: "FOOD_REDUCED", allergenDataComplete: true },
  });
  const bigLine = await prisma.orderItem.create({
    data: { orderId, productId: big.id, merchantId: store.merchantId, nameSnapshot: "Festtagsbraten", unitPrice: 2900, quantity: 1, vatCategory: "FOOD_REDUCED", lineTotal: 2900 },
  });

  const report = await c.call("POST", `/v1/orders/${orderId}/issues`, {
    kind: "DAMAGED_ITEM", remedy: "CREDIT", items: [{ orderItemId: bigLine.id, quantity: 1 }], description: "Verpackung aufgerissen",
  });
  assert.equal(report.status, 201);
  assert.equal(report.body.status, "OPEN");
  assert.ok(report.body.respondBy);

  const admin = app.jwt.sign({ sub: c.userId, actor: "ADMIN" });
  const queue = await app.inject({ method: "GET", url: "/v1/admin/support/cases", headers: { authorization: `Bearer ${admin}` } });
  assert.ok(queue.json().some((x: { id: string }) => x.id === report.body.id));

  const noReason = await app.inject({
    method: "POST", url: `/v1/admin/support/cases/${report.body.id}/resolve`,
    headers: { authorization: `Bearer ${admin}` }, payload: { approve: false },
  });
  assert.equal(noReason.statusCode, 400, "a declined claim needs a reason the customer can read");

  // Approved for less than claimed: the claim was partly justified.
  const ok = await app.inject({
    method: "POST", url: `/v1/admin/support/cases/${report.body.id}/resolve`,
    headers: { authorization: `Bearer ${admin}` }, payload: { approve: true, amount: 1500 },
  });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal((await balances(c.userId)).creditBalance, 1500);
  const twice = await app.inject({
    method: "POST", url: `/v1/admin/support/cases/${report.body.id}/resolve`,
    headers: { authorization: `Bearer ${admin}` }, payload: { approve: true },
  });
  assert.equal(twice.json().status, "RESOLVED");
  assert.equal((await balances(c.userId)).creditBalance, 1500, "a second resolve pays nothing more");
});

test("receipts: one email per delivered order, with invoices that add up to what was charged", { skip: !enabled }, async () => {
  const c = await createCustomer(app, suffix);
  const user = await prisma.user.findUniqueOrThrow({ where: { id: c.userId } });
  const orderId = await deliveredOrder(c, 2);
  await drain();
  await drain();

  const mails = outbox(user.email!);
  const receipts = mails.filter((m) => m.subject.includes("Rechnung"));
  assert.equal(receipts.length, 1, "exactly one receipt, however often the event is delivered");
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
  // Restaurant order: the shop's invoice for food, Liefero's for the fees.
  assert.match(receipts[0]!.text, new RegExp(`${order.reference}-W1`));
  assert.match(receipts[0]!.text, new RegExp(`${order.reference}-L`));
  assert.match(receipts[0]!.text, /im Namen und für Rechnung von/);
  assert.ok(!receipts[0]!.html.includes("<script"), "HTML is escaped");

  const inApp = await c.call("GET", `/v1/orders/${orderId}/receipt`);
  const invoices = inApp.body.invoices as { gross: number }[];
  assert.equal(
    invoices.reduce((s, i) => s + i.gross, 0) + order.tipAmount,
    order.grandTotal + order.creditApplied,
  );
});

test("§312k: cancelling Plus sends a confirmation with the receipt and effective dates", { skip: !enabled }, async () => {
  const c = await createCustomer(app, suffix);
  const user = await prisma.user.findUniqueOrThrow({ where: { id: c.userId } });
  const subscribed = await c.call("POST", "/v1/me/subscription", { planCode: "PLUS_MONTHLY", consentToImmediateStart: true });
  assert.equal(subscribed.status, 201, JSON.stringify(subscribed.body));
  assert.equal((await c.call("POST", "/v1/me/subscription/cancel", {})).status, 200);
  await drain();
  const confirmations = outbox(user.email!).filter((m) => m.subject.includes("Kündigung"));
  assert.equal(confirmations.length, 1);
  assert.match(confirmations[0]!.text, /eingegangen am/);
  assert.match(confirmations[0]!.text, /Wirksam zum/);
});

test("shop application: apply, approve, set a password once, sign in — but not sell until verified", { skip: !enabled }, async () => {
  const email = `owner-${suffix}@example.invalid`;
  const applied = await app.inject({
    method: "POST", url: "/v1/partners/applications",
    payload: {
      businessName: `Café Nord ${suffix}`, legalForm: "GmbH", registrationNo: "HRB 12345", vatId: "DE123456789",
      street: "Gohliser Straße", houseNumber: "10", postalCode: "04155", city: "Leipzig",
      latitude: 51.35, longitude: 12.37, storeType: "CAFE",
      contactName: "Mara Nord", contactEmail: email, contactPhone: "+49 341 123456", selfCertification: true,
    },
  });
  assert.equal(applied.statusCode, 201, applied.body);

  const admin = app.jwt.sign({ sub: "ops", actor: "ADMIN" });
  const city = await prisma.city.findFirstOrThrow({ where: { id: store.cityId } });
  const approved = await app.inject({
    method: "POST", url: `/v1/admin/applications/merchants/${applied.json().id}/approve`,
    headers: { authorization: `Bearer ${admin}` }, payload: { citySlug: city.slug },
  });
  assert.equal(approved.statusCode, 200, approved.body);
  assert.equal(approved.json().status, "PENDING_VERIFICATION");

  const link = outbox(email).find((m) => m.subject.includes("Passwort"));
  assert.ok(link, "the owner gets a setup link");
  const token = decodeURIComponent(/#token=([^\s"<]+)/.exec(link!.text)![1]!);

  const set = await app.inject({ method: "POST", url: "/v1/auth/setup-password", payload: { token, password: "ein-sicheres-passwort" } });
  assert.equal(set.statusCode, 200, set.body);
  const reuse = await app.inject({ method: "POST", url: "/v1/auth/setup-password", payload: { token, password: "noch-ein-passwort-1" } });
  assert.equal(reuse.statusCode, 400, "a setup link works once");

  const login = await app.inject({ method: "POST", url: "/v1/auth/merchant/login", payload: { email, password: "ein-sicheres-passwort" } });
  assert.equal(login.statusCode, 200, login.body);
  const merchant = await prisma.merchant.findUniqueOrThrow({ where: { id: approved.json().merchantId } });
  assert.equal(merchant.status, "PENDING_VERIFICATION", "not discoverable until identity and payout are verified");
});

test("courier application: under-18s refused; approved couriers sign in only once activated", { skip: !enabled }, async () => {
  const city = await prisma.city.findFirstOrThrow({ where: { id: store.cityId } });
  const base = {
    firstName: "Jonas", lastName: "Rad", phone: `+49170${Date.now().toString().slice(-7)}`, citySlug: city.slug,
    vehicle: "E_BIKE", hoursPerWeek: 20, rightToWork: true,
  };
  const young = await app.inject({
    method: "POST", url: "/v1/couriers/applications",
    payload: { ...base, email: `young-${suffix}@example.invalid`, dateOfBirth: "2012-05-01" },
  });
  assert.equal(young.statusCode, 400);

  const email = `rider-${suffix}@example.invalid`;
  const applied = await app.inject({
    method: "POST", url: "/v1/couriers/applications", payload: { ...base, email, dateOfBirth: "1995-05-01" },
  });
  assert.equal(applied.statusCode, 201, applied.body);

  const admin = app.jwt.sign({ sub: "ops", actor: "ADMIN" });
  const approved = await app.inject({
    method: "POST", url: `/v1/admin/applications/couriers/${applied.json().id}/approve`,
    headers: { authorization: `Bearer ${admin}` }, payload: {},
  });
  assert.equal(approved.statusCode, 200, approved.body);
  const courierId = approved.json().courierId as string;

  const link = outbox(email).find((m) => m.subject.includes("Passwort"));
  const token = decodeURIComponent(/#token=([^\s"<]+)/.exec(link!.text)![1]!);
  assert.equal((await app.inject({ method: "POST", url: "/v1/auth/setup-password", payload: { token, password: "rad-fahren-ist-toll" } })).statusCode, 200);

  const early = await app.inject({ method: "POST", url: "/v1/auth/courier/login", payload: { email, password: "rad-fahren-ist-toll" } });
  assert.equal(early.statusCode, 403, "signed up, but not working until contract and training");
  const wrong = await app.inject({ method: "POST", url: "/v1/auth/courier/login", payload: { email, password: "falsches-passwort" } });
  assert.equal(wrong.statusCode, 401);

  await app.inject({ method: "POST", url: `/v1/admin/couriers/${courierId}/activate`, headers: { authorization: `Bearer ${admin}` } });
  const login = await app.inject({ method: "POST", url: "/v1/auth/courier/login", payload: { email, password: "rad-fahren-ist-toll" } });
  assert.equal(login.statusCode, 200, login.body);
});
