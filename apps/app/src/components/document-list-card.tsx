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
import { RemovalButton } from "@/components/removal-dialog";
import { ProjectSuggestionsStrip } from "@/components/routing/project-suggestions-strip";
import type { DocumentItem, ProjectRoutingSuggestion } from "@/lib/api";
import { formatSourceLabel } from "@/lib/portal-m2";

export function buildDocumentReaderHref(
  documentId: string,
  fromPath?: string | undefined,
): `/documents/${string}` {
  if (fromPath === undefined || fromPath.length === 0) {
    return `/documents/${documentId}`;
  }
  return `/documents/${documentId}?from=${encodeURIComponent(fromPath)}`;
}

function brainBadgeLabel(state: Exclude<BrainState, "none">): string {
  return state === "evergreen" ? "Evergreen" : "Reference";
}

function brainBadgeVariant(
  state: Exclude<BrainState, "none">,
): "evergreen" | "primary" {
  return state === "evergreen" ? "evergreen" : "primary";
}

function DocumentCardActions({
  doc,
  showInboxAction,
  retrying,
  onRetryCache,
  onTriage,
  onDeleted,
}: {
  readonly doc: DocumentItem;
  readonly showInboxAction: boolean;
  readonly retrying: boolean;
  readonly onRetryCache?: (documentId: string) => void;
  readonly onDeleted: (id: string) => void;
  readonly onTriage: (
    documentId: string,
    patch: { readingStatus?: TriageState; brainStatus?: BrainState },
  ) => void;
}) {
  const canRetry =
    onRetryCache !== undefined &&
    doc.fetchStatus === "failed" &&
    doc.fetchError !== "blocked_target";
  return (
    <div className="flex flex-wrap items-center gap-2">
      {canRetry ? (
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
      <RemovalButton
        action={{
          kind: "delete_document",
          documentId: doc.id,
          includeHighlights: false,
        }}
        disabled={retrying}
        onApplied={() => onDeleted(doc.id)}
      />
    </div>
  );
}

export function DocumentListCard({
  doc,
  fromPath,
  showInboxAction = false,
  selected = false,
  retrying = false,
  onRetryCache,
  onTriage,
  onDeleted,
  suggestions,
  busySuggestionProjectId = null,
  onConfirmSuggestion,
  onDismissSuggestion,
}: {
  readonly doc: DocumentItem;
  readonly fromPath?: string | undefined;
  readonly showInboxAction?: boolean;
  readonly selected?: boolean;
  readonly retrying?: boolean;
  readonly onRetryCache?: (documentId: string) => void;
  readonly onDeleted: (id: string) => void;
  readonly onTriage: (
    documentId: string,
    patch: { readingStatus?: TriageState; brainStatus?: BrainState },
  ) => void;
  readonly suggestions?: readonly ProjectRoutingSuggestion[];
  readonly busySuggestionProjectId?: string | null;
  readonly onConfirmSuggestion?: (
    documentId: string,
    projectId: string,
  ) => void;
  readonly onDismissSuggestion?: (
    documentId: string,
    projectId: string,
  ) => void;
}) {
  return (
    <Card
      className="data-[selected=true]:ring-2 data-[selected=true]:ring-accent/50"
      data-selected={selected ? "true" : undefined}
    >
      <CardContent className="flex flex-col gap-3 pt-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <Link
                data-reader-row={doc.id}
                href={buildDocumentReaderHref(doc.id, fromPath)}
                className="truncate text-base font-medium text-foreground hover:underline"
              >
                {doc.title}
              </Link>
              {doc.brainStatus !== "none" ? (
                <Badge variant={brainBadgeVariant(doc.brainStatus)}>
                  {doc.brainStatus === "evergreen" ? (
                    <Sprout className="size-3" aria-hidden="true" />
                  ) : null}
                  <span>{brainBadgeLabel(doc.brainStatus)}</span>
                </Badge>
              ) : null}
              <Badge variant="outline">{formatSourceLabel(doc.kind)}</Badge>
              {doc.fetchStatus === "failed" ? (
                <Badge variant="destructive">Cache failed</Badge>
              ) : null}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
              {doc.author ? <span>{doc.author}</span> : null}
              <span>Cache: {doc.fetchStatus}</span>
              {doc.fetchStatus === "failed" && doc.fetchError ? (
                <span className="text-destructive">
                  Reason: {doc.fetchError}
                </span>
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

          <DocumentCardActions
            doc={doc}
            showInboxAction={showInboxAction}
            retrying={retrying}
            onRetryCache={onRetryCache}
            onTriage={onTriage}
            onDeleted={onDeleted}
          />
        </div>
        {suggestions !== undefined &&
        suggestions.length > 0 &&
        onConfirmSuggestion !== undefined &&
        onDismissSuggestion !== undefined ? (
          <ProjectSuggestionsStrip
            suggestions={suggestions}
            busyProjectId={busySuggestionProjectId}
            onConfirm={(projectId) => onConfirmSuggestion(doc.id, projectId)}
            onDismiss={(projectId) => onDismissSuggestion(doc.id, projectId)}
            compact
          />
        ) : null}
      </CardContent>
    </Card>
  );
}
