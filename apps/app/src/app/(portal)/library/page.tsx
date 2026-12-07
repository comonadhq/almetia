"use client";

import type { BrainState, DocumentKind, TriageState } from "@almetia/schemas";
import {
  Button,
  Card,
  CardContent,
  EmptyState,
  Field,
  FieldLabel,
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
import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { DocumentListCard } from "@/components/document-list-card";
import {
  createApiClient,
  type DocumentItem,
  fetchTriageQueue,
  retryDocumentCache,
  triageDocument,
} from "@/lib/api";
import {
  createLatestRequestGuard,
  runWithViewRefresh,
} from "@/lib/latest-request";

type LibraryTierFilter = "all" | BrainState;
type LibraryReadingFilter = "all" | "inbox" | "later" | "archived";
type LibraryKindFilter = "all" | DocumentKind;

interface LibraryFilter {
  readonly tier: LibraryTierFilter;
  readonly reading: LibraryReadingFilter;
  readonly kind: LibraryKindFilter;
}

const INITIAL_LIBRARY_FILTER: LibraryFilter = {
  tier: "all",
  reading: "all",
  kind: "all",
};

const LIBRARY_TIER_OPTIONS: readonly {
  readonly value: LibraryTierFilter;
  readonly label: string;
}[] = [
  { value: "all", label: "All" },
  { value: "evergreen", label: "Evergreen" },
  { value: "reference", label: "Reference" },
  { value: "none", label: "Unsorted" },
];

const LIBRARY_READING_OPTIONS: readonly {
  readonly value: LibraryReadingFilter;
  readonly label: string;
}[] = [
  { value: "all", label: "All active & archived" },
  { value: "inbox", label: "Inbox" },
  { value: "later", label: "Later" },
  { value: "archived", label: "Archived" },
];

const LIBRARY_KIND_OPTIONS: readonly {
  readonly value: LibraryKindFilter;
  readonly label: string;
}[] = [
  { value: "all", label: "All formats" },
  { value: "web", label: "Web" },
  { value: "book", label: "Book" },
  { value: "pdf", label: "PDF" },
  { value: "epub", label: "EPUB" },
  { value: "newsletter", label: "Newsletter" },
  { value: "video", label: "Video" },
  { value: "podcast", label: "Podcast" },
];

const LIBRARY_PAGE_SIZE = 50;

interface LibraryViewState {
  readonly view: LibraryFilter;
  readonly loaded: boolean;
  readonly items: readonly DocumentItem[];
  readonly nextCursor: string | null;
}

function LibraryLoadingSkeleton() {
  return (
    <div
      className="flex flex-col gap-3"
      aria-busy="true"
      aria-label="Loading Library"
    >
      <Card>
        <CardContent className="flex flex-col gap-2 pt-5">
          <Skeleton className="h-5 w-64 max-w-full" />
          <Skeleton className="h-4 w-44" />
        </CardContent>
      </Card>
      <Card>
        <CardContent className="flex flex-col gap-2 pt-5">
          <Skeleton className="h-5 w-56 max-w-full" />
          <Skeleton className="h-4 w-36" />
        </CardContent>
      </Card>
    </div>
  );
}

function LibraryFilterCard({
  tierFilter,
  readingFilter,
  kindFilter,
  onTierChange,
  onReadingChange,
  onKindChange,
}: {
  readonly tierFilter: LibraryTierFilter;
  readonly readingFilter: LibraryReadingFilter;
  readonly kindFilter: LibraryKindFilter;
  readonly onTierChange: (tier: LibraryTierFilter) => void;
  readonly onReadingChange: (reading: LibraryReadingFilter) => void;
  readonly onKindChange: (kind: LibraryKindFilter) => void;
}) {
  return (
    <Card>
      <CardContent className="flex flex-col gap-4 pt-5 lg:flex-row lg:items-end lg:justify-between">
        <Field>
          <FieldLabel>Knowledge tier</FieldLabel>
          <SegmentedControl
            value={tierFilter}
            onValueChange={(value) => {
              if (
                value === "all" ||
                value === "evergreen" ||
                value === "reference" ||
                value === "none"
              ) {
                onTierChange(value);
              }
            }}
          >
            <SegmentedControlIndicator />
            {LIBRARY_TIER_OPTIONS.map((option) => (
              <SegmentedControlItem key={option.value} value={option.value}>
                {option.label}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </Field>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <Field className="sm:w-48">
            <FieldLabel>Reading state</FieldLabel>
            <Select
              items={[...LIBRARY_READING_OPTIONS]}
              value={readingFilter}
              onValueChange={(value) => {
                if (
                  value === "all" ||
                  value === "inbox" ||
                  value === "later" ||
                  value === "archived"
                ) {
                  onReadingChange(value);
                }
              }}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {LIBRARY_READING_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          <Field className="sm:w-40">
            <FieldLabel>Format</FieldLabel>
            <Select
              items={[...LIBRARY_KIND_OPTIONS]}
              value={kindFilter}
              onValueChange={(value) => {
                if (
                  value === "all" ||
                  value === "web" ||
                  value === "book" ||
                  value === "pdf" ||
                  value === "epub" ||
                  value === "newsletter" ||
                  value === "video" ||
                  value === "podcast"
                ) {
                  onKindChange(value);
                }
              }}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {LIBRARY_KIND_OPTIONS.map((option) => (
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
  );
}

export default function LibraryPage() {
  const [filter, setFilter] = useState<LibraryFilter>(INITIAL_LIBRARY_FILTER);
  const [viewState, setViewState] = useState<LibraryViewState>({
    view: INITIAL_LIBRARY_FILTER,
    loaded: false,
    items: [],
    nextCursor: null,
  });
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [requestGuard] = useState(() =>
    createLatestRequestGuard<LibraryFilter>(INITIAL_LIBRARY_FILTER),
  );

  const loadLibrary = useCallback(
    async (targetFilter: LibraryFilter, cursor?: string) => {
      const token = requestGuard.begin(targetFilter);
      if (!requestGuard.isCurrent(token, targetFilter)) {
        return;
      }
      const isLoadMore = cursor !== undefined;
      if (isLoadMore) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      try {
        const client = createApiClient();
        const res = await fetchTriageQueue(client, {
          excludeDiscarded: true,
          ...(targetFilter.tier !== "all"
            ? { brainStatus: targetFilter.tier }
            : {}),
          ...(targetFilter.reading !== "all"
            ? { readingStatus: targetFilter.reading }
            : {}),
          ...(targetFilter.kind !== "all" ? { kind: targetFilter.kind } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
          limit: LIBRARY_PAGE_SIZE,
        });
        if (!requestGuard.isCurrent(token, targetFilter)) {
          return;
        }
        setViewState((prev) => {
          if (isLoadMore && prev.view === targetFilter) {
            const seen = new Set(prev.items.map((item) => item.id));
            const appended = res.documents.filter((doc) => !seen.has(doc.id));
            return {
              view: targetFilter,
              loaded: true,
              items: [...prev.items, ...appended],
              nextCursor: res.nextCursor,
            };
          }
          return {
            view: targetFilter,
            loaded: true,
            items: res.documents,
            nextCursor: res.nextCursor,
          };
        });
      } catch (err) {
        if (requestGuard.isCurrent(token, targetFilter)) {
          setViewState((prev) =>
            prev.view === targetFilter ? { ...prev, loaded: true } : prev,
          );
          toast.error(
            err instanceof Error
              ? err.message
              : "Could not load Library documents.",
          );
        }
      } finally {
        setLoading((prev) =>
          requestGuard.isCurrent(token, targetFilter) ? false : prev,
        );
        setLoadingMore((prev) =>
          requestGuard.isCurrent(token, targetFilter) ? false : prev,
        );
      }
    },
    [requestGuard],
  );

  useEffect(() => {
    requestGuard.setActiveView(filter);
    void loadLibrary(filter);
    return () => {
      requestGuard.invalidate();
    };
  }, [filter, loadLibrary, requestGuard]);

  function switchFilter(next: Partial<LibraryFilter>) {
    const nextFilter: LibraryFilter = {
      tier: next.tier ?? filter.tier,
      reading: next.reading ?? filter.reading,
      kind: next.kind ?? filter.kind,
    };
    if (
      nextFilter.tier === filter.tier &&
      nextFilter.reading === filter.reading &&
      nextFilter.kind === filter.kind
    ) {
      return;
    }
    requestGuard.setActiveView(nextFilter);
    setViewState({
      view: nextFilter,
      loaded: false,
      items: [],
      nextCursor: null,
    });
    setFilter(nextFilter);
  }

  async function handleTriage(
    documentId: string,
    patch: { readingStatus?: TriageState; brainStatus?: BrainState },
  ) {
    try {
      await runWithViewRefresh(
        requestGuard,
        async () => {
          const client = createApiClient();
          await triageDocument(client, { documentId, ...patch });
          toast.success("Document updated.");
        },
        loadLibrary,
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not update Document state.",
      );
    }
  }

  async function handleRetryCache(documentId: string) {
    setRetryingId(documentId);
    try {
      await runWithViewRefresh(
        requestGuard,
        async () => {
          const client = createApiClient();
          await retryDocumentCache(client, documentId);
          toast.success("Cache retry queued.");
        },
        loadLibrary,
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to retry cache.",
      );
    } finally {
      setRetryingId((prev) => (prev === documentId ? null : prev));
    }
  }

  const isReady = viewState.view === filter && viewState.loaded;
  const visibleItems = isReady ? viewState.items : [];
  const nextCursor = isReady ? viewState.nextCursor : null;

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Library
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Browse all saved and archived Documents across Evergreen, Reference,
            and Unsorted tiers.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void loadLibrary(filter)}
          disabled={loading}
        >
          <RefreshCw className="size-3.5" aria-hidden="true" />
          <span>Refresh</span>
        </Button>
      </header>

      <LibraryFilterCard
        tierFilter={filter.tier}
        readingFilter={filter.reading}
        kindFilter={filter.kind}
        onTierChange={(tier) => switchFilter({ tier })}
        onReadingChange={(reading) => switchFilter({ reading })}
        onKindChange={(kind) => switchFilter({ kind })}
      />

      {!isReady ? (
        <LibraryLoadingSkeleton />
      ) : visibleItems.length === 0 ? (
        <EmptyState
          title="No Documents match these filters"
          description="Try widening the tier, reading state, or format filter, or save a link from Inbox."
        />
      ) : (
        <div className="flex flex-col gap-4">
          <ul className="flex flex-col gap-3">
            {visibleItems.map((doc) => (
              <li key={doc.id}>
                <DocumentListCard
                  doc={doc}
                  showInboxAction={doc.readingStatus !== "inbox"}
                  retrying={retryingId === doc.id}
                  onRetryCache={(id) => void handleRetryCache(id)}
                  onTriage={(id, patch) => void handleTriage(id, patch)}
                />
              </li>
            ))}
          </ul>

          {nextCursor !== null ? (
            <div className="flex justify-center">
              <Button
                type="button"
                variant="outline"
                disabled={loadingMore}
                onClick={() => void loadLibrary(filter, nextCursor)}
              >
                <span>{loadingMore ? "Loading..." : "Load more"}</span>
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
