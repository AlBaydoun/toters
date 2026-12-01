import type { Money } from "./money.js";

/**
 * Recurring orders — "my groceries every Tuesday at 18:00".
 *
 * The bug every naive implementation ships: adding 7 × 24 hours to the last
 * occurrence. Twice a year the clocks change, and from then on "18:00 every
 * Tuesday" arrives at 19:00 or 17:00. The schedule here is computed in Berlin
 * local time, then converted to an instant, so it survives daylight saving.
 *
 * Each occurrence is its own purchase, so prices may have moved since the
 * customer set it up. The customer sets a ceiling; above it, nothing is charged
 * without their confirmation. That mirrors the over-capture rule elsewhere: we
 * never take more than someone agreed to.
 */

export const TIME_ZONE = "Europe/Berlin";

/** Berlin's UTC offset at an instant, in milliseconds. */
export function berlinOffsetMs(instant: number): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(instant / 1000) * 1000;
}

export interface LocalDateTime {
  year: number;
  /** 1–12 */
  month: number;
  day: number;
  hour: number;
  minute: number;
}

export function toLocal(instant: number): LocalDateTime {
  const shifted = new Date(instant + berlinOffsetMs(instant));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
  };
}

/**
 * Convert a Berlin wall-clock time to an instant.
 *
 * Two edge cases, both real:
 *  - Spring forward: 02:30 on the last Sunday of March does not exist. We move to
 *    the first valid minute after it rather than producing a time that never
 *    happens.
 *  - Fall back: 02:30 on the last Sunday of October happens twice. We take the
 *    first, so an occurrence is never scheduled an hour after the customer meant.
 */
export function fromLocal(local: LocalDateTime): number {
  const naive = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
  // Try both offsets Berlin can have; keep the earliest candidate that formats
  // back to the requested wall-clock time.
  const candidates = [naive - 2 * 3_600_000, naive - 1 * 3_600_000];
  for (const candidate of candidates) {
    const back = toLocal(candidate);
    if (back.hour === local.hour && back.minute === local.minute && back.day === local.day) {
      return candidate;
    }
  }
  // Inside the spring-forward gap: no candidate matches. Step forward an hour.
  return fromLocal({ ...local, hour: local.hour + 1 });
}

export type Frequency = "WEEKLY" | "BIWEEKLY";

export interface RecurrenceRule {
  frequency: Frequency;
  /** 0 = Monday … 6 = Sunday, the German convention. */
  weekday: number;
  /** Wall-clock time in Berlin, "HH:MM". */
  localTime: string;
  /** First occurrence; fixes the parity of a biweekly schedule. */
  anchor: number;
}

function weekdayOf(local: LocalDateTime): number {
  // A calendar date's weekday does not depend on the time zone.
  const jsDay = new Date(Date.UTC(local.year, local.month - 1, local.day)).getUTCDay();
  return (jsDay + 6) % 7;
}

function dayNumber(local: LocalDateTime): number {
  return Math.floor(Date.UTC(local.year, local.month - 1, local.day) / 86_400_000);
}

/** The next `count` occurrences strictly after `after`. */
export function nextOccurrences(rule: RecurrenceRule, after: number, count: number): number[] {
  const [hh, mm] = rule.localTime.split(":").map(Number);
  if (hh == null || mm == null || Number.isNaN(hh) || Number.isNaN(mm)) {
    throw new Error(`Invalid local time: ${rule.localTime}`);
  }

  const anchorDay = dayNumber(toLocal(rule.anchor));
  const start = toLocal(after);
  const out: number[] = [];

  // Walk calendar days in local time. Never more than ~2 weeks per occurrence.
  let cursor = Date.UTC(start.year, start.month - 1, start.day);
  for (let guard = 0; out.length < count && guard < count * 15 + 15; guard++) {
    const d = new Date(cursor);
    const local: LocalDateTime = {
      year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
      hour: hh, minute: mm,
    };
    cursor += 86_400_000;

    if (weekdayOf(local) !== rule.weekday) continue;
    if (rule.frequency === "BIWEEKLY") {
      const weeks = Math.round((dayNumber(local) - anchorDay) / 7);
      if (weeks % 2 !== 0) continue;
    }

    const instant = fromLocal(local);
    if (instant > after && instant >= rule.anchor) out.push(instant);
  }
  return out;
}

export type RunDecision = "AUTO_PLACE" | "NEEDS_CONFIRMATION" | "SKIP" | "PAUSE";

export interface RunInput {
  basketTotal: Money;
  /** The most the customer agreed to be charged without confirming. */
  priceCeiling: Money;
  skipped: boolean;
  consecutiveFailures: number;
}

/** What to do when an occurrence comes due. */
export function decideRun(input: RunInput): { decision: RunDecision; reason: string } {
  if (input.skipped) return { decision: "SKIP", reason: "CUSTOMER_SKIPPED" };
  // Two failed payments in a row is a lapsed card, not bad luck. Retrying weekly
  // would just stack declines, which is also a risk-engine signal.
  if (input.consecutiveFailures >= 2) return { decision: "PAUSE", reason: "REPEATED_PAYMENT_FAILURE" };
  if (input.basketTotal > input.priceCeiling) {
    return { decision: "NEEDS_CONFIRMATION", reason: "ABOVE_PRICE_CEILING" };
  }
  return { decision: "AUTO_PLACE", reason: "WITHIN_CEILING" };
}

/**
 * When to tell the customer an occurrence is coming.
 *
 * SEPA debits need pre-notification by law; cards do not, but nobody likes a
 * charge they forgot they had scheduled. One day ahead also leaves time to skip.
 */
export function reminderAt(occurrence: number, hoursBefore = 24): number {
  return occurrence - hoursBefore * 3_600_000;
}
