"use client";

import type { BrainState, TriageState } from "@almetia/schemas";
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
type LibraryKindFilter =
  "all" | "web" | "book" | "pdf" | "epub" | "newsletter" | "video";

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
];

const LIBRARY_PAGE_SIZE = 50;

interface LibraryViewState {
  readonly view: string;
  readonly loaded: boolean;
  readonly items: readonly DocumentItem[];
  readonly nextCursor: string | null;
}

function buildLibraryViewKey(
  tier: LibraryTierFilter,
  reading: LibraryReadingFilter,
): string {
  return `${tier}::${reading}`;
}

function parseLibraryViewKey(key: string): {
  readonly tier: LibraryTierFilter;
  readonly reading: LibraryReadingFilter;
} {
  const [rawTier, rawReading] = key.split("::");
  const tier: LibraryTierFilter =
    rawTier === "evergreen" || rawTier === "reference" || rawTier === "none"
      ? rawTier
      : "all";
  const reading: LibraryReadingFilter =
    rawReading === "inbox" ||
    rawReading === "later" ||
    rawReading === "archived"
      ? rawReading
      : "all";
  return { tier, reading };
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
                  value === "video"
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
  const [tierFilter, setTierFilter] = useState<LibraryTierFilter>("all");
  const [readingFilter, setReadingFilter] =
    useState<LibraryReadingFilter>("all");
  const [kindFilter, setKindFilter] = useState<LibraryKindFilter>("all");
  const initialKey = buildLibraryViewKey("all", "all");
  const [viewState, setViewState] = useState<LibraryViewState>({
    view: initialKey,
    loaded: false,
    items: [],
    nextCursor: null,
  });
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [requestGuard] = useState(() =>
    createLatestRequestGuard<string>(initialKey),
  );

  const activeViewKey = buildLibraryViewKey(tierFilter, readingFilter);

  const loadLibrary = useCallback(
    async (viewKey: string, cursor?: string) => {
      const token = requestGuard.begin(viewKey);
      if (!requestGuard.isCurrent(token, viewKey)) {
        return;
      }
      const isLoadMore = cursor !== undefined;
      if (isLoadMore) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      const { tier, reading } = parseLibraryViewKey(viewKey);
      try {
        const client = createApiClient();
        const res = await fetchTriageQueue(client, {
          excludeDiscarded: true,
          ...(tier !== "all" ? { brainStatus: tier } : {}),
          ...(reading !== "all" ? { readingStatus: reading } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
          limit: LIBRARY_PAGE_SIZE,
        });
        if (!requestGuard.isCurrent(token, viewKey)) {
          return;
        }
        setViewState((prev) => {
          if (isLoadMore && prev.view === viewKey) {
            const seen = new Set(prev.items.map((item) => item.id));
            const appended = res.documents.filter((doc) => !seen.has(doc.id));
            return {
              view: viewKey,
              loaded: true,
              items: [...prev.items, ...appended],
              nextCursor: res.nextCursor,
            };
          }
          return {
            view: viewKey,
            loaded: true,
            items: res.documents,
            nextCursor: res.nextCursor,
          };
        });
      } catch (err) {
        if (requestGuard.isCurrent(token, viewKey)) {
          setViewState((prev) =>
            prev.view === viewKey ? { ...prev, loaded: true } : prev,
          );
          toast.error(
            err instanceof Error
              ? err.message
              : "Could not load Library documents.",
          );
        }
      } finally {
        setLoading((prev) =>
          requestGuard.isCurrent(token, viewKey) ? false : prev,
        );
        setLoadingMore((prev) =>
          requestGuard.isCurrent(token, viewKey) ? false : prev,
        );
      }
    },
    [requestGuard],
  );

  useEffect(() => {
    requestGuard.setActiveView(activeViewKey);
    void loadLibrary(activeViewKey);
    return () => {
      requestGuard.invalidate();
    };
  }, [activeViewKey, loadLibrary, requestGuard]);

  function switchFilter(
    nextTier: LibraryTierFilter,
    nextReading: LibraryReadingFilter,
  ) {
    const nextKey = buildLibraryViewKey(nextTier, nextReading);
    requestGuard.setActiveView(nextKey);
    setViewState((prev) =>
      prev.view === nextKey
        ? prev
        : { view: nextKey, loaded: false, items: [], nextCursor: null },
    );
    setTierFilter(nextTier);
    setReadingFilter(nextReading);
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

  const isReady = viewState.view === activeViewKey && viewState.loaded;
  const loadedItems = isReady ? viewState.items : [];
  const visibleItems =
    kindFilter === "all"
      ? loadedItems
      : loadedItems.filter((doc) => doc.kind === kindFilter);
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
          onClick={() => void loadLibrary(activeViewKey)}
          disabled={loading}
        >
          <RefreshCw className="size-3.5" aria-hidden="true" />
          <span>Refresh</span>
        </Button>
      </header>

      <LibraryFilterCard
        tierFilter={tierFilter}
        readingFilter={readingFilter}
        kindFilter={kindFilter}
        onTierChange={(nextTier) => switchFilter(nextTier, readingFilter)}
        onReadingChange={(nextReading) => switchFilter(tierFilter, nextReading)}
        onKindChange={setKindFilter}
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
                onClick={() => void loadLibrary(activeViewKey, nextCursor)}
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
