"use client";

import type {
  PendingAgentReview,
  ResolvePendingAgentReviewInput,
  ReviewRating,
} from "@almetia/schemas";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  MarkdownContent,
  PassageContent,
  toast,
} from "@almetia/ui";
import { Bot, Check, ExternalLink, X } from "lucide-react";
import Link from "next/link";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import {
  ApiClientError,
  createApiClient,
  listPendingAgentReviews,
  resolvePendingAgentReview,
} from "@/lib/api";
import { useResolvedMarkdownMedia } from "@/lib/use-resolved-media";
import {
  getOfflineStoreGeneration,
  subscribeOfflineAuthInvalidation,
} from "@/lib/offline-store";

const PENDING_PAGE_LIMIT = 50;

const RATING_OPTIONS: readonly {
  readonly value: ReviewRating;
  readonly label: string;
}[] = [
  { value: 1, label: "Again" },
  { value: 2, label: "Hard" },
  { value: 3, label: "Good" },
  { value: 4, label: "Easy" },
];

function ratingLabel(rating: ReviewRating): string {
  switch (rating) {
    case 1:
      return "Again";
    case 2:
      return "Hard";
    case 3:
      return "Good";
    case 4:
      return "Easy";
    default: {
      const unreachable: never = rating;
      return unreachable;
    }
  }
}

function PendingAgentGradeRow({
  item,
  busy,
  error,
  resolveMediaUrl,
  onResolve,
}: {
  readonly item: PendingAgentReview;
  readonly busy: boolean;
  readonly error: string | null;
  readonly resolveMediaUrl: (mediaId: string) => string | null;
  readonly onResolve: (
    action: "accept" | "adjust" | "dismiss",
    rating?: ReviewRating,
  ) => void;
}) {
  const proposedName = ratingLabel(item.proposedRating);
  const showPassage =
    item.passageText !== null &&
    item.passageText.trim().length > 0 &&
    item.passageText.trim() !== item.cardFront.trim();

  return (
    <Card className="border-border bg-card">
      <CardHeader className="gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="default">
              <Bot className="size-3" aria-hidden="true" />
              <span>{item.grantLabel}</span>
            </Badge>
            <Badge variant="primary">
              <span>
                Proposed: {String(item.proposedRating)} · {proposedName}
              </span>
            </Badge>
          </div>
          <span className="text-xs text-muted-foreground">
            Expires {item.expiresAt.slice(0, 10)}
          </span>
        </div>
        <div className="text-base font-medium text-foreground">
          <MarkdownContent
            content={item.cardFront}
            clozeMode="revealed"
            variant="compact"
            allowRemoteImages={false}
            resolveMediaUrl={resolveMediaUrl}
            className="text-base font-medium"
          />
        </div>
        {showPassage && item.passageText !== null ? (
          <CardDescription className="text-xs leading-relaxed text-muted-foreground">
            Passage: <PassageContent text={item.passageText} />
          </CardDescription>
        ) : null}
        <Link
          href={
            item.subject.kind === "highlight"
              ? `/highlights/${item.subject.highlightId}`
              : `/notes/${item.subject.noteId}`
          }
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Open source for ${item.cardFront} (opens in a new tab)`}
          className="inline-flex min-h-11 w-fit items-center gap-1.5 text-sm text-foreground underline underline-offset-4 focus-visible:ring-2"
        >
          Open source
          <ExternalLink className="size-3.5" aria-hidden="true" />
        </Link>
      </CardHeader>

      <CardContent className="flex flex-col gap-4">
        <dl className="grid gap-2.5 rounded-material-base bg-background p-4 text-sm">
          <div>
            <dt className="text-xs font-medium text-muted-foreground">
              Question asked
            </dt>
            <dd className="mt-0.5 text-foreground">
              <MarkdownContent
                content={item.evidence.prompt}
                variant="compact"
                allowRemoteImages={false}
                resolveMediaUrl={resolveMediaUrl}
              />
            </dd>
          </div>
          <div>
            <dt className="text-xs font-medium text-muted-foreground">
              Your response
            </dt>
            <dd className="mt-0.5 text-foreground">
              <MarkdownContent
                content={item.evidence.userResponse}
                variant="compact"
                allowRemoteImages={false}
                resolveMediaUrl={resolveMediaUrl}
              />
            </dd>
          </div>
          <div>
            <dt className="text-xs font-medium text-muted-foreground">
              Agent rationale
            </dt>
            <dd className="mt-0.5 text-muted-foreground">
              <MarkdownContent
                content={item.evidence.rationale}
                variant="compact"
                allowRemoteImages={false}
                resolveMediaUrl={resolveMediaUrl}
              />
            </dd>
          </div>
        </dl>

        {error !== null ? (
          <p className="text-xs text-destructive" role="alert">
            {error}
          </p>
        ) : null}

        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="evergreen"
              size="sm"
              disabled={busy}
              aria-label={`Accept ${proposedName} grade from ${item.grantLabel}`}
              onClick={() => onResolve("accept")}
            >
              <Check className="size-3.5" aria-hidden="true" />
              <span>Accept ({proposedName})</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              aria-label={`Dismiss pending grade from ${item.grantLabel}`}
              onClick={() => onResolve("dismiss")}
            >
              <X className="size-3.5" aria-hidden="true" />
              <span>Dismiss</span>
            </Button>
          </div>

          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label={`Adjust rating for ${item.cardFront}`}
          >
            <span className="mr-1 text-xs text-muted-foreground">Adjust:</span>
            {RATING_OPTIONS.map((option) => (
              <Button
                key={option.value}
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                aria-label={`Adjust rating to ${String(option.value)} ${option.label}`}
                onClick={() => onResolve("adjust", option.value)}
              >
                <span>
                  {String(option.value)} · {option.label}
                </span>
              </Button>
            ))}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

export function PendingAgentGrades({
  offlineMode = false,
  ownerId,
  refreshSignal = 0,
  onResolved,
}: {
  readonly offlineMode?: boolean;
  readonly ownerId?: string | null;
  readonly refreshSignal?: number;
  readonly onResolved?: () => void;
}) {
  const [items, setItems] = useState<readonly PendingAgentReview[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [itemErrors, setItemErrors] = useState<
    Readonly<Record<string, string>>
  >({});
  const requestSeqRef = useRef(0);
  const hasMoreRef = useRef(false);
  const resolvingRef = useRef(false);

  const clearQueue = useCallback(() => {
    requestSeqRef.current += 1;
    hasMoreRef.current = false;
    resolvingRef.current = false;
    setItems([]);
    setItemErrors({});
    setBusyId(null);
  }, []);

  const onAuthInvalidated = useEffectEvent(() => {
    clearQueue();
  });

  useEffect(() => subscribeOfflineAuthInvalidation(onAuthInvalidated), []);

  const fetchPending = useCallback(async () => {
    if (ownerId === null) {
      clearQueue();
      return;
    }
    if (offlineMode) {
      return;
    }
    const storeGeneration = getOfflineStoreGeneration();
    const seq = ++requestSeqRef.current;
    try {
      const client = createApiClient(
        ownerId !== undefined ? { expectedOwnerId: ownerId } : undefined,
      );
      const result = await listPendingAgentReviews(client, {
        status: "pending",
        includeExpired: false,
        limit: PENDING_PAGE_LIMIT,
      });
      if (
        seq !== requestSeqRef.current ||
        storeGeneration !== getOfflineStoreGeneration()
      ) {
        return;
      }
      hasMoreRef.current = result.pendingReviews.length >= PENDING_PAGE_LIMIT;
      setItems(result.pendingReviews);
    } catch {
      if (
        seq === requestSeqRef.current &&
        storeGeneration === getOfflineStoreGeneration()
      ) {
        hasMoreRef.current = false;
        setItems([]);
      }
    }
  }, [clearQueue, offlineMode, ownerId]);

  useEffect(() => {
    if (ownerId === null) {
      clearQueue();
      return;
    }
    if (offlineMode) {
      return;
    }
    void refreshSignal;
    void fetchPending();
    return () => {
      requestSeqRef.current += 1;
    };
  }, [clearQueue, fetchPending, offlineMode, ownerId, refreshSignal]);

  async function handleResolve(
    item: PendingAgentReview,
    action: "accept" | "adjust" | "dismiss",
    rating?: ReviewRating,
  ) {
    if (resolvingRef.current) {
      return;
    }
    resolvingRef.current = true;
    const storeGeneration = getOfflineStoreGeneration();
    const seq = requestSeqRef.current;
    setBusyId(item.id);
    setItemErrors((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });
    try {
      const client = createApiClient(
        ownerId !== undefined ? { expectedOwnerId: ownerId } : undefined,
      );
      const input: ResolvePendingAgentReviewInput =
        action === "adjust" && rating !== undefined
          ? { id: item.id, action: "adjust", rating }
          : {
              id: item.id,
              action: action === "accept" ? "accept" : "dismiss",
            };
      await resolvePendingAgentReview(client, input);
      if (
        storeGeneration !== getOfflineStoreGeneration() ||
        seq !== requestSeqRef.current
      ) {
        return;
      }
      const shouldRefill = hasMoreRef.current || items.length <= 1;
      setItems((prev) => prev.filter((entry) => entry.id !== item.id));
      if (action === "dismiss") {
        toast.info("Pending agent grade dismissed.");
      } else if (action === "adjust" && rating !== undefined) {
        toast.success(`Agent grade adjusted to ${ratingLabel(rating)}.`);
        onResolved?.();
      } else {
        toast.success("Agent grade accepted.");
        onResolved?.();
      }
      if (shouldRefill) {
        void fetchPending();
      }
    } catch (error) {
      if (
        storeGeneration !== getOfflineStoreGeneration() ||
        seq !== requestSeqRef.current ||
        (error instanceof ApiClientError && error.reason === "owner_changed")
      ) {
        return;
      }
      const message =
        error instanceof Error
          ? error.message
          : "Could not resolve pending agent grade.";
      setItemErrors((prev) => ({ ...prev, [item.id]: message }));
      toast.error(message);
    } finally {
      resolvingRef.current = false;
      if (storeGeneration === getOfflineStoreGeneration()) {
        setBusyId(null);
      }
    }
  }

  const mediaSources = items.flatMap((item) => [
    item.cardFront,
    item.evidence.prompt,
    item.evidence.userResponse,
    item.evidence.rationale,
  ]);
  const resolveMediaUrl = useResolvedMarkdownMedia(mediaSources, { ownerId });

  if (items.length === 0) {
    return null;
  }

  return (
    <section
      aria-labelledby="pending-agent-grades-heading"
      className="flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2
            id="pending-agent-grades-heading"
            className="text-sm font-semibold text-foreground"
          >
            Pending Agent Grades
          </h2>
          <Badge variant="primary">
            {String(items.length)} awaiting review
          </Badge>
        </div>
        <p className="text-xs text-muted-foreground">
          Unclear agent ratings stay out of FSRS until you confirm or adjust
          them.
        </p>
      </div>

      <div className="flex flex-col gap-3">
        {items.map((item) => (
          <PendingAgentGradeRow
            key={item.id}
            item={item}
            busy={busyId !== null}
            error={itemErrors[item.id] ?? null}
            resolveMediaUrl={resolveMediaUrl}
            onResolve={(action, rating) =>
              void handleResolve(item, action, rating)
            }
          />
        ))}
      </div>
    </section>
  );
}
