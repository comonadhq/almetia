import type { LearningSubject, ReviewEventInput } from "@almetia/schemas";
import type {
  DailyReviewPlan,
  DailyReviewRecallItem,
  DailyReviewRediscoverItem,
  DailyReviewReflectItem,
} from "@/lib/api";
import {
  type OfflineReviewEvent,
  pruneDailyReviewPlan,
} from "@/lib/offline-store";

export type ReviewModeFilter = "all" | "rediscover" | "recall" | "reflect";

export type ReviewSessionItem =
  | {
      readonly kind: "rediscover";
      readonly key: string;
      readonly item: DailyReviewRediscoverItem;
    }
  | {
      readonly kind: "recall";
      readonly key: string;
      readonly item: DailyReviewRecallItem;
    }
  | {
      readonly kind: "reflect";
      readonly key: string;
      readonly item: DailyReviewReflectItem;
    };

type PracticeResume = {
  readonly cardId: string;
  readonly topic: string;
  readonly revealed: boolean;
};

export interface ReviewSessionState {
  readonly practiceResume?: PracticeResume | undefined;
  readonly plan: DailyReviewPlan | null;
  readonly resumeKey?: string | undefined;
  readonly modeFilter: ReviewModeFilter;
  readonly completedKeys: readonly string[];
  readonly skippedKeys: readonly string[];
  readonly lastSkippedKey: string | null;
  readonly skipToken: number;
  readonly revealed: boolean;
  readonly revealedKeys: readonly string[];
  readonly completedCount: number;
  readonly itemStartedAtMs: number;
}

export type ReviewResume = Pick<
  ReviewSessionState,
  "modeFilter" | "completedKeys" | "skippedKeys" | "revealed" | "completedCount"
> & {
  readonly key: string;
  readonly seed: DailyReviewPlan["seed"];
  readonly practice?: PracticeResume;
  readonly depth?: number;
};

export type ReviewSessionCommand =
  | {
      readonly type: "more";
      readonly plan: DailyReviewPlan;
      readonly nowMs: number;
    }
  | { readonly type: "revisit"; readonly nowMs: number }
  | {
      readonly type: "load";
      readonly resume?: ReviewResume | undefined;
      readonly plan: DailyReviewPlan;
      readonly modeFilter?: ReviewModeFilter | undefined;
      readonly nowMs?: number | undefined;
    }
  | {
      readonly type: "set_mode";
      readonly mode: ReviewModeFilter;
      readonly nowMs?: number | undefined;
    }
  | {
      readonly type: "reveal_recall";
    }
  | {
      readonly type: "complete_current";
      readonly key: string;
      readonly event: ReviewEventInput;
      readonly nowMs?: number | undefined;
    }
  | {
      readonly type: "skip_current";
      readonly key: string;
      readonly nowMs?: number | undefined;
    }
  | {
      readonly type: "undo_skip";
      readonly key: string;
      readonly skipToken?: number | undefined;
      readonly nowMs?: number | undefined;
    }
  | {
      readonly type: "reset";
      readonly nowMs?: number | undefined;
    };

export function learningSubjectKey(subject: LearningSubject): string {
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

export function reviewItemKey(
  item:
    | { readonly kind: "rediscover"; readonly subject: LearningSubject }
    | {
        readonly kind: "recall";
        readonly cardId: string;
        readonly dueAt: string;
      }
    | { readonly kind: "reflect"; readonly subject: LearningSubject },
): string {
  switch (item.kind) {
    case "rediscover":
      return `rediscover:${learningSubjectKey(item.subject)}`;
    case "recall":
      return `recall:${item.cardId}:${item.dueAt}`;
    case "reflect":
      return `reflect:${learningSubjectKey(item.subject)}`;
    default: {
      const unhandled: never = item;
      return unhandled;
    }
  }
}

export function createInitialReviewSessionState(
  nowMs: number = Date.now(),
): ReviewSessionState {
  return {
    plan: null,
    modeFilter: "all",
    completedKeys: [],
    skippedKeys: [],
    lastSkippedKey: null,
    skipToken: 0,
    revealed: false,
    revealedKeys: [],
    completedCount: 0,
    itemStartedAtMs: nowMs,
  };
}

export function applyQueuedEventsToPlan(
  plan: DailyReviewPlan,
  queuedEvents: readonly OfflineReviewEvent[],
): DailyReviewPlan {
  return pruneDailyReviewPlan(
    plan,
    queuedEvents
      .filter((entry) => entry.status === "queued")
      .map((entry) => entry.event),
  );
}

export function buildReviewSessionItems(
  plan: DailyReviewPlan | null,
): readonly ReviewSessionItem[] {
  if (plan === null) {
    return [];
  }
  const items: ReviewSessionItem[] = [];
  for (const item of plan.rediscover) {
    items.push({
      kind: "rediscover",
      key: reviewItemKey({ kind: "rediscover", subject: item.subject }),
      item,
    });
  }
  for (const item of plan.recall) {
    items.push({
      kind: "recall",
      key: reviewItemKey({
        kind: "recall",
        cardId: item.cardId,
        dueAt: item.dueAt,
      }),
      item,
    });
  }
  for (const item of plan.reflect) {
    items.push({
      kind: "reflect",
      key: reviewItemKey({ kind: "reflect", subject: item.subject }),
      item,
    });
  }
  return items;
}

function pendingItems(state: ReviewSessionState) {
  const hidden = new Set([...state.completedKeys, ...state.skippedKeys]);
  return buildReviewSessionItems(state.plan).filter(
    (entry) => !hidden.has(entry.key),
  );
}

export function selectVisibleSessionItems(
  state: ReviewSessionState,
): readonly ReviewSessionItem[] {
  return pendingItems(state).filter(
    (entry) => state.modeFilter === "all" || entry.kind === state.modeFilter,
  );
}

export function selectCurrentReviewItem(
  state: ReviewSessionState,
): ReviewSessionItem | null {
  if (state.practiceResume) return null;
  const items = selectVisibleSessionItems(state);
  return items.find((item) => item.key === state.resumeKey) ?? items[0] ?? null;
}

export function recallRemainder(state: ReviewSessionState) {
  const completed = new Set(state.completedKeys);
  const skips = new Set(state.skippedKeys);
  let skipped = 0;
  let graded = 0;
  const cards = state.plan?.recall ?? [];
  for (const { cardId, dueAt } of cards) {
    const key = reviewItemKey({ kind: "recall", cardId, dueAt });
    if (completed.has(key)) graded++;
    else if (skips.has(key)) skipped++;
  }
  const total = state.plan?.totalDueRecall ?? 0;
  return {
    due: Math.max(0, total - graded),
    unseen: Math.max(0, total - cards.length),
    skipped,
  };
}

export function countRemainingByMode(state: ReviewSessionState): {
  readonly all: number;
  readonly rediscover: number;
  readonly recall: number;
  readonly reflect: number;
} {
  let rediscover = 0;
  let recall = 0;
  let reflect = 0;
  for (const entry of pendingItems(state)) {
    switch (entry.kind) {
      case "rediscover":
        rediscover += 1;
        break;
      case "recall":
        recall += 1;
        break;
      case "reflect":
        reflect += 1;
        break;
      default: {
        const unhandled: never = entry;
        return unhandled;
      }
    }
  }
  return {
    all: rediscover + recall + reflect,
    rediscover,
    recall,
    reflect,
  };
}

export function countRemainingForMode(
  state: ReviewSessionState,
  mode: ReviewModeFilter = state.modeFilter,
): number {
  return countRemainingByMode(state)[mode];
}

export function applyReviewAction(
  state: ReviewSessionState,
  action: ReviewSessionCommand,
): ReviewSessionState {
  switch (action.type) {
    case "revisit":
      return {
        ...state,
        skippedKeys: [],
        lastSkippedKey: null,
        skipToken: state.skipToken + 1,
        modeFilter: "all",
        resumeKey: state.skippedKeys[0],
        revealed: false,
        itemStartedAtMs: action.nowMs,
      };
    case "more": {
      if (!state.plan || state.plan.projectId !== action.plan.projectId)
        return state;
      if (state.plan.seed !== action.plan.seed || action.plan.projectPaused)
        return applyReviewAction(state, {
          type: "load",
          plan: action.plan,
          nowMs: action.nowMs,
        });
      const seen = new Set(action.plan.recall.map((card) => card.cardId));
      const skipped = new Set(state.skippedKeys);
      const prior = state.plan.recall.filter(
        (card) =>
          !seen.has(card.cardId) &&
          skipped.has(reviewItemKey({ kind: "recall", ...card })),
      );
      const plan = {
        ...action.plan,
        recall: [...prior, ...action.plan.recall],
        rediscover: state.plan.rediscover,
        reflect: state.plan.reflect,
      };
      return {
        ...state,
        plan,
        modeFilter: state.modeFilter === "all" ? "all" : "recall",
        resumeKey: undefined,
        revealed: false,
        itemStartedAtMs: action.nowMs,
      };
    }
    case "load": {
      const resume =
        action.resume?.seed === action.plan.seed ? action.resume : undefined;
      const sameDay =
        state.plan?.seed === action.plan.seed &&
        state.plan.projectId === action.plan.projectId;
      const skipped = new Set(resume?.skippedKeys);
      const next: ReviewSessionState = {
        ...createInitialReviewSessionState(action.nowMs),
        plan: action.plan,
        modeFilter:
          action.modeFilter ?? action.resume?.modeFilter ?? state.modeFilter,
        completedKeys: resume?.completedKeys ?? [],
        skippedKeys: skipped.size
          ? buildReviewSessionItems(action.plan)
              .filter((item) => skipped.has(item.key))
              .map((item) => item.key)
          : [],
        skipToken: state.skipToken + 1,
        completedCount:
          resume?.completedCount ?? (sameDay ? state.completedCount : 0),
        resumeKey: resume?.key,
        practiceResume: resume?.practice,
      };
      const current = selectCurrentReviewItem(next);
      if (
        resume?.revealed &&
        current?.kind === "recall" &&
        current.key === resume.key
      ) {
        return { ...next, revealed: true, revealedKeys: [current.key] };
      }
      return next;
    }
    case "set_mode":
      if (action.mode === state.modeFilter && !state.practiceResume) {
        return state;
      }
      return {
        ...state,
        modeFilter: action.mode,
        practiceResume: undefined,
        resumeKey: undefined,
        revealed: false,
        itemStartedAtMs: action.nowMs ?? Date.now(),
      };
    case "reveal_recall": {
      const current = selectCurrentReviewItem(state);
      if (current === null || current.kind !== "recall") {
        return state;
      }
      return {
        ...state,
        revealed: true,
        revealedKeys: state.revealedKeys.includes(current.key)
          ? state.revealedKeys
          : [...state.revealedKeys, current.key],
      };
    }
    case "complete_current": {
      const wasRevealed =
        state.revealed || state.revealedKeys.includes(action.key);
      if (action.event.mode === "recall" && !wasRevealed) {
        return state;
      }
      if (state.completedKeys.includes(action.key)) {
        return state;
      }
      const completedCurrent =
        selectCurrentReviewItem(state)?.key === action.key;
      return {
        ...state,
        completedKeys: [...state.completedKeys, action.key],
        lastSkippedKey: null,
        skipToken: state.skipToken + 1,
        revealed: completedCurrent ? false : state.revealed,
        revealedKeys: state.revealedKeys.filter((key) => key !== action.key),
        completedCount: state.completedCount + 1,
        itemStartedAtMs: completedCurrent
          ? (action.nowMs ?? Date.now())
          : state.itemStartedAtMs,
      };
    }
    case "skip_current": {
      if (
        state.skippedKeys.includes(action.key) ||
        state.completedKeys.includes(action.key)
      ) {
        return state;
      }
      const existsInPlan = buildReviewSessionItems(state.plan).some(
        (entry) => entry.key === action.key,
      );
      if (!existsInPlan) {
        return state;
      }
      return {
        ...state,
        skippedKeys: [...state.skippedKeys, action.key],
        lastSkippedKey: action.key,
        skipToken: state.skipToken + 1,
        revealed: false,
        revealedKeys: state.revealedKeys.filter((key) => key !== action.key),
        itemStartedAtMs: action.nowMs ?? Date.now(),
      };
    }
    case "undo_skip": {
      if (
        state.lastSkippedKey === null ||
        state.lastSkippedKey !== action.key
      ) {
        return state;
      }
      if (
        action.skipToken !== undefined &&
        action.skipToken !== state.skipToken
      ) {
        return state;
      }
      if (
        state.completedKeys.includes(action.key) ||
        !state.skippedKeys.includes(action.key)
      ) {
        return state;
      }
      return {
        ...state,
        skippedKeys: state.skippedKeys.filter((key) => key !== action.key),
        lastSkippedKey: null,
        skipToken: state.skipToken + 1,
        revealed: false,
        itemStartedAtMs: action.nowMs ?? Date.now(),
      };
    }
    case "reset":
      return {
        ...createInitialReviewSessionState(action.nowMs),
        skipToken: state.skipToken + 1,
      };
    default: {
      const unhandled: never = action;
      return unhandled;
    }
  }
}
