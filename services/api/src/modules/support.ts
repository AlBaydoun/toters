import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { badRequest, conflict, notFound } from "../lib/errors.js";
import { emit } from "../lib/outbox.js";
import { correlationId } from "../lib/observability.js";
import { gate } from "./risk.js";
import { refundOrder } from "./payments.js";
import { mediaStorage } from "../lib/storage.js";
import { support as rules } from "@liefero/shared";

/**
 * "Something was wrong with my order."
 *
 * The customer names the items, says what was wrong and chooses the remedy:
 * money back to how they paid, or credit. Small, plausible claims are settled
 * on the spot; the rest go to a person with a promised answer time, which the
 * staff queue is sorted by.
 *
 * Outside the in-app window the customer is pointed to support rather than
 * refused: the window is for self-service, not a limit on their legal rights.
 */

const reportSchema = z.object({
  kind: z.enum(rules.ISSUE_KINDS),
  remedy: z.enum(["REFUND_TO_PAYMENT", "CREDIT"]),
  items: z.array(z.object({ orderItemId: z.string(), quantity: z.number().int().min(1).max(50) })).max(50).default([]),
  description: z.string().trim().max(1000).optional(),
  photoMediaIds: z.array(z.string()).max(5).default([]),
});

export default async function supportRoutes(app: FastifyInstance) {
  const customer = { preHandler: app.requireActor("CUSTOMER") };
  const staff = { preHandler: app.requireAdmin("SUPPORT") };

  app.post("/orders/:id/issues", customer, async (request, reply) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const body = reportSchema.parse(request.body);
    const userId = request.userId!;

    const order = await prisma.order.findFirst({
      where: { id, userId },
      include: { items: true, payments: true },
    });
    if (!order) throw notFound("Order");
    if (!order.deliveredAt || !["DELIVERED", "SETTLED"].includes(order.status)) {
      throw badRequest("NOT_DELIVERED", "Probleme mit einer Bestellung kannst du nach der Lieferung melden.");
    }
    if (!rules.withinReportWindow(order.deliveredAt.getTime(), Date.now())) {
      throw badRequest(
        "REPORT_WINDOW_CLOSED",
        `Die Meldung in der App ist bis ${rules.REPORT_WINDOW_HOURS} Stunden nach der Lieferung möglich. ` +
          "Schreib uns bitte an den Support — deine gesetzlichen Rechte bleiben davon unberührt.",
      );
    }

    const itemKind = rules.ITEM_KINDS.includes(body.kind);
    if (itemKind && body.items.length === 0) {
      throw badRequest("ITEMS_REQUIRED", "Wähle die betroffenen Artikel aus.");
    }
    const unknown = body.items.filter((i) => !order.items.some((line) => line.id === i.orderItemId));
    if (unknown.length > 0) throw badRequest("UNKNOWN_ITEMS", "Diese Artikel gehören nicht zu der Bestellung.");

    if (body.photoMediaIds.length > 0) {
      const mine = await prisma.mediaAsset.count({ where: { id: { in: body.photoMediaIds }, uploadedBy: userId } });
      if (mine !== body.photoMediaIds.length) throw badRequest("UNKNOWN_PHOTOS", "Ein Foto konnte nicht zugeordnet werden.");
    }

    const open = await prisma.supportCase.findFirst({ where: { orderId: id, status: "OPEN" } });
    if (open) throw conflict("CASE_ALREADY_OPEN", "Zu dieser Bestellung ist schon eine Meldung in Bearbeitung.");

    const amount = itemKind
      ? rules.claimValue(
          order.items.map((l) => ({ orderItemId: l.id, quantity: l.quantity, lineTotal: l.lineTotal })),
          body.items,
        )
      : 0;

    const since = new Date(Date.now() - 30 * 86_400_000);
    const [recentApproved, risk] = await Promise.all([
      prisma.supportCase.count({
        where: { userId, status: "RESOLVED", refundedAmount: { gt: 0 }, createdAt: { gte: since } },
      }),
      gate("REFUND", userId, { amountCents: amount, subjectType: "order", subjectId: id }),
    ]);
    const card = order.payments.find((p) => p.providerRef && p.capturedAmount - p.refundedAmount > 0);

    const decision = rules.decideClaim({
      kind: body.kind,
      amount,
      remedy: body.remedy,
      recentApproved,
      riskAllows: risk.assessment.decision === "ALLOW",
      refundableToPayment: card != null,
    });

    const respondBy = new Date(Date.now() + rules.RESPONSE_PROMISE_HOURS * 3_600_000);
    const created = await prisma.$transaction(async (tx) => {
      const row = await tx.supportCase.create({
        data: {
          orderId: id,
          userId,
          kind: body.kind,
          remedy: body.remedy,
          items: body.items,
          description: body.description ?? null,
          photoMediaIds: body.photoMediaIds,
          claimedAmount: amount,
          decision: decision.kind === "AUTO_APPROVE" ? "AUTO_APPROVE" : decision.reason,
          respondBy,
        },
      });
      await emit(tx, "support.case_opened", { orderId: id, kind: body.kind, amount }, {
        aggregate: "support_case", aggregateId: row.id, correlationId: correlationId(), actorType: "CUSTOMER", actorId: userId,
      });
      return row;
    });

    reply.code(201);
    if (decision.kind !== "AUTO_APPROVE") {
      return { id: created.id, status: "OPEN", respondBy, claimedAmount: amount };
    }

    const settled = await settle(created.id, amount, "AUTO", null);
    return settled.ok
      ? { id: created.id, status: "RESOLVED", refunded: amount, remedy: body.remedy }
      // Something prevented the instant refund; a person picks it up instead.
      : { id: created.id, status: "OPEN", respondBy, claimedAmount: amount };
  });

  app.get("/me/issues", customer, async (request) => {
    const rows = await prisma.supportCase.findMany({
      where: { userId: request.userId! },
      orderBy: { createdAt: "desc" },
      take: 50,
      include: { order: { select: { reference: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      orderReference: r.order.reference,
      kind: r.kind,
      status: r.status,
      remedy: r.remedy,
      claimedAmount: r.claimedAmount,
      refundedAmount: r.refundedAmount,
      respondBy: r.respondBy,
      resolvedAt: r.resolvedAt,
      // Shown to the customer when a claim is declined; they are owed a reason.
      resolutionNote: r.resolutionNote,
    }));
  });

  /** Staff queue: open cases, the closest promise first. */
  app.get("/admin/support/cases", staff, async (request) => {
    const { status } = z.object({ status: z.enum(["OPEN", "RESOLVED", "REJECTED"]).default("OPEN") }).parse(request.query);
    const now = Date.now();
    const rows = await prisma.supportCase.findMany({
      where: { status },
      orderBy: status === "OPEN" ? { respondBy: "asc" } : { resolvedAt: "desc" },
      take: 100,
      include: { order: { select: { reference: true, grandTotal: true, items: true } } },
    });
    // Photos as short-lived signed links: staff see them, nobody keeps a URL.
    const media = await prisma.mediaAsset.findMany({
      where: { id: { in: rows.flatMap((r) => r.photoMediaIds) } },
      select: { id: true, storageKey: true },
    });
    return Promise.all(rows.map(async (r) => ({
      ...r,
      overdue: r.status === "OPEN" && r.respondBy.getTime() < now,
      photoUrls: await Promise.all(
        media.filter((m) => r.photoMediaIds.includes(m.id)).map((m) => mediaStorage.signedUrl(m.storageKey, 900)),
      ),
    })));
  });

  app.post("/admin/support/cases/:id/resolve", staff, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const body = z
      .object({
        approve: z.boolean(),
        /** Defaults to the claimed amount; may be lower or, for goodwill, higher. */
        amount: z.number().int().min(1).optional(),
        note: z.string().trim().max(1000).optional(),
      })
      .refine((b) => b.approve || (b.note && b.note.length > 0), {
        message: "A declined case needs a reason the customer can read.",
      })
      .parse(request.body);

    const row = await prisma.supportCase.findUnique({ where: { id } });
    if (!row) throw notFound("Support case");
    if (row.status !== "OPEN") return { id, status: row.status };

    if (!body.approve) {
      const moved = await prisma.supportCase.updateMany({
        where: { id, status: "OPEN" },
        data: { status: "REJECTED", resolvedAt: new Date(), resolvedBy: request.userId ?? null, resolutionNote: body.note },
      });
      if (moved.count === 1) await announceResolution(id, row.userId);
      return { id, status: "REJECTED" };
    }

    const result = await settle(id, body.amount ?? row.claimedAmount, request.userId ?? "STAFF", body.note ?? null);
    if (!result.ok) throw badRequest("REFUND_FAILED", result.error);
    return { id, status: "RESOLVED", refunded: body.amount ?? row.claimedAmount };
  });
}

/**
 * Pay out a case. Claimed first with a conditional update, so two staff members
 * (or a retry) cannot pay the same case twice; released again if the refund
 * itself fails.
 */
async function settle(caseId: string, amount: number, resolvedBy: string, note: string | null) {
  const claimed = await prisma.supportCase.updateMany({
    where: { id: caseId, status: "OPEN" },
    data: { status: "RESOLVED", resolvedAt: new Date(), resolvedBy, resolutionNote: note },
  });
  if (claimed.count !== 1) return { ok: false as const, error: "Case is no longer open." };

  const row = await prisma.supportCase.findUniqueOrThrow({ where: { id: caseId } });
  try {
    // What was claimed is a refund for faulty goods, by the customer's chosen
    // remedy. Anything staff add on top is a goodwill gesture, and goes in as
    // credit: it was never money the customer paid.
    const forGoods = Math.min(amount, row.claimedAmount > 0 ? row.claimedAmount : amount);
    if (forGoods > 0) {
      await refundOrder({ orderId: row.orderId, amount: forGoods, reason: "REFUND_GROCERY_ISSUE", asCredit: row.remedy === "CREDIT" });
    }
    if (amount > forGoods) {
      await refundOrder({ orderId: row.orderId, amount: amount - forGoods, reason: "GOODWILL", asCredit: true });
    }
    await prisma.supportCase.update({ where: { id: caseId }, data: { refundedAmount: amount } });
    await announceResolution(caseId, row.userId);
    return { ok: true as const };
  } catch (error) {
    await prisma.supportCase.update({
      where: { id: caseId },
      data: { status: "OPEN", resolvedAt: null, resolvedBy: null, decision: "REFUND_FAILED" },
    });
    return { ok: false as const, error: error instanceof Error ? error.message : "Refund failed" };
  }
}

async function announceResolution(caseId: string, userId: string) {
  await prisma.$transaction((tx) =>
    emit(tx, "support.case_resolved", { userId }, {
      aggregate: "support_case", aggregateId: caseId, correlationId: correlationId(), actorType: "SYSTEM",
    }),
  );
}
