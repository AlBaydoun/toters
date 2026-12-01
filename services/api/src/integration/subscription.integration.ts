import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { subscription as sub } from "@liefero/shared";
import { prisma } from "../lib/prisma.js";
import { buildServer } from "../server.js";
import { liveSubscription } from "../lib/subscription-state.js";
import { runSubscriptionBilling } from "../modules/subscriptions.js";
import { FAKE_DECLINED_METHOD } from "../lib/psp.js";

/**
 * Subscription billing against a real database.
 *
 * Pins two bugs: a failed renewal used to leave the subscription ACTIVE with
 * its benefits running forever and the invoice never retried; and cancelling a
 * trial then resubscribing handed out another free month every time.
 */

const enabled = Boolean(process.env.DATABASE_URL);
const suffix = `subs-${Date.now().toString(36)}`;
type App = Awaited<ReturnType<typeof buildServer>>;
let app: App;

before(async () => {
  if (enabled) app = await buildServer();
});
after(async () => {
  if (!enabled) return;
  await app.close();
  await prisma.$disconnect();
});

let seq = 0;
async function user(withCard: boolean) {
  const u = await prisma.user.create({ data: { email: `u${++seq}-${suffix}@example.invalid` } });
  if (withCard) {
    await prisma.paymentMethod.create({
      data: { userId: u.id, type: "CARD", providerRef: `pm_${suffix}`, isDefault: true },
    });
  }
  return u.id;
}

test("a failed renewal is retried on days 1, 3 and 6, keeps benefits for a week, then ends", { skip: !enabled }, async () => {
  const userId = await user(false);
  const start = new Date("2026-06-01T10:00:00Z");
  const day = (n: number) => sub.addDays(start, n);
  // No trial and no payment method on file, so every charge fails.
  const s = await prisma.subscription.create({
    data: { userId, planCode: "PLUS_MONTHLY", status: "ACTIVE", startedAt: start, trialDays: 0 },
  });

  const attemptsAt = async (n: number) => {
    await runSubscriptionBilling(day(n));
    const invoice = await prisma.subscriptionInvoice.findFirstOrThrow({ where: { subscriptionId: s.id } });
    return invoice.attempts;
  };

  assert.equal(await attemptsAt(0.01), 1);
  assert.equal(await attemptsAt(0.5), 1, "no retry before day 1");
  assert.equal(await attemptsAt(1), 2);
  assert.equal(await attemptsAt(1.2), 2);
  assert.equal(await attemptsAt(3), 3);
  assert.equal(await attemptsAt(6), 4);

  assert.ok(await liveSubscription(userId, day(6.5)), "benefits hold through the grace week");
  assert.equal(await liveSubscription(userId, day(7)), null, "and stop when it ends");

  await runSubscriptionBilling(day(7));
  const ended = await prisma.subscription.findUniqueOrThrow({ where: { id: s.id } });
  assert.equal(ended.status, "ENDED");
  assert.equal(ended.cancelReason, "PAYMENT_FAILED");
  assert.equal(
    await prisma.subscriptionInvoice.count({ where: { subscriptionId: s.id } }),
    1,
    "retries reuse the period's invoice rather than opening new ones",
  );
});

test("the free trial is given once; a returning subscriber is charged at once", { skip: !enabled }, async () => {
  const userId = await user(true);
  const token = app.jwt.sign({ sub: userId, actor: "CUSTOMER" });
  const subscribe = () =>
    app.inject({
      method: "POST", url: "/v1/me/subscription",
      headers: { authorization: `Bearer ${token}` },
      payload: { planCode: "PLUS_MONTHLY", consentToImmediateStart: true },
    });

  const first = await subscribe();
  assert.equal(first.statusCode, 201, first.body);
  assert.equal(first.json().trialDays, sub.PLANS.PLUS_MONTHLY!.trialDays);

  // The trial lapsed or was cancelled.
  await prisma.subscription.updateMany({ where: { userId }, data: { status: "ENDED", cancelEffectiveAt: new Date() } });

  const second = await subscribe();
  assert.equal(second.statusCode, 201, second.body);
  assert.equal(second.json().trialDays, 0);
  assert.equal(second.json().status, "ACTIVE");

  const invoice = await prisma.subscriptionInvoice.findFirstOrThrow({
    where: { subscription: { id: second.json().id } },
  });
  assert.equal(invoice.status, "PAID");
  assert.equal(invoice.amount, sub.PLANS.PLUS_MONTHLY!.price);
});

test("a first charge that fails means the subscription never starts", { skip: !enabled }, async () => {
  const userId = await user(false);
  // A returning subscriber, so there is no trial and the charge happens now…
  await prisma.subscription.create({
    data: { userId, planCode: "PLUS_MONTHLY", status: "ENDED", startedAt: new Date("2026-01-01") },
  });
  // …on a card the PSP declines.
  await prisma.paymentMethod.create({
    data: { userId, type: "CARD", providerRef: FAKE_DECLINED_METHOD, isDefault: true },
  });

  const token = app.jwt.sign({ sub: userId, actor: "CUSTOMER" });
  const response = await app.inject({
    method: "POST", url: "/v1/me/subscription",
    headers: { authorization: `Bearer ${token}` },
    payload: { planCode: "PLUS_MONTHLY", consentToImmediateStart: true },
  });
  assert.equal(response.statusCode, 402, response.body);
  assert.equal(await liveSubscription(userId), null, "no benefits from a subscription that was never paid");

  const latest = await prisma.subscription.findFirstOrThrow({ where: { userId }, orderBy: { createdAt: "desc" } });
  assert.equal(latest.status, "ENDED");
  assert.equal(latest.cancelReason, "INITIAL_PAYMENT_FAILED");
});
