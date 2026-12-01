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

export type DeployServiceName = keyof DeployTargets;

export interface DeployChangesInput {
  readonly eventName: string;
  readonly baseSha: string;
  readonly affectedPackages: readonly string[];
  readonly changedFiles: readonly string[];
}

export interface DeployFreshnessInput {
  readonly eventName: string;
  readonly service: DeployServiceName;
  readonly currentSha: string;
  readonly latestMainSha: string;
  readonly isCurrentAncestorOfMain: boolean;
  readonly newerAffectedPackages: readonly string[];
  readonly newerChangedFiles: readonly string[];
}

export interface DeployFreshnessResult {
  readonly deploy: boolean;
  readonly reason: string;
}

const DeployServiceSchema = z.enum(["api", "web", "app", "docs", "tasks"]);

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

export function evaluateDeployFreshness(
  input: DeployFreshnessInput,
): DeployFreshnessResult {
  if (input.eventName === "workflow_dispatch") {
    return { deploy: true, reason: "manual-dispatch" };
  }
  const current = input.currentSha.trim();
  const latest = input.latestMainSha.trim();
  if (current.length === 0 || latest.length === 0 || current === latest) {
    return { deploy: true, reason: "current-matches-main" };
  }
  if (!input.isCurrentAncestorOfMain) {
    return { deploy: false, reason: "current-not-ancestor-of-main" };
  }
  const newerTargets = evaluateDeployTargets({
    eventName: "push",
    baseSha: current,
    affectedPackages: input.newerAffectedPackages,
    changedFiles: input.newerChangedFiles,
  });
  if (newerTargets[input.service]) {
    return {
      deploy: false,
      reason: `superseded-for-${input.service}-by-${latest.slice(0, 12)}`,
    };
  }
  return {
    deploy: true,
    reason: `newer-main-unaffected-for-${input.service}`,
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
  headRef: string,
  rootDir: string,
): readonly string[] {
  const proc = Bun.spawnSync(
    ["git", "diff", "--name-only", `${baseSha}...${headRef}`],
    { cwd: rootDir, stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) {
    throw new Error(
      `git diff --name-only ${baseSha}...${headRef} failed: ${proc.stderr.toString("utf8").trim()}`,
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
  headRef: string,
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
        TURBO_SCM_HEAD: headRef,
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

function fetchLatestRefSha(refName: string, rootDir: string): string {
  const fetchProc = Bun.spawnSync(
    [
      "git",
      "fetch",
      "--no-tags",
      "--filter=blob:none",
      "origin",
      `refs/heads/${refName}:refs/remotes/origin/${refName}`,
    ],
    { cwd: rootDir, stdout: "pipe", stderr: "pipe" },
  );
  if (fetchProc.exitCode !== 0) {
    throw new Error(
      `git fetch origin ${refName} failed: ${fetchProc.stderr.toString("utf8").trim()}`,
    );
  }
  const revProc = Bun.spawnSync(
    ["git", "rev-parse", `refs/remotes/origin/${refName}`],
    { cwd: rootDir, stdout: "pipe", stderr: "pipe" },
  );
  if (revProc.exitCode !== 0) {
    throw new Error(
      `git rev-parse origin/${refName} failed: ${revProc.stderr.toString("utf8").trim()}`,
    );
  }
  return revProc.stdout.toString("utf8").trim();
}

function isCommitAncestor(
  ancestorSha: string,
  descendantSha: string,
  rootDir: string,
): boolean {
  const proc = Bun.spawnSync(
    ["git", "merge-base", "--is-ancestor", ancestorSha, descendantSha],
    { cwd: rootDir, stdout: "pipe", stderr: "pipe" },
  );
  return proc.exitCode === 0;
}

function readFlag(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1) return undefined;
  return argv[idx + 1];
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  const subcommand = argv[0];

  if (subcommand === "check-fresh") {
    const rest = argv.slice(1);
    const service = DeployServiceSchema.parse(readFlag(rest, "--service"));
    const eventName =
      readFlag(rest, "--event") ?? process.env.GITHUB_EVENT_NAME ?? "push";
    const currentSha = readFlag(rest, "--sha") ?? process.env.GITHUB_SHA ?? "";
    const refName = readFlag(rest, "--ref") ?? "main";
    const githubOutputPath = readFlag(rest, "--github-output");

    let verdict: DeployFreshnessResult;
    if (eventName === "workflow_dispatch") {
      verdict = evaluateDeployFreshness({
        eventName,
        service,
        currentSha,
        latestMainSha: currentSha,
        isCurrentAncestorOfMain: true,
        newerAffectedPackages: [],
        newerChangedFiles: [],
      });
    } else {
      const latestMainSha = fetchLatestRefSha(refName, ROOT);
      const isAncestor =
        currentSha === latestMainSha
          ? true
          : isCommitAncestor(currentSha, latestMainSha, ROOT);
      const shouldCompare = currentSha !== latestMainSha && isAncestor;
      const newerChangedFiles = shouldCompare
        ? readChangedFilesBetween(currentSha, latestMainSha, ROOT)
        : [];
      const hitsRootTrigger = newerChangedFiles.some((file) =>
        ROOT_DEPLOY_ALL_FILES.has(file.replaceAll("\\", "/")),
      );
      const newerAffectedPackages =
        shouldCompare && !hitsRootTrigger
          ? readTurboAffected(currentSha, latestMainSha, ROOT)
          : [];
      verdict = evaluateDeployFreshness({
        eventName,
        service,
        currentSha,
        latestMainSha,
        isCurrentAncestorOfMain: isAncestor,
        newerAffectedPackages,
        newerChangedFiles,
      });
    }

    process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
    if (githubOutputPath !== undefined && githubOutputPath.length > 0) {
      appendFileSync(
        githubOutputPath,
        `deploy=${String(verdict.deploy)}\nreason=${verdict.reason}\n`,
        "utf8",
      );
    }
    process.exit(0);
  }

  const eventName =
    readFlag(argv, "--event") ?? process.env.GITHUB_EVENT_NAME ?? "push";
  const baseSha = readFlag(argv, "--base") ?? "";
  const githubOutputPath = readFlag(argv, "--github-output");

  const useGraph =
    eventName !== "workflow_dispatch" &&
    baseSha.trim().length > 0 &&
    baseSha.trim() !== ZERO_SHA;

  const changedFiles = useGraph
    ? readChangedFilesBetween(baseSha, "HEAD", ROOT)
    : [];
  const affectedPackages = useGraph
    ? readTurboAffected(baseSha, "HEAD", ROOT)
    : [];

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
