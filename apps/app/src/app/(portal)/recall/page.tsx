"use client";

import type { ReviewRating } from "@almetia/schemas";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  toast,
} from "@almetia/ui";
import { CheckCircle2, Eye, RefreshCw, Sparkles } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  createApiClient,
  createReviewEventId,
  fetchDailyRecall,
  type RecallCardItem,
  submitRecallReview,
} from "@/lib/api";
import { parseClozeFront } from "@/lib/cloze";

const RATINGS: readonly {
  readonly value: ReviewRating;
  readonly label: string;
  readonly hint: string;
}[] = [
  { value: 1, label: "Again", hint: "1" },
  { value: 2, label: "Hard", hint: "2" },
  { value: 3, label: "Good", hint: "3" },
  { value: 4, label: "Easy", hint: "4" },
];

function ClozePrompt({
  text,
  revealed,
}: {
  readonly text: string;
  readonly revealed: boolean;
}) {
  return (
    <>
      {parseClozeFront(text).map((part) =>
        part.kind === "cloze" ? (
          <span
            key={`${part.kind}-${part.text}`}
            className="rounded-material-small bg-highlight px-1.5 py-0.5 font-sans text-base font-semibold text-highlight-foreground"
          >
            {revealed ? part.text : "[...]"}
          </span>
        ) : (
          <span key={`${part.kind}-${part.text}`}>{part.text}</span>
        ),
      )}
    </>
  );
}

function RecallCardView({
  card,
  remaining,
  revealed,
  submitting,
  onReveal,
  onGrade,
}: {
  readonly card: RecallCardItem;
  readonly remaining: number;
  readonly revealed: boolean;
  readonly submitting: boolean;
  readonly onReveal: () => void;
  readonly onGrade: (rating: ReviewRating) => void;
}) {
  const isActive = card.mode !== "passive_resurface";
  const showBack = !isActive || revealed;
  const noteOrAnswer = card.back ?? card.highlightNote;

  return (
    <Card className="mx-auto w-full max-w-2xl">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Badge variant={isActive ? "primary" : "evergreen"}>
            <Sparkles className="size-3" aria-hidden="true" />
            <span>{card.mode.replace("_", " ")}</span>
          </Badge>
          <span className="text-xs text-muted-foreground">
            {remaining} remaining · {card.reps} prior reps
          </span>
        </div>
        {card.documentTitle ? (
          <CardTitle className="mt-2 text-sm font-medium text-muted-foreground">
            {card.documentTitle}
            {card.documentAuthor ? ` · ${card.documentAuthor}` : ""}
          </CardTitle>
        ) : null}
      </CardHeader>

      <CardContent className="flex flex-col gap-5">
        <div className="rounded-material-base border border-border bg-background-subtle p-6 font-serif text-xl leading-relaxed text-foreground">
          {card.mode === "cloze" ? (
            <ClozePrompt text={card.front} revealed={revealed} />
          ) : (
            card.front
          )}
        </div>

        {isActive && !revealed ? (
          <Button
            type="button"
            variant="secondary"
            className="self-start"
            onClick={onReveal}
          >
            <Eye className="size-4" aria-hidden="true" />
            <span>Reveal Answer</span>
          </Button>
        ) : null}

        {showBack && noteOrAnswer ? (
          <div className="rounded-material-base border border-border bg-card p-4 text-sm text-muted-foreground">
            <p className="font-medium text-foreground">
              {isActive ? "Answer" : "Your Note"}
            </p>
            <p className="mt-1">{noteOrAnswer}</p>
          </div>
        ) : null}

        {showBack ? (
          <div className="grid grid-cols-2 gap-2 pt-2 sm:grid-cols-4">
            {RATINGS.map((rating) => (
              <Button
                key={rating.value}
                type="button"
                variant={rating.value === 3 ? "evergreen" : "outline"}
                disabled={submitting}
                onClick={() => onGrade(rating.value)}
              >
                <span>{rating.label}</span>
                <kbd
                  aria-hidden="true"
                  className="ml-1 rounded-sm border border-current/25 px-1 font-mono text-[10px]"
                >
                  {rating.hint}
                </kbd>
              </Button>
            ))}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

export default function DailyRecallPage() {
  const [cards, setCards] = useState<readonly RecallCardItem[]>([]);
  const [revealed, setRevealed] = useState(false);
  const [completedCount, setCompletedCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const pendingGradeRef = useRef<{
    readonly cardId: string;
    readonly rating: ReviewRating;
    readonly eventId: string;
    readonly reviewedAt: string;
  } | null>(null);

  const loadDeck = useCallback(async () => {
    setLoading(true);
    pendingGradeRef.current = null;
    try {
      const client = createApiClient();
      const res = await fetchDailyRecall(client, 15);
      setCards(res.cards);
      setRevealed(false);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to load Review deck.",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDeck();
  }, [loadDeck]);

  const current = cards[0];

  async function handleGrade(rating: ReviewRating) {
    if (!current || submitting) return;
    setSubmitting(true);
    const existing = pendingGradeRef.current;
    const grade =
      existing !== null &&
      existing.cardId === current.id &&
      existing.rating === rating
        ? existing
        : {
            cardId: current.id,
            rating,
            eventId: createReviewEventId(),
            reviewedAt: new Date().toISOString(),
          };
    pendingGradeRef.current = grade;
    try {
      const client = createApiClient();
      await submitRecallReview(client, grade);
      pendingGradeRef.current = null;
      setCards((prev) => prev.slice(1));
      setRevealed(false);
      setCompletedCount((prev) => prev + 1);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Review submission failed.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Review
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Dual-track FSRS review across curated Evergreen Highlights and
            active Cloze or Q&amp;A cards.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="evergreen">{completedCount} reviewed today</Badge>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void loadDeck()}
            disabled={loading}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            <span>Reload</span>
          </Button>
        </div>
      </header>

      {current ? (
        <RecallCardView
          card={current}
          remaining={cards.length}
          revealed={revealed}
          submitting={submitting}
          onReveal={() => setRevealed(true)}
          onGrade={(rating) => void handleGrade(rating)}
        />
      ) : (
        <EmptyState
          title="All caught up"
          description="Zero Recall Cards are due right now. Promote a Document to Evergreen or import your Kindle highlights to grow your daily review deck."
          action={
            <div className="flex items-center gap-2 text-sm text-evergreen">
              <CheckCircle2 className="size-4" aria-hidden="true" />
              <span>FSRS schedule clear</span>
            </div>
          }
        />
      )}
    </div>
  );
}
