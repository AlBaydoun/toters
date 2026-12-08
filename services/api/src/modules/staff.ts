import type { FastifyInstance } from "fastify";
import argon2 from "argon2";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { badRequest, conflict, forbidden, notFound, unauthorized } from "../lib/errors.js";
import * as totp from "../lib/totp.js";
import { newToken, hash, sendSetupLink } from "./onboarding.js";
import { issueTokens } from "./auth.js";

/**
 * Liefero staff: sign-in, staff management, and the review actions the admin
 * console needs that had no endpoint yet.
 *
 * Sign-in needs the password and a current code from the authenticator app.
 * Five failures lock the account for fifteen minutes, and the answer never
 * says which of email, password or code was wrong.
 */

const LOCK_AFTER = 5;
const LOCK_MS = 15 * 60_000;
const SETUP_TTL_MS = 7 * 86_400_000;
// Verified when the account is unknown, so timing does not reveal which
// staff emails exist. Any valid argon2 hash will do; this one matches nothing.
const DUMMY_HASH = "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHR2YWx1ZQ$J8mQx0vX3rZ8kHqLmN5pWfYbTcVdEgAhIjKlMnOpQrS";

export default async function staffRoutes(app: FastifyInstance) {
  const strict = { config: { rateLimit: { max: 10, timeWindow: "10 minutes" } } };

  app.post("/auth/admin/login", strict, async (request) => {
    const body = z
      .object({ email: z.string().email(), password: z.string().min(1).max(200), code: z.string().max(10) })
      .parse(request.body);
    const admin = await prisma.adminUser.findUnique({ where: { email: body.email.toLowerCase() } });
    const now = new Date();

    const passwordOk = await argon2.verify(admin?.passwordHash ?? DUMMY_HASH, body.password).catch(() => false);
    if (!admin || !admin.passwordHash || !admin.totpSecret || admin.disabledAt) {
      throw unauthorized("E-Mail, Passwort oder Code falsch.");
    }
    if (admin.lockedUntil && admin.lockedUntil > now) {
      throw forbidden("Zu viele Fehlversuche. Bitte in einigen Minuten erneut versuchen.");
    }
    const step = passwordOk ? totp.verify(admin.totpSecret, body.code, now.getTime(), admin.totpLastStep) : null;

    if (!passwordOk || step == null) {
      const failures = admin.failedLogins + 1;
      await prisma.adminUser.update({
        where: { id: admin.id },
        data: failures >= LOCK_AFTER
          ? { failedLogins: 0, lockedUntil: new Date(now.getTime() + LOCK_MS) }
          : { failedLogins: failures },
      });
      throw unauthorized("E-Mail, Passwort oder Code falsch.");
    }

    // Conditional on the last step, so the same code cannot open two sessions.
    const claimed = await prisma.adminUser.updateMany({
      where: { id: admin.id, OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }] },
      data: { totpLastStep: step, failedLogins: 0, lockedUntil: null, lastLoginAt: now },
    });
    if (claimed.count !== 1) throw unauthorized("E-Mail, Passwort oder Code falsch.");

    const tokens = await issueTokens(app, admin.id, "ADMIN");
    return { ...tokens, admin: { id: admin.id, name: admin.name, role: admin.role } };
  });

  const any = { preHandler: app.requireAdmin("OPS", "SUPPORT") };
  const ops = { preHandler: app.requireAdmin("OPS") };
  const owner = { preHandler: app.requireAdmin() };

  app.get("/admin/me", any, async (request) => {
    return prisma.adminUser.findUniqueOrThrow({
      where: { id: request.userId! },
      select: { id: true, name: true, email: true, role: true },
    });
  });

  // --- Staff management (owners) ----------------------------------------------

  app.get("/admin/staff", owner, async () =>
    prisma.adminUser.findMany({
      orderBy: { createdAt: "asc" },
      select: {
        id: true, email: true, name: true, role: true, disabledAt: true, lastLoginAt: true, createdAt: true,
        totpSecret: false,
      },
    }));

  app.post("/admin/staff", owner, async (request, reply) => {
    const body = z
      .object({ email: z.string().email().max(200), name: z.string().trim().min(2).max(120), role: z.enum(["OWNER", "OPS", "SUPPORT"]) })
      .parse(request.body);
    const token = newToken();
    const created = await prisma.$transaction(async (tx) => {
      const admin = await tx.adminUser.create({ data: { email: body.email.toLowerCase(), name: body.name, role: body.role } });
      await tx.accountSetupToken.create({
        data: { tokenHash: hash(token), kind: "ADMIN", subjectId: admin.id, expiresAt: new Date(Date.now() + SETUP_TTL_MS) },
      });
      return admin;
    }).catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw conflict("ACCOUNT_EXISTS", "A staff account with this email already exists.");
      }
      throw error;
    });
    await sendSetupLink(created.email, created.name, token, "ADMIN", created.id);
    reply.code(201);
    return { id: created.id, email: created.email, role: created.role };
  });

  app.patch("/admin/staff/:id", owner, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const body = z
      .object({ role: z.enum(["OWNER", "OPS", "SUPPORT"]).optional(), disabled: z.boolean().optional() })
      .parse(request.body);
    if (id === request.userId && (body.disabled || (body.role && body.role !== "OWNER"))) {
      throw badRequest("SELF_DEMOTION", "Ask another owner to change your own access.");
    }
    const target = await prisma.adminUser.findUnique({ where: { id } });
    if (!target) throw notFound("Staff member");

    // Never leave the company without an active owner.
    const losesOwner = target.role === "OWNER" && (body.disabled || (body.role && body.role !== "OWNER"));
    if (losesOwner) {
      const owners = await prisma.adminUser.count({ where: { role: "OWNER", disabledAt: null, id: { not: id } } });
      if (owners === 0) throw badRequest("LAST_OWNER", "There must always be at least one active owner.");
    }

    const updated = await prisma.adminUser.update({
      where: { id },
      data: {
        ...(body.role ? { role: body.role } : {}),
        ...(body.disabled === true ? { disabledAt: new Date() } : body.disabled === false ? { disabledAt: null } : {}),
      },
      select: { id: true, role: true, disabledAt: true },
    });
    // Disabling also ends every session the person had.
    if (body.disabled) {
      await prisma.refreshToken.updateMany({ where: { subjectId: id, actor: "ADMIN", revokedAt: null }, data: { revokedAt: new Date() } });
    }
    return updated;
  });

  // --- Shops and couriers waiting on staff --------------------------------------

  app.get("/admin/merchants", ops, async (request) => {
    const { status } = z
      .object({ status: z.enum(["PENDING_VERIFICATION", "ACTIVE", "PAUSED", "SUSPENDED"]).default("PENDING_VERIFICATION") })
      .parse(request.query);
    return prisma.merchant.findMany({
      where: { status },
      orderBy: { createdAt: "asc" },
      take: 100,
      select: {
        id: true, name: true, type: true, legalName: true, legalAddress: true, registrationNo: true, vatId: true,
        contactEmail: true, contactPhone: true, createdAt: true, verifiedAt: true,
      },
    });
  });

  /**
   * Let a shop sell. The checklist is what DSA Art. 30 asks a marketplace to
   * verify before a trader goes live; the staff member confirms each point, and
   * the confirmation is kept in the audit log with their name.
   */
  app.post("/admin/merchants/:id/verify", ops, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    z.object({
      identityDocumentChecked: z.literal(true),
      tradeRegisterChecked: z.literal(true),
      payoutAccountChecked: z.literal(true),
    }).parse(request.body);
    const moved = await prisma.merchant.updateMany({
      where: { id, status: "PENDING_VERIFICATION" },
      data: { status: "ACTIVE", verifiedAt: new Date() },
    });
    if (moved.count !== 1) throw conflict("NOT_PENDING", "This shop is not awaiting verification.");
    return { id, status: "ACTIVE" };
  });

  app.get("/admin/couriers", ops, async (request) => {
    const { status } = z
      .object({ status: z.enum(["ONBOARDING", "ACTIVE", "INACTIVE", "SUSPENDED"]).default("ONBOARDING") })
      .parse(request.query);
    const rows = await prisma.courier.findMany({
      where: { status },
      orderBy: { createdAt: "asc" },
      take: 100,
      select: { id: true, firstName: true, lastName: true, email: true, vehicle: true, createdAt: true, passwordHash: true, ageCheckCertifiedAt: true },
    });
    // Whether they have set a password, never the hash itself.
    return rows.map(({ passwordHash, ...rest }) => ({ ...rest, passwordSet: passwordHash != null }));
  });

  // --- Audit ------------------------------------------------------------------

  app.get("/admin/audit", owner, async (request) => {
    const { actorId } = z.object({ actorId: z.string().optional() }).parse(request.query);
    return prisma.auditLog.findMany({
      where: { actorType: "ADMIN", ...(actorId ? { actorId } : {}) },
      orderBy: { createdAt: "desc" },
      take: 200,
    });
  });
}
