import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, createSign, generateKeyPairSync } from "node:crypto";
import {
  dialString, dialXml, gatherXml, newCallCode, parseEvent, secretMatches, signatureValid, CODE_DIGITS, SIPGATE_PUBLIC_KEY,
} from "./telephony.js";

test("codes are fixed-length digits, leading zeros kept", () => {
  for (let i = 0; i < 200; i++) assert.match(newCallCode(), new RegExp(`^\\d{${CODE_DIGITS}}$`));
});

test("the dial string waits for the line, then sends the code", () => {
  assert.equal(dialString("+49 341 1234-567", "004211"), "tel:+493411234567,,004211#");
});

test("webhook events parse as sipgate sends them: form-encoded, numbers without a plus", () => {
  const e = parseEvent("event=dtmf&callId=abc&dtmf=004211&from=4915791234567&to=493411234567&direction=in");
  assert.deepEqual(e, { event: "dtmf", callId: "abc", dtmf: "004211", from: "4915791234567", to: "493411234567", direction: "in" });
});

test("responses are the Push API's XML, with everything escaped", () => {
  assert.equal(
    dialXml("+493411234567", "+4915791234567"),
    '<?xml version="1.0" encoding="UTF-8"?>\n<Response><Dial callerId="+493411234567" anonymous="false"><Number>+4915791234567</Number></Dial></Response>',
  );
  const gather = gatherXml("https://api.example/v1/telephony/sipgate/s?a=1&b=2");
  assert.match(gather, /<Gather onData="https:\/\/api\.example\/v1\/telephony\/sipgate\/s\?a=1&amp;b=2" maxDigits="6" timeout="10000"><\/Gather>/);
  assert.match(gatherXml("https://x", "https://cdn/prompt.wav"), /<Play><Url>https:\/\/cdn\/prompt\.wav<\/Url><\/Play><\/Gather>/);
});

test("webhook secrets compare exactly", () => {
  assert.equal(secretMatches("a".repeat(32), "a".repeat(32)), true);
  assert.equal(secretMatches("a".repeat(31) + "b", "a".repeat(32)), false);
  assert.equal(secretMatches("short", "a".repeat(32)), false);
});

test("signatures: only the body the provider signed, with the provider's key", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const body = "event=newCall&from=4915791234567&to=493411234567&direction=in&callId=1";
  const signature = createSign("RSA-SHA256").update(body).sign(privateKey).toString("base64");
  assert.equal(signatureValid(body, signature, pem), true);
  assert.equal(signatureValid(body.replace("newCall", "hangup"), signature, pem), false);
  assert.equal(signatureValid(body, undefined, pem), false);
  assert.equal(signatureValid(body, "not-base64-at-all", pem), false);
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" }).toString();
  assert.equal(signatureValid(body, signature, other), false);
});

test("sipgate's published key is a usable RSA key", () => {
  const key = createPublicKey(SIPGATE_PUBLIC_KEY);
  assert.equal(key.asymmetricKeyType, "rsa");
  assert.equal(key.asymmetricKeyDetails?.modulusLength, 4096);
});
