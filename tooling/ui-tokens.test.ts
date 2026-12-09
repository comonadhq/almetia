import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { GEIST_TOKENS, SEMANTIC_COLOR_ROLES } from "../packages/ui/src/tokens";
import {
  checkAllTokenDrift,
  checkTokenDrift,
  computeTokensSourceHash,
  findHexColorViolations,
  GENERATED_OUTPUTS,
  hslToHex,
  renderMobileTokensTs,
  renderSwiftTokens,
  TOKENS_CSS_PATH,
  writeAllTokenOutputs,
  writeTokenCss,
} from "./ui-tokens";

describe("Geist UI tokens", () => {
  test("tokens.css matches tokens.ts and rejects hand edits [control:token-drift]", () => {
    expect(checkTokenDrift(GEIST_TOKENS, TOKENS_CSS_PATH)).toEqual({
      ok: true,
    });

    const dir = mkdtempSync(join(tmpdir(), "almetia-token-drift-"));
    try {
      const copyPath = join(dir, "tokens.css");
      writeTokenCss(GEIST_TOKENS, copyPath);
      expect(checkTokenDrift(GEIST_TOKENS, copyPath)).toEqual({ ok: true });

      const mutated = `${readFileSync(copyPath, "utf8")}\n:root { --ds-gray-100: #112233; }\n`;
      writeFileSync(copyPath, mutated, "utf8");
      const verdict = checkTokenDrift(GEIST_TOKENS, copyPath);
      expect(verdict.ok).toBe(false);

      const hexHits = findHexColorViolations([copyPath], dir);
      expect(hexHits).toEqual([
        {
          file: "tokens.css",
          line: mutated.split("\n").length - 1,
          hex: "#112233",
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(
      findHexColorViolations([
        "packages/ui/src",
        "apps/app/src",
        "apps/web/src",
        "apps/docs/src",
        "apps/extension/src",
        "apps/extension/public",
        "apps/mobile/app",
        "apps/mobile/src/theme/theme-context.tsx",
        "apps/mobile/src/theme/theme-preference.ts",
        "apps/mobile/src/ui/native",
        "apps/mobile/src/components/auth",
        "apps/mobile/src/components/FailedSyncBanner.tsx",
        "apps/mobile/src/components/markdown/MobileMarkdownContent.tsx",
        "apps/mobile/src/components/markdown/MobileMarkdownEditor.tsx",
        "apps/mobile/src/components/markdown/markdown-helpers.ts",
        "apps/mobile/src/components/reader/ReaderSurface.tsx",
        "apps/mobile/src/components/reader/ReaderHighlightsDrawer.tsx",
        "apps/mobile/src/components/reader/ReaderFindBar.tsx",
        "apps/mobile/src/components/reader/ReaderPreferencesSheet.tsx",
        "apps/mobile/src/editor-webview",
      ]),
    ).toEqual([]);
  });

  test("two writeTokenCss runs produce identical bytes [control:token-idempotent]", () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-token-idem-"));
    try {
      const target = join(dir, "tokens.css");
      writeTokenCss(GEIST_TOKENS, target);
      const first = readFileSync(target, "utf8");
      writeTokenCss(GEIST_TOKENS, target);
      const second = readFileSync(target, "utf8");
      expect(second).toBe(first);
      expect(first).toContain("--ds-gray-700: hsl(0 0% 56%);");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hslToHex converts opaque and alpha HSL tokens accurately [control:b12-hsl-to-hex] [criterion:B12-TOKENS-1]", () => {
    expect(hslToHex("hsl(0 0% 100%)")).toBe("#ffffff");
    expect(hslToHex("hsl(0 0% 0%)")).toBe("#000000");
    expect(hslToHex("hsl(0 0% 4%)")).toBe("#0a0a0a");
    expect(hslToHex("hsl(212 100% 48%)")).toBe("#0072f5");
    expect(hslToHex("hsl(0 0% 0% / 0.08)")).toBe("#00000014");
    expect(hslToHex("hsl(0 0% 100% / 0.14)")).toBe("#ffffff24");
    expect(hslToHex("hsl(0 0% 0% / 0.45)")).toBe("#00000073");
    expect(() => hslToHex("rgb(0, 0, 0)")).toThrow();
  });

  test("mobile TS and Swift token outputs stay hash-locked, idempotent, and drift-checked [control:b12-mobile-tokens] [criterion:B12-TOKENS-1] [criterion:B12-TOKENS-2]", () => {
    const repoVerdicts = checkAllTokenDrift(GEIST_TOKENS);
    expect(repoVerdicts.map((v) => ({ output: v.output, ok: v.ok }))).toEqual([
      { output: "css", ok: true },
      { output: "reactNative", ok: true },
      { output: "swift", ok: true },
    ]);

    const hash = computeTokensSourceHash(GEIST_TOKENS);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);

    const tsContent = renderMobileTokensTs(GEIST_TOKENS);
    const swiftContent = renderSwiftTokens(GEIST_TOKENS);
    expect(tsContent).toContain(`"${hash}"`);
    expect(swiftContent).toContain(`"${hash}"`);
    expect(swiftContent).not.toContain("!");
    for (const role of Object.keys(SEMANTIC_COLOR_ROLES)) {
      expect(tsContent).toContain(`${role}:`);
      expect(swiftContent).toContain(`static let ${role}: Color`);
    }

    const dir = mkdtempSync(join(tmpdir(), "almetia-mobile-tokens-"));
    try {
      writeAllTokenOutputs(GEIST_TOKENS, dir);
      const firstTs = readFileSync(
        join(dir, GENERATED_OUTPUTS.reactNative),
        "utf8",
      );
      const firstSwift = readFileSync(
        join(dir, GENERATED_OUTPUTS.swift),
        "utf8",
      );

      writeAllTokenOutputs(GEIST_TOKENS, dir);
      expect(
        readFileSync(join(dir, GENERATED_OUTPUTS.reactNative), "utf8"),
      ).toBe(firstTs);
      expect(readFileSync(join(dir, GENERATED_OUTPUTS.swift), "utf8")).toBe(
        firstSwift,
      );
      expect(checkAllTokenDrift(GEIST_TOKENS, dir).every((v) => v.ok)).toBe(
        true,
      );

      const swiftPath = join(dir, GENERATED_OUTPUTS.swift);
      writeFileSync(swiftPath, `${firstSwift}\n// drift\n`, "utf8");
      const drifted = checkAllTokenDrift(GEIST_TOKENS, dir);
      expect(drifted.find((v) => v.output === "swift")?.ok).toBe(false);
      expect(drifted.find((v) => v.output === "reactNative")?.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
