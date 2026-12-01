import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { multiStore } from "@liefero/shared";
import { prisma } from "../lib/prisma.js";
import { buildServer } from "../server.js";
import { createStore, createNeighbour, createCustomer } from "./fixtures.js";

/**
 * Multi-store baskets: two nearby shops, one delivery, an invoice per seller,
 * and each shop seeing and progressing only its own part.
 */

const enabled = Boolean(process.env.DATABASE_URL);
const suffix = `ms-${Date.now().toString(36)}`;
type App = Awaited<ReturnType<typeof buildServer>>;
let app: App;

before(async () => {
  if (enabled) app = await buildServer();
});
after(async () => {
  if (!enabled) return;
  await app.close();
  await prisma.$disconnect();
});

test("multi-store: opt-in, nearby only, one delivery with an invoice per seller", { skip: !enabled }, async () => {
  const kitchen = await createStore(suffix);
  const kitchenStaff = await prisma.merchantStaff.create({
    data: { merchantId: kitchen.merchantId, email: `chef-${suffix}@example.invalid`, passwordHash: "x", role: "OWNER" },
  });
  const grocer = await createNeighbour(kitchen, suffix, 0.8);
  const farAway = await createNeighbour(kitchen, suffix, 3);
  const c = await createCustomer(app, suffix);

  assert.equal((await c.call("POST", "/v1/cart/items", { productId: kitchen.productId, quantity: 2 })).status, 200);

  // Not without asking: a second store costs an extra pickup.
  const asked = await c.call("POST", "/v1/cart/items", { productId: grocer.productId, quantity: 1 });
  assert.equal(asked.status, 400);
  assert.equal(asked.body.error.code, "MERCHANT_MISMATCH");
  assert.equal(asked.body.error.details.multiStoreEligible, true);
  assert.equal(asked.body.error.details.multiStoreFee, multiStore.EXTRA_PICKUP_FEE);

  const far = await c.call("POST", "/v1/cart/items", { productId: farAway.productId, quantity: 1, addToSameDelivery: true });
  assert.equal(far.status, 400);
  assert.equal(far.body.error.details.reason, "STORES_TOO_FAR_APART");

  const added = await c.call("POST", "/v1/cart/items", { productId: grocer.productId, quantity: 1, addToSameDelivery: true });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal((added.body.merchantIds as string[]).length, 2);

  // Compare against the same basket from one store, to see the pickup fee.
  const quote = await c.call("POST", "/v1/checkout/quote", { addressId: c.addressId });
  assert.equal(quote.status, 200, JSON.stringify(quote.body));

  const placed = await c.call("POST", "/v1/checkout", { addressId: c.addressId });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const order = await prisma.order.findUniqueOrThrow({
    where: { id: placed.body.orderId },
    include: { items: true, fulfilments: true },
  });
  assert.equal(order.multiStore, true);
  assert.equal(order.fulfilments.length, 2);
  assert.deepEqual(
    new Set(order.items.map((i) => i.merchantId)),
    new Set([kitchen.merchantId, grocer.merchantId]),
    "every line knows which shop it comes from",
  );

  // One invoice per seller for its own goods, one from Liefero for the fees.
  const invoices = order.invoiceSplit as unknown as multiStore.Invoices;
  assert.equal(invoices.merchants.length, 2);
  const goods = invoices.merchants.reduce((s, m) => s + m.goodsGross, 0);
  assert.equal(goods + invoices.platform.feesGross, order.grandTotal, "the invoices add up to what was charged");
  assert.equal(invoices.platform.feesGross, order.deliveryFee + order.serviceFee);

  // Pay, so the order reaches the shops.
  assert.equal((await c.call("POST", "/v1/payments/authorise", { orderId: order.id })).status, 200);

  const asStore = (staffId: string, merchantId: string) => {
    const token = app.jwt.sign({ sub: staffId, actor: "MERCHANT", merchantId });
    return (method: "GET" | "POST", url: string) =>
      app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload: method === "POST" ? {} : undefined })
        .then((r) => ({ status: r.statusCode, body: r.json() as any }));
  };
  const kitchenApi = asStore(kitchenStaff.id, kitchen.merchantId);
  const grocerApi = asStore(grocer.staffId, grocer.merchantId);

  // Each shop sees only its own lines and its own goods total.
  const grocerView = (await grocerApi("GET", "/v1/merchant/orders")).body as any[];
  const mine = grocerView.find((o) => o.id === order.id);
  assert.ok(mine, "the second shop sees the order");
  assert.equal(mine.items.length, 1);
  assert.equal(mine.items[0].name, "Hafermilch");
  assert.equal(mine.itemsSubtotal, 249);

  // Preparing starts only once both have accepted.
  const first = await kitchenApi("POST", `/v1/merchant/orders/${order.id}/accept`);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.status, "AWAITING_MERCHANT");
  assert.equal(first.body.waitingFor, 1);
  const second = await grocerApi("POST", `/v1/merchant/orders/${order.id}/accept`);
  assert.equal(second.body.status, "PREPARING");

  // Both press "ready" at the same moment: the order advances exactly once.
  const both = await Promise.all([
    kitchenApi("POST", `/v1/merchant/orders/${order.id}/ready`),
    grocerApi("POST", `/v1/merchant/orders/${order.id}/ready`),
  ]);
  assert.ok(both.every((r) => r.status === 200), JSON.stringify(both.map((r) => r.body)));
  const after = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
  assert.equal(after.status, "AWAITING_COURIER");
  assert.equal(
    await prisma.orderEvent.count({ where: { orderId: order.id, status: "AWAITING_COURIER" } }),
    1,
  );

  // The generic transition cannot skip a store's part.
  const kitchenToken = app.jwt.sign({ sub: kitchenStaff.id, actor: "MERCHANT", merchantId: kitchen.merchantId });
  const skip = await app.inject({
    method: "POST", url: `/v1/orders/${order.id}/transition`,
    headers: { authorization: `Bearer ${kitchenToken}` }, payload: { to: "OUT_FOR_DELIVERY" },
  });
  assert.notEqual(skip.statusCode, 200);
});
