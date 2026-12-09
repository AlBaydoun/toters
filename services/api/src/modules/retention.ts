import { prisma } from "../lib/prisma.js";
import { purgeExpiredChat } from "./chat.js";

/**
 * Storage limitation (GDPR Art. 5(1)(e)). Run daily.
 *
 * Retention periods are policy decisions with legal consequences, so they live
 * in one table rather than being scattered across queries.
 */
export const RETENTION = {
  /** Courier GPS traces. Long enough to investigate a delivery dispute. */
  courierLocationDays: 30,
  /** Consumed or expired OTP challenges. */
  otpChallengeMinutes: 15,
  /** Revoked or expired refresh tokens. */
  refreshTokenDays: 60,
  /** Audit log. */
  auditLogDays: 365,
  /** Chat threads and their images — long enough to resolve a dispute. */
  chatDays: 90,
  /** Free-text delivery notes on orders: same horizon as chat, for the same reason. */
  dropoffNoteDays: 90,
  /**
   * Rejected shop and courier applications. Kept six months so a rejected
   * applicant's AGG claim (two-month deadline, plus proceedings) can be
   * answered, then deleted (§26 BDSG).
   */
  rejectedApplicationDays: 180,
  /** Used or expired account-setup links. */
  setupTokenDays: 7,
  /** One-time call codes. They never held a phone number; a day covers any delivery. */
  callCodeDays: 1,
  /** Orders: §147 AO. Not swept here — this is a floor, not a ceiling. */
  orderYears: 10,
} as const;

export async function runRetentionSweep(now = new Date()) {
  const cutoff = (days: number) => new Date(now.getTime() - days * 86_400_000);

  const [locations, otps, tokens, audit] = await Promise.all([
    prisma.courierLocation.deleteMany({
      where: { recordedAt: { lt: cutoff(RETENTION.courierLocationDays) } },
    }),
    prisma.otpChallenge.deleteMany({
      where: { expiresAt: { lt: new Date(now.getTime() - RETENTION.otpChallengeMinutes * 60_000) } },
    }),
    prisma.refreshToken.deleteMany({
      where: {
        OR: [
          { revokedAt: { lt: cutoff(RETENTION.refreshTokenDays) } },
          { expiresAt: { lt: cutoff(RETENTION.refreshTokenDays) } },
        ],
      },
    }),
    prisma.auditLog.deleteMany({ where: { createdAt: { lt: cutoff(RETENTION.auditLogDays) } } }),
  ]);

  const chat = await purgeExpiredChat(now);

  const [notes, merchantApps, courierApps, setupTokens, callCodes] = await Promise.all([
    prisma.order.updateMany({
      where: { dropoffNote: { not: null }, createdAt: { lt: cutoff(RETENTION.dropoffNoteDays) } },
      data: { dropoffNote: null },
    }),
    prisma.merchantApplication.deleteMany({
      where: { status: "REJECTED", reviewedAt: { lt: cutoff(RETENTION.rejectedApplicationDays) } },
    }),
    prisma.courierApplication.deleteMany({
      where: { status: "REJECTED", reviewedAt: { lt: cutoff(RETENTION.rejectedApplicationDays) } },
    }),
    prisma.accountSetupToken.deleteMany({
      where: {
        OR: [
          { usedAt: { lt: cutoff(RETENTION.setupTokenDays) } },
          { expiresAt: { lt: cutoff(RETENTION.setupTokenDays) } },
        ],
      },
    }),
    prisma.callCode.deleteMany({ where: { createdAt: { lt: cutoff(RETENTION.callCodeDays) } } }),
  ]);

  return {
    chatConversations: chat.conversationsDeleted,
    chatMedia: chat.mediaDeleted,
    courierLocations: locations.count,
    otpChallenges: otps.count,
    refreshTokens: tokens.count,
    auditLogs: audit.count,
    dropoffNotes: notes.count,
    rejectedApplications: merchantApps.count + courierApps.count,
    setupTokens: setupTokens.count,
    callCodes: callCodes.count,
  };
}
