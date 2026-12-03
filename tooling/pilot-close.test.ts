import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";

export type PilotClosureInput = string;

export interface PilotClosureVerdict {
  readonly planDirRemoved: boolean;
  readonly adr0013Preserved: boolean;
  readonly m8SuitePreserved: boolean;
}

export function checkPilotPlanClosure(
  repoRoot: PilotClosureInput,
): PilotClosureVerdict {
  return {
    planDirRemoved: !existsSync(
      path.join(repoRoot, "docs/plans/almetia-pilot"),
    ),
    adr0013Preserved: existsSync(
      path.join(
        repoRoot,
        "docs/adr/0013-m8-p2-channel-gates-adapters-and-non-endorsing-routing.md",
      ),
    ),
    m8SuitePreserved: existsSync(
      path.join(repoRoot, "tooling/e2e/pilot-m8/index.test.ts"),
    ),
  };
}

describe("almetia-pilot programme plan closure", () => {
  test("[control:pilot-plan-closed] removes docs/plans/almetia-pilot while keeping ADR 0013 and M8 exit E2E intact [criterion:PILOT-CLOSE-1]", () => {
    const repoRoot = path.resolve(import.meta.dir, "..");
    expect(checkPilotPlanClosure(repoRoot)).toEqual({
      planDirRemoved: true,
      adr0013Preserved: true,
      m8SuitePreserved: true,
    });
  });
});
