import { z } from "zod";
import { type HighlightAnchor, HighlightAnchorSchema } from "./highlights";
import type { Result } from "./result";

export const ReaderBlockKindSchema = z.enum([
  "heading",
  "paragraph",
  "blockquote",
  "list_item",
  "code",
]);
export type ReaderBlockKind = z.infer<typeof ReaderBlockKindSchema>;

export interface ReaderInlineStyleSpan {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly bold?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly strike?: boolean | undefined;
  readonly code?: boolean | undefined;
  readonly href?: string | undefined;
}

export interface ReaderBlock {
  readonly id: string;
  readonly kind: ReaderBlockKind;
  readonly level?: number;
  readonly ordered?: boolean;
  readonly orderIndex?: number;
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly inlineSpans?: readonly ReaderInlineStyleSpan[] | undefined;
}

export interface ReaderProjection {
  readonly plainText: string;
  readonly blocks: readonly ReaderBlock[];
}

export interface ReaderTextMatch {
  readonly index: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly text: string;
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

export const DocumentProgressUpdateInputSchema = z.strictObject({
  documentId: z.uuid(),
  readingProgress: z.number().finite().min(0).max(1),
});
export type DocumentProgressUpdateInput = z.infer<
  typeof DocumentProgressUpdateInputSchema
>;

export const DEFAULT_ANCHOR_CONTEXT_LENGTH = 48;

interface RawBlock {
  readonly kind: ReaderBlockKind;
  readonly level?: number;
  readonly ordered?: boolean;
  readonly orderIndex?: number;
  readonly text: string;
  readonly inlineSpans?: readonly ReaderInlineStyleSpan[] | undefined;
}

interface InlineCharMeta {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly strike: boolean;
  readonly code: boolean;
  readonly href: string | null;
}

const EMPTY_INLINE_META: InlineCharMeta = {
  bold: false,
  italic: false,
  strike: false,
  code: false,
  href: null,
};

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
    href: base.href ?? patch.href ?? null,
  };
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
    entry.href !== null
  );
}

function inlineMetaEqual(a: InlineCharMeta, b: InlineCharMeta): boolean {
  return (
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.strike === b.strike &&
    a.code === b.code &&
    a.href === b.href
  );
}

function applyRegexWithMeta(
  state: { readonly text: string; readonly meta: readonly InlineCharMeta[] },
  regex: RegExp,
  replacer: (
    match: RegExpExecArray,
    matchMeta: readonly InlineCharMeta[],
  ) => { readonly text: string; readonly meta: readonly InlineCharMeta[] },
): { readonly text: string; readonly meta: readonly InlineCharMeta[] } {
  const flags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
  const re = new RegExp(regex.source, flags);
  let match = re.exec(state.text);
  if (match === null) {
    return state;
  }
  const textParts: string[] = [];
  const outMeta: InlineCharMeta[] = [];
  let cursor = 0;

  while (match !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (start > cursor) {
      textParts.push(state.text.slice(cursor, start));
      for (let i = cursor; i < start; i += 1) {
        outMeta.push(state.meta[i] ?? EMPTY_INLINE_META);
      }
    }
    const replaced = replacer(match, state.meta.slice(start, end));
    textParts.push(replaced.text);
    for (const entry of replaced.meta) {
      outMeta.push(entry);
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
    }
  }

  return { text: textParts.join(""), meta: outMeta };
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

function projectInlineMarkdown(raw: string): {
  readonly text: string;
  readonly inlineSpans: readonly ReaderInlineStyleSpan[];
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
  ): { readonly text: string; readonly meta: readonly InlineCharMeta[] } => {
    const idx = literals.length;
    literals.push({ text: value, meta: literalMeta });
    const token = `${marker}${idx}\uE001`;
    return { text: token, meta: fillMeta(token.length, EMPTY_INLINE_META) };
  };

  let state: {
    readonly text: string;
    readonly meta: readonly InlineCharMeta[];
  } = {
    text: raw,
    meta: fillMeta(raw.length, EMPTY_INLINE_META),
  };

  state = applyRegexWithMeta(state, /(?<!\\)(`+)([^\n]+?)\1/g, (match) => {
    const body = match[2] ?? "";
    return protect(
      body,
      fillMeta(body.length, { ...EMPTY_INLINE_META, code: true }),
    );
  });
  state = applyRegexWithMeta(
    state,
    /\\([\\`*_{}[\]()#+\-.!>~|<&=])/g,
    (match) => {
      const escaped = match[1] ?? "";
      return protect(escaped, fillMeta(escaped.length, EMPTY_INLINE_META));
    },
  );
  state = applyRegexWithMeta(
    state,
    /!\[([^\]]*)\]\([^)]*\)/g,
    (match, matchMeta) => {
      const alt = match[1] ?? "";
      return {
        text: alt,
        meta: matchMeta.slice(2, 2 + alt.length),
      };
    },
  );
  state = applyRegexWithMeta(
    state,
    /\[([^\]]+)\]\(([^)]*)\)/g,
    (match, matchMeta) => {
      const label = match[1] ?? "";
      const openParenIdx = match.index + 1 + label.length + 1;
      const rawDestination = restoreLiteralsInString(
        extractMarkdownLinkDestination(state.text, openParenIdx),
        marker,
        literals,
      );
      const safeHref = sanitizeReaderLinkHref(rawDestination);
      const slice = matchMeta.slice(1, 1 + label.length);
      return {
        text: label,
        meta:
          safeHref !== null ? overlayMeta(slice, { href: safeHref }) : slice,
      };
    },
  );
  state = applyRegexWithMeta(
    state,
    /\*\*(?!\s)([^\n]*?\S)\*\*/g,
    (match, matchMeta) => {
      const inner = match[1] ?? "";
      return {
        text: inner,
        meta: overlayMeta(matchMeta.slice(2, 2 + inner.length), { bold: true }),
      };
    },
  );
  state = applyRegexWithMeta(
    state,
    /(^|[^\w])__(?!\s)([^\n]*?\S)__(?=[^\w]|$)/g,
    (match, matchMeta) => {
      const lead = match[1] ?? "";
      const inner = match[2] ?? "";
      const innerStart = lead.length + 2;
      return {
        text: `${lead}${inner}`,
        meta: [
          ...matchMeta.slice(0, lead.length),
          ...overlayMeta(
            matchMeta.slice(innerStart, innerStart + inner.length),
            {
              bold: true,
            },
          ),
        ],
      };
    },
  );
  state = applyRegexWithMeta(
    state,
    /~~(?!\s)([^\n]*?\S)~~/g,
    (match, matchMeta) => {
      const inner = match[1] ?? "";
      return {
        text: inner,
        meta: overlayMeta(matchMeta.slice(2, 2 + inner.length), {
          strike: true,
        }),
      };
    },
  );
  state = applyRegexWithMeta(
    state,
    /(^|[^\w])\*(?!\s)([^*\n]*?[^*\s\n])\*(?=[^\w]|$)/g,
    (match, matchMeta) => {
      const lead = match[1] ?? "";
      const inner = match[2] ?? "";
      const innerStart = lead.length + 1;
      return {
        text: `${lead}${inner}`,
        meta: [
          ...matchMeta.slice(0, lead.length),
          ...overlayMeta(
            matchMeta.slice(innerStart, innerStart + inner.length),
            {
              italic: true,
            },
          ),
        ],
      };
    },
  );
  state = applyRegexWithMeta(
    state,
    /(^|[^\w])_(?!\s)([^_\n]*?[^_\s\n])_(?=[^\w]|$)/g,
    (match, matchMeta) => {
      const lead = match[1] ?? "";
      const inner = match[2] ?? "";
      const innerStart = lead.length + 1;
      return {
        text: `${lead}${inner}`,
        meta: [
          ...matchMeta.slice(0, lead.length),
          ...overlayMeta(
            matchMeta.slice(innerStart, innerStart + inner.length),
            {
              italic: true,
            },
          ),
        ],
      };
    },
  );
  state = applyRegexWithMeta(state, /[ \t]+/g, (_match, matchMeta) => ({
    text: " ",
    meta: [matchMeta[0] ?? EMPTY_INLINE_META],
  }));

  if (literals.length > 0) {
    const textParts: string[] = [];
    const outMeta: InlineCharMeta[] = [];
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
        }
        searchFrom = endMarker + 1;
        found = state.text.indexOf(marker, searchFrom);
        continue;
      }
      if (found > searchFrom) {
        textParts.push(state.text.slice(searchFrom, found));
        for (let i = searchFrom; i < found; i += 1) {
          outMeta.push(state.meta[i] ?? EMPTY_INLINE_META);
        }
      }
      const outer = state.meta[found] ?? EMPTY_INLINE_META;
      textParts.push(literal.text);
      for (const item of literal.meta) {
        outMeta.push(mergeMeta(item, outer));
      }
      searchFrom = endMarker + 1;
      found = state.text.indexOf(marker, searchFrom);
    }
    if (searchFrom < state.text.length) {
      textParts.push(state.text.slice(searchFrom));
      for (let i = searchFrom; i < state.text.length; i += 1) {
        outMeta.push(state.meta[i] ?? EMPTY_INLINE_META);
      }
    }
    state = { text: textParts.join(""), meta: outMeta };
  }

  const trimmedStart = state.text.length - state.text.trimStart().length;
  const trimmedEnd = Math.max(trimmedStart, state.text.trimEnd().length);
  const finalText = state.text.slice(trimmedStart, trimmedEnd);
  const finalMeta = state.meta.slice(trimmedStart, trimmedEnd);
  return {
    text: finalText,
    inlineSpans: buildLocalInlineSpans(finalMeta),
  };
}

function isHorizontalRule(trimmed: string): boolean {
  return /^(?:[-*_]\s*){3,}$/.test(trimmed);
}

/** Projects Markdown into deterministic UTF-16 blocks and plain text shared across web and Expo. */
export function projectMarkdownToReaderText(
  markdown: string,
): ReaderProjection {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const rawBlocks: RawBlock[] = [];

  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();

    if (trimmed.length === 0 || isHorizontalRule(trimmed)) {
      index += 1;
      continue;
    }

    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch !== null) {
      const fence = fenceMatch[1] ?? "```";
      const fenceChar = fence[0] ?? "`";
      const fenceLen = fence.length;
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length) {
        const candidate = lines[index] ?? "";
        const closeTrimmed = candidate.trim();
        if (
          closeTrimmed.startsWith(fenceChar.repeat(fenceLen)) &&
          closeTrimmed.replaceAll(fenceChar, "").trim().length === 0
        ) {
          index += 1;
          break;
        }
        codeLines.push(candidate);
        index += 1;
      }
      const codeText = codeLines.join("\n").trimEnd();
      if (codeText.length > 0) {
        rawBlocks.push({ kind: "code", text: codeText });
      }
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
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
        });
      }
      index += 1;
      continue;
    }

    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (index < lines.length) {
        const current = (lines[index] ?? "").trim();
        if (!current.startsWith(">")) {
          break;
        }
        const stripped = current.replace(/^(?:>\s*)+/, "").trim();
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
        });
      }
      continue;
    }

    const unorderedMatch = /^[-*+]\s+(.+)$/.exec(trimmed);
    if (unorderedMatch !== null) {
      const itemText = (unorderedMatch[1] ?? "").replace(/^(?:>\s*)+/, "");
      const item = projectInlineMarkdown(itemText);
      if (item.text.length > 0) {
        rawBlocks.push({
          kind: "list_item",
          ordered: false,
          text: item.text,
          ...(item.inlineSpans.length > 0
            ? { inlineSpans: item.inlineSpans }
            : {}),
        });
      }
      index += 1;
      continue;
    }

    const orderedMatch = /^(\d+)[.)]\s+(.+)$/.exec(trimmed);
    if (orderedMatch !== null) {
      const orderIndex = Number.parseInt(orderedMatch[1] ?? "1", 10);
      const itemText = (orderedMatch[2] ?? "").replace(/^(?:>\s*)+/, "");
      const item = projectInlineMarkdown(itemText);
      if (item.text.length > 0) {
        rawBlocks.push({
          kind: "list_item",
          ordered: true,
          orderIndex: Number.isFinite(orderIndex) ? orderIndex : 1,
          text: item.text,
          ...(item.inlineSpans.length > 0
            ? { inlineSpans: item.inlineSpans }
            : {}),
        });
      }
      index += 1;
      continue;
    }

    const paragraphLines: string[] = [];
    while (index < lines.length) {
      const current = (lines[index] ?? "").trim();
      if (
        current.length === 0 ||
        isHorizontalRule(current) ||
        /^(`{3,}|~{3,})/.test(current) ||
        /^#{1,6}\s+/.test(current) ||
        current.startsWith(">") ||
        /^[-*+]\s+/.test(current) ||
        /^\d+[.)]\s+/.test(current)
      ) {
        break;
      }
      paragraphLines.push(current);
      index += 1;
    }
    const paragraph = projectInlineMarkdown(paragraphLines.join(" "));
    if (paragraph.text.length > 0) {
      rawBlocks.push({
        kind: "paragraph",
        text: paragraph.text,
        ...(paragraph.inlineSpans.length > 0
          ? { inlineSpans: paragraph.inlineSpans }
          : {}),
      });
    }
  }

  const blocks: ReaderBlock[] = [];
  const parts: string[] = [];
  let cursor = 0;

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
    blocks.push({
      id: `block-${blockIdx}`,
      kind: raw.kind,
      ...(raw.level !== undefined ? { level: raw.level } : {}),
      ...(raw.ordered !== undefined ? { ordered: raw.ordered } : {}),
      ...(raw.orderIndex !== undefined ? { orderIndex: raw.orderIndex } : {}),
      text: raw.text,
      startOffset,
      endOffset,
      ...(globalInlineSpans !== undefined
        ? { inlineSpans: globalInlineSpans }
        : {}),
    });
  }

  return {
    plainText: parts.join(""),
    blocks,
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

function normalizeLegacyAnchorContext(value: string): string {
  return value.replace(/(^|\s)(?:>\s*)+/g, "$1").replace(/\\([<&=])/g, "$1");
}

/** Resolves a stored HighlightAnchor against projected plain text into exact, reanchored, or unanchored. */
export function resolveHighlightAnchor(
  plainText: string,
  anchor: HighlightAnchor,
  currentSnapshotId?: string | null,
): ResolvedHighlightAnchor {
  const snapshotMatches =
    currentSnapshotId === undefined ||
    currentSnapshotId === null ||
    currentSnapshotId === anchor.snapshotId;

  const prefixMatches =
    anchor.startOffset >= anchor.prefix.length &&
    plainText.slice(
      anchor.startOffset - anchor.prefix.length,
      anchor.startOffset,
    ) === anchor.prefix;
  const suffixMatches =
    anchor.endOffset + anchor.suffix.length <= plainText.length &&
    plainText.slice(
      anchor.endOffset,
      anchor.endOffset + anchor.suffix.length,
    ) === anchor.suffix;

  if (
    snapshotMatches &&
    anchor.startOffset >= 0 &&
    anchor.endOffset <= plainText.length &&
    plainText.slice(anchor.startOffset, anchor.endOffset) === anchor.exact &&
    prefixMatches &&
    suffixMatches
  ) {
    return {
      status: "exact",
      startOffset: anchor.startOffset,
      endOffset: anchor.endOffset,
      exact: anchor.exact,
    };
  }

  let candidateStarts = findAllOccurrences(plainText, anchor.exact);
  let caseExact = true;

  if (candidateStarts.length === 0) {
    const lowerPlain = plainText.toLowerCase();
    const lowerExact = anchor.exact.toLowerCase();
    if (
      lowerPlain.length === plainText.length &&
      lowerExact.length === anchor.exact.length
    ) {
      candidateStarts = findAllOccurrences(lowerPlain, lowerExact);
      caseExact = false;
    }
  }

  if (candidateStarts.length === 0) {
    return { status: "unanchored", exact: anchor.exact };
  }

  const normalizedPrefix = normalizeLegacyAnchorContext(anchor.prefix);
  const normalizedSuffix = normalizeLegacyAnchorContext(anchor.suffix);
  const hasNormalizedContext =
    normalizedPrefix !== anchor.prefix || normalizedSuffix !== anchor.suffix;

  let bestStart = candidateStarts[0] ?? 0;
  let bestScore = -1;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const start of candidateStarts) {
    const end = start + anchor.exact.length;
    const beforeSlice = plainText.slice(
      Math.max(0, start - anchor.prefix.length),
      start,
    );
    const afterSlice = plainText.slice(
      end,
      Math.min(plainText.length, end + anchor.suffix.length),
    );
    const rawContextScore =
      commonSuffixLength(anchor.prefix, beforeSlice) +
      commonPrefixLength(anchor.suffix, afterSlice);
    let contextScore = rawContextScore;
    if (hasNormalizedContext) {
      const beforeNormSlice = plainText.slice(
        Math.max(0, start - normalizedPrefix.length),
        start,
      );
      const afterNormSlice = plainText.slice(
        end,
        Math.min(plainText.length, end + normalizedSuffix.length),
      );
      const normContextScore =
        commonSuffixLength(normalizedPrefix, beforeNormSlice) +
        commonPrefixLength(normalizedSuffix, afterNormSlice);
      if (normContextScore > contextScore) {
        contextScore = normContextScore;
      }
    }
    const score = contextScore + (caseExact ? 1 : 0);
    const distance = Math.abs(start - anchor.startOffset);

    if (
      score > bestScore ||
      (score === bestScore && distance < bestDistance) ||
      (score === bestScore && distance === bestDistance && start < bestStart)
    ) {
      bestStart = start;
      bestScore = score;
      bestDistance = distance;
    }
  }

  const bestEnd = bestStart + anchor.exact.length;
  const resolvedExact = plainText.slice(bestStart, bestEnd);

  if (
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
