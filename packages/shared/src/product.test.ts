import { test } from "node:test";
import assert from "node:assert/strict";
import { calculateVat, deliveryTreatmentFor, vatFromGross } from "./vat.js";
import * as sub from "./subscription.js";
import { splitGroupOrder, resolveUnpaid, type Participant } from "./group-order.js";
import * as rec from "./recurring.js";
import * as ref from "./referral.js";
import * as ms from "./multi-store.js";
import type { QuoteLine } from "./pricing.js";

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// VAT supply model
// ---------------------------------------------------------------------------

test("marketplace: delivery is Liefero's own supply at 19%, not apportioned to the food", () => {
  const result = calculateVat({
    lines: [{ gross: 2000, category: "FOOD_REDUCED" }],
    deliveryFee: 349,
    serviceFee: 160,
    depositTotal: 0,
    discountTotal: 0,
    tipAmount: 0,
    deliveryTreatment: "SEPARATE_SUPPLY",
  });

  // The merchant invoices the food at 7%.
  assert.equal(result.bySupplier.goods["700"], vatFromGross(2000, 700));
  assert.equal(result.bySupplier.goods["1900"], undefined);
  // Liefero invoices delivery + service at 19%.
  assert.equal(result.bySupplier.platform["1900"], vatFromGross(509, 1900));
  assert.equal(result.bySupplier.platform["700"], undefined);
});

test("dark store: one seller for goods and delivery, so the fee follows the goods", () => {
  const result = calculateVat({
    lines: [{ gross: 2000, category: "FOOD_REDUCED" }],
    deliveryFee: 349,
    serviceFee: 160,
    depositTotal: 0,
    discountTotal: 0,
    tipAmount: 0,
    deliveryTreatment: "ANCILLARY_TO_GOODS",
  });
  assert.equal(result.breakdown["1900"], undefined);
  assert.equal(result.breakdown["700"], vatFromGross(2509, 700));
  assert.deepEqual(result.bySupplier.platform, {});
});

test("the supply model follows the merchant type", () => {
  assert.equal(deliveryTreatmentFor("DARK_STORE"), "ANCILLARY_TO_GOODS");
  assert.equal(deliveryTreatmentFor("RESTAURANT"), "SEPARATE_SUPPLY");
  assert.equal(deliveryTreatmentFor("GROCERY"), "SEPARATE_SUPPLY");
  // Unknown defaults to the marketplace treatment — the higher rate, so an
  // unrecognised merchant can never under-declare VAT.
  assert.equal(deliveryTreatmentFor(undefined), "SEPARATE_SUPPLY");
});

test("per-supplier VAT always reconciles to the combined breakdown", () => {
  const rand = rng(17);
  for (let i = 0; i < 200; i++) {
    const result = calculateVat({
      lines: [
        { gross: Math.round(rand() * 5000), category: "FOOD_REDUCED" },
        { gross: Math.round(rand() * 3000), category: "BEVERAGE_STANDARD" },
      ],
      deliveryFee: Math.round(rand() * 600),
      serviceFee: Math.round(rand() * 250),
      depositTotal: Math.round(rand() * 200),
      discountTotal: Math.round(rand() * 400),
      tipAmount: 0,
      deliveryTreatment: "SEPARATE_SUPPLY",
    });
    const summed = [...Object.values(result.bySupplier.goods), ...Object.values(result.bySupplier.platform)]
      .reduce((a, b) => a + b, 0);
    assert.equal(summed, result.totalVat, `trial ${i}`);
  }
});

// ---------------------------------------------------------------------------
// Subscription
// ---------------------------------------------------------------------------

const MONTHLY = sub.PLANS.PLUS_MONTHLY!;
const ANNUAL = sub.PLANS.PLUS_ANNUAL!;

test("the shipped plans comply with §309 Nr. 9 BGB, and a non-compliant one is refused", () => {
  sub.assertPlanCompliant(MONTHLY);
  sub.assertPlanCompliant(ANNUAL);
  assert.throws(() => sub.assertPlanCompliant({ ...ANNUAL, initialTermMonths: 36 }), /24 months/);
  assert.throws(
    () => sub.assertPlanCompliant({ ...ANNUAL, renewalTermMonths: 12 as unknown as 1 }),
    /monthly-cancellable/,
  );
});

test("adding months clamps to the end of a short month instead of rolling over", () => {
  const jan31 = new Date("2026-01-31T10:00:00Z");
  assert.equal(sub.addMonths(jan31, 1).toISOString(), "2026-02-28T10:00:00.000Z");
  // Leap year.
  assert.equal(sub.addMonths(new Date("2028-01-31T10:00:00Z"), 1).toISOString(), "2028-02-29T10:00:00.000Z");
  assert.equal(sub.addMonths(jan31, 12).toISOString(), "2027-01-31T10:00:00.000Z");
});

test("the trial is free, then the plan bills at its price", () => {
  const start = new Date("2026-03-01T00:00:00Z");
  const inTrial = sub.currentPeriod(MONTHLY, start, new Date("2026-03-10T00:00:00Z"));
  assert.equal(inTrial.inTrial, true);
  assert.equal(inTrial.price, 0);

  const paid = sub.currentPeriod(MONTHLY, start, new Date("2026-04-15T00:00:00Z"));
  assert.equal(paid.inTrial, false);
  assert.equal(paid.price, MONTHLY.price);
});

test("an annual plan does not silently renew for another year", () => {
  const start = new Date("2026-01-15T00:00:00Z");
  const firstYear = sub.currentPeriod(ANNUAL, start, new Date("2026-08-01T00:00:00Z"));
  assert.equal(firstYear.price, ANNUAL.price);
  assert.equal(firstYear.inInitialTerm, true);

  // After the initial year it must continue only as monthly-cancellable.
  const after = sub.currentPeriod(ANNUAL, start, new Date("2027-02-01T00:00:00Z"));
  assert.equal(after.inInitialTerm, false);
  assert.equal(after.price, ANNUAL.renewalMonthlyPrice);
  const lengthDays = (after.end.getTime() - after.start.getTime()) / 86_400_000;
  assert.ok(lengthDays <= 31, `renewal period ${lengthDays} days`);
});

test("cancelling during the trial ends it at trial end, with nothing ever charged", () => {
  const start = new Date("2026-03-01T00:00:00Z");
  const result = sub.cancel(MONTHLY, start, new Date("2026-03-05T12:00:00Z"));
  assert.equal(result.duringTrial, true);
  assert.equal(result.effectiveAt.toISOString(), sub.timeline(MONTHLY, start).trialEndsAt!.toISOString());
});

test("after the initial term, cancellation takes effect within one month — §309 Nr. 9(b)", () => {
  const start = new Date("2025-01-10T00:00:00Z");
  const rand = rng(3);
  for (let i = 0; i < 100; i++) {
    const received = new Date(Date.UTC(2026, 2, 1) + Math.floor(rand() * 300) * 86_400_000);
    const result = sub.cancel(ANNUAL, start, received);
    const noticeDays = (result.effectiveAt.getTime() - received.getTime()) / 86_400_000;
    assert.ok(noticeDays >= 0 && noticeDays <= 31, `notice ${noticeDays} days`);
  }
});

test("cancelling inside an annual initial term takes effect at its end, not immediately", () => {
  const start = new Date("2026-01-15T00:00:00Z");
  const result = sub.cancel(ANNUAL, start, new Date("2026-05-01T00:00:00Z"));
  // Service continues to the end of what was paid for.
  assert.equal(result.effectiveAt.toISOString(), "2027-01-15T00:00:00.000Z");
});

test("withdrawal without express consent to start immediately refunds in full", () => {
  const start = new Date("2026-06-01T00:00:00Z");
  const result = sub.withdraw(ANNUAL, start, new Date("2026-06-08T00:00:00Z"), 4788, false);
  assert.equal(result.allowed, true);
  assert.equal(result.refund, 4788);
  assert.equal(result.retained, 0);
});

test("withdrawal after express consent retains only the value of service used, pro rata", () => {
  const start = new Date("2026-06-01T00:00:00Z");
  const result = sub.withdraw(ANNUAL, start, new Date("2026-06-08T00:00:00Z"), 4788, true);
  // Seven days of a 365-day year.
  const expected = Math.round(4788 * (7 / 365));
  assert.equal(result.retained, expected);
  assert.equal(result.refund, 4788 - expected);
});

test("the withdrawal right closes after 14 days", () => {
  const start = new Date("2026-06-01T00:00:00Z");
  const result = sub.withdraw(MONTHLY, start, new Date("2026-06-16T00:00:01Z"), 499, true);
  assert.equal(result.allowed, false);
  assert.equal(result.reason, "WITHDRAWAL_PERIOD_EXPIRED");
});

test("the savings report is honest when the subscription did not pay for itself", () => {
  const report = sub.savings(499, [{ deliveryFeeWaived: 349, serviceFeeDiscount: 40, cashbackBoost: 30 }]);
  assert.equal(report.totalSaved, 419);
  assert.equal(report.net, -80);
  assert.equal(report.paysForItself, false);
});

test("the legally required button labels are exact", () => {
  assert.equal(sub.CANCELLATION_BUTTON_LABEL, "Verträge hier kündigen");
  assert.equal(sub.SUBSCRIBE_BUTTON_LABEL, "Zahlungspflichtig abonnieren");
});

// ---------------------------------------------------------------------------
// Group orders
// ---------------------------------------------------------------------------

const line = (id: string, price: number, qty = 1, extra: Partial<QuoteLine> = {}): QuoteLine => ({
  productId: id, name: id, unitPrice: price, quantity: qty, vatCategory: "FOOD_REDUCED", ...extra,
});

const delivery = { baseFee: 349, distanceKm: 2, demandRatio: 1, subtotal: 0, minimumBasket: 1000 };

test("shares sum to the whole order to the cent, across 300 random groups", () => {
  const rand = rng(77);
  for (let trial = 0; trial < 300; trial++) {
    const people = 1 + Math.floor(rand() * 6);
    const participants: Participant[] = Array.from({ length: people }, (_, i) => ({
      participantId: `p${i}`,
      lines: Array.from({ length: 1 + Math.floor(rand() * 3) }, (_, j) =>
        line(`i${i}${j}`, 100 + Math.floor(rand() * 2500), 1 + Math.floor(rand() * 2)),
      ),
    }));

    const split = splitGroupOrder({
      participants, delivery, deliveryTreatment: "SEPARATE_SUPPLY",
      promotion: rand() < 0.3 ? { type: "PERCENTAGE_OFF", value: 1500, maxDiscount: 800 } : null,
    });

    const shareTotal = split.shares.reduce(
      (s, sh) => s + sh.itemsSubtotal + sh.depositTotal + sh.deliveryShare + sh.serviceShare - sh.discountShare,
      0,
    );
    const wholeTotal = split.itemsSubtotal + split.deliveryFee + split.serviceFee - split.discountTotal;
    assert.equal(shareTotal, wholeTotal, `trial ${trial}`);
    assert.equal(split.orderTotal, wholeTotal);
    assert.equal(split.shares.reduce((s, sh) => s + sh.deliveryShare, 0), split.deliveryFee);
  }
});

test("the person who ordered a coffee pays less delivery than the one who ordered dinner", () => {
  const split = splitGroupOrder({
    participants: [
      { participantId: "coffee", lines: [line("espresso", 250)] },
      { participantId: "dinner", lines: [line("menu", 4500)] },
    ],
    delivery,
    deliveryTreatment: "SEPARATE_SUPPLY",
  });
  const coffee = split.shares.find((s) => s.participantId === "coffee")!;
  const dinner = split.shares.find((s) => s.participantId === "dinner")!;
  assert.ok(coffee.deliveryShare < dinner.deliveryShare);
  assert.ok(coffee.serviceShare <= dinner.serviceShare);
});

test("a participant's credit pays only their own share", () => {
  const split = splitGroupOrder({
    participants: [
      { participantId: "rich", lines: [line("a", 1000)], creditAvailable: 100_000 },
      { participantId: "other", lines: [line("b", 1000)] },
    ],
    delivery,
    deliveryTreatment: "SEPARATE_SUPPLY",
  });
  const rich = split.shares.find((s) => s.participantId === "rich")!;
  const other = split.shares.find((s) => s.participantId === "other")!;
  assert.equal(rich.amountDue, 0);
  // Spending one person's balance on another's food would be a transfer between users.
  assert.ok(other.amountDue > 0);
  assert.equal(other.creditApplied, 0);
});

test("one participant's beer makes the whole handover age-restricted", () => {
  const split = splitGroupOrder({
    participants: [
      { participantId: "a", lines: [line("salad", 900)] },
      { participantId: "b", lines: [line("beer", 290, 1, { minimumAge: 16, vatCategory: "BEVERAGE_STANDARD" })] },
    ],
    delivery,
    deliveryTreatment: "SEPARATE_SUPPLY",
  });
  assert.equal(split.requiredAge, 16);
});

test("unpaid shares are dropped, or moved to the host without the absent person's credit", () => {
  const participants: Participant[] = [
    { participantId: "host", lines: [line("h", 1200)] },
    { participantId: "paid", lines: [line("p", 800)] },
    { participantId: "ghost", lines: [line("g", 700)], creditAvailable: 5000 },
  ];
  const paid = new Set(["paid"]);

  const dropped = resolveUnpaid(participants, paid, "host", "DROP_ITEMS");
  assert.deepEqual(dropped.map((p) => p.participantId), ["host", "paid"]);

  const covered = resolveUnpaid(participants, paid, "host", "HOST_COVERS");
  const host = covered.find((p) => p.participantId === "host")!;
  assert.equal(host.lines.length, 2);
  assert.ok(!covered.some((p) => p.participantId === "ghost"));
  // The ghost's €50 of credit was theirs; it must not fund the host's purchase.
  assert.equal(host.creditAvailable, undefined);
});

test("an empty group order is refused", () => {
  assert.throws(() =>
    splitGroupOrder({
      participants: [{ participantId: "a", lines: [] }],
      delivery,
      deliveryTreatment: "SEPARATE_SUPPLY",
    }),
  );
});

// ---------------------------------------------------------------------------
// Recurring orders — daylight saving
// ---------------------------------------------------------------------------

const TUESDAY = 1;

test("18:00 every Tuesday stays 18:00 across the March clock change", () => {
  const rule: rec.RecurrenceRule = {
    frequency: "WEEKLY", weekday: TUESDAY, localTime: "18:00",
    anchor: Date.UTC(2026, 2, 17, 17, 0), // Tue 17 March 2026, 18:00 CET
  };
  const [first, second] = rec.nextOccurrences(rule, Date.UTC(2026, 2, 20), 2);

  // Tue 24 March is CET (UTC+1); Tue 31 March is CEST (UTC+2). Clocks moved on
  // Sun 29 March. Adding 7 × 24h would have delivered on the 31st at 19:00.
  assert.equal(new Date(first!).toISOString(), "2026-03-24T17:00:00.000Z");
  assert.equal(new Date(second!).toISOString(), "2026-03-31T16:00:00.000Z");
  assert.equal(second! - first!, 7 * 86_400_000 - 3_600_000);
});

test("…and across the October change back", () => {
  const rule: rec.RecurrenceRule = {
    frequency: "WEEKLY", weekday: TUESDAY, localTime: "18:00",
    anchor: Date.UTC(2026, 9, 13, 16, 0),
  };
  const [first, second] = rec.nextOccurrences(rule, Date.UTC(2026, 9, 18), 2);
  assert.equal(new Date(first!).toISOString(), "2026-10-20T16:00:00.000Z"); // CEST
  assert.equal(new Date(second!).toISOString(), "2026-10-27T17:00:00.000Z"); // CET
});

test("every occurrence lands at the requested wall-clock time, over a full year", () => {
  const rule: rec.RecurrenceRule = {
    frequency: "WEEKLY", weekday: 4, localTime: "19:30",
    anchor: Date.UTC(2026, 0, 2, 18, 30),
  };
  const occurrences = rec.nextOccurrences(rule, Date.UTC(2026, 0, 1), 52);
  assert.equal(occurrences.length, 52);
  for (const instant of occurrences) {
    const local = rec.toLocal(instant);
    assert.equal(`${local.hour}:${local.minute}`, "19:30", new Date(instant).toISOString());
  }
});

test("a time that does not exist (spring-forward gap) moves to the next valid minute", () => {
  // 02:30 on Sun 29 March 2026 never happens in Berlin.
  const instant = rec.fromLocal({ year: 2026, month: 3, day: 29, hour: 2, minute: 30 });
  const local = rec.toLocal(instant);
  assert.equal(local.hour, 3);
  assert.equal(local.minute, 30);
});

test("an ambiguous time (fall-back) resolves to the first occurrence", () => {
  // 02:30 on Sun 25 October 2026 happens twice; the first is still CEST.
  const instant = rec.fromLocal({ year: 2026, month: 10, day: 25, hour: 2, minute: 30 });
  assert.equal(new Date(instant).toISOString(), "2026-10-25T00:30:00.000Z");
});

test("biweekly schedules keep their parity", () => {
  const anchor = Date.UTC(2026, 0, 6, 17, 0); // Tue 6 Jan
  const occurrences = rec.nextOccurrences(
    { frequency: "BIWEEKLY", weekday: TUESDAY, localTime: "18:00", anchor },
    anchor - 1,
    4,
  );
  const days = occurrences.map((t) => new Date(t).toISOString().slice(0, 10));
  assert.deepEqual(days, ["2026-01-06", "2026-01-20", "2026-02-03", "2026-02-17"]);
});

test("a run above the agreed ceiling waits for the customer", () => {
  assert.equal(rec.decideRun({ basketTotal: 4200, priceCeiling: 4500, skipped: false, consecutiveFailures: 0 }).decision, "AUTO_PLACE");
  assert.equal(rec.decideRun({ basketTotal: 4600, priceCeiling: 4500, skipped: false, consecutiveFailures: 0 }).decision, "NEEDS_CONFIRMATION");
  assert.equal(rec.decideRun({ basketTotal: 100, priceCeiling: 4500, skipped: true, consecutiveFailures: 0 }).decision, "SKIP");
  assert.equal(rec.decideRun({ basketTotal: 100, priceCeiling: 4500, skipped: false, consecutiveFailures: 2 }).decision, "PAUSE");
});

// ---------------------------------------------------------------------------
// Referrals
// ---------------------------------------------------------------------------

test("referral codes avoid characters people confuse", () => {
  const rand = rng(9);
  for (let i = 0; i < 500; i++) {
    const code = ref.generateReferralCode(rand);
    assert.equal(code.length, ref.CODE_LENGTH);
    assert.ok(!/[01OIL]/.test(code), code);
    assert.ok(ref.isValidReferralCode(code));
  }
  // Lower case and a dash, as someone might type it off a flyer.
  assert.ok(ref.isValidReferralCode("ab3d-ef7h"));
  assert.equal(ref.normaliseReferralCode(" ab-cd 23 "), "ABCD23");
  assert.equal(ref.isValidReferralCode("0OIL1234"), false);
});

test("the referrer is paid only after the referee's order stands unrefunded", () => {
  const delivered = Date.UTC(2026, 10, 1);
  const base = {
    referrerId: "r", refereeId: "e", qualifyingOrderTotal: 2000, deliveredAt: delivered,
    refunded: false, paidReferralsLast30d: 0, riskPayable: true,
  };

  const early = ref.decideReferrerPayout({ ...base, now: delivered + 86_400_000 });
  assert.equal(early.pay, false);
  assert.ok(!early.pay && early.reason === "HOLD_PERIOD" && early.retryAfter != null);

  const later = ref.decideReferrerPayout({ ...base, now: delivered + 8 * 86_400_000 });
  assert.equal(later.pay, true);

  // Order-then-refund was otherwise a free €5.
  const refunded = ref.decideReferrerPayout({ ...base, refunded: true, now: delivered + 8 * 86_400_000 });
  assert.equal(refunded.pay, false);
});

test("referral payouts respect the cap, the minimum, self-referral and the risk verdict", () => {
  const now = Date.UTC(2026, 10, 20);
  const base = {
    referrerId: "r", refereeId: "e", qualifyingOrderTotal: 2000, deliveredAt: Date.UTC(2026, 10, 1),
    refunded: false, paidReferralsLast30d: 0, riskPayable: true, now,
  };
  const reason = (d: ref.PayoutDecision) => (d.pay ? "PAY" : d.reason);

  assert.equal(reason(ref.decideReferrerPayout({ ...base, paidReferralsLast30d: 10 })), "MONTHLY_CAP_REACHED");
  assert.equal(reason(ref.decideReferrerPayout({ ...base, qualifyingOrderTotal: 900 })), "ORDER_BELOW_MINIMUM");
  assert.equal(reason(ref.decideReferrerPayout({ ...base, refereeId: "r" })), "SELF_REFERRAL");
  assert.equal(reason(ref.decideReferrerPayout({ ...base, riskPayable: false })), "RISK_HOLD");
});

test("the referee's reward applies to a qualifying first order only", () => {
  assert.equal(ref.refereeRewardFor(true, 2000), ref.REFEREE_REWARD);
  assert.equal(ref.refereeRewardFor(true, 900), 0);
  assert.equal(ref.refereeRewardFor(false, 5000), 0);
});

// ---------------------------------------------------------------------------
// Multi-store
// ---------------------------------------------------------------------------

const store = (id: string, type: string, lat: number, lng: number) => ({
  merchantId: id, type, latitude: lat, longitude: lng,
});

test("multi-store baskets are limited to two stores close together", () => {
  const a = store("a", "GROCERY", 51.34, 12.37);
  const near = store("b", "RESTAURANT", 51.345, 12.375); // ~0.65 km
  const far = store("c", "RESTAURANT", 51.39, 12.45); // ~7 km

  assert.deepEqual(ms.validateStores([a, near]), { ok: true });
  assert.equal((ms.validateStores([a, far]) as { reason: string }).reason, "STORES_TOO_FAR_APART");
  assert.equal((ms.validateStores([a, near, near]) as { reason: string }).reason, "TOO_MANY_STORES");
});

test("hot food is collected last, so it goes straight from counter to door", () => {
  const order = ms.pickupSequence([
    { ...store("pizza", "RESTAURANT", 0, 0), readyAt: 1000 },
    { ...store("market", "GROCERY", 0, 0), readyAt: 5000 },
  ]);
  assert.deepEqual(order.map((s) => s.merchantId), ["market", "pizza"]);
});

test("each shop invoices its own goods; Liefero invoices the delivery", () => {
  const invoices = ms.splitInvoices(
    [
      { merchantId: "market", lines: [{ gross: 1200, category: "FOOD_REDUCED" }], depositTotal: 0, discountShare: 0 },
      { merchantId: "bottles", lines: [{ gross: 900, category: "BEVERAGE_STANDARD" }], depositTotal: 150, discountShare: 0 },
    ],
    ms.multiStoreDeliveryFee(349, 2),
    120,
  );

  assert.equal(invoices.merchants.length, 2);
  assert.equal(invoices.merchants[0]!.vat["700"], vatFromGross(1200, 700));
  // Pfand sits with the seller of the bottles, at the standard rate.
  assert.equal(invoices.merchants[1]!.vat["1900"], vatFromGross(1050, 1900));
  assert.equal(invoices.platform.feesGross, 349 + 149 + 120);
  assert.equal(invoices.platform.vat["1900"], vatFromGross(618, 1900));
});

test("dunning: retries on days 1, 3 and 6, then ends after the grace week", () => {
  const start = new Date("2027-03-01T00:00:00Z");
  const day = (n: number) => sub.addDays(start, n);

  assert.equal(sub.dunningAction(start, null, day(0)).kind, "CHARGE");
  assert.equal(sub.dunningAction(start, { status: "PAID", attempts: 1 }, day(20)).kind, "SETTLED");

  const afterFirst = sub.dunningAction(start, { status: "FAILED", attempts: 1 }, day(0.5));
  assert.equal(afterFirst.kind, "WAIT");
  assert.equal(sub.dunningAction(start, { status: "FAILED", attempts: 1 }, day(1)).kind, "CHARGE");
  assert.equal(sub.dunningAction(start, { status: "FAILED", attempts: 2 }, day(2)).kind, "WAIT");
  assert.equal(sub.dunningAction(start, { status: "FAILED", attempts: 3 }, day(6)).kind, "CHARGE");
  // Out of retries: wait out the grace week, then end — never retry forever.
  assert.equal(sub.dunningAction(start, { status: "FAILED", attempts: 4 }, day(6.5)).kind, "WAIT");
  assert.equal(sub.dunningAction(start, { status: "FAILED", attempts: 4 }, day(7)).kind, "END");
});

test("dunning: benefits hold through the grace week and stop after it", () => {
  const start = new Date("2027-03-01T00:00:00Z");
  assert.equal(sub.benefitsActive(start, "PAID", sub.addDays(start, 25)), true);
  assert.equal(sub.benefitsActive(start, "FAILED", sub.addDays(start, 6)), true);
  assert.equal(sub.benefitsActive(start, null, sub.addDays(start, 0.1)), true);
  assert.equal(sub.benefitsActive(start, "FAILED", sub.addDays(start, 7)), false);
});
