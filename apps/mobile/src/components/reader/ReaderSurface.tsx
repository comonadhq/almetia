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

export interface FallbackBlockLayout {
  readonly y: number;
  readonly height: number;
}

interface FallbackBlockLayoutEntry extends FallbackBlockLayout {
  readonly epoch: number;
}

type FallbackReflowAnchor =
  | { readonly kind: "utf16"; readonly offset: number }
  | {
      readonly kind: "media";
      readonly slotId: string;
      readonly fraction: number;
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
  let targetBlock = params.blocks[params.blocks.length - 1];
  for (const block of params.blocks) {
    if (
      clampedOffset >= block.startOffset &&
      clampedOffset <= block.endOffset
    ) {
      targetBlock = block;
      break;
    }
    if (block.endOffset >= clampedOffset) {
      targetBlock = block;
      break;
    }
  }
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
  onLayout,
  onRetryMedia,
}: {
  readonly item: NativeReaderMediaSlotProp;
  readonly containerWidth: number;
  readonly palette: GeistMobilePalette;
  readonly testID?: string | undefined;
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
  const fallbackEpochStartContentHeightRef = useRef(0);
  const fallbackUserScrollingRef = useRef(false);
  const fallbackLastScrollYRef = useRef(0);
  const fallbackCurrentAnchorRef = useRef<FallbackReflowAnchor | null>(null);
  const fallbackPendingReflowRef = useRef<{
    readonly anchor: FallbackReflowAnchor;
    readonly targetEpoch: number;
  } | null>(null);
  const fallbackPrevLayoutPropsRef = useRef<{
    readonly documentKey: string | undefined;
    readonly fontSize: number;
    readonly lineHeightMultiple: number;
    readonly fontFamily: string;
    readonly horizontalMargin: string;
    readonly maxContentWidth: number;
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
  const fallbackPendingUserScrollRef = useRef<{
    readonly scrollY: number;
    readonly direction: "forward" | "backward";
    readonly contentHeight: number;
    readonly viewportHeight: number;
  } | null>(null);
  const [fallbackWidth, setFallbackWidth] = useState(320);
  const lineHeight = Math.round(
    preferences.fontSize * preferences.lineHeightMultiple,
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
    fallbackEpochStartContentHeightRef.current = 0;
    fallbackCurrentAnchorRef.current = null;
    fallbackPendingReflowRef.current = null;
    fallbackBlockLayoutsRef.current.clear();
    fallbackMediaLayoutsRef.current.clear();
    fallbackHandledExactRequestIdRef.current = null;
    fallbackHandledProportionalRequestIdRef.current = null;
    fallbackPendingLegacyJumpSettleRef.current = null;
    fallbackPendingUserScrollRef.current = null;
  }, [documentKey, plainText]);

  const getBlockLayoutsForEpoch = useCallback(
    (minEpoch: number): ReadonlyMap<string, FallbackBlockLayout> => {
      const all = fallbackBlockLayoutsRef.current;
      if (minEpoch <= 0) {
        return all;
      }
      const filtered = new Map<string, FallbackBlockLayout>();
      for (const [id, entry] of all) {
        if (entry.epoch >= minEpoch) {
          filtered.set(id, entry);
        }
      }
      return filtered;
    },
    [],
  );

  const getMediaLayoutForEpoch = useCallback(
    (slotId: string, minEpoch: number): FallbackBlockLayout | undefined => {
      const entry = fallbackMediaLayoutsRef.current.get(slotId);
      if (entry === undefined) {
        return undefined;
      }
      return entry.epoch >= minEpoch ? entry : undefined;
    },
    [],
  );

  const shouldRequireCurrentEpochLayouts = useCallback(
    (observedContentHeight?: number): boolean => {
      const currentEpoch = fallbackLayoutEpochRef.current;
      if (currentEpoch <= 0) {
        return false;
      }
      const effectiveContentHeight =
        observedContentHeight ?? fallbackContentHeightRef.current;
      if (
        fallbackEpochStartContentHeightRef.current > 0 &&
        effectiveContentHeight > 0 &&
        Math.abs(
          effectiveContentHeight - fallbackEpochStartContentHeightRef.current,
        ) > 0.5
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
    },
    [],
  );

  const getConsistentBlockLayouts = useCallback(
    (
      observedContentHeight?: number,
    ): ReadonlyMap<string, FallbackBlockLayout> => {
      if (shouldRequireCurrentEpochLayouts(observedContentHeight)) {
        return getBlockLayoutsForEpoch(fallbackLayoutEpochRef.current);
      }
      return fallbackBlockLayoutsRef.current;
    },
    [getBlockLayoutsForEpoch, shouldRequireCurrentEpochLayouts],
  );

  const getConsistentMediaLayouts = useCallback(
    (
      observedContentHeight?: number,
    ): ReadonlyMap<string, FallbackBlockLayout> => {
      if (!shouldRequireCurrentEpochLayouts(observedContentHeight)) {
        return fallbackMediaLayoutsRef.current;
      }
      const currentEpoch = fallbackLayoutEpochRef.current;
      const filtered = new Map<string, FallbackBlockLayout>();
      for (const [id, entry] of fallbackMediaLayoutsRef.current) {
        if (entry.epoch >= currentEpoch) {
          filtered.set(id, entry);
        }
      }
      return filtered;
    },
    [shouldRequireCurrentEpochLayouts],
  );

  const beginFallbackReflow = useCallback(
    (clearBlockLayouts: boolean, advanceEpoch: boolean) => {
      const prevViewportHeight = fallbackViewportHeightRef.current;
      const prevContentHeight = fallbackContentHeightRef.current;
      const anchor =
        fallbackCurrentAnchorRef.current ??
        (prevViewportHeight > 0 && prevContentHeight > 0
          ? resolveFallbackAnchorFromScrollY({
              scrollY: fallbackLastScrollYRef.current,
              plainTextLength: plainText.length,
              blocks,
              blockLayouts: getConsistentBlockLayouts(prevContentHeight),
              mediaLayouts: getConsistentMediaLayouts(prevContentHeight),
              contentHeight: prevContentHeight,
              viewportHeight: prevViewportHeight,
              lineHeight,
            })
          : null);
      fallbackUserScrollingRef.current = false;
      fallbackPendingUserScrollRef.current = null;
      if (clearBlockLayouts) {
        fallbackBlockLayoutsRef.current.clear();
        fallbackMediaLayoutsRef.current.clear();
      }
      if (advanceEpoch || clearBlockLayouts) {
        fallbackEpochStartContentHeightRef.current = prevContentHeight;
        fallbackLayoutEpochRef.current += 1;
      }
      if (fallbackRestoredRef.current && anchor !== null) {
        fallbackCurrentAnchorRef.current = anchor;
        fallbackPendingReflowRef.current = {
          anchor,
          targetEpoch: fallbackLayoutEpochRef.current,
        };
      }
    },
    [
      blocks,
      getConsistentBlockLayouts,
      getConsistentMediaLayouts,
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
    const activeBlockLayouts = getConsistentBlockLayouts(contentHeight);
    const activeMediaLayouts = getConsistentMediaLayouts(contentHeight);
    if (
      fallbackPendingLegacyJumpSettleRef.current !== null &&
      scrollRequest !== null &&
      scrollRequest.requestId !==
        fallbackPendingLegacyJumpSettleRef.current.requestId
    ) {
      fallbackPendingLegacyJumpSettleRef.current = null;
    }
    const legacyBaselineFraction =
      legacySavedProgress !== undefined && legacySavedProgress > 0
        ? legacySavedProgress
        : initialProgressUnit === "scroll" && initialProgress > 0
          ? initialProgress
          : null;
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
      const legacyMaxScroll = Math.max(0, contentHeight - viewportHeight);
      const legacyTargetY =
        legacyMaxScroll * Math.max(0, Math.min(1, legacyBaselineFraction));
      if (
        isFallbackScrollYMeasured({
          scrollY: legacyTargetY,
          plainTextLength: plainText.length,
          blocks,
          blockLayouts: activeBlockLayouts,
          contentHeight,
          viewportHeight,
        })
      ) {
        fallbackLegacySavedRebasedRef.current = true;
        onInitialProgressSettled?.(
          resolveFallbackProgressFromScrollY({
            scrollY: legacyTargetY,
            plainTextLength: plainText.length,
            blocks,
            blockLayouts: activeBlockLayouts,
            contentHeight,
            viewportHeight,
            lineHeight,
          }),
        );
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
        blockLayouts: activeBlockLayouts,
        contentHeight: pendingUserScroll.contentHeight,
        viewportHeight: pendingUserScroll.viewportHeight,
      })
    ) {
      fallbackPendingUserScrollRef.current = null;
      fallbackCurrentAnchorRef.current = resolveFallbackAnchorFromScrollY({
        scrollY: pendingUserScroll.scrollY,
        plainTextLength: plainText.length,
        blocks,
        blockLayouts: activeBlockLayouts,
        mediaLayouts: activeMediaLayouts,
        contentHeight: pendingUserScroll.contentHeight,
        viewportHeight: pendingUserScroll.viewportHeight,
        lineHeight,
      });
      const measuredPending = resolveFallbackProgressFromScrollY({
        scrollY: pendingUserScroll.scrollY,
        plainTextLength: plainText.length,
        blocks,
        blockLayouts: activeBlockLayouts,
        contentHeight: pendingUserScroll.contentHeight,
        viewportHeight: pendingUserScroll.viewportHeight,
        lineHeight,
      });
      onScrollProgress(measuredPending.progress, {
        direction: pendingUserScroll.direction,
        scrollable: measuredPending.scrollable,
      });
    }
    const hasUnhandledScrollRequest =
      scrollRequest !== null &&
      fallbackHandledExactRequestIdRef.current !== scrollRequest.requestId;
    if (hasUnhandledScrollRequest) {
      fallbackPendingReflowRef.current = null;
    }
    const pendingReflow = fallbackPendingReflowRef.current;
    if (!hasUnhandledScrollRequest && pendingReflow !== null) {
      const maxScroll = Math.max(0, contentHeight - viewportHeight);
      const reflowBlockLayouts = getBlockLayoutsForEpoch(
        pendingReflow.targetEpoch,
      );
      let targetY: number | null = null;
      if (pendingReflow.anchor.kind === "media") {
        const mediaLayout = getMediaLayoutForEpoch(
          pendingReflow.anchor.slotId,
          pendingReflow.targetEpoch,
        );
        if (mediaLayout === undefined) {
          return;
        }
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
          blockLayouts: reflowBlockLayouts,
          contentHeight,
          viewportHeight,
          lineHeight,
        });
        if (resolved === null || !resolved.exact) {
          return;
        }
        targetY = resolved.targetY;
      } else if (
        fallbackContentHeightEpochRef.current >= pendingReflow.targetEpoch
      ) {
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
        return;
      }
      fallbackScrollRef.current?.scrollTo({
        y: targetY,
        animated: false,
      });
      fallbackLastScrollYRef.current = targetY;
      fallbackUserScrollingRef.current = false;
      if (
        fallbackContentHeightEpochRef.current >= pendingReflow.targetEpoch ||
        targetY < maxScroll - 1
      ) {
        fallbackPendingReflowRef.current = null;
      }
      return;
    }
    if (scrollRequest !== null) {
      if (
        fallbackHandledExactRequestIdRef.current === scrollRequest.requestId
      ) {
        const pendingLegacyJump = fallbackPendingLegacyJumpSettleRef.current;
        if (
          pendingLegacyJump !== null &&
          pendingLegacyJump.requestId === scrollRequest.requestId &&
          !fallbackUserScrollingRef.current &&
          isFallbackScrollYMeasured({
            scrollY: pendingLegacyJump.targetY,
            plainTextLength: plainText.length,
            blocks,
            blockLayouts: activeBlockLayouts,
            contentHeight,
            viewportHeight,
          })
        ) {
          fallbackPendingLegacyJumpSettleRef.current = null;
          fallbackLegacySavedRebasedRef.current = true;
          const settled = resolveFallbackProgressFromScrollY({
            scrollY: pendingLegacyJump.targetY,
            plainTextLength: plainText.length,
            blocks,
            blockLayouts: activeBlockLayouts,
            contentHeight,
            viewportHeight,
            lineHeight,
          });
          onScrollJumpSettled?.({
            requestId: pendingLegacyJump.requestId,
            progress: settled.progress,
            scrollable: settled.scrollable,
          });
        }
        return;
      }
      if (scrollRequest.progress !== undefined) {
        const maxScroll = Math.max(0, contentHeight - viewportHeight);
        const clamped = Math.max(0, Math.min(1, scrollRequest.progress));
        let targetY = maxScroll * clamped;
        let exact = true;
        if (clamped <= 0.000001) {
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
        if (
          !exact &&
          (fallbackHandledProportionalRequestIdRef.current ===
            scrollRequest.requestId ||
            fallbackUserScrollingRef.current)
        ) {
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
        fallbackScrollRef.current?.scrollTo({
          y: targetY,
          animated: false,
        });
        fallbackLastScrollYRef.current = targetY;
        fallbackRestoredRef.current = true;
        fallbackInitialProportionalDoneRef.current = false;
        fallbackPendingUserScrollRef.current = null;
        fallbackUserScrollingRef.current = false;
        fallbackCurrentAnchorRef.current =
          scrollRequest.progressUnit !== "scroll" &&
          clamped > 0.000001 &&
          clamped < 0.999999 &&
          plainText.length > 0 &&
          blocks.length > 0
            ? { kind: "utf16", offset: Math.round(clamped * plainText.length) }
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
        if (exact) {
          fallbackHandledExactRequestIdRef.current = scrollRequest.requestId;
        } else {
          fallbackHandledProportionalRequestIdRef.current =
            scrollRequest.requestId;
        }
        if (scrollRequest.progressUnit === "scroll") {
          if (
            !isFallbackScrollYMeasured({
              scrollY: targetY,
              plainTextLength: plainText.length,
              blocks,
              blockLayouts: activeBlockLayouts,
              contentHeight,
              viewportHeight,
            })
          ) {
            fallbackPendingLegacyJumpSettleRef.current = {
              requestId: scrollRequest.requestId,
              targetY,
            };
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
                blockLayouts: activeBlockLayouts,
                contentHeight,
                viewportHeight,
                lineHeight,
              })
            : {
                progress:
                  maxScroll > 1
                    ? Math.round(
                        Math.max(0, Math.min(1, clamped)) * 1_000_000,
                      ) / 1_000_000
                    : 0,
                scrollable: maxScroll > 1,
              };
        onScrollJumpSettled?.({
          requestId: scrollRequest.requestId,
          progress: settled.progress,
          scrollable: settled.scrollable,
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
      if (
        !resolved.exact &&
        (fallbackHandledProportionalRequestIdRef.current ===
          scrollRequest.requestId ||
          fallbackUserScrollingRef.current)
      ) {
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
      } else {
        fallbackHandledProportionalRequestIdRef.current =
          scrollRequest.requestId;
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
      onScrollJumpSettled?.({
        requestId: scrollRequest.requestId,
        progress: settled.progress,
        scrollable: settled.scrollable,
      });
      return;
    }
    if (fallbackRestoredRef.current) {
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
      if (!exact && fallbackInitialProportionalDoneRef.current) {
        return;
      }
      fallbackScrollRef.current?.scrollTo({
        y: targetY,
        animated: false,
      });
      fallbackLastScrollYRef.current = targetY;
      if (!exact) {
        fallbackInitialProportionalDoneRef.current = true;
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
          ? { kind: "utf16", offset: Math.round(clamped * plainText.length) }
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
        onInitialProgressSettled?.(
          resolveFallbackProgressFromScrollY({
            scrollY: targetY,
            plainTextLength: plainText.length,
            blocks,
            blockLayouts: activeBlockLayouts,
            contentHeight,
            viewportHeight,
            lineHeight,
          }),
        );
      }
      return;
    }
    fallbackRestoredRef.current = true;
  }, [
    blocks,
    getBlockLayoutsForEpoch,
    getConsistentBlockLayouts,
    getConsistentMediaLayouts,
    getMediaLayoutForEpoch,
    initialProgress,
    initialProgressUnit,
    legacySavedProgress,
    lineHeight,
    onInitialProgressSettled,
    onScrollJumpSettled,
    onScrollProgress,
    plainText.length,
    scrollRequest,
  ]);

  useEffect(() => {
    const prev = fallbackPrevLayoutPropsRef.current;
    const next = {
      documentKey,
      fontSize: preferences.fontSize,
      lineHeightMultiple: preferences.lineHeightMultiple,
      fontFamily: preferences.fontFamily,
      horizontalMargin: preferences.horizontalMargin,
      maxContentWidth,
    };
    fallbackPrevLayoutPropsRef.current = next;
    if (prev === null || prev.documentKey !== documentKey) {
      return;
    }
    const clearBlockLayouts =
      prev.fontSize !== next.fontSize ||
      prev.lineHeightMultiple !== next.lineHeightMultiple ||
      prev.horizontalMargin !== next.horizontalMargin ||
      prev.maxContentWidth !== next.maxContentWidth;
    const familyChanged = prev.fontFamily !== next.fontFamily;
    if (clearBlockLayouts || familyChanged) {
      beginFallbackReflow(clearBlockLayouts, true);
      applyFallbackScrollPosition();
    }
  }, [
    applyFallbackScrollPosition,
    beginFallbackReflow,
    documentKey,
    maxContentWidth,
    preferences.fontFamily,
    preferences.fontSize,
    preferences.horizontalMargin,
    preferences.lineHeightMultiple,
  ]);

  useEffect(() => {
    applyFallbackScrollPosition();
  }, [applyFallbackScrollPosition]);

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
        fallbackContentHeightRef.current = contentHeight;
        fallbackContentHeightEpochRef.current = fallbackLayoutEpochRef.current;
        applyFallbackScrollPosition();
      }}
      onScrollBeginDrag={() => {
        fallbackUserScrollingRef.current = true;
        fallbackRestoredRef.current = true;
        fallbackInitialProportionalDoneRef.current = false;
        fallbackPendingLegacyJumpSettleRef.current = null;
        fallbackPendingReflowRef.current = null;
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
        const activeBlockLayouts = getConsistentBlockLayouts(
          contentSize.height,
        );
        const activeMediaLayouts = getConsistentMediaLayouts(
          contentSize.height,
        );
        if (
          !isFallbackScrollYMeasured({
            scrollY: contentOffset.y,
            plainTextLength: plainText.length,
            blocks,
            blockLayouts: activeBlockLayouts,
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
          return;
        }
        fallbackPendingUserScrollRef.current = null;
        fallbackCurrentAnchorRef.current = resolveFallbackAnchorFromScrollY({
          scrollY: contentOffset.y,
          plainTextLength: plainText.length,
          blocks,
          blockLayouts: activeBlockLayouts,
          mediaLayouts: activeMediaLayouts,
          contentHeight: contentSize.height,
          viewportHeight: layoutMeasurement.height,
          lineHeight,
        });
        const measured = resolveFallbackProgressFromScrollY({
          scrollY: contentOffset.y,
          plainTextLength: plainText.length,
          blocks,
          blockLayouts: activeBlockLayouts,
          contentHeight: contentSize.height,
          viewportHeight: layoutMeasurement.height,
          lineHeight,
        });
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
          onLayout={(layout) => {
            fallbackMediaLayoutsRef.current.set(item.id, {
              ...layout,
              epoch: fallbackLayoutEpochRef.current,
            });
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
                testID={`reader-block-${block.id}`}
                style={styles.fallbackBlock}
                onLayout={(event) => {
                  fallbackBlockLayoutsRef.current.set(block.id, {
                    y: event.nativeEvent.layout.y,
                    height: event.nativeEvent.layout.height,
                    epoch: fallbackLayoutEpochRef.current,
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
                  onLayout={(layout) => {
                    fallbackMediaLayoutsRef.current.set(item.id, {
                      ...layout,
                      epoch: fallbackLayoutEpochRef.current,
                    });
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
    paddingBottom: 120,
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
