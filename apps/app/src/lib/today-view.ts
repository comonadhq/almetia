import {
  type CaptureEventSummary,
  countTodayReview,
  type ReviewEventInput,
  type TodayDocument,
  type TodayHighlight,
  type TodayProject,
  type TodayQuote,
  type TodayReviewCounts,
  type TodaySummary,
} from "@almetia/schemas";
import { buildDocumentReaderHref } from "@/components/document-list-card";

export type TodayQuoteHref =
  `/documents/${string}` | `/highlights?edit=${string}` | `/notes/${string}`;

export interface TodayQuoteCardModel {
  readonly kind: TodayQuote["kind"];
  readonly kindLabel:
    "Document Highlight" | "Standalone Highlight" | "Evergreen Note";
  readonly href: TodayQuoteHref;
  readonly linkLabel: string;
  readonly attribution: string | null;
}

export interface TodayViewModel {
  readonly generatedAt: string;
  readonly quoteOfTheDay: TodayQuote | null;
  readonly review: TodayReviewCounts;
  readonly inboxCount: number;
  readonly inboxItems: readonly TodayDocument[];
  readonly continueReading: readonly TodayDocument[];
  readonly recentHighlights: readonly TodayHighlight[];
  readonly projects: readonly TodayProject[];
  readonly recentCaptures: readonly CaptureEventSummary[];
}

function trimToNull(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function joinUniqueAttribution(
  parts: readonly (string | null)[],
): string | null {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of parts) {
    const cleaned = trimToNull(raw);
    if (cleaned !== null && !seen.has(cleaned)) {
      seen.add(cleaned);
      unique.push(cleaned);
    }
  }
  return unique.length > 0 ? unique.join(" · ") : null;
}

export function resolveTodayQuoteCard(quote: TodayQuote): TodayQuoteCardModel {
  switch (quote.kind) {
    case "highlight": {
      if (quote.documentId !== null) {
        const title = trimToNull(quote.sourceTitle);
        const author = trimToNull(quote.author);
        return {
          kind: "highlight",
          kindLabel: "Document Highlight",
          href: buildDocumentReaderHref(quote.documentId, "/"),
          linkLabel: "Open Document",
          attribution: joinUniqueAttribution([title, author]),
        };
      }
      const work = trimToNull(quote.sourceTitle ?? quote.attributedWork);
      const person = trimToNull(quote.author ?? quote.attributedTo);
      return {
        kind: "highlight",
        kindLabel: "Standalone Highlight",
        href: `/highlights?edit=${encodeURIComponent(quote.subject.highlightId)}`,
        linkLabel: "Open Highlight",
        attribution: joinUniqueAttribution([work, person]),
      };
    }
    case "note": {
      return {
        kind: "note",
        kindLabel: "Evergreen Note",
        href: `/notes/${encodeURIComponent(quote.subject.noteId)}`,
        linkLabel: "Open Evergreen Note",
        attribution: null,
      };
    }
    default: {
      const unhandled: never = quote;
      return unhandled;
    }
  }
}

export function normalizeTodayView(
  summary: TodaySummary,
  queuedEvents: readonly ReviewEventInput[] = [],
): TodayViewModel {
  return {
    generatedAt: summary.generatedAt,
    quoteOfTheDay: summary.quoteOfTheDay,
    review: countTodayReview(summary.review, queuedEvents),
    inboxCount: summary.inbox.count,
    inboxItems: summary.inbox.items,
    continueReading: summary.continueReading,
    recentHighlights: summary.recentHighlights,
    projects: summary.projects,
    recentCaptures: summary.recentCaptures,
  };
}
