"use client";

import type { ReviewRating } from "@almetia/schemas";
import {
  ariaKeyshortcuts,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  MarkdownContent,
} from "@almetia/ui";
import { Eye, SkipForward, Sparkles } from "lucide-react";
import type { DailyReviewRecallItem } from "@/lib/api";
import { useResolvedMarkdownMedia } from "@/lib/use-resolved-media";
import { ReviewSource } from "./review-source";
import { ReviewPinQuoteButton } from "./pin-quote-button";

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

export function RecallCard({
  card,
  remaining,
  revealed,
  submitting,
  quotePinned = false,
  quotePinBusy = false,
  quotePinDisabled = false,
  onToggleQuotePin,
  onReveal,
  onRate,
  onSkip,
}: {
  readonly card: DailyReviewRecallItem;
  readonly remaining: number;
  readonly revealed: boolean;
  readonly submitting: boolean;
  readonly quotePinned?: boolean;
  readonly quotePinBusy?: boolean;
  readonly quotePinDisabled?: boolean;
  readonly onToggleQuotePin?: () => void;
  readonly onReveal: () => void;
  readonly onRate: (rating: ReviewRating) => void;
  readonly onSkip: () => void;
}) {
  const resolveMediaUrl = useResolvedMarkdownMedia([card.front, card.back]);
  const sourceTitle =
    card.documentTitle !== null
      ? card.documentAuthor !== null
        ? `${card.documentTitle} · ${card.documentAuthor}`
        : card.documentTitle
      : (card.noteTitle ?? "Open source");

  return (
    <Card className="mx-auto w-full max-w-2xl">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Badge variant="primary">
            <Sparkles className="size-3" aria-hidden="true" />
            <span>Recall · {card.mode === "cloze" ? "Cloze" : "Q&A"}</span>
          </Badge>
          <div className="flex flex-wrap items-center gap-2">
            {onToggleQuotePin !== undefined ? (
              <ReviewPinQuoteButton
                pinned={quotePinned}
                busy={quotePinBusy}
                disabled={quotePinDisabled}
                onToggle={onToggleQuotePin}
              />
            ) : null}
            <span className="text-xs text-muted-foreground">
              {remaining} remaining · {card.reps} prior reps
            </span>
          </div>
        </div>
        <CardTitle
          level={2}
          className="mt-2 text-sm font-medium text-muted-foreground"
        >
          <ReviewSource
            subject={card.subject}
            documentId={card.documentId}
            label={sourceTitle}
            submitting={submitting}
          />
        </CardTitle>
      </CardHeader>

      <CardContent className="flex flex-col gap-5">
        <div className="rounded-material-base bg-background p-6 font-serif text-xl leading-relaxed text-foreground">
          <MarkdownContent
            content={card.front}
            clozeMode={
              card.mode === "cloze"
                ? revealed
                  ? "revealed"
                  : "masked"
                : undefined
            }
            resolveMediaUrl={resolveMediaUrl}
            className="text-xl"
          />
        </div>

        {!revealed ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              variant="secondary"
              aria-keyshortcuts={ariaKeyshortcuts("space")}
              onClick={onReveal}
            >
              <Eye className="size-4" aria-hidden="true" />
              <span>Reveal Answer</span>
              <kbd
                aria-hidden="true"
                className="ml-1 rounded-sm border-0 bg-current/10 px-1.5 py-0.5 font-mono text-[10px]"
              >
                Space
              </kbd>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-keyshortcuts={ariaKeyshortcuts("s")}
              disabled={submitting}
              onClick={onSkip}
            >
              <SkipForward className="size-3.5" aria-hidden="true" />
              <span>Skip</span>
              <kbd
                aria-hidden="true"
                className="ml-1 rounded-sm border-0 bg-current/10 px-1.5 py-0.5 font-mono text-[10px]"
              >
                s
              </kbd>
            </Button>
          </div>
        ) : null}

        {revealed && card.back !== null && card.back.trim().length > 0 ? (
          <div className="rounded-material-base bg-gray-alpha-100 p-4 text-sm text-muted-foreground">
            <p className="font-medium text-foreground">Answer</p>
            <MarkdownContent
              content={card.back}
              variant="compact"
              resolveMediaUrl={resolveMediaUrl}
              className="mt-1"
            />
          </div>
        ) : null}

        {revealed ? (
          <div className="grid grid-cols-2 gap-2 pt-2 sm:grid-cols-4">
            {RATINGS.map((rating) => (
              <Button
                key={rating.value}
                type="button"
                variant={rating.value === 3 ? "evergreen" : "outline"}
                aria-keyshortcuts={ariaKeyshortcuts(rating.hint)}
                disabled={submitting}
                onClick={() => onRate(rating.value)}
              >
                <span>{rating.label}</span>
                <kbd
                  aria-hidden="true"
                  className="ml-1 rounded-sm border-0 bg-current/10 px-1.5 py-0.5 font-mono text-[10px]"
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
