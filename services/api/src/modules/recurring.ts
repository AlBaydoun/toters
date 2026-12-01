import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { AppError, badRequest, notFound } from "../lib/errors.js";
import { emit } from "../lib/outbox.js";
import { correlationId } from "../lib/observability.js";
import { releaseOrderFunds } from "../lib/settlement.js";
import { placeOrder, priceCart, type Basket } from "./checkout.js";
import { authoriseOrder } from "./payments.js";
import { recurring as rec } from "@liefero/shared";

/**
 * Recurring orders: "my groceries every Tuesday at 18:00".
 *
 * Three rules shape everything here:
 *
 *  - The template stores what to buy, never what it cost. Each run is priced
 *    from the catalogue at that moment, through the same checkout as any other
 *    order — every gate, every legal check, the price recomputed server-side.
 *  - The customer sets a price ceiling when they set it up. A run that would
 *    cost more is not placed; they are asked instead. We never take more than
 *    someone agreed to, which is the same rule as over-capture elsewhere.
 *  - Nobody is watching a run, so it is authorised off-session. A bank that
 *    asks for SCA gets a released hold and a notification, never a stuck order.
 */

/** A run that comes due later than this (the worker was down) is skipped, not placed late. */
export const LATE_LIMIT_MS = 2 * 3_600_000;

const itemSchema = z.object({
  productId: z.string(),
  quantity: z.number().int().min(1).max(50),
  optionIds: z.array(z.string()).max(20).default([]),
});

const createSchema = z.object({
  merchantId: z.string(),
  addressId: z.string(),
  frequency: z.enum(["WEEKLY", "BIWEEKLY"]),
  weekday: z.number().int().min(0).max(6),
  localTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  /** The most a run may cost without asking, gross cents. Explicit, never defaulted. */
  priceCeiling: z.number().int().min(1),
  items: z.array(itemSchema).min(1).max(60),
});

export default async function recurringRoutes(app: FastifyInstance) {
  const customer = { preHandler: app.requireActor("CUSTOMER") };

  app.get("/me/recurring", customer, async (request) => {
    const rows = await prisma.recurringOrder.findMany({
      where: { userId: request.userId!, status: { not: "CANCELLED" } },
      include: { merchant: { select: { name: true } } },
      orderBy: { createdAt: "desc" },
    });
    return rows.map((row) => ({
      ...summary(row),
      merchantName: row.merchant.name,
      upcoming: row.status === "ACTIVE"
        ? rec.nextOccurrences(ruleOf(row), Date.now(), 4).map((t) => new Date(t).toISOString())
        : [],
    }));
  });

  app.post("/me/recurring", customer, async (request, reply) => {
    const body = createSchema.parse(request.body);
    const userId = request.userId!;

    const address = await prisma.address.findFirst({ where: { id: body.addressId, userId } });
    if (!address) throw notFound("Address");

    // Price it now, through checkout's own pricing, so the customer sets the
    // ceiling against a real number and items that cannot be sold are caught
    // at setup rather than on the first Tuesday.
    const basket: Basket = { kind: "ITEMS", merchantId: body.merchantId, items: body.items, source: "RECURRING", sourceId: "setup" };
    const { quote, dropped } = await priceCart(userId, { addressId: body.addressId, tipAmount: 0, useCredit: false, fulfilmentMode: "ASAP" }, basket);
    if (dropped.length > 0) {
      throw badRequest("ITEMS_UNAVAILABLE", "Some items are not available from this store.", { productIds: dropped });
    }
    if (body.priceCeiling < quote.grandTotal) {
      throw badRequest("CEILING_BELOW_PRICE", "The limit is below what this order costs today.", {
        currentTotal: quote.grandTotal,
      });
    }

    const now = Date.now();
    const anchor = rec.nextOccurrences(
      { frequency: body.frequency, weekday: body.weekday, localTime: body.localTime, anchor: now },
      now,
      1,
    )[0]!;

    const created = await prisma.recurringOrder.create({
      data: {
        userId,
        merchantId: body.merchantId,
        addressId: body.addressId,
        frequency: body.frequency,
        weekday: body.weekday,
        localTime: body.localTime,
        anchor: new Date(anchor),
        priceCeiling: body.priceCeiling,
        items: body.items,
        nextRunAt: new Date(anchor),
      },
    });
    reply.code(201);
    return { ...summary(created), currentTotal: quote.grandTotal };
  });

  app.patch("/me/recurring/:id", customer, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const body = z
      .object({
        status: z.enum(["ACTIVE", "PAUSED"]).optional(),
        skipNext: z.boolean().optional(),
        priceCeiling: z.number().int().min(1).optional(),
      })
      .parse(request.body);

    const row = await prisma.recurringOrder.findFirst({ where: { id, userId: request.userId!, status: { not: "CANCELLED" } } });
    if (!row) throw notFound("Recurring order");

    // Resuming starts from the next occurrence after now, never a backlog.
    const resuming = body.status === "ACTIVE" && row.status !== "ACTIVE";
    const updated = await prisma.recurringOrder.update({
      where: { id },
      data: {
        ...body,
        ...(resuming
          ? { consecutiveFailures: 0, nextRunAt: new Date(rec.nextOccurrences(ruleOf(row), Date.now(), 1)[0]!) }
          : {}),
      },
    });
    return summary(updated);
  });

  app.delete("/me/recurring/:id", customer, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const updated = await prisma.recurringOrder.updateMany({
      where: { id, userId: request.userId! },
      data: { status: "CANCELLED", nextRunAt: null },
    });
    if (updated.count === 0) throw notFound("Recurring order");
    return { status: "CANCELLED" };
  });

  /**
   * Order this one now, at today's price. The answer to "your order costs more
   * than your limit": the customer looks at the new total and says yes.
   */
  app.post("/me/recurring/:id/run-now", customer, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const row = await prisma.recurringOrder.findFirst({ where: { id, userId: request.userId!, status: { not: "CANCELLED" } } });
    if (!row) throw notFound("Recurring order");
    // On-session: the customer is here and can complete SCA if asked.
    const result = await placeRun(row, { offSession: false });
    return result;
  });
}

type Row = Awaited<ReturnType<typeof prisma.recurringOrder.findFirstOrThrow>>;

function ruleOf(row: Pick<Row, "frequency" | "weekday" | "localTime" | "anchor">): rec.RecurrenceRule {
  return {
    frequency: row.frequency as rec.Frequency,
    weekday: row.weekday,
    localTime: row.localTime,
    anchor: row.anchor.getTime(),
  };
}

function summary(row: Row) {
  return {
    id: row.id,
    status: row.status,
    frequency: row.frequency,
    weekday: row.weekday,
    localTime: row.localTime,
    priceCeiling: row.priceCeiling,
    nextRunAt: row.nextRunAt?.toISOString() ?? null,
    skipNext: row.skipNext,
  };
}

function basketOf(row: Row): Basket {
  return {
    kind: "ITEMS",
    merchantId: row.merchantId,
    items: z.array(itemSchema).parse(row.items),
    source: "RECURRING",
    sourceId: row.id,
  };
}

/** Place one run through checkout and authorise it. Cancels cleanly if payment fails. */
async function placeRun(row: Row, options: { offSession: boolean }) {
  const { order } = await placeOrder(
    row.userId,
    { addressId: row.addressId, tipAmount: 0, useCredit: false, fulfilmentMode: "ASAP" },
    basketOf(row),
  );

  try {
    const payment = await authoriseOrder(row.userId, order.id, null, { offSession: options.offSession });
    await prisma.recurringOrder.update({
      where: { id: row.id },
      data: { consecutiveFailures: 0, lastOrderId: order.id },
    });
    return { outcome: "PLACED" as const, orderId: order.id, grandTotal: order.grandTotal, payment };
  } catch (error) {
    // Do not leave a PENDING_PAYMENT order behind for a payment nobody will
    // complete. Cancel it through the normal unwind.
    await prisma.$transaction(async (tx) => {
      await tx.order.updateMany({
        where: { id: order.id, status: "PENDING_PAYMENT" },
        data: { status: "CANCELLED", cancelledAt: new Date(), cancellationReason: "RECURRING_PAYMENT_FAILED", cancellationCharge: 0 },
      });
      await emit(tx, "order.cancelled", { charge: 0, reason: "RECURRING_PAYMENT_FAILED" }, {
        aggregate: "order", aggregateId: order.id, correlationId: correlationId(), actorType: "SYSTEM",
      });
    });
    await releaseOrderFunds(order.id, 0).catch(() => undefined);
    await prisma.recurringOrder.update({
      where: { id: row.id },
      data: { consecutiveFailures: { increment: 1 } },
    });
    if (!options.offSession) throw error;
    return { outcome: "PAYMENT_FAILED" as const, orderId: order.id, reason: error instanceof AppError ? error.code : "DECLINED" };
  }
}

/**
 * The scheduler tick: reminders a day ahead, then due runs.
 *
 * Each due run is claimed by moving nextRunAt forward with a conditional update
 * before anything is placed, so two overlapping ticks cannot place the same
 * Tuesday twice.
 */
export async function runRecurringOrders(now = new Date()) {
  const report = { reminded: 0, placed: 0, skipped: 0, needsConfirmation: 0, paused: 0, failed: 0, errors: 0 };

  // 1. Reminders — SEPA requires pre-notification, and everyone deserves it.
  const upcoming = await prisma.recurringOrder.findMany({
    where: { status: "ACTIVE", nextRunAt: { gt: now, lte: new Date(now.getTime() + 24 * 3_600_000) } },
  });
  for (const row of upcoming) {
    if (row.reminderSentFor?.getTime() === row.nextRunAt!.getTime()) continue;
    if (rec.reminderAt(row.nextRunAt!.getTime()) > now.getTime()) continue;
    const claimed = await prisma.recurringOrder.updateMany({
      where: { id: row.id, nextRunAt: row.nextRunAt, OR: [{ reminderSentFor: null }, { reminderSentFor: { not: row.nextRunAt! } }] },
      data: { reminderSentFor: row.nextRunAt },
    });
    if (claimed.count !== 1) continue;
    await prisma.$transaction((tx) =>
      emit(tx, "recurring.reminder", { userId: row.userId, runAt: row.nextRunAt!.toISOString(), priceCeiling: row.priceCeiling }, {
        aggregate: "recurring", aggregateId: row.id, correlationId: correlationId(), actorType: "SYSTEM",
      }),
    );
    report.reminded += 1;
  }

  // 2. Due runs.
  const due = await prisma.recurringOrder.findMany({
    where: { status: "ACTIVE", nextRunAt: { lte: now } },
    take: 200,
  });
  for (const row of due) {
    try {
      const occurrence = row.nextRunAt!;
      const next = rec.nextOccurrences(ruleOf(row), Math.max(now.getTime(), occurrence.getTime()), 1)[0]!;
      const claimed = await prisma.recurringOrder.updateMany({
        where: { id: row.id, status: "ACTIVE", nextRunAt: occurrence },
        data: { nextRunAt: new Date(next), lastRunAt: now, skipNext: false },
      });
      if (claimed.count !== 1) continue;

      const outcome = await runOne(row, occurrence, now);
      report[outcome] += 1;
      await prisma.$transaction((tx) =>
        emit(tx, "recurring.run", { userId: row.userId, occurrence: occurrence.toISOString(), outcome }, {
          aggregate: "recurring", aggregateId: row.id, correlationId: correlationId(), actorType: "SYSTEM",
        }),
      );
    } catch {
      report.errors += 1;
    }
  }
  return report;
}

type Outcome = "placed" | "skipped" | "needsConfirmation" | "paused" | "failed";

async function runOne(row: Row, occurrence: Date, now: Date): Promise<Outcome> {
  if (now.getTime() - occurrence.getTime() > LATE_LIMIT_MS) return "skipped";

  const priced = await priceCart(
    row.userId,
    { addressId: row.addressId, tipAmount: 0, useCredit: false, fulfilmentMode: "ASAP" },
    basketOf(row),
  ).catch(() => null);
  // Store closed for good, address gone, every item unavailable: nothing to place.
  if (!priced || priced.lines.length === 0) return "skipped";

  const decision = rec.decideRun({
    basketTotal: priced.quote.grandTotal,
    priceCeiling: row.priceCeiling,
    skipped: row.skipNext,
    consecutiveFailures: row.consecutiveFailures,
  });

  if (decision.decision === "SKIP") return "skipped";
  if (decision.decision === "PAUSE") {
    await prisma.recurringOrder.update({ where: { id: row.id }, data: { status: "PAUSED", nextRunAt: null } });
    return "paused";
  }
  if (decision.decision === "NEEDS_CONFIRMATION") return "needsConfirmation";

  const result = await placeRun(row, { offSession: true }).catch(() => null);
  return result?.outcome === "PLACED" ? "placed" : "failed";
}
