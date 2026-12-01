import { Link, useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { FailedSyncBanner } from "@/components/FailedSyncBanner";
import { GEIST_MOBILE_PALETTES } from "@/components/reader/geist-theme";
import { useMobileAuth } from "@/lib/auth/auth-context";
import {
  discardFailedOutboxEntry,
  type FailedOutboxEntry,
  retryFailedOutboxEntry,
} from "@/lib/failed-outbox";
import { getMobileSpaceStore } from "@/lib/local-db";
import {
  type MobileNoteListItem,
  readVerifiedNotesView,
  saveMobileNoteDraft,
} from "@/lib/mobile-notes";
import {
  refreshLibraryView,
  resolveAuthorizedMobileSpaceId,
  subscribeMobileSpaceView,
} from "@/lib/mobile-space-view";
import {
  confirmPendingSpaceSwitchChanges,
  syncActiveMobileSpace,
} from "@/lib/sync-active-space";

const LIGHT_GEIST = GEIST_MOBILE_PALETTES.light;

export default function MobileNotesScreen() {
  const router = useRouter();
  const { session, userEmail } = useMobileAuth();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const sessionUserIdRef = useRef<string | null>(sessionUserId);
  sessionUserIdRef.current = sessionUserId;

  const [notes, setNotes] = useState<readonly MobileNoteListItem[]>([]);
  const [failedItems, setFailedItems] = useState<readonly FailedOutboxEntry[]>(
    [],
  );
  const [busyOutboxId, setBusyOutboxId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newBody, setNewBody] = useState("");
  const [composerError, setComposerError] = useState<string | null>(null);
  const retryInFlightRef = useRef(false);

  const reloadVerified = useCallback(() => {
    const view = readVerifiedNotesView({
      sessionUserId: sessionUserIdRef.current,
      getStore: getMobileSpaceStore,
    });
    setNotes(view.notes);
    setFailedItems(view.failedItems);
  }, []);

  const handleRefresh = useCallback(async () => {
    const activeUserId = sessionUserIdRef.current;
    if (activeUserId === null) {
      setNotes([]);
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
        setNotes([]);
        setFailedItems([]);
        return;
      }
      reloadVerified();
      setSyncError(outcome.syncError);
    } finally {
      setRefreshing(false);
    }
  }, [reloadVerified]);

  const handleRetryFailed = useCallback(
    async (id: string) => {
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
            await handleRefresh();
          },
        });
      } catch (err) {
        reloadVerified();
        setSyncError(err instanceof Error ? err.message : "Retry failed");
      } finally {
        retryInFlightRef.current = false;
        setBusyOutboxId(null);
      }
    },
    [handleRefresh, reloadVerified],
  );

  const handleDiscardFailed = useCallback(
    (id: string) => {
      const activeUserId = sessionUserIdRef.current;
      if (retryInFlightRef.current || activeUserId === null) return;
      const store = getMobileSpaceStore();
      const spaceId = resolveAuthorizedMobileSpaceId({
        sessionUserId: activeUserId,
        getStore: () => store,
      });
      if (spaceId === null) {
        setNotes([]);
        setFailedItems([]);
        return;
      }
      setFailedItems(discardFailedOutboxEntry(store, id, spaceId));
      reloadVerified();
    },
    [reloadVerified],
  );

  const handleCreateDraft = useCallback(() => {
    setComposerError(null);
    const outcome = saveMobileNoteDraft({
      sessionUserId: sessionUserIdRef.current,
      getStore: getMobileSpaceStore,
      title: newTitle,
      bodyMarkdown: newBody,
    });
    switch (outcome.kind) {
      case "unauthorized":
        setComposerError("Sign in to draft Evergreen Notes.");
        return;
      case "invalid":
        setComposerError(outcome.message);
        return;
      case "ok":
        setNewTitle("");
        setNewBody("");
        setComposerOpen(false);
        reloadVerified();
        router.push({
          pathname: "/notes/[id]",
          params: { id: outcome.routeId },
        });
        return;
      default: {
        const unhandled: never = outcome;
        return unhandled;
      }
    }
  }, [newBody, newTitle, reloadVerified, router]);

  useEffect(() => subscribeMobileSpaceView(reloadVerified), [reloadVerified]);

  useFocusEffect(
    useCallback(() => {
      reloadVerified();
    }, [reloadVerified]),
  );

  useEffect(() => {
    reloadVerified();
    setSyncError(null);
    if (sessionUserId !== null) {
      void handleRefresh();
    }
  }, [sessionUserId, handleRefresh, reloadVerified]);

  return (
    <View style={styles.container}>
      {syncError ? <Text style={styles.errorBanner}>{syncError}</Text> : null}
      <View style={styles.toolbar}>
        <Text style={styles.heading}>Evergreen Notes</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={composerOpen ? "Close new note" : "New note"}
          style={styles.newButton}
          onPress={() => {
            setComposerError(null);
            setComposerOpen((open) => !open);
          }}
        >
          <Text style={styles.newButtonText}>
            {composerOpen ? "Close" : "New Note"}
          </Text>
        </Pressable>
      </View>

      {composerOpen ? (
        <View style={styles.composer}>
          <TextInput
            accessibilityLabel="New note title"
            placeholder="Note title"
            placeholderTextColor={LIGHT_GEIST.textMuted}
            value={newTitle}
            onChangeText={setNewTitle}
            style={styles.input}
          />
          <TextInput
            accessibilityLabel="New note Markdown body"
            placeholder="Write Markdown notes..."
            placeholderTextColor={LIGHT_GEIST.textMuted}
            value={newBody}
            onChangeText={setNewBody}
            multiline
            style={[styles.input, styles.bodyInput]}
          />
          {composerError ? (
            <Text style={styles.composerError}>{composerError}</Text>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Save note draft"
            style={styles.saveButton}
            onPress={handleCreateDraft}
          >
            <Text style={styles.saveButtonText}>Save Draft Offline</Text>
          </Pressable>
        </View>
      ) : null}

      <FlatList
        data={notes}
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
              ? "No Evergreen Notes cached yet. Create a Note or pull to sync."
              : "Sign in to sync your Evergreen Notes."}
          </Text>
        }
        renderItem={({ item }) => (
          <Link
            href={{ pathname: "/notes/[id]", params: { id: item.id } }}
            asChild
          >
            <Pressable style={styles.card}>
              <View style={styles.cardTopRow}>
                <Text style={styles.title} numberOfLines={2}>
                  {item.title}
                </Text>
                {item.syncFailed ? (
                  <View style={styles.failedBadge}>
                    <Text style={styles.failedBadgeText}>Sync failed</Text>
                  </View>
                ) : item.pendingSync ? (
                  <View style={styles.pendingBadge}>
                    <Text style={styles.pendingBadgeText}>Queued</Text>
                  </View>
                ) : null}
              </View>
              <Text style={styles.meta}>
                /{item.slug} · {String(item.outgoingLinkCount)} links ·{" "}
                {String(item.backlinkCount)} backlinks
              </Text>
            </Pressable>
          </Link>
        )}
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
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 6,
  },
  heading: {
    fontSize: 16,
    fontWeight: "600",
    color: LIGHT_GEIST.text,
  },
  newButton: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: "#1d5b79",
  },
  newButtonText: {
    fontSize: 13,
    fontWeight: "600",
    color: "#ffffff",
  },
  composer: {
    marginHorizontal: 16,
    marginBottom: 8,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: LIGHT_GEIST.border,
    backgroundColor: LIGHT_GEIST.background,
    gap: 8,
  },
  input: {
    borderWidth: 1,
    borderColor: LIGHT_GEIST.border,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
    color: LIGHT_GEIST.text,
    backgroundColor: LIGHT_GEIST.surface,
  },
  bodyInput: {
    minHeight: 80,
    textAlignVertical: "top",
  },
  composerError: {
    fontSize: 12,
    color: "#991b1b",
  },
  saveButton: {
    alignSelf: "flex-start",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: "#1d5b79",
  },
  saveButtonText: {
    fontSize: 13,
    fontWeight: "600",
    color: "#ffffff",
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
  pendingBadge: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: "#f5d7a3",
    backgroundColor: "#fff4e0",
  },
  pendingBadgeText: {
    fontSize: 11,
    fontWeight: "600",
    color: "#8f4a00",
  },
  failedBadge: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: "#fca5a5",
    backgroundColor: "#fee2e2",
  },
  failedBadgeText: {
    fontSize: 11,
    fontWeight: "600",
    color: "#991b1b",
  },
  meta: { fontSize: 12, color: LIGHT_GEIST.textMuted },
  empty: {
    marginTop: 40,
    textAlign: "center",
    fontSize: 14,
    color: LIGHT_GEIST.textMuted,
  },
});
