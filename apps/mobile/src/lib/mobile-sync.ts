import {
  type BrainState,
  type HighlightAnchor,
  HighlightAnchorSchema,
  type ItemSubject,
  type ProjectStatus,
  type ReadingProgressUnit,
  type Result,
  type ReviewRating,
  type SyncPushOpInput,
  type TriageState,
} from "@almetia/schemas";
import {
  createClientOpId,
  type DocumentDownloadState,
  type EnqueueOutboxOptions,
  flushOutbox as flushSyncOutbox,
  type LocalSnapshotRow,
  type LocalSpaceStore,
  type OutboxReport,
  pullSpacePages,
  type RecordedReview,
  recordReview,
  type SyncCursor,
  type SyncCursorState,
  type SyncFailed,
  type SyncFetch,
} from "@almetia/sqlite-sync";
import { z } from "zod";
import { performMobileSpaceSwitch } from "./auth/sign-out";
import {
  mapNativeSelection,
  type NativeSelectionError,
  type NativeSelectionEvent,
} from "./reader-anchors";
import {
  type AppGroupFileBackend,
  clearProjectsSnapshot,
  drainAppGroupShareQueue,
  drainPendingImageShares,
  type ImageShareDrainResult,
  resolveAppGroupBackend,
  type ShareDrainResult,
  syncProjectsSnapshot,
  wipeAppGroupQueue,
} from "./share-queue";
import {
  type CoalescedSyncScheduler,
  createCoalescedSyncScheduler,
  getActiveMobileSessionUserId,
  getActiveMobileSyncEpoch,
  getMobileSyncEpoch,
  getMobileSyncResultEpoch,
  invalidateMobileSync,
  invalidateMobileSyncForAuth,
  isMobileSyncInvalidated,
  isMobileSyncSignalInvalidated,
  MobileSyncAbortedError,
  notifyMobileOutboxEnqueued,
  raceMobileSyncWithAbort,
  recordMobileSyncResultEpoch,
  runWithMobileSyncAbort,
  serializeMobileSync,
  withMobileSyncSuspended,
} from "./sync-lifecycle";
import {
  buildDailyRecallWidgetProps,
  type DailyRecallWidgetProps,
  SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS,
} from "./widget-props";

export type { OutboxReport, SyncCursor, SyncFailed };
export {
  classifyOutboxReply,
  computeNextAttemptIso,
  computeOutboxBackoffMs,
  OUTBOX_BASE_BACKOFF_MS,
  OUTBOX_MAX_BACKOFF_ATTEMPTS,
  OUTBOX_MAX_BACKOFF_MS,
  type OutboxReplyAction,
} from "@almetia/sqlite-sync";
export {
  type CoalescedSyncScheduler,
  createCoalescedSyncScheduler,
  getMobileSyncEpoch,
  invalidateMobileSync,
  isMobileSyncInvalidated,
  MobileSyncAbortedError,
  withMobileSyncSuspended,
};

const SpaceMeResponseSchema = z.object({
  id: z.string().min(1),
});

const DocumentDetailSnapshotResponseSchema = z.object({
  document: z.object({
    id: z.string().min(1),
    spaceId: z.string().min(1),
  }),
  snapshot: z
    .object({
      id: z.string().min(1),
      markdownContent: z.string(),
      contentHash: z.string().min(1),
      extractedWith: z.string().min(1),
      syncSeq: z.number().int().nonnegative(),
      syncXid: z.number().int().nonnegative().default(0),
      capturedAt: z.string().min(1),
    })
    .nullable(),
});

const EMPTY_SYNC_STATS: SyncCursorState = {
  cursorSeq: 0,
  documentsCount: 0,
  highlightsCount: 0,
  notesCount: 0,
};

export type MobileSyncSpaceSwitchResult =
  | { readonly status: "unchanged"; readonly store: LocalSpaceStore }
  | { readonly status: "switched"; readonly store: LocalSpaceStore }
  | { readonly status: "cancelled"; readonly pendingCount?: number };

export type MobileSyncStoreSource =
  | {
      readonly store: LocalSpaceStore;
      readonly getStore?: undefined;
    }
  | {
      readonly store?: undefined;
      readonly getStore: () => LocalSpaceStore;
    };

export type MobileSyncOptions = MobileSyncStoreSource & {
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly userId?: string;
  readonly getCurrentSessionUserId?: () =>
    Promise<string | null> | string | null;
  readonly spaceId?: string;
  readonly fetchFn?: SyncFetch;
  readonly nowIso?: string;
  readonly limit?: number;
  readonly maxPages?: number;
  readonly syncEpoch?: number;
  readonly confirmPendingChanges?: (
    pendingCount: number,
  ) => Promise<boolean> | boolean;
  readonly forceSpaceSwitch?: boolean;
  readonly switchSpace?: (
    nextSpaceId: string,
    context: { readonly signal: AbortSignal },
  ) => Promise<MobileSyncSpaceSwitchResult> | MobileSyncSpaceSwitchResult;
  readonly resetWidget?: () => Promise<void> | void;
  readonly appGroupBackend?: AppGroupFileBackend | null;
  readonly wipeAppGroup?: () => Promise<boolean | void> | boolean | void;
  readonly hydratePinnedDocumentMedia?: (params: {
    readonly documentId: string;
    readonly spaceId: string;
    readonly markdownContent: string;
    readonly authToken: string;
    readonly userId?: string;
    readonly signal: AbortSignal;
  }) => Promise<void>;
};

export type FlushedOutboxResult = OutboxReport;

export interface MobileSyncResult {
  readonly flushedCount: number;
  readonly failedCount: number;
  readonly queuedCount: number;
  readonly requiresSignIn: boolean;
  readonly cancelled?: true;
  readonly pendingSpaceSwitchCount?: number;
  readonly spaceId?: string;
  readonly userId?: string;
  readonly stats: SyncCursorState;
  readonly widgetProps: DailyRecallWidgetProps;
}

export interface MobilePullResult {
  readonly stats: SyncCursorState;
  readonly widgetProps: DailyRecallWidgetProps;
  readonly pagesPulled: number;
  readonly requiresSignIn: boolean;
  readonly cancelled?: true;
  readonly pendingSpaceSwitchCount?: number;
}

export function queueOfflineSyncOp(
  store: LocalSpaceStore,
  op: SyncPushOpInput,
  options?: EnqueueOutboxOptions,
): void {
  store.enqueueSyncOp(op, options);
  notifyMobileOutboxEnqueued();
}

export function queueOfflineHighlight(
  store: LocalSpaceStore,
  input: {
    readonly id: string;
    readonly documentId: string;
    readonly text: string;
    readonly note?: string;
    readonly color?: string;
    readonly locationStart?: string;
    readonly locationEnd?: string;
    readonly chapter?: string;
    readonly anchor?: HighlightAnchor;
    readonly spaceId?: string;
  },
): void {
  store.enqueueSyncOp(
    {
      clientOpId: input.id,
      kind: "highlight.create",
      documentId: input.documentId,
      text: input.text,
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(input.color !== undefined ? { color: input.color } : {}),
      ...(input.locationStart !== undefined
        ? { locationStart: input.locationStart }
        : {}),
      ...(input.locationEnd !== undefined
        ? { locationEnd: input.locationEnd }
        : {}),
      ...(input.chapter !== undefined ? { chapter: input.chapter } : {}),
      ...(input.anchor !== undefined ? { anchor: input.anchor } : {}),
    },
    {
      ...(input.spaceId !== undefined ? { spaceId: input.spaceId } : {}),
      pendingHighlightId: input.id,
    },
  );
  notifyMobileOutboxEnqueued();
}

export function queueOfflineCapture(
  store: LocalSpaceStore,
  input: {
    readonly id: string;
    readonly url: string;
    readonly provider?: "web_clip" | "ios_share";
    readonly title?: string;
    readonly readingStatus?: TriageState;
    readonly tags?: readonly string[];
    readonly projectId?: string;
    readonly fallbackToInbox?: boolean;
    readonly spaceId?: string;
  },
): void {
  store.enqueueSyncOp(
    {
      clientOpId: input.id,
      kind: "capture.create",
      provider: input.provider ?? "ios_share",
      url: input.url,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.readingStatus !== undefined
        ? { readingStatus: input.readingStatus }
        : {}),
      ...(input.tags !== undefined ? { tags: [...input.tags] } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.fallbackToInbox !== undefined
        ? { fallbackToInbox: input.fallbackToInbox }
        : {}),
    },
    input.spaceId !== undefined ? { spaceId: input.spaceId } : undefined,
  );
  notifyMobileOutboxEnqueued();
}

export function queueOfflineProjectCreate(
  store: LocalSpaceStore,
  input: {
    readonly id: string;
    readonly name: string;
    readonly descriptionMarkdown?: string;
    readonly spaceId?: string;
  },
): void {
  store.enqueueSyncOp(
    {
      clientOpId: input.id,
      kind: "project.create",
      name: input.name,
      ...(input.descriptionMarkdown !== undefined
        ? { descriptionMarkdown: input.descriptionMarkdown }
        : {}),
    },
    input.spaceId !== undefined ? { spaceId: input.spaceId } : undefined,
  );
  notifyMobileOutboxEnqueued();
}

export function queueOfflineProjectUpdate(
  store: LocalSpaceStore,
  input: {
    readonly clientOpId: string;
    readonly id: string;
    readonly name?: string;
    readonly descriptionMarkdown?: string;
    readonly status?: ProjectStatus;
    readonly baseUpdatedAt?: string;
    readonly baseSyncSeq?: number;
    readonly spaceId?: string;
  },
): void {
  store.enqueueSyncOp(
    {
      clientOpId: input.clientOpId,
      kind: "project.update",
      id: input.id,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.descriptionMarkdown !== undefined
        ? { descriptionMarkdown: input.descriptionMarkdown }
        : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.baseUpdatedAt !== undefined
        ? { baseUpdatedAt: input.baseUpdatedAt }
        : {}),
      ...(input.baseSyncSeq !== undefined
        ? { baseSyncSeq: input.baseSyncSeq }
        : {}),
    },
    input.spaceId !== undefined ? { spaceId: input.spaceId } : undefined,
  );
  notifyMobileOutboxEnqueued();
}

export function queueOfflineProjectItemsAdd(
  store: LocalSpaceStore,
  input: {
    readonly id: string;
    readonly projectId: string;
    readonly items: readonly ItemSubject[];
    readonly spaceId?: string;
  },
): void {
  store.enqueueSyncOp(
    {
      clientOpId: input.id,
      kind: "project.items.add",
      projectId: input.projectId,
      items: [...input.items],
    },
    input.spaceId !== undefined ? { spaceId: input.spaceId } : undefined,
  );
  notifyMobileOutboxEnqueued();
}

const PendingDocumentProgressPayloadSchema = z.object({
  documentId: z.string().min(1),
  baseSyncSeq: z.number().int().nonnegative().optional(),
  baseUpdatedAt: z.string().min(1).optional(),
});

export function queueOfflineDocumentProgress(
  store: LocalSpaceStore,
  input: {
    readonly id: string;
    readonly documentId: string;
    readonly readingProgress: number;
    readonly readingProgressUnit?: ReadingProgressUnit;
    readonly baseUpdatedAt?: string;
    readonly baseSyncSeq?: number;
    readonly spaceId?: string;
  },
): void {
  const effectiveSpaceId = input.spaceId ?? store.getActiveSpaceId() ?? "";
  const existingQueued = store.listOutbox({
    spaceId: effectiveSpaceId,
    status: "queued",
  });
  const supersedeIds: string[] = [];
  let effectiveBaseSyncSeq = input.baseSyncSeq;
  let effectiveBaseUpdatedAt = input.baseUpdatedAt;

  for (const item of existingQueued) {
    if (
      item.kind !== "document.update_progress" ||
      item.attempt_count !== 0 ||
      item.dispatched !== 0 ||
      store.isOutboxInFlight(item.id)
    ) {
      continue;
    }
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(item.payload_json);
    } catch {
      continue;
    }
    const parsed = PendingDocumentProgressPayloadSchema.safeParse(parsedRaw);
    if (!parsed.success || parsed.data.documentId !== input.documentId) {
      continue;
    }
    supersedeIds.push(item.id);
    if (
      parsed.data.baseSyncSeq !== undefined &&
      (effectiveBaseSyncSeq === undefined ||
        parsed.data.baseSyncSeq < effectiveBaseSyncSeq)
    ) {
      effectiveBaseSyncSeq = parsed.data.baseSyncSeq;
    }
    if (parsed.data.baseUpdatedAt !== undefined) {
      const candidateMs = Date.parse(parsed.data.baseUpdatedAt);
      const currentMs =
        effectiveBaseUpdatedAt !== undefined
          ? Date.parse(effectiveBaseUpdatedAt)
          : Number.POSITIVE_INFINITY;
      if (
        Number.isFinite(candidateMs) &&
        (!Number.isFinite(currentMs) || candidateMs < currentMs)
      ) {
        effectiveBaseUpdatedAt = parsed.data.baseUpdatedAt;
      }
    }
  }

  const nextOp: SyncPushOpInput = {
    clientOpId: input.id,
    kind: "document.update_progress",
    documentId: input.documentId,
    readingProgress: input.readingProgress,
    ...(input.readingProgressUnit !== undefined
      ? { readingProgressUnit: input.readingProgressUnit }
      : {}),
    ...(effectiveBaseUpdatedAt !== undefined
      ? { baseUpdatedAt: effectiveBaseUpdatedAt }
      : {}),
    ...(effectiveBaseSyncSeq !== undefined
      ? { baseSyncSeq: effectiveBaseSyncSeq }
      : {}),
  };

  if (supersedeIds.length > 0) {
    store.replaceUnattemptedOutboxOp(nextOp, {
      ...(input.spaceId !== undefined ? { spaceId: input.spaceId } : {}),
      supersedeIds,
    });
    notifyMobileOutboxEnqueued();
    return;
  }

  store.enqueueSyncOp(
    nextOp,
    input.spaceId !== undefined ? { spaceId: input.spaceId } : undefined,
  );
  notifyMobileOutboxEnqueued();
}

export function queueOfflineDocumentTriage(
  store: LocalSpaceStore,
  input: {
    readonly id: string;
    readonly documentId: string;
    readonly readingStatus?: TriageState;
    readonly brainStatus?: BrainState;
    readonly baseUpdatedAt?: string;
    readonly baseSyncSeq?: number;
    readonly spaceId?: string;
  },
): void {
  store.enqueueSyncOp(
    {
      clientOpId: input.id,
      kind: "document.triage",
      documentId: input.documentId,
      ...(input.readingStatus !== undefined
        ? { readingStatus: input.readingStatus }
        : {}),
      ...(input.brainStatus !== undefined
        ? { brainStatus: input.brainStatus }
        : {}),
      ...(input.baseUpdatedAt !== undefined
        ? { baseUpdatedAt: input.baseUpdatedAt }
        : {}),
      ...(input.baseSyncSeq !== undefined
        ? { baseSyncSeq: input.baseSyncSeq }
        : {}),
    },
    input.spaceId !== undefined ? { spaceId: input.spaceId } : undefined,
  );
  notifyMobileOutboxEnqueued();
}

export function queueOfflineReview(
  store: LocalSpaceStore,
  input: {
    readonly id?: string | undefined;
    readonly cardId: string;
    readonly rating: ReviewRating;
    readonly eventId?: string | undefined;
    readonly reviewedAt?: string | undefined;
    readonly reviewDurationMs?: number | undefined;
    readonly spaceId?: string | undefined;
  },
): RecordedReview {
  const recorded = recordReview(store, {
    id: input.id,
    cardId: input.cardId,
    rating: input.rating,
    eventId: input.eventId,
    reviewedAt: input.reviewedAt,
    reviewDurationMs: input.reviewDurationMs,
    spaceId: input.spaceId,
  });
  notifyMobileOutboxEnqueued();
  return recorded;
}

export function isTrustedOfflineCache(
  store: LocalSpaceStore,
  sessionUserId: string | null,
): boolean {
  if (sessionUserId === null || sessionUserId.length === 0) {
    return false;
  }
  const activeSpaceId = store.getActiveSpaceId();
  if (activeSpaceId === null || activeSpaceId.length === 0) {
    return false;
  }
  return store.getVerifiedUserId() === sessionUserId;
}

export type QueueAnchoredHighlightError =
  NativeSelectionError | "unauthorized_space";

export interface QueuedAnchoredHighlight {
  readonly outboxId: string;
  readonly anchor: HighlightAnchor;
  readonly spaceId: string;
}

export interface QueueAnchoredHighlightInput {
  readonly id?: string | undefined;
  readonly documentId: string;
  readonly selection: NativeSelectionEvent | HighlightAnchor;
  readonly note?: string | undefined;
  readonly color?: string | undefined;
  readonly sessionUserId?: string | null | undefined;
  readonly spaceId?: string | undefined;
  readonly syncEpoch?: number | undefined;
  readonly authorizeSpace?: (() => string | null) | undefined;
}

function resolveAuthorizedWriterSpaceId(
  store: LocalSpaceStore,
  params: {
    readonly sessionUserId?: string | null | undefined;
    readonly spaceId?: string | undefined;
    readonly syncEpoch?: number | undefined;
    readonly authorizeSpace?: (() => string | null) | undefined;
  },
): string | null {
  if (
    params.syncEpoch !== undefined &&
    isMobileSyncInvalidated(params.syncEpoch)
  ) {
    return null;
  }
  if (params.authorizeSpace !== undefined) {
    const authorized = params.authorizeSpace();
    if (authorized === null || authorized.length === 0) {
      return null;
    }
    if (params.spaceId !== undefined && params.spaceId !== authorized) {
      return null;
    }
    return authorized;
  }
  if (params.sessionUserId !== undefined) {
    if (!isTrustedOfflineCache(store, params.sessionUserId)) {
      return null;
    }
    const activeSpaceId = store.getActiveSpaceId();
    if (activeSpaceId === null || activeSpaceId.length === 0) {
      return null;
    }
    if (params.spaceId !== undefined && params.spaceId !== activeSpaceId) {
      return null;
    }
    return activeSpaceId;
  }
  return params.spaceId ?? store.getActiveSpaceId() ?? "";
}

function isNativeSelectionEvent(
  value: NativeSelectionEvent | HighlightAnchor,
): value is NativeSelectionEvent {
  return "plainText" in value;
}

export function queueAnchoredHighlight(
  store: LocalSpaceStore,
  input: QueueAnchoredHighlightInput,
): Result<QueuedAnchoredHighlight, QueueAnchoredHighlightError> {
  const spaceId = resolveAuthorizedWriterSpaceId(store, input);
  if (spaceId === null) {
    return { ok: false, error: "unauthorized_space" };
  }

  let anchor: HighlightAnchor;
  if (isNativeSelectionEvent(input.selection)) {
    const mapped = mapNativeSelection(input.selection);
    if (!mapped.ok) {
      return mapped;
    }
    anchor = mapped.value;
  } else {
    const parsed = HighlightAnchorSchema.safeParse(input.selection);
    if (!parsed.success) {
      return { ok: false, error: "invalid_range" };
    }
    anchor = parsed.data;
  }

  const outboxId = input.id ?? createClientOpId();
  queueOfflineHighlight(store, {
    id: outboxId,
    documentId: input.documentId,
    text: anchor.exact,
    ...(input.note !== undefined ? { note: input.note } : {}),
    ...(input.color !== undefined ? { color: input.color } : {}),
    locationStart: String(anchor.startOffset),
    locationEnd: String(anchor.endOffset),
    anchor,
    ...(spaceId.length > 0 ? { spaceId } : {}),
  });

  return {
    ok: true,
    value: {
      outboxId,
      anchor,
      spaceId,
    },
  };
}

export interface QueueReadingProgressInput {
  readonly id?: string | undefined;
  readonly documentId: string;
  readonly readingProgress: number;
  readonly readingProgressUnit?: ReadingProgressUnit | undefined;
  readonly baseUpdatedAt?: string | undefined;
  readonly baseSyncSeq?: number | undefined;
  readonly sessionUserId?: string | null | undefined;
  readonly spaceId?: string | undefined;
  readonly syncEpoch?: number | undefined;
  readonly authorizeSpace?: (() => string | null) | undefined;
}

export interface QueuedReadingProgress {
  readonly outboxId: string;
  readonly readingProgress: number;
  readonly readingProgressUnit: ReadingProgressUnit;
  readonly spaceId: string;
}

export function queueReadingProgress(
  store: LocalSpaceStore,
  input: QueueReadingProgressInput,
): Result<QueuedReadingProgress, "unauthorized_space" | "invalid_progress"> {
  if (!Number.isFinite(input.readingProgress)) {
    return { ok: false, error: "invalid_progress" };
  }
  const spaceId = resolveAuthorizedWriterSpaceId(store, input);
  if (spaceId === null) {
    return { ok: false, error: "unauthorized_space" };
  }
  const clamped = Math.max(0, Math.min(1, input.readingProgress));
  const unit: ReadingProgressUnit = input.readingProgressUnit ?? "utf16";
  const localDoc = store.getDocumentById(input.documentId);
  const baseSyncSeq = input.baseSyncSeq ?? localDoc?.sync_seq;
  const baseUpdatedAt = input.baseUpdatedAt ?? localDoc?.updated_at;
  const outboxId = input.id ?? createClientOpId();

  queueOfflineDocumentProgress(store, {
    id: outboxId,
    documentId: input.documentId,
    readingProgress: clamped,
    readingProgressUnit: unit,
    ...(baseUpdatedAt !== undefined ? { baseUpdatedAt } : {}),
    ...(baseSyncSeq !== undefined ? { baseSyncSeq } : {}),
    ...(spaceId.length > 0 ? { spaceId } : {}),
  });

  return {
    ok: true,
    value: {
      outboxId,
      readingProgress: clamped,
      readingProgressUnit: unit,
      spaceId,
    },
  };
}

export type DocumentSnapshotState =
  | {
      readonly kind: "cached";
      readonly snapshot: LocalSnapshotRow;
      readonly downloadState: "downloaded";
    }
  | {
      readonly kind: "fetched";
      readonly snapshot: LocalSnapshotRow;
      readonly downloadState: "downloaded";
    }
  | {
      readonly kind: "auth_required";
      readonly downloadState: DocumentDownloadState;
    }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "not_found" }
  | {
      readonly kind: "unavailable";
      readonly downloadState: DocumentDownloadState;
    };

export type EnsureDocumentSnapshotOptions = MobileSyncStoreSource & {
  readonly documentId: string;
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly sessionUserId: string | null;
  readonly getCurrentSessionUserId?: () =>
    Promise<string | null> | string | null;
  readonly authorizeSpace?: () => string | null;
  readonly spaceId?: string;
  readonly syncEpoch?: number;
  readonly signal?: AbortSignal;
  readonly fetchFn?: SyncFetch;
  readonly nowIso?: string;
};

function mergeAbortSignals(
  primary: AbortSignal,
  secondary?: AbortSignal,
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  if (secondary === undefined) {
    return { signal: primary, cleanup: () => {} };
  }
  const controller = new AbortController();
  const onAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };
  if (primary.aborted || secondary.aborted) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => {} };
  }
  primary.addEventListener("abort", onAbort, { once: true });
  secondary.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      primary.removeEventListener("abort", onAbort);
      secondary.removeEventListener("abort", onAbort);
    },
  };
}

export async function ensureDocumentSnapshot(
  options: EnsureDocumentSnapshotOptions,
): Promise<DocumentSnapshotState> {
  const startEpoch = options.syncEpoch ?? getMobileSyncEpoch();
  if (options.signal?.aborted || isMobileSyncInvalidated(startEpoch)) {
    return { kind: "cancelled" };
  }
  const store = resolveOptionsStore(options);
  const authorizedSpaceId = resolveAuthorizedWriterSpaceId(store, {
    sessionUserId: options.sessionUserId,
    spaceId: options.spaceId,
    syncEpoch: startEpoch,
    authorizeSpace: options.authorizeSpace,
  });
  if (authorizedSpaceId === null || authorizedSpaceId.length === 0) {
    return { kind: "unauthorized" };
  }

  const nowIso = options.nowIso ?? new Date().toISOString();
  const cached = store.getLatestSnapshot(options.documentId);
  if (cached !== null) {
    store.touchDocumentSnapshot(options.documentId, nowIso);
    const refreshed = store.getLatestSnapshot(options.documentId) ?? cached;
    return {
      kind: "cached",
      snapshot: refreshed,
      downloadState: "downloaded",
    };
  }

  const downloadState = store.getDocumentDownloadState(options.documentId);
  if (options.authToken.trim().length === 0) {
    return { kind: "auth_required", downloadState };
  }

  const fetchFn: SyncFetch =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const base = options.apiBaseUrl.replace(/\/$/, "");
  const url = `${base}/v1/documents/detail?documentId=${encodeURIComponent(options.documentId)}`;

  try {
    return await runWithMobileSyncAbort(startEpoch, async (lifecycleSignal) => {
      const merged = mergeAbortSignals(lifecycleSignal, options.signal);
      try {
        if (
          merged.signal.aborted ||
          isMobileSyncSignalInvalidated(lifecycleSignal, startEpoch)
        ) {
          return { kind: "cancelled" };
        }
        const resp = await raceMobileSyncWithAbort(
          fetchFn(url, {
            headers: {
              authorization: `Bearer ${options.authToken}`,
            },
            signal: merged.signal,
          }),
          merged.signal,
        );
        if (
          merged.signal.aborted ||
          isMobileSyncSignalInvalidated(lifecycleSignal, startEpoch)
        ) {
          return { kind: "cancelled" };
        }
        if (resp.status === 401 || resp.status === 403) {
          return { kind: "auth_required", downloadState };
        }
        if (resp.status === 404) {
          return { kind: "not_found" };
        }
        if (!resp.ok) {
          throw new Error(
            `Document snapshot fetch failed with HTTP ${resp.status}`,
          );
        }
        const rawBody: unknown = await raceMobileSyncWithAbort(
          resp.json(),
          merged.signal,
        );
        if (
          merged.signal.aborted ||
          isMobileSyncSignalInvalidated(lifecycleSignal, startEpoch)
        ) {
          return { kind: "cancelled" };
        }
        const parsed = DocumentDetailSnapshotResponseSchema.parse(rawBody);
        if (
          parsed.document.id !== options.documentId ||
          parsed.document.spaceId !== authorizedSpaceId
        ) {
          return { kind: "unauthorized" };
        }
        if (parsed.snapshot === null) {
          return { kind: "unavailable", downloadState };
        }

        if (options.getCurrentSessionUserId !== undefined) {
          const currentUserId = await raceMobileSyncWithAbort(
            Promise.resolve(options.getCurrentSessionUserId()),
            merged.signal,
          );
          if (currentUserId !== options.sessionUserId) {
            return { kind: "cancelled" };
          }
        }
        if (
          merged.signal.aborted ||
          isMobileSyncSignalInvalidated(lifecycleSignal, startEpoch)
        ) {
          return { kind: "cancelled" };
        }
        const postFetchStore = resolveOptionsStore(options);
        const postFetchSpaceId = resolveAuthorizedWriterSpaceId(
          postFetchStore,
          {
            sessionUserId: options.sessionUserId,
            spaceId: authorizedSpaceId,
            syncEpoch: startEpoch,
            authorizeSpace: options.authorizeSpace,
          },
        );
        if (postFetchSpaceId !== authorizedSpaceId) {
          return { kind: "cancelled" };
        }

        postFetchStore.upsertDocumentSnapshot(
          {
            id: parsed.snapshot.id,
            spaceId: parsed.document.spaceId,
            documentId: parsed.document.id,
            markdownContent: parsed.snapshot.markdownContent,
            extractedWith: parsed.snapshot.extractedWith,
            contentHash: parsed.snapshot.contentHash,
            syncSeq: parsed.snapshot.syncSeq,
            syncXid: parsed.snapshot.syncXid,
            capturedAt: parsed.snapshot.capturedAt,
            deletedAt: null,
          },
          { nowIso, pinDocument: true },
        );
        const persisted = postFetchStore.getLatestSnapshot(options.documentId);
        if (persisted === null) {
          return { kind: "unavailable", downloadState };
        }
        return {
          kind: "fetched",
          snapshot: persisted,
          downloadState: "downloaded",
        };
      } finally {
        merged.cleanup();
      }
    });
  } catch (error) {
    if (
      error instanceof MobileSyncAbortedError ||
      options.signal?.aborted === true ||
      isMobileSyncInvalidated(startEpoch)
    ) {
      return { kind: "cancelled" };
    }
    throw error;
  }
}

function assertSyncValid(epoch: number, signal: AbortSignal): void {
  if (isMobileSyncSignalInvalidated(signal, epoch)) {
    throw new MobileSyncAbortedError();
  }
}

function resolveCurrentSyncEpoch(
  signal: AbortSignal,
  fallbackEpoch: number,
): number {
  return getActiveMobileSyncEpoch(signal) ?? fallbackEpoch;
}

function resolveOptionsStore(options: MobileSyncStoreSource): LocalSpaceStore {
  return options.store !== undefined ? options.store : options.getStore();
}

function createCancelledMobileSyncResult(
  pendingSpaceSwitchCount?: number,
): MobileSyncResult {
  return {
    flushedCount: 0,
    failedCount: 0,
    queuedCount: 0,
    requiresSignIn: false,
    cancelled: true,
    ...(pendingSpaceSwitchCount !== undefined
      ? { pendingSpaceSwitchCount }
      : {}),
    stats: EMPTY_SYNC_STATS,
    widgetProps: SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS,
  };
}

function createCancelledMobilePullResult(
  pendingSpaceSwitchCount?: number,
): MobilePullResult {
  return {
    stats: EMPTY_SYNC_STATS,
    widgetProps: SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS,
    pagesPulled: 0,
    requiresSignIn: false,
    cancelled: true,
    ...(pendingSpaceSwitchCount !== undefined
      ? { pendingSpaceSwitchCount }
      : {}),
  };
}

function createCancelledOutboxReport(): OutboxReport {
  return {
    flushedCount: 0,
    failedCount: 0,
    queuedCount: 0,
    requiresSignIn: false,
  };
}

type ResolvedMobileSpace =
  | { readonly kind: "resolved"; readonly spaceId: string }
  | { readonly kind: "auth_required"; readonly status: 401 | 403 };

async function resolveAuthenticatedSpace(
  options: Pick<MobileSyncOptions, "apiBaseUrl" | "authToken" | "fetchFn">,
  epoch: number,
  signal: AbortSignal,
): Promise<ResolvedMobileSpace> {
  assertSyncValid(epoch, signal);
  const fetchFn: SyncFetch =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const base = options.apiBaseUrl.replace(/\/$/, "");
  const resp = await raceMobileSyncWithAbort(
    fetchFn(`${base}/v1/space/me`, {
      headers: {
        authorization: `Bearer ${options.authToken}`,
      },
      signal,
    }),
    signal,
  );
  assertSyncValid(epoch, signal);
  if (resp.status === 401 || resp.status === 403) {
    return { kind: "auth_required", status: resp.status };
  }
  if (!resp.ok) {
    throw new Error(`Mobile Space lookup failed with HTTP ${resp.status}`);
  }
  const rawBody: unknown = await raceMobileSyncWithAbort(resp.json(), signal);
  assertSyncValid(epoch, signal);
  const parsed = SpaceMeResponseSchema.parse(rawBody);
  return { kind: "resolved", spaceId: parsed.id };
}

type PreparedMobileSpace =
  | {
      readonly kind: "ready";
      readonly spaceId: string;
      readonly store: LocalSpaceStore;
    }
  | { readonly kind: "auth_required" }
  | { readonly kind: "pending_confirmation"; readonly pendingCount: number };

function revokeStoreOwnerIfMatched(
  store: LocalSpaceStore,
  userId: string | undefined,
): void {
  if (
    userId !== undefined &&
    userId.length > 0 &&
    store.getVerifiedUserId() === userId
  ) {
    store.clearVerifiedUserId();
  }
}

function revokeStoreOwnerForSpace(
  store: LocalSpaceStore,
  spaceId: string,
  userId: string | undefined,
): void {
  if (store.getActiveSpaceId() !== spaceId) {
    return;
  }
  if (
    userId === undefined ||
    userId.length === 0 ||
    store.getVerifiedUserId() === userId
  ) {
    store.clearVerifiedUserId();
  }
}

async function writeVerifiedStoreOwner(
  store: LocalSpaceStore,
  spaceId: string,
  options: Pick<MobileSyncOptions, "userId" | "getCurrentSessionUserId">,
  epoch: number,
  signal: AbortSignal,
): Promise<void> {
  if (options.userId === undefined || options.userId.length === 0) {
    return;
  }
  assertSyncValid(epoch, signal);
  if (options.getCurrentSessionUserId !== undefined) {
    const currentSessionUserId = await raceMobileSyncWithAbort(
      Promise.resolve(options.getCurrentSessionUserId()),
      signal,
    );
    assertSyncValid(epoch, signal);
    if (currentSessionUserId !== options.userId) {
      throw new MobileSyncAbortedError();
    }
  }
  if (store.getActiveSpaceId() !== spaceId) {
    throw new MobileSyncAbortedError();
  }
  store.setActiveSpaceOwner(spaceId, options.userId);
}

async function prepareMobileSyncSpace(
  options: MobileSyncOptions,
  epoch: number,
  signal: AbortSignal,
): Promise<PreparedMobileSpace> {
  const resolved = await resolveAuthenticatedSpace(options, epoch, signal);
  assertSyncValid(epoch, signal);
  if (resolved.kind === "auth_required") {
    return { kind: "auth_required" };
  }
  if (options.switchSpace !== undefined) {
    const switched = await options.switchSpace(resolved.spaceId, { signal });
    assertSyncValid(epoch, signal);
    if (switched.status === "cancelled") {
      return {
        kind: "pending_confirmation",
        pendingCount: switched.pendingCount ?? 0,
      };
    }
    await writeVerifiedStoreOwner(
      switched.store,
      resolved.spaceId,
      options,
      epoch,
      signal,
    );
    return {
      kind: "ready",
      spaceId: resolved.spaceId,
      store: switched.store,
    };
  }
  const store = resolveOptionsStore(options);
  assertSyncValid(epoch, signal);
  const outcome = await performMobileSpaceSwitch({
    store,
    nextSpaceId: resolved.spaceId,
    clearSessionKeys: false,
    signal,
    ...(options.forceSpaceSwitch === true ? { force: true } : {}),
    ...(options.confirmPendingChanges !== undefined
      ? { confirmDiscardPending: options.confirmPendingChanges }
      : {}),
    ...(options.resetWidget !== undefined
      ? { resetWidget: options.resetWidget }
      : {}),
    ...(options.appGroupBackend !== undefined
      ? {
          clearProjectsSnapshot: () =>
            clearProjectsSnapshot(options.appGroupBackend),
          appGroupBackend: options.appGroupBackend,
        }
      : {}),
    ...(options.wipeAppGroup !== undefined
      ? { wipeAppGroup: options.wipeAppGroup }
      : options.appGroupBackend !== undefined
        ? { wipeAppGroup: () => wipeAppGroupQueue(options.appGroupBackend) }
        : {}),
  });
  assertSyncValid(epoch, signal);
  if (outcome.status === "cancelled") {
    return {
      kind: "pending_confirmation",
      pendingCount: outcome.pendingCount,
    };
  }
  await writeVerifiedStoreOwner(
    store,
    resolved.spaceId,
    options,
    epoch,
    signal,
  );
  return {
    kind: "ready",
    spaceId: resolved.spaceId,
    store,
  };
}

async function pullMobileDeltaPrepared(
  options: MobileSyncOptions,
  store: LocalSpaceStore,
  epoch: number,
  signal: AbortSignal,
): Promise<MobilePullResult> {
  assertSyncValid(epoch, signal);
  const result = await pullSpacePages({ ...options, store, signal });
  assertSyncValid(epoch, signal);
  const widgetProps = result.requiresSignIn
    ? SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS
    : buildDailyRecallWidgetProps(store.listDueRecallCards(options.nowIso, 15));
  return {
    stats: result.stats,
    widgetProps,
    pagesPulled: result.pagesPulled,
    requiresSignIn: result.requiresSignIn,
  };
}

const EMPTY_SHARE_DRAIN_RESULT: ShareDrainResult = {
  enqueuedCount: 0,
  deferredImageCount: 0,
  duplicateCount: 0,
  quarantinedCount: 0,
  rejectedForeignCount: 0,
  alreadyAckedCount: 0,
  aborted: true,
  items: [],
};

async function drainPreparedAppGroupShares(
  options: Pick<MobileSyncOptions, "appGroupBackend" | "userId">,
  store: LocalSpaceStore,
  spaceId: string,
  epoch: number,
  signal: AbortSignal,
): Promise<ShareDrainResult> {
  assertSyncValid(epoch, signal);
  const drained = await drainAppGroupShareQueue({
    store,
    authorizedSpaceId: spaceId,
    ...(options.appGroupBackend !== undefined
      ? { backend: options.appGroupBackend }
      : {}),
    signal,
    verifyAuthorizedSpace: () => {
      if (isMobileSyncSignalInvalidated(signal, epoch)) {
        return null;
      }
      if (store.getActiveSpaceId() !== spaceId) {
        return null;
      }
      if (
        options.userId !== undefined &&
        options.userId.length > 0 &&
        store.getVerifiedUserId() !== options.userId
      ) {
        return null;
      }
      return spaceId;
    },
  });
  assertSyncValid(epoch, signal);
  return drained;
}

async function drainPreparedAppGroupImageShares(
  options: Pick<
    MobileSyncOptions,
    "apiBaseUrl" | "authToken" | "appGroupBackend" | "fetchFn" | "userId"
  >,
  store: LocalSpaceStore,
  spaceId: string,
  epoch: number,
  signal: AbortSignal,
): Promise<ImageShareDrainResult> {
  assertSyncValid(epoch, signal);
  const drained = await drainPendingImageShares({
    authorizedSpaceId: spaceId,
    apiBaseUrl: options.apiBaseUrl,
    authToken: options.authToken,
    ...(options.appGroupBackend !== undefined
      ? { backend: options.appGroupBackend }
      : {}),
    ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
    signal,
    verifyAuthorizedSpace: () => {
      if (isMobileSyncSignalInvalidated(signal, epoch)) {
        return null;
      }
      if (store.getActiveSpaceId() !== spaceId) {
        return null;
      }
      if (
        options.userId !== undefined &&
        options.userId.length > 0 &&
        store.getVerifiedUserId() !== options.userId
      ) {
        return null;
      }
      return spaceId;
    },
  });
  assertSyncValid(epoch, signal);
  return drained;
}

async function backfillPinnedOfflineDocuments(
  options: MobileSyncOptions,
  store: LocalSpaceStore,
  spaceId: string,
  epoch: number,
  signal: AbortSignal,
): Promise<void> {
  const pinnedIds = store.listPinnedOfflineDocumentIds(spaceId);
  if (pinnedIds.length === 0) {
    return;
  }
  for (const documentId of pinnedIds) {
    assertSyncValid(epoch, signal);
    let snapshot = store.getLatestSnapshot(documentId);
    if (snapshot === null) {
      try {
        const fetched = await ensureDocumentSnapshot({
          getStore: () => store,
          documentId,
          apiBaseUrl: options.apiBaseUrl,
          authToken: options.authToken,
          sessionUserId: options.userId ?? store.getVerifiedUserId(),
          ...(options.getCurrentSessionUserId !== undefined
            ? { getCurrentSessionUserId: options.getCurrentSessionUserId }
            : {}),
          spaceId,
          syncEpoch: epoch,
          ...(options.fetchFn !== undefined
            ? { fetchFn: options.fetchFn }
            : {}),
          ...(options.nowIso !== undefined ? { nowIso: options.nowIso } : {}),
          signal,
        });
        if (fetched.kind === "cancelled") {
          throw new MobileSyncAbortedError();
        }
      } catch (error) {
        if (
          error instanceof MobileSyncAbortedError ||
          isMobileSyncSignalInvalidated(signal, epoch)
        ) {
          throw error;
        }
      }
      snapshot = store.getLatestSnapshot(documentId);
    }
    assertSyncValid(epoch, signal);
    if (snapshot !== null && options.hydratePinnedDocumentMedia !== undefined) {
      try {
        await options.hydratePinnedDocumentMedia({
          documentId,
          spaceId,
          markdownContent: snapshot.markdown_content,
          authToken: options.authToken,
          ...(options.userId !== undefined ? { userId: options.userId } : {}),
          signal,
        });
      } catch (error) {
        if (
          error instanceof MobileSyncAbortedError ||
          isMobileSyncSignalInvalidated(signal, epoch)
        ) {
          throw error;
        }
      }
    }
  }
}

async function syncPreparedProjectsSnapshot(
  options: Pick<MobileSyncOptions, "appGroupBackend" | "nowIso" | "userId">,
  store: LocalSpaceStore,
  spaceId: string,
  epoch: number,
  signal: AbortSignal,
): Promise<void> {
  assertSyncValid(epoch, signal);
  const backend = resolveAppGroupBackend(options.appGroupBackend);
  if (backend === null) {
    return;
  }
  const activeSessionUserId = getActiveMobileSessionUserId();
  if (
    options.userId !== undefined &&
    options.userId.length > 0 &&
    activeSessionUserId !== undefined &&
    activeSessionUserId !== options.userId
  ) {
    throw new MobileSyncAbortedError();
  }
  if (store.getActiveSpaceId() !== spaceId) {
    throw new MobileSyncAbortedError();
  }
  if (
    options.userId !== undefined &&
    options.userId.length > 0 &&
    store.getVerifiedUserId() !== options.userId
  ) {
    throw new MobileSyncAbortedError();
  }
  await syncProjectsSnapshot({
    store,
    spaceId,
    backend,
    ...(options.nowIso !== undefined ? { nowIso: options.nowIso } : {}),
    signal,
  });
  assertSyncValid(epoch, signal);
}

async function resetAuthExposedSurfaces(
  options: Pick<MobileSyncOptions, "resetWidget" | "appGroupBackend">,
): Promise<void> {
  try {
    await options.resetWidget?.();
  } finally {
    await clearProjectsSnapshot(options.appGroupBackend);
  }
}

export interface SerializedShareDrainOptions {
  readonly store: LocalSpaceStore;
  readonly authorizedSpaceId: string;
  readonly sessionUserId?: string | null;
  readonly appGroupBackend?: AppGroupFileBackend | null;
  readonly syncEpoch?: number;
}

export async function drainPendingAppGroupShares(
  options: SerializedShareDrainOptions,
): Promise<ShareDrainResult> {
  const epoch = options.syncEpoch ?? getMobileSyncEpoch();
  if (isMobileSyncInvalidated(epoch)) {
    return EMPTY_SHARE_DRAIN_RESULT;
  }
  return serializeMobileSync(async () => {
    if (isMobileSyncInvalidated(epoch)) {
      return EMPTY_SHARE_DRAIN_RESULT;
    }
    let currentEpoch = epoch;
    try {
      return await runWithMobileSyncAbort(epoch, async (signal) => {
        try {
          assertSyncValid(epoch, signal);
          if (options.store.getActiveSpaceId() !== options.authorizedSpaceId) {
            return EMPTY_SHARE_DRAIN_RESULT;
          }
          if (
            options.sessionUserId !== undefined &&
            !isTrustedOfflineCache(options.store, options.sessionUserId)
          ) {
            return EMPTY_SHARE_DRAIN_RESULT;
          }
          return await drainAppGroupShareQueue({
            store: options.store,
            authorizedSpaceId: options.authorizedSpaceId,
            ...(options.appGroupBackend !== undefined
              ? { backend: options.appGroupBackend }
              : {}),
            signal,
            verifyAuthorizedSpace: () => {
              if (isMobileSyncSignalInvalidated(signal, epoch)) {
                return null;
              }
              if (
                options.store.getActiveSpaceId() !== options.authorizedSpaceId
              ) {
                return null;
              }
              if (
                options.sessionUserId !== undefined &&
                !isTrustedOfflineCache(options.store, options.sessionUserId)
              ) {
                return null;
              }
              return options.authorizedSpaceId;
            },
          });
        } finally {
          currentEpoch = resolveCurrentSyncEpoch(signal, currentEpoch);
        }
      });
    } catch (error) {
      if (
        error instanceof MobileSyncAbortedError ||
        isMobileSyncInvalidated(currentEpoch)
      ) {
        return EMPTY_SHARE_DRAIN_RESULT;
      }
      throw error;
    }
  });
}

async function syncMobileSpaceUnlocked(
  options: MobileSyncOptions,
  epoch: number,
  signal: AbortSignal,
): Promise<MobileSyncResult> {
  const prepared = await prepareMobileSyncSpace(options, epoch, signal);
  assertSyncValid(epoch, signal);
  if (prepared.kind === "pending_confirmation") {
    const cancelled = createCancelledMobileSyncResult(prepared.pendingCount);
    recordMobileSyncResultEpoch(
      cancelled,
      resolveCurrentSyncEpoch(signal, epoch),
    );
    return cancelled;
  }
  if (prepared.kind === "auth_required") {
    if (options.store !== undefined) {
      revokeStoreOwnerIfMatched(options.store, options.userId);
    } else if (options.userId !== undefined && options.userId.length > 0) {
      revokeStoreOwnerIfMatched(options.getStore(), options.userId);
    }
    const authEpoch = invalidateMobileSyncForAuth({ keepSignal: signal });
    await resetAuthExposedSurfaces(options);
    const result: MobileSyncResult = {
      flushedCount: 0,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: true,
      ...(options.userId !== undefined ? { userId: options.userId } : {}),
      stats:
        options.store === undefined
          ? EMPTY_SYNC_STATS
          : options.store.getStats(),
      widgetProps: SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS,
    };
    recordMobileSyncResultEpoch(result, authEpoch);
    return result;
  }
  await drainPreparedAppGroupShares(
    options,
    prepared.store,
    prepared.spaceId,
    epoch,
    signal,
  );
  const flushed = await flushSyncOutbox({
    ...options,
    store: prepared.store,
    spaceId: prepared.spaceId,
    signal,
  });
  assertSyncValid(epoch, signal);
  if (flushed.requiresSignIn) {
    revokeStoreOwnerForSpace(prepared.store, prepared.spaceId, options.userId);
    const authEpoch = invalidateMobileSyncForAuth({ keepSignal: signal });
    await resetAuthExposedSurfaces(options);
    const result: MobileSyncResult = {
      flushedCount: flushed.flushedCount,
      failedCount: flushed.failedCount,
      queuedCount: flushed.queuedCount,
      requiresSignIn: true,
      ...(options.userId !== undefined ? { userId: options.userId } : {}),
      stats: prepared.store.getStats(),
      widgetProps: SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS,
    };
    recordMobileSyncResultEpoch(result, authEpoch);
    return result;
  }
  const imageDrain = await drainPreparedAppGroupImageShares(
    options,
    prepared.store,
    prepared.spaceId,
    epoch,
    signal,
  );
  if (imageDrain.requiresSignIn) {
    revokeStoreOwnerForSpace(prepared.store, prepared.spaceId, options.userId);
    const authEpoch = invalidateMobileSyncForAuth({ keepSignal: signal });
    await resetAuthExposedSurfaces(options);
    const result: MobileSyncResult = {
      flushedCount: flushed.flushedCount + imageDrain.uploadedCount,
      failedCount: flushed.failedCount,
      queuedCount: flushed.queuedCount + imageDrain.deferredCount,
      requiresSignIn: true,
      ...(options.userId !== undefined ? { userId: options.userId } : {}),
      stats: prepared.store.getStats(),
      widgetProps: SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS,
    };
    recordMobileSyncResultEpoch(result, authEpoch);
    return result;
  }
  const pulled = await pullMobileDeltaPrepared(
    options,
    prepared.store,
    epoch,
    signal,
  );
  assertSyncValid(epoch, signal);
  let completionEpoch = resolveCurrentSyncEpoch(signal, epoch);
  if (pulled.requiresSignIn) {
    revokeStoreOwnerForSpace(prepared.store, prepared.spaceId, options.userId);
    completionEpoch = invalidateMobileSyncForAuth({ keepSignal: signal });
    await resetAuthExposedSurfaces(options);
  } else {
    await backfillPinnedOfflineDocuments(
      options,
      prepared.store,
      prepared.spaceId,
      epoch,
      signal,
    );
    await syncPreparedProjectsSnapshot(
      options,
      prepared.store,
      prepared.spaceId,
      epoch,
      signal,
    );
  }
  const result: MobileSyncResult = {
    flushedCount: flushed.flushedCount + imageDrain.uploadedCount,
    failedCount: flushed.failedCount,
    queuedCount: flushed.queuedCount + imageDrain.deferredCount,
    requiresSignIn: pulled.requiresSignIn,
    ...(!pulled.requiresSignIn ? { spaceId: prepared.spaceId } : {}),
    ...(options.userId !== undefined ? { userId: options.userId } : {}),
    stats: pulled.stats,
    widgetProps: pulled.requiresSignIn
      ? SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS
      : pulled.widgetProps,
  };
  recordMobileSyncResultEpoch(result, completionEpoch);
  return result;
}

export async function flushOutbox(
  options: MobileSyncOptions,
): Promise<OutboxReport> {
  const epoch = options.syncEpoch ?? getMobileSyncEpoch();
  if (isMobileSyncInvalidated(epoch)) {
    return createCancelledOutboxReport();
  }
  return serializeMobileSync(async () => {
    if (isMobileSyncInvalidated(epoch)) {
      return createCancelledOutboxReport();
    }
    let currentEpoch = epoch;
    try {
      return await runWithMobileSyncAbort(epoch, async (signal) => {
        try {
          const prepared = await prepareMobileSyncSpace(options, epoch, signal);
          currentEpoch = resolveCurrentSyncEpoch(signal, epoch);
          assertSyncValid(epoch, signal);
          if (prepared.kind === "pending_confirmation") {
            return createCancelledOutboxReport();
          }
          if (prepared.kind === "auth_required") {
            if (options.store !== undefined) {
              revokeStoreOwnerIfMatched(options.store, options.userId);
            } else if (
              options.userId !== undefined &&
              options.userId.length > 0
            ) {
              revokeStoreOwnerIfMatched(options.getStore(), options.userId);
            }
            currentEpoch = invalidateMobileSyncForAuth({ keepSignal: signal });
            await resetAuthExposedSurfaces(options);
            return {
              flushedCount: 0,
              failedCount: 0,
              queuedCount: 0,
              requiresSignIn: true,
            };
          }
          await drainPreparedAppGroupShares(
            options,
            prepared.store,
            prepared.spaceId,
            epoch,
            signal,
          );
          const report = await flushSyncOutbox({
            ...options,
            store: prepared.store,
            spaceId: prepared.spaceId,
            signal,
          });
          currentEpoch = resolveCurrentSyncEpoch(signal, epoch);
          assertSyncValid(epoch, signal);
          if (report.requiresSignIn) {
            revokeStoreOwnerForSpace(
              prepared.store,
              prepared.spaceId,
              options.userId,
            );
            currentEpoch = invalidateMobileSyncForAuth({ keepSignal: signal });
            await resetAuthExposedSurfaces(options);
          }
          return report;
        } finally {
          currentEpoch = resolveCurrentSyncEpoch(signal, currentEpoch);
        }
      });
    } catch (error) {
      if (
        error instanceof MobileSyncAbortedError ||
        isMobileSyncInvalidated(currentEpoch)
      ) {
        return createCancelledOutboxReport();
      }
      throw error;
    }
  });
}

export async function pullMobileDelta(
  options: MobileSyncOptions,
): Promise<MobilePullResult> {
  const epoch = options.syncEpoch ?? getMobileSyncEpoch();
  if (isMobileSyncInvalidated(epoch)) {
    return createCancelledMobilePullResult();
  }
  return serializeMobileSync(async () => {
    if (isMobileSyncInvalidated(epoch)) {
      return createCancelledMobilePullResult();
    }
    let currentEpoch = epoch;
    try {
      return await runWithMobileSyncAbort(epoch, async (signal) => {
        try {
          const prepared = await prepareMobileSyncSpace(options, epoch, signal);
          currentEpoch = resolveCurrentSyncEpoch(signal, epoch);
          assertSyncValid(epoch, signal);
          if (prepared.kind === "pending_confirmation") {
            const cancelled = createCancelledMobilePullResult(
              prepared.pendingCount,
            );
            recordMobileSyncResultEpoch(cancelled, currentEpoch);
            return cancelled;
          }
          if (prepared.kind === "auth_required") {
            if (options.store !== undefined) {
              revokeStoreOwnerIfMatched(options.store, options.userId);
            } else if (
              options.userId !== undefined &&
              options.userId.length > 0
            ) {
              revokeStoreOwnerIfMatched(options.getStore(), options.userId);
            }
            currentEpoch = invalidateMobileSyncForAuth({ keepSignal: signal });
            await resetAuthExposedSurfaces(options);
            const result: MobilePullResult = {
              stats:
                options.store === undefined
                  ? EMPTY_SYNC_STATS
                  : options.store.getStats(),
              widgetProps: SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS,
              pagesPulled: 0,
              requiresSignIn: true,
            };
            recordMobileSyncResultEpoch(result, currentEpoch);
            return result;
          }
          const pulled = await pullMobileDeltaPrepared(
            options,
            prepared.store,
            epoch,
            signal,
          );
          currentEpoch = resolveCurrentSyncEpoch(signal, epoch);
          if (pulled.requiresSignIn) {
            revokeStoreOwnerForSpace(
              prepared.store,
              prepared.spaceId,
              options.userId,
            );
            currentEpoch = invalidateMobileSyncForAuth({ keepSignal: signal });
            await resetAuthExposedSurfaces(options);
          } else {
            await syncPreparedProjectsSnapshot(
              options,
              prepared.store,
              prepared.spaceId,
              epoch,
              signal,
            );
          }
          recordMobileSyncResultEpoch(pulled, currentEpoch);
          return pulled;
        } finally {
          currentEpoch = resolveCurrentSyncEpoch(signal, currentEpoch);
        }
      });
    } catch (error) {
      if (
        error instanceof MobileSyncAbortedError ||
        isMobileSyncInvalidated(currentEpoch)
      ) {
        return createCancelledMobilePullResult();
      }
      throw error;
    }
  });
}

export async function syncMobileSpace(
  options: MobileSyncOptions,
): Promise<MobileSyncResult> {
  const epoch = options.syncEpoch ?? getMobileSyncEpoch();
  if (isMobileSyncInvalidated(epoch)) {
    return createCancelledMobileSyncResult();
  }
  return serializeMobileSync(async () => {
    if (isMobileSyncInvalidated(epoch)) {
      return createCancelledMobileSyncResult();
    }
    let currentEpoch = epoch;
    try {
      return await runWithMobileSyncAbort(epoch, async (signal) => {
        try {
          return await syncMobileSpaceUnlocked(options, epoch, signal);
        } finally {
          currentEpoch = resolveCurrentSyncEpoch(signal, currentEpoch);
        }
      });
    } catch (error) {
      if (
        error instanceof MobileSyncAbortedError ||
        isMobileSyncInvalidated(currentEpoch)
      ) {
        return createCancelledMobileSyncResult();
      }
      throw error;
    }
  });
}

export interface ActiveMobileSpaceSyncOptions {
  readonly expectedUserId?: string;
  readonly confirmPendingChanges?: (
    pendingCount: number,
  ) => Promise<boolean> | boolean;
}

export type ActiveMobileSpaceSyncOutcome =
  | {
      readonly ok: true;
      readonly result: MobileSyncResult;
    }
  | {
      readonly ok: false;
      readonly reason: "signed_out";
    }
  | {
      readonly ok: false;
      readonly reason: "cancelled";
    }
  | {
      readonly ok: false;
      readonly reason: "pending_space_switch_confirmation";
      readonly pendingCount: number;
    };

export interface ActiveMobileSpaceSyncDependencies {
  readonly getAccessToken: () => Promise<string>;
  readonly getStore: () => LocalSpaceStore;
  readonly apiBaseUrl: string;
  readonly userId?: string;
  readonly getCurrentSessionUserId?: () =>
    Promise<string | null> | string | null;
  readonly switchSpace: (
    nextSpaceId: string,
    options: {
      readonly confirmPendingChanges?: (
        pendingCount: number,
      ) => Promise<boolean> | boolean;
      readonly signal: AbortSignal;
    },
  ) => Promise<
    | { readonly status: "unchanged" }
    | { readonly status: "switched" }
    | { readonly status: "cancelled"; readonly pendingCount: number }
  >;
  readonly updateWidget: (props: DailyRecallWidgetProps) => void;
  readonly resetWidget?: () => Promise<void> | void;
  readonly appGroupBackend?: AppGroupFileBackend | null;
  readonly hydratePinnedDocumentMedia?: MobileSyncOptions["hydratePinnedDocumentMedia"];
  readonly fetchFn?: SyncFetch;
  readonly nowIso?: string;
  readonly syncEpoch?: number;
  readonly confirmPendingChanges?: (
    pendingCount: number,
  ) => Promise<boolean> | boolean;
}

export async function runActiveMobileSpaceSync(
  deps: ActiveMobileSpaceSyncDependencies,
): Promise<ActiveMobileSpaceSyncOutcome> {
  const epoch = deps.syncEpoch ?? getMobileSyncEpoch();
  if (isMobileSyncInvalidated(epoch)) {
    return { ok: false, reason: "cancelled" };
  }
  const authToken = await deps.getAccessToken();
  if (isMobileSyncInvalidated(epoch)) {
    return { ok: false, reason: "cancelled" };
  }
  if (authToken.length === 0) {
    return { ok: false, reason: "signed_out" };
  }
  const result = await syncMobileSpace({
    getStore: deps.getStore,
    apiBaseUrl: deps.apiBaseUrl,
    authToken,
    syncEpoch: epoch,
    ...(deps.userId !== undefined ? { userId: deps.userId } : {}),
    ...(deps.getCurrentSessionUserId !== undefined
      ? { getCurrentSessionUserId: deps.getCurrentSessionUserId }
      : {}),
    ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {}),
    ...(deps.nowIso !== undefined ? { nowIso: deps.nowIso } : {}),
    ...(deps.resetWidget !== undefined
      ? { resetWidget: deps.resetWidget }
      : {}),
    ...(deps.appGroupBackend !== undefined
      ? { appGroupBackend: deps.appGroupBackend }
      : {}),
    ...(deps.hydratePinnedDocumentMedia !== undefined
      ? { hydratePinnedDocumentMedia: deps.hydratePinnedDocumentMedia }
      : {}),
    switchSpace: async (nextSpaceId, { signal }) => {
      if (isMobileSyncSignalInvalidated(signal, epoch)) {
        throw new MobileSyncAbortedError();
      }
      const outcome = await deps.switchSpace(nextSpaceId, {
        signal,
        ...(deps.confirmPendingChanges !== undefined
          ? { confirmPendingChanges: deps.confirmPendingChanges }
          : {}),
      });
      if (isMobileSyncSignalInvalidated(signal, epoch)) {
        throw new MobileSyncAbortedError();
      }
      if (outcome.status === "cancelled") {
        return { status: "cancelled", pendingCount: outcome.pendingCount };
      }
      return {
        status: outcome.status,
        store: deps.getStore(),
      };
    },
  });
  const effectiveEpoch = getMobileSyncResultEpoch(result) ?? epoch;
  if (isMobileSyncInvalidated(effectiveEpoch)) {
    return { ok: false, reason: "cancelled" };
  }
  if (result.pendingSpaceSwitchCount !== undefined) {
    const outcome: ActiveMobileSpaceSyncOutcome = {
      ok: false,
      reason: "pending_space_switch_confirmation",
      pendingCount: result.pendingSpaceSwitchCount,
    };
    recordMobileSyncResultEpoch(outcome, effectiveEpoch);
    return outcome;
  }
  if (result.cancelled === true) {
    return { ok: false, reason: "cancelled" };
  }
  if (result.requiresSignIn) {
    if (deps.resetWidget === undefined) {
      deps.updateWidget(SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS);
    }
  } else if (result.spaceId !== undefined && result.spaceId.length > 0) {
    const store = deps.getStore();
    const isTrustedStore =
      store.getActiveSpaceId() === result.spaceId &&
      (deps.userId === undefined || isTrustedOfflineCache(store, deps.userId));
    if (!isMobileSyncInvalidated(effectiveEpoch) && isTrustedStore) {
      deps.updateWidget(result.widgetProps);
    }
  }
  const outcome: ActiveMobileSpaceSyncOutcome = { ok: true, result };
  recordMobileSyncResultEpoch(outcome, effectiveEpoch);
  return outcome;
}
