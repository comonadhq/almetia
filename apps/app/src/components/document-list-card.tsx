"use client";

import type { BrainState, TriageState } from "@almetia/schemas";
import { Badge, Button, Card, CardContent } from "@almetia/ui";
import {
  Archive,
  BookMarked,
  Clock,
  ExternalLink,
  Inbox,
  RefreshCw,
  Sprout,
} from "lucide-react";
import Link from "next/link";
import type { DocumentItem } from "@/lib/api";

function brainBadgeVariant(
  state: BrainState,
): "evergreen" | "primary" | "default" {
  if (state === "evergreen") return "evergreen";
  if (state === "reference") return "primary";
  return "default";
}

export function DocumentListCard({
  doc,
  showInboxAction = false,
  retrying = false,
  onRetryCache,
  onTriage,
}: {
  readonly doc: DocumentItem;
  readonly showInboxAction?: boolean;
  readonly retrying?: boolean;
  readonly onRetryCache?: (documentId: string) => void;
  readonly onTriage: (
    documentId: string,
    patch: { readingStatus?: TriageState; brainStatus?: BrainState },
  ) => void;
}) {
  return (
    <Card>
      <CardContent className="flex flex-col gap-3 pt-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href={`/documents/${doc.id}`}
              className="truncate text-base font-medium text-foreground hover:underline"
            >
              {doc.title}
            </Link>
            <Badge variant={brainBadgeVariant(doc.brainStatus)}>
              {doc.brainStatus === "evergreen" ? (
                <Sprout className="size-3" aria-hidden="true" />
              ) : null}
              <span>{doc.brainStatus}</span>
            </Badge>
            <Badge variant="outline">{doc.kind}</Badge>
            {doc.fetchStatus === "failed" ? (
              <Badge variant="destructive">Cache failed</Badge>
            ) : null}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            {doc.author ? <span>{doc.author}</span> : null}
            <span>Cache: {doc.fetchStatus}</span>
            {doc.fetchStatus === "failed" && doc.fetchError ? (
              <span className="text-destructive">Reason: {doc.fetchError}</span>
            ) : null}
            {doc.canonicalUrl ? (
              <a
                href={doc.canonicalUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 hover:text-foreground hover:underline"
              >
                <ExternalLink className="size-3" aria-hidden="true" />
                <span>Source</span>
              </a>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onRetryCache !== undefined &&
          doc.fetchStatus === "failed" &&
          doc.fetchError !== "blocked_target" ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={retrying}
              onClick={() => onRetryCache(doc.id)}
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              <span>{retrying ? "Retrying..." : "Retry cache"}</span>
            </Button>
          ) : null}
          {showInboxAction ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onTriage(doc.id, { readingStatus: "inbox" })}
            >
              <Inbox className="size-3.5" aria-hidden="true" />
              <span>Inbox</span>
            </Button>
          ) : doc.readingStatus !== "later" ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onTriage(doc.id, { readingStatus: "later" })}
            >
              <Clock className="size-3.5" aria-hidden="true" />
              <span>Later</span>
            </Button>
          ) : null}
          {doc.readingStatus !== "archived" ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => onTriage(doc.id, { readingStatus: "archived" })}
            >
              <Archive className="size-3.5" aria-hidden="true" />
              <span>Archive</span>
            </Button>
          ) : null}
          {doc.brainStatus !== "evergreen" ? (
            <Button
              type="button"
              size="sm"
              variant="evergreen"
              onClick={() => onTriage(doc.id, { brainStatus: "evergreen" })}
            >
              <BookMarked className="size-3.5" aria-hidden="true" />
              <span>Keep in Second Brain</span>
            </Button>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
