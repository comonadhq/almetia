import type { LocalLearningEnrolmentRow } from "@almetia/sqlite-sync";
import type { RemovalAction } from "@almetia/schemas";
import { MobileMemoriseSheet } from "./MobileMemoriseSheet";
import { syncActiveMobileSpace } from "@/lib/sync-active-space";
import { MobileRemovalSheet } from "./MobileRemovalSheet";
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
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { MobileMarkdownEditor } from "@/components/markdown/MobileMarkdownEditor";
import { HIGHLIGHT_SWATCHES } from "@/components/reader/geist-theme";
import { returnAccessibilityFocus } from "@/lib/back-layer";
import { useAndroidBackLayers } from "@/lib/use-android-back-layers";
import type {
  HighlightCardCaptureTarget,
  HighlightShareGuard,
  HighlightShareRuntime,
} from "@/lib/highlight-share";
import { getMobileSpaceStore } from "@/lib/local-db";
import {
  captureHighlightEditSessionBase,
  type HighlightActionEnv,
  type HighlightActionPlan,
  resolveHighlightAction,
  type HighlightContextLinkResolution,
  type HighlightEditRevisionAnchor,
  type HighlightEditSessionBase,
  type HighlightPromotionMapping,
  type HighlightUpdatePatch,
  highlightFlow,
  listAssignableProjectsForHighlight,
  mergePromotedHighlightRowKeys,
  normalizeComparableHighlightNote,
  resolveHighlightEditSaveBase,
} from "@/lib/mobile-highlight-actions";
import {
  resolveModalAnimationType,
  useReducedMotion,
} from "@/lib/use-reduced-motion";
import { useMobileTheme } from "@/theme/theme-context";
import {
  type ContextMenuAction,
  NativeContextMenu,
} from "@/ui/native/controls";
import { HighlightShareCard } from "./HighlightShareCard";

export interface HighlightActionSubject {
  readonly id: string;
  readonly documentId: string | null;
  readonly text: string;
  readonly note: string | null;
  readonly color: string | null;
  readonly sourceTitle?: string | null | undefined;
  readonly author?: string | null | undefined;
  readonly locator?: string | null | undefined;
  readonly enrolment?: LocalLearningEnrolmentRow | undefined;
  readonly enrolled?: boolean | undefined;
  readonly paused?: boolean | undefined;
  readonly projectIds?: readonly string[] | undefined;
  readonly isStandalone?: boolean | undefined;
}

export interface PendingHighlightUndo {
  readonly outboxOpId: string;
  readonly highlightId: string;
  readonly message: string;
}

export interface HighlightEditDraftSession {
  readonly open: boolean;
  readonly note: string;
  readonly color: string;
  readonly sessionKey: string;
  readonly initialNote: string;
  readonly initialColor: string;
  readonly sessionBase: HighlightEditSessionBase | null;
}

export interface HighlightActionsMenuProps {
  readonly highlight: HighlightActionSubject;
  readonly sessionUserId: string | null;
  readonly showOpenContext?: boolean | undefined;
  readonly label?: string | undefined;
  readonly shareRuntime?: HighlightShareRuntime | undefined;
  readonly shareGuard?: HighlightShareGuard | undefined;
  readonly controlledEditDraft?:
    | {
        readonly value: HighlightEditDraftSession | null;
        readonly onChange: (next: HighlightEditDraftSession | null) => void;
      }
    | undefined;
  readonly onNotice?: ((message: string) => void) | undefined;
  readonly onDeleted?: ((undo: PendingHighlightUndo) => void) | undefined;
  readonly onOpenContext?:
    ((resolution: HighlightContextLinkResolution) => void) | undefined;
  readonly onChanged?: (() => void) | undefined;
  readonly menuKey?: string | undefined;
  readonly onModalActiveChange?:
    ((highlightId: string, active: boolean) => void) | undefined;
}

export function useStableHighlightRowKeys() {
  const prevIdsRef = useRef<readonly string[]>([]);
  const rowKeysRef = useRef<Readonly<Record<string, string>>>({});
  const activeIdsRef = useRef<Set<string>>(new Set());
  const transferredActiveTargetRef = useRef<Map<string, string>>(new Map());
  const [rowKeys, setRowKeys] = useState<Readonly<Record<string, string>>>({});

  const trackActiveHighlight = useCallback(
    (highlightId: string, active: boolean) => {
      if (active) {
        activeIdsRef.current.add(highlightId);
        return;
      }
      activeIdsRef.current.delete(highlightId);
      let currentId: string | undefined = highlightId;
      const visited = new Set<string>();
      while (currentId !== undefined && !visited.has(currentId)) {
        visited.add(currentId);
        const transferredTarget =
          transferredActiveTargetRef.current.get(currentId);
        transferredActiveTargetRef.current.delete(currentId);
        if (transferredTarget !== undefined) {
          activeIdsRef.current.delete(transferredTarget);
        }
        currentId = transferredTarget;
      }
    },
    [],
  );

  const reset = useCallback(
    (
      initialIds: readonly string[] = [],
      options?: { readonly clearActiveKeys?: boolean | undefined },
    ) => {
      prevIdsRef.current = initialIds;
      const preserved: Record<string, string> = {};
      if (options?.clearActiveKeys !== true) {
        for (const activeId of activeIdsRef.current) {
          const existingKey = rowKeysRef.current[activeId];
          if (existingKey !== undefined) {
            preserved[activeId] = existingKey;
          }
        }
      }
      rowKeysRef.current = preserved;
      setRowKeys((prev) => {
        const prevKeys = Object.keys(prev);
        const nextKeys = Object.keys(preserved);
        if (
          prevKeys.length === nextKeys.length &&
          nextKeys.every((key) => prev[key] === preserved[key])
        ) {
          return prev;
        }
        return preserved;
      });
    },
    [],
  );

  const reconcilePromotions = useCallback(
    (params: {
      readonly spaceId: string | null;
      readonly nextIds: readonly string[];
      readonly resolveCreatedHighlightId: (
        spaceId: string,
        draftId: string,
      ) => string | null;
      readonly isCreatedHighlightDeduplicated?:
        ((spaceId: string, draftId: string) => boolean) | undefined;
      readonly extraResolveIds?:
        readonly (string | null | undefined)[] | undefined;
    }): ReadonlyMap<string, string> => {
      const resolvedIds = new Map<string, string>();
      const prevIds = prevIdsRef.current;
      if (params.spaceId !== null) {
        const promotions: HighlightPromotionMapping[] = [];
        for (const prevId of prevIds) {
          try {
            const resolved = params.resolveCreatedHighlightId(
              params.spaceId,
              prevId,
            );
            if (resolved !== null && resolved !== prevId) {
              resolvedIds.set(prevId, resolved);
              let deduplicated = false;
              if (params.isCreatedHighlightDeduplicated !== undefined) {
                try {
                  deduplicated = params.isCreatedHighlightDeduplicated(
                    params.spaceId,
                    prevId,
                  );
                } catch {}
              }
              promotions.push({
                draftId: prevId,
                serverId: resolved,
                deduplicated,
              });
            }
          } catch {}
        }
        if (params.extraResolveIds !== undefined) {
          for (const candidateId of params.extraResolveIds) {
            if (
              candidateId === null ||
              candidateId === undefined ||
              resolvedIds.has(candidateId)
            ) {
              continue;
            }
            try {
              const resolved = params.resolveCreatedHighlightId(
                params.spaceId,
                candidateId,
              );
              if (resolved !== null && resolved !== candidateId) {
                resolvedIds.set(candidateId, resolved);
              }
            } catch {}
          }
        }

        if (promotions.length > 0) {
          const merged = mergePromotedHighlightRowKeys({
            current: rowKeysRef.current,
            previousIds: prevIds,
            nextIds: params.nextIds,
            promotions,
            activeIds: activeIdsRef.current,
          });
          if (merged.rowKeys !== rowKeysRef.current) {
            rowKeysRef.current = merged.rowKeys;
            setRowKeys(merged.rowKeys);
          }
          for (const transfer of merged.activeTransfers) {
            if (activeIdsRef.current.has(transfer.draftId)) {
              activeIdsRef.current.delete(transfer.draftId);
              activeIdsRef.current.add(transfer.serverId);
              transferredActiveTargetRef.current.set(
                transfer.draftId,
                transfer.serverId,
              );
            }
          }
        }
      }
      prevIdsRef.current = params.nextIds;
      return resolvedIds;
    },
    [],
  );

  const getActiveHighlightIds = useCallback(
    (): readonly string[] => Array.from(activeIdsRef.current),
    [],
  );

  return {
    rowKeys,
    getActiveHighlightIds,
    trackActiveHighlight,
    reconcilePromotions,
    reset,
  };
}

export function HighlightUndoBar(props: {
  readonly entry: PendingHighlightUndo | null;
  readonly sessionUserId: string | null;
  readonly onRestored: (message: string) => void;
  readonly onError: (message: string) => void;
  readonly onDismiss: () => void;
}) {
  const { tokens } = useMobileTheme();
  const { entry, sessionUserId, onRestored, onError, onDismiss } = props;
  if (entry === null) return null;

  const handleUndo = async () => {
    const result = await highlightFlow(
      { sessionUserId, getStore: getMobileSpaceStore },
      {
        kind: "undo_delete",
        outboxOpId: entry.outboxOpId,
        highlightId: entry.highlightId,
      },
    );
    if (result.ok) {
      onRestored("Restored Highlight.");
    } else {
      onError(result.error.message);
    }
    onDismiss();
  };

  return (
    <View
      testID="highlight-undo-bar"
      accessibilityLiveRegion="polite"
      style={[
        styles.undoBar,
        {
          backgroundColor: tokens.colors.surfaceRaised,
          borderColor: tokens.colors.border,
          borderRadius: tokens.radii.medium,
        },
      ]}
    >
      <Text style={[styles.undoText, { color: tokens.colors.text }]}>
        {entry.message}
      </Text>
      <View style={styles.undoActions}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Undo delete Highlight"
          onPress={() => void handleUndo()}
          style={[
            styles.smallButton,
            {
              backgroundColor: tokens.colors.accent,
              borderRadius: tokens.radii.small,
            },
          ]}
        >
          <Text
            style={[styles.smallButtonText, { color: tokens.colors.onAccent }]}
          >
            Undo
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Dismiss undo banner"
          onPress={onDismiss}
          style={[
            styles.smallButton,
            {
              borderWidth: 1,
              borderColor: tokens.colors.border,
              borderRadius: tokens.radii.small,
            },
          ]}
        >
          <Text style={[styles.smallButtonText, { color: tokens.colors.text }]}>
            Dismiss
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

export function HighlightActionsMenu(props: HighlightActionsMenuProps) {
  const {
    highlight,
    sessionUserId,
    showOpenContext,
    label,
    shareRuntime,
    shareGuard,
    controlledEditDraft,
    onNotice,
    onDeleted,
    onOpenContext,
    onChanged,
    menuKey,
    onModalActiveChange,
  } = props;
  const { tokens } = useMobileTheme();
  const [memoriseId, setMemoriseId] = useState<string | null>(null);
  const [removal, setRemoval] = useState<{
    action: RemovalAction;
    enrolment?: LocalLearningEnrolmentRow;
    draft?: Extract<HighlightActionPlan, { kind: "delete_highlight" }>;
  } | null>(null);
  const reduceMotion = useReducedMotion();
  const modalAnimationType = resolveModalAnimationType(reduceMotion);
  const cardRef = useRef<ComponentRef<typeof View> | null>(null);
  const menuAnchorRef = useRef<ComponentRef<typeof Pressable> | null>(null);
  const sharingCardRef = useRef(false);
  const sharingFallbackTextRef = useRef(false);
  const shareCardRequestIdRef = useRef<string | null>(null);
  const shareCardAttemptSeqRef = useRef(0);
  const nextShareCardRequestId = useCallback(() => {
    shareCardAttemptSeqRef.current += 1;
    return `card:${highlight.id}:${String(Date.now())}:${String(shareCardAttemptSeqRef.current)}`;
  }, [highlight.id]);
  const editSessionSeqRef = useRef(0);
  const onModalActiveChangeRef = useRef(onModalActiveChange);
  const reportedActiveIdRef = useRef<string | null>(null);
  const menuOpenRef = useRef(false);
  const menuOpenedHighlightIdRef = useRef<string | null>(null);
  const projectsOpenedHighlightIdRef = useRef<string | null>(null);
  const projectsOpenRef = useRef(false);
  const cardShareOpenRef = useRef(false);

  useEffect(() => {
    onModalActiveChangeRef.current = onModalActiveChange;
  }, [onModalActiveChange]);

  const syncReportedActive = useCallback((nextId: string | null) => {
    const prevId = reportedActiveIdRef.current;
    if (prevId === nextId) return;
    reportedActiveIdRef.current = nextId;
    if (prevId !== null) {
      onModalActiveChangeRef.current?.(prevId, false);
    }
    if (nextId !== null) {
      onModalActiveChangeRef.current?.(nextId, true);
    }
  }, []);

  const [localEditDraft, setLocalEditDraft] =
    useState<HighlightEditDraftSession | null>(null);
  const activeEditDraft =
    controlledEditDraft !== undefined
      ? controlledEditDraft.value
      : localEditDraft;
  const activeEditDraftRef = useRef<HighlightEditDraftSession | null>(
    activeEditDraft,
  );
  useEffect(() => {
    activeEditDraftRef.current = activeEditDraft;
  }, [activeEditDraft]);
  const notifyModalActive = useCallback(
    (highlightId: string) => {
      const isOpen =
        memoriseId !== null ||
        removal !== null ||
        menuOpenRef.current ||
        activeEditDraftRef.current?.open === true ||
        projectsOpenRef.current ||
        cardShareOpenRef.current;
      syncReportedActive(isOpen ? highlightId : null);
    },
    [syncReportedActive, removal, memoriseId],
  );
  const setActiveEditDraft = useCallback(
    (
      next:
        | HighlightEditDraftSession
        | null
        | ((
            prev: HighlightEditDraftSession | null,
          ) => HighlightEditDraftSession | null),
    ) => {
      const resolved =
        typeof next === "function" ? next(activeEditDraftRef.current) : next;
      activeEditDraftRef.current = resolved;
      notifyModalActive(highlight.id);
      if (controlledEditDraft !== undefined) {
        controlledEditDraft.onChange(resolved);
        return;
      }
      setLocalEditDraft(resolved);
    },
    [controlledEditDraft, highlight.id, notifyModalActive],
  );
  const editOpen = activeEditDraft?.open === true;
  const editNote = activeEditDraft?.note ?? highlight.note ?? "";
  const editColor = activeEditDraft?.color ?? highlight.color ?? "amber";
  const editSessionKey =
    activeEditDraft?.sessionKey ?? `hl-action-edit:${highlight.id}`;
  const setEditNote = useCallback(
    (note: string) => {
      setActiveEditDraft((prev) => (prev !== null ? { ...prev, note } : null));
    },
    [setActiveEditDraft],
  );
  const setEditColor = useCallback(
    (color: string) => {
      setActiveEditDraft((prev) => (prev !== null ? { ...prev, color } : null));
    },
    [setActiveEditDraft],
  );
  const [projectsOpen, setProjectsOpenState] = useState(false);
  const [cardShareOpen, setCardShareOpenState] = useState(false);
  const setProjectsOpen = useCallback(
    (next: boolean) => {
      projectsOpenRef.current = next;
      setProjectsOpenState(next);
      notifyModalActive(highlight.id);
    },
    [highlight.id, notifyModalActive],
  );
  const setCardShareOpen = useCallback(
    (next: boolean) => {
      cardShareOpenRef.current = next;
      setCardShareOpenState(next);
      notifyModalActive(highlight.id);
    },
    [highlight.id, notifyModalActive],
  );
  const handleContextMenuOpenChange = useCallback(
    (open: boolean) => {
      menuOpenRef.current = open;
      if (open) {
        menuOpenedHighlightIdRef.current = highlight.id;
      }
      notifyModalActive(highlight.id);
    },
    [highlight.id, notifyModalActive],
  );
  const [cardShareUnconfirmed, setCardShareUnconfirmed] = useState(false);
  const [sharingCard, setSharingCard] = useState(false);
  const [sharingFallbackText, setSharingFallbackText] = useState(false);
  const { height: windowHeight } = useWindowDimensions();
  const modalMaxHeight = Math.max(280, Math.floor(windowHeight * 0.85));
  const cardPreviewMaxHeight = Math.max(160, Math.floor(windowHeight * 0.52));

  const restoreMenuFocus = useCallback(() => {
    returnAccessibilityFocus({
      node: menuAnchorRef.current,
      findNodeHandle: () => findNodeHandle(menuAnchorRef.current),
      setAccessibilityFocus: (tag) => {
        AccessibilityInfo.setAccessibilityFocus(tag);
      },
    });
  }, []);

  const closeCardShare = useCallback(() => {
    setCardShareOpen(false);
    setCardShareUnconfirmed(false);
    shareCardRequestIdRef.current = null;
    restoreMenuFocus();
  }, [restoreMenuFocus, setCardShareOpen]);

  const closeEditModal = useCallback(() => {
    setActiveEditDraft(null);
    restoreMenuFocus();
  }, [restoreMenuFocus, setActiveEditDraft]);

  const closeProjectsModal = useCallback(() => {
    projectsOpenedHighlightIdRef.current = null;
    setProjectsOpen(false);
    restoreMenuFocus();
  }, [restoreMenuFocus, setProjectsOpen]);

  const anyModalOpen =
    editOpen ||
    projectsOpen ||
    cardShareOpen ||
    removal !== null ||
    memoriseId !== null;

  useEffect(() => {
    if (!menuOpenRef.current) {
      menuOpenedHighlightIdRef.current = null;
    }
    notifyModalActive(highlight.id);
  }, [anyModalOpen, highlight.id, notifyModalActive]);

  useEffect(
    () => () => {
      syncReportedActive(null);
    },
    [syncReportedActive],
  );

  useAndroidBackLayers(
    () => [
      {
        kind: "modal",
        active: cardShareOpen,
        id: "highlight-card-share",
        dismiss: () => {
          setCardShareOpen(false);
          setCardShareUnconfirmed(false);
          shareCardRequestIdRef.current = null;
        },
        returnFocus: restoreMenuFocus,
      },
      {
        kind: "modal",
        active: projectsOpen,
        id: "highlight-project-picker",
        dismiss: () => {
          projectsOpenedHighlightIdRef.current = null;
          setProjectsOpen(false);
        },
        returnFocus: restoreMenuFocus,
      },
      {
        kind: "modal",
        active: editOpen,
        id: "highlight-edit-modal",
        dismiss: () => setActiveEditDraft(null),
        returnFocus: restoreMenuFocus,
      },
    ],
    anyModalOpen,
  );

  const paused = highlight.paused === true;
  const isEnrolled = highlight.enrolled === true;

  const buildEnv = useCallback(
    (cardViewRef?: HighlightCardCaptureTarget): HighlightActionEnv => ({
      sessionUserId,
      getStore: getMobileSpaceStore,
      ...(shareRuntime !== undefined ? { shareRuntime } : {}),
      ...(shareGuard !== undefined ? { shareGuard } : {}),
      ...(cardViewRef !== undefined ? { cardViewRef } : {}),
    }),
    [sessionUserId, shareGuard, shareRuntime],
  );

  const actions = useMemo<readonly ContextMenuAction[]>(() => {
    const items: ContextMenuAction[] = [
      { id: "memorise", title: "Memorise" },
      { id: "edit", title: "Edit note & color" },
      { id: "copy", title: "Copy with attribution" },
      { id: "share_text", title: "Share text" },
      { id: "share_card", title: "Share card image" },
      { id: "assign_project", title: "Assign to Project" },
      {
        id: "toggle_enrolment",
        title: isEnrolled
          ? "Pause Daily Review"
          : paused
            ? "Resume Daily Review"
            : "Enrol in Daily Review",
      },
    ];
    if (showOpenContext === true && onOpenContext !== undefined) {
      items.push({ id: "open_context", title: "Open in context" });
    }
    if (isEnrolled || paused)
      items.push({ id: "end", title: "Remove from memory" });
    items.push({
      id: "delete",
      title: "Delete Highlight",
      destructive: true,
    });
    return items;
  }, [isEnrolled, paused, onOpenContext, showOpenContext]);

  const handleAction = useCallback(
    async (actionId: string) => {
      const actionHighlightId =
        menuOpenedHighlightIdRef.current ?? highlight.id;
      menuOpenedHighlightIdRef.current = null;
      switch (actionId) {
        case "edit": {
          const initialNote = highlight.note ?? "";
          const initialColor = highlight.color ?? "amber";
          let sessionBase: HighlightEditSessionBase | null = null;
          try {
            sessionBase = captureHighlightEditSessionBase(
              getMobileSpaceStore(),
              highlight.id,
              initialNote,
            );
          } catch {}
          editSessionSeqRef.current += 1;
          setActiveEditDraft({
            open: true,
            note: initialNote,
            color: initialColor,
            sessionKey: `hl-action-edit:${highlight.id}:${String(editSessionSeqRef.current)}`,
            initialNote: normalizeComparableHighlightNote(initialNote),
            initialColor,
            sessionBase,
          });
          return;
        }
        case "copy": {
          const res = await highlightFlow(buildEnv(), {
            kind: "copy_attributed",
            highlightId: highlight.id,
          });
          onNotice?.(
            res.ok ? "Copied Highlight with attribution." : res.error.message,
          );
          return;
        }
        case "share_text": {
          const res = await highlightFlow(buildEnv(), {
            kind: "share_text",
            highlightId: highlight.id,
          });
          if (res.ok && res.value.event.kind === "shared") {
            onNotice?.(
              res.value.event.outcome.kind === "dismissed"
                ? "Share cancelled."
                : "Shared Highlight text.",
            );
          } else if (!res.ok) {
            onNotice?.(res.error.message);
          }
          return;
        }
        case "share_card": {
          shareCardRequestIdRef.current = nextShareCardRequestId();
          setCardShareUnconfirmed(false);
          setCardShareOpen(true);
          return;
        }
        case "assign_project": {
          projectsOpenedHighlightIdRef.current = actionHighlightId;
          setProjectsOpen(true);
          return;
        }
        case "toggle_enrolment": {
          const nextStatus = isEnrolled ? "paused" : "active";
          const res = await highlightFlow(buildEnv(), {
            kind: "set_enrolment",
            highlightId: actionHighlightId,
            status: nextStatus,
            expectedEnrolment: highlight.enrolment ?? null,
          });
          if (res.ok) {
            onNotice?.(
              nextStatus === "active"
                ? "Enrolled Highlight in Daily Review."
                : "Paused Highlight in Daily Review.",
            );
            onChanged?.();
          } else {
            onNotice?.(res.error.message);
          }
          return;
        }
        case "open_context": {
          const res = await highlightFlow(buildEnv(), {
            kind: "open_context",
            highlightId: highlight.id,
            expectedDocumentId: highlight.documentId,
          });
          if (res.ok && res.value.event.kind === "context_resolved") {
            onOpenContext?.(res.value.event.resolution);
          } else if (!res.ok) {
            onNotice?.(res.error.message);
          }
          return;
        }
        case "memorise":
        case "end":
        case "delete": {
          const resolved = resolveHighlightAction(buildEnv(), {
            kind: "delete",
            highlightId: actionHighlightId,
          });
          if (!resolved.ok) {
            onNotice?.(resolved.error.message);
            return;
          }
          if (resolved.value.kind !== "delete_highlight") return;
          const { target } = resolved.value;
          if (
            target.documentId !== highlight.documentId ||
            target.text !== highlight.text
          ) {
            onNotice?.("The passage changed. Open its actions again.");
            return;
          }
          if (actionId === "memorise") {
            if (target.isLocalDraft || target.awaitingServerRevision) {
              onNotice?.("Sync the passage before you create a card.");
              return;
            }
            setMemoriseId(target.id);
          } else if (actionId === "end") {
            setRemoval({
              ...(highlight.enrolment
                ? { enrolment: highlight.enrolment }
                : {}),
              action: {
                kind: "end_learning",
                subject: { kind: "highlight", highlightId: target.id },
              },
            });
          } else {
            setRemoval({
              action: { kind: "delete_highlight", highlightId: target.id },
              ...(target.isLocalDraft ? { draft: resolved.value } : {}),
            });
          }
          return;
        }
        default:
          return;
      }
    },
    [
      buildEnv,
      highlight.color,
      highlight.documentId,
      highlight.id,
      highlight.note,
      highlight.text,
      highlight.enrolment,
      isEnrolled,
      nextShareCardRequestId,
      onChanged,
      onNotice,
      onOpenContext,
      setActiveEditDraft,
      setCardShareOpen,
      setProjectsOpen,
    ],
  );

  const handleSaveEdit = useCallback(async () => {
    const draft = activeEditDraftRef.current;
    const normalizedNote = normalizeComparableHighlightNote(
      draft?.note ?? editNote,
    );
    const currentColor = draft?.color ?? editColor;
    const initialNote =
      draft?.initialNote ?? normalizeComparableHighlightNote(highlight.note);
    const initialColor = draft?.initialColor ?? highlight.color ?? "amber";
    const noteChanged = normalizedNote !== initialNote;
    const colorChanged = currentColor !== initialColor;
    if (!noteChanged && !colorChanged) {
      setActiveEditDraft(null);
      restoreMenuFocus();
      return;
    }
    const patch: HighlightUpdatePatch = {
      ...(noteChanged
        ? { note: normalizedNote.length > 0 ? normalizedNote : null }
        : {}),
      ...(colorChanged ? { color: currentColor } : {}),
    };
    let expectedBase: HighlightEditRevisionAnchor | null = null;
    if (
      noteChanged &&
      draft?.sessionBase !== null &&
      draft?.sessionBase !== undefined
    ) {
      try {
        const baseResolution = resolveHighlightEditSaveBase(
          getMobileSpaceStore(),
          highlight.id,
          draft.sessionBase,
        );
        if (baseResolution.kind === "conflict") {
          onNotice?.(baseResolution.message);
          return;
        }
        expectedBase = baseResolution.expectedBase;
      } catch {
        expectedBase = draft.sessionBase.initialBase;
      }
    }
    const res = await highlightFlow(buildEnv(), {
      kind: "update",
      highlightId: highlight.id,
      patch,
      ...(expectedBase !== null
        ? {
            expectedBaseSyncSeq: expectedBase.syncSeq,
            ...(expectedBase.updatedAt !== undefined
              ? { expectedBaseUpdatedAt: expectedBase.updatedAt }
              : {}),
          }
        : {}),
    });
    if (res.ok) {
      setActiveEditDraft(null);
      restoreMenuFocus();
      onNotice?.("Saved Highlight changes offline.");
      onChanged?.();
    } else {
      onNotice?.(res.error.message);
    }
  }, [
    buildEnv,
    editColor,
    editNote,
    highlight.color,
    highlight.id,
    highlight.note,
    onChanged,
    onNotice,
    restoreMenuFocus,
    setActiveEditDraft,
  ]);

  const handleShareCardConfirm = useCallback(async () => {
    if (sharingCardRef.current) return;
    sharingCardRef.current = true;
    setSharingCard(true);
    try {
      const targetRef: HighlightCardCaptureTarget =
        cardRef.current !== null
          ? (findNodeHandle(cardRef.current) ?? null)
          : null;
      const requestId =
        shareCardRequestIdRef.current ?? nextShareCardRequestId();
      shareCardRequestIdRef.current = requestId;
      const res = await highlightFlow(buildEnv(targetRef), {
        kind: "share_card",
        highlightId: highlight.id,
        requestId,
      });
      if (res.ok && res.value.event.kind === "shared") {
        const outcome = res.value.event.outcome;
        switch (outcome.kind) {
          case "shared_card": {
            setCardShareOpen(false);
            setCardShareUnconfirmed(false);
            shareCardRequestIdRef.current = null;
            restoreMenuFocus();
            onNotice?.(
              outcome.cleanedUp
                ? "Shared Highlight card."
                : "Shared Highlight card, but temporary image cleanup failed.",
            );
            break;
          }
          case "shared_card_unconfirmed": {
            setCardShareUnconfirmed(true);
            shareCardRequestIdRef.current = nextShareCardRequestId();
            onNotice?.(
              outcome.cleanedUp
                ? "Share sheet closed. You can also share as attributed text."
                : "Share sheet closed, and temporary image cleanup failed.",
            );
            break;
          }
          case "shared_text": {
            setCardShareOpen(false);
            setCardShareUnconfirmed(false);
            shareCardRequestIdRef.current = null;
            restoreMenuFocus();
            onNotice?.(
              outcome.cleanedUp
                ? outcome.fallbackFromCard
                  ? "Shared Highlight as attributed text."
                  : "Shared Highlight text."
                : "Shared Highlight text, but temporary image cleanup failed.",
            );
            break;
          }
          case "copied": {
            setCardShareOpen(false);
            setCardShareUnconfirmed(false);
            shareCardRequestIdRef.current = null;
            restoreMenuFocus();
            onNotice?.("Copied Highlight with attribution.");
            break;
          }
          case "dismissed": {
            setCardShareOpen(false);
            setCardShareUnconfirmed(false);
            shareCardRequestIdRef.current = null;
            restoreMenuFocus();
            onNotice?.(
              outcome.cleanedUp
                ? "Share cancelled."
                : "Share cancelled, and temporary image cleanup failed.",
            );
            break;
          }
          case "error": {
            setCardShareOpen(false);
            setCardShareUnconfirmed(false);
            shareCardRequestIdRef.current = null;
            restoreMenuFocus();
            onNotice?.(outcome.message);
            break;
          }
          default: {
            const exhaustive: never = outcome;
            return exhaustive;
          }
        }
      } else if (!res.ok) {
        setCardShareOpen(false);
        setCardShareUnconfirmed(false);
        shareCardRequestIdRef.current = null;
        restoreMenuFocus();
        onNotice?.(res.error.message);
      }
    } finally {
      sharingCardRef.current = false;
      setSharingCard(false);
    }
  }, [
    buildEnv,
    highlight.id,
    nextShareCardRequestId,
    onNotice,
    restoreMenuFocus,
    setCardShareOpen,
  ]);

  const handleShareAttributedTextFallback = useCallback(async () => {
    if (sharingFallbackTextRef.current) return;
    sharingFallbackTextRef.current = true;
    setSharingFallbackText(true);
    try {
      const fallbackRequestId = `${shareCardRequestIdRef.current ?? `card:${highlight.id}`}:text-fallback`;
      const res = await highlightFlow(buildEnv(), {
        kind: "share_text",
        highlightId: highlight.id,
        requestId: fallbackRequestId,
      });
      setCardShareOpen(false);
      setCardShareUnconfirmed(false);
      shareCardRequestIdRef.current = null;
      restoreMenuFocus();
      if (res.ok && res.value.event.kind === "shared") {
        onNotice?.(
          res.value.event.outcome.kind === "dismissed"
            ? "Share cancelled."
            : "Shared Highlight as attributed text.",
        );
      } else if (!res.ok) {
        onNotice?.(res.error.message);
      }
    } finally {
      sharingFallbackTextRef.current = false;
      setSharingFallbackText(false);
    }
  }, [buildEnv, highlight.id, onNotice, restoreMenuFocus, setCardShareOpen]);

  const projectsList = useMemo(() => {
    if (!projectsOpen) return [];
    try {
      const store = getMobileSpaceStore();
      const spaceId = store.getActiveSpaceId();
      if (spaceId === null) return [];
      return listAssignableProjectsForHighlight(store, spaceId);
    } catch {
      return [];
    }
  }, [projectsOpen]);

  const assignedProjectIds = useMemo(
    () => new Set(highlight.projectIds ?? []),
    [highlight.projectIds],
  );

  const handleToggleProject = useCallback(
    async (projectId: string) => {
      const targetHighlightId =
        projectsOpenedHighlightIdRef.current ?? highlight.id;
      projectsOpenedHighlightIdRef.current = null;
      const mode = assignedProjectIds.has(projectId) ? "remove" : "add";
      const res = await highlightFlow(buildEnv(), {
        kind: "assign_project",
        highlightId: targetHighlightId,
        projectId,
        mode,
      });
      setProjectsOpen(false);
      restoreMenuFocus();
      if (res.ok) {
        onNotice?.(
          mode === "add"
            ? "Added Highlight to Project."
            : "Removed Highlight from Project.",
        );
        onChanged?.();
      } else {
        onNotice?.(res.error.message);
      }
    },
    [
      assignedProjectIds,
      buildEnv,
      highlight.id,
      onChanged,
      onNotice,
      restoreMenuFocus,
      setProjectsOpen,
    ],
  );

  return (
    <View>
      <NativeContextMenu
        key={JSON.stringify([
          highlight.enrolment?.id,
          highlight.enrolment?.sync_seq,
          isEnrolled,
          paused,
        ])}
        triggerRef={menuAnchorRef}
        menuKey={menuKey ?? highlight.id}
        label={label ?? "Actions"}
        accessibilityLabel={`Highlight actions for ${highlight.text.slice(0, 32).trim()}`}
        actions={actions}
        onAction={(actionId) => void handleAction(actionId)}
        onOpenChange={handleContextMenuOpenChange}
      />

      {memoriseId && sessionUserId ? (
        <MobileMemoriseSheet
          source={{ kind: "highlight", highlightId: memoriseId }}
          sessionUserId={sessionUserId}
          onClose={() => {
            setMemoriseId(null);
            restoreMenuFocus();
          }}
          onSaved={() => {
            setMemoriseId(null);
            restoreMenuFocus();
            void syncActiveMobileSpace().then(
              () => onChanged?.(),
              () =>
                onNotice?.("Card saved. Sync to update Review on this device."),
            );
          }}
        />
      ) : null}
      {removal && sessionUserId ? (
        <MobileRemovalSheet
          {...removal}
          sessionUserId={sessionUserId}
          onClose={() => {
            setRemoval(null);
            restoreMenuFocus();
          }}
          onSaved={(id, status) => {
            setRemoval(null);
            if (status === "review")
              onNotice?.("Sync and review this change in Today.");
            else if (removal.action.kind === "delete_highlight") {
              onDeleted?.({
                outboxOpId: id,
                highlightId: removal.action.highlightId,
                message: "Deletion pending sync.",
              });
            } else onNotice?.("Practice ended on this device. Pending sync.");
            onChanged?.();
            restoreMenuFocus();
          }}
        />
      ) : null}
      <Modal
        transparent
        visible={editOpen}
        animationType={modalAnimationType}
        onRequestClose={closeEditModal}
      >
        <View style={[styles.scrim, { backgroundColor: tokens.colors.scrim }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Dismiss edit Highlight modal"
            style={styles.scrimBackdrop}
            onPress={closeEditModal}
          />
          <View
            style={[
              styles.modalCard,
              {
                maxHeight: modalMaxHeight,
                backgroundColor: tokens.colors.surface,
                borderColor: tokens.colors.border,
                borderRadius: tokens.radii.medium,
              },
            ]}
          >
            <Text
              accessibilityRole="header"
              style={[styles.modalTitle, { color: tokens.colors.text }]}
            >
              Edit Highlight
            </Text>
            <ScrollView
              testID="edit-highlight-body-scroll"
              style={[
                styles.cardPreviewScroll,
                { maxHeight: cardPreviewMaxHeight },
              ]}
              contentContainerStyle={styles.editBodyContent}
            >
              <View style={styles.swatchRow}>
                {HIGHLIGHT_SWATCHES.map((swatch) => {
                  const selected =
                    editColor === swatch.color ||
                    (editColor === "yellow" && swatch.color === "amber");
                  return (
                    <Pressable
                      key={swatch.color}
                      accessibilityRole="button"
                      accessibilityLabel={`Set Highlight color ${swatch.label}`}
                      accessibilityState={{ selected }}
                      onPress={() => setEditColor(swatch.color)}
                      style={[
                        styles.swatchChip,
                        {
                          borderColor: selected
                            ? tokens.colors.accent
                            : tokens.colors.border,
                          backgroundColor: selected
                            ? tokens.colors.surfaceRaised
                            : tokens.colors.background,
                          borderRadius: tokens.radii.small,
                        },
                      ]}
                    >
                      <View
                        style={[
                          styles.swatchDot,
                          { backgroundColor: swatch.fill },
                        ]}
                      />
                      <Text
                        style={[
                          styles.swatchLabel,
                          { color: tokens.colors.text },
                        ]}
                      >
                        {swatch.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <MobileMarkdownEditor
                value={editNote}
                onChange={setEditNote}
                documentKey={editSessionKey}
                placeholder="Add or edit Highlight note..."
                variant="compact"
                minHeight={96}
                accessibilityLabel="Highlight note editor"
              />
            </ScrollView>
            <View style={styles.modalButtons}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Save Highlight edit"
                onPress={() => void handleSaveEdit()}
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
                  Save
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Cancel Highlight edit"
                onPress={closeEditModal}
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
                  style={[styles.secondaryLabel, { color: tokens.colors.text }]}
                >
                  Cancel
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      <Modal
        transparent
        visible={projectsOpen}
        animationType={modalAnimationType}
        onRequestClose={closeProjectsModal}
      >
        <View style={[styles.scrim, { backgroundColor: tokens.colors.scrim }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Dismiss Project picker modal"
            style={styles.scrimBackdrop}
            onPress={closeProjectsModal}
          />
          <View
            style={[
              styles.modalCard,
              {
                maxHeight: modalMaxHeight,
                backgroundColor: tokens.colors.surface,
                borderColor: tokens.colors.border,
                borderRadius: tokens.radii.medium,
              },
            ]}
          >
            <Text
              accessibilityRole="header"
              style={[styles.modalTitle, { color: tokens.colors.text }]}
            >
              Assign to Project
            </Text>
            {projectsList.length === 0 ? (
              <Text
                style={[styles.emptyText, { color: tokens.colors.textMuted }]}
              >
                No active Projects in this Space yet.
              </Text>
            ) : (
              <ScrollView style={styles.projectList}>
                {projectsList.map((project) => {
                  const assigned = assignedProjectIds.has(project.id);
                  return (
                    <Pressable
                      key={project.id}
                      accessibilityRole="button"
                      accessibilityLabel={`${assigned ? "Remove from" : "Add to"} Project ${project.name}`}
                      accessibilityState={{ selected: assigned }}
                      onPress={() => void handleToggleProject(project.id)}
                      style={[
                        styles.projectRow,
                        { borderBottomColor: tokens.colors.separator },
                      ]}
                    >
                      <Text
                        style={[
                          styles.projectName,
                          { color: tokens.colors.text },
                        ]}
                      >
                        {project.name}
                      </Text>
                      <Text
                        style={[
                          styles.projectAction,
                          { color: tokens.colors.accent },
                        ]}
                      >
                        {assigned ? "Remove" : "Add"}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            )}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close Project picker"
              onPress={closeProjectsModal}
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
                style={[styles.secondaryLabel, { color: tokens.colors.text }]}
              >
                Close
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      <Modal
        transparent
        visible={cardShareOpen}
        animationType={modalAnimationType}
        onRequestClose={closeCardShare}
      >
        <View style={[styles.scrim, { backgroundColor: tokens.colors.scrim }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Dismiss share card modal"
            style={styles.scrimBackdrop}
            onPress={closeCardShare}
          />
          <View
            style={[
              styles.modalCard,
              {
                maxHeight: modalMaxHeight,
                backgroundColor: tokens.colors.surface,
                borderColor: tokens.colors.border,
                borderRadius: tokens.radii.medium,
              },
            ]}
          >
            <Text
              accessibilityRole="header"
              style={[styles.modalTitle, { color: tokens.colors.text }]}
            >
              Share Highlight Card
            </Text>
            <ScrollView
              testID="share-card-preview-scroll"
              style={[
                styles.cardPreviewScroll,
                { maxHeight: cardPreviewMaxHeight },
              ]}
              contentContainerStyle={styles.cardPreviewContent}
            >
              <HighlightShareCard
                ref={cardRef}
                text={highlight.text}
                note={highlight.note}
                color={highlight.color}
                sourceTitle={highlight.sourceTitle}
                author={highlight.author}
                locator={highlight.locator}
              />
            </ScrollView>
            {cardShareUnconfirmed ? (
              <View
                style={[
                  styles.fallbackBanner,
                  {
                    backgroundColor: tokens.colors.surfaceRaised,
                    borderColor: tokens.colors.border,
                    borderRadius: tokens.radii.small,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.fallbackText,
                    { color: tokens.colors.textMuted },
                  ]}
                >
                  If you cancelled the image share sheet, you can share this
                  Highlight as attributed text instead.
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Share attributed text fallback"
                  disabled={sharingFallbackText}
                  onPress={() => void handleShareAttributedTextFallback()}
                  style={[
                    styles.secondaryButton,
                    {
                      borderColor: tokens.colors.accent,
                      backgroundColor: tokens.colors.surface,
                      borderRadius: tokens.radii.small,
                      opacity: sharingFallbackText ? 0.6 : 1,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.secondaryLabel,
                      { color: tokens.colors.accent },
                    ]}
                  >
                    Share attributed text
                  </Text>
                </Pressable>
              </View>
            ) : null}
            <View style={styles.modalButtons}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Share PNG card"
                disabled={sharingCard}
                onPress={() => void handleShareCardConfirm()}
                style={[
                  styles.primaryButton,
                  {
                    backgroundColor: tokens.colors.accent,
                    borderRadius: tokens.radii.small,
                    opacity: sharingCard ? 0.6 : 1,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.primaryLabel,
                    { color: tokens.colors.onAccent },
                  ]}
                >
                  {sharingCard ? "Preparing..." : "Share PNG"}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Cancel share card"
                onPress={closeCardShare}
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
                  style={[styles.secondaryLabel, { color: tokens.colors.text }]}
                >
                  Cancel
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  undoBar: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  undoText: {
    flex: 1,
    fontSize: 13,
    fontWeight: "600",
  },
  undoActions: {
    flexDirection: "row",
    gap: 8,
  },
  smallButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  smallButtonText: {
    fontSize: 12,
    fontWeight: "600",
  },
  scrim: {
    flex: 1,
    justifyContent: "center",
    padding: 20,
  },
  scrimBackdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  modalCard: {
    borderWidth: 1,
    padding: 16,
    gap: 12,
  },
  cardPreviewScroll: {
    flexGrow: 0,
  },
  cardPreviewContent: {
    flexGrow: 0,
  },
  editBodyContent: {
    flexGrow: 0,
    gap: 12,
  },
  modalTitle: {
    fontSize: 16,
    fontWeight: "700",
  },
  swatchRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  swatchChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  swatchDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  swatchLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
  modalButtons: {
    flexDirection: "row",
    gap: 8,
  },
  fallbackBanner: {
    borderWidth: 1,
    padding: 10,
    gap: 8,
  },
  fallbackText: {
    fontSize: 12,
    lineHeight: 17,
  },
  primaryButton: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    alignItems: "center",
  },
  primaryLabel: {
    fontSize: 13,
    fontWeight: "600",
  },
  secondaryButton: {
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 9,
    alignItems: "center",
  },
  secondaryLabel: {
    fontSize: 13,
    fontWeight: "600",
  },
  emptyText: {
    fontSize: 13,
  },
  projectList: {
    maxHeight: 220,
  },
  projectRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  projectName: {
    fontSize: 14,
    fontWeight: "500",
    flex: 1,
  },
  projectAction: {
    fontSize: 13,
    fontWeight: "600",
  },
});
