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
import {
  describeDownloadState,
  GEIST_MOBILE_PALETTES,
} from "@/components/reader/geist-theme";
import { useMobileAuth } from "@/lib/auth/auth-context";
import {
  discardFailedOutboxEntry,
  type FailedOutboxEntry,
  retryFailedOutboxEntry,
} from "@/lib/failed-outbox";
import { getMobileSpaceStore } from "@/lib/local-db";
import {
  type LibraryDocumentRow,
  readVerifiedLibraryView,
  readVerifiedSnapshotCacheAutoPause,
  refreshLibraryView,
  resolveAuthorizedMobileSpaceId,
  subscribeMobileSpaceView,
} from "@/lib/mobile-space-view";
import {
  confirmPendingSpaceSwitchChanges,
  syncActiveMobileSpace,
} from "@/lib/sync-active-space";

const LIGHT_GEIST = GEIST_MOBILE_PALETTES.light;

export default function LibraryScreen() {
  const { session, userEmail } = useMobileAuth();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const sessionUserIdRef = useRef<string | null>(sessionUserId);
  sessionUserIdRef.current = sessionUserId;

  const [docs, setDocs] = useState<readonly LibraryDocumentRow[]>([]);
  const [failedItems, setFailedItems] = useState<readonly FailedOutboxEntry[]>(
    [],
  );
  const [autoCachePaused, setAutoCachePaused] = useState(false);
  const [busyOutboxId, setBusyOutboxId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const retryInFlightRef = useRef(false);

  const reloadVerified = useCallback(() => {
    const view = readVerifiedLibraryView({
      sessionUserId: sessionUserIdRef.current,
      getStore: getMobileSpaceStore,
    });
    setDocs(view.docs);
    setFailedItems(view.failedItems);
    setAutoCachePaused(
      readVerifiedSnapshotCacheAutoPause({
        sessionUserId: sessionUserIdRef.current,
        getStore: getMobileSpaceStore,
      }),
    );
  }, []);

  const handleRefresh = useCallback(async () => {
    const activeUserId = sessionUserIdRef.current;
    if (activeUserId === null) {
      setDocs([]);
      setFailedItems([]);
      setAutoCachePaused(false);
      setSyncError(null);
      return;
    }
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
      if (sessionUserIdRef.current !== activeUserId) {
        setDocs([]);
        setFailedItems([]);
        setAutoCachePaused(false);
        return;
      }
      setDocs(outcome.docs);
      setFailedItems(outcome.failedItems);
      setAutoCachePaused(
        readVerifiedSnapshotCacheAutoPause({
          sessionUserId: activeUserId,
          getStore: getMobileSpaceStore,
        }),
      );
      setSyncError(outcome.syncError);
    } finally {
      setRefreshing(false);
    }
  }, []);

  const handleRetryFailed = useCallback(async (id: string) => {
    const activeUserId = sessionUserIdRef.current;
    if (retryInFlightRef.current || activeUserId === null) return;
    retryInFlightRef.current = true;
    setBusyOutboxId(id);
    setSyncError(null);
    try {
      const store = getMobileSpaceStore();
      await retryFailedOutboxEntry({
        store,
        id,
        sync: async () => {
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
          if (sessionUserIdRef.current !== activeUserId) {
            setDocs([]);
            setFailedItems([]);
            setAutoCachePaused(false);
            return;
          }
          setDocs(outcome.docs);
          setFailedItems(outcome.failedItems);
          setAutoCachePaused(
            readVerifiedSnapshotCacheAutoPause({
              sessionUserId: activeUserId,
              getStore: getMobileSpaceStore,
            }),
          );
          setSyncError(outcome.syncError);
        },
      });
    } catch (err) {
      const view = readVerifiedLibraryView({
        sessionUserId: sessionUserIdRef.current,
        getStore: getMobileSpaceStore,
      });
      setDocs(view.docs);
      setFailedItems(view.failedItems);
      setSyncError(err instanceof Error ? err.message : "Retry failed");
    } finally {
      retryInFlightRef.current = false;
      setBusyOutboxId(null);
    }
  }, []);

  const handleDiscardFailed = useCallback((id: string) => {
    const activeUserId = sessionUserIdRef.current;
    if (retryInFlightRef.current || activeUserId === null) return;
    const store = getMobileSpaceStore();
    const spaceId = resolveAuthorizedMobileSpaceId({
      sessionUserId: activeUserId,
      getStore: () => store,
    });
    if (spaceId === null) {
      setDocs([]);
      setFailedItems([]);
      setAutoCachePaused(false);
      return;
    }
    setFailedItems(discardFailedOutboxEntry(store, id, spaceId));
  }, []);

  useEffect(() => subscribeMobileSpaceView(reloadVerified), [reloadVerified]);

  useFocusEffect(
    useCallback(() => {
      reloadVerified();
    }, [reloadVerified]),
  );

  useEffect(() => {
    const view = readVerifiedLibraryView({
      sessionUserId,
      getStore: getMobileSpaceStore,
    });
    setDocs(view.docs);
    setFailedItems(view.failedItems);
    setAutoCachePaused(
      readVerifiedSnapshotCacheAutoPause({
        sessionUserId,
        getStore: getMobileSpaceStore,
      }),
    );
    setSyncError(null);
    if (sessionUserId !== null) {
      void handleRefresh();
    }
  }, [sessionUserId, handleRefresh]);

  return (
    <View style={styles.container}>
      {syncError ? <Text style={styles.errorBanner}>{syncError}</Text> : null}
      {autoCachePaused ? (
        <View style={styles.pauseBanner}>
          <Text style={styles.pauseBannerText}>
            Auto-downloads paused: unread offline articles reached the 500 MB
            limit.
          </Text>
        </View>
      ) : null}
      <FlatList
        data={docs}
        keyExtractor={(item) => item.id}
        contentContainerStyle={styles.list}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void handleRefresh()}
          />
        }
        ListHeaderComponent={
          <FailedSyncBanner
            items={failedItems}
            busyId={busyOutboxId}
            isSyncing={refreshing}
            onRetry={(id) => void handleRetryFailed(id)}
            onDiscard={handleDiscardFailed}
          />
        }
        ListEmptyComponent={
          <Text style={styles.empty}>
            {userEmail
              ? "No cached Documents yet. Share a link from Safari or pull to sync."
              : "Sign in to sync your Space, or share a link from Safari to queue offline."}
          </Text>
        }
        renderItem={({ item }) => {
          const downloadBadge = describeDownloadState(item.download_state);
          const pct = Math.round(item.reading_progress * 100);
          return (
            <Link href={`/document/${item.id}`} asChild>
              <Pressable style={styles.card}>
                <View style={styles.cardTopRow}>
                  <Text style={styles.title} numberOfLines={2}>
                    {item.title}
                  </Text>
                  <View
                    style={[
                      styles.downloadBadge,
                      {
                        backgroundColor: downloadBadge.backgroundColor,
                        borderColor: downloadBadge.borderColor,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.downloadBadgeText,
                        { color: downloadBadge.textColor },
                      ]}
                    >
                      {downloadBadge.label}
                    </Text>
                  </View>
                </View>
                <Text style={styles.meta}>
                  {item.reading_status} · {item.brain_status}
                  {pct > 0 ? ` · ${String(pct)}%` : ""}
                  {item.author ? ` · ${item.author}` : ""}
                </Text>
              </Pressable>
            </Link>
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: LIGHT_GEIST.surface },
  errorBanner: {
    backgroundColor: "#fee2e2",
    color: "#991b1b",
    paddingHorizontal: 16,
    paddingVertical: 8,
    fontSize: 13,
  },
  pauseBanner: {
    backgroundColor: "#fff4e0",
    borderBottomWidth: 1,
    borderBottomColor: "#f5d7a3",
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  pauseBannerText: {
    color: "#8f4a00",
    fontSize: 12,
    fontWeight: "500",
  },
  list: { padding: 16, gap: 10 },
  card: {
    backgroundColor: LIGHT_GEIST.background,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: LIGHT_GEIST.border,
    padding: 14,
    gap: 6,
  },
  cardTopRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 10,
  },
  title: {
    flex: 1,
    fontSize: 15,
    fontWeight: "600",
    color: LIGHT_GEIST.text,
  },
  downloadBadge: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: 1,
  },
  downloadBadgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  meta: { fontSize: 12, color: LIGHT_GEIST.textMuted },
  empty: {
    marginTop: 40,
    textAlign: "center",
    fontSize: 14,
    color: LIGHT_GEIST.textMuted,
  },
});
