import {
  type BrainState,
  BrainStateSchema,
  DocumentTriageSyncOpSchema,
  type TriageState,
  TriageStateSchema,
} from "@almetia/schemas";
import type { LocalDocumentRow, LocalSpaceStore } from "@almetia/sqlite-sync";
import { useCallback, useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { MobileMediaFileBackend } from "@/lib/mobile-media";
import {
  queueMobileDocumentTriage,
  readVerifiedMobileLibraryView,
} from "@/lib/mobile-parity";
import {
  applyReading,
  resolveAuthorizedMobileSpaceId,
} from "@/lib/mobile-space-view";
import { useMobileTheme } from "@/theme/theme-context";

export const DEFAULT_UNDO_TOAST_TTL_MS = 5000;

export interface TriageUndoEntry {
  readonly id: string;
  readonly documentId: string;
  readonly label: string;
  readonly previousReadingStatus: TriageState;
  readonly previousBrainStatus: BrainState;
  readonly appliedReadingStatus: TriageState;
  readonly appliedBrainStatus: BrainState;
  readonly appliedClientOpId?: string | undefined;
  readonly baseSyncSeq: number;
  readonly baseUpdatedAt: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

export type UndoGuardResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason:
        "expired" | "missing_document" | "concurrent_pull" | "newer_triage";
    };

export type UndoExecutionResult =
  | { readonly ok: true; readonly clientOpId: string }
  | {
      readonly ok: false;
      readonly reason:
        | "expired"
        | "missing_document"
        | "concurrent_pull"
        | "newer_triage"
        | "unauthorized"
        | "not_found"
        | "invalid";
    };

export function findVerifiedOverlayDocumentById(params: {
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly documentId: string;
}): LocalDocumentRow | null {
  const active = readVerifiedMobileLibraryView({
    sessionUserId: params.sessionUserId,
    getStore: params.getStore,
    readingFilter: "all",
    brainFilter: "all",
    query: "",
  }).items.find((item) => item.id === params.documentId);
  if (active !== undefined) {
    return active;
  }
  return (
    readVerifiedMobileLibraryView({
      sessionUserId: params.sessionUserId,
      getStore: params.getStore,
      readingFilter: "discarded",
      brainFilter: "all",
      query: "",
    }).items.find((item) => item.id === params.documentId) ?? null
  );
}

export function findLatestQueuedDocumentTriageOpId(params: {
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly documentId: string;
}): string | null {
  const store = params.getStore();
  const spaceId = resolveAuthorizedMobileSpaceId({
    sessionUserId: params.sessionUserId,
    getStore: () => store,
  });
  if (spaceId === null) {
    return null;
  }
  let latestOpId: string | null = null;
  for (const item of store.listOutbox({ spaceId, status: "queued" })) {
    if (item.kind !== "document.triage") continue;
    try {
      const parsed = DocumentTriageSyncOpSchema.safeParse(
        JSON.parse(item.payload_json),
      );
      if (parsed.success && parsed.data.documentId === params.documentId) {
        latestOpId = item.client_op_id ?? item.id;
      }
    } catch {
      continue;
    }
  }
  return latestOpId;
}

export function createTriageUndoEntry(params: {
  readonly document: Pick<
    LocalDocumentRow,
    "id" | "reading_status" | "brain_status" | "sync_seq" | "updated_at"
  >;
  readonly label: string;
  readonly appliedReadingStatus?: TriageState;
  readonly appliedBrainStatus?: BrainState;
  readonly appliedClientOpId?: string | undefined;
  readonly nowMs?: number;
  readonly ttlMs?: number;
}): TriageUndoEntry | null {
  const previousReading = TriageStateSchema.safeParse(
    params.document.reading_status,
  );
  const previousBrain = BrainStateSchema.safeParse(
    params.document.brain_status,
  );
  if (!previousReading.success || !previousBrain.success) {
    return null;
  }
  const nowMs = params.nowMs ?? Date.now();
  const ttlMs = params.ttlMs ?? DEFAULT_UNDO_TOAST_TTL_MS;
  return {
    id: `${params.document.id}:${String(nowMs)}`,
    documentId: params.document.id,
    label: params.label,
    previousReadingStatus: previousReading.data,
    previousBrainStatus: previousBrain.data,
    appliedReadingStatus: params.appliedReadingStatus ?? previousReading.data,
    appliedBrainStatus: params.appliedBrainStatus ?? previousBrain.data,
    ...(params.appliedClientOpId !== undefined
      ? { appliedClientOpId: params.appliedClientOpId }
      : {}),
    baseSyncSeq: params.document.sync_seq,
    baseUpdatedAt: params.document.updated_at,
    createdAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
  };
}

export function canApplyRevisionBoundUndo(
  entry: TriageUndoEntry,
  currentDoc: Pick<
    LocalDocumentRow,
    "reading_status" | "brain_status" | "sync_seq" | "updated_at"
  > | null,
  nowMs: number = Date.now(),
  latestQueuedTriageOpId?: string | null,
): UndoGuardResult {
  if (nowMs >= entry.expiresAtMs) {
    return { ok: false, reason: "expired" };
  }
  if (currentDoc === null) {
    return { ok: false, reason: "missing_document" };
  }
  if (
    currentDoc.sync_seq > entry.baseSyncSeq ||
    currentDoc.updated_at !== entry.baseUpdatedAt
  ) {
    return { ok: false, reason: "concurrent_pull" };
  }
  if (
    entry.appliedClientOpId !== undefined &&
    latestQueuedTriageOpId !== undefined &&
    latestQueuedTriageOpId !== entry.appliedClientOpId
  ) {
    return { ok: false, reason: "newer_triage" };
  }
  if (
    currentDoc.reading_status !== entry.appliedReadingStatus ||
    currentDoc.brain_status !== entry.appliedBrainStatus
  ) {
    return { ok: false, reason: "newer_triage" };
  }
  return { ok: true };
}

export function executeRevisionBoundUndo(params: {
  readonly entry: TriageUndoEntry;
  readonly currentDoc: Pick<
    LocalDocumentRow,
    "reading_status" | "brain_status" | "sync_seq" | "updated_at"
  > | null;
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly nowMs?: number;
}): UndoExecutionResult {
  const latestQueuedTriageOpId =
    params.entry.appliedClientOpId !== undefined
      ? findLatestQueuedDocumentTriageOpId({
          sessionUserId: params.sessionUserId,
          getStore: params.getStore,
          documentId: params.entry.documentId,
        })
      : undefined;
  const guard = canApplyRevisionBoundUndo(
    params.entry,
    params.currentDoc,
    params.nowMs ?? Date.now(),
    latestQueuedTriageOpId,
  );
  if (!guard.ok) {
    return guard;
  }
  const readingChanged =
    params.entry.previousReadingStatus !== params.entry.appliedReadingStatus;
  const brainChanged =
    params.entry.previousBrainStatus !== params.entry.appliedBrainStatus;
  const queued = queueMobileDocumentTriage({
    sessionUserId: params.sessionUserId,
    getStore: params.getStore,
    documentId: params.entry.documentId,
    ...(readingChanged
      ? { readingStatus: params.entry.previousReadingStatus }
      : {}),
    ...(brainChanged ? { brainStatus: params.entry.previousBrainStatus } : {}),
  });
  if (queued.kind !== "ok") {
    return { ok: false, reason: queued.kind };
  }
  return { ok: true, clientOpId: queued.clientOpId };
}

export function useDocumentRowActions(params: {
  readonly getSessionUserId: () => string | null;
  readonly getAuthToken?: () => string | null;
  readonly apiBaseUrl?: string;
  readonly getStore: () => LocalSpaceStore;
  readonly getFileBackend: () => MobileMediaFileBackend;
  readonly spaceId: string | null;
  readonly onReload: () => void;
}) {
  const {
    getSessionUserId,
    getAuthToken,
    apiBaseUrl,
    getStore,
    getFileBackend,
    spaceId,
    onReload,
  } = params;
  const [undoEntry, setUndoEntry] = useState<TriageUndoEntry | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const readPinnedIds = useCallback((): ReadonlySet<string> => {
    if (spaceId === null) {
      return new Set();
    }
    return new Set(getStore().listPinnedOfflineDocumentIds(spaceId));
  }, [getStore, spaceId]);

  const handleTriage = useCallback(
    (
      documentId: string,
      update: {
        readonly readingStatus?: TriageState;
        readonly brainStatus?: BrainState;
      },
      label: string,
    ) => {
      const userId = getSessionUserId();
      const liveDoc = findVerifiedOverlayDocumentById({
        sessionUserId: userId,
        getStore,
        documentId,
      });
      const queued = queueMobileDocumentTriage({
        sessionUserId: userId,
        getStore,
        documentId,
        ...update,
      });
      if (queued.kind !== "ok") {
        return;
      }
      setActionNotice(null);
      if (liveDoc !== null) {
        setUndoEntry(
          createTriageUndoEntry({
            document: liveDoc,
            label,
            appliedClientOpId: queued.clientOpId,
            ...(update.readingStatus !== undefined
              ? { appliedReadingStatus: update.readingStatus }
              : {}),
            ...(update.brainStatus !== undefined
              ? { appliedBrainStatus: update.brainStatus }
              : {}),
          }),
        );
      }
      onReload();
    },
    [getSessionUserId, getStore, onReload],
  );

  const handleUndo = useCallback(
    (entry: TriageUndoEntry) => {
      const userId = getSessionUserId();
      const liveDoc = findVerifiedOverlayDocumentById({
        sessionUserId: userId,
        getStore,
        documentId: entry.documentId,
      });
      const result = executeRevisionBoundUndo({
        entry,
        currentDoc: liveDoc,
        sessionUserId: userId,
        getStore,
      });
      setUndoEntry(null);
      if (!result.ok) {
        setActionNotice("Skipped Undo because a newer change replaced it.");
      } else {
        setActionNotice("Restored previous state.");
      }
      onReload();
    },
    [getSessionUserId, getStore, onReload],
  );

  const handleTogglePinOffline = useCallback(
    (documentId: string, nextPinned: boolean) => {
      const userId = getSessionUserId();
      if (userId === null) {
        return;
      }
      const authToken = getAuthToken?.() ?? undefined;
      void applyReading(
        nextPinned
          ? {
              kind: "pin_offline",
              documentId,
              sessionUserId: userId,
              getStore,
              fileBackend: getFileBackend(),
              ...(apiBaseUrl !== undefined ? { apiBaseUrl } : {}),
              ...(authToken !== undefined ? { authToken } : {}),
              getCurrentSessionUserId: getSessionUserId,
            }
          : {
              kind: "unpin_offline",
              documentId,
              sessionUserId: userId,
              getStore,
              fileBackend: getFileBackend(),
            },
      )
        .then((outcome) => {
          if (!outcome.ok) {
            setActionNotice(outcome.error.reason);
          } else if (!nextPinned) {
            setActionNotice("Removed offline pin.");
          } else if (outcome.value.offlineReady === false) {
            setActionNotice(
              "Pinned. Offline copy will finish downloading when online.",
            );
          } else {
            setActionNotice("Pinned for offline reading.");
          }
          onReload();
        })
        .catch((error: unknown) => {
          setActionNotice(
            error instanceof Error
              ? error.message
              : "Could not update offline pin.",
          );
          onReload();
        });
    },
    [
      apiBaseUrl,
      getAuthToken,
      getFileBackend,
      getSessionUserId,
      getStore,
      onReload,
    ],
  );

  const dismissUndo = useCallback(() => {
    setUndoEntry(null);
  }, []);

  return {
    undoEntry,
    actionNotice,
    readPinnedIds,
    handleTriage,
    handleUndo,
    handleTogglePinOffline,
    dismissUndo,
  };
}

export interface UndoToastProps {
  readonly entry: TriageUndoEntry | null;
  readonly nowMs?: number;
  readonly onUndo: (entry: TriageUndoEntry) => void;
  readonly onDismiss: () => void;
}

export function UndoToast(props: UndoToastProps) {
  const { entry, onUndo, onDismiss } = props;
  const { tokens } = useMobileTheme();
  const currentNow = props.nowMs ?? Date.now();
  const isVisible = entry !== null && currentNow < entry.expiresAtMs;

  useEffect(() => {
    if (entry === null || props.nowMs !== undefined) {
      return undefined;
    }
    const remainingMs = entry.expiresAtMs - Date.now();
    if (remainingMs <= 0) {
      onDismiss();
      return undefined;
    }
    const timer = setTimeout(onDismiss, remainingMs);
    return () => {
      clearTimeout(timer);
    };
  }, [entry, onDismiss, props.nowMs]);

  if (!isVisible || entry === null) {
    return null;
  }

  return (
    <View
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      style={[
        styles.bar,
        {
          backgroundColor: tokens.colors.surfaceRaised,
          borderColor: tokens.colors.border,
          borderRadius: tokens.radii.medium,
        },
      ]}
    >
      <Text
        numberOfLines={1}
        style={[styles.message, { color: tokens.colors.text }]}
      >
        {entry.label}
      </Text>
      <View style={styles.actions}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Undo triage action"
          onPress={() => onUndo(entry)}
          style={[
            styles.button,
            {
              backgroundColor: tokens.colors.accent,
              borderRadius: tokens.radii.small,
            },
          ]}
        >
          <Text style={[styles.buttonText, { color: tokens.colors.onAccent }]}>
            Undo
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Dismiss undo notice"
          onPress={onDismiss}
          style={[
            styles.button,
            {
              borderWidth: 1,
              borderColor: tokens.colors.border,
              borderRadius: tokens.radii.small,
            },
          ]}
        >
          <Text style={[styles.buttonText, { color: tokens.colors.textMuted }]}>
            Dismiss
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  message: {
    flex: 1,
    fontSize: 13,
    fontWeight: "600",
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  button: {
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  buttonText: {
    fontSize: 12,
    fontWeight: "600",
  },
});
