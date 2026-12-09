import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().default(4000),
  DATABASE_URL: z.string(),
  JWT_ACCESS_SECRET: z.string().min(16),
  JWT_REFRESH_SECRET: z.string().min(16),
  ACCESS_TOKEN_TTL: z.coerce.number().default(900),
  REFRESH_TOKEN_TTL: z.coerce.number().default(2_592_000),
  STRIPE_SECRET_KEY: z.string().optional(),
  /** Shared secret for internal service-to-service calls. */
  SERVICE_TOKEN: z.string().min(16).default("dev-service-token-change-me"),
  DATA_REGION: z.string().default("eu-central-1"),
  DPO_EMAIL: z.string().default("datenschutz@liefero.de"),
  /** Transactional email via Brevo (EU-hosted). Without a key, mail is kept in memory. */
  BREVO_API_KEY: z.string().optional(),
  MAIL_FROM_ADDRESS: z.string().default("bestellungen@liefero.de"),
  MAIL_FROM_NAME: z.string().default("Liefero"),
  /** Where account-setup links point. */
  PUBLIC_WEB_URL: z.string().default("https://partner.liefero.de"),
  ADMIN_WEB_URL: z.string().default("https://admin.liefero.de"),
  /**
   * Object storage for photos (S3-compatible, EU region). Without a bucket and
   * keys, photos are kept in memory — development and tests only.
   * S3_ENDPOINT is for non-AWS providers (Hetzner, IONOS), path-style.
   */
  S3_BUCKET: z.string().optional(),
  S3_REGION: z.string().default("eu-central-1"),
  S3_ENDPOINT: z.string().url().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  /** SMS for sign-in codes via seven.io (Germany). Without a key, kept in memory. */
  SEVEN_API_KEY: z.string().optional(),
  SMS_SENDER: z.string().max(11).default("Liefero"),
  /** "expo" sends real pushes through Expo's service; "memory" keeps them for tests and development. */
  PUSH_PROVIDER: z.enum(["expo", "memory"]).optional(),
  /** Optional: Expo's enhanced push security, when enabled on the Expo account. */
  EXPO_ACCESS_TOKEN: z.string().optional(),
  /**
   * Masked customer–courier calls through sipgate. The platform number shown
   * to both sides (E.164), the secret in the webhook URL configured at sipgate
   * (…/v1/telephony/sipgate/<secret>), and optionally sipgate's public key to
   * check each webhook's signature, and a recorded prompt (8 kHz mono WAV).
   * Without a number, calling is switched off.
   */
  CALL_BRIDGE_NUMBER: z.string().regex(/^\+[1-9]\d{6,14}$/).optional(),
  TELEPHONY_WEBHOOK_SECRET: z.string().min(24).optional(),
  SIPGATE_WEBHOOK_PUBLIC_KEY: z.string().optional(),
  /** Accept unsigned webhooks: local testing against a fake only. Ignored in production. */
  SIPGATE_SKIP_SIGNATURE: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  CALL_PROMPT_URL: z.string().url().optional(),
  /** The API's public address, for URLs handed to providers. */
  PUBLIC_API_URL: z.string().default("https://api.liefero.de"),
  SUPPORT_EMAIL: z.string().default("hilfe@liefero.de"),
  /** The platform's own invoicing identity (§14 UStG). Placeholders until the company exists. */
  LEGAL_ENTITY_NAME: z.string().default("Liefero GmbH (Platzhalter)"),
  LEGAL_ENTITY_ADDRESS: z.string().default("Musterstraße 1, 04109 Leipzig"),
  LEGAL_ENTITY_VAT_ID: z.string().default("DE000000000"),
});

export const env = schema.parse(process.env);
export type Env = z.infer<typeof schema>;
