import type { FastifyInstance } from "fastify";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { env } from "../lib/env.js";
import { AppError, badRequest, conflict } from "../lib/errors.js";
import { assertOrderActor } from "../plugins/auth.js";
import {
  CODE_TTL_MS, MAX_CODES_PER_ORDER_SIDE, dialString, dialXml, emptyXml, gatherXml, hangupXml,
  newCallCode, parseEvent, secretMatches, signatureValid, SIPGATE_PUBLIC_KEY,
} from "../lib/telephony.js";

/**
 * Masked calls between a customer and the courier bringing their order.
 *
 * Only while there is something to talk about: a courier is assigned and the
 * order is on its way to the shop or to the door. Codes are single-use, last
 * ten minutes and are capped per order. Calls are not recorded, and nothing
 * about a call is stored beyond the code row, which holds no phone numbers and
 * is deleted after a day. See lib/telephony.ts for the provider side.
 */

/** While a courier is on the job. Before that there is nobody to call; after, nothing to say. */
const CALLABLE = new Set(["AWAITING_COURIER", "OUT_FOR_DELIVERY"]);

export default async function callRoutes(app: FastifyInstance) {
  app.post(
    "/orders/:id/call",
    { preHandler: app.requireActor("CUSTOMER", "COURIER"), config: { rateLimit: { max: 30, timeWindow: "10 minutes" } } },
    async (request, reply) => {
      const { id } = z.object({ id: z.string() }).parse(request.params);
      const bridge = env.CALL_BRIDGE_NUMBER;
      if (!bridge) throw new AppError(503, "CALLING_UNAVAILABLE", "Anrufe sind gerade nicht verfügbar. Bitte nutze den Chat.");

      const order = await assertOrderActor(request, id);
      if (!CALLABLE.has(order.status) || !order.courierId) {
        throw conflict("NOT_CALLABLE", "Anrufen geht nur, solange deine Bestellung unterwegs ist.");
      }
      const caller = request.actorType === "COURIER" ? "COURIER" : "CUSTOMER";
      // The courier calls the customer only if the customer has a number;
      // the customer can always reach the courier, whose number is required.
      if (caller === "COURIER") {
        const customer = await prisma.user.findUnique({ where: { id: order.userId }, select: { phone: true } });
        if (!customer?.phone) {
          throw badRequest("NO_PHONE", "Die Kundin oder der Kunde hat keine Telefonnummer hinterlegt. Bitte nutze den Chat.");
        }
      }

      const issued = await prisma.callCode.count({ where: { orderId: id, caller } });
      if (issued >= MAX_CODES_PER_ORDER_SIDE) {
        throw badRequest("TOO_MANY_CALLS", "Für diese Bestellung sind keine weiteren Anrufe möglich. Bitte nutze den Chat.");
      }

      // Codes are unique while they exist; on the rare clash, draw again.
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = newCallCode();
        try {
          const row = await prisma.callCode.create({
            data: { orderId: id, caller, code, expiresAt: new Date(Date.now() + CODE_TTL_MS) },
          });
          reply.code(201);
          return { dial: bridge, code, dialString: dialString(bridge, code), expiresAt: row.expiresAt };
        } catch (error) {
          if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
        }
      }
      throw new AppError(503, "CALLING_UNAVAILABLE", "Bitte versuche es gleich noch einmal.");
    },
  );

  /**
   * sipgate's webhook. One URL for every event of a call; the secret in the
   * path is what sipgate was configured with, and each request must carry
   * sipgate's signature.
   */
  await app.register(async (hook) => {
    // Form-encoded bodies, kept raw: the signature covers the exact bytes.
    hook.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) =>
      done(null, body),
    );

    hook.post("/telephony/sipgate/:secret", async (request, reply) => {
      const { secret } = z.object({ secret: z.string() }).parse(request.params);
      reply.type("application/xml");
      const expected = env.TELEPHONY_WEBHOOK_SECRET;
      if (!expected || !env.CALL_BRIDGE_NUMBER || !secretMatches(secret, expected)) {
        return reply.code(404).send(hangupXml());
      }
      const raw = typeof request.body === "string" ? request.body : "";
      // Every webhook must be signed by sipgate. Skipping that is for local
      // testing only, and never honoured in production.
      if (!env.SIPGATE_SKIP_SIGNATURE || env.NODE_ENV === "production") {
        const signature = request.headers["x-sipgate-signature"];
        const key = env.SIPGATE_WEBHOOK_PUBLIC_KEY ?? SIPGATE_PUBLIC_KEY;
        if (!signatureValid(raw, typeof signature === "string" ? signature : undefined, key)) {
          return reply.code(401).send(hangupXml());
        }
      }

      const event = parseEvent(raw);
      const self = `${env.PUBLIC_API_URL.replace(/\/$/, "")}/v1/telephony/sipgate/${expected}`;

      if (event.event === "newCall") {
        // Calls out of our own number are not ours to route.
        if (event.direction && event.direction !== "in") return emptyXml();
        return gatherXml(self, env.CALL_PROMPT_URL);
      }

      if (event.event === "dtmf") {
        const number = await connect(event.dtmf ?? "");
        // A wrong or stale code just ends the call; there is no second guess.
        return number ? dialXml(env.CALL_BRIDGE_NUMBER, number) : hangupXml();
      }

      // answer, hangup: nothing to do, and nothing about them is kept.
      return emptyXml();
    });
  });
}

/**
 * Spend a code and work out whom to connect. Single use: the code is claimed
 * with a conditional update, so two calls with one code connect once.
 */
async function connect(code: string): Promise<string | null> {
  if (!/^\d{6}$/.test(code)) return null;
  const now = new Date();
  const row = await prisma.callCode.findUnique({ where: { code } });
  if (!row || row.usedAt || row.expiresAt <= now) return null;
  const claimed = await prisma.callCode.updateMany({
    where: { id: row.id, usedAt: null, expiresAt: { gt: now } },
    data: { usedAt: now },
  });
  if (claimed.count !== 1) return null;

  // Still on the road? The order may have been delivered since the code was issued.
  const order = await prisma.order.findUnique({
    where: { id: row.orderId },
    select: { status: true, courierId: true, user: { select: { phone: true } }, courier: { select: { phone: true } } },
  });
  if (!order || !CALLABLE.has(order.status) || !order.courierId) return null;
  return (row.caller === "CUSTOMER" ? order.courier?.phone : order.user.phone) ?? null;
}
