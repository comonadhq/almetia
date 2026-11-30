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
  refreshLibraryView,
  resolveAuthorizedMobileSpaceId,
  subscribeMobileSpaceView,
} from "@/lib/mobile-space-view";
import {
  confirmPendingSpaceSwitchChanges,
  syncActiveMobileSpace,
} from "@/lib/sync-active-space";

export default function LibraryScreen() {
  const { session, userEmail } = useMobileAuth();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const sessionUserIdRef = useRef<string | null>(sessionUserId);
  sessionUserIdRef.current = sessionUserId;

  const [docs, setDocs] = useState<readonly LibraryDocumentRow[]>([]);
  const [failedItems, setFailedItems] = useState<readonly FailedOutboxEntry[]>(
    [],
  );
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
  }, []);

  const handleRefresh = useCallback(async () => {
    const activeUserId = sessionUserIdRef.current;
    if (activeUserId === null) {
      setDocs([]);
      setFailedItems([]);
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
        return;
      }
      setDocs(outcome.docs);
      setFailedItems(outcome.failedItems);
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
            return;
          }
          setDocs(outcome.docs);
          setFailedItems(outcome.failedItems);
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
    setSyncError(null);
    if (sessionUserId !== null) {
      void handleRefresh();
    }
  }, [sessionUserId, handleRefresh]);

  return (
    <View style={styles.container}>
      {syncError ? <Text style={styles.errorBanner}>{syncError}</Text> : null}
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
        renderItem={({ item }) => (
          <Link href={`/document/${item.id}`} asChild>
            <Pressable style={styles.card}>
              <Text style={styles.title}>{item.title}</Text>
              <Text style={styles.meta}>
                {item.reading_status} · {item.brain_status}
                {item.author ? ` · ${item.author}` : ""}
              </Text>
            </Pressable>
          </Link>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#faf8f4" },
  errorBanner: {
    backgroundColor: "#fee2e2",
    color: "#991b1b",
    paddingHorizontal: 16,
    paddingVertical: 8,
    fontSize: 13,
  },
  list: { padding: 16, gap: 12 },
  card: {
    backgroundColor: "#ffffff",
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#e4ded2",
    padding: 14,
  },
  title: { fontSize: 16, fontWeight: "600", color: "#1a1c1e" },
  meta: { marginTop: 4, fontSize: 12, color: "#5f6368" },
  empty: {
    marginTop: 40,
    textAlign: "center",
    fontSize: 14,
    color: "#5f6368",
  },
});
