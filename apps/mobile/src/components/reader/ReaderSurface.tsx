import { type ReaderBlock, segmentReaderBlock } from "@almetia/schemas";
import {
  type ComponentRef,
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Image,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { computeAspectPlaceholderHeight } from "@/lib/mobile-media";
import {
  getNativeReaderTextView,
  type NativeReaderMediaSlotProp,
} from "../../../modules/almetia-reader-text/src";
import { type GeistMobilePalette, READER_MARGIN_POINTS } from "./geist-theme";
import { ReaderSurface as AndroidWebViewReaderSurface } from "./ReaderSurface.android";
import {
  DEFAULT_READER_MAX_CONTENT_WIDTH,
  type ReaderSurfaceProps,
} from "./reader-webview-html";

export type { ReaderSurfaceProps } from "./reader-webview-html";
export const MAX_NATIVE_RETRY_BAR_HEIGHT = 112;
const FALLBACK_UNCHANGED_LAYOUT_SETTLE_MS = 32;
const MAX_NATIVE_FALLBACK_MEASURE_BATCH = 24;
const FALLBACK_CONTENT_PADDING_BOTTOM = 120;

export interface FallbackBlockLayout {
  readonly y: number;
  readonly height: number;
}

interface FallbackBlockLayoutEntry extends FallbackBlockLayout {
  readonly epoch: number;
  readonly prevEpoch?: number | undefined;
  readonly prevY?: number | undefined;
  readonly prevHeight?: number | undefined;
}

interface FallbackFlowItem {
  readonly kind: "block" | "media";
  readonly id: string;
}

function fallbackFlowItemKey(item: FallbackFlowItem): string {
  return `${item.kind}:${item.id}`;
}

function resolveConsistentFallbackLayouts(params: {
  readonly orderedItems: readonly FallbackFlowItem[];
  readonly blockLayouts: ReadonlyMap<string, FallbackBlockLayoutEntry>;
  readonly mediaLayouts: ReadonlyMap<string, FallbackBlockLayoutEntry>;
  readonly currentEpoch: number;
  readonly observedContentHeight: number;
  readonly epochStartContentHeight: number;
  readonly expectsRelayout: boolean;
  readonly requireEpochSignal: boolean;
  readonly allowSettledUnchangedRuns: boolean;
  readonly knownPairGaps: ReadonlyMap<string, number>;
  readonly knownTailPadding: number | null;
}): {
  readonly blockLayouts: ReadonlyMap<string, FallbackBlockLayout>;
  readonly mediaLayouts: ReadonlyMap<string, FallbackBlockLayout>;
} {
  if (params.currentEpoch <= 0) {
    return {
      blockLayouts: params.blockLayouts,
      mediaLayouts: params.mediaLayouts,
    };
  }
  const getEntry = (
    item: FallbackFlowItem | undefined,
  ): FallbackBlockLayoutEntry | undefined => {
    if (item === undefined) {
      return undefined;
    }
    return item.kind === "block"
      ? params.blockLayouts.get(item.id)
      : params.mediaLayouts.get(item.id);
  };
  let hasCurrentEpochItem = false;
  let maxMeasuredEpoch = 0;
  for (const item of params.orderedItems) {
    const entry = getEntry(item);
    if (entry === undefined) continue;
    if (entry.epoch > maxMeasuredEpoch) {
      maxMeasuredEpoch = entry.epoch;
    }
    if (entry.epoch >= params.currentEpoch) {
      hasCurrentEpochItem = true;
    }
  }
  let effectiveEpoch = params.currentEpoch;
  if (!hasCurrentEpochItem) {
    const contentHeightChanged =
      params.epochStartContentHeight > 0 &&
      params.observedContentHeight > 0 &&
      Math.abs(params.observedContentHeight - params.epochStartContentHeight) >
        0.5;
    if (
      !params.allowSettledUnchangedRuns ||
      params.requireEpochSignal ||
      params.expectsRelayout ||
      contentHeightChanged
    ) {
      return {
        blockLayouts: new Map(),
        mediaLayouts: new Map(),
      };
    }
    if (maxMeasuredEpoch <= 0) {
      return {
        blockLayouts: params.blockLayouts,
        mediaLayouts: params.mediaLayouts,
      };
    }
    effectiveEpoch = maxMeasuredEpoch;
  }

  const validBlocks = new Map<string, FallbackBlockLayout>();
  const validMedia = new Map<string, FallbackBlockLayout>();
  const candidateRuns: {
    readonly runStart: number;
    readonly runEnd: number;
  }[] = [];
  let hasInconsistentRun = false;
  const totalItems = params.orderedItems.length;
  let index = 0;
  while (index < totalItems) {
    const item = params.orderedItems[index];
    const entry = getEntry(item);
    if (
      item !== undefined &&
      entry !== undefined &&
      entry.epoch >= effectiveEpoch
    ) {
      if (item.kind === "block") {
        validBlocks.set(item.id, entry);
      } else {
        validMedia.set(item.id, entry);
      }
      index += 1;
      continue;
    }
    const runStart = index;
    let runEnd = runStart;
    while (runEnd + 1 < totalItems) {
      const nextEntry = getEntry(params.orderedItems[runEnd + 1]);
      if (nextEntry !== undefined && nextEntry.epoch >= effectiveEpoch) {
        break;
      }
      runEnd += 1;
    }

    if (!params.allowSettledUnchangedRuns) {
      index = runEnd + 1;
      continue;
    }

    let hasMeasuredInRun = false;
    for (let cursor = runStart; cursor <= runEnd; cursor += 1) {
      if (getEntry(params.orderedItems[cursor]) !== undefined) {
        hasMeasuredInRun = true;
        break;
      }
    }
    if (!hasMeasuredInRun) {
      index = runEnd + 1;
      continue;
    }

    const leftItem =
      runStart > 0 ? params.orderedItems[runStart - 1] : undefined;
    const leftEntry = getEntry(leftItem);
    const rightItem =
      runEnd + 1 < totalItems ? params.orderedItems[runEnd + 1] : undefined;
    const rightEntry = getEntry(rightItem);

    let leftValid = runStart === 0;
    if (leftItem !== undefined && leftEntry !== undefined) {
      const leftBottom = leftEntry.y + leftEntry.height;
      const leftDeltaZero =
        leftEntry.prevY !== undefined &&
        leftEntry.prevHeight !== undefined &&
        Math.abs(leftBottom - (leftEntry.prevY + leftEntry.prevHeight)) <= 0.5;
      const firstRunItem = params.orderedItems[runStart];
      const firstRunEntry = getEntry(firstRunItem);
      const knownLeftGap =
        firstRunItem !== undefined
          ? params.knownPairGaps.get(
              `${fallbackFlowItemKey(leftItem)}|${fallbackFlowItemKey(firstRunItem)}`,
            )
          : undefined;
      const leftGapMatches =
        firstRunEntry !== undefined &&
        knownLeftGap !== undefined &&
        Math.abs(firstRunEntry.y - leftBottom - knownLeftGap) <= 0.5;
      leftValid = leftDeltaZero || leftGapMatches;
    }

    let rightValid = false;
    if (rightItem !== undefined && rightEntry !== undefined) {
      const rightDeltaZero =
        rightEntry.prevY !== undefined &&
        Math.abs(rightEntry.y - rightEntry.prevY) <= 0.5;
      const lastRunItem = params.orderedItems[runEnd];
      const lastRunEntry = getEntry(lastRunItem);
      const knownRightGap =
        lastRunItem !== undefined
          ? params.knownPairGaps.get(
              `${fallbackFlowItemKey(lastRunItem)}|${fallbackFlowItemKey(rightItem)}`,
            )
          : undefined;
      const rightGapMatches =
        lastRunEntry !== undefined &&
        knownRightGap !== undefined &&
        Math.abs(
          rightEntry.y - (lastRunEntry.y + lastRunEntry.height) - knownRightGap,
        ) <= 0.5;
      rightValid = rightDeltaZero || rightGapMatches;
    } else if (runEnd === totalItems - 1) {
      const contentHeightUnchanged =
        params.epochStartContentHeight > 0 &&
        params.observedContentHeight > 0 &&
        Math.abs(
          params.observedContentHeight - params.epochStartContentHeight,
        ) <= 0.5;
      const lastEntry = getEntry(params.orderedItems[totalItems - 1]);
      const tailPaddingMatches =
        lastEntry !== undefined &&
        params.knownTailPadding !== null &&
        params.observedContentHeight > 0 &&
        Math.abs(
          params.observedContentHeight -
            (lastEntry.y + lastEntry.height) -
            params.knownTailPadding,
        ) <= 0.5;
      rightValid = contentHeightUnchanged || tailPaddingMatches;
    }

    let runValid = false;
    if (leftValid && rightValid) {
      let monotonic = true;
      let cursorBottom =
        leftEntry !== undefined
          ? leftEntry.y + leftEntry.height
          : Number.NEGATIVE_INFINITY;
      const upperBound =
        rightEntry !== undefined ? rightEntry.y : Number.POSITIVE_INFINITY;
      for (let cursor = runStart; cursor <= runEnd; cursor += 1) {
        const runEntry = getEntry(params.orderedItems[cursor]);
        if (runEntry === undefined) continue;
        if (
          runEntry.y < cursorBottom - 0.5 ||
          runEntry.y + runEntry.height > upperBound + 0.5
        ) {
          monotonic = false;
          break;
        }
        cursorBottom = runEntry.y + runEntry.height;
      }
      runValid = monotonic;
    }
    if (runValid) {
      candidateRuns.push({ runStart, runEnd });
    } else {
      hasInconsistentRun = true;
    }
    index = runEnd + 1;
  }

  if (!hasInconsistentRun) {
    for (const run of candidateRuns) {
      for (let cursor = run.runStart; cursor <= run.runEnd; cursor += 1) {
        const runItem = params.orderedItems[cursor];
        const runEntry = getEntry(runItem);
        if (runItem === undefined || runEntry === undefined) continue;
        if (runItem.kind === "block") {
          validBlocks.set(runItem.id, runEntry);
        } else {
          validMedia.set(runItem.id, runEntry);
        }
      }
    }
  }

  return {
    blockLayouts: validBlocks,
    mediaLayouts: validMedia,
  };
}

type FallbackReflowAnchor =
  | {
      readonly kind: "utf16";
      readonly offset: number;
      readonly pinnedProgress?: number | undefined;
    }
  | {
      readonly kind: "media";
      readonly slotId: string;
      readonly fraction: number;
      readonly pinnedProgress?: number | undefined;
    }
  | {
      readonly kind: "fraction";
      readonly fraction: number;
      readonly scrollY?: number | undefined;
      readonly contentHeight?: number | undefined;
    };

function resolveFallbackAnchorFromScrollY(params: {
  readonly scrollY: number;
  readonly plainTextLength: number;
  readonly blocks: readonly ReaderBlock[];
  readonly blockLayouts: ReadonlyMap<string, FallbackBlockLayout>;
  readonly mediaLayouts?: ReadonlyMap<string, FallbackBlockLayout> | undefined;
  readonly contentHeight: number;
  readonly viewportHeight: number;
  readonly lineHeight: number;
}): FallbackReflowAnchor {
  const maxScroll = Math.max(0, params.contentHeight - params.viewportHeight);
  if (maxScroll <= 1) {
    return { kind: "fraction", fraction: 0 };
  }
  const safeY = Math.max(0, Math.min(maxScroll, params.scrollY));
  if (safeY <= 1) {
    return { kind: "fraction", fraction: 0 };
  }
  if (safeY >= maxScroll - 2) {
    return { kind: "fraction", fraction: 1 };
  }
  if (params.mediaLayouts !== undefined) {
    for (const [slotId, layout] of params.mediaLayouts) {
      if (
        layout.height > 1 &&
        layout.y <= safeY + 1 &&
        layout.y + layout.height > safeY + 1
      ) {
        return {
          kind: "media",
          slotId,
          fraction: Math.max(
            0,
            Math.min(1, (safeY - layout.y) / layout.height),
          ),
        };
      }
    }
  }
  if (
    params.plainTextLength > 0 &&
    params.blocks.length > 0 &&
    isFallbackScrollYMeasured({
      scrollY: safeY,
      plainTextLength: params.plainTextLength,
      blocks: params.blocks,
      blockLayouts: params.blockLayouts,
      contentHeight: params.contentHeight,
      viewportHeight: params.viewportHeight,
    })
  ) {
    for (const block of params.blocks) {
      const layout = params.blockLayouts.get(block.id);
      if (layout === undefined) continue;
      const blockBottom = layout.y + layout.height;
      if (blockBottom <= safeY + 1) {
        continue;
      }
      if (safeY < layout.y - 24) {
        return {
          kind: "fraction",
          fraction: Math.max(0, Math.min(1, safeY / maxScroll)),
          scrollY: safeY,
          contentHeight: params.contentHeight,
        };
      }
      const span = Math.max(0, block.endOffset - block.startOffset);
      if (safeY <= layout.y || span === 0 || layout.height <= 1) {
        return { kind: "utf16", offset: block.startOffset };
      }
      const usableHeight = Math.max(1, layout.height - params.lineHeight);
      const withinBlockRatio = Math.max(
        0,
        Math.min(1, (safeY - layout.y) / usableHeight),
      );
      return {
        kind: "utf16",
        offset: block.startOffset + Math.round(withinBlockRatio * span),
      };
    }
    return {
      kind: "fraction",
      fraction: Math.max(0, Math.min(1, safeY / maxScroll)),
      scrollY: safeY,
      contentHeight: params.contentHeight,
    };
  }
  return {
    kind: "fraction",
    fraction: Math.max(0, Math.min(1, safeY / maxScroll)),
    scrollY: safeY,
    contentHeight: params.contentHeight,
  };
}

function findFallbackBlockForOffset(
  blocks: readonly ReaderBlock[],
  plainTextLength: number,
  offset: number,
): ReaderBlock | undefined {
  const clampedOffset = Math.max(0, Math.min(plainTextLength, offset));
  let targetBlock = blocks[blocks.length - 1];
  for (const block of blocks) {
    if (
      clampedOffset >= block.startOffset &&
      clampedOffset <= block.endOffset
    ) {
      return block;
    }
    if (block.endOffset >= clampedOffset) {
      targetBlock = block;
      break;
    }
  }
  return targetBlock;
}

export function resolveFallbackScrollTargetY(params: {
  readonly offset: number;
  readonly plainTextLength: number;
  readonly blocks: readonly ReaderBlock[];
  readonly blockLayouts: ReadonlyMap<string, FallbackBlockLayout>;
  readonly contentHeight: number;
  readonly viewportHeight: number;
  readonly lineHeight: number;
}): { readonly targetY: number; readonly exact: boolean } | null {
  if (params.viewportHeight <= 0 || params.contentHeight <= 0) {
    return null;
  }
  const maxScroll = Math.max(0, params.contentHeight - params.viewportHeight);
  const clampedOffset = Math.max(
    0,
    Math.min(params.plainTextLength, params.offset),
  );
  if (params.blocks.length === 0) {
    const ratio =
      params.plainTextLength > 0 ? clampedOffset / params.plainTextLength : 0;
    return {
      targetY: Math.max(0, Math.min(maxScroll, ratio * maxScroll)),
      exact: true,
    };
  }
  const targetBlock = findFallbackBlockForOffset(
    params.blocks,
    params.plainTextLength,
    clampedOffset,
  );
  const layout =
    targetBlock !== undefined
      ? params.blockLayouts.get(targetBlock.id)
      : undefined;
  if (targetBlock !== undefined && layout !== undefined) {
    const span = targetBlock.endOffset - targetBlock.startOffset;
    const withinBlockRatio =
      span > 0
        ? Math.max(
            0,
            Math.min(1, (clampedOffset - targetBlock.startOffset) / span),
          )
        : 0;
    const rawY =
      layout.y +
      withinBlockRatio * Math.max(0, layout.height - params.lineHeight);
    return {
      targetY: Math.max(0, Math.min(maxScroll, rawY)),
      exact: true,
    };
  }
  const ratio =
    params.plainTextLength > 0 ? clampedOffset / params.plainTextLength : 0;
  return {
    targetY: Math.max(0, Math.min(maxScroll, ratio * maxScroll)),
    exact: false,
  };
}

export function resolveFallbackProgressFromScrollY(params: {
  readonly scrollY: number;
  readonly plainTextLength: number;
  readonly blocks: readonly ReaderBlock[];
  readonly blockLayouts: ReadonlyMap<string, FallbackBlockLayout>;
  readonly contentHeight: number;
  readonly viewportHeight: number;
  readonly lineHeight: number;
}): { readonly progress: number; readonly scrollable: boolean } {
  const maxScroll = Math.max(0, params.contentHeight - params.viewportHeight);
  if (maxScroll <= 1) {
    return { progress: 0, scrollable: false };
  }
  const safeY = Math.max(0, Math.min(maxScroll, params.scrollY));
  if (safeY <= 1) {
    return { progress: 0, scrollable: true };
  }
  if (safeY >= maxScroll - 2) {
    return { progress: 1, scrollable: true };
  }
  if (
    params.plainTextLength > 0 &&
    params.blocks.length > 0 &&
    isFallbackScrollYMeasured({
      scrollY: safeY,
      plainTextLength: params.plainTextLength,
      blocks: params.blocks,
      blockLayouts: params.blockLayouts,
      contentHeight: params.contentHeight,
      viewportHeight: params.viewportHeight,
    })
  ) {
    for (const block of params.blocks) {
      const layout = params.blockLayouts.get(block.id);
      if (layout === undefined) continue;
      const blockBottom = layout.y + layout.height;
      if (blockBottom <= safeY + 1) {
        continue;
      }
      const span = Math.max(0, block.endOffset - block.startOffset);
      if (safeY <= layout.y || span === 0 || layout.height <= 1) {
        const ratio = Math.max(
          0,
          Math.min(1, block.startOffset / params.plainTextLength),
        );
        return {
          progress: Math.min(
            0.999998,
            Math.round(ratio * 1_000_000) / 1_000_000,
          ),
          scrollable: true,
        };
      }
      const usableHeight = Math.max(1, layout.height - params.lineHeight);
      const withinBlockRatio = Math.max(
        0,
        Math.min(1, (safeY - layout.y) / usableHeight),
      );
      const offset = block.startOffset + Math.round(withinBlockRatio * span);
      const ratio = Math.max(0, Math.min(1, offset / params.plainTextLength));
      return {
        progress: Math.min(0.999998, Math.round(ratio * 1_000_000) / 1_000_000),
        scrollable: true,
      };
    }
    return { progress: 0.999998, scrollable: true };
  }
  const ratio = Math.max(0, Math.min(1, safeY / maxScroll));
  return {
    progress: Math.min(0.999998, Math.round(ratio * 1_000_000) / 1_000_000),
    scrollable: true,
  };
}

function resolvePinnedFallbackProgress(params: {
  readonly targetY: number;
  readonly contentHeight: number;
  readonly viewportHeight: number;
  readonly pinnedProgress: number;
}): { readonly progress: number; readonly scrollable: boolean } {
  const maxScroll = Math.max(0, params.contentHeight - params.viewportHeight);
  if (maxScroll <= 1) {
    return { progress: 0, scrollable: false };
  }
  if (params.targetY > 1 && params.targetY >= maxScroll - 2) {
    return { progress: 1, scrollable: true };
  }
  const clamped = Math.max(0, Math.min(1, params.pinnedProgress));
  if (clamped <= 0.000001) {
    return { progress: 0, scrollable: true };
  }
  if (clamped >= 0.999999) {
    return { progress: 1, scrollable: true };
  }
  return {
    progress: Math.min(0.999998, Math.round(clamped * 1_000_000) / 1_000_000),
    scrollable: true,
  };
}

function isFallbackScrollYMeasured(params: {
  readonly scrollY: number;
  readonly plainTextLength: number;
  readonly blocks: readonly ReaderBlock[];
  readonly blockLayouts: ReadonlyMap<string, FallbackBlockLayout>;
  readonly contentHeight: number;
  readonly viewportHeight: number;
}): boolean {
  const maxScroll = Math.max(0, params.contentHeight - params.viewportHeight);
  if (
    maxScroll <= 1 ||
    params.plainTextLength === 0 ||
    params.blocks.length === 0
  ) {
    return true;
  }
  const safeY = Math.max(0, Math.min(maxScroll, params.scrollY));
  if (safeY <= 1 || safeY >= maxScroll - 2) {
    return true;
  }
  const firstBlock = params.blocks[0];
  const firstLayout =
    firstBlock !== undefined
      ? params.blockLayouts.get(firstBlock.id)
      : undefined;
  if (firstLayout !== undefined && firstLayout.y > safeY + 1) {
    return true;
  }
  const lastBlock = params.blocks[params.blocks.length - 1];
  const lastLayout =
    lastBlock !== undefined ? params.blockLayouts.get(lastBlock.id) : undefined;
  if (
    lastLayout !== undefined &&
    lastLayout.y + lastLayout.height <= safeY + 1
  ) {
    return true;
  }
  let allMeasured = true;
  let prevMeasured = false;
  let prevBottom = -Infinity;
  for (const block of params.blocks) {
    const layout = params.blockLayouts.get(block.id);
    if (layout === undefined) {
      allMeasured = false;
      prevMeasured = false;
      continue;
    }
    if (layout.y <= safeY + 1 && layout.y + layout.height > safeY + 1) {
      return true;
    }
    if (prevMeasured && prevBottom <= safeY + 1 && layout.y > safeY + 1) {
      return true;
    }
    prevMeasured = true;
    prevBottom = layout.y + layout.height;
  }
  return allMeasured;
}

function FallbackMediaCard({
  item,
  containerWidth,
  palette,
  testID,
  viewRef,
  onLayout,
  onRetryMedia,
}: {
  readonly item: NativeReaderMediaSlotProp;
  readonly containerWidth: number;
  readonly palette: GeistMobilePalette;
  readonly testID?: string | undefined;
  readonly viewRef?:
    ((node: ComponentRef<typeof View> | null) => void) | undefined;
  readonly onLayout?: ((layout: FallbackBlockLayout) => void) | undefined;
  readonly onRetryMedia?: ((mediaId: string) => void) | undefined;
}) {
  const [failedUri, setFailedUri] = useState<string | null>(null);
  const height = computeAspectPlaceholderHeight(
    item.width,
    item.height,
    containerWidth,
  );
  if (
    item.state === "cached" &&
    item.localPath !== null &&
    failedUri !== item.localPath
  ) {
    const imageUri = item.localPath;
    return (
      <View
        ref={viewRef}
        testID={testID}
        onLayout={
          onLayout !== undefined
            ? (event) => {
                onLayout({
                  y: event.nativeEvent.layout.y,
                  height: event.nativeEvent.layout.height,
                });
              }
            : undefined
        }
        style={[
          styles.mediaCard,
          {
            borderColor: palette.border,
            backgroundColor: palette.surface,
          },
        ]}
      >
        <Image
          source={{ uri: imageUri }}
          accessibilityLabel={item.alt || "Article image"}
          resizeMode="contain"
          onError={() => setFailedUri(imageUri)}
          style={{ width: "100%", height }}
        />
        {item.alt.trim().length > 0 ? (
          <Text style={[styles.mediaCaption, { color: palette.textMuted }]}>
            {item.alt}
          </Text>
        ) : null}
      </View>
    );
  }

  return (
    <View
      ref={viewRef}
      testID={testID}
      onLayout={
        onLayout !== undefined
          ? (event) => {
              onLayout({
                y: event.nativeEvent.layout.y,
                height: event.nativeEvent.layout.height,
              });
            }
          : undefined
      }
      style={[
        styles.mediaPlaceholder,
        {
          height,
          borderColor: palette.border,
          backgroundColor: palette.surface,
        },
      ]}
    >
      <Text style={[styles.mediaPlaceholderTitle, { color: palette.text }]}>
        {item.alt.trim() || "Image"}
      </Text>
      <Text style={[styles.mediaPlaceholderSub, { color: palette.textMuted }]}>
        {item.state === "loading"
          ? "Downloading image..."
          : "Image unavailable offline"}
      </Text>
      {item.state !== "loading" && onRetryMedia !== undefined ? (
        <Pressable
          accessibilityLabel={`Retry image download for ${item.alt.trim() || "image"}`}
          onPress={() => {
            setFailedUri(null);
            onRetryMedia(item.mediaId);
          }}
          style={[
            styles.retryButton,
            {
              borderColor: palette.border,
              backgroundColor: palette.surfaceSubtle,
            },
          ]}
        >
          <Text style={[styles.retryButtonText, { color: palette.accent }]}>
            Tap to retry
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function ReaderSurface(props: ReaderSurfaceProps) {
  if (Platform.OS === "android") {
    return <AndroidWebViewReaderSurface {...props} />;
  }
  return <IosOrFallbackReaderSurface {...props} />;
}

function IosOrFallbackReaderSurface(props: ReaderSurfaceProps) {
  const {
    documentKey,
    plainText,
    blocks,
    media = [],
    mediaSlots = [],
    highlights,
    matches,
    scrollRequest,
    initialProgress,
    initialProgressUnit = "utf16",
    legacySavedProgress,
    preferences,
    palette,
    maxContentWidth = DEFAULT_READER_MAX_CONTENT_WIDTH,
    onSelectionChange,
    onHighlightAction,
    onScrollProgress,
    onRetryMedia,
    onHighlightTap,
    onBackgroundTap,
    onScrollJumpSettled,
    onInitialProgressSettled,
    onViewportProgressChange,
  } = props;

  const fallbackScrollRef = useRef<ComponentRef<typeof ScrollView> | null>(
    null,
  );
  const fallbackRestoredRef = useRef(false);
  const fallbackInitialProportionalDoneRef = useRef(false);
  const fallbackLegacySavedRebasedRef = useRef(false);
  const fallbackViewportWidthRef = useRef(0);
  const fallbackViewportHeightRef = useRef(0);
  const fallbackContentHeightRef = useRef(0);
  const fallbackLayoutEpochRef = useRef(0);
  const fallbackContentHeightEpochRef = useRef(0);
  const fallbackPendingContentSizesRef = useRef<{
    readonly epoch: number;
    readonly heights: number[];
  } | null>(null);
  const fallbackEpochStartContentHeightRef = useRef(0);
  const fallbackEpochStartContentHeightEpochRef = useRef(0);
  const fallbackEpochExpectsRelayoutRef = useRef(false);
  const fallbackSettledEpochRef = useRef(0);
  const fallbackSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const fallbackMeasureRequestedRef = useRef(new Set<string>());
  const fallbackBlockViewRefs = useRef(
    new Map<string, ComponentRef<typeof View>>(),
  );
  const fallbackMediaViewRefs = useRef(
    new Map<string, ComponentRef<typeof View>>(),
  );
  const applyFallbackScrollPositionRef = useRef<() => void>(() => {});
  const fallbackKnownPairGapsRef = useRef(new Map<string, number>());
  const fallbackKnownTailPaddingRef = useRef<number | null>(null);
  const fallbackUserScrollingRef = useRef(false);
  const fallbackLastScrollYRef = useRef(0);
  const fallbackCurrentAnchorRef = useRef<FallbackReflowAnchor | null>(null);
  const fallbackPendingReflowRef = useRef<{
    readonly anchor: FallbackReflowAnchor;
    readonly targetEpoch: number;
    readonly waitForLayoutSignal: boolean;
  } | null>(null);
  const fallbackPrevLayoutPropsRef = useRef<{
    readonly documentKey: string | undefined;
    readonly fontSize: number;
    readonly lineHeightMultiple: number;
    readonly fontFamily: string;
    readonly horizontalMargin: string;
  } | null>(null);
  const fallbackBlockLayoutsRef = useRef(
    new Map<string, FallbackBlockLayoutEntry>(),
  );
  const fallbackMediaLayoutsRef = useRef(
    new Map<string, FallbackBlockLayoutEntry>(),
  );
  const fallbackHandledExactRequestIdRef = useRef<number | null>(null);
  const fallbackHandledProportionalRequestIdRef = useRef<number | null>(null);
  const fallbackPendingLegacyJumpSettleRef = useRef<{
    readonly requestId: number;
    readonly targetY: number;
  } | null>(null);
  const fallbackSettledLegacyJumpRef = useRef<{
    readonly requestId: number;
    readonly epoch: number;
    readonly progress: number;
    readonly contentHeight: number;
    readonly targetY: number;
    readonly settledProgress: number;
  } | null>(null);
  const fallbackSettledOffsetJumpRef = useRef<{
    readonly requestId: number;
    readonly settledProgress: number;
    readonly scrollable: boolean;
  } | null>(null);
  const fallbackLastViewportProgressRef = useRef<{
    readonly progress: number;
    readonly scrollable: boolean;
  } | null>(null);
  const fallbackSettledInitialLegacyRef = useRef<{
    readonly epoch: number;
    readonly fraction: number;
    readonly contentHeight: number;
    readonly targetY: number;
    readonly settledProgress: number;
    readonly shouldScrollViewport: boolean;
  } | null>(null);
  const fallbackUserDraggedInSessionRef = useRef(false);
  const fallbackPendingUserScrollRef = useRef<{
    readonly scrollY: number;
    readonly direction: "forward" | "backward";
    readonly contentHeight: number;
    readonly viewportHeight: number;
  } | null>(null);
  const fallbackTentativeReflowRef = useRef<{
    readonly anchor: FallbackReflowAnchor;
    readonly targetEpoch: number;
  } | null>(null);
  const [fallbackWidth, setFallbackWidth] = useState(320);
  const lineHeight = Math.round(
    preferences.fontSize * preferences.lineHeightMultiple,
  );

  const mediaById = useMemo(() => {
    const map = new Map<string, NativeReaderMediaSlotProp>();
    for (const item of media) {
      map.set(item.id, item);
    }
    return map;
  }, [media]);

  const detachedMediaByBlockIndex = useMemo(() => {
    const map = new Map<number, NativeReaderMediaSlotProp[]>();
    for (const slot of mediaSlots) {
      if (slot.blockId !== null) continue;
      const item = mediaById.get(slot.id);
      if (item === undefined) continue;
      const list = map.get(slot.afterBlockIndex) ?? [];
      list.push(item);
      map.set(slot.afterBlockIndex, list);
    }
    return map;
  }, [mediaById, mediaSlots]);

  const standaloneMediaBlockIdBySlotId = useMemo(() => {
    const map = new Map<string, string>();
    for (const slot of mediaSlots) {
      if (slot.blockId !== null && slot.placement === "block") {
        map.set(slot.id, slot.blockId);
      }
    }
    return map;
  }, [mediaSlots]);

  const orderedFlowItems = useMemo(() => {
    const items: FallbackFlowItem[] = [];
    for (const item of detachedMediaByBlockIndex.get(-1) ?? []) {
      items.push({ kind: "media", id: item.id });
    }
    for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
      const block = blocks[blockIndex];
      if (block === undefined) continue;
      items.push({ kind: "block", id: block.id });
      for (const item of detachedMediaByBlockIndex.get(blockIndex) ?? []) {
        items.push({ kind: "media", id: item.id });
      }
    }
    return items;
  }, [blocks, detachedMediaByBlockIndex]);

  const flowIndexByKey = useMemo(() => {
    const indexMap = new Map<string, number>();
    for (let idx = 0; idx < orderedFlowItems.length; idx += 1) {
      const item = orderedFlowItems[idx];
      if (item === undefined) continue;
      indexMap.set(fallbackFlowItemKey(item), idx);
    }
    return indexMap;
  }, [orderedFlowItems]);

  const clearFallbackSettleTimer = useCallback(() => {
    if (fallbackSettleTimerRef.current !== null) {
      clearTimeout(fallbackSettleTimerRef.current);
      fallbackSettleTimerRef.current = null;
    }
  }, []);

  useEffect(
    () => () => {
      clearFallbackSettleTimer();
    },
    [clearFallbackSettleTimer],
  );

  useEffect(() => {
    fallbackRestoredRef.current = false;
    fallbackInitialProportionalDoneRef.current = false;
    fallbackLegacySavedRebasedRef.current = false;
    fallbackUserScrollingRef.current = false;
    fallbackLastScrollYRef.current = 0;
    fallbackContentHeightRef.current = 0;
    fallbackLayoutEpochRef.current = 0;
    fallbackContentHeightEpochRef.current = 0;
    fallbackPendingContentSizesRef.current = null;
    fallbackEpochStartContentHeightRef.current = 0;
    fallbackEpochStartContentHeightEpochRef.current = 0;
    fallbackEpochExpectsRelayoutRef.current = false;
    fallbackSettledEpochRef.current = 0;
    clearFallbackSettleTimer();
    fallbackMeasureRequestedRef.current.clear();
    fallbackKnownPairGapsRef.current.clear();
    fallbackKnownTailPaddingRef.current = null;
    fallbackCurrentAnchorRef.current = null;
    fallbackPendingReflowRef.current = null;
    fallbackBlockLayoutsRef.current.clear();
    fallbackMediaLayoutsRef.current.clear();
    fallbackHandledExactRequestIdRef.current = null;
    fallbackHandledProportionalRequestIdRef.current = null;
    fallbackPendingLegacyJumpSettleRef.current = null;
    fallbackSettledLegacyJumpRef.current = null;
    fallbackSettledOffsetJumpRef.current = null;
    fallbackLastViewportProgressRef.current = null;
    fallbackSettledInitialLegacyRef.current = null;
    fallbackUserDraggedInSessionRef.current = false;
    fallbackPendingUserScrollRef.current = null;
    fallbackTentativeReflowRef.current = null;
  }, [clearFallbackSettleTimer, documentKey, plainText]);

  const scheduleFallbackLayoutSettle = useCallback(() => {
    const scheduledEpoch = fallbackLayoutEpochRef.current;
    if (scheduledEpoch <= 0) {
      return;
    }
    clearFallbackSettleTimer();
    fallbackSettleTimerRef.current = setTimeout(() => {
      fallbackSettleTimerRef.current = null;
      if (fallbackLayoutEpochRef.current !== scheduledEpoch) {
        return;
      }
      fallbackSettledEpochRef.current = scheduledEpoch;
      applyFallbackScrollPositionRef.current();
    }, FALLBACK_UNCHANGED_LAYOUT_SETTLE_MS);
  }, [clearFallbackSettleTimer]);

  const getConsistentFallbackLayouts = useCallback(
    (
      observedContentHeight: number,
      requireEpochSignal: boolean,
      allowSettledOverride?: boolean,
    ): {
      readonly blockLayouts: ReadonlyMap<string, FallbackBlockLayout>;
      readonly mediaLayouts: ReadonlyMap<string, FallbackBlockLayout>;
    } => {
      const currentEpoch = fallbackLayoutEpochRef.current;
      const allowSettledUnchangedRuns =
        allowSettledOverride ??
        (currentEpoch > 0 && fallbackSettledEpochRef.current >= currentEpoch);
      const resolved = resolveConsistentFallbackLayouts({
        orderedItems: orderedFlowItems,
        blockLayouts: fallbackBlockLayoutsRef.current,
        mediaLayouts: fallbackMediaLayoutsRef.current,
        currentEpoch,
        observedContentHeight,
        epochStartContentHeight: fallbackEpochStartContentHeightRef.current,
        expectsRelayout: fallbackEpochExpectsRelayoutRef.current,
        requireEpochSignal,
        allowSettledUnchangedRuns,
        knownPairGaps: fallbackKnownPairGapsRef.current,
        knownTailPadding: fallbackKnownTailPaddingRef.current,
      });
      if (standaloneMediaBlockIdBySlotId.size === 0) {
        return resolved;
      }
      const mergedMediaLayouts = new Map(resolved.mediaLayouts);
      for (const [slotId, blockId] of standaloneMediaBlockIdBySlotId) {
        if (!mergedMediaLayouts.has(slotId)) {
          const blockLayout = resolved.blockLayouts.get(blockId);
          if (blockLayout !== undefined) {
            mergedMediaLayouts.set(slotId, blockLayout);
          }
        }
      }
      return {
        blockLayouts: resolved.blockLayouts,
        mediaLayouts: mergedMediaLayouts,
      };
    },
    [orderedFlowItems, standaloneMediaBlockIdBySlotId],
  );

  const getMaxCurrentEpochBottom = useCallback(
    (currentEpoch: number): number => {
      if (currentEpoch <= 0) {
        return 0;
      }
      let maxBottom = 0;
      for (const entry of fallbackBlockLayoutsRef.current.values()) {
        if (entry.epoch === currentEpoch) {
          const bottom = entry.y + entry.height;
          if (bottom > maxBottom) {
            maxBottom = bottom;
          }
        }
      }
      for (const entry of fallbackMediaLayoutsRef.current.values()) {
        if (entry.epoch === currentEpoch) {
          const bottom = entry.y + entry.height;
          if (bottom > maxBottom) {
            maxBottom = bottom;
          }
        }
      }
      return maxBottom;
    },
    [],
  );

  const getExpectedTailPaddingBounds = useCallback(
    (
      lastEntry: FallbackBlockLayoutEntry,
    ): { readonly min: number; readonly max: number } => {
      if (fallbackKnownTailPaddingRef.current !== null) {
        return {
          min: fallbackKnownTailPaddingRef.current,
          max: fallbackKnownTailPaddingRef.current,
        };
      }
      if (
        lastEntry.prevY !== undefined &&
        lastEntry.prevHeight !== undefined &&
        lastEntry.prevEpoch ===
          fallbackEpochStartContentHeightEpochRef.current &&
        fallbackEpochStartContentHeightRef.current > 0
      ) {
        const prevTailPadding =
          fallbackEpochStartContentHeightRef.current -
          (lastEntry.prevY + lastEntry.prevHeight);
        if (prevTailPadding >= -0.5) {
          const clamped = Math.max(0, prevTailPadding);
          return { min: clamped, max: clamped };
        }
      }
      const firstItem = orderedFlowItems[0];
      const firstEntry =
        firstItem === undefined
          ? undefined
          : firstItem.kind === "block"
            ? fallbackBlockLayoutsRef.current.get(firstItem.id)
            : fallbackMediaLayoutsRef.current.get(firstItem.id);
      return {
        min:
          firstEntry !== undefined && firstEntry.y > 0.5
            ? FALLBACK_CONTENT_PADDING_BOTTOM
            : 0,
        max: FALLBACK_CONTENT_PADDING_BOTTOM,
      };
    },
    [orderedFlowItems],
  );

  const isFallbackContentHeightConsistent = useCallback(
    (candidateHeight: number, currentEpoch: number): boolean => {
      if (currentEpoch <= 0) {
        return true;
      }
      const maxCurrentBottom = getMaxCurrentEpochBottom(currentEpoch);
      if (candidateHeight < maxCurrentBottom - 0.5) {
        return false;
      }
      const lastItem = orderedFlowItems[orderedFlowItems.length - 1];
      if (lastItem !== undefined) {
        const lastEntry =
          lastItem.kind === "block"
            ? fallbackBlockLayoutsRef.current.get(lastItem.id)
            : fallbackMediaLayoutsRef.current.get(lastItem.id);
        if (lastEntry !== undefined && lastEntry.epoch === currentEpoch) {
          const lastBottom = lastEntry.y + lastEntry.height;
          const tailNotContradicted = lastBottom >= maxCurrentBottom - 0.5;
          if (tailNotContradicted) {
            const bounds = getExpectedTailPaddingBounds(lastEntry);
            if (candidateHeight > lastBottom + bounds.max + 0.5) {
              return false;
            }
            const prevLastBottom =
              lastEntry.prevY !== undefined &&
              lastEntry.prevHeight !== undefined
                ? lastEntry.prevY + lastEntry.prevHeight
                : null;
            const tailUnchanged =
              prevLastBottom !== null &&
              Math.abs(lastBottom - prevLastBottom) <= 0.5;
            const candidateBelowOldEpoch =
              fallbackEpochStartContentHeightRef.current > 0 &&
              candidateHeight <
                fallbackEpochStartContentHeightRef.current - 0.5;
            const minPadding =
              tailUnchanged && candidateBelowOldEpoch
                ? Math.min(bounds.min, FALLBACK_CONTENT_PADDING_BOTTOM)
                : bounds.min;
            if (
              minPadding > 0 &&
              candidateHeight < lastBottom + minPadding - 0.5
            ) {
              return false;
            }
          }
        }
      }
      return true;
    },
    [getExpectedTailPaddingBounds, getMaxCurrentEpochBottom, orderedFlowItems],
  );

  const recordFallbackItemLayout = useCallback(
    (kind: "block" | "media", id: string, layout: FallbackBlockLayout) => {
      const map =
        kind === "block"
          ? fallbackBlockLayoutsRef.current
          : fallbackMediaLayoutsRef.current;
      const currentEpoch = fallbackLayoutEpochRef.current;
      if (currentEpoch > 0) {
        fallbackSettledEpochRef.current = 0;
        clearFallbackSettleTimer();
        if (
          fallbackContentHeightEpochRef.current >= currentEpoch &&
          layout.y + layout.height > fallbackContentHeightRef.current + 0.5
        ) {
          fallbackContentHeightEpochRef.current = currentEpoch - 1;
          fallbackMeasureRequestedRef.current.delete(
            `${String(currentEpoch)}:content-height`,
          );
        }
      }
      const prev = map.get(id);
      const nextEntry: FallbackBlockLayoutEntry =
        prev !== undefined && prev.epoch < currentEpoch
          ? {
              y: layout.y,
              height: layout.height,
              epoch: currentEpoch,
              prevEpoch: prev.epoch,
              prevY: prev.y,
              prevHeight: prev.height,
            }
          : prev !== undefined && prev.epoch === currentEpoch
            ? {
                y: layout.y,
                height: layout.height,
                epoch: currentEpoch,
                ...(prev.prevEpoch !== undefined
                  ? { prevEpoch: prev.prevEpoch }
                  : {}),
                ...(prev.prevY !== undefined ? { prevY: prev.prevY } : {}),
                ...(prev.prevHeight !== undefined
                  ? { prevHeight: prev.prevHeight }
                  : {}),
              }
            : {
                y: layout.y,
                height: layout.height,
                epoch: currentEpoch,
              };
      map.set(id, nextEntry);

      const itemKey = `${kind}:${id}`;
      const idx = flowIndexByKey.get(itemKey);
      if (idx === undefined) {
        return;
      }
      const getByItem = (
        item: FallbackFlowItem | undefined,
      ): FallbackBlockLayoutEntry | undefined => {
        if (item === undefined) return undefined;
        return item.kind === "block"
          ? fallbackBlockLayoutsRef.current.get(item.id)
          : fallbackMediaLayoutsRef.current.get(item.id);
      };
      if (idx > 0) {
        const prevItem = orderedFlowItems[idx - 1];
        const prevEntry = getByItem(prevItem);
        if (
          prevItem !== undefined &&
          prevEntry !== undefined &&
          prevEntry.epoch === currentEpoch &&
          nextEntry.y >= prevEntry.y + prevEntry.height - 0.5
        ) {
          fallbackKnownPairGapsRef.current.set(
            `${fallbackFlowItemKey(prevItem)}|${itemKey}`,
            nextEntry.y - (prevEntry.y + prevEntry.height),
          );
        }
      }
      if (idx + 1 < orderedFlowItems.length) {
        const nextItem = orderedFlowItems[idx + 1];
        const neighborEntry = getByItem(nextItem);
        if (
          nextItem !== undefined &&
          neighborEntry !== undefined &&
          neighborEntry.epoch === currentEpoch &&
          neighborEntry.y >= nextEntry.y + nextEntry.height - 0.5
        ) {
          fallbackKnownPairGapsRef.current.set(
            `${itemKey}|${fallbackFlowItemKey(nextItem)}`,
            neighborEntry.y - (nextEntry.y + nextEntry.height),
          );
        }
      }
      const confirmTailContentHeight = (): void => {
        const lastItem = orderedFlowItems[orderedFlowItems.length - 1];
        const lastEntry = getByItem(lastItem);
        if (lastEntry === undefined || lastEntry.epoch !== currentEpoch) {
          return;
        }
        const lastBottom = lastEntry.y + lastEntry.height;
        const tailNotContradicted =
          lastBottom >= getMaxCurrentEpochBottom(currentEpoch) - 0.5;
        if (fallbackContentHeightEpochRef.current === currentEpoch) {
          if (
            currentEpoch > 0 &&
            !isFallbackContentHeightConsistent(
              fallbackContentHeightRef.current,
              currentEpoch,
            )
          ) {
            fallbackContentHeightEpochRef.current = currentEpoch - 1;
            fallbackMeasureRequestedRef.current.delete(
              `${String(currentEpoch)}:content-height`,
            );
          } else if (
            tailNotContradicted &&
            fallbackContentHeightRef.current >= lastBottom - 0.5
          ) {
            fallbackKnownTailPaddingRef.current =
              fallbackContentHeightRef.current - lastBottom;
            return;
          } else {
            return;
          }
        }
        const pendingSizes = fallbackPendingContentSizesRef.current;
        if (
          currentEpoch > 0 &&
          pendingSizes !== null &&
          pendingSizes.epoch === currentEpoch &&
          tailNotContradicted
        ) {
          for (let i = pendingSizes.heights.length - 1; i >= 0; i -= 1) {
            const candidate = pendingSizes.heights[i];
            if (
              candidate !== undefined &&
              isFallbackContentHeightConsistent(candidate, currentEpoch)
            ) {
              fallbackContentHeightRef.current = candidate;
              fallbackContentHeightEpochRef.current = currentEpoch;
              if (candidate >= lastBottom - 0.5) {
                fallbackKnownTailPaddingRef.current = candidate - lastBottom;
              }
              return;
            }
          }
        }
        if (
          currentEpoch > 0 &&
          tailNotContradicted &&
          fallbackContentHeightEpochRef.current < currentEpoch &&
          fallbackContentHeightRef.current > 0
        ) {
          const innerView =
            fallbackScrollRef.current?.getInnerViewRef?.() ?? null;
          if (innerView !== null && typeof innerView.measure === "function") {
            return;
          }
          let expectedTailPadding = fallbackKnownTailPaddingRef.current;
          if (expectedTailPadding === null) {
            const firstEntry = getByItem(orderedFlowItems[0]);
            if (firstEntry !== undefined) {
              expectedTailPadding =
                firstEntry.y <= 0.5 ? 0 : FALLBACK_CONTENT_PADDING_BOTTOM;
            }
          }
          if (
            expectedTailPadding !== null &&
            Math.abs(
              fallbackContentHeightRef.current -
                lastBottom -
                expectedTailPadding,
            ) <= 0.5
          ) {
            fallbackContentHeightEpochRef.current = currentEpoch;
            fallbackKnownTailPaddingRef.current = expectedTailPadding;
          }
        }
      };
      if (
        idx === orderedFlowItems.length - 1 ||
        idx === 0 ||
        (fallbackPendingContentSizesRef.current !== null &&
          fallbackPendingContentSizesRef.current.epoch === currentEpoch)
      ) {
        confirmTailContentHeight();
      }
    },
    [
      clearFallbackSettleTimer,
      flowIndexByKey,
      getMaxCurrentEpochBottom,
      isFallbackContentHeightConsistent,
      orderedFlowItems,
    ],
  );

  const tryMeasureFallbackItem = useCallback(
    (
      kind: "block" | "media",
      id: string,
      allowSettleOnFail = true,
    ): boolean => {
      const innerView = fallbackScrollRef.current?.getInnerViewRef?.() ?? null;
      const viewRef =
        kind === "block"
          ? fallbackBlockViewRefs.current.get(id)
          : fallbackMediaViewRefs.current.get(id);
      if (
        innerView === null ||
        viewRef === undefined ||
        typeof viewRef.measureLayout !== "function"
      ) {
        return false;
      }
      const epochAtRequest = fallbackLayoutEpochRef.current;
      const reqKey = `${String(epochAtRequest)}:${kind}:${id}`;
      if (fallbackMeasureRequestedRef.current.has(reqKey)) {
        return true;
      }
      fallbackMeasureRequestedRef.current.add(reqKey);
      viewRef.measureLayout(
        innerView,
        (_left, top, _width, height) => {
          if (fallbackLayoutEpochRef.current !== epochAtRequest) {
            return;
          }
          recordFallbackItemLayout(kind, id, { y: top, height });
          applyFallbackScrollPositionRef.current();
        },
        () => {
          if (fallbackLayoutEpochRef.current !== epochAtRequest) {
            return;
          }
          fallbackMeasureRequestedRef.current.delete(reqKey);
          if (allowSettleOnFail) {
            scheduleFallbackLayoutSettle();
          }
        },
      );
      return true;
    },
    [recordFallbackItemLayout, scheduleFallbackLayoutSettle],
  );

  const hasCurrentEpochLayoutSignal = useCallback((): boolean => {
    const currentEpoch = fallbackLayoutEpochRef.current;
    if (currentEpoch <= 0) {
      return true;
    }
    if (fallbackContentHeightEpochRef.current >= currentEpoch) {
      return true;
    }
    const pendingSizes = fallbackPendingContentSizesRef.current;
    if (
      pendingSizes !== null &&
      pendingSizes.epoch >= currentEpoch &&
      pendingSizes.heights.some(
        (height) =>
          Math.abs(height - fallbackEpochStartContentHeightRef.current) > 0.5,
      )
    ) {
      return true;
    }
    for (const entry of fallbackBlockLayoutsRef.current.values()) {
      if (entry.epoch >= currentEpoch) {
        return true;
      }
    }
    for (const entry of fallbackMediaLayoutsRef.current.values()) {
      if (entry.epoch >= currentEpoch) {
        return true;
      }
    }
    return false;
  }, []);

  const confirmFallbackContentHeight = useCallback(() => {
    const currentEpoch = fallbackLayoutEpochRef.current;
    if (
      currentEpoch <= 0 ||
      fallbackContentHeightEpochRef.current >= currentEpoch ||
      (fallbackEpochExpectsRelayoutRef.current &&
        !hasCurrentEpochLayoutSignal())
    ) {
      return;
    }
    const innerView = fallbackScrollRef.current?.getInnerViewRef?.() ?? null;
    if (innerView !== null && typeof innerView.measure === "function") {
      const lastItem = orderedFlowItems[orderedFlowItems.length - 1];
      if (lastItem !== undefined) {
        const lastEntry =
          lastItem.kind === "block"
            ? fallbackBlockLayoutsRef.current.get(lastItem.id)
            : fallbackMediaLayoutsRef.current.get(lastItem.id);
        if (
          lastEntry === undefined ||
          lastEntry.epoch < currentEpoch ||
          lastEntry.y + lastEntry.height <
            getMaxCurrentEpochBottom(currentEpoch) - 0.5
        ) {
          tryMeasureFallbackItem(lastItem.kind, lastItem.id, false);
          return;
        }
      }
      const reqKey = `${String(currentEpoch)}:content-height`;
      if (fallbackMeasureRequestedRef.current.has(reqKey)) {
        return;
      }
      fallbackMeasureRequestedRef.current.add(reqKey);
      innerView.measure((_x, _y, _width, measuredHeight) => {
        if (
          fallbackLayoutEpochRef.current !== currentEpoch ||
          fallbackContentHeightEpochRef.current >= currentEpoch
        ) {
          return;
        }
        if (
          !Number.isFinite(measuredHeight) ||
          measuredHeight <= 0 ||
          !isFallbackContentHeightConsistent(measuredHeight, currentEpoch)
        ) {
          fallbackMeasureRequestedRef.current.delete(reqKey);
          return;
        }
        const prevHeight = fallbackContentHeightRef.current;
        fallbackContentHeightRef.current = measuredHeight;
        fallbackContentHeightEpochRef.current = currentEpoch;
        if (Math.abs(measuredHeight - prevHeight) > 0.5) {
          fallbackSettledEpochRef.current = 0;
          clearFallbackSettleTimer();
        }
        const tailItem = orderedFlowItems[orderedFlowItems.length - 1];
        if (tailItem !== undefined) {
          const tailEntry =
            tailItem.kind === "block"
              ? fallbackBlockLayoutsRef.current.get(tailItem.id)
              : fallbackMediaLayoutsRef.current.get(tailItem.id);
          if (
            tailEntry !== undefined &&
            tailEntry.epoch === currentEpoch &&
            tailEntry.y + tailEntry.height >=
              getMaxCurrentEpochBottom(currentEpoch) - 0.5 &&
            measuredHeight >= tailEntry.y + tailEntry.height - 0.5
          ) {
            fallbackKnownTailPaddingRef.current =
              measuredHeight - (tailEntry.y + tailEntry.height);
          }
        }
        applyFallbackScrollPositionRef.current();
      });
      return;
    }
    const firstItem = orderedFlowItems[0];
    if (
      fallbackKnownTailPaddingRef.current === null &&
      firstItem !== undefined
    ) {
      const firstEntry =
        firstItem.kind === "block"
          ? fallbackBlockLayoutsRef.current.get(firstItem.id)
          : fallbackMediaLayoutsRef.current.get(firstItem.id);
      if (firstEntry === undefined) {
        tryMeasureFallbackItem(firstItem.kind, firstItem.id, false);
      }
    }
    const lastItem = orderedFlowItems[orderedFlowItems.length - 1];
    if (lastItem !== undefined) {
      tryMeasureFallbackItem(lastItem.kind, lastItem.id, false);
    }
  }, [
    clearFallbackSettleTimer,
    getMaxCurrentEpochBottom,
    hasCurrentEpochLayoutSignal,
    isFallbackContentHeightConsistent,
    orderedFlowItems,
    tryMeasureFallbackItem,
  ]);

  const confirmFallbackTargetOffset = useCallback(
    (offset: number) => {
      const currentEpoch = fallbackLayoutEpochRef.current;
      if (
        currentEpoch <= 0 ||
        (fallbackEpochExpectsRelayoutRef.current &&
          !hasCurrentEpochLayoutSignal()) ||
        blocks.length === 0
      ) {
        return;
      }
      const targetBlock = findFallbackBlockForOffset(
        blocks,
        plainText.length,
        offset,
      );
      if (
        targetBlock !== undefined &&
        tryMeasureFallbackItem("block", targetBlock.id)
      ) {
        return;
      }
      if (fallbackSettledEpochRef.current < currentEpoch) {
        scheduleFallbackLayoutSettle();
      }
    },
    [
      blocks,
      hasCurrentEpochLayoutSignal,
      plainText.length,
      scheduleFallbackLayoutSettle,
      tryMeasureFallbackItem,
    ],
  );

  const confirmFallbackAnchor = useCallback(
    (anchor: FallbackReflowAnchor) => {
      const currentEpoch = fallbackLayoutEpochRef.current;
      if (
        currentEpoch <= 0 ||
        (fallbackEpochExpectsRelayoutRef.current &&
          !hasCurrentEpochLayoutSignal())
      ) {
        return;
      }
      if (anchor.kind === "media") {
        if (tryMeasureFallbackItem("media", anchor.slotId)) {
          return;
        }
        if (fallbackSettledEpochRef.current < currentEpoch) {
          scheduleFallbackLayoutSettle();
        }
        return;
      }
      if (anchor.kind === "utf16") {
        confirmFallbackTargetOffset(anchor.offset);
      }
    },
    [
      confirmFallbackTargetOffset,
      hasCurrentEpochLayoutSignal,
      scheduleFallbackLayoutSettle,
      tryMeasureFallbackItem,
    ],
  );

  const confirmFallbackScrollY = useCallback(
    (scrollY: number) => {
      const currentEpoch = fallbackLayoutEpochRef.current;
      if (
        currentEpoch <= 0 ||
        (fallbackEpochExpectsRelayoutRef.current &&
          !hasCurrentEpochLayoutSignal())
      ) {
        return;
      }
      const getEntry = (
        item: FallbackFlowItem | undefined,
      ): FallbackBlockLayoutEntry | undefined => {
        if (item === undefined) return undefined;
        return item.kind === "block"
          ? fallbackBlockLayoutsRef.current.get(item.id)
          : fallbackMediaLayoutsRef.current.get(item.id);
      };
      const candidates: {
        readonly item: FallbackFlowItem;
        readonly distance: number;
      }[] = [];
      const totalItems = orderedFlowItems.length;
      let index = 0;
      while (index < totalItems) {
        const entry = getEntry(orderedFlowItems[index]);
        if (entry !== undefined && entry.epoch >= currentEpoch) {
          index += 1;
          continue;
        }
        const runStart = index;
        let runEnd = runStart;
        while (runEnd + 1 < totalItems) {
          const nextEntry = getEntry(orderedFlowItems[runEnd + 1]);
          if (nextEntry !== undefined && nextEntry.epoch >= currentEpoch) {
            break;
          }
          runEnd += 1;
        }
        const leftEntry =
          runStart > 0 ? getEntry(orderedFlowItems[runStart - 1]) : undefined;
        const rightEntry =
          runEnd + 1 < totalItems
            ? getEntry(orderedFlowItems[runEnd + 1])
            : undefined;
        const lowerOk =
          leftEntry === undefined ||
          leftEntry.y + leftEntry.height <= scrollY + 1;
        const upperOk = rightEntry === undefined || rightEntry.y > scrollY + 1;
        if (lowerOk && upperOk) {
          for (let cursor = runStart; cursor <= runEnd; cursor += 1) {
            const candidate = orderedFlowItems[cursor];
            if (candidate === undefined) continue;
            const prevEntry = getEntry(candidate);
            const distance =
              prevEntry !== undefined
                ? Math.abs(prevEntry.y + prevEntry.height * 0.5 - scrollY)
                : Math.abs(cursor - (runStart + runEnd) * 0.5) * 1000;
            candidates.push({ item: candidate, distance });
          }
        }
        index = runEnd + 1;
      }
      candidates.sort((a, b) => a.distance - b.distance);
      let dispatched = 0;
      for (const candidate of candidates) {
        if (dispatched >= MAX_NATIVE_FALLBACK_MEASURE_BATCH) {
          break;
        }
        if (
          tryMeasureFallbackItem(candidate.item.kind, candidate.item.id, false)
        ) {
          dispatched += 1;
        } else {
          break;
        }
      }
    },
    [hasCurrentEpochLayoutSignal, orderedFlowItems, tryMeasureFallbackItem],
  );

  const beginFallbackReflow = useCallback(
    (expectsRelayout: boolean, advanceEpoch: boolean) => {
      const prevViewportHeight = fallbackViewportHeightRef.current;
      const prevContentHeight = fallbackContentHeightRef.current;
      const consistentLayouts = getConsistentFallbackLayouts(
        prevContentHeight,
        false,
        false,
      );
      const anchor =
        fallbackCurrentAnchorRef.current ??
        (prevViewportHeight > 0 && prevContentHeight > 0
          ? resolveFallbackAnchorFromScrollY({
              scrollY: fallbackLastScrollYRef.current,
              plainTextLength: plainText.length,
              blocks,
              blockLayouts: consistentLayouts.blockLayouts,
              mediaLayouts: consistentLayouts.mediaLayouts,
              contentHeight: prevContentHeight,
              viewportHeight: prevViewportHeight,
              lineHeight,
            })
          : null);
      fallbackUserScrollingRef.current = false;
      fallbackPendingUserScrollRef.current = null;
      fallbackTentativeReflowRef.current = null;
      const shouldAdvanceEpoch = advanceEpoch || expectsRelayout;
      if (shouldAdvanceEpoch) {
        fallbackEpochStartContentHeightRef.current = prevContentHeight;
        fallbackEpochStartContentHeightEpochRef.current =
          fallbackContentHeightEpochRef.current;
        fallbackEpochExpectsRelayoutRef.current = expectsRelayout;
        fallbackLayoutEpochRef.current += 1;
        fallbackPendingContentSizesRef.current = null;
        fallbackSettledEpochRef.current = 0;
        clearFallbackSettleTimer();
        fallbackMeasureRequestedRef.current.clear();
      }
      if (fallbackRestoredRef.current && anchor !== null) {
        fallbackCurrentAnchorRef.current = anchor;
        fallbackPendingReflowRef.current = {
          anchor,
          targetEpoch: fallbackLayoutEpochRef.current,
          waitForLayoutSignal: shouldAdvanceEpoch,
        };
      }
    },
    [
      blocks,
      clearFallbackSettleTimer,
      getConsistentFallbackLayouts,
      lineHeight,
      plainText.length,
    ],
  );

  const applyFallbackScrollPosition = useCallback(() => {
    const viewportHeight = fallbackViewportHeightRef.current;
    const contentHeight = fallbackContentHeightRef.current;
    if (viewportHeight <= 0 || contentHeight <= 0) {
      return;
    }
    const {
      blockLayouts: activeBlockLayouts,
      mediaLayouts: activeMediaLayouts,
    } = getConsistentFallbackLayouts(contentHeight, false);
    const {
      blockLayouts: confirmedBlockLayouts,
      mediaLayouts: confirmedMediaLayouts,
    } = getConsistentFallbackLayouts(contentHeight, false, false);
    const emitFallbackViewportProgressIfConfirmed = (targetY: number) => {
      const hasActiveSettledLegacyJump =
        fallbackSettledLegacyJumpRef.current !== null &&
        fallbackSettledLegacyJumpRef.current.epoch ===
          fallbackLayoutEpochRef.current &&
        scrollRequest !== null &&
        fallbackSettledLegacyJumpRef.current.requestId ===
          scrollRequest.requestId;
      const hasActiveSettledInitialLegacy =
        fallbackSettledInitialLegacyRef.current !== null &&
        fallbackSettledInitialLegacyRef.current.epoch ===
          fallbackLayoutEpochRef.current &&
        fallbackSettledInitialLegacyRef.current.shouldScrollViewport &&
        !fallbackUserDraggedInSessionRef.current;
      if (
        !fallbackRestoredRef.current ||
        fallbackUserScrollingRef.current ||
        fallbackPendingReflowRef.current !== null ||
        fallbackTentativeReflowRef.current !== null ||
        fallbackPendingLegacyJumpSettleRef.current !== null ||
        hasActiveSettledLegacyJump ||
        hasActiveSettledInitialLegacy ||
        fallbackContentHeightEpochRef.current <
          fallbackLayoutEpochRef.current ||
        (initialProgressUnit === "scroll" &&
          initialProgress > 0 &&
          !fallbackLegacySavedRebasedRef.current)
      ) {
        return;
      }
      const nextMaxScroll = Math.max(0, contentHeight - viewportHeight);
      if (
        nextMaxScroll > 1 &&
        !isFallbackScrollYMeasured({
          scrollY: targetY,
          plainTextLength: plainText.length,
          blocks,
          blockLayouts: confirmedBlockLayouts,
          contentHeight,
          viewportHeight,
        })
      ) {
        return;
      }
      const activeAnchor = fallbackCurrentAnchorRef.current;
      const measured =
        activeAnchor !== null &&
        (activeAnchor.kind === "utf16" || activeAnchor.kind === "media") &&
        activeAnchor.pinnedProgress !== undefined
          ? resolvePinnedFallbackProgress({
              targetY,
              contentHeight,
              viewportHeight,
              pinnedProgress: activeAnchor.pinnedProgress,
            })
          : resolveFallbackProgressFromScrollY({
              scrollY: targetY,
              plainTextLength: plainText.length,
              blocks,
              blockLayouts: confirmedBlockLayouts,
              contentHeight,
              viewportHeight,
              lineHeight,
            });
      const prev = fallbackLastViewportProgressRef.current;
      if (
        prev === null ||
        Math.abs(measured.progress - prev.progress) > 0.000001 ||
        measured.scrollable !== prev.scrollable
      ) {
        fallbackLastViewportProgressRef.current = measured;
        onViewportProgressChange?.(measured);
      }
    };
    const reconcilePostReflowAnchor = (): number | null => {
      const anchor = fallbackCurrentAnchorRef.current;
      if (anchor === null) {
        return null;
      }
      const maxScroll = Math.max(0, contentHeight - viewportHeight);
      let nextAnchorY: number | null = null;
      if (anchor.kind === "media") {
        const mediaLayout = confirmedMediaLayouts.get(anchor.slotId);
        if (mediaLayout !== undefined) {
          nextAnchorY = Math.max(
            0,
            Math.min(
              maxScroll,
              mediaLayout.y + anchor.fraction * mediaLayout.height,
            ),
          );
        }
      } else if (anchor.kind === "utf16") {
        if (plainText.length > 0 && blocks.length > 0) {
          const resolvedAnchor = resolveFallbackScrollTargetY({
            offset: anchor.offset,
            plainTextLength: plainText.length,
            blocks,
            blockLayouts: confirmedBlockLayouts,
            contentHeight,
            viewportHeight,
            lineHeight,
          });
          if (resolvedAnchor !== null && resolvedAnchor.exact) {
            nextAnchorY = resolvedAnchor.targetY;
          }
        }
      } else {
        nextAnchorY =
          anchor.scrollY !== undefined &&
          anchor.contentHeight !== undefined &&
          Math.abs(contentHeight - anchor.contentHeight) <= 1
            ? Math.max(0, Math.min(maxScroll, anchor.scrollY))
            : maxScroll * Math.max(0, Math.min(1, anchor.fraction));
      }
      if (
        nextAnchorY !== null &&
        Math.abs(nextAnchorY - fallbackLastScrollYRef.current) > 0.5
      ) {
        fallbackScrollRef.current?.scrollTo({
          y: nextAnchorY,
          animated: false,
        });
        fallbackLastScrollYRef.current = nextAnchorY;
      }
      return nextAnchorY;
    };
    if (
      fallbackPendingLegacyJumpSettleRef.current !== null &&
      scrollRequest !== null &&
      scrollRequest.requestId !==
        fallbackPendingLegacyJumpSettleRef.current.requestId
    ) {
      fallbackPendingLegacyJumpSettleRef.current = null;
    }
    if (
      fallbackSettledLegacyJumpRef.current !== null &&
      (scrollRequest === null ||
        scrollRequest.requestId !==
          fallbackSettledLegacyJumpRef.current.requestId)
    ) {
      fallbackSettledLegacyJumpRef.current = null;
    }
    if (
      fallbackSettledOffsetJumpRef.current !== null &&
      (scrollRequest === null ||
        scrollRequest.requestId !==
          fallbackSettledOffsetJumpRef.current.requestId)
    ) {
      fallbackSettledOffsetJumpRef.current = null;
    }
    const legacyBaselineFraction =
      legacySavedProgress !== undefined && legacySavedProgress > 0
        ? legacySavedProgress
        : initialProgressUnit === "scroll" && initialProgress > 0
          ? initialProgress
          : null;
    const areDetachedMediaMeasuredAtScrollY = (scrollY: number): boolean => {
      if (detachedMediaByBlockIndex.size === 0) {
        return true;
      }
      const maxScroll = Math.max(0, contentHeight - viewportHeight);
      if (maxScroll <= 1) {
        return true;
      }
      const safeY = Math.max(0, Math.min(maxScroll, scrollY));
      if (safeY <= 1 || safeY >= maxScroll - 2) {
        return true;
      }
      let gapAfterBlockIndex = blocks.length - 1;
      for (let i = 0; i < blocks.length; i += 1) {
        const block = blocks[i];
        if (block === undefined) continue;
        const layout = confirmedBlockLayouts.get(block.id);
        if (layout === undefined) continue;
        if (layout.y + layout.height <= safeY + 1) {
          continue;
        }
        if (layout.y <= safeY + 1) {
          return true;
        }
        gapAfterBlockIndex = i - 1;
        break;
      }
      const gapMedia = detachedMediaByBlockIndex.get(gapAfterBlockIndex);
      if (gapMedia === undefined || gapMedia.length === 0) {
        return true;
      }
      return gapMedia.every((item) => confirmedMediaLayouts.has(item.id));
    };
    const isLegacyJumpPending =
      scrollRequest !== null &&
      scrollRequest.progress !== undefined &&
      scrollRequest.progressUnit === "scroll" &&
      !fallbackUserScrollingRef.current &&
      (fallbackHandledExactRequestIdRef.current !== scrollRequest.requestId ||
        fallbackPendingLegacyJumpSettleRef.current?.requestId ===
          scrollRequest.requestId);
    if (
      !isLegacyJumpPending &&
      !fallbackLegacySavedRebasedRef.current &&
      legacyBaselineFraction !== null
    ) {
      if (
        fallbackContentHeightEpochRef.current < fallbackLayoutEpochRef.current
      ) {
        confirmFallbackContentHeight();
      } else {
        const legacyMaxScroll = Math.max(0, contentHeight - viewportHeight);
        const legacyTargetY =
          legacyMaxScroll * Math.max(0, Math.min(1, legacyBaselineFraction));
        if (legacyMaxScroll <= 1) {
          const prev = fallbackLastViewportProgressRef.current;
          if (prev === null || prev.scrollable !== false) {
            fallbackLastViewportProgressRef.current = {
              progress: 0,
              scrollable: false,
            };
            onInitialProgressSettled?.({ progress: 0, scrollable: false });
          }
        } else if (
          isFallbackScrollYMeasured({
            scrollY: legacyTargetY,
            plainTextLength: plainText.length,
            blocks,
            blockLayouts: confirmedBlockLayouts,
            contentHeight,
            viewportHeight,
          }) &&
          areDetachedMediaMeasuredAtScrollY(legacyTargetY)
        ) {
          fallbackLegacySavedRebasedRef.current = true;
          const settledInitial = resolveFallbackProgressFromScrollY({
            scrollY: legacyTargetY,
            plainTextLength: plainText.length,
            blocks,
            blockLayouts: confirmedBlockLayouts,
            contentHeight,
            viewportHeight,
            lineHeight,
          });
          const legacySettledAnchor =
            legacyBaselineFraction >= 0.999999
              ? ({ kind: "fraction", fraction: 1 } as const)
              : resolveFallbackAnchorFromScrollY({
                  scrollY: legacyTargetY,
                  plainTextLength: plainText.length,
                  blocks,
                  blockLayouts: confirmedBlockLayouts,
                  mediaLayouts: confirmedMediaLayouts,
                  contentHeight,
                  viewportHeight,
                  lineHeight,
                });
          if (
            fallbackRestoredRef.current &&
            scrollRequest === null &&
            legacySavedProgress === undefined &&
            !fallbackUserScrollingRef.current &&
            !fallbackUserDraggedInSessionRef.current
          ) {
            if (
              Math.abs(legacyTargetY - fallbackLastScrollYRef.current) > 0.5
            ) {
              fallbackScrollRef.current?.scrollTo({
                y: legacyTargetY,
                animated: false,
              });
              fallbackLastScrollYRef.current = legacyTargetY;
            }
            fallbackCurrentAnchorRef.current =
              (legacySettledAnchor.kind === "utf16" ||
                legacySettledAnchor.kind === "media") &&
              settledInitial.scrollable &&
              settledInitial.progress > 0.000001 &&
              settledInitial.progress < 0.999999
                ? {
                    ...legacySettledAnchor,
                    pinnedProgress: settledInitial.progress,
                  }
                : legacySettledAnchor;
          }
          fallbackLastViewportProgressRef.current = settledInitial;
          if (fallbackLayoutEpochRef.current > 0) {
            fallbackSettledInitialLegacyRef.current = {
              epoch: fallbackLayoutEpochRef.current,
              fraction: legacyBaselineFraction,
              contentHeight,
              targetY: legacyTargetY,
              settledProgress: settledInitial.progress,
              shouldScrollViewport:
                scrollRequest === null &&
                !fallbackUserScrollingRef.current &&
                !fallbackUserDraggedInSessionRef.current,
            };
          }
          onInitialProgressSettled?.({
            ...settledInitial,
            ...(legacySettledAnchor.kind === "media" &&
            settledInitial.scrollable
              ? {
                  mediaAnchor: {
                    slotId: legacySettledAnchor.slotId,
                    fraction: legacySettledAnchor.fraction,
                  },
                }
              : {}),
          });
        } else {
          confirmFallbackScrollY(legacyTargetY);
        }
      }
    } else if (
      !isLegacyJumpPending &&
      fallbackLegacySavedRebasedRef.current &&
      fallbackSettledInitialLegacyRef.current !== null &&
      fallbackSettledInitialLegacyRef.current.epoch ===
        fallbackLayoutEpochRef.current
    ) {
      const settledInitial = fallbackSettledInitialLegacyRef.current;
      if (
        fallbackContentHeightEpochRef.current < fallbackLayoutEpochRef.current
      ) {
        confirmFallbackContentHeight();
      } else {
        const legacyMaxScroll = Math.max(0, contentHeight - viewportHeight);
        const nextLegacyTargetY =
          legacyMaxScroll * Math.max(0, Math.min(1, settledInitial.fraction));
        const geometryChanged =
          Math.abs(contentHeight - settledInitial.contentHeight) > 0.5 ||
          Math.abs(nextLegacyTargetY - settledInitial.targetY) > 0.5;
        if (
          geometryChanged &&
          settledInitial.shouldScrollViewport &&
          scrollRequest === null &&
          !fallbackUserScrollingRef.current &&
          !fallbackUserDraggedInSessionRef.current
        ) {
          fallbackScrollRef.current?.scrollTo({
            y: nextLegacyTargetY,
            animated: false,
          });
          fallbackLastScrollYRef.current = nextLegacyTargetY;
        }
        if (
          isFallbackScrollYMeasured({
            scrollY: nextLegacyTargetY,
            plainTextLength: plainText.length,
            blocks,
            blockLayouts: confirmedBlockLayouts,
            contentHeight,
            viewportHeight,
          })
        ) {
          const reconciledInitial = resolveFallbackProgressFromScrollY({
            scrollY: nextLegacyTargetY,
            plainTextLength: plainText.length,
            blocks,
            blockLayouts: confirmedBlockLayouts,
            contentHeight,
            viewportHeight,
            lineHeight,
          });
          if (
            geometryChanged ||
            Math.abs(
              reconciledInitial.progress - settledInitial.settledProgress,
            ) > 0.000001
          ) {
            if (
              settledInitial.shouldScrollViewport &&
              scrollRequest === null &&
              !fallbackUserScrollingRef.current &&
              !fallbackUserDraggedInSessionRef.current
            ) {
              fallbackCurrentAnchorRef.current =
                resolveFallbackAnchorFromScrollY({
                  scrollY: nextLegacyTargetY,
                  plainTextLength: plainText.length,
                  blocks,
                  blockLayouts: confirmedBlockLayouts,
                  mediaLayouts: confirmedMediaLayouts,
                  contentHeight,
                  viewportHeight,
                  lineHeight,
                });
            }
            fallbackSettledInitialLegacyRef.current = {
              ...settledInitial,
              contentHeight,
              targetY: nextLegacyTargetY,
              settledProgress: reconciledInitial.progress,
            };
            onInitialProgressSettled?.(reconciledInitial);
          }
        } else if (geometryChanged) {
          fallbackSettledInitialLegacyRef.current = {
            ...settledInitial,
            contentHeight,
            targetY: nextLegacyTargetY,
          };
          confirmFallbackScrollY(nextLegacyTargetY);
        }
      }
    }
    const pendingUserScroll = fallbackPendingUserScrollRef.current;
    if (
      fallbackUserScrollingRef.current &&
      pendingUserScroll !== null &&
      isFallbackScrollYMeasured({
        scrollY: pendingUserScroll.scrollY,
        plainTextLength: plainText.length,
        blocks,
        blockLayouts: confirmedBlockLayouts,
        contentHeight: pendingUserScroll.contentHeight,
        viewportHeight: pendingUserScroll.viewportHeight,
      })
    ) {
      fallbackPendingUserScrollRef.current = null;
      fallbackCurrentAnchorRef.current = resolveFallbackAnchorFromScrollY({
        scrollY: pendingUserScroll.scrollY,
        plainTextLength: plainText.length,
        blocks,
        blockLayouts: confirmedBlockLayouts,
        mediaLayouts: confirmedMediaLayouts,
        contentHeight: pendingUserScroll.contentHeight,
        viewportHeight: pendingUserScroll.viewportHeight,
        lineHeight,
      });
      const measuredPending = resolveFallbackProgressFromScrollY({
        scrollY: pendingUserScroll.scrollY,
        plainTextLength: plainText.length,
        blocks,
        blockLayouts: confirmedBlockLayouts,
        contentHeight: pendingUserScroll.contentHeight,
        viewportHeight: pendingUserScroll.viewportHeight,
        lineHeight,
      });
      onScrollProgress(measuredPending.progress, {
        direction: pendingUserScroll.direction,
        scrollable: measuredPending.scrollable,
      });
    } else if (fallbackUserScrollingRef.current && pendingUserScroll !== null) {
      confirmFallbackScrollY(pendingUserScroll.scrollY);
    }
    const hasUnhandledScrollRequest =
      scrollRequest !== null &&
      fallbackHandledExactRequestIdRef.current !== scrollRequest.requestId;
    if (hasUnhandledScrollRequest) {
      fallbackPendingReflowRef.current = null;
      fallbackTentativeReflowRef.current = null;
    }
    const tentativeReflow = fallbackTentativeReflowRef.current;
    if (
      !hasUnhandledScrollRequest &&
      !fallbackUserScrollingRef.current &&
      fallbackPendingReflowRef.current === null &&
      tentativeReflow !== null &&
      tentativeReflow.targetEpoch === fallbackLayoutEpochRef.current
    ) {
      const maxScroll = Math.max(0, contentHeight - viewportHeight);
      let confirmedTargetY: number | null = null;
      if (tentativeReflow.anchor.kind === "media") {
        const mediaLayout = confirmedMediaLayouts.get(
          tentativeReflow.anchor.slotId,
        );
        if (mediaLayout !== undefined) {
          confirmedTargetY = Math.max(
            0,
            Math.min(
              maxScroll,
              mediaLayout.y +
                tentativeReflow.anchor.fraction * mediaLayout.height,
            ),
          );
        }
      } else if (
        tentativeReflow.anchor.kind === "utf16" &&
        plainText.length > 0 &&
        blocks.length > 0
      ) {
        const resolved = resolveFallbackScrollTargetY({
          offset: tentativeReflow.anchor.offset,
          plainTextLength: plainText.length,
          blocks,
          blockLayouts: confirmedBlockLayouts,
          contentHeight,
          viewportHeight,
          lineHeight,
        });
        if (resolved !== null && resolved.exact) {
          confirmedTargetY = resolved.targetY;
        }
      }
      if (confirmedTargetY !== null) {
        fallbackTentativeReflowRef.current = null;
        if (Math.abs(confirmedTargetY - fallbackLastScrollYRef.current) > 0.5) {
          fallbackScrollRef.current?.scrollTo({
            y: confirmedTargetY,
            animated: false,
          });
          fallbackLastScrollYRef.current = confirmedTargetY;
          if (fallbackPendingLegacyJumpSettleRef.current !== null) {
            fallbackPendingLegacyJumpSettleRef.current = {
              requestId: fallbackPendingLegacyJumpSettleRef.current.requestId,
              targetY: confirmedTargetY,
            };
          }
        }
      }
    }
    const pendingReflow = fallbackPendingReflowRef.current;
    if (!hasUnhandledScrollRequest && pendingReflow !== null) {
      const maxScroll = Math.max(0, contentHeight - viewportHeight);
      const reflowLayouts = getConsistentFallbackLayouts(
        contentHeight,
        pendingReflow.waitForLayoutSignal,
      );
      let targetY: number | null = null;
      let reflowConfirmed = fallbackLayoutEpochRef.current <= 0;
      if (pendingReflow.anchor.kind === "media") {
        const mediaLayout = reflowLayouts.mediaLayouts.get(
          pendingReflow.anchor.slotId,
        );
        if (mediaLayout === undefined) {
          confirmFallbackAnchor(pendingReflow.anchor);
          return;
        }
        reflowConfirmed =
          reflowConfirmed ||
          confirmedMediaLayouts.has(pendingReflow.anchor.slotId);
        const rawMediaY =
          mediaLayout.y + pendingReflow.anchor.fraction * mediaLayout.height;
        targetY = Math.max(0, Math.min(maxScroll, rawMediaY));
      } else if (
        pendingReflow.anchor.kind === "utf16" &&
        plainText.length > 0 &&
        blocks.length > 0
      ) {
        const resolved = resolveFallbackScrollTargetY({
          offset: pendingReflow.anchor.offset,
          plainTextLength: plainText.length,
          blocks,
          blockLayouts: reflowLayouts.blockLayouts,
          contentHeight,
          viewportHeight,
          lineHeight,
        });
        if (resolved === null || !resolved.exact) {
          confirmFallbackAnchor(pendingReflow.anchor);
          return;
        }
        const confirmedResolved = resolveFallbackScrollTargetY({
          offset: pendingReflow.anchor.offset,
          plainTextLength: plainText.length,
          blocks,
          blockLayouts: confirmedBlockLayouts,
          contentHeight,
          viewportHeight,
          lineHeight,
        });
        reflowConfirmed =
          reflowConfirmed ||
          (confirmedResolved !== null && confirmedResolved.exact);
        targetY = resolved.targetY;
      } else if (
        fallbackContentHeightEpochRef.current >= pendingReflow.targetEpoch
      ) {
        reflowConfirmed = true;
        if (
          pendingReflow.anchor.kind === "fraction" &&
          pendingReflow.anchor.scrollY !== undefined &&
          pendingReflow.anchor.contentHeight !== undefined &&
          Math.abs(contentHeight - pendingReflow.anchor.contentHeight) <= 1
        ) {
          targetY = Math.max(
            0,
            Math.min(maxScroll, pendingReflow.anchor.scrollY),
          );
        } else {
          const fraction =
            pendingReflow.anchor.kind === "fraction"
              ? pendingReflow.anchor.fraction
              : plainText.length > 0
                ? Math.max(
                    0,
                    Math.min(1, pendingReflow.anchor.offset / plainText.length),
                  )
                : 0;
          targetY = maxScroll * fraction;
        }
      } else {
        confirmFallbackContentHeight();
        return;
      }
      fallbackScrollRef.current?.scrollTo({
        y: targetY,
        animated: false,
      });
      fallbackLastScrollYRef.current = targetY;
      if (fallbackPendingLegacyJumpSettleRef.current !== null) {
        fallbackPendingLegacyJumpSettleRef.current = {
          requestId: fallbackPendingLegacyJumpSettleRef.current.requestId,
          targetY,
        };
      }
      fallbackUserScrollingRef.current = false;
      if (
        fallbackContentHeightEpochRef.current >= pendingReflow.targetEpoch ||
        targetY < maxScroll - 1
      ) {
        fallbackPendingReflowRef.current = null;
        fallbackTentativeReflowRef.current = reflowConfirmed
          ? null
          : {
              anchor: pendingReflow.anchor,
              targetEpoch: pendingReflow.targetEpoch,
            };
      } else {
        confirmFallbackContentHeight();
      }
      if (
        fallbackPendingReflowRef.current === null &&
        reflowConfirmed &&
        fallbackSettledOffsetJumpRef.current === null
      ) {
        emitFallbackViewportProgressIfConfirmed(targetY);
      }
      if (
        fallbackPendingReflowRef.current !== null ||
        (fallbackPendingLegacyJumpSettleRef.current === null &&
          fallbackSettledOffsetJumpRef.current === null)
      ) {
        return;
      }
    }
    if (scrollRequest !== null) {
      if (
        fallbackHandledExactRequestIdRef.current === scrollRequest.requestId
      ) {
        const pendingLegacyJump = fallbackPendingLegacyJumpSettleRef.current;
        if (
          pendingLegacyJump !== null &&
          pendingLegacyJump.requestId === scrollRequest.requestId &&
          !fallbackUserScrollingRef.current
        ) {
          if (
            fallbackContentHeightEpochRef.current <
            fallbackLayoutEpochRef.current
          ) {
            confirmFallbackContentHeight();
          } else if (
            isFallbackScrollYMeasured({
              scrollY: pendingLegacyJump.targetY,
              plainTextLength: plainText.length,
              blocks,
              blockLayouts: confirmedBlockLayouts,
              contentHeight,
              viewportHeight,
            })
          ) {
            fallbackPendingLegacyJumpSettleRef.current = null;
            fallbackLegacySavedRebasedRef.current = true;
            fallbackCurrentAnchorRef.current = resolveFallbackAnchorFromScrollY(
              {
                scrollY: pendingLegacyJump.targetY,
                plainTextLength: plainText.length,
                blocks,
                blockLayouts: confirmedBlockLayouts,
                mediaLayouts: confirmedMediaLayouts,
                contentHeight,
                viewportHeight,
                lineHeight,
              },
            );
            const settled = resolveFallbackProgressFromScrollY({
              scrollY: pendingLegacyJump.targetY,
              plainTextLength: plainText.length,
              blocks,
              blockLayouts: confirmedBlockLayouts,
              contentHeight,
              viewportHeight,
              lineHeight,
            });
            if (
              fallbackLayoutEpochRef.current > 0 &&
              scrollRequest.progress !== undefined &&
              scrollRequest.progressUnit === "scroll"
            ) {
              fallbackSettledLegacyJumpRef.current = {
                requestId: pendingLegacyJump.requestId,
                epoch: fallbackLayoutEpochRef.current,
                progress: scrollRequest.progress,
                contentHeight,
                targetY: pendingLegacyJump.targetY,
                settledProgress: settled.progress,
              };
            }
            onScrollJumpSettled?.({
              requestId: pendingLegacyJump.requestId,
              progress: settled.progress,
              scrollable: settled.scrollable,
            });
          } else {
            confirmFallbackScrollY(pendingLegacyJump.targetY);
          }
        } else if (
          fallbackSettledLegacyJumpRef.current !== null &&
          fallbackSettledLegacyJumpRef.current.requestId ===
            scrollRequest.requestId &&
          fallbackSettledLegacyJumpRef.current.epoch ===
            fallbackLayoutEpochRef.current &&
          !fallbackUserScrollingRef.current
        ) {
          const settledLegacy = fallbackSettledLegacyJumpRef.current;
          if (
            fallbackContentHeightEpochRef.current <
            fallbackLayoutEpochRef.current
          ) {
            confirmFallbackContentHeight();
          } else {
            const nextMaxScroll = Math.max(0, contentHeight - viewportHeight);
            const nextTargetY =
              nextMaxScroll * Math.max(0, Math.min(1, settledLegacy.progress));
            const geometryChanged =
              Math.abs(contentHeight - settledLegacy.contentHeight) > 0.5 ||
              Math.abs(nextTargetY - settledLegacy.targetY) > 0.5;
            if (geometryChanged) {
              fallbackScrollRef.current?.scrollTo({
                y: nextTargetY,
                animated: false,
              });
              fallbackLastScrollYRef.current = nextTargetY;
            }
            if (
              !isFallbackScrollYMeasured({
                scrollY: nextTargetY,
                plainTextLength: plainText.length,
                blocks,
                blockLayouts: confirmedBlockLayouts,
                contentHeight,
                viewportHeight,
              })
            ) {
              if (geometryChanged) {
                fallbackPendingLegacyJumpSettleRef.current = {
                  requestId: settledLegacy.requestId,
                  targetY: nextTargetY,
                };
                fallbackSettledLegacyJumpRef.current = {
                  ...settledLegacy,
                  contentHeight,
                  targetY: nextTargetY,
                };
                confirmFallbackScrollY(nextTargetY);
              }
            } else {
              const reconciled = resolveFallbackProgressFromScrollY({
                scrollY: nextTargetY,
                plainTextLength: plainText.length,
                blocks,
                blockLayouts: confirmedBlockLayouts,
                contentHeight,
                viewportHeight,
                lineHeight,
              });
              if (
                geometryChanged ||
                Math.abs(reconciled.progress - settledLegacy.settledProgress) >
                  0.000001
              ) {
                fallbackCurrentAnchorRef.current =
                  resolveFallbackAnchorFromScrollY({
                    scrollY: nextTargetY,
                    plainTextLength: plainText.length,
                    blocks,
                    blockLayouts: confirmedBlockLayouts,
                    mediaLayouts: confirmedMediaLayouts,
                    contentHeight,
                    viewportHeight,
                    lineHeight,
                  });
                fallbackSettledLegacyJumpRef.current = {
                  ...settledLegacy,
                  contentHeight,
                  targetY: nextTargetY,
                  settledProgress: reconciled.progress,
                };
                onScrollJumpSettled?.({
                  requestId: settledLegacy.requestId,
                  progress: reconciled.progress,
                  scrollable: reconciled.scrollable,
                });
              }
            }
          }
        } else if (
          !fallbackUserScrollingRef.current &&
          fallbackTentativeReflowRef.current === null &&
          fallbackPendingReflowRef.current === null &&
          (fallbackLayoutEpochRef.current > 0 ||
            fallbackSettledOffsetJumpRef.current?.requestId ===
              scrollRequest.requestId)
        ) {
          if (
            fallbackContentHeightEpochRef.current <
            fallbackLayoutEpochRef.current
          ) {
            confirmFallbackContentHeight();
          } else {
            const nextAnchorY = reconcilePostReflowAnchor();
            const settledOffset = fallbackSettledOffsetJumpRef.current;
            if (
              settledOffset !== null &&
              settledOffset.requestId === scrollRequest.requestId &&
              nextAnchorY !== null &&
              isFallbackScrollYMeasured({
                scrollY: nextAnchorY,
                plainTextLength: plainText.length,
                blocks,
                blockLayouts: confirmedBlockLayouts,
                contentHeight,
                viewportHeight,
              })
            ) {
              const reconciledOffset = resolveFallbackProgressFromScrollY({
                scrollY: nextAnchorY,
                plainTextLength: plainText.length,
                blocks,
                blockLayouts: confirmedBlockLayouts,
                contentHeight,
                viewportHeight,
                lineHeight,
              });
              if (
                Math.abs(
                  reconciledOffset.progress - settledOffset.settledProgress,
                ) > 0.000001 ||
                reconciledOffset.scrollable !== settledOffset.scrollable
              ) {
                fallbackSettledOffsetJumpRef.current = {
                  requestId: settledOffset.requestId,
                  settledProgress: reconciledOffset.progress,
                  scrollable: reconciledOffset.scrollable,
                };
                fallbackLastViewportProgressRef.current = reconciledOffset;
                onScrollJumpSettled?.({
                  requestId: settledOffset.requestId,
                  progress: reconciledOffset.progress,
                  scrollable: reconciledOffset.scrollable,
                });
              }
            } else if (settledOffset === null && nextAnchorY !== null) {
              emitFallbackViewportProgressIfConfirmed(nextAnchorY);
            }
          }
        }
        return;
      }
      if (scrollRequest.progress !== undefined) {
        if (
          scrollRequest.progressUnit === "scroll" &&
          fallbackContentHeightEpochRef.current < fallbackLayoutEpochRef.current
        ) {
          confirmFallbackContentHeight();
          return;
        }
        if (
          scrollRequest.progress >= 0.999999 &&
          fallbackLayoutEpochRef.current > 0 &&
          fallbackContentHeightEpochRef.current < fallbackLayoutEpochRef.current
        ) {
          if (
            fallbackHandledProportionalRequestIdRef.current ===
              scrollRequest.requestId &&
            fallbackUserScrollingRef.current
          ) {
            return;
          }
          fallbackHandledProportionalRequestIdRef.current =
            scrollRequest.requestId;
          fallbackRestoredRef.current = true;
          fallbackInitialProportionalDoneRef.current = false;
          fallbackPendingUserScrollRef.current = null;
          fallbackUserScrollingRef.current = false;
          fallbackCurrentAnchorRef.current = { kind: "fraction", fraction: 1 };
          confirmFallbackContentHeight();
          return;
        }
        const maxScroll = Math.max(0, contentHeight - viewportHeight);
        const clamped = Math.max(0, Math.min(1, scrollRequest.progress));
        let targetY = maxScroll * clamped;
        let exact = true;
        const requestedMediaAnchor =
          scrollRequest.mediaAnchor !== undefined && clamped < 0.999999
            ? scrollRequest.mediaAnchor
            : undefined;
        const requestedMediaLayout =
          requestedMediaAnchor !== undefined
            ? (activeMediaLayouts.get(requestedMediaAnchor.slotId) ??
              confirmedMediaLayouts.get(requestedMediaAnchor.slotId))
            : undefined;
        const usedRequestedMediaAnchor =
          requestedMediaAnchor !== undefined &&
          requestedMediaLayout !== undefined;
        if (usedRequestedMediaAnchor) {
          const safeFraction = Math.max(
            0,
            Math.min(1, requestedMediaAnchor.fraction),
          );
          targetY = Math.max(
            0,
            Math.min(
              maxScroll,
              requestedMediaLayout.y +
                safeFraction * requestedMediaLayout.height,
            ),
          );
          exact = true;
        } else if (clamped <= 0.000001) {
          targetY = 0;
        } else if (clamped >= 0.999999) {
          targetY = maxScroll;
        } else if (
          scrollRequest.progressUnit !== "scroll" &&
          plainText.length > 0
        ) {
          const offsetTarget = resolveFallbackScrollTargetY({
            offset: Math.round(clamped * plainText.length),
            plainTextLength: plainText.length,
            blocks,
            blockLayouts: activeBlockLayouts,
            contentHeight,
            viewportHeight,
            lineHeight,
          });
          if (offsetTarget === null) {
            return;
          }
          targetY = offsetTarget.targetY;
          exact = offsetTarget.exact;
        }
        const targetOffset =
          !usedRequestedMediaAnchor &&
          scrollRequest.progressUnit !== "scroll" &&
          clamped > 0.000001 &&
          clamped < 0.999999 &&
          plainText.length > 0 &&
          blocks.length > 0
            ? Math.round(clamped * plainText.length)
            : null;
        const targetBlockForClamp =
          targetOffset !== null
            ? findFallbackBlockForOffset(blocks, plainText.length, targetOffset)
            : undefined;
        const targetBlockLayoutForClamp =
          targetBlockForClamp !== undefined
            ? activeBlockLayouts.get(targetBlockForClamp.id)
            : undefined;
        const targetContradictsHeight =
          targetBlockLayoutForClamp !== undefined &&
          targetBlockLayoutForClamp.y + targetBlockLayoutForClamp.height >
            contentHeight + 0.5;
        const targetClampedToMaxScroll =
          (targetY > 0.5 ||
            (targetBlockLayoutForClamp !== undefined &&
              targetBlockLayoutForClamp.y > 0.5)) &&
          targetY >= maxScroll - 1;
        const waitingForContentHeight =
          exact &&
          targetOffset !== null &&
          (targetContradictsHeight ||
            (fallbackLayoutEpochRef.current > 0 &&
              fallbackContentHeightEpochRef.current <
                fallbackLayoutEpochRef.current &&
              targetClampedToMaxScroll));
        if (waitingForContentHeight) {
          if (
            fallbackHandledProportionalRequestIdRef.current ===
              scrollRequest.requestId &&
            fallbackUserScrollingRef.current
          ) {
            return;
          }
          fallbackHandledProportionalRequestIdRef.current =
            scrollRequest.requestId;
          fallbackRestoredRef.current = true;
          fallbackInitialProportionalDoneRef.current = false;
          fallbackPendingUserScrollRef.current = null;
          fallbackUserScrollingRef.current = false;
          fallbackCurrentAnchorRef.current = {
            kind: "utf16",
            offset: targetOffset,
            pinnedProgress: clamped,
          };
          confirmFallbackContentHeight();
          return;
        }
        if (
          !exact &&
          (fallbackHandledProportionalRequestIdRef.current ===
            scrollRequest.requestId ||
            fallbackUserScrollingRef.current)
        ) {
          if (!fallbackUserScrollingRef.current && targetOffset !== null) {
            confirmFallbackTargetOffset(targetOffset);
          }
          return;
        }
        if (
          exact &&
          fallbackHandledProportionalRequestIdRef.current ===
            scrollRequest.requestId &&
          fallbackUserScrollingRef.current
        ) {
          return;
        }
        if (!exact && fallbackLayoutEpochRef.current > 0) {
          fallbackHandledProportionalRequestIdRef.current =
            scrollRequest.requestId;
          fallbackRestoredRef.current = true;
          fallbackInitialProportionalDoneRef.current = false;
          fallbackPendingUserScrollRef.current = null;
          fallbackUserScrollingRef.current = false;
          if (targetOffset !== null) {
            fallbackCurrentAnchorRef.current = {
              kind: "utf16",
              offset: targetOffset,
              pinnedProgress: clamped,
            };
            confirmFallbackTargetOffset(targetOffset);
          }
          return;
        }
        fallbackScrollRef.current?.scrollTo({
          y: targetY,
          animated: false,
        });
        fallbackLastScrollYRef.current = targetY;
        fallbackRestoredRef.current = true;
        fallbackInitialProportionalDoneRef.current = false;
        fallbackPendingUserScrollRef.current = null;
        fallbackUserScrollingRef.current = false;
        const nextJumpAnchor: FallbackReflowAnchor = usedRequestedMediaAnchor
          ? {
              kind: "media",
              slotId: requestedMediaAnchor.slotId,
              fraction: Math.max(0, Math.min(1, requestedMediaAnchor.fraction)),
              ...(clamped > 0.000001 && clamped < 0.999999
                ? { pinnedProgress: clamped }
                : {}),
            }
          : scrollRequest.progressUnit !== "scroll" &&
              clamped > 0.000001 &&
              clamped < 0.999999 &&
              plainText.length > 0 &&
              blocks.length > 0
            ? {
                kind: "utf16",
                offset: Math.round(clamped * plainText.length),
                pinnedProgress: clamped,
              }
            : clamped >= 0.999999
              ? { kind: "fraction", fraction: 1 }
              : resolveFallbackAnchorFromScrollY({
                  scrollY: targetY,
                  plainTextLength: plainText.length,
                  blocks,
                  blockLayouts: confirmedBlockLayouts,
                  mediaLayouts: confirmedMediaLayouts,
                  contentHeight,
                  viewportHeight,
                  lineHeight,
                });
        fallbackCurrentAnchorRef.current = nextJumpAnchor;
        if (exact) {
          fallbackHandledExactRequestIdRef.current = scrollRequest.requestId;
          if (
            !usedRequestedMediaAnchor &&
            fallbackLayoutEpochRef.current > 0 &&
            scrollRequest.progressUnit !== "scroll" &&
            clamped > 0.000001 &&
            clamped < 0.999999 &&
            plainText.length > 0
          ) {
            const targetOffset = Math.round(clamped * plainText.length);
            const confirmedTarget = resolveFallbackScrollTargetY({
              offset: targetOffset,
              plainTextLength: plainText.length,
              blocks,
              blockLayouts: confirmedBlockLayouts,
              contentHeight,
              viewportHeight,
              lineHeight,
            });
            if (confirmedTarget === null || !confirmedTarget.exact) {
              fallbackTentativeReflowRef.current = {
                anchor: {
                  kind: "utf16",
                  offset: targetOffset,
                  pinnedProgress: clamped,
                },
                targetEpoch: fallbackLayoutEpochRef.current,
              };
            }
          }
        } else {
          fallbackHandledProportionalRequestIdRef.current =
            scrollRequest.requestId;
          if (
            scrollRequest.progressUnit !== "scroll" &&
            clamped > 0.000001 &&
            clamped < 0.999999 &&
            plainText.length > 0
          ) {
            confirmFallbackTargetOffset(Math.round(clamped * plainText.length));
          }
          return;
        }
        if (scrollRequest.progressUnit === "scroll") {
          if (
            !isFallbackScrollYMeasured({
              scrollY: targetY,
              plainTextLength: plainText.length,
              blocks,
              blockLayouts: confirmedBlockLayouts,
              contentHeight,
              viewportHeight,
            }) ||
            !areDetachedMediaMeasuredAtScrollY(targetY)
          ) {
            fallbackPendingLegacyJumpSettleRef.current = {
              requestId: scrollRequest.requestId,
              targetY,
            };
            confirmFallbackScrollY(targetY);
            return;
          }
          fallbackPendingLegacyJumpSettleRef.current = null;
          fallbackLegacySavedRebasedRef.current = true;
        }
        const settled =
          scrollRequest.progressUnit === "scroll"
            ? resolveFallbackProgressFromScrollY({
                scrollY: targetY,
                plainTextLength: plainText.length,
                blocks,
                blockLayouts: confirmedBlockLayouts,
                contentHeight,
                viewportHeight,
                lineHeight,
              })
            : resolvePinnedFallbackProgress({
                targetY,
                contentHeight,
                viewportHeight,
                pinnedProgress: clamped,
              });
        if (
          scrollRequest.progressUnit === "scroll" &&
          fallbackLayoutEpochRef.current > 0
        ) {
          fallbackSettledLegacyJumpRef.current = {
            requestId: scrollRequest.requestId,
            epoch: fallbackLayoutEpochRef.current,
            progress: scrollRequest.progress,
            contentHeight,
            targetY,
            settledProgress: settled.progress,
          };
        }
        fallbackLastViewportProgressRef.current = settled;
        onScrollJumpSettled?.({
          requestId: scrollRequest.requestId,
          progress: settled.progress,
          scrollable: settled.scrollable,
          ...(scrollRequest.progressUnit === "scroll" &&
          settled.scrollable &&
          nextJumpAnchor.kind === "media"
            ? {
                mediaAnchor: {
                  slotId: nextJumpAnchor.slotId,
                  fraction: nextJumpAnchor.fraction,
                },
              }
            : {}),
        });
        return;
      }
      const resolved = resolveFallbackScrollTargetY({
        offset: scrollRequest.offset,
        plainTextLength: plainText.length,
        blocks,
        blockLayouts: activeBlockLayouts,
        contentHeight,
        viewportHeight,
        lineHeight,
      });
      if (resolved === null) {
        return;
      }
      const offsetMaxScroll = Math.max(0, contentHeight - viewportHeight);
      const offsetTargetBlock =
        plainText.length > 0 && blocks.length > 0
          ? findFallbackBlockForOffset(
              blocks,
              plainText.length,
              scrollRequest.offset,
            )
          : undefined;
      const offsetTargetLayout =
        offsetTargetBlock !== undefined
          ? activeBlockLayouts.get(offsetTargetBlock.id)
          : undefined;
      const offsetTargetContradictsHeight =
        offsetTargetLayout !== undefined &&
        offsetTargetLayout.y + offsetTargetLayout.height > contentHeight + 0.5;
      const offsetTargetClampedToMaxScroll =
        (resolved.targetY > 0.5 ||
          (offsetTargetLayout !== undefined && offsetTargetLayout.y > 0.5)) &&
        resolved.targetY >= offsetMaxScroll - 1;
      const waitingForOffsetContentHeight =
        resolved.exact &&
        (offsetTargetContradictsHeight ||
          (fallbackLayoutEpochRef.current > 0 &&
            fallbackContentHeightEpochRef.current <
              fallbackLayoutEpochRef.current &&
            offsetTargetClampedToMaxScroll));
      if (waitingForOffsetContentHeight) {
        if (
          fallbackHandledProportionalRequestIdRef.current ===
            scrollRequest.requestId &&
          fallbackUserScrollingRef.current
        ) {
          return;
        }
        fallbackHandledProportionalRequestIdRef.current =
          scrollRequest.requestId;
        fallbackRestoredRef.current = true;
        fallbackPendingUserScrollRef.current = null;
        fallbackUserScrollingRef.current = false;
        if (plainText.length > 0 && blocks.length > 0) {
          fallbackCurrentAnchorRef.current = {
            kind: "utf16",
            offset: Math.max(
              0,
              Math.min(plainText.length, scrollRequest.offset),
            ),
          };
        }
        confirmFallbackContentHeight();
        return;
      }
      if (
        !resolved.exact &&
        (fallbackHandledProportionalRequestIdRef.current ===
          scrollRequest.requestId ||
          fallbackUserScrollingRef.current)
      ) {
        if (!fallbackUserScrollingRef.current) {
          confirmFallbackTargetOffset(scrollRequest.offset);
        }
        return;
      }
      if (
        resolved.exact &&
        fallbackHandledProportionalRequestIdRef.current ===
          scrollRequest.requestId &&
        fallbackUserScrollingRef.current
      ) {
        return;
      }
      if (!resolved.exact && fallbackLayoutEpochRef.current > 0) {
        fallbackHandledProportionalRequestIdRef.current =
          scrollRequest.requestId;
        fallbackRestoredRef.current = true;
        fallbackPendingUserScrollRef.current = null;
        fallbackUserScrollingRef.current = false;
        if (plainText.length > 0 && blocks.length > 0) {
          fallbackCurrentAnchorRef.current = {
            kind: "utf16",
            offset: Math.max(
              0,
              Math.min(plainText.length, scrollRequest.offset),
            ),
          };
        }
        confirmFallbackTargetOffset(scrollRequest.offset);
        return;
      }
      fallbackScrollRef.current?.scrollTo({
        y: resolved.targetY,
        animated: false,
      });
      fallbackLastScrollYRef.current = resolved.targetY;
      fallbackRestoredRef.current = true;
      fallbackPendingUserScrollRef.current = null;
      fallbackUserScrollingRef.current = false;
      fallbackCurrentAnchorRef.current =
        plainText.length > 0 && blocks.length > 0
          ? {
              kind: "utf16",
              offset: Math.max(
                0,
                Math.min(plainText.length, scrollRequest.offset),
              ),
            }
          : resolveFallbackAnchorFromScrollY({
              scrollY: resolved.targetY,
              plainTextLength: plainText.length,
              blocks,
              blockLayouts: activeBlockLayouts,
              mediaLayouts: activeMediaLayouts,
              contentHeight,
              viewportHeight,
              lineHeight,
            });
      if (resolved.exact) {
        fallbackHandledExactRequestIdRef.current = scrollRequest.requestId;
        if (
          fallbackLayoutEpochRef.current > 0 &&
          plainText.length > 0 &&
          blocks.length > 0
        ) {
          const confirmedTarget = resolveFallbackScrollTargetY({
            offset: scrollRequest.offset,
            plainTextLength: plainText.length,
            blocks,
            blockLayouts: confirmedBlockLayouts,
            contentHeight,
            viewportHeight,
            lineHeight,
          });
          if (confirmedTarget === null || !confirmedTarget.exact) {
            fallbackTentativeReflowRef.current = {
              anchor: {
                kind: "utf16",
                offset: Math.max(
                  0,
                  Math.min(plainText.length, scrollRequest.offset),
                ),
              },
              targetEpoch: fallbackLayoutEpochRef.current,
            };
          }
        }
      } else {
        fallbackHandledProportionalRequestIdRef.current =
          scrollRequest.requestId;
        confirmFallbackTargetOffset(scrollRequest.offset);
        return;
      }
      const settled = resolveFallbackProgressFromScrollY({
        scrollY: resolved.targetY,
        plainTextLength: plainText.length,
        blocks,
        blockLayouts: activeBlockLayouts,
        contentHeight,
        viewportHeight,
        lineHeight,
      });
      fallbackSettledOffsetJumpRef.current = {
        requestId: scrollRequest.requestId,
        settledProgress: settled.progress,
        scrollable: settled.scrollable,
      };
      fallbackLastViewportProgressRef.current = settled;
      onScrollJumpSettled?.({
        requestId: scrollRequest.requestId,
        progress: settled.progress,
        scrollable: settled.scrollable,
      });
      return;
    }
    if (fallbackRestoredRef.current) {
      if (
        !fallbackUserScrollingRef.current &&
        fallbackLayoutEpochRef.current > 0 &&
        fallbackTentativeReflowRef.current === null &&
        fallbackPendingReflowRef.current === null &&
        !(
          fallbackSettledInitialLegacyRef.current !== null &&
          fallbackSettledInitialLegacyRef.current.epoch ===
            fallbackLayoutEpochRef.current &&
          fallbackSettledInitialLegacyRef.current.shouldScrollViewport
        )
      ) {
        if (
          fallbackContentHeightEpochRef.current < fallbackLayoutEpochRef.current
        ) {
          confirmFallbackContentHeight();
        } else {
          const nextAnchorY = reconcilePostReflowAnchor();
          if (nextAnchorY !== null) {
            emitFallbackViewportProgressIfConfirmed(nextAnchorY);
          }
        }
      }
      return;
    }
    const maxScroll = Math.max(0, contentHeight - viewportHeight);
    if (initialProgress > 0 && maxScroll > 0) {
      if (fallbackUserScrollingRef.current) {
        fallbackRestoredRef.current = true;
        fallbackInitialProportionalDoneRef.current = false;
        return;
      }
      const clamped = Math.max(0, Math.min(1, initialProgress));
      let targetY = maxScroll * clamped;
      let exact = true;
      if (clamped >= 0.999999) {
        targetY = maxScroll;
      } else if (
        initialProgressUnit !== "scroll" &&
        clamped > 0.000001 &&
        plainText.length > 0
      ) {
        const offsetTarget = resolveFallbackScrollTargetY({
          offset: Math.round(clamped * plainText.length),
          plainTextLength: plainText.length,
          blocks,
          blockLayouts: activeBlockLayouts,
          contentHeight,
          viewportHeight,
          lineHeight,
        });
        if (offsetTarget !== null) {
          targetY = offsetTarget.targetY;
          exact = offsetTarget.exact;
        } else {
          exact = false;
        }
      }
      const initialTargetOffset =
        initialProgressUnit !== "scroll" &&
        clamped > 0.000001 &&
        clamped < 0.999999 &&
        plainText.length > 0 &&
        blocks.length > 0
          ? Math.round(clamped * plainText.length)
          : null;
      const initialTargetBlock =
        initialTargetOffset !== null
          ? findFallbackBlockForOffset(
              blocks,
              plainText.length,
              initialTargetOffset,
            )
          : undefined;
      const initialTargetLayout =
        initialTargetBlock !== undefined
          ? activeBlockLayouts.get(initialTargetBlock.id)
          : undefined;
      const initialTargetContradictsHeight =
        initialTargetLayout !== undefined &&
        initialTargetLayout.y + initialTargetLayout.height >
          contentHeight + 0.5;
      const initialTargetClampedToMaxScroll =
        (targetY > 0.5 ||
          (initialTargetLayout !== undefined && initialTargetLayout.y > 0.5)) &&
        targetY >= maxScroll - 1;
      const waitingForInitialContentHeight =
        exact &&
        (initialTargetContradictsHeight ||
          (fallbackLayoutEpochRef.current > 0 &&
            fallbackContentHeightEpochRef.current <
              fallbackLayoutEpochRef.current &&
            (initialProgressUnit === "scroll" ||
              clamped >= 0.999999 ||
              initialTargetClampedToMaxScroll)));
      if (waitingForInitialContentHeight) {
        confirmFallbackContentHeight();
        return;
      }
      if (!exact && fallbackInitialProportionalDoneRef.current) {
        if (
          initialProgressUnit !== "scroll" &&
          clamped > 0.000001 &&
          clamped < 0.999999 &&
          plainText.length > 0
        ) {
          confirmFallbackTargetOffset(Math.round(clamped * plainText.length));
        }
        return;
      }
      fallbackScrollRef.current?.scrollTo({
        y: targetY,
        animated: false,
      });
      fallbackLastScrollYRef.current = targetY;
      if (!exact) {
        fallbackInitialProportionalDoneRef.current = true;
        if (
          initialProgressUnit !== "scroll" &&
          clamped > 0.000001 &&
          clamped < 0.999999 &&
          plainText.length > 0
        ) {
          confirmFallbackTargetOffset(Math.round(clamped * plainText.length));
        }
        return;
      }
      fallbackInitialProportionalDoneRef.current = false;
      fallbackRestoredRef.current = true;
      fallbackCurrentAnchorRef.current =
        initialProgressUnit !== "scroll" &&
        clamped > 0.000001 &&
        clamped < 0.999999 &&
        plainText.length > 0 &&
        blocks.length > 0
          ? {
              kind: "utf16",
              offset: Math.round(clamped * plainText.length),
              pinnedProgress: clamped,
            }
          : clamped >= 0.999999
            ? { kind: "fraction", fraction: 1 }
            : resolveFallbackAnchorFromScrollY({
                scrollY: targetY,
                plainTextLength: plainText.length,
                blocks,
                blockLayouts: activeBlockLayouts,
                mediaLayouts: activeMediaLayouts,
                contentHeight,
                viewportHeight,
                lineHeight,
              });
      if (initialProgressUnit !== "scroll") {
        const initialSettled = resolvePinnedFallbackProgress({
          targetY,
          contentHeight,
          viewportHeight,
          pinnedProgress: clamped,
        });
        fallbackLastViewportProgressRef.current = initialSettled;
        onInitialProgressSettled?.(initialSettled);
      }
      return;
    }
    if (
      initialProgress > 0 &&
      !fallbackUserScrollingRef.current &&
      fallbackCurrentAnchorRef.current === null
    ) {
      const clamped = Math.max(0, Math.min(1, initialProgress));
      if (clamped >= 0.999999) {
        fallbackCurrentAnchorRef.current = { kind: "fraction", fraction: 1 };
      } else if (
        initialProgressUnit !== "scroll" &&
        plainText.length > 0 &&
        blocks.length > 0
      ) {
        fallbackCurrentAnchorRef.current = {
          kind: "utf16",
          offset: Math.round(clamped * plainText.length),
          pinnedProgress: clamped,
        };
      } else {
        fallbackCurrentAnchorRef.current = {
          kind: "fraction",
          fraction: clamped,
        };
      }
      if (initialProgressUnit !== "scroll") {
        const nonScrollableInitial = { progress: 0, scrollable: false };
        fallbackLastViewportProgressRef.current = nonScrollableInitial;
        onInitialProgressSettled?.(nonScrollableInitial);
      }
    }
    fallbackRestoredRef.current = true;
  }, [
    blocks,
    confirmFallbackAnchor,
    confirmFallbackContentHeight,
    confirmFallbackScrollY,
    confirmFallbackTargetOffset,
    getConsistentFallbackLayouts,
    initialProgress,
    initialProgressUnit,
    legacySavedProgress,
    lineHeight,
    onInitialProgressSettled,
    onScrollJumpSettled,
    onScrollProgress,
    onViewportProgressChange,
    plainText.length,
    scrollRequest,
  ]);

  useEffect(() => {
    applyFallbackScrollPositionRef.current = applyFallbackScrollPosition;
  }, [applyFallbackScrollPosition]);

  useEffect(() => {
    const prev = fallbackPrevLayoutPropsRef.current;
    const next = {
      documentKey,
      fontSize: preferences.fontSize,
      lineHeightMultiple: preferences.lineHeightMultiple,
      fontFamily: preferences.fontFamily,
      horizontalMargin: preferences.horizontalMargin,
    };
    fallbackPrevLayoutPropsRef.current = next;
    if (prev === null || prev.documentKey !== documentKey) {
      return;
    }
    const expectsRelayout =
      prev.fontSize !== next.fontSize ||
      prev.lineHeightMultiple !== next.lineHeightMultiple ||
      prev.horizontalMargin !== next.horizontalMargin;
    const familyChanged = prev.fontFamily !== next.fontFamily;
    if (expectsRelayout || familyChanged) {
      beginFallbackReflow(expectsRelayout, true);
      applyFallbackScrollPosition();
    }
  }, [
    applyFallbackScrollPosition,
    beginFallbackReflow,
    documentKey,
    preferences.fontFamily,
    preferences.fontSize,
    preferences.horizontalMargin,
    preferences.lineHeightMultiple,
  ]);

  useEffect(() => {
    applyFallbackScrollPosition();
  }, [applyFallbackScrollPosition]);

  const nativeBlocks = useMemo(
    () =>
      blocks.map((block) => ({
        kind: block.kind,
        ...(block.level !== undefined ? { level: block.level } : {}),
        startOffset: block.startOffset,
        endOffset: block.endOffset,
      })),
    [blocks],
  );

  const retryableNativeMedia = useMemo(() => {
    const seen = new Set<string>();
    const items: NativeReaderMediaSlotProp[] = [];
    for (const item of media) {
      if (item.state !== "missing" && item.state !== "evicted") continue;
      if (seen.has(item.mediaId)) continue;
      seen.add(item.mediaId);
      items.push(item);
    }
    return items;
  }, [media]);

  const NativeView = getNativeReaderTextView();
  if (NativeView !== null) {
    return (
      <View style={[styles.native, { backgroundColor: palette.background }]}>
        {onRetryMedia !== undefined && retryableNativeMedia.length > 0 ? (
          <ScrollView
            testID="native-reader-retry-bar"
            nestedScrollEnabled
            style={[
              styles.nativeRetryBar,
              {
                borderBottomColor: palette.border,
                backgroundColor: palette.surface,
              },
            ]}
            contentContainerStyle={styles.nativeRetryBarContent}
          >
            {retryableNativeMedia.map((item) => (
              <View key={item.mediaId} style={styles.nativeRetryRow}>
                <Text
                  numberOfLines={1}
                  style={[
                    styles.nativeRetryLabel,
                    { color: palette.textMuted },
                  ]}
                >
                  {item.alt.trim() || "Image"} unavailable offline
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Retry image download for ${item.alt.trim() || "image"}`}
                  onPress={() => onRetryMedia(item.mediaId)}
                  style={[
                    styles.nativeRetryButton,
                    {
                      borderColor: palette.border,
                      backgroundColor: palette.surfaceSubtle,
                    },
                  ]}
                >
                  <Text
                    style={[styles.retryButtonText, { color: palette.accent }]}
                  >
                    Tap to retry
                  </Text>
                </Pressable>
              </View>
            ))}
          </ScrollView>
        ) : null}
        <NativeView
          style={[styles.native, { backgroundColor: palette.background }]}
          documentKey={documentKey}
          plainText={plainText}
          blocks={nativeBlocks}
          highlights={highlights}
          matches={matches}
          media={media}
          scrollRequest={scrollRequest}
          initialProgress={initialProgress}
          initialProgressUnit={initialProgressUnit}
          legacySavedProgress={legacySavedProgress}
          fontSize={preferences.fontSize}
          lineHeightMultiple={preferences.lineHeightMultiple}
          fontFamily={preferences.fontFamily}
          horizontalMargin={READER_MARGIN_POINTS[preferences.horizontalMargin]}
          maxContentWidth={maxContentWidth}
          textColor={palette.text}
          mutedColor={palette.textMuted}
          backgroundColorHex={palette.background}
          onSelectionChange={(event) => onSelectionChange(event.nativeEvent)}
          onHighlightAction={(event) => onHighlightAction(event.nativeEvent)}
          onScrollProgress={(event) =>
            onScrollProgress(event.nativeEvent.progress, {
              direction: event.nativeEvent.direction,
              scrollable: event.nativeEvent.scrollable,
            })
          }
          onRetryMedia={
            onRetryMedia !== undefined
              ? (event) => onRetryMedia(event.nativeEvent.mediaId)
              : undefined
          }
          onHighlightTap={
            onHighlightTap !== undefined
              ? (event) => onHighlightTap(event.nativeEvent)
              : undefined
          }
          onBackgroundTap={
            onBackgroundTap !== undefined
              ? (event) => onBackgroundTap(event.nativeEvent)
              : undefined
          }
          onScrollJumpSettled={
            onScrollJumpSettled !== undefined
              ? (event) => onScrollJumpSettled(event.nativeEvent)
              : undefined
          }
          onInitialProgressSettled={
            onInitialProgressSettled !== undefined
              ? (event) => onInitialProgressSettled(event.nativeEvent)
              : undefined
          }
          onViewportProgressChange={
            onViewportProgressChange !== undefined
              ? (event) => onViewportProgressChange(event.nativeEvent)
              : undefined
          }
        />
      </View>
    );
  }

  const fontFamily =
    preferences.fontFamily === "mono"
      ? "Menlo"
      : preferences.fontFamily === "serif"
        ? "Georgia"
        : undefined;
  const horizontalMargin = READER_MARGIN_POINTS[preferences.horizontalMargin];
  const contentWidth = Math.max(160, fallbackWidth - horizontalMargin * 2);

  return (
    <ScrollView
      ref={fallbackScrollRef}
      style={[styles.fallbackScroll, { backgroundColor: palette.background }]}
      contentContainerStyle={[
        styles.fallbackContent,
        { paddingHorizontal: horizontalMargin },
      ]}
      onLayout={(event) => {
        const nextWidth = event.nativeEvent.layout.width;
        const nextHeight = event.nativeEvent.layout.height;
        const prevWidth = fallbackViewportWidthRef.current;
        const prevHeight = fallbackViewportHeightRef.current;
        const widthChanged =
          prevWidth > 0 && Math.abs(nextWidth - prevWidth) > 0.5;
        const heightChanged =
          prevHeight > 0 && Math.abs(nextHeight - prevHeight) > 0.5;
        if (widthChanged || heightChanged) {
          beginFallbackReflow(widthChanged, widthChanged);
        }
        fallbackViewportWidthRef.current = nextWidth;
        fallbackViewportHeightRef.current = nextHeight;
        setFallbackWidth(nextWidth);
        applyFallbackScrollPosition();
      }}
      onContentSizeChange={(_width, contentHeight) => {
        const currentEpoch = fallbackLayoutEpochRef.current;
        const lastItem = orderedFlowItems[orderedFlowItems.length - 1];
        const lastEntry =
          lastItem === undefined
            ? undefined
            : lastItem.kind === "block"
              ? fallbackBlockLayoutsRef.current.get(lastItem.id)
              : fallbackMediaLayoutsRef.current.get(lastItem.id);
        if (currentEpoch > 0) {
          const existingPending = fallbackPendingContentSizesRef.current;
          const nextHeights =
            existingPending !== null && existingPending.epoch === currentEpoch
              ? existingPending.heights.filter(
                  (height) => Math.abs(height - contentHeight) > 0.5,
                )
              : [];
          nextHeights.push(contentHeight);
          fallbackPendingContentSizesRef.current = {
            epoch: currentEpoch,
            heights: nextHeights,
          };
          const tailConfirmed =
            lastItem === undefined ||
            (lastEntry !== undefined &&
              lastEntry.epoch === currentEpoch &&
              lastEntry.y + lastEntry.height >=
                getMaxCurrentEpochBottom(currentEpoch) - 0.5);
          if (
            !tailConfirmed ||
            !isFallbackContentHeightConsistent(contentHeight, currentEpoch)
          ) {
            applyFallbackScrollPosition();
            return;
          }
        }
        fallbackContentHeightRef.current = contentHeight;
        fallbackContentHeightEpochRef.current = currentEpoch;
        if (currentEpoch > 0) {
          fallbackSettledEpochRef.current = 0;
          clearFallbackSettleTimer();
        }
        if (
          lastEntry !== undefined &&
          lastEntry.epoch === currentEpoch &&
          contentHeight >= lastEntry.y + lastEntry.height - 0.5
        ) {
          fallbackKnownTailPaddingRef.current =
            contentHeight - (lastEntry.y + lastEntry.height);
        }
        applyFallbackScrollPosition();
      }}
      onScrollBeginDrag={() => {
        fallbackUserScrollingRef.current = true;
        fallbackUserDraggedInSessionRef.current = true;
        fallbackRestoredRef.current = true;
        fallbackInitialProportionalDoneRef.current = false;
        fallbackPendingLegacyJumpSettleRef.current = null;
        fallbackSettledLegacyJumpRef.current = null;
        fallbackSettledOffsetJumpRef.current = null;
        fallbackPendingReflowRef.current = null;
        fallbackTentativeReflowRef.current = null;
        clearFallbackSettleTimer();
      }}
      onScroll={(event) => {
        if (!fallbackRestoredRef.current || !fallbackUserScrollingRef.current) {
          return;
        }
        const { contentOffset, contentSize, layoutMeasurement } =
          event.nativeEvent;
        const maxScroll = Math.max(
          0,
          contentSize.height - layoutMeasurement.height,
        );
        if (
          Math.abs(contentOffset.y - fallbackLastScrollYRef.current) <= 0.5 &&
          contentOffset.y < maxScroll - 2
        ) {
          return;
        }
        const direction =
          contentOffset.y < fallbackLastScrollYRef.current
            ? "backward"
            : "forward";
        fallbackLastScrollYRef.current = contentOffset.y;
        const {
          blockLayouts: confirmedBlockLayouts,
          mediaLayouts: confirmedMediaLayouts,
        } = getConsistentFallbackLayouts(contentSize.height, false, false);
        if (
          !isFallbackScrollYMeasured({
            scrollY: contentOffset.y,
            plainTextLength: plainText.length,
            blocks,
            blockLayouts: confirmedBlockLayouts,
            contentHeight: contentSize.height,
            viewportHeight: layoutMeasurement.height,
          })
        ) {
          fallbackPendingUserScrollRef.current = {
            scrollY: contentOffset.y,
            direction,
            contentHeight: contentSize.height,
            viewportHeight: layoutMeasurement.height,
          };
          confirmFallbackScrollY(contentOffset.y);
          return;
        }
        fallbackPendingUserScrollRef.current = null;
        fallbackCurrentAnchorRef.current = resolveFallbackAnchorFromScrollY({
          scrollY: contentOffset.y,
          plainTextLength: plainText.length,
          blocks,
          blockLayouts: confirmedBlockLayouts,
          mediaLayouts: confirmedMediaLayouts,
          contentHeight: contentSize.height,
          viewportHeight: layoutMeasurement.height,
          lineHeight,
        });
        const measured = resolveFallbackProgressFromScrollY({
          scrollY: contentOffset.y,
          plainTextLength: plainText.length,
          blocks,
          blockLayouts: confirmedBlockLayouts,
          contentHeight: contentSize.height,
          viewportHeight: layoutMeasurement.height,
          lineHeight,
        });
        fallbackLastViewportProgressRef.current = measured;
        onScrollProgress(measured.progress, {
          direction,
          scrollable: measured.scrollable,
        });
      }}
      scrollEventThrottle={120}
    >
      {(detachedMediaByBlockIndex.get(-1) ?? []).map((item) => (
        <FallbackMediaCard
          key={item.id}
          item={item}
          containerWidth={contentWidth}
          palette={palette}
          testID={`reader-media-${item.id}`}
          viewRef={(node) => {
            if (node === null) {
              fallbackMediaViewRefs.current.delete(item.id);
            } else {
              fallbackMediaViewRefs.current.set(item.id, node);
            }
          }}
          onLayout={(layout) => {
            recordFallbackItemLayout("media", item.id, layout);
            applyFallbackScrollPosition();
          }}
          onRetryMedia={onRetryMedia}
        />
      ))}

      {blocks.length > 0 ? (
        blocks.map((block, blockIndex) => {
          const segments = segmentReaderBlock(block, mediaSlots);
          const trailingDetached =
            detachedMediaByBlockIndex.get(blockIndex) ?? [];
          return (
            <Fragment key={block.id}>
              <View
                ref={(node) => {
                  if (node === null) {
                    fallbackBlockViewRefs.current.delete(block.id);
                  } else {
                    fallbackBlockViewRefs.current.set(block.id, node);
                  }
                }}
                testID={`reader-block-${block.id}`}
                style={styles.fallbackBlock}
                onLayout={(event) => {
                  recordFallbackItemLayout("block", block.id, {
                    y: event.nativeEvent.layout.y,
                    height: event.nativeEvent.layout.height,
                  });
                  applyFallbackScrollPosition();
                }}
              >
                {segments.map((segment, segIdx) => {
                  if (segment.kind === "media") {
                    const mediaItem = mediaById.get(segment.slot.id);
                    if (mediaItem === undefined) return null;
                    return (
                      <FallbackMediaCard
                        key={`${block.id}-m-${segIdx}`}
                        item={mediaItem}
                        containerWidth={contentWidth}
                        palette={palette}
                        onRetryMedia={onRetryMedia}
                      />
                    );
                  }
                  return (
                    <Text
                      key={`${block.id}-t-${segIdx}`}
                      selectable
                      style={{
                        color:
                          block.kind === "blockquote"
                            ? palette.textMuted
                            : palette.text,
                        fontSize:
                          block.kind === "heading"
                            ? Math.round(preferences.fontSize * 1.25)
                            : preferences.fontSize,
                        fontWeight: block.kind === "heading" ? "700" : "400",
                        lineHeight,
                        fontFamily:
                          block.kind === "code" ? "Menlo" : fontFamily,
                      }}
                    >
                      {segment.text}
                    </Text>
                  );
                })}
              </View>
              {trailingDetached.map((item) => (
                <FallbackMediaCard
                  key={item.id}
                  item={item}
                  containerWidth={contentWidth}
                  palette={palette}
                  testID={`reader-media-${item.id}`}
                  viewRef={(node) => {
                    if (node === null) {
                      fallbackMediaViewRefs.current.delete(item.id);
                    } else {
                      fallbackMediaViewRefs.current.set(item.id, node);
                    }
                  }}
                  onLayout={(layout) => {
                    recordFallbackItemLayout("media", item.id, layout);
                    applyFallbackScrollPosition();
                  }}
                  onRetryMedia={onRetryMedia}
                />
              ))}
            </Fragment>
          );
        })
      ) : (
        <Text
          selectable
          style={{
            color: palette.text,
            fontSize: preferences.fontSize,
            lineHeight,
            fontFamily,
          }}
        >
          {plainText}
        </Text>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  native: {
    flex: 1,
  },
  nativeRetryBar: {
    maxHeight: MAX_NATIVE_RETRY_BAR_HEIGHT,
    flexGrow: 0,
    flexShrink: 0,
    borderBottomWidth: 1,
  },
  nativeRetryBarContent: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    gap: 6,
  },
  nativeRetryRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  nativeRetryLabel: {
    flex: 1,
    fontSize: 12,
  },
  nativeRetryButton: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 1,
  },
  fallbackScroll: {
    flex: 1,
  },
  fallbackContent: {
    paddingTop: 16,
    paddingBottom: FALLBACK_CONTENT_PADDING_BOTTOM,
    gap: 12,
  },
  fallbackBlock: {
    gap: 8,
  },
  mediaCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 8,
    gap: 6,
  },
  mediaCaption: {
    fontSize: 12,
    textAlign: "center",
  },
  mediaPlaceholder: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 14,
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
  },
  mediaPlaceholderTitle: {
    fontSize: 13,
    fontWeight: "600",
    textAlign: "center",
  },
  mediaPlaceholderSub: {
    fontSize: 12,
    textAlign: "center",
  },
  retryButton: {
    marginTop: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 6,
    borderWidth: 1,
  },
  retryButtonText: {
    fontSize: 12,
    fontWeight: "600",
  },
});
