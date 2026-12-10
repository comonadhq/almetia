import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inflateSync } from "node:zlib";
import { verifyRehostImageBytes } from "@almetia/connectors";
import {
  humanizeSvgAltText,
  rasterizeInlineSvgToPng,
  resolveBundledSvgFontFiles,
} from "./svg-raster";

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodeRgbaPng(bytes: Uint8Array): {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
} {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  const idatChunks: Uint8Array[] = [];
  while (offset + 12 <= bytes.byteLength) {
    const length = view.getUint32(offset);
    const type = new TextDecoder().decode(
      bytes.subarray(offset + 4, offset + 8),
    );
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = view.getUint32(offset + 8);
      height = view.getUint32(offset + 12);
    } else if (type === "IDAT") {
      idatChunks.push(data);
    }
    offset += 12 + length;
  }
  const inflated = new Uint8Array(inflateSync(Buffer.concat(idatChunks)));
  const stride = width * 4;
  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filter = inflated[rowStart] ?? 0;
    const dstStart = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const rawByte = inflated[rowStart + 1 + x] ?? 0;
      const left = x >= 4 ? (pixels[dstStart + x - 4] ?? 0) : 0;
      const up = y > 0 ? (pixels[dstStart - stride + x] ?? 0) : 0;
      const upLeft =
        x >= 4 && y > 0 ? (pixels[dstStart - stride + x - 4] ?? 0) : 0;
      let decoded = rawByte;
      if (filter === 1) {
        decoded = (rawByte + left) & 0xff;
      } else if (filter === 2) {
        decoded = (rawByte + up) & 0xff;
      } else if (filter === 3) {
        decoded = (rawByte + ((left + up) >> 1)) & 0xff;
      } else if (filter === 4) {
        decoded = (rawByte + paethPredictor(left, up, upLeft)) & 0xff;
      }
      pixels[dstStart + x] = decoded;
    }
  }
  return { width, height, pixels };
}

function readPixelRgb(
  decoded: { readonly width: number; readonly pixels: Uint8Array },
  x: number,
  y: number,
): readonly [number, number, number] {
  const idx = (y * decoded.width + x) * 4;
  return [
    decoded.pixels[idx] ?? 0,
    decoded.pixels[idx + 1] ?? 0,
    decoded.pixels[idx + 2] ?? 0,
  ];
}

function countDarkPixelsInRect(
  decoded: { readonly width: number; readonly pixels: Uint8Array },
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  let count = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const [r, g, b] = readPixelRgb(decoded, x, y);
      if (r < 120 && g < 120 && b < 120) {
        count += 1;
      }
    }
  }
  return count;
}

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

  test("[control:svg-css-resolution] resolves CSS custom properties, Color 4 alpha syntax, and light-surface rules while ignoring dark-mode and motion-reveal overrides [criterion:BUG-177-1]", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 160" width="240" height="160">`,
      `<style>`,
      `:root, svg { --surface: #f7f7f7; --ink: #000; --ink-muted: rgb(0 0 0 / 60%); }`,
      `@media (prefers-color-scheme: dark) { :root, svg { --surface: #101010; --ink: #fff; } }`,
      `@media screen and (prefers-reduced-motion: no-preference) { .step { opacity: 0; } }`,
      `.box { fill: var(--surface); stroke: transparent; }`,
      `.tone-strong .box { stroke: var(--ink); stroke-width: 2; }`,
      `.label { fill: var(--ink); font-size: 16px; font-weight: 600; }`,
      `.line { fill: none; stroke: var(--ink-muted); stroke-width: 4; }`,
      `</style>`,
      `<g class="step tone-strong"><rect class="box" x="10" y="10" width="220" height="70" /><text class="label" x="28" y="52">Support</text></g>`,
      `<g class="step"><path class="line" d="M120 82 L120 148" /></g>`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;

    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 400, 90)).toEqual([247, 247, 247]);
    expect(readPixelRgb(decoded, 240, 230)).toEqual([102, 102, 102]);
    expect(countDarkPixelsInRect(decoded, 40, 60, 220, 120)).toBeGreaterThan(
      100,
    );
  });

  test("applies safe light-surface fallback colors when CSS rules or custom properties are absent and neutralizes hazardous var() payloads [criterion:BUG-177-1]", async () => {
    const unstyledClassedSvg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 160" width="240" height="160">`,
      `<rect class="box" x="10" y="10" width="220" height="70" />`,
      `<text class="label" x="28" y="52">Support</text>`,
      `<path class="line" d="M120 82 L120 148" />`,
      `</svg>`,
    ].join("");

    const fallbackResult = await rasterizeInlineSvgToPng(unstyledClassedSvg);
    expect(fallbackResult).not.toBeNull();
    if (fallbackResult === null) return;
    const fallbackDecoded = decodeRgbaPng(fallbackResult.bytes);
    const [boxR, boxG, boxB] = readPixelRgb(fallbackDecoded, 400, 90);
    expect(boxR).toBeGreaterThanOrEqual(230);
    expect(boxG).toBeGreaterThanOrEqual(230);
    expect(boxB).toBeGreaterThanOrEqual(230);
    const [lineR, lineG, lineB] = readPixelRgb(fallbackDecoded, 240, 230);
    expect(lineR).toBeLessThan(200);
    expect(lineG).toBeLessThan(200);
    expect(lineB).toBeLessThan(200);
    expect(
      countDarkPixelsInRect(fallbackDecoded, 40, 60, 220, 120),
    ).toBeGreaterThan(100);

    const unresolvedVarSvg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120" width="240" height="120">`,
      `<style>`,
      `svg { --evil: \\75 rl(https://attacker.example/x.svg#p); }`,
      `.box { fill: var(--missing-surface); }`,
      `.attack { fill: var(--evil); stroke: #111; }`,
      `</style>`,
      `<rect class="box" x="10" y="10" width="100" height="100" />`,
      `<rect class="attack" x="130" y="10" width="100" height="100" />`,
      `</svg>`,
    ].join("");

    const unresolvedResult = await rasterizeInlineSvgToPng(unresolvedVarSvg);
    expect(unresolvedResult).not.toBeNull();
    if (unresolvedResult === null) return;
    const unresolvedDecoded = decodeRgbaPng(unresolvedResult.bytes);
    const [uR, uG, uB] = readPixelRgb(unresolvedDecoded, 120, 120);
    expect(uR).toBeGreaterThanOrEqual(230);
    expect(uG).toBeGreaterThanOrEqual(230);
    expect(uB).toBeGreaterThanOrEqual(230);
    expect(readPixelRgb(unresolvedDecoded, 360, 120)).toEqual([255, 255, 255]);
  });

  test("preserves renderer-supported inline SVG styles such as transform and filter outside the initial color properties", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100">`,
      `<rect x="0" y="0" width="50" height="100" fill="#2563eb" style="transform: translate(100px, 0px); filter: opacity(50%)" />`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 40, 100)).toEqual([255, 255, 255]);
    expect(readPixelRgb(decoded, 240, 100)).toEqual([146, 177, 245]);
  });

  test("ignores style elements whose media attribute targets print or dark color scheme", async () => {
    const { parseHTML } = await import("linkedom");
    const { parsePageSvgStylesheets, resolveInlineSvgMarkupInDocument } =
      await import("./svg-css");
    const { document } = parseHTML(`<!doctype html><html><head>
      <style>.box { fill: #2563eb; }</style>
      <style media="print">svg { display: none; }</style>
      <style media="(prefers-color-scheme: dark)">.box { fill: #000000; }</style>
    </head><body>
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100">
        <style media="print">.box { fill: #ff0000; }</style>
        <rect class="box" x="10" y="10" width="180" height="80" />
      </svg>
    </body></html>`);
    const svg = document.querySelector("svg");
    expect(svg).not.toBeNull();
    if (svg === null) return;
    const resolved = resolveInlineSvgMarkupInDocument(
      svg,
      parsePageSvgStylesheets(document),
    );
    const result = await rasterizeInlineSvgToPng(resolved);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 200, 100)).toEqual([37, 99, 235]);
  });

  test("honors declared named @layer precedence for normal and !important declarations", async () => {
    const svg = [
      `<svg id="diagram" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100">`,
      `<style>`,
      `@layer base, overrides;`,
      `@layer base { #diagram rect { fill: #ef4444; stroke: #ef4444 !important; stroke-width: 20 !important; } }`,
      `@layer overrides { rect { fill: #2563eb; stroke: #2563eb !important; stroke-width: 20 !important; } }`,
      `</style>`,
      `<rect x="20" y="20" width="160" height="60" />`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 200, 100)).toEqual([37, 99, 235]);
    expect(readPixelRgb(decoded, 40, 40)).toEqual([239, 68, 68]);
  });

  test("resolves custom-property aliases at their defining element before inheriting to descendants", async () => {
    const { parseHTML } = await import("linkedom");
    const { parsePageSvgStylesheets, resolveInlineSvgMarkupInDocument } =
      await import("./svg-css");
    const { document } = parseHTML(`<!doctype html><html><head><style>
      html { --brand: #ef4444; --ancestor-ink: var(--brand); }
      svg { --local-brand: #16a34a; --local-ink: var(--local-brand); }
      .a { fill: var(--ancestor-ink); }
      .b { fill: var(--local-ink); }
      .c { fill: var(--local-brand); }
    </style></head><body>
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 100" width="300" height="100" style="--brand: #2563eb">
        <g style="--local-brand: #2563eb">
          <rect class="a" x="0" y="0" width="100" height="100" />
          <rect class="b" x="100" y="0" width="100" height="100" />
          <rect class="c" x="200" y="0" width="100" height="100" />
        </g>
      </svg>
    </body></html>`);
    const svg = document.querySelector("svg");
    expect(svg).not.toBeNull();
    if (svg === null) return;
    const resolved = resolveInlineSvgMarkupInDocument(
      svg,
      parsePageSvgStylesheets(document),
    );
    const result = await rasterizeInlineSvgToPng(resolved);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 100, 100)).toEqual([239, 68, 68]);
    expect(readPixelRgb(decoded, 300, 100)).toEqual([22, 163, 74]);
    expect(readPixelRgb(decoded, 500, 100)).toEqual([37, 99, 235]);
  });

  test("honors the declared color-mix interpolation space across srgb-linear, oklab, and hsl", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 100" width="300" height="100">`,
      `<rect x="0" y="0" width="100" height="100" style="fill: color-mix(in srgb-linear, black, white)" />`,
      `<rect x="100" y="0" width="100" height="100" style="fill: color-mix(in oklab, black, white)" />`,
      `<rect x="200" y="0" width="100" height="100" style="fill: color-mix(in hsl, #ff0000, #0000ff)" />`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 100, 100)).toEqual([188, 188, 188]);
    expect(readPixelRgb(decoded, 300, 100)).toEqual([99, 99, 99]);
    expect(readPixelRgb(decoded, 500, 100)).toEqual([255, 0, 255]);
  });

  test("XML-escapes attributes and text and preserves camelCase SVG elements when rasterizing inline SVGs", async () => {
    const ampersandSvg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50" viewBox="0 0 100 50" aria-label="Costs &amp; benefits">`,
      `<defs><linearGradient id="g1" x1="0" y1="0" x2="100" y2="0" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#2563eb" /><stop offset="100%" stop-color="#16a34a" /></linearGradient></defs>`,
      `<rect width="100" height="50" fill="url(#g1)" />`,
      `<text x="10" y="30" fill="#ffffff" font-size="14">A &amp; B</text>`,
      `</svg>`,
    ].join("");
    const ltSvg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50" viewBox="0 0 100 50" aria-label="Values &lt; 5">`,
      `<rect width="100" height="50" fill="#2563eb" />`,
      `<text x="10" y="30" fill="#ffffff" font-size="14">x &lt; 5</text>`,
      `</svg>`,
    ].join("");

    const ampersandResult = await rasterizeInlineSvgToPng(ampersandSvg);
    expect(ampersandResult).not.toBeNull();
    if (ampersandResult !== null) {
      const decoded = decodeRgbaPng(ampersandResult.bytes);
      expect(readPixelRgb(decoded, 0, 2)).toEqual([37, 99, 235]);
      expect(readPixelRgb(decoded, 199, 2)).toEqual([22, 163, 74]);
    }

    const ltResult = await rasterizeInlineSvgToPng(ltSvg);
    expect(ltResult).not.toBeNull();
    if (ltResult !== null) {
      const decoded = decodeRgbaPng(ltResult.bytes);
      expect(readPixelRgb(decoded, 4, 2)).toEqual([37, 99, 235]);
    }
  });

  test("applies var() fallbacks when referenced custom properties are cyclic or unresolved", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 100" width="600" height="100">`,
      `<style>`,
      `svg {`,
      `  --a: var(--b);`,
      `  --b: var(--a);`,
      `  --c: var(--a, #123456);`,
      `  --x: var(--missing);`,
      `  --y: var(--x, #123456);`,
      `  --p: var(--q, #ef4444);`,
      `  --q: var(--p);`,
      `  --ok: #ef4444;`,
      `  --fb-a: var(--ok, var(--fb-b));`,
      `  --fb-b: var(--fb-a);`,
      `  --self-fb: var(--ok, var(--self-fb));`,
      `}`,
      `.r1 { fill: var(--a, #123456); }`,
      `.r2 { fill: var(--c); }`,
      `.r3 { fill: var(--y); }`,
      `.r4 { fill: var(--p, #123456); }`,
      `.r5 { fill: var(--fb-a, #123456); }`,
      `.r6 { fill: var(--self-fb, #123456); }`,
      `</style>`,
      `<rect class="r1" x="0" y="0" width="100" height="100" />`,
      `<rect class="r2" x="100" y="0" width="100" height="100" />`,
      `<rect class="r3" x="200" y="0" width="100" height="100" />`,
      `<rect class="r4" x="300" y="0" width="100" height="100" />`,
      `<rect class="r5" x="400" y="0" width="100" height="100" />`,
      `<rect class="r6" x="500" y="0" width="100" height="100" />`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 100, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 300, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 500, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 700, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 900, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 1100, 100)).toEqual([0x12, 0x34, 0x56]);
  });

  test("evaluates @supports feature declarations and @media boolean or/and/not conditions accurately", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 100" width="1000" height="100">`,
      `<style>`,
      `.s1 { fill: #123456; }`,
      `@supports (unknown-feature: unknown-value) { .s1 { fill: #aabbcc; } }`,
      `.s2 { fill: #aabbcc; }`,
      `@supports not (unknown-feature: unknown-value) { .s2 { fill: #123456; } }`,
      `.s3 { fill: #123456; }`,
      `@supports (fill: color-mix(in bogus-space, red, blue)) { .s3 { fill: #aabbcc; } }`,
      `.s4 { fill: #123456; }`,
      `@supports (fill: bogus) { .s4 { fill: #aabbcc; } }`,
      `@supports (opacity: bogus) { .s4 { fill: #aabbcc; } }`,
      `@supports (fill: rgb(12abc 34 56)) { .s4 { fill: #aabbcc; } }`,
      `@supports (fill: #1g2) { .s4 { fill: #aabbcc; } }`,
      `@supports (fill: var(bogus)) { .s4 { fill: #aabbcc; } }`,
      `.s5 { fill: #aabbcc; }`,
      `@supports (fill: #123456) and (color: color-mix(in oklab, red, blue)) { .s5 { fill: #123456; } }`,
      `.s6 { fill: #aabbcc; }`,
      `@supports (fill: hotpink) { .s6 { fill: #123456; } }`,
      `.s7 { fill: #aabbcc; }`,
      `@supports (fill: var(--custom-color)) { .s7 { fill: #123456; } }`,
      `.m1 { fill: #aabbcc; }`,
      `@media (prefers-color-scheme: dark) or (prefers-color-scheme: light) { .m1 { fill: #123456; } }`,
      `.m2 { fill: #123456; }`,
      `@media (prefers-color-scheme: dark) or (prefers-reduced-motion: no-preference) { .m2 { fill: #aabbcc; } }`,
      `.m3 { fill: #aabbcc; }`,
      `@media screen and ((prefers-color-scheme: dark) or (not (prefers-color-scheme: dark))) { .m3 { fill: #123456; } }`,
      `</style>`,
      `<rect class="s1" x="0" y="0" width="100" height="100" />`,
      `<rect class="s2" x="100" y="0" width="100" height="100" />`,
      `<rect class="s3" x="200" y="0" width="100" height="100" />`,
      `<rect class="s4" x="300" y="0" width="100" height="100" />`,
      `<rect class="s5" x="400" y="0" width="100" height="100" />`,
      `<rect class="s6" x="500" y="0" width="100" height="100" />`,
      `<rect class="s7" x="600" y="0" width="100" height="100" />`,
      `<rect class="m1" x="700" y="0" width="100" height="100" />`,
      `<rect class="m2" x="800" y="0" width="100" height="100" />`,
      `<rect class="m3" x="900" y="0" width="100" height="100" />`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 100, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 300, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 500, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 700, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 900, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 1100, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 1300, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 1500, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 1700, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 1900, 100)).toEqual([0x12, 0x34, 0x56]);
  });

  test("recovers unclosed EOF CSS blocks, preserves quoted comment text, and resolves rem against root html font-size", async () => {
    const { parseHTML } = await import("linkedom");
    const {
      parsePageSvgStylesheets,
      resolveInlineSvgMarkupInDocument,
      sanitizeSvgCssText,
    } = await import("./svg-css");

    expect(sanitizeSvgCssText('font-family: "Family {; /* quoted */"')).toBe(
      'font-family: "Family {; /* quoted */"',
    );

    const eofSvg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100">`,
      `<style>.box{fill:#123456</style>`,
      `<rect class="box" x="0" y="0" width="200" height="100" />`,
      `</svg>`,
    ].join("");
    const eofResult = await rasterizeInlineSvgToPng(eofSvg);
    expect(eofResult).not.toBeNull();
    if (eofResult !== null) {
      const decoded = decodeRgbaPng(eofResult.bytes);
      expect(readPixelRgb(decoded, 200, 100)).toEqual([0x12, 0x34, 0x56]);
    }

    const { document } = parseHTML(`<!doctype html><html><head><style>
      html { font-size: 20px; }
      .label { font-family: "Family {; /* quoted */"; font-size: 1rem; fill: #123456; }
      .sub { font-size: 1.5rem; fill: #123456; }
      @media screen { .nested { fill: #654321 }
    </style></head><body>
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100">
        <rect class="nested" x="0" y="0" width="200" height="100" />
        <text class="label" x="10" y="40">Hello</text>
        <text class="sub" x="10" y="80">World</text>
      </svg>
    </body></html>`);
    const svg = document.querySelector("svg");
    expect(svg).not.toBeNull();
    if (svg === null) return;
    const resolved = resolveInlineSvgMarkupInDocument(
      svg,
      parsePageSvgStylesheets(document),
    );
    expect(resolved).toContain("Family {; /* quoted */");
    expect(resolved).toContain("font-size: 20px");
    expect(resolved).toContain("font-size: 30px");
    const nestedResult = await rasterizeInlineSvgToPng(resolved);
    expect(nestedResult).not.toBeNull();
    if (nestedResult !== null) {
      const decoded = decodeRgbaPng(nestedResult.bytes);
      expect(readPixelRgb(decoded, 380, 10)).toEqual([0x65, 0x43, 0x21]);
    }
  });

  test("preserves document order across page and inline SVG style elements", async () => {
    const { parseHTML } = await import("linkedom");
    const { parsePageSvgStylesheets, resolveInlineSvgMarkupInDocument } =
      await import("./svg-css");
    const { document } = parseHTML(`<!doctype html><html><head>
      <style>.early { fill: #ef4444; } .broken { fill: #000</style>
    </head><body>
      <svg id="s1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100">
        <style>
          .late-override { fill: #ef4444; }
          .early { fill: #16a34a; }
        </style>
        <rect class="late-override" x="0" y="0" width="100" height="100" />
        <rect class="early" x="100" y="0" width="100" height="100" />
      </svg>
      <style>.late-override { fill: #2563eb; }</style>
    </body></html>`);
    const svg = document.querySelector("#s1");
    expect(svg).not.toBeNull();
    if (svg === null) return;
    const resolved = resolveInlineSvgMarkupInDocument(
      svg,
      parsePageSvgStylesheets(document),
    );
    const result = await rasterizeInlineSvgToPng(resolved);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 100, 100)).toEqual([37, 99, 235]);
    expect(readPixelRgb(decoded, 300, 100)).toEqual([22, 163, 74]);
  });

  test("evaluates responsive width media queries against one consistent viewport width", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 100" width="600" height="100">`,
      `<style>`,
      `.impossible { fill: #123456; }`,
      `@media (min-width: 1000px) and (max-width: 950px) { .impossible { fill: #aabbcc; } }`,
      `@media (600px < width > 900px) { .impossible { fill: #aabbcc; } }`,
      `@media (min-width: 800) { .impossible { fill: #aabbcc; } }`,
      `.desktop { fill: #2563eb; }`,
      `.mobile { fill: #16a34a; }`,
      `@media (max-width: 960px) { .desktop { display: none; } }`,
      `@media (min-width: 961px) { .mobile { display: none; } }`,
      `.range-ok { fill: #aabbcc; }`,
      `@media (600px < width <= 1200px) { .range-ok { fill: #123456; } }`,
      `.zero-ok { fill: #aabbcc; }`,
      `@media (min-width: 0) { .zero-ok { fill: #123456; } }`,
      `.reverse-ok { fill: #aabbcc; }`,
      `@media (1200px >= width > 600px) { .reverse-ok { fill: #123456; } }`,
      `</style>`,
      `<rect class="impossible" x="0" y="0" width="100" height="100" />`,
      `<rect class="desktop" x="100" y="0" width="100" height="100" />`,
      `<rect class="mobile" x="200" y="0" width="100" height="100" />`,
      `<rect class="range-ok" x="300" y="0" width="100" height="100" />`,
      `<rect class="zero-ok" x="400" y="0" width="100" height="100" />`,
      `<rect class="reverse-ok" x="500" y="0" width="100" height="100" />`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 100, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 300, 100)).toEqual([37, 99, 235]);
    expect(readPixelRgb(decoded, 500, 100)).toEqual([255, 255, 255]);
    expect(readPixelRgb(decoded, 700, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 900, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 1100, 100)).toEqual([0x12, 0x34, 0x56]);
  });

  test("preserves valid empty custom property values without triggering var() fallbacks", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 100" width="500" height="100">`,
      `<style>`,
      `svg { --parent-color: #ef4444; }`,
      `.box { --ok: ; --a: var(--ok, #ef4444); fill: var(--a, #123456); }`,
      `.toggle { --on: ; --off: initial; fill: var(--on, #ef4444) var(--off, #123456); }`,
      `.override { --parent-color: ; fill: var(--parent-color, #123456); }`,
      `.empty-fb { --e: var(--missing, ); fill: var(--e, #123456); }`,
      `.sup-empty { fill: #ef4444; }`,
      `@supports (--ok: ) { .sup-empty { fill: #2563eb; } }`,
      `</style>`,
      `<rect class="box" x="0" y="0" width="100" height="100" />`,
      `<rect class="toggle" x="100" y="0" width="100" height="100" />`,
      `<rect class="override" x="200" y="0" width="100" height="100" />`,
      `<rect class="empty-fb" x="300" y="0" width="100" height="100" />`,
      `<rect class="sup-empty" x="400" y="0" width="100" height="100" />`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 100, 100)).toEqual([0, 0, 0]);
    expect(readPixelRgb(decoded, 300, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 500, 100)).toEqual([0, 0, 0]);
    expect(readPixelRgb(decoded, 700, 100)).toEqual([0, 0, 0]);
    expect(readPixelRgb(decoded, 900, 100)).toEqual([37, 99, 235]);
  });

  test("expands CSS font shorthands into cascaded longhands before removing SVG stylesheets", async () => {
    const { parseHTML } = await import("linkedom");
    const { parsePageSvgStylesheets, resolveInlineSvgMarkupInDocument } =
      await import("./svg-css");
    const { document } = parseHTML(`<!doctype html><html><head>
      <style>
        html { font: 20px sans-serif; }
        :root {
          --label-font: italic 700 22px/1.2 serif;
          --sz: 20px;
          --fam: monospace;
          --wt: 700;
        }
        .basic { font: italic bold 24px serif; }
        .lh-rem { font: 600 1.5rem/1.4 "Geist", sans-serif; }
        .override-after { font: italic bold 24px serif; font-weight: 400; }
        .reset-before { font-weight: 700; font: 18px sans-serif; }
        .var-full { font: var(--label-font); }
        .var-part { font: bold var(--sz) var(--fam); }
        .var-weight { font: var(--wt) 24px serif; }
        .invalid-keep { font-size: 14px; font: 24px; font: bold serif; font: italic italic 24px serif; }
        .sup-ok { fill: #ef4444; }
        @supports (font: italic bold 24px serif) { .sup-ok { fill: #2563eb; } }
        .sup-bad { fill: #123456; }
        @supports (font: 24px) { .sup-bad { fill: #ef4444; } }
      </style>
    </head><body>
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 200" width="300" height="200">
        <rect class="sup-ok" x="0" y="0" width="100" height="50" />
        <rect class="sup-bad" x="100" y="0" width="100" height="50" />
        <text id="t-basic" class="basic" x="10" y="80">Basic</text>
        <text id="t-lh" class="lh-rem" x="10" y="105">Rem</text>
        <text id="t-over" class="override-after" x="10" y="130">Over</text>
        <text id="t-reset" class="reset-before" x="10" y="155">Reset</text>
        <text id="t-vfull" class="var-full" x="150" y="80">VFull</text>
        <text id="t-vpart" class="var-part" x="150" y="105">VPart</text>
        <text id="t-vwt" class="var-weight" x="150" y="155">VWt</text>
        <text id="t-inv" class="invalid-keep" x="150" y="130">Inv</text>
      </svg>
    </body></html>`);

    const svg = document.querySelector("svg");
    expect(svg).not.toBeNull();
    if (svg === null) return;
    const resolved = resolveInlineSvgMarkupInDocument(
      svg,
      parsePageSvgStylesheets(document),
    );
    const { document: outDoc } = parseHTML(resolved);
    const styleOf = (id: string) =>
      outDoc.querySelector(`#${id}`)?.getAttribute("style") ?? "";

    expect(styleOf("t-basic")).toContain("font-style: italic");
    expect(styleOf("t-basic")).toContain("font-weight: bold");
    expect(styleOf("t-basic")).toContain("font-size: 24px");
    expect(styleOf("t-basic")).toContain("font-family: serif");

    expect(styleOf("t-lh")).toContain("font-weight: 600");
    expect(styleOf("t-lh")).toContain("font-size: 30px");
    expect(styleOf("t-lh")).toContain('font-family: "Geist", sans-serif');

    expect(styleOf("t-over")).toContain("font-style: italic");
    expect(styleOf("t-over")).toContain("font-weight: 400");
    expect(styleOf("t-over")).toContain("font-size: 24px");

    expect(styleOf("t-reset")).toContain("font-weight: normal");
    expect(styleOf("t-reset")).toContain("font-size: 18px");

    expect(styleOf("t-vfull")).toContain("font-style: italic");
    expect(styleOf("t-vfull")).toContain("font-weight: 700");
    expect(styleOf("t-vfull")).toContain("font-size: 22px");
    expect(styleOf("t-vfull")).toContain("font-family: serif");

    expect(styleOf("t-vpart")).toContain("font-weight: bold");
    expect(styleOf("t-vpart")).toContain("font-size: 20px");
    expect(styleOf("t-vpart")).toContain("font-family: monospace");

    expect(styleOf("t-vwt")).toContain("font-weight: 700");
    expect(styleOf("t-vwt")).toContain("font-size: 24px");
    expect(styleOf("t-vwt")).toContain("font-family: serif");

    expect(styleOf("t-inv")).toContain("font-size: 14px");
    expect(styleOf("t-inv")).not.toContain("24px");

    const raster = await rasterizeInlineSvgToPng(resolved);
    expect(raster).not.toBeNull();
    if (raster === null) return;
    const decoded = decodeRgbaPng(raster.bytes);
    expect(readPixelRgb(decoded, 100, 50)).toEqual([37, 99, 235]);
    expect(readPixelRgb(decoded, 300, 50)).toEqual([0x12, 0x34, 0x56]);
  });

  test("rejects malformed @supports and @media feature conditions with function whitespace, semicolons, or missing operators", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 100" width="600" height="100">`,
      `<style>`,
      `@supports (fill: var (--ok)) { .bad-var-space { fill: #aabbcc; } }`,
      `@supports (fill: rgb (12 34 56)) { .bad-rgb-space { fill: #aabbcc; } }`,
      `@supports (--ok:1; color:red) { .bad-semi { fill: #aabbcc; } }`,
      `@supports (fill: var(--ok); color:red) { .bad-semi { fill: #aabbcc; } }`,
      `@media (width 1024px) { .bad-media { fill: #aabbcc; } }`,
      `@media (min-width 800px) { .bad-media { fill: #aabbcc; } }`,
      `.ok-quoted { fill: #ef4444; }`,
      `@supports (--ok: "a;b") { .ok-quoted { fill: #2563eb; } }`,
      `.ok-bool-media { fill: #ef4444; }`,
      `@media (width) { .ok-bool-media { fill: #16a34a; } }`,
      `</style>`,
      `<rect class="bad-var-space" fill="#123456" x="0" y="0" width="100" height="100" />`,
      `<rect class="bad-rgb-space" fill="#123456" x="100" y="0" width="100" height="100" />`,
      `<rect class="bad-semi" fill="#123456" x="200" y="0" width="100" height="100" />`,
      `<rect class="bad-media" fill="#123456" x="300" y="0" width="100" height="100" />`,
      `<rect class="ok-quoted" x="400" y="0" width="100" height="100" />`,
      `<rect class="ok-bool-media" x="500" y="0" width="100" height="100" />`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 100, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 300, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 500, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 700, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 900, 100)).toEqual([37, 99, 235]);
    expect(readPixelRgb(decoded, 1100, 100)).toEqual([22, 163, 74]);
  });

  test("resolves all CSS Color 4 named colors inside color-mix() and @supports", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 100" width="400" height="100">`,
      `<style>`,
      `.mix-hotpink { fill: color-mix(in srgb, hotpink, blue); }`,
      `.sup-mix { fill: #123456; }`,
      `@supports (fill: color-mix(in srgb, hotpink, blue)) { .sup-mix { fill: #aabbcc; } }`,
      `.mix-rebecca { fill: color-mix(in srgb, rebeccapurple, coral); }`,
      `.direct-rebecca { fill: rebeccapurple; }`,
      `</style>`,
      `<rect class="mix-hotpink" fill="#123456" x="0" y="0" width="100" height="100" />`,
      `<rect class="sup-mix" x="100" y="0" width="100" height="100" />`,
      `<rect class="mix-rebecca" x="200" y="0" width="100" height="100" />`,
      `<rect class="direct-rebecca" x="300" y="0" width="100" height="100" />`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 100, 100)).toEqual([128, 53, 218]);
    expect(readPixelRgb(decoded, 300, 100)).toEqual([0xaa, 0xbb, 0xcc]);
    expect(readPixelRgb(decoded, 500, 100)).toEqual([179, 89, 117]);
    expect(readPixelRgb(decoded, 700, 100)).toEqual([102, 51, 153]);
  });

  test("converts leading-decimal and negative rem lengths completely against root font-size", async () => {
    const { parseHTML } = await import("linkedom");
    const { parsePageSvgStylesheets, resolveInlineSvgMarkupInDocument } =
      await import("./svg-css");
    const { document } = parseHTML(`<!doctype html><html><head>
      <style>
        .half { font-size: .5rem; letter-spacing: -.25rem; stroke-width: .125rem; }
      </style>
    </head><body>
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100">
        <text id="t-half" class="half" x="10" y="50">Half</text>
      </svg>
    </body></html>`);

    const svg = document.querySelector("svg");
    expect(svg).not.toBeNull();
    if (svg === null) return;
    const resolved = resolveInlineSvgMarkupInDocument(
      svg,
      parsePageSvgStylesheets(document),
    );
    expect(resolved).toContain("font-size: 8px");
    expect(resolved).toContain("letter-spacing: -4px");
    expect(resolved).toContain("stroke-width: 2px");
    expect(resolved).not.toContain(".80px");
    expect(resolved).not.toContain("-.400px");

    const { document: customRootDoc } = parseHTML(`<!doctype html><html><head>
      <style>
        html { font-size: .5in; }
        .scaled { font-size: .5rem; }
      </style>
    </head><body>
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100">
        <text class="scaled" x="10" y="50">Scaled</text>
      </svg>
    </body></html>`);
    const customSvg = customRootDoc.querySelector("svg");
    expect(customSvg).not.toBeNull();
    if (customSvg === null) return;
    const customResolved = resolveInlineSvgMarkupInDocument(
      customSvg,
      parsePageSvgStylesheets(customRootDoc),
    );
    expect(customResolved).toContain("font-size: 24px");
  });

  test("preserves cross-parent selector combinations in CSS nesting with multiple & references", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 100" width="300" height="100">`,
      `<style>`,
      `rect { fill: #ef4444; }`,
      `.a, .b { & + & { fill: #2563eb; } }`,
      `.panel { [data-tag="a&b"] { fill: #16a34a; } }`,
      `</style>`,
      `<g class="panel">`,
      `<rect class="a" x="0" y="0" width="100" height="100" />`,
      `<rect class="b" x="100" y="0" width="100" height="100" />`,
      `<rect data-tag="a&amp;b" x="200" y="0" width="100" height="100" />`,
      `</g>`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 100, 100)).toEqual([239, 68, 68]);
    expect(readPixelRgb(decoded, 300, 100)).toEqual([37, 99, 235]);
    expect(readPixelRgb(decoded, 500, 100)).toEqual([22, 163, 74]);
  });

  test("rejects featureless media ranges, extra media tokens, spaced var() on non-color properties, and empty font-family commas", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 700 100" width="700" height="100">`,
      `<style>`,
      `@media (400px < 900px) { .b1 { fill: #aabbcc; } }`,
      `@media (hover: hover junk) { .b2 { fill: #aabbcc; } }`,
      `@supports (stroke-width: var (--w)) { .b3 { fill: #aabbcc; } }`,
      `@supports (font: 24px serif,,monospace) { .b4 { fill: #aabbcc; } }`,
      `.ok1 { fill: #ef4444; }`,
      `@media (hover: hover) { .ok1 { fill: #2563eb; } }`,
      `.ok2 { fill: #ef4444; }`,
      `@media (height >= 400px) { .ok2 { fill: #16a34a; } }`,
      `.ok3 { fill: #ef4444; }`,
      `@supports (stroke-width: 2px) { .ok3 { fill: #2563eb; } }`,
      `</style>`,
      `<rect class="b1" fill="#123456" x="0" y="0" width="100" height="100" />`,
      `<rect class="b2" fill="#123456" x="100" y="0" width="100" height="100" />`,
      `<rect class="b3" fill="#123456" x="200" y="0" width="100" height="100" />`,
      `<rect class="b4" fill="#123456" x="300" y="0" width="100" height="100" />`,
      `<rect class="ok1" x="400" y="0" width="100" height="100" />`,
      `<rect class="ok2" x="500" y="0" width="100" height="100" />`,
      `<rect class="ok3" x="600" y="0" width="100" height="100" />`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 100, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 300, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 500, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 700, 100)).toEqual([0x12, 0x34, 0x56]);
    expect(readPixelRgb(decoded, 900, 100)).toEqual([37, 99, 235]);
    expect(readPixelRgb(decoded, 1100, 100)).toEqual([22, 163, 74]);
    expect(readPixelRgb(decoded, 1300, 100)).toEqual([37, 99, 235]);
  });

  test("honors font:inherit, resets superseded longhands on invalid computed font var(), and ignores parse-invalid font shorthands", async () => {
    const renderVariant = async (
      textAttrs: string,
      extraStyle = "",
    ): Promise<Uint8Array> => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100">${extraStyle}<g style="font-size:12px"><text x="10" y="55" ${textAttrs}>Hello</text></g></svg>`;
      const res = await rasterizeInlineSvgToPng(svg);
      if (res === null) {
        throw new Error("Expected SVG rasterization result");
      }
      return res.bytes;
    };

    const control12 = await renderVariant("");
    const control32 = await renderVariant(`style="font-size:32px"`);
    expect(Buffer.compare(control12, control32)).not.toBe(0);

    const fontInherit = await renderVariant(
      `style="font-size:32px; font:inherit"`,
    );
    expect(Buffer.compare(fontInherit, control12)).toBe(0);

    const fontInheritOverAttr = await renderVariant(
      `font-size="32" style="font:inherit"`,
    );
    expect(Buffer.compare(fontInheritOverAttr, control12)).toBe(0);

    const fontVarMissing = await renderVariant(
      `style="font-size:32px; font:var(--missing)"`,
    );
    expect(Buffer.compare(fontVarMissing, control12)).toBe(0);

    const fontVarInvalid = await renderVariant(
      `style="font-size:32px; font:var(--bad)"`,
      `<style>:root { --bad: 12px serif,,sans-serif; }</style>`,
    );
    expect(Buffer.compare(fontVarInvalid, control12)).toBe(0);

    const fontInvalidSyntax = await renderVariant(
      `style="font-size:32px; font:12px serif,,sans-serif"`,
    );
    expect(Buffer.compare(fontInvalidSyntax, control32)).toBe(0);

    const fontVarBeforeLonghand = await renderVariant(
      `style="font:var(--missing); font-size:32px"`,
    );
    expect(Buffer.compare(fontVarBeforeLonghand, control32)).toBe(0);

    const importantBeatsInherit = await renderVariant(
      `style="font-size:32px !important; font:inherit"`,
    );
    expect(Buffer.compare(importantBeatsInherit, control32)).toBe(0);
  });

  test("treats unset custom properties as inherited values rather than literal keywords", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100" style="--ink: #ef4444; --root-only: unset">`,
      `<g style="--ink: unset">`,
      `<rect x="0" y="0" width="100" height="100" style="fill: var(--ink)" />`,
      `<rect x="100" y="0" width="100" height="100" style="fill: var(--root-only, #123456)" />`,
      `</g>`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 100, 100)).toEqual([239, 68, 68]);
    expect(readPixelRgb(decoded, 300, 100)).toEqual([0x12, 0x34, 0x56]);
  });

  test("preserves source declaration order around nested CSS rules and nested @media blocks", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 100" width="400" height="100">`,
      `<style>`,
      `.a { fill: #ef4444; & { fill: #2563eb; } fill: #16a34a; }`,
      `.b { fill: #ef4444; @media (min-width: 600px) { fill: #2563eb; } }`,
      `.c { fill: #ef4444; @media (min-width: 600px) { fill: #2563eb; } fill: #16a34a }`,
      `.d { fill: #16a34a; & { fill: #2563eb; } }`,
      `</style>`,
      `<rect class="a" x="0" y="0" width="100" height="100" />`,
      `<rect class="b" x="100" y="0" width="100" height="100" />`,
      `<rect class="c" x="200" y="0" width="100" height="100" />`,
      `<rect class="d" x="300" y="0" width="100" height="100" />`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 100, 100)).toEqual([22, 163, 74]);
    expect(readPixelRgb(decoded, 300, 100)).toEqual([37, 99, 235]);
    expect(readPixelRgb(decoded, 500, 100)).toEqual([22, 163, 74]);
    expect(readPixelRgb(decoded, 700, 100)).toEqual([37, 99, 235]);
  });

  test("evaluates non-width media ranges against a consistent viewport and rejects empty or unknown-negated media queries", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 100" width="1000" height="100">`,
      `<style>`,
      `@media (900px < height < 400px) { .b1 { fill: #ef4444; } }`,
      `@media (min-height: 1000px) and (max-height: 500px) { .b2 { fill: #ef4444; } }`,
      `@media (hover: none), { .b3 { fill: #ef4444; } }`,
      `@media , (hover: none) { .b4 { fill: #ef4444; } }`,
      `@media not (hover: bogus) { .b5 { fill: #ef4444; } }`,
      `@media not (400px < 900px) { .b6 { fill: #ef4444; } }`,
      `@media not screen and (hover: bogus) { .b7 { fill: #ef4444; } }`,
      `@media (400px < height < 900px) { .ok1 { fill: #16a34a; } }`,
      `@media { .ok2 { fill: #16a34a; } }`,
      `@media not (900px < height < 400px) { .ok3 { fill: #16a34a; } }`,
      `</style>`,
      `<rect class="b1" fill="#2563eb" x="0" y="0" width="100" height="100" />`,
      `<rect class="b2" fill="#2563eb" x="100" y="0" width="100" height="100" />`,
      `<rect class="b3" fill="#2563eb" x="200" y="0" width="100" height="100" />`,
      `<rect class="b4" fill="#2563eb" x="300" y="0" width="100" height="100" />`,
      `<rect class="b5" fill="#2563eb" x="400" y="0" width="100" height="100" />`,
      `<rect class="b6" fill="#2563eb" x="500" y="0" width="100" height="100" />`,
      `<rect class="b7" fill="#2563eb" x="600" y="0" width="100" height="100" />`,
      `<rect class="ok1" fill="#2563eb" x="700" y="0" width="100" height="100" />`,
      `<rect class="ok2" fill="#2563eb" x="800" y="0" width="100" height="100" />`,
      `<rect class="ok3" fill="#2563eb" x="900" y="0" width="100" height="100" />`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    for (let i = 0; i < 7; i += 1) {
      expect(readPixelRgb(decoded, i * 200 + 100, 100)).toEqual([37, 99, 235]);
    }
    for (let i = 7; i < 10; i += 1) {
      expect(readPixelRgb(decoded, i * 200 + 100, 100)).toEqual([22, 163, 74]);
    }
  });

  test("rejects invalid CSS math functions in @supports and reserved keywords inside multi-word unquoted font families", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 100" width="800" height="100">`,
      `<style>`,
      `@supports (font-size: calc(bogus)) { .b1 { fill: #ef4444; } }`,
      `@supports (stroke-width: calc(10px +)) { .b2 { fill: #ef4444; } }`,
      `@supports (font-size: clamp(12px, 24px)) { .b3 { fill: #ef4444; } }`,
      `@supports (font-size: calc(10px+5px)) { .b4 { fill: #ef4444; } }`,
      `@supports (font-family: inherit Foo) { .b5 { fill: #ef4444; } }`,
      `@supports (font-size: calc(12px + 4px)) { .ok1 { fill: #16a34a; } }`,
      `@supports (font-size: clamp(12px, 2vw, 24px)) { .ok2 { fill: #16a34a; } }`,
      `@supports (opacity: calc(0.25 + 0.5)) { .ok3 { fill: #16a34a; } }`,
      `</style>`,
      `<rect class="b1" fill="#2563eb" x="0" y="0" width="100" height="100" />`,
      `<rect class="b2" fill="#2563eb" x="100" y="0" width="100" height="100" />`,
      `<rect class="b3" fill="#2563eb" x="200" y="0" width="100" height="100" />`,
      `<rect class="b4" fill="#2563eb" x="300" y="0" width="100" height="100" />`,
      `<rect class="b5" fill="#2563eb" x="400" y="0" width="100" height="100" />`,
      `<rect class="ok1" fill="#2563eb" x="500" y="0" width="100" height="100" />`,
      `<rect class="ok2" fill="#2563eb" x="600" y="0" width="100" height="100" />`,
      `<rect class="ok3" fill="#2563eb" x="700" y="0" width="100" height="100" />`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    for (let i = 0; i < 5; i += 1) {
      expect(readPixelRgb(decoded, i * 200 + 100, 100)).toEqual([37, 99, 235]);
    }
    for (let i = 5; i < 8; i += 1) {
      expect(readPixelRgb(decoded, i * 200 + 100, 100)).toEqual([22, 163, 74]);
    }

    const control32Svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><text x="10" y="60" style="font-size:32px">Hello</text></svg>`;
    const control12Svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><text x="10" y="60" style="font:12px &quot;inherit Foo&quot;">Hello</text></svg>`;
    const reservedLeadingSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><text x="10" y="60" style="font-size:32px;font:12px inherit Foo">Hello</text></svg>`;
    const reservedTrailingSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><text x="10" y="60" style="font-size:32px;font:12px Foo initial">Hello</text></svg>`;
    const quotedReservedSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><text x="10" y="60" style="font-size:32px;font:12px &quot;inherit Foo&quot;">Hello</text></svg>`;

    const [
      control32,
      control12,
      reservedLeading,
      reservedTrailing,
      quotedReserved,
    ] = await Promise.all([
      rasterizeInlineSvgToPng(control32Svg),
      rasterizeInlineSvgToPng(control12Svg),
      rasterizeInlineSvgToPng(reservedLeadingSvg),
      rasterizeInlineSvgToPng(reservedTrailingSvg),
      rasterizeInlineSvgToPng(quotedReservedSvg),
    ]);
    expect(control32).not.toBeNull();
    expect(control12).not.toBeNull();
    expect(reservedLeading).not.toBeNull();
    expect(reservedTrailing).not.toBeNull();
    expect(quotedReserved).not.toBeNull();
    if (
      control32 === null ||
      control12 === null ||
      reservedLeading === null ||
      reservedTrailing === null ||
      quotedReserved === null
    ) {
      return;
    }
    expect(
      Buffer.from(reservedLeading.bytes).equals(Buffer.from(control32.bytes)),
    ).toBe(true);
    expect(
      Buffer.from(reservedTrailing.bytes).equals(Buffer.from(control32.bytes)),
    ).toBe(true);
    expect(
      Buffer.from(quotedReserved.bytes).equals(Buffer.from(control12.bytes)),
    ).toBe(true);
    expect(
      Buffer.from(control12.bytes).equals(Buffer.from(control32.bytes)),
    ).toBe(false);
  });

  test("converts scientific-notation rem lengths and root font sizes without corrupting exponents", async () => {
    const { parseHTML } = await import("linkedom");
    const { parsePageSvgStylesheets, resolveInlineSvgMarkupInDocument } =
      await import("./svg-css");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><text x="10" y="60" style="font-size:1e-1rem;letter-spacing:-2.5e-1rem">Hello</text><text x="10" y="90" style="font-size:.5e+1rem">Big</text></svg>`;
    const { document } = parseHTML(
      `<!doctype html><html><body>${svg}</body></html>`,
    );
    const svgEl = document.querySelector("svg");
    expect(svgEl).not.toBeNull();
    if (svgEl === null) return;
    const styled = resolveInlineSvgMarkupInDocument(
      svgEl,
      parsePageSvgStylesheets(document),
    );
    expect(styled).toContain("font-size: 1.6px");
    expect(styled).not.toContain("1e-16px");
    expect(styled).toContain("letter-spacing: -4px");
    expect(styled).toContain("font-size: 80px");

    const customRootHtml = `<!doctype html><html><head><style>html { font-size: 2e1px; }</style></head><body><svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><text x="10" y="60" style="font-size:1e-1rem">Hello</text></svg></body></html>`;
    const parsedCustom = parseHTML(customRootHtml);
    const customSvgEl = parsedCustom.document.querySelector("svg");
    expect(customSvgEl).not.toBeNull();
    if (customSvgEl === null) return;
    const styledCustom = resolveInlineSvgMarkupInDocument(
      customSvgEl,
      parsePageSvgStylesheets(parsedCustom.document),
    );
    expect(styledCustom).toContain("font-size: 2px");

    const scientificSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><text x="10" y="60" style="font-size:1e-1rem">Hello</text></svg>`;
    const explicitControlSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><text x="10" y="60" style="font-size:1.6px">Hello</text></svg>`;
    const [scientificPng, controlPng] = await Promise.all([
      rasterizeInlineSvgToPng(scientificSvg),
      rasterizeInlineSvgToPng(explicitControlSvg),
    ]);
    expect(scientificPng).not.toBeNull();
    expect(controlPng).not.toBeNull();
    if (scientificPng === null || controlPng === null) return;
    expect(
      Buffer.from(scientificPng.bytes).equals(Buffer.from(controlPng.bytes)),
    ).toBe(true);
  });

  test("ignores non-CSS style elements such as type=text/plain while applying type=text/css", async () => {
    const plainSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><g fill="red"><style type="text/plain">.ink{display:none}</style><rect class="ink" width="160" height="100"/></g></svg>`;
    const cssTypeSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><g fill="red"><style type="TEXT/CSS">.ink{fill:#2563eb}</style><rect class="ink" width="160" height="100"/></g></svg>`;

    const [plainRes, cssRes] = await Promise.all([
      rasterizeInlineSvgToPng(plainSvg),
      rasterizeInlineSvgToPng(cssTypeSvg),
    ]);
    expect(plainRes).not.toBeNull();
    expect(cssRes).not.toBeNull();
    if (plainRes === null || cssRes === null) return;
    expect(readPixelRgb(decodeRgbaPng(plainRes.bytes), 100, 100)).toEqual([
      255, 0, 0,
    ]);
    expect(readPixelRgb(decodeRgbaPng(cssRes.bytes), 100, 100)).toEqual([
      37, 99, 235,
    ]);
  });

  test("preserves local inline SVG styles even when preceding page CSS exhausts page rule or character budgets", async () => {
    const { parseHTML } = await import("linkedom");
    const { parsePageSvgStylesheets, resolveInlineSvgMarkupInDocument } =
      await import("./svg-css");
    const headRules = Array.from(
      { length: 4_000 },
      (_, i) => `.x${String(i)}{fill:green}`,
    ).join("");
    const htmlWithManyRules = `<!doctype html><html><head><style>${headRules}</style></head><body><svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><style>.ink{fill:red}</style><rect class="ink" width="160" height="100"/></svg></body></html>`;
    const parsedManyRules = parseHTML(htmlWithManyRules);
    const svgManyRules = parsedManyRules.document.querySelector("svg");
    expect(svgManyRules).not.toBeNull();
    if (svgManyRules === null) return;
    const styledManyRules = resolveInlineSvgMarkupInDocument(
      svgManyRules,
      parsePageSvgStylesheets(parsedManyRules.document),
    );
    const pngManyRules = await rasterizeInlineSvgToPng(styledManyRules);
    expect(pngManyRules).not.toBeNull();
    if (pngManyRules === null) return;
    expect(readPixelRgb(decodeRgbaPng(pngManyRules.bytes), 100, 100)).toEqual([
      255, 0, 0,
    ]);

    const hugePageCss = `.pad{margin:0}${" ".repeat(520 * 1024)}`;
    const htmlWithHugeCss = `<!doctype html><html><head><style>${hugePageCss}</style></head><body><svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><style>.ink{fill:#2563eb}</style><rect class="ink" width="160" height="100"/></svg></body></html>`;
    const parsedHugeCss = parseHTML(htmlWithHugeCss);
    const svgHugeCss = parsedHugeCss.document.querySelector("svg");
    expect(svgHugeCss).not.toBeNull();
    if (svgHugeCss === null) return;
    const styledHugeCss = resolveInlineSvgMarkupInDocument(
      svgHugeCss,
      parsePageSvgStylesheets(parsedHugeCss.document),
    );
    const pngHugeCss = await rasterizeInlineSvgToPng(styledHugeCss);
    expect(pngHugeCss).not.toBeNull();
    if (pngHugeCss === null) return;
    expect(readPixelRgb(decodeRgbaPng(pngHugeCss.bytes), 100, 100)).toEqual([
      37, 99, 235,
    ]);
  });

  test("resolves currentColor inside color-mix() from element color, inherited color, and @supports", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 100" width="600" height="100">`,
      `<style>`,
      `@supports (fill: color-mix(in srgb, currentColor, white)) { .sup { fill: #16a34a; } }`,
      `</style>`,
      `<rect x="0" y="0" width="200" height="100" style="color:red;fill:color-mix(in srgb,currentColor,white)" />`,
      `<g style="color:#0000ff"><rect x="200" y="0" width="200" height="100" style="fill:color-mix(in srgb,currentColor,white)" /></g>`,
      `<rect class="sup" fill="#ef4444" x="400" y="0" width="200" height="100" />`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 200, 100)).toEqual([255, 128, 128]);
    expect(readPixelRgb(decoded, 600, 100)).toEqual([128, 128, 255]);
    expect(readPixelRgb(decoded, 1000, 100)).toEqual([22, 163, 74]);
  });

  test("rolls back revert-layer declarations to earlier cascade layers for custom and SVG properties", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 100" width="600" height="100">`,
      `<style>`,
      `@layer base { .ink { --ink: #ef4444; } .direct { fill: #16a34a; } }`,
      `@layer overrides { .ink { --ink: revert-layer; fill: var(--ink); } .direct { fill: revert-layer; } }`,
      `</style>`,
      `<g style="--ink:#2563eb"><rect class="ink" x="0" y="0" width="200" height="100" /></g>`,
      `<rect class="direct" x="200" y="0" width="200" height="100" />`,
      `<g style="--ink:#2563eb"><rect style="--ink:revert-layer;fill:var(--ink)" x="400" y="0" width="200" height="100" /></g>`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 200, 100)).toEqual([239, 68, 68]);
    expect(readPixelRgb(decoded, 600, 100)).toEqual([22, 163, 74]);
    expect(readPixelRgb(decoded, 1000, 100)).toEqual([37, 99, 235]);
  });

  test("keeps default black fill on classed shapes when the SVG contains explicit light text", async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><rect width="160" height="100" class="banner"/><text x="10" y="50" fill="white">Warning</text></svg>`;
    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 200, 120)).toEqual([0, 0, 0]);
  });

  test("strips inert template and style subtrees when serializing resolved SVG XML", async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><template><style>.ink{fill:blue}</style></template><rect class="ink" width="160" height="100" fill="red"/></svg>`;
    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    expect(readPixelRgb(decodeRgbaPng(result.bytes), 100, 100)).toEqual([
      255, 0, 0,
    ]);
  });

  test("preserves inherited color across nested color:currentColor, inherit, unset, and resets on initial", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 100" width="800" height="100">`,
      `<g style="color:red"><g style="color:currentColor"><rect x="0" y="0" width="200" height="100" style="fill:color-mix(in srgb,currentColor,white)"/></g></g>`,
      `<g style="color:red"><g style="color:inherit"><rect x="200" y="0" width="200" height="100" style="fill:color-mix(in srgb,currentColor,white)"/></g></g>`,
      `<g style="color:red"><g style="color:unset"><rect x="400" y="0" width="200" height="100" style="fill:color-mix(in srgb,currentColor,white)"/></g></g>`,
      `<g style="color:red"><g style="color:initial"><rect x="600" y="0" width="200" height="100" style="fill:color-mix(in srgb,currentColor,white)"/></g></g>`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 200, 100)).toEqual([255, 128, 128]);
    expect(readPixelRgb(decoded, 600, 100)).toEqual([255, 128, 128]);
    expect(readPixelRgb(decoded, 1000, 100)).toEqual([255, 128, 128]);
    expect(readPixelRgb(decoded, 1400, 100)).toEqual([128, 128, 128]);
  });

  test("ignores parse-time invalid CSS property values before selecting cascade winners", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 100" width="600" height="100">`,
      `<style>`,
      `.paint { fill: #2563eb; fill: not-a-color; opacity: 1; opacity: bogus; display: block; display: bogus; }`,
      `.badfn { fill: #16a34a; fill: rgb(12abc, 0, 0); fill: var(bogus); fill: red !important !important; }`,
      `</style>`,
      `<path d="M10 50 L190 50" stroke-width="24" style="fill:none; stroke:red; stroke:not-a-color" />`,
      `<rect class="paint" x="200" y="0" width="200" height="100" />`,
      `<rect class="badfn" x="400" y="0" width="200" height="100" />`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 200, 100)).toEqual([255, 0, 0]);
    expect(readPixelRgb(decoded, 600, 100)).toEqual([37, 99, 235]);
    expect(readPixelRgb(decoded, 1000, 100)).toEqual([22, 163, 74]);
  });

  test("expands SVG marker shorthand into marker-start, marker-mid, and marker-end longhands", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100" viewBox="0 0 160 100">`,
      `<style>`,
      `path.all { marker: url(#m); }`,
      `path.end-off { marker: url(#m); marker-end: none; }`,
      `path.via-var { --mk: url(#m); marker: var(--mk); }`,
      `</style>`,
      `<defs>`,
      `<marker id="m" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="8" markerHeight="8">`,
      `<rect width="10" height="10" fill="red"/>`,
      `</marker>`,
      `</defs>`,
      `<path class="all" stroke="blue" d="M20 50 L130 50"/>`,
      `<path class="end-off" stroke="blue" d="M20 20 L130 20"/>`,
      `<path class="via-var" stroke="blue" d="M20 80 L130 80"/>`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 262, 104)).toEqual([255, 0, 0]);
    expect(readPixelRgb(decoded, 40, 44)).toEqual([255, 0, 0]);
    expect(readPixelRgb(decoded, 262, 44)).toEqual([255, 255, 255]);
    expect(readPixelRgb(decoded, 262, 164)).toEqual([255, 0, 0]);
  });

  test("preserves default black fill on classed open paths and polylines with enclosed area", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100" viewBox="0 0 160 100">`,
      `<path class="area" d="M0 90 L80 10 L160 90"/>`,
      `<text x="10" y="17">Demand</text>`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 160, 120)).toEqual([0, 0, 0]);

    const polySvg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100" viewBox="0 0 160 100">`,
      `<polyline class="area" points="0,90 80,10 160,90"/>`,
      `</svg>`,
    ].join("");
    const polyResult = await rasterizeInlineSvgToPng(polySvg);
    expect(polyResult).not.toBeNull();
    if (polyResult === null) return;
    expect(readPixelRgb(decodeRgbaPng(polyResult.bytes), 160, 120)).toEqual([
      0, 0, 0,
    ]);
  });

  test("unescapes CSS identifier escapes in property names, values, custom properties, and @supports", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100" viewBox="0 0 400 100">`,
      `<style>`,
      `rect.hex-prop { f\\69ll: red; }`,
      `rect.char-prop { f\\ill: #2563eb; }`,
      `rect.val-esc { --\\69nk: #16a34a; fill: var(--ink); }`,
      `@supports (f\\69ll: \\72 ed) { rect.sup-esc { fill: \\72 ed !\\69mportant; fill: #000; } }`,
      `</style>`,
      `<rect class="hex-prop" x="0" y="0" width="100" height="100" />`,
      `<rect class="char-prop" x="100" y="0" width="100" height="100" />`,
      `<rect class="val-esc" x="200" y="0" width="100" height="100" />`,
      `<rect class="sup-esc" x="300" y="0" width="100" height="100" />`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 100, 100)).toEqual([255, 0, 0]);
    expect(readPixelRgb(decoded, 300, 100)).toEqual([37, 99, 235]);
    expect(readPixelRgb(decoded, 500, 100)).toEqual([22, 163, 74]);
    expect(readPixelRgb(decoded, 700, 100)).toEqual([255, 0, 0]);
  });

  test("matches camelCase SVG attribute selectors and case-insensitive HTML ancestor attribute selectors", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100" viewBox="0 0 160 100">`,
      `<style>`,
      `svg[viewBox] > rect.presence { fill: blue; }`,
      `svg[viewBox="0 0 160 100"] > rect.exact { fill: #16a34a; }`,
      `svg[viewBox="0 0 10 10"] > rect.mismatch { fill: #16a34a; }`,
      `svg[viewbox] > rect.wrongcase { fill: #16a34a; }`,
      `</style>`,
      `<rect class="presence" x="0" y="0" width="40" height="100" fill="red"/>`,
      `<rect class="exact" x="40" y="0" width="40" height="100" fill="red"/>`,
      `<rect class="mismatch" x="80" y="0" width="40" height="100" fill="red"/>`,
      `<rect class="wrongcase" x="120" y="0" width="40" height="100" fill="red"/>`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 40, 100)).toEqual([0, 0, 255]);
    expect(readPixelRgb(decoded, 120, 100)).toEqual([22, 163, 74]);
    expect(readPixelRgb(decoded, 200, 100)).toEqual([255, 0, 0]);
    expect(readPixelRgb(decoded, 280, 100)).toEqual([255, 0, 0]);

    const { parseHTML } = await import("linkedom");
    const { parsePageSvgStylesheets, resolveInlineSvgMarkupInDocument } =
      await import("./svg-css");
    const html = `<!doctype html><html><head><style>div[data-Theme="light"] svg[viewBox] > rect { fill: #2563eb; }</style></head><body><div data-Theme="light"><svg xmlns="http://www.w3.org/2000/svg" width="160" height="100" viewBox="0 0 160 100"><rect width="160" height="100" fill="red"/></svg></div></body></html>`;
    const { document } = parseHTML(html);
    const svgEl = document.querySelector("svg");
    const divEl = document.querySelector("div");
    expect(svgEl).not.toBeNull();
    expect(divEl).not.toBeNull();
    if (svgEl === null || divEl === null) return;
    const resolved = resolveInlineSvgMarkupInDocument(
      svgEl,
      parsePageSvgStylesheets(document),
    );
    expect(resolved).toContain("fill: #2563eb");
    expect(resolved).not.toContain("data-almetia-");
    expect(
      svgEl
        .getAttributeNames()
        .some((n: string) => n.startsWith("data-almetia-")),
    ).toBe(false);
    expect(
      divEl
        .getAttributeNames()
        .some((n: string) => n.startsWith("data-almetia-")),
    ).toBe(false);
  });

  test("accepts adjacent function calls without intervening whitespace and rejects invalid transform or filter arguments", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" viewBox="0 0 200 100">`,
      `<style>`,
      `.compact { transform: translate(100px,0)scale(2); filter: opacity(50%)brightness(100%); }`,
      `</style>`,
      `<rect class="compact" x="0" y="0" width="50" height="100" fill="#2563eb" />`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 50, 100)).toEqual([255, 255, 255]);
    expect(readPixelRgb(decoded, 250, 100)).toEqual([146, 177, 245]);
    expect(readPixelRgb(decoded, 350, 100)).toEqual([146, 177, 245]);

    const invalidArgSvg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100" viewBox="0 0 160 100">`,
      `<style>`,
      `.shifted { transform: translate(30px, 0); transform: translate(invalid); transform: rotate(45px); transform: matrix(1, 2); filter: opacity(50%); filter: opacity(invalid); }`,
      `</style>`,
      `<rect class="shifted" x="0" y="0" width="20" height="100" fill="red" />`,
      `</svg>`,
    ].join("");
    const invalidArgRes = await rasterizeInlineSvgToPng(invalidArgSvg);
    expect(invalidArgRes).not.toBeNull();
    if (invalidArgRes === null) return;
    const invalidDecoded = decodeRgbaPng(invalidArgRes.bytes);
    expect(readPixelRgb(invalidDecoded, 20, 100)).toEqual([255, 255, 255]);
    expect(readPixelRgb(invalidDecoded, 70, 100)).toEqual([255, 128, 128]);
  });

  test("matches hex-escaped class, id, and punctuated selectors through rule bucketing without distorting specificity", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="100" viewBox="0 0 300 100">`,
      `<style>`,
      `.\\61 bc { fill: #2563eb; }`,
      `#\\61 bc { fill: #16a34a; }`,
      `.foo\\3a bar { fill: #eab308; }`,
      `.abc { fill: #7c3aed; }`,
      `</style>`,
      `<rect class="abc" x="0" y="0" width="100" height="100" fill="red" />`,
      `<rect id="abc" x="100" y="0" width="100" height="100" fill="red" />`,
      `<rect class="foo:bar" x="200" y="0" width="100" height="100" fill="red" />`,
      `</svg>`,
    ].join("");

    const result = await rasterizeInlineSvgToPng(svg);
    expect(result).not.toBeNull();
    if (result === null) return;
    const decoded = decodeRgbaPng(result.bytes);
    expect(readPixelRgb(decoded, 100, 100)).toEqual([124, 58, 237]);
    expect(readPixelRgb(decoded, 300, 100)).toEqual([22, 163, 74]);
    expect(readPixelRgb(decoded, 500, 100)).toEqual([234, 179, 8]);

    const hexOnlySvg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 100 100">`,
      `<style>.\\61 bc { fill: #2563eb; }</style>`,
      `<rect class="abc" x="0" y="0" width="100" height="100" fill="red" />`,
      `</svg>`,
    ].join("");
    const hexOnlyRes = await rasterizeInlineSvgToPng(hexOnlySvg);
    expect(hexOnlyRes).not.toBeNull();
    if (hexOnlyRes === null) return;
    expect(readPixelRgb(decodeRgbaPng(hexOnlyRes.bytes), 100, 100)).toEqual([
      37, 99, 235,
    ]);
  });

  test("preserves inherited fill on SVG use instances without stamping unmatched-class fallback fills inside defs, symbol, or use targets", async () => {
    const defsUseSvg = [
      `<svg xmlns="http://www.w3.org/2000/svg" role="img" width="120" height="60" viewBox="0 0 120 60">`,
      `<title>Reference panel</title>`,
      `<defs><rect id="chip" class="symbol" x="2" y="2" width="37" height="24"/></defs>`,
      `<use href="#chip" fill="#d61717"/>`,
      `<text x="70" y="25">Key</text>`,
      `</svg>`,
    ].join("");
    const defsRes = await rasterizeInlineSvgToPng(defsUseSvg);
    expect(defsRes).not.toBeNull();
    if (defsRes === null) return;
    expect(readPixelRgb(decodeRgbaPng(defsRes.bytes), 20, 20)).toEqual([
      214, 23, 23,
    ]);

    const symbolAndProtoSvg = [
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="160" height="60" viewBox="0 0 160 60">`,
      `<style>.styled { fill: #2563eb; }</style>`,
      `<symbol id="sym"><rect class="symbol" x="2" y="2" width="36" height="24"/></symbol>`,
      `<defs><rect id="blueChip" class="styled" x="2" y="2" width="36" height="24"/></defs>`,
      `<g id="proto"><rect class="symbol" x="2" y="32" width="36" height="24"/></g>`,
      `<use xlink:href="#sym" x="0" y="0" fill="#d61717"/>`,
      `<use href="#blueChip" x="50" y="0" fill="#d61717"/>`,
      `<use href="#proto" x="50" y="0" fill="#16a34a"/>`,
      `<text x="110" y="25">Key</text>`,
      `</svg>`,
    ].join("");
    const symbolRes = await rasterizeInlineSvgToPng(symbolAndProtoSvg);
    expect(symbolRes).not.toBeNull();
    if (symbolRes === null) return;
    const symDecoded = decodeRgbaPng(symbolRes.bytes);
    expect(readPixelRgb(symDecoded, 20, 20)).toEqual([214, 23, 23]);
    expect(readPixelRgb(symDecoded, 120, 20)).toEqual([37, 99, 235]);
    expect(readPixelRgb(symDecoded, 120, 80)).toEqual([22, 163, 74]);
  });

  test("preserves color:inherit on SVG use targets without baking defs or outer ancestor colors", async () => {
    const defsInheritSvg = [
      `<svg xmlns="http://www.w3.org/2000/svg" role="img" width="120" height="60" viewBox="0 0 120 60">`,
      `<title>Reference panel</title>`,
      `<defs color="#2563eb"><rect id="chip" x="2" y="2" width="37" height="24" style="color:inherit;fill:currentColor"/></defs>`,
      `<use href="#chip" color="#d61717"/>`,
      `<text x="70" y="25">Key</text>`,
      `</svg>`,
    ].join("");
    const defsRes = await rasterizeInlineSvgToPng(defsInheritSvg);
    expect(defsRes).not.toBeNull();
    if (defsRes === null) return;
    expect(readPixelRgb(decodeRgbaPng(defsRes.bytes), 20, 20)).toEqual([
      214, 23, 23,
    ]);

    const dualAndNestedSvg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60" viewBox="0 0 120 60">`,
      `<defs color="#2563eb"><g id="grp" color="#16a34a"><rect x="2" y="32" width="36" height="24" style="color:inherit;fill:currentColor"/></g></defs>`,
      `<g color="#2563eb"><rect id="dual" x="2" y="2" width="36" height="24" style="color:inherit;fill:currentColor"/></g>`,
      `<use href="#dual" x="50" color="#d61717"/>`,
      `<use href="#grp" color="#d61717"/>`,
      `</svg>`,
    ].join("");
    const dualRes = await rasterizeInlineSvgToPng(dualAndNestedSvg);
    expect(dualRes).not.toBeNull();
    if (dualRes === null) return;
    const dualDecoded = decodeRgbaPng(dualRes.bytes);
    expect(readPixelRgb(dualDecoded, 20, 20)).toEqual([37, 99, 235]);
    expect(readPixelRgb(dualDecoded, 120, 20)).toEqual([214, 23, 23]);
    expect(readPixelRgb(dualDecoded, 20, 80)).toEqual([22, 163, 74]);
  });

  test("preserves unitless SVG user-unit font-size while keeping font shorthand and @supports strict", async () => {
    const unitlessInlineSvg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60">`,
      `<title>Reference panel</title>`,
      `<text x="4" y="40" style="font-size:24">Reference</text>`,
      `</svg>`,
    ].join("");
    const pxInlineSvg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60">`,
      `<title>Reference panel</title>`,
      `<text x="4" y="40" style="font-size:24px">Reference</text>`,
      `</svg>`,
    ].join("");
    const unitlessRuleSvg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60">`,
      `<style>text { font-size: 24; }</style>`,
      `<title>Reference panel</title>`,
      `<text x="4" y="40">Reference</text>`,
      `</svg>`,
    ].join("");
    const [unitlessRes, pxRes, ruleRes] = await Promise.all([
      rasterizeInlineSvgToPng(unitlessInlineSvg),
      rasterizeInlineSvgToPng(pxInlineSvg),
      rasterizeInlineSvgToPng(unitlessRuleSvg),
    ]);
    expect(unitlessRes).not.toBeNull();
    expect(pxRes).not.toBeNull();
    expect(ruleRes).not.toBeNull();
    if (unitlessRes === null || pxRes === null || ruleRes === null) return;
    expect(Buffer.compare(unitlessRes.bytes, pxRes.bytes)).toBe(0);
    expect(Buffer.compare(ruleRes.bytes, pxRes.bytes)).toBe(0);

    const strictControlSvg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60" viewBox="0 0 120 60">`,
      `<style>.box { fill: #123456; } @supports (font-size: 24) { .box { fill: #aabbcc; } }</style>`,
      `<rect class="box" width="120" height="60"/>`,
      `</svg>`,
    ].join("");
    const strictRes = await rasterizeInlineSvgToPng(strictControlSvg);
    expect(strictRes).not.toBeNull();
    if (strictRes === null) return;
    expect(readPixelRgb(decodeRgbaPng(strictRes.bytes), 60, 60)).toEqual([
      18, 52, 86,
    ]);
  });

  test("preserves SVG selectors with colons inside quoted attribute values and escapes while still skipping real pseudo-elements [criterion:BUG-177-1]", async () => {
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="80" viewBox="0 0 160 80">`,
      `<style>`,
      `[id="workflow::background"] { fill: #f7f7f7; }`,
      `[data-state="item:hover"] { fill: #2563eb; }`,
      `.hover\\:chip { fill: #16a34a; }`,
      `#workflow\\:\\:background::before { fill: #dc2626; }`,
      `[id="workflow::background"]:hover { fill: #dc2626; }`,
      `[id="workflow::background"]:hov\\65r { fill: #dc2626; }`,
      `@supports selector([id="workflow::background"]) { [data-supports="ok"] { fill: #ea580c; } }`,
      `</style>`,
      `<rect id="workflow::background" width="160" height="80"/>`,
      `<rect data-state="item:hover" x="20" y="10" width="30" height="30"/>`,
      `<rect class="hover:chip" x="65" y="10" width="30" height="30"/>`,
      `<rect data-supports="ok" x="110" y="10" width="30" height="30"/>`,
      `<text x="10" y="70">Queue</text>`,
      `</svg>`,
    ].join("");
    const res = await rasterizeInlineSvgToPng(svg);
    expect(res).not.toBeNull();
    if (res === null) return;
    const decoded = decodeRgbaPng(res.bytes);
    expect(readPixelRgb(decoded, 10, 10)).toEqual([247, 247, 247]);
    expect(readPixelRgb(decoded, 70, 50)).toEqual([37, 99, 235]);
    expect(readPixelRgb(decoded, 160, 50)).toEqual([22, 163, 74]);
    expect(readPixelRgb(decoded, 250, 50)).toEqual([234, 88, 12]);
  });
});
