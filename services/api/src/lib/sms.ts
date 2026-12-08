import { env } from "./env.js";
import { breaker } from "./resilience.js";

/**
 * SMS for sign-in codes. seven.io is the production provider: German, with
 * processing in the EU. Without a key — development and tests — messages are
 * kept in memory. The client follows seven.io's documented API and has not been
 * run against a live account.
 */
export interface SmsSender {
  send(to: string, text: string): Promise<void>;
}

export class MemorySms implements SmsSender {
  readonly sent: { to: string; text: string }[] = [];
  async send(to: string, text: string) {
    this.sent.push({ to, text });
    if (this.sent.length > 500) this.sent.shift();
  }
}

class SevenSms implements SmsSender {
  private readonly breaker = breaker("sms", { failureThreshold: 5, resetAfterMs: 30_000, timeoutMs: 10_000 });
  constructor(private apiKey: string) {}
  async send(to: string, text: string) {
    await this.breaker.run(async () => {
      const response = await fetch("https://gateway.seven.io/api/sms", {
        method: "POST",
        headers: { "X-Api-Key": this.apiKey, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ to, text, from: env.SMS_SENDER }),
      });
      if (!response.ok) throw new Error(`SMS send failed: ${response.status}`);
    });
  }
}

let instance: SmsSender | null = null;
export function sms(): SmsSender {
  if (!instance) instance = env.SEVEN_API_KEY ? new SevenSms(env.SEVEN_API_KEY) : new MemorySms();
  return instance;
}
