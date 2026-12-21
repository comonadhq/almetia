import { Link, useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { DocumentRow } from "@/components/DocumentRow";
import {
  FailedSyncBanner,
  PendingRemovals,
} from "@/components/FailedSyncBanner";
import {
  HighlightActionsMenu,
  HighlightUndoBar,
  type PendingHighlightUndo,
  useStableHighlightRowKeys,
} from "@/components/HighlightActionsMenu";
import { MobileQuoteOfTheDayCard } from "@/components/MobileQuoteOfTheDayCard";
import { UndoToast, useDocumentRowActions } from "@/components/UndoToast";
import { MobileMarkdownContent } from "@/components/markdown/MobileMarkdownContent";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { DEFAULT_MOBILE_API_URL } from "@/lib/auth/supabase";
import {
  discardFailedOutboxEntry,
  retryFailedOutboxEntry,
} from "@/lib/failed-outbox";
import { getMobileSpaceStore } from "@/lib/local-db";
import {
  type HighlightContextLinkResolution,
  verifyHighlightContextLink,
} from "@/lib/mobile-highlight-actions";
import { createExpoMediaFileBackend } from "@/lib/mobile-media-fs";
import {
  type MobileTodayView,
  readVerifiedMobileTodayView,
} from "@/lib/mobile-parity";
import { filterVisibleMobileTodayQuote } from "@/lib/mobile-quote";
import {
  refreshLibraryView,
  resolveAuthorizedMobileSpaceId,
  subscribeMobileSpaceView,
} from "@/lib/mobile-space-view";
import {
  confirmPendingSpaceSwitchChanges,
  syncActiveMobileSpace,
} from "@/lib/sync-active-space";
import { useMobileTodayQuote } from "@/lib/use-mobile-quote";
import { useMobileTheme } from "@/theme/theme-context";

export default function MobileTodayScreen() {
  const router = useRouter();
  const { session, userEmail } = useMobileAuth();
  const { tokens } = useMobileTheme();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const sessionUserIdRef = useRef<string | null>(sessionUserId);
  const lastSessionUserIdRef = useRef<string | null>(sessionUserId);
  const accessTokenRef = useRef<string | null>(session?.access_token ?? null);
  const mountedRef = useRef(true);
  const hasPinnedHighlightOverflowRef = useRef(false);
  const reloadRef = useRef<() => void>(() => {});

  const [today, setToday] = useState<MobileTodayView | null>(null);
  const {
    rowKeys: stableHighlightRowKeys,
    getActiveHighlightIds,
    trackActiveHighlight,
    reconcilePromotions: reconcileHighlightRowKeys,
    reset: resetHighlightRowKeys,
  } = useStableHighlightRowKeys();
  const [refreshing, setRefreshing] = useState(false);
  const [busyOutboxId, setBusyOutboxId] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [highlightNotice, setHighlightNotice] = useState<string | null>(null);
  const [pendingHighlightUndo, setPendingHighlightUndo] =
    useState<PendingHighlightUndo | null>(null);
  const todayQuote = useMobileTodayQuote({
    sessionUserId,
    spaceId: today?.authorized ? today.spaceId : null,
    authToken: session?.access_token ?? null,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    sessionUserIdRef.current = sessionUserId;
    accessTokenRef.current = session?.access_token ?? null;
  }, [session?.access_token, sessionUserId]);

  const reload = useCallback(() => {
    const nextToday = readVerifiedMobileTodayView({
      sessionUserId: sessionUserIdRef.current,
      getStore: getMobileSpaceStore,
      pinnedHighlightIds: getActiveHighlightIds(),
    });
    hasPinnedHighlightOverflowRef.current =
      nextToday.recentHighlights.length > 5;
    const nextSpaceId = nextToday.authorized ? nextToday.spaceId : null;
    const nextHighlightIds = nextToday.recentHighlights.map((hl) => hl.id);
    if (nextSpaceId !== null) {
      reconcileHighlightRowKeys({
        spaceId: nextSpaceId,
        nextIds: nextHighlightIds,
        resolveCreatedHighlightId: (spaceId, draftId) =>
          getMobileSpaceStore().resolveCreatedHighlightId(spaceId, draftId),
        isCreatedHighlightDeduplicated: (spaceId, draftId) =>
          getMobileSpaceStore().isCreatedHighlightDeduplicated(
            spaceId,
            draftId,
          ),
      });
    } else {
      resetHighlightRowKeys();
    }
    setToday(nextToday);
  }, [getActiveHighlightIds, reconcileHighlightRowKeys, resetHighlightRowKeys]);

  useEffect(() => {
    reloadRef.current = reload;
  }, [reload]);

  const handleHighlightModalActiveChange = useCallback(
    (highlightId: string, active: boolean) => {
      trackActiveHighlight(highlightId, active);
      if (!active && hasPinnedHighlightOverflowRef.current) {
        queueMicrotask(() => {
          if (
            mountedRef.current &&
            hasPinnedHighlightOverflowRef.current &&
            getActiveHighlightIds().length === 0
          ) {
            reloadRef.current();
          }
        });
      }
    },
    [getActiveHighlightIds, trackActiveHighlight],
  );

  useEffect(() => subscribeMobileSpaceView(reload), [reload]);

  useFocusEffect(
    useCallback(() => {
      reload();
    }, [reload]),
  );

  useEffect(() => {
    if (lastSessionUserIdRef.current !== sessionUserId) {
      lastSessionUserIdRef.current = sessionUserId;
      resetHighlightRowKeys();
    }
    reload();
  }, [reload, resetHighlightRowKeys, sessionUserId]);

  const handleSync = useCallback(async () => {
    const activeUserId = sessionUserIdRef.current;
    if (activeUserId === null) return;
    setRefreshing(true);
    setSyncError(null);
    try {
      const outcome = await refreshLibraryView({
        sessionUserId: activeUserId,
        getCurrentSessionUserId: () => sessionUserIdRef.current,
        getStore: getMobileSpaceStore,
        sync: () =>
          syncActiveMobileSpace({
            expectedUserId: activeUserId,
            confirmPendingChanges: confirmPendingSpaceSwitchChanges,
          }),
      });
      reload();
      await todayQuote.refresh({ silent: true });
      if (outcome.syncError !== null) {
        setSyncError(outcome.syncError);
      }
    } finally {
      setRefreshing(false);
    }
  }, [reload, todayQuote.refresh]);

  const handleRetryFailed = useCallback(
    async (id: string) => {
      const activeUserId = sessionUserIdRef.current;
      if (activeUserId === null) return;
      setBusyOutboxId(id);
      try {
        const store = getMobileSpaceStore();
        await retryFailedOutboxEntry({
          store,
          id,
          sync: async () => {
            await handleSync();
          },
        });
        reload();
      } finally {
        setBusyOutboxId(null);
      }
    },
    [handleSync, reload],
  );

  const handleDiscardFailed = useCallback(
    (id: string) => {
      const activeUserId = sessionUserIdRef.current;
      if (activeUserId === null) return;
      const store = getMobileSpaceStore();
      const spaceId = resolveAuthorizedMobileSpaceId({
        sessionUserId: activeUserId,
        getStore: () => store,
      });
      if (spaceId === null) return;
      discardFailedOutboxEntry(store, id);
      reload();
    },
    [reload],
  );

  const getSessionUserId = useCallback(() => sessionUserIdRef.current, []);
  const getAuthToken = useCallback(() => accessTokenRef.current, []);
  const rowActions = useDocumentRowActions({
    getSessionUserId,
    getAuthToken,
    apiBaseUrl: DEFAULT_MOBILE_API_URL,
    getStore: getMobileSpaceStore,
    getFileBackend: createExpoMediaFileBackend,
    spaceId: today?.authorized ? today.spaceId : null,
    onReload: reload,
  });
  const pinnedIds = rowActions.readPinnedIds();

  const handleOpenDocument = useCallback(
    (documentId: string) => {
      router.push({ pathname: "/document/[id]", params: { id: documentId } });
    },
    [router],
  );

  const handleHighlightContext = useCallback(
    (resolution: HighlightContextLinkResolution) => {
      switch (resolution.kind) {
        case "document_highlight":
          if (resolution.warning === "snapshot_evicted") {
            setHighlightNotice(
              "Article body was evicted locally. Opening Document to re-download.",
            );
          }
          router.push({
            pathname: "/document/[id]",
            params: {
              id: resolution.documentId,
              highlightId: resolution.highlightId,
            },
          });
          return;
        case "standalone_highlight":
          router.push({
            pathname: "/highlights",
            params: { highlightId: resolution.highlightId },
          });
          return;
        case "unavailable":
          setHighlightNotice(resolution.message);
          return;
        default: {
          const exhaustive: never = resolution;
          return exhaustive;
        }
      }
    },
    [router],
  );

  const visibleTodayQuote =
    today?.authorized &&
    today.spaceId !== null &&
    todayQuote.activeQuote !== null
      ? filterVisibleMobileTodayQuote(
          todayQuote.activeQuote,
          getMobileSpaceStore(),
          today.spaceId,
        )
      : null;

  return (
    <ScrollView
      style={[styles.screen, { backgroundColor: tokens.colors.background }]}
      contentContainerStyle={styles.content}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => void handleSync()}
        />
      }
    >
      <View style={styles.headerRow}>
        <View>
          <Text style={[styles.heading, { color: tokens.colors.text }]}>
            Today
          </Text>
          <Text style={[styles.subheading, { color: tokens.colors.textMuted }]}>
            {today?.authorized
              ? `${String(today.reviewCounts.dueTotal)} review · ${String(today.inboxCount)} inbox`
              : "Sign in to sync your Space"}
          </Text>
        </View>
        <View style={styles.headerActions}>
          <Link href="/share" asChild>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Save link or passage"
              style={StyleSheet.flatten([
                styles.syncButton,
                {
                  borderColor: tokens.colors.border,
                  backgroundColor: tokens.colors.surfaceRaised,
                  borderRadius: tokens.radii.small,
                },
              ])}
            >
              <Text style={[styles.syncLabel, { color: tokens.colors.accent }]}>
                + Save
              </Text>
            </Pressable>
          </Link>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Sync Space"
            onPress={() => void handleSync()}
            style={[
              styles.syncButton,
              {
                borderColor: tokens.colors.border,
                backgroundColor: tokens.colors.surfaceRaised,
                borderRadius: tokens.radii.small,
              },
            ]}
          >
            <Text style={[styles.syncLabel, { color: tokens.colors.accent }]}>
              {refreshing ? "Syncing..." : "Sync"}
            </Text>
          </Pressable>
        </View>
      </View>

      {rowActions.actionNotice !== null ? (
        <Text style={[styles.syncLabel, { color: tokens.colors.accent }]}>
          {rowActions.actionNotice}
        </Text>
      ) : null}

      {highlightNotice !== null ? (
        <Text
          accessibilityLiveRegion="polite"
          style={[styles.syncLabel, { color: tokens.colors.accent }]}
        >
          {highlightNotice}
        </Text>
      ) : null}

      <HighlightUndoBar
        entry={pendingHighlightUndo}
        sessionUserId={sessionUserId}
        onRestored={(message) => {
          setHighlightNotice(message);
          reload();
        }}
        onError={(message) => setHighlightNotice(message)}
        onDismiss={() => setPendingHighlightUndo(null)}
      />

      <UndoToast
        entry={rowActions.undoEntry}
        onUndo={rowActions.handleUndo}
        onDismiss={rowActions.dismissUndo}
      />

      {syncError !== null ? (
        <Text style={[styles.errorText, { color: tokens.colors.danger }]}>
          {syncError}
        </Text>
      ) : null}

      <PendingRemovals sessionUserId={sessionUserId} />
      <FailedSyncBanner
        items={today?.failedItems ?? []}
        busyId={busyOutboxId}
        isSyncing={refreshing}
        onRetry={(id) => void handleRetryFailed(id)}
        onDiscard={handleDiscardFailed}
      />

      {!today?.authorized ? (
        <View
          style={[
            styles.card,
            {
              backgroundColor: tokens.colors.surface,
              borderColor: tokens.colors.border,
              borderRadius: tokens.radii.medium,
            },
          ]}
        >
          <Text style={[styles.cardTitle, { color: tokens.colors.text }]}>
            Sign in to view your Space
          </Text>
          <Text style={[styles.cardBody, { color: tokens.colors.textMuted }]}>
            Connect your Almetia account to review due items, triage Inbox, and
            read offline.
          </Text>
          <Link href="/login" asChild>
            <Pressable
              accessibilityRole="button"
              style={StyleSheet.flatten([
                styles.primaryButton,
                {
                  backgroundColor: tokens.colors.accent,
                  borderRadius: tokens.radii.small,
                },
              ])}
            >
              <Text
                style={[styles.primaryLabel, { color: tokens.colors.onAccent }]}
              >
                Sign in
              </Text>
            </Pressable>
          </Link>
        </View>
      ) : (
        <>
          {visibleTodayQuote !== null ? (
            <MobileQuoteOfTheDayCard
              quote={visibleTodayQuote}
              clearing={todayQuote.busy && todayQuote.busyAction === "clear"}
              errorMessage={todayQuote.error}
              onClear={() => {
                void todayQuote.clearDisplayed(visibleTodayQuote);
              }}
              onOpenVerified={
                visibleTodayQuote.kind === "highlight"
                  ? () => {
                      const resolution = verifyHighlightContextLink(
                        {
                          sessionUserId: sessionUserIdRef.current,
                          getStore: getMobileSpaceStore,
                        },
                        {
                          highlightId: visibleTodayQuote.subject.highlightId,
                          expectedDocumentId: visibleTodayQuote.documentId,
                        },
                      );
                      handleHighlightContext(resolution);
                    }
                  : undefined
              }
            />
          ) : null}

          <View
            style={[
              styles.card,
              {
                backgroundColor: tokens.colors.surface,
                borderColor: tokens.colors.border,
                borderRadius: tokens.radii.medium,
              },
            ]}
          >
            <Text
              style={[styles.sectionKicker, { color: tokens.colors.textMuted }]}
            >
              DAILY REVIEW
            </Text>
            <Text style={[styles.heroNumber, { color: tokens.colors.text }]}>
              {String(today.reviewCounts.dueTotal)} ready today
            </Text>
            <Text style={[styles.cardBody, { color: tokens.colors.textMuted }]}>
              Recall {String(today.reviewCounts.recall)}
              {today.reviewCounts.totalDueRecall > today.reviewCounts.recall
                ? ` (${String(today.reviewCounts.totalDueRecall)} due)`
                : ""}{" "}
              · Rediscover {String(today.reviewCounts.rediscover)} · Reflect{" "}
              {String(today.reviewCounts.reflect)}
            </Text>
            <Link href="/(tabs)/review" asChild>
              <Pressable
                accessibilityRole="button"
                style={StyleSheet.flatten([
                  styles.primaryButton,
                  {
                    backgroundColor: tokens.colors.accent,
                    borderRadius: tokens.radii.small,
                  },
                ])}
              >
                <Text
                  style={[
                    styles.primaryLabel,
                    { color: tokens.colors.onAccent },
                  ]}
                >
                  Open Review
                </Text>
              </Pressable>
            </Link>
          </View>

          <View style={styles.sectionHeader}>
            <Text style={[styles.sectionTitle, { color: tokens.colors.text }]}>
              Inbox ({String(today.inboxCount)})
            </Text>
            <Link href="/(tabs)/inbox" asChild>
              <Pressable accessibilityRole="button">
                <Text
                  style={[styles.linkAction, { color: tokens.colors.accent }]}
                >
                  View all
                </Text>
              </Pressable>
            </Link>
          </View>

          {today.inboxItems.length === 0 ? (
            <Text
              style={[styles.emptyLine, { color: tokens.colors.textMuted }]}
            >
              Inbox is clear.
            </Text>
          ) : (
            today.inboxItems.map((doc) => (
              <DocumentRow
                key={doc.id}
                document={doc}
                isPinnedOffline={pinnedIds.has(doc.id)}
                onOpen={handleOpenDocument}
                onTriage={rowActions.handleTriage}
                onTogglePinOffline={rowActions.handleTogglePinOffline}
              />
            ))
          )}

          <View style={styles.sectionHeader}>
            <Text style={[styles.sectionTitle, { color: tokens.colors.text }]}>
              Continue Reading
            </Text>
            <Link href="/(tabs)/library" asChild>
              <Pressable accessibilityRole="button">
                <Text
                  style={[styles.linkAction, { color: tokens.colors.accent }]}
                >
                  Library
                </Text>
              </Pressable>
            </Link>
          </View>

          {today.continueReading.length === 0 ? (
            <Text
              style={[styles.emptyLine, { color: tokens.colors.textMuted }]}
            >
              No articles in progress yet.
            </Text>
          ) : (
            today.continueReading.map((doc) => (
              <DocumentRow
                key={doc.id}
                document={doc}
                showReadingStatus
                isPinnedOffline={pinnedIds.has(doc.id)}
                onOpen={handleOpenDocument}
                onTriage={rowActions.handleTriage}
                onTogglePinOffline={rowActions.handleTogglePinOffline}
              />
            ))
          )}

          <View style={styles.sectionHeader}>
            <Text style={[styles.sectionTitle, { color: tokens.colors.text }]}>
              Recent Highlights
            </Text>
            <Link href="/highlights" asChild>
              <Pressable accessibilityRole="button">
                <Text
                  style={[styles.linkAction, { color: tokens.colors.accent }]}
                >
                  All highlights
                </Text>
              </Pressable>
            </Link>
          </View>

          {today.recentHighlights.length === 0 ? (
            <Text
              style={[styles.emptyLine, { color: tokens.colors.textMuted }]}
            >
              No Highlights captured yet.
            </Text>
          ) : (
            today.recentHighlights.map((hl) => (
              <View
                key={stableHighlightRowKeys[hl.id] ?? hl.id}
                style={[
                  styles.rowCard,
                  {
                    backgroundColor: tokens.colors.surface,
                    borderColor: tokens.colors.border,
                    borderRadius: tokens.radii.medium,
                  },
                ]}
              >
                <Text
                  numberOfLines={3}
                  style={[styles.quoteText, { color: tokens.colors.text }]}
                >
                  {hl.text}
                </Text>
                {hl.note !== null && hl.note.trim().length > 0 ? (
                  <MobileMarkdownContent markdown={hl.note} compact />
                ) : null}
                <View style={styles.highlightFooter}>
                  <Pressable
                    accessibilityRole="link"
                    onPress={() => {
                      const resolution = verifyHighlightContextLink(
                        {
                          sessionUserId: sessionUserIdRef.current,
                          getStore: getMobileSpaceStore,
                        },
                        {
                          highlightId: hl.id,
                          expectedDocumentId: hl.documentId,
                        },
                      );
                      handleHighlightContext(resolution);
                    }}
                  >
                    <Text
                      style={[styles.rowMeta, { color: tokens.colors.accent }]}
                    >
                      {hl.sourceTitle}
                    </Text>
                  </Pressable>
                  <HighlightActionsMenu
                    highlight={{
                      id: hl.id,
                      documentId: hl.documentId,
                      text: hl.text,
                      note: hl.note,
                      color: hl.color,
                      sourceTitle: hl.sourceTitle,
                      author: hl.sourceAuthor,
                      locator: hl.locationStart ?? hl.attributedLocator,
                      enrolment: hl.enrolment,
                      enrolled: hl.enrolled,
                      paused: hl.paused,
                      projectIds: hl.projectIds,
                      isStandalone: hl.isStandalone,
                    }}
                    sessionUserId={sessionUserId}
                    showOpenContext
                    onNotice={setHighlightNotice}
                    onDeleted={(undo) => {
                      setPendingHighlightUndo(undo);
                      setHighlightNotice(undo.message);
                    }}
                    onOpenContext={handleHighlightContext}
                    onChanged={reload}
                    menuKey={stableHighlightRowKeys[hl.id] ?? hl.id}
                    onModalActiveChange={handleHighlightModalActiveChange}
                  />
                </View>
              </View>
            ))
          )}

          {today.activeProjects.length > 0 ? (
            <>
              <View style={styles.sectionHeader}>
                <Text
                  style={[styles.sectionTitle, { color: tokens.colors.text }]}
                >
                  Projects
                </Text>
                <Link href="/projects" asChild>
                  <Pressable accessibilityRole="button">
                    <Text
                      style={[
                        styles.linkAction,
                        { color: tokens.colors.accent },
                      ]}
                    >
                      View all
                    </Text>
                  </Pressable>
                </Link>
              </View>
              {today.activeProjects.map((project) => (
                <Link key={project.id} href={`/projects/${project.id}`} asChild>
                  <Pressable
                    style={StyleSheet.flatten([
                      styles.rowCard,
                      {
                        backgroundColor: tokens.colors.surface,
                        borderColor: tokens.colors.border,
                        borderRadius: tokens.radii.medium,
                      },
                    ])}
                  >
                    <Text
                      style={[styles.rowTitle, { color: tokens.colors.text }]}
                    >
                      {project.name}
                    </Text>
                    <Text
                      style={[
                        styles.rowMeta,
                        { color: tokens.colors.textMuted },
                      ]}
                    >
                      {String(project.documentCount)} docs ·{" "}
                      {String(project.highlightCount)} highlights ·{" "}
                      {String(project.noteCount)} notes
                    </Text>
                  </Pressable>
                </Link>
              ))}
            </>
          ) : null}
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 16, gap: 12, paddingBottom: 32 },
  headerRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  heading: { fontSize: 22, fontWeight: "700" },
  subheading: { fontSize: 13, marginTop: 2 },
  syncButton: { borderWidth: 1, paddingHorizontal: 12, paddingVertical: 6 },
  syncLabel: { fontSize: 13, fontWeight: "600" },
  errorText: { fontSize: 13 },
  card: { borderWidth: 1, padding: 14, gap: 8 },
  sectionKicker: { fontSize: 11, fontWeight: "700", letterSpacing: 0.6 },
  heroNumber: { fontSize: 24, fontWeight: "700" },
  cardTitle: { fontSize: 16, fontWeight: "600" },
  cardBody: { fontSize: 13, lineHeight: 19 },
  primaryButton: {
    paddingVertical: 10,
    paddingHorizontal: 14,
    alignItems: "center",
    marginTop: 4,
  },
  primaryLabel: { fontSize: 14, fontWeight: "600" },
  sectionHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginTop: 6,
  },
  sectionTitle: { fontSize: 16, fontWeight: "700" },
  linkAction: { fontSize: 13, fontWeight: "600" },
  emptyLine: { fontSize: 13 },
  rowCard: { borderWidth: 1, padding: 12, gap: 6 },
  rowBody: { gap: 4 },
  rowTitle: { fontSize: 15, fontWeight: "600", lineHeight: 20 },
  rowMeta: { fontSize: 12 },
  highlightFooter: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  quoteText: { fontSize: 14, lineHeight: 20 },
  triageRow: { flexDirection: "row", gap: 8, marginTop: 2 },
  chipButton: { borderWidth: 1, paddingHorizontal: 10, paddingVertical: 5 },
  chipText: { fontSize: 12, fontWeight: "600" },
});
