import { prisma } from "./prisma.js";
import { env } from "./env.js";
import { breaker } from "./resilience.js";

/**
 * Push notifications through Expo's push service, which relays to APNs and
 * FCM so the apps need no direct Apple or Google credentials in this service.
 *
 * Two rules for what a push may say:
 *  - Transactional only: order progress, support answers, job offers. Promotional
 *    pushes would need separate consent under §7 UWG and are not sent.
 *  - Nothing private on the lock screen: no items, addresses or amounts beyond
 *    what the customer would be comfortable with someone else reading. The tap
 *    opens the app, which shows the details after unlocking.
 *
 * Best-effort by design: a push failure is logged and never fails the event
 * that triggered it — the order still happened, and the app shows the state on
 * next open. Not retried, which is also what keeps a retry from buzzing twice.
 *
 * The Expo client follows Expo's documented API but has not been run against
 * the live service from here; without PUSH_PROVIDER=expo, pushes stay in memory.
 */

export interface PushMessage {
  title: string;
  body: string;
  /** Where a tap should take the user, read by the app. */
  data?: Record<string, string>;
}

export interface Delivered {
  token: string;
  ok: boolean;
  /** Expo's error code, e.g. DeviceNotRegistered. */
  error?: string;
}

interface PushSender {
  send(tokens: string[], message: PushMessage): Promise<Delivered[]>;
}

export class MemoryPushSender implements PushSender {
  readonly sent: { token: string; message: PushMessage }[] = [];
  /** Tokens to report as gone, for tests of token retirement. */
  readonly gone = new Set<string>();
  async send(tokens: string[], message: PushMessage) {
    return tokens.map((token) => {
      if (this.gone.has(token)) return { token, ok: false, error: "DeviceNotRegistered" };
      this.sent.push({ token, message });
      return { token, ok: true };
    });
  }
}

class ExpoPushSender implements PushSender {
  private readonly breaker = breaker("expo-push", { failureThreshold: 5, resetAfterMs: 30_000, timeoutMs: 10_000 });

  async send(tokens: string[], message: PushMessage): Promise<Delivered[]> {
    const results: Delivered[] = [];
    // Expo accepts up to 100 messages per request.
    for (let i = 0; i < tokens.length; i += 100) {
      const chunk = tokens.slice(i, i + 100);
      const tickets = await this.breaker.run(async () => {
        const response = await fetch("https://exp.host/--/api/v2/push/send", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            ...(env.EXPO_ACCESS_TOKEN ? { Authorization: `Bearer ${env.EXPO_ACCESS_TOKEN}` } : {}),
          },
          body: JSON.stringify(chunk.map((to) => ({ to, title: message.title, body: message.body, data: message.data, sound: "default" }))),
        });
        if (!response.ok) throw new Error(`Expo push failed: ${response.status}`);
        return ((await response.json()) as { data: { status: string; details?: { error?: string } }[] }).data;
      });
      chunk.forEach((token, k) => {
        const ticket = tickets[k];
        results.push({ token, ok: ticket?.status === "ok", error: ticket?.details?.error });
      });
    }
    return results;
  }
}

let sender: PushSender | null = null;
export function pushSender(): PushSender {
  const provider = env.PUSH_PROVIDER ?? (env.NODE_ENV === "production" ? "expo" : "memory");
  if (!sender) sender = provider === "expo" ? new ExpoPushSender() : new MemoryPushSender();
  return sender;
}

export function isExpoToken(token: string) {
  return /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,}\]$/.test(token);
}

/** Send to every active device of a customer or courier. Never throws. */
export async function notify(subjectType: "CUSTOMER" | "COURIER", subjectId: string, message: PushMessage) {
  try {
    const devices = await prisma.pushToken.findMany({
      where: { subjectType, subjectId, disabledAt: null },
      select: { token: true },
    });
    if (devices.length === 0) return { sent: 0 };
    const results = await pushSender().send(devices.map((d) => d.token), message);
    // An uninstalled app or a reset phone: stop sending to that token.
    const gone = results.filter((r) => r.error === "DeviceNotRegistered").map((r) => r.token);
    if (gone.length > 0) {
      await prisma.pushToken.updateMany({ where: { token: { in: gone } }, data: { disabledAt: new Date() } });
    }
    return { sent: results.filter((r) => r.ok).length };
  } catch {
    return { sent: 0 };
  }
}
