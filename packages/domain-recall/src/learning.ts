import type {
  ExposureSurface,
  LearningSubject,
  RecallMode,
  ReviewEventInput,
  ReviewMode,
  ReviewRating,
} from "@almetia/schemas";
import type { Card } from "ts-fsrs";
import {
  activeScheduler,
  type RecallCardState,
  toFsrsGrade,
  toFsrsState,
} from "./scheduler";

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

export function clampEventReviewedAt(
  clientReviewedAt: Date | null,
  cardCreatedAt: Date,
  receivedAt: Date,
): Date {
  const lowerMs = cardCreatedAt.getTime();
  const upperMs = Math.max(lowerMs, receivedAt.getTime());
  const candidateMs =
    clientReviewedAt !== null && Number.isFinite(clientReviewedAt.getTime())
      ? clientReviewedAt.getTime()
      : receivedAt.getTime();
  const clampedMs = Math.min(upperMs, Math.max(lowerMs, candidateMs));
  return new Date(clampedMs);
}

export function foldRecallCard(
  seed: RecallCardSeed,
  events: readonly ReviewLedgerEvent[],
): RecallCardState {
  const deduped = new Map<string, RecallEvent>();

  for (const event of events) {
    if (event.mode !== "recall" || event.cardId !== seed.id) {
      continue;
    }
    const existing = deduped.get(event.clientEventId);
    if (
      existing === undefined ||
      event.receivedAt.getTime() < existing.receivedAt.getTime()
    ) {
      deduped.set(event.clientEventId, event);
    }
  }

  if (deduped.size === 0) {
    return createInitialRecallCardState(seed);
  }

  const ordered: {
    readonly event: RecallEvent;
    readonly clampedAt: Date;
    readonly clampedMs: number;
  }[] = [];

  for (const event of deduped.values()) {
    const clampedAt = clampEventReviewedAt(
      event.clientReviewedAt,
      seed.createdAt,
      event.receivedAt,
    );
    ordered.push({
      event,
      clampedAt,
      clampedMs: clampedAt.getTime(),
    });
  }

  ordered.sort((a, b) => {
    const timeDelta = a.clampedMs - b.clampedMs;
    if (timeDelta !== 0) return timeDelta;
    if (a.event.clientEventId < b.event.clientEventId) return -1;
    if (a.event.clientEventId > b.event.clientEventId) return 1;
    return 0;
  });

  let fsrsCard: Card = {
    due: seed.createdAt,
    stability: 0,
    difficulty: 0,
    elapsed_days: 0,
    scheduled_days: 0,
    learning_steps: 0,
    reps: 0,
    lapses: 0,
    state: toFsrsState(0),
  };

  let lastReviewAt: Date | null = null;

  for (const step of ordered) {
    const record = activeScheduler.next(
      fsrsCard,
      step.clampedAt,
      toFsrsGrade(step.event.rating),
    );
    fsrsCard = record.card;
    lastReviewAt = record.log.review;
  }

  return {
    id: seed.id,
    mode: seed.mode,
    dueAt: fsrsCard.due,
    stability: fsrsCard.stability,
    difficulty: fsrsCard.difficulty,
    elapsedDays: Math.max(0, Math.round(fsrsCard.elapsed_days)),
    scheduledDays: Math.max(0, Math.round(fsrsCard.scheduled_days)),
    reps: fsrsCard.reps,
    lapses: fsrsCard.lapses,
    state: Number(fsrsCard.state),
    lastReviewAt,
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
        stored.highlightId === subject.highlightId && stored.noteId === null
      );
    case "note":
      return stored.noteId === subject.noteId && stored.highlightId === null;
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
      if (stored.cardId !== incoming.cardId) {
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
}

export interface DailyRediscoverCandidate {
  readonly subjectKey: string;
  readonly enrolled: boolean;
  readonly pausedByProject?: boolean;
  readonly isFavorite?: boolean;
  readonly lastSeenAt: Date | null;
  readonly createdAt: Date;
}

export interface DailyReflectCandidate {
  readonly subjectKey: string;
  readonly enrolled: boolean;
  readonly pausedByProject?: boolean;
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

export function planDailyReview<
  TRecall extends DailyRecallCandidate,
  TRediscover extends DailyRediscoverCandidate,
  TReflect extends DailyReflectCandidate,
>(input: {
  readonly recall: readonly TRecall[];
  readonly rediscover: readonly TRediscover[];
  readonly reflect: readonly TReflect[];
  readonly now: Date;
  readonly limits: DailyReviewLimits;
  readonly seed: number;
}): DailyReviewPlan<TRecall, TRediscover, TReflect> {
  const nowMs = input.now.getTime();
  const usedSubjects = new Set<string>();

  const eligibleRecall = input.recall
    .filter(
      (entry) =>
        entry.enrolled &&
        entry.pausedByProject !== true &&
        !entry.card.muted &&
        entry.card.dueAt.getTime() <= nowMs,
    )
    .sort((a, b) => {
      const dueDelta = a.card.dueAt.getTime() - b.card.dueAt.getTime();
      if (dueDelta !== 0) return dueDelta;
      return a.card.id < b.card.id ? -1 : a.card.id > b.card.id ? 1 : 0;
    });

  const selectedRecall = eligibleRecall.slice(
    0,
    Math.max(0, input.limits.recall),
  );
  for (const entry of selectedRecall) {
    usedSubjects.add(entry.subjectKey);
  }

  const rediscoverBySubject = new Map<string, TRediscover>();
  for (const entry of input.rediscover) {
    if (
      !entry.enrolled ||
      entry.pausedByProject === true ||
      usedSubjects.has(entry.subjectKey) ||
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
    usedSubjects.add(entry.subjectKey);
  }

  const reflectBySubject = new Map<string, TReflect>();
  for (const entry of input.reflect) {
    if (
      !entry.enrolled ||
      entry.pausedByProject === true ||
      usedSubjects.has(entry.subjectKey) ||
      reflectBySubject.has(entry.subjectKey)
    ) {
      continue;
    }
    reflectBySubject.set(entry.subjectKey, entry);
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
    recall: selectedRecall,
    rediscover: selectedRediscover,
    reflect: selectedReflect,
  };
}
