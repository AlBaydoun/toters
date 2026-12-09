import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../lib/prisma.js";
import { buildServer } from "../server.js";
import { grantCredit } from "../lib/ledger.js";
import { captureForDelivery } from "../lib/settlement.js";
import { refundOrder } from "../modules/payments.js";
import { awardCashback } from "../modules/cashback.js";
import { createStore, createCustomer, balances } from "./fixtures.js";

/**
 * Wallet credit on group orders. The rule every test checks: whatever anyone
 * puts in, card or credit, comes back only to them.
 */

const enabled = Boolean(process.env.DATABASE_URL);
const suffix = `gc-${Date.now().toString(36)}`;
type App = Awaited<ReturnType<typeof buildServer>>;
type Customer = Awaited<ReturnType<typeof createCustomer>>;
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

const topUp = (userId: string, amount: number) =>
  prisma.$transaction((tx) => grantCredit(tx, { userId, amount, reason: "TOPUP" }));
const credit = async (c: Customer) => (await balances(c.userId)).creditBalance;

async function confirm(guest: Customer, groupId: string, useCredit: boolean) {
  const first = await guest.call("POST", `/v1/group-orders/${groupId}/confirm`, { useCredit });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  if (first.body.requiresAction) {
    const second = await guest.call("POST", `/v1/group-orders/${groupId}/confirm`, { actionCompleted: true });
    assert.equal(second.status, 200, JSON.stringify(second.body));
  }
}

/** Host (card), Ada (credit covers it all), Ben (a little credit, the rest by card). */
async function lockedGroup() {
  const host = await createCustomer(app, suffix);
  const ada = await createCustomer(app, suffix);
  const ben = await createCustomer(app, suffix);
  await topUp(ada.userId, 20_000);
  await topUp(ben.userId, 300);

  const created = await host.call("POST", "/v1/group-orders", { merchantId: store.merchantId, addressId: host.addressId });
  assert.equal(created.status, 201);
  const id = created.body.id as string;
  for (const g of [ada, ben]) assert.equal((await g.call("POST", "/v1/group-orders/join", { code: created.body.joinCode })).status, 200);
  await host.call("PUT", `/v1/group-orders/${id}/items`, { items: [{ productId: store.productId, quantity: 1 }] });
  await ada.call("PUT", `/v1/group-orders/${id}/items`, { items: [{ productId: store.productId, quantity: 2 }] });
  await ben.call("PUT", `/v1/group-orders/${id}/items`, { items: [{ productId: store.productId, quantity: 2 }] });
  assert.equal((await host.call("POST", `/v1/group-orders/${id}/lock`, {})).status, 200);
  return { id, host, ada, ben };
}

async function placedGroup() {
  const g = await lockedGroup();
  await confirm(g.ada, g.id, true);
  await confirm(g.ben, g.id, true);
  const placed = await g.host.call("POST", `/v1/group-orders/${g.id}/place`, {});
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const order = await prisma.order.findUniqueOrThrow({ where: { id: placed.body.orderId }, include: { payments: true } });
  const participants = await prisma.groupParticipant.findMany({ where: { groupOrderId: g.id } });
  const pid = (c: Customer) => participants.find((p) => p.userId === c.userId)!.id;
  const shareOf = (c: Customer) => (placed.body.shares as { participantId: string; amount: number; credit: number }[])
    .find((s) => s.participantId === pid(c))!;
  return { ...g, order, pid, shareOf, placed: placed.body };
}

test("group credit: each pays from their own wallet, holds cover only the rest, and it all sums", { skip: !enabled }, async () => {
  const { order, host, ada, ben, pid, shareOf, placed } = await placedGroup();

  // Ada's credit covers her whole share: no card hold at all.
  assert.equal(shareOf(ada).credit, shareOf(ada).amount);
  assert.equal(order.payments.filter((p) => (p.providerPayload as { groupParticipantId?: string }).groupParticipantId === pid(ada)).length, 0);
  // Ben put in 300; his card holds the rest.
  assert.equal(shareOf(ben).credit, 300);
  const benHold = order.payments.find((p) => (p.providerPayload as { groupParticipantId?: string }).groupParticipantId === pid(ben))!;
  assert.equal(benHold.authorisedAmount, shareOf(ben).amount - 300);
  // The host used none.
  assert.equal(shareOf(host).credit, 0);

  assert.equal(await credit(ada), 20_000 - shareOf(ada).amount);
  assert.equal(await credit(ben), 0);
  assert.equal(order.creditApplied, shareOf(ada).amount + 300);
  assert.equal(placed.grandTotal, order.grandTotal);
  const held = order.payments.reduce((s, p) => s + p.authorisedAmount, 0);
  assert.equal(held + order.creditApplied, shareOf(host).amount + shareOf(ada).amount + shareOf(ben).amount, "to the cent");
});

test("group credit: cancelling returns each person's credit to their own wallet, not the host's", { skip: !enabled }, async () => {
  const { order, host, ada, ben } = await placedGroup();
  const hostBefore = await credit(host);

  const cancelled = await host.call("POST", `/v1/orders/${order.id}/cancel`, {});
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));

  assert.equal(await credit(ada), 20_000);
  assert.equal(await credit(ben), 300);
  assert.equal(await credit(host), hostBefore, "the host gains nothing from the guests' wallets");
  const payments = await prisma.payment.findMany({ where: { orderId: order.id } });
  assert.ok(payments.every((p) => p.status === "VOIDED"), JSON.stringify(payments.map((p) => p.status)));
});

test("group credit: a cheaper final total returns unused credit to whoever spent it; refunds follow the same rule", { skip: !enabled }, async () => {
  const { order, host, ada, ben, shareOf } = await placedGroup();
  const shares = [shareOf(host).amount, shareOf(ada).amount, shareOf(ben).amount];
  const fullTotal = shares.reduce((a, b) => a + b, 0);

  // Substitutions took the order down to half. On a group order nothing is
  // returned while re-pricing; delivery settles each person.
  const goods = Math.floor(fullTotal / 2);
  const creditApplied = Math.min(order.creditApplied, goods);
  await prisma.order.update({
    where: { id: order.id },
    data: { status: "DELIVERED", deliveredAt: new Date(), creditApplied, grandTotal: goods - creditApplied },
  });
  const adaBefore = await credit(ada);
  const result = await captureForDelivery(await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: { payments: true } }));
  assert.equal(result.requiresNewAuthorisation, false);

  const payments = await prisma.payment.findMany({ where: { orderId: order.id } });
  assert.ok(payments.every((p) => p.capturedAmount <= p.authorisedAmount));
  const adaReturned = (await credit(ada)) - adaBefore;
  const benReturned = await credit(ben);
  // Ada owes about half her share now, from credit; the other half is back.
  assert.ok(Math.abs(adaReturned - shareOf(ada).amount / 2) <= 1, `Ada got back ${adaReturned}`);
  // Ben's half share is still more than his 300, so his credit stays spent.
  assert.equal(benReturned, 0);
  const keptCredit = shareOf(ada).amount - adaReturned + 300;
  assert.equal(result.captured + keptCredit, goods, "card plus credit kept is the final total, to the cent");

  // Cashback is earned on money paid, and the host only paid their own share.
  const award = await awardCashback(order.id);
  const row = await prisma.cashbackAward.findUnique({ where: { orderId: order.id } });
  if (award) {
    assert.equal(row!.userId, host.userId);
    assert.ok(row!.eligibleBase <= shareOf(host).amount, `base ${row!.eligibleBase} vs host share ${shareOf(host).amount}`);
  }

  // A refund as credit is split by what each paid, into each one's own wallet.
  const before = { host: await credit(host), ada: await credit(ada), ben: await credit(ben) };
  const refund = await refundOrder({ orderId: order.id, amount: 300, reason: "REFUND_GROCERY_ISSUE", asCredit: true });
  const gained = { host: (await credit(host)) - before.host, ada: (await credit(ada)) - before.ada, ben: (await credit(ben)) - before.ben };
  // The host's cashback on the refunded goods is taken back from the host, and
  // only for the host's own part of the refund.
  assert.equal(gained.host + gained.ada + gained.ben, 300 - refund.cashbackReversed);
  if (row) {
    const hostPart = gained.host + refund.cashbackReversed;
    assert.ok(refund.cashbackReversed <= Math.ceil((row.amount * hostPart) / row.eligibleBase),
      `reversed ${refund.cashbackReversed} for a host part of ${hostPart}`);
  }
  assert.ok(gained.ada > 0 && gained.ben > 0 && gained.host > 0, JSON.stringify(gained));

  // And to the cards that paid, never beyond what each card was charged.
  await refundOrder({ orderId: order.id, amount: 200, reason: "GOODWILL", asCredit: false });
  const after = await prisma.payment.findMany({ where: { orderId: order.id } });
  assert.equal(after.reduce((s, p) => s + p.refundedAmount, 0), 200);
  assert.ok(after.every((p) => p.refundedAmount <= p.capturedAmount));
});

test("group credit: a guest who spent their credit elsewhere confirms again, with a fresh hold", { skip: !enabled }, async () => {
  const { id, host, ada, ben } = await lockedGroup();
  await confirm(ada, id, true);
  await confirm(ben, id, true);

  // Ada spends her balance on something else before the host places.
  await prisma.user.update({ where: { id: ada.userId }, data: { creditBalance: 0, purchasedBalance: 0, grantedBalance: 0 } });
  const refused = await host.call("POST", `/v1/group-orders/${id}/place`, {});
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, "CREDIT_CHANGED");
  const adaRow = await prisma.groupParticipant.findFirstOrThrow({ where: { groupOrderId: id, userId: ada.userId } });
  assert.equal(adaRow.status, "JOINED");
  assert.equal(adaRow.creditReserved, 0);
  assert.equal(await prisma.order.count({ where: { userId: host.userId } }), 0, "no order left behind");

  // She pays by card this time; the order goes through.
  await confirm(ada, id, false);
  const placed = await host.call("POST", `/v1/group-orders/${id}/place`, {});
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
});
