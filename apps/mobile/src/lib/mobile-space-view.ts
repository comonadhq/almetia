import {
  DocumentTriageSyncOpSchema,
  DocumentUpdateProgressSyncOpSchema,
  HighlightCreateSyncOpSchema,
  HighlightDeleteSyncOpSchema,
  HighlightUpdateSyncOpSchema,
  LearningEnrolmentSetSyncOpSchema,
  projectMarkdownToReaderText,
  type Result,
} from "@almetia/schemas";
import {
  type CacheBreakdown,
  DEFAULT_SNAPSHOT_CACHE_CAP_BYTES,
  type DocumentDownloadState,
  compareSyncCursor,
  type LocalLearningEnrolmentRow,
  type LocalDocumentMediaRow,
  type LocalDocumentRow,
  type LocalSnapshotRow,
  type LocalSpaceStore,
  type OutboxItem,
  type SyncFetch,
} from "@almetia/sqlite-sync";
import { z } from "zod";
import {
  type MobileLocalWipeParams,
  performMobileLocalWipe,
} from "./auth/sign-out";
import {
  type FailedOutboxEntry,
  listFailedOutboxEntries,
} from "./failed-outbox";
import {
  acquireDocumentPinIntent,
  drainPendingMediaDeletes,
  ensureDocumentMediaCached,
  isVerifiedLocalMediaFile,
  type MobileMediaFileBackend,
  migratePinnedDocumentMedia,
} from "./mobile-media";
import type {
  createMobileSearchController,
  MobileSearchError,
  MobileSearchPage,
  MobileSearchRequest,
} from "./mobile-search";
import {
  type ActiveMobileSpaceSyncDependencies,
  type ActiveMobileSpaceSyncOptions,
  type ActiveMobileSpaceSyncOutcome,
  ensureDocumentSnapshot,
  isTrustedOfflineCache,
  runActiveMobileSpaceSync,
} from "./mobile-sync";
import type { AppGroupFileBackend } from "./share-queue";

export { isTrustedOfflineCache };

import {
  getActiveMobileSessionUserId,
  getMobileSyncEpoch,
  getMobileSyncResultEpoch,
  invalidateMobileSyncForAuth,
  isMobileSyncInvalidated,
  recordMobileSyncResultEpoch,
  resetMobileSessionUser,
  subscribeMobileSyncInvalidation,
  syncMobileSessionUser,
} from "./sync-lifecycle";

export type MobileSpaceBlockReason =
  "auth_required" | "lookup_failed" | "switch_cancelled" | "wiped";

export type MobileSpaceVerificationState =
  | { readonly status: "idle" }
  | {
      readonly status: "verified";
      readonly userId: string;
      readonly spaceId: string;
      readonly syncEpoch: number;
    }
  | {
      readonly status: "blocked";
      readonly reason: MobileSpaceBlockReason;
      readonly syncEpoch: number;
    };

export type LibraryDocumentRow = LocalDocumentRow;

export interface LibraryViewSnapshot {
  readonly docs: readonly LibraryDocumentRow[];
  readonly failedItems: readonly FailedOutboxEntry[];
}

export function latestHighlightEnrolments(
  store: LocalSpaceStore,
  spaceId: string,
) {
  const entries = new Map<string, LocalLearningEnrolmentRow>();
  for (const row of store.listLearningEnrolments()) {
    if (
      row.space_id !== spaceId ||
      row.highlight_id === null ||
      row.note_id !== null
    )
      continue;
    const old = entries.get(row.highlight_id);
    if (
      old &&
      compareSyncCursor(
        { xid: old.sync_xid, seq: old.sync_seq },
        { xid: row.sync_xid, seq: row.sync_seq },
      ) >= 0
    )
      continue;
    entries.set(row.highlight_id, row);
  }
  return entries;
}

export function matchesEnrolmentRevision(
  row: LocalLearningEnrolmentRow | undefined,
  op: z.infer<typeof LearningEnrolmentSetSyncOpSchema>,
) {
  if (!row)
    return (
      !op.enrolmentId &&
      op.baseSyncSeq === undefined &&
      op.baseUpdatedAt === undefined
    );
  return (
    (op.enrolmentId === undefined || op.enrolmentId === row.id) &&
    ((op.baseSyncSeq === undefined && row.sync_seq === 0) ||
      op.baseSyncSeq === row.sync_seq) &&
    (op.baseUpdatedAt === undefined || op.baseUpdatedAt === row.updated_at)
  );
}

const DraftEnrolmentSchema = z.strictObject({
  ...LearningEnrolmentSetSyncOpSchema.shape,
  subject: z.strictObject({
    kind: z.literal("highlight"),
    highlightId: z.string().min(1),
  }),
});

export function highlightPracticeView(
  store: LocalSpaceStore,
  spaceId: string,
  outbox: readonly OutboxItem[],
) {
  const entries = latestHighlightEnrolments(store, spaceId);
  const pending = new Map<string, "active" | "paused">();
  for (const item of outbox) {
    if (
      item.kind !== "learning.enrolment.set" ||
      item.status !== "queued" ||
      item.space_id !== spaceId
    )
      continue;
    let raw: unknown;
    try {
      raw = JSON.parse(item.payload_json);
    } catch {
      continue;
    }
    if (item.depends_on_op_id !== null) {
      const draft = DraftEnrolmentSchema.safeParse(raw);
      const id = item.pending_highlight_id ?? item.depends_on_op_id;
      if (
        draft.success &&
        draft.data.subject.highlightId === id &&
        !entries.has(id)
      )
        pending.set(id, draft.data.status);
      continue;
    }
    const parsed = LearningEnrolmentSetSyncOpSchema.safeParse(raw);
    if (!parsed.success || parsed.data.subject.kind !== "highlight") continue;
    const id = parsed.data.subject.highlightId;
    if (!matchesEnrolmentRevision(entries.get(id), parsed.data)) continue;
    pending.set(id, parsed.data.status);
    if (item.pending_highlight_id)
      pending.set(item.pending_highlight_id, parsed.data.status);
  }
  return (id: string) => {
    const enrolment = entries.get(id);
    const status = pending.get(id) ?? enrolment?.status;
    return {
      enrolled: status === "active",
      paused: status === "paused",
      enrolment,
    };
  };
}

export interface DocumentReaderHighlightRow {
  readonly id: string;
  readonly text: string;
  readonly note: string | null;
  readonly color: string | null;
  readonly location_start?: string | null | undefined;
  readonly attributed_to?: string | null | undefined;
  readonly attributed_locator?: string | null | undefined;
  readonly anchor_json: string | null;
  readonly sync_seq: number;
  readonly updated_at?: string | undefined;
  readonly is_local_draft?: boolean | undefined;
  readonly enrolment?: LocalLearningEnrolmentRow | undefined;
  readonly enrolled?: boolean | undefined;
  readonly paused?: boolean | undefined;
  readonly project_ids?: readonly string[] | undefined;
}

export interface VerifiedDocumentReaderView {
  readonly authorized: boolean;
  readonly spaceId: string | null;
  readonly document: LocalDocumentRow | null;
  readonly triage: ReaderTriage | null;
  readonly snapshot: LocalSnapshotRow | null;
  readonly highlights: readonly DocumentReaderHighlightRow[];
  readonly media: readonly LocalDocumentMediaRow[];
  readonly downloadState: DocumentDownloadState;
  readonly autoCachePaused: boolean;
  readonly targetHighlightDeleted: boolean;
}

export interface LibraryRefreshOutcome extends LibraryViewSnapshot {
  readonly syncError: string | null;
  readonly verified: boolean;
}

export interface RecallDueCardRow {
  readonly id: string;
  readonly front: string;
  readonly back: string | null;
  readonly document_title: string | null;
}

let verificationState: MobileSpaceVerificationState = { status: "idle" };
let latestRefreshToken = 0;
const viewListeners = new Set<() => void>();

function emitMobileSpaceViewChange(): void {
  for (const listener of viewListeners) {
    listener();
  }
}

export function notifyMobileSpaceViewChange(): void {
  emitMobileSpaceViewChange();
}

subscribeMobileSyncInvalidation((reason) => {
  verificationState = {
    status: "blocked",
    reason,
    syncEpoch: getMobileSyncEpoch(),
  };
  emitMobileSpaceViewChange();
});

export function getMobileSpaceVerificationState(): MobileSpaceVerificationState {
  return verificationState;
}

export function subscribeMobileSpaceView(listener: () => void): () => void {
  viewListeners.add(listener);
  return () => {
    viewListeners.delete(listener);
  };
}

function revokeVerifiedSpaceOwner(
  store: LocalSpaceStore,
  sessionUserId: string | null,
): void {
  if (
    sessionUserId !== null &&
    sessionUserId.length > 0 &&
    store.getVerifiedUserId() === sessionUserId
  ) {
    store.clearVerifiedUserId();
  }
}

export function markMobileSpaceVerified(params: {
  readonly userId: string;
  readonly spaceId: string;
  readonly syncEpoch: number;
  readonly store?: LocalSpaceStore;
}): boolean {
  if (isMobileSyncInvalidated(params.syncEpoch)) {
    return false;
  }
  const activeSessionUserId = getActiveMobileSessionUserId();
  if (
    activeSessionUserId !== undefined &&
    activeSessionUserId !== params.userId
  ) {
    return false;
  }
  if (params.store !== undefined) {
    if (params.store.getActiveSpaceId() !== params.spaceId) {
      return false;
    }
    const existingOwner = params.store.getVerifiedUserId();
    if (existingOwner !== null && existingOwner !== params.userId) {
      return false;
    }
    params.store.setActiveSpaceOwner(params.spaceId, params.userId);
    if (
      params.store.getActiveSpaceId() !== params.spaceId ||
      params.store.getVerifiedUserId() !== params.userId
    ) {
      return false;
    }
  }
  verificationState = {
    status: "verified",
    userId: params.userId,
    spaceId: params.spaceId,
    syncEpoch: params.syncEpoch,
  };
  emitMobileSpaceViewChange();
  return true;
}

export function markMobileSpaceBlocked(reason: MobileSpaceBlockReason): void {
  verificationState = {
    status: "blocked",
    reason,
    syncEpoch: getMobileSyncEpoch(),
  };
  emitMobileSpaceViewChange();
}

export function resetMobileSpaceVerificationState(): void {
  latestRefreshToken += 1;
  resetMobileSessionUser();
  verificationState = { status: "idle" };
  emitMobileSpaceViewChange();
}

export interface AuthorizedMobileSpaceScopeParams {
  readonly sessionUserId: string | null;
  readonly previousUserId?: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
}

function resolveAuthorizedMobileSpacePrecheck(
  params: Omit<AuthorizedMobileSpaceScopeParams, "getStore">,
):
  | { readonly kind: "denied" }
  | { readonly kind: "idle" }
  | { readonly kind: "verified"; readonly spaceId: string } {
  if (params.sessionUserId === null || params.sessionUserId.length === 0) {
    return { kind: "denied" };
  }
  if (
    params.previousUserId !== undefined &&
    params.previousUserId !== null &&
    params.previousUserId !== params.sessionUserId
  ) {
    return { kind: "denied" };
  }
  const verification = params.verification ?? verificationState;
  const epoch = params.currentSyncEpoch ?? getMobileSyncEpoch();
  if (isMobileSyncInvalidated(epoch)) {
    return { kind: "denied" };
  }
  switch (verification.status) {
    case "blocked":
      return { kind: "denied" };
    case "verified": {
      if (
        verification.userId !== params.sessionUserId ||
        verification.syncEpoch !== epoch
      ) {
        return { kind: "denied" };
      }
      return { kind: "verified", spaceId: verification.spaceId };
    }
    case "idle":
      return { kind: "idle" };
    default: {
      const unhandled: never = verification;
      return unhandled;
    }
  }
}

export function resolveAuthorizedMobileSpaceId(
  params: AuthorizedMobileSpaceScopeParams,
): string | null {
  const precheck = resolveAuthorizedMobileSpacePrecheck(params);
  if (precheck.kind === "denied" || params.sessionUserId === null) {
    return null;
  }
  const sessionUserId = params.sessionUserId;
  const store = params.getStore();
  return store.readSnapshot(() => {
    if (!isTrustedOfflineCache(store, sessionUserId)) {
      return null;
    }
    const activeSpaceId = store.getActiveSpaceId();
    if (precheck.kind === "verified") {
      return activeSpaceId === precheck.spaceId ? precheck.spaceId : null;
    }
    return activeSpaceId;
  });
}

export function withAuthorizedMobileSpaceSnapshot<TUnauthorized, TAuthorized>(
  params: AuthorizedMobileSpaceScopeParams,
  onUnauthorized: () => TUnauthorized,
  onAuthorized: (store: LocalSpaceStore, spaceId: string) => TAuthorized,
): TUnauthorized | TAuthorized {
  const precheck = resolveAuthorizedMobileSpacePrecheck(params);
  if (precheck.kind === "denied") {
    return onUnauthorized();
  }
  const store = params.getStore();
  return store.readSnapshot(() => {
    const spaceId = resolveAuthorizedMobileSpaceId({
      ...params,
      getStore: () => store,
    });
    if (spaceId === null) {
      return onUnauthorized();
    }
    return onAuthorized(store, spaceId);
  });
}

type TriageSync =
  | { readonly state: "current"; readonly clientOpId: null }
  | { readonly state: "failed" | "sent" | "stale"; readonly clientOpId: string }
  | {
      readonly state: "pending";
      readonly clientOpId: string;
      readonly canCancel: boolean;
    };

export type ReaderTriage = TriageSync & {
  readonly spaceId: string;
  readonly documentId: string;
  readonly baseSyncSeq: number;
  readonly baseUpdatedAt: string;
  readonly readingStatus: string;
};

export function matchesDocumentTriage(
  doc: LocalDocumentRow | undefined,
  change: z.infer<typeof DocumentTriageSyncOpSchema>,
): boolean {
  return (
    (change.baseSyncSeq === undefined ||
      change.baseSyncSeq === doc?.sync_seq) &&
    (change.baseUpdatedAt === undefined ||
      change.baseUpdatedAt === doc?.updated_at)
  );
}

interface DocumentChange {
  readonly item: OutboxItem;
  readonly op:
    | z.infer<typeof DocumentTriageSyncOpSchema>
    | z.infer<typeof DocumentUpdateProgressSyncOpSchema>;
}

function documentOverlays(outbox: readonly OutboxItem[]) {
  const byId = new Map<string, DocumentChange[]>();
  for (const item of outbox) {
    if (
      item.kind !== "document.update_progress" &&
      item.kind !== "document.triage"
    ) {
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(item.payload_json);
    } catch {
      continue;
    }
    const schema =
      item.kind === "document.triage"
        ? DocumentTriageSyncOpSchema
        : DocumentUpdateProgressSyncOpSchema;
    const parsed = schema.safeParse(raw);
    if (!parsed.success) continue;
    const op = parsed.data;
    const changes = byId.get(op.documentId) ?? [];
    changes.push({ item, op });
    byId.set(op.documentId, changes);
  }
  return byId;
}

function projectDocument(
  raw: LocalDocumentRow,
  spaceId: string,
  changes: readonly DocumentChange[] = [],
): { readonly document: LocalDocumentRow; readonly triage: ReaderTriage } {
  let sync: TriageSync = { state: "current", clientOpId: null };
  let document = raw;
  for (const { item, op } of changes) {
    if (op.kind === "document.update_progress") {
      if (item.status === "queued") {
        document = {
          ...document,
          reading_progress: op.readingProgress,
          reading_progress_unit: op.readingProgressUnit ?? "scroll",
        };
      }
      continue;
    }
    const clientOpId = item.id;
    const matches = matchesDocumentTriage(raw, op);
    if (matches && item.status === "queued" && op.brainStatus !== undefined) {
      document = { ...document, brain_status: op.brainStatus };
    }
    if (op.readingStatus === undefined) continue;
    if (item.status === "failed") {
      sync = {
        state: item.error_reason?.startsWith("stale_base") ? "stale" : "failed",
        clientOpId,
      };
    } else if (!matches) {
      sync = { state: "stale", clientOpId };
    } else {
      document = { ...document, reading_status: op.readingStatus };
      sync =
        item.dispatched !== 0 || item.attempt_count !== 0
          ? { state: "sent", clientOpId }
          : {
              state: "pending",
              clientOpId,
              canCancel:
                raw.sync_seq > 0 &&
                op.baseSyncSeq === raw.sync_seq &&
                op.brainStatus === undefined &&
                op.baseUpdatedAt === raw.updated_at &&
                item.id === op.clientOpId &&
                item.client_op_id === op.clientOpId,
            };
    }
  }
  return {
    document,
    triage: {
      spaceId,
      documentId: raw.id,
      baseSyncSeq: raw.sync_seq,
      baseUpdatedAt: raw.updated_at,
      readingStatus: document.reading_status,
      ...sync,
    },
  };
}

export function readReaderTriage(
  store: LocalSpaceStore,
  spaceId: string,
  documentId: string,
) {
  const document = store.getDocumentById(documentId);
  if (document === null) return null;
  const changes = documentOverlays(store.listOutbox({ spaceId }));
  return projectDocument(document, spaceId, changes.get(documentId)).triage;
}

export function readVerifiedLibraryView(params: {
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
}): LibraryViewSnapshot {
  return withAuthorizedMobileSpaceSnapshot(
    params,
    () => ({ docs: [], failedItems: [] }),
    (store, spaceId) => {
      const changes = documentOverlays(store.listOutbox({ spaceId }));
      const docs = store
        .listDocuments()
        .map(
          (doc) => projectDocument(doc, spaceId, changes.get(doc.id)).document,
        );
      return {
        docs,
        failedItems: listFailedOutboxEntries(store, spaceId),
      };
    },
  );
}

export interface VerifiedOfflineCacheSnapshot {
  readonly authorized: boolean;
  readonly spaceId: string | null;
  readonly breakdown: CacheBreakdown;
  readonly snapshotCount: number;
  readonly mediaBytes: number;
  readonly evictedCount: number;
  readonly pinnedDocs: readonly LocalDocumentRow[];
}

export function readVerifiedOfflineCacheSnapshot(params: {
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
}): VerifiedOfflineCacheSnapshot {
  return withAuthorizedMobileSpaceSnapshot(
    params,
    () => ({
      authorized: false,
      spaceId: null,
      breakdown: {
        totalBytes: 0,
        pinnedBytes: 0,
        unpinnedBytes: 0,
        pinnedCount: 0,
        autoCachePaused: false,
        capBytes: DEFAULT_SNAPSHOT_CACHE_CAP_BYTES,
      },
      snapshotCount: 0,
      mediaBytes: 0,
      evictedCount: 0,
      pinnedDocs: [],
    }),
    (store, spaceId) => {
      const stats = store.getSnapshotCacheStats();
      const breakdown = store.getCacheBreakdown(spaceId);
      const pinnedDocs: LocalDocumentRow[] = [];
      for (const id of store.listPinnedOfflineDocumentIds(spaceId)) {
        const doc = store.getDocumentById(id);
        if (doc !== null) {
          pinnedDocs.push(doc);
        }
      }
      return {
        authorized: true,
        spaceId,
        breakdown,
        snapshotCount: stats.snapshotCount,
        mediaBytes: stats.mediaBytes,
        evictedCount: stats.evictedCount,
        pinnedDocs,
      };
    },
  );
}

export function readVerifiedSnapshotCacheAutoPause(params: {
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
}): boolean {
  return withAuthorizedMobileSpaceSnapshot(
    params,
    () => false,
    (store) => store.getSnapshotCacheStats().autoCachePaused,
  );
}

export function readVerifiedDocumentReaderView(params: {
  readonly documentId: string | null;
  readonly targetHighlightId?: string | null;
  readonly sessionUserId: string | null;
  readonly previousUserId?: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
}): VerifiedDocumentReaderView {
  const emptyView = (): VerifiedDocumentReaderView => ({
    authorized: false,
    spaceId: null,
    document: null,
    triage: null,
    snapshot: null,
    highlights: [],
    media: [],
    downloadState: "not_downloaded",
    autoCachePaused: false,
    targetHighlightDeleted: false,
  });
  if (params.documentId === null || params.documentId.length === 0) {
    return emptyView();
  }
  const documentId = params.documentId;
  return withAuthorizedMobileSpaceSnapshot(
    params,
    emptyView,
    (store, spaceId) => {
      const rawDocument = store.getDocumentById(documentId);
      const outbox = store.listOutbox({ spaceId });
      const projected =
        rawDocument === null
          ? null
          : projectDocument(
              rawDocument,
              spaceId,
              documentOverlays(outbox).get(documentId),
            );
      const document = projected?.document ?? null;
      const snapshot = store.getLatestSnapshot(documentId);
      const deletedProjectIds = new Set(store.listDeletedProjectIds(spaceId));
      const projectIdsByHighlight = new Map<string, Set<string>>();
      const addHighlightProject = (highlightId: string, projectId: string) => {
        if (deletedProjectIds.has(projectId)) return;
        const set = projectIdsByHighlight.get(highlightId) ?? new Set<string>();
        set.add(projectId);
        projectIdsByHighlight.set(highlightId, set);
      };
      const removeHighlightProject = (
        highlightId: string,
        projectId: string,
      ) => {
        projectIdsByHighlight.get(highlightId)?.delete(projectId);
      };
      for (const projectItem of store.listProjectItems()) {
        if (projectItem.highlight_id !== null) {
          addHighlightProject(projectItem.highlight_id, projectItem.project_id);
        }
      }
      const practice = highlightPracticeView(store, spaceId, outbox);
      const highlightsById = new Map<string, DocumentReaderHighlightRow>();
      for (const hl of store.listHighlights(documentId)) {
        highlightsById.set(hl.id, {
          id: hl.id,
          text: hl.text,
          note: hl.note,
          color: hl.color,
          location_start: hl.location_start,
          attributed_to: hl.attributed_to,
          attributed_locator: hl.attributed_locator,
          anchor_json: hl.anchor_json,
          sync_seq: hl.sync_seq,
          updated_at: hl.updated_at,
          is_local_draft: false,
          project_ids: [...(projectIdsByHighlight.get(hl.id) ?? [])],
        });
      }
      const pendingOrder: string[] = [];
      const deletedHighlightIds = new Set<string>();
      const readerProjectDeleteOverlaySchema = z.object({
        id: z.string().min(1),
      });
      const readerProjectItemsOverlaySchema = z.object({
        projectId: z.string().min(1),
        items: z.array(
          z.object({
            kind: z.string(),
            highlightId: z.string().min(1).optional(),
          }),
        ),
      });
      for (const outboxItem of outbox) {
        if (outboxItem.status !== "queued") continue;
        try {
          const raw: unknown = JSON.parse(outboxItem.payload_json);
          if (outboxItem.kind === "highlight.create") {
            const parsed = HighlightCreateSyncOpSchema.safeParse(raw);
            if (!parsed.success || parsed.data.documentId !== documentId) {
              continue;
            }
            const draftId = outboxItem.pending_highlight_id ?? outboxItem.id;
            pendingOrder.unshift(draftId);
            highlightsById.set(draftId, {
              id: draftId,
              text: parsed.data.text,
              note: parsed.data.note ?? null,
              color: parsed.data.color ?? null,
              location_start: parsed.data.locationStart ?? null,
              anchor_json:
                parsed.data.anchor !== undefined && parsed.data.anchor !== null
                  ? JSON.stringify(parsed.data.anchor)
                  : null,
              sync_seq: 0,
              updated_at: outboxItem.created_at,
              is_local_draft: true,
            });
          } else if (outboxItem.kind === "highlight.update") {
            const parsed = HighlightUpdateSyncOpSchema.safeParse(raw);
            if (!parsed.success) continue;
            const targetId = outboxItem.pending_highlight_id ?? parsed.data.id;
            const existing =
              highlightsById.get(parsed.data.id) ??
              highlightsById.get(targetId);
            if (existing !== undefined) {
              highlightsById.set(existing.id, {
                ...existing,
                ...(parsed.data.text !== undefined
                  ? { text: parsed.data.text }
                  : {}),
                ...(parsed.data.note !== undefined
                  ? { note: parsed.data.note }
                  : {}),
                ...(parsed.data.color !== undefined
                  ? { color: parsed.data.color }
                  : {}),
              });
            }
          } else if (outboxItem.kind === "highlight.delete") {
            const parsed = HighlightDeleteSyncOpSchema.safeParse(raw);
            if (parsed.success) {
              deletedHighlightIds.add(parsed.data.id);
            }
            if (outboxItem.pending_highlight_id !== null) {
              deletedHighlightIds.add(outboxItem.pending_highlight_id);
            }
          } else if (outboxItem.kind === "project.delete") {
            const parsed = readerProjectDeleteOverlaySchema.safeParse(raw);
            if (parsed.success) {
              deletedProjectIds.add(parsed.data.id);
              for (const projectSet of projectIdsByHighlight.values()) {
                projectSet.delete(parsed.data.id);
              }
            }
          } else if (outboxItem.kind === "project.items.add") {
            const parsed = readerProjectItemsOverlaySchema.safeParse(raw);
            if (parsed.success) {
              for (const subject of parsed.data.items) {
                if (
                  subject.kind === "highlight" &&
                  subject.highlightId !== undefined
                ) {
                  addHighlightProject(
                    subject.highlightId,
                    parsed.data.projectId,
                  );
                  if (outboxItem.pending_highlight_id !== null) {
                    addHighlightProject(
                      outboxItem.pending_highlight_id,
                      parsed.data.projectId,
                    );
                  }
                }
              }
            }
          } else if (outboxItem.kind === "project.items.remove") {
            const parsed = readerProjectItemsOverlaySchema.safeParse(raw);
            if (parsed.success) {
              for (const subject of parsed.data.items) {
                if (
                  subject.kind === "highlight" &&
                  subject.highlightId !== undefined
                ) {
                  removeHighlightProject(
                    subject.highlightId,
                    parsed.data.projectId,
                  );
                  if (outboxItem.pending_highlight_id !== null) {
                    removeHighlightProject(
                      outboxItem.pending_highlight_id,
                      parsed.data.projectId,
                    );
                  }
                }
              }
            }
          }
        } catch {}
      }
      const seenPending = new Set<string>();
      const highlights: DocumentReaderHighlightRow[] = [];
      for (const draftId of pendingOrder) {
        if (seenPending.has(draftId) || deletedHighlightIds.has(draftId)) {
          continue;
        }
        seenPending.add(draftId);
        const row = highlightsById.get(draftId);
        if (row !== undefined) {
          highlights.push({
            ...row,
            ...practice(row.id),
            project_ids: [...(projectIdsByHighlight.get(row.id) ?? [])].filter(
              (projectId) => !deletedProjectIds.has(projectId),
            ),
          });
        }
      }
      for (const [id, row] of highlightsById) {
        if (seenPending.has(id) || deletedHighlightIds.has(id)) {
          continue;
        }
        highlights.push({
          ...row,
          ...practice(row.id),
          project_ids: [...(projectIdsByHighlight.get(row.id) ?? [])].filter(
            (projectId) => !deletedProjectIds.has(projectId),
          ),
        });
      }
      const media = store.listDocumentMedia(documentId);
      const downloadState =
        document?.download_state ?? store.getDocumentDownloadState(documentId);
      const autoCachePaused = store.getSnapshotCacheStats().autoCachePaused;
      const rawTargetHighlightId = params.targetHighlightId ?? null;
      const targetHighlightId =
        rawTargetHighlightId !== null && rawTargetHighlightId.length > 0
          ? (store.resolveCreatedHighlightId(spaceId, rawTargetHighlightId) ??
            rawTargetHighlightId)
          : null;
      const targetHighlightPresence =
        targetHighlightId !== null && targetHighlightId.length > 0
          ? store.getHighlightDocumentPresence(
              targetHighlightId,
              documentId,
              spaceId,
            )
          : "unknown";
      const targetHighlightDeleted =
        targetHighlightId !== null &&
        targetHighlightId.length > 0 &&
        (deletedHighlightIds.has(targetHighlightId) ||
          (rawTargetHighlightId !== null &&
            deletedHighlightIds.has(rawTargetHighlightId)) ||
          (!highlights.some((hl) => hl.id === targetHighlightId) &&
            (targetHighlightPresence === "deleted" ||
              targetHighlightPresence === "detached")));
      return {
        authorized: true,
        spaceId,
        document,
        triage: projected?.triage ?? null,
        snapshot,
        highlights,
        media,
        downloadState,
        autoCachePaused,
        targetHighlightDeleted,
      };
    },
  );
}

export async function refreshLibraryView(params: {
  readonly sessionUserId: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly sync: () => Promise<ActiveMobileSpaceSyncOutcome>;
  readonly getCurrentSessionUserId?: () =>
    Promise<string | null> | string | null;
}): Promise<LibraryRefreshOutcome> {
  if (params.sessionUserId === null) {
    return { docs: [], failedItems: [], syncError: null, verified: false };
  }
  const startEpoch = getMobileSyncEpoch();
  let expectedEpoch = startEpoch;
  const refreshToken = ++latestRefreshToken;
  const isStaleRefresh = async (): Promise<boolean> => {
    if (
      isMobileSyncInvalidated(expectedEpoch) ||
      refreshToken !== latestRefreshToken
    ) {
      return true;
    }
    const trackedUserId = getActiveMobileSessionUserId();
    if (trackedUserId !== undefined && trackedUserId !== params.sessionUserId) {
      return true;
    }
    if (params.getCurrentSessionUserId !== undefined) {
      const currentUserId = await params.getCurrentSessionUserId();
      if (
        isMobileSyncInvalidated(expectedEpoch) ||
        refreshToken !== latestRefreshToken
      ) {
        return true;
      }
      const nextTrackedUserId = getActiveMobileSessionUserId();
      if (
        nextTrackedUserId !== undefined &&
        nextTrackedUserId !== params.sessionUserId
      ) {
        return true;
      }
      if (currentUserId !== params.sessionUserId) {
        return true;
      }
    }
    return false;
  };
  let outcome: ActiveMobileSpaceSyncOutcome;
  try {
    outcome = await params.sync();
  } catch (err) {
    if (await isStaleRefresh()) {
      return { docs: [], failedItems: [], syncError: null, verified: false };
    }
    const syncError = err instanceof Error ? err.message : "Sync failed";
    return withAuthorizedMobileSpaceSnapshot(
      {
        sessionUserId: params.sessionUserId,
        getStore: params.getStore,
        currentSyncEpoch: expectedEpoch,
      },
      () => ({
        docs: [],
        failedItems: [],
        syncError,
        verified: false,
      }),
      (store, trustedSpaceId) => ({
        docs: store.listDocuments(),
        failedItems: listFailedOutboxEntries(store, trustedSpaceId),
        syncError,
        verified: true,
      }),
    );
  }
  const outcomeEpoch =
    getMobileSyncResultEpoch(outcome) ??
    (outcome.ok ? getMobileSyncResultEpoch(outcome.result) : undefined);
  if (outcomeEpoch !== undefined) {
    expectedEpoch = outcomeEpoch;
  }
  if (!outcome.ok) {
    switch (outcome.reason) {
      case "pending_space_switch_confirmation":
        if (
          refreshToken !== latestRefreshToken ||
          (verificationState.status === "blocked" &&
            verificationState.reason === "wiped")
        ) {
          return {
            docs: [],
            failedItems: [],
            syncError: null,
            verified: false,
          };
        }
        params.getStore().clearVerifiedUserId();
        markMobileSpaceBlocked("switch_cancelled");
        return {
          docs: [],
          failedItems: [],
          syncError: `Space switch cancelled. Pull to refresh to confirm wiping ${String(outcome.pendingCount)} pending change(s).`,
          verified: false,
        };
      case "signed_out":
      case "cancelled":
        return { docs: [], failedItems: [], syncError: null, verified: false };
      default: {
        const unhandled: never = outcome;
        return unhandled;
      }
    }
  }
  if (await isStaleRefresh()) {
    return { docs: [], failedItems: [], syncError: null, verified: false };
  }
  const result = outcome.result;
  if (
    result.cancelled === true ||
    (result.userId !== undefined && result.userId !== params.sessionUserId)
  ) {
    return { docs: [], failedItems: [], syncError: null, verified: false };
  }
  if (result.requiresSignIn) {
    revokeVerifiedSpaceOwner(params.getStore(), params.sessionUserId);
    if (getMobileSyncResultEpoch(result) === undefined) {
      invalidateMobileSyncForAuth();
    } else {
      markMobileSpaceBlocked("auth_required");
    }
    return {
      docs: [],
      failedItems: [],
      syncError: "Sign in to sync your Space.",
      verified: false,
    };
  }
  const store = params.getStore();
  const activeSpaceId = store.getActiveSpaceId();
  const existingOwner = store.getVerifiedUserId();
  if (existingOwner !== null && existingOwner !== params.sessionUserId) {
    return { docs: [], failedItems: [], syncError: null, verified: false };
  }
  if (await isStaleRefresh()) {
    return { docs: [], failedItems: [], syncError: null, verified: false };
  }
  const spaceId = result.spaceId ?? activeSpaceId;
  if (
    spaceId === null ||
    spaceId.length === 0 ||
    activeSpaceId === null ||
    activeSpaceId !== spaceId
  ) {
    revokeVerifiedSpaceOwner(store, params.sessionUserId);
    markMobileSpaceBlocked("lookup_failed");
    return {
      docs: [],
      failedItems: [],
      syncError: "Could not verify active Space.",
      verified: false,
    };
  }
  const verified = markMobileSpaceVerified({
    userId: params.sessionUserId,
    spaceId,
    syncEpoch: expectedEpoch,
    store,
  });
  if (!verified) {
    return { docs: [], failedItems: [], syncError: null, verified: false };
  }
  const snapshot = readVerifiedLibraryView({
    sessionUserId: params.sessionUserId,
    getStore: () => store,
  });
  return {
    docs: snapshot.docs,
    failedItems: snapshot.failedItems,
    syncError: null,
    verified: true,
  };
}

export interface ActiveMobileSpaceSession {
  readonly access_token: string;
  readonly user: {
    readonly id: string;
  };
}

export interface ExecuteActiveMobileSpaceSyncDependencies {
  readonly getSession: () => Promise<ActiveMobileSpaceSession | null>;
  readonly getStore: () => LocalSpaceStore;
  readonly getOpenStore: () => LocalSpaceStore | null;
  readonly apiBaseUrl: string;
  readonly switchSpace: ActiveMobileSpaceSyncDependencies["switchSpace"];
  readonly updateWidget: ActiveMobileSpaceSyncDependencies["updateWidget"];
  readonly resetWidget?: () => Promise<void> | void;
  readonly appGroupBackend?: AppGroupFileBackend | null;
  readonly hydratePinnedDocumentMedia?: ActiveMobileSpaceSyncDependencies["hydratePinnedDocumentMedia"];
  readonly fetchFn?: SyncFetch;
  readonly nowIso?: string;
}

export async function executeActiveMobileSpaceSync(
  deps: ExecuteActiveMobileSpaceSyncDependencies,
  options?: ActiveMobileSpaceSyncOptions,
): Promise<ActiveMobileSpaceSyncOutcome> {
  const startEpoch = getMobileSyncEpoch();
  if (isMobileSyncInvalidated(startEpoch)) {
    return { ok: false, reason: "cancelled" };
  }
  const session = await deps.getSession();
  if (isMobileSyncInvalidated(startEpoch)) {
    return { ok: false, reason: "cancelled" };
  }
  const userId = session?.user.id ?? null;
  if (
    options?.expectedUserId !== undefined &&
    userId !== options.expectedUserId
  ) {
    return { ok: false, reason: "cancelled" };
  }
  const authToken = session?.access_token ?? "";
  if (authToken.length === 0) {
    return { ok: false, reason: "signed_out" };
  }
  const activeEpoch = syncMobileSessionUser(userId);
  const outcome = await runActiveMobileSpaceSync({
    getAccessToken: async () => authToken,
    getStore: deps.getStore,
    apiBaseUrl: deps.apiBaseUrl,
    syncEpoch: activeEpoch,
    ...(userId !== null ? { userId } : {}),
    getCurrentSessionUserId: async () =>
      (await deps.getSession())?.user.id ?? null,
    ...(options?.confirmPendingChanges !== undefined
      ? { confirmPendingChanges: options.confirmPendingChanges }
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
    switchSpace: deps.switchSpace,
    updateWidget: deps.updateWidget,
  });
  const effectiveEpoch =
    getMobileSyncResultEpoch(outcome) ??
    (outcome.ok ? getMobileSyncResultEpoch(outcome.result) : undefined) ??
    activeEpoch;
  if (isMobileSyncInvalidated(effectiveEpoch)) {
    return { ok: false, reason: "cancelled" };
  }
  if (!outcome.ok) {
    if (outcome.reason === "pending_space_switch_confirmation") {
      deps.getOpenStore()?.clearVerifiedUserId();
      markMobileSpaceBlocked("switch_cancelled");
      recordMobileSyncResultEpoch(outcome, effectiveEpoch);
    }
    return outcome;
  }
  const currentSession = await deps.getSession();
  if (
    isMobileSyncInvalidated(effectiveEpoch) ||
    (currentSession?.user.id ?? null) !== userId
  ) {
    return { ok: false, reason: "cancelled" };
  }
  if (outcome.result.requiresSignIn) {
    const openStore = deps.getOpenStore();
    if (
      openStore !== null &&
      userId !== null &&
      openStore.getVerifiedUserId() === userId
    ) {
      openStore.clearVerifiedUserId();
    }
    markMobileSpaceBlocked("auth_required");
    recordMobileSyncResultEpoch(outcome, effectiveEpoch);
    return outcome;
  }
  if (userId !== null && outcome.result.spaceId !== undefined) {
    const store = deps.getStore();
    if (
      !isMobileSyncInvalidated(effectiveEpoch) &&
      store.getActiveSpaceId() === outcome.result.spaceId
    ) {
      markMobileSpaceVerified({
        userId,
        spaceId: outcome.result.spaceId,
        syncEpoch: effectiveEpoch,
        store,
      });
    }
  }
  recordMobileSyncResultEpoch(outcome, effectiveEpoch);
  return outcome;
}

export function readAuthorizedRecallCards(params: {
  readonly sessionUserId: string | null;
  readonly previousUserId?: string | null;
  readonly getStore: () => LocalSpaceStore;
  readonly nowIso?: string;
  readonly limit?: number;
  readonly verification?: MobileSpaceVerificationState;
  readonly currentSyncEpoch?: number;
}): readonly RecallDueCardRow[] {
  return withAuthorizedMobileSpaceSnapshot(
    params,
    () => [],
    (store) =>
      store.listDueRecallCards(
        params.nowIso ?? new Date().toISOString(),
        params.limit ?? 15,
      ),
  );
}

export type ReadingIntent = {
  readonly controller: ReturnType<typeof createMobileSearchController>;
  readonly request: MobileSearchRequest;
} & (
  | { readonly kind: "search" }
  | {
      readonly kind: "searchMore";
      readonly next: NonNullable<MobileSearchPage["next"]>;
    }
);

export interface ReadingChange {
  readonly kind: "search";
  readonly page: MobileSearchPage;
}

export type ReadingError =
  | {
      readonly kind: "Unauthorized";
      readonly reason: "unauthorized" | "forbidden";
    }
  | { readonly kind: "InvalidInput"; readonly reason: "invalid_input" }
  | {
      readonly kind: "Unavailable";
      readonly reason: Exclude<
        MobileSearchError,
        "unauthorized" | "forbidden" | "invalid_input"
      >;
    };

export async function resolveReading(
  intent: ReadingIntent,
): Promise<Result<ReadingChange, ReadingError>> {
  const result = await intent.controller.search(
    intent.request,
    intent.kind === "searchMore" ? intent.next : undefined,
  );
  if (result.ok)
    return { ok: true, value: { kind: "search", page: result.value } };
  const reason = result.error;
  if (reason === "unauthorized" || reason === "forbidden")
    return { ok: false, error: { kind: "Unauthorized", reason } };
  if (reason === "invalid_input")
    return { ok: false, error: { kind: "InvalidInput", reason } };
  return { ok: false, error: { kind: "Unavailable", reason } };
}

export interface MobileSpaceView {
  readonly spaceId: string | null;
  readonly searchPage: MobileSearchPage | null;
  readonly pinnedDocumentIds: readonly string[];
  readonly cacheBreakdown: CacheBreakdown | null;
  readonly evictedCount?: number | undefined;
  readonly offlineReady?: boolean | undefined;
}

export type ApplyReadingChange =
  | ReadingChange
  | {
      readonly kind: "pin_offline";
      readonly documentId: string;
      readonly sessionUserId: string;
      readonly getStore: () => LocalSpaceStore;
      readonly fileBackend: MobileMediaFileBackend;
      readonly apiBaseUrl?: string | undefined;
      readonly authToken?: string | undefined;
      readonly fetchFn?: SyncFetch | undefined;
      readonly getCurrentSessionUserId?:
        (() => Promise<string | null> | string | null) | undefined;
      readonly signal?: AbortSignal | undefined;
      readonly nowIso?: string | undefined;
    }
  | {
      readonly kind: "unpin_offline";
      readonly documentId: string;
      readonly sessionUserId: string;
      readonly getStore: () => LocalSpaceStore;
      readonly fileBackend: MobileMediaFileBackend;
      readonly nowIso?: string | undefined;
    }
  | {
      readonly kind: "clear_unpinned_cache";
      readonly sessionUserId: string;
      readonly getStore: () => LocalSpaceStore;
      readonly fileBackend: MobileMediaFileBackend;
    }
  | {
      readonly kind: "wipe_local";
      readonly wipeParams: MobileLocalWipeParams;
    }
  | {
      readonly kind: "sync_push";
      readonly run: () => Promise<ActiveMobileSpaceSyncOutcome>;
      readonly getStore: () => LocalSpaceStore;
      readonly sessionUserId: string | null;
    };

export type ApplyReadingError =
  | { readonly kind: "Conflict"; readonly reason: string }
  | { readonly kind: "StorageError"; readonly reason: string }
  | { readonly kind: "TransportError"; readonly reason: string };

export async function applyReading(
  change: ApplyReadingChange,
): Promise<Result<MobileSpaceView, ApplyReadingError>> {
  switch (change.kind) {
    case "search":
      return {
        ok: true,
        value: {
          spaceId: null,
          searchPage: change.page,
          pinnedDocumentIds: [],
          cacheBreakdown: null,
        },
      };
    case "pin_offline": {
      const store = change.getStore();
      const spaceId = resolveAuthorizedMobileSpaceId({
        sessionUserId: change.sessionUserId,
        getStore: () => store,
      });
      if (spaceId === null) {
        return {
          ok: false,
          error: { kind: "Conflict", reason: "Active Space is not verified." },
        };
      }
      const canFetchOnline =
        change.apiBaseUrl !== undefined &&
        change.apiBaseUrl.trim().length > 0 &&
        change.authToken !== undefined &&
        change.authToken.trim().length > 0;
      const initialSnapshot = store.getLatestSnapshot(change.documentId);
      const releasePinIntent = acquireDocumentPinIntent(change.documentId);
      try {
        if (initialSnapshot === null && canFetchOnline) {
          try {
            const fetched = await ensureDocumentSnapshot({
              getStore: () => store,
              documentId: change.documentId,
              apiBaseUrl: change.apiBaseUrl ?? "",
              authToken: change.authToken ?? "",
              sessionUserId: change.sessionUserId,
              ...(change.getCurrentSessionUserId !== undefined
                ? { getCurrentSessionUserId: change.getCurrentSessionUserId }
                : {}),
              authorizeSpace: () =>
                resolveAuthorizedMobileSpaceId({
                  sessionUserId: change.sessionUserId,
                  getStore: () => store,
                }),
              ...(change.fetchFn !== undefined
                ? { fetchFn: change.fetchFn }
                : {}),
              ...(change.signal !== undefined ? { signal: change.signal } : {}),
              ...(change.nowIso !== undefined ? { nowIso: change.nowIso } : {}),
            });
            if (fetched.kind === "cancelled") {
              return {
                ok: false,
                error: {
                  kind: "Conflict",
                  reason: "Pin download was cancelled.",
                },
              };
            }
          } catch {
            if (change.signal?.aborted) {
              return {
                ok: false,
                error: {
                  kind: "Conflict",
                  reason: "Pin download was cancelled.",
                },
              };
            }
          }
        }
        const isSameSnapshot = (
          a: ReturnType<LocalSpaceStore["getLatestSnapshot"]>,
          b: ReturnType<LocalSpaceStore["getLatestSnapshot"]>,
        ): boolean =>
          a === null
            ? b === null
            : b !== null &&
              a.id === b.id &&
              a.markdown_content === b.markdown_content;

        let fetchedSnapshot: ReturnType<LocalSpaceStore["getLatestSnapshot"]> =
          null;
        let committedPin = false;
        for (let pass = 0; pass < 8; pass += 1) {
          const currentSnapshot = store.getLatestSnapshot(change.documentId);
          const currentMediaSlots =
            currentSnapshot !== null
              ? projectMarkdownToReaderText(currentSnapshot.markdown_content)
                  .media
              : [];
          if (
            canFetchOnline &&
            currentSnapshot !== null &&
            currentMediaSlots.length > 0 &&
            !isSameSnapshot(currentSnapshot, fetchedSnapshot)
          ) {
            try {
              const mediaResult = await ensureDocumentMediaCached({
                apiBaseUrl: change.apiBaseUrl ?? "",
                authToken: change.authToken ?? "",
                sessionUserId: change.sessionUserId,
                spaceId,
                documentId: change.documentId,
                mediaSlots: currentMediaSlots,
                getStore: () => store,
                fileBackend: change.fileBackend,
                ...(change.fetchFn !== undefined
                  ? { fetchFn: change.fetchFn }
                  : {}),
                ...(change.getCurrentSessionUserId !== undefined
                  ? { getCurrentSessionUserId: change.getCurrentSessionUserId }
                  : {}),
                ...(change.signal !== undefined
                  ? { signal: change.signal }
                  : {}),
                ...(change.nowIso !== undefined
                  ? { nowIso: change.nowIso }
                  : {}),
              });
              if (mediaResult.kind === "cancelled") {
                return {
                  ok: false,
                  error: {
                    kind: "Conflict",
                    reason: "Pin media download was cancelled.",
                  },
                };
              }
            } catch {
              if (change.signal?.aborted) {
                return {
                  ok: false,
                  error: {
                    kind: "Conflict",
                    reason: "Pin media download was cancelled.",
                  },
                };
              }
            }
            fetchedSnapshot = currentSnapshot;
          }
          const migrated = await migratePinnedDocumentMedia({
            documentId: change.documentId,
            sessionUserId: change.sessionUserId,
            spaceId,
            getStore: () => store,
            fileBackend: change.fileBackend,
            ...(change.signal !== undefined ? { signal: change.signal } : {}),
            ...(change.nowIso !== undefined ? { nowIso: change.nowIso } : {}),
          });
          switch (migrated.kind) {
            case "ok":
              break;
            case "storage_error":
              return {
                ok: false,
                error: { kind: "StorageError", reason: migrated.reason },
              };
            case "cancelled":
              return {
                ok: false,
                error: {
                  kind: "Conflict",
                  reason: "Pin migration was cancelled.",
                },
              };
            default: {
              const unhandled: never = migrated;
              return unhandled;
            }
          }
          const postMigrateSnapshot = store.getLatestSnapshot(
            change.documentId,
          );
          if (
            canFetchOnline &&
            pass < 7 &&
            !isSameSnapshot(postMigrateSnapshot, currentSnapshot)
          ) {
            continue;
          }
          if (
            store.pinDocumentOfflineIfMediaDurable(
              change.documentId,
              spaceId,
              change.nowIso,
            )
          ) {
            const postCommitSnapshot = store.getLatestSnapshot(
              change.documentId,
            );
            if (
              canFetchOnline &&
              pass < 7 &&
              !isSameSnapshot(postCommitSnapshot, currentSnapshot)
            ) {
              continue;
            }
            committedPin = true;
            break;
          }
          if (store.getDocumentById(change.documentId) === null) {
            return {
              ok: false,
              error: {
                kind: "Conflict",
                reason: "Document is no longer available in this Space.",
              },
            };
          }
        }
        if (!committedPin) {
          return {
            ok: false,
            error: {
              kind: "Conflict",
              reason: "Concurrent media updates prevented durable pin commit.",
            },
          };
        }
        const finalSnapshot = store.getLatestSnapshot(change.documentId);
        const finalMediaSlots =
          finalSnapshot !== null
            ? projectMarkdownToReaderText(finalSnapshot.markdown_content).media
            : [];
        const uniqueSlotMediaIds: string[] = [];
        const seenSlotMediaIds = new Set<string>();
        for (const slot of finalMediaSlots) {
          const id = slot.mediaId.toLowerCase();
          if (seenSlotMediaIds.has(id)) continue;
          seenSlotMediaIds.add(id);
          uniqueSlotMediaIds.push(id);
        }
        const verifiedMediaRows = new Map<
          string,
          {
            readonly localPath: string;
            readonly revision: number;
            readonly mimeType: string;
            readonly byteSize: number;
          }
        >();
        const maxVerifyPasses = Math.max(6, uniqueSlotMediaIds.length + 2);
        for (
          let verifyPass = 0;
          finalSnapshot !== null && verifyPass < maxVerifyPasses;
          verifyPass += 1
        ) {
          const liveSnapshot = store.getLatestSnapshot(change.documentId);
          if (
            !isSameSnapshot(liveSnapshot, finalSnapshot) ||
            !store.isDocumentPinnedOffline(change.documentId)
          ) {
            break;
          }
          if (uniqueSlotMediaIds.length === 0) {
            break;
          }
          const liveMediaById = new Map(
            store
              .listDocumentMedia(change.documentId)
              .map((row) => [row.media_id.toLowerCase(), row] as const),
          );
          const toVerify: {
            readonly id: string;
            readonly localPath: string;
            readonly mimeType: string;
            readonly byteSize: number;
            readonly revision: number;
          }[] = [];
          let missingOrInvalidRow = false;
          for (const id of uniqueSlotMediaIds) {
            const liveRow = liveMediaById.get(id);
            if (
              liveRow === undefined ||
              liveRow.evicted_at !== null ||
              liveRow.local_path === null ||
              liveRow.storage_root !== "document"
            ) {
              verifiedMediaRows.delete(id);
              missingOrInvalidRow = true;
              break;
            }
            const prior = verifiedMediaRows.get(id);
            if (
              prior === undefined ||
              prior.localPath !== liveRow.local_path ||
              prior.revision !== liveRow.revision ||
              prior.mimeType !== liveRow.mime_type ||
              prior.byteSize !== liveRow.byte_size
            ) {
              toVerify.push({
                id,
                localPath: liveRow.local_path,
                mimeType: liveRow.mime_type,
                byteSize: liveRow.byte_size,
                revision: liveRow.revision,
              });
            }
          }
          if (missingOrInvalidRow || toVerify.length === 0) {
            break;
          }
          let allFilesValid = true;
          let recheckNextPass = false;
          for (const entry of toVerify) {
            const ok = await isVerifiedLocalMediaFile({
              fileBackend: change.fileBackend,
              localPath: entry.localPath,
              mimeType: entry.mimeType,
              byteSize: entry.byteSize,
            });
            if (!ok) {
              verifiedMediaRows.delete(entry.id);
              const currentRow = store
                .listDocumentMedia(change.documentId)
                .find((row) => row.media_id.toLowerCase() === entry.id);
              if (
                currentRow !== undefined &&
                currentRow.evicted_at === null &&
                currentRow.local_path !== null &&
                currentRow.storage_root === "document" &&
                (currentRow.local_path !== entry.localPath ||
                  currentRow.revision !== entry.revision ||
                  currentRow.mime_type !== entry.mimeType ||
                  currentRow.byte_size !== entry.byteSize)
              ) {
                recheckNextPass = true;
                continue;
              }
              allFilesValid = false;
              break;
            }
            verifiedMediaRows.set(entry.id, {
              localPath: entry.localPath,
              revision: entry.revision,
              mimeType: entry.mimeType,
              byteSize: entry.byteSize,
            });
          }
          if (!allFilesValid) {
            break;
          }
          if (recheckNextPass) {
            continue;
          }
        }
        notifyMobileSpaceViewChange();
        const summary = store.readSnapshot(() => {
          const pinnedDocumentIds = store.listPinnedOfflineDocumentIds(spaceId);
          const cacheBreakdown = store.getCacheBreakdown(spaceId);
          let snapshotOfflineReady = false;
          if (
            finalSnapshot !== null &&
            store.getActiveSpaceId() === spaceId &&
            pinnedDocumentIds.includes(change.documentId) &&
            store.getDocumentById(change.documentId) !== null
          ) {
            const liveSnapshot = store.getLatestSnapshot(change.documentId);
            if (isSameSnapshot(liveSnapshot, finalSnapshot)) {
              if (uniqueSlotMediaIds.length === 0) {
                snapshotOfflineReady = true;
              } else {
                const liveMediaById = new Map(
                  store
                    .listDocumentMedia(change.documentId)
                    .map((row) => [row.media_id.toLowerCase(), row] as const),
                );
                snapshotOfflineReady = uniqueSlotMediaIds.every((id) => {
                  const liveRow = liveMediaById.get(id);
                  const verified = verifiedMediaRows.get(id);
                  return (
                    liveRow !== undefined &&
                    verified !== undefined &&
                    liveRow.evicted_at === null &&
                    liveRow.local_path === verified.localPath &&
                    liveRow.revision === verified.revision &&
                    liveRow.mime_type === verified.mimeType &&
                    liveRow.byte_size === verified.byteSize &&
                    liveRow.storage_root === "document"
                  );
                });
              }
            }
          }
          return {
            pinnedDocumentIds,
            cacheBreakdown,
            offlineReady: snapshotOfflineReady,
          };
        });
        return {
          ok: true,
          value: {
            spaceId,
            searchPage: null,
            pinnedDocumentIds: summary.pinnedDocumentIds,
            cacheBreakdown: summary.cacheBreakdown,
            offlineReady: summary.offlineReady,
          },
        };
      } finally {
        releasePinIntent();
      }
    }
    case "unpin_offline": {
      const store = change.getStore();
      const spaceId = resolveAuthorizedMobileSpaceId({
        sessionUserId: change.sessionUserId,
        getStore: () => store,
      });
      if (spaceId === null) {
        return {
          ok: false,
          error: { kind: "Conflict", reason: "Active Space is not verified." },
        };
      }
      store.unpinDocumentOffline(change.documentId, change.nowIso);
      await drainPendingMediaDeletes(store, change.fileBackend);
      notifyMobileSpaceViewChange();
      const summary = store.readSnapshot(() => ({
        pinnedDocumentIds: store.listPinnedOfflineDocumentIds(spaceId),
        cacheBreakdown: store.getCacheBreakdown(spaceId),
      }));
      return {
        ok: true,
        value: {
          spaceId,
          searchPage: null,
          pinnedDocumentIds: summary.pinnedDocumentIds,
          cacheBreakdown: summary.cacheBreakdown,
        },
      };
    }
    case "clear_unpinned_cache": {
      const store = change.getStore();
      const spaceId = resolveAuthorizedMobileSpaceId({
        sessionUserId: change.sessionUserId,
        getStore: () => store,
      });
      if (spaceId === null) {
        return {
          ok: false,
          error: { kind: "Conflict", reason: "Active Space is not verified." },
        };
      }
      const report = store.evictSnapshotsToCap({ maxBytes: 1 });
      store.evictSnapshotsToCap();
      await drainPendingMediaDeletes(store, change.fileBackend);
      notifyMobileSpaceViewChange();
      const summary = store.readSnapshot(() => ({
        pinnedDocumentIds: store.listPinnedOfflineDocumentIds(spaceId),
        cacheBreakdown: store.getCacheBreakdown(spaceId),
      }));
      return {
        ok: true,
        value: {
          spaceId,
          searchPage: null,
          pinnedDocumentIds: summary.pinnedDocumentIds,
          cacheBreakdown: summary.cacheBreakdown,
          evictedCount: report.evictedDocumentIds.length,
        },
      };
    }
    case "wipe_local": {
      try {
        await performMobileLocalWipe(change.wipeParams);
      } catch (error) {
        return {
          ok: false,
          error: {
            kind: "StorageError",
            reason:
              error instanceof Error
                ? error.message
                : "Failed to wipe local storage.",
          },
        };
      }
      notifyMobileSpaceViewChange();
      return {
        ok: true,
        value: {
          spaceId: null,
          searchPage: null,
          pinnedDocumentIds: [],
          cacheBreakdown: null,
        },
      };
    }
    case "sync_push": {
      try {
        const outcome = await change.run();
        if (!outcome.ok) {
          switch (outcome.reason) {
            case "pending_space_switch_confirmation":
              return {
                ok: false,
                error: {
                  kind: "Conflict",
                  reason: "Space switch requires confirmation.",
                },
              };
            case "signed_out":
            case "cancelled":
              return {
                ok: false,
                error: {
                  kind: "Conflict",
                  reason: `Sync ended: ${outcome.reason}.`,
                },
              };
            default: {
              const unhandled: never = outcome;
              return unhandled;
            }
          }
        }
        const view = withAuthorizedMobileSpaceSnapshot(
          {
            sessionUserId: change.sessionUserId,
            getStore: change.getStore,
          },
          () => ({
            spaceId: null,
            searchPage: null,
            pinnedDocumentIds: [],
            cacheBreakdown: null,
          }),
          (store, spaceId) => ({
            spaceId,
            searchPage: null,
            pinnedDocumentIds: store.listPinnedOfflineDocumentIds(spaceId),
            cacheBreakdown: store.getCacheBreakdown(spaceId),
          }),
        );
        return {
          ok: true,
          value: view,
        };
      } catch (error) {
        return {
          ok: false,
          error: {
            kind: "TransportError",
            reason:
              error instanceof Error ? error.message : "Sync request failed.",
          },
        };
      }
    }
    default: {
      const unhandled: never = change;
      return unhandled;
    }
  }
}
