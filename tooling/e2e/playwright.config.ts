import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { defineConfig } from "@playwright/test";

export const TEST_EXTENSION_MANIFEST_PUBLIC_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtQIrz5ebKiyFrdQubITSB3ipsrIREO++jSmESYaXH64n/S9465/4T8oM5tnFjTZ665kT/v8y5kBYRSGLK3bVtY/gpD7InrifKZzbrH+/JtVzSEUmLS8u0i4D5QkRcaOF0SjiuCkvnXCpI1GiZIzVdPEXEuWDQ5t5RCq1cDfFQVplUTQSyw+U+XPzcGwSL7p2qskFa8cJ+h2IO3yZX/1gvhxFK0Or8szvXXX40Sh+QDeYKRCrkTvnQPKpjLkBT6/TeAxnaX9coBpH8F3RchtIt4lWXpS+H3ib71nbzV27C4tDhNGF7frrdOpgqvoBmfWOuGBmvDEXH7VkpcLawzyXNwIDAQAB";

export function deriveChromiumExtensionId(spkiPublicKeyBase64: string): string {
  const derBytes = Buffer.from(spkiPublicKeyBase64, "base64");
  const digest = createHash("sha256").update(derBytes).digest();
  let extensionId = "";
  for (let i = 0; i < 16; i += 1) {
    const byte = digest[i] ?? 0;
    extensionId += String.fromCharCode(97 + ((byte >> 4) & 0xf));
    extensionId += String.fromCharCode(97 + (byte & 0xf));
  }
  return extensionId;
}

export const TEST_EXTENSION_ID = deriveChromiumExtensionId(
  TEST_EXTENSION_MANIFEST_PUBLIC_KEY,
);
export const TEST_EXTENSION_REDIRECT_URI = `https://${TEST_EXTENSION_ID}.chromiumapp.org/almetia`;

const ROOT = resolve(import.meta.dirname, "../..");
const APP_PORT = Number(process.env.ALMETIA_UI_SMOKE_APP_PORT ?? 3601);
const API_PORT = Number(process.env.ALMETIA_UI_SMOKE_API_PORT ?? 3602);
const SUPABASE_URL = process.env.SUPABASE_URL ?? "http://127.0.0.1:54921";
const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ??
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";
const DATABASE_URL =
  process.env.ALMETIA_TEST_DATABASE_URL?.trim() ||
  process.env.DATABASE_URL?.trim() ||
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const SKIP_APP_BUILD = process.env.ALMETIA_UI_SMOKE_SKIP_BUILD === "1";
const WORKER_COUNT = Number(
  process.env.ALMETIA_UI_SMOKE_WORKERS ?? (process.env.CI ? 2 : 1),
);
const APP_START_COMMAND = SKIP_APP_BUILD
  ? `bunx --no-install next start -p ${APP_PORT} --hostname 127.0.0.1`
  : `bunx --no-install next build && bunx --no-install next start -p ${APP_PORT} --hostname 127.0.0.1`;

const JSON_REPORT_PATH = process.env.PLAYWRIGHT_JSON_OUTPUT_NAME?.trim();

export default defineConfig({
  testDir: ".",
  testMatch: "ui-smoke*.spec.ts",
  timeout: 120_000,
  fullyParallel: true,
  workers: Number.isFinite(WORKER_COUNT) && WORKER_COUNT > 0 ? WORKER_COUNT : 1,
  retries: 0,
  reporter:
    JSON_REPORT_PATH !== undefined && JSON_REPORT_PATH.length > 0
      ? [["list"], ["json", { outputFile: JSON_REPORT_PATH }]]
      : "list",
  use: {
    baseURL: `http://127.0.0.1:${APP_PORT}`,
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { browserName: "chromium" },
    },
  ],
  webServer: [
    {
      command: "bun tooling/e2e/ui-smoke-api.ts",
      cwd: ROOT,
      url: `http://127.0.0.1:${API_PORT}/health`,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      env: {
        ...process.env,
        ALMETIA_API_PORT: String(API_PORT),
        ALMETIA_RATE_LIMIT_MAX: "1000",
        DATABASE_URL,
        SUPABASE_JWKS_URL: `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`,
        CORS_ORIGINS: `http://127.0.0.1:${APP_PORT},http://localhost:${APP_PORT}`,
        EXTENSION_REDIRECT_URIS:
          process.env.EXTENSION_REDIRECT_URIS ?? TEST_EXTENSION_REDIRECT_URI,
      },
    },
    {
      command: APP_START_COMMAND,
      cwd: resolve(ROOT, "apps/app"),
      url: `http://127.0.0.1:${APP_PORT}/login`,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: {
        ...process.env,
        NEXT_PUBLIC_SUPABASE_URL: SUPABASE_URL,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: SUPABASE_ANON_KEY,
        NEXT_PUBLIC_API_URL: `http://127.0.0.1:${API_PORT}`,
      },
    },
  ],
});
