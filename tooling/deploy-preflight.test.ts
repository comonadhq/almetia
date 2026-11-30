import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import {
  evaluateApiPreflight,
  evaluateDeployPreflight,
  evaluateSchemaPreflight,
  extractMigrationVersions,
  loadRequiredMigrationVersions,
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
});
