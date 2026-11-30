import {
  buildHighlightAnchor,
  type HighlightAnchor,
  type ReaderBlock,
  type ReaderProjection,
  type ReaderTextMatch,
  type ResolvedHighlightAnchor,
  resolveHighlightAnchor,
  type Result,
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

  for (const highlight of highlights) {
    if (highlight.anchor === null) continue;
    const resolved = resolveHighlightAnchor(
      plainText,
      highlight.anchor,
      currentSnapshotId,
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

export function buildBlockSegments(
  block: ReaderBlock,
  highlights: readonly AnchoredHighlightSpan[],
  findMatches: readonly ReaderTextMatch[],
  activeMatchIndex: number,
): readonly ReaderBlockSegment[] {
  const points = new Set<number>([block.startOffset, block.endOffset]);

  for (const span of highlights) {
    const start = Math.max(block.startOffset, span.startOffset);
    const end = Math.min(block.endOffset, span.endOffset);
    if (start < end) {
      points.add(start);
      points.add(end);
    }
  }

  for (const match of findMatches) {
    const start = Math.max(block.startOffset, match.startOffset);
    const end = Math.min(block.endOffset, match.endOffset);
    if (start < end) {
      points.add(start);
      points.add(end);
    }
  }

  const sorted = Array.from(points).sort((a, b) => a - b);
  const segments: ReaderBlockSegment[] = [];

  for (let i = 0; i < sorted.length - 1; i += 1) {
    const segStart = sorted[i];
    const segEnd = sorted[i + 1];
    if (segStart === undefined || segEnd === undefined || segStart >= segEnd) {
      continue;
    }

    const coveringHighlights = highlights.filter(
      (span) => span.startOffset <= segStart && span.endOffset >= segEnd,
    );
    const coveringHighlight = coveringHighlights[0];
    const coveringMatch = findMatches.find(
      (match) => match.startOffset <= segStart && match.endOffset >= segEnd,
    );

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

function measureLocalOffsetInsideBlock(
  blockEl: HTMLElement,
  container: Node,
  offset: number,
): number | null {
  if (!blockEl.contains(container)) {
    return null;
  }

  const doc = blockEl.ownerDocument;
  const walker = doc.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT);

  if (container.nodeType === Node.TEXT_NODE) {
    let total = 0;
    let current = walker.nextNode();
    while (current !== null) {
      if (current === container) {
        const clamped = Math.max(
          0,
          Math.min(offset, current.textContent?.length ?? 0),
        );
        return total + clamped;
      }
      total += current.textContent?.length ?? 0;
      current = walker.nextNode();
    }
    return null;
  }

  if (container instanceof Element) {
    const childCount = container.childNodes.length;
    const clampedIndex = Math.max(0, Math.min(offset, childCount));
    const boundaryRange = doc.createRange();
    boundaryRange.selectNodeContents(blockEl);
    boundaryRange.setEnd(container, clampedIndex);

    let total = 0;
    let current = walker.nextNode();
    while (current !== null) {
      const nodeRange = doc.createRange();
      nodeRange.selectNodeContents(current);
      const cmp = boundaryRange.compareBoundaryPoints(
        Range.END_TO_END,
        nodeRange,
      );
      if (cmp >= 0) {
        total += current.textContent?.length ?? 0;
      } else {
        break;
      }
      current = walker.nextNode();
    }
    return total;
  }

  return null;
}

function resolveDomPointToProjectionOffset(
  proseRoot: HTMLElement,
  node: Node,
  offset: number,
  blocksById: ReadonlyMap<string, ReaderBlock>,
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
  const local = measureLocalOffsetInsideBlock(blockEl, node, offset);
  if (local === null) {
    return null;
  }
  return block.startOffset + Math.min(local, block.text.length);
}

/** Maps a DOM Range inside proseRoot (including across split <mark> nodes) to exact UTF-16 projection offsets. */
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
  );
  const end = resolveDomPointToProjectionOffset(
    proseRoot,
    range.endContainer,
    range.endOffset,
    blocksById,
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
