import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

const ROOT = resolve(import.meta.dir, "..");
const ZERO_SHA = "0000000000000000000000000000000000000000";

const ROOT_DEPLOY_ALL_FILES = new Set([
  "package.json",
  "bun.lock",
  "turbo.json",
  "tooling/deploy-preflight.ts",
  ".github/workflows/production.yml",
]);

const TurboDryRunSchema = z.object({
  packages: z.array(z.string()),
});

export interface DeployTargets {
  readonly api: boolean;
  readonly web: boolean;
  readonly app: boolean;
  readonly docs: boolean;
  readonly tasks: boolean;
}

export interface DeployChangesInput {
  readonly eventName: string;
  readonly baseSha: string;
  readonly affectedPackages: readonly string[];
  readonly changedFiles: readonly string[];
}

export function evaluateDeployTargets(
  input: DeployChangesInput,
): DeployTargets {
  if (
    input.eventName === "workflow_dispatch" ||
    input.baseSha.trim().length === 0 ||
    input.baseSha.trim() === ZERO_SHA
  ) {
    return { api: true, web: true, app: true, docs: true, tasks: true };
  }

  const normalizedFiles = input.changedFiles.map((f) =>
    f.replaceAll("\\", "/"),
  );
  if (normalizedFiles.some((file) => ROOT_DEPLOY_ALL_FILES.has(file))) {
    return { api: true, web: true, app: true, docs: true, tasks: true };
  }

  const affected = new Set(input.affectedPackages);
  const supabaseChanged = normalizedFiles.some((file) =>
    file.startsWith("packages/supabase/"),
  );
  const dockerIgnoreChanged = normalizedFiles.includes(".dockerignore");

  return {
    api: affected.has("@almetia/api") || supabaseChanged || dockerIgnoreChanged,
    tasks: affected.has("@almetia/tasks") || supabaseChanged,
    web: affected.has("@almetia/web"),
    app: affected.has("@almetia/app") || supabaseChanged,
    docs: affected.has("@almetia/docs"),
  };
}

export function parseTurboAffectedPackages(
  rawStdout: string,
): readonly string[] {
  const jsonStart = rawStdout.indexOf("{");
  if (jsonStart === -1) {
    throw new Error("turbo dry-run output did not contain JSON");
  }
  const parsed = TurboDryRunSchema.parse(
    JSON.parse(rawStdout.slice(jsonStart)),
  );
  return parsed.packages;
}

function readChangedFilesBetween(
  baseSha: string,
  rootDir: string,
): readonly string[] {
  const proc = Bun.spawnSync(
    ["git", "diff", "--name-only", `${baseSha}...HEAD`],
    { cwd: rootDir, stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) {
    throw new Error(
      `git diff --name-only ${baseSha}...HEAD failed: ${proc.stderr.toString("utf8").trim()}`,
    );
  }
  return proc.stdout
    .toString("utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function readTurboAffected(
  baseSha: string,
  rootDir: string,
): readonly string[] {
  const proc = Bun.spawnSync(
    [
      "bunx",
      "--no-install",
      "turbo",
      "run",
      "build",
      "--affected",
      "--dry-run=json",
    ],
    {
      cwd: rootDir,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        TURBO_SCM_BASE: baseSha,
      },
    },
  );
  if (proc.exitCode !== 0) {
    throw new Error(
      `turbo build --affected --dry-run=json failed: ${proc.stderr.toString("utf8").trim()}`,
    );
  }
  return parseTurboAffectedPackages(proc.stdout.toString("utf8"));
}

function readFlag(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1) return undefined;
  return argv[idx + 1];
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  const eventName =
    readFlag(argv, "--event") ?? process.env.GITHUB_EVENT_NAME ?? "push";
  const baseSha = readFlag(argv, "--base") ?? "";
  const githubOutputPath = readFlag(argv, "--github-output");

  const useGraph =
    eventName !== "workflow_dispatch" &&
    baseSha.trim().length > 0 &&
    baseSha.trim() !== ZERO_SHA;

  const changedFiles = useGraph ? readChangedFilesBetween(baseSha, ROOT) : [];
  const affectedPackages = useGraph ? readTurboAffected(baseSha, ROOT) : [];

  const targets = evaluateDeployTargets({
    eventName,
    baseSha,
    affectedPackages,
    changedFiles,
  });

  process.stdout.write(`${JSON.stringify(targets, null, 2)}\n`);

  if (githubOutputPath !== undefined && githubOutputPath.length > 0) {
    const lines = [
      `api=${String(targets.api)}`,
      `web=${String(targets.web)}`,
      `app=${String(targets.app)}`,
      `docs=${String(targets.docs)}`,
      `tasks=${String(targets.tasks)}`,
    ];
    appendFileSync(githubOutputPath, `${lines.join("\n")}\n`, "utf8");
  }
}
