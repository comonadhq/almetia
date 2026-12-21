"use client";

import {
  useReaderReturn,
  useRestoreReaderRow,
} from "@/components/reader/reader-return";

import {
  type BrainState,
  DEFAULT_LIBRARY_READING_STATUSES,
  type LibrarySearchEntityKind,
  LibrarySearchEntityKindSchema,
  type LibrarySearchMode,
  type TriageState,
} from "@almetia/schemas";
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
  Toggle,
  ToggleGroup,
  toast,
} from "@almetia/ui";
import {
  type Learning,
  LearningControls,
  useLearning,
} from "@/components/review/learning-controls";
import { RemovalButton } from "@/components/removal-dialog";
import { useProjectOptions } from "@/lib/use-project-options";
import { BookText, Search } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  type FormEvent,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ApiClientError,
  createApiClient,
  type LibrarySearchClientInput,
  type LibrarySearchHitItem,
  type LibrarySearchResponse,
  type ProjectSummary,
  searchLibrary,
} from "@/lib/api";
import {
  LIBRARY_KIND_LABEL,
  LIBRARY_MATCHED_IN_LABEL,
  LIBRARY_SIGNAL_LABEL,
  libraryHitHref,
  libraryHitTitle,
  libraryRowKey,
  plainSnippetText,
  SearchSnippet,
} from "@/lib/search-snippet";

const PAGE_SIZE = 20;
const ALL_PROJECTS = "all";

const READING_SCOPES = {
  default: {
    label: "Inbox, Later, Archived",
    statuses: DEFAULT_LIBRARY_READING_STATUSES,
  },
  inbox: { label: "Inbox only", statuses: ["inbox"] },
  later: { label: "Later only", statuses: ["later"] },
  archived: { label: "Archived only", statuses: ["archived"] },
  discarded: {
    label: "Include Discarded",
    statuses: [...DEFAULT_LIBRARY_READING_STATUSES, "discarded"],
  },
} as const satisfies Record<
  string,
  { readonly label: string; readonly statuses: readonly TriageState[] }
>;
type ReadingScope = keyof typeof READING_SCOPES;

const BRAIN_SCOPES = {
  all: { label: "All Brain States", statuses: null },
  evergreen: { label: "Evergreen", statuses: ["evergreen"] },
  reference: { label: "Reference", statuses: ["reference"] },
  none: { label: "Unread", statuses: ["none"] },
} as const satisfies Record<
  string,
  {
    readonly label: string;
    readonly statuses: readonly BrainState[] | null;
  }
>;
type BrainScope = keyof typeof BRAIN_SCOPES;

const TYPE_LABEL = {
  document: "Documents",
  highlight: "Highlights",
  note: "Notes",
} as const satisfies Record<LibrarySearchEntityKind, string>;

const READING_SCOPE_ITEMS = (
  Object.keys(READING_SCOPES) satisfies string[]
).flatMap((value) =>
  isReadingScope(value) ? [{ value, label: READING_SCOPES[value].label }] : [],
);
const BRAIN_SCOPE_ITEMS = (
  Object.keys(BRAIN_SCOPES) satisfies string[]
).flatMap((value) =>
  isBrainScope(value) ? [{ value, label: BRAIN_SCOPES[value].label }] : [],
);

function isReadingScope(value: unknown): value is ReadingScope {
  return typeof value === "string" && Object.hasOwn(READING_SCOPES, value);
}

function isBrainScope(value: unknown): value is BrainScope {
  return typeof value === "string" && Object.hasOwn(BRAIN_SCOPES, value);
}

function isSearchMode(value: unknown): value is LibrarySearchMode {
  return value === "hybrid" || value === "lexical";
}

export interface SearchFilters {
  readonly types: readonly LibrarySearchEntityKind[];
  readonly mode: LibrarySearchMode;
  readonly projectId: string;
  readonly readingScope: ReadingScope;
  readonly brainScope: BrainScope;
}

const DEFAULT_FILTERS: SearchFilters = {
  types: [],
  mode: "hybrid",
  projectId: ALL_PROJECTS,
  readingScope: "default",
  brainScope: "all",
};

function buildLibrarySearchInput(
  query: string,
  filters: SearchFilters,
  cursor?: string,
): LibrarySearchClientInput {
  const brainStatuses = BRAIN_SCOPES[filters.brainScope].statuses;
  return {
    query,
    mode: filters.mode,
    readingStatuses: [...READING_SCOPES[filters.readingScope].statuses],
    limit: PAGE_SIZE,
    ...(filters.types.length > 0 ? { types: [...filters.types] } : {}),
    ...(filters.projectId !== ALL_PROJECTS
      ? { projectIds: [filters.projectId] }
      : {}),
    ...(brainStatuses !== null ? { brainStatuses: [...brainStatuses] } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  };
}

type SearchResults =
  | { readonly status: "idle" }
  | {
      readonly status: "ready";
      readonly key: string;
      readonly response: LibrarySearchResponse;
      readonly loadMoreError: string | null;
    }
  | {
      readonly status: "error";
      readonly key: string;
      readonly message: string;
    };

function appendUniqueHits(
  current: readonly LibrarySearchHitItem[],
  next: readonly LibrarySearchHitItem[],
): LibrarySearchHitItem[] {
  const seen = new Set(current.map(libraryRowKey));
  return [...current, ...next.filter((hit) => !seen.has(libraryRowKey(hit)))];
}

function errorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiClientError) {
    if (cause.status === 401 || cause.status === 403) {
      return "You are not authorized to search this library.";
    }
    if (cause.status === 400) {
      return "Check your search query and filters and try again.";
    }
    if (cause.status === 429) {
      return "Too many searches right now. Wait a moment and try again.";
    }
    return fallback;
  }
  return fallback;
}

function SearchResultsSkeleton() {
  return (
    <div
      className="flex flex-col gap-3"
      aria-busy="true"
      aria-label="Searching library"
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

function SearchHitCard({
  hit,
  from,
  learning,
  onDeleted,
}: {
  readonly learning: Learning;
  readonly onDeleted: (key: string) => void;
  readonly hit: LibrarySearchHitItem;
  readonly from: string;
}) {
  const subject =
    hit.kind === "document"
      ? null
      : hit.kind === "highlight"
        ? { kind: hit.kind, highlightId: hit.id }
        : { kind: hit.kind, noteId: hit.id };
  if (hit.appUrl === null)
    return (
      <p className="px-4 py-3 text-sm text-muted-foreground">
        This result is no longer available.
      </p>
    );
  return (
    <Card>
      <CardContent className="flex min-w-0 flex-col gap-2 pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Badge className="shrink-0">{LIBRARY_KIND_LABEL[hit.kind]}</Badge>
            <Link
              aria-label={
                hit.kind === "highlight" &&
                hit.title?.trim() &&
                hit.snippet &&
                !hit.snippetMasked
                  ? `${hit.title} · ${plainSnippetText(hit.snippet)}`
                  : undefined
              }
              data-search-result={hit.kind}
              data-reader-row={libraryRowKey(hit)}
              href={libraryHitHref(hit, from)}
              className="truncate text-sm font-semibold text-foreground hover:underline"
            >
              {libraryHitTitle(hit)}
            </Link>
          </div>
          <div className="flex gap-1">
            {hit.sources.map((source) => (
              <Badge key={source} variant="primary">
                {LIBRARY_SIGNAL_LABEL[source]}
              </Badge>
            ))}
          </div>
        </div>
        <p className="break-words text-sm leading-relaxed text-muted-foreground">
          <SearchSnippet snippet={hit.snippet} />
        </p>
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>
            Matched in{" "}
            {hit.matchedIn
              .map((place) => LIBRARY_MATCHED_IN_LABEL[place])
              .join(", ")}
          </span>
          {hit.snippetMasked ? (
            <Badge variant="default">Source text hidden</Badge>
          ) : null}
        </p>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {subject && (
            <LearningControls learning={learning} subject={subject} compact />
          )}
          <RemovalButton
            action={
              hit.kind === "document"
                ? {
                    kind: "delete_document",
                    documentId: hit.id,
                    includeHighlights: false,
                  }
                : hit.kind === "highlight"
                  ? { kind: "delete_highlight", highlightId: hit.id }
                  : { kind: "delete_note", noteId: hit.id }
            }
            onApplied={() => onDeleted(libraryRowKey(hit))}
          />
        </div>
      </CardContent>
    </Card>
  );
}

const STALE_CURSOR_MESSAGE =
  "These results changed since the last page. Run the search again to see fresh results.";

type CurrentResults = Exclude<SearchResults, { readonly status: "idle" }>;

function useLibrarySearch(
  activeQuery: string,
  filters: SearchFilters,
  runCount: number,
) {
  const [results, setResults] = useState<SearchResults>({ status: "idle" });
  const [loadingMoreKey, setLoadingMoreKey] = useState<string | null>(null);
  const loadMoreRef = useRef<AbortController | null>(null);
  const searchKey = JSON.stringify([activeQuery, filters, runCount]);

  useEffect(() => {
    if (activeQuery.length === 0) return;
    const controller = new AbortController();
    void searchLibrary(
      createApiClient(),
      buildLibrarySearchInput(activeQuery, filters),
      { signal: controller.signal },
    ).then(
      (response) => {
        if (controller.signal.aborted) return;
        setResults({
          status: "ready",
          key: searchKey,
          response,
          loadMoreError: null,
        });
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        const message = errorMessage(cause, "Search failed.");
        setResults({ status: "error", key: searchKey, message });
        toast.error(message);
      },
    );
    return () => {
      controller.abort();
      loadMoreRef.current?.abort();
    };
  }, [activeQuery, filters, searchKey]);

  const current: CurrentResults | null =
    activeQuery.length > 0 &&
    results.status !== "idle" &&
    results.key === searchKey
      ? results
      : null;

  async function loadMore() {
    if (current?.status !== "ready") return;
    const cursor = current.response.nextCursor;
    if (cursor === null) return;
    const key = current.key;
    loadMoreRef.current?.abort();
    const controller = new AbortController();
    loadMoreRef.current = controller;
    setLoadingMoreKey(key);
    try {
      const page = await searchLibrary(
        createApiClient(),
        buildLibrarySearchInput(activeQuery, filters, cursor),
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      setResults((prev) =>
        prev.status === "ready" &&
        prev.key === key &&
        prev.response.nextCursor === cursor
          ? {
              ...prev,
              loadMoreError: null,
              response: {
                ...prev.response,
                hits: appendUniqueHits(prev.response.hits, page.hits),
                nextCursor: page.nextCursor,
              },
            }
          : prev,
      );
    } catch (cause) {
      if (controller.signal.aborted) return;
      const message =
        cause instanceof ApiClientError && cause.status === 400
          ? STALE_CURSOR_MESSAGE
          : errorMessage(cause, "Could not load more results.");
      setResults((prev) =>
        prev.status === "ready" && prev.key === key
          ? { ...prev, loadMoreError: message }
          : prev,
      );
    } finally {
      if (loadMoreRef.current === controller) loadMoreRef.current = null;
      setLoadingMoreKey((prev) => (prev === key ? null : prev));
    }
  }

  return {
    current,
    searching: activeQuery.length > 0 && current === null,
    loadingMore: loadingMoreKey === searchKey,
    loadMore,
  };
}

function FilterSelect<Value extends string>({
  label,
  items,
  value,
  accepts,
  onChange,
}: {
  readonly label: string;
  readonly items: readonly { readonly value: Value; readonly label: string }[];
  readonly value: Value;
  readonly accepts: (next: unknown) => next is Value;
  readonly onChange: (next: Value) => void;
}) {
  return (
    <Field>
      <FieldLabel>{label}</FieldLabel>
      <Select
        items={[...items]}
        value={value}
        onValueChange={(next) => {
          if (accepts(next)) onChange(next);
        }}
      >
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {items.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

function SearchFiltersPanel({
  filters,
  projects,
  onChange,
}: {
  readonly filters: SearchFilters;
  readonly projects: readonly ProjectSummary[];
  readonly onChange: (patch: Partial<SearchFilters>) => void;
}) {
  const projectItems = [
    { value: ALL_PROJECTS, label: "All Projects" },
    ...projects.map((project) => ({ value: project.id, label: project.name })),
  ];
  const projectIds = new Set(projectItems.map((item) => item.value));
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <Field>
        <FieldLabel>Search mode</FieldLabel>
        <SegmentedControl
          value={filters.mode}
          onValueChange={(next) => {
            if (isSearchMode(next)) onChange({ mode: next });
          }}
        >
          <SegmentedControlIndicator />
          <SegmentedControlItem value="hybrid">Hybrid</SegmentedControlItem>
          <SegmentedControlItem value="lexical">Exact</SegmentedControlItem>
        </SegmentedControl>
      </Field>

      <fieldset className="flex flex-col gap-1.5">
        <legend className="mb-1.5 text-sm font-medium">Result types</legend>
        <ToggleGroup
          multiple
          aria-label="Result types"
          className="flex flex-wrap"
          value={[...filters.types]}
          onValueChange={(value) => {
            const selected = new Set(value);
            onChange({
              types: LibrarySearchEntityKindSchema.options.filter((kind) =>
                selected.has(kind),
              ),
            });
          }}
        >
          {LibrarySearchEntityKindSchema.options.map((kind) => (
            <Toggle key={kind} value={kind}>
              {TYPE_LABEL[kind]}
            </Toggle>
          ))}
        </ToggleGroup>
      </fieldset>

      <FilterSelect
        label="Project filter"
        items={projectItems}
        value={filters.projectId}
        accepts={(next): next is string =>
          typeof next === "string" && projectIds.has(next)
        }
        onChange={(projectId) => onChange({ projectId })}
      />
      <FilterSelect
        label="Reading status"
        items={READING_SCOPE_ITEMS}
        value={filters.readingScope}
        accepts={isReadingScope}
        onChange={(readingScope) => onChange({ readingScope })}
      />
      <FilterSelect
        label="Brain status"
        items={BRAIN_SCOPE_ITEMS}
        value={filters.brainScope}
        accepts={isBrainScope}
        onChange={(brainScope) => onChange({ brainScope })}
      />
    </div>
  );
}

function SearchResultsSection({
  from,
  current,
  searching,
  loadingMore,
  onLoadMore,
  onRerun,
  onDeleted,
}: {
  readonly onDeleted: (key: string) => void;
  readonly from: string;
  readonly current: CurrentResults | null;
  readonly searching: boolean;
  readonly loadingMore: boolean;
  readonly onLoadMore: () => void;
  readonly onRerun: () => void;
}) {
  const hits = current?.status === "ready" ? current.response.hits : undefined;
  const learning = useLearning(
    useMemo(
      () => ({
        highlights: hits?.filter(
          (hit) => hit.kind === "highlight" && hit.appUrl !== null,
        ),
        notes: hits?.filter(
          (hit) => hit.kind === "note" && hit.appUrl !== null,
        ),
      }),
      [hits],
    ),
  );
  if (searching) return <SearchResultsSkeleton />;
  if (current === null) return null;
  if (current.status === "error") {
    return (
      <EmptyState
        title="Search failed"
        description={`${current.message} Check your connection and try again.`}
      />
    );
  }
  const { response, loadMoreError } = current;
  if (response.hits.length === 0) {
    return (
      <EmptyState
        title="No matching results"
        description="Try another query, clear a filter, or include Discarded Documents."
      />
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <ul aria-label="Search results" className="flex flex-col gap-3">
        {response.hits.map((hit) => (
          <li key={libraryRowKey(hit)}>
            <SearchHitCard
              hit={hit}
              from={from}
              learning={learning}
              onDeleted={onDeleted}
            />
          </li>
        ))}
      </ul>
      {loadMoreError !== null ? (
        <>
          <p role="alert" className="text-sm text-destructive">
            {loadMoreError}
          </p>
          <Button
            type="button"
            variant="outline"
            className="self-center"
            onClick={onRerun}
          >
            Run again
          </Button>
        </>
      ) : response.nextCursor !== null ? (
        <Button
          type="button"
          variant="outline"
          className="self-center"
          disabled={loadingMore}
          onClick={onLoadMore}
        >
          {loadingMore ? "Loading..." : "Load more"}
        </Button>
      ) : null}
    </div>
  );
}

function SearchPageContent() {
  const urlQuery = useSearchParams().get("q") ?? "";
  const [syncedUrlQuery, setSyncedUrlQuery] = useState(urlQuery);
  const [query, setQuery] = useState(urlQuery);
  const [activeQuery, setActiveQuery] = useState(() => urlQuery.trim());
  const { entry, capture } = useReaderReturn();
  const saved =
    entry?.origin.page === "search" && entry.origin.query === urlQuery.trim()
      ? entry
      : null;
  const initialFilters =
    saved?.origin.page === "search"
      ? (saved.origin.filters ?? DEFAULT_FILTERS)
      : DEFAULT_FILTERS;
  const [filters, setFilters] = useState<SearchFilters>(initialFilters);
  const [runCount, setRunCount] = useState(0);
  const { projects } = useProjectOptions("all");
  const search = useLibrarySearch(activeQuery, filters, runCount);

  if (urlQuery !== syncedUrlQuery) {
    setSyncedUrlQuery(urlQuery);
    setQuery(urlQuery);
    setActiveQuery(urlQuery.trim());
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = query.trim();
    if (trimmed === activeQuery) {
      setRunCount((count) => count + 1);
    } else {
      setActiveQuery(trimmed);
    }
    if (trimmed !== urlQuery.trim()) {
      const nextUrl =
        trimmed.length > 0
          ? `/search?q=${encodeURIComponent(trimmed)}`
          : "/search";
      window.history.pushState(null, "", nextUrl);
    }
  }

  const restoreAfterRemoval = useRestoreReaderRow(
    saved?.origin.page === "search" &&
      saved.origin.query === activeQuery &&
      initialFilters === filters
      ? saved
      : null,
    search.current?.status === "ready" && !search.loadingMore,
    {
      loadMore:
        search.current?.status === "ready" && search.current.response.nextCursor
          ? search.loadMore
          : undefined,
    },
  );
  const degraded =
    search.current?.status === "ready" &&
    search.current.response.requestedMode === "hybrid" &&
    search.current.response.effectiveMode === "lexical";

  return (
    <div
      className="flex flex-col gap-6"
      onClickCapture={(event) =>
        capture(event, { page: "search", query: activeQuery, filters })
      }
    >
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Search
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Search Documents, Highlights, and Evergreen Notes across your
            Projects.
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
              role="search"
              onSubmit={handleSubmit}
              className="flex flex-col gap-2 sm:flex-row sm:items-end"
            >
              <Field className="min-w-0 flex-1">
                <FieldLabel>Search query</FieldLabel>
                <Input
                  value={query}
                  onValueChange={setQuery}
                  placeholder="Search titles, passages, highlights, and notes..."
                />
              </Field>
              <Button type="submit" aria-busy={search.searching}>
                <Search className="size-4" aria-hidden="true" />
                <span>{search.searching ? "Searching..." : "Search"}</span>
              </Button>
            </form>
            <SearchFiltersPanel
              filters={filters}
              projects={projects}
              onChange={(patch) =>
                setFilters((prev) => ({ ...prev, ...patch }))
              }
            />
          </CardContent>
        </Card>

        {degraded ? (
          <p
            role="status"
            className="rounded-material-base border border-border px-3 py-2 text-sm text-muted-foreground"
          >
            Semantic search is unavailable right now. Showing exact matches
            only.
          </p>
        ) : null}

        <SearchResultsSection
          from={`/search?q=${encodeURIComponent(activeQuery)}`}
          current={search.current}
          searching={search.searching}
          loadingMore={search.loadingMore}
          onLoadMore={() => void search.loadMore()}
          onRerun={() => setRunCount((count) => count + 1)}
          onDeleted={(key) => {
            restoreAfterRemoval(key);
            setRunCount((count) => count + 1);
          }}
        />
      </section>
    </div>
  );
}

export default function SearchPage() {
  return (
    <Suspense fallback={<SearchResultsSkeleton />}>
      <SearchPageContent />
    </Suspense>
  );
}
