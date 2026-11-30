"use client";

import type { BrainState, TriageState } from "@almetia/schemas";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  Field,
  FieldLabel,
  Input,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
  toast,
} from "@almetia/ui";
import { Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { DocumentListCard } from "@/components/document-list-card";
import {
  createApiClient,
  type DocumentItem,
  fetchTriageQueue,
  retryDocumentCache,
  saveUrl,
  triageDocument,
} from "@/lib/api";
import {
  createLatestRequestGuard,
  runWithViewRefresh,
  selectViewItems,
  switchViewItems,
  type ViewItems,
} from "@/lib/latest-request";

const TRIAGE_TABS: readonly {
  readonly value: TriageState;
  readonly label: string;
}[] = [
  { value: "inbox", label: "Inbox" },
  { value: "later", label: "Later" },
  { value: "archived", label: "Archived" },
];

export default function TriageQueuePage() {
  const [activeTab, setActiveTab] = useState<TriageState>("inbox");
  const [loadedDocuments, setLoadedDocuments] = useState<
    ViewItems<TriageState, DocumentItem>
  >({ view: "inbox", items: [] });
  const [loading, setLoading] = useState(false);
  const [urlInput, setUrlInput] = useState("");
  const [titleInput, setTitleInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [requestGuard] = useState(() =>
    createLatestRequestGuard<TriageState>("inbox"),
  );

  const loadQueue = useCallback(
    async (tab: TriageState) => {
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
              : "Could not load Documents. Check your connection.",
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
    void loadQueue(activeTab);
    return () => {
      requestGuard.invalidate();
    };
  }, [activeTab, loadQueue, requestGuard]);

  async function handleSaveUrl(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedUrl = urlInput.trim();
    if (trimmedUrl.length === 0) return;
    setSaving(true);
    try {
      await runWithViewRefresh(
        requestGuard,
        async () => {
          const client = createApiClient();
          await saveUrl(client, {
            url: trimmedUrl,
            ...(titleInput.trim().length > 0
              ? { title: titleInput.trim() }
              : {}),
          });
          setUrlInput("");
          setTitleInput("");
          toast.success("Link saved to Inbox.");
        },
        loadQueue,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save URL.");
    } finally {
      setSaving(false);
    }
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
        loadQueue,
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to update Document.",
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
        loadQueue,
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
            Inbox
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Archive fleeting reads freely. Promote keepers to Evergreen to
            enroll their Highlights into daily review.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void loadQueue(activeTab)}
          disabled={loading}
        >
          <RefreshCw className="size-3.5" aria-hidden="true" />
          <span>Refresh</span>
        </Button>
      </header>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm font-medium">
            Save link for background caching
          </CardTitle>
        </CardHeader>
        <CardContent>
          <form
            onSubmit={(event) => void handleSaveUrl(event)}
            className="flex flex-col gap-3 sm:flex-row sm:items-end"
          >
            <Field className="min-w-0 flex-1">
              <FieldLabel>URL to cache</FieldLabel>
              <Input
                type="url"
                required
                value={urlInput}
                onValueChange={setUrlInput}
                placeholder="https://example.com/essay-worth-reading"
              />
            </Field>
            <Field className="sm:w-56">
              <FieldLabel>Optional title</FieldLabel>
              <Input
                type="text"
                value={titleInput}
                onValueChange={setTitleInput}
                placeholder="Optional title"
              />
            </Field>
            <Button type="submit" disabled={saving}>
              <Plus className="size-4" aria-hidden="true" />
              <span>{saving ? "Saving..." : "Save Link"}</span>
            </Button>
          </form>
        </CardContent>
      </Card>

      <Tabs
        value={activeTab}
        onValueChange={(value) => {
          if (value === "inbox" || value === "later" || value === "archived") {
            requestGuard.setActiveView(value);
            setLoadedDocuments((prev) => switchViewItems(prev, value));
            setActiveTab(value);
          }
        }}
      >
        <TabsList aria-label="Reading queue views">
          {TRIAGE_TABS.map((tab) => (
            <TabsTab key={tab.value} value={tab.value}>
              {tab.label}
            </TabsTab>
          ))}
        </TabsList>

        {TRIAGE_TABS.map((tab) => {
          const tabDocuments = selectViewItems(loadedDocuments, tab.value);
          return (
            <TabsPanel key={tab.value} value={tab.value}>
              {tabDocuments.length === 0 ? (
                <EmptyState
                  title={`No Documents in ${tab.label}`}
                  description="Save a link above or import your Readwise and Kindle libraries from Import."
                />
              ) : (
                <ul className="flex flex-col gap-3">
                  {tabDocuments.map((doc) => (
                    <li key={doc.id}>
                      <DocumentListCard
                        doc={doc}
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
