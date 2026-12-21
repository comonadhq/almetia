"use client";

import {
  ariaKeyshortcuts,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  MarkdownContent,
  PassageContent,
} from "@almetia/ui";
import { ArrowRight, BookOpen, SkipForward } from "lucide-react";
import type { DailyReviewRediscoverItem } from "@/lib/api";
import { useResolvedMarkdownMedia } from "@/lib/use-resolved-media";
import { ReviewSource } from "./review-source";
import { ReviewPinQuoteButton } from "./pin-quote-button";

export function RediscoverCard({
  item,
  remaining,
  submitting,
  quotePinned = false,
  quotePinBusy = false,
  quotePinDisabled = false,
  onToggleQuotePin,
  onContinue,
  onSkip,
}: {
  readonly item: DailyReviewRediscoverItem;
  readonly remaining: number;
  readonly submitting: boolean;
  readonly quotePinned?: boolean;
  readonly quotePinBusy?: boolean;
  readonly quotePinDisabled?: boolean;
  readonly onToggleQuotePin?: () => void;
  readonly onContinue: () => void;
  readonly onSkip: () => void;
}) {
  const resolveMediaUrl = useResolvedMarkdownMedia([item.text, item.note]);
  const sourceLabel =
    item.title !== null && item.title.length > 0
      ? item.author !== null && item.author.length > 0
        ? `${item.title} · ${item.author}`
        : item.title
      : item.subject.kind === "note"
        ? "Evergreen Note"
        : "Standalone Highlight";

  return (
    <Card className="mx-auto w-full max-w-2xl">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Badge variant="evergreen">
            <BookOpen className="size-3" aria-hidden="true" />
            <span>Rediscover</span>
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
              {remaining} remaining in session
            </span>
          </div>
        </div>
        <CardTitle
          level={2}
          className="mt-2 text-sm font-medium text-muted-foreground"
        >
          <ReviewSource
            subject={item.subject}
            documentId={item.documentId}
            label={sourceLabel}
            submitting={submitting}
          />
        </CardTitle>
      </CardHeader>

      <CardContent className="flex flex-col gap-5">
        {item.subject.kind === "note" ? (
          <div className="rounded-material-base bg-background p-6 font-serif text-xl leading-relaxed text-foreground">
            <MarkdownContent
              content={item.text}
              resolveMediaUrl={resolveMediaUrl}
            />
          </div>
        ) : (
          <blockquote className="rounded-material-base bg-background p-6 font-serif text-xl leading-relaxed text-foreground">
            <PassageContent text={item.text} />
          </blockquote>
        )}

        {item.note !== null && item.note.trim().length > 0 ? (
          <div className="rounded-material-base bg-gray-alpha-100 p-4 text-sm text-muted-foreground">
            <p className="font-medium text-foreground">Your note</p>
            <MarkdownContent
              content={item.note}
              variant="compact"
              resolveMediaUrl={resolveMediaUrl}
              className="mt-1"
            />
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <p className="text-xs text-muted-foreground">
            Low-pressure revisit. Continuing records a Rediscover touch without
            changing FSRS schedules.
          </p>
          <div className="flex items-center gap-2">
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
            <Button
              type="button"
              variant="evergreen"
              aria-keyshortcuts={ariaKeyshortcuts("space")}
              disabled={submitting}
              onClick={onContinue}
            >
              <span>Continue</span>
              <ArrowRight className="size-4" aria-hidden="true" />
              <kbd
                aria-hidden="true"
                className="ml-1 rounded-sm border-0 bg-current/10 px-1.5 py-0.5 font-mono text-[10px]"
              >
                Space
              </kbd>
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
