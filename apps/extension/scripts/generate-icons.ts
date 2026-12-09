import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { initWasm, Resvg } from "@resvg/resvg-wasm";

const ALMETIA_MARK_PATHS = [
  "M450 298H550L612 431L336 701H262L450 298Z",
  "M613.5 434.5L738 701H472.5Q540 549 613.5 434.5Z",
] as const;

export const ADAPTIVE_ICON_SIZES = [16, 32, 48, 128] as const;
export const THEME_ICON_SIZES = [16, 32, 48] as const;

export interface GeneratedIconAsset {
  readonly filename: string;
  readonly size: number;
  readonly variant: "adaptive" | "dark" | "light";
  readonly png: Uint8Array;
  readonly sha256: string;
}

export interface IconManifestSummary {
  readonly assets: readonly GeneratedIconAsset[];
  readonly outputDir: string;
}

let wasmInitPromise: Promise<void> | null = null;

async function ensureResvgInitialized(): Promise<void> {
  if (wasmInitPromise === null) {
    wasmInitPromise = (async () => {
      const req = createRequire(import.meta.url);
      const wasmPath = req.resolve("@resvg/resvg-wasm/index_bg.wasm");
      const wasmBytes = await readFile(wasmPath);
      await initWasm(wasmBytes);
    })();
  }
  await wasmInitPromise;
}

function rimStrokeWidthForSize(size: number): number {
  if (size <= 16) return 8;
  if (size <= 32) return 6;
  if (size <= 48) return 5;
  return 4;
}

function buildAdaptiveTileSvg(size: number): string {
  const rimWidth = rimStrokeWidthForSize(size);
  const inset = rimWidth / 2;
  const rectSize = 128 - rimWidth;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 128 128">`,
    `<rect x="${inset}" y="${inset}" width="${rectSize}" height="${rectSize}" rx="28" fill="#0b0c0e" stroke="#e4e4e7" stroke-width="${rimWidth}" />`,
    `<svg x="18" y="18" width="92" height="92" viewBox="244 244 512 512">`,
    `<g fill="#ffffff">`,
    ...ALMETIA_MARK_PATHS.map((d) => `<path d="${d}" />`),
    `</g>`,
    `</svg>`,
    `</svg>`,
  ].join("");
}

function buildMonochromeMarkSvg(size: number, fillHex: string): string {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="244 244 512 512">`,
    `<g fill="${fillHex}">`,
    ...ALMETIA_MARK_PATHS.map((d) => `<path d="${d}" />`),
    `</g>`,
    `</svg>`,
  ].join("");
}

function rasterizeSvgToPng(svg: string, size: number): Uint8Array {
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: size },
    font: { loadSystemFonts: false },
  });
  const rendered = resvg.render();
  try {
    return new Uint8Array(rendered.asPng());
  } finally {
    rendered.free();
  }
}

/** Deterministically generates adaptive Chromium/Edge and Firefox light/dark toolbar PNG icons. */
export async function generateExtensionIcons(options?: {
  readonly outputDir?: string;
  readonly write?: boolean;
}): Promise<IconManifestSummary> {
  const extensionRoot = path.resolve(import.meta.dir, "..");
  const outputDir =
    options?.outputDir ?? path.join(extensionRoot, "public", "icons");
  const shouldWrite = options?.write ?? true;

  await ensureResvgInitialized();

  const specs: readonly {
    readonly filename: string;
    readonly size: number;
    readonly variant: "adaptive" | "dark" | "light";
    readonly svg: string;
  }[] = [
    ...ADAPTIVE_ICON_SIZES.map((size) => ({
      filename: `icon-${size}.png`,
      size,
      variant: "adaptive" as const,
      svg: buildAdaptiveTileSvg(size),
    })),
    ...THEME_ICON_SIZES.map((size) => ({
      filename: `icon-dark-${size}.png`,
      size,
      variant: "dark" as const,
      svg: buildMonochromeMarkSvg(size, "#0b0c0e"),
    })),
    ...THEME_ICON_SIZES.map((size) => ({
      filename: `icon-light-${size}.png`,
      size,
      variant: "light" as const,
      svg: buildMonochromeMarkSvg(size, "#ffffff"),
    })),
  ];

  if (shouldWrite) {
    await mkdir(outputDir, { recursive: true });
  }

  const assets: GeneratedIconAsset[] = [];
  for (const spec of specs) {
    const png = rasterizeSvgToPng(spec.svg, spec.size);
    const sha256 = createHash("sha256").update(png).digest("hex");
    if (shouldWrite) {
      await writeFile(path.join(outputDir, spec.filename), png);
    }
    assets.push({
      filename: spec.filename,
      size: spec.size,
      variant: spec.variant,
      png,
      sha256,
    });
  }

  return { assets, outputDir };
}

if (import.meta.main) {
  const summary = await generateExtensionIcons({ write: true });
  console.log(
    `Generated ${summary.assets.length} extension icons into ${summary.outputDir}`,
  );
}
