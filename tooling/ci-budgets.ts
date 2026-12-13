import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const DEFAULT_BUDGETS_PATH = resolve(ROOT, "tooling/ci/budgets.json");

export interface JobBudgetRule {
  readonly maxSeconds: number;
  readonly floorNote: string;
}

export interface CiBudgetsConfig {
  readonly version: 1;
  readonly jobs: Readonly<Record<string, JobBudgetRule>>;
}

export interface ObservedJobTiming {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly durationSeconds: number;
  readonly runAttempt?: number;
  readonly startedAtMs?: number;
  readonly completedAtMs?: number | null;
}

const TERMINAL_JOB_CONCLUSIONS = new Set([
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
  "stale",
  "startup_failure",
]);

function resolveCompletedJobDurationSeconds(
  job: ObservedJobTiming,
): number | null {
  if (job.status === "completed") {
    return Number.isFinite(job.durationSeconds) && job.durationSeconds >= 0
      ? job.durationSeconds
      : null;
  }
  if (job.status !== "in_progress") {
    return null;
  }
  if (
    job.conclusion === null ||
    !TERMINAL_JOB_CONCLUSIONS.has(job.conclusion)
  ) {
    return null;
  }
  if (
    typeof job.startedAtMs !== "number" ||
    !Number.isFinite(job.startedAtMs) ||
    typeof job.completedAtMs !== "number" ||
    !Number.isFinite(job.completedAtMs) ||
    job.completedAtMs < job.startedAtMs
  ) {
    return null;
  }
  return (job.completedAtMs - job.startedAtMs) / 1000;
}

export interface BudgetCheckRow {
  readonly jobName: string;
  readonly budgetKey: string;
  readonly actualSeconds: number;
  readonly maxSeconds: number;
  readonly ok: boolean;
}

export interface BudgetEvaluation {
  readonly ok: boolean;
  readonly checked: readonly BudgetCheckRow[];
  readonly violations: readonly BudgetCheckRow[];
  readonly skippedJobs: readonly string[];
  readonly missingJobs: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseCiBudgetsConfig(raw: unknown): CiBudgetsConfig {
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.jobs)) {
    throw new Error("Invalid CI budgets config: expected { version: 1, jobs }");
  }
  const jobs: Record<string, JobBudgetRule> = {};
  for (const [key, entry] of Object.entries(raw.jobs)) {
    if (
      !isRecord(entry) ||
      typeof entry.maxSeconds !== "number" ||
      !Number.isFinite(entry.maxSeconds) ||
      entry.maxSeconds <= 0 ||
      typeof entry.floorNote !== "string" ||
      entry.floorNote.length === 0
    ) {
      throw new Error(`Invalid budget rule for job "${key}"`);
    }
    jobs[key] = {
      maxSeconds: entry.maxSeconds,
      floorNote: entry.floorNote,
    };
  }
  return { version: 1, jobs };
}

export function loadCiBudgetsConfig(
  budgetsPath: string = DEFAULT_BUDGETS_PATH,
): CiBudgetsConfig {
  return parseCiBudgetsConfig(JSON.parse(readFileSync(budgetsPath, "utf8")));
}

export function normalizeBudgetJobName(jobName: string): string {
  return jobName.replace(/\s*\([^)]*\)\s*$/, "").trim();
}

export function selectLatestJobAttempts(
  observed: readonly ObservedJobTiming[],
): readonly ObservedJobTiming[] {
  const latestByName = new Map<string, ObservedJobTiming>();
  const order: string[] = [];

  for (const job of observed) {
    const existing = latestByName.get(job.name);
    if (existing === undefined) {
      latestByName.set(job.name, job);
      order.push(job.name);
      continue;
    }
    const existingAttempt = existing.runAttempt ?? 1;
    const nextAttempt = job.runAttempt ?? 1;
    const existingStarted = existing.startedAtMs ?? 0;
    const nextStarted = job.startedAtMs ?? 0;
    if (
      nextAttempt > existingAttempt ||
      (nextAttempt === existingAttempt && nextStarted >= existingStarted)
    ) {
      latestByName.set(job.name, job);
    }
  }

  const deduped: ObservedJobTiming[] = [];
  for (const name of order) {
    const entry = latestByName.get(name);
    if (entry !== undefined) {
      deduped.push(entry);
    }
  }
  return deduped;
}

export function evaluateCiBudgets(
  observed: readonly ObservedJobTiming[],
  config: CiBudgetsConfig,
): BudgetEvaluation {
  const checked: BudgetCheckRow[] = [];
  const violations: BudgetCheckRow[] = [];
  const skippedJobs: string[] = [];
  const seenBudgetKeys = new Set<string>();
  const incompleteBudgetKeys = new Set<string>();

  for (const job of selectLatestJobAttempts(observed)) {
    const budgetKey = normalizeBudgetJobName(job.name);
    const rule = config.jobs[budgetKey];
    const durationSeconds = resolveCompletedJobDurationSeconds(job);
    if (durationSeconds === null) {
      skippedJobs.push(job.name);
      if (rule !== undefined) {
        incompleteBudgetKeys.add(budgetKey);
      }
      continue;
    }
    if (job.conclusion === "skipped") {
      skippedJobs.push(job.name);
      if (rule !== undefined) {
        seenBudgetKeys.add(budgetKey);
      }
      continue;
    }
    if (rule === undefined) {
      continue;
    }
    seenBudgetKeys.add(budgetKey);
    const row: BudgetCheckRow = {
      jobName: job.name,
      budgetKey,
      actualSeconds: Math.round(durationSeconds * 10) / 10,
      maxSeconds: rule.maxSeconds,
      ok: durationSeconds <= rule.maxSeconds,
    };
    checked.push(row);
    if (!row.ok) {
      violations.push(row);
    }
  }

  const missingJobs = Object.keys(config.jobs).filter(
    (key) => !seenBudgetKeys.has(key) || incompleteBudgetKeys.has(key),
  );

  return {
    ok: violations.length === 0 && missingJobs.length === 0,
    checked,
    violations,
    skippedJobs,
    missingJobs,
  };
}

export function parseGitHubJobsPayload(
  raw: unknown,
): readonly ObservedJobTiming[] {
  if (!isRecord(raw) || !Array.isArray(raw.jobs)) {
    throw new Error("Invalid GitHub Actions jobs payload");
  }
  const out: ObservedJobTiming[] = [];
  for (const entry of raw.jobs) {
    if (!isRecord(entry) || typeof entry.name !== "string") continue;
    const status = typeof entry.status === "string" ? entry.status : "unknown";
    const conclusion =
      typeof entry.conclusion === "string" ? entry.conclusion : null;
    const startedAt =
      typeof entry.started_at === "string" ? Date.parse(entry.started_at) : NaN;
    const completedAt =
      typeof entry.completed_at === "string"
        ? Date.parse(entry.completed_at)
        : NaN;
    const hasValidTiming =
      Number.isFinite(startedAt) &&
      Number.isFinite(completedAt) &&
      completedAt >= startedAt;
    const durationSeconds = hasValidTiming
      ? (completedAt - startedAt) / 1000
      : 0;
    const runAttempt =
      typeof entry.run_attempt === "number" &&
      Number.isFinite(entry.run_attempt)
        ? entry.run_attempt
        : 1;
    out.push({
      name: entry.name,
      status,
      conclusion,
      durationSeconds,
      runAttempt,
      ...(Number.isFinite(startedAt) ? { startedAtMs: startedAt } : {}),
      completedAtMs: Number.isFinite(completedAt) ? completedAt : null,
    });
  }
  return out;
}

export function buildWorkflowJobsUrl(repo: string, runId: string): string {
  return `https://api.github.com/repos/${repo}/actions/runs/${runId}/jobs?filter=all&per_page=100`;
}

export function parseNextLinkUrl(
  linkHeader: string | null,
): string | undefined {
  if (linkHeader === null || linkHeader.length === 0) return undefined;
  for (const segment of linkHeader.split(",")) {
    const match = segment.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (match?.[1] !== undefined) {
      return match[1];
    }
  }
  return undefined;
}

async function fetchWorkflowRunJobs(
  repo: string,
  runId: string,
  token: string,
): Promise<readonly ObservedJobTiming[]> {
  const allJobs: ObservedJobTiming[] = [];
  let nextUrl: string | undefined = buildWorkflowJobsUrl(repo, runId);

  while (nextUrl !== undefined) {
    const response = await fetch(nextUrl, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
    });
    if (!response.ok) {
      throw new Error(
        `Failed to fetch workflow jobs (${String(response.status)}): ${await response.text()}`,
      );
    }
    allJobs.push(...parseGitHubJobsPayload(await response.json()));
    nextUrl = parseNextLinkUrl(response.headers.get("link"));
  }

  return allJobs;
}

function readFlag(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1) return undefined;
  return argv[idx + 1];
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  const repo = readFlag(argv, "--repo") ?? process.env.GITHUB_REPOSITORY ?? "";
  const runId = readFlag(argv, "--run-id") ?? process.env.GITHUB_RUN_ID ?? "";
  const budgetsPath = readFlag(argv, "--budgets") ?? DEFAULT_BUDGETS_PATH;
  const token = process.env.GITHUB_TOKEN ?? "";

  if (repo.length === 0 || runId.length === 0 || token.length === 0) {
    process.stderr.write(
      "GITHUB_REPOSITORY, GITHUB_RUN_ID, and GITHUB_TOKEN are required.\n",
    );
    process.exit(2);
  }

  const config = loadCiBudgetsConfig(budgetsPath);
  const jobs = await fetchWorkflowRunJobs(repo, runId, token);
  const verdict = evaluateCiBudgets(jobs, config);

  for (const row of verdict.checked) {
    const marker = row.ok ? "PASS" : "FAIL";
    process.stdout.write(
      `[${marker}] ${row.jobName}: ${String(row.actualSeconds)}s / ${String(row.maxSeconds)}s\n`,
    );
  }
  if (verdict.skippedJobs.length > 0) {
    process.stdout.write(`Skipped jobs: ${verdict.skippedJobs.join(", ")}\n`);
  }

  if (verdict.checked.length === 0) {
    process.stderr.write(
      "No completed jobs matched tooling/ci/budgets.json.\n",
    );
    process.exit(1);
  }

  if (!verdict.ok) {
    for (const v of verdict.violations) {
      process.stderr.write(
        `BUDGET EXCEEDED: ${v.jobName} took ${String(v.actualSeconds)}s (budget ${String(v.maxSeconds)}s)\n`,
      );
    }
    for (const missing of verdict.missingJobs) {
      process.stderr.write(
        `MISSING BUDGETED JOB: ${missing} did not complete in this workflow run\n`,
      );
    }
    process.exit(1);
  }
}
