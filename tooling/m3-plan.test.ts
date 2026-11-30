import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export type PlanDocumentText = string;

export interface M3WaveGateVerdict {
  readonly m2Exited: boolean;
  readonly m3Active: boolean;
  readonly wave1Only: boolean;
  readonly dependenciesValid: boolean;
}

const PLAN_DIR = path.resolve(import.meta.dir, "../docs/plans/almetia-pilot");

export function readPlanDocument(fileName: string): PlanDocumentText {
  return readFileSync(path.join(PLAN_DIR, fileName), "utf8");
}

export function checkM3PlanWaveGate(
  indexText: PlanDocumentText,
): M3WaveGateVerdict {
  const m2Exited =
    /### M2 Projects and a Highlights library that puts passages first\n\nState\. exited/.test(
      indexText,
    ) &&
    !existsSync(path.join(PLAN_DIR, "B05.md")) &&
    !existsSync(path.join(PLAN_DIR, "B06.md")) &&
    !existsSync(path.join(PLAN_DIR, "B07.md"));
  const m3Active =
    /### M3 Capture into Projects and read offline on a phone\n\nState\. now/.test(
      indexText,
    );
  const b08 = readPlanDocument("B08.md");
  const b09 = readPlanDocument("B09.md");
  const b10 = readPlanDocument("B10.md");
  const b11 = readPlanDocument("B11.md");
  const b12 = readPlanDocument("B12.md");

  const wave1Only =
    b08.includes("execute: [B08/S1]") &&
    b09.includes("execute: [B09/S1]") &&
    b11.includes("execute: none") &&
    b10.includes("execute: none") &&
    b12.includes("execute: none");
  const dependenciesValid =
    b11.includes("Depends on. B08/S1.") &&
    b10.includes("Depends on. B09/S1, B11/S1.") &&
    b12.includes("Depends on. B08/S1, B11/S1.");

  return { m2Exited, m3Active, wave1Only, dependenciesValid };
}

describe("M3 plan structure", () => {
  test("[control:m3-plan-exit] M2 is exited, M2 briefs are removed, and M3 is active", () => {
    const verdict = checkM3PlanWaveGate(readPlanDocument("index.md"));
    expect(verdict.m2Exited).toBe(true);
    expect(verdict.m3Active).toBe(true);
  });

  test("[control:m3-plan-waves] M3 briefs declare wave dependencies and activate only Wave 1", () => {
    const verdict = checkM3PlanWaveGate(readPlanDocument("index.md"));
    expect(verdict.wave1Only).toBe(true);
    expect(verdict.dependenciesValid).toBe(true);
  });
});
