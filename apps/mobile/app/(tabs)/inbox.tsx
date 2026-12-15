import type { LocalDocumentRow } from "@almetia/sqlite-sync";
import { Link, useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { DocumentRow } from "@/components/DocumentRow";
import { FailedSyncBanner } from "@/components/FailedSyncBanner";
import { UndoToast, useDocumentRowActions } from "@/components/UndoToast";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { DEFAULT_MOBILE_API_URL } from "@/lib/auth/supabase";
import {
  discardFailedOutboxEntry,
  retryFailedOutboxEntry,
} from "@/lib/failed-outbox";
import { getMobileSpaceStore } from "@/lib/local-db";
import { createExpoMediaFileBackend } from "@/lib/mobile-media-fs";
import {
  type MobileInboxView,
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
  const router = useRouter();
  const { session, userEmail } = useMobileAuth();
  const { tokens } = useMobileTheme();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const sessionUserIdRef = useRef<string | null>(sessionUserId);
  const accessTokenRef = useRef<string | null>(session?.access_token ?? null);

  const [inbox, setInbox] = useState<MobileInboxView>({
    authorized: false,
    spaceId: null,
    items: [],
    failedItems: [],
  });
  const [refreshing, setRefreshing] = useState(false);
  const [busyOutboxId, setBusyOutboxId] = useState<string | null>(null);

  useEffect(() => {
    sessionUserIdRef.current = sessionUserId;
    accessTokenRef.current = session?.access_token ?? null;
  }, [session?.access_token, sessionUserId]);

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

  const getSessionUserId = useCallback(() => sessionUserIdRef.current, []);
  const getAuthToken = useCallback(() => accessTokenRef.current, []);
  const rowActions = useDocumentRowActions({
    getSessionUserId,
    getAuthToken,
    apiBaseUrl: DEFAULT_MOBILE_API_URL,
    getStore: getMobileSpaceStore,
    getFileBackend: createExpoMediaFileBackend,
    spaceId: inbox.spaceId,
    onReload: reload,
  });
  const pinnedIds = rowActions.readPinnedIds();

  const handleOpenDocument = useCallback(
    (documentId: string) => {
      router.push({ pathname: "/document/[id]", params: { id: documentId } });
    },
    [router],
  );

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

  const renderItem = useCallback(
    ({ item }: { readonly item: LocalDocumentRow }) => (
      <DocumentRow
        document={item}
        isPinnedOffline={pinnedIds.has(item.id)}
        onOpen={handleOpenDocument}
        onTriage={rowActions.handleTriage}
        onTogglePinOffline={rowActions.handleTogglePinOffline}
      />
    ),
    [
      handleOpenDocument,
      pinnedIds,
      rowActions.handleTogglePinOffline,
      rowActions.handleTriage,
    ],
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
            <View style={styles.headerRow}>
              <Text style={[styles.heading, { color: tokens.colors.text }]}>
                Inbox ({String(inbox.items.length)})
              </Text>
              <Link href="/share" asChild>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Save link or passage"
                  style={StyleSheet.flatten([
                    styles.addButton,
                    {
                      borderColor: tokens.colors.border,
                      backgroundColor: tokens.colors.surfaceRaised,
                      borderRadius: tokens.radii.small,
                    },
                  ])}
                >
                  <Text
                    style={[styles.addLabel, { color: tokens.colors.accent }]}
                  >
                    + Save
                  </Text>
                </Pressable>
              </Link>
            </View>
            <Text style={[styles.sub, { color: tokens.colors.textMuted }]}>
              Triage new saves from each row menu with revision-bound Undo.
            </Text>
            {rowActions.actionNotice !== null ? (
              <Text style={[styles.notice, { color: tokens.colors.accent }]}>
                {rowActions.actionNotice}
              </Text>
            ) : null}
            <UndoToast
              entry={rowActions.undoEntry}
              onUndo={rowActions.handleUndo}
              onDismiss={rowActions.dismissUndo}
            />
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
                ? "Share links or tap + Save to add reading here."
                : "Sign in from Account to sync your Inbox."}
            </Text>
          </View>
        }
        renderItem={renderItem}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  listContent: { padding: 16, gap: 10, paddingBottom: 32 },
  headerBlock: { gap: 8, marginBottom: 4 },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  heading: { fontSize: 22, fontWeight: "700" },
  addButton: { borderWidth: 1, paddingHorizontal: 10, paddingVertical: 6 },
  addLabel: { fontSize: 13, fontWeight: "600" },
  sub: { fontSize: 13 },
  notice: { fontSize: 12, fontWeight: "600" },
  emptyCard: { borderWidth: 1, padding: 16, gap: 6 },
  emptyTitle: { fontSize: 15, fontWeight: "600" },
  emptyBody: { fontSize: 13 },
});
