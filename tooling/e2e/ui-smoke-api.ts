import { createHash } from "node:crypto";
import { createApiApp } from "@almetia/api";
import { bootSpaceDb } from "@almetia/db";
import { selectTransport } from "@almetia/jobs";
import { parseExtensionRedirectAllowlist } from "@almetia/schemas";

export function derivePerUserClientIp(authHeader: string | null): string {
  if (authHeader === null || authHeader.trim().length === 0) {
    return "10.250.0.1";
  }
  const digest = createHash("sha256").update(authHeader).digest();
  const octet3 = (digest[0] ?? 1) % 250;
  const octet4 = ((digest[1] ?? 1) % 250) + 1;
  return `10.250.${String(octet3)}.${String(octet4)}`;
}

if (import.meta.main) {
  const port = Number(process.env.ALMETIA_API_PORT ?? 3602);
  const databaseUrl =
    process.env.DATABASE_URL ??
    "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
  const jwksUrl =
    process.env.SUPABASE_JWKS_URL ??
    "http://127.0.0.1:54921/auth/v1/.well-known/jwks.json";
  const supabaseUrl = process.env.SUPABASE_URL ?? "http://127.0.0.1:54921";
  const supabaseServiceRoleKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY ??
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";
  const issuerBaseUrl =
    process.env.ALMETIA_API_URL ?? `http://localhost:${port}`;
  const corsOrigins = (
    process.env.CORS_ORIGINS ?? "http://127.0.0.1:3601,http://localhost:3601"
  )
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  const transportSelection = selectTransport(process.env);
  if (!transportSelection.ok) {
    process.stderr.write(`${transportSelection.message}\n`);
    process.exit(1);
  }

  const extensionRedirectAllowlist = parseExtensionRedirectAllowlist(
    process.env.EXTENSION_REDIRECT_URIS,
  );
  const spaceDb = bootSpaceDb({ connectionString: databaseUrl });
  const app = createApiApp({
    spaceDb,
    jwks: { jwksUrl },
    issuerBaseUrl,
    portalBaseUrl:
      process.env.ALMETIA_APP_URL ?? corsOrigins[0] ?? "http://127.0.0.1:3601",
    corsOrigins,
    jobTransport: transportSelection.transport,
    spaceDelete: {
      supabaseUrl,
      supabaseServiceRoleKey,
    },
    media: {
      supabaseUrl,
      supabaseServiceRoleKey,
    },
    extensionAuth: {
      redirectAllowlist: extensionRedirectAllowlist,
    },
  });

  Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(request) {
      const headers = new Headers(request.headers);
      if (!headers.has("x-forwarded-for")) {
        headers.set(
          "x-forwarded-for",
          derivePerUserClientIp(headers.get("authorization")),
        );
      }
      return app.fetch(new Request(request, { headers }));
    },
  });
}
