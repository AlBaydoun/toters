import crypto from "node:crypto";
import type { FastifyRequest, FastifyReply } from "fastify";
import { prisma } from "./prisma.js";
import { AppError, conflict } from "./errors.js";

/**
 * Idempotency for mutating requests.
 *
 * A customer on a flaky mobile connection taps "order" and the request times
 * out. Without this they retry and get two orders and two charges. With it, the
 * second request replays the first response.
 *
 * Three cases have to be distinguished, and getting them wrong is worse than
 * having no idempotency at all:
 *
 *  - Same key, same body, completed  → replay the stored response.
 *  - Same key, same body, in flight  → 409, tell the client to retry shortly.
 *    Returning a fresh result here would double-execute.
 *  - Same key, DIFFERENT body        → 422. This is a client bug, and answering
 *    it with the old response would silently discard the new request.
 */

/** Keys are kept long enough to cover a retry, not forever. */
const KEY_TTL_HOURS = 24;
/** A request still "running" after this is assumed dead and may be retried. */
const LOCK_TIMEOUT_SECONDS = 60;

export const IDEMPOTENCY_HEADER = "idempotency-key";

function hashBody(body: unknown): string {
  // Stable key order, so the same logical body hashes the same regardless of
  // how the client serialised it.
  const canonical = JSON.stringify(body ?? null, (_k, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

export interface IdempotencyOutcome {
  /** A stored response to replay instead of executing. */
  replay: { statusCode: number; body: unknown } | null;
  /** Call once the handler succeeds, to store its response. */
  commit: (statusCode: number, body: unknown) => Promise<void>;
  /** Call if the handler throws, so a retry is not blocked by a dead lock. */
  release: () => Promise<void>;
}

/**
 * Claim an idempotency key for this request.
 *
 * Returns a no-op outcome when the client supplied no key — idempotency is
 * opt-in per request, because forcing it would break simple clients.
 */
export async function claimIdempotency(
  request: FastifyRequest,
  scope: string,
): Promise<IdempotencyOutcome> {
  const header = request.headers[IDEMPOTENCY_HEADER];
  const key = typeof header === "string" ? header.trim() : null;

  if (!key || key.length === 0) {
    return { replay: null, commit: async () => undefined, release: async () => undefined };
  }
  if (key.length > 200) {
    throw new AppError(400, "IDEMPOTENCY_KEY_TOO_LONG", "Idempotency key must be under 200 characters.");
  }

  // Scoped to the actor so one user's key cannot collide with or be guessed by
  // another's.
  const scopedKey = `${scope}:${request.userId ?? "anon"}`;
  const requestHash = hashBody(request.body);
  const now = new Date();

  const existing = await prisma.idempotencyKey.findUnique({
    where: { scope_key: { scope: scopedKey, key } },
  });

  if (existing) {
    if (existing.requestHash !== requestHash) {
      throw new AppError(
        422,
        "IDEMPOTENCY_KEY_REUSED",
        "This idempotency key was already used with a different request body.",
      );
    }

    if (existing.completedAt) {
      return {
        replay: { statusCode: existing.statusCode ?? 200, body: existing.responseBody },
        commit: async () => undefined,
        release: async () => undefined,
      };
    }

    // Still locked. If the lock is stale the original request died, so allow a
    // retry to take it over rather than wedging the key for 24 hours.
    const lockAge = existing.lockedAt
      ? (now.getTime() - existing.lockedAt.getTime()) / 1000
      : Number.POSITIVE_INFINITY;

    if (lockAge < LOCK_TIMEOUT_SECONDS) {
      throw conflict(
        "REQUEST_IN_PROGRESS",
        "An identical request is still being processed. Retry in a moment.",
      );
    }

    await prisma.idempotencyKey.update({
      where: { id: existing.id },
      data: { lockedAt: now },
    });

    return buildOutcome(existing.id);
  }

  try {
    const created = await prisma.idempotencyKey.create({
      data: {
        key,
        scope: scopedKey,
        requestHash,
        lockedAt: now,
        expiresAt: new Date(now.getTime() + KEY_TTL_HOURS * 3_600_000),
      },
    });
    return buildOutcome(created.id);
  } catch {
    // Lost a race to an identical concurrent request. That request owns the
    // execution; this one must not duplicate it.
    throw conflict(
      "REQUEST_IN_PROGRESS",
      "An identical request is still being processed. Retry in a moment.",
    );
  }
}

function buildOutcome(id: string): IdempotencyOutcome {
  return {
    replay: null,
    commit: async (statusCode, body) => {
      await prisma.idempotencyKey.update({
        where: { id },
        data: {
          statusCode,
          responseBody: body as never,
          completedAt: new Date(),
          lockedAt: null,
        },
      });
    },
    release: async () => {
      // Drop the key entirely on failure so a corrected retry is not answered
      // with a stored error forever.
      await prisma.idempotencyKey.delete({ where: { id } }).catch(() => undefined);
    },
  };
}

/**
 * Wrap a handler so it becomes idempotent. Used by the routes where a duplicate
 * costs real money: checkout, top-up, tip, refund.
 */
export function idempotent<T>(
  scope: string,
  handler: (request: FastifyRequest, reply: FastifyReply) => Promise<T>,
) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<T> => {
    const outcome = await claimIdempotency(request, scope);

    if (outcome.replay) {
      reply.code(outcome.replay.statusCode);
      reply.header("idempotent-replay", "true");
      return outcome.replay.body as T;
    }

    try {
      const result = await handler(request, reply);
      await outcome.commit(reply.statusCode, result);
      return result;
    } catch (error) {
      await outcome.release();
      throw error;
    }
  };
}

/** Swept by the retention job. */
export async function purgeExpiredKeys(now = new Date()) {
  const result = await prisma.idempotencyKey.deleteMany({
    where: { expiresAt: { lt: now } },
  });
  return { purged: result.count };
}
