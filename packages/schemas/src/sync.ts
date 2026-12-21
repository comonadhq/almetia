import { z } from "zod";
import {
  CaptureEventSummarySchema,
  canonicalizeCaptureValue,
} from "./captures";
import {
  HighlightAnchorSchema,
  StandaloneHighlightCreateInputSchema,
  StandaloneHighlightUpdateInputSchema,
} from "./highlights";
import {
  NOTE_BODY_MAX_LENGTH,
  NOTE_TITLE_MAX_LENGTH,
  NoteLinkInputSchema,
  NoteSlugSchema,
} from "./notes";
import { ProjectStatusSchema } from "./projects";
import { RemovalActionSchema, RemovalPreviewSchema } from "./removal";
import { ReadingProgressUnitSchema } from "./reader-text";
import {
  LearningBulkPauseProjectInputSchema,
  LearningSetEnrolmentInputSchema,
  ReviewEventInputSchema,
  type ReviewRating,
  ReviewRatingSchema,
} from "./review";
import { ItemSubjectSchema } from "./subjects";

export const TriageStateSchema = z.enum([
  "inbox",
  "later",
  "archived",
  "discarded",
]);
export type TriageState = z.infer<typeof TriageStateSchema>;

export const BrainStateSchema = z.enum(["none", "reference", "evergreen"]);
export type BrainState = z.infer<typeof BrainStateSchema>;

export const RecallModeSchema = z.enum(["cloze", "qa"]);
export type RecallMode = z.infer<typeof RecallModeSchema>;

export { type ReviewRating, ReviewRatingSchema };

export const KnowledgeRelationSchema = z.enum([
  "backlink",
  "supports",
  "contradicts",
  "related_ai",
]);
export type KnowledgeRelation = z.infer<typeof KnowledgeRelationSchema>;

export const SYNC_PUSH_MAX_BATCH_SIZE = 100;
export const CLIENT_OP_ID_MAX_LENGTH = 256;

export const SYNC_PUSH_WRITE_SCOPES = [
  "documents:write",
  "highlights:write",
  "recall:write",
  "brain:write",
  "projects:write",
] as const;
export type SyncPushWriteScope = (typeof SYNC_PUSH_WRITE_SCOPES)[number];

export const SYNC_PUSH_OP_KINDS = [
  "project.create",
  "project.update",
  "project.delete",
  "project.items.add",
  "project.items.remove",
  "highlight.create",
  "highlight.update",
  "highlight.delete",
  "highlight.standalone.create",
  "highlight.standalone.update",
  "document.triage",
  "document.update_progress",
  "document.delete",
  "note.upsert",
  "recall.review",
  "capture.create",
  "learning.enrolment.set",
  "learning.enrolment.bulk_pause",
  "project.learning_pause.set",
  "review.event.record",
  "removal.confirm",
] as const;
export type SyncPushOpKind = (typeof SYNC_PUSH_OP_KINDS)[number];

const ClientOpIdSchema = z.string().trim().min(1).max(CLIENT_OP_ID_MAX_LENGTH);
const BaseUpdatedAtSchema = z.iso.datetime({ offset: true }).optional();
const BaseSyncSeqSchema = z.number().int().nonnegative().optional();

export const ProjectCreateSyncOpSchema = z.strictObject({
  clientOpId: ClientOpIdSchema,
  kind: z.literal("project.create"),
  name: z.string().trim().min(1).max(200),
  descriptionMarkdown: z.string().max(100_000).default(""),
});

export const ProjectUpdateSyncOpSchema = z.strictObject({
  clientOpId: ClientOpIdSchema,
  kind: z.literal("project.update"),
  id: z.uuid(),
  name: z.string().trim().min(1).max(200).optional(),
  descriptionMarkdown: z.string().max(100_000).optional(),
  status: ProjectStatusSchema.optional(),
  baseUpdatedAt: BaseUpdatedAtSchema,
  baseSyncSeq: BaseSyncSeqSchema,
});

export const ProjectDeleteSyncOpSchema = z.strictObject({
  clientOpId: ClientOpIdSchema,
  kind: z.literal("project.delete"),
  id: z.uuid(),
});

export const ProjectItemsAddSyncOpSchema = z.strictObject({
  clientOpId: ClientOpIdSchema,
  kind: z.literal("project.items.add"),
  projectId: z.uuid(),
  items: z.array(ItemSubjectSchema).min(1).max(100),
});

export const ProjectItemsRemoveSyncOpSchema = z.strictObject({
  clientOpId: ClientOpIdSchema,
  kind: z.literal("project.items.remove"),
  projectId: z.uuid(),
  items: z.array(ItemSubjectSchema).min(1).max(100),
});

export const HighlightCreateSyncOpSchema = z.strictObject({
  clientOpId: ClientOpIdSchema,
  kind: z.literal("highlight.create"),
  documentId: z.uuid(),
  text: z.string().min(1).max(20_000),
  note: z.string().max(20_000).nullable().optional(),
  color: z.string().max(32).nullable().optional(),
  locationStart: z.string().max(128).nullable().optional(),
  locationEnd: z.string().max(128).nullable().optional(),
  chapter: z.string().max(256).nullable().optional(),
  anchor: HighlightAnchorSchema.nullable().optional(),
});

export const HighlightUpdateSyncOpSchema = z
  .strictObject({
    clientOpId: ClientOpIdSchema,
    kind: z.literal("highlight.update"),
    id: z.uuid(),
    text: z.string().trim().min(1).max(20_000).optional(),
    note: z.string().max(20_000).nullable().optional(),
    color: z.string().max(32).nullable().optional(),
    chapter: z.string().max(256).nullable().optional(),
    isFavorite: z.boolean().optional(),
    baseUpdatedAt: BaseUpdatedAtSchema,
    baseSyncSeq: z.number().int().nonnegative(),
  })
  .refine(
    (op) =>
      op.text !== undefined ||
      op.note !== undefined ||
      op.color !== undefined ||
      op.chapter !== undefined ||
      op.isFavorite !== undefined,
    {
      message: "Provide at least one Highlight field to update",
    },
  );

const hasOneOrigin = (origin: {
  documentId: string | null;
  convertedFromDocumentId: string | null;
}) => origin.documentId === null || origin.convertedFromDocumentId === null;
const HighlightOriginSchema = z
  .strictObject({
    documentId: z.uuid().nullable(),
    convertedFromDocumentId: z.uuid().nullable(),
  })
  .refine(hasOneOrigin);

export const HighlightDeleteSyncOpSchema = z
  .strictObject({
    clientOpId: ClientOpIdSchema,
    kind: z.literal("highlight.delete"),
    id: z.uuid(),
    baseSyncSeq: z.int().positive().optional(),
    origin: HighlightOriginSchema.optional(),
  })
  .refine((op) => (op.origin === undefined) === (op.baseSyncSeq === undefined));

const revisionFields = { id: z.uuid(), syncSeq: z.int().positive() };
export const RemovalRevisionSchema = z.discriminatedUnion("kind", [
  z
    .strictObject({
      kind: z.literal("highlight"),
      ...revisionFields,
      ...HighlightOriginSchema.shape,
    })
    .refine(hasOneOrigin),
  z.strictObject({
    kind: z.enum([
      "document",
      "note",
      "card",
      "enrolment",
      "project",
      "snapshot",
      "link",
    ]),
    ...revisionFields,
  }),
]);
export type RemovalRevision = z.infer<typeof RemovalRevisionSchema>;
export const RemovalBasisSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("cached"),
    rows: z
      .array(RemovalRevisionSchema)
      .min(1)
      .max(2000)
      .refine(
        (rows) =>
          new Set(rows.map((row) => row.kind + ":" + row.id)).size ===
          rows.length,
      ),
  }),
  z.strictObject({
    kind: z.literal("preview"),
    previewKey: RemovalPreviewSchema.shape.previewKey,
    expiresAt: RemovalPreviewSchema.shape.expiresAt,
  }),
]);
export type RemovalBasis = z.infer<typeof RemovalBasisSchema>;
export const RemovalConfirmSyncOpSchema = z
  .strictObject({
    clientOpId: ClientOpIdSchema,
    kind: z.literal("removal.confirm"),
    spaceId: z.uuid(),
    action: RemovalActionSchema,
    basis: RemovalBasisSchema,
  })
  .refine(({ action, basis }) => {
    if (basis.kind === "preview") return true;
    const subject = action.kind === "end_learning" ? action.subject : action;
    if ("documentId" in subject)
      return basis.rows.some(
        (row) => row.kind === "document" && row.id === subject.documentId,
      );
    if ("highlightId" in subject)
      return basis.rows.some(
        (row) => row.kind === "highlight" && row.id === subject.highlightId,
      );
    return basis.rows.some(
      (row) => row.kind === "note" && row.id === subject.noteId,
    );
  });
export type RemovalConfirmSyncOp = z.infer<typeof RemovalConfirmSyncOpSchema>;

export const StandaloneHighlightCreateSyncOpSchema =
  StandaloneHighlightCreateInputSchema.extend({
    clientOpId: ClientOpIdSchema,
    kind: z.literal("highlight.standalone.create"),
    fallbackToInbox: z.boolean().optional(),
  });

export const StandaloneHighlightUpdateSyncOpSchema =
  StandaloneHighlightUpdateInputSchema.extend({
    clientOpId: ClientOpIdSchema,
    kind: z.literal("highlight.standalone.update"),
    baseUpdatedAt: BaseUpdatedAtSchema,
    baseSyncSeq: BaseSyncSeqSchema,
  });

export const DocumentTriageSyncOpSchema = z
  .strictObject({
    clientOpId: ClientOpIdSchema,
    kind: z.literal("document.triage"),
    documentId: z.uuid(),
    readingStatus: TriageStateSchema.optional(),
    brainStatus: BrainStateSchema.optional(),
    baseUpdatedAt: BaseUpdatedAtSchema,
    baseSyncSeq: BaseSyncSeqSchema,
  })
  .refine(
    (op) => op.readingStatus !== undefined || op.brainStatus !== undefined,
    {
      message: "Provide readingStatus or brainStatus",
    },
  );

export const DocumentUpdateProgressSyncOpSchema = z.strictObject({
  clientOpId: ClientOpIdSchema,
  kind: z.literal("document.update_progress"),
  documentId: z.uuid(),
  readingProgress: z.number().min(0).max(1),
  readingProgressUnit: ReadingProgressUnitSchema.optional(),
  baseUpdatedAt: BaseUpdatedAtSchema,
  baseSyncSeq: BaseSyncSeqSchema,
});

export const DocumentDeleteSyncOpSchema = z.strictObject({
  clientOpId: ClientOpIdSchema,
  kind: z.literal("document.delete"),
  documentId: z.uuid(),
});

export const NoteUpsertSyncOpSchema = z
  .strictObject({
    clientOpId: ClientOpIdSchema,
    kind: z.literal("note.upsert"),
    noteId: z.uuid().optional(),
    createOnly: z.boolean().optional(),
    slug: NoteSlugSchema,
    title: z.string().min(1).max(NOTE_TITLE_MAX_LENGTH),
    bodyMarkdown: z.string().max(NOTE_BODY_MAX_LENGTH).default(""),
    links: z.array(NoteLinkInputSchema).max(50).optional(),
    baseUpdatedAt: BaseUpdatedAtSchema,
    baseSyncSeq: BaseSyncSeqSchema,
  })
  .refine((op) => !(op.createOnly === true && op.noteId !== undefined), {
    message: "createOnly cannot be combined with noteId",
  });

export const RecallReviewSyncOpSchema = z.strictObject({
  clientOpId: ClientOpIdSchema,
  kind: z.literal("recall.review"),
  cardId: z.uuid(),
  rating: ReviewRatingSchema,
  eventId: z.uuid().optional(),
  reviewedAt: z.iso.datetime({ offset: true }).optional(),
  reviewDurationMs: z.number().int().nonnegative().max(3_600_000).optional(),
});

export const CaptureCreateSyncOpSchema = z.strictObject({
  clientOpId: ClientOpIdSchema,
  kind: z.literal("capture.create"),
  provider: z.enum(["web_clip", "ios_share"]).default("web_clip"),
  url: z.url(),
  title: z.string().min(1).max(500).optional(),
  readingStatus: TriageStateSchema.default("inbox"),
  tags: z.array(z.string().min(1).max(64)).max(20).default([]),
  projectId: z.uuid().optional(),
  fallbackToInbox: z.boolean().default(true),
});

export const LearningEnrolmentSetSyncOpSchema = z
  .strictObject({
    clientOpId: ClientOpIdSchema,
    kind: z.literal("learning.enrolment.set"),
    ...LearningSetEnrolmentInputSchema.shape,
    baseUpdatedAt: BaseUpdatedAtSchema,
    baseSyncSeq: BaseSyncSeqSchema,
  })
  .refine((op) =>
    op.enrolmentId === null
      ? op.status === "active" &&
        op.baseSyncSeq === undefined &&
        op.baseUpdatedAt === undefined
      : op.enrolmentId === undefined ||
        (op.baseSyncSeq !== undefined && op.baseSyncSeq > 0),
  );

export const LearningEnrolmentBulkPauseSyncOpSchema = z.strictObject({
  clientOpId: ClientOpIdSchema,
  kind: z.literal("learning.enrolment.bulk_pause"),
  ...LearningBulkPauseProjectInputSchema.shape,
});

export const ProjectLearningPauseSetSyncOpSchema = z.strictObject({
  clientOpId: ClientOpIdSchema,
  kind: z.literal("project.learning_pause.set"),
  projectId: z.uuid(),
  learningPaused: z.boolean(),
  baseUpdatedAt: BaseUpdatedAtSchema,
  baseSyncSeq: BaseSyncSeqSchema,
});

export const ReviewEventRecordSyncOpSchema = z.strictObject({
  clientOpId: ClientOpIdSchema,
  kind: z.literal("review.event.record"),
  event: ReviewEventInputSchema,
});

const sharedSyncOps = [
  ProjectCreateSyncOpSchema,
  ProjectUpdateSyncOpSchema,
  ProjectItemsAddSyncOpSchema,
  ProjectItemsRemoveSyncOpSchema,
  HighlightCreateSyncOpSchema,
  HighlightUpdateSyncOpSchema,
  StandaloneHighlightCreateSyncOpSchema,
  StandaloneHighlightUpdateSyncOpSchema,
  DocumentUpdateProgressSyncOpSchema,
  NoteUpsertSyncOpSchema,
  RecallReviewSyncOpSchema,
  ReviewEventRecordSyncOpSchema,
] as const;

export const McpSyncPushInputSchema = z.strictObject({
  ops: z
    .array(
      z.discriminatedUnion("kind", [
        ...sharedSyncOps,
        CaptureCreateSyncOpSchema.extend({
          readingStatus: z.enum(["inbox", "later"]).default("inbox"),
        }),
      ]),
    )
    .min(1)
    .max(SYNC_PUSH_MAX_BATCH_SIZE),
});

export const SyncPushOpSchema = z.discriminatedUnion("kind", [
  ...sharedSyncOps,
  ProjectDeleteSyncOpSchema,
  HighlightDeleteSyncOpSchema,
  DocumentTriageSyncOpSchema,
  DocumentDeleteSyncOpSchema,
  CaptureCreateSyncOpSchema,
  LearningEnrolmentSetSyncOpSchema,
  LearningEnrolmentBulkPauseSyncOpSchema,
  ProjectLearningPauseSetSyncOpSchema,
  RemovalConfirmSyncOpSchema,
]);
export type SyncPushOp = z.infer<typeof SyncPushOpSchema>;
export type SyncPushOpInput = z.input<typeof SyncPushOpSchema>;

export const SyncPushInputSchema = z.strictObject({
  ops: z.array(SyncPushOpSchema).min(1).max(SYNC_PUSH_MAX_BATCH_SIZE),
});
export type SyncPushInput = z.infer<typeof SyncPushInputSchema>;
export type SyncPushRawInput = z.input<typeof SyncPushInputSchema>;

export const SyncConflictReasonSchema = z.enum([
  "stale_base",
  "target_conflict",
  "duplicate_name",
  "review_conflict",
]);
export type SyncConflictReason = z.infer<typeof SyncConflictReasonSchema>;

export const SyncRejectedReasonSchema = z.enum([
  "op_id_conflict",
  "forbidden_scope",
  "not_found",
  "bad_request",
  "project_not_found",
  "invalid_anchor",
  "not_enrolled",
]);
export type SyncRejectedReason = z.infer<typeof SyncRejectedReasonSchema>;

export const SyncPushReviewCardSchema = z.strictObject({
  id: z.uuid(),
  mode: RecallModeSchema,
  dueAt: z.iso.datetime(),
  reps: z.number().int().nonnegative(),
  syncSeq: z.number().int().nonnegative().optional(),
  syncXid: z.number().int().nonnegative().optional(),
});
export type SyncPushReviewCard = z.infer<typeof SyncPushReviewCardSchema>;

export const SyncPushOpResultSchema = z.discriminatedUnion("status", [
  z.strictObject({
    clientOpId: ClientOpIdSchema,
    kind: z.enum(SYNC_PUSH_OP_KINDS),
    status: z.literal("applied"),
    replayed: z.boolean(),
    entityId: z.string().nullable().optional(),
    captureEventId: z.uuid().nullable().optional(),
    resolvedToInbox: z.boolean().optional(),
    deduplicated: z.boolean().optional(),
    card: SyncPushReviewCardSchema.optional(),
    serverRecord: z.record(z.string(), z.unknown()).optional(),
  }),
  z.strictObject({
    clientOpId: ClientOpIdSchema,
    kind: z.enum(SYNC_PUSH_OP_KINDS),
    status: z.literal("conflict"),
    replayed: z.boolean(),
    reason: SyncConflictReasonSchema,
    message: z.string().min(1),
    existingHighlightId: z.uuid().optional(),
    serverRecord: z.record(z.string(), z.unknown()).optional(),
  }),
  z.strictObject({
    clientOpId: ClientOpIdSchema,
    kind: z.enum(SYNC_PUSH_OP_KINDS),
    status: z.literal("rejected"),
    replayed: z.boolean(),
    reason: SyncRejectedReasonSchema,
    message: z.string().min(1),
    missingScopes: z.array(z.string().min(1)).optional(),
  }),
]);
export type SyncPushOpResult = z.infer<typeof SyncPushOpResultSchema>;

export const SyncPushResultSchema = z.strictObject({
  results: z.array(SyncPushOpResultSchema),
  serverTime: z.iso.datetime(),
});
export type SyncPushResult = z.infer<typeof SyncPushResultSchema>;

export interface SyncBatchState {
  readonly spaceId: string;
  readonly processedCount: number;
  readonly results: readonly SyncPushOpResult[];
}

export const SyncCaptureEventSchema = CaptureEventSummarySchema;
export type SyncCaptureEvent = z.infer<typeof SyncCaptureEventSchema>;

/** Returns the exact entity write scopes required to execute one `sync.push` operation. */
export function requiredScopesForSyncPushOp(
  op: SyncPushOp,
): readonly SyncPushWriteScope[] {
  switch (op.kind) {
    case "project.create":
    case "project.update":
    case "project.delete":
    case "project.items.add":
    case "project.items.remove":
      return ["projects:write"];
    case "highlight.create":
    case "highlight.update":
    case "highlight.delete":
    case "highlight.standalone.update":
      return ["highlights:write"];
    case "highlight.standalone.create":
      return op.projectId !== undefined
        ? ["highlights:write", "projects:write"]
        : ["highlights:write"];
    case "removal.confirm":
      switch (op.action.kind) {
        case "delete_document":
          return op.action.includeHighlights
            ? ["documents:write", "highlights:write"]
            : ["documents:write"];
        case "delete_highlight":
          return ["highlights:write"];
        case "delete_note":
          return ["brain:write"];
        case "end_learning":
          return ["recall:write"];
        default: {
          const unreachable: never = op.action;
          return unreachable;
        }
      }
    case "document.triage":
    case "document.update_progress":
    case "document.delete":
      return ["documents:write"];
    case "note.upsert":
      return ["brain:write"];
    case "recall.review":
      return ["recall:write"];
    case "capture.create":
      return op.projectId !== undefined
        ? ["documents:write", "projects:write"]
        : ["documents:write"];
    case "learning.enrolment.set":
    case "review.event.record":
      return ["recall:write"];
    case "learning.enrolment.bulk_pause":
      return ["projects:write", "recall:write"];
    case "project.learning_pause.set":
      return ["projects:write"];
    default: {
      const exhaustive: never = op;
      return exhaustive;
    }
  }
}

/** Returns canonical JSON text for one `sync.push` op so payload hashes detect mismatched replays deterministically. */
export function canonicalSyncPushOpMaterial(op: SyncPushOp): string {
  return canonicalizeCaptureValue(op);
}
