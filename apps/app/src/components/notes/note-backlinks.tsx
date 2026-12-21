"use client";

import {
  Badge,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  HoverCard,
  HoverCardArrow,
  HoverCardContent,
  HoverCardTrigger,
  MarkdownContent,
} from "@almetia/ui";
import { ArrowUpLeft } from "lucide-react";
import type { NoteBacklinkDto } from "@/lib/api";
import { useResolvedMarkdownMedia } from "@/lib/use-resolved-media";
import { resolveNoteLinks } from "./note-links";

export function relationBadgeVariant(
  relation: NoteBacklinkDto["relation"],
): "default" | "evergreen" | "destructive" | "primary" {
  switch (relation) {
    case "supports":
      return "evergreen";
    case "contradicts":
      return "destructive";
    case "related_ai":
      return "primary";
    case "backlink":
      return "default";
    default: {
      const unhandled: never = relation;
      return unhandled;
    }
  }
}

export function formatRelationLabel(
  relation: NoteBacklinkDto["relation"],
): string {
  switch (relation) {
    case "supports":
      return "Supports";
    case "contradicts":
      return "Contradicts";
    case "related_ai":
      return "Related (AI)";
    case "backlink":
      return "Backlink";
    default: {
      const unhandled: never = relation;
      return unhandled;
    }
  }
}

export function NoteBacklinks({
  backlinks,
  loading = false,
  openInNewTab = false,
}: {
  readonly backlinks: readonly NoteBacklinkDto[];
  readonly loading?: boolean;
  readonly openInNewTab?: boolean;
}) {
  const resolveMediaUrl = useResolvedMarkdownMedia(
    backlinks.map((item) => item.excerpt),
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle
          level={2}
          className="flex items-center justify-between gap-2 text-sm"
        >
          <span className="inline-flex items-center gap-1.5">
            <ArrowUpLeft
              className="size-4 text-muted-foreground"
              aria-hidden="true"
            />
            <span>Backlinks ({backlinks.length})</span>
          </span>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {loading ? (
          <p className="text-xs text-muted-foreground">Loading backlinks...</p>
        ) : backlinks.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No Evergreen Notes cite this Note yet. Mention it with @ in another
            Note to create a backlink.
          </p>
        ) : (
          <ul className="flex flex-col gap-3">
            {backlinks.map((item) => (
              <li
                key={item.linkId}
                className="rounded-material-base border border-gray-alpha-200 bg-background-subtle p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <HoverCard delay={200} closeDelay={100}>
                    <HoverCardTrigger
                      href={`/notes/${item.fromNoteId}`}
                      target={openInNewTab ? "_blank" : undefined}
                      rel={openInNewTab ? "noopener noreferrer" : undefined}
                      className="text-sm font-medium text-foreground underline-offset-4 hover:underline"
                    >
                      {item.fromNoteTitle}
                    </HoverCardTrigger>
                    <HoverCardContent className="max-w-xs">
                      <HoverCardArrow />
                      <div className="flex flex-col gap-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-foreground">
                            {item.fromNoteTitle}
                          </span>
                          <Badge variant={relationBadgeVariant(item.relation)}>
                            {formatRelationLabel(item.relation)}
                          </Badge>
                        </div>
                        <p className="font-mono text-[11px] text-muted-foreground">
                          /{item.fromNoteSlug}
                        </p>
                        {item.excerpt.length > 0 ? (
                          <MarkdownContent
                            content={item.excerpt}
                            resolveAlmetiaLink={resolveNoteLinks(
                              item.fromNoteId,
                              openInNewTab,
                            )}
                            variant="compact"
                            resolveMediaUrl={resolveMediaUrl}
                            className="text-xs leading-relaxed text-muted-foreground"
                          />
                        ) : null}
                      </div>
                    </HoverCardContent>
                  </HoverCard>
                  <Badge variant={relationBadgeVariant(item.relation)}>
                    {formatRelationLabel(item.relation)}
                  </Badge>
                </div>
                {item.excerpt.length > 0 ? (
                  <MarkdownContent
                    content={item.excerpt}
                    resolveAlmetiaLink={resolveNoteLinks(
                      item.fromNoteId,
                      openInNewTab,
                    )}
                    variant="compact"
                    resolveMediaUrl={resolveMediaUrl}
                    className="mt-1.5 line-clamp-3 text-xs leading-relaxed text-muted-foreground"
                  />
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
