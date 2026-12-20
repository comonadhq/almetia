import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import {
  buildWorkflowJobsUrl,
  evaluateCiBudgets,
  loadCiBudgetsConfig,
  normalizeBudgetJobName,
  parseGitHubJobsPayload,
  parseNextLinkUrl,
  selectLatestJobAttempts,
} from "./ci-budgets";

const CHECK_WORKFLOW_PATH = resolve(
  import.meta.dir,
  "../.github/workflows/check.yml",
);

describe("tooling/ci-budgets", () => {
  test("[control:ci-budgets-enforcement] fails when any job or matrix shard exceeds its committed budget and ignores skipped jobs", () => {
    const config = loadCiBudgetsConfig();
    expect(normalizeBudgetJobName("test-db-shard (2)")).toBe("test-db-shard");
    expect(normalizeBudgetJobName("static")).toBe("static");

    const passing = evaluateCiBudgets(
      [
        {
          name: "static",
          status: "completed",
          conclusion: "success",
          durationSeconds: 36,
        },
        {
          name: "typecheck",
          status: "completed",
          conclusion: "success",
          durationSeconds: 38,
        },
        {
          name: "select-tests",
          status: "completed",
          conclusion: "success",
          durationSeconds: 10,
        },
        {
          name: "test-unit",
          status: "completed",
          conclusion: "success",
          durationSeconds: 40,
        },
        {
          name: "test-unit-shard (1)",
          status: "completed",
          conclusion: "success",
          durationSeconds: 80,
        },
        {
          name: "test-db-shard (1)",
          status: "completed",
          conclusion: "success",
          durationSeconds: 82,
        },
        {
          name: "test",
          status: "completed",
          conclusion: "success",
          durationSeconds: 20,
        },
        {
          name: "test-storage",
          status: "completed",
          conclusion: "success",
          durationSeconds: 85,
        },
        {
          name: "test-ui-shard (1)",
          status: "completed",
          conclusion: "skipped",
          durationSeconds: 0,
        },
        {
          name: "test-ui",
          status: "completed",
          conclusion: "success",
          durationSeconds: 20,
        },
        {
          name: "build",
          status: "completed",
          conclusion: "success",
          durationSeconds: 45,
        },
        {
          name: "proof",
          status: "completed",
          conclusion: "success",
          durationSeconds: 18,
        },
      ],
      config,
    );
    expect(passing.ok).toBe(true);
    expect(passing.checked).toHaveLength(11);
    expect(passing.skippedJobs).toEqual(["test-ui-shard (1)"]);
    expect(passing.missingJobs).toEqual([]);

    const missingJobVerdict = evaluateCiBudgets(
      [
        {
          name: "static",
          status: "completed",
          conclusion: "success",
          durationSeconds: 36,
        },
        {
          name: "build",
          status: "in_progress",
          conclusion: null,
          durationSeconds: 0,
        },
      ],
      {
        version: 1,
        jobs: {
          static: { maxSeconds: 65, floorNote: "static" },
          build: { maxSeconds: 145, floorNote: "build" },
          proof: { maxSeconds: 45, floorNote: "proof" },
        },
      },
    );
    expect(missingJobVerdict.ok).toBe(false);
    expect(missingJobVerdict.missingJobs).toEqual(["build", "proof"]);

    const failing = evaluateCiBudgets(
      [
        {
          name: "static",
          status: "completed",
          conclusion: "success",
          durationSeconds: 70,
        },
        {
          name: "test-db-shard (2)",
          status: "completed",
          conclusion: "success",
          durationSeconds: 155,
        },
        {
          name: "test-unit-shard (2)",
          status: "completed",
          conclusion: "success",
          durationSeconds: 81,
        },
      ],
      config,
    );
    expect(failing.ok).toBe(false);
    expect(failing.violations.map((v) => v.jobName)).toEqual([
      "static",
      "test-db-shard (2)",
      "test-unit-shard (2)",
    ]);

    const parsedApi = parseGitHubJobsPayload({
      jobs: [
        {
          name: "proof",
          status: "completed",
          conclusion: "success",
          run_attempt: 1,
          started_at: "2026-12-01T20:00:00Z",
          completed_at: "2026-12-01T20:00:18Z",
        },
        {
          name: "build",
          status: "completed",
          conclusion: "success",
          run_attempt: 1,
          started_at: "2026-12-01T20:00:00Z",
          completed_at: "2026-12-01T20:03:20Z",
        },
        {
          name: "test-db-shard (1)",
          status: "completed",
          conclusion: "failure",
          run_attempt: 1,
          started_at: "2026-12-01T20:00:00Z",
          completed_at: "2026-12-01T20:03:00Z",
        },
        {
          name: "test-db-shard (1)",
          status: "completed",
          conclusion: "success",
          run_attempt: 2,
          started_at: "2026-12-01T20:05:00Z",
          completed_at: "2026-12-01T20:06:20Z",
        },
      ],
    });
    const latest = selectLatestJobAttempts(parsedApi);
    expect(
      latest.map((j) => [j.name, j.runAttempt, j.durationSeconds]),
    ).toEqual([
      ["proof", 1, 18],
      ["build", 1, 200],
      ["test-db-shard (1)", 2, 80],
    ]);

    const partialRerunVerdict = evaluateCiBudgets(parsedApi, config);
    expect(partialRerunVerdict.ok).toBe(false);
    expect(partialRerunVerdict.violations.map((v) => v.jobName)).toEqual([
      "build",
    ]);

    expect(buildWorkflowJobsUrl("comonadhq/almetia", "12345")).toContain(
      "filter=all",
    );
    expect(
      parseNextLinkUrl(
        '<https://api.github.com/repos/comonadhq/almetia/actions/runs/1/jobs?filter=all&page=2>; rel="next", <https://api.github.com/repos/comonadhq/almetia/actions/runs/1/jobs?filter=all&page=3>; rel="last"',
      ),
    ).toBe(
      "https://api.github.com/repos/comonadhq/almetia/actions/runs/1/jobs?filter=all&page=2",
    );
    expect(parseNextLinkUrl(null)).toBeUndefined();
  });

  test("[control:ci-budgets-terminal-in-progress] treats in_progress jobs with terminal conclusion and valid timestamps as completed while still rejecting incomplete jobs", () => {
    const config = {
      version: 1 as const,
      jobs: {
        static: { maxSeconds: 65, floorNote: "static" },
        "test-ui": { maxSeconds: 30, floorNote: "test-ui" },
      },
    };

    const passingParsed = parseGitHubJobsPayload({
      jobs: [
        {
          name: "static",
          status: "in_progress",
          conclusion: "success",
          run_attempt: 1,
          started_at: "2026-12-01T20:00:00Z",
          completed_at: "2026-12-01T20:00:40Z",
        },
        {
          name: "test-ui",
          status: "in_progress",
          conclusion: "skipped",
          run_attempt: 1,
          started_at: "2026-12-01T20:00:00Z",
          completed_at: "2026-12-01T20:00:00Z",
        },
      ],
    });
    const passingVerdict = evaluateCiBudgets(passingParsed, config);
    expect(passingVerdict.ok).toBe(true);
    expect(passingVerdict.missingJobs).toEqual([]);
    expect(passingVerdict.violations).toEqual([]);
    expect(passingVerdict.skippedJobs).toEqual(["test-ui"]);
    expect(passingVerdict.checked).toEqual([
      {
        jobName: "static",
        budgetKey: "static",
        actualSeconds: 40,
        maxSeconds: 65,
        ok: true,
      },
    ]);

    const overBudgetParsed = parseGitHubJobsPayload({
      jobs: [
        {
          name: "static",
          status: "in_progress",
          conclusion: "success",
          run_attempt: 1,
          started_at: "2026-12-01T20:00:00Z",
          completed_at: "2026-12-01T20:01:20Z",
        },
        {
          name: "test-ui",
          status: "completed",
          conclusion: "success",
          run_attempt: 1,
          started_at: "2026-12-01T20:00:00Z",
          completed_at: "2026-12-01T20:00:10Z",
        },
      ],
    });
    const overBudgetVerdict = evaluateCiBudgets(overBudgetParsed, config);
    expect(overBudgetVerdict.ok).toBe(false);
    expect(overBudgetVerdict.missingJobs).toEqual([]);
    expect(overBudgetVerdict.violations).toEqual([
      {
        jobName: "static",
        budgetKey: "static",
        actualSeconds: 80,
        maxSeconds: 65,
        ok: false,
      },
    ]);

    const incompleteParsed = parseGitHubJobsPayload({
      jobs: [
        {
          name: "static",
          status: "in_progress",
          conclusion: null,
          run_attempt: 1,
          started_at: "2026-12-01T20:00:00Z",
          completed_at: "2026-12-01T20:00:20Z",
        },
        {
          name: "test-ui",
          status: "in_progress",
          conclusion: "success",
          run_attempt: 1,
          started_at: "2026-12-01T20:00:00Z",
          completed_at: null,
        },
      ],
    });
    const incompleteVerdict = evaluateCiBudgets(incompleteParsed, config);
    expect(incompleteVerdict.ok).toBe(false);
    expect(incompleteVerdict.missingJobs).toEqual(["static", "test-ui"]);

    const invalidTimestampsParsed = parseGitHubJobsPayload({
      jobs: [
        {
          name: "static",
          status: "in_progress",
          conclusion: "success",
          run_attempt: 1,
          started_at: null,
          completed_at: "2026-12-01T20:00:20Z",
        },
        {
          name: "test-ui",
          status: "in_progress",
          conclusion: "success",
          run_attempt: 1,
          started_at: "2026-12-01T20:00:30Z",
          completed_at: "2026-12-01T20:00:10Z",
        },
      ],
    });
    const invalidTimestampsVerdict = evaluateCiBudgets(
      invalidTimestampsParsed,
      config,
    );
    expect(invalidTimestampsVerdict.ok).toBe(false);
    expect(invalidTimestampsVerdict.missingJobs).toEqual(["static", "test-ui"]);

    const directMissingCompletedAt = evaluateCiBudgets(
      [
        {
          name: "static",
          status: "in_progress",
          conclusion: "success",
          durationSeconds: 15,
        },
        {
          name: "test-ui",
          status: "completed",
          conclusion: "success",
          durationSeconds: 10,
        },
      ],
      config,
    );
    expect(directMissingCompletedAt.ok).toBe(false);
    expect(directMissingCompletedAt.missingJobs).toEqual(["static"]);

    const nonRunningStatuses = parseGitHubJobsPayload({
      jobs: [
        {
          name: "static",
          status: "queued",
          conclusion: "success",
          run_attempt: 1,
          started_at: "2026-12-01T20:00:00Z",
          completed_at: "2026-12-01T20:00:10Z",
        },
        {
          name: "test-ui",
          conclusion: "success",
          run_attempt: 1,
          started_at: "2026-12-01T20:00:00Z",
          completed_at: "2026-12-01T20:00:10Z",
        },
      ],
    });
    const nonRunningVerdict = evaluateCiBudgets(nonRunningStatuses, config);
    expect(nonRunningVerdict.ok).toBe(false);
    expect(nonRunningVerdict.missingJobs).toEqual(["static", "test-ui"]);

    const nonTerminalConclusion = parseGitHubJobsPayload({
      jobs: [
        {
          name: "static",
          status: "in_progress",
          conclusion: "running",
          run_attempt: 1,
          started_at: "2026-12-01T20:00:00Z",
          completed_at: "2026-12-01T20:00:10Z",
        },
        {
          name: "test-ui",
          status: "completed",
          conclusion: "success",
          run_attempt: 1,
          started_at: "2026-12-01T20:00:00Z",
          completed_at: "2026-12-01T20:00:10Z",
        },
      ],
    });
    expect(
      evaluateCiBudgets(nonTerminalConclusion, config).missingJobs,
    ).toEqual(["static"]);

    const directDurationGuard = evaluateCiBudgets(
      [
        {
          name: "static",
          status: "in_progress",
          conclusion: "success",
          durationSeconds: 10,
          startedAtMs: 1_000,
          completedAtMs: 121_000,
        },
        {
          name: "test-ui",
          status: "completed",
          conclusion: "success",
          durationSeconds: -5,
        },
      ],
      config,
    );
    expect(directDurationGuard.ok).toBe(false);
    expect(directDurationGuard.violations).toEqual([
      {
        jobName: "static",
        budgetKey: "static",
        actualSeconds: 120,
        maxSeconds: 65,
        ok: false,
      },
    ]);
    expect(directDurationGuard.missingJobs).toEqual(["test-ui"]);

    const multiAttemptTerminal = parseGitHubJobsPayload({
      jobs: [
        {
          name: "static",
          status: "completed",
          conclusion: "failure",
          run_attempt: 1,
          started_at: "2026-12-01T20:00:00Z",
          completed_at: "2026-12-01T20:02:00Z",
        },
        {
          name: "static",
          status: "in_progress",
          conclusion: "success",
          run_attempt: 2,
          started_at: "2026-12-01T20:05:00Z",
          completed_at: "2026-12-01T20:05:35Z",
        },
        {
          name: "test-ui",
          status: "completed",
          conclusion: "success",
          run_attempt: 1,
          started_at: "2026-12-01T20:00:00Z",
          completed_at: "2026-12-01T20:00:10Z",
        },
      ],
    });
    const normalizedOnce = selectLatestJobAttempts(multiAttemptTerminal);
    const normalizedTwice = selectLatestJobAttempts(normalizedOnce);
    expect(normalizedTwice).toEqual(normalizedOnce);
    expect(evaluateCiBudgets(normalizedOnce, config)).toEqual(
      evaluateCiBudgets(multiAttemptTerminal, config),
    );
    expect(evaluateCiBudgets(normalizedOnce, config).ok).toBe(true);
  });

  test("[control:ci-budgets-workflow] check workflow wires the budgets job with actions:read permission into the check rollup", () => {
    const workflow = z
      .object({
        jobs: z.record(
          z.string(),
          z.object({
            needs: z.union([z.string(), z.array(z.string())]).optional(),
            permissions: z.record(z.string(), z.string()).optional(),
          }),
        ),
      })
      .parse(Bun.YAML.parse(readFileSync(CHECK_WORKFLOW_PATH, "utf8")));

    const budgetsJob = workflow.jobs.budgets;
    expect(budgetsJob).toBeDefined();
    expect(budgetsJob?.permissions?.actions).toBe("read");

    const checkNeeds = Array.isArray(workflow.jobs.check?.needs)
      ? workflow.jobs.check.needs
      : [];
    expect(checkNeeds).toContain("budgets");
  });
});
