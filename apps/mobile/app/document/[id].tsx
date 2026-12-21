import { MobileMemoriseSheet } from "@/components/MobileMemoriseSheet";
import { mapNativeSelection } from "@/lib/reader-anchors";
import {
  createHighlightResolutionIndex,
  createInitialDualProgressState,
  type DualReadingProgressState,
  extractReaderToc,
  findReaderMatches,
  HighlightAnchorSchema,
  projectMarkdownToReaderText,
  type ReadingProgressUnit,
  type MemoriseSource,
} from "@almetia/schemas";
import {
  Stack,
  useFocusEffect,
  useLocalSearchParams,
  useRouter,
} from "expo-router";
import {
  type ComponentRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Platform,
  Pressable,
  SafeAreaView,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  HighlightActionsMenu,
  HighlightUndoBar,
  type PendingHighlightUndo,
  useStableHighlightRowKeys,
} from "@/components/HighlightActionsMenu";
import {
  focusAccessibilityNode,
  useAndroidBackLayers,
} from "@/components/TabletShell";
import { MobileMarkdownEditor } from "@/components/markdown/MobileMarkdownEditor";
import {
  DEFAULT_READER_PREFERENCES,
  describeDownloadState,
  GEIST_MOBILE_PALETTES,
  HIGHLIGHT_SWATCHES,
  type HighlightColorName,
  type ReaderPreferences,
} from "@/components/reader/geist-theme";
import { ReaderArchiveControls } from "@/components/reader/ReaderArchiveControls";
import { ReaderDualProgressBar } from "@/components/reader/ReaderDualProgressBar";
import { ReaderFindBar } from "@/components/reader/ReaderFindBar";
import {
  ReaderHighlightsDrawer,
  type ResolvedMobileHighlightItem,
} from "@/components/reader/ReaderHighlightsDrawer";
import { ReaderPreferencesSheet } from "@/components/reader/ReaderPreferencesSheet";
import { ReaderSurface } from "@/components/reader/ReaderSurface";
import { ReaderTocDrawer } from "@/components/reader/ReaderTocDrawer";
import type { ReaderScrollProgressMeta } from "@/components/reader/reader-webview-html";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { DEFAULT_MOBILE_API_URL } from "@/lib/auth/supabase";
import { getMobileSpaceStore } from "@/lib/local-db";
import {
  buildNativeReaderMediaProps,
  drainPendingMediaDeletes,
  ensureDocumentMediaCached,
} from "@/lib/mobile-media";
import { createExpoMediaFileBackend } from "@/lib/mobile-media-fs";
import {
  readVerifiedDocumentReaderView,
  resolveAuthorizedMobileSpaceId,
  subscribeMobileSpaceView,
  type VerifiedDocumentReaderView,
} from "@/lib/mobile-space-view";
import {
  ensureDocumentSnapshot,
  getMobileSyncEpoch,
  queueAnchoredHighlight,
  queueReadingProgress,
} from "@/lib/mobile-sync";
import {
  applyManualReaderScrollJump,
  buildReaderRouteScrollKey,
  clearReaderHighlightAnchor,
  clearReaderScrollRequests,
  createDocumentBoundProgressController,
  createInitialReaderScrollState,
  type DocumentBoundProgressController,
  getActiveReaderScrollRequest,
  openDocumentSourceUrl,
  parseReaderHighlightRouteParams,
  type ReaderScrollState,
  readReaderHighlightAnchor,
  reconcileReaderScrollState,
  resolveFallbackRouteHighlightAnchor,
  resolveFocusedPinDocumentId,
  resolveInitialReaderJumpOffset,
  resolveMobileHighlightAnchor,
  resolveQuietChromeVisible,
  sanitizeOpenSourceUrl,
} from "@/lib/reader-anchors";
import {
  confirmPendingSpaceSwitchChanges,
  syncActiveMobileSpace,
} from "@/lib/sync-active-space";
import { useMobileTheme } from "@/theme/theme-context";
import type {
  NativeHighlightTapPayload,
  NativeInitialProgressSettledPayload,
  NativeReaderHighlightSpanProp,
  NativeScrollJumpSettledPayload,
  NativeSelectionPayload,
  NativeViewportProgressPayload,
} from "../../modules/almetia-reader-text/src";

interface BoundReaderSelection {
  readonly documentId: string;
  readonly snapshotId: string;
  readonly payload: NativeSelectionPayload;
}

function areReaderPreferencesEqual(
  a: ReaderPreferences,
  b: ReaderPreferences,
): boolean {
  return (
    a.fontFamily === b.fontFamily &&
    a.fontSize === b.fontSize &&
    a.lineHeightMultiple === b.lineHeightMultiple &&
    a.horizontalMargin === b.horizontalMargin &&
    a.theme === b.theme
  );
}

function readStoredReaderPreferences(
  fallbackScheme: "light" | "dark",
): ReaderPreferences {
  try {
    const stored = getMobileSpaceStore().getReaderPreferences();
    if (stored !== null) {
      return stored;
    }
  } catch {}
  return {
    ...DEFAULT_READER_PREFERENCES,
    theme: fallbackScheme,
  };
}

const EMPTY_READER_VIEW: VerifiedDocumentReaderView = {
  authorized: false,
  spaceId: null,
  document: null,
  triage: null,
  snapshot: null,
  highlights: [],
  media: [],
  downloadState: "not_downloaded",
  autoCachePaused: false,
  targetHighlightDeleted: false,
};

export default function MobileDocumentReaderScreen() {
  const router = useRouter();
  const { id, highlightId, snapshotId, startOffset, endOffset } =
    useLocalSearchParams<{
      id?: string;
      highlightId?: string;
      snapshotId?: string;
      startOffset?: string;
      endOffset?: string;
    }>();
  const documentId = typeof id === "string" && id.length > 0 ? id : null;
  const routeHighlightTarget = useMemo(
    () =>
      parseReaderHighlightRouteParams({
        highlightId,
        snapshotId,
        startOffset,
        endOffset,
      }),
    [endOffset, highlightId, snapshotId, startOffset],
  );
  const targetRouteHighlightId = routeHighlightTarget?.highlightId ?? null;
  const { session, userEmail } = useMobileAuth();
  const { scheme, tokens } = useMobileTheme();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const sessionUserIdRef = useRef<string | null>(sessionUserId);
  const authToken = session?.access_token ?? "";

  const [view, setView] =
    useState<VerifiedDocumentReaderView>(EMPTY_READER_VIEW);
  const [preferences, setPreferences] = useState<ReaderPreferences>(() =>
    readStoredReaderPreferences(scheme),
  );
  const [chromeVisible, setChromeVisible] = useState(true);
  const [mediaLoading, setMediaLoading] = useState(false);
  const [mediaRetryTick, setMediaRetryTick] = useState(0);
  const [showPrefs, setShowPrefs] = useState(false);
  const [showFind, setShowFind] = useState(false);
  const [showToc, setShowToc] = useState(false);
  const [showHighlights, setShowHighlights] = useState(false);
  const [focusedHighlightId, setFocusedHighlightId] = useState<string | null>(
    null,
  );
  const [findQuery, setFindQuery] = useState("");
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [scrollState, setScrollState] = useState<ReaderScrollState>(
    createInitialReaderScrollState,
  );
  const [surfaceSession, setSurfaceSession] = useState<{
    readonly key: string;
    readonly token: number;
  }>({ key: "", token: 0 });
  const [boundSelection, setBoundSelection] =
    useState<BoundReaderSelection | null>(null);
  const [selectedColor, setSelectedColor] =
    useState<HighlightColorName>("amber");
  const [memorise, setMemorise] = useState<MemoriseSource | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [pendingHighlightUndo, setPendingHighlightUndo] =
    useState<PendingHighlightUndo | null>(null);
  const [refetching, setRefetching] = useState(false);
  const [refetchError, setRefetchError] = useState<string | null>(null);
  const [dualProgress, setDualProgress] = useState<DualReadingProgressState>(
    () => createInitialDualProgressState(0, true),
  );
  const [progressExplicitError, setProgressExplicitError] = useState(false);
  const [initialProgress, setInitialProgress] = useState(0);
  const [initialProgressUnit, setInitialProgressUnit] =
    useState<ReadingProgressUnit>("scroll");
  const [isFocused, setIsFocused] = useState(false);
  const [fallbackAnchorTick, setFallbackAnchorTick] = useState(0);
  const [seenRouteHighlightKey, setSeenRouteHighlightKey] = useState<
    string | null
  >(null);
  const {
    rowKeys: stableHighlightRowKeys,
    trackActiveHighlight,
    reconcilePromotions: reconcileHighlightRowKeys,
    reset: resetHighlightRowKeys,
  } = useStableHighlightRowKeys();

  const schemeRef = useRef(scheme);
  const focusedHighlightIdRef = useRef<string | null>(null);
  const initializedProgressDocRef = useRef<string | null>(null);
  const savedProgressUnitRef = useRef<ReadingProgressUnit>("scroll");
  const rebasedLegacyScrollRequestIdRef = useRef<number | null>(null);
  const rebasedInitialLegacyRef = useRef(false);
  const progressControllerRef = useRef<DocumentBoundProgressController | null>(
    null,
  );
  const mountedRef = useRef(true);
  const highlightHydrateTokenRef = useRef(0);
  const pendingHighlightHydrateKeyRef = useRef<string | null>(null);
  const completedHighlightHydrateKeyRef = useRef<string | null>(null);
  const userScrolledAfterRequestIdRef = useRef<number | null>(null);
  const tocTriggerRef = useRef<ComponentRef<typeof Pressable> | null>(null);
  const findTriggerRef = useRef<ComponentRef<typeof Pressable> | null>(null);
  const prefsTriggerRef = useRef<ComponentRef<typeof Pressable> | null>(null);
  const highlightsTriggerRef = useRef<ComponentRef<typeof Pressable> | null>(
    null,
  );
  const prevChromeVisibleRef = useRef<boolean | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    sessionUserIdRef.current = sessionUserId;
  }, [sessionUserId]);

  useEffect(() => {
    schemeRef.current = scheme;
  }, [scheme]);

  useEffect(() => {
    const controller = createDocumentBoundProgressController({
      delayMs: 450,
      onStateChange: (nextState) => {
        if (!mountedRef.current) {
          return;
        }
        setDualProgress(nextState);
        setProgressExplicitError(controller.getLastExplicitError());
      },
      onCommit: ({
        documentId: targetDocId,
        progress: nextProgress,
        resolve,
        reject,
      }) => {
        const activeUserId = sessionUserIdRef.current;
        if (activeUserId === null) {
          reject();
          return;
        }
        try {
          const store = getMobileSpaceStore();
          const queued = queueReadingProgress(store, {
            documentId: targetDocId,
            readingProgress: nextProgress,
            readingProgressUnit: "utf16",
            sessionUserId: activeUserId,
            authorizeSpace: () =>
              resolveAuthorizedMobileSpaceId({
                sessionUserId: activeUserId,
                getStore: () => store,
              }),
          });
          if (queued.ok) {
            resolve();
          } else {
            reject();
          }
        } catch {
          reject();
        }
      },
    });
    progressControllerRef.current = controller;
    return () => {
      controller.flushPending();
      controller.cancelPending();
      progressControllerRef.current = null;
    };
  }, []);

  const palette = GEIST_MOBILE_PALETTES[preferences.theme];

  const handleChangePreferences = useCallback((next: ReaderPreferences) => {
    setPreferences(next);
    try {
      getMobileSpaceStore().setReaderPreferences(next);
    } catch {}
  }, []);

  const reloadView = useCallback(() => {
    const nextPrefs = readStoredReaderPreferences(schemeRef.current);
    setPreferences((prev) =>
      areReaderPreferencesEqual(prev, nextPrefs) ? prev : nextPrefs,
    );
    const next = readVerifiedDocumentReaderView({
      documentId,
      targetHighlightId: targetRouteHighlightId,
      sessionUserId: sessionUserIdRef.current,
      getStore: getMobileSpaceStore,
    });
    const nextHighlightIds = next.highlights.map((hl) => hl.id);
    const isDocumentChange =
      next.document !== null &&
      initializedProgressDocRef.current !== next.document.id;
    const isUnauthorized = next.document === null && !next.authorized;
    if (isDocumentChange) {
      resetHighlightRowKeys(nextHighlightIds);
    } else if (isUnauthorized || next.spaceId === null) {
      resetHighlightRowKeys();
    } else {
      const resolvedIds = reconcileHighlightRowKeys({
        spaceId: next.spaceId,
        nextIds: nextHighlightIds,
        resolveCreatedHighlightId: (spaceId, draftId) =>
          getMobileSpaceStore().resolveCreatedHighlightId(spaceId, draftId),
        isCreatedHighlightDeduplicated: (spaceId, draftId) =>
          getMobileSpaceStore().isCreatedHighlightDeduplicated(
            spaceId,
            draftId,
          ),
        extraResolveIds: [focusedHighlightIdRef.current],
      });
      if (resolvedIds.size > 0) {
        const prevFocused = focusedHighlightIdRef.current;
        const nextFocused =
          prevFocused !== null
            ? (resolvedIds.get(prevFocused) ?? prevFocused)
            : null;
        if (nextFocused !== prevFocused) {
          focusedHighlightIdRef.current = nextFocused;
          setFocusedHighlightId((prev) =>
            prev !== null ? (resolvedIds.get(prev) ?? prev) : null,
          );
        }
      }
    }
    setView(next);
    if (next.document !== null) {
      progressControllerRef.current?.openDocument(
        next.document.id,
        next.document.reading_progress,
        true,
      );
      if (isDocumentChange) {
        initializedProgressDocRef.current = next.document.id;
        setInitialProgress(next.document.reading_progress);
        setInitialProgressUnit(next.document.reading_progress_unit);
        savedProgressUnitRef.current = next.document.reading_progress_unit;
        rebasedLegacyScrollRequestIdRef.current = null;
        rebasedInitialLegacyRef.current = false;
        setChromeVisible(true);
        focusedHighlightIdRef.current = null;
        setFocusedHighlightId(null);
        setBoundSelection(null);
        setNoteDraft("");
      }
    } else if (isUnauthorized) {
      progressControllerRef.current?.cancelPending();
      initializedProgressDocRef.current = null;
      savedProgressUnitRef.current = "scroll";
      rebasedLegacyScrollRequestIdRef.current = null;
      rebasedInitialLegacyRef.current = false;
      setInitialProgress(0);
      setInitialProgressUnit("scroll");
      setDualProgress(createInitialDualProgressState(0, true));
      setProgressExplicitError(false);
      setScrollState(clearReaderScrollRequests);
      setBoundSelection(null);
      setNoteDraft("");
      setStatusNotice(null);
      focusedHighlightIdRef.current = null;
      setFocusedHighlightId(null);
    }
  }, [
    documentId,
    reconcileHighlightRowKeys,
    resetHighlightRowKeys,
    targetRouteHighlightId,
  ]);

  useEffect(() => subscribeMobileSpaceView(reloadView), [reloadView]);

  useFocusEffect(
    useCallback(() => {
      setIsFocused(true);
      reloadView();
      return () => {
        setIsFocused(false);
        progressControllerRef.current?.flushPending();
      };
    }, [reloadView]),
  );

  useEffect(() => {
    const pinnedTarget = resolveFocusedPinDocumentId({
      isFocused,
      authorized: view.authorized,
      documentId,
    });
    const store = getMobileSpaceStore();
    if (pinnedTarget === null) {
      store.setPinnedDocumentId(null);
      return undefined;
    }
    const authorizedSpace = resolveAuthorizedMobileSpaceId({
      sessionUserId: sessionUserIdRef.current,
      getStore: () => store,
    });
    if (authorizedSpace === null) {
      store.setPinnedDocumentId(null);
      return undefined;
    }
    store.setPinnedDocumentId(pinnedTarget);
    store.touchDocumentSnapshot(pinnedTarget);
    return () => {
      store.setPinnedDocumentId(null);
      void drainPendingMediaDeletes(store, createExpoMediaFileBackend()).catch(
        () => undefined,
      );
    };
  }, [documentId, isFocused, view.authorized]);

  useEffect(() => {
    reloadView();
  }, [reloadView, sessionUserId]);

  const handleDownloadSnapshot = useCallback(
    async (signal?: AbortSignal) => {
      if (documentId === null || sessionUserIdRef.current === null) return;
      setRefetching(true);
      setRefetchError(null);
      try {
        const activeUserId = sessionUserIdRef.current;
        const outcome = await ensureDocumentSnapshot({
          getStore: getMobileSpaceStore,
          documentId,
          apiBaseUrl: DEFAULT_MOBILE_API_URL,
          authToken,
          sessionUserId: activeUserId,
          getCurrentSessionUserId: () => sessionUserIdRef.current,
          authorizeSpace: () =>
            resolveAuthorizedMobileSpaceId({
              sessionUserId: activeUserId,
              getStore: getMobileSpaceStore,
            }),
          syncEpoch: getMobileSyncEpoch(),
          ...(signal !== undefined ? { signal } : {}),
        });
        if (signal?.aborted) return;
        switch (outcome.kind) {
          case "cached":
          case "fetched":
            void drainPendingMediaDeletes(
              getMobileSpaceStore(),
              createExpoMediaFileBackend(),
            ).catch(() => undefined);
            reloadView();
            break;
          case "auth_required":
            setRefetchError("Sign in online to download this Snapshot.");
            break;
          case "not_found":
          case "unavailable":
            setRefetchError("Article Snapshot is not ready on the server yet.");
            break;
          case "unauthorized":
          case "cancelled":
            reloadView();
            break;
          default: {
            const unhandled: never = outcome;
            return unhandled;
          }
        }
      } catch (err) {
        if (!signal?.aborted) {
          setRefetchError(
            err instanceof Error
              ? err.message
              : "Offline. Connect to re-download this article.",
          );
        }
      } finally {
        if (!signal?.aborted) {
          setRefetching(false);
        }
      }
    },
    [authToken, documentId, reloadView],
  );

  useEffect(() => {
    if (
      !isFocused ||
      !view.authorized ||
      view.snapshot !== null ||
      documentId === null ||
      authToken.length === 0
    ) {
      return undefined;
    }
    const controller = new AbortController();
    void handleDownloadSnapshot(controller.signal);
    return () => {
      controller.abort();
    };
  }, [
    authToken,
    documentId,
    handleDownloadSnapshot,
    isFocused,
    view.authorized,
    view.snapshot,
  ]);

  const snapshotMarkdown = view.snapshot?.markdown_content ?? null;
  const projection = useMemo(() => {
    if (snapshotMarkdown === null) return null;
    return projectMarkdownToReaderText(snapshotMarkdown);
  }, [snapshotMarkdown]);

  const mediaSlots = useMemo(() => projection?.media ?? [], [projection]);
  const nativeMedia = useMemo(
    () =>
      buildNativeReaderMediaProps(mediaSlots, view.media, {
        loading: mediaLoading,
      }),
    [mediaLoading, mediaSlots, view.media],
  );

  const handleRetryMedia = useCallback(
    (_mediaId: string) => {
      if (documentId === null || !view.authorized) return;
      reloadView();
      setMediaRetryTick((prev) => prev + 1);
    },
    [documentId, reloadView, view.authorized],
  );

  useEffect(() => {
    void mediaRetryTick;
    if (
      !isFocused ||
      !view.authorized ||
      view.spaceId === null ||
      documentId === null ||
      sessionUserId === null ||
      mediaSlots.length === 0
    ) {
      return;
    }
    const controller = new AbortController();
    let active = true;
    setMediaLoading(true);
    void ensureDocumentMediaCached({
      apiBaseUrl: DEFAULT_MOBILE_API_URL,
      authToken,
      sessionUserId,
      spaceId: view.spaceId,
      documentId,
      mediaSlots,
      getStore: getMobileSpaceStore,
      fileBackend: createExpoMediaFileBackend(),
      signal: controller.signal,
      syncEpoch: getMobileSyncEpoch(),
      getCurrentSessionUserId: () => sessionUserIdRef.current,
    })
      .catch(() => undefined)
      .finally(() => {
        if (active) {
          setMediaLoading(false);
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [
    authToken,
    documentId,
    isFocused,
    mediaRetryTick,
    mediaSlots,
    sessionUserId,
    view.authorized,
    view.spaceId,
  ]);

  const matches = useMemo(() => {
    if (projection === null || findQuery.trim().length === 0) return [];
    return findReaderMatches(projection.plainText, findQuery);
  }, [findQuery, projection]);

  const matchSpans = useMemo(
    () =>
      matches.map((match, idx) => ({
        startOffset: match.startOffset,
        endOffset: match.endOffset,
        active: idx === activeMatchIndex % Math.max(1, matches.length),
      })),
    [activeMatchIndex, matches],
  );

  const hasRouteHighlightInView =
    targetRouteHighlightId !== null &&
    view.highlights.some((hl) => hl.id === targetRouteHighlightId);
  const routeHighlightKey =
    sessionUserId !== null &&
    view.spaceId !== null &&
    documentId !== null &&
    targetRouteHighlightId !== null
      ? `${sessionUserId}:${view.spaceId}:${documentId}:${targetRouteHighlightId}`
      : null;
  const isRouteHighlightDeleted =
    view.targetHighlightDeleted ||
    (routeHighlightKey !== null &&
      !hasRouteHighlightInView &&
      seenRouteHighlightKey === routeHighlightKey);
  const effectiveRouteHighlightTarget = isRouteHighlightDeleted
    ? null
    : routeHighlightTarget;

  useEffect(() => {
    highlightHydrateTokenRef.current += 1;
    pendingHighlightHydrateKeyRef.current = null;
    completedHighlightHydrateKeyRef.current = null;
  }, [documentId, sessionUserId, targetRouteHighlightId]);

  useEffect(() => {
    if (
      !view.authorized ||
      view.spaceId === null ||
      documentId === null ||
      targetRouteHighlightId === null ||
      routeHighlightKey === null ||
      (!hasRouteHighlightInView && !view.targetHighlightDeleted)
    ) {
      return;
    }
    clearReaderHighlightAnchor({
      spaceId: view.spaceId,
      documentId,
      highlightId: targetRouteHighlightId,
    });
    setSeenRouteHighlightKey(routeHighlightKey);
  }, [
    documentId,
    hasRouteHighlightInView,
    routeHighlightKey,
    targetRouteHighlightId,
    view.authorized,
    view.spaceId,
    view.targetHighlightDeleted,
  ]);

  useEffect(() => {
    if (
      !isFocused ||
      !view.authorized ||
      view.spaceId === null ||
      documentId === null ||
      sessionUserId === null ||
      targetRouteHighlightId === null ||
      routeHighlightKey === null ||
      hasRouteHighlightInView ||
      isRouteHighlightDeleted
    ) {
      return;
    }
    const hydrateKey = routeHighlightKey;
    if (
      pendingHighlightHydrateKeyRef.current === hydrateKey ||
      completedHighlightHydrateKeyRef.current === hydrateKey
    ) {
      return;
    }
    const token = highlightHydrateTokenRef.current;
    const expectedSpaceId = view.spaceId;
    pendingHighlightHydrateKeyRef.current = hydrateKey;
    void syncActiveMobileSpace({
      expectedUserId: sessionUserId,
      confirmPendingChanges: confirmPendingSpaceSwitchChanges,
    })
      .then((outcome) => {
        if (!mountedRef.current || highlightHydrateTokenRef.current !== token) {
          return;
        }
        pendingHighlightHydrateKeyRef.current = null;
        completedHighlightHydrateKeyRef.current = hydrateKey;
        const refreshed = readVerifiedDocumentReaderView({
          documentId,
          targetHighlightId: targetRouteHighlightId,
          sessionUserId: sessionUserIdRef.current,
          getStore: getMobileSpaceStore,
        });
        if (
          outcome.ok &&
          !outcome.result.cancelled &&
          !outcome.result.requiresSignIn &&
          outcome.result.pendingSpaceSwitchCount === undefined &&
          outcome.result.failedCount === 0 &&
          !refreshed.highlights.some((hl) => hl.id === targetRouteHighlightId)
        ) {
          clearReaderHighlightAnchor({
            spaceId: expectedSpaceId,
            documentId,
            highlightId: targetRouteHighlightId,
          });
          setSeenRouteHighlightKey(hydrateKey);
          setFallbackAnchorTick((prev) => prev + 1);
        }
        reloadView();
      })
      .catch(() => {
        if (!mountedRef.current || highlightHydrateTokenRef.current !== token) {
          return;
        }
        pendingHighlightHydrateKeyRef.current = null;
      });
  }, [
    documentId,
    hasRouteHighlightInView,
    isFocused,
    isRouteHighlightDeleted,
    reloadView,
    routeHighlightKey,
    sessionUserId,
    targetRouteHighlightId,
    view.authorized,
    view.spaceId,
  ]);

  const fallbackRouteAnchor = useMemo(() => {
    void fallbackAnchorTick;
    if (
      !view.authorized ||
      targetRouteHighlightId === null ||
      hasRouteHighlightInView ||
      isRouteHighlightDeleted
    ) {
      return null;
    }
    return readReaderHighlightAnchor({
      spaceId: view.spaceId,
      documentId,
      highlightId: targetRouteHighlightId,
    });
  }, [
    documentId,
    fallbackAnchorTick,
    hasRouteHighlightInView,
    isRouteHighlightDeleted,
    targetRouteHighlightId,
    view.authorized,
    view.spaceId,
  ]);

  const resolvedHighlights = useMemo(() => {
    const items: ResolvedMobileHighlightItem[] = [];
    const spans: NativeReaderHighlightSpanProp[] = [];
    const resolutionIndex =
      projection !== null
        ? createHighlightResolutionIndex(projection.plainText)
        : undefined;

    for (const hl of view.highlights) {
      let status: "exact" | "reanchored" | "unanchored" = "unanchored";
      let startOffset: number | null = null;
      if (projection !== null && hl.anchor_json !== null) {
        try {
          const parsedAnchor = HighlightAnchorSchema.safeParse(
            JSON.parse(hl.anchor_json),
          );
          if (parsedAnchor.success) {
            const resolved = resolveMobileHighlightAnchor(
              projection.plainText,
              parsedAnchor.data,
              view.snapshot?.id ?? null,
              resolutionIndex,
            );
            status = resolved.status;
            if (
              resolved.status === "exact" ||
              resolved.status === "reanchored"
            ) {
              startOffset = resolved.startOffset;
              spans.push({
                id: hl.id,
                startOffset: resolved.startOffset,
                endOffset: resolved.endOffset,
                color: hl.color ?? "amber",
              });
            }
          }
        } catch {
          status = "unanchored";
        }
      }
      items.push({
        id: hl.id,
        rowKey: stableHighlightRowKeys[hl.id] ?? hl.id,
        text: hl.text,
        note: hl.note,
        color: hl.color,
        locator: hl.location_start ?? hl.attributed_locator ?? null,
        attributedTo: hl.attributed_to ?? null,
        enrolment: hl.enrolment,
        enrolled: hl.enrolled,
        paused: hl.paused,
        projectIds: hl.project_ids ?? [],
        isLocalDraft: hl.is_local_draft,
        status,
        startOffset,
      });
    }

    if (
      targetRouteHighlightId !== null &&
      !hasRouteHighlightInView &&
      !isRouteHighlightDeleted &&
      projection !== null &&
      fallbackRouteAnchor !== null
    ) {
      const fallbackSpan = resolveFallbackRouteHighlightAnchor({
        target: effectiveRouteHighlightTarget,
        plainText: projection.plainText,
        activeSnapshotId: view.snapshot?.id ?? null,
        resolutionIndex,
        fallbackAnchor: fallbackRouteAnchor,
      });
      if (fallbackSpan !== null) {
        spans.push({
          id: targetRouteHighlightId,
          startOffset: fallbackSpan.startOffset,
          endOffset: fallbackSpan.endOffset,
          color: "amber",
        });
      }
    }

    return { items, spans, resolutionIndex };
  }, [
    effectiveRouteHighlightTarget,
    fallbackRouteAnchor,
    hasRouteHighlightInView,
    isRouteHighlightDeleted,
    projection,
    stableHighlightRowKeys,
    targetRouteHighlightId,
    view.highlights,
    view.snapshot,
  ]);

  const activeDocumentId = view.document?.id ?? documentId ?? "";
  const activeSnapshotId = view.snapshot?.id ?? "";
  const selection =
    boundSelection !== null &&
    activeDocumentId.length > 0 &&
    activeSnapshotId.length > 0 &&
    boundSelection.documentId === activeDocumentId &&
    boundSelection.snapshotId === activeSnapshotId
      ? boundSelection.payload
      : null;

  useEffect(() => {
    setBoundSelection(null);
    setMemorise(null);
    setNoteDraft("");
    setFocusedHighlightId(null);
  }, [activeDocumentId, activeSnapshotId]);

  const handleSaveSelection = useCallback(
    (
      target: NativeSelectionPayload,
      color: HighlightColorName,
      note: string,
      expectedSource?: {
        readonly documentId: string;
        readonly snapshotId: string;
        readonly surfaceToken?: number;
      },
    ) => {
      if (
        documentId === null ||
        view.document === null ||
        view.document.id !== documentId ||
        projection === null ||
        view.snapshot === null
      ) {
        return;
      }
      if (
        activeDocumentIdRef.current !== documentId ||
        activeSnapshotIdRef.current !== view.snapshot.id
      ) {
        return;
      }
      if (
        expectedSource !== undefined &&
        (expectedSource.documentId !== activeDocumentIdRef.current ||
          expectedSource.snapshotId !== activeSnapshotIdRef.current ||
          (expectedSource.surfaceToken !== undefined &&
            (expectedSource.surfaceToken === 0 ||
              expectedSource.surfaceToken !== activeSurfaceTokenRef.current)))
      ) {
        return;
      }
      const store = getMobileSpaceStore();
      const activeUserId = sessionUserIdRef.current;
      const trimmedNote = note.trim();
      const result = queueAnchoredHighlight(store, {
        documentId,
        selection: {
          snapshotId: view.snapshot.id,
          plainText: projection.plainText,
          startOffset: target.startOffset,
          endOffset: target.endOffset,
          exact: target.exact,
        },
        ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
        color,
        sessionUserId: activeUserId,
        authorizeSpace: () =>
          resolveAuthorizedMobileSpaceId({
            sessionUserId: activeUserId,
            getStore: () => store,
          }),
      });
      if (!result.ok) {
        setStatusNotice(
          "Select prose inside an authorized Space to highlight.",
        );
        return;
      }
      reloadView();
      setBoundSelection(null);
      setNoteDraft("");
      setStatusNotice("Anchored Highlight queued for sync.");
    },
    [documentId, projection, reloadView, view.document, view.snapshot],
  );

  const hasOpenDrawer = showPrefs || showFind || showToc || showHighlights;

  const activeScrollRequestIdRef = useRef<number | null>(null);
  const activeSurfaceTokenRef = useRef<number>(0);
  const activeSurfaceKeyRef = useRef<string>("");
  const activeDocumentIdRef = useRef<string>("");
  const activeSnapshotIdRef = useRef<string>("");
  const userScrolledOnSurfaceRef = useRef<boolean>(false);
  const savedMediaAnchorRef = useRef<{
    readonly anchor: NonNullable<
      NativeInitialProgressSettledPayload["mediaAnchor"]
    >;
    readonly progress: number;
  } | null>(null);

  const handleScrollProgress = useCallback(
    (nextProgress: number, meta?: ReaderScrollProgressMeta) => {
      if (documentId === null || !view.authorized) return;
      if (meta?.scrollable === false) {
        progressControllerRef.current?.setScrollable(false);
        return;
      }
      userScrolledAfterRequestIdRef.current = activeScrollRequestIdRef.current;
      userScrolledOnSurfaceRef.current = true;
      rebasedLegacyScrollRequestIdRef.current = null;
      rebasedInitialLegacyRef.current = false;
      const clamped = Math.max(0, Math.min(1, nextProgress));
      if (meta?.scrollable !== undefined) {
        progressControllerRef.current?.setScrollable(meta.scrollable);
      }
      if (savedProgressUnitRef.current === "scroll" && initialProgress > 0) {
        progressControllerRef.current?.handleProgrammaticJump(clamped);
        return;
      }
      const prevSaved = progressControllerRef.current?.getState().savedProgress;
      const transition = progressControllerRef.current?.handleUserScroll(
        clamped,
        meta?.direction,
        {
          tentative: meta?.tentative,
          supersedesTentative: meta?.supersedesTentative,
        },
      );
      if (
        transition !== undefined &&
        prevSaved !== undefined &&
        transition.state.savedProgress !== prevSaved
      ) {
        savedProgressUnitRef.current = "utf16";
        if (meta?.tentative !== true) {
          savedMediaAnchorRef.current = null;
        }
      }
    },
    [documentId, initialProgress, view.authorized],
  );

  const handleBackgroundTap = useCallback(() => {
    setChromeVisible((prev) => !prev);
  }, []);

  const handleHighlightTap = useCallback((tap: NativeHighlightTapPayload) => {
    focusedHighlightIdRef.current = tap.highlightId;
    setFocusedHighlightId(tap.highlightId);
    setShowHighlights(true);
    setShowPrefs(false);
    setShowFind(false);
    setShowToc(false);
  }, []);

  const safeSourceUrl = useMemo(
    () => sanitizeOpenSourceUrl(view.document?.canonical_url),
    [view.document?.canonical_url],
  );

  const handleOpenSource = useCallback(() => {
    void openDocumentSourceUrl(view.document?.canonical_url, async (url) => {
      const WebBrowser = await import("expo-web-browser");
      return WebBrowser.openBrowserAsync(url);
    }).then((outcome) => {
      if (!outcome.ok && mountedRef.current) {
        setStatusNotice("Could not open original source URL.");
      }
    });
  }, [view.document?.canonical_url]);

  const tocItems = useMemo(
    () => (projection !== null ? extractReaderToc(projection.blocks) : []),
    [projection],
  );

  const readerDocumentKey =
    activeDocumentId.length > 0 && activeSnapshotId.length > 0
      ? `${activeDocumentId}:${activeSnapshotId}`
      : activeDocumentId;
  const surfaceSessionKey =
    readerDocumentKey.length > 0 && projection !== null
      ? readerDocumentKey
      : "";
  const nextSurfaceSession =
    surfaceSession.key === surfaceSessionKey
      ? surfaceSession
      : {
          key: surfaceSessionKey,
          token: surfaceSession.token + 1,
        };
  if (nextSurfaceSession !== surfaceSession) {
    setSurfaceSession(nextSurfaceSession);
  }
  const activeSurfaceToken =
    surfaceSessionKey.length > 0 ? nextSurfaceSession.token : 0;
  const routeJumpOffset = useMemo(
    () =>
      resolveInitialReaderJumpOffset({
        target: effectiveRouteHighlightTarget,
        plainTextLength: projection?.plainText.length ?? 0,
        activeSnapshotId: view.snapshot?.id ?? null,
        resolvedHighlights: resolvedHighlights.items,
        plainText: projection?.plainText ?? null,
        resolutionIndex: resolvedHighlights.resolutionIndex,
        fallbackAnchor: fallbackRouteAnchor,
      }),
    [
      effectiveRouteHighlightTarget,
      fallbackRouteAnchor,
      projection?.plainText,
      resolvedHighlights.items,
      resolvedHighlights.resolutionIndex,
      view.snapshot?.id,
    ],
  );
  const routeScrollKey = useMemo(
    () =>
      buildReaderRouteScrollKey({
        documentKey: readerDocumentKey,
        target: effectiveRouteHighlightTarget,
        jumpOffset: routeJumpOffset,
      }),
    [effectiveRouteHighlightTarget, readerDocumentKey, routeJumpOffset],
  );
  const reconciledScrollState = reconcileReaderScrollState(scrollState, {
    documentKey: readerDocumentKey,
    routeKey: routeScrollKey,
    routeJumpOffset,
  });
  if (reconciledScrollState !== scrollState) {
    setScrollState(reconciledScrollState);
  }
  const routeScrollRequest = reconciledScrollState.routeRequest;
  const activeScrollRequest = getActiveReaderScrollRequest(
    reconciledScrollState,
  );
  const activeScrollRequestId = activeScrollRequest?.requestId ?? null;
  const activeScrollRequestProgressUnit = activeScrollRequest?.progressUnit;
  const hasRouteScrollRequest = routeScrollRequest !== null;
  const effectiveInitialProgress =
    routeScrollRequest !== null ? 0 : initialProgress;
  const effectiveInitialProgressUnit: ReadingProgressUnit =
    routeScrollRequest !== null ? "utf16" : initialProgressUnit;
  const legacySavedProgressForRoute =
    routeScrollRequest !== null &&
    initialProgress > 0 &&
    initialProgressUnit === "scroll"
      ? initialProgress
      : undefined;

  useLayoutEffect(() => {
    activeSurfaceTokenRef.current = activeSurfaceToken;
    activeSurfaceKeyRef.current = surfaceSessionKey;
    activeDocumentIdRef.current = activeDocumentId;
    activeSnapshotIdRef.current = activeSnapshotId;
    activeScrollRequestIdRef.current = activeScrollRequestId;
  }, [
    activeDocumentId,
    activeScrollRequestId,
    activeSnapshotId,
    activeSurfaceToken,
    surfaceSessionKey,
  ]);

  useLayoutEffect(() => {
    userScrolledOnSurfaceRef.current = false;
    rebasedLegacyScrollRequestIdRef.current = null;
    rebasedInitialLegacyRef.current = false;
    savedMediaAnchorRef.current = null;
  }, [activeSurfaceToken, surfaceSessionKey]);

  useLayoutEffect(
    () => () => {
      activeSurfaceTokenRef.current = 0;
      activeSurfaceKeyRef.current = "";
      activeDocumentIdRef.current = "";
      activeSnapshotIdRef.current = "";
      activeScrollRequestIdRef.current = null;
      userScrolledOnSurfaceRef.current = false;
      rebasedLegacyScrollRequestIdRef.current = null;
      rebasedInitialLegacyRef.current = false;
      savedMediaAnchorRef.current = null;
    },
    [],
  );

  const handleScrollJumpSettled = useCallback(
    (settled: NativeScrollJumpSettledPayload) => {
      if (
        documentId === null ||
        !view.authorized ||
        activeSurfaceToken === 0 ||
        activeSurfaceTokenRef.current !== activeSurfaceToken ||
        activeSurfaceKeyRef.current !== surfaceSessionKey ||
        activeScrollRequestId === null ||
        activeScrollRequestIdRef.current !== settled.requestId ||
        activeScrollRequestId !== settled.requestId ||
        userScrolledAfterRequestIdRef.current === settled.requestId
      ) {
        return;
      }
      progressControllerRef.current?.setScrollable(settled.scrollable);
      if (
        activeScrollRequestProgressUnit === "scroll" &&
        (savedProgressUnitRef.current === "scroll" ||
          rebasedLegacyScrollRequestIdRef.current === settled.requestId)
      ) {
        if (settled.scrollable) {
          savedProgressUnitRef.current = "utf16";
          rebasedLegacyScrollRequestIdRef.current = settled.requestId;
          rebasedInitialLegacyRef.current = false;
          savedMediaAnchorRef.current =
            settled.mediaAnchor !== undefined
              ? { anchor: settled.mediaAnchor, progress: settled.progress }
              : null;
          progressControllerRef.current?.rebaseBaseline(
            settled.progress,
            settled.scrollable,
          );
        }
      } else if (settled.scrollable) {
        progressControllerRef.current?.handleProgrammaticJump(settled.progress);
      }
    },
    [
      activeScrollRequestId,
      activeScrollRequestProgressUnit,
      activeSurfaceToken,
      documentId,
      surfaceSessionKey,
      view.authorized,
    ],
  );

  const handleViewportProgressChange = useCallback(
    (viewport: NativeViewportProgressPayload) => {
      if (
        documentId === null ||
        !view.authorized ||
        activeSurfaceToken === 0 ||
        activeSurfaceTokenRef.current !== activeSurfaceToken ||
        activeSurfaceKeyRef.current !== surfaceSessionKey
      ) {
        return;
      }
      progressControllerRef.current?.setScrollable(
        viewport.scrollable,
        viewport.scrollable ? viewport.progress : undefined,
      );
    },
    [activeSurfaceToken, documentId, surfaceSessionKey, view.authorized],
  );

  const handleInitialProgressSettled = useCallback(
    (settled: NativeInitialProgressSettledPayload) => {
      if (
        documentId === null ||
        !view.authorized ||
        activeSurfaceToken === 0 ||
        activeSurfaceTokenRef.current !== activeSurfaceToken ||
        activeSurfaceKeyRef.current !== surfaceSessionKey
      ) {
        return;
      }
      if (
        savedProgressUnitRef.current === "scroll" ||
        rebasedInitialLegacyRef.current
      ) {
        if (!settled.scrollable) {
          progressControllerRef.current?.setScrollable(false);
          return;
        }
        savedProgressUnitRef.current = "utf16";
        rebasedInitialLegacyRef.current = true;
        savedMediaAnchorRef.current =
          settled.mediaAnchor !== undefined
            ? { anchor: settled.mediaAnchor, progress: settled.progress }
            : null;
        progressControllerRef.current?.rebaseBaseline(
          settled.progress,
          settled.scrollable,
          hasRouteScrollRequest ||
            userScrolledOnSurfaceRef.current ||
            activeScrollRequestId !== null ||
            activeScrollRequestIdRef.current !== null,
        );
      } else {
        const preserveCurrent =
          hasRouteScrollRequest ||
          userScrolledOnSurfaceRef.current ||
          activeScrollRequestId !== null ||
          activeScrollRequestIdRef.current !== null;
        progressControllerRef.current?.setScrollable(
          settled.scrollable,
          preserveCurrent || !settled.scrollable ? undefined : settled.progress,
        );
      }
    },
    [
      activeScrollRequestId,
      activeSurfaceToken,
      documentId,
      hasRouteScrollRequest,
      surfaceSessionKey,
      view.authorized,
    ],
  );

  useEffect(() => {
    if (
      routeScrollKey === null ||
      routeJumpOffset === null ||
      projection === null ||
      projection.plainText.length === 0
    ) {
      return;
    }
    const estimatedProgress = Math.max(
      0,
      Math.min(1, routeJumpOffset / projection.plainText.length),
    );
    progressControllerRef.current?.handleProgrammaticJump(estimatedProgress);
  }, [projection, routeJumpOffset, routeScrollKey]);

  const jumpToOffset = useCallback(
    (offset: number) => {
      if (readerDocumentKey.length === 0) return;
      const estimatedProgress =
        projection !== null && projection.plainText.length > 0
          ? Math.max(0, Math.min(1, offset / projection.plainText.length))
          : 0;
      progressControllerRef.current?.handleProgrammaticJump(estimatedProgress);
      setScrollState((prev) =>
        applyManualReaderScrollJump(
          reconcileReaderScrollState(prev, {
            documentKey: readerDocumentKey,
            routeKey: routeScrollKey,
            routeJumpOffset,
          }),
          { documentKey: readerDocumentKey, offset },
        ),
      );
    },
    [projection, readerDocumentKey, routeJumpOffset, routeScrollKey],
  );

  const handleReturnToSaved = useCallback(() => {
    if (readerDocumentKey.length === 0) return;
    rebasedInitialLegacyRef.current = false;
    const saved = dualProgress.savedProgress;
    const savedUnit = savedProgressUnitRef.current;
    const savedMedia = savedMediaAnchorRef.current;
    const mediaAnchor =
      savedUnit === "utf16" &&
      savedMedia !== null &&
      Math.abs(saved - savedMedia.progress) <= 0.000001
        ? savedMedia.anchor
        : undefined;
    if (savedUnit !== "scroll") {
      progressControllerRef.current?.handleProgrammaticJump(saved);
    }
    setScrollState((prev) =>
      applyManualReaderScrollJump(
        reconcileReaderScrollState(prev, {
          documentKey: readerDocumentKey,
          routeKey: routeScrollKey,
          routeJumpOffset,
        }),
        {
          documentKey: readerDocumentKey,
          offset: 0,
          progress: saved,
          progressUnit: savedUnit,
          ...(mediaAnchor !== undefined ? { mediaAnchor } : {}),
        },
      ),
    );
  }, [
    dualProgress.savedProgress,
    readerDocumentKey,
    routeJumpOffset,
    routeScrollKey,
  ]);

  const handleSetSavedHere = useCallback(() => {
    savedProgressUnitRef.current = "utf16";
    rebasedLegacyScrollRequestIdRef.current = null;
    rebasedInitialLegacyRef.current = false;
    savedMediaAnchorRef.current = null;
    progressControllerRef.current?.setSavedHere();
  }, []);

  const handleStepMatch = useCallback(
    (delta: number) => {
      if (matches.length === 0) return;
      const nextIdx =
        (activeMatchIndex + delta + matches.length) % matches.length;
      setActiveMatchIndex(nextIdx);
      const target = matches[nextIdx];
      if (target !== undefined) {
        jumpToOffset(target.startOffset);
      }
    },
    [activeMatchIndex, jumpToOffset, matches],
  );

  const downloadMeta = describeDownloadState(
    view.downloadState,
    palette.colorScheme,
  );
  const progressPercent = Math.round(dualProgress.currentProgress * 100);
  const isChromeVisible = resolveQuietChromeVisible({
    userChromeVisible: chromeVisible,
    hasOpenDrawer,
    hasSelection: selection !== null,
    hasProjection: projection !== null,
  });

  useEffect(() => {
    if (prevChromeVisibleRef.current === null) {
      prevChromeVisibleRef.current = isChromeVisible;
      return;
    }
    if (prevChromeVisibleRef.current !== isChromeVisible) {
      prevChromeVisibleRef.current = isChromeVisible;
      if (isChromeVisible) {
        focusAccessibilityNode(
          tocTriggerRef.current,
          "Reader controls visible",
        );
      } else {
        AccessibilityInfo.announceForAccessibility("Reader controls hidden");
      }
    }
  }, [isChromeVisible]);

  const closeOpenReaderPanel = useCallback(() => {
    if (showPrefs) {
      setShowPrefs(false);
      focusAccessibilityNode(prefsTriggerRef.current, "Preferences closed");
      return;
    }
    if (showFind) {
      setShowFind(false);
      setFindQuery("");
      focusAccessibilityNode(findTriggerRef.current, "Find bar closed");
      return;
    }
    if (showToc) {
      setShowToc(false);
      focusAccessibilityNode(tocTriggerRef.current, "Table of contents closed");
      return;
    }
    if (showHighlights) {
      setShowHighlights(false);
      setFocusedHighlightId(null);
      focusAccessibilityNode(
        highlightsTriggerRef.current,
        "Highlights panel closed",
      );
    }
  }, [showFind, showHighlights, showPrefs, showToc]);

  useAndroidBackLayers(() => [
    {
      kind: "selection",
      active: selection !== null,
      id: "reader-selection",
      dismiss: () => {
        setBoundSelection(null);
        setNoteDraft("");
      },
      returnFocus: () => {
        focusAccessibilityNode(
          highlightsTriggerRef.current ?? tocTriggerRef.current,
          "Selection cleared",
        );
      },
    },
    {
      kind: "reader_panel",
      active: hasOpenDrawer,
      id: showPrefs
        ? "reader-prefs"
        : showFind
          ? "reader-find"
          : showToc
            ? "reader-toc"
            : "reader-highlights",
      dismiss: closeOpenReaderPanel,
    },
    {
      kind: "router",
      active: typeof router.canGoBack === "function" && router.canGoBack(),
      id: "reader-router-back",
      dismiss: () => {
        router.back();
      },
    },
  ]);

  if (!view.authorized) {
    return (
      <View
        style={[styles.centeredState, { backgroundColor: palette.background }]}
      >
        <Stack.Screen
          options={{ title: "Reader", headerBackTitle: "Library" }}
        />
        <Text style={[styles.stateTitle, { color: palette.text }]}>
          Sign in to read your Space
        </Text>
        <Text style={[styles.stateBody, { color: palette.textMuted }]}>
          Verify your active Space from Library before opening offline
          Documents.
        </Text>
      </View>
    );
  }

  const quietTopInset =
    !isChromeVisible && Platform.OS === "android"
      ? (StatusBar.currentHeight ?? 24)
      : 0;

  return (
    <SafeAreaView
      style={[
        styles.container,
        { backgroundColor: palette.background, paddingTop: quietTopInset },
      ]}
    >
      <Stack.Screen
        options={{
          title: view.document?.title ?? "Reader",
          headerBackTitle: "Library",
          headerShown: isChromeVisible,
        }}
      />

      {isChromeVisible ? (
        <View
          testID="reader-toolbar"
          style={[
            styles.toolbar,
            {
              backgroundColor: palette.surface,
              borderBottomColor: palette.border,
            },
          ]}
        >
          <View style={styles.toolbarStatusGroup}>
            <View
              style={[
                styles.downloadPill,
                {
                  backgroundColor: downloadMeta.backgroundColor,
                  borderColor: downloadMeta.borderColor,
                },
              ]}
            >
              <Text
                style={[
                  styles.downloadPillText,
                  { color: downloadMeta.textColor },
                ]}
              >
                {downloadMeta.label}
              </Text>
            </View>
            <Text style={[styles.progressLabel, { color: palette.textMuted }]}>
              {String(progressPercent)}%
            </Text>
          </View>

          <View
            testID="reader-toolbar-actions"
            style={styles.toolbarActionsGroup}
          >
            <Pressable
              ref={tocTriggerRef}
              accessibilityRole="button"
              accessibilityLabel="Table of contents"
              accessibilityState={{ expanded: showToc }}
              onPress={() => {
                setShowToc((prev) => !prev);
                setShowFind(false);
                setShowPrefs(false);
                setShowHighlights(false);
              }}
              style={[
                styles.toolButton,
                {
                  borderColor: showToc ? palette.accent : palette.border,
                  backgroundColor: palette.surfaceSubtle,
                },
              ]}
            >
              <Text style={[styles.toolButtonText, { color: palette.text }]}>
                TOC
              </Text>
            </Pressable>

            <Pressable
              ref={findTriggerRef}
              accessibilityRole="button"
              accessibilityLabel="Find in Document"
              accessibilityState={{ expanded: showFind }}
              onPress={() => {
                setShowFind((prev) => !prev);
                setShowPrefs(false);
                setShowToc(false);
                setShowHighlights(false);
              }}
              style={[
                styles.toolButton,
                {
                  borderColor: showFind ? palette.accent : palette.border,
                  backgroundColor: palette.surfaceSubtle,
                },
              ]}
            >
              <Text style={[styles.toolButtonText, { color: palette.text }]}>
                Find
              </Text>
            </Pressable>

            <Pressable
              ref={prefsTriggerRef}
              accessibilityRole="button"
              accessibilityLabel="Reader typography preferences"
              accessibilityState={{ expanded: showPrefs }}
              onPress={() => {
                setShowPrefs((prev) => !prev);
                setShowFind(false);
                setShowToc(false);
                setShowHighlights(false);
              }}
              style={[
                styles.toolButton,
                {
                  borderColor: showPrefs ? palette.accent : palette.border,
                  backgroundColor: palette.surfaceSubtle,
                },
              ]}
            >
              <Text style={[styles.toolButtonText, { color: palette.text }]}>
                Aa
              </Text>
            </Pressable>

            <Pressable
              ref={highlightsTriggerRef}
              accessibilityRole="button"
              accessibilityLabel="Document Highlights"
              accessibilityState={{ expanded: showHighlights }}
              onPress={() => {
                setShowHighlights((prev) => !prev);
                setShowFind(false);
                setShowPrefs(false);
                setShowToc(false);
              }}
              style={[
                styles.toolButton,
                {
                  borderColor: showHighlights ? palette.accent : palette.border,
                  backgroundColor: palette.surfaceSubtle,
                },
              ]}
            >
              <Text style={[styles.toolButtonText, { color: palette.text }]}>
                HL ({String(resolvedHighlights.items.length)})
              </Text>
            </Pressable>

            {safeSourceUrl !== null ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Open original source"
                onPress={handleOpenSource}
                style={[
                  styles.toolButton,
                  {
                    borderColor: palette.border,
                    backgroundColor: palette.surfaceSubtle,
                  },
                ]}
              >
                <Text style={[styles.toolButtonText, { color: palette.text }]}>
                  Source
                </Text>
              </Pressable>
            ) : null}

            {view.triage !== null && view.triage.documentId === documentId ? (
              <ReaderArchiveControls
                key={`${view.triage.spaceId}:${documentId}`}
                triage={view.triage}
                onDeleted={() => {
                  if (router.canGoBack?.()) router.back();
                  else router.replace("/(tabs)/library");
                }}
                sessionUserId={sessionUserId}
                palette={palette}
              />
            ) : null}
          </View>
        </View>
      ) : null}

      <ReaderDualProgressBar
        state={dualProgress}
        chromeVisible={isChromeVisible}
        explicitError={progressExplicitError}
        palette={palette}
        onReturnToSaved={handleReturnToSaved}
        onSetSavedHere={handleSetSavedHere}
      />

      {statusNotice !== null ? (
        <View
          style={[
            styles.noticeBanner,
            {
              backgroundColor: palette.surface,
              borderBottomColor: palette.border,
            },
          ]}
        >
          <Text
            accessibilityLiveRegion="polite"
            style={[styles.noticeText, { color: palette.accent }]}
          >
            {statusNotice}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Dismiss notice"
            onPress={() => setStatusNotice(null)}
          >
            <Text style={[styles.noticeDismiss, { color: palette.textMuted }]}>
              Dismiss
            </Text>
          </Pressable>
        </View>
      ) : null}

      {pendingHighlightUndo !== null ? (
        <View style={styles.undoWrap}>
          <HighlightUndoBar
            entry={pendingHighlightUndo}
            sessionUserId={sessionUserId}
            onRestored={(message) => {
              setStatusNotice(message);
              reloadView();
            }}
            onError={(message) => setStatusNotice(message)}
            onDismiss={() => setPendingHighlightUndo(null)}
          />
        </View>
      ) : null}

      {showPrefs ? (
        <ReaderPreferencesSheet
          preferences={preferences}
          palette={palette}
          onChange={handleChangePreferences}
          onClose={() => {
            setShowPrefs(false);
            focusAccessibilityNode(prefsTriggerRef.current);
          }}
        />
      ) : null}

      {showToc ? (
        <ReaderTocDrawer
          items={tocItems}
          palette={palette}
          onSelectItem={(item) => {
            jumpToOffset(item.startOffset);
            setShowToc(false);
            focusAccessibilityNode(tocTriggerRef.current);
          }}
          onClose={() => {
            setShowToc(false);
            focusAccessibilityNode(tocTriggerRef.current);
          }}
        />
      ) : null}

      {showFind ? (
        <ReaderFindBar
          query={findQuery}
          matchCount={matches.length}
          activeIndex={
            matches.length > 0 ? activeMatchIndex % matches.length : 0
          }
          palette={palette}
          onChangeQuery={(nextQuery) => {
            setFindQuery(nextQuery);
            setActiveMatchIndex(0);
            if (projection !== null && nextQuery.trim().length > 0) {
              const first = findReaderMatches(
                projection.plainText,
                nextQuery,
              )[0];
              if (first !== undefined) {
                jumpToOffset(first.startOffset);
              }
            }
          }}
          onPrev={() => handleStepMatch(-1)}
          onNext={() => handleStepMatch(1)}
          onClose={() => {
            setShowFind(false);
            setFindQuery("");
            focusAccessibilityNode(findTriggerRef.current);
          }}
        />
      ) : null}

      {showHighlights ? (
        <ReaderHighlightsDrawer
          items={resolvedHighlights.items}
          palette={palette}
          focusedHighlightId={focusedHighlightId}
          onSelectHighlight={(offset) => {
            jumpToOffset(offset);
            setShowHighlights(false);
            focusAccessibilityNode(highlightsTriggerRef.current);
          }}
          renderItemActions={(item) => (
            <HighlightActionsMenu
              highlight={{
                id: item.id,
                documentId: view.document?.id ?? documentId,
                text: item.text,
                note: item.note,
                color: item.color ?? null,
                sourceTitle: view.document?.title ?? null,
                author: view.document?.author ?? item.attributedTo ?? null,
                locator: item.locator ?? null,
                enrolment: item.enrolment,
                enrolled: item.enrolled,
                paused: item.paused,
                projectIds: item.projectIds,
                isStandalone: false,
              }}
              sessionUserId={sessionUserId}
              onNotice={setStatusNotice}
              onDeleted={(undo) => {
                setPendingHighlightUndo(undo);
                setStatusNotice(undo.message);
              }}
              onChanged={reloadView}
              menuKey={item.rowKey ?? item.id}
              onModalActiveChange={trackActiveHighlight}
            />
          )}
          onClose={() => {
            setShowHighlights(false);
            focusedHighlightIdRef.current = null;
            setFocusedHighlightId(null);
            focusAccessibilityNode(highlightsTriggerRef.current);
          }}
        />
      ) : null}

      {projection !== null ? (
        <ReaderSurface
          key={readerDocumentKey}
          documentKey={readerDocumentKey}
          plainText={projection.plainText}
          blocks={projection.blocks}
          media={nativeMedia}
          mediaSlots={projection.media}
          highlights={resolvedHighlights.spans}
          matches={matchSpans}
          scrollRequest={activeScrollRequest}
          initialProgress={effectiveInitialProgress}
          initialProgressUnit={effectiveInitialProgressUnit}
          legacySavedProgress={legacySavedProgressForRoute}
          preferences={preferences}
          palette={palette}
          onSelectionChange={(nextSelection) => {
            if (
              activeSurfaceToken === 0 ||
              activeSurfaceTokenRef.current !== activeSurfaceToken ||
              activeSurfaceKeyRef.current !== surfaceSessionKey
            ) {
              return;
            }
            if (
              activeDocumentId.length > 0 &&
              activeSnapshotId.length > 0 &&
              nextSelection.endOffset > nextSelection.startOffset &&
              nextSelection.exact.trim().length > 0
            ) {
              setBoundSelection({
                documentId: activeDocumentId,
                snapshotId: activeSnapshotId,
                payload: nextSelection,
              });
            } else {
              setBoundSelection(null);
            }
          }}
          onHighlightAction={(actionSelection) => {
            if (
              activeSurfaceToken === 0 ||
              activeSurfaceTokenRef.current !== activeSurfaceToken ||
              activeSurfaceKeyRef.current !== surfaceSessionKey
            ) {
              return;
            }
            handleSaveSelection(actionSelection, selectedColor, "", {
              documentId: activeDocumentId,
              snapshotId: activeSnapshotId,
              surfaceToken: activeSurfaceToken,
            });
          }}
          onScrollProgress={(nextProgress, meta) => {
            if (
              activeSurfaceToken === 0 ||
              activeSurfaceTokenRef.current !== activeSurfaceToken ||
              activeSurfaceKeyRef.current !== surfaceSessionKey
            ) {
              return;
            }
            handleScrollProgress(nextProgress, meta);
          }}
          onScrollJumpSettled={handleScrollJumpSettled}
          onInitialProgressSettled={handleInitialProgressSettled}
          onViewportProgressChange={handleViewportProgressChange}
          onRetryMedia={(mediaId) => {
            if (
              activeSurfaceToken === 0 ||
              activeSurfaceTokenRef.current !== activeSurfaceToken ||
              activeSurfaceKeyRef.current !== surfaceSessionKey
            ) {
              return;
            }
            handleRetryMedia(mediaId);
          }}
          onHighlightTap={(tap) => {
            if (
              activeSurfaceToken === 0 ||
              activeSurfaceTokenRef.current !== activeSurfaceToken ||
              activeSurfaceKeyRef.current !== surfaceSessionKey
            ) {
              return;
            }
            handleHighlightTap(tap);
          }}
          onBackgroundTap={() => {
            if (
              activeSurfaceToken === 0 ||
              activeSurfaceTokenRef.current !== activeSurfaceToken ||
              activeSurfaceKeyRef.current !== surfaceSessionKey
            ) {
              return;
            }
            handleBackgroundTap();
          }}
        />
      ) : (
        <View style={styles.offlineContainer}>
          <View
            style={[
              styles.offlineCard,
              {
                backgroundColor: palette.surface,
                borderColor: palette.border,
              },
            ]}
          >
            <Text style={[styles.stateTitle, { color: palette.text }]}>
              {view.downloadState === "evicted"
                ? "Article body evicted"
                : "Article not downloaded"}
            </Text>
            <Text style={[styles.stateBody, { color: palette.textMuted }]}>
              {downloadMeta.detail}
            </Text>
            {refetchError !== null ? (
              <Text style={[styles.errorText, { color: tokens.colors.danger }]}>
                {refetchError}
              </Text>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Download article body"
              disabled={refetching}
              onPress={() => void handleDownloadSnapshot()}
              style={[
                styles.primaryButton,
                { backgroundColor: palette.accent },
              ]}
            >
              {refetching ? (
                <ActivityIndicator color={palette.onAccent} />
              ) : (
                <Text
                  style={[
                    styles.primaryButtonText,
                    { color: palette.onAccent },
                  ]}
                >
                  {view.downloadState === "evicted"
                    ? "Re-download Snapshot"
                    : "Download Snapshot"}
                </Text>
              )}
            </Pressable>
          </View>

          <ReaderHighlightsDrawer
            items={resolvedHighlights.items}
            palette={palette}
            renderItemActions={(item) => (
              <HighlightActionsMenu
                highlight={{
                  id: item.id,
                  documentId: view.document?.id ?? documentId,
                  text: item.text,
                  note: item.note,
                  color: item.color ?? null,
                  sourceTitle: view.document?.title ?? null,
                  author: view.document?.author ?? item.attributedTo ?? null,
                  locator: item.locator ?? null,
                  enrolment: item.enrolment,
                  enrolled: item.enrolled,
                  paused: item.paused,
                  projectIds: item.projectIds,
                  isStandalone: false,
                }}
                sessionUserId={sessionUserId}
                onNotice={setStatusNotice}
                onDeleted={(undo) => {
                  setPendingHighlightUndo(undo);
                  setStatusNotice(undo.message);
                }}
                onChanged={reloadView}
                menuKey={item.rowKey ?? item.id}
                onModalActiveChange={trackActiveHighlight}
              />
            )}
          />
        </View>
      )}

      {selection !== null && projection !== null ? (
        <View
          style={[
            styles.selectionSheet,
            {
              backgroundColor: palette.surface,
              borderTopColor: palette.border,
            },
          ]}
        >
          <Text
            numberOfLines={2}
            style={[styles.selectionPreview, { color: palette.text }]}
          >
            {selection.exact}
          </Text>
          <View style={styles.swatchRow}>
            {HIGHLIGHT_SWATCHES.map((swatch) => {
              const active = selectedColor === swatch.color;
              return (
                <Pressable
                  key={swatch.color}
                  accessibilityRole="button"
                  accessibilityLabel={`Highlight color ${swatch.label}`}
                  accessibilityState={{ selected: active }}
                  onPress={() => setSelectedColor(swatch.color)}
                  style={[
                    styles.swatch,
                    {
                      backgroundColor: swatch.fill,
                      borderColor: active ? palette.text : "transparent",
                    },
                  ]}
                />
              );
            })}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Memorise selection"
              onPress={() => {
                if (
                  !projection ||
                  activeDocumentId !== activeDocumentIdRef.current ||
                  activeSnapshotId !== activeSnapshotIdRef.current
                )
                  return;
                const anchor = mapNativeSelection({
                  snapshotId: activeSnapshotId,
                  plainText: projection.plainText,
                  startOffset: selection.startOffset,
                  endOffset: selection.endOffset,
                  exact: selection.exact,
                });
                if (!anchor.ok) {
                  setStatusNotice("Select the passage again.");
                  return;
                }
                setMemorise({
                  kind: "selection",
                  documentId: activeDocumentId,
                  anchor: anchor.value,
                  color: selectedColor,
                  note: noteDraft.trim() || null,
                });
              }}
              style={[
                styles.saveHighlightButton,
                { backgroundColor: palette.surfaceSubtle },
              ]}
            >
              <Text style={[styles.saveHighlightText, { color: palette.text }]}>
                Memorise
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Save Highlight"
              onPress={() =>
                handleSaveSelection(selection, selectedColor, noteDraft, {
                  documentId: activeDocumentId,
                  snapshotId: activeSnapshotId,
                })
              }
              style={[
                styles.saveHighlightButton,
                { backgroundColor: palette.accent },
              ]}
            >
              <Text
                style={[styles.saveHighlightText, { color: palette.onAccent }]}
              >
                Highlight
              </Text>
            </Pressable>
          </View>
          <MobileMarkdownEditor
            value={noteDraft}
            onChange={setNoteDraft}
            documentKey={`reader-hl:${activeDocumentId || "none"}:${activeSnapshotId || "none"}:${selection.startOffset}:${selection.endOffset}`}
            placeholder="Optional Highlight note..."
            variant="compact"
            minHeight={88}
            accessibilityLabel="Highlight note editor"
          />
        </View>
      ) : null}
      {memorise && sessionUserId ? (
        <MobileMemoriseSheet
          source={memorise}
          sessionUserId={sessionUserId}
          onClose={() => setMemorise(null)}
          onSaved={() => {
            setMemorise(null);
            setBoundSelection(null);
            setNoteDraft("");
            void syncActiveMobileSpace().then(
              () => reloadView(),
              () =>
                setStatusNotice(
                  "Card saved. Sync to update Review on this device.",
                ),
            );
          }}
        />
      ) : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  centeredState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
    gap: 8,
  },
  toolbar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: 1,
    rowGap: 8,
    columnGap: 8,
  },
  toolbarStatusGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  toolbarActionsGroup: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
  },
  downloadPill: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: 1,
  },
  downloadPillText: {
    fontSize: 11,
    fontWeight: "600",
  },
  progressLabel: {
    fontSize: 12,
    fontWeight: "500",
  },
  toolButton: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 7,
    borderWidth: 1,
  },
  toolButtonText: {
    fontSize: 12,
    fontWeight: "600",
  },
  noticeBanner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  noticeText: {
    fontSize: 12,
    fontWeight: "500",
  },
  noticeDismiss: {
    fontSize: 12,
    fontWeight: "600",
  },
  offlineContainer: {
    flex: 1,
    paddingTop: 14,
    gap: 10,
  },
  offlineCard: {
    marginHorizontal: 14,
    padding: 16,
    borderRadius: 12,
    borderWidth: 1,
    gap: 10,
  },
  stateTitle: {
    fontSize: 16,
    fontWeight: "600",
  },
  stateBody: {
    fontSize: 14,
    lineHeight: 20,
  },
  errorText: {
    fontSize: 13,
  },
  primaryButton: {
    borderRadius: 8,
    paddingVertical: 10,
    paddingHorizontal: 14,
    alignItems: "center",
  },
  primaryButtonText: {
    fontSize: 14,
    fontWeight: "600",
  },
  selectionSheet: {
    borderTopWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 8,
  },
  selectionPreview: {
    fontSize: 13,
    lineHeight: 18,
    fontStyle: "italic",
  },
  swatchRow: {
    flexWrap: "wrap",
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  swatch: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 2,
  },
  noteInput: {
    flex: 1,
    minHeight: 38,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    fontSize: 13,
  },
  saveHighlightButton: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
  },
  saveHighlightText: {
    fontSize: 13,
    fontWeight: "600",
  },
  undoWrap: {
    paddingHorizontal: 14,
    paddingTop: 8,
  },
});
