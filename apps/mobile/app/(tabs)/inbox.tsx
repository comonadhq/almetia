import type { BrainState, TriageState } from "@almetia/schemas";
import { Link, useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { FailedSyncBanner } from "@/components/FailedSyncBanner";
import { describeDownloadState } from "@/components/reader/geist-theme";
import { useMobileAuth } from "@/lib/auth/auth-context";
import {
  discardFailedOutboxEntry,
  retryFailedOutboxEntry,
} from "@/lib/failed-outbox";
import { getMobileSpaceStore } from "@/lib/local-db";
import {
  formatBrainStatusLabel,
  formatDocumentKindLabel,
  type MobileInboxView,
  queueMobileDocumentTriage,
  readVerifiedMobileInboxView,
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
import { useMobileTheme } from "@/theme/theme-context";

export default function MobileInboxScreen() {
  const { session, userEmail } = useMobileAuth();
  const { scheme, tokens } = useMobileTheme();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const sessionUserIdRef = useRef<string | null>(sessionUserId);

  const [inbox, setInbox] = useState<MobileInboxView>({
    authorized: false,
    spaceId: null,
    items: [],
    failedItems: [],
  });
  const [refreshing, setRefreshing] = useState(false);
  const [busyOutboxId, setBusyOutboxId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    sessionUserIdRef.current = sessionUserId;
  }, [sessionUserId]);

  const reload = useCallback(() => {
    setInbox(
      readVerifiedMobileInboxView({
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
    try {
      await refreshLibraryView({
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
    } finally {
      setRefreshing(false);
    }
  }, [reload]);

  const handleTriage = useCallback(
    (
      documentId: string,
      update: {
        readonly readingStatus?: TriageState;
        readonly brainStatus?: BrainState;
      },
      label: string,
    ) => {
      const result = queueMobileDocumentTriage({
        sessionUserId: sessionUserIdRef.current,
        getStore: getMobileSpaceStore,
        documentId,
        ...update,
      });
      if (result.kind === "ok") {
        setNotice(`Queued ${label}.`);
        reload();
      }
    },
    [reload],
  );

  return (
    <View
      style={[styles.screen, { backgroundColor: tokens.colors.background }]}
    >
      <FlatList
        data={inbox.items}
        keyExtractor={(item) => item.id}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void handleSync()}
          />
        }
        ListHeaderComponent={
          <View style={styles.headerBlock}>
            <Text style={[styles.heading, { color: tokens.colors.text }]}>
              Inbox ({String(inbox.items.length)})
            </Text>
            <Text style={[styles.sub, { color: tokens.colors.textMuted }]}>
              Triage new saves to Later, Archive, or Discard offline.
            </Text>
            {notice !== null ? (
              <Text style={[styles.notice, { color: tokens.colors.accent }]}>
                {notice}
              </Text>
            ) : null}
            <FailedSyncBanner
              items={inbox.failedItems}
              busyId={busyOutboxId}
              isSyncing={refreshing}
              onRetry={(id) => {
                const activeUserId = sessionUserIdRef.current;
                if (activeUserId === null) return;
                setBusyOutboxId(id);
                const store = getMobileSpaceStore();
                void retryFailedOutboxEntry({
                  store,
                  id,
                  sync: async () => {
                    await handleSync();
                  },
                }).finally(() => {
                  setBusyOutboxId(null);
                  reload();
                });
              }}
              onDiscard={(id) => {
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
              }}
            />
          </View>
        }
        ListEmptyComponent={
          <View
            style={[
              styles.emptyCard,
              {
                backgroundColor: tokens.colors.surface,
                borderColor: tokens.colors.border,
                borderRadius: tokens.radii.medium,
              },
            ]}
          >
            <Text style={[styles.emptyTitle, { color: tokens.colors.text }]}>
              {inbox.authorized ? "Inbox is empty" : "Sign in to view Inbox"}
            </Text>
            <Text
              style={[styles.emptyBody, { color: tokens.colors.textMuted }]}
            >
              {inbox.authorized
                ? "Share links or clip pages to see them here."
                : "Sign in from Account to sync your Inbox."}
            </Text>
          </View>
        }
        renderItem={({ item }) => {
          const download = describeDownloadState(item.download_state, scheme);
          const brainLabel = formatBrainStatusLabel(item.brain_status);
          return (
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
              <Link href={`/document/${item.id}`} asChild>
                <Pressable style={styles.cardBody}>
                  <Text
                    style={[styles.title, { color: tokens.colors.text }]}
                    numberOfLines={2}
                  >
                    {item.title}
                  </Text>
                  <View style={styles.metaRow}>
                    <Text
                      style={[
                        styles.metaText,
                        { color: tokens.colors.textMuted },
                      ]}
                    >
                      {formatDocumentKindLabel(item.kind)}
                      {item.author ? ` · ${item.author}` : ""}
                    </Text>
                    <View
                      style={[
                        styles.pill,
                        {
                          backgroundColor: download.backgroundColor,
                          borderColor: download.borderColor,
                          borderRadius: tokens.radii.small,
                        },
                      ]}
                    >
                      <Text
                        style={[styles.pillText, { color: download.textColor }]}
                      >
                        {download.label}
                      </Text>
                    </View>
                    {brainLabel !== null ? (
                      <View
                        style={[
                          styles.pill,
                          {
                            backgroundColor: tokens.colors.surfaceRaised,
                            borderColor: tokens.colors.border,
                            borderRadius: tokens.radii.small,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.pillText,
                            { color: tokens.colors.textMuted },
                          ]}
                        >
                          {brainLabel}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                </Pressable>
              </Link>
              <View style={styles.actionsRow}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() =>
                    handleTriage(item.id, { readingStatus: "later" }, "Later")
                  }
                  style={[
                    styles.actionBtn,
                    {
                      borderColor: tokens.colors.border,
                      backgroundColor: tokens.colors.surfaceRaised,
                      borderRadius: tokens.radii.small,
                    },
                  ]}
                >
                  <Text
                    style={[styles.actionLabel, { color: tokens.colors.text }]}
                  >
                    Later
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() =>
                    handleTriage(
                      item.id,
                      { readingStatus: "archived" },
                      "Archive",
                    )
                  }
                  style={[
                    styles.actionBtn,
                    {
                      borderColor: tokens.colors.border,
                      backgroundColor: tokens.colors.surfaceRaised,
                      borderRadius: tokens.radii.small,
                    },
                  ]}
                >
                  <Text
                    style={[styles.actionLabel, { color: tokens.colors.text }]}
                  >
                    Archive
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() =>
                    handleTriage(
                      item.id,
                      { readingStatus: "later", brainStatus: "evergreen" },
                      "Evergreen",
                    )
                  }
                  style={[
                    styles.actionBtn,
                    {
                      borderColor: tokens.colors.accent,
                      backgroundColor: tokens.colors.surface,
                      borderRadius: tokens.radii.small,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.actionLabel,
                      { color: tokens.colors.accent },
                    ]}
                  >
                    Evergreen
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() =>
                    handleTriage(
                      item.id,
                      { readingStatus: "discarded" },
                      "Discard",
                    )
                  }
                  style={[
                    styles.actionBtn,
                    {
                      borderColor: tokens.colors.border,
                      backgroundColor: tokens.colors.surface,
                      borderRadius: tokens.radii.small,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.actionLabel,
                      { color: tokens.colors.danger },
                    ]}
                  >
                    Discard
                  </Text>
                </Pressable>
              </View>
            </View>
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  listContent: { padding: 16, gap: 10, paddingBottom: 32 },
  headerBlock: { gap: 6, marginBottom: 4 },
  heading: { fontSize: 22, fontWeight: "700" },
  sub: { fontSize: 13 },
  notice: { fontSize: 12, fontWeight: "600" },
  emptyCard: { borderWidth: 1, padding: 16, gap: 6 },
  emptyTitle: { fontSize: 15, fontWeight: "600" },
  emptyBody: { fontSize: 13 },
  card: { borderWidth: 1, padding: 12, gap: 10 },
  cardBody: { gap: 6 },
  title: { fontSize: 15, fontWeight: "600", lineHeight: 20 },
  metaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  metaText: { fontSize: 12 },
  pill: { borderWidth: 1, paddingHorizontal: 7, paddingVertical: 2 },
  pillText: { fontSize: 11, fontWeight: "600" },
  actionsRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  actionBtn: { borderWidth: 1, paddingHorizontal: 10, paddingVertical: 5 },
  actionLabel: { fontSize: 12, fontWeight: "600" },
});
