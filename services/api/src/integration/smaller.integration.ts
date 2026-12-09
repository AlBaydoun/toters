import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../lib/prisma.js";
import { buildServer } from "../server.js";
import { grantCredit } from "../lib/ledger.js";
import { mailer, type MemoryMailer } from "../lib/mailer.js";
import { S3Storage } from "../lib/media.js";
import { mediaStorage } from "../lib/storage.js";
import { runPointsExpiry } from "../modules/loyalty.js";
import { createStore, createNeighbour, createCustomer, balances } from "./fixtures.js";

/**
 * Point expiry, shop staff management, photo storage, and one shop declining
 * its part of a two-shop order.
 */

const enabled = Boolean(process.env.DATABASE_URL);
const suffix = `small-${Date.now().toString(36)}`;
type App = Awaited<ReturnType<typeof buildServer>>;
let app: App;
let store: Awaited<ReturnType<typeof createStore>>;
const DAY = 86_400_000;
const sent = (to: string) => (mailer() as unknown as MemoryMailer).sent.filter((m) => m.to === to);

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

// --- Points ---------------------------------------------------------------------

test("points: lapsed points expire once, redemptions use the oldest first, and a reminder goes out once", { skip: !enabled }, async () => {
  const c = await createCustomer(app, suffix);
  const user = await prisma.user.findUniqueOrThrow({ where: { id: c.userId } });
  const now = new Date();
  const account = await prisma.loyaltyAccount.create({ data: { userId: c.userId, pointsBalance: 0, lifetimePoints: 0 } });
  const earn = (points: number, expiresInDays: number, createdDaysAgo: number) =>
    prisma.loyaltyTransaction.create({
      data: {
        accountId: account.id, points, reason: "ORDER_EARN",
        expiresAt: new Date(now.getTime() + expiresInDays * DAY), createdAt: new Date(now.getTime() - createdDaysAgo * DAY),
      },
    });
  await earn(500, -2, 1100); // lapsed two days ago
  await earn(300, 20, 1075); // lapses in 20 days: reminder
  await earn(400, 900, 200);
  await prisma.loyaltyTransaction.create({ data: { accountId: account.id, points: -200, reason: "REDEEMED_FOR_CREDIT" } });
  await prisma.loyaltyAccount.update({ where: { id: account.id }, data: { pointsBalance: 1000, lifetimePoints: 1200 } });

  await runPointsExpiry(now);
  const afterFirst = await prisma.loyaltyAccount.findUniqueOrThrow({ where: { id: account.id } });
  // The redemption used 200 of the lapsed lot, so 300 of it expire.
  assert.equal(afterFirst.pointsBalance, 700);
  await runPointsExpiry(now);
  assert.equal((await prisma.loyaltyAccount.findUniqueOrThrow({ where: { id: account.id } })).pointsBalance, 700, "idempotent");

  const reminders = sent(user.email!).filter((m) => m.subject.includes("Punkte verfallen"));
  assert.equal(reminders.length, 1, "one reminder, however often the sweep runs");
  assert.match(reminders[0]!.text, /^300 deiner Punkte/);
});

// --- Shop staff -------------------------------------------------------------------

test("shop staff: owners invite and disable; managers only manage counter staff; access ends at once", { skip: !enabled }, async () => {
  const owner = await prisma.merchantStaff.create({
    data: { merchantId: store.merchantId, email: `owner-${suffix}@example.invalid`, passwordHash: "!", role: "OWNER" },
  });
  const asStaff = (staffId: string) => {
    const token = app.jwt.sign({ sub: staffId, actor: "MERCHANT", merchantId: store.merchantId });
    return (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) =>
      app.inject({ method, url, payload: payload as never, headers: { authorization: `Bearer ${token}` } });
  };
  const ownerApi = asStaff(owner.id);

  const invited = await ownerApi("POST", "/v1/merchant/staff", { email: `mgr-${suffix}@example.invalid`, firstName: "Mia", role: "MANAGER" });
  assert.equal(invited.statusCode, 201, invited.body);
  assert.ok(sent(`mgr-${suffix}@example.invalid`).some((m) => m.subject.includes("Passwort")), "the invite is a setup link");
  const manager = invited.json().id as string;

  const managerApi = asStaff(manager);
  assert.equal((await managerApi("POST", "/v1/merchant/staff", { email: `boss-${suffix}@example.invalid`, firstName: "X", role: "OWNER" })).statusCode, 403);
  const counter = await managerApi("POST", "/v1/merchant/staff", { email: `counter-${suffix}@example.invalid`, firstName: "Ben", role: "STAFF" });
  assert.equal(counter.statusCode, 201);

  const counterApi = asStaff(counter.json().id);
  assert.equal((await counterApi("GET", "/v1/merchant/orders")).statusCode, 200);
  assert.equal((await counterApi("GET", "/v1/merchant/staff")).statusCode, 403, "counter staff do not manage the team");

  assert.equal((await managerApi("PATCH", `/v1/merchant/staff/${counter.json().id}`, { disabled: true })).statusCode, 200);
  assert.equal((await counterApi("GET", "/v1/merchant/orders")).statusCode, 401, "the same token, refused immediately");

  assert.equal((await ownerApi("PATCH", `/v1/merchant/staff/${owner.id}`, { disabled: true })).statusCode, 400, "not yourself");
  // Another shop's staff cannot be touched by id.
  const elsewhere = await createNeighbour(store, suffix, 0.5);
  assert.equal((await ownerApi("PATCH", `/v1/merchant/staff/${elsewhere.staffId}`, { disabled: true })).statusCode, 404);
});

// --- Photo storage -------------------------------------------------------------------

test("photos: development links work only while valid; S3 requests are signed and private", { skip: !enabled }, async () => {
  await mediaStorage.put(`test/${suffix}.jpg`, Buffer.from("jpeg-bytes"), "image/jpeg");
  const url = await mediaStorage.signedUrl(`test/${suffix}.jpg`, 60);
  const ok = await app.inject({ method: "GET", url });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body, "jpeg-bytes");
  assert.equal((await app.inject({ method: "GET", url: url.replace(/sig=[^&]+/, "sig=0000000000000000") })).statusCode, 403);

  // S3: path-style against an EU provider's endpoint; nothing goes out unsigned.
  const calls: { url: string; init: RequestInit }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  try {
    const s3 = new S3Storage("liefero-media", { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret", region: "eu-central" }, "https://fsn1.your-objectstorage.com");
    await s3.put("chat/a b.jpg", Buffer.from("x"), "image/jpeg");
    await s3.delete("chat/a b.jpg");
    const link = await s3.signedUrl("chat/a b.jpg", 300);
    assert.equal(calls[0]!.url, "https://fsn1.your-objectstorage.com/liefero-media/chat/a%20b.jpg");
    assert.equal(calls[0]!.init.method, "PUT");
    const headers = calls[0]!.init.headers as Record<string, string>;
    assert.match(headers.Authorization!, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-central\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
    assert.equal(calls[1]!.init.method, "DELETE");
    assert.match(link, /^https:\/\/fsn1\.your-objectstorage\.com\/liefero-media\/chat\/a%20b\.jpg\?X-Amz-Algorithm=AWS4-HMAC-SHA256&.*X-Amz-Expires=300&.*X-Amz-Signature=[0-9a-f]{64}$/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// --- One shop declines --------------------------------------------------------------

async function twoShopOrder(creditCents: number) {
  const kitchen = await createStore(`${suffix}-k${Math.random().toString(36).slice(2, 6)}`);
  const kitchenStaff = await prisma.merchantStaff.create({
    data: { merchantId: kitchen.merchantId, email: `k-${suffix}-${Math.random().toString(36).slice(2, 8)}@example.invalid`, passwordHash: "!", role: "OWNER" },
  });
  const grocer = await createNeighbour(kitchen, `${suffix}-${Math.random().toString(36).slice(2, 6)}`, 0.7);
  const c = await createCustomer(app, suffix);
  if (creditCents > 0) await prisma.$transaction((tx) => grantCredit(tx, { userId: c.userId, amount: creditCents, reason: "TOPUP" }));
  await c.call("POST", "/v1/cart/items", { productId: kitchen.productId, quantity: 2 });
  await c.call("POST", "/v1/cart/items", { productId: grocer.productId, quantity: 4, addToSameDelivery: true });
  const placed = await c.call("POST", "/v1/checkout", { addressId: c.addressId, useCredit: creditCents > 0 });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const auth = await c.call("POST", "/v1/payments/authorise", { orderId: placed.body.orderId });
  if (auth.body.requiresAction) await c.call("POST", `/v1/payments/${auth.body.paymentId}/confirm`, {});
  const as = (staffId: string, merchantId: string) => {
    const token = app.jwt.sign({ sub: staffId, actor: "MERCHANT", merchantId });
    return (url: string, payload: unknown = {}) =>
      app.inject({ method: "POST", url, payload: payload as never, headers: { authorization: `Bearer ${token}` } });
  };
  return { c, orderId: placed.body.orderId as string, kitchen: as(kitchenStaff.id, kitchen.merchantId), grocer: as(grocer.staffId, grocer.merchantId), grocerId: grocer.merchantId };
}

test("two-shop order: one shop declining removes only its part, re-prices, and returns surplus credit", { skip: !enabled }, async () => {
  const { c, orderId, kitchen, grocer, grocerId } = await twoShopOrder(10_000);
  const before = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
  const balanceBefore = (await balances(c.userId)).creditBalance;
  assert.equal(before.grandTotal, 0, "fully paid with credit");

  assert.equal((await kitchen(`/v1/merchant/orders/${orderId}/accept`)).statusCode, 200);
  const declined = await grocer(`/v1/merchant/orders/${orderId}/reject`, { reason: "OUT_OF_STOCK" });
  assert.equal(declined.statusCode, 200, declined.body);
  assert.equal(declined.json().partial, true);
  assert.equal(declined.json().status, "PREPARING", "the remaining shop had accepted, so the order moves on");

  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
  assert.equal(order.status, "PREPARING");
  assert.ok(order.items.filter((i) => i.merchantId === grocerId).every((i) => i.quantity === 0));
  assert.equal(order.deliveryFee, before.deliveryFee - 149, "the extra pickup fee goes");
  assert.ok(order.serviceFee <= before.serviceFee, "fees never go up");

  // The credit that paid for the declined goods is back in the wallet.
  const returned = before.creditApplied - order.creditApplied;
  assert.ok(returned > 0);
  assert.equal((await balances(c.userId)).creditBalance, balanceBefore + returned);

  // Invoices still add up to exactly what is charged.
  const split = order.invoiceSplit as { merchants: { goodsGross: number }[]; platform: { feesGross: number } };
  assert.equal(split.merchants.length, 1);
  assert.equal(split.merchants[0]!.goodsGross + split.platform.feesGross, order.grandTotal + order.creditApplied - order.tipAmount);

  // The declining shop no longer sees it and cannot act on it.
  assert.equal((await grocer(`/v1/merchant/orders/${orderId}/accept`)).statusCode, 404);
  assert.equal((await grocer(`/v1/merchant/orders/${orderId}/ready`)).statusCode, 404);
  const grocerLine = order.items.find((i) => i.merchantId === grocerId)!;
  assert.equal((await grocer(`/v1/orders/${orderId}/items/${grocerLine.id}/unavailable`)).statusCode, 403);
  // Nor can the remaining shop swap a declined line back in.
  const swapBack = await kitchen(`/v1/orders/${orderId}/substitutions`, { orderItemId: grocerLine.id, replacementProductId: null });
  assert.equal(swapBack.statusCode, 400);
  assert.equal(swapBack.json().error.code, "ITEM_REMOVED", swapBack.body);
});

test("two-shop order: when the last shop declines too, the whole order is rejected and released", { skip: !enabled }, async () => {
  const { orderId, kitchen, grocer } = await twoShopOrder(0);
  assert.equal((await grocer(`/v1/merchant/orders/${orderId}/reject`, { reason: "TOO_BUSY" })).json().partial, true);
  const last = await kitchen(`/v1/merchant/orders/${orderId}/reject`, { reason: "CLOSING" });
  assert.equal(last.statusCode, 200, last.body);
  assert.equal(last.json().status, "REJECTED");
  const payments = await prisma.payment.findMany({ where: { orderId } });
  assert.ok(payments.every((p) => p.status === "VOIDED"), JSON.stringify(payments.map((p) => p.status)));
});

test("two-shop order: a shop that already accepted cannot quietly drop out", { skip: !enabled }, async () => {
  const { orderId, grocer } = await twoShopOrder(0);
  assert.equal((await grocer(`/v1/merchant/orders/${orderId}/accept`)).statusCode, 200);
  const late = await grocer(`/v1/merchant/orders/${orderId}/reject`, { reason: "OUT_OF_STOCK" });
  assert.equal(late.statusCode, 409);
});

test("two-shop order: each shop handles only its own lines, and only while the goods are at the shops", { skip: !enabled }, async () => {
  const { orderId, kitchen, grocer, grocerId } = await twoShopOrder(0);
  assert.equal((await kitchen(`/v1/merchant/orders/${orderId}/accept`)).statusCode, 200);
  assert.equal((await grocer(`/v1/merchant/orders/${orderId}/accept`)).statusCode, 200);
  const items = await prisma.orderItem.findMany({ where: { orderId } });
  const grocerLine = items.find((i) => i.merchantId === grocerId)!;
  const kitchenLine = items.find((i) => i.merchantId !== grocerId)!;

  // The second shop is not the shop the order is filed under, and still
  // speaks for its own goods.
  const own = await grocer(`/v1/orders/${orderId}/items/${grocerLine.id}/unavailable`);
  assert.equal(own.statusCode, 200, own.body);
  assert.equal((await grocer(`/v1/orders/${orderId}/items/${kitchenLine.id}/unavailable`)).statusCode, 403);

  await prisma.order.update({ where: { id: orderId }, data: { status: "DELIVERED" } });
  const late = await kitchen(`/v1/orders/${orderId}/items/${kitchenLine.id}/unavailable`);
  assert.equal(late.statusCode, 400, "no re-pricing once the goods have left");
});
