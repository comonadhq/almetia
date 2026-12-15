export const RESUME_DIVERGENCE_PERCENT_POINTS = 5;
export const PASSIVE_PERSIST_DELTA = 0.01;
export const EXPLICIT_PERSIST_EPSILON = 0.0001;
const PROGRESS_PRECISION_SCALE = 10_000;
const PASSIVE_PERSIST_STEPS = Math.round(
  PASSIVE_PERSIST_DELTA * PROGRESS_PRECISION_SCALE,
);
const EXPLICIT_PERSIST_STEPS = Math.round(
  EXPLICIT_PERSIST_EPSILON * PROGRESS_PRECISION_SCALE,
);

export type ProgressWriteSource = "passive" | "explicit";
export type ScrollDirection = "forward" | "backward";

export interface DualReadingProgressState {
  readonly currentProgress: number;
  readonly savedProgress: number;
  readonly persistedProgress: number;
  readonly scrollable: boolean;
  readonly inFlightTarget: number | null;
  readonly inFlightSource: ProgressWriteSource | null;
  readonly pendingTarget: number | null;
  readonly pendingSource: ProgressWriteSource | null;
  readonly endpointRetryPending: boolean;
}

export type DualProgressAction =
  | {
      readonly kind: "user_scroll";
      readonly progress: number;
      readonly direction?: ScrollDirection;
    }
  | { readonly kind: "programmatic_scroll"; readonly progress: number }
  | { readonly kind: "explicit_resume"; readonly progress: number }
  | {
      readonly kind: "set_scrollable";
      readonly scrollable: boolean;
      readonly currentProgress?: number;
    }
  | {
      readonly kind: "rebase_baseline";
      readonly progress: number;
      readonly scrollable?: boolean;
      readonly preserveCurrent?: boolean;
    }
  | { readonly kind: "write_started"; readonly target: number }
  | { readonly kind: "write_succeeded"; readonly target: number }
  | { readonly kind: "write_failed"; readonly target: number };

export interface DualProgressTransition {
  readonly state: DualReadingProgressState;
  readonly flushMode: "none" | "debounced" | "immediate";
  readonly notifyExplicitError: boolean;
}

const STEPS_PER_PERCENT = PROGRESS_PRECISION_SCALE / 100;
const HALF_PERCENT_STEPS = STEPS_PER_PERCENT / 2;

function toProgressSteps(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return 0;
  }
  const clamped = Math.min(1, Math.max(0, value));
  return Math.round(clamped * PROGRESS_PRECISION_SCALE);
}

export function clampReadingProgress(value: number | undefined): number {
  return toProgressSteps(value) / PROGRESS_PRECISION_SCALE;
}

export function toProgressPercent(progress: number): number {
  return Math.floor(
    (toProgressSteps(progress) + HALF_PERCENT_STEPS) / STEPS_PER_PERCENT,
  );
}

export function createInitialDualProgressState(
  initialProgress: number | undefined,
  scrollable = false,
): DualReadingProgressState {
  const safe = clampReadingProgress(initialProgress);
  return {
    currentProgress: safe,
    savedProgress: safe,
    persistedProgress: safe,
    scrollable,
    inFlightTarget: null,
    inFlightSource: null,
    pendingTarget: null,
    pendingSource: null,
    endpointRetryPending: false,
  };
}

export function isMeaningfulPersistDelta(
  target: number,
  persisted: number,
  source: ProgressWriteSource,
): boolean {
  const targetSteps = toProgressSteps(target);
  const persistedSteps = toProgressSteps(persisted);
  const stepDelta = Math.abs(targetSteps - persistedSteps);
  if (source === "explicit") {
    return stepDelta >= EXPLICIT_PERSIST_STEPS;
  }
  if (targetSteps === 0 || targetSteps === PROGRESS_PRECISION_SCALE) {
    return stepDelta >= EXPLICIT_PERSIST_STEPS;
  }
  return stepDelta >= PASSIVE_PERSIST_STEPS;
}

export function isResumeDiverged(state: DualReadingProgressState): boolean {
  if (!state.scrollable) {
    return false;
  }
  const currentPct = toProgressPercent(state.currentProgress);
  const savedPct = toProgressPercent(state.savedProgress);
  return Math.abs(currentPct - savedPct) >= RESUME_DIVERGENCE_PERCENT_POINTS;
}

export function canMoveResumeHere(state: DualReadingProgressState): boolean {
  return isResumeDiverged(state);
}

export function reduceDualProgress(
  state: DualReadingProgressState,
  action: DualProgressAction,
): DualProgressTransition {
  switch (action.kind) {
    case "user_scroll": {
      const next = clampReadingProgress(action.progress);
      const isBackward = action.direction === "backward";
      const isStrictForward =
        !isBackward &&
        next > state.savedProgress &&
        next > state.currentProgress;
      const isEndpointRetry =
        !isBackward &&
        next === 1 &&
        next > state.savedProgress &&
        state.endpointRetryPending;
      if (!isStrictForward && !isEndpointRetry) {
        return {
          state: {
            ...state,
            currentProgress: next,
            scrollable: true,
            endpointRetryPending:
              next === 1 ? state.endpointRetryPending : false,
          },
          flushMode: "none",
          notifyExplicitError: false,
        };
      }
      const nextSource: ProgressWriteSource =
        state.pendingSource === "explicit" ? "explicit" : "passive";
      if (state.inFlightTarget !== null) {
        return {
          state: {
            ...state,
            currentProgress: next,
            savedProgress: next,
            scrollable: true,
            pendingTarget: next,
            pendingSource: nextSource,
            endpointRetryPending: false,
          },
          flushMode: "none",
          notifyExplicitError: false,
        };
      }
      if (isMeaningfulPersistDelta(next, state.persistedProgress, nextSource)) {
        return {
          state: {
            ...state,
            currentProgress: next,
            savedProgress: next,
            scrollable: true,
            pendingTarget: next,
            pendingSource: nextSource,
            endpointRetryPending: false,
          },
          flushMode: nextSource === "explicit" ? "immediate" : "debounced",
          notifyExplicitError: false,
        };
      }
      return {
        state: {
          ...state,
          currentProgress: next,
          savedProgress: next,
          scrollable: true,
          pendingTarget: null,
          pendingSource: null,
          endpointRetryPending: false,
        },
        flushMode: "none",
        notifyExplicitError: false,
      };
    }

    case "programmatic_scroll": {
      const next = clampReadingProgress(action.progress);
      return {
        state: {
          ...state,
          currentProgress: next,
          endpointRetryPending: next === 1 ? state.endpointRetryPending : false,
        },
        flushMode: "none",
        notifyExplicitError: false,
      };
    }

    case "explicit_resume": {
      const next = clampReadingProgress(action.progress);
      if (state.inFlightTarget !== null) {
        return {
          state: {
            ...state,
            savedProgress: next,
            pendingTarget: next,
            pendingSource: "explicit",
            endpointRetryPending: false,
          },
          flushMode: "none",
          notifyExplicitError: false,
        };
      }
      if (isMeaningfulPersistDelta(next, state.persistedProgress, "explicit")) {
        return {
          state: {
            ...state,
            savedProgress: next,
            pendingTarget: next,
            pendingSource: "explicit",
            endpointRetryPending: false,
          },
          flushMode: "immediate",
          notifyExplicitError: false,
        };
      }
      return {
        state: {
          ...state,
          savedProgress: next,
          pendingTarget: null,
          pendingSource: null,
          endpointRetryPending: false,
        },
        flushMode: "none",
        notifyExplicitError: false,
      };
    }

    case "set_scrollable": {
      const nextCurrent =
        action.currentProgress !== undefined
          ? clampReadingProgress(action.currentProgress)
          : state.currentProgress;
      return {
        state: {
          ...state,
          scrollable: action.scrollable,
          currentProgress: nextCurrent,
          endpointRetryPending:
            action.scrollable && nextCurrent === 1
              ? state.endpointRetryPending
              : false,
        },
        flushMode: "none",
        notifyExplicitError: false,
      };
    }

    case "rebase_baseline": {
      const next = clampReadingProgress(action.progress);
      const nextScrollable = action.scrollable ?? state.scrollable;
      if (state.inFlightTarget !== null || state.pendingTarget !== null) {
        return {
          state: {
            ...state,
            scrollable: nextScrollable,
          },
          flushMode: "none",
          notifyExplicitError: false,
        };
      }
      return {
        state: {
          ...state,
          currentProgress:
            action.preserveCurrent === true ? state.currentProgress : next,
          savedProgress: next,
          persistedProgress: next,
          scrollable: nextScrollable,
          endpointRetryPending: false,
        },
        flushMode: "none",
        notifyExplicitError: false,
      };
    }

    case "write_started": {
      const target = clampReadingProgress(action.target);
      const source: ProgressWriteSource = state.pendingSource ?? "passive";
      return {
        state: {
          ...state,
          inFlightTarget: target,
          inFlightSource: source,
          pendingTarget: null,
          pendingSource: null,
          endpointRetryPending: false,
        },
        flushMode: "none",
        notifyExplicitError: false,
      };
    }

    case "write_succeeded": {
      const persisted = clampReadingProgress(action.target);
      const pending = state.pendingTarget;
      const pendingSource: ProgressWriteSource =
        state.pendingSource ?? "passive";
      if (
        pending !== null &&
        isMeaningfulPersistDelta(pending, persisted, pendingSource)
      ) {
        return {
          state: {
            ...state,
            persistedProgress: persisted,
            inFlightTarget: null,
            inFlightSource: null,
            endpointRetryPending: false,
          },
          flushMode: pendingSource === "explicit" ? "immediate" : "debounced",
          notifyExplicitError: false,
        };
      }
      return {
        state: {
          ...state,
          persistedProgress: persisted,
          inFlightTarget: null,
          inFlightSource: null,
          pendingTarget: null,
          pendingSource: null,
          endpointRetryPending: false,
        },
        flushMode: "none",
        notifyExplicitError: false,
      };
    }

    case "write_failed": {
      const wasExplicit = state.inFlightSource === "explicit";
      const pending = state.pendingTarget;
      const pendingSource: ProgressWriteSource =
        state.pendingSource ?? "passive";
      if (
        pending !== null &&
        isMeaningfulPersistDelta(
          pending,
          state.persistedProgress,
          pendingSource,
        )
      ) {
        return {
          state: {
            ...state,
            inFlightTarget: null,
            inFlightSource: null,
            endpointRetryPending: false,
          },
          flushMode: pendingSource === "explicit" ? "immediate" : "debounced",
          notifyExplicitError: wasExplicit,
        };
      }
      return {
        state: {
          ...state,
          savedProgress: state.persistedProgress,
          inFlightTarget: null,
          inFlightSource: null,
          pendingTarget: null,
          pendingSource: null,
          endpointRetryPending:
            pending === null &&
            clampReadingProgress(action.target) === 1 &&
            state.currentProgress === 1 &&
            state.persistedProgress < 1,
        },
        flushMode: "none",
        notifyExplicitError: wasExplicit,
      };
    }

    default: {
      const exhaustive: never = action;
      return exhaustive;
    }
  }
}
