import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";

const EXTENSION_ROOT = path.resolve(import.meta.dir, "..");
const DIST_DIR = path.join(EXTENSION_ROOT, "dist");

function extractFontFaceUrls(css: string): string[] {
  const urls: string[] = [];
  for (const block of css.matchAll(/@font-face\s*\{[^}]*\}/g)) {
    for (const urlMatch of block[0].matchAll(
      /url\(\s*["']?([^"')]+)["']?\s*\)/g,
    )) {
      const target = urlMatch[1];
      if (target !== undefined) {
        urls.push(target);
      }
    }
  }
  return urls;
}

describe("extension build font bundle", () => {
  test("bundles Geist Sans and Geist Mono font faces and assets in dist", () => {
    const build = Bun.spawnSync(["bun", "scripts/build.ts"], {
      cwd: EXTENSION_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(build.exitCode).toBe(0);

    const cssPath = path.join(DIST_DIR, "popup.css");
    expect(existsSync(cssPath)).toBe(true);
    const css = readFileSync(cssPath, "utf8");

    expect(css).toContain("@font-face");
    expect(css).toContain("--font-geist-sans");
    expect(css).toContain("--font-geist-mono");

    const fontUrls = extractFontFaceUrls(css);
    expect(fontUrls).toEqual([
      "./fonts/Geist-Variable.woff2",
      "./fonts/GeistMono-Variable.woff2",
    ]);

    for (const relUrl of fontUrls) {
      const assetPath = path.resolve(DIST_DIR, relUrl);
      expect(existsSync(assetPath)).toBe(true);
      expect(statSync(assetPath).size).toBeGreaterThan(0);
    }
  });
});
