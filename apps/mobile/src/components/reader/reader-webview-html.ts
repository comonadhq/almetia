import {
  type ReaderBlock,
  type ReaderMediaSlot,
  type ReadingProgressUnit,
  segmentReaderBlock,
} from "@almetia/schemas";
import { z } from "zod";
import { computeAspectPlaceholderHeight } from "@/lib/mobile-media";
import type {
  NativeBackgroundTapPayload,
  NativeHighlightTapPayload,
  NativeInitialProgressSettledPayload,
  NativeReaderHighlightSpanProp,
  NativeReaderMatchSpanProp,
  NativeReaderMediaSlotProp,
  NativeScrollJumpRequest,
  NativeScrollJumpSettledPayload,
  NativeSelectionPayload,
  NativeViewportProgressPayload,
} from "../../../modules/almetia-reader-text/src";
import {
  type GeistMobilePalette,
  READER_MARGIN_POINTS,
  type ReaderPreferences,
} from "./geist-theme";

export const MAX_WEBVIEW_MEDIA_DATA_URI_BYTES = 2 * 1024 * 1024;
export const MAX_WEBVIEW_TOTAL_MEDIA_DATA_URI_BYTES = 8 * 1024 * 1024;
export const DEFAULT_READER_MAX_CONTENT_WIDTH = 680;
export const DEFAULT_WEBVIEW_MEDIA_LOAD_CONCURRENCY = 1;
const MIN_SAFE_WEBVIEW_DATA_URI_CHARS = 38;

export interface ReadWebViewMediaOptions {
  readonly maxBytes?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface LoadBoundedWebViewMediaOptions {
  readonly maxTotalBytes?: number | undefined;
  readonly concurrency?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

const SAFE_NONCE_RE = /^[A-Za-z0-9_-]{8,128}$/;
const SAFE_DATA_IMAGE_URI_RE =
  /^data:image\/(?:png|jpeg|gif|webp|avif);base64,[A-Za-z0-9+/=]+$/;

export interface ReaderScrollProgressMeta {
  readonly direction?: "forward" | "backward" | undefined;
  readonly scrollable?: boolean | undefined;
  readonly tentative?: boolean | undefined;
  readonly supersedesTentative?: boolean | undefined;
}

export interface ReaderSurfaceProps {
  readonly documentKey?: string | undefined;
  readonly plainText: string;
  readonly blocks: readonly ReaderBlock[];
  readonly media?: readonly NativeReaderMediaSlotProp[] | undefined;
  readonly mediaSlots?: readonly ReaderMediaSlot[] | undefined;
  readonly highlights: readonly NativeReaderHighlightSpanProp[];
  readonly matches: readonly NativeReaderMatchSpanProp[];
  readonly scrollRequest: NativeScrollJumpRequest | null;
  readonly initialProgress: number;
  readonly initialProgressUnit?: ReadingProgressUnit | undefined;
  readonly legacySavedProgress?: number | undefined;
  readonly preferences: ReaderPreferences;
  readonly palette: GeistMobilePalette;
  readonly maxContentWidth?: number | undefined;
  readonly onSelectionChange: (selection: NativeSelectionPayload) => void;
  readonly onHighlightAction: (selection: NativeSelectionPayload) => void;
  readonly onScrollProgress: (
    progress: number,
    meta?: ReaderScrollProgressMeta,
  ) => void;
  readonly onRetryMedia?: ((mediaId: string) => void) | undefined;
  readonly onHighlightTap?:
    ((payload: NativeHighlightTapPayload) => void) | undefined;
  readonly onBackgroundTap?:
    ((payload: NativeBackgroundTapPayload) => void) | undefined;
  readonly onScrollJumpSettled?:
    ((payload: NativeScrollJumpSettledPayload) => void) | undefined;
  readonly onInitialProgressSettled?:
    ((payload: NativeInitialProgressSettledPayload) => void) | undefined;
  readonly onViewportProgressChange?:
    ((payload: NativeViewportProgressPayload) => void) | undefined;
  readonly readMediaAsDataUri?:
    | ((
        localPath: string,
        options?: ReadWebViewMediaOptions,
      ) => Promise<string | null>)
    | undefined;
}

export type ReaderWebViewTapAction =
  | { readonly kind: "none" }
  | { readonly kind: "retry_media"; readonly mediaId: string }
  | {
      readonly kind: "highlight_tap";
      readonly highlightId: string;
      readonly startOffset: number;
      readonly endOffset: number;
    }
  | { readonly kind: "background_tap" };

export const ReaderWebViewMediaAnchorSchema = z.object({
  slotId: z.string().min(1),
  fraction: z.number().finite().min(0).max(1),
  offsetFromAnchor: z.number().finite().min(0).optional(),
});

export const ReaderWebViewBridgeMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("ready"),
    nonce: z.string().min(1),
    documentKey: z.string(),
    progress: z.number().finite().min(0).max(1).optional(),
    scrollable: z.boolean().optional(),
    mediaAnchor: ReaderWebViewMediaAnchorSchema.optional(),
  }),
  z.object({
    type: z.literal("selection"),
    nonce: z.string().min(1),
    documentKey: z.string(),
    startOffset: z.number().int().min(0),
    endOffset: z.number().int().min(0),
    exact: z.string(),
  }),
  z.object({
    type: z.literal("highlight_action"),
    nonce: z.string().min(1),
    documentKey: z.string(),
    startOffset: z.number().int().min(0),
    endOffset: z.number().int().min(1),
    exact: z.string().min(1),
  }),
  z.object({
    type: z.literal("scroll_progress"),
    nonce: z.string().min(1),
    documentKey: z.string(),
    progress: z.number().finite().min(0).max(1),
    direction: z.enum(["forward", "backward"]),
    scrollable: z.boolean(),
  }),
  z.object({
    type: z.literal("retry_media"),
    nonce: z.string().min(1),
    documentKey: z.string(),
    mediaId: z.string().min(1),
  }),
  z.object({
    type: z.literal("highlight_tap"),
    nonce: z.string().min(1),
    documentKey: z.string(),
    highlightId: z.string().min(1),
    startOffset: z.number().int().min(0),
    endOffset: z.number().int().min(1),
  }),
  z.object({
    type: z.literal("background_tap"),
    nonce: z.string().min(1),
    documentKey: z.string(),
    x: z.number().finite(),
    y: z.number().finite(),
  }),
  z.object({
    type: z.literal("reflow_done"),
    nonce: z.string().min(1),
    documentKey: z.string(),
    anchorOffset: z.number().int().min(0),
    progress: z.number().finite().min(0).max(1).optional(),
    scrollable: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("jump_settled"),
    nonce: z.string().min(1),
    documentKey: z.string(),
    requestId: z.number().int().min(1),
    progress: z.number().finite().min(0).max(1),
    scrollable: z.boolean(),
    mediaAnchor: ReaderWebViewMediaAnchorSchema.optional(),
  }),
  z.object({
    type: z.literal("initial_progress_settled"),
    nonce: z.string().min(1),
    documentKey: z.string(),
    progress: z.number().finite().min(0).max(1),
    scrollable: z.boolean(),
    mediaAnchor: ReaderWebViewMediaAnchorSchema.optional(),
  }),
]);

export type ReaderWebViewBridgeMessage = z.infer<
  typeof ReaderWebViewBridgeMessageSchema
>;

export function generateReaderWebViewNonce(): string {
  const bytes = new Uint8Array(16);
  const cryptoObj = globalThis.crypto;
  if (
    typeof cryptoObj === "object" &&
    cryptoObj !== null &&
    typeof cryptoObj.getRandomValues === "function"
  ) {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

export function shouldAllowReaderWebViewNavigation(rawUrl: string): boolean {
  const normalized = rawUrl.trim().toLowerCase();
  return normalized === "about:blank" || normalized === "about:srcdoc";
}

const PNG_CRC32_TABLE: readonly number[] = (() => {
  const table: number[] = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table.push(c >>> 0);
  }
  return table;
})();

function readUint32BE(bytes: Uint8Array, offset: number): number {
  const b0 = bytes[offset] ?? 0;
  const b1 = bytes[offset + 1] ?? 0;
  const b2 = bytes[offset + 2] ?? 0;
  const b3 = bytes[offset + 3] ?? 0;
  return ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  const b0 = bytes[offset] ?? 0;
  const b1 = bytes[offset + 1] ?? 0;
  const b2 = bytes[offset + 2] ?? 0;
  const b3 = bytes[offset + 3] ?? 0;
  return ((b3 << 24) | (b2 << 16) | (b1 << 8) | b0) >>> 0;
}

function computePngCrc32(
  bytes: Uint8Array,
  start: number,
  end: number,
): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    const byte = bytes[i] ?? 0;
    const entry = PNG_CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0;
    crc = entry ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function isValidPngColorAndBitDepth(
  colorType: number,
  bitDepth: number,
): boolean {
  switch (colorType) {
    case 0:
      return (
        bitDepth === 1 ||
        bitDepth === 2 ||
        bitDepth === 4 ||
        bitDepth === 8 ||
        bitDepth === 16
      );
    case 2:
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16;
    case 3:
      return (
        bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8
      );
    default:
      return false;
  }
}

function isValidPngStructure(bytes: Uint8Array): boolean {
  if (
    bytes.byteLength < 57 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return false;
  }
  let offset = 8;
  let sawIhdr = false;
  let sawIend = false;
  let totalIdatBytes = 0;
  const idatPrefix: number[] = [];

  while (offset + 12 <= bytes.byteLength) {
    const length = readUint32BE(bytes, offset);
    if (length > 0x7fffffff || offset + 12 + length > bytes.byteLength) {
      return false;
    }
    const typeStart = offset + 4;
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    for (let i = 0; i < 4; i += 1) {
      const ch = bytes[typeStart + i] ?? 0;
      const isAlpha = (ch >= 0x41 && ch <= 0x5a) || (ch >= 0x61 && ch <= 0x7a);
      if (!isAlpha) {
        return false;
      }
    }
    const storedCrc = readUint32BE(bytes, dataEnd);
    const computedCrc = computePngCrc32(bytes, typeStart, dataEnd);
    if (storedCrc !== computedCrc) {
      return false;
    }
    const t0 = bytes[typeStart] ?? 0;
    const t1 = bytes[typeStart + 1] ?? 0;
    const t2 = bytes[typeStart + 2] ?? 0;
    const t3 = bytes[typeStart + 3] ?? 0;
    const isIhdr = t0 === 0x49 && t1 === 0x48 && t2 === 0x44 && t3 === 0x52;
    const isIdat = t0 === 0x49 && t1 === 0x44 && t2 === 0x41 && t3 === 0x54;
    const isIend = t0 === 0x49 && t1 === 0x45 && t2 === 0x4e && t3 === 0x44;

    if (!sawIhdr) {
      if (!isIhdr || length !== 13) {
        return false;
      }
      const width = readUint32BE(bytes, dataStart);
      const height = readUint32BE(bytes, dataStart + 4);
      const bitDepth = bytes[dataStart + 8] ?? 0;
      const colorType = bytes[dataStart + 9] ?? 0;
      const compression = bytes[dataStart + 10] ?? 0;
      const filter = bytes[dataStart + 11] ?? 0;
      const interlace = bytes[dataStart + 12] ?? 0;
      if (
        width === 0 ||
        height === 0 ||
        width > 0x7fffffff ||
        height > 0x7fffffff ||
        !isValidPngColorAndBitDepth(colorType, bitDepth) ||
        compression !== 0 ||
        filter !== 0 ||
        (interlace !== 0 && interlace !== 1)
      ) {
        return false;
      }
      sawIhdr = true;
    } else if (isIdat) {
      totalIdatBytes += length;
      for (let i = 0; i < length && idatPrefix.length < 8; i += 1) {
        idatPrefix.push(bytes[dataStart + i] ?? 0);
      }
    } else if (isIend) {
      if (length !== 0) {
        return false;
      }
      sawIend = true;
      break;
    }
    offset = dataEnd + 4;
  }

  if (!sawIhdr || !sawIend || totalIdatBytes < 6 || idatPrefix.length < 3) {
    return false;
  }
  const cmf = idatPrefix[0] ?? 0;
  const flg = idatPrefix[1] ?? 0;
  if ((cmf & 0x0f) !== 8 || cmf >>> 4 > 7) {
    return false;
  }
  if (((cmf << 8) | flg) % 31 !== 0) {
    return false;
  }
  const deflateStart = (flg & 0x20) !== 0 ? 6 : 2;
  if (totalIdatBytes < deflateStart + 5) {
    return false;
  }
  const deflateHeader = idatPrefix[deflateStart];
  if (deflateHeader === undefined || ((deflateHeader >>> 1) & 0x03) === 3) {
    return false;
  }
  return true;
}

export function detectSafeWebViewImageMime(
  bytes: Uint8Array,
):
  | "image/png"
  | "image/jpeg"
  | "image/gif"
  | "image/webp"
  | "image/avif"
  | null {
  if (bytes.byteLength < 12) {
    return null;
  }
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return isValidPngStructure(bytes) ? "image/png" : null;
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    for (let i = bytes.byteLength - 2; i >= 2; i -= 1) {
      if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) {
        return "image/jpeg";
      }
    }
    return null;
  }
  if (
    bytes.byteLength >= 14 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61 &&
    bytes[bytes.byteLength - 1] === 0x3b
  ) {
    return "image/gif";
  }
  if (
    bytes.byteLength >= 20 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50 &&
    readUint32LE(bytes, 4) + 8 <= bytes.byteLength
  ) {
    return "image/webp";
  }
  if (
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70 &&
    bytes[8] === 0x61 &&
    bytes[9] === 0x76 &&
    bytes[10] === 0x69 &&
    (bytes[11] === 0x66 || bytes[11] === 0x73)
  ) {
    return "image/avif";
  }
  return null;
}

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += 3) {
    const b0 = bytes[i] ?? 0;
    const hasB1 = i + 1 < bytes.byteLength;
    const hasB2 = i + 2 < bytes.byteLength;
    const b1 = hasB1 ? (bytes[i + 1] ?? 0) : 0;
    const b2 = hasB2 ? (bytes[i + 2] ?? 0) : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    parts.push(
      BASE64_ALPHABET[(triple >> 18) & 0x3f] ?? "A",
      BASE64_ALPHABET[(triple >> 12) & 0x3f] ?? "A",
      hasB1 ? (BASE64_ALPHABET[(triple >> 6) & 0x3f] ?? "A") : "=",
      hasB2 ? (BASE64_ALPHABET[triple & 0x3f] ?? "A") : "=",
    );
  }
  return parts.join("");
}

export function encodeBoundedMediaDataUri(
  bytes: Uint8Array,
  maxBytes: number = MAX_WEBVIEW_MEDIA_DATA_URI_BYTES,
): string | null {
  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) {
    return null;
  }
  const mime = detectSafeWebViewImageMime(bytes);
  if (mime === null) {
    return null;
  }
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

export function isSafeWebViewDataImageUri(raw: string): boolean {
  return (
    raw.length <= Math.ceil((MAX_WEBVIEW_MEDIA_DATA_URI_BYTES * 4) / 3) + 64 &&
    SAFE_DATA_IMAGE_URI_RE.test(raw)
  );
}

export function resolveWebViewTapAction(input: {
  readonly hasActiveSelection: boolean;
  readonly hadSelectionAtPointerDown: boolean;
  readonly isScrolling: boolean;
  readonly retryMediaId: string | null;
  readonly highlightTarget: {
    readonly id: string;
    readonly startOffset: number;
    readonly endOffset: number;
  } | null;
}): ReaderWebViewTapAction {
  if (
    input.hasActiveSelection ||
    input.hadSelectionAtPointerDown ||
    input.isScrolling
  ) {
    return { kind: "none" };
  }
  if (input.retryMediaId !== null && input.retryMediaId.length > 0) {
    return { kind: "retry_media", mediaId: input.retryMediaId };
  }
  if (
    input.highlightTarget !== null &&
    input.highlightTarget.id.length > 0 &&
    input.highlightTarget.endOffset > input.highlightTarget.startOffset
  ) {
    return {
      kind: "highlight_tap",
      highlightId: input.highlightTarget.id,
      startOffset: input.highlightTarget.startOffset,
      endOffset: input.highlightTarget.endOffset,
    };
  }
  return { kind: "background_tap" };
}

export function parseReaderWebViewMessage(
  rawData: string,
  expected: {
    readonly expectedDocumentKey: string;
    readonly expectedNonce: string;
    readonly plainText: string;
  },
): ReaderWebViewBridgeMessage | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawData);
  } catch {
    return null;
  }
  const parsed = ReaderWebViewBridgeMessageSchema.safeParse(decoded);
  if (!parsed.success) {
    return null;
  }
  const message = parsed.data;
  if (
    message.nonce !== expected.expectedNonce ||
    message.documentKey !== expected.expectedDocumentKey
  ) {
    return null;
  }
  const maxLen = expected.plainText.length;
  switch (message.type) {
    case "selection": {
      if (
        message.startOffset === 0 &&
        message.endOffset === 0 &&
        message.exact === ""
      ) {
        return message;
      }
      if (
        message.endOffset <= message.startOffset ||
        message.endOffset > maxLen
      ) {
        return null;
      }
      if (
        expected.plainText.slice(message.startOffset, message.endOffset) !==
        message.exact
      ) {
        return null;
      }
      return message;
    }
    case "highlight_action": {
      if (
        message.endOffset <= message.startOffset ||
        message.endOffset > maxLen
      ) {
        return null;
      }
      if (
        expected.plainText.slice(message.startOffset, message.endOffset) !==
        message.exact
      ) {
        return null;
      }
      return message;
    }
    case "highlight_tap": {
      if (
        message.endOffset <= message.startOffset ||
        message.endOffset > maxLen
      ) {
        return null;
      }
      return message;
    }
    case "scroll_progress":
    case "retry_media":
    case "background_tap":
    case "reflow_done":
    case "jump_settled":
    case "initial_progress_settled":
    case "ready":
      return message;
    default: {
      const exhaustive: never = message;
      return exhaustive;
    }
  }
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function escapeCssAttrValue(raw: string): string {
  return raw.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function cssFontFamilyForPreference(
  family: ReaderPreferences["fontFamily"],
): string {
  switch (family) {
    case "mono":
      return 'ui-monospace, "Roboto Mono", monospace';
    case "sans":
      return '-apple-system, BlinkMacSystemFont, "Roboto", sans-serif';
    case "serif":
      return 'Georgia, "Noto Serif", serif';
    default: {
      const exhaustive: never = family;
      return exhaustive;
    }
  }
}

function renderInlineDecorations(
  escapedText: string,
  span: {
    readonly bold: boolean;
    readonly italic: boolean;
    readonly strike: boolean;
    readonly code: boolean;
    readonly sup: boolean;
    readonly sub: boolean;
  },
): string {
  let out = escapedText;
  if (span.code) out = `<code class="reader-inline-code">${out}</code>`;
  if (span.sup) out = `<sup>${out}</sup>`;
  if (span.sub) out = `<sub>${out}</sub>`;
  if (span.strike) out = `<del>${out}</del>`;
  if (span.italic) out = `<em>${out}</em>`;
  if (span.bold) out = `<strong>${out}</strong>`;
  return out;
}

interface TextSliceSpec {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly text: string;
  readonly highlight: NativeReaderHighlightSpanProp | null;
  readonly matchIndex: number | null;
  readonly matchActive: boolean;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly strike: boolean;
  readonly code: boolean;
  readonly sup: boolean;
  readonly sub: boolean;
}

function splitTextSlices(
  block: ReaderBlock,
  sliceStart: number,
  sliceEnd: number,
  highlights: readonly NativeReaderHighlightSpanProp[],
  matches: readonly NativeReaderMatchSpanProp[],
): readonly TextSliceSpec[] {
  const points = new Set<number>([sliceStart, sliceEnd]);
  const overlappingHighlights = highlights.filter(
    (h) => h.startOffset < sliceEnd && h.endOffset > sliceStart,
  );
  for (const h of overlappingHighlights) {
    points.add(Math.max(sliceStart, h.startOffset));
    points.add(Math.min(sliceEnd, h.endOffset));
  }
  const indexedMatches: {
    readonly index: number;
    readonly span: NativeReaderMatchSpanProp;
  }[] = [];
  for (let idx = 0; idx < matches.length; idx += 1) {
    const m = matches[idx];
    if (
      m !== undefined &&
      m.startOffset < sliceEnd &&
      m.endOffset > sliceStart
    ) {
      indexedMatches.push({ index: idx, span: m });
      points.add(Math.max(sliceStart, m.startOffset));
      points.add(Math.min(sliceEnd, m.endOffset));
    }
  }
  const inlineSpans = (block.inlineSpans ?? []).filter(
    (span) => span.startOffset < sliceEnd && span.endOffset > sliceStart,
  );
  for (const span of inlineSpans) {
    points.add(Math.max(sliceStart, span.startOffset));
    points.add(Math.min(sliceEnd, span.endOffset));
  }

  const sorted = Array.from(points).sort((a, b) => a - b);
  const out: TextSliceSpec[] = [];
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const start = sorted[i];
    const end = sorted[i + 1];
    if (start === undefined || end === undefined || start >= end) {
      continue;
    }
    const text = block.text.slice(
      start - block.startOffset,
      end - block.startOffset,
    );
    const highlight =
      overlappingHighlights.find(
        (h) => h.startOffset <= start && h.endOffset >= end,
      ) ?? null;
    let activeMatch:
      | { readonly index: number; readonly span: NativeReaderMatchSpanProp }
      | undefined;
    for (const candidate of indexedMatches) {
      if (
        candidate.span.startOffset <= start &&
        candidate.span.endOffset >= end
      ) {
        if (activeMatch === undefined || candidate.span.active) {
          activeMatch = candidate;
        }
        if (candidate.span.active) {
          break;
        }
      }
    }
    let bold = false;
    let italic = false;
    let strike = false;
    let code = false;
    let sup = false;
    let sub = false;
    for (const span of inlineSpans) {
      if (span.startOffset <= start && span.endOffset >= end) {
        if (span.bold === true) bold = true;
        if (span.italic === true) italic = true;
        if (span.strike === true) strike = true;
        if (span.code === true) code = true;
        if (span.sup === true) sup = true;
        if (span.sub === true) sub = true;
      }
    }
    out.push({
      startOffset: start,
      endOffset: end,
      text,
      highlight,
      matchIndex: activeMatch?.index ?? null,
      matchActive: activeMatch?.span.active ?? false,
      bold,
      italic,
      strike,
      code,
      sup,
      sub,
    });
  }
  return out;
}

function renderMediaSlotHtml(params: {
  readonly slotId: string;
  readonly mediaItem: NativeReaderMediaSlotProp;
  readonly dataUri: string | null;
  readonly placeholderHeight: number;
  readonly inline: boolean;
  readonly includeCaption?: boolean | undefined;
  readonly atomicLength?: number | undefined;
  readonly atomicText?: string | undefined;
}): string {
  const safeSlotId = escapeHtml(params.slotId);
  const safeMediaId = escapeHtml(params.mediaItem.mediaId);
  const safeAlt = escapeHtml(params.mediaItem.alt.trim() || "Image");
  const safeAtomicText = escapeHtml(params.atomicText ?? "");
  const safeDataUri =
    params.mediaItem.state === "cached" &&
    params.dataUri !== null &&
    isSafeWebViewDataImageUri(params.dataUri)
      ? params.dataUri
      : null;

  if (params.inline) {
    const atomicLen = Math.max(0, params.atomicLength ?? 0);
    if (safeDataUri !== null) {
      return `<span class="reader-inline-media" data-reader-media-slot="true" data-reader-atomic-length="${atomicLen}" data-reader-atomic-text="${safeAtomicText}" data-slot-id="${safeSlotId}" data-media-id="${safeMediaId}"><img src="${safeDataUri}" alt="${safeAlt}" /></span>`;
    }
    const label =
      params.mediaItem.state === "loading"
        ? "Downloading…"
        : `${safeAlt} · Tap to retry`;
    return `<span class="reader-inline-media reader-inline-media-missing" data-reader-media-slot="true" data-reader-atomic-length="${atomicLen}" data-reader-atomic-text="${safeAtomicText}" data-slot-id="${safeSlotId}" data-media-id="${safeMediaId}"><button type="button" class="reader-retry-btn" data-retry-media-id="${safeMediaId}">${label}</button></span>`;
  }

  const suppressCaptionAttr =
    params.includeCaption === false ? ' data-suppress-caption="true"' : "";

  if (safeDataUri !== null) {
    const caption =
      params.includeCaption !== false && params.mediaItem.alt.trim().length > 0
        ? `<figcaption class="reader-media-caption">${safeAlt}</figcaption>`
        : "";
    return `<figure class="reader-media-figure" data-reader-media-slot="true" data-reader-non-text="true"${suppressCaptionAttr} data-slot-id="${safeSlotId}" data-media-id="${safeMediaId}" data-placeholder-height="${params.placeholderHeight}"><img src="${safeDataUri}" alt="${safeAlt}" />${caption}</figure>`;
  }

  const titleHtml =
    params.includeCaption === false
      ? ""
      : `<div class="reader-media-title">${safeAlt}</div>`;
  const subtitle =
    params.mediaItem.state === "loading"
      ? "Downloading image…"
      : "Image unavailable offline";
  const retryControl =
    params.mediaItem.state === "loading"
      ? ""
      : `<button type="button" class="reader-retry-btn" data-retry-media-id="${safeMediaId}">Tap to retry</button>`;
  return `<figure class="reader-media-figure reader-media-placeholder" data-reader-media-slot="true" data-reader-non-text="true"${suppressCaptionAttr} data-slot-id="${safeSlotId}" data-media-id="${safeMediaId}" data-placeholder-height="${params.placeholderHeight}">${titleHtml}<div class="reader-media-sub">${subtitle}</div>${retryControl}</figure>`;
}

export interface BuildReaderProseHtmlInput {
  readonly plainText: string;
  readonly blocks: readonly ReaderBlock[];
  readonly mediaSlots: readonly ReaderMediaSlot[];
  readonly media: readonly NativeReaderMediaSlotProp[];
  readonly mediaDataUris: ReadonlyMap<string, string>;
  readonly highlights: readonly NativeReaderHighlightSpanProp[];
  readonly matches: readonly NativeReaderMatchSpanProp[];
  readonly containerWidth?: number | undefined;
}

export function buildReaderProseHtml(input: BuildReaderProseHtmlInput): {
  readonly proseHtml: string;
  readonly slotDimensionCss: string;
} {
  const containerWidth = Math.max(160, input.containerWidth ?? 340);
  const mediaById = new Map<string, NativeReaderMediaSlotProp>();
  for (const item of input.media) {
    mediaById.set(item.id, item);
  }
  const detachedByBlockIndex = new Map<number, NativeReaderMediaSlotProp[]>();
  const standaloneByBlockId = new Map<string, NativeReaderMediaSlotProp[]>();
  const inlineSlots: ReaderMediaSlot[] = [];
  for (const slot of input.mediaSlots) {
    if (slot.blockId === null) {
      const item = mediaById.get(slot.id);
      if (item !== undefined) {
        const list = detachedByBlockIndex.get(slot.afterBlockIndex) ?? [];
        list.push(item);
        detachedByBlockIndex.set(slot.afterBlockIndex, list);
      }
    } else if (slot.placement === "block") {
      const item = mediaById.get(slot.id);
      if (item !== undefined) {
        const list = standaloneByBlockId.get(slot.blockId) ?? [];
        list.push(item);
        standaloneByBlockId.set(slot.blockId, list);
      }
    } else {
      inlineSlots.push(slot);
    }
  }

  const cssRules: string[] = [];
  const renderedSlotHeights = new Set<string>();
  const registerSlotHeight = (
    slotId: string,
    item: NativeReaderMediaSlotProp,
  ): number => {
    const height = computeAspectPlaceholderHeight(
      item.width,
      item.height,
      containerWidth,
    );
    if (!renderedSlotHeights.has(slotId)) {
      renderedSlotHeights.add(slotId);
      const safeCssId = escapeCssAttrValue(slotId);
      cssRules.push(
        `figure[data-slot-id="${safeCssId}"]{min-height:${height}px;}figure[data-slot-id="${safeCssId}"] img{max-height:${height}px;}`,
      );
    }
    return height;
  };

  const parts: string[] = [];
  for (const item of detachedByBlockIndex.get(-1) ?? []) {
    const height = registerSlotHeight(item.id, item);
    parts.push(
      renderMediaSlotHtml({
        slotId: item.id,
        mediaItem: item,
        dataUri: input.mediaDataUris.get(item.mediaId) ?? null,
        placeholderHeight: height,
        inline: false,
      }),
    );
  }

  if (input.blocks.length === 0) {
    parts.push(
      `<p class="reader-block reader-paragraph" data-reader-block-id="plain-0" data-reader-block-kind="paragraph" data-reader-block-start="0" data-reader-block-end="${input.plainText.length}">${escapeHtml(input.plainText)}</p>`,
    );
  } else {
    for (
      let blockIndex = 0;
      blockIndex < input.blocks.length;
      blockIndex += 1
    ) {
      const block = input.blocks[blockIndex];
      if (block === undefined) continue;
      const standaloneItems = standaloneByBlockId.get(block.id) ?? [];
      const segments = segmentReaderBlock(block, inlineSlots);
      const innerParts: string[] = [];
      for (const seg of segments) {
        if (seg.kind === "media") {
          const item = mediaById.get(seg.slot.id);
          const atomicText = block.text.slice(
            seg.startOffset - block.startOffset,
            seg.endOffset - block.startOffset,
          );
          if (item !== undefined) {
            innerParts.push(
              renderMediaSlotHtml({
                slotId: seg.slot.id,
                mediaItem: item,
                dataUri: input.mediaDataUris.get(item.mediaId) ?? null,
                placeholderHeight: 40,
                inline: true,
                atomicLength: seg.endOffset - seg.startOffset,
                atomicText,
              }),
            );
          } else {
            innerParts.push(
              `<span data-reader-atomic-length="${seg.endOffset - seg.startOffset}" data-reader-atomic-text="${escapeHtml(atomicText)}">${escapeHtml(seg.slot.alt)}</span>`,
            );
          }
          continue;
        }
        const slices = splitTextSlices(
          block,
          seg.startOffset,
          seg.endOffset,
          input.highlights,
          input.matches,
        );
        for (const slice of slices) {
          const styled = renderInlineDecorations(escapeHtml(slice.text), slice);
          if (slice.matchIndex !== null) {
            const hlColor = escapeHtml(slice.highlight?.color ?? "amber");
            const hlAttrs =
              slice.highlight !== null
                ? ` data-highlight-id="${escapeHtml(slice.highlight.id ?? "")}" data-highlight-start="${slice.highlight.startOffset}" data-highlight-end="${slice.highlight.endOffset}" data-highlight-color="${hlColor}"`
                : "";
            innerParts.push(
              `<mark class="reader-find-match${slice.matchActive ? " reader-find-match-active" : ""}" data-find-match-index="${slice.matchIndex}" data-active="${slice.matchActive ? "true" : "false"}"${hlAttrs}>${styled}</mark>`,
            );
          } else if (slice.highlight !== null) {
            const hlId = escapeHtml(slice.highlight.id ?? "");
            const hlColor = escapeHtml(slice.highlight.color ?? "amber");
            innerParts.push(
              `<mark class="reader-highlight reader-hl-${hlColor}" data-highlight-id="${hlId}" data-highlight-start="${slice.highlight.startOffset}" data-highlight-end="${slice.highlight.endOffset}" data-highlight-color="${hlColor}">${styled}</mark>`,
            );
          } else {
            innerParts.push(styled);
          }
        }
      }

      const attrs = `data-reader-block-id="${escapeHtml(block.id)}" data-reader-block-kind="${escapeHtml(block.kind)}" data-reader-block-start="${block.startOffset}" data-reader-block-end="${block.endOffset}"`;
      const content = innerParts.join("");
      if (block.kind === "paragraph" && standaloneItems.length > 0) {
        const figureParts = standaloneItems.map((item) => {
          const height = registerSlotHeight(item.id, item);
          return renderMediaSlotHtml({
            slotId: item.id,
            mediaItem: item,
            dataUri: input.mediaDataUris.get(item.mediaId) ?? null,
            placeholderHeight: height,
            inline: false,
            includeCaption: false,
          });
        });
        parts.push(
          `<div class="reader-media-block">${figureParts.join("")}<p class="reader-block reader-media-caption" ${attrs}>${content}</p></div>`,
        );
      } else {
        switch (block.kind) {
          case "heading": {
            const level = Math.max(1, Math.min(6, block.level ?? 2));
            parts.push(
              `<h${level} class="reader-block reader-heading reader-h${level}" ${attrs} data-reader-heading-level="${level}">${content}</h${level}>`,
            );
            break;
          }
          case "blockquote":
            parts.push(
              `<blockquote class="reader-block reader-blockquote" ${attrs}>${content}</blockquote>`,
            );
            break;
          case "code":
            parts.push(
              `<pre class="reader-block reader-code" ${attrs}><code>${content}</code></pre>`,
            );
            break;
          case "math":
            parts.push(
              `<pre class="reader-block reader-code reader-math" ${attrs}><code>${content}</code></pre>`,
            );
            break;
          case "list_item":
            parts.push(
              `<div class="reader-block reader-list-item" ${attrs}>${content}</div>`,
            );
            break;
          case "paragraph":
            parts.push(
              `<p class="reader-block reader-paragraph" ${attrs}>${content}</p>`,
            );
            break;
          default: {
            const exhaustive: never = block.kind;
            parts.push(`<p class="reader-block" ${attrs}>${exhaustive}</p>`);
          }
        }
      }

      for (const item of detachedByBlockIndex.get(blockIndex) ?? []) {
        const height = registerSlotHeight(item.id, item);
        parts.push(
          renderMediaSlotHtml({
            slotId: item.id,
            mediaItem: item,
            dataUri: input.mediaDataUris.get(item.mediaId) ?? null,
            placeholderHeight: height,
            inline: false,
          }),
        );
      }
    }
  }

  return {
    proseHtml: parts.join(""),
    slotDimensionCss: cssRules.join(""),
  };
}

export interface BuildReaderWebViewHtmlInput extends BuildReaderProseHtmlInput {
  readonly documentKey: string;
  readonly nonce?: string | undefined;
  readonly initialProgress: number;
  readonly initialProgressUnit?: ReadingProgressUnit | undefined;
  readonly legacySavedProgress?: number | undefined;
  readonly preferences: ReaderPreferences;
  readonly palette: GeistMobilePalette;
  readonly maxContentWidth?: number | undefined;
}

function hashProseSignature(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${input.length.toString(36)}-${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`;
}

export function buildReaderWebViewHtml(input: BuildReaderWebViewHtmlInput): {
  readonly html: string;
  readonly nonce: string;
} {
  const nonce =
    input.nonce !== undefined && SAFE_NONCE_RE.test(input.nonce)
      ? input.nonce
      : generateReaderWebViewNonce();
  const horizontalMarginPx =
    READER_MARGIN_POINTS[input.preferences.horizontalMargin];
  const maxContentWidthPx = Math.max(
    240,
    input.maxContentWidth ?? DEFAULT_READER_MAX_CONTENT_WIDTH,
  );
  const { proseHtml, slotDimensionCss } = buildReaderProseHtml(input);
  const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; base-uri 'none'; form-action 'none';`;
  const bootConfig = escapeScriptJson({
    nonce,
    documentKey: input.documentKey,
    initialProgress: Math.max(0, Math.min(1, input.initialProgress)),
    initialProgressUnit: input.initialProgressUnit ?? "utf16",
    legacySavedProgress:
      input.legacySavedProgress !== undefined && input.legacySavedProgress > 0
        ? Math.max(0, Math.min(1, input.legacySavedProgress))
        : 0,
    plainTextLength: input.plainText.length,
    proseHtmlSignature: hashProseSignature(proseHtml),
  });

  const css = [
    `:root{--reader-font-size:${input.preferences.fontSize}px;--reader-line-height:${input.preferences.lineHeightMultiple};--reader-font-family:${cssFontFamilyForPreference(input.preferences.fontFamily)};--reader-margin-x:${horizontalMarginPx}px;--reader-max-width:${maxContentWidthPx}px;--reader-text:${input.palette.text};--reader-muted:${input.palette.textMuted};--reader-bg:${input.palette.background};--reader-surface:${input.palette.surface};--reader-border:${input.palette.border};--reader-accent:${input.palette.accent};}`,
    `*{box-sizing:border-box;}html,body{margin:0;padding:0;background:var(--reader-bg);color:var(--reader-text);font-family:var(--reader-font-family);font-size:var(--reader-font-size);line-height:var(--reader-line-height);-webkit-text-size-adjust:100%;}`,
    `#reader-prose{max-width:var(--reader-max-width);margin:0 auto;padding:16px var(--reader-margin-x) 128px var(--reader-margin-x);word-wrap:break-word;overflow-wrap:anywhere;}`,
    `.reader-block{margin:0 0 0.85em 0;}.reader-heading{font-weight:700;line-height:1.25;margin-top:1.15em;margin-bottom:0.45em;}.reader-h1{font-size:1.48em;}.reader-h2{font-size:1.28em;}.reader-h3{font-size:1.14em;}`,
    `.reader-blockquote{border-left:3px solid var(--reader-border);padding-left:14px;color:var(--reader-muted);}.reader-code{background:var(--reader-surface);border:1px solid var(--reader-border);border-radius:8px;padding:12px;overflow-x:auto;font-family:ui-monospace,"Roboto Mono",monospace;font-size:0.86em;line-height:1.45;}.reader-inline-code{background:var(--reader-surface);border-radius:4px;padding:1px 4px;font-family:ui-monospace,"Roboto Mono",monospace;font-size:0.88em;}.reader-list-item{padding-left:14px;}`,
    `.reader-highlight{border-radius:3px;padding:0 1px;color:inherit;}.reader-hl-amber{background:rgba(245,184,30,0.32);}.reader-hl-blue{background:rgba(0,112,243,0.24);}.reader-hl-green{background:rgba(46,166,77,0.24);}.reader-hl-pink{background:rgba(224,61,143,0.24);}`,
    `.reader-find-match{border-radius:3px;background:rgba(0,117,245,0.20);color:inherit;}.reader-find-match-active{background:rgba(0,117,245,0.42);outline:1px solid var(--reader-accent);}`,
    `.reader-media-figure{margin:16px 0;padding:8px;border:1px solid var(--reader-border);border-radius:10px;background:var(--reader-surface);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;user-select:none;-webkit-user-select:none;}.reader-media-figure img{max-width:100%;height:auto;border-radius:6px;display:block;}.reader-media-caption,.reader-media-sub{font-size:12px;color:var(--reader-muted);text-align:center;}.reader-media-title{font-size:13px;font-weight:600;color:var(--reader-text);text-align:center;}`,
    `.reader-retry-btn{appearance:none;border:1px solid var(--reader-border);background:var(--reader-bg);color:var(--reader-accent);border-radius:6px;padding:6px 12px;font-size:12px;font-weight:600;cursor:pointer;user-select:none;-webkit-user-select:none;}`,
    `.reader-inline-media{display:inline-flex;align-items:center;vertical-align:middle;margin:0 2px;user-select:none;-webkit-user-select:none;}.reader-inline-media img{max-height:1.4em;width:auto;display:inline-block;}`,
  ].join("");

  const inlineScript = `
(function() {
  var cfg = ${bootConfig};
  var prose = document.getElementById("reader-prose");
  var reflowLock = 0;
  var initialized = false;
  var lastScrollY = 0;
  var lastReportedProgress = -1;
  var isScrolling = false;
  var scrollIdleTimer = null;
  var lastScrollDirection = "forward";
  var hadSelectionAtPointerDown = false;
  var lastHandledRequestId = -1;
  var lastAnchoredOffset = 0;
  var lastMediaAnchor = null;
  var lastVisualProgress = 0;
  var activeSettledOffsetJump = null;
  var pinnedProgrammaticOffset = null;
  var pinnedProgrammaticProgress = null;
  var isBottomAnchored = false;
  var programmaticScrollGuardY = null;
  var hasAppliedInitialRestore = false;
  var pendingDeferredLegacyRestoreFraction = null;
  var pendingDeferredLegacyRebaseFraction = null;
  var lastProseHtmlSignature = typeof cfg.proseHtmlSignature === "string" ? cfg.proseHtmlSignature : "";
  var lastRawProseHtml = null;

  function post(payload) {
    if (!window.ReactNativeWebView || typeof window.ReactNativeWebView.postMessage !== "function") {
      return;
    }
    payload.nonce = cfg.nonce;
    payload.documentKey = cfg.documentKey;
    window.ReactNativeWebView.postMessage(JSON.stringify(payload));
  }

  function hasNonCollapsedSelection() {
    var sel = window.getSelection ? window.getSelection() : null;
    return !!(sel && !sel.isCollapsed && String(sel.toString() || "").length > 0);
  }

  function readAtomicLength(el) {
    var raw = el.getAttribute("data-reader-atomic-length");
    if (raw === null) return null;
    var parsed = parseInt(raw, 10);
    return isFinite(parsed) && parsed >= 0 ? parsed : null;
  }

  function findEnclosingBlock(node) {
    var cur = node && node.nodeType === 1 ? node : node ? node.parentElement : null;
    while (cur && cur !== prose) {
      if (cur.hasAttribute && cur.hasAttribute("data-reader-block-id")) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function measureLocalOffset(blockEl, container, offset, edge) {
    if (!blockEl.contains(container)) return null;
    var total = 0;
    function walk(node) {
      if (node.nodeType === 1) {
        if (node.getAttribute("data-reader-non-text") === "true") {
          return node === container || node.contains(container) ? total : null;
        }
        var atomicLen = readAtomicLength(node);
        if (atomicLen !== null) {
          if (node === container) {
            return offset <= 0 ? total : total + atomicLen;
          }
          if (node.contains(container)) {
            return edge === "start" ? total : total + atomicLen;
          }
          total += atomicLen;
          return null;
        }
        var children = node.childNodes;
        if (node === container) {
          var clamped = Math.max(0, Math.min(offset, children.length));
          for (var i = 0; i < clamped; i += 1) {
            walk(children[i]);
          }
          return total;
        }
        for (var j = 0; j < children.length; j += 1) {
          var found = walk(children[j]);
          if (found !== null) return found;
        }
        return null;
      }
      if (node.nodeType === 3) {
        var len = node.textContent ? node.textContent.length : 0;
        if (node === container) {
          return total + Math.max(0, Math.min(offset, len));
        }
        total += len;
        return null;
      }
      return null;
    }
    return walk(blockEl);
  }

  function resolvePointOffset(node, offset, edge) {
    if (!prose || !prose.contains(node)) return null;
    var blockEl = findEnclosingBlock(node);
    if (!blockEl) return null;
    var blockStart = parseInt(blockEl.getAttribute("data-reader-block-start") || "0", 10);
    var blockEnd = parseInt(blockEl.getAttribute("data-reader-block-end") || "0", 10);
    var local = measureLocalOffset(blockEl, node, offset, edge);
    if (local === null) return null;
    return blockStart + Math.min(local, Math.max(0, blockEnd - blockStart));
  }

  function collectBlockCanonicalText(blockEl) {
    var out = "";
    function walk(node) {
      if (node.nodeType === 1) {
        if (node.getAttribute("data-reader-non-text") === "true") return;
        var atomicLen = readAtomicLength(node);
        if (atomicLen !== null) {
          out += node.getAttribute("data-reader-atomic-text") || "";
          return;
        }
        var children = node.childNodes;
        for (var i = 0; i < children.length; i += 1) {
          walk(children[i]);
        }
        return;
      }
      if (node.nodeType === 3) {
        out += node.textContent || "";
      }
    }
    walk(blockEl);
    return out;
  }

  function extractCanonicalRangeText(startOffset, endOffset) {
    if (!prose) return "";
    var blocks = prose.querySelectorAll("[data-reader-block-id]");
    var pieces = [];
    var prevEnd = null;
    for (var i = 0; i < blocks.length; i += 1) {
      var el = blocks[i];
      var bStart = parseInt(el.getAttribute("data-reader-block-start") || "0", 10);
      var bEnd = parseInt(el.getAttribute("data-reader-block-end") || "0", 10);
      if (bEnd <= startOffset || bStart >= endOffset) continue;
      if (prevEnd !== null && bStart > prevEnd) {
        var gap = bStart - prevEnd;
        pieces.push(gap === 2 ? "\\n\\n" : "\\n".repeat(gap));
      }
      var text = collectBlockCanonicalText(el);
      var s = Math.max(0, startOffset - bStart);
      var e = Math.min(text.length, endOffset - bStart);
      pieces.push(text.slice(s, e));
      prevEnd = bEnd;
    }
    return pieces.join("");
  }

  function resolveCurrentSelection() {
    var sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
      return null;
    }
    var range = sel.getRangeAt(0);
    var start = resolvePointOffset(range.startContainer, range.startOffset, "start");
    var end = resolvePointOffset(range.endContainer, range.endOffset, "end");
    if (start === null || end === null || end <= start) {
      return null;
    }
    var exact = extractCanonicalRangeText(start, end);
    if (!exact) return null;
    return { startOffset: start, endOffset: end, exact: exact };
  }

  var TOP_ANCHOR_PX = 12;

  function resolveDomPositionForLocalOffset(blockEl, targetLocal) {
    var clamped = Math.max(0, targetLocal);
    var total = 0;
    var lastText = null;
    function walk(node) {
      if (node.nodeType === 1) {
        if (node.getAttribute("data-reader-non-text") === "true") {
          return null;
        }
        var atomicLen = readAtomicLength(node);
        if (atomicLen !== null) {
          if (clamped <= total + atomicLen) {
            return { kind: "element", el: node };
          }
          total += atomicLen;
          return null;
        }
        var children = node.childNodes;
        for (var i = 0; i < children.length; i += 1) {
          var found = walk(children[i]);
          if (found !== null) return found;
        }
        return null;
      }
      if (node.nodeType === 3) {
        var len = node.textContent ? node.textContent.length : 0;
        lastText = node;
        if (clamped <= total + len) {
          return { kind: "text", node: node, offset: Math.max(0, Math.min(len, clamped - total)) };
        }
        total += len;
        return null;
      }
      return null;
    }
    var resolved = walk(blockEl);
    if (resolved !== null) return resolved;
    if (lastText !== null) {
      var tailLen = lastText.textContent ? lastText.textContent.length : 0;
      return { kind: "text", node: lastText, offset: tailLen };
    }
    return null;
  }

  function measureLocalOffsetClientTop(blockEl, localOffset) {
    var pos = resolveDomPositionForLocalOffset(blockEl, localOffset);
    if (!pos) return null;
    if (pos.kind === "text" && document.createRange) {
      try {
        var textLen = pos.node.textContent ? pos.node.textContent.length : 0;
        var range = document.createRange();
        if (textLen > 0) {
          var s = pos.offset < textLen ? pos.offset : Math.max(0, textLen - 1);
          var e = Math.min(textLen, s + 1);
          range.setStart(pos.node, s);
          range.setEnd(pos.node, e);
        } else {
          range.setStart(pos.node, 0);
          range.setEnd(pos.node, 0);
        }
        var rects = range.getClientRects ? range.getClientRects() : null;
        if (rects && rects.length > 0) {
          for (var i = 0; i < rects.length; i += 1) {
            var candidate = rects[i];
            if (candidate && (candidate.height > 0 || candidate.width > 0)) {
              return candidate.top;
            }
          }
        }
        var bound = range.getBoundingClientRect ? range.getBoundingClientRect() : null;
        if (bound && (bound.height > 0 || bound.width > 0)) {
          return bound.top;
        }
      } catch (err) {
        return null;
      }
    }
    if (pos.kind === "element" && pos.el.getBoundingClientRect) {
      var elRect = pos.el.getBoundingClientRect();
      if (elRect && (elRect.height > 0 || elRect.width > 0)) {
        return elRect.top;
      }
    }
    return null;
  }

  function captureTopVisibleOffsetAtAnchor(anchorY) {
    if (!prose) return lastAnchoredOffset;
    var blocks = prose.querySelectorAll("[data-reader-block-id]");
    var lastEnd = null;
    for (var i = 0; i < blocks.length; i += 1) {
      var el = blocks[i];
      var start = parseInt(el.getAttribute("data-reader-block-start") || "0", 10);
      var end = parseInt(el.getAttribute("data-reader-block-end") || String(start), 10);
      lastEnd = lastEnd === null ? end : Math.max(lastEnd, end);
      var rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (!rect || rect.bottom > anchorY) {
        if (rect && rect.height > 1 && rect.top < anchorY && end > start) {
          var localSpan = end - start;
          var firstTop = measureLocalOffsetClientTop(el, 0);
          var lastTop = measureLocalOffsetClientTop(el, localSpan);
          if (firstTop !== null && lastTop !== null && lastTop > firstTop) {
            if (firstTop >= anchorY - 1) return start;
            if (lastTop < anchorY - 1) return end;
            var lo = 0;
            var hi = localSpan;
            while (lo < hi) {
              var mid = Math.floor((lo + hi) / 2);
              var midTop = measureLocalOffsetClientTop(el, mid);
              if (midTop === null || midTop < anchorY - 1) {
                lo = mid + 1;
              } else {
                hi = mid;
              }
            }
            return start + lo;
          }
          var frac = Math.max(0, Math.min(1, (anchorY - rect.top) / rect.height));
          return start + Math.floor(frac * localSpan);
        }
        return start;
      }
    }
    return lastEnd !== null ? lastEnd : lastAnchoredOffset;
  }

  function captureTopVisibleOffset() {
    return captureTopVisibleOffsetAtAnchor(TOP_ANCHOR_PX);
  }

  function computeUtf16ProgressAtScrollFraction(scrollFraction) {
    var maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    var scrollable = maxScroll > 1;
    if (!scrollable) {
      return { progress: 0, scrollable: false };
    }
    var clamped = Math.max(0, Math.min(1, scrollFraction));
    if (clamped <= 0.000001) {
      return { progress: 0, scrollable: true };
    }
    if (clamped >= 0.999999) {
      return { progress: 1, scrollable: true };
    }
    var raw;
    if (cfg.plainTextLength > 0) {
      var targetY = maxScroll * clamped;
      var effectiveAnchorY = TOP_ANCHOR_PX + (targetY - (window.scrollY || 0));
      var offset = captureTopVisibleOffsetAtAnchor(effectiveAnchorY);
      raw = Math.max(0, Math.min(1, offset / cfg.plainTextLength));
    } else {
      raw = clamped;
    }
    return {
      progress: Math.min(0.999998, Math.round(raw * 1000000) / 1000000),
      scrollable: true
    };
  }

  function scrollToUtf16Offset(targetOffset) {
    if (!prose) return;
    var blocks = prose.querySelectorAll("[data-reader-block-id]");
    var chosen = null;
    for (var i = 0; i < blocks.length; i += 1) {
      var el = blocks[i];
      var start = parseInt(el.getAttribute("data-reader-block-start") || "0", 10);
      var end = parseInt(el.getAttribute("data-reader-block-end") || String(start), 10);
      if (targetOffset >= start && targetOffset <= end) {
        chosen = { el: el, start: start, end: end };
        break;
      }
      if (end >= targetOffset) {
        chosen = { el: el, start: start, end: end };
        break;
      }
    }
    if (!chosen && blocks.length > 0) {
      var last = blocks[blocks.length - 1];
      chosen = {
        el: last,
        start: parseInt(last.getAttribute("data-reader-block-start") || "0", 10),
        end: parseInt(last.getAttribute("data-reader-block-end") || "0", 10)
      };
    }
    if (!chosen) return;
    var localTarget = Math.max(0, Math.min(Math.max(0, chosen.end - chosen.start), targetOffset - chosen.start));
    var exactTop = measureLocalOffsetClientTop(chosen.el, localTarget);
    var docTop;
    if (exactTop !== null) {
      docTop = (window.scrollY || 0) + exactTop;
    } else {
      var rect = chosen.el.getBoundingClientRect ? chosen.el.getBoundingClientRect() : { top: 0, height: 0 };
      var span = Math.max(1, chosen.end - chosen.start);
      var ratio = Math.max(0, Math.min(1, (targetOffset - chosen.start) / span));
      docTop = (window.scrollY || 0) + rect.top + ratio * Math.max(0, rect.height - 24);
    }
    var maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    var targetTop = Math.max(0, Math.min(maxScroll, docTop - TOP_ANCHOR_PX));
    window.scrollTo({ top: targetTop, behavior: "auto" });
    lastScrollY = window.scrollY || 0;
  }

  function computeViewportReadingProgress(pinnedUtf16Progress) {
    var maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    var scrollable = maxScroll > 1;
    if (!scrollable) {
      return { progress: 0, scrollable: false };
    }
    var curY = window.scrollY || 0;
    if (curY > 1 && curY >= maxScroll - 2) {
      return { progress: 1, scrollable: true };
    }
    if (
      typeof pinnedUtf16Progress === "number" &&
      isFinite(pinnedUtf16Progress) &&
      pinnedUtf16Progress > 0.000001 &&
      pinnedUtf16Progress < 0.999999
    ) {
      return {
        progress: Math.min(0.999998, Math.round(pinnedUtf16Progress * 1000000) / 1000000),
        scrollable: true
      };
    }
    if (curY <= 1) {
      return { progress: 0, scrollable: true };
    }
    var raw;
    if (cfg.plainTextLength > 0) {
      raw = Math.max(0, Math.min(1, captureTopVisibleOffset() / cfg.plainTextLength));
    } else {
      raw = Math.max(0, Math.min(1, curY / maxScroll));
    }
    return {
      progress: Math.min(0.999998, Math.round(raw * 1000000) / 1000000),
      scrollable: true
    };
  }

  function scrollToReadingProgress(targetProgress, progressUnit) {
    var maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    var clamped = Math.max(0, Math.min(1, targetProgress));
    pinnedProgrammaticOffset = null;
    pinnedProgrammaticProgress = null;
    if (maxScroll <= 1) {
      lastScrollY = window.scrollY || 0;
      if (clamped >= 0.999999) {
        isBottomAnchored = true;
      } else {
        isBottomAnchored = false;
        if (progressUnit !== "scroll" && cfg.plainTextLength > 0 && clamped > 0.000001) {
          lastAnchoredOffset = Math.max(0, Math.min(cfg.plainTextLength, Math.round(clamped * cfg.plainTextLength)));
          pinnedProgrammaticOffset = lastAnchoredOffset;
          pinnedProgrammaticProgress = clamped;
        }
      }
      return;
    }
    if (clamped <= 0.000001) {
      window.scrollTo({ top: 0, behavior: "auto" });
      lastScrollY = window.scrollY || 0;
      lastAnchoredOffset = 0;
      isBottomAnchored = false;
      return;
    }
    if (clamped >= 0.999999) {
      window.scrollTo({ top: maxScroll, behavior: "auto" });
      lastScrollY = window.scrollY || 0;
      lastAnchoredOffset = captureTopVisibleOffset();
      isBottomAnchored = true;
      return;
    }
    isBottomAnchored = false;
    if (progressUnit !== "scroll" && cfg.plainTextLength > 0) {
      lastAnchoredOffset = Math.max(0, Math.min(cfg.plainTextLength, Math.round(clamped * cfg.plainTextLength)));
      pinnedProgrammaticOffset = lastAnchoredOffset;
      pinnedProgrammaticProgress = clamped;
      scrollToUtf16Offset(lastAnchoredOffset);
      return;
    }
    window.scrollTo({ top: maxScroll * clamped, behavior: "auto" });
    lastScrollY = window.scrollY || 0;
    lastAnchoredOffset = captureTopVisibleOffset();
  }

  function releaseReflowSoon() {
    setTimeout(function() {
      reflowLock = Math.max(0, reflowLock - 1);
      lastScrollY = window.scrollY || 0;
    }, 32);
  }

  function captureTopVisibleMediaAnchorAtAnchor(anchorY) {
    if (!prose) return null;
    var firstBlockRect = null;
    if (cfg.plainTextLength > 0) {
      var blocks = prose.querySelectorAll("[data-reader-block-id]");
      for (var b = 0; b < blocks.length; b += 1) {
        var bEl = blocks[b];
        var bStart = parseInt(bEl.getAttribute("data-reader-block-start") || "0", 10);
        var bEnd = parseInt(bEl.getAttribute("data-reader-block-end") || String(bStart), 10);
        if (bEnd <= bStart) continue;
        var bRect = bEl.getBoundingClientRect ? bEl.getBoundingClientRect() : null;
        if (bRect && bRect.bottom > anchorY + 1) {
          firstBlockRect = bRect;
          break;
        }
      }
    }
    var slots = prose.querySelectorAll("[data-reader-media-slot]");
    for (var i = 0; i < slots.length; i += 1) {
      var el = slots[i];
      if (cfg.plainTextLength > 0 && el.classList && el.classList.contains("reader-inline-media")) {
        continue;
      }
      var rect = el.getBoundingClientRect();
      if (rect.bottom <= anchorY + 1) continue;
      if (firstBlockRect && rect.top >= firstBlockRect.top - 1) {
        return null;
      }
      var slotId = el.getAttribute("data-slot-id") || "";
      if (!slotId) continue;
      var fraction =
        rect.height > 1 && rect.top < anchorY
          ? Math.max(0, Math.min(1, (anchorY - rect.top) / rect.height))
          : 0;
      var offsetFromAnchor = rect.top > anchorY ? rect.top - anchorY : 0;
      return { slotId: slotId, fraction: fraction, offsetFromAnchor: offsetFromAnchor };
    }
    return null;
  }

  function captureTopVisibleMediaAnchor() {
    return captureTopVisibleMediaAnchorAtAnchor(TOP_ANCHOR_PX);
  }

  function captureMediaAnchorAtScrollFraction(scrollFraction) {
    var maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    if (maxScroll <= 1) return null;
    var clamped = Math.max(0, Math.min(1, scrollFraction));
    if (clamped <= 0.000001 || clamped >= 0.999999) return null;
    var targetY = maxScroll * clamped;
    var effectiveAnchorY = TOP_ANCHOR_PX + (targetY - (window.scrollY || 0));
    return captureTopVisibleMediaAnchorAtAnchor(effectiveAnchorY);
  }

  function scrollToMediaAnchor(mediaAnchor) {
    if (mediaAnchor && prose) {
      var slots = prose.querySelectorAll("[data-reader-media-slot]");
      for (var i = 0; i < slots.length; i += 1) {
        var el = slots[i];
        if (el.getAttribute("data-slot-id") === mediaAnchor.slotId) {
          var rect = el.getBoundingClientRect();
          var maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
          var offsetFromAnchor = typeof mediaAnchor.offsetFromAnchor === "number" ? mediaAnchor.offsetFromAnchor : 0;
          var targetY =
            mediaAnchor.fraction > 0
              ? (window.scrollY || 0) + rect.top + mediaAnchor.fraction * rect.height - TOP_ANCHOR_PX
              : (window.scrollY || 0) + rect.top - TOP_ANCHOR_PX - offsetFromAnchor;
          var clampedY = Math.max(0, Math.min(maxScroll, targetY));
          window.scrollTo({ top: clampedY, behavior: "auto" });
          lastScrollY = window.scrollY || 0;
          return true;
        }
      }
    }
    return false;
  }

  function restoreMediaAnchor(mediaAnchor, fallbackProgress) {
    if (scrollToMediaAnchor(mediaAnchor)) {
      return;
    }
    scrollToReadingProgress(fallbackProgress, "scroll");
  }

  function pinConvertedLegacyProgress(settled) {
    if (
      settled &&
      settled.scrollable &&
      !isBottomAnchored &&
      cfg.plainTextLength > 0 &&
      settled.progress > 0.000001 &&
      settled.progress < 0.999999
    ) {
      pinnedProgrammaticOffset = lastMediaAnchor !== null ? null : lastAnchoredOffset;
      pinnedProgrammaticProgress = settled.progress;
    }
  }

  function applyReflowWithAnchor(mutateFn, options) {
    if (scrollIdleTimer !== null) {
      clearTimeout(scrollIdleTimer);
      scrollIdleTimer = null;
      isScrolling = false;
    }
    var useCachedAnchor = !!(options && options.useCachedAnchor === true);
    var curMaxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    var pinBottom = isBottomAnchored && activeSettledOffsetJump === null;
    var hasActiveOffsetAnchor =
      activeSettledOffsetJump !== null && cfg.plainTextLength > 0;
    var hasPinnedProgrammaticAnchor =
      !pinBottom &&
      !hasActiveOffsetAnchor &&
      pinnedProgrammaticOffset !== null &&
      cfg.plainTextLength > 0;
    var hasPinnedMediaAnchor =
      !pinBottom &&
      !hasActiveOffsetAnchor &&
      !hasPinnedProgrammaticAnchor &&
      pinnedProgrammaticProgress !== null &&
      lastMediaAnchor !== null;
    var prevProgress =
      useCachedAnchor || curMaxScroll <= 1
        ? lastVisualProgress
        : computeViewportReadingProgress().progress;
    var anchor = hasActiveOffsetAnchor
      ? activeSettledOffsetJump.offset
      : hasPinnedProgrammaticAnchor
        ? pinnedProgrammaticOffset
        : useCachedAnchor || curMaxScroll <= 1
          ? lastAnchoredOffset
          : captureTopVisibleOffset();
    var mediaAnchor =
      pinBottom || hasActiveOffsetAnchor || hasPinnedProgrammaticAnchor
        ? null
        : hasPinnedMediaAnchor || useCachedAnchor || curMaxScroll <= 1
          ? lastMediaAnchor
          : captureTopVisibleMediaAnchor();
    lastAnchoredOffset = anchor;
    lastMediaAnchor = mediaAnchor;
    lastVisualProgress = prevProgress;
    reflowLock += 1;
    try {
      mutateFn();
      var nextMaxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      if (pendingDeferredLegacyRestoreFraction !== null && nextMaxScroll > 1) {
        var deferredFraction = pendingDeferredLegacyRestoreFraction;
        pendingDeferredLegacyRestoreFraction = null;
        pendingDeferredLegacyRebaseFraction = null;
        scrollToReadingProgress(deferredFraction, "scroll");
        lastMediaAnchor = isBottomAnchored ? null : captureTopVisibleMediaAnchor();
        var deferredSettled = computeViewportReadingProgress(null);
        pinConvertedLegacyProgress(deferredSettled);
        lastVisualProgress = deferredSettled.progress;
        lastReportedProgress = deferredSettled.progress;
        programmaticScrollGuardY = window.scrollY || 0;
        if (initialized) {
          var deferredPayload = {
            type: "initial_progress_settled",
            progress: deferredSettled.progress,
            scrollable: deferredSettled.scrollable
          };
          if (deferredSettled.scrollable && !isBottomAnchored && lastMediaAnchor !== null) {
            deferredPayload.mediaAnchor = lastMediaAnchor;
          }
          post(deferredPayload);
          post({
            type: "reflow_done",
            anchorOffset: lastAnchoredOffset,
            progress: deferredSettled.progress,
            scrollable: deferredSettled.scrollable
          });
        } else {
          post({ type: "reflow_done", anchorOffset: lastAnchoredOffset });
        }
        return;
      }
      if (pinBottom) {
        window.scrollTo({ top: nextMaxScroll, behavior: "auto" });
        lastScrollY = window.scrollY || 0;
      } else if (mediaAnchor) {
        restoreMediaAnchor(mediaAnchor, prevProgress);
      } else if (cfg.plainTextLength > 0) {
        scrollToUtf16Offset(anchor);
      } else {
        restoreMediaAnchor(null, prevProgress);
      }
      if (pendingDeferredLegacyRebaseFraction !== null && nextMaxScroll > 1) {
        var deferredRebaseFraction = pendingDeferredLegacyRebaseFraction;
        var deferredRebase = computeUtf16ProgressAtScrollFraction(deferredRebaseFraction);
        if (deferredRebase.scrollable) {
          pendingDeferredLegacyRebaseFraction = null;
          if (initialized) {
            var deferredRebaseMedia = captureMediaAnchorAtScrollFraction(deferredRebaseFraction);
            var deferredRebasePayload = {
              type: "initial_progress_settled",
              progress: deferredRebase.progress,
              scrollable: true
            };
            if (deferredRebaseMedia !== null) {
              deferredRebasePayload.mediaAnchor = deferredRebaseMedia;
            }
            post(deferredRebasePayload);
          }
        }
      }
      var postReflow = computeViewportReadingProgress(
        hasPinnedProgrammaticAnchor || hasPinnedMediaAnchor
          ? pinnedProgrammaticProgress
          : null
      );
      lastVisualProgress = postReflow.progress;
      lastReportedProgress = postReflow.progress;
      programmaticScrollGuardY = window.scrollY || 0;
      if (initialized) {
        if (
          activeSettledOffsetJump !== null &&
          (Math.abs(postReflow.progress - activeSettledOffsetJump.progress) > 0.000001 ||
            postReflow.scrollable !== activeSettledOffsetJump.scrollable)
        ) {
          activeSettledOffsetJump.progress = postReflow.progress;
          activeSettledOffsetJump.scrollable = postReflow.scrollable;
          post({
            type: "jump_settled",
            requestId: activeSettledOffsetJump.requestId,
            progress: postReflow.progress,
            scrollable: postReflow.scrollable
          });
        }
        post({
          type: "reflow_done",
          anchorOffset: anchor,
          progress: postReflow.progress,
          scrollable: postReflow.scrollable
        });
      } else {
        post({ type: "reflow_done", anchorOffset: anchor });
      }
    } finally {
      releaseReflowSoon();
    }
  }

  function fontFamilyCss(family) {
    if (family === "mono") return 'ui-monospace, "Roboto Mono", monospace';
    if (family === "sans") return '-apple-system, BlinkMacSystemFont, "Roboto", sans-serif';
    return 'Georgia, "Noto Serif", serif';
  }

  function renderBrokenMediaFallback(imgEl) {
    if (!imgEl || !imgEl.closest) return;
    var slot = imgEl.closest("[data-reader-media-slot]");
    if (!slot) return;
    var mediaId = slot.getAttribute("data-media-id") || "";
    if (!mediaId) return;
    var alt = (imgEl.getAttribute("alt") || "").trim() || "Image";
    if (slot.classList && slot.classList.contains("reader-inline-media")) {
      slot.classList.add("reader-inline-media-missing");
      while (slot.firstChild) slot.removeChild(slot.firstChild);
      var inlineBtn = document.createElement("button");
      inlineBtn.setAttribute("type", "button");
      inlineBtn.className = "reader-retry-btn";
      inlineBtn.setAttribute("data-retry-media-id", mediaId);
      inlineBtn.textContent = alt + " · Tap to retry";
      slot.appendChild(inlineBtn);
      return;
    }
    slot.classList.add("reader-media-placeholder");
    while (slot.firstChild) slot.removeChild(slot.firstChild);
    if (slot.getAttribute("data-suppress-caption") !== "true") {
      var titleEl = document.createElement("div");
      titleEl.className = "reader-media-title";
      titleEl.textContent = alt;
      slot.appendChild(titleEl);
    }
    var subEl = document.createElement("div");
    subEl.className = "reader-media-sub";
    subEl.textContent = "Image unavailable offline";
    var btn = document.createElement("button");
    btn.setAttribute("type", "button");
    btn.className = "reader-retry-btn";
    btn.setAttribute("data-retry-media-id", mediaId);
    btn.textContent = "Tap to retry";
    slot.appendChild(subEl);
    slot.appendChild(btn);
  }

  var B64_LOOKUP = (function() {
    var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    var table = new Int16Array(128);
    table.fill(-1);
    for (var i = 0; i < chars.length; i += 1) {
      table[chars.charCodeAt(i)] = i;
    }
    return table;
  })();

  function decodeBase64Bytes(b64) {
    var clean = b64.replace(/\\s+/g, "");
    if (clean.length === 0 || clean.length % 4 !== 0) return null;
    var pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
    var out = new Uint8Array((clean.length / 4) * 3 - pad);
    var outIdx = 0;
    for (var i = 0; i < clean.length; i += 4) {
      var c0 = clean.charCodeAt(i);
      var c1 = clean.charCodeAt(i + 1);
      var c2 = clean.charCodeAt(i + 2);
      var c3 = clean.charCodeAt(i + 3);
      var v0 = c0 < 128 ? B64_LOOKUP[c0] : -1;
      var v1 = c1 < 128 ? B64_LOOKUP[c1] : -1;
      var v2 = c2 === 61 ? 0 : c2 < 128 ? B64_LOOKUP[c2] : -1;
      var v3 = c3 === 61 ? 0 : c3 < 128 ? B64_LOOKUP[c3] : -1;
      if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return null;
      var triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
      if (outIdx < out.length) out[outIdx++] = (triple >>> 16) & 0xff;
      if (outIdx < out.length) out[outIdx++] = (triple >>> 8) & 0xff;
      if (outIdx < out.length) out[outIdx++] = triple & 0xff;
    }
    return out;
  }

  var MAX_PNG_VERIFY_INFLATED_BYTES = 16 * 1024 * 1024;
  var pngVerifyQueue = [];
  var pngVerifyActive = false;

  function cancelStreamReaderSafely(reader) {
    try {
      var canceled = reader.cancel();
      if (canceled && typeof canceled.catch === "function") {
        return canceled.catch(function() {});
      }
    } catch (_cancelErr) {
    }
    return Promise.resolve();
  }

  function runPngVerifyJob(targetImg) {
    if (!targetImg || !targetImg.isConnected) {
      return Promise.resolve();
    }
    var src = targetImg.getAttribute("src") || "";
    var prefix = "data:image/png;base64,";
    if (src.indexOf(prefix) !== 0) {
      return Promise.resolve();
    }
    var bytes = decodeBase64Bytes(src.slice(prefix.length));
    if (!bytes || bytes.length < 57) {
      renderBrokenMediaFallback(targetImg);
      return Promise.resolve();
    }
    var offset = 8;
    var width = 0;
    var height = 0;
    var bitDepth = 0;
    var colorType = 0;
    var interlace = 0;
    var idatChunks = [];
    var totalIdat = 0;
    var sawIhdr = false;
    var sawIend = false;
    while (offset + 12 <= bytes.length) {
      var len = ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
      if (offset + 12 + len > bytes.length) {
        renderBrokenMediaFallback(targetImg);
        return Promise.resolve();
      }
      var tag = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
      var dataStart = offset + 8;
      if (tag === "IHDR" && len === 13) {
        width = ((bytes[dataStart] << 24) | (bytes[dataStart + 1] << 16) | (bytes[dataStart + 2] << 8) | bytes[dataStart + 3]) >>> 0;
        height = ((bytes[dataStart + 4] << 24) | (bytes[dataStart + 5] << 16) | (bytes[dataStart + 6] << 8) | bytes[dataStart + 7]) >>> 0;
        bitDepth = bytes[dataStart + 8];
        colorType = bytes[dataStart + 9];
        interlace = bytes[dataStart + 12];
        sawIhdr = true;
      } else if (tag === "IDAT") {
        idatChunks.push(bytes.subarray(dataStart, dataStart + len));
        totalIdat += len;
      } else if (tag === "IEND") {
        sawIend = len === 0;
        break;
      }
      offset = dataStart + len + 4;
    }
    var validBitDepth = bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16;
    if (!sawIhdr || !sawIend || totalIdat < 6 || width === 0 || height === 0 || !validBitDepth || (interlace !== 0 && interlace !== 1)) {
      renderBrokenMediaFallback(targetImg);
      return Promise.resolve();
    }
    var channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
    if (channels === 0) {
      renderBrokenMediaFallback(targetImg);
      return Promise.resolve();
    }
    var expectedScanlineBytes = height * (1 + Math.ceil((width * channels * bitDepth) / 8));
    if (!Number.isFinite(expectedScanlineBytes) || expectedScanlineBytes <= 0) {
      renderBrokenMediaFallback(targetImg);
      return Promise.resolve();
    }
    if (expectedScanlineBytes > MAX_PNG_VERIFY_INFLATED_BYTES) {
      return Promise.resolve();
    }
    var merged = new Uint8Array(totalIdat);
    var cursor = 0;
    for (var j = 0; j < idatChunks.length; j += 1) {
      merged.set(idatChunks[j], cursor);
      cursor += idatChunks[j].length;
    }
    var reader;
    try {
      var stream = new Blob([merged]).stream().pipeThrough(new DecompressionStream("deflate"));
      if (!stream || typeof stream.getReader !== "function") {
        return Promise.resolve();
      }
      reader = stream.getReader();
    } catch (_err) {
      if (targetImg.isConnected) {
        renderBrokenMediaFallback(targetImg);
      }
      return Promise.resolve();
    }
    var totalBytes = 0;
    var maxAllowedBytes = interlace === 0 ? expectedScanlineBytes : MAX_PNG_VERIFY_INFLATED_BYTES;

    function pump() {
      if (!targetImg.isConnected) {
        return cancelStreamReaderSafely(reader);
      }
      return reader.read().then(function(step) {
        if (step.done) {
          if (!targetImg.isConnected) return;
          var validLength = interlace === 0 ? totalBytes === expectedScanlineBytes : totalBytes > 0;
          if (!validLength) {
            renderBrokenMediaFallback(targetImg);
          }
          return;
        }
        if (step.value && typeof step.value.byteLength === "number") {
          totalBytes += step.value.byteLength;
        }
        if (totalBytes > maxAllowedBytes) {
          if (targetImg.isConnected) {
            renderBrokenMediaFallback(targetImg);
          }
          return cancelStreamReaderSafely(reader);
        }
        return pump();
      });
    }

    return pump().catch(function() {
      if (targetImg.isConnected) {
        renderBrokenMediaFallback(targetImg);
      }
      return cancelStreamReaderSafely(reader);
    });
  }

  function drainPngVerifyQueue() {
    if (pngVerifyActive) return;
    while (pngVerifyQueue.length > 0) {
      var nextImg = pngVerifyQueue.shift();
      if (!nextImg || !nextImg.isConnected) continue;
      pngVerifyActive = true;
      var finish = function() {
        pngVerifyActive = false;
        drainPngVerifyQueue();
      };
      runPngVerifyJob(nextImg).then(finish, finish);
      return;
    }
  }

  function verifyPngDataUriIntegrity(targetImg) {
    if (typeof DecompressionStream !== "function" || typeof Blob !== "function") {
      return;
    }
    var src = targetImg.getAttribute("src") || "";
    if (src.indexOf("data:image/png;base64,") !== 0) return;
    pngVerifyQueue.push(targetImg);
    drainPngVerifyQueue();
  }

  function watchMediaImages(rootEl) {
    var scope = rootEl || prose;
    if (!scope) return;
    var imgs = scope.querySelectorAll("[data-reader-media-slot] img, img");
    var seen = [];
    for (var i = 0; i < imgs.length; i += 1) {
      var img = imgs[i];
      if (!img.closest || !img.closest("[data-reader-media-slot]")) continue;
      if (seen.indexOf(img) !== -1) continue;
      seen.push(img);
      if (typeof img.decode === "function") {
        (function(targetImg) {
          targetImg.decode().catch(function() {
            if (targetImg.isConnected && targetImg.naturalWidth === 0) {
              renderBrokenMediaFallback(targetImg);
            }
          });
        })(img);
      }
      verifyPngDataUriIntegrity(img);
    }
  }

  document.addEventListener("error", function(event) {
    var target = event.target;
    if (target && target.tagName === "IMG") {
      renderBrokenMediaFallback(target);
    }
  }, true);

  function emitCurrentSelection() {
    var resolved = resolveCurrentSelection();
    if (resolved) {
      post({
        type: "selection",
        startOffset: resolved.startOffset,
        endOffset: resolved.endOffset,
        exact: resolved.exact
      });
    } else {
      post({ type: "selection", startOffset: 0, endOffset: 0, exact: "" });
    }
  }

  var pendingRetryMediaIds = Object.create(null);

  function hasPendingRetryMedia() {
    for (var key in pendingRetryMediaIds) {
      if (pendingRetryMediaIds[key]) return true;
    }
    return false;
  }

  function replacePendingRetryMediaSlots(nextProseHtml) {
    if (!prose || !hasPendingRetryMedia()) return false;
    var temp = document.createElement("div");
    temp.innerHTML = nextProseHtml;
    var replacedAny = false;
    for (var mediaId in pendingRetryMediaIds) {
      if (!pendingRetryMediaIds[mediaId]) continue;
      var liveSlots = [];
      var allLive = prose.querySelectorAll("[data-reader-media-slot]");
      for (var i = 0; i < allLive.length; i += 1) {
        if (allLive[i].getAttribute("data-media-id") === mediaId) {
          liveSlots.push(allLive[i]);
        }
      }
      var freshSlots = [];
      var allFresh = temp.querySelectorAll("[data-reader-media-slot]");
      for (var j = 0; j < allFresh.length; j += 1) {
        if (allFresh[j].getAttribute("data-media-id") === mediaId) {
          freshSlots.push(allFresh[j]);
        }
      }
      var count = Math.min(liveSlots.length, freshSlots.length);
      for (var k = 0; k < count; k += 1) {
        var freshNode = freshSlots[k];
        liveSlots[k].replaceWith(freshNode);
        watchMediaImages(freshNode);
        replacedAny = true;
      }
      delete pendingRetryMediaIds[mediaId];
    }
    return replacedAny;
  }

  window.__almetiaReader = {
    applyUpdate: function(payload) {
      if (!payload || typeof payload !== "object") return;
      var hadSelectionBefore = hasNonCollapsedSelection();
      var proseHtmlChanged = false;
      applyReflowWithAnchor(function() {
        var root = document.documentElement;
        if (typeof payload.fontSize === "number") {
          root.style.setProperty("--reader-font-size", payload.fontSize + "px");
        }
        if (typeof payload.lineHeightMultiple === "number") {
          root.style.setProperty("--reader-line-height", String(payload.lineHeightMultiple));
        }
        if (typeof payload.fontFamily === "string") {
          root.style.setProperty("--reader-font-family", fontFamilyCss(payload.fontFamily));
        }
        if (typeof payload.horizontalMargin === "number") {
          root.style.setProperty("--reader-margin-x", payload.horizontalMargin + "px");
        }
        if (typeof payload.maxContentWidth === "number") {
          root.style.setProperty("--reader-max-width", payload.maxContentWidth + "px");
        }
        if (typeof payload.textColor === "string") {
          root.style.setProperty("--reader-text", payload.textColor);
        }
        if (typeof payload.mutedColor === "string") {
          root.style.setProperty("--reader-muted", payload.mutedColor);
        }
        if (typeof payload.backgroundColor === "string") {
          root.style.setProperty("--reader-bg", payload.backgroundColor);
        }
        if (typeof payload.surfaceColor === "string") {
          root.style.setProperty("--reader-surface", payload.surfaceColor);
        }
        if (typeof payload.borderColor === "string") {
          root.style.setProperty("--reader-border", payload.borderColor);
        }
        if (typeof payload.accentColor === "string") {
          root.style.setProperty("--reader-accent", payload.accentColor);
        }
        if (typeof payload.slotDimensionCss === "string") {
          var mediaCssEl = document.getElementById("reader-media-css");
          if (mediaCssEl && mediaCssEl.textContent !== payload.slotDimensionCss) {
            mediaCssEl.textContent = payload.slotDimensionCss;
          }
        }
        if (typeof payload.proseHtml === "string" && prose) {
          var incomingSig = typeof payload.proseHtmlSignature === "string" ? payload.proseHtmlSignature : "";
          var sameBySig = incomingSig.length > 0 && incomingSig === lastProseHtmlSignature;
          var sameByHtml = payload.proseHtml === lastRawProseHtml || payload.proseHtml === prose.innerHTML;
          if (!sameBySig && !sameByHtml) {
            prose.innerHTML = payload.proseHtml;
            lastRawProseHtml = payload.proseHtml;
            lastProseHtmlSignature = incomingSig;
            pendingRetryMediaIds = Object.create(null);
            proseHtmlChanged = true;
            watchMediaImages();
          } else if (hasPendingRetryMedia()) {
            replacePendingRetryMediaSlots(payload.proseHtml);
          }
        }
      });
      if (hadSelectionBefore || proseHtmlChanged) {
        emitCurrentSelection();
      }
    },
    jumpTo: function(request) {
      if (!request || typeof request !== "object") return;
      if (typeof request.requestId === "number" && request.requestId === lastHandledRequestId) {
        return;
      }
      if (scrollIdleTimer !== null) {
        clearTimeout(scrollIdleTimer);
        scrollIdleTimer = null;
        isScrolling = false;
      }
      if (typeof request.requestId === "number") {
        lastHandledRequestId = request.requestId;
      }
      hasAppliedInitialRestore = true;
      activeSettledOffsetJump = null;
      pinnedProgrammaticOffset = null;
      pinnedProgrammaticProgress = null;
      isBottomAnchored = false;
      reflowLock += 1;
      try {
        var isOffsetJump = false;
        var targetOffset = 0;
        var restoredRequestMedia = false;
        if (
          request.mediaAnchor &&
          typeof request.mediaAnchor.slotId === "string" &&
          request.mediaAnchor.slotId.length > 0 &&
          typeof request.mediaAnchor.fraction === "number" &&
          isFinite(request.mediaAnchor.fraction) &&
          !(typeof request.progress === "number" && request.progress >= 0.999999)
        ) {
          var normalizedRequestMedia = {
            slotId: request.mediaAnchor.slotId,
            fraction: Math.max(0, Math.min(1, request.mediaAnchor.fraction)),
            offsetFromAnchor:
              typeof request.mediaAnchor.offsetFromAnchor === "number" &&
              isFinite(request.mediaAnchor.offsetFromAnchor)
                ? Math.max(0, request.mediaAnchor.offsetFromAnchor)
                : 0
          };
          if (scrollToMediaAnchor(normalizedRequestMedia)) {
            restoredRequestMedia = true;
            lastMediaAnchor = normalizedRequestMedia;
            lastAnchoredOffset = captureTopVisibleOffset();
            pinnedProgrammaticOffset = null;
            if (
              typeof request.progress === "number" &&
              isFinite(request.progress) &&
              request.progress > 0.000001 &&
              request.progress < 0.999999
            ) {
              pinnedProgrammaticProgress = Math.max(0, Math.min(1, request.progress));
            }
          }
        }
        if (restoredRequestMedia) {
        } else if (typeof request.progress === "number" && isFinite(request.progress)) {
          scrollToReadingProgress(request.progress, request.progressUnit);
          lastMediaAnchor = isBottomAnchored ? null : captureTopVisibleMediaAnchor();
        } else if (typeof request.offset === "number" && isFinite(request.offset)) {
          isOffsetJump = true;
          targetOffset = Math.max(0, Math.floor(request.offset));
          lastAnchoredOffset = targetOffset;
          scrollToUtf16Offset(targetOffset);
          lastMediaAnchor = cfg.plainTextLength > 0 ? null : captureTopVisibleMediaAnchor();
        } else {
          lastMediaAnchor = captureTopVisibleMediaAnchor();
        }
        var settled = computeViewportReadingProgress(pinnedProgrammaticProgress);
        var isLegacyScrollJump =
          typeof request.progress === "number" &&
          isFinite(request.progress) &&
          request.progressUnit === "scroll";
        if (isLegacyScrollJump && settled.scrollable) {
          pendingDeferredLegacyRestoreFraction = null;
          pendingDeferredLegacyRebaseFraction = null;
          pinConvertedLegacyProgress(settled);
        } else {
          if (pendingDeferredLegacyRestoreFraction !== null) {
            pendingDeferredLegacyRebaseFraction = pendingDeferredLegacyRestoreFraction;
            pendingDeferredLegacyRestoreFraction = null;
          }
          if (pendingDeferredLegacyRebaseFraction !== null && settled.scrollable) {
            var jumpRebaseFraction = pendingDeferredLegacyRebaseFraction;
            var jumpRebased = computeUtf16ProgressAtScrollFraction(jumpRebaseFraction);
            if (jumpRebased.scrollable) {
              pendingDeferredLegacyRebaseFraction = null;
              var jumpRebaseMedia = captureMediaAnchorAtScrollFraction(jumpRebaseFraction);
              var jumpRebasePayload = {
                type: "initial_progress_settled",
                progress: jumpRebased.progress,
                scrollable: true
              };
              if (jumpRebaseMedia !== null) {
                jumpRebasePayload.mediaAnchor = jumpRebaseMedia;
              }
              post(jumpRebasePayload);
            }
          }
        }
        lastVisualProgress = settled.progress;
        lastReportedProgress = settled.progress;
        programmaticScrollGuardY = window.scrollY || 0;
        if (isOffsetJump && typeof request.requestId === "number" && request.requestId >= 1) {
          activeSettledOffsetJump = {
            requestId: Math.floor(request.requestId),
            offset: targetOffset,
            progress: settled.progress,
            scrollable: settled.scrollable
          };
        }
        if (typeof request.requestId === "number" && request.requestId >= 1) {
          var jumpSettledPayload = {
            type: "jump_settled",
            requestId: Math.floor(request.requestId),
            progress: settled.progress,
            scrollable: settled.scrollable
          };
          if (isLegacyScrollJump && settled.scrollable && !isBottomAnchored && lastMediaAnchor !== null) {
            jumpSettledPayload.mediaAnchor = lastMediaAnchor;
          }
          post(jumpSettledPayload);
        }
      } finally {
        releaseReflowSoon();
      }
    }
  };

  document.addEventListener("pointerdown", function() {
    hadSelectionAtPointerDown = hasNonCollapsedSelection();
  }, true);

  document.addEventListener("touchstart", function() {
    hadSelectionAtPointerDown = hasNonCollapsedSelection();
  }, { capture: true, passive: true });

  document.addEventListener("selectionchange", function() {
    if (reflowLock > 0) return;
    emitCurrentSelection();
  });

  document.addEventListener("click", function(event) {
    var target = event.target;
    if (target && target.closest) {
      var link = target.closest("a");
      if (link) {
        event.preventDefault();
      }
    }
    var activeSel = hasNonCollapsedSelection();
    var dismissedSel = hadSelectionAtPointerDown;
    hadSelectionAtPointerDown = false;
    if (activeSel || dismissedSel || isScrolling) {
      return;
    }
    if (target && target.closest) {
      var retryEl = target.closest("[data-retry-media-id]");
      if (retryEl) {
        var mediaId = retryEl.getAttribute("data-retry-media-id");
        if (mediaId) {
          event.stopPropagation();
          pendingRetryMediaIds[mediaId] = true;
          post({ type: "retry_media", mediaId: mediaId });
          return;
        }
      }
      var hlEl = target.closest("mark[data-highlight-id]");
      if (hlEl) {
        var hlId = hlEl.getAttribute("data-highlight-id");
        var hlStart = parseInt(hlEl.getAttribute("data-highlight-start") || "0", 10);
        var hlEnd = parseInt(hlEl.getAttribute("data-highlight-end") || "0", 10);
        if (hlId && hlEnd > hlStart) {
          event.stopPropagation();
          post({
            type: "highlight_tap",
            highlightId: hlId,
            startOffset: hlStart,
            endOffset: hlEnd
          });
          return;
        }
      }
    }
    post({
      type: "background_tap",
      x: typeof event.clientX === "number" ? event.clientX : 0,
      y: typeof event.clientY === "number" ? event.clientY : 0
    });
  }, false);

  window.addEventListener("resize", function() {
    applyReflowWithAnchor(function() {}, { useCachedAnchor: true });
  });

  window.addEventListener("scroll", function() {
    if (reflowLock > 0 || !initialized) {
      return;
    }
    var curY = window.scrollY || 0;
    if (
      programmaticScrollGuardY !== null &&
      Math.abs(curY - programmaticScrollGuardY) <= 1.5
    ) {
      lastScrollY = curY;
      return;
    }
    programmaticScrollGuardY = null;
    isScrolling = true;
    activeSettledOffsetJump = null;
    pinnedProgrammaticOffset = null;
    pinnedProgrammaticProgress = null;
    if (scrollIdleTimer !== null) {
      clearTimeout(scrollIdleTimer);
    }
    var curMaxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    if (
      curMaxScroll > 1 &&
      (pendingDeferredLegacyRestoreFraction !== null ||
        pendingDeferredLegacyRebaseFraction !== null)
    ) {
      var scrollRebaseFraction =
        pendingDeferredLegacyRebaseFraction !== null
          ? pendingDeferredLegacyRebaseFraction
          : pendingDeferredLegacyRestoreFraction;
      pendingDeferredLegacyRestoreFraction = null;
      pendingDeferredLegacyRebaseFraction = null;
      var scrollRebased = computeUtf16ProgressAtScrollFraction(scrollRebaseFraction);
      if (scrollRebased.scrollable) {
        var scrollRebaseMedia = captureMediaAnchorAtScrollFraction(scrollRebaseFraction);
        var scrollRebasePayload = {
          type: "initial_progress_settled",
          progress: scrollRebased.progress,
          scrollable: true
        };
        if (scrollRebaseMedia !== null) {
          scrollRebasePayload.mediaAnchor = scrollRebaseMedia;
        }
        post(scrollRebasePayload);
      }
    }
    isBottomAnchored = curMaxScroll > 1 && curY >= curMaxScroll - 2;
    var direction = curY < lastScrollY ? "backward" : "forward";
    lastScrollDirection = direction;
    lastScrollY = curY;
    lastAnchoredOffset = captureTopVisibleOffset();
    lastMediaAnchor = captureTopVisibleMediaAnchor();
    var measured = computeViewportReadingProgress();
    lastVisualProgress = measured.progress;
    scrollIdleTimer = setTimeout(function() {
      isScrolling = false;
      if (reflowLock > 0 || !initialized) {
        return;
      }
      var settledY = window.scrollY || 0;
      var settledMaxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      isBottomAnchored = settledMaxScroll > 1 && settledY >= settledMaxScroll - 2;
      var settled = computeViewportReadingProgress();
      lastVisualProgress = settled.progress;
      if (settled.scrollable && settled.progress !== lastReportedProgress) {
        lastReportedProgress = settled.progress;
        post({
          type: "scroll_progress",
          progress: settled.progress,
          direction: lastScrollDirection,
          scrollable: settled.scrollable
        });
      }
    }, 140);
    if (Math.abs(measured.progress - lastReportedProgress) >= 0.002 || measured.progress === 0 || measured.progress === 1) {
      lastReportedProgress = measured.progress;
      post({
        type: "scroll_progress",
        progress: measured.progress,
        direction: direction,
        scrollable: measured.scrollable
      });
    }
  }, { passive: true });

  function finishBoot() {
    if (initialized) {
      return;
    }
    var initialSettled = null;
    var initialSettledMediaAnchor = null;
    if (!hasAppliedInitialRestore && cfg.initialProgress > 0) {
      hasAppliedInitialRestore = true;
      reflowLock += 1;
      try {
        scrollToReadingProgress(cfg.initialProgress, cfg.initialProgressUnit);
        lastMediaAnchor = isBottomAnchored ? null : captureTopVisibleMediaAnchor();
        initialSettled = computeViewportReadingProgress(pinnedProgrammaticProgress);
        if (!initialSettled.scrollable && cfg.initialProgressUnit === "scroll") {
          pendingDeferredLegacyRestoreFraction = cfg.initialProgress;
        } else if (cfg.initialProgressUnit === "scroll") {
          pinConvertedLegacyProgress(initialSettled);
          if (initialSettled.scrollable && !isBottomAnchored && lastMediaAnchor !== null) {
            initialSettledMediaAnchor = lastMediaAnchor;
          }
        }
        lastVisualProgress = initialSettled.progress;
        lastReportedProgress = initialSettled.progress;
        programmaticScrollGuardY = window.scrollY || 0;
      } finally {
        releaseReflowSoon();
      }
    } else if (!hasAppliedInitialRestore && cfg.legacySavedProgress > 0) {
      initialSettled = computeUtf16ProgressAtScrollFraction(cfg.legacySavedProgress);
      if (!initialSettled.scrollable) {
        pendingDeferredLegacyRebaseFraction = cfg.legacySavedProgress;
      } else {
        initialSettledMediaAnchor = captureMediaAnchorAtScrollFraction(cfg.legacySavedProgress);
      }
      lastAnchoredOffset = captureTopVisibleOffset();
      lastMediaAnchor = captureTopVisibleMediaAnchor();
      lastVisualProgress = computeViewportReadingProgress().progress;
    } else if (!hasAppliedInitialRestore) {
      lastAnchoredOffset = captureTopVisibleOffset();
      lastMediaAnchor = captureTopVisibleMediaAnchor();
      lastVisualProgress = computeViewportReadingProgress().progress;
    }
    watchMediaImages();
    initialized = true;
    if (initialSettled !== null) {
      var readyPayload = {
        type: "ready",
        progress: initialSettled.progress,
        scrollable: initialSettled.scrollable
      };
      if (initialSettledMediaAnchor !== null) {
        readyPayload.mediaAnchor = initialSettledMediaAnchor;
      }
      post(readyPayload);
    } else {
      post({ type: "ready" });
    }
  }

  if (document.readyState === "complete") {
    finishBoot();
  } else {
    window.addEventListener("load", finishBoot, { once: true });
    finishBoot();
  }
})();
`;

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><meta http-equiv="Content-Security-Policy" content="${csp}"><style nonce="${nonce}">${css}</style><style id="reader-media-css" nonce="${nonce}">${slotDimensionCss}</style></head><body><article id="reader-prose">${proseHtml}</article><script nonce="${nonce}">${inlineScript}</script></body></html>`;

  return { html, nonce };
}

function isDomElement(node: Node): node is Element {
  return (
    node.nodeType === 1 &&
    "getAttribute" in node &&
    typeof node.getAttribute === "function" &&
    "hasAttribute" in node &&
    typeof node.hasAttribute === "function"
  );
}

function readAtomicLengthDom(node: Element): number | null {
  const raw = node.getAttribute("data-reader-atomic-length");
  if (raw === null) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function findEnclosingBlockDom(proseRoot: Element, node: Node): Element | null {
  let cur: Node | null = node;
  while (cur !== null && cur !== proseRoot) {
    if (isDomElement(cur) && cur.hasAttribute("data-reader-block-id")) {
      return cur;
    }
    cur = cur.parentNode;
  }
  return null;
}

function measureLocalOffsetDom(
  blockEl: Element,
  container: Node,
  offset: number,
  edge: "start" | "end",
): number | null {
  if (!blockEl.contains(container)) {
    return null;
  }
  let total = 0;
  const walk = (node: Node): number | null => {
    if (isDomElement(node)) {
      if (node.getAttribute("data-reader-non-text") === "true") {
        if (node === container || node.contains(container)) {
          return total;
        }
        return null;
      }
      const atomicLen = readAtomicLengthDom(node);
      if (atomicLen !== null) {
        if (node === container) {
          return offset <= 0 ? total : total + atomicLen;
        }
        if (node.contains(container)) {
          return edge === "start" ? total : total + atomicLen;
        }
        total += atomicLen;
        return null;
      }
      const children = node.childNodes;
      if (node === container) {
        const clamped = Math.max(0, Math.min(offset, children.length));
        for (let i = 0; i < clamped; i += 1) {
          const child = children[i];
          if (child !== undefined) {
            walk(child);
          }
        }
        return total;
      }
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        if (child !== undefined) {
          const found = walk(child);
          if (found !== null) {
            return found;
          }
        }
      }
      return null;
    }
    if (node.nodeType === 3) {
      const len = node.textContent?.length ?? 0;
      if (node === container) {
        return total + Math.max(0, Math.min(offset, len));
      }
      total += len;
      return null;
    }
    return null;
  };
  return walk(blockEl);
}

export interface ReaderWebViewUpdatePayload {
  readonly fontSize: number;
  readonly lineHeightMultiple: number;
  readonly fontFamily: ReaderPreferences["fontFamily"];
  readonly horizontalMargin: number;
  readonly maxContentWidth: number;
  readonly textColor: string;
  readonly mutedColor: string;
  readonly backgroundColor: string;
  readonly surfaceColor: string;
  readonly borderColor: string;
  readonly accentColor: string;
  readonly proseHtml?: string | undefined;
  readonly proseHtmlSignature?: string | undefined;
  readonly slotDimensionCss?: string | undefined;
}

export function buildReaderWebViewUpdateScript(
  payload: ReaderWebViewUpdatePayload,
): string {
  const enrichedPayload =
    payload.proseHtml !== undefined && payload.proseHtmlSignature === undefined
      ? {
          ...payload,
          proseHtmlSignature: hashProseSignature(payload.proseHtml),
        }
      : payload;
  return `(function(){if(window.__almetiaReader&&typeof window.__almetiaReader.applyUpdate==="function"){window.__almetiaReader.applyUpdate(${escapeScriptJson(enrichedPayload)});}})();true;`;
}

export function buildReaderWebViewJumpScript(
  request: NativeScrollJumpRequest,
): string {
  return `(function(){if(window.__almetiaReader&&typeof window.__almetiaReader.jumpTo==="function"){window.__almetiaReader.jumpTo(${escapeScriptJson(request)});}})();true;`;
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export async function loadBoundedWebViewMediaDataUris(
  media: readonly NativeReaderMediaSlotProp[],
  readMediaAsDataUri: (
    localPath: string,
    options?: ReadWebViewMediaOptions,
  ) => Promise<string | null>,
  maxTotalBytesOrOptions:
    | number
    | LoadBoundedWebViewMediaOptions = MAX_WEBVIEW_TOTAL_MEDIA_DATA_URI_BYTES,
): Promise<ReadonlyMap<string, string>> {
  const maxTotalBytes =
    typeof maxTotalBytesOrOptions === "number"
      ? maxTotalBytesOrOptions
      : (maxTotalBytesOrOptions.maxTotalBytes ??
        MAX_WEBVIEW_TOTAL_MEDIA_DATA_URI_BYTES);
  const concurrency =
    typeof maxTotalBytesOrOptions === "number"
      ? DEFAULT_WEBVIEW_MEDIA_LOAD_CONCURRENCY
      : Math.max(
          1,
          Math.floor(
            maxTotalBytesOrOptions.concurrency ??
              DEFAULT_WEBVIEW_MEDIA_LOAD_CONCURRENCY,
          ),
        );
  const signal =
    typeof maxTotalBytesOrOptions === "number"
      ? undefined
      : maxTotalBytesOrOptions.signal;

  const result = new Map<string, string>();
  const maxTotalChars = Math.max(0, Math.ceil((maxTotalBytes * 4) / 3));
  if (
    maxTotalChars < MIN_SAFE_WEBVIEW_DATA_URI_CHARS ||
    isSignalAborted(signal)
  ) {
    return result;
  }

  const uniqueCached: {
    readonly mediaId: string;
    readonly localPath: string;
  }[] = [];
  const seen = new Set<string>();
  for (const item of media) {
    if (
      item.state !== "cached" ||
      item.localPath === null ||
      item.localPath.length === 0 ||
      seen.has(item.mediaId)
    ) {
      continue;
    }
    seen.add(item.mediaId);
    uniqueCached.push({ mediaId: item.mediaId, localPath: item.localPath });
  }
  if (uniqueCached.length === 0) {
    return result;
  }

  let nextIndex = 0;
  let totalEncodedChars = 0;
  let budgetExhausted = false;

  const runWorker = async (): Promise<void> => {
    while (!budgetExhausted && !isSignalAborted(signal)) {
      const remainingChars = maxTotalChars - totalEncodedChars;
      if (remainingChars < MIN_SAFE_WEBVIEW_DATA_URI_CHARS) {
        budgetExhausted = true;
        return;
      }
      const currentIndex = nextIndex;
      if (currentIndex >= uniqueCached.length) {
        return;
      }
      nextIndex += 1;
      const entry = uniqueCached[currentIndex];
      if (entry === undefined) {
        return;
      }
      const remainingRawBytes = Math.min(
        MAX_WEBVIEW_MEDIA_DATA_URI_BYTES,
        Math.max(1, Math.floor((remainingChars * 3) / 4)),
      );
      let dataUri: string | null;
      try {
        dataUri = await readMediaAsDataUri(entry.localPath, {
          maxBytes: remainingRawBytes,
          signal,
        });
      } catch {
        continue;
      }
      if (isSignalAborted(signal) || budgetExhausted) {
        return;
      }
      if (dataUri === null || !isSafeWebViewDataImageUri(dataUri)) {
        continue;
      }
      if (totalEncodedChars + dataUri.length > maxTotalChars) {
        budgetExhausted = true;
        return;
      }
      totalEncodedChars += dataUri.length;
      result.set(entry.mediaId, dataUri);
      if (maxTotalChars - totalEncodedChars < MIN_SAFE_WEBVIEW_DATA_URI_CHARS) {
        budgetExhausted = true;
        return;
      }
    }
  };

  const workerCount = Math.min(concurrency, uniqueCached.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return result;
}

export function resolveWebViewRangeOffsets(
  proseRoot: Element,
  range: Range,
  blocks: readonly ReaderBlock[],
): NativeSelectionPayload | null {
  if (range.collapsed) {
    return null;
  }
  const blocksById = new Map(blocks.map((block) => [block.id, block]));
  const resolvePoint = (
    node: Node,
    offset: number,
    edge: "start" | "end",
  ): number | null => {
    if (!proseRoot.contains(node)) return null;
    const blockEl = findEnclosingBlockDom(proseRoot, node);
    if (blockEl === null) return null;
    const blockId = blockEl.getAttribute("data-reader-block-id");
    if (blockId === null) return null;
    const block = blocksById.get(blockId);
    if (block === undefined) return null;
    const local = measureLocalOffsetDom(blockEl, node, offset, edge);
    if (local === null) return null;
    return block.startOffset + Math.min(local, block.text.length);
  };
  const startOffset = resolvePoint(
    range.startContainer,
    range.startOffset,
    "start",
  );
  const endOffset = resolvePoint(range.endContainer, range.endOffset, "end");
  if (startOffset === null || endOffset === null || endOffset <= startOffset) {
    return null;
  }
  const pieces: string[] = [];
  let prevEnd: number | null = null;
  for (const block of blocks) {
    if (block.endOffset <= startOffset || block.startOffset >= endOffset) {
      continue;
    }
    if (prevEnd !== null && block.startOffset > prevEnd) {
      pieces.push("\n".repeat(block.startOffset - prevEnd));
    }
    const localStart = Math.max(0, startOffset - block.startOffset);
    const localEnd = Math.min(block.text.length, endOffset - block.startOffset);
    pieces.push(block.text.slice(localStart, localEnd));
    prevEnd = block.endOffset;
  }
  const exact = pieces.join("");
  if (exact.length === 0) {
    return null;
  }
  return { startOffset, endOffset, exact };
}
