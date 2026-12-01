import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export type PlanDocumentText = string;

export interface M4WaveGateVerdict {
  readonly m3Exited: boolean;
  readonly m4Active: boolean;
  readonly wave1Only: boolean;
  readonly dependenciesValid: boolean;
}

const PLAN_DIR = path.resolve(import.meta.dir, "../docs/plans/almetia-pilot");

export function readPlanDocument(fileName: string): PlanDocumentText {
  return readFileSync(path.join(PLAN_DIR, fileName), "utf8");
}

export function checkM4PlanWaveGate(
  indexText: PlanDocumentText,
): M4WaveGateVerdict {
  const m3Exited =
    /### M3 Capture into Projects and read offline on a phone\n\nState\. exited/.test(
      indexText,
    ) &&
    !existsSync(path.join(PLAN_DIR, "B08.md")) &&
    !existsSync(path.join(PLAN_DIR, "B09.md")) &&
    !existsSync(path.join(PLAN_DIR, "B10.md")) &&
    !existsSync(path.join(PLAN_DIR, "B11.md")) &&
    !existsSync(path.join(PLAN_DIR, "B12.md"));
  const m4Active =
    /### M4 Daily review runs Rediscover, Recall and Reflect, and notes cite Highlights\n\nState\. now/.test(
      indexText,
    );
  const b13 = readPlanDocument("B13.md");
  const b14 = readPlanDocument("B14.md");
  const b15 = readPlanDocument("B15.md");

  const wave1Only =
    b13.includes("execute: [B13/S1]") &&
    b15.includes("execute: [B15/S1]") &&
    b14.includes("execute: none");
  const dependenciesValid = b14.includes("Depends on. B13/S1, B15/S1.");

  return { m3Exited, m4Active, wave1Only, dependenciesValid };
}

describe("M4 plan structure", () => {
  test("[control:m4-plan-exit] M3 is exited, M3 briefs are removed, and M4 is active", () => {
    const verdict = checkM4PlanWaveGate(readPlanDocument("index.md"));
    expect(verdict.m3Exited).toBe(true);
    expect(verdict.m4Active).toBe(true);
  });

  test("[control:m4-plan-waves] M4 briefs declare wave dependencies and activate only Wave 1", () => {
    const verdict = checkM4PlanWaveGate(readPlanDocument("index.md"));
    expect(verdict.wave1Only).toBe(true);
    expect(verdict.dependenciesValid).toBe(true);
  });
});
