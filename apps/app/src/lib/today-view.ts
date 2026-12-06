import {
  type CaptureEventSummary,
  countTodayReview,
  type ReviewEventInput,
  type TodayDocument,
  type TodayHighlight,
  type TodayProject,
  type TodayReviewCounts,
  type TodaySummary,
} from "@almetia/schemas";

export interface TodayViewModel {
  readonly generatedAt: string;
  readonly review: TodayReviewCounts;
  readonly inboxCount: number;
  readonly inboxItems: readonly TodayDocument[];
  readonly continueReading: readonly TodayDocument[];
  readonly recentHighlights: readonly TodayHighlight[];
  readonly projects: readonly TodayProject[];
  readonly recentCaptures: readonly CaptureEventSummary[];
}

export function normalizeTodayView(
  summary: TodaySummary,
  queuedEvents: readonly ReviewEventInput[] = [],
): TodayViewModel {
  return {
    generatedAt: summary.generatedAt,
    review: countTodayReview(summary.review, queuedEvents),
    inboxCount: summary.inbox.count,
    inboxItems: summary.inbox.items,
    continueReading: summary.continueReading,
    recentHighlights: summary.recentHighlights,
    projects: summary.projects,
    recentCaptures: summary.recentCaptures,
  };
}
