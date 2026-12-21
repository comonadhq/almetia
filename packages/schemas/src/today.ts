import { z } from "zod";
import { CaptureEventSummarySchema } from "./captures";
import { DocumentKindSchema, FetchStatusSchema } from "./export";
import { HighlightProvenanceSchema } from "./highlights";
import { parseSpaceSettings, resolveLocalScheduleSlot } from "./metrics";
import { ProjectStatusSchema } from "./projects";
import {
  type DailyReviewQueryInput,
  DailyReviewQueryInputSchema,
  type ReviewEventInput,
} from "./review";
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

export const TodaySummaryInputSchema = DailyReviewQueryInputSchema.pick({
  recallIndex: true,
});
export type TodaySummaryInput = z.infer<typeof TodaySummaryInputSchema>;

const IsoDateTimeSchema = z.iso.datetime({ offset: true });
const CALENDAR_DATE_RE =
  /^([0-9]{4})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;

function isValidCalendarDate(value: string): boolean {
  const match = CALENDAR_DATE_RE.exec(value);
  if (match === null) return false;
  const year = Number.parseInt(match[1] ?? "", 10);
  const month = Number.parseInt(match[2] ?? "", 10);
  const day = Number.parseInt(match[3] ?? "", 10);
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

export const CalendarDateSchema = z
  .string()
  .refine(isValidCalendarDate, "Calendar date must be a valid YYYY-MM-DD date");
export type CalendarDate = z.infer<typeof CalendarDateSchema>;

export const TodayQuoteHighlightSchema = z.strictObject({
  kind: z.literal("highlight"),
  subject: z.strictObject({
    kind: z.literal("highlight"),
    highlightId: z.uuid(),
  }),
  pinnedDate: CalendarDateSchema,
  pinnedAt: IsoDateTimeSchema,
  expiresAt: IsoDateTimeSchema,
  text: z.string(),
  note: z.string().nullable(),
  documentId: z.uuid().nullable(),
  sourceTitle: z.string().nullable(),
  author: z.string().nullable(),
  attributedTo: z.string().nullable(),
  attributedWork: z.string().nullable(),
  provenance: HighlightProvenanceSchema.nullable(),
});
export type TodayQuoteHighlight = z.infer<typeof TodayQuoteHighlightSchema>;

export const TodayQuoteNoteSchema = z.strictObject({
  kind: z.literal("note"),
  subject: z.strictObject({
    kind: z.literal("note"),
    noteId: z.uuid(),
  }),
  pinnedDate: CalendarDateSchema,
  pinnedAt: IsoDateTimeSchema,
  expiresAt: IsoDateTimeSchema,
  title: z.string(),
  bodyMarkdown: z.string(),
});
export type TodayQuoteNote = z.infer<typeof TodayQuoteNoteSchema>;

export const TodayQuoteSchema = z.discriminatedUnion("kind", [
  TodayQuoteHighlightSchema,
  TodayQuoteNoteSchema,
]);
export type TodayQuote = z.infer<typeof TodayQuoteSchema>;

export const TodayQuoteQueryInputSchema = z.strictObject({});
export type TodayQuoteQueryInput = z.infer<typeof TodayQuoteQueryInputSchema>;

export const TodayQuoteResultSchema = z.strictObject({
  quote: TodayQuoteSchema.nullable(),
  observedAt: IsoDateTimeSchema.optional(),
});
export type TodayQuoteResult = z.infer<typeof TodayQuoteResultSchema>;

export const PinTodayQuoteInputSchema = z.strictObject({
  subject: LearningSubjectSchema,
});
export type PinTodayQuoteInput = z.infer<typeof PinTodayQuoteInputSchema>;

export const ClearTodayQuoteInputSchema = z.strictObject({
  expectedSubject: LearningSubjectSchema.optional(),
  expectedPinnedDate: CalendarDateSchema.optional(),
});
export type ClearTodayQuoteInput = z.infer<typeof ClearTodayQuoteInputSchema>;

export const ClearTodayQuoteResultSchema = z.strictObject({
  cleared: z.boolean(),
  observedAt: IsoDateTimeSchema.optional(),
});
export type ClearTodayQuoteResult = z.infer<typeof ClearTodayQuoteResultSchema>;

export function isSameLearningSubject(
  left: LearningSubject,
  right: LearningSubject,
): boolean {
  switch (left.kind) {
    case "highlight":
      return (
        right.kind === "highlight" && left.highlightId === right.highlightId
      );
    case "note":
      return right.kind === "note" && left.noteId === right.noteId;
    default: {
      const unhandled: never = left;
      return unhandled;
    }
  }
}

export function resolveSpaceCalendarDate(
  settingsRaw: unknown,
  now: Date,
): CalendarDate {
  const settings = parseSpaceSettings(settingsRaw);
  return resolveLocalScheduleSlot(now, settings.digest.timezone).digestDate;
}

export function resolveNextSpaceMidnight(
  settingsRaw: unknown,
  now: Date,
): Date {
  const settings = parseSpaceSettings(settingsRaw);
  const timezone = settings.digest.timezone;
  const today = resolveLocalScheduleSlot(now, timezone).digestDate;
  let lo = now.getTime();
  let hi = lo + 25 * 60 * 60 * 1000;
  while (
    resolveLocalScheduleSlot(new Date(hi), timezone).digestDate === today
  ) {
    hi += 60 * 60 * 1000;
  }
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (
      resolveLocalScheduleSlot(new Date(mid), timezone).digestDate === today
    ) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return new Date(hi);
}

export function isTodayQuoteExpired(
  quote: Pick<TodayQuote, "expiresAt">,
  nowMs: number,
): boolean {
  const expiresMs = Date.parse(quote.expiresAt);
  return Number.isFinite(expiresMs) && nowMs >= expiresMs;
}

const FRACTIONAL_SECONDS_RE = /\.([0-9]+)/;

function extractSubMillisecondMicros(iso: string): number {
  const match = FRACTIONAL_SECONDS_RE.exec(iso);
  if (match === null) {
    return 0;
  }
  const digits = (match[1] ?? "").slice(0, 6).padEnd(6, "0");
  return Number.parseInt(digits.slice(3, 6), 10);
}

export function compareQuoteObservedAt(
  candidate: string | undefined,
  baseline: string | undefined,
): -1 | 0 | 1 | null {
  if (candidate === undefined || baseline === undefined) {
    return null;
  }
  const candidateMs = Date.parse(candidate);
  const baselineMs = Date.parse(baseline);
  if (!Number.isFinite(candidateMs) || !Number.isFinite(baselineMs)) {
    return null;
  }
  if (candidateMs !== baselineMs) {
    return candidateMs > baselineMs ? 1 : -1;
  }
  const candidateSubMs = extractSubMillisecondMicros(candidate);
  const baselineSubMs = extractSubMillisecondMicros(baseline);
  if (candidateSubMs !== baselineSubMs) {
    return candidateSubMs > baselineSubMs ? 1 : -1;
  }
  return 0;
}

export const TodayReviewSchema = z.strictObject({
  dueRecallIds: z.array(z.uuid()).optional(),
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
  quoteOfTheDay: TodayQuoteSchema.nullable(),
  quoteObservedAt: IsoDateTimeSchema.optional(),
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

export function remainingReview<
  C extends TodayReview["recall"][number],
  D extends TodayReview["rediscover"][number],
  F extends TodayReview["reflect"][number],
>(
  review: {
    readonly totalDueRecall: number;
    readonly dueRecallIds?: readonly string[] | undefined;
    readonly recall: readonly C[];
    readonly rediscover: readonly D[];
    readonly reflect: readonly F[];
  },
  completedEvents: readonly ReviewEventInput[],
) {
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
  );
  const rediscover = review.rediscover.filter(
    (entry) => !doneRediscoverKeys.has(learningSubjectKey(entry.subject)),
  );
  const reflect = review.reflect.filter(
    (entry) => !doneReflectKeys.has(learningSubjectKey(entry.subject)),
  );
  const dueRecallIds = review.dueRecallIds?.filter(
    (id) => !doneCardIds.has(id),
  );
  const completedRecall =
    (review.dueRecallIds ?? review.recall).length -
    (dueRecallIds ?? recall).length;
  return {
    ...(dueRecallIds ? { dueRecallIds } : {}),
    recall,
    rediscover,
    reflect,
    totalDueRecall: Math.max(0, review.totalDueRecall - completedRecall),
  };
}

export function countTodayReview(
  review: TodayReview,
  completedEvents: readonly ReviewEventInput[],
): TodayReviewCounts {
  const { recall, rediscover, reflect, totalDueRecall } = remainingReview(
    review,
    completedEvents,
  );
  return {
    recall: recall.length,
    rediscover: rediscover.length,
    reflect: reflect.length,
    totalDueRecall,
    dueTotal: totalDueRecall + rediscover.length + reflect.length,
  };
}
