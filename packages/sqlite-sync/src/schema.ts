import {
  ExposureSurfaceSchema,
  LearningEnrolmentStatusSchema,
  ReadingProgressUnitSchema,
  ReviewModeSchema,
  ReviewRatingSchema,
  SyncCaptureEventSchema,
} from "@almetia/schemas";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import { removalSchema } from "./removals";

export { SyncCaptureEventSchema };

export const localDocuments = sqliteTable("documents", {
  id: text("id").primaryKey(),
  spaceId: text("space_id").notNull(),
  kind: text("kind").notNull(),
  title: text("title").notNull(),
  author: text("author"),
  canonicalUrl: text("canonical_url"),
  readingStatus: text("reading_status").notNull(),
  brainStatus: text("brain_status").notNull(),
  fetchStatus: text("fetch_status").notNull(),
  readingProgress: real("reading_progress").notNull().default(0),
  readingProgressUnit: text("reading_progress_unit")
    .notNull()
    .default("scroll"),
  syncSeq: integer("sync_seq").notNull(),
  syncXid: integer("sync_xid").notNull().default(0),
  updatedAt: text("updated_at").notNull(),
  deletedAt: text("deleted_at"),
});

export const localSnapshots = sqliteTable("document_snapshots", {
  id: text("id").primaryKey(),
  spaceId: text("space_id").notNull(),
  documentId: text("document_id").notNull(),
  markdownContent: text("markdown_content").notNull(),
  extractedWith: text("extracted_with").notNull(),
  contentHash: text("content_hash").notNull(),
  byteSize: integer("byte_size").notNull().default(0),
  lastAccessedAt: text("last_accessed_at").notNull().default(""),
  syncSeq: integer("sync_seq").notNull(),
  syncXid: integer("sync_xid").notNull().default(0),
  capturedAt: text("captured_at").notNull(),
  deletedAt: text("deleted_at"),
});

export const localEvictedSnapshots = sqliteTable("evicted_snapshots", {
  documentId: text("document_id").primaryKey(),
  spaceId: text("space_id").notNull().default(""),
  snapshotId: text("snapshot_id"),
  evictedAt: text("evicted_at").notNull(),
});

export const localPinnedOfflineDocuments = sqliteTable(
  "pinned_offline_documents",
  {
    documentId: text("document_id").primaryKey(),
    spaceId: text("space_id").notNull(),
    pinnedAt: text("pinned_at").notNull(),
  },
);

const storageRoots = ["cache", "document"] as const;
export const MediaStorageRootSchema = z.enum(storageRoots);
export type MediaStorageRoot = z.infer<typeof MediaStorageRootSchema>;

export const localDocumentMedia = sqliteTable("document_media_cache", {
  documentId: text("document_id").notNull(),
  mediaId: text("media_id").notNull(),
  spaceId: text("space_id").notNull().default(""),
  localPath: text("local_path"),
  storageRoot: text("storage_root", { enum: storageRoots })
    .notNull()
    .default("cache"),
  mimeType: text("mime_type").notNull(),
  byteSize: integer("byte_size").notNull().default(0),
  width: integer("width"),
  height: integer("height"),
  evictedAt: text("evicted_at"),
  lastAccessedAt: text("last_accessed_at").notNull().default(""),
  revision: integer("revision").notNull().default(0),
});

export const localPendingMediaDeletes = sqliteTable("pending_media_deletes", {
  localPath: text("local_path").primaryKey(),
  queuedAt: text("queued_at").notNull(),
  entrySeq: integer("entry_seq").notNull().default(0),
  spaceId: text("space_id"),
  documentId: text("document_id"),
  mediaId: text("media_id"),
  storageRoot: text("storage_root"),
  mimeType: text("mime_type"),
  byteSize: integer("byte_size"),
  width: integer("width"),
  height: integer("height"),
});

export const localMediaPathCommits = sqliteTable("media_path_commits", {
  localPath: text("local_path").primaryKey(),
  commitSeq: integer("commit_seq").notNull().default(0),
});

export const localMediaWriteLeases = sqliteTable("media_write_leases", {
  leaseId: text("lease_id").primaryKey(),
  localPath: text("local_path").notNull(),
  ownerPid: integer("owner_pid"),
  ownerInstanceId: text("owner_instance_id").notNull().default(""),
  acquiredAt: text("acquired_at").notNull(),
  livenessSocket: text("liveness_socket"),
});

export const LocalPendingMediaDeleteRowSchema = z.object({
  local_path: z.string().min(1),
  queued_at: z.string(),
  entry_seq: z.number().int().nonnegative().default(0),
  space_id: z.string().nullable().optional().default(null),
  document_id: z.string().nullable().optional().default(null),
  media_id: z.string().nullable().optional().default(null),
  storage_root: MediaStorageRootSchema.nullable().optional().default(null),
  mime_type: z.string().nullable().optional().default(null),
  byte_size: z.number().int().nonnegative().nullable().optional().default(null),
  width: z.number().int().positive().nullable().optional().default(null),
  height: z.number().int().positive().nullable().optional().default(null),
});

export type LocalPendingMediaDeleteRow = z.infer<
  typeof LocalPendingMediaDeleteRowSchema
>;

export const UpsertDocumentMediaCacheInputSchema = z.object({
  documentId: z.string().min(1),
  mediaId: z.string().min(1),
  spaceId: z.string().min(1),
  localPath: z.string().min(1),
  storageRoot: MediaStorageRootSchema.optional(),
  mimeType: z.string().min(1),
  byteSize: z.number().int().nonnegative(),
  width: z.number().int().positive().nullable().optional(),
  height: z.number().int().positive().nullable().optional(),
});
export type UpsertDocumentMediaCacheInput = z.infer<
  typeof UpsertDocumentMediaCacheInputSchema
>;

export const UpdateDocumentMediaPathInputSchema =
  UpsertDocumentMediaCacheInputSchema.pick({
    documentId: true,
    mediaId: true,
    localPath: true,
  }).extend({
    storageRoot: MediaStorageRootSchema,
    byteSize: UpsertDocumentMediaCacheInputSchema.shape.byteSize.optional(),
    expectedLocalPath: z.string().min(1).optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
    expectedStorageRoot: MediaStorageRootSchema.optional(),
    allowDowngrade: z.boolean().optional(),
    nowIso: z.string().optional(),
  });
export type UpdateDocumentMediaPathInput = z.infer<
  typeof UpdateDocumentMediaPathInputSchema
>;

export const LocalDocumentMediaRowSchema = z.object({
  document_id: z.string(),
  media_id: z.string(),
  space_id: z.string(),
  local_path: z.string().nullable(),
  storage_root: MediaStorageRootSchema,
  mime_type: z.string(),
  byte_size: z.number().int().nonnegative(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  evicted_at: z.string().nullable(),
  last_accessed_at: z.string(),
  revision: z.number().int().nonnegative().default(0),
});
export type LocalDocumentMediaRow = z.infer<typeof LocalDocumentMediaRowSchema>;

export const localHighlights = sqliteTable("highlights", {
  id: text("id").primaryKey(),
  spaceId: text("space_id").notNull(),
  documentId: text("document_id"),
  text: text("text").notNull(),
  note: text("note"),
  color: text("color"),
  locationStart: text("location_start"),
  provenance: text("provenance"),
  attributedTo: text("attributed_to"),
  attributedWork: text("attributed_work"),
  attributedUrl: text("attributed_url"),
  attributedLocator: text("attributed_locator"),
  convertedFromDocumentId: text("converted_from_document_id"),
  anchorJson: text("anchor_json"),
  contentHash: text("content_hash").notNull(),
  syncSeq: integer("sync_seq").notNull(),
  syncXid: integer("sync_xid").notNull().default(0),
  updatedAt: text("updated_at").notNull(),
  deletedAt: text("deleted_at"),
});

export const localRecallCards = sqliteTable("recall_cards", {
  id: text("id").primaryKey(),
  spaceId: text("space_id").notNull(),
  highlightId: text("highlight_id"),
  noteId: text("note_id"),
  mode: text("mode").notNull(),
  front: text("front").notNull(),
  back: text("back"),
  dueAt: text("due_at").notNull(),
  stability: real("stability").notNull().default(0),
  difficulty: real("difficulty").notNull().default(0),
  elapsedDays: integer("elapsed_days").notNull().default(0),
  scheduledDays: integer("scheduled_days").notNull().default(0),
  reps: integer("reps").notNull().default(0),
  lapses: integer("lapses").notNull().default(0),
  state: integer("state").notNull().default(0),
  lastReviewAt: text("last_review_at"),
  muted: integer("muted").notNull().default(0),
  syncSeq: integer("sync_seq").notNull(),
  syncXid: integer("sync_xid").notNull().default(0),
  createdAt: text("created_at").notNull().default(""),
  updatedAt: text("updated_at").notNull(),
  deletedAt: text("deleted_at"),
});

export const localNotes = sqliteTable("notes", {
  id: text("id").primaryKey(),
  spaceId: text("space_id").notNull(),
  title: text("title").notNull(),
  slug: text("slug").notNull(),
  bodyMarkdown: text("body_markdown").notNull(),
  syncSeq: integer("sync_seq").notNull(),
  syncXid: integer("sync_xid").notNull().default(0),
  updatedAt: text("updated_at").notNull(),
  deletedAt: text("deleted_at"),
});

export const localKnowledgeLinks = sqliteTable("knowledge_links", {
  id: text("id").primaryKey(),
  spaceId: text("space_id").notNull(),
  fromType: text("from_type").notNull(),
  fromId: text("from_id").notNull(),
  toType: text("to_type").notNull(),
  toId: text("to_id").notNull(),
  relation: text("relation").notNull(),
  syncSeq: integer("sync_seq").notNull(),
  syncXid: integer("sync_xid").notNull().default(0),
  createdAt: text("created_at").notNull(),
  deletedAt: text("deleted_at"),
});

export const localProjects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  spaceId: text("space_id").notNull(),
  name: text("name").notNull(),
  descriptionMarkdown: text("description_markdown").notNull().default(""),
  status: text("status").notNull().default("active"),
  learningPaused: integer("learning_paused").notNull().default(0),
  syncSeq: integer("sync_seq").notNull(),
  syncXid: integer("sync_xid").notNull().default(0),
  updatedAt: text("updated_at").notNull(),
  deletedAt: text("deleted_at"),
});

export const localProjectItems = sqliteTable("project_items", {
  id: text("id").primaryKey(),
  spaceId: text("space_id").notNull(),
  projectId: text("project_id").notNull(),
  documentId: text("document_id"),
  highlightId: text("highlight_id"),
  noteId: text("note_id"),
  syncSeq: integer("sync_seq").notNull(),
  syncXid: integer("sync_xid").notNull().default(0),
  updatedAt: text("updated_at").notNull(),
  deletedAt: text("deleted_at"),
});

export const localCaptureEvents = sqliteTable("capture_events", {
  id: text("id").primaryKey(),
  spaceId: text("space_id").notNull(),
  provider: text("provider").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  state: text("state").notNull(),
  destinationProjectId: text("destination_project_id"),
  fallbackToInbox: integer("fallback_to_inbox").notNull().default(1),
  resolvedToInbox: integer("resolved_to_inbox").notNull().default(0),
  resultDocumentId: text("result_document_id"),
  resultHighlightId: text("result_highlight_id"),
  resultNoteId: text("result_note_id"),
  errorCode: text("error_code"),
  errorMessage: text("error_message"),
  retryCount: integer("retry_count").notNull().default(0),
  payloadPurgedAt: text("payload_purged_at"),
  syncSeq: integer("sync_seq").notNull(),
  syncXid: integer("sync_xid").notNull().default(0),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  completedAt: text("completed_at"),
});

export const localLearningEnrolments = sqliteTable("learning_enrolments", {
  id: text("id").primaryKey(),
  spaceId: text("space_id").notNull(),
  highlightId: text("highlight_id"),
  noteId: text("note_id"),
  status: text("status").notNull().default("active"),
  enrolledAt: text("enrolled_at").notNull(),
  syncSeq: integer("sync_seq").notNull(),
  syncXid: integer("sync_xid").notNull().default(0),
  updatedAt: text("updated_at").notNull(),
  deletedAt: text("deleted_at"),
});

export const localReviewEvents = sqliteTable("review_events", {
  id: text("id").primaryKey(),
  spaceId: text("space_id").notNull(),
  clientEventId: text("client_event_id").notNull(),
  mode: text("mode").notNull(),
  highlightId: text("highlight_id"),
  noteId: text("note_id"),
  cardId: text("card_id"),
  rating: integer("rating"),
  surface: text("surface"),
  reviewedAt: text("reviewed_at").notNull(),
  clientReviewedAt: text("client_reviewed_at"),
  receivedAt: text("received_at").notNull(),
  durationMs: integer("duration_ms"),
  syncSeq: integer("sync_seq").notNull(),
  syncXid: integer("sync_xid").notNull().default(0),
  createdAt: text("created_at").notNull(),
});

export const syncMeta = sqliteTable("sync_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

export const localSyncOutbox = sqliteTable("sync_outbox", {
  id: text("id").primaryKey(),
  clientOpId: text("client_op_id"),
  spaceId: text("space_id").notNull().default(""),
  legacyUnowned: integer("legacy_unowned").notNull().default(0),
  kind: text("kind").notNull(),
  payloadJson: text("payload_json").notNull(),
  status: text("status").notNull().default("queued"),
  errorReason: text("error_reason"),
  attemptCount: integer("attempt_count").notNull().default(0),
  dispatched: integer("dispatched").notNull().default(0),
  supersedesOpId: text("supersedes_op_id"),
  dependsOnOpId: text("depends_on_op_id"),
  pendingHighlightId: text("pending_highlight_id"),
  awaitingRevision: integer("awaiting_revision").notNull().default(0),
  nextAttemptAt: text("next_attempt_at"),
  createdAt: text("created_at").notNull(),
});

export const localAcknowledgedReviews = sqliteTable("acknowledged_reviews", {
  cardId: text("card_id").primaryKey(),
  spaceId: text("space_id").notNull().default(""),
  baseSyncXid: integer("base_sync_xid").notNull().default(0),
  baseSyncSeq: integer("base_sync_seq").notNull().default(0),
  reviewedSyncXid: integer("reviewed_sync_xid"),
  reviewedSyncSeq: integer("reviewed_sync_seq"),
  acknowledgedAt: text("acknowledged_at").notNull(),
});

export const localAcknowledgedEntityRevisions = sqliteTable(
  "acknowledged_entity_revisions",
  {
    entityKey: text("entity_key").primaryKey(),
    spaceId: text("space_id").notNull().default(""),
    knownBaseSeqsJson: text("known_base_seqs_json").notNull().default("[]"),
    knownBaseUpdatedAtsJson: text("known_base_updated_ats_json")
      .notNull()
      .default("[]"),
    latestSyncSeq: integer("latest_sync_seq"),
    latestUpdatedAt: text("latest_updated_at"),
    acknowledgedAt: text("acknowledged_at").notNull(),
  },
);

export const SyncCursorSchema = z.object({
  xid: z.number().int().nonnegative(),
  seq: z.number().int().nonnegative(),
});
export type SyncCursor = z.infer<typeof SyncCursorSchema>;

export const OutboxStatusSchema = z.enum(["queued", "failed"]);
export type OutboxStatus = z.infer<typeof OutboxStatusSchema>;

export const DocumentDownloadStateSchema = z.enum([
  "downloaded",
  "evicted",
  "not_downloaded",
]);
export type DocumentDownloadState = z.infer<typeof DocumentDownloadStateSchema>;

export const SyncDocumentSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  kind: z.string(),
  title: z.string(),
  author: z.string().nullable(),
  canonicalUrl: z.string().nullable(),
  readingStatus: z.string(),
  brainStatus: z.string(),
  fetchStatus: z.string(),
  readingProgress: z.number(),
  readingProgressUnit: ReadingProgressUnitSchema.optional().default("scroll"),
  syncSeq: z.number().int().nonnegative(),
  syncXid: z.number().int().nonnegative().default(0),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
});

export const SyncSnapshotSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  documentId: z.string(),
  markdownContent: z.string(),
  extractedWith: z.string(),
  contentHash: z.string(),
  syncSeq: z.number().int().nonnegative(),
  syncXid: z.number().int().nonnegative().default(0),
  capturedAt: z.string(),
  deletedAt: z.string().nullable(),
});

export const SyncHighlightSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  documentId: z.string().nullable(),
  text: z.string(),
  note: z.string().nullable(),
  color: z.string().nullable(),
  locationStart: z.string().nullable(),
  provenance: z.string().nullable().default(null),
  attributedTo: z.string().nullable().default(null),
  attributedWork: z.string().nullable().default(null),
  attributedUrl: z.string().nullable().default(null),
  attributedLocator: z.string().nullable().default(null),
  convertedFromDocumentId: z.string().nullable().default(null),
  anchor: z.record(z.string(), z.unknown()).nullable().default(null),
  contentHash: z.string(),
  syncSeq: z.number().int().nonnegative(),
  syncXid: z.number().int().nonnegative().default(0),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
});

export const SyncRecallCardSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  highlightId: z.string().nullable(),
  noteId: z.string().nullable().default(null),
  mode: z.string(),
  front: z.string(),
  back: z.string().nullable(),
  dueAt: z.string(),
  stability: z.number().default(0),
  difficulty: z.number().default(0),
  elapsedDays: z.number().int().nonnegative().default(0),
  scheduledDays: z.number().int().nonnegative().default(0),
  reps: z.number().int().nonnegative(),
  lapses: z.number().int().nonnegative().default(0),
  state: z.number().int().min(0).max(3).default(0),
  lastReviewAt: z.string().nullable().default(null),
  muted: z.boolean(),
  syncSeq: z.number().int().nonnegative(),
  syncXid: z.number().int().nonnegative().default(0),
  createdAt: z.string().default(""),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
});

export const SyncNoteSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  title: z.string(),
  slug: z.string(),
  bodyMarkdown: z.string(),
  syncSeq: z.number().int().nonnegative(),
  syncXid: z.number().int().nonnegative().default(0),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
});

export const SyncKnowledgeLinkSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  fromType: z.string(),
  fromId: z.string(),
  toType: z.string(),
  toId: z.string(),
  relation: z.string(),
  syncSeq: z.number().int().nonnegative(),
  syncXid: z.number().int().nonnegative().default(0),
  createdAt: z.string(),
  deletedAt: z.string().nullable(),
});

export const SyncProjectSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  name: z.string(),
  descriptionMarkdown: z.string(),
  status: z.string(),
  learningPaused: z.boolean().default(false),
  syncSeq: z.number().int().nonnegative(),
  syncXid: z.number().int().nonnegative().default(0),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
});

export const SyncProjectItemSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  projectId: z.string(),
  documentId: z.string().nullable(),
  highlightId: z.string().nullable(),
  noteId: z.string().nullable(),
  syncSeq: z.number().int().nonnegative(),
  syncXid: z.number().int().nonnegative().default(0),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
});

export const SyncLearningEnrolmentSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  highlightId: z.string().nullable(),
  noteId: z.string().nullable(),
  status: LearningEnrolmentStatusSchema,
  enrolledAt: z.string(),
  syncSeq: z.number().int().nonnegative(),
  syncXid: z.number().int().nonnegative().default(0),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
});

export const SyncReviewEventSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  clientEventId: z.string(),
  mode: ReviewModeSchema,
  highlightId: z.string().nullable(),
  noteId: z.string().nullable(),
  cardId: z.string().nullable(),
  rating: ReviewRatingSchema.nullable(),
  surface: ExposureSurfaceSchema.nullable(),
  reviewedAt: z.string(),
  clientReviewedAt: z.string().nullable(),
  receivedAt: z.string(),
  durationMs: z.number().int().nonnegative().nullable(),
  syncSeq: z.number().int().nonnegative(),
  syncXid: z.number().int().nonnegative().default(0),
  createdAt: z.string(),
});

export const SyncDeltaPayloadSchema = z.object({
  cursorSeq: z.number().int().nonnegative(),
  cursorXid: z.number().int().nonnegative().default(0),
  nextCursor: SyncCursorSchema.optional(),
  hasMore: z.boolean(),
  documents: z.array(SyncDocumentSchema),
  snapshots: z.array(SyncSnapshotSchema),
  highlights: z.array(SyncHighlightSchema),
  recallCards: z.array(SyncRecallCardSchema),
  notes: z.array(SyncNoteSchema),
  knowledgeLinks: z.array(SyncKnowledgeLinkSchema).default([]),
  projects: z.array(SyncProjectSchema).default([]),
  projectItems: z.array(SyncProjectItemSchema).default([]),
  captureEvents: z.array(SyncCaptureEventSchema).default([]),
  learningEnrolments: z.array(SyncLearningEnrolmentSchema).default([]),
  reviewEvents: z.array(SyncReviewEventSchema).default([]),
});
export type SyncDeltaPayload = z.input<typeof SyncDeltaPayloadSchema>;
export type ParsedSyncDeltaPayload = z.infer<typeof SyncDeltaPayloadSchema>;

export const LOCAL_SQLITE_TABLES_DDL = `
create virtual table if not exists library_search_fts using fts5(
  kind unindexed, id unindexed, space_id unindexed, document_id unindexed,
  search_text, tokenize = "unicode61 tokenchars '%_'"
);

create table if not exists documents (
  id text primary key,
  space_id text not null,
  kind text not null,
  title text not null,
  author text,
  canonical_url text,
  reading_status text not null,
  brain_status text not null,
  fetch_status text not null,
  reading_progress real not null default 0,
  reading_progress_unit text not null default 'scroll',
  sync_seq integer not null,
  sync_xid integer not null default 0,
  updated_at text not null,
  deleted_at text
);

create table if not exists document_snapshots (
  id text primary key,
  space_id text not null,
  document_id text not null,
  markdown_content text not null,
  extracted_with text not null,
  content_hash text not null,
  byte_size integer not null default 0,
  last_accessed_at text not null default '',
  sync_seq integer not null,
  sync_xid integer not null default 0,
  captured_at text not null,
  deleted_at text
);

create table if not exists evicted_snapshots (
  document_id text primary key,
  space_id text not null default '',
  snapshot_id text,
  evicted_at text not null
);

create table if not exists pinned_offline_documents (
  document_id text primary key,
  space_id text not null,
  pinned_at text not null
);

create table if not exists document_media_cache (
  document_id text not null,
  media_id text not null,
  space_id text not null default '',
  local_path text,
  storage_root text not null default 'cache' check(storage_root in ('cache','document')),
  mime_type text not null,
  byte_size integer not null default 0,
  width integer,
  height integer,
  evicted_at text,
  last_accessed_at text not null default '',
  revision integer not null default 0,
  primary key (document_id, media_id)
);

create index if not exists idx_document_media_cache_path
  on document_media_cache (local_path) where evicted_at is null;

create index if not exists idx_document_media_cache_media_id
  on document_media_cache (media_id);

create table if not exists pending_media_deletes (
  local_path text primary key,
  queued_at text not null,
  entry_seq integer not null default 0,
  space_id text,
  document_id text,
  media_id text,
  storage_root text,
  mime_type text,
  byte_size integer,
  width integer,
  height integer
);

create table if not exists media_path_commits (
  local_path text primary key,
  commit_seq integer not null default 0
);

create table if not exists media_write_leases (
  lease_id text primary key,
  local_path text not null,
  owner_pid integer,
  owner_instance_id text not null default '',
  acquired_at text not null,
  liveness_socket text
);

create index if not exists idx_media_write_leases_path
  on media_write_leases (local_path);

create table if not exists highlights (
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

create table if not exists recall_cards (
  id text primary key,
  space_id text not null,
  highlight_id text,
  note_id text,
  mode text not null,
  front text not null,
  back text,
  due_at text not null,
  stability real not null default 0,
  difficulty real not null default 0,
  elapsed_days integer not null default 0,
  scheduled_days integer not null default 0,
  reps integer not null default 0,
  lapses integer not null default 0,
  state integer not null default 0,
  last_review_at text,
  muted integer not null default 0,
  sync_seq integer not null,
  sync_xid integer not null default 0,
  created_at text not null default '',
  updated_at text not null,
  deleted_at text
);

create table if not exists notes (
  id text primary key,
  space_id text not null,
  title text not null,
  slug text not null,
  body_markdown text not null,
  sync_seq integer not null,
  sync_xid integer not null default 0,
  updated_at text not null,
  deleted_at text
);

create table if not exists knowledge_links (
  id text primary key,
  space_id text not null,
  from_type text not null,
  from_id text not null,
  to_type text not null,
  to_id text not null,
  relation text not null,
  sync_seq integer not null,
  sync_xid integer not null default 0,
  created_at text not null,
  deleted_at text
);

create table if not exists projects (
  id text primary key,
  space_id text not null,
  name text not null,
  description_markdown text not null default '',
  status text not null default 'active',
  learning_paused integer not null default 0,
  sync_seq integer not null,
  sync_xid integer not null default 0,
  updated_at text not null,
  deleted_at text
);

create table if not exists project_items (
  id text primary key,
  space_id text not null,
  project_id text not null,
  document_id text,
  highlight_id text,
  note_id text,
  sync_seq integer not null,
  sync_xid integer not null default 0,
  updated_at text not null,
  deleted_at text
);

create table if not exists capture_events (
  id text primary key,
  space_id text not null,
  provider text not null,
  idempotency_key text not null,
  state text not null,
  destination_project_id text,
  fallback_to_inbox integer not null default 1,
  resolved_to_inbox integer not null default 0,
  result_document_id text,
  result_highlight_id text,
  result_note_id text,
  error_code text,
  error_message text,
  retry_count integer not null default 0,
  payload_purged_at text,
  sync_seq integer not null,
  sync_xid integer not null default 0,
  created_at text not null,
  updated_at text not null,
  completed_at text
);

create table if not exists learning_enrolments (
  id text primary key,
  space_id text not null,
  highlight_id text,
  note_id text,
  status text not null default 'active',
  enrolled_at text not null,
  sync_seq integer not null,
  sync_xid integer not null default 0,
  updated_at text not null,
  deleted_at text
);

create table if not exists review_events (
  id text primary key,
  space_id text not null,
  client_event_id text not null,
  mode text not null,
  highlight_id text,
  note_id text,
  card_id text,
  rating integer,
  surface text,
  reviewed_at text not null,
  client_reviewed_at text,
  received_at text not null,
  duration_ms integer,
  sync_seq integer not null,
  sync_xid integer not null default 0,
  created_at text not null
);

create table if not exists sync_meta (
  key text primary key,
  value text not null
);

create table if not exists sync_outbox (
  id text primary key,
  client_op_id text,
  space_id text not null default '',
  legacy_unowned integer not null default 0,
  kind text not null,
  payload_json text not null,
  status text not null default 'queued',
  error_reason text,
  attempt_count integer not null default 0,
  dispatched integer not null default 0,
  supersedes_op_id text,
  depends_on_op_id text,
  pending_highlight_id text,
  awaiting_revision integer not null default 0,
  next_attempt_at text,
  created_at text not null
);

create table if not exists acknowledged_reviews (
  card_id text primary key,
  space_id text not null default '',
  base_sync_xid integer not null default 0,
  base_sync_seq integer not null default 0,
  reviewed_sync_xid integer,
  reviewed_sync_seq integer,
  acknowledged_at text not null
);

create table if not exists acknowledged_entity_revisions (
  entity_key text primary key,
  space_id text not null default '',
  known_base_seqs_json text not null default '[]',
  known_base_updated_ats_json text not null default '[]',
  latest_sync_seq integer,
  latest_updated_at text,
  acknowledged_at text not null
);
`;

export const LOCAL_SQLITE_INDEXES_DDL = `
create index if not exists documents_space_seq_idx on documents (space_id, sync_seq);
create index if not exists documents_space_xid_seq_idx on documents (space_id, sync_xid, sync_seq);
create index if not exists document_snapshots_latest_idx on document_snapshots (document_id, captured_at desc, id desc) where deleted_at is null;
create index if not exists document_snapshots_doc_accessed_idx on document_snapshots (document_id, last_accessed_at);
create index if not exists highlights_doc_idx on highlights (document_id);
create index if not exists highlights_space_xid_seq_idx on highlights (space_id, sync_xid, sync_seq);
create index if not exists knowledge_links_space_xid_seq_idx on knowledge_links (space_id, sync_xid, sync_seq);
create index if not exists knowledge_links_from_idx on knowledge_links (from_type, from_id);
create index if not exists knowledge_links_to_idx on knowledge_links (to_type, to_id);
create index if not exists projects_space_xid_seq_idx on projects (space_id, sync_xid, sync_seq);
create index if not exists project_items_space_xid_seq_idx on project_items (space_id, sync_xid, sync_seq);
create index if not exists project_items_project_idx on project_items (project_id);
create index if not exists capture_events_space_xid_seq_idx on capture_events (space_id, sync_xid, sync_seq);
create index if not exists capture_events_space_state_idx on capture_events (space_id, state, updated_at);
create index if not exists learning_enrolments_space_xid_seq_idx on learning_enrolments (space_id, sync_xid, sync_seq);
create index if not exists learning_enrolments_highlight_idx on learning_enrolments (highlight_id);
create index if not exists learning_enrolments_note_idx on learning_enrolments (note_id);
create index if not exists review_events_space_xid_seq_idx on review_events (space_id, sync_xid, sync_seq);
create index if not exists review_events_client_event_idx on review_events (space_id, client_event_id);
create index if not exists review_events_card_idx on review_events (card_id, reviewed_at);
create index if not exists sync_outbox_space_status_idx on sync_outbox (space_id, status, created_at);
`;

export const LOCAL_SQLITE_DDL = `${LOCAL_SQLITE_TABLES_DDL}\n${LOCAL_SQLITE_INDEXES_DDL}\n${removalSchema}`;
