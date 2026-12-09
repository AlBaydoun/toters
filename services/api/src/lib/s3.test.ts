import { test } from "node:test";
import assert from "node:assert/strict";
import { presign, signHeaders, EMPTY_SHA256 } from "./s3.js";

// The worked examples in AWS's "Authenticating Requests (AWS Signature
// Version 4)" documentation for Amazon S3.
const credentials = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  region: "us-east-1",
};
const now = new Date("2013-05-24T00:00:00Z");

test("s3: pre-signed GET matches AWS's documented example", () => {
  const url = presign({
    method: "GET", host: "examplebucket.s3.amazonaws.com", path: "/test.txt",
    credentials, expiresSeconds: 86400, now,
  });
  assert.match(url, /X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404$/);
  assert.match(url, /X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request/);
});

test("s3: header-signed GET with a Range header matches AWS's documented example", () => {
  const headers = signHeaders({
    method: "GET", host: "examplebucket.s3.amazonaws.com", path: "/test.txt",
    credentials, headers: { Range: "bytes=0-9" }, payloadHash: EMPTY_SHA256, now,
  });
  assert.equal(
    headers.Authorization,
    "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
      "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
      "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
  );
});
