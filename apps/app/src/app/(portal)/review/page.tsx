"use client";

import {
  useReaderReturn,
  useRestoreReaderRow,
} from "@/components/reader/reader-return";

import {
  compareQuoteObservedAt,
  isSameLearningSubject,
  isTodayQuoteExpired,
  type RecallReviewEventInput,
  type RediscoverReviewEventInput,
  type ReviewEventInput,
  type ReviewRating,
  TODAY_REVIEW_LIMITS,
  type TodayQuote,
} from "@almetia/schemas";
import {
  Badge,
  Button,
  Card,
  CardContent,
  EmptyState,
  Field,
  FieldLabel,
  type HotkeyCatalog,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  ShortcutHelpDialog,
  Skeleton,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
  toast,
  useHotkeys,
  useShortcutHint,
} from "@almetia/ui";
import {
  CloudOff,
  Keyboard,
  PauseCircle,
  RefreshCw,
  Undo2,
} from "lucide-react";
import { ReviewFinish } from "@/components/review/review-finish";
import { ReviewSubjectActions } from "@/components/review/learning-controls";
import { PausedSubjects } from "@/components/review/paused-subjects";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import { useAppShellShortcutHelp } from "@/components/app-shell";
import type { NoteMentionTarget } from "@/components/notes/note-editor";
import { PendingAgentGrades } from "@/components/review/pending-agent-grades";
import { RecallCard } from "@/components/review/recall-card";
import { RediscoverCard } from "@/components/review/rediscover-card";
import {
  ReflectCard,
  type ReflectCardDraft,
  type SavedReflectNote,
} from "@/components/review/reflect-card";
import {
  applyQueuedEventsToPlan,
  applyReviewAction,
  countRemainingByMode,
  recallRemainder,
  createInitialReviewSessionState,
  reviewItemKey,
  type ReviewModeFilter,
  type ReviewSessionItem,
  type ReviewSessionState,
  selectCurrentReviewItem,
} from "@/components/review/review-session";
import {
  ApiClientError,
  assertReviewEventAccepted,
  clearTodayQuote,
  createApiClient,
  createClientEventId,
  type DailyReviewPlan,
  fetchSpaceMe,
  fetchTodayQuote,
  fetchTriageQueue,
  getDailyReview,
  isOfflineNetworkFailure,
  listHighlights,
  listNotes,
  listProjects,
  pinTodayQuote,
  type ProjectSummary,
  pushSyncOps,
  recordReviewEvents,
} from "@/lib/api";
import { createLatestRequestGuard } from "@/lib/latest-request";
import { formatReadingStatusLabel } from "@/lib/portal-m2";
import {
  cacheDailyReviewPlan,
  deleteOfflineReviewEvent,
  enqueueOfflineReviewEvent,
  ensureOfflineSpace,
  flushAllOfflineQueues,
  getOfflineStoreGeneration,
  isOfflineOwnerAuthorized,
  listOfflineNoteDrafts,
  listOfflineReviewEvents,
  type OfflineReviewEvent,
  OfflineStoreStaleGenerationError,
  pruneCachedDailyReviewPlans,
  readCachedDailyReviewPlan,
  readOfflineStoreOwnerId,
  recoverAuthorizedOfflineSpaceId,
  subscribeOfflineAuthInvalidation,
} from "@/lib/offline-store";

const ALL_PROJECTS_VALUE = "__all__";
const EMPTY_SCOPED_SESSION: ReviewSessionState =
  createInitialReviewSessionState(0);
const EMPTY_COUNTS = {
  all: 0,
  rediscover: 0,
  recall: 0,
  reflect: 0,
} as const;

type DeferredScopeLoad =
  | { readonly pending: false }
  | { readonly pending: true; readonly projectId: string | undefined };

function parseUrlProjectId(raw: string | null): string {
  if (raw === null) {
    return ALL_PROJECTS_VALUE;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return ALL_PROJECTS_VALUE;
  }
  const parsed = z.uuid().safeParse(trimmed);
  return parsed.success ? parsed.data : ALL_PROJECTS_VALUE;
}
const REVIEW_MODES: readonly ReviewModeFilter[] = [
  "all",
  "rediscover",
  "recall",
  "reflect",
];

const REVIEW_HOTKEYS = {
  continueSpace: {
    keys: "space",
    description: "Continue passage",
    group: "Review",
    focusedControl: "yield",
    allowInInput: false,
  },
  continueEnter: {
    keys: "enter",
    description: "Continue passage",
    group: "Review",
    focusedControl: "yield",
    allowInInput: false,
  },
  revealSpace: {
    keys: "space",
    description: "Reveal Recall answer",
    group: "Review",
    focusedControl: "yield",
    allowInInput: false,
  },
  revealEnter: {
    keys: "enter",
    description: "Reveal Recall answer",
    group: "Review",
    focusedControl: "yield",
    allowInInput: false,
  },
  rate1: {
    keys: "1",
    description: "Rate Again",
    group: "Review",
    focusedControl: "run",
    allowInInput: false,
  },
  rate2: {
    keys: "2",
    description: "Rate Hard",
    group: "Review",
    focusedControl: "run",
    allowInInput: false,
  },
  rate3: {
    keys: "3",
    description: "Rate Good",
    group: "Review",
    focusedControl: "run",
    allowInInput: false,
  },
  rate4: {
    keys: "4",
    description: "Rate Easy",
    group: "Review",
    focusedControl: "run",
    allowInInput: false,
  },
  skip: {
    keys: "s",
    description: "Skip card",
    group: "Review",
    focusedControl: "run",
    allowInInput: false,
  },
  pinQuote: {
    keys: "p",
    description: "Pin as Quote of the Day",
    group: "Review",
    focusedControl: "run",
    allowInInput: false,
  },
} as const satisfies HotkeyCatalog;

const QUOTE_MIDNIGHT_MAX_STEP_MS = 60_000;
const QUOTE_SKEW_RECHECK_DELAY_MS = 5_000;

type LastReviewQuoteWrite =
  | {
      readonly kind: "pin";
      readonly epoch: number;
      readonly quote: TodayQuote | null;
      readonly startedAtMs: number;
      readonly observedAt: string | undefined;
    }
  | {
      readonly kind: "clear";
      readonly epoch: number;
      readonly clearedTarget: TodayQuote;
      readonly observedAt: string | undefined;
    };

function isSameActiveReviewQuote(
  left: TodayQuote | null,
  right: TodayQuote | null,
): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return (
    isSameLearningSubject(left.subject, right.subject) &&
    left.pinnedDate === right.pinnedDate &&
    left.pinnedAt === right.pinnedAt
  );
}

function isQuoteReadNewerThanWrite(
  readQuote: TodayQuote | null,
  readObservedAt: string | undefined,
  write: LastReviewQuoteWrite,
): boolean {
  const observedCmp = compareQuoteObservedAt(readObservedAt, write.observedAt);
  if (observedCmp !== null) {
    return observedCmp > 0;
  }
  if (readQuote === null) {
    return false;
  }
  switch (write.kind) {
    case "pin": {
      if (write.quote === null) {
        const readMs = Date.parse(readQuote.pinnedAt);
        return Number.isFinite(readMs) && readMs >= write.startedAtMs;
      }
      if (isSameActiveReviewQuote(readQuote, write.quote)) {
        return false;
      }
      const readMs = Date.parse(readQuote.pinnedAt);
      const writeMs = Date.parse(write.quote.pinnedAt);
      return (
        Number.isFinite(readMs) && Number.isFinite(writeMs) && readMs > writeMs
      );
    }
    case "clear": {
      if (isSameActiveReviewQuote(readQuote, write.clearedTarget)) {
        return false;
      }
      const readMs = Date.parse(readQuote.pinnedAt);
      const targetMs = Date.parse(write.clearedTarget.pinnedAt);
      if (Number.isFinite(readMs) && Number.isFinite(targetMs)) {
        return readMs >= targetMs;
      }
      return true;
    }
    default: {
      const unhandled: never = write;
      return unhandled;
    }
  }
}

function isPopupOrDialogOpenOrFocused(): boolean {
  if (typeof document === "undefined") {
    return false;
  }
  const active = document.activeElement;
  if (
    active instanceof HTMLElement &&
    active.closest(
      '[role="option"],[role="listbox"],[role="menu"],[role="menuitem"],[role="dialog"],[role="alertdialog"],[aria-expanded="true"][aria-haspopup]',
    ) !== null
  ) {
    return true;
  }
  return (
    document.querySelector(
      '[aria-expanded="true"][aria-haspopup],[role="listbox"]:not([hidden]):not([data-closed]):not([aria-hidden="true"]),[role="menu"]:not([hidden]):not([data-closed]):not([aria-hidden="true"]),[role="dialog"]:not([hidden]):not([data-closed]):not([aria-hidden="true"]),[role="alertdialog"]:not([hidden]):not([data-closed]):not([aria-hidden="true"])',
    ) !== null
  );
}

function isReviewModeFilter(value: unknown): value is ReviewModeFilter {
  return (
    value === "all" ||
    value === "rediscover" ||
    value === "recall" ||
    value === "reflect"
  );
}

function deriveMentionTargetsFromPlan(
  plan: DailyReviewPlan,
): readonly NoteMentionTarget[] {
  const seen = new Set<string>();
  const targets: NoteMentionTarget[] = [];
  const addSubject = (
    subject: DailyReviewPlan["rediscover"][number]["subject"],
    label: string,
    subtitle: string,
  ) => {
    const toType = subject.kind === "highlight" ? "highlight" : "note";
    const toId =
      subject.kind === "highlight" ? subject.highlightId : subject.noteId;
    const key = `${toType}:${toId}`;
    if (seen.has(key)) return;
    seen.add(key);
    const trimmed = label.trim();
    const shortLabel =
      trimmed.length > 64 ? `${trimmed.slice(0, 61)}...` : trimmed;
    targets.push({
      toType,
      toId,
      label: shortLabel.length > 0 ? shortLabel : subtitle,
      subtitle,
    });
  };
  for (const item of plan.rediscover) {
    addSubject(item.subject, item.text, item.title ?? "Highlight");
  }
  for (const item of plan.recall) {
    addSubject(
      item.subject,
      item.front,
      item.documentTitle ?? item.noteTitle ?? "Recall",
    );
  }
  for (const item of plan.reflect) {
    addSubject(item.subject, item.text, item.title ?? "Reflect");
  }
  return targets;
}

async function extendRecallPlan(
  initial: DailyReviewPlan,
  ownerId: string | null,
  stale: () => boolean,
  remaining: (plan: DailyReviewPlan) => number,
): Promise<DailyReviewPlan | null> {
  const client = createApiClient({ expectedOwnerId: ownerId });
  let plan = initial;
  do {
    const limit = remaining(plan);
    if (limit <= 0) break;
    const page = await getDailyReview(client, {
      projectId: plan.projectId ?? undefined,
      recallCursor: plan.nextRecallCursor,
      recallLimit: Math.min(50, limit),
      rediscoverLimit: 0,
      reflectLimit: 0,
    });
    if (
      stale() ||
      page.seed !== plan.seed ||
      page.projectId !== plan.projectId ||
      page.projectPaused ||
      page.recall.length === 0 ||
      (page.nextRecallCursor && page.nextRecallCursor === plan.nextRecallCursor)
    )
      return null;
    const recall = [...plan.recall, ...page.recall];
    if (
      recall.length > page.totalDueRecall ||
      new Set(recall.map((card) => card.cardId)).size !== recall.length
    )
      return null;
    plan = {
      ...plan,
      recall,
      nextRecallCursor: page.nextRecallCursor,
      totalDueRecall: page.totalDueRecall,
      dueRecallIds: page.dueRecallIds,
    };
  } while (plan.nextRecallCursor);
  return plan;
}

async function recordReviewEventWithOfflineFallback(params: {
  readonly event: ReviewEventInput;
  readonly spaceId: string | null;
  readonly ownerId: string | null;
  readonly storeGeneration: number;
  readonly onQueuedOffline: (
    targetSpaceId: string,
    expectedGeneration: number,
  ) => Promise<void>;
}): Promise<"recorded" | "aborted"> {
  const { event, spaceId, ownerId, storeGeneration, onQueuedOffline } = params;
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    if (spaceId === null) {
      throw new Error("Active Space is not loaded yet.");
    }
    await enqueueOfflineReviewEvent({
      spaceId,
      event,
      expectedGeneration: storeGeneration,
    });
    if (storeGeneration !== getOfflineStoreGeneration()) {
      return "aborted";
    }
    await onQueuedOffline(spaceId, storeGeneration);
    return "recorded";
  }

  try {
    const client = createApiClient({ expectedOwnerId: ownerId });
    const response = await recordReviewEvents(client, [event]);
    if (storeGeneration !== getOfflineStoreGeneration()) {
      return "aborted";
    }
    assertReviewEventAccepted(response, event.clientEventId);
    if (spaceId !== null) {
      await pruneCachedDailyReviewPlans({
        spaceId,
        events: [event],
        expectedGeneration: storeGeneration,
      }).catch(() => undefined);
    }
    return "recorded";
  } catch (err) {
    if (
      (err instanceof ApiClientError && err.reason === "owner_changed") ||
      storeGeneration !== getOfflineStoreGeneration()
    ) {
      return "aborted";
    }
    if (isOfflineNetworkFailure(err) && spaceId !== null) {
      await enqueueOfflineReviewEvent({
        spaceId,
        event,
        expectedGeneration: storeGeneration,
      });
      if (storeGeneration !== getOfflineStoreGeneration()) {
        return "aborted";
      }
      await onQueuedOffline(spaceId, storeGeneration);
      return "recorded";
    }
    throw err;
  }
}

function ReviewSessionSkeleton() {
  return (
    <Card className="mx-auto w-full max-w-2xl" aria-busy="true">
      <CardContent className="flex flex-col gap-4 pt-6">
        <div className="flex items-center justify-between gap-2">
          <Skeleton className="h-5 w-24" />
          <Skeleton className="h-4 w-32" />
        </div>
        <Skeleton className="h-4 w-48" />
        <Skeleton className="h-28 w-full" />
        <div className="flex justify-end gap-2">
          <Skeleton className="h-9 w-20" />
          <Skeleton className="h-9 w-28" />
        </div>
      </CardContent>
    </Card>
  );
}

function PendingOfflineReviewBanner({
  offlineMode,
  queuedReviews,
  queuedNotes,
  failedReviews,
  flushing,
  onSync,
  onDismissFailed,
}: {
  readonly offlineMode: boolean;
  readonly queuedReviews: number;
  readonly queuedNotes: number;
  readonly failedReviews: readonly OfflineReviewEvent[];
  readonly flushing: boolean;
  readonly onSync: () => void;
  readonly onDismissFailed: () => void;
}) {
  const totalQueued = queuedReviews + queuedNotes;
  const failedCount = failedReviews.length;
  if (!offlineMode && totalQueued === 0 && failedCount === 0) {
    return null;
  }
  const firstFailureDetail = failedReviews.find(
    (entry) =>
      entry.errorMessage !== undefined && entry.errorMessage.length > 0,
  )?.errorMessage;
  return (
    <Card>
      <CardContent className="flex flex-col gap-3 pt-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-2.5 text-sm">
          <CloudOff
            className="mt-0.5 size-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <div>
            <p className="font-medium text-foreground">
              {offlineMode
                ? "Reviewing offline from cached Space data"
                : totalQueued > 0
                  ? "Offline review changes ready to sync"
                  : "Offline review changes could not be synced"}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {queuedReviews} queued review event
              {queuedReviews === 1 ? "" : "s"} · {queuedNotes} queued Note draft
              {queuedNotes === 1 ? "" : "s"}.
            </p>
            {failedCount > 0 ? (
              <p className="mt-1 text-xs text-destructive" role="alert">
                {failedCount} offline review event
                {failedCount === 1 ? "" : "s"} rejected or conflicted
                {firstFailureDetail !== undefined
                  ? `: ${firstFailureDetail}`
                  : "."}
              </p>
            ) : null}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {failedCount > 0 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={flushing}
              onClick={onDismissFailed}
            >
              <span>Dismiss failed</span>
            </Button>
          ) : null}
          {totalQueued > 0 ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={flushing}
              onClick={onSync}
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              <span>{flushing ? "Syncing..." : "Sync Queued Reviews"}</span>
            </Button>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

function SkipUndoBanner({
  lastSkippedKey,
  onUndo,
}: {
  readonly lastSkippedKey: string | null;
  readonly onUndo: () => void;
}) {
  if (lastSkippedKey === null) {
    return null;
  }
  return (
    <Card role="status" aria-live="polite" className="mx-auto w-full max-w-2xl">
      <CardContent className="flex flex-wrap items-center justify-between gap-3 py-3">
        <p className="text-sm text-foreground">
          Card skipped for this session without changing FSRS.
        </p>
        <Button type="button" variant="outline" size="sm" onClick={onUndo}>
          <Undo2 className="size-3.5" aria-hidden="true" />
          <span>Undo skip</span>
        </Button>
      </CardContent>
    </Card>
  );
}

function mergeMentionTargets(
  remoteTargets: readonly NoteMentionTarget[],
  planTargets: readonly NoteMentionTarget[],
): readonly NoteMentionTarget[] {
  const seen = new Set<string>();
  const merged: NoteMentionTarget[] = [];
  for (const target of [...remoteTargets, ...planTargets]) {
    const key = `${target.toType}:${target.toId}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    merged.push(target);
  }
  return merged;
}

function useLazyMentionTargets(params: {
  readonly active: boolean;
  readonly offlineMode: boolean;
  readonly spaceId: string | null;
  readonly ownerId: string | null;
  readonly plan: DailyReviewPlan | null;
}) {
  const { active, offlineMode, spaceId, ownerId, plan } = params;
  const [remoteState, setRemoteState] = useState<{
    readonly scopeKey: string;
    readonly targets: readonly NoteMentionTarget[];
    readonly slugs: ReadonlySet<string>;
  } | null>(null);
  const [recordedSlugsState, setRecordedSlugsState] = useState<{
    readonly scopeKey: string;
    readonly slugs: ReadonlySet<string>;
  } | null>(null);
  const scopeKey =
    spaceId !== null ? `${ownerId ?? ""}:${spaceId}` : "__none__";
  const guardRef = useRef<ReturnType<
    typeof createLatestRequestGuard<string>
  > | null>(null);
  const completedScopeRef = useRef<string | null>(null);
  const inFlightScopeRef = useRef<string | null>(null);

  const getGuard = useCallback(() => {
    if (guardRef.current === null) {
      guardRef.current = createLatestRequestGuard<string>("__none__");
    }
    return guardRef.current;
  }, []);

  const resetMentions = useCallback(() => {
    guardRef.current?.invalidate();
    guardRef.current = null;
    completedScopeRef.current = null;
    inFlightScopeRef.current = null;
    setRemoteState(null);
    setRecordedSlugsState(null);
  }, []);

  const recordSlug = useCallback(
    (slug: string) => {
      setRecordedSlugsState((prev) => {
        const next = new Set(prev?.scopeKey === scopeKey ? prev.slugs : []);
        next.add(slug);
        return { scopeKey, slugs: next };
      });
    },
    [scopeKey],
  );

  useEffect(() => {
    if (!active || offlineMode || spaceId === null) {
      return;
    }
    if (
      completedScopeRef.current === scopeKey ||
      inFlightScopeRef.current === scopeKey
    ) {
      return;
    }
    const guard = getGuard();
    guard.setActiveView(scopeKey);
    const token = guard.begin(scopeKey);
    const storeGeneration = getOfflineStoreGeneration();
    inFlightScopeRef.current = scopeKey;
    let cancelled = false;

    const loadMentions = async () => {
      const client = createApiClient({ expectedOwnerId: ownerId });
      const [highlightsRes, notesRes, docsRes] = await Promise.allSettled([
        listHighlights(client, { limit: 100 }),
        listNotes(client, { limit: 100 }),
        fetchTriageQueue(client, { limit: 100 }),
      ]);
      if (inFlightScopeRef.current === scopeKey) {
        inFlightScopeRef.current = null;
      }
      if (
        cancelled ||
        !guard.isCurrent(token, scopeKey) ||
        storeGeneration !== getOfflineStoreGeneration()
      ) {
        return;
      }
      const allSucceeded =
        highlightsRes.status === "fulfilled" &&
        notesRes.status === "fulfilled" &&
        docsRes.status === "fulfilled";
      if (allSucceeded) {
        completedScopeRef.current = scopeKey;
      }
      const nextTargets: NoteMentionTarget[] = [];
      const nextSlugs = new Set<string>();
      if (highlightsRes.status === "fulfilled") {
        for (const hl of highlightsRes.value.highlights) {
          const snippet =
            hl.text.length > 64 ? `${hl.text.slice(0, 61)}...` : hl.text;
          nextTargets.push({
            toType: "highlight",
            toId: hl.id,
            label: snippet,
            subtitle: hl.documentTitle ?? hl.attributedWork ?? "Highlight",
          });
        }
      }
      if (docsRes.status === "fulfilled") {
        for (const doc of docsRes.value.documents) {
          nextTargets.push({
            toType: "document",
            toId: doc.id,
            label: doc.title,
            subtitle: doc.author ?? formatReadingStatusLabel(doc.readingStatus),
          });
        }
      }
      if (notesRes.status === "fulfilled") {
        for (const note of notesRes.value.notes) {
          nextSlugs.add(note.slug);
          nextTargets.push({
            toType: "note",
            toId: note.id,
            label: note.title,
            subtitle: "Evergreen Note",
          });
        }
      }
      if (nextTargets.length > 0 || nextSlugs.size > 0 || allSucceeded) {
        setRemoteState((prev) => {
          const prevTargets = prev?.scopeKey === scopeKey ? prev.targets : [];
          const prevSlugs =
            prev?.scopeKey === scopeKey ? prev.slugs : new Set<string>();
          return {
            scopeKey,
            targets: allSucceeded
              ? nextTargets
              : mergeMentionTargets(nextTargets, prevTargets),
            slugs: new Set([...prevSlugs, ...nextSlugs]),
          };
        });
      }
    };

    void loadMentions();
    return () => {
      cancelled = true;
      guard.invalidate();
      if (inFlightScopeRef.current === scopeKey) {
        inFlightScopeRef.current = null;
      }
    };
  }, [active, getGuard, offlineMode, ownerId, scopeKey, spaceId]);

  const linkTargets = useMemo(() => {
    const planTargets = plan !== null ? deriveMentionTargetsFromPlan(plan) : [];
    const scopedRemote =
      remoteState !== null && remoteState.scopeKey === scopeKey
        ? remoteState.targets
        : [];
    return mergeMentionTargets(scopedRemote, planTargets);
  }, [plan, remoteState, scopeKey]);

  const existingSlugs = useMemo(() => {
    const merged = new Set<string>();
    if (remoteState !== null && remoteState.scopeKey === scopeKey) {
      for (const slug of remoteState.slugs) {
        merged.add(slug);
      }
    }
    if (
      recordedSlugsState !== null &&
      recordedSlugsState.scopeKey === scopeKey
    ) {
      for (const slug of recordedSlugsState.slugs) {
        merged.add(slug);
      }
    }
    return merged;
  }, [recordedSlugsState, remoteState, scopeKey]);

  return {
    linkTargets,
    existingSlugs,
    recordSlug,
    resetMentions,
  };
}

function ReviewPanelBody({
  session,
  current,
  loading,
  loadError,
  activeRemaining,
  submitting,
  spaceId,
  ownerId,
  linkTargets,
  existingSlugs,
  reflectDrafts,
  savingReflectKeys,
  reflectErrors,
  quotePinned,
  quotePinBusy,
  quotePinDisabled,
  onToggleQuotePin,
  onRetryLoad,
  onPracticeChanged,
  onMore,
  onSkipped,
  onAll,
  scope,
  offline,
  onContinueRediscover,
  onRevealRecall,
  onRateRecall,
  onSkipCurrent,
  onTryStartReflectSave,
  onFinishReflectSave,
  onReflectErrorChange,
  onReflectDraftChange,
  onReflectSaved,
}: {
  readonly session: ReviewSessionState;
  readonly current: ReviewSessionItem | null;
  readonly loading: boolean;
  readonly loadError: string | null;
  readonly activeRemaining: number;
  readonly submitting: boolean;
  readonly spaceId: string | null;
  readonly ownerId: string | null;
  readonly linkTargets: readonly NoteMentionTarget[];
  readonly existingSlugs: ReadonlySet<string>;
  readonly reflectDrafts: Readonly<Record<string, ReflectCardDraft>>;
  readonly savingReflectKeys: ReadonlySet<string>;
  readonly reflectErrors: Readonly<Record<string, string>>;
  readonly quotePinned: boolean;
  readonly quotePinBusy: boolean;
  readonly quotePinDisabled: boolean;
  readonly onToggleQuotePin: () => void;
  readonly onRetryLoad: () => void;
  readonly onPracticeChanged: () => void;
  readonly onMore: () => void;
  readonly onSkipped: () => void;
  readonly onAll: () => void;
  readonly scope: string;
  readonly offline: boolean;
  readonly onContinueRediscover: () => void;
  readonly onRevealRecall: () => void;
  readonly onRateRecall: (rating: ReviewRating) => void;
  readonly onSkipCurrent: () => void;
  readonly onTryStartReflectSave: (key: string) => boolean;
  readonly onFinishReflectSave: (key: string) => void;
  readonly onReflectErrorChange: (key: string, message: string | null) => void;
  readonly onReflectDraftChange: (key: string, draft: ReflectCardDraft) => void;
  readonly onReflectSaved: (key: string, saved: SavedReflectNote) => void;
}) {
  if (loading && session.plan === null && loadError === null) {
    return <ReviewSessionSkeleton />;
  }
  if (loadError !== null && current === null) {
    return (
      <EmptyState
        title="Could not load Daily Review"
        description={loadError}
        action={
          <Button type="button" variant="outline" onClick={onRetryLoad}>
            Retry
          </Button>
        }
      />
    );
  }
  if (current === null) {
    return (
      <ReviewFinish
        session={session}
        ownerId={ownerId}
        spaceId={spaceId}
        scope={scope}
        offline={offline}
        disabled={loading || submitting}
        onContinue={onMore}
        onSkipped={onSkipped}
        onAll={onAll}
        onPracticeChanged={onPracticeChanged}
      />
    );
  }
  if (current.kind === "rediscover") {
    return (
      <RediscoverCard
        key={current.key}
        item={current.item}
        remaining={activeRemaining}
        submitting={submitting}
        quotePinned={quotePinned}
        quotePinBusy={quotePinBusy}
        quotePinDisabled={quotePinDisabled}
        onToggleQuotePin={onToggleQuotePin}
        onContinue={onContinueRediscover}
        onSkip={onSkipCurrent}
      />
    );
  }
  if (current.kind === "recall") {
    return (
      <RecallCard
        key={current.key}
        card={current.item}
        remaining={activeRemaining}
        revealed={session.revealed}
        submitting={submitting}
        quotePinned={quotePinned}
        quotePinBusy={quotePinBusy}
        quotePinDisabled={quotePinDisabled}
        onToggleQuotePin={onToggleQuotePin}
        onReveal={onRevealRecall}
        onRate={onRateRecall}
        onSkip={onSkipCurrent}
      />
    );
  }
  return (
    <ReflectCard
      key={current.key}
      spaceId={spaceId}
      ownerId={ownerId}
      item={current.item}
      remaining={activeRemaining}
      linkTargets={linkTargets}
      existingSlugs={existingSlugs}
      startedAtMs={session.itemStartedAtMs}
      initialDraft={reflectDrafts[current.key]}
      saving={savingReflectKeys.has(current.key)}
      externalErrorMessage={reflectErrors[current.key] ?? null}
      quotePinned={quotePinned}
      quotePinBusy={quotePinBusy}
      quotePinDisabled={quotePinDisabled}
      onToggleQuotePin={onToggleQuotePin}
      onTryStartSave={() => onTryStartReflectSave(current.key)}
      onFinishSave={() => onFinishReflectSave(current.key)}
      onErrorChange={(message) => onReflectErrorChange(current.key, message)}
      onDraftChange={(draft) => onReflectDraftChange(current.key, draft)}
      onSaved={(saved) => onReflectSaved(current.key, saved)}
      onSkip={onSkipCurrent}
    />
  );
}

function DailyReviewWorkspace() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const openShellShortcutHelp = useAppShellShortcutHelp();
  const { entry, capture } = useReaderReturn();
  const saved = entry?.origin.page === "review" ? entry : null;
  const resumeRef = useRef(
    saved?.origin.page === "review" ? saved.origin : null,
  );
  const normalizedUrlProject = parseUrlProjectId(searchParams.get("projectId"));

  const [selectedProjectId, setSelectedProjectId] =
    useState<string>(normalizedUrlProject);
  const [loadedProjectScope, setLoadedProjectScope] = useState<string | null>(
    null,
  );
  const [spaceId, setSpaceId] = useState<string | null>(null);
  const [ownerId, setOwnerId] = useState<string | null>(null);
  const [projects, setProjects] = useState<readonly ProjectSummary[]>([]);
  const [offlineMode, setOfflineMode] = useState(false);
  const [browserOffline, setBrowserOffline] = useState(false);
  const [queuedReviewCount, setQueuedReviewCount] = useState(0);
  const [queuedNoteCount, setQueuedNoteCount] = useState(0);
  const [failedReviewEvents, setFailedReviewEvents] = useState<
    readonly OfflineReviewEvent[]
  >([]);
  const [reflectDrafts, setReflectDrafts] = useState<
    Readonly<Record<string, ReflectCardDraft>>
  >({});
  const [savingReflectKeys, setSavingReflectKeys] = useState<
    ReadonlySet<string>
  >(() => new Set<string>());
  const [reflectErrors, setReflectErrors] = useState<
    Readonly<Record<string, string>>
  >({});
  const [loading, setLoading] = useState(false);
  const [pendingRefreshSignal, setPendingRefreshSignal] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pinnedQuote, setPinnedQuote] = useState<TodayQuote | null>(null);
  const [serverSkewExpiresAt, setServerSkewExpiresAt] = useState<string | null>(
    null,
  );
  const [quoteClockTick, setQuoteClockTick] = useState(0);
  const [pinBusy, setPinBusy] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [fallbackHelpOpen, setFallbackHelpOpen] = useState(false);
  const [session, dispatch] = useReducer(
    applyReviewAction,
    saved?.origin.page === "review" &&
      saved.origin.projectId === normalizedUrlProject
      ? saved.origin.resume.modeFilter
      : "all",
    (modeFilter) => ({ ...createInitialReviewSessionState(), modeFilter }),
  );

  const mountedRef = useRef(true);
  const offlineModeRef = useRef(false);
  const browserOfflineRef = useRef(false);
  const loadSeqRef = useRef(0);
  const activeLoadSeqRef = useRef<number | null>(null);
  const deferredScopeLoadRef = useRef<DeferredScopeLoad>({ pending: false });
  const draftOwnerScopeRef = useRef<string | null>(null);
  const savingReflectKeysRef = useRef<Set<string>>(new Set<string>());
  const pendingSubmissionsRef = useRef(0);
  const submittingRef = useRef(false);
  const inFlightKeyRef = useRef<string | null>(null);
  const pinInFlightRef = useRef(false);
  const pinSeqRef = useRef(0);
  const quoteEpochRef = useRef(0);
  const quoteScopeEpochRef = useRef(0);
  const quoteReadSeqRef = useRef(0);
  const lastAppliedQuoteReadSeqRef = useRef(0);
  const quoteWriteErrorEpochRef = useRef(0);
  const foregroundQuoteInFlightRef = useRef(0);
  const quoteRecheckSeqRef = useRef(0);
  const quoteRecheckInFlightRef = useRef(false);
  const hasLoadedOnceRef = useRef(false);
  const pinnedQuoteRef = useRef<TodayQuote | null>(null);
  const lastQuoteWriteRef = useRef<LastReviewQuoteWrite | null>(null);
  const lastAppliedQuoteObservedAtRef = useRef<string | undefined>(undefined);
  const quoteToastRef = useRef<{
    readonly id: string;
    readonly kind: "success" | "info" | "error";
  } | null>(null);
  const serverSkewExpiresAtRef = useRef<string | null>(null);
  const cancelPendingQuoteOutcomeRef = useRef<(() => void) | null>(null);
  const bufferedQuoteReadRef = useRef<{
    readonly readSeq: number;
    readonly scopeEpoch: number;
    readonly epochAtStart: number;
    readonly storeGeneration: number;
    readonly startedAtMs: number;
    readonly quote: TodayQuote | null;
    readonly observedAt: string | undefined;
  } | null>(null);
  const lastUrlProjectRef = useRef(normalizedUrlProject);
  const hasPendingSubmission = submitting || savingReflectKeys.size > 0;
  const helpShortcut = useShortcutHint("shift+?");

  const dismissQuoteToast = useCallback(() => {
    if (quoteToastRef.current !== null) {
      toast.dismiss(quoteToastRef.current.id);
      quoteToastRef.current = null;
    }
  }, []);

  const dismissQuoteErrorToast = useCallback(() => {
    if (quoteToastRef.current?.kind === "error") {
      toast.dismiss(quoteToastRef.current.id);
      quoteToastRef.current = null;
    }
  }, []);

  const showQuoteToast = useCallback(
    (kind: "success" | "info" | "error", message: string) => {
      dismissQuoteToast();
      switch (kind) {
        case "success":
          quoteToastRef.current = { id: toast.success(message), kind };
          break;
        case "info":
          quoteToastRef.current = { id: toast.info(message), kind };
          break;
        case "error":
          quoteToastRef.current = { id: toast.error(message), kind };
          break;
        default: {
          const unhandled: never = kind;
          return unhandled;
        }
      }
    },
    [dismissQuoteToast],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dismissQuoteToast();
    };
  }, [dismissQuoteToast]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const syncBrowserConnectivity = () => {
      const nextOffline =
        typeof navigator !== "undefined" && navigator.onLine === false;
      browserOfflineRef.current = nextOffline;
      setBrowserOffline(nextOffline);
      if (nextOffline) {
        dismissQuoteErrorToast();
        setPinError(null);
      }
    };
    syncBrowserConnectivity();
    window.addEventListener("offline", syncBrowserConnectivity);
    window.addEventListener("online", syncBrowserConnectivity);
    return () => {
      window.removeEventListener("offline", syncBrowserConnectivity);
      window.removeEventListener("online", syncBrowserConnectivity);
    };
  }, [dismissQuoteErrorToast]);

  useEffect(() => {
    if (lastUrlProjectRef.current !== normalizedUrlProject) {
      lastUrlProjectRef.current = normalizedUrlProject;
      setSelectedProjectId(normalizedUrlProject);
    }
  }, [normalizedUrlProject]);

  const activeProjectId =
    selectedProjectId === ALL_PROJECTS_VALUE ? undefined : selectedProjectId;
  const scopeMatches = loadedProjectScope === selectedProjectId;
  const scopedSession = scopeMatches ? session : EMPTY_SCOPED_SESSION;
  const current = scopeMatches ? selectCurrentReviewItem(session) : null;
  const counts = scopeMatches ? countRemainingByMode(session) : EMPTY_COUNTS;
  const recallDue = recallRemainder(scopedSession).due;
  const allDue = counts.all - counts.recall + recallDue;
  const activeRemaining =
    session.modeFilter === "all"
      ? allDue
      : session.modeFilter === "recall"
        ? recallDue
        : counts[session.modeFilter];
  const effectiveLoading = loading || (!scopeMatches && loadError === null);

  const { linkTargets, existingSlugs, recordSlug, resetMentions } =
    useLazyMentionTargets({
      active: current?.kind === "reflect",
      offlineMode,
      spaceId,
      ownerId,
      plan: scopedSession.plan,
    });

  const handleProjectSelectChange = useCallback(
    (next: unknown) => {
      if (typeof next !== "string" || next.length === 0) {
        return;
      }
      setSelectedProjectId(next);
      lastUrlProjectRef.current = next;
      const nextParams = new URLSearchParams(searchParams.toString());
      if (next === ALL_PROJECTS_VALUE) {
        nextParams.delete("projectId");
      } else {
        nextParams.set("projectId", next);
      }
      const query = nextParams.toString();
      router.replace(query.length > 0 ? `/review?${query}` : "/review");
    },
    [router, searchParams],
  );

  const refreshQueuedCounts = useCallback(
    async (
      targetSpaceId: string,
      expectedGeneration: number = getOfflineStoreGeneration(),
    ) => {
      const [reviews, drafts] = await Promise.all([
        listOfflineReviewEvents(targetSpaceId).catch(() => []),
        listOfflineNoteDrafts(targetSpaceId).catch(() => []),
      ]);
      if (expectedGeneration !== getOfflineStoreGeneration()) {
        return;
      }
      setQueuedReviewCount(
        reviews.filter((entry) => entry.status === "queued").length,
      );
      setFailedReviewEvents(
        reviews.filter((entry) => entry.status !== "queued"),
      );
      setQueuedNoteCount(
        drafts.filter((draft) => draft.status === "queued").length,
      );
    },
    [],
  );

  const handleDismissFailedReviews = useCallback(async () => {
    if (spaceId === null || failedReviewEvents.length === 0) {
      return;
    }
    const storeGeneration = getOfflineStoreGeneration();
    await Promise.all(
      failedReviewEvents.map((entry) =>
        deleteOfflineReviewEvent(entry.clientEventId),
      ),
    );
    if (storeGeneration !== getOfflineStoreGeneration()) {
      return;
    }
    await refreshQueuedCounts(spaceId, storeGeneration);
  }, [failedReviewEvents, refreshQueuedCounts, spaceId]);

  const isQuoteOffline = useCallback(
    () =>
      offlineModeRef.current ||
      browserOfflineRef.current ||
      (typeof navigator !== "undefined" && navigator.onLine === false),
    [],
  );

  const applyPinnedQuote = useCallback(
    (next: TodayQuote | null, startedAtMs?: number): TodayQuote | null => {
      const previous = pinnedQuoteRef.current;
      const nowMs = Date.now();
      if (
        next !== null &&
        startedAtMs !== undefined &&
        isTodayQuoteExpired(next, startedAtMs)
      ) {
        serverSkewExpiresAtRef.current = next.expiresAt;
        setServerSkewExpiresAt(next.expiresAt);
      } else if (next === null || !isTodayQuoteExpired(next, nowMs)) {
        serverSkewExpiresAtRef.current = null;
        setServerSkewExpiresAt(null);
      }
      const resolved =
        next !== null &&
        isTodayQuoteExpired(next, nowMs) &&
        serverSkewExpiresAtRef.current !== next.expiresAt
          ? null
          : next;
      if (!isSameActiveReviewQuote(previous, resolved)) {
        dismissQuoteToast();
      }
      pinnedQuoteRef.current = resolved;
      setPinnedQuote(resolved);
      return resolved;
    },
    [dismissQuoteToast],
  );

  const isPinnedQuoteLocallyActive = useCallback(
    (quote: TodayQuote | null): quote is TodayQuote =>
      quote !== null &&
      (!isTodayQuoteExpired(quote, Date.now()) ||
        serverSkewExpiresAtRef.current === quote.expiresAt),
    [],
  );

  const recheckTodayQuote = useCallback(async () => {
    if (
      !hasLoadedOnceRef.current ||
      isQuoteOffline() ||
      pinInFlightRef.current ||
      activeLoadSeqRef.current !== null ||
      foregroundQuoteInFlightRef.current > 0 ||
      quoteRecheckInFlightRef.current
    ) {
      return;
    }
    const recheckSeq = ++quoteRecheckSeqRef.current;
    const scopeEpochAtStart = quoteScopeEpochRef.current;
    const readSeq = ++quoteReadSeqRef.current;
    const epochAtStart = quoteEpochRef.current;
    const writeErrorEpochAtStart = quoteWriteErrorEpochRef.current;
    const storeGeneration = getOfflineStoreGeneration();
    const startedAtMs = Date.now();
    quoteRecheckInFlightRef.current = true;
    try {
      const client = createApiClient({ expectedOwnerId: ownerId });
      const quoteResult = await fetchTodayQuote(client);
      const observedCmp = compareQuoteObservedAt(
        quoteResult.observedAt,
        lastAppliedQuoteObservedAtRef.current,
      );
      if (
        !mountedRef.current ||
        storeGeneration !== getOfflineStoreGeneration() ||
        scopeEpochAtStart !== quoteScopeEpochRef.current ||
        observedCmp === -1 ||
        (observedCmp !== 1 && readSeq < lastAppliedQuoteReadSeqRef.current)
      ) {
        return;
      }
      const quote = quoteResult.quote;
      if (quoteEpochRef.current !== epochAtStart) {
        const lastWrite = lastQuoteWriteRef.current;
        if (
          lastWrite === null ||
          !isQuoteReadNewerThanWrite(quote, quoteResult.observedAt, lastWrite)
        ) {
          return;
        }
      }
      lastAppliedQuoteReadSeqRef.current = Math.max(
        lastAppliedQuoteReadSeqRef.current,
        readSeq,
      );
      if (pinInFlightRef.current) {
        const existingBuffered = bufferedQuoteReadRef.current;
        if (
          existingBuffered !== null &&
          existingBuffered.scopeEpoch === scopeEpochAtStart &&
          compareQuoteObservedAt(
            quoteResult.observedAt,
            existingBuffered.observedAt,
          ) === -1
        ) {
          return;
        }
        bufferedQuoteReadRef.current = {
          readSeq,
          scopeEpoch: scopeEpochAtStart,
          epochAtStart,
          storeGeneration,
          startedAtMs,
          quote,
          observedAt: quoteResult.observedAt,
        };
        return;
      }
      bufferedQuoteReadRef.current = null;
      if (quoteResult.observedAt !== undefined) {
        lastAppliedQuoteObservedAtRef.current = quoteResult.observedAt;
      }
      applyPinnedQuote(quote, startedAtMs);
      if (
        readSeq === quoteReadSeqRef.current &&
        quoteWriteErrorEpochRef.current === writeErrorEpochAtStart
      ) {
        dismissQuoteErrorToast();
        setPinError(null);
      }
    } catch {
      return;
    } finally {
      if (recheckSeq === quoteRecheckSeqRef.current) {
        quoteRecheckInFlightRef.current = false;
      }
    }
  }, [applyPinnedQuote, dismissQuoteErrorToast, isQuoteOffline, ownerId]);

  const updateOfflineMode = useCallback(
    (next: boolean) => {
      offlineModeRef.current = next;
      setOfflineMode(next);
      if (next) {
        dismissQuoteErrorToast();
        setPinError(null);
      }
    },
    [dismissQuoteErrorToast],
  );

  const loadDailySession = useCallback(
    async (projectIdParam?: string) => {
      if (pendingSubmissionsRef.current > 0) {
        deferredScopeLoadRef.current = {
          pending: true,
          projectId: projectIdParam,
        };
        return;
      }
      deferredScopeLoadRef.current = { pending: false };
      const targetScope = projectIdParam ?? ALL_PROJECTS_VALUE;
      const seq = ++loadSeqRef.current;
      activeLoadSeqRef.current = seq;
      const storeGeneration = getOfflineStoreGeneration();
      const isStaleLoad = () =>
        seq !== loadSeqRef.current ||
        storeGeneration !== getOfflineStoreGeneration() ||
        pendingSubmissionsRef.current > 0;
      setLoading(true);
      setLoadError(null);
      const quoteLoadState: {
        outcome: "pending" | "online" | "offline" | "cancelled";
        pendingError: {
          readonly readSeq: number;
          readonly epochAtStart: number;
          readonly writeErrorEpochAtStart: number;
          readonly message: string;
        } | null;
      } = {
        outcome: "pending",
        pendingError: null,
      };
      const resolveCancelledQuoteOutcome = () => {
        if (quoteLoadState.outcome !== "pending") {
          return;
        }
        quoteLoadState.outcome = "cancelled";
        const pendingError = quoteLoadState.pendingError;
        quoteLoadState.pendingError = null;
        if (
          pendingError !== null &&
          mountedRef.current &&
          !isQuoteOffline() &&
          storeGeneration === getOfflineStoreGeneration() &&
          pendingError.readSeq === quoteReadSeqRef.current &&
          !pinInFlightRef.current &&
          quoteEpochRef.current === pendingError.epochAtStart &&
          quoteWriteErrorEpochRef.current ===
            pendingError.writeErrorEpochAtStart
        ) {
          setPinError(pendingError.message);
        }
      };
      cancelPendingQuoteOutcomeRef.current = resolveCancelledQuoteOutcome;
      const startQuoteLoad = (
        quoteClient: ReturnType<typeof createApiClient>,
      ) => {
        const scopeEpochAtStart = quoteScopeEpochRef.current;
        const readSeq = ++quoteReadSeqRef.current;
        const epochAtStart = quoteEpochRef.current;
        const writeErrorEpochAtStart = quoteWriteErrorEpochRef.current;
        const startedAtMs = Date.now();
        foregroundQuoteInFlightRef.current += 1;
        void fetchTodayQuote(quoteClient)
          .then(
            (quoteResult) => {
              const observedCmp = compareQuoteObservedAt(
                quoteResult.observedAt,
                lastAppliedQuoteObservedAtRef.current,
              );
              if (
                !mountedRef.current ||
                storeGeneration !== getOfflineStoreGeneration() ||
                scopeEpochAtStart !== quoteScopeEpochRef.current ||
                observedCmp === -1 ||
                (observedCmp !== 1 &&
                  readSeq < lastAppliedQuoteReadSeqRef.current)
              ) {
                return;
              }
              const quote = quoteResult.quote;
              if (quoteEpochRef.current !== epochAtStart) {
                const lastWrite = lastQuoteWriteRef.current;
                if (
                  lastWrite === null ||
                  !isQuoteReadNewerThanWrite(
                    quote,
                    quoteResult.observedAt,
                    lastWrite,
                  )
                ) {
                  return;
                }
              }
              lastAppliedQuoteReadSeqRef.current = Math.max(
                lastAppliedQuoteReadSeqRef.current,
                readSeq,
              );
              if (pinInFlightRef.current) {
                const existingBuffered = bufferedQuoteReadRef.current;
                if (
                  existingBuffered !== null &&
                  existingBuffered.scopeEpoch === scopeEpochAtStart &&
                  compareQuoteObservedAt(
                    quoteResult.observedAt,
                    existingBuffered.observedAt,
                  ) === -1
                ) {
                  return;
                }
                bufferedQuoteReadRef.current = {
                  readSeq,
                  scopeEpoch: scopeEpochAtStart,
                  epochAtStart,
                  storeGeneration,
                  startedAtMs,
                  quote,
                  observedAt: quoteResult.observedAt,
                };
                return;
              }
              bufferedQuoteReadRef.current = null;
              if (quoteResult.observedAt !== undefined) {
                lastAppliedQuoteObservedAtRef.current = quoteResult.observedAt;
              }
              applyPinnedQuote(quote, startedAtMs);
              if (
                readSeq === quoteReadSeqRef.current &&
                quoteWriteErrorEpochRef.current === writeErrorEpochAtStart
              ) {
                quoteLoadState.pendingError = null;
                dismissQuoteErrorToast();
                setPinError(null);
              }
            },
            (err: unknown) => {
              if (
                !mountedRef.current ||
                storeGeneration !== getOfflineStoreGeneration() ||
                scopeEpochAtStart !== quoteScopeEpochRef.current ||
                readSeq !== quoteReadSeqRef.current ||
                pinInFlightRef.current ||
                quoteEpochRef.current !== epochAtStart ||
                quoteWriteErrorEpochRef.current !== writeErrorEpochAtStart ||
                quoteLoadState.outcome === "offline" ||
                (quoteLoadState.outcome !== "pending" && isQuoteOffline())
              ) {
                return;
              }
              const message =
                err instanceof Error
                  ? err.message
                  : "Could not load Quote of the Day.";
              if (quoteLoadState.outcome === "pending") {
                quoteLoadState.pendingError = {
                  readSeq,
                  epochAtStart,
                  writeErrorEpochAtStart,
                  message,
                };
                return;
              }
              setPinError(message);
            },
          )
          .finally(() => {
            foregroundQuoteInFlightRef.current = Math.max(
              0,
              foregroundQuoteInFlightRef.current - 1,
            );
          });
      };
      try {
        const client = createApiClient();
        startQuoteLoad(client);
        const space = fetchSpaceMe(client);
        const origin = resumeRef.current;
        const query = { projectId: projectIdParam, ...TODAY_REVIEW_LIMITS };
        const reflections = origin?.reflectDrafts;
        const review =
          origin && origin.projectId === targetScope && reflections?.length
            ? space.then(({ id, ownerId }) => {
                if (isStaleLoad()) throw new OfflineStoreStaleGenerationError();
                if (id !== origin.spaceId || ownerId !== origin.ownerId)
                  return getDailyReview(client, query);
                return getDailyReview(
                  createApiClient({ expectedOwnerId: ownerId }),
                  {
                    ...query,
                    resumeReflect: {
                      seed: origin.resume.seed,
                      subjects: reflections.map(({ subject }) => subject),
                    },
                  },
                );
              })
            : getDailyReview(client, query);
        const [spaceRes, reviewRes, projectsRes] = await Promise.allSettled([
          space,
          review,
          listProjects(client, { status: "active", limit: 100 }),
        ]);

        if (isStaleLoad()) {
          return;
        }

        let resolvedSpaceId: string | null = null;
        let resolvedOwnerId: string | null = null;
        if (spaceRes.status === "fulfilled") {
          resolvedSpaceId = spaceRes.value.id;
          resolvedOwnerId = spaceRes.value.ownerId;
          const authorized = await isOfflineOwnerAuthorized(resolvedOwnerId);
          if (!authorized || isStaleLoad()) {
            if (!authorized) {
              quoteLoadState.outcome = "offline";
              quoteLoadState.pendingError = null;
            }
            return;
          }
          const ensured = await ensureOfflineSpace(
            resolvedSpaceId,
            resolvedOwnerId,
            { expectedGeneration: storeGeneration },
          ).catch(() => undefined);
          if (ensured?.aborted === true || isStaleLoad()) {
            if (ensured?.aborted === true) {
              quoteLoadState.outcome = "offline";
              quoteLoadState.pendingError = null;
            }
            return;
          }
        } else {
          resolvedSpaceId = await recoverAuthorizedOfflineSpaceId({
            error: spaceRes.reason,
          });
          if (isStaleLoad()) {
            return;
          }
          if (resolvedSpaceId !== null) {
            resolvedOwnerId = await readOfflineStoreOwnerId().catch(() => null);
            if (isStaleLoad()) {
              return;
            }
          }
        }

        const nextDraftOwnerScope =
          resolvedSpaceId !== null
            ? `${resolvedOwnerId ?? ""}:${resolvedSpaceId}`
            : null;
        if (
          draftOwnerScopeRef.current !== null &&
          draftOwnerScopeRef.current !== nextDraftOwnerScope
        ) {
          savingReflectKeysRef.current.clear();
          setSavingReflectKeys(new Set<string>());
          setReflectErrors({});
          setReflectDrafts({});
          pinSeqRef.current += 1;
          quoteScopeEpochRef.current += 1;
          quoteEpochRef.current += 1;
          quoteReadSeqRef.current += 1;
          lastAppliedQuoteReadSeqRef.current = quoteReadSeqRef.current;
          quoteWriteErrorEpochRef.current += 1;
          pinInFlightRef.current = false;
          bufferedQuoteReadRef.current = null;
          lastQuoteWriteRef.current = null;
          lastAppliedQuoteObservedAtRef.current = undefined;
          setPinBusy(false);
          dismissQuoteToast();
          applyPinnedQuote(null);
          setPinError(null);
          quoteLoadState.pendingError = null;
          if (resolvedSpaceId !== null) {
            startQuoteLoad(
              createApiClient({ expectedOwnerId: resolvedOwnerId }),
            );
          }
        }
        draftOwnerScopeRef.current = nextDraftOwnerScope;
        setSpaceId(resolvedSpaceId);
        setOwnerId(resolvedOwnerId);

        if (projectsRes.status === "fulfilled") {
          setProjects(projectsRes.value.projects);
        }

        const queuedEvents =
          resolvedSpaceId !== null
            ? await listOfflineReviewEvents(resolvedSpaceId).catch(() => [])
            : [];
        if (isStaleLoad()) {
          return;
        }
        if (resolvedSpaceId !== null) {
          await refreshQueuedCounts(resolvedSpaceId, storeGeneration);
          if (isStaleLoad()) {
            return;
          }
        }

        const resume =
          origin &&
          origin.ownerId === resolvedOwnerId &&
          origin.spaceId === resolvedSpaceId &&
          origin.projectId === targetScope
            ? origin.resume
            : undefined;
        const loadPlan = (daily: DailyReviewPlan) => {
          resumeRef.current = null;
          const plan = applyQueuedEventsToPlan(daily, queuedEvents);
          if (resume?.seed === plan.seed && origin?.reflectDrafts) {
            const drafts: Record<string, ReflectCardDraft> = {};
            for (const { subject, draft } of origin.reflectDrafts) {
              if (
                plan.reflect.some((item) =>
                  isSameLearningSubject(item.subject, subject),
                )
              )
                drafts[reviewItemKey({ kind: "reflect", subject })] = draft;
            }
            setReflectDrafts(drafts);
          }
          dispatch({ type: "load", plan, resume });
        };
        if (reviewRes.status === "fulfilled") {
          let plan = reviewRes.value;
          if (
            resume &&
            resume.seed === plan.seed &&
            resume.depth &&
            plan.nextRecallCursor
          ) {
            const limit = resume.depth;
            try {
              const restored = await extendRecallPlan(
                plan,
                resolvedOwnerId,
                isStaleLoad,
                (current) => limit - current.recall.length,
              );
              if (isStaleLoad()) return;
              if (restored) plan = restored;
            } catch (error) {
              if (isStaleLoad()) return;
              toast.error(
                error instanceof Error
                  ? error.message
                  : "Could not restore the previous question.",
              );
            }
          }
          if (resolvedSpaceId !== null) {
            await cacheDailyReviewPlan({
              spaceId: resolvedSpaceId,
              ownerId: resolvedOwnerId,
              projectId: projectIdParam ?? null,
              plan,
              expectedGeneration: storeGeneration,
            }).catch(() => undefined);
            if (isStaleLoad()) {
              return;
            }
          }
          quoteLoadState.outcome = "online";
          updateOfflineMode(false);
          const pendingError = quoteLoadState.pendingError;
          if (
            pendingError !== null &&
            !isQuoteOffline() &&
            pendingError.readSeq === quoteReadSeqRef.current &&
            !pinInFlightRef.current &&
            quoteEpochRef.current === pendingError.epochAtStart &&
            quoteWriteErrorEpochRef.current ===
              pendingError.writeErrorEpochAtStart
          ) {
            setPinError(pendingError.message);
            quoteLoadState.pendingError = null;
          }
          setLoadedProjectScope(targetScope);
          hasLoadedOnceRef.current = true;
          loadPlan(plan);
          return;
        }

        if (resolvedSpaceId !== null) {
          const cached = await readCachedDailyReviewPlan({
            spaceId: resolvedSpaceId,
            projectId: projectIdParam ?? null,
          }).catch(() => null);
          if (isStaleLoad()) {
            return;
          }
          if (cached !== null) {
            quoteLoadState.outcome = "offline";
            quoteLoadState.pendingError = null;
            updateOfflineMode(true);
            setLoadedProjectScope(targetScope);
            hasLoadedOnceRef.current = true;
            loadPlan(cached.plan);
            return;
          }
        }

        if (isStaleLoad()) {
          return;
        }
        quoteLoadState.outcome = "offline";
        quoteLoadState.pendingError = null;
        setLoadedProjectScope(null);
        const err = reviewRes.reason;
        setLoadError(
          err instanceof Error
            ? err.message
            : "Could not load your daily review session.",
        );
      } finally {
        if (
          cancelPendingQuoteOutcomeRef.current === resolveCancelledQuoteOutcome
        ) {
          cancelPendingQuoteOutcomeRef.current = null;
        }
        if (quoteLoadState.outcome === "pending") {
          resolveCancelledQuoteOutcome();
        }
        if (activeLoadSeqRef.current === seq) {
          activeLoadSeqRef.current = null;
          setLoading(false);
        }
      }
    },
    [
      applyPinnedQuote,
      dismissQuoteErrorToast,
      dismissQuoteToast,
      isQuoteOffline,
      refreshQueuedCounts,
      updateOfflineMode,
    ],
  );

  function reviewOrigin() {
    if (!spaceId || !scopedSession.plan) return null;
    return {
      page: "review" as const,
      ownerId,
      reflectDrafts: scopedSession.plan.reflect.flatMap(({ subject }) => {
        const draft =
          reflectDrafts[reviewItemKey({ kind: "reflect", subject })];
        return draft ? [{ subject, draft }] : [];
      }),
      spaceId,
      projectId: selectedProjectId,
      resume: {
        key: current?.key ?? "",
        seed: scopedSession.plan.seed,
        depth: scopedSession.plan.recall.length,
        completedCount: scopedSession.completedCount,
        completedKeys: scopedSession.completedKeys,
        skippedKeys: scopedSession.skippedKeys,
        modeFilter: scopedSession.modeFilter,
        revealed: scopedSession.revealed,
      },
    };
  }

  function refreshPractice() {
    resumeRef.current = reviewOrigin();
    setLoadedProjectScope(null);
    setPendingRefreshSignal((previous) => previous + 1);
    void loadDailySession(activeProjectId);
  }

  async function continueRecall() {
    const plan = scopedSession.plan;
    if (!plan || loading || hasPendingSubmission || !spaceId) return;
    if (!plan.nextRecallCursor) {
      await loadDailySession(activeProjectId);
      return;
    }
    const seq = ++loadSeqRef.current;
    activeLoadSeqRef.current = seq;
    const generation = getOfflineStoreGeneration();
    const stale = () =>
      !mountedRef.current ||
      seq !== loadSeqRef.current ||
      generation !== getOfflineStoreGeneration();
    setLoading(true);
    try {
      const queued = await listOfflineReviewEvents(spaceId);
      if (stale()) return;
      const prefix =
        recallRemainder(scopedSession).skipped +
        queued.filter(
          (entry) => entry.status === "queued" && entry.event.mode === "recall",
        ).length;
      const page = await extendRecallPlan(
        {
          ...plan,
          recall: [],
          nextRecallCursor: prefix ? undefined : plan.nextRecallCursor,
        },
        ownerId,
        stale,
        (current) => {
          if (current.recall.length < prefix)
            return prefix - current.recall.length;
          const visible = countRemainingByMode({
            ...scopedSession,
            plan: applyQueuedEventsToPlan(current, queued),
          });
          return TODAY_REVIEW_LIMITS.recallLimit - visible.recall;
        },
      );
      if (stale()) return;
      if (!page) {
        await loadDailySession(activeProjectId);
        return;
      }
      try {
        const scope = { spaceId, projectId: activeProjectId ?? null };
        const cached = await readCachedDailyReviewPlan(scope);
        if (stale()) return;
        const pending = cached?.plan.seed === page.seed ? cached.plan : page;
        const completed = new Set(scopedSession.completedKeys);
        await cacheDailyReviewPlan({
          ...scope,
          ownerId,
          expectedGeneration: generation,
          plan: {
            ...page,
            rediscover: pending.rediscover.filter(
              ({ subject }) =>
                !completed.has(reviewItemKey({ kind: "rediscover", subject })),
            ),
            reflect: pending.reflect.filter(
              ({ subject }) =>
                !completed.has(reviewItemKey({ kind: "reflect", subject })),
            ),
          },
        });
      } catch {
        if (stale()) return;
        toast.error("Could not save this batch for offline review.");
      }
      if (stale()) return;
      dispatch({
        type: "more",
        plan: applyQueuedEventsToPlan(page, queued),
        nowMs: Date.now(),
      });
    } catch (error) {
      if (!stale())
        toast.error(
          error instanceof Error ? error.message : "Could not load more cards.",
        );
    } finally {
      if (mountedRef.current && activeLoadSeqRef.current === seq) {
        activeLoadSeqRef.current = null;
        setLoading(false);
      }
    }
  }

  const flushDeferredScopeLoad = useCallback(() => {
    if (pendingSubmissionsRef.current > 0) {
      return;
    }
    const deferred = deferredScopeLoadRef.current;
    if (!deferred.pending) {
      return;
    }
    deferredScopeLoadRef.current = { pending: false };
    void loadDailySession(deferred.projectId);
  }, [loadDailySession]);

  const onAuthInvalidated = useEffectEvent(() => {
    loadSeqRef.current += 1;
    activeLoadSeqRef.current = null;
    deferredScopeLoadRef.current = { pending: false };
    draftOwnerScopeRef.current = null;
    resumeRef.current = null;
    savingReflectKeysRef.current.clear();
    pendingSubmissionsRef.current = 0;
    submittingRef.current = false;
    inFlightKeyRef.current = null;
    pinSeqRef.current += 1;
    quoteScopeEpochRef.current += 1;
    quoteEpochRef.current += 1;
    quoteReadSeqRef.current += 1;
    lastAppliedQuoteReadSeqRef.current = quoteReadSeqRef.current;
    quoteWriteErrorEpochRef.current += 1;
    pinInFlightRef.current = false;
    quoteRecheckSeqRef.current += 1;
    quoteRecheckInFlightRef.current = false;
    hasLoadedOnceRef.current = false;
    bufferedQuoteReadRef.current = null;
    lastQuoteWriteRef.current = null;
    lastAppliedQuoteObservedAtRef.current = undefined;
    cancelPendingQuoteOutcomeRef.current = null;
    resetMentions();
    setLoadedProjectScope(null);
    setLoading(false);
    setSpaceId(null);
    setOwnerId(null);
    setProjects([]);
    updateOfflineMode(false);
    setQueuedReviewCount(0);
    setQueuedNoteCount(0);
    setFailedReviewEvents([]);
    setSavingReflectKeys(new Set<string>());
    setReflectErrors({});
    setReflectDrafts({});
    setLoadError(null);
    dismissQuoteToast();
    applyPinnedQuote(null);
    setPinBusy(false);
    setPinError(null);
    setProjectMenuOpen(false);
    setSubmitting(false);
    dispatch({ type: "reset" });
  });

  useEffect(() => subscribeOfflineAuthInvalidation(onAuthInvalidated), []);

  useEffect(() => {
    void loadDailySession(activeProjectId);
  }, [activeProjectId, loadDailySession]);

  const handleFlushQueued = useCallback(async () => {
    if (spaceId === null || flushing || pendingSubmissionsRef.current > 0) {
      return;
    }
    const storeGeneration = getOfflineStoreGeneration();
    setFlushing(true);
    try {
      const client = createApiClient({ expectedOwnerId: ownerId });
      const result = await flushAllOfflineQueues({
        spaceId,
        pushSyncOps: (ops) => pushSyncOps(client, ops),
      });
      if (storeGeneration !== getOfflineStoreGeneration()) return;
      await refreshQueuedCounts(spaceId, storeGeneration);
      if (storeGeneration !== getOfflineStoreGeneration()) return;
      const totalFlushed =
        result.notes.flushedCount + result.reviews.flushedCount;
      const totalIssues =
        result.notes.conflictCount +
        result.notes.errorCount +
        result.reviews.conflictCount +
        result.reviews.errorCount;
      if (totalFlushed > 0) {
        toast.success(
          `Synced ${String(result.reviews.flushedCount)} review event${result.reviews.flushedCount === 1 ? "" : "s"} and ${String(result.notes.flushedCount)} Note draft${result.notes.flushedCount === 1 ? "" : "s"}.`,
        );
        await loadDailySession(activeProjectId);
      } else if (totalIssues > 0) {
        toast.error("Some queued offline review changes could not be synced.");
      }
    } catch (err) {
      if (
        (err instanceof ApiClientError && err.reason === "owner_changed") ||
        storeGeneration !== getOfflineStoreGeneration()
      ) {
        return;
      }
      toast.error(
        err instanceof Error
          ? err.message
          : "Could not sync queued offline review changes.",
      );
    } finally {
      setFlushing(false);
    }
  }, [
    activeProjectId,
    flushing,
    loadDailySession,
    ownerId,
    refreshQueuedCounts,
    spaceId,
  ]);

  const onWindowOnline = useEffectEvent(() => {
    void handleFlushQueued();
  });

  useEffect(() => {
    if (typeof window === "undefined" || spaceId === null) return;
    const listener = () => onWindowOnline();
    window.addEventListener("online", listener);
    return () => window.removeEventListener("online", listener);
  }, [spaceId]);

  const projectOptions = useMemo(() => {
    const items = [
      { value: ALL_PROJECTS_VALUE, label: "All active Projects" },
      ...projects.map((project) => ({
        value: project.id,
        label: project.learningPaused
          ? `${project.name} (Paused)`
          : project.name,
      })),
    ];
    if (
      activeProjectId !== undefined &&
      !items.some((item) => item.value === activeProjectId)
    ) {
      items.push({ value: activeProjectId, label: "Selected Project" });
    }
    return items;
  }, [activeProjectId, projects]);

  const submitSingleEvent = useCallback(
    async (
      itemKey: string,
      event: RediscoverReviewEventInput | RecallReviewEventInput,
      fallbackErrorMessage: string,
    ) => {
      if (submittingRef.current || inFlightKeyRef.current === itemKey) {
        return;
      }
      submittingRef.current = true;
      inFlightKeyRef.current = itemKey;
      const storeGeneration = getOfflineStoreGeneration();
      pendingSubmissionsRef.current += 1;
      loadSeqRef.current += 1;
      cancelPendingQuoteOutcomeRef.current?.();
      setSubmitting(true);
      try {
        const outcome = await recordReviewEventWithOfflineFallback({
          event,
          spaceId,
          ownerId,
          storeGeneration,
          onQueuedOffline: async (targetSpaceId, expectedGeneration) => {
            updateOfflineMode(true);
            await refreshQueuedCounts(targetSpaceId, expectedGeneration);
          },
        });
        if (
          outcome === "aborted" ||
          storeGeneration !== getOfflineStoreGeneration()
        ) {
          return;
        }
        dispatch({ type: "complete_current", key: itemKey, event });
      } catch (err) {
        if (
          err instanceof OfflineStoreStaleGenerationError ||
          (err instanceof ApiClientError && err.reason === "owner_changed") ||
          storeGeneration !== getOfflineStoreGeneration()
        ) {
          return;
        }
        toast.error(err instanceof Error ? err.message : fallbackErrorMessage);
      } finally {
        pendingSubmissionsRef.current = Math.max(
          0,
          pendingSubmissionsRef.current - 1,
        );
        submittingRef.current = false;
        inFlightKeyRef.current = null;
        setSubmitting(false);
        flushDeferredScopeLoad();
      }
    },
    [
      flushDeferredScopeLoad,
      ownerId,
      refreshQueuedCounts,
      spaceId,
      updateOfflineMode,
    ],
  );

  const handleRediscoverContinue = useCallback(async () => {
    if (current === null || current.kind !== "rediscover" || submitting) {
      return;
    }
    const durationMs = Math.max(
      0,
      Math.min(3_600_000, Date.now() - session.itemStartedAtMs),
    );
    await submitSingleEvent(
      current.key,
      {
        mode: "rediscover",
        clientEventId: createClientEventId(),
        subject: current.item.subject,
        reviewedAt: new Date().toISOString(),
        durationMs,
      },
      "Could not record Rediscover event.",
    );
  }, [current, session.itemStartedAtMs, submitSingleEvent, submitting]);

  const handleRecallRate = useCallback(
    async (rating: ReviewRating) => {
      if (
        current === null ||
        current.kind !== "recall" ||
        !session.revealed ||
        submitting
      ) {
        return;
      }
      const durationMs = Math.max(
        0,
        Math.min(3_600_000, Date.now() - session.itemStartedAtMs),
      );
      await submitSingleEvent(
        current.key,
        {
          mode: "recall",
          clientEventId: createClientEventId(),
          cardId: current.item.cardId,
          rating,
          reviewedAt: new Date().toISOString(),
          durationMs,
        },
        "Could not record Recall grade.",
      );
    },
    [
      current,
      session.itemStartedAtMs,
      session.revealed,
      submitSingleEvent,
      submitting,
    ],
  );

  const handleSkipCurrent = useCallback(() => {
    if (current === null || submittingRef.current) {
      return;
    }
    if (
      current.kind === "reflect" &&
      savingReflectKeysRef.current.has(current.key)
    ) {
      return;
    }
    dispatch({ type: "skip_current", key: current.key });
  }, [current]);

  const handleUndoSkip = useCallback(() => {
    if (session.lastSkippedKey === null) {
      return;
    }
    dispatch({
      type: "undo_skip",
      key: session.lastSkippedKey,
      skipToken: session.skipToken,
    });
  }, [session.lastSkippedKey, session.skipToken]);

  const clearReflectDraft = useCallback((itemKey: string) => {
    setReflectDrafts((prev) => {
      if (!(itemKey in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[itemKey];
      return next;
    });
  }, []);

  const setReflectError = useCallback(
    (itemKey: string, message: string | null) => {
      setReflectErrors((prev) => {
        if (message === null) {
          if (!(itemKey in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[itemKey];
          return next;
        }
        return { ...prev, [itemKey]: message };
      });
    },
    [],
  );

  const tryStartReflectSave = useCallback((itemKey: string): boolean => {
    if (savingReflectKeysRef.current.has(itemKey)) {
      return false;
    }
    savingReflectKeysRef.current.add(itemKey);
    pendingSubmissionsRef.current += 1;
    loadSeqRef.current += 1;
    cancelPendingQuoteOutcomeRef.current?.();
    setSavingReflectKeys(new Set(savingReflectKeysRef.current));
    return true;
  }, []);

  const finishReflectSave = useCallback(
    (itemKey: string) => {
      if (!savingReflectKeysRef.current.delete(itemKey)) {
        return;
      }
      pendingSubmissionsRef.current = Math.max(
        0,
        pendingSubmissionsRef.current - 1,
      );
      setSavingReflectKeys(new Set(savingReflectKeysRef.current));
      flushDeferredScopeLoad();
    },
    [flushDeferredScopeLoad],
  );

  const handleReflectSaved = useCallback(
    (itemKey: string, saved: SavedReflectNote) => {
      clearReflectDraft(itemKey);
      setReflectError(itemKey, null);
      if (saved.mode === "offline") {
        updateOfflineMode(true);
        if (spaceId !== null) {
          void refreshQueuedCounts(spaceId);
        }
        toast.success(
          "Reflection Note and Reflect event queued offline for sync.",
        );
      } else {
        if (saved.noteDetail !== undefined) {
          recordSlug(saved.noteDetail.note.slug);
        }
        toast.success(
          saved.reviewEventStatus === "skipped_subject_not_found"
            ? "Reflection saved as an Evergreen Note. The source item was deleted, so the Reflect event was skipped."
            : "Reflection saved as an Evergreen Note.",
        );
      }
      dispatch({
        type: "complete_current",
        key: itemKey,
        event: saved.event,
      });
    },
    [
      clearReflectDraft,
      recordSlug,
      refreshQueuedCounts,
      setReflectError,
      spaceId,
      updateOfflineMode,
    ],
  );

  const canContinueRediscover = current?.kind === "rediscover" && !submitting;
  const canRevealRecall =
    current?.kind === "recall" && !session.revealed && !submitting;
  const quoteOffline = offlineMode || browserOffline;
  const pinnedQuoteExpiresAt = pinnedQuote?.expiresAt ?? null;

  useEffect(() => {
    if (pinnedQuoteExpiresAt === null) {
      return;
    }
    const expiresMs = Date.parse(pinnedQuoteExpiresAt);
    if (!Number.isFinite(expiresMs)) {
      return;
    }
    let cancelled = false;
    const remainingMs = expiresMs - Date.now();
    const isSkewed = serverSkewExpiresAt === pinnedQuoteExpiresAt;
    const delayMs =
      remainingMs <= 0
        ? isSkewed
          ? QUOTE_SKEW_RECHECK_DELAY_MS
          : 0
        : Math.min(remainingMs, QUOTE_MIDNIGHT_MAX_STEP_MS);
    const timer = window.setTimeout(() => {
      if (expiresMs - Date.now() <= 0) {
        if (isSkewed) {
          void recheckTodayQuote().finally(() => {
            if (!cancelled && mountedRef.current) {
              setQuoteClockTick((prev) => prev + 1);
            }
          });
          return;
        }
        if (
          !pinInFlightRef.current &&
          pinnedQuoteRef.current?.expiresAt === pinnedQuoteExpiresAt
        ) {
          applyPinnedQuote(null);
        }
        void recheckTodayQuote();
        return;
      }
      setQuoteClockTick((prev) => prev + 1);
    }, delayMs);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    applyPinnedQuote,
    pinnedQuoteExpiresAt,
    quoteClockTick,
    recheckTodayQuote,
    serverSkewExpiresAt,
  ]);

  useEffect(() => {
    const syncOnResume = () => {
      if (
        !pinInFlightRef.current &&
        pinnedQuoteRef.current !== null &&
        !isPinnedQuoteLocallyActive(pinnedQuoteRef.current)
      ) {
        applyPinnedQuote(null);
      }
      void recheckTodayQuote();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        syncOnResume();
      }
    };
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        syncOnResume();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("focus", syncOnResume);
    window.addEventListener("pageshow", handlePageShow);
    window.addEventListener("online", syncOnResume);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("focus", syncOnResume);
      window.removeEventListener("pageshow", handlePageShow);
      window.removeEventListener("online", syncOnResume);
    };
  }, [applyPinnedQuote, isPinnedQuoteLocallyActive, recheckTodayQuote]);

  const activePinnedQuote =
    pinnedQuote !== null &&
    (!isTodayQuoteExpired(pinnedQuote, Date.now()) ||
      serverSkewExpiresAt === pinnedQuote.expiresAt)
      ? pinnedQuote
      : null;
  const currentQuotePinned =
    current !== null &&
    activePinnedQuote !== null &&
    isSameLearningSubject(activePinnedQuote.subject, current.item.subject);
  const canToggleQuotePin = current !== null && !quoteOffline && !pinBusy;

  const handleToggleQuotePin = useCallback(async () => {
    if (current === null || isQuoteOffline() || pinInFlightRef.current) {
      return;
    }
    const targetSubject = current.item.subject;
    const currentPinned = isPinnedQuoteLocallyActive(pinnedQuote)
      ? pinnedQuote
      : null;
    const wasPinned =
      currentPinned !== null &&
      isSameLearningSubject(currentPinned.subject, targetSubject);
    const reqSeq = ++pinSeqRef.current;
    const scopeEpochAtStart = quoteScopeEpochRef.current;
    const expectedOwnerId = ownerId;
    const expectedScope = draftOwnerScopeRef.current;
    const storeGeneration = getOfflineStoreGeneration();
    const isBufferedQuoteEligible = (
      candidate: typeof bufferedQuoteReadRef.current,
    ): candidate is NonNullable<typeof bufferedQuoteReadRef.current> => {
      if (
        candidate === null ||
        candidate.storeGeneration !== storeGeneration ||
        candidate.scopeEpoch !== scopeEpochAtStart
      ) {
        return false;
      }
      const cmp = compareQuoteObservedAt(
        candidate.observedAt,
        lastAppliedQuoteObservedAtRef.current,
      );
      return (
        cmp !== -1 &&
        (cmp === 1 || candidate.readSeq >= lastAppliedQuoteReadSeqRef.current)
      );
    };
    pinInFlightRef.current = true;
    const consumeBufferedQuoteRead = () => {
      const value = bufferedQuoteReadRef.current;
      bufferedQuoteReadRef.current = null;
      return value;
    };
    consumeBufferedQuoteRead();
    dismissQuoteToast();
    setPinBusy(true);
    setPinError(null);

    try {
      const client = createApiClient({ expectedOwnerId });
      if (wasPinned) {
        const clearResult = await clearTodayQuote(client, {
          expectedSubject: targetSubject,
          expectedPinnedDate: currentPinned.pinnedDate,
        });
        if (
          !mountedRef.current ||
          reqSeq !== pinSeqRef.current ||
          scopeEpochAtStart !== quoteScopeEpochRef.current ||
          storeGeneration !== getOfflineStoreGeneration() ||
          (expectedScope !== null &&
            draftOwnerScopeRef.current !== expectedScope)
        ) {
          return;
        }
        if (!clearResult.cleared) {
          const reloadStartedAtMs = Date.now();
          const refreshed = await fetchTodayQuote(client);
          if (
            !mountedRef.current ||
            reqSeq !== pinSeqRef.current ||
            scopeEpochAtStart !== quoteScopeEpochRef.current ||
            storeGeneration !== getOfflineStoreGeneration() ||
            (expectedScope !== null &&
              draftOwnerScopeRef.current !== expectedScope)
          ) {
            return;
          }
          const buffered = consumeBufferedQuoteRead();
          const nextEpoch = ++quoteEpochRef.current;
          const write: LastReviewQuoteWrite =
            refreshed.quote === null
              ? {
                  kind: "clear",
                  epoch: nextEpoch,
                  clearedTarget: currentPinned,
                  observedAt: refreshed.observedAt,
                }
              : {
                  kind: "pin",
                  epoch: nextEpoch,
                  quote: refreshed.quote,
                  startedAtMs: reloadStartedAtMs,
                  observedAt: refreshed.observedAt,
                };
          const bufferedWins =
            isBufferedQuoteEligible(buffered) &&
            isQuoteReadNewerThanWrite(
              buffered.quote,
              buffered.observedAt,
              write,
            );
          const finalQuote = bufferedWins ? buffered.quote : refreshed.quote;
          const finalStartedAtMs = bufferedWins
            ? buffered.startedAtMs
            : reloadStartedAtMs;
          const finalObservedAt = bufferedWins
            ? buffered.observedAt
            : refreshed.observedAt;
          if (bufferedWins) {
            lastAppliedQuoteReadSeqRef.current = Math.max(
              lastAppliedQuoteReadSeqRef.current,
              buffered.readSeq,
            );
            lastQuoteWriteRef.current = {
              kind: "pin",
              epoch: nextEpoch,
              quote: buffered.quote,
              startedAtMs: buffered.startedAtMs,
              observedAt: buffered.observedAt,
            };
          } else {
            lastQuoteWriteRef.current = write;
          }
          if (
            finalObservedAt !== undefined &&
            compareQuoteObservedAt(
              finalObservedAt,
              lastAppliedQuoteObservedAtRef.current,
            ) !== -1
          ) {
            lastAppliedQuoteObservedAtRef.current = finalObservedAt;
          }
          const appliedQuote = applyPinnedQuote(finalQuote, finalStartedAtMs);
          if (appliedQuote === null) {
            showQuoteToast("success", "Cleared Quote of the Day.");
          } else {
            showQuoteToast(
              "info",
              "Quote of the Day changed. Updated to the latest pin.",
            );
          }
          return;
        }
        const buffered = consumeBufferedQuoteRead();
        const nextEpoch = ++quoteEpochRef.current;
        const write: LastReviewQuoteWrite = {
          kind: "clear",
          epoch: nextEpoch,
          clearedTarget: currentPinned,
          observedAt: clearResult.observedAt,
        };
        const bufferedWins =
          isBufferedQuoteEligible(buffered) &&
          isQuoteReadNewerThanWrite(buffered.quote, buffered.observedAt, write);
        const finalObservedAt = bufferedWins
          ? buffered.observedAt
          : clearResult.observedAt;
        if (
          finalObservedAt !== undefined &&
          compareQuoteObservedAt(
            finalObservedAt,
            lastAppliedQuoteObservedAtRef.current,
          ) !== -1
        ) {
          lastAppliedQuoteObservedAtRef.current = finalObservedAt;
        }
        if (bufferedWins) {
          lastAppliedQuoteReadSeqRef.current = Math.max(
            lastAppliedQuoteReadSeqRef.current,
            buffered.readSeq,
          );
          lastQuoteWriteRef.current = {
            kind: "pin",
            epoch: nextEpoch,
            quote: buffered.quote,
            startedAtMs: buffered.startedAtMs,
            observedAt: buffered.observedAt,
          };
          const appliedQuote = applyPinnedQuote(
            buffered.quote,
            buffered.startedAtMs,
          );
          if (appliedQuote === null) {
            showQuoteToast("success", "Cleared Quote of the Day.");
          } else {
            showQuoteToast(
              "info",
              "Quote of the Day changed. Updated to the latest pin.",
            );
          }
        } else {
          lastQuoteWriteRef.current = write;
          applyPinnedQuote(null);
          showQuoteToast("success", "Cleared Quote of the Day.");
        }
        return;
      }
      const pinStartedAtMs = Date.now();
      const pinResult = await pinTodayQuote(client, targetSubject);
      if (
        !mountedRef.current ||
        reqSeq !== pinSeqRef.current ||
        scopeEpochAtStart !== quoteScopeEpochRef.current ||
        storeGeneration !== getOfflineStoreGeneration() ||
        (expectedScope !== null && draftOwnerScopeRef.current !== expectedScope)
      ) {
        return;
      }
      const buffered = consumeBufferedQuoteRead();
      const nextEpoch = ++quoteEpochRef.current;
      const write: LastReviewQuoteWrite = {
        kind: "pin",
        epoch: nextEpoch,
        quote: pinResult.quote,
        startedAtMs: pinStartedAtMs,
        observedAt: pinResult.observedAt,
      };
      const bufferedWins =
        isBufferedQuoteEligible(buffered) &&
        isQuoteReadNewerThanWrite(buffered.quote, buffered.observedAt, write);
      const finalQuote = bufferedWins ? buffered.quote : pinResult.quote;
      const finalStartedAtMs = bufferedWins
        ? buffered.startedAtMs
        : pinStartedAtMs;
      const finalObservedAt = bufferedWins
        ? buffered.observedAt
        : pinResult.observedAt;
      if (bufferedWins) {
        lastAppliedQuoteReadSeqRef.current = Math.max(
          lastAppliedQuoteReadSeqRef.current,
          buffered.readSeq,
        );
      }
      if (
        finalObservedAt !== undefined &&
        compareQuoteObservedAt(
          finalObservedAt,
          lastAppliedQuoteObservedAtRef.current,
        ) !== -1
      ) {
        lastAppliedQuoteObservedAtRef.current = finalObservedAt;
      }
      const appliedQuote = applyPinnedQuote(finalQuote, finalStartedAtMs);
      lastQuoteWriteRef.current = {
        kind: "pin",
        epoch: nextEpoch,
        quote: appliedQuote,
        startedAtMs: finalStartedAtMs,
        observedAt: finalObservedAt,
      };
      const pinnedTargetWon =
        appliedQuote !== null &&
        isSameLearningSubject(appliedQuote.subject, targetSubject) &&
        (!bufferedWins ||
          isSameActiveReviewQuote(pinResult.quote, appliedQuote));
      if (pinnedTargetWon) {
        showQuoteToast("success", "Pinned as Quote of the Day.");
      } else if (appliedQuote === null) {
        if (
          !bufferedWins &&
          finalQuote !== null &&
          isSameLearningSubject(finalQuote.subject, targetSubject) &&
          isTodayQuoteExpired(finalQuote, Date.now())
        ) {
          showQuoteToast(
            "info",
            "Quote of the Day expired at midnight. Pin again for today.",
          );
        } else {
          showQuoteToast("info", "Quote of the Day changed.");
        }
      } else {
        showQuoteToast(
          "info",
          "Quote of the Day changed. Updated to the latest pin.",
        );
      }
    } catch (err) {
      if (
        !mountedRef.current ||
        reqSeq !== pinSeqRef.current ||
        scopeEpochAtStart !== quoteScopeEpochRef.current ||
        storeGeneration !== getOfflineStoreGeneration() ||
        (expectedScope !== null && draftOwnerScopeRef.current !== expectedScope)
      ) {
        return;
      }
      quoteWriteErrorEpochRef.current += 1;
      const buffered = consumeBufferedQuoteRead();
      const lastWrite = lastQuoteWriteRef.current;
      if (
        isBufferedQuoteEligible(buffered) &&
        (buffered.epochAtStart === quoteEpochRef.current ||
          (lastWrite !== null &&
            isQuoteReadNewerThanWrite(
              buffered.quote,
              buffered.observedAt,
              lastWrite,
            )))
      ) {
        if (buffered.observedAt !== undefined) {
          lastAppliedQuoteObservedAtRef.current = buffered.observedAt;
        }
        applyPinnedQuote(buffered.quote, buffered.startedAtMs);
      }
      const message =
        err instanceof Error
          ? err.message
          : wasPinned
            ? "Could not clear Quote of the Day."
            : "Could not pin Quote of the Day.";
      if (!isQuoteOffline()) {
        setPinError(message);
      }
      showQuoteToast("error", message);
    } finally {
      if (reqSeq === pinSeqRef.current) {
        pinInFlightRef.current = false;
        setPinBusy(false);
      }
    }
  }, [
    applyPinnedQuote,
    current,
    dismissQuoteToast,
    isPinnedQuoteLocallyActive,
    isQuoteOffline,
    ownerId,
    pinnedQuote,
    showQuoteToast,
  ]);

  const canRateRecall =
    current?.kind === "recall" && session.revealed && !submitting;
  const canSkipCurrent =
    current !== null &&
    !submitting &&
    !(current.kind === "reflect" && savingReflectKeys.has(current.key));

  useHotkeys(REVIEW_HOTKEYS, {
    continueSpace: canContinueRediscover
      ? () => void handleRediscoverContinue()
      : false,
    continueEnter: canContinueRediscover
      ? () => void handleRediscoverContinue()
      : false,
    revealSpace: canRevealRecall
      ? () => dispatch({ type: "reveal_recall" })
      : false,
    revealEnter: canRevealRecall
      ? () => dispatch({ type: "reveal_recall" })
      : false,
    rate1: canRateRecall ? () => void handleRecallRate(1) : false,
    rate2: canRateRecall ? () => void handleRecallRate(2) : false,
    rate3: canRateRecall ? () => void handleRecallRate(3) : false,
    rate4: canRateRecall ? () => void handleRecallRate(4) : false,
    skip: canSkipCurrent ? handleSkipCurrent : false,
    pinQuote:
      canToggleQuotePin && !projectMenuOpen
        ? () => {
            if (!isPopupOrDialogOpenOrFocused()) {
              void handleToggleQuotePin();
            }
          }
        : false,
  });

  const restoreAfterRemoval = useRestoreReaderRow(
    saved?.origin.page === "review" &&
      saved.origin.ownerId === ownerId &&
      saved.origin.spaceId === spaceId &&
      saved.origin.projectId === selectedProjectId &&
      saved.origin.resume.seed === session.plan?.seed &&
      !saved.origin.resume.practice
      ? saved
      : null,
    scopeMatches && session.plan !== null,
  );
  function changeCurrentSubject() {
    restoreAfterRemoval();
    refreshPractice();
  }
  return (
    <div
      className="flex flex-col gap-6"
      onClickCapture={(event) => {
        if (!current || submitting) return;
        const origin = reviewOrigin();
        if (origin) capture(event, origin);
      }}
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Daily Review
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Only Recall grades change due dates. Skip a question to keep it due.
          </p>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <Field className="w-56">
            <FieldLabel>Project scope</FieldLabel>
            <Select
              disabled={hasPendingSubmission}
              items={projectOptions}
              value={selectedProjectId}
              onOpenChange={setProjectMenuOpen}
              onValueChange={handleProjectSelectChange}
            >
              <SelectTrigger aria-label="Project scope">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {projectOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          <PausedSubjects
            disabled={hasPendingSubmission || browserOffline || offlineMode}
            onChanged={refreshPractice}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-keyshortcuts={helpShortcut.ariaKeyshortcuts}
            onClick={() => {
              if (openShellShortcutHelp !== null) {
                openShellShortcutHelp();
              } else {
                setFallbackHelpOpen(true);
              }
            }}
          >
            <Keyboard className="size-3.5" aria-hidden="true" />
            <span>Shortcuts</span>
            <kbd
              aria-hidden="true"
              className="ml-1 rounded-sm border-0 bg-gray-alpha-100 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
            >
              ?
            </kbd>
          </Button>

          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loading || hasPendingSubmission}
            onClick={() => {
              setPendingRefreshSignal((prev) => prev + 1);
              void loadDailySession(activeProjectId);
            }}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            <span>{loading ? "Loading..." : "Refresh"}</span>
          </Button>
        </div>
      </div>

      <PendingOfflineReviewBanner
        offlineMode={offlineMode}
        queuedReviews={queuedReviewCount}
        queuedNotes={queuedNoteCount}
        failedReviews={failedReviewEvents}
        flushing={flushing || hasPendingSubmission}
        onSync={() => void handleFlushQueued()}
        onDismissFailed={() => void handleDismissFailedReviews()}
      />

      <PendingAgentGrades
        offlineMode={offlineMode}
        ownerId={ownerId}
        refreshSignal={pendingRefreshSignal}
        onResolved={() => void loadDailySession(activeProjectId)}
      />

      {scopedSession.plan?.projectPaused === true ? (
        <Card>
          <CardContent className="flex items-start gap-2.5 pt-4 text-sm">
            <PauseCircle
              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
            <div>
              <p className="font-medium text-foreground">
                This Project is paused from global Daily Review
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Items in this Project stay skipped in Space-wide review, while
                direct Project review remains available here.
              </p>
            </div>
          </CardContent>
        </Card>
      ) : null}

      <Tabs
        value={session.modeFilter}
        onValueChange={(next) => {
          if (isReviewModeFilter(next)) {
            dispatch({ type: "set_mode", mode: next });
          }
        }}
      >
        <TabsList
          aria-label="Review modes"
          className="h-auto max-w-full flex-wrap"
        >
          <TabsTab value="all">
            <span>All</span>
            <Badge variant="default">{allDue}</Badge>
          </TabsTab>
          <TabsTab value="rediscover">
            <span>Rediscover</span>
            <Badge variant="evergreen">{counts.rediscover}</Badge>
          </TabsTab>
          <TabsTab value="recall">
            <span>Recall</span>
            <Badge variant="primary">{recallDue}</Badge>
          </TabsTab>
          <TabsTab value="reflect">
            <span>Reflect</span>
            <Badge variant="default">{counts.reflect}</Badge>
          </TabsTab>
        </TabsList>

        {REVIEW_MODES.map((mode) => (
          <TabsPanel
            key={mode}
            value={mode}
            className="mt-6 flex flex-col gap-4"
          >
            <SkipUndoBanner
              lastSkippedKey={scopedSession.lastSkippedKey}
              onUndo={handleUndoSkip}
            />
            {!quoteOffline && pinError !== null ? (
              <p
                role="alert"
                className="mx-auto w-full max-w-2xl text-xs text-destructive"
              >
                {pinError}
              </p>
            ) : null}
            <ReviewPanelBody
              session={scopedSession}
              current={current}
              loading={effectiveLoading}
              loadError={loadError}
              activeRemaining={activeRemaining}
              submitting={submitting}
              spaceId={spaceId}
              ownerId={ownerId}
              linkTargets={linkTargets}
              existingSlugs={existingSlugs}
              reflectDrafts={reflectDrafts}
              savingReflectKeys={savingReflectKeys}
              reflectErrors={reflectErrors}
              quotePinned={currentQuotePinned}
              quotePinBusy={pinBusy}
              quotePinDisabled={quoteOffline}
              onToggleQuotePin={() => void handleToggleQuotePin()}
              onRetryLoad={() => void loadDailySession(activeProjectId)}
              onPracticeChanged={changeCurrentSubject}
              scope={selectedProjectId}
              offline={offlineMode || browserOffline}
              onMore={() => void continueRecall()}
              onSkipped={() => dispatch({ type: "revisit", nowMs: Date.now() })}
              onAll={() => dispatch({ type: "set_mode", mode: "all" })}
              onContinueRediscover={() => void handleRediscoverContinue()}
              onRevealRecall={() => dispatch({ type: "reveal_recall" })}
              onRateRecall={(rating) => void handleRecallRate(rating)}
              onSkipCurrent={handleSkipCurrent}
              onTryStartReflectSave={tryStartReflectSave}
              onFinishReflectSave={finishReflectSave}
              onReflectErrorChange={setReflectError}
              onReflectDraftChange={(key, draft) =>
                setReflectDrafts((prev) => ({ ...prev, [key]: draft }))
              }
              onReflectSaved={handleReflectSaved}
            />
            {current &&
              mode === session.modeFilter &&
              !browserOffline &&
              !offlineMode && (
                <ReviewSubjectActions
                  key={current.key}
                  subject={current.item.subject}
                  disabled={hasPendingSubmission || effectiveLoading || pinBusy}
                  onChanged={changeCurrentSubject}
                />
              )}
          </TabsPanel>
        ))}
      </Tabs>

      {openShellShortcutHelp === null ? (
        <ShortcutHelpDialog
          open={fallbackHelpOpen}
          onOpenChange={setFallbackHelpOpen}
          enableHotkey={false}
        />
      ) : null}
    </div>
  );
}

export default function DailyReviewPage() {
  return (
    <Suspense fallback={<ReviewSessionSkeleton />}>
      <DailyReviewWorkspace />
    </Suspense>
  );
}
