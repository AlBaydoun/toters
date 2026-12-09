import type { FastifyInstance, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import jwt from "@fastify/jwt";
import { env } from "../lib/env.js";
import { forbidden, unauthorized } from "../lib/errors.js";
import { prisma } from "../lib/prisma.js";
import { authoriseOrderAction } from "@liefero/shared";

export type Actor = "CUSTOMER" | "MERCHANT" | "COURIER" | "ADMIN";

declare module "fastify" {
  interface FastifyRequest {
    userId?: string;
    actorType?: Actor;
    /** Set for MERCHANT tokens: the merchant this staff account may act for. */
    merchantId?: string;
    /** Set for COURIER tokens. */
    courierId?: string;
    /** Set for ADMIN requests once requireAdmin has checked the account. */
    adminRole?: AdminRole;
  }
}

export type AdminRole = "OWNER" | "OPS" | "SUPPORT";

interface TokenPayload {
  sub: string;
  actor: Actor;
  merchantId?: string;
  courierId?: string;
}

export default fp(async (app: FastifyInstance) => {
  await app.register(jwt, { secret: env.JWT_ACCESS_SECRET });

  /**
   * The actor type comes from the SIGNED TOKEN, never from the request body.
   * Reading it from the body means any authenticated user can claim to be a
   * merchant and act on orders that aren't theirs.
   */
  app.decorate("requireAuth", async (request: FastifyRequest) => {
    let payload: TokenPayload;
    try {
      payload = await request.jwtVerify<TokenPayload>();
    } catch {
      throw unauthorized();
    }
    // Staff tokens are checked against the account on every request, on every
    // route — including those shared with other roles — so a disabled staff
    // member is locked out at once, not when their token runs out.
    // Shop staff likewise: an owner disabling a former employee must cut them
    // off now, not fifteen minutes later.
    if (payload.actor === "MERCHANT") {
      const staff = await prisma.merchantStaff.findUnique({
        where: { id: payload.sub },
        select: { disabledAt: true, merchantId: true },
      });
      if (!staff || staff.disabledAt || staff.merchantId !== payload.merchantId) throw unauthorized();
    }
    if (payload.actor === "ADMIN") {
      const admin = await prisma.adminUser.findUnique({
        where: { id: payload.sub },
        select: { disabledAt: true, totpSecret: true },
      });
      if (!admin || admin.disabledAt || !admin.totpSecret) throw unauthorized();
    }
    request.userId = payload.sub;
    request.actorType = payload.actor;
    request.merchantId = payload.merchantId;
    request.courierId = payload.courierId;
  });

  /** Restrict a route to specific actor types. */
  app.decorate("requireActor", (...allowed: Actor[]) => {
    return async (request: FastifyRequest) => {
      await app.requireAuth(request);
      if (!request.actorType || !allowed.includes(request.actorType)) {
        throw forbidden(`This endpoint requires one of: ${allowed.join(", ")}.`);
      }
    };
  });

  /**
   * Staff routes, by role. OWNER may do anything. The account is re-read on
   * every request rather than trusted from the token, so disabling someone or
   * changing their role takes effect at once — not when a token expires.
   */
  app.decorate("requireAdmin", (...allowed: AdminRole[]) => {
    return async (request: FastifyRequest) => {
      await app.requireAuth(request);
      if (request.actorType !== "ADMIN") throw forbidden("Staff only.");
      const admin = await prisma.adminUser.findUnique({
        where: { id: request.userId! },
        select: { role: true, disabledAt: true, totpSecret: true },
      });
      // No second factor enrolled means the account was never fully set up.
      if (!admin || admin.disabledAt || !admin.totpSecret) throw unauthorized("Staff account not active.");
      if (admin.role !== "OWNER" && !allowed.includes(admin.role)) {
        throw forbidden(`This needs one of these roles: ${["OWNER", ...allowed].join(", ")}.`);
      }
      request.adminRole = admin.role;
    };
  });

  /**
   * Internal service-to-service calls (dispatch, capture, drop accounting).
   * These are not user-facing and must not be reachable with a customer token —
   * or with no token at all, which is where they started.
   */
  app.decorate("requireService", async (request: FastifyRequest) => {
    const header = request.headers["x-service-token"];
    if (typeof header !== "string" || header.length === 0 || header !== env.SERVICE_TOKEN) {
      throw unauthorized("Service authentication required.");
    }
  });
});

/**
 * Assert the authenticated actor is entitled to act on this specific order.
 *
 * The decision itself lives in @liefero/shared as a pure, exhaustively tested
 * function; this only gathers the facts it needs. Actor type alone is not
 * authorisation: being *a* merchant does not entitle you to *this* merchant's
 * orders.
 */
export async function assertOrderActor(request: FastifyRequest, orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true, merchantId: true, courierId: true, userId: true,
      status: true, requiredAge: true, ageVerifiedAt: true, multiStore: true,
    },
  });
  // Deliberately the same error as an ownership failure: distinguishing them
  // would let an attacker enumerate which order ids exist.
  if (!order) throw forbidden("Order not found or not yours.");

  // Only looked up when it can change the answer.
  let hasOpenAssignment = false;
  if (request.actorType === "COURIER" && order.courierId !== request.courierId) {
    hasOpenAssignment =
      (await prisma.assignment.count({
        where: {
          orderId,
          courierId: request.courierId ?? "",
          status: { in: ["OFFERED", "ACCEPTED"] },
        },
      })) > 0;
  }

  // In a multi-store basket each shop acts through its own part of the order,
  // whichever shop the order is filed under, and a shop that declined its
  // part is out of it.
  let shopOfRecord = order?.merchantId ?? null;
  if (order && request.actorType === "MERCHANT" && order.multiStore) {
    const part = await prisma.orderFulfilment.count({
      where: { orderId, merchantId: request.merchantId ?? "", status: { not: "REJECTED" } },
    });
    shopOfRecord = part > 0 ? request.merchantId ?? null : null;
  }

  const decision = authoriseOrderAction(
    {
      type: request.actorType ?? "CUSTOMER",
      subjectId: request.userId ?? "",
      merchantId: request.merchantId,
      courierId: request.courierId,
    },
    {
      userId: order.userId,
      merchantId: shopOfRecord,
      courierId: order.courierId,
      hasOpenAssignment,
    },
  );

  if (!decision.allowed) throw forbidden(decision.reason);
  return order;
}
