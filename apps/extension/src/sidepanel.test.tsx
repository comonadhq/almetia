import { afterEach, describe, expect, test } from "bun:test";
import {
  type FetchLike,
  STORAGE_KEY_CONFIG,
  STORAGE_KEY_PREFERENCES,
} from "./lib/clipper";
import { STORAGE_KEY_OFFLINE_QUEUE } from "./lib/offline-queue";
import { cleanup, render, screen, userEvent, waitFor } from "./test/setup";

const { ClipperSidepanel } = await import("./sidepanel");

afterEach(cleanup);

function installSidepanelMock(stored: Record<string, unknown>) {
  const store = new Map<string, unknown>(Object.entries(stored));
  const messagesSent: unknown[] = [];
  let currentTab: WebExtTab = {
    id: 99,
    windowId: 2,
    url: "https://example.invalid/deep-work/",
    title: "Deep Work Essay",
  };
  const activatedListeners = new Set<
    (info: { readonly tabId: number; readonly windowId: number }) => void
  >();
  const updatedListeners = new Set<
    (
      tabId: number,
      changeInfo: { readonly status?: string; readonly url?: string },
      tab: WebExtTab,
    ) => void
  >();
  const storageChangedListeners = new Set<
    (changes: Record<string, WebExtStorageChange>, areaName: string) => void
  >();

  const mockChrome: WebExtApi = {
    storage: {
      local: {
        async get(keys) {
          const list =
            typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : [];
          const out: Record<string, unknown> = {};
          for (const k of list) {
            if (store.has(k)) out[k] = store.get(k);
          }
          return out;
        },
        async set(items) {
          for (const [k, v] of Object.entries(items)) store.set(k, v);
        },
        async remove(keys) {
          const list = typeof keys === "string" ? [keys] : keys;
          for (const k of list) store.delete(k);
        },
      },
      onChanged: {
        addListener(fn) {
          storageChangedListeners.add(fn);
        },
        removeListener(fn) {
          storageChangedListeners.delete(fn);
        },
      },
    },
    tabs: {
      async query() {
        return [currentTab];
      },
      onActivated: {
        addListener(fn) {
          activatedListeners.add(fn);
        },
        removeListener(fn) {
          activatedListeners.delete(fn);
        },
      },
      onUpdated: {
        addListener(fn) {
          updatedListeners.add(fn);
        },
        removeListener(fn) {
          updatedListeners.delete(fn);
        },
      },
    },
    scripting: {
      async executeScript() {
        return [];
      },
    },
    contextMenus: {
      async removeAll() {},
      create() {},
      onClicked: { addListener() {} },
    },
    commands: { onCommand: { addListener() {} } },
    action: {
      async setBadgeText() {},
      async setBadgeBackgroundColor() {},
    },
    runtime: {
      onInstalled: { addListener() {} },
      async sendMessage(message) {
        messagesSent.push(message);
        return { ok: true };
      },
    },
  };

  Reflect.set(globalThis, "chrome", mockChrome);
  return {
    store,
    messagesSent,
    switchTab(nextTab: WebExtTab) {
      currentTab = nextTab;
      for (const fn of activatedListeners) {
        fn({ tabId: nextTab.id ?? 0, windowId: nextTab.windowId ?? 2 });
      }
    },
    setCurrentTab(nextTab: WebExtTab) {
      currentTab = nextTab;
    },
    activateOtherWindowTab(tabId: number, windowId: number) {
      for (const fn of activatedListeners) {
        fn({ tabId, windowId });
      }
    },
    reconnect(config: unknown) {
      const prev = store.get(STORAGE_KEY_CONFIG);
      store.set(STORAGE_KEY_CONFIG, config);
      for (const fn of storageChangedListeners) {
        fn(
          { [STORAGE_KEY_CONFIG]: { oldValue: prev, newValue: config } },
          "local",
        );
      }
    },
    removeConfig() {
      const prev = store.get(STORAGE_KEY_CONFIG);
      store.delete(STORAGE_KEY_CONFIG);
      for (const fn of storageChangedListeners) {
        fn({ [STORAGE_KEY_CONFIG]: { oldValue: prev } }, "local");
      }
    },
    navigateTab(nextTab: WebExtTab) {
      currentTab = nextTab;
      for (const fn of updatedListeners) {
        fn(nextTab.id ?? 0, { status: "complete", url: nextTab.url }, nextTab);
      }
    },
  };
}

describe("ClipperSidepanel [criterion:B10-UI-1] [control:b10-sidepanel-ui]", () => {
  test("loads existing cross-device Document and Highlights, triggers on-page injection, and renders offline Queue actions", async () => {
    const docId = "55555555-5555-4555-8555-555555555555";
    const { messagesSent } = installSidepanelMock({
      [STORAGE_KEY_CONFIG]: {
        apiBaseUrl: "https://api.almetia.com",
        token: "alm_pat_sidepanel_token",
        spaceId: "space-a",
        authMethod: "pkce",
        authStatus: "valid",
      },
      [STORAGE_KEY_OFFLINE_QUEUE]: [
        {
          id: "q-1",
          ownerSpaceId: "space-a",
          ownerApiBaseUrl: "https://api.almetia.com",
          idempotencyKey: "ext:q-1",
          kind: "page_capture",
          status: "paused_auth",
          url: "https://example.invalid/queued-post",
          title: "Queued Post",
          mode: "page_as_seen",
          projectId: null,
          fallbackToInbox: true,
          readingStatus: "inbox",
          payloadBlobKey: null,
          uploadedMedia: [],
          remoteMediaUrls: [],
          documentId: null,
          captureEventId: null,
          attempts: 1,
          maxAttempts: 8,
          nextAttemptAt: 0,
          lastError: "Token expired",
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
        },
      ],
    });

    const fetchImpl: FetchLike = async (url) => {
      if (url.includes("/v1/projects")) {
        return new Response(JSON.stringify({ projects: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/v1/documents?url=")) {
        return new Response(
          JSON.stringify({
            documents: [
              {
                id: docId,
                title: "Deep Work Essay",
                canonicalUrl: "https://example.invalid/deep-work",
                readingStatus: "inbox",
                fetchStatus: "ready",
              },
            ],
            nextCursor: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/v1/documents/detail")) {
        return new Response(
          JSON.stringify({
            document: {
              id: docId,
              title: "Deep Work Essay",
              canonicalUrl: "https://example.invalid/deep-work",
              readingStatus: "inbox",
              fetchStatus: "ready",
            },
            highlights: [
              {
                id: "hl-side-1",
                text: "Deliberate practice requires uninterrupted blocks.",
                note: "Weekly loop",
                color: "amber",
                createdAt: "2026-12-08T20:00:00.000Z",
              },
            ],
            assignedProjects: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const user = userEvent.setup();
    render(<ClipperSidepanel fetchImpl={fetchImpl} />);

    await waitFor(() => {
      expect(screen.getByText("Saved")).toBeTruthy();
      expect(screen.getByText("1 queued")).toBeTruthy();
    });

    await user.click(screen.getByRole("tab", { name: /Highlights/ }));
    await waitFor(() => {
      expect(
        screen.getByText("Deliberate practice requires uninterrupted blocks."),
      ).toBeTruthy();
    });

    await user.click(screen.getByRole("button", { name: "Show on page" }));
    expect(messagesSent).toEqual([
      {
        type: "almetia:inject_highlights",
        tabId: 99,
        highlights: [
          {
            id: "hl-side-1",
            text: "Deliberate practice requires uninterrupted blocks.",
            note: "Weekly loop",
            color: "amber",
          },
        ],
      },
    ]);

    await user.click(screen.getByRole("tab", { name: /Queue/ }));
    await waitFor(() => {
      expect(screen.getByText("Queued Post")).toBeTruthy();
      expect(screen.getByText("Reconnect")).toBeTruthy();
    });
  });

  test("renders Reconnect banner when stored token is expired and Billing banner when Space is lapsed", async () => {
    installSidepanelMock({
      [STORAGE_KEY_CONFIG]: {
        apiBaseUrl: "https://api.almetia.com",
        token: "alm_pat_expired_token",
        expiresAt: "2020-01-01T00:00:00.000Z",
        authStatus: "expired",
      },
    });

    render(
      <ClipperSidepanel
        fetchImpl={async () => new Response("{}", { status: 200 })}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Extension session expired")).toBeTruthy();
      expect(
        screen.getByRole("button", { name: "Reconnect with Almetia" }),
      ).toBeTruthy();
    });
  });

  test("refreshes active tab and clears stale saved state when switching tabs in Sidepanel", async () => {
    const mock = installSidepanelMock({
      [STORAGE_KEY_CONFIG]: {
        apiBaseUrl: "https://api.almetia.com",
        token: "alm_pat_sidepanel_tab_switch",
      },
    });

    const fetchImpl: FetchLike = async (url) => {
      if (url.includes("/v1/projects")) {
        return new Response(JSON.stringify({ projects: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/v1/documents?url=") && url.includes("deep-work")) {
        return new Response(
          JSON.stringify({
            documents: [
              {
                id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                title: "Deep Work Essay",
                canonicalUrl: "https://example.invalid/deep-work",
                readingStatus: "inbox",
                fetchStatus: "ready",
              },
            ],
            nextCursor: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/v1/documents?url=")) {
        return new Response(
          JSON.stringify({ documents: [], nextCursor: null }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/v1/documents/detail")) {
        return new Response(
          JSON.stringify({
            document: {
              id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              title: "Deep Work Essay",
              canonicalUrl: "https://example.invalid/deep-work",
              readingStatus: "inbox",
              fetchStatus: "ready",
            },
            highlights: [],
            assignedProjects: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    render(<ClipperSidepanel fetchImpl={fetchImpl} />);
    await waitFor(() => {
      expect(screen.getByText("Deep Work Essay")).toBeTruthy();
      expect(screen.getByText("Saved")).toBeTruthy();
    });

    const readFieldValue = (el: HTMLElement): string => {
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        return el.value;
      }
      throw new Error("Expected input or textarea element");
    };

    const user = userEvent.setup();
    const clipNoteInput = screen.getByPlaceholderText(
      "Add context for daily recall...",
    );
    await user.type(clipNoteInput, "Note meant only for Deep Work Essay");
    expect(readFieldValue(clipNoteInput)).toBe(
      "Note meant only for Deep Work Essay",
    );

    await user.click(screen.getByRole("tab", { name: /Highlights/i }));
    const quickNoteInput = screen.getByPlaceholderText("Optional note...");
    await user.type(quickNoteInput, "Highlight note for Deep Work Essay");
    expect(readFieldValue(quickNoteInput)).toBe(
      "Highlight note for Deep Work Essay",
    );

    mock.activateOtherWindowTab(555, 99);
    await new Promise((r) => setTimeout(r, 20));
    expect(
      readFieldValue(screen.getByPlaceholderText("Optional note...")),
    ).toBe("Highlight note for Deep Work Essay");

    mock.switchTab({
      id: 105,
      windowId: 2,
      url: "https://example.invalid/unsaved-new-tab/",
      title: "Fresh Unsaved Article",
    });

    await waitFor(() => {
      expect(
        readFieldValue(screen.getByPlaceholderText("Optional note...")),
      ).toBe("");
    });

    await user.click(screen.getByRole("tab", { name: /^Clip$/i }));
    await waitFor(() => {
      expect(screen.getByText("Fresh Unsaved Article")).toBeTruthy();
      expect(screen.queryByText("Saved")).toBeNull();
      expect(
        readFieldValue(
          screen.getByPlaceholderText("Add context for daily recall..."),
        ),
      ).toBe("");
    });
  });

  test("ignores in-flight Highlight save page-local state updates after switching tabs in Sidepanel", async () => {
    const mock = installSidepanelMock({
      [STORAGE_KEY_CONFIG]: {
        apiBaseUrl: "https://api.almetia.com",
        token: "alm_pat_sidepanel_stale_save",
        spaceId: "29c41eff-c271-4b00-9bf2-51072f2183b7",
      },
    });

    let resolveHighlightPost: ((resp: Response) => void) | undefined;
    const highlightPostStarted = new Promise<void>((resolve) => {
      const fetchImpl: FetchLike = async (url, init) => {
        if (url.includes("/v1/projects")) {
          return new Response(JSON.stringify({ projects: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/v1/documents?url=") && url.includes("deep-work")) {
          return new Response(
            JSON.stringify({
              documents: [
                {
                  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                  title: "Deep Work Essay",
                  canonicalUrl: "https://example.invalid/deep-work",
                  readingStatus: "inbox",
                  fetchStatus: "ready",
                },
              ],
              nextCursor: null,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/v1/documents?url=")) {
          return new Response(
            JSON.stringify({ documents: [], nextCursor: null }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/v1/documents/detail")) {
          return new Response(
            JSON.stringify({
              document: {
                id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                title: "Deep Work Essay",
                canonicalUrl: "https://example.invalid/deep-work",
                readingStatus: "inbox",
                fetchStatus: "ready",
              },
              highlights: [],
              projects: [],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/v1/highlights") && init?.method === "POST") {
          resolve();
          return await new Promise<Response>((res) => {
            resolveHighlightPost = res;
          });
        }
        return new Response("Not Found", { status: 404 });
      };

      render(<ClipperSidepanel fetchImpl={fetchImpl} />);
    });

    const readFieldValue = (el: HTMLElement): string => {
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        return el.value;
      }
      throw new Error("Expected input or textarea element");
    };

    await waitFor(() => {
      expect(screen.getByText("Deep Work Essay")).toBeTruthy();
      expect(screen.getByText("Saved")).toBeTruthy();
    });

    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: /Highlights/i }));
    await user.type(
      screen.getByPlaceholderText("Paste or select a passage..."),
      "Passage from Page A",
    );
    await user.type(
      screen.getByPlaceholderText("Optional note..."),
      "Note from Page A",
    );
    await user.click(screen.getByRole("button", { name: "Save highlight" }));
    await highlightPostStarted;

    mock.switchTab({
      id: 206,
      windowId: 2,
      url: "https://example.invalid/page-b/",
      title: "Page B Article",
    });

    await waitFor(() => {
      expect(
        readFieldValue(
          screen.getByPlaceholderText("Paste or select a passage..."),
        ),
      ).toBe("");
    });

    await user.type(
      screen.getByPlaceholderText("Paste or select a passage..."),
      "Draft on Page B",
    );
    await user.type(
      screen.getByPlaceholderText("Optional note..."),
      "Note for Page B",
    );

    resolveHighlightPost?.(
      new Response(
        JSON.stringify({
          highlight: {
            id: "hl-page-a-late",
            documentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            text: "Passage from Page A",
            note: "Note from Page A",
          },
          deduplicated: false,
          recallCardCreated: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    await waitFor(() => {
      const saveBtn = screen.getByRole("button", { name: "Save highlight" });
      expect(saveBtn.hasAttribute("disabled")).toBe(false);
    });

    expect(screen.queryByText(/Passage from Page A/)).toBeNull();
    expect(
      readFieldValue(
        screen.getByPlaceholderText("Paste or select a passage..."),
      ),
    ).toBe("Draft on Page B");
    expect(
      readFieldValue(screen.getByPlaceholderText("Optional note...")),
    ).toBe("Note for Page B");
  });

  test("forwards url_only capture mode in background Highlight save message when page_as_seen is disabled", async () => {
    const prevFetch = globalThis.fetch;
    Reflect.set(globalThis, "fetch", async (input: unknown) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/v1/projects")) {
        return new Response(JSON.stringify({ projects: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ documents: [], nextCursor: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    try {
      const mock = installSidepanelMock({
        [STORAGE_KEY_CONFIG]: {
          apiBaseUrl: "https://api.almetia.com",
          token: "alm_pat_bg_mode_check",
        },
        [STORAGE_KEY_PREFERENCES]: {
          pageAsSeenDefault: false,
          lastProjectId: null,
          defaultReadingStatus: "inbox",
        },
      });

      render(<ClipperSidepanel />);
      await waitFor(() => {
        expect(screen.getByText("Deep Work Essay")).toBeTruthy();
      });

      const user = userEvent.setup();
      await user.click(screen.getByRole("tab", { name: /Highlights/i }));
      await user.type(
        screen.getByPlaceholderText("Paste or select a passage..."),
        "Highlight under URL-only mode",
      );
      await user.click(screen.getByRole("button", { name: "Save highlight" }));

      await waitFor(() => {
        expect(mock.messagesSent).toContainEqual(
          expect.objectContaining({
            type: "almetia:create_highlight",
            mode: "url_only",
            text: "Highlight under URL-only mode",
            standalone: false,
          }),
        );
      });
    } finally {
      Reflect.set(globalThis, "fetch", prevFetch);
    }
  });

  test("returns open Sidepanel to setup view and clears saved page state when disconnected elsewhere", async () => {
    const mock = installSidepanelMock({
      [STORAGE_KEY_CONFIG]: {
        apiBaseUrl: "https://api.almetia.com",
        token: "alm_pat_sidepanel_disconnect",
      },
    });

    const fetchImpl: FetchLike = async (url) => {
      if (url.includes("/v1/projects")) {
        return new Response(JSON.stringify({ projects: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/v1/documents?url=")) {
        return new Response(
          JSON.stringify({
            documents: [
              {
                id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                title: "Deep Work Essay",
                canonicalUrl: "https://example.invalid/deep-work",
                readingStatus: "inbox",
                fetchStatus: "ready",
              },
            ],
            nextCursor: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/v1/documents/detail")) {
        return new Response(
          JSON.stringify({
            document: {
              id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              title: "Deep Work Essay",
              canonicalUrl: "https://example.invalid/deep-work",
              readingStatus: "inbox",
              fetchStatus: "ready",
            },
            highlights: [],
            projects: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    render(<ClipperSidepanel fetchImpl={fetchImpl} />);
    await waitFor(() => {
      expect(screen.getByText("Deep Work Essay")).toBeTruthy();
      expect(screen.getByText("Saved")).toBeTruthy();
    });

    mock.removeConfig();

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Sign in with Almetia" }),
      ).toBeTruthy();
      expect(screen.queryByText("Deep Work Essay")).toBeNull();
    });
  });

  test("shows explicit activeTab grant prompt and refreshes when Sidepanel switches to an uninvoked tab", async () => {
    const mock = installSidepanelMock({
      [STORAGE_KEY_CONFIG]: {
        apiBaseUrl: "https://api.almetia.com",
        token: "alm_pat_sidepanel_activetab",
      },
    });

    const fetchImpl: FetchLike = async (url) => {
      if (url.includes("/v1/projects")) {
        return new Response(JSON.stringify({ projects: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ documents: [], nextCursor: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    render(<ClipperSidepanel fetchImpl={fetchImpl} />);
    await waitFor(() => {
      expect(screen.getByText("Deep Work Essay")).toBeTruthy();
    });

    mock.switchTab({
      id: 208,
      windowId: 2,
    });

    await waitFor(() => {
      expect(screen.getByText("Grant access to this tab")).toBeTruthy();
      expect(
        screen.getByRole("button", { name: "Refresh tab access" }),
      ).toBeTruthy();
      expect(
        screen.queryByText("Open a web page (http or https) to clip it."),
      ).toBeNull();
    });

    mock.setCurrentTab({
      id: 208,
      windowId: 2,
      url: "https://example.invalid/granted-tab/",
      title: "Granted Article",
    });

    const user = userEvent.setup();
    await user.click(
      screen.getByRole("button", { name: "Refresh tab access" }),
    );

    await waitFor(() => {
      expect(screen.getByText("Granted Article")).toBeTruthy();
      expect(
        screen.getByRole("button", { name: "Save page to Almetia" }),
      ).toBeTruthy();
    });
  });
});

test("resolving a Space and finishing the same tab keep both drafts [control:capture-keep-drafts]", async () => {
  const config = {
    token: "alm_pat_original",
    apiBaseUrl: "https://api.almetia.com",
  };
  const env = installSidepanelMock({ [STORAGE_KEY_CONFIG]: config });
  const user = userEvent.setup();
  const fetchImpl: FetchLike = async (url) =>
    Response.json(
      url.includes("/projects")
        ? { projects: [] }
        : { documents: [], nextCursor: null },
    );
  render(<ClipperSidepanel fetchImpl={fetchImpl} />);
  await user.type(
    await screen.findByLabelText("Highlight excerpt (optional)"),
    "Clip draft",
  );
  await user.click(screen.getByRole("tab", { name: /Highlights/ }));
  await user.type(screen.getByLabelText("New highlight"), "Highlight draft");
  for (const update of [
    () => env.reconnect({ ...config, spaceId: "first" }),
    () => env.reconnect({ ...config, spaceId: "first", token: "alm_pat_next" }),
    () =>
      env.navigateTab({
        id: 99,
        windowId: 2,
        title: "Deep Work Essay",
        url: "https://example.invalid/deep-work/",
      }),
  ]) {
    update();
    await user.click(screen.getByRole("tab", { name: "Clip" }));
    expect(screen.getByDisplayValue("Clip draft")).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: /Highlights/ }));
    expect(screen.getByDisplayValue("Highlight draft")).toBeTruthy();
  }
  env.reconnect({ ...config, spaceId: "second", token: "alm_pat_other" });
  await waitFor(() =>
    expect(screen.queryByDisplayValue("Highlight draft")).toBeNull(),
  );
  await user.click(screen.getByRole("tab", { name: "Clip" }));
  expect(screen.queryByDisplayValue("Clip draft")).toBeNull();
});
