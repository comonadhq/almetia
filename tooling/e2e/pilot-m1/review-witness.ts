import type { AlmetiaDb } from "@almetia/db";
import type { LocalSpaceStore } from "@almetia/sqlite-sync";
import {
  type ReviewConflict,
  type ReviewResult,
  type SubmitRecallReviewOutcome,
  submitRecallReview,
} from "../../../apps/api/src/services/brain";
import {
  type ClampedReviewInput,
  clampReviewedAt,
  type RecallCard,
  type ReviewInput,
} from "../../../packages/domain-recall/src/scheduler";
import {
  type LocalReviewInput,
  type RecordedReview,
  recordReview,
} from "../../../packages/sqlite-sync/src/store";

export type B03RecallAggregate = RecallCard;
export type B03ReviewConflict = ReviewConflict;

export const clampWitness: (input: ReviewInput) => ReviewInput =
  clampReviewedAt;

export const clampBoundedWitness: (
  input: ReviewInput,
  bounds: {
    readonly cardCreatedAt: Date;
    readonly lastReviewedAt: Date | null;
    readonly receivedAt: Date;
  },
) => ClampedReviewInput = clampReviewedAt;

export const submitWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  input: ClampedReviewInput,
  now?: Date,
) => Promise<SubmitRecallReviewOutcome> = submitRecallReview;

export const recordLocalWitness: (
  store: LocalSpaceStore,
  input: LocalReviewInput,
) => RecordedReview = recordReview;

export type B03ReviewResult = ReviewResult;
