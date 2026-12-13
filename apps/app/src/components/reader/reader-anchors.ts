import {
  buildHighlightAnchor,
  createHighlightResolutionIndex,
  type HighlightAnchor,
  type ReaderBlock,
  type ReaderInlineStyleSpan,
  type ReaderProjection,
  type ReaderTextMatch,
  type ResolvedHighlightAnchor,
  type Result,
  resolveHighlightAnchor,
} from "@almetia/schemas";

export interface ReaderSelectionInput {
  readonly snapshotId: string;
  readonly projection: ReaderProjection;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface AnchoredHighlightSpan {
  readonly highlightId: string;
  readonly status: "exact" | "reanchored";
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface ResolvedDocumentHighlight {
  readonly highlightId: string;
  readonly resolved: ResolvedHighlightAnchor;
}

export interface ReaderBlockSegment {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly text: string;
  readonly highlightId: string | null;
  readonly highlightIds: readonly string[];
  readonly highlightStatus: "exact" | "reanchored" | null;
  readonly findMatchIndex: number | null;
  readonly isActiveMatch: boolean;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly strike: boolean;
  readonly code: boolean;
  readonly sup: boolean;
  readonly sub: boolean;
  readonly math: string | null;
  readonly href: string | null;
}

export function mapSelectionToAnchor(
  input: ReaderSelectionInput,
): Result<HighlightAnchor, "invalid_range" | "empty_selection"> {
  return buildHighlightAnchor({
    snapshotId: input.snapshotId,
    plainText: input.projection.plainText,
    startOffset: input.startOffset,
    endOffset: input.endOffset,
  });
}

export function resolveHighlightsAgainstProjection(
  plainText: string,
  highlights: readonly {
    readonly id: string;
    readonly anchor: HighlightAnchor | null;
  }[],
  currentSnapshotId: string | null,
): {
  readonly byHighlightId: ReadonlyMap<string, ResolvedHighlightAnchor>;
  readonly spans: readonly AnchoredHighlightSpan[];
} {
  const byHighlightId = new Map<string, ResolvedHighlightAnchor>();
  const spans: AnchoredHighlightSpan[] = [];
  const resolutionIndex = createHighlightResolutionIndex(plainText);

  for (const highlight of highlights) {
    if (highlight.anchor === null) continue;
    const resolved = resolveHighlightAnchor(
      plainText,
      highlight.anchor,
      currentSnapshotId,
      resolutionIndex,
    );
    byHighlightId.set(highlight.id, resolved);
    if (resolved.status === "exact" || resolved.status === "reanchored") {
      spans.push({
        highlightId: highlight.id,
        status: resolved.status,
        startOffset: resolved.startOffset,
        endOffset: resolved.endOffset,
      });
    }
  }

  return { byHighlightId, spans };
}

function findFirstOverlappingMatchIndex(
  matches: readonly ReaderTextMatch[],
  blockStart: number,
): number {
  let lo = 0;
  let hi = matches.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const candidate = matches[mid];
    if (candidate !== undefined && candidate.endOffset <= blockStart) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

export function indexMatchesByBlock(
  blocks: readonly ReaderBlock[],
  findMatches: readonly ReaderTextMatch[],
): ReadonlyMap<string, readonly ReaderTextMatch[]> {
  const byBlockId = new Map<string, readonly ReaderTextMatch[]>();
  if (findMatches.length === 0) {
    return byBlockId;
  }
  let cursor = 0;
  for (const block of blocks) {
    while (cursor < findMatches.length) {
      const candidate = findMatches[cursor];
      if (candidate === undefined || candidate.endOffset > block.startOffset) {
        break;
      }
      cursor += 1;
    }
    const blockMatches: ReaderTextMatch[] = [];
    let scan = cursor;
    while (scan < findMatches.length) {
      const candidate = findMatches[scan];
      if (candidate === undefined || candidate.startOffset >= block.endOffset) {
        break;
      }
      if (candidate.endOffset > block.startOffset) {
        blockMatches.push(candidate);
      }
      scan += 1;
    }
    if (blockMatches.length > 0) {
      byBlockId.set(block.id, blockMatches);
    }
  }
  return byBlockId;
}

export function buildBlockSegments(
  block: ReaderBlock,
  highlights: readonly AnchoredHighlightSpan[],
  findMatches: readonly ReaderTextMatch[],
  activeMatchIndex: number,
): readonly ReaderBlockSegment[] {
  const points = new Set<number>([block.startOffset, block.endOffset]);
  const blockHighlights: AnchoredHighlightSpan[] = [];

  for (const span of highlights) {
    const start = Math.max(block.startOffset, span.startOffset);
    const end = Math.min(block.endOffset, span.endOffset);
    if (start < end) {
      blockHighlights.push(span);
      points.add(start);
      points.add(end);
    }
  }

  const blockMatches: ReaderTextMatch[] = [];
  const firstIdx = findFirstOverlappingMatchIndex(
    findMatches,
    block.startOffset,
  );
  for (let idx = firstIdx; idx < findMatches.length; idx += 1) {
    const match = findMatches[idx];
    if (match === undefined || match.startOffset >= block.endOffset) {
      break;
    }
    const start = Math.max(block.startOffset, match.startOffset);
    const end = Math.min(block.endOffset, match.endOffset);
    if (start < end) {
      blockMatches.push(match);
      points.add(start);
      points.add(end);
    }
  }

  const blockInlineSpans: ReaderInlineStyleSpan[] = [];
  const atomicMathRanges: {
    readonly startOffset: number;
    readonly endOffset: number;
  }[] = [];
  if (block.inlineSpans !== undefined) {
    for (const span of block.inlineSpans) {
      const start = Math.max(block.startOffset, span.startOffset);
      const end = Math.min(block.endOffset, span.endOffset);
      if (start < end) {
        blockInlineSpans.push(span);
        points.add(start);
        points.add(end);
        if (span.math !== undefined) {
          atomicMathRanges.push({ startOffset: start, endOffset: end });
        }
      }
    }
    if (blockInlineSpans.length > 1) {
      blockInlineSpans.sort((a, b) => a.startOffset - b.startOffset);
    }
  }

  if (atomicMathRanges.length > 0) {
    for (const pt of Array.from(points)) {
      if (
        atomicMathRanges.some(
          (range) => pt > range.startOffset && pt < range.endOffset,
        )
      ) {
        points.delete(pt);
      }
    }
  }

  const sorted = Array.from(points).sort((a, b) => a - b);
  const segments: ReaderBlockSegment[] = [];
  let matchCursor = 0;
  let inlineCursor = 0;

  for (let i = 0; i < sorted.length - 1; i += 1) {
    const segStart = sorted[i];
    const segEnd = sorted[i + 1];
    if (segStart === undefined || segEnd === undefined || segStart >= segEnd) {
      continue;
    }

    while (matchCursor < blockMatches.length) {
      const candidate = blockMatches[matchCursor];
      if (candidate === undefined || candidate.endOffset > segStart) {
        break;
      }
      matchCursor += 1;
    }
    let coveringMatch: (typeof blockMatches)[number] | undefined;
    for (let m = matchCursor; m < blockMatches.length; m += 1) {
      const candidate = blockMatches[m];
      if (candidate === undefined || candidate.startOffset >= segEnd) {
        break;
      }
      if (candidate.endOffset > segStart) {
        if (
          coveringMatch === undefined ||
          candidate.index === activeMatchIndex
        ) {
          coveringMatch = candidate;
        }
        if (candidate.index === activeMatchIndex) {
          break;
        }
      }
    }

    const coveringHighlights =
      blockHighlights.length === 0
        ? []
        : blockHighlights.filter(
            (span) => span.startOffset < segEnd && span.endOffset > segStart,
          );
    const coveringHighlight = coveringHighlights[0];

    while (inlineCursor < blockInlineSpans.length) {
      const candidate = blockInlineSpans[inlineCursor];
      if (candidate === undefined || candidate.endOffset > segStart) {
        break;
      }
      inlineCursor += 1;
    }

    let bold = false;
    let italic = false;
    let strike = false;
    let code = false;
    let sup = false;
    let sub = false;
    let math: string | null = null;
    let href: string | null = null;
    for (let j = inlineCursor; j < blockInlineSpans.length; j += 1) {
      const span = blockInlineSpans[j];
      if (span === undefined || span.startOffset >= segEnd) {
        break;
      }
      if (span.startOffset <= segStart && span.endOffset >= segEnd) {
        if (span.bold === true) bold = true;
        if (span.italic === true) italic = true;
        if (span.strike === true) strike = true;
        if (span.code === true) code = true;
        if (span.sup === true) sup = true;
        if (span.sub === true) sub = true;
        if (math === null && span.math !== undefined) {
          math = span.math;
        }
        if (href === null && span.href !== undefined) {
          href = span.href;
        }
      }
    }

    segments.push({
      startOffset: segStart,
      endOffset: segEnd,
      text: block.text.slice(
        segStart - block.startOffset,
        segEnd - block.startOffset,
      ),
      highlightId: coveringHighlight?.highlightId ?? null,
      highlightIds: coveringHighlights.map((span) => span.highlightId),
      highlightStatus: coveringHighlight?.status ?? null,
      findMatchIndex: coveringMatch?.index ?? null,
      isActiveMatch:
        coveringMatch !== undefined && coveringMatch.index === activeMatchIndex,
      bold,
      italic,
      strike,
      code,
      sup,
      sub,
      math,
      href,
    });
  }

  return segments;
}

function findEnclosingBlockElement(
  proseRoot: HTMLElement,
  node: Node,
): HTMLElement | null {
  let current: Node | null = node;
  while (current !== null && current !== proseRoot) {
    if (
      current instanceof HTMLElement &&
      current.hasAttribute("data-reader-block-id")
    ) {
      return current;
    }
    current = current.parentNode;
  }
  return null;
}

function readAtomicLength(node: Element): number | null {
  const raw = node.getAttribute("data-reader-atomic-length");
  if (raw === null) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function measureLocalOffsetInsideBlock(
  blockEl: HTMLElement,
  container: Node,
  offset: number,
  edge: "start" | "end",
): number | null {
  if (!blockEl.contains(container)) {
    return null;
  }

  let total = 0;

  const walk = (node: Node): number | null => {
    if (node instanceof Element) {
      if (node.getAttribute("data-reader-non-text") === "true") {
        if (node === container || node.contains(container)) {
          return total;
        }
        return null;
      }
      const atomicLen = readAtomicLength(node);
      if (atomicLen !== null) {
        if (node === container) {
          const atStart = offset <= 0;
          return atStart ? total : total + atomicLen;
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
          if (child === undefined) continue;
          walk(child);
        }
        return total;
      }
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        if (child === undefined) continue;
        const found = walk(child);
        if (found !== null) {
          return found;
        }
      }
      return null;
    }

    if (node.nodeType === Node.TEXT_NODE) {
      const len = node.textContent?.length ?? 0;
      if (node === container) {
        const clamped = Math.max(0, Math.min(offset, len));
        return total + clamped;
      }
      total += len;
      return null;
    }

    return null;
  };

  return walk(blockEl);
}

function resolveDomPointToProjectionOffset(
  proseRoot: HTMLElement,
  node: Node,
  offset: number,
  blocksById: ReadonlyMap<string, ReaderBlock>,
  edge: "start" | "end",
): number | null {
  if (!proseRoot.contains(node)) {
    return null;
  }
  const blockEl = findEnclosingBlockElement(proseRoot, node);
  if (blockEl === null) {
    return null;
  }
  const blockId = blockEl.getAttribute("data-reader-block-id");
  if (blockId === null) {
    return null;
  }
  const block = blocksById.get(blockId);
  if (block === undefined) {
    return null;
  }
  const local = measureLocalOffsetInsideBlock(blockEl, node, offset, edge);
  if (local === null) {
    return null;
  }
  return block.startOffset + Math.min(local, block.text.length);
}

/** Maps a DOM Range inside proseRoot (including across split <mark> and atomic math nodes) to exact UTF-16 projection offsets. */
export function resolveRangeOffsetsInProse(
  proseRoot: HTMLElement,
  range: Range,
  blocks: readonly ReaderBlock[],
): { readonly startOffset: number; readonly endOffset: number } | null {
  if (range.collapsed) {
    return null;
  }
  const blocksById = new Map(blocks.map((block) => [block.id, block]));
  const start = resolveDomPointToProjectionOffset(
    proseRoot,
    range.startContainer,
    range.startOffset,
    blocksById,
    "start",
  );
  const end = resolveDomPointToProjectionOffset(
    proseRoot,
    range.endContainer,
    range.endOffset,
    blocksById,
    "end",
  );
  if (start === null || end === null || end <= start) {
    return null;
  }
  return { startOffset: start, endOffset: end };
}

/** Computes a clamped 0..1 reading progress ratio, returning null for short non-scrollable Documents. */
export function computeScrollProgress(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
): number | null {
  const scrollable = scrollHeight - clientHeight;
  if (
    !Number.isFinite(scrollTop) ||
    !Number.isFinite(scrollable) ||
    scrollable <= 1
  ) {
    return null;
  }
  const ratio = Math.min(1, Math.max(0, scrollTop / scrollable));
  return Math.round(ratio * 10_000) / 10_000;
}

export function computeTargetScrollTop(
  progress: number,
  scrollHeight: number,
  clientHeight: number,
): number | null {
  const scrollable = scrollHeight - clientHeight;
  if (
    !Number.isFinite(progress) ||
    !Number.isFinite(scrollable) ||
    scrollable <= 1
  ) {
    return null;
  }
  const clamped = Math.min(1, Math.max(0, progress));
  return Math.round(clamped * scrollable);
}

export interface VisibleBlockAnchor {
  readonly blockId: string;
  readonly offsetFromViewportTop: number;
  readonly visibleFraction: number;
}

export function captureTopVisibleBlockAnchor(
  proseEl: HTMLElement | null,
  dockBottomY: number,
  scrollY: number,
): VisibleBlockAnchor | null {
  if (proseEl === null || !Number.isFinite(scrollY) || scrollY <= 1) {
    return null;
  }
  const safeDockBottom = Number.isFinite(dockBottomY)
    ? Math.max(0, dockBottomY)
    : 0;
  const blocks = proseEl.querySelectorAll("[data-reader-block-id]");
  for (const node of blocks) {
    if (!(node instanceof HTMLElement)) {
      continue;
    }
    const blockId = node.getAttribute("data-reader-block-id");
    if (blockId === null || blockId.length === 0) {
      continue;
    }
    const rect = node.getBoundingClientRect();
    if (rect.bottom <= safeDockBottom + 1) {
      continue;
    }
    if (rect.top < safeDockBottom && rect.height > 1) {
      const fraction = Math.min(
        1,
        Math.max(0, (safeDockBottom - rect.top) / rect.height),
      );
      return {
        blockId,
        offsetFromViewportTop: safeDockBottom,
        visibleFraction: Math.round(fraction * 10_000) / 10_000,
      };
    }
    return {
      blockId,
      offsetFromViewportTop: rect.top,
      visibleFraction: 0,
    };
  }
  return null;
}

export function computeBlockAnchorScrollDelta(
  proseEl: HTMLElement | null,
  anchor: VisibleBlockAnchor,
  dockBottomY: number,
): number | null {
  if (proseEl === null) {
    return null;
  }
  const safeDockBottom = Number.isFinite(dockBottomY)
    ? Math.max(0, dockBottomY)
    : 0;
  const blocks = proseEl.querySelectorAll("[data-reader-block-id]");
  for (const node of blocks) {
    if (!(node instanceof HTMLElement)) {
      continue;
    }
    if (node.getAttribute("data-reader-block-id") !== anchor.blockId) {
      continue;
    }
    const rect = node.getBoundingClientRect();
    if (anchor.visibleFraction > 0) {
      const anchoredY = rect.top + anchor.visibleFraction * rect.height;
      return Math.round(anchoredY - safeDockBottom);
    }
    return Math.round(rect.top - anchor.offsetFromViewportTop);
  }
  return null;
}
