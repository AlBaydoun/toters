import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { notFound, forbidden } from "../lib/errors.js";
import { emit } from "../lib/outbox.js";
import { correlationId, observe, increment, span } from "../lib/observability.js";
import { predictPrep } from "../lib/intelligence.js";
import {
  planDispatch, estimatedTravelSeconds, DEFAULT_INSERTION_OPTIONS,
  type DispatchCourier, type DispatchOrder, type Stop, type CourierRoute,
  multiStore,
} from "@liefero/shared";

/**
 * Dispatch.
 *
 * Replaces one-order-at-a-time greedy assignment with batch rounds: gather every
 * order waiting for a courier in a city, gather every courier with their current
 * run, compute the cheapest feasible insertion for every pair, and solve the
 * whole matching jointly. See @liefero/shared batch-dispatch for the algorithm.
 */

const OFFER_TTL_SECONDS = 45;

/**
 * Courier speed. A placeholder until the learned speed from delivery actuals
 * (the `courier.speed_kmh` metric) has enough samples to replace it.
 */
const ASSUMED_KMH = 16;

const dispatchOptions = {
  ...DEFAULT_INSERTION_OPTIONS,
  travelSeconds: estimatedTravelSeconds(ASSUMED_KMH),
  fairnessSecondsPerEuro: 20,
  maxAcceptableCostSeconds: 30 * 60,
};

/** Stores whose goods are hot and collected last. Mirrors multiStore.pickupSequence. */
const HOT_TYPES = new Set(["RESTAURANT", "CAFE"]);

export default async function dispatchRoutes(app: FastifyInstance) {
  /**
   * Run one dispatch round for a city. Service-only: driven by a worker on a
   * short interval, and on demand when a merchant marks an order ready.
   */
  app.post("/dispatch/round", { preHandler: app.requireService }, async (request) => {
    const { cityId } = z.object({ cityId: z.string() }).parse(request.body);
    return span("dispatch.round", () => runDispatchRound(cityId), { cityId });
  });

  app.post("/dispatch/assignments/:id/respond", { preHandler: app.requireActor("COURIER") }, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const { accept } = z.object({ accept: z.boolean() }).parse(request.body);

    const assignment = await prisma.assignment.findUnique({ where: { id } });
    if (!assignment) throw notFound("Assignment");
    if (assignment.courierId !== request.courierId) {
      throw forbidden("This offer was made to another courier.");
    }

    const expired = assignment.expiresAt < new Date();
    const status = expired ? "EXPIRED" : accept ? "ACCEPTED" : "DECLINED";

    await prisma.$transaction(async (tx) => {
      // Conditional on still being OFFERED, so a double tap or a late response
      // after expiry cannot flip a settled offer.
      const updated = await tx.assignment.updateMany({
        where: { id, status: "OFFERED" },
        data: { status, respondedAt: new Date() },
      });
      if (updated.count === 0) return;

      if (status === "ACCEPTED") {
        await tx.order.update({
          where: { id: assignment.orderId },
          data: { courierId: assignment.courierId },
        });
      }

      await emit(
        tx,
        status === "ACCEPTED" ? "assignment.accepted" : status === "DECLINED" ? "assignment.declined" : "assignment.expired",
        { assignmentId: id, orderId: assignment.orderId, courierId: assignment.courierId },
        {
          aggregate: "order",
          aggregateId: assignment.orderId,
          correlationId: correlationId(),
          actorType: "COURIER",
          actorId: assignment.courierId,
        },
      );
    });

    increment("dispatch.offer_response", { status });
    return { status };
  });

  /**
   * Courier position ping. Full-resolution fixes are retained only while a
   * delivery is active and purged at 30 days by the retention job.
   */
  app.post("/dispatch/location", { preHandler: app.requireActor("COURIER") }, async (request) => {
    const body = z
      .object({
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
        accuracy: z.number().optional(),
        heading: z.number().optional(),
      })
      .parse(request.body);

    // The courier id comes from the token. Accepting it from the body would let
    // any courier move any other courier around the map.
    await prisma.courierLocation.create({ data: { ...body, courierId: request.courierId! } });
    return { ok: true };
  });

  /** Explain an assignment decision to the courier it affected. */
  app.get("/dispatch/assignments/:id/explanation", { preHandler: app.requireActor("COURIER") }, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const assignment = await prisma.assignment.findUnique({ where: { id } });
    if (!assignment) throw notFound("Assignment");
    if (assignment.courierId !== request.courierId) {
      throw forbidden("You can only see explanations for your own offers.");
    }

    const EXPLANATIONS: Record<string, string> = {
      BATCHED_ON_ROUTE: "Die Bestellung liegt auf deiner aktuellen Route.",
      SHORT_DETOUR: "Der Umweg für dich ist kurz.",
      IDLE: "Du hattest gerade keine aktive Lieferung.",
      EARNINGS_BALANCE: "Dein Verdienst in dieser Schicht lag unter dem erwarteten Wert.",
      JOINT_OPTIMUM:
        "Alle offenen Bestellungen und Kuriere wurden gemeinsam verteilt, damit die Gesamtwartezeit am kürzesten ist.",
    };

    return {
      assignmentId: assignment.id,
      decidedAt: assignment.offeredAt,
      batched: assignment.batched,
      factors: assignment.reasonCodes.map((c) => ({ code: c, explanation: EXPLANATIONS[c] ?? c })),
      humanReviewContact: "fleet-support@liefero.de",
    };
  });
}

/**
 * One rolling-horizon round.
 *
 * Exported so the worker loop can call it without going through HTTP.
 */
export async function runDispatchRound(cityId: string) {
  const now = new Date();

  // Offers nobody answered are dead; release their orders for this round.
  await prisma.assignment.updateMany({
    where: { status: "OFFERED", expiresAt: { lt: now } },
    data: { status: "EXPIRED" },
  });

  const [waiting, shifts] = await Promise.all([
    prisma.order.findMany({
      where: {
        courierId: null,
        status: { in: ["PREPARING", "AWAITING_COURIER"] },
        merchant: { cityId },
        // An order with a live offer is already being decided on.
        assignments: { none: { status: { in: ["OFFERED", "ACCEPTED"] } } },
      },
      include: { merchant: true, address: true, fulfilments: { where: { status: { not: "REJECTED" } }, include: { merchant: true } } },
      take: 200,
    }),
    prisma.courierShift.findMany({
      where: { endedAt: null, courier: { cityId, status: "ACTIVE" } },
      include: { courier: true },
    }),
  ]);

  if (waiting.length === 0) return { offered: 0, unassigned: [], couriersConsidered: shifts.length };

  const nowMs = now.getTime();

  // Orders, with readiness planned against the merchant's p80 prep — a courier
  // timed to the median arrives early half the time and waits at the counter.
  const orders: DispatchOrder[] = await Promise.all(
    waiting.map(async (o) => {
      let readyAt = o.readyAt?.getTime();
      if (readyAt == null && o.merchant) {
        const estimate = await predictPrep(o.merchant.id, o.merchant.type, o.acceptedAt ?? now);
        readyAt = (o.acceptedAt ?? now).getTime() + estimate.p80Seconds * 1000;
      }
      // A multi-store basket is one order with a pickup per store and one
      // drop-off. Ambient goods are collected first and hot food last, and the
      // insertion's ride-time limit then protects the hot part.
      const pickups = o.multiStore
        ? await Promise.all(
            o.fulfilments.map(async (f) => {
              let partReady = f.readyAt?.getTime();
              if (partReady == null) {
                const estimate = await predictPrep(f.merchant.id, f.merchant.type, f.acceptedAt ?? now);
                partReady = (f.acceptedAt ?? now).getTime() + estimate.p80Seconds * 1000;
              }
              return {
                merchantId: f.merchant.id, type: f.merchant.type,
                latitude: f.merchant.latitude, longitude: f.merchant.longitude, readyAt: partReady,
              };
            }),
          ).then((stores) =>
            multiStore.pickupSequence(stores).map((store) => ({
              key: store.merchantId,
              location: { latitude: store.latitude, longitude: store.longitude },
              readyAt: store.readyAt,
              ambient: !HOT_TYPES.has(store.type),
            })),
          )
        : undefined;
      return {
        orderId: o.id,
        pickup: { latitude: o.merchant!.latitude, longitude: o.merchant!.longitude },
        pickups,
        dropoff: { latitude: o.address.latitude, longitude: o.address.longitude },
        readyAt: pickups ? Math.max(...pickups.map((p) => p.readyAt)) : readyAt ?? nowMs,
        requiresAgeCheck: o.requiredAge != null,
      };
    }),
  );

  // Couriers, each with the run they are currently on.
  const couriers: DispatchCourier[] = [];
  for (const shift of shifts) {
    const [fix, pendingOffer, latestAccepted] = await Promise.all([
      prisma.courierLocation.findFirst({
        where: { courierId: shift.courierId },
        orderBy: { recordedAt: "desc" },
      }),
      prisma.assignment.count({
        where: { courierId: shift.courierId, status: "OFFERED", expiresAt: { gte: now } },
      }),
      prisma.assignment.findFirst({
        where: { courierId: shift.courierId, status: "ACCEPTED" },
        orderBy: { respondedAt: "desc" },
      }),
    ]);

    // No position, no dispatch. A courier deciding on an offer is skipped too:
    // stacking a second offer on an undecided first one is how runs get
    // planned against a route the courier never agreed to.
    if (!fix || pendingOffer > 0) continue;

    const route = await currentRoute(shift.courierId, latestAccepted?.plannedSequence ?? null, fix, nowMs);

    const hoursWorked = (nowMs - shift.startedAt.getTime()) / 3_600_000;
    const expected = hoursWorked * shift.courier.hourlyRateCents;

    couriers.push({
      courierId: shift.courierId,
      route,
      earningsDeficit: Math.max(0, expected - shift.earnedCents),
      ageCheckCertified: shift.courier.ageCheckCertifiedAt != null,
    });
  }

  const plan = planDispatch(orders, couriers, dispatchOptions);

  for (const assignment of plan.assignments) {
    await prisma.$transaction(async (tx) => {
      const created = await tx.assignment.create({
        data: {
          orderId: assignment.orderId,
          courierId: assignment.courierId,
          score: assignment.cost,
          reasonCodes: assignment.reasonCodes,
          plannedSequence: assignment.sequence as never,
          estimatedPickupAt: new Date(assignment.pickupAt),
          estimatedDropoffAt: new Date(assignment.dropoffAt),
          batched: assignment.batched,
          expiresAt: new Date(nowMs + OFFER_TTL_SECONDS * 1000),
        },
      });

      // Note what is deliberately NOT written here: order.etaMinutes. That field
      // is the promise made to the customer at checkout, and the ETA model
      // measures its own calibration against it. Overwriting it with a
      // dispatch-time estimate would quietly corrupt that measurement.

      await emit(
        tx,
        "assignment.offered",
        {
          assignmentId: created.id,
          orderId: assignment.orderId,
          courierId: assignment.courierId,
          score: assignment.cost,
          reasonCodes: assignment.reasonCodes,
          batched: assignment.batched,
        },
        {
          aggregate: "order",
          aggregateId: assignment.orderId,
          correlationId: correlationId(),
          actorType: "SYSTEM",
        },
      );

      return created;
    });
  }

  observe("dispatch.batch_size", orders.length, { cityId });
  observe("dispatch.offered", plan.assignments.length, { cityId });
  if (plan.assignments.length > 0) {
    observe(
      "dispatch.batched_share",
      plan.assignments.filter((a) => a.batched).length / plan.assignments.length,
      { cityId },
    );
  }
  if (plan.unassigned.length > 0) observe("dispatch.unassigned", plan.unassigned.length, { cityId });

  return {
    offered: plan.assignments.length,
    batched: plan.assignments.filter((a) => a.batched).length,
    unassigned: plan.unassigned,
    couriersConsidered: couriers.length,
  };
}

/**
 * Reconstruct a courier's remaining route from their last accepted plan.
 *
 * Every accepted insertion stored a complete sequence, so the newest one is the
 * whole plan. Stops that have already happened are dropped: pickups for orders
 * the courier now carries, and everything for orders already delivered.
 */
async function currentRoute(
  courierId: string,
  plannedSequence: unknown,
  fix: { latitude: number; longitude: number },
  nowMs: number,
): Promise<CourierRoute> {
  const position = { latitude: fix.latitude, longitude: fix.longitude };

  const active = await prisma.order.findMany({
    where: { courierId, status: { in: ["PREPARING", "AWAITING_COURIER", "OUT_FOR_DELIVERY"] } },
    select: { id: true, pickedUpAt: true, fulfilments: { where: { status: { not: "REJECTED" } }, select: { merchantId: true, pickedUpAt: true } } },
  });
  if (active.length === 0) return { position, now: nowMs, stops: [], orders: [] };

  const byId = new Map(active.map((o) => [o.id, o]));
  const sequence = Array.isArray(plannedSequence) ? (plannedSequence as Stop[]) : [];

  const stops = sequence.filter((stop) => {
    const order = byId.get(stop.orderId);
    if (!order) return false; // delivered or reassigned
    if (stop.kind === "PICKUP" && order.pickedUpAt) return false; // already collected
    // One store of a multi-store basket already collected.
    if (stop.kind === "PICKUP" && stop.pickupKey) {
      const part = order.fulfilments.find((f) => f.merchantId === stop.pickupKey);
      if (part?.pickedUpAt) return false;
    }
    return true;
  });

  // Anything active but missing from the plan (it predates planned sequences)
  // is appended so it is not silently dropped from the courier's workload.
  for (const order of active) {
    const present = stops.some((s) => s.orderId === order.id);
    if (present) continue;
    const full = await prisma.order.findUnique({
      where: { id: order.id },
      include: { merchant: true, address: true },
    });
    if (!full) continue;
    const parts = order.fulfilments.filter((f) => !f.pickedUpAt);
    if (!order.pickedUpAt && parts.length > 0) {
      for (const part of parts) {
        const store = await prisma.merchant.findUnique({ where: { id: part.merchantId } });
        if (!store) continue;
        stops.push({
          orderId: order.id,
          kind: "PICKUP",
          pickupKey: part.merchantId,
          ambient: !HOT_TYPES.has(store.type),
          location: { latitude: store.latitude, longitude: store.longitude },
          readyAt: full.readyAt?.getTime() ?? nowMs,
        });
      }
    } else if (!order.pickedUpAt && full.merchant) {
      stops.push({
        orderId: order.id,
        kind: "PICKUP",
        location: { latitude: full.merchant.latitude, longitude: full.merchant.longitude },
        readyAt: full.readyAt?.getTime() ?? nowMs,
      });
    }
    stops.push({
      orderId: order.id,
      kind: "DROPOFF",
      location: { latitude: full.address.latitude, longitude: full.address.longitude },
    });
  }

  return {
    position,
    now: nowMs,
    stops,
    orders: active.map((o) => ({
      orderId: o.id,
      pickedUpAt: o.pickedUpAt?.getTime(),
    })),
  };
}
