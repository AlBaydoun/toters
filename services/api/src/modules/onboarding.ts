import type { FastifyInstance } from "fastify";
import { createHash, randomBytes } from "node:crypto";
import argon2 from "argon2";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { badRequest, conflict, notFound } from "../lib/errors.js";
import { emit } from "../lib/outbox.js";
import { correlationId } from "../lib/observability.js";
import { env } from "../lib/env.js";
import { esc, sendOnce } from "../lib/mailer.js";
import { zoneForPoint } from "../lib/geo.js";
import * as totp from "../lib/totp.js";

/**
 * Shops and couriers applying to join, and the path from an approved
 * application to a working login.
 *
 * Shops: the form collects the trader information DSA Art. 30 requires a
 * marketplace to hold. Approval creates the store in PENDING_VERIFICATION —
 * it cannot sell until ops has checked the identity document and payout
 * account and verified it — plus an owner account with a one-time link to set
 * a password.
 *
 * Couriers: an application for employment, so only what hiring needs
 * (§26 BDSG). Approval creates the courier in ONBOARDING with a setup link;
 * they can sign in, but take no orders until ops activates them after the
 * contract and training.
 *
 * Setup links are random, single-use, short-lived, and only their hash is
 * stored. Courier login used to verify every password against a placeholder
 * hash, so no courier could sign in at all; it now checks the courier's own.
 */

const SETUP_TOKEN_TTL_MS = 7 * 86_400_000;
const PASSWORD = z.string().min(12).max(200);

const merchantApplication = z.object({
  businessName: z.string().trim().min(2).max(200),
  legalForm: z.string().trim().min(2).max(60),
  registrationNo: z.string().trim().max(60).optional(),
  vatId: z.string().trim().regex(/^DE\d{9}$/, "USt-IdNr. im Format DE123456789").optional(),
  street: z.string().trim().min(2).max(120),
  houseNumber: z.string().trim().min(1).max(20),
  postalCode: z.string().regex(/^\d{5}$/),
  city: z.string().trim().min(2).max(80),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  storeType: z.enum(["RESTAURANT", "CAFE", "GROCERY", "PHARMACY", "RETAIL", "CONVENIENCE"]),
  website: z.string().url().max(300).optional(),
  menuUrl: z.string().url().max(300).optional(),
  contactName: z.string().trim().min(2).max(120),
  contactEmail: z.string().email().max(200),
  contactPhone: z.string().trim().regex(/^\+?[0-9 ()/-]{6,20}$/),
  /** DSA Art. 30(1)(e). Must be true; recorded with the time. */
  selfCertification: z.literal(true),
});

const courierApplication = z.object({
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  email: z.string().email().max(200),
  phone: z.string().trim().regex(/^\+?[0-9 ()/-]{6,20}$/),
  citySlug: z.string().max(80),
  vehicle: z.enum(["BICYCLE", "E_BIKE", "E_SCOOTER", "CAR", "ON_FOOT"]),
  dateOfBirth: z.string().date(),
  hoursPerWeek: z.number().int().min(5).max(40),
  rightToWork: z.literal(true),
});

export default async function onboardingRoutes(app: FastifyInstance) {
  const admin = { preHandler: app.requireAdmin("OPS") };
  // Public forms: a tighter limit than the API default, per address.
  const publicForm = { config: { rateLimit: { max: 5, timeWindow: "10 minutes" } } };
  // Setting up an account may take a few tries (a mistyped code); still far
  // too few for guessing a 256-bit link.
  const setupForm = { config: { rateLimit: { max: 15, timeWindow: "10 minutes" } } };

  app.post("/partners/applications", publicForm, async (request, reply) => {
    const body = merchantApplication.parse(request.body);
    const pending = await prisma.merchantApplication.count({
      where: { contactEmail: body.contactEmail, status: "SUBMITTED" },
    });
    if (pending > 0) throw conflict("APPLICATION_PENDING", "Zu dieser E-Mail-Adresse liegt bereits eine Bewerbung vor.");

    const { selfCertification: _, ...data } = body;
    const created = await prisma.$transaction(async (tx) => {
      const row = await tx.merchantApplication.create({ data: { ...data, selfCertifiedAt: new Date() } });
      await emit(tx, "onboarding.application_received", { kind: "MERCHANT" }, {
        aggregate: "merchant_application", aggregateId: row.id, correlationId: correlationId(),
      });
      return row;
    });
    reply.code(201);
    return { id: created.id, status: created.status, message: "Danke! Wir melden uns innerhalb von drei Werktagen." };
  });

  app.post("/couriers/applications", publicForm, async (request, reply) => {
    const body = courierApplication.parse(request.body);
    const city = await prisma.city.findUnique({ where: { slug: body.citySlug } });
    if (!city || !city.isLive) throw badRequest("CITY_NOT_LIVE", "In dieser Stadt stellen wir gerade nicht ein.");

    // Employment: 18+ (JArbSchG would otherwise apply, and couriers check IDs
    // for alcohol). Checked on the date given; verified with documents later.
    const dob = new Date(body.dateOfBirth);
    const eighteen = new Date(dob);
    eighteen.setFullYear(eighteen.getFullYear() + 18);
    if (eighteen > new Date()) throw badRequest("TOO_YOUNG", "Für die Arbeit als Kurier musst du mindestens 18 Jahre alt sein.");

    const existing = await prisma.courierApplication.count({ where: { email: body.email, status: "SUBMITTED" } });
    if (existing > 0) throw conflict("APPLICATION_PENDING", "Zu dieser E-Mail-Adresse liegt bereits eine Bewerbung vor.");

    const { citySlug: _slug, rightToWork, dateOfBirth: _dob, ...rest } = body;
    const row = await prisma.courierApplication.create({
      data: { ...rest, cityId: city.id, dateOfBirth: dob, rightToWork },
    });
    reply.code(201);
    return { id: row.id, status: row.status, message: "Danke! Wir melden uns innerhalb von drei Werktagen." };
  });

  // --- Review ---------------------------------------------------------------

  app.get("/admin/applications/:kind", admin, async (request) => {
    const { kind } = z.object({ kind: z.enum(["merchants", "couriers"]) }).parse(request.params);
    const { status } = z.object({ status: z.enum(["SUBMITTED", "APPROVED", "REJECTED"]).default("SUBMITTED") }).parse(request.query);
    return kind === "merchants"
      ? prisma.merchantApplication.findMany({ where: { status }, orderBy: { createdAt: "asc" }, take: 100 })
      : prisma.courierApplication.findMany({ where: { status }, orderBy: { createdAt: "asc" }, take: 100 });
  });

  app.post("/admin/applications/:kind/:id/reject", admin, async (request) => {
    const { kind, id } = z.object({ kind: z.enum(["merchants", "couriers"]), id: z.string() }).parse(request.params);
    const { note } = z.object({ note: z.string().trim().min(3).max(1000) }).parse(request.body);
    const data = { status: "REJECTED" as const, reviewNote: note, reviewedBy: request.userId ?? null, reviewedAt: new Date() };
    const moved = kind === "merchants"
      ? await prisma.merchantApplication.updateMany({ where: { id, status: "SUBMITTED" }, data })
      : await prisma.courierApplication.updateMany({ where: { id, status: "SUBMITTED" }, data });
    if (moved.count !== 1) throw conflict("NOT_PENDING", "This application is not awaiting review.");
    return { id, status: "REJECTED" };
  });

  /**
   * Approve a shop. Registration and VAT numbers are required here even when
   * the form left them blank: ops fills them from the verified documents, and
   * a store cannot be created without them.
   */
  app.post("/admin/applications/merchants/:id/approve", admin, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const body = z
      .object({
        citySlug: z.string(),
        registrationNo: z.string().trim().min(2).max(60).optional(),
        vatId: z.string().trim().regex(/^DE\d{9}$/).optional(),
        latitude: z.number().optional(),
        longitude: z.number().optional(),
      })
      .parse(request.body);

    const application = await prisma.merchantApplication.findUnique({ where: { id } });
    if (!application || application.status !== "SUBMITTED") throw conflict("NOT_PENDING", "This application is not awaiting review.");
    const city = await prisma.city.findUnique({ where: { slug: body.citySlug } });
    if (!city) throw notFound("City");

    const registrationNo = body.registrationNo ?? application.registrationNo;
    const vatId = body.vatId ?? application.vatId;
    const latitude = body.latitude ?? application.latitude;
    const longitude = body.longitude ?? application.longitude;
    if (!registrationNo || !vatId) throw badRequest("TRADER_DATA_MISSING", "Registration and VAT numbers are required to create the store.");
    if (latitude == null || longitude == null) throw badRequest("LOCATION_MISSING", "The store's coordinates are required.");
    const zone = await zoneForPoint(latitude, longitude);

    const token = newToken();
    const result = await prisma.$transaction(async (tx) => {
      const claimed = await tx.merchantApplication.updateMany({
        where: { id, status: "SUBMITTED" },
        data: { status: "APPROVED", reviewedBy: request.userId ?? null, reviewedAt: new Date() },
      });
      if (claimed.count !== 1) throw conflict("NOT_PENDING", "This application is not awaiting review.");

      const merchant = await tx.merchant.create({
        data: {
          slug: await uniqueSlug(tx, application.businessName),
          name: application.businessName,
          type: application.storeType,
          // Not ACTIVE: identity and payout account are verified first.
          status: "PENDING_VERIFICATION",
          cityId: city.id,
          zoneId: zone?.id ?? null,
          street: application.street,
          houseNumber: application.houseNumber,
          postalCode: application.postalCode,
          addressCity: application.city,
          latitude,
          longitude,
          legalName: `${application.businessName} ${application.legalForm}`.trim(),
          legalAddress: `${application.street} ${application.houseNumber}, ${application.postalCode} ${application.city}`,
          registrationNo,
          vatId,
          contactEmail: application.contactEmail,
          contactPhone: application.contactPhone,
        },
      });
      const [firstName, ...rest] = application.contactName.split(" ");
      const staff = await tx.merchantStaff.create({
        data: {
          merchantId: merchant.id,
          email: application.contactEmail,
          // Unusable until the owner sets a password through the link.
          passwordHash: "!",
          firstName: firstName ?? null,
          lastName: rest.join(" ") || null,
          role: "OWNER",
        },
      });
      await tx.merchantApplication.update({ where: { id }, data: { merchantId: merchant.id } });
      await tx.accountSetupToken.create({
        data: { tokenHash: hash(token), kind: "MERCHANT_STAFF", subjectId: staff.id, expiresAt: new Date(Date.now() + SETUP_TOKEN_TTL_MS) },
      });
      await emit(tx, "onboarding.approved", { kind: "MERCHANT", merchantId: merchant.id }, {
        aggregate: "merchant_application", aggregateId: id, correlationId: correlationId(), actorType: "ADMIN",
      });
      return { merchant, staff };
    }).catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw conflict("ACCOUNT_EXISTS", "A staff account with this email already exists.");
      }
      throw error;
    });

    // Sent directly, not through the outbox: the link must never be written to
    // the event table in the clear.
    await sendSetupLink(result.staff.email, application.contactName, token, "MERCHANT_STAFF", result.staff.id);
    return { merchantId: result.merchant.id, status: result.merchant.status };
  });

  app.post("/admin/applications/couriers/:id/approve", admin, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const application = await prisma.courierApplication.findUnique({ where: { id } });
    if (!application || application.status !== "SUBMITTED") throw conflict("NOT_PENDING", "This application is not awaiting review.");

    const token = newToken();
    const courier = await prisma.$transaction(async (tx) => {
      const claimed = await tx.courierApplication.updateMany({
        where: { id, status: "SUBMITTED" },
        data: { status: "APPROVED", reviewedBy: request.userId ?? null, reviewedAt: new Date() },
      });
      if (claimed.count !== 1) throw conflict("NOT_PENDING", "This application is not awaiting review.");
      const created = await tx.courier.create({
        data: {
          firstName: application.firstName,
          lastName: application.lastName,
          email: application.email,
          phone: application.phone,
          cityId: application.cityId,
          vehicle: application.vehicle,
          contractedHoursPerWeek: application.hoursPerWeek,
          status: "ONBOARDING",
        },
      });
      await tx.courierApplication.update({ where: { id }, data: { courierId: created.id } });
      await tx.accountSetupToken.create({
        data: { tokenHash: hash(token), kind: "COURIER", subjectId: created.id, expiresAt: new Date(Date.now() + SETUP_TOKEN_TTL_MS) },
      });
      await emit(tx, "onboarding.approved", { kind: "COURIER", courierId: created.id }, {
        aggregate: "courier_application", aggregateId: id, correlationId: correlationId(), actorType: "ADMIN",
      });
      return created;
    }).catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw conflict("ACCOUNT_EXISTS", "A courier with this email or phone already exists.");
      }
      throw error;
    });

    await sendSetupLink(courier.email, courier.firstName, token, "COURIER", courier.id);
    return { courierId: courier.id, status: courier.status };
  });

  /** A lost or expired link: issue a new one, which voids the old. */
  app.post("/admin/setup-links/:kind/:subjectId", admin, async (request) => {
    const { kind, subjectId } = z
      .object({ kind: z.enum(["MERCHANT_STAFF", "COURIER", "ADMIN"]), subjectId: z.string() })
      .parse(request.params);
    const subject = kind === "COURIER"
      ? await prisma.courier.findUnique({ where: { id: subjectId }, select: { email: true, firstName: true } })
      : kind === "ADMIN"
        ? await prisma.adminUser.findUnique({ where: { id: subjectId }, select: { email: true, name: true } })
            .then((a) => (a ? { email: a.email, firstName: a.name } : null))
        : await prisma.merchantStaff.findUnique({ where: { id: subjectId }, select: { email: true, firstName: true } });
    if (!subject) throw notFound("Account");
    const token = newToken();
    await prisma.$transaction([
      prisma.accountSetupToken.updateMany({ where: { subjectId, usedAt: null }, data: { usedAt: new Date() } }),
      prisma.accountSetupToken.create({
        data: { tokenHash: hash(token), kind, subjectId, expiresAt: new Date(Date.now() + SETUP_TOKEN_TTL_MS) },
      }),
    ]);
    await sendSetupLink(subject.email, subject.firstName ?? "", token, kind, `${subjectId}:${Date.now()}`);
    return { sent: true };
  });

  /** Courier activation after contract and training. Never automatic. */
  app.post("/admin/couriers/:id/activate", admin, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const courier = await prisma.courier.findUnique({ where: { id } });
    if (!courier) throw notFound("Courier");
    if (!courier.passwordHash) throw badRequest("SETUP_INCOMPLETE", "The courier has not set a password yet.");
    await prisma.courier.update({ where: { id }, data: { status: "ACTIVE" } });
    return { id, status: "ACTIVE" };
  });

  // --- Account setup ----------------------------------------------------------

  /**
   * Staff accounts enrol a second factor during setup: this issues the secret
   * for the authenticator app without using up the link. Asking again returns
   * the same secret, so a reload does not invalidate what was already scanned.
   */
  app.post("/auth/setup-totp", setupForm, async (request) => {
    const { token } = z.object({ token: z.string().min(20).max(200) }).parse(request.body);
    const row = await prisma.accountSetupToken.findUnique({ where: { tokenHash: hash(token) } });
    if (!row || row.usedAt || row.expiresAt < new Date() || row.kind !== "ADMIN") {
      throw badRequest("LINK_INVALID", "Dieser Link ist ungültig oder abgelaufen. Bitte fordere einen neuen an.");
    }
    const admin = await prisma.adminUser.findUniqueOrThrow({ where: { id: row.subjectId } });
    const secret = admin.totpPendingSecret ?? totp.generateSecret();
    if (!admin.totpPendingSecret) {
      await prisma.adminUser.update({ where: { id: admin.id }, data: { totpPendingSecret: secret } });
    }
    return { secret, otpauthUri: totp.otpauthUri("Liefero Admin", admin.email, secret) };
  });

  app.post("/auth/setup-password", setupForm, async (request) => {
    const body = z
      .object({ token: z.string().min(20).max(200), password: PASSWORD, totpCode: z.string().optional() })
      .parse(request.body);
    const passwordHash = await argon2.hash(body.password, { type: argon2.argon2id });

    const used = await prisma.$transaction(async (tx) => {
      const row = await tx.accountSetupToken.findUnique({ where: { tokenHash: hash(body.token) } });
      if (!row || row.usedAt || row.expiresAt < new Date()) return null;

      // Staff: the link is only used up once a code from the new authenticator
      // checks out, so a mistyped code can simply be tried again.
      let totpData: { totpSecret: string; totpPendingSecret: null; totpLastStep: number } | null = null;
      if (row.kind === "ADMIN") {
        const admin = await tx.adminUser.findUniqueOrThrow({ where: { id: row.subjectId } });
        const step = admin.totpPendingSecret && body.totpCode
          ? totp.verify(admin.totpPendingSecret, body.totpCode, Date.now(), null)
          : null;
        if (step == null) return "TOTP_INVALID" as const;
        totpData = { totpSecret: admin.totpPendingSecret!, totpPendingSecret: null, totpLastStep: step };
      }

      const claimed = await tx.accountSetupToken.updateMany({
        where: { id: row.id, usedAt: null },
        data: { usedAt: new Date() },
      });
      if (claimed.count !== 1) return null;
      if (row.kind === "COURIER") {
        await tx.courier.update({ where: { id: row.subjectId }, data: { passwordHash } });
      } else if (row.kind === "ADMIN") {
        await tx.adminUser.update({ where: { id: row.subjectId }, data: { passwordHash, ...totpData! } });
      } else {
        await tx.merchantStaff.update({ where: { id: row.subjectId }, data: { passwordHash } });
      }
      return row.kind;
    });
    if (used === "TOTP_INVALID") {
      throw badRequest("TOTP_INVALID", "Der Code aus der Authenticator-App stimmt nicht. Bitte erneut versuchen.");
    }
    // One answer for unknown, used and expired links: the response must not
    // tell someone probing tokens which ones once existed.
    if (!used) throw badRequest("LINK_INVALID", "Dieser Link ist ungültig oder abgelaufen. Bitte fordere einen neuen an.");
    return { ok: true, accountType: used };
  });
}

export function newToken() {
  return randomBytes(32).toString("base64url");
}

export function hash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

async function uniqueSlug(tx: Prisma.TransactionClient, name: string) {
  const base = name
    .toLowerCase()
    .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 50) || "shop";
  for (let n = 0; n < 50; n += 1) {
    const slug = n === 0 ? base : `${base}-${n + 1}`;
    if (!(await tx.merchant.findUnique({ where: { slug }, select: { id: true } }))) return slug;
  }
  return `${base}-${randomBytes(3).toString("hex")}`;
}

export async function sendSetupLink(to: string, name: string, token: string, kind: string, dedupe: string) {
  const base = kind === "ADMIN" ? env.ADMIN_WEB_URL : env.PUBLIC_WEB_URL;
  const link = `${base}/setup#token=${encodeURIComponent(token)}`;
  const role = kind === "COURIER" ? "Kurier-App" : kind === "ADMIN" ? "Admin-Konsole" : "Partner-Konsole";
  const text =
    `Hallo ${name},\n\nwillkommen bei Liefero! Lege hier dein Passwort für die ${role} fest:\n${link}\n\n` +
    "Der Link ist 7 Tage gültig und funktioniert nur einmal.";
  await sendOnce({
    userId: null,
    kind: "ACCOUNT_SETUP",
    dedupeKey: `setup:${kind}:${dedupe}`,
    to,
    email: {
      subject: "Willkommen bei Liefero — Passwort festlegen",
      text,
      html: `<p>Hallo ${esc(name)},</p><p>willkommen bei Liefero! Lege hier dein Passwort für die ${esc(role)} fest:</p>` +
        `<p><a href="${esc(link)}">Passwort festlegen</a></p><p>Der Link ist 7 Tage gültig und funktioniert nur einmal.</p>`,
    },
  });
}
