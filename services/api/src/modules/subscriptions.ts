import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { AppError, badRequest, conflict, notFound } from "../lib/errors.js";
import { emit } from "../lib/outbox.js";
import { correlationId } from "../lib/observability.js";
import { createPsp, type PspRail } from "../lib/psp.js";
import { idempotent } from "../lib/idempotency.js";
import { liveSubscription, planFor } from "../lib/subscription-state.js";
import { subscription as sub } from "@liefero/shared";

const psp = createPsp();

/**
 * Liefero Plus.
 *
 * The legal rules live in @liefero/shared/subscription as pure functions. This
 * module applies them, and two of them shape the API itself:
 *
 *  - §312k BGB: cancellation is one authenticated call with no retention flow in
 *    front of it, and the response IS the confirmation — receipt time and
 *    effective date — mirrored by an event that sends it on a durable medium.
 *  - §312j(3) BGB: the subscribe button label is served by the API, so a client
 *    cannot ship "Jetzt starten" on a trial that turns into a paid contract.
 */
export default async function subscriptionRoutes(app: FastifyInstance) {
  const customer = { preHandler: app.requireActor("CUSTOMER") };

  for (const plan of Object.values(sub.PLANS)) sub.assertPlanCompliant(plan);

  app.get("/plans", async () => {
    return Object.values(sub.PLANS).map((plan) => ({
      code: plan.code,
      interval: plan.interval,
      price: plan.price,
      trialDays: plan.trialDays,
      benefits: plan.benefits,
      subscribeButtonLabel: sub.SUBSCRIBE_BUTTON_LABEL,
      // Everything the customer must know before committing, stated in plain
      // words rather than left to the terms.
      terms: {
        initialTermMonths: plan.initialTermMonths,
        afterInitialTerm: `Danach monatlich kündbar zu ${(plan.renewalMonthlyPrice / 100).toFixed(2).replace(".", ",")} € pro Monat.`,
        cancellation: "Jederzeit über „Verträge hier kündigen“ in deinem Konto.",
        withdrawal: "14 Tage Widerrufsrecht ab Abschluss.",
        trial: plan.trialDays > 0
          ? `Die ersten ${plan.trialDays} Tage sind kostenlos. Kündigst du vorher, zahlst du nichts.`
          : null,
      },
    }));
  });

  app.post("/me/subscription", { ...customer }, idempotent("subscription.create", async (request, reply) => {
    const body = z
      .object({
        planCode: z.string(),
        methodId: z.string().optional(),
        /**
         * Separate, explicit, recorded. Bundling it into a terms checkbox would not
         * be the express request §356(4) BGB requires.
         */
        consentToImmediateStart: z.boolean(),
      })
      .parse(request.body);

    const userId = request.userId!;
    const plan = sub.PLANS[body.planCode];
    if (!plan) throw badRequest("UNKNOWN_PLAN", "That plan does not exist.");

    if (await liveSubscription(userId)) {
      throw conflict("ALREADY_SUBSCRIBED", "You already have Liefero Plus.");
    }

    const method = body.methodId
      ? await prisma.paymentMethod.findFirst({ where: { removedAt: null, id: body.methodId, userId } })
      : await prisma.paymentMethod.findFirst({ where: { removedAt: null, userId, isDefault: true } });
    if (!method) throw badRequest("NO_PAYMENT_METHOD", "Add a payment method to subscribe.");
    if (method.type === "CASH_ON_DELIVERY" || method.type === "CREDIT") {
      throw badRequest("UNSUPPORTED_METHOD", "Plus is billed by card, SEPA or PayPal.");
    }

    // The free trial is for a first subscription only. Otherwise cancelling on
    // day 29 and resubscribing is an indefinite free plan.
    const previous = await prisma.subscription.count({ where: { userId } });
    const trialDays = previous === 0 ? plan.trialDays : 0;
    const effective = { ...plan, trialDays };

    const now = new Date();
    const timeline = sub.timeline(effective, now);

    const created = await prisma.$transaction(async (tx) => {
      const subscription = await tx.subscription.create({
        data: {
          userId,
          planCode: plan.code,
          status: trialDays > 0 ? "TRIALING" : "ACTIVE",
          startedAt: now,
          trialDays,
          methodId: method.id,
          consentedToImmediateStart: body.consentToImmediateStart,
          consentRecordedAt: body.consentToImmediateStart ? now : null,
        },
      });
      await emit(tx, "subscription.started", { planCode: plan.code, trialEndsAt: timeline.trialEndsAt?.toISOString() ?? null }, {
        aggregate: "subscription", aggregateId: subscription.id,
        correlationId: correlationId(), actorType: "CUSTOMER", actorId: userId,
      });
      return subscription;
    });

    // No trial: the first period is charged now. A trial is charged at its end
    // by the billing run, not today.
    // If that first charge fails the subscription never started: no benefits,
    // no dunning, nothing to cancel later.
    if (trialDays === 0) {
      const first = await chargePeriod(created.id, now);
      if (first.invoice?.status !== "PAID") {
        await prisma.subscription.update({
          where: { id: created.id },
          data: { status: "ENDED", cancelEffectiveAt: now, cancelReason: "INITIAL_PAYMENT_FAILED" },
        });
        throw new AppError(402, "PAYMENT_FAILED", "Die Zahlung ist fehlgeschlagen. Bitte prüfe deine Zahlungsart.");
      }
    }

    reply.code(201);
    return {
      id: created.id,
      status: created.status,
      planCode: plan.code,
      trialDays,
      timeline,
      cancellationButtonLabel: sub.CANCELLATION_BUTTON_LABEL,
    };
  }));

  app.get("/me/subscription", customer, async (request) => {
    const live = await liveSubscription(request.userId!);
    if (!live) return { active: false, cancellationButtonLabel: sub.CANCELLATION_BUTTON_LABEL };

    const { subscription, plan } = live;
    const now = new Date();
    const period = sub.currentPeriod(plan, subscription.startedAt, now);

    const orders = await prisma.order.findMany({
      where: {
        userId: request.userId!,
        status: { in: ["DELIVERED", "SETTLED"] },
        placedAt: { gte: period.start, lt: period.end },
      },
      select: { subscriptionSavings: true, cashbackAward: { select: { boostAmount: true } } },
    });

    const report = sub.savings(
      period.price,
      orders.map((o) => {
        const s = (o.subscriptionSavings ?? {}) as { deliveryFeeWaived?: number; serviceFeeDiscount?: number };
        return {
          deliveryFeeWaived: s.deliveryFeeWaived ?? 0,
          serviceFeeDiscount: s.serviceFeeDiscount ?? 0,
          cashbackBoost: o.cashbackAward?.boostAmount ?? 0,
        };
      }),
    );

    return {
      active: true,
      id: subscription.id,
      status: subscription.status,
      planCode: plan.code,
      benefits: plan.benefits,
      period: { start: period.start, end: period.end, price: period.price, inTrial: period.inTrial },
      cancelEffectiveAt: subscription.cancelEffectiveAt,
      // Shown even when unflattering. Cancelling is one tap away; hiding a
      // negative number buys nothing but a customer who feels misled later.
      savings: report,
      cancellationButtonLabel: sub.CANCELLATION_BUTTON_LABEL,
    };
  });

  /** §312k confirmation page: what happens if the customer cancels now. */
  app.get("/me/subscription/cancellation", customer, async (request) => {
    // By contract, not by benefits. A subscriber whose renewal failed has no
    // benefits but still has a contract, and §312k requires the way out to be
    // reachable for as long as the contract exists.
    const contract = await prisma.subscription.findFirst({
      where: { userId: request.userId!, status: { in: ["TRIALING", "ACTIVE", "CANCELLING"] } },
      orderBy: { startedAt: "desc" },
    });
    const plan = contract ? planFor(contract) : null;
    if (!contract || !plan) throw notFound("Subscription");
    const preview = sub.cancel(plan, contract.startedAt, new Date());
    return {
      effectiveAt: preview.effectiveAt,
      duringTrial: preview.duringTrial,
      confirmButtonLabel: sub.CANCELLATION_CONFIRM_LABEL,
      // No retention offer, no "are you sure" maze. §312k requires the path to
      // be direct, and an obstacle course in front of it is exactly what the
      // provision was written against.
      note: preview.duringTrial
        ? "Du kündigst in der Testphase. Es wird nichts berechnet."
        : "Plus bleibt bis zum Ende des bezahlten Zeitraums aktiv.",
    };
  });

  /**
   * §312k: one call, and the response is the confirmation. Idempotent: pressing
   * it twice returns the same receipt rather than an error.
   */
  app.post("/me/subscription/cancel", customer, async (request) => {
    const { reason } = z.object({ reason: z.string().max(500).optional() }).parse(request.body ?? {});
    const userId = request.userId!;

    const existing = await prisma.subscription.findFirst({
      where: { userId, status: { in: ["TRIALING", "ACTIVE", "CANCELLING"] } },
      orderBy: { startedAt: "desc" },
    });
    if (!existing) throw notFound("Subscription");

    if (existing.status === "CANCELLING" && existing.cancelReceivedAt && existing.cancelEffectiveAt) {
      return confirmation(existing.cancelReceivedAt, existing.cancelEffectiveAt);
    }

    const plan = planFor(existing)!;
    const result = sub.cancel(plan, existing.startedAt, new Date());

    await prisma.$transaction(async (tx) => {
      await tx.subscription.update({
        where: { id: existing.id },
        data: {
          status: "CANCELLING",
          cancelReceivedAt: result.receivedAt,
          cancelEffectiveAt: result.effectiveAt,
          cancelReason: reason ?? null,
        },
      });
      // Drives the confirmation email. §312k requires it on a durable medium,
      // and an in-app message alone is not one.
      await emit(tx, "subscription.cancelled", {
        receivedAt: result.receivedAt.toISOString(),
        effectiveAt: result.effectiveAt.toISOString(),
      }, {
        aggregate: "subscription", aggregateId: existing.id,
        correlationId: correlationId(), actorType: "CUSTOMER", actorId: userId,
      });
    });

    return confirmation(result.receivedAt, result.effectiveAt);
  });

  /** §355 BGB withdrawal within 14 days, refunded to the original method (§357(3)). */
  app.post("/me/subscription/withdraw", customer, async (request) => {
    const userId = request.userId!;
    const live = await prisma.subscription.findFirst({
      where: { userId, status: { in: ["TRIALING", "ACTIVE", "CANCELLING"] } },
      orderBy: { startedAt: "desc" },
      include: { invoices: { where: { status: "PAID" } } },
    });
    if (!live) throw notFound("Subscription");

    const plan = planFor(live)!;
    const paid = live.invoices.reduce((s, i) => s + i.amount - i.refundedAmount, 0);
    const result = sub.withdraw(plan, live.startedAt, new Date(), paid, live.consentedToImmediateStart);

    if (!result.allowed) {
      throw badRequest("WITHDRAWAL_EXPIRED", "The 14-day withdrawal period has ended. You can still cancel.");
    }

    // Refund to the method that paid, as §357(3) requires — not as credit.
    let remaining = result.refund;
    for (const invoice of live.invoices) {
      if (remaining <= 0) break;
      const refundable = invoice.amount - invoice.refundedAmount;
      const take = Math.min(refundable, remaining);
      if (take > 0 && invoice.providerRef) {
        await psp.refund(invoice.providerRef, take, "SUBSCRIPTION_WITHDRAWAL");
      }
      await prisma.subscriptionInvoice.update({
        where: { id: invoice.id },
        data: { refundedAmount: { increment: take }, status: take >= refundable ? "REFUNDED" : invoice.status },
      });
      remaining -= take;
    }

    await prisma.subscription.update({
      where: { id: live.id },
      data: { status: "WITHDRAWN", withdrawnAt: new Date(), cancelEffectiveAt: new Date() },
    });

    return { withdrawn: true, refund: result.refund, retainedForServiceUsed: result.retained, basis: result.reason };
  });
}

function confirmation(receivedAt: Date, effectiveAt: Date) {
  return {
    cancelled: true,
    receivedAt,
    effectiveAt,
    message:
      `Deine Kündigung ist am ${receivedAt.toLocaleString("de-DE", { timeZone: "Europe/Berlin" })} eingegangen ` +
      `und wird zum ${effectiveAt.toLocaleDateString("de-DE", { timeZone: "Europe/Berlin" })} wirksam.`,
    // §312k(4): the same confirmation also goes out by email (durable medium),
    // sent from the subscription.cancelled event. Customers who signed up by
    // phone have no address; for them this in-app confirmation is the record.
  };
}

/**
 * Charge one billing period, following the dunning schedule.
 *
 * The unique (subscription, periodStart) index means one invoice per period;
 * the attempt counter is claimed with a conditional update, so two billing runs
 * racing on the same invoice cannot both charge it. Each attempt carries its
 * own idempotency key, so a network retry of one attempt replays rather than
 * charging twice. Renewals after the first payment are merchant-initiated
 * transactions, which PSD2 exempts from a fresh SCA challenge.
 */
export async function chargePeriod(subscriptionId: string, at: Date) {
  const subscription = await prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId } });
  const plan = planFor(subscription)!;
  const period = sub.currentPeriod(plan, subscription.startedAt, at);
  if (period.price === 0) return { invoice: null, action: { kind: "SETTLED" } as sub.DunningAction };

  const key = { subscriptionId_periodStart: { subscriptionId, periodStart: period.start } };
  let invoice = await prisma.subscriptionInvoice.findUnique({ where: key });
  if (!invoice) {
    invoice = await prisma.subscriptionInvoice
      .create({ data: { subscriptionId, periodStart: period.start, periodEnd: period.end, amount: period.price } })
      // Lost the race to a concurrent run: use the invoice it made.
      .catch(() => prisma.subscriptionInvoice.findUniqueOrThrow({ where: key }));
  }

  const action = sub.dunningAction(period.start, invoice, at);
  if (action.kind !== "CHARGE") return { invoice, action };

  const attempt = invoice.attempts + 1;
  const claimed = await prisma.subscriptionInvoice.updateMany({
    where: { id: invoice.id, attempts: invoice.attempts, status: { notIn: ["PAID", "REFUNDED"] } },
    data: { attempts: attempt, lastAttemptAt: at, status: "PENDING" },
  });
  if (claimed.count !== 1) {
    return { invoice: await prisma.subscriptionInvoice.findUniqueOrThrow({ where: key }), action };
  }

  const method = subscription.methodId
    ? await prisma.paymentMethod.findFirst({ where: { id: subscription.methodId, removedAt: null } })
    : null;

  try {
    if (!method) throw new Error("No payment method on file");
    const auth = await psp.authorise({
      orderId: `sub_${invoice.id}`,
      amount: period.price,
      rail: method.type as PspRail,
      methodRef: method.providerRef,
      customerRef: subscription.userId,
      idempotencyKey: `sub_${invoice.id}_${attempt}`,
    });
    if (auth.requiresAction) throw new Error("Renewal requires authentication");
    await psp.capture(auth.providerRef, period.price, auth.authorisedAmount, `sub_capture_${invoice.id}_${attempt}`);
    invoice = await prisma.subscriptionInvoice.update({
      where: { id: invoice.id },
      data: { status: "PAID", providerRef: auth.providerRef, paidAt: new Date() },
    });
  } catch {
    invoice = await prisma.subscriptionInvoice.update({ where: { id: invoice.id }, data: { status: "FAILED" } });
  }
  return { invoice, action };
}

/** The billing run: convert trials, charge periods, retry failures, end what lapsed. */
export async function runSubscriptionBilling(now = new Date()) {
  const live = await prisma.subscription.findMany({
    where: { status: { in: ["TRIALING", "ACTIVE", "CANCELLING"] } },
  });

  const report = { converted: 0, charged: 0, failed: 0, ended: 0, endedUnpaid: 0, errors: 0 };

  for (const subscription of live) {
    // One subscriber's broken record must not stop everyone else's billing.
    try {
      if (subscription.cancelEffectiveAt && subscription.cancelEffectiveAt <= now) {
        await prisma.subscription.update({ where: { id: subscription.id }, data: { status: "ENDED" } });
        report.ended += 1;
        continue;
      }

      const plan = planFor(subscription);
      if (!plan) continue;
      const period = sub.currentPeriod(plan, subscription.startedAt, now);
      if (period.inTrial) continue;

      if (subscription.status === "TRIALING") {
        await prisma.subscription.update({ where: { id: subscription.id }, data: { status: "ACTIVE" } });
        report.converted += 1;
      }

      const { invoice, action } = await chargePeriod(subscription.id, now);
      if (action.kind === "END") {
        await prisma.subscription.update({
          where: { id: subscription.id },
          data: { status: "ENDED", cancelEffectiveAt: now, cancelReason: "PAYMENT_FAILED" },
        });
        report.endedUnpaid += 1;
        continue;
      }
      if (action.kind === "CHARGE" && invoice?.status === "PAID") report.charged += 1;
      if (action.kind === "CHARGE" && invoice?.status === "FAILED") report.failed += 1;
    } catch {
      report.errors += 1;
    }
  }

  return report;
}
