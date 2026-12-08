import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { verifyRehostImageBytes } from "@almetia/connectors";
import { MAX_MEDIA_BYTES } from "@almetia/schemas";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import { parseHTML } from "linkedom";

const MAX_RAW_SVG_BYTES = 512 * 1024;
const MIN_DIAGRAM_LONG_SIDE = 80;
const MIN_DIAGRAM_SHORT_SIDE = 32;
const MAX_RASTER_SIDE = 3200;
const MAX_RASTER_PIXELS = 12_000_000;
const DEFAULT_ZOOM = 2;

const DISALLOWED_SVG_TAGS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "audio",
  "video",
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
]);

const VECTOR_CONTENT_SELECTOR =
  "path, rect, circle, ellipse, line, polyline, polygon, text";

const SAFE_FRAGMENT_REF_RE = /^#[A-Za-z_][A-Za-z0-9_.:-]*$/;
const CSS_IMPORT_RE = /@import\s+(?:url\([^)]*\)|"[^"]*"|'[^']*')[^;\n]*;?/gi;
const CSS_URL_RE = /url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi;

export interface RasterizedSvgResult {
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly mimeType: "image/png";
}

let wasmInitPromise: Promise<void> | null = null;
let cachedFontBuffers: readonly Uint8Array[] | null = null;

function resolvePackageDir(pkgName: string): string | null {
  try {
    const req = createRequire(import.meta.url);
    return dirname(req.resolve(`${pkgName}/package.json`));
  } catch {
    return null;
  }
}

function readTtfFiles(
  dir: string,
  match: (filename: string) => boolean,
): Uint8Array[] {
  if (!existsSync(dir)) return [];
  const buffers: Uint8Array[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry.endsWith(".ttf") && !entry.includes("[wght]") && match(entry)) {
      buffers.push(new Uint8Array(readFileSync(join(dir, entry))));
    }
  }
  return buffers;
}

function loadBundledFontBuffers(): readonly Uint8Array[] {
  if (cachedFontBuffers !== null) {
    return cachedFontBuffers;
  }
  const buffers: Uint8Array[] = [];
  const geistDir = resolvePackageDir("geist");
  if (geistDir !== null) {
    buffers.push(
      ...readTtfFiles(join(geistDir, "dist/fonts/geist-sans"), (file) =>
        /Regular|Medium|SemiBold|Bold|Italic|Black/.test(file),
      ),
    );
    buffers.push(
      ...readTtfFiles(join(geistDir, "dist/fonts/geist-mono"), (file) =>
        /Regular|SemiBold|Bold/.test(file),
      ),
    );
  }
  const katexDir = resolvePackageDir("katex");
  if (katexDir !== null) {
    buffers.push(
      ...readTtfFiles(join(katexDir, "dist/fonts"), (file) =>
        /Main|Math|SansSerif|AMS/.test(file),
      ),
    );
  }
  cachedFontBuffers = buffers;
  return cachedFontBuffers;
}

async function ensureResvgInitialized(): Promise<void> {
  if (wasmInitPromise === null) {
    wasmInitPromise = (async () => {
      const req = createRequire(import.meta.url);
      const wasmPath = req.resolve("@resvg/resvg-wasm/index_bg.wasm");
      const wasmBytes = readFileSync(wasmPath);
      await initWasm(wasmBytes);
    })();
  }
  await wasmInitPromise;
}

function parseSvgLength(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.endsWith("%")) return null;
  const match = /^([0-9]+(?:\.[0-9]+)?)(px|pt|pc|in|cm|mm|q|em|rem)?$/i.exec(
    trimmed,
  );
  if (match === null) return null;
  const value = Number.parseFloat(match[1] ?? "");
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = (match[2] ?? "px").toLowerCase();
  if (unit === "pt") return value * (4 / 3);
  if (unit === "pc") return value * 16;
  if (unit === "in") return value * 96;
  if (unit === "cm") return value * (96 / 2.54);
  if (unit === "mm") return value * (96 / 25.4);
  if (unit === "q") return value * (96 / 101.6);
  if (unit === "em" || unit === "rem") return value * 16;
  return value;
}

function parseSvgViewBox(
  raw: string | null,
): { readonly width: number; readonly height: number } | null {
  if (raw === null) return null;
  const parts = raw
    .trim()
    .split(/[\s,]+/)
    .map((part) => Number.parseFloat(part));
  if (parts.length !== 4) return null;
  const width = parts[2];
  const height = parts[3];
  if (
    width === undefined ||
    height === undefined ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return { width, height };
}

function resolveSvgIntrinsicSize(svgEl: {
  getAttribute(name: string): string | null;
}): { readonly width: number; readonly height: number } | null {
  const attrW = parseSvgLength(svgEl.getAttribute("width"));
  const attrH = parseSvgLength(svgEl.getAttribute("height"));
  const vb = parseSvgViewBox(svgEl.getAttribute("viewBox"));

  if (attrW !== null && attrH !== null) {
    return { width: attrW, height: attrH };
  }
  if (attrW !== null && vb !== null) {
    return { width: attrW, height: (attrW * vb.height) / vb.width };
  }
  if (attrH !== null && vb !== null) {
    return { width: (attrH * vb.width) / vb.height, height: attrH };
  }
  if (vb !== null) {
    return vb;
  }
  return null;
}

function sanitizeSvgCssText(css: string): string {
  return css
    .replace(CSS_IMPORT_RE, "")
    .replace(CSS_URL_RE, (_full, _quote: string, target: string) => {
      const trimmed = target.trim();
      return SAFE_FRAGMENT_REF_RE.test(trimmed) ? `url(${trimmed})` : "none";
    });
}

function sanitizeInlineSvgMarkup(rawSvg: string): {
  readonly svgMarkup: string;
  readonly width: number;
  readonly height: number;
} | null {
  if (
    rawSvg.length === 0 ||
    Buffer.byteLength(rawSvg, "utf8") > MAX_RAW_SVG_BYTES
  ) {
    return null;
  }
  const { document } = parseHTML(
    `<!doctype html><html><body>${rawSvg}</body></html>`,
  );
  const svg = document.querySelector("svg");
  if (svg === null) {
    return null;
  }

  for (const el of svg.querySelectorAll("*")) {
    const tag = el.tagName.toLowerCase();
    if (DISALLOWED_SVG_TAGS.has(tag)) {
      el.remove();
      continue;
    }
    if (tag === "style") {
      el.textContent = sanitizeSvgCssText(el.textContent ?? "");
    }
    const attrNames = el.getAttributeNames();
    for (const name of attrNames) {
      const lower = name.toLowerCase();
      if (lower.startsWith("on")) {
        el.removeAttribute(name);
        continue;
      }
      if (lower === "href" || lower === "xlink:href" || lower === "src") {
        const val = (el.getAttribute(name) ?? "").trim();
        if (!SAFE_FRAGMENT_REF_RE.test(val)) {
          el.removeAttribute(name);
        }
        continue;
      }
      if (lower === "style") {
        const val = el.getAttribute(name) ?? "";
        el.setAttribute(name, sanitizeSvgCssText(val));
        continue;
      }
      const attrVal = el.getAttribute(name);
      if (attrVal !== null && /url\(/i.test(attrVal)) {
        el.setAttribute(name, sanitizeSvgCssText(attrVal));
      }
    }
  }

  for (const name of svg.getAttributeNames()) {
    const lower = name.toLowerCase();
    if (lower.startsWith("on")) {
      svg.removeAttribute(name);
    } else if (lower === "style") {
      svg.setAttribute(name, sanitizeSvgCssText(svg.getAttribute(name) ?? ""));
    }
  }

  if (svg.querySelector(VECTOR_CONTENT_SELECTOR) === null) {
    return null;
  }

  const size = resolveSvgIntrinsicSize(svg);
  if (size === null) {
    return null;
  }
  const longSide = Math.max(size.width, size.height);
  const shortSide = Math.min(size.width, size.height);
  if (longSide < MIN_DIAGRAM_LONG_SIDE || shortSide < MIN_DIAGRAM_SHORT_SIDE) {
    return null;
  }

  if (!svg.hasAttribute("xmlns")) {
    svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  }
  if (!svg.hasAttribute("color")) {
    svg.setAttribute("color", "#111827");
  }
  const normalizedWidth = Math.max(1, Math.round(size.width));
  const normalizedHeight = Math.max(1, Math.round(size.height));
  svg.setAttribute("width", String(normalizedWidth));
  svg.setAttribute("height", String(normalizedHeight));

  return {
    svgMarkup: svg.outerHTML,
    width: normalizedWidth,
    height: normalizedHeight,
  };
}

/** Formats an SVG `<title>` into concise accessible alt text, cleaning raw `.svg` filenames. */
export function humanizeSvgAltText(
  rawTitle: string | null | undefined,
): string {
  const cleaned = (rawTitle ?? "").replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) {
    return "Diagram";
  }
  if (/\.svg$/i.test(cleaned)) {
    const stem = cleaned
      .replace(/\.svg$/i, "")
      .replace(/[_-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (stem.length === 0) {
      return "Diagram";
    }
    const titled = `${stem.charAt(0).toUpperCase()}${stem.slice(1)}`;
    return /diagram$/i.test(titled) ? titled : `${titled} diagram`;
  }
  return cleaned.length > 160 ? `${cleaned.slice(0, 157)}...` : cleaned;
}

/** Sanitizes and rasterizes an eligible inline SVG diagram into a verified high-DPI PNG via pure-WASM resvg. */
export async function rasterizeInlineSvgToPng(
  rawSvg: string,
): Promise<RasterizedSvgResult | null> {
  const sanitized = sanitizeInlineSvgMarkup(rawSvg);
  if (sanitized === null) {
    return null;
  }

  const maxSideZoom =
    MAX_RASTER_SIDE / Math.max(sanitized.width, sanitized.height);
  const maxAreaZoom = Math.sqrt(
    MAX_RASTER_PIXELS / Math.max(1, sanitized.width * sanitized.height),
  );
  const zoom = Math.min(DEFAULT_ZOOM, maxSideZoom, maxAreaZoom);
  if (!Number.isFinite(zoom) || zoom <= 0) {
    return null;
  }

  const targetWidth = Math.max(1, Math.round(sanitized.width * zoom));
  const targetHeight = Math.max(1, Math.round(sanitized.height * zoom));
  if (
    targetWidth > MAX_RASTER_SIDE ||
    targetHeight > MAX_RASTER_SIDE ||
    targetWidth * targetHeight > MAX_RASTER_PIXELS
  ) {
    return null;
  }

  try {
    await ensureResvgInitialized();
    const fontBuffers = loadBundledFontBuffers();
    const resvg = new Resvg(sanitized.svgMarkup, {
      background: "#ffffff",
      fitTo: { mode: "width", value: targetWidth },
      font: {
        fontBuffers: [...fontBuffers],
        loadSystemFonts: false,
        defaultFontFamily: "Geist",
        sansSerifFamily: "Geist",
        monospaceFamily: "Geist Mono",
        serifFamily: "KaTeX_Main",
      },
    });
    let rendered: ReturnType<typeof resvg.render> | null = null;
    try {
      rendered = resvg.render();
      const png = new Uint8Array(rendered.asPng());
      if (png.byteLength === 0 || png.byteLength > MAX_MEDIA_BYTES) {
        return null;
      }
      const verified = verifyRehostImageBytes(png);
      if (!verified.ok || verified.mimeType !== "image/png") {
        return null;
      }
      return {
        bytes: png,
        width: verified.width,
        height: verified.height,
        mimeType: "image/png",
      };
    } finally {
      rendered?.free();
      resvg.free();
    }
  } catch {
    return null;
  }
}
