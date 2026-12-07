"use client";

import {
  Badge,
  Button,
  buttonVariants,
  Card,
  CardContent,
  EmptyState,
  Field,
  FieldLabel,
  Input,
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  toast,
} from "@almetia/ui";
import { BookText, Search, Sprout } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { buildDocumentReaderHref } from "@/components/document-list-card";
import {
  createApiClient,
  listProjects,
  type ProjectSummary,
  type SearchHitItem,
  searchBrain,
} from "@/lib/api";
import {
  createLatestRequestGuard,
  selectViewItems,
  switchViewItems,
  type ViewItems,
} from "@/lib/latest-request";
import { formatSourceLabel } from "@/lib/portal-m2";

function buildSearchViewKey(
  trimmedQuery: string,
  scope: "evergreen" | "all",
  projectId: string,
): string {
  return `${trimmedQuery}::${scope}::${projectId}`;
}

function SearchResultsSkeleton() {
  return (
    <div
      className="flex flex-col gap-3"
      aria-busy="true"
      aria-label="Searching knowledge"
    >
      <Card>
        <CardContent className="flex flex-col gap-2 pt-4">
          <Skeleton className="h-4 w-56" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-3/4" />
        </CardContent>
      </Card>
      <Card>
        <CardContent className="flex flex-col gap-2 pt-4">
          <Skeleton className="h-4 w-44" />
          <Skeleton className="h-4 w-full" />
        </CardContent>
      </Card>
    </div>
  );
}

function formatSearchSource(source: string): string {
  const normalized = source.trim().toLowerCase();
  if (normalized === "fts") return "Exact";
  if (
    normalized === "vector" ||
    normalized === "semantic" ||
    normalized === "pgvector"
  ) {
    return "Semantic";
  }
  if (normalized === "hybrid") return "Exact + Semantic";
  return formatSourceLabel(source);
}

export default function SearchPage() {
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"evergreen" | "all">("evergreen");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [projects, setProjects] = useState<readonly ProjectSummary[]>([]);
  const [activeSearchKey, setActiveSearchKey] = useState<string>("");
  const [loadedHits, setLoadedHits] = useState<
    ViewItems<string, SearchHitItem>
  >({ view: "", items: [] });
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState(false);

  const [searchGuard] = useState(() => createLatestRequestGuard<string>(""));

  useEffect(() => {
    let active = true;
    async function loadFilterProjects() {
      try {
        const client = createApiClient();
        const res = await listProjects(client, { limit: 100 });
        if (active) {
          setProjects(res.projects);
        }
      } catch {
        if (active) {
          setProjects([]);
        }
      }
    }
    void loadFilterProjects();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    return () => {
      searchGuard.invalidate();
    };
  }, [searchGuard]);

  const executeSearch = useCallback(
    async (
      rawQuery: string,
      nextScope: "evergreen" | "all",
      nextProjectFilter: string,
    ) => {
      const trimmed = rawQuery.trim();
      const viewKey = buildSearchViewKey(trimmed, nextScope, nextProjectFilter);
      searchGuard.setActiveView(viewKey);
      setActiveSearchKey(viewKey);
      setLoadedHits((prev) => switchViewItems(prev, viewKey));

      if (trimmed.length === 0) {
        setSearching(false);
        setSearched(false);
        return;
      }

      const token = searchGuard.begin(viewKey);
      if (!searchGuard.isCurrent(token, viewKey)) {
        return;
      }

      setSearching(true);
      try {
        const client = createApiClient();
        const res = await searchBrain(client, {
          query: trimmed,
          scope: nextScope,
          ...(nextProjectFilter !== "all"
            ? { projectId: nextProjectFilter }
            : {}),
        });
        if (searchGuard.isCurrent(token, viewKey)) {
          setLoadedHits({ view: viewKey, items: res.hits });
          setSearched(true);
        }
      } catch (err) {
        if (searchGuard.isCurrent(token, viewKey)) {
          toast.error(err instanceof Error ? err.message : "Search failed.");
        }
      } finally {
        setSearching((prev) =>
          searchGuard.isCurrent(token, viewKey) ? false : prev,
        );
      }
    },
    [searchGuard],
  );

  async function handleSearch(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await executeSearch(query, scope, projectFilter);
  }

  const hits = selectViewItems(loadedHits, activeSearchKey);
  const projectFilterItems = [
    { value: "all", label: "All Projects" },
    ...projects.map((project) => ({
      value: project.id,
      label: project.name,
    })),
  ];

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Search
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Search across your Evergreen knowledge, Highlights, Documents,
            Projects, and Notes.
          </p>
        </div>
        <Link
          href="/notes"
          className={buttonVariants({ variant: "outline", size: "sm" })}
        >
          <BookText className="size-3.5" aria-hidden="true" />
          <span>Open Notes</span>
        </Link>
      </header>

      <section className="flex flex-col gap-4">
        <Card>
          <CardContent className="flex flex-col gap-4 pt-5">
            <form
              onSubmit={(event) => void handleSearch(event)}
              className="flex flex-col gap-2 sm:flex-row sm:items-end"
            >
              <Field className="min-w-0 flex-1">
                <FieldLabel>Search query</FieldLabel>
                <Input
                  value={query}
                  onValueChange={setQuery}
                  placeholder="Search highlights, books, and evergreen notes..."
                />
              </Field>
              <Button type="submit" disabled={searching}>
                <Search className="size-4" aria-hidden="true" />
                <span>{searching ? "Searching..." : "Search"}</span>
              </Button>
            </form>

            <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
              <Field>
                <FieldLabel>Search scope</FieldLabel>
                <SegmentedControl
                  value={scope}
                  onValueChange={(next) => {
                    if (next === "evergreen" || next === "all") {
                      setScope(next);
                      void executeSearch(query, next, projectFilter);
                    }
                  }}
                >
                  <SegmentedControlIndicator />
                  <SegmentedControlItem value="evergreen">
                    <Sprout className="size-3.5" aria-hidden="true" />
                    <span>Evergreen Only</span>
                  </SegmentedControlItem>
                  <SegmentedControlItem value="all">
                    <span>Include Inbox &amp; Later</span>
                  </SegmentedControlItem>
                </SegmentedControl>
              </Field>

              <Field className="sm:w-56">
                <FieldLabel>Project filter</FieldLabel>
                <Select
                  items={projectFilterItems}
                  value={projectFilter}
                  onValueChange={(next) => {
                    if (typeof next === "string") {
                      setProjectFilter(next);
                      void executeSearch(query, scope, next);
                    }
                  }}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {projectFilterItems.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>
          </CardContent>
        </Card>

        {searching ? (
          <SearchResultsSkeleton />
        ) : searched && hits.length === 0 ? (
          <EmptyState
            title="No matching passages"
            description="Try another query, clear the Project filter, or widen scope to include unread Inbox and Later links."
          />
        ) : (
          <ul className="flex flex-col gap-3">
            {hits.map((hit) => (
              <li key={hit.chunkId}>
                <Card>
                  <CardContent className="flex flex-col gap-2 pt-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      {hit.documentId !== null ? (
                        <Link
                          href={buildDocumentReaderHref(
                            hit.documentId,
                            "/search",
                          )}
                          className="text-sm font-semibold text-foreground hover:underline"
                        >
                          {hit.title ?? "Untitled Document"}
                        </Link>
                      ) : hit.highlightId !== null ? (
                        <Link
                          href={`/highlights?edit=${encodeURIComponent(hit.highlightId)}`}
                          className="text-sm font-semibold text-foreground hover:underline"
                        >
                          {hit.title ?? "Standalone Highlight"}
                        </Link>
                      ) : hit.noteId !== null ? (
                        <Link
                          href={`/notes/${hit.noteId}`}
                          className="text-sm font-semibold text-foreground hover:underline"
                        >
                          {hit.title ?? "Evergreen Note"}
                        </Link>
                      ) : (
                        <p className="text-sm font-semibold text-foreground">
                          {hit.title ?? "Untitled passage"}
                        </p>
                      )}
                      <div className="flex gap-1">
                        {hit.sources.map((src) => (
                          <Badge key={src} variant="primary">
                            {formatSearchSource(src)}
                          </Badge>
                        ))}
                      </div>
                    </div>
                    <p className="text-sm leading-relaxed text-muted-foreground">
                      {hit.content}
                    </p>
                  </CardContent>
                </Card>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
