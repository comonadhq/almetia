import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import {
  type CollectedRun,
  classifyStep,
  computePercentiles,
  formatBaselineMarkdown,
  summarizeWorkflowRuns,
} from "./ci-baseline";

const CommittedBaselineSchema = z.object({
  workflows: z.array(z.object({ name: z.string() })),
  reproductionCommands: z.array(z.string()),
  cacheAudit: z.object({ caches: z.array(z.object({ name: z.string() })) }),
});

const BASELINE_JSON_PATH = resolve(import.meta.dir, "../docs/ci/baseline.json");
const BASELINE_MD_PATH = resolve(import.meta.dir, "../docs/ci/baseline.md");

function makeRun(input: {
  readonly id: number;
  readonly event: string;
  readonly conclusion: string;
  readonly waitSec: number;
  readonly setupSec: number;
  readonly runSec: number;
}): CollectedRun {
  const created = Date.parse("2026-12-01T12:00:00Z");
  const started = created + input.waitSec * 1000;
  const setupEnd = started + input.setupSec * 1000;
  const completed = setupEnd + input.runSec * 1000;
  return {
    run: {
      id: input.id,
      event: input.event,
      status: "completed",
      conclusion: input.conclusion,
      head_branch: "feat/sample",
      head_sha: "abc1234",
      created_at: new Date(created).toISOString(),
      run_started_at: new Date(started).toISOString(),
      updated_at: new Date(completed).toISOString(),
      run_attempt: 1,
    },
    jobs: [
      {
        id: input.id * 10,
        name: "test",
        status: "completed",
        conclusion: input.conclusion,
        created_at: new Date(created).toISOString(),
        started_at: new Date(started).toISOString(),
        completed_at: new Date(completed).toISOString(),
        labels: ["ubuntu-24.04"],
        steps: [
          {
            name: "Install dependencies",
            status: "completed",
            conclusion: "success",
            number: 1,
            started_at: new Date(started).toISOString(),
            completed_at: new Date(setupEnd).toISOString(),
          },
          {
            name: "UI axe smoke",
            status: "completed",
            conclusion: input.conclusion,
            number: 2,
            started_at: new Date(setupEnd).toISOString(),
            completed_at: new Date(completed).toISOString(),
          },
        ],
      },
    ],
  };
}

describe("tooling/ci-baseline", () => {
  test("[control:ci-baseline-metrics] splits waiting, setup, and running at p50 and p95 while excluding cancelled runs from timings", () => {
    expect(classifyStep("Install dependencies")).toBe("setup");
    expect(classifyStep("Start local Supabase")).toBe("setup");
    expect(classifyStep("Install Playwright Chromium")).toBe("setup");
    expect(classifyStep("UI axe smoke")).toBe("running");
    expect(classifyStep("Typecheck")).toBe("running");

    expect(computePercentiles([10, 20, 30, 40, 100])).toEqual({
      p50: 30,
      p95: 100,
    });

    const summary = summarizeWorkflowRuns({
      name: "check",
      workflowId: 434986150,
      path: ".github/workflows/check.yml",
      runs: [
        makeRun({
          id: 1,
          event: "pull_request",
          conclusion: "success",
          waitSec: 2,
          setupSec: 100,
          runSec: 50,
        }),
        makeRun({
          id: 2,
          event: "pull_request",
          conclusion: "success",
          waitSec: 4,
          setupSec: 120,
          runSec: 70,
        }),
        makeRun({
          id: 3,
          event: "pull_request",
          conclusion: "cancelled",
          waitSec: 999,
          setupSec: 999,
          runSec: 999,
        }),
      ],
    });

    expect(summary.totalCompleted).toBe(3);
    expect(summary.cancelledCount).toBe(1);
    expect(summary.cancelledSharePct).toBe(33.3);

    const allSlice = summary.slices.find(
      (slice) => slice.label === "all non-cancelled",
    );
    expect(allSlice?.runs).toBe(2);
    expect(allSlice?.wallClock).toEqual({ p50: 173, p95: 194 });
    expect(allSlice?.jobs[0]?.waiting).toEqual({ p50: 3, p95: 4 });
    expect(allSlice?.jobs[0]?.setup).toEqual({ p50: 110, p95: 120 });
    expect(allSlice?.jobs[0]?.running).toEqual({ p50: 60, p95: 70 });

    const rendered = formatBaselineMarkdown({
      schemaVersion: 1,
      repository: "comonadhq/almetia",
      commitSha: "0facb6a",
      collectedAt: "2026-12-01T19:00:00Z",
      maxRunsPerWorkflow: 150,
      privateRunnerRateUsdPerMin: 0.008,
      reproductionCommands: ["bun tooling/ci-baseline.ts"],
      workflows: [summary],
      cacheAudit: { runsSampled: 2, jobsSampled: 2, caches: [] },
    });
    expect(rendered).toContain("Cancelled share: 1/3 (33.3%).");
    expect(rendered).toContain("`test -> check`");
  });

  test("[control:ci-baseline-sanitization] committed baseline covers both workflows with zero secret patterns", () => {
    const rawJson = readFileSync(BASELINE_JSON_PATH, "utf8");
    const rawMd = readFileSync(BASELINE_MD_PATH, "utf8");
    const parsed = CommittedBaselineSchema.parse(JSON.parse(rawJson));

    expect(parsed.workflows.map((wf) => wf.name)).toEqual([
      "check",
      "production",
    ]);
    expect(parsed.reproductionCommands.length).toBeGreaterThanOrEqual(3);
    expect(parsed.cacheAudit.caches.length).toBeGreaterThanOrEqual(5);
    expect(rawMd).toContain("## Workflow `check`");
    expect(rawMd).toContain("## Workflow `production`");
    expect(rawMd).toContain("## Cache hit rates");

    const secretPatterns = [
      /ghp_[A-Za-z0-9]{20,}/,
      /github_pat_[A-Za-z0-9_]{20,}/,
      /Bearer\s+[A-Za-z0-9._-]{20,}/,
      /postgresql:\/\/[^@\s]+:[^@\s]+@/,
      /FLY_API_TOKEN\s*=/,
      /VERCEL_TOKEN\s*=/,
    ];
    for (const pattern of secretPatterns) {
      expect(rawJson).not.toMatch(pattern);
      expect(rawMd).not.toMatch(pattern);
    }
  });

  test("[control:public-release-license] root LICENSE, package.json, README, and deploy runbook match AGPL-3.0 on comonadhq/almetia", () => {
    const licenseText = readFileSync(
      resolve(import.meta.dir, "../LICENSE"),
      "utf8",
    );
    expect(licenseText).toContain(
      "Copyright (c) 2026-present Comonad Limited.",
    );
    expect(licenseText).toContain("GNU AFFERO GENERAL PUBLIC LICENSE");
    expect(licenseText).toContain("Version 3, 19 November 2007");

    const rootPkg = z
      .object({ license: z.string() })
      .parse(
        JSON.parse(
          readFileSync(resolve(import.meta.dir, "../package.json"), "utf8"),
        ),
      );
    expect(rootPkg.license).toBe("AGPL-3.0-only");

    const readme = readFileSync(
      resolve(import.meta.dir, "../README.md"),
      "utf8",
    );
    expect(readme).toContain("(./LICENSE)");
    expect(readme).toContain("![Almetia](github.png)");
    expect(
      readFileSync(resolve(import.meta.dir, "../github.png")).length,
    ).toBeGreaterThan(1024);

    const deployRunbook = readFileSync(
      resolve(import.meta.dir, "../docs/runbooks/deploy-production.md"),
      "utf8",
    );
    expect(deployRunbook).toContain("comonadhq/almetia");
    expect(deployRunbook).not.toContain("vahaah/almetia");
  });
});
