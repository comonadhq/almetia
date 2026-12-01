import { readdirSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";

const ROOT = resolve(import.meta.dir, "..");

const PackageJsonSchema = z.object({
  name: z.string().min(1),
  scripts: z.record(z.string(), z.string()).optional(),
});

export const DB_TEST_PACKAGES = [
  "@almetia/api",
  "@almetia/db",
  "@almetia/domain-ingestion",
  "@almetia/domain-retrieval",
  "@almetia/runtime",
  "@almetia/tasks",
  "@almetia/tooling",
] as const;

export interface WorkspaceTestPartition {
  readonly all: readonly string[];
  readonly db: readonly string[];
  readonly unit: readonly string[];
}

export function discoverTestableWorkspacePackages(
  rootDir: string = ROOT,
): readonly string[] {
  const packages: string[] = [];
  for (const parent of ["apps", "packages"]) {
    const parentPath = join(rootDir, parent);
    for (const entry of readdirSync(parentPath).sort()) {
      const manifestPath = join(parentPath, entry, "package.json");
      try {
        const parsed = PackageJsonSchema.parse(
          JSON.parse(readFileSync(manifestPath, "utf8")),
        );
        if (parsed.scripts?.test !== undefined) {
          packages.push(parsed.name);
        }
      } catch {
        continue;
      }
    }
  }
  const toolingManifest = PackageJsonSchema.parse(
    JSON.parse(readFileSync(join(rootDir, "tooling/package.json"), "utf8")),
  );
  if (toolingManifest.scripts?.test !== undefined) {
    packages.push(toolingManifest.name);
  }
  return packages.sort();
}

export function partitionWorkspaceTestPackages(
  allPackages: readonly string[],
  dbPackages: readonly string[] = DB_TEST_PACKAGES,
): WorkspaceTestPartition {
  const dbSet = new Set(dbPackages);
  const allSorted = [...new Set(allPackages)].sort();
  const db = allSorted.filter((pkg) => dbSet.has(pkg));
  const unit = allSorted.filter((pkg) => !dbSet.has(pkg));
  const missingDb = dbPackages.filter((pkg) => !allSorted.includes(pkg));
  if (missingDb.length > 0) {
    throw new Error(
      `DB test package list contains unknown packages: ${missingDb.join(", ")}`,
    );
  }
  return { all: allSorted, db, unit };
}

export function buildTurboFilterArgs(
  packages: readonly string[],
): readonly string[] {
  return packages.map((pkg) => `--filter=${pkg}`);
}

export function resolveTurboTestConcurrency(
  cpuCount: number = availableParallelism(),
): number {
  return Math.max(1, Math.floor(cpuCount));
}

export function buildTurboTestArgs(
  packages: readonly string[],
  concurrency: number = resolveTurboTestConcurrency(),
): readonly string[] {
  return [
    "bunx",
    "--no-install",
    "turbo",
    "run",
    "test",
    "--only",
    "--continue",
    `--concurrency=${String(Math.max(1, Math.floor(concurrency)))}`,
    ...buildTurboFilterArgs(packages),
  ];
}

const LOCAL_DEMO_SUPABASE_URL = "http://127.0.0.1:54921";
const LOCAL_DEMO_SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";

export type WorkflowSuiteMode = "run-unit" | "run-db" | "build-ui-app" | "list";

function parseSuiteMode(
  argv: readonly string[],
):
  | { readonly ok: true; readonly mode: WorkflowSuiteMode }
  | { readonly ok: false; readonly reason: string } {
  const arg = argv[0];
  if (
    arg === "run-unit" ||
    arg === "run-db" ||
    arg === "build-ui-app" ||
    arg === "list"
  ) {
    return { ok: true, mode: arg };
  }
  return {
    ok: false,
    reason:
      "usage: bun tooling/ci-workflow.ts <run-unit|run-db|build-ui-app|list>",
  };
}

if (import.meta.main) {
  const parsed = parseSuiteMode(Bun.argv.slice(2));
  if (!parsed.ok) {
    process.stderr.write(`${parsed.reason}\n`);
    process.exit(2);
  }
  const partition = partitionWorkspaceTestPackages(
    discoverTestableWorkspacePackages(),
  );
  switch (parsed.mode) {
    case "list": {
      process.stdout.write(`${JSON.stringify(partition, null, 2)}\n`);
      break;
    }
    case "build-ui-app": {
      const apiPort = process.env.ALMETIA_UI_SMOKE_API_PORT ?? "3602";
      const proc = Bun.spawn(
        [
          "bunx",
          "--no-install",
          "turbo",
          "run",
          "build",
          "--filter=@almetia/app",
        ],
        {
          cwd: ROOT,
          stdio: ["inherit", "inherit", "inherit"],
          env: {
            ...process.env,
            NEXT_PUBLIC_SUPABASE_URL:
              process.env.SUPABASE_URL ?? LOCAL_DEMO_SUPABASE_URL,
            NEXT_PUBLIC_SUPABASE_ANON_KEY:
              process.env.SUPABASE_ANON_KEY ?? LOCAL_DEMO_SUPABASE_ANON_KEY,
            NEXT_PUBLIC_API_URL: `http://127.0.0.1:${apiPort}`,
          },
        },
      );
      process.exit(await proc.exited);
    }
    case "run-unit": {
      const args = [...buildTurboTestArgs(partition.unit)];
      const proc = Bun.spawn(args, {
        cwd: ROOT,
        stdio: ["inherit", "inherit", "inherit"],
      });
      process.exit(await proc.exited);
    }
    case "run-db": {
      const args = [...buildTurboTestArgs(partition.db)];
      const proc = Bun.spawn(args, {
        cwd: ROOT,
        stdio: ["inherit", "inherit", "inherit"],
      });
      process.exit(await proc.exited);
    }
    default: {
      const exhaustive: never = parsed.mode;
      throw new Error(`Unhandled mode: ${String(exhaustive)}`);
    }
  }
}
