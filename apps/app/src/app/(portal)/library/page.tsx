"use client";

import type { BrainState, TriageState } from "@almetia/schemas";
import {
  Button,
  EmptyState,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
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
  selectViewItems,
  switchViewItems,
  type ViewItems,
} from "@/lib/latest-request";

const LIBRARY_TABS: readonly {
  readonly value: "later" | "archived";
  readonly label: string;
}[] = [
  { value: "later", label: "Later" },
  { value: "archived", label: "Archived" },
];

export default function LibraryPage() {
  const [activeTab, setActiveTab] = useState<"later" | "archived">("later");
  const [loadedDocuments, setLoadedDocuments] = useState<
    ViewItems<"later" | "archived", DocumentItem>
  >({ view: "later", items: [] });
  const [loading, setLoading] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [requestGuard] = useState(() =>
    createLatestRequestGuard<"later" | "archived">("later"),
  );

  const loadLibrary = useCallback(
    async (tab: "later" | "archived") => {
      const token = requestGuard.begin(tab);
      if (!requestGuard.isCurrent(token, tab)) {
        return;
      }
      setLoading(true);
      try {
        const client = createApiClient();
        const res = await fetchTriageQueue(client, {
          readingStatus: tab,
          limit: 50,
        });
        if (requestGuard.isCurrent(token, tab)) {
          setLoadedDocuments({ view: tab, items: res.documents });
        }
      } catch (err) {
        if (requestGuard.isCurrent(token, tab)) {
          toast.error(
            err instanceof Error
              ? err.message
              : "Could not load Library documents.",
          );
        }
      } finally {
        setLoading((prev) =>
          requestGuard.isCurrent(token, tab) ? false : prev,
        );
      }
    },
    [requestGuard],
  );

  useEffect(() => {
    requestGuard.setActiveView(activeTab);
    void loadLibrary(activeTab);
    return () => {
      requestGuard.invalidate();
    };
  }, [activeTab, loadLibrary, requestGuard]);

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

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Library
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Browse reading saved for later and archived Documents in your Space.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void loadLibrary(activeTab)}
          disabled={loading}
        >
          <RefreshCw className="size-3.5" aria-hidden="true" />
          <span>Refresh</span>
        </Button>
      </header>

      <Tabs
        value={activeTab}
        onValueChange={(value) => {
          if (value === "later" || value === "archived") {
            requestGuard.setActiveView(value);
            setLoadedDocuments((prev) => switchViewItems(prev, value));
            setActiveTab(value);
          }
        }}
      >
        <TabsList aria-label="Library views">
          {LIBRARY_TABS.map((tab) => (
            <TabsTab key={tab.value} value={tab.value}>
              {tab.label}
            </TabsTab>
          ))}
        </TabsList>

        {LIBRARY_TABS.map((tab) => {
          const tabDocuments = selectViewItems(loadedDocuments, tab.value);
          return (
            <TabsPanel key={tab.value} value={tab.value}>
              {tabDocuments.length === 0 ? (
                <EmptyState
                  title={`No Documents in ${tab.label}`}
                  description="Move reads out of Inbox or import from Kindle and Readwise to fill your Library."
                />
              ) : (
                <ul className="flex flex-col gap-3">
                  {tabDocuments.map((doc) => (
                    <li key={doc.id}>
                      <DocumentListCard
                        doc={doc}
                        showInboxAction
                        retrying={retryingId === doc.id}
                        onRetryCache={(id) => void handleRetryCache(id)}
                        onTriage={(id, patch) => void handleTriage(id, patch)}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </TabsPanel>
          );
        })}
      </Tabs>
    </div>
  );
}
