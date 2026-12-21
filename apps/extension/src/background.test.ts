import { readQueueReceipts } from "./lib/queue-receipts";
import { describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import {
  captureTabDomAndMediaViaScripting,
  createBackgroundController,
} from "./background-controller";
import type { ExtensionConfig, FetchLike } from "./lib/clipper";
import {
  createMemoryPayloadStore,
  OFFLINE_QUEUE_ALARM_NAME,
  readOfflineQueue,
} from "./lib/offline-queue";

function createFakeBackgroundEnv(initialConfig?: ExtensionConfig) {
  const storageMap = new Map<string, unknown>();
  if (initialConfig !== undefined) {
    storageMap.set("almetia_clipper_config_v1", initialConfig);
  }
  const storage: WebExtStorageArea = {
    async get(keys) {
      const out: Record<string, unknown> = {};
      if (typeof keys === "string") {
        if (storageMap.has(keys)) out[keys] = storageMap.get(keys);
      } else if (Array.isArray(keys)) {
        for (const k of keys) {
          if (storageMap.has(k)) out[k] = storageMap.get(k);
        }
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) storageMap.set(k, v);
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) storageMap.delete(k);
    },
  };

  const alarmsCreated: string[] = [];
  const alarmsCleared: string[] = [];
  const badgeTexts: string[] = [];
  const menusCreated: string[] = [];
  const injectedFiles: string[] = [];
  const tabMessages: unknown[] = [];
  let sidepanelOpened = false;

  const api: WebExtApi = {
    storage: { local: storage },
    tabs: {
      query: async () => [
        {
          id: 7,
          windowId: 3,
          url: "https://example.invalid/post/",
          title: "Post",
        },
      ],
      sendMessage: async (_tabId, message) => {
        tabMessages.push(message);
        return { ok: true };
      },
    },
    scripting: {
      executeScript: async (injection) => {
        if ("files" in injection) {
          injectedFiles.push(...injection.files);
          return [];
        }
        return [];
      },
    },
    contextMenus: {
      removeAll: async () => {},
      create: (props) => {
        menusCreated.push(props.id);
      },
      onClicked: { addListener: () => {} },
    },
    commands: { onCommand: { addListener: () => {} } },
    action: {
      setBadgeText: async (d) => {
        badgeTexts.push(d.text);
      },
      setBadgeBackgroundColor: async () => {},
    },
    alarms: {
      create: async (name) => {
        alarmsCreated.push(name);
      },
      clear: async (name) => {
        if (name !== undefined) alarmsCleared.push(name);
        return true;
      },
      onAlarm: { addListener: () => {} },
    },
    sidePanel: {
      open: async () => {
        sidepanelOpened = true;
      },
    },
    identity: {
      getRedirectURL: (path?: string) =>
        `https://ext-test.chromiumapp.org/${path ?? ""}`,
      launchWebAuthFlow: async ({ url }) => {
        const parsed = new URL(url);
        const state = parsed.searchParams.get("state") ?? "";
        const redirectUri =
          parsed.searchParams.get("redirect_uri") ??
          "https://ext-test.chromiumapp.org/almetia";
        return `${redirectUri}?code=alm_ext_503reconnect00000000000000000000&state=${encodeURIComponent(state)}`;
      },
    },
    runtime: {
      onInstalled: { addListener: () => {} },
      onMessage: { addListener: () => {} },
    },
  };

  return {
    api,
    storage,
    alarmsCreated,
    alarmsCleared,
    badgeTexts,
    menusCreated,
    injectedFiles,
    tabMessages,
    getSidepanelOpened: () => sidepanelOpened,
  };
}

const VALID_CONFIG: ExtensionConfig = {
  spaceId: "29c41eff-c271-4b00-9bf2-51072f2183b7",
  apiBaseUrl: "https://api.almetia.com",
  token: "alm_pat_bg_test_token",
  expiresAt: "2027-06-01T00:00:00.000Z",
  authStatus: "valid",
};

describe("MV3 background controller [criterion:B10-QUEUE-1] [criterion:B10-HIGHLIGHT-1] [control:b10-background-controller]", () => {
  test("queues page_as_seen offline on network failure, schedules alarms, and flushes cleanly on alarm wake", async () => {
    const env = createFakeBackgroundEnv(VALID_CONFIG);
    const payloadStore = createMemoryPayloadStore();
    let online = false;
    let captureAttempts = 0;

    const fakeFetch: FetchLike = async (url) => {
      if (!online) {
        throw new TypeError("Failed to fetch");
      }
      if (url.endsWith("/v1/captures/page")) {
        captureAttempts += 1;
        return new Response(
          JSON.stringify({
            captureEventId: "11111111-1111-4111-8111-111111111111",
            documentId: "22222222-2222-4222-8222-222222222222",
            uploadId: "33333333-3333-4333-8333-333333333333",
            mode: "page_as_seen",
            duplicate: false,
            jobQueued: true,
            resolvedToInbox: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected ${url}`);
    };

    let now = 1_700_000_000_000;
    const controller = createBackgroundController({
      api: env.api,
      payloadStore,
      fetchImpl: fakeFetch,
      nowMs: () => now,
      captureTabDomAndMedia: async () => ({
        snapshot: {
          mode: "page_as_seen",
          html: "<article><p>Offline page body</p></article>",
          htmlByteSize: 44,
          candidateImageUrls: [],
          truncatedToUrlOnly: false,
        },
        fetchedImages: [],
      }),
    });

    await controller.registerContextMenus();
    expect(env.menusCreated).toEqual([
      "almetia-save-page",
      "almetia-save-highlight",
      "almetia-save-standalone",
      "almetia-open-sidepanel",
    ]);

    const offlineRes = await controller.handleMessage({
      type: "almetia:clip_page",
      tabId: 7,
      url: "https://example.invalid/post/",
      title: "Offline Post",
      mode: "page_as_seen",
    });
    expect(offlineRes?.ok).toBe(true);
    expect(offlineRes?.queuedOffline).toBe(true);
    expect(env.badgeTexts).toContain("QUE");
    expect(env.alarmsCreated).toContain(OFFLINE_QUEUE_ALARM_NAME);
    expect((await readOfflineQueue(env.storage)).length).toBe(1);

    online = true;
    now += 60_000;
    await controller.handleAlarm({ name: OFFLINE_QUEUE_ALARM_NAME });
    expect(captureAttempts).toBe(1);
    expect((await readOfflineQueue(env.storage)).length).toBe(0);
    expect(env.alarmsCleared).toContain(OFFLINE_QUEUE_ALARM_NAME);
  });

  test("auto-saves unsaved page with chained Highlight, looks up saved page with content script injection, and opens sidepanel", async () => {
    const env = createFakeBackgroundEnv(VALID_CONFIG);
    const payloadStore = createMemoryPayloadStore();
    const docId = "44444444-4444-4444-8444-444444444444";

    const fakeFetch: FetchLike = async (url) => {
      if (url.includes("/v1/documents?url=")) {
        return new Response(
          JSON.stringify({
            documents: [
              {
                id: docId,
                title: "Post",
                canonicalUrl: "https://example.invalid/post",
                readingStatus: "inbox",
                fetchStatus: "ready",
              },
            ],
            nextCursor: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/v1/documents/detail")) {
        return new Response(
          JSON.stringify({
            document: {
              id: docId,
              title: "Post",
              canonicalUrl: "https://example.invalid/post",
              readingStatus: "inbox",
              fetchStatus: "ready",
            },
            highlights: [
              {
                id: "hl-99",
                text: "Key passage",
                note: null,
                color: "amber",
                createdAt: "2026-12-08T20:00:00.000Z",
              },
            ],
            assignedProjects: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/highlights")) {
        return new Response(
          JSON.stringify({
            highlight: {
              id: "hl-new",
              documentId: docId,
              text: "Fresh quote",
              note: null,
            },
            deduplicated: false,
            recallCardCreated: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected ${url}`);
    };

    const controller = createBackgroundController({
      api: env.api,
      payloadStore,
      fetchImpl: fakeFetch,
    });

    const hlRes = await controller.handleMessage({
      type: "almetia:create_highlight",
      tabId: 7,
      url: "https://example.invalid/post/",
      text: "Fresh quote",
    });
    expect(hlRes).toMatchObject({
      ok: true,
      documentId: docId,
      highlightId: "hl-new",
    });

    const lookup = await controller.handleMessage({
      type: "almetia:lookup_page",
      tabId: 7,
      url: "https://example.invalid/post/",
      injectHighlights: true,
    });
    expect(lookup?.ok).toBe(true);
    expect(env.injectedFiles).toEqual(["content-highlights.js"]);
    expect(env.tabMessages).toEqual([
      {
        type: "almetia:render_highlights",
        highlights: [
          { id: "hl-99", text: "Key passage", note: null, color: "amber" },
        ],
      },
    ]);

    await controller.handleCommand("open-sidepanel", { id: 7, windowId: 3 });
    expect(env.getSidepanelOpened()).toBe(true);
  });

  test("derives portalUrl from resolved capture detail documentId and preserves captureEventId on post-submit highlight failure", async () => {
    const captureId = "11111111-1111-4111-8111-111111111111";
    const docId = "22222222-2222-4222-8222-222222222222";
    const env = createFakeBackgroundEnv({
      apiBaseUrl: "https://api.almetia.com",
      portalBaseUrl: "https://app.almetia.com",
      token: "alm_pat_bg_f13",
      spaceId: VALID_CONFIG.spaceId,
    });
    const payloadStore = createMemoryPayloadStore();

    let failHighlight = false;
    const fakeFetch: FetchLike = async (url) => {
      if (url.endsWith("/v1/captures/page")) {
        return new Response(
          JSON.stringify({
            captureEventId: captureId,
            documentId: null,
            uploadId: "33333333-3333-4333-8333-333333333333",
            mode: "page_as_seen",
            duplicate: false,
            jobQueued: true,
            resolvedToInbox: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/v1/captures/detail")) {
        return new Response(
          JSON.stringify({
            capture: {
              spaceId: VALID_CONFIG.spaceId,
              id: captureId,
              provider: "web_clip",
              state: "completed",
              resultDocumentId: docId,
              errorCode: null,
              errorMessage: null,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/highlights")) {
        if (failHighlight) {
          throw new TypeError("Failed to fetch");
        }
        return new Response(
          JSON.stringify({
            highlight: {
              id: "hl-resolved",
              documentId: docId,
              text: "Quote",
              note: null,
            },
            deduplicated: false,
            recallCardCreated: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected ${url}`);
    };

    const controller = createBackgroundController({
      api: env.api,
      payloadStore,
      fetchImpl: fakeFetch,
      captureTabDomAndMedia: async () => ({
        snapshot: {
          mode: "page_as_seen",
          html: "<article><p>Body</p></article>",
          htmlByteSize: 33,
          candidateImageUrls: [],
          truncatedToUrlOnly: false,
        },
        fetchedImages: [],
      }),
    });

    const okRes = await controller.handleMessage({
      type: "almetia:clip_page",
      tabId: 7,
      url: "https://example.invalid/resolved/",
      mode: "page_as_seen",
      selectionText: "Quote",
    });
    expect(okRes).toMatchObject({
      ok: true,
      documentId: docId,
      portalUrl: `https://app.almetia.com/documents/${docId}`,
    });

    failHighlight = true;
    await controller.handleMessage({
      type: "almetia:clip_page",
      tabId: 7,
      url: "https://example.invalid/resolved/",
      mode: "page_as_seen",
      selectionText: "Quote 2",
    });
    const queue = await readOfflineQueue(env.api.storage.local);
    expect(queue.length).toBe(1);
    expect(queue[0]?.captureEventId).toBe(captureId);
    expect(queue[0]?.status).toBe("polling");
    expect(queue[0]?.payloadBlobKey).toBeNull();
  });

  test("never flushes Space A queued captures into Space B after account switch", async () => {
    const env = createFakeBackgroundEnv({
      apiBaseUrl: "https://api.almetia.com",
      token: "alm_pat_space_a",
      spaceId: "29c41eff-c271-4b00-9bf2-51072f2183b7",
      spaceName: "Space A",
    });
    const payloadStore = createMemoryPayloadStore();

    let captureAuthHeaders: string[] = [];
    const controllerA = createBackgroundController({
      api: env.api,
      payloadStore,
      fetchImpl: async () => {
        throw new TypeError("Failed to fetch");
      },
      captureTabDomAndMedia: async () => ({
        snapshot: {
          mode: "page_as_seen",
          html: "<article><p>Private to Space A</p></article>",
          htmlByteSize: 43,
          candidateImageUrls: [],
          truncatedToUrlOnly: false,
        },
        fetchedImages: [],
      }),
    });

    await controllerA.handleMessage({
      type: "almetia:clip_page",
      tabId: 7,
      url: "https://private-a.example.invalid/doc",
      mode: "page_as_seen",
    });
    const queuedByA = await readOfflineQueue(env.api.storage.local);
    expect(queuedByA.length).toBe(1);

    await env.api.storage.local.set({
      almetia_clipper_config_v1: {
        apiBaseUrl: "https://api.almetia.com",
        token: "alm_pat_space_b",
        spaceName: "Space B",
        spaceId: "22222222-2222-4222-8222-222222222222",
      },
    });

    const controllerB = createBackgroundController({
      api: env.api,
      payloadStore,
      fetchImpl: async (url, init) => {
        const headers = new Headers(init?.headers);
        if (url.endsWith("/v1/captures/page")) {
          captureAuthHeaders.push(headers.get("Authorization") ?? "");
          return new Response(
            JSON.stringify({
              captureEventId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              documentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
              uploadId: null,
              mode: "page_as_seen",
              duplicate: false,
              jobQueued: true,
              resolvedToInbox: true,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error(`Unexpected ${url}`);
      },
    });

    await controllerB.handleFlushQueue(true);
    expect(captureAuthHeaders).toEqual([]);
  });

  test("preserves Space A offline queue across PKCE reconnect 503 on /v1/space/me and flushes once Space resolves", async () => {
    const spaceAId = "11111111-1111-4111-8111-111111111111";
    const env = createFakeBackgroundEnv({
      apiBaseUrl: "https://api.almetia.com",
      portalBaseUrl: "https://app.almetia.com",
      token: "alm_pat_space_a_expired",
      spaceId: spaceAId,
      spaceName: "Space A",
    });
    const payloadStore = createMemoryPayloadStore();

    let phase: "offline" | "expired" | "space_503" | "space_ok" = "offline";
    const captureAuthHeaders: string[] = [];

    const controller = createBackgroundController({
      api: env.api,
      payloadStore,
      fetchImpl: async (url, init) => {
        const headers = new Headers(init?.headers);
        if (url.endsWith("/v1/extension/token")) {
          return new Response(
            JSON.stringify({
              token: "alm_pat_space_a_fresh",
              tokenId: "aaaaaaaa-1111-4111-8111-111111111111",
              expiresAt: "2027-06-01T00:00:00.000Z",
              scopes: [
                "capture:write",
                "documents:read",
                "documents:write",
                "highlights:read",
                "highlights:write",
                "projects:read",
                "projects:write",
                "space:read",
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/v1/space/me")) {
          if (phase === "space_503") {
            return new Response(
              JSON.stringify({ error: { message: "Service unavailable" } }),
              { status: 503, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              id: spaceAId,
              name: "Space A",
              inboxSlug: "abcdefghjk",
              plan: "pro",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/v1/projects")) {
          return new Response(JSON.stringify({ projects: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/v1/captures/page")) {
          if (phase === "offline") {
            throw new TypeError("Failed to fetch");
          }
          if (phase === "expired") {
            return new Response(
              JSON.stringify({ error: { message: "Invalid token" } }),
              { status: 401, headers: { "content-type": "application/json" } },
            );
          }
          captureAuthHeaders.push(headers.get("Authorization") ?? "");
          return new Response(
            JSON.stringify({
              captureEventId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
              documentId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
              uploadId: null,
              mode: "page_as_seen",
              duplicate: false,
              jobQueued: true,
              resolvedToInbox: true,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error(`Unexpected ${url}`);
      },
      captureTabDomAndMedia: async () => ({
        snapshot: {
          mode: "page_as_seen",
          html: "<article><p>Offline capture for Space A</p></article>",
          htmlByteSize: 52,
          candidateImageUrls: [],
          truncatedToUrlOnly: false,
        },
        fetchedImages: [],
      }),
    });

    await controller.handleMessage({
      type: "almetia:clip_page",
      tabId: 7,
      url: "https://space-a.example.invalid/article",
      mode: "page_as_seen",
    });
    const queued = await readOfflineQueue(env.api.storage.local);
    expect(queued).toHaveLength(1);
    const blobKey = queued[0]?.payloadBlobKey ?? null;
    expect(blobKey).not.toBeNull();

    phase = "expired";
    await controller.handleFlushQueue(true);
    expect((await readOfflineQueue(env.api.storage.local))[0]?.status).toBe(
      "paused_auth",
    );

    phase = "space_503";
    env.alarmsCreated.length = 0;
    const authRes = await controller.handleMessage({
      type: "almetia:authenticate",
      apiBaseUrl: "https://api.almetia.com",
      portalBaseUrl: "https://app.almetia.com",
      browser: "chrome",
    });
    expect(authRes).toMatchObject({ ok: true });

    const queueAfter503 = await readOfflineQueue(env.api.storage.local);
    expect(queueAfter503).toHaveLength(1);
    expect(queueAfter503[0]?.status).toBe("paused_auth");
    expect(
      blobKey !== null ? await payloadStore.get(blobKey) : null,
    ).not.toBeNull();
    expect(captureAuthHeaders).toEqual([]);
    expect(env.alarmsCreated).toContain(OFFLINE_QUEUE_ALARM_NAME);

    phase = "space_ok";
    const recovered = await controller.handleFlushQueue(false);
    expect(recovered.completed).toBe(1);
    expect(recovered.remaining).toBe(0);
    expect(captureAuthHeaders).toEqual(["Bearer alm_pat_space_a_fresh"]);
  });

  test("aborts stalled image headers and bodies within the DOM capture deadline and still returns captured HTML", async () => {
    const dom = new JSDOM(
      `<!doctype html><html><body><article><p>Article text</p><img src="https://slow.example.invalid/hung-headers.png" /><img src="https://slow.example.invalid/hung-body.png" /><img src="https://fast.example.invalid/ok.png" /></article></body></html>`,
      { url: "https://example.invalid/article" },
    );
    const prevDocument = Reflect.get(globalThis, "document");
    const prevElement = Reflect.get(globalThis, "Element");
    const prevFetch = globalThis.fetch;
    let abortedSignals = 0;
    const okBytes = new Uint8Array([137, 80, 78, 71]);

    Reflect.set(globalThis, "document", dom.window.document);
    Reflect.set(globalThis, "Element", dom.window.Element);
    Reflect.set(globalThis, "fetch", (url: unknown, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/ok.png")) {
        return Promise.resolve(new Response(okBytes, { status: 200 }));
      }
      if (target.endsWith("/hung-body.png")) {
        if (init?.signal !== undefined && init.signal !== null) {
          init.signal.addEventListener("abort", () => {
            abortedSignals += 1;
          });
        }
        return Promise.resolve({
          ok: true,
          arrayBuffer: () => new Promise<ArrayBuffer>(() => {}),
        });
      }
      return new Promise<Response>((_resolve, reject) => {
        if (init?.signal !== undefined && init.signal !== null) {
          init.signal.addEventListener("abort", () => {
            abortedSignals += 1;
            reject(new Error("Aborted"));
          });
        }
      });
    });

    try {
      const env = createFakeBackgroundEnv();
      const apiWithEval: WebExtApi = {
        ...env.api,
        scripting: {
          async executeScript(injection) {
            if ("func" in injection && injection.args !== undefined) {
              const res = await injection.func(...injection.args);
              return [{ result: res }];
            }
            return [];
          },
        },
      };

      const outcome = await Promise.race([
        captureTabDomAndMediaViaScripting(
          apiWithEval,
          7,
          "https://example.invalid/article",
          { imageFetchTimeoutMs: 40, imageCaptureBudgetMs: 120 },
        ),
        new Promise<"timed_out">((resolve) =>
          setTimeout(() => resolve("timed_out"), 250),
        ),
      ]);

      expect(abortedSignals).toBe(2);
      expect(outcome).not.toBe("timed_out");
      if (outcome !== "timed_out") {
        expect(outcome).not.toBeNull();
        expect(outcome?.snapshot.html).toContain("Article text");
        expect(outcome?.snapshot.candidateImageUrls).toEqual([
          "https://slow.example.invalid/hung-headers.png",
          "https://slow.example.invalid/hung-body.png",
          "https://fast.example.invalid/ok.png",
        ]);
        expect(outcome?.fetchedImages).toEqual([
          {
            sourceUrl: "https://fast.example.invalid/ok.png",
            bytes: okBytes,
          },
        ]);
      }
    } finally {
      Reflect.set(globalThis, "document", prevDocument);
      Reflect.set(globalThis, "Element", prevElement);
      Reflect.set(globalThis, "fetch", prevFetch);
    }
  });

  test("falls back to url_only for Page A when the tab navigates to same-origin Page B before DOM capture runs", async () => {
    const domPageB = new JSDOM(
      `<!doctype html><html><body><article><p>Page B private content</p><img src="/secret.png" /></article></body></html>`,
      { url: "https://example.invalid/page-b" },
    );
    const domPageAHash = new JSDOM(
      `<!doctype html><html><body><article><p>Page A content</p></article></body></html>`,
      { url: "https://example.invalid/page-a#section-2" },
    );
    const prevDocument = Reflect.get(globalThis, "document");
    const prevElement = Reflect.get(globalThis, "Element");
    const prevFetch = globalThis.fetch;
    let imageFetchAttempts = 0;

    Reflect.set(globalThis, "document", domPageB.window.document);
    Reflect.set(globalThis, "Element", domPageB.window.Element);
    Reflect.set(globalThis, "fetch", () => {
      imageFetchAttempts += 1;
      return Promise.reject(new Error("Should not fetch Page B images"));
    });

    try {
      const env = createFakeBackgroundEnv({
        apiBaseUrl: "https://api.almetia.com",
        portalBaseUrl: "https://app.almetia.com",
        token: "alm_pat_nav_check",
        spaceId: "29c41eff-c271-4b00-9bf2-51072f2183b7",
      });
      const apiWithEval: WebExtApi = {
        ...env.api,
        scripting: {
          async executeScript(injection) {
            if ("func" in injection && injection.args !== undefined) {
              const res = await injection.func(...injection.args);
              return [{ result: res }];
            }
            return [];
          },
        },
      };

      const capturedBodies: Record<string, unknown>[] = [];
      const fakeFetch: FetchLike = async (url, init) => {
        if (url.endsWith("/v1/captures/page")) {
          const parsed: unknown = JSON.parse(String(init?.body ?? "{}"));
          if (typeof parsed === "object" && parsed !== null) {
            capturedBodies.push(Object.fromEntries(Object.entries(parsed)));
          }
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
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error(`Unexpected ${url}`);
      };

      const controller = createBackgroundController({
        api: apiWithEval,
        payloadStore: createMemoryPayloadStore(),
        fetchImpl: fakeFetch,
      });

      const res = await controller.handleMessage({
        type: "almetia:clip_page",
        tabId: 7,
        url: "https://example.invalid/page-a",
        title: "Page A",
        mode: "page_as_seen",
      });

      expect(res).toMatchObject({ ok: true, mode: "url_only" });
      expect(capturedBodies).toHaveLength(1);
      expect(capturedBodies[0]).toMatchObject({
        url: "https://example.invalid/page-a",
        title: "Page A",
        mode: "url_only",
      });
      expect(capturedBodies[0]?.html).toBeUndefined();
      expect(imageFetchAttempts).toBe(0);

      Reflect.set(globalThis, "document", domPageAHash.window.document);
      Reflect.set(globalThis, "Element", domPageAHash.window.Element);

      const sameDoc = await captureTabDomAndMediaViaScripting(
        apiWithEval,
        7,
        "https://example.invalid/page-a",
      );
      expect(sameDoc).not.toBeNull();
      expect(sameDoc?.snapshot.html).toContain("Page A content");
    } finally {
      Reflect.set(globalThis, "document", prevDocument);
      Reflect.set(globalThis, "Element", prevElement);
      Reflect.set(globalThis, "fetch", prevFetch);
    }
  });
});

const projectId = "afc18ecc-5713-414b-b43c-374ed23306ee";
const eventId = "75691876-1111-4111-8111-111111111111";
const documentId = "ac712234-1111-4111-8111-111111111111";
const highlightId = "aa881199-1111-4111-8111-111111111111";
const page = {
  type: "almetia:clip_page",
  url: "https://example.invalid/passage",
  mode: "url_only",
  idempotencyKey: "ext:reader-choice",
  projectId,
};
const pending = {
  mode: "url_only",
  documentId: null,
  uploadId: null,
  captureEventId: eventId,
  duplicate: false,
  resolvedToInbox: false,
  jobQueued: true,
};

test("retry after a lost worker reply finds the original page and passage across restarts [control:capture-page-replay]", async () => {
  for (const stage of ["offline", "processing", "completed"]) {
    const env = createFakeBackgroundEnv(VALID_CONFIG);
    const payloadStore = createMemoryPayloadStore();
    let captures = 0;
    let passages = 0;
    let online = stage !== "offline";
    let ready = stage === "completed";
    const bodies: string[] = [];
    const request = {
      ...page,
      tabId: 7,
      mode: "page_as_seen",
      selectionText: "First line",
    };
    const worker = () =>
      createBackgroundController({
        api: env.api,
        payloadStore,
        captureTabDomAndMedia: async () => {
          captures++;
          const html = captures === 1 ? "<p>First line</p>" : "<p>New page</p>";
          return {
            snapshot: {
              mode: "page_as_seen",
              html,
              htmlByteSize: html.length,
              candidateImageUrls: ["https://example.invalid/image-" + captures],
              truncatedToUrlOnly: false,
            },
            fetchedImages: [],
          };
        },
        fetchImpl: async (url, init) => {
          if (url.endsWith("/captures/page")) {
            const body = String(init?.body);
            bodies.push(body);
            if (!online) throw new TypeError("Offline");
            if (body !== bodies[0])
              return Response.json(
                { error: { message: "Changed page" } },
                { status: 409 },
              );
            return Response.json({
              ...pending,
              mode: "page_as_seen",
              documentId: ready ? documentId : null,
            });
          }
          if (url.includes("/captures/detail"))
            return Response.json({
              capture: {
                spaceId: VALID_CONFIG.spaceId,
                id: eventId,
                state: ready ? "completed" : "processing",
                resultDocumentId: ready ? documentId : null,
              },
            });
          if (url.endsWith("/highlights")) {
            passages++;
            return Response.json({
              highlight: {
                id: highlightId,
                documentId,
                text: request.selectionText,
                note: null,
              },
              deduplicated: false,
              recallCardCreated: false,
            });
          }
          throw Error("Unexpected request");
        },
      });
    const current = worker();
    const [original, overlapping] = await Promise.all([
      current.handleMessage(request),
      current.handleMessage(request),
    ]);
    expect(original?.ok).toBe(true);
    expect(overlapping).toEqual(original);
    online = true;
    const repeated = await worker().handleMessage(request);
    expect(captures).toBe(1);
    expect(bodies).toHaveLength(1);
    if (!ready) {
      expect(repeated).toMatchObject({
        ok: true,
        queueEntryId: original?.queueEntryId,
        queuedOffline: stage === "offline",
      });
      expect(await readOfflineQueue(env.storage)).toHaveLength(1);
      ready = true;
      await worker().handleFlushQueue(true);
    }
    expect(await worker().handleMessage(request)).toMatchObject({
      ok: true,
      captureEventId: eventId,
      documentId,
      highlightId,
    });
    expect(captures).toBe(1);
    expect(bodies).toHaveLength(stage === "offline" ? 2 : 1);
    expect(new Set(bodies).size).toBe(1);
    expect(passages).toBe(1);
    expect(await readOfflineQueue(env.storage)).toEqual([]);
  }
});

test("retains a pending page even without a Highlight and reports the real destination [control:capture-background]", async () => {
  const env = createFakeBackgroundEnv(VALID_CONFIG);
  const controller = createBackgroundController({
    api: env.api,
    payloadStore: createMemoryPayloadStore(),
    fetchImpl: async () => Response.json(pending),
  });
  const result = await controller.handleMessage(page);
  const [queued] = await readOfflineQueue(env.storage);
  expect(queued).toMatchObject({
    status: "polling",
    projectId,
    captureEventId: eventId,
    idempotencyKey: page.idempotencyKey,
  });
  expect(result).toMatchObject({
    ok: true,
    queuedOffline: false,
    queueEntryId: queued?.id,
    captureEventId: eventId,
    duplicate: false,
    resolvedToInbox: false,
    documentId: null,
  });
  expect(env.badgeTexts).toEqual(["..."]);
  expect(env.alarmsCreated).toContain(OFFLINE_QUEUE_ALARM_NAME);
});

test("returns duplicate, fallback and Highlight capture IDs without replacing the page event [control:capture-background-ids]", async () => {
  const env = createFakeBackgroundEnv(VALID_CONFIG);
  const highlightEventId = "ab439551-1111-4111-8111-111111111111";
  const controller = createBackgroundController({
    api: env.api,
    payloadStore: createMemoryPayloadStore(),
    fetchImpl: async (url) =>
      url.endsWith("/captures/page")
        ? Response.json({
            ...pending,
            documentId,
            duplicate: true,
            resolvedToInbox: true,
            jobQueued: false,
          })
        : Response.json({
            highlight: {
              id: highlightId,
              documentId,
              text: "One line",
              note: null,
            },
            captureEventId: highlightEventId,
            deduplicated: true,
            recallCardCreated: false,
          }),
  });
  expect(
    await controller.handleMessage({ ...page, selectionText: "One line" }),
  ).toMatchObject({
    ok: true,
    duplicate: true,
    resolvedToInbox: true,
    captureEventId: eventId,
    documentId,
    highlightId,
    highlightCaptureEventId: highlightEventId,
    deduplicated: true,
  });
  expect(
    await controller.handleMessage({
      ...page,
      type: "almetia:create_highlight",
      text: "One line",
      standalone: true,
    }),
  ).toMatchObject({
    ok: true,
    standalone: true,
    highlightId,
    captureEventId: highlightEventId,
    deduplicated: true,
  });
  expect(await readOfflineQueue(env.storage)).toEqual([]);
});

test("a mismatched capture cannot receive a passage and a stale Space cannot start a save [control:capture-owner]", async () => {
  const env = createFakeBackgroundEnv({
    ...VALID_CONFIG,
    spaceId: VALID_CONFIG.spaceId,
  });
  const calls: string[] = [];
  const controller = createBackgroundController({
    api: env.api,
    payloadStore: createMemoryPayloadStore(),
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.endsWith("/captures/page")) return Response.json(pending);
      return Response.json({
        capture: {
          spaceId: VALID_CONFIG.spaceId,
          id: "4da99a56-176d-433c-ba46-fdc321d54b2c",
          state: "completed",
          resultDocumentId: documentId,
        },
      });
    },
  });
  const request = { ...page, selectionText: "Private" };
  const rejected = await controller.handleMessage({
    ...request,
    owner: { spaceId: "space-b", apiBaseUrl: VALID_CONFIG.apiBaseUrl },
  });
  expect(rejected?.ok).toBe(false);
  expect(calls).toEqual([]);
  await controller.handleMessage(request);
  expect(calls).toEqual([
    VALID_CONFIG.apiBaseUrl + "/v1/captures/page",
    VALID_CONFIG.apiBaseUrl + "/v1/captures/detail?id=" + eventId,
  ]);
  expect((await readOfflineQueue(env.storage))[0]).toMatchObject({
    documentId: null,
    captureEventId: eventId,
    ownerSpaceId: VALID_CONFIG.spaceId,
  });
});

test("a failed or discarded Capture Event cannot attach a Highlight [control:capture-terminal]", async () => {
  for (const state of ["failed", "discarded"]) {
    const env = createFakeBackgroundEnv(VALID_CONFIG);
    const calls: string[] = [];
    const controller = createBackgroundController({
      api: env.api,
      payloadStore: createMemoryPayloadStore(),
      fetchImpl: async (url) => {
        calls.push(url);
        return url.endsWith("/captures/page")
          ? Response.json({ ...pending, duplicate: true, jobQueued: false })
          : Response.json({
              capture: {
                spaceId: VALID_CONFIG.spaceId,
                id: eventId,
                state,
                resultDocumentId: documentId,
                errorMessage: "No page.",
              },
            });
      },
    });
    const result = await controller.handleMessage({
      ...page,
      selectionText: "My passage",
    });
    expect(result).toMatchObject({
      ok: false,
      captureEventId: eventId,
      error: "No page.",
    });
    expect(calls).toHaveLength(2);
    const queue = await readOfflineQueue(env.storage);
    if (state === "failed")
      expect(queue[0]).toMatchObject({
        serverCaptureFailed: true,
        status: "failed",
        captureEventId: eventId,
      });
    else expect(queue).toEqual([]);
  }
});

test("retry targets one video and preserves the first request after a lost reply [control:capture-video-replay]", async () => {
  const env = createFakeBackgroundEnv({
    ...VALID_CONFIG,
    spaceId: "video-space",
  });
  const submitted: { path: string; body: unknown }[] = [];
  let offline = true;
  const controller = createBackgroundController({
    api: env.api,
    payloadStore: createMemoryPayloadStore(),
    fetchImpl: async (url, init) => {
      submitted.push({
        path: new URL(url).pathname,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      });
      if (offline) throw new TypeError("lost reply");
      return Response.json({
        document: {
          id: documentId,
          title: "Lesson",
          canonicalUrl: null,
          readingStatus: "inbox",
          fetchStatus: "ready",
        },
        jobQueued: false,
        captureEventId: eventId,
      });
    },
  });
  const video = {
    ...page,
    video: true,
    url: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
    title: "Lesson - YouTube",
  };
  await controller.handleMessage(video);
  const [pendingVideo] = await readOfflineQueue(env.storage);
  await controller.handleMessage({ ...page, idempotencyKey: "ext:next" });
  offline = false;
  await controller.handleMessage({
    type: "almetia:retry_queue_entry",
    entryId: pendingVideo?.id,
  });
  expect(submitted).toEqual([
    expect.objectContaining({ path: "/v1/documents/save-url" }),
    expect.objectContaining({ path: "/v1/captures/page" }),
    submitted[0],
  ]);
  expect(
    (await readOfflineQueue(env.storage)).map((e) => e.idempotencyKey),
  ).toEqual(["ext:next"]);
});

test("a different Space cannot retry or discard a pending save [control:capture-queue-actions]", async () => {
  const env = createFakeBackgroundEnv({ ...VALID_CONFIG, spaceId: "A" });
  const calls: string[] = [];
  const controller = createBackgroundController({
    api: env.api,
    payloadStore: createMemoryPayloadStore(),
    fetchImpl: async (url) => {
      calls.push(url);
      return Response.json(pending);
    },
  });
  await controller.handleMessage(page);
  const before = await readOfflineQueue(env.storage);
  expect(before).toHaveLength(1);
  await env.storage.set({
    almetia_clipper_config_v1: {
      ...VALID_CONFIG,
      spaceId: "B",
      token: "second",
    },
  });
  for (const type of [
    "almetia:retry_queue_entry",
    "almetia:discard_queue_entry",
  ]) {
    expect(
      await controller.handleMessage({ type, entryId: before[0]?.id }),
    ).toMatchObject({ ok: false });
    expect(await readOfflineQueue(env.storage)).toEqual(before);
  }
  expect(calls).toHaveLength(1);
  expect(env.alarmsCleared).toContain(OFFLINE_QUEUE_ALARM_NAME);
});

test("losing a tab after the server commit never queues a second Highlight [control:capture-after-write]", async () => {
  const env = createFakeBackgroundEnv(VALID_CONFIG);
  const calls: string[] = [];
  const controller = createBackgroundController({
    api: {
      ...env.api,
      action: {
        ...env.api.action,
        async setBadgeText() {
          throw new Error("The tab is closed");
        },
      },
    },
    payloadStore: createMemoryPayloadStore(),
    fetchImpl: async (url) => {
      calls.push(url);
      return Response.json({
        highlight: { id: highlightId, text: "Original", note: null },
        captureEventId: eventId,
        deduplicated: false,
      });
    },
  });
  const result = await controller.handleMessage({
    type: "almetia:create_highlight",
    standalone: true,
    text: "Original",
    url: page.url,
    tabId: 7,
  });
  expect(result).toMatchObject({
    ok: true,
    highlightId,
    captureEventId: eventId,
  });
  expect(calls).toHaveLength(1);
  expect(await readOfflineQueue(env.storage)).toEqual([]);
});

test("video saves wait for extraction and retry dispatch by event ID before adding a passage [control:capture-video-status]", async () => {
  for (const offline of [false, true]) {
    for (const fetchStatus of ["pending", "failed"]) {
      const config = {
        ...VALID_CONFIG,
        spaceId: "75691876-1111-4111-8111-111111111123",
      };
      const env = createFakeBackgroundEnv(config);
      const requests: string[] = [];
      let connected = !offline;
      const controller = createBackgroundController({
        api: env.api,
        payloadStore: createMemoryPayloadStore(),
        fetchImpl: async (url) => {
          if (!connected) throw new TypeError("Lost reply");
          requests.push(new URL(url).pathname);
          if (url.endsWith("/save-url"))
            return Response.json({
              document: {
                id: documentId,
                title: "Lesson",
                canonicalUrl: null,
                readingStatus: "inbox",
                fetchStatus,
              },
              jobQueued: fetchStatus === "pending",
              captureEventId: eventId,
            });
          if (url.endsWith("/highlights"))
            return Response.json({
              highlight: {
                id: highlightId,
                documentId,
                text: "A clip",
                note: null,
              },
              deduplicated: false,
              recallCardCreated: false,
            });
          return Response.json({
            capture: {
              id: eventId,
              spaceId: config.spaceId,
              state: "completed",
              resultDocumentId: documentId,
            },
            jobQueued: false,
          });
        },
      });
      const result = await controller.handleMessage({
        ...page,
        video: true,
        url: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
        selectionText: "A clip",
      });
      connected = true;
      const [initial] = await readOfflineQueue(env.storage);
      const retry = { type: "almetia:retry_queue_entry", entryId: initial?.id };
      if (offline) await controller.handleMessage(retry);
      else
        expect(result).toMatchObject({
          ok: fetchStatus === "pending",
          documentId: null,
          queueEntryId: initial?.id,
        });
      expect(requests).toEqual(["/v1/documents/save-url"]);
      expect((await readOfflineQueue(env.storage))[0]).toMatchObject({
        captureEventId: eventId,
        documentId: null,
        status: fetchStatus === "failed" ? "failed" : "polling",
      });
      await controller.handleMessage(retry);
      expect(requests).toEqual([
        "/v1/documents/save-url",
        fetchStatus === "failed" ? "/v1/captures/retry" : "/v1/captures/detail",
        "/v1/highlights",
      ]);
      expect(await readOfflineQueue(env.storage)).toEqual([]);
    }
  }
});

test("an unverified Space cannot lose a Standalone receipt on restart [control:capture-verify]", async () => {
  const env = createFakeBackgroundEnv({
    ...VALID_CONFIG,
    spaceId: null,
    tokenId: "waiting",
  });
  const calls: string[] = [];
  let available = false;
  const controller = createBackgroundController({
    api: env.api,
    payloadStore: createMemoryPayloadStore(),
    fetchImpl: async (url) => {
      calls.push(new URL(url).pathname);
      if (url.endsWith("/space/me"))
        return available
          ? Response.json({
              id: VALID_CONFIG.spaceId,
              name: null,
              inboxSlug: "me",
              plan: "trial",
            })
          : Response.json({}, { status: 503 });
      return Response.json({
        highlight: { id: highlightId, text: "One passage", note: null },
        captureEventId: eventId,
      });
    },
  });
  const message = {
    type: "almetia:create_highlight",
    standalone: true,
    text: "One passage",
    url: page.url,
  };
  expect(await controller.handleMessage(message)).toMatchObject({ ok: false });
  expect(calls).toEqual(["/v1/space/me"]);
  available = true;
  expect(await controller.handleMessage(message)).toMatchObject({
    ok: true,
    highlightId,
  });
  expect(calls).toEqual([
    "/v1/space/me",
    "/v1/space/me",
    "/v1/highlights/standalone",
  ]);
  expect(await readQueueReceipts(env.storage, VALID_CONFIG)).toMatchObject([
    { highlightId, captureEventId: eventId },
  ]);
});

test("automatic Space checks stop at the limit and a manual check resumes delivery [control:queue-verification-limit]", async () => {
  const env = createFakeBackgroundEnv(VALID_CONFIG);
  let available = false;
  let probes = 0;
  const controller = createBackgroundController({
    api: env.api,
    payloadStore: createMemoryPayloadStore(),
    fetchImpl: async (url) => {
      if (url.endsWith("/space/me")) {
        probes++;
        if (available)
          return Response.json({
            id: VALID_CONFIG.spaceId,
            name: null,
            inboxSlug: "reader",
            plan: "trial",
          });
        return Response.json({}, { status: 503 });
      }
      if (!available) throw new TypeError("Offline");
      return Response.json({ ...pending, documentId });
    },
  });
  await controller.handleMessage(page);
  await env.storage.set({
    almetia_clipper_config_v1: { ...VALID_CONFIG, spaceId: null },
  });
  for (let step = 0; step < 10; step++)
    await controller.handleFlushQueue(false);
  expect(probes).toBe(8);
  expect(env.alarmsCleared).toContain(OFFLINE_QUEUE_ALARM_NAME);
  expect(await readOfflineQueue(env.storage)).toHaveLength(1);
  available = true;
  expect((await controller.handleFlushQueue(true)).completed).toBe(1);
  expect(probes).toBe(9);
});

test("a closed tab cannot undo a confirmed queue entry [control:capture-queue-badge]", async () => {
  const env = createFakeBackgroundEnv(VALID_CONFIG);
  const controller = createBackgroundController({
    api: {
      ...env.api,
      action: {
        ...env.api.action,
        async setBadgeText() {
          throw Error("closed");
        },
      },
    },
    payloadStore: createMemoryPayloadStore(),
    fetchImpl: async () => Response.json(pending),
  });
  const reply = await controller.handleMessage(page);
  const entries = await readOfflineQueue(env.storage);
  expect(entries).toHaveLength(1);
  expect(reply).toMatchObject({
    ok: true,
    queueEntryId: entries[0]?.id,
    notice: "The browser could not update the toolbar.",
  });
});

test("a late network failure cannot recreate a disconnected queue [control:capture-late-disconnect]", async () => {
  const env = createFakeBackgroundEnv(VALID_CONFIG);
  const controller = createBackgroundController({
    api: env.api,
    payloadStore: createMemoryPayloadStore(),
    fetchImpl: async () => {
      await env.storage.remove("almetia_clipper_config_v1");
      throw new TypeError("Offline after Disconnect");
    },
  });
  const reply = await controller.handleMessage(page);
  expect(await readOfflineQueue(env.storage)).toEqual([]);
  expect(reply).toMatchObject({
    ok: false,
    error: "Almetia disconnected before the browser could queue this save.",
  });
});

test("a transcript receipt for another page stops the Highlight [control:capture-transcript]", async () => {
  const env = createFakeBackgroundEnv(VALID_CONFIG);
  const calls: string[] = [];
  const controller = createBackgroundController({
    api: env.api,
    payloadStore: createMemoryPayloadStore(),
    fetchImpl: async (url) => {
      calls.push(new URL(url).pathname);
      if (url.endsWith("/page"))
        return Response.json({ ...pending, documentId });
      return Response.json({
        documentId: "another",
        snapshotId: "snapshot",
        format: "txt",
        cueCount: 1,
        wordCount: 3,
        chunksCreated: 1,
      });
    },
  });
  const result = await controller.handleMessage({
    ...page,
    transcriptText: "A saved transcript",
    selectionText: "A quote",
  });
  expect(calls).toEqual([
    "/v1/captures/page",
    "/v1/documents/attach-transcript",
  ]);
  expect(result).toMatchObject({
    ok: false,
    error: "The transcript belongs to another Document.",
  });
});
