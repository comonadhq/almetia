import { createHash } from "node:crypto";
import { createApiApp } from "@almetia/api";
import { bootSpaceDb } from "@almetia/db";
import { selectTransport } from "@almetia/jobs";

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

  const spaceDb = bootSpaceDb({ connectionString: databaseUrl });
  const app = createApiApp({
    spaceDb,
    jwks: { jwksUrl },
    issuerBaseUrl,
    corsOrigins,
    jobTransport: transportSelection.transport,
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
