import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { recurring as rec, referral as refRules } from "@liefero/shared";
import { prisma } from "../lib/prisma.js";
import { buildServer } from "../server.js";
import { FAKE_DECLINED_METHOD } from "../lib/psp.js";
import { captureAcross } from "../lib/settlement.js";
import { qualifyReferral, runReferralPayouts } from "../modules/referrals.js";
import { runRecurringOrders } from "../modules/recurring.js";
import { createStore, createCustomer, balances } from "./fixtures.js";

/**
 * Referrals, recurring orders and group orders, end to end against Postgres.
 */

const enabled = Boolean(process.env.DATABASE_URL);
const suffix = `prod-${Date.now().toString(36)}`;
type App = Awaited<ReturnType<typeof buildServer>>;
let app: App;
let store: Awaited<ReturnType<typeof createStore>>;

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

let ref = 0;
async function delivered(userId: string, addressId: string, itemsSubtotal: number, deliveredAt = new Date()) {
  return prisma.order.create({
    data: {
      reference: `LF-${suffix}-${++ref}`, status: "DELIVERED", userId, merchantId: store.merchantId, addressId,
      itemsSubtotal, grandTotal: itemsSubtotal + 349, deliveryFee: 349, serviceFee: 0, vatBreakdown: [],
      deliveredAt, placedAt: deliveredAt,
    },
  });
}

// ---------------------------------------------------------------------------
// Referrals
// ---------------------------------------------------------------------------

test("referral: rewards only a real first order, and pays the referrer once after the hold", { skip: !enabled }, async () => {
  const referrer = await createCustomer(app, suffix);
  const friend = await createCustomer(app, suffix, undefined, { fresh: true });

  const mine = await referrer.call("GET", "/v1/me/referral");
  assert.equal(mine.status, 200);
  const code = mine.body.code as string;
  assert.ok(refRules.isValidReferralCode(code));
  assert.equal((await referrer.call("GET", "/v1/me/referral")).body.code, code, "a code is issued once");

  assert.equal((await referrer.call("POST", "/v1/me/referral/apply", { code })).status, 400, "no self-referral");
  assert.equal((await friend.call("POST", "/v1/me/referral/apply", { code: code.toLowerCase() })).status, 201);
  assert.equal((await friend.call("POST", "/v1/me/referral/apply", { code })).status, 409, "only once");

  // Nothing at signup: an account that never orders earns nothing.
  assert.equal((await balances(friend.userId)).grantedBalance, 0);

  const small = await delivered(friend.userId, friend.addressId, refRules.QUALIFYING_ORDER_MIN - 1);
  assert.equal(await qualifyReferral(small.id), null, "below the minimum does not qualify");

  const real = await delivered(friend.userId, friend.addressId, 2500);
  const qualified = await qualifyReferral(real.id);
  assert.equal(qualified?.refereeRewarded, true, JSON.stringify(qualified));
  assert.equal(await qualifyReferral(real.id), null, "a replayed delivery event rewards nothing more");
  assert.equal((await balances(friend.userId)).grantedBalance, refRules.REFEREE_REWARD);

  // The referrer waits out the hold…
  const early = await runReferralPayouts(new Date(Date.now() + 2 * 86_400_000));
  assert.equal((await balances(referrer.userId)).grantedBalance, 0);
  assert.ok(early.waiting >= 1);

  // …then is paid exactly once.
  const later = new Date(Date.now() + (refRules.REFERRER_HOLD_DAYS + 1) * 86_400_000);
  await runReferralPayouts(later);
  await runReferralPayouts(later);
  const after = await balances(referrer.userId);
  assert.equal(after.grantedBalance, refRules.REFERRER_REWARD);
  assert.equal(after.purchasedBalance, 0, "referral credit is never withdrawable");
});

test("referral: a refunded qualifying order pays the referrer nothing", { skip: !enabled }, async () => {
  const referrer = await createCustomer(app, suffix);
  const friend = await createCustomer(app, suffix, undefined, { fresh: true });
  const code = (await referrer.call("GET", "/v1/me/referral")).body.code as string;
  await friend.call("POST", "/v1/me/referral/apply", { code });

  const order = await delivered(friend.userId, friend.addressId, 3000);
  await qualifyReferral(order.id);
  await prisma.payment.create({
    data: { orderId: order.id, status: "PARTIALLY_REFUNDED", authorisedAmount: 3349, capturedAmount: 3349, refundedAmount: 1000 },
  });

  await runReferralPayouts(new Date(Date.now() + (refRules.REFERRER_HOLD_DAYS + 1) * 86_400_000));
  assert.equal((await balances(referrer.userId)).grantedBalance, 0);
  const row = await prisma.referral.findUniqueOrThrow({ where: { refereeId: friend.userId } });
  assert.equal(row.rejectReason, "QUALIFYING_ORDER_REFUNDED");
});

// ---------------------------------------------------------------------------
// Recurring orders
// ---------------------------------------------------------------------------

async function scheduleFor(c: Awaited<ReturnType<typeof createCustomer>>, priceCeiling: number) {
  return c.call("POST", "/v1/me/recurring", {
    merchantId: store.merchantId,
    addressId: c.addressId,
    frequency: "WEEKLY",
    weekday: 1,
    localTime: "18:00",
    priceCeiling,
    items: [{ productId: store.productId, quantity: 2 }],
  });
}

test("recurring: the ceiling must cover today's price; runs land at 18:00 Berlin time", { skip: !enabled }, async () => {
  const c = await createCustomer(app, suffix);
  const low = await scheduleFor(c, 100);
  assert.equal(low.status, 400);
  assert.equal(low.body.error.code, "CEILING_BELOW_PRICE");

  const ok = await scheduleFor(c, 5000);
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const local = rec.toLocal(new Date(ok.body.nextRunAt).getTime());
  assert.equal(`${local.hour}:${local.minute}`, "18:0");

  const list = await c.call("GET", "/v1/me/recurring");
  assert.equal(list.body[0].upcoming.length, 4);
  for (const iso of list.body[0].upcoming as string[]) {
    const l = rec.toLocal(new Date(iso).getTime());
    assert.equal(l.hour, 18, `every occurrence at 18:00 local, DST or not: ${iso}`);
  }
});

test("recurring: a due run places one authorised order and leaves the cart alone", { skip: !enabled }, async () => {
  const c = await createCustomer(app, suffix);
  // Something half-chosen in the cart, which the run must not touch.
  await c.call("POST", "/v1/cart/items", { productId: store.productId, quantity: 1 });

  const created = await scheduleFor(c, 5000);
  const runAt = new Date(new Date(created.body.nextRunAt).getTime() + 60_000);
  // Other tests' schedules may come due at the same instant, so assert on this
  // customer's own orders rather than on the tick's totals.
  await runRecurringOrders(runAt);
  await runRecurringOrders(runAt);

  const orders = await prisma.order.findMany({ where: { userId: c.userId }, include: { payments: true } });
  assert.equal(orders.length, 1, "an overlapping tick cannot place the same occurrence twice");
  assert.equal(orders[0]!.status, "AWAITING_MERCHANT");
  assert.equal(orders[0]!.payments[0]!.status, "AUTHORISED");

  const cart = await c.call("GET", "/v1/cart");
  assert.equal((cart.body.items as unknown[]).length, 1, "the customer's cart is untouched");

  const row = await prisma.recurringOrder.findUniqueOrThrow({ where: { id: created.body.id } });
  assert.ok(row.nextRunAt! > runAt, "the schedule moved on to next week");
});

test("recurring: above the ceiling it asks instead of charging; two declines pause it", { skip: !enabled }, async () => {
  const c = await createCustomer(app, suffix, FAKE_DECLINED_METHOD);
  const created = await scheduleFor(c, 5000);
  const id = created.body.id as string;

  // Prices went up past the agreed limit.
  await prisma.recurringOrder.update({ where: { id }, data: { priceCeiling: 500 } });
  const dueAt = async () => (await prisma.recurringOrder.findUniqueOrThrow({ where: { id } })).nextRunAt!;
  const tick = async () => runRecurringOrders(new Date((await dueAt()).getTime() + 60_000));

  await tick();
  assert.equal(await prisma.order.count({ where: { userId: c.userId } }), 0, "nothing charged above the ceiling");
  assert.equal((await prisma.recurringOrder.findUniqueOrThrow({ where: { id } })).consecutiveFailures, 0);

  // Back within the limit, but the card declines — twice.
  await prisma.recurringOrder.update({ where: { id }, data: { priceCeiling: 5000 } });
  await tick();
  await tick();
  const row = await prisma.recurringOrder.findUniqueOrThrow({ where: { id } });
  assert.equal(row.consecutiveFailures, 2);
  const declined = await prisma.order.findMany({ where: { userId: c.userId } });
  assert.equal(declined.length, 2);
  assert.ok(declined.every((o) => o.status === "CANCELLED"), "failed runs leave no pending orders behind");

  await tick();
  assert.equal((await prisma.recurringOrder.findUniqueOrThrow({ where: { id } })).status, "PAUSED");
  assert.equal(await prisma.order.count({ where: { userId: c.userId } }), 2, "a paused schedule places nothing");
});

// ---------------------------------------------------------------------------
// Group orders
// ---------------------------------------------------------------------------

test("group order: each pays their own share, the shares sum to the order, delivery splits by share", { skip: !enabled }, async () => {
  const host = await createCustomer(app, suffix);
  const guest = await createCustomer(app, suffix);

  const created = await host.call("POST", "/v1/group-orders", { merchantId: store.merchantId, addressId: host.addressId });
  assert.equal(created.status, 201);
  const id = created.body.id as string;
  assert.equal((await guest.call("POST", "/v1/group-orders/join", { code: created.body.joinCode })).status, 200);

  await host.call("PUT", `/v1/group-orders/${id}/items`, { items: [{ productId: store.productId, quantity: 1 }] });
  await guest.call("PUT", `/v1/group-orders/${id}/items`, { items: [{ productId: store.productId, quantity: 3 }] });

  const locked = await host.call("POST", `/v1/group-orders/${id}/lock`, {});
  assert.equal(locked.status, 200, JSON.stringify(locked.body));
  assert.equal((await guest.call("PUT", `/v1/group-orders/${id}/items`, { items: [] })).status, 409, "locked means locked");

  await confirmShare(guest, id);

  const placed = await host.call("POST", `/v1/group-orders/${id}/place`, {});
  assert.equal(placed.status, 201, JSON.stringify(placed.body));

  const order = await prisma.order.findUniqueOrThrow({ where: { id: placed.body.orderId }, include: { payments: true } });
  assert.equal(order.status, "AWAITING_MERCHANT");
  assert.equal(order.payments.length, 2);
  const sum = order.payments.reduce((s, p) => s + p.authorisedAmount, 0);
  assert.equal(sum, order.grandTotal, "shares sum to the order, to the cent");

  // The guest ordered three times as much, so pays more of the delivery too.
  const shares = placed.body.shares as { participantId: string; amount: number }[];
  assert.ok(shares[1]!.amount > shares[0]!.amount * 2);

  const capture = await captureAcross(order.payments, order.grandTotal, "test-delivery");
  assert.equal(capture.captured, order.grandTotal);
  const after = await prisma.payment.findMany({ where: { orderId: order.id }, orderBy: { authorisedAmount: "asc" } });
  assert.deepEqual(after.map((p) => p.capturedAmount), after.map((p) => p.authorisedAmount));
});

test("group order: a guest who never confirms is dropped, and nobody is charged more than they agreed", { skip: !enabled }, async () => {
  const host = await createCustomer(app, suffix);
  const keen = await createCustomer(app, suffix);
  const absent = await createCustomer(app, suffix);

  const { body } = await host.call("POST", "/v1/group-orders", { merchantId: store.merchantId, addressId: host.addressId });
  const id = body.id as string;
  for (const g of [keen, absent]) await g.call("POST", "/v1/group-orders/join", { code: body.joinCode });
  for (const g of [host, keen, absent]) {
    await g.call("PUT", `/v1/group-orders/${id}/items`, { items: [{ productId: store.productId, quantity: 1 }] });
  }

  assert.equal((await host.call("POST", `/v1/group-orders/${id}/lock`, { unpaidPolicy: "DROP_ITEMS" })).status, 200);
  await confirmShare(keen, id);

  // Dropping a third of the basket spreads the delivery fee over fewer people,
  // so the keen guest's share would rise above their hold: refused.
  const refused = await host.call("POST", `/v1/group-orders/${id}/place`, {});
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, "SHARES_INCREASED", JSON.stringify(refused.body));
  assert.equal(await prisma.order.count({ where: { userId: host.userId } }), 0, "no order left behind");

  // The absent guest leaves; the host re-prices and the keen guest re-confirms.
  await host.call("POST", `/v1/group-orders/${id}/unlock`, {});
  await absent.call("DELETE", `/v1/group-orders/${id}/me`);
  await host.call("POST", `/v1/group-orders/${id}/lock`, {});
  await confirmShare(keen, id);
  const placed = await host.call("POST", `/v1/group-orders/${id}/place`, {});
  assert.equal(placed.status, 201, JSON.stringify(placed.body));

  const order = await prisma.order.findUniqueOrThrow({ where: { id: placed.body.orderId }, include: { items: true, payments: true } });
  assert.equal(order.items.reduce((s, i) => s + i.quantity, 0), 2);
  assert.equal(order.payments.reduce((s, p) => s + p.authorisedAmount, 0), order.grandTotal);

  // The host cancels before the kitchen accepts: every hold is released.
  const cancelled = await host.call("POST", `/v1/orders/${order.id}/cancel`, {});
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  const payments = await prisma.payment.findMany({ where: { orderId: order.id } });
  assert.ok(payments.every((p) => p.status === "VOIDED"), JSON.stringify(payments.map((p) => p.status)));
});

/** Authorise a guest's share, completing SCA if the bank asks for it. */
async function confirmShare(guest: Awaited<ReturnType<typeof createCustomer>>, groupId: string) {
  const first = await guest.call("POST", `/v1/group-orders/${groupId}/confirm`, {});
  assert.equal(first.status, 200, JSON.stringify(first.body));
  if (first.body.requiresAction) {
    const second = await guest.call("POST", `/v1/group-orders/${groupId}/confirm`, { actionCompleted: true });
    assert.equal(second.status, 200, JSON.stringify(second.body));
  }
}
