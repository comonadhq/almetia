import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import {
  evaluateCiBudgets,
  loadCiBudgetsConfig,
  normalizeBudgetJobName,
  parseGitHubJobsPayload,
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
          name: "test-db-shard (1)",
          status: "completed",
          conclusion: "success",
          durationSeconds: 82,
        },
        {
          name: "test-ui-shard (1)",
          status: "completed",
          conclusion: "skipped",
          durationSeconds: 0,
        },
      ],
      config,
    );
    expect(passing.ok).toBe(true);
    expect(passing.checked).toHaveLength(3);
    expect(passing.skippedJobs).toEqual(["test-ui-shard (1)"]);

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
          started_at: "2026-12-01T20:00:00Z",
          completed_at: "2026-12-01T20:00:18Z",
        },
      ],
    });
    expect(parsedApi).toEqual([
      {
        name: "proof",
        status: "completed",
        conclusion: "success",
        durationSeconds: 18,
      },
    ]);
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
