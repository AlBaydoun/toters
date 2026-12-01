/**
 * Delivery instructions for one order: "leave at the door", "don't ring — the
 * baby is asleep", "call when you're outside".
 *
 * Most of this is convenience, but two of the combinations are not allowed:
 *
 *  - An age-restricted order cannot be left at the door. JuSchG requires the
 *    goods to be handed to a person whose age was checked; a bag on a doormat
 *    is exactly the handover the law is written against.
 *  - A cash order cannot be left at the door either, because nobody is there
 *    to pay.
 */

export const DROPOFF_OPTIONS = ["LEAVE_AT_DOOR", "HAND_TO_ME", "RING_BELL", "DONT_RING", "CALL_ON_ARRIVAL"] as const;
export type DropoffOption = (typeof DROPOFF_OPTIONS)[number];

export const MAX_DROPOFF_NOTE = 300;

export const DROPOFF_LABELS: Record<DropoffOption, string> = {
  LEAVE_AT_DOOR: "Vor der Tür abstellen",
  HAND_TO_ME: "Persönlich übergeben",
  RING_BELL: "Klingeln",
  DONT_RING: "Nicht klingeln",
  CALL_ON_ARRIVAL: "Bei Ankunft anrufen",
};

export type DropoffProblem =
  | "CONFLICTING_OPTIONS"
  | "AGE_RESTRICTED_NEEDS_HANDOVER"
  | "CASH_NEEDS_HANDOVER"
  | "NOTE_TOO_LONG";

export function validateDropoff(input: {
  options: DropoffOption[];
  note: string | null;
  requiredAge: number | null;
  cashPayment: boolean;
}): { ok: true; options: DropoffOption[] } | { ok: false; problem: DropoffProblem } {
  const set = new Set(input.options);
  if ((set.has("LEAVE_AT_DOOR") && set.has("HAND_TO_ME")) || (set.has("RING_BELL") && set.has("DONT_RING"))) {
    return { ok: false, problem: "CONFLICTING_OPTIONS" };
  }
  if (set.has("LEAVE_AT_DOOR") && input.requiredAge != null) return { ok: false, problem: "AGE_RESTRICTED_NEEDS_HANDOVER" };
  if (set.has("LEAVE_AT_DOOR") && input.cashPayment) return { ok: false, problem: "CASH_NEEDS_HANDOVER" };
  if ((input.note ?? "").length > MAX_DROPOFF_NOTE) return { ok: false, problem: "NOTE_TOO_LONG" };
  // Stable order, so the courier always reads them the same way.
  return { ok: true, options: DROPOFF_OPTIONS.filter((o) => set.has(o)) };
}

export function dropoffProblemMessage(problem: DropoffProblem): string {
  switch (problem) {
    case "AGE_RESTRICTED_NEEDS_HANDOVER":
      return "Altersbeschränkte Artikel müssen persönlich übergeben werden — der Kurier prüft den Ausweis.";
    case "CASH_NEEDS_HANDOVER":
      return "Bei Barzahlung muss die Bestellung persönlich übergeben werden.";
    case "CONFLICTING_OPTIONS":
      return "Diese Lieferhinweise widersprechen sich.";
    case "NOTE_TOO_LONG":
      return `Der Hinweis darf höchstens ${MAX_DROPOFF_NOTE} Zeichen haben.`;
  }
}
