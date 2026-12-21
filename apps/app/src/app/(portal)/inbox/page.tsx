"use client";

import { captureErrorMessage } from "@/components/capture-error";
import {
  PortalOwnerContext,
  usePortalSessionActive,
} from "@/components/portal-session";
import { getOfflineStoreGeneration } from "@/lib/offline-store";
import {
  useReaderReturn,
  useRestoreReaderRow,
} from "@/components/reader/reader-return";

import {
  type BrainState,
  HttpUrlSchema,
  type TriageState,
} from "@almetia/schemas";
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
  type HotkeyCatalog,
  Input,
  Skeleton,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
  toast,
  useHotkeys,
} from "@almetia/ui";
import { Plus, RefreshCw, RotateCcw, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  buildDocumentReaderHref,
  DocumentListCard,
} from "@/components/document-list-card";
import { PortalErrorCard } from "@/components/portal-error-card";
import {
  addProjectItems,
  type CaptureListItem,
  createApiClient,
  type DocumentItem,
  discardCapture,
  dismissProjectSuggestion,
  fetchTriageQueue,
  type LinkReceipt,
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
} from "@/lib/latest-request";
import { formatSourceLabel } from "@/lib/portal-m2";

type InboxTab = "inbox" | "later";

const TRIAGE_TABS: readonly {
  readonly value: InboxTab;
  readonly label: string;
}[] = [
  { value: "inbox", label: "Inbox" },
  { value: "later", label: "Later" },
];

const INBOX_HOTKEYS = {
  next: {
    keys: "j",
    description: "Select next Document",
    group: "Navigation",
  },
  previous: {
    keys: "k",
    description: "Select previous Document",
    group: "Navigation",
  },
  open: {
    keys: "o",
    description: "Open selected Document",
    group: "Navigation",
  },
  later: {
    keys: "l",
    description: "Move selected Document to Later",
    group: "General",
  },
  archive: {
    keys: "e",
    description: "Archive selected Document",
    group: "General",
  },
  evergreen: {
    keys: "s",
    description: "Keep selected Document in Second Brain",
    group: "General",
  },
} as const satisfies HotkeyCatalog;

type InboxViewState =
  | { readonly kind: "loading"; readonly view: InboxTab }
  | {
      readonly kind: "error";
      readonly view: InboxTab;
      readonly message: string;
    }
  | {
      readonly kind: "ready";
      readonly view: InboxTab;
      readonly items: readonly DocumentItem[];
    };

function InboxLoadingSkeleton() {
  return (
    <div
      className="flex flex-col gap-3"
      aria-busy="true"
      aria-label="Loading Documents"
    >
      <Card>
        <CardContent className="flex flex-col gap-2 pt-5">
          <Skeleton className="h-5 w-64 max-w-full" />
          <Skeleton className="h-4 w-40" />
        </CardContent>
      </Card>
      <Card>
        <CardContent className="flex flex-col gap-2 pt-5">
          <Skeleton className="h-5 w-52 max-w-full" />
          <Skeleton className="h-4 w-32" />
        </CardContent>
      </Card>
    </div>
  );
}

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
        <CardTitle level={2} className="text-sm font-medium">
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
                    <Badge variant="outline">
                      {formatSourceLabel(capture.provider)}
                    </Badge>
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

type LinkSave =
  | { readonly kind: "idle" | "saving" }
  | { readonly kind: "saved"; readonly receipt: LinkReceipt }
  | {
      readonly kind: "error";
      readonly url: string;
      readonly title: string;
      readonly idempotencyKey: string;
      readonly message: string;
    };

function SavedLink({
  receipt,
  activeTab,
}: {
  readonly receipt: LinkReceipt;
  readonly activeTab: InboxTab;
}) {
  const { capture } = useReaderReturn();
  const { document, deduplicated, jobQueued } = receipt;
  const original =
    document.fetchStatus === "failed"
      ? HttpUrlSchema.safeParse(document.canonicalUrl).data
      : undefined;
  const copyStatus = {
    pending: jobQueued ? "Copy queued." : "Copy pending.",
    fetching: "Copy in progress.",
    ready: "Copy ready.",
    failed:
      original && document.fetchError !== "blocked_target"
        ? "Copy failed. Open the Document to retry."
        : "Copy failed.",
  }[document.fetchStatus];

  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-gray-alpha-100 pt-3 text-sm">
      <div className="min-w-0 flex-1 basis-56">
        <p className="font-medium [overflow-wrap:anywhere]">{document.title}</p>
        <p className="text-muted-foreground">
          {deduplicated ? "Already saved." : "Link saved."} {copyStatus}
        </p>
      </div>
      <Link
        data-reader-row="saved-link"
        href={buildDocumentReaderHref(document.id, "/inbox")}
        onClick={(event) =>
          capture(event, { page: "inbox", tab: activeTab, receipt })
        }
        className="inline-flex min-h-11 items-center font-medium underline underline-offset-4 focus-visible:ring-2"
      >
        Open Document
      </Link>
      {original ? (
        <a
          href={original}
          target="_blank"
          rel="noreferrer"
          className="inline-flex min-h-11 items-center text-muted-foreground underline underline-offset-4 hover:text-foreground focus-visible:ring-2"
        >
          Open original
        </a>
      ) : null}
    </div>
  );
}

function SaveUrlCard({
  activeTab,
  onSaved,
}: {
  readonly activeTab: InboxTab;
  readonly onSaved: () => Promise<void>;
}) {
  const { entry } = useReaderReturn();
  const expectedOwnerId = useContext(PortalOwnerContext);
  const receipt =
    entry?.origin.page === "inbox" ? entry.origin.receipt : undefined;
  const saveParam = useSearchParams().get("save");
  const urlField = useRef<HTMLInputElement>(null);
  const [urlInput, setUrlInput] = useState("");
  const [titleInput, setTitleInput] = useState("");
  const [save, setSave] = useState<LinkSave>(
    receipt ? { kind: "saved", receipt } : { kind: "idle" },
  );
  const saving = save.kind === "saving";
  const url = urlInput.trim();
  const title = titleInput.trim();
  const retry =
    save.kind === "error" && save.url === url && save.title === title
      ? save
      : null;

  useEffect(() => {
    const location = new URL(window.location.href);
    if ((saveParam ?? location.searchParams.get("save")) !== "link") return;
    location.searchParams.delete("save");
    window.history.replaceState(null, "", location);
    urlField.current?.focus();
  }, [saveParam]);

  async function handleSaveUrl(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || url.length === 0) return;
    const generation = getOfflineStoreGeneration();
    const idempotencyKey =
      retry?.idempotencyKey ?? globalThis.crypto.randomUUID();
    setSave({ kind: "saving" });
    try {
      const receipt = await saveUrl(createApiClient({ expectedOwnerId }), {
        url,
        ...(title ? { title } : {}),
        idempotencyKey,
      });
      if (generation !== getOfflineStoreGeneration()) return;
      setUrlInput("");
      setTitleInput("");
      setSave({ kind: "saved", receipt });
    } catch (err) {
      setSave({
        kind: "error",
        url,
        title,
        idempotencyKey,
        message: captureErrorMessage(err, "link"),
      });
      return;
    }
    await onSaved();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle level={2} className="text-sm font-medium">
          Save a link
        </CardTitle>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={(event) => void handleSaveUrl(event)}
          className="flex flex-col gap-3 sm:flex-row sm:items-end"
        >
          <Field className="min-w-0 flex-1">
            <FieldLabel>URL</FieldLabel>
            <Input
              ref={urlField}
              type="url"
              disabled={saving}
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
              disabled={saving}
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
        {retry ? (
          <p role="alert" className="mt-2 text-sm text-destructive">
            {retry.message}
          </p>
        ) : null}
        <div role="status" aria-label="Link save result">
          {save.kind === "saved" ? (
            <SavedLink receipt={save.receipt} activeTab={activeTab} />
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

function InboxQueueTabs({
  activeTab,
  viewState,
  clampedSelectedIndex,
  retryingId,
  suggestionsByDocId,
  busySuggestionKey,
  onSelectTab,
  onRetryLoad,
  onRetryCache,
  onTriage,
  onDeleted,
  onConfirmSuggestion,
  onDismissSuggestion,
}: {
  readonly activeTab: InboxTab;
  readonly viewState: InboxViewState;
  readonly clampedSelectedIndex: number;
  readonly retryingId: string | null;
  readonly suggestionsByDocId: Readonly<
    Record<string, readonly ProjectRoutingSuggestion[]>
  >;
  readonly busySuggestionKey: string | null;
  readonly onSelectTab: (tab: InboxTab) => void;
  readonly onRetryLoad: (tab: InboxTab) => void;
  readonly onRetryCache: (documentId: string) => void;
  readonly onDeleted: (id: string) => void;
  readonly onTriage: (
    documentId: string,
    patch: { readingStatus?: TriageState; brainStatus?: BrainState },
  ) => void;
  readonly onConfirmSuggestion: (documentId: string, projectId: string) => void;
  readonly onDismissSuggestion: (documentId: string, projectId: string) => void;
}) {
  const { capture } = useReaderReturn();
  return (
    <Tabs
      value={activeTab}
      onClickCapture={(event) =>
        capture(event, { page: "inbox", tab: activeTab })
      }
      onValueChange={(value) => {
        if (value === "inbox" || value === "later") {
          onSelectTab(value);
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
        const tabState =
          viewState.view === tab.value
            ? viewState
            : ({ kind: "loading", view: tab.value } as const);
        return (
          <TabsPanel key={tab.value} value={tab.value}>
            {tabState.kind === "loading" ? (
              <InboxLoadingSkeleton />
            ) : tabState.kind === "error" ? (
              <PortalErrorCard
                title="Could not load Inbox"
                message={tabState.message}
                onRetry={() => onRetryLoad(tab.value)}
              />
            ) : tabState.items.length === 0 ? (
              <EmptyState
                title={`No Documents in ${tab.label}`}
                description="Save a link above or import your Readwise and Kindle libraries from Import."
              />
            ) : (
              <ul className="flex flex-col gap-3">
                {tabState.items.map((doc, index) => {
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
                        fromPath="/inbox"
                        selected={
                          tab.value === activeTab &&
                          index === clampedSelectedIndex
                        }
                        retrying={retryingId === doc.id}
                        onRetryCache={onRetryCache}
                        onTriage={onTriage}
                        onDeleted={onDeleted}
                        suggestions={docSuggestions}
                        busySuggestionProjectId={busyProjectId}
                        onConfirmSuggestion={onConfirmSuggestion}
                        onDismissSuggestion={onDismissSuggestion}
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
  );
}

function useInboxSuggestions() {
  const [suggestionsByDocId, setSuggestionsByDocId] = useState<
    Readonly<Record<string, readonly ProjectRoutingSuggestion[]>>
  >({});
  const [busySuggestionKey, setBusySuggestionKey] = useState<string | null>(
    null,
  );

  const removeSuggestionLocally = useCallback(
    (documentId: string, projectId: string) => {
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
    },
    [],
  );

  const confirmSuggestion = useCallback(
    async (documentId: string, projectId: string) => {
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
    },
    [removeSuggestionLocally],
  );

  const dismissSuggestion = useCallback(
    async (documentId: string, projectId: string) => {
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
    },
    [removeSuggestionLocally],
  );

  return {
    suggestionsByDocId,
    setSuggestionsByDocId,
    busySuggestionKey,
    confirmSuggestion,
    dismissSuggestion,
  };
}

export default function TriageQueuePage() {
  const active = usePortalSessionActive();
  if (!active)
    return (
      <EmptyState
        title="Session changed"
        description="Sign in again to open Inbox."
      />
    );
  return <TriageQueue />;
}

function TriageQueue() {
  const router = useRouter();
  const { entry, remember } = useReaderReturn();
  const saved = entry?.origin.page === "inbox" ? entry : null;
  const [activeTab, setActiveTab] = useState<InboxTab>(
    entry?.origin.page === "inbox" ? entry.origin.tab : "inbox",
  );
  const [viewState, setViewState] = useState<InboxViewState>({
    kind: "loading",
    view: activeTab,
  });
  const [selectedIndex, setSelectedIndex] = useState(saved?.index ?? 0);
  const [loading, setLoading] = useState(true);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [captureRefreshTick, setCaptureRefreshTick] = useState(0);
  const {
    suggestionsByDocId,
    setSuggestionsByDocId,
    busySuggestionKey,
    confirmSuggestion,
    dismissSuggestion,
  } = useInboxSuggestions();
  const [requestGuard] = useState(() =>
    createLatestRequestGuard<InboxTab>(activeTab),
  );

  const loadQueue = useCallback(
    async (tab: InboxTab) => {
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
        setViewState({ kind: "ready", view: tab, items: res.documents });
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
          const message =
            err instanceof Error
              ? err.message
              : "Could not load Documents. Check your connection.";
          setViewState({ kind: "error", view: tab, message });
          toast.error(message);
        }
      } finally {
        setLoading((prev) =>
          requestGuard.isCurrent(token, tab) ? false : prev,
        );
      }
    },
    [requestGuard, setSuggestionsByDocId],
  );

  useEffect(() => {
    requestGuard.setActiveView(activeTab);
    void loadQueue(activeTab);
    return () => {
      requestGuard.invalidate();
    };
  }, [activeTab, loadQueue, requestGuard]);

  const handleTriage = useCallback(
    async (
      documentId: string,
      patch: { readingStatus?: TriageState; brainStatus?: BrainState },
    ) => {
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
    },
    [loadQueue, requestGuard],
  );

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

  const activeItems =
    viewState.kind === "ready" && viewState.view === activeTab
      ? viewState.items
      : [];
  const clampedSelectedIndex =
    activeItems.length === 0
      ? -1
      : Math.min(selectedIndex, activeItems.length - 1);
  const selectedDoc =
    clampedSelectedIndex >= 0 ? activeItems[clampedSelectedIndex] : undefined;

  useHotkeys(INBOX_HOTKEYS, {
    next:
      activeItems.length > 1
        ? () => {
            setSelectedIndex((prev) =>
              Math.min(
                activeItems.length - 1,
                Math.min(prev, activeItems.length - 1) + 1,
              ),
            );
          }
        : null,
    previous:
      activeItems.length > 1
        ? () => {
            setSelectedIndex((prev) =>
              Math.max(0, Math.min(prev, activeItems.length - 1) - 1),
            );
          }
        : null,
    open:
      selectedDoc !== undefined
        ? () => {
            remember(selectedDoc.id, { page: "inbox", tab: activeTab });
            router.push(buildDocumentReaderHref(selectedDoc.id, "/inbox"));
          }
        : null,
    later:
      selectedDoc !== undefined && activeTab === "inbox"
        ? () => {
            void handleTriage(selectedDoc.id, { readingStatus: "later" });
          }
        : null,
    archive:
      selectedDoc !== undefined
        ? () => {
            void handleTriage(selectedDoc.id, { readingStatus: "archived" });
          }
        : null,
    evergreen:
      selectedDoc !== undefined && selectedDoc.brainStatus !== "evergreen"
        ? () => {
            void handleTriage(selectedDoc.id, { brainStatus: "evergreen" });
          }
        : null,
  });

  const restoreAfterRemoval = useRestoreReaderRow(
    saved?.origin.page === "inbox" && saved.origin.tab === activeTab
      ? saved
      : null,
    viewState.kind === "ready" && viewState.view === activeTab,
    { select: setSelectedIndex },
  );
  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Inbox
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Triage incoming links and Later queue reads. Archived Documents live
            in Library.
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

      <Suspense fallback={null}>
        <SaveUrlCard
          activeTab={activeTab}
          onSaved={() => loadQueue(activeTab)}
        />
      </Suspense>

      <InboxQueueTabs
        activeTab={activeTab}
        viewState={viewState}
        clampedSelectedIndex={clampedSelectedIndex}
        retryingId={retryingId}
        suggestionsByDocId={suggestionsByDocId}
        busySuggestionKey={busySuggestionKey}
        onSelectTab={(value) => {
          requestGuard.setActiveView(value);
          setSelectedIndex(0);
          setViewState((prev) =>
            prev.view === value ? prev : { kind: "loading", view: value },
          );
          setActiveTab(value);
        }}
        onRetryLoad={(tab) => void loadQueue(tab)}
        onRetryCache={(id) => void handleRetryCache(id)}
        onTriage={(id, patch) => void handleTriage(id, patch)}
        onDeleted={(id) => {
          restoreAfterRemoval(id);
          setViewState((previous) =>
            previous.kind === "ready"
              ? {
                  ...previous,
                  items: previous.items.filter((doc) => doc.id !== id),
                }
              : previous,
          );
        }}
        onConfirmSuggestion={(docId, projectId) =>
          void confirmSuggestion(docId, projectId)
        }
        onDismissSuggestion={(docId, projectId) =>
          void dismissSuggestion(docId, projectId)
        }
      />
    </div>
  );
}
