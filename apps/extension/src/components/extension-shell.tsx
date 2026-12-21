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
import { createBackgroundController } from "../background-controller";
import {
  SaveReplySchema,
  describeSave,
  type SaveFeedback,
  savedUrl,
} from "../lib/save-result";
import {
  authenticateExtension,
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
  cleanYouTubeTabTitle,
  createProject,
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
  isYouTubeVideoUrl,
  listProjects,
  normalizeBaseUrl,
  projectCache,
  STORAGE_KEY_CONFIG,
  STORAGE_KEY_PREFERENCES,
  STORAGE_KEY_PROJECTS_CACHE,
  testApiConnection,
  validateClippableUrl,
} from "../lib/clipper";
import {
  type QueueReceipt,
  readQueueReceipts,
  STORAGE_KEY_RECEIPTS,
} from "../lib/queue-receipts";
import { SidepanelNotificationSchema } from "../lib/messages";
import {
  disconnectExtension,
  generateQueueIdempotencyKey,
  isQueueEntryOwnedByConfig,
  createIndexedDbPayloadStore,
  createMemoryPayloadStore,
  type OfflineQueueEntry,
  reconcileQueueOwnership,
  readOfflineQueue,
  resumeAuthPausedQueueEntries,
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

export interface ExtensionShellProps {
  readonly surface: "popup" | "sidepanel";
  readonly fetchImpl?: FetchLike;
}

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
  config: ExtensionConfig | null,
): Promise<readonly CachedProject[]> {
  if (!config?.spaceId) return [];
  const raw = await storage.get(STORAGE_KEY_PROJECTS_CACHE);
  const parsed = z
    .object({
      apiBaseUrl: z.literal(normalizeBaseUrl(config.apiBaseUrl)),
      spaceId: z.literal(config.spaceId),
      projects: z.array(CachedProjectSchema),
    })
    .safeParse(raw[STORAGE_KEY_PROJECTS_CACHE]);
  return parsed.success ? parsed.data.projects : [];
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

function sameDraftOwner(
  previous: ExtensionConfig | null,
  next: ExtensionConfig,
): boolean {
  if (
    !previous ||
    normalizeBaseUrl(previous.apiBaseUrl) !== normalizeBaseUrl(next.apiBaseUrl)
  )
    return false;
  if (previous.spaceId) return previous.spaceId === next.spaceId;
  return previous.token === next.token;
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
  const [submittedOutcome, setOutcome] = useState<SaveFeedback | null>(null);
  const edits = useRef({ clip: 0, highlights: 0 });
  const unconfirmed = useRef(
    new Map<string, { signature: string; key: string }>(),
  );
  const clipTab = useRef<HTMLButtonElement>(null);
  const queueTab = useRef<HTMLButtonElement>(null);

  const [existingDoc, setExistingDoc] = useState<DocumentSummaryItem | null>(
    null,
  );
  const [pageHighlights, setPageHighlights] = useState<
    readonly DocumentDetailHighlight[]
  >([]);
  const [quickHighlightText, setQuickHighlightText] = useState("");
  const [quickHighlightNote, setQuickHighlightNote] = useState("");
  const [allEntries, setQueueEntries] = useState<readonly OfflineQueueEntry[]>(
    [],
  );
  const queueEntries =
    activeConfig === null
      ? []
      : allEntries.filter((entry) =>
          isQueueEntryOwnedByConfig(entry, activeConfig),
        );
  const [receipts, setReceipts] = useState<readonly QueueReceipt[]>([]);
  const [queueError, setQueueError] = useState<string | null>(null);
  const [syncingQueue, setSyncingQueue] = useState(false);
  const tabGenRef = useRef(0);
  const activeConfigRef = useRef<ExtensionConfig | null>(null);
  const activeUrlRef = useRef<string | undefined>(undefined);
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

  const queueVersion = useRef(0);
  const reloadQueue = useCallback(
    async (webext: WebExtApi, config: ExtensionConfig | null) => {
      const version = ++queueVersion.current;
      const [entries, history] = await Promise.all([
        readOfflineQueue(webext.storage.local),
        readQueueReceipts(webext.storage.local, config),
      ]);
      if (
        !mountedRef.current ||
        version !== queueVersion.current ||
        config?.spaceId !== activeConfigRef.current?.spaceId ||
        config?.apiBaseUrl !== activeConfigRef.current?.apiBaseUrl
      )
        return;
      setQueueEntries(entries);
      setReceipts(history);
    },
    [],
  );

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
          if (generation !== tabGenRef.current || !mountedRef.current) return;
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
            [STORAGE_KEY_PROJECTS_CACHE]: projectCache(config, fetchedProjects),
          });
        } catch (error) {
          if (generation !== tabGenRef.current || !mountedRef.current) return;
          if (error instanceof ExtensionApiError && error.isAuthError) {
            const updated = await updateExtensionAuthStatus(
              "expired",
              webext.storage.local,
              config,
            );
            if (generation === tabGenRef.current && updated !== null)
              setActiveConfig(updated);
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
            config,
          );
          if (generation === tabGenRef.current && updated !== null)
            setActiveConfig(updated);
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
      setSaving(false);
      unconfirmed.current.clear();
      setActiveTab({
        id: undefined,
        windowId: undefined,
        url: undefined,
        title: undefined,
      });
      setSelectionText("");
      setNote("");
      setQuickHighlightText("");
      setQuickHighlightNote("");
      setTranscriptText("");
      setOutcome(null);

      const tabResult = await queryActiveTab(webext);
      if (!mountedRef.current || generation !== tabGenRef.current) return null;
      setActiveTab(tabResult.tab);
      activeUrlRef.current = tabResult.tab.url;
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
      const generation = tabGenRef.current;
      const [stored, prefs] = await Promise.all([
        readExtensionConfig(webext.storage.local),
        readStoredPreferences(webext.storage.local),
      ]);
      const cachedProjects = await readCachedProjects(
        webext.storage.local,
        stored,
      );
      if (cancelled || generation !== tabGenRef.current) return;

      setPageAsSeen(prefs.pageAsSeenDefault);
      setSelectedProjectId(prefs.lastProjectId ?? INBOX_PROJECT_VALUE);
      setProjects(cachedProjects);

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
      await reloadQueue(webext, stored);
      if (cancelled || generation !== tabGenRef.current) return;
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
      if (
        STORAGE_KEY_OFFLINE_QUEUE in changes ||
        STORAGE_KEY_RECEIPTS in changes
      ) {
        void reloadQueue(webext, activeConfigRef.current);
      }
      if (STORAGE_KEY_CONFIG in changes) {
        void readExtensionConfig(webext.storage.local).then((nextConfig) => {
          if (cancelled) return;
          const prevConfig = activeConfigRef.current;
          setActiveConfig(nextConfig);
          activeConfigRef.current = nextConfig;
          if (
            prevConfig?.spaceId !== nextConfig?.spaceId ||
            prevConfig?.apiBaseUrl !== nextConfig?.apiBaseUrl ||
            prevConfig?.token !== nextConfig?.token
          ) {
            setReceipts([]);
            setQueueError(null);
            void reloadQueue(webext, nextConfig);
          }
          if (nextConfig === null) {
            tabGenRef.current += 1;
            setToken("");
            setProjects([]);
            setSelectedProjectId(INBOX_PROJECT_VALUE);
            setExistingDoc(null);
            setPageHighlights([]);
            setOutcome(null);
            setDisconnectOpen(false);
            setReady(true);
            setView("setup");
          } else {
            setToken(nextConfig.token);
            setApiBaseUrl(nextConfig.apiBaseUrl);
            setPortalBaseUrl(derivePortalBaseUrl(nextConfig));
            if (prevConfig === null) {
              setReady(true);
              setProjects([]);
              setSelectedProjectId(INBOX_PROJECT_VALUE);
              setView("main");
              void syncActiveTabState(webext, nextConfig, false);
            } else if (!sameDraftOwner(prevConfig, nextConfig)) {
              setProjects([]);
              setNewProjectName("");
              setNewProjectOpen(false);
              setSelectedProjectId(INBOX_PROJECT_VALUE);
              void syncActiveTabState(webext, nextConfig, false);
            } else if (
              prevConfig.token !== nextConfig.token ||
              prevConfig.spaceId !== nextConfig.spaceId
            ) {
              void hydratePageAndProjects(
                webext,
                nextConfig,
                activeUrlRef.current,
              );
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
      tab: WebExtTab,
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
        const url = changeInfo.url ?? tab.url;
        if (url && url === activeUrlRef.current) return;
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
  }, [surface, syncActiveTabState, reloadQueue, hydratePageAndProjects]);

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

  async function activateConnection(
    webext: WebExtApi,
    config: ExtensionConfig,
    backgroundConnected: boolean,
  ) {
    const live = await readExtensionConfig(webext.storage.local);
    if (
      live?.token !== config.token ||
      live.spaceId !== config.spaceId ||
      live.apiBaseUrl !== config.apiBaseUrl
    )
      return;
    const prior = activeConfigRef.current;
    setView("main");
    setReady(true);
    setToken(config.token);
    setActiveConfig(config);
    activeConfigRef.current = config;
    if (
      prior?.spaceId !== config.spaceId ||
      prior?.apiBaseUrl !== config.apiBaseUrl ||
      prior?.token !== config.token
    ) {
      setReceipts([]);
      setQueueError(null);
      if (sameDraftOwner(prior, config)) {
        await hydratePageAndProjects(webext, config, activeUrlRef.current);
      } else {
        setSelectedProjectId(INBOX_PROJECT_VALUE);
        setProjects([]);
        setNewProjectName("");
        setNewProjectOpen(false);
        await syncActiveTabState(webext, config, false);
      }
    }
    if (!backgroundConnected) {
      await webext.action.setBadgeText({ text: "" });
      await reconcileQueueOwnership(webext.storage.local, config);
      await resumeAuthPausedQueueEntries(
        webext.storage.local,
        Date.now,
        config,
      );
      await sendCommand(webext, { type: "almetia:flush_queue", force: true });
    }
    await reloadQueue(webext, config);
    if (activeConfigRef.current?.token === config.token)
      toast.success(
        `Connected to ${formatSpaceDisplayName(config.spaceName ?? null)}.`,
      );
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
        await activateConnection(
          webext,
          outcomeResult.config,
          useBackgroundTransport && webext.runtime.sendMessage !== undefined,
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
      await activateConnection(webext, saved, false);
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
    tabGenRef.current += 1;
    let undeletedPages = 0;
    if (webext !== null) {
      try {
        const result = await disconnectExtension({
          storage: webext.storage.local,
          payloadStore: createDefaultPayloadStore(),
        });
        undeletedPages = result.undeletedPages;
      } catch {
        toast.error("Could not clear local saves. Try Disconnect again.");
        return;
      }
    }
    activeConfigRef.current = null;
    unconfirmed.current.clear();
    setActiveConfig(null);
    setToken("");
    setApiBaseUrl(DEFAULT_API_BASE_URL);
    setPortalBaseUrl(DEFAULT_PORTAL_BASE_URL);
    setProjects([]);
    setQueueEntries([]);
    setReceipts([]);
    setQueueError(null);
    setExistingDoc(null);
    setPageHighlights([]);
    setOutcome(null);
    setDisconnectOpen(false);
    setView("setup");
    if (undeletedPages > 0) {
      toast.error("Disconnected. Some page copies remain in browser storage.");
    } else {
      toast.info("Disconnected from Almetia.");
    }
    await webext?.action.setBadgeText({ text: "" });
  }

  async function handleCreateProject() {
    const webext = tryGetWebExtApi();
    if (activeConfig === null || newProjectName.trim().length === 0) return;
    const generation = tabGenRef.current;
    setCreatingProject(true);
    try {
      const created = await createProject(
        activeConfig,
        { name: newProjectName.trim() },
        effectiveFetch,
      );
      if (generation !== tabGenRef.current) return;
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
          [STORAGE_KEY_PROJECTS_CACHE]: projectCache(activeConfig, nextList),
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

  async function sendCommand(
    webext: WebExtApi,
    message: unknown,
  ): Promise<unknown> {
    if (useBackgroundTransport && webext.runtime.sendMessage)
      return webext.runtime.sendMessage(message);
    return createBackgroundController({
      api: webext,
      payloadStore: createDefaultPayloadStore(),
      fetchImpl: effectiveFetch,
    }).handleMessage(message);
  }

  async function saveDraft(
    form: "clip" | "highlights",
    kind: "page" | "standalone" | "linked",
  ) {
    const webext = tryGetWebExtApi();
    if (saving || activeConfig === null || !urlCheck.ok || webext === null)
      return;
    const text = (form === "clip" ? selectionText : quickHighlightText).trim();
    const comment = (form === "clip" ? note : quickHighlightNote).trim();
    if (!text && comment) {
      setOutcome({
        state: "failed",
        message: "Add a Highlight excerpt to save this note.",
      });
      return;
    }
    if (!text && kind !== "page") return;
    const generation = tabGenRef.current;
    const draft = edits.current[form];
    const current = () =>
      mountedRef.current && generation === tabGenRef.current;
    const projectId =
      selectedProjectId === INBOX_PROJECT_VALUE ? null : selectedProjectId;
    const projectName =
      projectId === null
        ? null
        : (projects.find((p) => p.id === projectId)?.name ??
          "the selected Project");
    const documentId = kind === "linked" ? (existingDoc?.id ?? null) : null;
    const video = kind === "page" && isYouTubeTab;
    const mode = pageAsSeen && !video ? "page_as_seen" : "url_only";
    const owner = {
      apiBaseUrl: activeConfig.apiBaseUrl,
      spaceId: activeConfig.spaceId ?? null,
      tokenId: activeConfig.tokenId,
    };
    const common = {
      tabId: activeTab.id,
      url: urlCheck.url,
      title: activeTab.title,
      mode,
      projectId,
      note: comment || undefined,
      owner,
    };
    const request =
      kind === "page"
        ? {
            ...common,
            type: "almetia:clip_page",
            selectionText: text || undefined,
            video,
            transcriptText: video
              ? transcriptText.trim() || undefined
              : undefined,
          }
        : {
            ...common,
            type: "almetia:create_highlight",
            text,
            standalone: kind === "standalone",
            documentId,
          };
    const signature = JSON.stringify({ ...request, owner: undefined });
    const slot = form + ":" + kind;
    const previous = unconfirmed.current.get(slot);
    const idempotencyKey =
      previous?.signature === signature
        ? previous.key
        : generateQueueIdempotencyKey();
    const message = { ...request, idempotencyKey };
    unconfirmed.current.set(slot, { signature, key: idempotencyKey });
    setSaving(true);
    setOutcome(null);
    try {
      const raw = await sendCommand(webext, message);
      if (!current()) return;
      const parsed = SaveReplySchema.safeParse(raw);
      if (!parsed.success) {
        setOutcome({
          state: "failed",
          message:
            "Could not confirm this save. Check Almetia before you retry.",
        });
        return;
      }
      const reply = parsed.data;
      const feedback = describeSave(reply, {
        projectName,
        portalBase: activePortalBase,
        standalone: kind === "standalone",
        video,
        linkPassage: text.length > 0,
        pageAsSeen: mode === "page_as_seen",
        existingDocumentId: documentId,
      });
      if (feedback.state !== "failed" || feedback.queueEntryId)
        unconfirmed.current.delete(slot);
      setOutcome(feedback);
      if (
        feedback.state === "saved" &&
        kind !== "standalone" &&
        reply.highlightId
      ) {
        const id = reply.highlightId;
        setPageHighlights((prev) =>
          prev.some((h) => h.id === id)
            ? prev
            : [
                {
                  id,
                  text,
                  note: comment || null,
                  createdAt: new Date().toISOString(),
                },
                ...prev,
              ],
        );
      }
      if (feedback.state !== "failed" && draft === edits.current[form]) {
        if (form === "clip") {
          setSelectionText("");
          setNote("");
          if (kind === "page") setTranscriptText("");
        } else {
          setQuickHighlightText("");
          setQuickHighlightNote("");
        }
      }
      if (reply.authExpired || reply.spaceLapsed) {
        const latest = await readExtensionConfig(webext.storage.local);
        if (current() && latest?.token === activeConfig.token)
          setActiveConfig(latest);
      }
      if (current()) {
        try {
          await reloadQueue(webext, activeConfig);
        } catch {
          if (current())
            setQueueError(
              "Could not read the saved results. Reopen the queue to check them.",
            );
        }
      }
    } catch (error) {
      if (current())
        setOutcome({
          state: "failed",
          message:
            error instanceof Error
              ? error.message
              : "Could not confirm this save. Check Almetia before you retry.",
        });
    } finally {
      if (current()) setSaving(false);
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

  async function syncQueue(action?: {
    type: "almetia:retry_queue_entry" | "almetia:discard_queue_entry";
    entryId: string;
  }) {
    const webext = tryGetWebExtApi();
    if (!webext || !activeConfig || syncingQueue) return;
    const current = () =>
      mountedRef.current &&
      activeConfigRef.current?.token === activeConfig.token;
    setSyncingQueue(true);
    setQueueError(null);
    try {
      const raw = await sendCommand(
        webext,
        action ?? { type: "almetia:flush_queue", force: true },
      );
      if (!current()) return;
      if (!z.object({ ok: z.literal(true) }).safeParse(raw).success)
        setQueueError(
          "The queue changed. Check the current Space before you retry.",
        );
      else if (action?.type === "almetia:discard_queue_entry")
        setOutcome((previous) =>
          previous?.queueEntryId === action.entryId ? null : previous,
        );
      else if (action?.type === "almetia:retry_queue_entry") {
        setOutcome({
          queueEntryId: action.entryId,
          state: "pending",
          message: "Saving. Check the queue for progress.",
        });
      }
      const config = await readExtensionConfig(webext.storage.local);
      if (!current() || config?.token !== activeConfig.token) return;
      setActiveConfig(config);
      await reloadQueue(webext, config);
    } catch {
      if (current())
        setQueueError(
          "Could not check these saves. Check your connection and try again.",
        );
    } finally {
      setSyncingQueue(false);
    }
  }

  function historyResult(receipt: QueueReceipt): SaveFeedback {
    const project = receipt.projectId
      ? (projects.find((item) => item.id === receipt.projectId)?.name ??
        "the selected Project")
      : null;
    const onPage =
      receipt.highlightId &&
      receipt.documentId &&
      !project &&
      !receipt.resolvedToInbox;
    const destination = receipt.resolvedToInbox
      ? "Inbox"
      : (project ?? (receipt.documentId === null ? "Highlights" : "Inbox"));
    return {
      state: "saved",
      message: receipt.duplicate
        ? "Already saved. Open the existing " +
          (receipt.highlightId ? "passage." : "page.")
        : onPage
          ? "Passage saved on this page."
          : "Saved to " + destination + ".",
      detail:
        receipt.duplicate && receipt.resolvedToInbox
          ? "Find it in Inbox."
          : undefined,
      portalUrl: savedUrl(
        activePortalBase,
        receipt.documentId,
        receipt.highlightId,
      ),
    };
  }
  const queued = queueEntries.find(
    (entry) => entry.id === submittedOutcome?.queueEntryId,
  );
  const recovered = submittedOutcome?.queueEntryId
    ? receipts.find(
        (item) => item.queueEntryId === submittedOutcome.queueEntryId,
      )
    : undefined;
  const outcome = recovered
    ? historyResult(recovered)
    : queued?.status === "failed"
      ? {
          ...submittedOutcome,
          state: "failed",
          message: queued.lastError ?? "This save failed. Check the queue.",
        }
      : submittedOutcome;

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
      ? "flex min-h-[280px] w-full flex-col gap-3 bg-background p-4 text-foreground"
      : "flex min-h-screen w-full flex-col gap-3 bg-background p-4 text-foreground";

  return (
    <ThemePreferences>
      <div className={containerClass}>
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
          <div className="flex flex-wrap items-center gap-2">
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
                  onClick={() => void syncQueue()}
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
                    This clears the token, queued saves and recent results from
                    this browser. Sync pending saves first.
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
            <TabsList
              aria-label="Extension views"
              className="h-auto w-full flex-wrap"
            >
              <TabsTab
                ref={clipTab}
                value="clip"
                className="h-auto flex-1 px-2 py-1"
              >
                Clip
              </TabsTab>
              <TabsTab value="highlights" className="h-auto flex-1 px-2 py-1">
                Highlights
                {pageHighlights.length > 0 ? ` (${pageHighlights.length})` : ""}
              </TabsTab>
              <TabsTab
                ref={queueTab}
                value="queue"
                className="h-auto flex-1 px-2 py-1"
              >
                Queue
                {queueEntries.length > 0 ? ` (${queueEntries.length})` : ""}
              </TabsTab>
            </TabsList>

            <Card
              className={
                !outcome || activeTabKey === "queue" ? "sr-only" : undefined
              }
            >
              <CardContent className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                <div
                  role="status"
                  aria-atomic="true"
                  aria-label="Save result"
                  className="min-w-0 flex-1 basis-40 [overflow-wrap:anywhere]"
                >
                  {outcome && (
                    <p
                      className={
                        outcome.state === "failed"
                          ? "text-destructive"
                          : "text-foreground"
                      }
                    >
                      {outcome.message}
                    </p>
                  )}
                  {outcome?.detail && (
                    <p className="text-xs text-muted-foreground">
                      {outcome.detail}
                    </p>
                  )}
                </div>
                {activeTabKey !== "queue" && outcome?.portalUrl && (
                  <a
                    href={outcome.portalUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-xs font-medium text-foreground underline underline-offset-2"
                  >
                    Open in Almetia{" "}
                    <ArrowUpRight className="size-3" aria-hidden="true" />
                  </a>
                )}
                {activeTabKey !== "queue" && outcome?.queueEntryId && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setActiveTabKey("queue");
                      queueTab.current?.focus();
                    }}
                  >
                    View queue
                  </Button>
                )}
              </CardContent>
            </Card>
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
                    {existingDoc !== null && !outcome?.portalUrl && (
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
                    onSubmit={(e) => {
                      e.preventDefault();
                      void saveDraft("clip", "page");
                    }}
                    onChange={() => {
                      edits.current.clip += 1;
                    }}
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
                          onClick={() => void saveDraft("clip", "standalone")}
                        >
                          Save highlight only (Standalone)
                        </Button>
                      )}
                    </div>
                  </form>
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
                    onSubmit={(e) => {
                      e.preventDefault();
                      void saveDraft("highlights", "linked");
                    }}
                    onChange={() => {
                      edits.current.highlights += 1;
                    }}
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
                          void saveDraft("highlights", "standalone")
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
                          <p className="text-foreground [overflow-wrap:anywhere]">
                            {hl.text}
                          </p>
                          {existingDoc && (
                            <a
                              href={
                                savedUrl(
                                  activePortalBase,
                                  existingDoc.id,
                                  hl.id,
                                ) ?? undefined
                              }
                              target="_blank"
                              rel="noreferrer"
                              className="underline underline-offset-2"
                            >
                              Open passage
                            </a>
                          )}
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
                    {queueEntries.length} pending
                  </span>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={
                      syncingQueue ||
                      (Boolean(activeConfig?.spaceId) &&
                        queueEntries.length === 0)
                    }
                    onClick={() => void syncQueue()}
                  >
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    {syncingQueue
                      ? "Syncing..."
                      : activeConfig?.spaceId
                        ? "Sync now"
                        : "Check connection"}
                  </Button>
                </div>

                <div
                  role="status"
                  aria-atomic="true"
                  className="empty:hidden text-xs text-destructive"
                >
                  {queueError}
                </div>
                {!activeConfig?.spaceId ? (
                  <EmptyState
                    title="Check your Space"
                    description="Connect to Almetia to see the saves for this Space."
                  />
                ) : queueEntries.length === 0 ? (
                  <EmptyState
                    title="All saves synced"
                    description="Almetia checks pending saves automatically."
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
                            {entry.status === "failed" &&
                              entry.highlightText &&
                              (entry.url === activeTab.url &&
                              !selectionText &&
                              !note &&
                              !saving ? (
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="sm"
                                  onClick={() => {
                                    edits.current.clip += 1;
                                    setSelectionText(entry.highlightText ?? "");
                                    setNote(entry.highlightNote ?? "");
                                    setOutcome(null);
                                    setActiveTabKey("clip");
                                    clipTab.current?.focus();
                                  }}
                                >
                                  Restore draft
                                </Button>
                              ) : (
                                <Collapsible>
                                  <CollapsibleTrigger className="py-1 font-medium underline">
                                    Show draft
                                  </CollapsibleTrigger>
                                  <CollapsiblePanel className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                                    <p>{entry.highlightText}</p>
                                    {entry.highlightNote && (
                                      <p>{entry.highlightNote}</p>
                                    )}
                                  </CollapsiblePanel>
                                </Collapsible>
                              ))}
                            <div className="flex items-center justify-end gap-2">
                              {!entry.discarded && (
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="sm"
                                  disabled={syncingQueue}
                                  onClick={() =>
                                    void syncQueue({
                                      type: "almetia:retry_queue_entry",
                                      entryId: entry.id,
                                    })
                                  }
                                >
                                  {entry.status === "polling"
                                    ? "Check progress"
                                    : "Retry"}
                                </Button>
                              )}
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                aria-label="Discard queued save"
                                disabled={syncingQueue}
                                onClick={() =>
                                  void syncQueue({
                                    type: "almetia:discard_queue_entry",
                                    entryId: entry.id,
                                  })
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
                {receipts.length > 0 && (
                  <section
                    aria-label="Recent saves"
                    className="flex flex-col gap-2"
                  >
                    <h2 className="text-sm font-semibold">Recent saves</h2>
                    {receipts.map((receipt) => {
                      const result = historyResult(receipt);
                      return (
                        <Card
                          key={
                            receipt.captureEventId ??
                            receipt.highlightId ??
                            receipt.documentId
                          }
                        >
                          <CardContent className="flex flex-col gap-1 p-3 text-xs [overflow-wrap:anywhere]">
                            <p className="font-medium">{result.message}</p>
                            {result.detail && <p>{result.detail}</p>}
                            <p className="text-muted-foreground">
                              {receipt.url}
                            </p>
                            {result.portalUrl && (
                              <a
                                className="w-fit py-1 font-medium underline underline-offset-2"
                                href={result.portalUrl}
                                target="_blank"
                                rel="noreferrer"
                              >
                                {receipt.highlightId
                                  ? "Open saved passage"
                                  : "Open saved page"}
                              </a>
                            )}
                          </CardContent>
                        </Card>
                      );
                    })}
                  </section>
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
