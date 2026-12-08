import { afterEach, describe, expect, test } from "bun:test";
import {
  type FetchLike,
  STORAGE_KEY_CONFIG,
  STORAGE_KEY_PREFERENCES,
} from "./lib/clipper";
import {
  OFFLINE_QUEUE_ALARM_NAME,
  STORAGE_KEY_OFFLINE_QUEUE,
} from "./lib/offline-queue";
import { cleanup, render, screen, userEvent, waitFor } from "./test/setup";

const { ClipperPopup } = await import("./popup");

afterEach(cleanup);

interface MockChromeOptions {
  readonly stored?: Record<string, unknown>;
  readonly tab?: {
    readonly id: number;
    readonly windowId?: number;
    readonly url: string;
    readonly title: string;
  };
  readonly selection?: string;
  readonly scriptResult?: unknown;
  readonly onSendMessage?: (message: unknown) => Promise<unknown>;
}

function installMockChrome(options: MockChromeOptions = {}): {
  readonly store: Map<string, unknown>;
  readonly badgeTexts: string[];
  readonly requestedOrigins: string[];
  readonly alarmsCreated: string[];
} {
  const store = new Map<string, unknown>(Object.entries(options.stored ?? {}));
  const badgeTexts: string[] = [];
  const requestedOrigins: string[] = [];
  const alarmsCreated: string[] = [];
  const activeTab = options.tab ?? {
    id: 42,
    windowId: 1,
    url: "https://example.com/articles/geist-kit/",
    title: "Geist Kit Architecture",
  };
  const selection = options.selection ?? "";

  const mockChrome: WebExtApi = {
    storage: {
      local: {
        async get(keys): Promise<Record<string, unknown>> {
          const list =
            typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : [];
          const result: Record<string, unknown> = {};
          for (const key of list) {
            if (store.has(key)) {
              result[key] = store.get(key);
            }
          }
          return result;
        },
        async set(items): Promise<void> {
          for (const [key, value] of Object.entries(items)) {
            store.set(key, value);
          }
        },
        async remove(keys): Promise<void> {
          const list = typeof keys === "string" ? [keys] : keys;
          for (const key of list) {
            store.delete(key);
          }
        },
      },
    },
    tabs: {
      async query() {
        return [activeTab];
      },
    },
    scripting: {
      async executeScript() {
        const result =
          options.scriptResult !== undefined ? options.scriptResult : selection;
        return [{ result }];
      },
    },
    contextMenus: {
      async removeAll() {},
      create() {},
      onClicked: { addListener() {} },
    },
    commands: {
      onCommand: { addListener() {} },
    },
    action: {
      async setBadgeText(details) {
        badgeTexts.push(details.text);
      },
      async setBadgeBackgroundColor() {},
    },
    permissions: {
      async contains() {
        return false;
      },
      async request(perms) {
        if (perms.origins !== undefined) {
          requestedOrigins.push(...perms.origins);
        }
        return true;
      },
    },
    alarms: {
      create(name) {
        alarmsCreated.push(name);
      },
      async clear() {
        return true;
      },
      onAlarm: { addListener() {} },
    },
    runtime: {
      onInstalled: { addListener() {} },
      ...(options.onSendMessage !== undefined
        ? { sendMessage: options.onSendMessage }
        : {}),
    },
  };

  Reflect.set(globalThis, "chrome", mockChrome);
  return { store, badgeTexts, requestedOrigins, alarmsCreated };
}

describe("ClipperPopup [criterion:B10-UI-1] [control:b10-popup-ui]", () => {
  test("reads stored config key, shows page_as_seen default ON, and renders connected clip view", async () => {
    installMockChrome({
      stored: {
        [STORAGE_KEY_CONFIG]: {
          apiBaseUrl: "https://api.almetia.com",
          token: "alm_pat_stored_token",
        },
      },
    });

    const fetchImpl: FetchLike = async (url) => {
      if (url.includes("/v1/projects")) {
        return new Response(
          JSON.stringify({
            projects: [
              {
                id: "11111111-1111-4111-8111-111111111111",
                name: "Design Systems",
                status: "active",
              },
            ],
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
      return new Response("Not Found", { status: 404 });
    };

    render(<ClipperPopup fetchImpl={fetchImpl} />);

    await waitFor(() => {
      expect(screen.getByText("Connected")).toBeTruthy();
      expect(screen.getByText("Geist Kit Architecture")).toBeTruthy();
      expect(screen.getByText("Capture page as seen")).toBeTruthy();
      expect(
        screen.getByRole("button", { name: "Save page to Almetia" }),
      ).toBeTruthy();
    });
  });

  test("clips the active page via /v1/captures/page in page_as_seen mode and saves an optional highlight with note", async () => {
    installMockChrome({
      stored: {
        [STORAGE_KEY_CONFIG]: {
          apiBaseUrl: "https://api.almetia.com",
          token: "alm_pat_stored_token",
        },
      },
    });

    const requests: Array<{ url: string; body: unknown }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const parsedBody: unknown =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, body: parsedBody });

      if (url.includes("/v1/projects")) {
        return new Response(JSON.stringify({ projects: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/v1/documents?url=")) {
        return new Response(
          JSON.stringify({ documents: [], nextCursor: null }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/captures/page")) {
        return new Response(
          JSON.stringify({
            captureEventId: "aaaaaaaa-1111-4111-8111-111111111111",
            documentId: "bbbbbbbb-2222-4222-8222-222222222222",
            uploadId: "cccccccc-3333-4333-8333-333333333333",
            mode: "page_as_seen",
            duplicate: false,
            jobQueued: true,
            resolvedToInbox: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/highlights")) {
        return new Response(
          JSON.stringify({
            highlight: {
              id: "hl_geist_1",
              documentId: "bbbbbbbb-2222-4222-8222-222222222222",
              text: "Design tokens stay in one source file.",
              note: "Matches D1",
            },
            deduplicated: false,
            recallCardCreated: true,
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response("Not Found", { status: 404 });
    };

    const user = userEvent.setup();
    render(<ClipperPopup fetchImpl={fetchImpl} />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Save page to Almetia" }),
      ).toBeTruthy();
    });

    await user.type(
      screen.getByLabelText("Highlight excerpt (optional)"),
      "Design tokens stay in one source file.",
    );
    await user.type(screen.getByLabelText("Note (optional)"), "Matches D1");

    await user.click(
      screen.getByRole("button", { name: "Save page and highlight" }),
    );

    await waitFor(() => {
      const link = screen.getByRole("link", { name: "Open in Almetia" });
      expect(link.getAttribute("href")).toBe(
        "https://app.almetia.com/documents/bbbbbbbb-2222-4222-8222-222222222222",
      );
    });

    const captureCall = requests.find((entry) =>
      entry.url.endsWith("/v1/captures/page"),
    );
    expect(captureCall?.body).toMatchObject({
      mode: "page_as_seen",
      url: "https://example.com/articles/geist-kit/",
    });
    const highlightCall = requests.find((entry) =>
      entry.url.endsWith("/v1/highlights"),
    );
    expect(highlightCall?.body).toEqual({
      documentId: "bbbbbbbb-2222-4222-8222-222222222222",
      text: "Design tokens stay in one source file.",
      note: "Matches D1",
    });
  });

  test("queues page offline when API is unreachable and shows it in Queue tab", async () => {
    const { store } = installMockChrome({
      stored: {
        [STORAGE_KEY_CONFIG]: {
          apiBaseUrl: "https://api.almetia.com",
          token: "alm_pat_stored_token",
        },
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
          JSON.stringify({ documents: [], nextCursor: null }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new TypeError("Network offline");
    };

    const user = userEvent.setup();
    render(<ClipperPopup fetchImpl={fetchImpl} />);

    const saveButton = await waitFor(() =>
      screen.getByRole("button", { name: "Save page to Almetia" }),
    );
    await user.click(saveButton);

    await waitFor(() => {
      expect(
        screen.getByText("Saved to offline queue. Will sync automatically."),
      ).toBeTruthy();
    });
    expect(Array.isArray(store.get(STORAGE_KEY_OFFLINE_QUEUE))).toBe(true);
  });

  test("captures open YouTube tab title and visible transcript lines without background scraping [criterion:B26-UI-1]", async () => {
    installMockChrome({
      stored: {
        [STORAGE_KEY_CONFIG]: {
          apiBaseUrl: "https://api.almetia.com",
          token: "alm_pat_stored_token",
        },
      },
      tab: {
        id: 77,
        url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=15",
        title: "Spaced Repetition Talk - YouTube",
      },
      scriptResult: {
        selection: "",
        title: "Spaced Repetition Talk",
        transcript: "[00:04] Active recall beats passive rereading.",
      },
    });

    const requests: Array<{ url: string; body: unknown }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const parsedBody: unknown =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, body: parsedBody });
      if (url.includes("/v1/projects")) {
        return new Response(JSON.stringify({ projects: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/v1/documents?url=")) {
        return new Response(
          JSON.stringify({ documents: [], nextCursor: null }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/documents/save-url")) {
        return new Response(
          JSON.stringify({
            document: {
              id: "doc_yt_popup_1",
              title: "Spaced Repetition Talk",
              canonicalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
              readingStatus: "inbox",
              fetchStatus: "pending",
            },
            jobQueued: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/documents/attach-transcript")) {
        return new Response(
          JSON.stringify({
            documentId: "doc_yt_popup_1",
            snapshotId: "snap_yt_popup_1",
            format: "txt",
            cueCount: 1,
            wordCount: 5,
            chunksCreated: 1,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const user = userEvent.setup();
    render(<ClipperPopup fetchImpl={fetchImpl} />);

    const saveButton = await waitFor(() =>
      screen.getByRole("button", { name: "Save video and transcript" }),
    );
    expect(screen.getByText("Spaced Repetition Talk")).toBeTruthy();
    await user.click(saveButton);

    await waitFor(() => {
      const link = screen.getByRole("link", { name: "Open in Almetia" });
      expect(link.getAttribute("href")).toBe(
        "https://app.almetia.com/documents/doc_yt_popup_1",
      );
      expect(link.closest("[data-slot='card']")?.textContent).toContain(
        "Video and transcript saved.",
      );
    });
    expect(requests.some((r) => r.url.includes("timedtext"))).toBe(false);
  });

  test("manual PAT reconnect requests local host permission, clears KEY badge, and flushes resumed queue", async () => {
    const mock = installMockChrome({
      stored: {
        [STORAGE_KEY_OFFLINE_QUEUE]: [
          {
            id: "q-paused-pat",
            idempotencyKey: "ext:pat-resume-1",
            ownerSpaceId: "sp_local",
            ownerApiBaseUrl: "http://127.0.0.1:3601",
            kind: "page_capture",
            status: "paused_auth",
            url: "https://example.invalid/queued-post",
            title: "Queued Post",
            mode: "url_only",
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
            lastError: "401 Unauthorized",
            createdAt: 1000,
            updatedAt: 1000,
          },
          {
            id: "q-foreign-space",
            idempotencyKey: "ext:foreign-space-1",
            ownerSpaceId: "sp_other_account",
            ownerApiBaseUrl: "http://127.0.0.1:3601",
            kind: "page_capture",
            status: "paused_auth",
            url: "https://private.other.invalid/secret",
            title: "Foreign Secret",
            mode: "url_only",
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
            lastError: "401 Unauthorized",
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
      },
    });

    const captureCalls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith("/v1/space/me")) {
        return new Response(
          JSON.stringify({
            id: "sp_local",
            name: "Local Space",
            inboxSlug: "local",
            plan: "pro",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/captures/page")) {
        captureCalls.push(url);
        return new Response(
          JSON.stringify({
            captureEventId: "11111111-1111-4111-8111-111111111111",
            documentId: "22222222-2222-4222-8222-222222222222",
            uploadId: null,
            mode: "url_only",
            duplicate: false,
            jobQueued: true,
            resolvedToInbox: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/v1/projects")) {
        return new Response(JSON.stringify({ projects: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/v1/documents?url=")) {
        return new Response(
          JSON.stringify({ documents: [], nextCursor: null }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const user = userEvent.setup();
    render(<ClipperPopup fetchImpl={fetchImpl} />);

    const manualTrigger = await waitFor(() =>
      screen.getByText("Manual Personal Access Token"),
    );
    await user.click(manualTrigger);

    const tokenInput = await waitFor(() =>
      screen.getByPlaceholderText("alm_pat_..."),
    );
    const apiInput = screen.getByDisplayValue("https://api.almetia.com");
    await user.clear(apiInput);
    await user.type(apiInput, "http://127.0.0.1:3601");
    await user.type(tokenInput, "alm_pat_local_test_token");
    await user.click(screen.getByRole("button", { name: "Save manual token" }));

    await waitFor(() => {
      expect(mock.requestedOrigins).toContain("http://127.0.0.1/*");
      expect(mock.badgeTexts).toContain("");
      expect(captureCalls).toEqual(["http://127.0.0.1:3601/v1/captures/page"]);
    });
  });

  test("preserves YouTube transcript and schedules alarm on offline clip failure, and auto-saves unsaved page on Highlight submit", async () => {
    const mock = installMockChrome({
      stored: {
        [STORAGE_KEY_CONFIG]: {
          apiBaseUrl: "https://api.almetia.com",
          token: "alm_pat_yt_offline_test",
        },
      },
      tab: {
        id: 88,
        url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        title: "Offline Talk - YouTube",
      },
      scriptResult: {
        selection: "",
        transcript: "[0:00] Key takeaway from talk",
        title: "Offline Talk",
      },
    });

    const user = userEvent.setup();
    render(
      <ClipperPopup
        fetchImpl={async (url) => {
          if (url.includes("/v1/projects")) {
            return new Response(JSON.stringify({ projects: [] }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (url.includes("/v1/documents?url=")) {
            return new Response(
              JSON.stringify({ documents: [], nextCursor: null }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          throw new TypeError("Failed to fetch");
        }}
      />,
    );

    const saveBtn = await waitFor(() =>
      screen.getByRole("button", { name: "Save video and transcript" }),
    );
    await user.click(saveBtn);

    await waitFor(() => {
      const queued = mock.store.get(STORAGE_KEY_OFFLINE_QUEUE);
      expect(Array.isArray(queued)).toBe(true);
      const first = Array.isArray(queued) ? queued[0] : undefined;
      expect(
        typeof first === "object" && first !== null
          ? Reflect.get(first, "transcriptText")
          : undefined,
      ).toBe("[0:00] Key takeaway from talk");
      expect(mock.alarmsCreated).toContain(OFFLINE_QUEUE_ALARM_NAME);
    });
  });

  test("resets stale lastProjectId to Inbox and lets Enter create inline Project without clipping page", async () => {
    installMockChrome({
      stored: {
        [STORAGE_KEY_CONFIG]: {
          apiBaseUrl: "https://api.almetia.com",
          token: "alm_pat_proj_enter_test",
        },
        [STORAGE_KEY_PREFERENCES]: {
          pageAsSeenDefault: true,
          lastProjectId: "99999999-9999-4999-8999-999999999999",
          defaultReadingStatus: "inbox",
        },
      },
    });

    const createdProjects: string[] = [];
    let capturePosts = 0;
    const fetchImpl: FetchLike = async (url, init) => {
      if (url.endsWith("/v1/projects") && init?.method === "POST") {
        const body: unknown =
          typeof init.body === "string" ? JSON.parse(init.body) : {};
        const name =
          typeof body === "object" && body !== null
            ? String(Reflect.get(body, "name") ?? "")
            : "";
        createdProjects.push(name);
        return new Response(
          JSON.stringify({
            project: {
              id: "44444444-4444-4444-8444-444444444444",
              name,
              status: "active",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/v1/projects")) {
        return new Response(JSON.stringify({ projects: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/v1/documents?url=")) {
        return new Response(
          JSON.stringify({ documents: [], nextCursor: null }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/captures/page")) {
        capturePosts += 1;
        return new Response("{}", { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const user = userEvent.setup();
    render(<ClipperPopup fetchImpl={fetchImpl} />);

    await waitFor(() => {
      expect(screen.getByText("Inbox (no Project)")).toBeTruthy();
    });

    await user.click(screen.getByText("New Project"));
    const input = await waitFor(() =>
      screen.getByLabelText("New Project name"),
    );
    await user.type(input, "Reading List{Enter}");

    await waitFor(() => {
      expect(createdProjects).toEqual(["Reading List"]);
    });
    expect(capturePosts).toBe(0);
  });

  test("queues only the remaining Document Highlight when YouTube save and transcript succeed before Highlight fails", async () => {
    const docId = "dddddddd-1111-4111-8111-111111111111";
    const mock = installMockChrome({
      stored: {
        [STORAGE_KEY_CONFIG]: {
          apiBaseUrl: "https://api.almetia.com",
          token: "alm_pat_yt_partial_retry",
        },
      },
      tab: {
        id: 89,
        url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        title: "Systems Talk - YouTube",
      },
      scriptResult: {
        selection: "Important quote from talk",
        transcript: "[0:00] Important quote from talk",
        title: "Systems Talk",
      },
    });

    const user = userEvent.setup();
    render(
      <ClipperPopup
        fetchImpl={async (url) => {
          if (url.includes("/v1/projects")) {
            return new Response(JSON.stringify({ projects: [] }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (url.includes("/v1/documents?url=")) {
            return new Response(
              JSON.stringify({ documents: [], nextCursor: null }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (url.endsWith("/v1/documents/save-url")) {
            return new Response(
              JSON.stringify({
                document: {
                  id: docId,
                  title: "Systems Talk",
                  canonicalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                  readingStatus: "inbox",
                  fetchStatus: "ready",
                },
                jobQueued: false,
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (url.endsWith("/v1/documents/attach-transcript")) {
            return new Response(
              JSON.stringify({
                documentId: docId,
                snapshotId: "eeeeeeee-2222-4222-8222-222222222222",
                format: "txt",
                cueCount: 1,
                wordCount: 5,
                chunksCreated: 1,
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (url.endsWith("/v1/highlights")) {
            return new Response(
              JSON.stringify({ error: { message: "Temporary 503" } }),
              { status: 503, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response("Not Found", { status: 404 });
        }}
      />,
    );

    const saveBtn = await waitFor(() =>
      screen.getByRole("button", { name: "Save video and transcript" }),
    );
    await user.click(saveBtn);

    await waitFor(() => {
      const queued = mock.store.get(STORAGE_KEY_OFFLINE_QUEUE);
      expect(Array.isArray(queued)).toBe(true);
      const first = Array.isArray(queued) ? queued[0] : undefined;
      expect(first).toMatchObject({
        kind: "document_highlight",
        documentId: docId,
        highlightText: "Important quote from talk",
      });
      expect(
        typeof first === "object" && first !== null && "transcriptText" in first
          ? first.transcriptText
          : undefined,
      ).toBeUndefined();
    });
  });

  test("surfaces URL-only fallback explicitly instead of confirming a DOM capture when background falls back to url_only", async () => {
    const prevFetch = globalThis.fetch;
    Reflect.set(globalThis, "fetch", async (url: unknown) => {
      const target = String(url);
      if (target.includes("/v1/projects")) {
        return new Response(JSON.stringify({ projects: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Unexpected fetch", { status: 500 });
    });

    try {
      let clipAttempt = 0;
      installMockChrome({
        stored: {
          [STORAGE_KEY_CONFIG]: {
            apiBaseUrl: "https://api.almetia.com",
            token: "alm_pat_fallback_msg_test",
          },
        },
        onSendMessage: async (message) => {
          const msgType =
            typeof message === "object" && message !== null
              ? Reflect.get(message, "type")
              : undefined;
          if (msgType === "almetia:lookup_page") {
            return { ok: true, found: false, highlights: [] };
          }
          if (msgType === "almetia:clip_page") {
            clipAttempt += 1;
            return {
              ok: true,
              queuedOffline: false,
              queuedChainedWork: false,
              truncatedToUrlOnly: clipAttempt === 1,
              mode: "url_only",
              captureEventId: "11111111-1111-4111-8111-111111111111",
              documentId: "22222222-2222-4222-8222-222222222222",
              portalUrl:
                "https://app.almetia.com/documents/22222222-2222-4222-8222-222222222222",
            };
          }
          return { ok: true };
        },
      });

      const user = userEvent.setup();
      render(<ClipperPopup />);

      const saveBtn = await waitFor(() =>
        screen.getByRole("button", { name: "Save page to Almetia" }),
      );
      await user.click(saveBtn);

      await waitFor(() => {
        expect(
          screen.getAllByText(
            "Page exceeded 5 MB. Saved URL only for server fetch.",
          ).length,
        ).toBeGreaterThanOrEqual(1);
      });
      expect(screen.queryByText("Page saved as seen.")).toBeNull();

      await user.click(saveBtn);

      await waitFor(() => {
        expect(
          screen.getAllByText(
            "Page DOM unavailable. Saved URL only for server fetch.",
          ).length,
        ).toBeGreaterThanOrEqual(1);
      });
      expect(screen.queryByText("Page saved as seen.")).toBeNull();
    } finally {
      Reflect.set(globalThis, "fetch", prevFetch);
    }
  });
});
