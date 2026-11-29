import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkBoundaries } from "./boundaries";

describe("boundaries:check [control:boundary-no-effect-in-clients]", () => {
  test("passes on the repository tree", () => {
    expect(checkBoundaries()).toEqual({ ok: true, violations: [] });
  });

  test("fails when a client app imports effect or @almetia/db (positive control)", () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-boundaries-"));
    try {
      mkdirSync(join(dir, "apps/app/src"), { recursive: true });
      writeFileSync(
        join(dir, "apps/app/src/leak.ts"),
        'import { Effect } from "effect";\nimport { bootSpaceDb } from "@almetia/db";\nexport const x = [Effect, bootSpaceDb];\n',
        "utf8",
      );
      const verdict = checkBoundaries(dir);
      expect(verdict.ok).toBe(false);
      expect(verdict.violations.map((v) => v.specifier)).toEqual([
        "effect",
        "@almetia/db",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
