import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { notFound } from "../lib/errors.js";
import { on } from "../lib/outbox.js";
import { env } from "../lib/env.js";
import { esc, sendOnce } from "../lib/mailer.js";
import { renderReceipt, type ReceiptOrder } from "../lib/receipt.js";
import { formatEur, subscription as sub } from "@liefero/shared";

/**
 * Customer email, driven by domain events.
 *
 * Every email is triggered by an event that was written in the same
 * transaction as the change it reports, and sent at most once per
 * (kind, subject) — so a delivery is always followed by exactly one receipt,
 * and a cancellation by exactly one confirmation.
 */

export async function loadReceiptOrder(orderId: string): Promise<(ReceiptOrder & { userId: string }) | null> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      items: true,
      payments: true,
      merchant: { select: { id: true, type: true, legalName: true, legalAddress: true, vatId: true } },
      fulfilments: { include: { merchant: { select: { id: true, legalName: true, legalAddress: true, vatId: true } } } },
    },
  });
  if (!order) return null;
  return {
    ...order,
    fulfilmentMerchants: order.fulfilments.map((f) => f.merchant),
    cardPaid: order.payments
      .filter((p) => p.providerRef)
      .reduce((sum, p) => sum + p.capturedAmount - p.refundedAmount, 0),
  };
}

export default async function emailRoutes(app: FastifyInstance) {
  /** The same receipt as the email, in the app — for customers without an email address. */
  app.get("/orders/:id/receipt", { preHandler: app.requireActor("CUSTOMER") }, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const owned = await prisma.order.findFirst({ where: { id, userId: request.userId! }, select: { deliveredAt: true } });
    if (!owned) throw notFound("Order");
    if (!owned.deliveredAt) throw notFound("Receipt");
    const order = await loadReceiptOrder(id);
    const receipt = renderReceipt(order!);
    return { subject: receipt.subject, text: receipt.text, invoices: receipt.invoices };
  });
}

export function registerEmailHandlers(): void {
  on("email.receipt", ["order.delivered"], async (_payload, ctx) => {
    const order = await loadReceiptOrder(ctx.aggregateId);
    if (!order) return;
    const user = await prisma.user.findUnique({ where: { id: order.userId }, select: { email: true } });
    const receipt = renderReceipt(order);
    await sendOnce({
      userId: order.userId,
      kind: "RECEIPT",
      dedupeKey: `receipt:${ctx.aggregateId}`,
      to: user?.email ?? null,
      email: { subject: receipt.subject, text: receipt.text, html: receipt.html },
    });
  });

  /**
   * §312k(4) BGB: the cancellation confirmation, on a durable medium, stating
   * the contract, when the notice arrived and when it takes effect.
   */
  on("email.subscription_cancelled", ["subscription.cancelled"], async (payload, ctx) => {
    const data = payload as { receivedAt: string; effectiveAt: string };
    const row = await prisma.subscription.findUnique({
      where: { id: ctx.aggregateId },
      include: { user: { select: { email: true } } },
    });
    if (!row) return;
    const plan = sub.PLANS[row.planCode];
    const received = new Date(data.receivedAt).toLocaleString("de-DE", { timeZone: "Europe/Berlin" });
    const effective = new Date(data.effectiveAt).toLocaleDateString("de-DE", { timeZone: "Europe/Berlin" });
    const contract = `Liefero Plus (${plan?.interval === "ANNUAL" ? "jährlich" : "monatlich"}), Vertragsnummer ${row.id}`;
    const text = [
      "Bestätigung deiner Kündigung",
      "",
      `Vertrag: ${contract}`,
      `Kündigung eingegangen am: ${received}`,
      `Wirksam zum: ${effective}`,
      "",
      "Bis dahin kannst du Plus weiter nutzen. Danach wird nichts mehr abgebucht.",
      "",
      `${env.LEGAL_ENTITY_NAME}, ${env.LEGAL_ENTITY_ADDRESS}`,
    ].join("\n");
    await sendOnce({
      userId: row.userId,
      kind: "SUBSCRIPTION_CANCELLED",
      dedupeKey: `sub-cancel:${row.id}:${data.receivedAt}`,
      to: row.user.email,
      email: {
        subject: "Bestätigung deiner Kündigung von Liefero Plus",
        text,
        html: `<!doctype html><html lang="de"><body style="font-family:system-ui,sans-serif">${text
          .split("\n")
          .map((l) => (l ? `<p style="margin:4px 0">${esc(l)}</p>` : "<br>"))
          .join("")}</body></html>`,
      },
    });
  });

  on("email.support_opened", ["support.case_opened"], async (_payload, ctx) => {
    const row = await prisma.supportCase.findUnique({
      where: { id: ctx.aggregateId },
      include: { user: { select: { email: true } }, order: { select: { reference: true } } },
    });
    if (!row || row.decision === "AUTO_APPROVE") return; // The resolution email says it all.
    const by = row.respondBy.toLocaleString("de-DE", { timeZone: "Europe/Berlin", dateStyle: "short", timeStyle: "short" });
    const text = `Wir haben deine Meldung zu Bestellung ${row.order.reference} erhalten und melden uns spätestens am ${by}.`;
    await sendOnce({
      userId: row.userId, kind: "SUPPORT_OPENED", dedupeKey: `support-open:${row.id}`, to: row.user.email,
      email: { subject: `Deine Meldung zu ${row.order.reference}`, text, html: `<p>${esc(text)}</p>` },
    });
  });

  on("email.support_resolved", ["support.case_resolved"], async (_payload, ctx) => {
    const row = await prisma.supportCase.findUnique({
      where: { id: ctx.aggregateId },
      include: { user: { select: { email: true } }, order: { select: { reference: true } } },
    });
    if (!row) return;
    const text =
      row.status === "RESOLVED"
        ? `${formatEur(row.refundedAmount)} ${row.remedy === "CREDIT" ? "wurden deinem Guthaben gutgeschrieben" : "werden auf dein Zahlungsmittel zurückerstattet"} (Bestellung ${row.order.reference}).`
        : `Wir konnten deine Meldung zu Bestellung ${row.order.reference} nicht erstatten. Begründung: ${row.resolutionNote ?? "—"}. ` +
          `Antworte einfach auf diese E-Mail, wenn du anderer Meinung bist.`;
    await sendOnce({
      userId: row.userId, kind: "SUPPORT_RESOLVED", dedupeKey: `support-resolved:${row.id}`, to: row.user.email,
      email: { subject: `Deine Meldung zu ${row.order.reference}`, text, html: `<p>${esc(text)}</p>` },
    });
  });

  /** A day ahead of each recurring run — the SEPA pre-notification, and a chance to skip. */
  on("email.recurring_reminder", ["recurring.reminder"], async (payload, ctx) => {
    const data = payload as { userId: string; runAt: string; priceCeiling: number };
    const user = await prisma.user.findUnique({ where: { id: data.userId }, select: { email: true } });
    const when = new Date(data.runAt).toLocaleString("de-DE", { timeZone: "Europe/Berlin", weekday: "long", hour: "2-digit", minute: "2-digit" });
    const text =
      `Deine regelmäßige Bestellung wird ${when} aufgegeben, höchstens ${formatEur(data.priceCeiling)}. ` +
      "Du kannst sie in der App überspringen oder pausieren.";
    await sendOnce({
      userId: data.userId, kind: "RECURRING_REMINDER", dedupeKey: `recurring:${ctx.aggregateId}:${data.runAt}`,
      to: user?.email ?? null,
      email: { subject: "Morgen kommt deine regelmäßige Bestellung", text, html: `<p>${esc(text)}</p>` },
    });
  });
}
