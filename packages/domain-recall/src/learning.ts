import type {
  BrainState,
  ExposureSurface,
  LearningSubject,
  ObservedReviewEvidence,
  PendingAgentReviewStatus,
  RecallMode,
  ReviewEventInput,
  ReviewMode,
  ReviewRating,
  TriageState,
} from "@almetia/schemas";
import {
  ACTIVE_FSRS_PARAMETERS,
  isUnreadNoneDocument,
  type RecallCardState,
} from "./scheduler";

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const FSRS_S_MIN = 0.01;
const FSRS_S_MAX = 36_500;
const STATE_NEW = 0;
const STATE_LEARNING = 1;
const STATE_REVIEW = 2;
const STATE_RELEARNING = 3;

function round8(value: number): number {
  return Math.round(value * 1e8) / 1e8;
}

function clampNumber(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function parseStepMinutes(step: string): number {
  const unit = step.slice(-1);
  const amount = Number.parseInt(step.slice(0, -1), 10);
  if (!Number.isFinite(amount) || amount < 0) return 0;
  if (unit === "m") return amount;
  if (unit === "h") return amount * 60;
  if (unit === "d") return amount * 1440;
  return 0;
}

function weightAt(weights: readonly number[], index: number): number {
  return weights[index] ?? 0;
}

const FSRS_W = ACTIVE_FSRS_PARAMETERS.w;
const W0 = weightAt(FSRS_W, 0);
const W1 = weightAt(FSRS_W, 1);
const W2 = weightAt(FSRS_W, 2);
const W3 = weightAt(FSRS_W, 3);
const W4 = weightAt(FSRS_W, 4);
const W5 = weightAt(FSRS_W, 5);
const W6 = weightAt(FSRS_W, 6);
const W7 = weightAt(FSRS_W, 7);
const W8 = weightAt(FSRS_W, 8);
const W9 = weightAt(FSRS_W, 9);
const W10 = weightAt(FSRS_W, 10);
const W11 = weightAt(FSRS_W, 11);
const W12 = weightAt(FSRS_W, 12);
const W13 = weightAt(FSRS_W, 13);
const W14 = weightAt(FSRS_W, 14);
const W15 = weightAt(FSRS_W, 15);
const W16 = weightAt(FSRS_W, 16);
const W17 = weightAt(FSRS_W, 17);
const W18 = weightAt(FSRS_W, 18);
const W19 = weightAt(FSRS_W, 19);
const W20 = weightAt(FSRS_W, 20);

const FSRS_DECAY = -W20;
const FSRS_FACTOR = round8(
  Math.exp(Math.pow(FSRS_DECAY, -1) * Math.log(0.9)) - 1,
);
const FSRS_INTERVAL_MODIFIER = round8(
  (Math.pow(ACTIVE_FSRS_PARAMETERS.request_retention, 1 / FSRS_DECAY) - 1) /
    FSRS_FACTOR,
);
const FSRS_MAX_INTERVAL = ACTIVE_FSRS_PARAMETERS.maximum_interval;
const FSRS_D0_EASY = round8(W4 - Math.exp(3 * W5) + 1);
const FSRS_EXP_W8 = Math.exp(W8);
const FSRS_S_MIN_DIVISOR = Math.exp(W17 * W18);
const LEARNING_STEPS_MINUTES: readonly number[] =
  ACTIVE_FSRS_PARAMETERS.learning_steps.map(parseStepMinutes);
const RELEARNING_STEPS_MINUTES: readonly number[] =
  ACTIVE_FSRS_PARAMETERS.relearning_steps.map(parseStepMinutes);

function fsrsInitStability(rating: ReviewRating): number {
  switch (rating) {
    case 1:
      return Math.max(W0, 0.1);
    case 2:
      return Math.max(W1, 0.1);
    case 3:
      return Math.max(W2, 0.1);
    case 4:
      return Math.max(W3, 0.1);
  }
}

function fsrsInitDifficulty(rating: ReviewRating): number {
  return round8(W4 - Math.exp((rating - 1) * W5) + 1);
}

function fsrsNextDifficulty(difficulty: number, rating: ReviewRating): number {
  const delta = -W6 * (rating - 3);
  const nextD = difficulty + round8((delta * (10 - difficulty)) / 9);
  return clampNumber(round8(W7 * FSRS_D0_EASY + (1 - W7) * nextD), 1, 10);
}

function fsrsForgettingCurve(elapsedDays: number, stability: number): number {
  return round8(
    Math.pow(1 + (FSRS_FACTOR * elapsedDays) / stability, FSRS_DECAY),
  );
}

function fsrsNextRecallStability(
  difficulty: number,
  stability: number,
  retrievability: number,
  rating: ReviewRating,
): number {
  const hardPenalty = rating === 2 ? W15 : 1;
  const easyBonus = rating === 4 ? W16 : 1;
  return round8(
    clampNumber(
      stability *
        (1 +
          FSRS_EXP_W8 *
            (11 - difficulty) *
            Math.pow(stability, -W9) *
            (Math.exp((1 - retrievability) * W10) - 1) *
            hardPenalty *
            easyBonus),
      FSRS_S_MIN,
      FSRS_S_MAX,
    ),
  );
}

function fsrsNextForgetStability(
  difficulty: number,
  stability: number,
  retrievability: number,
): number {
  return round8(
    clampNumber(
      W11 *
        Math.pow(difficulty, -W12) *
        (Math.pow(stability + 1, W13) - 1) *
        Math.exp((1 - retrievability) * W14),
      FSRS_S_MIN,
      FSRS_S_MAX,
    ),
  );
}

function fsrsNextShortTermStability(
  stability: number,
  rating: ReviewRating,
): number {
  const sinc = Math.pow(stability, -W19) * Math.exp(W17 * (rating - 3 + W18));
  const maskedSinc = rating >= 3 ? Math.max(sinc, 1) : sinc;
  return round8(clampNumber(stability * maskedSinc, FSRS_S_MIN, FSRS_S_MAX));
}

function fsrsNextInterval(stability: number): number {
  return Math.min(
    Math.max(1, Math.round(stability * FSRS_INTERVAL_MODIFIER)),
    FSRS_MAX_INTERVAL,
  );
}

function resolveLearningStepMinutes(
  state: number,
  currentStep: number,
  rating: ReviewRating,
): { readonly scheduledMinutes: number; readonly nextStep: number } {
  const steps =
    state === STATE_RELEARNING || state === STATE_REVIEW
      ? RELEARNING_STEPS_MINUTES
      : LEARNING_STEPS_MINUTES;
  const stepsLength = steps.length;
  const effectiveStep =
    state === STATE_LEARNING && rating !== 1 && rating !== 2
      ? currentStep + 1
      : currentStep;
  if (stepsLength === 0 || effectiveStep >= stepsLength) {
    return { scheduledMinutes: 0, nextStep: 0 };
  }
  const firstStep = steps[0] ?? 0;
  if (state === STATE_REVIEW) {
    if (rating === 1) {
      const stepInfo = steps[Math.max(0, effectiveStep)] ?? 0;
      return { scheduledMinutes: Math.max(0, stepInfo), nextStep: 0 };
    }
    return { scheduledMinutes: 0, nextStep: 0 };
  }
  if (rating === 1) {
    return { scheduledMinutes: Math.max(0, firstStep), nextStep: 0 };
  }
  if (rating === 2) {
    const hardMinutes =
      stepsLength === 1
        ? Math.round(firstStep * 1.5)
        : Math.round((firstStep + (steps[1] ?? firstStep)) / 2);
    return {
      scheduledMinutes: Math.max(0, hardMinutes),
      nextStep: Math.max(0, effectiveStep),
    };
  }
  if (rating === 3) {
    const nextIdx = effectiveStep + 1;
    const nextStepMinutes = steps[nextIdx];
    if (nextStepMinutes !== undefined && nextStepMinutes > 0) {
      return {
        scheduledMinutes: Math.round(nextStepMinutes),
        nextStep: nextIdx,
      };
    }
  }
  return { scheduledMinutes: 0, nextStep: 0 };
}

export interface RecallCardSeed {
  readonly id: string;
  readonly mode: RecallMode;
  readonly createdAt: Date;
  readonly muted: boolean;
}

export interface RecallEvent {
  readonly mode: "recall";
  readonly clientEventId: string;
  readonly cardId: string;
  readonly rating: ReviewRating;
  readonly clientReviewedAt: Date | null;
  readonly receivedAt: Date;
  readonly durationMs?: number | null | undefined;
}

export interface NonRecallEvent {
  readonly mode: "rediscover" | "reflect" | "exposure";
  readonly clientEventId: string;
  readonly cardId: null;
  readonly rating: null;
  readonly clientReviewedAt: Date | null;
  readonly receivedAt: Date;
  readonly durationMs?: number | null | undefined;
}

export type ReviewLedgerEvent = RecallEvent | NonRecallEvent;

export interface StoredReviewEventFingerprint {
  readonly clientEventId: string;
  readonly mode: ReviewMode;
  readonly highlightId: string | null;
  readonly noteId: string | null;
  readonly cardId: string | null;
  readonly rating: ReviewRating | null;
  readonly surface: ExposureSurface | null;
  readonly clientReviewedAt: Date | null;
  readonly reviewedAt: Date;
  readonly durationMs: number | null;
  readonly evidence?: ObservedReviewEvidence | null | undefined;
}

export function observedEvidenceMatches(
  stored: ObservedReviewEvidence | null,
  incoming: ObservedReviewEvidence | null,
): boolean {
  if (stored === null && incoming === null) return true;
  if (stored === null || incoming === null) return false;
  return (
    stored.prompt === incoming.prompt &&
    stored.userResponse === incoming.userResponse &&
    stored.rationale === incoming.rationale &&
    stored.confidence === incoming.confidence
  );
}

export type ValidatedReviewEvent =
  | { readonly kind: "new"; readonly event: ReviewEventInput }
  | { readonly kind: "duplicate"; readonly event: ReviewEventInput }
  | { readonly kind: "conflict"; readonly reason: string };

export function createInitialRecallCardState(
  seed: RecallCardSeed,
): RecallCardState {
  return {
    id: seed.id,
    mode: seed.mode,
    dueAt: seed.createdAt,
    stability: 0,
    difficulty: 0,
    elapsedDays: 0,
    scheduledDays: 0,
    reps: 0,
    lapses: 0,
    state: 0,
    lastReviewAt: null,
    muted: seed.muted,
  };
}

function clampEventReviewedAtMs(
  clientReviewedAt: Date | null,
  cardCreatedMs: number,
  receivedMs: number,
): number {
  const upperMs = Math.max(cardCreatedMs, receivedMs);
  const clientMs =
    clientReviewedAt === null ? Number.NaN : clientReviewedAt.getTime();
  const candidateMs = Number.isFinite(clientMs) ? clientMs : receivedMs;
  return Math.min(upperMs, Math.max(cardCreatedMs, candidateMs));
}

export function clampEventReviewedAt(
  clientReviewedAt: Date | null,
  cardCreatedAt: Date,
  receivedAt: Date,
): Date {
  return new Date(
    clampEventReviewedAtMs(
      clientReviewedAt,
      cardCreatedAt.getTime(),
      receivedAt.getTime(),
    ),
  );
}

export function foldRecallCard(
  seed: RecallCardSeed,
  events: readonly ReviewLedgerEvent[],
): RecallCardState {
  const canonicalSeedId = seed.id.toLowerCase();
  const deduped = new Map<string, RecallEvent>();

  for (const event of events) {
    if (
      event.mode !== "recall" ||
      event.cardId.toLowerCase() !== canonicalSeedId
    ) {
      continue;
    }
    const canonicalEventId = event.clientEventId.toLowerCase();
    const existing = deduped.get(canonicalEventId);
    if (
      existing === undefined ||
      event.receivedAt.getTime() < existing.receivedAt.getTime()
    ) {
      deduped.set(canonicalEventId, event);
    }
  }

  if (deduped.size === 0) {
    return createInitialRecallCardState(seed);
  }

  const cardCreatedMs = seed.createdAt.getTime();
  const ordered: {
    readonly event: RecallEvent;
    readonly canonicalEventId: string;
    readonly clampedMs: number;
  }[] = [];

  for (const [canonicalEventId, event] of deduped.entries()) {
    ordered.push({
      event,
      canonicalEventId,
      clampedMs: clampEventReviewedAtMs(
        event.clientReviewedAt,
        cardCreatedMs,
        event.receivedAt.getTime(),
      ),
    });
  }

  ordered.sort((a, b) => {
    const timeDelta = a.clampedMs - b.clampedMs;
    if (timeDelta !== 0) return timeDelta;
    if (a.canonicalEventId < b.canonicalEventId) return -1;
    if (a.canonicalEventId > b.canonicalEventId) return 1;
    return 0;
  });

  let dueMs = cardCreatedMs;
  let stability = 0;
  let difficulty = 0;
  let elapsedDays = 0;
  let scheduledDays = 0;
  let learningSteps = 0;
  let reps = 0;
  let lapses = 0;
  let state = STATE_NEW;
  let lastReviewMs = 0;
  let hasLastReview = false;

  for (const step of ordered) {
    const nowMs = step.clampedMs;
    const rating = step.event.rating;
    const interval =
      state !== STATE_NEW && hasLastReview
        ? Math.floor(nowMs / DAY_MS) - Math.floor(lastReviewMs / DAY_MS)
        : 0;
    elapsedDays = interval;
    lastReviewMs = nowMs;
    hasLastReview = true;
    reps += 1;

    if (state === STATE_NEW) {
      difficulty = clampNumber(fsrsInitDifficulty(rating), 1, 10);
      stability = fsrsInitStability(rating);
      const stepInfo = resolveLearningStepMinutes(
        STATE_NEW,
        learningSteps,
        rating,
      );
      if (stepInfo.scheduledMinutes > 0 && stepInfo.scheduledMinutes < 1440) {
        learningSteps = stepInfo.nextStep;
        scheduledDays = 0;
        state = STATE_LEARNING;
        dueMs = nowMs + Math.round(stepInfo.scheduledMinutes) * MINUTE_MS;
      } else if (stepInfo.scheduledMinutes >= 1440) {
        learningSteps = stepInfo.nextStep;
        scheduledDays = Math.floor(stepInfo.scheduledMinutes / 1440);
        state = STATE_REVIEW;
        dueMs = nowMs + Math.round(stepInfo.scheduledMinutes) * MINUTE_MS;
      } else {
        learningSteps = 0;
        scheduledDays = fsrsNextInterval(stability);
        state = STATE_REVIEW;
        dueMs = nowMs + scheduledDays * DAY_MS;
      }
    } else if (state === STATE_LEARNING || state === STATE_RELEARNING) {
      const prevState = state;
      difficulty = fsrsNextDifficulty(difficulty, rating);
      stability = fsrsNextShortTermStability(stability, rating);
      const stepInfo = resolveLearningStepMinutes(
        prevState,
        learningSteps,
        rating,
      );
      if (stepInfo.scheduledMinutes > 0 && stepInfo.scheduledMinutes < 1440) {
        learningSteps = stepInfo.nextStep;
        scheduledDays = 0;
        state = prevState;
        dueMs = nowMs + Math.round(stepInfo.scheduledMinutes) * MINUTE_MS;
      } else if (stepInfo.scheduledMinutes >= 1440) {
        learningSteps = stepInfo.nextStep;
        scheduledDays = Math.floor(stepInfo.scheduledMinutes / 1440);
        state = STATE_REVIEW;
        dueMs = nowMs + Math.round(stepInfo.scheduledMinutes) * MINUTE_MS;
      } else {
        learningSteps = 0;
        scheduledDays = fsrsNextInterval(stability);
        state = STATE_REVIEW;
        dueMs = nowMs + scheduledDays * DAY_MS;
      }
    } else {
      const retrievability = fsrsForgettingCurve(interval, stability);
      if (rating === 1) {
        const nextD = fsrsNextDifficulty(difficulty, 1);
        const sMin = round8(stability / FSRS_S_MIN_DIVISOR);
        const sAfterFail = fsrsNextForgetStability(
          difficulty,
          stability,
          retrievability,
        );
        difficulty = nextD;
        stability = clampNumber(sMin, FSRS_S_MIN, sAfterFail);
        lapses += 1;
        const stepInfo = resolveLearningStepMinutes(
          STATE_REVIEW,
          learningSteps,
          1,
        );
        if (stepInfo.scheduledMinutes > 0 && stepInfo.scheduledMinutes < 1440) {
          learningSteps = stepInfo.nextStep;
          scheduledDays = 0;
          state = STATE_RELEARNING;
          dueMs = nowMs + Math.round(stepInfo.scheduledMinutes) * MINUTE_MS;
        } else if (stepInfo.scheduledMinutes >= 1440) {
          learningSteps = stepInfo.nextStep;
          scheduledDays = Math.floor(stepInfo.scheduledMinutes / 1440);
          state = STATE_REVIEW;
          dueMs = nowMs + Math.round(stepInfo.scheduledMinutes) * MINUTE_MS;
        } else {
          learningSteps = 0;
          scheduledDays = fsrsNextInterval(stability);
          state = STATE_REVIEW;
          dueMs = nowMs + scheduledDays * DAY_MS;
        }
      } else {
        const sHard = fsrsNextRecallStability(
          difficulty,
          stability,
          retrievability,
          2,
        );
        const sGood = fsrsNextRecallStability(
          difficulty,
          stability,
          retrievability,
          3,
        );
        let hardIvl = fsrsNextInterval(sHard);
        let goodIvl = fsrsNextInterval(sGood);
        hardIvl = Math.min(hardIvl, goodIvl);
        goodIvl = Math.max(goodIvl, hardIvl + 1);
        if (rating === 2) {
          difficulty = fsrsNextDifficulty(difficulty, 2);
          stability = sHard;
          scheduledDays = hardIvl;
        } else if (rating === 3) {
          difficulty = fsrsNextDifficulty(difficulty, 3);
          stability = sGood;
          scheduledDays = goodIvl;
        } else {
          const sEasy = fsrsNextRecallStability(
            difficulty,
            stability,
            retrievability,
            4,
          );
          difficulty = fsrsNextDifficulty(difficulty, 4);
          stability = sEasy;
          scheduledDays = Math.max(fsrsNextInterval(sEasy), goodIvl + 1);
        }
        learningSteps = 0;
        state = STATE_REVIEW;
        dueMs = nowMs + scheduledDays * DAY_MS;
      }
    }
  }

  return {
    id: seed.id,
    mode: seed.mode,
    dueAt: new Date(dueMs),
    stability,
    difficulty,
    elapsedDays: Math.max(0, Math.round(elapsedDays)),
    scheduledDays: Math.max(0, Math.round(scheduledDays)),
    reps,
    lapses,
    state,
    lastReviewAt: hasLastReview ? new Date(lastReviewMs) : null,
    muted: seed.muted,
  };
}

function subjectMatches(
  stored: StoredReviewEventFingerprint,
  subject: LearningSubject,
): boolean {
  switch (subject.kind) {
    case "highlight":
      return (
        stored.highlightId !== null &&
        stored.highlightId.toLowerCase() ===
          subject.highlightId.toLowerCase() &&
        stored.noteId === null
      );
    case "note":
      return (
        stored.noteId !== null &&
        stored.noteId.toLowerCase() === subject.noteId.toLowerCase() &&
        stored.highlightId === null
      );
    default: {
      const exhaustive: never = subject;
      return exhaustive;
    }
  }
}

export function classifyReviewReplay(
  stored: StoredReviewEventFingerprint | null,
  incoming: ReviewEventInput,
): ValidatedReviewEvent {
  if (stored === null) {
    return { kind: "new", event: incoming };
  }

  if (stored.mode !== incoming.mode) {
    return {
      kind: "conflict",
      reason: `Event mode mismatch: stored ${stored.mode}, received ${incoming.mode}`,
    };
  }

  const incomingMs = Date.parse(incoming.reviewedAt);
  const storedMs = (stored.clientReviewedAt ?? stored.reviewedAt).getTime();
  if (!Number.isFinite(incomingMs) || storedMs !== incomingMs) {
    return {
      kind: "conflict",
      reason: "Event reviewedAt timestamp mismatch for existing clientEventId",
    };
  }

  switch (incoming.mode) {
    case "recall": {
      if (
        stored.cardId === null ||
        stored.cardId.toLowerCase() !== incoming.cardId.toLowerCase()
      ) {
        return {
          kind: "conflict",
          reason: "Event cardId mismatch for existing clientEventId",
        };
      }
      if (stored.rating !== incoming.rating) {
        return {
          kind: "conflict",
          reason: "Event rating mismatch for existing clientEventId",
        };
      }
      if (stored.surface !== null) {
        return {
          kind: "conflict",
          reason: "Event surface mismatch for existing clientEventId",
        };
      }
      const incomingDuration = incoming.durationMs ?? null;
      if (stored.durationMs !== incomingDuration) {
        return {
          kind: "conflict",
          reason: "Event durationMs mismatch for existing clientEventId",
        };
      }
      if (
        stored.evidence !== undefined &&
        !observedEvidenceMatches(stored.evidence, incoming.evidence ?? null)
      ) {
        return {
          kind: "conflict",
          reason: "Event evidence mismatch for existing clientEventId",
        };
      }
      return { kind: "duplicate", event: incoming };
    }
    case "rediscover":
    case "reflect": {
      if (!subjectMatches(stored, incoming.subject)) {
        return {
          kind: "conflict",
          reason: "Event subject mismatch for existing clientEventId",
        };
      }
      if (
        stored.cardId !== null ||
        stored.rating !== null ||
        stored.surface !== null
      ) {
        return {
          kind: "conflict",
          reason: "Event payload mismatch for existing clientEventId",
        };
      }
      const incomingDuration = incoming.durationMs ?? null;
      if (stored.durationMs !== incomingDuration) {
        return {
          kind: "conflict",
          reason: "Event durationMs mismatch for existing clientEventId",
        };
      }
      return { kind: "duplicate", event: incoming };
    }
    case "exposure": {
      if (!subjectMatches(stored, incoming.subject)) {
        return {
          kind: "conflict",
          reason: "Event subject mismatch for existing clientEventId",
        };
      }
      if (stored.surface !== incoming.surface) {
        return {
          kind: "conflict",
          reason: "Event surface mismatch for existing clientEventId",
        };
      }
      if (
        stored.cardId !== null ||
        stored.rating !== null ||
        stored.durationMs !== null
      ) {
        return {
          kind: "conflict",
          reason: "Event payload mismatch for existing clientEventId",
        };
      }
      return { kind: "duplicate", event: incoming };
    }
    default: {
      const exhaustive: never = incoming;
      return exhaustive;
    }
  }
}

export interface DailyRecallCandidate {
  readonly card: RecallCardState;
  readonly subjectKey: string;
  readonly enrolled: boolean;
  readonly pausedByProject?: boolean;
  readonly documentReadingStatus?: TriageState | string | null;
  readonly documentBrainStatus?: BrainState | string | null;
}

export interface PracticeCandidate extends DailyRecallCandidate {
  readonly recentMissCount: number;
}

export type PracticeInput<T extends PracticeCandidate = PracticeCandidate> =
  readonly T[];
export type PracticeSelection<T extends PracticeCandidate = PracticeCandidate> =
  readonly T[];

export function eligibleRecall<T extends DailyRecallCandidate>(
  candidates: readonly T[],
): readonly T[] {
  return candidates.filter(
    (entry) =>
      entry.enrolled &&
      entry.pausedByProject !== true &&
      !entry.card.muted &&
      !isUnreadNoneDocument(
        entry.documentReadingStatus,
        entry.documentBrainStatus,
      ),
  );
}

function byDueTime(a: DailyRecallCandidate, b: DailyRecallCandidate) {
  const dueDelta = a.card.dueAt.getTime() - b.card.dueAt.getTime();
  if (dueDelta !== 0) return dueDelta;
  return a.card.id < b.card.id ? -1 : a.card.id > b.card.id ? 1 : 0;
}

export function rankPractice<T extends PracticeCandidate>(
  candidates: PracticeInput<T>,
): PracticeInput<T> {
  return candidates.toSorted(
    (a, b) => b.recentMissCount - a.recentMissCount || byDueTime(a, b),
  );
}

export function firstFiveDistinct<T extends PracticeCandidate>(
  ranked: PracticeInput<T>,
): PracticeSelection<T> {
  const selected = new Map<string, T>();
  for (const entry of ranked) {
    if (selected.has(entry.card.id)) continue;
    selected.set(entry.card.id, entry);
    if (selected.size === 5) break;
  }
  return [...selected.values()];
}

export function selectExtraPractice<T extends PracticeCandidate>(
  candidates: PracticeInput<T>,
): PracticeSelection<T> {
  return firstFiveDistinct(rankPractice(eligibleRecall(candidates)));
}

export interface DailyRediscoverCandidate {
  readonly subjectKey: string;
  readonly enrolled: boolean;
  readonly pausedByProject?: boolean;
  readonly documentReadingStatus?: TriageState | string | null;
  readonly documentBrainStatus?: BrainState | string | null;
  readonly isFavorite?: boolean;
  readonly lastSeenAt: Date | null;
  readonly createdAt: Date;
}

export interface DailyReflectCandidate {
  readonly subjectKey: string;
  readonly enrolled: boolean;
  readonly pausedByProject?: boolean;
  readonly documentReadingStatus?: TriageState | string | null;
  readonly documentBrainStatus?: BrainState | string | null;
  readonly lastReflectedAt: Date | null;
  readonly createdAt: Date;
}

export interface DailyReviewLimits {
  readonly recall: number;
  readonly rediscover: number;
  readonly reflect: number;
}

export interface DailyReviewPlan<
  TRecall extends DailyRecallCandidate,
  TRediscover extends DailyRediscoverCandidate,
  TReflect extends DailyReflectCandidate,
> {
  readonly totalDueRecall: number;
  readonly hasMoreRecall: boolean;
  readonly recall: readonly TRecall[];
  readonly rediscover: readonly TRediscover[];
  readonly reflect: readonly TReflect[];
}

function deterministicUnitHash(seed: number, key: string): number {
  let hash = (2166136261 ^ (seed | 0)) >>> 0;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d) >>> 0;
  hash ^= hash >>> 15;
  hash = Math.imul(hash, 0x846ca68b) >>> 0;
  hash ^= hash >>> 16;
  return (hash >>> 0) / 4294967296;
}

function daysSince(nowMs: number, previous: Date | null): number {
  if (previous === null) {
    return 3650;
  }
  return Math.max(0, (nowMs - previous.getTime()) / 86_400_000);
}

type RecallPosition = Pick<RecallCardState, "dueAt" | "id">;
export interface DueInput<T extends DailyRecallCandidate> {
  readonly after?: RecallPosition | undefined;
  readonly recall: readonly T[];
  readonly now: Date;
  readonly limit: number;
}
export interface DueSummary<T extends DailyRecallCandidate> {
  readonly totalDueRecall: number;
  readonly hasMoreRecall: boolean;
  readonly recall: readonly T[];
}

export function countDueRecall<T extends DailyRecallCandidate>(
  input: DueInput<T>,
): DueSummary<T> {
  const nowMs = input.now.getTime();
  const due = eligibleRecall(input.recall)
    .filter((entry) => entry.card.dueAt.getTime() <= nowMs)
    .sort(byDueTime);

  const { after } = input;
  const offset = after
    ? due.findIndex(
        ({ card }) =>
          card.dueAt.getTime() > after.dueAt.getTime() ||
          (card.dueAt.getTime() === after.dueAt.getTime() &&
            card.id > after.id),
      )
    : 0;
  const start = offset < 0 ? due.length : offset;
  const end = start + Math.max(0, input.limit);
  return {
    totalDueRecall: due.length,
    hasMoreRecall: end < due.length,
    recall: due.slice(start, end),
  };
}

export function planDailyReview<
  TRecall extends DailyRecallCandidate,
  TRediscover extends DailyRediscoverCandidate,
  TReflect extends DailyReflectCandidate,
>(input: {
  readonly recall: readonly TRecall[];
  readonly rediscover: readonly TRediscover[];
  readonly reflect: readonly TReflect[];
  readonly reserveReflectKeys?: readonly string[];
  readonly now: Date;
  readonly limits: DailyReviewLimits;
  readonly after?: RecallPosition | undefined;
  readonly seed: number;
}): DailyReviewPlan<TRecall, TRediscover, TReflect> {
  const nowMs = input.now.getTime();
  const usedSubjects = new Set<string>();

  const {
    totalDueRecall,
    hasMoreRecall,
    recall: selectedRecall,
  } = countDueRecall({
    after: input.after,
    recall: input.recall,
    limit: input.limits.recall,
    now: input.now,
  });
  for (const entry of selectedRecall) {
    usedSubjects.add(entry.subjectKey);
  }

  const reflectBySubject = new Map<string, TReflect>();
  for (const entry of input.reflect) {
    if (
      !entry.enrolled ||
      entry.pausedByProject === true ||
      isUnreadNoneDocument(
        entry.documentReadingStatus,
        entry.documentBrainStatus,
      ) ||
      usedSubjects.has(entry.subjectKey) ||
      reflectBySubject.has(entry.subjectKey)
    ) {
      continue;
    }
    reflectBySubject.set(entry.subjectKey, entry);
  }

  const reserved = new Set<string>();
  for (const key of input.reserveReflectKeys ?? []) {
    if (reserved.size >= input.limits.reflect) break;
    if (reflectBySubject.has(key)) reserved.add(key);
  }

  const rediscoverBySubject = new Map<string, TRediscover>();
  for (const entry of input.rediscover) {
    if (
      !entry.enrolled ||
      entry.pausedByProject === true ||
      isUnreadNoneDocument(
        entry.documentReadingStatus,
        entry.documentBrainStatus,
      ) ||
      usedSubjects.has(entry.subjectKey) ||
      reserved.has(entry.subjectKey) ||
      rediscoverBySubject.has(entry.subjectKey)
    ) {
      continue;
    }
    rediscoverBySubject.set(entry.subjectKey, entry);
  }

  const scoredRediscover = [...rediscoverBySubject.values()].map((entry) => {
    const recencyScore = Math.min(daysSince(nowMs, entry.lastSeenAt), 365);
    const favoriteBonus = entry.isFavorite === true ? 14 : 0;
    const noise =
      deterministicUnitHash(input.seed, `rediscover:${entry.subjectKey}`) * 21;
    return {
      entry,
      score: recencyScore + favoriteBonus + noise,
    };
  });

  scoredRediscover.sort((a, b) => {
    const scoreDelta = b.score - a.score;
    if (scoreDelta !== 0) return scoreDelta;
    if (a.entry.subjectKey < b.entry.subjectKey) return -1;
    if (a.entry.subjectKey > b.entry.subjectKey) return 1;
    return 0;
  });

  const selectedRediscover = scoredRediscover
    .slice(0, Math.max(0, input.limits.rediscover))
    .map((scored) => scored.entry);
  for (const entry of selectedRediscover) {
    reflectBySubject.delete(entry.subjectKey);
  }

  const scoredReflect = [...reflectBySubject.values()].map((entry) => {
    const recencyScore = Math.min(daysSince(nowMs, entry.lastReflectedAt), 365);
    const noise =
      deterministicUnitHash(input.seed, `reflect:${entry.subjectKey}`) * 14;
    return {
      entry,
      score: recencyScore + noise,
    };
  });

  scoredReflect.sort((a, b) => {
    const priority =
      Number(reserved.has(b.entry.subjectKey)) -
      Number(reserved.has(a.entry.subjectKey));
    if (priority !== 0) return priority;
    const scoreDelta = b.score - a.score;
    if (scoreDelta !== 0) return scoreDelta;
    if (a.entry.subjectKey < b.entry.subjectKey) return -1;
    if (a.entry.subjectKey > b.entry.subjectKey) return 1;
    return 0;
  });

  const selectedReflect = scoredReflect
    .slice(0, Math.max(0, input.limits.reflect))
    .map((scored) => scored.entry);

  return {
    totalDueRecall,
    hasMoreRecall,
    recall: selectedRecall,
    rediscover: selectedRediscover,
    reflect: selectedReflect,
  };
}

export interface PendingAgentReviewState {
  readonly id: string;
  readonly clientEventId: string;
  readonly cardId: string;
  readonly proposedRating: ReviewRating;
  readonly reviewedAt: Date;
  readonly durationMs: number | null;
  readonly evidence: ObservedReviewEvidence;
  readonly status: PendingAgentReviewStatus;
  readonly expiresAt: Date;
}

export type PendingAgentReviewAction =
  | { readonly kind: "accept" }
  | { readonly kind: "adjust"; readonly rating: ReviewRating }
  | { readonly kind: "dismiss" };

export type PendingAgentReviewResolution =
  | {
      readonly ok: true;
      readonly nextStatus: "accepted" | "adjusted";
      readonly effectiveRating: ReviewRating;
      readonly shouldRecordReviewEvent: true;
    }
  | {
      readonly ok: true;
      readonly nextStatus: "dismissed";
      readonly effectiveRating: null;
      readonly shouldRecordReviewEvent: false;
    }
  | {
      readonly ok: false;
      readonly reason: "already_resolved" | "expired";
      readonly message: string;
    };

export function resolvePendingAgentReview(
  pending: Pick<
    PendingAgentReviewState,
    "status" | "proposedRating" | "expiresAt"
  >,
  action: PendingAgentReviewAction,
  now: Date,
): PendingAgentReviewResolution {
  if (pending.status !== "pending") {
    return {
      ok: false,
      reason: "already_resolved",
      message: "Pending agent review is already resolved",
    };
  }
  if (pending.expiresAt.getTime() <= now.getTime()) {
    return {
      ok: false,
      reason: "expired",
      message: "Pending agent review has expired",
    };
  }
  switch (action.kind) {
    case "accept":
      return {
        ok: true,
        nextStatus: "accepted",
        effectiveRating: pending.proposedRating,
        shouldRecordReviewEvent: true,
      };
    case "adjust":
      return {
        ok: true,
        nextStatus: "adjusted",
        effectiveRating: action.rating,
        shouldRecordReviewEvent: true,
      };
    case "dismiss":
      return {
        ok: true,
        nextStatus: "dismissed",
        effectiveRating: null,
        shouldRecordReviewEvent: false,
      };
    default: {
      const unreachable: never = action;
      return unreachable;
    }
  }
}

export type PendingReplayClassification =
  | { readonly kind: "match" }
  | { readonly kind: "conflict"; readonly reason: string };

export function classifyPendingAgentReviewReplay(
  stored: Pick<
    PendingAgentReviewState,
    "cardId" | "proposedRating" | "reviewedAt" | "durationMs" | "evidence"
  >,
  incoming: ReviewEventInput,
): PendingReplayClassification {
  if (incoming.mode !== "recall") {
    return {
      kind: "conflict",
      reason: `Event mode mismatch: stored pending recall, received ${incoming.mode}`,
    };
  }
  if (stored.cardId.toLowerCase() !== incoming.cardId.toLowerCase()) {
    return {
      kind: "conflict",
      reason: "Event cardId mismatch for existing clientEventId",
    };
  }
  if (stored.proposedRating !== incoming.rating) {
    return {
      kind: "conflict",
      reason: "Event rating mismatch for existing clientEventId",
    };
  }
  const incomingMs = Date.parse(incoming.reviewedAt);
  if (
    !Number.isFinite(incomingMs) ||
    stored.reviewedAt.getTime() !== incomingMs
  ) {
    return {
      kind: "conflict",
      reason: "Event reviewedAt timestamp mismatch for existing clientEventId",
    };
  }
  if (stored.durationMs !== (incoming.durationMs ?? null)) {
    return {
      kind: "conflict",
      reason: "Event durationMs mismatch for existing clientEventId",
    };
  }
  if (!observedEvidenceMatches(stored.evidence, incoming.evidence ?? null)) {
    return {
      kind: "conflict",
      reason: "Event evidence mismatch for existing clientEventId",
    };
  }
  return { kind: "match" };
}
