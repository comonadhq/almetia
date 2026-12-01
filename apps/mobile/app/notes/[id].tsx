import {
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
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { GEIST_MOBILE_PALETTES } from "@/components/reader/geist-theme";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { getMobileSpaceStore } from "@/lib/local-db";
import {
  appendCanonicalLinkToMarkdown,
  commitMobileNoteDraftEdit,
  type MobileNoteLinkCandidate,
  reconcileMobileNoteEditorAfterSync,
  reloadVerifiedNoteDetail,
  resolveMobileNoteRouteAfterSync,
  type VerifiedNoteDetailView,
} from "@/lib/mobile-notes";
import { subscribeMobileSpaceView } from "@/lib/mobile-space-view";
import {
  confirmPendingSpaceSwitchChanges,
  syncActiveMobileSpace,
} from "@/lib/sync-active-space";

const LIGHT_GEIST = GEIST_MOBILE_PALETTES.light;

const EMPTY_DETAIL_VIEW: VerifiedNoteDetailView = {
  authorized: false,
  spaceId: null,
  note: null,
  outgoingLinks: [],
  backlinks: [],
  linkCandidates: [],
};

export default function MobileNoteDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const routeId = typeof id === "string" && id.length > 0 ? id : null;
  const activeRouteIdRef = useRef<string | null>(routeId);
  const { session, userEmail } = useMobileAuth();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const sessionUserIdRef = useRef<string | null>(sessionUserId);
  sessionUserIdRef.current = sessionUserId;

  const [view, setView] = useState<VerifiedNoteDetailView>(EMPTY_DETAIL_VIEW);
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [bodyMarkdown, setBodyMarkdown] = useState("");
  const titleRef = useRef(title);
  titleRef.current = title;
  const slugRef = useRef(slug);
  slugRef.current = slug;
  const bodyMarkdownRef = useRef(bodyMarkdown);
  bodyMarkdownRef.current = bodyMarkdown;
  const [relation, setRelation] = useState<UserKnowledgeRelation>("backlink");
  const [showLinkPicker, setShowLinkPicker] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const hydratedBaseRef = useRef<{
    baseSyncSeq: number | null;
    baseUpdatedAt: string | null;
  }>({ baseSyncSeq: null, baseUpdatedAt: null });
  const skipNextRouteHydrationRef = useRef<string | null>(null);
  const lastHydratedSessionRef = useRef<string | null>(sessionUserId);
  const navigationTokenRef = useRef(0);
  const trackedDraftSlugRef = useRef<string | null>(null);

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
      if (hydrateFields) {
        if (next.note !== null) {
          setTitle(next.note.title);
          setSlug(next.note.slug);
          setBodyMarkdown(next.note.bodyMarkdown);
          hydratedBaseRef.current = {
            baseSyncSeq: next.note.baseSyncSeq,
            baseUpdatedAt: next.note.baseUpdatedAt,
          };
        } else {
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

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
    >
      <Stack.Screen options={{ title: view.note?.title ?? "Note" }} />
      {!view.authorized || view.note === null ? (
        <Text style={styles.empty}>
          {view.authorized
            ? "Note not found in the local Space cache."
            : "Sign in to open Evergreen Notes."}
        </Text>
      ) : (
        <>
          <View style={styles.section}>
            <Text style={styles.label}>Title</Text>
            <TextInput
              accessibilityLabel="Note title"
              value={title}
              onChangeText={setTitle}
              style={styles.input}
            />
            <Text style={styles.label}>Slug</Text>
            <TextInput
              accessibilityLabel="Note slug"
              value={slug}
              onChangeText={setSlug}
              autoCapitalize="none"
              style={styles.input}
            />
            <View style={styles.labelRow}>
              <Text style={styles.label}>Markdown</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Toggle link picker"
                onPress={() => setShowLinkPicker((open) => !open)}
                style={styles.secondaryButton}
              >
                <Text style={styles.secondaryButtonText}>
                  {showLinkPicker ? "Hide @ Links" : "Insert @ Link"}
                </Text>
              </Pressable>
            </View>

            {showLinkPicker ? (
              <View style={styles.linkPicker}>
                <View style={styles.relationRow}>
                  {USER_KNOWLEDGE_RELATIONS.map((rel) => (
                    <Pressable
                      key={rel}
                      accessibilityRole="button"
                      onPress={() => setRelation(rel)}
                      style={[
                        styles.relationChip,
                        relation === rel ? styles.relationChipActive : null,
                      ]}
                    >
                      <Text
                        style={[
                          styles.relationChipText,
                          relation === rel
                            ? styles.relationChipTextActive
                            : null,
                        ]}
                      >
                        {rel}
                      </Text>
                    </Pressable>
                  ))}
                </View>
                {view.linkCandidates.length === 0 ? (
                  <Text style={styles.muted}>
                    No cached Documents, Highlights, or Notes to link.
                  </Text>
                ) : (
                  view.linkCandidates.slice(0, 8).map((candidate) => (
                    <Pressable
                      key={`${candidate.entityType}:${candidate.entityId}`}
                      accessibilityRole="button"
                      style={styles.candidateRow}
                      onPress={() => handleInsertCandidate(candidate)}
                    >
                      <Text style={styles.candidateTitle} numberOfLines={1}>
                        {candidate.label}
                      </Text>
                      <Text style={styles.candidateMeta}>
                        {candidate.entityType} · {candidate.subtitle}
                      </Text>
                    </Pressable>
                  ))
                )}
              </View>
            ) : null}

            <TextInput
              accessibilityLabel="Note Markdown body"
              value={bodyMarkdown}
              onChangeText={setBodyMarkdown}
              multiline
              style={[styles.input, styles.markdownInput]}
            />
            {(statusMessage ?? view.note.syncError) ? (
              <Text style={styles.status}>
                {statusMessage ?? view.note.syncError}
              </Text>
            ) : null}
            <View style={styles.actionRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Save draft offline"
                style={styles.secondaryButton}
                onPress={handleSaveOffline}
              >
                <Text style={styles.secondaryButtonText}>Save Offline</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Save and sync note"
                style={styles.primaryButton}
                disabled={syncing}
                onPress={() => void handleSaveAndSync()}
              >
                <Text style={styles.primaryButtonText}>
                  {syncing ? "Syncing..." : "Save & Sync"}
                </Text>
              </Pressable>
            </View>
          </View>

          <View style={styles.section}>
            <Text style={styles.sectionTitle}>
              Outgoing Links ({String(view.outgoingLinks.length)})
            </Text>
            {view.outgoingLinks.length === 0 ? (
              <Text style={styles.muted}>No synced outgoing links yet.</Text>
            ) : (
              view.outgoingLinks.map((link) => (
                <View key={link.id} style={styles.linkCard}>
                  <Text style={styles.linkRelation}>{link.relation}</Text>
                  <Text style={styles.linkTarget}>
                    {link.to_type} · {link.to_id}
                  </Text>
                </View>
              ))
            )}
          </View>

          <View style={styles.section}>
            <Text style={styles.sectionTitle}>
              Backlinks ({String(view.backlinks.length)})
            </Text>
            {view.backlinks.length === 0 ? (
              <Text style={styles.muted}>No citing Notes yet.</Text>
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
                  <Pressable style={styles.linkCard}>
                    <View style={styles.cardTopRow}>
                      <Text style={styles.candidateTitle}>
                        {item.sourceTitle}
                      </Text>
                      <Text style={styles.linkRelation}>{item.relation}</Text>
                    </View>
                    {item.excerpt.length > 0 ? (
                      <Text style={styles.muted} numberOfLines={3}>
                        {item.excerpt}
                      </Text>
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
  container: { flex: 1, backgroundColor: LIGHT_GEIST.surface },
  content: { padding: 16, gap: 16 },
  section: {
    backgroundColor: LIGHT_GEIST.background,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: LIGHT_GEIST.border,
    padding: 14,
    gap: 8,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: "600",
    color: LIGHT_GEIST.text,
  },
  labelRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  label: {
    fontSize: 12,
    fontWeight: "600",
    color: LIGHT_GEIST.textMuted,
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
  markdownInput: {
    minHeight: 160,
    textAlignVertical: "top",
  },
  linkPicker: {
    borderWidth: 1,
    borderColor: LIGHT_GEIST.border,
    borderRadius: 8,
    padding: 10,
    gap: 8,
    backgroundColor: LIGHT_GEIST.surface,
  },
  relationRow: {
    flexDirection: "row",
    gap: 6,
  },
  relationChip: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: LIGHT_GEIST.border,
    backgroundColor: LIGHT_GEIST.background,
  },
  relationChipActive: {
    borderColor: "#1d5b79",
    backgroundColor: "#1d5b79",
  },
  relationChipText: {
    fontSize: 12,
    fontWeight: "500",
    color: LIGHT_GEIST.text,
  },
  relationChipTextActive: {
    color: "#ffffff",
  },
  candidateRow: {
    paddingVertical: 6,
    borderTopWidth: 1,
    borderTopColor: LIGHT_GEIST.border,
  },
  candidateTitle: {
    fontSize: 14,
    fontWeight: "600",
    color: LIGHT_GEIST.text,
  },
  candidateMeta: {
    fontSize: 12,
    color: LIGHT_GEIST.textMuted,
  },
  actionRow: {
    flexDirection: "row",
    gap: 10,
    marginTop: 4,
  },
  primaryButton: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: "#1d5b79",
  },
  primaryButtonText: {
    fontSize: 13,
    fontWeight: "600",
    color: "#ffffff",
  },
  secondaryButton: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: LIGHT_GEIST.border,
    backgroundColor: LIGHT_GEIST.surface,
  },
  secondaryButtonText: {
    fontSize: 13,
    fontWeight: "600",
    color: "#1d5b79",
  },
  status: {
    fontSize: 12,
    color: "#1d5b79",
  },
  linkCard: {
    borderWidth: 1,
    borderColor: LIGHT_GEIST.border,
    borderRadius: 8,
    padding: 10,
    gap: 4,
    backgroundColor: LIGHT_GEIST.surface,
  },
  cardTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  linkRelation: {
    fontSize: 11,
    fontWeight: "600",
    color: "#1d5b79",
  },
  linkTarget: {
    fontSize: 13,
    color: LIGHT_GEIST.text,
  },
  muted: {
    fontSize: 13,
    color: LIGHT_GEIST.textMuted,
  },
  empty: {
    marginTop: 40,
    textAlign: "center",
    fontSize: 14,
    color: LIGHT_GEIST.textMuted,
  },
});
