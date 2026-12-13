export const RESUME_DIVERGENCE_PERCENT_POINTS = 5;
export const PASSIVE_PERSIST_DELTA = 0.01;
export const EXPLICIT_PERSIST_EPSILON = 0.0001;

export type ProgressWriteSource = "passive" | "explicit";

export interface DualReadingProgressState {
  readonly currentProgress: number;
  readonly savedProgress: number;
  readonly persistedProgress: number;
  readonly scrollable: boolean;
  readonly inFlightTarget: number | null;
  readonly inFlightSource: ProgressWriteSource | null;
  readonly pendingTarget: number | null;
  readonly pendingSource: ProgressWriteSource | null;
}

export type DualProgressAction =
  | { readonly kind: "user_scroll"; readonly progress: number }
  | { readonly kind: "programmatic_scroll"; readonly progress: number }
  | { readonly kind: "explicit_resume"; readonly progress: number }
  | {
      readonly kind: "set_scrollable";
      readonly scrollable: boolean;
      readonly currentProgress?: number;
    }
  | { readonly kind: "write_started"; readonly target: number }
  | { readonly kind: "write_succeeded"; readonly target: number }
  | { readonly kind: "write_failed"; readonly target: number };

export interface DualProgressTransition {
  readonly state: DualReadingProgressState;
  readonly flushMode: "none" | "debounced" | "immediate";
  readonly notifyExplicitError: boolean;
}

export function clampReadingProgress(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return 0;
  }
  const clamped = Math.min(1, Math.max(0, value));
  return Math.round(clamped * 10_000) / 10_000;
}

export function toProgressPercent(progress: number): number {
  return Math.round(clampReadingProgress(progress) * 100);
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
  };
}

export function isMeaningfulPersistDelta(
  target: number,
  persisted: number,
  source: ProgressWriteSource,
): boolean {
  const delta = Math.abs(target - persisted);
  if (source === "explicit") {
    return delta >= EXPLICIT_PERSIST_EPSILON;
  }
  if (target === 0 || target === 1) {
    return delta >= EXPLICIT_PERSIST_EPSILON;
  }
  return delta >= PASSIVE_PERSIST_DELTA;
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
      if (next <= state.savedProgress || next < state.currentProgress) {
        return {
          state: {
            ...state,
            currentProgress: next,
            scrollable: true,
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
