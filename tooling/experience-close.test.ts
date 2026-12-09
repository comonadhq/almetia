import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

const PackageScriptsSchema = z.object({
  scripts: z.record(z.string(), z.string()),
});

export type ExperienceClosureInput = string;

export interface ExperienceClosureVerdict {
  readonly planDirRemoved: boolean;
  readonly adr0014Preserved: boolean;
  readonly m4ScriptDefined: boolean;
  readonly allFourMilestonesWired: boolean;
}

export function checkExperiencePlanClosure(
  repoRoot: ExperienceClosureInput,
): ExperienceClosureVerdict {
  const pkgPath = path.join(repoRoot, "package.json");
  let m4ScriptDefined = false;
  let allFourMilestonesWired = false;
  if (existsSync(pkgPath)) {
    const parsed = PackageScriptsSchema.safeParse(
      JSON.parse(readFileSync(pkgPath, "utf8")),
    );
    if (parsed.success) {
      const m4 = parsed.data.scripts["test:e2e:experience-m4"] ?? "";
      const all = parsed.data.scripts["test:e2e:experience"] ?? "";
      m4ScriptDefined =
        m4.includes("ui-tokens.ts --check") &&
        m4.includes("boundaries:check") &&
        m4.includes("@almetia/mobile");
      allFourMilestonesWired =
        all.includes("test:e2e:experience-m1") &&
        all.includes("test:e2e:experience-m2") &&
        all.includes("test:e2e:experience-m3") &&
        all.includes("test:e2e:experience-m4");
    }
  }
  return {
    planDirRemoved: !existsSync(
      path.join(repoRoot, "docs/plans/almetia-experience"),
    ),
    adr0014Preserved: existsSync(
      path.join(
        repoRoot,
        "docs/adr/0014-private-document-media-zero-drift-projection-and-extension-auth.md",
      ),
    ),
    m4ScriptDefined,
    allFourMilestonesWired,
  };
}

describe("almetia-experience programme plan closure", () => {
  test("[control:experience-plan-closed] removes docs/plans/almetia-experience while keeping ADR 0014 and wiring M1 to M4 experience E2E scripts [criterion:EXPERIENCE-CLOSE-1]", () => {
    const repoRoot = path.resolve(import.meta.dir, "..");
    expect(checkExperiencePlanClosure(repoRoot)).toEqual({
      planDirRemoved: true,
      adr0014Preserved: true,
      m4ScriptDefined: true,
      allFourMilestonesWired: true,
    });
  });

  test("detects a stale plan directory or missing M4 script (positive control)", () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "almetia-exp-close-"));
    try {
      mkdirSync(path.join(tmpRoot, "docs/plans/almetia-experience"), {
        recursive: true,
      });
      writeFileSync(
        path.join(tmpRoot, "package.json"),
        JSON.stringify({
          scripts: {
            "test:e2e:experience":
              "bun run test:e2e:experience-m1 && bun run test:e2e:experience-m2 && bun run test:e2e:experience-m3",
          },
        }),
      );
      expect(checkExperiencePlanClosure(tmpRoot)).toEqual({
        planDirRemoved: false,
        adr0014Preserved: false,
        m4ScriptDefined: false,
        allFourMilestonesWired: false,
      });
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
