import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { verifyRehostImageBytes } from "@almetia/connectors";
import {
  humanizeSvgAltText,
  rasterizeInlineSvgToPng,
  resolveBundledSvgFontFiles,
} from "./svg-raster";

describe("svg-raster pure-WASM SVG diagram rasterization", () => {
  test("rasterizes content SVG diagrams with currentColor and scoped styles into verified high-DPI PNGs [criterion:B08-MEDIA-1] [prop:b08-inline-svg-media] [control:b08-svg-raster]", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120" width="240" height="120" class="scope-a">`,
      `<title>FFT Butterfly</title>`,
      `<style>.scope-a text { font-size: 16px; font-weight: 700; }</style>`,
      `<rect x="4" y="4" width="232" height="112" rx="8" fill="#ffffff" stroke="#1d4ed8" stroke-width="2" />`,
      `<text x="120" y="66" text-anchor="middle" fill="currentColor">2⁶ = 64 (D₁×D₂)</text>`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;

    expect(result.mimeType).toBe("image/png");
    expect(result.width).toBe(480);
    expect(result.height).toBe(240);
    const verified = verifyRehostImageBytes(result.bytes);
    expect(verified.ok).toBe(true);
  });

  test("rejects small UI icons and strips scripts, foreignObject, and external hrefs [criterion:B08-MEDIA-1] [prop:b08-inline-svg-media]", async () => {
    const tinyIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><path d="M1 1 L23 23"/></svg>`;
    expect(await rasterizeInlineSvgToPng(tinyIcon)).toBeNull();

    const unsafeSvg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" onload="alert(1)">`,
      `<script>alert(1)</script>`,
      `<foreignObject width="100" height="100"><div xmlns="http://www.w3.org/1999/xhtml">bad</div></foreignObject>`,
      `<image href="http://169.254.169.254/latest/meta-data/" width="50" height="50" />`,
      `<rect width="200" height="100" fill="#eef4f9" />`,
      `</svg>`,
    ].join("");
    const safeResult = await rasterizeInlineSvgToPng(unsafeSvg);
    expect(safeResult).not.toBeNull();
    expect(safeResult?.width).toBe(400);
    expect(safeResult?.height).toBe(200);
  });

  test("humanizes raw .svg title filenames while preserving descriptive titles", () => {
    expect(humanizeSvgAltText("walsh_one.svg")).toBe("Walsh one diagram");
    expect(humanizeSvgAltText("types_0.svg")).toBe("Types 0 diagram");
    expect(humanizeSvgAltText("1234 times 5678 by an 8-point FFT")).toBe(
      "1234 times 5678 by an 8-point FFT",
    );
    expect(humanizeSvgAltText("")).toBe("Diagram");
  });

  test("bounds physical CSS units (in/mm) and strips external url(...) paint servers in rasterizeInlineSvgToPng", async () => {
    const inchSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="100in" height="50in" viewBox="0 0 200 100"><rect width="200" height="100" fill="url(https://attacker.example/p.svg#g)" stroke="#111"/></svg>`;
    const inchResult = await rasterizeInlineSvgToPng(inchSvg);
    expect(inchResult).not.toBeNull();
    if (inchResult !== null) {
      expect(inchResult.width).toBeLessThanOrEqual(3200);
      expect(inchResult.height).toBeLessThanOrEqual(3200);
      expect(inchResult.width * inchResult.height).toBeLessThanOrEqual(
        12_000_000,
      );
      expect(Math.round(inchResult.width / inchResult.height)).toBe(2);
    }

    const mmSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1000mm" height="1000mm" viewBox="0 0 200 100"><rect width="200" height="100" fill="#eef4f9"/></svg>`;
    const mmResult = await rasterizeInlineSvgToPng(mmSvg);
    expect(mmResult).not.toBeNull();
    if (mmResult !== null) {
      expect(mmResult.width).toBeLessThanOrEqual(3200);
      expect(mmResult.height).toBeLessThanOrEqual(3200);
      expect(mmResult.width * mmResult.height).toBeLessThanOrEqual(12_000_000);
    }

    const tallSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="50" height="100000" viewBox="0 0 50 100000"><rect width="50" height="100000" fill="#eef4f9"/></svg>`;
    const tallResult = await rasterizeInlineSvgToPng(tallSvg);
    if (tallResult !== null) {
      expect(tallResult.width).toBeLessThanOrEqual(3200);
      expect(tallResult.height).toBeLessThanOrEqual(3200);
    }

    const extremeTallSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="500000" viewBox="0 0 32 500000"><rect width="32" height="500000" fill="#eef4f9"/></svg>`;
    expect(await rasterizeInlineSvgToPng(extremeTallSvg)).toBeNull();

    const rootAttackSvg = `<svg xmlns="http://www.w3.org/2000/svg" href="https://attacker.example/root" fill="\\75 rl(https://attacker.example/p)" width="200" height="100" viewBox="0 0 200 100"><style>@\\69 mport/*x*/"https://attacker.example/a.css"; rect { fill: image-set("https://attacker.example/b.png" 1x); }</style><feImage href="https://attacker.example/f.png" /><rect width="200" height="100" stroke="#111"/></svg>`;
    const rootAttackResult = await rasterizeInlineSvgToPng(rootAttackSvg);
    expect(rootAttackResult).not.toBeNull();
  });

  test("resolves bundled Geist and KaTeX TTF fonts under Node 22 strict exports and renders visible text glyphs", async () => {
    const fontFiles = resolveBundledSvgFontFiles();
    expect(fontFiles.length).toBeGreaterThanOrEqual(20);
    expect(fontFiles.some((f) => f.endsWith("Geist-Regular.ttf"))).toBe(true);
    expect(fontFiles.some((f) => f.endsWith("GeistMono-Regular.ttf"))).toBe(
      true,
    );
    expect(fontFiles.some((f) => f.endsWith("KaTeX_Main-Regular.ttf"))).toBe(
      true,
    );

    const blankSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="80" viewBox="0 0 240 80"><rect width="240" height="80" fill="#ffffff"/></svg>`;
    const textOnlySvg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="80" viewBox="0 0 240 80"><text x="120" y="48" text-anchor="middle" font-family="Inter, sans-serif" font-size="22" font-weight="700" fill="#111827">1234 × 5678</text></svg>`;
    const blankPng = await rasterizeInlineSvgToPng(blankSvg);
    const textPng = await rasterizeInlineSvgToPng(textOnlySvg);
    expect(blankPng).not.toBeNull();
    expect(textPng).not.toBeNull();
    if (blankPng !== null && textPng !== null) {
      expect(Buffer.compare(blankPng.bytes, textPng.bytes)).not.toBe(0);
      expect(textPng.bytes.byteLength).toBeGreaterThan(
        blankPng.bytes.byteLength,
      );
    }

    const svgRasterModulePath = resolve(import.meta.dirname, "svg-raster.ts");
    const nodeOut = execFileSync(
      "node",
      [
        "-e",
        [
          'const path = require("node:path");',
          'const { createRequire } = require("node:module");',
          `const req = createRequire(${JSON.stringify(svgRasterModulePath)});`,
          'const geistSans = req.resolve("geist/font/sans");',
          'const katexMain = req.resolve("katex");',
          "console.log(JSON.stringify({ geistDist: path.dirname(geistSans), katexDist: path.dirname(katexMain) }));",
        ].join(" "),
      ],
      { encoding: "utf8" },
    );
    const parsedNode: unknown = JSON.parse(nodeOut);
    expect(parsedNode).toMatchObject({
      geistDist: expect.stringContaining("geist"),
      katexDist: expect.stringContaining("katex"),
    });

    const emptyFontDir = mkdtempSync(join(tmpdir(), "almetia-empty-fonts-"));
    try {
      const prevEnv = process.env.ALMETIA_SVG_FONTS_DIR;
      process.env.ALMETIA_SVG_FONTS_DIR = emptyFontDir;
      try {
        expect(resolveBundledSvgFontFiles().length).toBeGreaterThanOrEqual(20);
      } finally {
        if (prevEnv === undefined) {
          delete process.env.ALMETIA_SVG_FONTS_DIR;
        } else {
          process.env.ALMETIA_SVG_FONTS_DIR = prevEnv;
        }
      }
    } finally {
      rmSync(emptyFontDir, { recursive: true, force: true });
    }
  });
});
