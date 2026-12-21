import {
  CLIENT_OP_ID_MAX_LENGTH,
  fromSubjectColumns,
  HighlightDeleteSyncOpSchema,
  type ItemSubject,
  NoteUpsertSyncOpSchema,
  ReadingProgressUnitSchema,
  type RemovalAction,
  RemovalConfirmSyncOpSchema,
  type RemovalRevision,
  resolveProjectHighlights,
  SYNC_PUSH_OP_KINDS,
  type SyncPushOpInput,
} from "@almetia/schemas";
import { z } from "zod";
import type { SqliteDriver, SqliteParam } from "./expo-driver";
import {
  pruneAppliedRemovals,
  readRemovalOverlay,
  readRemovalRevisions,
  removalSchema,
  removalTarget,
  saveRemovalEffects,
} from "./removals";
import {
  type DocumentDownloadState,
  DocumentDownloadStateSchema,
  LOCAL_SQLITE_INDEXES_DDL,
  LOCAL_SQLITE_TABLES_DDL,
  type LocalDocumentMediaRow,
  LocalDocumentMediaRowSchema,
  type LocalPendingMediaDeleteRow,
  LocalPendingMediaDeleteRowSchema,
  type MediaStorageRoot,
  type OutboxStatus,
  OutboxStatusSchema,
  type SyncCursor,
  type SyncDeltaPayload,
  SyncDeltaPayloadSchema,
  SyncSnapshotSchema,
  type UpdateDocumentMediaPathInput,
  UpdateDocumentMediaPathInputSchema,
  UpsertDocumentMediaCacheInputSchema,
} from "./schema";
import {
  buildSafeLocalSearchSnippet,
  type LocalLibrarySearchHit,
  type LocalLibrarySearchParams,
  matchLocalSearchTexts,
  refreshSearchIndexInTx,
  searchLocalLibrary,
} from "./search-index";

export * from "./search-index";
export type { DocumentDownloadState, SyncCursor };

export const DEFAULT_SNAPSHOT_CACHE_CAP_BYTES = 500 * 1024 * 1024;
export const DEDUPLICATED_HIGHLIGHT_PROTECTED_PREFIX =
  "deduplicated_highlight_protected";
export const DEDUPLICATED_HIGHLIGHT_PROTECTED_REASON =
  "deduplicated_highlight_protected: Existing server highlight matched this capture; queued delete was blocked";
const DEDUPLICATED_DELETE_PROTECTED_META_PREFIX = "dedup_protected_delete_op:";

export function deduplicatedProtectedReasonForOp(kind: OutboxKind): string {
  if (kind === "project.items.remove") {
    return `${DEDUPLICATED_HIGHLIGHT_PROTECTED_PREFIX}: Existing server highlight matched this capture; queued project removal was blocked`;
  }
  if (kind === "learning.enrolment.set") {
    return `${DEDUPLICATED_HIGHLIGHT_PROTECTED_PREFIX}: Existing server highlight matched this capture; queued Daily Review pause was blocked`;
  }
  return DEDUPLICATED_HIGHLIGHT_PROTECTED_REASON;
}

const EnrolmentStatusPayloadSchema = z.object({
  status: z.string().optional(),
});

function isDeduplicatedProtectedDependentOp(
  kind: OutboxKind,
  payloadJson: string,
): boolean {
  if (kind === "highlight.delete" || kind === "project.items.remove") {
    return true;
  }
  if (kind === "learning.enrolment.set") {
    try {
      const parsed = EnrolmentStatusPayloadSchema.safeParse(
        JSON.parse(payloadJson),
      );
      return parsed.success && parsed.data.status === "paused";
    } catch {
      return false;
    }
  }
  return false;
}

const utf8Encoder = new TextEncoder();

export function computeUtf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export interface LocalSpaceStoreOptions {
  readonly snapshotCacheCapBytes?: number | undefined;
}

export interface SnapshotCacheStats {
  readonly totalBytes: number;
  readonly mediaBytes: number;
  readonly maxBytes: number;
  readonly snapshotCount: number;
  readonly evictedCount: number;
  readonly autoCachePaused: boolean;
  readonly pinnedDocumentId: string | null;
}

export interface CacheBreakdown {
  readonly totalBytes: number;
  readonly pinnedBytes: number;
  readonly unpinnedBytes: number;
  readonly pinnedCount: number;
  readonly autoCachePaused: boolean;
  readonly capBytes: number;
}

export interface SnapshotEvictionReport {
  readonly evictedDocumentIds: readonly string[];
  readonly evictedMediaPaths: readonly string[];
  readonly freedBytes: number;
  readonly remainingBytes: number;
  readonly autoCachePaused: boolean;
}

const LocalDocRowSchema = z.object({
  id: z.string(),
  kind: z.string(),
  title: z.string(),
  author: z.string().nullable(),
  canonical_url: z.string().nullable(),
  reading_status: z.string(),
  brain_status: z.string(),
  fetch_status: z.string(),
  reading_progress: z.number(),
  reading_progress_unit: ReadingProgressUnitSchema.default("scroll"),
  sync_seq: z.number(),
  updated_at: z.string(),
  download_state: DocumentDownloadStateSchema,
});
export type LocalDocumentRow = z.infer<typeof LocalDocRowSchema>;

const LocalHighlightRowSchema = z.object({
  id: z.string(),
  document_id: z.string().nullable(),
  text: z.string(),
  note: z.string().nullable(),
  color: z.string().nullable(),
  location_start: z.string().nullable(),
  provenance: z.string().nullable(),
  attributed_to: z.string().nullable(),
  attributed_work: z.string().nullable(),
  attributed_url: z.string().nullable(),
  attributed_locator: z.string().nullable(),
  converted_from_document_id: z.string().nullable(),
  anchor_json: z.string().nullable(),
  sync_seq: z.number(),
  sync_xid: z.number(),
  updated_at: z.string(),
});
export type LocalHighlightRow = z.infer<typeof LocalHighlightRowSchema>;

const LocalNoteRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  slug: z.string(),
  body_markdown: z.string(),
  sync_seq: z.number(),
  updated_at: z.string(),
});
export type LocalNoteRow = z.infer<typeof LocalNoteRowSchema>;

const LocalKnowledgeLinkRowSchema = z.object({
  id: z.string(),
  from_type: z.string(),
  from_id: z.string(),
  to_type: z.string(),
  to_id: z.string(),
  relation: z.string(),
  sync_seq: z.number(),
  created_at: z.string(),
});
export type LocalKnowledgeLinkRow = z.infer<typeof LocalKnowledgeLinkRowSchema>;

export interface ListKnowledgeLinksFilter {
  readonly fromType?: string | undefined;
  readonly fromId?: string | undefined;
  readonly toType?: string | undefined;
  readonly toId?: string | undefined;
}

export interface EnqueueNoteDraftInput {
  readonly noteId?: string | undefined;
  readonly createOnly?: boolean | undefined;
  readonly supersedeOpId?: string | undefined;
  readonly title: string;
  readonly slug: string;
  readonly bodyMarkdown: string;
  readonly spaceId?: string | undefined;
  readonly baseSyncSeq?: number | undefined;
  readonly baseUpdatedAt?: string | undefined;
  readonly clientOpId?: string | undefined;
  readonly createdAtIso?: string | undefined;
}

export interface EnqueuedNoteDraft {
  readonly clientOpId: string;
  readonly noteId?: string | undefined;
  readonly slug: string;
  readonly title: string;
  readonly bodyMarkdown: string;
  readonly baseSyncSeq?: number | undefined;
  readonly baseUpdatedAt?: string | undefined;
  readonly createdAt: string;
}

const LocalProjectRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  description_markdown: z.string(),
  status: z.string(),
  learning_paused: z.number(),
  sync_seq: z.number(),
  updated_at: z.string(),
});
export type LocalProjectRow = z.infer<typeof LocalProjectRowSchema>;

const LocalProjectItemRowSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  document_id: z.string().nullable(),
  highlight_id: z.string().nullable(),
  note_id: z.string().nullable(),
  sync_seq: z.number(),
});
export type LocalProjectItemRow = z.infer<typeof LocalProjectItemRowSchema>;

export interface LocalSearchResult {
  readonly documents: readonly LocalDocumentRow[];
  readonly highlights: readonly LocalHighlightRow[];
  readonly notes: readonly LocalNoteRow[];
  readonly projects: readonly LocalProjectRow[];
}

const LocalSnapshotRowSchema = z.object({
  id: z.string(),
  document_id: z.string(),
  markdown_content: z.string(),
  extracted_with: z.string(),
  content_hash: z.string(),
  byte_size: z.number(),
  last_accessed_at: z.string(),
  sync_seq: z.number(),
  sync_xid: z.number(),
  captured_at: z.string(),
});
export type LocalSnapshotRow = z.infer<typeof LocalSnapshotRowSchema>;

const TotalBytesRowSchema = z.object({
  total_bytes: z.number(),
});

const EvictionCandidateRowSchema = z.object({
  document_id: z.string(),
  space_id: z.string(),
  latest_snapshot_id: z.string().nullable(),
  doc_bytes: z.number(),
});

const DownloadStateRowSchema = z.object({
  download_state: DocumentDownloadStateSchema,
});

const LocalRecallCardRowSchema = z.object({
  id: z.string(),
  highlight_id: z.string().nullable(),
  note_id: z.string().nullable(),
  mode: z.string(),
  front: z.string(),
  back: z.string().nullable(),
  due_at: z.string(),
  stability: z.number(),
  difficulty: z.number(),
  elapsed_days: z.number(),
  scheduled_days: z.number(),
  reps: z.number(),
  lapses: z.number(),
  state: z.number(),
  last_review_at: z.string().nullable(),
  muted: z.number(),
  created_at: z.string(),
  document_title: z.string().nullable(),
});
export type LocalRecallCardRow = z.infer<typeof LocalRecallCardRowSchema>;

const LocalLearningEnrolmentRowSchema = z.object({
  id: z.string(),
  space_id: z.string(),
  highlight_id: z.string().nullable(),
  note_id: z.string().nullable(),
  status: z.string(),
  enrolled_at: z.string(),
  sync_seq: z.number(),
  sync_xid: z.number(),
  updated_at: z.string(),
});
export type LocalLearningEnrolmentRow = z.infer<
  typeof LocalLearningEnrolmentRowSchema
>;

const LocalReviewEventRowSchema = z.object({
  id: z.string(),
  space_id: z.string(),
  client_event_id: z.string(),
  mode: z.string(),
  highlight_id: z.string().nullable(),
  note_id: z.string().nullable(),
  card_id: z.string().nullable(),
  rating: z.number().nullable(),
  surface: z.string().nullable(),
  reviewed_at: z.string(),
  client_reviewed_at: z.string().nullable(),
  received_at: z.string(),
  duration_ms: z.number().nullable(),
  sync_seq: z.number(),
  sync_xid: z.number(),
  created_at: z.string(),
});
export type LocalReviewEventRow = z.infer<typeof LocalReviewEventRowSchema>;

const LocalCaptureEventRowSchema = z.object({
  id: z.string(),
  space_id: z.string(),
  provider: z.string(),
  idempotency_key: z.string(),
  state: z.string(),
  destination_project_id: z.string().nullable(),
  fallback_to_inbox: z.number(),
  resolved_to_inbox: z.number(),
  result_document_id: z.string().nullable(),
  result_highlight_id: z.string().nullable(),
  result_note_id: z.string().nullable(),
  error_code: z.string().nullable(),
  error_message: z.string().nullable(),
  retry_count: z.number(),
  payload_purged_at: z.string().nullable(),
  sync_seq: z.number(),
  sync_xid: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
  completed_at: z.string().nullable(),
});
export type LocalCaptureEventRow = z.infer<typeof LocalCaptureEventRowSchema>;

export const LEGACY_OUTBOX_KINDS = [
  "save_url",
  "create_highlight",
  "submit_review",
] as const;
export type LegacyOutboxKind = (typeof LEGACY_OUTBOX_KINDS)[number];

export const OUTBOX_KINDS = [
  ...LEGACY_OUTBOX_KINDS,
  ...SYNC_PUSH_OP_KINDS,
] as const;
export type OutboxKind = (typeof OUTBOX_KINDS)[number];

const OutboxRowSchema = z.object({
  id: z.string(),
  client_op_id: z.string().nullable(),
  space_id: z.string(),
  kind: z.enum(OUTBOX_KINDS),
  payload_json: z.string(),
  status: OutboxStatusSchema,
  error_reason: z.string().nullable(),
  attempt_count: z.number().int().nonnegative(),
  dispatched: z.number().int().nonnegative(),
  supersedes_op_id: z.string().nullable().optional().default(null),
  depends_on_op_id: z.string().nullable().optional().default(null),
  pending_highlight_id: z.string().nullable().optional().default(null),
  awaiting_revision: z.number().int().nonnegative().optional().default(0),
  next_attempt_at: z.string().nullable(),
  created_at: z.string(),
});
export type OutboxItem = z.infer<typeof OutboxRowSchema>;

const OutboxClientOpMigrationRowSchema = z.object({
  id: z.string(),
  kind: z.enum(OUTBOX_KINDS),
  client_op_id: z.string().nullable(),
});

const OutboxAttemptRowSchema = z.object({
  status: OutboxStatusSchema,
  attempt_count: z.number().int().nonnegative(),
  dispatched: z.number().int().nonnegative(),
});

const OutboxRetryRowSchema = z.object({
  status: OutboxStatusSchema,
  kind: z.enum(OUTBOX_KINDS),
  payload_json: z.string(),
  error_reason: z.string().nullable(),
});
const OutboxErrorReasonRowSchema = z.object({
  error_reason: z.string().nullable(),
});

const OutboxPayloadRecordSchema = z.record(z.string(), z.unknown());

const MetaRowSchema = z.object({ value: z.string() });
const CountRowSchema = z.object({ count: z.number() });
const TableInfoRowSchema = z.object({
  name: z.string(),
  notnull: z.number().optional(),
});
const SpaceIdRowSchema = z.object({ space_id: z.string() });
const IdRowSchema = z.object({ id: z.string() });
export const LocalReaderPreferencesSchema = z.strictObject({
  fontFamily: z.enum(["serif", "sans", "mono"]),
  fontSize: z.number().int().min(12).max(32),
  lineHeightMultiple: z.number().finite().min(1.2).max(2.4),
  horizontalMargin: z.enum(["compact", "comfortable", "wide"]),
  theme: z.enum(["light", "sepia", "dark"]),
});
export type LocalReaderPreferences = z.infer<
  typeof LocalReaderPreferencesSchema
>;

const READER_PREFERENCES_META_KEY = "reader_preferences";

const HighlightRevisionStateRowSchema = z.object({
  space_id: z.string(),
  sync_xid: z.number(),
  sync_seq: z.number(),
  deleted_at: z.string().nullable(),
  updated_at: z.string(),
});
const HighlightUpdatedAtRowSchema = LocalHighlightRowSchema.extend({
  updated_at: z.string(),
});
const CanonicalProjectItemRevisionRowSchema = z.object({
  deleted_at: z.string().nullable(),
  updated_at: z.string(),
  sync_xid: z.number(),
  sync_seq: z.number(),
});
const ProjectItemsOpCursorSchema = z.object({
  xid: z.number().int().nonnegative(),
  seq: z.number().int().nonnegative(),
  localSeq: z.number().int().nonnegative().optional(),
});
const ProvisionalProjectItemCausalMetaSchema = z.object({
  localSeq: z.number().int().nonnegative(),
  minSyncXid: z.number().int().nonnegative().nullable(),
  minSyncSeq: z.number().int().nonnegative().nullable(),
  observedCursorXid: z.number().int().nonnegative(),
  observedCursorSeq: z.number().int().nonnegative(),
  acknowledged: z.boolean().optional(),
});
const OutboxCreatedAtRowSchema = z.object({
  created_at: z.string(),
});
const UpdatedAtRowSchema = z.object({
  updated_at: z.string(),
});
const ACTIVE_MEDIA_SWEEP_META_KEY = "active_media_sweep_lock";
const MEDIA_SWEEP_LOCK_HEARTBEAT_MS = 5_000;
const MEDIA_SWEEP_LOCK_TTL_MS = 30_000;
const LOCAL_MEDIA_SWEEP_OWNER_INSTANCE_ID = `sweep-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const activeMediaSweepIdsInProcess = new Set<string>();
let mediaSweepLockSeq = 0;

const ActiveMediaSweepMetaSchema = z.object({
  sweepId: z.string().min(1),
  ownerInstanceId: z.string().min(1),
  ownerPid: z.number().int().positive().nullable(),
  hasNativeSweepLock: z.boolean(),
  updatedAt: z.string().min(1),
});

function isProcessPidAliveSync(pid: number): boolean | null {
  if (typeof process === "undefined" || typeof process.kill !== "function") {
    return null;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (typeof error === "object" && error !== null) {
      const code = Reflect.get(error, "code");
      if (code === "ESRCH") {
        return false;
      }
      if (code === "EPERM") {
        return true;
      }
    }
    return null;
  }
}

function unrefSweepTimerIfSupported(handle: unknown): void {
  if (typeof handle === "object" && handle !== null) {
    const unref = Reflect.get(handle, "unref");
    if (typeof unref === "function") {
      unref.call(handle);
    }
  }
}
const PayloadJsonRowSchema = z.object({ payload_json: z.string() });
const ReviewOutboxPayloadSchema = z.union([
  z.object({ cardId: z.string().min(1) }),
  z.object({
    event: z.object({
      mode: z.literal("recall"),
      cardId: z.string().min(1),
    }),
  }),
]);
const CardIdRowSchema = z.object({ card_id: z.string() });
const LocalCardRevisionRowSchema = z.object({
  sync_xid: z.number(),
  sync_seq: z.number(),
  reps: z.number(),
});
const AcknowledgedReviewCursorRowSchema = z.object({
  base_sync_xid: z.number(),
  base_sync_seq: z.number(),
  reviewed_sync_xid: z.number().nullable(),
  reviewed_sync_seq: z.number().nullable(),
});
const AcknowledgedEntityRevisionRowSchema = z.object({
  entity_key: z.string(),
  space_id: z.string(),
  known_base_seqs_json: z.string(),
  known_base_updated_ats_json: z.string(),
  latest_sync_seq: z.number().nullable(),
  latest_updated_at: z.string().nullable(),
  acknowledged_at: z.string(),
});
const LocalEntityRevisionRowSchema = z.object({
  id: z.string(),
  sync_seq: z.number(),
});
const NumberArraySchema = z.array(z.number().int().nonnegative());
const StringArraySchema = z.array(z.string().min(1));
const ServerRecordRevisionUpdateSchema = z.object({
  id: z.string().min(1).optional(),
  syncSeq: z.number().int().nonnegative().optional(),
  updatedAt: z.string().min(1).optional(),
});
const DocumentProjectionPatchSchema = z.object({
  title: z.string().optional(),
  readingStatus: z.string().optional(),
  brainStatus: z.string().optional(),
  fetchStatus: z.string().optional(),
  readingProgress: z.number().finite().optional(),
  readingProgressUnit: ReadingProgressUnitSchema.optional(),
});
const ProjectProjectionPatchSchema = z.object({
  name: z.string().optional(),
  descriptionMarkdown: z.string().optional(),
  status: z.string().optional(),
  learningPaused: z.boolean().optional(),
});
const HighlightProjectionPatchSchema = z.object({
  text: z.string().optional(),
  note: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  locationStart: z.string().nullable().optional(),
  provenance: z.string().nullable().optional(),
  attributedTo: z.string().nullable().optional(),
  attributedWork: z.string().nullable().optional(),
  attributedUrl: z.string().nullable().optional(),
  attributedLocator: z.string().nullable().optional(),
});
const NoteProjectionPatchSchema = z.object({
  id: z.string().min(1).optional(),
  spaceId: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
  title: z.string().optional(),
  bodyMarkdown: z.string().optional(),
  syncXid: z.number().int().nonnegative().optional(),
});

const MAX_ACKNOWLEDGED_ENTITY_REVISIONS = 500;

export interface AcknowledgedEntityRevision {
  readonly entityKey: string;
  readonly spaceId: string;
  readonly knownBaseSeqs: readonly number[];
  readonly knownBaseUpdatedAts: readonly string[];
  readonly latestSyncSeq: number | null;
  readonly latestUpdatedAt: string | null;
  readonly acknowledgedAt: string;
}

export type AcknowledgedEntityTarget =
  | { readonly kind: "document"; readonly id: string }
  | { readonly kind: "project"; readonly id: string }
  | { readonly kind: "highlight"; readonly id: string }
  | {
      readonly kind: "note";
      readonly id?: string | undefined;
      readonly slug: string;
    }
  | {
      readonly kind: "learning_enrolment";
      readonly subjectKind: "highlight" | "note";
      readonly subjectId: string;
    };

export interface CreatedHighlightRevision {
  readonly entityId: string;
  readonly syncSeq: number;
  readonly updatedAt: string | null;
  readonly note: string | null;
  readonly draftBaseNote?: string | null | undefined;
  readonly color: string | null;
  readonly hasAuthoritativeRevision: boolean;
  readonly deduplicated: boolean;
}

export interface AcknowledgedHighlightOpRevision {
  readonly entityId: string;
  readonly syncSeq: number;
  readonly updatedAt: string | null;
  readonly note?: string | null | undefined;
}

const HighlightOriginSchema = HighlightDeleteSyncOpSchema.shape.origin.unwrap();
type HighlightOrigin = z.infer<typeof HighlightOriginSchema>;
const CreatedHighlightRevisionSchema = z.object({
  entityId: z.string().min(1),
  syncSeq: z.number().int().nonnegative(),
  updatedAt: z.string().nullable(),
  note: z.string().nullable(),
  draftBaseNote: z.string().nullable().optional(),
  color: z.string().nullable(),
  hasAuthoritativeRevision: z.boolean(),
  deduplicated: z.boolean(),
  origin: HighlightOriginSchema.optional(),
});

const AcknowledgedHighlightOpRevisionSchema = z.object({
  entityId: z.string().min(1),
  syncSeq: z.number().int().positive(),
  updatedAt: z.string().nullable(),
  note: z.string().nullable().optional(),
});

export interface AcknowledgeEntityOutboxItemParams {
  readonly outboxId: string;
  readonly spaceId: string;
  readonly target: AcknowledgedEntityTarget;
  readonly acknowledgedAtIso: string;
  readonly baseSyncSeq?: number | undefined;
  readonly baseUpdatedAt?: string | undefined;
  readonly serverRecord?: Record<string, unknown> | undefined;
}

export function formatAcknowledgedEntityKey(
  target: AcknowledgedEntityTarget,
): string {
  switch (target.kind) {
    case "document":
      return `document:${target.id}`;
    case "project":
      return `project:${target.id}`;
    case "highlight":
      return `highlight:${target.id}`;
    case "note":
      return target.id !== undefined && target.id.length > 0
        ? `note:${target.id}`
        : `note:${target.slug}`;
    case "learning_enrolment":
      return `learning_enrolment:${target.subjectKind}:${target.subjectId}`;
    default: {
      const unhandled: never = target;
      return unhandled;
    }
  }
}

export interface AcknowledgedRecallCardUpdate {
  readonly dueAt?: string;
  readonly reps?: number;
  readonly mode?: string;
}

export interface AcknowledgeReviewOutboxItemParams {
  readonly outboxId: string;
  readonly cardId: string;
  readonly spaceId: string;
  readonly acknowledgedAtIso: string;
  readonly cardUpdate?: AcknowledgedRecallCardUpdate;
  readonly reviewedCursor?: SyncCursor;
  readonly deduplicated?: boolean;
}

export type CachedSpaceState =
  | { readonly kind: "empty" }
  | { readonly kind: "assigned"; readonly spaceId: string }
  | { readonly kind: "ambiguous"; readonly spaceIds: readonly string[] }
  | { readonly kind: "unowned_data" };

const HEX_BYTES = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, "0"),
);

export function createClientOpId(): string {
  const webCrypto = globalThis.crypto;
  if (typeof webCrypto?.randomUUID === "function") {
    return webCrypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof webCrypto?.getRandomValues === "function") {
    webCrypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = (index: number): string => HEX_BYTES[bytes[index] ?? 0] ?? "00";
  return `${hex(0)}${hex(1)}${hex(2)}${hex(3)}-${hex(4)}${hex(5)}-${hex(6)}${hex(7)}-${hex(8)}${hex(9)}-${hex(10)}${hex(11)}${hex(12)}${hex(13)}${hex(14)}${hex(15)}`;
}

export function createReviewEventId(): string {
  return createClientOpId();
}

export function needsGeneratedClientOpId(
  id: string,
  kind: OutboxKind,
): boolean {
  const trimmed = id.trim();
  if (trimmed.length === 0 || trimmed.length > CLIENT_OP_ID_MAX_LENGTH) {
    return true;
  }
  return kind === "save_url" && trimmed.startsWith("url:");
}

function resolvePersistedClientOpId(id: string, kind: OutboxKind): string {
  return needsGeneratedClientOpId(id, kind) ? createClientOpId() : id.trim();
}

export interface LocalReviewInput {
  readonly id?: string | undefined;
  readonly cardId: string;
  readonly rating: 1 | 2 | 3 | 4;
  readonly eventId?: string | undefined;
  readonly reviewedAt?: string | undefined;
  readonly reviewDurationMs?: number | undefined;
  readonly spaceId?: string | undefined;
}
export type ReviewInput = LocalReviewInput;

export interface RecordedReview {
  readonly eventId: string;
  readonly reviewedAt: string;
  readonly cardId: string;
  readonly rating: 1 | 2 | 3 | 4;
}

export interface SyncCursorState {
  readonly cursorSeq: number;
  readonly documentsCount: number;
  readonly highlightsCount: number;
  readonly notesCount: number;
}

export interface SyncState {
  readonly cursor: SyncCursor;
  readonly activeSpaceId: string | null;
  readonly documentsCount: number;
  readonly highlightsCount: number;
  readonly notesCount: number;
}

export interface Pull {
  readonly cursor: SyncCursor;
  readonly limit: number;
}

export interface PageApplied {
  readonly cursor: SyncCursor;
  readonly hasMore: boolean;
  readonly stats: SyncCursorState;
}

export interface EnqueueOutboxOptions {
  readonly spaceId?: string;
  readonly createdAtIso?: string;
  readonly dependsOnOpId?: string | undefined;
  readonly pendingHighlightId?: string | undefined;
  readonly awaitingRevision?: boolean | undefined;
}

export interface ListOutboxFilter {
  readonly spaceId?: string;
  readonly status?: OutboxStatus;
  readonly dueBeforeIso?: string;
}

export interface LocalTableCounts {
  readonly documents: number;
  readonly documentSnapshots: number;
  readonly highlights: number;
  readonly recallCards: number;
  readonly notes: number;
  readonly knowledgeLinks: number;
  readonly projects: number;
  readonly projectItems: number;
  readonly captureEvents: number;
  readonly learningEnrolments: number;
  readonly reviewEvents: number;
  readonly syncMeta: number;
  readonly syncOutbox: number;
}

export function compareSyncCursor(left: SyncCursor, right: SyncCursor): number {
  if (left.xid !== right.xid) {
    return left.xid < right.xid ? -1 : 1;
  }
  if (left.seq !== right.seq) {
    return left.seq < right.seq ? -1 : 1;
  }
  return 0;
}

function isCursorAtOrAfter(actual: SyncCursor, target: SyncCursor): boolean {
  if (actual.xid > 0 && target.xid > 0) {
    return compareSyncCursor(actual, target) >= 0;
  }
  if (target.seq > 0) {
    return actual.seq >= target.seq;
  }
  return compareSyncCursor(actual, target) >= 0;
}

function extractAcknowledgedTargetCursor(
  ack: z.infer<typeof AcknowledgedReviewCursorRowSchema>,
): SyncCursor | null {
  if (ack.reviewed_sync_xid === null && ack.reviewed_sync_seq === null) {
    return null;
  }
  return {
    xid: ack.reviewed_sync_xid ?? 0,
    seq: ack.reviewed_sync_seq ?? 0,
  };
}

function hasPulledReviewedRevision(params: {
  readonly localCard: z.infer<typeof LocalCardRevisionRowSchema> | null;
  readonly existingAck: z.infer<
    typeof AcknowledgedReviewCursorRowSchema
  > | null;
  readonly reviewedCursor?: SyncCursor | undefined;
  readonly responseReps?: number | undefined;
  readonly deduplicated?: boolean | undefined;
}): boolean {
  if (params.localCard === null) {
    return false;
  }
  if (params.reviewedCursor !== undefined) {
    return isCursorAtOrAfter(
      { xid: params.localCard.sync_xid, seq: params.localCard.sync_seq },
      params.reviewedCursor,
    );
  }
  if (params.responseReps === undefined) {
    return false;
  }
  if (params.localCard.reps > params.responseReps) {
    return true;
  }
  return (
    params.deduplicated === true &&
    params.existingAck === null &&
    params.localCard.reps >= params.responseReps
  );
}

export interface UpsertStandaloneHighlightParams {
  readonly id: string;
  readonly spaceId: string;
  readonly text: string;
  readonly note: string | null;
  readonly color: string | null;
  readonly provenance: string | null;
  readonly attributedTo: string | null;
  readonly attributedWork: string | null;
  readonly attributedUrl: string | null;
  readonly attributedLocator: string | null;
  readonly convertedFromDocumentId: string | null;
  readonly contentHash: string;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly updatedAt: string;
  readonly projectId?: string | null | undefined;
  readonly projectAttachedAt?: string | undefined;
  readonly projectAllowAfterTombstone?: boolean | undefined;
  readonly requireActiveSpaceMatch?: boolean | undefined;
}

interface ProvisionalProjectAttachment {
  readonly projectId: string;
  readonly attachedAt: string;
  readonly allowAfterTombstone: boolean;
  readonly minSyncXid: number | null;
  readonly minSyncSeq: number | null;
}

interface PendingStandaloneHighlightEntry extends UpsertStandaloneHighlightParams {
  readonly provisionalProjects: ReadonlyMap<
    string,
    ProvisionalProjectAttachment
  >;
}

const PROVISIONAL_HIGHLIGHT_PROJECT_ITEM_PREFIX = "provisional:highlight:";

function normalizeComparableIso(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : iso;
}

function provisionalHighlightProjectItemId(
  projectId: string,
  highlightId: string,
): string {
  return `${PROVISIONAL_HIGHLIGHT_PROJECT_ITEM_PREFIX}${projectId}:${highlightId}`;
}

export interface AcknowledgeCreatedHighlightOutboxItemParams {
  readonly outboxId: string;
  readonly clientOpId?: string | undefined;
  readonly spaceId: string;
  readonly entityId: string;
  readonly documentId: string | null;
  readonly text: string;
  readonly note: string | null;
  readonly color: string | null;
  readonly locationStart: string | null;
  readonly provenance?: string | null | undefined;
  readonly attributedTo?: string | null | undefined;
  readonly attributedWork?: string | null | undefined;
  readonly attributedUrl?: string | null | undefined;
  readonly attributedLocator?: string | null | undefined;
  readonly convertedFromDocumentId?: string | null | undefined;
  readonly anchorJson: string | null;
  readonly contentHash: string;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly updatedAt: string;
  readonly hasAuthoritativeRevision?: boolean | undefined;
  readonly deduplicated?: boolean | undefined;
  readonly draftBaseNote?: string | null | undefined;
  readonly projectId?: string | null | undefined;
  readonly projectAttachedAt?: string | undefined;
  readonly projectAllowAfterTombstone?: boolean | undefined;
  readonly canonicalProjectItems?:
    readonly CanonicalProjectItemAck[] | undefined;
}

export interface AcknowledgeDeletedHighlightOutboxItemParams {
  readonly outboxId: string;
  readonly spaceId: string;
  readonly entityId: string;
  readonly deletedAtIso: string;
  readonly version?: {
    readonly syncSeq: number;
    readonly origin: HighlightOrigin;
  };
}

export interface AcknowledgeDeletedProjectOutboxItemParams {
  readonly outboxId: string;
  readonly spaceId: string;
  readonly entityId: string;
  readonly deletedAtIso: string;
}

export interface CanonicalProjectItemAck {
  readonly id: string;
  readonly spaceId: string;
  readonly projectId: string;
  readonly documentId: string | null;
  readonly highlightId: string | null;
  readonly noteId: string | null;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
}

export interface AcknowledgeProjectItemsOutboxItemParams {
  readonly outboxId: string;
  readonly spaceId: string;
  readonly projectId: string;
  readonly mode: "add" | "remove";
  readonly items: readonly (
    | { readonly kind: "highlight"; readonly highlightId: string }
    | { readonly kind: "document"; readonly documentId: string }
    | { readonly kind: "note"; readonly noteId: string }
  )[];
  readonly acknowledgedAtIso: string;
  readonly replayed?: boolean | undefined;
  readonly canonicalProjectItems?:
    readonly CanonicalProjectItemAck[] | undefined;
  readonly onAmbiguousLegacyReplay?: (() => void) | undefined;
}

export interface AcknowledgeCreatedProjectOutboxItemParams {
  readonly outboxId: string;
  readonly clientOpId?: string | undefined;
  readonly spaceId: string;
  readonly entityId: string;
  readonly name: string;
  readonly descriptionMarkdown: string;
  readonly status: string;
  readonly learningPaused: boolean;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly updatedAt: string;
}

export interface AcknowledgeLearningEnrolmentOutboxItemParams {
  readonly outboxId: string;
  readonly enrolmentId?: string | null | undefined;
  readonly spaceId: string;
  readonly entityId?: string | undefined;
  readonly highlightId: string | null;
  readonly noteId: string | null;
  readonly status: "active" | "paused";
  readonly enrolledAt: string;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly updatedAt: string;
  readonly acknowledgedAtIso?: string | undefined;
  readonly baseSyncSeq?: number | undefined;
  readonly baseUpdatedAt?: string | undefined;
  readonly hasServerUpdatedAt?: boolean | undefined;
}

export interface AcknowledgeBulkPauseEnrolmentsOutboxItemParams {
  readonly outboxId: string;
  readonly enrolmentIds: readonly string[];
  readonly status: "active" | "paused";
  readonly updatedAt: string;
}

export type LocalHighlightDocumentPresence =
  "live" | "deleted" | "detached" | "unknown";

const LocalHighlightPresenceRowSchema = z.object({
  document_id: z.string().nullable(),
  deleted_at: z.string().nullable(),
});

export type MediaPathDeleteGuardState =
  | { readonly kind: "live" }
  | { readonly kind: "pending"; readonly entrySeq: number }
  | { readonly kind: "untracked" };

export type MediaDeleteAcknowledgement =
  | string
  | {
      readonly localPath: string;
      readonly expectedEntrySeq?: number | undefined;
      readonly onlyIfLive?: boolean | undefined;
    };

export interface AcquireMediaWriteLeaseInput {
  readonly leaseId: string;
  readonly localPath: string;
  readonly ownerPid?: number | null | undefined;
  readonly ownerInstanceId?: string | undefined;
  readonly nowIso?: string | undefined;
  readonly trackLiveness?: boolean | undefined;
}

export interface ActiveMediaWriteLeaseCheckOptions {
  readonly currentOwnerInstanceId?: string | undefined;
  readonly liveLocalLeaseIds?: ReadonlySet<string> | undefined;
  readonly excludeLeaseIds?: ReadonlySet<string> | undefined;
  readonly isPidAlive?: ((pid: number) => boolean) | undefined;
  readonly nowIso?: string | undefined;
  readonly unknownPidTtlMs?: number | undefined;
}

export interface LocalMediaSweepSnapshot {
  readonly activeSpaceId: string | null;
  readonly allLiveMediaPaths: readonly string[];
  readonly pendingMediaDeletes: readonly string[];
  readonly pendingMediaDeleteEntries: readonly LocalPendingMediaDeleteRow[];
  readonly activeMediaWriteLeasePaths: readonly string[];
}

export interface MediaWriteLockOptions {
  readonly waitForLock?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface LocalMediaWriteLockTx {
  readonly getActiveSpaceId: () => string | null;
  readonly getVerifiedUserId: () => string | null;
  readonly getMediaPathDeleteGuardState: (
    localPath: string,
  ) => MediaPathDeleteGuardState;
  readonly getMediaPathCommitSeq: (localPath: string) => number;
  readonly hasActiveMediaWriteLease: (
    localPath: string,
    options?: ActiveMediaWriteLeaseCheckOptions,
  ) => Promise<boolean>;
  readonly listActiveMediaWriteLeasePaths: (
    options?: ActiveMediaWriteLeaseCheckOptions,
  ) => Promise<readonly string[]>;
  readonly listAllLiveMediaPaths: () => readonly string[];
  readonly listPendingMediaDeletes: () => readonly string[];
  readonly listPendingMediaDeleteEntries: () => readonly LocalPendingMediaDeleteRow[];
  readonly listLiveMediaInSpace: (
    spaceId: string,
    mediaId: string,
  ) => readonly LocalDocumentMediaRow[];
  readonly listMediaRowsWithLiveSnapshotInSpace: (
    spaceId: string,
    mediaId: string,
  ) => readonly LocalDocumentMediaRow[];
  readonly acknowledgeMediaDeletes: (
    paths: readonly MediaDeleteAcknowledgement[],
  ) => void;
  readonly resolveCachedSpace: () => CachedSpaceState;
  readonly setActiveSpaceId: (spaceId: string) => void;
  readonly clearVerifiedUserId: () => void;
  readonly wipe: () => void;
  readonly closeAfterCommit: () => void;
}

export interface LocalSpaceStore {
  readonly initSchema: () => void;
  readonly getCursor: () => number;
  readonly getSyncCursor: () => SyncCursor;
  readonly getSyncState: () => SyncState;
  readonly getActiveSpaceId: () => string | null;
  readonly getVerifiedUserId: () => string | null;
  readonly resolveCachedSpace: () => CachedSpaceState;
  readonly setActiveSpaceId: (spaceId: string) => void;
  readonly setActiveSpaceOwner: (spaceId: string, userId: string) => void;
  readonly clearVerifiedUserId: () => void;
  readonly assignUnassignedOutboxSpace: (spaceId: string) => void;
  readonly getTableRowCounts: () => LocalTableCounts;
  readonly applyDelta: (payload: SyncDeltaPayload) => SyncCursorState;
  readonly getPendingDeletionTitle: (
    spaceId: string,
    opId: string,
    action: Exclude<RemovalAction, { kind: "end_learning" }>,
  ) => string | null;
  readonly removalOverlay: (
    spaceId: string,
  ) => ReturnType<typeof readRemovalOverlay>;
  readonly removalRevisions: (
    action: RemovalAction,
  ) => RemovalRevision[] | null;
  readonly acknowledgeRemovalOutboxItem: (
    item: OutboxItem,
    appliedAt: string,
  ) => boolean;
  readonly listDocuments: () => readonly LocalDocumentRow[];
  readonly getDocumentById: (documentId: string) => LocalDocumentRow | null;
  readonly getLatestSnapshot: (documentId: string) => LocalSnapshotRow | null;
  readonly getDocumentDownloadState: (
    documentId: string,
  ) => DocumentDownloadState;
  readonly setPinnedDocumentId: (documentId: string | null) => void;
  readonly pinDocumentOffline: (
    documentId: string,
    spaceId: string,
    nowIso?: string,
  ) => void;
  readonly pinDocumentOfflineIfMediaDurable: (
    documentId: string,
    spaceId: string,
    nowIso?: string,
  ) => boolean;
  readonly unpinDocumentOffline: (
    documentId: string,
    nowIso?: string,
  ) => SnapshotEvictionReport;
  readonly isDocumentPinnedOffline: (documentId: string) => boolean;
  readonly listPinnedOfflineDocumentIds: (
    spaceId?: string,
  ) => readonly string[];
  readonly getCacheBreakdown: (spaceId?: string) => CacheBreakdown;
  readonly updateDocumentMediaPath: (
    input: UpdateDocumentMediaPathInput,
    options?: {
      readonly releaseLeaseId?: string | null | undefined;
      readonly onQueuedPendingDelete?: (entry: {
        readonly localPath: string;
        readonly entrySeq: number;
      }) => void;
    },
  ) => boolean;
  readonly listAllLiveMediaPaths: () => readonly string[];
  readonly getSnapshotCacheStats: () => SnapshotCacheStats;
  readonly touchDocumentSnapshot: (documentId: string, nowIso?: string) => void;
  readonly evictSnapshotsToCap: (options?: {
    readonly maxBytes?: number | undefined;
    readonly pinnedDocumentId?: string | null | undefined;
    readonly nowIso?: string | undefined;
  }) => SnapshotEvictionReport;
  readonly upsertDocumentSnapshot: (
    snapshot: z.input<typeof SyncSnapshotSchema>,
    options?: {
      readonly nowIso?: string | undefined;
      readonly pinDocument?: boolean | undefined;
    },
  ) => SnapshotEvictionReport;
  readonly upsertDocumentMediaCache: (
    media: z.input<typeof UpsertDocumentMediaCacheInputSchema>,
    options?: {
      readonly nowIso?: string | undefined;
      readonly pinDocument?: boolean | undefined;
      readonly expectedRevision?: number | undefined;
      readonly onlyIfEvicted?: boolean | undefined;
      readonly allowReplaceLiveRevision?: number | undefined;
      readonly releaseLeaseId?: string | null | undefined;
      readonly onApplied?: (appliedRevision: number) => void;
    },
  ) => SnapshotEvictionReport;
  readonly listDocumentMedia: (
    documentId: string,
  ) => readonly LocalDocumentMediaRow[];
  readonly getCachedMediaPathById: (mediaId: string) => string | null;
  readonly listLiveMediaInSpace: (
    spaceId: string,
    mediaId: string,
  ) => readonly LocalDocumentMediaRow[];
  readonly listMediaRowsWithLiveSnapshotInSpace: (
    spaceId: string,
    mediaId: string,
  ) => readonly LocalDocumentMediaRow[];
  readonly hasLiveMediaPathReference: (localPath: string) => boolean;
  readonly markDocumentMediaMissingOnDisk: (
    documentId: string,
    mediaIds: readonly (
      | string
      | {
          readonly mediaId: string;
          readonly expectedLocalPath?: string | undefined;
          readonly expectedRevision?: number | undefined;
        }
    )[],
    nowIso?: string | undefined,
  ) => readonly {
    readonly localPath: string;
    readonly entrySeq: number;
  }[];
  readonly listPendingMediaDeletes: () => readonly string[];
  readonly listPendingMediaDeleteEntries: () => readonly LocalPendingMediaDeleteRow[];
  readonly getPendingMediaDeleteEntrySeq: (localPath: string) => number | null;
  readonly getMediaPathDeleteGuardState: (
    localPath: string,
  ) => MediaPathDeleteGuardState;
  readonly getMediaPathCommitSeq: (localPath: string) => number;
  readonly acquireMediaWriteLease: (input: AcquireMediaWriteLeaseInput) => void;
  readonly touchMediaWriteLease: (
    leaseId: string,
    nowIso?: string | undefined,
  ) => void;
  readonly releaseMediaWriteLease: (leaseId: string) => void;
  readonly hasActiveMediaWriteLease: (
    localPath: string,
    options?: ActiveMediaWriteLeaseCheckOptions,
  ) => Promise<boolean>;
  readonly listActiveMediaWriteLeasePaths: (
    options?: ActiveMediaWriteLeaseCheckOptions,
  ) => Promise<readonly string[]>;
  readonly listPendingMediaDeletesForMedia: (
    spaceId: string,
    mediaId: string,
  ) => readonly LocalPendingMediaDeleteRow[];
  readonly acknowledgeMediaDeletes: (
    paths: readonly MediaDeleteAcknowledgement[],
  ) => void;
  readonly withMediaWriteLock: <T>(
    fn: (tx: LocalMediaWriteLockTx) => Promise<T> | T,
    options?: MediaWriteLockOptions,
  ) => Promise<T>;
  readonly withMediaSweepLock: <T>(
    fn: (snapshot: LocalMediaSweepSnapshot) => Promise<T> | T,
    options?: {
      readonly leaseCheckOptions?:
        ActiveMediaWriteLeaseCheckOptions | undefined;
      readonly waitForLock?: boolean | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ) => Promise<T>;
  readonly readSnapshot: <T>(fn: () => T) => T;
  readonly listHighlights: (
    documentId?: string,
  ) => readonly z.infer<typeof LocalHighlightRowSchema>[];
  readonly getHighlightById: (
    highlightId: string,
    spaceId?: string,
  ) => LocalHighlightRow | null;
  readonly resolveCreatedHighlightId: (
    spaceId: string,
    draftId: string,
  ) => string | null;
  readonly resolveCreatedHighlightRevision: (
    spaceId: string,
    draftId: string,
  ) => CreatedHighlightRevision | null;
  readonly resolveAcknowledgedHighlightOpRevision: (
    spaceId: string,
    opId: string,
  ) => AcknowledgedHighlightOpRevision | null;
  readonly isCreatedHighlightDeduplicated: (
    spaceId: string,
    draftId: string,
  ) => boolean;
  readonly getHighlightDocumentPresence: (
    highlightId: string,
    documentId: string,
    spaceId?: string,
  ) => LocalHighlightDocumentPresence;
  readonly listDueRecallCards: (
    nowIso?: string,
    limit?: number,
  ) => readonly z.infer<typeof LocalRecallCardRowSchema>[];
  readonly listNotes: () => readonly LocalNoteRow[];
  readonly getNoteById: (noteId: string) => LocalNoteRow | null;
  readonly listKnowledgeLinks: (
    filter?: ListKnowledgeLinksFilter,
  ) => readonly LocalKnowledgeLinkRow[];
  readonly enqueueNoteDraft: (
    input: EnqueueNoteDraftInput,
  ) => EnqueuedNoteDraft;
  readonly listProjects: () => readonly LocalProjectRow[];
  readonly listDeletedProjectIds: (spaceId?: string) => readonly string[];
  readonly resolveCreatedProjectId: (
    spaceId: string,
    draftId: string,
  ) => string | null;
  readonly listProjectItems: (
    projectId?: string,
  ) => readonly LocalProjectItemRow[];
  readonly searchLocalLibrary: (
    params: LocalLibrarySearchParams,
  ) => readonly LocalLibrarySearchHit[];
  readonly matchLocalSearchTexts: (
    query: string,
    candidates: readonly string[],
  ) => ReadonlySet<number>;
  readonly rebuildSearchIndex: () => void;
  readonly searchLocalSpace: (
    query: string,
    limit?: number,
  ) => LocalSearchResult;
  readonly listCaptureEvents: (
    state?: string,
  ) => readonly LocalCaptureEventRow[];
  readonly listRecallCards: () => readonly LocalRecallCardRow[];
  readonly listLearningEnrolments: (
    status?: string,
  ) => readonly LocalLearningEnrolmentRow[];
  readonly listReviewEvents: (
    cardId?: string,
  ) => readonly LocalReviewEventRow[];
  readonly listAcknowledgedReviewCardIds: () => ReadonlySet<string>;
  readonly recordReview: (input: LocalReviewInput) => RecordedReview;
  readonly enqueueSyncOp: (
    op: SyncPushOpInput,
    options?: EnqueueOutboxOptions,
  ) => void;
  readonly replaceUnattemptedOutboxOp: (
    op: SyncPushOpInput,
    options: EnqueueOutboxOptions & {
      readonly supersedeIds: readonly string[];
    },
  ) => void;
  readonly updateQueuedOutboxPayload: (
    id: string,
    payload: Record<string, unknown>,
  ) => boolean;
  readonly markOutboxInFlight: (ids: readonly string[]) => void;
  readonly clearOutboxInFlight: (ids: readonly string[]) => void;
  readonly markOutboxDispatched: (ids: readonly string[]) => void;
  readonly isOutboxInFlight: (id: string) => boolean;
  readonly isDeduplicatedDeleteProtected: (outboxId: string) => boolean;
  readonly enqueueOutbox: (
    id: string,
    kind: OutboxKind,
    payload: Record<string, unknown>,
    options?: EnqueueOutboxOptions,
  ) => void;
  readonly listOutbox: (filter?: ListOutboxFilter) => readonly OutboxItem[];
  readonly getOutboxItem: (id: string) => OutboxItem | null;
  readonly assignOutboxClientOpId: (id: string, clientOpId: string) => string;
  readonly markFailed: (id: string, reason: string) => void;
  readonly scheduleRetry: (
    id: string,
    nextAttemptAtIso: string,
    reason?: string,
  ) => void;
  readonly retry: (id: string) => void;
  readonly discard: (id: string) => void;
  readonly deleteOutboxItem: (id: string) => void;
  readonly acknowledgeReviewOutboxItem: (
    params: AcknowledgeReviewOutboxItemParams,
  ) => void;
  readonly acknowledgeEntityOutboxItem: (
    params: AcknowledgeEntityOutboxItemParams,
  ) => AcknowledgedEntityRevision | null;
  readonly acknowledgeCreatedHighlightOutboxItem: (
    params: AcknowledgeCreatedHighlightOutboxItemParams,
  ) => void;
  readonly acknowledgeDeletedHighlightOutboxItem: (
    params: AcknowledgeDeletedHighlightOutboxItemParams,
  ) => void;
  readonly upsertStandaloneHighlight: (
    params: UpsertStandaloneHighlightParams,
  ) => boolean;
  readonly acknowledgeCreatedProjectOutboxItem: (
    params: AcknowledgeCreatedProjectOutboxItemParams,
  ) => void;
  readonly acknowledgeDeletedProjectOutboxItem: (
    params: AcknowledgeDeletedProjectOutboxItemParams,
  ) => void;
  readonly acknowledgeProjectItemsOutboxItem: (
    params: AcknowledgeProjectItemsOutboxItemParams,
  ) => void;
  readonly acknowledgeLearningEnrolmentOutboxItem: (
    params: AcknowledgeLearningEnrolmentOutboxItemParams,
  ) => AcknowledgedEntityRevision | null;
  readonly acknowledgeBulkPauseEnrolmentsOutboxItem: (
    params: AcknowledgeBulkPauseEnrolmentsOutboxItemParams,
  ) => void;
  readonly listAcknowledgedEntityRevisions: (
    spaceId?: string,
  ) => readonly AcknowledgedEntityRevision[];
  readonly clearAcknowledgedEntityRevision: (
    entityKey: string,
    onlyIfServerNewerThan?: {
      readonly syncSeq?: number | undefined;
      readonly updatedAt?: string | undefined;
    },
  ) => void;
  readonly countPendingOutbox: (spaceId?: string) => number;
  readonly getReaderPreferences: () => LocalReaderPreferences | null;
  readonly setReaderPreferences: (
    preferences: LocalReaderPreferences,
  ) => LocalReaderPreferences;
  readonly clearReaderPreferences: () => void;
  readonly wipe: () => void;
  readonly getStats: () => SyncCursorState;
  readonly isClosed?: () => boolean;
  readonly onClose?: (listener: () => void) => () => void;
  readonly close: () => void;
}

export function markFailed(
  store: LocalSpaceStore,
  id: string,
  reason: string,
): void {
  store.markFailed(id, reason);
}

export function wipe(store: LocalSpaceStore): void {
  store.wipe();
}

export function recordReview(
  store: LocalSpaceStore,
  input: LocalReviewInput,
): RecordedReview {
  return store.recordReview(input);
}

const SYNCED_TABLES = [
  "documents",
  "document_snapshots",
  "highlights",
  "recall_cards",
  "notes",
  "knowledge_links",
  "projects",
  "project_items",
  "capture_events",
  "learning_enrolments",
  "review_events",
] as const;

const RECALL_CARDS_B13_COLUMNS: readonly {
  readonly name: string;
  readonly ddl: string;
}[] = [
  { name: "note_id", ddl: "text" },
  { name: "stability", ddl: "real not null default 0" },
  { name: "difficulty", ddl: "real not null default 0" },
  { name: "elapsed_days", ddl: "integer not null default 0" },
  { name: "scheduled_days", ddl: "integer not null default 0" },
  { name: "lapses", ddl: "integer not null default 0" },
  { name: "state", ddl: "integer not null default 0" },
  { name: "last_review_at", ddl: "text" },
  { name: "created_at", ddl: "text not null default ''" },
];

const OUTBOX_MIGRATION_COLUMNS: readonly {
  readonly name: string;
  readonly ddl: string;
}[] = [
  { name: "client_op_id", ddl: "text" },
  { name: "space_id", ddl: "text not null default ''" },
  { name: "legacy_unowned", ddl: "integer not null default 1" },
  { name: "status", ddl: "text not null default 'queued'" },
  { name: "error_reason", ddl: "text" },
  { name: "attempt_count", ddl: "integer not null default 0" },
  { name: "dispatched", ddl: "integer not null default 0" },
  { name: "supersedes_op_id", ddl: "text" },
  { name: "depends_on_op_id", ddl: "text" },
  { name: "pending_highlight_id", ddl: "text" },
  { name: "awaiting_revision", ddl: "integer not null default 0" },
  { name: "next_attempt_at", ddl: "text" },
];

const HIGHLIGHTS_B06_COLUMNS = [
  "provenance",
  "attributed_to",
  "attributed_work",
  "attributed_url",
  "attributed_locator",
  "converted_from_document_id",
  "anchor_json",
] as const;

export function createLocalSpaceStore(
  rawDriver: SqliteDriver,
  options?: LocalSpaceStoreOptions,
): LocalSpaceStore {
  let exclusiveAsyncWriteActive = false;
  let mediaSweepLockActive = false;
  let internalTxAccessDepth = 0;
  let syncWriteTxDepth = 0;
  let readSnapshotDepth = 0;
  let nestedTxSeq = 0;
  let mediaWriteLockTail: Promise<void> = Promise.resolve();

  function assertNotLockedForExternalWrite(): void {
    if (exclusiveAsyncWriteActive && internalTxAccessDepth === 0) {
      throw new Error(
        "SQLITE_BUSY: database is locked by an active media write lock",
      );
    }
  }

  function readActiveMediaSweepMetaInTx(): z.infer<
    typeof ActiveMediaSweepMetaSchema
  > | null {
    const rows = rawDriver.all(
      "select value from sync_meta where key = ? limit 1",
      [ACTIVE_MEDIA_SWEEP_META_KEY],
    );
    const first = rows[0];
    if (first === undefined) {
      return null;
    }
    try {
      const rawValue = MetaRowSchema.parse(first).value;
      const parsed = ActiveMediaSweepMetaSchema.safeParse(JSON.parse(rawValue));
      if (parsed.success) {
        return parsed.data;
      }
    } catch {}
    rawDriver.run("delete from sync_meta where key = ?", [
      ACTIVE_MEDIA_SWEEP_META_KEY,
    ]);
    return null;
  }

  function assertNoExternalMediaSweepMetaInTx(options?: {
    readonly ignoreSweepId?: string | undefined;
    readonly nativeLockHeldByCaller?: boolean | undefined;
  }): void {
    const meta = readActiveMediaSweepMetaInTx();
    if (meta === null) {
      return;
    }
    if (
      options?.ignoreSweepId !== undefined &&
      meta.sweepId === options.ignoreSweepId
    ) {
      return;
    }
    if (
      meta.ownerInstanceId === LOCAL_MEDIA_SWEEP_OWNER_INSTANCE_ID &&
      !activeMediaSweepIdsInProcess.has(meta.sweepId)
    ) {
      rawDriver.run("delete from sync_meta where key = ?", [
        ACTIVE_MEDIA_SWEEP_META_KEY,
      ]);
      return;
    }
    if (meta.hasNativeSweepLock && rawDriver.mediaSweepLock !== undefined) {
      if (options?.nativeLockHeldByCaller !== true) {
        rawDriver.mediaSweepLock.assertNotHeld();
      }
      rawDriver.run("delete from sync_meta where key = ?", [
        ACTIVE_MEDIA_SWEEP_META_KEY,
      ]);
      return;
    }
    if (
      meta.ownerPid !== null &&
      isProcessPidAliveSync(meta.ownerPid) === false
    ) {
      rawDriver.run("delete from sync_meta where key = ?", [
        ACTIVE_MEDIA_SWEEP_META_KEY,
      ]);
      return;
    }
    const updatedAtMs = Date.parse(meta.updatedAt);
    if (
      !Number.isFinite(updatedAtMs) ||
      Date.now() - updatedAtMs > MEDIA_SWEEP_LOCK_TTL_MS
    ) {
      rawDriver.run("delete from sync_meta where key = ?", [
        ACTIVE_MEDIA_SWEEP_META_KEY,
      ]);
      return;
    }
    throw new Error(
      "SQLITE_BUSY: database is locked by an active media sweep lock",
    );
  }

  function assertNotMediaSweepLocked(options?: {
    readonly skipMetaRead?: boolean | undefined;
  }): void {
    if (internalTxAccessDepth > 0) {
      return;
    }
    if (mediaSweepLockActive) {
      throw new Error(
        "SQLITE_BUSY: database is locked by an active media sweep lock",
      );
    }
    rawDriver.mediaSweepLock?.assertNotHeld();
    if (options?.skipMetaRead !== true) {
      assertNoExternalMediaSweepMetaInTx();
    }
  }

  function isTransientBusyError(error: unknown): boolean {
    if (!(error instanceof Error)) {
      return false;
    }
    const code = Reflect.get(error, "code");
    if (typeof code === "string" && /SQLITE_BUSY/i.test(code)) {
      return true;
    }
    return /SQLITE_BUSY|database is locked/i.test(error.message);
  }

  async function runShortMainDbTransactionWithRetry<T>(
    fn: () => T,
  ): Promise<T> {
    const maxAttempts = 25;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        internalTxAccessDepth += 1;
        try {
          return driver.transaction(fn);
        } finally {
          internalTxAccessDepth -= 1;
        }
      } catch (error) {
        if (attempt + 1 >= maxAttempts || !isTransientBusyError(error)) {
          throw error;
        }
        await new Promise((resolve) => {
          setTimeout(resolve, 2);
        });
      }
    }
    throw new Error("SQLITE_BUSY: database remained busy");
  }

  const driver: SqliteDriver = {
    exec(sqlText) {
      assertNotLockedForExternalWrite();
      rawDriver.exec(sqlText);
    },
    run(sqlText, params) {
      assertNotLockedForExternalWrite();
      rawDriver.run(sqlText, params);
    },
    all(sqlText, params) {
      return rawDriver.all(sqlText, params);
    },
    transaction(fn) {
      assertNotLockedForExternalWrite();
      if (syncWriteTxDepth > 0 || readSnapshotDepth > 0) {
        nestedTxSeq += 1;
        const savepoint = `almetia_nested_tx_${nestedTxSeq}`;
        rawDriver.exec(`SAVEPOINT ${savepoint}`);
        syncWriteTxDepth += 1;
        try {
          const result = fn();
          rawDriver.exec(`RELEASE SAVEPOINT ${savepoint}`);
          return result;
        } catch (error) {
          try {
            rawDriver.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
            rawDriver.exec(`RELEASE SAVEPOINT ${savepoint}`);
          } catch {}
          throw error;
        } finally {
          syncWriteTxDepth -= 1;
        }
      }
      syncWriteTxDepth += 1;
      try {
        return rawDriver.transaction(fn);
      } finally {
        syncWriteTxDepth -= 1;
      }
    },
    close() {
      rawDriver.close();
    },
  };

  function readSnapshot<T>(fn: () => T): T {
    if (
      readSnapshotDepth > 0 ||
      syncWriteTxDepth > 0 ||
      exclusiveAsyncWriteActive
    ) {
      return fn();
    }
    flushPendingStandaloneHighlights();
    rawDriver.exec("BEGIN");
    readSnapshotDepth += 1;
    try {
      const result = fn();
      rawDriver.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        rawDriver.exec("ROLLBACK");
      } catch {}
      throw error;
    } finally {
      readSnapshotDepth -= 1;
    }
  }

  const inFlightOutboxCounts = new Map<string, number>();
  const pendingStandaloneHighlights = new Map<
    string,
    PendingStandaloneHighlightEntry
  >();
  let pendingStandaloneFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let storeClosed = false;
  const closeListeners = new Set<() => void>();
  const snapshotCacheCapBytes = Math.max(
    1,
    options?.snapshotCacheCapBytes ?? DEFAULT_SNAPSHOT_CACHE_CAP_BYTES,
  );
  let pinnedDocumentId: string | null = null;

  function clearPendingStandaloneFlushTimer(): void {
    if (pendingStandaloneFlushTimer !== null) {
      clearTimeout(pendingStandaloneFlushTimer);
      pendingStandaloneFlushTimer = null;
    }
  }

  function prunePendingStandaloneHighlightsForSpace(spaceId: string): void {
    for (const [id, entry] of pendingStandaloneHighlights) {
      if (entry.spaceId !== spaceId) {
        pendingStandaloneHighlights.delete(id);
      }
    }
    if (pendingStandaloneHighlights.size === 0) {
      clearPendingStandaloneFlushTimer();
    }
  }

  function buildProvisionalProjectAttachment(
    params: UpsertStandaloneHighlightParams,
  ): ProvisionalProjectAttachment | null {
    if (
      params.projectId === undefined ||
      params.projectId === null ||
      params.projectId.trim().length === 0
    ) {
      return null;
    }
    return {
      projectId: params.projectId.trim(),
      attachedAt: normalizeComparableIso(
        params.projectAttachedAt ?? params.updatedAt,
      ),
      allowAfterTombstone: params.projectAllowAfterTombstone !== false,
      minSyncXid: null,
      minSyncSeq: null,
    };
  }

  function mergeProvisionalProjects(
    existing: ReadonlyMap<string, ProvisionalProjectAttachment> | undefined,
    next: ProvisionalProjectAttachment | null,
  ): Map<string, ProvisionalProjectAttachment> {
    const merged = new Map<string, ProvisionalProjectAttachment>(existing);
    if (next === null) {
      return merged;
    }
    const prior = merged.get(next.projectId);
    if (prior === undefined) {
      merged.set(next.projectId, next);
      return merged;
    }
    if (prior.allowAfterTombstone && !next.allowAfterTombstone) {
      return merged;
    }
    if (!prior.allowAfterTombstone && next.allowAfterTombstone) {
      merged.set(next.projectId, next);
      return merged;
    }
    merged.set(
      next.projectId,
      next.attachedAt >= prior.attachedAt ? next : prior,
    );
    return merged;
  }

  function shouldIncomingHighlightReplacePrior(
    prior: UpsertStandaloneHighlightParams,
    next: UpsertStandaloneHighlightParams,
  ): boolean {
    if (next.syncXid !== prior.syncXid) {
      return next.syncXid > prior.syncXid;
    }
    if (next.syncSeq !== prior.syncSeq) {
      return next.syncSeq > prior.syncSeq;
    }
    return (
      normalizeComparableIso(next.updatedAt) >=
      normalizeComparableIso(prior.updatedAt)
    );
  }

  function isCanonicalRevisionAtLeast(
    row: { readonly sync_xid: number; readonly sync_seq: number },
    minXid: number,
    minSeq: number,
  ): boolean {
    return (
      row.sync_xid > minXid ||
      (row.sync_xid === minXid && row.sync_seq >= minSeq)
    );
  }

  function isCanonicalRevisionAfter(
    row: { readonly sync_xid: number; readonly sync_seq: number },
    cursorXid: number,
    cursorSeq: number,
  ): boolean {
    return (
      row.sync_xid > cursorXid ||
      (row.sync_xid === cursorXid && row.sync_seq > cursorSeq)
    );
  }

  function isProjectEligibleForProvisionalHighlight(
    spaceId: string,
    attachment: ProvisionalProjectAttachment,
    highlightId: string,
  ): boolean {
    const [liveProject] = rawDriver.all(
      "select 1 as found from projects where id = ? and space_id = ? and deleted_at is null limit 1",
      [attachment.projectId, spaceId],
    );
    if (liveProject === undefined) {
      return false;
    }
    const canonicalRows = rawDriver.all(
      `select deleted_at, updated_at, sync_xid, sync_seq
       from project_items
       where space_id = ?
         and project_id = ?
         and highlight_id = ?
         and id not like ?`,
      [
        spaceId,
        attachment.projectId,
        highlightId,
        `${PROVISIONAL_HIGHLIGHT_PROJECT_ITEM_PREFIX}%`,
      ],
    );
    const attachedAtIso = normalizeComparableIso(attachment.attachedAt);
    for (const row of canonicalRows) {
      const parsed = CanonicalProjectItemRevisionRowSchema.parse(row);
      if (!attachment.allowAfterTombstone) {
        return false;
      }
      if (attachment.minSyncXid !== null && attachment.minSyncSeq !== null) {
        if (
          isCanonicalRevisionAtLeast(
            parsed,
            attachment.minSyncXid,
            attachment.minSyncSeq,
          )
        ) {
          return false;
        }
        continue;
      }
      if (normalizeComparableIso(parsed.updated_at) >= attachedAtIso) {
        return false;
      }
    }
    return true;
  }

  function upsertStandaloneHighlightInTx(
    params: PendingStandaloneHighlightEntry,
  ): boolean {
    const activeSpaceId = getActiveSpaceId();
    if (params.requireActiveSpaceMatch === true) {
      if (activeSpaceId !== params.spaceId) {
        return false;
      }
    } else if (activeSpaceId !== null && activeSpaceId !== params.spaceId) {
      return false;
    }
    let wrote = false;
    if (isPendingStandaloneHighlightEligible(params)) {
      driver.run(
        `insert into highlights (
           id, space_id, document_id, text, note, color,
           location_start, provenance, attributed_to, attributed_work,
           attributed_url, attributed_locator, converted_from_document_id,
           anchor_json, content_hash, sync_seq, sync_xid, updated_at, deleted_at
         ) values (?, ?, null, ?, ?, ?, null, ?, ?, ?, ?, ?, ?, null, ?, ?, ?, ?, null)
         on conflict(id) do update set
           document_id = excluded.document_id,
           text = excluded.text,
           note = excluded.note,
           color = excluded.color,
           location_start = excluded.location_start,
           provenance = excluded.provenance,
           attributed_to = excluded.attributed_to,
           attributed_work = excluded.attributed_work,
           attributed_url = excluded.attributed_url,
           attributed_locator = excluded.attributed_locator,
           converted_from_document_id = excluded.converted_from_document_id,
           anchor_json = excluded.anchor_json,
           content_hash = excluded.content_hash,
           sync_seq = excluded.sync_seq,
           sync_xid = excluded.sync_xid,
           updated_at = excluded.updated_at,
           deleted_at = excluded.deleted_at
         where highlights.space_id = excluded.space_id
           and (
             excluded.sync_xid > highlights.sync_xid
             or (
               excluded.sync_xid = highlights.sync_xid
               and excluded.sync_seq > highlights.sync_seq
             )
             or (
               excluded.sync_xid = highlights.sync_xid
               and excluded.sync_seq = highlights.sync_seq
               and highlights.deleted_at is null
               and (
                 excluded.sync_xid > 0
                 or excluded.sync_seq > 0
                 or excluded.updated_at >= highlights.updated_at
               )
             )
           )`,
        [
          params.id,
          params.spaceId,
          params.text,
          params.note,
          params.color,
          params.provenance,
          params.attributedTo,
          params.attributedWork,
          params.attributedUrl,
          params.attributedLocator,
          params.convertedFromDocumentId,
          params.contentHash,
          params.syncSeq,
          params.syncXid,
          normalizeComparableIso(params.updatedAt),
        ],
      );
      refreshSearchIndexInTx(driver, { highlightIds: [params.id] });
      wrote = true;
    }
    if (params.provisionalProjects.size > 0) {
      const [liveHighlight] = driver.all(
        "select 1 as found from highlights where id = ? and space_id = ? and deleted_at is null limit 1",
        [params.id, params.spaceId],
      );
      if (liveHighlight !== undefined) {
        for (const attachment of params.provisionalProjects.values()) {
          if (
            !isProjectEligibleForProvisionalHighlight(
              params.spaceId,
              attachment,
              params.id,
            )
          ) {
            continue;
          }
          driver.run(
            `insert into project_items (
               id, space_id, project_id, document_id, highlight_id, note_id,
               sync_seq, sync_xid, updated_at, deleted_at
             ) values (?, ?, ?, null, ?, null, 0, 0, ?, null)
             on conflict(id) do update set
               updated_at = excluded.updated_at,
               deleted_at = null
             where excluded.updated_at > project_items.updated_at`,
            [
              provisionalHighlightProjectItemId(
                attachment.projectId,
                params.id,
              ),
              params.spaceId,
              attachment.projectId,
              params.id,
              normalizeComparableIso(attachment.attachedAt),
            ],
          );
          const cursor = getSyncCursor();
          writeProvisionalProjectItemCausalMeta(
            params.spaceId,
            attachment.projectId,
            params.id,
            {
              localSeq: nextLocalProjectMembershipSeq(),
              minSyncXid: attachment.minSyncXid,
              minSyncSeq: attachment.minSyncSeq,
              observedCursorXid: cursor.xid,
              observedCursorSeq: cursor.seq,
            },
          );
          wrote = true;
        }
      }
    }
    return wrote;
  }

  function isPendingStandaloneHighlightSpaceEligible(
    params: UpsertStandaloneHighlightParams,
  ): boolean {
    const activeSpaceId = getActiveSpaceId();
    if (params.requireActiveSpaceMatch === true) {
      return activeSpaceId === params.spaceId;
    }
    return activeSpaceId === null || activeSpaceId === params.spaceId;
  }

  function isPendingStandaloneHighlightLiveOrAbsent(
    params: UpsertStandaloneHighlightParams,
  ): boolean {
    if (!isPendingStandaloneHighlightSpaceEligible(params)) {
      return false;
    }
    const existingRows = rawDriver.all(
      "select space_id, sync_xid, sync_seq, deleted_at, updated_at from highlights where id = ? limit 1",
      [params.id],
    );
    const existing = existingRows[0];
    if (existing === undefined) {
      return true;
    }
    const parsed = HighlightRevisionStateRowSchema.parse(existing);
    if (parsed.space_id !== params.spaceId) {
      return false;
    }
    if (parsed.deleted_at !== null) {
      return (
        params.syncXid > parsed.sync_xid ||
        (params.syncXid === parsed.sync_xid && params.syncSeq > parsed.sync_seq)
      );
    }
    return true;
  }

  function isPendingStandaloneHighlightEligible(
    params: UpsertStandaloneHighlightParams,
  ): boolean {
    if (!isPendingStandaloneHighlightSpaceEligible(params)) {
      return false;
    }
    const existingRows = rawDriver.all(
      "select space_id, sync_xid, sync_seq, deleted_at, updated_at from highlights where id = ? limit 1",
      [params.id],
    );
    const existing = existingRows[0];
    if (existing !== undefined) {
      const parsed = HighlightRevisionStateRowSchema.parse(existing);
      if (parsed.space_id !== params.spaceId) {
        return false;
      }
      if (parsed.sync_xid > params.syncXid) {
        return false;
      }
      if (
        parsed.sync_xid === params.syncXid &&
        (parsed.sync_seq > params.syncSeq ||
          (parsed.sync_seq === params.syncSeq && parsed.deleted_at !== null))
      ) {
        return false;
      }
      if (
        parsed.sync_xid === 0 &&
        parsed.sync_seq === 0 &&
        params.syncXid === 0 &&
        params.syncSeq === 0 &&
        normalizeComparableIso(params.updatedAt) <
          normalizeComparableIso(parsed.updated_at)
      ) {
        return false;
      }
    }
    return true;
  }

  function listEligibleProvisionalProjectIdsForEntry(
    entry: PendingStandaloneHighlightEntry,
  ): readonly string[] {
    if (
      entry.provisionalProjects.size === 0 ||
      !isPendingStandaloneHighlightLiveOrAbsent(entry)
    ) {
      return [];
    }
    const eligible: string[] = [];
    for (const attachment of entry.provisionalProjects.values()) {
      if (
        isProjectEligibleForProvisionalHighlight(
          entry.spaceId,
          attachment,
          entry.id,
        )
      ) {
        eligible.push(attachment.projectId);
      }
    }
    return eligible;
  }

  function schedulePendingStandaloneFlush(): void {
    if (
      storeClosed ||
      pendingStandaloneHighlights.size === 0 ||
      pendingStandaloneFlushTimer !== null
    ) {
      return;
    }
    pendingStandaloneFlushTimer = setTimeout(() => {
      pendingStandaloneFlushTimer = null;
      flushPendingStandaloneHighlights();
    }, 10);
    unrefSweepTimerIfSupported(pendingStandaloneFlushTimer);
  }

  function flushPendingStandaloneHighlights(): void {
    if (
      storeClosed ||
      pendingStandaloneHighlights.size === 0 ||
      readSnapshotDepth > 0 ||
      syncWriteTxDepth > 0 ||
      exclusiveAsyncWriteActive
    ) {
      return;
    }
    const batch = [...pendingStandaloneHighlights.entries()];
    try {
      driver.transaction(() => {
        for (const [, entry] of batch) {
          upsertStandaloneHighlightInTx(entry);
        }
      });
    } catch (error) {
      if (isTransientBusyError(error)) {
        schedulePendingStandaloneFlush();
      }
      return;
    }
    for (const [id, entry] of batch) {
      if (pendingStandaloneHighlights.get(id) === entry) {
        pendingStandaloneHighlights.delete(id);
      }
    }
    if (pendingStandaloneHighlights.size === 0) {
      clearPendingStandaloneFlushTimer();
    } else {
      schedulePendingStandaloneFlush();
    }
  }

  function isOutboxInFlight(id: string): boolean {
    return (inFlightOutboxCounts.get(id) ?? 0) > 0;
  }

  function readTableInfo(
    table: string,
  ): readonly z.infer<typeof TableInfoRowSchema>[] {
    return driver
      .all(`pragma table_info(${table})`)
      .map((row) => TableInfoRowSchema.parse(row));
  }

  function readTableColumns(table: string): Set<string> {
    return new Set(readTableInfo(table).map((row) => row.name));
  }

  function migrateHighlightsTable(): void {
    const info = readTableInfo("highlights");
    const cols = new Set(info.map((row) => row.name));
    const docIdCol = info.find((row) => row.name === "document_id");
    const needsRebuild =
      docIdCol?.notnull === 1 ||
      HIGHLIGHTS_B06_COLUMNS.some((col) => !cols.has(col));
    if (!needsRebuild) {
      return;
    }

    const selectOrNull = (col: string): string =>
      cols.has(col) ? col : "null";
    driver.exec(`
      drop table if exists highlights_b06_new;
      create table highlights_b06_new (
        id text primary key,
        space_id text not null,
        document_id text,
        text text not null,
        note text,
        color text,
        location_start text,
        provenance text,
        attributed_to text,
        attributed_work text,
        attributed_url text,
        attributed_locator text,
        converted_from_document_id text,
        anchor_json text,
        content_hash text not null,
        sync_seq integer not null,
        sync_xid integer not null default 0,
        updated_at text not null,
        deleted_at text
      );
      insert into highlights_b06_new (
        id, space_id, document_id, text, note, color, location_start,
        provenance, attributed_to, attributed_work, attributed_url,
        attributed_locator, converted_from_document_id, anchor_json,
        content_hash, sync_seq, sync_xid, updated_at, deleted_at
      )
      select
        id,
        space_id,
        document_id,
        text,
        note,
        color,
        location_start,
        ${selectOrNull("provenance")},
        ${selectOrNull("attributed_to")},
        ${selectOrNull("attributed_work")},
        ${selectOrNull("attributed_url")},
        ${selectOrNull("attributed_locator")},
        ${selectOrNull("converted_from_document_id")},
        ${selectOrNull("anchor_json")},
        content_hash,
        sync_seq,
        ${cols.has("sync_xid") ? "sync_xid" : "0"},
        updated_at,
        deleted_at
      from highlights;
      drop table highlights;
      alter table highlights_b06_new rename to highlights;
    `);
  }

  function tableExists(name: string): boolean {
    return (
      driver.all(
        "select name from sqlite_master where type = 'table' and name = ? limit 1",
        [name],
      ).length > 0
    );
  }

  function initSchema(): void {
    driver.transaction(() => {
      const hadSearchIndex = tableExists("library_search_fts");
      const hadSyncMetaTable = tableExists("sync_meta");
      const hadCaptureEventsTable = tableExists("capture_events");
      const hadKnowledgeLinksTable = tableExists("knowledge_links");
      const hadLearningEnrolmentsTable = tableExists("learning_enrolments");
      const hadReviewEventsTable = tableExists("review_events");
      driver.exec(LOCAL_SQLITE_TABLES_DDL);
      for (const table of SYNCED_TABLES) {
        const cols = readTableColumns(table);
        if (!cols.has("sync_xid")) {
          driver.exec(
            `alter table ${table} add column sync_xid integer not null default 0`,
          );
        }
      }
      const mediaCacheCols = readTableColumns("document_media_cache");
      if (mediaCacheCols.has("storage_root") === false) {
        driver.exec(
          "alter table document_media_cache add column storage_root text not null default 'cache' check(storage_root in ('cache','document'))",
        );
      }
      if (mediaCacheCols.has("revision") === false) {
        driver.exec(
          "alter table document_media_cache add column revision integer not null default 0",
        );
      }
      const pendingDeleteCols = readTableColumns("pending_media_deletes");
      for (const [col, def] of [
        ["entry_seq", "integer not null default 0"],
        ["space_id", "text"],
        ["document_id", "text"],
        ["media_id", "text"],
        ["storage_root", "text"],
        ["mime_type", "text"],
        ["byte_size", "integer"],
        ["width", "integer"],
        ["height", "integer"],
      ] as const) {
        if (pendingDeleteCols.has(col) === false) {
          driver.exec(
            `alter table pending_media_deletes add column ${col} ${def}`,
          );
        }
      }
      const mediaLeaseCols = readTableColumns("media_write_leases");
      if (mediaLeaseCols.has("liveness_socket") === false) {
        driver.exec(
          "alter table media_write_leases add column liveness_socket text",
        );
      }
      const docCols = readTableColumns("documents");
      if (!docCols.has("reading_progress")) {
        driver.exec(
          "alter table documents add column reading_progress real not null default 0",
        );
      }
      if (!docCols.has("reading_progress_unit")) {
        driver.exec(
          "alter table documents add column reading_progress_unit text not null default 'scroll'",
        );
      }
      const projectCols = readTableColumns("projects");
      if (!projectCols.has("learning_paused")) {
        driver.exec(
          "alter table projects add column learning_paused integer not null default 0",
        );
      }
      const recallCols = readTableColumns("recall_cards");
      for (const col of RECALL_CARDS_B13_COLUMNS) {
        if (!recallCols.has(col.name)) {
          driver.exec(
            `alter table recall_cards add column ${col.name} ${col.ddl}`,
          );
        }
      }
      const snapshotCols = readTableColumns("document_snapshots");
      if (!snapshotCols.has("byte_size")) {
        driver.exec(
          "alter table document_snapshots add column byte_size integer not null default 0",
        );
        driver.run(
          `update document_snapshots
           set byte_size = case
             when deleted_at is null then length(cast(markdown_content as blob))
             else 0
           end`,
        );
      }
      if (!snapshotCols.has("last_accessed_at")) {
        driver.exec(
          "alter table document_snapshots add column last_accessed_at text not null default ''",
        );
        driver.run(
          "update document_snapshots set last_accessed_at = captured_at where last_accessed_at = ''",
        );
      }
      migrateHighlightsTable();
      const outboxCols = readTableColumns("sync_outbox");
      const hadSpaceIdColumn = outboxCols.has("space_id");
      const hadLegacyUnownedColumn = outboxCols.has("legacy_unowned");
      const hadDispatchedColumn = outboxCols.has("dispatched");
      for (const col of OUTBOX_MIGRATION_COLUMNS) {
        if (!outboxCols.has(col.name)) {
          driver.exec(
            `alter table sync_outbox add column ${col.name} ${col.ddl}`,
          );
        }
      }
      if (!hadDispatchedColumn) {
        driver.run(
          "update sync_outbox set dispatched = 1 where attempt_count > 0",
        );
      }
      if (!hadSpaceIdColumn) {
        driver.run(
          "update sync_outbox set legacy_unowned = 1 where space_id = '' or space_id is null",
        );
      }
      if (!hadLegacyUnownedColumn) {
        driver.run(
          "update sync_outbox set legacy_unowned = 0 where space_id is not null and space_id <> ''",
        );
      }
      driver.run(
        "update sync_outbox set legacy_unowned = 1, space_id = '' where space_id is null",
      );
      const unkeyedOutboxRows = driver.all(
        "select id, kind, client_op_id from sync_outbox where client_op_id is null or trim(client_op_id) = ''",
      );
      for (const row of unkeyedOutboxRows) {
        const parsed = OutboxClientOpMigrationRowSchema.safeParse(row);
        if (!parsed.success) continue;
        const nextClientOpId = resolvePersistedClientOpId(
          parsed.data.id,
          parsed.data.kind,
        );
        driver.run("update sync_outbox set client_op_id = ? where id = ?", [
          nextClientOpId,
          parsed.data.id,
        ]);
      }
      const ackCols = readTableColumns("acknowledged_reviews");
      if (!ackCols.has("reviewed_sync_xid")) {
        driver.exec(
          "alter table acknowledged_reviews add column reviewed_sync_xid integer",
        );
      }
      if (!ackCols.has("reviewed_sync_seq")) {
        driver.exec(
          "alter table acknowledged_reviews add column reviewed_sync_seq integer",
        );
      }
      driver.exec(LOCAL_SQLITE_INDEXES_DDL);
      driver.exec(removalSchema);
      driver.run(
        `delete from acknowledged_reviews
         where card_id in (select id from recall_cards where mode = 'passive_resurface')`,
      );
      driver.run("delete from recall_cards where mode = 'passive_resurface'");
      const cachedSpace = resolveCachedSpace();
      if (
        hadSyncMetaTable &&
        (!hadCaptureEventsTable ||
          !hadLearningEnrolmentsTable ||
          !hadReviewEventsTable) &&
        cachedSpace.kind === "assigned"
      ) {
        const cursor = getSyncCursor();
        if (cursor.xid > 0 || cursor.seq > 0) {
          writeMeta("cursor_xid", "0");
          writeMeta("cursor_seq", "0");
        }
      }
      if (
        hadSyncMetaTable &&
        !hadKnowledgeLinksTable &&
        cachedSpace.kind === "assigned"
      ) {
        const cursor = getSyncCursor();
        if (cursor.xid > 0 || cursor.seq > 0) {
          writeMeta("cursor_xid", "0");
          writeMeta("cursor_seq", "0");
        }
      }
      if (
        cachedSpace.kind === "assigned" &&
        readTotalSnapshotBytes() > snapshotCacheCapBytes
      ) {
        evictSnapshotsToCapInTx();
      }
      if (
        (hadSearchIndex === false ||
          readMetaNumber("library_search_version") !== 1) &&
        driver.all(
          "select id from documents union all select id from highlights union all select id from notes limit 1",
        ).length > 0
      ) {
        rebuildSearchIndexInTx();
      }
    });
  }

  function rebuildSearchIndexInTx(): void {
    refreshSearchIndexInTx(driver);
    writeMeta("library_search_version", "1");
  }

  function readMetaNumber(key: string): number {
    const rows = driver.all(
      "select value from sync_meta where key = ? limit 1",
      [key],
    );
    const first = rows[0];
    if (first === undefined) return 0;
    const parsed = MetaRowSchema.parse(first);
    const n = Number(parsed.value);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  }

  function writeMeta(key: string, value: string): void {
    driver.run(
      `insert into sync_meta (key, value) values (?, ?)
       on conflict(key) do update set value = excluded.value`,
      [key, value],
    );
  }

  function getCursor(): number {
    return readMetaNumber("cursor_seq");
  }

  function getSyncCursor(): SyncCursor {
    return {
      xid: readMetaNumber("cursor_xid"),
      seq: readMetaNumber("cursor_seq"),
    };
  }

  function getActiveSpaceId(): string | null {
    const rows = driver.all(
      "select value from sync_meta where key = 'active_space_id' limit 1",
    );
    const first = rows[0];
    if (first === undefined) return null;
    const value = MetaRowSchema.parse(first).value;
    return value.length > 0 ? value : null;
  }

  function getVerifiedUserId(): string | null {
    const rows = driver.all(
      "select value from sync_meta where key = 'active_user_id' limit 1",
    );
    const first = rows[0];
    if (first === undefined) return null;
    const value = MetaRowSchema.parse(first).value;
    return value.length > 0 ? value : null;
  }

  function clearVerifiedUserId(): void {
    driver.run("delete from sync_meta where key = 'active_user_id'");
  }

  function resolveCachedSpace(): CachedSpaceState {
    const existing = getActiveSpaceId();
    if (existing !== null) {
      return { kind: "assigned", spaceId: existing };
    }

    const discoveredSpaceIds = new Set<string>();
    let hasEmptySyncedRow = false;

    for (const table of SYNCED_TABLES) {
      const rows = driver.all(`select distinct space_id from ${table}`);
      for (const row of rows) {
        const spaceId = SpaceIdRowSchema.parse(row).space_id;
        if (spaceId.length === 0) {
          hasEmptySyncedRow = true;
        } else {
          discoveredSpaceIds.add(spaceId);
        }
      }
    }

    const outboxRows = driver.all(
      "select distinct space_id from sync_outbox where space_id is not null and space_id <> ''",
    );
    for (const row of outboxRows) {
      discoveredSpaceIds.add(SpaceIdRowSchema.parse(row).space_id);
    }

    const ackRows = driver.all(
      "select distinct space_id from acknowledged_reviews where space_id is not null and space_id <> ''",
    );
    for (const row of ackRows) {
      discoveredSpaceIds.add(SpaceIdRowSchema.parse(row).space_id);
    }

    const ackEntityRows = driver.all(
      "select distinct space_id from acknowledged_entity_revisions where space_id is not null and space_id <> ''",
    );
    for (const row of ackEntityRows) {
      discoveredSpaceIds.add(SpaceIdRowSchema.parse(row).space_id);
    }

    const evictedRows = driver.all(
      "select distinct space_id from evicted_snapshots where space_id is not null and space_id <> ''",
    );
    for (const row of evictedRows) {
      discoveredSpaceIds.add(SpaceIdRowSchema.parse(row).space_id);
    }

    if (hasEmptySyncedRow) {
      return { kind: "unowned_data" };
    }

    if (discoveredSpaceIds.size > 1) {
      return {
        kind: "ambiguous",
        spaceIds: Array.from(discoveredSpaceIds).sort(),
      };
    }

    const [onlySpaceId] = Array.from(discoveredSpaceIds);
    if (onlySpaceId !== undefined) {
      writeMeta("active_space_id", onlySpaceId);
      clearVerifiedUserId();
      return { kind: "assigned", spaceId: onlySpaceId };
    }

    const cursor = getSyncCursor();
    if (cursor.xid > 0 || cursor.seq > 0) {
      return { kind: "unowned_data" };
    }

    const unownedOutboxRows = driver.all(
      "select count(*) as count from sync_outbox where legacy_unowned = 1 or space_id is null",
    );
    const unownedOutboxFirst = unownedOutboxRows[0];
    if (
      unownedOutboxFirst !== undefined &&
      CountRowSchema.parse(unownedOutboxFirst).count > 0
    ) {
      return { kind: "unowned_data" };
    }

    return { kind: "empty" };
  }

  function assignUnassignedOutboxSpace(spaceId: string): void {
    if (spaceId.length === 0) return;
    driver.run(
      "update sync_outbox set space_id = ? where space_id = '' and legacy_unowned = 0",
      [spaceId],
    );
  }

  function setActiveSpaceId(spaceId: string): void {
    const previousActiveSpaceId = getActiveSpaceId();
    writeMeta("active_space_id", spaceId);
    if (previousActiveSpaceId !== spaceId) {
      clearVerifiedUserId();
      prunePendingStandaloneHighlightsForSpace(spaceId);
    }
    assignUnassignedOutboxSpace(spaceId);
    if (previousActiveSpaceId === spaceId && spaceId.length > 0) {
      driver.run(
        "update sync_outbox set space_id = ?, legacy_unowned = 0 where (space_id = '' or space_id is null) and legacy_unowned = 1",
        [spaceId],
      );
    }
  }

  function setActiveSpaceOwner(spaceId: string, userId: string): void {
    if (spaceId.length === 0 || userId.length === 0) {
      return;
    }
    driver.transaction(() => {
      const currentSpaceId = getActiveSpaceId();
      if (currentSpaceId !== null && currentSpaceId !== spaceId) {
        return;
      }
      const currentUserId = getVerifiedUserId();
      if (currentUserId !== null && currentUserId !== userId) {
        return;
      }
      if (currentSpaceId === null) {
        const cachedSpace = resolveCachedSpace();
        if (
          cachedSpace.kind === "ambiguous" ||
          cachedSpace.kind === "unowned_data" ||
          (cachedSpace.kind === "assigned" && cachedSpace.spaceId !== spaceId)
        ) {
          return;
        }
        setActiveSpaceId(spaceId);
      }
      writeMeta("active_user_id", userId);
    });
  }

  function countTable(table: "documents" | "highlights" | "notes"): number {
    const rows = driver.all(
      `select count(*) as count from retained_${table} where deleted_at is null`,
    );
    const first = rows[0];
    if (first === undefined) return 0;
    return CountRowSchema.parse(first).count;
  }

  function countAllRows(
    table:
      | "documents"
      | "document_snapshots"
      | "highlights"
      | "recall_cards"
      | "notes"
      | "knowledge_links"
      | "projects"
      | "project_items"
      | "capture_events"
      | "learning_enrolments"
      | "review_events"
      | "sync_meta"
      | "sync_outbox",
  ): number {
    const rows = driver.all(`select count(*) as count from ${table}`);
    const first = rows[0];
    if (first === undefined) return 0;
    return CountRowSchema.parse(first).count;
  }

  function getTableRowCounts(): LocalTableCounts {
    return {
      documents: countAllRows("documents"),
      documentSnapshots: countAllRows("document_snapshots"),
      highlights: countAllRows("highlights"),
      recallCards: countAllRows("recall_cards"),
      notes: countAllRows("notes"),
      knowledgeLinks: countAllRows("knowledge_links"),
      projects: countAllRows("projects"),
      projectItems: countAllRows("project_items"),
      captureEvents: countAllRows("capture_events"),
      learningEnrolments: countAllRows("learning_enrolments"),
      reviewEvents: countAllRows("review_events"),
      syncMeta: countAllRows("sync_meta"),
      syncOutbox: countAllRows("sync_outbox"),
    };
  }

  function getStats(): SyncCursorState {
    return {
      cursorSeq: getCursor(),
      documentsCount: countTable("documents"),
      highlightsCount: countTable("highlights"),
      notesCount: countTable("notes"),
    };
  }

  function getSyncState(): SyncState {
    const stats = getStats();
    return {
      cursor: getSyncCursor(),
      activeSpaceId: getActiveSpaceId(),
      documentsCount: stats.documentsCount,
      highlightsCount: stats.highlightsCount,
      notesCount: stats.notesCount,
    };
  }

  function parseJsonNumberArray(raw: string): readonly number[] {
    try {
      const parsed = NumberArraySchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : [];
    } catch {
      return [];
    }
  }

  function parseJsonStringArray(raw: string): readonly string[] {
    try {
      const parsed = StringArraySchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : [];
    } catch {
      return [];
    }
  }

  function parseAcknowledgedEntityRevisionRow(
    row: unknown,
  ): AcknowledgedEntityRevision {
    const parsed = AcknowledgedEntityRevisionRowSchema.parse(row);
    return {
      entityKey: parsed.entity_key,
      spaceId: parsed.space_id,
      knownBaseSeqs: parseJsonNumberArray(parsed.known_base_seqs_json),
      knownBaseUpdatedAts: parseJsonStringArray(
        parsed.known_base_updated_ats_json,
      ),
      latestSyncSeq: parsed.latest_sync_seq,
      latestUpdatedAt: parsed.latest_updated_at,
      acknowledgedAt: parsed.acknowledged_at,
    };
  }

  function readAcknowledgedEntityRevision(
    entityKey: string,
  ): AcknowledgedEntityRevision | null {
    const rows = driver.all(
      `select
         entity_key, space_id, known_base_seqs_json, known_base_updated_ats_json,
         latest_sync_seq, latest_updated_at, acknowledged_at
       from acknowledged_entity_revisions
       where entity_key = ?
       limit 1`,
      [entityKey],
    );
    const first = rows[0];
    return first === undefined
      ? null
      : parseAcknowledgedEntityRevisionRow(first);
  }

  function clearAcknowledgedEntityRevision(
    entityKey: string,
    onlyIfServerNewerThan?: {
      readonly syncSeq?: number | undefined;
      readonly updatedAt?: string | undefined;
    },
  ): void {
    if (onlyIfServerNewerThan === undefined) {
      driver.run(
        "delete from acknowledged_entity_revisions where entity_key = ?",
        [entityKey],
      );
      return;
    }
    const existing = readAcknowledgedEntityRevision(entityKey);
    if (existing === null) return;
    if (
      existing.latestSyncSeq !== null &&
      onlyIfServerNewerThan.syncSeq !== undefined
    ) {
      if (onlyIfServerNewerThan.syncSeq > existing.latestSyncSeq) {
        driver.run(
          "delete from acknowledged_entity_revisions where entity_key = ?",
          [entityKey],
        );
      }
      return;
    }
    if (
      existing.latestUpdatedAt !== null &&
      onlyIfServerNewerThan.updatedAt !== undefined
    ) {
      const existingMs = Date.parse(existing.latestUpdatedAt);
      const serverMs = Date.parse(onlyIfServerNewerThan.updatedAt);
      if (
        Number.isFinite(existingMs) &&
        Number.isFinite(serverMs) &&
        serverMs > existingMs
      ) {
        driver.run(
          "delete from acknowledged_entity_revisions where entity_key = ?",
          [entityKey],
        );
      }
    }
  }

  function pruneAcknowledgedEntityFromDelta(params: {
    readonly entityKey: string;
    readonly syncSeq: number;
    readonly updatedAt: string;
    readonly deletedAt: string | null;
  }): void {
    if (params.deletedAt !== null) {
      clearAcknowledgedEntityRevision(params.entityKey);
      return;
    }
    clearAcknowledgedEntityRevision(params.entityKey, {
      syncSeq: params.syncSeq,
      updatedAt: params.updatedAt,
    });
  }

  function readLocalEntityRevision(params: {
    readonly target: AcknowledgedEntityTarget;
    readonly spaceId: string;
    readonly serverRecordId?: string | undefined;
  }): z.infer<typeof LocalEntityRevisionRowSchema> | null {
    const { target, spaceId, serverRecordId } = params;
    let rows: readonly unknown[];
    switch (target.kind) {
      case "document":
        rows =
          spaceId.length > 0
            ? driver.all(
                "select id, sync_seq, sync_xid from documents where id = ? and space_id = ? and deleted_at is null limit 1",
                [target.id, spaceId],
              )
            : driver.all(
                "select id, sync_seq, sync_xid from documents where id = ? and deleted_at is null limit 1",
                [target.id],
              );
        break;
      case "project":
        rows =
          spaceId.length > 0
            ? driver.all(
                "select id, sync_seq, sync_xid from projects where id = ? and space_id = ? and deleted_at is null limit 1",
                [target.id, spaceId],
              )
            : driver.all(
                "select id, sync_seq, sync_xid from projects where id = ? and deleted_at is null limit 1",
                [target.id],
              );
        break;
      case "highlight":
        rows =
          spaceId.length > 0
            ? driver.all(
                "select id, sync_seq, sync_xid from highlights where id = ? and space_id = ? and deleted_at is null limit 1",
                [target.id, spaceId],
              )
            : driver.all(
                "select id, sync_seq, sync_xid from highlights where id = ? and deleted_at is null limit 1",
                [target.id],
              );
        break;
      case "note": {
        const lookupId = target.id ?? serverRecordId;
        if (lookupId !== undefined && lookupId.length > 0) {
          rows =
            spaceId.length > 0
              ? driver.all(
                  "select id, sync_seq, sync_xid from notes where id = ? and space_id = ? and deleted_at is null limit 1",
                  [lookupId, spaceId],
                )
              : driver.all(
                  "select id, sync_seq, sync_xid from notes where id = ? and deleted_at is null limit 1",
                  [lookupId],
                );
          if (rows.length === 0) {
            rows =
              spaceId.length > 0
                ? driver.all(
                    "select id, sync_seq, sync_xid from notes where slug = ? and space_id = ? and deleted_at is null limit 1",
                    [target.slug, spaceId],
                  )
                : driver.all(
                    "select id, sync_seq, sync_xid from notes where slug = ? and deleted_at is null limit 1",
                    [target.slug],
                  );
          }
        } else {
          rows =
            spaceId.length > 0
              ? driver.all(
                  "select id, sync_seq, sync_xid from notes where slug = ? and space_id = ? and deleted_at is null limit 1",
                  [target.slug, spaceId],
                )
              : driver.all(
                  "select id, sync_seq, sync_xid from notes where slug = ? and deleted_at is null limit 1",
                  [target.slug],
                );
        }
        break;
      }
      case "learning_enrolment": {
        const subjectColumn =
          target.subjectKind === "highlight" ? "highlight_id" : "note_id";
        rows =
          spaceId.length > 0
            ? driver.all(
                `select id, sync_seq, sync_xid from learning_enrolments where ${subjectColumn} = ? and space_id = ? and deleted_at is null limit 1`,
                [target.subjectId, spaceId],
              )
            : driver.all(
                `select id, sync_seq, sync_xid from learning_enrolments where ${subjectColumn} = ? and deleted_at is null limit 1`,
                [target.subjectId],
              );
        break;
      }
      default: {
        const unhandled: never = target;
        return unhandled;
      }
    }
    const first = rows[0];
    return first === undefined
      ? null
      : LocalEntityRevisionRowSchema.parse(first);
  }

  function applyAcknowledgedEntityProjection(params: {
    readonly target: AcknowledgedEntityTarget;
    readonly spaceId: string;
    readonly serverRecord: Record<string, unknown>;
    readonly revision: z.infer<typeof ServerRecordRevisionUpdateSchema>;
  }): number | null {
    const localRow = readLocalEntityRevision({
      target: params.target,
      spaceId: params.spaceId,
      serverRecordId: params.revision.id,
    });
    if (localRow === null) {
      if (params.target.kind === "note") {
        const patch = NoteProjectionPatchSchema.safeParse(params.serverRecord);
        const noteId = patch.success
          ? (patch.data.id ?? params.revision.id)
          : params.revision.id;
        if (
          patch.success &&
          noteId !== undefined &&
          patch.data.title !== undefined &&
          patch.data.bodyMarkdown !== undefined &&
          params.revision.syncSeq !== undefined
        ) {
          const noteSpaceId = patch.data.spaceId ?? params.spaceId;
          const noteSlug = patch.data.slug ?? params.target.slug;
          const updatedAt =
            params.revision.updatedAt ?? new Date().toISOString();
          driver.run(
            `insert into notes (
               id, space_id, title, slug, body_markdown,
               sync_seq, sync_xid, updated_at, deleted_at
             ) values (?, ?, ?, ?, ?, ?, ?, ?, null)
             on conflict(id) do update set
               title = excluded.title,
               slug = excluded.slug,
               body_markdown = excluded.body_markdown,
               sync_seq = excluded.sync_seq,
               sync_xid = excluded.sync_xid,
               updated_at = excluded.updated_at,
               deleted_at = null
             where excluded.sync_seq >= notes.sync_seq`,
            [
              noteId,
              noteSpaceId,
              patch.data.title,
              noteSlug,
              patch.data.bodyMarkdown,
              params.revision.syncSeq,
              patch.data.syncXid ?? 0,
              updatedAt,
            ],
          );
          refreshSearchIndexInTx(driver, { noteIds: [noteId] });
          return 0;
        }
      }
      return null;
    }
    const nextSyncSeq = params.revision.syncSeq;
    if (nextSyncSeq === undefined || nextSyncSeq <= localRow.sync_seq) {
      return localRow.sync_seq;
    }
    const updates: string[] = ["sync_seq = ?"];
    const updateParams: SqliteParam[] = [nextSyncSeq];
    if (params.revision.updatedAt !== undefined) {
      updates.push("updated_at = ?");
      updateParams.push(params.revision.updatedAt);
    }

    switch (params.target.kind) {
      case "document": {
        const patch = DocumentProjectionPatchSchema.safeParse(
          params.serverRecord,
        );
        if (patch.success) {
          if (patch.data.title !== undefined) {
            updates.push("title = ?");
            updateParams.push(patch.data.title);
          }
          if (patch.data.readingStatus !== undefined) {
            updates.push("reading_status = ?");
            updateParams.push(patch.data.readingStatus);
          }
          if (patch.data.brainStatus !== undefined) {
            updates.push("brain_status = ?");
            updateParams.push(patch.data.brainStatus);
          }
          if (patch.data.fetchStatus !== undefined) {
            updates.push("fetch_status = ?");
            updateParams.push(patch.data.fetchStatus);
          }
          if (patch.data.readingProgress !== undefined) {
            updates.push("reading_progress = ?");
            updateParams.push(patch.data.readingProgress);
          }
          if (patch.data.readingProgressUnit !== undefined) {
            updates.push("reading_progress_unit = ?");
            updateParams.push(patch.data.readingProgressUnit);
          }
        }
        updateParams.push(localRow.id);
        driver.run(
          `update documents set ${updates.join(", ")} where id = ?`,
          updateParams,
        );
        refreshSearchIndexInTx(driver, { documentIds: [localRow.id] });
        break;
      }
      case "project": {
        const patch = ProjectProjectionPatchSchema.safeParse(
          params.serverRecord,
        );
        if (patch.success) {
          if (patch.data.name !== undefined) {
            updates.push("name = ?");
            updateParams.push(patch.data.name);
          }
          if (patch.data.descriptionMarkdown !== undefined) {
            updates.push("description_markdown = ?");
            updateParams.push(patch.data.descriptionMarkdown);
          }
          if (patch.data.status !== undefined) {
            updates.push("status = ?");
            updateParams.push(patch.data.status);
          }
          if (patch.data.learningPaused !== undefined) {
            updates.push("learning_paused = ?");
            updateParams.push(patch.data.learningPaused ? 1 : 0);
          }
        }
        updateParams.push(localRow.id);
        driver.run(
          `update projects set ${updates.join(", ")} where id = ?`,
          updateParams,
        );
        break;
      }
      case "highlight": {
        const patch = HighlightProjectionPatchSchema.safeParse(
          params.serverRecord,
        );
        if (patch.success) {
          if (patch.data.text !== undefined) {
            updates.push("text = ?");
            updateParams.push(patch.data.text);
          }
          if (patch.data.note !== undefined) {
            updates.push("note = ?");
            updateParams.push(patch.data.note);
          }
          if (patch.data.color !== undefined) {
            updates.push("color = ?");
            updateParams.push(patch.data.color);
          }
          if (patch.data.locationStart !== undefined) {
            updates.push("location_start = ?");
            updateParams.push(patch.data.locationStart);
          }
          if (patch.data.provenance !== undefined) {
            updates.push("provenance = ?");
            updateParams.push(patch.data.provenance);
          }
          if (patch.data.attributedTo !== undefined) {
            updates.push("attributed_to = ?");
            updateParams.push(patch.data.attributedTo);
          }
          if (patch.data.attributedWork !== undefined) {
            updates.push("attributed_work = ?");
            updateParams.push(patch.data.attributedWork);
          }
          if (patch.data.attributedUrl !== undefined) {
            updates.push("attributed_url = ?");
            updateParams.push(patch.data.attributedUrl);
          }
          if (patch.data.attributedLocator !== undefined) {
            updates.push("attributed_locator = ?");
            updateParams.push(patch.data.attributedLocator);
          }
        }
        updateParams.push(localRow.id);
        driver.run(
          `update highlights set ${updates.join(", ")} where id = ?`,
          updateParams,
        );
        refreshSearchIndexInTx(driver, { highlightIds: [localRow.id] });
        break;
      }
      case "note": {
        const patch = NoteProjectionPatchSchema.safeParse(params.serverRecord);
        if (patch.success) {
          if (patch.data.title !== undefined) {
            updates.push("title = ?");
            updateParams.push(patch.data.title);
          }
          if (patch.data.slug !== undefined) {
            updates.push("slug = ?");
            updateParams.push(patch.data.slug);
          }
          if (patch.data.bodyMarkdown !== undefined) {
            updates.push("body_markdown = ?");
            updateParams.push(patch.data.bodyMarkdown);
          }
        }
        updateParams.push(localRow.id);
        driver.run(
          `update notes set ${updates.join(", ")} where id = ?`,
          updateParams,
        );
        refreshSearchIndexInTx(driver, { noteIds: [localRow.id] });
        break;
      }
      case "learning_enrolment": {
        const status =
          params.serverRecord.status === "active" ||
          params.serverRecord.status === "paused"
            ? params.serverRecord.status
            : undefined;
        if (status !== undefined) {
          updates.push("status = ?");
          updateParams.push(status);
        }
        updateParams.push(localRow.id);
        driver.run(
          `update learning_enrolments set ${updates.join(", ")} where id = ?`,
          updateParams,
        );
        break;
      }
      default: {
        const unhandled: never = params.target;
        return unhandled;
      }
    }

    return localRow.sync_seq;
  }

  function recordAcknowledgedEntityRevisionInTx(params: {
    readonly entityKey: string;
    readonly spaceId: string;
    readonly acknowledgedAtIso: string;
    readonly baseSyncSeq?: number | undefined;
    readonly baseUpdatedAt?: string | undefined;
    readonly nextSyncSeq?: number | undefined;
    readonly nextUpdatedAt?: string | undefined;
    readonly preUpdateLocalSyncSeq: number | null;
  }): AcknowledgedEntityRevision | null {
    const hasBaseGuard =
      params.baseSyncSeq !== undefined ||
      (params.baseUpdatedAt !== undefined && params.baseUpdatedAt.length > 0);
    if (!hasBaseGuard) {
      clearAcknowledgedEntityRevision(params.entityKey);
      return null;
    }
    const { nextSyncSeq, nextUpdatedAt } = params;
    if (nextSyncSeq === undefined && nextUpdatedAt === undefined) {
      return readAcknowledgedEntityRevision(params.entityKey);
    }

    const existingAck = readAcknowledgedEntityRevision(params.entityKey);

    if (
      existingAck === null &&
      params.preUpdateLocalSyncSeq !== null &&
      nextSyncSeq !== undefined &&
      params.preUpdateLocalSyncSeq > nextSyncSeq
    ) {
      return null;
    }

    const existingMs =
      existingAck?.latestUpdatedAt !== null &&
      existingAck?.latestUpdatedAt !== undefined
        ? Date.parse(existingAck.latestUpdatedAt)
        : Number.NaN;
    const nextMs =
      nextUpdatedAt !== undefined ? Date.parse(nextUpdatedAt) : Number.NaN;

    if (existingAck !== null) {
      const isOlderOrSameSeq =
        existingAck.latestSyncSeq !== null &&
        nextSyncSeq !== undefined &&
        nextSyncSeq <= existingAck.latestSyncSeq;
      const isOlderOrSameTimestamp =
        existingAck.latestSyncSeq === null &&
        nextSyncSeq === undefined &&
        Number.isFinite(existingMs) &&
        Number.isFinite(nextMs) &&
        nextMs <= existingMs;
      if (isOlderOrSameSeq || isOlderOrSameTimestamp) {
        return existingAck;
      }
    }

    const seqChains =
      existingAck !== null &&
      existingAck.latestSyncSeq !== null &&
      params.baseSyncSeq !== undefined &&
      (params.baseSyncSeq === existingAck.latestSyncSeq ||
        existingAck.knownBaseSeqs.includes(params.baseSyncSeq));
    const nextKnownBaseSeqs = new Set<number>(
      seqChains ? existingAck.knownBaseSeqs : [],
    );
    if (seqChains && existingAck.latestSyncSeq !== null) {
      nextKnownBaseSeqs.add(existingAck.latestSyncSeq);
    }
    if (params.baseSyncSeq !== undefined) {
      nextKnownBaseSeqs.add(params.baseSyncSeq);
    }

    const updatedAtChains =
      existingAck !== null &&
      existingAck.latestUpdatedAt !== null &&
      params.baseUpdatedAt !== undefined &&
      (params.baseUpdatedAt === existingAck.latestUpdatedAt ||
        existingAck.knownBaseUpdatedAts.includes(params.baseUpdatedAt));
    const nextKnownBaseUpdatedAts = new Set<string>(
      updatedAtChains ? existingAck.knownBaseUpdatedAts : [],
    );
    if (updatedAtChains && existingAck.latestUpdatedAt !== null) {
      nextKnownBaseUpdatedAts.add(existingAck.latestUpdatedAt);
    }
    if (params.baseUpdatedAt !== undefined && params.baseUpdatedAt.length > 0) {
      nextKnownBaseUpdatedAts.add(params.baseUpdatedAt);
    }

    const nextLatestSyncSeq =
      nextSyncSeq ?? (seqChains ? existingAck.latestSyncSeq : null);
    const nextLatestUpdatedAt =
      nextUpdatedAt !== undefined &&
      (existingAck === null ||
        existingAck.latestUpdatedAt === null ||
        !updatedAtChains ||
        (Number.isFinite(nextMs) &&
          (!Number.isFinite(existingMs) || nextMs >= existingMs)))
        ? nextUpdatedAt
        : updatedAtChains
          ? existingAck.latestUpdatedAt
          : null;

    const sortedKnownBaseSeqs = Array.from(nextKnownBaseSeqs).sort(
      (left, right) => left - right,
    );
    const sortedKnownBaseUpdatedAts = Array.from(
      nextKnownBaseUpdatedAts,
    ).sort();

    driver.run(
      `insert into acknowledged_entity_revisions (
         entity_key, space_id, known_base_seqs_json, known_base_updated_ats_json,
         latest_sync_seq, latest_updated_at, acknowledged_at
       ) values (?, ?, ?, ?, ?, ?, ?)
       on conflict(entity_key) do update set
         space_id = excluded.space_id,
         known_base_seqs_json = excluded.known_base_seqs_json,
         known_base_updated_ats_json = excluded.known_base_updated_ats_json,
         latest_sync_seq = excluded.latest_sync_seq,
         latest_updated_at = excluded.latest_updated_at,
         acknowledged_at = excluded.acknowledged_at`,
      [
        params.entityKey,
        params.spaceId,
        JSON.stringify(sortedKnownBaseSeqs),
        JSON.stringify(sortedKnownBaseUpdatedAts),
        nextLatestSyncSeq,
        nextLatestUpdatedAt,
        params.acknowledgedAtIso,
      ],
    );
    driver.run(
      `delete from acknowledged_entity_revisions
       where entity_key not in (
         select entity_key
         from acknowledged_entity_revisions
         order by acknowledged_at desc, entity_key desc
         limit ?
       )`,
      [MAX_ACKNOWLEDGED_ENTITY_REVISIONS],
    );

    return {
      entityKey: params.entityKey,
      spaceId: params.spaceId,
      knownBaseSeqs: sortedKnownBaseSeqs,
      knownBaseUpdatedAts: sortedKnownBaseUpdatedAts,
      latestSyncSeq: nextLatestSyncSeq,
      latestUpdatedAt: nextLatestUpdatedAt,
      acknowledgedAt: params.acknowledgedAtIso,
    };
  }

  function acknowledgeEntityOutboxItem(
    params: AcknowledgeEntityOutboxItemParams,
  ): AcknowledgedEntityRevision | null {
    return driver.transaction(() => {
      let acknowledgedHighlightClientOpId: string | null = null;
      if (params.target.kind === "highlight" && params.outboxId.length > 0) {
        const [opMetaRow] = driver.all(
          "select client_op_id from sync_outbox where id = ? limit 1",
          [params.outboxId],
        );
        if (opMetaRow !== undefined) {
          acknowledgedHighlightClientOpId = z
            .object({ client_op_id: z.string().nullable() })
            .parse(opMetaRow).client_op_id;
        }
      }
      driver.run("delete from sync_outbox where id = ?", [params.outboxId]);
      const entityKey = formatAcknowledgedEntityKey(params.target);
      const parsedRevision =
        params.serverRecord !== undefined
          ? ServerRecordRevisionUpdateSchema.safeParse(params.serverRecord)
          : null;
      const revision =
        parsedRevision?.success === true ? parsedRevision.data : null;

      if (
        params.target.kind === "highlight" &&
        params.spaceId.length > 0 &&
        revision !== null &&
        revision.syncSeq !== undefined &&
        revision.syncSeq > 0
      ) {
        const serverRecordNote =
          params.serverRecord !== undefined && "note" in params.serverRecord
            ? typeof params.serverRecord.note === "string"
              ? params.serverRecord.note
              : params.serverRecord.note === null
                ? null
                : undefined
            : undefined;
        const opRevPayload = JSON.stringify({
          entityId: params.target.id,
          syncSeq: revision.syncSeq,
          updatedAt: revision.updatedAt ?? null,
          ...(serverRecordNote !== undefined ? { note: serverRecordNote } : {}),
        });
        const opKeys = new Set<string>();
        if (params.outboxId.length > 0) opKeys.add(params.outboxId);
        if (
          acknowledgedHighlightClientOpId !== null &&
          acknowledgedHighlightClientOpId.length > 0
        ) {
          opKeys.add(acknowledgedHighlightClientOpId);
        }
        for (const opKey of opKeys) {
          writeMeta(
            `acknowledged_highlight_op_revision:${params.spaceId}:${opKey}`,
            opRevPayload,
          );
        }
      }

      let preUpdateLocalSyncSeq: number | null = null;
      if (
        params.serverRecord !== undefined &&
        revision !== null &&
        (revision.syncSeq !== undefined || revision.updatedAt !== undefined)
      ) {
        preUpdateLocalSyncSeq = applyAcknowledgedEntityProjection({
          target: params.target,
          spaceId: params.spaceId,
          serverRecord: params.serverRecord,
          revision,
        });
      }

      if (params.target.kind === "note") {
        const acknowledgedNoteId =
          params.target.id ??
          (typeof params.serverRecord?.id === "string" &&
          params.serverRecord.id.length > 0
            ? params.serverRecord.id
            : undefined);
        if (acknowledgedNoteId !== undefined) {
          const successorRows = driver
            .all(
              `select id, payload_json
               from sync_outbox
               where kind = 'note.upsert'
                 and supersedes_op_id = ?`,
              [params.outboxId],
            )
            .map((row) =>
              z.object({ id: z.string(), payload_json: z.string() }).parse(row),
            );
          for (const successor of successorRows) {
            let parsedRaw: unknown;
            try {
              parsedRaw = JSON.parse(successor.payload_json);
            } catch {
              continue;
            }
            const parsedRecord = OutboxPayloadRecordSchema.safeParse(parsedRaw);
            if (!parsedRecord.success) continue;
            const { createOnly: _droppedCreateOnly, ...restPayload } =
              parsedRecord.data;
            const candidatePayload: Record<string, unknown> = {
              ...restPayload,
              noteId: acknowledgedNoteId,
              ...(revision?.syncSeq !== undefined
                ? { baseSyncSeq: revision.syncSeq }
                : {}),
              ...(revision?.updatedAt !== undefined
                ? { baseUpdatedAt: revision.updatedAt }
                : {}),
            };
            const validated =
              NoteUpsertSyncOpSchema.safeParse(candidatePayload);
            if (!validated.success) continue;
            driver.run(
              `update sync_outbox
               set payload_json = ?, supersedes_op_id = null
               where id = ?`,
              [JSON.stringify(validated.data), successor.id],
            );
          }
        }
      }

      return recordAcknowledgedEntityRevisionInTx({
        entityKey,
        spaceId: params.spaceId,
        acknowledgedAtIso: params.acknowledgedAtIso,
        baseSyncSeq: params.baseSyncSeq,
        baseUpdatedAt: params.baseUpdatedAt,
        nextSyncSeq: revision?.syncSeq,
        nextUpdatedAt: revision?.updatedAt,
        preUpdateLocalSyncSeq,
      });
    });
  }

  function listAcknowledgedEntityRevisions(
    spaceId?: string,
  ): readonly AcknowledgedEntityRevision[] {
    const rows =
      spaceId !== undefined && spaceId.length > 0
        ? driver.all(
            `select
               entity_key, space_id, known_base_seqs_json, known_base_updated_ats_json,
               latest_sync_seq, latest_updated_at, acknowledged_at
             from acknowledged_entity_revisions
             where space_id = ? or space_id = ''`,
            [spaceId],
          )
        : driver.all(
            `select
               entity_key, space_id, known_base_seqs_json, known_base_updated_ats_json,
               latest_sync_seq, latest_updated_at, acknowledged_at
             from acknowledged_entity_revisions`,
          );
    return rows.map((row) => parseAcknowledgedEntityRevisionRow(row));
  }

  const liveMedia = `select m.* from document_media_cache m
    join documents d on d.id=m.document_id and d.space_id=m.space_id
    where m.evicted_at is null and m.local_path is not null and d.deleted_at is null
      and exists (select 1 from document_snapshots s where s.document_id=m.document_id
        and s.space_id=m.space_id and s.deleted_at is null)`;

  function readTotalMediaBytes(spaceId?: string, pinnedOnly = false): number {
    const [row] = driver.all(
      `select coalesce(sum(media_bytes), 0) as total_bytes from (
         select m.local_path, max(m.byte_size) as media_bytes
         from (${liveMedia}) m
         where (? is null or m.space_id = ?)
         group by m.local_path
         ${pinnedOnly ? "having max(m.document_id in (select document_id from pinned_offline_documents))" : ""}
       )`,
      [spaceId ?? null, spaceId ?? null],
    );
    return TotalBytesRowSchema.parse(row).total_bytes;
  }

  function hasLiveMediaPathReference(localPath: string): boolean {
    return (
      driver.all(`select 1 from (${liveMedia}) where local_path = ? limit 1`, [
        localPath,
      ]).length > 0
    );
  }

  const PendingMediaDeleteRowSchema = z.object({
    local_path: z.string(),
  });

  interface PendingMediaDeleteProvenance {
    readonly spaceId: string;
    readonly documentId: string;
    readonly mediaId: string;
    readonly storageRoot: MediaStorageRoot;
    readonly mimeType: string;
    readonly byteSize: number;
    readonly width: number | null;
    readonly height: number | null;
  }

  function nextPendingMediaDeleteSeqInTx(): number {
    const metaRow = driver.all(
      "select value from sync_meta where key = 'pending_media_delete_seq' limit 1",
    )[0];
    const parsedMeta =
      metaRow !== undefined &&
      typeof metaRow === "object" &&
      metaRow !== null &&
      "value" in metaRow &&
      typeof metaRow.value === "string"
        ? Number.parseInt(metaRow.value, 10)
        : 0;
    const currentMeta =
      Number.isFinite(parsedMeta) && parsedMeta > 0 ? parsedMeta : 0;
    const maxRow = driver.all(
      "select coalesce(max(entry_seq), 0) as max_seq from pending_media_deletes",
    )[0];
    const currentMax =
      maxRow !== undefined &&
      typeof maxRow === "object" &&
      maxRow !== null &&
      "max_seq" in maxRow &&
      typeof maxRow.max_seq === "number" &&
      Number.isFinite(maxRow.max_seq)
        ? maxRow.max_seq
        : 0;
    const nextSeq = Math.max(currentMeta, currentMax) + 1;
    driver.run(
      `insert into sync_meta (key, value) values ('pending_media_delete_seq', ?)
       on conflict(key) do update set value = excluded.value`,
      [String(nextSeq)],
    );
    return nextSeq;
  }

  function queueUnreferencedMediaInTx(
    localPath: string,
    queuedAt: string,
    provenance?: PendingMediaDeleteProvenance,
  ): number | null {
    if (hasLiveMediaPathReference(localPath)) return null;
    const entrySeq = nextPendingMediaDeleteSeqInTx();
    driver.run(
      `insert into pending_media_deletes (
         local_path, queued_at, entry_seq, space_id, document_id, media_id,
         storage_root, mime_type, byte_size, width, height
       )
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(local_path) do update set
         queued_at = excluded.queued_at,
         entry_seq = excluded.entry_seq,
         space_id = coalesce(excluded.space_id, pending_media_deletes.space_id),
         document_id = coalesce(excluded.document_id, pending_media_deletes.document_id),
         media_id = coalesce(excluded.media_id, pending_media_deletes.media_id),
         storage_root = coalesce(excluded.storage_root, pending_media_deletes.storage_root),
         mime_type = coalesce(excluded.mime_type, pending_media_deletes.mime_type),
         byte_size = coalesce(excluded.byte_size, pending_media_deletes.byte_size),
         width = coalesce(excluded.width, pending_media_deletes.width),
         height = coalesce(excluded.height, pending_media_deletes.height)`,
      [
        localPath,
        queuedAt,
        entrySeq,
        provenance?.spaceId ?? null,
        provenance?.documentId ?? null,
        provenance?.mediaId ?? null,
        provenance?.storageRoot ?? null,
        provenance?.mimeType ?? null,
        provenance?.byteSize ?? null,
        provenance?.width ?? null,
        provenance?.height ?? null,
      ],
    );
    return entrySeq;
  }

  function listPendingMediaDeletes(): readonly string[] {
    return driver
      .all(
        `select p.local_path
         from pending_media_deletes p
         where not exists (select 1 from (${liveMedia}) m where m.local_path=p.local_path)
         order by p.queued_at asc, p.local_path asc`,
      )
      .map((row) => PendingMediaDeleteRowSchema.parse(row).local_path);
  }

  function listPendingMediaDeleteEntries(): readonly LocalPendingMediaDeleteRow[] {
    return driver
      .all(
        `select p.local_path, p.queued_at, p.entry_seq, p.space_id, p.document_id, p.media_id,
                p.storage_root, p.mime_type, p.byte_size, p.width, p.height
         from pending_media_deletes p
         where not exists (select 1 from (${liveMedia}) m where m.local_path=p.local_path)
         order by p.queued_at asc, p.local_path asc`,
      )
      .map((row) => LocalPendingMediaDeleteRowSchema.parse(row));
  }

  const PendingMediaDeleteEntrySeqRowSchema = z.object({
    entry_seq: z.number().int().nonnegative(),
  });

  const MediaPathDeleteGuardRowSchema = z.object({
    is_live: z.number().int(),
    entry_seq: z.number().int().nonnegative().nullable(),
  });

  const MediaPathCommitSeqRowSchema = z.object({
    commit_seq: z.number().int().nonnegative(),
  });

  const MediaWriteLeaseRowSchema = z.object({
    lease_id: z.string().min(1),
    local_path: z.string().min(1),
    owner_pid: z.number().int().nullable(),
    owner_instance_id: z.string(),
    acquired_at: z.string(),
    liveness_socket: z.string().nullable().optional().default(null),
  });

  const localLeaseSockets = new Map<string, string>();
  const DEFAULT_UNKNOWN_PID_LEASE_TTL_MS = 5 * 60 * 1000;

  function releaseLocalLeaseSocket(leaseId: string): void {
    const socketPath = localLeaseSockets.get(leaseId);
    if (socketPath === undefined) {
      return;
    }
    localLeaseSockets.delete(leaseId);
    rawDriver.leaseLiveness?.release(socketPath);
  }

  function defaultIsPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) {
      return false;
    }
    if (typeof process === "undefined" || typeof process.kill !== "function") {
      return false;
    }
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (
        typeof error === "object" &&
        error !== null &&
        Reflect.get(error, "code") === "EPERM"
      );
    }
  }

  async function isMediaWriteLeaseRowAlive(
    row: z.infer<typeof MediaWriteLeaseRowSchema>,
    checkOptions?: ActiveMediaWriteLeaseCheckOptions,
  ): Promise<boolean> {
    if (row.liveness_socket !== null && rawDriver.leaseLiveness !== undefined) {
      return await rawDriver.leaseLiveness.isAlive(row.liveness_socket);
    }
    if (
      checkOptions?.currentOwnerInstanceId !== undefined &&
      row.owner_instance_id === checkOptions.currentOwnerInstanceId
    ) {
      if (checkOptions.liveLocalLeaseIds !== undefined) {
        return checkOptions.liveLocalLeaseIds.has(row.lease_id);
      }
      return true;
    }
    if (row.owner_pid !== null) {
      if (
        checkOptions?.isPidAlive !== undefined ||
        (typeof process !== "undefined" && typeof process.kill === "function")
      ) {
        const checkPid = checkOptions?.isPidAlive ?? defaultIsPidAlive;
        return checkPid(row.owner_pid);
      }
    }
    const nowMs = Date.parse(checkOptions?.nowIso ?? new Date().toISOString());
    const acquiredMs = Date.parse(row.acquired_at);
    if (!Number.isFinite(nowMs) || !Number.isFinite(acquiredMs)) {
      return false;
    }
    const ttlMs =
      checkOptions?.unknownPidTtlMs ?? DEFAULT_UNKNOWN_PID_LEASE_TTL_MS;
    return nowMs - acquiredMs <= ttlMs;
  }

  function acquireMediaWriteLease(input: AcquireMediaWriteLeaseInput): void {
    const acquiredAt = input.nowIso ?? new Date().toISOString();
    const ownerPid =
      input.ownerPid !== undefined
        ? input.ownerPid
        : typeof process !== "undefined" && typeof process.pid === "number"
          ? process.pid
          : null;
    const ownerInstanceId = input.ownerInstanceId ?? "";
    releaseLocalLeaseSocket(input.leaseId);
    const livenessSocket =
      input.trackLiveness === true
        ? (rawDriver.leaseLiveness?.acquire(input.leaseId) ?? null)
        : null;
    try {
      driver.transaction(() => {
        assertNotMediaSweepLocked({ skipMetaRead: true });
        driver.run(
          `insert into media_write_leases (
             lease_id, local_path, owner_pid, owner_instance_id, acquired_at, liveness_socket
           ) values (?, ?, ?, ?, ?, ?)
           on conflict(lease_id) do update set
             local_path = excluded.local_path,
             owner_pid = excluded.owner_pid,
             owner_instance_id = excluded.owner_instance_id,
             acquired_at = excluded.acquired_at,
             liveness_socket = excluded.liveness_socket`,
          [
            input.leaseId,
            input.localPath,
            ownerPid,
            ownerInstanceId,
            acquiredAt,
            livenessSocket,
          ],
        );
        assertNotMediaSweepLocked();
      });
    } catch (error) {
      if (livenessSocket !== null) {
        rawDriver.leaseLiveness?.release(livenessSocket);
      }
      throw error;
    }
    if (livenessSocket !== null) {
      localLeaseSockets.set(input.leaseId, livenessSocket);
    }
  }

  function touchMediaWriteLease(
    leaseId: string,
    nowIso?: string | undefined,
  ): void {
    const acquiredAt = nowIso ?? new Date().toISOString();
    driver.transaction(() => {
      driver.run(
        "update media_write_leases set acquired_at = ? where lease_id = ?",
        [acquiredAt, leaseId],
      );
    });
  }

  function releaseMediaWriteLease(leaseId: string): void {
    releaseLocalLeaseSocket(leaseId);
    driver.transaction(() => {
      driver.run("delete from media_write_leases where lease_id = ?", [
        leaseId,
      ]);
    });
  }

  async function evaluateActiveMediaWriteLeases(
    rows: readonly z.infer<typeof MediaWriteLeaseRowSchema>[],
    checkOptions: ActiveMediaWriteLeaseCheckOptions | undefined,
    pruneStaleMode: "none" | "in_open_tx" | "standalone_tx",
  ): Promise<readonly string[]> {
    const staleRows: z.infer<typeof MediaWriteLeaseRowSchema>[] = [];
    const activePaths = new Set<string>();
    for (const row of rows) {
      if (checkOptions?.excludeLeaseIds?.has(row.lease_id) === true) {
        continue;
      }
      if (await isMediaWriteLeaseRowAlive(row, checkOptions)) {
        activePaths.add(row.local_path);
      } else {
        staleRows.push(row);
      }
    }
    if (pruneStaleMode !== "none" && staleRows.length > 0) {
      if (pruneStaleMode === "in_open_tx") {
        internalTxAccessDepth += 1;
        try {
          for (const stale of staleRows) {
            driver.run("delete from media_write_leases where lease_id = ?", [
              stale.lease_id,
            ]);
          }
        } finally {
          internalTxAccessDepth -= 1;
        }
      } else {
        await runShortMainDbTransactionWithRetry(() => {
          for (const stale of staleRows) {
            driver.run("delete from media_write_leases where lease_id = ?", [
              stale.lease_id,
            ]);
          }
        });
      }
      for (const stale of staleRows) {
        if (stale.liveness_socket !== null) {
          await rawDriver.leaseLiveness?.cleanupDeadSocket(
            stale.liveness_socket,
          );
        }
      }
    }
    return [...activePaths];
  }

  function readMediaWriteLeaseRows(
    localPath?: string,
  ): readonly z.infer<typeof MediaWriteLeaseRowSchema>[] {
    const rawRows =
      localPath !== undefined
        ? driver.all(
            `select lease_id, local_path, owner_pid, owner_instance_id, acquired_at, liveness_socket
             from media_write_leases
             where local_path = ?`,
            [localPath],
          )
        : driver.all(
            `select lease_id, local_path, owner_pid, owner_instance_id, acquired_at, liveness_socket
             from media_write_leases`,
          );
    return rawRows.map((row) => MediaWriteLeaseRowSchema.parse(row));
  }

  async function hasActiveMediaWriteLease(
    localPath: string,
    checkOptions?: ActiveMediaWriteLeaseCheckOptions,
  ): Promise<boolean> {
    return (
      (
        await evaluateActiveMediaWriteLeases(
          readMediaWriteLeaseRows(localPath),
          checkOptions,
          "none",
        )
      ).length > 0
    );
  }

  async function listActiveMediaWriteLeasePaths(
    checkOptions?: ActiveMediaWriteLeaseCheckOptions,
  ): Promise<readonly string[]> {
    return await evaluateActiveMediaWriteLeases(
      readMediaWriteLeaseRows(),
      checkOptions,
      "none",
    );
  }

  function getMediaPathCommitSeq(localPath: string): number {
    const [row] = driver.all(
      `select commit_seq
       from media_path_commits
       where local_path = ?
       limit 1`,
      [localPath],
    );
    return row === undefined
      ? 0
      : MediaPathCommitSeqRowSchema.parse(row).commit_seq;
  }

  function bumpMediaPathCommitSeqInTx(localPath: string): void {
    driver.run(
      `insert into media_path_commits (local_path, commit_seq)
       values (?, 1)
       on conflict(local_path) do update set
         commit_seq = media_path_commits.commit_seq + 1`,
      [localPath],
    );
  }

  function getPendingMediaDeleteEntrySeq(localPath: string): number | null {
    const [row] = driver.all(
      `select entry_seq
       from pending_media_deletes
       where local_path = ?
       limit 1`,
      [localPath],
    );
    return row === undefined
      ? null
      : PendingMediaDeleteEntrySeqRowSchema.parse(row).entry_seq;
  }

  function getMediaPathDeleteGuardState(
    localPath: string,
  ): MediaPathDeleteGuardState {
    const [row] = driver.all(
      `select
         exists (select 1 from (${liveMedia}) m where m.local_path = ?) as is_live,
         (select p.entry_seq from pending_media_deletes p where p.local_path = ? limit 1) as entry_seq`,
      [localPath, localPath],
    );
    const parsed = MediaPathDeleteGuardRowSchema.parse(row);
    if (parsed.is_live !== 0) {
      return { kind: "live" };
    }
    if (parsed.entry_seq !== null) {
      return { kind: "pending", entrySeq: parsed.entry_seq };
    }
    return { kind: "untracked" };
  }

  function listPendingMediaDeletesForMedia(
    spaceId: string,
    mediaId: string,
  ): readonly LocalPendingMediaDeleteRow[] {
    return driver
      .all(
        `select p.local_path, p.queued_at, p.entry_seq, p.space_id, p.document_id, p.media_id,
                p.storage_root, p.mime_type, p.byte_size, p.width, p.height
         from pending_media_deletes p
         where p.space_id = ?
           and lower(p.media_id) = lower(?)
           and not exists (select 1 from (${liveMedia}) m where m.local_path=p.local_path)
         order by case when p.storage_root = 'document' then 0 else 1 end asc,
                  p.queued_at desc, p.local_path asc`,
        [spaceId, mediaId],
      )
      .map((row) => LocalPendingMediaDeleteRowSchema.parse(row));
  }

  function acknowledgeMediaDeletesInTx(
    paths: readonly MediaDeleteAcknowledgement[],
  ): void {
    for (const entry of paths) {
      const localPath = typeof entry === "string" ? entry : entry.localPath;
      const existedBefore = getPendingMediaDeleteEntrySeq(localPath) !== null;
      if (typeof entry === "string") {
        driver.run("delete from pending_media_deletes where local_path = ?", [
          entry,
        ]);
      } else if (
        entry.expectedEntrySeq !== undefined &&
        entry.onlyIfLive === true
      ) {
        driver.run(
          `delete from pending_media_deletes
           where local_path = ?
             and entry_seq = ?
             and exists (select 1 from (${liveMedia}) m where m.local_path = pending_media_deletes.local_path)`,
          [entry.localPath, entry.expectedEntrySeq],
        );
      } else if (entry.expectedEntrySeq !== undefined) {
        driver.run(
          "delete from pending_media_deletes where local_path = ? and entry_seq = ?",
          [entry.localPath, entry.expectedEntrySeq],
        );
      } else {
        driver.run("delete from pending_media_deletes where local_path = ?", [
          entry.localPath,
        ]);
      }
      if (existedBefore && getPendingMediaDeleteEntrySeq(localPath) === null) {
        bumpMediaPathCommitSeqInTx(localPath);
      }
    }
  }

  function acknowledgeMediaDeletes(
    paths: readonly MediaDeleteAcknowledgement[],
  ): void {
    if (paths.length === 0) return;
    driver.transaction(() => {
      assertNotMediaSweepLocked();
      acknowledgeMediaDeletesInTx(paths);
    });
  }

  function listLiveMediaInSpace(
    spaceId: string,
    mediaId: string,
  ): readonly LocalDocumentMediaRow[] {
    const normalized = mediaId.trim().toLowerCase();
    if (normalized.length === 0) return [];
    return driver
      .all(
        `select document_id, media_id, space_id, local_path, storage_root, mime_type,
                byte_size, width, height, evicted_at, last_accessed_at, revision
         from document_media_cache
         where space_id = ?
           and lower(media_id) = ?
           and local_path is not null
           and evicted_at is null
         order by case when storage_root = 'document' then 0 else 1 end asc,
                  last_accessed_at desc`,
        [spaceId, normalized],
      )
      .map((row) => LocalDocumentMediaRowSchema.parse(row));
  }

  function listMediaRowsWithLiveSnapshotInSpace(
    spaceId: string,
    mediaId: string,
  ): readonly LocalDocumentMediaRow[] {
    const normalized = mediaId.trim().toLowerCase();
    if (normalized.length === 0) return [];
    return driver
      .all(
        `select m.document_id, m.media_id, m.space_id, m.local_path, m.storage_root,
                m.mime_type, m.byte_size, m.width, m.height, m.evicted_at,
                m.last_accessed_at, m.revision
         from document_media_cache m
         join documents d on d.id = m.document_id
         where m.space_id = ?
           and lower(m.media_id) = ?
           and d.deleted_at is null
           and exists (
             select 1 from document_snapshots ds
             where ds.document_id = m.document_id and ds.deleted_at is null
           )
         order by case when m.storage_root = 'document' then 0 else 1 end asc,
                  m.last_accessed_at desc`,
        [spaceId, normalized],
      )
      .map((row) => LocalDocumentMediaRowSchema.parse(row));
  }

  function listAllLiveMediaPaths(): readonly string[] {
    return driver
      .all(`select distinct local_path from (${liveMedia}) order by local_path`)
      .map((row) => PendingMediaDeleteRowSchema.parse(row).local_path);
  }

  async function waitBeforeLockRetry(
    ms: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (signal?.aborted) {
      throw new Error("Aborted while waiting for media write lock");
    }
    if (storeClosed) {
      throw new Error("SQLITE_MISUSE: local space store is closed");
    }
    await new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        closeListeners.delete(onClose);
      };
      const onAbort = (): void => {
        cleanup();
        reject(new Error("Aborted while waiting for media write lock"));
      };
      const onClose = (): void => {
        cleanup();
        reject(new Error("SQLITE_MISUSE: local space store is closed"));
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, ms);
      closeListeners.add(onClose);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async function withMediaWriteLock<T>(
    fn: (tx: LocalMediaWriteLockTx) => Promise<T> | T,
    options?: MediaWriteLockOptions,
  ): Promise<T> {
    while (true) {
      if (options?.signal?.aborted) {
        throw new Error("Aborted while waiting for media write lock");
      }
      if (storeClosed) {
        throw new Error("SQLITE_MISUSE: local space store is closed");
      }
      let releaseQueue = (): void => {};
      const previous = mediaWriteLockTail;
      mediaWriteLockTail = new Promise<void>((resolve) => {
        releaseQueue = resolve;
      });
      await previous;
      let shouldRetryAfterRelease = false;
      try {
        if (options?.signal?.aborted) {
          throw new Error("Aborted while waiting for media write lock");
        }
        if (storeClosed) {
          throw new Error("SQLITE_MISUSE: local space store is closed");
        }
        let nativeLockHeld = false;
        let mainTxOpen = false;
        try {
          rawDriver.mediaSweepLock?.acquireExclusive();
          nativeLockHeld = true;
          rawDriver.exec("BEGIN IMMEDIATE");
          mainTxOpen = true;
          assertNoExternalMediaSweepMetaInTx({
            nativeLockHeldByCaller: rawDriver.mediaSweepLock !== undefined,
          });
        } catch (error) {
          if (mainTxOpen) {
            try {
              rawDriver.exec("ROLLBACK");
            } catch {}
          }
          if (nativeLockHeld) {
            try {
              rawDriver.mediaSweepLock?.releaseExclusive();
            } catch {}
          }
          if (options?.waitForLock === true && isTransientBusyError(error)) {
            shouldRetryAfterRelease = true;
          } else {
            throw error;
          }
        }
        if (!shouldRetryAfterRelease) {
          try {
            exclusiveAsyncWriteActive = true;
            let wipedInTx = false;
            let closeAfterCommitRequested = false;
            const runInternalWrite = <R>(write: () => R): R => {
              internalTxAccessDepth += 1;
              try {
                return write();
              } finally {
                internalTxAccessDepth -= 1;
              }
            };
            try {
              const tx: LocalMediaWriteLockTx = {
                getActiveSpaceId,
                getVerifiedUserId,
                getMediaPathDeleteGuardState,
                getMediaPathCommitSeq,
                async hasActiveMediaWriteLease(localPath, checkOptions) {
                  return (
                    (
                      await evaluateActiveMediaWriteLeases(
                        readMediaWriteLeaseRows(localPath),
                        checkOptions,
                        "in_open_tx",
                      )
                    ).length > 0
                  );
                },
                async listActiveMediaWriteLeasePaths(checkOptions) {
                  return await evaluateActiveMediaWriteLeases(
                    readMediaWriteLeaseRows(),
                    checkOptions,
                    "in_open_tx",
                  );
                },
                listAllLiveMediaPaths,
                listPendingMediaDeletes,
                listPendingMediaDeleteEntries,
                listLiveMediaInSpace,
                listMediaRowsWithLiveSnapshotInSpace,
                acknowledgeMediaDeletes(paths) {
                  if (paths.length === 0) return;
                  runInternalWrite(() => {
                    acknowledgeMediaDeletesInTx(paths);
                  });
                },
                resolveCachedSpace() {
                  return runInternalWrite(() => resolveCachedSpace());
                },
                setActiveSpaceId(spaceId) {
                  runInternalWrite(() => {
                    setActiveSpaceId(spaceId);
                  });
                },
                clearVerifiedUserId() {
                  runInternalWrite(() => {
                    clearVerifiedUserId();
                  });
                },
                wipe() {
                  runInternalWrite(() => {
                    wipeTablesInTx();
                  });
                  wipedInTx = true;
                },
                closeAfterCommit() {
                  closeAfterCommitRequested = true;
                },
              };
              const result = await fn(tx);
              rawDriver.exec("COMMIT");
              if (wipedInTx) {
                finalizeWipeMemoryState();
              }
              if (closeAfterCommitRequested) {
                closeStoreNow();
              }
              return result;
            } catch (error) {
              try {
                rawDriver.exec("ROLLBACK");
              } catch {}
              throw error;
            } finally {
              exclusiveAsyncWriteActive = false;
            }
          } finally {
            try {
              rawDriver.mediaSweepLock?.releaseExclusive();
            } catch {}
          }
        }
      } finally {
        releaseQueue();
      }
      if (shouldRetryAfterRelease) {
        await waitBeforeLockRetry(10, options?.signal);
      }
    }
  }

  async function withMediaSweepLock<T>(
    fn: (snapshot: LocalMediaSweepSnapshot) => Promise<T> | T,
    options?: {
      readonly leaseCheckOptions?:
        ActiveMediaWriteLeaseCheckOptions | undefined;
      readonly waitForLock?: boolean | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<T> {
    while (true) {
      if (options?.signal?.aborted) {
        throw new Error("Aborted while waiting for media sweep lock");
      }
      if (storeClosed) {
        throw new Error("SQLITE_MISUSE: local space store is closed");
      }
      let releaseQueue = (): void => {};
      const previous = mediaWriteLockTail;
      mediaWriteLockTail = new Promise<void>((resolve) => {
        releaseQueue = resolve;
      });
      await previous;
      let retryDelayMs: number | null = null;
      try {
        if (options?.signal?.aborted) {
          throw new Error("Aborted while waiting for media sweep lock");
        }
        if (storeClosed) {
          throw new Error("SQLITE_MISUSE: local space store is closed");
        }
        let nativeLockHeld = false;
        try {
          rawDriver.mediaSweepLock?.acquireExclusive();
          nativeLockHeld = true;
        } catch (error) {
          if (options?.waitForLock === true && isTransientBusyError(error)) {
            retryDelayMs = 25;
          } else {
            throw error;
          }
        }
        if (retryDelayMs === null) {
          mediaSweepLockActive = true;
          mediaSweepLockSeq += 1;
          const sweepId = `${LOCAL_MEDIA_SWEEP_OWNER_INSTANCE_ID}:${mediaSweepLockSeq}`;
          const ownerPid =
            typeof process !== "undefined" &&
            typeof process.pid === "number" &&
            process.pid > 0
              ? process.pid
              : null;
          const hasNativeSweepLock = rawDriver.mediaSweepLock !== undefined;
          let sweepMetaWritten = false;
          let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
          let removeCloseListener: (() => void) | null = null;
          const stopHeartbeat = (): void => {
            if (heartbeatTimer !== null) {
              clearInterval(heartbeatTimer);
              heartbeatTimer = null;
            }
            if (removeCloseListener !== null) {
              const unsubscribe = removeCloseListener;
              removeCloseListener = null;
              unsubscribe();
            }
          };
          try {
            let snapshotOutcome:
              | {
                  readonly kind: "held_by_other";
                  readonly retryAfterMs: number;
                }
              | {
                  readonly kind: "acquired";
                  readonly snapshot: {
                    readonly activeSpaceId: string | null;
                    readonly allLiveMediaPaths: readonly string[];
                    readonly pendingMediaDeletes: readonly string[];
                    readonly pendingMediaDeleteEntries: readonly LocalPendingMediaDeleteRow[];
                    readonly leaseRows: ReturnType<
                      typeof readMediaWriteLeaseRows
                    >;
                  };
                };
            try {
              snapshotOutcome = await runShortMainDbTransactionWithRetry(() => {
                try {
                  assertNoExternalMediaSweepMetaInTx({
                    nativeLockHeldByCaller:
                      rawDriver.mediaSweepLock !== undefined,
                  });
                } catch (error) {
                  if (isTransientBusyError(error)) {
                    const activeMeta = readActiveMediaSweepMetaInTx();
                    const updatedAtMs =
                      activeMeta !== null
                        ? Date.parse(activeMeta.updatedAt)
                        : Number.NaN;
                    const remainingTtlMs = Number.isFinite(updatedAtMs)
                      ? Math.max(
                          0,
                          MEDIA_SWEEP_LOCK_TTL_MS - (Date.now() - updatedAtMs),
                        )
                      : 100;
                    return {
                      kind: "held_by_other" as const,
                      retryAfterMs: Math.max(
                        25,
                        Math.min(250, remainingTtlMs + 25),
                      ),
                    };
                  }
                  throw error;
                }
                const payload = JSON.stringify({
                  sweepId,
                  ownerInstanceId: LOCAL_MEDIA_SWEEP_OWNER_INSTANCE_ID,
                  ownerPid,
                  hasNativeSweepLock,
                  updatedAt: new Date().toISOString(),
                });
                writeMeta(ACTIVE_MEDIA_SWEEP_META_KEY, payload);
                return {
                  kind: "acquired" as const,
                  snapshot: {
                    activeSpaceId: getActiveSpaceId(),
                    allLiveMediaPaths: listAllLiveMediaPaths(),
                    pendingMediaDeletes: listPendingMediaDeletes(),
                    pendingMediaDeleteEntries: listPendingMediaDeleteEntries(),
                    leaseRows: readMediaWriteLeaseRows(),
                  },
                };
              });
            } catch (error) {
              if (
                options?.waitForLock === true &&
                isTransientBusyError(error)
              ) {
                retryDelayMs = 25;
                snapshotOutcome = { kind: "held_by_other", retryAfterMs: 25 };
              } else {
                throw error;
              }
            }
            if (snapshotOutcome.kind === "held_by_other") {
              if (options?.waitForLock === true) {
                retryDelayMs = snapshotOutcome.retryAfterMs;
              } else {
                throw new Error(
                  "SQLITE_BUSY: database is locked by an active media sweep lock",
                );
              }
            } else {
              sweepMetaWritten = true;
              activeMediaSweepIdsInProcess.add(sweepId);
              heartbeatTimer = setInterval(() => {
                if (storeClosed) {
                  stopHeartbeat();
                  return;
                }
                try {
                  internalTxAccessDepth += 1;
                  try {
                    driver.transaction(() => {
                      const current = readActiveMediaSweepMetaInTx();
                      if (current === null || current.sweepId !== sweepId) {
                        stopHeartbeat();
                        return;
                      }
                      writeMeta(
                        ACTIVE_MEDIA_SWEEP_META_KEY,
                        JSON.stringify({
                          ...current,
                          updatedAt: new Date().toISOString(),
                        }),
                      );
                    });
                  } finally {
                    internalTxAccessDepth -= 1;
                  }
                } catch {}
              }, MEDIA_SWEEP_LOCK_HEARTBEAT_MS);
              unrefSweepTimerIfSupported(heartbeatTimer);
              const onStoreClose = (): void => {
                stopHeartbeat();
                activeMediaSweepIdsInProcess.delete(sweepId);
              };
              closeListeners.add(onStoreClose);
              removeCloseListener = () => {
                closeListeners.delete(onStoreClose);
              };

              const activeMediaWriteLeasePaths =
                await evaluateActiveMediaWriteLeases(
                  snapshotOutcome.snapshot.leaseRows,
                  options?.leaseCheckOptions,
                  "standalone_tx",
                );
              return await fn({
                activeSpaceId: snapshotOutcome.snapshot.activeSpaceId,
                allLiveMediaPaths: snapshotOutcome.snapshot.allLiveMediaPaths,
                pendingMediaDeletes:
                  snapshotOutcome.snapshot.pendingMediaDeletes,
                pendingMediaDeleteEntries:
                  snapshotOutcome.snapshot.pendingMediaDeleteEntries,
                activeMediaWriteLeasePaths,
              });
            }
          } finally {
            stopHeartbeat();
            activeMediaSweepIdsInProcess.delete(sweepId);
            if (sweepMetaWritten && !storeClosed) {
              try {
                await runShortMainDbTransactionWithRetry(() => {
                  const current = readActiveMediaSweepMetaInTx();
                  if (current !== null && current.sweepId === sweepId) {
                    rawDriver.run("delete from sync_meta where key = ?", [
                      ACTIVE_MEDIA_SWEEP_META_KEY,
                    ]);
                  }
                });
              } catch {}
            }
            mediaSweepLockActive = false;
            if (nativeLockHeld) {
              try {
                rawDriver.mediaSweepLock?.releaseExclusive();
              } catch {}
            }
          }
        }
      } finally {
        releaseQueue();
      }
      if (retryDelayMs !== null) {
        await waitBeforeLockRetry(retryDelayMs, options?.signal);
      }
    }
  }

  function reclaimOrphanedDeletedMediaInTx(
    nowIso: string,
    seenEvictedPaths: Set<string>,
    evictedMediaPaths: string[],
  ): void {
    const orphanRows = driver
      .all(
        `select m.document_id, m.media_id, m.space_id, m.local_path, m.storage_root, m.mime_type, m.byte_size, m.width, m.height, m.evicted_at, m.last_accessed_at
         from document_media_cache m
         left join documents d on d.id = m.document_id
         where m.evicted_at is null
           and (
             d.id is null
             or d.deleted_at is not null
             or not exists (
               select 1 from document_snapshots ds
               where ds.document_id = m.document_id and ds.deleted_at is null
             )
           )`,
      )
      .map((row) => LocalDocumentMediaRowSchema.parse(row));
    if (orphanRows.length === 0) {
      return;
    }
    for (const row of orphanRows) {
      driver.run(
        `update document_media_cache
         set local_path = null,
             byte_size = 0,
             evicted_at = ?,
             revision = revision + 1
         where document_id = ? and media_id = ? and evicted_at is null`,
        [nowIso, row.document_id, row.media_id],
      );
    }
    for (const row of orphanRows) {
      if (row.local_path === null || seenEvictedPaths.has(row.local_path)) {
        continue;
      }
      if (queueUnreferencedMediaInTx(row.local_path, nowIso) !== null) {
        seenEvictedPaths.add(row.local_path);
        evictedMediaPaths.push(row.local_path);
      }
    }
  }

  function readTotalSnapshotBytes(
    spaceId?: string,
    pinnedOnly = false,
  ): number {
    const [row] = driver.all(
      `select coalesce(sum(byte_size), 0) as total_bytes from document_snapshots
       where deleted_at is null and (? is null or space_id = ?)
       ${pinnedOnly ? "and document_id in (select document_id from pinned_offline_documents)" : ""}`,
      [spaceId ?? null, spaceId ?? null],
    );
    return (
      TotalBytesRowSchema.parse(row).total_bytes +
      readTotalMediaBytes(spaceId, pinnedOnly)
    );
  }

  function isDocumentPinnedOffline(documentId: string): boolean {
    return (
      driver.all(
        "select 1 from pinned_offline_documents where document_id = ?",
        [documentId],
      ).length > 0
    );
  }

  function listPinnedOfflineDocumentIds(spaceId?: string): readonly string[] {
    return driver
      .all(
        `select document_id from pinned_offline_documents
      where ? is null or space_id = ? order by pinned_at, document_id`,
        [spaceId ?? null, spaceId ?? null],
      )
      .map((row) => z.string().parse(row.document_id));
  }

  function isSnapshotAutoCachePaused(): boolean {
    const rows = driver.all(
      "select value from sync_meta where key = 'snapshot_auto_cache_paused' limit 1",
    );
    const first = rows[0];
    return first !== undefined && MetaRowSchema.parse(first).value === "1";
  }

  function setSnapshotAutoCachePaused(paused: boolean): void {
    if (paused) {
      writeMeta("snapshot_auto_cache_paused", "1");
    } else {
      driver.run(
        "delete from sync_meta where key = 'snapshot_auto_cache_paused'",
      );
    }
  }

  function hasActiveSnapshotForDocument(documentId: string): boolean {
    const rows = driver.all(
      "select count(*) as count from document_snapshots where document_id = ? and deleted_at is null",
      [documentId],
    );
    const first = rows[0];
    return first !== undefined && CountRowSchema.parse(first).count > 0;
  }

  function isDocumentReadForEviction(documentId: string): boolean {
    const rows = driver.all(
      `select count(*) as count
       from documents
       where id = ?
         and deleted_at is null
         and (reading_status = 'archived' or reading_progress >= 0.9)`,
      [documentId],
    );
    const first = rows[0];
    return first !== undefined && CountRowSchema.parse(first).count > 0;
  }

  function hasEvictableReadSnapshot(): boolean {
    const rows = driver.all(
      `select count(*) as count
       from document_snapshots ds
       inner join documents d on d.id = ds.document_id
       where ds.deleted_at is null
         and d.deleted_at is null
         and ds.document_id not in (select document_id from pinned_offline_documents)
         and (d.reading_status = 'archived' or d.reading_progress >= 0.9)
         and (? is null or ds.document_id <> ?)`,
      [pinnedDocumentId, pinnedDocumentId],
    );
    const first = rows[0];
    return first !== undefined && CountRowSchema.parse(first).count > 0;
  }

  function evictReadSnapshotsInTx(options: {
    readonly targetBytes: number;
    readonly protectedDocumentIds: readonly string[];
    readonly nowIso: string;
  }): {
    readonly evictedDocumentIds: readonly string[];
    readonly evictedMediaPaths: readonly string[];
    readonly freedBytes: number;
    readonly remainingBytes: number;
  } {
    const evictedDocumentIds: string[] = [];
    const evictedMediaPaths: string[] = [];
    const seenEvictedPaths = new Set<string>();
    let freedBytes = 0;

    reclaimOrphanedDeletedMediaInTx(
      options.nowIso,
      seenEvictedPaths,
      evictedMediaPaths,
    );
    let remainingBytes = readTotalSnapshotBytes();

    if (remainingBytes > options.targetBytes) {
      const uniqueProtected = [...new Set(options.protectedDocumentIds)];
      const exclusionClause =
        uniqueProtected.length > 0
          ? `and ds.document_id not in (${uniqueProtected.map(() => "?").join(", ")})`
          : "";
      const candidates = driver
        .all(
          `select
             ds.document_id,
             ds.space_id,
             (
               select ds2.id from document_snapshots ds2
               where ds2.document_id = ds.document_id and ds2.deleted_at is null
               order by ds2.captured_at desc, ds2.id desc
               limit 1
             ) as latest_snapshot_id,
             max(case when ds.last_accessed_at <> '' then ds.last_accessed_at else ds.captured_at end) as recent_accessed_at,
             min(ds.captured_at) as oldest_captured_at,
             coalesce(sum(ds.byte_size), 0) as doc_bytes
           from document_snapshots ds
           inner join documents d on d.id = ds.document_id
           where ds.deleted_at is null
             and d.deleted_at is null
             and ds.document_id not in (select document_id from pinned_offline_documents)
             and (d.reading_status = 'archived' or d.reading_progress >= 0.9)
             ${exclusionClause}
           group by ds.document_id, ds.space_id
           order by recent_accessed_at asc, oldest_captured_at asc, ds.document_id asc`,
          uniqueProtected,
        )
        .map((row) => EvictionCandidateRowSchema.parse(row));

      for (const candidate of candidates) {
        if (remainingBytes <= options.targetBytes) {
          break;
        }
        const beforeBytes = remainingBytes;
        const docMediaRows = driver
          .all(
            `select document_id, media_id, space_id, local_path, storage_root, mime_type, byte_size, width, height, evicted_at, last_accessed_at
             from document_media_cache
             where document_id = ? and evicted_at is null and local_path is not null`,
            [candidate.document_id],
          )
          .map((row) => LocalDocumentMediaRowSchema.parse(row));
        driver.run(
          "delete from document_snapshots where document_id = ? and deleted_at is null",
          [candidate.document_id],
        );
        driver.run(
          `update document_media_cache
           set local_path = null,
               byte_size = 0,
               evicted_at = ?,
               revision = revision + 1
           where document_id = ? and evicted_at is null`,
          [options.nowIso, candidate.document_id],
        );
        for (const mediaRow of docMediaRows) {
          if (mediaRow.local_path === null) continue;
          if (
            seenEvictedPaths.has(mediaRow.local_path) === false &&
            queueUnreferencedMediaInTx(mediaRow.local_path, options.nowIso) !==
              null
          ) {
            seenEvictedPaths.add(mediaRow.local_path);
            evictedMediaPaths.push(mediaRow.local_path);
          }
        }
        driver.run(
          `insert into evicted_snapshots (
             document_id, space_id, snapshot_id, evicted_at
           ) values (?, ?, ?, ?)
           on conflict(document_id) do update set
             space_id = excluded.space_id,
             snapshot_id = excluded.snapshot_id,
             evicted_at = excluded.evicted_at`,
          [
            candidate.document_id,
            candidate.space_id,
            candidate.latest_snapshot_id,
            options.nowIso,
          ],
        );
        remainingBytes = readTotalSnapshotBytes();
        freedBytes += Math.max(0, beforeBytes - remainingBytes);
        evictedDocumentIds.push(candidate.document_id);
      }
    }

    refreshSearchIndexInTx(driver, { snapshotDocumentIds: evictedDocumentIds });
    return {
      evictedDocumentIds,
      evictedMediaPaths,
      freedBytes,
      remainingBytes,
    };
  }

  function evictSnapshotsToCapInTx(options?: {
    readonly maxBytes?: number | undefined;
    readonly pinnedDocumentId?: string | null | undefined;
    readonly extraProtectedDocumentIds?: readonly string[] | undefined;
    readonly nowIso?: string | undefined;
  }): SnapshotEvictionReport {
    const effectiveCap = Math.max(
      1,
      options?.maxBytes ?? snapshotCacheCapBytes,
    );
    const effectivePin =
      options?.pinnedDocumentId !== undefined
        ? options.pinnedDocumentId
        : pinnedDocumentId;
    const protectedDocumentIds = [
      ...(effectivePin !== null ? [effectivePin] : []),
      ...(options?.extraProtectedDocumentIds ?? []),
    ];
    const evictedAtIso = options?.nowIso ?? new Date().toISOString();

    const evicted = evictReadSnapshotsInTx({
      targetBytes: effectiveCap,
      protectedDocumentIds,
      nowIso: evictedAtIso,
    });
    const autoCachePaused = evicted.remainingBytes > effectiveCap;
    setSnapshotAutoCachePaused(autoCachePaused);

    const pendingPaths = listPendingMediaDeletes();
    const mergedEvictedMediaPaths = [...evicted.evictedMediaPaths];
    const seenMerged = new Set(mergedEvictedMediaPaths);
    for (const pendingPath of pendingPaths) {
      if (!seenMerged.has(pendingPath)) {
        seenMerged.add(pendingPath);
        mergedEvictedMediaPaths.push(pendingPath);
      }
    }

    return {
      evictedDocumentIds: evicted.evictedDocumentIds,
      evictedMediaPaths: mergedEvictedMediaPaths,
      freedBytes: evicted.freedBytes,
      remainingBytes: evicted.remainingBytes,
      autoCachePaused,
    };
  }

  function evictSnapshotsToCap(options?: {
    readonly maxBytes?: number | undefined;
    readonly pinnedDocumentId?: string | null | undefined;
    readonly nowIso?: string | undefined;
  }): SnapshotEvictionReport {
    return driver.transaction(() => {
      assertNotMediaSweepLocked();
      return evictSnapshotsToCapInTx(options);
    });
  }

  function touchDocumentSnapshot(documentId: string, nowIso?: string): void {
    const accessedAt = nowIso ?? new Date().toISOString();
    driver.run(
      `update document_snapshots
       set last_accessed_at = ?
       where document_id = ? and deleted_at is null`,
      [accessedAt, documentId],
    );
    driver.run(
      `update document_media_cache
       set last_accessed_at = ?
       where document_id = ? and evicted_at is null`,
      [accessedAt, documentId],
    );
  }

  const MediaStorageStateRowSchema = z.object({
    space_id: z.string(),
    storage_root: z.string(),
    local_path: z.string().nullable(),
    mime_type: z.string(),
    byte_size: z.number().int().nonnegative(),
    width: z.number().int().positive().nullable(),
    height: z.number().int().positive().nullable(),
    evicted_at: z.string().nullable(),
    revision: z.number().int().nonnegative().default(0),
  });

  function readMediaStorageState(
    documentId: string,
    mediaId: string,
  ): z.infer<typeof MediaStorageStateRowSchema> | null {
    const [row] = driver.all(
      `select space_id, storage_root, local_path, mime_type, byte_size, width, height, evicted_at, revision
       from document_media_cache
       where document_id = ? and media_id = ?`,
      [documentId, mediaId],
    );
    return row === undefined ? null : MediaStorageStateRowSchema.parse(row);
  }

  function reconcileMediaPathsInTx(
    previousPath: string | null,
    localPath: string,
    nowIso: string,
    provenance?: PendingMediaDeleteProvenance,
  ): number | null {
    driver.run("delete from pending_media_deletes where local_path = ?", [
      localPath,
    ]);
    if (previousPath !== null && previousPath !== localPath) {
      return queueUnreferencedMediaInTx(previousPath, nowIso, provenance);
    }
    return null;
  }

  function bumpSiblingMediaPathRevisionsInTx(
    localPath: string,
    excludeDocumentId: string,
    excludeMediaId: string,
  ): void {
    driver.run(
      `update document_media_cache
       set revision = revision + 1
       where local_path = ?
         and evicted_at is null
         and not (document_id = ? and lower(media_id) = lower(?))`,
      [localPath, excludeDocumentId, excludeMediaId],
    );
  }

  function updateDocumentMediaPath(
    input: UpdateDocumentMediaPathInput,
    options?: {
      readonly releaseLeaseId?: string | null | undefined;
      readonly onQueuedPendingDelete?: (entry: {
        readonly localPath: string;
        readonly entrySeq: number;
      }) => void;
    },
  ): boolean {
    const media = UpdateDocumentMediaPathInputSchema.parse(input);
    const nowIso = media.nowIso ?? new Date().toISOString();
    let queuedPendingDelete: {
      readonly localPath: string;
      readonly entrySeq: number;
    } | null = null;
    const updated = driver.transaction(() => {
      assertNotMediaSweepLocked();
      const existing = readMediaStorageState(media.documentId, media.mediaId);
      const previous =
        existing !== null &&
        existing.evicted_at === null &&
        existing.local_path !== null
          ? existing.local_path
          : null;
      if (previous === null || existing === null) return false;
      if (
        (media.expectedLocalPath !== undefined &&
          existing.local_path !== media.expectedLocalPath) ||
        (media.expectedRevision !== undefined &&
          existing.revision !== media.expectedRevision) ||
        (media.expectedStorageRoot !== undefined &&
          existing.storage_root !== media.expectedStorageRoot)
      ) {
        return false;
      }
      const allowsRevert =
        media.allowDowngrade === true &&
        media.expectedLocalPath !== undefined &&
        media.expectedRevision !== undefined;
      if (
        !allowsRevert &&
        media.storageRoot !== "document" &&
        (existing.storage_root === "document" ||
          isDocumentPinnedOffline(media.documentId))
      ) {
        return false;
      }
      driver.run(
        `update document_media_cache set local_path=?,storage_root=?,byte_size=coalesce(?,byte_size),last_accessed_at=?,revision=revision+1
        where document_id=? and media_id=?`,
        [
          media.localPath,
          media.storageRoot,
          media.byteSize ?? null,
          nowIso,
          media.documentId,
          media.mediaId,
        ],
      );
      bumpSiblingMediaPathRevisionsInTx(
        media.localPath,
        media.documentId,
        media.mediaId,
      );
      bumpMediaPathCommitSeqInTx(media.localPath);
      if (
        options?.releaseLeaseId !== undefined &&
        options.releaseLeaseId !== null
      ) {
        driver.run("delete from media_write_leases where lease_id = ?", [
          options.releaseLeaseId,
        ]);
      }
      const queuedSeq = reconcileMediaPathsInTx(
        previous,
        media.localPath,
        nowIso,
        {
          spaceId: existing.space_id,
          documentId: media.documentId,
          mediaId: media.mediaId,
          storageRoot:
            existing.storage_root === "document" ? "document" : "cache",
          mimeType: existing.mime_type,
          byteSize: existing.byte_size,
          width: existing.width,
          height: existing.height,
        },
      );
      if (queuedSeq !== null) {
        queuedPendingDelete = { localPath: previous, entrySeq: queuedSeq };
      }
      evictSnapshotsToCapInTx({
        nowIso,
        extraProtectedDocumentIds: [media.documentId],
      });
      return true;
    });
    if (updated) {
      if (
        options?.releaseLeaseId !== undefined &&
        options.releaseLeaseId !== null
      ) {
        releaseLocalLeaseSocket(options.releaseLeaseId);
      }
      if (queuedPendingDelete !== null) {
        options?.onQueuedPendingDelete?.(queuedPendingDelete);
      }
    }
    return updated;
  }

  function upsertDocumentMediaCache(
    rawMedia: z.input<typeof UpsertDocumentMediaCacheInputSchema>,
    options?: {
      readonly nowIso?: string | undefined;
      readonly pinDocument?: boolean | undefined;
      readonly expectedRevision?: number | undefined;
      readonly onlyIfEvicted?: boolean | undefined;
      readonly allowReplaceLiveRevision?: number | undefined;
      readonly releaseLeaseId?: string | null | undefined;
      readonly onApplied?: (appliedRevision: number) => void;
    },
  ): SnapshotEvictionReport {
    const media = UpsertDocumentMediaCacheInputSchema.parse(rawMedia);
    const accessedAt = options?.nowIso ?? new Date().toISOString();
    let appliedRevision: number | null = null;
    const report = driver.transaction(() => {
      assertNotMediaSweepLocked();
      const existing = readMediaStorageState(media.documentId, media.mediaId);
      const previousPath =
        existing !== null &&
        existing.evicted_at === null &&
        existing.local_path !== null
          ? existing.local_path
          : null;
      if (
        options?.onlyIfEvicted === true &&
        existing !== null &&
        previousPath !== null &&
        (options.allowReplaceLiveRevision === undefined ||
          existing.revision !== options.allowReplaceLiveRevision)
      ) {
        return {
          evictedDocumentIds: [],
          evictedMediaPaths: listPendingMediaDeletes(),
          freedBytes: 0,
          remainingBytes: readTotalSnapshotBytes(),
          autoCachePaused: isSnapshotAutoCachePaused(),
        };
      }
      if (
        options?.expectedRevision !== undefined &&
        (existing === null || existing.revision !== options.expectedRevision)
      ) {
        return {
          evictedDocumentIds: [],
          evictedMediaPaths: listPendingMediaDeletes(),
          freedBytes: 0,
          remainingBytes: readTotalSnapshotBytes(),
          autoCachePaused: isSnapshotAutoCachePaused(),
        };
      }
      const incomingRoot = media.storageRoot ?? "cache";
      if (incomingRoot !== "document") {
        const existingIsLiveDurable =
          existing !== null &&
          previousPath !== null &&
          existing.storage_root === "document";
        const preservesExistingDurable =
          existingIsLiveDurable &&
          previousPath === media.localPath &&
          media.storageRoot === undefined;
        if (
          !preservesExistingDurable &&
          (existingIsLiveDurable || isDocumentPinnedOffline(media.documentId))
        ) {
          return {
            evictedDocumentIds: [],
            evictedMediaPaths: listPendingMediaDeletes(),
            freedBytes: 0,
            remainingBytes: readTotalSnapshotBytes(),
            autoCachePaused: isSnapshotAutoCachePaused(),
          };
        }
      }
      driver.run(
        `insert into document_media_cache (
          document_id, media_id, space_id, local_path, storage_root, mime_type,
          byte_size, width, height, evicted_at, last_accessed_at, revision
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?, 1)
        on conflict(document_id, media_id) do update set
          space_id = excluded.space_id,
          local_path = excluded.local_path,
          storage_root = case
            when document_media_cache.local_path = excluded.local_path and ? is null
              then document_media_cache.storage_root
            else excluded.storage_root
          end,
          mime_type = excluded.mime_type,
          byte_size = excluded.byte_size,
          width = coalesce(excluded.width, document_media_cache.width),
          height = coalesce(excluded.height, document_media_cache.height),
          evicted_at = null,
          last_accessed_at = excluded.last_accessed_at,
          revision = document_media_cache.revision + 1`,
        [
          media.documentId,
          media.mediaId,
          media.spaceId,
          media.localPath,
          media.storageRoot ?? "cache",
          media.mimeType,
          media.byteSize,
          media.width ?? null,
          media.height ?? null,
          accessedAt,
          media.storageRoot ?? null,
        ],
      );
      appliedRevision = existing !== null ? existing.revision + 1 : 1;
      bumpSiblingMediaPathRevisionsInTx(
        media.localPath,
        media.documentId,
        media.mediaId,
      );
      bumpMediaPathCommitSeqInTx(media.localPath);
      if (
        options?.releaseLeaseId !== undefined &&
        options.releaseLeaseId !== null
      ) {
        driver.run("delete from media_write_leases where lease_id = ?", [
          options.releaseLeaseId,
        ]);
      }
      reconcileMediaPathsInTx(
        previousPath,
        media.localPath,
        accessedAt,
        existing !== null
          ? {
              spaceId: existing.space_id,
              documentId: media.documentId,
              mediaId: media.mediaId,
              storageRoot:
                existing.storage_root === "document" ? "document" : "cache",
              mimeType: existing.mime_type,
              byteSize: existing.byte_size,
              width: existing.width,
              height: existing.height,
            }
          : undefined,
      );
      const extraProtectedDocumentIds =
        options?.pinDocument !== false ? [media.documentId] : [];
      return evictSnapshotsToCapInTx({
        extraProtectedDocumentIds,
        nowIso: accessedAt,
      });
    });
    if (appliedRevision !== null) {
      if (
        options?.releaseLeaseId !== undefined &&
        options.releaseLeaseId !== null
      ) {
        releaseLocalLeaseSocket(options.releaseLeaseId);
      }
      options?.onApplied?.(appliedRevision);
    }
    return report;
  }

  function listDocumentMedia(
    documentId: string,
  ): readonly LocalDocumentMediaRow[] {
    return driver
      .all(
        `select document_id, media_id, space_id, local_path, storage_root, mime_type,
                byte_size, width, height, evicted_at, last_accessed_at, revision
         from document_media_cache
         where document_id = ?
         order by media_id asc`,
        [documentId],
      )
      .map((row) => LocalDocumentMediaRowSchema.parse(row));
  }

  function upsertDocumentSnapshot(
    rawSnapshot: z.input<typeof SyncSnapshotSchema>,
    options?: {
      readonly nowIso?: string | undefined;
      readonly pinDocument?: boolean | undefined;
    },
  ): SnapshotEvictionReport {
    const snap = SyncSnapshotSchema.parse(rawSnapshot);
    const accessedAt = options?.nowIso ?? new Date().toISOString();
    const byteSize =
      snap.deletedAt === null ? computeUtf8ByteLength(snap.markdownContent) : 0;

    return driver.transaction(() => {
      assertNotMediaSweepLocked({ skipMetaRead: true });
      driver.run(
        `insert into document_snapshots (
          id, space_id, document_id, markdown_content, extracted_with,
          content_hash, byte_size, last_accessed_at, sync_seq, sync_xid,
          captured_at, deleted_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict(id) do update set
          markdown_content = excluded.markdown_content,
          extracted_with = excluded.extracted_with,
          content_hash = excluded.content_hash,
          byte_size = excluded.byte_size,
          last_accessed_at = case
            when document_snapshots.last_accessed_at > excluded.last_accessed_at
              then document_snapshots.last_accessed_at
            else excluded.last_accessed_at
          end,
          sync_seq = excluded.sync_seq,
          sync_xid = excluded.sync_xid,
          captured_at = excluded.captured_at,
          deleted_at = excluded.deleted_at
        where excluded.sync_xid > document_snapshots.sync_xid
           or (excluded.sync_xid = document_snapshots.sync_xid and excluded.sync_seq >= document_snapshots.sync_seq)`,
        [
          snap.id,
          snap.spaceId,
          snap.documentId,
          snap.markdownContent,
          snap.extractedWith,
          snap.contentHash,
          byteSize,
          accessedAt,
          snap.syncSeq,
          snap.syncXid,
          snap.capturedAt,
          snap.deletedAt,
        ],
      );
      assertNotMediaSweepLocked();
      driver.run("delete from evicted_snapshots where document_id = ?", [
        snap.documentId,
      ]);
      refreshSearchIndexInTx(driver, {
        snapshotDocumentIds: [snap.documentId],
      });
      const extraProtectedDocumentIds =
        options?.pinDocument !== false ? [snap.documentId] : [];
      return evictSnapshotsToCapInTx({
        extraProtectedDocumentIds,
        nowIso: accessedAt,
      });
    });
  }

  function getDocumentDownloadState(documentId: string): DocumentDownloadState {
    const rows = driver.all(
      `select
         case
           when exists (
             select 1 from retained_document_snapshots ds
             where ds.document_id = ? and ds.deleted_at is null
           ) then 'downloaded'
           when exists (
             select 1 from evicted_snapshots es
             where es.document_id = ?
           ) then 'evicted'
           else 'not_downloaded'
         end as download_state`,
      [documentId, documentId],
    );
    const first = rows[0];
    return first === undefined
      ? "not_downloaded"
      : DownloadStateRowSchema.parse(first).download_state;
  }

  function getSnapshotCacheStats(): SnapshotCacheStats {
    return readSnapshot(() => {
      const mediaBytes = readTotalMediaBytes();
      const totalBytes = readTotalSnapshotBytes();
      const snapCountRow = driver.all(
        "select count(*) as count from document_snapshots where deleted_at is null",
      )[0];
      const evictedCountRow = driver.all(
        "select count(*) as count from evicted_snapshots",
      )[0];
      return {
        totalBytes,
        mediaBytes,
        maxBytes: snapshotCacheCapBytes,
        snapshotCount:
          snapCountRow === undefined
            ? 0
            : CountRowSchema.parse(snapCountRow).count,
        evictedCount:
          evictedCountRow === undefined
            ? 0
            : CountRowSchema.parse(evictedCountRow).count,
        autoCachePaused: isSnapshotAutoCachePaused(),
        pinnedDocumentId,
      };
    });
  }

  function applyDelta(rawPayload: SyncDeltaPayload): SyncCursorState {
    const payload = SyncDeltaPayloadSchema.parse(rawPayload);
    const pendingSnapshot = [...pendingStandaloneHighlights.entries()];
    const result = driver.transaction(() => {
      assertNotMediaSweepLocked();
      let observedSpaceId: string | null = null;

      let deletedDocumentInDelta = false;
      for (const doc of payload.documents) {
        observedSpaceId ??= doc.spaceId;
        if (doc.deletedAt !== null) {
          deletedDocumentInDelta = true;
        }
        driver.run(
          `insert into documents (
            id, space_id, kind, title, author, canonical_url,
            reading_status, brain_status, fetch_status, reading_progress,
            reading_progress_unit, sync_seq, sync_xid, updated_at, deleted_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          on conflict(id) do update set
            title = excluded.title,
            author = excluded.author,
            canonical_url = excluded.canonical_url,
            reading_status = excluded.reading_status,
            brain_status = excluded.brain_status,
            fetch_status = excluded.fetch_status,
            reading_progress = excluded.reading_progress,
            reading_progress_unit = excluded.reading_progress_unit,
            sync_seq = excluded.sync_seq,
            sync_xid = excluded.sync_xid,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at
          where excluded.sync_xid > documents.sync_xid
             or (excluded.sync_xid = documents.sync_xid and excluded.sync_seq >= documents.sync_seq)`,
          [
            doc.id,
            doc.spaceId,
            doc.kind,
            doc.title,
            doc.author,
            doc.canonicalUrl,
            doc.readingStatus,
            doc.brainStatus,
            doc.fetchStatus,
            doc.readingProgress,
            doc.readingProgressUnit,
            doc.syncSeq,
            doc.syncXid,
            doc.updatedAt,
            doc.deletedAt,
          ],
        );
        pruneAcknowledgedEntityFromDelta({
          entityKey: `document:${doc.id}`,
          syncSeq: doc.syncSeq,
          updatedAt: doc.updatedAt,
          deletedAt: doc.deletedAt,
        });
        if (doc.deletedAt !== null) {
          driver.run("delete from evicted_snapshots where document_id = ?", [
            doc.id,
          ]);
        }
      }

      const tombstoneSnapshots: typeof payload.snapshots = [];
      const liveSnapshots: typeof payload.snapshots = [];
      for (const snap of payload.snapshots) {
        observedSpaceId ??= snap.spaceId;
        if (snap.deletedAt !== null) {
          tombstoneSnapshots.push(snap);
        } else {
          liveSnapshots.push(snap);
        }
      }

      const upsertSnapshotRowInTx = (
        snap: (typeof payload.snapshots)[number],
        byteSize: number,
      ): void => {
        driver.run(
          `insert into document_snapshots (
            id, space_id, document_id, markdown_content, extracted_with,
            content_hash, byte_size, last_accessed_at, sync_seq, sync_xid,
            captured_at, deleted_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          on conflict(id) do update set
            markdown_content = excluded.markdown_content,
            extracted_with = excluded.extracted_with,
            content_hash = excluded.content_hash,
            byte_size = excluded.byte_size,
            last_accessed_at = case
              when document_snapshots.last_accessed_at > excluded.last_accessed_at
                then document_snapshots.last_accessed_at
              else excluded.last_accessed_at
            end,
            sync_seq = excluded.sync_seq,
            sync_xid = excluded.sync_xid,
            deleted_at = excluded.deleted_at
          where excluded.sync_xid > document_snapshots.sync_xid
             or (excluded.sync_xid = document_snapshots.sync_xid and excluded.sync_seq >= document_snapshots.sync_seq)`,
          [
            snap.id,
            snap.spaceId,
            snap.documentId,
            snap.markdownContent,
            snap.extractedWith,
            snap.contentHash,
            byteSize,
            snap.capturedAt,
            snap.syncSeq,
            snap.syncXid,
            snap.capturedAt,
            snap.deletedAt,
          ],
        );
        driver.run("delete from evicted_snapshots where document_id = ?", [
          snap.documentId,
        ]);
      };

      for (const snap of tombstoneSnapshots) {
        upsertSnapshotRowInTx(snap, 0);
      }

      if (
        (payload.documents.length > 0 || tombstoneSnapshots.length > 0) &&
        (readTotalSnapshotBytes() > snapshotCacheCapBytes ||
          (isSnapshotAutoCachePaused() &&
            (hasEvictableReadSnapshot() ||
              deletedDocumentInDelta ||
              tombstoneSnapshots.length > 0)))
      ) {
        evictSnapshotsToCapInTx();
      }

      let pausedDuringPage = false;

      for (const snap of liveSnapshots) {
        const byteSize = computeUtf8ByteLength(snap.markdownContent);
        const isUnpinnedNewSnapshot =
          snap.documentId !== pinnedDocumentId &&
          isDocumentPinnedOffline(snap.documentId) === false &&
          !hasActiveSnapshotForDocument(snap.documentId);
        if (isUnpinnedNewSnapshot) {
          if (isSnapshotAutoCachePaused()) {
            pausedDuringPage = true;
            continue;
          }
          if (
            !isDocumentReadForEviction(snap.documentId) &&
            readTotalSnapshotBytes() + byteSize > snapshotCacheCapBytes
          ) {
            evictReadSnapshotsInTx({
              targetBytes: Math.max(0, snapshotCacheCapBytes - byteSize),
              protectedDocumentIds:
                pinnedDocumentId !== null ? [pinnedDocumentId] : [],
              nowIso: new Date().toISOString(),
            });
            if (readTotalSnapshotBytes() + byteSize > snapshotCacheCapBytes) {
              setSnapshotAutoCachePaused(true);
              pausedDuringPage = true;
              continue;
            }
          }
        }
        upsertSnapshotRowInTx(snap, byteSize);
        if (readTotalSnapshotBytes() > snapshotCacheCapBytes) {
          const midReport = evictSnapshotsToCapInTx();
          if (midReport.autoCachePaused) {
            pausedDuringPage = true;
          }
        }
      }

      if (deletedDocumentInDelta) {
        driver.run(
          "delete from pinned_offline_documents where document_id in (select id from documents where deleted_at is not null)",
        );
      }
      if (deletedDocumentInDelta || tombstoneSnapshots.length > 0) {
        reclaimOrphanedDeletedMediaInTx(
          new Date().toISOString(),
          new Set<string>(),
          [],
        );
      }

      if (
        !pausedDuringPage &&
        (payload.documents.length > 0 || payload.snapshots.length > 0) &&
        (readTotalSnapshotBytes() > snapshotCacheCapBytes ||
          isSnapshotAutoCachePaused())
      ) {
        evictSnapshotsToCapInTx();
      }

      for (const hl of payload.highlights) {
        observedSpaceId ??= hl.spaceId;
        const anchorJson =
          hl.anchor !== null && Object.keys(hl.anchor).length > 0
            ? JSON.stringify(hl.anchor)
            : null;
        driver.run(
          `insert into highlights (
            id, space_id, document_id, text, note, color,
            location_start, provenance, attributed_to, attributed_work,
            attributed_url, attributed_locator, converted_from_document_id,
            anchor_json, content_hash, sync_seq, sync_xid, updated_at, deleted_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          on conflict(id) do update set
            document_id = excluded.document_id,
            text = excluded.text,
            note = excluded.note,
            color = excluded.color,
            location_start = excluded.location_start,
            provenance = excluded.provenance,
            attributed_to = excluded.attributed_to,
            attributed_work = excluded.attributed_work,
            attributed_url = excluded.attributed_url,
            attributed_locator = excluded.attributed_locator,
            converted_from_document_id = excluded.converted_from_document_id,
            anchor_json = excluded.anchor_json,
            content_hash = excluded.content_hash,
            sync_seq = excluded.sync_seq,
            sync_xid = excluded.sync_xid,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at
          where excluded.sync_xid > highlights.sync_xid
             or (excluded.sync_xid = highlights.sync_xid and excluded.sync_seq >= highlights.sync_seq)`,
          [
            hl.id,
            hl.spaceId,
            hl.documentId,
            hl.text,
            hl.note,
            hl.color,
            hl.locationStart,
            hl.provenance,
            hl.attributedTo,
            hl.attributedWork,
            hl.attributedUrl,
            hl.attributedLocator,
            hl.convertedFromDocumentId,
            anchorJson,
            hl.contentHash,
            hl.syncSeq,
            hl.syncXid,
            hl.updatedAt,
            hl.deletedAt,
          ],
        );
        pruneAcknowledgedEntityFromDelta({
          entityKey: `highlight:${hl.id}`,
          syncSeq: hl.syncSeq,
          updatedAt: hl.updatedAt,
          deletedAt: hl.deletedAt,
        });
        if (hl.deletedAt !== null) {
          const [deletedHighlight] = driver.all(
            "select 1 as found from highlights where id = ? and space_id = ? and deleted_at is not null limit 1",
            [hl.id, hl.spaceId],
          );
          if (deletedHighlight !== undefined) {
            driver.run(
              "delete from project_items where id like ? and space_id = ? and highlight_id = ?",
              [
                `${PROVISIONAL_HIGHLIGHT_PROJECT_ITEM_PREFIX}%`,
                hl.spaceId,
                hl.id,
              ],
            );
            clearProvisionalProjectItemCausalMetaForHighlight(
              hl.spaceId,
              hl.id,
            );
          }
        }
        resolveAwaitingHighlightDependentsInTx(hl.spaceId, hl.id);
      }

      for (const card of payload.recallCards) {
        observedSpaceId ??= card.spaceId;
        driver.run(
          `insert into recall_cards (
            id, space_id, highlight_id, note_id, mode, front, back,
            due_at, stability, difficulty, elapsed_days, scheduled_days,
            reps, lapses, state, last_review_at, muted,
            sync_seq, sync_xid, created_at, updated_at, deleted_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          on conflict(id) do update set
            highlight_id = excluded.highlight_id,
            note_id = excluded.note_id,
            mode = excluded.mode,
            front = excluded.front,
            back = excluded.back,
            due_at = excluded.due_at,
            stability = excluded.stability,
            difficulty = excluded.difficulty,
            elapsed_days = excluded.elapsed_days,
            scheduled_days = excluded.scheduled_days,
            reps = excluded.reps,
            lapses = excluded.lapses,
            state = excluded.state,
            last_review_at = excluded.last_review_at,
            muted = excluded.muted,
            sync_seq = excluded.sync_seq,
            sync_xid = excluded.sync_xid,
            created_at = case
              when excluded.created_at <> '' then excluded.created_at
              else recall_cards.created_at
            end,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at
          where excluded.sync_xid > recall_cards.sync_xid
             or (excluded.sync_xid = recall_cards.sync_xid and excluded.sync_seq >= recall_cards.sync_seq)`,
          [
            card.id,
            card.spaceId,
            card.highlightId,
            card.noteId,
            card.mode,
            card.front,
            card.back,
            card.dueAt,
            card.stability,
            card.difficulty,
            card.elapsedDays,
            card.scheduledDays,
            card.reps,
            card.lapses,
            card.state,
            card.lastReviewAt,
            card.muted ? 1 : 0,
            card.syncSeq,
            card.syncXid,
            card.createdAt || card.updatedAt,
            card.updatedAt,
            card.deletedAt,
          ],
        );
        const ackRows = driver.all(
          `select base_sync_xid, base_sync_seq, reviewed_sync_xid, reviewed_sync_seq
           from acknowledged_reviews where card_id = ? limit 1`,
          [card.id],
        );
        const ackFirst = ackRows[0];
        if (ackFirst !== undefined) {
          const ackCursor = AcknowledgedReviewCursorRowSchema.parse(ackFirst);
          const targetCursor = extractAcknowledgedTargetCursor(ackCursor);
          const isReviewedRevisionDelivered =
            targetCursor !== null
              ? isCursorAtOrAfter(
                  { xid: card.syncXid, seq: card.syncSeq },
                  targetCursor,
                )
              : compareSyncCursor(
                  { xid: card.syncXid, seq: card.syncSeq },
                  {
                    xid: ackCursor.base_sync_xid,
                    seq: ackCursor.base_sync_seq,
                  },
                ) > 0;
          if (isReviewedRevisionDelivered) {
            driver.run("delete from acknowledged_reviews where card_id = ?", [
              card.id,
            ]);
          }
        }
      }

      for (const note of payload.notes) {
        observedSpaceId ??= note.spaceId;
        driver.run(
          `insert into notes (
            id, space_id, title, slug, body_markdown,
            sync_seq, sync_xid, updated_at, deleted_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)
          on conflict(id) do update set
            title = excluded.title,
            slug = excluded.slug,
            body_markdown = excluded.body_markdown,
            sync_seq = excluded.sync_seq,
            sync_xid = excluded.sync_xid,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at
          where excluded.sync_xid > notes.sync_xid
             or (excluded.sync_xid = notes.sync_xid and excluded.sync_seq >= notes.sync_seq)`,
          [
            note.id,
            note.spaceId,
            note.title,
            note.slug,
            note.bodyMarkdown,
            note.syncSeq,
            note.syncXid,
            note.updatedAt,
            note.deletedAt,
          ],
        );
        pruneAcknowledgedEntityFromDelta({
          entityKey: `note:${note.id}`,
          syncSeq: note.syncSeq,
          updatedAt: note.updatedAt,
          deletedAt: note.deletedAt,
        });
        pruneAcknowledgedEntityFromDelta({
          entityKey: `note:${note.slug}`,
          syncSeq: note.syncSeq,
          updatedAt: note.updatedAt,
          deletedAt: note.deletedAt,
        });
      }

      for (const link of payload.knowledgeLinks) {
        observedSpaceId ??= link.spaceId;
        driver.run(
          `insert into knowledge_links (
            id, space_id, from_type, from_id, to_type, to_id,
            relation, sync_seq, sync_xid, created_at, deleted_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          on conflict(id) do update set
            from_type = excluded.from_type,
            from_id = excluded.from_id,
            to_type = excluded.to_type,
            to_id = excluded.to_id,
            relation = excluded.relation,
            sync_seq = excluded.sync_seq,
            sync_xid = excluded.sync_xid,
            created_at = excluded.created_at,
            deleted_at = excluded.deleted_at
          where excluded.sync_xid > knowledge_links.sync_xid
             or (excluded.sync_xid = knowledge_links.sync_xid and excluded.sync_seq >= knowledge_links.sync_seq)`,
          [
            link.id,
            link.spaceId,
            link.fromType,
            link.fromId,
            link.toType,
            link.toId,
            link.relation,
            link.syncSeq,
            link.syncXid,
            link.createdAt,
            link.deletedAt,
          ],
        );
      }

      for (const project of payload.projects) {
        observedSpaceId ??= project.spaceId;
        driver.run(
          `insert into projects (
            id, space_id, name, description_markdown, status, learning_paused,
            sync_seq, sync_xid, updated_at, deleted_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          on conflict(id) do update set
            name = excluded.name,
            description_markdown = excluded.description_markdown,
            status = excluded.status,
            learning_paused = excluded.learning_paused,
            sync_seq = excluded.sync_seq,
            sync_xid = excluded.sync_xid,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at
          where excluded.sync_xid > projects.sync_xid
             or (excluded.sync_xid = projects.sync_xid and excluded.sync_seq >= projects.sync_seq)`,
          [
            project.id,
            project.spaceId,
            project.name,
            project.descriptionMarkdown,
            project.status,
            project.learningPaused ? 1 : 0,
            project.syncSeq,
            project.syncXid,
            project.updatedAt,
            project.deletedAt,
          ],
        );
        pruneAcknowledgedEntityFromDelta({
          entityKey: `project:${project.id}`,
          syncSeq: project.syncSeq,
          updatedAt: project.updatedAt,
          deletedAt: project.deletedAt,
        });
        if (project.deletedAt !== null) {
          const [deletedProject] = driver.all(
            "select 1 as found from projects where id = ? and space_id = ? and deleted_at is not null limit 1",
            [project.id, project.spaceId],
          );
          if (deletedProject !== undefined) {
            driver.run(
              "delete from project_items where id like ? and space_id = ? and project_id = ?",
              [
                `${PROVISIONAL_HIGHLIGHT_PROJECT_ITEM_PREFIX}%`,
                project.spaceId,
                project.id,
              ],
            );
            clearProvisionalProjectItemCausalMetaForProject(
              project.spaceId,
              project.id,
            );
          }
        }
      }

      const touchedHighlightProjectPairs = new Map<
        string,
        {
          readonly spaceId: string;
          readonly projectId: string;
          readonly highlightId: string;
        }
      >();
      for (const item of payload.projectItems) {
        observedSpaceId ??= item.spaceId;
        if (item.highlightId !== null) {
          touchedHighlightProjectPairs.set(
            `${item.spaceId}:${item.projectId}:${item.highlightId}`,
            {
              spaceId: item.spaceId,
              projectId: item.projectId,
              highlightId: item.highlightId,
            },
          );
        }
        upsertCanonicalProjectItemInTx(item, item.spaceId, "delta");
      }
      for (const pair of touchedHighlightProjectPairs.values()) {
        const provisionalId = provisionalHighlightProjectItemId(
          pair.projectId,
          pair.highlightId,
        );
        const [provisionalRow] = driver.all(
          "select updated_at from project_items where id = ? and space_id = ? limit 1",
          [provisionalId, pair.spaceId],
        );
        if (provisionalRow === undefined) {
          continue;
        }
        const provisionalUpdatedAt = normalizeComparableIso(
          UpdatedAtRowSchema.parse(provisionalRow).updated_at,
        );
        const provisionalMeta = readProvisionalProjectItemCausalMeta(
          pair.spaceId,
          pair.projectId,
          pair.highlightId,
        );
        const canonicalRows = driver
          .all(
            `select deleted_at, updated_at, sync_xid, sync_seq
             from project_items
             where space_id = ?
               and project_id = ?
               and highlight_id = ?
               and id not like ?`,
            [
              pair.spaceId,
              pair.projectId,
              pair.highlightId,
              `${PROVISIONAL_HIGHLIGHT_PROJECT_ITEM_PREFIX}%`,
            ],
          )
          .map((row) => CanonicalProjectItemRevisionRowSchema.parse(row));
        let shouldDeleteProvisional = false;
        if (
          provisionalMeta !== null &&
          provisionalMeta.minSyncXid !== null &&
          provisionalMeta.minSyncSeq !== null
        ) {
          const minSyncXid = provisionalMeta.minSyncXid;
          const minSyncSeq = provisionalMeta.minSyncSeq;
          shouldDeleteProvisional = canonicalRows.some(
            (row) =>
              (minSyncSeq > 0 && row.sync_seq >= minSyncSeq) ||
              isCanonicalRevisionAtLeast(row, minSyncXid, minSyncSeq),
          );
        } else if (provisionalMeta?.acknowledged === true) {
          shouldDeleteProvisional = canonicalRows.some(
            (row) =>
              row.sync_seq > provisionalMeta.observedCursorSeq ||
              isCanonicalRevisionAfter(
                row,
                provisionalMeta.observedCursorXid,
                provisionalMeta.observedCursorSeq,
              ),
          );
        } else {
          if (
            provisionalMeta !== null &&
            canonicalRows.some(
              (row) =>
                row.deleted_at === null &&
                (row.sync_seq > provisionalMeta.observedCursorSeq ||
                  isCanonicalRevisionAfter(
                    row,
                    provisionalMeta.observedCursorXid,
                    provisionalMeta.observedCursorSeq,
                  )),
            )
          ) {
            shouldDeleteProvisional = true;
          } else {
            let maxCanonicalUpdatedAt: string | null = null;
            for (const row of canonicalRows) {
              const normalized = normalizeComparableIso(row.updated_at);
              if (
                maxCanonicalUpdatedAt === null ||
                normalized > maxCanonicalUpdatedAt
              ) {
                maxCanonicalUpdatedAt = normalized;
              }
            }
            shouldDeleteProvisional =
              maxCanonicalUpdatedAt !== null &&
              provisionalUpdatedAt <= maxCanonicalUpdatedAt;
          }
        }
        if (shouldDeleteProvisional) {
          driver.run(
            "delete from project_items where id = ? and space_id = ?",
            [provisionalId, pair.spaceId],
          );
          clearProvisionalProjectItemCausalMeta(
            pair.spaceId,
            pair.projectId,
            pair.highlightId,
          );
        }
      }

      for (const ev of payload.captureEvents) {
        observedSpaceId ??= ev.spaceId;
        driver.run(
          `insert into capture_events (
            id, space_id, provider, idempotency_key, state,
            destination_project_id, fallback_to_inbox, resolved_to_inbox,
            result_document_id, result_highlight_id, result_note_id,
            error_code, error_message, retry_count, payload_purged_at,
            sync_seq, sync_xid, created_at, updated_at, completed_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          on conflict(id) do update set
            state = excluded.state,
            destination_project_id = excluded.destination_project_id,
            fallback_to_inbox = excluded.fallback_to_inbox,
            resolved_to_inbox = excluded.resolved_to_inbox,
            result_document_id = excluded.result_document_id,
            result_highlight_id = excluded.result_highlight_id,
            result_note_id = excluded.result_note_id,
            error_code = excluded.error_code,
            error_message = excluded.error_message,
            retry_count = excluded.retry_count,
            payload_purged_at = excluded.payload_purged_at,
            sync_seq = excluded.sync_seq,
            sync_xid = excluded.sync_xid,
            updated_at = excluded.updated_at,
            completed_at = excluded.completed_at
          where excluded.sync_xid > capture_events.sync_xid
             or (excluded.sync_xid = capture_events.sync_xid and excluded.sync_seq >= capture_events.sync_seq)`,
          [
            ev.id,
            ev.spaceId,
            ev.provider,
            ev.idempotencyKey,
            ev.state,
            ev.destinationProjectId,
            ev.fallbackToInbox ? 1 : 0,
            ev.resolvedToInbox ? 1 : 0,
            ev.resultDocumentId,
            ev.resultHighlightId,
            ev.resultNoteId,
            ev.errorCode,
            ev.errorMessage,
            ev.retryCount,
            ev.payloadPurgedAt,
            ev.syncSeq,
            ev.syncXid,
            ev.createdAt,
            ev.updatedAt,
            ev.completedAt,
          ],
        );
      }

      for (const enrolment of payload.learningEnrolments) {
        observedSpaceId ??= enrolment.spaceId;
        if (enrolment.highlightId !== null) {
          driver.run(
            `delete from learning_enrolments
             where highlight_id = ? and id <> ? and sync_xid = 0 and sync_seq = 0`,
            [enrolment.highlightId, enrolment.id],
          );
        } else if (enrolment.noteId !== null) {
          driver.run(
            `delete from learning_enrolments
             where note_id = ? and id <> ? and sync_xid = 0 and sync_seq = 0`,
            [enrolment.noteId, enrolment.id],
          );
        }
        driver.run(
          `insert into learning_enrolments (
            id, space_id, highlight_id, note_id, status, enrolled_at,
            sync_seq, sync_xid, updated_at, deleted_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          on conflict(id) do update set
            highlight_id = excluded.highlight_id,
            note_id = excluded.note_id,
            status = excluded.status,
            enrolled_at = excluded.enrolled_at,
            sync_seq = excluded.sync_seq,
            sync_xid = excluded.sync_xid,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at
          where excluded.sync_xid > learning_enrolments.sync_xid
             or (excluded.sync_xid = learning_enrolments.sync_xid and excluded.sync_seq >= learning_enrolments.sync_seq)`,
          [
            enrolment.id,
            enrolment.spaceId,
            enrolment.highlightId,
            enrolment.noteId,
            enrolment.status,
            enrolment.enrolledAt,
            enrolment.syncSeq,
            enrolment.syncXid,
            enrolment.updatedAt,
            enrolment.deletedAt,
          ],
        );
        const enrolmentEntityKey =
          enrolment.highlightId !== null
            ? `learning_enrolment:highlight:${enrolment.highlightId}`
            : enrolment.noteId !== null
              ? `learning_enrolment:note:${enrolment.noteId}`
              : null;
        if (enrolmentEntityKey !== null) {
          pruneAcknowledgedEntityFromDelta({
            entityKey: enrolmentEntityKey,
            syncSeq: enrolment.syncSeq,
            updatedAt: enrolment.updatedAt,
            deletedAt: enrolment.deletedAt,
          });
        }
      }

      for (const rev of payload.reviewEvents) {
        observedSpaceId ??= rev.spaceId;
        driver.run(
          `insert into review_events (
            id, space_id, client_event_id, mode, highlight_id, note_id,
            card_id, rating, surface, reviewed_at, client_reviewed_at,
            received_at, duration_ms, sync_seq, sync_xid, created_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          on conflict(id) do nothing`,
          [
            rev.id,
            rev.spaceId,
            rev.clientEventId,
            rev.mode,
            rev.highlightId,
            rev.noteId,
            rev.cardId,
            rev.rating,
            rev.surface,
            rev.reviewedAt,
            rev.clientReviewedAt,
            rev.receivedAt,
            rev.durationMs,
            rev.syncSeq,
            rev.syncXid,
            rev.createdAt,
          ],
        );
      }

      pruneAppliedRemovals(driver);
      refreshSearchIndexInTx(driver, {
        documentIds: payload.documents.map((doc) => doc.id),
        snapshotDocumentIds: payload.snapshots.map((snap) => snap.documentId),
        highlightIds: payload.highlights.map((hl) => hl.id),
        noteIds: payload.notes.map((note) => note.id),
      });
      if (observedSpaceId !== null && getActiveSpaceId() === null) {
        setActiveSpaceId(observedSpaceId);
      }

      const currentCursor = getSyncCursor();
      const incomingCursor: SyncCursor = payload.nextCursor ?? {
        xid: payload.cursorXid,
        seq: payload.cursorSeq,
      };
      const nextCursor =
        compareSyncCursor(incomingCursor, currentCursor) > 0
          ? incomingCursor
          : currentCursor;
      writeMeta("cursor_xid", String(nextCursor.xid));
      writeMeta("cursor_seq", String(nextCursor.seq));

      for (const [, entry] of pendingSnapshot) {
        upsertStandaloneHighlightInTx(entry);
      }

      return getStats();
    });
    for (const [id, entry] of pendingSnapshot) {
      if (pendingStandaloneHighlights.get(id) === entry) {
        pendingStandaloneHighlights.delete(id);
      }
    }
    if (pendingStandaloneHighlights.size === 0) {
      clearPendingStandaloneFlushTimer();
    }
    return result;
  }

  function readAcknowledgedReviewCardIds(): ReadonlySet<string> {
    const activeSpaceId = getActiveSpaceId();
    const ackRows =
      activeSpaceId !== null
        ? driver.all(
            `select card_id
             from acknowledged_reviews
             where space_id = ? or space_id = ''`,
            [activeSpaceId],
          )
        : driver.all("select card_id from acknowledged_reviews");
    const cardIds = new Set<string>();
    for (const row of ackRows) {
      const parsedRow = CardIdRowSchema.safeParse(row);
      if (parsedRow.success) {
        cardIds.add(parsedRow.data.card_id);
      }
    }
    return cardIds;
  }

  const DependentOutboxRowSchema = z.object({
    id: z.string(),
    kind: z.enum(OUTBOX_KINDS),
    payload_json: z.string(),
    pending_highlight_id: z.string().nullable(),
  });

  const HighlightDeltaStateRowSchema = z.object({
    document_id: z.string().nullable(),
    converted_from_document_id: z.string().nullable(),
    note: z.string().nullable().optional(),
    sync_seq: z.number(),
    sync_xid: z.number(),
    updated_at: z.string(),
    deleted_at: z.string().nullable(),
  });

  const AWAITING_HIGHLIGHT_BASE_NOTE_META_PREFIX =
    "awaiting_highlight_base_note:";
  const PROJECT_ITEMS_OP_CURSOR_META_PREFIX = "project_items_op_cursor:";
  const LOCAL_PROJECT_MEMBERSHIP_SEQ_META_KEY = "local_project_membership_seq";
  const PROVISIONAL_PROJECT_ITEM_CAUSAL_META_PREFIX =
    "provisional_project_item_causal:";

  function readLocalProjectMembershipSeq(): number {
    const rows = driver.all(
      "select value from sync_meta where key = ? limit 1",
      [LOCAL_PROJECT_MEMBERSHIP_SEQ_META_KEY],
    );
    const first = rows[0];
    if (first === undefined) return 0;
    const parsed = Number.parseInt(MetaRowSchema.parse(first).value, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }

  function nextLocalProjectMembershipSeq(): number {
    const next = readLocalProjectMembershipSeq() + 1;
    writeMeta(LOCAL_PROJECT_MEMBERSHIP_SEQ_META_KEY, String(next));
    return next;
  }

  function provisionalProjectItemCausalMetaKey(
    spaceId: string,
    projectId: string,
    highlightId: string,
  ): string {
    return `${PROVISIONAL_PROJECT_ITEM_CAUSAL_META_PREFIX}${spaceId}:${projectId}:${highlightId}`;
  }

  function writeProvisionalProjectItemCausalMeta(
    spaceId: string,
    projectId: string,
    highlightId: string,
    meta: z.infer<typeof ProvisionalProjectItemCausalMetaSchema>,
  ): void {
    writeMeta(
      provisionalProjectItemCausalMetaKey(spaceId, projectId, highlightId),
      JSON.stringify(meta),
    );
  }

  function readProvisionalProjectItemCausalMeta(
    spaceId: string,
    projectId: string,
    highlightId: string,
  ): z.infer<typeof ProvisionalProjectItemCausalMetaSchema> | null {
    const rows = driver.all(
      "select value from sync_meta where key = ? limit 1",
      [provisionalProjectItemCausalMetaKey(spaceId, projectId, highlightId)],
    );
    const first = rows[0];
    if (first === undefined) return null;
    try {
      const parsed = ProvisionalProjectItemCausalMetaSchema.safeParse(
        JSON.parse(MetaRowSchema.parse(first).value),
      );
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  function clearProvisionalProjectItemCausalMeta(
    spaceId: string,
    projectId: string,
    highlightId: string,
  ): void {
    driver.run("delete from sync_meta where key = ?", [
      provisionalProjectItemCausalMetaKey(spaceId, projectId, highlightId),
    ]);
  }

  function clearProvisionalProjectItemCausalMetaForHighlight(
    spaceId: string,
    highlightId: string,
  ): void {
    const pattern =
      spaceId.length > 0
        ? `${PROVISIONAL_PROJECT_ITEM_CAUSAL_META_PREFIX}${spaceId}:%:${highlightId}`
        : `${PROVISIONAL_PROJECT_ITEM_CAUSAL_META_PREFIX}%:${highlightId}`;
    driver.run("delete from sync_meta where key like ?", [pattern]);
  }

  function clearProvisionalProjectItemCausalMetaForProject(
    spaceId: string,
    projectId: string,
  ): void {
    const pattern =
      spaceId.length > 0
        ? `${PROVISIONAL_PROJECT_ITEM_CAUSAL_META_PREFIX}${spaceId}:${projectId}:%`
        : `${PROVISIONAL_PROJECT_ITEM_CAUSAL_META_PREFIX}%:${projectId}:%`;
    driver.run("delete from sync_meta where key like ?", [pattern]);
  }

  function upsertCanonicalProjectItemInTx(
    row: CanonicalProjectItemAck,
    fallbackSpaceId: string,
    source: "delta" | "ack",
  ): boolean {
    const rowSpaceId = row.spaceId.length > 0 ? row.spaceId : fallbackSpaceId;
    const rowUpdatedIso = normalizeComparableIso(row.updatedAt);
    if (source === "ack" && row.deletedAt === null) {
      let hasNewerCanonical = false;
      if (row.highlightId !== null) {
        const newerRows = driver.all(
          `select 1 as found
           from project_items
           where space_id = ?
             and project_id = ?
             and highlight_id = ?
             and id not like ?
             and (sync_seq > ? or (sync_seq = ? and sync_xid > ?))
           limit 1`,
          [
            rowSpaceId,
            row.projectId,
            row.highlightId,
            `${PROVISIONAL_HIGHLIGHT_PROJECT_ITEM_PREFIX}%`,
            row.syncSeq,
            row.syncSeq,
            row.syncXid,
          ],
        );
        hasNewerCanonical = newerRows.length > 0;
      } else if (row.documentId !== null) {
        const newerRows = driver.all(
          `select 1 as found
           from project_items
           where space_id = ?
             and project_id = ?
             and document_id = ?
             and (sync_seq > ? or (sync_seq = ? and sync_xid > ?))
           limit 1`,
          [
            rowSpaceId,
            row.projectId,
            row.documentId,
            row.syncSeq,
            row.syncSeq,
            row.syncXid,
          ],
        );
        hasNewerCanonical = newerRows.length > 0;
      } else if (row.noteId !== null) {
        const newerRows = driver.all(
          `select 1 as found
           from project_items
           where space_id = ?
             and project_id = ?
             and note_id = ?
             and (sync_seq > ? or (sync_seq = ? and sync_xid > ?))
           limit 1`,
          [
            rowSpaceId,
            row.projectId,
            row.noteId,
            row.syncSeq,
            row.syncSeq,
            row.syncXid,
          ],
        );
        hasNewerCanonical = newerRows.length > 0;
      }
      if (hasNewerCanonical) {
        return false;
      }
    }
    const rowDeletedIso =
      row.deletedAt !== null ? normalizeComparableIso(row.deletedAt) : null;
    driver.run(
      `insert into project_items (
         id, space_id, project_id, document_id, highlight_id, note_id,
         sync_seq, sync_xid, updated_at, deleted_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set
         project_id = excluded.project_id,
         document_id = excluded.document_id,
         highlight_id = excluded.highlight_id,
         note_id = excluded.note_id,
         sync_seq = excluded.sync_seq,
         sync_xid = excluded.sync_xid,
         updated_at = excluded.updated_at,
         deleted_at = excluded.deleted_at
       where excluded.sync_seq > project_items.sync_seq
          or (excluded.sync_seq = project_items.sync_seq and excluded.sync_xid >= project_items.sync_xid)`,
      [
        row.id,
        rowSpaceId,
        row.projectId,
        row.documentId,
        row.highlightId,
        row.noteId,
        row.syncSeq,
        row.syncXid,
        rowUpdatedIso,
        rowDeletedIso,
      ],
    );
    if (source === "ack" || row.deletedAt === null) {
      const supersededAtIso = rowDeletedIso ?? rowUpdatedIso;
      if (row.highlightId !== null) {
        driver.run(
          `update project_items
           set deleted_at = coalesce(deleted_at, ?)
           where space_id = ?
             and project_id = ?
             and highlight_id = ?
             and id != ?
             and id not like ?
             and deleted_at is null
             and (sync_seq < ? or (sync_seq = ? and sync_xid < ?))`,
          [
            supersededAtIso,
            rowSpaceId,
            row.projectId,
            row.highlightId,
            row.id,
            `${PROVISIONAL_HIGHLIGHT_PROJECT_ITEM_PREFIX}%`,
            row.syncSeq,
            row.syncSeq,
            row.syncXid,
          ],
        );
      } else if (row.documentId !== null) {
        driver.run(
          `update project_items
           set deleted_at = coalesce(deleted_at, ?)
           where space_id = ?
             and project_id = ?
             and document_id = ?
             and id != ?
             and deleted_at is null
             and (sync_seq < ? or (sync_seq = ? and sync_xid < ?))`,
          [
            supersededAtIso,
            rowSpaceId,
            row.projectId,
            row.documentId,
            row.id,
            row.syncSeq,
            row.syncSeq,
            row.syncXid,
          ],
        );
      } else if (row.noteId !== null) {
        driver.run(
          `update project_items
           set deleted_at = coalesce(deleted_at, ?)
           where space_id = ?
             and project_id = ?
             and note_id = ?
             and id != ?
             and deleted_at is null
             and (sync_seq < ? or (sync_seq = ? and sync_xid < ?))`,
          [
            supersededAtIso,
            rowSpaceId,
            row.projectId,
            row.noteId,
            row.id,
            row.syncSeq,
            row.syncSeq,
            row.syncXid,
          ],
        );
      }
    }
    return true;
  }

  function writeProjectItemsOpCursor(
    outboxId: string,
    cursor: SyncCursor = getSyncCursor(),
  ): void {
    if (outboxId.length === 0) return;
    writeMeta(
      `${PROJECT_ITEMS_OP_CURSOR_META_PREFIX}${outboxId}`,
      JSON.stringify({
        xid: cursor.xid,
        seq: cursor.seq,
        localSeq: readLocalProjectMembershipSeq(),
      }),
    );
  }

  function readProjectItemsOpCursor(
    outboxId: string,
  ): z.infer<typeof ProjectItemsOpCursorSchema> | null {
    if (outboxId.length === 0) return null;
    const rows = driver.all(
      "select value from sync_meta where key = ? limit 1",
      [`${PROJECT_ITEMS_OP_CURSOR_META_PREFIX}${outboxId}`],
    );
    const first = rows[0];
    if (first === undefined) return null;
    try {
      const parsed = ProjectItemsOpCursorSchema.safeParse(
        JSON.parse(MetaRowSchema.parse(first).value),
      );
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  function clearProjectItemsOpCursor(outboxId: string): void {
    if (outboxId.length === 0) return;
    driver.run("delete from sync_meta where key = ?", [
      `${PROJECT_ITEMS_OP_CURSOR_META_PREFIX}${outboxId}`,
    ]);
  }

  const AwaitingHighlightBaseNoteSchema = z.object({
    note: z.string().nullable(),
    origin: HighlightOriginSchema.optional(),
  });

  function writeAwaitingHighlightBaseNote(
    outboxId: string,
    note: string | null,
    origin?: HighlightOrigin,
  ): void {
    if (outboxId.length === 0) return;
    writeMeta(
      `${AWAITING_HIGHLIGHT_BASE_NOTE_META_PREFIX}${outboxId}`,
      JSON.stringify({ note, origin }),
    );
  }

  function readAwaitingHighlightBaseNote(
    outboxId: string,
  ): z.infer<typeof AwaitingHighlightBaseNoteSchema> | null {
    if (outboxId.length === 0) return null;
    const rows = driver.all(
      "select value from sync_meta where key = ? limit 1",
      [`${AWAITING_HIGHLIGHT_BASE_NOTE_META_PREFIX}${outboxId}`],
    );
    const first = rows[0];
    if (first === undefined) return null;
    try {
      const parsed = AwaitingHighlightBaseNoteSchema.safeParse(
        JSON.parse(MetaRowSchema.parse(first).value),
      );
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  function clearAwaitingHighlightBaseNote(outboxId: string): void {
    if (outboxId.length === 0) return;
    driver.run("delete from sync_meta where key = ?", [
      `${AWAITING_HIGHLIGHT_BASE_NOTE_META_PREFIX}${outboxId}`,
    ]);
  }

  function normalizeComparableHighlightNote(
    note: string | null | undefined,
  ): string {
    return note ?? "";
  }

  function hasHighlightUpdateNotePatch(payloadJson: string): boolean {
    try {
      const parsed = OutboxPayloadRecordSchema.safeParse(
        JSON.parse(payloadJson),
      );
      return parsed.success && parsed.data.note !== undefined;
    } catch {
      return false;
    }
  }

  function rewriteDependentHighlightPayload(params: {
    readonly kind: OutboxKind;
    readonly payloadJson: string;
    readonly fromDraftId: string | null;
    readonly serverId: string;
    readonly revision?:
      | {
          readonly syncSeq: number;
          readonly updatedAt: string;
          readonly origin?: HighlightOrigin;
        }
      | undefined;
  }): string {
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(params.payloadJson);
    } catch {
      return params.payloadJson;
    }
    const parsedRecord = OutboxPayloadRecordSchema.safeParse(parsedRaw);
    if (!parsedRecord.success) {
      return params.payloadJson;
    }
    const next: Record<string, unknown> = { ...parsedRecord.data };
    const matchesDraft = (value: unknown): boolean =>
      typeof value === "string" &&
      (params.fromDraftId === null || value === params.fromDraftId);

    switch (params.kind) {
      case "highlight.update":
      case "highlight.standalone.update": {
        if (matchesDraft(next.id) || typeof next.id !== "string") {
          next.id = params.serverId;
        }
        if (params.revision !== undefined) {
          next.baseSyncSeq = params.revision.syncSeq;
          next.baseUpdatedAt = params.revision.updatedAt;
        }
        break;
      }
      case "highlight.delete": {
        next.id = params.serverId;
        if (params.revision !== undefined) {
          next.baseSyncSeq = params.revision.syncSeq;
          next.origin = params.revision.origin;
        }
        break;
      }
      case "project.items.add":
      case "project.items.remove": {
        if (Array.isArray(next.items)) {
          next.items = next.items.map((item) => {
            const parsedItem = OutboxPayloadRecordSchema.safeParse(item);
            if (
              parsedItem.success &&
              parsedItem.data.kind === "highlight" &&
              matchesDraft(parsedItem.data.highlightId)
            ) {
              return { ...parsedItem.data, highlightId: params.serverId };
            }
            return item;
          });
        }
        break;
      }
      case "learning.enrolment.set": {
        const parsedSubject = OutboxPayloadRecordSchema.safeParse(next.subject);
        if (
          parsedSubject.success &&
          parsedSubject.data.kind === "highlight" &&
          matchesDraft(parsedSubject.data.highlightId)
        ) {
          next.subject = {
            ...parsedSubject.data,
            highlightId: params.serverId,
          };
        }
        break;
      }
      default:
        break;
    }
    return JSON.stringify(next);
  }

  function resolveAwaitingHighlightDependentsInTx(
    spaceId: string,
    highlightId: string,
  ): void {
    const awaitingRows = driver
      .all(
        `select id, kind, payload_json, pending_highlight_id
         from sync_outbox
         where status = 'queued'
           and awaiting_revision = 1
           and pending_highlight_id = ?
           and (space_id = ? or space_id = '')
         order by created_at asc, rowid asc`,
        [highlightId, spaceId],
      )
      .map((row) => DependentOutboxRowSchema.parse(row));
    if (awaitingRows.length === 0) return;

    const [hlRow] =
      spaceId.length > 0
        ? driver.all(
            `select document_id, converted_from_document_id, note, sync_seq, sync_xid, updated_at, deleted_at
             from highlights
             where id = ? and space_id = ?
             limit 1`,
            [highlightId, spaceId],
          )
        : driver.all(
            `select document_id, converted_from_document_id, note, sync_seq, sync_xid, updated_at, deleted_at
             from highlights
             where id = ?
             limit 1`,
            [highlightId],
          );
    if (hlRow === undefined) return;
    const state = HighlightDeltaStateRowSchema.parse(hlRow);
    if (state.sync_seq <= 0 && state.deleted_at === null) return;
    const origin = {
      documentId: state.document_id,
      convertedFromDocumentId: state.converted_from_document_id,
    };

    for (const dep of awaitingRows) {
      const expectedBaseNote = readAwaitingHighlightBaseNote(dep.id);
      clearAwaitingHighlightBaseNote(dep.id);
      const expectedOrigin = expectedBaseNote?.origin;
      const changedOrigin =
        expectedOrigin !== undefined
          ? expectedOrigin.documentId !== origin.documentId ||
            expectedOrigin.convertedFromDocumentId !==
              origin.convertedFromDocumentId
          : ((dep.kind === "highlight.update" ||
              dep.kind === "highlight.delete") &&
              origin.documentId === null) ||
            (dep.kind === "highlight.standalone.update" &&
              origin.documentId !== null);
      if (state.deleted_at !== null || changedOrigin) {
        driver.run(
          `update sync_outbox
             set status = 'failed',
                 error_reason = ?,
                 attempt_count = attempt_count + 1,
                 awaiting_revision = 0,
                 pending_highlight_id = null,
                 next_attempt_at = null
             where id = ?`,
          [
            "stale_base: Highlight origin changed or the passage was deleted before the revision arrived",
            dep.id,
          ],
        );
        continue;
      }
      if (
        (dep.kind === "highlight.update" ||
          dep.kind === "highlight.standalone.update") &&
        expectedBaseNote !== null &&
        hasHighlightUpdateNotePatch(dep.payload_json) &&
        normalizeComparableHighlightNote(state.note) !==
          normalizeComparableHighlightNote(expectedBaseNote.note)
      ) {
        const staleSyncSeq = Math.max(0, state.sync_seq - 1);
        const stateUpdatedMs = Date.parse(state.updated_at);
        const staleUpdatedAt = Number.isFinite(stateUpdatedMs)
          ? new Date(stateUpdatedMs - 1).toISOString()
          : state.updated_at;
        const stalePayloadJson = rewriteDependentHighlightPayload({
          kind: dep.kind,
          payloadJson: dep.payload_json,
          fromDraftId: highlightId,
          serverId: highlightId,
          revision: {
            syncSeq: staleSyncSeq,
            updatedAt: staleUpdatedAt,
          },
        });
        driver.run(
          `update sync_outbox
           set payload_json = ?,
               status = 'failed',
               error_reason = ?,
               attempt_count = attempt_count + 1,
               awaiting_revision = 0,
               pending_highlight_id = null,
               next_attempt_at = null
           where id = ?`,
          [
            stalePayloadJson,
            "conflict: stale_base (Highlight note changed on another device before authoritative revision arrived)",
            dep.id,
          ],
        );
        continue;
      }
      const nextPayloadJson = rewriteDependentHighlightPayload({
        kind: dep.kind,
        payloadJson: dep.payload_json,
        fromDraftId: highlightId,
        serverId: highlightId,
        revision: {
          syncSeq: state.sync_seq,
          updatedAt: state.updated_at,
          origin,
        },
      });
      driver.run(
        `update sync_outbox
         set payload_json = ?,
             awaiting_revision = 0,
             pending_highlight_id = null
         where id = ?`,
        [nextPayloadJson, dep.id],
      );
    }
  }

  function resolveCreatedHighlightId(
    spaceId: string,
    draftId: string,
  ): string | null {
    if (spaceId.length === 0 || draftId.length === 0) {
      return null;
    }
    const rows = driver.all(
      "select value from sync_meta where key = ? limit 1",
      [`created_highlight_alias:${spaceId}:${draftId}`],
    );
    const first = rows[0];
    if (first === undefined) return null;
    const value = MetaRowSchema.parse(first).value;
    return value.length > 0 ? value : null;
  }

  function resolveCreatedHighlightRevision(
    spaceId: string,
    draftId: string,
  ): z.infer<typeof CreatedHighlightRevisionSchema> | null {
    if (spaceId.length === 0 || draftId.length === 0) {
      return null;
    }
    const rows = driver.all(
      "select value from sync_meta where key = ? limit 1",
      [`created_highlight_revision:${spaceId}:${draftId}`],
    );
    const first = rows[0];
    if (first === undefined) return null;
    try {
      const parsed = CreatedHighlightRevisionSchema.safeParse(
        JSON.parse(MetaRowSchema.parse(first).value),
      );
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  function resolveAcknowledgedHighlightOpRevision(
    spaceId: string,
    opId: string,
  ): AcknowledgedHighlightOpRevision | null {
    if (spaceId.length === 0 || opId.length === 0) {
      return null;
    }
    const rows = driver.all(
      "select value from sync_meta where key = ? limit 1",
      [`acknowledged_highlight_op_revision:${spaceId}:${opId}`],
    );
    const first = rows[0];
    if (first === undefined) return null;
    try {
      const parsed = AcknowledgedHighlightOpRevisionSchema.safeParse(
        JSON.parse(MetaRowSchema.parse(first).value),
      );
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  function isCreatedHighlightDeduplicated(
    spaceId: string,
    draftId: string,
  ): boolean {
    if (spaceId.length === 0 || draftId.length === 0) {
      return false;
    }
    const rows = driver.all(
      "select value from sync_meta where key = ? limit 1",
      [`created_highlight_dedup:${spaceId}:${draftId}`],
    );
    const first = rows[0];
    return first !== undefined && MetaRowSchema.parse(first).value === "1";
  }

  function markDeduplicatedDeleteProtected(
    outboxId: string,
    serverId: string,
  ): void {
    if (outboxId.length === 0) return;
    writeMeta(
      `${DEDUPLICATED_DELETE_PROTECTED_META_PREFIX}${outboxId}`,
      serverId.length > 0 ? serverId : "1",
    );
  }

  function clearDeduplicatedDeleteProtected(outboxId: string): void {
    if (outboxId.length === 0) return;
    driver.run("delete from sync_meta where key = ?", [
      `${DEDUPLICATED_DELETE_PROTECTED_META_PREFIX}${outboxId}`,
    ]);
  }

  function isDeduplicatedDeleteProtected(outboxId: string): boolean {
    if (outboxId.length === 0) {
      return false;
    }
    const metaRows = driver.all(
      "select value from sync_meta where key = ? limit 1",
      [`${DEDUPLICATED_DELETE_PROTECTED_META_PREFIX}${outboxId}`],
    );
    if (metaRows.length > 0) {
      return true;
    }
    const outboxRows = driver.all(
      "select error_reason from sync_outbox where id = ? limit 1",
      [outboxId],
    );
    const first = outboxRows[0];
    if (first === undefined) return false;
    const reason = OutboxErrorReasonRowSchema.parse(first).error_reason;
    return (
      reason !== null &&
      reason.startsWith(DEDUPLICATED_HIGHLIGHT_PROTECTED_PREFIX)
    );
  }

  function convertingHighlightIds(opId: string) {
    return driver
      .all(
        "select entity_id as id from removal_effects where op_id=? and converting=1",
        [opId],
      )
      .map((row) => IdRowSchema.parse(row).id);
  }

  function enqueueRemoval(
    id: string,
    payload: unknown,
    options?: EnqueueOutboxOptions,
  ) {
    driver.transaction(() => {
      const [existing] = driver.all(
        "select 1 from sync_outbox where id=? union all select 1 from removal_effects where op_id=? limit 1",
        [id, id],
      );
      if (existing !== undefined) return;
      const spaceId = options?.spaceId ?? getActiveSpaceId() ?? "";
      const parsed = RemovalConfirmSyncOpSchema.safeParse(payload);
      const valid =
        parsed.success &&
        parsed.data.clientOpId === id &&
        parsed.data.spaceId === spaceId &&
        getActiveSpaceId() === spaceId &&
        getVerifiedUserId() !== null &&
        options?.dependsOnOpId === undefined &&
        options?.pendingHighlightId === undefined &&
        !options?.awaitingRevision &&
        saveRemovalEffects(driver, parsed.data);
      driver.run(
        `insert into sync_outbox(id,client_op_id,space_id,kind,payload_json,status,error_reason,created_at)
        values(?,?,?,'removal.confirm',?,?,?,?)`,
        [
          id,
          id,
          spaceId,
          JSON.stringify(payload),
          valid ? "queued" : "failed",
          valid
            ? null
            : "stale_base: Review the current selection before confirming",
          options?.createdAtIso ?? new Date().toISOString(),
        ],
      );
      const highlightIds = convertingHighlightIds(id);
      if (highlightIds.length > 0)
        refreshSearchIndexInTx(driver, { highlightIds });
    });
  }

  function readQueuedDeletedHighlightIds(): ReadonlySet<string> {
    const spaceId = getActiveSpaceId();
    return new Set(
      driver
        .all(
          "select id from queued_highlight_deletes where ? is null or space_id=?",
          [spaceId, spaceId],
        )
        .map((row) => IdRowSchema.parse(row).id),
    );
  }

  function learningRevision(
    spaceId: string,
    highlightId: string | null,
    noteId: string | null,
  ) {
    const [row] = driver.all(
      `select id,sync_seq,sync_xid from retained_learning_enrolments
      where space_id=? and deleted_at is null and (highlight_id=? or note_id=?)
      order by sync_xid desc,sync_seq desc limit 1`,
      [spaceId, highlightId, noteId],
    );
    return row === undefined
      ? null
      : LocalEntityRevisionRowSchema.extend({ sync_xid: z.number() }).parse(
          row,
        );
  }

  function readQueuedEnrolmentStatusBySubject(): ReadonlyMap<
    string,
    "active" | "paused"
  > {
    const activeSpaceId = getActiveSpaceId();
    const rows =
      activeSpaceId !== null
        ? driver.all(
            `select payload_json
             from sync_outbox
             where kind = 'learning.enrolment.set'
               and status = 'queued'
               and legacy_unowned = 0
               and (space_id = ? or space_id = '')
             order by created_at asc, rowid asc`,
            [activeSpaceId],
          )
        : driver.all(
            `select payload_json
             from sync_outbox
             where kind = 'learning.enrolment.set'
               and status = 'queued'
               and legacy_unowned = 0
             order by created_at asc, rowid asc`,
          );
    const statusBySubject = new Map<string, "active" | "paused">();
    const enrolmentPayloadSchema = z.object({
      status: z.enum(["active", "paused"]),
      enrolmentId: z.uuid().nullable().optional(),
      baseSyncSeq: z.int().nonnegative().optional(),
      subject: z.discriminatedUnion("kind", [
        z.object({
          kind: z.literal("highlight"),
          highlightId: z.string().min(1),
        }),
        z.object({ kind: z.literal("note"), noteId: z.string().min(1) }),
      ]),
    });
    for (const row of rows) {
      const parsedRow = PayloadJsonRowSchema.safeParse(row);
      if (!parsedRow.success) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(parsedRow.data.payload_json);
      } catch {
        continue;
      }
      const parsedPayload = enrolmentPayloadSchema.safeParse(raw);
      if (!parsedPayload.success) continue;
      const { subject, enrolmentId, baseSyncSeq } = parsedPayload.data;
      if (enrolmentId !== undefined || baseSyncSeq !== undefined) {
        const current = learningRevision(
          activeSpaceId ?? "",
          subject.kind === "highlight" ? subject.highlightId : null,
          subject.kind === "note" ? subject.noteId : null,
        );
        if (
          enrolmentId === null
            ? current !== null
            : current === null ||
              current.sync_seq !== baseSyncSeq ||
              (enrolmentId !== undefined && current.id !== enrolmentId)
        )
          continue;
      }
      const subjectKey =
        parsedPayload.data.subject.kind === "highlight"
          ? `highlight:${parsedPayload.data.subject.highlightId}`
          : `note:${parsedPayload.data.subject.noteId}`;
      statusBySubject.set(subjectKey, parsedPayload.data.status);
    }
    return statusBySubject;
  }

  function readSuppressedReviewCardIds(): ReadonlySet<string> {
    const activeSpaceId = getActiveSpaceId();
    const rows =
      activeSpaceId !== null
        ? driver.all(
            `select payload_json
             from sync_outbox
             where kind in ('submit_review', 'recall.review', 'review.event.record')
               and status in ('queued', 'failed')
               and legacy_unowned = 0
               and (space_id = ? or space_id = '')`,
            [activeSpaceId],
          )
        : driver.all(
            `select payload_json
             from sync_outbox
             where kind in ('submit_review', 'recall.review', 'review.event.record')
               and status in ('queued', 'failed')
               and legacy_unowned = 0`,
          );
    const cardIds = new Set<string>();
    for (const row of rows) {
      const parsedRow = PayloadJsonRowSchema.safeParse(row);
      if (!parsedRow.success) continue;
      try {
        const parsedPayload = ReviewOutboxPayloadSchema.safeParse(
          JSON.parse(parsedRow.data.payload_json),
        );
        if (parsedPayload.success) {
          cardIds.add(
            "cardId" in parsedPayload.data
              ? parsedPayload.data.cardId
              : parsedPayload.data.event.cardId,
          );
        }
      } catch {}
    }
    for (const cardId of readAcknowledgedReviewCardIds()) {
      cardIds.add(cardId);
    }
    return cardIds;
  }

  function readPausedOnlySubjectKeys(): ReadonlySet<string> {
    const activeProjects = driver
      .all("select id, learning_paused from projects where deleted_at is null")
      .map((row) =>
        z.object({ id: z.string(), learning_paused: z.number() }).parse(row),
      );
    if (activeProjects.length === 0) {
      return new Set<string>();
    }
    const items = driver
      .all(
        `select project_id, document_id, highlight_id, note_id
         from retained_project_items where deleted_at is null`,
      )
      .map((row) =>
        z
          .object({
            project_id: z.string(),
            document_id: z.string().nullable(),
            highlight_id: z.string().nullable(),
            note_id: z.string().nullable(),
          })
          .parse(row),
      );
    const activeHighlights = driver
      .all(
        "select id, document_id from retained_highlights where deleted_at is null",
      )
      .map((row) =>
        z
          .object({ id: z.string(), document_id: z.string().nullable() })
          .parse(row),
      )
      .map((row) => ({ id: row.id, documentId: row.document_id }));

    const itemsByProject = new Map<string, ItemSubject[]>();
    for (const item of items) {
      const parsed = fromSubjectColumns({
        documentId: item.document_id,
        highlightId: item.highlight_id,
        noteId: item.note_id,
      });
      if (!parsed.ok) continue;
      const list = itemsByProject.get(item.project_id) ?? [];
      list.push(parsed.value);
      itemsByProject.set(item.project_id, list);
    }

    const countsBySubject = new Map<
      string,
      { paused: number; active: number }
    >();
    for (const project of activeProjects) {
      const projItems = itemsByProject.get(project.id) ?? [];
      const keys = new Set<string>();
      for (const hl of resolveProjectHighlights({
        items: projItems,
        highlights: activeHighlights,
      })) {
        keys.add(`highlight:${hl.highlightId}`);
      }
      for (const item of projItems) {
        if (item.kind === "note") {
          keys.add(`note:${item.noteId}`);
        }
      }
      for (const key of keys) {
        const counts = countsBySubject.get(key) ?? { paused: 0, active: 0 };
        if (project.learning_paused === 1) {
          counts.paused += 1;
        } else {
          counts.active += 1;
        }
        countsBySubject.set(key, counts);
      }
    }

    const pausedOnly = new Set<string>();
    for (const [key, counts] of countsBySubject.entries()) {
      if (counts.paused > 0 && counts.active === 0) {
        pausedOnly.add(key);
      }
    }
    return pausedOnly;
  }

  return {
    initSchema,
    getCursor,
    getSyncCursor,
    getSyncState,
    getActiveSpaceId,
    getVerifiedUserId,
    resolveCachedSpace,
    setActiveSpaceId,
    setActiveSpaceOwner,
    clearVerifiedUserId,
    assignUnassignedOutboxSpace,
    getTableRowCounts,
    applyDelta,
    getPendingDeletionTitle(spaceId, opId, action) {
      const target = removalTarget(action);
      const [row] = driver.all(
        `select t.${target.kind === "highlight" ? "text" : "title"} as title
         from active_removals r join ${target.kind}s t on t.space_id=r.space_id
           and t.id=r.entity_id and t.sync_seq=r.sync_seq
         where r.space_id=? and r.op_id=? and r.kind=? and r.entity_id=?
           and r.applied_at is null and r.converting=0 and t.deleted_at is null`,
        [spaceId, opId, target.kind, target.id],
      );
      return row === undefined ? null : z.string().parse(row.title);
    },
    removalOverlay(spaceId) {
      return readRemovalOverlay(
        driver,
        spaceId === getActiveSpaceId() && getVerifiedUserId() !== null
          ? spaceId
          : null,
      );
    },
    removalRevisions(action) {
      return readSnapshot(() => {
        const spaceId = getActiveSpaceId();
        if (spaceId === null || getVerifiedUserId() === null) return null;
        return readRemovalRevisions(driver, spaceId, action);
      });
    },
    searchLocalLibrary(params) {
      flushPendingStandaloneHighlights();
      if (pendingStandaloneHighlights.size === 0) {
        return searchLocalLibrary(driver, params);
      }
      const overriddenHighlightIds = new Set<string>();
      const pendingCandidates: {
        readonly entry: PendingStandaloneHighlightEntry;
        readonly overridesRow: boolean;
        readonly eligibleProjectIds: readonly string[];
      }[] = [];
      for (const [id, entry] of pendingStandaloneHighlights) {
        const overridesRow = isPendingStandaloneHighlightEligible(entry);
        const eligibleProjectIds =
          listEligibleProvisionalProjectIdsForEntry(entry);
        if (!overridesRow && eligibleProjectIds.length === 0) {
          pendingStandaloneHighlights.delete(id);
          continue;
        }
        if (entry.spaceId !== params.spaceId) {
          continue;
        }
        if (overridesRow) {
          overriddenHighlightIds.add(entry.id);
        }
        pendingCandidates.push({
          entry,
          overridesRow,
          eligibleProjectIds,
        });
      }
      if (pendingStandaloneHighlights.size === 0) {
        clearPendingStandaloneFlushTimer();
      }
      if (pendingCandidates.length === 0) {
        return searchLocalLibrary(driver, params);
      }
      const requestedLimit = params.limit ?? 20;
      const requestedOffset = params.offset ?? 0;
      const baseHits = searchLocalLibrary(driver, {
        ...params,
        limit: requestedOffset + requestedLimit + overriddenHighlightIds.size,
        offset: 0,
      }).filter(
        (hit) =>
          !(hit.kind === "highlight" && overriddenHighlightIds.has(hit.id)),
      );
      const typesAllowHighlight =
        params.types === undefined || params.types.includes("highlight");
      const brainAllowEvergreen =
        params.brainStatuses === undefined ||
        params.brainStatuses.includes("evergreen");
      if (!typesAllowHighlight || !brainAllowEvergreen) {
        return baseHits.slice(
          requestedOffset,
          requestedOffset + requestedLimit,
        );
      }
      const baseHighlightIds = new Set(
        baseHits.filter((hit) => hit.kind === "highlight").map((hit) => hit.id),
      );
      const candidates: {
        readonly id: string;
        readonly title: string | null;
        readonly text: string;
      }[] = [];
      const candidateTexts: string[] = [];
      for (const item of pendingCandidates) {
        const { entry, overridesRow, eligibleProjectIds } = item;
        if (!overridesRow && baseHighlightIds.has(entry.id)) {
          continue;
        }
        if (params.projectIds !== undefined) {
          const requestedProjects = new Set(params.projectIds);
          const provisionalMatch = eligibleProjectIds.some((projectId) =>
            requestedProjects.has(projectId),
          );
          if (!provisionalMatch) {
            const [persistedProjectMatch] = rawDriver.all(
              `select 1 as found
               from retained_project_items i
               join projects p on p.id = i.project_id and p.space_id = i.space_id and p.deleted_at is null
               where i.space_id = ?
                 and i.deleted_at is null
                 and i.highlight_id = ?
                 and i.project_id in (select value from json_each(?))
               limit 1`,
              [params.spaceId, entry.id, JSON.stringify(params.projectIds)],
            );
            if (persistedProjectMatch === undefined) {
              continue;
            }
          }
        }
        if (!overridesRow) {
          const [persistedRow] = rawDriver.all(
            `select
               id, document_id, text, note, color, location_start, provenance,
               attributed_to, attributed_work, attributed_url,
               attributed_locator, converted_from_document_id,
               anchor_json, sync_seq, sync_xid, updated_at
             from retained_highlights
             where id = ? and space_id = ? and deleted_at is null
             limit 1`,
            [entry.id, params.spaceId],
          );
          if (persistedRow === undefined) {
            continue;
          }
          const parsedRow = LocalHighlightRowSchema.parse(persistedRow);
          const combined = [
            parsedRow.attributed_to,
            parsedRow.attributed_work,
            parsedRow.attributed_url,
            parsedRow.attributed_locator,
            parsedRow.text,
            parsedRow.note,
          ]
            .filter((part): part is string => part !== null && part.length > 0)
            .join(" ");
          candidates.push({
            id: parsedRow.id,
            title: parsedRow.attributed_work,
            text: parsedRow.text,
          });
          candidateTexts.push(combined);
          continue;
        }
        const combined = [
          entry.attributedTo,
          entry.attributedWork,
          entry.attributedUrl,
          entry.attributedLocator,
          entry.text,
          entry.note,
        ]
          .filter((part): part is string => part !== null && part.length > 0)
          .join(" ");
        candidates.push({
          id: entry.id,
          title: entry.attributedWork,
          text: entry.text,
        });
        candidateTexts.push(combined);
      }
      if (candidates.length === 0) {
        return baseHits.slice(
          requestedOffset,
          requestedOffset + requestedLimit,
        );
      }
      const matchedIndexes = matchLocalSearchTexts(
        rawDriver,
        params.query,
        candidateTexts,
      );
      const pendingHits: LocalLibrarySearchHit[] = [];
      for (const index of matchedIndexes) {
        const candidate = candidates[index];
        if (candidate === undefined) continue;
        const combinedText = candidateTexts[index] ?? candidate.text;
        pendingHits.push({
          kind: "highlight",
          id: candidate.id,
          documentId: null,
          title: candidate.title,
          snippet: buildSafeLocalSearchSnippet(combinedText, params.query),
          score: 0.001,
        });
      }
      return [...baseHits, ...pendingHits].slice(
        requestedOffset,
        requestedOffset + requestedLimit,
      );
    },
    matchLocalSearchTexts(query, candidates) {
      return matchLocalSearchTexts(rawDriver, query, candidates);
    },
    rebuildSearchIndex() {
      driver.transaction(rebuildSearchIndexInTx);
    },
    listDocuments() {
      return driver
        .all(
          `select
             d.id, d.kind, d.title, d.author, d.canonical_url,
             d.reading_status, d.brain_status, d.fetch_status,
             d.reading_progress, d.reading_progress_unit, d.sync_seq, d.updated_at,
             case
               when exists (
                 select 1 from retained_document_snapshots ds
                 where ds.document_id = d.id and ds.deleted_at is null
               ) then 'downloaded'
               when exists (
                 select 1 from evicted_snapshots es
                 where es.document_id = d.id
               ) then 'evicted'
               else 'not_downloaded'
             end as download_state
           from retained_documents d
           where d.deleted_at is null
           order by d.updated_at desc`,
        )
        .map((row) => LocalDocRowSchema.parse(row));
    },
    getDocumentById(documentId) {
      const rows = driver.all(
        `select
           d.id, d.kind, d.title, d.author, d.canonical_url,
           d.reading_status, d.brain_status, d.fetch_status,
           d.reading_progress, d.reading_progress_unit, d.sync_seq, d.updated_at,
           case
             when exists (
               select 1 from retained_document_snapshots ds
               where ds.document_id = d.id and ds.deleted_at is null
             ) then 'downloaded'
             when exists (
               select 1 from evicted_snapshots es
               where es.document_id = d.id
             ) then 'evicted'
             else 'not_downloaded'
           end as download_state
         from retained_documents d
         where d.deleted_at is null and d.id = ?
         limit 1`,
        [documentId],
      );
      const first = rows[0];
      return first === undefined ? null : LocalDocRowSchema.parse(first);
    },
    getLatestSnapshot(documentId) {
      const rows = driver.all(
        `select
           id, document_id, markdown_content, extracted_with, content_hash,
           byte_size, last_accessed_at, sync_seq, sync_xid, captured_at
         from retained_document_snapshots
         where deleted_at is null and document_id = ?
         order by captured_at desc, id desc limit 1`,
        [documentId],
      );
      const first = rows[0];
      return first === undefined ? null : LocalSnapshotRowSchema.parse(first);
    },
    getDocumentDownloadState,
    setPinnedDocumentId(documentId) {
      const previous = pinnedDocumentId;
      pinnedDocumentId = documentId;
      if (
        previous !== null &&
        previous !== documentId &&
        readTotalSnapshotBytes() > snapshotCacheCapBytes
      ) {
        evictSnapshotsToCap();
      }
    },
    pinDocumentOffline(documentId, spaceId, nowIso) {
      driver.transaction(() => {
        assertNotMediaSweepLocked({ skipMetaRead: true });
        driver.run(
          `insert into pinned_offline_documents(document_id,space_id,pinned_at)
        select id,space_id,? from documents where id=? and space_id=? and deleted_at is null
        on conflict(document_id) do nothing`,
          [nowIso ?? new Date().toISOString(), documentId, spaceId],
        );
        assertNotMediaSweepLocked();
      });
    },
    pinDocumentOfflineIfMediaDurable(documentId, spaceId, nowIso) {
      return driver.transaction(() => {
        assertNotMediaSweepLocked({ skipMetaRead: true });
        driver.run(
          `insert into pinned_offline_documents(document_id, space_id, pinned_at)
           select d.id, d.space_id, ?
           from documents d
           where d.id = ?
             and d.space_id = ?
             and d.deleted_at is null
             and not exists (
               select 1
               from document_media_cache m
               where m.document_id = d.id
                 and m.evicted_at is null
                 and m.local_path is not null
                 and m.storage_root <> 'document'
             )
           on conflict(document_id) do nothing`,
          [nowIso ?? new Date().toISOString(), documentId, spaceId],
        );
        assertNotMediaSweepLocked();
        const [verifiedPin] = driver.all(
          `select 1 as found
           from pinned_offline_documents p
           join documents d on d.id = p.document_id
           where p.document_id = ?
             and p.space_id = ?
             and d.space_id = ?
             and d.deleted_at is null
             and not exists (
               select 1
               from document_media_cache m
               where m.document_id = d.id
                 and m.evicted_at is null
                 and m.local_path is not null
                 and m.storage_root <> 'document'
             )
           limit 1`,
          [documentId, spaceId, spaceId],
        );
        return verifiedPin !== undefined;
      });
    },
    unpinDocumentOffline(documentId, nowIso) {
      return driver.transaction(() => {
        assertNotMediaSweepLocked({ skipMetaRead: true });
        driver.run("delete from pinned_offline_documents where document_id=?", [
          documentId,
        ]);
        assertNotMediaSweepLocked();
        return evictSnapshotsToCapInTx({ nowIso });
      });
    },
    isDocumentPinnedOffline,
    listPinnedOfflineDocumentIds,
    getCacheBreakdown(spaceId) {
      return readSnapshot(() => {
        const totalBytes = readTotalSnapshotBytes(spaceId);
        const pinnedBytes = readTotalSnapshotBytes(spaceId, true);
        return {
          totalBytes,
          pinnedBytes,
          unpinnedBytes: totalBytes - pinnedBytes,
          pinnedCount: listPinnedOfflineDocumentIds(spaceId).length,
          autoCachePaused: isSnapshotAutoCachePaused(),
          capBytes: snapshotCacheCapBytes,
        };
      });
    },
    getSnapshotCacheStats,
    touchDocumentSnapshot,
    evictSnapshotsToCap,
    upsertDocumentSnapshot,
    upsertDocumentMediaCache,
    listDocumentMedia,
    getCachedMediaPathById(mediaId) {
      const normalized = mediaId.trim().toLowerCase();
      if (normalized.length === 0) return null;
      const rows = driver.all(
        `select local_path
         from document_media_cache
         where lower(media_id) = ?
           and local_path is not null
           and evicted_at is null
         order by last_accessed_at desc
         limit 1`,
        [normalized],
      );
      const first = rows[0];
      if (first === undefined) {
        return null;
      }
      return PendingMediaDeleteRowSchema.parse(first).local_path;
    },
    listLiveMediaInSpace,
    listMediaRowsWithLiveSnapshotInSpace,
    hasLiveMediaPathReference,
    updateDocumentMediaPath,
    listAllLiveMediaPaths,
    markDocumentMediaMissingOnDisk(documentId, mediaIds, nowIso) {
      const entries = mediaIds
        .map((entry) =>
          typeof entry === "string"
            ? { mediaId: entry.trim().toLowerCase() }
            : {
                mediaId: entry.mediaId.trim().toLowerCase(),
                ...(entry.expectedLocalPath !== undefined
                  ? { expectedLocalPath: entry.expectedLocalPath }
                  : {}),
                ...(entry.expectedRevision !== undefined
                  ? { expectedRevision: entry.expectedRevision }
                  : {}),
              },
        )
        .filter((entry) => entry.mediaId.length > 0);
      if (entries.length === 0) return [];
      const evictedAt = nowIso ?? new Date().toISOString();
      const MissingMediaRowSchema = z.object({
        document_id: z.string(),
        media_id: z.string(),
        space_id: z.string(),
        local_path: z.string().nullable(),
        storage_root: z.string(),
        mime_type: z.string(),
        byte_size: z.number().int().nonnegative(),
        width: z.number().int().positive().nullable(),
        height: z.number().int().positive().nullable(),
      });
      const queuedDeletes: {
        readonly localPath: string;
        readonly entrySeq: number;
      }[] = [];
      driver.transaction(() => {
        assertNotMediaSweepLocked();
        for (const entry of entries) {
          const matchingRows = (
            entry.expectedLocalPath !== undefined
              ? driver.all(
                  `select document_id, media_id, space_id, local_path, storage_root, mime_type, byte_size, width, height
                   from document_media_cache
                   where document_id = ?
                     and lower(media_id) = ?
                     and local_path = ?
                     and (? is null or revision = ?)`,
                  [
                    documentId,
                    entry.mediaId,
                    entry.expectedLocalPath,
                    entry.expectedRevision ?? null,
                    entry.expectedRevision ?? null,
                  ],
                )
              : driver.all(
                  `select document_id, media_id, space_id, local_path, storage_root, mime_type, byte_size, width, height
                   from document_media_cache
                   where document_id = ?
                     and lower(media_id) = ?
                     and local_path is not null
                     and (? is null or revision = ?)`,
                  [
                    documentId,
                    entry.mediaId,
                    entry.expectedRevision ?? null,
                    entry.expectedRevision ?? null,
                  ],
                )
          ).map((row) => MissingMediaRowSchema.parse(row));
          if (matchingRows.length === 0) {
            continue;
          }
          if (entry.expectedLocalPath !== undefined) {
            driver.run(
              `update document_media_cache
               set local_path = null,
                   byte_size = 0,
                   evicted_at = coalesce(evicted_at, ?),
                   revision = revision + 1
               where document_id = ?
                 and lower(media_id) = ?
                 and local_path = ?
                 and (? is null or revision = ?)`,
              [
                evictedAt,
                documentId,
                entry.mediaId,
                entry.expectedLocalPath,
                entry.expectedRevision ?? null,
                entry.expectedRevision ?? null,
              ],
            );
          } else {
            driver.run(
              `update document_media_cache
               set local_path = null,
                   byte_size = 0,
                   evicted_at = coalesce(evicted_at, ?),
                   revision = revision + 1
               where document_id = ?
                 and lower(media_id) = ?
                 and local_path is not null
                 and (? is null or revision = ?)`,
              [
                evictedAt,
                documentId,
                entry.mediaId,
                entry.expectedRevision ?? null,
                entry.expectedRevision ?? null,
              ],
            );
          }
          for (const row of matchingRows) {
            if (row.local_path === null) continue;
            const entrySeq = queueUnreferencedMediaInTx(
              row.local_path,
              evictedAt,
              {
                spaceId: row.space_id,
                documentId: row.document_id,
                mediaId: row.media_id,
                storageRoot:
                  row.storage_root === "document" ? "document" : "cache",
                mimeType: row.mime_type,
                byteSize: row.byte_size,
                width: row.width,
                height: row.height,
              },
            );
            if (entrySeq !== null) {
              queuedDeletes.push({ localPath: row.local_path, entrySeq });
            }
          }
        }
      });
      return queuedDeletes;
    },
    listPendingMediaDeletes,
    listPendingMediaDeleteEntries,
    getPendingMediaDeleteEntrySeq,
    getMediaPathDeleteGuardState,
    getMediaPathCommitSeq,
    acquireMediaWriteLease,
    touchMediaWriteLease,
    releaseMediaWriteLease,
    hasActiveMediaWriteLease,
    listActiveMediaWriteLeasePaths,
    listPendingMediaDeletesForMedia,
    acknowledgeMediaDeletes,
    withMediaWriteLock,
    withMediaSweepLock,
    readSnapshot,
    listHighlights(documentId) {
      flushPendingStandaloneHighlights();
      const queuedDeletedHighlightIds = readQueuedDeletedHighlightIds();
      if (documentId !== undefined || pendingStandaloneHighlights.size === 0) {
        const rows =
          documentId !== undefined
            ? driver.all(
                `select
                   id, document_id, text, note, color, location_start, provenance,
                   attributed_to, attributed_work, attributed_url,
                   attributed_locator, converted_from_document_id,
                   anchor_json, sync_seq, sync_xid, updated_at
                 from retained_highlights where deleted_at is null and document_id = ?
                 order by updated_at desc`,
                [documentId],
              )
            : driver.all(
                `select
                   id, document_id, text, note, color, location_start, provenance,
                   attributed_to, attributed_work, attributed_url,
                   attributed_locator, converted_from_document_id,
                   anchor_json, sync_seq, sync_xid, updated_at
                 from retained_highlights where deleted_at is null order by updated_at desc`,
              );
        return rows
          .map((row) => LocalHighlightRowSchema.parse(row))
          .filter((row) => !queuedDeletedHighlightIds.has(row.id));
      }
      const persisted = driver
        .all(
          `select
             id, document_id, text, note, color, location_start, provenance,
             attributed_to, attributed_work, attributed_url,
             attributed_locator, converted_from_document_id,
             anchor_json, sync_seq, sync_xid, updated_at
           from retained_highlights where deleted_at is null order by updated_at desc`,
        )
        .map((row) => HighlightUpdatedAtRowSchema.parse(row));
      const mergedById = new Map<
        string,
        z.infer<typeof HighlightUpdatedAtRowSchema>
      >();
      for (const row of persisted) {
        if (!queuedDeletedHighlightIds.has(row.id)) {
          mergedById.set(row.id, row);
        }
      }
      for (const [id, entry] of pendingStandaloneHighlights) {
        if (queuedDeletedHighlightIds.has(entry.id)) {
          continue;
        }
        const overridesRow = isPendingStandaloneHighlightEligible(entry);
        if (!overridesRow) {
          if (listEligibleProvisionalProjectIdsForEntry(entry).length === 0) {
            pendingStandaloneHighlights.delete(id);
          }
          continue;
        }
        mergedById.set(entry.id, {
          id: entry.id,
          document_id: null,
          text: entry.text,
          note: entry.note,
          color: entry.color,
          location_start: null,
          provenance: entry.provenance,
          attributed_to: entry.attributedTo,
          attributed_work: entry.attributedWork,
          attributed_url: entry.attributedUrl,
          attributed_locator: entry.attributedLocator,
          converted_from_document_id: entry.convertedFromDocumentId,
          anchor_json: null,
          sync_seq: entry.syncSeq,
          sync_xid: entry.syncXid,
          updated_at: entry.updatedAt,
        });
      }
      if (pendingStandaloneHighlights.size === 0) {
        clearPendingStandaloneFlushTimer();
      }
      return [...mergedById.values()]
        .filter((row) => !queuedDeletedHighlightIds.has(row.id))
        .sort((left, right) => right.updated_at.localeCompare(left.updated_at))
        .map((row) => LocalHighlightRowSchema.parse(row));
    },
    getHighlightById(highlightId, spaceId) {
      flushPendingStandaloneHighlights();
      const resolvedSpaceId = spaceId ?? getActiveSpaceId();
      const rows =
        resolvedSpaceId !== null
          ? driver.all(
              `select
                 id, document_id, text, note, color, location_start, provenance,
                 attributed_to, attributed_work, attributed_url,
                 attributed_locator, converted_from_document_id,
                 anchor_json, sync_seq, sync_xid, updated_at
               from retained_highlights
               where deleted_at is null and id = ? and space_id = ?
               limit 1`,
              [highlightId, resolvedSpaceId],
            )
          : driver.all(
              `select
                 id, document_id, text, note, color, location_start, provenance,
                 attributed_to, attributed_work, attributed_url,
                 attributed_locator, converted_from_document_id,
                 anchor_json, sync_seq, sync_xid, updated_at
               from retained_highlights
               where deleted_at is null and id = ?
               limit 1`,
              [highlightId],
            );
      const first = rows[0];
      return first === undefined ? null : LocalHighlightRowSchema.parse(first);
    },
    resolveCreatedHighlightId,
    resolveCreatedHighlightRevision(spaceId, draftId) {
      const stored = resolveCreatedHighlightRevision(spaceId, draftId);
      if (stored === null) return null;
      const { origin: _origin, ...revision } = stored;
      return revision;
    },
    resolveAcknowledgedHighlightOpRevision,
    isCreatedHighlightDeduplicated,
    getHighlightDocumentPresence(highlightId, documentId, spaceId) {
      const resolvedSpaceId = spaceId ?? getActiveSpaceId();
      const rows =
        resolvedSpaceId !== null
          ? driver.all(
              "select document_id, deleted_at from retained_highlights where id = ? and space_id = ? limit 1",
              [highlightId, resolvedSpaceId],
            )
          : driver.all(
              "select document_id, deleted_at from retained_highlights where id = ? limit 1",
              [highlightId],
            );
      const first = rows[0];
      if (first === undefined) {
        return "unknown";
      }
      const parsed = LocalHighlightPresenceRowSchema.parse(first);
      if (parsed.deleted_at !== null) {
        return "deleted";
      }
      if (parsed.document_id !== documentId) {
        return "detached";
      }
      return "live";
    },
    listDueRecallCards(nowIso = new Date().toISOString(), limit = 15) {
      if (limit <= 0) {
        return [];
      }
      return readSnapshot(() => {
        const suppressedCardIds = readSuppressedReviewCardIds();
        const pausedOnlySubjectKeys = readPausedOnlySubjectKeys();
        const queuedDeletedHighlightIds = readQueuedDeletedHighlightIds();
        const queuedEnrolmentStatusBySubject =
          readQueuedEnrolmentStatusBySubject();
        const dueRowSchema = LocalRecallCardRowSchema.extend({
          has_active_enrolment: z.number(),
        });
        const rows = driver
          .all(
            `select
               rc.id, rc.highlight_id, rc.note_id, rc.mode, rc.front, rc.back,
               rc.due_at, rc.stability, rc.difficulty, rc.elapsed_days,
               rc.scheduled_days, rc.reps, rc.lapses, rc.state,
               rc.last_review_at, rc.muted, rc.created_at,
               coalesce(d.title, h.attributed_work, h.attributed_to, n.title) as document_title,
               exists (
                 select 1 from retained_learning_enrolments le
                 where le.deleted_at is null
                   and le.status = 'active'
                   and (
                     (rc.highlight_id is not null and le.highlight_id = rc.highlight_id)
                     or (rc.note_id is not null and le.note_id = rc.note_id)
                   )
               ) as has_active_enrolment
             from retained_recall_cards rc
             left join retained_highlights h on h.id = rc.highlight_id and h.deleted_at is null
             left join retained_documents d on d.id = h.document_id and d.deleted_at is null
             left join retained_notes n on n.id = rc.note_id and n.deleted_at is null
             where rc.deleted_at is null
               and rc.mode in ('cloze', 'qa')
               and rc.muted = 0
               and rc.due_at <= ?
               and not exists (
                 select 1 from retained_highlights hx
                 where hx.id = rc.highlight_id and hx.deleted_at is not null
               )
               and not exists (
                 select 1 from retained_notes nx
                 where nx.id = rc.note_id and nx.deleted_at is not null
               )
               and not exists (
                 select 1 from retained_documents dx
                 where h.id is not null and dx.id = h.document_id and dx.deleted_at is not null
               )
               and not (
                 d.id is not null
                 and d.brain_status = 'none'
                 and d.reading_status <> 'archived'
               )
             order by rc.due_at asc, rc.id asc`,
            [nowIso],
          )
          .map((row) => dueRowSchema.parse(row));
        const eligible: LocalRecallCardRow[] = [];
        for (const row of rows) {
          if (suppressedCardIds.has(row.id)) continue;
          if (
            row.highlight_id !== null &&
            queuedDeletedHighlightIds.has(row.highlight_id)
          ) {
            continue;
          }
          const subjectKey =
            row.highlight_id !== null
              ? `highlight:${row.highlight_id}`
              : row.note_id !== null
                ? `note:${row.note_id}`
                : null;
          const queuedStatus =
            subjectKey !== null
              ? queuedEnrolmentStatusBySubject.get(subjectKey)
              : undefined;
          const isActivelyEnrolled =
            queuedStatus !== undefined
              ? queuedStatus === "active"
              : row.has_active_enrolment === 1;
          if (!isActivelyEnrolled) continue;
          if (subjectKey !== null && pausedOnlySubjectKeys.has(subjectKey)) {
            continue;
          }
          const { has_active_enrolment: _ignored, ...cardRow } = row;
          eligible.push(cardRow);
          if (eligible.length >= limit) break;
        }
        return eligible;
      });
    },
    listRecallCards() {
      return readSnapshot(() => {
        const queuedDeletedHighlightIds = readQueuedDeletedHighlightIds();
        return driver
          .all(
            `select
               rc.id, rc.highlight_id, rc.note_id, rc.mode, rc.front, rc.back,
               rc.due_at, rc.stability, rc.difficulty, rc.elapsed_days,
               rc.scheduled_days, rc.reps, rc.lapses, rc.state,
               rc.last_review_at, rc.muted, rc.created_at,
               coalesce(d.title, h.attributed_work, h.attributed_to, n.title) as document_title
             from retained_recall_cards rc
             left join retained_highlights h on h.id = rc.highlight_id and h.deleted_at is null
             left join retained_documents d on d.id = h.document_id and d.deleted_at is null
             left join retained_notes n on n.id = rc.note_id and n.deleted_at is null
             where rc.deleted_at is null
               and not exists (
                 select 1 from retained_highlights hx
                 where hx.id = rc.highlight_id and hx.deleted_at is not null
               )
               and not exists (
                 select 1 from retained_notes nx
                 where nx.id = rc.note_id and nx.deleted_at is not null
               )
               and not exists (
                 select 1 from retained_documents dx
                 where h.id is not null and dx.id = h.document_id and dx.deleted_at is not null
               )
             order by rc.due_at asc, rc.id asc`,
          )
          .map((row) => LocalRecallCardRowSchema.parse(row))
          .filter(
            (row) =>
              row.highlight_id === null ||
              !queuedDeletedHighlightIds.has(row.highlight_id),
          );
      });
    },
    listNotes() {
      return driver
        .all(
          `select id, title, slug, body_markdown, sync_seq, updated_at
           from retained_notes where deleted_at is null order by updated_at desc`,
        )
        .map((row) => LocalNoteRowSchema.parse(row));
    },
    getNoteById(noteId) {
      const rows = driver.all(
        `select id, title, slug, body_markdown, sync_seq, updated_at
         from retained_notes where deleted_at is null and id = ? limit 1`,
        [noteId],
      );
      const first = rows[0];
      return first === undefined ? null : LocalNoteRowSchema.parse(first);
    },
    listKnowledgeLinks(filter) {
      const clauses: string[] = ["deleted_at is null"];
      const params: SqliteParam[] = [];
      if (filter?.fromType !== undefined) {
        clauses.push("from_type = ?");
        params.push(filter.fromType);
      }
      if (filter?.fromId !== undefined) {
        clauses.push("from_id = ?");
        params.push(filter.fromId);
      }
      if (filter?.toType !== undefined) {
        clauses.push("to_type = ?");
        params.push(filter.toType);
      }
      if (filter?.toId !== undefined) {
        clauses.push("to_id = ?");
        params.push(filter.toId);
      }
      return driver
        .all(
          `select id, from_type, from_id, to_type, to_id, relation, sync_seq, created_at
           from retained_knowledge_links
           where ${clauses.join(" and ")}
           order by created_at desc, id desc`,
          params,
        )
        .map((row) => LocalKnowledgeLinkRowSchema.parse(row));
    },
    enqueueNoteDraft(input) {
      const spaceId = input.spaceId ?? getActiveSpaceId() ?? "";
      const createdAt = input.createdAtIso ?? new Date().toISOString();
      const clientOpId = input.clientOpId ?? createClientOpId();
      const createOnly = input.createOnly ?? input.noteId === undefined;
      const existing = createOnly
        ? undefined
        : input.noteId !== undefined
          ? driver.all(
              `select id, title, slug, body_markdown, sync_seq, updated_at
               from notes where deleted_at is null and id = ? limit 1`,
              [input.noteId],
            )[0]
          : driver.all(
              `select id, title, slug, body_markdown, sync_seq, updated_at
               from notes where deleted_at is null and slug = ? limit 1`,
              [input.slug],
            )[0];
      const existingNote =
        existing !== undefined ? LocalNoteRowSchema.parse(existing) : null;
      const resolvedNoteId = createOnly
        ? undefined
        : (input.noteId ?? existingNote?.id);

      let nextSupersedesOpId: string | null = null;
      if (input.supersedeOpId !== undefined && input.supersedeOpId.length > 0) {
        const predRows = driver.all(
          `select id, status, attempt_count, dispatched, supersedes_op_id
           from sync_outbox
           where id = ? and kind = 'note.upsert'
           limit 1`,
          [input.supersedeOpId],
        );
        const predFirst = predRows[0];
        if (predFirst !== undefined) {
          const pred = z
            .object({
              id: z.string(),
              status: OutboxStatusSchema,
              attempt_count: z.number().int().nonnegative(),
              dispatched: z.number().int().nonnegative(),
              supersedes_op_id: z.string().nullable(),
            })
            .parse(predFirst);
          const canDeletePred =
            pred.status === "queued" &&
            pred.attempt_count === 0 &&
            pred.dispatched === 0 &&
            !isOutboxInFlight(pred.id);
          if (canDeletePred) {
            nextSupersedesOpId = pred.supersedes_op_id;
          } else if (pred.status === "queued" && resolvedNoteId === undefined) {
            nextSupersedesOpId = pred.supersedes_op_id ?? pred.id;
          } else if (resolvedNoteId === undefined) {
            nextSupersedesOpId = pred.supersedes_op_id;
          }
        }
      }

      const replaceableNoteOps = driver
        .all(
          `select id, status, payload_json
           from sync_outbox
           where kind = 'note.upsert'
             and ((status = 'queued' and attempt_count = 0 and dispatched = 0) or status = 'failed')
             and (? = '' or space_id = ? or space_id = '')
           order by rowid asc`,
          [spaceId, spaceId],
        )
        .map((row) =>
          z
            .object({
              id: z.string(),
              status: OutboxStatusSchema,
              payload_json: z.string(),
            })
            .parse(row),
        );

      const supersedeIds: {
        readonly id: string;
        readonly status: z.infer<typeof OutboxStatusSchema>;
      }[] = [];
      let supersededBaseSyncSeq: number | undefined;
      let supersededBaseUpdatedAt: string | undefined;
      for (const row of replaceableNoteOps) {
        if (isOutboxInFlight(row.id)) continue;
        try {
          const parsed = OutboxPayloadRecordSchema.safeParse(
            JSON.parse(row.payload_json),
          );
          if (!parsed.success) continue;
          const rowNoteId =
            typeof parsed.data.noteId === "string"
              ? parsed.data.noteId
              : undefined;
          const matches =
            (input.supersedeOpId !== undefined &&
              row.id === input.supersedeOpId) ||
            (resolvedNoteId !== undefined && rowNoteId === resolvedNoteId);
          if (matches) {
            supersedeIds.push({ id: row.id, status: row.status });
            if (row.status === "queued") {
              if (
                supersededBaseSyncSeq === undefined &&
                typeof parsed.data.baseSyncSeq === "number" &&
                Number.isInteger(parsed.data.baseSyncSeq) &&
                parsed.data.baseSyncSeq >= 0
              ) {
                supersededBaseSyncSeq = parsed.data.baseSyncSeq;
              }
              if (
                supersededBaseUpdatedAt === undefined &&
                typeof parsed.data.baseUpdatedAt === "string" &&
                parsed.data.baseUpdatedAt.length > 0
              ) {
                supersededBaseUpdatedAt = parsed.data.baseUpdatedAt;
              }
            }
          }
        } catch {}
      }

      const baseSyncSeq =
        supersededBaseSyncSeq ?? input.baseSyncSeq ?? existingNote?.sync_seq;
      const baseUpdatedAt =
        supersededBaseUpdatedAt ??
        input.baseUpdatedAt ??
        existingNote?.updated_at;

      const op: SyncPushOpInput = NoteUpsertSyncOpSchema.parse({
        clientOpId,
        kind: "note.upsert",
        ...(resolvedNoteId !== undefined ? { noteId: resolvedNoteId } : {}),
        ...(createOnly ? { createOnly: true } : {}),
        slug: input.slug,
        title: input.title,
        bodyMarkdown: input.bodyMarkdown,
        ...(baseSyncSeq !== undefined ? { baseSyncSeq } : {}),
        ...(baseUpdatedAt !== undefined ? { baseUpdatedAt } : {}),
      });

      driver.transaction(() => {
        for (const oldEntry of supersedeIds) {
          if (isOutboxInFlight(oldEntry.id)) continue;
          if (oldEntry.status === "failed") {
            driver.run(
              "update sync_outbox set supersedes_op_id = null where supersedes_op_id = ?",
              [oldEntry.id],
            );
            driver.run(
              "delete from sync_outbox where id = ? and status = 'failed'",
              [oldEntry.id],
            );
          } else {
            driver.run(
              "delete from sync_outbox where id = ? and status = 'queued' and attempt_count = 0 and dispatched = 0",
              [oldEntry.id],
            );
          }
        }
        const persistedClientOpId = resolvePersistedClientOpId(
          op.clientOpId,
          op.kind,
        );
        driver.run(
          `insert or ignore into sync_outbox (
             id, client_op_id, space_id, legacy_unowned, kind, payload_json, status, error_reason,
             attempt_count, supersedes_op_id, next_attempt_at, created_at
           ) values (?, ?, ?, 0, ?, ?, 'queued', null, 0, ?, null, ?)`,
          [
            op.clientOpId,
            persistedClientOpId,
            spaceId,
            op.kind,
            JSON.stringify(op),
            nextSupersedesOpId,
            createdAt,
          ],
        );
      });

      return {
        clientOpId,
        ...(resolvedNoteId !== undefined ? { noteId: resolvedNoteId } : {}),
        slug: input.slug,
        title: input.title,
        bodyMarkdown: input.bodyMarkdown,
        ...(baseSyncSeq !== undefined ? { baseSyncSeq } : {}),
        ...(baseUpdatedAt !== undefined ? { baseUpdatedAt } : {}),
        createdAt,
      };
    },
    listProjects() {
      return driver
        .all(
          `select id, name, description_markdown, status, learning_paused, sync_seq, updated_at
           from projects where deleted_at is null order by updated_at desc`,
        )
        .map((row) => LocalProjectRowSchema.parse(row));
    },
    listDeletedProjectIds(spaceId) {
      const rows =
        spaceId !== undefined
          ? driver.all(
              "select id from projects where space_id = ? and deleted_at is not null",
              [spaceId],
            )
          : driver.all("select id from projects where deleted_at is not null");
      return rows.map((row) => IdRowSchema.parse(row).id);
    },
    resolveCreatedProjectId(spaceId, draftId) {
      if (spaceId.length === 0 || draftId.length === 0) {
        return null;
      }
      const rows = driver.all(
        "select value from sync_meta where key = ? limit 1",
        [`created_project_alias:${spaceId}:${draftId}`],
      );
      const first = rows[0];
      if (first === undefined) return null;
      const value = MetaRowSchema.parse(first).value;
      return value.length > 0 ? value : null;
    },
    searchLocalSpace(rawQuery, limit = 25) {
      const trimmed = rawQuery.trim();
      if (trimmed.length === 0 || limit <= 0) {
        return { documents: [], highlights: [], notes: [], projects: [] };
      }
      const escaped = trimmed
        .replaceAll("\\", "\\\\")
        .replaceAll("%", "\\%")
        .replaceAll("_", "\\_");
      const pattern = `%${escaped}%`;
      const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
      const documents = driver
        .all(
          `select
             d.id, d.kind, d.title, d.author, d.canonical_url,
             d.reading_status, d.brain_status, d.fetch_status,
             d.reading_progress, d.reading_progress_unit, d.sync_seq, d.updated_at,
             case
               when exists (
                 select 1 from retained_document_snapshots ds
                 where ds.document_id = d.id and ds.deleted_at is null
               ) then 'downloaded'
               when exists (
                 select 1 from evicted_snapshots es
                 where es.document_id = d.id
               ) then 'evicted'
               else 'not_downloaded'
             end as download_state
           from retained_documents d
           where d.deleted_at is null
             and d.reading_status <> 'discarded'
             and (
               d.title like ? escape '\\'
               or coalesce(d.author, '') like ? escape '\\'
               or coalesce(d.canonical_url, '') like ? escape '\\'
             )
           order by d.updated_at desc
           limit ?`,
          [pattern, pattern, pattern, safeLimit],
        )
        .map((row) => LocalDocRowSchema.parse(row));
      const highlights = driver
        .all(
          `select
             id, document_id, text, note, color, location_start, provenance,
             attributed_to, attributed_work, attributed_url,
             attributed_locator, converted_from_document_id,
             anchor_json, sync_seq, sync_xid, updated_at
           from retained_highlights
           where deleted_at is null
             and (
               text like ? escape '\\'
               or coalesce(note, '') like ? escape '\\'
               or coalesce(attributed_to, '') like ? escape '\\'
               or coalesce(attributed_work, '') like ? escape '\\'
             )
           order by updated_at desc
           limit ?`,
          [pattern, pattern, pattern, pattern, safeLimit],
        )
        .map((row) => LocalHighlightRowSchema.parse(row));
      const notes = driver
        .all(
          `select id, title, slug, body_markdown, sync_seq, updated_at
           from retained_notes
           where deleted_at is null
             and (
               title like ? escape '\\'
               or body_markdown like ? escape '\\'
             )
           order by updated_at desc
           limit ?`,
          [pattern, pattern, safeLimit],
        )
        .map((row) => LocalNoteRowSchema.parse(row));
      const projects = driver
        .all(
          `select id, name, description_markdown, status, learning_paused, sync_seq, updated_at
           from projects
           where deleted_at is null
             and (
               name like ? escape '\\'
               or description_markdown like ? escape '\\'
             )
           order by updated_at desc
           limit ?`,
          [pattern, pattern, safeLimit],
        )
        .map((row) => LocalProjectRowSchema.parse(row));
      return { documents, highlights, notes, projects };
    },
    listLearningEnrolments(status) {
      const rows =
        status !== undefined
          ? driver.all(
              `select id, space_id, highlight_id, note_id, status, enrolled_at,
                      sync_seq, sync_xid, updated_at
               from retained_learning_enrolments
               where deleted_at is null and status = ?
               order by updated_at desc, id asc`,
              [status],
            )
          : driver.all(
              `select id, space_id, highlight_id, note_id, status, enrolled_at,
                      sync_seq, sync_xid, updated_at
               from retained_learning_enrolments
               where deleted_at is null
               order by updated_at desc, id asc`,
            );
      return rows.map((row) => LocalLearningEnrolmentRowSchema.parse(row));
    },
    listReviewEvents(cardId) {
      const rows =
        cardId !== undefined
          ? driver.all(
              `select id, space_id, client_event_id, mode, highlight_id, note_id,
                      card_id, rating, surface, reviewed_at, client_reviewed_at,
                      received_at, duration_ms, sync_seq, sync_xid, created_at
               from review_events
               where card_id = ?
               order by reviewed_at asc, client_event_id asc`,
              [cardId],
            )
          : driver.all(
              `select id, space_id, client_event_id, mode, highlight_id, note_id,
                      card_id, rating, surface, reviewed_at, client_reviewed_at,
                      received_at, duration_ms, sync_seq, sync_xid, created_at
               from review_events
               order by reviewed_at desc, id desc`,
            );
      return rows.map((row) => LocalReviewEventRowSchema.parse(row));
    },
    listAcknowledgedReviewCardIds() {
      return readAcknowledgedReviewCardIds();
    },
    listProjectItems(projectId) {
      flushPendingStandaloneHighlights();
      const rows =
        projectId !== undefined
          ? driver.all(
              `select id, project_id, document_id, highlight_id, note_id, sync_seq
               from retained_project_items where deleted_at is null and project_id = ?
               order by updated_at desc`,
              [projectId],
            )
          : driver.all(
              `select id, project_id, document_id, highlight_id, note_id, sync_seq
               from retained_project_items where deleted_at is null order by updated_at desc`,
            );
      const parsedRows = rows.map((row) =>
        LocalProjectItemRowSchema.parse(row),
      );
      const liveCanonicalHighlightPairs = new Set<string>();
      for (const row of parsedRows) {
        if (
          row.highlight_id !== null &&
          !row.id.startsWith(PROVISIONAL_HIGHLIGHT_PROJECT_ITEM_PREFIX)
        ) {
          liveCanonicalHighlightPairs.add(
            `${row.project_id}:${row.highlight_id}`,
          );
        }
      }
      const deduplicatedRows = parsedRows.filter(
        (row) =>
          row.highlight_id === null ||
          !row.id.startsWith(PROVISIONAL_HIGHLIGHT_PROJECT_ITEM_PREFIX) ||
          !liveCanonicalHighlightPairs.has(
            `${row.project_id}:${row.highlight_id}`,
          ),
      );
      if (pendingStandaloneHighlights.size === 0) {
        return deduplicatedRows;
      }
      const existingPairKeys = new Set<string>();
      for (const row of deduplicatedRows) {
        if (row.highlight_id !== null) {
          existingPairKeys.add(`${row.project_id}:${row.highlight_id}`);
        }
      }
      const extras: LocalProjectItemRow[] = [];
      for (const entry of pendingStandaloneHighlights.values()) {
        for (const candidateProjectId of listEligibleProvisionalProjectIdsForEntry(
          entry,
        )) {
          if (projectId !== undefined && candidateProjectId !== projectId) {
            continue;
          }
          const pairKey = `${candidateProjectId}:${entry.id}`;
          if (existingPairKeys.has(pairKey)) {
            continue;
          }
          existingPairKeys.add(pairKey);
          extras.push({
            id: provisionalHighlightProjectItemId(candidateProjectId, entry.id),
            project_id: candidateProjectId,
            document_id: null,
            highlight_id: entry.id,
            note_id: null,
            sync_seq: 0,
          });
        }
      }
      return extras.length === 0
        ? deduplicatedRows
        : [...extras, ...deduplicatedRows];
    },
    listCaptureEvents(state) {
      const rows =
        state !== undefined
          ? driver.all(
              `select
                 id, space_id, provider, idempotency_key, state,
                 destination_project_id, fallback_to_inbox, resolved_to_inbox,
                 result_document_id, result_highlight_id, result_note_id,
                 error_code, error_message, retry_count, payload_purged_at,
                 sync_seq, sync_xid, created_at, updated_at, completed_at
               from capture_events
               where state = ?
               order by updated_at desc, id desc`,
              [state],
            )
          : driver.all(
              `select
                 id, space_id, provider, idempotency_key, state,
                 destination_project_id, fallback_to_inbox, resolved_to_inbox,
                 result_document_id, result_highlight_id, result_note_id,
                 error_code, error_message, retry_count, payload_purged_at,
                 sync_seq, sync_xid, created_at, updated_at, completed_at
               from capture_events
               order by updated_at desc, id desc`,
            );
      return rows.map((row) => LocalCaptureEventRowSchema.parse(row));
    },
    enqueueSyncOp(op, options) {
      if (op.kind === "removal.confirm")
        return enqueueRemoval(op.clientOpId, op, options);
      const spaceId = options?.spaceId ?? getActiveSpaceId() ?? "";
      const createdAtIso = options?.createdAtIso ?? new Date().toISOString();
      const clientOpId = resolvePersistedClientOpId(op.clientOpId, op.kind);
      let dependsOnOpId = options?.dependsOnOpId ?? null;
      let pendingHighlightId = options?.pendingHighlightId ?? null;
      let awaitingRevision = options?.awaitingRevision === true ? 1 : 0;
      let payloadJson = JSON.stringify(op);
      let status: "queued" | "failed" = "queued";
      let errorReason: string | null = null;
      let dedupProtectedServerId: string | null = null;
      let awaitingBaseNoteOverride:
        { readonly note: string | null } | undefined;
      let awaitingOrigin: HighlightOrigin | undefined;

      driver.transaction(() => {
        if (
          op.kind === "highlight.delete" &&
          dependsOnOpId !== null &&
          (op.id !== (pendingHighlightId ?? dependsOnOpId) ||
            op.origin !== undefined)
        ) {
          status = "failed";
          errorReason =
            "stale_base: Delete does not match the pending Highlight";
          pendingHighlightId = null;
          dependsOnOpId = null;
          awaitingRevision = 0;
        } else if (dependsOnOpId !== null && spaceId.length > 0) {
          const parentExists =
            driver.all(
              "select 1 as found from sync_outbox where id = ? limit 1",
              [dependsOnOpId],
            ).length > 0;
          if (!parentExists) {
            const lookupKey = pendingHighlightId ?? dependsOnOpId;
            const resolvedServerId =
              resolveCreatedHighlightId(spaceId, lookupKey) ??
              resolveCreatedHighlightId(spaceId, dependsOnOpId);
            if (resolvedServerId !== null) {
              const wasDeduplicated =
                isCreatedHighlightDeduplicated(spaceId, lookupKey) ||
                isCreatedHighlightDeduplicated(spaceId, dependsOnOpId);
              if (
                wasDeduplicated &&
                isDeduplicatedProtectedDependentOp(op.kind, payloadJson)
              ) {
                payloadJson = rewriteDependentHighlightPayload({
                  kind: op.kind,
                  payloadJson,
                  fromDraftId: pendingHighlightId,
                  serverId: resolvedServerId,
                });
                dependsOnOpId = null;
                pendingHighlightId = resolvedServerId;
                awaitingRevision = 0;
                status = "failed";
                errorReason = deduplicatedProtectedReasonForOp(op.kind);
                dedupProtectedServerId = resolvedServerId;
              } else {
                const [hlRow] = driver.all(
                  `select document_id, converted_from_document_id, note, sync_seq, sync_xid, updated_at, deleted_at
                   from highlights where id = ? and space_id = ? limit 1`,
                  [resolvedServerId, spaceId],
                );
                const state =
                  hlRow !== undefined
                    ? HighlightDeltaStateRowSchema.parse(hlRow)
                    : null;
                if (
                  state !== null &&
                  state.deleted_at === null &&
                  state.sync_seq > 0
                ) {
                  const createdRev =
                    resolveCreatedHighlightRevision(spaceId, lookupKey) ??
                    resolveCreatedHighlightRevision(spaceId, dependsOnOpId);
                  const origin = createdRev?.origin ?? {
                    documentId: state.document_id,
                    convertedFromDocumentId: null,
                  };
                  const expectedDraftBaseNote =
                    createdRev !== null &&
                    createdRev.draftBaseNote !== undefined
                      ? createdRev.draftBaseNote
                      : (createdRev?.note ?? null);
                  if (
                    op.kind === "highlight.delete" &&
                    (origin.documentId !== state.document_id ||
                      origin.convertedFromDocumentId !==
                        state.converted_from_document_id)
                  ) {
                    status = "failed";
                    errorReason = "stale_base: Highlight origin changed";
                    dependsOnOpId = null;
                    pendingHighlightId = null;
                    awaitingRevision = 0;
                  } else if (
                    (op.kind === "highlight.update" ||
                      op.kind === "highlight.standalone.update") &&
                    op.note !== undefined &&
                    createdRev !== null &&
                    (!createdRev.hasAuthoritativeRevision || wasDeduplicated) &&
                    normalizeComparableHighlightNote(state.note) !==
                      normalizeComparableHighlightNote(expectedDraftBaseNote)
                  ) {
                    const staleSyncSeq = Math.max(0, state.sync_seq - 1);
                    const stateUpdatedMs = Date.parse(state.updated_at);
                    const staleUpdatedAt = Number.isFinite(stateUpdatedMs)
                      ? new Date(stateUpdatedMs - 1).toISOString()
                      : state.updated_at;
                    payloadJson = rewriteDependentHighlightPayload({
                      kind: op.kind,
                      payloadJson,
                      fromDraftId: pendingHighlightId,
                      serverId: resolvedServerId,
                      revision: {
                        syncSeq: staleSyncSeq,
                        updatedAt: staleUpdatedAt,
                      },
                    });
                    dependsOnOpId = null;
                    pendingHighlightId = null;
                    awaitingRevision = 0;
                    status = "failed";
                    errorReason = wasDeduplicated
                      ? "conflict: stale_base (Highlight deduplicated onto an existing Highlight with a different note)"
                      : "conflict: stale_base (Highlight note changed on another device before authoritative revision arrived)";
                  } else {
                    const targetRev =
                      createdRev !== null &&
                      createdRev.hasAuthoritativeRevision &&
                      createdRev.syncSeq > 0
                        ? {
                            syncSeq: createdRev.syncSeq,
                            updatedAt: createdRev.updatedAt ?? state.updated_at,
                          }
                        : {
                            syncSeq: state.sync_seq,
                            updatedAt: state.updated_at,
                          };
                    payloadJson = rewriteDependentHighlightPayload({
                      kind: op.kind,
                      payloadJson,
                      fromDraftId: pendingHighlightId,
                      serverId: resolvedServerId,
                      revision: { ...targetRev, origin },
                    });
                    dependsOnOpId = null;
                    pendingHighlightId = null;
                    awaitingRevision = 0;
                  }
                } else {
                  const createdRev =
                    resolveCreatedHighlightRevision(spaceId, lookupKey) ??
                    resolveCreatedHighlightRevision(spaceId, dependsOnOpId);
                  awaitingOrigin = createdRev?.origin;
                  if (
                    wasDeduplicated &&
                    createdRev !== null &&
                    createdRev.draftBaseNote !== undefined
                  ) {
                    awaitingBaseNoteOverride = {
                      note: createdRev.draftBaseNote,
                    };
                  }
                  payloadJson = rewriteDependentHighlightPayload({
                    kind: op.kind,
                    payloadJson,
                    fromDraftId: pendingHighlightId,
                    serverId: resolvedServerId,
                  });
                  dependsOnOpId = null;
                  pendingHighlightId = resolvedServerId;
                  awaitingRevision = 1;
                }
              }
            }
          }
        } else if (spaceId.length > 0) {
          let directDraftId: string | null = null;
          if (
            op.kind === "highlight.delete" &&
            isCreatedHighlightDeduplicated(spaceId, op.id)
          ) {
            directDraftId = op.id;
          } else if (op.kind === "project.items.remove") {
            for (const item of op.items) {
              if (
                item.kind === "highlight" &&
                isCreatedHighlightDeduplicated(spaceId, item.highlightId)
              ) {
                directDraftId = item.highlightId;
                break;
              }
            }
          } else if (
            op.kind === "learning.enrolment.set" &&
            op.status === "paused" &&
            op.subject.kind === "highlight" &&
            isCreatedHighlightDeduplicated(spaceId, op.subject.highlightId)
          ) {
            directDraftId = op.subject.highlightId;
          }
          if (directDraftId !== null) {
            const resolvedServerId = resolveCreatedHighlightId(
              spaceId,
              directDraftId,
            );
            if (
              resolvedServerId !== null &&
              resolvedServerId !== directDraftId
            ) {
              payloadJson = rewriteDependentHighlightPayload({
                kind: op.kind,
                payloadJson,
                fromDraftId: directDraftId,
                serverId: resolvedServerId,
              });
              pendingHighlightId = resolvedServerId;
              awaitingRevision = 0;
              status = "failed";
              errorReason = deduplicatedProtectedReasonForOp(op.kind);
              dedupProtectedServerId = resolvedServerId;
            }
          }
        }
        if (
          op.kind === "learning.enrolment.set" &&
          op.enrolmentId === undefined &&
          op.baseSyncSeq !== undefined &&
          op.baseSyncSeq > 0 &&
          options?.dependsOnOpId === undefined
        ) {
          const { subject } = op;
          const current = learningRevision(
            spaceId,
            subject.kind === "highlight" ? subject.highlightId : null,
            subject.kind === "note" ? subject.noteId : null,
          );
          if (
            current?.sync_seq === op.baseSyncSeq &&
            z.uuid().safeParse(current.id).success
          ) {
            payloadJson = JSON.stringify({ ...op, enrolmentId: current.id });
          }
        }
        if (
          status === "queued" &&
          dependsOnOpId === null &&
          (op.kind === "highlight.delete" ||
            op.kind === "highlight.update" ||
            op.kind === "highlight.standalone.update") &&
          (awaitingRevision === 1 || !op.baseSyncSeq)
        ) {
          const targetId = pendingHighlightId ?? op.id;
          const [provisional] = driver.all(
            "select document_id, converted_from_document_id from highlights where id=? and space_id=? and sync_seq=0 and deleted_at is null",
            [targetId, spaceId],
          );
          if (provisional !== undefined) {
            awaitingRevision = 1;
            pendingHighlightId = targetId;
            const parsed = HighlightOriginSchema.safeParse({
              documentId: provisional.document_id,
              convertedFromDocumentId: provisional.converted_from_document_id,
            });
            if (parsed.success) awaitingOrigin ??= parsed.data;
          }
        }
        driver.run(
          `insert or ignore into sync_outbox (
             id, client_op_id, space_id, legacy_unowned, kind, payload_json, status, error_reason,
             attempt_count, depends_on_op_id, pending_highlight_id, awaiting_revision, next_attempt_at, created_at
           ) values (?, ?, ?, 0, ?, ?, ?, ?, 0, ?, ?, ?, null, ?)`,
          [
            op.clientOpId,
            clientOpId,
            spaceId,
            op.kind,
            payloadJson,
            status,
            errorReason,
            dependsOnOpId,
            pendingHighlightId,
            awaitingRevision,
            createdAtIso,
          ],
        );
        if (
          awaitingRevision === 1 &&
          (op.kind === "highlight.update" ||
            op.kind === "highlight.standalone.update") &&
          op.note !== undefined
        ) {
          const targetId = pendingHighlightId ?? op.id;
          const [provisionalRow] =
            spaceId.length > 0
              ? driver.all(
                  "select note from highlights where id = ? and space_id = ? limit 1",
                  [targetId, spaceId],
                )
              : driver.all("select note from highlights where id = ? limit 1", [
                  targetId,
                ]);
          const provisionalNote =
            awaitingBaseNoteOverride !== undefined
              ? awaitingBaseNoteOverride.note
              : provisionalRow !== undefined
                ? z
                    .object({ note: z.string().nullable() })
                    .parse(provisionalRow).note
                : null;
          writeAwaitingHighlightBaseNote(
            op.clientOpId,
            provisionalNote,
            awaitingOrigin,
          );
        } else if (awaitingRevision === 1 && awaitingOrigin !== undefined) {
          writeAwaitingHighlightBaseNote(op.clientOpId, null, awaitingOrigin);
        }
        if (
          op.kind === "project.items.add" ||
          op.kind === "project.items.remove"
        ) {
          writeProjectItemsOpCursor(op.clientOpId);
        }
        if (dedupProtectedServerId !== null) {
          const inserted = driver.all(
            "select error_reason from sync_outbox where id = ? limit 1",
            [op.clientOpId],
          )[0];
          const insertedReason =
            inserted !== undefined
              ? OutboxErrorReasonRowSchema.parse(inserted).error_reason
              : null;
          if (
            insertedReason !== null &&
            insertedReason.startsWith(DEDUPLICATED_HIGHLIGHT_PROTECTED_PREFIX)
          ) {
            markDeduplicatedDeleteProtected(
              op.clientOpId,
              dedupProtectedServerId,
            );
          }
        }
      });
    },
    replaceUnattemptedOutboxOp(op, options) {
      if (op.kind === "removal.confirm")
        return enqueueRemoval(op.clientOpId, op, options);
      const spaceId = options.spaceId ?? getActiveSpaceId() ?? "";
      const createdAtIso = options.createdAtIso ?? new Date().toISOString();
      const clientOpId = resolvePersistedClientOpId(op.clientOpId, op.kind);
      const dependsOnOpId = options.dependsOnOpId ?? null;
      const pendingHighlightId = options.pendingHighlightId ?? null;
      const awaitingRevision = options.awaitingRevision === true ? 1 : 0;
      driver.transaction(() => {
        for (const oldId of options.supersedeIds) {
          if (isOutboxInFlight(oldId)) continue;
          driver.run(
            "delete from sync_outbox where id = ? and kind <> 'removal.confirm' and status = 'queued' and attempt_count = 0 and dispatched = 0",
            [oldId],
          );
        }
        driver.run(
          `insert or ignore into sync_outbox (
             id, client_op_id, space_id, legacy_unowned, kind, payload_json, status, error_reason,
             attempt_count, depends_on_op_id, pending_highlight_id, awaiting_revision, next_attempt_at, created_at
           ) values (?, ?, ?, 0, ?, ?, 'queued', null, 0, ?, ?, ?, null, ?)`,
          [
            op.clientOpId,
            clientOpId,
            spaceId,
            op.kind,
            JSON.stringify(op),
            dependsOnOpId,
            pendingHighlightId,
            awaitingRevision,
            createdAtIso,
          ],
        );
      });
    },
    updateQueuedOutboxPayload(id, payload) {
      if (isOutboxInFlight(id)) return false;
      return driver.transaction(() => {
        const rows = driver.all(
          "select status, attempt_count, dispatched from sync_outbox where id = ? and kind <> 'removal.confirm' limit 1",
          [id],
        );
        const first = rows[0];
        if (first === undefined) return false;
        const parsed = OutboxAttemptRowSchema.safeParse(first);
        if (
          !parsed.success ||
          parsed.data.status !== "queued" ||
          parsed.data.attempt_count !== 0 ||
          parsed.data.dispatched !== 0
        ) {
          return false;
        }
        driver.run(
          "update sync_outbox set payload_json = ? where id = ? and status = 'queued' and attempt_count = 0 and dispatched = 0",
          [JSON.stringify(payload), id],
        );
        return true;
      });
    },
    markOutboxInFlight(ids) {
      for (const id of ids) {
        inFlightOutboxCounts.set(id, (inFlightOutboxCounts.get(id) ?? 0) + 1);
      }
    },
    clearOutboxInFlight(ids) {
      for (const id of ids) {
        const next = (inFlightOutboxCounts.get(id) ?? 0) - 1;
        if (next <= 0) {
          inFlightOutboxCounts.delete(id);
        } else {
          inFlightOutboxCounts.set(id, next);
        }
      }
    },
    markOutboxDispatched(ids) {
      if (ids.length === 0) return;
      driver.transaction(() => {
        const cursor = getSyncCursor();
        for (const id of ids) {
          const [row] = driver.all(
            "select kind, dispatched from sync_outbox where id = ? and status = 'queued' limit 1",
            [id],
          );
          if (row === undefined) continue;
          const parsed = z
            .object({ kind: z.string(), dispatched: z.number() })
            .parse(row);
          if (
            parsed.dispatched === 0 &&
            (parsed.kind === "project.items.add" ||
              parsed.kind === "project.items.remove")
          ) {
            writeProjectItemsOpCursor(id, cursor);
          }
          driver.run(
            "update sync_outbox set dispatched = 1 where id = ? and status = 'queued'",
            [id],
          );
        }
      });
    },
    isOutboxInFlight,
    isDeduplicatedDeleteProtected,
    recordReview(input) {
      const eventId = input.eventId ?? createReviewEventId();
      const outboxId = input.id ?? eventId;
      const clientOpId = resolvePersistedClientOpId(outboxId, "submit_review");
      const reviewedAt = input.reviewedAt ?? new Date().toISOString();
      const spaceId = input.spaceId ?? getActiveSpaceId() ?? "";

      driver.run(
        `insert or ignore into sync_outbox (
           id, client_op_id, space_id, legacy_unowned, kind, payload_json, status, error_reason,
           attempt_count, next_attempt_at, created_at
         ) values (?, ?, ?, 0, 'submit_review', ?, 'queued', null, 0, null, ?)`,
        [
          outboxId,
          clientOpId,
          spaceId,
          JSON.stringify({
            cardId: input.cardId,
            rating: input.rating,
            eventId,
            reviewedAt,
            ...(input.reviewDurationMs !== undefined
              ? { reviewDurationMs: input.reviewDurationMs }
              : {}),
          }),
          reviewedAt,
        ],
      );

      return {
        eventId,
        reviewedAt,
        cardId: input.cardId,
        rating: input.rating,
      };
    },
    enqueueOutbox(id, kind, payload, options) {
      if (kind === "removal.confirm")
        return enqueueRemoval(id, payload, options);
      const spaceId = options?.spaceId ?? getActiveSpaceId() ?? "";
      const createdAtIso = options?.createdAtIso ?? new Date().toISOString();
      const clientOpId = resolvePersistedClientOpId(id, kind);
      const dependsOnOpId = options?.dependsOnOpId ?? null;
      const pendingHighlightId = options?.pendingHighlightId ?? null;
      const awaitingRevision = options?.awaitingRevision === true ? 1 : 0;
      driver.run(
        `insert or ignore into sync_outbox (
           id, client_op_id, space_id, legacy_unowned, kind, payload_json, status, error_reason,
           attempt_count, depends_on_op_id, pending_highlight_id, awaiting_revision, next_attempt_at, created_at
         ) values (?, ?, ?, 0, ?, ?, 'queued', null, 0, ?, ?, ?, null, ?)`,
        [
          id,
          clientOpId,
          spaceId,
          kind,
          JSON.stringify(payload),
          dependsOnOpId,
          pendingHighlightId,
          awaitingRevision,
          createdAtIso,
        ],
      );
    },
    listOutbox(filter) {
      const clauses: string[] = [];
      const params: SqliteParam[] = [];
      if (filter?.spaceId !== undefined) {
        clauses.push("space_id = ? and legacy_unowned = 0");
        params.push(filter.spaceId);
      }
      if (filter?.status !== undefined) {
        clauses.push("status = ?");
        params.push(filter.status);
      }
      if (filter?.dueBeforeIso !== undefined) {
        clauses.push("(next_attempt_at is null or next_attempt_at <= ?)");
        params.push(filter.dueBeforeIso);
      }
      const whereClause =
        clauses.length > 0 ? `where ${clauses.join(" and ")}` : "";
      return driver
        .all(
          `select id, client_op_id, coalesce(space_id, '') as space_id, kind, payload_json, status, error_reason,
                  attempt_count, dispatched, supersedes_op_id, depends_on_op_id, pending_highlight_id,
                  awaiting_revision, next_attempt_at, created_at
           from sync_outbox ${whereClause} order by created_at asc, rowid asc`,
          params,
        )
        .map((row) => OutboxRowSchema.parse(row));
    },
    getOutboxItem(id) {
      const rows = driver.all(
        `select id, client_op_id, coalesce(space_id, '') as space_id, kind, payload_json, status, error_reason,
                attempt_count, dispatched, supersedes_op_id, depends_on_op_id, pending_highlight_id,
                awaiting_revision, next_attempt_at, created_at
         from sync_outbox where id = ? limit 1`,
        [id],
      );
      const first = rows[0];
      return first === undefined ? null : OutboxRowSchema.parse(first);
    },
    assignOutboxClientOpId(id, candidateClientOpId) {
      return driver.transaction(() => {
        const rows = driver.all(
          "select id, kind, client_op_id from sync_outbox where id = ? limit 1",
          [id],
        );
        const first = rows[0];
        if (first === undefined) {
          return candidateClientOpId;
        }
        const parsed = OutboxClientOpMigrationRowSchema.parse(first);
        if (
          parsed.client_op_id !== null &&
          !needsGeneratedClientOpId(parsed.client_op_id, parsed.kind)
        ) {
          return parsed.client_op_id.trim();
        }
        driver.run("update sync_outbox set client_op_id = ? where id = ?", [
          candidateClientOpId,
          id,
        ]);
        return candidateClientOpId;
      });
    },
    markFailed(id, reason) {
      driver.transaction(() => {
        driver.run(
          `update sync_outbox
         set status = 'failed',
             error_reason = ?,
             attempt_count = attempt_count + 1,
             next_attempt_at = null
         where id = ?`,
          [reason, id],
        );
        const highlightIds = convertingHighlightIds(id);
        if (highlightIds.length > 0)
          refreshSearchIndexInTx(driver, { highlightIds });
      });
    },
    scheduleRetry(id, nextAttemptAtIso, reason) {
      driver.run(
        `update sync_outbox
         set status = 'queued',
             error_reason = ?,
             attempt_count = attempt_count + 1,
             next_attempt_at = ?
         where id = ?`,
        [reason ?? null, nextAttemptAtIso, id],
      );
    },
    retry(id) {
      if (isOutboxInFlight(id)) {
        return;
      }
      driver.transaction(() => {
        const rows = driver.all(
          "select status, kind, payload_json, error_reason from sync_outbox where id = ? limit 1",
          [id],
        );
        const first = rows[0];
        if (first === undefined) return;
        const parsed = OutboxRetryRowSchema.parse(first);
        if (
          parsed.status === "failed" &&
          (parsed.kind === "removal.confirm" ||
            (parsed.kind === "highlight.delete" &&
              (parsed.error_reason?.startsWith("stale_base:") ||
                parsed.error_reason?.startsWith("parent_create_discarded:"))))
        )
          return;
        if (isDeduplicatedDeleteProtected(id)) {
          const protectedReason =
            parsed.error_reason !== null &&
            parsed.error_reason.startsWith(
              DEDUPLICATED_HIGHLIGHT_PROTECTED_PREFIX,
            )
              ? parsed.error_reason
              : deduplicatedProtectedReasonForOp(parsed.kind);
          driver.run(
            `update sync_outbox
             set status = 'failed',
                 error_reason = ?,
                 depends_on_op_id = null,
                 awaiting_revision = 0,
                 next_attempt_at = null
             where id = ?`,
            [protectedReason, id],
          );
          return;
        }
        if (parsed.status === "failed") {
          const nextClientOpId = createClientOpId();
          let nextPayloadJson = parsed.payload_json;
          try {
            const rawPayload: unknown = JSON.parse(parsed.payload_json);
            const recordResult =
              OutboxPayloadRecordSchema.safeParse(rawPayload);
            if (
              recordResult.success &&
              typeof recordResult.data.clientOpId === "string"
            ) {
              nextPayloadJson = JSON.stringify({
                ...recordResult.data,
                clientOpId: nextClientOpId,
              });
            }
          } catch {
            nextPayloadJson = parsed.payload_json;
          }
          driver.run(
            `update sync_outbox
             set status = 'queued',
                 client_op_id = ?,
                 payload_json = ?,
                 attempt_count = 0,
                 dispatched = 0,
                 error_reason = null,
                 next_attempt_at = null
             where id = ?`,
            [nextClientOpId, nextPayloadJson, id],
          );
          return;
        }
        driver.run(
          `update sync_outbox
           set status = 'queued',
               error_reason = null,
               next_attempt_at = null
           where id = ?`,
          [id],
        );
      });
    },
    discard(id) {
      driver.transaction(() => {
        const highlightIds = convertingHighlightIds(id);
        if (
          driver.all(
            "select 1 from sync_outbox where id=? and kind='removal.confirm' and status<>'failed' and dispatched=1",
            [id],
          ).length > 0
        )
          return;
        driver.run(
          "update sync_outbox set supersedes_op_id = null where supersedes_op_id = ?",
          [id],
        );
        driver.run(
          `update sync_outbox
           set status = 'failed',
               error_reason = 'parent_create_discarded: Parent highlight creation was discarded',
               depends_on_op_id = null,
               awaiting_revision = 0,
               next_attempt_at = null
           where depends_on_op_id = ?`,
          [id],
        );
        driver.run("delete from sync_outbox where id = ?", [id]);
        if (highlightIds.length > 0)
          refreshSearchIndexInTx(driver, { highlightIds });
        clearDeduplicatedDeleteProtected(id);
        clearAwaitingHighlightBaseNote(id);
        clearProjectItemsOpCursor(id);
      });
    },
    deleteOutboxItem(id) {
      driver.transaction(() => {
        const highlightIds = convertingHighlightIds(id);
        driver.run(
          "update sync_outbox set supersedes_op_id = null where supersedes_op_id = ?",
          [id],
        );
        driver.run("delete from sync_outbox where id = ?", [id]);
        if (highlightIds.length > 0)
          refreshSearchIndexInTx(driver, { highlightIds });
        clearDeduplicatedDeleteProtected(id);
        clearAwaitingHighlightBaseNote(id);
        clearProjectItemsOpCursor(id);
      });
    },
    acknowledgeReviewOutboxItem(params) {
      driver.transaction(() => {
        const cardRows = driver.all(
          "select sync_xid, sync_seq, reps from recall_cards where id = ? limit 1",
          [params.cardId],
        );
        const cardFirst = cardRows[0];
        const localCard =
          cardFirst !== undefined
            ? LocalCardRevisionRowSchema.parse(cardFirst)
            : null;
        const existingAckRows = driver.all(
          `select base_sync_xid, base_sync_seq, reviewed_sync_xid, reviewed_sync_seq
           from acknowledged_reviews where card_id = ? limit 1`,
          [params.cardId],
        );
        const existingAckFirst = existingAckRows[0];
        const existingAck =
          existingAckFirst !== undefined
            ? AcknowledgedReviewCursorRowSchema.parse(existingAckFirst)
            : null;

        if (
          hasPulledReviewedRevision({
            localCard,
            existingAck,
            reviewedCursor: params.reviewedCursor,
            responseReps: params.cardUpdate?.reps,
            deduplicated: params.deduplicated,
          })
        ) {
          driver.run("delete from sync_outbox where id = ?", [params.outboxId]);
          return;
        }

        const existingAckTarget =
          existingAck !== null
            ? extractAcknowledgedTargetCursor(existingAck)
            : null;
        if (
          params.reviewedCursor !== undefined &&
          existingAckTarget !== null &&
          isCursorAtOrAfter(existingAckTarget, params.reviewedCursor)
        ) {
          driver.run("delete from sync_outbox where id = ?", [params.outboxId]);
          return;
        }

        const baseCursor: SyncCursor =
          existingAck !== null
            ? {
                xid: existingAck.base_sync_xid,
                seq: existingAck.base_sync_seq,
              }
            : localCard !== null
              ? { xid: localCard.sync_xid, seq: localCard.sync_seq }
              : { xid: 0, seq: 0 };
        const nextReviewedCursor = params.reviewedCursor ?? existingAckTarget;

        driver.run(
          `insert into acknowledged_reviews (
             card_id, space_id, base_sync_xid, base_sync_seq,
             reviewed_sync_xid, reviewed_sync_seq, acknowledged_at
           ) values (?, ?, ?, ?, ?, ?, ?)
           on conflict(card_id) do update set
             space_id = excluded.space_id,
             base_sync_xid = excluded.base_sync_xid,
             base_sync_seq = excluded.base_sync_seq,
             reviewed_sync_xid = excluded.reviewed_sync_xid,
             reviewed_sync_seq = excluded.reviewed_sync_seq,
             acknowledged_at = excluded.acknowledged_at`,
          [
            params.cardId,
            params.spaceId,
            baseCursor.xid,
            baseCursor.seq,
            nextReviewedCursor?.xid ?? null,
            nextReviewedCursor?.seq ?? null,
            params.acknowledgedAtIso,
          ],
        );

        const canApplyCardUpdate =
          params.cardUpdate !== undefined &&
          (localCard === null ||
            params.cardUpdate.reps === undefined ||
            params.cardUpdate.reps >= localCard.reps);
        if (canApplyCardUpdate && params.cardUpdate !== undefined) {
          const updates: string[] = [];
          const updateParams: SqliteParam[] = [];
          if (params.cardUpdate.dueAt !== undefined) {
            updates.push("due_at = ?");
            updateParams.push(params.cardUpdate.dueAt);
          }
          if (params.cardUpdate.reps !== undefined) {
            updates.push("reps = ?");
            updateParams.push(params.cardUpdate.reps);
          }
          if (params.cardUpdate.mode !== undefined) {
            updates.push("mode = ?");
            updateParams.push(params.cardUpdate.mode);
          }
          if (updates.length > 0) {
            updateParams.push(params.cardId);
            driver.run(
              `update recall_cards set ${updates.join(", ")} where id = ?`,
              updateParams,
            );
          }
        }

        driver.run("delete from sync_outbox where id = ?", [params.outboxId]);
      });
    },
    acknowledgeEntityOutboxItem,
    acknowledgeRemovalOutboxItem(item, appliedAt) {
      return driver.transaction(() => {
        if (
          item.space_id !== getActiveSpaceId() ||
          getVerifiedUserId() === null
        )
          return false;
        const [current] = driver.all(
          `select 1 from sync_outbox
          where id=? and kind='removal.confirm' and status='queued' and dispatched=1
          and space_id=? and client_op_id=? and payload_json=?`,
          [item.id, item.space_id, item.client_op_id, item.payload_json],
        );
        if (current === undefined) return false;
        driver.run(
          "update removal_effects set applied_at=? where op_id=? and space_id=?",
          [appliedAt, item.id, item.space_id],
        );
        driver.run("delete from sync_outbox where id=?", [item.id]);
        pruneAppliedRemovals(driver);
        return true;
      });
    },
    acknowledgeCreatedHighlightOutboxItem(params) {
      driver.transaction(() => {
        const hasAuthoritativeRevision =
          params.hasAuthoritativeRevision !== false && params.syncSeq > 0;
        const origin = {
          documentId: params.documentId,
          convertedFromDocumentId: params.convertedFromDocumentId ?? null,
        };
        const isDeduplicated = params.deduplicated === true;
        const [createMetaRow] = driver.all(
          "select pending_highlight_id, payload_json from sync_outbox where id = ? limit 1",
          [params.outboxId],
        );
        const parsedCreateMeta =
          createMetaRow !== undefined
            ? z
                .object({
                  pending_highlight_id: z.string().nullable(),
                  payload_json: z.string(),
                })
                .parse(createMetaRow)
            : null;
        const createPendingHighlightId =
          parsedCreateMeta?.pending_highlight_id ?? null;
        let draftBaseNote: string | null =
          params.draftBaseNote !== undefined
            ? params.draftBaseNote
            : params.note;
        if (params.draftBaseNote === undefined && parsedCreateMeta !== null) {
          try {
            const parsedPayload = OutboxPayloadRecordSchema.safeParse(
              JSON.parse(parsedCreateMeta.payload_json),
            );
            if (parsedPayload.success) {
              draftBaseNote =
                typeof parsedPayload.data.note === "string"
                  ? parsedPayload.data.note
                  : null;
            }
          } catch {
            draftBaseNote = params.note;
          }
        }

        if (hasAuthoritativeRevision) {
          driver.run(
            `insert into highlights (
               id, space_id, document_id, text, note, color,
               location_start, provenance, attributed_to, attributed_work,
               attributed_url, attributed_locator, converted_from_document_id,
               anchor_json, content_hash, sync_seq, sync_xid, updated_at, deleted_at
             ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null)
             on conflict(id) do update set
               document_id = excluded.document_id,
               text = excluded.text,
               note = excluded.note,
               color = excluded.color,
               location_start = excluded.location_start,
               provenance = excluded.provenance,
               attributed_to = excluded.attributed_to,
               attributed_work = excluded.attributed_work,
               attributed_url = excluded.attributed_url,
               attributed_locator = excluded.attributed_locator,
               converted_from_document_id = excluded.converted_from_document_id,
               anchor_json = excluded.anchor_json,
               content_hash = excluded.content_hash,
               sync_seq = excluded.sync_seq,
               sync_xid = excluded.sync_xid,
               updated_at = excluded.updated_at,
               deleted_at = excluded.deleted_at
             where excluded.sync_xid > highlights.sync_xid
                or (excluded.sync_xid = highlights.sync_xid and excluded.sync_seq >= highlights.sync_seq)`,
            [
              params.entityId,
              params.spaceId,
              params.documentId,
              params.text,
              params.note,
              params.color,
              params.locationStart,
              params.provenance ?? null,
              params.attributedTo ?? null,
              params.attributedWork ?? null,
              params.attributedUrl ?? null,
              params.attributedLocator ?? null,
              params.convertedFromDocumentId ?? null,
              params.anchorJson,
              params.contentHash,
              params.syncSeq,
              params.syncXid,
              params.updatedAt,
            ],
          );
        } else {
          driver.run(
            `insert into highlights (
               id, space_id, document_id, text, note, color,
               location_start, provenance, attributed_to, attributed_work,
               attributed_url, attributed_locator, converted_from_document_id,
               anchor_json, content_hash, sync_seq, sync_xid, updated_at, deleted_at
             ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, null)
             on conflict(id) do nothing`,
            [
              params.entityId,
              params.spaceId,
              params.documentId,
              params.text,
              params.note,
              params.color,
              params.locationStart,
              params.provenance ?? null,
              params.attributedTo ?? null,
              params.attributedWork ?? null,
              params.attributedUrl ?? null,
              params.attributedLocator ?? null,
              params.convertedFromDocumentId ?? null,
              params.anchorJson,
              params.contentHash,
              params.updatedAt,
            ],
          );
        }
        refreshSearchIndexInTx(driver, { highlightIds: [params.entityId] });

        if (
          params.canonicalProjectItems !== undefined &&
          params.canonicalProjectItems.length > 0 &&
          params.spaceId.length > 0
        ) {
          for (const row of params.canonicalProjectItems) {
            const applied = upsertCanonicalProjectItemInTx(
              row,
              params.spaceId,
              "ack",
            );
            if (
              applied &&
              row.highlightId !== null &&
              params.projectAllowAfterTombstone !== false
            ) {
              const rowSpaceId =
                row.spaceId.length > 0 ? row.spaceId : params.spaceId;
              driver.run(
                "delete from project_items where id = ? and space_id = ?",
                [
                  provisionalHighlightProjectItemId(
                    row.projectId,
                    row.highlightId,
                  ),
                  rowSpaceId,
                ],
              );
              clearProvisionalProjectItemCausalMeta(
                rowSpaceId,
                row.projectId,
                row.highlightId,
              );
            }
          }
        } else if (
          typeof params.projectId === "string" &&
          params.projectId.length > 0 &&
          params.spaceId.length > 0
        ) {
          const [liveHighlight] = driver.all(
            "select 1 as found from highlights where id = ? and space_id = ? and deleted_at is null limit 1",
            [params.entityId, params.spaceId],
          );
          const minSyncXid = !isDeduplicated
            ? hasAuthoritativeRevision
              ? params.syncXid
              : 0
            : null;
          const minSyncSeq = !isDeduplicated
            ? hasAuthoritativeRevision
              ? params.syncSeq
              : 0
            : null;
          const attachment: ProvisionalProjectAttachment = {
            projectId: params.projectId,
            attachedAt: normalizeComparableIso(
              params.projectAttachedAt ?? params.updatedAt,
            ),
            allowAfterTombstone: params.projectAllowAfterTombstone !== false,
            minSyncXid,
            minSyncSeq,
          };
          if (
            liveHighlight !== undefined &&
            isProjectEligibleForProvisionalHighlight(
              params.spaceId,
              attachment,
              params.entityId,
            )
          ) {
            if (attachment.allowAfterTombstone) {
              driver.run(
                `insert into project_items (
                   id, space_id, project_id, document_id, highlight_id, note_id,
                   sync_seq, sync_xid, updated_at, deleted_at
                 ) values (?, ?, ?, null, ?, null, 0, 0, ?, null)
                 on conflict(id) do update set
                   updated_at = excluded.updated_at,
                   deleted_at = null`,
                [
                  provisionalHighlightProjectItemId(
                    params.projectId,
                    params.entityId,
                  ),
                  params.spaceId,
                  params.projectId,
                  params.entityId,
                  attachment.attachedAt,
                ],
              );
            } else {
              driver.run(
                `insert into project_items (
                   id, space_id, project_id, document_id, highlight_id, note_id,
                   sync_seq, sync_xid, updated_at, deleted_at
                 ) values (?, ?, ?, null, ?, null, 0, 0, ?, null)
                 on conflict(id) do update set
                   updated_at = excluded.updated_at,
                   deleted_at = null
                 where excluded.updated_at > project_items.updated_at`,
                [
                  provisionalHighlightProjectItemId(
                    params.projectId,
                    params.entityId,
                  ),
                  params.spaceId,
                  params.projectId,
                  params.entityId,
                  attachment.attachedAt,
                ],
              );
            }
            const cursor = getSyncCursor();
            writeProvisionalProjectItemCausalMeta(
              params.spaceId,
              params.projectId,
              params.entityId,
              {
                localSeq: nextLocalProjectMembershipSeq(),
                minSyncXid,
                minSyncSeq,
                observedCursorXid: cursor.xid,
                observedCursorSeq: cursor.seq,
              },
            );
          }
        }

        const aliasDraftIds = new Set<string>();
        if (params.outboxId.length > 0) aliasDraftIds.add(params.outboxId);
        if (params.clientOpId !== undefined && params.clientOpId.length > 0) {
          aliasDraftIds.add(params.clientOpId);
        }
        if (
          createPendingHighlightId !== null &&
          createPendingHighlightId.length > 0
        ) {
          aliasDraftIds.add(createPendingHighlightId);
        }

        const dependentRows = driver
          .all(
            `select id, kind, payload_json, pending_highlight_id
             from sync_outbox
             where space_id=? and (depends_on_op_id = ?
                or (? is not null and depends_on_op_id = ?))
             order by created_at asc, rowid asc`,
            [
              params.spaceId,
              params.outboxId,
              params.clientOpId ?? null,
              params.clientOpId ?? null,
            ],
          )
          .map((row) => DependentOutboxRowSchema.parse(row));

        for (const dep of dependentRows) {
          if (
            dep.kind === "highlight.delete" &&
            createPendingHighlightId !== null &&
            dep.pending_highlight_id !== null &&
            dep.pending_highlight_id !== createPendingHighlightId
          ) {
            driver.run(
              `update sync_outbox set status='failed',error_reason='stale_base: Delete does not match the pending Highlight',
              depends_on_op_id=null,pending_highlight_id=null,awaiting_revision=0 where id=?`,
              [dep.id],
            );
            continue;
          }
          if (
            dep.pending_highlight_id !== null &&
            dep.pending_highlight_id.length > 0
          ) {
            aliasDraftIds.add(dep.pending_highlight_id);
          }
          const fromDraftId =
            dep.pending_highlight_id ??
            createPendingHighlightId ??
            params.outboxId;
          if (
            isDeduplicated &&
            isDeduplicatedProtectedDependentOp(dep.kind, dep.payload_json)
          ) {
            const nextPayloadJson = rewriteDependentHighlightPayload({
              kind: dep.kind,
              payloadJson: dep.payload_json,
              fromDraftId,
              serverId: params.entityId,
            });
            driver.run(
              `update sync_outbox
               set payload_json = ?,
                   status = 'failed',
                   error_reason = ?,
                   depends_on_op_id = null,
                   pending_highlight_id = ?,
                   awaiting_revision = 0,
                   next_attempt_at = null
               where id = ?`,
              [
                nextPayloadJson,
                deduplicatedProtectedReasonForOp(dep.kind),
                params.entityId,
                dep.id,
              ],
            );
            markDeduplicatedDeleteProtected(dep.id, params.entityId);
            continue;
          }
          if (!hasAuthoritativeRevision) {
            const nextPayloadJson = rewriteDependentHighlightPayload({
              kind: dep.kind,
              payloadJson: dep.payload_json,
              fromDraftId,
              serverId: params.entityId,
            });
            driver.run(
              `update sync_outbox
               set payload_json = ?,
                   depends_on_op_id = null,
                   pending_highlight_id = ?,
                   awaiting_revision = 1
               where id = ?`,
              [nextPayloadJson, params.entityId, dep.id],
            );
            if (
              (dep.kind === "highlight.update" ||
                dep.kind === "highlight.standalone.update") &&
              hasHighlightUpdateNotePatch(nextPayloadJson)
            ) {
              writeAwaitingHighlightBaseNote(
                dep.id,
                isDeduplicated ? draftBaseNote : params.note,
                origin,
              );
            } else if (
              dep.kind === "highlight.delete" ||
              dep.kind === "highlight.update" ||
              dep.kind === "highlight.standalone.update"
            ) {
              writeAwaitingHighlightBaseNote(dep.id, null, origin);
            }
            continue;
          }
          if (
            isDeduplicated &&
            (dep.kind === "highlight.update" ||
              dep.kind === "highlight.standalone.update") &&
            hasHighlightUpdateNotePatch(dep.payload_json) &&
            normalizeComparableHighlightNote(params.note) !==
              normalizeComparableHighlightNote(draftBaseNote)
          ) {
            const staleSyncSeq = Math.max(0, params.syncSeq - 1);
            const serverUpdatedMs = Date.parse(params.updatedAt);
            const staleUpdatedAt = Number.isFinite(serverUpdatedMs)
              ? new Date(serverUpdatedMs - 1).toISOString()
              : params.updatedAt;
            const stalePayloadJson = rewriteDependentHighlightPayload({
              kind: dep.kind,
              payloadJson: dep.payload_json,
              fromDraftId,
              serverId: params.entityId,
              revision: {
                syncSeq: staleSyncSeq,
                updatedAt: staleUpdatedAt,
              },
            });
            driver.run(
              `update sync_outbox
               set payload_json = ?,
                   status = 'failed',
                   error_reason = ?,
                   attempt_count = attempt_count + 1,
                   depends_on_op_id = null,
                   pending_highlight_id = null,
                   awaiting_revision = 0,
                   next_attempt_at = null
               where id = ?`,
              [
                stalePayloadJson,
                "conflict: stale_base (Highlight deduplicated onto an existing Highlight with a different note)",
                dep.id,
              ],
            );
            continue;
          }
          const nextPayloadJson = rewriteDependentHighlightPayload({
            kind: dep.kind,
            payloadJson: dep.payload_json,
            fromDraftId,
            serverId: params.entityId,
            revision: {
              syncSeq: params.syncSeq,
              updatedAt: params.updatedAt,
              origin,
            },
          });
          driver.run(
            `update sync_outbox
             set payload_json = ?,
                 depends_on_op_id = null,
                 pending_highlight_id = null,
                 awaiting_revision = 0
             where id = ?`,
            [nextPayloadJson, dep.id],
          );
        }

        if (!hasAuthoritativeRevision) {
          const [localHighlightRow] =
            params.spaceId.length > 0
              ? driver.all(
                  `select document_id, converted_from_document_id, sync_seq, sync_xid, updated_at, deleted_at
                   from highlights
                   where id = ? and space_id = ?
                   limit 1`,
                  [params.entityId, params.spaceId],
                )
              : driver.all(
                  `select document_id, converted_from_document_id, sync_seq, sync_xid, updated_at, deleted_at
                   from highlights
                   where id = ?
                   limit 1`,
                  [params.entityId],
                );
          if (localHighlightRow !== undefined) {
            const localState =
              HighlightDeltaStateRowSchema.parse(localHighlightRow);
            if (
              localState.deleted_at !== null ||
              localState.sync_xid > 0 ||
              localState.sync_seq > 0
            ) {
              resolveAwaitingHighlightDependentsInTx(
                params.spaceId,
                params.entityId,
              );
            }
          }
        }

        if (params.spaceId.length > 0) {
          const createdRevisionJson = JSON.stringify({
            entityId: params.entityId,
            origin,
            syncSeq: hasAuthoritativeRevision ? params.syncSeq : 0,
            updatedAt: hasAuthoritativeRevision ? params.updatedAt : null,
            note: params.note,
            ...(isDeduplicated ? { draftBaseNote } : {}),
            color: params.color,
            hasAuthoritativeRevision,
            deduplicated: isDeduplicated,
          });
          for (const draftId of aliasDraftIds) {
            writeMeta(
              `created_highlight_alias:${params.spaceId}:${draftId}`,
              params.entityId,
            );
            writeMeta(
              `created_highlight_revision:${params.spaceId}:${draftId}`,
              createdRevisionJson,
            );
            if (isDeduplicated) {
              writeMeta(
                `created_highlight_dedup:${params.spaceId}:${draftId}`,
                "1",
              );
            }
          }
        }

        driver.run("delete from sync_outbox where id = ?", [params.outboxId]);
      });
    },
    acknowledgeDeletedHighlightOutboxItem(params) {
      driver.transaction(() => {
        if (params.version !== undefined) {
          const { syncSeq, origin } = params.version;
          const [matching] = driver.all(
            `select 1 from highlights where space_id=? and id=? and sync_seq=?
            and document_id is ? and converted_from_document_id is ? and deleted_at is null`,
            [
              params.spaceId,
              params.entityId,
              syncSeq,
              origin.documentId,
              origin.convertedFromDocumentId,
            ],
          );
          if (matching === undefined) {
            driver.run("delete from sync_outbox where id=? and space_id=?", [
              params.outboxId,
              params.spaceId,
            ]);
            return;
          }
        }
        if (params.spaceId.length > 0) {
          driver.run(
            `update highlights
             set deleted_at = coalesce(deleted_at, ?)
             where id = ? and space_id = ?`,
            [params.deletedAtIso, params.entityId, params.spaceId],
          );
          driver.run(
            "delete from project_items where id like ? and space_id = ? and highlight_id = ?",
            [
              `${PROVISIONAL_HIGHLIGHT_PROJECT_ITEM_PREFIX}%`,
              params.spaceId,
              params.entityId,
            ],
          );
          clearProvisionalProjectItemCausalMetaForHighlight(
            params.spaceId,
            params.entityId,
          );
        } else {
          driver.run(
            `update highlights
             set deleted_at = coalesce(deleted_at, ?)
             where id = ?`,
            [params.deletedAtIso, params.entityId],
          );
          driver.run(
            "delete from project_items where id like ? and highlight_id = ?",
            [`${PROVISIONAL_HIGHLIGHT_PROJECT_ITEM_PREFIX}%`, params.entityId],
          );
          clearProvisionalProjectItemCausalMetaForHighlight(
            "",
            params.entityId,
          );
        }
        refreshSearchIndexInTx(driver, { highlightIds: [params.entityId] });
        clearAcknowledgedEntityRevision(`highlight:${params.entityId}`);
        clearAcknowledgedEntityRevision(
          `learning_enrolment:highlight:${params.entityId}`,
        );
        driver.run("delete from sync_outbox where id = ?", [params.outboxId]);
      });
    },
    acknowledgeDeletedProjectOutboxItem(params) {
      driver.transaction(() => {
        if (params.spaceId.length > 0) {
          driver.run(
            `update projects
             set deleted_at = coalesce(deleted_at, ?)
             where id = ? and space_id = ?`,
            [params.deletedAtIso, params.entityId, params.spaceId],
          );
          driver.run(
            `update project_items
             set deleted_at = coalesce(deleted_at, ?)
             where project_id = ? and space_id = ?`,
            [params.deletedAtIso, params.entityId, params.spaceId],
          );
          driver.run(
            "delete from project_items where id like ? and space_id = ? and project_id = ?",
            [
              `${PROVISIONAL_HIGHLIGHT_PROJECT_ITEM_PREFIX}%`,
              params.spaceId,
              params.entityId,
            ],
          );
          clearProvisionalProjectItemCausalMetaForProject(
            params.spaceId,
            params.entityId,
          );
        } else {
          driver.run(
            `update projects
             set deleted_at = coalesce(deleted_at, ?)
             where id = ?`,
            [params.deletedAtIso, params.entityId],
          );
          driver.run(
            `update project_items
             set deleted_at = coalesce(deleted_at, ?)
             where project_id = ?`,
            [params.deletedAtIso, params.entityId],
          );
          driver.run(
            "delete from project_items where id like ? and project_id = ?",
            [`${PROVISIONAL_HIGHLIGHT_PROJECT_ITEM_PREFIX}%`, params.entityId],
          );
          clearProvisionalProjectItemCausalMetaForProject("", params.entityId);
        }
        clearAcknowledgedEntityRevision(`project:${params.entityId}`);
        driver.run("delete from sync_outbox where id = ?", [params.outboxId]);
      });
    },
    acknowledgeProjectItemsOutboxItem(params) {
      driver.transaction(() => {
        const ackIso = normalizeComparableIso(params.acknowledgedAtIso);
        const isReplayed = params.replayed === true;
        const [outboxRow] = driver.all(
          "select created_at from sync_outbox where id = ? limit 1",
          [params.outboxId],
        );
        const opCreatedAtIso =
          outboxRow !== undefined
            ? normalizeComparableIso(
                OutboxCreatedAtRowSchema.parse(outboxRow).created_at,
              )
            : null;
        const enqueuedCursor = readProjectItemsOpCursor(params.outboxId);
        clearProjectItemsOpCursor(params.outboxId);
        const effectiveIso =
          isReplayed && opCreatedAtIso !== null && opCreatedAtIso <= ackIso
            ? opCreatedAtIso
            : ackIso;
        const clearProvisionalOnRemove = (
          spaceId: string,
          projectId: string,
          highlightId: string,
        ): void => {
          const provisionalId = provisionalHighlightProjectItemId(
            projectId,
            highlightId,
          );
          if (isReplayed) {
            const provisionalMeta = readProvisionalProjectItemCausalMeta(
              spaceId,
              projectId,
              highlightId,
            );
            if (
              provisionalMeta !== null &&
              enqueuedCursor?.localSeq !== undefined
            ) {
              if (provisionalMeta.localSeq <= enqueuedCursor.localSeq) {
                driver.run(
                  "delete from project_items where id = ? and space_id = ?",
                  [provisionalId, spaceId],
                );
                clearProvisionalProjectItemCausalMeta(
                  spaceId,
                  projectId,
                  highlightId,
                );
              }
            } else {
              const [existingProvisional] = driver.all(
                "select updated_at from project_items where id = ? and space_id = ? limit 1",
                [provisionalId, spaceId],
              );
              if (
                existingProvisional !== undefined &&
                normalizeComparableIso(
                  UpdatedAtRowSchema.parse(existingProvisional).updated_at,
                ) <= effectiveIso
              ) {
                driver.run(
                  "delete from project_items where id = ? and space_id = ?",
                  [provisionalId, spaceId],
                );
                clearProvisionalProjectItemCausalMeta(
                  spaceId,
                  projectId,
                  highlightId,
                );
              }
            }
          } else {
            driver.run(
              "delete from project_items where id = ? and space_id = ?",
              [provisionalId, spaceId],
            );
            clearProvisionalProjectItemCausalMeta(
              spaceId,
              projectId,
              highlightId,
            );
          }
        };
        if (
          params.canonicalProjectItems !== undefined &&
          params.canonicalProjectItems.length > 0
        ) {
          const handledHighlightIds = new Set<string>();
          for (const row of params.canonicalProjectItems) {
            const rowSpaceId =
              row.spaceId.length > 0 ? row.spaceId : params.spaceId;
            const rowUpdatedIso = normalizeComparableIso(row.updatedAt);
            const applied = upsertCanonicalProjectItemInTx(
              row,
              params.spaceId,
              "ack",
            );
            if (!applied) {
              continue;
            }
            if (row.highlightId !== null) {
              handledHighlightIds.add(row.highlightId);
              const provisionalId = provisionalHighlightProjectItemId(
                row.projectId,
                row.highlightId,
              );
              let shouldDeleteProvisional = !isReplayed;
              if (isReplayed) {
                const provisionalMeta = readProvisionalProjectItemCausalMeta(
                  rowSpaceId,
                  row.projectId,
                  row.highlightId,
                );
                if (provisionalMeta !== null) {
                  if (
                    provisionalMeta.minSyncXid !== null &&
                    provisionalMeta.minSyncSeq !== null &&
                    isCanonicalRevisionAtLeast(
                      { sync_xid: row.syncXid, sync_seq: row.syncSeq },
                      provisionalMeta.minSyncXid,
                      provisionalMeta.minSyncSeq,
                    )
                  ) {
                    shouldDeleteProvisional = true;
                  } else if (
                    enqueuedCursor?.localSeq !== undefined &&
                    provisionalMeta.localSeq <= enqueuedCursor.localSeq
                  ) {
                    shouldDeleteProvisional = true;
                  } else if (
                    row.deletedAt === null &&
                    isCanonicalRevisionAfter(
                      { sync_xid: row.syncXid, sync_seq: row.syncSeq },
                      provisionalMeta.observedCursorXid,
                      provisionalMeta.observedCursorSeq,
                    )
                  ) {
                    shouldDeleteProvisional = true;
                  }
                } else {
                  const [existingProvisional] = driver.all(
                    "select updated_at from project_items where id = ? and space_id = ? limit 1",
                    [provisionalId, rowSpaceId],
                  );
                  if (
                    existingProvisional !== undefined &&
                    normalizeComparableIso(
                      UpdatedAtRowSchema.parse(existingProvisional).updated_at,
                    ) <= rowUpdatedIso
                  ) {
                    shouldDeleteProvisional = true;
                  }
                }
              }
              if (shouldDeleteProvisional) {
                driver.run(
                  "delete from project_items where id = ? and space_id = ?",
                  [provisionalId, rowSpaceId],
                );
                clearProvisionalProjectItemCausalMeta(
                  rowSpaceId,
                  row.projectId,
                  row.highlightId,
                );
              }
            }
          }
          if (
            params.mode === "remove" &&
            params.spaceId.length > 0 &&
            params.projectId.length > 0
          ) {
            for (const item of params.items) {
              if (
                item.kind === "highlight" &&
                !handledHighlightIds.has(item.highlightId)
              ) {
                clearProvisionalOnRemove(
                  params.spaceId,
                  params.projectId,
                  item.highlightId,
                );
              }
            }
          }
        } else if (params.spaceId.length > 0 && params.projectId.length > 0) {
          if (
            isReplayed &&
            params.canonicalProjectItems === undefined &&
            enqueuedCursor !== null &&
            compareSyncCursor(getSyncCursor(), enqueuedCursor) > 0
          ) {
            params.onAmbiguousLegacyReplay?.();
          }
          if (params.mode === "add") {
            const [liveProject] = driver.all(
              "select 1 as found from projects where id = ? and space_id = ? and deleted_at is null limit 1",
              [params.projectId, params.spaceId],
            );
            if (liveProject !== undefined) {
              for (const item of params.items) {
                if (item.kind !== "highlight") {
                  continue;
                }
                const [liveHighlight] = driver.all(
                  "select 1 as found from highlights where id = ? and space_id = ? and deleted_at is null limit 1",
                  [item.highlightId, params.spaceId],
                );
                if (liveHighlight === undefined) {
                  continue;
                }
                const canonicalRows = driver
                  .all(
                    `select deleted_at, updated_at, sync_xid, sync_seq
                     from project_items
                     where space_id = ?
                       and project_id = ?
                       and highlight_id = ?
                       and id not like ?`,
                    [
                      params.spaceId,
                      params.projectId,
                      item.highlightId,
                      `${PROVISIONAL_HIGHLIGHT_PROJECT_ITEM_PREFIX}%`,
                    ],
                  )
                  .map((row) =>
                    CanonicalProjectItemRevisionRowSchema.parse(row),
                  );
                const hasLiveCanonical = canonicalRows.some(
                  (row) => row.deleted_at === null,
                );
                const hasNewerCanonicalTombstone = canonicalRows.some((row) => {
                  if (row.deleted_at === null) return false;
                  if (isReplayed && enqueuedCursor !== null) {
                    return (
                      row.sync_seq > enqueuedCursor.seq ||
                      isCanonicalRevisionAfter(
                        row,
                        enqueuedCursor.xid,
                        enqueuedCursor.seq,
                      )
                    );
                  }
                  return normalizeComparableIso(row.updated_at) > effectiveIso;
                });
                if (!hasLiveCanonical && !hasNewerCanonicalTombstone) {
                  const existingProvisionalMeta =
                    readProvisionalProjectItemCausalMeta(
                      params.spaceId,
                      params.projectId,
                      item.highlightId,
                    );
                  const hasNewerLocalProvisional =
                    existingProvisionalMeta !== null &&
                    enqueuedCursor?.localSeq !== undefined &&
                    existingProvisionalMeta.localSeq > enqueuedCursor.localSeq;
                  if (!hasNewerLocalProvisional) {
                    driver.run(
                      `insert into project_items (
                         id, space_id, project_id, document_id, highlight_id, note_id,
                         sync_seq, sync_xid, updated_at, deleted_at
                       ) values (?, ?, ?, null, ?, null, 0, 0, ?, null)
                       on conflict(id) do update set
                         updated_at = excluded.updated_at,
                         deleted_at = null`,
                      [
                        provisionalHighlightProjectItemId(
                          params.projectId,
                          item.highlightId,
                        ),
                        params.spaceId,
                        params.projectId,
                        item.highlightId,
                        effectiveIso,
                      ],
                    );
                    const observedCursor = enqueuedCursor ?? getSyncCursor();
                    writeProvisionalProjectItemCausalMeta(
                      params.spaceId,
                      params.projectId,
                      item.highlightId,
                      {
                        localSeq:
                          enqueuedCursor?.localSeq ??
                          nextLocalProjectMembershipSeq(),
                        minSyncXid: null,
                        minSyncSeq: null,
                        observedCursorXid: observedCursor.xid,
                        observedCursorSeq: observedCursor.seq,
                        acknowledged: true,
                      },
                    );
                  }
                }
              }
            }
          } else {
            for (const item of params.items) {
              switch (item.kind) {
                case "highlight": {
                  clearProvisionalOnRemove(
                    params.spaceId,
                    params.projectId,
                    item.highlightId,
                  );
                  if (isReplayed && enqueuedCursor !== null) {
                    driver.run(
                      `update project_items
                       set deleted_at = coalesce(deleted_at, ?)
                       where space_id = ?
                         and project_id = ?
                         and highlight_id = ?
                         and deleted_at is null
                         and (sync_xid < ? or (sync_xid = ? and sync_seq <= ?))`,
                      [
                        effectiveIso,
                        params.spaceId,
                        params.projectId,
                        item.highlightId,
                        enqueuedCursor.xid,
                        enqueuedCursor.xid,
                        enqueuedCursor.seq,
                      ],
                    );
                  } else if (isReplayed) {
                    driver.run(
                      `update project_items
                       set deleted_at = coalesce(deleted_at, ?)
                       where space_id = ?
                         and project_id = ?
                         and highlight_id = ?
                         and deleted_at is null
                         and updated_at <= ?`,
                      [
                        effectiveIso,
                        params.spaceId,
                        params.projectId,
                        item.highlightId,
                        effectiveIso,
                      ],
                    );
                  } else {
                    driver.run(
                      `update project_items
                       set deleted_at = coalesce(deleted_at, ?)
                       where space_id = ?
                         and project_id = ?
                         and highlight_id = ?
                         and deleted_at is null`,
                      [
                        effectiveIso,
                        params.spaceId,
                        params.projectId,
                        item.highlightId,
                      ],
                    );
                  }
                  break;
                }
                case "document": {
                  if (isReplayed && enqueuedCursor !== null) {
                    driver.run(
                      `update project_items
                       set deleted_at = coalesce(deleted_at, ?)
                       where space_id = ?
                         and project_id = ?
                         and document_id = ?
                         and deleted_at is null
                         and (sync_xid < ? or (sync_xid = ? and sync_seq <= ?))`,
                      [
                        effectiveIso,
                        params.spaceId,
                        params.projectId,
                        item.documentId,
                        enqueuedCursor.xid,
                        enqueuedCursor.xid,
                        enqueuedCursor.seq,
                      ],
                    );
                  } else if (isReplayed) {
                    driver.run(
                      `update project_items
                       set deleted_at = coalesce(deleted_at, ?)
                       where space_id = ?
                         and project_id = ?
                         and document_id = ?
                         and deleted_at is null
                         and updated_at <= ?`,
                      [
                        effectiveIso,
                        params.spaceId,
                        params.projectId,
                        item.documentId,
                        effectiveIso,
                      ],
                    );
                  } else {
                    driver.run(
                      `update project_items
                       set deleted_at = coalesce(deleted_at, ?)
                       where space_id = ?
                         and project_id = ?
                         and document_id = ?
                         and deleted_at is null`,
                      [
                        effectiveIso,
                        params.spaceId,
                        params.projectId,
                        item.documentId,
                      ],
                    );
                  }
                  break;
                }
                case "note": {
                  if (isReplayed && enqueuedCursor !== null) {
                    driver.run(
                      `update project_items
                       set deleted_at = coalesce(deleted_at, ?)
                       where space_id = ?
                         and project_id = ?
                         and note_id = ?
                         and deleted_at is null
                         and (sync_xid < ? or (sync_xid = ? and sync_seq <= ?))`,
                      [
                        effectiveIso,
                        params.spaceId,
                        params.projectId,
                        item.noteId,
                        enqueuedCursor.xid,
                        enqueuedCursor.xid,
                        enqueuedCursor.seq,
                      ],
                    );
                  } else if (isReplayed) {
                    driver.run(
                      `update project_items
                       set deleted_at = coalesce(deleted_at, ?)
                       where space_id = ?
                         and project_id = ?
                         and note_id = ?
                         and deleted_at is null
                         and updated_at <= ?`,
                      [
                        effectiveIso,
                        params.spaceId,
                        params.projectId,
                        item.noteId,
                        effectiveIso,
                      ],
                    );
                  } else {
                    driver.run(
                      `update project_items
                       set deleted_at = coalesce(deleted_at, ?)
                       where space_id = ?
                         and project_id = ?
                         and note_id = ?
                         and deleted_at is null`,
                      [
                        effectiveIso,
                        params.spaceId,
                        params.projectId,
                        item.noteId,
                      ],
                    );
                  }
                  break;
                }
                default: {
                  const exhaustive: never = item;
                  return exhaustive;
                }
              }
            }
          }
        }
        driver.run("delete from sync_outbox where id = ?", [params.outboxId]);
      });
    },
    upsertStandaloneHighlight(params) {
      if (params.id.trim().length === 0 || storeClosed) {
        return false;
      }
      const prior = pendingStandaloneHighlights.get(params.id);
      const matchingPrior =
        prior !== undefined && prior.spaceId === params.spaceId
          ? prior
          : undefined;
      const winningHighlight =
        matchingPrior !== undefined &&
        !shouldIncomingHighlightReplacePrior(matchingPrior, params)
          ? matchingPrior
          : params;
      const nextAttachment = buildProvisionalProjectAttachment(params);
      const entry: PendingStandaloneHighlightEntry = {
        ...winningHighlight,
        updatedAt: normalizeComparableIso(winningHighlight.updatedAt),
        requireActiveSpaceMatch:
          winningHighlight.requireActiveSpaceMatch === true ||
          params.requireActiveSpaceMatch === true,
        provisionalProjects: mergeProvisionalProjects(
          matchingPrior?.provisionalProjects,
          nextAttachment,
        ),
      };
      try {
        const applied = driver.transaction(() =>
          upsertStandaloneHighlightInTx(entry),
        );
        pendingStandaloneHighlights.delete(params.id);
        if (pendingStandaloneHighlights.size === 0) {
          clearPendingStandaloneFlushTimer();
        }
        return applied;
      } catch (error) {
        if (isTransientBusyError(error)) {
          const prunedProjects = new Map<
            string,
            ProvisionalProjectAttachment
          >();
          let overridesRow = false;
          try {
            overridesRow = isPendingStandaloneHighlightEligible(entry);
            if (isPendingStandaloneHighlightLiveOrAbsent(entry)) {
              for (const [projectId, attachment] of entry.provisionalProjects) {
                if (
                  isProjectEligibleForProvisionalHighlight(
                    entry.spaceId,
                    attachment,
                    entry.id,
                  )
                ) {
                  prunedProjects.set(projectId, attachment);
                }
              }
            }
          } catch {
            return false;
          }
          if (!overridesRow && prunedProjects.size === 0) {
            pendingStandaloneHighlights.delete(params.id);
            if (pendingStandaloneHighlights.size === 0) {
              clearPendingStandaloneFlushTimer();
            }
            return false;
          }
          pendingStandaloneHighlights.set(params.id, {
            ...entry,
            provisionalProjects: prunedProjects,
          });
          schedulePendingStandaloneFlush();
          return true;
        }
        throw error;
      }
    },
    acknowledgeCreatedProjectOutboxItem(params) {
      driver.transaction(() => {
        driver.run(
          `insert into projects (
             id, space_id, name, description_markdown, status, learning_paused,
             sync_seq, sync_xid, updated_at, deleted_at
           ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, null)
           on conflict(id) do update set
             name = excluded.name,
             description_markdown = excluded.description_markdown,
             status = excluded.status,
             learning_paused = excluded.learning_paused,
             sync_seq = excluded.sync_seq,
             sync_xid = excluded.sync_xid,
             updated_at = excluded.updated_at,
             deleted_at = excluded.deleted_at
           where excluded.sync_xid > projects.sync_xid
              or (excluded.sync_xid = projects.sync_xid and excluded.sync_seq >= projects.sync_seq)`,
          [
            params.entityId,
            params.spaceId,
            params.name,
            params.descriptionMarkdown,
            params.status,
            params.learningPaused ? 1 : 0,
            params.syncSeq,
            params.syncXid,
            params.updatedAt,
          ],
        );
        if (params.spaceId.length > 0 && params.outboxId.length > 0) {
          writeMeta(
            `created_project_alias:${params.spaceId}:${params.outboxId}`,
            params.entityId,
          );
          if (
            params.clientOpId !== undefined &&
            params.clientOpId.length > 0 &&
            params.clientOpId !== params.outboxId
          ) {
            writeMeta(
              `created_project_alias:${params.spaceId}:${params.clientOpId}`,
              params.entityId,
            );
          }
        }
        driver.run("delete from sync_outbox where id = ?", [params.outboxId]);
      });
    },
    acknowledgeLearningEnrolmentOutboxItem(params) {
      return driver.transaction(() => {
        const existing = learningRevision(
          params.spaceId,
          params.highlightId,
          params.noteId,
        );
        const preUpdateLocalSyncSeq = existing?.sync_seq ?? null;
        if (
          (params.enrolmentId === null &&
            existing !== null &&
            existing.id !== params.entityId) ||
          (typeof params.enrolmentId === "string" &&
            (existing?.id !== params.enrolmentId ||
              (params.entityId !== undefined &&
                params.entityId !== params.enrolmentId))) ||
          (existing !== null &&
            existing.sync_seq > 0 &&
            params.entityId !== undefined &&
            existing.id !== params.entityId &&
            (params.syncSeq === 0 || params.baseSyncSeq !== undefined))
        ) {
          driver.run("delete from sync_outbox where id=? and space_id=?", [
            params.outboxId,
            params.spaceId,
          ]);
          return null;
        }
        const hasRevision = params.syncXid > 0 || params.syncSeq > 0;
        const resolvedId = params.entityId ?? existing?.id ?? params.outboxId;

        if (existing !== null) {
          const isNewerOrEqual =
            !hasRevision ||
            params.syncXid > existing.sync_xid ||
            (params.syncXid === existing.sync_xid &&
              params.syncSeq >= existing.sync_seq);
          if (isNewerOrEqual) {
            if (existing.id !== resolvedId && params.entityId !== undefined) {
              driver.run("delete from learning_enrolments where id = ?", [
                existing.id,
              ]);
              driver.run(
                `insert into learning_enrolments (
                   id, space_id, highlight_id, note_id, status, enrolled_at,
                   sync_seq, sync_xid, updated_at, deleted_at
                 ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, null)
                 on conflict(id) do update set
                   status = excluded.status,
                   enrolled_at = excluded.enrolled_at,
                   sync_seq = excluded.sync_seq,
                   sync_xid = excluded.sync_xid,
                   updated_at = excluded.updated_at,
                   deleted_at = null`,
                [
                  resolvedId,
                  params.spaceId,
                  params.highlightId,
                  params.noteId,
                  params.status,
                  params.enrolledAt,
                  hasRevision ? params.syncSeq : existing.sync_seq,
                  hasRevision ? params.syncXid : existing.sync_xid,
                  params.updatedAt,
                ],
              );
            } else {
              driver.run(
                `update learning_enrolments
                 set status = ?,
                     enrolled_at = ?,
                     sync_seq = ?,
                     sync_xid = ?,
                     updated_at = ?,
                     deleted_at = null
                 where id = ?`,
                [
                  params.status,
                  params.enrolledAt,
                  hasRevision ? params.syncSeq : existing.sync_seq,
                  hasRevision ? params.syncXid : existing.sync_xid,
                  params.updatedAt,
                  existing.id,
                ],
              );
            }
          }
        } else {
          driver.run(
            `insert into learning_enrolments (
               id, space_id, highlight_id, note_id, status, enrolled_at,
               sync_seq, sync_xid, updated_at, deleted_at
             ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, null)
             on conflict(id) do update set
               highlight_id = excluded.highlight_id,
               note_id = excluded.note_id,
               status = excluded.status,
               enrolled_at = excluded.enrolled_at,
               sync_seq = excluded.sync_seq,
               sync_xid = excluded.sync_xid,
               updated_at = excluded.updated_at,
               deleted_at = null
             where excluded.sync_xid > learning_enrolments.sync_xid
                or (excluded.sync_xid = learning_enrolments.sync_xid and excluded.sync_seq >= learning_enrolments.sync_seq)`,
            [
              resolvedId,
              params.spaceId,
              params.highlightId,
              params.noteId,
              params.status,
              params.enrolledAt,
              params.syncSeq,
              params.syncXid,
              params.updatedAt,
            ],
          );
        }
        driver.run("delete from sync_outbox where id = ?", [params.outboxId]);
        const entityKey =
          params.highlightId !== null
            ? `learning_enrolment:highlight:${params.highlightId}`
            : params.noteId !== null
              ? `learning_enrolment:note:${params.noteId}`
              : null;
        if (entityKey === null) {
          return null;
        }
        return recordAcknowledgedEntityRevisionInTx({
          entityKey,
          spaceId: params.spaceId,
          acknowledgedAtIso: params.acknowledgedAtIso ?? params.updatedAt,
          baseSyncSeq: params.baseSyncSeq,
          baseUpdatedAt: params.baseUpdatedAt,
          nextSyncSeq: hasRevision ? params.syncSeq : undefined,
          nextUpdatedAt:
            params.hasServerUpdatedAt !== false ? params.updatedAt : undefined,
          preUpdateLocalSyncSeq,
        });
      });
    },
    acknowledgeBulkPauseEnrolmentsOutboxItem(params) {
      driver.transaction(() => {
        for (const enrolmentId of params.enrolmentIds) {
          driver.run(
            `update learning_enrolments
             set status = ?, updated_at = ?
             where id = ? and deleted_at is null`,
            [params.status, params.updatedAt, enrolmentId],
          );
        }
        driver.run("delete from sync_outbox where id = ?", [params.outboxId]);
      });
    },
    listAcknowledgedEntityRevisions,
    clearAcknowledgedEntityRevision,
    countPendingOutbox(spaceId) {
      const rows =
        spaceId !== undefined
          ? driver.all(
              "select count(*) as count from sync_outbox where space_id = ?",
              [spaceId],
            )
          : driver.all("select count(*) as count from sync_outbox");
      const first = rows[0];
      if (first === undefined) return 0;
      return CountRowSchema.parse(first).count;
    },
    getReaderPreferences() {
      const rows = driver.all(
        "select value from sync_meta where key = ? limit 1",
        [READER_PREFERENCES_META_KEY],
      );
      const first = rows[0];
      if (first === undefined) return null;
      const raw = MetaRowSchema.parse(first).value;
      try {
        const parsedJson: unknown = JSON.parse(raw);
        const parsed = LocalReaderPreferencesSchema.safeParse(parsedJson);
        return parsed.success ? parsed.data : null;
      } catch {
        return null;
      }
    },
    setReaderPreferences(preferences) {
      const validated = LocalReaderPreferencesSchema.parse(preferences);
      driver.transaction(() => {
        writeMeta(READER_PREFERENCES_META_KEY, JSON.stringify(validated));
      });
      return validated;
    },
    clearReaderPreferences() {
      driver.transaction(() => {
        driver.run("delete from sync_meta where key = ?", [
          READER_PREFERENCES_META_KEY,
        ]);
      });
    },
    wipe() {
      driver.transaction(() => {
        assertNotMediaSweepLocked();
        wipeTablesInTx();
      });
      finalizeWipeMemoryState();
    },
    getStats,
    isClosed() {
      return storeClosed;
    },
    onClose(listener) {
      if (storeClosed) {
        try {
          listener();
        } catch {}
        return () => {};
      }
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
    close() {
      closeStoreNow();
    },
  };

  function wipeTablesInTx(): void {
    driver.run("delete from library_search_fts");
    driver.run("delete from pinned_offline_documents");
    driver.run("delete from documents");
    driver.run("delete from document_snapshots");
    driver.run("delete from evicted_snapshots");
    driver.run("delete from document_media_cache");
    driver.run("delete from pending_media_deletes");
    driver.run("delete from media_path_commits");
    driver.run("delete from media_write_leases");
    driver.run("delete from highlights");
    driver.run("delete from recall_cards");
    driver.run("delete from notes");
    driver.run("delete from knowledge_links");
    driver.run("delete from projects");
    driver.run("delete from project_items");
    driver.run("delete from capture_events");
    driver.run("delete from learning_enrolments");
    driver.run("delete from review_events");
    driver.run("delete from sync_meta");
    driver.run("delete from sync_outbox");
    driver.run("delete from removal_effects");
    driver.run("delete from acknowledged_reviews");
    driver.run("delete from acknowledged_entity_revisions");
  }

  function finalizeWipeMemoryState(): void {
    inFlightOutboxCounts.clear();
    pendingStandaloneHighlights.clear();
    clearPendingStandaloneFlushTimer();
    for (const leaseId of localLeaseSockets.keys()) {
      releaseLocalLeaseSocket(leaseId);
    }
    pinnedDocumentId = null;
  }

  function closeStoreNow(): void {
    if (storeClosed) {
      return;
    }
    try {
      flushPendingStandaloneHighlights();
    } catch {}
    pendingStandaloneHighlights.clear();
    clearPendingStandaloneFlushTimer();
    storeClosed = true;
    const listeners = [...closeListeners];
    closeListeners.clear();
    for (const listener of listeners) {
      try {
        listener();
      } catch {}
    }
    inFlightOutboxCounts.clear();
    for (const leaseId of localLeaseSockets.keys()) {
      releaseLocalLeaseSocket(leaseId);
    }
    driver.close();
  }
}
