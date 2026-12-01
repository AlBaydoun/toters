import { test } from "node:test";
import assert from "node:assert/strict";
import * as search from "./search.js";
import * as rec from "./recommend.js";
import { validateDropoff } from "./dropoff.js";
import * as support from "./support.js";

// --- search ---------------------------------------------------------------

test("search: umlauts, ß and ae-spellings all find the same product", () => {
  const kaese = { productId: "p1", name: "Gouda Käse jung", description: null, categoryName: "Molkerei", distanceKm: 1 };
  for (const q of ["käse", "kase", "KAESE", "Käse "]) assert.ok(search.relevance(kaese, q) > 0, q);
  const strasse = { productId: "p2", name: "Straßenbrot", description: null, categoryName: null, distanceKm: 1 };
  assert.ok(search.relevance(strasse, "strassen") > 0);
  // The SQL fold maps every character the JS fold does.
  assert.equal(search.FOLD_FROM.length, search.FOLD_TO.length);
  for (let i = 0; i < search.FOLD_FROM.length; i++) {
    assert.equal(search.fold(search.FOLD_FROM[i]!), search.FOLD_TO[i]);
  }
});

test("search: name beats category beats description; distance only breaks ties", () => {
  const items = [
    { productId: "desc", name: "Kuchen", description: "mit Milch", categoryName: "Backwaren", distanceKm: 0.1 },
    { productId: "word", name: "Bio Milch 3,5%", description: null, categoryName: null, distanceKm: 2 },
    { productId: "mid", name: "Buttermilch", description: null, categoryName: null, distanceKm: 0.2 },
    { productId: "start-far", name: "Milchreis", description: null, categoryName: null, distanceKm: 3 },
    { productId: "start-near", name: "Milchbrötchen", description: null, categoryName: null, distanceKm: 1 },
    { productId: "none", name: "Brot", description: null, categoryName: null, distanceKm: 0 },
  ];
  const ranked = search.rankResults(items, "milch").map((r) => r.productId);
  assert.deepEqual(ranked, ["start-near", "start-far", "word", "mid", "desc"]);
});

// --- recommendations -------------------------------------------------------

const DAY = 86_400_000;
const now = Date.parse("2026-12-01T12:00:00Z");

test("recommend: frequent and recent first, once per order, only what is sellable", () => {
  const history = [
    // Bought weekly for a month.
    ...[1, 8, 15, 22].map((d, i) => ({ productId: "milk", merchantId: "m1", orderId: `o${i}`, at: now - d * DAY })),
    // Three in one basket: still one decision.
    { productId: "beer", merchantId: "m1", orderId: "o9", at: now - 2 * DAY },
    { productId: "beer", merchantId: "m1", orderId: "o9", at: now - 2 * DAY },
    { productId: "beer", merchantId: "m1", orderId: "o9", at: now - 2 * DAY },
    // A year ago, every week: faded.
    ...Array.from({ length: 10 }, (_, i) => ({ productId: "old", merchantId: "m1", orderId: `y${i}`, at: now - (360 + i) * DAY })),
    { productId: "gone", merchantId: "m1", orderId: "o1", at: now - DAY },
  ];
  const available = ["milk", "beer", "old", "popular"].map((productId) => ({ productId, merchantId: "m1" }));
  const r = rec.recommend({
    history, available, now, personalised: true,
    popularity: [{ productId: "popular", merchantId: "m1", orders: 40 }, { productId: "milk", merchantId: "m1", orders: 90 }],
  });
  assert.deepEqual(r.orderAgain.map((x) => x.productId), ["milk", "beer", "old"]);
  assert.deepEqual(r.orderAgain[1]!.reason, { kind: "ORDERED_BEFORE", times: 1 });
  assert.ok(!r.orderAgain.some((x) => x.productId === "gone"), "unavailable items are never recommended");
  // Popular leaves out what they already buy.
  assert.deepEqual(r.popularNearby.map((x) => x.productId), ["popular"]);
});

test("recommend: with personalisation off, nothing about the person is used", () => {
  const r = rec.recommend({
    history: [{ productId: "milk", merchantId: "m1", orderId: "o1", at: now - DAY }],
    available: [{ productId: "milk", merchantId: "m1" }],
    popularity: [{ productId: "milk", merchantId: "m1", orders: 5 }],
    personalised: false,
    now,
  });
  assert.equal(r.orderAgain.length, 0);
  assert.equal(r.yourStores.length, 0);
  assert.deepEqual(r.popularNearby.map((x) => x.productId), ["milk"], "not filtered by their own history either");
});

// --- delivery instructions ------------------------------------------------

test("dropoff: age-restricted and cash orders must be handed over", () => {
  const base = { note: null, requiredAge: null, cashPayment: false };
  assert.deepEqual(validateDropoff({ ...base, options: ["DONT_RING", "LEAVE_AT_DOOR"] }), {
    ok: true, options: ["LEAVE_AT_DOOR", "DONT_RING"],
  });
  assert.deepEqual(validateDropoff({ ...base, requiredAge: 18, options: ["LEAVE_AT_DOOR"] }), {
    ok: false, problem: "AGE_RESTRICTED_NEEDS_HANDOVER",
  });
  assert.deepEqual(validateDropoff({ ...base, cashPayment: true, options: ["LEAVE_AT_DOOR"] }), {
    ok: false, problem: "CASH_NEEDS_HANDOVER",
  });
  assert.equal(validateDropoff({ ...base, options: ["RING_BELL", "DONT_RING"] }).ok, false);
  assert.equal(validateDropoff({ ...base, note: "x".repeat(301), options: [] }).ok, false);
});

// --- support claims ---------------------------------------------------------

test("support: claims are priced at what was paid and capped at what was ordered", () => {
  const lines = [
    { orderItemId: "a", quantity: 3, lineTotal: 1000 }, // 333.33 each
    { orderItemId: "b", quantity: 1, lineTotal: 249 },
  ];
  assert.equal(support.claimValue(lines, [{ orderItemId: "a", quantity: 3 }]), 1000, "whole line, no rounding loss");
  assert.equal(support.claimValue(lines, [{ orderItemId: "a", quantity: 1 }]), 333);
  assert.equal(
    support.claimValue(lines, [{ orderItemId: "a", quantity: 2 }, { orderItemId: "a", quantity: 2 }]),
    1000,
    "the same line twice cannot exceed its quantity",
  );
  assert.equal(support.claimValue(lines, [{ orderItemId: "zzz", quantity: 5 }]), 0);
});

test("support: small plausible claims are approved at once; everything else goes to a person", () => {
  const base = {
    kind: "MISSING_ITEM" as const, amount: 300, remedy: "CREDIT" as const,
    recentApproved: 0, riskAllows: true, refundableToPayment: true,
  };
  assert.equal(support.decideClaim(base).kind, "AUTO_APPROVE");
  assert.equal(support.decideClaim({ ...base, kind: "QUALITY" }).kind, "REVIEW");
  assert.equal(support.decideClaim({ ...base, amount: 1501 }).kind, "REVIEW");
  assert.equal(support.decideClaim({ ...base, recentApproved: 2 }).kind, "REVIEW");
  assert.equal(support.decideClaim({ ...base, riskAllows: false }).kind, "REVIEW");
  assert.equal(
    support.decideClaim({ ...base, remedy: "REFUND_TO_PAYMENT", refundableToPayment: false }).kind,
    "REVIEW",
    "a cash order's money refund needs a person",
  );
});
