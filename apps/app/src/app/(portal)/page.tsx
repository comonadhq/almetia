"use client";

import {
  type BillingStatus,
  type CaptureEventSummary,
  compareQuoteObservedAt,
  isSameLearningSubject,
  isTodayQuoteExpired,
  type ReviewEventInput,
  type TodayDocument,
  type TodayHighlight,
  type TodayProject,
  type TodayQuote,
  type WeeklyLoopMetrics,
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
import {
  useReaderReturn,
  useRestoreReaderRow,
} from "@/components/reader/reader-return";
import { passageHref } from "@/lib/passage";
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
              href="/inbox?save=link"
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
                      data-reader-row={`inbox:${doc.id}`}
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
                        data-reader-row={`continue:${doc.id}`}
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
              href="/highlights?save=passage"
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
                        data-reader-row={`source:${item.id}`}
                        href={passageHref(item, "/")}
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
                    <Link
                      data-reader-row={`highlight:${item.id}`}
                      href={passageHref(item, "/")}
                      className="block hover:underline underline-offset-4 focus-visible:ring-2"
                    >
                      <p className="line-clamp-3 break-words">
                        <PassageContent text={item.text} />
                      </p>
                    </Link>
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

function CaptureSource({ capture }: { readonly capture: CaptureEventSummary }) {
  const label = formatSourceLabel(capture.provider);
  const { resultNoteId, resultDocumentId, resultHighlightId } = capture;
  const href = resultHighlightId
    ? passageHref({ id: resultHighlightId, documentId: resultDocumentId }, "/")
    : resultNoteId
      ? (`/notes/${resultNoteId}` as const)
      : resultDocumentId
        ? buildDocumentReaderHref(resultDocumentId, "/")
        : null;
  return capture.state === "completed" && href ? (
    <Link
      href={href}
      data-reader-row={`capture:${capture.id}`}
      className="text-accent hover:underline focus-visible:ring-2"
    >
      {label}
    </Link>
  ) : (
    label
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
                    <CaptureSource capture={capture} />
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

const QUOTE_MIDNIGHT_MAX_STEP_MS = 60_000;
const QUOTE_SKEW_RECHECK_DELAY_MS = 5_000;

type TodayQuoteFocusTarget =
  | { readonly kind: "clear" }
  | { readonly kind: "source" }
  | {
      readonly kind: "content-link";
      readonly href: string | null;
      readonly index: number;
    };

type PendingQuoteRefreshFocus =
  | {
      readonly kind: "restore-quote";
      readonly target: TodayQuoteFocusTarget;
    }
  | { readonly kind: "review-heading" };

function readQuoteFocusTarget(): TodayQuoteFocusTarget | null {
  if (typeof document === "undefined") {
    return null;
  }
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) {
    return null;
  }
  const quoteSection = active.closest(
    '[aria-labelledby="today-quote-heading"]',
  );
  if (quoteSection === null) {
    return null;
  }
  if (active.getAttribute("data-quote-action") === "source") {
    return { kind: "source" };
  }
  if (active.getAttribute("data-quote-action") === "clear") {
    return { kind: "clear" };
  }
  const anchor = active.closest("a");
  if (anchor instanceof HTMLAnchorElement && quoteSection.contains(anchor)) {
    const contentLinks = Array.from(
      quoteSection.querySelectorAll<HTMLAnchorElement>(
        'a:not([data-quote-action="source"])',
      ),
    );
    const index = contentLinks.indexOf(anchor);
    if (index >= 0) {
      return {
        kind: "content-link",
        href: anchor.getAttribute("href"),
        index,
      };
    }
  }
  return { kind: "clear" };
}

function findQuoteFocusTargetElement(
  target: TodayQuoteFocusTarget,
): HTMLElement | null {
  if (typeof document === "undefined") {
    return null;
  }
  const quoteSection = document.querySelector<HTMLElement>(
    '[aria-labelledby="today-quote-heading"]',
  );
  if (quoteSection === null) {
    return null;
  }
  switch (target.kind) {
    case "clear":
      return quoteSection.querySelector<HTMLElement>(
        '[data-quote-action="clear"]',
      );
    case "source":
      return quoteSection.querySelector<HTMLElement>(
        '[data-quote-action="source"]',
      );
    case "content-link": {
      const contentLinks = Array.from(
        quoteSection.querySelectorAll<HTMLAnchorElement>(
          'a:not([data-quote-action="source"])',
        ),
      );
      const atIndex = contentLinks[target.index];
      if (
        atIndex !== undefined &&
        (target.href === null || atIndex.getAttribute("href") === target.href)
      ) {
        return atIndex;
      }
      if (target.href !== null) {
        const byHref = contentLinks.find(
          (link) => link.getAttribute("href") === target.href,
        );
        if (byHref !== undefined) {
          return byHref;
        }
      }
      return quoteSection.querySelector<HTMLElement>(
        '[data-quote-action="clear"]',
      );
    }
    default: {
      const unhandled: never = target;
      return unhandled;
    }
  }
}

function isFocusInsideQuoteSection(): boolean {
  return readQuoteFocusTarget() !== null;
}

function isFocusLostToDocument(): boolean {
  if (typeof document === "undefined") {
    return true;
  }
  const active = document.activeElement;
  return (
    active === null ||
    !active.isConnected ||
    active === document.body ||
    active === document.documentElement ||
    (active instanceof HTMLButtonElement && active.disabled)
  );
}

type TodayQuoteOverride =
  | {
      readonly kind: "cleared";
      readonly epoch: number;
      readonly clearedTarget: TodayQuote;
      readonly observedAt: string | undefined;
    }
  | {
      readonly kind: "reloaded";
      readonly epoch: number;
      readonly quote: TodayQuote | null;
      readonly clearedTarget: TodayQuote;
      readonly observedAt: string | undefined;
    }
  | {
      readonly kind: "expired";
      readonly epoch: number;
      readonly expiredQuote: TodayQuote;
      readonly observedAt: undefined;
    };

type LatestTodaySummaryView =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "ready"; readonly quote: TodayQuote | null };

function isSameActiveTodayQuote(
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

function isQuoteNewerThanClearedTarget(
  candidate: TodayQuote,
  clearedTarget: TodayQuote,
): boolean {
  if (isSameActiveTodayQuote(candidate, clearedTarget)) {
    return false;
  }
  const candidateMs = Date.parse(candidate.pinnedAt);
  const targetMs = Date.parse(clearedTarget.pinnedAt);
  if (Number.isFinite(candidateMs) && Number.isFinite(targetMs)) {
    return candidateMs >= targetMs;
  }
  return true;
}

function isQuoteNewerThanOverride(
  candidate: TodayQuote | null,
  candidateObservedAt: string | undefined,
  override: TodayQuoteOverride,
): boolean {
  const observedCmp = compareQuoteObservedAt(
    candidateObservedAt,
    override.observedAt,
  );
  if (observedCmp !== null) {
    return observedCmp > 0;
  }
  if (candidate === null) {
    return false;
  }
  switch (override.kind) {
    case "cleared":
      return isQuoteNewerThanClearedTarget(candidate, override.clearedTarget);
    case "expired":
      return isQuoteNewerThanClearedTarget(candidate, override.expiredQuote);
    case "reloaded": {
      if (override.quote === null) {
        return isQuoteNewerThanClearedTarget(candidate, override.clearedTarget);
      }
      if (isSameActiveTodayQuote(candidate, override.quote)) {
        return false;
      }
      const candidateMs = Date.parse(candidate.pinnedAt);
      const overrideMs = Date.parse(override.quote.pinnedAt);
      return (
        Number.isFinite(candidateMs) &&
        Number.isFinite(overrideMs) &&
        candidateMs > overrideMs
      );
    }
    default: {
      const unhandled: never = override;
      return unhandled;
    }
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
  const quoteScopeEpochRef = useRef(0);
  const quoteClearEpochRef = useRef(0);
  const quoteRecheckSeqRef = useRef(0);
  const quoteRecheckInFlightRef = useRef(false);
  const serverSkewExpiresAtRef = useRef<string | null>(null);
  const [serverSkewExpiresAt, setServerSkewExpiresAt] = useState<string | null>(
    null,
  );
  const [quoteClockTick, setQuoteClockTick] = useState(0);
  const latestSummaryViewRef = useRef<LatestTodaySummaryView>({
    kind: "loading",
  });
  const lastQuoteOverrideRef = useRef<TodayQuoteOverride | null>(null);
  const lastAppliedQuoteObservedAtRef = useRef<string | undefined>(undefined);
  const lastAppliedQuoteRef = useRef<TodayQuote | null>(null);
  const bufferedQuoteRecheckRef = useRef<{
    readonly scopeEpoch: number;
    readonly quote: TodayQuote | null;
    readonly observedAt: string | undefined;
    readonly startedAtMs: number;
  } | null>(null);
  const quoteToastRef = useRef<{
    readonly id: string;
    readonly kind: "success" | "info" | "error";
  } | null>(null);
  const lastClearErrorRef = useRef<{
    readonly epoch: number;
    readonly targetQuote: TodayQuote;
  } | null>(null);
  const pendingClearFocusRef = useRef(false);
  const loadingQuoteFocusTargetRef = useRef<TodayQuoteFocusTarget | null>(null);
  const pendingQuoteRefreshFocusRef = useRef<PendingQuoteRefreshFocus | null>(
    null,
  );
  const [clearingQuote, setClearingQuote] = useState(false);
  const [quoteClearError, setQuoteClearError] = useState<string | null>(null);
  const [quoteStatusMessage, setQuoteStatusMessage] = useState<string | null>(
    null,
  );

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

  const recordServerQuoteClockSkew = useCallback(
    (quote: TodayQuote | null, startedAtMs: number) => {
      if (quote !== null && isTodayQuoteExpired(quote, startedAtMs)) {
        serverSkewExpiresAtRef.current = quote.expiresAt;
        setServerSkewExpiresAt(quote.expiresAt);
      } else if (quote === null || !isTodayQuoteExpired(quote, Date.now())) {
        serverSkewExpiresAtRef.current = null;
        setServerSkewExpiresAt(null);
      }
    },
    [],
  );

  const shouldMoveFocusToReviewHeading = useCallback(
    () => isFocusInsideQuoteSection() || isFocusLostToDocument(),
    [],
  );

  const scheduleClearFocusReturn = useCallback(() => {
    if (!shouldMoveFocusToReviewHeading()) {
      pendingClearFocusRef.current = false;
      return;
    }
    pendingClearFocusRef.current = true;
    queueMicrotask(() => {
      if (
        mountedRef.current &&
        pendingClearFocusRef.current &&
        reviewHeadingRef.current !== null
      ) {
        pendingClearFocusRef.current = false;
        if (shouldMoveFocusToReviewHeading()) {
          reviewHeadingRef.current.focus();
        }
      }
    });
  }, [shouldMoveFocusToReviewHeading]);

  const moveFocusToReviewHeadingIfQuoteFocused = useCallback(() => {
    if (!isFocusInsideQuoteSection()) {
      return;
    }
    queueMicrotask(() => {
      if (
        mountedRef.current &&
        reviewHeadingRef.current !== null &&
        shouldMoveFocusToReviewHeading()
      ) {
        reviewHeadingRef.current.focus();
      }
    });
  }, [shouldMoveFocusToReviewHeading]);

  const expireLocalQuote = useCallback(
    (expectedExpiresAt: string) => {
      const currentView = latestSummaryViewRef.current;
      if (
        currentView.kind !== "ready" ||
        currentView.quote === null ||
        currentView.quote.expiresAt !== expectedExpiresAt
      ) {
        return false;
      }
      const expiredQuote = currentView.quote;
      moveFocusToReviewHeadingIfQuoteFocused();
      const expiredEpoch = ++quoteClearEpochRef.current;
      lastQuoteOverrideRef.current = {
        kind: "expired",
        epoch: expiredEpoch,
        expiredQuote,
        observedAt: undefined,
      };
      latestSummaryViewRef.current = { kind: "ready", quote: null };
      lastAppliedQuoteRef.current = null;
      lastClearErrorRef.current = null;
      dismissQuoteToast();
      setQuoteClearError(null);
      setQuoteStatusMessage(null);
      setSummaryState((prev) =>
        prev.kind === "ready" &&
        prev.data.quoteOfTheDay?.expiresAt === expectedExpiresAt
          ? {
              ...prev,
              data: { ...prev.data, quoteOfTheDay: null },
            }
          : prev,
      );
      return true;
    },
    [dismissQuoteToast, moveFocusToReviewHeadingIfQuoteFocused],
  );

  const recheckTodayQuote = useCallback(async () => {
    if (
      clearingQuoteRef.current ||
      quoteRecheckInFlightRef.current ||
      latestSummaryViewRef.current.kind !== "ready" ||
      (typeof navigator !== "undefined" && navigator.onLine === false)
    ) {
      return;
    }
    const scopeEpochAtStart = quoteScopeEpochRef.current;
    const summarySeqAtStart = summarySeqRef.current;
    const clearEpochAtStart = quoteClearEpochRef.current;
    const recheckSeq = ++quoteRecheckSeqRef.current;
    const startedAtMs = Date.now();
    quoteRecheckInFlightRef.current = true;
    try {
      const client = createApiClient();
      const refreshed = await fetchTodayQuote(client);
      const observedCmp = compareQuoteObservedAt(
        refreshed.observedAt,
        lastAppliedQuoteObservedAtRef.current,
      );
      if (
        !mountedRef.current ||
        scopeEpochAtStart !== quoteScopeEpochRef.current ||
        observedCmp === -1 ||
        (observedCmp !== 1 &&
          (recheckSeq !== quoteRecheckSeqRef.current ||
            summarySeqAtStart !== summarySeqRef.current))
      ) {
        return;
      }
      if (clearingQuoteRef.current) {
        const existingBuffered = bufferedQuoteRecheckRef.current;
        if (
          existingBuffered !== null &&
          existingBuffered.scopeEpoch === scopeEpochAtStart &&
          compareQuoteObservedAt(
            refreshed.observedAt,
            existingBuffered.observedAt,
          ) === -1
        ) {
          return;
        }
        bufferedQuoteRecheckRef.current = {
          scopeEpoch: scopeEpochAtStart,
          quote: refreshed.quote,
          observedAt: refreshed.observedAt,
          startedAtMs,
        };
        return;
      }
      if (clearEpochAtStart !== quoteClearEpochRef.current) {
        const override = lastQuoteOverrideRef.current;
        if (
          override !== null &&
          !isQuoteNewerThanOverride(
            refreshed.quote,
            refreshed.observedAt,
            override,
          )
        ) {
          return;
        }
      }
      bufferedQuoteRecheckRef.current = null;
      if (refreshed.observedAt !== undefined) {
        lastAppliedQuoteObservedAtRef.current = refreshed.observedAt;
      }
      recordServerQuoteClockSkew(refreshed.quote, startedAtMs);
      const nextQuote =
        refreshed.quote !== null &&
        isTodayQuoteExpired(refreshed.quote, Date.now()) &&
        serverSkewExpiresAtRef.current !== refreshed.quote.expiresAt
          ? null
          : refreshed.quote;
      const previousQuote =
        latestSummaryViewRef.current.kind === "ready"
          ? latestSummaryViewRef.current.quote
          : lastAppliedQuoteRef.current;
      if (!isSameActiveTodayQuote(previousQuote, nextQuote)) {
        lastClearErrorRef.current = null;
        dismissQuoteToast();
        setQuoteClearError(null);
        setQuoteStatusMessage(null);
      }
      if (nextQuote === null) {
        moveFocusToReviewHeadingIfQuoteFocused();
      }
      lastQuoteOverrideRef.current = null;
      lastAppliedQuoteRef.current = nextQuote;
      if (latestSummaryViewRef.current.kind === "ready") {
        latestSummaryViewRef.current = { kind: "ready", quote: nextQuote };
        setSummaryState((prev) => {
          if (prev.kind !== "ready") {
            return prev;
          }
          return {
            ...prev,
            data: { ...prev.data, quoteOfTheDay: nextQuote },
          };
        });
      }
    } catch {
      return;
    } finally {
      if (recheckSeq === quoteRecheckSeqRef.current) {
        quoteRecheckInFlightRef.current = false;
      }
    }
  }, [
    dismissQuoteToast,
    moveFocusToReviewHeadingIfQuoteFocused,
    recordServerQuoteClockSkew,
  ]);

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
      const scopeEpochAtStart = quoteScopeEpochRef.current;
      const clearEpochAtStart = quoteClearEpochRef.current;
      const startedAtMs = Date.now();
      const includeOfflineQueue = options?.includeOfflineQueue ?? true;
      if (latestSummaryViewRef.current.kind === "ready") {
        loadingQuoteFocusTargetRef.current = readQuoteFocusTarget();
      }
      latestSummaryViewRef.current = { kind: "loading" };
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
        if (
          mountedRef.current &&
          seq === summarySeqRef.current &&
          scopeEpochAtStart === quoteScopeEpochRef.current
        ) {
          const normalized = normalizeTodayView(summary, offlineQueue.events);
          const incomingObservedCmp = compareQuoteObservedAt(
            summary.quoteObservedAt,
            lastAppliedQuoteObservedAtRef.current,
          );
          const incomingQuoteIsStale = incomingObservedCmp === -1;
          const quoteOverride = lastQuoteOverrideRef.current;
          const overriddenSinceStart =
            quoteOverride !== null && quoteOverride.epoch > clearEpochAtStart;
          const incomingSupersedesOverride =
            overriddenSinceStart &&
            !incomingQuoteIsStale &&
            isQuoteNewerThanOverride(
              normalized.quoteOfTheDay,
              summary.quoteObservedAt,
              quoteOverride,
            );
          const applyOverride =
            overriddenSinceStart && !incomingSupersedesOverride;
          if (!applyOverride && !incomingQuoteIsStale) {
            recordServerQuoteClockSkew(normalized.quoteOfTheDay, startedAtMs);
            if (summary.quoteObservedAt !== undefined) {
              lastAppliedQuoteObservedAtRef.current = summary.quoteObservedAt;
            }
          }
          const overrideQuote =
            quoteOverride !== null && quoteOverride.kind === "reloaded"
              ? quoteOverride.quote
              : null;
          const preservedQuote =
            lastAppliedQuoteRef.current !== null &&
            isTodayQuoteExpired(lastAppliedQuoteRef.current, Date.now()) &&
            serverSkewExpiresAtRef.current !==
              lastAppliedQuoteRef.current.expiresAt
              ? null
              : lastAppliedQuoteRef.current;
          const resolvedQuote = applyOverride
            ? overrideQuote
            : incomingQuoteIsStale
              ? preservedQuote
              : normalized.quoteOfTheDay !== null &&
                  isTodayQuoteExpired(normalized.quoteOfTheDay, Date.now()) &&
                  serverSkewExpiresAtRef.current !==
                    normalized.quoteOfTheDay.expiresAt
                ? null
                : normalized.quoteOfTheDay;
          lastAppliedQuoteRef.current = resolvedQuote;
          const overrideConfirmedByIncoming =
            incomingSupersedesOverride &&
            quoteOverride !== null &&
            isSameActiveTodayQuote(overrideQuote, resolvedQuote);
          if (incomingSupersedesOverride) {
            lastQuoteOverrideRef.current = null;
            if (!overrideConfirmedByIncoming) {
              pendingClearFocusRef.current = false;
            }
          }
          if (!shouldMoveFocusToReviewHeading()) {
            pendingClearFocusRef.current = false;
          }
          const priorQuoteFocus = loadingQuoteFocusTargetRef.current;
          loadingQuoteFocusTargetRef.current = null;
          if (priorQuoteFocus !== null && isFocusLostToDocument()) {
            pendingQuoteRefreshFocusRef.current =
              resolvedQuote === null
                ? { kind: "review-heading" }
                : { kind: "restore-quote", target: priorQuoteFocus };
          } else {
            pendingQuoteRefreshFocusRef.current = null;
          }
          const nextData = { ...normalized, quoteOfTheDay: resolvedQuote };
          const lastClearError = lastClearErrorRef.current;
          const errorMatchesResolvedQuote =
            lastClearError !== null &&
            lastClearError.epoch > clearEpochAtStart &&
            resolvedQuote !== null &&
            isSameActiveTodayQuote(resolvedQuote, lastClearError.targetQuote);
          if (!errorMatchesResolvedQuote) {
            const hadClearError = lastClearError !== null;
            lastClearErrorRef.current = null;
            setQuoteClearError(null);
            if (hadClearError) {
              dismissQuoteErrorToast();
            }
          }
          if (
            !applyOverride &&
            !incomingQuoteIsStale &&
            !overrideConfirmedByIncoming
          ) {
            setQuoteStatusMessage(null);
            if (!errorMatchesResolvedQuote) {
              dismissQuoteToast();
            }
          }
          latestSummaryViewRef.current = {
            kind: "ready",
            quote: resolvedQuote,
          };
          setSummaryState({
            kind: "ready",
            data: nextData,
            offlineQueueUnavailable: offlineQueue.offlineQueueUnavailable,
          });
        }
      } catch (err) {
        if (
          mountedRef.current &&
          seq === summarySeqRef.current &&
          scopeEpochAtStart === quoteScopeEpochRef.current
        ) {
          pendingClearFocusRef.current = false;
          loadingQuoteFocusTargetRef.current = null;
          pendingQuoteRefreshFocusRef.current = null;
          latestSummaryViewRef.current = { kind: "error" };
          setSummaryState({
            kind: "error",
            message:
              err instanceof Error ? err.message : "Could not load Today.",
          });
        }
      }
    },
    [
      dismissQuoteErrorToast,
      dismissQuoteToast,
      recordServerQuoteClockSkew,
      shouldMoveFocusToReviewHeading,
    ],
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

  const handleClearQuote = useCallback(
    async (targetQuote: TodayQuote) => {
      if (clearingQuoteRef.current) {
        return;
      }
      clearingQuoteRef.current = true;
      const scopeEpochAtStart = quoteScopeEpochRef.current;
      quoteClearEpochRef.current += 1;
      lastClearErrorRef.current = null;
      const consumeBufferedQuoteRecheck = () => {
        const value = bufferedQuoteRecheckRef.current;
        bufferedQuoteRecheckRef.current = null;
        return value;
      };
      consumeBufferedQuoteRecheck();
      dismissQuoteToast();
      setClearingQuote(true);
      setQuoteClearError(null);
      setQuoteStatusMessage(null);
      try {
        const client = createApiClient();
        const result = await clearTodayQuote(client, {
          expectedSubject: targetQuote.subject,
          expectedPinnedDate: targetQuote.pinnedDate,
        });
        if (
          !mountedRef.current ||
          scopeEpochAtStart !== quoteScopeEpochRef.current
        ) {
          return;
        }
        if (!result.cleared) {
          const reloadStartedAtMs = Date.now();
          const refreshed = await fetchTodayQuote(client);
          if (
            !mountedRef.current ||
            scopeEpochAtStart !== quoteScopeEpochRef.current
          ) {
            return;
          }
          const buffered = consumeBufferedQuoteRecheck();
          const bufferedWins =
            buffered !== null &&
            buffered.scopeEpoch === scopeEpochAtStart &&
            compareQuoteObservedAt(
              buffered.observedAt,
              refreshed.observedAt,
            ) === 1;
          const chosenQuote = bufferedWins ? buffered.quote : refreshed.quote;
          const chosenObservedAt = bufferedWins
            ? buffered.observedAt
            : refreshed.observedAt;
          const chosenStartedAtMs = bufferedWins
            ? buffered.startedAtMs
            : reloadStartedAtMs;
          const reloadObservedCmp = compareQuoteObservedAt(
            chosenObservedAt,
            lastAppliedQuoteObservedAtRef.current,
          );
          if (reloadObservedCmp === -1) {
            return;
          }
          recordServerQuoteClockSkew(chosenQuote, chosenStartedAtMs);
          const nextQuote =
            chosenQuote !== null &&
            isTodayQuoteExpired(chosenQuote, Date.now()) &&
            serverSkewExpiresAtRef.current !== chosenQuote.expiresAt
              ? null
              : chosenQuote;
          const overrideEpoch = ++quoteClearEpochRef.current;
          const latestViewOnMismatch = latestSummaryViewRef.current;
          const latestQuoteOnMismatch =
            latestViewOnMismatch.kind === "ready"
              ? latestViewOnMismatch.quote
              : null;
          const latestQuoteBeatsNext =
            reloadObservedCmp === null &&
            latestQuoteOnMismatch !== null &&
            (nextQuote === null
              ? isQuoteNewerThanClearedTarget(
                  latestQuoteOnMismatch,
                  targetQuote,
                )
              : Date.parse(latestQuoteOnMismatch.pinnedAt) >
                Date.parse(nextQuote.pinnedAt));
          if (latestQuoteBeatsNext) {
            return;
          }
          if (chosenObservedAt !== undefined) {
            lastAppliedQuoteObservedAtRef.current = chosenObservedAt;
          }
          lastAppliedQuoteRef.current = nextQuote;
          lastQuoteOverrideRef.current = {
            kind: "reloaded",
            epoch: overrideEpoch,
            quote: nextQuote,
            clearedTarget: targetQuote,
            observedAt: chosenObservedAt,
          };
          if (latestViewOnMismatch.kind === "ready") {
            latestSummaryViewRef.current = {
              kind: "ready",
              quote: nextQuote,
            };
          }
          setSummaryState((prev) =>
            prev.kind === "ready"
              ? {
                  ...prev,
                  data: { ...prev.data, quoteOfTheDay: nextQuote },
                }
              : prev,
          );
          if (nextQuote === null) {
            setQuoteStatusMessage("Quote of the Day cleared.");
            showQuoteToast("success", "Quote of the Day cleared.");
            scheduleClearFocusReturn();
          } else {
            pendingClearFocusRef.current = false;
            setQuoteStatusMessage(
              "Quote of the Day changed. Showing the latest pin.",
            );
            showQuoteToast(
              "info",
              "Quote of the Day changed. Showing the latest pin.",
            );
          }
          return;
        }
        const buffered = consumeBufferedQuoteRecheck();
        if (
          buffered !== null &&
          buffered.scopeEpoch === scopeEpochAtStart &&
          compareQuoteObservedAt(buffered.observedAt, result.observedAt) === 1
        ) {
          const bufferedCmp = compareQuoteObservedAt(
            buffered.observedAt,
            lastAppliedQuoteObservedAtRef.current,
          );
          if (bufferedCmp !== -1) {
            if (buffered.observedAt !== undefined) {
              lastAppliedQuoteObservedAtRef.current = buffered.observedAt;
            }
            recordServerQuoteClockSkew(buffered.quote, buffered.startedAtMs);
            const nextQuote =
              buffered.quote !== null &&
              isTodayQuoteExpired(buffered.quote, Date.now()) &&
              serverSkewExpiresAtRef.current !== buffered.quote.expiresAt
                ? null
                : buffered.quote;
            lastAppliedQuoteRef.current = nextQuote;
            const overrideEpoch = ++quoteClearEpochRef.current;
            lastQuoteOverrideRef.current = {
              kind: "reloaded",
              epoch: overrideEpoch,
              quote: nextQuote,
              clearedTarget: targetQuote,
              observedAt: buffered.observedAt,
            };
            if (latestSummaryViewRef.current.kind === "ready") {
              latestSummaryViewRef.current = {
                kind: "ready",
                quote: nextQuote,
              };
            }
            setSummaryState((prev) =>
              prev.kind === "ready"
                ? {
                    ...prev,
                    data: { ...prev.data, quoteOfTheDay: nextQuote },
                  }
                : prev,
            );
            if (nextQuote === null) {
              setQuoteStatusMessage("Quote of the Day cleared.");
              showQuoteToast("success", "Quote of the Day cleared.");
              scheduleClearFocusReturn();
            } else {
              pendingClearFocusRef.current = false;
              setQuoteStatusMessage(
                "Quote of the Day changed. Showing the latest pin.",
              );
              showQuoteToast(
                "info",
                "Quote of the Day changed. Showing the latest pin.",
              );
            }
          }
          return;
        }
        const clearObservedCmp = compareQuoteObservedAt(
          result.observedAt,
          lastAppliedQuoteObservedAtRef.current,
        );
        if (clearObservedCmp === -1) {
          return;
        }
        const latestViewOnClear = latestSummaryViewRef.current;
        if (
          clearObservedCmp === null &&
          latestViewOnClear.kind === "ready" &&
          latestViewOnClear.quote !== null &&
          isQuoteNewerThanClearedTarget(latestViewOnClear.quote, targetQuote)
        ) {
          return;
        }
        const succeededEpoch = ++quoteClearEpochRef.current;
        serverSkewExpiresAtRef.current = null;
        setServerSkewExpiresAt(null);
        if (result.observedAt !== undefined) {
          lastAppliedQuoteObservedAtRef.current = result.observedAt;
        }
        lastAppliedQuoteRef.current = null;
        lastQuoteOverrideRef.current = {
          kind: "cleared",
          epoch: succeededEpoch,
          clearedTarget: targetQuote,
          observedAt: result.observedAt,
        };
        if (latestViewOnClear.kind === "ready") {
          latestSummaryViewRef.current = { kind: "ready", quote: null };
        }
        setSummaryState((prev) =>
          prev.kind === "ready"
            ? {
                ...prev,
                data: { ...prev.data, quoteOfTheDay: null },
              }
            : prev,
        );
        setQuoteStatusMessage("Quote of the Day cleared.");
        showQuoteToast("success", "Quote of the Day cleared.");
        scheduleClearFocusReturn();
      } catch (err) {
        if (
          !mountedRef.current ||
          scopeEpochAtStart !== quoteScopeEpochRef.current
        ) {
          return;
        }
        const buffered = consumeBufferedQuoteRecheck();
        if (
          buffered !== null &&
          buffered.scopeEpoch === scopeEpochAtStart &&
          compareQuoteObservedAt(
            buffered.observedAt,
            lastAppliedQuoteObservedAtRef.current,
          ) !== -1
        ) {
          if (buffered.observedAt !== undefined) {
            lastAppliedQuoteObservedAtRef.current = buffered.observedAt;
          }
          recordServerQuoteClockSkew(buffered.quote, buffered.startedAtMs);
          const nextQuote =
            buffered.quote !== null &&
            isTodayQuoteExpired(buffered.quote, Date.now()) &&
            serverSkewExpiresAtRef.current !== buffered.quote.expiresAt
              ? null
              : buffered.quote;
          lastQuoteOverrideRef.current = null;
          lastAppliedQuoteRef.current = nextQuote;
          if (latestSummaryViewRef.current.kind === "ready") {
            if (nextQuote === null) {
              moveFocusToReviewHeadingIfQuoteFocused();
            }
            latestSummaryViewRef.current = { kind: "ready", quote: nextQuote };
          }
          setSummaryState((prev) =>
            prev.kind === "ready"
              ? {
                  ...prev,
                  data: { ...prev.data, quoteOfTheDay: nextQuote },
                }
              : prev,
          );
        }
        const message =
          err instanceof Error
            ? err.message
            : "Could not clear Quote of the Day.";
        const latestViewOnError = latestSummaryViewRef.current;
        const currentKnownQuote =
          latestViewOnError.kind === "ready"
            ? latestViewOnError.quote
            : lastAppliedQuoteRef.current;
        const targetStillRelevant =
          (latestViewOnError.kind === "loading" ||
            latestViewOnError.kind === "ready") &&
          currentKnownQuote !== null &&
          isSameActiveTodayQuote(currentKnownQuote, targetQuote);
        if (targetStillRelevant) {
          lastClearErrorRef.current = {
            epoch: ++quoteClearEpochRef.current,
            targetQuote,
          };
          setQuoteClearError(message);
          showQuoteToast("error", message);
        }
      } finally {
        clearingQuoteRef.current = false;
        if (mountedRef.current) {
          setClearingQuote(false);
        }
      }
    },
    [
      dismissQuoteToast,
      moveFocusToReviewHeadingIfQuoteFocused,
      recordServerQuoteClockSkew,
      scheduleClearFocusReturn,
      showQuoteToast,
    ],
  );

  const refreshAll = useCallback(() => {
    void Promise.allSettled([loadOnboarding(), loadToday()]);
  }, [loadOnboarding, loadToday]);

  useEffect(() => {
    mountedRef.current = true;
    refreshAll();
    return () => {
      mountedRef.current = false;
      dismissQuoteToast();
    };
  }, [dismissQuoteToast, refreshAll]);

  useEffect(() => {
    if (summaryState.kind !== "ready") {
      return;
    }
    if (pendingClearFocusRef.current && reviewHeadingRef.current !== null) {
      pendingClearFocusRef.current = false;
      pendingQuoteRefreshFocusRef.current = null;
      reviewHeadingRef.current.focus();
      return;
    }
    const pendingRefreshFocus = pendingQuoteRefreshFocusRef.current;
    if (pendingRefreshFocus === null) {
      return;
    }
    pendingQuoteRefreshFocusRef.current = null;
    if (!isFocusLostToDocument()) {
      return;
    }
    switch (pendingRefreshFocus.kind) {
      case "review-heading":
        reviewHeadingRef.current?.focus();
        return;
      case "restore-quote": {
        const targetEl = findQuoteFocusTargetElement(
          pendingRefreshFocus.target,
        );
        if (targetEl !== null) {
          targetEl.focus();
        } else {
          reviewHeadingRef.current?.focus();
        }
        return;
      }
      default: {
        const unhandled: never = pendingRefreshFocus;
        return unhandled;
      }
    }
  }, [summaryState]);

  useEffect(() => {
    return subscribeOfflineStoreClear(() => {
      if (offlineQueueReadDepthRef.current > 0) {
        return;
      }
      quoteScopeEpochRef.current += 1;
      lastAppliedQuoteObservedAtRef.current = undefined;
      lastAppliedQuoteRef.current = null;
      lastQuoteOverrideRef.current = null;
      bufferedQuoteRecheckRef.current = null;
      loadingQuoteFocusTargetRef.current = null;
      pendingQuoteRefreshFocusRef.current = null;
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

  const displayedQuoteExpiresAt =
    summaryState.kind === "ready"
      ? (summaryState.data.quoteOfTheDay?.expiresAt ?? null)
      : null;

  useEffect(() => {
    if (displayedQuoteExpiresAt === null) {
      return;
    }
    const expiresMs = Date.parse(displayedQuoteExpiresAt);
    if (!Number.isFinite(expiresMs)) {
      return;
    }
    let cancelled = false;
    const remainingMs = expiresMs - Date.now();
    const isSkewed = serverSkewExpiresAt === displayedQuoteExpiresAt;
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
        expireLocalQuote(displayedQuoteExpiresAt);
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
    displayedQuoteExpiresAt,
    expireLocalQuote,
    quoteClockTick,
    recheckTodayQuote,
    serverSkewExpiresAt,
  ]);

  useEffect(() => {
    const syncOnResume = () => {
      const currentView = latestSummaryViewRef.current;
      if (currentView.kind !== "ready") {
        return;
      }
      const currentQuote = currentView.quote;
      if (
        currentQuote !== null &&
        isTodayQuoteExpired(currentQuote, Date.now()) &&
        serverSkewExpiresAtRef.current !== currentQuote.expiresAt
      ) {
        expireLocalQuote(currentQuote.expiresAt);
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
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("focus", syncOnResume);
      window.removeEventListener("pageshow", handlePageShow);
    };
  }, [expireLocalQuote, recheckTodayQuote]);

  const activeQuoteOfTheDay =
    summaryState.kind === "ready" &&
    summaryState.data.quoteOfTheDay !== null &&
    (!isTodayQuoteExpired(summaryState.data.quoteOfTheDay, Date.now()) ||
      serverSkewExpiresAt === summaryState.data.quoteOfTheDay.expiresAt)
      ? summaryState.data.quoteOfTheDay
      : null;

  const inboxCount =
    summaryState.kind === "ready" ? summaryState.data.inboxCount : null;

  const { capture, entry } = useReaderReturn();
  useRestoreReaderRow(
    entry?.origin.page === "today" ? entry : null,
    summaryState.kind === "ready",
  );

  return (
    <div
      className="flex flex-col gap-6"
      onClickCapture={(event) => capture(event, { page: "today" })}
    >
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
            href="/highlights?save=passage"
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

          {activeQuoteOfTheDay !== null ? (
            <QuoteOfTheDayCard
              quote={activeQuoteOfTheDay}
              clearing={clearingQuote}
              errorMessage={quoteClearError}
              onClear={() => void handleClearQuote(activeQuoteOfTheDay)}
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
