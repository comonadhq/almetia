import { bootSpaceDb } from "@almetia/db";
import { logInfo } from "@almetia/logger";
import { createApiApp } from "./app";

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

const spaceDb = bootSpaceDb({ connectionString: databaseUrl });
const app = createApiApp({
  spaceDb,
  jwks: { jwksUrl },
  issuerBaseUrl,
  corsOrigins,
});

const hostname = process.env.HOST ?? "0.0.0.0";

Bun.serve({
  hostname,
  port,
  fetch: app.fetch,
});

logInfo("api.started", { hostname, port, issuerBaseUrl, corsOrigins });
