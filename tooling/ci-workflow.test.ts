import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  buildTurboFilterArgs,
  buildTurboTestArgs,
  DB_TEST_PACKAGES,
  discoverTestableWorkspacePackages,
  partitionWorkspaceTestPackages,
  resolveTurboTestConcurrency,
} from "./ci-workflow";
import { derivePerUserClientIp } from "./e2e/ui-smoke-api";

const CHECK_WORKFLOW_PATH = resolve(
  import.meta.dir,
  "../.github/workflows/check.yml",
);

const StepSchema = z.object({
  name: z.string().optional(),
  if: z.string().optional(),
  run: z.string().optional(),
  uses: z.string().optional(),
  "continue-on-error": z.boolean().optional(),
});

const JobSchema = z.object({
  needs: z.union([z.string(), z.array(z.string())]).optional(),
  if: z.string().optional(),
  steps: z.array(StepSchema),
});

const CheckWorkflowSchema = z.object({
  concurrency: z.object({
    group: z.string(),
    "cancel-in-progress": z.union([z.string(), z.boolean()]),
  }),
  jobs: z.record(z.string(), JobSchema),
});

function normalizeNeeds(
  needs: string | readonly string[] | undefined,
): readonly string[] {
  if (needs === undefined) return [];
  return typeof needs === "string" ? [needs] : needs;
}

describe("tooling/ci-workflow", () => {
  test("[control:ci-suite-partition] partitions every testable workspace package cleanly between unit and db jobs", () => {
    const all = discoverTestableWorkspacePackages();
    const partition = partitionWorkspaceTestPackages(all);

    expect(all.length).toBeGreaterThanOrEqual(21);
    expect(partition.db).toEqual([...DB_TEST_PACKAGES].sort());
    expect(partition.unit.length + partition.db.length).toBe(all.length);

    const combined = [...partition.unit, ...partition.db].sort();
    expect(combined).toEqual([...all]);

    const overlap = partition.unit.filter((pkg) => partition.db.includes(pkg));
    expect(overlap).toEqual([]);

    const repoRoot = resolve(import.meta.dir, "..");
    const dbRefInUnitTests: string[] = [];
    for (const parent of ["apps", "packages"]) {
      const parentPath = join(repoRoot, parent);
      for (const entry of readdirSync(parentPath).sort()) {
        const pkgDir = join(parentPath, entry);
        let pkgName = "";
        try {
          const parsed = z
            .object({ name: z.string() })
            .parse(
              JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")),
            );
          pkgName = parsed.name;
        } catch {
          continue;
        }
        if (!partition.unit.includes(pkgName)) continue;
        const glob = new Bun.Glob("**/*.test.{ts,tsx}");
        for (const rel of glob.scanSync({ cwd: pkgDir })) {
          const text = readFileSync(join(pkgDir, rel), "utf8");
          if (
            text.includes("bootSpaceDb") ||
            text.includes("ALMETIA_TEST_DATABASE_URL")
          ) {
            dbRefInUnitTests.push(`${parent}/${entry}/${rel}`);
          }
        }
      }
    }
    expect(dbRefInUnitTests).toEqual([]);
    expect(buildTurboFilterArgs(["@almetia/api", "@almetia/db"])).toEqual([
      "--filter=@almetia/api",
      "--filter=@almetia/db",
    ]);
    expect(resolveTurboTestConcurrency(2)).toBe(2);
    expect(resolveTurboTestConcurrency(0)).toBe(1);
    expect(buildTurboTestArgs(["@almetia/domain-recall"], 2)).toEqual([
      "bunx",
      "--no-install",
      "turbo",
      "run",
      "test",
      "--only",
      "--continue",
      "--concurrency=2",
      "--filter=@almetia/domain-recall",
    ]);
  });

  test("[control:ci-parallel-contract] check workflow preserves required names, protects main and merge_group from cancellation, and runs independent checks in parallel", () => {
    const raw = readFileSync(CHECK_WORKFLOW_PATH, "utf8");
    const parsed = CheckWorkflowSchema.parse(Bun.YAML.parse(raw));

    const cancelExpr = String(parsed.concurrency["cancel-in-progress"]);
    expect(cancelExpr).toContain("refs/heads/main");
    expect(cancelExpr).toContain("merge_group");
    expect(parsed.concurrency.group).toContain("merge_group");
    expect(parsed.concurrency.group).toContain("github.run_id");
    expect(parsed.concurrency.group).not.toContain("github.sha");

    for (const requiredJob of ["static", "test", "build", "proof", "check"]) {
      expect(parsed.jobs[requiredJob]).toBeDefined();
    }

    const parallelJobs = [
      "static",
      "typecheck",
      "test-unit",
      "test",
      "test-ui",
      "build",
      "proof",
    ] as const;

    for (const jobName of parallelJobs) {
      const job = parsed.jobs[jobName];
      expect(job).toBeDefined();
      expect(normalizeNeeds(job?.needs)).toEqual([]);
      for (const step of job?.steps ?? []) {
        expect(step["continue-on-error"]).not.toBe(true);
      }
    }

    const staticCheckSteps = (parsed.jobs.static?.steps ?? []).filter((step) =>
      [
        "Lint",
        "React Doctor",
        "Format check",
        "Boundaries check",
        "Schema drift",
      ].includes(step.name ?? ""),
    );
    expect(staticCheckSteps.length).toBe(5);
    for (const step of staticCheckSteps) {
      expect(step.if ?? "").toContain("!cancelled()");
    }

    const rollupNeeds = normalizeNeeds(parsed.jobs.check?.needs);
    for (const jobName of parallelJobs) {
      expect(rollupNeeds).toContain(jobName);
    }

    const proofSteps = parsed.jobs.proof?.steps ?? [];
    expect(proofSteps.some((step) => step.run?.includes("bun install"))).toBe(
      false,
    );

    const ipA = derivePerUserClientIp("Bearer user-token-a");
    const ipB = derivePerUserClientIp("Bearer user-token-b");
    expect(ipA).toMatch(/^10\.250\.\d+\.\d+$/);
    expect(ipB).toMatch(/^10\.250\.\d+\.\d+$/);
    expect(ipA).not.toBe(ipB);
    expect(derivePerUserClientIp(null)).toBe("10.250.0.1");
  });
});
