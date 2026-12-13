"use client";

import type { ProjectStatus } from "@almetia/schemas";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  toast,
} from "@almetia/ui";
import { Plus, Sparkles, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import {
  addProjectItems,
  createApiClient,
  dismissProjectSuggestion,
  type InboxRoutingItemSuggestions,
  type ProjectRoutingSuggestion,
  type RoutingCitedSource,
  suggestInboxItems,
} from "@/lib/api";
import { createLatestRequestGuard } from "@/lib/latest-request";

export function formatCitedSourceLabel(source: RoutingCitedSource): string {
  switch (source.kind) {
    case "document":
      return source.title ?? "Document";
    case "note":
      return source.title ?? "Note";
    case "highlight":
      return (
        source.documentTitle ??
        source.attributedWork ??
        source.attributedTo ??
        "Highlight"
      );
    case "project_description":
      return `${source.projectName} description`;
    default: {
      const unreachable: never = source;
      return unreachable;
    }
  }
}

function citedSourceKey(source: RoutingCitedSource): string {
  switch (source.kind) {
    case "document":
      return `doc:${source.documentId}`;
    case "highlight":
      return `hl:${source.highlightId}`;
    case "note":
      return `note:${source.noteId}`;
    case "project_description":
      return `desc:${source.projectId}`;
    default: {
      const unreachable: never = source;
      return unreachable;
    }
  }
}

export interface SuggestionConfirmLabelInput {
  readonly busy: boolean;
  readonly projectName: string;
  readonly documentTitle?: string;
}

export interface SuggestionConfirmLabel {
  readonly visibleText: string;
  readonly accessibleName: string;
}

export function formatSuggestionConfirmLabel({
  busy,
  projectName,
  documentTitle,
}: SuggestionConfirmLabelInput): SuggestionConfirmLabel {
  const visibleText = busy ? "Adding..." : "Add to Project";
  const normalizedProject = projectName.trim();
  const normalizedTitle = documentTitle?.trim() ?? "";
  const targetContext =
    normalizedTitle.length > 0 && normalizedProject.length > 0
      ? `${normalizedProject}: ${normalizedTitle}`
      : normalizedProject.length > 0
        ? normalizedProject
        : normalizedTitle;
  return {
    visibleText,
    accessibleName:
      targetContext.length > 0
        ? `${visibleText} ${targetContext}`
        : visibleText,
  };
}

export function ProjectSuggestionsStrip({
  suggestions,
  busyProjectId = null,
  onConfirm,
  onDismiss,
  compact = false,
}: {
  readonly suggestions: readonly ProjectRoutingSuggestion[];
  readonly busyProjectId?: string | null;
  readonly onConfirm: (projectId: string) => void;
  readonly onDismiss: (projectId: string) => void;
  readonly compact?: boolean;
}) {
  if (suggestions.length === 0) {
    return null;
  }

  return (
    <div
      role="group"
      className={
        compact
          ? "flex flex-col gap-2 border-t border-border/60 pt-3"
          : "flex flex-col gap-2 pt-2"
      }
      aria-label="Suggested Projects"
    >
      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <Sparkles className="size-3.5 text-foreground" aria-hidden="true" />
        <span>Suggested Projects</span>
      </div>
      <ul className="flex flex-col gap-2">
        {suggestions.map((suggestion) => {
          const isBusy = busyProjectId === suggestion.projectId;
          const confirmLabel = formatSuggestionConfirmLabel({
            busy: isBusy,
            projectName: suggestion.projectName,
          });
          return (
            <li
              key={suggestion.projectId}
              className="flex flex-col gap-2 rounded-material-small bg-muted/40 p-2.5 sm:flex-row sm:items-start sm:justify-between"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Link
                    href={`/projects/${suggestion.projectId}`}
                    className="text-xs font-medium text-foreground hover:underline"
                  >
                    {suggestion.projectName}
                  </Link>
                  {suggestion.citedSources.slice(0, 2).map((source) => (
                    <Badge key={citedSourceKey(source)} variant="outline">
                      {formatCitedSourceLabel(source)}
                    </Badge>
                  ))}
                </div>
                <p className="line-clamp-2 text-xs text-muted-foreground">
                  {suggestion.reasonSnippet}
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={isBusy}
                  aria-label={confirmLabel.accessibleName}
                  onClick={() => onConfirm(suggestion.projectId)}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  <span>{confirmLabel.visibleText}</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={isBusy}
                  aria-label={`Dismiss ${suggestion.projectName} suggestion`}
                  onClick={() => onDismiss(suggestion.projectId)}
                >
                  <X className="size-3.5" aria-hidden="true" />
                  <span>Dismiss</span>
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function ProjectSuggestedInboxCard({
  projectId,
  projectName,
  projectStatus,
  refreshKey,
  onAdded,
}: {
  readonly projectId: string;
  readonly projectName: string;
  readonly projectStatus: ProjectStatus;
  readonly refreshKey: number;
  readonly onAdded: () => Promise<void>;
}) {
  const [items, setItems] = useState<readonly InboxRoutingItemSuggestions[]>(
    [],
  );
  const [busyDocId, setBusyDocId] = useState<string | null>(null);
  const [guard] = useState(() => createLatestRequestGuard<string>(projectId));

  const loadSuggestions = useCallback(
    async (targetProjectId: string) => {
      const token = guard.begin(targetProjectId);
      if (!guard.isCurrent(token, targetProjectId)) return;
      try {
        const client = createApiClient();
        const res = await suggestInboxItems(client, {
          projectId: targetProjectId,
          limit: 5,
        });
        if (guard.isCurrent(token, targetProjectId)) {
          setItems(res.items);
        }
      } catch {
        if (guard.isCurrent(token, targetProjectId)) {
          setItems([]);
        }
      }
    },
    [guard],
  );

  useEffect(() => {
    if (projectStatus !== "active") {
      setItems([]);
      return;
    }
    guard.setActiveView(projectId);
    void loadSuggestions(projectId);
    return () => {
      guard.invalidate();
    };
  }, [guard, loadSuggestions, projectId, projectStatus, refreshKey]);

  if (projectStatus !== "active" || items.length === 0) {
    return null;
  }

  async function handleConfirm(documentId: string) {
    setBusyDocId(documentId);
    try {
      const client = createApiClient();
      await addProjectItems(client, {
        projectId,
        items: [{ kind: "document", documentId }],
      });
      setItems((prev) => prev.filter((item) => item.documentId !== documentId));
      toast.success(`Document added to ${projectName}.`);
      await onAdded();
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Could not add Inbox Document to Project.",
      );
    } finally {
      setBusyDocId((prev) => (prev === documentId ? null : prev));
    }
  }

  async function handleDismiss(documentId: string) {
    setBusyDocId(documentId);
    try {
      const client = createApiClient();
      await dismissProjectSuggestion(client, { projectId, documentId });
      setItems((prev) => prev.filter((item) => item.documentId !== documentId));
      toast.success("Suggestion dismissed.");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not dismiss suggestion.",
      );
    } finally {
      setBusyDocId((prev) => (prev === documentId ? null : prev));
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle
          level={2}
          className="flex items-center gap-2 text-sm font-medium"
        >
          <Sparkles className="size-4 text-foreground" aria-hidden="true" />
          <span>Suggested from Inbox ({items.length})</span>
        </CardTitle>
        <CardDescription>
          Explicitly link matching Inbox Documents without changing reading or
          review status.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="flex flex-col gap-3">
          {items.map((item) => {
            const match = item.suggestions[0];
            const isBusy = busyDocId === item.documentId;
            const confirmLabel = formatSuggestionConfirmLabel({
              busy: isBusy,
              projectName,
              documentTitle: item.title,
            });
            return (
              <li
                key={item.documentId}
                className="flex flex-col gap-2 rounded-material-base bg-muted/40 p-3 sm:flex-row sm:items-start sm:justify-between"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link
                      href={`/documents/${item.documentId}`}
                      className="truncate text-sm font-medium text-foreground hover:underline"
                    >
                      {item.title}
                    </Link>
                    {match !== undefined
                      ? match.citedSources.slice(0, 2).map((source) => (
                          <Badge key={citedSourceKey(source)} variant="outline">
                            {formatCitedSourceLabel(source)}
                          </Badge>
                        ))
                      : null}
                  </div>
                  {item.author ? (
                    <p className="text-xs text-muted-foreground">
                      {item.author}
                    </p>
                  ) : null}
                  {match !== undefined ? (
                    <p className="line-clamp-2 text-xs text-muted-foreground">
                      {match.reasonSnippet}
                    </p>
                  ) : null}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isBusy}
                    aria-label={confirmLabel.accessibleName}
                    onClick={() => void handleConfirm(item.documentId)}
                  >
                    <Plus className="size-3.5" aria-hidden="true" />
                    <span>{confirmLabel.visibleText}</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={isBusy}
                    aria-label={`Dismiss ${item.title} suggestion`}
                    onClick={() => void handleDismiss(item.documentId)}
                  >
                    <X className="size-3.5" aria-hidden="true" />
                    <span>Dismiss</span>
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}
