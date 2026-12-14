export interface TextChunk {
  readonly chunkIndex: number;
  readonly content: string;
  readonly anchor: {
    readonly heading: string | null;
    readonly charStart: number;
    readonly charEnd: number;
  };
}

interface TextRange {
  readonly start: number;
  readonly end: number;
}

interface BaseChunk extends TextRange {
  readonly heading: string | null;
}

const HEADING_RE = /^#{1,6}\s+(.+)$/;
const BLOCK_SEPARATOR_RE = /\n{2,}/g;

function isWhitespace(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function trimRange(text: string, range: TextRange): TextRange | null {
  let start = range.start;
  let end = range.end;
  while (start < end && isWhitespace(text, start)) start += 1;
  while (end > start && isWhitespace(text, end - 1)) end -= 1;
  return end > start ? { start, end } : null;
}

function isHighSurrogate(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
}

function splitOversizedRange(
  text: string,
  range: TextRange,
  maxChars: number,
): TextRange[] {
  const pieces: TextRange[] = [];
  let start = range.start;
  while (range.end - start > maxChars) {
    const windowEnd = start + maxChars;
    let breakAt = windowEnd;
    while (breakAt > start && !isWhitespace(text, breakAt)) breakAt -= 1;
    let pieceEnd: number;
    let nextStart: number;
    if (breakAt > start) {
      pieceEnd = breakAt;
      nextStart = breakAt;
    } else {
      pieceEnd =
        windowEnd - 1 > start && isHighSurrogate(text, windowEnd - 1)
          ? windowEnd - 1
          : windowEnd;
      nextStart = pieceEnd;
    }
    const piece = trimRange(text, { start, end: pieceEnd });
    if (piece !== null) pieces.push(piece);
    start = nextStart;
    while (start < range.end && isWhitespace(text, start)) start += 1;
  }
  const tail = trimRange(text, { start, end: range.end });
  if (tail !== null) pieces.push(tail);
  return pieces;
}

function blockRanges(text: string): TextRange[] {
  const ranges: TextRange[] = [];
  let cursor = 0;
  for (const match of text.matchAll(BLOCK_SEPARATOR_RE)) {
    ranges.push({ start: cursor, end: match.index });
    cursor = match.index + match[0].length;
  }
  ranges.push({ start: cursor, end: text.length });
  return ranges;
}

function buildBaseChunks(text: string, maxChars: number): BaseChunk[] {
  const baseChunks: BaseChunk[] = [];
  let heading: string | null = null;
  let buffer: TextRange | null = null;

  const flush = () => {
    if (buffer !== null) baseChunks.push({ ...buffer, heading });
    buffer = null;
  };

  for (const rawBlock of blockRanges(text)) {
    const block = trimRange(text, rawBlock);
    if (block === null) continue;
    const headingMatch = HEADING_RE.exec(text.slice(block.start, block.end));
    if (headingMatch?.[1] !== undefined) {
      flush();
      heading = headingMatch[1].trim();
    }
    for (const piece of splitOversizedRange(text, block, maxChars)) {
      if (buffer === null) {
        buffer = piece;
      } else if (piece.end - buffer.start <= maxChars) {
        buffer = { start: buffer.start, end: piece.end };
      } else {
        flush();
        buffer = piece;
      }
    }
  }
  flush();
  return baseChunks;
}

function overlapStart(
  text: string,
  previous: TextRange,
  earliestStart: number,
): number | null {
  const rawStart = Math.max(previous.start, earliestStart);
  let start = rawStart;
  if (
    start > previous.start &&
    !isWhitespace(text, start - 1) &&
    !isWhitespace(text, start)
  ) {
    while (start < previous.end && !isWhitespace(text, start)) start += 1;
  }
  while (start < previous.end && isWhitespace(text, start)) start += 1;
  if (start < previous.end) return start;
  const fallback =
    rawStart < previous.end && isLowSurrogate(text, rawStart)
      ? rawStart + 1
      : rawStart;
  return fallback < previous.end ? fallback : null;
}

export function chunkMarkdown(
  markdown: string,
  maxChars = 1200,
  overlapChars = 160,
): TextChunk[] {
  const normalized = markdown.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) return [];

  const boundedMax = Math.max(1, Math.floor(maxChars));
  const boundedOverlap =
    overlapChars > 0
      ? Math.min(Math.floor(overlapChars), Math.floor(boundedMax / 2))
      : 0;
  const baseChunks = buildBaseChunks(normalized, boundedMax);

  return baseChunks.map((base, chunkIndex) => {
    const previous = baseChunks[chunkIndex - 1];
    const start =
      previous === undefined || boundedOverlap === 0
        ? base.start
        : (overlapStart(
            normalized,
            previous,
            Math.max(
              previous.end - boundedOverlap,
              base.end - boundedMax - boundedOverlap,
            ),
          ) ?? base.start);
    return {
      chunkIndex,
      content: normalized.slice(start, base.end),
      anchor: {
        heading: base.heading,
        charStart: start,
        charEnd: base.end,
      },
    };
  });
}
