import { describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  buildProductionRunsUrl,
  collectBaselineChanges,
  evaluateDeployFreshness,
  evaluateDeployTargets,
  evaluatePerServiceDeployTargets,
  filterNewerRunsPage,
  findRevertedCommitRanges,
  parseTurboAffectedPackages,
  selectDeployJobOutcome,
  selectDeployPublication,
  selectLatestPublishedBaseline,
} from "./ci-deploy-changes";

const PRODUCTION_WORKFLOW_PATH = resolve(
  import.meta.dir,
  "../.github/workflows/production.yml",
);
const API_DOCKERFILE_PATH = resolve(import.meta.dir, "../apps/api/Dockerfile");

const ConcurrencySchema = z.object({
  group: z.string().min(1),
  "cancel-in-progress": z.boolean(),
});

const ProductionWorkflowSchema = z.object({
  permissions: z.record(z.string(), z.string()).optional(),
  concurrency: ConcurrencySchema.optional(),
  jobs: z.record(
    z.string(),
    z.object({
      concurrency: ConcurrencySchema.optional(),
      steps: z.array(
        z.object({
          id: z.string().optional(),
          if: z.string().optional(),
          uses: z.string().optional(),
          run: z.string().optional(),
        }),
      ),
    }),
  ),
});

describe("tooling/ci-deploy-changes", () => {
  test("[control:ci-deploy-graph] evaluates affected deploy services from Turborepo graph outputs and root triggers", () => {
    expect(
      parseTurboAffectedPackages(
        'warning line\n{"packages": ["@almetia/api", "@almetia/app"]}\n',
      ),
    ).toEqual(["@almetia/api", "@almetia/app"]);

    expect(
      evaluateDeployTargets({
        eventName: "push",
        baseSha: "abc1234",
        affectedPackages: ["@almetia/docs"],
        changedFiles: ["apps/docs/content/docs/index.mdx"],
      }),
    ).toEqual({
      api: false,
      web: false,
      app: false,
      docs: true,
      tasks: false,
    });

    expect(
      evaluateDeployTargets({
        eventName: "push",
        baseSha: "abc1234",
        affectedPackages: [],
        changedFiles: [
          "packages/supabase/supabase/migrations/20261202_new.sql",
        ],
      }),
    ).toEqual({
      api: true,
      web: false,
      app: true,
      docs: false,
      tasks: true,
    });

    expect(
      evaluateDeployTargets({
        eventName: "push",
        baseSha: "abc1234",
        affectedPackages: [],
        changedFiles: ["bun.lock"],
      }),
    ).toEqual({
      api: true,
      web: true,
      app: true,
      docs: true,
      tasks: true,
    });

    expect(
      evaluateDeployTargets({
        eventName: "workflow_dispatch",
        baseSha: "",
        affectedPackages: [],
        changedFiles: [],
      }),
    ).toEqual({
      api: true,
      web: true,
      app: true,
      docs: true,
      tasks: true,
    });

    expect(
      evaluatePerServiceDeployTargets({
        eventName: "push",
        baselines: {
          tasks: {
            baseSha: "000000000001",
            isBaseAncestorOfHead: true,
            affectedPackages: ["@almetia/tasks", "@almetia/api"],
            changedFiles: ["apps/tasks/src/index.ts", "apps/api/src/index.ts"],
          },
          api: {
            baseSha: "000000000001",
            isBaseAncestorOfHead: true,
            affectedPackages: ["@almetia/tasks", "@almetia/api"],
            changedFiles: ["apps/tasks/src/index.ts", "apps/api/src/index.ts"],
          },
          app: {
            baseSha: "000000000002",
            isBaseAncestorOfHead: true,
            affectedPackages: ["@almetia/api"],
            changedFiles: ["apps/api/src/index.ts"],
          },
          web: {
            baseSha: "000000000002",
            isBaseAncestorOfHead: true,
            affectedPackages: ["@almetia/api"],
            changedFiles: ["apps/api/src/index.ts"],
          },
          docs: {
            baseSha: undefined,
            isBaseAncestorOfHead: false,
            affectedPackages: [],
            changedFiles: [],
          },
        },
      }),
    ).toEqual({
      tasks: true,
      api: true,
      app: false,
      web: false,
      docs: true,
    });
  });

  test("[control:ci-deploy-concurrency-and-docker] enforces per-service non-cancelling deploy concurrency and pruned Docker install layer before full source copy", () => {
    const workflow = ProductionWorkflowSchema.parse(
      Bun.YAML.parse(readFileSync(PRODUCTION_WORKFLOW_PATH, "utf8")),
    );

    expect(workflow.concurrency).toBeUndefined();

    const deployJobs = [
      "preflight-schema",
      "deploy-tasks",
      "deploy-api",
      "deploy-web",
      "deploy-app",
      "deploy-docs",
    ] as const;

    const groups = new Set<string>();
    for (const jobName of deployJobs) {
      const job = workflow.jobs[jobName];
      expect(job?.concurrency).toBeDefined();
      expect(job?.concurrency?.["cancel-in-progress"]).toBe(false);
      groups.add(job?.concurrency?.group ?? "");
    }
    expect(groups.size).toBe(deployJobs.length);
    expect(workflow.permissions?.actions).toBe("read");
    const runsUrl = buildProductionRunsUrl("comonadhq/almetia", "main");
    expect(runsUrl).toContain("branch=main");
    expect(runsUrl).toContain("per_page=100");
    expect(runsUrl).not.toContain("event=push");

    expect(
      filterNewerRunsPage(
        [
          { id: 103, run_number: 103, head_sha: "ccc" },
          { id: 102, run_number: 102, head_sha: "bbb" },
        ],
        50,
      ),
    ).toEqual({
      newerRuns: [
        { id: 103, run_number: 103, head_sha: "ccc" },
        { id: 102, run_number: 102, head_sha: "bbb" },
      ],
      reachedCurrentRun: false,
    });

    expect(
      filterNewerRunsPage(
        [
          { id: 52, run_number: 52, head_sha: "bbb" },
          { id: 50, run_number: 50, head_sha: "aaa" },
          { id: 49, run_number: 49, head_sha: "000" },
        ],
        50,
      ),
    ).toEqual({
      newerRuns: [{ id: 52, run_number: 52, head_sha: "bbb" }],
      reachedCurrentRun: true,
    });

    expect(
      selectDeployJobOutcome(
        [
          {
            name: "deploy-api",
            status: "completed",
            conclusion: "success",
            run_attempt: 1,
            started_at: "2026-12-01T20:00:00Z",
          },
          {
            name: "deploy-api",
            status: "completed",
            conclusion: "skipped",
            run_attempt: 2,
            started_at: "2026-12-01T20:10:00Z",
          },
        ],
        "deploy-api",
      ),
    ).toEqual({
      status: "completed",
      conclusion: "success",
    });

    expect(
      evaluateDeployFreshness({
        eventName: "push",
        service: "tasks",
        currentRunNumber: 10,
        currentSha: "111111111111",
        latestMainSha: "222222222222",
        isCurrentAncestorOfMain: true,
        newerRuns: [
          {
            runNumber: 11,
            headSha: "222222222222",
            isCurrentAncestorOfRunHead: true,
            jobStatus: "completed",
            jobConclusion: "success",
          },
        ],
      }),
    ).toEqual({
      deploy: false,
      reason: "already-deployed-tasks-by-run-11-222222222222",
    });

    expect(
      evaluateDeployFreshness({
        eventName: "push",
        service: "tasks",
        currentRunNumber: 10,
        currentSha: "111111111111",
        latestMainSha: "222222222222",
        isCurrentAncestorOfMain: true,
        newerRuns: [
          {
            runNumber: 11,
            headSha: "222222222222",
            isCurrentAncestorOfRunHead: true,
            jobStatus: "in_progress",
            jobConclusion: null,
          },
          {
            runNumber: 12,
            headSha: "333333333333",
            isCurrentAncestorOfRunHead: true,
            jobStatus: "completed",
            jobConclusion: "failure",
          },
        ],
      }),
    ).toEqual({
      deploy: true,
      reason: "no-newer-successful-tasks-deploy",
    });

    expect(
      evaluateDeployFreshness({
        eventName: "push",
        service: "api",
        currentRunNumber: 10,
        currentSha: "111111111111",
        latestMainSha: "222222222222",
        isCurrentAncestorOfMain: true,
        newerRuns: [
          {
            runNumber: 11,
            headSha: "222222222222",
            isCurrentAncestorOfRunHead: true,
            jobStatus: "completed",
            jobConclusion: "skipped",
          },
        ],
      }),
    ).toEqual({
      deploy: true,
      reason: "no-newer-successful-api-deploy",
    });

    expect(
      evaluateDeployFreshness({
        eventName: "push",
        service: "web",
        currentRunNumber: 10,
        currentSha: "111111111111",
        latestMainSha: "222222222222",
        isCurrentAncestorOfMain: false,
        newerRuns: [],
      }),
    ).toEqual({
      deploy: false,
      reason: "current-not-ancestor-of-main",
    });

    expect(
      evaluateDeployFreshness({
        eventName: "workflow_dispatch",
        service: "api",
        currentRunNumber: 10,
        currentSha: "111111111111",
        latestMainSha: "222222222222",
        isCurrentAncestorOfMain: true,
        newerRuns: [
          {
            runNumber: 11,
            headSha: "222222222222",
            isCurrentAncestorOfRunHead: true,
            jobStatus: "completed",
            jobConclusion: "success",
          },
        ],
      }),
    ).toEqual({
      deploy: true,
      reason: "manual-dispatch",
    });

    expect(
      selectDeployJobOutcome(
        [
          {
            name: "deploy-api",
            status: "completed",
            conclusion: "success",
            run_attempt: 1,
            started_at: "2026-12-01T20:00:00Z",
            steps: [
              {
                name: "Deploy API to Fly.io",
                status: "completed",
                conclusion: "skipped",
              },
            ],
          },
        ],
        "deploy-api",
      ),
    ).toEqual({
      status: "completed",
      conclusion: "skipped",
    });

    expect(
      selectDeployJobOutcome(
        [
          {
            name: "deploy-web",
            status: "completed",
            conclusion: "failure",
            run_attempt: 1,
            started_at: "2026-12-01T20:00:00Z",
            steps: [
              {
                name: "Deploy web to Vercel (prebuilt)",
                status: "completed",
                conclusion: "success",
              },
              {
                name: "Health probe",
                status: "completed",
                conclusion: "failure",
              },
            ],
          },
        ],
        "deploy-web",
      ),
    ).toEqual({
      status: "completed",
      conclusion: "success",
    });

    expect(
      selectDeployJobOutcome(
        [
          {
            name: "deploy-web",
            status: "in_progress",
            conclusion: null,
            run_attempt: 1,
            started_at: "2026-12-01T20:00:00Z",
            steps: [
              {
                name: "Deploy web to Vercel (prebuilt)",
                status: "completed",
                conclusion: "success",
              },
              {
                name: "Health probe",
                status: "in_progress",
                conclusion: null,
              },
            ],
          },
        ],
        "deploy-web",
      ),
    ).toEqual({
      status: "completed",
      conclusion: "success",
    });

    expect(
      selectDeployJobOutcome(
        [
          {
            name: "deploy-api",
            status: "completed",
            conclusion: "failure",
            run_attempt: 1,
            started_at: "2026-12-01T20:00:00Z",
            steps: [
              {
                name: "Preflight Fly secret check",
                status: "completed",
                conclusion: "failure",
              },
              {
                name: "Deploy API to Fly.io",
                status: "completed",
                conclusion: "skipped",
              },
            ],
          },
        ],
        "deploy-api",
      ),
    ).toEqual({
      status: "completed",
      conclusion: "failure",
    });

    const changesSteps = workflow.jobs.changes?.steps ?? [];
    const graphStep = changesSteps.find(
      (step) =>
        step.id === "graph" &&
        step.run !== undefined &&
        step.run.includes("tooling/ci-deploy-changes.ts") &&
        step.run.includes("--run-number"),
    );
    expect(graphStep).toBeDefined();

    for (const serviceJob of [
      "deploy-tasks",
      "deploy-api",
      "deploy-web",
      "deploy-app",
      "deploy-docs",
    ] as const) {
      const steps = workflow.jobs[serviceJob]?.steps ?? [];
      const freshIdx = steps.findIndex(
        (step) =>
          step.id === "fresh" &&
          step.run !== undefined &&
          step.run.includes("tooling/ci-deploy-changes.ts check-fresh") &&
          step.run.includes("--run-number"),
      );
      expect(freshIdx).toBeGreaterThan(-1);
      for (const afterStep of steps.slice(freshIdx + 1)) {
        expect(afterStep.if).toContain("steps.fresh.outputs.deploy == 'true'");
      }
    }

    const rawWorkflow = readFileSync(PRODUCTION_WORKFLOW_PATH, "utf8");
    expect(rawWorkflow).not.toContain("dorny/paths-filter");
    expect(rawWorkflow).not.toContain("@master");
    expect(rawWorkflow).not.toContain("supabase/setup-cli@");

    const dockerfile = readFileSync(API_DOCKERFILE_PATH, "utf8");
    const copyJsonIdx = dockerfile.indexOf("COPY --from=pruner /app/out/json/");
    const copyLockIdx = dockerfile.indexOf(
      "COPY --from=pruner /app/out/bun.lock",
    );
    const installIdx = dockerfile.indexOf("RUN bun install --frozen-lockfile");
    const copyFullIdx = dockerfile.indexOf("COPY --from=pruner /app/out/full/");

    expect(copyJsonIdx).toBeGreaterThan(-1);
    expect(copyLockIdx).toBeGreaterThan(copyJsonIdx);
    expect(installIdx).toBeGreaterThan(copyLockIdx);
    expect(copyFullIdx).toBeGreaterThan(installIdx);
  });

  test("[control:ci-deploy-revert-safety] triggers corrective deploy when a newer commit reverts pending changes back to the deployed baseline", () => {
    expect(
      findRevertedCommitRanges(
        [
          "__COMMIT__:bbbbbbbbbbbb aaaaaaaaaaaa",
          "apps/web/src/app/page.tsx",
          "",
          "__COMMIT__:aaaaaaaaaaaa 111111111111",
          "apps/web/src/app/page.tsx",
        ].join("\n"),
        [],
      ),
    ).toEqual({
      revertedFiles: ["apps/web/src/app/page.tsx"],
      commitRanges: [{ parentSha: "aaaaaaaaaaaa", sha: "bbbbbbbbbbbb" }],
    });

    expect(
      findRevertedCommitRanges(
        [
          "__COMMIT__:bbbbbbbbbbbb aaaaaaaaaaaa",
          "apps/docs/content/index.mdx",
        ].join("\n"),
        ["apps/docs/content/index.mdx"],
      ),
    ).toEqual({
      revertedFiles: [],
      commitRanges: [],
    });

    const repoDir = mkdtempSync(join(tmpdir(), "almetia-deploy-revert-"));
    try {
      const git = (args: readonly string[]): string => {
        const proc = Bun.spawnSync(["git", ...args], {
          cwd: repoDir,
          stdout: "pipe",
          stderr: "pipe",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
        if (proc.exitCode !== 0) {
          throw new Error(
            `git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`,
          );
        }
        return proc.stdout.toString("utf8").trim();
      };

      git(["init", "-b", "main"]);
      mkdirSync(join(repoDir, "apps/web/src"), { recursive: true });
      writeFileSync(
        join(repoDir, "apps/web/src/page.tsx"),
        "export const v = 1;\n",
      );
      git(["add", "."]);
      git(["commit", "-m", "baseline"]);
      const baselineSha = git(["rev-parse", "HEAD"]);

      writeFileSync(
        join(repoDir, "apps/web/src/page.tsx"),
        "export const v = 2;\n",
      );
      git(["add", "."]);
      git(["commit", "-m", "change web"]);
      const changeSha = git(["rev-parse", "HEAD"]);

      writeFileSync(
        join(repoDir, "apps/web/src/page.tsx"),
        "export const v = 1;\n",
      );
      git(["add", "."]);
      git(["commit", "-m", "revert web"]);
      const revertSha = git(["rev-parse", "HEAD"]);

      const affectedCalls: { readonly base: string; readonly head: string }[] =
        [];
      const changes = collectBaselineChanges(
        baselineSha,
        revertSha,
        repoDir,
        (base, head) => {
          affectedCalls.push({ base, head });
          return base === changeSha && head === revertSha
            ? ["@almetia/web"]
            : [];
        },
      );

      expect(changes.changedFiles).toEqual(["apps/web/src/page.tsx"]);
      expect(changes.affectedPackages).toEqual(["@almetia/web"]);
      expect(affectedCalls).toEqual([
        { base: baselineSha, head: revertSha },
        { base: changeSha, head: revertSha },
      ]);
      expect(
        evaluatePerServiceDeployTargets({
          eventName: "push",
          baselines: {
            web: {
              baseSha: baselineSha,
              isBaseAncestorOfHead: true,
              affectedPackages: changes.affectedPackages,
              changedFiles: changes.changedFiles,
            },
            api: {
              baseSha: baselineSha,
              isBaseAncestorOfHead: true,
              affectedPackages: changes.affectedPackages,
              changedFiles: changes.changedFiles,
            },
            app: {
              baseSha: baselineSha,
              isBaseAncestorOfHead: true,
              affectedPackages: changes.affectedPackages,
              changedFiles: changes.changedFiles,
            },
            docs: {
              baseSha: baselineSha,
              isBaseAncestorOfHead: true,
              affectedPackages: changes.affectedPackages,
              changedFiles: changes.changedFiles,
            },
            tasks: {
              baseSha: baselineSha,
              isBaseAncestorOfHead: true,
              affectedPackages: changes.affectedPackages,
              changedFiles: changes.changedFiles,
            },
          },
        }),
      ).toEqual({
        web: true,
        api: false,
        app: false,
        docs: false,
        tasks: false,
      });
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }

    expect(
      selectDeployPublication(
        [
          {
            name: "deploy-web",
            status: "completed",
            conclusion: "success",
            run_attempt: 1,
            started_at: "2026-12-01T19:55:00Z",
            completed_at: "2026-12-01T20:00:00Z",
            steps: [
              {
                name: "Deploy web to Vercel (prebuilt)",
                status: "completed",
                conclusion: "success",
                completed_at: "2026-12-01T19:59:00Z",
              },
            ],
          },
          {
            name: "deploy-web",
            status: "completed",
            conclusion: "success",
            run_attempt: 2,
            started_at: "2026-12-01T20:25:00Z",
            completed_at: "2026-12-01T20:30:00Z",
            steps: [
              {
                name: "Deploy web to Vercel (prebuilt)",
                status: "completed",
                conclusion: "success",
                completed_at: "2026-12-01T20:29:00Z",
              },
            ],
          },
        ],
        "deploy-web",
      ),
    ).toEqual({
      publishedAtMs: Date.parse("2026-12-01T20:29:00Z"),
      attempt: 2,
    });

    expect(
      selectDeployPublication(
        [
          {
            name: "deploy-web",
            status: "completed",
            conclusion: "success",
            run_attempt: 1,
            started_at: "2026-12-01T19:55:00Z",
            completed_at: "2026-12-01T20:00:00Z",
            steps: [
              {
                name: "Deploy web to Vercel (prebuilt)",
                status: "completed",
                conclusion: "success",
                completed_at: "2026-12-01T19:59:00Z",
              },
            ],
          },
          {
            name: "deploy-web",
            status: "completed",
            conclusion: "success",
            run_attempt: 2,
            started_at: "2026-12-01T20:25:00Z",
            completed_at: "2026-12-01T20:30:00Z",
            steps: [
              {
                name: "Deploy web to Vercel (prebuilt)",
                status: "completed",
                conclusion: "skipped",
                completed_at: "2026-12-01T20:29:00Z",
              },
            ],
          },
        ],
        "deploy-web",
      ),
    ).toEqual({
      publishedAtMs: Date.parse("2026-12-01T19:59:00Z"),
      attempt: 1,
    });

    expect(
      selectLatestPublishedBaseline([
        {
          runNumber: 10,
          headSha: "newnewnewnew",
          publishedAtMs: Date.parse("2026-12-01T20:10:00Z"),
        },
        {
          runNumber: 5,
          headSha: "oldoldoldold",
          publishedAtMs: Date.parse("2026-12-01T20:29:00Z"),
        },
      ]),
    ).toEqual({
      runNumber: 5,
      headSha: "oldoldoldold",
      publishedAtMs: Date.parse("2026-12-01T20:29:00Z"),
    });
  });
});
