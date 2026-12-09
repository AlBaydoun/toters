import { createHash, createHmac } from "node:crypto";

/**
 * AWS Signature Version 4 for S3-compatible object storage.
 *
 * Hand-written against the specification rather than pulling in the AWS SDK:
 * the API only needs PUT, DELETE and pre-signed GET, and the signing is checked
 * against the worked examples in AWS's own documentation (see s3.test.ts).
 * Works with any S3-compatible provider — AWS Frankfurt, Hetzner, IONOS.
 */

export interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();

export const EMPTY_SHA256 = sha256("");

/** RFC 3986 encoding as SigV4 requires; "/" kept in paths. */
export function uriEncode(value: string, keepSlash = false): string {
  return [...Buffer.from(value, "utf8")]
    .map((byte) => {
      const c = String.fromCharCode(byte);
      if (/[A-Za-z0-9\-._~]/.test(c) || (keepSlash && c === "/")) return c;
      return `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");
}

function amzDate(now: Date) {
  const iso = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return { stamp: iso, day: iso.slice(0, 8) };
}

function signingKey(secret: string, day: string, region: string) {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), "s3"), "aws4_request");
}

function canonicalQuery(params: Record<string, string>) {
  return Object.keys(params)
    .sort()
    .map((k) => `${uriEncode(k)}=${uriEncode(params[k]!)}`)
    .join("&");
}

/** A pre-signed URL (query-string authentication), e.g. a short-lived GET link. */
export function presign(input: {
  method: "GET" | "PUT";
  host: string;
  path: string;
  credentials: Credentials;
  expiresSeconds: number;
  now?: Date;
  protocol?: "https" | "http";
}): string {
  const { stamp, day } = amzDate(input.now ?? new Date());
  const scope = `${day}/${input.credentials.region}/s3/aws4_request`;
  const query: Record<string, string> = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${input.credentials.accessKeyId}/${scope}`,
    "X-Amz-Date": stamp,
    "X-Amz-Expires": String(input.expiresSeconds),
    "X-Amz-SignedHeaders": "host",
  };
  const path = uriEncode(input.path, true);
  const canonical = [input.method, path, canonicalQuery(query), `host:${input.host}`, "", "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256(canonical)].join("\n");
  const signature = createHmac("sha256", signingKey(input.credentials.secretAccessKey, day, input.credentials.region))
    .update(toSign)
    .digest("hex");
  return `${input.protocol ?? "https"}://${input.host}${path}?${canonicalQuery(query)}&X-Amz-Signature=${signature}`;
}

/** Headers for a signed request (Authorization header authentication). */
export function signHeaders(input: {
  method: string;
  host: string;
  path: string;
  credentials: Credentials;
  headers?: Record<string, string>;
  payloadHash?: string;
  now?: Date;
}): Record<string, string> {
  const { stamp, day } = amzDate(input.now ?? new Date());
  const scope = `${day}/${input.credentials.region}/s3/aws4_request`;
  const payloadHash = input.payloadHash ?? EMPTY_SHA256;
  const headers: Record<string, string> = {
    ...Object.fromEntries(Object.entries(input.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v.trim()])),
    host: input.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": stamp,
  };
  const names = Object.keys(headers).sort();
  const canonical = [
    input.method,
    uriEncode(input.path, true),
    "",
    ...names.map((n) => `${n}:${headers[n]}`),
    "",
    names.join(";"),
    payloadHash,
  ].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256(canonical)].join("\n");
  const signature = createHmac("sha256", signingKey(input.credentials.secretAccessKey, day, input.credentials.region))
    .update(toSign)
    .digest("hex");
  const { host: _host, ...rest } = headers;
  return {
    ...rest,
    Authorization: `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
  };
}

export { sha256 as sha256Hex };
