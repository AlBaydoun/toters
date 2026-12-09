import { createVerify, randomInt, timingSafeEqual } from "node:crypto";

/**
 * Masked calls between a customer and their courier, through a platform number
 * at sipgate (Düsseldorf), so call data stays with a German provider.
 *
 * Neither side ever learns the other's number. The app asks the API for a
 * one-time code, the phone dials the platform number and sends the code as
 * key presses, and sipgate asks our webhook what to do with the call: first
 * collect the code (Gather), then connect it (Dial) with the platform's number
 * shown on both ends.
 *
 * The XML and the event fields follow sipgate's Push API as its own SDK
 * (sipgate-io/sipgateio-node, lib/webhook) builds and parses them: events are
 * form-encoded with an `event` field (newCall, dtmf, answer, hangup), numbers
 * arrive as digits without a plus, and the digits collected by a Gather come
 * back as `dtmf` to the URL given in its onData attribute.
 */

export const CODE_DIGITS = 6;
export const CODE_TTL_MS = 10 * 60_000;
/** A courier and a customer need to talk a couple of times, not fifty. */
export const MAX_CODES_PER_ORDER_SIDE = 6;
const GATHER_TIMEOUT_MS = 10_000;

export function newCallCode() {
  return String(randomInt(0, 10 ** CODE_DIGITS)).padStart(CODE_DIGITS, "0");
}

/** The phone opens the dialler with the number, waits, then sends the code. */
export function dialString(bridgeNumber: string, code: string) {
  return `tel:${bridgeNumber.replace(/[^\d+]/g, "")},,${code}#`;
}

export interface WebhookEvent {
  event: string;
  callId?: string;
  from?: string;
  to?: string;
  direction?: string;
  dtmf?: string;
}

export function parseEvent(raw: string): WebhookEvent {
  const fields = Object.fromEntries(new URLSearchParams(raw));
  return {
    event: fields.event ?? "",
    callId: fields.callId,
    from: fields.from,
    to: fields.to,
    direction: fields.direction,
    dtmf: fields.dtmf,
  };
}

const escapeXml = (value: string) =>
  value.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]!);

const xml = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<Response>${body}</Response>`;

/** Ask for the code. An optional recorded prompt (8 kHz mono WAV, per sipgate) can play first. */
export function gatherXml(onData: string, promptUrl?: string) {
  const prompt = promptUrl ? `<Play><Url>${escapeXml(promptUrl)}</Url></Play>` : "";
  return xml(
    `<Gather onData="${escapeXml(onData)}" maxDigits="${CODE_DIGITS}" timeout="${GATHER_TIMEOUT_MS}">${prompt}</Gather>`,
  );
}

/** Connect to the other party, showing the platform's number rather than the caller's. */
export function dialXml(callerId: string, number: string) {
  return xml(`<Dial callerId="${escapeXml(callerId)}" anonymous="false"><Number>${escapeXml(number)}</Number></Dial>`);
}

export function hangupXml() {
  return xml("<Hangup/>");
}

export function emptyXml() {
  return xml("");
}

/** Constant-time comparison for the secret in the webhook URL. */
export function secretMatches(given: string, expected: string) {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * sipgate signs each webhook: `x-sipgate-signature` is a base64 RSA-SHA256
 * signature over the raw body, made with sipgate's key. The public key is
 * configured (SIPGATE_WEBHOOK_PUBLIC_KEY) rather than copied into the code, so
 * a key rotation is a configuration change.
 */
export function signatureValid(rawBody: string, signature: string | undefined, publicKeyPem: string) {
  if (!signature) return false;
  try {
    const verifier = createVerify("RSA-SHA256");
    verifier.update(rawBody);
    return verifier.verify(publicKeyPem, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}
