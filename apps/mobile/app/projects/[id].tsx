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
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { DocumentRow } from "@/components/DocumentRow";
import {
  HighlightActionsMenu,
  HighlightUndoBar,
  type PendingHighlightUndo,
  useStableHighlightRowKeys,
} from "@/components/HighlightActionsMenu";
import { UndoToast, useDocumentRowActions } from "@/components/UndoToast";
import { MobileMarkdownContent } from "@/components/markdown/MobileMarkdownContent";
import { MobileMarkdownEditor } from "@/components/markdown/MobileMarkdownEditor";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { DEFAULT_MOBILE_API_URL } from "@/lib/auth/supabase";
import { getMobileSpaceStore } from "@/lib/local-db";
import {
  type HighlightContextLinkResolution,
  verifyHighlightContextLink,
} from "@/lib/mobile-highlight-actions";
import { createExpoMediaFileBackend } from "@/lib/mobile-media-fs";
import {
  filterAvailableProjectDocuments,
  type MobileProjectDetailView,
  queueMobileProjectItemsChange,
  queueMobileProjectLearningPause,
  queueMobileProjectUpdate,
  reloadVerifiedMobileProjectDetailView,
} from "@/lib/mobile-parity";
import { subscribeMobileSpaceView } from "@/lib/mobile-space-view";
import { useMobileTheme } from "@/theme/theme-context";

export default function MobileProjectDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const projectId = typeof id === "string" ? id : "";
  const { session, userEmail } = useMobileAuth();
  const { tokens } = useMobileTheme();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const sessionUserIdRef = useRef<string | null>(sessionUserId);
  const accessTokenRef = useRef<string | null>(session?.access_token ?? null);
  const lastSessionUserIdRef = useRef<string | null>(sessionUserId);
  const activeProjectIdRef = useRef(projectId);
  const trackedDraftNameRef = useRef<string | null>(null);

  const [detail, setDetail] = useState<MobileProjectDetailView | null>(null);
  const {
    rowKeys: stableHighlightRowKeys,
    trackActiveHighlight,
    reconcilePromotions: reconcileHighlightRowKeys,
    reset: resetHighlightRowKeys,
  } = useStableHighlightRowKeys();
  const [editingDescription, setEditingDescription] = useState(false);
  const [descriptionDraft, setDescriptionDraft] = useState("");
  const [showAddDoc, setShowAddDoc] = useState(false);
  const [docFilter, setDocFilter] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingHighlightUndo, setPendingHighlightUndo] =
    useState<PendingHighlightUndo | null>(null);

  const replaceActiveRoute = useCallback(
    (nextProjectId: string) => {
      activeProjectIdRef.current = nextProjectId;
      trackedDraftNameRef.current = null;
      router.replace({
        pathname: "/projects/[id]",
        params: { id: nextProjectId },
      });
    },
    [router],
  );

  const reload = useCallback(
    (overrideProjectId?: string) => {
      const targetProjectId = overrideProjectId ?? activeProjectIdRef.current;
      if (targetProjectId.length === 0) return;
      const reloaded = reloadVerifiedMobileProjectDetailView({
        sessionUserId: sessionUserIdRef.current,
        getStore: getMobileSpaceStore,
        projectId: targetProjectId,
        trackedDraftName: trackedDraftNameRef.current,
        onReplaceRoute: replaceActiveRoute,
      });
      if (reloaded.detail.project !== null) {
        trackedDraftNameRef.current = reloaded.detail.project.isLocalDraft
          ? reloaded.detail.project.name
          : null;
      }
      const nextSpaceId = reloaded.detail.authorized
        ? reloaded.detail.spaceId
        : null;
      const nextHighlightIds = reloaded.detail.highlights.map((hl) => hl.id);
      if (nextSpaceId !== null) {
        reconcileHighlightRowKeys({
          spaceId: nextSpaceId,
          nextIds: nextHighlightIds,
          resolveCreatedHighlightId: (spaceId, draftId) =>
            getMobileSpaceStore().resolveCreatedHighlightId(spaceId, draftId),
          isCreatedHighlightDeduplicated: (spaceId, draftId) =>
            getMobileSpaceStore().isCreatedHighlightDeduplicated(
              spaceId,
              draftId,
            ),
        });
      } else {
        resetHighlightRowKeys([], { clearActiveKeys: true });
      }
      setDetail(reloaded.detail);
    },
    [reconcileHighlightRowKeys, replaceActiveRoute, resetHighlightRowKeys],
  );

  useEffect(() => subscribeMobileSpaceView(() => reload()), [reload]);

  useFocusEffect(
    useCallback(() => {
      reload();
    }, [reload]),
  );

  useEffect(() => {
    const sessionChanged = lastSessionUserIdRef.current !== sessionUserId;
    lastSessionUserIdRef.current = sessionUserId;
    sessionUserIdRef.current = sessionUserId;
    accessTokenRef.current = session?.access_token ?? null;
    if (sessionChanged || activeProjectIdRef.current !== projectId) {
      activeProjectIdRef.current = projectId;
      trackedDraftNameRef.current = null;
      resetHighlightRowKeys([], { clearActiveKeys: sessionChanged });
    }
    reload(projectId);
  }, [
    projectId,
    reload,
    resetHighlightRowKeys,
    session?.access_token,
    sessionUserId,
  ]);

  const getSessionUserId = useCallback(() => sessionUserIdRef.current, []);
  const getAuthToken = useCallback(() => accessTokenRef.current, []);
  const rowActions = useDocumentRowActions({
    getSessionUserId,
    getAuthToken,
    apiBaseUrl: DEFAULT_MOBILE_API_URL,
    getStore: getMobileSpaceStore,
    getFileBackend: createExpoMediaFileBackend,
    spaceId: detail?.authorized ? detail.spaceId : null,
    onReload: reload,
  });
  const pinnedIds = rowActions.readPinnedIds();

  const handleOpenDocument = useCallback(
    (documentId: string) => {
      router.push({ pathname: "/document/[id]", params: { id: documentId } });
    },
    [router],
  );

  const handleHighlightContext = useCallback(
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
          router.push({
            pathname: "/highlights",
            params: { highlightId: resolution.highlightId },
          });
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

  const project = detail?.project ?? null;
  const availableDocuments = detail?.availableDocuments;
  const filteredAvailableDocuments = useMemo(
    () => filterAvailableProjectDocuments(availableDocuments ?? [], docFilter),
    [availableDocuments, docFilter],
  );

  const handleTogglePause = useCallback(
    (paused: boolean) => {
      if (project === null) return;
      const outcome = queueMobileProjectLearningPause({
        sessionUserId: sessionUserIdRef.current,
        getStore: getMobileSpaceStore,
        projectId: project.id,
        learningPaused: paused,
      });
      if (outcome.kind === "ok") {
        setNotice(
          paused
            ? "Paused Project learning offline."
            : "Resumed Project learning offline.",
        );
        reload();
      }
    },
    [project, reload],
  );

  const handleSaveDescription = useCallback(() => {
    if (project === null) return;
    const outcome = queueMobileProjectUpdate({
      sessionUserId: sessionUserIdRef.current,
      getStore: getMobileSpaceStore,
      projectId: project.id,
      descriptionMarkdown: descriptionDraft,
    });
    if (outcome.kind === "ok") {
      setEditingDescription(false);
      setNotice("Saved Project description offline.");
      reload();
    }
  }, [descriptionDraft, project, reload]);

  const handleAddDocument = useCallback(
    (documentId: string) => {
      if (project === null) return;
      const outcome = queueMobileProjectItemsChange({
        sessionUserId: sessionUserIdRef.current,
        getStore: getMobileSpaceStore,
        projectId: project.id,
        action: "add",
        items: [{ kind: "document", documentId }],
      });
      if (outcome.kind === "ok") {
        setShowAddDoc(false);
        setNotice("Added Document to Project offline.");
        reload();
      }
    },
    [project, reload],
  );

  return (
    <ScrollView
      style={[styles.screen, { backgroundColor: tokens.colors.background }]}
      contentContainerStyle={styles.content}
    >
      <Stack.Screen options={{ title: project?.name ?? "Project" }} />
      {project === null ? (
        <Text style={[styles.muted, { color: tokens.colors.textMuted }]}>
          Project not found in local Space cache.
        </Text>
      ) : (
        <>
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
            <View style={styles.rowBetween}>
              <Text style={[styles.title, { color: tokens.colors.text }]}>
                {project.name}
              </Text>
              {!project.isLocalDraft ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    if (!editingDescription) {
                      setDescriptionDraft(project.descriptionMarkdown);
                    }
                    setEditingDescription((prev) => !prev);
                  }}
                >
                  <Text
                    style={[styles.linkText, { color: tokens.colors.accent }]}
                  >
                    {editingDescription ? "Cancel" : "Edit"}
                  </Text>
                </Pressable>
              ) : null}
            </View>

            {editingDescription ? (
              <View style={styles.editStack}>
                <MobileMarkdownEditor
                  value={descriptionDraft}
                  onChange={setDescriptionDraft}
                  documentKey={`project-desc:${project.id}`}
                  placeholder="Describe this Project..."
                  variant="full"
                  minHeight={130}
                  accessibilityLabel="Project description editor"
                />
                <Pressable
                  accessibilityRole="button"
                  onPress={handleSaveDescription}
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
                    Save Description
                  </Text>
                </Pressable>
              </View>
            ) : project.descriptionMarkdown.trim().length > 0 ? (
              <MobileMarkdownContent markdown={project.descriptionMarkdown} />
            ) : (
              <Text style={[styles.muted, { color: tokens.colors.textMuted }]}>
                No description yet.
              </Text>
            )}

            <View style={styles.pauseRow}>
              <Text style={[styles.pauseLabel, { color: tokens.colors.text }]}>
                Pause learning for this Project
              </Text>
              <Switch
                accessibilityLabel="Pause learning for this Project"
                disabled={project.isLocalDraft}
                value={project.learningPaused}
                onValueChange={handleTogglePause}
              />
            </View>

            <Link
              href={{
                pathname: "/(tabs)/review",
                params: { projectId: project.id },
              }}
              asChild
            >
              <Pressable
                accessibilityRole="button"
                style={StyleSheet.flatten([
                  styles.secondaryButton,
                  {
                    borderColor: tokens.colors.border,
                    backgroundColor: tokens.colors.surfaceRaised,
                    borderRadius: tokens.radii.small,
                  },
                ])}
              >
                <Text
                  style={[styles.linkText, { color: tokens.colors.accent }]}
                >
                  Review this Project
                </Text>
              </Pressable>
            </Link>
          </View>

          {notice !== null || rowActions.actionNotice !== null ? (
            <Text style={[styles.notice, { color: tokens.colors.accent }]}>
              {rowActions.actionNotice ?? notice}
            </Text>
          ) : null}

          <UndoToast
            entry={rowActions.undoEntry}
            onUndo={rowActions.handleUndo}
            onDismiss={rowActions.dismissUndo}
          />

          <View style={styles.rowBetween}>
            <Text style={[styles.sectionTitle, { color: tokens.colors.text }]}>
              Documents ({String(detail?.documents.length ?? 0)})
            </Text>
            {(detail?.availableDocuments.length ?? 0) > 0 &&
            !project.isLocalDraft ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  const nextOpen = !showAddDoc;
                  setShowAddDoc(nextOpen);
                  if (!nextOpen) {
                    setDocFilter("");
                  }
                }}
              >
                <Text
                  style={[styles.linkText, { color: tokens.colors.accent }]}
                >
                  {showAddDoc ? "Close" : "+ Add Document"}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {showAddDoc ? (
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
              <TextInput
                value={docFilter}
                onChangeText={setDocFilter}
                placeholder="Filter available Documents..."
                placeholderTextColor={tokens.colors.textFaint}
                accessibilityLabel="Filter available Documents"
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  styles.filterInput,
                  {
                    color: tokens.colors.text,
                    backgroundColor: tokens.colors.surfaceRaised,
                    borderColor: tokens.colors.border,
                    borderRadius: tokens.radii.small,
                  },
                ]}
              />
              {filteredAvailableDocuments.length === 0 ? (
                <Text
                  style={[styles.muted, { color: tokens.colors.textMuted }]}
                >
                  No matching Documents.
                </Text>
              ) : (
                filteredAvailableDocuments.map((doc) => (
                  <Pressable
                    key={doc.id}
                    accessibilityRole="button"
                    onPress={() => handleAddDocument(doc.id)}
                    style={[
                      styles.pickRow,
                      { borderBottomColor: tokens.colors.separator },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[styles.itemTitle, { color: tokens.colors.text }]}
                    >
                      + {doc.title}
                    </Text>
                  </Pressable>
                ))
              )}
            </View>
          ) : null}

          {(detail?.documents ?? []).map((doc) => (
            <DocumentRow
              key={doc.id}
              document={doc}
              showReadingStatus
              isPinnedOffline={pinnedIds.has(doc.id)}
              onOpen={handleOpenDocument}
              onTriage={rowActions.handleTriage}
              onTogglePinOffline={rowActions.handleTogglePinOffline}
            />
          ))}

          <HighlightUndoBar
            entry={pendingHighlightUndo}
            sessionUserId={sessionUserId}
            onRestored={(message) => {
              setNotice(message);
              reload();
            }}
            onError={(message) => setNotice(message)}
            onDismiss={() => setPendingHighlightUndo(null)}
          />

          <Text style={[styles.sectionTitle, { color: tokens.colors.text }]}>
            Highlights ({String(detail?.highlights.length ?? 0)})
          </Text>
          {(detail?.highlights ?? []).map((hl) => (
            <View
              key={stableHighlightRowKeys[hl.id] ?? hl.id}
              style={[
                styles.itemCard,
                {
                  backgroundColor: tokens.colors.surface,
                  borderColor: tokens.colors.border,
                  borderRadius: tokens.radii.medium,
                },
              ]}
            >
              <Text style={[styles.quote, { color: tokens.colors.text }]}>
                {hl.text}
              </Text>
              {hl.note !== null && hl.note.trim().length > 0 ? (
                <MobileMarkdownContent markdown={hl.note} compact />
              ) : null}
              <View style={styles.rowBetween}>
                <Pressable
                  accessibilityRole="link"
                  onPress={() => {
                    const resolution = verifyHighlightContextLink(
                      {
                        sessionUserId: sessionUserIdRef.current,
                        getStore: getMobileSpaceStore,
                      },
                      {
                        highlightId: hl.id,
                        expectedDocumentId: hl.documentId,
                      },
                    );
                    handleHighlightContext(resolution);
                  }}
                >
                  <Text
                    style={[styles.linkText, { color: tokens.colors.accent }]}
                  >
                    {hl.sourceTitle}
                  </Text>
                </Pressable>
                <HighlightActionsMenu
                  highlight={{
                    id: hl.id,
                    documentId: hl.documentId,
                    text: hl.text,
                    note: hl.note,
                    color: hl.color,
                    sourceTitle: hl.sourceTitle,
                    author: hl.sourceAuthor,
                    locator: hl.locationStart ?? hl.attributedLocator,
                    enrolment: hl.enrolment,
                    enrolled: hl.enrolled,
                    paused: hl.paused,
                    projectIds: hl.projectIds,
                    isStandalone: hl.isStandalone,
                  }}
                  sessionUserId={sessionUserId}
                  showOpenContext
                  onNotice={setNotice}
                  onDeleted={(undo) => {
                    setPendingHighlightUndo(undo);
                    setNotice(undo.message);
                  }}
                  onOpenContext={handleHighlightContext}
                  onChanged={() => reload()}
                  menuKey={stableHighlightRowKeys[hl.id] ?? hl.id}
                  onModalActiveChange={trackActiveHighlight}
                />
              </View>
            </View>
          ))}

          <Text style={[styles.sectionTitle, { color: tokens.colors.text }]}>
            Notes ({String(detail?.notes.length ?? 0)})
          </Text>
          {(detail?.notes ?? []).map((note) => (
            <Link
              key={note.id}
              href={{ pathname: "/notes/[id]", params: { id: note.id } }}
              asChild
            >
              <Pressable
                style={StyleSheet.flatten([
                  styles.itemCard,
                  {
                    backgroundColor: tokens.colors.surface,
                    borderColor: tokens.colors.border,
                    borderRadius: tokens.radii.medium,
                  },
                ])}
              >
                <Text style={[styles.itemTitle, { color: tokens.colors.text }]}>
                  {note.title}
                </Text>
              </Pressable>
            </Link>
          ))}
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 16, gap: 12, paddingBottom: 36 },
  muted: { fontSize: 13 },
  card: { borderWidth: 1, padding: 14, gap: 10 },
  rowBetween: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  title: { fontSize: 18, fontWeight: "700", flex: 1 },
  linkText: { fontSize: 13, fontWeight: "600" },
  editStack: { gap: 8 },
  primaryButton: {
    paddingVertical: 10,
    paddingHorizontal: 14,
    alignItems: "center",
  },
  primaryLabel: { fontSize: 13, fontWeight: "600" },
  secondaryButton: {
    borderWidth: 1,
    paddingVertical: 9,
    paddingHorizontal: 12,
    alignItems: "center",
  },
  pauseRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  pauseLabel: { fontSize: 14, fontWeight: "500" },
  notice: { fontSize: 12, fontWeight: "600" },
  sectionTitle: { fontSize: 15, fontWeight: "700", marginTop: 4 },
  filterInput: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
  },
  pickRow: { paddingVertical: 8, borderBottomWidth: 1 },
  itemCard: { borderWidth: 1, padding: 12, gap: 6 },
  itemTitle: { fontSize: 14, fontWeight: "600" },
  quote: { fontSize: 14, lineHeight: 20 },
});
