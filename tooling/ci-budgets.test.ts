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
    expect(passing.checked).toHaveLength(10);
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
      ],
      config,
    );
    expect(failing.ok).toBe(false);
    expect(failing.violations.map((v) => v.jobName)).toEqual([
      "static",
      "test-db-shard (2)",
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
