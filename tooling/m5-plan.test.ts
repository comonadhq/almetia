import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export type PlanDocumentText = string;

export interface M5WaveGateVerdict {
  readonly m4Exited: boolean;
  readonly m5Active: boolean;
  readonly wave1Only: boolean;
  readonly dependenciesValid: boolean;
}

const PLAN_DIR = path.resolve(import.meta.dir, "../docs/plans/almetia-pilot");
const ADR_PATH = path.resolve(
  import.meta.dir,
  "../docs/adr/0011-space-deletion-and-paid-trial-lifecycle.md",
);

export function readPlanDocument(fileName: string): PlanDocumentText {
  return readFileSync(path.join(PLAN_DIR, fileName), "utf8");
}

export function checkM5PlanWaveGate(
  indexText: PlanDocumentText,
): M5WaveGateVerdict {
  const m4Exited =
    /### M4 Daily review runs Rediscover, Recall and Reflect, and notes cite Highlights\n\nState\. exited/.test(
      indexText,
    ) &&
    !existsSync(path.join(PLAN_DIR, "B13.md")) &&
    !existsSync(path.join(PLAN_DIR, "B14.md")) &&
    !existsSync(path.join(PLAN_DIR, "B15.md")) &&
    existsSync(ADR_PATH);
  const m5Active =
    /### M5 A paying pilot reader finishes the whole loop\n\nState\. now/.test(
      indexText,
    );
  const b16 = readPlanDocument("B16.md");
  const b17 = readPlanDocument("B17.md");
  const b18 = readPlanDocument("B18.md");

  const wave1Only =
    b16.includes("execute: [B16/S1]") &&
    b17.includes("execute: none") &&
    b18.includes("execute: none");
  const dependenciesValid =
    b17.includes("Depends on. B16/S1.") &&
    b18.includes("Depends on. B16/S1, B17/S1.");

  return { m4Exited, m5Active, wave1Only, dependenciesValid };
}

describe("M5 plan structure", () => {
  test("[control:m5-plan-exit] M4 is exited, M4 briefs are removed, ADR 0011 exists, and M5 is active", () => {
    const verdict = checkM5PlanWaveGate(readPlanDocument("index.md"));
    expect(verdict.m4Exited).toBe(true);
    expect(verdict.m5Active).toBe(true);
  });

  test("[control:m5-plan-waves] M5 briefs declare sequential dependencies and activate only B16/S1", () => {
    const verdict = checkM5PlanWaveGate(readPlanDocument("index.md"));
    expect(verdict.wave1Only).toBe(true);
    expect(verdict.dependenciesValid).toBe(true);
  });
});
