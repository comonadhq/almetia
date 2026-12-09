import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  buildMobileEditorBundleContent,
  checkMobileEditorBundleDrift,
} from "./mobile-editor-bundle";

const ROOT = resolve(import.meta.dir, "..");

describe("Mobile Tiptap WebView offline bundle", () => {
  test("stays deterministic, drift-checked, and free of external CDN references [control:b13-mobile-editor-bundle] [criterion:B13-MD-2]", async () => {
    const repoVerdict = await checkMobileEditorBundleDrift(ROOT);
    expect(repoVerdict.ok).toBe(true);
    expect(repoVerdict.expectedHash).toMatch(/^[0-9a-f]{64}$/);

    const first = await buildMobileEditorBundleContent(ROOT);
    const second = await buildMobileEditorBundleContent(ROOT);
    expect(second.content).toBe(first.content);
    expect(second.sourceHash).toBe(first.sourceHash);
    expect(first.content).not.toContain("https://cdn.");
    expect(first.content).not.toContain("unpkg.com");
    expect(first.content).not.toContain("jsdelivr.net");

    const dir = mkdtempSync(join(tmpdir(), "almetia-mobile-editor-bundle-"));
    try {
      const missingVerdict = await checkMobileEditorBundleDrift(
        ROOT,
        join(dir, "missing.generated.ts"),
      );
      expect(missingVerdict.ok).toBe(false);

      const driftedPath = join(dir, "drifted.generated.ts");
      writeFileSync(driftedPath, `${first.content}\n// drifted\n`, "utf8");
      const driftedVerdict = await checkMobileEditorBundleDrift(
        ROOT,
        driftedPath,
      );
      expect(driftedVerdict.ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
