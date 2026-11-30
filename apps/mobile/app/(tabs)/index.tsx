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
  DEFAULT_MOBILE_API_URL,
  getMobileAccessToken,
} from "@/lib/auth/supabase";
import {
  discardFailedOutboxEntry,
  type FailedOutboxEntry,
  listFailedOutboxEntries,
  retryFailedOutboxEntry,
} from "@/lib/failed-outbox";
import { getMobileSpaceStore } from "@/lib/local-db";
import { syncMobileSpace } from "@/lib/mobile-sync";
import { dailyRecallWidget } from "../../widgets/daily-recall";

interface LocalDocRow {
  readonly id: string;
  readonly title: string;
  readonly author: string | null;
  readonly reading_status: string;
  readonly brain_status: string;
}

export default function LibraryScreen() {
  const { userEmail } = useMobileAuth();
  const [docs, setDocs] = useState<readonly LocalDocRow[]>([]);
  const [failedItems, setFailedItems] = useState<readonly FailedOutboxEntry[]>(
    [],
  );
  const [busyOutboxId, setBusyOutboxId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const retryInFlightRef = useRef(false);

  const reload = useCallback(() => {
    const store = getMobileSpaceStore();
    setDocs(store.listDocuments());
    setFailedItems(listFailedOutboxEntries(store));
  }, []);

  const syncIfSignedIn = useCallback(async () => {
    const token = await getMobileAccessToken();
    if (token.length === 0) return;
    const result = await syncMobileSpace({
      store: getMobileSpaceStore(),
      apiBaseUrl: DEFAULT_MOBILE_API_URL,
      authToken: token,
    });
    dailyRecallWidget.updateSnapshot(result.widgetProps);
    if (result.requiresSignIn) {
      setSyncError("Sign in to sync queued changes.");
    }
  }, []);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    setSyncError(null);
    try {
      await syncIfSignedIn();
      reload();
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : "Sync failed");
      reload();
    } finally {
      setRefreshing(false);
    }
  }, [reload, syncIfSignedIn]);

  const handleRetryFailed = useCallback(
    async (id: string) => {
      if (retryInFlightRef.current) return;
      retryInFlightRef.current = true;
      setBusyOutboxId(id);
      setSyncError(null);
      try {
        const store = getMobileSpaceStore();
        const remaining = await retryFailedOutboxEntry({
          store,
          id,
          sync: syncIfSignedIn,
        });
        setDocs(store.listDocuments());
        setFailedItems(remaining);
      } catch (err) {
        setSyncError(err instanceof Error ? err.message : "Retry failed");
        reload();
      } finally {
        retryInFlightRef.current = false;
        setBusyOutboxId(null);
      }
    },
    [reload, syncIfSignedIn],
  );

  const handleDiscardFailed = useCallback((id: string) => {
    if (retryInFlightRef.current) return;
    const store = getMobileSpaceStore();
    setFailedItems(discardFailedOutboxEntry(store, id));
  }, []);

  useFocusEffect(
    useCallback(() => {
      reload();
    }, [reload]),
  );

  useEffect(() => {
    if (userEmail !== null) {
      void handleRefresh();
    }
  }, [userEmail, handleRefresh]);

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
