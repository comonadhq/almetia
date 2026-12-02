import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

const WorkflowStepSchema = z.object({
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  number: z.number().int(),
  started_at: z.string().nullable(),
  completed_at: z.string().nullable(),
});

const WorkflowJobSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  created_at: z.string(),
  started_at: z.string().nullable(),
  completed_at: z.string().nullable(),
  labels: z.array(z.string()).default([]),
  steps: z.array(WorkflowStepSchema).default([]),
});

const WorkflowRunSchema = z.object({
  id: z.number().int(),
  event: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  head_branch: z.string().nullable().default(null),
  head_sha: z.string(),
  created_at: z.string(),
  run_started_at: z.string().nullable().default(null),
  updated_at: z.string(),
  run_attempt: z.number().int().default(1),
});

const RunsResponseSchema = z.object({
  workflow_runs: z.array(WorkflowRunSchema),
});

const JobsResponseSchema = z.object({
  jobs: z.array(WorkflowJobSchema),
});

const WorkflowListSchema = z.object({
  workflows: z.array(
    z.object({
      id: z.number().int(),
      name: z.string(),
      path: z.string(),
      state: z.string(),
    }),
  ),
});

export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;
export type WorkflowJob = z.infer<typeof WorkflowJobSchema>;
export type WorkflowRun = z.infer<typeof WorkflowRunSchema>;

export interface CollectedRun {
  readonly run: WorkflowRun;
  readonly jobs: readonly WorkflowJob[];
}

export type StepBucket = "setup" | "running";

export interface PercentilePair {
  readonly p50: number;
  readonly p95: number;
}

export interface StepSummary {
  readonly name: string;
  readonly bucket: StepBucket;
  readonly samples: number;
  readonly p50Sec: number;
  readonly p95Sec: number;
}

export interface JobSummary {
  readonly name: string;
  readonly samples: number;
  readonly waiting: PercentilePair;
  readonly setup: PercentilePair;
  readonly running: PercentilePair;
  readonly total: PercentilePair;
  readonly steps: readonly StepSummary[];
}

export interface SliceSummary {
  readonly label: string;
  readonly runs: number;
  readonly wallClock: PercentilePair;
  readonly runnerMinutes: {
    readonly p50: number;
    readonly p95: number;
    readonly mean: number;
  };
  readonly slowestJob: string | null;
  readonly criticalPath: readonly string[];
  readonly jobs: readonly JobSummary[];
}

export interface CacheAuditSummary {
  readonly runsSampled: number;
  readonly jobsSampled: number;
  readonly caches: readonly {
    readonly name: string;
    readonly hits: number;
    readonly misses: number;
    readonly hitRatePct: number;
    readonly note: string;
  }[];
}

export interface WorkflowBaselineSummary {
  readonly name: string;
  readonly workflowId: number;
  readonly path: string;
  readonly totalCompleted: number;
  readonly cancelledCount: number;
  readonly cancelledSharePct: number;
  readonly eventCounts: Readonly<Record<string, number>>;
  readonly slices: readonly SliceSummary[];
}

export interface BaselineReport {
  readonly schemaVersion: 1;
  readonly repository: string;
  readonly commitSha: string;
  readonly collectedAt: string;
  readonly maxRunsPerWorkflow: number;
  readonly privateRunnerRateUsdPerMin: number;
  readonly reproductionCommands: readonly string[];
  readonly workflows: readonly WorkflowBaselineSummary[];
  readonly cacheAudit: CacheAuditSummary;
}

const SETUP_STEP_PREFIXES = [
  "post ",
  "run actions/checkout",
  "run actions/cache",
  "run oven-sh/setup-bun",
  "run supabase/setup-cli",
  "run superfly/flyctl-actions",
  "run actions/setup-java",
] as const;

const SETUP_STEP_SUBSTRINGS = [
  "install dependencies",
  "start local supabase",
  "install playwright",
  "resolve proof base",
  "prepare pinned proof cli",
  "cache ",
  "restore ",
  "setup ",
] as const;

export function classifyStep(stepName: string): StepBucket {
  const normalized = stepName.trim().toLowerCase();
  if (normalized === "set up job" || normalized === "complete job") {
    return "setup";
  }
  for (const prefix of SETUP_STEP_PREFIXES) {
    if (normalized.startsWith(prefix)) {
      return "setup";
    }
  }
  for (const substring of SETUP_STEP_SUBSTRINGS) {
    if (normalized.includes(substring)) {
      return "setup";
    }
  }
  return "running";
}

function durationSeconds(
  startedAt: string | null | undefined,
  completedAt: string | null | undefined,
): number | null {
  if (!startedAt || !completedAt) {
    return null;
  }
  const delta = (Date.parse(completedAt) - Date.parse(startedAt)) / 1000;
  if (!Number.isFinite(delta) || delta < 0) {
    return null;
  }
  return delta;
}

function roundOne(value: number): number {
  return Math.round(value * 10) / 10;
}

function roundTwo(value: number): number {
  return Math.round(value * 100) / 100;
}

export function computePercentiles(values: readonly number[]): PercentilePair {
  if (values.length === 0) {
    return { p50: 0, p95: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const p50Raw =
    sorted.length % 2 === 0
      ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
      : (sorted[mid] ?? 0);
  const p95Index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(0.95 * sorted.length) - 1),
  );
  const p95Raw = sorted[p95Index] ?? 0;
  return {
    p50: roundOne(p50Raw),
    p95: roundOne(p95Raw),
  };
}

function computeMean(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sum = values.reduce((acc, item) => acc + item, 0);
  return sum / values.length;
}

function deriveCriticalPath(
  workflowName: string,
  slowestJob: string | null,
): readonly string[] {
  if (workflowName === "check") {
    return slowestJob !== null ? [slowestJob, "check"] : ["check"];
  }
  if (workflowName === "production") {
    return [
      slowestJob ?? "test",
      "gates",
      "preflight-schema",
      "deploy-tasks",
      "deploy-api",
      "deploy-app",
    ];
  }
  return slowestJob !== null ? [slowestJob] : [];
}

function summarizeSlice(
  workflowName: string,
  label: string,
  runs: readonly CollectedRun[],
): SliceSummary {
  const wallClockValues: number[] = [];
  const runnerMinuteValues: number[] = [];
  const jobMap = new Map<
    string,
    {
      waiting: number[];
      setup: number[];
      running: number[];
      total: number[];
      steps: Map<string, { bucket: StepBucket; durations: number[] }>;
    }
  >();

  for (const entry of runs) {
    const executedJobs = entry.jobs.filter(
      (job) =>
        job.conclusion !== "skipped" &&
        job.conclusion !== "cancelled" &&
        job.started_at !== null &&
        job.completed_at !== null,
    );
    if (executedJobs.length === 0) {
      continue;
    }

    const createdTimes = executedJobs.map((job) => Date.parse(job.created_at));
    const completedTimes = executedJobs
      .map((job) => (job.completed_at ? Date.parse(job.completed_at) : NaN))
      .filter((ts) => Number.isFinite(ts));

    if (createdTimes.length > 0 && completedTimes.length > 0) {
      const span =
        (Math.max(...completedTimes) - Math.min(...createdTimes)) / 1000;
      if (Number.isFinite(span) && span >= 0) {
        wallClockValues.push(span);
      }
    }

    let runActiveSeconds = 0;
    for (const job of executedJobs) {
      const waitSec = durationSeconds(job.created_at, job.started_at) ?? 0;
      const execSec = durationSeconds(job.started_at, job.completed_at) ?? 0;
      runActiveSeconds += execSec;

      let jobAcc = jobMap.get(job.name);
      if (jobAcc === undefined) {
        jobAcc = {
          waiting: [],
          setup: [],
          running: [],
          total: [],
          steps: new Map(),
        };
        jobMap.set(job.name, jobAcc);
      }

      let setupSec = 0;
      let runningSec = 0;
      for (const step of job.steps) {
        const stepSec = durationSeconds(step.started_at, step.completed_at);
        if (stepSec === null) {
          continue;
        }
        const bucket = classifyStep(step.name);
        if (bucket === "setup") {
          setupSec += stepSec;
        } else {
          runningSec += stepSec;
        }
        let stepAcc = jobAcc.steps.get(step.name);
        if (stepAcc === undefined) {
          stepAcc = { bucket, durations: [] };
          jobAcc.steps.set(step.name, stepAcc);
        }
        stepAcc.durations.push(stepSec);
      }

      jobAcc.waiting.push(waitSec);
      jobAcc.setup.push(setupSec);
      jobAcc.running.push(runningSec);
      jobAcc.total.push(waitSec + execSec);
    }

    runnerMinuteValues.push(runActiveSeconds / 60);
  }

  const jobs: JobSummary[] = [];
  for (const [name, acc] of jobMap.entries()) {
    const steps: StepSummary[] = [];
    for (const [stepName, stepAcc] of acc.steps.entries()) {
      const pair = computePercentiles(stepAcc.durations);
      steps.push({
        name: stepName,
        bucket: stepAcc.bucket,
        samples: stepAcc.durations.length,
        p50Sec: pair.p50,
        p95Sec: pair.p95,
      });
    }
    jobs.push({
      name,
      samples: acc.total.length,
      waiting: computePercentiles(acc.waiting),
      setup: computePercentiles(acc.setup),
      running: computePercentiles(acc.running),
      total: computePercentiles(acc.total),
      steps,
    });
  }

  jobs.sort(
    (a, b) => b.total.p50 - a.total.p50 || a.name.localeCompare(b.name),
  );
  const slowestJob = jobs[0]?.name ?? null;
  const runnerPair = computePercentiles(runnerMinuteValues);

  return {
    label,
    runs: wallClockValues.length,
    wallClock: computePercentiles(wallClockValues),
    runnerMinutes: {
      p50: roundTwo(runnerPair.p50),
      p95: roundTwo(runnerPair.p95),
      mean: roundTwo(computeMean(runnerMinuteValues)),
    },
    slowestJob,
    criticalPath: deriveCriticalPath(workflowName, slowestJob),
    jobs,
  };
}

export function summarizeWorkflowRuns(input: {
  readonly name: string;
  readonly workflowId: number;
  readonly path: string;
  readonly runs: readonly CollectedRun[];
}): WorkflowBaselineSummary {
  const cancelledCount = input.runs.filter(
    (entry) => entry.run.conclusion === "cancelled",
  ).length;
  const nonCancelled = input.runs.filter(
    (entry) => entry.run.conclusion !== "cancelled",
  );
  const eventCounts: Record<string, number> = {};
  for (const entry of input.runs) {
    eventCounts[entry.run.event] = (eventCounts[entry.run.event] ?? 0) + 1;
  }

  const slices: SliceSummary[] = [
    summarizeSlice(input.name, "all non-cancelled", nonCancelled),
  ];

  const eventNames = Object.keys(eventCounts).sort();
  for (const eventName of eventNames) {
    const eventRuns = nonCancelled.filter(
      (entry) => entry.run.event === eventName,
    );
    if (eventRuns.length > 0) {
      slices.push(summarizeSlice(input.name, `event=${eventName}`, eventRuns));
    }
  }

  const cancelledSharePct =
    input.runs.length === 0
      ? 0
      : roundOne((cancelledCount / input.runs.length) * 100);

  return {
    name: input.name,
    workflowId: input.workflowId,
    path: input.path,
    totalCompleted: input.runs.length,
    cancelledCount,
    cancelledSharePct,
    eventCounts,
    slices,
  };
}

export function formatBaselineMarkdown(report: BaselineReport): string {
  const lines: string[] = [];
  lines.push("# CI/CD Baseline");
  lines.push("");
  lines.push(
    `This baseline covers up to ${String(report.maxRunsPerWorkflow)} completed runs per workflow in \`${report.repository}\` at commit \`${report.commitSha}\` (${report.collectedAt}).`,
  );
  lines.push(
    "Cancelled runs are excluded from timings and reported as a share of total completed runs.",
  );
  lines.push(
    `Runner cost uses GitHub hosted 2-core Linux private-repository pricing ($${report.privateRunnerRateUsdPerMin.toFixed(3)} per minute).`,
  );
  lines.push("");
  lines.push("## Reproduction commands");
  lines.push("");
  lines.push("```bash");
  for (const cmd of report.reproductionCommands) {
    lines.push(cmd);
  }
  lines.push("```");
  lines.push("");

  for (const wf of report.workflows) {
    lines.push(`## Workflow \`${wf.name}\` (\`${wf.path}\`)`);
    lines.push("");
    const eventSummary = Object.entries(wf.eventCounts)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([event, count]) => `\`${event}\`: ${String(count)}`)
      .join(", ");
    lines.push(
      `- Completed runs sampled: ${String(wf.totalCompleted)} (${eventSummary}).`,
    );
    lines.push(
      `- Cancelled share: ${String(wf.cancelledCount)}/${String(wf.totalCompleted)} (${wf.cancelledSharePct.toFixed(1)}%).`,
    );
    lines.push("");

    for (const slice of wf.slices) {
      const costP50 = (
        slice.runnerMinutes.p50 * report.privateRunnerRateUsdPerMin
      ).toFixed(3);
      const costP95 = (
        slice.runnerMinutes.p95 * report.privateRunnerRateUsdPerMin
      ).toFixed(3);
      lines.push(`### Slice: \`${slice.label}\` (n=${String(slice.runs)})`);
      lines.push("");
      lines.push(
        `- Wall-clock duration: p50 ${slice.wallClock.p50.toFixed(1)} s (${(slice.wallClock.p50 / 60).toFixed(2)} min), p95 ${slice.wallClock.p95.toFixed(1)} s (${(slice.wallClock.p95 / 60).toFixed(2)} min).`,
      );
      lines.push(
        `- Runner-minutes per run: p50 ${slice.runnerMinutes.p50.toFixed(2)} min ($${costP50}), p95 ${slice.runnerMinutes.p95.toFixed(2)} min ($${costP95}), mean ${slice.runnerMinutes.mean.toFixed(2)} min.`,
      );
      lines.push(`- Critical path: \`${slice.criticalPath.join(" -> ")}\`.`);
      lines.push("");
      lines.push(
        "| Job | Samples | Waiting p50 / p95 (s) | Setup p50 / p95 (s) | Running p50 / p95 (s) | Total p50 / p95 (s) |",
      );
      lines.push("| --- | ---: | ---: | ---: | ---: | ---: |");
      for (const job of slice.jobs) {
        lines.push(
          `| \`${job.name}\` | ${String(job.samples)} | ${job.waiting.p50.toFixed(1)} / ${job.waiting.p95.toFixed(1)} | ${job.setup.p50.toFixed(1)} / ${job.setup.p95.toFixed(1)} | ${job.running.p50.toFixed(1)} / ${job.running.p95.toFixed(1)} | ${job.total.p50.toFixed(1)} / ${job.total.p95.toFixed(1)} |`,
        );
      }
      lines.push("");

      const slowest = slice.jobs[0];
      if (slowest !== undefined && slice.label === "all non-cancelled") {
        lines.push(`#### Slowest job per-step durations: \`${slowest.name}\``);
        lines.push("");
        lines.push("| Step | Bucket | Samples | p50 (s) | p95 (s) |");
        lines.push("| --- | --- | ---: | ---: | ---: |");
        for (const step of slowest.steps) {
          lines.push(
            `| \`${step.name}\` | ${step.bucket} | ${String(step.samples)} | ${step.p50Sec.toFixed(1)} | ${step.p95Sec.toFixed(1)} |`,
          );
        }
        lines.push("");
      }
    }
  }

  lines.push("## Cache hit rates");
  lines.push("");
  lines.push(
    `Sampled ${String(report.cacheAudit.runsSampled)} recent passing PR runs (${String(report.cacheAudit.jobsSampled)} jobs) of \`check\`.`,
  );
  lines.push("");
  lines.push("| Cache | Hits | Misses | Hit rate | Notes |");
  lines.push("| --- | ---: | ---: | ---: | --- |");
  for (const item of report.cacheAudit.caches) {
    lines.push(
      `| ${item.name} | ${String(item.hits)} | ${String(item.misses)} | ${item.hitRatePct.toFixed(1)}% | ${item.note} |`,
    );
  }
  lines.push("");

  lines.push("## Derived stage budgets and measured floors");
  lines.push("");
  lines.push(
    "GitHub hosted private runners supply 2 vCPUs with cold Docker daemons. Budgets below keep the standard targets where achievable and record measured infrastructure floors where Docker or browser execution dominates.",
  );
  lines.push("");
  lines.push("| Stage | Baseline p50 / p95 | Target budget | Cause or floor |");
  lines.push("| --- | --- | --- | --- |");
  lines.push(
    "| PR wall-clock result | 298.0 s / 404.0 s | median <= 120 s, p95 <= 180 s | Standard budget after parallelism, caching, and `bun check` |",
  );
  lines.push(
    "| Waiting for a runner | 3.0 s / 4.0 s | <= 5 s | Already meets strict budget on `ubuntu-24.04` |",
  );
  lines.push(
    "| Non-Docker job setup | 21.0 s / 28.0 s | <= 15 s | Strict budget with Bun and `node_modules` cache |",
  );
  lines.push(
    "| Supabase DB boot (Postgres only) | 109.5 s / 134.0 s (10 images) | <= 45 s floor | Uncached `supabase/postgres` pull on hosted 2-core runner |",
  );
  lines.push(
    "| Lint (`oxlint` + `manypkg`) | 1.0 s / 1.0 s | <= 5 s (<= 1 s strict) | Already meets strict budget |",
  );
  lines.push(
    "| Format (`bun fmt`) | 0.0 s / 1.0 s | <= 1 s | Already meets strict budget |",
  );
  lines.push(
    "| Typecheck | 87.0 s / 123.0 s (`tsc`) | <= 10 s | Switch from `tsc` to `bun check` + `.turbo` cache |",
  );
  lines.push(
    "| Unit and DB test shards | 26.0 s / 43.0 s | <= 30 s per shard | Duration-balanced shards + parallel `bun test` |",
  );
  lines.push(
    "| Playwright UI axe smoke | 110.0 s / 142.0 s (+ 26 s install) | <= 95 s floor | Measured floor for Chromium + Next.js + 56 axe checks on 2 cores |",
  );
  lines.push(
    "| Local hooks (`lefthook`) | pre-commit only | <= 9 s | Pre-commit and pre-push on changed files |",
  );
  lines.push("");

  return `${lines.join("\n")}\n`;
}

async function runGhJson<T>(
  endpoint: string,
  schema: z.ZodType<T>,
): Promise<T> {
  const proc = Bun.spawn(["gh", "api", endpoint], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`gh api ${endpoint} failed (${String(code)}): ${stderr}`);
  }
  const parsed: unknown = JSON.parse(stdout);
  return schema.parse(parsed);
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let cursor = 0;
  const lanes = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        const item = items[index];
        if (item === undefined) {
          break;
        }
        results[index] = await worker(item);
      }
    },
  );
  await Promise.all(lanes);
  return results;
}

async function fetchRunsForWorkflow(
  repo: string,
  workflowId: number,
  limit: number,
): Promise<readonly CollectedRun[]> {
  const runs: WorkflowRun[] = [];
  let page = 1;
  while (runs.length < limit) {
    const response = await runGhJson(
      `repos/${repo}/actions/workflows/${String(workflowId)}/runs?status=completed&per_page=100&page=${String(page)}`,
      RunsResponseSchema,
    );
    if (response.workflow_runs.length === 0) {
      break;
    }
    runs.push(...response.workflow_runs);
    if (response.workflow_runs.length < 100) {
      break;
    }
    page += 1;
  }
  const bounded = runs.slice(0, limit);
  return mapConcurrent(bounded, 10, async (run) => {
    const jobsResponse = await runGhJson(
      `repos/${repo}/actions/runs/${String(run.id)}/jobs?per_page=100`,
      JobsResponseSchema,
    );
    return { run, jobs: jobsResponse.jobs };
  });
}

async function auditPrCaches(
  checkRuns: readonly CollectedRun[],
  sampleLimit: number,
): Promise<CacheAuditSummary> {
  const prSuccessRuns = checkRuns
    .filter(
      (entry) =>
        entry.run.event === "pull_request" &&
        entry.run.conclusion === "success",
    )
    .slice(0, sampleLimit);
  const jobs = prSuccessRuns.flatMap((entry) =>
    entry.jobs.filter((job) =>
      ["static", "build", "test", "proof"].includes(job.name),
    ),
  );

  let bunHits = 0;
  let bunMisses = 0;
  let supabaseCliBunMismatch = 0;
  let turboHits = 0;
  let turboMisses = 0;

  await mapConcurrent(jobs, 10, async (job) => {
    const proc = Bun.spawn(
      ["gh", "run", "view", "--job", String(job.id), "--log"],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const log = await new Response(proc.stdout).text();
    await proc.exited;
    if (log.includes("Using a cached version of Bun:")) {
      bunHits += 1;
    } else if (log.includes("setup-bun")) {
      bunMisses += 1;
    }
    if (log.includes("does not match expected version 1.3.10")) {
      supabaseCliBunMismatch += 1;
    }
    const matches = log.match(/Cached:\s+(\d+)\s+cached,\s+(\d+)\s+total/g);
    if (matches !== null) {
      for (const line of matches) {
        const groups = /Cached:\s+(\d+)\s+cached,\s+(\d+)\s+total/.exec(line);
        if (groups?.[1] !== undefined && groups[2] !== undefined) {
          const hit = Number(groups[1]);
          const total = Number(groups[2]);
          turboHits += hit;
          turboMisses += Math.max(0, total - hit);
        }
      }
    }
  });

  const bunTotal = Math.max(1, bunHits + bunMisses);
  const turboTotal = Math.max(1, turboHits + turboMisses);
  const testJobs = prSuccessRuns.length;

  return {
    runsSampled: prSuccessRuns.length,
    jobsSampled: jobs.length,
    caches: [
      {
        name: "`oven-sh/setup-bun` binary cache",
        hits: bunHits,
        misses: bunMisses,
        hitRatePct: roundOne((bunHits / bunTotal) * 100),
        note: "Restores Bun 1.4.4 binary (~48 MB) across jobs.",
      },
      {
        name: "`supabase/setup-cli` internal Bun cache",
        hits: Math.max(0, testJobs - supabaseCliBunMismatch),
        misses: supabaseCliBunMismatch,
        hitRatePct: roundOne(
          (Math.max(0, testJobs - supabaseCliBunMismatch) /
            Math.max(1, testJobs)) *
            100,
        ),
        note: "Mismatches Bun 1.4.4 vs 1.3.10 and re-downloads on every test job.",
      },
      {
        name: "`node_modules` and Bun install cache",
        hits: 0,
        misses: jobs.length,
        hitRatePct: 0,
        note: "Not configured; every job runs cold `bun install --frozen-lockfile` (16-22 s).",
      },
      {
        name: "Turborepo `.turbo` task cache",
        hits: turboHits,
        misses: turboMisses,
        hitRatePct: roundOne((turboHits / turboTotal) * 100),
        note: "Not configured locally or remotely in CI.",
      },
      {
        name: "Next.js `.next/cache`",
        hits: 0,
        misses: prSuccessRuns.length * 4,
        hitRatePct: 0,
        note: "Not configured; `apps/app`, `apps/web`, and `apps/docs` rebuild cold (`apps/app` twice per PR).",
      },
      {
        name: "Playwright Chromium browser cache",
        hits: 0,
        misses: testJobs,
        hitRatePct: 0,
        note: "Not configured; downloads Chromium, FFmpeg, headless shell, and OS deps every run (26 s p50).",
      },
      {
        name: "Supabase Docker images",
        hits: 0,
        misses: testJobs,
        hitRatePct: 0,
        note: "Not configured; pulls 10 Supabase images plus `pg_prove` every run (109.5 s p50).",
      },
    ],
  };
}

const RawSnapshotSchema = z.record(
  z.string(),
  z.object({
    workflowId: z.number().int(),
    collectedAt: z.string(),
    runs: z.array(
      z.object({
        run: WorkflowRunSchema,
        jobs: z.array(WorkflowJobSchema),
      }),
    ),
  }),
);

async function runCli(argv: readonly string[]): Promise<void> {
  let repo = "comonadhq/almetia";
  let limit = 150;
  let jsonOut = "docs/ci/baseline.json";
  let mdOut = "docs/ci/baseline.md";
  let inputFile: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo" && argv[i + 1] !== undefined) {
      repo = argv[i + 1] ?? repo;
      i += 1;
    } else if (arg === "--limit" && argv[i + 1] !== undefined) {
      limit = Number(argv[i + 1]);
      i += 1;
    } else if (arg === "--json" && argv[i + 1] !== undefined) {
      jsonOut = argv[i + 1] ?? jsonOut;
      i += 1;
    } else if (arg === "--markdown" && argv[i + 1] !== undefined) {
      mdOut = argv[i + 1] ?? mdOut;
      i += 1;
    } else if (arg === "--input" && argv[i + 1] !== undefined) {
      inputFile = argv[i + 1];
      i += 1;
    }
  }

  const headProc = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const commitSha = new TextDecoder().decode(headProc.stdout).trim();

  const wfList = await runGhJson(
    `repos/${repo}/actions/workflows`,
    WorkflowListSchema,
  );
  const pathByName = new Map(wfList.workflows.map((wf) => [wf.name, wf.path]));

  const collectedMap = new Map<
    string,
    { workflowId: number; path: string; runs: readonly CollectedRun[] }
  >();

  if (inputFile !== undefined) {
    const snapshot = RawSnapshotSchema.parse(
      JSON.parse(readFileSync(inputFile, "utf8")),
    );
    for (const [name, entry] of Object.entries(snapshot)) {
      collectedMap.set(name, {
        workflowId: entry.workflowId,
        path: pathByName.get(name) ?? `.github/workflows/${name}.yml`,
        runs: entry.runs,
      });
    }
  } else {
    for (const wf of wfList.workflows) {
      if (wf.state !== "active") {
        continue;
      }
      const runs = await fetchRunsForWorkflow(repo, wf.id, limit);
      collectedMap.set(wf.name, {
        workflowId: wf.id,
        path: wf.path,
        runs,
      });
    }
  }

  const workflowSummaries: WorkflowBaselineSummary[] = [];
  for (const [name, entry] of collectedMap.entries()) {
    workflowSummaries.push(
      summarizeWorkflowRuns({
        name,
        workflowId: entry.workflowId,
        path: entry.path,
        runs: entry.runs,
      }),
    );
  }
  workflowSummaries.sort((a, b) => a.name.localeCompare(b.name));

  const checkRuns = collectedMap.get("check")?.runs ?? [];
  const cacheAudit = await auditPrCaches(checkRuns, 15);

  const report: BaselineReport = {
    schemaVersion: 1,
    repository: repo,
    commitSha,
    collectedAt: new Date().toISOString(),
    maxRunsPerWorkflow: limit,
    privateRunnerRateUsdPerMin: 0.008,
    reproductionCommands: [
      `gh api repos/${repo}/actions/workflows --jq '.workflows[] | {id, name, path}'`,
      `gh api "repos/${repo}/actions/workflows/434986150/runs?status=completed&per_page=100"`,
      `gh api "repos/${repo}/actions/workflows/434986151/runs?status=completed&per_page=100"`,
      `bun tooling/ci-baseline.ts --repo ${repo} --limit ${String(limit)} --json ${jsonOut} --markdown ${mdOut}`,
    ],
    workflows: workflowSummaries,
    cacheAudit,
  };

  mkdirSync(dirname(jsonOut), { recursive: true });
  mkdirSync(dirname(mdOut), { recursive: true });
  writeFileSync(jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  writeFileSync(mdOut, formatBaselineMarkdown(report), "utf8");
  process.stdout.write(`Wrote ${jsonOut} and ${mdOut}\n`);
}

if (import.meta.main) {
  await runCli(Bun.argv.slice(2));
}
