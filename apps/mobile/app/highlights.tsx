import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import {
  type ComponentRef,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AccessibilityInfo,
  findNodeHandle,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  HighlightActionsMenu,
  type HighlightEditDraftSession,
  HighlightUndoBar,
  type PendingHighlightUndo,
} from "@/components/HighlightActionsMenu";
import { MobileMarkdownContent } from "@/components/markdown/MobileMarkdownContent";
import { MobileMarkdownEditor } from "@/components/markdown/MobileMarkdownEditor";
import { TabletListDetailPane } from "@/components/TabletShell";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { returnAccessibilityFocus } from "@/lib/back-layer";
import { getMobileSpaceStore } from "@/lib/local-db";
import {
  type HighlightContextLinkResolution,
  verifyHighlightContextLink,
} from "@/lib/mobile-highlight-actions";
import {
  hydrateMissingMobileHighlight,
  type MobileHighlightItem,
  type MobileHighlightsView,
  orderMobileHighlightsForTarget,
  queueMobileStandaloneHighlight,
  queueMobileStandaloneHighlightUpdate,
  readVerifiedMobileHighlightsView,
} from "@/lib/mobile-parity";
import { subscribeMobileSpaceView } from "@/lib/mobile-space-view";
import {
  confirmPendingSpaceSwitchChanges,
  syncActiveMobileSpace,
} from "@/lib/sync-active-space";
import { useMobileTheme } from "@/theme/theme-context";

type HighlightFilter = "all" | "document" | "standalone";

export default function MobileHighlightsScreen() {
  const router = useRouter();
  const { highlightId } = useLocalSearchParams<{ highlightId?: string }>();
  const targetHighlightId =
    typeof highlightId === "string" && highlightId.trim().length > 0
      ? highlightId.trim()
      : null;
  const { session, userEmail } = useMobileAuth();
  const { tokens } = useMobileTheme();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const sessionUserIdRef = useRef<string | null>(sessionUserId);
  const listRef = useRef<FlatList<MobileHighlightItem> | null>(null);
  const navigationTokenRef = useRef(0);
  const pendingHydrateKeyRef = useRef<string | null>(null);
  const completedHydrateKeyRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const reloadRef = useRef<() => void>(() => {});
  const isDefaultUnfilteredViewRef = useRef(true);
  const prevItemsRef = useRef<readonly MobileHighlightItem[]>([]);
  const stableRowKeyByIdRef = useRef<Map<string, string>>(new Map());
  const rowButtonRefs = useRef<Map<string, ComponentRef<typeof Pressable>>>(
    new Map(),
  );
  const lastDismissedHighlightIdRef = useRef<string | null>(null);

  const [filter, setFilter] = useState<HighlightFilter>("all");
  const [query, setQuery] = useState("");
  const [view, setView] = useState<MobileHighlightsView>({
    authorized: false,
    spaceId: null,
    items: [],
    failedItems: [],
  });
  const [hydratingTarget, setHydratingTarget] = useState(false);
  const [targetNotFound, setTargetNotFound] = useState(false);
  const [hydrateAttempt, setHydrateAttempt] = useState(0);
  const [composerOpen, setComposerOpen] = useState(false);
  const [quoteText, setQuoteText] = useState("");
  const [workTitle, setWorkTitle] = useState("");
  const [noteDraft, setNoteDraft] = useState("");
  const [composerKey, setComposerKey] = useState(0);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editNoteDraft, setEditNoteDraft] = useState("");
  const editNoteSessionRef = useRef<{
    readonly initialNote: string;
    readonly openedAwaitingRevision: boolean;
    readonly initialBase: {
      readonly syncSeq: number;
      readonly updatedAt?: string | undefined;
    } | null;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingUndo, setPendingUndo] = useState<PendingHighlightUndo | null>(
    null,
  );
  const [selectedHighlightId, setSelectedHighlightId] = useState<string | null>(
    targetHighlightId,
  );
  const [detailEditDraft, setDetailEditDraft] = useState<{
    readonly highlightId: string;
    readonly session: HighlightEditDraftSession;
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    sessionUserIdRef.current = sessionUserId;
  }, [sessionUserId]);

  const reload = useCallback(() => {
    const nextView = readVerifiedMobileHighlightsView({
      sessionUserId: sessionUserIdRef.current,
      getStore: getMobileSpaceStore,
      filter,
      query,
    });
    const nextSpaceId = nextView.spaceId;
    if (nextSpaceId !== null) {
      try {
        const store = getMobileSpaceStore();
        for (const prevItem of prevItemsRef.current) {
          const resolved = store.resolveCreatedHighlightId(
            nextSpaceId,
            prevItem.id,
          );
          if (resolved !== null && resolved !== prevItem.id) {
            stableRowKeyByIdRef.current.set(
              resolved,
              stableRowKeyByIdRef.current.get(prevItem.id) ?? prevItem.id,
            );
          }
        }
        setSelectedHighlightId((prev) => {
          if (prev === null) return null;
          const resolved = store.resolveCreatedHighlightId(nextSpaceId, prev);
          if (resolved !== null && resolved !== prev) {
            stableRowKeyByIdRef.current.set(
              resolved,
              stableRowKeyByIdRef.current.get(prev) ?? prev,
            );
            return resolved;
          }
          return prev;
        });
        setEditingId((prev) => {
          if (prev === null) return null;
          const resolved = store.resolveCreatedHighlightId(nextSpaceId, prev);
          if (resolved !== null && resolved !== prev) {
            stableRowKeyByIdRef.current.set(
              resolved,
              stableRowKeyByIdRef.current.get(prev) ?? prev,
            );
            return resolved;
          }
          return prev;
        });
        setDetailEditDraft((prev) => {
          if (prev === null) return null;
          const resolved = store.resolveCreatedHighlightId(
            nextSpaceId,
            prev.highlightId,
          );
          if (resolved !== null && resolved !== prev.highlightId) {
            return { ...prev, highlightId: resolved };
          }
          return prev;
        });
      } catch {}
    }
    prevItemsRef.current = nextView.items;
    setView(nextView);
  }, [filter, query]);

  useEffect(() => {
    reloadRef.current = reload;
  }, [reload]);

  useEffect(() => subscribeMobileSpaceView(reload), [reload]);

  useFocusEffect(
    useCallback(() => {
      reload();
    }, [reload]),
  );

  useEffect(() => {
    reload();
  }, [reload, sessionUserId]);

  useEffect(() => {
    navigationTokenRef.current += 1;
    pendingHydrateKeyRef.current = null;
    completedHydrateKeyRef.current = null;
    setHydratingTarget(false);
    setTargetNotFound(false);
    if (targetHighlightId !== null) {
      setFilter("all");
      setQuery("");
      setSelectedHighlightId(targetHighlightId);
    }
  }, [sessionUserId, targetHighlightId]);

  const orderedItems = useMemo(
    () => orderMobileHighlightsForTarget(view.items, targetHighlightId),
    [targetHighlightId, view.items],
  );
  const isDefaultUnfilteredView = filter === "all" && query.trim().length === 0;
  useEffect(() => {
    isDefaultUnfilteredViewRef.current = isDefaultUnfilteredView;
  }, [isDefaultUnfilteredView]);
  const hasTargetInView =
    targetHighlightId !== null &&
    view.items.some((item) => item.id === targetHighlightId);

  useEffect(() => {
    const hydrateKey =
      sessionUserId !== null && targetHighlightId !== null
        ? `${sessionUserId}:${targetHighlightId}:${hydrateAttempt}`
        : null;
    if (
      !view.authorized ||
      targetHighlightId === null ||
      hasTargetInView ||
      sessionUserId === null ||
      hydrateKey === null
    ) {
      setHydratingTarget(false);
      if (hasTargetInView) {
        setTargetNotFound(false);
        listRef.current?.scrollToOffset({ offset: 0, animated: false });
      }
      return;
    }
    if (!isDefaultUnfilteredView) {
      setTargetNotFound(false);
      setHydratingTarget(pendingHydrateKeyRef.current === hydrateKey);
      return;
    }
    if (completedHydrateKeyRef.current === hydrateKey) {
      const liveUnfiltered = readVerifiedMobileHighlightsView({
        sessionUserId,
        getStore: getMobileSpaceStore,
        filter: "all",
        query: "",
      });
      if (liveUnfiltered.items.some((item) => item.id === targetHighlightId)) {
        setView(liveUnfiltered);
        setHydratingTarget(false);
        setTargetNotFound(false);
        listRef.current?.scrollToOffset({ offset: 0, animated: false });
        return;
      }
      setHydratingTarget(false);
      setTargetNotFound(true);
      return;
    }
    if (pendingHydrateKeyRef.current === hydrateKey) {
      setHydratingTarget(true);
      setTargetNotFound(false);
      return;
    }
    pendingHydrateKeyRef.current = hydrateKey;
    const startedToken = navigationTokenRef.current;
    setHydratingTarget(true);
    setTargetNotFound(false);
    void (async () => {
      try {
        const result = await hydrateMissingMobileHighlight({
          highlightId: targetHighlightId,
          sessionUserId,
          getStore: getMobileSpaceStore,
          syncSpace: (expectedUserId) =>
            syncActiveMobileSpace({
              expectedUserId,
              confirmPendingChanges: confirmPendingSpaceSwitchChanges,
            }),
          isCurrentNavigation: () =>
            mountedRef.current &&
            navigationTokenRef.current === startedToken &&
            sessionUserIdRef.current === sessionUserId,
        });
        if (pendingHydrateKeyRef.current === hydrateKey) {
          pendingHydrateKeyRef.current = null;
        }
        if (
          !mountedRef.current ||
          navigationTokenRef.current !== startedToken ||
          sessionUserIdRef.current !== sessionUserId
        ) {
          return;
        }
        switch (result.kind) {
          case "loaded":
            completedHydrateKeyRef.current = hydrateKey;
            reloadRef.current();
            setTargetNotFound(false);
            if (isDefaultUnfilteredViewRef.current) {
              listRef.current?.scrollToOffset({ offset: 0, animated: false });
            }
            break;
          case "not_found":
            completedHydrateKeyRef.current = hydrateKey;
            reloadRef.current();
            if (isDefaultUnfilteredViewRef.current) {
              setTargetNotFound(true);
            }
            break;
          case "unauthorized":
            reloadRef.current();
            setTargetNotFound(false);
            break;
          case "cancelled":
            break;
          default: {
            const unhandled: never = result;
            return unhandled;
          }
        }
      } catch {
        if (
          mountedRef.current &&
          navigationTokenRef.current === startedToken &&
          sessionUserIdRef.current === sessionUserId
        ) {
          completedHydrateKeyRef.current = hydrateKey;
          if (isDefaultUnfilteredViewRef.current) {
            setTargetNotFound(true);
          }
        }
      } finally {
        if (pendingHydrateKeyRef.current === hydrateKey) {
          pendingHydrateKeyRef.current = null;
        }
        if (mountedRef.current && navigationTokenRef.current === startedToken) {
          setHydratingTarget(false);
        }
      }
    })();
  }, [
    hasTargetInView,
    hydrateAttempt,
    isDefaultUnfilteredView,
    sessionUserId,
    targetHighlightId,
    view.authorized,
  ]);

  const handleCreateStandalone = useCallback(() => {
    const outcome = queueMobileStandaloneHighlight({
      sessionUserId: sessionUserIdRef.current,
      getStore: getMobileSpaceStore,
      text: quoteText,
      attributedWork: workTitle || null,
      note: noteDraft.trim().length > 0 ? noteDraft : null,
    });
    if (outcome.kind === "ok") {
      setQuoteText("");
      setWorkTitle("");
      setNoteDraft("");
      setComposerKey((prev) => prev + 1);
      setComposerOpen(false);
      setNotice("Saved standalone Highlight offline.");
      reload();
    } else if (outcome.kind === "invalid") {
      setNotice(outcome.message);
    }
  }, [noteDraft, quoteText, reload, workTitle]);

  const handleContextNavigation = useCallback(
    (resolution: HighlightContextLinkResolution) => {
      switch (resolution.kind) {
        case "document_highlight":
          if (resolution.warning === "snapshot_evicted") {
            setNotice(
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
          setNotice(
            "Converted Highlight is available in Standalone Highlights.",
          );
          return;
        case "unavailable":
          setNotice(resolution.message);
          return;
        default: {
          const exhaustive: never = resolution;
          return exhaustive;
        }
      }
    },
    [router],
  );

  const handleOpenSourceLink = useCallback(
    (item: MobileHighlightItem) => {
      const resolution = verifyHighlightContextLink(
        {
          sessionUserId: sessionUserIdRef.current,
          getStore: getMobileSpaceStore,
        },
        {
          highlightId: item.id,
          expectedDocumentId: item.documentId,
        },
      );
      handleContextNavigation(resolution);
    },
    [handleContextNavigation],
  );

  const handleSaveNoteEdit = useCallback(
    (item: MobileHighlightItem) => {
      const editNoteSession = editNoteSessionRef.current;
      const trimmedNote = editNoteDraft.trim();
      if (
        editNoteSession !== null &&
        trimmedNote === editNoteSession.initialNote
      ) {
        setEditingId(null);
        setEditNoteDraft("");
        editNoteSessionRef.current = null;
        return;
      }
      if (editNoteSession?.openedAwaitingRevision === true) {
        try {
          const store = getMobileSpaceStore();
          const spaceId = store.getActiveSpaceId();
          const resolvedId =
            spaceId !== null
              ? (store.resolveCreatedHighlightId(spaceId, item.id) ?? item.id)
              : item.id;
          const current =
            spaceId !== null
              ? store.getHighlightById(resolvedId, spaceId)
              : store.getHighlightById(resolvedId);
          if (
            current !== null &&
            (current.sync_seq > 0 || current.sync_xid > 0) &&
            (current.note ?? "").trim() !== editNoteSession.initialNote
          ) {
            setNotice(
              "Highlight changed on another device. Reopen Edit to review the latest note.",
            );
            return;
          }
        } catch {}
      }
      const initialBase = editNoteSession?.initialBase ?? null;
      const outcome = queueMobileStandaloneHighlightUpdate({
        sessionUserId: sessionUserIdRef.current,
        getStore: getMobileSpaceStore,
        highlightId: item.id,
        note: trimmedNote.length > 0 ? editNoteDraft : null,
        ...(initialBase !== null
          ? {
              expectedBaseSyncSeq: initialBase.syncSeq,
              ...(initialBase.updatedAt !== undefined
                ? { expectedBaseUpdatedAt: initialBase.updatedAt }
                : {}),
            }
          : {}),
      });
      if (outcome.kind === "ok") {
        setEditingId(null);
        setEditNoteDraft("");
        editNoteSessionRef.current = null;
        setNotice("Updated Highlight note offline.");
        reload();
      }
    },
    [editNoteDraft, reload],
  );

  const selectedHighlight = useMemo(() => {
    if (selectedHighlightId === null) {
      return null;
    }
    return orderedItems.find((item) => item.id === selectedHighlightId) ?? null;
  }, [orderedItems, selectedHighlightId]);

  const listNode = (
    <FlatList
      ref={listRef}
      data={orderedItems}
      keyExtractor={(item) =>
        stableRowKeyByIdRef.current.get(item.id) ?? item.id
      }
      contentContainerStyle={styles.listContent}
      ListHeaderComponent={
        <View style={styles.headerBlock}>
          <View style={styles.headerRow}>
            <Text
              accessibilityRole="header"
              style={[styles.heading, { color: tokens.colors.text }]}
            >
              Highlights ({String(view.items.length)})
            </Text>
            <Pressable
              accessibilityRole="button"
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
                style={[styles.primaryLabel, { color: tokens.colors.onAccent }]}
              >
                {composerOpen ? "Cancel" : "Add Quote"}
              </Text>
            </Pressable>
          </View>

          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="Filter Highlights..."
            placeholderTextColor={tokens.colors.textFaint}
            accessibilityLabel="Filter Highlights"
            style={[
              styles.input,
              {
                borderColor: tokens.colors.border,
                backgroundColor: tokens.colors.surface,
                color: tokens.colors.text,
                borderRadius: tokens.radii.small,
              },
            ]}
          />

          <View style={styles.filterRow}>
            {(["all", "document", "standalone"] as const).map((entry) => {
              const active = filter === entry;
              return (
                <Pressable
                  key={entry}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => setFilter(entry)}
                  style={[
                    styles.chip,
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
                      styles.chipLabel,
                      {
                        color: active
                          ? tokens.colors.onAccent
                          : tokens.colors.text,
                      },
                    ]}
                  >
                    {entry === "all"
                      ? "All"
                      : entry === "document"
                        ? "Documents"
                        : "Standalone"}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {notice !== null ? (
            <Text
              accessibilityLiveRegion="polite"
              style={[styles.notice, { color: tokens.colors.accent }]}
            >
              {notice}
            </Text>
          ) : null}

          <HighlightUndoBar
            entry={pendingUndo}
            sessionUserId={sessionUserId}
            onRestored={(message) => {
              setNotice(message);
              reload();
            }}
            onError={(message) => setNotice(message)}
            onDismiss={() => setPendingUndo(null)}
          />

          {hydratingTarget ? (
            <Text style={[styles.notice, { color: tokens.colors.textMuted }]}>
              Loading Highlight...
            </Text>
          ) : null}

          {targetNotFound && targetHighlightId !== null && !hydratingTarget ? (
            <View style={styles.filterRow}>
              <Text style={[styles.notice, { color: tokens.colors.textMuted }]}>
                Highlight not found in the local Space cache.
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Retry Highlight sync"
                onPress={() => {
                  pendingHydrateKeyRef.current = null;
                  completedHydrateKeyRef.current = null;
                  setHydrateAttempt((prev) => prev + 1);
                }}
                style={[
                  styles.chip,
                  {
                    borderColor: tokens.colors.border,
                    backgroundColor: tokens.colors.surfaceRaised,
                    borderRadius: tokens.radii.small,
                  },
                ]}
              >
                <Text style={[styles.chipLabel, { color: tokens.colors.text }]}>
                  Retry sync
                </Text>
              </Pressable>
            </View>
          ) : null}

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
                value={quoteText}
                onChangeText={setQuoteText}
                placeholder="Verbatim passage or quote..."
                placeholderTextColor={tokens.colors.textFaint}
                multiline
                accessibilityLabel="Standalone highlight text"
                style={[
                  styles.input,
                  styles.quoteInput,
                  {
                    borderColor: tokens.colors.border,
                    backgroundColor: tokens.colors.surfaceRaised,
                    color: tokens.colors.text,
                    borderRadius: tokens.radii.small,
                  },
                ]}
              />
              <TextInput
                value={workTitle}
                onChangeText={setWorkTitle}
                placeholder="Book or source title (optional)"
                placeholderTextColor={tokens.colors.textFaint}
                accessibilityLabel="Source title"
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
                value={noteDraft}
                onChange={setNoteDraft}
                documentKey={`standalone-hl-${composerKey}`}
                placeholder="Optional Markdown note..."
                variant="compact"
                minHeight={96}
                accessibilityLabel="Standalone highlight note editor"
              />
              <Pressable
                accessibilityRole="button"
                onPress={handleCreateStandalone}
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
                  Save Highlight Offline
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      }
      ListEmptyComponent={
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
          <Text style={[styles.emptyTitle, { color: tokens.colors.text }]}>
            {view.authorized
              ? "No matching Highlights"
              : "Sign in to view Highlights"}
          </Text>
        </View>
      }
      renderItem={({ item }) => {
        const isEditing = editingId === item.id;
        const isSelectedTarget =
          selectedHighlightId !== null && item.id === selectedHighlightId;
        return (
          <View
            style={[
              styles.card,
              {
                backgroundColor: tokens.colors.surface,
                borderColor: isSelectedTarget
                  ? tokens.colors.accent
                  : tokens.colors.border,
                borderRadius: tokens.radii.medium,
              },
            ]}
          >
            {isSelectedTarget ? (
              <Text style={[styles.notice, { color: tokens.colors.accent }]}>
                Selected Highlight
              </Text>
            ) : null}
            <Pressable
              ref={(node) => {
                if (node !== null) {
                  rowButtonRefs.current.set(item.id, node);
                } else {
                  rowButtonRefs.current.delete(item.id);
                }
              }}
              accessibilityRole="button"
              accessibilityLabel={`Select Highlight ${item.text.slice(0, 32).trim()}`}
              accessibilityState={{ selected: isSelectedTarget }}
              onPress={() => setSelectedHighlightId(item.id)}
            >
              <Text style={[styles.quote, { color: tokens.colors.text }]}>
                {item.text}
              </Text>
            </Pressable>
            {!isEditing && item.note !== null && item.note.trim().length > 0 ? (
              <MobileMarkdownContent markdown={item.note} compact />
            ) : null}
            {isEditing ? (
              <View style={styles.editBlock}>
                <MobileMarkdownEditor
                  value={editNoteDraft}
                  onChange={setEditNoteDraft}
                  documentKey={`edit-hl:${stableRowKeyByIdRef.current.get(item.id) ?? item.id}`}
                  placeholder="Highlight note..."
                  variant="compact"
                  minHeight={96}
                  accessibilityLabel="Edit Highlight note"
                />
                <View style={styles.filterRow}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => handleSaveNoteEdit(item)}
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
                      Save Note
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      setEditingId(null);
                      setEditNoteDraft("");
                      editNoteSessionRef.current = null;
                    }}
                    style={[
                      styles.chip,
                      {
                        borderColor: tokens.colors.border,
                        backgroundColor: tokens.colors.surfaceRaised,
                        borderRadius: tokens.radii.small,
                      },
                    ]}
                  >
                    <Text
                      style={[styles.chipLabel, { color: tokens.colors.text }]}
                    >
                      Cancel
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : null}
            <View style={styles.footerRow}>
              {item.documentId !== null ? (
                <Pressable
                  accessibilityRole="link"
                  accessibilityLabel={`Open Document ${item.sourceTitle}`}
                  onPress={() => handleOpenSourceLink(item)}
                >
                  <Text
                    style={[styles.sourceLink, { color: tokens.colors.accent }]}
                    numberOfLines={1}
                  >
                    {item.sourceTitle}
                  </Text>
                </Pressable>
              ) : (
                <Text
                  style={[
                    styles.sourceText,
                    { color: tokens.colors.textMuted },
                  ]}
                  numberOfLines={1}
                >
                  {item.sourceTitle}
                </Text>
              )}
              <View style={styles.footerActions}>
                {item.enrolled === true ? (
                  <Text
                    style={[
                      styles.enrolledTag,
                      { color: tokens.colors.accent },
                    ]}
                  >
                    In Review
                  </Text>
                ) : null}
                {item.isStandalone && !item.isLocalDraft && !isEditing ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      const initialNote = (item.note ?? "").trim();
                      let openedAwaitingRevision = false;
                      let initialBase: {
                        readonly syncSeq: number;
                        readonly updatedAt?: string | undefined;
                      } | null = null;
                      try {
                        const store = getMobileSpaceStore();
                        const spaceId = store.getActiveSpaceId();
                        const resolvedId =
                          spaceId !== null
                            ? (store.resolveCreatedHighlightId(
                                spaceId,
                                item.id,
                              ) ?? item.id)
                            : item.id;
                        const current =
                          spaceId !== null
                            ? store.getHighlightById(resolvedId, spaceId)
                            : store.getHighlightById(resolvedId);
                        if (current !== null) {
                          if (current.sync_seq > 0) {
                            initialBase = {
                              syncSeq: current.sync_seq,
                              ...(current.updated_at.length > 0
                                ? { updatedAt: current.updated_at }
                                : {}),
                            };
                          } else if (current.sync_xid === 0) {
                            openedAwaitingRevision = true;
                          }
                        }
                      } catch {}
                      editNoteSessionRef.current = {
                        initialNote,
                        openedAwaitingRevision,
                        initialBase,
                      };
                      setEditingId(item.id);
                      setEditNoteDraft(item.note ?? "");
                    }}
                  >
                    <Text
                      style={[
                        styles.sourceLink,
                        { color: tokens.colors.accent },
                      ]}
                    >
                      Edit note
                    </Text>
                  </Pressable>
                ) : null}
                <HighlightActionsMenu
                  highlight={{
                    id: item.id,
                    documentId: item.documentId,
                    text: item.text,
                    note: item.note,
                    color: item.color,
                    sourceTitle: item.sourceTitle,
                    author: item.attributedTo,
                    locator: item.locationStart ?? item.attributedLocator,
                    enrolled: item.enrolled,
                    projectIds: item.projectIds,
                    isStandalone: item.isStandalone,
                  }}
                  sessionUserId={sessionUserId}
                  showOpenContext={item.documentId !== null}
                  onNotice={setNotice}
                  onDeleted={(undo) => {
                    setPendingUndo(undo);
                    setNotice(undo.message);
                  }}
                  onOpenContext={handleContextNavigation}
                  onChanged={reload}
                />
              </View>
            </View>
          </View>
        );
      }}
    />
  );

  const detailNode =
    selectedHighlight !== null ? (
      <ScrollView contentContainerStyle={styles.detailContent}>
        <Text
          accessibilityRole="header"
          style={[styles.detailHeading, { color: tokens.colors.text }]}
        >
          Highlight detail
        </Text>
        <Text style={[styles.quote, { color: tokens.colors.text }]}>
          {selectedHighlight.text}
        </Text>
        {selectedHighlight.note !== null &&
        selectedHighlight.note.trim().length > 0 ? (
          <MobileMarkdownContent markdown={selectedHighlight.note} compact />
        ) : null}
        <Text style={[styles.sourceText, { color: tokens.colors.textMuted }]}>
          {selectedHighlight.sourceTitle}
        </Text>
        <View style={styles.filterRow}>
          {selectedHighlight.documentId !== null ? (
            <Pressable
              accessibilityRole="link"
              accessibilityLabel={`Open Document ${selectedHighlight.sourceTitle} from detail`}
              onPress={() => handleOpenSourceLink(selectedHighlight)}
              style={[
                styles.chip,
                {
                  borderColor: tokens.colors.accent,
                  backgroundColor: tokens.colors.surfaceRaised,
                  borderRadius: tokens.radii.small,
                },
              ]}
            >
              <Text style={[styles.chipLabel, { color: tokens.colors.accent }]}>
                Open in Reader
              </Text>
            </Pressable>
          ) : null}
          <HighlightActionsMenu
            highlight={{
              id: selectedHighlight.id,
              documentId: selectedHighlight.documentId,
              text: selectedHighlight.text,
              note: selectedHighlight.note,
              color: selectedHighlight.color,
              sourceTitle: selectedHighlight.sourceTitle,
              author: selectedHighlight.attributedTo,
              locator:
                selectedHighlight.locationStart ??
                selectedHighlight.attributedLocator,
              enrolled: selectedHighlight.enrolled,
              projectIds: selectedHighlight.projectIds,
              isStandalone: selectedHighlight.isStandalone,
            }}
            sessionUserId={sessionUserId}
            showOpenContext={selectedHighlight.documentId !== null}
            controlledEditDraft={{
              value:
                detailEditDraft !== null &&
                detailEditDraft.highlightId === selectedHighlight.id
                  ? detailEditDraft.session
                  : null,
              onChange: (next) => {
                setDetailEditDraft(
                  next !== null
                    ? { highlightId: selectedHighlight.id, session: next }
                    : null,
                );
              },
            }}
            onNotice={setNotice}
            onDeleted={(undo) => {
              setSelectedHighlightId(null);
              setDetailEditDraft(null);
              setPendingUndo(undo);
              setNotice(undo.message);
            }}
            onOpenContext={handleContextNavigation}
            onChanged={reload}
          />
        </View>
      </ScrollView>
    ) : null;

  const returnFocusToSelectedRow = useCallback(() => {
    const targetId =
      selectedHighlight?.id ?? lastDismissedHighlightIdRef.current;
    if (targetId === null) return;
    const rowNode = rowButtonRefs.current.get(targetId) ?? null;
    returnAccessibilityFocus({
      node: rowNode,
      findNodeHandle: () => findNodeHandle(rowNode),
      setAccessibilityFocus: (tag) => {
        AccessibilityInfo.setAccessibilityFocus(tag);
      },
      announce: (msg) => {
        AccessibilityInfo.announceForAccessibility(msg);
      },
      announcement: "Detail closed",
    });
  }, [selectedHighlight?.id]);

  return (
    <View
      style={[styles.screen, { backgroundColor: tokens.colors.background }]}
    >
      <TabletListDetailPane
        list={listNode}
        detail={detailNode}
        selectedId={selectedHighlight?.id ?? null}
        emptyDetailMessage="Select a Highlight to inspect its quote, note, and actions."
        onClearSelection={() => {
          lastDismissedHighlightIdRef.current = selectedHighlight?.id ?? null;
          setSelectedHighlightId(null);
          setDetailEditDraft(null);
        }}
        onReturnDetailFocus={returnFocusToSelectedRow}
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
  input: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
  },
  quoteInput: { minHeight: 72, textAlignVertical: "top" },
  filterRow: { flexDirection: "row", gap: 6 },
  chip: { borderWidth: 1, paddingHorizontal: 12, paddingVertical: 6 },
  chipLabel: { fontSize: 12, fontWeight: "600" },
  notice: { fontSize: 12, fontWeight: "600" },
  composerCard: { borderWidth: 1, padding: 12, gap: 10 },
  primaryButton: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    alignItems: "center",
  },
  primaryLabel: { fontSize: 13, fontWeight: "600" },
  card: { borderWidth: 1, padding: 12, gap: 8 },
  emptyTitle: { fontSize: 15, fontWeight: "600" },
  quote: { fontSize: 15, lineHeight: 22 },
  editBlock: { gap: 8 },
  footerRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 10,
  },
  footerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  enrolledTag: { fontSize: 11, fontWeight: "700" },
  sourceLink: { fontSize: 12, fontWeight: "600" },
  sourceText: { fontSize: 12 },
  detailContent: { gap: 12, paddingBottom: 24 },
  detailHeading: { fontSize: 16, fontWeight: "700" },
});
