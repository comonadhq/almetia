"use client";

import type { BillingStatus, WeeklyLoopMetrics } from "@almetia/schemas";
import {
  Badge,
  Button,
  buttonVariants,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
} from "@almetia/ui";
import {
  AlertCircle,
  ArrowRight,
  BookOpen,
  FolderKanban,
  Highlighter,
  Inbox,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { OnboardingChecklist } from "@/components/onboarding/onboarding-checklist";
import { LapsedSpaceBanner } from "@/components/settings/billing-card";
import {
  createApiClient,
  fetchBillingStatus,
  fetchDailyRecall,
  fetchWeeklyLoopMetrics,
  type HighlightItem,
  listHighlights,
  listProjects,
  type ProjectSummary,
  type RecallCardItem,
  updateSpaceSettings,
} from "@/lib/api";
import {
  formatCount,
  formatProvenanceLabel,
  provenanceBadgeVariant,
} from "@/lib/portal-m2";

type SectionState<T> =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly data: readonly T[] }
  | { readonly kind: "error"; readonly message: string };

interface TodayRecallData {
  readonly cards: readonly RecallCardItem[];
  readonly totalDue: number;
}

type RecallSectionState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly data: TodayRecallData }
  | { readonly kind: "error"; readonly message: string };

function SectionErrorCard({
  sectionLabel,
  message,
  onRetry,
}: {
  readonly sectionLabel: string;
  readonly message: string;
  readonly onRetry: () => void;
}) {
  return (
    <Card>
      <CardContent className="flex flex-col gap-3 pt-5 sm:flex-row sm:items-center sm:justify-between">
        <div role="alert" className="flex items-start gap-2.5 text-sm">
          <AlertCircle
            className="mt-0.5 size-4 shrink-0 text-destructive"
            aria-hidden="true"
          />
          <div>
            <p className="font-medium text-foreground">
              Could not load {sectionLabel}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">{message}</p>
          </div>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          <RefreshCw className="size-3.5" aria-hidden="true" />
          <span>Retry {sectionLabel}</span>
        </Button>
      </CardContent>
    </Card>
  );
}

function DueRecallSection({
  state,
  onRetry,
}: {
  readonly state: RecallSectionState;
  readonly onRetry: () => void;
}) {
  return (
    <section
      aria-labelledby="today-recall-heading"
      className="flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2
            id="today-recall-heading"
            className="text-base font-semibold tracking-tight text-foreground"
          >
            Due for Review
          </h2>
          {state.kind === "ready" ? (
            <Badge variant={state.data.totalDue > 0 ? "evergreen" : "default"}>
              {state.data.totalDue} due
            </Badge>
          ) : null}
        </div>
        <Link
          href="/recall"
          className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
        >
          <span>Open Review</span>
          <ArrowRight className="size-3.5" aria-hidden="true" />
        </Link>
      </div>

      {state.kind === "error" ? (
        <SectionErrorCard
          sectionLabel="Daily Recall"
          message={state.message}
          onRetry={onRetry}
        />
      ) : state.kind === "loading" ? (
        <Card>
          <CardContent className="pt-5 text-sm text-muted-foreground">
            Checking your daily review queue...
          </CardContent>
        </Card>
      ) : state.data.totalDue === 0 ? (
        <Card>
          <CardContent className="flex flex-wrap items-center justify-between gap-4 pt-5">
            <div>
              <p className="text-sm font-medium text-foreground">
                No Recall Cards due right now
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
              <CardTitle className="flex items-center gap-2 text-sm">
                <Sparkles
                  className="size-4 text-evergreen"
                  aria-hidden="true"
                />
                <span>
                  {state.data.totalDue === 1
                    ? "1 card ready for review"
                    : `${state.data.totalDue} cards ready for review`}
                </span>
              </CardTitle>
              <Link
                href="/recall"
                className={buttonVariants({ variant: "evergreen", size: "sm" })}
              >
                Start Review
              </Link>
            </div>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            {state.data.cards[0] !== undefined ? (
              <blockquote className="rounded-material-small bg-highlight px-3 py-2 text-sm leading-relaxed break-words text-highlight-foreground">
                {state.data.cards[0].front}
              </blockquote>
            ) : null}
            {state.data.cards[0]?.documentTitle ? (
              <p className="text-xs text-muted-foreground">
                From {state.data.cards[0].documentTitle}
              </p>
            ) : null}
          </CardContent>
        </Card>
      )}
    </section>
  );
}

function RecentHighlightsSection({
  state,
  onRetry,
}: {
  readonly state: SectionState<HighlightItem>;
  readonly onRetry: () => void;
}) {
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

      {state.kind === "error" ? (
        <SectionErrorCard
          sectionLabel="Highlights"
          message={state.message}
          onRetry={onRetry}
        />
      ) : state.kind === "loading" ? (
        <Card>
          <CardContent className="pt-5 text-sm text-muted-foreground">
            Loading recent passages...
          </CardContent>
        </Card>
      ) : state.data.length === 0 ? (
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
          {state.data.map((item) => (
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
                        href={`/documents/${item.documentId}`}
                        className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
                      >
                        <BookOpen className="size-3.5" aria-hidden="true" />
                        <span>Open Document</span>
                      </Link>
                    ) : item.attributedWork || item.attributedTo ? (
                      <span className="truncate text-xs text-muted-foreground">
                        {item.attributedWork ?? item.attributedTo}
                      </span>
                    ) : null}
                  </div>

                  <blockquote className="rounded-material-small bg-highlight px-3 py-2 text-sm leading-relaxed text-highlight-foreground">
                    <p className="line-clamp-3 break-words">{item.text}</p>
                  </blockquote>

                  {item.note ? (
                    <p className="line-clamp-2 text-xs text-muted-foreground">
                      {item.note}
                    </p>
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
  state,
  onRetry,
}: {
  readonly state: SectionState<ProjectSummary>;
  readonly onRetry: () => void;
}) {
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

      {state.kind === "error" ? (
        <SectionErrorCard
          sectionLabel="Projects"
          message={state.message}
          onRetry={onRetry}
        />
      ) : state.kind === "loading" ? (
        <Card>
          <CardContent className="pt-5 text-sm text-muted-foreground">
            Loading active Projects...
          </CardContent>
        </Card>
      ) : state.data.length === 0 ? (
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
          {state.data.map((project) => (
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
                    <p className="line-clamp-2 text-xs text-muted-foreground">
                      {project.descriptionMarkdown}
                    </p>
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

export default function TodayPage() {
  const [recallState, setRecallState] = useState<RecallSectionState>({
    kind: "loading",
  });
  const [highlightsState, setHighlightsState] = useState<
    SectionState<HighlightItem>
  >({ kind: "loading" });
  const [projectsState, setProjectsState] = useState<
    SectionState<ProjectSummary>
  >({ kind: "loading" });
  const [billingStatus, setBillingStatus] = useState<BillingStatus | null>(
    null,
  );
  const [weeklyMetrics, setWeeklyMetrics] = useState<WeeklyLoopMetrics | null>(
    null,
  );

  const mountedRef = useRef(true);
  const recallSeqRef = useRef(0);
  const highlightsSeqRef = useRef(0);
  const projectsSeqRef = useRef(0);
  const onboardingSeqRef = useRef(0);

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

  const loadRecall = useCallback(async () => {
    const seq = ++recallSeqRef.current;
    setRecallState({ kind: "loading" });
    try {
      const client = createApiClient();
      const res = await fetchDailyRecall(client, 5);
      if (mountedRef.current && seq === recallSeqRef.current) {
        setRecallState({
          kind: "ready",
          data: {
            cards: res.cards,
            totalDue: res.totalDue ?? res.cards.length,
          },
        });
      }
    } catch (err) {
      if (mountedRef.current && seq === recallSeqRef.current) {
        setRecallState({
          kind: "error",
          message:
            err instanceof Error
              ? err.message
              : "Could not load Daily Recall queue.",
        });
      }
    }
  }, []);

  const loadHighlights = useCallback(async () => {
    const seq = ++highlightsSeqRef.current;
    setHighlightsState({ kind: "loading" });
    try {
      const client = createApiClient();
      const res = await listHighlights(client, { limit: 6 });
      if (mountedRef.current && seq === highlightsSeqRef.current) {
        setHighlightsState({ kind: "ready", data: res.highlights });
      }
    } catch (err) {
      if (mountedRef.current && seq === highlightsSeqRef.current) {
        setHighlightsState({
          kind: "error",
          message:
            err instanceof Error ? err.message : "Could not load Highlights.",
        });
      }
    }
  }, []);

  const loadProjects = useCallback(async () => {
    const seq = ++projectsSeqRef.current;
    setProjectsState({ kind: "loading" });
    try {
      const client = createApiClient();
      const res = await listProjects(client, { status: "active", limit: 6 });
      if (mountedRef.current && seq === projectsSeqRef.current) {
        setProjectsState({ kind: "ready", data: res.projects });
      }
    } catch (err) {
      if (mountedRef.current && seq === projectsSeqRef.current) {
        setProjectsState({
          kind: "error",
          message:
            err instanceof Error ? err.message : "Could not load Projects.",
        });
      }
    }
  }, []);

  const refreshAll = useCallback(() => {
    void Promise.allSettled([
      loadOnboarding(),
      loadRecall(),
      loadHighlights(),
      loadProjects(),
    ]);
  }, [loadHighlights, loadOnboarding, loadProjects, loadRecall]);

  useEffect(() => {
    mountedRef.current = true;
    refreshAll();
    return () => {
      mountedRef.current = false;
    };
  }, [refreshAll]);

  const anyLoading =
    recallState.kind === "loading" ||
    highlightsState.kind === "loading" ||
    projectsState.kind === "loading";

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Today
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Your daily review queue, recent passages, and active research
            Projects.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            href="/inbox"
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            <Inbox className="size-3.5" aria-hidden="true" />
            <span>Inbox</span>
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
            disabled={anyLoading}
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

      <DueRecallSection state={recallState} onRetry={() => void loadRecall()} />

      <div className="grid gap-6 lg:grid-cols-2">
        <RecentHighlightsSection
          state={highlightsState}
          onRetry={() => void loadHighlights()}
        />
        <ActiveProjectsSection
          state={projectsState}
          onRetry={() => void loadProjects()}
        />
      </div>
    </div>
  );
}
