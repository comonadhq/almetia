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
  Field,
  FieldLabel,
  Input,
  Textarea,
  ThemePreferences,
  Toaster,
  toast,
} from "@almetia/ui";
import { ArrowUpRight } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  clipPageAndOptionalHighlight,
  DEFAULT_API_BASE_URL,
  type ExtensionConfig,
  ExtensionConfigSchema,
  type FetchLike,
  formatSpaceDisplayName,
  normalizeBaseUrl,
  STORAGE_KEY_CONFIG,
  testApiConnection,
  validateClippableUrl,
} from "./lib/clipper";

interface ActiveTabState {
  readonly url: string | undefined;
  readonly title: string | undefined;
}

interface ClipOutcome {
  readonly message: string;
  readonly portalUrl: string;
}

export interface ClipperPopupProps {
  readonly fetchImpl?: FetchLike;
}

async function readStoredConfig(): Promise<ExtensionConfig | null> {
  const stored = await chrome.storage.local.get(STORAGE_KEY_CONFIG);
  const parsed = ExtensionConfigSchema.safeParse(stored[STORAGE_KEY_CONFIG]);
  return parsed.success ? parsed.data : null;
}

async function queryActiveTab(): Promise<{
  readonly tab: ActiveTabState;
  readonly selection: string;
}> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  let selection = "";

  if (tab?.id !== undefined) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => window.getSelection()?.toString() ?? "",
      });
      const selected = results[0]?.result;
      if (typeof selected === "string" && selected.trim().length > 0) {
        selection = selected.trim();
      }
    } catch {
      selection = "";
    }
  }

  return {
    tab: { url: tab?.url, title: tab?.title },
    selection,
  };
}

export function ClipperPopup({ fetchImpl = fetch }: ClipperPopupProps) {
  const [ready, setReady] = useState(false);
  const [activeConfig, setActiveConfig] = useState<ExtensionConfig | null>(
    null,
  );
  const [view, setView] = useState<"setup" | "clip">("setup");
  const [token, setToken] = useState("");
  const [apiBaseUrl, setApiBaseUrl] = useState(DEFAULT_API_BASE_URL);
  const [connecting, setConnecting] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);

  const [activeTab, setActiveTab] = useState<ActiveTabState>({
    url: undefined,
    title: undefined,
  });
  const [selectionText, setSelectionText] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [outcome, setOutcome] = useState<ClipOutcome | null>(null);

  const loadTab = useCallback(async () => {
    const result = await queryActiveTab();
    setActiveTab(result.tab);
    if (result.selection.length > 0) {
      setSelectionText(result.selection);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const stored = await readStoredConfig();
      if (cancelled) return;
      if (stored === null) {
        setActiveConfig(null);
        setApiBaseUrl(DEFAULT_API_BASE_URL);
        setView("setup");
        setReady(true);
        return;
      }
      setActiveConfig(stored);
      setToken(stored.token);
      setApiBaseUrl(stored.apiBaseUrl);
      setView("clip");
      const tabResult = await queryActiveTab();
      if (cancelled) return;
      setActiveTab(tabResult.tab);
      if (tabResult.selection.length > 0) {
        setSelectionText(tabResult.selection);
      }
      setReady(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const urlCheck = validateClippableUrl(activeTab.url);

  async function handleConnect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setConnecting(true);
    try {
      const candidate: ExtensionConfig = {
        apiBaseUrl: normalizeBaseUrl(apiBaseUrl),
        token: token.trim(),
      };
      const space = await testApiConnection(candidate, fetchImpl);
      await chrome.storage.local.set({ [STORAGE_KEY_CONFIG]: candidate });
      setActiveConfig(candidate);
      setView("clip");
      await loadTab();
      toast.success(`Connected to ${formatSpaceDisplayName(space.name)}.`);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to connect Space.";
      toast.error(message);
    } finally {
      setConnecting(false);
    }
  }

  async function handleDisconnect() {
    await chrome.storage.local.remove(STORAGE_KEY_CONFIG);
    setActiveConfig(null);
    setToken("");
    setApiBaseUrl(DEFAULT_API_BASE_URL);
    setOutcome(null);
    setDisconnectOpen(false);
    setView("setup");
    toast.info("Disconnected from Almetia.");
  }

  async function handleClip(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (activeConfig === null || !urlCheck.ok) {
      return;
    }
    setSaving(true);
    setOutcome(null);
    try {
      const result = await clipPageAndOptionalHighlight(
        activeConfig,
        {
          url: urlCheck.url,
          title: activeTab.title,
          selectionText,
          note,
        },
        fetchImpl,
      );
      const message =
        result.highlightId !== null
          ? result.highlightDeduplicated
            ? "Page saved (highlight already exists)."
            : "Page and highlight saved."
          : "Saved to Triage Inbox.";
      setOutcome({ message, portalUrl: result.portalUrl });
      setSelectionText("");
      setNote("");
      toast.success(message);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to clip page.";
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <ThemePreferences>
      <div className="flex min-h-[220px] w-[360px] flex-col gap-3 bg-background p-4 text-foreground">
        <header className="flex items-center justify-between gap-2 border-b border-border pb-3">
          <div className="flex items-center gap-2">
            <AlmetiaMark className="size-4 shrink-0 text-foreground" />
            <span className="text-sm font-semibold tracking-tight text-foreground">
              Almetia
            </span>
            {activeConfig !== null && (
              <Badge variant="evergreen">Connected</Badge>
            )}
          </div>
          {activeConfig !== null && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setView(view === "clip" ? "setup" : "clip")}
            >
              {view === "clip" ? "Settings" : "Back"}
            </Button>
          )}
        </header>

        {!ready ? (
          <p className="py-6 text-center text-xs text-muted-foreground">
            Loading clipper...
          </p>
        ) : view === "setup" ? (
          <section className="flex flex-col gap-3">
            <p className="text-xs leading-relaxed text-muted-foreground">
              Connect your Almetia Space with a Personal Access Token from{" "}
              <a
                href="https://app.almetia.com/settings"
                target="_blank"
                rel="noopener noreferrer"
                className="font-medium text-accent underline underline-offset-4"
              >
                app.almetia.com/settings
              </a>
              .
            </p>
            <form
              onSubmit={(event) => {
                void handleConnect(event);
              }}
              className="flex flex-col gap-3"
            >
              <Field>
                <FieldLabel>Personal Access Token</FieldLabel>
                <Input
                  type="password"
                  required
                  autoComplete="off"
                  placeholder="alm_pat_..."
                  value={token}
                  onChange={(event) => setToken(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel>API URL</FieldLabel>
                <Input
                  type="url"
                  required
                  value={apiBaseUrl}
                  onChange={(event) => setApiBaseUrl(event.target.value)}
                />
              </Field>
              <div className="flex items-center gap-2 pt-1">
                <Button type="submit" disabled={connecting} className="flex-1">
                  {connecting ? "Connecting..." : "Connect Space"}
                </Button>
                {activeConfig !== null && (
                  <AlertDialog
                    open={disconnectOpen}
                    onOpenChange={setDisconnectOpen}
                  >
                    <AlertDialogTrigger
                      render={
                        <Button type="button" variant="destructive">
                          Disconnect
                        </Button>
                      }
                    />
                    <AlertDialogBackdrop />
                    <AlertDialogContent>
                      <AlertDialogTitle>
                        Disconnect this Space?
                      </AlertDialogTitle>
                      <AlertDialogDescription>
                        This removes the stored Personal Access Token from this
                        browser.
                      </AlertDialogDescription>
                      <div className="flex justify-end gap-2 pt-2">
                        <AlertDialogClose
                          render={
                            <Button type="button" variant="outline">
                              Cancel
                            </Button>
                          }
                        />
                        <Button
                          type="button"
                          variant="destructive"
                          data-agent-confirm=""
                          onClick={() => {
                            void handleDisconnect();
                          }}
                        >
                          Confirm disconnect
                        </Button>
                      </div>
                    </AlertDialogContent>
                  </AlertDialog>
                )}
              </div>
            </form>
          </section>
        ) : (
          <section className="flex flex-col gap-3">
            <Card className="bg-background-subtle shadow-none">
              <CardContent className="flex flex-col gap-1 p-3">
                <p className="truncate text-sm font-medium text-foreground">
                  {urlCheck.ok
                    ? (activeTab.title ?? urlCheck.url)
                    : (activeTab.title ?? "Unsupported page")}
                </p>
                <p className="truncate font-mono text-xs text-muted-foreground">
                  {urlCheck.ok ? urlCheck.url : (activeTab.url ?? "")}
                </p>
                {!urlCheck.ok && (
                  <p role="status" className="pt-1 text-xs text-destructive">
                    {urlCheck.reason}
                  </p>
                )}
              </CardContent>
            </Card>

            <form
              onSubmit={(event) => {
                void handleClip(event);
              }}
              className="flex flex-col gap-3"
            >
              <Field>
                <FieldLabel>Highlight excerpt (optional)</FieldLabel>
                <Textarea
                  rows={4}
                  placeholder="Select text on the page before opening the clipper, or paste a quote..."
                  value={selectionText}
                  onChange={(event) => setSelectionText(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel>Note (optional)</FieldLabel>
                <Input
                  type="text"
                  placeholder="Why does this matter?"
                  value={note}
                  onChange={(event) => setNote(event.target.value)}
                />
              </Field>
              <Button
                type="submit"
                disabled={saving || !urlCheck.ok}
                className="w-full"
              >
                {saving
                  ? "Saving..."
                  : selectionText.trim().length > 0
                    ? "Save page and highlight"
                    : "Save page to Almetia"}
              </Button>
            </form>

            {outcome !== null && (
              <Card className="border-evergreen/30 bg-evergreen-surface shadow-none">
                <CardContent className="flex items-center justify-between gap-2 p-3 text-xs">
                  <span className="font-medium text-evergreen">
                    {outcome.message}
                  </span>
                  <a
                    href={outcome.portalUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex shrink-0 items-center gap-1 font-medium text-accent underline underline-offset-4"
                  >
                    Open in Almetia
                    <ArrowUpRight className="size-3.5" aria-hidden="true" />
                  </a>
                </CardContent>
              </Card>
            )}
          </section>
        )}

        <Toaster />
      </div>
    </ThemePreferences>
  );
}

if (typeof document !== "undefined") {
  const mountNode = document.getElementById("root");
  if (mountNode !== null) {
    createRoot(mountNode).render(<ClipperPopup />);
  }
}
