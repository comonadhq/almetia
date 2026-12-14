import { Link, useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { FailedSyncBanner } from "@/components/FailedSyncBanner";
import { MobileQuoteOfTheDayCard } from "@/components/MobileQuoteOfTheDayCard";
import { MobileMarkdownContent } from "@/components/markdown/MobileMarkdownContent";
import { useMobileAuth } from "@/lib/auth/auth-context";
import {
  discardFailedOutboxEntry,
  retryFailedOutboxEntry,
} from "@/lib/failed-outbox";
import { getMobileSpaceStore } from "@/lib/local-db";
import {
  formatBrainStatusLabel,
  formatDocumentKindLabel,
  type MobileTodayView,
  queueMobileDocumentTriage,
  readVerifiedMobileTodayView,
} from "@/lib/mobile-parity";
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
  const { session, userEmail } = useMobileAuth();
  const { tokens } = useMobileTheme();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const sessionUserIdRef = useRef<string | null>(sessionUserId);

  const [today, setToday] = useState<MobileTodayView | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busyOutboxId, setBusyOutboxId] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const todayQuote = useMobileTodayQuote({
    sessionUserId,
    spaceId: today?.authorized ? today.spaceId : null,
    authToken: session?.access_token ?? null,
  });

  useEffect(() => {
    sessionUserIdRef.current = sessionUserId;
  }, [sessionUserId]);

  const reload = useCallback(() => {
    setToday(
      readVerifiedMobileTodayView({
        sessionUserId: sessionUserIdRef.current,
        getStore: getMobileSpaceStore,
      }),
    );
  }, []);

  useEffect(() => subscribeMobileSpaceView(reload), [reload]);

  useFocusEffect(
    useCallback(() => {
      reload();
    }, [reload]),
  );

  useEffect(() => {
    reload();
  }, [reload, sessionUserId]);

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

  const handleQuickTriage = useCallback(
    (documentId: string, readingStatus: "later" | "archived") => {
      queueMobileDocumentTriage({
        sessionUserId: sessionUserIdRef.current,
        getStore: getMobileSpaceStore,
        documentId,
        readingStatus,
      });
      reload();
    },
    [reload],
  );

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

      {syncError !== null ? (
        <Text style={[styles.errorText, { color: tokens.colors.danger }]}>
          {syncError}
        </Text>
      ) : null}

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
              style={[
                styles.primaryButton,
                {
                  backgroundColor: tokens.colors.accent,
                  borderRadius: tokens.radii.small,
                },
              ]}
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
          {todayQuote.activeQuote !== null ? (
            <MobileQuoteOfTheDayCard
              quote={todayQuote.activeQuote}
              clearing={todayQuote.busy && todayQuote.busyAction === "clear"}
              errorMessage={todayQuote.error}
              onClear={() => {
                if (todayQuote.activeQuote !== null) {
                  void todayQuote.clearDisplayed(todayQuote.activeQuote);
                }
              }}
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
                style={[
                  styles.primaryButton,
                  {
                    backgroundColor: tokens.colors.accent,
                    borderRadius: tokens.radii.small,
                  },
                ]}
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
              <View
                key={doc.id}
                style={[
                  styles.rowCard,
                  {
                    backgroundColor: tokens.colors.surface,
                    borderColor: tokens.colors.border,
                    borderRadius: tokens.radii.medium,
                  },
                ]}
              >
                <Link href={`/document/${doc.id}`} asChild>
                  <Pressable style={styles.rowBody}>
                    <Text
                      numberOfLines={2}
                      style={[styles.rowTitle, { color: tokens.colors.text }]}
                    >
                      {doc.title}
                    </Text>
                    <Text
                      style={[
                        styles.rowMeta,
                        { color: tokens.colors.textMuted },
                      ]}
                    >
                      {formatDocumentKindLabel(doc.kind)}
                      {doc.author ? ` · ${doc.author}` : ""}
                    </Text>
                  </Pressable>
                </Link>
                <View style={styles.triageRow}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => handleQuickTriage(doc.id, "later")}
                    style={[
                      styles.chipButton,
                      {
                        borderColor: tokens.colors.border,
                        backgroundColor: tokens.colors.surfaceRaised,
                        borderRadius: tokens.radii.small,
                      },
                    ]}
                  >
                    <Text
                      style={[styles.chipText, { color: tokens.colors.text }]}
                    >
                      Later
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => handleQuickTriage(doc.id, "archived")}
                    style={[
                      styles.chipButton,
                      {
                        borderColor: tokens.colors.border,
                        backgroundColor: tokens.colors.surfaceRaised,
                        borderRadius: tokens.radii.small,
                      },
                    ]}
                  >
                    <Text
                      style={[styles.chipText, { color: tokens.colors.text }]}
                    >
                      Archive
                    </Text>
                  </Pressable>
                </View>
              </View>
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
            today.continueReading.map((doc) => {
              const brainLabel = formatBrainStatusLabel(doc.brain_status);
              return (
                <Link key={doc.id} href={`/document/${doc.id}`} asChild>
                  <Pressable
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
                      numberOfLines={2}
                      style={[styles.rowTitle, { color: tokens.colors.text }]}
                    >
                      {doc.title}
                    </Text>
                    <Text
                      style={[
                        styles.rowMeta,
                        { color: tokens.colors.textMuted },
                      ]}
                    >
                      {Math.round(doc.reading_progress * 100)}% read
                      {brainLabel !== null ? ` · ${brainLabel}` : ""}
                    </Text>
                  </Pressable>
                </Link>
              );
            })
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
                key={hl.id}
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
                <Text
                  style={[styles.rowMeta, { color: tokens.colors.textMuted }]}
                >
                  {hl.sourceTitle}
                </Text>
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
  quoteText: { fontSize: 14, lineHeight: 20 },
  triageRow: { flexDirection: "row", gap: 8, marginTop: 2 },
  chipButton: { borderWidth: 1, paddingHorizontal: 10, paddingVertical: 5 },
  chipText: { fontSize: 12, fontWeight: "600" },
});
