import { test } from "node:test";
import assert from "node:assert/strict";
import { base32Decode, base32Encode, codeAt, stepAt, verify, generateSecret } from "./totp.js";

// RFC 6238 Appendix B, SHA-1, secret "12345678901234567890".
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890"));

test("totp: matches the RFC 6238 test vectors", () => {
  const vectors: [number, string][] = [
    [59, "94287082"], [1111111109, "07081804"], [1111111111, "14050471"],
    [1234567890, "89005924"], [2000000000, "69279037"], [20000000000, "65353130"],
  ];
  for (const [seconds, expected] of vectors) {
    assert.equal(codeAt(RFC_SECRET, stepAt(seconds * 1000), 8), expected, `T=${seconds}`);
  }
});

test("totp: base32 round-trips", () => {
  const secret = generateSecret();
  assert.equal(base32Encode(base32Decode(secret)), secret);
  assert.equal(secret.length, 32);
});

test("totp: one step of drift is accepted; replays and stale codes are not", () => {
  const now = 1_800_000_000_000;
  const step = stepAt(now);
  const current = codeAt(RFC_SECRET, step);
  assert.equal(verify(RFC_SECRET, current, now, null), step);
  assert.equal(verify(RFC_SECRET, codeAt(RFC_SECRET, step - 1), now, null), step - 1, "30 s slow clock");
  assert.equal(verify(RFC_SECRET, codeAt(RFC_SECRET, step - 2), now, null), null, "too old");
  assert.equal(verify(RFC_SECRET, current, now, step), null, "the same code twice");
  assert.equal(verify(RFC_SECRET, "12345", now, null), null);
  assert.equal(verify(RFC_SECRET, "abcdef", now, null), null);
});
