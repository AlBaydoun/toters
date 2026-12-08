import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../lib/prisma.js";
import { buildServer } from "../server.js";
import { deliverBatch } from "../lib/outbox.js";
import { pushSender, type MemoryPushSender } from "../lib/push.js";
import { createStore, createCustomer } from "./fixtures.js";

/**
 * Push notifications: transactional only, nothing private on the lock screen,
 * and devices that are gone stop being sent to.
 */

const enabled = Boolean(process.env.DATABASE_URL);
const suffix = `push-${Date.now().toString(36)}`;
type App = Awaited<ReturnType<typeof buildServer>>;
let app: App;
let store: Awaited<ReturnType<typeof createStore>>;
const sent = () => (pushSender() as MemoryPushSender).sent;
const drain = async () => { for (let i = 0; i < 3; i += 1) await deliverBatch(200); };
let seq = 0;
const tokenFor = (name: string) => `ExponentPushToken[${suffix}-${name}-${++seq}xxxxxxxx]`;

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

async function event(name: string, aggregateId: string, payload: object) {
  await prisma.domainEvent.create({
    data: { name, aggregate: "order", aggregateId, sequence: 5000 + ++seq, payload: payload as never },
  });
}

async function anOrder(userId: string, addressId: string) {
  return prisma.order.create({
    data: {
      reference: `LF-${suffix}-${++seq}`, status: "OUT_FOR_DELIVERY", userId, merchantId: store.merchantId, addressId,
      itemsSubtotal: 2400, grandTotal: 2749, deliveryFee: 349, serviceFee: 0, vatBreakdown: [],
    },
  });
}

test("a customer's device is told their order is on its way — and nothing about where it is going", { skip: !enabled }, async () => {
  const c = await createCustomer(app, suffix);
  assert.equal((await c.call("POST", "/v1/me/push-tokens", { token: "not-a-token", platform: "ios" })).status, 400);
  const token = tokenFor("customer");
  assert.equal((await c.call("POST", "/v1/me/push-tokens", { token, platform: "ios" })).status, 204);

  const order = await anOrder(c.userId, c.addressId);
  await event("order.picked_up", order.id, {});
  await drain();

  const mine = sent().filter((m) => m.token === token);
  assert.equal(mine.length, 1);
  assert.equal(mine[0]!.message.title, "Unterwegs");
  assert.equal(mine[0]!.message.data?.orderId, order.id);
  const address = await prisma.address.findUniqueOrThrow({ where: { id: c.addressId } });
  assert.ok(!JSON.stringify(mine[0]!.message).includes(address.street), "no address on the lock screen");
});

test("a device the push service reports as gone is never sent to again", { skip: !enabled }, async () => {
  const c = await createCustomer(app, suffix);
  const token = tokenFor("gone");
  await c.call("POST", "/v1/me/push-tokens", { token, platform: "android" });
  (pushSender() as MemoryPushSender).gone.add(token);

  const first = await anOrder(c.userId, c.addressId);
  await event("order.delivered", first.id, { actualMinutes: 30 });
  await drain();
  assert.ok((await prisma.pushToken.findUniqueOrThrow({ where: { token } })).disabledAt, "retired");

  (pushSender() as MemoryPushSender).gone.delete(token);
  const second = await anOrder(c.userId, c.addressId);
  await event("order.picked_up", second.id, {});
  await drain();
  assert.equal(sent().filter((m) => m.token === token).length, 0);
});

test("a courier is pushed a new job offer that opens straight into it", { skip: !enabled }, async () => {
  const city = await prisma.city.findFirstOrThrow({ where: { id: store.cityId } });
  const courier = await prisma.courier.create({
    data: {
      firstName: "Pia", lastName: "Rad", email: `pia-${suffix}@example.invalid`, phone: `+4917${Date.now().toString().slice(-8)}`,
      cityId: city.id, status: "ACTIVE",
    },
  });
  const jwt = app.jwt.sign({ sub: courier.id, actor: "COURIER", courierId: courier.id });
  const token = tokenFor("courier");
  const registered = await app.inject({
    method: "POST", url: "/v1/me/push-tokens", headers: { authorization: `Bearer ${jwt}` }, payload: { token, platform: "android" },
  });
  assert.equal(registered.statusCode, 204);

  await event("assignment.offered", `order-${suffix}`, {
    assignmentId: "asg-1", orderId: `order-${suffix}`, courierId: courier.id, score: 1, reasonCodes: [], batched: false,
  });
  await drain();
  const offer = sent().find((m) => m.token === token);
  assert.equal(offer?.message.title, "Neuer Auftrag");
  assert.equal(offer?.message.data?.assignmentId, "asg-1");
});

test("a phone handed to someone else stops getting the old account's notifications", { skip: !enabled }, async () => {
  const before = await createCustomer(app, suffix);
  const after = await createCustomer(app, suffix);
  const token = tokenFor("shared");
  await before.call("POST", "/v1/me/push-tokens", { token, platform: "ios" });
  await after.call("POST", "/v1/me/push-tokens", { token, platform: "ios" });

  const order = await anOrder(before.userId, before.addressId);
  await event("order.picked_up", order.id, {});
  await drain();
  assert.equal(sent().filter((m) => m.token === token).length, 0, "the token belongs to the new account now");
});

test("sign-in codes are actually delivered, by email or SMS, and requests are limited per destination", { skip: !enabled }, async () => {
  const { mailer } = await import("../lib/mailer.js");
  const { sms } = await import("../lib/sms.js");
  const email = `signin-${suffix}@example.invalid`;

  const requested = await app.inject({ method: "POST", url: "/v1/auth/otp/request", payload: { destination: email.toUpperCase() } });
  assert.equal(requested.statusCode, 200, requested.body);
  const mail = (mailer() as unknown as { sent: { to: string; subject: string }[] }).sent.find((m) => m.to === email);
  assert.ok(mail, "the code was emailed");
  const code = /^(\d{6})/.exec(mail!.subject)![1]!;
  const verified = await app.inject({ method: "POST", url: "/v1/auth/otp/verify", payload: { destination: email, code } });
  assert.equal(verified.statusCode, 200, verified.body);
  assert.ok(verified.json().accessToken);

  // German spellings of one number are one destination.
  const number = `0171${Date.now().toString().slice(-7)}`;
  const spellings = [number, `+49 ${number.slice(1)}`, `0049${number.slice(1)}`];
  for (const destination of spellings) {
    assert.equal((await app.inject({ method: "POST", url: "/v1/auth/otp/request", payload: { destination } })).statusCode, 200);
  }
  const texts = (sms() as unknown as { sent: { to: string }[] }).sent.filter((m) => m.to === `+49${number.slice(1)}`);
  assert.equal(texts.length, 3);
  const fourth = await app.inject({ method: "POST", url: "/v1/auth/otp/request", payload: { destination: number } });
  assert.equal(fourth.statusCode, 429, "a fourth code within 15 minutes is refused");
});
