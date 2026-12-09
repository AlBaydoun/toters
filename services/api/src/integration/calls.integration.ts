import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { prisma } from "../lib/prisma.js";
import { env } from "../lib/env.js";
import { buildServer } from "../server.js";
import { createStore, createCustomer } from "./fixtures.js";

/**
 * Masked calls: the customer and courier reach each other through the
 * platform's number with a one-time code, and neither learns the other's.
 */

const enabled = Boolean(process.env.DATABASE_URL);
const suffix = `call-${Date.now().toString(36)}`;
const BRIDGE = "+493419999000";
const SECRET = "s".repeat(12) + Date.now().toString(36).padStart(12, "0");
type App = Awaited<ReturnType<typeof buildServer>>;
let app: App;
let store: Awaited<ReturnType<typeof createStore>>;
let seq = 0;

before(async () => {
  if (!enabled) return;
  app = await buildServer();
  store = await createStore(suffix);
});
after(async () => {
  if (!enabled) return;
  Object.assign(env, { CALL_BRIDGE_NUMBER: undefined, TELEPHONY_WEBHOOK_SECRET: undefined, SIPGATE_WEBHOOK_PUBLIC_KEY: undefined, SIPGATE_SKIP_SIGNATURE: false });
  await app.close();
  await prisma.$disconnect();
});

const phone = () => `+49157${Date.now().toString().slice(-6)}${String(++seq).padStart(2, "0")}`;

async function onTheRoad() {
  const c = await createCustomer(app, suffix);
  const customerPhone = phone();
  await prisma.user.update({ where: { id: c.userId }, data: { phone: customerPhone } });
  await c.call("POST", "/v1/cart/items", { productId: store.productId, quantity: 2 });
  const placed = await c.call("POST", "/v1/checkout", { addressId: c.addressId });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const courierPhone = phone();
  const courier = await prisma.courier.create({
    data: {
      firstName: "Ole", lastName: "Rad", email: `ole-${suffix}-${seq}@example.invalid`, phone: courierPhone,
      cityId: store.cityId, status: "ACTIVE",
    },
  });
  const orderId = placed.body.orderId as string;
  const courierToken = app.jwt.sign({ sub: courier.id, actor: "COURIER", courierId: courier.id });
  const asCourier = (url: string) =>
    app.inject({ method: "POST", url, payload: {}, headers: { authorization: `Bearer ${courierToken}` } });
  const assign = () => prisma.order.update({ where: { id: orderId }, data: { status: "OUT_FOR_DELIVERY", courierId: courier.id } });
  return { c, orderId, customerPhone, courierPhone, asCourier, assign };
}

const hook = (body: string, secret = SECRET, headers: Record<string, string> = {}) =>
  app.inject({
    method: "POST",
    url: `/v1/telephony/sipgate/${secret}`,
    payload: body,
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
  });

test("calls: off without a platform number, and only while the order is on its way", { skip: !enabled }, async () => {
  const { c, orderId, assign } = await onTheRoad();
  const off = await c.call("POST", `/v1/orders/${orderId}/call`, {});
  assert.equal(off.status, 503);

  Object.assign(env, { CALL_BRIDGE_NUMBER: BRIDGE, TELEPHONY_WEBHOOK_SECRET: SECRET, SIPGATE_SKIP_SIGNATURE: true });
  const early = await c.call("POST", `/v1/orders/${orderId}/call`, {});
  assert.equal(early.status, 409, "no courier yet: nobody to call");
  await assign();
  const ok = await c.call("POST", `/v1/orders/${orderId}/call`, {});
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.dial, BRIDGE);
  assert.match(ok.body.code, /^\d{6}$/);
  assert.equal(ok.body.dialString, `tel:${BRIDGE},,${ok.body.code}#`);

  // Someone else's order: refused, as for any order action.
  const stranger = await createCustomer(app, suffix);
  assert.equal((await stranger.call("POST", `/v1/orders/${orderId}/call`, {})).status, 403);
});

test("calls: the code connects the customer to the courier once, showing only the platform's number", { skip: !enabled }, async () => {
  Object.assign(env, { CALL_BRIDGE_NUMBER: BRIDGE, TELEPHONY_WEBHOOK_SECRET: SECRET, SIPGATE_SKIP_SIGNATURE: true });
  const { c, orderId, customerPhone, courierPhone, asCourier, assign } = await onTheRoad();
  await assign();
  const { code } = (await c.call("POST", `/v1/orders/${orderId}/call`, {})).body;

  const incoming = await hook(`event=newCall&direction=in&from=${customerPhone.slice(1)}&to=${BRIDGE.slice(1)}&callId=1`);
  assert.equal(incoming.statusCode, 200);
  assert.match(incoming.headers["content-type"] as string, /application\/xml/);
  assert.match(incoming.body, /<Gather onData="[^"]+\/v1\/telephony\/sipgate\/[^"]+" maxDigits="6"/);

  const dialled = await hook(`event=dtmf&callId=1&dtmf=${code}`);
  assert.equal(dialled.body.includes(`<Dial callerId="${BRIDGE}" anonymous="false"><Number>${courierPhone}</Number></Dial>`), true, dialled.body);
  assert.equal(dialled.body.includes(customerPhone), false, "the customer's number is never handed on");

  // Single use.
  assert.match((await hook(`event=dtmf&callId=2&dtmf=${code}`)).body, /<Hangup\/>/);

  // The courier calls the other way.
  const courierCode = (await asCourier(`/v1/orders/${orderId}/call`)).json().code as string;
  assert.match((await hook(`event=dtmf&callId=3&dtmf=${courierCode}`)).body, new RegExp(`<Number>\\${customerPhone}</Number>`));

  // A code issued before delivery is no use after it.
  const late = (await c.call("POST", `/v1/orders/${orderId}/call`, {})).body.code as string;
  await prisma.order.update({ where: { id: orderId }, data: { status: "DELIVERED", deliveredAt: new Date() } });
  assert.match((await hook(`event=dtmf&callId=4&dtmf=${late}`)).body, /<Hangup\/>/);
  assert.equal((await c.call("POST", `/v1/orders/${orderId}/call`, {})).status, 409);

  // Nothing about the calls holds a phone number.
  const rows = await prisma.callCode.findMany({ where: { orderId } });
  assert.ok(rows.length >= 3);
  assert.ok(rows.every((r) => !JSON.stringify(r).includes(customerPhone.slice(3)) && !JSON.stringify(r).includes(courierPhone.slice(3))));
});

test("calls: a handful per order, and guessing codes gets nowhere", { skip: !enabled }, async () => {
  Object.assign(env, { CALL_BRIDGE_NUMBER: BRIDGE, TELEPHONY_WEBHOOK_SECRET: SECRET, SIPGATE_SKIP_SIGNATURE: true });
  const { c, orderId, assign } = await onTheRoad();
  await assign();
  for (let i = 0; i < 6; i++) assert.equal((await c.call("POST", `/v1/orders/${orderId}/call`, {})).status, 201);
  const capped = await c.call("POST", `/v1/orders/${orderId}/call`, {});
  assert.equal(capped.status, 400);
  assert.equal(capped.body.error.code, "TOO_MANY_CALLS");

  assert.match((await hook("event=dtmf&callId=9&dtmf=12")).body, /<Hangup\/>/);
  assert.match((await hook("event=dtmf&callId=9&dtmf=abcdef")).body, /<Hangup\/>/);
});

test("calls: the webhook answers only sipgate: the URL secret, and sipgate's signature", { skip: !enabled }, async () => {
  Object.assign(env, { CALL_BRIDGE_NUMBER: BRIDGE, TELEPHONY_WEBHOOK_SECRET: SECRET, SIPGATE_SKIP_SIGNATURE: true });
  const body = "event=newCall&direction=in&from=4915700000000&to=493419999000&callId=7";
  assert.equal((await hook(body, "x".repeat(SECRET.length))).statusCode, 404);

  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  // Signatures on, with a key we can sign with standing in for sipgate's.
  Object.assign(env, { SIPGATE_SKIP_SIGNATURE: false, SIPGATE_WEBHOOK_PUBLIC_KEY: publicKey.export({ type: "spki", format: "pem" }).toString() });
  try {
    assert.equal((await hook(body)).statusCode, 401, "unsigned");
    const signature = createSign("RSA-SHA256").update(body).sign(privateKey).toString("base64");
    assert.equal((await hook(body.replace("callId=7", "callId=8"), SECRET, { "x-sipgate-signature": signature })).statusCode, 401, "altered");
    const signed = await hook(body, SECRET, { "x-sipgate-signature": signature });
    assert.equal(signed.statusCode, 200);
    assert.match(signed.body, /<Gather /);
  } finally {
    Object.assign(env, { SIPGATE_WEBHOOK_PUBLIC_KEY: undefined });
  }
  // With no key configured, sipgate's own published key applies: our test
  // signature is refused.
  const ours = createSign("RSA-SHA256").update(body).sign(privateKey).toString("base64");
  assert.equal((await hook(body, SECRET, { "x-sipgate-signature": ours })).statusCode, 401);
});

test("live chat: the order's shop cannot listen in on the customer and courier", { skip: !enabled }, async () => {
  const { c, orderId, assign } = await onTheRoad();
  await assign();
  assert.equal((await c.call("GET", `/v1/orders/${orderId}/chat`)).status, 200, "conversation opened");

  const staff = await prisma.merchantStaff.create({
    data: { merchantId: store.merchantId, email: `shop-${suffix}@example.invalid`, passwordHash: "!", role: "OWNER" },
  });
  const shopToken = app.jwt.sign({ sub: staff.id, actor: "MERCHANT", merchantId: store.merchantId });

  const closeCode = (token: string) =>
    new Promise<number | null>((resolve) => {
      void app.injectWS(`/v1/orders/${orderId}/chat/live`, { headers: { authorization: `Bearer ${token}` } }).then((ws) => {
        const timer = setTimeout(() => { ws.terminate(); resolve(null); }, 400);
        ws.on("close", (code: number) => { clearTimeout(timer); resolve(code); });
      });
    });

  assert.equal(await closeCode(shopToken), 4401, "the shop is turned away");
  assert.equal(await closeCode(c.token), null, "the customer stays connected");
});
