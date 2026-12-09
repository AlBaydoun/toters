import Fastify from "fastify";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import rateLimit from "@fastify/rate-limit";
import { randomUUID } from "node:crypto";
import { ZodError } from "zod";
import { env } from "./lib/env.js";
import { deliverBatch } from "./lib/outbox.js";
import { registerHandlers } from "./modules/handlers.js";
import subscriptionRoutes, { runSubscriptionBilling } from "./modules/subscriptions.js";
import referralRoutes, { runReferralPayouts } from "./modules/referrals.js";
import recurringRoutes, { runRecurringOrders } from "./modules/recurring.js";
import groupOrderRoutes, { expireGroupOrders } from "./modules/group-orders.js";
import discoveryRoutes from "./modules/discovery.js";
import supportRoutes from "./modules/support.js";
import emailRoutes from "./modules/emails.js";
import onboardingRoutes from "./modules/onboarding.js";
import staffRoutes from "./modules/staff.js";
import notificationRoutes from "./modules/notifications.js";
import callRoutes from "./modules/calls.js";
import { runRetentionSweep } from "./modules/retention.js";
import { runPointsExpiry } from "./modules/loyalty.js";
import {
  withContext, installDefaultSpanSink, startMetricsFlush, stopMetricsFlush,
  flushMetrics, observe, increment,
} from "./lib/observability.js";
import { AppError } from "./lib/errors.js";
import authPlugin from "./plugins/auth.js";
import authRoutes from "./modules/auth.js";
import addressRoutes from "./modules/addresses.js";
import catalogRoutes from "./modules/catalog.js";
import cartRoutes from "./modules/cart.js";
import checkoutRoutes from "./modules/checkout.js";
import orderRoutes from "./modules/orders.js";
import butlerRoutes from "./modules/butler.js";
import dispatchRoutes from "./modules/dispatch.js";
import gdprRoutes from "./modules/gdpr.js";
import paymentRoutes from "./modules/payments.js";
import loyaltyRoutes from "./modules/loyalty.js";
import shiftRoutes from "./modules/shifts.js";
import merchantRoutes from "./modules/merchant.js";
import chatRoutes from "./modules/chat.js";
import reviewRoutes from "./modules/reviews.js";
import cashbackRoutes from "./modules/cashback.js";
import walletRoutes from "./modules/wallet.js";
import opsRoutes from "./modules/ops.js";
import riskRoutes from "./modules/risk.js";
import intelligenceRoutes from "./modules/intelligence.js";
import { runDispatchRound } from "./modules/dispatch.js";
import { refreshZoneForecast } from "./lib/intelligence.js";
import { prisma } from "./lib/prisma.js";
import substitutionRoutes from "./modules/substitutions.js";

declare module "fastify" {
  interface FastifyRequest {
    correlationId?: string;
  }
  interface FastifyInstance {
    requireAuth: (request: import("fastify").FastifyRequest) => Promise<void>;
    requireActor: (
      ...allowed: import("./plugins/auth.js").Actor[]
    ) => (request: import("fastify").FastifyRequest) => Promise<void>;
    requireService: (request: import("fastify").FastifyRequest) => Promise<void>;
    requireAdmin: (
      ...allowed: import("./plugins/auth.js").AdminRole[]
    ) => (request: import("fastify").FastifyRequest) => Promise<void>;
  }
}

/**
 * Outbox worker.
 *
 * Runs in-process rather than as a separate deployment. That is a deliberate
 * early-stage trade: one fewer thing to operate, and the batch is small enough
 * not to interfere with request latency. It becomes a separate process the
 * moment there is more than one API instance, because N instances polling the
 * same table is wasted contention — the claim is already race-safe, so that
 * move is a config change, not a rewrite.
 */
function startOutboxWorker(app: Awaited<ReturnType<typeof Fastify>>, intervalMs = 2000) {
  let running = false;

  const timer = setInterval(() => {
    // Never overlap ticks: a slow handler would otherwise have several workers
    // competing for the same events.
    if (running) return;
    running = true;

    void deliverBatch(25)
      .then((report) => {
        if (report.delivered > 0) observe("outbox.delivered", report.delivered);
        if (report.failed > 0) observe("outbox.failed", report.failed);
        if (report.parked > 0) {
          // Parked events always need a human; make it loud.
          app.log.error({ parked: report.parked }, "outbox events parked after exhausting retries");
          observe("outbox.parked", report.parked);
        }
      })
      .catch((error) => app.log.error({ err: error }, "outbox worker tick failed"))
      .finally(() => {
        running = false;
      });
  }, intervalMs);

  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Dispatch rounds for every live city on a short interval.
 *
 * Ten seconds balances two costs: shorter, and rounds see too few orders to
 * batch; longer, and an order waits visibly for a courier. Like the outbox
 * worker it never overlaps itself.
 */
function startDispatchWorker(app: Awaited<ReturnType<typeof Fastify>>, intervalMs = 10_000) {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void (async () => {
      const cities = await prisma.city.findMany({ where: { isLive: true }, select: { id: true } });
      for (const city of cities) {
        await runDispatchRound(city.id).catch((error) =>
          app.log.error({ err: error, cityId: city.id }, "dispatch round failed"),
        );
      }
    })().finally(() => {
      running = false;
    });
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Refit every zone's forecast hourly. Cheap: a small grid over six weeks. */
function startForecastWorker(app: Awaited<ReturnType<typeof Fastify>>, intervalMs = 3_600_000) {
  const run = async () => {
    const zones = await prisma.deliveryZone.findMany({ where: { isActive: true }, select: { id: true } });
    for (const zone of zones) {
      await refreshZoneForecast(zone.id).catch((error) =>
        app.log.error({ err: error, zoneId: zone.id }, "forecast refresh failed"),
      );
    }
  };
  const timer = setInterval(() => void run(), intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Subscription billing (trials converting, renewals, dunning retries, lapses)
 * and referrer payouts. Hourly is plenty — the dunning schedule is in days — and the run is
 * safe to overlap with itself, because every charge claims its attempt first.
 */
/**
 * Recurring orders. Every five minutes: a run is placed at most a few minutes
 * after the time the customer chose, and reminders go out a day ahead.
 */
function startRecurringWorker(app: Awaited<ReturnType<typeof Fastify>>, intervalMs = 300_000) {
  const run = async () => {
    const report = await runRecurringOrders().catch((error) => {
      app.log.error({ err: error }, "recurring run failed");
      return null;
    });
    if (report && (report.failed > 0 || report.errors > 0)) app.log.warn({ report }, "recurring orders");
    // Abandoned group baskets ride the same tick, so guests' holds are not
    // left on their cards for days.
    await expireGroupOrders().catch((error) => app.log.error({ err: error }, "group expiry failed"));
  };
  const timer = setInterval(() => void run(), intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Daily retention sweep (GDPR Art. 5(1)(e)). Written long ago and never
 * scheduled, which meant none of its deadlines were actually kept.
 */
function startRetentionWorker(app: Awaited<ReturnType<typeof Fastify>>, intervalMs = 86_400_000) {
  const run = async () => {
    const report = await runRetentionSweep().catch((error) => {
      app.log.error({ err: error }, "retention sweep failed");
      return null;
    });
    if (report) app.log.info({ report }, "retention sweep");
    const expiry = await runPointsExpiry().catch((error) => {
      app.log.error({ err: error }, "points expiry failed");
      return null;
    });
    if (expiry) app.log.info({ expiry }, "points expiry");
  };
  const timer = setInterval(() => void run(), intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function startRewardsWorker(app: Awaited<ReturnType<typeof Fastify>>, intervalMs = 3_600_000) {
  const run = async () => {
    const report = await runSubscriptionBilling().catch((error) => {
      app.log.error({ err: error }, "subscription billing run failed");
      return null;
    });
    if (report && (report.failed > 0 || report.errors > 0)) app.log.warn({ report }, "subscription billing");
    // Referrer payouts ride the same hourly tick: the hold is measured in days.
    await runReferralPayouts().catch((error) => app.log.error({ err: error }, "referral payouts failed"));
  };
  const timer = setInterval(() => void run(), intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export async function buildServer() {
  const app = Fastify({
    logger: {
      level: env.NODE_ENV === "development" ? "info" : "warn",
      // Never log identifiers or tokens — the access log is itself personal data.
      redact: ["req.headers.authorization", "req.body.code", "req.body.destination"],
    },
  });

  // Trace context per request. Everything emitted underneath — events, metrics,
  // spans — inherits the correlation id, which is what lets one complaint be
  // followed across checkout, payment, dispatch and the outbox.
  app.addHook("onRequest", (request, _reply, done) => {
    const inbound = request.headers["x-correlation-id"];
    const correlation = typeof inbound === "string" && inbound.length <= 200 ? inbound : randomUUID();
    withContext({ correlationId: correlation }, () => {
      request.correlationId = correlation;
      done();
    });
  });

  app.addHook("onResponse", (request, reply, done) => {
    observe("http.duration_ms", reply.elapsedTime, {
      method: request.method,
      route: request.routeOptions?.url ?? "unknown",
      status: String(reply.statusCode),
    });
    if (reply.statusCode >= 500) {
      increment("http.server_error", { route: request.routeOptions?.url ?? "unknown" });
    }
    done();
  });

  await app.register(cors, { origin: true, credentials: true });
  await app.register(rateLimit, { max: 300, timeWindow: "1 minute" });
  await app.register(websocket);

  // Image uploads arrive as raw binary bodies; Fastify needs to be told not to
  // try parsing them as JSON.
  app.addContentTypeParser(
    ["image/jpeg", "image/png", "image/webp"],
    { parseAs: "buffer" },
    (_req, body, done) => done(null, body),
  );
  await app.register(authPlugin);

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.code(error.statusCode).send({
        error: { code: error.code, message: error.message, details: error.details },
      });
    }
    // Routes validate with zod. Without this, every malformed request in the
    // API answered 500 "Something went wrong" instead of saying what was wrong.
    if (error instanceof ZodError) {
      return reply.code(400).send({
        error: {
          code: "VALIDATION_ERROR",
          message: error.issues[0]?.message ?? "Invalid request.",
          details: error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
        },
      });
    }
    // Errors that carry their own client status — rate limiting (429), a body
    // too large (413), an unsupported media type (415) — keep it. They used to
    // fall through to 500, telling a throttled client the server was broken.
    const status = (error as { statusCode?: number }).statusCode;
    if (typeof status === "number" && status >= 400 && status < 500) {
      return reply.code(status).send({
        error: { code: status === 429 ? "RATE_LIMITED" : "BAD_REQUEST", message: error instanceof Error ? error.message : "Request refused." },
      });
    }
    if ((error as { validation?: unknown }).validation) {
      const message = error instanceof Error ? error.message : "Invalid request.";
      return reply.code(400).send({ error: { code: "VALIDATION_ERROR", message } });
    }
    request.log.error(error);
    return reply.code(500).send({ error: { code: "INTERNAL_ERROR", message: "Something went wrong." } });
  });

  /**
   * Audit every staff request — reads too, because looking at a customer's
   * problem report is processing their data (GDPR Art. 5(2) accountability).
   * Ids and outcome only; bodies are not copied into the log.
   */
  app.addHook("onResponse", async (request, reply) => {
    if (request.actorType !== "ADMIN" || !request.userId) return;
    const params = (request.params ?? {}) as Record<string, string>;
    await prisma.auditLog
      .create({
        data: {
          actorType: "ADMIN",
          actorId: request.userId,
          action: `${request.method} ${request.routeOptions.url ?? request.url}`,
          entityType: (request.routeOptions.url ?? "").split("/")[3] ?? "unknown",
          entityId: params.id ?? params.subjectId ?? "",
          metadata: { statusCode: reply.statusCode, params, role: request.adminRole ?? null },
          ipAddress: request.ip,
        },
      })
      .catch((error) => request.log.error({ err: error }, "audit write failed"));
  });

  app.get("/health", async () => ({ status: "ok", region: env.DATA_REGION }));

  installDefaultSpanSink();
  registerHandlers();
  startMetricsFlush();

  // Workers are skipped under test so a suite does not start polling a database
  // — and so a test that drives the outbox does it explicitly, deterministically.
  const stopWorker = env.NODE_ENV === "test" ? () => undefined : startOutboxWorker(app);
  const backgroundWorkers = env.NODE_ENV === "test"
    ? []
    : [startDispatchWorker(app), startForecastWorker(app), startRewardsWorker(app), startRecurringWorker(app), startRetentionWorker(app)];

  // Drain before exit so a deploy does not leave events and metrics stranded.
  app.addHook("onClose", async () => {
    stopWorker();
    backgroundWorkers.forEach((stop) => stop());
    stopMetricsFlush();
    await deliverBatch(200).catch(() => undefined);
    await flushMetrics().catch(() => undefined);
  });

  await app.register(authRoutes, { prefix: "/v1" });
  await app.register(addressRoutes, { prefix: "/v1" });
  await app.register(catalogRoutes, { prefix: "/v1" });
  await app.register(cartRoutes, { prefix: "/v1" });
  await app.register(checkoutRoutes, { prefix: "/v1" });
  await app.register(orderRoutes, { prefix: "/v1" });
  await app.register(butlerRoutes, { prefix: "/v1" });
  await app.register(dispatchRoutes, { prefix: "/v1" });
  await app.register(paymentRoutes, { prefix: "/v1" });
  await app.register(loyaltyRoutes, { prefix: "/v1" });
  await app.register(shiftRoutes, { prefix: "/v1" });
  await app.register(merchantRoutes, { prefix: "/v1" });
  await app.register(chatRoutes, { prefix: "/v1" });
  await app.register(reviewRoutes, { prefix: "/v1" });
  await app.register(cashbackRoutes, { prefix: "/v1" });
  await app.register(walletRoutes, { prefix: "/v1" });
  await app.register(riskRoutes, { prefix: "/v1" });
  await app.register(intelligenceRoutes, { prefix: "/v1" });
  await app.register(opsRoutes, { prefix: "/v1" });
  await app.register(substitutionRoutes, { prefix: "/v1" });
  await app.register(gdprRoutes, { prefix: "/v1" });
  await app.register(subscriptionRoutes, { prefix: "/v1" });
  await app.register(referralRoutes, { prefix: "/v1" });
  await app.register(recurringRoutes, { prefix: "/v1" });
  await app.register(groupOrderRoutes, { prefix: "/v1" });
  await app.register(discoveryRoutes, { prefix: "/v1" });
  await app.register(supportRoutes, { prefix: "/v1" });
  await app.register(emailRoutes, { prefix: "/v1" });
  await app.register(onboardingRoutes, { prefix: "/v1" });
  await app.register(staffRoutes, { prefix: "/v1" });
  await app.register(notificationRoutes, { prefix: "/v1" });
  await app.register(callRoutes, { prefix: "/v1" });

  return app;
}

if (process.argv[1]?.endsWith("server.js") || process.argv[1]?.endsWith("server.ts")) {
  const app = await buildServer();
  await app.listen({ port: env.PORT, host: "0.0.0.0" });
}
