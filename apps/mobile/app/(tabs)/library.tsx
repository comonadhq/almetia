import type { LocalDocumentRow } from "@almetia/sqlite-sync";
import { Link, useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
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
  type LibraryBrainFilter,
  type LibraryReadingFilter,
  type MobileLibraryView,
  readVerifiedMobileLibraryView,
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

const READING_FILTERS: readonly {
  readonly value: LibraryReadingFilter;
  readonly label: string;
}[] = [
  { value: "all", label: "All" },
  { value: "inbox", label: "Inbox" },
  { value: "later", label: "Later" },
  { value: "archived", label: "Archived" },
  { value: "discarded", label: "Discarded" },
];

const BRAIN_FILTERS: readonly {
  readonly value: LibraryBrainFilter;
  readonly label: string;
}[] = [
  { value: "all", label: "All Brain" },
  { value: "unsorted", label: "Unsorted" },
  { value: "reference", label: "Reference" },
  { value: "evergreen", label: "Evergreen" },
];

export default function MobileLibraryScreen() {
  const router = useRouter();
  const { session, userEmail } = useMobileAuth();
  const { tokens } = useMobileTheme();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const sessionUserIdRef = useRef<string | null>(sessionUserId);
  const accessTokenRef = useRef<string | null>(session?.access_token ?? null);

  const [readingFilter, setReadingFilter] =
    useState<LibraryReadingFilter>("all");
  const [brainFilter, setBrainFilter] = useState<LibraryBrainFilter>("all");
  const [query, setQuery] = useState("");
  const [library, setLibrary] = useState<MobileLibraryView>({
    authorized: false,
    spaceId: null,
    items: [],
    totalCount: 0,
    failedItems: [],
  });
  const [refreshing, setRefreshing] = useState(false);
  const [busyOutboxId, setBusyOutboxId] = useState<string | null>(null);

  useEffect(() => {
    sessionUserIdRef.current = sessionUserId;
    accessTokenRef.current = session?.access_token ?? null;
  }, [session?.access_token, sessionUserId]);

  const reload = useCallback(() => {
    setLibrary(
      readVerifiedMobileLibraryView({
        sessionUserId: sessionUserIdRef.current,
        getStore: getMobileSpaceStore,
        readingFilter,
        brainFilter,
        query,
      }),
    );
  }, [brainFilter, query, readingFilter]);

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
    spaceId: library.spaceId,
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
        showReadingStatus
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
        data={library.items}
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
                Library ({String(library.items.length)})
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
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder="Filter Library by title or author..."
              placeholderTextColor={tokens.colors.textFaint}
              accessibilityLabel="Filter Library"
              style={[
                styles.searchInput,
                {
                  borderColor: tokens.colors.border,
                  backgroundColor: tokens.colors.surface,
                  color: tokens.colors.text,
                  borderRadius: tokens.radii.small,
                },
              ]}
            />
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.filterRow}
            >
              {READING_FILTERS.map((f) => {
                const active = readingFilter === f.value;
                return (
                  <Pressable
                    key={f.value}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => setReadingFilter(f.value)}
                    style={[
                      styles.filterChip,
                      {
                        borderColor: active
                          ? tokens.colors.accent
                          : tokens.colors.border,
                        backgroundColor: active
                          ? tokens.colors.accent
                          : tokens.colors.surface,
                        borderRadius: tokens.radii.small,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.filterLabel,
                        {
                          color: active
                            ? tokens.colors.onAccent
                            : tokens.colors.text,
                        },
                      ]}
                    >
                      {f.label}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.filterRow}
            >
              {BRAIN_FILTERS.map((f) => {
                const active = brainFilter === f.value;
                return (
                  <Pressable
                    key={f.value}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => setBrainFilter(f.value)}
                    style={[
                      styles.filterChip,
                      {
                        borderColor: active
                          ? tokens.colors.accent
                          : tokens.colors.border,
                        backgroundColor: active
                          ? tokens.colors.accent
                          : tokens.colors.surfaceRaised,
                        borderRadius: tokens.radii.small,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.filterLabel,
                        {
                          color: active
                            ? tokens.colors.onAccent
                            : tokens.colors.textMuted,
                        },
                      ]}
                    >
                      {f.label}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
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
              items={library.failedItems}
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
              {library.authorized
                ? "No matching Documents"
                : "Sign in to view Library"}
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
  headerBlock: { gap: 10, marginBottom: 4 },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  heading: { fontSize: 22, fontWeight: "700" },
  addButton: { borderWidth: 1, paddingHorizontal: 10, paddingVertical: 6 },
  addLabel: { fontSize: 13, fontWeight: "600" },
  notice: { fontSize: 12, fontWeight: "600" },
  searchInput: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 14,
  },
  filterRow: { gap: 6 },
  filterChip: {
    borderWidth: 1,
    paddingHorizontal: 11,
    paddingVertical: 6,
  },
  filterLabel: { fontSize: 12, fontWeight: "600" },
  emptyCard: { borderWidth: 1, padding: 16 },
  emptyTitle: { fontSize: 15, fontWeight: "600" },
});
