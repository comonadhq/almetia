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

  test("restricts @expo/ui/swift-ui imports strictly to .ios.tsx adapters [control:b12-swiftui-boundary] [criterion:B12-SWIFTUI-1] [criterion:B12-SWIFTUI-2]", () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-swiftui-boundary-"));
    try {
      mkdirSync(join(dir, "apps/mobile/src/ui/native"), { recursive: true });
      writeFileSync(
        join(dir, "apps/mobile/src/ui/native/controls.ios.tsx"),
        'import { Button, Host } from "@expo/ui/swift-ui";\nimport { padding } from "@expo/ui/swift-ui/modifiers";\nexport const ok = [Button, Host, padding];\n',
        "utf8",
      );
      expect(checkBoundaries(dir)).toEqual({ ok: true, violations: [] });

      writeFileSync(
        join(dir, "apps/mobile/src/ui/native/leak.tsx"),
        'import { Host } from "@expo/ui/swift-ui";\nimport { font } from "@expo/ui/swift-ui/modifiers";\nconst cjs = require("@expo/ui/swift-ui");\nexport const bad = [Host, font, cjs];\n',
        "utf8",
      );
      const verdict = checkBoundaries(dir);
      expect(verdict.ok).toBe(false);
      expect(
        verdict.violations.map((v) => ({
          file: v.file,
          specifier: v.specifier,
        })),
      ).toEqual([
        {
          file: "apps/mobile/src/ui/native/leak.tsx",
          specifier: "@expo/ui/swift-ui",
        },
        {
          file: "apps/mobile/src/ui/native/leak.tsx",
          specifier: "@expo/ui/swift-ui/modifiers",
        },
        {
          file: "apps/mobile/src/ui/native/leak.tsx",
          specifier: "@expo/ui/swift-ui",
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
