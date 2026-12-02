import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  evaluateApiPreflight,
  evaluateDeployPreflight,
  evaluateSchemaPreflight,
  evaluateVercelEnvPreflight,
  evaluateVercelGitConfigPreflight,
  extractMigrationVersions,
  findSensitiveEnvVars,
  loadRequiredMigrationVersions,
  loadVercelConfigEntries,
  parseDeployPreflightMode,
  parseFlySecretNames,
} from "./deploy-preflight";

const PRODUCTION_WORKFLOW_PATH = resolve(
  import.meta.dir,
  "../.github/workflows/production.yml",
);

const WorkflowStepSchema = z.object({
  name: z.string().optional(),
  run: z.string().optional(),
});

const WorkflowJobSchema = z.object({
  needs: z.union([z.string(), z.array(z.string())]).optional(),
  if: z.string().optional(),
  steps: z.array(WorkflowStepSchema),
});

const ProductionWorkflowSchema = z.object({
  jobs: z.record(z.string(), WorkflowJobSchema),
});

function normalizeNeeds(
  needs: string | readonly string[] | undefined,
): readonly string[] {
  if (needs === undefined) return [];
  return typeof needs === "string" ? [needs] : needs;
}

describe("tooling/deploy-preflight [control:deploy-preflight]", () => {
  test("stops API deploy when TRIGGER_SECRET_KEY or a required migration is missing", () => {
    const missingSecret = evaluateDeployPreflight({
      flySecrets: ["DATABASE_URL", "SUPABASE_JWKS_URL"],
      requiredMigrations: ["20261129000000", "20261130010000"],
      appliedMigrations: ["20261129000000", "20261130010000"],
    });
    expect(missingSecret.ok).toBe(false);
    if (!missingSecret.ok) {
      expect(missingSecret.reasons.join("\n")).toContain("TRIGGER_SECRET_KEY");
    }

    const missingMigration = evaluateDeployPreflight({
      flySecrets: ["DATABASE_URL", "TRIGGER_SECRET_KEY"],
      requiredMigrations: ["20261129000000", "20261130010000"],
      appliedMigrations: ["20261129000000"],
    });
    expect(missingMigration.ok).toBe(false);
    if (!missingMigration.ok) {
      expect(missingMigration.reasons.join("\n")).toContain("20261130010000");
    }

    const ready = evaluateDeployPreflight({
      flySecrets: ["DATABASE_URL", "TRIGGER_SECRET_KEY"],
      requiredMigrations: ["20261129000000", "20261130010000"],
      appliedMigrations: ["20261129000000", "20261130010000"],
    });
    expect(ready).toEqual({ ok: true });
  });

  test("extracts migration versions from repo SQL files and parses Fly secrets JSON", () => {
    expect(
      extractMigrationVersions([
        "20261129000000_initial_spine.sql",
        "20261130010000_documents_fetch_error_attempts.sql",
      ]),
    ).toEqual(["20261129000000", "20261130010000"]);

    const repoVersions = loadRequiredMigrationVersions();
    expect(repoVersions).toContain("20261130010000");

    expect(
      parseFlySecretNames(
        JSON.stringify([
          { name: "DATABASE_URL", digest: "abc" },
          { name: "TRIGGER_SECRET_KEY", digest: "def" },
        ]),
      ),
    ).toEqual(["DATABASE_URL", "TRIGGER_SECRET_KEY"]);
  });

  test("production workflow checks schema readiness before deploy-tasks and Fly secrets before deploy-api", () => {
    const rawWorkflow = readFileSync(PRODUCTION_WORKFLOW_PATH, "utf8");
    const parsed = ProductionWorkflowSchema.parse(Bun.YAML.parse(rawWorkflow));

    const preflightSchema = parsed.jobs["preflight-schema"];
    const deployTasks = parsed.jobs["deploy-tasks"];
    const deployApi = parsed.jobs["deploy-api"];
    const deployApp = parsed.jobs["deploy-app"];

    expect(preflightSchema).toBeDefined();
    expect(deployTasks).toBeDefined();
    expect(deployApi).toBeDefined();
    expect(deployApp).toBeDefined();

    const schemaStep = preflightSchema?.steps.find(
      (step) =>
        step.run !== undefined &&
        step.run.includes("tooling/deploy-preflight.ts") &&
        step.run.includes("--mode schema"),
    );
    expect(schemaStep).toBeDefined();
    expect(preflightSchema?.if ?? "").toContain("needs.changes.outputs.tasks");
    expect(preflightSchema?.if ?? "").toContain("needs.changes.outputs.api");

    expect(normalizeNeeds(deployTasks?.needs)).toContain("preflight-schema");
    expect(deployTasks?.if ?? "").toContain(
      "needs.preflight-schema.result == 'success'",
    );

    expect(normalizeNeeds(deployApi?.needs)).toContain("preflight-schema");
    expect(normalizeNeeds(deployApi?.needs)).toContain("deploy-tasks");
    expect(deployApi?.if ?? "").toContain(
      "needs.preflight-schema.result == 'success'",
    );

    const apiSteps = deployApi?.steps ?? [];
    const apiPreflightIdx = apiSteps.findIndex(
      (step) =>
        step.run !== undefined &&
        step.run.includes("tooling/deploy-preflight.ts") &&
        step.run.includes("--mode api"),
    );
    const flyDeployIdx = apiSteps.findIndex(
      (step) => step.run !== undefined && step.run.includes("flyctl deploy"),
    );
    expect(apiPreflightIdx).toBeGreaterThan(-1);
    expect(flyDeployIdx).toBeGreaterThan(apiPreflightIdx);

    expect(normalizeNeeds(deployApp?.needs)).toContain("preflight-schema");
    expect(deployApp?.if ?? "").toContain("needs.preflight-schema.result");
  });

  test("parses deploy-preflight CLI modes and evaluates schema and api checks independently", () => {
    expect(parseDeployPreflightMode([])).toEqual({ ok: true, mode: "all" });
    expect(parseDeployPreflightMode(["--mode", "schema"])).toEqual({
      ok: true,
      mode: "schema",
    });
    expect(parseDeployPreflightMode(["--mode=api"])).toEqual({
      ok: true,
      mode: "api",
    });
    expect(parseDeployPreflightMode(["--mode", "vercel-env"])).toEqual({
      ok: true,
      mode: "vercel-env",
      filePath: ".vercel/.env.production.local",
    });
    expect(
      parseDeployPreflightMode(["--mode=vercel-env", "--file=/tmp/custom.env"]),
    ).toEqual({
      ok: true,
      mode: "vercel-env",
      filePath: "/tmp/custom.env",
    });
    expect(
      parseDeployPreflightMode(["--mode", "api", "--file", "/tmp/a"]).ok,
    ).toBe(false);
    expect(
      parseDeployPreflightMode(["--mode", "vercel-env", "--file"]).ok,
    ).toBe(false);
    expect(parseDeployPreflightMode(["--mode", "invalid"]).ok).toBe(false);
    expect(parseDeployPreflightMode(["--mode"]).ok).toBe(false);
    expect(parseDeployPreflightMode(["--unknown"]).ok).toBe(false);

    expect(
      evaluateSchemaPreflight({
        requiredMigrations: ["20261129000000", "20261130010000"],
        appliedMigrations: ["20261129000000"],
      }),
    ).toEqual({
      ok: false,
      reasons: ["Pending schema migration not applied: 20261130010000"],
    });
    expect(
      evaluateSchemaPreflight({
        requiredMigrations: ["20261129000000", "20261130010000"],
        appliedMigrations: ["20261129000000", "20261130010000"],
      }),
    ).toEqual({ ok: true });

    expect(evaluateApiPreflight({ flySecrets: ["DATABASE_URL"] })).toEqual({
      ok: false,
      reasons: ["Missing required Fly secret: TRIGGER_SECRET_KEY"],
    });
    expect(
      evaluateApiPreflight({
        flySecrets: ["DATABASE_URL", "TRIGGER_SECRET_KEY"],
      }),
    ).toEqual({ ok: true });

    const preflightScript = resolve(import.meta.dir, "./deploy-preflight.ts");
    const envWithoutDb: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && key !== "DATABASE_URL") {
        envWithoutDb[key] = value;
      }
    }
    const missingDbRun = Bun.spawnSync(
      ["bun", preflightScript, "--mode", "schema"],
      {
        env: envWithoutDb,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(missingDbRun.exitCode).toBe(1);
    expect(new TextDecoder().decode(missingDbRun.stderr)).toContain(
      "DATABASE_URL is required",
    );

    const invalidModeRun = Bun.spawnSync(
      ["bun", preflightScript, "--mode", "bogus"],
      {
        env: envWithoutDb,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(invalidModeRun.exitCode).toBe(1);
    expect(new TextDecoder().decode(invalidModeRun.stderr)).toContain(
      "Unknown --mode value: bogus",
    );
  });

  test("rejects pulled Vercel env files containing [SENSITIVE] placeholders without leaking values [control:vercel-env-placeholder]", () => {
    const dirtyContent = [
      "# Created by Vercel CLI",
      'NEXT_PUBLIC_API_URL="[SENSITIVE]"',
      "NEXT_PUBLIC_OTHER_KEY=[SENSITIVE] # inline comment",
      "export EXPORTED_KEY='[SENSITIVE]'",
      'SUPABASE_ANON_KEY="SUPER_SECRET_TOKEN_DO_NOT_PRINT_98765"',
      'NEXT_PUBLIC_APP_URL="https://app.almetia.com"',
      "",
    ].join("\n");

    expect(findSensitiveEnvVars(dirtyContent)).toEqual([
      "NEXT_PUBLIC_API_URL",
      "NEXT_PUBLIC_OTHER_KEY",
      "EXPORTED_KEY",
    ]);

    const dirtyVerdict = evaluateVercelEnvPreflight(dirtyContent);
    expect(dirtyVerdict.ok).toBe(false);
    if (!dirtyVerdict.ok) {
      const joined = dirtyVerdict.reasons.join("\n");
      expect(joined).toContain("NEXT_PUBLIC_API_URL");
      expect(joined).toContain("NEXT_PUBLIC_OTHER_KEY");
      expect(joined).toContain("EXPORTED_KEY");
      expect(joined).not.toContain("SUPER_SECRET_TOKEN_DO_NOT_PRINT_98765");
    }

    const cleanContent = [
      "# Created by Vercel CLI",
      'NEXT_PUBLIC_API_URL="https://api.almetia.com"',
      "NEXT_PUBLIC_APP_URL=https://app.almetia.com",
      'NEXT_PUBLIC_LABEL="not a placeholder [SENSITIVE] suffix"',
      'MULTILINE_CERT="header\nEMBEDDED=[SENSITIVE]\nfooter"',
      "",
    ].join("\n");
    expect(findSensitiveEnvVars(cleanContent)).toEqual([]);
    expect(evaluateVercelEnvPreflight(cleanContent)).toEqual({ ok: true });

    const dir = mkdtempSync(join(tmpdir(), "almetia-vercel-env-"));
    try {
      const dirtyPath = join(dir, ".env.dirty");
      const cleanPath = join(dir, ".env.clean");
      const missingPath = join(dir, ".env.missing");
      writeFileSync(dirtyPath, dirtyContent, "utf8");
      writeFileSync(cleanPath, cleanContent, "utf8");

      const preflightScript = resolve(import.meta.dir, "./deploy-preflight.ts");

      const dirtyRun = Bun.spawnSync(
        ["bun", preflightScript, "--mode", "vercel-env", "--file", dirtyPath],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(dirtyRun.exitCode).toBe(1);
      const dirtyStderr = new TextDecoder().decode(dirtyRun.stderr);
      const dirtyStdout = new TextDecoder().decode(dirtyRun.stdout);
      expect(dirtyStderr).toContain("NEXT_PUBLIC_API_URL");
      expect(dirtyStderr).toContain("NEXT_PUBLIC_OTHER_KEY");
      expect(dirtyStderr).toContain("EXPORTED_KEY");
      expect(dirtyStderr + dirtyStdout).not.toContain(
        "SUPER_SECRET_TOKEN_DO_NOT_PRINT_98765",
      );

      const cleanRun = Bun.spawnSync(
        ["bun", preflightScript, "--mode", "vercel-env", "--file", cleanPath],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(cleanRun.exitCode).toBe(0);

      const missingRun = Bun.spawnSync(
        ["bun", preflightScript, "--mode", "vercel-env", "--file", missingPath],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(missingRun.exitCode).toBe(1);
      expect(new TextDecoder().decode(missingRun.stderr)).toContain(
        missingPath,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("production workflow guards deploy-web, deploy-app, and deploy-docs between vercel pull and vercel build [control:vercel-env-workflow]", () => {
    const rawWorkflow = readFileSync(PRODUCTION_WORKFLOW_PATH, "utf8");
    const parsed = ProductionWorkflowSchema.parse(Bun.YAML.parse(rawWorkflow));

    for (const jobName of ["deploy-web", "deploy-app", "deploy-docs"]) {
      const job = parsed.jobs[jobName];
      expect(job).toBeDefined();
      const deployStep = job?.steps.find(
        (step) => step.run !== undefined && step.run.includes("vercel pull"),
      );
      expect(deployStep?.run).toBeDefined();
      const script = deployStep?.run ?? "";
      const pullIdx = script.indexOf("vercel pull");
      const guardIdx = script.indexOf(
        "bun tooling/deploy-preflight.ts --mode vercel-env --file .vercel/.env.production.local",
      );
      const buildIdx = script.indexOf("vercel build");
      expect(pullIdx).toBeGreaterThan(-1);
      expect(guardIdx).toBeGreaterThan(pullIdx);
      expect(buildIdx).toBeGreaterThan(guardIdx);
    }
  });

  test("rejects missing, malformed, or main-enabled Vercel git configs while keeping preview deploys allowed [control:vercel-git-config-policy]", () => {
    expect(evaluateVercelGitConfigPreflight([])).toEqual({
      ok: false,
      reasons: ["No Vercel configs supplied"],
    });

    expect(
      evaluateVercelGitConfigPreflight([
        { path: "apps/web/vercel.json", raw: null },
        { path: "apps/docs/vercel.json", raw: "{not json" },
        {
          path: "apps/app/vercel.json",
          raw: JSON.stringify({ framework: "nextjs" }),
        },
        {
          path: "apps/preview-blocked/vercel.json",
          raw: JSON.stringify({ git: { deploymentEnabled: false } }),
        },
        {
          path: "apps/main-enabled/vercel.json",
          raw: JSON.stringify({ git: { deploymentEnabled: { main: true } } }),
        },
      ]),
    ).toEqual({
      ok: false,
      reasons: [
        "Missing Vercel config: apps/web/vercel.json",
        "Invalid JSON in Vercel config: apps/docs/vercel.json",
        "Vercel config must set git.deploymentEnabled.main to false: apps/app/vercel.json",
        "Vercel config must set git.deploymentEnabled.main to false: apps/preview-blocked/vercel.json",
        "Vercel config must set git.deploymentEnabled.main to false: apps/main-enabled/vercel.json",
      ],
    });

    expect(
      evaluateVercelGitConfigPreflight([
        {
          path: "apps/app/vercel.json",
          raw: JSON.stringify({
            framework: "nextjs",
            git: { deploymentEnabled: { main: false } },
          }),
        },
      ]),
    ).toEqual({ ok: true });
  });

  test("every Vercel app disables Git auto-deploys on main while keeping apps/app build settings [control:vercel-git-config-repo]", () => {
    expect(evaluateVercelGitConfigPreflight(loadVercelConfigEntries())).toEqual(
      { ok: true },
    );

    const appConfigPath = resolve(import.meta.dir, "../apps/app/vercel.json");
    const appConfig = z
      .object({
        framework: z.string(),
        installCommand: z.string(),
        buildCommand: z.string(),
        git: z.object({
          deploymentEnabled: z.object({
            main: z.literal(false),
          }),
        }),
      })
      .parse(JSON.parse(readFileSync(appConfigPath, "utf8")));

    expect(appConfig).toEqual({
      framework: "nextjs",
      installCommand: "cd ../.. && bun install --frozen-lockfile",
      buildCommand: "cd ../.. && bun run --cwd apps/app build",
      git: {
        deploymentEnabled: {
          main: false,
        },
      },
    });
  });
});
