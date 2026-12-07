"use client";

import type {
  HighlightAnchor,
  ReaderBlock,
  ReaderProjection,
  ReaderTextMatch,
} from "@almetia/schemas";
import {
  Button,
  Card,
  CardContent,
  cn,
  Field,
  FieldLabel,
  Input,
  Preferences,
  parseAlmetiaMarkdownUri,
  transformMarkdownUrl,
  usePreference,
} from "@almetia/ui";
import { Highlighter, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type AnchoredHighlightSpan,
  buildBlockSegments,
  indexMatchesByBlock,
  mapSelectionToAnchor,
  type ReaderBlockSegment,
  resolveRangeOffsetsInProse,
} from "./reader-anchors";
import {
  type ReaderPreferenceSet,
  readerFontClass,
  readerFontSizeClass,
  readerLineHeightClass,
  readerMeasureClass,
} from "./reader-preferences";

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
          href: `/highlights?edit=${encodeURIComponent(almetiaLink.toId)}`,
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
  let content: React.ReactNode = segment.text;
  if (segment.code) {
    content = (
      <code className="rounded-xs bg-gray-alpha-100 px-1 py-0.5 font-mono text-[0.875em]">
        {content}
      </code>
    );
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
  segments,
  focusedHighlightId,
}: {
  readonly segments: readonly ReaderBlockSegment[];
  readonly focusedHighlightId: string | null;
}) {
  return (
    <>
      {segments.map((segment) => {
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
      })}
    </>
  );
}

type ReaderHeadingLevel = 2 | 3 | 4 | 5 | 6;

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

function ReaderBlockElement({
  block,
  segments,
  focusedHighlightId,
  headingLevel,
}: {
  readonly block: ReaderBlock;
  readonly segments: readonly ReaderBlockSegment[];
  readonly focusedHighlightId: string | null;
  readonly headingLevel: ReaderHeadingLevel;
}) {
  const commonProps = {
    "data-reader-block-id": block.id,
    "data-block-start": block.startOffset,
    "data-block-end": block.endOffset,
  };
  const content = (
    <ReaderBlockContent
      segments={segments}
      focusedHighlightId={focusedHighlightId}
    />
  );

  switch (block.kind) {
    case "heading":
      switch (headingLevel) {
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
    case "code":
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
  snapshotId,
  projection,
  preferences,
  highlightSpans,
  findMatches,
  activeMatchIndex,
  focusedHighlightId,
  locateRequestSeq = 0,
  proseContainerRef,
  savingSelection,
  onSaveSelectionHighlight,
}: {
  readonly snapshotId: string;
  readonly projection: ReaderProjection;
  readonly preferences: ReaderPreferenceSet;
  readonly highlightSpans: readonly AnchoredHighlightSpan[];
  readonly findMatches: readonly ReaderTextMatch[];
  readonly activeMatchIndex: number;
  readonly focusedHighlightId: string | null;
  readonly locateRequestSeq?: number;
  readonly proseContainerRef?: React.RefObject<HTMLDivElement | null>;
  readonly savingSelection: boolean;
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
  const selectionDraftVersionRef = useRef(0);
  const [pendingAnchor, setPendingAnchor] = useState<HighlightAnchor | null>(
    null,
  );
  const [selectionNote, setSelectionNote] = useState("");

  const { value: fontFamily } = usePreference(preferences.fontFamily);
  const { value: fontSize } = usePreference(preferences.fontSize);
  const { value: lineHeight } = usePreference(preferences.lineHeight);
  const { value: measure } = usePreference(preferences.measure);

  const matchesByBlock = useMemo(
    () => indexMatchesByBlock(projection.blocks, findMatches),
    [projection.blocks, findMatches],
  );

  const headingLevelByBlockId = useMemo(
    () => computeReaderHeadingLevels(projection.blocks),
    [projection.blocks],
  );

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
    pendingAnchorRef.current = built.value;
    selectionDraftVersionRef.current += 1;
    setPendingAnchor(built.value);
  }, [projection, snapshotId]);

  useEffect(() => {
    const handleSelectionEvent = () => {
      captureCurrentSelection();
    };
    document.addEventListener("mouseup", handleSelectionEvent);
    document.addEventListener("keyup", handleSelectionEvent);
    document.addEventListener("selectionchange", handleSelectionEvent);
    return () => {
      document.removeEventListener("mouseup", handleSelectionEvent);
      document.removeEventListener("keyup", handleSelectionEvent);
      document.removeEventListener("selectionchange", handleSelectionEvent);
    };
  }, [captureCurrentSelection]);

  const activeMatch =
    activeMatchIndex >= 0 ? findMatches[activeMatchIndex] : undefined;
  const activeMatchStart = activeMatch?.startOffset ?? null;
  const activeMatchEnd = activeMatch?.endOffset ?? null;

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
    const matchNode = proseEl.querySelector(
      `[data-find-match-index="${activeMatchIndex}"]`,
    );
    if (
      matchNode instanceof HTMLElement &&
      typeof matchNode.scrollIntoView === "function"
    ) {
      matchNode.scrollIntoView({ block: "center" });
    }
  }, [activeMatchEnd, activeMatchIndex, activeMatchStart]);

  useEffect(() => {
    const proseEl = proseRef.current;
    if (
      proseEl === null ||
      focusedHighlightId === null ||
      locateRequestSeq <= 0
    ) {
      return;
    }
    const hlNode = proseEl.querySelector(
      `[data-highlight-ids~="${focusedHighlightId}"]`,
    );
    if (
      hlNode instanceof HTMLElement &&
      typeof hlNode.scrollIntoView === "function"
    ) {
      hlNode.scrollIntoView({ block: "center" });
    }
  }, [focusedHighlightId, locateRequestSeq]);

  async function handleConfirmSelection() {
    if (pendingAnchor === null || savingSelection) return;
    const submittedVersion = selectionDraftVersionRef.current;
    const trimmedNote = selectionNote.trim();
    const saved = await onSaveSelectionHighlight({
      anchor: pendingAnchor,
      ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
    });
    if (!saved || selectionDraftVersionRef.current !== submittedVersion) {
      return;
    }
    pendingAnchorRef.current = null;
    selectionDraftVersionRef.current += 1;
    setPendingAnchor(null);
    setSelectionNote("");
    window.getSelection()?.removeAllRanges();
  }

  function handleSelectionNoteChange(nextNote: string) {
    selectionDraftVersionRef.current += 1;
    setSelectionNote(nextNote);
  }

  return (
    <Preferences preferences={preferences.all}>
      <div className="flex flex-col gap-4">
        {pendingAnchor !== null ? (
          <Card data-slot="selection-highlight-popover">
            <CardContent className="flex flex-col gap-3 pt-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium text-muted-foreground">
                    Selected passage
                  </p>
                  <blockquote className="mt-1 rounded-material-small bg-highlight px-3 py-2 text-sm break-words text-highlight-foreground">
                    {pendingAnchor.exact}
                  </blockquote>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label="Dismiss selection"
                  onClick={() => {
                    pendingAnchorRef.current = null;
                    selectionDraftVersionRef.current += 1;
                    setPendingAnchor(null);
                    setSelectionNote("");
                  }}
                >
                  <X className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                <Field className="min-w-0 flex-1">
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
                  disabled={savingSelection}
                  onClick={() => void handleConfirmSelection()}
                >
                  <Highlighter className="size-3.5" aria-hidden="true" />
                  <span>
                    {savingSelection ? "Saving..." : "Highlight selection"}
                  </span>
                </Button>
              </div>
            </CardContent>
          </Card>
        ) : null}

        <div
          ref={setProseNode}
          data-slot="reader-prose"
          className={cn(
            "space-y-4 text-foreground",
            readerFontClass(fontFamily),
            readerFontSizeClass(fontSize),
            readerLineHeightClass(lineHeight),
            readerMeasureClass(measure),
          )}
        >
          {projection.blocks.map((block) => (
            <ReaderBlockElement
              key={block.id}
              block={block}
              segments={segmentsByBlockId.get(block.id) ?? []}
              focusedHighlightId={focusedHighlightId}
              headingLevel={headingLevelByBlockId.get(block.id) ?? 2}
            />
          ))}
        </div>
      </div>
    </Preferences>
  );
}
