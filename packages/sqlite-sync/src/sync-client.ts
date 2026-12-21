import {
  CLIENT_OP_ID_MAX_LENGTH,
  HighlightCreateSyncOpSchema,
  HighlightDeleteSyncOpSchema,
  LearningEnrolmentBulkPauseSyncOpSchema,
  LearningEnrolmentSetSyncOpSchema,
  LearningEnrolmentStatusSchema,
  ProjectCreateSyncOpSchema,
  ProjectDeleteSyncOpSchema,
  ProjectItemsAddSyncOpSchema,
  ProjectItemsRemoveSyncOpSchema,
  RemovalConfirmSyncOpSchema,
  RemovalReceiptSchema,
  sameRemovalAction,
  StandaloneHighlightCreateSyncOpSchema,
  SYNC_PUSH_MAX_BATCH_SIZE,
  SYNC_PUSH_OP_KINDS,
  type SyncPushOpKind,
  SyncPushOpSchema,
} from "@almetia/schemas";
import { z } from "zod";
import { removalTarget } from "./removals";
import { type SyncCursor, SyncDeltaPayloadSchema } from "./schema";
import {
  type AcknowledgedEntityRevision,
  type AcknowledgedEntityTarget,
  type AcknowledgedRecallCardUpdate,
  compareSyncCursor,
  createClientOpId,
  DEDUPLICATED_HIGHLIGHT_PROTECTED_PREFIX,
  deduplicatedProtectedReasonForOp,
  formatAcknowledgedEntityKey,
  type LocalSpaceStore,
  needsGeneratedClientOpId,
  type OutboxItem,
  type SyncCursorState,
} from "./store";

export type SyncFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export const OUTBOX_BASE_BACKOFF_MS = 1_000;
export const OUTBOX_MAX_BACKOFF_MS = 300_000;
export const OUTBOX_MAX_BACKOFF_ATTEMPTS = 10;

const ErrorPayloadSchema = z.object({
  message: z.string().min(1).optional(),
  error: z.string().min(1).optional(),
});

const ReviewOutboxPayloadSchema = z.union([
  z.object({ cardId: z.string().min(1) }),
  z.object({
    event: z.object({
      mode: z.literal("recall"),
      cardId: z.string().min(1),
    }),
  }),
]);

const JsonRecordSchema = z.record(z.string(), z.unknown());

const SyncPushResponseCardSchema = z.object({
  id: z.string().min(1).optional(),
  mode: z.string().min(1).optional(),
  dueAt: z.string().min(1).optional(),
  due: z.string().min(1).optional(),
  reps: z.number().int().nonnegative().optional(),
  syncSeq: z.number().int().nonnegative().optional(),
  syncXid: z.number().int().nonnegative().optional(),
});

const SyncPushResponseItemSchema = z.discriminatedUnion("status", [
  z.object({
    clientOpId: z.string().min(1),
    kind: z.enum(SYNC_PUSH_OP_KINDS).optional(),
    status: z.literal("applied"),
    replayed: z.boolean().optional(),
    entityId: z.string().nullable().optional(),
    captureEventId: z.string().nullable().optional(),
    resolvedToInbox: z.boolean().optional(),
    deduplicated: z.boolean().optional(),
    card: SyncPushResponseCardSchema.optional(),
    serverRecord: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    clientOpId: z.string().min(1),
    kind: z.enum(SYNC_PUSH_OP_KINDS).optional(),
    status: z.literal("conflict"),
    replayed: z.boolean().optional(),
    reason: z.string().min(1),
    message: z.string().min(1),
    existingHighlightId: z.string().optional(),
    serverRecord: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    clientOpId: z.string().min(1),
    kind: z.enum(SYNC_PUSH_OP_KINDS).optional(),
    status: z.literal("rejected"),
    replayed: z.boolean().optional(),
    reason: z.string().min(1),
    message: z.string().min(1),
    missingScopes: z.array(z.string()).optional(),
  }),
]);

const SyncPushResponseSchema = z.object({
  results: z.array(SyncPushResponseItemSchema),
  serverTime: z.string().optional(),
});

interface AcknowledgedReviewResponse {
  readonly cardUpdate?: AcknowledgedRecallCardUpdate;
  readonly reviewedCursor?: SyncCursor;
  readonly deduplicated?: boolean;
}

export interface TranslatedSyncPushOp {
  readonly clientOpId: string;
  readonly kind: SyncPushOpKind;
  readonly [key: string]: unknown;
}

const ServerRecordRevisionSchema = z.object({
  syncSeq: z.number().int().nonnegative().optional(),
  updatedAt: z.string().min(1).optional(),
});

interface OutboxCausalChain {
  readonly knownBaseSeqs: Set<number>;
  readonly knownBaseUpdatedAts: Set<string>;
  readonly latestSyncSeq?: number;
  readonly latestUpdatedAt?: string;
}

function lwwEntityTargetForTranslatedOp(
  op: TranslatedSyncPushOp,
): AcknowledgedEntityTarget | null {
  switch (op.kind) {
    case "document.triage":
    case "document.update_progress":
      return typeof op.documentId === "string" && op.documentId.length > 0
        ? { kind: "document", id: op.documentId }
        : null;
    case "project.update":
      return typeof op.id === "string" && op.id.length > 0
        ? { kind: "project", id: op.id }
        : null;
    case "project.learning_pause.set":
      return typeof op.projectId === "string" && op.projectId.length > 0
        ? { kind: "project", id: op.projectId }
        : null;
    case "highlight.update":
    case "highlight.standalone.update":
      return typeof op.id === "string" && op.id.length > 0
        ? { kind: "highlight", id: op.id }
        : null;
    case "note.upsert":
      return typeof op.slug === "string" && op.slug.length > 0
        ? {
            kind: "note",
            ...(typeof op.noteId === "string" && op.noteId.length > 0
              ? { id: op.noteId }
              : {}),
            slug: op.slug,
          }
        : null;
    case "learning.enrolment.set": {
      const subject = JsonRecordSchema.safeParse(op.subject);
      if (!subject.success) return null;
      if (
        subject.data.kind === "highlight" &&
        typeof subject.data.highlightId === "string" &&
        subject.data.highlightId.length > 0
      ) {
        return {
          kind: "learning_enrolment",
          subjectKind: "highlight",
          subjectId: subject.data.highlightId,
        };
      }
      if (
        subject.data.kind === "note" &&
        typeof subject.data.noteId === "string" &&
        subject.data.noteId.length > 0
      ) {
        return {
          kind: "learning_enrolment",
          subjectKind: "note",
          subjectId: subject.data.noteId,
        };
      }
      return null;
    }
    default:
      return null;
  }
}

function lwwEntityKeyForTranslatedOp(op: TranslatedSyncPushOp): string | null {
  const target = lwwEntityTargetForTranslatedOp(op);
  return target !== null ? formatAcknowledgedEntityKey(target) : null;
}

function deleteEntityKeyForTranslatedOp(
  op: TranslatedSyncPushOp,
): string | null {
  switch (op.kind) {
    case "document.delete":
      return typeof op.documentId === "string" && op.documentId.length > 0
        ? `document:${op.documentId}`
        : null;
    case "project.delete":
      return typeof op.id === "string" && op.id.length > 0
        ? `project:${op.id}`
        : null;
    case "highlight.delete":
      return typeof op.id === "string" && op.id.length > 0
        ? `highlight:${op.id}`
        : null;
    default:
      return null;
  }
}

function lwwEntityKeyForOutboxItem(item: OutboxItem): string | null {
  switch (item.kind) {
    case "document.triage":
    case "document.update_progress":
    case "project.update":
    case "project.learning_pause.set":
    case "highlight.update":
    case "highlight.standalone.update":
    case "note.upsert":
    case "learning.enrolment.set": {
      let parsedRaw: unknown;
      try {
        parsedRaw = JSON.parse(item.payload_json);
      } catch {
        return null;
      }
      const parsedRecord = JsonRecordSchema.safeParse(parsedRaw);
      if (!parsedRecord.success) return null;
      return lwwEntityKeyForTranslatedOp({
        ...parsedRecord.data,
        clientOpId: item.client_op_id ?? item.id,
        kind: item.kind,
      });
    }
    default:
      return null;
  }
}

function revisionToCausalChain(
  revision: AcknowledgedEntityRevision,
): OutboxCausalChain {
  return {
    knownBaseSeqs: new Set(revision.knownBaseSeqs),
    knownBaseUpdatedAts: new Set(revision.knownBaseUpdatedAts),
    ...(revision.latestSyncSeq !== null
      ? { latestSyncSeq: revision.latestSyncSeq }
      : {}),
    ...(revision.latestUpdatedAt !== null
      ? { latestUpdatedAt: revision.latestUpdatedAt }
      : {}),
  };
}

function loadCausalChainsFromStore(
  store: LocalSpaceStore,
  spaceId: string,
): Map<string, OutboxCausalChain> {
  const chains = new Map<string, OutboxCausalChain>();
  const revisions = store.listAcknowledgedEntityRevisions(
    spaceId.length > 0 ? spaceId : undefined,
  );
  for (const revision of revisions) {
    chains.set(revision.entityKey, revisionToCausalChain(revision));
  }
  return chains;
}

function rebaseQueuedOutboxEntries(
  store: LocalSpaceStore,
  spaceId: string,
  readyEntries: {
    readonly item: OutboxItem;
    readonly op: TranslatedSyncPushOp | null;
  }[],
  startIndex: number,
  chains: ReadonlyMap<string, OutboxCausalChain>,
): void {
  if (chains.size === 0) return;
  if (spaceId.length > 0) {
    store.assignUnassignedOutboxSpace(spaceId);
  }
  const queuedItems = store.listOutbox({
    spaceId,
    status: "queued",
  });
  const readyIndexById = new Map<string, number>();
  for (let i = startIndex; i < readyEntries.length; i += 1) {
    const entry = readyEntries[i];
    if (entry !== undefined) {
      readyIndexById.set(entry.item.id, i);
    }
  }

  for (const item of queuedItems) {
    if (
      item.attempt_count !== 0 ||
      item.dispatched !== 0 ||
      item.depends_on_op_id !== null ||
      item.awaiting_revision !== 0 ||
      store.isOutboxInFlight(item.id)
    ) {
      continue;
    }
    const translated = translateOutboxItemToSyncPushOp(item);
    if (!translated.ok) continue;
    const op = translated.op;
    const key = lwwEntityKeyForTranslatedOp(op);
    if (key === null) continue;
    const chain = chains.get(key);
    if (chain === undefined) continue;
    if (
      op.kind === "learning.enrolment.set" &&
      (op.enrolmentId === undefined ||
        !store
          .listLearningEnrolments()
          .some(
            (row) =>
              row.space_id === spaceId &&
              row.id === op.enrolmentId &&
              row.sync_seq === chain.latestSyncSeq,
          ))
    )
      continue;

    let changed = false;
    let nextBaseSyncSeq = op.baseSyncSeq;
    if (
      typeof op.baseSyncSeq === "number" &&
      chain.knownBaseSeqs.has(op.baseSyncSeq) &&
      chain.latestSyncSeq !== undefined &&
      chain.latestSyncSeq > op.baseSyncSeq
    ) {
      nextBaseSyncSeq = chain.latestSyncSeq;
      changed = true;
    }

    let nextBaseUpdatedAt = op.baseUpdatedAt;
    if (
      typeof op.baseUpdatedAt === "string" &&
      chain.knownBaseUpdatedAts.has(op.baseUpdatedAt) &&
      chain.latestUpdatedAt !== undefined
    ) {
      const prevMs = Date.parse(op.baseUpdatedAt);
      const nextMs = Date.parse(chain.latestUpdatedAt);
      if (
        Number.isFinite(nextMs) &&
        (!Number.isFinite(prevMs) || nextMs > prevMs)
      ) {
        nextBaseUpdatedAt = chain.latestUpdatedAt;
        changed = true;
      }
    }

    if (!changed) continue;
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(item.payload_json);
    } catch {
      continue;
    }
    const parsedRecord = JsonRecordSchema.safeParse(parsedRaw);
    if (!parsedRecord.success) continue;
    const nextPayload: Record<string, unknown> = {
      ...parsedRecord.data,
      ...(nextBaseSyncSeq !== undefined
        ? { baseSyncSeq: nextBaseSyncSeq }
        : {}),
      ...(nextBaseUpdatedAt !== undefined
        ? { baseUpdatedAt: nextBaseUpdatedAt }
        : {}),
    };
    if (!store.updateQueuedOutboxPayload(item.id, nextPayload)) {
      continue;
    }
    const readyIndex = readyIndexById.get(item.id);
    if (readyIndex !== undefined) {
      const existingReady = readyEntries[readyIndex];
      if (existingReady !== undefined && existingReady.op !== null) {
        readyEntries[readyIndex] = {
          item: {
            ...existingReady.item,
            payload_json: JSON.stringify(nextPayload),
          },
          op: {
            ...existingReady.op,
            ...(nextBaseSyncSeq !== undefined
              ? { baseSyncSeq: nextBaseSyncSeq }
              : {}),
            ...(nextBaseUpdatedAt !== undefined
              ? { baseUpdatedAt: nextBaseUpdatedAt }
              : {}),
          },
        };
      }
    }
  }
}

export type OutboxTranslationResult =
  | { readonly ok: true; readonly op: TranslatedSyncPushOp }
  | { readonly ok: false; readonly reason: string };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validateTranslatedPushOp(
  candidate: Record<string, unknown>,
): OutboxTranslationResult {
  const parsed = SyncPushOpSchema.safeParse(candidate);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const path =
      firstIssue !== undefined && firstIssue.path.length > 0
        ? `${firstIssue.path.join(".")}: `
        : "";
    const message = firstIssue?.message ?? "Invalid sync.push operation";
    return {
      ok: false,
      reason: `invalid_payload: ${path}${message}`,
    };
  }
  return {
    ok: true,
    op: parsed.data,
  };
}

/** Translates legacy M2 outbox rows and typed sync ops into wire `sync.push` operations. */
export function translateOutboxItemToSyncPushOp(
  item: OutboxItem,
): OutboxTranslationResult {
  const clientOpId = (item.client_op_id ?? item.id).trim();
  if (
    clientOpId.length === 0 ||
    clientOpId.length > CLIENT_OP_ID_MAX_LENGTH ||
    (item.kind === "save_url" && clientOpId.startsWith("url:"))
  ) {
    return {
      ok: false,
      reason:
        "invalid_payload: Outbox item requires a bounded per-capture clientOpId",
    };
  }
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(item.payload_json);
  } catch {
    return {
      ok: false,
      reason: "invalid_payload: Outbox payload is not valid JSON",
    };
  }
  const recordResult = JsonRecordSchema.safeParse(parsedRaw);
  if (!recordResult.success) {
    return {
      ok: false,
      reason: "invalid_payload: Outbox payload must be a JSON object",
    };
  }
  const raw = recordResult.data;

  switch (item.kind) {
    case "save_url": {
      if (!isNonEmptyString(raw.url)) {
        return {
          ok: false,
          reason: "invalid_payload: save_url requires a URL",
        };
      }
      const provider = raw.provider === "ios_share" ? "ios_share" : "web_clip";
      const op: Record<string, unknown> = {
        clientOpId,
        kind: "capture.create",
        provider,
        url: raw.url,
      };
      if (isNonEmptyString(raw.title)) op.title = raw.title;
      if (typeof raw.readingStatus === "string") {
        op.readingStatus = raw.readingStatus;
      }
      if (Array.isArray(raw.tags)) op.tags = raw.tags;
      if (isNonEmptyString(raw.projectId)) op.projectId = raw.projectId;
      if (typeof raw.fallbackToInbox === "boolean") {
        op.fallbackToInbox = raw.fallbackToInbox;
      }
      return validateTranslatedPushOp({
        ...op,
        clientOpId,
        kind: "capture.create",
      });
    }

    case "create_highlight": {
      if (!isNonEmptyString(raw.documentId) || !isNonEmptyString(raw.text)) {
        return {
          ok: false,
          reason:
            "invalid_payload: create_highlight requires documentId and text",
        };
      }
      const op: Record<string, unknown> = {
        clientOpId,
        kind: "highlight.create",
        documentId: raw.documentId,
        text: raw.text,
      };
      if (raw.note !== undefined) op.note = raw.note;
      if (raw.color !== undefined) op.color = raw.color;
      if (raw.locationStart !== undefined) op.locationStart = raw.locationStart;
      if (raw.locationEnd !== undefined) op.locationEnd = raw.locationEnd;
      if (raw.chapter !== undefined) op.chapter = raw.chapter;
      if (raw.anchor !== undefined) op.anchor = raw.anchor;
      return validateTranslatedPushOp({
        ...op,
        clientOpId,
        kind: "highlight.create",
      });
    }

    case "submit_review": {
      if (!isNonEmptyString(raw.cardId)) {
        return {
          ok: false,
          reason: "invalid_payload: submit_review requires cardId",
        };
      }
      if (
        raw.rating !== 1 &&
        raw.rating !== 2 &&
        raw.rating !== 3 &&
        raw.rating !== 4
      ) {
        return {
          ok: false,
          reason: "invalid_payload: submit_review requires rating 1..4",
        };
      }
      const op: Record<string, unknown> = {
        clientOpId,
        kind: "recall.review",
        cardId: raw.cardId,
        rating: raw.rating,
      };
      if (isNonEmptyString(raw.eventId)) op.eventId = raw.eventId;
      if (isNonEmptyString(raw.reviewedAt)) op.reviewedAt = raw.reviewedAt;
      if (typeof raw.reviewDurationMs === "number") {
        op.reviewDurationMs = raw.reviewDurationMs;
      }
      return validateTranslatedPushOp({
        ...op,
        clientOpId,
        kind: "recall.review",
      });
    }

    case "removal.confirm":
      if (
        raw.spaceId !== item.space_id ||
        raw.kind !== item.kind ||
        raw.clientOpId !== clientOpId
      ) {
        return {
          ok: false,
          reason: "invalid_payload: Removal identity does not match the outbox",
        };
      }
      return validateTranslatedPushOp(raw);
    case "project.create":
    case "project.update":
    case "project.delete":
    case "project.items.add":
    case "project.items.remove":
    case "highlight.create":
    case "highlight.update":
    case "highlight.delete":
    case "highlight.standalone.create":
    case "highlight.standalone.update":
    case "document.triage":
    case "document.update_progress":
    case "document.delete":
    case "note.upsert":
    case "recall.review":
    case "capture.create":
    case "learning.enrolment.set":
    case "learning.enrolment.bulk_pause":
    case "project.learning_pause.set":
    case "review.event.record":
      return validateTranslatedPushOp({
        ...raw,
        clientOpId,
        kind: item.kind,
      });

    default: {
      const exhaustive: never = item.kind;
      return {
        ok: false,
        reason: `invalid_payload: Unsupported outbox kind ${String(exhaustive)}`,
      };
    }
  }
}

function parseReviewOutboxCardId(payloadJson: string): string | undefined {
  try {
    const parsed = ReviewOutboxPayloadSchema.safeParse(JSON.parse(payloadJson));
    if (!parsed.success) return undefined;
    return "cardId" in parsed.data
      ? parsed.data.cardId
      : parsed.data.event.cardId;
  } catch {
    return undefined;
  }
}

function extractReviewAckFromOpResult(
  opResult: Extract<
    z.infer<typeof SyncPushResponseItemSchema>,
    { readonly status: "applied" }
  >,
): AcknowledgedReviewResponse | undefined {
  const card = opResult.card;
  const dueAt = card?.dueAt ?? card?.due;
  const cardUpdate: AcknowledgedRecallCardUpdate = {
    ...(dueAt !== undefined ? { dueAt } : {}),
    ...(card?.reps !== undefined ? { reps: card.reps } : {}),
    ...(card?.mode !== undefined ? { mode: card.mode } : {}),
  };
  const reviewedCursor: SyncCursor | undefined =
    card !== undefined &&
    (card.syncSeq !== undefined || card.syncXid !== undefined)
      ? { xid: card.syncXid ?? 0, seq: card.syncSeq ?? 0 }
      : undefined;
  const isDeduplicated =
    opResult.deduplicated === true || opResult.replayed === true;
  const response: AcknowledgedReviewResponse = {
    ...(Object.keys(cardUpdate).length > 0 ? { cardUpdate } : {}),
    ...(reviewedCursor !== undefined ? { reviewedCursor } : {}),
    ...(isDeduplicated || opResult.deduplicated !== undefined
      ? { deduplicated: isDeduplicated }
      : {}),
  };
  return Object.keys(response).length > 0 ? response : undefined;
}

const RemovalRecordSchema = RemovalReceiptSchema.omit({
  operationId: true,
}).extend({ spaceId: z.uuid() });

function matchesHighlightReceipt(
  op: TranslatedSyncPushOp,
  result: z.infer<typeof SyncPushResponseItemSchema>,
  spaceId: string,
): boolean {
  if (
    result.status !== "applied" ||
    (op.kind !== "highlight.create" &&
      op.kind !== "highlight.standalone.create" &&
      op.kind !== "highlight.delete")
  )
    return true;
  if (result.kind !== undefined && result.kind !== op.kind) return false;
  if (op.kind === "highlight.delete")
    return result.entityId == null || result.entityId === op.id;
  const record = result.serverRecord;
  if (record === undefined) return true;
  if (
    (record.id !== undefined && record.id !== result.entityId) ||
    (record.spaceId !== undefined && record.spaceId !== spaceId)
  )
    return false;
  const documentId = op.kind === "highlight.create" ? op.documentId : null;
  return (
    (record.documentId === undefined || record.documentId === documentId) &&
    (record.convertedFromDocumentId == null || result.deduplicated === true)
  );
}

function acceptedRemoval(
  op: TranslatedSyncPushOp,
  result: z.infer<typeof SyncPushResponseItemSchema>,
): string | null {
  if (result.status !== "applied" || result.kind !== "removal.confirm")
    return null;
  const record = RemovalRecordSchema.safeParse(result.serverRecord);
  const request = RemovalConfirmSyncOpSchema.parse(op);
  if (
    !record.success ||
    record.data.spaceId !== request.spaceId ||
    result.entityId !== removalTarget(request.action).id ||
    !sameRemovalAction(request.action, record.data.action)
  )
    return null;
  if (request.basis.kind === "cached") {
    const rows = request.basis.rows;
    if (
      rows.filter((row) => row.kind === "highlight").length !==
        record.data.highlightCount ||
      rows.filter((row) => row.kind === "card").length !==
        record.data.cardCount ||
      rows.filter((row) => row.kind === "enrolment").length !==
        record.data.enrolmentCount
    )
      return null;
  }
  return record.data.appliedAt;
}

const CreatedHighlightServerRecordSchema = z.object({
  documentId: z.string().nullable().optional(),
  text: z.string().optional(),
  note: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  locationStart: z.string().nullable().optional(),
  provenance: z.string().nullable().optional(),
  attributedTo: z.string().nullable().optional(),
  attributedWork: z.string().nullable().optional(),
  attributedUrl: z.string().nullable().optional(),
  attributedLocator: z.string().nullable().optional(),
  convertedFromDocumentId: z.string().nullable().optional(),
  anchor: z.unknown().optional(),
  contentHash: z.string().optional(),
  syncSeq: z.number().int().nonnegative().optional(),
  syncXid: z.number().int().nonnegative().optional(),
  updatedAt: z.string().optional(),
});

const CreatedProjectServerRecordSchema = z.object({
  name: z.string().optional(),
  descriptionMarkdown: z.string().optional(),
  status: z.string().optional(),
  learningPaused: z.boolean().optional(),
  syncSeq: z.number().int().nonnegative().optional(),
  syncXid: z.number().int().nonnegative().optional(),
  updatedAt: z.string().optional(),
});

const AcknowledgedEnrolmentServerRecordSchema = z.object({
  id: z.string().min(1).optional(),
  highlightId: z.string().nullable().optional(),
  noteId: z.string().nullable().optional(),
  status: LearningEnrolmentStatusSchema.optional(),
  enrolledAt: z.string().min(1).optional(),
  syncSeq: z.number().int().nonnegative().optional(),
  syncXid: z.number().int().nonnegative().optional(),
  updatedAt: z.string().min(1).optional(),
});

const AcknowledgedBulkPauseServerRecordSchema = z.object({
  status: LearningEnrolmentStatusSchema.optional(),
  enrolmentIds: z.array(z.string().min(1)).optional(),
});

function resolveServerOrLocalIso(
  fallbackLocalIso: string,
  ...serverCandidates: readonly (string | undefined)[]
): string {
  let bestIso: string | null = null;
  let bestMs = Number.NaN;
  for (const candidate of serverCandidates) {
    if (candidate === undefined || candidate.length === 0) continue;
    const ms = Date.parse(candidate);
    if (Number.isFinite(ms) && (!Number.isFinite(bestMs) || ms > bestMs)) {
      bestMs = ms;
      bestIso = candidate;
    }
  }
  return bestIso ?? fallbackLocalIso;
}

const AcknowledgedProjectItemRecordSchema = z.object({
  id: z.string().min(1),
  spaceId: z.string().optional(),
  projectId: z.string().min(1),
  documentId: z.string().nullable().optional(),
  highlightId: z.string().nullable().optional(),
  noteId: z.string().nullable().optional(),
  syncSeq: z.number().int().nonnegative(),
  syncXid: z.number().int().nonnegative(),
  updatedAt: z.string().min(1),
  deletedAt: z.string().nullable().optional(),
});

const AcknowledgedProjectItemsServerRecordSchema = z.object({
  projectItems: z.array(AcknowledgedProjectItemRecordSchema).optional(),
});

function parseCanonicalProjectItemAcks(
  serverRecord: Record<string, unknown> | undefined,
  fallbackSpaceId: string,
) {
  if (serverRecord === undefined) return undefined;
  const parsed =
    AcknowledgedProjectItemsServerRecordSchema.safeParse(serverRecord);
  if (!parsed.success || parsed.data.projectItems === undefined) {
    return undefined;
  }
  return parsed.data.projectItems.map((row) => ({
    id: row.id,
    spaceId:
      row.spaceId !== undefined && row.spaceId.length > 0
        ? row.spaceId
        : fallbackSpaceId,
    projectId: row.projectId,
    documentId: row.documentId ?? null,
    highlightId: row.highlightId ?? null,
    noteId: row.noteId ?? null,
    syncSeq: row.syncSeq,
    syncXid: row.syncXid,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt ?? null,
  }));
}

function finalizeSucceededOutboxItem(params: {
  readonly store: LocalSpaceStore;
  readonly item: OutboxItem;
  readonly op?: TranslatedSyncPushOp | undefined;
  readonly activeSpaceId: string;
  readonly nowIso: string;
  readonly serverTime?: string | undefined;
  readonly entityId?: string | undefined;
  readonly replayed?: boolean | undefined;
  readonly deduplicated?: boolean | undefined;
  readonly resolvedToInbox?: boolean | undefined;
  readonly reviewAck?: AcknowledgedReviewResponse | undefined;
  readonly entityTarget?: AcknowledgedEntityTarget | null | undefined;
  readonly serverRecord?: Record<string, unknown> | undefined;
  readonly onAmbiguousLegacyProjectItemsReplay?: (() => void) | undefined;
}): AcknowledgedEntityRevision | null {
  const spaceId =
    params.item.space_id.length > 0
      ? params.item.space_id
      : params.activeSpaceId;
  if (
    params.op?.kind === "highlight.create" &&
    params.entityId !== undefined &&
    params.entityId.length > 0
  ) {
    const parsedOp = HighlightCreateSyncOpSchema.safeParse(params.op);
    if (parsedOp.success) {
      const parsedRecord =
        params.serverRecord !== undefined
          ? CreatedHighlightServerRecordSchema.safeParse(params.serverRecord)
          : null;
      const record = parsedRecord?.success ? parsedRecord.data : undefined;
      const authoritativeRevision =
        record !== undefined &&
        record.syncSeq !== undefined &&
        record.syncXid !== undefined &&
        typeof record.updatedAt === "string" &&
        record.updatedAt.length > 0
          ? {
              syncSeq: record.syncSeq,
              syncXid: record.syncXid,
              updatedAt: record.updatedAt,
            }
          : null;
      const resolvedAnchor =
        record !== undefined && record.anchor !== undefined
          ? record.anchor
          : (parsedOp.data.anchor ?? null);
      params.store.acknowledgeCreatedHighlightOutboxItem({
        outboxId: params.item.id,
        clientOpId: params.item.client_op_id ?? parsedOp.data.clientOpId,
        spaceId,
        entityId: params.entityId,
        documentId: record?.documentId ?? parsedOp.data.documentId,
        text: record?.text ?? parsedOp.data.text,
        note:
          record !== undefined && record.note !== undefined
            ? record.note
            : (parsedOp.data.note ?? null),
        color:
          record !== undefined && record.color !== undefined
            ? record.color
            : (parsedOp.data.color ?? null),
        locationStart:
          record !== undefined && record.locationStart !== undefined
            ? record.locationStart
            : (parsedOp.data.locationStart ?? null),
        anchorJson:
          resolvedAnchor !== null && resolvedAnchor !== undefined
            ? JSON.stringify(resolvedAnchor)
            : null,
        contentHash: record?.contentHash ?? `ack:${params.entityId}`,
        syncSeq: authoritativeRevision?.syncSeq ?? 0,
        syncXid: authoritativeRevision?.syncXid ?? 0,
        updatedAt: authoritativeRevision?.updatedAt ?? params.nowIso,
        hasAuthoritativeRevision: authoritativeRevision !== null,
        deduplicated: params.deduplicated === true,
        draftBaseNote: parsedOp.data.note ?? null,
      });
      return null;
    }
  }
  if (
    params.op?.kind === "highlight.standalone.create" &&
    params.entityId !== undefined &&
    params.entityId.length > 0
  ) {
    const parsedOp = StandaloneHighlightCreateSyncOpSchema.safeParse(params.op);
    if (parsedOp.success) {
      const parsedRecord =
        params.serverRecord !== undefined
          ? CreatedHighlightServerRecordSchema.safeParse(params.serverRecord)
          : null;
      const record = parsedRecord?.success ? parsedRecord.data : undefined;
      const authoritativeRevision =
        record !== undefined &&
        record.syncSeq !== undefined &&
        record.syncXid !== undefined &&
        typeof record.updatedAt === "string" &&
        record.updatedAt.length > 0
          ? {
              syncSeq: record.syncSeq,
              syncXid: record.syncXid,
              updatedAt: record.updatedAt,
            }
          : null;
      const canonicalProjectItems =
        params.resolvedToInbox !== true
          ? parseCanonicalProjectItemAcks(params.serverRecord, spaceId)
          : undefined;
      params.store.acknowledgeCreatedHighlightOutboxItem({
        outboxId: params.item.id,
        clientOpId: params.item.client_op_id ?? parsedOp.data.clientOpId,
        spaceId,
        entityId: params.entityId,
        documentId: null,
        text: record?.text ?? parsedOp.data.text,
        note:
          record !== undefined && record.note !== undefined
            ? record.note
            : (parsedOp.data.note ?? null),
        color:
          record !== undefined && record.color !== undefined
            ? record.color
            : (parsedOp.data.color ?? null),
        locationStart: null,
        provenance:
          record !== undefined && record.provenance !== undefined
            ? record.provenance
            : (parsedOp.data.provenance ?? "unverified"),
        attributedTo:
          record !== undefined && record.attributedTo !== undefined
            ? record.attributedTo
            : (parsedOp.data.attributedTo ?? null),
        attributedWork:
          record !== undefined && record.attributedWork !== undefined
            ? record.attributedWork
            : (parsedOp.data.attributedWork ?? null),
        attributedUrl:
          record !== undefined && record.attributedUrl !== undefined
            ? record.attributedUrl
            : (parsedOp.data.attributedUrl ?? null),
        attributedLocator:
          record !== undefined && record.attributedLocator !== undefined
            ? record.attributedLocator
            : (parsedOp.data.attributedLocator ?? null),
        convertedFromDocumentId:
          record !== undefined && record.convertedFromDocumentId !== undefined
            ? record.convertedFromDocumentId
            : null,
        anchorJson: null,
        contentHash: record?.contentHash ?? `ack:${params.entityId}`,
        syncSeq: authoritativeRevision?.syncSeq ?? 0,
        syncXid: authoritativeRevision?.syncXid ?? 0,
        updatedAt: authoritativeRevision?.updatedAt ?? params.nowIso,
        hasAuthoritativeRevision: authoritativeRevision !== null,
        deduplicated: params.deduplicated === true,
        draftBaseNote: parsedOp.data.note ?? null,
        ...(canonicalProjectItems !== undefined &&
        canonicalProjectItems.length > 0
          ? { canonicalProjectItems }
          : {}),
        ...(parsedOp.data.projectId !== undefined &&
        params.resolvedToInbox !== true
          ? {
              projectId: parsedOp.data.projectId,
              projectAttachedAt:
                params.replayed === true
                  ? "1970-01-01T00:00:00.000Z"
                  : resolveServerOrLocalIso(
                      params.nowIso,
                      params.serverTime,
                      params.deduplicated === true
                        ? undefined
                        : authoritativeRevision?.updatedAt,
                    ),
              projectAllowAfterTombstone: params.replayed !== true,
            }
          : {}),
      });
      return null;
    }
  }
  if (params.op?.kind === "highlight.delete") {
    const deleted = HighlightDeleteSyncOpSchema.parse(params.op);
    params.store.acknowledgeDeletedHighlightOutboxItem({
      outboxId: params.item.id,
      spaceId,
      entityId: deleted.id,
      ...(deleted.origin !== undefined && deleted.baseSyncSeq !== undefined
        ? { version: { origin: deleted.origin, syncSeq: deleted.baseSyncSeq } }
        : {}),
      deletedAtIso: params.nowIso,
    });
    return null;
  }
  if (
    params.op?.kind === "project.create" &&
    params.entityId !== undefined &&
    params.entityId.length > 0
  ) {
    const parsedOp = ProjectCreateSyncOpSchema.safeParse(params.op);
    if (parsedOp.success) {
      const parsedRecord =
        params.serverRecord !== undefined
          ? CreatedProjectServerRecordSchema.safeParse(params.serverRecord)
          : null;
      const record = parsedRecord?.success ? parsedRecord.data : undefined;
      params.store.acknowledgeCreatedProjectOutboxItem({
        outboxId: params.item.id,
        clientOpId: params.item.client_op_id ?? parsedOp.data.clientOpId,
        spaceId,
        entityId: params.entityId,
        name: record?.name ?? parsedOp.data.name,
        descriptionMarkdown:
          record?.descriptionMarkdown ?? parsedOp.data.descriptionMarkdown,
        status: record?.status ?? "active",
        learningPaused: record?.learningPaused ?? false,
        syncSeq: record?.syncSeq ?? 0,
        syncXid: record?.syncXid ?? 0,
        updatedAt: record?.updatedAt ?? params.nowIso,
      });
      return null;
    }
  }
  if (params.op?.kind === "project.delete") {
    const parsedOp = ProjectDeleteSyncOpSchema.safeParse(params.op);
    if (parsedOp.success) {
      params.store.acknowledgeDeletedProjectOutboxItem({
        outboxId: params.item.id,
        spaceId,
        entityId: parsedOp.data.id,
        deletedAtIso: resolveServerOrLocalIso(params.nowIso, params.serverTime),
      });
      return null;
    }
  }
  if (params.op?.kind === "project.items.add") {
    const parsedOp = ProjectItemsAddSyncOpSchema.safeParse(params.op);
    if (parsedOp.success) {
      const canonicalProjectItems = parseCanonicalProjectItemAcks(
        params.serverRecord,
        spaceId,
      );
      params.store.acknowledgeProjectItemsOutboxItem({
        outboxId: params.item.id,
        spaceId,
        projectId: parsedOp.data.projectId,
        mode: "add",
        items: parsedOp.data.items,
        acknowledgedAtIso: resolveServerOrLocalIso(
          params.nowIso,
          params.serverTime,
        ),
        replayed: params.replayed === true,
        ...(canonicalProjectItems !== undefined
          ? { canonicalProjectItems }
          : {}),
        ...(params.onAmbiguousLegacyProjectItemsReplay !== undefined
          ? {
              onAmbiguousLegacyReplay:
                params.onAmbiguousLegacyProjectItemsReplay,
            }
          : {}),
      });
      return null;
    }
  }
  if (params.op?.kind === "project.items.remove") {
    const parsedOp = ProjectItemsRemoveSyncOpSchema.safeParse(params.op);
    if (parsedOp.success) {
      const canonicalProjectItems = parseCanonicalProjectItemAcks(
        params.serverRecord,
        spaceId,
      );
      params.store.acknowledgeProjectItemsOutboxItem({
        outboxId: params.item.id,
        spaceId,
        projectId: parsedOp.data.projectId,
        mode: "remove",
        items: parsedOp.data.items,
        acknowledgedAtIso: resolveServerOrLocalIso(
          params.nowIso,
          params.serverTime,
        ),
        replayed: params.replayed === true,
        ...(canonicalProjectItems !== undefined
          ? { canonicalProjectItems }
          : {}),
        ...(params.onAmbiguousLegacyProjectItemsReplay !== undefined
          ? {
              onAmbiguousLegacyReplay:
                params.onAmbiguousLegacyProjectItemsReplay,
            }
          : {}),
      });
      return null;
    }
  }
  if (params.op?.kind === "learning.enrolment.set") {
    const parsedOp = LearningEnrolmentSetSyncOpSchema.safeParse(params.op);
    if (parsedOp.success) {
      const parsedRecord =
        params.serverRecord !== undefined
          ? AcknowledgedEnrolmentServerRecordSchema.safeParse(
              params.serverRecord,
            )
          : null;
      const record = parsedRecord?.success ? parsedRecord.data : undefined;
      const highlightId =
        record?.highlightId !== undefined
          ? record.highlightId
          : parsedOp.data.subject.kind === "highlight"
            ? parsedOp.data.subject.highlightId
            : null;
      const noteId =
        record?.noteId !== undefined
          ? record.noteId
          : parsedOp.data.subject.kind === "note"
            ? parsedOp.data.subject.noteId
            : null;
      const resolvedEntityId =
        record?.id ??
        (params.entityId !== undefined && params.entityId.length > 0
          ? params.entityId
          : undefined);
      return params.store.acknowledgeLearningEnrolmentOutboxItem({
        outboxId: params.item.id,
        enrolmentId: parsedOp.data.enrolmentId,
        spaceId,
        ...(resolvedEntityId !== undefined
          ? { entityId: resolvedEntityId }
          : {}),
        highlightId,
        noteId,
        status: record?.status ?? parsedOp.data.status,
        enrolledAt: record?.enrolledAt ?? params.nowIso,
        syncSeq: record?.syncSeq ?? 0,
        syncXid: record?.syncXid ?? 0,
        updatedAt: record?.updatedAt ?? params.nowIso,
        acknowledgedAtIso: params.nowIso,
        hasServerUpdatedAt: record?.updatedAt !== undefined,
        ...(parsedOp.data.baseSyncSeq !== undefined
          ? { baseSyncSeq: parsedOp.data.baseSyncSeq }
          : {}),
        ...(parsedOp.data.baseUpdatedAt !== undefined
          ? { baseUpdatedAt: parsedOp.data.baseUpdatedAt }
          : {}),
      });
    }
  }
  if (params.op?.kind === "learning.enrolment.bulk_pause") {
    const parsedOp = LearningEnrolmentBulkPauseSyncOpSchema.safeParse(
      params.op,
    );
    if (parsedOp.success) {
      const parsedRecord =
        params.serverRecord !== undefined
          ? AcknowledgedBulkPauseServerRecordSchema.safeParse(
              params.serverRecord,
            )
          : null;
      const record = parsedRecord?.success ? parsedRecord.data : undefined;
      params.store.acknowledgeBulkPauseEnrolmentsOutboxItem({
        outboxId: params.item.id,
        enrolmentIds: record?.enrolmentIds ?? [],
        status: record?.status ?? parsedOp.data.status,
        updatedAt: params.nowIso,
      });
      return null;
    }
  }
  if (
    params.item.kind === "submit_review" ||
    params.item.kind === "recall.review" ||
    params.item.kind === "review.event.record"
  ) {
    const cardId = parseReviewOutboxCardId(params.item.payload_json);
    if (cardId !== undefined) {
      params.store.acknowledgeReviewOutboxItem({
        outboxId: params.item.id,
        cardId,
        spaceId,
        acknowledgedAtIso: params.nowIso,
        ...(params.reviewAck?.cardUpdate !== undefined
          ? { cardUpdate: params.reviewAck.cardUpdate }
          : {}),
        ...(params.reviewAck?.reviewedCursor !== undefined
          ? { reviewedCursor: params.reviewAck.reviewedCursor }
          : {}),
        ...(params.reviewAck?.deduplicated !== undefined
          ? { deduplicated: params.reviewAck.deduplicated }
          : {}),
      });
      return null;
    }
  }
  if (params.entityTarget !== undefined && params.entityTarget !== null) {
    const baseSyncSeq =
      params.op !== undefined &&
      typeof params.op.baseSyncSeq === "number" &&
      Number.isFinite(params.op.baseSyncSeq)
        ? params.op.baseSyncSeq
        : undefined;
    const baseUpdatedAt =
      params.op !== undefined &&
      typeof params.op.baseUpdatedAt === "string" &&
      params.op.baseUpdatedAt.length > 0
        ? params.op.baseUpdatedAt
        : undefined;
    return params.store.acknowledgeEntityOutboxItem({
      outboxId: params.item.id,
      spaceId,
      target: params.entityTarget,
      acknowledgedAtIso: params.nowIso,
      ...(baseSyncSeq !== undefined ? { baseSyncSeq } : {}),
      ...(baseUpdatedAt !== undefined ? { baseUpdatedAt } : {}),
      ...(params.serverRecord !== undefined
        ? { serverRecord: params.serverRecord }
        : {}),
    });
  }
  params.store.deleteOutboxItem(params.item.id);
  return null;
}

export type OutboxReplyAction =
  | { readonly kind: "succeeded" }
  | {
      readonly kind: "auth_required";
      readonly status: 401 | 403;
      readonly reason: string;
    }
  | {
      readonly kind: "retry_backoff";
      readonly status: number;
      readonly reason: string;
    }
  | {
      readonly kind: "failed";
      readonly status: number;
      readonly reason: string;
    };

export interface SyncFailed {
  readonly kind: "sync_failed";
  readonly status: number;
  readonly message: string;
}

export interface OutboxReport {
  readonly flushedCount: number;
  readonly failedCount: number;
  readonly queuedCount: number;
  readonly requiresSignIn: boolean;
}

export interface PullPagesOptions {
  readonly store: LocalSpaceStore;
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly fetchFn?: SyncFetch;
  readonly signal?: AbortSignal;
  readonly limit?: number;
  readonly maxPages?: number;
}

export interface PullPagesResult {
  readonly stats: SyncCursorState;
  readonly cursor: SyncCursor;
  readonly pagesPulled: number;
  readonly requiresSignIn: boolean;
  readonly authErrorStatus?: 401 | 403;
}

export interface FlushOutboxOptions {
  readonly store: LocalSpaceStore;
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly spaceId?: string;
  readonly fetchFn?: SyncFetch;
  readonly signal?: AbortSignal;
  readonly nowIso?: string;
}

export interface SyncSession {
  readonly store: LocalSpaceStore;
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly spaceId?: string;
  readonly fetchFn?: SyncFetch;
  readonly signal?: AbortSignal;
  readonly nowIso?: string;
  readonly limit?: number;
  readonly maxPages?: number;
}

export interface PulledSession {
  readonly session: SyncSession;
  readonly pull: PullPagesResult;
}

export interface SyncCycleReport {
  readonly pull: PullPagesResult;
  readonly outbox: OutboxReport;
}

export async function readResponseReason(resp: Response): Promise<string> {
  const prefix = `HTTP ${String(resp.status)}`;
  try {
    const rawText = (await resp.text()).trim();
    if (rawText.length === 0) return prefix;
    try {
      const parsed = ErrorPayloadSchema.safeParse(JSON.parse(rawText));
      if (parsed.success) {
        const detail = parsed.data.message ?? parsed.data.error;
        if (detail !== undefined) {
          return `${prefix}: ${detail}`;
        }
      }
    } catch {
      return `${prefix}: ${rawText.slice(0, 200)}`;
    }
    return `${prefix}: ${rawText.slice(0, 200)}`;
  } catch {
    return prefix;
  }
}

export function classifyOutboxReply(
  status: number,
  reason: string,
): OutboxReplyAction {
  if (status >= 200 && status < 300) {
    return { kind: "succeeded" };
  }
  if (status === 401 || status === 403) {
    return { kind: "auth_required", status, reason };
  }
  if (status === 402 || status === 408 || status === 429 || status >= 500) {
    return { kind: "retry_backoff", status, reason };
  }
  if (status >= 400 && status < 500) {
    return { kind: "failed", status, reason };
  }
  return { kind: "retry_backoff", status, reason };
}

export function computeOutboxBackoffMs(
  attemptCount: number,
  retryAfterHeader?: string | null,
): number {
  if (retryAfterHeader !== undefined && retryAfterHeader !== null) {
    const seconds = Number.parseInt(retryAfterHeader.trim(), 10);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(seconds * 1_000, OUTBOX_MAX_BACKOFF_MS);
    }
  }
  const exponent = Math.min(
    Math.max(0, attemptCount),
    OUTBOX_MAX_BACKOFF_ATTEMPTS,
  );
  return Math.min(
    OUTBOX_BASE_BACKOFF_MS * 2 ** exponent,
    OUTBOX_MAX_BACKOFF_MS,
  );
}

export function computeNextAttemptIso(
  nowIso: string,
  attemptCount: number,
  retryAfterHeader?: string | null,
): string {
  const nowMs = Date.parse(nowIso);
  const baseMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const delayMs = computeOutboxBackoffMs(attemptCount, retryAfterHeader);
  return new Date(baseMs + delayMs).toISOString();
}

class SyncClientAbortedError extends Error {
  constructor() {
    super("Sync aborted");
    this.name = "SyncClientAbortedError";
  }
}

const EMPTY_SYNC_CURSOR_STATE: SyncCursorState = {
  cursorSeq: 0,
  documentsCount: 0,
  highlightsCount: 0,
  notesCount: 0,
};

function raceWithAbortSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal === undefined) {
    return promise;
  }
  if (signal.aborted) {
    void promise.then(
      () => undefined,
      () => undefined,
    );
    return Promise.reject(new SyncClientAbortedError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new SyncClientAbortedError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function pullSpacePages(
  options: PullPagesOptions,
): Promise<PullPagesResult> {
  if (options.signal?.aborted) {
    return {
      stats: EMPTY_SYNC_CURSOR_STATE,
      cursor: { xid: 0, seq: 0 },
      pagesPulled: 0,
      requiresSignIn: false,
    };
  }
  const fetchFn: SyncFetch =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const base = options.apiBaseUrl.replace(/\/$/, "");
  const limit = options.limit ?? 200;
  const maxPages = options.maxPages ?? 1_000;

  let cursor = options.store.getSyncCursor();
  let stats = options.store.getStats();
  let pagesPulled = 0;

  while (pagesPulled < maxPages) {
    if (options.signal?.aborted) {
      return { stats, cursor, pagesPulled, requiresSignIn: false };
    }
    let resp: Response;
    try {
      resp = await raceWithAbortSignal(
        fetchFn(
          `${base}/v1/sync/pull?sinceXid=${cursor.xid}&sinceSeq=${cursor.seq}&limit=${limit}`,
          {
            headers: {
              authorization: `Bearer ${options.authToken}`,
            },
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
          },
        ),
        options.signal,
      );
    } catch (error) {
      if (options.signal?.aborted || error instanceof SyncClientAbortedError) {
        return { stats, cursor, pagesPulled, requiresSignIn: false };
      }
      throw error;
    }
    if (options.signal?.aborted) {
      return { stats, cursor, pagesPulled, requiresSignIn: false };
    }
    if (resp.status === 401 || resp.status === 403) {
      return {
        stats,
        cursor,
        pagesPulled,
        requiresSignIn: true,
        authErrorStatus: resp.status,
      };
    }
    if (!resp.ok) {
      throw new Error(`Sync pull failed with HTTP ${resp.status}`);
    }
    let rawDelta: unknown;
    try {
      rawDelta = await raceWithAbortSignal(resp.json(), options.signal);
    } catch (error) {
      if (options.signal?.aborted || error instanceof SyncClientAbortedError) {
        return { stats, cursor, pagesPulled, requiresSignIn: false };
      }
      throw error;
    }
    if (options.signal?.aborted) {
      return { stats, cursor, pagesPulled, requiresSignIn: false };
    }
    const delta = SyncDeltaPayloadSchema.parse(rawDelta);
    stats = options.store.applyDelta(delta);
    pagesPulled += 1;
    const nextCursor = options.store.getSyncCursor();
    if (!delta.hasMore) {
      return { stats, cursor: nextCursor, pagesPulled, requiresSignIn: false };
    }
    if (compareSyncCursor(nextCursor, cursor) <= 0) {
      throw new Error(
        "Sync pull cursor did not advance while hasMore was true",
      );
    }
    cursor = nextCursor;
  }

  throw new Error(`Sync pull exceeded maximum page limit (${maxPages})`);
}

export async function pullMobileDelta(
  options: PullPagesOptions,
): Promise<PullPagesResult> {
  return pullSpacePages(options);
}

export async function flushOutbox(
  options: FlushOutboxOptions,
): Promise<OutboxReport> {
  if (options.signal?.aborted) {
    return {
      flushedCount: 0,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    };
  }
  const fetchFn: SyncFetch =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const base = options.apiBaseUrl.replace(/\/$/, "");
  const initialSpaceId = options.store.getActiveSpaceId();
  const activeSpaceId = options.spaceId ?? initialSpaceId ?? "";
  const owner = options.store.getVerifiedUserId();
  const sessionChanged = () =>
    options.store.isClosed?.() === true ||
    options.store.getActiveSpaceId() !== initialSpaceId ||
    options.store.getVerifiedUserId() !== owner;
  if (initialSpaceId !== null && activeSpaceId !== initialSpaceId) {
    return {
      flushedCount: 0,
      failedCount: 0,
      queuedCount: options.store.countPendingOutbox(activeSpaceId),
      requiresSignIn: false,
    };
  }
  if (activeSpaceId.length > 0) {
    options.store.assignUnassignedOutboxSpace(activeSpaceId);
  }
  const nowIso = options.nowIso ?? new Date().toISOString();
  const items = options.store.listOutbox({
    spaceId: activeSpaceId,
    status: "queued",
  });

  let flushedCount = 0;
  let failedCount = 0;
  let queuedCount = 0;
  let requiresSignIn = false;
  let needsLegacyProjectItemsReconcile = false;

  const readyEntries: {
    readonly item: OutboxItem;
    readonly op: TranslatedSyncPushOp | null;
  }[] = [];
  const readyIdSet = new Set<string>();
  const deferredEntityKeys = new Set<string>();

  for (const item of items) {
    if (options.signal?.aborted) {
      return { flushedCount, failedCount, queuedCount, requiresSignIn };
    }
    if (options.store.isDeduplicatedDeleteProtected(item.id)) {
      const protectedReason =
        item.error_reason !== null &&
        item.error_reason.startsWith(DEDUPLICATED_HIGHLIGHT_PROTECTED_PREFIX)
          ? item.error_reason
          : deduplicatedProtectedReasonForOp(item.kind);
      options.store.markFailed(item.id, protectedReason);
      failedCount += 1;
      continue;
    }
    if (item.awaiting_revision !== 0) {
      queuedCount += 1;
      continue;
    }
    if (item.depends_on_op_id !== null) {
      const isDue =
        item.next_attempt_at === null || item.next_attempt_at <= nowIso;
      if (!isDue || !readyIdSet.has(item.depends_on_op_id)) {
        queuedCount += 1;
        continue;
      }
      const normalizedItem: OutboxItem =
        item.client_op_id === null ||
        needsGeneratedClientOpId(item.client_op_id, item.kind)
          ? {
              ...item,
              client_op_id: options.store.assignOutboxClientOpId(
                item.id,
                createClientOpId(),
              ),
            }
          : item;
      readyEntries.push({ item: normalizedItem, op: null });
      readyIdSet.add(normalizedItem.id);
      continue;
    }
    const entityKey = lwwEntityKeyForOutboxItem(item);
    const isDue =
      item.next_attempt_at === null || item.next_attempt_at <= nowIso;
    if (!isDue) {
      if (entityKey !== null) {
        deferredEntityKeys.add(entityKey);
      }
      continue;
    }
    if (entityKey !== null && deferredEntityKeys.has(entityKey)) {
      queuedCount += 1;
      continue;
    }
    const normalizedItem: OutboxItem =
      item.client_op_id === null ||
      needsGeneratedClientOpId(item.client_op_id, item.kind)
        ? {
            ...item,
            client_op_id: options.store.assignOutboxClientOpId(
              item.id,
              createClientOpId(),
            ),
          }
        : item;
    const translated = translateOutboxItemToSyncPushOp(normalizedItem);
    if (!translated.ok) {
      options.store.markFailed(normalizedItem.id, translated.reason);
      failedCount += 1;
      continue;
    }
    readyEntries.push({ item: normalizedItem, op: translated.op });
    readyIdSet.add(normalizedItem.id);
  }

  const causalChains = loadCausalChainsFromStore(options.store, activeSpaceId);
  if (causalChains.size > 0 && !options.signal?.aborted) {
    rebaseQueuedOutboxEntries(
      options.store,
      activeSpaceId,
      readyEntries,
      0,
      causalChains,
    );
  }

  const referencedHighlightIdsForOp = (
    op: TranslatedSyncPushOp,
  ): readonly string[] => {
    switch (op.kind) {
      case "highlight.update":
      case "highlight.standalone.update":
      case "highlight.delete":
        return typeof op.id === "string" && op.id.length > 0 ? [op.id] : [];
      case "project.items.add":
      case "project.items.remove": {
        if (!Array.isArray(op.items)) return [];
        const ids: string[] = [];
        for (const item of op.items) {
          const parsed = JsonRecordSchema.safeParse(item);
          if (
            parsed.success &&
            parsed.data.kind === "highlight" &&
            typeof parsed.data.highlightId === "string" &&
            parsed.data.highlightId.length > 0
          ) {
            ids.push(parsed.data.highlightId);
          }
        }
        return ids;
      }
      case "learning.enrolment.set": {
        const subject = JsonRecordSchema.safeParse(op.subject);
        if (
          subject.success &&
          subject.data.kind === "highlight" &&
          typeof subject.data.highlightId === "string" &&
          subject.data.highlightId.length > 0
        ) {
          return [subject.data.highlightId];
        }
        return [];
      }
      default:
        return [];
    }
  };

  let offset = 0;
  while (offset < readyEntries.length) {
    if (options.signal?.aborted || sessionChanged()) {
      break;
    }
    const chunk: {
      readonly item: OutboxItem;
      readonly op: TranslatedSyncPushOp;
    }[] = [];
    const chunkIdSet = new Set<string>();
    const chunkHighlightMutationIds = new Set<string>();
    const chunkHighlightReferencedIds = new Set<string>();
    const chunkEnd = Math.min(
      readyEntries.length,
      offset + SYNC_PUSH_MAX_BATCH_SIZE,
    );
    let consumed = offset;
    while (consumed < chunkEnd) {
      const candidate = readyEntries[consumed];
      if (candidate === undefined) {
        consumed += 1;
        continue;
      }
      const refreshed = options.store.getOutboxItem(candidate.item.id);
      if (refreshed === null) {
        consumed += 1;
        continue;
      }
      if (
        (refreshed.supersedes_op_id !== null &&
          chunkIdSet.has(refreshed.supersedes_op_id)) ||
        (refreshed.depends_on_op_id !== null &&
          chunkIdSet.has(refreshed.depends_on_op_id))
      ) {
        break;
      }
      if (refreshed.status === "failed") {
        failedCount += 1;
        consumed += 1;
        continue;
      }
      if (refreshed.status !== "queued") {
        consumed += 1;
        continue;
      }
      if (
        refreshed.depends_on_op_id !== null ||
        refreshed.awaiting_revision !== 0
      ) {
        queuedCount += 1;
        consumed += 1;
        continue;
      }
      if (
        refreshed.supersedes_op_id !== null &&
        options.store.getOutboxItem(refreshed.supersedes_op_id) !== null
      ) {
        queuedCount += 1;
        consumed += 1;
        continue;
      }
      if (
        refreshed.next_attempt_at !== null &&
        refreshed.next_attempt_at > nowIso
      ) {
        consumed += 1;
        continue;
      }
      let activeEntry: {
        readonly item: OutboxItem;
        readonly op: TranslatedSyncPushOp;
      };
      if (
        candidate.op === null ||
        refreshed.payload_json !== candidate.item.payload_json ||
        refreshed.client_op_id !== candidate.item.client_op_id ||
        refreshed.kind !== candidate.item.kind
      ) {
        const translated = translateOutboxItemToSyncPushOp(refreshed);
        if (!translated.ok) {
          options.store.markFailed(refreshed.id, translated.reason);
          failedCount += 1;
          consumed += 1;
          continue;
        }
        activeEntry = { item: refreshed, op: translated.op };
      } else {
        activeEntry = { item: refreshed, op: candidate.op };
      }
      if (
        activeEntry.op.kind === "removal.confirm" &&
        (owner === null ||
          initialSpaceId === null ||
          activeEntry.op.spaceId !== activeSpaceId)
      ) {
        queuedCount += 1;
        consumed += 1;
        continue;
      }
      if (options.store.isDeduplicatedDeleteProtected(activeEntry.item.id)) {
        const protectedReason =
          activeEntry.item.error_reason !== null &&
          activeEntry.item.error_reason.startsWith(
            DEDUPLICATED_HIGHLIGHT_PROTECTED_PREFIX,
          )
            ? activeEntry.item.error_reason
            : deduplicatedProtectedReasonForOp(activeEntry.item.kind);
        options.store.markFailed(activeEntry.item.id, protectedReason);
        failedCount += 1;
        consumed += 1;
        continue;
      }
      if (
        (activeEntry.op.kind === "highlight.update" ||
          activeEntry.op.kind === "highlight.standalone.update" ||
          activeEntry.op.kind === "highlight.delete") &&
        typeof activeEntry.op.id === "string" &&
        (chunkHighlightMutationIds.has(activeEntry.op.id) ||
          (activeEntry.op.kind === "highlight.delete" &&
            chunkHighlightReferencedIds.has(activeEntry.op.id)))
      ) {
        break;
      }
      const entityKey = lwwEntityKeyForTranslatedOp(activeEntry.op);
      if (entityKey !== null && deferredEntityKeys.has(entityKey)) {
        queuedCount += 1;
        consumed += 1;
        continue;
      }
      if (
        (activeEntry.op.kind === "highlight.update" ||
          activeEntry.op.kind === "highlight.standalone.update" ||
          activeEntry.op.kind === "highlight.delete") &&
        typeof activeEntry.op.id === "string"
      ) {
        chunkHighlightMutationIds.add(activeEntry.op.id);
      }
      for (const hlId of referencedHighlightIdsForOp(activeEntry.op)) {
        chunkHighlightReferencedIds.add(hlId);
      }
      chunk.push(activeEntry);
      chunkIdSet.add(activeEntry.item.id);
      consumed += 1;
    }
    offset = consumed;
    if (chunk.length === 0) {
      continue;
    }
    const chunkIds = chunk.map((entry) => entry.item.id);
    options.store.markOutboxInFlight(chunkIds);
    try {
      options.store.markOutboxDispatched(chunkIds);
      const resp = await raceWithAbortSignal(
        fetchFn(`${base}/v1/sync/push`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${options.authToken}`,
          },
          body: JSON.stringify({ ops: chunk.map((entry) => entry.op) }),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        }),
        options.signal,
      );
      if (options.signal?.aborted || sessionChanged()) {
        queuedCount += chunk.length;
        break;
      }

      if (resp.ok) {
        const rawText = (
          await raceWithAbortSignal(resp.text(), options.signal)
        ).trim();
        if (options.signal?.aborted || sessionChanged()) {
          break;
        }
        let parsedPush: z.infer<typeof SyncPushResponseSchema> | null = null;
        if (rawText.length > 0) {
          try {
            const candidate = SyncPushResponseSchema.safeParse(
              JSON.parse(rawText),
            );
            if (candidate.success) {
              parsedPush = candidate.data;
            }
          } catch {
            parsedPush = null;
          }
        }
        if (parsedPush === null) {
          for (const entry of chunk) {
            if (options.signal?.aborted) break;
            const nextAttempt = computeNextAttemptIso(
              nowIso,
              entry.item.attempt_count,
            );
            options.store.scheduleRetry(
              entry.item.id,
              nextAttempt,
              "Invalid sync.push response payload",
            );
            queuedCount += 1;
          }
          break;
        }

        const resultsByOpId = new Map(
          parsedPush.results.map((entry) => [entry.clientOpId, entry]),
        );

        for (const entry of chunk) {
          if (options.signal?.aborted) {
            break;
          }
          const opResult = resultsByOpId.get(entry.op.clientOpId);
          if (
            opResult === undefined ||
            !matchesHighlightReceipt(entry.op, opResult, activeSpaceId) ||
            (entry.op.kind === "removal.confirm" &&
              ((opResult.kind !== undefined &&
                opResult.kind !== entry.op.kind) ||
                parsedPush.results.filter(
                  (result) => result.clientOpId === entry.op.clientOpId,
                ).length !== 1))
          ) {
            const nextAttempt = computeNextAttemptIso(
              nowIso,
              entry.item.attempt_count,
            );
            options.store.scheduleRetry(
              entry.item.id,
              nextAttempt,
              opResult === undefined
                ? "Missing op result in sync.push response"
                : "Mismatched sync.push receipt",
            );
            const missingKey = lwwEntityKeyForTranslatedOp(entry.op);
            if (missingKey !== null) {
              deferredEntityKeys.add(missingKey);
            }
            queuedCount += 1;
            continue;
          }

          switch (opResult.status) {
            case "applied": {
              if (entry.op.kind === "removal.confirm") {
                const appliedAt = acceptedRemoval(entry.op, opResult);
                if (appliedAt === null) {
                  options.store.scheduleRetry(
                    entry.item.id,
                    computeNextAttemptIso(nowIso, entry.item.attempt_count),
                    "Invalid removal receipt",
                  );
                  queuedCount += 1;
                } else if (
                  options.store.acknowledgeRemovalOutboxItem(
                    entry.item,
                    appliedAt,
                  )
                ) {
                  flushedCount += 1;
                } else {
                  queuedCount += 1;
                }
                break;
              }
              const reviewAck =
                entry.item.kind === "submit_review" ||
                entry.item.kind === "recall.review" ||
                entry.item.kind === "review.event.record"
                  ? extractReviewAckFromOpResult(opResult)
                  : undefined;
              const rawEntityTarget = lwwEntityTargetForTranslatedOp(entry.op);
              const entityTarget =
                rawEntityTarget !== null &&
                rawEntityTarget.kind === "note" &&
                rawEntityTarget.id === undefined &&
                typeof opResult.entityId === "string" &&
                opResult.entityId.length > 0
                  ? { ...rawEntityTarget, id: opResult.entityId }
                  : rawEntityTarget;
              const normalizedServerRecord =
                opResult.serverRecord !== undefined &&
                opResult.serverRecord.id === undefined &&
                typeof opResult.entityId === "string" &&
                opResult.entityId.length > 0
                  ? { ...opResult.serverRecord, id: opResult.entityId }
                  : opResult.serverRecord;
              const persistedRevision = finalizeSucceededOutboxItem({
                store: options.store,
                item: entry.item,
                op: entry.op,
                activeSpaceId,
                nowIso,
                serverTime: parsedPush.serverTime,
                entityId: opResult.entityId ?? undefined,
                replayed: opResult.replayed,
                deduplicated: opResult.deduplicated,
                resolvedToInbox: opResult.resolvedToInbox,
                reviewAck,
                entityTarget,
                serverRecord: normalizedServerRecord,
                onAmbiguousLegacyProjectItemsReplay: () => {
                  needsLegacyProjectItemsReconcile = true;
                },
              });
              if (entityTarget !== null) {
                const entityKey = formatAcknowledgedEntityKey(entityTarget);
                if (persistedRevision !== null) {
                  causalChains.set(
                    entityKey,
                    revisionToCausalChain(persistedRevision),
                  );
                } else {
                  causalChains.delete(entityKey);
                }
              }
              const deletedKey = deleteEntityKeyForTranslatedOp(entry.op);
              if (deletedKey !== null) {
                options.store.clearAcknowledgedEntityRevision(deletedKey);
                causalChains.delete(deletedKey);
              }
              flushedCount += 1;
              break;
            }
            case "conflict": {
              options.store.markFailed(
                entry.item.id,
                `${opResult.reason}: ${opResult.message}`,
              );
              if (opResult.reason === "stale_base") {
                const conflictKey = lwwEntityKeyForTranslatedOp(entry.op);
                const parsedServer =
                  opResult.serverRecord !== undefined
                    ? ServerRecordRevisionSchema.safeParse(
                        opResult.serverRecord,
                      )
                    : null;
                if (
                  conflictKey !== null &&
                  parsedServer?.success === true &&
                  (parsedServer.data.syncSeq !== undefined ||
                    parsedServer.data.updatedAt !== undefined)
                ) {
                  options.store.clearAcknowledgedEntityRevision(conflictKey, {
                    syncSeq: parsedServer.data.syncSeq,
                    updatedAt: parsedServer.data.updatedAt,
                  });
                  const remaining = options.store
                    .listAcknowledgedEntityRevisions(
                      activeSpaceId.length > 0 ? activeSpaceId : undefined,
                    )
                    .find((rev) => rev.entityKey === conflictKey);
                  if (remaining === undefined) {
                    causalChains.delete(conflictKey);
                  }
                }
              }
              failedCount += 1;
              break;
            }
            case "rejected": {
              if (opResult.reason === "forbidden_scope") {
                const nextAttempt = computeNextAttemptIso(
                  nowIso,
                  entry.item.attempt_count,
                );
                options.store.scheduleRetry(
                  entry.item.id,
                  nextAttempt,
                  `forbidden_scope: ${opResult.message}`,
                );
                const forbiddenKey = lwwEntityKeyForTranslatedOp(entry.op);
                if (forbiddenKey !== null) {
                  deferredEntityKeys.add(forbiddenKey);
                }
                queuedCount += 1;
                requiresSignIn = true;
              } else {
                options.store.markFailed(
                  entry.item.id,
                  `${opResult.reason}: ${opResult.message}`,
                );
                if (opResult.reason === "not_found") {
                  const missingKey = lwwEntityKeyForTranslatedOp(entry.op);
                  if (missingKey !== null) {
                    options.store.clearAcknowledgedEntityRevision(missingKey);
                    causalChains.delete(missingKey);
                  }
                }
                failedCount += 1;
              }
              break;
            }
            default: {
              const unhandled: never = opResult;
              return unhandled;
            }
          }
        }
        if (!options.signal?.aborted) {
          rebaseQueuedOutboxEntries(
            options.store,
            activeSpaceId,
            readyEntries,
            offset,
            causalChains,
          );
        }
        continue;
      }

      const reason = await raceWithAbortSignal(
        readResponseReason(resp),
        options.signal,
      );
      if (options.signal?.aborted || sessionChanged()) {
        break;
      }
      const action = classifyOutboxReply(resp.status, reason);

      switch (action.kind) {
        case "succeeded":
          for (const entry of chunk) {
            if (options.signal?.aborted) break;
            finalizeSucceededOutboxItem({
              store: options.store,
              item: entry.item,
              activeSpaceId,
              nowIso,
            });
            flushedCount += 1;
          }
          break;
        case "failed":
          for (const entry of chunk) {
            if (options.signal?.aborted) break;
            options.store.markFailed(entry.item.id, action.reason);
            failedCount += 1;
          }
          break;
        case "auth_required": {
          for (const entry of chunk) {
            if (options.signal?.aborted) break;
            const nextAttempt = computeNextAttemptIso(
              nowIso,
              entry.item.attempt_count,
            );
            options.store.scheduleRetry(
              entry.item.id,
              nextAttempt,
              action.reason,
            );
            queuedCount += 1;
          }
          requiresSignIn = true;
          return { flushedCount, failedCount, queuedCount, requiresSignIn };
        }
        case "retry_backoff": {
          const retryAfter = resp.headers.get("retry-after");
          for (const entry of chunk) {
            if (options.signal?.aborted) break;
            const nextAttempt = computeNextAttemptIso(
              nowIso,
              entry.item.attempt_count,
              retryAfter,
            );
            options.store.scheduleRetry(
              entry.item.id,
              nextAttempt,
              action.reason,
            );
            queuedCount += 1;
          }
          return { flushedCount, failedCount, queuedCount, requiresSignIn };
        }
        default: {
          const unhandled: never = action;
          return unhandled;
        }
      }
    } catch (error) {
      if (
        options.signal?.aborted ||
        error instanceof SyncClientAbortedError ||
        sessionChanged()
      ) {
        break;
      }
      const reason =
        error instanceof Error ? error.message : "Network request failed";
      for (const entry of chunk) {
        if (options.signal?.aborted) break;
        const pending = options.store.getOutboxItem(entry.item.id);
        if (
          pending?.status !== "queued" ||
          pending.client_op_id !== entry.item.client_op_id ||
          pending.attempt_count !== entry.item.attempt_count
        )
          continue;
        const nextAttempt = computeNextAttemptIso(
          nowIso,
          entry.item.attempt_count,
        );
        options.store.scheduleRetry(entry.item.id, nextAttempt, reason);
        queuedCount += 1;
      }
      break;
    } finally {
      options.store.clearOutboxInFlight(chunkIds);
    }
  }

  if (
    needsLegacyProjectItemsReconcile &&
    !options.signal?.aborted &&
    options.store.isClosed?.() !== true &&
    (activeSpaceId.length === 0 ||
      options.store.getActiveSpaceId() === activeSpaceId)
  ) {
    try {
      const reconciled = await pullSpacePages({
        store: options.store,
        apiBaseUrl: options.apiBaseUrl,
        authToken: options.authToken,
        fetchFn,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      if (reconciled.requiresSignIn) {
        requiresSignIn = true;
      }
    } catch {}
  }

  return { flushedCount, failedCount, queuedCount, requiresSignIn };
}

export async function pullSyncSession(
  session: SyncSession,
): Promise<PulledSession> {
  const pull = await pullSpacePages(session);
  return { session, pull };
}

export async function flushPulledSession(
  pulled: PulledSession,
): Promise<SyncCycleReport> {
  const outbox = await flushOutbox(pulled.session);
  return { pull: pulled.pull, outbox };
}
