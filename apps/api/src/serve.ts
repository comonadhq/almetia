import { bootSpaceDb } from "@almetia/db";
import { selectTransport } from "@almetia/jobs";
import { logError, logInfo } from "@almetia/logger";
import { parseExtensionRedirectAllowlist } from "@almetia/schemas";
import { createApiApp } from "./app";

const transportSelection = selectTransport(process.env);
if (!transportSelection.ok) {
  logError("api.missing_job_transport", { error: transportSelection.message });
  process.exit(1);
}

const transport = transportSelection.transport;
const port = Number(process.env.ALMETIA_API_PORT ?? process.env.PORT ?? 3602);
const databaseUrl =
  process.env.DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const jwksUrl =
  process.env.SUPABASE_JWKS_URL ??
  "http://127.0.0.1:54921/auth/v1/.well-known/jwks.json";
const issuerBaseUrl = process.env.ALMETIA_API_URL ?? `http://localhost:${port}`;

const defaultCorsOrigins = [
  "http://localhost:3601",
  "http://127.0.0.1:3601",
  "https://app.almetia.com",
  "https://almetia.com",
];
const corsOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(",")
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0)
  : defaultCorsOrigins;

const parsedRateLimitMax = Number.parseInt(
  process.env.ALMETIA_RATE_LIMIT_MAX ?? "",
  10,
);
const rateLimitMax =
  Number.isFinite(parsedRateLimitMax) && parsedRateLimitMax > 0
    ? parsedRateLimitMax
    : 120;

const spaceDb = bootSpaceDb({ connectionString: databaseUrl });
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const extensionRedirectAllowlist = parseExtensionRedirectAllowlist(
  process.env.EXTENSION_REDIRECT_URIS,
);
const app = createApiApp({
  spaceDb,
  jwks: { jwksUrl },
  issuerBaseUrl,
  portalBaseUrl:
    process.env.ALMETIA_APP_URL ?? corsOrigins[0] ?? "http://localhost:3601",
  corsOrigins,
  jobTransport: transport,
  rateLimit: { windowMs: 60_000, maxRequests: rateLimitMax },
  spaceDelete: {
    supabaseUrl,
    supabaseServiceRoleKey,
    requireAuthAdmin: process.env.NODE_ENV === "production",
  },
  media: {
    supabaseUrl,
    supabaseServiceRoleKey,
  },
  extensionAuth: {
    redirectAllowlist: extensionRedirectAllowlist,
  },
  billing: {
    stripeSecretKey: process.env.STRIPE_SECRET_KEY,
    priceIdMonthly: process.env.STRIPE_PRICE_ID_MONTHLY,
    priceIdAnnual: process.env.STRIPE_PRICE_ID_ANNUAL,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
    defaultAppUrl: process.env.ALMETIA_APP_URL ?? corsOrigins[0],
    allowedRedirectOrigins: corsOrigins,
  },
  telegram: {
    botToken: process.env.TELEGRAM_BOT_TOKEN,
    botUsername: process.env.TELEGRAM_BOT_USERNAME,
    webhookSecret: process.env.TELEGRAM_WEBHOOK_SECRET,
  },
  digests: {
    resendApiKey: process.env.RESEND_API_KEY,
    resendFromEmail: process.env.RESEND_FROM_EMAIL,
    telegramBotToken: process.env.TELEGRAM_BOT_TOKEN,
    appBaseUrl: process.env.ALMETIA_APP_URL ?? corsOrigins[0],
  },
});

const hostname = process.env.HOST ?? "0.0.0.0";

Bun.serve({
  hostname,
  port,
  fetch: app.fetch,
});

logInfo("api.started", {
  hostname,
  port,
  issuerBaseUrl,
  corsOrigins,
  jobTransport: transportSelection.kind,
});
