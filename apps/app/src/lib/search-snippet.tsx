import { buildDocumentReaderHref } from "@/components/document-list-card";
import { passageHref, type PassageHref } from "./passage";
import type {
  LibrarySearchEntityKind,
  LibrarySearchHit,
  LibrarySearchMatchedIn,
  LibrarySearchSignal,
} from "@almetia/schemas";

export interface SnippetSegment {
  readonly start: number;
  readonly text: string;
  readonly marked: boolean;
}

const MARK_OPEN = "<mark>";
const MARK_CLOSE = "</mark>";
const MARK_TOKEN = /<mark>|<\/mark>/g;
const SNIPPET_ENTITY = /&(amp|lt|gt);/g;

function decodeSnippetEntities(text: string): string {
  return text.replace(SNIPPET_ENTITY, (match, entity: string) => {
    switch (entity) {
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "amp":
        return "&";
      default:
        return match;
    }
  });
}

export function parseSnippetMarks(snippet: string): readonly SnippetSegment[] {
  const segments: SnippetSegment[] = [];
  let marked = false;
  let cursor = 0;
  let pending = "";
  let pendingStart = 0;

  const flush = (nextStart: number) => {
    if (pending.length > 0) {
      segments.push({
        start: pendingStart,
        text: decodeSnippetEntities(pending),
        marked,
      });
    }
    pending = "";
    pendingStart = nextStart;
  };

  for (const match of snippet.matchAll(MARK_TOKEN)) {
    const token = match[0];
    const index = match.index;
    pending += snippet.slice(cursor, index);
    cursor = index + token.length;
    const toggles =
      (token === MARK_OPEN && !marked) || (token === MARK_CLOSE && marked);
    if (toggles) {
      flush(cursor);
      marked = !marked;
    } else {
      pending += token;
    }
  }
  pending += snippet.slice(cursor);
  flush(snippet.length);
  return segments;
}

export function SearchSnippet({
  snippet,
  className,
}: {
  readonly snippet: string;
  readonly className?: string;
}) {
  return (
    <span className={className}>
      {parseSnippetMarks(snippet).map((segment) =>
        segment.marked ? (
          <mark
            key={segment.start}
            className="rounded-xs bg-accent/25 px-0.5 text-foreground"
          >
            {segment.text}
          </mark>
        ) : (
          <span key={segment.start}>{segment.text}</span>
        ),
      )}
    </span>
  );
}

export function plainSnippetText(snippet: string): string {
  return parseSnippetMarks(snippet)
    .map((segment) => segment.text)
    .join("");
}

export type LibraryHitHref = PassageHref | `/notes/${string}`;

export function libraryRowKey(hit: LibrarySearchHit): string {
  return hit.kind === "document" ? hit.id : `${hit.kind}:${hit.id}`;
}

export function libraryHitHref(
  hit: LibrarySearchHit,
  from: string,
): LibraryHitHref {
  switch (hit.kind) {
    case "document":
      return buildDocumentReaderHref(hit.id, from);
    case "highlight":
      return passageHref(
        { id: hit.id, documentId: hit.citation.documentId },
        from,
      );
    case "note":
      return `/notes/${hit.id}`;
    default: {
      const unreachable: never = hit;
      return unreachable;
    }
  }
}

export const LIBRARY_KIND_LABEL = {
  document: "Document",
  highlight: "Highlight",
  note: "Note",
} as const satisfies Record<LibrarySearchEntityKind, string>;

export const LIBRARY_SIGNAL_LABEL = {
  fts: "Exact",
  vector: "Semantic",
} as const satisfies Record<LibrarySearchSignal, string>;

export const LIBRARY_MATCHED_IN_LABEL = {
  title: "Title",
  body: "Body",
  highlight: "Highlight",
  note: "Note",
} as const satisfies Record<LibrarySearchMatchedIn, string>;

export function libraryHitTitle(hit: LibrarySearchHit): string {
  if (hit.title !== null && hit.title.trim().length > 0) return hit.title;
  const preview = plainSnippetText(hit.snippet).trim();
  if (preview.length > 0) {
    return preview.length > 80 ? `${preview.slice(0, 79)}…` : preview;
  }
  return `Untitled ${LIBRARY_KIND_LABEL[hit.kind]}`;
}
