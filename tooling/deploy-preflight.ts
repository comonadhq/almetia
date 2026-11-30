import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { bootSpaceDb } from "@almetia/db";
import { z } from "zod";

const ROOT = resolve(import.meta.dir, "..");
export const MIGRATIONS_DIR = resolve(
  ROOT,
  "packages/supabase/supabase/migrations",
);
export const DEFAULT_VERCEL_ENV_FILE = ".vercel/.env.production.local";
const VERCEL_SENSITIVE_PLACEHOLDER = "[SENSITIVE]";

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

export type VercelEnvContent = string;
export type SensitiveEnvVarList = readonly string[];

function stripMatchingQuotes(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

export function findSensitiveEnvVars(
  content: VercelEnvContent,
): SensitiveEnvVarList {
  const offending: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const normalized = line.startsWith("export ")
      ? line.slice("export ".length).trimStart()
      : line;
    const eqIdx = normalized.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const varName = normalized.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(varName)) {
      continue;
    }
    const value = stripMatchingQuotes(normalized.slice(eqIdx + 1));
    if (value === VERCEL_SENSITIVE_PLACEHOLDER) {
      offending.push(varName);
    }
  }
  return offending;
}

export type DeployPreflightMode = "all" | "schema" | "api" | "vercel-env";

const PREFLIGHT_MODES: readonly DeployPreflightMode[] = [
  "all",
  "schema",
  "api",
  "vercel-env",
];

function isDeployPreflightMode(value: string): value is DeployPreflightMode {
  return PREFLIGHT_MODES.some((mode) => mode === value);
}

export type ModeParseResult =
  | { readonly ok: true; readonly mode: "all" | "schema" | "api" }
  | {
      readonly ok: true;
      readonly mode: "vercel-env";
      readonly filePath: string;
    }
  | { readonly ok: false; readonly reason: string };

export function parseDeployPreflightMode(
  argv: readonly string[],
): ModeParseResult {
  if (argv.length === 0) {
    return { ok: true, mode: "all" };
  }

  let mode: DeployPreflightMode | undefined;
  let filePath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--mode") {
      const value = argv[i + 1];
      if (value === undefined) {
        return {
          ok: false,
          reason: "Expected --mode <all|schema|api|vercel-env>",
        };
      }
      if (!isDeployPreflightMode(value)) {
        return { ok: false, reason: `Unknown --mode value: ${value}` };
      }
      mode = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--mode=")) {
      const value = arg.slice("--mode=".length);
      if (!isDeployPreflightMode(value)) {
        return { ok: false, reason: `Unknown --mode value: ${value}` };
      }
      mode = value;
      continue;
    }
    if (arg === "--file") {
      const value = argv[i + 1];
      if (value === undefined || value.trim().length === 0) {
        return { ok: false, reason: "Expected --file <path>" };
      }
      filePath = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--file=")) {
      const value = arg.slice("--file=".length);
      if (value.trim().length === 0) {
        return { ok: false, reason: "Expected --file <path>" };
      }
      filePath = value;
      continue;
    }
    return {
      ok: false,
      reason: `Unexpected arguments: ${argv.join(" ")}`,
    };
  }

  if (mode === undefined) {
    return {
      ok: false,
      reason: `Unexpected arguments: ${argv.join(" ")}`,
    };
  }

  if (mode === "vercel-env") {
    return {
      ok: true,
      mode: "vercel-env",
      filePath: filePath ?? DEFAULT_VERCEL_ENV_FILE,
    };
  }

  if (filePath !== undefined) {
    return {
      ok: false,
      reason: "--file is only supported with --mode vercel-env",
    };
  }

  return { ok: true, mode };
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

export function evaluateVercelEnvPreflight(
  content: VercelEnvContent,
): DeployPreflightVerdict {
  const offending = findSensitiveEnvVars(content);
  if (offending.length === 0) {
    return { ok: true };
  }
  return {
    ok: false,
    reasons: offending.map(
      (varName) =>
        `Pulled Vercel env variable holds [SENSITIVE] placeholder: ${varName}`,
    ),
  };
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
    case "vercel-env": {
      if (!existsSync(parsedMode.filePath)) {
        failVerdict([
          `Pulled Vercel env file not found: ${parsedMode.filePath}`,
        ]);
      }
      const content = readFileSync(parsedMode.filePath, "utf8");
      const verdict = evaluateVercelEnvPreflight(content);
      if (!verdict.ok) {
        failVerdict(verdict.reasons);
      }
      process.stdout.write(
        `deploy-preflight PASS: zero [SENSITIVE] placeholders in ${parsedMode.filePath}.\n`,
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
      const unhandled: never = parsedMode;
      throw new Error(`Unhandled preflight mode: ${String(unhandled)}`);
    }
  }
}
