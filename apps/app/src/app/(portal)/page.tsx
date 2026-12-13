"use client";

import type {
  BillingStatus,
  CaptureEventSummary,
  ReviewEventInput,
  TodayDocument,
  TodayHighlight,
  TodayProject,
  TodayQuote,
  WeeklyLoopMetrics,
} from "@almetia/schemas";
import {
  Badge,
  Button,
  buttonVariants,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  MarkdownContent,
  PassageContent,
  Progress,
  ProgressIndicator,
  ProgressTrack,
  Skeleton,
  toast,
} from "@almetia/ui";
import {
  ArrowRight,
  BookOpen,
  Clock,
  FolderKanban,
  Highlighter,
  Inbox,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import Link from "next/link";
import {
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { buildDocumentReaderHref } from "@/components/document-list-card";
import { useResolvedMarkdownMedia } from "@/lib/use-resolved-media";
import { OnboardingChecklist } from "@/components/onboarding/onboarding-checklist";
import { PortalErrorCard } from "@/components/portal-error-card";
import { LapsedSpaceBanner } from "@/components/settings/billing-card";
import { QuoteOfTheDayCard } from "@/components/today/quote-of-the-day-card";
import {
  clearTodayQuote,
  createApiClient,
  fetchBillingStatus,
  fetchTodayQuote,
  fetchTodaySummary,
  fetchWeeklyLoopMetrics,
  updateSpaceSettings,
} from "@/lib/api";
import {
  getOfflineStoreGeneration,
  listOfflineReviewEvents,
  recoverAuthorizedOfflineSpaceId,
  subscribeOfflineStoreClear,
} from "@/lib/offline-store";
import {
  formatCount,
  formatProvenanceLabel,
  formatSourceLabel,
  provenanceBadgeVariant,
} from "@/lib/portal-m2";
import { normalizeTodayView, type TodayViewModel } from "@/lib/today-view";

type TodayLoadState =
  | { readonly kind: "loading" }
  | {
      readonly kind: "ready";
      readonly data: TodayViewModel;
      readonly offlineQueueUnavailable: boolean;
    }
  | { readonly kind: "error"; readonly message: string };

function TodayLoadingSkeleton() {
  return (
    <div
      className="flex flex-col gap-6"
      aria-busy="true"
      aria-label="Loading Today"
    >
      <Card>
        <CardContent className="flex flex-col gap-3 pt-5">
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-4 w-72 max-w-full" />
          <div className="flex gap-2">
            <Skeleton className="h-6 w-20" />
            <Skeleton className="h-6 w-24" />
            <Skeleton className="h-6 w-20" />
          </div>
        </CardContent>
      </Card>
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardContent className="flex flex-col gap-3 pt-5">
            <Skeleton className="h-5 w-32" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </CardContent>
        </Card>
        <Card>
          <CardContent className="flex flex-col gap-3 pt-5">
            <Skeleton className="h-5 w-40" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function DueReviewSection({
  review,
  headingRef,
}: {
  readonly review: TodayViewModel["review"];
  readonly headingRef?: RefObject<HTMLHeadingElement | null>;
}) {
  return (
    <section
      aria-labelledby="today-review-heading"
      className="flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2
            id="today-review-heading"
            ref={headingRef}
            tabIndex={-1}
            className="text-base font-semibold tracking-tight text-foreground focus:outline-none focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring"
          >
            Due for Review
          </h2>
          <Badge variant={review.dueTotal > 0 ? "evergreen" : "default"}>
            {review.dueTotal} due
          </Badge>
        </div>
        <Link
          href="/review"
          className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
        >
          <span>Open Review</span>
          <ArrowRight className="size-3.5" aria-hidden="true" />
        </Link>
      </div>

      {review.dueTotal === 0 ? (
        <Card>
          <CardContent className="flex flex-wrap items-center justify-between gap-4 pt-5">
            <div>
              <p className="text-sm font-medium text-foreground">
                All caught up on Review
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Enrol Highlights or Evergreen Notes from Reader, Highlights, or
                a Project to build your daily Rediscover, Recall, and Reflect
                session.
              </p>
            </div>
            <Link
              href="/inbox"
              className={buttonVariants({ variant: "outline", size: "sm" })}
            >
              <Inbox className="size-3.5" aria-hidden="true" />
              <span>Triage Inbox</span>
            </Link>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle level={3} className="flex items-center gap-2 text-sm">
                <Sparkles
                  className="size-4 text-evergreen"
                  aria-hidden="true"
                />
                <span>
                  {formatCount(
                    review.dueTotal,
                    "item ready for review",
                    "items ready for review",
                  )}
                </span>
              </CardTitle>
              <Link
                href="/review"
                className={buttonVariants({ variant: "evergreen", size: "sm" })}
              >
                Start Review
              </Link>
            </div>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center gap-2">
            <Badge variant={review.recall > 0 ? "evergreen" : "outline"}>
              {review.recall} Recall
            </Badge>
            <Badge variant={review.rediscover > 0 ? "primary" : "outline"}>
              {review.rediscover} Rediscover
            </Badge>
            <Badge variant={review.reflect > 0 ? "primary" : "outline"}>
              {review.reflect} Reflect
            </Badge>
            {review.totalDueRecall > review.recall ? (
              <span className="text-xs text-muted-foreground">
                {review.totalDueRecall} total Recall cards due
              </span>
            ) : null}
          </CardContent>
        </Card>
      )}
    </section>
  );
}

function InboxPreviewSection({
  count,
  items,
}: {
  readonly count: number;
  readonly items: readonly TodayDocument[];
}) {
  return (
    <section
      aria-labelledby="today-inbox-heading"
      className="flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2
            id="today-inbox-heading"
            className="text-base font-semibold tracking-tight text-foreground"
          >
            Inbox
          </h2>
          <Badge variant={count > 0 ? "primary" : "default"}>{count}</Badge>
        </div>
        <Link
          href="/inbox"
          className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
        >
          <span>Open Inbox</span>
          <ArrowRight className="size-3.5" aria-hidden="true" />
        </Link>
      </div>

      {items.length === 0 ? (
        <EmptyState
          title="Inbox is clear"
          description="Save a link, subscribe to a feed, or import reads to start triaging."
          action={
            <Link
              href="/inbox"
              className={buttonVariants({ variant: "outline", size: "sm" })}
            >
              <Inbox className="size-3.5" aria-hidden="true" />
              <span>Save Link</span>
            </Link>
          }
        />
      ) : (
        <ul className="flex flex-col gap-2.5">
          {items.map((doc) => (
            <li key={doc.id}>
              <Card>
                <CardContent className="flex items-center justify-between gap-3 pt-4">
                  <div className="min-w-0 flex-1">
                    <Link
                      href={buildDocumentReaderHref(doc.id, "/")}
                      className="block truncate text-sm font-medium text-foreground hover:underline"
                    >
                      {doc.title}
                    </Link>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      {doc.author ?? doc.kind}
                    </p>
                  </div>
                  <Badge variant="outline">{doc.kind}</Badge>
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function ContinueReadingSection({
  items,
}: {
  readonly items: readonly TodayDocument[];
}) {
  return (
    <section
      aria-labelledby="today-continue-heading"
      className="flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2
          id="today-continue-heading"
          className="text-base font-semibold tracking-tight text-foreground"
        >
          Continue Reading
        </h2>
        <Link
          href="/library"
          className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
        >
          <span>Open Library</span>
          <ArrowRight className="size-3.5" aria-hidden="true" />
        </Link>
      </div>

      {items.length === 0 ? (
        <EmptyState
          title="Nothing in progress"
          description="Open any Document from Inbox or Library and your reading progress appears here."
          action={
            <Link
              href="/library"
              className={buttonVariants({ variant: "outline", size: "sm" })}
            >
              <BookOpen className="size-3.5" aria-hidden="true" />
              <span>Browse Library</span>
            </Link>
          }
        />
      ) : (
        <ul className="flex flex-col gap-2.5">
          {items.map((doc) => {
            const percent = Math.round(doc.readingProgress * 100);
            return (
              <li key={doc.id}>
                <Card>
                  <CardContent className="flex flex-col gap-2 pt-4">
                    <div className="flex items-center justify-between gap-2">
                      <Link
                        href={buildDocumentReaderHref(doc.id, "/")}
                        className="truncate text-sm font-medium text-foreground hover:underline"
                      >
                        {doc.title}
                      </Link>
                      <span className="shrink-0 text-xs font-medium text-muted-foreground">
                        {percent}%
                      </span>
                    </div>
                    <Progress
                      value={percent}
                      max={100}
                      aria-label={`Reading progress for ${doc.title}`}
                    >
                      <ProgressTrack>
                        <ProgressIndicator />
                      </ProgressTrack>
                    </Progress>
                  </CardContent>
                </Card>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function RecentHighlightsSection({
  items,
}: {
  readonly items: readonly TodayHighlight[];
}) {
  const resolveMediaUrl = useResolvedMarkdownMedia(
    items.map((item) => item.note),
  );
  return (
    <section
      aria-labelledby="today-highlights-heading"
      className="flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2
          id="today-highlights-heading"
          className="text-base font-semibold tracking-tight text-foreground"
        >
          Recent Highlights
        </h2>
        <Link
          href="/highlights"
          className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
        >
          <span>All Highlights</span>
          <ArrowRight className="size-3.5" aria-hidden="true" />
        </Link>
      </div>

      {items.length === 0 ? (
        <EmptyState
          title="No Highlights yet"
          description="Save a Standalone Highlight or highlight passages while reading Documents."
          action={
            <Link
              href="/highlights"
              className={buttonVariants({ variant: "outline", size: "sm" })}
            >
              <Highlighter className="size-3.5" aria-hidden="true" />
              <span>Capture Highlight</span>
            </Link>
          }
        />
      ) : (
        <ul className="flex flex-col gap-3">
          {items.map((item) => (
            <li key={item.id}>
              <Card>
                <CardContent className="flex flex-col gap-2.5 pt-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {item.documentId !== null ? (
                        <Badge variant="outline">Document</Badge>
                      ) : (
                        <Badge variant="primary">Standalone</Badge>
                      )}
                      {item.provenance !== null ? (
                        <Badge
                          variant={provenanceBadgeVariant(item.provenance)}
                        >
                          {formatProvenanceLabel(item.provenance)}
                        </Badge>
                      ) : null}
                    </div>
                    {item.documentId !== null ? (
                      <Link
                        href={buildDocumentReaderHref(item.documentId, "/")}
                        className="inline-flex max-w-60 items-center gap-1 text-xs font-medium text-accent hover:underline"
                      >
                        <BookOpen
                          className="size-3.5 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="truncate">
                          {item.sourceTitle ?? "Open Document"}
                        </span>
                      </Link>
                    ) : item.sourceTitle || item.attributedTo ? (
                      <span className="truncate text-xs text-muted-foreground">
                        {item.sourceTitle ?? item.attributedTo}
                      </span>
                    ) : null}
                  </div>

                  <blockquote className="rounded-material-small bg-highlight px-3 py-2 text-sm leading-relaxed text-highlight-foreground">
                    <p className="line-clamp-3 break-words">
                      <PassageContent text={item.text} />
                    </p>
                  </blockquote>

                  {item.note ? (
                    <MarkdownContent
                      content={item.note}
                      variant="compact"
                      resolveMediaUrl={resolveMediaUrl}
                      className="line-clamp-2 text-xs text-muted-foreground"
                    />
                  ) : null}
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function ActiveProjectsSection({
  items,
}: {
  readonly items: readonly TodayProject[];
}) {
  const resolveMediaUrl = useResolvedMarkdownMedia(
    items.map((project) => project.descriptionMarkdown),
  );
  return (
    <section
      aria-labelledby="today-projects-heading"
      className="flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2
          id="today-projects-heading"
          className="text-base font-semibold tracking-tight text-foreground"
        >
          Active Projects
        </h2>
        <Link
          href="/projects"
          className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
        >
          <span>All Projects</span>
          <ArrowRight className="size-3.5" aria-hidden="true" />
        </Link>
      </div>

      {items.length === 0 ? (
        <EmptyState
          title="No active Projects"
          description="Group Documents, Highlights, and Evergreen Notes into a focused Project workspace."
          action={
            <Link
              href="/projects"
              className={buttonVariants({ variant: "outline", size: "sm" })}
            >
              <FolderKanban className="size-3.5" aria-hidden="true" />
              <span>Create Project</span>
            </Link>
          }
        />
      ) : (
        <ul className="flex flex-col gap-3">
          {items.map((project) => (
            <li key={project.id}>
              <Card>
                <CardContent className="flex flex-col gap-2.5 pt-4">
                  <div className="flex items-start justify-between gap-2">
                    <Link
                      href={`/projects/${project.id}`}
                      className="inline-flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground hover:underline"
                    >
                      <FolderKanban
                        className="size-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className="truncate">{project.name}</span>
                    </Link>
                    <Badge variant="evergreen">active</Badge>
                  </div>
                  {project.descriptionMarkdown.trim().length > 0 ? (
                    <MarkdownContent
                      content={project.descriptionMarkdown}
                      variant="compact"
                      resolveMediaUrl={resolveMediaUrl}
                      className="line-clamp-2 text-xs text-muted-foreground"
                    />
                  ) : null}
                  <div className="flex flex-wrap gap-1.5">
                    <Badge variant="outline">
                      {formatCount(
                        project.documentCount,
                        "Document",
                        "Documents",
                      )}
                    </Badge>
                    <Badge variant="outline">
                      {formatCount(
                        project.highlightCount,
                        "Highlight",
                        "Highlights",
                      )}
                    </Badge>
                    <Badge variant="outline">
                      {formatCount(project.noteCount, "Note", "Notes")}
                    </Badge>
                  </div>
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function RecentCapturesSection({
  items,
}: {
  readonly items: readonly CaptureEventSummary[];
}) {
  if (items.length === 0) {
    return null;
  }
  return (
    <section
      aria-labelledby="today-captures-heading"
      className="flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2
          id="today-captures-heading"
          className="text-base font-semibold tracking-tight text-foreground"
        >
          Recent Captures
        </h2>
        <Link
          href="/import"
          className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
        >
          <span>Import Sources</span>
          <ArrowRight className="size-3.5" aria-hidden="true" />
        </Link>
      </div>
      <ul className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((capture) => (
          <li key={capture.id}>
            <Card>
              <CardContent className="flex items-center justify-between gap-2 pt-4">
                <div className="flex min-w-0 items-center gap-2">
                  <Clock
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <span className="truncate text-xs font-medium text-foreground">
                    {formatSourceLabel(capture.provider)}
                  </span>
                </div>
                <Badge
                  variant={
                    capture.state === "failed"
                      ? "destructive"
                      : capture.state === "completed"
                        ? "evergreen"
                        : "outline"
                  }
                >
                  {capture.state}
                </Badge>
              </CardContent>
            </Card>
          </li>
        ))}
      </ul>
    </section>
  );
}

async function readQueuedOfflineReviewEvents(): Promise<{
  readonly events: readonly ReviewEventInput[];
  readonly offlineQueueUnavailable: boolean;
}> {
  const generation = getOfflineStoreGeneration();
  try {
    const spaceId = await recoverAuthorizedOfflineSpaceId();
    if (spaceId === null || generation !== getOfflineStoreGeneration()) {
      return { events: [], offlineQueueUnavailable: false };
    }
    const queued = await listOfflineReviewEvents(spaceId);
    if (generation !== getOfflineStoreGeneration()) {
      return { events: [], offlineQueueUnavailable: false };
    }
    return {
      events: queued
        .filter((entry) => entry.status === "queued")
        .map((entry) => entry.event),
      offlineQueueUnavailable: false,
    };
  } catch {
    return { events: [], offlineQueueUnavailable: true };
  }
}

export default function TodayPage() {
  const [summaryState, setSummaryState] = useState<TodayLoadState>({
    kind: "loading",
  });
  const [billingStatus, setBillingStatus] = useState<BillingStatus | null>(
    null,
  );
  const [weeklyMetrics, setWeeklyMetrics] = useState<WeeklyLoopMetrics | null>(
    null,
  );

  const mountedRef = useRef(true);
  const summarySeqRef = useRef(0);
  const onboardingSeqRef = useRef(0);
  const offlineQueueReadDepthRef = useRef(0);
  const reviewHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const clearingQuoteRef = useRef(false);
  const quoteClearEpochRef = useRef(0);
  const lastQuoteOverrideRef = useRef<{
    readonly epoch: number;
    readonly quote: TodayQuote | null;
  } | null>(null);
  const lastClearErrorEpochRef = useRef(0);
  const pendingClearFocusRef = useRef(false);
  const [clearingQuote, setClearingQuote] = useState(false);
  const [quoteClearError, setQuoteClearError] = useState<string | null>(null);
  const [quoteStatusMessage, setQuoteStatusMessage] = useState<string | null>(
    null,
  );

  const loadOnboarding = useCallback(async () => {
    const seq = ++onboardingSeqRef.current;
    const client = createApiClient();
    const [billingRes, metricsRes] = await Promise.allSettled([
      fetchBillingStatus(client),
      fetchWeeklyLoopMetrics(client, { windowDays: 7 }),
    ]);
    if (mountedRef.current && seq === onboardingSeqRef.current) {
      setBillingStatus(
        billingRes.status === "fulfilled" ? billingRes.value : null,
      );
      setWeeklyMetrics(
        metricsRes.status === "fulfilled" ? metricsRes.value : null,
      );
    }
  }, []);

  const loadToday = useCallback(
    async (options?: { readonly includeOfflineQueue?: boolean }) => {
      const seq = ++summarySeqRef.current;
      const clearEpochAtStart = quoteClearEpochRef.current;
      const includeOfflineQueue = options?.includeOfflineQueue ?? true;
      setSummaryState({ kind: "loading" });
      try {
        const client = createApiClient();
        const readOfflineQueue = async () => {
          if (!includeOfflineQueue) {
            return { events: [], offlineQueueUnavailable: false };
          }
          offlineQueueReadDepthRef.current += 1;
          try {
            return await readQueuedOfflineReviewEvents();
          } finally {
            offlineQueueReadDepthRef.current -= 1;
          }
        };
        const [summary, offlineQueue] = await Promise.all([
          fetchTodaySummary(client),
          readOfflineQueue(),
        ]);
        if (mountedRef.current && seq === summarySeqRef.current) {
          const normalized = normalizeTodayView(summary, offlineQueue.events);
          const quoteOverride = lastQuoteOverrideRef.current;
          const overriddenSinceStart =
            quoteOverride !== null && quoteOverride.epoch > clearEpochAtStart;
          const clearErroredSinceStart =
            lastClearErrorEpochRef.current > clearEpochAtStart;
          const nextData = overriddenSinceStart
            ? { ...normalized, quoteOfTheDay: quoteOverride.quote }
            : normalized;
          if (!clearErroredSinceStart) {
            setQuoteClearError(null);
          }
          if (!overriddenSinceStart) {
            setQuoteStatusMessage(null);
          }
          setSummaryState({
            kind: "ready",
            data: nextData,
            offlineQueueUnavailable: offlineQueue.offlineQueueUnavailable,
          });
        }
      } catch (err) {
        if (mountedRef.current && seq === summarySeqRef.current) {
          pendingClearFocusRef.current = false;
          setSummaryState({
            kind: "error",
            message:
              err instanceof Error ? err.message : "Could not load Today.",
          });
        }
      }
    },
    [],
  );

  const handleDismissOnboarding = useCallback(async () => {
    const client = createApiClient();
    const res = await updateSpaceSettings(client, {
      onboardingDismissed: true,
    });
    if (mountedRef.current) {
      setWeeklyMetrics((prev) =>
        prev === null
          ? null
          : {
              ...prev,
              onboarding: {
                ...prev.onboarding,
                dismissed: res.settings.onboardingDismissed,
                dismissedAt: res.settings.onboardingDismissedAt,
              },
            },
      );
    }
  }, []);

  const handleClearQuote = useCallback(async (targetQuote: TodayQuote) => {
    if (clearingQuoteRef.current) {
      return;
    }
    clearingQuoteRef.current = true;
    quoteClearEpochRef.current += 1;
    setClearingQuote(true);
    setQuoteClearError(null);
    setQuoteStatusMessage(null);
    try {
      const client = createApiClient();
      const result = await clearTodayQuote(client, {
        expectedSubject: targetQuote.subject,
        expectedPinnedDate: targetQuote.pinnedDate,
      });
      if (!mountedRef.current) {
        return;
      }
      if (!result.cleared) {
        const refreshed = await fetchTodayQuote(client);
        if (!mountedRef.current) {
          return;
        }
        const overrideEpoch = ++quoteClearEpochRef.current;
        lastQuoteOverrideRef.current = {
          epoch: overrideEpoch,
          quote: refreshed.quote,
        };
        setSummaryState((prev) =>
          prev.kind === "ready"
            ? {
                ...prev,
                data: { ...prev.data, quoteOfTheDay: refreshed.quote },
              }
            : prev,
        );
        if (refreshed.quote === null) {
          pendingClearFocusRef.current = true;
          setQuoteStatusMessage("Quote of the Day cleared.");
          toast.success("Quote of the Day cleared.");
          queueMicrotask(() => {
            if (
              mountedRef.current &&
              pendingClearFocusRef.current &&
              reviewHeadingRef.current !== null
            ) {
              pendingClearFocusRef.current = false;
              reviewHeadingRef.current.focus();
            }
          });
        } else {
          pendingClearFocusRef.current = false;
          setQuoteStatusMessage(
            "Quote of the Day changed. Showing the latest pin.",
          );
          toast.info("Quote of the Day changed. Showing the latest pin.");
        }
        return;
      }
      const succeededEpoch = ++quoteClearEpochRef.current;
      lastQuoteOverrideRef.current = {
        epoch: succeededEpoch,
        quote: null,
      };
      pendingClearFocusRef.current = true;
      setSummaryState((prev) =>
        prev.kind === "ready"
          ? {
              ...prev,
              data: { ...prev.data, quoteOfTheDay: null },
            }
          : prev,
      );
      setQuoteStatusMessage("Quote of the Day cleared.");
      toast.success("Quote of the Day cleared.");
      queueMicrotask(() => {
        if (
          mountedRef.current &&
          pendingClearFocusRef.current &&
          reviewHeadingRef.current !== null
        ) {
          pendingClearFocusRef.current = false;
          reviewHeadingRef.current.focus();
        }
      });
    } catch (err) {
      if (!mountedRef.current) {
        return;
      }
      const message =
        err instanceof Error
          ? err.message
          : "Could not clear Quote of the Day.";
      lastClearErrorEpochRef.current = ++quoteClearEpochRef.current;
      setQuoteClearError(message);
      toast.error(message);
    } finally {
      clearingQuoteRef.current = false;
      if (mountedRef.current) {
        setClearingQuote(false);
      }
    }
  }, []);

  const refreshAll = useCallback(() => {
    void Promise.allSettled([loadOnboarding(), loadToday()]);
  }, [loadOnboarding, loadToday]);

  useEffect(() => {
    mountedRef.current = true;
    refreshAll();
    return () => {
      mountedRef.current = false;
    };
  }, [refreshAll]);

  useEffect(() => {
    if (
      summaryState.kind === "ready" &&
      pendingClearFocusRef.current &&
      reviewHeadingRef.current !== null
    ) {
      pendingClearFocusRef.current = false;
      reviewHeadingRef.current.focus();
    }
  }, [summaryState.kind]);

  useEffect(() => {
    return subscribeOfflineStoreClear(() => {
      if (offlineQueueReadDepthRef.current > 0) {
        return;
      }
      void loadToday({ includeOfflineQueue: false });
    });
  }, [loadToday]);

  useEffect(() => {
    const handleOnline = () => {
      void loadToday();
    };
    window.addEventListener("online", handleOnline);
    return () => window.removeEventListener("online", handleOnline);
  }, [loadToday]);

  const inboxCount =
    summaryState.kind === "ready" ? summaryState.data.inboxCount : null;

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Today
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Your daily review queue, Inbox, reading in progress, and active
            Projects.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            href="/inbox"
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            <Inbox className="size-3.5" aria-hidden="true" />
            <span>
              {inboxCount !== null && inboxCount > 0
                ? `Inbox (${inboxCount})`
                : "Inbox"}
            </span>
          </Link>
          <Link
            href="/highlights"
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            <Highlighter className="size-3.5" aria-hidden="true" />
            <span>Save Highlight</span>
          </Link>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={summaryState.kind === "loading"}
            onClick={refreshAll}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            <span>Refresh</span>
          </Button>
        </div>
      </header>

      {billingStatus?.entitlement === "lapsed" ? <LapsedSpaceBanner /> : null}

      {billingStatus !== null &&
      billingStatus.entitlement === "active" &&
      weeklyMetrics !== null &&
      !weeklyMetrics.onboarding.dismissed ? (
        <OnboardingChecklist
          billing={billingStatus}
          metrics={weeklyMetrics}
          onDismiss={handleDismissOnboarding}
        />
      ) : null}

      {summaryState.kind === "loading" ? (
        <TodayLoadingSkeleton />
      ) : summaryState.kind === "error" ? (
        <PortalErrorCard
          title="Could not load Today"
          message={summaryState.message}
          retryLabel="Retry Today"
          onRetry={() => void loadToday()}
        />
      ) : (
        <>
          {summaryState.offlineQueueUnavailable ? (
            <p role="status" className="text-xs text-muted-foreground">
              Offline review queue could not be read. Review counts reflect
              synced server state.
            </p>
          ) : null}

          {quoteStatusMessage !== null ? (
            <p role="status" className="sr-only">
              {quoteStatusMessage}
            </p>
          ) : null}

          {summaryState.data.quoteOfTheDay !== null ? (
            <QuoteOfTheDayCard
              quote={summaryState.data.quoteOfTheDay}
              clearing={clearingQuote}
              errorMessage={quoteClearError}
              onClear={() => {
                if (summaryState.data.quoteOfTheDay !== null) {
                  void handleClearQuote(summaryState.data.quoteOfTheDay);
                }
              }}
            />
          ) : null}

          <DueReviewSection
            review={summaryState.data.review}
            headingRef={reviewHeadingRef}
          />

          <div className="grid gap-6 lg:grid-cols-2">
            <InboxPreviewSection
              count={summaryState.data.inboxCount}
              items={summaryState.data.inboxItems}
            />
            <ContinueReadingSection items={summaryState.data.continueReading} />
          </div>

          <div className="grid gap-6 lg:grid-cols-2">
            <RecentHighlightsSection
              items={summaryState.data.recentHighlights}
            />
            <ActiveProjectsSection items={summaryState.data.projects} />
          </div>

          <RecentCapturesSection items={summaryState.data.recentCaptures} />
        </>
      )}
    </div>
  );
}
