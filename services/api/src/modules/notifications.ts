import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { badRequest } from "../lib/errors.js";
import { on } from "../lib/outbox.js";
import { isExpoToken, notify } from "../lib/push.js";
import type { AssignmentOfferedPayload } from "@liefero/shared";

/**
 * Push notifications: device registration, and which events notify whom.
 *
 * The texts say what happened and nothing private: "Dein Kurier ist
 * unterwegs", never the address or what was ordered.
 */

export default async function notificationRoutes(app: FastifyInstance) {
  const device = { preHandler: app.requireActor("CUSTOMER", "COURIER") };

  /** Register this device. Re-registering a token moves it to whoever is signed in now. */
  app.post("/me/push-tokens", device, async (request, reply) => {
    const body = z.object({ token: z.string().max(200), platform: z.enum(["ios", "android"]) }).parse(request.body);
    if (!isExpoToken(body.token)) throw badRequest("INVALID_PUSH_TOKEN", "Not a push token.");
    const subjectType = request.actorType === "COURIER" ? "COURIER" : "CUSTOMER";
    const subjectId = subjectType === "COURIER" ? request.courierId! : request.userId!;
    await prisma.pushToken.upsert({
      where: { token: body.token },
      create: { token: body.token, platform: body.platform, subjectType, subjectId },
      // A shared or handed-down phone: the new account takes the token over.
      update: { subjectType, subjectId, platform: body.platform, disabledAt: null, lastSeenAt: new Date() },
    });
    reply.code(204);
  });

  /** On sign-out: this device stops receiving this account's notifications. */
  app.delete("/me/push-tokens", device, async (request, reply) => {
    const { token } = z.object({ token: z.string().max(200) }).parse(request.body);
    const subjectId = request.actorType === "COURIER" ? request.courierId! : request.userId!;
    await prisma.pushToken.deleteMany({ where: { token, subjectId } });
    reply.code(204);
  });
}

async function customerOf(orderId: string) {
  return prisma.order.findUnique({ where: { id: orderId }, select: { userId: true, reference: true } });
}

export function registerNotificationHandlers(): void {
  const toCustomer = (title: string, body: string) => async (_payload: unknown, ctx: { aggregateId: string }) => {
    const order = await customerOf(ctx.aggregateId);
    if (order) await notify("CUSTOMER", order.userId, { title, body, data: { screen: "Tracking", orderId: ctx.aggregateId } });
  };

  on("push.order_accepted", ["order.accepted"], toCustomer("Bestellung angenommen", "Deine Bestellung wird jetzt zubereitet."));
  on("push.order_picked_up", ["order.picked_up"], toCustomer("Unterwegs", "Dein Kurier ist auf dem Weg zu dir."));
  on("push.order_delivered", ["order.delivered"], toCustomer("Geliefert", "Guten Appetit! Wie war's? Du kannst die Lieferung jetzt bewerten."));
  on("push.order_rejected", ["order.rejected"], toCustomer(
    "Bestellung storniert",
    "Das Geschäft konnte deine Bestellung nicht annehmen. Die Reservierung auf deiner Karte wird freigegeben.",
  ));

  on("push.order_partially_rejected", ["order.partially_rejected"], toCustomer(
    "Ein Geschäft kann nicht liefern",
    "Ein Teil deiner Bestellung entfällt und wird nicht berechnet. Der Rest kommt wie geplant. Stornieren kannst du in der App.",
  ));

  // A cancellation the customer did not make (failed age check, failed recurring payment).
  on("push.order_cancelled", ["order.cancelled"], async (payload, ctx) => {
    const reason = (payload as { reason?: string }).reason;
    if (!reason) return; // The customer cancelled it themselves and already knows.
    const order = await customerOf(ctx.aggregateId);
    if (!order) return;
    await notify("CUSTOMER", order.userId, {
      title: "Bestellung storniert",
      body: reason === "RECURRING_PAYMENT_FAILED"
        ? "Deine regelmäßige Bestellung konnte nicht bezahlt werden. Bitte prüfe deine Zahlungsart."
        : "Deine Bestellung wurde storniert. Details findest du in der App.",
      data: { screen: "Tracking", orderId: ctx.aggregateId },
    });
  });

  on("push.support_resolved", ["support.case_resolved"], async (_payload, ctx) => {
    const row = await prisma.supportCase.findUnique({ where: { id: ctx.aggregateId }, select: { userId: true, status: true, orderId: true } });
    if (!row) return;
    await notify("CUSTOMER", row.userId, {
      title: "Antwort auf deine Meldung",
      body: row.status === "RESOLVED" ? "Wir haben dir das Geld erstattet." : "Wir haben deine Meldung geprüft. Details in der App.",
      data: { screen: "Tracking", orderId: row.orderId },
    });
  });

  on("push.recurring_reminder", ["recurring.reminder"], async (payload) => {
    const data = payload as { userId: string };
    await notify("CUSTOMER", data.userId, {
      title: "Morgen kommt deine regelmäßige Bestellung",
      body: "Du kannst sie in der App überspringen oder pausieren.",
      data: { screen: "Recurring" },
    });
  });

  on("push.recurring_attention", ["recurring.run"], async (payload) => {
    const data = payload as { userId: string; outcome: string };
    const body = {
      needsConfirmation: "Deine regelmäßige Bestellung kostet diesmal mehr als dein Limit. Bitte bestätige sie in der App.",
      paused: "Deine regelmäßige Bestellung ist pausiert, weil die Zahlung zweimal fehlgeschlagen ist.",
    }[data.outcome];
    if (body) await notify("CUSTOMER", data.userId, { title: "Regelmäßige Bestellung", body, data: { screen: "Recurring" } });
  });

  on("push.referral_paid", ["referral.paid"], async (payload) => {
    const data = payload as { referrerId: string };
    await notify("CUSTOMER", data.referrerId, {
      title: "Empfehlungsprämie",
      body: "Deine Prämie ist in deinem Guthaben. Danke fürs Weitersagen!",
      data: { screen: "Referral" },
    });
  });

  /**
   * A job offer. The one push the courier app depends on: offers expire in
   * seconds, and a backgrounded app would otherwise only see them on next open.
   */
  on("push.courier_offer", ["assignment.offered"], async (payload) => {
    const data = payload as AssignmentOfferedPayload;
    await notify("COURIER", data.courierId, {
      title: "Neuer Auftrag",
      body: data.batched ? "Ein zusätzlicher Auftrag auf deiner Route." : "Ein Auftrag wartet auf dich.",
      data: { screen: "Offer", orderId: data.orderId, assignmentId: data.assignmentId },
    });
  });
}
