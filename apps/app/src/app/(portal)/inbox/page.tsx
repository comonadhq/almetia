"use client";

import type { BrainState, TriageState } from "@almetia/schemas";
import {
  Badge,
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
import { Plus, RefreshCw, RotateCcw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { DocumentListCard } from "@/components/document-list-card";
import {
  addProjectItems,
  type CaptureListItem,
  createApiClient,
  type DocumentItem,
  discardCapture,
  dismissProjectSuggestion,
  fetchTriageQueue,
  listCaptures,
  type ProjectRoutingSuggestion,
  retryCapture,
  retryDocumentCache,
  saveUrl,
  suggestInboxItems,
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

function FailedCapturesCard({
  refreshTick,
  onRetried,
}: {
  readonly refreshTick: number;
  readonly onRetried: () => void;
}) {
  const [failedCaptures, setFailedCaptures] = useState<
    readonly CaptureListItem[]
  >([]);
  const [busyCaptureId, setBusyCaptureId] = useState<string | null>(null);

  const loadFailedCaptures = useCallback(async () => {
    try {
      const client = createApiClient();
      const res = await listCaptures(client, {
        state: "failed",
        includeExpiredProcessing: true,
        limit: 20,
      });
      setFailedCaptures(res.captures);
    } catch {
      setFailedCaptures([]);
    }
  }, []);

  useEffect(() => {
    void loadFailedCaptures();
  }, [loadFailedCaptures, refreshTick]);

  async function handleRetryCapture(captureId: string) {
    setBusyCaptureId(captureId);
    try {
      const client = createApiClient();
      const res = await retryCapture(client, captureId);
      if (res.jobQueued) {
        toast.success("Capture replay queued.");
      } else {
        toast.error(
          res.capture.errorMessage ?? "Capture replay could not be queued.",
        );
      }
      await loadFailedCaptures();
      onRetried();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to retry capture.",
      );
    } finally {
      setBusyCaptureId((prev) => (prev === captureId ? null : prev));
    }
  }

  async function handleDiscardCapture(captureId: string) {
    setBusyCaptureId(captureId);
    try {
      const client = createApiClient();
      await discardCapture(client, captureId);
      toast.success("Failed capture discarded.");
      await loadFailedCaptures();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to discard capture.",
      );
    } finally {
      setBusyCaptureId((prev) => (prev === captureId ? null : prev));
    }
  }

  if (failedCaptures.length === 0) {
    return null;
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <CardTitle className="text-sm font-medium">
          Failed captures ({failedCaptures.length})
        </CardTitle>
        <Badge variant="destructive">Needs action</Badge>
      </CardHeader>
      <CardContent>
        <ul className="flex flex-col gap-3">
          {failedCaptures.map((capture) => {
            const isBusy = busyCaptureId === capture.id;
            return (
              <li
                key={capture.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-muted/40 p-3"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline">{capture.provider}</Badge>
                    <span className="text-xs text-muted-foreground">
                      Retries: {capture.retryCount}
                    </span>
                  </div>
                  <p className="text-sm text-foreground">
                    {capture.errorMessage ??
                      capture.errorCode ??
                      (capture.state === "processing"
                        ? "Capture lease expired before completion"
                        : "Capture processing failed")}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isBusy}
                    onClick={() => void handleRetryCapture(capture.id)}
                  >
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                    <span>Retry</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={isBusy}
                    onClick={() => void handleDiscardCapture(capture.id)}
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                    <span>Discard</span>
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
  const [captureRefreshTick, setCaptureRefreshTick] = useState(0);
  const [suggestionsByDocId, setSuggestionsByDocId] = useState<
    Readonly<Record<string, readonly ProjectRoutingSuggestion[]>>
  >({});
  const [busySuggestionKey, setBusySuggestionKey] = useState<string | null>(
    null,
  );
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
        if (!requestGuard.isCurrent(token, tab)) {
          return;
        }
        setLoadedDocuments({ view: tab, items: res.documents });
        if (tab === "inbox" && res.documents.length > 0) {
          try {
            const suggested = await suggestInboxItems(client, {
              documentIds: res.documents.map((doc) => doc.id),
              limitPerItem: 3,
            });
            if (requestGuard.isCurrent(token, tab)) {
              const nextMap: Record<
                string,
                readonly ProjectRoutingSuggestion[]
              > = {};
              for (const entry of suggested.items) {
                nextMap[entry.documentId] = entry.suggestions;
              }
              setSuggestionsByDocId(nextMap);
            }
          } catch {
            if (requestGuard.isCurrent(token, tab)) {
              setSuggestionsByDocId({});
            }
          }
        } else {
          setSuggestionsByDocId({});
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

  function removeSuggestionLocally(documentId: string, projectId: string) {
    setSuggestionsByDocId((prev) => {
      const existing = prev[documentId];
      if (existing === undefined) return prev;
      const filtered = existing.filter((s) => s.projectId !== projectId);
      const next = { ...prev };
      if (filtered.length === 0) {
        delete next[documentId];
      } else {
        next[documentId] = filtered;
      }
      return next;
    });
  }

  async function handleConfirmSuggestion(
    documentId: string,
    projectId: string,
  ) {
    const key = `${documentId}:${projectId}`;
    setBusySuggestionKey(key);
    try {
      const client = createApiClient();
      await addProjectItems(client, {
        projectId,
        items: [{ kind: "document", documentId }],
      });
      removeSuggestionLocally(documentId, projectId);
      toast.success("Document added to Project.");
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Could not add Document to Project.",
      );
    } finally {
      setBusySuggestionKey((prev) => (prev === key ? null : prev));
    }
  }

  async function handleDismissSuggestion(
    documentId: string,
    projectId: string,
  ) {
    const key = `${documentId}:${projectId}`;
    setBusySuggestionKey(key);
    try {
      const client = createApiClient();
      await dismissProjectSuggestion(client, { projectId, documentId });
      removeSuggestionLocally(documentId, projectId);
      toast.success("Suggestion dismissed.");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not dismiss suggestion.",
      );
    } finally {
      setBusySuggestionKey((prev) => (prev === key ? null : prev));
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
          onClick={() => {
            void loadQueue(activeTab);
            setCaptureRefreshTick((tick) => tick + 1);
          }}
          disabled={loading}
        >
          <RefreshCw className="size-3.5" aria-hidden="true" />
          <span>Refresh</span>
        </Button>
      </header>

      <FailedCapturesCard
        refreshTick={captureRefreshTick}
        onRetried={() => void loadQueue(activeTab)}
      />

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
                  {tabDocuments.map((doc) => {
                    const docSuggestions =
                      tab.value === "inbox"
                        ? suggestionsByDocId[doc.id]
                        : undefined;
                    const busyProjectId =
                      busySuggestionKey !== null &&
                      busySuggestionKey.startsWith(`${doc.id}:`)
                        ? busySuggestionKey.slice(doc.id.length + 1)
                        : null;
                    return (
                      <li key={doc.id}>
                        <DocumentListCard
                          doc={doc}
                          retrying={retryingId === doc.id}
                          onRetryCache={(id) => void handleRetryCache(id)}
                          onTriage={(id, patch) => void handleTriage(id, patch)}
                          suggestions={docSuggestions}
                          busySuggestionProjectId={busyProjectId}
                          onConfirmSuggestion={(docId, projectId) =>
                            void handleConfirmSuggestion(docId, projectId)
                          }
                          onDismissSuggestion={(docId, projectId) =>
                            void handleDismissSuggestion(docId, projectId)
                          }
                        />
                      </li>
                    );
                  })}
                </ul>
              )}
            </TabsPanel>
          );
        })}
      </Tabs>
    </div>
  );
}
