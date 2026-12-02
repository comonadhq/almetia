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

export interface NewerDeployRecord {
  readonly runNumber: number;
  readonly headSha: string;
  readonly isCurrentAncestorOfRunHead: boolean;
  readonly jobStatus: string;
  readonly jobConclusion: string | null;
}

export interface DeployFreshnessInput {
  readonly eventName: string;
  readonly service: DeployServiceName;
  readonly currentRunNumber: number;
  readonly currentSha: string;
  readonly latestMainSha: string;
  readonly isCurrentAncestorOfMain: boolean;
  readonly newerRuns: readonly NewerDeployRecord[];
}

export interface DeployFreshnessResult {
  readonly deploy: boolean;
  readonly reason: string;
}

const DeployServiceSchema = z.enum(["api", "web", "app", "docs", "tasks"]);

const WorkflowRunsResponseSchema = z.object({
  workflow_runs: z.array(
    z.object({
      id: z.number(),
      run_number: z.number(),
      head_sha: z.string(),
      created_at: z.string().optional(),
      updated_at: z.string().optional(),
    }),
  ),
});

const WorkflowJobsResponseSchema = z.object({
  jobs: z.array(
    z.object({
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      run_attempt: z.number().optional(),
      started_at: z.string().nullable().optional(),
      completed_at: z.string().nullable().optional(),
      steps: z
        .array(
          z.object({
            name: z.string(),
            status: z.string(),
            conclusion: z.string().nullable(),
            completed_at: z.string().nullable().optional(),
          }),
        )
        .optional(),
    }),
  ),
});

export interface ServiceBaselineInput {
  readonly baseSha: string | undefined;
  readonly isBaseAncestorOfHead: boolean;
  readonly affectedPackages: readonly string[];
  readonly changedFiles: readonly string[];
}

export function evaluatePerServiceDeployTargets(options: {
  readonly eventName: string;
  readonly baselines: Readonly<Record<DeployServiceName, ServiceBaselineInput>>;
}): DeployTargets {
  const resolveService = (service: DeployServiceName): boolean => {
    if (options.eventName === "workflow_dispatch") {
      return true;
    }
    const baseline = options.baselines[service];
    const trimmedBase = baseline.baseSha?.trim() ?? "";
    if (
      trimmedBase.length === 0 ||
      trimmedBase === ZERO_SHA ||
      !baseline.isBaseAncestorOfHead
    ) {
      return true;
    }
    return evaluateDeployTargets({
      eventName: options.eventName,
      baseSha: trimmedBase,
      affectedPackages: baseline.affectedPackages,
      changedFiles: baseline.changedFiles,
    })[service];
  };

  return {
    api: resolveService("api"),
    web: resolveService("web"),
    app: resolveService("app"),
    docs: resolveService("docs"),
    tasks: resolveService("tasks"),
  };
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

export function evaluateDeployFreshness(
  input: DeployFreshnessInput,
): DeployFreshnessResult {
  if (input.eventName === "workflow_dispatch") {
    return { deploy: true, reason: "manual-dispatch" };
  }
  const current = input.currentSha.trim();
  const latest = input.latestMainSha.trim();
  if (
    current.length > 0 &&
    latest.length > 0 &&
    current !== latest &&
    !input.isCurrentAncestorOfMain
  ) {
    return { deploy: false, reason: "current-not-ancestor-of-main" };
  }
  let newestSuccessful: NewerDeployRecord | undefined;
  for (const run of input.newerRuns) {
    if (
      run.runNumber > input.currentRunNumber &&
      run.isCurrentAncestorOfRunHead &&
      run.jobStatus === "completed" &&
      run.jobConclusion === "success"
    ) {
      if (
        newestSuccessful === undefined ||
        run.runNumber > newestSuccessful.runNumber
      ) {
        newestSuccessful = run;
      }
    }
  }
  if (newestSuccessful !== undefined) {
    return {
      deploy: false,
      reason: `already-deployed-${input.service}-by-run-${String(newestSuccessful.runNumber)}-${newestSuccessful.headSha.slice(0, 12)}`,
    };
  }
  return {
    deploy: true,
    reason: `no-newer-successful-${input.service}-deploy`,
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

export interface RevertedCommitRange {
  readonly parentSha: string;
  readonly sha: string;
}

export interface RevertedHistorySummary {
  readonly revertedFiles: readonly string[];
  readonly commitRanges: readonly RevertedCommitRange[];
}

const COMMIT_MARKER = "__COMMIT__:";

export function findRevertedCommitRanges(
  historyLog: string,
  netChangedFiles: readonly string[],
): RevertedHistorySummary {
  const netSet = new Set(netChangedFiles.map((f) => f.replaceAll("\\", "/")));
  const commits: {
    readonly sha: string;
    readonly parentSha: string | undefined;
    readonly files: Set<string>;
  }[] = [];
  let current:
    | {
        readonly sha: string;
        readonly parentSha: string | undefined;
        readonly files: Set<string>;
      }
    | undefined;

  for (const rawLine of historyLog.split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (line.startsWith(COMMIT_MARKER)) {
      const parts = line.slice(COMMIT_MARKER.length).trim().split(/\s+/);
      const sha = parts[0] ?? "";
      const parentSha = parts[1];
      if (sha.length > 0) {
        current = { sha, parentSha, files: new Set() };
        commits.push(current);
      }
      continue;
    }
    if (current !== undefined) {
      current.files.add(line.replaceAll("\\", "/"));
    }
  }

  const revertedSet = new Set<string>();
  for (const commit of commits) {
    for (const file of commit.files) {
      if (!netSet.has(file)) {
        revertedSet.add(file);
      }
    }
  }

  if (revertedSet.size === 0) {
    return { revertedFiles: [], commitRanges: [] };
  }

  const uncovered = new Set(revertedSet);
  const commitRanges: RevertedCommitRange[] = [];
  for (const commit of commits) {
    if (uncovered.size === 0) break;
    if (commit.parentSha === undefined || commit.parentSha.length === 0) {
      continue;
    }
    let coversNew = false;
    for (const file of commit.files) {
      if (uncovered.has(file)) {
        coversNew = true;
        break;
      }
    }
    if (!coversNew) continue;
    commitRanges.push({ parentSha: commit.parentSha, sha: commit.sha });
    for (const file of commit.files) {
      uncovered.delete(file);
    }
  }

  return {
    revertedFiles: [...revertedSet].sort(),
    commitRanges,
  };
}

function readChangedFilesBetween(
  baseSha: string,
  headRef: string,
  rootDir: string,
): readonly string[] {
  const proc = Bun.spawnSync(
    [
      "git",
      "-c",
      "core.quotepath=false",
      "diff",
      "--name-only",
      "--no-renames",
      `${baseSha}...${headRef}`,
    ],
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

function readHistoryLogBetween(
  baseSha: string,
  headRef: string,
  rootDir: string,
): string {
  const proc = Bun.spawnSync(
    [
      "git",
      "-c",
      "core.quotepath=false",
      "log",
      `--format=${COMMIT_MARKER}%H %P`,
      "--name-only",
      "--no-renames",
      "--first-parent",
      "--diff-merges=first-parent",
      `${baseSha}..${headRef}`,
    ],
    { cwd: rootDir, stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) {
    throw new Error(
      `git log ${baseSha}..${headRef} failed: ${proc.stderr.toString("utf8").trim()}`,
    );
  }
  return proc.stdout.toString("utf8");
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

export function collectBaselineChanges(
  baseSha: string,
  headRef: string,
  rootDir: string,
  readAffected: (
    base: string,
    head: string,
    dir: string,
  ) => readonly string[] = readTurboAffected,
): {
  readonly changedFiles: readonly string[];
  readonly affectedPackages: readonly string[];
} {
  const netChangedFiles = readChangedFilesBetween(baseSha, headRef, rootDir);
  const historyLog = readHistoryLogBetween(baseSha, headRef, rootDir);
  const reverted = findRevertedCommitRanges(historyLog, netChangedFiles);
  const changedFiles =
    reverted.revertedFiles.length === 0
      ? netChangedFiles
      : [...new Set([...netChangedFiles, ...reverted.revertedFiles])];
  const hitsRootTrigger = changedFiles.some((file) =>
    ROOT_DEPLOY_ALL_FILES.has(file.replaceAll("\\", "/")),
  );
  if (hitsRootTrigger) {
    return { changedFiles, affectedPackages: [] };
  }
  const affected = new Set<string>(readAffected(baseSha, headRef, rootDir));
  for (const range of reverted.commitRanges) {
    for (const pkg of readAffected(range.parentSha, range.sha, rootDir)) {
      affected.add(pkg);
    }
  }
  return { changedFiles, affectedPackages: [...affected] };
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
  if (proc.exitCode === 0) return true;
  const checkObj = Bun.spawnSync(
    ["git", "cat-file", "-e", `${descendantSha}^{commit}`],
    { cwd: rootDir, stdout: "pipe", stderr: "pipe" },
  );
  if (checkObj.exitCode !== 0) {
    const fetchObj = Bun.spawnSync(
      [
        "git",
        "fetch",
        "--no-tags",
        "--filter=blob:none",
        "origin",
        descendantSha,
      ],
      { cwd: rootDir, stdout: "pipe", stderr: "pipe" },
    );
    if (fetchObj.exitCode === 0) {
      const retry = Bun.spawnSync(
        ["git", "merge-base", "--is-ancestor", ancestorSha, descendantSha],
        { cwd: rootDir, stdout: "pipe", stderr: "pipe" },
      );
      return retry.exitCode === 0;
    }
  }
  return false;
}

function parseNextLinkHeader(linkHeader: string | null): string | undefined {
  if (linkHeader === null || linkHeader.length === 0) return undefined;
  for (const segment of linkHeader.split(",")) {
    const match = segment.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (match?.[1] !== undefined) {
      return match[1];
    }
  }
  return undefined;
}

async function fetchGitHubJson(
  url: string,
  token: string,
): Promise<{
  readonly body: unknown;
  readonly linkHeader: string | null;
}> {
  const response = await fetch(url, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
    },
  });
  if (!response.ok) {
    throw new Error(
      `GitHub API request failed (${String(response.status)}) for ${url}: ${await response.text()}`,
    );
  }
  return {
    body: await response.json(),
    linkHeader: response.headers.get("link"),
  };
}

export interface WorkflowRunSummary {
  readonly id: number;
  readonly run_number: number;
  readonly head_sha: string;
}

export function filterNewerRunsPage(
  runs: readonly WorkflowRunSummary[],
  currentRunNumber: number,
): {
  readonly newerRuns: readonly WorkflowRunSummary[];
  readonly reachedCurrentRun: boolean;
} {
  const newerRuns: WorkflowRunSummary[] = [];
  let reachedCurrentRun = false;
  for (const run of runs) {
    if (run.run_number > currentRunNumber) {
      newerRuns.push(run);
    } else {
      reachedCurrentRun = true;
    }
  }
  newerRuns.sort((a, b) => b.run_number - a.run_number);
  return { newerRuns, reachedCurrentRun };
}

export interface WorkflowJobStepSummary {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly completed_at?: string | null | undefined;
}

export interface WorkflowJobSummary {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly run_attempt?: number | undefined;
  readonly started_at?: string | null | undefined;
  readonly completed_at?: string | null | undefined;
  readonly steps?: readonly WorkflowJobStepSummary[] | undefined;
}

export interface DeployPublicationRecord {
  readonly publishedAtMs: number;
  readonly attempt: number;
}

export interface PublishedBaselineCandidate {
  readonly runNumber: number;
  readonly headSha: string;
  readonly publishedAtMs: number;
}

function parseIsoMs(value: string | null | undefined): number {
  if (typeof value !== "string" || value.length === 0) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function resolveEffectiveDeployOutcome(job: WorkflowJobSummary): {
  readonly status: string;
  readonly conclusion: string | null;
  readonly publishedAtMs: number;
} {
  const deployStep = job.steps?.find((step) => step.name.startsWith("Deploy "));
  if (deployStep !== undefined) {
    if (
      deployStep.status === "completed" &&
      deployStep.conclusion === "success"
    ) {
      const publishedAtMs =
        parseIsoMs(deployStep.completed_at) ||
        parseIsoMs(job.completed_at) ||
        parseIsoMs(job.started_at);
      return { status: "completed", conclusion: "success", publishedAtMs };
    }
    if (job.status === "completed" && job.conclusion === "success") {
      return {
        status: "completed",
        conclusion: deployStep.conclusion ?? "skipped",
        publishedAtMs: 0,
      };
    }
  }
  const publishedAtMs =
    job.status === "completed" && job.conclusion === "success"
      ? parseIsoMs(job.completed_at) || parseIsoMs(job.started_at)
      : 0;
  return { status: job.status, conclusion: job.conclusion, publishedAtMs };
}

export function selectDeployPublication(
  jobs: readonly WorkflowJobSummary[],
  targetJobName: string,
): DeployPublicationRecord | undefined {
  let latestPublished: DeployPublicationRecord | undefined;

  for (const job of jobs) {
    if (job.name !== targetJobName) continue;
    const effective = resolveEffectiveDeployOutcome(job);
    if (
      effective.status !== "completed" ||
      effective.conclusion !== "success"
    ) {
      continue;
    }
    const attempt = job.run_attempt ?? 1;
    if (
      latestPublished === undefined ||
      effective.publishedAtMs > latestPublished.publishedAtMs ||
      (effective.publishedAtMs === latestPublished.publishedAtMs &&
        attempt > latestPublished.attempt)
    ) {
      latestPublished = {
        publishedAtMs: effective.publishedAtMs,
        attempt,
      };
    }
  }

  return latestPublished;
}

export function selectLatestPublishedBaseline(
  candidates: readonly PublishedBaselineCandidate[],
): PublishedBaselineCandidate | undefined {
  let best: PublishedBaselineCandidate | undefined;
  for (const candidate of candidates) {
    if (
      best === undefined ||
      candidate.publishedAtMs > best.publishedAtMs ||
      (candidate.publishedAtMs === best.publishedAtMs &&
        candidate.runNumber > best.runNumber)
    ) {
      best = candidate;
    }
  }
  return best;
}

export function selectDeployJobOutcome(
  jobs: readonly WorkflowJobSummary[],
  targetJobName: string,
): { readonly status: string; readonly conclusion: string | null } | undefined {
  if (selectDeployPublication(jobs, targetJobName) !== undefined) {
    return { status: "completed", conclusion: "success" };
  }

  let latest:
    | {
        readonly status: string;
        readonly conclusion: string | null;
        readonly attempt: number;
        readonly startedMs: number;
      }
    | undefined;

  for (const job of jobs) {
    if (job.name !== targetJobName) continue;
    const effective = resolveEffectiveDeployOutcome(job);
    const attempt = job.run_attempt ?? 1;
    const startedMs = parseIsoMs(job.started_at);
    if (
      latest === undefined ||
      attempt > latest.attempt ||
      (attempt === latest.attempt && startedMs >= latest.startedMs)
    ) {
      latest = {
        status: effective.status,
        conclusion: effective.conclusion,
        attempt,
        startedMs,
      };
    }
  }

  return latest === undefined
    ? undefined
    : { status: latest.status, conclusion: latest.conclusion };
}

export function buildProductionRunsUrl(repo: string, refName: string): string {
  return `https://api.github.com/repos/${repo}/actions/workflows/production.yml/runs?branch=${encodeURIComponent(refName)}&per_page=100`;
}

async function fetchRunJobs(
  repo: string,
  runId: number,
  token: string,
): Promise<readonly WorkflowJobSummary[]> {
  let nextUrl: string | undefined =
    `https://api.github.com/repos/${repo}/actions/runs/${String(runId)}/jobs?filter=all&per_page=100`;
  const runJobs: WorkflowJobSummary[] = [];

  while (nextUrl !== undefined) {
    const jobsRes = await fetchGitHubJson(nextUrl, token);
    const jobsPayload = WorkflowJobsResponseSchema.parse(jobsRes.body);
    runJobs.push(...jobsPayload.jobs);
    nextUrl = parseNextLinkHeader(jobsRes.linkHeader);
  }

  return runJobs;
}

const ALL_DEPLOY_SERVICES: readonly DeployServiceName[] = [
  "api",
  "web",
  "app",
  "docs",
  "tasks",
];

const RERUN_LOOKBACK_MS = 35 * 24 * 60 * 60 * 1000;

async function findLastDeployedServiceShas(options: {
  readonly repo: string;
  readonly token: string;
  readonly refName: string;
  readonly currentRunNumber: number;
}): Promise<Readonly<Record<DeployServiceName, string | undefined>>> {
  const best: Record<
    DeployServiceName,
    PublishedBaselineCandidate | undefined
  > = {
    api: undefined,
    web: undefined,
    app: undefined,
    docs: undefined,
    tasks: undefined,
  };

  let nextRunsUrl: string | undefined = buildProductionRunsUrl(
    options.repo,
    options.refName,
  );
  let newestSeenMs = 0;

  while (nextRunsUrl !== undefined) {
    const runsRes = await fetchGitHubJson(nextRunsUrl, options.token);
    const runsPayload = WorkflowRunsResponseSchema.parse(runsRes.body);
    let oldestPageCreatedMs = Number.POSITIVE_INFINITY;

    const olderRuns = runsPayload.workflow_runs
      .filter((run) => {
        const updatedMs = parseIsoMs(run.updated_at);
        const createdMs = parseIsoMs(run.created_at);
        if (updatedMs > newestSeenMs) newestSeenMs = updatedMs;
        if (createdMs > newestSeenMs) newestSeenMs = createdMs;
        if (createdMs > 0 && createdMs < oldestPageCreatedMs) {
          oldestPageCreatedMs = createdMs;
        }
        return run.run_number < options.currentRunNumber;
      })
      .sort((a, b) => b.run_number - a.run_number);

    for (const run of olderRuns) {
      const allFound = ALL_DEPLOY_SERVICES.every(
        (service) => best[service] !== undefined,
      );
      let minBestPublishedMs = Number.POSITIVE_INFINITY;
      if (allFound) {
        for (const service of ALL_DEPLOY_SERVICES) {
          const entry = best[service];
          if (entry !== undefined && entry.publishedAtMs < minBestPublishedMs) {
            minBestPublishedMs = entry.publishedAtMs;
          }
        }
      }
      const runUpdatedMs = parseIsoMs(run.updated_at);
      if (
        allFound &&
        minBestPublishedMs > 0 &&
        runUpdatedMs > 0 &&
        runUpdatedMs < minBestPublishedMs
      ) {
        continue;
      }

      const runJobs = await fetchRunJobs(options.repo, run.id, options.token);
      for (const service of ALL_DEPLOY_SERVICES) {
        const publication = selectDeployPublication(
          runJobs,
          `deploy-${service}`,
        );
        if (publication === undefined) continue;
        const candidate: PublishedBaselineCandidate = {
          runNumber: run.run_number,
          headSha: run.head_sha,
          publishedAtMs: publication.publishedAtMs,
        };
        const currentBest = best[service];
        best[service] =
          currentBest === undefined
            ? candidate
            : selectLatestPublishedBaseline([currentBest, candidate]);
      }
    }

    const allFoundAfterPage = ALL_DEPLOY_SERVICES.every(
      (service) => best[service] !== undefined,
    );
    if (
      allFoundAfterPage &&
      newestSeenMs > 0 &&
      Number.isFinite(oldestPageCreatedMs) &&
      newestSeenMs - oldestPageCreatedMs > RERUN_LOOKBACK_MS
    ) {
      break;
    }

    nextRunsUrl = parseNextLinkHeader(runsRes.linkHeader);
  }

  return {
    api: best.api?.headSha,
    web: best.web?.headSha,
    app: best.app?.headSha,
    docs: best.docs?.headSha,
    tasks: best.tasks?.headSha,
  };
}

async function fetchNewerDeployRecords(options: {
  readonly repo: string;
  readonly token: string;
  readonly refName: string;
  readonly service: DeployServiceName;
  readonly currentRunNumber: number;
  readonly currentSha: string;
  readonly rootDir: string;
}): Promise<readonly NewerDeployRecord[]> {
  let nextRunsUrl: string | undefined = buildProductionRunsUrl(
    options.repo,
    options.refName,
  );
  const targetJobName = `deploy-${options.service}`;
  const records: NewerDeployRecord[] = [];

  while (nextRunsUrl !== undefined) {
    const runsRes = await fetchGitHubJson(nextRunsUrl, options.token);
    const runsPayload = WorkflowRunsResponseSchema.parse(runsRes.body);
    const { newerRuns, reachedCurrentRun } = filterNewerRunsPage(
      runsPayload.workflow_runs,
      options.currentRunNumber,
    );

    for (const run of newerRuns) {
      const runJobs = await fetchRunJobs(options.repo, run.id, options.token);
      const outcome = selectDeployJobOutcome(runJobs, targetJobName);
      if (outcome === undefined) continue;
      const isAncestor = isCommitAncestor(
        options.currentSha,
        run.head_sha,
        options.rootDir,
      );
      records.push({
        runNumber: run.run_number,
        headSha: run.head_sha,
        isCurrentAncestorOfRunHead: isAncestor,
        jobStatus: outcome.status,
        jobConclusion: outcome.conclusion,
      });
      if (
        isAncestor &&
        outcome.status === "completed" &&
        outcome.conclusion === "success"
      ) {
        return records;
      }
    }

    if (reachedCurrentRun) {
      break;
    }
    nextRunsUrl = parseNextLinkHeader(runsRes.linkHeader);
  }

  return records;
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
    const runNumberRaw =
      readFlag(rest, "--run-number") ?? process.env.GITHUB_RUN_NUMBER ?? "0";
    const currentRunNumber = Number.parseInt(runNumberRaw, 10);
    const refName = readFlag(rest, "--ref") ?? "main";
    const repo =
      readFlag(rest, "--repo") ?? process.env.GITHUB_REPOSITORY ?? "";
    const token = process.env.GITHUB_TOKEN ?? "";
    const githubOutputPath = readFlag(rest, "--github-output");

    let verdict: DeployFreshnessResult;
    if (eventName === "workflow_dispatch") {
      verdict = evaluateDeployFreshness({
        eventName,
        service,
        currentRunNumber,
        currentSha,
        latestMainSha: currentSha,
        isCurrentAncestorOfMain: true,
        newerRuns: [],
      });
    } else {
      if (
        repo.length === 0 ||
        token.length === 0 ||
        !Number.isFinite(currentRunNumber)
      ) {
        throw new Error(
          "GITHUB_REPOSITORY, GITHUB_TOKEN, and --run-number are required for check-fresh",
        );
      }
      const latestMainSha = fetchLatestRefSha(refName, ROOT);
      const isAncestor =
        currentSha === latestMainSha
          ? true
          : isCommitAncestor(currentSha, latestMainSha, ROOT);
      const newerRuns = isAncestor
        ? await fetchNewerDeployRecords({
            repo,
            token,
            refName,
            service,
            currentRunNumber,
            currentSha,
            rootDir: ROOT,
          })
        : [];
      verdict = evaluateDeployFreshness({
        eventName,
        service,
        currentRunNumber,
        currentSha,
        latestMainSha,
        isCurrentAncestorOfMain: isAncestor,
        newerRuns,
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
  const currentSha =
    readFlag(argv, "--sha") ?? process.env.GITHUB_SHA ?? "HEAD";
  const runNumberRaw =
    readFlag(argv, "--run-number") ?? process.env.GITHUB_RUN_NUMBER ?? "";
  const currentRunNumber = Number.parseInt(runNumberRaw, 10);
  const refName = readFlag(argv, "--ref") ?? "main";
  const repo = readFlag(argv, "--repo") ?? process.env.GITHUB_REPOSITORY ?? "";
  const token = process.env.GITHUB_TOKEN ?? "";
  const githubOutputPath = readFlag(argv, "--github-output");

  let targets: DeployTargets;
  if (
    eventName !== "workflow_dispatch" &&
    repo.length > 0 &&
    token.length > 0 &&
    Number.isFinite(currentRunNumber) &&
    currentRunNumber > 0
  ) {
    const serviceBaseShas = await findLastDeployedServiceShas({
      repo,
      token,
      refName,
      currentRunNumber,
    });
    const diffCache = new Map<
      string,
      {
        readonly changedFiles: readonly string[];
        readonly affectedPackages: readonly string[];
      }
    >();
    const buildBaseline = (
      service: DeployServiceName,
    ): ServiceBaselineInput => {
      const svcBase = serviceBaseShas[service];
      if (
        svcBase === undefined ||
        !isCommitAncestor(svcBase, currentSha, ROOT)
      ) {
        return {
          baseSha: svcBase,
          isBaseAncestorOfHead: false,
          affectedPackages: [],
          changedFiles: [],
        };
      }
      let cached = diffCache.get(svcBase);
      if (cached === undefined) {
        cached = collectBaselineChanges(svcBase, "HEAD", ROOT);
        diffCache.set(svcBase, cached);
      }
      return {
        baseSha: svcBase,
        isBaseAncestorOfHead: true,
        affectedPackages: cached.affectedPackages,
        changedFiles: cached.changedFiles,
      };
    };

    targets = evaluatePerServiceDeployTargets({
      eventName,
      baselines: {
        api: buildBaseline("api"),
        web: buildBaseline("web"),
        app: buildBaseline("app"),
        docs: buildBaseline("docs"),
        tasks: buildBaseline("tasks"),
      },
    });
  } else {
    const useGraph =
      eventName !== "workflow_dispatch" &&
      baseSha.trim().length > 0 &&
      baseSha.trim() !== ZERO_SHA;

    const baseline = useGraph
      ? collectBaselineChanges(baseSha, "HEAD", ROOT)
      : { changedFiles: [], affectedPackages: [] };

    targets = evaluateDeployTargets({
      eventName,
      baseSha,
      affectedPackages: baseline.affectedPackages,
      changedFiles: baseline.changedFiles,
    });
  }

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
