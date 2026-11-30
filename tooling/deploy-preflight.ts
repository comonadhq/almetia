import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { bootSpaceDb } from "@almetia/db";
import { z } from "zod";

const ROOT = resolve(import.meta.dir, "..");
export const MIGRATIONS_DIR = resolve(
  ROOT,
  "packages/supabase/supabase/migrations",
);

const REQUIRED_FLY_SECRETS = ["TRIGGER_SECRET_KEY"] as const;

const FlySecretEntrySchema = z.object({
  name: z.string().min(1),
});

export function extractMigrationVersions(
  filenames: readonly string[],
): readonly string[] {
  const versions: string[] = [];
  for (const filename of filenames) {
    const match = /^(\d{14})_.*\.sql$/.exec(filename);
    if (match?.[1] !== undefined) {
      versions.push(match[1]);
    }
  }
  return versions.sort();
}

export function loadRequiredMigrationVersions(
  migrationsDir: string = MIGRATIONS_DIR,
): readonly string[] {
  const files = readdirSync(migrationsDir).sort();
  return extractMigrationVersions(files);
}

export function parseFlySecretNames(rawJson: string): readonly string[] {
  const parsed: unknown = JSON.parse(rawJson);
  const entries = z.array(FlySecretEntrySchema).parse(parsed);
  return entries.map((entry) => entry.name);
}

export interface DeployPreflightInput {
  readonly flySecrets: readonly string[];
  readonly requiredMigrations: readonly string[];
  readonly appliedMigrations: readonly string[];
}

export type DeployPreflightVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reasons: readonly string[] };

export function evaluateDeployPreflight(
  input: DeployPreflightInput,
): DeployPreflightVerdict {
  const reasons: string[] = [];
  const secretSet = new Set(input.flySecrets);
  for (const secretName of REQUIRED_FLY_SECRETS) {
    if (!secretSet.has(secretName)) {
      reasons.push(`Missing required Fly secret: ${secretName}`);
    }
  }

  if (input.requiredMigrations.length === 0) {
    reasons.push("No migration files found in repository");
  }

  const appliedSet = new Set(input.appliedMigrations);
  for (const version of input.requiredMigrations) {
    if (!appliedSet.has(version)) {
      reasons.push(`Pending schema migration not applied: ${version}`);
    }
  }

  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

async function queryAppliedMigrations(
  databaseUrl: string,
): Promise<readonly string[]> {
  const spaceDb = bootSpaceDb({ connectionString: databaseUrl, max: 1 });
  try {
    const rows = await spaceDb.client<{ readonly version: string }[]>`
      select version from supabase_migrations.schema_migrations order by version asc
    `;
    return rows.map((row) => row.version);
  } finally {
    await spaceDb.close();
  }
}

function listFlySecrets(configPath: string): readonly string[] {
  const proc = Bun.spawnSync(
    ["flyctl", "secrets", "list", "--config", configPath, "--json"],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (proc.exitCode !== 0) {
    const stderr = new TextDecoder().decode(proc.stderr).trim();
    throw new Error(
      `flyctl secrets list failed (exit ${String(proc.exitCode)}): ${stderr}`,
    );
  }
  const stdout = new TextDecoder().decode(proc.stdout);
  return parseFlySecretNames(stdout);
}

if (import.meta.main) {
  const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
  if (databaseUrl.length === 0) {
    process.stderr.write(
      "deploy-preflight FAIL: DATABASE_URL is required to verify schema migrations\n",
    );
    process.exit(1);
  }

  const flyConfig = resolve(ROOT, "apps/api/fly.toml");
  const flySecrets = listFlySecrets(flyConfig);
  const requiredMigrations = loadRequiredMigrationVersions();
  const appliedMigrations = await queryAppliedMigrations(databaseUrl);

  const verdict = evaluateDeployPreflight({
    flySecrets,
    requiredMigrations,
    appliedMigrations,
  });

  if (!verdict.ok) {
    for (const reason of verdict.reasons) {
      process.stderr.write(`deploy-preflight FAIL: ${reason}\n`);
    }
    process.exit(1);
  }

  process.stdout.write(
    `deploy-preflight PASS: TRIGGER_SECRET_KEY present and ${String(requiredMigrations.length)} migrations applied.\n`,
  );
}
