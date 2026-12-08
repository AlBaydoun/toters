import type { FastifyInstance } from "fastify";
import { z } from "zod";
import crypto from "node:crypto";
import { prisma } from "../lib/prisma.js";
import { env } from "../lib/env.js";
import { AppError, badRequest, forbidden, unauthorized } from "../lib/errors.js";
import argon2 from "argon2";
import { sendOnce, esc } from "../lib/mailer.js";
import { sms } from "../lib/sms.js";

const OTP_TTL_MINUTES = 15;
const MAX_OTP_ATTEMPTS = 5;
const OTP_WINDOW_MINUTES = 15;
const OTP_MAX_PER_WINDOW = 3;

/**
 * One spelling per phone number, so "0171 1234567" and "+49 171 1234567" are
 * the same account and share the same request limit. German numbers without a
 * country code are assumed; anything else must be given in +international form.
 */
export function normalisePhone(input: string): string {
  const digits = input.replace(/[^\d+]/g, "");
  const international = digits.startsWith("+") ? digits : digits.startsWith("00") ? `+${digits.slice(2)}` : digits.startsWith("0") ? `+49${digits.slice(1)}` : `+${digits}`;
  if (!/^\+[1-9]\d{7,14}$/.test(international)) throw badRequest("INVALID_PHONE", "Bitte gib eine gültige Telefonnummer an.");
  return international;
}

const sha256 = (v: string) => crypto.createHash("sha256").update(v).digest("hex");

export default async function authRoutes(app: FastifyInstance) {
  /** Phone-first OTP: fewer signup fields, higher conversion, no password to leak. */
  /**
   * Send a sign-in code by SMS or email.
   *
   * The code used to be stored and never sent — nobody could sign in outside a
   * developer's log. It is now delivered, and requests are limited per address
   * and per destination: an SMS endpoint without limits is how SMS-pumping
   * fraud runs up a phone bill.
   */
  app.post("/auth/otp/request", { config: { rateLimit: { max: 5, timeWindow: "10 minutes" } } }, async (request) => {
    const body = z
      .object({ destination: z.string().trim().min(6).max(200) })
      .parse(request.body);
    const isEmail = body.destination.includes("@");
    const destination = isEmail ? z.string().email().parse(body.destination.toLowerCase()) : normalisePhone(body.destination);
    const channel = isEmail ? "email" : "sms";

    const recent = await prisma.otpChallenge.count({
      where: { destination, createdAt: { gt: new Date(Date.now() - OTP_WINDOW_MINUTES * 60_000) } },
    });
    if (recent >= OTP_MAX_PER_WINDOW) {
      throw new AppError(429, "OTP_THROTTLED", "Zu viele Codes angefordert. Bitte warte ein paar Minuten.");
    }

    const code = String(crypto.randomInt(100_000, 1_000_000));
    const challenge = await prisma.otpChallenge.create({
      data: {
        destination,
        channel,
        codeHash: sha256(code),
        expiresAt: new Date(Date.now() + OTP_TTL_MINUTES * 60_000),
      },
    });

    const text = `Dein Liefero-Code: ${code}. Gültig für ${OTP_TTL_MINUTES} Minuten. Gib ihn an niemanden weiter.`;
    if (channel === "email") {
      await sendOnce({
        userId: null, kind: "OTP", dedupeKey: `otp:${challenge.id}`, to: destination,
        email: { subject: `${code} ist dein Liefero-Code`, text, html: `<p>${esc(text)}</p>` },
      });
    } else {
      await sms().send(destination, text);
    }
    // Development convenience only, never in production logs.
    if (env.NODE_ENV === "development") app.log.info({ code }, "OTP issued (development only)");
    return { sent: true, channel, expiresInSeconds: OTP_TTL_MINUTES * 60 };
  });

  app.post("/auth/otp/verify", async (request) => {
    const parsed = z
      .object({ destination: z.string().trim().max(200), code: z.string().length(6) })
      .parse(request.body);
    const code = parsed.code;
    const destination = parsed.destination.includes("@") ? parsed.destination.toLowerCase() : normalisePhone(parsed.destination);

    const challenge = await prisma.otpChallenge.findFirst({
      where: { destination, consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
    });
    if (!challenge) throw badRequest("OTP_INVALID", "That code has expired. Request a new one.");
    if (challenge.attempts >= MAX_OTP_ATTEMPTS) {
      throw badRequest("OTP_LOCKED", "Too many attempts. Request a new code.");
    }

    if (!crypto.timingSafeEqual(Buffer.from(challenge.codeHash), Buffer.from(sha256(code)))) {
      await prisma.otpChallenge.update({
        where: { id: challenge.id },
        data: { attempts: { increment: 1 } },
      });
      throw unauthorized("Incorrect code.");
    }

    const isEmail = destination.includes("@");
    const user = await prisma.user.upsert({
      where: isEmail ? { email: destination } : { phone: destination },
      create: isEmail
        ? { email: destination, emailVerifiedAt: new Date() }
        : { phone: destination, phoneVerifiedAt: new Date() },
      update: isEmail ? { emailVerifiedAt: new Date() } : { phoneVerifiedAt: new Date() },
    });

    await prisma.otpChallenge.update({
      where: { id: challenge.id },
      data: { consumedAt: new Date() },
    });

    return issueTokens(app, user.id, "CUSTOMER");
  });

  app.post("/auth/refresh", async (request) => {
    const { refreshToken } = z.object({ refreshToken: z.string() }).parse(request.body);

    const stored = await prisma.refreshToken.findUnique({ where: { tokenHash: sha256(refreshToken) } });
    if (!stored || stored.revokedAt || stored.expiresAt < new Date()) {
      throw unauthorized("Session expired. Sign in again.");
    }

    // Rotate on every use: a replayed token is then detectably stale. The
    // claim is conditional, so two concurrent refreshes with the same token
    // cannot both succeed.
    const rotated = await prisma.refreshToken.updateMany({
      where: { id: stored.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (rotated.count !== 1) throw unauthorized("Session expired. Sign in again.");

    // A disabled staff member's sessions end here, not at their next sign-in.
    if (stored.actor === "ADMIN") {
      const admin = await prisma.adminUser.findUnique({ where: { id: stored.subjectId }, select: { disabledAt: true } });
      if (!admin || admin.disabledAt) throw unauthorized("Session expired. Sign in again.");
    }

    // The same identity as the session being refreshed. This used to reissue
    // every session as a customer's.
    return issueTokens(app, stored.subjectId, stored.actor, {
      ...(stored.merchantId ? { merchantId: stored.merchantId } : {}),
      ...(stored.courierId ? { courierId: stored.courierId } : {}),
    });
  });

  /**
   * Merchant staff sign-in. Deliberately password-based rather than OTP: a
   * counter tablet is a shared device that stays logged in for a shift, and
   * routing one-time codes to a shared phone is worse, not better.
   */
  app.post("/auth/merchant/login", async (request) => {
    const { email, password } = z
      .object({ email: z.string().email(), password: z.string().min(8) })
      .parse(request.body);

    const staff = await prisma.merchantStaff.findUnique({
      where: { email },
      include: { merchant: true },
    });

    // Verify against a dummy hash when the account is missing, so a wrong email
    // and a wrong password take the same time to answer.
    const hash = staff?.passwordHash ?? DUMMY_HASH;
    const ok = await argon2.verify(hash, password).catch(() => false);
    if (!staff || !ok) throw unauthorized("Incorrect email or password.");

    if (staff.disabledAt) throw forbidden("This account has been disabled.");
    if (staff.merchant.status === "SUSPENDED") {
      throw forbidden("This store is suspended. Contact partner support.");
    }

    await prisma.merchantStaff.update({
      where: { id: staff.id },
      data: { lastLoginAt: new Date() },
    });

    const tokens = await issueTokens(app, staff.id, "MERCHANT", { merchantId: staff.merchantId });
    return {
      ...tokens,
      merchant: { id: staff.merchant.id, name: staff.merchant.name, status: staff.merchant.status },
      staff: { id: staff.id, role: staff.role, firstName: staff.firstName },
    };
  });

  /** Courier sign-in. Same reasoning as merchant staff: a work device. */
  app.post("/auth/courier/login", async (request) => {
    const { email, password } = z
      .object({ email: z.string().email(), password: z.string().min(8) })
      .parse(request.body);

    const courier = await prisma.courier.findUnique({ where: { email } });
    // The courier's own password, set through their setup link. This used to
    // verify every courier against a placeholder hash, so nobody could sign in.
    // Unknown accounts and accounts without a password still cost one argon2
    // verification, so timing does not reveal which emails exist.
    const ok = await argon2.verify(courier?.passwordHash ?? DUMMY_HASH, password).catch(() => false);
    if (!courier || !courier.passwordHash || !ok) throw unauthorized("Incorrect email or password.");
    if (courier.status !== "ACTIVE") {
      throw forbidden(
        courier.status === "ONBOARDING"
          ? "Dein Konto wird nach Vertrag und Einweisung freigeschaltet."
          : "This courier account isn't active.",
      );
    }

    const tokens = await issueTokens(app, courier.id, "COURIER", { courierId: courier.id });
    return { ...tokens, courier: { id: courier.id, firstName: courier.firstName } };
  });

  app.post("/auth/logout", { preHandler: app.requireAuth }, async (request) => {
    await prisma.refreshToken.updateMany({
      where: { subjectId: request.userId!, actor: request.actorType!, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return { ok: true };
  });
}

/**
 * Constant-time-ish guard for unknown accounts. Argon2 verification against a
 * real hash dominates the response time either way, so a missing account and a
 * wrong password are not distinguishable by timing.
 */
const DUMMY_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHR2YWx1ZQ$J8mQx0vX3rZ8kHqLmN5pWfYbTcVdEgAhIjKlMnOpQrS";

export async function issueTokens(
  app: FastifyInstance,
  userId: string,
  actor: string,
  extra: { merchantId?: string; courierId?: string } = {},
) {
  const accessToken = app.jwt.sign(
    { sub: userId, actor, ...extra },
    { expiresIn: env.ACCESS_TOKEN_TTL },
  );
  const refreshToken = crypto.randomBytes(48).toString("base64url");

  await prisma.refreshToken.create({
    data: {
      subjectId: userId,
      actor,
      merchantId: extra.merchantId ?? null,
      courierId: extra.courierId ?? null,
      // Only a customer's id is a User; staff and couriers live elsewhere.
      userId: actor === "CUSTOMER" ? userId : null,
      tokenHash: sha256(refreshToken),
      expiresAt: new Date(Date.now() + env.REFRESH_TOKEN_TTL * 1000),
    },
  });

  return { accessToken, refreshToken, expiresIn: env.ACCESS_TOKEN_TTL };
}
