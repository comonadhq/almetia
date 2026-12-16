import { z } from "zod";
import { type HighlightAnchor, HighlightAnchorSchema } from "./highlights";
import { parseMediaRef } from "./media";
import type { Result } from "./result";

export const ReaderBlockKindSchema = z.enum([
  "heading",
  "paragraph",
  "blockquote",
  "list_item",
  "code",
  "math",
]);
export type ReaderBlockKind = z.infer<typeof ReaderBlockKindSchema>;

export interface ReaderInlineStyleSpan {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly bold?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly strike?: boolean | undefined;
  readonly code?: boolean | undefined;
  readonly sup?: boolean | undefined;
  readonly sub?: boolean | undefined;
  readonly math?: string | undefined;
  readonly href?: string | undefined;
}

export interface ReaderBlock {
  readonly id: string;
  readonly kind: ReaderBlockKind;
  readonly level?: number;
  readonly ordered?: boolean;
  readonly orderIndex?: number;
  readonly language?: string;
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly inlineSpans?: readonly ReaderInlineStyleSpan[] | undefined;
}

export interface ReaderMediaSlot {
  readonly id: string;
  readonly mediaId: string;
  readonly alt: string;
  readonly anchorOffset: number;
  readonly blockId: string | null;
  readonly afterBlockIndex: number;
  readonly placement: "block" | "inline";
}

export type ReaderBlockMediaSegment =
  | {
      readonly kind: "text";
      readonly startOffset: number;
      readonly endOffset: number;
      readonly text: string;
    }
  | {
      readonly kind: "media";
      readonly slot: ReaderMediaSlot;
      readonly startOffset: number;
      readonly endOffset: number;
    };

export interface AttachmentOffsetMap {
  readonly plainTextLength: number;
  readonly nativeTextLength: number;
  readonly plainOffsetToNative: (plainOffset: number) => number;
  readonly nativeOffsetToPlain: (nativeOffset: number) => number;
  readonly nativeRangeToPlainRange: (
    nativeStart: number,
    nativeEnd: number,
  ) => { readonly startOffset: number; readonly endOffset: number };
}

export interface ReaderProjection {
  readonly plainText: string;
  readonly blocks: readonly ReaderBlock[];
  readonly media: readonly ReaderMediaSlot[];
}

export interface ReaderTextMatch {
  readonly index: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly text: string;
}

export interface ReaderTocItem {
  readonly id: string;
  readonly text: string;
  readonly level: number;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface ResolveHighlightAnchorOptions {
  readonly requireUnambiguous?: boolean;
}

export type ResolvedHighlightAnchor =
  | {
      readonly status: "exact";
      readonly startOffset: number;
      readonly endOffset: number;
      readonly exact: string;
    }
  | {
      readonly status: "reanchored";
      readonly startOffset: number;
      readonly endOffset: number;
      readonly exact: string;
      readonly score: number;
    }
  | {
      readonly status: "unanchored";
      readonly exact: string;
    };

export const ReadingProgressUnitSchema = z.enum(["scroll", "utf16"]);
export type ReadingProgressUnit = z.infer<typeof ReadingProgressUnitSchema>;

export function readReadingProgressUnitFromMetadata(
  metadata: unknown,
): ReadingProgressUnit {
  if (
    metadata !== null &&
    typeof metadata === "object" &&
    !Array.isArray(metadata)
  ) {
    const parsed = ReadingProgressUnitSchema.safeParse(
      Reflect.get(metadata, "readingProgressUnit"),
    );
    if (parsed.success) {
      return parsed.data;
    }
  }
  return "scroll";
}

export const DocumentProgressUpdateInputSchema = z.strictObject({
  documentId: z.uuid(),
  readingProgress: z.number().finite().min(0).max(1),
  readingProgressUnit: ReadingProgressUnitSchema.optional(),
});
export type DocumentProgressUpdateInput = z.infer<
  typeof DocumentProgressUpdateInputSchema
>;

export const DEFAULT_ANCHOR_CONTEXT_LENGTH = 48;

interface RawLocalMediaAnchor {
  readonly mediaId: string;
  readonly alt: string;
  readonly localOffset: number;
}

interface RawStandaloneMediaEntry {
  readonly mediaId: string;
  readonly alt: string;
  readonly afterRawBlockIndex: number;
}

interface RawBlock {
  readonly kind: ReaderBlockKind;
  readonly level?: number;
  readonly ordered?: boolean;
  readonly orderIndex?: number;
  readonly language?: string;
  readonly text: string;
  readonly inlineSpans?: readonly ReaderInlineStyleSpan[] | undefined;
  readonly mediaAnchors?: readonly RawLocalMediaAnchor[] | undefined;
  readonly mediaPlacement?: "block" | "inline" | undefined;
}

interface InlineCharMeta {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly strike: boolean;
  readonly code: boolean;
  readonly sup: boolean;
  readonly sub: boolean;
  readonly math: string | null;
  readonly mathId: number | null;
  readonly href: string | null;
  readonly origStart?: number | undefined;
  readonly origEnd?: number | undefined;
}

type PendingMediaRef =
  | {
      readonly kind: "start";
      readonly tokenId: number;
      readonly mediaId: string;
    }
  | {
      readonly kind: "end";
      readonly tokenId: number;
    };

interface InlineProjectionState {
  readonly text: string;
  readonly meta: readonly InlineCharMeta[];
  readonly gaps: readonly (readonly PendingMediaRef[])[];
}

const EMPTY_INLINE_META: InlineCharMeta = {
  bold: false,
  italic: false,
  strike: false,
  code: false,
  sup: false,
  sub: false,
  math: null,
  mathId: null,
  href: null,
};

const EMPTY_MEDIA_GAP: readonly PendingMediaRef[] = [];

const READER_ALMETIA_URI_RE =
  /^almetia:\/\/(document|highlight|note)\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})(?:\?rel=(backlink|supports|contradicts))?$/;

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function extractMarkdownLinkDestination(
  source: string,
  openParenIdx: number,
): string {
  let i = openParenIdx + 1;
  while (i < source.length && (source[i] === " " || source[i] === "\t")) {
    i += 1;
  }
  if (i >= source.length) {
    return "";
  }
  if (source[i] === "<") {
    let j = i + 1;
    let out = "";
    while (j < source.length) {
      const ch = source[j];
      if (ch === "\\" && j + 1 < source.length && source[j + 1] !== "\n") {
        out += source[j + 1] ?? "";
        j += 2;
        continue;
      }
      if (ch === ">") {
        return out.trim();
      }
      if (ch === "\n") {
        return "";
      }
      out += ch ?? "";
      j += 1;
    }
    return "";
  }
  let j = i;
  let parenDepth = 0;
  let out = "";
  while (j < source.length) {
    const ch = source[j];
    if (ch === "\\" && j + 1 < source.length && source[j + 1] !== "\n") {
      out += source[j + 1] ?? "";
      j += 2;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\n") {
      break;
    }
    if (ch === "(") {
      parenDepth += 1;
      out += ch;
      j += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth === 0) {
        break;
      }
      parenDepth -= 1;
      out += ch;
      j += 1;
      continue;
    }
    out += ch ?? "";
    j += 1;
  }
  return out.trim();
}

function sanitizeReaderLinkHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    hasControlCharacters(trimmed) ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    trimmed.startsWith("\\\\")
  ) {
    return null;
  }
  if (READER_ALMETIA_URI_RE.test(trimmed)) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.hostname.length > 0 ? trimmed : null;
    }
    if (parsed.protocol === "mailto:") {
      return trimmed.slice("mailto:".length).trim().length > 0 ? trimmed : null;
    }
    return null;
  } catch {
    return null;
  }
}

function fillMeta(length: number, entry: InlineCharMeta): InlineCharMeta[] {
  return Array.from({ length }, () => entry);
}

function mergeMeta(
  base: InlineCharMeta,
  patch: Partial<InlineCharMeta>,
): InlineCharMeta {
  return {
    bold: base.bold || (patch.bold ?? false),
    italic: base.italic || (patch.italic ?? false),
    strike: base.strike || (patch.strike ?? false),
    code: base.code || (patch.code ?? false),
    sup: base.sup || (patch.sup ?? false),
    sub: base.sub || (patch.sub ?? false),
    math: base.math ?? patch.math ?? null,
    mathId: base.mathId ?? patch.mathId ?? null,
    href: base.href ?? patch.href ?? null,
    ...(base.origStart !== undefined ? { origStart: base.origStart } : {}),
    ...(base.origEnd !== undefined ? { origEnd: base.origEnd } : {}),
  };
}

function wrapMetaBounds(
  slice: readonly InlineCharMeta[],
  outerStart: number | undefined,
  outerEnd: number | undefined,
): InlineCharMeta[] {
  if (
    slice.length === 0 ||
    (outerStart === undefined && outerEnd === undefined)
  ) {
    return [...slice];
  }
  const out = [...slice];
  const first = out[0];
  if (first !== undefined && outerStart !== undefined) {
    out[0] = {
      ...first,
      origStart:
        first.origStart === undefined
          ? outerStart
          : Math.min(first.origStart, outerStart),
    };
  }
  const lastIndex = out.length - 1;
  const last = out[lastIndex];
  if (last !== undefined && outerEnd !== undefined) {
    out[lastIndex] = {
      ...last,
      origEnd:
        last.origEnd === undefined
          ? outerEnd
          : Math.max(last.origEnd, outerEnd),
    };
  }
  return out;
}

function overlayMeta(
  slice: readonly InlineCharMeta[],
  patch: Partial<InlineCharMeta>,
): InlineCharMeta[] {
  return slice.map((item) => mergeMeta(item, patch));
}

function hasAnyInlineStyle(entry: InlineCharMeta): boolean {
  return (
    entry.bold ||
    entry.italic ||
    entry.strike ||
    entry.code ||
    entry.sup ||
    entry.sub ||
    entry.math !== null ||
    entry.href !== null
  );
}

function inlineMetaEqual(a: InlineCharMeta, b: InlineCharMeta): boolean {
  return (
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.strike === b.strike &&
    a.code === b.code &&
    a.sup === b.sup &&
    a.sub === b.sub &&
    a.math === b.math &&
    a.mathId === b.mathId &&
    a.href === b.href
  );
}

function emptyGaps(textLength: number): (readonly PendingMediaRef[])[] {
  return Array.from({ length: textLength + 1 }, () => EMPTY_MEDIA_GAP);
}

function appendGapItems(
  target: PendingMediaRef[],
  items: readonly PendingMediaRef[] | undefined,
): void {
  if (items === undefined || items.length === 0) return;
  for (const item of items) {
    target.push(item);
  }
}

function applyRegexWithMeta(
  state: InlineProjectionState,
  regex: RegExp,
  replacer: (
    match: RegExpExecArray,
    matchMeta: readonly InlineCharMeta[],
    matchGaps: readonly (readonly PendingMediaRef[])[],
  ) => {
    readonly text: string;
    readonly meta: readonly InlineCharMeta[];
    readonly gaps?: readonly (readonly PendingMediaRef[])[];
  },
): InlineProjectionState {
  const flags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
  const re = new RegExp(regex.source, flags);
  let match = re.exec(state.text);
  if (match === null) {
    return state;
  }
  const textParts: string[] = [];
  const outMeta: InlineCharMeta[] = [];
  const outGaps: PendingMediaRef[][] = [
    [...(state.gaps[0] ?? EMPTY_MEDIA_GAP)],
  ];
  let cursor = 0;

  const ensureGapAt = (index: number): PendingMediaRef[] => {
    while (outGaps.length <= index) {
      outGaps.push([]);
    }
    return outGaps[index] ?? [];
  };

  while (match !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (start > cursor) {
      textParts.push(state.text.slice(cursor, start));
      for (let i = cursor; i < start; i += 1) {
        outMeta.push(state.meta[i] ?? EMPTY_INLINE_META);
        outGaps.push([...(state.gaps[i + 1] ?? EMPTY_MEDIA_GAP)]);
      }
    }
    const matchStartOut = outMeta.length;
    const matchGaps: (readonly PendingMediaRef[])[] = state.gaps.slice(
      start,
      end + 1,
    );
    matchGaps[0] = EMPTY_MEDIA_GAP;
    if (end > start) {
      matchGaps[end - start] = EMPTY_MEDIA_GAP;
    }
    const replaced = replacer(match, state.meta.slice(start, end), matchGaps);
    if (replaced.gaps !== undefined) {
      appendGapItems(ensureGapAt(matchStartOut), replaced.gaps[0]);
      textParts.push(replaced.text);
      for (let k = 0; k < replaced.meta.length; k += 1) {
        outMeta.push(replaced.meta[k] ?? EMPTY_INLINE_META);
        outGaps.push([...(replaced.gaps[k + 1] ?? EMPTY_MEDIA_GAP)]);
      }
    } else {
      for (let g = start + 1; g < end; g += 1) {
        appendGapItems(ensureGapAt(matchStartOut), state.gaps[g]);
      }
      textParts.push(replaced.text);
      for (const entry of replaced.meta) {
        outMeta.push(entry);
        outGaps.push([]);
      }
    }
    if (end > start) {
      appendGapItems(ensureGapAt(outMeta.length), state.gaps[end]);
    }
    cursor = end;
    if (match[0].length === 0) {
      re.lastIndex += 1;
    }
    match = re.exec(state.text);
  }

  if (cursor < state.text.length) {
    textParts.push(state.text.slice(cursor));
    for (let i = cursor; i < state.text.length; i += 1) {
      outMeta.push(state.meta[i] ?? EMPTY_INLINE_META);
      outGaps.push([...(state.gaps[i + 1] ?? EMPTY_MEDIA_GAP)]);
    }
  }

  return { text: textParts.join(""), meta: outMeta, gaps: outGaps };
}

function buildLocalInlineSpans(
  meta: readonly InlineCharMeta[],
): readonly ReaderInlineStyleSpan[] {
  const spans: ReaderInlineStyleSpan[] = [];
  let i = 0;
  while (i < meta.length) {
    const entry = meta[i] ?? EMPTY_INLINE_META;
    if (!hasAnyInlineStyle(entry)) {
      i += 1;
      continue;
    }
    let j = i + 1;
    while (
      j < meta.length &&
      inlineMetaEqual(entry, meta[j] ?? EMPTY_INLINE_META)
    ) {
      j += 1;
    }
    spans.push({
      startOffset: i,
      endOffset: j,
      ...(entry.bold ? { bold: true } : {}),
      ...(entry.italic ? { italic: true } : {}),
      ...(entry.strike ? { strike: true } : {}),
      ...(entry.code ? { code: true } : {}),
      ...(entry.sup ? { sup: true } : {}),
      ...(entry.sub ? { sub: true } : {}),
      ...(entry.math !== null ? { math: entry.math } : {}),
      ...(entry.href !== null ? { href: entry.href } : {}),
    });
    i = j;
  }
  return spans;
}

function restoreLiteralsInString(
  value: string,
  marker: string,
  literals: readonly { readonly text: string }[],
): string {
  if (literals.length === 0 || !value.includes(marker)) {
    return value;
  }
  const parts: string[] = [];
  let searchFrom = 0;
  let found = value.indexOf(marker, searchFrom);
  while (found !== -1) {
    const endMarker = value.indexOf("\uE001", found + marker.length);
    if (endMarker === -1) {
      break;
    }
    const idx = Number.parseInt(
      value.slice(found + marker.length, endMarker),
      10,
    );
    const literal = literals[idx];
    if (literal === undefined) {
      parts.push(value.slice(searchFrom, endMarker + 1));
      searchFrom = endMarker + 1;
      found = value.indexOf(marker, searchFrom);
      continue;
    }
    if (found > searchFrom) {
      parts.push(value.slice(searchFrom, found));
    }
    parts.push(literal.text);
    searchFrom = endMarker + 1;
    found = value.indexOf(marker, searchFrom);
  }
  if (searchFrom < value.length) {
    parts.push(value.slice(searchFrom));
  }
  return parts.join("");
}

function countPrecedingBackslashes(text: string, index: number): number {
  let count = 0;
  let i = index - 1;
  while (i >= 0 && text[i] === "\\") {
    count += 1;
    i -= 1;
  }
  return count;
}

function protectInlineMathSpans(
  state: InlineProjectionState,
  marker: string,
  protect: (
    value: string,
    literalMeta: readonly InlineCharMeta[],
    outerStart?: number,
    outerEnd?: number,
  ) => { readonly text: string; readonly meta: readonly InlineCharMeta[] },
): InlineProjectionState {
  if (!state.text.includes("$")) {
    return state;
  }
  const textParts: string[] = [];
  const outMeta: InlineCharMeta[] = [];
  const outGaps: PendingMediaRef[][] = [
    [...(state.gaps[0] ?? EMPTY_MEDIA_GAP)],
  ];
  let cursor = 0;
  let mathCounter = 1;
  let changed = false;

  const ensureGapAt = (index: number): PendingMediaRef[] => {
    while (outGaps.length <= index) {
      outGaps.push([]);
    }
    return outGaps[index] ?? [];
  };

  const destinationRanges: {
    readonly linkOpen: number;
    readonly start: number;
    readonly end: number;
  }[] = [];
  for (let scan = 0; scan < state.text.length - 1; scan += 1) {
    if (
      state.text[scan] !== "]" ||
      state.text[scan + 1] !== "(" ||
      countPrecedingBackslashes(state.text, scan) % 2 === 1
    ) {
      continue;
    }
    let linkOpen = -1;
    let bracketDepth = 1;
    for (let back = scan - 1; back >= 0; back -= 1) {
      const ch = state.text[back];
      if (ch === "\n") break;
      if (ch === "]" && countPrecedingBackslashes(state.text, back) % 2 === 0) {
        bracketDepth += 1;
      } else if (
        ch === "[" &&
        countPrecedingBackslashes(state.text, back) % 2 === 0
      ) {
        bracketDepth -= 1;
        if (bracketDepth === 0) {
          linkOpen = back;
          break;
        }
      }
    }
    if (linkOpen === -1) continue;
    let p = scan + 2;
    let parenDepth = 0;
    let inAngle = false;
    let quote: string | null = null;
    let closeParen = -1;
    while (p < state.text.length) {
      const ch = state.text[p];
      if (ch === "\n") break;
      if (ch === "\\" && p + 1 < state.text.length) {
        p += 2;
        continue;
      }
      if (quote !== null) {
        if (ch === quote) quote = null;
        p += 1;
        continue;
      }
      if (inAngle) {
        if (ch === ">") inAngle = false;
        p += 1;
        continue;
      }
      if (ch === "<" && p === scan + 2) {
        inAngle = true;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "(") {
        parenDepth += 1;
      } else if (ch === ")") {
        if (parenDepth === 0) {
          closeParen = p;
          break;
        }
        parenDepth -= 1;
      }
      p += 1;
    }
    if (closeParen !== -1) {
      destinationRanges.push({
        linkOpen,
        start: scan + 1,
        end: closeParen + 1,
      });
      scan = closeParen;
    }
  }

  const findDestinationContaining = (
    idx: number,
  ):
    | {
        readonly linkOpen: number;
        readonly start: number;
        readonly end: number;
      }
    | undefined =>
    destinationRanges.find((range) => idx >= range.start && idx < range.end);

  let i = 0;
  while (i < state.text.length) {
    const destAtI = findDestinationContaining(i);
    if (destAtI !== undefined) {
      i = destAtI.end;
      continue;
    }
    if (state.text[i] !== "$") {
      i += 1;
      continue;
    }
    if (countPrecedingBackslashes(state.text, i) % 2 === 1) {
      i += 1;
      continue;
    }
    if (state.text[i + 1] === "$") {
      while (i < state.text.length && state.text[i] === "$") {
        i += 1;
      }
      continue;
    }
    const firstInner = state.text[i + 1];
    if (
      firstInner === undefined ||
      firstInner === " " ||
      firstInner === "\t" ||
      firstInner === "\n"
    ) {
      i += 1;
      continue;
    }

    let closeIdx = -1;
    for (let j = i + 2; j < state.text.length; j += 1) {
      const ch = state.text[j];
      if (ch === "\n") break;
      const destAtJ = findDestinationContaining(j);
      if (destAtJ !== undefined) {
        if (destAtJ.linkOpen < i) {
          break;
        }
        j = destAtJ.end - 1;
        continue;
      }
      if (ch !== "$") continue;
      if (countPrecedingBackslashes(state.text, j) % 2 === 1) continue;
      if (state.text[j + 1] === "$") continue;
      const prevCh = state.text[j - 1];
      if (prevCh === " " || prevCh === "\t") continue;
      const afterCh = state.text[j + 1];
      if (afterCh !== undefined && afterCh >= "0" && afterCh <= "9") continue;
      closeIdx = j;
      break;
    }

    if (closeIdx === -1) {
      i += 1;
      continue;
    }

    const inner = state.text.slice(i + 1, closeIdx);
    if (
      inner.length === 0 ||
      inner.includes(marker) ||
      /^\d[\d,.]*\s+[A-Za-z]{2,}/.test(inner)
    ) {
      i += 1;
      continue;
    }

    changed = true;
    if (i > cursor) {
      textParts.push(state.text.slice(cursor, i));
      for (let k = cursor; k < i; k += 1) {
        outMeta.push(state.meta[k] ?? EMPTY_INLINE_META);
        outGaps.push([...(state.gaps[k + 1] ?? EMPTY_MEDIA_GAP)]);
      }
    }
    const tokenStartOut = outMeta.length;
    for (let g = i + 1; g <= closeIdx; g += 1) {
      appendGapItems(ensureGapAt(tokenStartOut), state.gaps[g]);
    }
    const mathId = mathCounter;
    mathCounter += 1;
    const token = protect(
      inner,
      overlayMeta(state.meta.slice(i + 1, closeIdx), {
        math: inner,
        mathId,
      }),
      state.meta[i]?.origStart,
      state.meta[closeIdx]?.origEnd,
    );
    textParts.push(token.text);
    for (const entry of token.meta) {
      outMeta.push(entry);
      outGaps.push([]);
    }
    appendGapItems(ensureGapAt(outMeta.length), state.gaps[closeIdx + 1]);
    cursor = closeIdx + 1;
    i = closeIdx + 1;
  }

  if (!changed) {
    return state;
  }
  if (cursor < state.text.length) {
    textParts.push(state.text.slice(cursor));
    for (let k = cursor; k < state.text.length; k += 1) {
      outMeta.push(state.meta[k] ?? EMPTY_INLINE_META);
      outGaps.push([...(state.gaps[k + 1] ?? EMPTY_MEDIA_GAP)]);
    }
  }
  return { text: textParts.join(""), meta: outMeta, gaps: outGaps };
}

function projectInlineMarkdown(
  raw: string,
  initialOffsets?: {
    readonly origStarts: readonly number[];
    readonly origEnds: readonly number[];
  },
): {
  readonly text: string;
  readonly inlineSpans: readonly ReaderInlineStyleSpan[];
  readonly mediaAnchors: readonly RawLocalMediaAnchor[];
  readonly origStarts?: readonly number[];
  readonly origEnds?: readonly number[];
} {
  const literals: {
    readonly text: string;
    readonly meta: readonly InlineCharMeta[];
  }[] = [];
  let marker = "\uE000ALMETIALIT";
  while (raw.includes(marker)) {
    marker += "_";
  }
  const protect = (
    value: string,
    literalMeta: readonly InlineCharMeta[],
    outerStart?: number,
    outerEnd?: number,
  ): { readonly text: string; readonly meta: readonly InlineCharMeta[] } => {
    const idx = literals.length;
    literals.push({
      text: value,
      meta: wrapMetaBounds(literalMeta, outerStart, outerEnd),
    });
    const token = `${marker}${idx}\uE001`;
    const tokenMetaEntry: InlineCharMeta =
      outerStart !== undefined || outerEnd !== undefined
        ? { ...EMPTY_INLINE_META, origStart: outerStart, origEnd: outerEnd }
        : EMPTY_INLINE_META;
    return { text: token, meta: fillMeta(token.length, tokenMetaEntry) };
  };

  let state: InlineProjectionState = {
    text: raw,
    meta:
      initialOffsets === undefined
        ? fillMeta(raw.length, EMPTY_INLINE_META)
        : Array.from({ length: raw.length }, (_, idx) => ({
            ...EMPTY_INLINE_META,
            origStart: initialOffsets.origStarts[idx],
            origEnd: initialOffsets.origEnds[idx],
          })),
    gaps: emptyGaps(raw.length),
  };

  state = applyRegexWithMeta(
    state,
    /(?<!\\)(`+)([^\n]+?)\1/g,
    (match, matchMeta) => {
      const fenceLen = (match[1] ?? "`").length;
      const body = match[2] ?? "";
      return protect(
        body,
        overlayMeta(matchMeta.slice(fenceLen, fenceLen + body.length), {
          code: true,
        }),
        matchMeta[0]?.origStart,
        matchMeta[matchMeta.length - 1]?.origEnd,
      );
    },
  );
  state = protectInlineMathSpans(state, marker, protect);
  state = applyRegexWithMeta(
    state,
    /\\([\\`*_{}[\]()#+\-.!>~|])/g,
    (match, matchMeta) => {
      const escaped = match[1] ?? "";
      return protect(
        escaped,
        matchMeta.slice(1, 1 + escaped.length),
        matchMeta[0]?.origStart,
        matchMeta[matchMeta.length - 1]?.origEnd,
      );
    },
  );
  let nextMediaTokenId = 1;
  state = applyRegexWithMeta(
    state,
    /!\[([^\]]*)\]\([^)]*\)/g,
    (match, matchMeta, matchGaps) => {
      const alt = match[1] ?? "";
      const openParenIdx = match.index + 2 + alt.length + 1;
      const rawDestination = restoreLiteralsInString(
        extractMarkdownLinkDestination(state.text, openParenIdx),
        marker,
        literals,
      );
      const mediaId = parseMediaRef(rawDestination);
      const altGaps: PendingMediaRef[][] = matchGaps
        .slice(2, 2 + alt.length + 1)
        .map((g) => [...g]);
      while (altGaps.length <= alt.length) {
        altGaps.push([]);
      }
      if (mediaId !== null) {
        const tokenId = nextMediaTokenId;
        nextMediaTokenId += 1;
        altGaps[0]?.push({ kind: "start", tokenId, mediaId });
        altGaps[alt.length]?.push({ kind: "end", tokenId });
      }
      return {
        text: alt,
        meta: wrapMetaBounds(
          matchMeta.slice(2, 2 + alt.length),
          matchMeta[0]?.origStart,
          matchMeta[matchMeta.length - 1]?.origEnd,
        ),
        gaps: altGaps,
      };
    },
  );
  state = applyRegexWithMeta(
    state,
    /\[([^\]]+)\]\(([^)]*)\)/g,
    (match, matchMeta, matchGaps) => {
      const label = match[1] ?? "";
      const openParenIdx = match.index + 1 + label.length + 1;
      const rawDestination = restoreLiteralsInString(
        extractMarkdownLinkDestination(state.text, openParenIdx),
        marker,
        literals,
      );
      const safeHref = sanitizeReaderLinkHref(rawDestination);
      const slice = matchMeta.slice(1, 1 + label.length);
      const labelGaps: (readonly PendingMediaRef[])[] = matchGaps
        .slice(1, 1 + label.length + 1)
        .map((g) => [...g]);
      const headGap = [
        ...(matchGaps[0] ?? EMPTY_MEDIA_GAP),
        ...(labelGaps[0] ?? EMPTY_MEDIA_GAP),
      ];
      labelGaps[0] = headGap;
      const tailGap = [...(labelGaps[label.length] ?? EMPTY_MEDIA_GAP)];
      for (let g = 1 + label.length + 1; g < matchGaps.length; g += 1) {
        appendGapItems(tailGap, matchGaps[g]);
      }
      labelGaps[label.length] = tailGap;
      return {
        text: label,
        meta: wrapMetaBounds(
          safeHref !== null ? overlayMeta(slice, { href: safeHref }) : slice,
          matchMeta[0]?.origStart,
          matchMeta[matchMeta.length - 1]?.origEnd,
        ),
        gaps: labelGaps,
      };
    },
  );
  state = applyRegexWithMeta(
    state,
    /<sup>([^<\n]+?)<\/sup>/gi,
    (match, matchMeta, matchGaps) => {
      const inner = match[1] ?? "";
      const innerStart = 5;
      return {
        text: inner,
        meta: wrapMetaBounds(
          overlayMeta(matchMeta.slice(innerStart, innerStart + inner.length), {
            sup: true,
          }),
          matchMeta[0]?.origStart,
          matchMeta[matchMeta.length - 1]?.origEnd,
        ),
        gaps: matchGaps.slice(innerStart, innerStart + inner.length + 1),
      };
    },
  );
  state = applyRegexWithMeta(
    state,
    /<sub>([^<\n]+?)<\/sub>/gi,
    (match, matchMeta, matchGaps) => {
      const inner = match[1] ?? "";
      const innerStart = 5;
      return {
        text: inner,
        meta: wrapMetaBounds(
          overlayMeta(matchMeta.slice(innerStart, innerStart + inner.length), {
            sub: true,
          }),
          matchMeta[0]?.origStart,
          matchMeta[matchMeta.length - 1]?.origEnd,
        ),
        gaps: matchGaps.slice(innerStart, innerStart + inner.length + 1),
      };
    },
  );
  state = applyRegexWithMeta(
    state,
    /\*\*(?!\s)([^\n]*?\S)\*\*/g,
    (match, matchMeta, matchGaps) => {
      const inner = match[1] ?? "";
      return {
        text: inner,
        meta: wrapMetaBounds(
          overlayMeta(matchMeta.slice(2, 2 + inner.length), { bold: true }),
          matchMeta[0]?.origStart,
          matchMeta[matchMeta.length - 1]?.origEnd,
        ),
        gaps: matchGaps.slice(2, 2 + inner.length + 1),
      };
    },
  );
  state = applyRegexWithMeta(
    state,
    /(^|[^\w])__(?!\s)([^\n]*?\S)__(?=[^\w]|$)/g,
    (match, matchMeta, matchGaps) => {
      const lead = match[1] ?? "";
      const inner = match[2] ?? "";
      const innerStart = lead.length + 2;
      const mergedGaps: PendingMediaRef[][] = [];
      for (let g = 0; g <= lead.length; g += 1) {
        mergedGaps.push([...(matchGaps[g] ?? EMPTY_MEDIA_GAP)]);
      }
      appendGapItems(mergedGaps[lead.length] ?? [], matchGaps[innerStart]);
      for (let g = 1; g <= inner.length; g += 1) {
        mergedGaps.push([...(matchGaps[innerStart + g] ?? EMPTY_MEDIA_GAP)]);
      }
      return {
        text: `${lead}${inner}`,
        meta: [
          ...matchMeta.slice(0, lead.length),
          ...wrapMetaBounds(
            overlayMeta(
              matchMeta.slice(innerStart, innerStart + inner.length),
              {
                bold: true,
              },
            ),
            matchMeta[lead.length]?.origStart,
            matchMeta[matchMeta.length - 1]?.origEnd,
          ),
        ],
        gaps: mergedGaps,
      };
    },
  );
  state = applyRegexWithMeta(
    state,
    /~~(?!\s)([^\n]*?\S)~~/g,
    (match, matchMeta, matchGaps) => {
      const inner = match[1] ?? "";
      return {
        text: inner,
        meta: wrapMetaBounds(
          overlayMeta(matchMeta.slice(2, 2 + inner.length), {
            strike: true,
          }),
          matchMeta[0]?.origStart,
          matchMeta[matchMeta.length - 1]?.origEnd,
        ),
        gaps: matchGaps.slice(2, 2 + inner.length + 1),
      };
    },
  );
  state = applyRegexWithMeta(
    state,
    /(^|[^\w])\*(?!\s)([^*\n]*?[^*\s\n])\*(?=[^\w]|$)/g,
    (match, matchMeta, matchGaps) => {
      const lead = match[1] ?? "";
      const inner = match[2] ?? "";
      const innerStart = lead.length + 1;
      const mergedGaps: PendingMediaRef[][] = [];
      for (let g = 0; g <= lead.length; g += 1) {
        mergedGaps.push([...(matchGaps[g] ?? EMPTY_MEDIA_GAP)]);
      }
      appendGapItems(mergedGaps[lead.length] ?? [], matchGaps[innerStart]);
      for (let g = 1; g <= inner.length; g += 1) {
        mergedGaps.push([...(matchGaps[innerStart + g] ?? EMPTY_MEDIA_GAP)]);
      }
      return {
        text: `${lead}${inner}`,
        meta: [
          ...matchMeta.slice(0, lead.length),
          ...wrapMetaBounds(
            overlayMeta(
              matchMeta.slice(innerStart, innerStart + inner.length),
              {
                italic: true,
              },
            ),
            matchMeta[lead.length]?.origStart,
            matchMeta[matchMeta.length - 1]?.origEnd,
          ),
        ],
        gaps: mergedGaps,
      };
    },
  );
  state = applyRegexWithMeta(
    state,
    /(^|[^\w])_(?!\s)([^_\n]*?[^_\s\n])_(?=[^\w]|$)/g,
    (match, matchMeta, matchGaps) => {
      const lead = match[1] ?? "";
      const inner = match[2] ?? "";
      const innerStart = lead.length + 1;
      const mergedGaps: PendingMediaRef[][] = [];
      for (let g = 0; g <= lead.length; g += 1) {
        mergedGaps.push([...(matchGaps[g] ?? EMPTY_MEDIA_GAP)]);
      }
      appendGapItems(mergedGaps[lead.length] ?? [], matchGaps[innerStart]);
      for (let g = 1; g <= inner.length; g += 1) {
        mergedGaps.push([...(matchGaps[innerStart + g] ?? EMPTY_MEDIA_GAP)]);
      }
      return {
        text: `${lead}${inner}`,
        meta: [
          ...matchMeta.slice(0, lead.length),
          ...wrapMetaBounds(
            overlayMeta(
              matchMeta.slice(innerStart, innerStart + inner.length),
              {
                italic: true,
              },
            ),
            matchMeta[lead.length]?.origStart,
            matchMeta[matchMeta.length - 1]?.origEnd,
          ),
        ],
        gaps: mergedGaps,
      };
    },
  );
  state = applyRegexWithMeta(state, /[ \t]+/g, (_match, matchMeta) => ({
    text: " ",
    meta: wrapMetaBounds(
      [matchMeta[0] ?? EMPTY_INLINE_META],
      matchMeta[0]?.origStart,
      matchMeta[matchMeta.length - 1]?.origEnd,
    ),
  }));

  if (literals.length > 0) {
    const textParts: string[] = [];
    const outMeta: InlineCharMeta[] = [];
    const outGaps: PendingMediaRef[][] = [
      [...(state.gaps[0] ?? EMPTY_MEDIA_GAP)],
    ];
    const ensureGapAt = (index: number): PendingMediaRef[] => {
      while (outGaps.length <= index) {
        outGaps.push([]);
      }
      return outGaps[index] ?? [];
    };

    let searchFrom = 0;
    let found = state.text.indexOf(marker, searchFrom);
    while (found !== -1) {
      const endMarker = state.text.indexOf("\uE001", found + marker.length);
      if (endMarker === -1) {
        break;
      }
      const idx = Number.parseInt(
        state.text.slice(found + marker.length, endMarker),
        10,
      );
      const literal = literals[idx];
      if (literal === undefined) {
        textParts.push(state.text.slice(searchFrom, endMarker + 1));
        for (let i = searchFrom; i <= endMarker; i += 1) {
          outMeta.push(state.meta[i] ?? EMPTY_INLINE_META);
          outGaps.push([...(state.gaps[i + 1] ?? EMPTY_MEDIA_GAP)]);
        }
        searchFrom = endMarker + 1;
        found = state.text.indexOf(marker, searchFrom);
        continue;
      }
      if (found > searchFrom) {
        textParts.push(state.text.slice(searchFrom, found));
        for (let i = searchFrom; i < found; i += 1) {
          outMeta.push(state.meta[i] ?? EMPTY_INLINE_META);
          outGaps.push([...(state.gaps[i + 1] ?? EMPTY_MEDIA_GAP)]);
        }
      }
      for (let g = found + 1; g <= endMarker; g += 1) {
        appendGapItems(ensureGapAt(outMeta.length), state.gaps[g]);
      }
      const outer = state.meta[found] ?? EMPTY_INLINE_META;
      const restoredMeta = wrapMetaBounds(
        literal.meta.map((item) => mergeMeta(item, outer)),
        state.meta[found]?.origStart,
        state.meta[endMarker]?.origEnd,
      );
      textParts.push(literal.text);
      for (const item of restoredMeta) {
        outMeta.push(item);
        outGaps.push([]);
      }
      appendGapItems(ensureGapAt(outMeta.length), state.gaps[endMarker + 1]);
      searchFrom = endMarker + 1;
      found = state.text.indexOf(marker, searchFrom);
    }
    if (searchFrom < state.text.length) {
      textParts.push(state.text.slice(searchFrom));
      for (let i = searchFrom; i < state.text.length; i += 1) {
        outMeta.push(state.meta[i] ?? EMPTY_INLINE_META);
        outGaps.push([...(state.gaps[i + 1] ?? EMPTY_MEDIA_GAP)]);
      }
    }
    state = { text: textParts.join(""), meta: outMeta, gaps: outGaps };
  }

  const trimmedStart = state.text.length - state.text.trimStart().length;
  const trimmedEnd = Math.max(trimmedStart, state.text.trimEnd().length);
  const finalText = state.text.slice(trimmedStart, trimmedEnd);
  const finalMeta = state.meta.slice(trimmedStart, trimmedEnd);

  const startEntries: {
    readonly tokenId: number;
    readonly mediaId: string;
    readonly localStart: number;
  }[] = [];
  const endByToken = new Map<number, number>();
  for (let g = 0; g < state.gaps.length; g += 1) {
    const bucket = state.gaps[g];
    if (bucket === undefined || bucket.length === 0) continue;
    const localOffset = Math.max(
      0,
      Math.min(finalText.length, g - trimmedStart),
    );
    for (const ref of bucket) {
      if (ref.kind === "start") {
        startEntries.push({
          tokenId: ref.tokenId,
          mediaId: ref.mediaId,
          localStart: localOffset,
        });
      } else {
        endByToken.set(ref.tokenId, localOffset);
      }
    }
  }

  const mediaAnchors: RawLocalMediaAnchor[] = startEntries.map((entry) => {
    const localEnd = Math.max(
      entry.localStart,
      endByToken.get(entry.tokenId) ?? entry.localStart,
    );
    return {
      mediaId: entry.mediaId,
      alt: finalText.slice(entry.localStart, localEnd),
      localOffset: entry.localStart,
    };
  });

  return {
    text: finalText,
    inlineSpans: buildLocalInlineSpans(finalMeta),
    mediaAnchors,
    ...(initialOffsets !== undefined
      ? {
          origStarts: finalMeta.map((item) => item.origStart ?? 0),
          origEnds: finalMeta.map((item) => item.origEnd ?? 0),
        }
      : {}),
  };
}

function isStandaloneMediaMarkdown(raw: string): boolean {
  const stripped = raw
    .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .trim();
  return stripped.length === 0;
}

function isHorizontalRule(trimmed: string): boolean {
  return /^(?:[-*_]\s*){3,}$/.test(trimmed);
}

interface LineCursor {
  readonly line: string;
  readonly trimEnd: number;
  pos: number;
  col: number;
  pendingSpaces: number;
}

interface ScannedListMarker {
  readonly markerEndPos: number;
  readonly markerEndCol: number;
  readonly afterGapPos: number;
  readonly afterGapCol: number;
  readonly gapWidth: number;
  readonly isOrdered: boolean;
  readonly isOne: boolean;
  readonly isBare: boolean;
}

function peekLeadingIndent(
  cursor: LineCursor,
  stopAtWidth?: number,
): { readonly width: number; readonly pos: number; readonly endCol: number } {
  let col = cursor.col + cursor.pendingSpaces;
  let pos = cursor.pos;
  const limitCol =
    stopAtWidth !== undefined
      ? cursor.col + stopAtWidth
      : Number.POSITIVE_INFINITY;
  while (pos < cursor.line.length && col < limitCol) {
    const code = cursor.line.charCodeAt(pos);
    if (code === 32) {
      col += 1;
      pos += 1;
    } else if (code === 9) {
      col += 4 - (col % 4);
      pos += 1;
    } else {
      break;
    }
  }
  return { width: col - cursor.col, pos, endCol: col };
}

function consumeIndentColumnsIfAtLeast(
  cursor: LineCursor,
  needed: number,
): boolean {
  if (needed <= 0) {
    return true;
  }
  let remaining = needed;
  let pos = cursor.pos;
  let col = cursor.col;
  let pendingSpaces = cursor.pendingSpaces;
  if (pendingSpaces > 0) {
    const take = Math.min(pendingSpaces, remaining);
    pendingSpaces -= take;
    col += take;
    remaining -= take;
  }
  while (remaining > 0 && pos < cursor.line.length) {
    const code = cursor.line.charCodeAt(pos);
    if (code === 32) {
      pos += 1;
      col += 1;
      remaining -= 1;
    } else if (code === 9) {
      const tabWidth = 4 - (col % 4);
      pos += 1;
      if (tabWidth > remaining) {
        col += remaining;
        pendingSpaces = tabWidth - remaining;
        remaining = 0;
        break;
      }
      col += tabWidth;
      remaining -= tabWidth;
    } else {
      return false;
    }
  }
  if (remaining > 0) {
    return false;
  }
  cursor.pos = pos;
  cursor.col = col;
  cursor.pendingSpaces = pendingSpaces;
  return true;
}

function consumeQuotePrefix(cursor: LineCursor): boolean {
  const lead = peekLeadingIndent(cursor, 4);
  if (lead.width >= 4 || cursor.line.charCodeAt(lead.pos) !== 62) {
    return false;
  }
  cursor.pos = lead.pos + 1;
  cursor.col = lead.endCol + 1;
  cursor.pendingSpaces = 0;
  const nextCode = cursor.line.charCodeAt(cursor.pos);
  if (nextCode === 32) {
    cursor.pos += 1;
    cursor.col += 1;
  } else if (nextCode === 9) {
    const tabWidth = 4 - (cursor.col % 4);
    cursor.pos += 1;
    cursor.col += 1;
    cursor.pendingSpaces = tabWidth - 1;
  }
  return true;
}

function scanListMarkerAt(
  line: string,
  startPos: number,
  startCol: number,
  trimEnd: number,
): ScannedListMarker | null {
  if (startPos >= trimEnd) {
    return null;
  }
  const ch = line.charCodeAt(startPos);
  let markerEndPos = startPos;
  let isOrdered = false;
  let isOne = false;
  if (ch === 45 || ch === 42 || ch === 43) {
    markerEndPos = startPos + 1;
  } else if (ch >= 48 && ch <= 57) {
    let digitEnd = startPos + 1;
    while (digitEnd < trimEnd && digitEnd - startPos < 9) {
      const d = line.charCodeAt(digitEnd);
      if (d < 48 || d > 57) {
        break;
      }
      digitEnd += 1;
    }
    if (digitEnd >= trimEnd) {
      return null;
    }
    const delim = line.charCodeAt(digitEnd);
    if (delim !== 46 && delim !== 41) {
      return null;
    }
    markerEndPos = digitEnd + 1;
    isOrdered = true;
    isOne = digitEnd - startPos === 1 && ch === 49;
  } else {
    return null;
  }

  const markerEndCol = startCol + (markerEndPos - startPos);
  let gapEndPos = markerEndPos;
  let afterGapCol = markerEndCol;
  while (gapEndPos < line.length) {
    const g = line.charCodeAt(gapEndPos);
    if (g === 32) {
      afterGapCol += 1;
      gapEndPos += 1;
    } else if (g === 9) {
      afterGapCol += 4 - (afterGapCol % 4);
      gapEndPos += 1;
    } else {
      break;
    }
  }
  if (gapEndPos === markerEndPos && gapEndPos < trimEnd) {
    return null;
  }
  const isBare = gapEndPos >= trimEnd;
  return {
    markerEndPos,
    markerEndCol,
    afterGapPos: gapEndPos,
    afterGapCol,
    gapWidth: afterGapCol - markerEndCol,
    isOrdered,
    isOne,
    isBare,
  };
}

function isFenceCloserSlice(
  line: string,
  startPos: number,
  trimEnd: number,
  fenceChar: "`" | "~",
  fenceLen: number,
): boolean {
  const targetCode = fenceChar.charCodeAt(0);
  if (trimEnd - startPos < fenceLen) {
    return false;
  }
  for (let i = startPos; i < trimEnd; i += 1) {
    if (line.charCodeAt(i) !== targetCode) {
      return false;
    }
  }
  return true;
}

function isAtxHeadingAt(
  line: string,
  startPos: number,
  trimEnd: number,
): boolean {
  let hashEnd = startPos;
  while (
    hashEnd < trimEnd &&
    hashEnd - startPos < 6 &&
    line.charCodeAt(hashEnd) === 35
  ) {
    hashEnd += 1;
  }
  if (hashEnd === startPos) {
    return false;
  }
  if (hashEnd >= trimEnd) {
    return true;
  }
  const next = line.charCodeAt(hashEnd);
  return next === 32 || next === 9;
}

interface FenceOpener {
  readonly fenceChar: "`" | "~";
  readonly fenceLen: number;
  readonly language: string;
}

function parseFenceOpener(text: string): FenceOpener | null {
  const match = /^(`{3,}|~{3,})([\s\S]*)$/.exec(text);
  if (match === null) {
    return null;
  }
  const fence = match[1] ?? "```";
  const fenceChar: "`" | "~" = fence[0] === "~" ? "~" : "`";
  const info = match[2] ?? "";
  if (fenceChar === "`" && info.includes("`")) {
    return null;
  }
  const language = info.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return { fenceChar, fenceLen: fence.length, language };
}

function isFenceCloser(
  candidate: string,
  fenceChar: "`" | "~",
  fenceLen: number,
): boolean {
  if (indentColumnWidth(candidate) > 3) {
    return false;
  }
  const closeTrimmed = candidate.trim();
  let run = 0;
  while (run < closeTrimmed.length && closeTrimmed[run] === fenceChar) {
    run += 1;
  }
  return run >= fenceLen && run === closeTrimmed.length;
}

function leadingIndentColumns(
  text: string,
  startCol: number,
): { readonly width: number; readonly index: number } {
  let col = startCol;
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    if (ch === " ") {
      col += 1;
      index += 1;
    } else if (ch === "\t") {
      col += 4 - (col % 4);
      index += 1;
    } else {
      break;
    }
  }
  return { width: col - startCol, index };
}

function indentColumnWidth(line: string): number {
  return leadingIndentColumns(line, 0).width;
}

function isSetextHeadingUnderline(trimmed: string): boolean {
  return /^(?:=+|-+)$/.test(trimmed);
}

function stripIndentColumnsFrom(
  line: string,
  startCol: number,
  maxColumns: number,
): string {
  if (maxColumns <= 0) {
    return line;
  }
  let col = startCol;
  const targetCol = startCol + maxColumns;
  let idx = 0;
  while (idx < line.length && col < targetCol) {
    const ch = line[idx];
    if (ch === " ") {
      col += 1;
      idx += 1;
    } else if (ch === "\t") {
      const nextCol = col + (4 - (col % 4));
      if (nextCol > targetCol) {
        return " ".repeat(nextCol - targetCol) + line.slice(idx + 1);
      }
      col = nextCol;
      idx += 1;
    } else {
      break;
    }
  }
  return line.slice(idx);
}

function stripIndentColumns(line: string, maxColumns: number): string {
  return stripIndentColumnsFrom(line, 0, maxColumns);
}

function consumeFencedCodeBlock(
  lines: readonly string[],
  startIndex: number,
  opener: FenceOpener,
  listContentIndent: number,
  stripIndent: number,
): { readonly nextIndex: number; readonly block: RawBlock | null } {
  const codeLines: string[] = [];
  let cursor = startIndex + 1;
  while (cursor < lines.length) {
    const candidate = lines[cursor] ?? "";
    const isBlank = candidate.trim().length === 0;
    if (
      listContentIndent > 0 &&
      !isBlank &&
      indentColumnWidth(candidate) < listContentIndent
    ) {
      break;
    }
    const closerCandidate =
      listContentIndent > 0
        ? stripIndentColumns(candidate, listContentIndent)
        : stripIndent >= 4
          ? stripIndentColumns(candidate, stripIndent)
          : candidate;
    if (isFenceCloser(closerCandidate, opener.fenceChar, opener.fenceLen)) {
      cursor += 1;
      break;
    }
    const stripped =
      stripIndent > 0 ? stripIndentColumns(candidate, stripIndent) : candidate;
    codeLines.push(stripIndent > 0 && isBlank ? "" : stripped);
    cursor += 1;
  }
  const codeText = codeLines.join("\n").trimEnd();
  return {
    nextIndex: cursor,
    block:
      codeText.length > 0
        ? {
            kind: "code",
            ...(opener.language.length > 0
              ? { language: opener.language }
              : {}),
            text: codeText,
          }
        : null,
  };
}

function matchListItemFence(
  line: string,
  interruptingParagraph = false,
): {
  readonly opener: FenceOpener;
  readonly listContentIndent: number;
  readonly listContentIndents: readonly number[];
  readonly stripIndent: number;
} | null {
  const trimEnd = line.trimEnd().length;
  const cursor: LineCursor = {
    line,
    trimEnd,
    pos: 0,
    col: 0,
    pendingSpaces: 0,
  };
  const listIndents: number[] = [];

  while (cursor.pos < trimEnd) {
    const lead = peekLeadingIndent(cursor);
    const marker = scanListMarkerAt(line, lead.pos, lead.endCol, trimEnd);
    if (marker === null || marker.isBare) {
      return null;
    }
    if (interruptingParagraph && marker.isOrdered && !marker.isOne) {
      return null;
    }
    if (marker.gapWidth >= 5) {
      return null;
    }
    listIndents.push(marker.afterGapCol);
    const nextCode = line.charCodeAt(marker.afterGapPos);
    if (nextCode === 96 || nextCode === 126) {
      const opener = parseFenceOpener(line.slice(marker.afterGapPos, trimEnd));
      if (opener !== null) {
        return {
          opener,
          listContentIndent: marker.afterGapCol,
          listContentIndents: listIndents,
          stripIndent: marker.afterGapCol,
        };
      }
    }
    cursor.pos = marker.afterGapPos;
    cursor.col = marker.afterGapCol;
    cursor.pendingSpaces = 0;
  }
  return null;
}

function consumeIndentedCodeLines(
  lines: readonly string[],
  startIndex: number,
  codeIndent: number,
  firstLine: string,
): { readonly nextIndex: number; readonly block: RawBlock | null } {
  const codeLines: string[] = [firstLine];
  let cursor = startIndex + 1;
  while (cursor < lines.length) {
    const candidate = lines[cursor] ?? "";
    if (candidate.trim().length === 0) {
      codeLines.push("");
      cursor += 1;
      continue;
    }
    if (indentColumnWidth(candidate) < codeIndent) {
      break;
    }
    codeLines.push(stripIndentColumns(candidate, codeIndent));
    cursor += 1;
  }
  while (codeLines.length > 0 && codeLines[codeLines.length - 1] === "") {
    codeLines.pop();
  }
  const codeText = codeLines.join("\n");
  return {
    nextIndex: cursor,
    block: codeText.length > 0 ? { kind: "code", text: codeText } : null,
  };
}

function consumeListItemIndentedCode(
  lines: readonly string[],
  index: number,
  interruptingParagraph = false,
): {
  readonly nextIndex: number;
  readonly block: RawBlock | null;
  readonly listContentIndents: readonly number[];
} | null {
  const line = lines[index] ?? "";
  const trimEnd = line.trimEnd().length;
  const cursor: LineCursor = {
    line,
    trimEnd,
    pos: 0,
    col: 0,
    pendingSpaces: 0,
  };
  const listIndents: number[] = [];

  while (cursor.pos < trimEnd) {
    const lead = peekLeadingIndent(cursor);
    const marker = scanListMarkerAt(line, lead.pos, lead.endCol, trimEnd);
    if (marker === null || marker.isBare) {
      return null;
    }
    if (interruptingParagraph && marker.isOrdered && !marker.isOne) {
      return null;
    }
    if (marker.gapWidth >= 5) {
      const listContentIndent = marker.markerEndCol + 1;
      listIndents.push(listContentIndent);
      const codeIndent = listContentIndent + 4;
      const firstLine = `${" ".repeat(marker.gapWidth - 5)}${line.slice(marker.afterGapPos)}`;
      const consumed = consumeIndentedCodeLines(
        lines,
        index,
        codeIndent,
        firstLine,
      );
      return {
        nextIndex: consumed.nextIndex,
        block: consumed.block,
        listContentIndents: listIndents,
      };
    }
    listIndents.push(marker.afterGapCol);
    cursor.pos = marker.afterGapPos;
    cursor.col = marker.afterGapCol;
    cursor.pendingSpaces = 0;
  }
  return null;
}

type ContainerFrame =
  | { readonly kind: "quote" }
  | {
      readonly kind: "list";
      readonly indent: number;
      hadContent: boolean;
      sawBlank: boolean;
    };

type ContainerLeaf =
  | { readonly kind: "none" }
  | { readonly kind: "paragraph" }
  | {
      readonly kind: "fence";
      readonly fenceChar: "`" | "~";
      readonly fenceLen: number;
    }
  | { readonly kind: "indented_code" };

interface CommonMarkContainerState {
  readonly containers: ContainerFrame[];
  leaf: ContainerLeaf;
  settledBlankListTailStart: number;
}

function leadingMatchedListIndent(
  state: CommonMarkContainerState,
  lineIndent: number,
): number {
  let total = 0;
  for (const frame of state.containers) {
    if (frame.kind !== "list") {
      break;
    }
    if (total + frame.indent <= lineIndent) {
      total += frame.indent;
    } else {
      break;
    }
  }
  return total;
}

function isLineInterruptingParagraph(
  state: CommonMarkContainerState,
  lineIndent: number,
): boolean {
  if (state.leaf.kind !== "paragraph") {
    return false;
  }
  let total = 0;
  for (const frame of state.containers) {
    if (frame.kind !== "list") {
      return false;
    }
    total += frame.indent;
    if (lineIndent < total) {
      return false;
    }
  }
  return true;
}

function advanceContainerState(
  state: CommonMarkContainerState,
  rawLine: string,
  forceListStart = false,
): void {
  const trimEnd = rawLine.trimEnd().length;
  const cursor: LineCursor = {
    line: rawLine,
    trimEnd,
    pos: 0,
    col: 0,
    pendingSpaces: 0,
  };
  let matchedContainers = 0;
  let blankScanStart = -1;
  let blankUnsettledEnd = 0;
  const truncateContainers = (nextLen: number): void => {
    state.containers.length = nextLen;
    if (state.settledBlankListTailStart > nextLen) {
      state.settledBlankListTailStart = nextLen;
    }
  };
  const pushContainer = (frame: ContainerFrame): void => {
    state.containers.push(frame);
    state.settledBlankListTailStart = state.containers.length;
  };
  const settleBlankListTail = (): void => {
    if (
      blankScanStart !== -1 &&
      blankUnsettledEnd < state.settledBlankListTailStart
    ) {
      state.settledBlankListTailStart = Math.min(
        blankUnsettledEnd,
        state.containers.length,
      );
    }
  };

  for (let i = 0; i < state.containers.length; i += 1) {
    const frame = state.containers[i];
    if (frame === undefined) break;
    if (cursor.pos >= trimEnd && i >= state.settledBlankListTailStart) {
      cursor.pendingSpaces = 0;
      matchedContainers = state.containers.length;
      break;
    }
    if (frame.kind === "quote") {
      if (!consumeQuotePrefix(cursor)) {
        break;
      }
      matchedContainers = i + 1;
      continue;
    }
    if (cursor.pos >= trimEnd) {
      if (!frame.hadContent && frame.sawBlank) {
        break;
      }
      if (blankScanStart === -1) {
        blankScanStart = i;
        blankUnsettledEnd = i;
      }
      frame.sawBlank = true;
      if (!frame.hadContent) {
        blankUnsettledEnd = i + 1;
      }
      cursor.pos = trimEnd;
      cursor.pendingSpaces = 0;
      cursor.col += frame.indent;
      matchedContainers = i + 1;
      continue;
    }
    if (consumeIndentColumnsIfAtLeast(cursor, frame.indent)) {
      frame.hadContent = true;
      matchedContainers = i + 1;
      continue;
    }
    break;
  }

  const allContainersMatched = matchedContainers === state.containers.length;

  if (state.leaf.kind === "fence") {
    if (allContainersMatched) {
      const lead = peekLeadingIndent(cursor, 4);
      if (
        lead.width <= 3 &&
        isFenceCloserSlice(
          rawLine,
          lead.pos,
          trimEnd,
          state.leaf.fenceChar,
          state.leaf.fenceLen,
        )
      ) {
        state.leaf = { kind: "none" };
      }
      settleBlankListTail();
      return;
    }
    truncateContainers(matchedContainers);
    state.leaf = { kind: "none" };
  } else if (state.leaf.kind === "indented_code") {
    if (allContainersMatched) {
      if (cursor.pos >= trimEnd || peekLeadingIndent(cursor, 4).width >= 4) {
        settleBlankListTail();
        return;
      }
      state.leaf = { kind: "none" };
    } else {
      truncateContainers(matchedContainers);
      state.leaf = { kind: "none" };
    }
  }

  if (cursor.pos >= trimEnd) {
    truncateContainers(matchedContainers);
    settleBlankListTail();
    state.leaf = { kind: "none" };
    return;
  }

  if (allContainersMatched && state.leaf.kind === "paragraph") {
    const initialLead = peekLeadingIndent(cursor, 4);
    if (
      initialLead.width <= 3 &&
      isSetextHeadingUnderline(rawLine.slice(initialLead.pos, trimEnd))
    ) {
      state.leaf = { kind: "none" };
      return;
    }
  }

  let closedUnmatched = false;
  const closeUnmatched = (): void => {
    if (!closedUnmatched) {
      truncateContainers(matchedContainers);
      state.leaf = { kind: "none" };
      closedUnmatched = true;
    }
  };
  const lineInterruptsParagraph =
    state.leaf.kind === "paragraph" && allContainersMatched;
  if (state.leaf.kind !== "paragraph") {
    closeUnmatched();
  }

  let thematicChar = 0;
  let thematicStart = trimEnd;
  let thematicThirdFromEnd = -1;
  if (trimEnd > cursor.pos) {
    const lastCode = rawLine.charCodeAt(trimEnd - 1);
    if (lastCode === 45 || lastCode === 42 || lastCode === 95) {
      thematicChar = lastCode;
      let count = 0;
      let scan = trimEnd - 1;
      while (scan >= cursor.pos) {
        const ch = rawLine.charCodeAt(scan);
        if (ch === thematicChar) {
          count += 1;
          if (count === 3) {
            thematicThirdFromEnd = scan;
          }
          scan -= 1;
        } else if (ch === 32 || ch === 9) {
          scan -= 1;
        } else {
          break;
        }
      }
      thematicStart = scan + 1;
    }
  }

  for (let depth = 0; depth <= rawLine.length; depth += 1) {
    if (cursor.pos >= trimEnd) {
      closeUnmatched();
      state.leaf = { kind: "none" };
      return;
    }
    const lead = peekLeadingIndent(
      cursor,
      forceListStart && depth === 0 ? undefined : 4,
    );
    if (lead.pos >= trimEnd) {
      closeUnmatched();
      state.leaf = { kind: "none" };
      return;
    }
    if (lead.width >= 4 && !(forceListStart && depth === 0)) {
      if (state.leaf.kind === "paragraph") {
        return;
      }
      closeUnmatched();
      state.leaf = { kind: "indented_code" };
      return;
    }
    const firstCode = rawLine.charCodeAt(lead.pos);
    if (firstCode === 62) {
      closeUnmatched();
      if (!consumeQuotePrefix(cursor)) {
        state.leaf = { kind: "paragraph" };
        return;
      }
      pushContainer({ kind: "quote" });
      matchedContainers = state.containers.length;
      continue;
    }
    if (
      thematicChar !== 0 &&
      firstCode === thematicChar &&
      lead.pos >= thematicStart &&
      lead.pos <= thematicThirdFromEnd
    ) {
      closeUnmatched();
      state.leaf = { kind: "none" };
      return;
    }
    if (firstCode === 35 && isAtxHeadingAt(rawLine, lead.pos, trimEnd)) {
      closeUnmatched();
      state.leaf = { kind: "none" };
      return;
    }
    if (firstCode === 96 || firstCode === 126) {
      const opener = parseFenceOpener(rawLine.slice(lead.pos, trimEnd));
      if (opener !== null) {
        closeUnmatched();
        state.leaf = {
          kind: "fence",
          fenceChar: opener.fenceChar,
          fenceLen: opener.fenceLen,
        };
        return;
      }
    }
    const marker = scanListMarkerAt(rawLine, lead.pos, lead.endCol, trimEnd);
    if (marker !== null) {
      const canInterrupt =
        !lineInterruptsParagraph ||
        (!marker.isBare && (!marker.isOrdered || marker.isOne));
      if (canInterrupt) {
        closeUnmatched();
        if (marker.isBare) {
          pushContainer({
            kind: "list",
            indent: marker.markerEndCol - cursor.col + 1,
            hadContent: false,
            sawBlank: false,
          });
          matchedContainers = state.containers.length;
          state.leaf = { kind: "none" };
          return;
        }
        if (marker.gapWidth >= 5) {
          pushContainer({
            kind: "list",
            indent: marker.markerEndCol - cursor.col + 1,
            hadContent: true,
            sawBlank: false,
          });
          matchedContainers = state.containers.length;
          state.leaf = { kind: "indented_code" };
          return;
        }
        pushContainer({
          kind: "list",
          indent: marker.afterGapCol - cursor.col,
          hadContent: true,
          sawBlank: false,
        });
        matchedContainers = state.containers.length;
        cursor.pos = marker.afterGapPos;
        cursor.col = marker.afterGapCol;
        cursor.pendingSpaces = 0;
        continue;
      }
    }
    if (state.leaf.kind === "paragraph") {
      return;
    }
    closeUnmatched();
    state.leaf = { kind: "paragraph" };
    return;
  }
  state.leaf = { kind: "paragraph" };
}

function findClosingDisplayMathIndex(
  lines: readonly string[],
  startIndex: number,
  endIndex: number = lines.length,
): number {
  for (let scan = startIndex + 1; scan < endIndex; scan += 1) {
    if ((lines[scan] ?? "").trim() === "$$") {
      return scan;
    }
  }
  return -1;
}

/** Projects Markdown into deterministic UTF-16 blocks, plain text, and zero-drift side-channel media shared across web and Expo. */
export function projectMarkdownToReaderText(
  markdown: string,
): ReaderProjection {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const rawBlocks: RawBlock[] = [];
  const standaloneMedia: RawStandaloneMediaEntry[] = [];

  const pushStandaloneMedia = (
    anchors: readonly RawLocalMediaAnchor[],
  ): void => {
    for (const anchor of anchors) {
      standaloneMedia.push({
        mediaId: anchor.mediaId,
        alt: anchor.alt,
        afterRawBlockIndex: rawBlocks.length - 1,
      });
    }
  };

  let index = 0;
  const containerState: CommonMarkContainerState = {
    containers: [],
    leaf: { kind: "none" },
    settledBlankListTailStart: 0,
  };
  const advanceLines = (from: number, toExclusive: number): void => {
    for (let k = from; k < toExclusive; k += 1) {
      advanceContainerState(containerState, lines[k] ?? "");
    }
  };

  const startsParagraphInterrupt = (
    rawLine: string,
    trimmedLine: string,
    lineIndex: number,
  ): boolean => {
    const indent = indentColumnWidth(rawLine);
    const effectiveIndent = leadingMatchedListIndent(containerState, indent);
    const interruptingParagraph = isLineInterruptingParagraph(
      containerState,
      indent,
    );
    return (
      trimmedLine.length === 0 ||
      (containerState.leaf.kind !== "paragraph" &&
        indent >= effectiveIndent + 4) ||
      isHorizontalRule(trimmedLine) ||
      (indent <= effectiveIndent + 3 &&
        (parseFenceOpener(trimmedLine) !== null ||
          matchListItemFence(rawLine, interruptingParagraph) !== null)) ||
      (trimmedLine === "$$" &&
        findClosingDisplayMathIndex(lines, lineIndex) !== -1) ||
      /^\$\$[^\n$]+?\$\$$/.test(trimmedLine) ||
      /^#{1,6}\s+/.test(trimmedLine) ||
      trimmedLine.startsWith(">") ||
      /^[-*+]\s+/.test(trimmedLine) ||
      /^\d+[.)]\s+/.test(trimmedLine)
    );
  };

  while (index < lines.length) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      advanceContainerState(containerState, line);
      index += 1;
      continue;
    }

    const lineIndent = indentColumnWidth(line);
    const currentListIndent = leadingMatchedListIndent(
      containerState,
      lineIndent,
    );

    if (
      containerState.leaf.kind !== "paragraph" &&
      lineIndent >= currentListIndent + 4
    ) {
      const codeIndent = currentListIndent + 4;
      const consumed = consumeIndentedCodeLines(
        lines,
        index,
        codeIndent,
        stripIndentColumns(line, codeIndent),
      );
      if (consumed.block !== null) {
        rawBlocks.push(consumed.block);
      }
      advanceLines(index, consumed.nextIndex);
      index = consumed.nextIndex;
      continue;
    }

    if (isHorizontalRule(trimmed)) {
      advanceContainerState(containerState, line);
      index += 1;
      continue;
    }

    const fenceOpener =
      lineIndent <= currentListIndent + 3 ? parseFenceOpener(trimmed) : null;
    if (fenceOpener !== null) {
      const fenceListIndent =
        currentListIndent > 0 && lineIndent >= currentListIndent
          ? currentListIndent
          : 0;
      const consumed = consumeFencedCodeBlock(
        lines,
        index,
        fenceOpener,
        fenceListIndent,
        0,
      );
      if (consumed.block !== null) {
        rawBlocks.push(consumed.block);
      }
      advanceLines(index, consumed.nextIndex);
      index = consumed.nextIndex;
      continue;
    }

    const interruptingParagraph = isLineInterruptingParagraph(
      containerState,
      lineIndent,
    );
    const listFence =
      lineIndent <= currentListIndent + 3
        ? matchListItemFence(line, interruptingParagraph)
        : null;
    if (listFence !== null) {
      const consumed = consumeFencedCodeBlock(
        lines,
        index,
        listFence.opener,
        listFence.listContentIndent,
        listFence.stripIndent,
      );
      if (consumed.block !== null) {
        rawBlocks.push(consumed.block);
      }
      advanceLines(index, consumed.nextIndex);
      index = consumed.nextIndex;
      continue;
    }

    const listIndentedCode =
      lineIndent <= currentListIndent + 3
        ? consumeListItemIndentedCode(lines, index, interruptingParagraph)
        : null;
    if (listIndentedCode !== null) {
      if (listIndentedCode.block !== null) {
        rawBlocks.push(listIndentedCode.block);
      }
      advanceLines(index, listIndentedCode.nextIndex);
      index = listIndentedCode.nextIndex;
      continue;
    }

    if (trimmed === "$$") {
      const closingIdx = findClosingDisplayMathIndex(lines, index);
      if (closingIdx !== -1) {
        const mathBody = lines
          .slice(index + 1, closingIdx)
          .join("\n")
          .trim();
        advanceLines(index, closingIdx + 1);
        index = closingIdx + 1;
        if (mathBody.length > 0) {
          rawBlocks.push({ kind: "math", text: mathBody });
        }
        continue;
      }
    }

    const singleLineMathMatch = /^\$\$([^\n$]+?)\$\$$/.exec(trimmed);
    if (singleLineMathMatch !== null) {
      const mathBody = (singleLineMathMatch[1] ?? "").trim();
      advanceContainerState(containerState, line);
      index += 1;
      if (mathBody.length > 0) {
        rawBlocks.push({ kind: "math", text: mathBody });
      }
      continue;
    }

    const headingMatch = /^(#{1,6})\s+([\s\S]+)$/.exec(trimmed);
    if (headingMatch !== null) {
      const hashes = headingMatch[1] ?? "#";
      const rawHeading = (headingMatch[2] ?? "").replace(/(?:^|\s+)#+\s*$/, "");
      const content = projectInlineMarkdown(rawHeading);
      if (content.text.length > 0) {
        rawBlocks.push({
          kind: "heading",
          level: hashes.length,
          text: content.text,
          ...(content.inlineSpans.length > 0
            ? { inlineSpans: content.inlineSpans }
            : {}),
          ...(content.mediaAnchors.length > 0
            ? { mediaAnchors: content.mediaAnchors, mediaPlacement: "inline" }
            : {}),
        });
      } else if (content.mediaAnchors.length > 0) {
        pushStandaloneMedia(content.mediaAnchors);
      }
      advanceContainerState(containerState, line);
      index += 1;
      continue;
    }

    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (index < lines.length) {
        const rawCurrent = lines[index] ?? "";
        const current = rawCurrent.trim();
        if (!current.startsWith(">")) {
          break;
        }
        advanceContainerState(containerState, rawCurrent);
        const stripped = current.replace(/^>+\s?/, "").trim();
        if (stripped.length > 0) {
          quoteLines.push(stripped);
        }
        index += 1;
      }
      const quote = projectInlineMarkdown(quoteLines.join(" "));
      if (quote.text.length > 0) {
        rawBlocks.push({
          kind: "blockquote",
          text: quote.text,
          ...(quote.inlineSpans.length > 0
            ? { inlineSpans: quote.inlineSpans }
            : {}),
          ...(quote.mediaAnchors.length > 0
            ? { mediaAnchors: quote.mediaAnchors, mediaPlacement: "inline" }
            : {}),
        });
      } else if (quote.mediaAnchors.length > 0) {
        pushStandaloneMedia(quote.mediaAnchors);
      }
      continue;
    }

    const unorderedMatch = /^[-*+]\s+([\s\S]+)$/.exec(trimmed);
    if (unorderedMatch !== null) {
      advanceContainerState(containerState, line, true);
      const item = projectInlineMarkdown(unorderedMatch[1] ?? "");
      if (item.text.length > 0) {
        rawBlocks.push({
          kind: "list_item",
          ordered: false,
          text: item.text,
          ...(item.inlineSpans.length > 0
            ? { inlineSpans: item.inlineSpans }
            : {}),
          ...(item.mediaAnchors.length > 0
            ? { mediaAnchors: item.mediaAnchors, mediaPlacement: "inline" }
            : {}),
        });
      } else if (item.mediaAnchors.length > 0) {
        pushStandaloneMedia(item.mediaAnchors);
      }
      index += 1;
      continue;
    }

    const orderedMatch = /^(\d+)[.)]\s+([\s\S]+)$/.exec(trimmed);
    if (orderedMatch !== null) {
      advanceContainerState(containerState, line, true);
      const orderIndex = Number.parseInt(orderedMatch[1] ?? "1", 10);
      const item = projectInlineMarkdown(orderedMatch[2] ?? "");
      if (item.text.length > 0) {
        rawBlocks.push({
          kind: "list_item",
          ordered: true,
          orderIndex: Number.isFinite(orderIndex) ? orderIndex : 1,
          text: item.text,
          ...(item.inlineSpans.length > 0
            ? { inlineSpans: item.inlineSpans }
            : {}),
          ...(item.mediaAnchors.length > 0
            ? { mediaAnchors: item.mediaAnchors, mediaPlacement: "inline" }
            : {}),
        });
      } else if (item.mediaAnchors.length > 0) {
        pushStandaloneMedia(item.mediaAnchors);
      }
      index += 1;
      continue;
    }

    const paragraphLines: string[] = [];
    while (index < lines.length) {
      const rawCurrent = lines[index] ?? "";
      const current = rawCurrent.trim();
      if (startsParagraphInterrupt(rawCurrent, current, index)) {
        break;
      }
      advanceContainerState(containerState, rawCurrent);
      paragraphLines.push(current);
      index += 1;
    }
    if (paragraphLines.length === 0) {
      advanceContainerState(containerState, line);
      paragraphLines.push(trimmed);
      index += 1;
    }
    const rawParagraph = paragraphLines.join(" ");
    const paragraph = projectInlineMarkdown(rawParagraph);
    if (paragraph.text.length > 0) {
      const placement: "block" | "inline" =
        paragraph.mediaAnchors.length > 0 &&
        isStandaloneMediaMarkdown(rawParagraph)
          ? "block"
          : "inline";
      rawBlocks.push({
        kind: "paragraph",
        text: paragraph.text,
        ...(paragraph.inlineSpans.length > 0
          ? { inlineSpans: paragraph.inlineSpans }
          : {}),
        ...(paragraph.mediaAnchors.length > 0
          ? { mediaAnchors: paragraph.mediaAnchors, mediaPlacement: placement }
          : {}),
      });
    } else if (paragraph.mediaAnchors.length > 0) {
      pushStandaloneMedia(paragraph.mediaAnchors);
    }
  }

  const standaloneByAfterBlock = new Map<number, RawStandaloneMediaEntry[]>();
  for (const entry of standaloneMedia) {
    const list = standaloneByAfterBlock.get(entry.afterRawBlockIndex) ?? [];
    list.push(entry);
    standaloneByAfterBlock.set(entry.afterRawBlockIndex, list);
  }

  const blocks: ReaderBlock[] = [];
  const media: ReaderMediaSlot[] = [];
  const parts: string[] = [];
  let cursor = 0;

  const flushStandaloneAfter = (afterIndex: number, anchorOffset: number) => {
    const entries = standaloneByAfterBlock.get(afterIndex);
    if (entries === undefined) return;
    for (const entry of entries) {
      media.push({
        id: `media-${media.length}`,
        mediaId: entry.mediaId,
        alt: entry.alt,
        anchorOffset,
        blockId: null,
        afterBlockIndex: afterIndex,
        placement: "block",
      });
    }
  };

  flushStandaloneAfter(-1, 0);

  for (let blockIdx = 0; blockIdx < rawBlocks.length; blockIdx += 1) {
    const raw = rawBlocks[blockIdx];
    if (raw === undefined) continue;
    if (blocks.length > 0) {
      parts.push("\n\n");
      cursor += 2;
    }
    const startOffset = cursor;
    const endOffset = startOffset + raw.text.length;
    parts.push(raw.text);
    cursor = endOffset;
    const globalInlineSpans =
      raw.inlineSpans !== undefined && raw.inlineSpans.length > 0
        ? raw.inlineSpans.map((span) => ({
            ...span,
            startOffset: startOffset + span.startOffset,
            endOffset: startOffset + span.endOffset,
          }))
        : undefined;
    const blockId = `block-${blockIdx}`;
    blocks.push({
      id: blockId,
      kind: raw.kind,
      ...(raw.level !== undefined ? { level: raw.level } : {}),
      ...(raw.ordered !== undefined ? { ordered: raw.ordered } : {}),
      ...(raw.orderIndex !== undefined ? { orderIndex: raw.orderIndex } : {}),
      ...(raw.language !== undefined ? { language: raw.language } : {}),
      text: raw.text,
      startOffset,
      endOffset,
      ...(globalInlineSpans !== undefined
        ? { inlineSpans: globalInlineSpans }
        : {}),
    });
    if (raw.mediaAnchors !== undefined && raw.mediaAnchors.length > 0) {
      const placement = raw.mediaPlacement ?? "inline";
      for (const anchor of raw.mediaAnchors) {
        media.push({
          id: `media-${media.length}`,
          mediaId: anchor.mediaId,
          alt: anchor.alt,
          anchorOffset: startOffset + anchor.localOffset,
          blockId,
          afterBlockIndex: blockIdx,
          placement,
        });
      }
    }
    flushStandaloneAfter(blockIdx, endOffset);
  }

  return {
    plainText: parts.join(""),
    blocks,
    media,
  };
}

function inlineSpansParityEqual(
  a: readonly ReaderInlineStyleSpan[] | undefined,
  b: readonly ReaderInlineStyleSpan[] | undefined,
): boolean {
  const listA = a ?? [];
  const listB = b ?? [];
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i += 1) {
    const sa = listA[i];
    const sb = listB[i];
    if (sa === undefined || sb === undefined) return false;
    if (
      sa.startOffset !== sb.startOffset ||
      sa.endOffset !== sb.endOffset ||
      sa.bold !== sb.bold ||
      sa.italic !== sb.italic ||
      sa.strike !== sb.strike ||
      sa.code !== sb.code ||
      sa.sup !== sb.sup ||
      sa.sub !== sb.sub ||
      sa.math !== sb.math ||
      sa.href !== sb.href
    ) {
      return false;
    }
  }
  return true;
}

/** Returns true when two ReaderProjections have byte-identical plainText, block boundaries, and inline spans. */
export function areProjectionsParityEqual(
  before: ReaderProjection,
  after: ReaderProjection,
): boolean {
  if (before.plainText !== after.plainText) return false;
  if (before.blocks.length !== after.blocks.length) return false;
  for (let i = 0; i < before.blocks.length; i += 1) {
    const ba = before.blocks[i];
    const bb = after.blocks[i];
    if (ba === undefined || bb === undefined) return false;
    if (
      ba.id !== bb.id ||
      ba.kind !== bb.kind ||
      ba.level !== bb.level ||
      ba.ordered !== bb.ordered ||
      ba.orderIndex !== bb.orderIndex ||
      ba.language !== bb.language ||
      ba.startOffset !== bb.startOffset ||
      ba.endOffset !== bb.endOffset ||
      ba.text !== bb.text ||
      !inlineSpansParityEqual(ba.inlineSpans, bb.inlineSpans)
    ) {
      return false;
    }
  }
  return true;
}

/** Throws when two ReaderProjections diverge in plainText, block offsets, or inline spans. */
export function assertProjectionParity(
  before: ReaderProjection,
  after: ReaderProjection,
): void {
  if (before.plainText !== after.plainText) {
    throw new Error(
      `ReaderProjection parity mismatch: plainText length ${before.plainText.length} vs ${after.plainText.length}`,
    );
  }
  if (before.blocks.length !== after.blocks.length) {
    throw new Error(
      `ReaderProjection parity mismatch: block count ${before.blocks.length} vs ${after.blocks.length}`,
    );
  }
  for (let i = 0; i < before.blocks.length; i += 1) {
    const ba = before.blocks[i];
    const bb = after.blocks[i];
    if (ba === undefined || bb === undefined) {
      throw new Error(`ReaderProjection parity mismatch at block ${i}`);
    }
    if (
      ba.id !== bb.id ||
      ba.kind !== bb.kind ||
      ba.level !== bb.level ||
      ba.ordered !== bb.ordered ||
      ba.orderIndex !== bb.orderIndex ||
      ba.language !== bb.language ||
      ba.startOffset !== bb.startOffset ||
      ba.endOffset !== bb.endOffset ||
      ba.text !== bb.text ||
      !inlineSpansParityEqual(ba.inlineSpans, bb.inlineSpans)
    ) {
      throw new Error(
        `ReaderProjection parity mismatch at block ${ba.id} (${ba.startOffset}..${ba.endOffset})`,
      );
    }
  }
}

/** Splits a ReaderBlock around anchored media slots for shared Web and iOS rendering. */
export function segmentReaderBlock(
  block: ReaderBlock,
  mediaSlots: readonly ReaderMediaSlot[],
): readonly ReaderBlockMediaSegment[] {
  const attached = mediaSlots
    .filter((slot) => slot.blockId === block.id)
    .sort((a, b) => a.anchorOffset - b.anchorOffset);

  if (attached.length === 0) {
    return [
      {
        kind: "text",
        startOffset: block.startOffset,
        endOffset: block.endOffset,
        text: block.text,
      },
    ];
  }

  const segments: ReaderBlockMediaSegment[] = [];
  let cursor = block.startOffset;

  for (const slot of attached) {
    const slotStart = Math.max(
      cursor,
      Math.min(block.endOffset, slot.anchorOffset),
    );
    if (slotStart > cursor) {
      segments.push({
        kind: "text",
        startOffset: cursor,
        endOffset: slotStart,
        text: block.text.slice(
          cursor - block.startOffset,
          slotStart - block.startOffset,
        ),
      });
    }
    const slotEnd = Math.min(block.endOffset, slotStart + slot.alt.length);
    segments.push({
      kind: "media",
      slot,
      startOffset: slotStart,
      endOffset: slotEnd,
    });
    cursor = Math.max(cursor, slotEnd);
  }

  if (cursor < block.endOffset) {
    segments.push({
      kind: "text",
      startOffset: cursor,
      endOffset: block.endOffset,
      text: block.text.slice(
        cursor - block.startOffset,
        block.endOffset - block.startOffset,
      ),
    });
  }

  return segments;
}

/** Builds a bidirectional offset map between Reader plainText and native UITextView text containing U+FFFC attachments. */
export function buildAttachmentOffsetMap(
  plainTextLength: number,
  attachmentPlainOffsets: readonly number[],
): AttachmentOffsetMap {
  const safeLen = Math.max(0, plainTextLength);
  const sorted = attachmentPlainOffsets
    .map((offset) => Math.max(0, Math.min(safeLen, offset)))
    .sort((a, b) => a - b);
  const nativeTextLength = safeLen + sorted.length;

  const plainOffsetToNative = (plainOffset: number): number => {
    const clamped = Math.max(0, Math.min(safeLen, plainOffset));
    let inserted = 0;
    for (const offset of sorted) {
      if (offset <= clamped) {
        inserted += 1;
      } else {
        break;
      }
    }
    return clamped + inserted;
  };

  const nativeOffsetToPlain = (nativeOffset: number): number => {
    const clamped = Math.max(0, Math.min(nativeTextLength, nativeOffset));
    let attachmentsBefore = 0;
    for (let idx = 0; idx < sorted.length; idx += 1) {
      const plainPos = sorted[idx];
      if (plainPos === undefined) break;
      const nativePos = plainPos + idx;
      if (nativePos < clamped) {
        attachmentsBefore += 1;
      } else {
        break;
      }
    }
    return Math.max(0, Math.min(safeLen, clamped - attachmentsBefore));
  };

  const nativeRangeToPlainRange = (
    nativeStart: number,
    nativeEnd: number,
  ): { readonly startOffset: number; readonly endOffset: number } => {
    const startOffset = nativeOffsetToPlain(Math.min(nativeStart, nativeEnd));
    const endOffset = nativeOffsetToPlain(Math.max(nativeStart, nativeEnd));
    return { startOffset, endOffset: Math.max(startOffset, endOffset) };
  };

  return {
    plainTextLength: safeLen,
    nativeTextLength,
    plainOffsetToNative,
    nativeOffsetToPlain,
    nativeRangeToPlainRange,
  };
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function sliceSurrogateSafe(text: string, start: number, end: number): string {
  let safeStart = Math.max(0, start);
  let safeEnd = Math.min(text.length, end);
  if (safeStart < safeEnd && isLowSurrogate(text.charCodeAt(safeStart))) {
    safeStart += 1;
  }
  if (safeEnd > safeStart && isHighSurrogate(text.charCodeAt(safeEnd - 1))) {
    safeEnd -= 1;
  }
  return text.slice(safeStart, safeEnd);
}

/** Builds a validated HighlightAnchor from exact UTF-16 offsets inside a projected reader plainText. */
export function buildHighlightAnchor(input: {
  readonly snapshotId: string;
  readonly plainText: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly contextLength?: number;
}): Result<HighlightAnchor, "invalid_range" | "empty_selection"> {
  const { snapshotId, plainText, startOffset, endOffset } = input;
  if (
    !Number.isInteger(startOffset) ||
    !Number.isInteger(endOffset) ||
    startOffset < 0 ||
    endOffset <= startOffset ||
    endOffset > plainText.length
  ) {
    return { ok: false, error: "invalid_range" };
  }

  const exact = plainText.slice(startOffset, endOffset);
  if (exact.trim().length === 0) {
    return { ok: false, error: "empty_selection" };
  }

  const contextLength = Math.min(
    500,
    Math.max(0, input.contextLength ?? DEFAULT_ANCHOR_CONTEXT_LENGTH),
  );
  const prefix = sliceSurrogateSafe(
    plainText,
    Math.max(0, startOffset - contextLength),
    startOffset,
  );
  const suffix = sliceSurrogateSafe(
    plainText,
    endOffset,
    Math.min(plainText.length, endOffset + contextLength),
  );

  const parsed = HighlightAnchorSchema.safeParse({
    snapshotId,
    exact,
    prefix,
    suffix,
    startOffset,
    endOffset,
  });
  if (!parsed.success) {
    return { ok: false, error: "invalid_range" };
  }
  return { ok: true, value: parsed.data };
}

function commonSuffixLength(a: string, b: string): number {
  let matched = 0;
  let ia = a.length - 1;
  let ib = b.length - 1;
  while (ia >= 0 && ib >= 0 && a[ia] === b[ib]) {
    matched += 1;
    ia -= 1;
    ib -= 1;
  }
  return matched;
}

function commonPrefixLength(a: string, b: string): number {
  let matched = 0;
  const limit = Math.min(a.length, b.length);
  while (matched < limit && a[matched] === b[matched]) {
    matched += 1;
  }
  return matched;
}

function findAllOccurrences(
  haystack: string,
  needle: string,
): readonly number[] {
  if (needle.length === 0) return [];
  const starts: number[] = [];
  let cursor = 0;
  while (cursor <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, cursor);
    if (found === -1) break;
    starts.push(found);
    cursor = found + 1;
  }
  return starts;
}

function isUnicodeWordCharAt(text: string, index: number): boolean {
  if (index < 0 || index >= text.length) {
    return false;
  }
  const cp = text.codePointAt(index);
  return (
    cp !== undefined && /[\p{L}\p{N}\p{M}_]/u.test(String.fromCodePoint(cp))
  );
}

function isUnicodeWordCharBefore(text: string, index: number): boolean {
  if (index <= 0 || index > text.length) {
    return false;
  }
  let pos = index - 1;
  const cu = text.charCodeAt(pos);
  if (pos > 0 && cu >= 0xdc00 && cu <= 0xdfff) {
    const prevCu = text.charCodeAt(pos - 1);
    if (prevCu >= 0xd800 && prevCu <= 0xdbff) {
      pos -= 1;
    }
  }
  return isUnicodeWordCharAt(text, pos);
}

function flattenSingleLineBreaksWithOffsets(input: string): {
  readonly flattened: string;
  readonly origStarts: readonly number[];
  readonly origEnds: readonly number[];
} {
  const chars: string[] = [];
  const origStarts: number[] = [];
  const origEnds: number[] = [];

  let i = 0;
  while (i < input.length) {
    const ch = input[i] ?? "";
    if (ch === " " || ch === "\t" || ch === "\n") {
      const runStart = i;
      let newlineCount = 0;
      while (i < input.length) {
        const next = input[i] ?? "";
        if (next === "\n") {
          newlineCount += 1;
          i += 1;
        } else if (next === " " || next === "\t") {
          i += 1;
        } else {
          break;
        }
      }
      if (newlineCount <= 1) {
        chars.push(" ");
        origStarts.push(runStart);
        origEnds.push(i);
      } else {
        chars.push("\n", "\n");
        origStarts.push(runStart, runStart + 1);
        origEnds.push(runStart + 1, i);
      }
      continue;
    }
    chars.push(ch);
    origStarts.push(i);
    origEnds.push(i + 1);
    i += 1;
  }

  return {
    flattened: chars.join(""),
    origStarts,
    origEnds,
  };
}

function hasFlattenableWhitespace(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 32 || code === 9 || code === 10) {
      const runStart = i;
      let newlines = 0;
      let hasTab = false;
      while (i < text.length) {
        const next = text.charCodeAt(i);
        if (next === 10) {
          newlines += 1;
          i += 1;
        } else if (next === 9) {
          hasTab = true;
          i += 1;
        } else if (next === 32) {
          i += 1;
        } else {
          break;
        }
      }
      if (newlines === 1) {
        return true;
      }
      if (newlines === 0 && (hasTab || i - runStart > 1)) {
        return true;
      }
      if (newlines >= 2 && (newlines > 2 || i - runStart > 2)) {
        return true;
      }
      continue;
    }
    i += 1;
  }
  return false;
}

const INLINE_MARKDOWN_TRIGGER_RE =
  /(?<!\\)`|\$|\\[\\`*_{}[\]()#+\-.!>~|]|\[[^\]]*\]\(|<\/?su[bp]>|\*\*|__|~~|\*[^*\s]|_[^_\s]/i;

const LEGACY_BLOCK_MARKDOWN_TRIGGER_RE =
  /(?:^|\n)[^\S\n]*(?:#{1,6}[^\S\n]+\S|>|[-*+][^\S\n]+\S|\d+[.)][^\S\n]+\S|(?:`{3,}|~{3,})|[-*_][^\S\n]*[-*_][^\S\n]*[-*_]|\$\$)/;

interface TextOffsetMap {
  readonly text: string;
  readonly origStarts: readonly number[];
  readonly origEnds: readonly number[];
}

const HIGHLIGHT_INDEX_STATE = Symbol("almetia.highlightResolutionIndex");

interface HighlightResolutionState {
  lowerPlain: string | undefined;
  flattenedComputed: boolean;
  flattened: TextOffsetMap | null;
  inlineComputed: boolean;
  inlineMigrated: TextOffsetMap | null;
  indentedListCodeComputed: boolean;
  indentedListCode: TextOffsetMap | null;
}

export interface HighlightResolutionIndex {
  readonly plainText: string;
  readonly [HIGHLIGHT_INDEX_STATE]: HighlightResolutionState;
}

/** Builds a lazy per-projection index shared across Highlight anchor resolutions for one plainText. */
export function createHighlightResolutionIndex(
  plainText: string,
): HighlightResolutionIndex {
  return {
    plainText,
    [HIGHLIGHT_INDEX_STATE]: {
      lowerPlain: undefined,
      flattenedComputed: false,
      flattened: null,
      inlineComputed: false,
      inlineMigrated: null,
      indentedListCodeComputed: false,
      indentedListCode: null,
    },
  };
}

function hasSingleLineBreak(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      const prevIsNl = i > 0 && text.charCodeAt(i - 1) === 10;
      const nextIsNl = i + 1 < text.length && text.charCodeAt(i + 1) === 10;
      if (!prevIsNl && !nextIsNl) {
        return true;
      }
    }
  }
  return false;
}

function buildFlattenedMap(plainText: string): TextOffsetMap | null {
  if (!hasFlattenableWhitespace(plainText)) {
    return null;
  }
  const flat = flattenSingleLineBreaksWithOffsets(plainText);
  return {
    text: flat.flattened,
    origStarts: flat.origStarts,
    origEnds: flat.origEnds,
  };
}

interface OffsetLineEntry {
  readonly raw: string;
  readonly start: number;
  readonly trimmed: string;
  readonly trimStart: number;
}

function splitLinesWithOffsets(text: string): {
  readonly entries: readonly OffsetLineEntry[];
  readonly rawLines: readonly string[];
} {
  const entries: OffsetLineEntry[] = [];
  const rawLines: string[] = [];
  let lineStart = 0;
  while (lineStart <= text.length) {
    const nl = text.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? text.length : nl;
    const raw = text.slice(lineStart, lineEnd);
    const trimStart = raw.length - raw.trimStart().length;
    const trimmed = raw.trim();
    entries.push({ raw, start: lineStart, trimmed, trimStart });
    rawLines.push(raw);
    if (nl === -1) {
      break;
    }
    lineStart = nl + 1;
  }
  return { entries, rawLines };
}

function dedentLines(text: string): string {
  return text.replace(/(?:^|\n)[ \t]+/g, (match) =>
    match.startsWith("\n") ? "\n" : "",
  );
}

function buildLegacyBlockOffsetMap(
  plainText: string,
  splitFirstLineOnMultilineBlocks: boolean,
): TextOffsetMap | null {
  if (splitFirstLineOnMultilineBlocks) {
    if (!hasSingleLineBreak(plainText)) {
      return null;
    }
  } else if (
    !INLINE_MARKDOWN_TRIGGER_RE.test(plainText) &&
    !LEGACY_BLOCK_MARKDOWN_TRIGGER_RE.test(plainText)
  ) {
    return null;
  }
  const { entries: lines, rawLines } = splitLinesWithOffsets(plainText);
  const parts: string[] = [];
  const origStarts: number[] = [];
  const origEnds: number[] = [];
  let hasEmittedBlock = false;
  let prevBlockOrigEnd = 0;
  let changedAny = false;

  const appendBlock = (
    text: string,
    starts: readonly number[],
    ends: readonly number[],
    fallbackStart: number,
    fallbackEnd: number,
  ): void => {
    if (text.length === 0) return;
    const firstStart = starts[0] ?? fallbackStart;
    if (hasEmittedBlock) {
      const sepStart = prevBlockOrigEnd;
      const sepEnd = Math.max(sepStart, firstStart);
      const sepMid = Math.min(sepStart + 1, sepEnd);
      parts.push("\n\n");
      origStarts.push(sepStart, sepMid);
      origEnds.push(sepMid, sepEnd);
    }
    parts.push(text);
    for (let i = 0; i < text.length; i += 1) {
      origStarts.push(starts[i] ?? fallbackStart);
      origEnds.push(ends[i] ?? fallbackEnd);
    }
    hasEmittedBlock = true;
    prevBlockOrigEnd = ends[text.length - 1] ?? fallbackEnd;
  };

  const appendInlineItems = (
    items: readonly { readonly text: string; readonly start: number }[],
    blockFallbackStart: number,
    blockFallbackEnd: number,
  ): void => {
    if (items.length === 0) return;
    if (items.length === 1) {
      const only = items[0];
      if (only === undefined || only.text.length === 0) return;
      if (
        !INLINE_MARKDOWN_TRIGGER_RE.test(only.text) &&
        !hasFlattenableWhitespace(only.text)
      ) {
        const trimStart = only.text.length - only.text.trimStart().length;
        const trimEnd = Math.max(trimStart, only.text.trimEnd().length);
        const sliced = only.text.slice(trimStart, trimEnd);
        if (sliced.length === 0) return;
        const starts: number[] = [];
        const ends: number[] = [];
        const base = only.start + trimStart;
        for (let i = 0; i < sliced.length; i += 1) {
          starts.push(base + i);
          ends.push(base + i + 1);
        }
        appendBlock(sliced, starts, ends, base, base + sliced.length);
        return;
      }
    }
    const joinedParts: string[] = [];
    const joinedStarts: number[] = [];
    const joinedEnds: number[] = [];
    for (let idx = 0; idx < items.length; idx += 1) {
      const item = items[idx];
      if (item === undefined) continue;
      if (idx > 0) {
        const prev = items[idx - 1];
        const gapStart =
          prev !== undefined ? prev.start + prev.text.length : item.start;
        joinedParts.push(" ");
        joinedStarts.push(gapStart);
        joinedEnds.push(Math.max(gapStart, item.start));
      }
      joinedParts.push(item.text);
      for (let i = 0; i < item.text.length; i += 1) {
        joinedStarts.push(item.start + i);
        joinedEnds.push(item.start + i + 1);
      }
    }
    const joined = joinedParts.join("");
    if (
      !INLINE_MARKDOWN_TRIGGER_RE.test(joined) &&
      !hasFlattenableWhitespace(joined)
    ) {
      const trimStart = joined.length - joined.trimStart().length;
      const trimEnd = Math.max(trimStart, joined.trimEnd().length);
      const sliced = joined.slice(trimStart, trimEnd);
      appendBlock(
        sliced,
        joinedStarts.slice(trimStart, trimEnd),
        joinedEnds.slice(trimStart, trimEnd),
        blockFallbackStart,
        blockFallbackEnd,
      );
      return;
    }
    const projected = projectInlineMarkdown(joined, {
      origStarts: joinedStarts,
      origEnds: joinedEnds,
    });
    if (projected.text !== joined) {
      changedAny = true;
    }
    appendBlock(
      projected.text,
      projected.origStarts ?? joinedStarts,
      projected.origEnds ?? joinedEnds,
      blockFallbackStart,
      blockFallbackEnd,
    );
  };

  const appendLegacyRange = (startIndex: number, endIndex: number): void => {
    let index = startIndex;
    while (index < endIndex) {
      const line = lines[index];
      if (line === undefined) break;
      const { trimmed } = line;

      if (trimmed.length === 0) {
        index += 1;
        continue;
      }

      if (isHorizontalRule(trimmed)) {
        changedAny = true;
        index += 1;
        continue;
      }

      const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
      if (fenceMatch !== null) {
        changedAny = true;
        const fence = fenceMatch[1] ?? "```";
        const fenceChar = fence[0] ?? "`";
        const fenceLen = fence.length;
        const fencePrefix = fenceChar.repeat(fenceLen);
        const codeChars: string[] = [];
        const codeStarts: number[] = [];
        const codeEnds: number[] = [];
        let prevLineEnd = line.start + line.raw.length;
        let hasCodeLine = false;
        index += 1;
        while (index < endIndex) {
          const candidate = lines[index];
          if (candidate === undefined) break;
          const closeTrimmed = candidate.trimmed;
          if (
            closeTrimmed.startsWith(fencePrefix) &&
            closeTrimmed.replaceAll(fenceChar, "").trim().length === 0
          ) {
            index += 1;
            break;
          }
          if (hasCodeLine) {
            codeChars.push("\n");
            codeStarts.push(prevLineEnd);
            codeEnds.push(candidate.start);
          }
          for (let i = candidate.trimStart; i < candidate.raw.length; i += 1) {
            codeChars.push(candidate.raw[i] ?? "");
            codeStarts.push(candidate.start + i);
            codeEnds.push(candidate.start + i + 1);
          }
          prevLineEnd = candidate.start + candidate.raw.length;
          hasCodeLine = true;
          index += 1;
        }
        const rawCode = codeChars.join("");
        const codeText = rawCode.trimEnd();
        if (codeText.length > 0) {
          appendBlock(
            codeText,
            codeStarts.slice(0, codeText.length),
            codeEnds.slice(0, codeText.length),
            line.start,
            prevLineEnd,
          );
        }
        continue;
      }

      if (trimmed === "$$") {
        const closingIdx = findClosingDisplayMathIndex(
          rawLines,
          index,
          endIndex,
        );
        if (closingIdx !== -1) {
          changedAny = true;
          const mathChars: string[] = [];
          const mathStarts: number[] = [];
          const mathEnds: number[] = [];
          let prevEnd = line.start + line.raw.length;
          for (let scan = index + 1; scan < closingIdx; scan += 1) {
            const entry = lines[scan];
            if (entry === undefined) continue;
            if (scan > index + 1) {
              mathChars.push("\n");
              mathStarts.push(prevEnd);
              mathEnds.push(entry.start);
            }
            for (let i = entry.trimStart; i < entry.raw.length; i += 1) {
              mathChars.push(entry.raw[i] ?? "");
              mathStarts.push(entry.start + i);
              mathEnds.push(entry.start + i + 1);
            }
            prevEnd = entry.start + entry.raw.length;
          }
          const joinedMath = mathChars.join("");
          const mStart = joinedMath.length - joinedMath.trimStart().length;
          const mEnd = Math.max(mStart, joinedMath.trimEnd().length);
          const mathBody = joinedMath.slice(mStart, mEnd);
          index = closingIdx + 1;
          if (mathBody.length > 0) {
            appendBlock(
              mathBody,
              mathStarts.slice(mStart, mEnd),
              mathEnds.slice(mStart, mEnd),
              line.start,
              prevEnd,
            );
          }
          continue;
        }
      }

      const singleLineMathMatch = /^\$\$([^\n$]+?)\$\$$/.exec(trimmed);
      if (singleLineMathMatch !== null) {
        changedAny = true;
        const innerRaw = singleLineMathMatch[1] ?? "";
        const mStart = innerRaw.length - innerRaw.trimStart().length;
        const mEnd = Math.max(mStart, innerRaw.trimEnd().length);
        const mathBody = innerRaw.slice(mStart, mEnd);
        const base = line.start + line.trimStart + 2 + mStart;
        index += 1;
        if (mathBody.length > 0) {
          const starts: number[] = [];
          const ends: number[] = [];
          for (let i = 0; i < mathBody.length; i += 1) {
            starts.push(base + i);
            ends.push(base + i + 1);
          }
          appendBlock(mathBody, starts, ends, base, base + mathBody.length);
        }
        continue;
      }

      const headingMatch = /^(#{1,6}\s+)([\s\S]+)$/.exec(trimmed);
      if (headingMatch !== null) {
        changedAny = true;
        const prefixLen = (headingMatch[1] ?? "# ").length;
        const rawHeading = (headingMatch[2] ?? "").replace(
          /(?:^|\s+)#+\s*$/,
          "",
        );
        const bodyStart = line.start + line.trimStart + prefixLen;
        appendInlineItems(
          [{ text: rawHeading, start: bodyStart }],
          bodyStart,
          line.start + line.raw.length,
        );
        index += 1;
        continue;
      }

      if (trimmed.startsWith(">")) {
        changedAny = true;
        const quoteItems: { readonly text: string; readonly start: number }[] =
          [];
        const blockStart = line.start;
        let blockEnd = line.start + line.raw.length;
        while (index < endIndex) {
          const entry = lines[index];
          if (entry === undefined || !entry.trimmed.startsWith(">")) {
            break;
          }
          const markerMatch = /^>+\s?/.exec(entry.trimmed);
          const markerLen = markerMatch !== null ? markerMatch[0].length : 1;
          const afterMarker = entry.trimmed.slice(markerLen);
          const innerLead = afterMarker.length - afterMarker.trimStart().length;
          const stripped = afterMarker.trim();
          if (stripped.length > 0) {
            quoteItems.push({
              text: stripped,
              start: entry.start + entry.trimStart + markerLen + innerLead,
            });
          }
          blockEnd = entry.start + entry.raw.length;
          index += 1;
        }
        appendInlineItems(quoteItems, blockStart, blockEnd);
        continue;
      }

      const unorderedMatch = /^([-*+]\s+)([\s\S]+)$/.exec(trimmed);
      if (unorderedMatch !== null) {
        changedAny = true;
        const prefixLen = (unorderedMatch[1] ?? "- ").length;
        const bodyStart = line.start + line.trimStart + prefixLen;
        appendInlineItems(
          [{ text: unorderedMatch[2] ?? "", start: bodyStart }],
          bodyStart,
          line.start + line.raw.length,
        );
        index += 1;
        continue;
      }

      const orderedMatch = /^(\d+[.)]\s+)([\s\S]+)$/.exec(trimmed);
      if (orderedMatch !== null) {
        changedAny = true;
        const prefixLen = (orderedMatch[1] ?? "1. ").length;
        const bodyStart = line.start + line.trimStart + prefixLen;
        appendInlineItems(
          [{ text: orderedMatch[2] ?? "", start: bodyStart }],
          bodyStart,
          line.start + line.raw.length,
        );
        index += 1;
        continue;
      }

      const paragraphItems: {
        readonly text: string;
        readonly start: number;
      }[] = [];
      const blockStart = line.start;
      let blockEnd = line.start + line.raw.length;
      while (index < endIndex) {
        const entry = lines[index];
        if (entry === undefined) break;
        const current = entry.trimmed;
        const startsClosedDisplayMath =
          current === "$$" &&
          findClosingDisplayMathIndex(rawLines, index, endIndex) !== -1;
        if (
          current.length === 0 ||
          isHorizontalRule(current) ||
          /^(`{3,}|~{3,})/.test(current) ||
          startsClosedDisplayMath ||
          /^\$\$[^\n$]+?\$\$$/.test(current) ||
          /^#{1,6}\s+/.test(current) ||
          current.startsWith(">") ||
          /^[-*+]\s+/.test(current) ||
          /^\d+[.)]\s+/.test(current)
        ) {
          break;
        }
        paragraphItems.push({
          text: current,
          start: entry.start + entry.trimStart,
        });
        blockEnd = entry.start + entry.raw.length;
        index += 1;
      }
      if (paragraphItems.length === 0) {
        paragraphItems.push({
          text: trimmed,
          start: line.start + line.trimStart,
        });
        blockEnd = line.start + line.raw.length;
        index += 1;
      }
      appendInlineItems(paragraphItems, blockStart, blockEnd);
    }
  };

  if (!splitFirstLineOnMultilineBlocks) {
    appendLegacyRange(0, lines.length);
  } else {
    let cursor = 0;
    while (cursor < lines.length) {
      while (
        cursor < lines.length &&
        (lines[cursor]?.trimmed.length ?? 0) === 0
      ) {
        cursor += 1;
      }
      if (cursor >= lines.length) break;
      const blockStart = cursor;
      while (
        cursor < lines.length &&
        (lines[cursor]?.trimmed.length ?? 0) > 0
      ) {
        cursor += 1;
      }
      const blockEnd = cursor;
      const firstLine = lines[blockStart];
      if (firstLine === undefined) continue;
      if (blockEnd - blockStart === 1) {
        appendInlineItems(
          [
            {
              text: firstLine.trimmed,
              start: firstLine.start + firstLine.trimStart,
            },
          ],
          firstLine.start,
          firstLine.start + firstLine.raw.length,
        );
      } else {
        changedAny = true;
        appendInlineItems(
          [
            {
              text: firstLine.trimmed,
              start: firstLine.start + firstLine.trimStart,
            },
          ],
          firstLine.start,
          firstLine.start + firstLine.raw.length,
        );
        appendLegacyRange(blockStart + 1, blockEnd);
      }
    }
  }

  if (!changedAny) {
    return null;
  }
  const migratedText = parts.join("");
  if (migratedText === plainText) {
    return null;
  }
  return {
    text: migratedText,
    origStarts,
    origEnds,
  };
}

function buildInlineMigratedMap(plainText: string): TextOffsetMap | null {
  return buildLegacyBlockOffsetMap(plainText, false);
}

function buildIndentedListCodeMap(plainText: string): TextOffsetMap | null {
  return buildLegacyBlockOffsetMap(plainText, true);
}

function hasWholeWordInPrefixMatch(
  target: string,
  actual: string,
  matchedLen: number,
  mayBeTruncated = false,
): boolean {
  let effectiveLen = matchedLen;
  while (
    effectiveLen > 0 &&
    isLowSurrogate(actual.charCodeAt(actual.length - effectiveLen))
  ) {
    effectiveLen -= 1;
  }
  if (effectiveLen <= 0) {
    return false;
  }
  let matched = actual.slice(actual.length - effectiveLen);
  const targetStart = target.length - effectiveLen;
  const actualStart = actual.length - effectiveLen;
  const cutTarget =
    targetStart > 0 && isUnicodeWordCharBefore(target, targetStart);
  const cutActual =
    actualStart > 0 && isUnicodeWordCharBefore(actual, actualStart);
  if (
    (cutTarget || (cutActual && !(targetStart === 0 && mayBeTruncated))) &&
    isUnicodeWordCharAt(matched, 0)
  ) {
    matched = matched.replace(/^[\p{L}\p{N}\p{M}_]+/u, "");
  }
  return /[\p{L}\p{N}]/u.test(matched);
}

function hasWholeWordInSuffixMatch(
  target: string,
  actual: string,
  matchedLen: number,
  mayBeTruncated = false,
): boolean {
  let effectiveLen = matchedLen;
  while (
    effectiveLen > 0 &&
    isHighSurrogate(actual.charCodeAt(effectiveLen - 1))
  ) {
    effectiveLen -= 1;
  }
  if (effectiveLen <= 0) {
    return false;
  }
  let matched = actual.slice(0, effectiveLen);
  const cutTarget =
    effectiveLen < target.length && isUnicodeWordCharAt(target, effectiveLen);
  const cutActual =
    effectiveLen < actual.length && isUnicodeWordCharAt(actual, effectiveLen);
  if (
    (cutTarget ||
      (cutActual && !(effectiveLen === target.length && mayBeTruncated))) &&
    isUnicodeWordCharBefore(matched, matched.length)
  ) {
    matched = matched.replace(/[\p{L}\p{N}\p{M}_]+$/u, "");
  }
  return /[\p{L}\p{N}]/u.test(matched);
}

function stripLegacyFenceMarkers(text: string): string {
  return text
    .replace(
      /(?:^|\n\n)(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*(?:~+|`+)[^\n]*(?:\n\n|$)/g,
      (match) =>
        match.startsWith("\n\n") && match.endsWith("\n\n") ? "\n\n" : "",
    )
    .replace(/\n{3,}/g, "\n\n");
}

function normalizeLegacyFenceBoundaryPrefix(text: string): string {
  const breakIdx = text.lastIndexOf("\n\n");
  if (breakIdx === -1) {
    return text;
  }
  const head = text.slice(0, breakIdx);
  const tail = text.slice(breakIdx + 2);
  const projectedHead =
    head.length > 0 ? projectMarkdownToReaderText(head).plainText : "";
  if (head.length > 0 && projectedHead.length === 0) {
    return text;
  }
  const dedentedTail = dedentLines(tail);
  return `${projectedHead}\n\n${dedentedTail}`;
}

function normalizeLegacyFenceBoundarySuffix(text: string): string {
  const breakIdx = text.indexOf("\n\n");
  if (breakIdx === -1) {
    return text;
  }
  const head = text.slice(0, breakIdx);
  const tail = text.slice(breakIdx + 2);
  let dedentedHead = head;
  if (head.startsWith("\n")) {
    dedentedHead = dedentLines(head);
  } else {
    const firstNl = head.indexOf("\n");
    if (firstNl !== -1) {
      dedentedHead = `${head.slice(0, firstNl)}${dedentLines(head.slice(firstNl))}`;
    }
  }
  const projectedTail =
    tail.length > 0 ? projectMarkdownToReaderText(tail).plainText : "";
  if (tail.length > 0 && projectedTail.length === 0) {
    return text;
  }
  return `${dedentedHead}\n\n${projectedTail}`;
}

const LEGACY_FENCE_OPENER_BLOCK_RE =
  /^(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*(?:~+[^\n]*|`+[^`\n]*)$/;

const LEGACY_STRICT_FENCE_OPENER_BLOCK_RE =
  /^(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*(?:~{3,}[^\n]*|`{3,}[^`\n]*)$/;

function containsLegacyFenceOpenerLine(text: string): boolean {
  if (!text.includes("~") && !text.includes("`")) {
    return false;
  }
  for (const line of text.split("\n")) {
    if (
      indentColumnWidth(line) <= 3 &&
      (parseFenceOpener(line.trim()) !== null ||
        matchListItemFence(line) !== null)
    ) {
      return true;
    }
  }
  return false;
}

type LegacyOpenerBoundaryFallback = "none" | "doc_start" | "doc_end";

interface LegacyOpenerStrippedAnchor {
  readonly anchor: HighlightAnchor;
  readonly prefixMayBeTruncated: boolean;
  readonly suffixMayBeTruncated: boolean;
  readonly boundaryFallback: LegacyOpenerBoundaryFallback;
  readonly appliedCount: number;
  readonly exactAppliedCount: number;
  readonly strictAppliedCount: number;
}

function containsListItemFenceLine(text: string): boolean {
  if (!text.includes("~") && !text.includes("`")) {
    return false;
  }
  for (const line of text.split("\n")) {
    if (indentColumnWidth(line) <= 3 && matchListItemFence(line) !== null) {
      return true;
    }
  }
  return false;
}

function stripIndentColumnsWithOffset(
  line: string,
  maxColumns: number,
): {
  readonly text: string;
  readonly rawContentStartIdx: number;
  readonly leadingExpandedSpaces: number;
} {
  if (maxColumns <= 0) {
    return { text: line, rawContentStartIdx: 0, leadingExpandedSpaces: 0 };
  }
  let col = 0;
  let idx = 0;
  while (idx < line.length && col < maxColumns) {
    const ch = line[idx];
    if (ch === " ") {
      col += 1;
      idx += 1;
    } else if (ch === "\t") {
      const nextCol = col + (4 - (col % 4));
      if (nextCol > maxColumns) {
        const leadingExpandedSpaces = nextCol - maxColumns;
        return {
          text: " ".repeat(leadingExpandedSpaces) + line.slice(idx + 1),
          rawContentStartIdx: idx + 1,
          leadingExpandedSpaces,
        };
      }
      col = nextCol;
      idx += 1;
    } else {
      break;
    }
  }
  return {
    text: line.slice(idx),
    rawContentStartIdx: idx,
    leadingExpandedSpaces: 0,
  };
}

function projectTrappedFenceBlockForced(blockText: string): string {
  const lines = blockText.split("\n");
  const pieces: string[] = [];
  let lineIdx = 0;
  while (lineIdx < lines.length) {
    const line = lines[lineIdx] ?? "";
    const listFence =
      indentColumnWidth(line) <= 3 ? matchListItemFence(line, false) : null;
    if (listFence !== null) {
      const consumed = consumeFencedCodeBlock(
        lines,
        lineIdx,
        listFence.opener,
        listFence.listContentIndent,
        listFence.stripIndent,
      );
      if (consumed.block !== null && consumed.block.text.length > 0) {
        pieces.push(consumed.block.text);
      }
      lineIdx = consumed.nextIndex;
      continue;
    }
    const segStart = lineIdx;
    while (lineIdx < lines.length) {
      const candidate = lines[lineIdx] ?? "";
      if (
        lineIdx > segStart &&
        indentColumnWidth(candidate) <= 3 &&
        matchListItemFence(candidate, false) !== null
      ) {
        break;
      }
      lineIdx += 1;
    }
    const segProjected = projectMarkdownToReaderText(
      lines.slice(segStart, lineIdx).join("\n"),
    ).plainText;
    if (segProjected.length > 0) {
      pieces.push(segProjected);
    }
  }
  return pieces.join("\n\n");
}

function hasIndentedLineBeforeOrderedFence(blockText: string): boolean {
  const lines = blockText.split("\n");
  let prevNonBlankIndent = -1;
  for (const line of lines) {
    if (line.trim().length === 0) {
      prevNonBlankIndent = -1;
      continue;
    }
    const indent = indentColumnWidth(line);
    if (
      indent <= 3 &&
      matchListItemFence(line, false) !== null &&
      matchListItemFence(line, true) === null &&
      prevNonBlankIndent >= 2 &&
      indent < prevNonBlankIndent
    ) {
      return true;
    }
    prevNonBlankIndent = indent;
  }
  return false;
}

function mapTrappedFenceBlockRange(
  blockText: string,
  projectedText: string,
  localStart: number,
  localEnd: number,
  forceListItemFences: boolean,
): { readonly start: number; readonly end: number } | null {
  interface BlockLineInfo {
    readonly text: string;
    readonly start: number;
    readonly end: number;
  }

  const lineInfos: BlockLineInfo[] = [];
  let offset = 0;
  while (offset <= blockText.length) {
    const nl = blockText.indexOf("\n", offset);
    const end = nl === -1 ? blockText.length : nl;
    lineInfos.push({ text: blockText.slice(offset, end), start: offset, end });
    if (nl === -1) {
      break;
    }
    offset = nl + 1;
  }

  let projCursor = 0;
  let mappedStart = Number.POSITIVE_INFINITY;
  let mappedEnd = -1;
  const recordMapped = (start: number, end: number): void => {
    if (end <= start) {
      return;
    }
    if (start < mappedStart) {
      mappedStart = start;
    }
    if (end > mappedEnd) {
      mappedEnd = end;
    }
  };

  let lineIdx = 0;
  let hasOpenParagraph = false;
  while (lineIdx < lineInfos.length) {
    const info = lineInfos[lineIdx];
    if (info === undefined) {
      break;
    }
    const listFence =
      indentColumnWidth(info.text) <= 3
        ? matchListItemFence(
            info.text,
            forceListItemFences ? false : hasOpenParagraph,
          )
        : null;
    if (listFence !== null) {
      hasOpenParagraph = false;
      interface CodeLineMap {
        readonly rawStart: number;
        readonly rawEnd: number;
        readonly rawContentStart: number;
        readonly leadingExpandedSpaces: number;
        readonly strippedText: string;
      }
      const codeEntries: CodeLineMap[] = [];
      let cursor = lineIdx + 1;
      while (cursor < lineInfos.length) {
        const candidateInfo = lineInfos[cursor];
        if (candidateInfo === undefined) {
          break;
        }
        const candidate = candidateInfo.text;
        const isBlank = candidate.trim().length === 0;
        if (
          listFence.listContentIndent > 0 &&
          !isBlank &&
          indentColumnWidth(candidate) < listFence.listContentIndent
        ) {
          break;
        }
        const closerCandidate =
          listFence.listContentIndent > 0
            ? stripIndentColumns(candidate, listFence.listContentIndent)
            : listFence.stripIndent >= 4
              ? stripIndentColumns(candidate, listFence.stripIndent)
              : candidate;
        if (
          isFenceCloser(
            closerCandidate,
            listFence.opener.fenceChar,
            listFence.opener.fenceLen,
          )
        ) {
          cursor += 1;
          break;
        }
        const stripped =
          listFence.stripIndent > 0
            ? stripIndentColumnsWithOffset(candidate, listFence.stripIndent)
            : {
                text: candidate,
                rawContentStartIdx: 0,
                leadingExpandedSpaces: 0,
              };
        const strippedText =
          listFence.stripIndent > 0 && isBlank ? "" : stripped.text;
        codeEntries.push({
          rawStart: candidateInfo.start,
          rawEnd: candidateInfo.end,
          rawContentStart: candidateInfo.start + stripped.rawContentStartIdx,
          leadingExpandedSpaces:
            listFence.stripIndent > 0 && isBlank
              ? 0
              : stripped.leadingExpandedSpaces,
          strippedText,
        });
        cursor += 1;
      }
      const codeText = codeEntries
        .map((entry) => entry.strippedText)
        .join("\n")
        .trimEnd();
      if (codeText.length > 0) {
        const codeOutStart = projectedText.indexOf(codeText, projCursor);
        if (codeOutStart !== -1) {
          const codeOutEnd = codeOutStart + codeText.length;
          projCursor = codeOutEnd;
          let lineOutOffset = codeOutStart;
          for (const entry of codeEntries) {
            const lineOutStart = Math.min(codeOutEnd, lineOutOffset);
            const lineOutEnd = Math.min(
              codeOutEnd,
              lineOutOffset + entry.strippedText.length,
            );
            if (localStart < entry.rawEnd && localEnd > entry.rawStart) {
              const ovStart = Math.max(localStart, entry.rawStart);
              const ovEnd = Math.min(localEnd, entry.rawEnd);
              const mStart =
                ovStart <= entry.rawContentStart
                  ? lineOutStart
                  : Math.min(
                      lineOutEnd,
                      lineOutStart +
                        entry.leadingExpandedSpaces +
                        (ovStart - entry.rawContentStart),
                    );
              const mEnd =
                ovEnd <= entry.rawContentStart
                  ? entry.leadingExpandedSpaces > 0
                    ? Math.min(
                        lineOutEnd,
                        lineOutStart + entry.leadingExpandedSpaces,
                      )
                    : lineOutStart
                  : Math.min(
                      lineOutEnd,
                      lineOutStart +
                        entry.leadingExpandedSpaces +
                        (ovEnd - entry.rawContentStart),
                    );
              recordMapped(mStart, mEnd);
            }
            lineOutOffset += entry.strippedText.length + 1;
          }
        }
      }
      lineIdx = cursor;
      continue;
    }

    const segStartIdx = lineIdx;
    while (lineIdx < lineInfos.length) {
      const segInfo = lineInfos[lineIdx];
      if (segInfo === undefined) {
        break;
      }
      if (
        lineIdx > segStartIdx &&
        indentColumnWidth(segInfo.text) <= 3 &&
        matchListItemFence(
          segInfo.text,
          forceListItemFences ? false : hasOpenParagraph,
        ) !== null
      ) {
        break;
      }
      hasOpenParagraph = segInfo.text.trim().length > 0;
      lineIdx += 1;
    }
    const segFirst = lineInfos[segStartIdx];
    const segLast = lineInfos[lineIdx - 1];
    if (segFirst === undefined || segLast === undefined) {
      continue;
    }
    const segSrcStart = segFirst.start;
    const segSrcEnd = segLast.end;
    const segText = blockText.slice(segSrcStart, segSrcEnd);
    const segProjected = projectMarkdownToReaderText(segText).plainText;
    if (segProjected.length > 0) {
      const segOutStart = projectedText.indexOf(segProjected, projCursor);
      if (segOutStart !== -1) {
        projCursor = segOutStart + segProjected.length;
        if (localStart < segSrcEnd && localEnd > segSrcStart) {
          const ovStart = Math.max(localStart, segSrcStart);
          const ovEnd = Math.min(localEnd, segSrcEnd);
          if (ovStart === segSrcStart && ovEnd === segSrcEnd) {
            recordMapped(segOutStart, segOutStart + segProjected.length);
          } else {
            const ovProjected = projectMarkdownToReaderText(
              blockText.slice(ovStart, ovEnd),
            ).plainText;
            const foundIdx =
              ovProjected.length > 0 ? segProjected.indexOf(ovProjected) : -1;
            if (foundIdx !== -1) {
              recordMapped(
                segOutStart + foundIdx,
                segOutStart + foundIdx + ovProjected.length,
              );
            }
          }
        }
      }
    }
  }

  return mappedEnd > mappedStart
    ? { start: mappedStart, end: mappedEnd }
    : null;
}

interface LegacyWindowBlock {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly transformKind: "none" | "drop" | "project";
  readonly projectedText: string;
  readonly isStrictFence: boolean;
  readonly forceListItemFences: boolean;
}

const MAY_HAVE_MARKDOWN_SYNTAX_RE =
  /[*_`[\]~\\#>$<&]|^[ \t]*(?:[-*+]|\d+[.)])[ \t]/;

function matchBlockTextForward(
  plainText: string,
  cursor: number,
  blockText: string,
  allowSuffixTruncation: boolean,
  allowLegacyEquivalence: boolean,
): number {
  if (cursor > plainText.length) {
    return -1;
  }
  if (plainText.startsWith(blockText, cursor)) {
    const end = cursor + blockText.length;
    if (
      allowSuffixTruncation ||
      end === plainText.length ||
      plainText.startsWith("\n\n", end)
    ) {
      return end;
    }
  }
  if (!allowLegacyEquivalence) {
    return -1;
  }
  const sep = plainText.indexOf("\n\n", cursor);
  const plainEnd = sep === -1 ? plainText.length : sep;
  const plainBlock = plainText.slice(cursor, plainEnd);
  const trimmedLeadingNl = blockText.startsWith("\n")
    ? blockText.replace(/^\n+/, "")
    : blockText;
  if (allowSuffixTruncation) {
    if (
      plainBlock.startsWith(trimmedLeadingNl) ||
      (trimmedLeadingNl.startsWith("- ") &&
        plainBlock.startsWith(trimmedLeadingNl.slice(2))) ||
      (plainBlock.includes("\n") &&
        flattenSingleLineBreaksWithOffsets(plainBlock).flattened.startsWith(
          trimmedLeadingNl,
        ))
    ) {
      return plainEnd;
    }
    return -1;
  }
  if (
    plainBlock === trimmedLeadingNl ||
    (trimmedLeadingNl.startsWith("- ") &&
      plainBlock === trimmedLeadingNl.slice(2)) ||
    (plainBlock.includes("\n") &&
      flattenSingleLineBreaksWithOffsets(plainBlock).flattened ===
        trimmedLeadingNl) ||
    (MAY_HAVE_MARKDOWN_SYNTAX_RE.test(plainBlock) &&
      projectMarkdownToReaderText(plainBlock).plainText === trimmedLeadingNl)
  ) {
    return plainEnd;
  }
  return -1;
}

function matchBlockTextBackward(
  plainText: string,
  cursor: number,
  blockText: string,
  allowPrefixTruncation: boolean,
  allowLegacyEquivalence: boolean,
): number {
  if (cursor < 0) {
    return -1;
  }
  if (cursor >= blockText.length && plainText.endsWith(blockText, cursor)) {
    const start = cursor - blockText.length;
    if (
      allowPrefixTruncation ||
      start === 0 ||
      plainText.slice(start - 2, start) === "\n\n"
    ) {
      return start;
    }
  }
  if (!allowLegacyEquivalence) {
    return -1;
  }
  const sep = cursor >= 2 ? plainText.lastIndexOf("\n\n", cursor - 2) : -1;
  const plainStart = sep === -1 ? 0 : sep + 2;
  const plainBlock = plainText.slice(plainStart, cursor);
  const trimmedLeadingNl = blockText.startsWith("\n")
    ? blockText.replace(/^\n+/, "")
    : blockText;
  if (allowPrefixTruncation) {
    if (
      plainBlock.endsWith(trimmedLeadingNl) ||
      (plainBlock.includes("\n") &&
        flattenSingleLineBreaksWithOffsets(plainBlock).flattened.endsWith(
          trimmedLeadingNl,
        ))
    ) {
      return plainStart;
    }
    return -1;
  }
  if (
    plainBlock === trimmedLeadingNl ||
    (trimmedLeadingNl.startsWith("- ") &&
      plainBlock === trimmedLeadingNl.slice(2)) ||
    (plainBlock.includes("\n") &&
      flattenSingleLineBreaksWithOffsets(plainBlock).flattened ===
        trimmedLeadingNl) ||
    (MAY_HAVE_MARKDOWN_SYNTAX_RE.test(plainBlock) &&
      projectMarkdownToReaderText(plainBlock).plainText === trimmedLeadingNl)
  ) {
    return plainStart;
  }
  return -1;
}

function collectAlignedOpenerApplySets(
  blocks: readonly LegacyWindowBlock[],
  plainText: string,
  anchor: HighlightAnchor,
  prefixMayBeTruncated: boolean,
  suffixMayBeTruncated: boolean,
  touchingTransformSet: ReadonlySet<number>,
): readonly ReadonlySet<number>[] {
  interface SeedCandidate {
    readonly blockIdx: number;
    readonly needle: string;
    readonly seedApplies: boolean;
    readonly startTruncated: boolean;
    readonly endTruncated: boolean;
  }

  const seedCandidates: SeedCandidate[] = [];
  const pushSeed = (
    blockIdx: number,
    needle: string,
    seedApplies: boolean,
  ): void => {
    if (needle.trim().length === 0) {
      return;
    }
    if (
      seedCandidates.some(
        (existing) =>
          existing.blockIdx === blockIdx &&
          existing.seedApplies === seedApplies,
      )
    ) {
      return;
    }
    seedCandidates.push({
      blockIdx,
      needle,
      seedApplies,
      startTruncated: blockIdx === 0 && prefixMayBeTruncated,
      endTruncated: blockIdx === blocks.length - 1 && suffixMayBeTruncated,
    });
  };

  let firstNone = -1;
  let lastNone = -1;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (
      block === undefined ||
      block.transformKind !== "none" ||
      block.text.trim().length === 0
    ) {
      continue;
    }
    const cleanNeedle = block.text.startsWith("\n")
      ? block.text.replace(/^\n+/, "")
      : block.text;
    if (cleanNeedle.length === 0 || !plainText.includes(cleanNeedle)) {
      continue;
    }
    if (firstNone === -1) {
      firstNone = i;
    }
    lastNone = i;
  }
  if (firstNone !== -1) {
    const firstBlock = blocks[firstNone];
    if (firstBlock !== undefined) {
      const cleanNeedle = firstBlock.text.startsWith("\n")
        ? firstBlock.text.replace(/^\n+/, "")
        : firstBlock.text;
      pushSeed(firstNone, cleanNeedle, false);
    }
  }
  if (lastNone !== -1 && lastNone !== firstNone) {
    const lastBlock = blocks[lastNone];
    if (lastBlock !== undefined) {
      const cleanNeedle = lastBlock.text.startsWith("\n")
        ? lastBlock.text.replace(/^\n+/, "")
        : lastBlock.text;
      pushSeed(lastNone, cleanNeedle, false);
    }
  }
  if (seedCandidates.length === 0) {
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      if (block === undefined) {
        continue;
      }
      if (
        block.transformKind === "project" &&
        plainText.includes(block.projectedText)
      ) {
        pushSeed(i, block.projectedText, true);
        break;
      }
    }
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      if (block === undefined) {
        continue;
      }
      if (block.transformKind === "drop" && plainText.includes(block.text)) {
        pushSeed(i, block.text, false);
        break;
      }
    }
  }

  const alignedSets: ReadonlySet<number>[] = [];
  const seenKeys = new Set<string>();
  const windowOrigin = anchor.startOffset - anchor.prefix.length;

  for (const seed of seedCandidates) {
    const seedBlock = blocks[seed.blockIdx];
    if (seedBlock === undefined) {
      continue;
    }
    const expectedSeedOffset = windowOrigin + seedBlock.start;
    const occurrences: number[] = [];
    let searchFrom = 0;
    while (searchFrom <= plainText.length - seed.needle.length) {
      const found = plainText.indexOf(seed.needle, searchFrom);
      if (found === -1) {
        break;
      }
      const startOk =
        seed.startTruncated ||
        found === 0 ||
        plainText.slice(found - 2, found) === "\n\n";
      const endPos = found + seed.needle.length;
      const endOk =
        seed.endTruncated ||
        endPos === plainText.length ||
        plainText.startsWith("\n\n", endPos);
      if (startOk && endOk) {
        occurrences.push(found);
      }
      searchFrom = found + 1;
    }
    if (occurrences.length === 0) {
      continue;
    }
    occurrences.sort((a, b) => {
      const aLeft = a <= expectedSeedOffset;
      const bLeft = b <= expectedSeedOffset;
      if (aLeft !== bLeft) {
        return aLeft ? -1 : 1;
      }
      return (
        Math.abs(a - expectedSeedOffset) - Math.abs(b - expectedSeedOffset)
      );
    });

    for (let occIdx = 0; occIdx < occurrences.length; occIdx += 1) {
      if (alignedSets.length >= 32) {
        break;
      }
      const occStart = occurrences[occIdx];
      if (occStart === undefined) {
        continue;
      }
      const occEnd = occStart + seed.needle.length;
      const applied = new Set<number>();
      if (seed.seedApplies) {
        applied.add(seed.blockIdx);
      }
      let valid = true;

      let fwdCursor = occEnd;
      for (let i = seed.blockIdx + 1; i < blocks.length; i += 1) {
        const block = blocks[i];
        if (block === undefined) {
          continue;
        }
        const isLastTrunc = i === blocks.length - 1 && suffixMayBeTruncated;
        if (block.transformKind === "none" && block.text.trim().length === 0) {
          continue;
        }
        const hasSep = plainText.startsWith("\n\n", fwdCursor);
        const nextBlockStart = hasSep ? fwdCursor + 2 : -1;
        if (block.transformKind === "drop") {
          const matchedEnd =
            nextBlockStart !== -1
              ? matchBlockTextForward(
                  plainText,
                  nextBlockStart,
                  block.text,
                  isLastTrunc,
                  false,
                )
              : -1;
          if (matchedEnd !== -1) {
            fwdCursor = matchedEnd;
          } else {
            applied.add(i);
          }
          continue;
        }
        if (nextBlockStart === -1) {
          valid = false;
          break;
        }
        if (block.transformKind === "project") {
          const rawEnd = matchBlockTextForward(
            plainText,
            nextBlockStart,
            block.text,
            isLastTrunc,
            false,
          );
          if (rawEnd !== -1) {
            fwdCursor = rawEnd;
          } else {
            const projEnd = matchBlockTextForward(
              plainText,
              nextBlockStart,
              block.projectedText,
              isLastTrunc,
              false,
            );
            if (projEnd !== -1) {
              applied.add(i);
              fwdCursor = projEnd;
            } else {
              valid = false;
              break;
            }
          }
          continue;
        }
        const matchedEnd = matchBlockTextForward(
          plainText,
          nextBlockStart,
          block.text,
          isLastTrunc,
          true,
        );
        if (matchedEnd === -1) {
          valid = false;
          break;
        }
        fwdCursor = matchedEnd;
      }

      if (!valid) {
        continue;
      }

      let bwdCursor = occStart;
      for (let i = seed.blockIdx - 1; i >= 0; i -= 1) {
        const block = blocks[i];
        if (block === undefined) {
          continue;
        }
        const isFirstTrunc = i === 0 && prefixMayBeTruncated;
        if (block.transformKind === "none" && block.text.trim().length === 0) {
          continue;
        }
        const hasSep =
          bwdCursor >= 2 &&
          plainText.slice(bwdCursor - 2, bwdCursor) === "\n\n";
        const prevBlockEnd = hasSep ? bwdCursor - 2 : -1;
        if (block.transformKind === "drop") {
          const matchedStart =
            prevBlockEnd !== -1
              ? matchBlockTextBackward(
                  plainText,
                  prevBlockEnd,
                  block.text,
                  isFirstTrunc,
                  false,
                )
              : -1;
          if (matchedStart !== -1) {
            bwdCursor = matchedStart;
          } else {
            applied.add(i);
          }
          continue;
        }
        if (prevBlockEnd === -1) {
          valid = false;
          break;
        }
        if (block.transformKind === "project") {
          const rawStart = matchBlockTextBackward(
            plainText,
            prevBlockEnd,
            block.text,
            isFirstTrunc,
            false,
          );
          if (rawStart !== -1) {
            bwdCursor = rawStart;
          } else {
            const projStart = matchBlockTextBackward(
              plainText,
              prevBlockEnd,
              block.projectedText,
              isFirstTrunc,
              false,
            );
            if (projStart !== -1) {
              applied.add(i);
              bwdCursor = projStart;
            } else {
              valid = false;
              break;
            }
          }
          continue;
        }
        const matchedStart = matchBlockTextBackward(
          plainText,
          prevBlockEnd,
          block.text,
          isFirstTrunc,
          true,
        );
        if (matchedStart === -1) {
          valid = false;
          break;
        }
        bwdCursor = matchedStart;
      }

      if (!valid || applied.size === 0) {
        continue;
      }
      let touchesExact = false;
      for (const idx of applied) {
        if (touchingTransformSet.has(idx)) {
          touchesExact = true;
          break;
        }
      }
      if (!touchesExact) {
        continue;
      }
      const key = Array.from(applied)
        .sort((a, b) => a - b)
        .join(",");
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        alignedSets.push(applied);
      }
    }
  }

  return alignedSets;
}

function stripLegacyFenceOpenersFromAnchor(
  anchor: HighlightAnchor,
  plainText: string,
): readonly LegacyOpenerStrippedAnchor[] {
  if (
    !anchor.prefix.includes("~") &&
    !anchor.prefix.includes("`") &&
    !anchor.exact.includes("~") &&
    !anchor.exact.includes("`") &&
    !anchor.suffix.includes("~") &&
    !anchor.suffix.includes("`")
  ) {
    return [];
  }
  const windowText = `${anchor.prefix}${anchor.exact}${anchor.suffix}`;
  const exactStart = anchor.prefix.length;
  const exactEnd = exactStart + anchor.exact.length;
  const prefixMayBeTruncated =
    anchor.startOffset > anchor.prefix.length &&
    anchor.prefix.length >= DEFAULT_ANCHOR_CONTEXT_LENGTH - 1;
  const suffixMayBeTruncated =
    anchor.suffix.length >= DEFAULT_ANCHOR_CONTEXT_LENGTH - 1;

  const blocks: LegacyWindowBlock[] = [];
  let pos = 0;
  while (pos <= windowText.length) {
    const sep = windowText.indexOf("\n\n", pos);
    const end = sep === -1 ? windowText.length : sep;
    const text = windowText.slice(pos, end);
    let candidateText = text;
    if (pos === 0 && candidateText.startsWith("\n")) {
      candidateText = candidateText.slice(1);
    }
    if (sep === -1 && candidateText.endsWith("\n")) {
      candidateText = candidateText.slice(0, -1);
    }
    const isDropOpener =
      candidateText.length > 0 &&
      LEGACY_FENCE_OPENER_BLOCK_RE.test(candidateText);
    let transformKind: "none" | "drop" | "project" = isDropOpener
      ? "drop"
      : "none";
    let projectedText = text;
    let isStrictFence =
      isDropOpener && LEGACY_STRICT_FENCE_OPENER_BLOCK_RE.test(candidateText);
    let forceListItemFences = false;
    if (
      transformKind === "none" &&
      text.includes("\n") &&
      containsListItemFenceLine(text)
    ) {
      const standardProjected = projectMarkdownToReaderText(text).plainText;
      const forcedProjected = projectTrappedFenceBlockForced(text);
      let candidateProjected = standardProjected;
      if (forcedProjected.length > 0 && forcedProjected === standardProjected) {
        forceListItemFences = true;
      } else if (
        forcedProjected.length > 0 &&
        forcedProjected !== standardProjected
      ) {
        const plainHasForced = plainText.includes(forcedProjected);
        const plainHasStandard =
          standardProjected.length > 0 && plainText.includes(standardProjected);
        if (
          (plainHasForced && !plainHasStandard) ||
          (plainHasForced === plainHasStandard &&
            hasIndentedLineBeforeOrderedFence(text))
        ) {
          candidateProjected = forcedProjected;
          forceListItemFences = true;
        }
      }
      if (candidateProjected.length > 0 && candidateProjected !== text) {
        transformKind = "project";
        projectedText = candidateProjected;
        isStrictFence = true;
      }
    }
    blocks.push({
      start: pos,
      end,
      text,
      transformKind,
      projectedText,
      isStrictFence,
      forceListItemFences,
    });
    if (sep === -1) {
      break;
    }
    pos = sep + 2;
  }

  const transformIndices: number[] = [];
  const touchingTransformSet = new Set<number>();
  for (let blockIdx = 0; blockIdx < blocks.length; blockIdx += 1) {
    const block = blocks[blockIdx];
    if (block === undefined || block.transformKind === "none") {
      continue;
    }
    transformIndices.push(blockIdx);
    const touchStart = blockIdx > 0 ? block.start - 2 : block.start;
    const touchEnd = blockIdx + 1 < blocks.length ? block.end + 2 : block.end;
    if (touchStart < exactEnd && touchEnd > exactStart) {
      touchingTransformSet.add(blockIdx);
    }
  }
  if (touchingTransformSet.size === 0) {
    return [];
  }

  const buildVariant = (
    applied: ReadonlySet<number>,
  ): LegacyOpenerStrippedAnchor | null => {
    let newWindow = "";
    let newExactStart = Number.POSITIVE_INFINITY;
    let newExactEnd = -1;
    let emittedAny = false;
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      if (block === undefined) {
        continue;
      }
      const isApplied = applied.has(i);
      if (isApplied && block.transformKind === "drop") {
        continue;
      }
      const outputText =
        isApplied && block.transformKind === "project"
          ? block.projectedText
          : block.text;
      if (emittedAny) {
        newWindow += "\n\n";
      }
      emittedAny = true;
      const outStart = newWindow.length;
      newWindow += outputText;
      const overlapStart = Math.max(block.start, exactStart);
      const overlapEnd = Math.min(block.end, exactEnd);
      if (overlapStart < overlapEnd) {
        let mappedStart: number;
        let mappedEnd: number;
        if (isApplied && block.transformKind === "project") {
          if (overlapStart === block.start && overlapEnd === block.end) {
            mappedStart = outStart;
            mappedEnd = outStart + outputText.length;
          } else {
            const mappedRange = mapTrappedFenceBlockRange(
              block.text,
              outputText,
              overlapStart - block.start,
              overlapEnd - block.start,
              block.forceListItemFences,
            );
            if (mappedRange === null) {
              continue;
            }
            mappedStart = outStart + mappedRange.start;
            mappedEnd = outStart + mappedRange.end;
          }
        } else {
          mappedStart = outStart + (overlapStart - block.start);
          mappedEnd = outStart + (overlapEnd - block.start);
        }
        if (mappedStart < newExactStart) {
          newExactStart = mappedStart;
        }
        if (mappedEnd > newExactEnd) {
          newExactEnd = mappedEnd;
        }
      }
    }

    if (!emittedAny || newExactEnd <= newExactStart) {
      return null;
    }

    let newPrefix = newWindow.slice(0, newExactStart);
    const newExact = newWindow.slice(newExactStart, newExactEnd);
    let newSuffix = newWindow.slice(newExactEnd);
    if (newExact.trim().length === 0) {
      return null;
    }
    if (prefixMayBeTruncated && newPrefix.trim().length === 0) {
      newPrefix = "";
    }
    if (suffixMayBeTruncated && newSuffix.trim().length === 0) {
      newSuffix = "";
    }

    const prefixDelta = anchor.prefix.length - newPrefix.length;
    const adjustedStartOffset =
      anchor.startOffset === anchor.prefix.length
        ? newPrefix.length
        : Math.max(newPrefix.length, anchor.startOffset - prefixDelta);

    const boundaryFallback: LegacyOpenerBoundaryFallback =
      anchor.startOffset === 0 &&
      newPrefix.length === 0 &&
      suffixMayBeTruncated &&
      newSuffix.length === 0
        ? "doc_start"
        : anchor.suffix.length === 0 &&
            newSuffix.length === 0 &&
            prefixMayBeTruncated &&
            newPrefix.length === 0
          ? "doc_end"
          : "none";

    let exactAppliedCount = 0;
    let strictAppliedCount = 0;
    for (const idx of applied) {
      if (touchingTransformSet.has(idx)) {
        exactAppliedCount += 1;
      }
      if (blocks[idx]?.isStrictFence) {
        strictAppliedCount += 1;
      }
    }

    return {
      anchor: {
        snapshotId: anchor.snapshotId,
        startOffset: adjustedStartOffset,
        endOffset: adjustedStartOffset + newExact.length,
        exact: newExact,
        prefix: newPrefix,
        suffix: newSuffix,
      },
      prefixMayBeTruncated,
      suffixMayBeTruncated,
      boundaryFallback,
      appliedCount: applied.size,
      exactAppliedCount,
      strictAppliedCount,
    };
  };

  const applySets: ReadonlySet<number>[] = [];
  if (transformIndices.length <= 6) {
    const subsetsBySize: ReadonlySet<number>[][] = Array.from(
      { length: transformIndices.length + 1 },
      () => [],
    );
    const totalMasks = 1 << transformIndices.length;
    for (let mask = 1; mask < totalMasks; mask += 1) {
      const subset = new Set<number>();
      let touchesExact = false;
      for (let bit = 0; bit < transformIndices.length; bit += 1) {
        if ((mask & (1 << bit)) === 0) {
          continue;
        }
        const idx = transformIndices[bit];
        if (idx !== undefined) {
          subset.add(idx);
          if (touchingTransformSet.has(idx)) {
            touchesExact = true;
          }
        }
      }
      if (touchesExact) {
        subsetsBySize[subset.size]?.push(subset);
      }
    }
    for (const bucket of subsetsBySize) {
      for (const subset of bucket) {
        applySets.push(subset);
      }
    }
  } else {
    for (const alignedSet of collectAlignedOpenerApplySets(
      blocks,
      plainText,
      anchor,
      prefixMayBeTruncated,
      suffixMayBeTruncated,
      touchingTransformSet,
    )) {
      applySets.push(alignedSet);
    }
    const vanished = new Set<number>();
    for (const idx of transformIndices) {
      const block = blocks[idx];
      if (block !== undefined && !plainText.includes(block.text)) {
        vanished.add(idx);
      }
    }
    if (
      vanished.size > 0 &&
      Array.from(vanished).some((idx) => touchingTransformSet.has(idx))
    ) {
      applySets.push(vanished);
    }
    for (const idx of touchingTransformSet) {
      applySets.push(new Set([idx]));
    }
    applySets.push(new Set(transformIndices));
  }

  const results: LegacyOpenerStrippedAnchor[] = [];
  const seen = new Set<string>();
  for (const applySet of applySets) {
    const variant = buildVariant(applySet);
    if (variant === null) {
      continue;
    }
    const key = `${variant.anchor.prefix}\0${variant.anchor.exact}\0${variant.anchor.suffix}`;
    if (!seen.has(key)) {
      seen.add(key);
      results.push(variant);
    }
  }
  return results;
}

/** Extracts ordered heading entries with UTF-16 offsets from projected Reader blocks. */
export function extractReaderToc(
  blocks: readonly ReaderBlock[],
): readonly ReaderTocItem[] {
  const items: ReaderTocItem[] = [];
  for (const block of blocks) {
    if (block.kind !== "heading") continue;
    const text = block.text.trim();
    if (text.length === 0) continue;
    const rawLevel = block.level ?? 1;
    const level = Math.min(6, Math.max(1, Math.trunc(rawLevel)));
    items.push({
      id: block.id,
      text,
      level,
      startOffset: block.startOffset,
      endOffset: block.endOffset,
    });
  }
  return items;
}

/** Resolves a stored HighlightAnchor against projected plain text into exact, reanchored, or unanchored. */
export function resolveHighlightAnchor(
  plainText: string,
  anchor: HighlightAnchor,
  currentSnapshotId?: string | null,
  resolutionIndex?: HighlightResolutionIndex,
  options?: ResolveHighlightAnchorOptions,
): ResolvedHighlightAnchor {
  const snapshotMatches =
    currentSnapshotId === undefined ||
    currentSnapshotId === null ||
    currentSnapshotId === anchor.snapshotId;
  const requireUnambiguous = options?.requireUnambiguous === true;

  const primary = resolveHighlightAnchorInternal(
    plainText,
    anchor,
    snapshotMatches,
    resolutionIndex,
    false,
    undefined,
    undefined,
    "none",
    requireUnambiguous,
  );
  const primaryHasLowContext =
    primary.status === "reanchored" &&
    (anchor.prefix.length > 0 || anchor.suffix.length > 0) &&
    primary.score <= 1;

  if (snapshotMatches && primary.status !== "exact") {
    const strippedVariants = stripLegacyFenceOpenersFromAnchor(
      anchor,
      plainText,
    );
    const effectiveIndex =
      resolutionIndex ??
      (strippedVariants.length > 1
        ? createHighlightResolutionIndex(plainText)
        : undefined);
    let bestResolved: ResolvedHighlightAnchor | null = null;
    let bestRank: {
      readonly isExact: boolean;
      readonly hasFullContext: boolean;
      readonly exactAppliedCount: number;
      readonly isLeftShift: boolean;
      readonly distance: number;
      readonly appliedCount: number;
      readonly score: number;
      readonly strictAppliedCount: number;
      readonly startOffset: number;
    } | null = null;
    for (const stripped of strippedVariants) {
      const migrated = resolveHighlightAnchorInternal(
        plainText,
        stripped.anchor,
        true,
        effectiveIndex,
        true,
        stripped.prefixMayBeTruncated,
        stripped.suffixMayBeTruncated,
        stripped.boundaryFallback,
      );
      if (migrated.status === "unanchored") {
        continue;
      }
      if (
        primary.status === "reanchored" &&
        !primaryHasLowContext &&
        migrated.startOffset < primary.endOffset &&
        migrated.endOffset > primary.startOffset
      ) {
        continue;
      }
      const rank = {
        isExact: migrated.status === "exact",
        hasFullContext: stripped.boundaryFallback === "none",
        exactAppliedCount: stripped.exactAppliedCount,
        isLeftShift: migrated.startOffset <= stripped.anchor.startOffset,
        distance: Math.abs(migrated.startOffset - stripped.anchor.startOffset),
        appliedCount: stripped.appliedCount,
        score:
          migrated.status === "reanchored"
            ? migrated.score
            : Number.POSITIVE_INFINITY,
        strictAppliedCount: stripped.strictAppliedCount,
        startOffset: migrated.startOffset,
      };
      if (
        bestRank === null ||
        (rank.isExact && !bestRank.isExact) ||
        (rank.isExact === bestRank.isExact &&
          ((rank.hasFullContext && !bestRank.hasFullContext) ||
            (rank.hasFullContext === bestRank.hasFullContext &&
              (rank.exactAppliedCount < bestRank.exactAppliedCount ||
                (rank.exactAppliedCount === bestRank.exactAppliedCount &&
                  ((rank.isLeftShift && !bestRank.isLeftShift) ||
                    (rank.isLeftShift === bestRank.isLeftShift &&
                      (rank.distance < bestRank.distance ||
                        (rank.distance === bestRank.distance &&
                          (rank.appliedCount < bestRank.appliedCount ||
                            (rank.appliedCount === bestRank.appliedCount &&
                              (rank.score > bestRank.score ||
                                (rank.score === bestRank.score &&
                                  (rank.strictAppliedCount >
                                    bestRank.strictAppliedCount ||
                                    (rank.strictAppliedCount ===
                                      bestRank.strictAppliedCount &&
                                      rank.startOffset <
                                        bestRank.startOffset)))))))))))))))
      ) {
        bestResolved = migrated;
        bestRank = rank;
      }
    }
    if (bestResolved !== null && bestRank !== null) {
      if (primary.status === "unanchored" || primaryHasLowContext) {
        return bestResolved;
      }
      const primaryMatchesWindowVerbatim =
        plainText.slice(primary.startOffset, primary.endOffset) ===
          anchor.exact &&
        (anchor.prefix.length > 0
          ? plainText.endsWith(anchor.prefix, primary.startOffset)
          : primary.startOffset === 0) &&
        (anchor.suffix.length > 0
          ? plainText.startsWith(anchor.suffix, primary.endOffset)
          : primary.endOffset === plainText.length);
      if (!primaryMatchesWindowVerbatim) {
        const primaryIsLeftShift = primary.startOffset <= anchor.startOffset;
        const primaryDist = Math.abs(primary.startOffset - anchor.startOffset);
        const migratedIsLeftShift =
          bestResolved.startOffset <= anchor.startOffset;
        const migratedDist = Math.abs(
          bestResolved.startOffset - anchor.startOffset,
        );
        if (
          bestRank.hasFullContext &&
          ((migratedIsLeftShift && !primaryIsLeftShift) ||
            (migratedIsLeftShift === primaryIsLeftShift &&
              migratedDist < primaryDist))
        ) {
          return bestResolved;
        }
      }
    }
  }

  return primary;
}

function resolveHighlightAnchorInternal(
  plainText: string,
  anchor: HighlightAnchor,
  snapshotMatches: boolean,
  resolutionIndex: HighlightResolutionIndex | undefined,
  forceMigrated: boolean,
  prefixMayBeTruncatedOverride?: boolean,
  suffixMayBeTruncatedOverride?: boolean,
  boundaryFallback: LegacyOpenerBoundaryFallback = "none",
  requireUnambiguous = false,
): ResolvedHighlightAnchor {
  if (
    !forceMigrated &&
    snapshotMatches &&
    anchor.startOffset >= 0 &&
    anchor.endOffset <= plainText.length &&
    plainText.slice(anchor.startOffset, anchor.endOffset) === anchor.exact &&
    plainText.endsWith(anchor.prefix, anchor.startOffset) &&
    plainText.startsWith(anchor.suffix, anchor.endOffset)
  ) {
    return {
      status: "exact",
      startOffset: anchor.startOffset,
      endOffset: anchor.endOffset,
      exact: anchor.exact,
    };
  }

  const indexState =
    resolutionIndex !== undefined && resolutionIndex.plainText === plainText
      ? resolutionIndex[HIGHLIGHT_INDEX_STATE]
      : null;

  const getLowerPlain = (): string => {
    if (indexState !== null) {
      if (indexState.lowerPlain === undefined) {
        indexState.lowerPlain = plainText.toLowerCase();
      }
      return indexState.lowerPlain;
    }
    return plainText.toLowerCase();
  };

  const getFlattenedMap = (): TextOffsetMap | null => {
    if (indexState !== null) {
      if (!indexState.flattenedComputed) {
        indexState.flattened = buildFlattenedMap(plainText);
        indexState.flattenedComputed = true;
      }
      return indexState.flattened;
    }
    return buildFlattenedMap(plainText);
  };

  const getInlineMigratedMap = (): TextOffsetMap | null => {
    if (indexState !== null) {
      if (!indexState.inlineComputed) {
        indexState.inlineMigrated = buildInlineMigratedMap(plainText);
        indexState.inlineComputed = true;
      }
      return indexState.inlineMigrated;
    }
    return buildInlineMigratedMap(plainText);
  };

  const getIndentedListCodeMap = (): TextOffsetMap | null => {
    if (indexState !== null) {
      if (!indexState.indentedListCodeComputed) {
        indexState.indentedListCode = buildIndentedListCodeMap(plainText);
        indexState.indentedListCodeComputed = true;
      }
      return indexState.indentedListCode;
    }
    return buildIndentedListCodeMap(plainText);
  };

  type AnchorMigrationKind = "none" | "projected" | "flattened" | "inline";
  type AnchorInlineMapKind = "inline" | "indented";
  type AnchorCandidate = {
    readonly start: number;
    readonly end: number;
    readonly caseExact: boolean;
    readonly migrationKind: AnchorMigrationKind;
    readonly inlineMapKind?: AnchorInlineMapKind | undefined;
    readonly inlineMap?: TextOffsetMap | undefined;
    readonly inlineStart?: number | undefined;
    readonly inlineEnd?: number | undefined;
  };

  const candidates: AnchorCandidate[] = [];
  const seenCandidates = new Set<string>();
  const addCandidate = (candidate: AnchorCandidate): void => {
    const key = `${candidate.migrationKind}:${candidate.inlineMapKind ?? ""}:${candidate.start}:${candidate.end}`;
    if (seenCandidates.has(key)) {
      return;
    }
    seenCandidates.add(key);
    candidates.push(candidate);
  };

  for (const start of findAllOccurrences(plainText, anchor.exact)) {
    addCandidate({
      start,
      end: start + anchor.exact.length,
      caseExact: true,
      migrationKind: "none",
    });
  }

  const hasPerfectDirectCandidate =
    (anchor.prefix.length > 0 || anchor.suffix.length > 0) &&
    candidates.some(
      (c) =>
        c.migrationKind === "none" &&
        c.caseExact &&
        plainText.endsWith(anchor.prefix, c.start) &&
        plainText.startsWith(anchor.suffix, c.end),
    );

  if (candidates.length === 0) {
    const lowerPlain = getLowerPlain();
    const lowerExact = anchor.exact.toLowerCase();
    if (
      lowerPlain.length === plainText.length &&
      lowerExact.length === anchor.exact.length
    ) {
      for (const start of findAllOccurrences(lowerPlain, lowerExact)) {
        addCandidate({
          start,
          end: start + anchor.exact.length,
          caseExact: false,
          migrationKind: "none",
        });
      }
    }
  }

  let projectedExact: string | null = null;
  if (candidates.length === 0 && !containsLegacyFenceOpenerLine(anchor.exact)) {
    projectedExact = projectMarkdownToReaderText(anchor.exact).plainText;
    if (projectedExact.length > 0 && projectedExact !== anchor.exact) {
      const projectedLen = projectedExact.length;
      for (const start of findAllOccurrences(plainText, projectedExact)) {
        addCandidate({
          start,
          end: start + projectedLen,
          caseExact: true,
          migrationKind: "projected",
        });
      }
    }
  }

  if (!hasPerfectDirectCandidate) {
    const exactCanFlatten =
      (anchor.exact.includes(" ") || anchor.exact.includes("\n\n")) &&
      anchor.exact.trim().length > 0;
    const projectedCanFlatten =
      projectedExact !== null &&
      projectedExact.trim().length > 0 &&
      projectedExact !== anchor.exact &&
      (projectedExact.includes(" ") || projectedExact.includes("\n\n"));

    if (exactCanFlatten || projectedCanFlatten) {
      const flat = getFlattenedMap();
      if (flat !== null) {
        const addFlattenedMatches = (needle: string): void => {
          for (const flatStart of findAllOccurrences(flat.text, needle)) {
            const origStart = flat.origStarts[flatStart];
            const origEnd = flat.origEnds[flatStart + needle.length - 1];
            if (origStart !== undefined && origEnd !== undefined) {
              addCandidate({
                start: origStart,
                end: origEnd,
                caseExact: true,
                migrationKind: "flattened",
              });
            }
          }
        };

        if (exactCanFlatten) {
          addFlattenedMatches(anchor.exact);
        }

        if (projectedCanFlatten && projectedExact !== null) {
          addFlattenedMatches(projectedExact);
        }
      }
    }

    const exactCanInline = anchor.exact.trim().length > 0;
    const projectedCanInline =
      projectedExact !== null &&
      projectedExact.trim().length > 0 &&
      projectedExact !== anchor.exact;
    const addMappedMatches = (
      map: TextOffsetMap,
      inlineMapKind: AnchorInlineMapKind,
      needle: string,
    ): void => {
      for (const inlineStart of findAllOccurrences(map.text, needle)) {
        const inlineEnd = inlineStart + needle.length;
        const origStart = map.origStarts[inlineStart];
        const origEnd = map.origEnds[inlineEnd - 1];
        if (origStart !== undefined && origEnd !== undefined) {
          addCandidate({
            start: origStart,
            end: origEnd,
            caseExact: true,
            migrationKind: "inline",
            inlineMapKind,
            inlineMap: map,
            inlineStart,
            inlineEnd,
          });
        }
      }
    };
    const searchOffsetMap = (
      map: TextOffsetMap,
      inlineMapKind: AnchorInlineMapKind,
    ): void => {
      if (exactCanInline) {
        addMappedMatches(map, inlineMapKind, anchor.exact);
        const dedentedExact = dedentLines(anchor.exact);
        if (
          dedentedExact.trim().length > 0 &&
          dedentedExact !== anchor.exact &&
          dedentedExact !== projectedExact
        ) {
          addMappedMatches(map, inlineMapKind, dedentedExact);
        }
      }
      if (projectedCanInline && projectedExact !== null) {
        addMappedMatches(map, inlineMapKind, projectedExact);
      }
    };
    if (exactCanInline || projectedCanInline) {
      const inlineMigrated = getInlineMigratedMap();
      if (inlineMigrated !== null) {
        searchOffsetMap(inlineMigrated, "inline");
      }
      if (
        anchor.exact.includes("\n\n") ||
        anchor.prefix.includes("\n\n") ||
        anchor.suffix.includes("\n\n")
      ) {
        const indentedListCodeMap = getIndentedListCodeMap();
        if (indentedListCodeMap !== null) {
          searchOffsetMap(indentedListCodeMap, "indented");
        }
      }
    }
  }

  if (candidates.length === 0) {
    return { status: "unanchored", exact: anchor.exact };
  }

  const hasMigratedCandidate =
    forceMigrated || candidates.some((c) => c.migrationKind !== "none");
  const needsLegacyContext =
    hasMigratedCandidate ||
    (!hasPerfectDirectCandidate &&
      (anchor.prefix.length > 0 || anchor.suffix.length > 0));
  const projectedPrefix = needsLegacyContext
    ? projectMarkdownToReaderText(anchor.prefix).plainText
    : "";
  const strippedFencePrefixRaw = needsLegacyContext
    ? stripLegacyFenceMarkers(anchor.prefix)
    : "";
  const strippedFencePrefix = needsLegacyContext
    ? projectMarkdownToReaderText(strippedFencePrefixRaw).plainText
    : "";
  const projectedSuffix = needsLegacyContext
    ? projectMarkdownToReaderText(anchor.suffix).plainText
    : "";
  const strippedFenceSuffixRaw = needsLegacyContext
    ? stripLegacyFenceMarkers(anchor.suffix)
    : "";
  const strippedFenceSuffix = needsLegacyContext
    ? projectMarkdownToReaderText(strippedFenceSuffixRaw).plainText
    : "";
  const prefixEffectivelyEmpty =
    anchor.prefix.length === 0 ||
    (strippedFencePrefix.length === 0 &&
      /^(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*(?:~+|`+)[^\n]*\n\n[ \t]*$/.test(
        anchor.prefix,
      )) ||
    /^(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)+$/.test(anchor.prefix);
  const suffixEffectivelyEmpty =
    anchor.suffix.length === 0 ||
    (strippedFenceSuffix.length === 0 &&
      /^[ \t]*\n\n(?:~+|`+)[^\n]*$/.test(anchor.suffix));
  const prefixExpectedWord =
    !prefixEffectivelyEmpty && /[\p{L}\p{N}]/u.test(strippedFencePrefixRaw);
  const suffixExpectedWord =
    !suffixEffectivelyEmpty && /[\p{L}\p{N}]/u.test(strippedFenceSuffixRaw);
  const hasLegacyFenceEdge =
    (prefixEffectivelyEmpty && anchor.prefix.length > 0) ||
    (suffixEffectivelyEmpty && anchor.suffix.length > 0);
  const dedentedPrefix = needsLegacyContext ? dedentLines(anchor.prefix) : "";
  const dedentedStrippedPrefix = needsLegacyContext
    ? dedentLines(strippedFencePrefixRaw)
    : "";
  const normalizedBoundaryPrefix =
    needsLegacyContext && strippedFencePrefixRaw.includes("\n\n")
      ? normalizeLegacyFenceBoundaryPrefix(strippedFencePrefixRaw)
      : "";
  const dedentedSuffix = needsLegacyContext ? dedentLines(anchor.suffix) : "";
  const dedentedStrippedSuffix = needsLegacyContext
    ? dedentLines(strippedFenceSuffixRaw)
    : "";
  const normalizedBoundarySuffix =
    needsLegacyContext && strippedFenceSuffixRaw.includes("\n\n")
      ? normalizeLegacyFenceBoundarySuffix(strippedFenceSuffixRaw)
      : "";
  const trailingListMarkerPrefixRaw =
    needsLegacyContext &&
    /\n\n(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)+$/.test(anchor.prefix)
      ? anchor.prefix.replace(/\n\n(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)+$/, "")
      : "";
  const trailingListMarkerPrefix =
    trailingListMarkerPrefixRaw.length > 0
      ? projectMarkdownToReaderText(trailingListMarkerPrefixRaw).plainText
      : "";
  const prefixEndsNewline =
    /\n[ \t]*$/.test(anchor.prefix) || trailingListMarkerPrefixRaw.length > 0;
  const prefixEndsSpace = !prefixEndsNewline && /[ \t]$/.test(anchor.prefix);
  const suffixStartsNewline = /^[ \t]*\n/.test(anchor.suffix);
  const suffixStartsSpace =
    !suffixStartsNewline && /^[ \t]/.test(anchor.suffix);
  const maxPrefixContext = Math.max(
    anchor.prefix.length,
    projectedPrefix.length,
    strippedFencePrefixRaw.length,
    strippedFencePrefix.length,
    normalizedBoundaryPrefix.length,
  );
  const maxSuffixContext = Math.max(
    anchor.suffix.length,
    projectedSuffix.length,
    strippedFenceSuffixRaw.length,
    strippedFenceSuffix.length,
    normalizedBoundarySuffix.length,
  );

  const prefixMayBeTruncated =
    prefixMayBeTruncatedOverride ??
    (snapshotMatches &&
      anchor.startOffset > anchor.prefix.length &&
      anchor.prefix.length >= DEFAULT_ANCHOR_CONTEXT_LENGTH - 1);
  const suffixMayBeTruncated =
    suffixMayBeTruncatedOverride ??
    (snapshotMatches &&
      anchor.suffix.length >= DEFAULT_ANCHOR_CONTEXT_LENGTH - 1);
  let foundCandidate = false;
  let bestStart = candidates[0]?.start ?? 0;
  let bestEnd = candidates[0]?.end ?? bestStart;
  let bestScore = -1;
  let bestMigrated = true;
  let bestWholeInlineWrapper = false;
  let bestDirectContextScore = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  const bestQualityPositions = new Set<string>();

  for (const candidate of candidates) {
    const {
      start,
      end,
      caseExact,
      migrationKind,
      inlineMap,
      inlineStart,
      inlineEnd,
    } = candidate;
    const migrated = forceMigrated || migrationKind !== "none";
    const beforeSlice = plainText.slice(
      Math.max(
        0,
        start -
          (needsLegacyContext
            ? maxPrefixContext * 2 + 16
            : maxPrefixContext + 2),
      ),
      start,
    );
    const inlineBeforeSlice =
      inlineMap !== undefined && inlineStart !== undefined
        ? inlineMap.text.slice(
            Math.max(0, inlineStart - (maxPrefixContext * 2 + 16)),
            inlineStart,
          )
        : undefined;
    const directPrefixScore = commonSuffixLength(anchor.prefix, beforeSlice);
    let prefixScore = directPrefixScore;
    let prefixMatchedWord =
      migrated && directPrefixScore > 0
        ? hasWholeWordInPrefixMatch(
            anchor.prefix,
            beforeSlice,
            directPrefixScore,
            prefixMayBeTruncated,
          )
        : false;
    let prefixMatchedFull =
      migrated &&
      anchor.prefix.length > 0 &&
      directPrefixScore === anchor.prefix.length &&
      (prefixMatchedWord || !prefixExpectedWord);
    const considerPrefix = (target: string, actual: string): void => {
      if (target.length === 0) return;
      const len = commonSuffixLength(target, actual);
      if (len === 0) return;
      const wholeWord = hasWholeWordInPrefixMatch(
        target,
        actual,
        len,
        prefixMayBeTruncated,
      );
      if (wholeWord) {
        prefixMatchedWord = true;
      }
      const isFullMatch =
        len === target.length && (wholeWord || !prefixExpectedWord);
      const isTruncatedFencePrefixMatch =
        !isFullMatch &&
        prefixMayBeTruncated &&
        wholeWord &&
        (() => {
          const unmatchedPrefix = target.slice(0, target.length - len);
          return (
            /^[^\s\n]{1,24}\n\n$/.test(unmatchedPrefix) ||
            (/^[^\s\n]{1,24}$/.test(unmatchedPrefix) &&
              target.startsWith("\n\n", target.length - len))
          );
        })();
      if (isFullMatch || isTruncatedFencePrefixMatch) {
        prefixMatchedFull = true;
      }
      if (
        len > prefixScore &&
        (migrated || isFullMatch || isTruncatedFencePrefixMatch)
      ) {
        prefixScore = len;
      }
    };
    if (
      migrated ||
      (needsLegacyContext && directPrefixScore < anchor.prefix.length)
    ) {
      considerPrefix(projectedPrefix, beforeSlice);
      considerPrefix(strippedFencePrefixRaw, beforeSlice);
      if (dedentedPrefix !== anchor.prefix) {
        considerPrefix(dedentedPrefix, beforeSlice);
      }
      if (dedentedStrippedPrefix !== strippedFencePrefixRaw) {
        considerPrefix(dedentedStrippedPrefix, beforeSlice);
      }
      if (
        normalizedBoundaryPrefix.length > 0 &&
        normalizedBoundaryPrefix !== strippedFencePrefixRaw &&
        normalizedBoundaryPrefix !== dedentedStrippedPrefix
      ) {
        considerPrefix(normalizedBoundaryPrefix, beforeSlice);
      }
      if (
        anchor.prefix.length > 0 &&
        (beforeSlice.includes("\n") || /[ \t]{2}/.test(beforeSlice))
      ) {
        const flatBefore =
          flattenSingleLineBreaksWithOffsets(beforeSlice).flattened;
        considerPrefix(anchor.prefix, flatBefore);
        considerPrefix(strippedFencePrefixRaw, flatBefore);
        if (prefixEndsNewline && flatBefore.endsWith("\n")) {
          const flatBeforeTrimmed = flatBefore.replace(/\n+$/, "");
          considerPrefix(projectedPrefix, flatBeforeTrimmed);
          considerPrefix(strippedFencePrefix, flatBeforeTrimmed);
        } else if (prefixEndsSpace && /[ \t]$/.test(flatBefore)) {
          const flatBeforeSpaceTrimmed = flatBefore.replace(/[ \t]+$/, "");
          considerPrefix(projectedPrefix, flatBeforeSpaceTrimmed);
          considerPrefix(strippedFencePrefix, flatBeforeSpaceTrimmed);
        }
      }
      if (inlineBeforeSlice !== undefined) {
        considerPrefix(anchor.prefix, inlineBeforeSlice);
        considerPrefix(projectedPrefix, inlineBeforeSlice);
        considerPrefix(strippedFencePrefixRaw, inlineBeforeSlice);
        if (dedentedPrefix !== anchor.prefix) {
          considerPrefix(dedentedPrefix, inlineBeforeSlice);
        }
        if (dedentedStrippedPrefix !== strippedFencePrefixRaw) {
          considerPrefix(dedentedStrippedPrefix, inlineBeforeSlice);
        }
        if (
          normalizedBoundaryPrefix.length > 0 &&
          normalizedBoundaryPrefix !== strippedFencePrefixRaw &&
          normalizedBoundaryPrefix !== dedentedStrippedPrefix
        ) {
          considerPrefix(normalizedBoundaryPrefix, inlineBeforeSlice);
        }
        if (prefixEndsNewline && inlineBeforeSlice.endsWith("\n")) {
          const inlineBeforeTrimmed = inlineBeforeSlice.replace(/\n+$/, "");
          considerPrefix(projectedPrefix, inlineBeforeTrimmed);
          considerPrefix(strippedFencePrefix, inlineBeforeTrimmed);
          considerPrefix(trailingListMarkerPrefixRaw, inlineBeforeTrimmed);
          considerPrefix(trailingListMarkerPrefix, inlineBeforeTrimmed);
        } else if (prefixEndsSpace && /[ \t]$/.test(inlineBeforeSlice)) {
          const inlineBeforeSpaceTrimmed = inlineBeforeSlice.replace(
            /[ \t]+$/,
            "",
          );
          considerPrefix(projectedPrefix, inlineBeforeSpaceTrimmed);
          considerPrefix(strippedFencePrefix, inlineBeforeSpaceTrimmed);
        }
      }
      if (prefixEndsNewline && beforeSlice.endsWith("\n")) {
        const beforeTrimmed = beforeSlice.replace(/\n+$/, "");
        considerPrefix(projectedPrefix, beforeTrimmed);
        considerPrefix(strippedFencePrefix, beforeTrimmed);
        considerPrefix(trailingListMarkerPrefixRaw, beforeTrimmed);
        considerPrefix(trailingListMarkerPrefix, beforeTrimmed);
      } else if (prefixEndsSpace && /[ \t]$/.test(beforeSlice)) {
        const beforeSpaceTrimmed = beforeSlice.replace(/[ \t]+$/, "");
        considerPrefix(projectedPrefix, beforeSpaceTrimmed);
        considerPrefix(strippedFencePrefix, beforeSpaceTrimmed);
      }
    }

    if (migrated) {
      const splitsLeadingWord =
        prefixScore === 0 &&
        isUnicodeWordCharBefore(plainText, start) &&
        isUnicodeWordCharAt(plainText, start);
      const edgeBefore =
        migrationKind === "inline" && inlineBeforeSlice !== undefined
          ? inlineBeforeSlice
          : beforeSlice;
      if (
        splitsLeadingWord ||
        (!prefixEffectivelyEmpty && !prefixMatchedFull) ||
        (prefixExpectedWord && !prefixMatchedWord) ||
        (prefixEffectivelyEmpty &&
          anchor.prefix.length > 0 &&
          /[\p{L}\p{N}]/u.test(edgeBefore))
      ) {
        continue;
      }
    }

    const afterSlice = plainText.slice(
      end,
      Math.min(
        plainText.length,
        end +
          (needsLegacyContext
            ? maxSuffixContext * 2 + 16
            : maxSuffixContext + 2),
      ),
    );
    const inlineAfterSlice =
      inlineMap !== undefined && inlineEnd !== undefined
        ? inlineMap.text.slice(
            inlineEnd,
            Math.min(
              inlineMap.text.length,
              inlineEnd + (maxSuffixContext * 2 + 16),
            ),
          )
        : undefined;
    const directSuffixScore = commonPrefixLength(anchor.suffix, afterSlice);
    let suffixScore = directSuffixScore;
    let suffixMatchedWord =
      migrated && directSuffixScore > 0
        ? hasWholeWordInSuffixMatch(
            anchor.suffix,
            afterSlice,
            directSuffixScore,
            suffixMayBeTruncated,
          )
        : false;
    let suffixMatchedFull =
      migrated &&
      anchor.suffix.length > 0 &&
      directSuffixScore === anchor.suffix.length &&
      (suffixMatchedWord || !suffixExpectedWord);
    const considerSuffix = (target: string, actual: string): void => {
      if (target.length === 0) return;
      const len = commonPrefixLength(target, actual);
      if (len === 0) return;
      const wholeWord = hasWholeWordInSuffixMatch(
        target,
        actual,
        len,
        suffixMayBeTruncated,
      );
      if (wholeWord) {
        suffixMatchedWord = true;
      }
      const isFullMatch =
        len === target.length && (wholeWord || !suffixExpectedWord);
      const isTruncatedFenceSuffixMatch =
        !isFullMatch &&
        suffixMayBeTruncated &&
        wholeWord &&
        (() => {
          const unmatchedSuffix = target.slice(len);
          return (
            /^\n\n(?:[-*+]|\d+[.)]|~+|`+)?[ \t]*$/.test(unmatchedSuffix) ||
            (target.slice(0, len).endsWith("\n\n") &&
              /^(?:[-*+]|\d+[.)]|~+|`+)?[ \t]*$/.test(unmatchedSuffix))
          );
        })();
      if (isFullMatch || isTruncatedFenceSuffixMatch) {
        suffixMatchedFull = true;
      }
      if (
        len > suffixScore &&
        (migrated || isFullMatch || isTruncatedFenceSuffixMatch)
      ) {
        suffixScore = len;
      }
    };
    if (
      migrated ||
      (needsLegacyContext && directSuffixScore < anchor.suffix.length)
    ) {
      considerSuffix(projectedSuffix, afterSlice);
      considerSuffix(strippedFenceSuffixRaw, afterSlice);
      if (dedentedSuffix !== anchor.suffix) {
        considerSuffix(dedentedSuffix, afterSlice);
      }
      if (dedentedStrippedSuffix !== strippedFenceSuffixRaw) {
        considerSuffix(dedentedStrippedSuffix, afterSlice);
      }
      if (
        normalizedBoundarySuffix.length > 0 &&
        normalizedBoundarySuffix !== strippedFenceSuffixRaw &&
        normalizedBoundarySuffix !== dedentedStrippedSuffix
      ) {
        considerSuffix(normalizedBoundarySuffix, afterSlice);
      }
      if (
        anchor.suffix.length > 0 &&
        (afterSlice.includes("\n") || /[ \t]{2}/.test(afterSlice))
      ) {
        const flatAfter =
          flattenSingleLineBreaksWithOffsets(afterSlice).flattened;
        considerSuffix(anchor.suffix, flatAfter);
        considerSuffix(strippedFenceSuffixRaw, flatAfter);
        if (suffixStartsNewline && flatAfter.startsWith("\n")) {
          const flatAfterTrimmed = flatAfter.replace(/^\n+/, "");
          considerSuffix(projectedSuffix, flatAfterTrimmed);
          considerSuffix(strippedFenceSuffix, flatAfterTrimmed);
        } else if (suffixStartsSpace && /^[ \t]/.test(flatAfter)) {
          const flatAfterSpaceTrimmed = flatAfter.replace(/^[ \t]+/, "");
          considerSuffix(projectedSuffix, flatAfterSpaceTrimmed);
          considerSuffix(strippedFenceSuffix, flatAfterSpaceTrimmed);
        }
      }
      if (inlineAfterSlice !== undefined) {
        considerSuffix(anchor.suffix, inlineAfterSlice);
        considerSuffix(projectedSuffix, inlineAfterSlice);
        considerSuffix(strippedFenceSuffixRaw, inlineAfterSlice);
        if (dedentedSuffix !== anchor.suffix) {
          considerSuffix(dedentedSuffix, inlineAfterSlice);
        }
        if (dedentedStrippedSuffix !== strippedFenceSuffixRaw) {
          considerSuffix(dedentedStrippedSuffix, inlineAfterSlice);
        }
        if (
          normalizedBoundarySuffix.length > 0 &&
          normalizedBoundarySuffix !== strippedFenceSuffixRaw &&
          normalizedBoundarySuffix !== dedentedStrippedSuffix
        ) {
          considerSuffix(normalizedBoundarySuffix, inlineAfterSlice);
        }
        if (suffixStartsNewline && inlineAfterSlice.startsWith("\n")) {
          const inlineAfterTrimmed = inlineAfterSlice.replace(/^\n+/, "");
          considerSuffix(projectedSuffix, inlineAfterTrimmed);
          considerSuffix(strippedFenceSuffix, inlineAfterTrimmed);
        } else if (suffixStartsSpace && /^[ \t]/.test(inlineAfterSlice)) {
          const inlineAfterSpaceTrimmed = inlineAfterSlice.replace(
            /^[ \t]+/,
            "",
          );
          considerSuffix(projectedSuffix, inlineAfterSpaceTrimmed);
          considerSuffix(strippedFenceSuffix, inlineAfterSpaceTrimmed);
        }
      }
      if (suffixStartsNewline && afterSlice.startsWith("\n")) {
        const afterTrimmed = afterSlice.replace(/^\n+/, "");
        considerSuffix(projectedSuffix, afterTrimmed);
        considerSuffix(strippedFenceSuffix, afterTrimmed);
      } else if (suffixStartsSpace && /^[ \t]/.test(afterSlice)) {
        const afterSpaceTrimmed = afterSlice.replace(/^[ \t]+/, "");
        considerSuffix(projectedSuffix, afterSpaceTrimmed);
        considerSuffix(strippedFenceSuffix, afterSpaceTrimmed);
      }
    }

    let isWholeInlineWrapper = false;
    if (migrated) {
      const splitsTrailingWord =
        suffixScore === 0 &&
        isUnicodeWordCharBefore(plainText, end) &&
        isUnicodeWordCharAt(plainText, end);
      const edgeAfter =
        migrationKind === "inline" && inlineAfterSlice !== undefined
          ? inlineAfterSlice
          : afterSlice;
      if (
        splitsTrailingWord ||
        (!suffixEffectivelyEmpty && !suffixMatchedFull) ||
        (suffixExpectedWord && !suffixMatchedWord) ||
        (suffixEffectivelyEmpty &&
          anchor.suffix.length > 0 &&
          /[\p{L}\p{N}]/u.test(edgeAfter))
      ) {
        continue;
      }
      const contextHasWordChar = prefixMatchedWord || suffixMatchedWord;
      const coversWholeInlineDocument =
        inlineMap !== undefined &&
        inlineStart === 0 &&
        inlineEnd === inlineMap.text.length;
      const coversWholePlainDocument =
        !coversWholeInlineDocument &&
        plainText.slice(0, start).trim().length === 0 &&
        plainText.slice(end).trim().length === 0 &&
        candidates.every((other) => other.start >= start && other.end <= end);
      const matchesEntireSameSnapshot =
        snapshotMatches &&
        prefixEffectivelyEmpty &&
        suffixEffectivelyEmpty &&
        (coversWholeInlineDocument || coversWholePlainDocument);
      const matchesConsumedBoundarySameSnapshot =
        snapshotMatches &&
        prefixEffectivelyEmpty &&
        suffixEffectivelyEmpty &&
        ((boundaryFallback === "doc_start" &&
          start === 0 &&
          (end === plainText.length || plainText.startsWith("\n\n", end))) ||
          (boundaryFallback === "doc_end" &&
            end === plainText.length &&
            (start === 0 || plainText.slice(start - 2, start) === "\n\n")));
      if (
        !contextHasWordChar &&
        !matchesEntireSameSnapshot &&
        !matchesConsumedBoundarySameSnapshot
      ) {
        continue;
      }
      isWholeInlineWrapper =
        coversWholeInlineDocument &&
        matchesEntireSameSnapshot &&
        hasLegacyFenceEdge;
    }

    const contextScore = prefixScore + suffixScore;
    const score = contextScore + (caseExact ? 1 : 0);
    const directContextScore = directPrefixScore + directSuffixScore;
    const distance = Math.abs(start - anchor.startOffset);
    const strictlyBetterQuality =
      !foundCandidate ||
      score > bestScore ||
      (score === bestScore &&
        isWholeInlineWrapper &&
        !bestWholeInlineWrapper) ||
      (score === bestScore &&
        isWholeInlineWrapper === bestWholeInlineWrapper &&
        ((!migrated && bestMigrated) ||
          (migrated === bestMigrated &&
            directContextScore > bestDirectContextScore)));
    const equalQuality =
      foundCandidate &&
      score === bestScore &&
      isWholeInlineWrapper === bestWholeInlineWrapper &&
      migrated === bestMigrated &&
      directContextScore === bestDirectContextScore;

    if (strictlyBetterQuality) {
      bestQualityPositions.clear();
      bestQualityPositions.add(`${start}:${end}`);
    } else if (equalQuality) {
      bestQualityPositions.add(`${start}:${end}`);
    }

    if (
      strictlyBetterQuality ||
      (equalQuality &&
        (distance < bestDistance ||
          (distance === bestDistance && start < bestStart)))
    ) {
      foundCandidate = true;
      bestStart = start;
      bestEnd = end;
      bestScore = score;
      bestMigrated = migrated;
      bestWholeInlineWrapper = isWholeInlineWrapper;
      bestDirectContextScore = directContextScore;
      bestDistance = distance;
    }
  }

  if (!foundCandidate) {
    return { status: "unanchored", exact: anchor.exact };
  }

  if (requireUnambiguous && !snapshotMatches && bestQualityPositions.size > 1) {
    return { status: "unanchored", exact: anchor.exact };
  }

  const resolvedExact = plainText.slice(bestStart, bestEnd);

  if (
    !forceMigrated &&
    snapshotMatches &&
    bestStart === anchor.startOffset &&
    resolvedExact === anchor.exact
  ) {
    return {
      status: "exact",
      startOffset: bestStart,
      endOffset: bestEnd,
      exact: resolvedExact,
    };
  }

  return {
    status: "reanchored",
    startOffset: bestStart,
    endOffset: bestEnd,
    exact: resolvedExact,
    score: bestScore,
  };
}

function foldCaseWithOffsets(input: string): {
  readonly folded: string;
  readonly origStarts: readonly number[];
  readonly origEnds: readonly number[];
} {
  const foldedChars: string[] = [];
  const origStarts: number[] = [];
  const origEnds: number[] = [];

  for (let i = 0; i < input.length;) {
    const codePoint = input.codePointAt(i);
    if (codePoint === undefined) break;
    const step = codePoint > 0xffff ? 2 : 1;
    const raw = input.slice(i, i + step);
    const lower = raw.toLowerCase().replaceAll("\u03c2", "\u03c3");
    for (let j = 0; j < lower.length; j += 1) {
      foldedChars.push(lower[j] ?? "");
      origStarts.push(i);
      origEnds.push(i + step);
    }
    i += step;
  }

  return {
    folded: foldedChars.join(""),
    origStarts,
    origEnds,
  };
}

/** Finds every case-insensitive match across plainText with exact UTF-16 offsets. */
export function findReaderMatches(
  plainText: string,
  query: string,
): readonly ReaderTextMatch[] {
  const trimmed = query.trim();
  if (trimmed.length === 0 || plainText.length === 0) {
    return [];
  }

  const foldedQuery = foldCaseWithOffsets(trimmed).folded;
  if (foldedQuery.length === 0) {
    return [];
  }
  const {
    folded: foldedPlain,
    origStarts,
    origEnds,
  } = foldCaseWithOffsets(plainText);
  const matches: ReaderTextMatch[] = [];
  let cursor = 0;

  while (cursor <= foldedPlain.length - foldedQuery.length) {
    const found = foldedPlain.indexOf(foldedQuery, cursor);
    if (found === -1) break;
    const startOffset = origStarts[found];
    const lastFoldedIdx = found + foldedQuery.length - 1;
    const endOffset = origEnds[lastFoldedIdx];
    if (startOffset === undefined || endOffset === undefined) {
      break;
    }
    matches.push({
      index: matches.length,
      startOffset,
      endOffset,
      text: plainText.slice(startOffset, endOffset),
    });
    cursor = found + foldedQuery.length;
  }

  return matches;
}
