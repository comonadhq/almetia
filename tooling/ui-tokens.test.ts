import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { GEIST_TOKENS } from "../packages/ui/src/tokens";
import {
  checkTokenDrift,
  findHexColorViolations,
  TOKENS_CSS_PATH,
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
});
