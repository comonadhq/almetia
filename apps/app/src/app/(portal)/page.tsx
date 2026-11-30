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
  Input,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
} from "@almetia/ui";
import {
  Archive,
  BookMarked,
  Clock,
  ExternalLink,
  Plus,
  RefreshCw,
  Sprout,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import {
  createApiClient,
  type DocumentItem,
  fetchTriageQueue,
  retryDocumentCache,
  saveUrl,
  triageDocument,
} from "@/lib/api";

const TRIAGE_TABS: readonly {
  readonly value: TriageState;
  readonly label: string;
}[] = [
  { value: "inbox", label: "Inbox" },
  { value: "later", label: "Later" },
  { value: "archived", label: "Archived" },
];

function brainBadgeVariant(
  state: BrainState,
): "evergreen" | "primary" | "default" {
  if (state === "evergreen") return "evergreen";
  if (state === "reference") return "primary";
  return "default";
}

export default function TriageQueuePage() {
  const [activeTab, setActiveTab] = useState<TriageState>("inbox");
  const [documents, setDocuments] = useState<readonly DocumentItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState("");
  const [titleInput, setTitleInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);

  const loadQueue = useCallback(async (tab: TriageState) => {
    setLoading(true);
    setError(null);
    try {
      const client = createApiClient();
      const res = await fetchTriageQueue(client, {
        readingStatus: tab,
        limit: 50,
      });
      setDocuments(res.documents);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Could not load Documents. Check Space Token and API server.",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadQueue(activeTab);
  }, [activeTab, loadQueue]);

  async function handleSaveUrl(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedUrl = urlInput.trim();
    if (trimmedUrl.length === 0) return;
    setSaving(true);
    setError(null);
    try {
      const client = createApiClient();
      await saveUrl(client, {
        url: trimmedUrl,
        ...(titleInput.trim().length > 0 ? { title: titleInput.trim() } : {}),
      });
      setUrlInput("");
      setTitleInput("");
      await loadQueue(activeTab);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save URL");
    } finally {
      setSaving(false);
    }
  }

  async function handleTriage(
    documentId: string,
    patch: { readingStatus?: TriageState; brainStatus?: BrainState },
  ) {
    setError(null);
    try {
      const client = createApiClient();
      await triageDocument(client, { documentId, ...patch });
      await loadQueue(activeTab);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update triage");
    }
  }

  async function handleRetryCache(documentId: string) {
    setRetryingId(documentId);
    setError(null);
    try {
      const client = createApiClient();
      await retryDocumentCache(client, documentId);
      await loadQueue(activeTab);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to retry cache");
    } finally {
      setRetryingId(null);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Triage Queue
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Archive fleeting reads freely. Promote keepers to Evergreen to
            enroll their Highlights into daily recall.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void loadQueue(activeTab)}
          disabled={loading}
        >
          <RefreshCw className="size-3.5" />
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
            onSubmit={handleSaveUrl}
            className="flex flex-col gap-2 sm:flex-row"
          >
            <Input
              type="url"
              required
              value={urlInput}
              onChange={(event) => setUrlInput(event.target.value)}
              placeholder="https://example.com/essay-worth-reading"
              aria-label="URL to cache"
              className="flex-1"
            />
            <Input
              type="text"
              value={titleInput}
              onChange={(event) => setTitleInput(event.target.value)}
              placeholder="Optional title"
              aria-label="Optional title"
              className="sm:w-56"
            />
            <Button type="submit" disabled={saving}>
              <Plus className="size-4" />
              <span>{saving ? "Saving..." : "Save Link"}</span>
            </Button>
          </form>
        </CardContent>
      </Card>

      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
        >
          {error}
        </div>
      ) : null}

      <Tabs
        value={activeTab}
        onValueChange={(value) => {
          if (value === "inbox" || value === "later" || value === "archived") {
            setActiveTab(value);
          }
        }}
      >
        <TabsList>
          {TRIAGE_TABS.map((tab) => (
            <TabsTab key={tab.value} value={tab.value}>
              {tab.label}
            </TabsTab>
          ))}
        </TabsList>

        {TRIAGE_TABS.map((tab) => (
          <TabsPanel key={tab.value} value={tab.value}>
            {documents.length === 0 ? (
              <EmptyState
                title={`No Documents in ${tab.label}`}
                description="Save a link above or import your Readwise and Kindle libraries from Import Sources."
              />
            ) : (
              <ul className="flex flex-col gap-3">
                {documents.map((doc) => (
                  <li key={doc.id}>
                    <Card>
                      <CardContent className="flex flex-col gap-3 pt-5 sm:flex-row sm:items-center sm:justify-between">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <Link
                              href={`/documents/${doc.id}`}
                              className="truncate text-base font-medium text-foreground hover:text-primary hover:underline"
                            >
                              {doc.title}
                            </Link>
                            <Badge variant={brainBadgeVariant(doc.brainStatus)}>
                              {doc.brainStatus === "evergreen" ? (
                                <Sprout className="size-3" />
                              ) : null}
                              <span>{doc.brainStatus}</span>
                            </Badge>
                            <Badge variant="outline">{doc.kind}</Badge>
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
                                className="inline-flex items-center gap-1 hover:text-foreground"
                              >
                                <ExternalLink className="size-3" />
                                <span>Source</span>
                              </a>
                            ) : null}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          {doc.fetchStatus === "failed" &&
                          doc.fetchError !== "blocked_target" ? (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={retryingId === doc.id}
                              onClick={() => void handleRetryCache(doc.id)}
                            >
                              <RefreshCw className="size-3.5" />
                              <span>
                                {retryingId === doc.id
                                  ? "Retrying..."
                                  : "Retry cache"}
                              </span>
                            </Button>
                          ) : null}
                          {doc.readingStatus !== "later" ? (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() =>
                                void handleTriage(doc.id, {
                                  readingStatus: "later",
                                })
                              }
                            >
                              <Clock className="size-3.5" />
                              <span>Later</span>
                            </Button>
                          ) : null}
                          {doc.readingStatus !== "archived" ? (
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() =>
                                void handleTriage(doc.id, {
                                  readingStatus: "archived",
                                })
                              }
                            >
                              <Archive className="size-3.5" />
                              <span>Archive</span>
                            </Button>
                          ) : null}
                          {doc.brainStatus !== "evergreen" ? (
                            <Button
                              size="sm"
                              variant="evergreen"
                              onClick={() =>
                                void handleTriage(doc.id, {
                                  brainStatus: "evergreen",
                                })
                              }
                            >
                              <BookMarked className="size-3.5" />
                              <span>Keep in Second Brain</span>
                            </Button>
                          ) : null}
                        </div>
                      </CardContent>
                    </Card>
                  </li>
                ))}
              </ul>
            )}
          </TabsPanel>
        ))}
      </Tabs>
    </div>
  );
}
