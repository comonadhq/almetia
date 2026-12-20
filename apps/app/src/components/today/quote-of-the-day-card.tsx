"use client";

import type { TodayQuote } from "@almetia/schemas";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  MarkdownContent,
  PassageContent,
} from "@almetia/ui";
import { ArrowUpRight, Pin, X } from "lucide-react";
import Link from "next/link";
import { resolveTodayQuoteCard } from "@/lib/today-view";
import { useResolvedMarkdownMedia } from "@/lib/use-resolved-media";

export function QuoteOfTheDayCard({
  quote,
  clearing,
  errorMessage,
  onClear,
}: {
  readonly quote: TodayQuote;
  readonly clearing: boolean;
  readonly errorMessage: string | null;
  readonly onClear: () => void;
}) {
  const card = resolveTodayQuoteCard(quote);
  const mediaSources =
    quote.kind === "note" ? [quote.bodyMarkdown] : [quote.note];
  const resolveMediaUrl = useResolvedMarkdownMedia(mediaSources);
  const noteHasBody =
    quote.kind === "note" && quote.bodyMarkdown.trim().length > 0;
  const clearVisibleLabel = clearing ? "Clearing..." : "Clear";

  return (
    <section
      aria-labelledby="today-quote-heading"
      className="flex min-w-0 flex-col gap-3"
    >
      <Card className="min-w-0 overflow-hidden">
        <CardHeader className="pb-3">
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h2
                id="today-quote-heading"
                className="inline-flex items-center gap-1.5 text-sm font-semibold tracking-tight text-foreground"
              >
                <Pin
                  className="size-3.5 shrink-0 text-evergreen"
                  aria-hidden="true"
                />
                <span>Quote of the Day</span>
              </h2>
              <Badge variant="evergreen">{card.kindLabel}</Badge>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="shrink-0 data-disabled:opacity-50"
              data-quote-action="clear"
              disabled={clearing}
              focusableWhenDisabled
              aria-label={`${clearVisibleLabel} Quote of the Day`}
              onClick={onClear}
            >
              <X className="size-3.5" aria-hidden="true" />
              <span>{clearVisibleLabel}</span>
            </Button>
          </div>
        </CardHeader>

        <CardContent className="flex min-w-0 flex-col gap-3">
          {quote.kind === "highlight" ? (
            <>
              <blockquote className="min-w-0 rounded-material-small bg-highlight px-4 py-3 font-serif text-base leading-relaxed text-highlight-foreground sm:text-lg">
                <p className="line-clamp-5 break-words">
                  <PassageContent text={quote.text} />
                </p>
              </blockquote>
              {quote.note !== null && quote.note.trim().length > 0 ? (
                <MarkdownContent
                  content={quote.note}
                  variant="compact"
                  resolveMediaUrl={resolveMediaUrl}
                  className="line-clamp-3 min-w-0 break-words text-xs text-muted-foreground"
                />
              ) : null}
            </>
          ) : (
            <div className="flex min-w-0 flex-col gap-2">
              <p className="min-w-0 break-words font-serif text-base font-medium leading-snug text-foreground sm:text-lg">
                {quote.title.trim().length > 0
                  ? quote.title
                  : "Untitled Evergreen Note"}
              </p>
              {noteHasBody ? (
                <MarkdownContent
                  content={quote.bodyMarkdown}
                  variant="compact"
                  resolveMediaUrl={resolveMediaUrl}
                  className="line-clamp-5 min-w-0 break-words text-sm text-muted-foreground"
                />
              ) : null}
            </div>
          )}

          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 pt-1">
            {card.attribution !== null ? (
              <p className="min-w-0 truncate text-xs text-muted-foreground">
                {card.attribution}
              </p>
            ) : (
              <span />
            )}
            <Link
              href={card.href}
              data-reader-row="quote"
              data-quote-action="source"
              className="inline-flex max-w-full min-w-0 items-center gap-1 text-xs font-medium text-accent hover:underline"
            >
              <span className="truncate">{card.linkLabel}</span>
              <ArrowUpRight className="size-3.5 shrink-0" aria-hidden="true" />
            </Link>
          </div>

          {errorMessage !== null ? (
            <p role="alert" className="text-xs text-destructive">
              {errorMessage}
            </p>
          ) : null}
        </CardContent>
      </Card>
    </section>
  );
}
