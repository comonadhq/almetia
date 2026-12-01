import type { AlmetiaDb } from "@almetia/db";
import {
  clampEventReviewedAt,
  classifyReviewReplay,
  createInitialRecallCardState,
  foldRecallCard,
  planDailyReview,
  type RecallCardSeed,
  type RecallCardState,
  type RecallEvent,
  type ReviewLedgerEvent,
  type StoredReviewEventFingerprint,
  type ValidatedReviewEvent,
} from "@almetia/domain-recall";
import type {
  CreateRecallCardInput,
  DailyReviewQueryInput,
  LearningBulkPauseProjectInput,
  LearningListEnrolmentsInput,
  LearningSetEnrolmentInput,
  RecordReviewEventsInput,
  ReviewEventInput,
  ReviewEventOutcome,
  SyncLearningEnrolment,
  SyncReviewEvent,
} from "@almetia/schemas";
import {
  bulkPauseProjectLearning,
  createRecallCard,
  getDailyReviewPlan,
  listLearningEnrolments,
  recordReviewEvents,
  setLearningEnrolment,
  setProjectLearningPaused,
} from "../../../apps/api/src/services/learning";

export type B13RecallCardSeed = RecallCardSeed;
export type B13RecallCardState = RecallCardState;
export type B13RecallEvent = RecallEvent;
export type B13ReviewLedgerEvent = ReviewLedgerEvent;
export type B13ValidatedReviewEvent = ValidatedReviewEvent;
export type B13ReviewEventInput = ReviewEventInput;
export type B13ReviewEventOutcome = ReviewEventOutcome;
export type B13SyncLearningEnrolment = SyncLearningEnrolment;
export type B13SyncReviewEvent = SyncReviewEvent;

export const createInitialRecallCardStateWitness: (
  seed: RecallCardSeed,
) => RecallCardState = createInitialRecallCardState;

export const clampEventReviewedAtWitness: (
  clientReviewedAt: Date | null,
  cardCreatedAt: Date,
  receivedAt: Date,
) => Date = clampEventReviewedAt;

export const classifyReviewReplayWitness: (
  stored: StoredReviewEventFingerprint | null,
  incoming: ReviewEventInput,
) => ValidatedReviewEvent = classifyReviewReplay;

export const foldRecallCardWitness: (
  seed: RecallCardSeed,
  events: readonly ReviewLedgerEvent[],
) => RecallCardState = foldRecallCard;

export const planDailyReviewWitness: typeof planDailyReview = planDailyReview;

export const setLearningEnrolmentWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  input: LearningSetEnrolmentInput,
  now?: Date,
) => ReturnType<typeof setLearningEnrolment> = setLearningEnrolment;

export const listLearningEnrolmentsWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  input: LearningListEnrolmentsInput,
) => ReturnType<typeof listLearningEnrolments> = listLearningEnrolments;

export const bulkPauseProjectLearningWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  input: LearningBulkPauseProjectInput,
  now?: Date,
) => ReturnType<typeof bulkPauseProjectLearning> = bulkPauseProjectLearning;

export const setProjectLearningPausedWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  input: { readonly projectId: string; readonly learningPaused: boolean },
) => ReturnType<typeof setProjectLearningPaused> = setProjectLearningPaused;

export const createRecallCardWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  input: CreateRecallCardInput,
  now?: Date,
) => ReturnType<typeof createRecallCard> = createRecallCard;

export const recordReviewEventsWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  input: RecordReviewEventsInput,
  now?: Date,
) => ReturnType<typeof recordReviewEvents> = recordReviewEvents;

export const getDailyReviewPlanWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  input: DailyReviewQueryInput,
  now?: Date,
) => ReturnType<typeof getDailyReviewPlan> = getDailyReviewPlan;
