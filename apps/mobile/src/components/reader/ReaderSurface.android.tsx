import type { ReaderMediaSlot } from "@almetia/schemas";
import {
  type ComponentRef,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import { WebView } from "react-native-webview";
import type { NativeReaderMediaSlotProp } from "../../../modules/almetia-reader-text/src";
import { READER_MARGIN_POINTS } from "./geist-theme";
import {
  buildReaderProseHtml,
  buildReaderWebViewHtml,
  buildReaderWebViewJumpScript,
  buildReaderWebViewUpdateScript,
  DEFAULT_READER_MAX_CONTENT_WIDTH,
  encodeBoundedMediaDataUri,
  loadBoundedWebViewMediaDataUris,
  MAX_WEBVIEW_MEDIA_DATA_URI_BYTES,
  parseReaderWebViewMessage,
  type ReaderSurfaceProps,
  type ReadWebViewMediaOptions,
  shouldAllowReaderWebViewNavigation,
} from "./reader-webview-html";

export type { ReaderSurfaceProps } from "./reader-webview-html";
export const MAX_NATIVE_RETRY_BAR_HEIGHT = 112;

const INTERCEPT_ALL_WEBVIEW_ORIGINS = ["*"];
const EMPTY_MEDIA: readonly NativeReaderMediaSlotProp[] = [];
const EMPTY_MEDIA_SLOTS: readonly ReaderMediaSlot[] = [];

function hashTextKey(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${input.length.toString(36)}-${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`;
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

async function defaultReadExpoMediaAsDataUri(
  localPath: string,
  options?: ReadWebViewMediaOptions,
): Promise<string | null> {
  if (isSignalAborted(options?.signal)) {
    return null;
  }
  const effectiveMaxBytes = Math.min(
    MAX_WEBVIEW_MEDIA_DATA_URI_BYTES,
    options?.maxBytes ?? MAX_WEBVIEW_MEDIA_DATA_URI_BYTES,
  );
  if (effectiveMaxBytes <= 0) {
    return null;
  }
  try {
    const { File } = await import("expo-file-system");
    if (isSignalAborted(options?.signal)) {
      return null;
    }
    const file = new File(localPath);
    if (!file.exists) {
      return null;
    }
    const size = file.size;
    if (typeof size === "number" && (size <= 0 || size > effectiveMaxBytes)) {
      return null;
    }
    const bytes = await file.bytes();
    if (isSignalAborted(options?.signal)) {
      return null;
    }
    return encodeBoundedMediaDataUri(bytes, effectiveMaxBytes);
  } catch {
    return null;
  }
}

function AndroidWebViewReaderInstance(props: ReaderSurfaceProps) {
  const {
    documentKey,
    plainText,
    blocks,
    media = EMPTY_MEDIA,
    mediaSlots = EMPTY_MEDIA_SLOTS,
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
    readMediaAsDataUri,
  } = props;

  const { width: windowWidth } = useWindowDimensions();
  const resolvedDocKey = documentKey ?? "";
  const containerWidth = Math.max(
    160,
    Math.min(maxContentWidth, windowWidth) -
      READER_MARGIN_POINTS[preferences.horizontalMargin] * 2,
  );

  const webViewRef = useRef<ComponentRef<typeof WebView> | null>(null);
  const hasMountedUpdateRef = useRef(false);
  const [mediaDataUris, setMediaDataUris] = useState<
    ReadonlyMap<string, string>
  >(() => new Map());
  const [mediaRetrySeq, setMediaRetrySeq] = useState(0);
  const [mediaRetryAppliedSeq, setMediaRetryAppliedSeq] = useState(0);

  const [bootDocument] = useState(() =>
    buildReaderWebViewHtml({
      documentKey: resolvedDocKey,
      plainText,
      blocks,
      mediaSlots,
      media,
      mediaDataUris: new Map(),
      highlights,
      matches,
      initialProgress,
      initialProgressUnit,
      legacySavedProgress,
      preferences,
      palette,
      containerWidth,
      maxContentWidth,
    }),
  );

  const webViewSource = useMemo(
    () => ({ html: bootDocument.html }),
    [bootDocument.html],
  );

  const mediaCacheKey = useMemo(
    () =>
      media
        .map((item) => `${item.mediaId}:${item.state}:${item.localPath ?? ""}`)
        .join("|"),
    [media],
  );

  useEffect(() => {
    const controller = new AbortController();
    const readerFn = readMediaAsDataUri ?? defaultReadExpoMediaAsDataUri;
    const hasCached = media.some(
      (item) =>
        item.state === "cached" &&
        item.localPath !== null &&
        item.localPath.length > 0,
    );
    if (!hasCached) {
      setMediaDataUris((prev) => (prev.size === 0 ? prev : new Map()));
      return undefined;
    }
    void loadBoundedWebViewMediaDataUris(media, readerFn, {
      signal: controller.signal,
    }).then((nextMap) => {
      if (!controller.signal.aborted) {
        setMediaDataUris(nextMap);
        if (mediaRetrySeq > 0) {
          setMediaRetryAppliedSeq((prev) => prev + 1);
        }
      }
    });
    return () => {
      controller.abort();
    };
  }, [media, mediaCacheKey, mediaRetrySeq, readMediaAsDataUri]);

  const latestUpdateScript = useMemo(() => {
    const { proseHtml, slotDimensionCss } = buildReaderProseHtml({
      plainText,
      blocks,
      mediaSlots,
      media,
      mediaDataUris,
      highlights,
      matches,
      containerWidth,
    });
    return buildReaderWebViewUpdateScript({
      fontSize: preferences.fontSize,
      lineHeightMultiple: preferences.lineHeightMultiple,
      fontFamily: preferences.fontFamily,
      horizontalMargin: READER_MARGIN_POINTS[preferences.horizontalMargin],
      maxContentWidth,
      textColor: palette.text,
      mutedColor: palette.textMuted,
      backgroundColor: palette.background,
      surfaceColor: palette.surface,
      borderColor: palette.border,
      accentColor: palette.accent,
      proseHtml,
      slotDimensionCss,
    });
  }, [
    blocks,
    containerWidth,
    highlights,
    matches,
    maxContentWidth,
    media,
    mediaDataUris,
    mediaSlots,
    palette.accent,
    palette.background,
    palette.border,
    palette.surface,
    palette.text,
    palette.textMuted,
    plainText,
    preferences.fontFamily,
    preferences.fontSize,
    preferences.horizontalMargin,
    preferences.lineHeightMultiple,
  ]);

  const latestUpdateScriptRef = useRef(latestUpdateScript);
  const hasPendingUpdateAfterBootRef = useRef(false);
  const scrollRequestRef = useRef(scrollRequest);

  useEffect(() => {
    void mediaRetryAppliedSeq;
    latestUpdateScriptRef.current = latestUpdateScript;
    if (!hasMountedUpdateRef.current) {
      hasMountedUpdateRef.current = true;
      return;
    }
    hasPendingUpdateAfterBootRef.current = true;
    webViewRef.current?.injectJavaScript(latestUpdateScript);
  }, [latestUpdateScript, mediaRetryAppliedSeq]);

  useEffect(() => {
    scrollRequestRef.current = scrollRequest;
    if (scrollRequest === null) {
      return;
    }
    webViewRef.current?.injectJavaScript(
      buildReaderWebViewJumpScript(scrollRequest),
    );
  }, [scrollRequest]);

  const handleMessage = useCallback(
    (event: { readonly nativeEvent: { readonly data: string } }) => {
      const parsed = parseReaderWebViewMessage(event.nativeEvent.data, {
        expectedDocumentKey: resolvedDocKey,
        expectedNonce: bootDocument.nonce,
        plainText,
      });
      if (parsed === null) {
        return;
      }
      switch (parsed.type) {
        case "ready": {
          if (
            parsed.progress !== undefined &&
            parsed.scrollable !== undefined
          ) {
            onInitialProgressSettled?.({
              progress: parsed.progress,
              scrollable: parsed.scrollable,
              ...(parsed.mediaAnchor !== undefined
                ? { mediaAnchor: parsed.mediaAnchor }
                : {}),
            });
          }
          if (hasPendingUpdateAfterBootRef.current) {
            hasPendingUpdateAfterBootRef.current = false;
            webViewRef.current?.injectJavaScript(latestUpdateScriptRef.current);
          }
          if (scrollRequestRef.current !== null) {
            webViewRef.current?.injectJavaScript(
              buildReaderWebViewJumpScript(scrollRequestRef.current),
            );
          }
          return;
        }
        case "selection":
          onSelectionChange({
            startOffset: parsed.startOffset,
            endOffset: parsed.endOffset,
            exact: parsed.exact,
          });
          return;
        case "highlight_action":
          onHighlightAction({
            startOffset: parsed.startOffset,
            endOffset: parsed.endOffset,
            exact: parsed.exact,
          });
          return;
        case "scroll_progress":
          onScrollProgress(parsed.progress, {
            direction: parsed.direction,
            scrollable: parsed.scrollable,
          });
          return;
        case "retry_media":
          setMediaRetrySeq((prev) => prev + 1);
          onRetryMedia?.(parsed.mediaId);
          return;
        case "highlight_tap":
          onHighlightTap?.({
            highlightId: parsed.highlightId,
            startOffset: parsed.startOffset,
            endOffset: parsed.endOffset,
          });
          return;
        case "background_tap":
          onBackgroundTap?.({ x: parsed.x, y: parsed.y });
          return;
        case "reflow_done":
          if (
            parsed.progress !== undefined &&
            parsed.scrollable !== undefined
          ) {
            onViewportProgressChange?.({
              progress: parsed.progress,
              scrollable: parsed.scrollable,
            });
          }
          return;
        case "jump_settled":
          onScrollJumpSettled?.({
            requestId: parsed.requestId,
            progress: parsed.progress,
            scrollable: parsed.scrollable,
            ...(parsed.mediaAnchor !== undefined
              ? { mediaAnchor: parsed.mediaAnchor }
              : {}),
          });
          return;
        case "initial_progress_settled":
          onInitialProgressSettled?.({
            progress: parsed.progress,
            scrollable: parsed.scrollable,
            ...(parsed.mediaAnchor !== undefined
              ? { mediaAnchor: parsed.mediaAnchor }
              : {}),
          });
          return;
        default: {
          const exhaustive: never = parsed;
          return exhaustive;
        }
      }
    },
    [
      bootDocument.nonce,
      onBackgroundTap,
      onHighlightAction,
      onHighlightTap,
      onInitialProgressSettled,
      onRetryMedia,
      onScrollJumpSettled,
      onScrollProgress,
      onSelectionChange,
      onViewportProgressChange,
      plainText,
      resolvedDocKey,
    ],
  );

  const handleShouldStartLoad = useCallback(
    (request: { readonly url: string }) =>
      shouldAllowReaderWebViewNavigation(request.url),
    [],
  );

  return (
    <View style={[styles.container, { backgroundColor: palette.background }]}>
      <WebView
        ref={webViewRef}
        testID="android-reader-webview"
        source={webViewSource}
        originWhitelist={INTERCEPT_ALL_WEBVIEW_ORIGINS}
        allowFileAccess={false}
        allowFileAccessFromFileURLs={false}
        allowUniversalAccessFromFileURLs={false}
        domStorageEnabled={false}
        thirdPartyCookiesEnabled={false}
        sharedCookiesEnabled={false}
        mixedContentMode="never"
        javaScriptEnabled={true}
        javaScriptCanOpenWindowsAutomatically={false}
        setSupportMultipleWindows={false}
        onShouldStartLoadWithRequest={handleShouldStartLoad}
        onMessage={handleMessage}
        style={[styles.webview, { backgroundColor: palette.background }]}
      />
    </View>
  );
}

export function ReaderSurface(props: ReaderSurfaceProps) {
  const instanceKey = `${props.documentKey ?? ""}:${hashTextKey(props.plainText)}`;
  return <AndroidWebViewReaderInstance key={instanceKey} {...props} />;
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  webview: {
    flex: 1,
  },
});
