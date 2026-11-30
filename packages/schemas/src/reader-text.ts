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

export interface ReaderBlock {
  readonly id: string;
  readonly kind: ReaderBlockKind;
  readonly level?: number;
  readonly ordered?: boolean;
  readonly orderIndex?: number;
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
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
}

function stripInlineMarkdown(raw: string): string {
  const literals: string[] = [];
  let marker = "\uE000ALMETIALIT";
  while (raw.includes(marker)) {
    marker += "_";
  }
  const protect = (value: string): string => {
    const idx = literals.length;
    literals.push(value);
    return `${marker}${idx}\uE001`;
  };

  let text = raw.replace(
    /(?<!\\)(`+)([^\n]+?)\1/g,
    (_match, _ticks: string, body: string) => protect(body),
  );
  text = text.replace(
    /\\([\\`*_{}[\]()#+\-.!>~|])/g,
    (_match, escaped: string) => protect(escaped),
  );
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = text.replace(/\*\*(?!\s)([^\n]*?\S)\*\*/g, "$1");
  text = text.replace(/(^|[^\w])__(?!\s)([^\n]*?\S)__(?=[^\w]|$)/g, "$1$2");
  text = text.replace(/~~(?!\s)([^\n]*?\S)~~/g, "$1");
  text = text.replace(
    /(^|[^\w])\*(?!\s)([^*\n]*?[^*\s\n])\*(?=[^\w]|$)/g,
    "$1$2",
  );
  text = text.replace(
    /(^|[^\w])_(?!\s)([^_\n]*?[^_\s\n])_(?=[^\w]|$)/g,
    "$1$2",
  );
  text = text.replace(/[ \t]+/g, " ");

  for (let i = 0; i < literals.length; i += 1) {
    const literal = literals[i] ?? "";
    text = text.replaceAll(`${marker}${i}\uE001`, () => literal);
  }
  return text.trim();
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
      const content = stripInlineMarkdown(rawHeading);
      if (content.length > 0) {
        rawBlocks.push({
          kind: "heading",
          level: hashes.length,
          text: content,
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
        const stripped = current.replace(/^>+\s?/, "").trim();
        if (stripped.length > 0) {
          quoteLines.push(stripped);
        }
        index += 1;
      }
      const quoteText = stripInlineMarkdown(quoteLines.join(" "));
      if (quoteText.length > 0) {
        rawBlocks.push({ kind: "blockquote", text: quoteText });
      }
      continue;
    }

    const unorderedMatch = /^[-*+]\s+(.+)$/.exec(trimmed);
    if (unorderedMatch !== null) {
      const itemText = stripInlineMarkdown(unorderedMatch[1] ?? "");
      if (itemText.length > 0) {
        rawBlocks.push({
          kind: "list_item",
          ordered: false,
          text: itemText,
        });
      }
      index += 1;
      continue;
    }

    const orderedMatch = /^(\d+)[.)]\s+(.+)$/.exec(trimmed);
    if (orderedMatch !== null) {
      const orderIndex = Number.parseInt(orderedMatch[1] ?? "1", 10);
      const itemText = stripInlineMarkdown(orderedMatch[2] ?? "");
      if (itemText.length > 0) {
        rawBlocks.push({
          kind: "list_item",
          ordered: true,
          orderIndex: Number.isFinite(orderIndex) ? orderIndex : 1,
          text: itemText,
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
    const paragraphText = stripInlineMarkdown(paragraphLines.join(" "));
    if (paragraphText.length > 0) {
      rawBlocks.push({ kind: "paragraph", text: paragraphText });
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
    blocks.push({
      id: `block-${blockIdx}`,
      kind: raw.kind,
      ...(raw.level !== undefined ? { level: raw.level } : {}),
      ...(raw.ordered !== undefined ? { ordered: raw.ordered } : {}),
      ...(raw.orderIndex !== undefined ? { orderIndex: raw.orderIndex } : {}),
      text: raw.text,
      startOffset,
      endOffset,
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

  if (
    snapshotMatches &&
    anchor.startOffset >= 0 &&
    anchor.endOffset <= plainText.length &&
    plainText.slice(anchor.startOffset, anchor.endOffset) === anchor.exact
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
    const prefixScore = commonSuffixLength(anchor.prefix, beforeSlice);
    const suffixScore = commonPrefixLength(anchor.suffix, afterSlice);
    const score = prefixScore + suffixScore + (caseExact ? 1 : 0);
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
