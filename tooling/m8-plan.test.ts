import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  buildReverseImportGraph,
  loadFullSuiteInputsConfig,
  selectAffectedTests,
} from "./ci-affected";

export type PlanDocumentText = string;

export interface M8WaveGateVerdict {
  readonly m7Exited: boolean;
  readonly m8Active: boolean;
  readonly b28Closed: boolean;
  readonly wave1Only: boolean;
  readonly dependenciesValid: boolean;
}

const PLAN_DIR = path.resolve(import.meta.dir, "../docs/plans/almetia-pilot");
const ADR_PATH = path.resolve(
  import.meta.dir,
  "../docs/adr/0013-m8-p2-channel-gates-adapters-and-non-endorsing-routing.md",
);

export function readPlanDocument(fileName: string): PlanDocumentText {
  return readFileSync(path.join(PLAN_DIR, fileName), "utf8");
}

export function checkM8PlanWaveGate(
  indexText: PlanDocumentText,
): M8WaveGateVerdict {
  const m7Exited =
    /### M7 Feeds, email, Telegram and YouTube land in Inbox, and digests go out\n\nState\. exited/.test(
      indexText,
    ) &&
    !existsSync(path.join(PLAN_DIR, "B23.md")) &&
    !existsSync(path.join(PLAN_DIR, "B24.md")) &&
    !existsSync(path.join(PLAN_DIR, "B25.md")) &&
    !existsSync(path.join(PLAN_DIR, "B26.md")) &&
    !existsSync(path.join(PLAN_DIR, "B27.md")) &&
    existsSync(ADR_PATH);
  const m8Active =
    /### M8 Gated channels pass their policy, cost and API checks\n\nState\. now/.test(
      indexText,
    );
  const b28Closed =
    /- B28 .*ADR 0013 D1.*Brief\. done\. Ticket\. 30\./.test(indexText) &&
    !existsSync(path.join(PLAN_DIR, "B28.md"));

  const b29 = readPlanDocument("B29.md");
  const b30 = readPlanDocument("B30.md");
  const b31 = readPlanDocument("B31.md");

  const wave1Only =
    b29.includes("execute: [B29/S1]") &&
    b30.includes("execute: none") &&
    b31.includes("execute: none");
  const dependenciesValid =
    b30.includes("Depends on. B29/S1.") && b31.includes("Depends on. B30/S1.");

  return { m7Exited, m8Active, b28Closed, wave1Only, dependenciesValid };
}

describe("M8 plan structure", () => {
  test("[control:m8-plan-exit] M7 is exited, M7 briefs are removed, ADR 0013 exists, B28 is closed, and M8 is active", () => {
    const verdict = checkM8PlanWaveGate(readPlanDocument("index.md"));
    expect(verdict.m7Exited).toBe(true);
    expect(verdict.m8Active).toBe(true);
    expect(verdict.b28Closed).toBe(true);
  });

  test("[control:m8-plan-waves] M8 briefs declare sequential dependencies and activate only B29/S1", () => {
    const verdict = checkM8PlanWaveGate(readPlanDocument("index.md"));
    expect(verdict.wave1Only).toBe(true);
    expect(verdict.dependenciesValid).toBe(true);
  });

  test("CI affected-test selector runs tooling/m8-plan.test.ts for pilot plan and ADR edits", () => {
    const config = loadFullSuiteInputsConfig();
    const graph = buildReverseImportGraph();
    for (const changedFile of [
      "docs/plans/almetia-pilot/B29.md",
      "docs/adr/0013-m8-p2-channel-gates-adapters-and-non-endorsing-routing.md",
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
      expect(result.dbFiles).toContain("tooling/m8-plan.test.ts");
    }
  });
});
