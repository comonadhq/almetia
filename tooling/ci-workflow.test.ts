import { describe, expect, test } from "bun:test";
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  buildCiSupabaseConfig,
  buildReservedPortRange,
  prepareCiSupabaseWorkdir,
} from "./ci-supabase";
import {
  buildTurboFilterArgs,
  buildTurboTestArgs,
  buildUiAppTurboArgs,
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
const PRODUCTION_WORKFLOW_PATH = resolve(
  import.meta.dir,
  "../.github/workflows/production.yml",
);

const StepSchema = z.object({
  name: z.string().optional(),
  if: z.string().optional(),
  run: z.string().optional(),
  uses: z.string().optional(),
  with: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional(),
  "continue-on-error": z.boolean().optional(),
});

const JobSchema = z.object({
  needs: z.union([z.string(), z.array(z.string())]).optional(),
  if: z.string().optional(),
  strategy: z
    .object({
      matrix: z.object({ shard: z.array(z.number().int().positive()) }),
    })
    .optional(),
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
    expect(buildUiAppTurboArgs()).toEqual([
      "bunx",
      "--no-install",
      "turbo",
      "run",
      "build",
      "--filter=@almetia/app",
      "--filter=@almetia/extension",
    ]);
  });

  test("[control:ci-parallel-contract] [criterion:B11-PKG-3] check workflow preserves required names, protects main and merge_group from cancellation, and runs independent checks in parallel", () => {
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
      "select-tests",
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

    const unitShard = parsed.jobs["test-unit-shard"];
    expect(normalizeNeeds(unitShard?.needs)).toEqual(["select-tests"]);
    expect(unitShard?.strategy?.matrix.shard).toEqual([1, 2]);
    const unitRun = unitShard?.steps.find((step) =>
      step.run?.includes("run-unit"),
    );
    expect(unitRun?.run).toContain(
      "run-unit --shard ${{ matrix.shard }}/${{ strategy.job-total }} --files-json /tmp/selected-unit.json",
    );
    const upload = unitShard?.steps.find((step) =>
      step.uses?.startsWith("actions/upload-artifact@"),
    );
    expect(upload?.if).toBeUndefined();
    expect(upload?.with?.name).toBe("shard-report-unit-${{ matrix.shard }}");
    expect(upload?.with?.["if-no-files-found"]).toBe("error");
    const unit = parsed.jobs["test-unit"];
    expect(normalizeNeeds(unit?.needs)).toEqual([
      "select-tests",
      "test-unit-shard",
    ]);
    expect(
      unit?.steps.some((step) => step.with?.pattern === "shard-report-unit-*"),
    ).toBe(true);
    expect(
      unit?.steps.some((step) =>
        step.run?.includes(
          "verify --suite unit --expected-files-json /tmp/selected-unit.json",
        ),
      ),
    ).toBe(true);
    expect(normalizeNeeds(parsed.jobs["test-db-shard"]?.needs)).toEqual([
      "select-tests",
    ]);
    expect(normalizeNeeds(parsed.jobs["test-storage"]?.needs)).toEqual([
      "select-tests",
    ]);
    const storageSteps = parsed.jobs["test-storage"]?.steps ?? [];
    const storageSkipStep = storageSteps.find((step) =>
      step.name?.includes("Skip storage suite"),
    );
    expect(storageSkipStep?.if ?? "").toContain("mode != 'full'");
    const storageFailStep = storageSteps.find(
      (step) =>
        (step.if ?? "").includes("mode == 'full'") &&
        (step.if ?? "").includes("run_storage != 'true'"),
    );
    expect(storageFailStep?.run ?? "").toContain("exit 1");
    const uiShard = parsed.jobs["test-ui-shard"];
    expect(normalizeNeeds(uiShard?.needs)).toEqual(["select-tests"]);
    expect(uiShard?.strategy?.matrix.shard).toEqual([1, 2, 3]);
    const uiRun = uiShard?.steps.find((step) => step.run?.includes("run-ui"));
    expect(uiRun?.run).toContain(
      "run-ui --shard ${{ matrix.shard }}/${{ strategy.job-total }} --files-json /tmp/selected-ui.json",
    );
    const uiUpload = uiShard?.steps.find((step) =>
      step.uses?.startsWith("actions/upload-artifact@"),
    );
    expect(uiUpload?.with?.name).toBe("shard-report-ui-${{ matrix.shard }}");
    expect(uiUpload?.with?.["if-no-files-found"]).toBe("error");
    expect(normalizeNeeds(parsed.jobs.test?.needs)).toEqual([
      "select-tests",
      "test-db-shard",
    ]);
    expect(normalizeNeeds(parsed.jobs["test-ui"]?.needs)).toEqual([
      "select-tests",
      "test-ui-shard",
    ]);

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

    const parsedProduction = z
      .object({
        jobs: z.record(z.string(), JobSchema),
      })
      .parse(Bun.YAML.parse(readFileSync(PRODUCTION_WORKFLOW_PATH, "utf8")));
    const productionStaticSteps = (
      parsedProduction.jobs.static?.steps ?? []
    ).filter((step) =>
      [
        "Lint",
        "React Doctor",
        "Format check",
        "Boundaries check",
        "Schema drift",
      ].includes(step.name ?? ""),
    );
    expect(productionStaticSteps.length).toBe(5);
    expect(
      productionStaticSteps.some((step) =>
        step.run?.includes("bun run lint:react-doctor"),
      ),
    ).toBe(true);
    expect(
      productionStaticSteps.some((step) =>
        step.run?.includes("bun run format:check"),
      ),
    ).toBe(true);
    for (const step of productionStaticSteps) {
      expect(step.if ?? "").toContain("!cancelled()");
    }

    const rollupNeeds = normalizeNeeds(parsed.jobs.check?.needs);
    for (const jobName of [
      "static",
      "typecheck",
      "select-tests",
      "test",
      "test-unit",
      "test-storage",
      "test-ui",
      "build",
      "proof",
      "budgets",
    ]) {
      expect(rollupNeeds).toContain(jobName);
    }

    const proofSteps = parsed.jobs.proof?.steps ?? [];
    expect(proofSteps.some((step) => step.run?.includes("bun install"))).toBe(
      false,
    );

    const buildSteps = parsed.jobs.build?.steps ?? [];
    expect(
      buildSteps.some((step) =>
        step.run?.includes("bun run --filter=@almetia/extension package"),
      ),
    ).toBe(true);
    const uploadZipsStep = buildSteps.find(
      (step) =>
        step.uses ===
          "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02" &&
        step.with?.name === "extension-store-zips",
    );
    expect(uploadZipsStep?.with?.path).toBe(
      "apps/extension/dist/packages/*.zip",
    );
    expect(uploadZipsStep?.with?.["if-no-files-found"]).toBe("error");

    const ipA = derivePerUserClientIp("Bearer user-token-a");
    const ipB = derivePerUserClientIp("Bearer user-token-b");
    expect(ipA).toMatch(/^10\.250\.\d+\.\d+$/);
    expect(ipB).toMatch(/^10\.250\.\d+\.\d+$/);
    expect(ipA).not.toBe(ipB);
    expect(derivePerUserClientIp(null)).toBe("10.250.0.1");
  });

  test("[control:ci-cache-contract] non-proof jobs use blobless checkout, proof keeps full blobs, and caches exclude secrets and .env files", () => {
    const rawCheck = readFileSync(CHECK_WORKFLOW_PATH, "utf8");
    const parsed = CheckWorkflowSchema.parse(Bun.YAML.parse(rawCheck));

    const browserSetup = parsed.jobs["test-ui-shard"]?.steps.find((step) =>
      step.run?.includes("PW_CACHE_HIT"),
    );
    expect(browserSetup?.run).toContain(
      'pw_libs=$(ldd "${pw_bins[@]}" 2>/dev/null) &&',
    );
    expect(browserSetup?.run).toContain('[[ "$pw_libs" != *"not found"* ]]');

    for (const jobName of [
      "static",
      "typecheck",
      "select-tests",
      "test-unit",
      "test-unit-shard",
      "test-db-shard",
      "test",
      "test-storage",
      "test-ui-shard",
      "test-ui",
      "build",
      "budgets",
    ]) {
      const checkoutStep = parsed.jobs[jobName]?.steps.find((step) =>
        step.uses?.startsWith("actions/checkout@"),
      );
      expect(checkoutStep?.with?.filter).toBe("blob:none");
      expect(checkoutStep?.with?.["fetch-depth"]).toBe(0);
    }

    const proofCheckout = parsed.jobs.proof?.steps.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(proofCheckout?.with?.["fetch-depth"]).toBe(0);
    expect(proofCheckout?.with?.filter).toBeUndefined();

    const actionFiles = [
      "../.github/workflows/check.yml",
      "../.github/actions/setup-workspace/action.yml",
      "../.github/actions/setup-supabase-cli/action.yml",
    ];
    for (const rel of actionFiles) {
      const text = readFileSync(resolve(import.meta.dir, rel), "utf8");
      expect(text).not.toMatch(/secrets\./);
      expect(text).not.toMatch(/\.env/);
      expect(text).not.toMatch(/supabase\/setup-cli@/);
    }

    const setupWorkspaceText = readFileSync(
      resolve(import.meta.dir, "../.github/actions/setup-workspace/action.yml"),
      "utf8",
    );
    expect(setupWorkspaceText).not.toContain("~/.bun/install/cache");

    const turboConfig = z
      .object({
        tasks: z.object({
          build: z.object({ env: z.array(z.string()) }),
        }),
      })
      .parse(
        JSON.parse(
          readFileSync(resolve(import.meta.dir, "../turbo.json"), "utf8"),
        ),
      );
    expect(turboConfig.tasks.build.env).toContain("NEXT_PUBLIC_*");

    const rawToml = readFileSync(
      resolve(import.meta.dir, "../packages/supabase/supabase/config.toml"),
      "utf8",
    );
    const renderedToml = buildCiSupabaseConfig(rawToml, {
      portOffset: 100,
      projectId: "almetia-shard-1",
    });
    const parsedToml = z
      .object({
        project_id: z.string(),
        api: z.object({ port: z.number() }),
        db: z.object({ port: z.number(), shadow_port: z.number() }),
        realtime: z.object({ enabled: z.boolean() }),
        storage: z.object({ enabled: z.boolean() }),
        auth: z.object({ enabled: z.boolean() }),
      })
      .parse(Bun.TOML.parse(renderedToml));
    expect(parsedToml.project_id).toBe("almetia-shard-1");
    expect(parsedToml.api.port).toBe(55021);
    expect(parsedToml.db.port).toBe(55022);
    expect(parsedToml.db.shadow_port).toBe(55020);
    expect(parsedToml.realtime.enabled).toBe(false);
    expect(parsedToml.storage.enabled).toBe(true);
    expect(parsedToml.auth.enabled).toBe(true);
    expect(buildReservedPortRange(0)).toBe("54920-54929");
    expect(buildReservedPortRange(100)).toBe("55020-55029");

    const tempWorkdir = mkdtempSync(join(tmpdir(), "almetia-sb-test-"));
    try {
      prepareCiSupabaseWorkdir(
        resolve(import.meta.dir, "../packages/supabase/supabase"),
        tempWorkdir,
      );
      const writtenToml = readFileSync(
        join(tempWorkdir, "supabase/config.toml"),
        "utf8",
      );
      expect(writtenToml).toContain("[realtime]\nenabled = false");
      expect(writtenToml).toContain("[storage]\nenabled = true");
      expect(
        lstatSync(join(tempWorkdir, "supabase/templates")).isSymbolicLink(),
      ).toBe(false);
    } finally {
      rmSync(tempWorkdir, { recursive: true, force: true });
    }
  });
});
