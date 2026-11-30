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

export type DeployPreflightMode = "all" | "schema" | "api";

const PREFLIGHT_MODES: readonly DeployPreflightMode[] = [
  "all",
  "schema",
  "api",
];

function isDeployPreflightMode(value: string): value is DeployPreflightMode {
  return PREFLIGHT_MODES.some((mode) => mode === value);
}

export type ModeParseResult =
  | { readonly ok: true; readonly mode: DeployPreflightMode }
  | { readonly ok: false; readonly reason: string };

export function parseDeployPreflightMode(
  argv: readonly string[],
): ModeParseResult {
  if (argv.length === 0) {
    return { ok: true, mode: "all" };
  }
  const first = argv[0];
  if (first === undefined) {
    return { ok: true, mode: "all" };
  }
  if (first === "--mode") {
    const value = argv[1];
    if (value === undefined || argv.length !== 2) {
      return {
        ok: false,
        reason: "Expected --mode <all|schema|api>",
      };
    }
    if (!isDeployPreflightMode(value)) {
      return {
        ok: false,
        reason: `Unknown --mode value: ${value}`,
      };
    }
    return { ok: true, mode: value };
  }
  if (first.startsWith("--mode=") && argv.length === 1) {
    const value = first.slice("--mode=".length);
    if (!isDeployPreflightMode(value)) {
      return {
        ok: false,
        reason: `Unknown --mode value: ${value}`,
      };
    }
    return { ok: true, mode: value };
  }
  return {
    ok: false,
    reason: `Unexpected arguments: ${argv.join(" ")}`,
  };
}

export interface ApiPreflightInput {
  readonly flySecrets: readonly string[];
}

export interface SchemaPreflightInput {
  readonly requiredMigrations: readonly string[];
  readonly appliedMigrations: readonly string[];
}

export interface DeployPreflightInput
  extends ApiPreflightInput, SchemaPreflightInput {}

export type DeployPreflightVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reasons: readonly string[] };

export function evaluateApiPreflight(
  input: ApiPreflightInput,
): DeployPreflightVerdict {
  const reasons: string[] = [];
  const secretSet = new Set(input.flySecrets);
  for (const secretName of REQUIRED_FLY_SECRETS) {
    if (!secretSet.has(secretName)) {
      reasons.push(`Missing required Fly secret: ${secretName}`);
    }
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

export function evaluateSchemaPreflight(
  input: SchemaPreflightInput,
): DeployPreflightVerdict {
  const reasons: string[] = [];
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

export function evaluateDeployPreflight(
  input: DeployPreflightInput,
): DeployPreflightVerdict {
  const apiVerdict = evaluateApiPreflight(input);
  const schemaVerdict = evaluateSchemaPreflight(input);
  const reasons = [
    ...(apiVerdict.ok ? [] : apiVerdict.reasons),
    ...(schemaVerdict.ok ? [] : schemaVerdict.reasons),
  ];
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
  const parsedMode = parseDeployPreflightMode(process.argv.slice(2));
  if (!parsedMode.ok) {
    process.stderr.write(`deploy-preflight FAIL: ${parsedMode.reason}\n`);
    process.exit(1);
  }

  const failVerdict = (reasons: readonly string[]): never => {
    for (const reason of reasons) {
      process.stderr.write(`deploy-preflight FAIL: ${reason}\n`);
    }
    process.exit(1);
  };

  const flyConfig = resolve(ROOT, "apps/api/fly.toml");

  switch (parsedMode.mode) {
    case "schema": {
      const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
      if (databaseUrl.length === 0) {
        failVerdict(["DATABASE_URL is required to verify schema migrations"]);
      }
      const requiredMigrations = loadRequiredMigrationVersions();
      const appliedMigrations = await queryAppliedMigrations(databaseUrl);
      const verdict = evaluateSchemaPreflight({
        requiredMigrations,
        appliedMigrations,
      });
      if (!verdict.ok) {
        failVerdict(verdict.reasons);
      }
      process.stdout.write(
        `deploy-preflight PASS: ${String(requiredMigrations.length)} migrations applied.\n`,
      );
      break;
    }
    case "api": {
      const flySecrets = listFlySecrets(flyConfig);
      const verdict = evaluateApiPreflight({ flySecrets });
      if (!verdict.ok) {
        failVerdict(verdict.reasons);
      }
      process.stdout.write(
        "deploy-preflight PASS: TRIGGER_SECRET_KEY present.\n",
      );
      break;
    }
    case "all": {
      const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
      if (databaseUrl.length === 0) {
        failVerdict(["DATABASE_URL is required to verify schema migrations"]);
      }
      const flySecrets = listFlySecrets(flyConfig);
      const requiredMigrations = loadRequiredMigrationVersions();
      const appliedMigrations = await queryAppliedMigrations(databaseUrl);
      const verdict = evaluateDeployPreflight({
        flySecrets,
        requiredMigrations,
        appliedMigrations,
      });
      if (!verdict.ok) {
        failVerdict(verdict.reasons);
      }
      process.stdout.write(
        `deploy-preflight PASS: TRIGGER_SECRET_KEY present and ${String(requiredMigrations.length)} migrations applied.\n`,
      );
      break;
    }
    default: {
      const unhandled: never = parsedMode.mode;
      throw new Error(`Unhandled preflight mode: ${String(unhandled)}`);
    }
  }
}
