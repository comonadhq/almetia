import { z } from "zod";
import { decodeTimestampIdCursor, encodeTimestampIdCursor } from "./cursor";
import { HighlightAnchorSchema } from "./highlights";
import { LearningSubjectSchema } from "./subjects";

export const ReviewRatingSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
]);
export type ReviewRating = z.infer<typeof ReviewRatingSchema>;

export const ClientEventIdSchema = z.uuid().brand<"ClientEventId">();
export type ClientEventId = z.infer<typeof ClientEventIdSchema>;

export const ExposureSurfaceSchema = z.enum([
  "widget",
  "reader",
  "search",
  "agent",
  "digest",
]);
export type ExposureSurface = z.infer<typeof ExposureSurfaceSchema>;

export const LearningEnrolmentStatusSchema = z.enum(["active", "paused"]);
export type LearningEnrolmentStatus = z.infer<
  typeof LearningEnrolmentStatusSchema
>;

export const ReviewModeSchema = z.enum([
  "rediscover",
  "recall",
  "reflect",
  "exposure",
]);
export type ReviewMode = z.infer<typeof ReviewModeSchema>;

const ReviewedAtSchema = z.iso.datetime({ offset: true });
const ReviewDurationMsSchema = z.number().int().min(0).max(3_600_000);

export const ObservedReviewConfidenceSchema = z.enum(["clear", "unclear"]);
export type ObservedReviewConfidence = z.infer<
  typeof ObservedReviewConfidenceSchema
>;

export const ObservedReviewEvidenceSchema = z.strictObject({
  prompt: z.string().trim().min(1).max(2_000),
  userResponse: z.string().trim().min(1).max(4_000),
  rationale: z.string().trim().min(1).max(2_000),
  confidence: ObservedReviewConfidenceSchema,
});
export type ObservedReviewEvidence = z.infer<
  typeof ObservedReviewEvidenceSchema
>;

export function validateAgentEvidence(
  raw: unknown,
):
  | { readonly ok: true; readonly value: ObservedReviewEvidence }
  | { readonly ok: false; readonly message: string } {
  const parsed = ObservedReviewEvidenceSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      message:
        "evidence_required: Agent recall reviews require observed evidence",
    };
  }
  return { ok: true, value: parsed.data };
}

export const RecallReviewEventInputSchema = z.strictObject({
  mode: z.literal("recall"),
  clientEventId: ClientEventIdSchema,
  cardId: z.uuid(),
  rating: ReviewRatingSchema,
  reviewedAt: ReviewedAtSchema,
  durationMs: ReviewDurationMsSchema.optional(),
  evidence: ObservedReviewEvidenceSchema.optional(),
});
export type RecallReviewEventInput = z.infer<
  typeof RecallReviewEventInputSchema
>;

export const RediscoverReviewEventInputSchema = z.strictObject({
  mode: z.literal("rediscover"),
  clientEventId: ClientEventIdSchema,
  subject: LearningSubjectSchema,
  reviewedAt: ReviewedAtSchema,
  durationMs: ReviewDurationMsSchema.optional(),
});
export type RediscoverReviewEventInput = z.infer<
  typeof RediscoverReviewEventInputSchema
>;

export const ReflectReviewEventInputSchema = z.strictObject({
  mode: z.literal("reflect"),
  clientEventId: ClientEventIdSchema,
  subject: LearningSubjectSchema,
  reviewedAt: ReviewedAtSchema,
  durationMs: ReviewDurationMsSchema.optional(),
});
export type ReflectReviewEventInput = z.infer<
  typeof ReflectReviewEventInputSchema
>;

export const ExposureReviewEventInputSchema = z.strictObject({
  mode: z.literal("exposure"),
  clientEventId: ClientEventIdSchema,
  subject: LearningSubjectSchema,
  reviewedAt: ReviewedAtSchema,
  surface: ExposureSurfaceSchema,
});
export type ExposureReviewEventInput = z.infer<
  typeof ExposureReviewEventInputSchema
>;

export const ReviewEventInputSchema = z.discriminatedUnion("mode", [
  RecallReviewEventInputSchema,
  RediscoverReviewEventInputSchema,
  ReflectReviewEventInputSchema,
  ExposureReviewEventInputSchema,
]);
export type ReviewEventInput = z.infer<typeof ReviewEventInputSchema>;

export const RecordReviewEventsInputSchema = z.strictObject({
  events: z.array(ReviewEventInputSchema).min(1).max(100),
});
export type RecordReviewEventsInput = z.infer<
  typeof RecordReviewEventsInputSchema
>;

export const ReviewEventRejectionSchema = z.enum([
  "card_not_found",
  "subject_not_found",
  "not_enrolled",
  "mode_not_allowed",
]);
export type ReviewEventRejection = z.infer<typeof ReviewEventRejectionSchema>;

export const ReviewEventOutcomeSchema = z.discriminatedUnion("status", [
  z.strictObject({
    clientEventId: ClientEventIdSchema,
    status: z.literal("recorded"),
    eventId: z.uuid(),
    card: z
      .strictObject({
        id: z.uuid(),
        mode: z.enum(["cloze", "qa"]),
        dueAt: z.iso.datetime(),
        stability: z.number(),
        difficulty: z.number(),
        elapsedDays: z.number().int().nonnegative(),
        scheduledDays: z.number().int().nonnegative(),
        reps: z.number().int().nonnegative(),
        lapses: z.number().int().nonnegative(),
        state: z.number().int().min(0).max(3),
        lastReviewAt: z.iso.datetime().nullable(),
        syncSeq: z.number().int().nonnegative(),
        syncXid: z.number().int().nonnegative(),
      })
      .optional(),
  }),
  z.strictObject({
    clientEventId: ClientEventIdSchema,
    status: z.literal("duplicate"),
    eventId: z.uuid(),
    card: z
      .strictObject({
        id: z.uuid(),
        mode: z.enum(["cloze", "qa"]),
        dueAt: z.iso.datetime(),
        stability: z.number(),
        difficulty: z.number(),
        elapsedDays: z.number().int().nonnegative(),
        scheduledDays: z.number().int().nonnegative(),
        reps: z.number().int().nonnegative(),
        lapses: z.number().int().nonnegative(),
        state: z.number().int().min(0).max(3),
        lastReviewAt: z.iso.datetime().nullable(),
        syncSeq: z.number().int().nonnegative(),
        syncXid: z.number().int().nonnegative(),
      })
      .optional(),
  }),
  z.strictObject({
    clientEventId: ClientEventIdSchema,
    status: z.literal("pending_confirmation"),
    pendingReviewId: z.uuid(),
    expiresAt: z.iso.datetime(),
  }),
  z.strictObject({
    clientEventId: ClientEventIdSchema,
    status: z.literal("conflict"),
    message: z.string().min(1),
  }),
  z.strictObject({
    clientEventId: ClientEventIdSchema,
    status: z.literal("rejected"),
    reason: ReviewEventRejectionSchema,
    message: z.string().min(1),
  }),
]);
export type ReviewEventOutcome = z.infer<typeof ReviewEventOutcomeSchema>;

export const LearningSetEnrolmentInputSchema = z.strictObject({
  enrolmentId: z.uuid().nullable().optional(),
  subject: LearningSubjectSchema,
  status: LearningEnrolmentStatusSchema,
});
export type LearningSetEnrolmentInput = z.infer<
  typeof LearningSetEnrolmentInputSchema
>;

export const LearningListEnrolmentsInputSchema = z.strictObject({
  status: LearningEnrolmentStatusSchema.optional(),
  projectId: z.uuid().optional(),
  highlightIds: z.array(z.uuid()).max(200).optional(),
  noteIds: z.array(z.uuid()).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
export type LearningListEnrolmentsInput = z.infer<
  typeof LearningListEnrolmentsInputSchema
>;

export const LearningBulkPauseProjectInputSchema = z.strictObject({
  enrolmentIds: z
    .array(z.uuid())
    .min(1)
    .refine(
      (ids) => new Set(ids).size === ids.length,
      "Choose each enrolment once",
    )
    .optional(),
  projectId: z.uuid(),
  status: LearningEnrolmentStatusSchema.default("paused"),
});
export type LearningBulkPauseProjectInput = z.infer<
  typeof LearningBulkPauseProjectInputSchema
>;

export const ExtraPracticeInputSchema = z.strictObject({
  projectId: z.uuid().optional(),
  topic: z.string().trim().min(1).max(120).optional(),
});
export type ExtraPracticeInput = z.infer<typeof ExtraPracticeInputSchema>;
export const PracticeQuestionSchema = z.strictObject({
  cardId: z.uuid(),
  subject: LearningSubjectSchema,
  mode: z.enum(["qa", "cloze"]),
  front: z.string(),
  back: z.string().nullable(),
  documentId: z.uuid().nullable(),
  title: z.string().nullable(),
  author: z.string().nullable(),
});
export type PracticeQuestion = z.infer<typeof PracticeQuestionSchema>;
export const ExtraPracticeResultSchema = z.strictObject({
  questions: z.array(PracticeQuestionSchema).max(5),
});
export type ExtraPracticeResult = z.infer<typeof ExtraPracticeResultSchema>;

export function encodeRecallCursor(last: {
  readonly dueAt: string;
  readonly cardId: string;
}) {
  return encodeTimestampIdCursor(last.dueAt, last.cardId);
}
export function decodeRecallCursor(raw: string) {
  const cursor = decodeTimestampIdCursor(raw);
  return cursor ? { dueAt: new Date(cursor[0]), id: cursor[1] } : undefined;
}

export const DailyReviewQueryInputSchema = z.strictObject({
  recallIndex: z.literal("ids").optional(),
  resumeReflect: z
    .strictObject({
      seed: z.number().int(),
      subjects: z.array(LearningSubjectSchema).min(1).max(20),
    })
    .optional(),
  recallCursor: z
    .string()
    .max(200)
    .refine(
      (raw) => decodeRecallCursor(raw) !== undefined,
      "Invalid Recall cursor",
    )
    .optional(),
  projectId: z.uuid().optional(),
  recallLimit: z.coerce.number().int().min(0).max(50).default(10),
  rediscoverLimit: z.coerce.number().int().min(0).max(50).default(10),
  reflectLimit: z.coerce.number().int().min(0).max(20).default(3),
  seed: z.coerce.number().int().optional(),
});
export type DailyReviewQueryInput = z.infer<typeof DailyReviewQueryInputSchema>;

export const CreateRecallCardInputSchema = z.strictObject({
  subject: LearningSubjectSchema,
  mode: z.enum(["cloze", "qa"]),
  front: z.string().trim().min(1).max(20_000),
  back: z.string().max(20_000).nullable().optional(),
});
export type CreateRecallCardInput = z.infer<typeof CreateRecallCardInputSchema>;

export const MemoriseSourceSchema = z.discriminatedUnion("kind", [
  ...LearningSubjectSchema.options,
  z.strictObject({
    kind: z.literal("selection"),
    documentId: z.uuid(),
    anchor: HighlightAnchorSchema,
    note: z.string().max(20_000).nullable().optional(),
    color: z.string().max(32).nullable().optional(),
  }),
]);
export type MemoriseSource = z.infer<typeof MemoriseSourceSchema>;

const cardText = z.string().trim().min(1).max(20_000);
export function missingPhrase(front: string): string | null {
  const match = /\{\{c1::([^{}]+)\}\}/.exec(front);
  if (
    !match ||
    !match[1]?.trim() ||
    /\{\{|\}\}/.test(front.replace(match[0], ""))
  )
    return null;
  return match[1];
}

export const MemoriseDraftSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("qa"), front: cardText, back: cardText }),
  z.strictObject({
    mode: z.literal("cloze"),
    front: cardText.refine(
      (text) => missingPhrase(text) !== null,
      "Choose one missing phrase.",
    ),
  }),
]);
export type MemoriseDraft = z.infer<typeof MemoriseDraftSchema>;

export const PreviewRecallInputSchema = z.strictObject({
  source: MemoriseSourceSchema,
  mode: CreateRecallCardInputSchema.shape.mode,
});
export type PreviewRecallInput = z.infer<typeof PreviewRecallInputSchema>;
export const PreviewRecallResultSchema = z.strictObject({
  version: z.string().length(64),
  text: z.string(),
  title: z.string(),
  author: z.string().nullable(),
  paused: z.boolean(),
  eligible: z.boolean(),
  suggestion: MemoriseDraftSchema.nullable(),
});
export type PreviewRecallResult = z.infer<typeof PreviewRecallResultSchema>;

export const MemoriseInputSchema = z.strictObject({
  operationId: z.uuid(),
  source: MemoriseSourceSchema,
  version: PreviewRecallResultSchema.shape.version,
  draft: MemoriseDraftSchema,
});
export type MemoriseInput = z.infer<typeof MemoriseInputSchema>;
export const MemoriseReceiptSchema = z.strictObject({
  cardId: z.uuid(),
  subject: LearningSubjectSchema,
});
export type MemoriseReceipt = z.infer<typeof MemoriseReceiptSchema>;

export const SyncLearningEnrolmentSchema = z.strictObject({
  id: z.uuid(),
  spaceId: z.uuid(),
  highlightId: z.uuid().nullable(),
  noteId: z.uuid().nullable(),
  status: LearningEnrolmentStatusSchema,
  enrolledAt: z.iso.datetime(),
  syncSeq: z.number().int().nonnegative(),
  syncXid: z.number().int().nonnegative(),
  updatedAt: z.iso.datetime(),
  deletedAt: z.iso.datetime().nullable(),
});
export type SyncLearningEnrolment = z.infer<typeof SyncLearningEnrolmentSchema>;

export const PendingAgentReviewStatusSchema = z.enum([
  "pending",
  "accepted",
  "adjusted",
  "dismissed",
]);
export type PendingAgentReviewStatus = z.infer<
  typeof PendingAgentReviewStatusSchema
>;

export const PendingAgentReviewSchema = z.strictObject({
  id: z.uuid(),
  spaceId: z.uuid(),
  grantId: z.uuid(),
  grantLabel: z.string().min(1),
  clientEventId: ClientEventIdSchema,
  cardId: z.uuid(),
  subject: LearningSubjectSchema,
  cardFront: z.string(),
  cardBack: z.string().nullable(),
  passageText: z.string().nullable(),
  proposedRating: ReviewRatingSchema,
  reviewedAt: z.iso.datetime(),
  durationMs: z.number().int().nonnegative().nullable(),
  evidence: ObservedReviewEvidenceSchema,
  status: PendingAgentReviewStatusSchema,
  resolvedRating: ReviewRatingSchema.nullable(),
  resolvedEventId: z.uuid().nullable(),
  resolvedAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
});
export type PendingAgentReview = z.infer<typeof PendingAgentReviewSchema>;

export const ListPendingAgentReviewsInputSchema = z.strictObject({
  status: PendingAgentReviewStatusSchema.optional(),
  includeExpired: z
    .union([
      z.boolean(),
      z.enum(["true", "false"]).transform((value) => value === "true"),
    ])
    .default(false),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type ListPendingAgentReviewsInput = z.infer<
  typeof ListPendingAgentReviewsInputSchema
>;

export const ResolvePendingAgentReviewActionSchema = z.enum([
  "accept",
  "adjust",
  "dismiss",
]);
export type ResolvePendingAgentReviewAction = z.infer<
  typeof ResolvePendingAgentReviewActionSchema
>;

export const ResolvePendingAgentReviewInputSchema = z
  .strictObject({
    id: z.uuid(),
    action: ResolvePendingAgentReviewActionSchema,
    rating: ReviewRatingSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.action === "adjust" && value.rating === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["rating"],
        message: "Adjusted resolution requires a rating between 1 and 4",
      });
    }
    if (value.action !== "adjust" && value.rating !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["rating"],
        message: "Rating is only allowed when action is adjust",
      });
    }
  });
export type ResolvePendingAgentReviewInput = z.infer<
  typeof ResolvePendingAgentReviewInputSchema
>;

export const SyncReviewEventSchema = z.strictObject({
  id: z.uuid(),
  spaceId: z.uuid(),
  clientEventId: z.uuid(),
  mode: ReviewModeSchema,
  highlightId: z.uuid().nullable(),
  noteId: z.uuid().nullable(),
  cardId: z.uuid().nullable(),
  rating: ReviewRatingSchema.nullable(),
  surface: ExposureSurfaceSchema.nullable(),
  reviewedAt: z.iso.datetime(),
  clientReviewedAt: z.iso.datetime().nullable(),
  receivedAt: z.iso.datetime(),
  durationMs: z.number().int().nonnegative().nullable(),
  syncSeq: z.number().int().nonnegative(),
  syncXid: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
});
export type SyncReviewEvent = z.infer<typeof SyncReviewEventSchema>;
