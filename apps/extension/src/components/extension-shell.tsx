import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
  AlmetiaMark,
  Badge,
  Button,
  Card,
  CardContent,
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
  EmptyState,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
  Separator,
  Switch,
  SwitchThumb,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
  Textarea,
  ThemePreferences,
  ThemeSwitch,
  Toaster,
  toast,
} from "@almetia/ui";
import {
  ArrowUpRight,
  ChevronDown,
  Highlighter,
  PanelRightOpen,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import {
  authenticateExtension,
  clearExtensionConfig,
  readExtensionConfig,
  resolveExtensionAuthState,
  saveExtensionConfig,
  updateExtensionAuthStatus,
} from "../lib/auth";
import {
  buildPortalDocumentUrl,
  buildPortalSettingsBillingUrl,
  buildPortalTokensUrl,
  type CachedProject,
  CachedProjectSchema,
  captureActivePage,
  cleanYouTubeTabTitle,
  clipPageAndOptionalHighlight,
  createDocumentHighlight,
  createProject,
  createStandaloneHighlight,
  DEFAULT_API_BASE_URL,
  DEFAULT_PORTAL_BASE_URL,
  derivePortalBaseUrl,
  type DocumentDetailHighlight,
  type DocumentSummaryItem,
  ExtensionApiError,
  type ExtensionConfig,
  type ExtensionPreferences,
  ExtensionPreferencesSchema,
  type FetchLike,
  findDocumentByUrl,
  formatSpaceDisplayName,
  getDocumentDetail,
  isRetryableCaptureError,
  isYouTubeVideoUrl,
  listProjects,
  normalizeBaseUrl,
  STORAGE_KEY_CONFIG,
  STORAGE_KEY_PREFERENCES,
  STORAGE_KEY_PROJECTS_CACHE,
  testApiConnection,
  validateClippableUrl,
} from "../lib/clipper";
import { SidepanelNotificationSchema } from "../lib/messages";
import {
  clearOfflineQueue,
  createIndexedDbPayloadStore,
  createMemoryPayloadStore,
  discardOfflineQueueEntry,
  enqueueDocumentHighlight,
  enqueuePageCapture,
  enqueueStandaloneHighlight,
  flushOfflineQueue,
  OFFLINE_QUEUE_ALARM_NAME,
  type OfflineQueueEntry,
  purgeForeignOfflineQueueEntries,
  readOfflineQueue,
  resumeAuthPausedQueueEntries,
  retryOfflineQueueEntry,
  STORAGE_KEY_OFFLINE_QUEUE,
} from "../lib/offline-queue";
import {
  detectExtensionBrowser,
  ensureOptionalOriginPermission,
  openExtensionSidePanel,
  tryGetWebExtApi,
} from "../lib/webext";

const INBOX_PROJECT_VALUE = "__inbox__";

interface ActiveTabState {
  readonly id: number | undefined;
  readonly windowId: number | undefined;
  readonly url: string | undefined;
  readonly title: string | undefined;
}

interface ClipOutcome {
  readonly message: string;
  readonly portalUrl: string | null;
  readonly queuedOffline?: boolean;
}

export interface ExtensionShellProps {
  readonly surface: "popup" | "sidepanel";
  readonly fetchImpl?: FetchLike;
}

const BgClipResponseSchema = z.object({
  ok: z.boolean(),
  mode: z.enum(["page_as_seen", "url_only"]).optional(),
  queuedOffline: z.boolean().optional(),
  queuedChainedWork: z.boolean().optional(),
  truncatedToUrlOnly: z.boolean().optional(),
  captureEventId: z.string().optional(),
  documentId: z.string().nullable().optional(),
  portalUrl: z.string().nullable().optional(),
  highlightId: z.string().nullable().optional(),
  uploadedImageCount: z.number().optional(),
  authExpired: z.boolean().optional(),
  spaceLapsed: z.boolean().optional(),
  error: z.string().optional(),
});

const BgAuthResponseSchema = z.object({
  ok: z.boolean(),
  outcome: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("connected"), config: z.unknown() }),
      z.object({ kind: z.literal("denied"), message: z.string() }),
      z.object({ kind: z.literal("lapsed"), message: z.string() }),
      z.object({ kind: z.literal("error"), message: z.string() }),
    ])
    .optional(),
});

const BgHighlightResponseSchema = z.object({
  ok: z.boolean(),
  standalone: z.boolean().optional(),
  mode: z.enum(["page_as_seen", "url_only"]).optional(),
  truncatedToUrlOnly: z.boolean().optional(),
  documentId: z.string().nullable().optional(),
  highlightId: z.string().nullable().optional(),
  queuedOffline: z.boolean().optional(),
  queuedChainedWork: z.boolean().optional(),
  authExpired: z.boolean().optional(),
  spaceLapsed: z.boolean().optional(),
  error: z.string().optional(),
});

function formatClipOutcomeMessage(input: {
  readonly requestedMode: "page_as_seen" | "url_only";
  readonly actualMode: "page_as_seen" | "url_only";
  readonly truncatedToUrlOnly: boolean;
  readonly queuedOffline: boolean;
  readonly queuedChainedWork: boolean;
  readonly hasHighlight: boolean;
}): { readonly message: string; readonly fellBackToUrlOnly: boolean } {
  const fellBackToUrlOnly =
    input.requestedMode === "page_as_seen" &&
    (input.actualMode === "url_only" || input.truncatedToUrlOnly);
  if (fellBackToUrlOnly) {
    const prefix = input.truncatedToUrlOnly
      ? "Page exceeded 5 MB."
      : "Page DOM unavailable.";
    const suffix = input.queuedOffline
      ? "URL queued offline for server fetch."
      : input.queuedChainedWork
        ? "URL and highlight queued for server fetch."
        : input.hasHighlight
          ? "Saved URL and highlight for server fetch."
          : "Saved URL only for server fetch.";
    return { message: `${prefix} ${suffix}`, fellBackToUrlOnly: true };
  }
  const message = input.queuedOffline
    ? "Saved to offline queue. Will sync automatically."
    : input.queuedChainedWork
      ? "Page and highlight queued for extraction."
      : input.hasHighlight
        ? "Page and highlight saved."
        : input.actualMode === "page_as_seen"
          ? "Page saved as seen."
          : "URL saved to Triage Inbox.";
  return { message, fellBackToUrlOnly: false };
}

function scheduleQueueRetryAlarm(webext: WebExtApi): void {
  void webext.alarms?.create(OFFLINE_QUEUE_ALARM_NAME, { delayInMinutes: 1 });
}

function createDefaultPayloadStore() {
  return typeof indexedDB !== "undefined"
    ? createIndexedDbPayloadStore()
    : createMemoryPayloadStore();
}

async function readStoredPreferences(
  storage: WebExtStorageArea,
): Promise<ExtensionPreferences> {
  const raw = await storage.get(STORAGE_KEY_PREFERENCES);
  const parsed = ExtensionPreferencesSchema.safeParse(
    raw[STORAGE_KEY_PREFERENCES],
  );
  return parsed.success
    ? parsed.data
    : {
        pageAsSeenDefault: true,
        lastProjectId: null,
        defaultReadingStatus: "inbox",
      };
}

async function readCachedProjects(
  storage: WebExtStorageArea,
): Promise<readonly CachedProject[]> {
  const raw = await storage.get(STORAGE_KEY_PROJECTS_CACHE);
  const parsed = z
    .array(CachedProjectSchema)
    .safeParse(raw[STORAGE_KEY_PROJECTS_CACHE]);
  return parsed.success ? parsed.data : [];
}

async function queryActiveTab(api: WebExtApi): Promise<{
  readonly tab: ActiveTabState;
  readonly selection: string;
  readonly transcript: string;
}> {
  const tabs = await api.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  let selection = "";
  let transcript = "";
  let pageTitle = tab?.title;

  if (tab?.id !== undefined) {
    try {
      const results = await api.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const selectedText = window.getSelection()?.toString() ?? "";
          const segments = Array.from(
            document.querySelectorAll("ytd-transcript-segment-renderer"),
          );
          const transcriptLines: string[] = [];
          for (const segment of segments) {
            const ts =
              segment
                .querySelector(".segment-timestamp")
                ?.textContent?.trim() ?? "";
            const body =
              segment.querySelector(".segment-text")?.textContent?.trim() ?? "";
            if (body.length > 0) {
              transcriptLines.push(ts.length > 0 ? `[${ts}] ${body}` : body);
            }
          }
          const ytHeading =
            document
              .querySelector("ytd-watch-metadata h1 yt-formatted-string")
              ?.textContent?.trim() ?? "";
          return {
            selection: selectedText,
            transcript: transcriptLines.join("\n"),
            title: ytHeading,
          };
        },
      });
      const raw: unknown = results[0]?.result;
      if (typeof raw === "string") {
        if (raw.trim().length > 0) {
          selection = raw.trim();
        }
      } else if (typeof raw === "object" && raw !== null) {
        const sel = Reflect.get(raw, "selection");
        if (typeof sel === "string" && sel.trim().length > 0) {
          selection = sel.trim();
        }
        const tr = Reflect.get(raw, "transcript");
        if (typeof tr === "string" && tr.trim().length > 0) {
          transcript = tr.trim();
        }
        const heading = Reflect.get(raw, "title");
        if (typeof heading === "string" && heading.trim().length > 0) {
          pageTitle = heading.trim();
        }
      }
    } catch {
      selection = "";
      transcript = "";
    }
  }

  return {
    tab: {
      id: tab?.id,
      windowId: tab?.windowId,
      url: tab?.url,
      title: isYouTubeVideoUrl(tab?.url)
        ? (cleanYouTubeTabTitle(pageTitle) ?? pageTitle)
        : pageTitle,
    },
    selection,
    transcript,
  };
}

function formatQueueStatusBadge(status: OfflineQueueEntry["status"]): {
  readonly label: string;
  readonly variant: "default" | "highlight" | "destructive" | "primary";
} {
  switch (status) {
    case "pending":
      return { label: "Queued", variant: "default" };
    case "polling":
      return { label: "Syncing", variant: "primary" };
    case "paused_auth":
      return { label: "Reconnect", variant: "highlight" };
    case "paused_lapsed":
      return { label: "Billing", variant: "highlight" };
    case "failed":
      return { label: "Failed", variant: "destructive" };
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

function browserDisplayName(browser: "chrome" | "edge" | "firefox"): string {
  if (browser === "firefox") return "Firefox";
  if (browser === "edge") return "Edge";
  return "Chrome";
}

export function ExtensionShell({ surface, fetchImpl }: ExtensionShellProps) {
  const effectiveFetch = fetchImpl ?? fetch;
  const useBackgroundTransport = fetchImpl === undefined;
  const browser = detectExtensionBrowser();

  const [ready, setReady] = useState(false);
  const [activeConfig, setActiveConfig] = useState<ExtensionConfig | null>(
    null,
  );
  const [view, setView] = useState<"setup" | "main">("setup");
  const [activeTabKey, setActiveTabKey] = useState("clip");

  const [token, setToken] = useState("");
  const [apiBaseUrl, setApiBaseUrl] = useState(DEFAULT_API_BASE_URL);
  const [portalBaseUrl, setPortalBaseUrl] = useState(DEFAULT_PORTAL_BASE_URL);
  const [manualOpen, setManualOpen] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);

  const [activeTab, setActiveTab] = useState<ActiveTabState>({
    id: undefined,
    windowId: undefined,
    url: undefined,
    title: undefined,
  });
  const [pageAsSeen, setPageAsSeen] = useState(true);
  const [selectedProjectId, setSelectedProjectId] =
    useState<string>(INBOX_PROJECT_VALUE);
  const [projects, setProjects] = useState<readonly CachedProject[]>([]);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [creatingProject, setCreatingProject] = useState(false);

  const [selectionText, setSelectionText] = useState("");
  const [transcriptText, setTranscriptText] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [outcome, setOutcome] = useState<ClipOutcome | null>(null);

  const [existingDoc, setExistingDoc] = useState<DocumentSummaryItem | null>(
    null,
  );
  const [pageHighlights, setPageHighlights] = useState<
    readonly DocumentDetailHighlight[]
  >([]);
  const [quickHighlightText, setQuickHighlightText] = useState("");
  const [quickHighlightNote, setQuickHighlightNote] = useState("");
  const [queueEntries, setQueueEntries] = useState<
    readonly OfflineQueueEntry[]
  >([]);
  const [syncingQueue, setSyncingQueue] = useState(false);
  const tabGenRef = useRef(0);
  const activeConfigRef = useRef<ExtensionConfig | null>(null);
  const activeTabIdRef = useRef<number | undefined>(undefined);
  const activeWindowIdRef = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeConfigRef.current = activeConfig;
  }, [activeConfig]);

  useEffect(() => {
    activeTabIdRef.current = activeTab.id;
    activeWindowIdRef.current = activeTab.windowId;
  }, [activeTab.id, activeTab.windowId]);

  const hydratePageAndProjects = useCallback(
    async (
      webext: WebExtApi,
      config: ExtensionConfig,
      tabUrl: string | undefined,
      options?: {
        readonly skipProjects?: boolean;
        readonly generation?: number;
      },
    ) => {
      const generation = options?.generation ?? tabGenRef.current;
      const authState = resolveExtensionAuthState(config);
      if (authState.kind === "expired") return;

      if (options?.skipProjects !== true) {
        try {
          const fetchedProjects = await listProjects(config, effectiveFetch);
          setProjects(fetchedProjects);
          const activeIds = new Set(
            fetchedProjects
              .filter((p) => p.status === "active")
              .map((p) => p.id),
          );
          setSelectedProjectId((current) => {
            if (current === INBOX_PROJECT_VALUE || activeIds.has(current)) {
              return current;
            }
            void readStoredPreferences(webext.storage.local).then((prefs) =>
              webext.storage.local.set({
                [STORAGE_KEY_PREFERENCES]: { ...prefs, lastProjectId: null },
              }),
            );
            return INBOX_PROJECT_VALUE;
          });
          await webext.storage.local.set({
            [STORAGE_KEY_PROJECTS_CACHE]: fetchedProjects,
          });
        } catch (error) {
          if (error instanceof ExtensionApiError && error.isAuthError) {
            const updated = await updateExtensionAuthStatus(
              "expired",
              webext.storage.local,
            );
            if (updated !== null) setActiveConfig(updated);
            return;
          }
        }
      }

      if (generation !== tabGenRef.current) return;
      if (tabUrl === undefined) {
        setExistingDoc(null);
        setPageHighlights([]);
        return;
      }
      const checked = validateClippableUrl(tabUrl);
      if (!checked.ok) {
        setExistingDoc(null);
        setPageHighlights([]);
        return;
      }

      try {
        const found = await findDocumentByUrl(
          config,
          checked.url,
          effectiveFetch,
        );
        if (generation !== tabGenRef.current) return;
        setExistingDoc(found);
        if (found !== null) {
          const detail = await getDocumentDetail(
            config,
            found.id,
            effectiveFetch,
          );
          if (generation !== tabGenRef.current) return;
          setPageHighlights(detail.highlights);
        } else {
          setPageHighlights([]);
        }
      } catch (error) {
        if (generation !== tabGenRef.current) return;
        if (error instanceof ExtensionApiError && error.isAuthError) {
          const updated = await updateExtensionAuthStatus(
            "expired",
            webext.storage.local,
          );
          if (updated !== null) setActiveConfig(updated);
        }
      }
    },
    [effectiveFetch],
  );

  const syncActiveTabState = useCallback(
    async (
      webext: WebExtApi,
      config: ExtensionConfig,
      skipProjects: boolean,
    ) => {
      const generation = tabGenRef.current + 1;
      tabGenRef.current = generation;
      setExistingDoc(null);
      setPageHighlights([]);
      setSelectionText("");
      setNote("");
      setQuickHighlightText("");
      setQuickHighlightNote("");
      setTranscriptText("");
      setOutcome(null);

      const tabResult = await queryActiveTab(webext);
      if (!mountedRef.current || generation !== tabGenRef.current) return null;
      setActiveTab(tabResult.tab);
      activeTabIdRef.current = tabResult.tab.id;
      activeWindowIdRef.current = tabResult.tab.windowId;
      if (tabResult.selection.length > 0) {
        setSelectionText(tabResult.selection);
        setQuickHighlightText(tabResult.selection);
      }
      if (tabResult.transcript.length > 0) {
        setTranscriptText(tabResult.transcript);
      }
      void hydratePageAndProjects(webext, config, tabResult.tab.url, {
        skipProjects,
        generation,
      });
      return tabResult;
    },
    [hydratePageAndProjects],
  );

  const handleRefreshActiveTab = useCallback(async () => {
    const webext = tryGetWebExtApi();
    const cfg = activeConfigRef.current;
    if (webext === null || cfg === null) return;
    const result = await syncActiveTabState(webext, cfg, true);
    if (result !== null && result.tab.url === undefined) {
      toast.info(
        "Click the Almetia toolbar icon on this tab to grant activeTab access.",
      );
    }
  }, [syncActiveTabState]);

  useEffect(() => {
    let cancelled = false;
    const webext = tryGetWebExtApi();
    if (webext === null) {
      setReady(true);
      return;
    }

    void (async () => {
      const [stored, prefs, cachedProjects, queue] = await Promise.all([
        readExtensionConfig(webext.storage.local),
        readStoredPreferences(webext.storage.local),
        readCachedProjects(webext.storage.local),
        readOfflineQueue(webext.storage.local),
      ]);
      if (cancelled) return;

      setPageAsSeen(prefs.pageAsSeenDefault);
      setSelectedProjectId(prefs.lastProjectId ?? INBOX_PROJECT_VALUE);
      setProjects(cachedProjects);
      setQueueEntries(queue);

      if (stored === null) {
        setActiveConfig(null);
        activeConfigRef.current = null;
        setApiBaseUrl(DEFAULT_API_BASE_URL);
        setPortalBaseUrl(DEFAULT_PORTAL_BASE_URL);
        setView("setup");
        setReady(true);
        return;
      }

      setActiveConfig(stored);
      activeConfigRef.current = stored;
      setToken(stored.token);
      setApiBaseUrl(stored.apiBaseUrl);
      setPortalBaseUrl(derivePortalBaseUrl(stored));
      setView("main");

      await syncActiveTabState(webext, stored, false);
      if (!cancelled) {
        setReady(true);
      }
    })();

    const onStorageChanged = (
      changes: Record<string, WebExtStorageChange>,
      areaName: string,
    ) => {
      if (areaName !== "local") return;
      if (STORAGE_KEY_OFFLINE_QUEUE in changes) {
        void readOfflineQueue(webext.storage.local).then((nextQueue) => {
          if (!cancelled) setQueueEntries(nextQueue);
        });
      }
      if (STORAGE_KEY_CONFIG in changes) {
        void readExtensionConfig(webext.storage.local).then((nextConfig) => {
          if (cancelled) return;
          const prevConfig = activeConfigRef.current;
          setActiveConfig(nextConfig);
          activeConfigRef.current = nextConfig;
          if (nextConfig === null) {
            tabGenRef.current += 1;
            setToken("");
            setProjects([]);
            setSelectedProjectId(INBOX_PROJECT_VALUE);
            setExistingDoc(null);
            setPageHighlights([]);
            setOutcome(null);
            setDisconnectOpen(false);
            setView("setup");
          } else {
            setToken(nextConfig.token);
            setApiBaseUrl(nextConfig.apiBaseUrl);
            setPortalBaseUrl(derivePortalBaseUrl(nextConfig));
            if (prevConfig === null) {
              setView("main");
              void syncActiveTabState(webext, nextConfig, false);
            } else if (
              prevConfig.token !== nextConfig.token ||
              prevConfig.spaceId !== nextConfig.spaceId
            ) {
              void syncActiveTabState(webext, nextConfig, false);
            }
          }
        });
      }
    };
    webext.storage.onChanged?.addListener(onStorageChanged);

    const onTabActivated = (activeInfo: {
      readonly tabId: number;
      readonly windowId: number;
    }) => {
      const cfg = activeConfigRef.current;
      if (cfg === null) return;
      if (
        activeWindowIdRef.current !== undefined &&
        activeInfo.windowId !== activeWindowIdRef.current
      ) {
        return;
      }
      if (
        activeTabIdRef.current !== undefined &&
        activeInfo.tabId === activeTabIdRef.current
      ) {
        return;
      }
      void syncActiveTabState(webext, cfg, true);
    };
    const onTabUpdated = (
      tabId: number,
      changeInfo: { readonly status?: string; readonly url?: string },
    ) => {
      const cfg = activeConfigRef.current;
      if (cfg === null) return;
      if (
        activeTabIdRef.current !== undefined &&
        tabId !== activeTabIdRef.current
      ) {
        return;
      }
      if (changeInfo.url !== undefined || changeInfo.status === "complete") {
        void syncActiveTabState(webext, cfg, true);
      }
    };
    const onRuntimeMessage = (rawMessage: unknown) => {
      const parsed = SidepanelNotificationSchema.safeParse(rawMessage);
      if (!parsed.success) return undefined;
      const cfg = activeConfigRef.current;
      if (cfg !== null) {
        void syncActiveTabState(webext, cfg, true);
      }
      return undefined;
    };

    if (surface === "sidepanel") {
      webext.tabs.onActivated?.addListener(onTabActivated);
      webext.tabs.onUpdated?.addListener(onTabUpdated);
      webext.runtime.onMessage?.addListener(onRuntimeMessage);
    }

    return () => {
      cancelled = true;
      webext.storage.onChanged?.removeListener?.(onStorageChanged);
      if (surface === "sidepanel") {
        webext.tabs.onActivated?.removeListener?.(onTabActivated);
        webext.tabs.onUpdated?.removeListener?.(onTabUpdated);
        webext.runtime.onMessage?.removeListener?.(onRuntimeMessage);
      }
    };
  }, [surface, syncActiveTabState]);

  const urlCheck = validateClippableUrl(activeTab.url);
  const needsTabGrant =
    surface === "sidepanel" &&
    activeTab.id !== undefined &&
    activeTab.url === undefined;
  const isYouTubeTab = urlCheck.ok && isYouTubeVideoUrl(urlCheck.url);
  const authState = resolveExtensionAuthState(activeConfig);
  const activePortalBase = derivePortalBaseUrl(
    activeConfig ?? { apiBaseUrl, portalBaseUrl },
  );

  async function persistPreferences(patch: Partial<ExtensionPreferences>) {
    const webext = tryGetWebExtApi();
    if (webext === null) return;
    const current = await readStoredPreferences(webext.storage.local);
    await webext.storage.local.set({
      [STORAGE_KEY_PREFERENCES]: { ...current, ...patch },
    });
  }

  async function handlePkceConnect() {
    const webext = tryGetWebExtApi();
    if (webext === null) return;
    setConnecting(true);
    try {
      const normalizedApi = normalizeBaseUrl(apiBaseUrl);
      const originPermitted = await ensureOptionalOriginPermission(
        normalizedApi,
        webext,
      );
      if (!originPermitted) {
        toast.error(
          "Host permission is required for the configured local API URL.",
        );
        return;
      }

      let outcomeResult:
        | { readonly kind: "connected"; readonly config: ExtensionConfig }
        | { readonly kind: "denied"; readonly message: string }
        | { readonly kind: "lapsed"; readonly message: string }
        | { readonly kind: "error"; readonly message: string };

      if (useBackgroundTransport && webext.runtime.sendMessage !== undefined) {
        const raw = await webext.runtime.sendMessage({
          type: "almetia:authenticate",
          apiBaseUrl: normalizedApi,
          portalBaseUrl: normalizeBaseUrl(portalBaseUrl),
          browser,
        });
        const parsed = BgAuthResponseSchema.safeParse(raw);
        if (parsed.success && parsed.data.outcome !== undefined) {
          if (parsed.data.outcome.kind === "connected") {
            const loaded = await readExtensionConfig(webext.storage.local);
            outcomeResult =
              loaded !== null
                ? { kind: "connected", config: loaded }
                : {
                    kind: "error",
                    message: "Connected token was not persisted.",
                  };
          } else {
            outcomeResult = parsed.data.outcome;
          }
        } else {
          outcomeResult = {
            kind: "error",
            message: "Unexpected response from extension sign-in.",
          };
        }
      } else {
        outcomeResult = await authenticateExtension({
          apiBaseUrl: normalizedApi,
          portalBaseUrl: normalizeBaseUrl(portalBaseUrl),
          browser,
          api: webext,
          fetchImpl: effectiveFetch,
        });
      }

      if (outcomeResult.kind === "connected") {
        setActiveConfig(outcomeResult.config);
        setToken(outcomeResult.config.token);
        setView("main");
        await webext.action.setBadgeText({ text: "" });
        await purgeForeignOfflineQueueEntries(
          {
            storage: webext.storage.local,
            payloadStore: createDefaultPayloadStore(),
          },
          outcomeResult.config,
        );
        const resumed = await resumeAuthPausedQueueEntries(
          webext.storage.local,
          Date.now,
          outcomeResult.config,
        );
        if (resumed > 0) {
          if (
            useBackgroundTransport &&
            webext.runtime.sendMessage !== undefined
          ) {
            await webext.runtime.sendMessage({
              type: "almetia:flush_queue",
              force: true,
            });
          } else {
            await flushOfflineQueue({
              config: outcomeResult.config,
              storage: webext.storage.local,
              payloadStore: createDefaultPayloadStore(),
              fetchImpl: effectiveFetch,
              force: true,
            });
          }
        }
        setQueueEntries(await readOfflineQueue(webext.storage.local));
        const tabResult = await queryActiveTab(webext);
        setActiveTab(tabResult.tab);
        void hydratePageAndProjects(
          webext,
          outcomeResult.config,
          tabResult.tab.url,
        );
        toast.success(
          `Connected to ${formatSpaceDisplayName(outcomeResult.config.spaceName ?? null)}.`,
        );
      } else if (outcomeResult.kind === "lapsed") {
        toast.error(outcomeResult.message);
      } else if (outcomeResult.kind === "denied") {
        toast.info(outcomeResult.message);
      } else {
        toast.error(outcomeResult.message);
      }
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to connect Space.",
      );
    } finally {
      setConnecting(false);
    }
  }

  async function handleManualConnect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const webext = tryGetWebExtApi();
    if (webext === null) return;
    setConnecting(true);
    try {
      const normalizedApi = normalizeBaseUrl(apiBaseUrl);
      const originPermitted = await ensureOptionalOriginPermission(
        normalizedApi,
        webext,
      );
      if (!originPermitted) {
        toast.error(
          "Host permission is required for the configured local API URL.",
        );
        return;
      }

      const candidate: ExtensionConfig = {
        apiBaseUrl: normalizedApi,
        portalBaseUrl: normalizeBaseUrl(portalBaseUrl),
        token: token.trim(),
        authMethod: "pat",
        browser,
        authStatus: "valid",
      };
      const space = await testApiConnection(candidate, effectiveFetch);
      const saved = await saveExtensionConfig(
        { ...candidate, spaceId: space.id, spaceName: space.name },
        webext.storage.local,
      );
      await webext.action.setBadgeText({ text: "" });
      await purgeForeignOfflineQueueEntries(
        {
          storage: webext.storage.local,
          payloadStore: createDefaultPayloadStore(),
        },
        saved,
      );
      const resumed = await resumeAuthPausedQueueEntries(
        webext.storage.local,
        Date.now,
        saved,
      );
      if (resumed > 0) {
        if (
          useBackgroundTransport &&
          webext.runtime.sendMessage !== undefined
        ) {
          await webext.runtime.sendMessage({
            type: "almetia:flush_queue",
            force: true,
          });
        } else {
          await flushOfflineQueue({
            config: saved,
            storage: webext.storage.local,
            payloadStore: createDefaultPayloadStore(),
            fetchImpl: effectiveFetch,
            force: true,
          });
        }
      }
      setQueueEntries(await readOfflineQueue(webext.storage.local));
      setActiveConfig(saved);
      setView("main");
      const tabResult = await queryActiveTab(webext);
      setActiveTab(tabResult.tab);
      void hydratePageAndProjects(webext, saved, tabResult.tab.url);
      toast.success(`Connected to ${formatSpaceDisplayName(space.name)}.`);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to connect Space.",
      );
    } finally {
      setConnecting(false);
    }
  }

  async function handleDisconnect() {
    const webext = tryGetWebExtApi();
    if (webext !== null) {
      await clearOfflineQueue({
        storage: webext.storage.local,
        payloadStore: createDefaultPayloadStore(),
      });
      await webext.storage.local.remove([STORAGE_KEY_PROJECTS_CACHE]);
      await clearExtensionConfig(webext.storage.local);
      await webext.action.setBadgeText({ text: "" });
    }
    setActiveConfig(null);
    setToken("");
    setApiBaseUrl(DEFAULT_API_BASE_URL);
    setPortalBaseUrl(DEFAULT_PORTAL_BASE_URL);
    setProjects([]);
    setQueueEntries([]);
    setExistingDoc(null);
    setPageHighlights([]);
    setOutcome(null);
    setDisconnectOpen(false);
    setView("setup");
    toast.info("Disconnected from Almetia.");
  }

  async function handleCreateProject() {
    const webext = tryGetWebExtApi();
    if (activeConfig === null || newProjectName.trim().length === 0) return;
    setCreatingProject(true);
    try {
      const created = await createProject(
        activeConfig,
        { name: newProjectName.trim() },
        effectiveFetch,
      );
      const nextList = [
        created,
        ...projects.filter((p) => p.id !== created.id),
      ];
      setProjects(nextList);
      setSelectedProjectId(created.id);
      setNewProjectName("");
      setNewProjectOpen(false);
      await persistPreferences({ lastProjectId: created.id });
      if (webext !== null) {
        await webext.storage.local.set({
          [STORAGE_KEY_PROJECTS_CACHE]: nextList,
        });
      }
      toast.success(`Created Project "${created.name}".`);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to create Project.",
      );
    } finally {
      setCreatingProject(false);
    }
  }

  async function handleClip(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const webext = tryGetWebExtApi();
    if (activeConfig === null || !urlCheck.ok || webext === null) return;

    setSaving(true);
    setOutcome(null);
    const submissionGen = tabGenRef.current;
    const chosenProjectId =
      selectedProjectId === INBOX_PROJECT_VALUE ? null : selectedProjectId;
    let savedDocId: string | null = null;
    let youtubeTranscriptAttached = false;

    try {
      if (isYouTubeTab) {
        const result = await clipPageAndOptionalHighlight(
          activeConfig,
          {
            url: urlCheck.url,
            title: activeTab.title,
            selectionText,
            note,
            projectId: chosenProjectId,
            ...(transcriptText.trim().length > 0 ? { transcriptText } : {}),
            onProgress: (progress) => {
              if (progress.documentId !== undefined) {
                savedDocId = progress.documentId;
              }
              if (progress.transcriptAttached === true) {
                youtubeTranscriptAttached = true;
              }
            },
          },
          effectiveFetch,
        );
        const message = result.transcriptAttached
          ? result.highlightId !== null
            ? "Video, transcript, and highlight saved."
            : "Video and transcript saved."
          : result.highlightId !== null
            ? "Video and highlight saved."
            : "Video saved to Almetia.";
        if (submissionGen === tabGenRef.current) {
          setOutcome({ message, portalUrl: result.portalUrl });
          setSelectionText("");
          setTranscriptText("");
          setNote("");
        }
        toast.success(message);
        return;
      }

      const effectiveMode = pageAsSeen ? "page_as_seen" : "url_only";

      if (useBackgroundTransport && webext.runtime.sendMessage !== undefined) {
        const raw = await webext.runtime.sendMessage({
          type: "almetia:clip_page",
          tabId: activeTab.id,
          url: urlCheck.url,
          title: activeTab.title,
          mode: effectiveMode,
          projectId: chosenProjectId,
          selectionText:
            selectionText.trim().length > 0 ? selectionText : undefined,
          note: note.trim().length > 0 ? note : undefined,
        });
        const parsed = BgClipResponseSchema.safeParse(raw);
        if (!parsed.success || !parsed.data.ok) {
          if (parsed.success && parsed.data.authExpired) {
            const refreshed = await readExtensionConfig(webext.storage.local);
            if (refreshed !== null) setActiveConfig(refreshed);
          }
          toast.error(
            parsed.success && parsed.data.error !== undefined
              ? parsed.data.error
              : "Failed to save page.",
          );
          return;
        }
        const { message, fellBackToUrlOnly } = formatClipOutcomeMessage({
          requestedMode: effectiveMode,
          actualMode: parsed.data.mode ?? effectiveMode,
          truncatedToUrlOnly: parsed.data.truncatedToUrlOnly === true,
          queuedOffline: parsed.data.queuedOffline === true,
          queuedChainedWork: parsed.data.queuedChainedWork === true,
          hasHighlight:
            parsed.data.highlightId !== null &&
            parsed.data.highlightId !== undefined,
        });
        if (submissionGen === tabGenRef.current) {
          setOutcome({
            message,
            portalUrl: parsed.data.portalUrl ?? null,
            queuedOffline: parsed.data.queuedOffline,
          });
          setSelectionText("");
          setNote("");
        }
        setQueueEntries(await readOfflineQueue(webext.storage.local));
        if (fellBackToUrlOnly) {
          toast.info(message);
        } else {
          toast.success(message);
        }
        return;
      }

      const submitted = await captureActivePage(
        activeConfig,
        {
          url: urlCheck.url,
          title: activeTab.title,
          mode: effectiveMode,
          html:
            effectiveMode === "page_as_seen"
              ? `<article><h1>${activeTab.title ?? urlCheck.url}</h1><p>${selectionText || "Captured page"}</p></article>`
              : undefined,
          projectId: chosenProjectId,
        },
        effectiveFetch,
      );
      if (submitted.documentId !== null) {
        savedDocId = submitted.documentId;
      }

      let highlightId: string | null = null;
      const trimmedSel = selectionText.trim();
      if (trimmedSel.length > 0 && submitted.documentId !== null) {
        const createdHl = await createDocumentHighlight(
          activeConfig,
          {
            documentId: submitted.documentId,
            text: trimmedSel,
            note: note.trim().length > 0 ? note.trim() : undefined,
          },
          effectiveFetch,
        );
        highlightId = createdHl.highlight.id;
      } else if (trimmedSel.length > 0) {
        await enqueuePageCapture(
          {
            storage: webext.storage.local,
            payloadStore: createDefaultPayloadStore(),
          },
          {
            url: urlCheck.url,
            title: activeTab.title,
            mode: effectiveMode,
            projectId: chosenProjectId,
            highlightText: trimmedSel,
            highlightNote: note.trim().length > 0 ? note.trim() : undefined,
            ownerSpaceId: activeConfig.spaceId ?? null,
            ownerTokenId: activeConfig.tokenId ?? null,
            ownerApiBaseUrl: normalizeBaseUrl(activeConfig.apiBaseUrl),
            captureEventId: submitted.captureEventId,
            initialStatus: "polling",
          },
        );
        scheduleQueueRetryAlarm(webext);
        setQueueEntries(await readOfflineQueue(webext.storage.local));
      }

      const { message, fellBackToUrlOnly } = formatClipOutcomeMessage({
        requestedMode: effectiveMode,
        actualMode: submitted.mode,
        truncatedToUrlOnly: false,
        queuedOffline: false,
        queuedChainedWork: highlightId === null && trimmedSel.length > 0,
        hasHighlight: highlightId !== null,
      });
      if (submissionGen === tabGenRef.current) {
        setOutcome({ message, portalUrl: submitted.portalUrl });
        setSelectionText("");
        setNote("");
      }
      if (fellBackToUrlOnly) {
        toast.info(message);
      } else {
        toast.success(message);
      }
    } catch (error) {
      if (error instanceof ExtensionApiError && error.isAuthError) {
        const updated = await updateExtensionAuthStatus(
          "expired",
          webext.storage.local,
        );
        if (updated !== null) setActiveConfig(updated);
        await webext.action.setBadgeText({ text: "KEY" });
        toast.error(error.message);
      } else if (error instanceof ExtensionApiError && error.isLapsedError) {
        const updated = await updateExtensionAuthStatus(
          "lapsed",
          webext.storage.local,
        );
        if (updated !== null) setActiveConfig(updated);
        toast.error(error.message);
      } else if (isRetryableCaptureError(error)) {
        const remainingTranscript =
          !youtubeTranscriptAttached && transcriptText.trim().length > 0
            ? transcriptText.trim()
            : undefined;
        const remainingHighlight =
          selectionText.trim().length > 0 ? selectionText.trim() : undefined;
        const remainingNote = note.trim().length > 0 ? note.trim() : undefined;

        if (
          savedDocId !== null &&
          remainingTranscript === undefined &&
          remainingHighlight !== undefined
        ) {
          await enqueueDocumentHighlight(
            { storage: webext.storage.local },
            {
              url: urlCheck.url,
              documentId: savedDocId,
              title: activeTab.title,
              text: remainingHighlight,
              note: remainingNote,
              ownerSpaceId: activeConfig.spaceId ?? null,
              ownerTokenId: activeConfig.tokenId ?? null,
              ownerApiBaseUrl: normalizeBaseUrl(activeConfig.apiBaseUrl),
            },
          );
        } else {
          await enqueuePageCapture(
            {
              storage: webext.storage.local,
              payloadStore: createDefaultPayloadStore(),
            },
            {
              url: urlCheck.url,
              title: activeTab.title,
              mode: isYouTubeTab
                ? "url_only"
                : pageAsSeen
                  ? "page_as_seen"
                  : "url_only",
              projectId: chosenProjectId,
              documentId: savedDocId,
              highlightText: remainingHighlight,
              highlightNote: remainingNote,
              transcriptText: remainingTranscript,
              ownerSpaceId: activeConfig.spaceId ?? null,
              ownerTokenId: activeConfig.tokenId ?? null,
              ownerApiBaseUrl: normalizeBaseUrl(activeConfig.apiBaseUrl),
              lastError:
                error instanceof Error ? error.message : "Queued offline",
            },
          );
        }
        scheduleQueueRetryAlarm(webext);
        setQueueEntries(await readOfflineQueue(webext.storage.local));
        if (submissionGen === tabGenRef.current) {
          setOutcome({
            message: "Saved to offline queue. Will sync automatically.",
            portalUrl: null,
            queuedOffline: true,
          });
        }
        toast.info("Offline: saved to retry queue.");
      } else {
        toast.error(
          error instanceof Error ? error.message : "Failed to save page.",
        );
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveStandalone(textValue: string, noteValue: string) {
    const webext = tryGetWebExtApi();
    if (
      activeConfig === null ||
      textValue.trim().length === 0 ||
      webext === null
    ) {
      return;
    }
    setSaving(true);
    const submissionGen = tabGenRef.current;
    const chosenProjectId =
      selectedProjectId === INBOX_PROJECT_VALUE ? null : selectedProjectId;
    const trimmedText = textValue.trim();
    const trimmedNote =
      noteValue.trim().length > 0 ? noteValue.trim() : undefined;

    try {
      if (
        useBackgroundTransport &&
        webext.runtime.sendMessage !== undefined &&
        urlCheck.ok
      ) {
        const raw = await webext.runtime.sendMessage({
          type: "almetia:create_highlight",
          tabId: activeTab.id,
          url: urlCheck.url,
          title: activeTab.title,
          text: trimmedText,
          note: trimmedNote,
          projectId: chosenProjectId,
          standalone: true,
        });
        const parsed = BgHighlightResponseSchema.safeParse(raw);
        if (!parsed.success || !parsed.data.ok) {
          if (
            parsed.success &&
            (parsed.data.authExpired || parsed.data.spaceLapsed)
          ) {
            const refreshed = await readExtensionConfig(webext.storage.local);
            if (refreshed !== null) setActiveConfig(refreshed);
          }
          toast.error(
            parsed.success && parsed.data.error !== undefined
              ? parsed.data.error
              : "Failed to save Standalone Highlight.",
          );
          return;
        }
        if (submissionGen === tabGenRef.current) {
          setSelectionText("");
          setNote("");
          setQuickHighlightText("");
          setQuickHighlightNote("");
        }
        setQueueEntries(await readOfflineQueue(webext.storage.local));
        toast.success(
          parsed.data.queuedOffline
            ? "Standalone Highlight queued offline."
            : "Saved as Standalone Highlight.",
        );
        return;
      }

      await createStandaloneHighlight(
        activeConfig,
        {
          text: trimmedText,
          note: trimmedNote,
          attributedUrl: urlCheck.ok ? urlCheck.url : undefined,
          attributedWork: activeTab.title,
          projectId: chosenProjectId,
        },
        effectiveFetch,
      );
      if (submissionGen === tabGenRef.current) {
        setSelectionText("");
        setNote("");
        setQuickHighlightText("");
        setQuickHighlightNote("");
      }
      toast.success("Saved as Standalone Highlight.");
    } catch (error) {
      if (error instanceof ExtensionApiError && error.isAuthError) {
        const updated = await updateExtensionAuthStatus(
          "expired",
          webext.storage.local,
        );
        if (updated !== null) setActiveConfig(updated);
        await webext.action.setBadgeText({ text: "KEY" });
        toast.error(error.message);
      } else if (error instanceof ExtensionApiError && error.isLapsedError) {
        const updated = await updateExtensionAuthStatus(
          "lapsed",
          webext.storage.local,
        );
        if (updated !== null) setActiveConfig(updated);
        toast.error(error.message);
      } else if (isRetryableCaptureError(error) && urlCheck.ok) {
        await enqueueStandaloneHighlight(
          { storage: webext.storage.local },
          {
            url: urlCheck.url,
            title: activeTab.title,
            text: trimmedText,
            note: trimmedNote,
            projectId: chosenProjectId,
            ownerSpaceId: activeConfig.spaceId ?? null,
            ownerTokenId: activeConfig.tokenId ?? null,
            ownerApiBaseUrl: normalizeBaseUrl(activeConfig.apiBaseUrl),
          },
        );
        scheduleQueueRetryAlarm(webext);
        setQueueEntries(await readOfflineQueue(webext.storage.local));
        toast.info("Offline: Standalone Highlight queued.");
      } else {
        toast.error(
          error instanceof Error
            ? error.message
            : "Failed to save Standalone Highlight.",
        );
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleAddHighlight(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const webext = tryGetWebExtApi();
    if (
      activeConfig === null ||
      !urlCheck.ok ||
      quickHighlightText.trim().length === 0 ||
      webext === null
    ) {
      return;
    }
    setSaving(true);
    const submissionGen = tabGenRef.current;
    const trimmedText = quickHighlightText.trim();
    const trimmedNote =
      quickHighlightNote.trim().length > 0
        ? quickHighlightNote.trim()
        : undefined;
    const chosenProjectId =
      selectedProjectId === INBOX_PROJECT_VALUE ? null : selectedProjectId;

    try {
      if (useBackgroundTransport && webext.runtime.sendMessage !== undefined) {
        const raw = await webext.runtime.sendMessage({
          type: "almetia:create_highlight",
          tabId: activeTab.id,
          url: urlCheck.url,
          title: activeTab.title,
          documentId: existingDoc?.id ?? null,
          mode: pageAsSeen ? "page_as_seen" : "url_only",
          text: trimmedText,
          note: trimmedNote,
          projectId: chosenProjectId,
          standalone: false,
        });
        const parsed = BgHighlightResponseSchema.safeParse(raw);
        if (!parsed.success || !parsed.data.ok) {
          if (
            parsed.success &&
            (parsed.data.authExpired || parsed.data.spaceLapsed)
          ) {
            const refreshed = await readExtensionConfig(webext.storage.local);
            if (refreshed !== null) setActiveConfig(refreshed);
          }
          toast.error(
            parsed.success && parsed.data.error !== undefined
              ? parsed.data.error
              : "Failed to save highlight.",
          );
          return;
        }
        if (submissionGen === tabGenRef.current) {
          if (
            parsed.data.highlightId !== null &&
            parsed.data.highlightId !== undefined
          ) {
            setPageHighlights((prev) => [
              {
                id: parsed.data.highlightId ?? `hl-${Date.now()}`,
                text: trimmedText,
                note: trimmedNote ?? null,
                color: "amber",
                createdAt: new Date().toISOString(),
              },
              ...prev,
            ]);
          }
          setQuickHighlightText("");
          setQuickHighlightNote("");
        }
        setQueueEntries(await readOfflineQueue(webext.storage.local));
        const highlightFallback =
          existingDoc === null &&
          pageAsSeen &&
          (parsed.data.mode === "url_only" ||
            parsed.data.truncatedToUrlOnly === true);
        if (highlightFallback) {
          const fallbackOutcome = formatClipOutcomeMessage({
            requestedMode: "page_as_seen",
            actualMode: "url_only",
            truncatedToUrlOnly: parsed.data.truncatedToUrlOnly === true,
            queuedOffline: parsed.data.queuedOffline === true,
            queuedChainedWork: parsed.data.queuedChainedWork === true,
            hasHighlight: true,
          });
          toast.info(fallbackOutcome.message);
        } else {
          toast.success(
            parsed.data.queuedOffline
              ? "Highlight queued offline."
              : parsed.data.queuedChainedWork
                ? "Page saved; highlight queued for extraction."
                : "Highlight saved.",
          );
        }
        return;
      }

      if (existingDoc !== null) {
        const created = await createDocumentHighlight(
          activeConfig,
          {
            documentId: existingDoc.id,
            text: trimmedText,
            note: trimmedNote,
          },
          effectiveFetch,
        );
        if (submissionGen === tabGenRef.current) {
          setPageHighlights((prev) => [
            {
              id: created.highlight.id,
              text: created.highlight.text,
              note: created.highlight.note,
              color: "amber",
              createdAt: new Date().toISOString(),
            },
            ...prev,
          ]);
          setQuickHighlightText("");
          setQuickHighlightNote("");
        }
        toast.success("Highlight saved.");
      } else {
        const effectiveMode = pageAsSeen ? "page_as_seen" : "url_only";
        const submitted = await captureActivePage(
          activeConfig,
          {
            url: urlCheck.url,
            title: activeTab.title,
            mode: effectiveMode,
            html:
              effectiveMode === "page_as_seen"
                ? `<article><h1>${activeTab.title ?? urlCheck.url}</h1><p>${trimmedText}</p></article>`
                : undefined,
            projectId: chosenProjectId,
          },
          effectiveFetch,
        );
        if (submitted.documentId !== null) {
          const created = await createDocumentHighlight(
            activeConfig,
            {
              documentId: submitted.documentId,
              text: trimmedText,
              note: trimmedNote,
            },
            effectiveFetch,
          );
          if (submissionGen === tabGenRef.current) {
            setPageHighlights((prev) => [
              {
                id: created.highlight.id,
                text: created.highlight.text,
                note: created.highlight.note,
                color: "amber",
                createdAt: new Date().toISOString(),
              },
              ...prev,
            ]);
          }
          toast.success("Page and highlight saved.");
        } else {
          await enqueuePageCapture(
            {
              storage: webext.storage.local,
              payloadStore: createDefaultPayloadStore(),
            },
            {
              url: urlCheck.url,
              title: activeTab.title,
              mode: effectiveMode,
              projectId: chosenProjectId,
              highlightText: trimmedText,
              highlightNote: trimmedNote,
              ownerSpaceId: activeConfig.spaceId ?? null,
              ownerTokenId: activeConfig.tokenId ?? null,
              ownerApiBaseUrl: normalizeBaseUrl(activeConfig.apiBaseUrl),
              captureEventId: submitted.captureEventId,
              initialStatus: "polling",
            },
          );
          scheduleQueueRetryAlarm(webext);
          setQueueEntries(await readOfflineQueue(webext.storage.local));
          toast.success("Page saved; highlight queued for extraction.");
        }
        if (submissionGen === tabGenRef.current) {
          setQuickHighlightText("");
          setQuickHighlightNote("");
        }
      }
    } catch (error) {
      if (error instanceof ExtensionApiError && error.isAuthError) {
        const updated = await updateExtensionAuthStatus(
          "expired",
          webext.storage.local,
        );
        if (updated !== null) setActiveConfig(updated);
        await webext.action.setBadgeText({ text: "KEY" });
        toast.error(error.message);
      } else if (error instanceof ExtensionApiError && error.isLapsedError) {
        const updated = await updateExtensionAuthStatus(
          "lapsed",
          webext.storage.local,
        );
        if (updated !== null) setActiveConfig(updated);
        toast.error(error.message);
      } else if (isRetryableCaptureError(error)) {
        if (existingDoc !== null) {
          await enqueueDocumentHighlight(
            { storage: webext.storage.local },
            {
              url: urlCheck.url,
              documentId: existingDoc.id,
              title: activeTab.title,
              text: trimmedText,
              note: trimmedNote,
              ownerSpaceId: activeConfig.spaceId ?? null,
              ownerTokenId: activeConfig.tokenId ?? null,
              ownerApiBaseUrl: normalizeBaseUrl(activeConfig.apiBaseUrl),
            },
          );
        } else {
          await enqueuePageCapture(
            {
              storage: webext.storage.local,
              payloadStore: createDefaultPayloadStore(),
            },
            {
              url: urlCheck.url,
              title: activeTab.title,
              mode: pageAsSeen ? "page_as_seen" : "url_only",
              projectId: chosenProjectId,
              highlightText: trimmedText,
              highlightNote: trimmedNote,
              ownerSpaceId: activeConfig.spaceId ?? null,
              ownerTokenId: activeConfig.tokenId ?? null,
              ownerApiBaseUrl: normalizeBaseUrl(activeConfig.apiBaseUrl),
            },
          );
        }
        scheduleQueueRetryAlarm(webext);
        setQueueEntries(await readOfflineQueue(webext.storage.local));
        toast.info("Offline: Highlight queued.");
      } else {
        toast.error(
          error instanceof Error ? error.message : "Failed to save highlight.",
        );
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleShowHighlightsOnPage() {
    const webext = tryGetWebExtApi();
    if (webext === null || activeTab.id === undefined) return;
    if (webext.runtime.sendMessage !== undefined) {
      await webext.runtime.sendMessage({
        type: "almetia:inject_highlights",
        tabId: activeTab.id,
        highlights: pageHighlights.map((h) => ({
          id: h.id,
          text: h.text,
          ...(h.anchor?.prefix !== undefined && h.anchor.prefix.length > 0
            ? { prefix: h.anchor.prefix }
            : {}),
          ...(h.anchor?.suffix !== undefined && h.anchor.suffix.length > 0
            ? { suffix: h.anchor.suffix }
            : {}),
          note: h.note,
          color: h.color,
        })),
      });
      toast.success("Page highlights enabled on this tab.");
    }
  }

  async function handleSyncQueueNow() {
    const webext = tryGetWebExtApi();
    if (webext === null) return;
    setSyncingQueue(true);
    try {
      if (useBackgroundTransport && webext.runtime.sendMessage !== undefined) {
        await webext.runtime.sendMessage({
          type: "almetia:flush_queue",
          force: true,
        });
      } else {
        await flushOfflineQueue({
          config: activeConfig,
          storage: webext.storage.local,
          payloadStore: createDefaultPayloadStore(),
          fetchImpl: effectiveFetch,
          force: true,
        });
      }
      setQueueEntries(await readOfflineQueue(webext.storage.local));
      const refreshedConfig = await readExtensionConfig(webext.storage.local);
      if (refreshedConfig !== null) {
        setActiveConfig(refreshedConfig);
      }
      toast.info("Queue sync finished.");
    } finally {
      setSyncingQueue(false);
    }
  }

  async function handleRetryEntry(entryId: string) {
    const webext = tryGetWebExtApi();
    if (webext === null) return;
    setSyncingQueue(true);
    try {
      if (useBackgroundTransport && webext.runtime.sendMessage !== undefined) {
        await webext.runtime.sendMessage({
          type: "almetia:retry_queue_entry",
          entryId,
        });
        setQueueEntries(await readOfflineQueue(webext.storage.local));
        const refreshedConfig = await readExtensionConfig(webext.storage.local);
        if (refreshedConfig !== null) {
          setActiveConfig(refreshedConfig);
        }
        toast.info("Queue sync finished.");
      } else {
        await retryOfflineQueueEntry(
          webext.storage.local,
          entryId,
          Date.now,
          activeConfig ?? undefined,
        );
        await handleSyncQueueNow();
      }
    } finally {
      setSyncingQueue(false);
    }
  }

  async function handleDiscardEntry(entryId: string) {
    const webext = tryGetWebExtApi();
    if (webext === null) return;
    if (useBackgroundTransport && webext.runtime.sendMessage !== undefined) {
      await webext.runtime.sendMessage({
        type: "almetia:discard_queue_entry",
        entryId,
      });
    } else {
      await discardOfflineQueueEntry(
        {
          storage: webext.storage.local,
          payloadStore: createDefaultPayloadStore(),
        },
        entryId,
      );
    }
    setQueueEntries(await readOfflineQueue(webext.storage.local));
    toast.info("Removed entry from offline queue.");
  }

  async function handleOpenSidepanel() {
    const webext = tryGetWebExtApi();
    if (webext === null) return;
    await openExtensionSidePanel({
      windowId: activeTab.windowId,
      tabId: activeTab.id,
      api: webext,
    });
  }

  const projectItems = [
    { value: INBOX_PROJECT_VALUE, label: "Inbox (no Project)" },
    ...projects.map((p) => ({ value: p.id, label: p.name })),
  ];

  const containerClass =
    surface === "popup"
      ? "flex min-h-[280px] w-[380px] flex-col gap-3 bg-background p-4 text-foreground"
      : "flex min-h-screen w-full flex-col gap-3 bg-background p-4 text-foreground";

  return (
    <ThemePreferences>
      <div className={containerClass}>
        <header className="flex items-center justify-between gap-2 border-b border-border pb-3">
          <div className="flex items-center gap-2">
            <AlmetiaMark className="size-4 shrink-0 text-foreground" />
            <span className="text-sm font-semibold tracking-tight text-foreground">
              Almetia
            </span>
            {authState.kind === "connected" && (
              <Badge variant="evergreen">Connected</Badge>
            )}
            {authState.kind === "expired" && (
              <Badge variant="highlight">Reconnect</Badge>
            )}
            {authState.kind === "lapsed" && (
              <Badge variant="highlight">Lapsed</Badge>
            )}
            {queueEntries.length > 0 && (
              <Badge variant="default">{queueEntries.length} queued</Badge>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {surface === "popup" && activeConfig !== null && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="Open sidepanel"
                onClick={() => void handleOpenSidepanel()}
              >
                <PanelRightOpen className="size-3.5" aria-hidden="true" />
              </Button>
            )}
            {activeConfig !== null && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setView(view === "main" ? "setup" : "main")}
              >
                {view === "main" ? "Settings" : "Back"}
              </Button>
            )}
          </div>
        </header>

        {authState.kind === "expired" && view === "main" && (
          <Card>
            <CardContent className="flex flex-col gap-2 p-3">
              <p className="text-xs font-medium text-foreground">
                Extension session expired
              </p>
              <p className="text-xs text-muted-foreground">
                Queued offline saves stay paused until you reconnect.
              </p>
              <Button
                type="button"
                size="sm"
                disabled={connecting}
                onClick={() => void handlePkceConnect()}
              >
                {connecting ? "Reconnecting..." : "Reconnect with Almetia"}
              </Button>
            </CardContent>
          </Card>
        )}

        {authState.kind === "lapsed" && view === "main" && (
          <Card>
            <CardContent className="flex flex-col gap-2 p-3">
              <p className="text-xs font-medium text-foreground">
                Space subscription lapsed
              </p>
              <p className="text-xs text-muted-foreground">
                Your token stays saved. Update billing in Settings to resume
                saves.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <a
                  href={buildPortalSettingsBillingUrl(activePortalBase)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-xs font-medium text-foreground underline underline-offset-2"
                >
                  Open Billing Settings
                  <ArrowUpRight className="size-3" aria-hidden="true" />
                </a>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={syncingQueue}
                  onClick={() => void handleSyncQueueNow()}
                >
                  {syncingQueue ? "Checking..." : "Retry sync"}
                </Button>
              </div>
            </CardContent>
          </Card>
        )}

        {!ready ? (
          <p className="py-6 text-center text-xs text-muted-foreground">
            Loading Almetia...
          </p>
        ) : view === "setup" ? (
          <section className="flex flex-col gap-3">
            <div className="flex flex-col gap-2">
              <p className="text-xs leading-relaxed text-muted-foreground">
                Sign in with your Almetia portal session for{" "}
                {browserDisplayName(browser)} to mint a scoped 180-day extension
                token.
              </p>
              <Button
                type="button"
                disabled={connecting}
                onClick={() => void handlePkceConnect()}
              >
                {connecting
                  ? "Waiting for portal approval..."
                  : "Sign in with Almetia"}
              </Button>
            </div>

            <Separator />

            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-foreground">
                Appearance
              </span>
              <ThemeSwitch className="w-full" />
            </div>

            {activeConfig !== null && (
              <Card>
                <CardContent className="flex flex-col gap-1.5 p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">Space</span>
                    <span className="font-medium text-foreground">
                      {formatSpaceDisplayName(activeConfig.spaceName ?? null)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">Auth</span>
                    <span className="font-medium text-foreground">
                      {activeConfig.authMethod === "pkce"
                        ? "Portal PKCE"
                        : "Manual PAT"}
                    </span>
                  </div>
                  {activeConfig.expiresAt !== undefined &&
                    activeConfig.expiresAt !== null && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted-foreground">Expires</span>
                        <span className="font-mono text-xs text-foreground">
                          {activeConfig.expiresAt.slice(0, 10)}
                        </span>
                      </div>
                    )}
                  <a
                    href={buildPortalTokensUrl(activePortalBase)}
                    target="_blank"
                    rel="noreferrer"
                    className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-foreground underline underline-offset-2"
                  >
                    Manage tokens in Settings
                    <ArrowUpRight className="size-3" aria-hidden="true" />
                  </a>
                </CardContent>
              </Card>
            )}

            <Separator />

            <Collapsible open={manualOpen} onOpenChange={setManualOpen}>
              <CollapsibleTrigger className="flex w-full items-center justify-between text-xs font-medium text-muted-foreground hover:text-foreground">
                <span>Manual Personal Access Token</span>
                <ChevronDown className="size-3.5" aria-hidden="true" />
              </CollapsibleTrigger>
              <CollapsiblePanel className="pt-3">
                <form
                  onSubmit={(e) => void handleManualConnect(e)}
                  className="flex flex-col gap-3"
                >
                  <Field>
                    <FieldLabel>Personal Access Token</FieldLabel>
                    <Input
                      type="password"
                      value={token}
                      onChange={(e) => setToken(e.target.value)}
                      placeholder="alm_pat_..."
                      required
                    />
                  </Field>
                  <Field>
                    <FieldLabel>API Base URL</FieldLabel>
                    <Input
                      type="url"
                      value={apiBaseUrl}
                      onChange={(e) => setApiBaseUrl(e.target.value)}
                      placeholder={DEFAULT_API_BASE_URL}
                      required
                    />
                  </Field>
                  <Field>
                    <FieldLabel>Portal Base URL</FieldLabel>
                    <Input
                      type="url"
                      value={portalBaseUrl}
                      onChange={(e) => setPortalBaseUrl(e.target.value)}
                      placeholder={DEFAULT_PORTAL_BASE_URL}
                      required
                    />
                  </Field>
                  <Button
                    type="submit"
                    variant="secondary"
                    disabled={connecting || token.trim().length === 0}
                  >
                    {connecting ? "Verifying..." : "Save manual token"}
                  </Button>
                </form>
              </CollapsiblePanel>
            </Collapsible>

            {activeConfig !== null && (
              <AlertDialog
                open={disconnectOpen}
                onOpenChange={setDisconnectOpen}
              >
                <AlertDialogTrigger
                  render={
                    <Button type="button" variant="destructive" size="sm">
                      Disconnect extension
                    </Button>
                  }
                />
                <AlertDialogBackdrop />
                <AlertDialogContent>
                  <AlertDialogTitle>Disconnect Almetia?</AlertDialogTitle>
                  <AlertDialogDescription>
                    Removes the stored extension token from this browser. Revoke
                    existing tokens anytime in Settings.
                  </AlertDialogDescription>
                  <div className="mt-3 flex justify-end gap-2">
                    <AlertDialogClose
                      render={
                        <Button type="button" variant="ghost" size="sm">
                          Cancel
                        </Button>
                      }
                    />
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      onClick={() => void handleDisconnect()}
                    >
                      Disconnect
                    </Button>
                  </div>
                </AlertDialogContent>
              </AlertDialog>
            )}
          </section>
        ) : (
          <Tabs
            value={activeTabKey}
            onValueChange={(next) => {
              if (typeof next === "string") setActiveTabKey(next);
            }}
          >
            <TabsList aria-label="Extension views" className="w-full">
              <TabsTab value="clip" className="flex-1">
                Clip
              </TabsTab>
              <TabsTab value="highlights" className="flex-1">
                Highlights
                {pageHighlights.length > 0 ? ` (${pageHighlights.length})` : ""}
              </TabsTab>
              <TabsTab value="queue" className="flex-1">
                Queue
                {queueEntries.length > 0 ? ` (${queueEntries.length})` : ""}
              </TabsTab>
            </TabsList>

            <TabsPanel value="clip">
              <div className="flex flex-col gap-3">
                <Card>
                  <CardContent className="flex flex-col gap-1 p-3">
                    <div className="flex items-start justify-between gap-2">
                      <p className="line-clamp-2 text-xs font-medium text-foreground">
                        {activeTab.title ?? "Active tab"}
                      </p>
                      {existingDoc !== null && (
                        <Badge variant="evergreen">Saved</Badge>
                      )}
                    </div>
                    <p className="truncate font-mono text-[11px] text-muted-foreground">
                      {activeTab.url ??
                        (needsTabGrant
                          ? "Tab access not granted yet"
                          : "No URL")}
                    </p>
                    {existingDoc !== null && (
                      <a
                        href={buildPortalDocumentUrl(
                          existingDoc.id,
                          activePortalBase,
                        )}
                        target="_blank"
                        rel="noreferrer"
                        className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-foreground underline underline-offset-2"
                      >
                        Open in Almetia
                        <ArrowUpRight className="size-3" aria-hidden="true" />
                      </a>
                    )}
                  </CardContent>
                </Card>

                {needsTabGrant ? (
                  <Card>
                    <CardContent className="flex flex-col gap-2 p-3">
                      <p className="text-xs font-medium text-foreground">
                        Grant access to this tab
                      </p>
                      <p className="text-xs text-muted-foreground">
                        Click the Almetia toolbar icon or choose Open Almetia
                        Sidepanel on this tab to grant activeTab access, then
                        refresh.
                      </p>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => void handleRefreshActiveTab()}
                      >
                        <RefreshCw className="size-3.5" aria-hidden="true" />
                        Refresh tab access
                      </Button>
                    </CardContent>
                  </Card>
                ) : !urlCheck.ok ? (
                  <p className="text-xs text-muted-foreground">
                    {urlCheck.reason}
                  </p>
                ) : (
                  <form
                    onSubmit={(e) => void handleClip(e)}
                    className="flex flex-col gap-3"
                  >
                    {!isYouTubeTab && (
                      <Field className="flex flex-row items-center justify-between gap-3 rounded-material-base bg-gray-alpha-100 p-2.5">
                        <div className="flex flex-col gap-0.5">
                          <FieldLabel className="text-xs font-medium">
                            Capture page as seen
                          </FieldLabel>
                          <FieldDescription className="text-[11px] text-muted-foreground">
                            Save rendered DOM and readable images (up to 5 MB).
                          </FieldDescription>
                        </div>
                        <Switch
                          checked={pageAsSeen}
                          onCheckedChange={(next) => {
                            setPageAsSeen(next);
                            void persistPreferences({
                              pageAsSeenDefault: next,
                            });
                          }}
                        >
                          <SwitchThumb />
                        </Switch>
                      </Field>
                    )}

                    <div className="flex flex-col gap-2">
                      <Select
                        items={projectItems}
                        value={selectedProjectId}
                        onValueChange={(next) => {
                          if (typeof next === "string") {
                            setSelectedProjectId(next);
                            void persistPreferences({
                              lastProjectId:
                                next === INBOX_PROJECT_VALUE ? null : next,
                            });
                          }
                        }}
                      >
                        <SelectLabel className="text-xs">Project</SelectLabel>
                        <SelectTrigger>
                          <SelectValue placeholder="Inbox (no Project)" />
                        </SelectTrigger>
                        <SelectContent>
                          {projectItems.map((item) => (
                            <SelectItem key={item.value} value={item.value}>
                              {item.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>

                      <Collapsible
                        open={newProjectOpen}
                        onOpenChange={setNewProjectOpen}
                      >
                        <CollapsibleTrigger className="inline-flex w-auto justify-start gap-1.5 text-xs text-muted-foreground hover:text-foreground">
                          <Plus className="size-3" aria-hidden="true" />
                          <span>New Project</span>
                        </CollapsibleTrigger>
                        <CollapsiblePanel className="pt-2">
                          <div className="flex items-center gap-2">
                            <Input
                              aria-label="New Project name"
                              value={newProjectName}
                              onChange={(e) =>
                                setNewProjectName(e.target.value)
                              }
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  if (
                                    !creatingProject &&
                                    newProjectName.trim().length > 0
                                  ) {
                                    void handleCreateProject();
                                  }
                                }
                              }}
                              placeholder="Project name"
                            />
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              disabled={
                                creatingProject ||
                                newProjectName.trim().length === 0
                              }
                              onClick={() => {
                                void handleCreateProject();
                              }}
                            >
                              Create
                            </Button>
                          </div>
                        </CollapsiblePanel>
                      </Collapsible>
                    </div>

                    {isYouTubeTab && transcriptText.trim().length > 0 && (
                      <Badge variant="primary">
                        Visible YouTube transcript ready
                      </Badge>
                    )}

                    <Field>
                      <FieldLabel>Highlight excerpt (optional)</FieldLabel>
                      <Textarea
                        rows={3}
                        value={selectionText}
                        onChange={(e) => setSelectionText(e.target.value)}
                        placeholder="Select text on the page or paste a passage..."
                      />
                    </Field>

                    <Field>
                      <FieldLabel>Note (optional)</FieldLabel>
                      <Textarea
                        rows={2}
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                        placeholder="Add context for daily recall..."
                      />
                    </Field>

                    <div className="flex flex-col gap-2">
                      <Button type="submit" disabled={saving}>
                        {saving
                          ? "Saving..."
                          : isYouTubeTab && transcriptText.trim().length > 0
                            ? "Save video and transcript"
                            : selectionText.trim().length > 0
                              ? "Save page and highlight"
                              : "Save page to Almetia"}
                      </Button>
                      {selectionText.trim().length > 0 && (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={saving}
                          onClick={() =>
                            void handleSaveStandalone(selectionText, note)
                          }
                        >
                          Save highlight only (Standalone)
                        </Button>
                      )}
                    </div>
                  </form>
                )}

                {outcome !== null && (
                  <Card>
                    <CardContent className="flex items-center justify-between gap-2 p-3 text-xs">
                      <span className="text-foreground">{outcome.message}</span>
                      {outcome.portalUrl !== null && (
                        <a
                          href={outcome.portalUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex shrink-0 items-center gap-1 font-medium text-foreground underline underline-offset-2"
                        >
                          Open in Almetia
                          <ArrowUpRight className="size-3" aria-hidden="true" />
                        </a>
                      )}
                    </CardContent>
                  </Card>
                )}
              </div>
            </TabsPanel>

            <TabsPanel value="highlights">
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    {pageHighlights.length} saved on this page
                  </span>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={activeTab.id === undefined || !urlCheck.ok}
                    onClick={() => void handleShowHighlightsOnPage()}
                  >
                    <Highlighter className="size-3.5" aria-hidden="true" />
                    Show on page
                  </Button>
                </div>

                {needsTabGrant && (
                  <Card>
                    <CardContent className="flex flex-col gap-2 p-3">
                      <p className="text-xs font-medium text-foreground">
                        Grant access to this tab
                      </p>
                      <p className="text-xs text-muted-foreground">
                        Click the Almetia toolbar icon or choose Open Almetia
                        Sidepanel on this tab to load saved highlights here,
                        then refresh.
                      </p>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => void handleRefreshActiveTab()}
                      >
                        <RefreshCw className="size-3.5" aria-hidden="true" />
                        Refresh tab access
                      </Button>
                    </CardContent>
                  </Card>
                )}

                {urlCheck.ok && (
                  <form
                    onSubmit={(e) => void handleAddHighlight(e)}
                    className="flex flex-col gap-2"
                  >
                    <Field>
                      <FieldLabel>New highlight</FieldLabel>
                      <Textarea
                        rows={2}
                        value={quickHighlightText}
                        onChange={(e) => setQuickHighlightText(e.target.value)}
                        placeholder="Paste or select a passage..."
                      />
                    </Field>
                    <Field>
                      <FieldLabel>Highlight note</FieldLabel>
                      <Input
                        value={quickHighlightNote}
                        onChange={(e) => setQuickHighlightNote(e.target.value)}
                        placeholder="Optional note..."
                      />
                    </Field>
                    <div className="flex items-center gap-2">
                      <Button
                        type="submit"
                        size="sm"
                        disabled={
                          saving || quickHighlightText.trim().length === 0
                        }
                      >
                        Save highlight
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={
                          saving || quickHighlightText.trim().length === 0
                        }
                        onClick={() =>
                          void handleSaveStandalone(
                            quickHighlightText,
                            quickHighlightNote,
                          )
                        }
                      >
                        Standalone
                      </Button>
                    </div>
                  </form>
                )}

                {pageHighlights.length === 0 ? (
                  <EmptyState
                    title="No highlights yet"
                    description="Select text on the page or add a highlight above."
                  />
                ) : (
                  <div className="flex flex-col gap-2">
                    {pageHighlights.map((hl) => (
                      <Card key={hl.id}>
                        <CardContent className="flex flex-col gap-1 p-3 text-xs">
                          <p className="text-foreground">{hl.text}</p>
                          {hl.note !== null && hl.note.length > 0 && (
                            <p className="text-muted-foreground">{hl.note}</p>
                          )}
                        </CardContent>
                      </Card>
                    ))}
                  </div>
                )}
              </div>
            </TabsPanel>

            <TabsPanel value="queue">
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    {queueEntries.length} pending offline
                  </span>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={syncingQueue || queueEntries.length === 0}
                    onClick={() => void handleSyncQueueNow()}
                  >
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    {syncingQueue ? "Syncing..." : "Sync now"}
                  </Button>
                </div>

                {queueEntries.length === 0 ? (
                  <EmptyState
                    title="All saves synced"
                    description="Offline saves queue automatically and retry in the background."
                  />
                ) : (
                  <div className="flex flex-col gap-2">
                    {queueEntries.map((entry) => {
                      const badge = formatQueueStatusBadge(entry.status);
                      return (
                        <Card key={entry.id}>
                          <CardContent className="flex flex-col gap-2 p-3 text-xs">
                            <div className="flex items-start justify-between gap-2">
                              <span className="line-clamp-1 font-medium text-foreground">
                                {entry.title ?? entry.url}
                              </span>
                              <Badge variant={badge.variant}>
                                {badge.label}
                              </Badge>
                            </div>
                            <p className="truncate font-mono text-[11px] text-muted-foreground">
                              {entry.url}
                            </p>
                            {entry.lastError !== null && (
                              <p className="text-[11px] text-destructive">
                                {entry.lastError}
                              </p>
                            )}
                            <div className="flex items-center justify-end gap-2">
                              <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                onClick={() => void handleRetryEntry(entry.id)}
                              >
                                Retry
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                aria-label="Discard queued save"
                                onClick={() =>
                                  void handleDiscardEntry(entry.id)
                                }
                              >
                                <Trash2
                                  className="size-3.5"
                                  aria-hidden="true"
                                />
                              </Button>
                            </div>
                          </CardContent>
                        </Card>
                      );
                    })}
                  </div>
                )}
              </div>
            </TabsPanel>
          </Tabs>
        )}
        <Toaster />
      </div>
    </ThemePreferences>
  );
}
