import type { FastifyInstance } from "fastify";
import { z } from "zod";
import crypto from "node:crypto";
import { prisma } from "../lib/prisma.js";
import { badRequest, forbidden, notFound } from "../lib/errors.js";
import { accountFacts, velocityFacts, transactionFacts } from "../lib/risk-facts.js";
import { emit } from "../lib/outbox.js";
import { correlationId, observe, increment } from "../lib/observability.js";
import {
  assessRisk, explain, assessReferral, assessCollusion,
  type RiskSurface, type RiskAssessment,
} from "@liefero/shared";

/**
 * Risk decisions and the review queue that makes them lawful.
 *
 * A block is a decision with significant effect on a person, so under GDPR
 * Art. 22 it cannot stand on automation alone. Two things follow, and both are
 * implemented rather than promised:
 *
 *  - Every assessment stores the signals that produced it, so `explain()` can
 *    tell the subject why. "Our system flagged you" is not an explanation.
 *  - Every non-ALLOW outcome opens a review case a human works, and the subject
 *    can demand that review explicitly.
 */
export default async function riskRoutes(app: FastifyInstance) {
  /**
   * Register the device making the request.
   *
   * The fingerprint is hashed server-side before storage: the raw client value
   * never lands in the database, so a leak of this table cannot be correlated
   * back against another system holding the same values.
   */
  app.post("/risk/device", { preHandler: app.requireActor("CUSTOMER") }, async (request) => {
    const body = z
      .object({
        fingerprint: z.string().min(8).max(512),
        platform: z.string().max(40).optional(),
        appVersion: z.string().max(40).optional(),
      })
      .parse(request.body);

    const hashed = crypto.createHash("sha256").update(body.fingerprint).digest("hex");
    const now = new Date();

    const device = await prisma.knownDevice.upsert({
      where: { fingerprint: hashed },
      create: {
        fingerprint: hashed,
        platform: body.platform ?? null,
        appVersion: body.appVersion ?? null,
      },
      update: { lastSeenAt: now, appVersion: body.appVersion ?? undefined },
    });

    if (device.blockedAt) {
      // Set only by a human after confirmed abuse, never automatically.
      throw forbidden("This device cannot be used. Contact support.");
    }

    await prisma.deviceAccount.upsert({
      where: { deviceId_userId: { deviceId: device.id, userId: request.userId! } },
      create: { deviceId: device.id, userId: request.userId! },
      update: { lastSeenAt: now },
    });

    return { registered: true };
  });

  /** The subject's own view of a decision about them. */
  app.get("/me/risk/:id", { preHandler: app.requireActor("CUSTOMER") }, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);

    const assessment = await prisma.riskAssessment.findFirst({
      where: { id, userId: request.userId! },
      include: { reviewCase: true },
    });
    if (!assessment) throw notFound("Assessment");

    const explanation = explain({
      surface: assessment.surface as RiskSurface,
      score: assessment.score,
      decision: assessment.outcome,
      signals: assessment.signals as never,
      requiresHumanReview: assessment.outcome !== "ALLOW",
    });

    return {
      id: assessment.id,
      outcome: assessment.outcome,
      createdAt: assessment.createdAt,
      ...explanation,
      reviewStatus: assessment.reviewCase?.status ?? null,
      // Deliberately absent: the score and the weights. Publishing those is
      // publishing the evasion manual.
    };
  });

  /** Art. 22: the subject asks for a person to look at it. */
  app.post("/me/risk/:id/request-review", { preHandler: app.requireActor("CUSTOMER") }, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);

    const assessment = await prisma.riskAssessment.findFirst({
      where: { id, userId: request.userId! },
      include: { reviewCase: true },
    });
    if (!assessment) throw notFound("Assessment");
    if (assessment.outcome === "ALLOW") {
      throw badRequest("NOTHING_TO_REVIEW", "This transaction wasn't blocked.");
    }

    const reviewCase = assessment.reviewCase
      ? await prisma.reviewCase.update({
          where: { id: assessment.reviewCase.id },
          data: { subjectRequestedAt: new Date() },
        })
      : await prisma.reviewCase.create({
          data: { assessmentId: assessment.id, subjectRequestedAt: new Date() },
        });

    return {
      caseId: reviewCase.id,
      status: reviewCase.status,
      message: "Ein Mensch prüft das. Wir melden uns innerhalb von 24 Stunden.",
    };
  });

  // -------------------------------------------------------------------------
  // Review queue
  // -------------------------------------------------------------------------

  const admin = { preHandler: app.requireAdmin("OPS", "SUPPORT") };

  app.get("/risk/queue", admin, async (request) => {
    const { status } = z
      .object({ status: z.enum(["OPEN", "APPROVED", "REJECTED", "ABANDONED"]).default("OPEN") })
      .parse(request.query);

    const cases = await prisma.reviewCase.findMany({
      where: { status },
      // Subject-requested reviews first: those carry a statutory clock.
      orderBy: [{ subjectRequestedAt: "asc" }, { createdAt: "asc" }],
      take: 100,
      include: {
        assessment: {
          include: { user: { select: { id: true, email: true, phone: true, createdAt: true } } },
        },
      },
    });

    return cases.map((c) => ({
      id: c.id,
      status: c.status,
      openedAt: c.createdAt,
      subjectRequestedAt: c.subjectRequestedAt,
      ageHours: Math.round((Date.now() - c.createdAt.getTime()) / 3_600_000),
      surface: c.assessment.surface,
      score: c.assessment.score,
      outcome: c.assessment.outcome,
      signals: c.assessment.signals,
      subject: c.assessment.subjectType
        ? { type: c.assessment.subjectType, id: c.assessment.subjectId }
        : null,
      user: c.assessment.user,
    }));
  });

  app.post("/risk/queue/:id/decide", admin, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const { approve, note } = z
      .object({ approve: z.boolean(), note: z.string().max(1000).optional() })
      .parse(request.body);

    const reviewCase = await prisma.reviewCase.findUnique({
      where: { id },
      include: { assessment: true },
    });
    if (!reviewCase) throw notFound("Review case");
    if (reviewCase.status !== "OPEN") {
      throw badRequest("ALREADY_DECIDED", `This case is ${reviewCase.status}.`);
    }

    const updated = await prisma.reviewCase.update({
      where: { id },
      data: {
        status: approve ? "APPROVED" : "REJECTED",
        decidedBy: request.userId ?? null,
        decidedAt: new Date(),
        decisionNote: note ?? null,
      },
    });

    // The human decision is the record of record, so it is audited separately
    // from the automated assessment that preceded it.
    await prisma.auditLog.create({
      data: {
        actorType: "ADMIN",
        actorId: request.userId ?? null,
        action: approve ? "RISK_REVIEW_APPROVED" : "RISK_REVIEW_REJECTED",
        entityType: "RiskAssessment",
        entityId: reviewCase.assessmentId,
        metadata: { note: note ?? null, score: reviewCase.assessment.score },
      },
    });

    observe("risk.review_hours", (Date.now() - reviewCase.createdAt.getTime()) / 3_600_000, {
      outcome: approve ? "approved" : "rejected",
    });

    return { status: updated.status };
  });

  /** Block a device. Only ever a human action, after confirmed abuse. */
  app.post("/risk/devices/:fingerprint/block", admin, async (request) => {
    const { fingerprint } = z.object({ fingerprint: z.string() }).parse(request.params);
    const { reason } = z.object({ reason: z.string().min(5).max(500) }).parse(request.body);

    const device = await prisma.knownDevice.update({
      where: { fingerprint },
      data: { blockedAt: new Date(), blockedReason: reason },
    });

    const linked = await prisma.deviceAccount.count({ where: { deviceId: device.id } });
    return { blocked: true, linkedAccounts: linked };
  });

  /**
   * Collusion report.
   *
   * Flags pairings for investigation only. Acting on this automatically would be
   * an employment decision about a courier taken by a scoring function, which is
   * exactly what the Platform Work Directive exists to prevent.
   */
  app.get("/risk/collusion", admin, async () => {
    const pairs = await prisma.$queryRaw<
      { courierId: string; userId: string; pair_orders: bigint; pair_issues: bigint }[]
    >`
      SELECT o."courierId"           AS "courierId",
             o."userId"              AS "userId",
             COUNT(*)                AS pair_orders,
             COUNT(ce.id)            AS pair_issues
      FROM "Order" o
      LEFT JOIN "CreditEntry" ce
        ON ce."orderId" = o.id
       AND ce.amount > 0
       AND ce.reason IN ('REFUND_GROCERY_ISSUE', 'REFUND_CANCELLATION', 'GOODWILL')
      WHERE o."courierId" IS NOT NULL
        AND o.status IN ('DELIVERED', 'SETTLED')
      GROUP BY o."courierId", o."userId"
      HAVING COUNT(*) >= 4
      LIMIT 500
    `;

    const findings = [];
    for (const pair of pairs) {
      const [courierTotal, courierIssues] = await Promise.all([
        prisma.order.count({
          where: { courierId: pair.courierId, status: { in: ["DELIVERED", "SETTLED"] } },
        }),
        prisma.creditEntry.count({
          where: {
            order: { courierId: pair.courierId },
            amount: { gt: 0 },
            reason: { in: ["REFUND_GROCERY_ISSUE", "REFUND_CANCELLATION", "GOODWILL"] },
          },
        }),
      ]);

      const verdict = assessCollusion({
        pairOrderCount: Number(pair.pair_orders),
        pairIssueCount: Number(pair.pair_issues),
        courierBaselineIssueRate: courierTotal > 0 ? courierIssues / courierTotal : 0,
        courierTotalOrders: courierTotal,
      });

      if (verdict.suspicious) {
        findings.push({
          courierId: pair.courierId,
          userId: pair.userId,
          pairOrders: Number(pair.pair_orders),
          pairIssues: Number(pair.pair_issues),
          pairIssueRate: Math.round(verdict.pairIssueRate * 100) / 100,
          courierBaselineIssueRate: courierTotal > 0 ? Math.round((courierIssues / courierTotal) * 100) / 100 : 0,
          reason: verdict.reason,
        });
      }
    }

    return {
      findings,
      note: "For investigation only. No automated action is taken against a courier on this basis.",
    };
  });
}

// ---------------------------------------------------------------------------
// Used by checkout, top-up and refund
// ---------------------------------------------------------------------------

export interface GateResult {
  assessment: RiskAssessment;
  assessmentId: string;
  allowed: boolean;
}

/**
 * Score a transaction and record the decision.
 *
 * Returns rather than throws, so each caller decides what a REVIEW means for
 * its own surface: checkout can let a reviewed order through and settle it
 * later, while a top-up should not credit spendable balance until a human says so.
 */
export async function gate(
  surface: RiskSurface,
  userId: string,
  options: {
    amountCents?: number;
    methodId?: string | null;
    fullyCreditFunded?: boolean;
    promoCode?: string | null;
    firstOrderPromo?: boolean;
    subjectType?: string;
    subjectId?: string;
  } = {},
): Promise<GateResult> {
  const [account, velocity] = await Promise.all([
    accountFacts(userId),
    velocityFacts(userId),
  ]);

  const transaction =
    options.amountCents != null
      ? await transactionFacts(userId, {
          amountCents: options.amountCents,
          methodId: options.methodId ?? null,
          fullyCreditFunded: options.fullyCreditFunded,
          promoCode: options.promoCode ?? null,
          firstOrderPromo: options.firstOrderPromo,
        })
      : undefined;

  const assessment = assessRisk({ surface, account, velocity, transaction });

  const stored = await prisma.$transaction(async (tx) => {
    const record = await tx.riskAssessment.create({
      data: {
        userId,
        surface,
        score: assessment.score,
        outcome: assessment.decision,
        signals: assessment.signals as never,
        subjectType: options.subjectType ?? null,
        subjectId: options.subjectId ?? null,
      },
    });

    // Anything not allowed opens a case. An automated block with no human path
    // is the thing Art. 22 forbids.
    if (assessment.decision !== "ALLOW") {
      await tx.reviewCase.create({ data: { assessmentId: record.id } });

      await emit(
        tx,
        "risk.flagged",
        {
          userId,
          surface,
          score: assessment.score,
          decision: assessment.decision,
          reasons: assessment.signals.filter((s) => s.weight > 0).map((s) => s.code),
        },
        {
          aggregate: "user",
          aggregateId: userId,
          correlationId: correlationId(),
          actorType: "SYSTEM",
        },
      );
    }

    return record;
  });

  increment("risk.decision", { surface, outcome: assessment.decision });
  observe("risk.score", assessment.score, { surface });

  return {
    assessment,
    assessmentId: stored.id,
    allowed: assessment.decision === "ALLOW",
  };
}

/** Decide whether a referral bonus pays out. */
export async function gateReferral(referralId: string) {
  const referral = await prisma.referral.findUniqueOrThrow({
    where: { id: referralId },
    include: {
      referrer: { select: { id: true } },
      referee: { select: { id: true } },
    },
  });

  const [referrerFacts, refereeFacts, circular, referrerVolume] = await Promise.all([
    accountFacts(referral.referrerId),
    accountFacts(referral.refereeId),
    prisma.referral.findFirst({
      where: { referrerId: referral.refereeId, refereeId: referral.referrerId },
    }),
    prisma.referral.findMany({
      where: {
        referrerId: referral.referrerId,
        createdAt: { gte: new Date(Date.now() - 30 * 86_400_000) },
      },
      select: { refereeId: true },
    }),
  ]);

  // Shared identity is computed from the link graph rather than trusting
  // anything the client says about itself.
  const [referrerDevices, refereeDevices, referrerMethods, refereeMethods] = await Promise.all([
    prisma.deviceAccount.findMany({ where: { userId: referral.referrerId }, select: { deviceId: true } }),
    prisma.deviceAccount.findMany({ where: { userId: referral.refereeId }, select: { deviceId: true } }),
    prisma.paymentMethod.findMany({
      where: { userId: referral.referrerId, fingerprint: { not: null } },
      select: { fingerprint: true },
    }),
    prisma.paymentMethod.findMany({
      where: { userId: referral.refereeId, fingerprint: { not: null } },
      select: { fingerprint: true },
    }),
  ]);

  const deviceOverlap = referrerDevices.some((d) =>
    refereeDevices.some((r) => r.deviceId === d.deviceId),
  );
  const methodOverlap = referrerMethods.some((m) =>
    refereeMethods.some((r) => r.fingerprint === m.fingerprint),
  );

  const [referrerAddress, refereeAddress] = await Promise.all([
    prisma.address.findFirst({ where: { userId: referral.referrerId, isDefault: true } }),
    prisma.address.findFirst({ where: { userId: referral.refereeId, isDefault: true } }),
  ]);
  const addressOverlap =
    referrerAddress != null &&
    refereeAddress != null &&
    referrerAddress.postalCode === refereeAddress.postalCode &&
    referrerAddress.street === refereeAddress.street &&
    referrerAddress.houseNumber === refereeAddress.houseNumber;

  // Churn across this referrer's referees: volume is good, volume where nobody
  // ever orders twice is a farm.
  const refereeIds = referrerVolume.map((r) => r.refereeId);
  const activeReferees = refereeIds.length
    ? await prisma.order.findMany({
        where: { userId: { in: refereeIds }, status: { in: ["DELIVERED", "SETTLED"] } },
        select: { userId: true },
        distinct: ["userId"],
      })
    : [];
  const churnRate = refereeIds.length
    ? 1 - activeReferees.length / refereeIds.length
    : 0;

  const verdict = assessReferral({
    referrerId: referral.referrerId,
    refereeId: referral.refereeId,
    sharedDevice: deviceOverlap,
    sharedPaymentMethod: methodOverlap,
    sharedAddress: addressOverlap,
    circular: circular != null,
    referrerReferralsLast30d: referrerVolume.length,
    refereeChurnRate: churnRate,
  });

  void referrerFacts;
  void refereeFacts;

  await prisma.referral.update({
    where: { id: referralId },
    data: {
      status: verdict.payable ? "APPROVED" : verdict.holdForReview ? "HELD" : "REJECTED",
      rejectReason: verdict.reason,
    },
  });

  return verdict;
}
