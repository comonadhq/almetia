"use client";

import {
  type HighlightAnchor,
  type ReaderBlock,
  type ReaderMediaSlot,
  type ReaderProjection,
  type ReaderTextMatch,
  segmentReaderBlock,
} from "@almetia/schemas";
import {
  Button,
  Card,
  CardContent,
  cn,
  Field,
  FieldLabel,
  Input,
  MathFormula,
  MermaidDiagram,
  Preferences,
  parseAlmetiaMarkdownUri,
  transformMarkdownUrl,
  usePreference,
} from "@almetia/ui";
import { Highlighter, X } from "lucide-react";
import { MemoriseDialog } from "@/components/review/memorise-dialog";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

import {
  type AnchoredHighlightSpan,
  buildBlockSegments,
  computeBlockAnchorScrollDelta,
  indexMatchesByBlock,
  mapSelectionToAnchor,
  type ReaderBlockSegment,
  resolveRangeOffsetsInProse,
  type VisibleBlockAnchor,
} from "./reader-anchors";
import {
  ReaderMediaFigure,
  type ResolvedReaderMediaItem,
} from "./reader-media-figure";
import {
  type ReaderPreferenceSet,
  readerFontClass,
  readerFontSizeClass,
  readerLineHeightClass,
  readerMeasureClass,
} from "./reader-preferences";
import type { ProgrammaticScrollOptions } from "./reader-progress";

function resolveReaderSegmentHref(rawHref: string | null): {
  readonly href: string;
  readonly external: boolean;
} | null {
  if (rawHref === null) {
    return null;
  }
  const almetiaLink = parseAlmetiaMarkdownUri(rawHref);
  if (almetiaLink !== null) {
    switch (almetiaLink.toType) {
      case "document":
        return { href: `/documents/${almetiaLink.toId}`, external: false };
      case "highlight":
        return {
          href: `/highlights/${almetiaLink.toId}`,
          external: false,
        };
      case "note":
        return { href: `/notes/${almetiaLink.toId}`, external: false };
      default: {
        const exhaustive: never = almetiaLink.toType;
        return exhaustive;
      }
    }
  }
  const safeUrl = transformMarkdownUrl(rawHref);
  if (safeUrl.length === 0) {
    return null;
  }
  let external = false;
  try {
    const parsed = new URL(safeUrl);
    external = parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    external = false;
  }
  return { href: safeUrl, external };
}

function renderStyledSegmentText(segment: ReaderBlockSegment): React.ReactNode {
  if (segment.math !== null) {
    const mathContent = (
      <span data-reader-atomic-length={segment.text.length}>
        <MathFormula latex={segment.math} />
      </span>
    );
    const resolvedMathHref = resolveReaderSegmentHref(segment.href);
    if (resolvedMathHref !== null) {
      return (
        <a
          href={resolvedMathHref.href}
          target={resolvedMathHref.external ? "_blank" : undefined}
          rel={resolvedMathHref.external ? "noopener noreferrer" : undefined}
          className="font-medium text-foreground underline decoration-border underline-offset-4 hover:decoration-foreground"
        >
          {mathContent}
        </a>
      );
    }
    return mathContent;
  }

  let content: React.ReactNode = segment.text;
  if (segment.code) {
    content = (
      <code className="rounded-xs bg-gray-alpha-100 px-1 py-0.5 font-mono text-[0.875em]">
        {content}
      </code>
    );
  }
  if (segment.sup) {
    content = <sup>{content}</sup>;
  }
  if (segment.sub) {
    content = <sub>{content}</sub>;
  }
  if (segment.strike) {
    content = <del className="line-through">{content}</del>;
  }
  if (segment.italic) {
    content = <em className="italic">{content}</em>;
  }
  if (segment.bold) {
    content = <strong className="font-semibold">{content}</strong>;
  }
  const resolvedHref = resolveReaderSegmentHref(segment.href);
  if (resolvedHref !== null) {
    return (
      <a
        href={resolvedHref.href}
        target={resolvedHref.external ? "_blank" : undefined}
        rel={resolvedHref.external ? "noopener noreferrer" : undefined}
        className="font-medium text-foreground underline decoration-border underline-offset-4 hover:decoration-foreground"
      >
        {content}
      </a>
    );
  }
  return content;
}

function ReaderBlockContent({
  block,
  segments,
  blockMedia,
  mediaById,
  mediaLoading,
  onRefreshMediaUrl,
  focusedHighlightId,
}: {
  readonly block: ReaderBlock;
  readonly segments: readonly ReaderBlockSegment[];
  readonly blockMedia: readonly ReaderMediaSlot[];
  readonly mediaById?: ReadonlyMap<string, ResolvedReaderMediaItem>;
  readonly mediaLoading: boolean;
  readonly onRefreshMediaUrl?: (mediaId: string) => Promise<string | null>;
  readonly focusedHighlightId: string | null;
}) {
  const inlineMedia = blockMedia.filter((slot) => slot.placement === "inline");

  const renderSegmentsSlice = (slice: readonly ReaderBlockSegment[]) =>
    slice.map((segment) => {
      const key = `${segment.startOffset}-${segment.endOffset}`;
      const highlightIdsAttr =
        segment.highlightIds.length > 0
          ? segment.highlightIds.join(" ")
          : undefined;
      const isFocusedHighlight =
        focusedHighlightId !== null &&
        segment.highlightIds.includes(focusedHighlightId);
      const styledContent = renderStyledSegmentText(segment);
      if (segment.findMatchIndex !== null) {
        return (
          <mark
            key={key}
            data-find-match-index={segment.findMatchIndex}
            data-highlight-id={segment.highlightId ?? undefined}
            data-highlight-ids={highlightIdsAttr}
            data-anchor-status={segment.highlightStatus ?? undefined}
            className={cn(
              "rounded-xs bg-amber-300/60 px-0.5 text-foreground dark:bg-amber-400/35",
              segment.isActiveMatch && "bg-amber-400 ring-1 ring-foreground",
            )}
          >
            {styledContent}
          </mark>
        );
      }
      if (segment.highlightId !== null) {
        return (
          <mark
            key={key}
            data-highlight-id={segment.highlightId}
            data-highlight-ids={highlightIdsAttr}
            data-anchor-status={segment.highlightStatus ?? undefined}
            className={cn(
              "rounded-xs bg-highlight px-0.5 text-highlight-foreground",
              isFocusedHighlight && "ring-1 ring-foreground",
            )}
          >
            {styledContent}
          </mark>
        );
      }
      return <span key={key}>{styledContent}</span>;
    });

  if (inlineMedia.length === 0) {
    return <>{renderSegmentsSlice(segments)}</>;
  }

  const parts = segmentReaderBlock(block, inlineMedia);
  return (
    <>
      {parts.map((part) => {
        if (part.kind === "media") {
          const mediaOverlaps = segments.filter(
            (seg) =>
              seg.startOffset < part.endOffset &&
              seg.endOffset > part.startOffset,
          );
          const activeMatchSeg = mediaOverlaps.find((seg) => seg.isActiveMatch);
          const matchSeg =
            activeMatchSeg ??
            mediaOverlaps.find((seg) => seg.findMatchIndex !== null);
          const mediaHlIds = new Set<string>();
          let mediaPrimaryHlId: string | undefined;
          let mediaPrimaryHlStatus: string | undefined;
          for (const seg of mediaOverlaps) {
            if (mediaPrimaryHlId === undefined && seg.highlightId !== null) {
              mediaPrimaryHlId = seg.highlightId;
              mediaPrimaryHlStatus = seg.highlightStatus ?? undefined;
            }
            for (const id of seg.highlightIds) {
              mediaHlIds.add(id);
            }
          }
          const mediaHlList = Array.from(mediaHlIds);
          const isFocusedMediaHl =
            focusedHighlightId !== null && mediaHlIds.has(focusedHighlightId);
          const mediaHref =
            mediaOverlaps.find((seg) => seg.href !== null)?.href ?? null;
          const resolvedMediaHref = resolveReaderSegmentHref(mediaHref);
          const inlineFigure = (
            <ReaderMediaFigure
              slot={part.slot}
              resolved={mediaById?.get(part.slot.mediaId)}
              loading={mediaLoading}
              onRequestRefreshUrl={onRefreshMediaUrl}
              inline
            />
          );
          return (
            <span
              key={part.slot.id}
              data-reader-atomic-length={part.endOffset - part.startOffset}
              data-find-match-index={matchSeg?.findMatchIndex ?? undefined}
              data-highlight-id={mediaPrimaryHlId}
              data-highlight-ids={
                mediaHlList.length > 0 ? mediaHlList.join(" ") : undefined
              }
              data-anchor-status={mediaPrimaryHlStatus}
              className={cn(
                matchSeg !== undefined &&
                  "inline-block rounded-material-small ring-2 ring-amber-400/80",
                activeMatchSeg !== undefined && "ring-foreground",
                matchSeg === undefined &&
                  mediaHlList.length > 0 &&
                  "inline-block rounded-material-small bg-highlight/25 ring-1 ring-highlight",
                isFocusedMediaHl && "ring-2 ring-foreground",
              )}
            >
              {resolvedMediaHref !== null ? (
                <a
                  href={resolvedMediaHref.href}
                  target={resolvedMediaHref.external ? "_blank" : undefined}
                  rel={
                    resolvedMediaHref.external
                      ? "noopener noreferrer"
                      : undefined
                  }
                  className="inline-flex align-middle"
                >
                  {inlineFigure}
                </a>
              ) : (
                inlineFigure
              )}
            </span>
          );
        }
        const overlapping: ReaderBlockSegment[] = [];
        for (const seg of segments) {
          const s = Math.max(seg.startOffset, part.startOffset);
          const e = Math.min(seg.endOffset, part.endOffset);
          if (s < e) {
            overlapping.push({
              ...seg,
              startOffset: s,
              endOffset: e,
              text: block.text.slice(
                s - block.startOffset,
                e - block.startOffset,
              ),
            });
          }
        }
        return (
          <Fragment key={`text-${part.startOffset}-${part.endOffset}`}>
            {renderSegmentsSlice(overlapping)}
          </Fragment>
        );
      })}
    </>
  );
}

export const READER_TITLE_CLASS =
  "font-serif text-3xl leading-tight font-normal tracking-tight text-balance text-foreground sm:text-4xl";

type ReaderHeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

function toReaderHeadingLevel(value: number): ReaderHeadingLevel {
  if (value <= 2) return 2;
  if (value === 3) return 3;
  if (value === 4) return 4;
  if (value === 5) return 5;
  return 6;
}

function computeReaderHeadingLevels(
  blocks: readonly ReaderBlock[],
): ReadonlyMap<string, ReaderHeadingLevel> {
  let minSourceLevel = Number.POSITIVE_INFINITY;
  for (const block of blocks) {
    if (block.kind === "heading" && block.level !== undefined) {
      minSourceLevel = Math.min(minSourceLevel, block.level);
    }
  }
  const shift = Number.isFinite(minSourceLevel) ? 2 - minSourceLevel : 1;
  const result = new Map<string, ReaderHeadingLevel>();
  let previousRendered = 1;
  for (const block of blocks) {
    if (block.kind !== "heading") continue;
    const rawLevel = block.level ?? 1;
    const desired = Math.max(2, rawLevel + shift);
    const clamped = toReaderHeadingLevel(
      Math.min(desired, previousRendered + 1),
    );
    result.set(block.id, clamped);
    previousRendered = clamped;
  }
  return result;
}

function renderAtomicRenderedBlock({
  commonProps,
  block,
  segments,
  focusedHighlightId,
  children,
}: {
  readonly commonProps: {
    readonly "data-reader-block-id": string;
    readonly "data-block-start": number;
    readonly "data-block-end": number;
  };
  readonly block: ReaderBlock;
  readonly segments: readonly ReaderBlockSegment[];
  readonly focusedHighlightId: string | null;
  readonly children: React.ReactNode;
}) {
  const activeMatchSegment = segments.find((segment) => segment.isActiveMatch);
  const matchSegment =
    activeMatchSegment ??
    segments.find((segment) => segment.findMatchIndex !== null);
  const highlightIdSet = new Set<string>();
  let primaryHighlightId: string | undefined;
  let primaryHighlightStatus: string | undefined;
  for (const segment of segments) {
    if (primaryHighlightId === undefined && segment.highlightId !== null) {
      primaryHighlightId = segment.highlightId;
      primaryHighlightStatus = segment.highlightStatus ?? undefined;
    }
    for (const id of segment.highlightIds) {
      highlightIdSet.add(id);
    }
  }
  const highlightIds = Array.from(highlightIdSet);
  const isFocusedHighlight =
    focusedHighlightId !== null && highlightIdSet.has(focusedHighlightId);

  return (
    <div
      {...commonProps}
      data-reader-atomic-length={block.text.length}
      data-find-match-index={matchSegment?.findMatchIndex ?? undefined}
      data-highlight-id={primaryHighlightId}
      data-highlight-ids={
        highlightIds.length > 0 ? highlightIds.join(" ") : undefined
      }
      data-anchor-status={primaryHighlightStatus}
      className={cn(
        matchSegment !== undefined &&
          "rounded-material-base ring-2 ring-amber-400/80 ring-offset-2 ring-offset-background",
        activeMatchSegment !== undefined && "ring-foreground",
        matchSegment === undefined &&
          highlightIds.length > 0 &&
          "rounded-material-base bg-highlight/20 ring-1 ring-highlight",
        isFocusedHighlight && "ring-2 ring-foreground",
      )}
    >
      {children}
    </div>
  );
}

function ReaderBlockElement({
  block,
  segments,
  blockMedia,
  mediaById,
  mediaLoading,
  onRefreshMediaUrl,
  focusedHighlightId,
  headingLevel,
}: {
  readonly block: ReaderBlock;
  readonly segments: readonly ReaderBlockSegment[];
  readonly blockMedia: readonly ReaderMediaSlot[];
  readonly mediaById?: ReadonlyMap<string, ResolvedReaderMediaItem>;
  readonly mediaLoading: boolean;
  readonly onRefreshMediaUrl?: (mediaId: string) => Promise<string | null>;
  readonly focusedHighlightId: string | null;
  readonly headingLevel: ReaderHeadingLevel;
}) {
  const commonProps = {
    tabIndex: -1,
    "data-reader-block-id": block.id,
    "data-block-start": block.startOffset,
    "data-block-end": block.endOffset,
  };
  const content = (
    <ReaderBlockContent
      block={block}
      segments={segments}
      blockMedia={blockMedia}
      mediaById={mediaById}
      mediaLoading={mediaLoading}
      onRefreshMediaUrl={onRefreshMediaUrl}
      focusedHighlightId={focusedHighlightId}
    />
  );

  const standaloneSlots = blockMedia.filter(
    (slot) => slot.placement === "block",
  );
  if (block.kind === "paragraph" && standaloneSlots.length > 0) {
    if (standaloneSlots.length === 1 && standaloneSlots[0] !== undefined) {
      return (
        <ReaderMediaFigure
          slot={standaloneSlots[0]}
          resolved={mediaById?.get(standaloneSlots[0].mediaId)}
          loading={mediaLoading}
          onRequestRefreshUrl={onRefreshMediaUrl}
          caption={<figcaption {...commonProps}>{content}</figcaption>}
        />
      );
    }
    return (
      <div className="space-y-4">
        {standaloneSlots.map((slot) => (
          <ReaderMediaFigure
            key={slot.id}
            slot={slot}
            resolved={mediaById?.get(slot.mediaId)}
            loading={mediaLoading}
            onRequestRefreshUrl={onRefreshMediaUrl}
          />
        ))}
        <p
          {...commonProps}
          className="text-center text-xs text-muted-foreground"
        >
          {content}
        </p>
      </div>
    );
  }

  switch (block.kind) {
    case "heading":
      switch (headingLevel) {
        case 1:
          return (
            <h1 {...commonProps} className={READER_TITLE_CLASS}>
              {content}
            </h1>
          );
        case 2:
          return (
            <h2
              {...commonProps}
              className="pt-2 text-2xl font-semibold tracking-tight text-foreground"
            >
              {content}
            </h2>
          );
        case 3:
          return (
            <h3
              {...commonProps}
              className="pt-2 text-xl font-semibold tracking-tight text-foreground"
            >
              {content}
            </h3>
          );
        case 4:
          return (
            <h4
              {...commonProps}
              className="pt-1 text-lg font-semibold text-foreground"
            >
              {content}
            </h4>
          );
        case 5:
          return (
            <h5
              {...commonProps}
              className="pt-1 text-base font-semibold text-foreground"
            >
              {content}
            </h5>
          );
        case 6:
          return (
            <h6
              {...commonProps}
              className="pt-1 text-sm font-semibold text-foreground"
            >
              {content}
            </h6>
          );
        default: {
          const exhaustive: never = headingLevel;
          return exhaustive;
        }
      }
    case "blockquote":
      return (
        <blockquote
          {...commonProps}
          className="rounded-material-base bg-gray-alpha-100 px-4 py-3 text-foreground"
        >
          {content}
        </blockquote>
      );
    case "math":
      return renderAtomicRenderedBlock({
        commonProps,
        block,
        segments,
        focusedHighlightId,
        children: <MathFormula latex={block.text} displayMode />,
      });
    case "code":
      if (block.language === "mermaid") {
        return renderAtomicRenderedBlock({
          commonProps,
          block,
          segments,
          focusedHighlightId,
          children: <MermaidDiagram code={block.text} />,
        });
      }
      if (block.language === "math" || block.language === "latex") {
        return renderAtomicRenderedBlock({
          commonProps,
          block,
          segments,
          focusedHighlightId,
          children: <MathFormula latex={block.text} displayMode />,
        });
      }
      return (
        <pre className="overflow-x-auto rounded-material-base bg-gray-alpha-100 p-4 font-mono text-sm leading-relaxed text-foreground">
          <code {...commonProps}>{content}</code>
        </pre>
      );
    case "list_item":
      return (
        <div className="flex items-baseline gap-2.5 pl-2">
          <span
            aria-hidden="true"
            className="shrink-0 text-sm text-muted-foreground select-none"
          >
            {block.ordered ? `${block.orderIndex ?? 1}.` : "•"}
          </span>
          <p {...commonProps} className="min-w-0 flex-1">
            {content}
          </p>
        </div>
      );
    case "paragraph":
      return (
        <p {...commonProps} className="whitespace-pre-wrap">
          {content}
        </p>
      );
    default: {
      const exhaustive: never = block.kind;
      return exhaustive;
    }
  }
}

export function ReaderSurface({
  sourceTitle,
  snapshotId,
  projection,
  preferences,
  highlightSpans,
  findMatches,
  activeMatchIndex,
  focusedHighlightId,
  locateRequestSeq = 0,
  focusLocatedBlock = false,
  proseContainerRef,
  dockHeightRef,
  pendingTypographyAnchorRef,
  onProgrammaticScroll,
  onTypographyReflow,
  mediaById,
  mediaLoading = false,
  onRefreshMediaUrl,
  savingSelection,
  memoriseSelection,
  newerCopy = false,
  onDraftChange,
  onSaveSelectionHighlight,
}: {
  readonly sourceTitle?: { readonly byline: React.ReactNode } | null;
  readonly snapshotId: string;
  readonly projection: ReaderProjection;
  readonly preferences: ReaderPreferenceSet;
  readonly highlightSpans: readonly AnchoredHighlightSpan[];
  readonly findMatches: readonly ReaderTextMatch[];
  readonly activeMatchIndex: number;
  readonly focusedHighlightId: string | null;
  readonly locateRequestSeq?: number;
  readonly focusLocatedBlock?: boolean;
  readonly proseContainerRef?: React.RefObject<HTMLDivElement | null>;
  readonly dockHeightRef?: React.RefObject<number>;
  readonly pendingTypographyAnchorRef?: React.RefObject<VisibleBlockAnchor | null>;
  readonly onProgrammaticScroll?: (
    scrollAction: () => void,
    options?: ProgrammaticScrollOptions,
  ) => void;
  readonly onTypographyReflow?: () => void;
  readonly mediaById?: ReadonlyMap<string, ResolvedReaderMediaItem>;
  readonly mediaLoading?: boolean;
  readonly onRefreshMediaUrl?: (mediaId: string) => Promise<string | null>;
  readonly newerCopy?: boolean;
  readonly onDraftChange?: (active: boolean) => void;
  readonly savingSelection: boolean;
  readonly memoriseSelection?: {
    readonly documentId: string;
    readonly onAdded: () => void;
  };
  readonly onSaveSelectionHighlight: (input: {
    readonly anchor: HighlightAnchor;
    readonly note?: string;
  }) => Promise<boolean>;
}) {
  const proseRef = useRef<HTMLDivElement | null>(null);
  const setProseNode = useCallback(
    (node: HTMLDivElement | null) => {
      proseRef.current = node;
      if (proseContainerRef !== undefined) {
        proseContainerRef.current = node;
      }
    },
    [proseContainerRef],
  );
  const pendingAnchorRef = useRef<HighlightAnchor | null>(null);
  const selectionBlock = useRef<HTMLElement | null>(null);
  const [editorAbove, setEditorAbove] = useState(false);
  const selectionDraftVersionRef = useRef(0);
  const isPointerDraggingRef = useRef(false);
  const [pendingAnchor, setPendingAnchor] = useState<HighlightAnchor | null>(
    null,
  );
  const [saveFailed, setSaveFailed] = useState(false);
  const [selectionNote, setSelectionNote] = useState("");

  const { value: fontFamily } = usePreference(preferences.fontFamily);
  const { value: fontSize } = usePreference(preferences.fontSize);
  const { value: lineHeight } = usePreference(preferences.lineHeight);
  const { value: measure } = usePreference(preferences.measure);
  const typographyMountedRef = useRef(false);

  useIsomorphicLayoutEffect(() => {
    if (!typographyMountedRef.current) {
      typographyMountedRef.current = true;
      return;
    }
    const anchor = pendingTypographyAnchorRef?.current ?? null;
    let handledAnchor = false;
    if (anchor !== null && pendingTypographyAnchorRef !== undefined) {
      pendingTypographyAnchorRef.current = null;
      const dockBottomY = dockHeightRef?.current ?? 0;
      const delta = computeBlockAnchorScrollDelta(
        proseRef.current,
        anchor,
        dockBottomY,
      );
      if (delta === 0) {
        onProgrammaticScroll?.(() => {}, {
          preserveGeometryAnchor: true,
          skipNextRemeasureScroll: true,
        });
        handledAnchor = true;
      } else if (delta !== null && typeof window.scrollTo === "function") {
        const nextTop = Math.max(0, Math.round(window.scrollY + delta));
        const performScroll = () => {
          window.scrollTo({ top: nextTop, behavior: "auto" });
        };
        if (onProgrammaticScroll !== undefined) {
          onProgrammaticScroll(performScroll, {
            expectedScrollY: nextTop,
            preserveGeometryAnchor: true,
            skipNextRemeasureScroll: true,
          });
        } else {
          performScroll();
        }
        handledAnchor = true;
      }
    }
    if (!handledAnchor) {
      onProgrammaticScroll?.(() => {}, { preserveGeometryAnchor: true });
    }
    onTypographyReflow?.();
  }, [
    dockHeightRef,
    fontFamily,
    fontSize,
    lineHeight,
    measure,
    onProgrammaticScroll,
    onTypographyReflow,
    pendingTypographyAnchorRef,
  ]);

  const matchesByBlock = useMemo(
    () => indexMatchesByBlock(projection.blocks, findMatches),
    [projection.blocks, findMatches],
  );

  const headingLevelByBlockId = useMemo(
    () =>
      computeReaderHeadingLevels(
        sourceTitle ? projection.blocks.slice(1) : projection.blocks,
      ),
    [projection.blocks, sourceTitle],
  );

  const { standaloneMediaByAfterBlock, blockMediaByBlockId } = useMemo(() => {
    const standalone = new Map<number, ReaderMediaSlot[]>();
    const byBlock = new Map<string, ReaderMediaSlot[]>();
    for (const slot of projection.media) {
      if (slot.blockId === null) {
        const list = standalone.get(slot.afterBlockIndex) ?? [];
        list.push(slot);
        standalone.set(slot.afterBlockIndex, list);
      } else {
        const list = byBlock.get(slot.blockId) ?? [];
        list.push(slot);
        byBlock.set(slot.blockId, list);
      }
    }
    return {
      standaloneMediaByAfterBlock: standalone,
      blockMediaByBlockId: byBlock,
    };
  }, [projection.media]);

  const segmentsByBlockId = useMemo(() => {
    const map = new Map<string, readonly ReaderBlockSegment[]>();
    for (const block of projection.blocks) {
      map.set(
        block.id,
        buildBlockSegments(
          block,
          highlightSpans,
          matchesByBlock.get(block.id) ?? [],
          activeMatchIndex,
        ),
      );
    }
    return map;
  }, [projection.blocks, highlightSpans, matchesByBlock, activeMatchIndex]);

  const captureCurrentSelection = useCallback(() => {
    const proseEl = proseRef.current;
    if (proseEl === null) return;
    const selection = window.getSelection();
    if (
      selection === null ||
      selection.rangeCount === 0 ||
      selection.isCollapsed
    ) {
      return;
    }
    const range = selection.getRangeAt(0);
    const offsets = resolveRangeOffsetsInProse(
      proseEl,
      range,
      projection.blocks,
    );
    if (offsets === null) {
      return;
    }
    const built = mapSelectionToAnchor({
      snapshotId,
      projection,
      startOffset: offsets.startOffset,
      endOffset: offsets.endOffset,
    });
    if (!built.ok) {
      return;
    }
    const prev = pendingAnchorRef.current;
    if (
      prev !== null &&
      prev.snapshotId === built.value.snapshotId &&
      prev.startOffset === built.value.startOffset &&
      prev.endOffset === built.value.endOffset &&
      prev.exact === built.value.exact
    ) {
      return;
    }
    const start = range.startContainer;
    const element = start instanceof Element ? start : start.parentElement;
    selectionBlock.current =
      element?.closest<HTMLElement>("[data-reader-block-id]") ?? null;
    const bounds = range.getBoundingClientRect?.();
    setEditorAbove(
      bounds !== undefined &&
        bounds.top - (dockHeightRef?.current ?? 0) >
          window.innerHeight - bounds.bottom,
    );
    pendingAnchorRef.current = built.value;
    selectionDraftVersionRef.current += 1;
    setPendingAnchor(built.value);
    setSaveFailed(false);
    onDraftChange?.(true);
  }, [dockHeightRef, projection, snapshotId, onDraftChange]);

  useIsomorphicLayoutEffect(() => {
    const isInsideSelectionPopover = (target: EventTarget | null): boolean => {
      const element =
        target instanceof Element
          ? target
          : target instanceof Node
            ? target.parentElement
            : null;
      return (
        element !== null &&
        element.closest('[data-slot="selection-highlight-popover"]') !== null
      );
    };

    const handlePointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || event.pointerType === "touch") {
        return;
      }
      if (isInsideSelectionPopover(event.target)) {
        return;
      }
      isPointerDraggingRef.current = true;
    };

    const handleMouseDown = (event: MouseEvent) => {
      if (event.button !== 0 || isInsideSelectionPopover(event.target)) {
        return;
      }
      isPointerDraggingRef.current = true;
    };

    const handlePointerRelease = (event: PointerEvent | MouseEvent) => {
      if (event.button !== 0 || (event.buttons & 1) !== 0) {
        return;
      }
      const wasDragging = isPointerDraggingRef.current;
      isPointerDraggingRef.current = false;
      if (!wasDragging && isInsideSelectionPopover(event.target)) {
        return;
      }
      captureCurrentSelection();
    };

    const handleDragReset = () => {
      isPointerDraggingRef.current = false;
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (
        isPointerDraggingRef.current ||
        isInsideSelectionPopover(event.target)
      ) {
        return;
      }
      captureCurrentSelection();
    };

    const handleSelectionChange = () => {
      if (isPointerDraggingRef.current) {
        return;
      }
      captureCurrentSelection();
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("pointerup", handlePointerRelease);
    window.addEventListener("mouseup", handlePointerRelease);
    window.addEventListener("pointercancel", handleDragReset);
    window.addEventListener("dragend", handleDragReset);
    window.addEventListener("blur", handleDragReset);
    document.addEventListener("keyup", handleKeyUp);
    document.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      isPointerDraggingRef.current = false;
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("pointerup", handlePointerRelease);
      window.removeEventListener("mouseup", handlePointerRelease);
      window.removeEventListener("pointercancel", handleDragReset);
      window.removeEventListener("dragend", handleDragReset);
      window.removeEventListener("blur", handleDragReset);
      document.removeEventListener("keyup", handleKeyUp);
      document.removeEventListener("selectionchange", handleSelectionChange);
    };
  }, [captureCurrentSelection]);

  const activeMatch =
    activeMatchIndex >= 0 ? findMatches[activeMatchIndex] : undefined;
  const activeMatchStart = activeMatch?.startOffset ?? null;
  const activeMatchEnd = activeMatch?.endOffset ?? null;
  const activeFindTargetRef = useRef<{
    readonly index: number;
    readonly start: number;
    readonly end: number;
  } | null>(null);
  const focusedHighlightIdRef = useRef<string | null>(null);

  useEffect(() => {
    activeFindTargetRef.current =
      activeMatchIndex >= 0 &&
      activeMatchStart !== null &&
      activeMatchEnd !== null
        ? {
            index: activeMatchIndex,
            start: activeMatchStart,
            end: activeMatchEnd,
          }
        : null;
  }, [activeMatchEnd, activeMatchIndex, activeMatchStart]);

  useEffect(() => {
    focusedHighlightIdRef.current = focusedHighlightId;
  }, [focusedHighlightId]);

  useEffect(() => {
    const proseEl = proseRef.current;
    if (
      proseEl === null ||
      activeMatchIndex < 0 ||
      activeMatchStart === null ||
      activeMatchEnd === null
    ) {
      return;
    }
    const matchSelector = `[data-find-match-index="${activeMatchIndex}"]`;
    const matchNode = proseEl.querySelector(matchSelector);
    if (
      matchNode instanceof HTMLElement &&
      typeof matchNode.scrollIntoView === "function"
    ) {
      const scrollToMatch = (): boolean => {
        const currentTarget = activeFindTargetRef.current;
        if (
          currentTarget === null ||
          currentTarget.index !== activeMatchIndex ||
          currentTarget.start !== activeMatchStart ||
          currentTarget.end !== activeMatchEnd
        ) {
          return false;
        }
        const liveNode = proseRef.current?.querySelector(matchSelector);
        if (
          liveNode instanceof HTMLElement &&
          typeof liveNode.scrollIntoView === "function"
        ) {
          liveNode.scrollIntoView({ block: "center" });
          return true;
        }
        return false;
      };
      if (onProgrammaticScroll !== undefined) {
        onProgrammaticScroll(
          () => {
            matchNode.scrollIntoView({ block: "center" });
          },
          {
            preserveGeometryAnchor: false,
            geometryReanchor: scrollToMatch,
          },
        );
      } else {
        matchNode.scrollIntoView({ block: "center" });
      }
    }
  }, [
    activeMatchEnd,
    activeMatchIndex,
    activeMatchStart,
    onProgrammaticScroll,
  ]);

  useEffect(() => {
    const proseEl = proseRef.current;
    if (
      proseEl === null ||
      focusedHighlightId === null ||
      locateRequestSeq <= 0
    ) {
      return;
    }
    const hlSelector = `[data-highlight-ids~="${focusedHighlightId}"]`;
    const hlNode = proseEl.querySelector(hlSelector);
    if (
      hlNode instanceof HTMLElement &&
      typeof hlNode.scrollIntoView === "function"
    ) {
      const scrollToHighlight = (): boolean => {
        if (focusedHighlightIdRef.current !== focusedHighlightId) {
          return false;
        }
        const liveNode = proseRef.current?.querySelector(hlSelector);
        if (
          liveNode instanceof HTMLElement &&
          typeof liveNode.scrollIntoView === "function"
        ) {
          liveNode.scrollIntoView({ block: "center", behavior: "instant" });
          return true;
        }
        return false;
      };
      const locate = () => {
        if (focusLocatedBlock) {
          hlNode
            .closest<HTMLElement>("[data-reader-block-id]")
            ?.focus({ preventScroll: true });
        }
        hlNode.scrollIntoView({ block: "center", behavior: "instant" });
      };
      if (onProgrammaticScroll !== undefined) {
        onProgrammaticScroll(locate, {
          preserveGeometryAnchor: false,
          geometryReanchor: scrollToHighlight,
        });
      } else {
        locate();
      }
    }
  }, [
    focusLocatedBlock,
    focusedHighlightId,
    locateRequestSeq,
    onProgrammaticScroll,
  ]);

  const clearSelection = useCallback(() => {
    pendingAnchorRef.current = null;
    selectionDraftVersionRef.current += 1;
    setPendingAnchor(null);
    setSelectionNote("");
    window.getSelection()?.removeAllRanges();
    selectionBlock.current?.focus({ preventScroll: true });
    onDraftChange?.(false);
  }, [onDraftChange]);

  useEffect(() => {
    if (!pendingAnchor || savingSelection) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing)
        return;
      const target = event.target;
      if (
        target !== document.body &&
        !(target instanceof Node && proseRef.current?.contains(target))
      )
        return;
      event.preventDefault();
      clearSelection();
    };
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, [pendingAnchor, savingSelection, clearSelection]);

  const trimmedNote = selectionNote.trim();
  const selectionDraft = pendingAnchor && {
    anchor: pendingAnchor,
    ...(trimmedNote ? { note: trimmedNote } : {}),
  };

  async function handleConfirmSelection() {
    if (selectionDraft === null || savingSelection) return;
    const submittedVersion = selectionDraftVersionRef.current;
    const saved = await onSaveSelectionHighlight(selectionDraft);
    if (
      !proseRef.current ||
      selectionDraftVersionRef.current !== submittedVersion
    )
      return;
    if (saved) clearSelection();
    else setSaveFailed(true);
  }

  function handleSelectionNoteChange(nextNote: string) {
    selectionDraftVersionRef.current += 1;
    setSelectionNote(nextNote);
  }

  return (
    <Preferences preferences={preferences.all}>
      <div className="flex flex-col gap-4">
        <div
          ref={setProseNode}
          data-slot="reader-prose"
          className={cn(
            "space-y-4 text-foreground [&_:is([data-reader-block-id],mark,a,pre)]:scroll-mt-[var(--reader-dock-clearance,11rem)]",
            readerFontClass(fontFamily),
            readerFontSizeClass(fontSize),
            readerLineHeightClass(lineHeight),
            readerMeasureClass(measure),
          )}
        >
          {(standaloneMediaByAfterBlock.get(-1) ?? []).map((slot) => (
            <ReaderMediaFigure
              key={slot.id}
              slot={slot}
              resolved={mediaById?.get(slot.mediaId)}
              loading={mediaLoading}
              onRequestRefreshUrl={onRefreshMediaUrl}
            />
          ))}
          {projection.blocks.map((block, blockIdx) => (
            <Fragment key={block.id}>
              <ReaderBlockElement
                block={block}
                segments={segmentsByBlockId.get(block.id) ?? []}
                blockMedia={blockMediaByBlockId.get(block.id) ?? []}
                mediaById={mediaById}
                mediaLoading={mediaLoading}
                onRefreshMediaUrl={onRefreshMediaUrl}
                focusedHighlightId={focusedHighlightId}
                headingLevel={
                  sourceTitle && blockIdx === 0
                    ? 1
                    : (headingLevelByBlockId.get(block.id) ?? 2)
                }
              />
              {blockIdx === 0 ? sourceTitle?.byline : null}
              {(standaloneMediaByAfterBlock.get(blockIdx) ?? []).map((slot) => (
                <ReaderMediaFigure
                  key={slot.id}
                  slot={slot}
                  resolved={mediaById?.get(slot.mediaId)}
                  loading={mediaLoading}
                  onRequestRefreshUrl={onRefreshMediaUrl}
                />
              ))}
            </Fragment>
          ))}
        </div>

        {selectionDraft !== null ? (
          <Card
            data-slot="selection-highlight-popover"
            data-selection-edge={editorAbove ? "top" : "bottom"}
            className={cn(
              "fixed inset-x-4 z-40 mx-auto max-h-[calc(100dvh-6rem)] max-w-xl overflow-y-auto border border-border bg-background text-foreground shadow-menu",
              editorAbove
                ? "top-[var(--reader-dock-clearance,4.5rem)]"
                : "bottom-4",
            )}
            onKeyDown={(event) => {
              if (
                event.key !== "Escape" ||
                savingSelection ||
                event.defaultPrevented ||
                (event.target instanceof Element &&
                  event.target.closest('[role="dialog"]'))
              )
                return;
              event.preventDefault();
              event.stopPropagation();
              clearSelection();
            }}
          >
            <CardContent className="flex flex-col gap-3 pt-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium text-muted-foreground">
                    Selected passage
                  </p>
                  {newerCopy && (
                    <p role="status" className="text-sm">
                      A newer copy is ready. Save or dismiss this selection to
                      open it.
                    </p>
                  )}
                  <blockquote className="mt-1 max-h-28 overflow-y-auto rounded-material-small bg-highlight px-3 py-2 text-sm break-words text-highlight-foreground">
                    {selectionDraft.anchor.exact}
                  </blockquote>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label="Dismiss selection"
                  className="size-11"
                  disabled={savingSelection}
                  onClick={clearSelection}
                >
                  <X className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Field className="w-full sm:min-w-36 sm:flex-1">
                  <FieldLabel className="sr-only">Selection note</FieldLabel>
                  <Input
                    aria-label="Selection note"
                    value={selectionNote}
                    onValueChange={handleSelectionNoteChange}
                    placeholder="Optional reflection note..."
                  />
                </Field>
                <Button
                  type="button"
                  size="sm"
                  className="min-h-11"
                  disabled={savingSelection}
                  onClick={() => void handleConfirmSelection()}
                >
                  <Highlighter className="size-3.5" aria-hidden="true" />
                  <span>
                    {savingSelection
                      ? "Saving..."
                      : saveFailed
                        ? "Retry highlight"
                        : "Highlight selection"}
                  </span>
                </Button>
                {memoriseSelection && (
                  <MemoriseDialog
                    key={`${selectionDraft.anchor.startOffset}:${selectionDraft.anchor.endOffset}`}
                    source={{
                      kind: "selection",
                      documentId: memoriseSelection.documentId,
                      color: "amber",
                      ...selectionDraft,
                    }}
                    disabled={savingSelection}
                    onAdded={() => {
                      clearSelection();
                      memoriseSelection.onAdded();
                    }}
                  />
                )}
              </div>
            </CardContent>
          </Card>
        ) : null}
      </div>
    </Preferences>
  );
}
