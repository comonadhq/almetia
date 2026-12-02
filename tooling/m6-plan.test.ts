import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  buildReverseImportGraph,
  loadFullSuiteInputsConfig,
  selectAffectedTests,
} from "./ci-affected";

export type PlanDocumentText = string;

export interface M6WaveGateVerdict {
  readonly m5Exited: boolean;
  readonly m6Active: boolean;
  readonly wave1Only: boolean;
  readonly dependenciesValid: boolean;
}

const PLAN_DIR = path.resolve(import.meta.dir, "../docs/plans/almetia-pilot");
const ADR_PATH = path.resolve(
  import.meta.dir,
  "../docs/adr/0010-agent-grants-scope-mcp-clients-to-projects-through-an-agent-role.md",
);

export function readPlanDocument(fileName: string): PlanDocumentText {
  return readFileSync(path.join(PLAN_DIR, fileName), "utf8");
}

export function checkM6PlanWaveGate(
  indexText: PlanDocumentText,
): M6WaveGateVerdict {
  const m5Exited =
    /### M5 A paying pilot reader finishes the whole loop\n\nState\. exited/.test(
      indexText,
    ) &&
    !existsSync(path.join(PLAN_DIR, "B16.md")) &&
    !existsSync(path.join(PLAN_DIR, "B17.md")) &&
    !existsSync(path.join(PLAN_DIR, "B18.md")) &&
    existsSync(ADR_PATH);
  const m6Active =
    /### M6 Agents read and write only the Projects that a grant names\n\nState\. now/.test(
      indexText,
    );
  const b19 = readPlanDocument("B19.md");
  const b20 = readPlanDocument("B20.md");
  const b21 = readPlanDocument("B21.md");
  const b22 = readPlanDocument("B22.md");

  const wave1Only =
    b19.includes("execute: [B19/S1]") &&
    b20.includes("execute: none") &&
    b21.includes("execute: none") &&
    b22.includes("execute: none");
  const dependenciesValid =
    b20.includes("Depends on. B19/S1.") &&
    b21.includes("Depends on. B20/S1.") &&
    b22.includes("Depends on. B21/S1.");

  return { m5Exited, m6Active, wave1Only, dependenciesValid };
}

describe("M6 plan structure", () => {
  test("[control:m6-plan-exit] M5 is exited, M5 briefs are removed, ADR 0010 exists, and M6 is active", () => {
    const verdict = checkM6PlanWaveGate(readPlanDocument("index.md"));
    expect(verdict.m5Exited).toBe(true);
    expect(verdict.m6Active).toBe(true);
  });

  test("[control:m6-plan-waves] M6 briefs declare sequential dependencies and activate only B19/S1", () => {
    const verdict = checkM6PlanWaveGate(readPlanDocument("index.md"));
    expect(verdict.wave1Only).toBe(true);
    expect(verdict.dependenciesValid).toBe(true);
  });

  test("CI affected-test selector runs tooling/m6-plan.test.ts for pilot plan and ADR edits", () => {
    const config = loadFullSuiteInputsConfig();
    const graph = buildReverseImportGraph();
    for (const changedFile of [
      "docs/plans/almetia-pilot/B19.md",
      "docs/adr/0010-agent-grants-scope-mcp-clients-to-projects-through-an-agent-role.md",
    ]) {
      const result = selectAffectedTests({
        eventName: "pull_request",
        changedFiles: [changedFile],
        allUnitFiles: graph.allUnitFiles,
        allDbFiles: graph.allDbFiles,
        allUiFiles: graph.allUiFiles,
        config,
        reverseImportGraph: graph.reverseImportGraph,
        packageFilesByDir: graph.packageFilesByDir,
      });
      expect(result.ok).toBe(true);
      expect(result.dbFiles).toContain("tooling/m6-plan.test.ts");
    }
  });
});
