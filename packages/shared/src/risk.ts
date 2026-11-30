/**
 * Risk scoring.
 *
 * The wallet, cashback and top-up bonuses added real money to this platform and
 * no controls around it. That combination is a standing invitation: first-order
 * promos plus top-up bonuses plus cashback means a fresh account is worth money
 * on day one, which is precisely what makes multi-accounting profitable.
 *
 * Two principles shape the design:
 *
 *  1. Scored, not binary. A rule engine that only blocks will either block real
 *     customers or catch nothing. Three outcomes — ALLOW, REVIEW, BLOCK — let
 *     the uncertain middle go to a human instead of being guessed at.
 *
 *  2. A block is a decision with significant effect on a person, so under GDPR
 *     Art. 22 it cannot be fully automated without a right to human review and
 *     an explanation. Every assessment therefore carries its reasons in
 *     structured form, and `explain()` turns them into something a person can
 *     actually be told. "Our system flagged you" is not an explanation and in
 *     the EU it is not a defence either.
 *
 * All pure. Fraud logic that cannot be unit-tested gets tuned by guesswork.
 */

export type RiskSurface = "SIGNUP" | "CHECKOUT" | "TOPUP" | "REFUND" | "REFERRAL" | "PROMO";
export type RiskDecision = "ALLOW" | "REVIEW" | "BLOCK";

export interface RiskSignal {
  code: string;
  /** Points added to the score. Negative values are trust, not risk. */
  weight: number;
  detail?: string;
}

export interface RiskAssessment {
  surface: RiskSurface;
  score: number;
  decision: RiskDecision;
  signals: RiskSignal[];
  /** True when the decision must not be applied without a human looking. */
  requiresHumanReview: boolean;
}

/**
 * Thresholds are deliberately asymmetric. The band between them is wide because
 * a false block costs a real customer and a support conversation, while a false
 * review costs a few minutes of someone's attention.
 */
export const REVIEW_THRESHOLD = 40;
export const BLOCK_THRESHOLD = 80;

export function decide(score: number): RiskDecision {
  if (score >= BLOCK_THRESHOLD) return "BLOCK";
  if (score >= REVIEW_THRESHOLD) return "REVIEW";
  return "ALLOW";
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

export interface AccountFacts {
  /** Hours since the account was created. */
  accountAgeHours: number;
  completedOrders: number;
  /** Orders that ended in a refund or goodwill credit. */
  refundedOrders: number;
  /** Distinct accounts sharing a device with this one. */
  linkedAccountsByDevice: number;
  /** Distinct accounts sharing a payment instrument fingerprint. */
  linkedAccountsByPaymentMethod: number;
  /** Distinct accounts that have shipped to this exact address. */
  accountsAtAddress: number;
  emailVerified: boolean;
  phoneVerified: boolean;
  /** Lifetime credit granted but never earned through spend. */
  grantedCreditCents: number;
  /** Lifetime money actually paid to the platform. */
  lifetimeSpendCents: number;
}

export interface VelocityFacts {
  ordersLastHour: number;
  ordersLast24h: number;
  topUpsLast24h: number;
  topUpCentsLast24h: number;
  failedPaymentsLast24h: number;
  /** Distinct payment instruments tried in the last day. */
  distinctMethodsLast24h: number;
  refundRequestsLast30d: number;
}

export interface TransactionFacts {
  amountCents: number;
  /** Hours since the payment instrument was added. */
  methodAgeHours: number | null;
  methodType: string;
  /** True when the basket is entirely funded by granted credit. */
  fullyCreditFunded: boolean;
  /** Set on a first order using a promo code. */
  promoCode: string | null;
  firstOrderPromo: boolean;
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

/** Multi-accounting: the single highest-value abuse against sign-up incentives. */
function multiAccountSignals(account: AccountFacts): RiskSignal[] {
  const signals: RiskSignal[] = [];

  if (account.linkedAccountsByDevice >= 5) {
    signals.push({
      code: "DEVICE_SHARED_MANY",
      weight: 45,
      detail: `${account.linkedAccountsByDevice} accounts on this device`,
    });
  } else if (account.linkedAccountsByDevice >= 2) {
    // Two or three accounts on a device is a family or a shared phone far more
    // often than it is fraud, so this is a nudge, not a verdict.
    signals.push({
      code: "DEVICE_SHARED_FEW",
      weight: 12,
      detail: `${account.linkedAccountsByDevice} accounts on this device`,
    });
  }

  if (account.linkedAccountsByPaymentMethod >= 3) {
    // A card is far more personal than a device. Several accounts on one card is
    // a much stronger signal than several on one phone.
    signals.push({
      code: "CARD_SHARED_MANY",
      weight: 40,
      detail: `${account.linkedAccountsByPaymentMethod} accounts on this payment method`,
    });
  } else if (account.linkedAccountsByPaymentMethod === 2) {
    signals.push({ code: "CARD_SHARED_PAIR", weight: 15 });
  }

  if (account.accountsAtAddress >= 6) {
    // Deliberately high: student halls and office buildings legitimately have
    // many accounts at one address, and penalising that punishes density, which
    // is the exact customer base this business needs.
    signals.push({
      code: "ADDRESS_SHARED_MANY",
      weight: 20,
      detail: `${account.accountsAtAddress} accounts at this address`,
    });
  }

  return signals;
}

/**
 * A high refund rate is risk in its own right, not merely an absence of trust.
 *
 * Before this existed, `refundedOrders` only gated the trust signals — so an
 * account refunding most of its orders scored the same as a brand-new one. The
 * 30-day velocity rule catches a burst; this catches the steady extractor who
 * refunds one order a week forever.
 */
function refundHistorySignals(account: AccountFacts): RiskSignal[] {
  // Sample-size guard: two orders and one refund is not a pattern.
  if (account.completedOrders < 4) return [];

  const rate = account.refundedOrders / account.completedOrders;
  const pct = Math.round(rate * 100);

  if (rate >= 0.5) {
    return [{ code: "REFUND_RATE_SEVERE", weight: 30, detail: `${pct}% of orders refunded` }];
  }
  if (rate >= 0.3 && account.completedOrders >= 6) {
    return [{ code: "REFUND_RATE_HIGH", weight: 15, detail: `${pct}% of orders refunded` }];
  }
  return [];
}

function verificationSignals(account: AccountFacts): RiskSignal[] {
  const signals: RiskSignal[] = [];
  if (!account.phoneVerified && !account.emailVerified) {
    signals.push({ code: "UNVERIFIED_CONTACT", weight: 20 });
  }
  if (account.accountAgeHours < 1) {
    signals.push({ code: "ACCOUNT_MINUTES_OLD", weight: 15 });
  } else if (account.accountAgeHours < 24) {
    signals.push({ code: "ACCOUNT_HOURS_OLD", weight: 8 });
  }
  return signals;
}

/** Established good customers should pass through, so trust scores negative. */
function trustSignals(account: AccountFacts): RiskSignal[] {
  const signals: RiskSignal[] = [];

  const refundRate = account.refundedOrders / Math.max(1, account.completedOrders);
  /**
   * Trust is withheld above this rate, because history only earns trust if the
   * money stayed paid. Without this gate an account with eight orders and five
   * refunds was credited as a returning customer, and the trust cancelled out
   * the refund-seeking signal that should have flagged it.
   */
  const trustworthyHistory = refundRate < 0.25;

  if (account.completedOrders >= 20 && refundRate < 0.1) {
    signals.push({
      code: "ESTABLISHED_CUSTOMER",
      weight: -30,
      detail: `${account.completedOrders} orders, low refund rate`,
    });
  } else if (account.completedOrders >= 5 && trustworthyHistory) {
    signals.push({ code: "RETURNING_CUSTOMER", weight: -12 });
  }

  // Spend that keeps coming back out is not spend.
  if (account.lifetimeSpendCents >= 20_000 && trustworthyHistory) {
    signals.push({ code: "SUBSTANTIAL_SPEND", weight: -15 });
  }

  return signals;
}

function velocitySignals(velocity: VelocityFacts): RiskSignal[] {
  const signals: RiskSignal[] = [];

  if (velocity.ordersLastHour >= 5) {
    signals.push({ code: "ORDER_VELOCITY_HOUR", weight: 30, detail: `${velocity.ordersLastHour} in an hour` });
  }
  if (velocity.ordersLast24h >= 15) {
    signals.push({ code: "ORDER_VELOCITY_DAY", weight: 20 });
  }

  // Card testing: many declines across many instruments in a short window is
  // the classic signature, and it is the one pattern worth blocking hard.
  if (velocity.failedPaymentsLast24h >= 5 && velocity.distinctMethodsLast24h >= 3) {
    signals.push({
      // Weighted to clear BLOCK on its own. There is no legitimate reason for
      // five declines across three distinct instruments in a day, so this must
      // not depend on a second signal to stop it.
      code: "CARD_TESTING",
      weight: 80,
      detail: `${velocity.failedPaymentsLast24h} declines across ${velocity.distinctMethodsLast24h} methods`,
    });
  } else if (velocity.failedPaymentsLast24h >= 3) {
    signals.push({ code: "REPEATED_DECLINES", weight: 18 });
  }

  if (velocity.topUpsLast24h >= 5) {
    signals.push({ code: "TOPUP_VELOCITY", weight: 25, detail: `${velocity.topUpsLast24h} top-ups in a day` });
  }
  if (velocity.refundRequestsLast30d >= 4) {
    signals.push({
      code: "REFUND_SEEKING",
      weight: 35,
      detail: `${velocity.refundRequestsLast30d} refunds in 30 days`,
    });
  }

  return signals;
}

/** Stolen instruments: funded fast, spent fast, before the owner notices. */
function instrumentSignals(txn: TransactionFacts): RiskSignal[] {
  const signals: RiskSignal[] = [];

  if (txn.methodAgeHours != null && txn.methodAgeHours < 1 && txn.amountCents >= 5000) {
    signals.push({
      // The stolen-card playbook is: add instrument, load value, spend before
      // the owner notices. Weighted to reach REVIEW without needing company.
      code: "NEW_METHOD_LARGE_AMOUNT",
      weight: 45,
      detail: "payment method added less than an hour ago",
    });
  }

  // SEPA has an eight-week no-questions chargeback window, so a large first
  // transaction on a fresh mandate carries more downside than a card does.
  if (txn.methodType === "SEPA_DIRECT_DEBIT" && txn.methodAgeHours != null && txn.methodAgeHours < 24 && txn.amountCents >= 10_000) {
    signals.push({ code: "NEW_SEPA_LARGE", weight: 30 });
  }

  return signals;
}

/**
 * Bonus farming: the abuse this platform's own incentives create.
 *
 * An account that has received far more in granted credit than it has ever paid
 * in is, by definition, extracting value rather than transacting.
 */
function bonusAbuseSignals(account: AccountFacts, txn: TransactionFacts): RiskSignal[] {
  const signals: RiskSignal[] = [];

  if (account.grantedCreditCents > 1000 && account.grantedCreditCents > account.lifetimeSpendCents * 2) {
    signals.push({
      code: "GRANT_EXCEEDS_SPEND",
      weight: 40,
      detail: `${account.grantedCreditCents} granted vs ${account.lifetimeSpendCents} spent`,
    });
  }

  if (txn.firstOrderPromo && account.linkedAccountsByDevice >= 2) {
    // A first-order promo on a device that has already claimed one is the
    // cheapest possible farm, and the one worth catching first.
    signals.push({
      code: "REPEAT_FIRST_ORDER_PROMO",
      weight: 45,
      detail: "first-order promo on a device with other accounts",
    });
  }

  if (txn.fullyCreditFunded && account.completedOrders === 0) {
    signals.push({ code: "FIRST_ORDER_ALL_CREDIT", weight: 20 });
  }

  return signals;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export interface AssessInput {
  surface: RiskSurface;
  account: AccountFacts;
  velocity: VelocityFacts;
  transaction?: TransactionFacts;
}

export function assessRisk(input: AssessInput): RiskAssessment {
  const signals: RiskSignal[] = [
    ...multiAccountSignals(input.account),
    ...refundHistorySignals(input.account),
    ...verificationSignals(input.account),
    ...velocitySignals(input.velocity),
    ...trustSignals(input.account),
  ];

  if (input.transaction) {
    signals.push(...instrumentSignals(input.transaction));
    signals.push(...bonusAbuseSignals(input.account, input.transaction));
  }

  // Clamped at zero: trust should let a customer through, never bank credit
  // against future genuinely risky behaviour.
  const score = Math.max(0, signals.reduce((sum, s) => sum + s.weight, 0));
  const decision = decide(score);

  return {
    surface: input.surface,
    score,
    decision,
    signals,
    // A block has significant effect on a person (GDPR Art. 22), so it is never
    // the final word on its own.
    requiresHumanReview: decision !== "ALLOW",
  };
}

// ---------------------------------------------------------------------------
// Explanation
// ---------------------------------------------------------------------------

const EXPLANATIONS: Record<string, string> = {
  DEVICE_SHARED_MANY: "Mehrere Konten nutzen dasselbe Gerät.",
  DEVICE_SHARED_FEW: "Dieses Gerät wird von mehreren Konten genutzt.",
  CARD_SHARED_MANY: "Dieses Zahlungsmittel wird von mehreren Konten genutzt.",
  CARD_SHARED_PAIR: "Dieses Zahlungsmittel ist noch einem weiteren Konto zugeordnet.",
  ADDRESS_SHARED_MANY: "An dieser Adresse sind ungewöhnlich viele Konten aktiv.",
  UNVERIFIED_CONTACT: "Weder E-Mail noch Telefonnummer sind bestätigt.",
  ACCOUNT_MINUTES_OLD: "Das Konto wurde gerade erst erstellt.",
  ACCOUNT_HOURS_OLD: "Das Konto ist weniger als einen Tag alt.",
  ORDER_VELOCITY_HOUR: "Ungewöhnlich viele Bestellungen in kurzer Zeit.",
  ORDER_VELOCITY_DAY: "Ungewöhnlich viele Bestellungen heute.",
  CARD_TESTING: "Mehrere abgelehnte Zahlungen mit verschiedenen Zahlungsmitteln.",
  REPEATED_DECLINES: "Mehrere abgelehnte Zahlungen.",
  TOPUP_VELOCITY: "Ungewöhnlich viele Aufladungen in kurzer Zeit.",
  REFUND_SEEKING: "Ungewöhnlich viele Erstattungen in den letzten 30 Tagen.",
  REFUND_RATE_SEVERE: "Ein sehr großer Teil deiner Bestellungen wurde erstattet.",
  REFUND_RATE_HIGH: "Ein ungewöhnlich großer Teil deiner Bestellungen wurde erstattet.",
  NEW_METHOD_LARGE_AMOUNT: "Hoher Betrag mit einem neu hinzugefügten Zahlungsmittel.",
  NEW_SEPA_LARGE: "Hoher Betrag über ein neues SEPA-Mandat.",
  GRANT_EXCEEDS_SPEND: "Das gewährte Guthaben übersteigt die bisherigen Zahlungen deutlich.",
  REPEAT_FIRST_ORDER_PROMO: "Neukundenrabatt auf einem Gerät, das ihn bereits genutzt hat.",
  FIRST_ORDER_ALL_CREDIT: "Erste Bestellung vollständig mit Guthaben bezahlt.",
};

/**
 * Turn an assessment into something a person can be told.
 *
 * Only the signals that actually pushed the score up are included — listing
 * trust signals in a rejection would be confusing, and listing nothing at all
 * is what Art. 22 forbids.
 */
export function explain(assessment: RiskAssessment, locale: "de" | "en" = "de"): {
  summary: string;
  reasons: string[];
  rightToReview: string;
} {
  const reasons = assessment.signals
    .filter((s) => s.weight > 0)
    .sort((a, b) => b.weight - a.weight)
    .map((s) => EXPLANATIONS[s.code] ?? s.code);

  const summaries: Record<RiskDecision, { de: string; en: string }> = {
    ALLOW: { de: "Keine Auffälligkeiten.", en: "Nothing unusual." },
    REVIEW: {
      de: "Wir prüfen diese Transaktion kurz manuell.",
      en: "We're reviewing this transaction manually.",
    },
    BLOCK: {
      de: "Diese Transaktion wurde zur Prüfung angehalten.",
      en: "This transaction has been held for review.",
    },
  };

  return {
    summary: summaries[assessment.decision][locale],
    reasons,
    rightToReview:
      locale === "de"
        ? "Du kannst diese Entscheidung von einem Menschen prüfen lassen: support@liefero.de"
        : "You can have this decision reviewed by a person: support@liefero.de",
  };
}

// ---------------------------------------------------------------------------
// Referral integrity
// ---------------------------------------------------------------------------

export interface ReferralFacts {
  referrerId: string;
  refereeId: string;
  sharedDevice: boolean;
  sharedPaymentMethod: boolean;
  sharedAddress: boolean;
  /** True when the referee has already referred the referrer. */
  circular: boolean;
  referrerReferralsLast30d: number;
  /** Fraction of this referrer's referees who never ordered again. */
  refereeChurnRate: number;
}

export interface ReferralVerdict {
  payable: boolean;
  reason: string | null;
  holdForReview: boolean;
}

/**
 * Whether a referral bonus should pay out.
 *
 * Referral programmes are farmed by default, and the reward is paid before the
 * referred account has proven to be a real customer. Shared identity between
 * referrer and referee is the clearest tell.
 */
export function assessReferral(facts: ReferralFacts): ReferralVerdict {
  if (facts.circular) {
    return { payable: false, reason: "CIRCULAR_REFERRAL", holdForReview: false };
  }
  if (facts.sharedPaymentMethod) {
    return { payable: false, reason: "SHARED_PAYMENT_METHOD", holdForReview: false };
  }
  if (facts.sharedDevice && facts.sharedAddress) {
    // Either alone is plausible for a household; both together is self-referral.
    return { payable: false, reason: "SAME_DEVICE_AND_ADDRESS", holdForReview: false };
  }
  if (facts.referrerReferralsLast30d >= 10 && facts.refereeChurnRate > 0.8) {
    // Volume alone is a good thing. Volume where nobody ever orders twice is a
    // farm.
    return { payable: false, reason: "REFERRAL_FARM_PATTERN", holdForReview: true };
  }
  if (facts.sharedDevice || facts.sharedAddress) {
    return { payable: false, reason: "SHARED_IDENTITY_SIGNAL", holdForReview: true };
  }

  return { payable: true, reason: null, holdForReview: false };
}

// ---------------------------------------------------------------------------
// Collusion
// ---------------------------------------------------------------------------

export interface CollusionFacts {
  /** Orders this courier delivered to this customer. */
  pairOrderCount: number;
  /** Of those, how many ended in a refund or a missing-item claim. */
  pairIssueCount: number;
  /** This courier's issue rate across all other customers. */
  courierBaselineIssueRate: number;
  /** Total orders in the pairing window, for significance. */
  courierTotalOrders: number;
}

/**
 * Courier–customer collusion: a pair that repeatedly produces refunds while the
 * courier's record with everyone else is clean.
 *
 * Returns a flag for investigation only. Accusing either party automatically
 * would be both unfair and, for the courier, an employment decision that
 * requires human judgement.
 */
export function assessCollusion(facts: CollusionFacts): {
  suspicious: boolean;
  pairIssueRate: number;
  reason: string | null;
} {
  // Not enough data to distinguish a pattern from bad luck.
  if (facts.pairOrderCount < 4 || facts.courierTotalOrders < 25) {
    return { suspicious: false, pairIssueRate: 0, reason: null };
  }

  const pairIssueRate = facts.pairIssueCount / facts.pairOrderCount;

  if (pairIssueRate >= 0.5 && pairIssueRate > facts.courierBaselineIssueRate * 4) {
    return {
      suspicious: true,
      pairIssueRate,
      reason: "PAIR_ISSUE_RATE_ANOMALY",
    };
  }

  return { suspicious: false, pairIssueRate, reason: null };
}
