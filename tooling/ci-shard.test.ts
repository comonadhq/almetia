import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  assignShards,
  discoverSuiteFiles,
  estimateFileDurationMs,
  extractPlaywrightFileDurations,
  loadTimingsFile,
  mergeTimingsRunningAverage,
  parseShardSpec,
  planSuitePackageBatches,
  resolveShardPackageConcurrency,
  type ShardReport,
  verifyShardReports,
  writeTimingsFile,
} from "./ci-shard";

const CHECK_WORKFLOW_PATH = resolve(
  import.meta.dir,
  "../.github/workflows/check.yml",
);
const TIMINGS_FILE_PATH = resolve(import.meta.dir, "./ci/test-timings.json");

describe("tooling/ci-shard", () => {
  test("[control:ci-shard-balance] assigns files longest-first to the lightest shard and weighs unmeasured files by bytes * 0.05", () => {
    expect(
      estimateFileDurationMs("a.test.ts", { "a.test.ts": 420 }, 1000),
    ).toBe(420);
    expect(estimateFileDurationMs("new.test.ts", {}, 2000)).toBe(100);
    expect(estimateFileDurationMs("tiny.test.ts", {}, 10)).toBe(1);

    const files = [
      "a.test.ts",
      "b.test.ts",
      "c.test.ts",
      "d.test.ts",
      "e.test.ts",
    ];
    const timings = {
      "a.test.ts": 1000,
      "b.test.ts": 900,
      "c.test.ts": 500,
      "d.test.ts": 450,
    };
    const sizes: Record<string, number> = {
      "e.test.ts": 10_000,
    };
    const shards = assignShards(files, 2, timings, (f) => sizes[f] ?? 100);
    expect(shards).toHaveLength(2);
    expect(shards[0]?.estimatedMs).toBe(1500);
    expect(shards[1]?.estimatedMs).toBe(1850);

    const allAssigned = shards.flatMap((s) => s.files).sort();
    expect(allAssigned).toEqual(files);
    expect(parseShardSpec("2/3")).toEqual({ shardIndex: 2, shardCount: 3 });
    expect(() => parseShardSpec("4/3")).toThrow();
    expect(resolveShardPackageConcurrency("db", 4)).toBe(1);
    expect(resolveShardPackageConcurrency("unit", 2)).toBe(2);

    const grouped = new Map<string, readonly string[]>([
      ["apps/app", ["a.test.tsx", "b.test.tsx", "c.test.tsx", "d.test.tsx"]],
      ["apps/extension", ["build.test.ts", "package.test.ts"]],
      ["packages/schemas", ["search.test.ts"]],
    ]);
    const pkgTimings = {
      "apps/app/a.test.tsx": 7000,
      "apps/app/b.test.tsx": 6000,
      "apps/app/c.test.tsx": 5000,
      "apps/app/d.test.tsx": 4000,
      "apps/extension/build.test.ts": 1000,
      "apps/extension/package.test.ts": 1000,
      "packages/schemas/search.test.ts": 500,
    };
    const unitBatches = planSuitePackageBatches(
      "unit",
      grouped,
      2,
      pkgTimings,
      () => 100,
    );
    const appBatches = unitBatches.filter((b) => b.pkgDir === "apps/app");
    expect(appBatches).toHaveLength(2);
    expect(appBatches.flatMap((b) => b.files).sort()).toEqual([
      "a.test.tsx",
      "b.test.tsx",
      "c.test.tsx",
      "d.test.tsx",
    ]);
    expect(
      unitBatches.filter((b) => b.pkgDir === "apps/extension"),
    ).toHaveLength(1);
    expect(unitBatches[0]?.pkgDir).toBe("apps/app");
    expect(unitBatches[1]?.pkgDir).toBe("apps/app");

    const extensionOnly = new Map<string, readonly string[]>([
      ["apps/extension", ["build.test.ts", "package.test.ts"]],
    ]);
    expect(
      planSuitePackageBatches("unit", extensionOnly, 2, pkgTimings, () => 100),
    ).toHaveLength(1);
    expect(
      planSuitePackageBatches("db", grouped, 2, pkgTimings, () => 100),
    ).toHaveLength(3);
  });

  test("[control:ci-shard-average] merges per-file durations using running average (old + measured) / 2 and extracts Playwright JSON timings", () => {
    const merged = mergeTimingsRunningAverage(
      { "a.test.ts": 100, "old.test.ts": 50 },
      { "a.test.ts": 200, "new.test.ts": 75 },
    );
    expect(merged).toEqual({
      "a.test.ts": 150,
      "new.test.ts": 75,
      "old.test.ts": 50,
    });

    const pwDurations = extractPlaywrightFileDurations({
      suites: [
        {
          file: "ui-smoke.spec.ts",
          specs: [
            { tests: [{ results: [{ duration: 1200 }] }] },
            { tests: [{ results: [{ duration: 14800 }] }] },
          ],
        },
        {
          suites: [
            {
              file: "ui-smoke-web-reader.spec.ts",
              specs: [{ tests: [{ results: [{ duration: 13150.4 }] }] }],
            },
          ],
        },
      ],
    });
    expect(pwDurations).toEqual({
      "tooling/e2e/ui-smoke-web-reader.spec.ts": 13150,
      "tooling/e2e/ui-smoke.spec.ts": 16000,
    });

    const tempDir = mkdtempSync(join(tmpdir(), "almetia-timings-test-"));
    try {
      const targetPath = join(tempDir, "timings.json");
      writeTimingsFile(targetPath, merged);
      expect(loadTimingsFile(targetPath)).toEqual(merged);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("[control:ci-shard-coverage] detects missing files, duplicate files, and imbalance above 15%", () => {
    const expected = ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts"];
    const balancedReports: ShardReport[] = [
      {
        suite: "db",
        shardIndex: 1,
        shardCount: 2,
        wallDurationMs: 10_200,
        files: ["a.test.ts", "c.test.ts"],
        fileDurationsMs: { "a.test.ts": 6000, "c.test.ts": 4200 },
      },
      {
        suite: "db",
        shardIndex: 2,
        shardCount: 2,
        wallDurationMs: 9800,
        files: ["b.test.ts", "d.test.ts"],
        fileDurationsMs: { "b.test.ts": 5800, "d.test.ts": 4000 },
      },
    ];
    const ok = verifyShardReports(expected, balancedReports, 0.15);
    expect(ok.coverageOk).toBe(true);
    expect(ok.balanceOk).toBe(true);
    expect(ok.missing).toEqual([]);
    expect(ok.duplicates).toEqual([]);
    expect(ok.imbalanceRatio).toBeLessThanOrEqual(0.15);

    const [firstReport, secondReport] = balancedReports;
    if (firstReport === undefined || secondReport === undefined) {
      throw new Error("Expected two balanced shard reports");
    }

    const missingOne = verifyShardReports(expected, [firstReport]);
    expect(missingOne.coverageOk).toBe(false);
    expect(missingOne.missing).toEqual(["b.test.ts", "d.test.ts"]);

    const skewed = verifyShardReports(
      expected,
      [
        { ...firstReport, wallDurationMs: 20_000 },
        { ...secondReport, wallDurationMs: 5000 },
      ],
      0.15,
    );
    expect(skewed.coverageOk).toBe(true);
    expect(skewed.balanceOk).toBe(false);
    expect(skewed.imbalanceRatio).toBeGreaterThan(0.15);
  });

  test("[control:ci-shard-workflow] repo timings cover every split UI spec without monolith dominance and workflow keeps required check names", () => {
    const uiFiles = discoverSuiteFiles("ui");
    expect(uiFiles.length).toBeGreaterThanOrEqual(8);
    expect(uiFiles).toContain("tooling/e2e/ui-smoke.spec.ts");
    expect(uiFiles).toContain("tooling/e2e/ui-smoke-experience-m1.spec.ts");

    const timings = loadTimingsFile(TIMINGS_FILE_PATH);
    const uiDurations = uiFiles.map((file) => {
      const ms = timings[file];
      expect(ms).toBeDefined();
      const duration = ms ?? 0;
      expect(Number.isInteger(duration) && duration > 0).toBe(true);
      return duration;
    });
    const totalUiMs = uiDurations.reduce((sum, ms) => sum + ms, 0);
    expect(totalUiMs).toBeGreaterThan(0);
    for (const ms of uiDurations) {
      expect(ms / totalUiMs).toBeLessThanOrEqual(0.35);
    }

    const dbFiles = discoverSuiteFiles("db");
    const unitFiles = discoverSuiteFiles("unit");
    const storageFiles = discoverSuiteFiles("storage");
    expect(dbFiles.length).toBeGreaterThan(30);
    expect(unitFiles.length).toBeGreaterThan(40);
    expect(storageFiles).toContain("tooling/storage/media.storage.test.ts");
    expect(dbFiles.some((file) => file.endsWith(".storage.test.ts"))).toBe(
      false,
    );
    expect(unitFiles.some((file) => file.endsWith(".storage.test.ts"))).toBe(
      false,
    );
    const repoRoot = resolve(import.meta.dir, "..");
    const testToTestImports: string[] = [];
    for (const file of [...dbFiles, ...unitFiles]) {
      const content = readFileSync(resolve(repoRoot, file), "utf8");
      if (/from\s+["'][^"']+\.test(?:\.[cm]?[jt]sx?)?["']/.test(content)) {
        testToTestImports.push(file);
      }
    }
    expect(testToTestImports).toEqual([]);
    expect(Object.keys(timings).length).toBeGreaterThanOrEqual(100);
    for (const ms of Object.values(timings)) {
      expect(Number.isInteger(ms) && ms > 0).toBe(true);
    }

    const workflow = z
      .object({
        jobs: z.record(
          z.string(),
          z.object({
            needs: z.union([z.string(), z.array(z.string())]).optional(),
            strategy: z
              .object({
                matrix: z
                  .object({
                    shard: z.array(z.number().int().positive()).optional(),
                  })
                  .optional(),
              })
              .optional(),
          }),
        ),
      })
      .parse(Bun.YAML.parse(readFileSync(CHECK_WORKFLOW_PATH, "utf8")));

    const uiShardCount =
      workflow.jobs["test-ui-shard"]?.strategy?.matrix?.shard?.length ?? 0;
    expect(uiShardCount).toBeGreaterThanOrEqual(2);
    const uiShards = assignShards(uiFiles, uiShardCount, timings, () => 100);
    const simulatedUiReports: ShardReport[] = uiShards.map((shard) => ({
      suite: "ui",
      shardIndex: shard.shardIndex,
      shardCount: uiShardCount,
      wallDurationMs: shard.estimatedMs,
      files: [...shard.files],
      fileDurationsMs: Object.fromEntries(
        shard.files.map((file) => [file, timings[file] ?? 100]),
      ),
    }));
    const uiCoverage = verifyShardReports(uiFiles, simulatedUiReports, 0.5);
    expect(uiCoverage.coverageOk).toBe(true);
    expect(uiCoverage.missing).toEqual([]);
    expect(uiCoverage.duplicates).toEqual([]);
    const m1Occurrences = simulatedUiReports
      .flatMap((report) => report.files)
      .filter((file) => file === "tooling/e2e/ui-smoke-experience-m1.spec.ts");
    expect(m1Occurrences).toHaveLength(1);

    for (const requiredJob of [
      "static",
      "typecheck",
      "test-db-shard",
      "test",
      "test-unit",
      "test-storage",
      "test-ui-shard",
      "test-ui",
      "build",
      "proof",
      "check",
      "update-test-timings",
    ]) {
      expect(workflow.jobs[requiredJob]).toBeDefined();
    }
  });

  test("[control:ci-shard-timings-artifact] publishes merged timings from main with read-only repository access", () => {
    const source = readFileSync(CHECK_WORKFLOW_PATH, "utf8");
    const { jobs } = z
      .object({
        jobs: z.object({
          "update-test-timings": z.object({
            permissions: z.record(z.string(), z.string()),
            steps: z.array(z.record(z.string(), z.unknown())),
          }),
        }),
      })
      .parse(Bun.YAML.parse(source));
    const job = jobs["update-test-timings"];

    expect(source).not.toContain("git push origin HEAD:main");
    expect(job.permissions).toEqual({ contents: "read" });
    const mergeIndex = job.steps.findIndex(
      (step) =>
        step.run ===
        "bun tooling/ci-shard.ts merge-timings --timings tooling/ci/test-timings.json --reports-dir /tmp/shard-reports",
    );
    expect(mergeIndex).toBeGreaterThanOrEqual(0);
    expect(job.steps.slice(mergeIndex + 1)).toContainEqual(
      expect.objectContaining({
        uses: "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
        with: {
          name: "updated-test-timings",
          path: "tooling/ci/test-timings.json",
          "retention-days": 14,
        },
      }),
    );
  });
});
