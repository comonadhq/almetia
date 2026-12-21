import {
  parseNoteReferences,
  type RemovalAction,
  USER_KNOWLEDGE_RELATIONS,
  type UserKnowledgeRelation,
} from "@almetia/schemas";
import {
  Link,
  Stack,
  useFocusEffect,
  useLocalSearchParams,
  useRouter,
} from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { MobileMarkdownContent } from "@/components/markdown/MobileMarkdownContent";
import { MobileMarkdownEditor } from "@/components/markdown/MobileMarkdownEditor";
import { MobileMemoriseSheet } from "@/components/MobileMemoriseSheet";
import { MobileRemovalSheet } from "@/components/MobileRemovalSheet";
import { NativeContextMenu } from "@/ui/native/controls";
import {
  mobileLearningSubjectKey,
  readVerifiedMobileReviewSession,
  toggleMobileLearningEnrolment,
} from "@/lib/mobile-review";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { getMobileSpaceStore } from "@/lib/local-db";
import {
  appendCanonicalLinkToMarkdown,
  commitMobileNoteDraftEdit,
  hydrateMissingMobileNoteDetail,
  type MobileNoteLinkCandidate,
  reconcileMobileNoteEditorAfterSync,
  reloadVerifiedNoteDetail,
  resolveMobileNoteRouteAfterSync,
  type VerifiedNoteDetailView,
} from "@/lib/mobile-notes";
import {
  subscribeMobileSpaceView,
  withAuthorizedMobileSpaceSnapshot,
} from "@/lib/mobile-space-view";
import {
  confirmPendingSpaceSwitchChanges,
  syncActiveMobileSpace,
} from "@/lib/sync-active-space";
import { useMobileTheme } from "@/theme/theme-context";

const EMPTY_DETAIL_VIEW: VerifiedNoteDetailView = {
  authorized: false,
  spaceId: null,
  note: null,
  outgoingLinks: [],
  backlinks: [],
  linkCandidates: [],
};

function NoteActions({
  noteId,
  sessionUserId,
  onNotice,
  onDeleted,
}: {
  noteId: string;
  sessionUserId: string;
  onNotice: (message: string) => void;
  onDeleted: () => void;
}) {
  const [memorise, setMemorise] = useState(false);
  const [removal, setRemoval] = useState<RemovalAction | null>(null);
  const scope = { sessionUserId, getStore: getMobileSpaceStore };
  const subject = { kind: "note", noteId } as const;
  const practice = withAuthorizedMobileSpaceSnapshot(
    scope,
    () => null,
    (store) => {
      const session = readVerifiedMobileReviewSession(scope);
      const key = mobileLearningSubjectKey(subject);
      const entry = session.enrolments.get(key);
      return {
        entry,
        pending: !entry && session.activeEnrolmentKeys.has(key),
        hasCard: store.listRecallCards().some((row) => row.note_id === noteId),
      };
    },
  );
  if (!practice) return null;
  const { entry, pending } = practice;
  const active = entry?.status === "active";
  return (
    <>
      <NativeContextMenu
        label="Actions"
        accessibilityLabel="Note actions"
        key={JSON.stringify([
          noteId,
          entry?.row.id,
          entry?.row.sync_seq,
          entry?.pendingOpId,
          pending,
        ])}
        menuKey={noteId}
        actions={[
          { id: "memorise", title: "Memorise" },
          ...(pending || entry?.canChange === false
            ? []
            : [
                {
                  id: "review",
                  title: active
                    ? "Pause Daily Review"
                    : entry?.status === "paused"
                      ? "Resume Daily Review"
                      : "Enrol in Daily Review",
                },
              ]),
          ...(!pending && !entry?.pendingOpId && (entry || practice.hasCard)
            ? [{ id: "end", title: "Remove from memory" }]
            : []),
          { id: "delete", title: "Delete Note", destructive: true },
        ]}
        onAction={(id) => {
          if (id === "memorise") setMemorise(true);
          if (id === "end") setRemoval({ kind: "end_learning", subject });
          if (id === "delete") setRemoval({ kind: "delete_note", noteId });
          if (id === "review") {
            const result = toggleMobileLearningEnrolment({
              ...scope,
              subject,
              expected: entry ?? null,
              status: active ? "paused" : "active",
            });
            onNotice(
              result.kind === "ok"
                ? active
                  ? "Practice paused. Pending sync."
                  : "Practice active. Pending sync."
                : result.kind === "conflict"
                  ? "Practice changed. Open the current Note again."
                  : "Open the original Space to continue.",
            );
          }
        }}
      />
      {memorise ? (
        <MobileMemoriseSheet
          source={subject}
          sessionUserId={sessionUserId}
          onClose={() => setMemorise(false)}
          onSaved={() => {
            setMemorise(false);
            void syncActiveMobileSpace().catch(() =>
              onNotice("Card saved. Sync to update Review on this device."),
            );
          }}
        />
      ) : null}
      {removal ? (
        <MobileRemovalSheet
          sessionUserId={sessionUserId}
          action={removal}
          {...(removal.kind === "end_learning" && entry
            ? { enrolment: entry.row }
            : {})}
          onClose={() => setRemoval(null)}
          onSaved={(_, status) => {
            setRemoval(null);
            if (status === "review")
              onNotice("Sync and review this change in Today.");
            else if (removal.kind === "delete_note") onDeleted();
            else onNotice("Practice ended on this device. Pending sync.");
          }}
        />
      ) : null}
    </>
  );
}

export default function MobileNoteDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const { tokens } = useMobileTheme();
  const routeId = typeof id === "string" && id.length > 0 ? id : null;
  const activeRouteIdRef = useRef<string | null>(routeId);
  const { session, userEmail } = useMobileAuth();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const sessionUserIdRef = useRef<string | null>(sessionUserId);

  const [view, setView] = useState<VerifiedNoteDetailView>(EMPTY_DETAIL_VIEW);
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [bodyMarkdown, setBodyMarkdown] = useState("");
  const titleRef = useRef(title);
  const slugRef = useRef(slug);
  const bodyMarkdownRef = useRef(bodyMarkdown);
  const [relation, setRelation] = useState<UserKnowledgeRelation>("backlink");
  const [showLinkPicker, setShowLinkPicker] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [hydratingMissingNote, setHydratingMissingNote] = useState(false);
  const [hydrateAttempt, setHydrateAttempt] = useState(0);
  const pendingHydrateKeyRef = useRef<string | null>(null);
  const completedHydrateKeyRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const hydratedBaseRef = useRef<{
    baseSyncSeq: number | null;
    baseUpdatedAt: string | null;
  }>({ baseSyncSeq: null, baseUpdatedAt: null });
  const skipNextRouteHydrationRef = useRef<string | null>(null);
  const lastHydratedSessionRef = useRef<string | null>(sessionUserId);
  const navigationTokenRef = useRef(0);
  const trackedDraftSlugRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    sessionUserIdRef.current = sessionUserId;
  }, [sessionUserId]);

  useEffect(() => {
    titleRef.current = title;
  }, [title]);

  useEffect(() => {
    slugRef.current = slug;
  }, [slug]);

  useEffect(() => {
    bodyMarkdownRef.current = bodyMarkdown;
  }, [bodyMarkdown]);

  const replaceActiveRoute = useCallback(
    (nextRouteId: string) => {
      skipNextRouteHydrationRef.current = nextRouteId;
      activeRouteIdRef.current = nextRouteId;
      router.replace({
        pathname: "/notes/[id]",
        params: { id: nextRouteId },
      });
    },
    [router],
  );

  const loadDetail = useCallback(
    (hydrateFields: boolean, overrideRouteId?: string | null) => {
      const targetRouteId =
        overrideRouteId !== undefined
          ? overrideRouteId
          : (activeRouteIdRef.current ?? routeId);
      const reloaded = reloadVerifiedNoteDetail({
        routeId: targetRouteId,
        trackedDraftSlug: trackedDraftSlugRef.current,
        sessionUserId: sessionUserIdRef.current,
        getStore: getMobileSpaceStore,
        onReplaceRoute: replaceActiveRoute,
      });
      const next = reloaded.detail;
      setView(next);
      if (next.note !== null) {
        trackedDraftSlugRef.current =
          next.note.noteId === null ? next.note.slug : null;
      } else if (hydrateFields) {
        trackedDraftSlugRef.current = null;
      }
      const shouldHydrateEmptyForm =
        !hydrateFields &&
        next.note !== null &&
        hydratedBaseRef.current.baseSyncSeq === null &&
        hydratedBaseRef.current.baseUpdatedAt === null &&
        titleRef.current.length === 0 &&
        slugRef.current.length === 0 &&
        bodyMarkdownRef.current.length === 0;
      if (hydrateFields || shouldHydrateEmptyForm) {
        if (next.note !== null) {
          setTitle(next.note.title);
          setSlug(next.note.slug);
          setBodyMarkdown(next.note.bodyMarkdown);
          hydratedBaseRef.current = {
            baseSyncSeq: next.note.baseSyncSeq,
            baseUpdatedAt: next.note.baseUpdatedAt,
          };
        } else {
          setTitle("");
          setSlug("");
          setBodyMarkdown("");
          hydratedBaseRef.current = { baseSyncSeq: null, baseUpdatedAt: null };
        }
      } else if (
        reloaded.replacedRoute &&
        next.note !== null &&
        hydratedBaseRef.current.baseSyncSeq === null &&
        hydratedBaseRef.current.baseUpdatedAt === null
      ) {
        hydratedBaseRef.current = {
          baseSyncSeq: next.note.baseSyncSeq,
          baseUpdatedAt: next.note.baseUpdatedAt,
        };
      }
    },
    [replaceActiveRoute, routeId],
  );

  useEffect(() => {
    const sessionChanged = lastHydratedSessionRef.current !== sessionUserId;
    lastHydratedSessionRef.current = sessionUserId;
    activeRouteIdRef.current = routeId;
    if (
      !sessionChanged &&
      routeId !== null &&
      skipNextRouteHydrationRef.current === routeId
    ) {
      skipNextRouteHydrationRef.current = null;
      loadDetail(false, routeId);
      return;
    }
    skipNextRouteHydrationRef.current = null;
    trackedDraftSlugRef.current = null;
    pendingHydrateKeyRef.current = null;
    completedHydrateKeyRef.current = null;
    setHydratingMissingNote(false);
    navigationTokenRef.current += 1;
    loadDetail(true, routeId);
  }, [loadDetail, routeId, sessionUserId]);

  useEffect(
    () =>
      subscribeMobileSpaceView(() => {
        loadDetail(false);
      }),
    [loadDetail],
  );

  useEffect(() => {
    if (
      !view.authorized ||
      view.note !== null ||
      routeId === null ||
      routeId.startsWith("draft:") ||
      sessionUserId === null
    ) {
      setHydratingMissingNote(false);
      return;
    }
    const hydrateKey = `${sessionUserId}:${routeId}:${hydrateAttempt}`;
    if (completedHydrateKeyRef.current === hydrateKey) {
      setHydratingMissingNote(false);
      return;
    }
    if (pendingHydrateKeyRef.current === hydrateKey) {
      setHydratingMissingNote(true);
      return;
    }
    pendingHydrateKeyRef.current = hydrateKey;
    const startedToken = navigationTokenRef.current;
    setHydratingMissingNote(true);
    void (async () => {
      try {
        const result = await hydrateMissingMobileNoteDetail({
          routeId,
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
          onReplaceRoute: replaceActiveRoute,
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
            loadDetail(false, routeId);
            break;
          case "not_found":
            completedHydrateKeyRef.current = hydrateKey;
            setView(result.detail);
            break;
          case "unauthorized":
            setView(result.detail);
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
        }
      } finally {
        if (pendingHydrateKeyRef.current === hydrateKey) {
          pendingHydrateKeyRef.current = null;
        }
        if (mountedRef.current && navigationTokenRef.current === startedToken) {
          setHydratingMissingNote(false);
        }
      }
    })();
  }, [
    hydrateAttempt,
    loadDetail,
    replaceActiveRoute,
    routeId,
    sessionUserId,
    view.authorized,
    view.note,
  ]);

  useFocusEffect(
    useCallback(() => {
      loadDetail(false);
    }, [loadDetail]),
  );

  const handleSaveOffline = useCallback(() => {
    setStatusMessage(null);
    const outcome = commitMobileNoteDraftEdit({
      currentRouteId: activeRouteIdRef.current ?? routeId,
      sessionUserId: sessionUserIdRef.current,
      getStore: getMobileSpaceStore,
      noteId: view.note?.noteId ?? null,
      title,
      slug,
      bodyMarkdown,
      baseSyncSeq: hydratedBaseRef.current.baseSyncSeq,
      baseUpdatedAt: hydratedBaseRef.current.baseUpdatedAt,
      onReplaceRoute: replaceActiveRoute,
    });
    switch (outcome.kind) {
      case "unauthorized":
        setStatusMessage("Sign in to save Note drafts.");
        return outcome;
      case "invalid":
        setStatusMessage(outcome.message);
        return outcome;
      case "ok":
        trackedDraftSlugRef.current =
          outcome.detail.note?.noteId === null ? outcome.draft.slug : null;
        setStatusMessage("Saved offline. Queued for sync.");
        setView(outcome.detail);
        return outcome;
      default: {
        const unhandled: never = outcome;
        return unhandled;
      }
    }
  }, [
    bodyMarkdown,
    replaceActiveRoute,
    routeId,
    slug,
    title,
    view.note?.noteId,
  ]);

  const handleSaveAndSync = useCallback(async () => {
    const submittedFields = {
      title: titleRef.current,
      slug: slugRef.current,
      bodyMarkdown: bodyMarkdownRef.current,
    };
    const saved = handleSaveOffline();
    if (saved.kind !== "ok") return;
    const activeUserId = sessionUserIdRef.current;
    if (activeUserId === null) return;
    const startedNavigationToken = navigationTokenRef.current;
    setSyncing(true);
    try {
      await syncActiveMobileSpace({
        expectedUserId: activeUserId,
        confirmPendingChanges: confirmPendingSpaceSwitchChanges,
      });
      if (navigationTokenRef.current !== startedNavigationToken) {
        return;
      }
      const resolved = resolveMobileNoteRouteAfterSync({
        routeId: activeRouteIdRef.current ?? saved.routeId,
        slug: saved.draft.slug,
        sessionUserId: activeUserId,
        getStore: getMobileSpaceStore,
        onReplaceRoute: replaceActiveRoute,
      });
      setView(resolved.detail);
      const reconciliation = reconcileMobileNoteEditorAfterSync({
        store: getMobileSpaceStore(),
        clientOpId: saved.draft.clientOpId,
        submitted: submittedFields,
        current: {
          title: titleRef.current,
          slug: slugRef.current,
          bodyMarkdown: bodyMarkdownRef.current,
        },
        syncedNote: resolved.detail.note,
      });
      if (reconciliation.fields.title !== titleRef.current) {
        setTitle(reconciliation.fields.title);
      }
      if (reconciliation.fields.slug !== slugRef.current) {
        setSlug(reconciliation.fields.slug);
      }
      if (reconciliation.fields.bodyMarkdown !== bodyMarkdownRef.current) {
        setBodyMarkdown(reconciliation.fields.bodyMarkdown);
      }
      if (reconciliation.updateHydratedBase && resolved.detail.note !== null) {
        hydratedBaseRef.current = {
          baseSyncSeq: resolved.detail.note.baseSyncSeq,
          baseUpdatedAt: resolved.detail.note.baseUpdatedAt,
        };
      }
      setStatusMessage(reconciliation.statusMessage);
    } catch (err) {
      setStatusMessage(
        err instanceof Error ? err.message : "Saved offline; sync pending.",
      );
    } finally {
      setSyncing(false);
    }
  }, [handleSaveOffline, replaceActiveRoute]);

  const handleInsertCandidate = useCallback(
    (candidate: MobileNoteLinkCandidate) => {
      setBodyMarkdown((prev) =>
        appendCanonicalLinkToMarkdown(prev, candidate, relation),
      );
      setShowLinkPicker(false);
    },
    [relation],
  );

  const unavailable = useMemo(() => {
    const available = new Set(
      view.linkCandidates.map(
        (candidate) => candidate.entityType + ":" + candidate.entityId,
      ),
    );
    return parseNoteReferences(bodyMarkdown).filter(
      (ref) =>
        ref.toId !== view.note?.noteId &&
        !available.has(ref.toType + ":" + ref.toId),
    );
  }, [bodyMarkdown, view.linkCandidates, view.note?.noteId]);

  return (
    <ScrollView
      style={[styles.container, { backgroundColor: tokens.colors.background }]}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
    >
      <Stack.Screen options={{ title: view.note?.title ?? "Note" }} />
      {!view.authorized || view.note === null ? (
        <View style={styles.section}>
          <Text style={[styles.empty, { color: tokens.colors.textMuted }]}>
            {!view.authorized
              ? "Sign in to open Evergreen Notes."
              : hydratingMissingNote
                ? "Loading Note..."
                : "Note not found in the local Space cache."}
          </Text>
          {view.authorized &&
          !hydratingMissingNote &&
          routeId !== null &&
          !routeId.startsWith("draft:") ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Retry Note sync"
              onPress={() => {
                pendingHydrateKeyRef.current = null;
                completedHydrateKeyRef.current = null;
                setHydrateAttempt((prev) => prev + 1);
              }}
              style={[
                styles.secondaryButton,
                {
                  borderColor: tokens.colors.border,
                  backgroundColor: tokens.colors.surfaceRaised,
                  borderRadius: tokens.radii.small,
                  alignSelf: "flex-start",
                },
              ]}
            >
              <Text
                style={[
                  styles.secondaryButtonText,
                  { color: tokens.colors.text },
                ]}
              >
                Retry sync
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : (
        <>
          <View
            style={[
              styles.section,
              {
                backgroundColor: tokens.colors.surface,
                borderColor: tokens.colors.border,
                borderRadius: tokens.radii.medium,
              },
            ]}
          >
            <View style={styles.actionRow}>
              <Text
                style={[
                  styles.label,
                  styles.flexButton,
                  { color: tokens.colors.textMuted },
                ]}
              >
                Title
              </Text>
              {sessionUserId &&
              view.note.noteId &&
              !view.note.pendingSync &&
              view.note.title === title &&
              view.note.slug === slug &&
              view.note.bodyMarkdown === bodyMarkdown ? (
                <NoteActions
                  key={view.note.noteId}
                  sessionUserId={sessionUserId}
                  noteId={view.note.noteId}
                  onNotice={setStatusMessage}
                  onDeleted={() => router.replace("/notes")}
                />
              ) : null}
            </View>
            <TextInput
              accessibilityLabel="Note title"
              value={title}
              onChangeText={setTitle}
              placeholderTextColor={tokens.colors.textFaint}
              style={[
                styles.input,
                {
                  borderColor: tokens.colors.border,
                  color: tokens.colors.text,
                  backgroundColor: tokens.colors.surfaceRaised,
                  borderRadius: tokens.radii.small,
                },
              ]}
            />
            <Text style={[styles.label, { color: tokens.colors.textMuted }]}>
              Slug
            </Text>
            <TextInput
              accessibilityLabel="Note slug"
              value={slug}
              onChangeText={setSlug}
              autoCapitalize="none"
              placeholderTextColor={tokens.colors.textFaint}
              style={[
                styles.input,
                {
                  borderColor: tokens.colors.border,
                  color: tokens.colors.text,
                  backgroundColor: tokens.colors.surfaceRaised,
                  borderRadius: tokens.radii.small,
                },
              ]}
            />
            <View style={styles.labelRow}>
              <Text style={[styles.label, { color: tokens.colors.textMuted }]}>
                Markdown
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Toggle typed link picker"
                onPress={() => setShowLinkPicker((open) => !open)}
                style={[
                  styles.secondaryButton,
                  {
                    borderColor: tokens.colors.border,
                    backgroundColor: tokens.colors.surfaceRaised,
                    borderRadius: tokens.radii.small,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.secondaryButtonText,
                    { color: tokens.colors.text },
                  ]}
                >
                  {showLinkPicker ? "Hide Relations" : "Typed @ Link"}
                </Text>
              </Pressable>
            </View>

            {showLinkPicker ? (
              <View
                style={[
                  styles.linkPicker,
                  {
                    borderColor: tokens.colors.border,
                    backgroundColor: tokens.colors.surfaceRaised,
                    borderRadius: tokens.radii.small,
                  },
                ]}
              >
                <View style={styles.relationRow}>
                  {USER_KNOWLEDGE_RELATIONS.map((rel) => (
                    <Pressable
                      key={rel}
                      accessibilityRole="button"
                      onPress={() => setRelation(rel)}
                      style={[
                        styles.relationChip,
                        {
                          borderColor:
                            relation === rel
                              ? tokens.colors.accent
                              : tokens.colors.border,
                          backgroundColor:
                            relation === rel
                              ? tokens.colors.accent
                              : tokens.colors.surface,
                          borderRadius: tokens.radii.small,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.relationChipText,
                          {
                            color:
                              relation === rel
                                ? tokens.colors.onAccent
                                : tokens.colors.text,
                          },
                        ]}
                      >
                        {rel}
                      </Text>
                    </Pressable>
                  ))}
                </View>
                {view.linkCandidates.length === 0 ? (
                  <Text
                    style={[styles.muted, { color: tokens.colors.textMuted }]}
                  >
                    No cached Documents, Highlights, or Notes to link.
                  </Text>
                ) : (
                  view.linkCandidates.slice(0, 8).map((candidate) => (
                    <Pressable
                      key={`${candidate.entityType}:${candidate.entityId}`}
                      accessibilityRole="button"
                      style={[
                        styles.candidateRow,
                        {
                          borderColor: tokens.colors.border,
                          backgroundColor: tokens.colors.surface,
                          borderRadius: tokens.radii.small,
                        },
                      ]}
                      onPress={() => handleInsertCandidate(candidate)}
                    >
                      <Text
                        style={[
                          styles.candidateTitle,
                          { color: tokens.colors.text },
                        ]}
                        numberOfLines={1}
                      >
                        {candidate.label}
                      </Text>
                      <Text
                        style={[
                          styles.candidateMeta,
                          { color: tokens.colors.textMuted },
                        ]}
                      >
                        {candidate.entityType} · {candidate.subtitle}
                      </Text>
                    </Pressable>
                  ))
                )}
              </View>
            ) : null}

            <MobileMarkdownEditor
              value={bodyMarkdown}
              onChange={setBodyMarkdown}
              documentKey={`note-detail:${routeId ?? "none"}`}
              placeholder="Write your Note..."
              variant="full"
              minHeight={180}
              linkCandidates={view.linkCandidates}
              accessibilityLabel="Note Markdown editor"
            />
            {unavailable.map((ref) => (
              <Text
                key={ref.startOffset}
                style={[styles.status, { color: tokens.colors.textMuted }]}
              >
                Source unavailable on this device · {ref.label}
              </Text>
            ))}
            {(statusMessage ?? view.note.syncError) ? (
              <Text style={[styles.status, { color: tokens.colors.accent }]}>
                {statusMessage ?? view.note.syncError}
              </Text>
            ) : null}
            <View style={styles.actionRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Save draft offline"
                style={[
                  styles.secondaryButton,
                  styles.flexButton,
                  {
                    borderColor: tokens.colors.border,
                    backgroundColor: tokens.colors.surfaceRaised,
                    borderRadius: tokens.radii.small,
                  },
                ]}
                onPress={handleSaveOffline}
              >
                <Text
                  style={[
                    styles.secondaryButtonText,
                    { color: tokens.colors.text },
                  ]}
                >
                  Save Offline
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Save and sync note"
                style={[
                  styles.primaryButton,
                  styles.flexButton,
                  {
                    backgroundColor: tokens.colors.accent,
                    borderRadius: tokens.radii.small,
                  },
                ]}
                disabled={syncing}
                onPress={() => void handleSaveAndSync()}
              >
                <Text
                  style={[
                    styles.primaryButtonText,
                    { color: tokens.colors.onAccent },
                  ]}
                >
                  {syncing ? "Syncing..." : "Save & Sync"}
                </Text>
              </Pressable>
            </View>
          </View>

          <View
            style={[
              styles.section,
              {
                backgroundColor: tokens.colors.surface,
                borderColor: tokens.colors.border,
                borderRadius: tokens.radii.medium,
              },
            ]}
          >
            <Text style={[styles.sectionTitle, { color: tokens.colors.text }]}>
              Outgoing Links ({String(view.outgoingLinks.length)})
            </Text>
            {view.outgoingLinks.length === 0 ? (
              <Text style={[styles.muted, { color: tokens.colors.textMuted }]}>
                No synced outgoing links yet.
              </Text>
            ) : (
              view.outgoingLinks.map((link) => (
                <View
                  key={link.id}
                  style={[
                    styles.linkCard,
                    {
                      borderColor: tokens.colors.border,
                      backgroundColor: tokens.colors.surfaceRaised,
                      borderRadius: tokens.radii.small,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.linkRelation,
                      { color: tokens.colors.accent },
                    ]}
                  >
                    {link.relation}
                  </Text>
                  <Text
                    style={[
                      styles.linkTarget,
                      { color: tokens.colors.textMuted },
                    ]}
                  >
                    {link.to_type} · {link.to_id}
                  </Text>
                </View>
              ))
            )}
          </View>

          <View
            style={[
              styles.section,
              {
                backgroundColor: tokens.colors.surface,
                borderColor: tokens.colors.border,
                borderRadius: tokens.radii.medium,
              },
            ]}
          >
            <Text style={[styles.sectionTitle, { color: tokens.colors.text }]}>
              Backlinks ({String(view.backlinks.length)})
            </Text>
            {view.backlinks.length === 0 ? (
              <Text style={[styles.muted, { color: tokens.colors.textMuted }]}>
                No citing Notes yet.
              </Text>
            ) : (
              view.backlinks.map((item) => (
                <Link
                  key={item.linkId}
                  href={{
                    pathname: "/notes/[id]",
                    params: { id: item.sourceNoteId },
                  }}
                  asChild
                >
                  <Pressable
                    style={StyleSheet.flatten([
                      styles.linkCard,
                      {
                        borderColor: tokens.colors.border,
                        backgroundColor: tokens.colors.surfaceRaised,
                        borderRadius: tokens.radii.small,
                      },
                    ])}
                  >
                    <View style={styles.cardTopRow}>
                      <Text
                        style={[
                          styles.candidateTitle,
                          { color: tokens.colors.text },
                        ]}
                      >
                        {item.sourceTitle}
                      </Text>
                      <Text
                        style={[
                          styles.linkRelation,
                          { color: tokens.colors.accent },
                        ]}
                      >
                        {item.relation}
                      </Text>
                    </View>
                    {item.excerpt.length > 0 ? (
                      <MobileMarkdownContent markdown={item.excerpt} compact />
                    ) : null}
                  </Pressable>
                </Link>
              ))
            )}
          </View>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  content: { padding: 16, gap: 16, paddingBottom: 32 },
  empty: { fontSize: 14 },
  section: { borderWidth: 1, padding: 14, gap: 8 },
  sectionTitle: { fontSize: 15, fontWeight: "600" },
  labelRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  label: { fontSize: 12, fontWeight: "600" },
  input: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
  },
  linkPicker: { borderWidth: 1, padding: 10, gap: 8 },
  relationRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  relationChip: { borderWidth: 1, paddingHorizontal: 10, paddingVertical: 5 },
  relationChipText: { fontSize: 12, fontWeight: "600" },
  candidateRow: { borderWidth: 1, padding: 8, gap: 2 },
  candidateTitle: { fontSize: 13, fontWeight: "600" },
  candidateMeta: { fontSize: 11 },
  muted: { fontSize: 13 },
  status: { fontSize: 12, fontWeight: "600" },
  actionRow: { flexDirection: "row", gap: 8, marginTop: 4 },
  flexButton: { flex: 1, alignItems: "center" },
  primaryButton: { paddingVertical: 10, paddingHorizontal: 14 },
  primaryButtonText: { fontSize: 13, fontWeight: "600" },
  secondaryButton: {
    borderWidth: 1,
    paddingVertical: 8,
    paddingHorizontal: 12,
  },
  secondaryButtonText: { fontSize: 13, fontWeight: "600" },
  linkCard: { borderWidth: 1, padding: 10, gap: 4 },
  cardTopRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  linkRelation: { fontSize: 11, fontWeight: "700", textTransform: "uppercase" },
  linkTarget: { fontSize: 12 },
});
