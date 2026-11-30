import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  evaluateDeployPreflight,
  extractMigrationVersions,
  loadRequiredMigrationVersions,
  parseFlySecretNames,
} from "./deploy-preflight";

const PRODUCTION_WORKFLOW_PATH = resolve(
  import.meta.dir,
  "../.github/workflows/production.yml",
);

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

  test("production workflow runs preflight before deploy-api executes flyctl deploy", () => {
    const workflow = readFileSync(PRODUCTION_WORKFLOW_PATH, "utf8");
    const deployApiIdx = workflow.indexOf("deploy-api:");
    const preflightIdx = workflow.indexOf("tooling/deploy-preflight.ts");
    const flyDeployIdx = workflow.indexOf("flyctl deploy");

    expect(deployApiIdx).toBeGreaterThan(-1);
    expect(preflightIdx).toBeGreaterThan(deployApiIdx);
    expect(flyDeployIdx).toBeGreaterThan(preflightIdx);
  });
});
