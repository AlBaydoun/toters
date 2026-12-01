import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { badRequest, forbidden, notFound } from "../lib/errors.js";
import { assertOrderActor } from "../plugins/auth.js";
import {
  applyBps,
  assertTransition,
  haversineKm,
  cancellationPolicyFor,
  isActive,
  type ActorType,
  type OrderStatus,
} from "@liefero/shared";
import { emit } from "../lib/outbox.js";
import { correlationId } from "../lib/observability.js";
import { fetchRoute, straightLine } from "../lib/routing.js";
import { mediaStorage } from "../lib/media.js";
import { releaseOrderFunds, cancellationChargeFor } from "../lib/settlement.js";
import { createPsp } from "../lib/psp.js";

const psp = createPsp();

export default async function orderRoutes(app: FastifyInstance) {
  app.get("/orders", { preHandler: app.requireAuth }, async (request) => {
    const orders = await prisma.order.findMany({
      where: { userId: request.userId! },
      orderBy: { createdAt: "desc" },
      take: 50,
      include: { merchant: { select: { name: true, logoUrl: true } }, items: true },
    });
    return orders.map((o) => ({
      id: o.id,
      reference: o.reference,
      status: o.status,
      isActive: isActive(o.status as OrderStatus),
      merchantName: o.merchant?.name ?? "Butler",
      merchantLogo: o.merchant?.logoUrl ?? null,
      grandTotal: o.grandTotal,
      itemCount: o.items.length,
      etaMinutes: o.etaMinutes,
      placedAt: o.placedAt,
      deliveredAt: o.deliveredAt,
    }));
  });

  /** Live tracking payload. Courier position is only exposed once they're en route. */
  app.get("/orders/:id/tracking", { preHandler: app.requireAuth }, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const order = await prisma.order.findFirst({
      where: { id, userId: request.userId! },
      include: {
        merchant: { select: { name: true, latitude: true, longitude: true } },
        address: true,
        courier: {
          select: {
            id: true, firstName: true, ratingAvg: true, ratingCount: true,
            vehicle: true, photoMediaId: true, photoConsentAt: true,
            photoMedia: { select: { storageKey: true } },
          },
        },
        events: { orderBy: { createdAt: "asc" } },
      },
    });
    if (!order) throw notFound("Order");

    let courierPosition = null;
    let route = null;
    let bearing: number | null = null;

    if (order.status === "OUT_FOR_DELIVERY" && order.courierId) {
      // Data minimisation: the customer sees the courier only while the courier
      // is actually delivering to them. Two fixes rather than one, so the client
      // can point the marker the way the courier is actually moving.
      const fixes = await prisma.courierLocation.findMany({
        where: { courierId: order.courierId },
        orderBy: { recordedAt: "desc" },
        take: 2,
      });

      const last = fixes[0];
      if (last) {
        courierPosition = {
          latitude: last.latitude,
          longitude: last.longitude,
          recordedAt: last.recordedAt,
        };

        const previous = fixes[1];
        if (previous) bearing = bearingBetween(previous, last);

        const destination = { latitude: order.address.latitude, longitude: order.address.longitude };
        route = await fetchRoute(last, destination);
      }
    } else if (order.status === "PREPARING" || order.status === "AWAITING_COURIER") {
      // Before pickup, show the leg the food still has to travel. It answers
      // "how far away is my food" without revealing where any courier is.
      if (order.merchant) {
        route = straightLine(
          { latitude: order.merchant.latitude, longitude: order.merchant.longitude },
          { latitude: order.address.latitude, longitude: order.address.longitude },
        );
      }
    }

    return {
      id: order.id,
      reference: order.reference,
      status: order.status,
      etaMinutes: order.etaMinutes,
      requiredAge: order.requiredAge,
      ageVerifiedAt: order.ageVerifiedAt,
      merchant: order.merchant,
      destination: { latitude: order.address.latitude, longitude: order.address.longitude },
      courier: order.courier
        ? {
            id: order.courier.id,
            firstName: order.courier.firstName,
            vehicle: order.courier.vehicle,
            // Null until enough ratings exist to mean anything — showing "5.0"
            // off one review flatters nobody and misleads the customer.
            rating:
              order.courier.ratingCount >= 5
                ? Number(order.courier.ratingAvg.toFixed(1))
                : null,
            ratingCount: order.courier.ratingCount,
            // The photo exists so the customer can recognise the person at the
            // door. Served only where the courier consented to it.
            photoUrl:
              order.courier.photoMedia && order.courier.photoConsentAt
                ? await mediaStorage.signedUrl(order.courier.photoMedia.storageKey, 3600)
                : null,
          }
        : null,
      courierPosition,
      /** Heading in degrees, so the marker points where the courier is going. */
      courierBearing: bearing,
      route: route
        ? {
            points: route.points,
            distanceMeters: Math.round(route.distanceMeters),
            durationSeconds: Math.round(route.durationSeconds),
          }
        : null,
      timeline: order.events.map((e) => ({ status: e.status, at: e.createdAt })),
      cancellation: cancellationPolicyFor(order.status as OrderStatus),
    };
  });

  /**
   * Cancellation charges follow the tier the order is in when the request lands,
   * not when the customer opened the screen.
   */
  app.post("/orders/:id/cancel", { preHandler: app.requireAuth }, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const { reason } = z.object({ reason: z.string().optional() }).parse(request.body ?? {});

    const order = await prisma.order.findFirst({ where: { id, userId: request.userId! } });
    if (!order) throw notFound("Order");

    const policy = cancellationPolicyFor(order.status as OrderStatus);
    if (!policy.customerMayCancel) {
      throw badRequest("CANCELLATION_NOT_ALLOWED", "This order can no longer be cancelled.", {
        explanationKey: policy.explanationKey,
      });
    }

    const { charge } = cancellationChargeFor(order);

    assertTransition(order.status as OrderStatus, "CANCELLED", "CUSTOMER");

    await prisma.$transaction(async (tx) => {
      // Conditional on the status we priced against. Two taps on "cancel", or a
      // cancel racing the merchant's accept, must not both succeed — and a
      // cancel that lands after the order moved tiers must be re-priced.
      const moved = await tx.order.updateMany({
        where: { id: order.id, status: order.status },
        data: {
          status: "CANCELLED",
          cancelledAt: new Date(),
          cancellationReason: reason ?? null,
          cancellationCharge: charge,
        },
      });
      if (moved.count !== 1) {
        throw badRequest("ORDER_CHANGED", "This order changed while you were cancelling it. Please try again.");
      }

      await tx.orderEvent.create({
        data: { orderId: order.id, status: "CANCELLED", actorType: "CUSTOMER", actorId: request.userId!, metadata: { charge } },
      });

      // Queued in the same transaction as the status change, so a cancelled
      // order always has its money unwound even if the eager run below fails.
      await emit(tx, "order.cancelled", { charge }, {
        aggregate: "order",
        aggregateId: order.id,
        correlationId: correlationId(),
        actorType: "CUSTOMER",
        actorId: request.userId!,
      });
    });

    // Eager run so the response can say exactly what happened to the money. The
    // outbox handler is the guarantee; this is the fast path.
    const unwind = await releaseOrderFunds(order.id, charge).catch((err) => {
      request.log.warn({ err, orderId: order.id }, "eager unwind failed; outbox will retry");
      return null;
    });

    return {
      status: "CANCELLED",
      charged: charge,
      // Card money goes back to the card, never into the wallet.
      cardHoldReleased: unwind?.cardHoldReleased ?? null,
      capturedFromCard: unwind?.capturedFromCard ?? null,
      creditRestored: unwind?.creditRestored ?? null,
      settlementPending: unwind == null,
    };
  });

  /**
   * Merchant and courier both drive the order forward through this one endpoint.
   *
   * The actor comes from the token and the order is checked for ownership. An
   * earlier version took actorType from the request body, which let any
   * authenticated user accept, reject or complete any order in the system.
   */
  app.post("/orders/:id/transition", { preHandler: app.requireActor("MERCHANT", "COURIER", "ADMIN") }, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const { to } = z
      .object({
        to: z.enum(["PREPARING", "REJECTED", "AWAITING_COURIER", "OUT_FOR_DELIVERY", "DELIVERED"]),
      })
      .parse(request.body);

    await assertOrderActor(request, id);

    const order = await prisma.order.findUnique({ where: { id } });
    if (!order) throw notFound("Order");

    const actorType = request.actorType as ActorType;
    // Throws on both an illegal transition and a wrong actor.
    assertTransition(order.status as OrderStatus, to, actorType);

    // An age-restricted order cannot be completed without a recorded ID check.
    if (to === "DELIVERED" && order.requiredAge != null && !order.ageVerifiedAt) {
      throw forbidden("Age verification is required before this order can be completed.");
    }

    const timestamps: Record<string, Record<string, Date>> = {
      PREPARING: { acceptedAt: new Date() },
      AWAITING_COURIER: { readyAt: new Date() },
      OUT_FOR_DELIVERY: { pickedUpAt: new Date() },
      DELIVERED: { deliveredAt: new Date() },
    };

    const unwinds = to === "REJECTED";

    const updated = await prisma.$transaction(async (tx) => {
      await tx.orderEvent.create({
        data: { orderId: order.id, status: to, actorType, actorId: request.userId ?? null },
      });
      const next = await tx.order.update({
        where: { id: order.id },
        data: {
          status: to,
          ...(timestamps[to] ?? {}),
          ...(unwinds ? { cancelledAt: new Date(), cancellationCharge: 0 } : {}),
        },
      });
      // Not the customer's doing, so nothing is owed: the whole hold is
      // released and all spent credit comes back.
      if (unwinds) {
        await emit(tx, "order.rejected", { charge: 0 }, {
          aggregate: "order",
          aggregateId: order.id,
          correlationId: correlationId(),
          actorType,
          actorId: request.userId ?? null,
        });
      }
      return next;
    });

    // A stale hold on a customer's card is the kind of thing that ends the
    // relationship, so release it now rather than when the outbox gets to it.
    if (unwinds) {
      await releaseOrderFunds(order.id, 0).catch((err) => {
        request.log.warn({ err, orderId: order.id }, "eager unwind failed; outbox will retry");
      });
    }

    // Delivery is where the money actually moves. These run after the status
    // transaction rather than inside it: a loyalty failure must never roll back
    // a delivery that physically happened.
    if (to === "DELIVERED") {
      const settlement = await settleDelivery(order.id, request.userId ?? null);
      // Loyalty and cashback are now awarded asynchronously by the outbox, so
      // they are deliberately absent from this response rather than reported as
      // a value that might not be final.
      return { status: updated.status, settlement, rewardsPending: true };
    }

    return { status: updated.status };
  });

  /**
   * Courier records the ID check for an age-restricted order.
   *
   * We store the outcome and the document TYPE only — never the document number
   * and never an image. Recording more would be a data-minimisation breach
   * (GDPR Art. 5(1)(c)) and would turn every courier phone into a liability.
   */
  app.post("/orders/:id/age-check", { preHandler: app.requireActor("COURIER", "ADMIN") }, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    await assertOrderActor(request, id);
    const body = z
      .object({
        verified: z.boolean(),
        documentType: z
          .enum(["PERSONALAUSWEIS", "REISEPASS", "AUFENTHALTSTITEL", "EU_DRIVING_LICENCE"])
          .nullable(),
      })
      .parse(request.body);

    const order = await prisma.order.findUnique({ where: { id } });
    if (!order) throw notFound("Order");
    if (order.requiredAge == null) {
      throw badRequest("NO_AGE_CHECK_REQUIRED", "This order doesn't need an ID check.");
    }
    if (body.verified && !body.documentType) {
      throw badRequest("DOCUMENT_TYPE_REQUIRED", "Record which document you checked.");
    }

    if (!body.verified) {
      // A failed check means the goods go back. The customer is charged per the
      // cancellation tier they were in — this is a refusal at the door, not a
      // free cancellation, or the age gate becomes a way to order and refuse.
      const policy = cancellationPolicyFor(order.status as OrderStatus);
      const charge = applyBps(order.itemsSubtotal + order.depositTotal, policy.goodsChargeBps);

      await prisma.$transaction(async (tx) => {
        await tx.order.update({
          where: { id },
          data: {
            status: "CANCELLED",
            cancelledAt: new Date(),
            cancellationReason: "AGE_VERIFICATION_FAILED",
            cancellationCharge: charge,
          },
        });
        await tx.orderEvent.create({
          data: {
            orderId: id,
            status: "CANCELLED",
            actorType: "COURIER",
            actorId: request.userId ?? null,
            metadata: { kind: "AGE_CHECK_FAILED" },
          },
        });
        // This path cancelled the order and never touched the money: the full
        // hold stayed on the card and spent credit was simply lost.
        await emit(tx, "order.cancelled", { charge, reason: "AGE_VERIFICATION_FAILED" }, {
          aggregate: "order",
          aggregateId: id,
          correlationId: correlationId(),
          actorType: "COURIER",
          actorId: request.userId ?? null,
        });
      });

      await releaseOrderFunds(id, charge).catch((err) => {
        request.log.warn({ err, orderId: id }, "eager unwind failed; outbox will retry");
      });

      return { verified: false, orderCancelled: true, charged: charge };
    }

    await prisma.$transaction(async (tx) => {
      await tx.order.update({
        where: { id },
        data: { ageVerifiedAt: new Date(), ageVerifiedBy: request.userId ?? null },
      });
      await tx.auditLog.create({
        data: {
          actorType: "COURIER",
          actorId: request.userId ?? null,
          action: "AGE_VERIFIED",
          entityType: "Order",
          entityId: id,
          // Type only. No number, no scan.
          metadata: { documentType: body.documentType, requiredAge: order.requiredAge },
        },
      });
    });

    return { verified: true, orderCancelled: false };
  });

  // Reviews live in modules/reviews.ts — courier feedback has its own rules.
}

/**
 * Everything that must happen when goods reach the customer's door.
 *
 * Payment capture stays inline because it is the one step the courier needs an
 * answer about before walking away. Everything else — loyalty, cashback,
 * prediction training — is emitted as an event inside the same transaction and
 * delivered by the outbox worker.
 *
 * That is the important change: these used to be try/catch blocks that swallowed
 * their own failures, so a delivered customer could silently never be credited
 * and the only record of it was a discarded error.
 */
async function settleDelivery(orderId: string, actorId: string | null) {
  const order = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { payments: true, merchant: { select: { latitude: true, longitude: true } }, address: true },
  });

  const result: {
    captured: boolean;
    capturedAmount: number;
    requiresNewAuthorisation: boolean;
  } = { captured: false, capturedAmount: 0, requiresNewAuthorisation: false };

  const payment = order.payments.find((p) => p.status === "AUTHORISED");
  if (payment) {
    // Substitutions may have moved the total since authorisation. Capturing
    // less is fine; capturing more needs a fresh mandate under PSD2.
    if (order.grandTotal > payment.authorisedAmount) {
      result.requiresNewAuthorisation = true;
    } else {
      // The PSP first. This used to mark the payment CAPTURED in the database
      // and never tell the PSP, so the hold simply expired and the order was
      // never paid for. The idempotency key makes a retried settlement replay
      // the capture instead of attempting a second one.
      if (payment.providerRef) {
        await psp.capture(payment.providerRef, order.grandTotal, payment.authorisedAmount, `delivery-capture-${payment.id}`);
      }
      await prisma.payment.update({
        where: { id: payment.id },
        data: { status: "CAPTURED", capturedAmount: order.grandTotal, capturedAt: new Date() },
      });
      result.captured = true;
      result.capturedAmount = order.grandTotal;
    }
  }

  if (order.courierId) {
    const shift = await prisma.courierShift.findFirst({
      where: { courierId: order.courierId, endedAt: null },
    });
    if (shift) {
      await prisma.courierShift.update({
        where: { id: shift.id },
        data: { dropsCompleted: { increment: 1 }, earnedCents: { increment: 180 } },
      });
    }
    await prisma.assignment.updateMany({
      where: { orderId, courierId: order.courierId, status: "ACCEPTED" },
      data: { status: "COMPLETED" },
    });
  }

  const deliveredAt = order.deliveredAt ?? new Date();
  const distanceKm =
    order.merchant
      ? haversineKm(
          { latitude: order.merchant.latitude, longitude: order.merchant.longitude },
          { latitude: order.address.latitude, longitude: order.address.longitude },
        )
      : null;

  await prisma.$transaction(async (tx) => {
    if (result.captured) {
      await tx.order.update({ where: { id: orderId }, data: { status: "SETTLED" } });
      await tx.orderEvent.create({
        data: { orderId, status: "SETTLED", actorType: "SYSTEM", actorId },
      });
    }

    // One event, written atomically with the state change, carrying the actuals
    // the prediction models train on.
    await emit(
      tx,
      "order.delivered",
      {
        userId: order.userId,
        merchantId: order.merchantId,
        courierId: order.courierId,
        placedAt: (order.placedAt ?? order.createdAt).toISOString(),
        acceptedAt: order.acceptedAt?.toISOString() ?? null,
        readyAt: order.readyAt?.toISOString() ?? null,
        pickedUpAt: order.pickedUpAt?.toISOString() ?? null,
        deliveredAt: deliveredAt.toISOString(),
        promisedEtaMinutes: order.etaMinutes,
        actualMinutes: Math.round(
          (deliveredAt.getTime() - (order.placedAt ?? order.createdAt).getTime()) / 60_000,
        ),
        actualPrepSeconds:
          order.acceptedAt && order.readyAt
            ? Math.round((order.readyAt.getTime() - order.acceptedAt.getTime()) / 1000)
            : null,
        actualTravelSeconds:
          order.pickedUpAt
            ? Math.round((deliveredAt.getTime() - order.pickedUpAt.getTime()) / 1000)
            : null,
        distanceKm: distanceKm != null ? Math.round(distanceKm * 100) / 100 : null,
      },
      {
        aggregate: "order",
        aggregateId: orderId,
        correlationId: correlationId(),
        actorType: "COURIER",
        actorId,
      },
    );
  });

  return result;
}

/** Initial bearing from one point to another, in degrees clockwise from north. */
function bearingBetween(
  from: { latitude: number; longitude: number },
  to: { latitude: number; longitude: number },
): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const lat1 = toRad(from.latitude);
  const lat2 = toRad(to.latitude);
  const dLon = toRad(to.longitude - from.longitude);

  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (Math.atan2(y, x) * 180) / Math.PI;
}
