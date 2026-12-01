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
  SUPPORT_EMAIL: z.string().default("hilfe@liefero.de"),
  /** The platform's own invoicing identity (§14 UStG). Placeholders until the company exists. */
  LEGAL_ENTITY_NAME: z.string().default("Liefero GmbH (Platzhalter)"),
  LEGAL_ENTITY_ADDRESS: z.string().default("Musterstraße 1, 04109 Leipzig"),
  LEGAL_ENTITY_VAT_ID: z.string().default("DE000000000"),
});

export const env = schema.parse(process.env);
export type Env = z.infer<typeof schema>;
