"use client";

import type { BrainState, TriageState } from "@almetia/schemas";
import {
  Badge,
  Button,
  Card,
  CardContent,
  EmptyState,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
  toast,
} from "@almetia/ui";
import {
  Archive,
  BookMarked,
  ExternalLink,
  Inbox,
  RefreshCw,
  Sprout,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import {
  createApiClient,
  type DocumentItem,
  fetchTriageQueue,
  triageDocument,
} from "@/lib/api";

const LIBRARY_TABS: readonly {
  readonly value: "later" | "archived";
  readonly label: string;
}[] = [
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

export default function LibraryPage() {
  const [activeTab, setActiveTab] = useState<"later" | "archived">("later");
  const [documents, setDocuments] = useState<readonly DocumentItem[]>([]);
  const [loading, setLoading] = useState(false);

  const loadLibrary = useCallback(async (tab: "later" | "archived") => {
    setLoading(true);
    try {
      const client = createApiClient();
      const res = await fetchTriageQueue(client, {
        readingStatus: tab,
        limit: 50,
      });
      setDocuments(res.documents);
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Could not load Library documents.",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadLibrary(activeTab);
  }, [activeTab, loadLibrary]);

  async function handleTriage(
    documentId: string,
    patch: { readingStatus?: TriageState; brainStatus?: BrainState },
  ) {
    try {
      const client = createApiClient();
      await triageDocument(client, { documentId, ...patch });
      await loadLibrary(activeTab);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not update Document state.",
      );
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

        {LIBRARY_TABS.map((tab) => (
          <TabsPanel key={tab.value} value={tab.value}>
            {documents.length === 0 ? (
              <EmptyState
                title={`No Documents in ${tab.label}`}
                description="Move reads out of Inbox or import from Kindle and Readwise to fill your Library."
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
                              className="truncate text-base font-medium text-foreground hover:underline"
                            >
                              {doc.title}
                            </Link>
                            <Badge variant={brainBadgeVariant(doc.brainStatus)}>
                              {doc.brainStatus === "evergreen" ? (
                                <Sprout className="size-3" aria-hidden="true" />
                              ) : null}
                              <span>{doc.brainStatus}</span>
                            </Badge>
                            <Badge variant="outline">{doc.kind}</Badge>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                            {doc.author ? <span>{doc.author}</span> : null}
                            <span>Cache: {doc.fetchStatus}</span>
                            {doc.canonicalUrl ? (
                              <a
                                href={doc.canonicalUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1 hover:text-foreground hover:underline"
                              >
                                <ExternalLink
                                  className="size-3"
                                  aria-hidden="true"
                                />
                                <span>Source</span>
                              </a>
                            ) : null}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              void handleTriage(doc.id, {
                                readingStatus: "inbox",
                              })
                            }
                          >
                            <Inbox className="size-3.5" aria-hidden="true" />
                            <span>Inbox</span>
                          </Button>
                          {doc.readingStatus !== "archived" ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              onClick={() =>
                                void handleTriage(doc.id, {
                                  readingStatus: "archived",
                                })
                              }
                            >
                              <Archive
                                className="size-3.5"
                                aria-hidden="true"
                              />
                              <span>Archive</span>
                            </Button>
                          ) : null}
                          {doc.brainStatus !== "evergreen" ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="evergreen"
                              onClick={() =>
                                void handleTriage(doc.id, {
                                  brainStatus: "evergreen",
                                })
                              }
                            >
                              <BookMarked
                                className="size-3.5"
                                aria-hidden="true"
                              />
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
