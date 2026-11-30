import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assessRisk, decide, explain, assessReferral, assessCollusion,
  REVIEW_THRESHOLD, BLOCK_THRESHOLD,
  type AccountFacts, type VelocityFacts, type TransactionFacts,
} from "./risk.js";

const cleanAccount: AccountFacts = {
  accountAgeHours: 24 * 90,
  completedOrders: 30,
  refundedOrders: 1,
  linkedAccountsByDevice: 1,
  linkedAccountsByPaymentMethod: 1,
  accountsAtAddress: 1,
  emailVerified: true,
  phoneVerified: true,
  grantedCreditCents: 400,
  lifetimeSpendCents: 45_000,
};

const quietVelocity: VelocityFacts = {
  ordersLastHour: 1,
  ordersLast24h: 1,
  topUpsLast24h: 0,
  topUpCentsLast24h: 0,
  failedPaymentsLast24h: 0,
  distinctMethodsLast24h: 1,
  refundRequestsLast30d: 0,
};

const normalTxn: TransactionFacts = {
  amountCents: 2400,
  methodAgeHours: 24 * 200,
  methodType: "CARD",
  fullyCreditFunded: false,
  promoCode: null,
  firstOrderPromo: false,
};

test("a good customer passes with no friction", () => {
  const result = assessRisk({
    surface: "CHECKOUT",
    account: cleanAccount,
    velocity: quietVelocity,
    transaction: normalTxn,
  });

  assert.equal(result.decision, "ALLOW");
  assert.equal(result.requiresHumanReview, false);
  assert.equal(result.score, 0, "trust must not be bankable, so the score clamps at zero");
});

test("thresholds map to the three decisions", () => {
  assert.equal(decide(0), "ALLOW");
  assert.equal(decide(REVIEW_THRESHOLD - 1), "ALLOW");
  assert.equal(decide(REVIEW_THRESHOLD), "REVIEW");
  assert.equal(decide(BLOCK_THRESHOLD - 1), "REVIEW");
  assert.equal(decide(BLOCK_THRESHOLD), "BLOCK");
  // The band is wide on purpose: a false block costs a customer, a false review
  // costs a few minutes.
  assert.ok(BLOCK_THRESHOLD - REVIEW_THRESHOLD >= 30);
});

test("card testing scores hard enough to block", () => {
  const result = assessRisk({
    surface: "CHECKOUT",
    account: { ...cleanAccount, completedOrders: 0, lifetimeSpendCents: 0, accountAgeHours: 0.5 },
    velocity: {
      ...quietVelocity,
      failedPaymentsLast24h: 7,
      distinctMethodsLast24h: 5,
    },
    transaction: normalTxn,
  });

  assert.ok(result.signals.some((s) => s.code === "CARD_TESTING"));
  assert.equal(result.decision, "BLOCK");
});

test("a few declines on one card is not card testing", () => {
  const result = assessRisk({
    surface: "CHECKOUT",
    account: cleanAccount,
    velocity: { ...quietVelocity, failedPaymentsLast24h: 3, distinctMethodsLast24h: 1 },
    transaction: normalTxn,
  });

  // An expired card produces exactly this, and blocking it would be hostile.
  assert.ok(!result.signals.some((s) => s.code === "CARD_TESTING"));
  assert.equal(result.decision, "ALLOW");
});

test("a shared device with a shared card escalates, but a shared device alone does not", () => {
  const deviceOnly = assessRisk({
    surface: "CHECKOUT",
    account: { ...cleanAccount, linkedAccountsByDevice: 3 },
    velocity: quietVelocity,
    transaction: normalTxn,
  });
  // A family sharing a phone must not be treated as a fraud ring.
  assert.equal(deviceOnly.decision, "ALLOW");

  const both = assessRisk({
    surface: "CHECKOUT",
    account: {
      ...cleanAccount,
      completedOrders: 0,
      lifetimeSpendCents: 0,
      linkedAccountsByDevice: 6,
      linkedAccountsByPaymentMethod: 4,
    },
    velocity: quietVelocity,
    transaction: normalTxn,
  });
  assert.equal(both.decision, "BLOCK");
});

test("many accounts at one address is tolerated — density is the customer base", () => {
  const result = assessRisk({
    surface: "CHECKOUT",
    account: { ...cleanAccount, accountsAtAddress: 8 },
    velocity: quietVelocity,
    transaction: normalTxn,
  });

  // Student halls and office buildings legitimately look like this.
  assert.equal(result.decision, "ALLOW");
});

test("bonus farming is caught: grants far exceeding spend", () => {
  const result = assessRisk({
    surface: "CHECKOUT",
    account: {
      ...cleanAccount,
      completedOrders: 2,
      lifetimeSpendCents: 500,
      grantedCreditCents: 4000,
      linkedAccountsByDevice: 3,
      accountAgeHours: 10,
    },
    velocity: quietVelocity,
    transaction: { ...normalTxn, firstOrderPromo: true, fullyCreditFunded: true },
  });

  assert.ok(result.signals.some((s) => s.code === "GRANT_EXCEEDS_SPEND"));
  assert.ok(result.signals.some((s) => s.code === "REPEAT_FIRST_ORDER_PROMO"));
  assert.notEqual(result.decision, "ALLOW");
});

test("a large top-up on a minutes-old payment method is flagged", () => {
  const result = assessRisk({
    surface: "TOPUP",
    account: { ...cleanAccount, completedOrders: 1, lifetimeSpendCents: 1500 },
    velocity: quietVelocity,
    transaction: { ...normalTxn, amountCents: 15_000, methodAgeHours: 0.2 },
  });

  assert.ok(result.signals.some((s) => s.code === "NEW_METHOD_LARGE_AMOUNT"));
  assert.notEqual(result.decision, "ALLOW");
});

test("a new SEPA mandate for a large amount carries extra weight than a card would", () => {
  const sepa = assessRisk({
    surface: "TOPUP",
    account: { ...cleanAccount, completedOrders: 0, lifetimeSpendCents: 0 },
    velocity: quietVelocity,
    transaction: { ...normalTxn, methodType: "SEPA_DIRECT_DEBIT", amountCents: 15_000, methodAgeHours: 2 },
  });

  // SEPA has an 8-week no-questions chargeback window, so the downside is larger.
  assert.ok(sepa.signals.some((s) => s.code === "NEW_SEPA_LARGE"));
});

test("refund seeking is scored on a 30-day window", () => {
  const result = assessRisk({
    surface: "REFUND",
    account: { ...cleanAccount, completedOrders: 8, refundedOrders: 5 },
    velocity: { ...quietVelocity, refundRequestsLast30d: 5 },
  });

  assert.ok(result.signals.some((s) => s.code === "REFUND_SEEKING"));
  assert.notEqual(result.decision, "ALLOW");
});

test("established customers absorb a signal that would flag a new account", () => {
  const velocity = { ...quietVelocity, ordersLastHour: 5 };

  const newAccount = assessRisk({
    surface: "CHECKOUT",
    account: { ...cleanAccount, completedOrders: 0, lifetimeSpendCents: 0, accountAgeHours: 2 },
    velocity,
    transaction: normalTxn,
  });
  const regular = assessRisk({
    surface: "CHECKOUT",
    account: cleanAccount,
    velocity,
    transaction: normalTxn,
  });

  // Same behaviour, different history. An office ordering five lunches should
  // not be treated like a fresh account doing the same.
  assert.ok(regular.score < newAccount.score);
  assert.equal(regular.decision, "ALLOW");
});

test("every non-allow decision requires human review", () => {
  const blocked = assessRisk({
    surface: "CHECKOUT",
    account: {
      ...cleanAccount, completedOrders: 0, lifetimeSpendCents: 0,
      linkedAccountsByDevice: 9, linkedAccountsByPaymentMethod: 5,
      emailVerified: false, phoneVerified: false, accountAgeHours: 0.1,
    },
    velocity: quietVelocity,
    transaction: normalTxn,
  });

  assert.equal(blocked.decision, "BLOCK");
  // GDPR Art. 22: a decision with significant effect cannot be the final word.
  assert.equal(blocked.requiresHumanReview, true);
});

test("explanations list only the signals that raised the score, plus a review route", () => {
  const result = assessRisk({
    surface: "CHECKOUT",
    account: { ...cleanAccount, linkedAccountsByDevice: 6, completedOrders: 30 },
    velocity: quietVelocity,
    transaction: normalTxn,
  });

  const explanation = explain(result);
  assert.ok(explanation.reasons.length > 0);
  // Trust signals are negative weight and must not appear as grounds for a flag.
  assert.ok(!explanation.reasons.some((r) => r.includes("ESTABLISHED")));
  assert.match(explanation.rightToReview, /Mensch|person/);
});

test("referrals: shared payment method or circularity never pays", () => {
  const base = {
    referrerId: "a", refereeId: "b",
    sharedDevice: false, sharedPaymentMethod: false, sharedAddress: false,
    circular: false, referrerReferralsLast30d: 2, refereeChurnRate: 0.2,
  };

  assert.equal(assessReferral(base).payable, true);
  assert.equal(assessReferral({ ...base, circular: true }).payable, false);
  assert.equal(assessReferral({ ...base, sharedPaymentMethod: true }).payable, false);

  // Device OR address alone is plausible for a household, so it holds for review
  // rather than being refused outright.
  const deviceOnly = assessReferral({ ...base, sharedDevice: true });
  assert.equal(deviceOnly.payable, false);
  assert.equal(deviceOnly.holdForReview, true);

  // Both together is self-referral.
  const both = assessReferral({ ...base, sharedDevice: true, sharedAddress: true });
  assert.equal(both.holdForReview, false);
  assert.equal(both.reason, "SAME_DEVICE_AND_ADDRESS");
});

test("high referral volume is fine unless nobody ever orders again", () => {
  const base = {
    referrerId: "a", refereeId: "b",
    sharedDevice: false, sharedPaymentMethod: false, sharedAddress: false,
    circular: false, referrerReferralsLast30d: 20, refereeChurnRate: 0.1,
  };

  // A genuinely popular referrer is an asset, not a suspect.
  assert.equal(assessReferral(base).payable, true);

  const farm = assessReferral({ ...base, refereeChurnRate: 0.95 });
  assert.equal(farm.payable, false);
  assert.equal(farm.reason, "REFERRAL_FARM_PATTERN");
});

test("collusion needs a real sample before it accuses anyone", () => {
  const thin = assessCollusion({
    pairOrderCount: 3,
    pairIssueCount: 3,
    courierBaselineIssueRate: 0.02,
    courierTotalOrders: 10,
  });
  // Three bad orders is bad luck until proven otherwise.
  assert.equal(thin.suspicious, false);

  const pattern = assessCollusion({
    pairOrderCount: 8,
    pairIssueCount: 6,
    courierBaselineIssueRate: 0.03,
    courierTotalOrders: 200,
  });
  assert.equal(pattern.suspicious, true);
  assert.equal(pattern.reason, "PAIR_ISSUE_RATE_ANOMALY");
});

test("a courier with a uniformly high issue rate is not flagged as collusion", () => {
  const result = assessCollusion({
    pairOrderCount: 8,
    pairIssueCount: 5,
    // Their record with everyone is equally poor: that is a performance
    // conversation, not a fraud investigation.
    courierBaselineIssueRate: 0.55,
    courierTotalOrders: 200,
  });
  assert.equal(result.suspicious, false);
});
