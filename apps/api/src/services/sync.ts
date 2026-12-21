import { randomUUID } from "node:crypto";
import {
  type AlmetiaDb,
  captureEvents,
  documentSnapshots,
  documents,
  highlights,
  knowledgeLinks,
  learningEnrolments,
  notes,
  projectItems,
  projects,
  recallCards,
  reviewEvents,
  type SpaceDb,
  syncOps,
  withSpaceTransaction,
} from "@almetia/db";
import { embedTextsWithFallback } from "@almetia/domain-ai";
import {
  type DocumentTitleIdentity,
  type EmbedTextsFn,
  embedDocumentTitleCandidates,
  type TitleEmbeddingCandidate,
  titleEmbeddingFor,
} from "@almetia/domain-ingestion";
import { dispatchJob, type JobTransport } from "@almetia/jobs";
import { logError } from "@almetia/logger";
import { runPlainEffect } from "@almetia/runtime";
import {
  CaptureEventStateSchema,
  type CaptureEventSummary,
  CaptureProviderSchema,
  canonicalSyncPushOpMaterial,
  DEFAULT_CAPTURE_LEASE_SECONDS,
  ExposureSurfaceSchema,
  LearningEnrolmentStatusSchema,
  type ReadingProgressUnit,
  readReadingProgressUnitFromMetadata,
  ReviewModeSchema,
  ReviewRatingSchema,
  requiredScopesForSyncPushOp,
  type SyncLearningEnrolment,
  type SyncPushInput,
  type SyncPushOp,
  type SyncPushOpResult,
  SyncPushOpResultSchema,
  type SyncPushResult,
  type SyncPushWriteScope,
  type SyncReviewEvent,
} from "@almetia/schemas";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import { type SpacePrincipal, sha256Hex } from "../auth/jwks";
import { sessionClaimsForPrincipal } from "../auth/jwks";
import {
  createHighlightAndIndex,
  createStandaloneHighlight,
  deleteDocumentConvertingHighlights,
  deleteHighlightById,
  submitRecallReview,
  updateHighlightById,
  updateStandaloneHighlight,
  upsertEvergreenNote,
} from "./brain";
import {
  attachDocumentToProject,
  attachHighlightToProject,
  computeCapturePayloadDigest,
  linkCaptureEventAndReconcileDocumentInTx,
  linkCaptureEventResultInTx,
  transitionCaptureEvent,
} from "./captures";
import {
  CANONICAL_URL_DOCUMENT_FIELDS,
  type CanonicalUrlDocumentRow,
  findDocumentByCanonicalUrl,
  tryCanonicalizeUrl,
} from "./ingestion";
import {
  bulkPauseProjectLearning,
  recordReviewEvents,
  loadActiveSubjectCreatedAt,
  setLearningEnrolment,
  setProjectLearningPaused,
} from "./learning";
import { applyOfflineRemoval } from "./removal";
import {
  addProjectItems,
  createProject,
  deleteProject,
  removeProjectItems,
  updateProject,
} from "./projects";

const SnapshotXminRowSchema = z.object({
  xmin: z.coerce.number().int().nonnegative(),
});

const UuidSchema = z.uuid();

const CaptureInsertRowSchema = z.object({
  id: z.string(),
  payload_digest: z.string(),
  state: CaptureEventStateSchema,
  result_document_id: z.string().nullable(),
  resolved_to_inbox: z.boolean(),
});

class SyncOpRacedError extends Error {
  constructor() {
    super("Concurrent sync_ops insert raced on client_op_id");
    this.name = "SyncOpRacedError";
  }
}

export type ValidatePushOpScopeResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly missingScopes: readonly SyncPushWriteScope[];
    };

/** Checks whether a principal holds every entity write scope required by one `sync.push` operation. */
export function validatePushOpScope(
  principal: Pick<SpacePrincipal, "scopes">,
  op: SyncPushOp,
): ValidatePushOpScopeResult {
  const required = requiredScopesForSyncPushOp(op);
  const missing = required.filter((scope) => !principal.scopes.includes(scope));
  if (missing.length > 0) {
    return { ok: false, missingScopes: missing };
  }
  return { ok: true };
}

interface PendingCacheJob {
  readonly documentId: string;
  readonly fetchAttempts: number;
  readonly eventId: string;
  readonly claimToken: string;
  readonly resolvedToInbox: boolean;
  readonly retryNonce?: string | undefined;
}

interface EntityVersionStamp {
  readonly syncSeq: number;
  readonly updatedAt: Date;
}

interface BatchEntityRevision {
  readonly preBatchSyncSeq: number;
  readonly preBatchUpdatedAtMs: number | null;
  readonly latestSyncSeq: number;
  readonly latestUpdatedAtMs: number;
}

interface ExecutedPushOp {
  readonly result: SyncPushOpResult;
  readonly entityId: string | null;
  readonly pendingJob?: PendingCacheJob | undefined;
  readonly entityRevision?:
    | {
        readonly key: string;
        readonly previous: EntityVersionStamp;
        readonly updated: EntityVersionStamp;
      }
    | undefined;
}

const ServerRecordVersionSchema = z.object({
  syncSeq: z.number().int().nonnegative(),
  updatedAt: z.string().min(1),
});

function entityRevisionKeyForOp(
  op: SyncPushOp,
  outcome?: SyncPushOpResult,
): string | null {
  switch (op.kind) {
    case "document.triage":
    case "document.update_progress":
      return `document:${op.documentId}`;
    case "project.update":
      return `project:${op.id}`;
    case "project.learning_pause.set":
      return `project:${op.projectId}`;
    case "highlight.update":
    case "highlight.standalone.update":
      return `highlight:${op.id}`;
    case "note.upsert": {
      if (
        outcome !== undefined &&
        outcome.status === "applied" &&
        typeof outcome.entityId === "string"
      ) {
        return `note:${outcome.entityId}`;
      }
      return op.noteId !== undefined
        ? `note:${op.noteId}`
        : `note:slug:${op.slug}`;
    }
    case "learning.enrolment.set":
      return op.subject.kind === "highlight"
        ? `learning_enrolment:highlight:${op.subject.highlightId}`
        : `learning_enrolment:note:${op.subject.noteId}`;
    default:
      return null;
  }
}

function effectiveServerRevisionForBatch(
  server: EntityVersionStamp,
  causal: BatchEntityRevision | undefined,
): EntityVersionStamp {
  if (
    causal !== undefined &&
    server.syncSeq === causal.latestSyncSeq &&
    server.updatedAt.getTime() === causal.latestUpdatedAtMs
  ) {
    return {
      syncSeq: causal.preBatchSyncSeq,
      updatedAt:
        causal.preBatchUpdatedAtMs !== null
          ? new Date(causal.preBatchUpdatedAtMs)
          : server.updatedAt,
    };
  }
  return server;
}

function recordFreshEntityRevision(
  map: Map<string, BatchEntityRevision>,
  key: string,
  previous: EntityVersionStamp,
  updated: EntityVersionStamp,
): void {
  const existing = map.get(key);
  const previousMs = previous.updatedAt.getTime();
  const updatedMs = updated.updatedAt.getTime();
  if (
    existing !== undefined &&
    existing.latestSyncSeq === previous.syncSeq &&
    existing.latestUpdatedAtMs === previousMs
  ) {
    map.set(key, {
      preBatchSyncSeq: existing.preBatchSyncSeq,
      preBatchUpdatedAtMs: existing.preBatchUpdatedAtMs,
      latestSyncSeq: updated.syncSeq,
      latestUpdatedAtMs: updatedMs,
    });
    return;
  }
  map.set(key, {
    preBatchSyncSeq: previous.syncSeq,
    preBatchUpdatedAtMs: previousMs,
    latestSyncSeq: updated.syncSeq,
    latestUpdatedAtMs: updatedMs,
  });
}

function recordReplayedEntityRevision(
  map: Map<string, BatchEntityRevision>,
  op: SyncPushOp,
  outcome: SyncPushOpResult,
): void {
  if (outcome.status !== "applied" || outcome.serverRecord === undefined) {
    return;
  }
  const key = entityRevisionKeyForOp(op, outcome);
  if (key === null) return;
  const parsedServer = ServerRecordVersionSchema.safeParse(
    outcome.serverRecord,
  );
  if (!parsedServer.success) return;
  const latestUpdatedAtMs = Date.parse(parsedServer.data.updatedAt);
  if (!Number.isFinite(latestUpdatedAtMs)) return;

  const baseSyncSeq = "baseSyncSeq" in op ? op.baseSyncSeq : undefined;
  const baseUpdatedAt = "baseUpdatedAt" in op ? op.baseUpdatedAt : undefined;
  if (baseSyncSeq === undefined && baseUpdatedAt === undefined) {
    return;
  }
  const parsedBaseMs =
    baseUpdatedAt !== undefined ? Date.parse(baseUpdatedAt) : Number.NaN;
  const existing = map.get(key);
  if (
    existing !== undefined &&
    (parsedServer.data.syncSeq < existing.latestSyncSeq ||
      (parsedServer.data.syncSeq === existing.latestSyncSeq &&
        latestUpdatedAtMs <= existing.latestUpdatedAtMs))
  ) {
    return;
  }
  map.set(key, {
    preBatchSyncSeq:
      existing?.preBatchSyncSeq ?? baseSyncSeq ?? parsedServer.data.syncSeq,
    preBatchUpdatedAtMs:
      existing?.preBatchUpdatedAtMs ??
      (Number.isFinite(parsedBaseMs) ? parsedBaseMs : null),
    latestSyncSeq: parsedServer.data.syncSeq,
    latestUpdatedAtMs,
  });
}

function isStaleBaseVersion(
  server: { readonly updatedAt: Date; readonly syncSeq: number },
  base: {
    readonly baseUpdatedAt?: string | undefined;
    readonly baseSyncSeq?: number | undefined;
  },
): boolean {
  if (base.baseSyncSeq !== undefined && server.syncSeq > base.baseSyncSeq) {
    return true;
  }
  if (base.baseUpdatedAt !== undefined) {
    const baseMs = Date.parse(base.baseUpdatedAt);
    if (Number.isFinite(baseMs) && server.updatedAt.getTime() > baseMs) {
      return true;
    }
  }
  return false;
}

function resolveReviewEventId(
  clientOpId: string,
  eventId: string | undefined,
): string | undefined {
  if (eventId !== undefined) return eventId;
  return UuidSchema.safeParse(clientOpId).success ? clientOpId : undefined;
}

async function loadCommittedProjectItemRecords(
  sp: AlmetiaDb,
  spaceId: string,
  projectId: string,
  items: readonly (
    | { readonly kind: "document"; readonly documentId: string }
    | { readonly kind: "highlight"; readonly highlightId: string }
    | { readonly kind: "note"; readonly noteId: string }
  )[],
  mode: "add" | "remove" | "latest",
): Promise<
  readonly {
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
  }[]
> {
  const docIds: string[] = [];
  const hlIds: string[] = [];
  const noteIds: string[] = [];
  for (const item of items) {
    switch (item.kind) {
      case "document":
        docIds.push(item.documentId);
        break;
      case "highlight":
        hlIds.push(item.highlightId);
        break;
      case "note":
        noteIds.push(item.noteId);
        break;
      default: {
        const exhaustive: never = item;
        return exhaustive;
      }
    }
  }
  const predicates = [];
  if (docIds.length > 0) {
    predicates.push(inArray(projectItems.documentId, docIds));
  }
  if (hlIds.length > 0) {
    predicates.push(inArray(projectItems.highlightId, hlIds));
  }
  if (noteIds.length > 0) {
    predicates.push(inArray(projectItems.noteId, noteIds));
  }
  if (predicates.length === 0) {
    return [];
  }
  const filters = [
    eq(projectItems.spaceId, spaceId),
    eq(projectItems.projectId, projectId),
    or(...predicates),
  ];
  if (mode === "add") {
    filters.push(isNull(projectItems.deletedAt));
  } else if (mode === "remove") {
    filters.push(isNotNull(projectItems.deletedAt));
  }
  const rows = await sp
    .select()
    .from(projectItems)
    .where(and(...filters))
    .orderBy(
      asc(sql`case when ${projectItems.deletedAt} is null then 0 else 1 end`),
      desc(projectItems.syncSeq),
      desc(projectItems.syncXid),
    );

  const seenSubjects = new Set<string>();
  const committed = [];
  for (const row of rows) {
    const subjectKey =
      row.highlightId !== null
        ? `h:${row.highlightId}`
        : row.documentId !== null
          ? `d:${row.documentId}`
          : row.noteId !== null
            ? `n:${row.noteId}`
            : `id:${row.id}`;
    if (seenSubjects.has(subjectKey)) {
      continue;
    }
    seenSubjects.add(subjectKey);
    committed.push({
      id: row.id,
      spaceId: row.spaceId,
      projectId: row.projectId,
      documentId: row.documentId,
      highlightId: row.highlightId,
      noteId: row.noteId,
      syncSeq: Number(row.syncSeq),
      syncXid: Number(row.syncXid),
      updatedAt: row.updatedAt.toISOString(),
      deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
    });
  }
  return committed;
}

function serializeProjectConflictRecord(
  row: typeof projects.$inferSelect,
): Record<string, unknown> {
  return {
    id: row.id,
    spaceId: row.spaceId,
    name: row.name,
    descriptionMarkdown: row.descriptionMarkdown,
    status: row.status,
    learningPaused: row.learningPaused,
    syncSeq: row.syncSeq,
    syncXid: row.syncXid,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function serializeDocumentConflictRecord(
  row: typeof documents.$inferSelect,
): Record<string, unknown> {
  return {
    id: row.id,
    spaceId: row.spaceId,
    title: row.title,
    readingStatus: row.readingStatus,
    brainStatus: row.brainStatus,
    readingProgress: row.readingProgress,
    readingProgressUnit: readReadingProgressUnitFromMetadata(row.metadata),
    fetchStatus: row.fetchStatus,
    syncSeq: row.syncSeq,
    syncXid: row.syncXid,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function serializeNoteConflictRecord(
  row: typeof notes.$inferSelect,
): Record<string, unknown> {
  return {
    id: row.id,
    spaceId: row.spaceId,
    title: row.title,
    slug: row.slug,
    bodyMarkdown: row.bodyMarkdown,
    syncSeq: row.syncSeq,
    syncXid: row.syncXid,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function serializeHighlightConflictRecord(
  row: typeof highlights.$inferSelect,
): Record<string, unknown> {
  return {
    id: row.id,
    spaceId: row.spaceId,
    documentId: row.documentId,
    text: row.text,
    note: row.note,
    color: row.color,
    locationStart: row.locationStart,
    chapter: row.chapter,
    isFavorite: row.isFavorite,
    provenance: row.provenance,
    attributedTo: row.attributedTo,
    attributedWork: row.attributedWork,
    attributedUrl: row.attributedUrl,
    attributedLocator: row.attributedLocator,
    syncSeq: row.syncSeq,
    syncXid: row.syncXid,
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function resetFailedDocInTx(
  tx: AlmetiaDb,
  spaceId: string,
  documentId: string,
): Promise<CanonicalUrlDocumentRow | undefined> {
  const rows = await tx
    .update(documents)
    .set({ fetchStatus: "pending", fetchError: null })
    .where(
      and(
        eq(documents.spaceId, spaceId),
        eq(documents.id, documentId),
        eq(documents.fetchStatus, "failed"),
        or(
          isNull(documents.fetchError),
          ne(documents.fetchError, "blocked_target"),
        ),
        isNotNull(documents.canonicalUrl),
        sql`btrim(${documents.canonicalUrl}) <> ''`,
        isNull(documents.deletedAt),
      ),
    )
    .returning(CANONICAL_URL_DOCUMENT_FIELDS);
  return rows[0];
}

function captureCreateTitleIdentity(
  op: Extract<SyncPushOp, { readonly kind: "capture.create" }>,
  canonicalUrl: string,
): DocumentTitleIdentity {
  return { title: op.title ?? canonicalUrl, author: null };
}

async function embedCaptureCreateTitles(
  embedTexts: EmbedTextsFn,
  ops: readonly SyncPushOp[],
): Promise<readonly TitleEmbeddingCandidate[]> {
  const identities: DocumentTitleIdentity[] = [];
  for (const op of ops) {
    if (op.kind !== "capture.create") continue;
    const canonicalUrl = tryCanonicalizeUrl(op.url);
    if (canonicalUrl === null) continue;
    identities.push(captureCreateTitleIdentity(op, canonicalUrl));
  }
  return embedDocumentTitleCandidates(embedTexts, identities);
}

async function executeCaptureCreateOp(
  sp: AlmetiaDb,
  spaceId: string,
  op: Extract<SyncPushOp, { readonly kind: "capture.create" }>,
  titleCandidates: readonly TitleEmbeddingCandidate[],
): Promise<ExecutedPushOp> {
  const canonicalUrl = tryCanonicalizeUrl(op.url);
  if (canonicalUrl === null) {
    return {
      entityId: null,
      result: {
        clientOpId: op.clientOpId,
        kind: op.kind,
        status: "rejected",
        replayed: false,
        reason: "bad_request",
        message: "Invalid URL",
      },
    };
  }

  let activeProjectId: string | null = null;
  let missingProject = false;
  if (op.projectId !== undefined) {
    const activeProject = await sp
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(
          eq(projects.spaceId, spaceId),
          eq(projects.id, op.projectId),
          isNull(projects.deletedAt),
        ),
      )
      .limit(1)
      .for("share");
    if (activeProject[0] !== undefined) {
      activeProjectId = activeProject[0].id;
    } else {
      missingProject = true;
    }
  }

  const resolvedToInbox = missingProject && op.fallbackToInbox;
  const capturePayload = {
    kind: op.provider,
    url: canonicalUrl,
    title: op.title ?? null,
    readingStatus: op.readingStatus,
    tags: op.tags,
    requestedProjectId: op.projectId ?? null,
    fallbackToInbox: op.fallbackToInbox,
  };
  const payloadDigest = computeCapturePayloadDigest(capturePayload);

  const insertedRaw = await sp.execute(sql`
    insert into public.capture_events (
      space_id,
      provider,
      idempotency_key,
      payload_digest,
      payload,
      destination_project_id,
      fallback_to_inbox
    ) values (
      ${spaceId}::uuid,
      ${op.provider}::text,
      ${op.clientOpId}::text,
      ${payloadDigest}::text,
      ${JSON.stringify(capturePayload)}::jsonb,
      ${activeProjectId}::uuid,
      ${op.fallbackToInbox}::boolean
    )
    on conflict (space_id, provider, idempotency_key) do nothing
    returning
      id::text as id,
      payload_digest,
      state,
      result_document_id::text as result_document_id,
      resolved_to_inbox
  `);
  const insertedRows = z
    .array(CaptureInsertRowSchema)
    .parse(Array.from(insertedRaw));
  const freshRow = insertedRows[0];

  if (freshRow === undefined) {
    const existingRaw = await sp.execute(sql`
      select
        id::text as id,
        payload_digest,
        state,
        result_document_id::text as result_document_id,
        resolved_to_inbox
      from public.capture_events
      where space_id = ${spaceId}::uuid
        and provider = ${op.provider}::text
        and idempotency_key = ${op.clientOpId}::text
      limit 1
    `);
    const existing = z
      .array(CaptureInsertRowSchema)
      .parse(Array.from(existingRaw))[0];
    if (existing === undefined) {
      throw new Error("Capture event insert conflict did not resolve row");
    }
    if (existing.payload_digest !== payloadDigest) {
      return {
        entityId: null,
        result: {
          clientOpId: op.clientOpId,
          kind: op.kind,
          status: "rejected",
          replayed: false,
          reason: "op_id_conflict",
          message:
            "Capture idempotency key was already used with a different payload",
        },
      };
    }
    return {
      entityId: existing.result_document_id,
      result: {
        clientOpId: op.clientOpId,
        kind: op.kind,
        status: "applied",
        replayed: false,
        entityId: existing.result_document_id,
        captureEventId: existing.id,
        resolvedToInbox: existing.resolved_to_inbox,
        deduplicated: true,
      },
    };
  }

  const claimToken = randomUUID();
  await sp.execute(sql`
    select id from public.begin_capture_processing(
      ${spaceId}::uuid,
      ${freshRow.id}::uuid,
      ${claimToken}::uuid,
      ${DEFAULT_CAPTURE_LEASE_SECONDS}::integer
    )
  `);

  if (missingProject && !op.fallbackToInbox) {
    await sp.execute(sql`
      select id from public.fail_capture_event(
        ${spaceId}::uuid,
        ${freshRow.id}::uuid,
        ${claimToken}::uuid,
        ${"project_not_found"}::text,
        ${"Destination Project not found or deleted"}::text,
        ${false}::boolean,
        ${true}::boolean
      )
    `);
    return {
      entityId: null,
      result: {
        clientOpId: op.clientOpId,
        kind: op.kind,
        status: "rejected",
        replayed: false,
        reason: "project_not_found",
        message: "Destination Project not found",
      },
    };
  }

  let doc: CanonicalUrlDocumentRow | undefined;
  let deduplicated = false;
  let shouldDispatchCache = false;
  let retryNonce: string | undefined;

  const existingMatch = await findDocumentByCanonicalUrl(
    sp,
    spaceId,
    canonicalUrl,
  );
  if (existingMatch !== undefined) {
    deduplicated = true;
    if (
      existingMatch.fetchStatus === "failed" &&
      existingMatch.fetchError !== "blocked_target"
    ) {
      const resetDoc = await resetFailedDocInTx(sp, spaceId, existingMatch.id);
      if (resetDoc !== undefined) {
        doc = resetDoc;
        shouldDispatchCache = true;
        retryNonce = `retry:${String(resetDoc.fetchAttempts)}:${randomUUID()}`;
      } else {
        doc = existingMatch;
      }
    } else {
      doc = existingMatch;
    }
  } else {
    const titleIdentity = captureCreateTitleIdentity(op, canonicalUrl);
    const insertedDocs = await sp
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: titleIdentity.title,
        titleEmbedding: titleEmbeddingFor(titleCandidates, titleIdentity),
        canonicalUrl,
        readingStatus: op.readingStatus,
        brainStatus: "none",
        fetchStatus: "pending",
      })
      .onConflictDoNothing()
      .returning(CANONICAL_URL_DOCUMENT_FIELDS);
    if (insertedDocs[0] !== undefined) {
      doc = insertedDocs[0];
      shouldDispatchCache = true;
      deduplicated = false;
    } else {
      const racedDocs = await sp
        .select(CANONICAL_URL_DOCUMENT_FIELDS)
        .from(documents)
        .where(
          and(
            eq(documents.spaceId, spaceId),
            eq(documents.canonicalUrl, canonicalUrl),
            isNull(documents.deletedAt),
          ),
        )
        .limit(1);
      doc = racedDocs[0];
      deduplicated = true;
    }
  }

  if (doc === undefined) {
    throw new Error("Failed to persist Document for capture.create op");
  }

  let effectiveResolvedToInbox = resolvedToInbox;
  if (activeProjectId !== null) {
    const attached = await attachDocumentToProject(
      sp,
      spaceId,
      activeProjectId,
      doc.id,
    );
    if (attached === "project_not_found") {
      effectiveResolvedToInbox = true;
    }
  }

  const linkParams = {
    eventId: freshRow.id,
    claimToken,
    resultDocumentId: doc.id,
    resolvedToInbox: effectiveResolvedToInbox,
    clearDestinationProject: false,
    leaseSeconds: DEFAULT_CAPTURE_LEASE_SECONDS,
  };
  const linked = shouldDispatchCache
    ? await linkCaptureEventResultInTx(sp, spaceId, linkParams)
    : await linkCaptureEventAndReconcileDocumentInTx(sp, spaceId, linkParams);
  if (linked.kind === "fenced_out") {
    throw new Error("Capture claim lost while linking capture.create result");
  }

  return {
    entityId: doc.id,
    result: {
      clientOpId: op.clientOpId,
      kind: op.kind,
      status: "applied",
      replayed: false,
      entityId: doc.id,
      captureEventId: freshRow.id,
      resolvedToInbox: effectiveResolvedToInbox,
      deduplicated,
    },
    ...(shouldDispatchCache
      ? {
          pendingJob: {
            documentId: doc.id,
            fetchAttempts: doc.fetchAttempts,
            eventId: freshRow.id,
            claimToken,
            resolvedToInbox: effectiveResolvedToInbox,
            retryNonce,
          },
        }
      : {}),
  };
}

function staleSelection(op: SyncPushOp): ExecutedPushOp {
  return {
    entityId: null,
    result: {
      clientOpId: op.clientOpId,
      kind: op.kind,
      status: "conflict",
      replayed: false,
      reason: "stale_base",
      message: "This selection changed. Review it again before you confirm.",
    },
  };
}

async function executeOnePushOp(
  sp: AlmetiaDb,
  spaceId: string,
  op: SyncPushOp,
  batchEntityRevisions: ReadonlyMap<string, BatchEntityRevision>,
  titleCandidates: readonly TitleEmbeddingCandidate[],
): Promise<ExecutedPushOp> {
  switch (op.kind) {
    case "project.create": {
      const outcome = await createProject(sp, spaceId, {
        name: op.name,
        descriptionMarkdown: op.descriptionMarkdown,
      });
      switch (outcome.kind) {
        case "ok":
          return {
            entityId: outcome.value.id,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
              entityId: outcome.value.id,
              serverRecord: { ...outcome.value },
            },
          };
        case "conflict": {
          const existingRows = await sp
            .select()
            .from(projects)
            .where(
              and(
                eq(projects.spaceId, spaceId),
                sql`lower(${projects.name}) = lower(${op.name.trim()})`,
                isNull(projects.deletedAt),
              ),
            )
            .limit(1);
          const existing = existingRows[0];
          return {
            entityId: existing?.id ?? null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "conflict",
              replayed: false,
              reason: "duplicate_name",
              message: outcome.message,
              ...(existing !== undefined
                ? { serverRecord: serializeProjectConflictRecord(existing) }
                : {}),
            },
          };
        }
        case "not_found":
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "not_found",
              message: outcome.message,
            },
          };
        default: {
          const exhaustive: never = outcome;
          return exhaustive;
        }
      }
    }

    case "project.update": {
      const existingRows = await sp
        .select()
        .from(projects)
        .where(
          and(
            eq(projects.spaceId, spaceId),
            eq(projects.id, op.id),
            isNull(projects.deletedAt),
          ),
        )
        .limit(1)
        .for("update");
      const existing = existingRows[0];
      if (existing === undefined) {
        return {
          entityId: null,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "rejected",
            replayed: false,
            reason: "not_found",
            message: "Project not found",
          },
        };
      }
      const projectRevisionKey = `project:${existing.id}`;
      if (
        isStaleBaseVersion(
          effectiveServerRevisionForBatch(
            existing,
            batchEntityRevisions.get(projectRevisionKey),
          ),
          op,
        )
      ) {
        return {
          entityId: existing.id,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "conflict",
            replayed: false,
            reason: "stale_base",
            message: "Project has a newer version on the server",
            serverRecord: serializeProjectConflictRecord(existing),
          },
        };
      }
      const outcome = await updateProject(sp, spaceId, {
        id: op.id,
        name: op.name,
        descriptionMarkdown: op.descriptionMarkdown,
        status: op.status,
      });
      switch (outcome.kind) {
        case "ok": {
          const updatedAtMs = Date.parse(outcome.value.updatedAt);
          return {
            entityId: outcome.value.id,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
              entityId: outcome.value.id,
              serverRecord: { ...outcome.value },
            },
            ...(Number.isFinite(updatedAtMs)
              ? {
                  entityRevision: {
                    key: projectRevisionKey,
                    previous: {
                      syncSeq: existing.syncSeq,
                      updatedAt: existing.updatedAt,
                    },
                    updated: {
                      syncSeq: outcome.value.syncSeq,
                      updatedAt: new Date(updatedAtMs),
                    },
                  },
                }
              : {}),
          };
        }
        case "conflict":
          return {
            entityId: existing.id,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "conflict",
              replayed: false,
              reason: "duplicate_name",
              message: outcome.message,
              serverRecord: serializeProjectConflictRecord(existing),
            },
          };
        case "not_found":
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "not_found",
              message: outcome.message,
            },
          };
        default: {
          const exhaustive: never = outcome;
          return exhaustive;
        }
      }
    }

    case "project.delete": {
      const outcome = await deleteProject(sp, spaceId, op.id);
      if (outcome.kind === "ok") {
        return {
          entityId: outcome.value.id,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "applied",
            replayed: false,
            entityId: outcome.value.id,
            serverRecord: { ...outcome.value },
          },
        };
      }
      const deletedRow = await sp
        .select({ id: projects.id, deletedAt: projects.deletedAt })
        .from(projects)
        .where(
          and(
            eq(projects.spaceId, spaceId),
            eq(projects.id, op.id),
            isNotNull(projects.deletedAt),
          ),
        )
        .limit(1);
      if (deletedRow[0] !== undefined) {
        return {
          entityId: deletedRow[0].id,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "applied",
            replayed: false,
            entityId: deletedRow[0].id,
            deduplicated: true,
          },
        };
      }
      return {
        entityId: null,
        result: {
          clientOpId: op.clientOpId,
          kind: op.kind,
          status: "rejected",
          replayed: false,
          reason: "not_found",
          message: outcome.message,
        },
      };
    }

    case "project.items.add": {
      const outcome = await addProjectItems(sp, spaceId, {
        projectId: op.projectId,
        items: op.items,
      });
      switch (outcome.kind) {
        case "ok": {
          const committedProjectItems = await loadCommittedProjectItemRecords(
            sp,
            spaceId,
            op.projectId,
            op.items,
            "add",
          );
          return {
            entityId: outcome.value.projectId,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
              entityId: outcome.value.projectId,
              deduplicated:
                outcome.value.addedCount === 0 &&
                outcome.value.alreadyPresentCount > 0,
              serverRecord: {
                ...outcome.value,
                projectItems: committedProjectItems,
              },
            },
          };
        }
        case "not_found":
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "not_found",
              message: outcome.message,
            },
          };
        case "conflict":
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "conflict",
              replayed: false,
              reason: "duplicate_name",
              message: outcome.message,
            },
          };
        default: {
          const exhaustive: never = outcome;
          return exhaustive;
        }
      }
    }

    case "project.items.remove": {
      const outcome = await removeProjectItems(sp, spaceId, {
        projectId: op.projectId,
        items: op.items,
      });
      switch (outcome.kind) {
        case "ok": {
          const committedProjectItems = await loadCommittedProjectItemRecords(
            sp,
            spaceId,
            op.projectId,
            op.items,
            "remove",
          );
          return {
            entityId: outcome.value.projectId,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
              entityId: outcome.value.projectId,
              deduplicated: outcome.value.removedCount === 0,
              serverRecord: {
                ...outcome.value,
                projectItems: committedProjectItems,
              },
            },
          };
        }
        case "not_found":
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "not_found",
              message: outcome.message,
            },
          };
        case "conflict":
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "conflict",
              replayed: false,
              reason: "duplicate_name",
              message: outcome.message,
            },
          };
        default: {
          const exhaustive: never = outcome;
          return exhaustive;
        }
      }
    }

    case "highlight.create": {
      const outcome = await createHighlightAndIndex(sp, spaceId, {
        documentId: op.documentId,
        text: op.text,
        note: op.note,
        color: op.color,
        locationStart: op.locationStart,
        locationEnd: op.locationEnd,
        chapter: op.chapter,
        anchor: op.anchor,
      });
      switch (outcome.kind) {
        case "ok":
          return {
            entityId: outcome.value.highlight.id,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
              entityId: outcome.value.highlight.id,
              deduplicated: outcome.value.deduplicated,
              serverRecord: { ...outcome.value.highlight },
            },
          };
        case "not_found":
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "not_found",
              message: outcome.message,
            },
          };
        case "invalid_anchor":
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "invalid_anchor",
              message: outcome.message,
            },
          };
        default: {
          const exhaustive: never = outcome;
          return exhaustive;
        }
      }
    }

    case "highlight.update": {
      const existingRows = await sp
        .select()
        .from(highlights)
        .where(
          and(
            eq(highlights.spaceId, spaceId),
            eq(highlights.id, op.id),
            isNull(highlights.deletedAt),
          ),
        )
        .limit(1)
        .for("update");
      const existing = existingRows[0];
      if (existing === undefined || existing.documentId === null) {
        return {
          entityId: null,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "rejected",
            replayed: false,
            reason: "not_found",
            message: "Highlight not found",
          },
        };
      }
      const highlightRevisionKey = `highlight:${existing.id}`;
      if (
        isStaleBaseVersion(
          effectiveServerRevisionForBatch(
            existing,
            batchEntityRevisions.get(highlightRevisionKey),
          ),
          op,
        )
      ) {
        return {
          entityId: existing.id,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "conflict",
            replayed: false,
            reason: "stale_base",
            message: "Highlight has a newer version on the server",
            serverRecord: serializeHighlightConflictRecord(existing),
          },
        };
      }
      const outcome = await updateHighlightById(sp, spaceId, {
        id: op.id,
        text: op.text,
        note: op.note,
        color: op.color,
        chapter: op.chapter,
        isFavorite: op.isFavorite,
      });
      switch (outcome.kind) {
        case "ok": {
          const latestRows = await sp
            .select()
            .from(highlights)
            .where(
              and(
                eq(highlights.spaceId, spaceId),
                eq(highlights.id, outcome.value.highlight.id),
              ),
            )
            .limit(1);
          const latest = latestRows[0];
          return {
            entityId: outcome.value.highlight.id,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
              entityId: outcome.value.highlight.id,
              serverRecord:
                latest !== undefined
                  ? serializeHighlightConflictRecord(latest)
                  : { ...outcome.value.highlight },
            },
            ...(latest !== undefined
              ? {
                  entityRevision: {
                    key: highlightRevisionKey,
                    previous: {
                      syncSeq: existing.syncSeq,
                      updatedAt: existing.updatedAt,
                    },
                    updated: {
                      syncSeq: latest.syncSeq,
                      updatedAt: latest.updatedAt,
                    },
                  },
                }
              : {}),
          };
        }
        case "conflict": {
          const colliderRows = await sp
            .select()
            .from(highlights)
            .where(
              and(
                eq(highlights.spaceId, spaceId),
                eq(highlights.id, outcome.existingHighlightId),
                isNull(highlights.deletedAt),
              ),
            )
            .limit(1);
          const collider = colliderRows[0];
          return {
            entityId: outcome.existingHighlightId,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "conflict",
              replayed: false,
              reason: "target_conflict",
              existingHighlightId: outcome.existingHighlightId,
              message: outcome.message,
              ...(collider !== undefined
                ? { serverRecord: serializeHighlightConflictRecord(collider) }
                : {}),
            },
          };
        }
        case "bad_request":
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "bad_request",
              message: outcome.message,
            },
          };
        case "not_found":
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "not_found",
              message: outcome.message,
            },
          };
        default: {
          const exhaustive: never = outcome;
          return exhaustive;
        }
      }
    }

    case "removal.confirm": {
      const change = await applyOfflineRemoval(sp, op);
      if (!change) return staleSelection(op);
      return {
        entityId: change.entityId,
        result: {
          clientOpId: op.clientOpId,
          kind: op.kind,
          status: "applied",
          replayed: false,
          ...change,
        },
      };
    }
    case "highlight.delete": {
      const existingRows = await sp
        .select({
          id: highlights.id,
          documentId: highlights.documentId,
          convertedFromDocumentId: highlights.convertedFromDocumentId,
          syncSeq: highlights.syncSeq,
          deletedAt: highlights.deletedAt,
        })
        .from(highlights)
        .where(and(eq(highlights.spaceId, spaceId), eq(highlights.id, op.id)))
        .limit(1)
        .for("update");
      const existing = existingRows[0];
      if (
        op.origin &&
        (!existing ||
          existing.syncSeq !== op.baseSyncSeq ||
          existing.documentId !== op.origin.documentId ||
          existing.convertedFromDocumentId !==
            op.origin.convertedFromDocumentId ||
          existing.deletedAt !== null)
      )
        return staleSelection(op);
      if (
        existing === undefined ||
        (!op.origin && existing.documentId === null)
      ) {
        return {
          entityId: null,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "rejected",
            replayed: false,
            reason: "not_found",
            message: "Highlight not found",
          },
        };
      }
      if (existing.deletedAt !== null) {
        return {
          entityId: existing.id,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "applied",
            replayed: false,
            entityId: existing.id,
            deduplicated: true,
          },
        };
      }
      const deleted = await deleteHighlightById(sp, spaceId, op.id);
      if (deleted === null) {
        return {
          entityId: null,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "rejected",
            replayed: false,
            reason: "not_found",
            message: "Highlight not found",
          },
        };
      }
      return {
        entityId: deleted.highlightId,
        result: {
          clientOpId: op.clientOpId,
          kind: op.kind,
          status: "applied",
          replayed: false,
          entityId: deleted.highlightId,
          serverRecord: { ...deleted },
        },
      };
    }

    case "highlight.standalone.create": {
      let resolvedProjectId: string | null = null;
      let resolvedToInbox = false;
      if (op.projectId !== undefined) {
        const activeProject = await sp
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(
              eq(projects.spaceId, spaceId),
              eq(projects.id, op.projectId),
              isNull(projects.deletedAt),
            ),
          )
          .limit(1)
          .for("share");
        if (activeProject[0] === undefined) {
          if (op.fallbackToInbox === true) {
            resolvedToInbox = true;
          } else {
            return {
              entityId: null,
              result: {
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "rejected",
                replayed: false,
                reason: "project_not_found",
                message: "Target Project not found in Space",
              },
            };
          }
        } else {
          resolvedProjectId = op.projectId;
        }
      }

      const outcome = await createStandaloneHighlight(sp, spaceId, {
        text: op.text,
        note: op.note,
        color: op.color,
        provenance: op.provenance,
        attributedTo: op.attributedTo,
        attributedWork: op.attributedWork,
        attributedUrl: op.attributedUrl,
        attributedLocator: op.attributedLocator,
      });
      switch (outcome.kind) {
        case "ok": {
          let committedProjectItems:
            | Awaited<ReturnType<typeof loadCommittedProjectItemRecords>>
            | undefined;
          if (resolvedProjectId !== null) {
            const attached = await attachHighlightToProject(
              sp,
              spaceId,
              resolvedProjectId,
              outcome.value.highlight.id,
            );
            if (attached === "project_not_found") {
              resolvedToInbox = true;
            } else {
              committedProjectItems = await loadCommittedProjectItemRecords(
                sp,
                spaceId,
                resolvedProjectId,
                [
                  {
                    kind: "highlight",
                    highlightId: outcome.value.highlight.id,
                  },
                ],
                "add",
              );
            }
          }
          return {
            entityId: outcome.value.highlight.id,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
              entityId: outcome.value.highlight.id,
              deduplicated: outcome.value.deduplicated,
              ...(op.projectId !== undefined ? { resolvedToInbox } : {}),
              serverRecord: {
                ...outcome.value.highlight,
                ...(committedProjectItems !== undefined &&
                committedProjectItems.length > 0
                  ? { projectItems: committedProjectItems }
                  : {}),
              },
            },
          };
        }
        case "conflict": {
          const existingRows = await sp
            .select()
            .from(highlights)
            .where(
              and(
                eq(highlights.spaceId, spaceId),
                eq(highlights.id, outcome.existingHighlightId),
                isNull(highlights.deletedAt),
              ),
            )
            .limit(1);
          const existing = existingRows[0];
          return {
            entityId: outcome.existingHighlightId,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "conflict",
              replayed: false,
              reason: "target_conflict",
              existingHighlightId: outcome.existingHighlightId,
              message: outcome.message,
              ...(existing !== undefined
                ? { serverRecord: serializeHighlightConflictRecord(existing) }
                : {}),
            },
          };
        }
        case "bad_request":
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "bad_request",
              message: outcome.message,
            },
          };
        case "not_found":
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "not_found",
              message: outcome.message,
            },
          };
        default: {
          const exhaustive: never = outcome;
          return exhaustive;
        }
      }
    }

    case "highlight.standalone.update": {
      const existingRows = await sp
        .select()
        .from(highlights)
        .where(
          and(
            eq(highlights.spaceId, spaceId),
            eq(highlights.id, op.id),
            isNull(highlights.deletedAt),
          ),
        )
        .limit(1)
        .for("update");
      const existing = existingRows[0];
      if (existing === undefined) {
        return {
          entityId: null,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "rejected",
            replayed: false,
            reason: "not_found",
            message: "Highlight not found",
          },
        };
      }
      if (existing.documentId !== null) {
        return {
          entityId: null,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "rejected",
            replayed: false,
            reason: "bad_request",
            message:
              "Highlight belongs to a Document and cannot be updated as a Standalone Highlight",
          },
        };
      }
      const highlightRevisionKey = `highlight:${existing.id}`;
      if (
        isStaleBaseVersion(
          effectiveServerRevisionForBatch(
            existing,
            batchEntityRevisions.get(highlightRevisionKey),
          ),
          op,
        )
      ) {
        return {
          entityId: existing.id,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "conflict",
            replayed: false,
            reason: "stale_base",
            message: "Standalone Highlight has a newer version on the server",
            serverRecord: serializeHighlightConflictRecord(existing),
          },
        };
      }
      const outcome = await updateStandaloneHighlight(sp, spaceId, {
        id: op.id,
        text: op.text,
        note: op.note,
        color: op.color,
        provenance: op.provenance,
        attributedTo: op.attributedTo,
        attributedWork: op.attributedWork,
        attributedUrl: op.attributedUrl,
        attributedLocator: op.attributedLocator,
      });
      switch (outcome.kind) {
        case "ok": {
          const latestRows = await sp
            .select()
            .from(highlights)
            .where(
              and(
                eq(highlights.spaceId, spaceId),
                eq(highlights.id, outcome.value.highlight.id),
              ),
            )
            .limit(1);
          const latest = latestRows[0];
          return {
            entityId: outcome.value.highlight.id,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
              entityId: outcome.value.highlight.id,
              serverRecord:
                latest !== undefined
                  ? serializeHighlightConflictRecord(latest)
                  : { ...outcome.value.highlight },
            },
            ...(latest !== undefined
              ? {
                  entityRevision: {
                    key: highlightRevisionKey,
                    previous: {
                      syncSeq: existing.syncSeq,
                      updatedAt: existing.updatedAt,
                    },
                    updated: {
                      syncSeq: latest.syncSeq,
                      updatedAt: latest.updatedAt,
                    },
                  },
                }
              : {}),
          };
        }
        case "conflict": {
          const colliderRows = await sp
            .select()
            .from(highlights)
            .where(
              and(
                eq(highlights.spaceId, spaceId),
                eq(highlights.id, outcome.existingHighlightId),
                isNull(highlights.deletedAt),
              ),
            )
            .limit(1);
          const collider = colliderRows[0];
          return {
            entityId: outcome.existingHighlightId,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "conflict",
              replayed: false,
              reason: "target_conflict",
              existingHighlightId: outcome.existingHighlightId,
              message: outcome.message,
              ...(collider !== undefined
                ? { serverRecord: serializeHighlightConflictRecord(collider) }
                : {}),
            },
          };
        }
        case "bad_request":
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "bad_request",
              message: outcome.message,
            },
          };
        case "not_found":
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "not_found",
              message: outcome.message,
            },
          };
        default: {
          const exhaustive: never = outcome;
          return exhaustive;
        }
      }
    }

    case "document.triage": {
      const existingRows = await sp
        .select()
        .from(documents)
        .where(
          and(
            eq(documents.spaceId, spaceId),
            eq(documents.id, op.documentId),
            isNull(documents.deletedAt),
          ),
        )
        .limit(1)
        .for("update");
      const existing = existingRows[0];
      if (existing === undefined) {
        return {
          entityId: null,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "rejected",
            replayed: false,
            reason: "not_found",
            message: "Document not found",
          },
        };
      }
      const docTriageRevisionKey = `document:${existing.id}`;
      if (
        isStaleBaseVersion(
          effectiveServerRevisionForBatch(
            existing,
            batchEntityRevisions.get(docTriageRevisionKey),
          ),
          op,
        )
      ) {
        return {
          entityId: existing.id,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "conflict",
            replayed: false,
            reason: "stale_base",
            message: "Document has a newer version on the server",
            serverRecord: serializeDocumentConflictRecord(existing),
          },
        };
      }
      const updates: { readingStatus?: string; brainStatus?: string } = {};
      if (op.readingStatus !== undefined) {
        updates.readingStatus = op.readingStatus;
      }
      if (op.brainStatus !== undefined) {
        updates.brainStatus = op.brainStatus;
      }
      const updatedRows = await sp
        .update(documents)
        .set(updates)
        .where(
          and(
            eq(documents.spaceId, spaceId),
            eq(documents.id, existing.id),
            isNull(documents.deletedAt),
          ),
        )
        .returning();
      const updated = updatedRows[0] ?? existing;
      return {
        entityId: updated.id,
        result: {
          clientOpId: op.clientOpId,
          kind: op.kind,
          status: "applied",
          replayed: false,
          entityId: updated.id,
          serverRecord: serializeDocumentConflictRecord(updated),
        },
        entityRevision: {
          key: docTriageRevisionKey,
          previous: {
            syncSeq: existing.syncSeq,
            updatedAt: existing.updatedAt,
          },
          updated: {
            syncSeq: updated.syncSeq,
            updatedAt: updated.updatedAt,
          },
        },
      };
    }

    case "document.update_progress": {
      const existingRows = await sp
        .select()
        .from(documents)
        .where(
          and(
            eq(documents.spaceId, spaceId),
            eq(documents.id, op.documentId),
            isNull(documents.deletedAt),
          ),
        )
        .limit(1)
        .for("update");
      const existing = existingRows[0];
      if (existing === undefined) {
        return {
          entityId: null,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "rejected",
            replayed: false,
            reason: "not_found",
            message: "Document not found",
          },
        };
      }
      const docProgressRevisionKey = `document:${existing.id}`;
      if (
        isStaleBaseVersion(
          effectiveServerRevisionForBatch(
            existing,
            batchEntityRevisions.get(docProgressRevisionKey),
          ),
          op,
        )
      ) {
        return {
          entityId: existing.id,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "conflict",
            replayed: false,
            reason: "stale_base",
            message: "Document has a newer version on the server",
            serverRecord: serializeDocumentConflictRecord(existing),
          },
        };
      }
      const readingProgressUnit: ReadingProgressUnit =
        op.readingProgressUnit ?? "scroll";
      const updatedRows = await sp
        .update(documents)
        .set({
          readingProgress: op.readingProgress,
          metadata: sql`case when jsonb_typeof(${documents.metadata}) = 'object' then ${documents.metadata} else '{}'::jsonb end || jsonb_build_object('readingProgressUnit', ${readingProgressUnit}::text)`,
          ...(op.readingProgress > 0 ? { lastReadAt: new Date() } : {}),
        })
        .where(
          and(
            eq(documents.spaceId, spaceId),
            eq(documents.id, existing.id),
            isNull(documents.deletedAt),
          ),
        )
        .returning();
      const updated = updatedRows[0] ?? existing;
      return {
        entityId: updated.id,
        result: {
          clientOpId: op.clientOpId,
          kind: op.kind,
          status: "applied",
          replayed: false,
          entityId: updated.id,
          serverRecord: serializeDocumentConflictRecord(updated),
        },
        entityRevision: {
          key: docProgressRevisionKey,
          previous: {
            syncSeq: existing.syncSeq,
            updatedAt: existing.updatedAt,
          },
          updated: {
            syncSeq: updated.syncSeq,
            updatedAt: updated.updatedAt,
          },
        },
      };
    }

    case "document.delete": {
      const deleted = await deleteDocumentConvertingHighlights(
        sp,
        spaceId,
        op.documentId,
      );
      if (deleted !== null) {
        return {
          entityId: deleted.documentId,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "applied",
            replayed: false,
            entityId: deleted.documentId,
            serverRecord: { ...deleted },
          },
        };
      }
      const tombstoned = await sp
        .select({ id: documents.id })
        .from(documents)
        .where(
          and(
            eq(documents.spaceId, spaceId),
            eq(documents.id, op.documentId),
            isNotNull(documents.deletedAt),
          ),
        )
        .limit(1);
      if (tombstoned[0] !== undefined) {
        return {
          entityId: tombstoned[0].id,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "applied",
            replayed: false,
            entityId: tombstoned[0].id,
            deduplicated: true,
          },
        };
      }
      return {
        entityId: null,
        result: {
          clientOpId: op.clientOpId,
          kind: op.kind,
          status: "rejected",
          replayed: false,
          reason: "not_found",
          message: "Document not found",
        },
      };
    }

    case "note.upsert": {
      let existing: typeof notes.$inferSelect | undefined;
      if (op.noteId !== undefined) {
        const byIdRows = await sp
          .select()
          .from(notes)
          .where(
            and(
              eq(notes.spaceId, spaceId),
              eq(notes.id, op.noteId),
              isNull(notes.deletedAt),
            ),
          )
          .limit(1)
          .for("update");
        existing = byIdRows[0];
        if (existing === undefined) {
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "not_found",
              message: "Note not found",
            },
          };
        }
      } else {
        const bySlugRows = await sp
          .select()
          .from(notes)
          .where(
            and(
              eq(notes.spaceId, spaceId),
              eq(notes.slug, op.slug),
              isNull(notes.deletedAt),
            ),
          )
          .limit(1)
          .for("update");
        existing = bySlugRows[0];
      }

      if (op.createOnly === true && existing !== undefined) {
        return {
          entityId: existing.id,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "conflict",
            replayed: false,
            reason: "duplicate_name",
            message: "A Note with this slug already exists",
            serverRecord: serializeNoteConflictRecord(existing),
          },
        };
      }

      const noteRevisionKey =
        existing !== undefined ? `note:${existing.id}` : `note:slug:${op.slug}`;
      if (
        existing !== undefined &&
        isStaleBaseVersion(
          effectiveServerRevisionForBatch(
            existing,
            batchEntityRevisions.get(noteRevisionKey),
          ),
          op,
        )
      ) {
        return {
          entityId: existing.id,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "conflict",
            replayed: false,
            reason: "stale_base",
            message: "Note has a newer version on the server",
            serverRecord: serializeNoteConflictRecord(existing),
          },
        };
      }

      const outcome = await upsertEvergreenNote(sp, spaceId, {
        ...(existing !== undefined
          ? { noteId: existing.id }
          : op.noteId !== undefined
            ? { noteId: op.noteId }
            : {}),
        ...(op.createOnly === true ? { createOnly: true } : {}),
        title: op.title,
        slug: op.slug,
        bodyMarkdown: op.bodyMarkdown,
        ...(op.links !== undefined ? { links: op.links } : {}),
      });

      switch (outcome.kind) {
        case "ok": {
          const latestRows = await sp
            .select()
            .from(notes)
            .where(
              and(
                eq(notes.spaceId, spaceId),
                eq(notes.id, outcome.value.note.id),
              ),
            )
            .limit(1);
          const latest = latestRows[0];
          const resolvedRevisionKey = `note:${outcome.value.note.id}`;
          return {
            entityId: outcome.value.note.id,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
              entityId: outcome.value.note.id,
              serverRecord:
                latest !== undefined
                  ? serializeNoteConflictRecord(latest)
                  : { ...outcome.value.note },
            },
            ...(existing !== undefined && latest !== undefined
              ? {
                  entityRevision: {
                    key: resolvedRevisionKey,
                    previous: {
                      syncSeq: existing.syncSeq,
                      updatedAt: existing.updatedAt,
                    },
                    updated: {
                      syncSeq: latest.syncSeq,
                      updatedAt: latest.updatedAt,
                    },
                  },
                }
              : {}),
          };
        }
        case "conflict": {
          const colliderRows = await sp
            .select()
            .from(notes)
            .where(
              and(
                eq(notes.spaceId, spaceId),
                eq(notes.slug, op.slug),
                isNull(notes.deletedAt),
              ),
            )
            .limit(1);
          const collider = colliderRows[0] ?? existing;
          return {
            entityId: collider?.id ?? null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "conflict",
              replayed: false,
              reason: "duplicate_name",
              message: outcome.message,
              ...(collider !== undefined
                ? { serverRecord: serializeNoteConflictRecord(collider) }
                : {}),
            },
          };
        }
        case "not_found":
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "not_found",
              message: outcome.message,
            },
          };
        default: {
          const exhaustive: never = outcome;
          return exhaustive;
        }
      }
    }

    case "recall.review": {
      const reviewResult = await submitRecallReview(sp, spaceId, {
        cardId: op.cardId,
        rating: op.rating,
        eventId: resolveReviewEventId(op.clientOpId, op.eventId),
        reviewedAt: op.reviewedAt,
        reviewDurationMs: op.reviewDurationMs,
      });
      switch (reviewResult.kind) {
        case "ok":
          return {
            entityId: reviewResult.value.card.id,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
              entityId: reviewResult.value.card.id,
              deduplicated: reviewResult.value.deduplicated,
              card: {
                id: reviewResult.value.card.id,
                mode: reviewResult.value.card.mode,
                dueAt: reviewResult.value.card.dueAt,
                reps: reviewResult.value.card.reps,
                ...(reviewResult.value.card.syncSeq !== undefined
                  ? { syncSeq: reviewResult.value.card.syncSeq }
                  : {}),
                ...(reviewResult.value.card.syncXid !== undefined
                  ? { syncXid: reviewResult.value.card.syncXid }
                  : {}),
              },
            },
          };
        case "not_found":
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "not_found",
              message: "Recall card not found",
            },
          };
        case "not_enrolled":
          return {
            entityId: op.cardId,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "not_enrolled",
              message: reviewResult.message,
            },
          };
        case "conflict":
          return {
            entityId: op.cardId,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "conflict",
              replayed: false,
              reason: "review_conflict",
              message: reviewResult.error.message,
            },
          };
        default: {
          const exhaustive: never = reviewResult;
          return exhaustive;
        }
      }
    }

    case "learning.enrolment.set": {
      await loadActiveSubjectCreatedAt(sp, spaceId, op.subject, {
        lockForShare: true,
      });
      const enrolmentSubjectWhere =
        op.subject.kind === "highlight"
          ? and(
              eq(learningEnrolments.spaceId, spaceId),
              eq(learningEnrolments.highlightId, op.subject.highlightId),
              isNull(learningEnrolments.deletedAt),
            )
          : and(
              eq(learningEnrolments.spaceId, spaceId),
              eq(learningEnrolments.noteId, op.subject.noteId),
              isNull(learningEnrolments.deletedAt),
            );
      const existingRows = await sp
        .select()
        .from(learningEnrolments)
        .where(enrolmentSubjectWhere)
        .limit(1)
        .for("update");
      const existing = existingRows[0];
      const enrolmentRevisionKey =
        op.subject.kind === "highlight"
          ? `learning_enrolment:highlight:${op.subject.highlightId}`
          : `learning_enrolment:note:${op.subject.noteId}`;
      const revision =
        existing &&
        effectiveServerRevisionForBatch(
          existing,
          batchEntityRevisions.get(enrolmentRevisionKey),
        );
      if (op.enrolmentId === null && existing) return staleSelection(op);
      if (
        typeof op.enrolmentId === "string" &&
        (existing?.id !== op.enrolmentId ||
          revision?.syncSeq !== op.baseSyncSeq)
      )
        return staleSelection(op);
      if (
        existing &&
        revision &&
        op.enrolmentId === undefined &&
        isStaleBaseVersion(revision, op)
      ) {
        return {
          entityId: existing.id,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "conflict",
            replayed: false,
            reason: "stale_base",
            message: "Learning Enrolment has a newer version on the server",
            serverRecord: {
              id: existing.id,
              spaceId: existing.spaceId,
              highlightId: existing.highlightId,
              noteId: existing.noteId,
              status: existing.status,
              enrolledAt: existing.enrolledAt.toISOString(),
              syncSeq: existing.syncSeq,
              syncXid: Number(existing.syncXid),
              updatedAt: existing.updatedAt.toISOString(),
            },
          },
        };
      }
      const outcome = await setLearningEnrolment(sp, spaceId, {
        ...(op.enrolmentId === null
          ? { enrolmentId: null }
          : existing &&
              op.baseSyncSeq !== undefined &&
              op.baseSyncSeq <= existing.syncSeq
            ? { enrolmentId: existing.id }
            : {}),
        subject: op.subject,
        status: op.status,
      });
      switch (outcome.kind) {
        case "ok": {
          const updatedAtMs = Date.parse(outcome.value.enrolment.updatedAt);
          return {
            entityId: outcome.value.enrolment.id,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
              entityId: outcome.value.enrolment.id,
              serverRecord: { ...outcome.value.enrolment },
            },
            ...(existing !== undefined && Number.isFinite(updatedAtMs)
              ? {
                  entityRevision: {
                    key: enrolmentRevisionKey,
                    previous: {
                      syncSeq: existing.syncSeq,
                      updatedAt: existing.updatedAt,
                    },
                    updated: {
                      syncSeq: outcome.value.enrolment.syncSeq,
                      updatedAt: new Date(updatedAtMs),
                    },
                  },
                }
              : {}),
          };
        }
        case "not_found":
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "not_found",
              message: outcome.message,
            },
          };
        default: {
          const exhaustive: never = outcome;
          return exhaustive;
        }
      }
    }

    case "learning.enrolment.bulk_pause": {
      const outcome = await bulkPauseProjectLearning(sp, spaceId, {
        enrolmentIds: op.enrolmentIds,
        projectId: op.projectId,
        status: op.status,
      });
      switch (outcome.kind) {
        case "ok":
          return {
            entityId: outcome.value.projectId,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
              entityId: outcome.value.projectId,
              serverRecord: { ...outcome.value },
            },
          };
        case "not_found":
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "not_found",
              message: outcome.message,
            },
          };
        default: {
          const exhaustive: never = outcome;
          return exhaustive;
        }
      }
    }

    case "project.learning_pause.set": {
      const existingRows = await sp
        .select()
        .from(projects)
        .where(
          and(
            eq(projects.spaceId, spaceId),
            eq(projects.id, op.projectId),
            isNull(projects.deletedAt),
          ),
        )
        .limit(1)
        .for("update");
      const existing = existingRows[0];
      if (existing === undefined) {
        return {
          entityId: null,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "rejected",
            replayed: false,
            reason: "not_found",
            message: "Project not found",
          },
        };
      }
      const projectRevisionKey = `project:${existing.id}`;
      if (
        isStaleBaseVersion(
          effectiveServerRevisionForBatch(
            existing,
            batchEntityRevisions.get(projectRevisionKey),
          ),
          op,
        )
      ) {
        return {
          entityId: existing.id,
          result: {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "conflict",
            replayed: false,
            reason: "stale_base",
            message: "Project has a newer version on the server",
            serverRecord: serializeProjectConflictRecord(existing),
          },
        };
      }
      const outcome = await setProjectLearningPaused(sp, spaceId, {
        projectId: op.projectId,
        learningPaused: op.learningPaused,
      });
      switch (outcome.kind) {
        case "ok": {
          const updatedAtMs = Date.parse(outcome.value.updatedAt);
          return {
            entityId: outcome.value.id,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
              entityId: outcome.value.id,
              serverRecord: { ...outcome.value },
            },
            ...(Number.isFinite(updatedAtMs)
              ? {
                  entityRevision: {
                    key: projectRevisionKey,
                    previous: {
                      syncSeq: existing.syncSeq,
                      updatedAt: existing.updatedAt,
                    },
                    updated: {
                      syncSeq: outcome.value.syncSeq,
                      updatedAt: new Date(updatedAtMs),
                    },
                  },
                }
              : {}),
          };
        }
        case "conflict":
          return {
            entityId: existing.id,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "conflict",
              replayed: false,
              reason: "duplicate_name",
              message: outcome.message,
              serverRecord: serializeProjectConflictRecord(existing),
            },
          };
        case "not_found":
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "not_found",
              message: outcome.message,
            },
          };
        default: {
          const exhaustive: never = outcome;
          return exhaustive;
        }
      }
    }

    case "review.event.record": {
      const recorded = await recordReviewEvents(sp, spaceId, {
        events: [op.event],
      });
      const outcome = recorded.outcomes[0];
      if (outcome === undefined) {
        throw new Error("Review event recording returned no outcome");
      }
      switch (outcome.status) {
        case "recorded":
        case "duplicate":
          return {
            entityId: outcome.eventId,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
              entityId: outcome.eventId,
              deduplicated: outcome.status === "duplicate",
              ...(outcome.card !== undefined
                ? {
                    card: {
                      id: outcome.card.id,
                      mode: outcome.card.mode,
                      dueAt: outcome.card.dueAt,
                      reps: outcome.card.reps,
                      syncSeq: outcome.card.syncSeq,
                      syncXid: outcome.card.syncXid,
                    },
                  }
                : {}),
              serverRecord: { ...outcome },
            },
          };
        case "pending_confirmation":
          return {
            entityId: outcome.pendingReviewId,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "conflict",
              replayed: false,
              reason: "review_conflict",
              message: "Review event is waiting for owner confirmation",
            },
          };
        case "conflict":
          return {
            entityId: op.event.mode === "recall" ? op.event.cardId : null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "conflict",
              replayed: false,
              reason: "review_conflict",
              message: outcome.message,
            },
          };
        case "rejected": {
          const mappedReason =
            outcome.reason === "not_enrolled"
              ? "not_enrolled"
              : outcome.reason === "mode_not_allowed"
                ? "bad_request"
                : "not_found";
          return {
            entityId: null,
            result: {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: mappedReason,
              message: outcome.message,
            },
          };
        }
        default: {
          const exhaustive: never = outcome;
          return exhaustive;
        }
      }
    }

    case "capture.create":
      return executeCaptureCreateOp(sp, spaceId, op, titleCandidates);

    default: {
      const exhaustive: never = op;
      return exhaustive;
    }
  }
}

async function lookupRecordedSyncOp(
  tx: AlmetiaDb,
  spaceId: string,
  clientOpId: string,
) {
  const rows = await tx
    .select({
      payloadHash: syncOps.payloadHash,
      resultJson: syncOps.resultJson,
    })
    .from(syncOps)
    .where(
      and(eq(syncOps.spaceId, spaceId), eq(syncOps.clientOpId, clientOpId)),
    )
    .limit(1);
  return rows[0];
}

function replayOrConflictFromStored(
  op: SyncPushOp,
  payloadHash: string,
  stored: {
    readonly payloadHash: string;
    readonly resultJson: Record<string, unknown>;
  },
): {
  readonly batchCacheEntry: {
    readonly payloadHash: string;
    readonly result: SyncPushOpResult;
  };
  readonly outcome: SyncPushOpResult;
} {
  const parsedStored = SyncPushOpResultSchema.parse(stored.resultJson);
  const batchCacheEntry = {
    payloadHash: stored.payloadHash,
    result: parsedStored,
  };
  if (stored.payloadHash !== payloadHash) {
    return {
      batchCacheEntry,
      outcome: {
        clientOpId: op.clientOpId,
        kind: op.kind,
        status: "rejected",
        replayed: false,
        reason: "op_id_conflict",
        message: "clientOpId was already used with a different payload",
      },
    };
  }
  return {
    batchCacheEntry,
    outcome: {
      ...parsedStored,
      replayed: true,
    },
  };
}

async function hydrateReplayedProjectItems(
  tx: AlmetiaDb,
  spaceId: string,
  op: SyncPushOp,
  outcome: SyncPushOpResult,
): Promise<SyncPushOpResult> {
  if (outcome.status !== "applied") {
    return outcome;
  }
  if (
    outcome.serverRecord !== undefined &&
    outcome.serverRecord.projectItems !== undefined
  ) {
    return outcome;
  }
  let projectId: string | null = null;
  let items:
    | readonly (
        | { readonly kind: "document"; readonly documentId: string }
        | { readonly kind: "highlight"; readonly highlightId: string }
        | { readonly kind: "note"; readonly noteId: string }
      )[]
    | null = null;
  if (op.kind === "project.items.add" || op.kind === "project.items.remove") {
    projectId = op.projectId;
    items = op.items;
  } else if (
    op.kind === "highlight.standalone.create" &&
    op.projectId !== undefined &&
    outcome.resolvedToInbox !== true &&
    typeof outcome.entityId === "string" &&
    outcome.entityId.length > 0
  ) {
    projectId = op.projectId;
    items = [{ kind: "highlight", highlightId: outcome.entityId }];
  }
  if (projectId === null || items === null || items.length === 0) {
    return outcome;
  }
  const latestRows = await loadCommittedProjectItemRecords(
    tx,
    spaceId,
    projectId,
    items,
    "latest",
  );
  return {
    ...outcome,
    serverRecord: {
      ...outcome.serverRecord,
      projectItems: latestRows,
    },
  };
}

/** Applies a batch of op-idempotent sync writes in per-op savepoints with per-op scopes and conflict reporting. */
export async function pushSpaceOps(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  jobTransport: JobTransport,
  input: SyncPushInput,
  options?: { readonly embedTexts?: EmbedTextsFn | undefined },
): Promise<SyncPushResult> {
  const pendingJobs: PendingCacheJob[] = [];
  const titleCandidates = await embedCaptureCreateTitles(
    options?.embedTexts ?? ((texts) => embedTextsWithFallback(texts)),
    input.ops,
  );

  const results = await withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(principal),
    async (tx) => {
      const batchResults: SyncPushOpResult[] = [];
      const seenInBatch = new Map<
        string,
        { readonly payloadHash: string; readonly result: SyncPushOpResult }
      >();
      const batchEntityRevisions = new Map<string, BatchEntityRevision>();

      for (const op of input.ops) {
        if (
          op.kind === "removal.confirm" &&
          (principal.kind !== "jwt" ||
            principal.grantId !== undefined ||
            principal.spaceId !== op.spaceId)
        ) {
          batchResults.push({
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "rejected",
            replayed: false,
            reason: "forbidden_scope",
            message: "Open this Space in Almetia to confirm the change.",
          });
          continue;
        }
        const scopeCheck = validatePushOpScope(principal, op);
        if (!scopeCheck.ok) {
          batchResults.push({
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "rejected",
            replayed: false,
            reason: "forbidden_scope",
            message: `Missing required scope: ${scopeCheck.missingScopes.join(", ")}`,
            missingScopes: [...scopeCheck.missingScopes],
          });
          continue;
        }

        const payloadHash = sha256Hex(canonicalSyncPushOpMaterial(op));
        const seen = seenInBatch.get(op.clientOpId);
        if (seen !== undefined) {
          if (seen.payloadHash === payloadHash) {
            const replayedOutcome = await hydrateReplayedProjectItems(
              tx,
              principal.spaceId,
              op,
              {
                ...seen.result,
                replayed: true,
              },
            );
            seenInBatch.set(op.clientOpId, {
              payloadHash: seen.payloadHash,
              result: replayedOutcome,
            });
            recordReplayedEntityRevision(
              batchEntityRevisions,
              op,
              replayedOutcome,
            );
            batchResults.push(replayedOutcome);
          } else {
            batchResults.push({
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "rejected",
              replayed: false,
              reason: "op_id_conflict",
              message: "clientOpId was already used with a different payload",
            });
          }
          continue;
        }

        const stored = await lookupRecordedSyncOp(
          tx,
          principal.spaceId,
          op.clientOpId,
        );
        if (stored !== undefined) {
          const resolved = replayOrConflictFromStored(op, payloadHash, stored);
          const hydratedOutcome = await hydrateReplayedProjectItems(
            tx,
            principal.spaceId,
            op,
            resolved.outcome,
          );
          seenInBatch.set(
            op.clientOpId,
            resolved.batchCacheEntry.payloadHash === payloadHash
              ? {
                  payloadHash: resolved.batchCacheEntry.payloadHash,
                  result: hydratedOutcome,
                }
              : resolved.batchCacheEntry,
          );
          recordReplayedEntityRevision(
            batchEntityRevisions,
            op,
            hydratedOutcome,
          );
          batchResults.push(hydratedOutcome);
          continue;
        }

        try {
          const executed = await tx.transaction(async (sp) => {
            const run = await executeOnePushOp(
              sp,
              principal.spaceId,
              op,
              batchEntityRevisions,
              titleCandidates,
            );
            const persisted = await sp
              .insert(syncOps)
              .values({
                spaceId: principal.spaceId,
                clientOpId: op.clientOpId,
                opKind: op.kind,
                payloadHash,
                status: run.result.status,
                resultJson: run.result,
              })
              .onConflictDoNothing()
              .returning({ id: syncOps.id });
            if (persisted.length === 0) {
              throw new SyncOpRacedError();
            }
            return run;
          });
          if (executed.pendingJob !== undefined) {
            pendingJobs.push(executed.pendingJob);
          }
          if (executed.entityRevision !== undefined) {
            recordFreshEntityRevision(
              batchEntityRevisions,
              executed.entityRevision.key,
              executed.entityRevision.previous,
              executed.entityRevision.updated,
            );
          }
          seenInBatch.set(op.clientOpId, {
            payloadHash,
            result: executed.result,
          });
          batchResults.push(executed.result);
        } catch (error) {
          if (error instanceof SyncOpRacedError) {
            const raced = await lookupRecordedSyncOp(
              tx,
              principal.spaceId,
              op.clientOpId,
            );
            if (raced !== undefined) {
              const resolved = replayOrConflictFromStored(
                op,
                payloadHash,
                raced,
              );
              const hydratedOutcome = await hydrateReplayedProjectItems(
                tx,
                principal.spaceId,
                op,
                resolved.outcome,
              );
              seenInBatch.set(
                op.clientOpId,
                resolved.batchCacheEntry.payloadHash === payloadHash
                  ? {
                      payloadHash: resolved.batchCacheEntry.payloadHash,
                      result: hydratedOutcome,
                    }
                  : resolved.batchCacheEntry,
              );
              recordReplayedEntityRevision(
                batchEntityRevisions,
                op,
                hydratedOutcome,
              );
              batchResults.push(hydratedOutcome);
              continue;
            }
          }
          throw error;
        }
      }

      return batchResults;
    },
  );

  for (const job of pendingJobs) {
    const dispatched = await runPlainEffect(
      dispatchJob(
        jobTransport,
        "document.cache_url",
        { spaceId: principal.spaceId, documentId: job.documentId },
        job.retryNonce !== undefined
          ? { retryNonce: job.retryNonce }
          : undefined,
      ),
    );
    if (!dispatched.ok) {
      const dispatchError = `dispatch_failed: ${dispatched.message}`.slice(
        0,
        500,
      );
      try {
        await withSpaceTransaction(
          spaceDb,
          sessionClaimsForPrincipal(principal),
          async (tx) => {
            await tx
              .update(documents)
              .set({ fetchStatus: "failed", fetchError: dispatchError })
              .where(
                and(
                  eq(documents.spaceId, principal.spaceId),
                  eq(documents.id, job.documentId),
                  eq(documents.fetchStatus, "pending"),
                  eq(documents.fetchAttempts, job.fetchAttempts),
                  isNull(documents.deletedAt),
                ),
              );
          },
        );
        await transitionCaptureEvent(
          spaceDb,
          { userId: principal.userId, spaceId: principal.spaceId },
          {
            kind: "fail",
            eventId: job.eventId,
            claimToken: job.claimToken,
            errorCode: "dispatch_failed",
            errorMessage: dispatchError,
            resolvedToInbox: job.resolvedToInbox,
          },
        );
      } catch (revertError) {
        logError("sync.push.cache_dispatch_revert_failed", {
          spaceId: principal.spaceId,
          documentId: job.documentId,
          error:
            revertError instanceof Error
              ? revertError.message
              : String(revertError),
        });
      }
    }
  }

  return {
    results,
    serverTime: new Date().toISOString(),
  };
}

export interface SyncPullCursor {
  readonly xid: number;
  readonly seq: number;
}

export interface PullSpaceDeltaParams {
  readonly sinceXid?: number | undefined;
  readonly sinceSeq: number;
  readonly limit: number;
}

type PullCursorMode =
  | {
      readonly kind: "composite";
      readonly sinceXid: number;
      readonly sinceSeq: number;
    }
  | {
      readonly kind: "sequence_only";
      readonly sinceSeq: number;
    };

interface SyncDocumentDto {
  readonly id: string;
  readonly spaceId: string;
  readonly kind: string;
  readonly title: string;
  readonly author: string | null;
  readonly canonicalUrl: string | null;
  readonly readingStatus: string;
  readonly brainStatus: string;
  readonly fetchStatus: string;
  readonly readingProgress: number;
  readonly readingProgressUnit: ReadingProgressUnit;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
}

interface SyncSnapshotDto {
  readonly id: string;
  readonly spaceId: string;
  readonly documentId: string;
  readonly markdownContent: string;
  readonly extractedWith: string;
  readonly contentHash: string;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly capturedAt: string;
  readonly deletedAt: string | null;
}

interface SyncHighlightDto {
  readonly id: string;
  readonly spaceId: string;
  readonly documentId: string | null;
  readonly text: string;
  readonly note: string | null;
  readonly color: string | null;
  readonly locationStart: string | null;
  readonly provenance: string | null;
  readonly attributedTo: string | null;
  readonly attributedWork: string | null;
  readonly attributedUrl: string | null;
  readonly attributedLocator: string | null;
  readonly convertedFromDocumentId: string | null;
  readonly anchor: Record<string, unknown> | null;
  readonly contentHash: string;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
}

interface SyncRecallCardDto {
  readonly id: string;
  readonly spaceId: string;
  readonly highlightId: string | null;
  readonly noteId: string | null;
  readonly mode: string;
  readonly front: string;
  readonly back: string | null;
  readonly dueAt: string;
  readonly stability: number;
  readonly difficulty: number;
  readonly elapsedDays: number;
  readonly scheduledDays: number;
  readonly reps: number;
  readonly lapses: number;
  readonly state: number;
  readonly lastReviewAt: string | null;
  readonly muted: boolean;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
}

interface SyncNoteDto {
  readonly id: string;
  readonly spaceId: string;
  readonly title: string;
  readonly slug: string;
  readonly bodyMarkdown: string;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
}

interface SyncProjectDto {
  readonly id: string;
  readonly spaceId: string;
  readonly name: string;
  readonly descriptionMarkdown: string;
  readonly status: string;
  readonly learningPaused: boolean;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
}

interface SyncProjectItemDto {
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

interface SyncKnowledgeLinkDto {
  readonly id: string;
  readonly spaceId: string;
  readonly fromType: string;
  readonly fromId: string;
  readonly toType: string;
  readonly toId: string;
  readonly relation: string;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly createdAt: string;
  readonly deletedAt: string | null;
}

type SyncCaptureEventDto = CaptureEventSummary;
type SyncLearningEnrolmentDto = SyncLearningEnrolment;
type SyncReviewEventDto = SyncReviewEvent;

type TaggedSyncEntry =
  | {
      readonly kind: "document";
      readonly syncXid: number;
      readonly syncSeq: number;
      readonly id: string;
      readonly row: SyncDocumentDto;
    }
  | {
      readonly kind: "snapshot";
      readonly syncXid: number;
      readonly syncSeq: number;
      readonly id: string;
      readonly row: SyncSnapshotDto;
    }
  | {
      readonly kind: "highlight";
      readonly syncXid: number;
      readonly syncSeq: number;
      readonly id: string;
      readonly row: SyncHighlightDto;
    }
  | {
      readonly kind: "recallCard";
      readonly syncXid: number;
      readonly syncSeq: number;
      readonly id: string;
      readonly row: SyncRecallCardDto;
    }
  | {
      readonly kind: "note";
      readonly syncXid: number;
      readonly syncSeq: number;
      readonly id: string;
      readonly row: SyncNoteDto;
    }
  | {
      readonly kind: "knowledgeLink";
      readonly syncXid: number;
      readonly syncSeq: number;
      readonly id: string;
      readonly row: SyncKnowledgeLinkDto;
    }
  | {
      readonly kind: "project";
      readonly syncXid: number;
      readonly syncSeq: number;
      readonly id: string;
      readonly row: SyncProjectDto;
    }
  | {
      readonly kind: "projectItem";
      readonly syncXid: number;
      readonly syncSeq: number;
      readonly id: string;
      readonly row: SyncProjectItemDto;
    }
  | {
      readonly kind: "captureEvent";
      readonly syncXid: number;
      readonly syncSeq: number;
      readonly id: string;
      readonly row: SyncCaptureEventDto;
    }
  | {
      readonly kind: "learningEnrolment";
      readonly syncXid: number;
      readonly syncSeq: number;
      readonly id: string;
      readonly row: SyncLearningEnrolmentDto;
    }
  | {
      readonly kind: "reviewEvent";
      readonly syncXid: number;
      readonly syncSeq: number;
      readonly id: string;
      readonly row: SyncReviewEventDto;
    };

type SyncXidColumn =
  | typeof documents.syncXid
  | typeof documentSnapshots.syncXid
  | typeof highlights.syncXid
  | typeof recallCards.syncXid
  | typeof notes.syncXid
  | typeof knowledgeLinks.syncXid
  | typeof projects.syncXid
  | typeof projectItems.syncXid
  | typeof captureEvents.syncXid
  | typeof learningEnrolments.syncXid
  | typeof reviewEvents.syncXid;

type SyncSeqColumn =
  | typeof documents.syncSeq
  | typeof documentSnapshots.syncSeq
  | typeof highlights.syncSeq
  | typeof recallCards.syncSeq
  | typeof notes.syncSeq
  | typeof knowledgeLinks.syncSeq
  | typeof projects.syncSeq
  | typeof projectItems.syncSeq
  | typeof captureEvents.syncSeq
  | typeof learningEnrolments.syncSeq
  | typeof reviewEvents.syncSeq;

type SyncIdColumn =
  | typeof documents.id
  | typeof documentSnapshots.id
  | typeof highlights.id
  | typeof recallCards.id
  | typeof notes.id
  | typeof knowledgeLinks.id
  | typeof projects.id
  | typeof projectItems.id
  | typeof captureEvents.id
  | typeof learningEnrolments.id
  | typeof reviewEvents.id;

function cursorPredicate(
  cursorMode: PullCursorMode,
  syncXidCol: SyncXidColumn,
  syncSeqCol: SyncSeqColumn,
) {
  switch (cursorMode.kind) {
    case "composite":
      return sql`(${syncXidCol}, ${syncSeqCol}) > (${String(cursorMode.sinceXid)}::bigint, ${String(cursorMode.sinceSeq)}::bigint)`;
    case "sequence_only":
      return gt(syncSeqCol, cursorMode.sinceSeq);
    default: {
      const unhandled: never = cursorMode;
      return unhandled;
    }
  }
}

function cursorOrderBy(
  cursorMode: PullCursorMode,
  syncXidCol: SyncXidColumn,
  syncSeqCol: SyncSeqColumn,
  idCol: SyncIdColumn,
) {
  switch (cursorMode.kind) {
    case "composite":
      return [asc(syncXidCol), asc(syncSeqCol), asc(idCol)];
    case "sequence_only":
      return [asc(syncSeqCol), asc(idCol)];
    default: {
      const unhandled: never = cursorMode;
      return unhandled;
    }
  }
}

function compareTaggedSyncEntry(
  mode: PullCursorMode["kind"],
  left: TaggedSyncEntry,
  right: TaggedSyncEntry,
): number {
  switch (mode) {
    case "composite":
      if (left.syncXid !== right.syncXid) {
        return left.syncXid < right.syncXid ? -1 : 1;
      }
      if (left.syncSeq !== right.syncSeq) {
        return left.syncSeq < right.syncSeq ? -1 : 1;
      }
      break;
    case "sequence_only":
      if (left.syncSeq !== right.syncSeq) {
        return left.syncSeq < right.syncSeq ? -1 : 1;
      }
      if (left.syncXid !== right.syncXid) {
        return left.syncXid < right.syncXid ? -1 : 1;
      }
      break;
    default: {
      const unhandled: never = mode;
      return unhandled;
    }
  }
  if (left.kind !== right.kind) {
    return left.kind < right.kind ? -1 : 1;
  }
  if (left.id !== right.id) {
    return left.id < right.id ? -1 : 1;
  }
  return 0;
}

/** Pulls committed deltas below `pg_snapshot_xmin` across all 11 synced Space tables, projecting `capture_events` without raw `payload`. */
export async function pullSpaceDelta(
  tx: AlmetiaDb,
  spaceId: string,
  params: PullSpaceDeltaParams,
) {
  const { sinceXid, sinceSeq, limit } = params;
  const fetchLimit = limit + 1;
  const cursorMode: PullCursorMode =
    sinceXid !== undefined
      ? { kind: "composite", sinceXid, sinceSeq }
      : { kind: "sequence_only", sinceSeq };

  const rawXmin = await tx.execute(
    sql`select pg_snapshot_xmin(pg_current_snapshot())::text::bigint as xmin`,
  );
  const xminRow = Array.from(rawXmin)[0];
  const snapshotXmin = SnapshotXminRowSchema.parse(xminRow).xmin;

  const docRows = await tx
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.spaceId, spaceId),
        lt(documents.syncXid, snapshotXmin),
        cursorPredicate(cursorMode, documents.syncXid, documents.syncSeq),
      ),
    )
    .orderBy(
      ...cursorOrderBy(
        cursorMode,
        documents.syncXid,
        documents.syncSeq,
        documents.id,
      ),
    )
    .limit(fetchLimit);

  const snapRows = await tx
    .select()
    .from(documentSnapshots)
    .where(
      and(
        eq(documentSnapshots.spaceId, spaceId),
        lt(documentSnapshots.syncXid, snapshotXmin),
        cursorPredicate(
          cursorMode,
          documentSnapshots.syncXid,
          documentSnapshots.syncSeq,
        ),
      ),
    )
    .orderBy(
      ...cursorOrderBy(
        cursorMode,
        documentSnapshots.syncXid,
        documentSnapshots.syncSeq,
        documentSnapshots.id,
      ),
    )
    .limit(fetchLimit);

  const hlRows = await tx
    .select()
    .from(highlights)
    .where(
      and(
        eq(highlights.spaceId, spaceId),
        lt(highlights.syncXid, snapshotXmin),
        cursorPredicate(cursorMode, highlights.syncXid, highlights.syncSeq),
      ),
    )
    .orderBy(
      ...cursorOrderBy(
        cursorMode,
        highlights.syncXid,
        highlights.syncSeq,
        highlights.id,
      ),
    )
    .limit(fetchLimit);

  const cardRows = await tx
    .select()
    .from(recallCards)
    .where(
      and(
        eq(recallCards.spaceId, spaceId),
        lt(recallCards.syncXid, snapshotXmin),
        cursorPredicate(cursorMode, recallCards.syncXid, recallCards.syncSeq),
      ),
    )
    .orderBy(
      ...cursorOrderBy(
        cursorMode,
        recallCards.syncXid,
        recallCards.syncSeq,
        recallCards.id,
      ),
    )
    .limit(fetchLimit);

  const noteRows = await tx
    .select()
    .from(notes)
    .where(
      and(
        eq(notes.spaceId, spaceId),
        lt(notes.syncXid, snapshotXmin),
        cursorPredicate(cursorMode, notes.syncXid, notes.syncSeq),
      ),
    )
    .orderBy(
      ...cursorOrderBy(cursorMode, notes.syncXid, notes.syncSeq, notes.id),
    )
    .limit(fetchLimit);

  const knowledgeLinkRows = await tx
    .select()
    .from(knowledgeLinks)
    .where(
      and(
        eq(knowledgeLinks.spaceId, spaceId),
        lt(knowledgeLinks.syncXid, snapshotXmin),
        cursorPredicate(
          cursorMode,
          knowledgeLinks.syncXid,
          knowledgeLinks.syncSeq,
        ),
      ),
    )
    .orderBy(
      ...cursorOrderBy(
        cursorMode,
        knowledgeLinks.syncXid,
        knowledgeLinks.syncSeq,
        knowledgeLinks.id,
      ),
    )
    .limit(fetchLimit);

  const projectRows = await tx
    .select()
    .from(projects)
    .where(
      and(
        eq(projects.spaceId, spaceId),
        lt(projects.syncXid, snapshotXmin),
        cursorPredicate(cursorMode, projects.syncXid, projects.syncSeq),
      ),
    )
    .orderBy(
      ...cursorOrderBy(
        cursorMode,
        projects.syncXid,
        projects.syncSeq,
        projects.id,
      ),
    )
    .limit(fetchLimit);

  const projectItemRows = await tx
    .select()
    .from(projectItems)
    .where(
      and(
        eq(projectItems.spaceId, spaceId),
        lt(projectItems.syncXid, snapshotXmin),
        cursorPredicate(cursorMode, projectItems.syncXid, projectItems.syncSeq),
      ),
    )
    .orderBy(
      ...cursorOrderBy(
        cursorMode,
        projectItems.syncXid,
        projectItems.syncSeq,
        projectItems.id,
      ),
    )
    .limit(fetchLimit);

  const captureEventRows = await tx
    .select({
      id: captureEvents.id,
      spaceId: captureEvents.spaceId,
      provider: captureEvents.provider,
      idempotencyKey: captureEvents.idempotencyKey,
      state: captureEvents.state,
      destinationProjectId: captureEvents.destinationProjectId,
      fallbackToInbox: captureEvents.fallbackToInbox,
      resolvedToInbox: captureEvents.resolvedToInbox,
      resultDocumentId: captureEvents.resultDocumentId,
      resultHighlightId: captureEvents.resultHighlightId,
      resultNoteId: captureEvents.resultNoteId,
      errorCode: captureEvents.errorCode,
      errorMessage: captureEvents.errorMessage,
      retryCount: captureEvents.retryCount,
      payloadPurgedAt: captureEvents.payloadPurgedAt,
      syncSeq: captureEvents.syncSeq,
      syncXid: captureEvents.syncXid,
      createdAt: captureEvents.createdAt,
      updatedAt: captureEvents.updatedAt,
      completedAt: captureEvents.completedAt,
    })
    .from(captureEvents)
    .where(
      and(
        eq(captureEvents.spaceId, spaceId),
        lt(captureEvents.syncXid, snapshotXmin),
        cursorPredicate(
          cursorMode,
          captureEvents.syncXid,
          captureEvents.syncSeq,
        ),
      ),
    )
    .orderBy(
      ...cursorOrderBy(
        cursorMode,
        captureEvents.syncXid,
        captureEvents.syncSeq,
        captureEvents.id,
      ),
    )
    .limit(fetchLimit);

  const learningEnrolmentRows = await tx
    .select()
    .from(learningEnrolments)
    .where(
      and(
        eq(learningEnrolments.spaceId, spaceId),
        lt(learningEnrolments.syncXid, snapshotXmin),
        cursorPredicate(
          cursorMode,
          learningEnrolments.syncXid,
          learningEnrolments.syncSeq,
        ),
      ),
    )
    .orderBy(
      ...cursorOrderBy(
        cursorMode,
        learningEnrolments.syncXid,
        learningEnrolments.syncSeq,
        learningEnrolments.id,
      ),
    )
    .limit(fetchLimit);

  const reviewEventRows = await tx
    .select({
      id: reviewEvents.id,
      spaceId: reviewEvents.spaceId,
      clientEventId: reviewEvents.clientEventId,
      mode: reviewEvents.mode,
      highlightId: reviewEvents.highlightId,
      noteId: reviewEvents.noteId,
      cardId: reviewEvents.cardId,
      rating: reviewEvents.rating,
      surface: reviewEvents.surface,
      reviewedAt: reviewEvents.reviewedAt,
      clientReviewedAt: reviewEvents.clientReviewedAt,
      receivedAt: reviewEvents.receivedAt,
      durationMs: reviewEvents.durationMs,
      syncSeq: reviewEvents.syncSeq,
      syncXid: reviewEvents.syncXid,
      createdAt: reviewEvents.createdAt,
    })
    .from(reviewEvents)
    .where(
      and(
        eq(reviewEvents.spaceId, spaceId),
        lt(reviewEvents.syncXid, snapshotXmin),
        cursorPredicate(cursorMode, reviewEvents.syncXid, reviewEvents.syncSeq),
      ),
    )
    .orderBy(
      ...cursorOrderBy(
        cursorMode,
        reviewEvents.syncXid,
        reviewEvents.syncSeq,
        reviewEvents.id,
      ),
    )
    .limit(fetchLimit);

  const merged: TaggedSyncEntry[] = [
    ...docRows.map((d) => ({
      kind: "document" as const,
      syncXid: d.syncXid,
      syncSeq: d.syncSeq,
      id: d.id,
      row: {
        id: d.id,
        spaceId: d.spaceId,
        kind: d.kind,
        title: d.title,
        author: d.author,
        canonicalUrl: d.canonicalUrl,
        readingStatus: d.readingStatus,
        brainStatus: d.brainStatus,
        fetchStatus: d.fetchStatus,
        readingProgress: d.readingProgress,
        readingProgressUnit: readReadingProgressUnitFromMetadata(d.metadata),
        syncSeq: d.syncSeq,
        syncXid: d.syncXid,
        updatedAt: d.updatedAt.toISOString(),
        deletedAt: d.deletedAt?.toISOString() ?? null,
      },
    })),
    ...snapRows.map((s) => ({
      kind: "snapshot" as const,
      syncXid: s.syncXid,
      syncSeq: s.syncSeq,
      id: s.id,
      row: {
        id: s.id,
        spaceId: s.spaceId,
        documentId: s.documentId,
        markdownContent: s.markdownContent,
        extractedWith: s.extractedWith,
        contentHash: s.contentHash,
        syncSeq: s.syncSeq,
        syncXid: s.syncXid,
        capturedAt: s.capturedAt.toISOString(),
        deletedAt: s.deletedAt?.toISOString() ?? null,
      },
    })),
    ...hlRows.map((h) => ({
      kind: "highlight" as const,
      syncXid: h.syncXid,
      syncSeq: h.syncSeq,
      id: h.id,
      row: {
        id: h.id,
        spaceId: h.spaceId,
        documentId: h.documentId,
        text: h.text,
        note: h.note,
        color: h.color,
        locationStart: h.locationStart,
        provenance: h.provenance,
        attributedTo: h.attributedTo,
        attributedWork: h.attributedWork,
        attributedUrl: h.attributedUrl,
        attributedLocator: h.attributedLocator,
        convertedFromDocumentId: h.convertedFromDocumentId,
        anchor:
          h.anchor !== null &&
          typeof h.anchor === "object" &&
          Object.keys(h.anchor).length > 0
            ? h.anchor
            : null,
        contentHash: h.contentHash,
        syncSeq: h.syncSeq,
        syncXid: h.syncXid,
        updatedAt: h.updatedAt.toISOString(),
        deletedAt: h.deletedAt?.toISOString() ?? null,
      },
    })),
    ...cardRows.map((c) => ({
      kind: "recallCard" as const,
      syncXid: c.syncXid,
      syncSeq: c.syncSeq,
      id: c.id,
      row: {
        id: c.id,
        spaceId: c.spaceId,
        highlightId: c.highlightId,
        noteId: c.noteId,
        mode: c.mode,
        front: c.front,
        back: c.back,
        dueAt: c.dueAt.toISOString(),
        stability: c.stability,
        difficulty: c.difficulty,
        elapsedDays: c.elapsedDays,
        scheduledDays: c.scheduledDays,
        reps: c.reps,
        lapses: c.lapses,
        state: c.state,
        lastReviewAt: c.lastReviewAt?.toISOString() ?? null,
        muted: c.muted,
        syncSeq: c.syncSeq,
        syncXid: c.syncXid,
        createdAt: c.createdAt.toISOString(),
        updatedAt: c.updatedAt.toISOString(),
        deletedAt: c.deletedAt?.toISOString() ?? null,
      },
    })),
    ...noteRows.map((n) => ({
      kind: "note" as const,
      syncXid: n.syncXid,
      syncSeq: n.syncSeq,
      id: n.id,
      row: {
        id: n.id,
        spaceId: n.spaceId,
        title: n.title,
        slug: n.slug,
        bodyMarkdown: n.bodyMarkdown,
        syncSeq: n.syncSeq,
        syncXid: n.syncXid,
        updatedAt: n.updatedAt.toISOString(),
        deletedAt: n.deletedAt?.toISOString() ?? null,
      },
    })),
    ...knowledgeLinkRows.map((kl) => ({
      kind: "knowledgeLink" as const,
      syncXid: kl.syncXid,
      syncSeq: kl.syncSeq,
      id: kl.id,
      row: {
        id: kl.id,
        spaceId: kl.spaceId,
        fromType: kl.fromType,
        fromId: kl.fromId,
        toType: kl.toType,
        toId: kl.toId,
        relation: kl.relation,
        syncSeq: kl.syncSeq,
        syncXid: kl.syncXid,
        createdAt: kl.createdAt.toISOString(),
        deletedAt: kl.deletedAt?.toISOString() ?? null,
      },
    })),
    ...projectRows.map((p) => ({
      kind: "project" as const,
      syncXid: p.syncXid,
      syncSeq: p.syncSeq,
      id: p.id,
      row: {
        id: p.id,
        spaceId: p.spaceId,
        name: p.name,
        descriptionMarkdown: p.descriptionMarkdown,
        status: p.status,
        learningPaused: p.learningPaused,
        syncSeq: p.syncSeq,
        syncXid: p.syncXid,
        updatedAt: p.updatedAt.toISOString(),
        deletedAt: p.deletedAt?.toISOString() ?? null,
      },
    })),
    ...projectItemRows.map((pi) => ({
      kind: "projectItem" as const,
      syncXid: pi.syncXid,
      syncSeq: pi.syncSeq,
      id: pi.id,
      row: {
        id: pi.id,
        spaceId: pi.spaceId,
        projectId: pi.projectId,
        documentId: pi.documentId,
        highlightId: pi.highlightId,
        noteId: pi.noteId,
        syncSeq: pi.syncSeq,
        syncXid: pi.syncXid,
        updatedAt: pi.updatedAt.toISOString(),
        deletedAt: pi.deletedAt?.toISOString() ?? null,
      },
    })),
    ...captureEventRows.map((ce) => ({
      kind: "captureEvent" as const,
      syncXid: ce.syncXid,
      syncSeq: ce.syncSeq,
      id: ce.id,
      row: {
        id: ce.id,
        spaceId: ce.spaceId,
        provider: CaptureProviderSchema.parse(ce.provider),
        idempotencyKey: ce.idempotencyKey,
        state: CaptureEventStateSchema.parse(ce.state),
        destinationProjectId: ce.destinationProjectId,
        fallbackToInbox: ce.fallbackToInbox,
        resolvedToInbox: ce.resolvedToInbox,
        resultDocumentId: ce.resultDocumentId,
        resultHighlightId: ce.resultHighlightId,
        resultNoteId: ce.resultNoteId,
        errorCode: ce.errorCode,
        errorMessage: ce.errorMessage,
        retryCount: ce.retryCount,
        payloadPurgedAt: ce.payloadPurgedAt?.toISOString() ?? null,
        syncSeq: ce.syncSeq,
        syncXid: ce.syncXid,
        createdAt: ce.createdAt.toISOString(),
        updatedAt: ce.updatedAt.toISOString(),
        completedAt: ce.completedAt?.toISOString() ?? null,
      },
    })),
    ...learningEnrolmentRows.map((le) => ({
      kind: "learningEnrolment" as const,
      syncXid: le.syncXid,
      syncSeq: le.syncSeq,
      id: le.id,
      row: {
        id: le.id,
        spaceId: le.spaceId,
        highlightId: le.highlightId,
        noteId: le.noteId,
        status: LearningEnrolmentStatusSchema.parse(le.status),
        enrolledAt: le.enrolledAt.toISOString(),
        syncSeq: le.syncSeq,
        syncXid: le.syncXid,
        updatedAt: le.updatedAt.toISOString(),
        deletedAt: le.deletedAt?.toISOString() ?? null,
      },
    })),
    ...reviewEventRows.map((re) => ({
      kind: "reviewEvent" as const,
      syncXid: re.syncXid,
      syncSeq: re.syncSeq,
      id: re.id,
      row: {
        id: re.id,
        spaceId: re.spaceId,
        clientEventId: re.clientEventId,
        mode: ReviewModeSchema.parse(re.mode),
        highlightId: re.highlightId,
        noteId: re.noteId,
        cardId: re.cardId,
        rating: re.rating !== null ? ReviewRatingSchema.parse(re.rating) : null,
        surface:
          re.surface !== null ? ExposureSurfaceSchema.parse(re.surface) : null,
        reviewedAt: re.reviewedAt.toISOString(),
        clientReviewedAt: re.clientReviewedAt?.toISOString() ?? null,
        receivedAt: re.receivedAt.toISOString(),
        durationMs: re.durationMs,
        syncSeq: re.syncSeq,
        syncXid: re.syncXid,
        createdAt: re.createdAt.toISOString(),
      },
    })),
  ];

  merged.sort((left, right) =>
    compareTaggedSyncEntry(cursorMode.kind, left, right),
  );

  const hasMore = merged.length > limit;
  const page = merged.slice(0, limit);

  const pageDocuments: SyncDocumentDto[] = [];
  const pageSnapshots: SyncSnapshotDto[] = [];
  const pageHighlights: SyncHighlightDto[] = [];
  const pageRecallCards: SyncRecallCardDto[] = [];
  const pageNotes: SyncNoteDto[] = [];
  const pageKnowledgeLinks: SyncKnowledgeLinkDto[] = [];
  const pageProjects: SyncProjectDto[] = [];
  const pageProjectItems: SyncProjectItemDto[] = [];
  const pageCaptureEvents: SyncCaptureEventDto[] = [];
  const pageLearningEnrolments: SyncLearningEnrolmentDto[] = [];
  const pageReviewEvents: SyncReviewEventDto[] = [];

  for (const entry of page) {
    switch (entry.kind) {
      case "document":
        pageDocuments.push(entry.row);
        break;
      case "snapshot":
        pageSnapshots.push(entry.row);
        break;
      case "highlight":
        pageHighlights.push(entry.row);
        break;
      case "recallCard":
        pageRecallCards.push(entry.row);
        break;
      case "note":
        pageNotes.push(entry.row);
        break;
      case "knowledgeLink":
        pageKnowledgeLinks.push(entry.row);
        break;
      case "project":
        pageProjects.push(entry.row);
        break;
      case "projectItem":
        pageProjectItems.push(entry.row);
        break;
      case "captureEvent":
        pageCaptureEvents.push(entry.row);
        break;
      case "learningEnrolment":
        pageLearningEnrolments.push(entry.row);
        break;
      case "reviewEvent":
        pageReviewEvents.push(entry.row);
        break;
      default: {
        const unhandled: never = entry;
        return unhandled;
      }
    }
  }

  const lastEntry = page[page.length - 1];
  const nextCursor: SyncPullCursor =
    lastEntry !== undefined
      ? { xid: lastEntry.syncXid, seq: lastEntry.syncSeq }
      : {
          xid: cursorMode.kind === "composite" ? cursorMode.sinceXid : 0,
          seq: cursorMode.sinceSeq,
        };

  return {
    cursorXid: nextCursor.xid,
    cursorSeq: nextCursor.seq,
    nextCursor,
    hasMore,
    documents: pageDocuments,
    snapshots: pageSnapshots,
    highlights: pageHighlights,
    recallCards: pageRecallCards,
    notes: pageNotes,
    knowledgeLinks: pageKnowledgeLinks,
    projects: pageProjects,
    projectItems: pageProjectItems,
    captureEvents: pageCaptureEvents,
    learningEnrolments: pageLearningEnrolments,
    reviewEvents: pageReviewEvents,
  };
}
