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
import { MobileMarkdownContent } from "@/components/markdown/MobileMarkdownContent";
import { MobileMarkdownEditor } from "@/components/markdown/MobileMarkdownEditor";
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
import { useMobileTheme } from "@/theme/theme-context";

export default function MobileNotesScreen() {
  const router = useRouter();
  const { tokens } = useMobileTheme();
  const { session, userEmail } = useMobileAuth();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const sessionUserIdRef = useRef<string | null>(sessionUserId);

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
  const [composerKey, setComposerKey] = useState(0);
  const [composerError, setComposerError] = useState<string | null>(null);
  const retryInFlightRef = useRef(false);

  useEffect(() => {
    sessionUserIdRef.current = sessionUserId;
  }, [sessionUserId]);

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
      discardFailedOutboxEntry(store, id);
      reloadVerified();
    },
    [reloadVerified],
  );

  useEffect(() => subscribeMobileSpaceView(reloadVerified), [reloadVerified]);

  useFocusEffect(
    useCallback(() => {
      reloadVerified();
    }, [reloadVerified]),
  );

  useEffect(() => {
    reloadVerified();
  }, [reloadVerified, sessionUserId]);

  const handleCreateNote = useCallback(() => {
    setComposerError(null);
    const outcome = saveMobileNoteDraft({
      sessionUserId: sessionUserIdRef.current,
      getStore: getMobileSpaceStore,
      title: newTitle,
      bodyMarkdown: newBody,
    });
    if (outcome.kind === "unauthorized") {
      setComposerError("Sign in to create Evergreen Notes.");
      return;
    }
    if (outcome.kind === "invalid") {
      setComposerError(outcome.message);
      return;
    }
    setNewTitle("");
    setNewBody("");
    setComposerKey((prev) => prev + 1);
    setComposerOpen(false);
    reloadVerified();
    router.push({ pathname: "/notes/[id]", params: { id: outcome.routeId } });
  }, [newBody, newTitle, reloadVerified, router]);

  return (
    <View
      style={[styles.screen, { backgroundColor: tokens.colors.background }]}
    >
      <FlatList
        data={notes}
        keyExtractor={(item) => item.id}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void handleRefresh()}
          />
        }
        ListHeaderComponent={
          <View style={styles.headerBlock}>
            <View style={styles.headerRow}>
              <Text style={[styles.heading, { color: tokens.colors.text }]}>
                Notes ({String(notes.length)})
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  composerOpen ? "Close new note composer" : "New Note"
                }
                onPress={() => setComposerOpen((open) => !open)}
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
                  {composerOpen ? "Cancel" : "New Note"}
                </Text>
              </Pressable>
            </View>

            {syncError !== null ? (
              <Text style={[styles.errorText, { color: tokens.colors.danger }]}>
                {syncError}
              </Text>
            ) : null}

            <FailedSyncBanner
              items={failedItems}
              busyId={busyOutboxId}
              isSyncing={refreshing}
              onRetry={(id) => void handleRetryFailed(id)}
              onDiscard={handleDiscardFailed}
            />

            {composerOpen ? (
              <View
                style={[
                  styles.composerCard,
                  {
                    backgroundColor: tokens.colors.surface,
                    borderColor: tokens.colors.border,
                    borderRadius: tokens.radii.medium,
                  },
                ]}
              >
                <TextInput
                  accessibilityLabel="New Note title"
                  value={newTitle}
                  onChangeText={setNewTitle}
                  placeholder="Note title..."
                  placeholderTextColor={tokens.colors.textFaint}
                  style={[
                    styles.input,
                    {
                      borderColor: tokens.colors.border,
                      backgroundColor: tokens.colors.surfaceRaised,
                      color: tokens.colors.text,
                      borderRadius: tokens.radii.small,
                    },
                  ]}
                />
                <MobileMarkdownEditor
                  value={newBody}
                  onChange={setNewBody}
                  documentKey={`new-note-${composerKey}`}
                  placeholder="Write your Evergreen Note..."
                  variant="compact"
                  minHeight={120}
                  accessibilityLabel="New Note Markdown body"
                />
                {composerError !== null ? (
                  <Text
                    style={[styles.errorText, { color: tokens.colors.danger }]}
                  >
                    {composerError}
                  </Text>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  onPress={handleCreateNote}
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
                    Save Offline Note
                  </Text>
                </Pressable>
              </View>
            ) : null}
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
              No Notes yet
            </Text>
            <Text
              style={[styles.emptyBody, { color: tokens.colors.textMuted }]}
            >
              Create an Evergreen Note offline or reflect from Daily Review.
            </Text>
          </View>
        }
        renderItem={({ item }) => (
          <Link
            href={{ pathname: "/notes/[id]", params: { id: item.id } }}
            asChild
          >
            <Pressable
              style={StyleSheet.flatten([
                styles.noteCard,
                {
                  backgroundColor: tokens.colors.surface,
                  borderColor: tokens.colors.border,
                  borderRadius: tokens.radii.medium,
                },
              ])}
            >
              <View style={styles.noteTopRow}>
                <Text
                  style={[styles.noteTitle, { color: tokens.colors.text }]}
                  numberOfLines={1}
                >
                  {item.title}
                </Text>
                {item.pendingSync ? (
                  <Text
                    style={[styles.badge, { color: tokens.colors.warning }]}
                  >
                    Queued
                  </Text>
                ) : null}
              </View>
              <Text style={[styles.slug, { color: tokens.colors.textMuted }]}>
                /{item.slug} · {String(item.outgoingLinkCount)} links ·{" "}
                {String(item.backlinkCount)} backlinks
              </Text>
              {item.bodyMarkdown.trim().length > 0 ? (
                <MobileMarkdownContent
                  markdown={item.bodyMarkdown.slice(0, 260)}
                  compact
                />
              ) : null}
            </Pressable>
          </Link>
        )}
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
    justifyContent: "space-between",
    alignItems: "center",
  },
  heading: { fontSize: 22, fontWeight: "700" },
  primaryButton: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    alignItems: "center",
  },
  primaryLabel: { fontSize: 13, fontWeight: "600" },
  errorText: { fontSize: 13 },
  composerCard: { borderWidth: 1, padding: 12, gap: 10 },
  input: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
  },
  emptyCard: { borderWidth: 1, padding: 16, gap: 6 },
  emptyTitle: { fontSize: 15, fontWeight: "600" },
  emptyBody: { fontSize: 13 },
  noteCard: { borderWidth: 1, padding: 12, gap: 6 },
  noteTopRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  noteTitle: { fontSize: 15, fontWeight: "600", flex: 1 },
  badge: { fontSize: 11, fontWeight: "700", textTransform: "uppercase" },
  slug: { fontSize: 12 },
});
