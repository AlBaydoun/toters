import { prisma } from "./prisma.js";
import type { AccountFacts, VelocityFacts, TransactionFacts } from "@liefero/shared";

/**
 * Gathering the facts the risk engine scores.
 *
 * Kept separate from the scoring itself so the rules stay pure and testable.
 * This file is the only part of risk that touches the database, and it is
 * deliberately all reads.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export async function accountFacts(userId: string): Promise<AccountFacts> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });

  const [
    completedOrders,
    refundedOrders,
    deviceLinks,
    grantedCredit,
    lifetimeSpend,
    defaultAddress,
  ] = await Promise.all([
    prisma.order.count({
      where: { userId, status: { in: ["DELIVERED", "SETTLED"] } },
    }),
    // An order counts as refunded if credit came back against it for any reason
    // other than the customer's own spend.
    prisma.creditEntry.count({
      where: {
        userId,
        amount: { gt: 0 },
        reason: { in: ["REFUND_GROCERY_ISSUE", "REFUND_CANCELLATION", "GOODWILL"] },
      },
    }),
    prisma.deviceAccount.findMany({
      where: { userId },
      select: { deviceId: true },
    }),
    prisma.creditEntry.aggregate({
      where: {
        userId,
        amount: { gt: 0 },
        reason: { in: ["CASHBACK", "TOPUP_BONUS", "GOODWILL", "PROMOTION", "REFERRAL"] },
      },
      _sum: { amount: true },
    }),
    // Money actually paid to us: captured payments plus completed top-ups.
    Promise.all([
      prisma.payment.aggregate({
        where: { order: { userId }, status: { in: ["CAPTURED", "PARTIALLY_REFUNDED"] } },
        _sum: { capturedAmount: true },
      }),
      prisma.topUp.aggregate({
        where: { userId, status: "COMPLETED" },
        _sum: { amount: true },
      }),
    ]),
    prisma.address.findFirst({ where: { userId, isDefault: true } }),
  ]);

  // Count accounts reachable through any device this user has used.
  const deviceIds = deviceLinks.map((d) => d.deviceId);
  const linkedByDevice = deviceIds.length
    ? await prisma.deviceAccount.findMany({
        where: { deviceId: { in: deviceIds } },
        select: { userId: true },
        distinct: ["userId"],
      })
    : [];

  // Same for payment instruments, via the PSP fingerprint rather than any
  // card data we would never hold.
  const fingerprints = await prisma.paymentMethod.findMany({
    where: { userId, fingerprint: { not: null } },
    select: { fingerprint: true },
  });
  const linkedByMethod = fingerprints.length
    ? await prisma.paymentMethod.findMany({
        where: { fingerprint: { in: fingerprints.map((f) => f.fingerprint!) } },
        select: { userId: true },
        distinct: ["userId"],
      })
    : [];

  const accountsAtAddress = defaultAddress
    ? await prisma.address.findMany({
        where: {
          postalCode: defaultAddress.postalCode,
          street: defaultAddress.street,
          houseNumber: defaultAddress.houseNumber,
        },
        select: { userId: true },
        distinct: ["userId"],
      })
    : [];

  const [payments, topUps] = lifetimeSpend;

  return {
    accountAgeHours: (Date.now() - user.createdAt.getTime()) / HOUR,
    completedOrders,
    refundedOrders,
    linkedAccountsByDevice: Math.max(1, linkedByDevice.length),
    linkedAccountsByPaymentMethod: Math.max(1, linkedByMethod.length),
    accountsAtAddress: Math.max(1, accountsAtAddress.length),
    emailVerified: user.emailVerifiedAt != null,
    phoneVerified: user.phoneVerifiedAt != null,
    grantedCreditCents: grantedCredit._sum.amount ?? 0,
    lifetimeSpendCents:
      (payments._sum.capturedAmount ?? 0) + (topUps._sum.amount ?? 0),
  };
}

export async function velocityFacts(userId: string): Promise<VelocityFacts> {
  const now = Date.now();
  const hourAgo = new Date(now - HOUR);
  const dayAgo = new Date(now - DAY);
  const monthAgo = new Date(now - 30 * DAY);

  const [
    ordersLastHour,
    ordersLast24h,
    topUps,
    topUpSum,
    failedPayments,
    methodsTried,
    refundRequests,
  ] = await Promise.all([
    prisma.order.count({ where: { userId, createdAt: { gte: hourAgo } } }),
    prisma.order.count({ where: { userId, createdAt: { gte: dayAgo } } }),
    prisma.topUp.count({ where: { userId, createdAt: { gte: dayAgo } } }),
    prisma.topUp.aggregate({
      where: { userId, createdAt: { gte: dayAgo }, status: "COMPLETED" },
      _sum: { amount: true },
    }),
    prisma.payment.count({
      where: { order: { userId }, status: "FAILED", createdAt: { gte: dayAgo } },
    }),
    prisma.payment.findMany({
      where: { order: { userId }, createdAt: { gte: dayAgo }, methodId: { not: null } },
      select: { methodId: true },
      distinct: ["methodId"],
    }),
    prisma.creditEntry.count({
      where: {
        userId,
        createdAt: { gte: monthAgo },
        reason: { in: ["REFUND_GROCERY_ISSUE", "REFUND_CANCELLATION", "GOODWILL"] },
      },
    }),
  ]);

  return {
    ordersLastHour,
    ordersLast24h,
    topUpsLast24h: topUps,
    topUpCentsLast24h: topUpSum._sum.amount ?? 0,
    failedPaymentsLast24h: failedPayments,
    distinctMethodsLast24h: methodsTried.length,
    refundRequestsLast30d: refundRequests,
  };
}

export async function transactionFacts(
  userId: string,
  input: {
    amountCents: number;
    methodId?: string | null;
    fullyCreditFunded?: boolean;
    promoCode?: string | null;
    firstOrderPromo?: boolean;
  },
): Promise<TransactionFacts> {
  const method = input.methodId
    ? await prisma.paymentMethod.findFirst({ where: { id: input.methodId, userId } })
    : await prisma.paymentMethod.findFirst({ where: { userId, isDefault: true } });

  return {
    amountCents: input.amountCents,
    methodAgeHours: method ? (Date.now() - method.createdAt.getTime()) / HOUR : null,
    methodType: method?.type ?? "UNKNOWN",
    fullyCreditFunded: input.fullyCreditFunded ?? false,
    promoCode: input.promoCode ?? null,
    firstOrderPromo: input.firstOrderPromo ?? false,
  };
}
