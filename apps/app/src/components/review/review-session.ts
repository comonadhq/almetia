import type { LearningSubject, ReviewEventInput } from "@almetia/schemas";
import type {
  DailyReviewPlan,
  DailyReviewRecallItem,
  DailyReviewRediscoverItem,
  DailyReviewReflectItem,
} from "@/lib/api";
import type { OfflineReviewEvent } from "@/lib/offline-store";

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

export interface ReviewSessionState {
  readonly plan: DailyReviewPlan | null;
  readonly modeFilter: ReviewModeFilter;
  readonly completedKeys: readonly string[];
  readonly skippedKeys: readonly string[];
  readonly revealed: boolean;
  readonly completedCount: number;
  readonly itemStartedAtMs: number;
}

export type ReviewAction =
  | {
      readonly type: "load";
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
    | { readonly kind: "recall"; readonly cardId: string }
    | { readonly kind: "reflect"; readonly subject: LearningSubject },
): string {
  switch (item.kind) {
    case "rediscover":
      return `rediscover:${learningSubjectKey(item.subject)}`;
    case "recall":
      return `recall:${item.cardId}`;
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
    revealed: false,
    completedCount: 0,
    itemStartedAtMs: nowMs,
  };
}

export function applyQueuedEventsToPlan(
  plan: DailyReviewPlan,
  queuedEvents: readonly OfflineReviewEvent[],
): DailyReviewPlan {
  if (queuedEvents.length === 0) {
    return plan;
  }
  const doneRecallCardIds = new Set<string>();
  const doneRediscoverKeys = new Set<string>();
  const doneReflectKeys = new Set<string>();

  for (const entry of queuedEvents) {
    switch (entry.event.mode) {
      case "recall":
        doneRecallCardIds.add(entry.event.cardId);
        break;
      case "rediscover":
        doneRediscoverKeys.add(learningSubjectKey(entry.event.subject));
        break;
      case "reflect":
        doneReflectKeys.add(learningSubjectKey(entry.event.subject));
        break;
      case "exposure":
        break;
      default: {
        const unhandled: never = entry.event;
        return unhandled;
      }
    }
  }

  const remainingRecall = plan.recall.filter(
    (card) => !doneRecallCardIds.has(card.cardId),
  );
  const removedRecallCount = plan.recall.length - remainingRecall.length;
  return {
    ...plan,
    totalDueRecall: Math.max(0, plan.totalDueRecall - removedRecallCount),
    recall: remainingRecall,
    rediscover: plan.rediscover.filter(
      (item) => !doneRediscoverKeys.has(learningSubjectKey(item.subject)),
    ),
    reflect: plan.reflect.filter(
      (item) => !doneReflectKeys.has(learningSubjectKey(item.subject)),
    ),
  };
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
      key: reviewItemKey({ kind: "recall", cardId: item.cardId }),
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

export function selectVisibleSessionItems(
  state: ReviewSessionState,
): readonly ReviewSessionItem[] {
  const completed = new Set(state.completedKeys);
  const skipped = new Set(state.skippedKeys);
  return buildReviewSessionItems(state.plan).filter((entry) => {
    if (completed.has(entry.key) || skipped.has(entry.key)) {
      return false;
    }
    if (state.modeFilter !== "all" && entry.kind !== state.modeFilter) {
      return false;
    }
    return true;
  });
}

export function selectCurrentReviewItem(
  state: ReviewSessionState,
): ReviewSessionItem | null {
  return selectVisibleSessionItems(state)[0] ?? null;
}

export function countRemainingByMode(state: ReviewSessionState): {
  readonly all: number;
  readonly rediscover: number;
  readonly recall: number;
  readonly reflect: number;
} {
  const completed = new Set(state.completedKeys);
  const skipped = new Set(state.skippedKeys);
  let rediscover = 0;
  let recall = 0;
  let reflect = 0;
  for (const entry of buildReviewSessionItems(state.plan)) {
    if (completed.has(entry.key) || skipped.has(entry.key)) {
      continue;
    }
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

export function advanceReviewSession(
  state: ReviewSessionState,
  action: ReviewAction,
): ReviewSessionState {
  switch (action.type) {
    case "load":
      return {
        plan: action.plan,
        modeFilter: action.modeFilter ?? state.modeFilter,
        completedKeys: [],
        skippedKeys: [],
        revealed: false,
        completedCount: state.completedCount,
        itemStartedAtMs: action.nowMs ?? Date.now(),
      };
    case "set_mode":
      return {
        ...state,
        modeFilter: action.mode,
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
      };
    }
    case "complete_current": {
      if (action.event.mode === "recall" && !state.revealed) {
        return state;
      }
      if (state.completedKeys.includes(action.key)) {
        return state;
      }
      return {
        ...state,
        completedKeys: [...state.completedKeys, action.key],
        revealed: false,
        completedCount: state.completedCount + 1,
        itemStartedAtMs: action.nowMs ?? Date.now(),
      };
    }
    case "skip_current": {
      if (state.skippedKeys.includes(action.key)) {
        return state;
      }
      return {
        ...state,
        skippedKeys: [...state.skippedKeys, action.key],
        revealed: false,
        itemStartedAtMs: action.nowMs ?? Date.now(),
      };
    }
    default: {
      const unhandled: never = action;
      return unhandled;
    }
  }
}
