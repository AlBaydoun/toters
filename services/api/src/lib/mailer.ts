import { prisma } from "./prisma.js";
import { env } from "./env.js";
import { breaker } from "./resilience.js";

/**
 * Transactional email.
 *
 * Brevo is the production provider because it processes in the EU (France),
 * which keeps customer addresses out of third-country transfers. Without an API
 * key — development and tests — mail is kept in memory, where tests read it.
 * The Brevo client is written against its documented API but has not been run
 * against a live account.
 */
export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  send(email: OutgoingEmail): Promise<{ providerRef: string | null }>;
}

export class MemoryMailer implements Mailer {
  readonly sent: OutgoingEmail[] = [];
  async send(email: OutgoingEmail) {
    this.sent.push(email);
    if (this.sent.length > 500) this.sent.shift();
    return { providerRef: `mem_${this.sent.length}` };
  }
}

class BrevoMailer implements Mailer {
  private readonly breaker = breaker("brevo", { failureThreshold: 5, resetAfterMs: 30_000, timeoutMs: 10_000 });

  constructor(private apiKey: string) {}

  async send(email: OutgoingEmail) {
    return this.breaker.run(async () => {
      const response = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: { "api-key": this.apiKey, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          sender: { email: env.MAIL_FROM_ADDRESS, name: env.MAIL_FROM_NAME },
          to: [{ email: email.to }],
          subject: email.subject,
          textContent: email.text,
          htmlContent: email.html,
        }),
      });
      const payload = (await response.json().catch(() => ({}))) as { messageId?: string; message?: string };
      if (!response.ok) throw new Error(`Brevo send failed: ${payload.message ?? response.status}`);
      return { providerRef: payload.messageId ?? null };
    });
  }
}

let instance: Mailer | null = null;
export function mailer(): Mailer {
  if (!instance) instance = env.BREVO_API_KEY ? new BrevoMailer(env.BREVO_API_KEY) : new MemoryMailer();
  return instance;
}

/**
 * Send an email at most once per `dedupeKey`.
 *
 * Events are delivered at least once, so the same "order delivered" can arrive
 * twice; the customer must still get one receipt. The row is claimed before
 * sending. A failed send is recorded and rethrown, so the outbox retries it,
 * and the retry is allowed through because the row says FAILED.
 *
 * Customers who signed up by phone have no address: recorded as SKIPPED, and
 * the same document stays available in the app.
 */
export async function sendOnce(input: {
  userId: string | null;
  kind: string;
  dedupeKey: string;
  to: string | null;
  email: Omit<OutgoingEmail, "to">;
}): Promise<"SENT" | "SKIPPED" | "DUPLICATE"> {
  // Claiming the key is an INSERT ... ON CONFLICT DO NOTHING: as atomic as
  // catching the unique violation, without logging an error for every repeat
  // (a daily reminder sweep repeats itself by design).
  if (!input.to) {
    await prisma.outboundEmail.createMany({
      data: [{
        userId: input.userId, kind: input.kind, dedupeKey: input.dedupeKey,
        to: "", subject: input.email.subject, status: "SKIPPED",
      }],
      skipDuplicates: true,
    });
    return "SKIPPED";
  }

  const claimed = await prisma.outboundEmail.createMany({
    data: [{
      userId: input.userId, kind: input.kind, dedupeKey: input.dedupeKey,
      to: input.to, subject: input.email.subject, status: "SENDING",
    }],
    skipDuplicates: true,
  });
  if (claimed.count === 0) {
    // Already sent, or being sent. Only a recorded failure may be retried.
    const retry = await prisma.outboundEmail.updateMany({
      where: { dedupeKey: input.dedupeKey, status: "FAILED" },
      data: { status: "SENDING", error: null },
    });
    if (retry.count !== 1) return "DUPLICATE";
  }

  try {
    const { providerRef } = await mailer().send({ ...input.email, to: input.to });
    await prisma.outboundEmail.update({
      where: { dedupeKey: input.dedupeKey },
      data: { status: "SENT", providerRef, sentAt: new Date() },
    });
    return "SENT";
  } catch (error) {
    await prisma.outboundEmail.update({
      where: { dedupeKey: input.dedupeKey },
      data: { status: "FAILED", error: error instanceof Error ? error.message.slice(0, 500) : "send failed" },
    });
    throw error;
  }
}

/** Escape text for the HTML part. Every value in a template goes through this. */
export function esc(value: string | number | null | undefined): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
