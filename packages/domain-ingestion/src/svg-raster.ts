import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
  "feimage",
]);

const VECTOR_CONTENT_SELECTOR =
  "path, rect, circle, ellipse, line, polyline, polygon, text";

const SAFE_FRAGMENT_REF_RE = /^#[A-Za-z_][A-Za-z0-9_.:-]*$/;
const CSS_HAZARD_RE = /(?:url|-webkit-image-set|image-set)\s*\(|@import/i;

export interface RasterizedSvgResult {
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly mimeType: "image/png";
}

const GEIST_SANS_FONT_RE = /Regular|Medium|SemiBold|Bold|Italic|Black/;
const GEIST_MONO_FONT_RE = /Regular|SemiBold|Bold/;
const KATEX_FONT_RE = /Main|Math|SansSerif|AMS/;

let wasmInitPromise: Promise<void> | null = null;
const fontBufferCache = new Map<string, Uint8Array>();

function listTtfPaths(
  dir: string,
  match: (filename: string) => boolean,
): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry.endsWith(".ttf") && !entry.includes("[wght]") && match(entry)) {
      files.push(join(dir, entry));
    }
  }
  return files.toSorted();
}

function findBundledFontDir(): string | null {
  const envDir = process.env.ALMETIA_SVG_FONTS_DIR?.trim();
  if (envDir !== undefined && envDir.length > 0) {
    if (listTtfPaths(envDir, () => true).length > 0) {
      return envDir;
    }
  }
  const cwdDir = join(process.cwd(), "svg-fonts");
  if (listTtfPaths(cwdDir, () => true).length > 0) {
    return cwdDir;
  }
  try {
    let cursor = dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 6; depth += 1) {
      const candidate = join(cursor, "svg-fonts");
      if (listTtfPaths(candidate, () => true).length > 0) {
        return candidate;
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  } catch {
    return null;
  }
  return null;
}

function resolveModuleDistDir(specifier: string): string | null {
  try {
    const req = createRequire(import.meta.url);
    return dirname(req.resolve(specifier));
  } catch {
    return null;
  }
}

/** Resolves bundled Geist and KaTeX TTF font paths across Trigger.dev bundles, Node 22, and Bun. */
export function resolveBundledSvgFontFiles(): readonly string[] {
  const prebundledDir = findBundledFontDir();
  if (prebundledDir !== null) {
    return listTtfPaths(prebundledDir, () => true);
  }
  const files: string[] = [];
  const geistDist = resolveModuleDistDir("geist/font/sans");
  if (geistDist !== null) {
    files.push(
      ...listTtfPaths(join(geistDist, "fonts/geist-sans"), (file) =>
        GEIST_SANS_FONT_RE.test(file),
      ),
    );
    files.push(
      ...listTtfPaths(join(geistDist, "fonts/geist-mono"), (file) =>
        GEIST_MONO_FONT_RE.test(file),
      ),
    );
  }
  const katexDist = resolveModuleDistDir("katex");
  if (katexDist !== null) {
    files.push(
      ...listTtfPaths(join(katexDist, "fonts"), (file) =>
        KATEX_FONT_RE.test(file),
      ),
    );
  }
  return files;
}

function loadBundledFontBuffers(): readonly Uint8Array[] {
  const paths = resolveBundledSvgFontFiles();
  const buffers: Uint8Array[] = [];
  for (const filePath of paths) {
    const cached = fontBufferCache.get(filePath);
    if (cached !== undefined) {
      buffers.push(cached);
      continue;
    }
    const bytes = new Uint8Array(readFileSync(filePath));
    fontBufferCache.set(filePath, bytes);
    buffers.push(bytes);
  }
  return buffers;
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

function decodeCssEscapesAndComments(raw: string): string {
  let current = raw;
  for (let pass = 0; pass < 8; pass += 1) {
    const next = current
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(
        /\\(?:([0-9a-fA-F]{1,6})[ \t\r\n\f]?|([^\r\n\f0-9a-fA-F]))/g,
        (_match, hex: string | undefined, literal: string | undefined) => {
          if (literal !== undefined) return literal;
          const code = Number.parseInt(hex ?? "0", 16);
          if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) {
            return "\uFFFD";
          }
          return String.fromCodePoint(code);
        },
      );
    if (next === current) {
      break;
    }
    current = next;
  }
  return current.replace(/\\|\/\*|\*\//g, "");
}

function skipBalancedCssArgs(input: string, openParenIdx: number): number {
  let depth = 1;
  let i = openParenIdx + 1;
  let quote: string | null = null;
  while (i < input.length && depth > 0) {
    const ch = input[i];
    if (quote !== null) {
      if (ch === "\\" && i + 1 < input.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
    }
    i += 1;
  }
  return i;
}

function stripCssAtImports(css: string): string {
  let out = "";
  let i = 0;
  while (i < css.length) {
    if (
      css[i] === "@" &&
      css.slice(i, i + 7).toLowerCase() === "@import" &&
      (i === 0 || !/[A-Za-z0-9_-]/.test(css[i - 1] ?? "")) &&
      !/[A-Za-z0-9_-]/.test(css[i + 7] ?? "")
    ) {
      let j = i + 7;
      let quote: string | null = null;
      let parenDepth = 0;
      while (j < css.length) {
        const ch = css[j];
        if (quote !== null) {
          if (ch === "\\" && j + 1 < css.length) {
            j += 2;
            continue;
          }
          if (ch === quote) quote = null;
          j += 1;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "(") {
          parenDepth += 1;
        } else if (ch === ")" && parenDepth > 0) {
          parenDepth -= 1;
        } else if (parenDepth === 0 && (ch === ";" || ch === "\n")) {
          if (ch === ";") j += 1;
          break;
        }
        j += 1;
      }
      i = j;
      continue;
    }
    out += css[i];
    i += 1;
  }
  return out;
}

function sanitizeSvgCssText(css: string): string {
  const normalized = stripCssAtImports(decodeCssEscapesAndComments(css));
  let out = "";
  let i = 0;
  while (i < normalized.length) {
    const rest = normalized.slice(i);
    const prevCh = i > 0 ? (normalized[i - 1] ?? "") : "";
    const boundaryOk = prevCh.length === 0 || !/[A-Za-z0-9_-]/.test(prevCh);
    const imgSetMatch = boundaryOk
      ? /^(?:-webkit-)?image-set\s*\(/i.exec(rest)
      : null;
    if (imgSetMatch !== null) {
      const openIdx = i + imgSetMatch[0].length - 1;
      out += "none";
      i = skipBalancedCssArgs(normalized, openIdx);
      continue;
    }
    const urlMatch = boundaryOk ? /^url\s*\(/i.exec(rest) : null;
    if (urlMatch !== null) {
      const openIdx = i + urlMatch[0].length - 1;
      const closeAfter = skipBalancedCssArgs(normalized, openIdx);
      const hasClosingParen = normalized[closeAfter - 1] === ")";
      let inner = normalized
        .slice(openIdx + 1, hasClosingParen ? closeAfter - 1 : closeAfter)
        .trim();
      if (
        inner.length >= 2 &&
        ((inner.startsWith('"') && inner.endsWith('"')) ||
          (inner.startsWith("'") && inner.endsWith("'")))
      ) {
        inner = inner.slice(1, -1).trim();
      }
      out +=
        hasClosingParen && SAFE_FRAGMENT_REF_RE.test(inner)
          ? `url(${inner})`
          : "none";
      i = closeAfter;
      continue;
    }
    out += normalized[i];
    i += 1;
  }
  return out;
}

function sanitizeSvgElementAttributes(el: {
  getAttributeNames: () => readonly string[];
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
  removeAttribute: (name: string) => void;
}): void {
  for (const name of el.getAttributeNames()) {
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
    const attrVal = el.getAttribute(name);
    if (
      attrVal !== null &&
      (lower === "style" ||
        CSS_HAZARD_RE.test(decodeCssEscapesAndComments(attrVal)))
    ) {
      el.setAttribute(name, sanitizeSvgCssText(attrVal));
    }
  }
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
    sanitizeSvgElementAttributes(el);
  }

  sanitizeSvgElementAttributes(svg);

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

  const targetWidth = Math.floor(sanitized.width * zoom);
  const targetHeight = Math.floor(sanitized.height * zoom);
  if (
    targetWidth < 1 ||
    targetHeight < 1 ||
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
      fitTo:
        sanitized.height > sanitized.width
          ? { mode: "height", value: targetHeight }
          : { mode: "width", value: targetWidth },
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
      if (
        !verified.ok ||
        verified.mimeType !== "image/png" ||
        verified.width > MAX_RASTER_SIDE ||
        verified.height > MAX_RASTER_SIDE ||
        verified.width * verified.height > MAX_RASTER_PIXELS
      ) {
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
