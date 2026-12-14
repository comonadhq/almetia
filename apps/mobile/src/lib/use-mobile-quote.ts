import {
  isSameLearningSubject,
  isTodayQuoteExpired,
  type LearningSubject,
  type TodayQuote,
} from "@almetia/schemas";
import { useFocusEffect } from "expo-router";
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { AppState } from "react-native";
import { DEFAULT_MOBILE_API_URL } from "./auth/supabase";
import {
  createMobileQuoteController,
  type MobileQuoteController,
  type MobileQuoteScope,
  type MobileQuoteSnapshot,
} from "./mobile-quote";

const QUOTE_MIDNIGHT_MAX_STEP_MS = 60_000;
const QUOTE_SKEW_RECHECK_DELAY_MS = 5_000;

let sharedController: MobileQuoteController | null = null;

function getSharedMobileQuoteController(): MobileQuoteController {
  sharedController ??= createMobileQuoteController({
    apiBaseUrl: DEFAULT_MOBILE_API_URL,
  });
  return sharedController;
}

export interface UseMobileTodayQuoteResult {
  readonly activeQuote: TodayQuote | null;
  readonly busy: boolean;
  readonly busyAction: "pin" | "clear" | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly notice: string | null;
  readonly canMutate: boolean;
  readonly isSubjectPinned: (subject: LearningSubject) => boolean;
  readonly refresh: (options?: { readonly silent?: boolean }) => Promise<void>;
  readonly togglePin: (subject: LearningSubject) => Promise<void>;
  readonly clearDisplayed: (target: TodayQuote) => Promise<void>;
  readonly clearFeedback: () => void;
}

export function useMobileTodayQuote(params: {
  readonly sessionUserId: string | null;
  readonly spaceId: string | null;
  readonly authToken: string | null;
}): UseMobileTodayQuoteResult {
  const controller = getSharedMobileQuoteController();
  const [clockTick, setClockTick] = useState(0);

  const scope = useMemo<MobileQuoteScope>(
    () => ({
      sessionUserId: params.sessionUserId,
      spaceId: params.spaceId,
      authToken: params.authToken,
    }),
    [params.authToken, params.sessionUserId, params.spaceId],
  );

  const canSync =
    scope.sessionUserId !== null &&
    scope.sessionUserId.length > 0 &&
    scope.spaceId !== null &&
    scope.spaceId.length > 0 &&
    scope.authToken !== null &&
    scope.authToken.trim().length > 0;

  const subscribe = useCallback(
    (listener: () => void) => controller.subscribe(listener),
    [controller],
  );

  const getSnapshot = useCallback(
    (): MobileQuoteSnapshot => controller.getSnapshot(scope),
    [controller, scope],
  );

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useFocusEffect(
    useCallback(() => {
      if (!canSync) {
        return;
      }
      controller.expireIfNeeded(scope);
      void controller.refresh(scope, { silent: true });
    }, [canSync, controller, scope]),
  );

  useEffect(() => {
    if (!canSync) {
      return;
    }
    void controller.refresh(scope, { silent: true });
  }, [canSync, controller, scope]);

  useEffect(() => {
    if (!canSync) {
      return;
    }
    const sub = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") {
        controller.expireIfNeeded(scope);
        void controller.refresh(scope, { silent: true });
      }
    });
    return () => {
      sub.remove();
    };
  }, [canSync, controller, scope]);

  const quoteExpiresAt = snapshot.quote?.expiresAt ?? null;
  const serverSkewExpiresAt = snapshot.serverSkewExpiresAt;

  useEffect(() => {
    if (!canSync || quoteExpiresAt === null) {
      return;
    }
    const expiresMs = Date.parse(quoteExpiresAt);
    if (!Number.isFinite(expiresMs)) {
      return;
    }
    let cancelled = false;
    const remainingMs = expiresMs - Date.now();
    const isSkewed = serverSkewExpiresAt === quoteExpiresAt;
    const delayMs =
      remainingMs <= 0
        ? isSkewed
          ? QUOTE_SKEW_RECHECK_DELAY_MS
          : 0
        : Math.min(remainingMs, QUOTE_MIDNIGHT_MAX_STEP_MS);
    const timer = setTimeout(() => {
      if (expiresMs - Date.now() <= 0) {
        if (isSkewed) {
          void controller.refresh(scope, { silent: true }).finally(() => {
            if (!cancelled) {
              setClockTick((prev) => prev + 1);
            }
          });
          return;
        }
        controller.expireIfNeeded(scope);
        void controller.refresh(scope, { silent: true });
        return;
      }
      setClockTick((prev) => prev + 1);
    }, delayMs);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    canSync,
    clockTick,
    controller,
    quoteExpiresAt,
    scope,
    serverSkewExpiresAt,
  ]);

  const activeQuote =
    snapshot.quote !== null &&
    (!isTodayQuoteExpired(snapshot.quote, Date.now()) ||
      snapshot.serverSkewExpiresAt === snapshot.quote.expiresAt)
      ? snapshot.quote
      : null;

  const isSubjectPinned = useCallback(
    (subject: LearningSubject): boolean =>
      activeQuote !== null &&
      isSameLearningSubject(activeQuote.subject, subject),
    [activeQuote],
  );

  const refresh = useCallback(
    (refreshOptions?: { readonly silent?: boolean }) =>
      controller.refresh(scope, refreshOptions),
    [controller, scope],
  );

  const togglePin = useCallback(
    (subject: LearningSubject) => controller.togglePin(scope, subject),
    [controller, scope],
  );

  const clearDisplayed = useCallback(
    (target: TodayQuote) => controller.clearDisplayed(scope, target),
    [controller, scope],
  );

  const clearFeedback = useCallback(() => {
    controller.clearFeedback(scope);
  }, [controller, scope]);

  return {
    activeQuote,
    busy: snapshot.busy,
    busyAction: snapshot.busyAction,
    loading: snapshot.loading,
    error: snapshot.error,
    notice: snapshot.notice,
    canMutate: canSync,
    isSubjectPinned,
    refresh,
    togglePin,
    clearDisplayed,
    clearFeedback,
  };
}
