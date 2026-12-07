import { z } from "zod";
import { CaptureEventSummarySchema } from "./captures";
import { DocumentKindSchema, FetchStatusSchema } from "./export";
import { HighlightProvenanceSchema } from "./highlights";
import { ProjectStatusSchema } from "./projects";
import type { DailyReviewQueryInput, ReviewEventInput } from "./review";
import { type LearningSubject, LearningSubjectSchema } from "./subjects";
import { BrainStateSchema, TriageStateSchema } from "./sync";

export const TODAY_REVIEW_LIMITS = {
  recallLimit: 10,
  rediscoverLimit: 5,
  reflectLimit: 3,
} as const satisfies Pick<
  DailyReviewQueryInput,
  "recallLimit" | "rediscoverLimit" | "reflectLimit"
>;

export const TodaySummaryInputSchema = z.strictObject({});
export type TodaySummaryInput = z.infer<typeof TodaySummaryInputSchema>;

const IsoDateTimeSchema = z.iso.datetime({ offset: true });

export const TodayReviewSchema = z.strictObject({
  seed: z.number().int(),
  totalDueRecall: z.number().int().nonnegative(),
  recall: z.array(
    z.strictObject({ cardId: z.uuid(), subject: LearningSubjectSchema }),
  ),
  rediscover: z.array(z.strictObject({ subject: LearningSubjectSchema })),
  reflect: z.array(z.strictObject({ subject: LearningSubjectSchema })),
});
export type TodayReview = z.infer<typeof TodayReviewSchema>;

export const TodayDocumentSchema = z.strictObject({
  id: z.uuid(),
  kind: DocumentKindSchema,
  title: z.string(),
  author: z.string().nullable(),
  canonicalUrl: z.string().nullable(),
  readingStatus: TriageStateSchema,
  brainStatus: BrainStateSchema,
  fetchStatus: FetchStatusSchema,
  readingProgress: z.number().min(0).max(1),
  lastReadAt: IsoDateTimeSchema.nullable(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type TodayDocument = z.infer<typeof TodayDocumentSchema>;

export const TodayHighlightSchema = z.strictObject({
  id: z.uuid(),
  documentId: z.uuid().nullable(),
  sourceTitle: z.string().nullable(),
  text: z.string(),
  note: z.string().nullable(),
  provenance: HighlightProvenanceSchema.nullable(),
  attributedTo: z.string().nullable(),
  attributedWork: z.string().nullable(),
  createdAt: IsoDateTimeSchema,
});
export type TodayHighlight = z.infer<typeof TodayHighlightSchema>;

export const TodayProjectSchema = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  descriptionMarkdown: z.string(),
  status: ProjectStatusSchema,
  learningPaused: z.boolean(),
  documentCount: z.number().int().nonnegative(),
  highlightCount: z.number().int().nonnegative(),
  noteCount: z.number().int().nonnegative(),
  updatedAt: IsoDateTimeSchema,
});
export type TodayProject = z.infer<typeof TodayProjectSchema>;

export const TodaySummarySchema = z.strictObject({
  generatedAt: IsoDateTimeSchema,
  review: TodayReviewSchema,
  inbox: z.strictObject({
    count: z.number().int().nonnegative(),
    items: z.array(TodayDocumentSchema),
  }),
  continueReading: z.array(TodayDocumentSchema),
  recentHighlights: z.array(TodayHighlightSchema),
  projects: z.array(TodayProjectSchema),
  recentCaptures: z.array(CaptureEventSummarySchema),
});
export type TodaySummary = z.infer<typeof TodaySummarySchema>;

export interface TodayReviewCounts {
  readonly recall: number;
  readonly rediscover: number;
  readonly reflect: number;
  readonly dueTotal: number;
  readonly totalDueRecall: number;
}

function learningSubjectKey(subject: LearningSubject): string {
  switch (subject.kind) {
    case "highlight":
      return `highlight:${subject.highlightId}`;
    case "note":
      return `note:${subject.noteId}`;
    default: {
      const unhandled: never = subject;
      return unhandled;
    }
  }
}

/**
 * Counts the Today Review plan that remains after the given Review Events.
 * Pass the Review Events still queued offline so Today matches `/review`.
 */
export function countTodayReview(
  review: TodayReview,
  completedEvents: readonly ReviewEventInput[],
): TodayReviewCounts {
  const doneCardIds = new Set<string>();
  const doneRediscoverKeys = new Set<string>();
  const doneReflectKeys = new Set<string>();
  for (const event of completedEvents) {
    switch (event.mode) {
      case "recall":
        doneCardIds.add(event.cardId);
        break;
      case "rediscover":
        doneRediscoverKeys.add(learningSubjectKey(event.subject));
        break;
      case "reflect":
        doneReflectKeys.add(learningSubjectKey(event.subject));
        break;
      case "exposure":
        break;
      default: {
        const unhandled: never = event;
        return unhandled;
      }
    }
  }

  const recall = review.recall.filter(
    (entry) => !doneCardIds.has(entry.cardId),
  ).length;
  const rediscover = review.rediscover.filter(
    (entry) => !doneRediscoverKeys.has(learningSubjectKey(entry.subject)),
  ).length;
  const reflect = review.reflect.filter(
    (entry) => !doneReflectKeys.has(learningSubjectKey(entry.subject)),
  ).length;
  const completedRecall = review.recall.length - recall;
  return {
    recall,
    rediscover,
    reflect,
    dueTotal: recall + rediscover + reflect,
    totalDueRecall: Math.max(0, review.totalDueRecall - completedRecall),
  };
}
