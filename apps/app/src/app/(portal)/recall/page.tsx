"use client";

import type {
  RecallReviewEventInput,
  RediscoverReviewEventInput,
  ReviewRating,
} from "@almetia/schemas";
import {
  Badge,
  Button,
  Card,
  CardContent,
  EmptyState,
  Field,
  FieldLabel,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tabs,
  TabsList,
  TabsTab,
  toast,
} from "@almetia/ui";
import { CloudOff, PauseCircle, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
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
  advanceReviewSession,
  applyQueuedEventsToPlan,
  countRemainingByMode,
  createInitialReviewSessionState,
  type ReviewModeFilter,
  selectCurrentReviewItem,
} from "@/components/review/review-session";
import {
  ApiClientError,
  assertReviewEventAccepted,
  createApiClient,
  createClientEventId,
  type DailyReviewPlan,
  fetchSpaceMe,
  fetchTriageQueue,
  getDailyReview,
  isOfflineNetworkFailure,
  listHighlights,
  listNotes,
  listProjects,
  type ProjectSummary,
  pushSyncOps,
  recordReviewEvents,
} from "@/lib/api";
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

const INTERACTIVE_SHORTCUT_TARGET_SELECTOR = [
  "input",
  "textarea",
  "select",
  "button",
  "a[href]",
  "summary",
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[contenteditable="plaintext-only"]',
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="switch"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="option"]',
  '[role="menuitem"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="textbox"]',
  '[role="slider"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
].join(", ");

function isInteractiveOrEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  if (target instanceof HTMLElement && target.isContentEditable) {
    return true;
  }
  return target.closest(INTERACTIVE_SHORTCUT_TARGET_SELECTOR) !== null;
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

function DailyReviewWorkspace() {
  const searchParams = useSearchParams();
  const initialProjectParam = searchParams.get("projectId");
  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    initialProjectParam !== null && initialProjectParam.length > 0
      ? initialProjectParam
      : ALL_PROJECTS_VALUE,
  );
  const [spaceId, setSpaceId] = useState<string | null>(null);
  const [ownerId, setOwnerId] = useState<string | null>(null);
  const [projects, setProjects] = useState<readonly ProjectSummary[]>([]);
  const [linkTargets, setLinkTargets] = useState<readonly NoteMentionTarget[]>(
    [],
  );
  const [existingSlugs, setExistingSlugs] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const [offlineMode, setOfflineMode] = useState(false);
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
  const [session, dispatch] = useReducer(advanceReviewSession, undefined, () =>
    createInitialReviewSessionState(),
  );
  const loadSeqRef = useRef(0);
  const draftOwnerScopeRef = useRef<string | null>(null);
  const savingReflectKeysRef = useRef<Set<string>>(new Set<string>());
  const pendingSubmissionsRef = useRef(0);
  const hasPendingSubmission = submitting || savingReflectKeys.size > 0;

  const activeProjectId =
    selectedProjectId === ALL_PROJECTS_VALUE ? undefined : selectedProjectId;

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

  const loadDailySession = useCallback(
    async (projectIdParam?: string) => {
      if (pendingSubmissionsRef.current > 0) {
        return;
      }
      const seq = ++loadSeqRef.current;
      const storeGeneration = getOfflineStoreGeneration();
      const isStaleLoad = () =>
        seq !== loadSeqRef.current ||
        storeGeneration !== getOfflineStoreGeneration() ||
        pendingSubmissionsRef.current > 0;
      setLoading(true);
      setLoadError(null);
      try {
        const client = createApiClient();
        const [
          spaceRes,
          reviewRes,
          projectsRes,
          highlightsRes,
          notesRes,
          docsRes,
        ] = await Promise.allSettled([
          fetchSpaceMe(client),
          getDailyReview(client, {
            ...(projectIdParam !== undefined
              ? { projectId: projectIdParam }
              : {}),
            recallLimit: 10,
            rediscoverLimit: 5,
            reflectLimit: 3,
          }),
          listProjects(client, { status: "active", limit: 100 }),
          listHighlights(client, { limit: 100 }),
          listNotes(client, { limit: 100 }),
          fetchTriageQueue(client, { limit: 100 }),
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
            return;
          }
          const ensured = await ensureOfflineSpace(
            resolvedSpaceId,
            resolvedOwnerId,
            { expectedGeneration: storeGeneration },
          ).catch(() => undefined);
          if (ensured?.aborted === true || isStaleLoad()) {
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
        }
        draftOwnerScopeRef.current = nextDraftOwnerScope;
        setSpaceId(resolvedSpaceId);
        setOwnerId(resolvedOwnerId);

        if (projectsRes.status === "fulfilled") {
          setProjects(projectsRes.value.projects);
        }

        const targets: NoteMentionTarget[] = [];
        const slugs = new Set<string>();
        if (highlightsRes.status === "fulfilled") {
          for (const hl of highlightsRes.value.highlights) {
            const snippet =
              hl.text.length > 64 ? `${hl.text.slice(0, 61)}...` : hl.text;
            targets.push({
              toType: "highlight",
              toId: hl.id,
              label: snippet,
              subtitle: hl.attributedWork ?? "Highlight",
            });
          }
        }
        if (docsRes.status === "fulfilled") {
          for (const doc of docsRes.value.documents) {
            targets.push({
              toType: "document",
              toId: doc.id,
              label: doc.title,
              subtitle: doc.author ?? doc.readingStatus,
            });
          }
        }
        if (notesRes.status === "fulfilled") {
          for (const note of notesRes.value.notes) {
            slugs.add(note.slug);
            targets.push({
              toType: "note",
              toId: note.id,
              label: note.title,
              subtitle: `/${note.slug}`,
            });
          }
        }
        if (targets.length > 0) {
          setLinkTargets(targets);
        }
        if (slugs.size > 0) {
          setExistingSlugs(slugs);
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

        if (reviewRes.status === "fulfilled") {
          if (resolvedSpaceId !== null) {
            await cacheDailyReviewPlan({
              spaceId: resolvedSpaceId,
              ownerId: resolvedOwnerId,
              projectId: projectIdParam ?? null,
              plan: reviewRes.value,
              expectedGeneration: storeGeneration,
            }).catch(() => undefined);
            if (isStaleLoad()) {
              return;
            }
          }
          setOfflineMode(false);
          dispatch({
            type: "load",
            plan: applyQueuedEventsToPlan(reviewRes.value, queuedEvents),
          });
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
            setOfflineMode(true);
            if (targets.length === 0) {
              setLinkTargets(deriveMentionTargetsFromPlan(cached.plan));
            }
            dispatch({
              type: "load",
              plan: applyQueuedEventsToPlan(cached.plan, queuedEvents),
            });
            return;
          }
        }

        if (isStaleLoad()) {
          return;
        }
        const err = reviewRes.reason;
        setLoadError(
          err instanceof Error
            ? err.message
            : "Could not load your daily review session.",
        );
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [refreshQueuedCounts],
  );

  const onAuthInvalidated = useEffectEvent(() => {
    loadSeqRef.current += 1;
    draftOwnerScopeRef.current = null;
    savingReflectKeysRef.current.clear();
    pendingSubmissionsRef.current = 0;
    setSpaceId(null);
    setOwnerId(null);
    setProjects([]);
    setLinkTargets([]);
    setExistingSlugs(new Set<string>());
    setOfflineMode(false);
    setQueuedReviewCount(0);
    setQueuedNoteCount(0);
    setFailedReviewEvents([]);
    setSavingReflectKeys(new Set<string>());
    setReflectErrors({});
    setReflectDrafts({});
    setLoadError(null);
    setLoading(false);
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

  const current = selectCurrentReviewItem(session);
  const counts = countRemainingByMode(session);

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

  const handleRediscoverContinue = useCallback(async () => {
    if (current === null || current.kind !== "rediscover" || submitting) return;
    const storeGeneration = getOfflineStoreGeneration();
    pendingSubmissionsRef.current += 1;
    loadSeqRef.current += 1;
    setLoading(false);
    setSubmitting(true);
    const durationMs = Math.max(
      0,
      Math.min(3_600_000, Date.now() - session.itemStartedAtMs),
    );
    const event: RediscoverReviewEventInput = {
      mode: "rediscover",
      clientEventId: createClientEventId(),
      subject: current.item.subject,
      reviewedAt: new Date().toISOString(),
      durationMs,
    };
    try {
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        if (spaceId === null) {
          throw new Error("Active Space is not loaded yet.");
        }
        await enqueueOfflineReviewEvent({
          spaceId,
          event,
          expectedGeneration: storeGeneration,
        });
        if (storeGeneration !== getOfflineStoreGeneration()) return;
        setOfflineMode(true);
        await refreshQueuedCounts(spaceId, storeGeneration);
      } else {
        try {
          const client = createApiClient({ expectedOwnerId: ownerId });
          const response = await recordReviewEvents(client, [event]);
          if (storeGeneration !== getOfflineStoreGeneration()) return;
          assertReviewEventAccepted(response, event.clientEventId);
          if (spaceId !== null) {
            await pruneCachedDailyReviewPlans({
              spaceId,
              events: [event],
              expectedGeneration: storeGeneration,
            }).catch(() => undefined);
          }
        } catch (err) {
          if (
            (err instanceof ApiClientError && err.reason === "owner_changed") ||
            storeGeneration !== getOfflineStoreGeneration()
          ) {
            return;
          }
          if (isOfflineNetworkFailure(err) && spaceId !== null) {
            await enqueueOfflineReviewEvent({
              spaceId,
              event,
              expectedGeneration: storeGeneration,
            });
            if (storeGeneration !== getOfflineStoreGeneration()) return;
            setOfflineMode(true);
            await refreshQueuedCounts(spaceId, storeGeneration);
          } else {
            throw err;
          }
        }
      }
      if (storeGeneration !== getOfflineStoreGeneration()) return;
      dispatch({ type: "complete_current", key: current.key, event });
    } catch (err) {
      if (
        err instanceof OfflineStoreStaleGenerationError ||
        (err instanceof ApiClientError && err.reason === "owner_changed") ||
        storeGeneration !== getOfflineStoreGeneration()
      ) {
        return;
      }
      toast.error(
        err instanceof Error
          ? err.message
          : "Could not record Rediscover event.",
      );
    } finally {
      pendingSubmissionsRef.current = Math.max(
        0,
        pendingSubmissionsRef.current - 1,
      );
      setSubmitting(false);
    }
  }, [
    current,
    ownerId,
    refreshQueuedCounts,
    session.itemStartedAtMs,
    spaceId,
    submitting,
  ]);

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
      const storeGeneration = getOfflineStoreGeneration();
      pendingSubmissionsRef.current += 1;
      loadSeqRef.current += 1;
      setLoading(false);
      setSubmitting(true);
      const durationMs = Math.max(
        0,
        Math.min(3_600_000, Date.now() - session.itemStartedAtMs),
      );
      const event: RecallReviewEventInput = {
        mode: "recall",
        clientEventId: createClientEventId(),
        cardId: current.item.cardId,
        rating,
        reviewedAt: new Date().toISOString(),
        durationMs,
      };
      try {
        if (typeof navigator !== "undefined" && navigator.onLine === false) {
          if (spaceId === null) {
            throw new Error("Active Space is not loaded yet.");
          }
          await enqueueOfflineReviewEvent({
            spaceId,
            event,
            expectedGeneration: storeGeneration,
          });
          if (storeGeneration !== getOfflineStoreGeneration()) return;
          setOfflineMode(true);
          await refreshQueuedCounts(spaceId, storeGeneration);
        } else {
          try {
            const client = createApiClient({ expectedOwnerId: ownerId });
            const response = await recordReviewEvents(client, [event]);
            if (storeGeneration !== getOfflineStoreGeneration()) return;
            assertReviewEventAccepted(response, event.clientEventId);
            if (spaceId !== null) {
              await pruneCachedDailyReviewPlans({
                spaceId,
                events: [event],
                expectedGeneration: storeGeneration,
              }).catch(() => undefined);
            }
          } catch (err) {
            if (
              (err instanceof ApiClientError &&
                err.reason === "owner_changed") ||
              storeGeneration !== getOfflineStoreGeneration()
            ) {
              return;
            }
            if (isOfflineNetworkFailure(err) && spaceId !== null) {
              await enqueueOfflineReviewEvent({
                spaceId,
                event,
                expectedGeneration: storeGeneration,
              });
              if (storeGeneration !== getOfflineStoreGeneration()) return;
              setOfflineMode(true);
              await refreshQueuedCounts(spaceId, storeGeneration);
            } else {
              throw err;
            }
          }
        }
        if (storeGeneration !== getOfflineStoreGeneration()) return;
        dispatch({ type: "complete_current", key: current.key, event });
      } catch (err) {
        if (
          err instanceof OfflineStoreStaleGenerationError ||
          (err instanceof ApiClientError && err.reason === "owner_changed") ||
          storeGeneration !== getOfflineStoreGeneration()
        ) {
          return;
        }
        toast.error(
          err instanceof Error ? err.message : "Could not record Recall grade.",
        );
      } finally {
        pendingSubmissionsRef.current = Math.max(
          0,
          pendingSubmissionsRef.current - 1,
        );
        setSubmitting(false);
      }
    },
    [
      current,
      ownerId,
      refreshQueuedCounts,
      session.itemStartedAtMs,
      session.revealed,
      spaceId,
      submitting,
    ],
  );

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
    setLoading(false);
    setSavingReflectKeys(new Set(savingReflectKeysRef.current));
    return true;
  }, []);

  const finishReflectSave = useCallback((itemKey: string) => {
    if (!savingReflectKeysRef.current.delete(itemKey)) {
      return;
    }
    pendingSubmissionsRef.current = Math.max(
      0,
      pendingSubmissionsRef.current - 1,
    );
    setSavingReflectKeys(new Set(savingReflectKeysRef.current));
  }, []);

  const handleReflectSaved = useCallback(
    (itemKey: string, saved: SavedReflectNote) => {
      clearReflectDraft(itemKey);
      setReflectError(itemKey, null);
      if (saved.mode === "offline") {
        setOfflineMode(true);
        if (spaceId !== null) {
          void refreshQueuedCounts(spaceId);
        }
        toast.success(
          "Reflection Note and Reflect event queued offline for sync.",
        );
      } else {
        if (saved.noteDetail !== undefined) {
          const createdSlug = saved.noteDetail.note.slug;
          setExistingSlugs((prev) => new Set([...prev, createdSlug]));
        }
        toast.success("Reflection saved as an Evergreen Note.");
      }
      dispatch({
        type: "complete_current",
        key: itemKey,
        event: saved.event,
      });
    },
    [clearReflectDraft, refreshQueuedCounts, setReflectError, spaceId],
  );

  const onShortcutKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      isInteractiveOrEditableTarget(event.target) ||
      current === null ||
      submitting
    ) {
      return;
    }
    if (current.kind === "rediscover") {
      if (event.key === " " || event.key === "Enter") {
        event.preventDefault();
        void handleRediscoverContinue();
      }
      return;
    }
    if (current.kind === "recall") {
      if (!session.revealed) {
        if (event.key === " " || event.key === "Enter") {
          event.preventDefault();
          dispatch({ type: "reveal_recall" });
        }
        return;
      }
      if (
        event.key === "1" ||
        event.key === "2" ||
        event.key === "3" ||
        event.key === "4"
      ) {
        event.preventDefault();
        const ratingMap: Record<string, ReviewRating> = {
          "1": 1,
          "2": 2,
          "3": 3,
          "4": 4,
        };
        const rating = ratingMap[event.key];
        if (rating !== undefined) {
          void handleRecallRate(rating);
        }
      }
    }
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const listener = (event: KeyboardEvent) => onShortcutKeyDown(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Daily Review
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Five-minute Rediscover, Recall, and Reflect session across your
            enrolled Highlights and Evergreen Notes.
          </p>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <Field className="w-56">
            <FieldLabel>Project scope</FieldLabel>
            <Select
              disabled={hasPendingSubmission}
              items={projectOptions}
              value={selectedProjectId}
              onValueChange={(next) => {
                if (typeof next === "string" && next.length > 0) {
                  setSelectedProjectId(next);
                }
              }}
            >
              <SelectTrigger>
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

      {session.plan?.projectPaused === true ? (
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
            <Badge variant="default">{counts.all}</Badge>
          </TabsTab>
          <TabsTab value="rediscover">
            <span>Rediscover</span>
            <Badge variant="evergreen">{counts.rediscover}</Badge>
          </TabsTab>
          <TabsTab value="recall">
            <span>Recall</span>
            <Badge variant="primary">{counts.recall}</Badge>
          </TabsTab>
          <TabsTab value="reflect">
            <span>Reflect</span>
            <Badge variant="default">{counts.reflect}</Badge>
          </TabsTab>
        </TabsList>
      </Tabs>

      {loadError !== null && current === null ? (
        <EmptyState
          title="Could not load Daily Review"
          description={loadError}
          action={
            <Button
              type="button"
              variant="outline"
              onClick={() => void loadDailySession(activeProjectId)}
            >
              Retry
            </Button>
          }
        />
      ) : current === null ? (
        <EmptyState
          title={
            session.completedCount > 0
              ? `Session complete · ${String(session.completedCount)} reviewed`
              : "All caught up for today"
          }
          description="Enrol Highlights or Evergreen Notes from Reader, Highlights, or a Project to build tomorrow's Rediscover, Recall, and Reflect deck."
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void loadDailySession(activeProjectId)}
              >
                Check Again
              </Button>
              <Link
                href="/highlights"
                className="text-sm font-medium text-accent hover:underline"
              >
                Browse Highlights
              </Link>
            </div>
          }
        />
      ) : current.kind === "rediscover" ? (
        <RediscoverCard
          key={current.key}
          item={current.item}
          remaining={counts.all}
          submitting={submitting}
          onContinue={() => void handleRediscoverContinue()}
          onSkip={() => dispatch({ type: "skip_current", key: current.key })}
        />
      ) : current.kind === "recall" ? (
        <RecallCard
          key={current.key}
          card={current.item}
          remaining={counts.all}
          revealed={session.revealed}
          submitting={submitting}
          onReveal={() => dispatch({ type: "reveal_recall" })}
          onRate={(rating) => void handleRecallRate(rating)}
          onSkip={() => dispatch({ type: "skip_current", key: current.key })}
        />
      ) : (
        <ReflectCard
          key={current.key}
          spaceId={spaceId}
          ownerId={ownerId}
          item={current.item}
          remaining={counts.all}
          linkTargets={linkTargets}
          existingSlugs={existingSlugs}
          startedAtMs={session.itemStartedAtMs}
          initialDraft={reflectDrafts[current.key]}
          saving={savingReflectKeys.has(current.key)}
          externalErrorMessage={reflectErrors[current.key] ?? null}
          onTryStartSave={() => tryStartReflectSave(current.key)}
          onFinishSave={() => finishReflectSave(current.key)}
          onErrorChange={(message) => setReflectError(current.key, message)}
          onDraftChange={(draft) => {
            const key = current.key;
            setReflectDrafts((prev) => ({ ...prev, [key]: draft }));
          }}
          onSaved={(saved) => handleReflectSaved(current.key, saved)}
          onSkip={() => {
            if (savingReflectKeysRef.current.has(current.key)) {
              return;
            }
            clearReflectDraft(current.key);
            setReflectError(current.key, null);
            dispatch({ type: "skip_current", key: current.key });
          }}
        />
      )}
    </div>
  );
}

export default function DailyRecallPage() {
  return (
    <Suspense
      fallback={
        <p className="text-sm text-muted-foreground">Loading Daily Review...</p>
      }
    >
      <DailyReviewWorkspace />
    </Suspense>
  );
}
