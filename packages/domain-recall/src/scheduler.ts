import type { BrainState, RecallMode, ReviewRating } from "@almetia/schemas";
import {
  type Card,
  fsrs,
  type Grade,
  generatorParameters,
  Rating,
  State,
} from "ts-fsrs";

export const PASSIVE_FSRS_PARAMETERS = generatorParameters({
  request_retention: 0.82,
  maximum_interval: 3650,
  enable_fuzz: true,
  enable_short_term: false,
});

export const ACTIVE_FSRS_PARAMETERS = generatorParameters({
  request_retention: 0.9,
  maximum_interval: 3650,
  enable_fuzz: true,
  enable_short_term: true,
});

const passiveScheduler = fsrs(PASSIVE_FSRS_PARAMETERS);
const activeScheduler = fsrs(ACTIVE_FSRS_PARAMETERS);

export interface RecallCardState {
  readonly id: string;
  readonly mode: RecallMode;
  readonly dueAt: Date;
  readonly stability: number;
  readonly difficulty: number;
  readonly elapsedDays: number;
  readonly scheduledDays: number;
  readonly reps: number;
  readonly lapses: number;
  readonly state: number;
  readonly lastReviewAt: Date | null;
  readonly muted: boolean;
}

export interface ReviewLogDelta {
  readonly rating: ReviewRating;
  readonly reviewedAt: Date;
  readonly elapsedDays: number;
  readonly scheduledDays: number;
}

export interface ScheduledRecallResult {
  readonly nextCard: RecallCardState;
  readonly reviewLog: ReviewLogDelta;
}

function toFsrsState(value: number): State {
  switch (value) {
    case 0:
      return State.New;
    case 1:
      return State.Learning;
    case 2:
      return State.Review;
    case 3:
      return State.Relearning;
    default:
      return State.New;
  }
}

function toFsrsGrade(rating: ReviewRating): Grade {
  switch (rating) {
    case 1:
      return Rating.Again;
    case 2:
      return Rating.Hard;
    case 3:
      return Rating.Good;
    case 4:
      return Rating.Easy;
  }
}

function toFsrsCard(card: RecallCardState): Card {
  const base: Card = {
    due: card.dueAt,
    stability: card.stability,
    difficulty: card.difficulty,
    elapsed_days: card.elapsedDays,
    scheduled_days: card.scheduledDays,
    learning_steps: 0,
    reps: card.reps,
    lapses: card.lapses,
    state: toFsrsState(card.state),
  };
  if (card.lastReviewAt !== null) {
    base.last_review = card.lastReviewAt;
  }
  return base;
}

export function canEnrollDocumentForRecall(brainStatus: BrainState): boolean {
  return brainStatus === "evergreen";
}

export function scheduleRecallCard(
  card: RecallCardState,
  rating: ReviewRating,
  now: Date = new Date(),
  options?: { readonly disableFuzz?: boolean },
): ScheduledRecallResult {
  const scheduler = options?.disableFuzz
    ? fsrs(
        card.mode === "passive_resurface"
          ? { ...PASSIVE_FSRS_PARAMETERS, enable_fuzz: false }
          : { ...ACTIVE_FSRS_PARAMETERS, enable_fuzz: false },
      )
    : card.mode === "passive_resurface"
      ? passiveScheduler
      : activeScheduler;

  const fsrsCard = toFsrsCard(card);
  const grade = toFsrsGrade(rating);
  const record = scheduler.next(fsrsCard, now, grade);

  const nextCard: RecallCardState = {
    id: card.id,
    mode: card.mode,
    dueAt: record.card.due,
    stability: record.card.stability,
    difficulty: record.card.difficulty,
    elapsedDays: Math.max(0, Math.round(record.card.elapsed_days)),
    scheduledDays: Math.max(0, Math.round(record.card.scheduled_days)),
    reps: record.card.reps,
    lapses: record.card.lapses,
    state: Number(record.card.state),
    lastReviewAt: record.log.review,
    muted: card.muted,
  };

  return {
    nextCard,
    reviewLog: {
      rating,
      reviewedAt: record.log.review,
      elapsedDays: Math.max(0, Math.round(record.log.elapsed_days)),
      scheduledDays: Math.max(0, Math.round(record.log.scheduled_days)),
    },
  };
}

export interface DailyQueueCandidate {
  readonly card: RecallCardState;
  readonly documentBrainStatus?: BrainState | null;
}

export function selectDailyQueue<T extends DailyQueueCandidate>(
  candidates: readonly T[],
  options: { readonly now?: Date; readonly limit?: number } = {},
): T[] {
  const now = options.now ?? new Date();
  const limit = options.limit ?? 15;
  const nowMs = now.getTime();

  const eligible = candidates.filter((item) => {
    if (item.card.muted) return false;
    if (item.card.dueAt.getTime() > nowMs) return false;
    if (
      item.documentBrainStatus !== undefined &&
      item.documentBrainStatus !== null &&
      !canEnrollDocumentForRecall(item.documentBrainStatus)
    ) {
      return false;
    }
    return true;
  });

  eligible.sort((a, b) => {
    const aActive = a.card.mode !== "passive_resurface" ? 0 : 1;
    const bActive = b.card.mode !== "passive_resurface" ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    return a.card.dueAt.getTime() - b.card.dueAt.getTime();
  });

  return eligible.slice(0, Math.max(0, limit));
}
