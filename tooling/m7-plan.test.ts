import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  buildReverseImportGraph,
  loadFullSuiteInputsConfig,
  selectAffectedTests,
} from "./ci-affected";

export type PlanDocumentText = string;

export interface M7WaveGateVerdict {
  readonly m6Exited: boolean;
  readonly m7Active: boolean;
  readonly wave1Only: boolean;
  readonly dependenciesValid: boolean;
}

const PLAN_DIR = path.resolve(import.meta.dir, "../docs/plans/almetia-pilot");
const ADR_PATH = path.resolve(
  import.meta.dir,
  "../docs/adr/0012-permitted-ingestion-channels-and-exposure-only-digests.md",
);

export function readPlanDocument(fileName: string): PlanDocumentText {
  return readFileSync(path.join(PLAN_DIR, fileName), "utf8");
}

export function checkM7PlanWaveGate(
  indexText: PlanDocumentText,
): M7WaveGateVerdict {
  const m6Exited =
    /### M6 Agents read and write only the Projects that a grant names\n\nState\. exited/.test(
      indexText,
    ) &&
    !existsSync(path.join(PLAN_DIR, "B19.md")) &&
    !existsSync(path.join(PLAN_DIR, "B20.md")) &&
    !existsSync(path.join(PLAN_DIR, "B21.md")) &&
    !existsSync(path.join(PLAN_DIR, "B22.md")) &&
    existsSync(ADR_PATH);
  const m7Active =
    /### M7 Feeds, email, Telegram and YouTube land in Inbox, and digests go out\n\nState\. now/.test(
      indexText,
    );
  const b23 = readPlanDocument("B23.md");
  const b24 = readPlanDocument("B24.md");
  const b25 = readPlanDocument("B25.md");
  const b26 = readPlanDocument("B26.md");
  const b27 = readPlanDocument("B27.md");

  const wave1Only =
    b23.includes("execute: [B23/S1]") &&
    b24.includes("execute: none") &&
    b25.includes("execute: none") &&
    b26.includes("execute: none") &&
    b27.includes("execute: none");
  const dependenciesValid =
    b24.includes("Depends on. B23/S1.") &&
    b25.includes("Depends on. B24/S1.") &&
    b26.includes("Depends on. B25/S1.") &&
    b27.includes("Depends on. B26/S1.");

  return { m6Exited, m7Active, wave1Only, dependenciesValid };
}

describe("M7 plan structure", () => {
  test("[control:m7-plan-exit] M6 is exited, M6 briefs are removed, ADR 0012 exists, and M7 is active", () => {
    const verdict = checkM7PlanWaveGate(readPlanDocument("index.md"));
    expect(verdict.m6Exited).toBe(true);
    expect(verdict.m7Active).toBe(true);
  });

  test("[control:m7-plan-waves] M7 briefs declare sequential dependencies and activate only B23/S1", () => {
    const verdict = checkM7PlanWaveGate(readPlanDocument("index.md"));
    expect(verdict.wave1Only).toBe(true);
    expect(verdict.dependenciesValid).toBe(true);
  });

  test("CI affected-test selector runs tooling/m7-plan.test.ts for pilot plan and ADR edits", () => {
    const config = loadFullSuiteInputsConfig();
    const graph = buildReverseImportGraph();
    for (const changedFile of [
      "docs/plans/almetia-pilot/B23.md",
      "docs/adr/0012-permitted-ingestion-channels-and-exposure-only-digests.md",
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
      expect(result.dbFiles).toContain("tooling/m7-plan.test.ts");
    }
  });
});
