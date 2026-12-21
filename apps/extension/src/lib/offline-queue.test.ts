import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { readExtensionConfig } from "./auth";
import {
  type ExtensionConfig,
  type FetchLike,
  STORAGE_KEY_CONFIG,
  STORAGE_KEY_PREFERENCES,
  STORAGE_KEY_PROJECTS_CACHE,
} from "./clipper";
import {
  computeQueueBackoffMs,
  createMemoryPayloadStore,
  disconnectExtension,
  discardOfflineQueueEntry,
  enqueueDocumentHighlight,
  enqueuePageCapture,
  enqueueStandaloneHighlight,
  flushOfflineQueue,
  gzipCompressText,
  gzipDecompressText,
  type QueuePayloadStore,
  reconcileQueueOwnership,
  readOfflineQueue,
  resumeAuthPausedQueueEntries,
  resumeLapsedPausedQueueEntries,
  retryOfflineQueueEntry,
  STORAGE_KEY_OFFLINE_QUEUE,
} from "./offline-queue";
import {
  readQueueReceipts,
  recordQueueReceipt,
  STORAGE_KEY_RECEIPTS,
} from "./queue-receipts";

function createMemoryStorage(): WebExtStorageArea {
  const store = new Map<string, unknown>([[STORAGE_KEY_CONFIG, VALID_CONFIG]]);
  return {
    async get(keys) {
      const out: Record<string, unknown> = {};
      if (typeof keys === "string") {
        if (store.has(keys)) out[keys] = store.get(keys);
      } else if (Array.isArray(keys)) {
        for (const k of keys) {
          if (store.has(k)) out[k] = store.get(k);
        }
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        store.set(k, v);
      }
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) store.delete(k);
    },
  };
}

function failFirstReceiptWrite(): WebExtStorageArea {
  const memory = createMemoryStorage();
  let fail = true;
  return {
    ...memory,
    async set(items) {
      if (fail && STORAGE_KEY_RECEIPTS in items) {
        fail = false;
        throw new Error("Storage full");
      }
      await memory.set(items);
    },
  };
}

function queueStores() {
  return {
    storage: createMemoryStorage(),
    payloadStore: createMemoryPayloadStore(),
  };
}

const VALID_CONFIG = {
  apiBaseUrl: "https://api.almetia.com",
  token: "alm_pat_queue_test_token",
  tokenId: "token-a",
  spaceId: "29c41eff-c271-4b00-9bf2-51072f2183b7",
  expiresAt: null,
  authStatus: "valid",
} satisfies ExtensionConfig;

const OWNER = {
  ownerApiBaseUrl: VALID_CONFIG.apiBaseUrl,
  ownerSpaceId: VALID_CONFIG.spaceId,
  ownerTokenId: VALID_CONFIG.tokenId,
};
const PROJECT_ID = "77777777-1111-4111-8111-111111111111";
const EVENT_ID = "aaaaaaaa-1111-4111-8111-111111111111";
const DOCUMENT_ID = "bbbbbbbb-2222-4222-8222-222222222222";
const PAGE = {
  ...OWNER,
  mode: "url_only",
  url: "https://example.invalid/clip",
} as const;

describe("offline capture queue with gzip IndexedDB payloads and chained highlights [control:b10-offline-queue] [criterion:B10-QUEUE-1]", () => {
  test("compresses HTML into payloadStore, preserves stable idempotencyKey across retries, and chains highlight onto resultDocumentId", async () => {
    const html = `<article><h1>Offline Resilience</h1><p>${"Knowledge compounds. ".repeat(200)}</p></article>`;
    const compressed = await gzipCompressText(html);
    expect(compressed.byteLength).toBeLessThan(html.length);
    expect(await gzipDecompressText(compressed)).toBe(html);

    const storage = createMemoryStorage();
    const payloadStore = createMemoryPayloadStore();
    let now = 1_700_000_000_000;

    const queued = await enqueuePageCapture(
      { storage, payloadStore, nowMs: () => now },
      {
        ...OWNER,
        url: "https://example.invalid/offline-essay/",
        title: "Offline Resilience",
        mode: "page_as_seen",
        html,
        highlightText: "Knowledge compounds.",
        highlightNote: "Core thesis",
      },
    );
    expect(queued.idempotencyKey.startsWith("ext:")).toBe(true);
    expect(queued.payloadBlobKey).not.toBeNull();
    const rawMeta = await storage.get("almetia_offline_queue_v1");
    expect(JSON.stringify(rawMeta)).not.toContain(
      "Knowledge compounds. Knowledge compounds.",
    );

    const captureKeysSeen: string[] = [];
    let pageCalls = 0;
    let pollCalls = 0;
    const highlightBodies: unknown[] = [];

    const fakeFetch: FetchLike = async (url, init) => {
      const parsedBody: unknown =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (url.endsWith("/v1/captures/page")) {
        pageCalls += 1;
        const body = z
          .object({ idempotencyKey: z.string(), html: z.string() })
          .parse(parsedBody);
        captureKeysSeen.push(body.idempotencyKey);
        expect(body.html).toBe(html);
        if (pageCalls === 1) {
          return new Response(JSON.stringify({ message: "Upstream 503" }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            captureEventId: "aaaaaaaa-1111-4111-8111-111111111111",
            documentId: null,
            uploadId: "bbbbbbbb-2222-4222-8222-222222222222",
            mode: "page_as_seen",
            duplicate: false,
            jobQueued: true,
            resolvedToInbox: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/v1/captures/detail")) {
        pollCalls += 1;
        if (pollCalls === 1) {
          return new Response(
            JSON.stringify({
              capture: {
                spaceId: VALID_CONFIG.spaceId,
                id: "aaaaaaaa-1111-4111-8111-111111111111",
                state: "processing",
                resultDocumentId: null,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            capture: {
              spaceId: VALID_CONFIG.spaceId,
              id: "aaaaaaaa-1111-4111-8111-111111111111",
              state: "completed",
              resultDocumentId: "cccccccc-3333-4333-8333-333333333333",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/highlights")) {
        highlightBodies.push(parsedBody);
        return new Response(
          JSON.stringify({
            highlight: {
              id: "dddddddd-4444-4444-8444-444444444444",
              documentId: "cccccccc-3333-4333-8333-333333333333",
              text: "Knowledge compounds.",
              note: "Core thesis",
            },
            deduplicated: false,
            recallCardCreated: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const run1 = await flushOfflineQueue({
      config: VALID_CONFIG,
      storage,
      payloadStore,
      fetchImpl: fakeFetch,
      nowMs: () => now,
    });
    expect(run1.retried).toBe(1);
    expect(run1.remaining).toBe(1);

    now += computeQueueBackoffMs(1) + 1;
    const run2 = await flushOfflineQueue({
      config: VALID_CONFIG,
      storage,
      payloadStore,
      fetchImpl: fakeFetch,
      nowMs: () => now,
    });
    expect(run2.polling).toBe(1);
    expect(captureKeysSeen).toEqual([
      queued.idempotencyKey,
      queued.idempotencyKey,
    ]);
    if (queued.payloadBlobKey !== null) {
      expect(await payloadStore.get(queued.payloadBlobKey)).toBeNull();
    }

    now += 20_000;
    const run3 = await flushOfflineQueue({
      config: VALID_CONFIG,
      storage,
      payloadStore,
      fetchImpl: fakeFetch,
      nowMs: () => now,
    });
    expect(run3.completed).toBe(1);
    expect(run3.remaining).toBe(0);
    expect(run3.completedDocuments).toEqual([
      {
        url: "https://example.invalid/offline-essay/",
        documentId: "cccccccc-3333-4333-8333-333333333333",
        title: "Offline Resilience",
      },
    ]);
    expect(highlightBodies).toEqual([
      {
        documentId: "cccccccc-3333-4333-8333-333333333333",
        text: "Knowledge compounds.",
        note: "Core thesis",
        idempotencyKey: `${queued.idempotencyKey}:hl`,
      },
    ]);
  });

  test("pauses queue intact on 401 without dropping blobs, resumes after reconnect, preserves token on 402, and supports Retry and Discard", async () => {
    const storage = createMemoryStorage();
    const payloadStore = createMemoryPayloadStore();
    await storage.set({ almetia_clipper_config_v1: VALID_CONFIG });

    const entry = await enqueuePageCapture(
      { storage, payloadStore, nowMs: () => 1_700_000_000_000 },
      {
        ...OWNER,
        url: "https://example.invalid/auth-pause",
        mode: "page_as_seen",
        html: "<article><p>Must survive 401</p></article>",
      },
    );

    const authPause = await flushOfflineQueue({
      config: VALID_CONFIG,
      storage,
      payloadStore,
      nowMs: () => 1_700_000_000_000,
      fetchImpl: async () =>
        new Response(JSON.stringify({ message: "Token expired" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    });
    expect(authPause.pausedAuth).toBe(true);
    expect(authPause.remaining).toBe(1);
    expect((await readOfflineQueue(storage))[0]?.status).toBe("paused_auth");
    expect((await readExtensionConfig(storage))?.authStatus).toBe("expired");
    if (entry.payloadBlobKey !== null) {
      expect(await payloadStore.get(entry.payloadBlobKey)).not.toBeNull();
    }

    expect(
      await resumeAuthPausedQueueEntries(
        storage,
        () => 1_700_000_000_500,
        VALID_CONFIG,
      ),
    ).toBe(1);
    expect((await readOfflineQueue(storage))[0]?.status).toBe("pending");

    const lapsedPause = await flushOfflineQueue({
      config: VALID_CONFIG,
      storage,
      payloadStore,
      nowMs: () => 1_700_000_001_000,
      fetchImpl: async () =>
        new Response(JSON.stringify({ message: "Space lapsed" }), {
          status: 402,
          headers: { "content-type": "application/json" },
        }),
    });
    expect(lapsedPause.pausedLapsed).toBe(true);
    expect((await readExtensionConfig(storage))?.token).toBe(
      VALID_CONFIG.token,
    );
    expect((await readExtensionConfig(storage))?.authStatus).toBe("lapsed");

    expect(
      await retryOfflineQueueEntry(storage, entry.id, Date.now, VALID_CONFIG),
    ).toBe(true);
    expect((await readOfflineQueue(storage))[0]?.status).toBe("pending");

    expect(
      await discardOfflineQueueEntry(
        { storage, payloadStore },
        entry.id,
        VALID_CONFIG,
      ),
    ).toBe(true);
    expect(await readOfflineQueue(storage)).toEqual([]);
    if (entry.payloadBlobKey !== null) {
      expect(await payloadStore.get(entry.payloadBlobKey)).toBeNull();
    }
  });

  test("round-trips 1.2 MB HTML and 200 KB high-entropy payloads without TransformStream backpressure deadlock", async () => {
    const largeHtml = `<article>${"<p>Long real-world web page paragraph with code and math.</p>".repeat(20_000)}</article>`;
    const compressedHtml = await gzipCompressText(largeHtml);
    expect(compressedHtml.byteLength).toBeLessThan(largeHtml.length);
    const decompressedHtml = await gzipDecompressText(compressedHtml);
    expect(decompressedHtml).toBe(largeHtml);

    let seed = 0x12345678;
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const chars: string[] = [];
    for (let i = 0; i < 200_000; i += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      chars.push(alphabet[seed & 63] ?? "A");
    }
    const highEntropy = chars.join("");
    const compressedRandom = await gzipCompressText(highEntropy);
    const decompressedRandom = await gzipDecompressText(compressedRandom);
    expect(decompressedRandom).toBe(highEntropy);
  }, 2000);

  test("preserves concurrent enqueues during slow flush and prevents duplicate concurrent flushes", async () => {
    const storage = createMemoryStorage();
    const payloadStore = createMemoryPayloadStore();
    await storage.set({ almetia_clipper_config_v1: VALID_CONFIG });

    const first = await enqueuePageCapture(
      { storage, payloadStore, nowMs: () => 1_700_000_000_000 },
      {
        ...OWNER,
        url: "https://example.invalid/slow-article",
        mode: "page_as_seen",
        html: "<article><p>First clip</p></article>",
      },
    );

    const postedUrls: string[] = [];
    const gates: {
      releaseFirstPost: () => void;
      allowFirstPostFinish: () => void;
    } = {
      releaseFirstPost: () => {},
      allowFirstPostFinish: () => {},
    };
    const firstPostStarted = new Promise<void>((resolve) => {
      gates.releaseFirstPost = resolve;
    });
    const firstPostGate = new Promise<void>((resolve) => {
      gates.allowFirstPostFinish = resolve;
    });

    const slowFetch: FetchLike = async (url, init) => {
      if (url.endsWith("/v1/captures/page")) {
        const parsed: unknown = JSON.parse(String(init?.body ?? "{}"));
        const mode =
          typeof parsed === "object" && parsed !== null
            ? Reflect.get(parsed, "mode")
            : undefined;
        const pageUrl =
          typeof parsed === "object" && parsed !== null
            ? Reflect.get(parsed, "url")
            : undefined;
        if (typeof pageUrl === "string") {
          postedUrls.push(pageUrl);
        }
        if (mode !== "page_as_seen") {
          return new Response(
            JSON.stringify({ message: "Idempotency payload conflict" }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        gates.releaseFirstPost();
        await firstPostGate;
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
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected ${url}`);
    };

    const flush1 = flushOfflineQueue({
      config: VALID_CONFIG,
      storage,
      payloadStore,
      fetchImpl: slowFetch,
      nowMs: () => 1_700_000_000_000,
    });
    await firstPostStarted;

    const flush2 = flushOfflineQueue({
      config: VALID_CONFIG,
      storage,
      payloadStore,
      fetchImpl: slowFetch,
      nowMs: () => 1_700_000_000_000,
    });
    const second = await enqueuePageCapture(
      { storage, payloadStore, nowMs: () => 1_700_000_000_000 },
      {
        ...OWNER,
        url: "https://example.invalid/second-article",
        mode: "page_as_seen",
        html: "<article><p>Second clip</p></article>",
      },
    );

    gates.allowFirstPostFinish();
    const [res1, res2] = await Promise.all([flush1, flush2]);

    expect(first.id).not.toBe(second.id);
    expect(postedUrls).toEqual([
      "https://example.invalid/slow-article",
      "https://example.invalid/second-article",
    ]);
    expect(res1.failed + res2.failed).toBe(0);
    expect(res1.completed + res2.completed).toBe(2);
    expect(await readOfflineQueue(storage)).toEqual([]);
  });

  test("recovers paused_lapsed entries and resets authStatus to valid on forced flush after billing renewal", async () => {
    const storage = createMemoryStorage();
    const payloadStore = createMemoryPayloadStore();
    await storage.set({ almetia_clipper_config_v1: VALID_CONFIG });

    await enqueuePageCapture(
      { storage, payloadStore, nowMs: () => 1_700_000_000_000 },
      {
        ...OWNER,
        url: "https://example.invalid/lapsed-recovery",
        mode: "page_as_seen",
        html: "<article><p>Survives 402</p></article>",
      },
    );

    const lapsed = await flushOfflineQueue({
      config: VALID_CONFIG,
      storage,
      payloadStore,
      nowMs: () => 1_700_000_000_000,
      fetchImpl: async () =>
        new Response(JSON.stringify({ message: "Space lapsed" }), {
          status: 402,
          headers: { "content-type": "application/json" },
        }),
    });
    expect(lapsed.pausedLapsed).toBe(true);
    expect((await readExtensionConfig(storage))?.authStatus).toBe("lapsed");
    expect((await readOfflineQueue(storage))[0]?.status).toBe("paused_lapsed");

    const lapsedConfig = await readExtensionConfig(storage);
    const recovered = await flushOfflineQueue({
      config: lapsedConfig,
      storage,
      payloadStore,
      force: true,
      nowMs: () => 1_700_000_005_000,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            captureEventId: "aaaaaaaa-1111-4111-8111-111111111111",
            documentId: "bbbbbbbb-2222-4222-8222-222222222222",
            uploadId: "cccccccc-3333-4333-8333-333333333333",
            mode: "page_as_seen",
            duplicate: false,
            jobQueued: true,
            resolvedToInbox: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    expect(recovered.completed).toBe(1);
    expect(recovered.remaining).toBe(0);
    expect((await readExtensionConfig(storage))?.authStatus).toBe("valid");
  });

  test("retains plain page saves until capture completes and marks jobQueued=false dispatch failures as failed", async () => {
    const storage = createMemoryStorage();
    const payloadStore = createMemoryPayloadStore();
    await storage.set({ almetia_clipper_config_v1: VALID_CONFIG });

    await enqueuePageCapture(
      { storage, payloadStore, nowMs: () => 1_700_000_000_000 },
      {
        ...OWNER,
        url: "https://example.invalid/dispatch-failed",
        mode: "page_as_seen",
        html: "<article><p>Dispatch fails</p></article>",
      },
    );

    const captureId = "aaaaaaaa-1111-4111-8111-111111111111";
    const res1 = await flushOfflineQueue({
      config: VALID_CONFIG,
      storage,
      payloadStore,
      nowMs: () => 1_700_000_000_000,
      fetchImpl: async (url) => {
        if (url.endsWith("/v1/captures/page")) {
          return new Response(
            JSON.stringify({
              captureEventId: captureId,
              documentId: null,
              uploadId: "bbbbbbbb-2222-4222-8222-222222222222",
              mode: "page_as_seen",
              duplicate: false,
              jobQueued: false,
              resolvedToInbox: true,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error(`Unexpected ${url}`);
      },
    });

    expect(res1.completed).toBe(0);
    expect(res1.failed).toBe(1);
    expect(res1.remaining).toBe(1);
    const afterDispatchFail = await readOfflineQueue(storage);
    expect(afterDispatchFail[0]?.status).toBe("failed");
    expect(afterDispatchFail[0]?.captureEventId).toBe(captureId);
  });

  test("invokes POST /v1/captures/retry when retrying a failed server Capture Event", async () => {
    const storage = createMemoryStorage();
    const payloadStore = createMemoryPayloadStore();
    await storage.set({ almetia_clipper_config_v1: VALID_CONFIG });

    const captureId = "aaaaaaaa-1111-4111-8111-111111111111";
    const docId = "bbbbbbbb-2222-4222-8222-222222222222";
    const entry = await enqueuePageCapture(
      { storage, payloadStore, nowMs: () => 1_700_000_000_000 },
      {
        ...OWNER,
        url: "https://example.invalid/server-failed",
        mode: "page_as_seen",
        captureEventId: captureId,
        initialStatus: "polling",
      },
    );

    const retryCalls: unknown[] = [];
    let serverState: "failed" | "processing" | "completed" = "failed";

    const fakeFetch: FetchLike = async (url, init) => {
      if (url.includes("/v1/captures/detail")) {
        return new Response(
          JSON.stringify({
            capture: {
              spaceId: VALID_CONFIG.spaceId,
              id: captureId,
              provider: "web_clip",
              state: serverState,
              resultDocumentId: serverState === "completed" ? docId : null,
              errorCode: serverState === "failed" ? "timeout" : null,
              errorMessage:
                serverState === "failed" ? "Transient upstream timeout" : null,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/captures/retry")) {
        retryCalls.push(
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        );
        serverState = "processing";
        return new Response(
          JSON.stringify({
            capture: {
              spaceId: VALID_CONFIG.spaceId,
              id: captureId,
              provider: "web_clip",
              state: "processing",
              resultDocumentId: null,
              errorCode: null,
              errorMessage: null,
            },
            jobQueued: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected ${url}`);
    };

    const failRun = await flushOfflineQueue({
      config: VALID_CONFIG,
      storage,
      payloadStore,
      fetchImpl: fakeFetch,
      nowMs: () => 1_700_000_000_000,
    });
    expect(failRun.failed).toBe(1);
    expect((await readOfflineQueue(storage))[0]?.status).toBe("failed");

    await retryOfflineQueueEntry(
      storage,
      entry.id,
      () => 1_700_000_005_000,
      VALID_CONFIG,
    );
    const retryRun = await flushOfflineQueue({
      config: VALID_CONFIG,
      storage,
      payloadStore,
      fetchImpl: fakeFetch,
      force: true,
      nowMs: () => 1_700_000_005_000,
    });
    expect(retryCalls).toEqual([{ id: captureId }]);
    expect(retryRun.polling).toBe(1);

    serverState = "completed";
    const doneRun = await flushOfflineQueue({
      config: VALID_CONFIG,
      storage,
      payloadStore,
      fetchImpl: fakeFetch,
      force: true,
      nowMs: () => 1_700_000_010_000,
    });
    expect(doneRun.completed).toBe(1);
    expect(doneRun.remaining).toBe(0);
  });

  test("replays the original uploadedMedia payload before downgrading on HTTP 400 so lost responses recover without 409", async () => {
    const storage = createMemoryStorage();
    const payloadStore = createMemoryPayloadStore();
    await storage.set({ almetia_clipper_config_v1: VALID_CONFIG });

    const createdAt = 1_700_000_000_000;
    const mediaA = "11111111-1111-4111-8111-111111111111";
    const mediaB = "22222222-2222-4222-8222-222222222222";
    const capA = "33333333-3333-4333-8333-333333333333";
    const docA = "44444444-4444-4444-8444-444444444444";
    const capB = "55555555-5555-4555-8555-555555555555";
    const docB = "66666666-6666-4666-8666-666666666666";

    await enqueuePageCapture(
      { storage, payloadStore, nowMs: () => createdAt },
      {
        ...OWNER,
        url: "https://example.invalid/lost-response-after-ttl",
        title: "Lost Response Page",
        mode: "page_as_seen",
        html: "<article><img src='https://cdn.example.invalid/hero.png' /></article>",
        uploadedMedia: [
          {
            sourceUrl: "https://cdn.example.invalid/hero.png",
            mediaId: mediaA,
          },
        ],
        remoteMediaUrls: ["https://cdn.example.invalid/fallback.png"],
        highlightText: "Recover this highlight after lost response",
      },
    );

    const replayBodies: unknown[] = [];
    let chainedHighlights = 0;
    const replayFetch: FetchLike = async (url, init) => {
      if (url.endsWith("/v1/captures/page")) {
        const parsed = z
          .object({
            uploadedMedia: z.array(
              z.object({ sourceUrl: z.string(), mediaId: z.string() }),
            ),
          })
          .parse(
            typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
          );
        replayBodies.push(parsed);
        if (parsed.uploadedMedia.length === 0) {
          return new Response(
            JSON.stringify({
              error: {
                message:
                  "Idempotency key was already used with a different capture payload",
              },
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            captureEventId: capA,
            documentId: docA,
            uploadId: null,
            mode: "page_as_seen",
            duplicate: true,
            jobQueued: false,
            resolvedToInbox: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/highlights")) {
        chainedHighlights += 1;
        return new Response(
          JSON.stringify({
            highlight: {
              id: "hl-recovered",
              documentId: docA,
              text: "Recover this highlight after lost response",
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

    const replayRun = await flushOfflineQueue({
      config: VALID_CONFIG,
      storage,
      payloadStore,
      fetchImpl: replayFetch,
      nowMs: () => createdAt + 25 * 60 * 60 * 1000,
    });
    expect(replayRun.completed).toBe(1);
    expect(replayRun.remaining).toBe(0);
    expect(chainedHighlights).toBe(1);
    expect(replayBodies).toHaveLength(1);
    expect(replayBodies[0]).toMatchObject({
      uploadedMedia: [
        { sourceUrl: "https://cdn.example.invalid/hero.png", mediaId: mediaA },
      ],
    });

    await enqueuePageCapture(
      { storage, payloadStore, nowMs: () => createdAt },
      {
        ...OWNER,
        url: "https://example.invalid/swept-after-ttl",
        title: "Swept After TTL Page",
        mode: "page_as_seen",
        html: "<article><img src='https://cdn.example.invalid/swept.png' /></article>",
        uploadedMedia: [
          {
            sourceUrl: "https://cdn.example.invalid/swept.png",
            mediaId: mediaB,
          },
        ],
        remoteMediaUrls: ["https://cdn.example.invalid/fallback.png"],
      },
    );

    const fallbackBodies: unknown[] = [];
    const fallbackFetch: FetchLike = async (url, init) => {
      if (url.endsWith("/v1/captures/page")) {
        const body: unknown =
          typeof init?.body === "string" ? JSON.parse(init.body) : null;
        fallbackBodies.push(body);
        if (fallbackBodies.length === 1) {
          return new Response(
            JSON.stringify({
              error: {
                message:
                  "One or more uploadedMedia references are invalid or unavailable",
              },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            captureEventId: capB,
            documentId: docB,
            uploadId: null,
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

    const fallbackRun = await flushOfflineQueue({
      config: VALID_CONFIG,
      storage,
      payloadStore,
      fetchImpl: fallbackFetch,
      nowMs: () => createdAt + 25 * 60 * 60 * 1000,
    });
    expect(fallbackRun.completed).toBe(1);
    expect(fallbackRun.remaining).toBe(0);
    expect(fallbackBodies).toHaveLength(2);
    expect(fallbackBodies[0]).toMatchObject({
      uploadedMedia: [
        { sourceUrl: "https://cdn.example.invalid/swept.png", mediaId: mediaB },
      ],
      remoteMediaUrls: ["https://cdn.example.invalid/fallback.png"],
    });
    expect(fallbackBodies[1]).toMatchObject({
      uploadedMedia: [],
      remoteMediaUrls: [
        "https://cdn.example.invalid/fallback.png",
        "https://cdn.example.invalid/swept.png",
      ],
    });
  });

  test("persists captureEventId to durable storage before deleting the queued HTML blob", async () => {
    const storage = createMemoryStorage();
    const baseStore = createMemoryPayloadStore();
    await storage.set({ almetia_clipper_config_v1: VALID_CONFIG });

    const captureId = "aaaaaaaa-4444-4444-8444-444444444444";
    const docId = "bbbbbbbb-5555-4555-8555-555555555555";
    let captureEventIdAtBlobDelete: string | null | undefined;

    const observedPayloadStore: QueuePayloadStore = {
      put: (k, d) => baseStore.put(k, d),
      get: (k) => baseStore.get(k),
      async delete(key) {
        const snapshot = await readOfflineQueue(storage);
        captureEventIdAtBlobDelete = snapshot[0]?.captureEventId;
        await baseStore.delete(key);
      },
    };

    await enqueuePageCapture(
      {
        storage,
        payloadStore: observedPayloadStore,
        nowMs: () => 1_700_000_000_000,
      },
      {
        ...OWNER,
        url: "https://example.invalid/crash-window",
        title: "Crash Window Page",
        mode: "page_as_seen",
        html: "<article><p>Crash safety test</p></article>",
      },
    );

    const fakeFetch: FetchLike = async (url) => {
      if (url.endsWith("/v1/captures/page")) {
        return new Response(
          JSON.stringify({
            captureEventId: captureId,
            documentId: null,
            uploadId: "cccccccc-6666-4666-8666-666666666666",
            mode: "page_as_seen",
            duplicate: false,
            jobQueued: true,
            resolvedToInbox: false,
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
      throw new Error(`Unexpected ${url}`);
    };

    const result = await flushOfflineQueue({
      config: VALID_CONFIG,
      storage,
      payloadStore: observedPayloadStore,
      fetchImpl: fakeFetch,
      nowMs: () => 1_700_000_001_000,
    });
    expect(result.completed).toBe(1);
    expect(captureEventIdAtBlobDelete).toBe(captureId);
  });

  test("skips delivering a later queued entry if it was discarded while an earlier entry was flushing", async () => {
    const storage = createMemoryStorage();
    const payloadStore = createMemoryPayloadStore();
    await storage.set({ almetia_clipper_config_v1: VALID_CONFIG });

    await enqueueStandaloneHighlight(
      { storage, nowMs: () => 1_700_000_000_000 },
      {
        ...OWNER,
        url: "https://example.invalid/one",
        text: "First standalone quote",
      },
    );
    const second = await enqueueStandaloneHighlight(
      { storage, nowMs: () => 1_700_000_000_001 },
      {
        ...OWNER,
        url: "https://example.invalid/two",
        text: "Second discarded quote",
      },
    );

    const postedTexts: string[] = [];
    const fakeFetch: FetchLike = async (url, init) => {
      if (url.endsWith("/v1/highlights/standalone")) {
        const parsed = z
          .object({ text: z.string() })
          .parse(
            typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
          );
        postedTexts.push(parsed.text);
        if (postedTexts.length === 1) {
          await discardOfflineQueueEntry(
            { storage, payloadStore },
            second.id,
            VALID_CONFIG,
          );
        }
        return new Response(
          JSON.stringify({
            highlight: {
              id: `hl-${postedTexts.length}`,
              text: parsed.text,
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

    const result = await flushOfflineQueue({
      config: VALID_CONFIG,
      storage,
      payloadStore,
      fetchImpl: fakeFetch,
      nowMs: () => 1_700_000_000_100,
    });
    expect(postedTexts).toEqual(["First standalone quote"]);
    expect(result.completed).toBe(1);
    expect(result.remaining).toBe(0);
  });

  test("[control:queue-passage-result] checkpoints successful transcript attachment so retrying a transient Highlight failure does not re-attach transcript", async () => {
    const storage = createMemoryStorage();
    const payloadStore = createMemoryPayloadStore();
    await storage.set({ almetia_clipper_config_v1: VALID_CONFIG });

    const captureId = "aaaaaaaa-7777-4777-8777-777777777777";
    const docId = "bbbbbbbb-8888-4888-8888-888888888888";

    const queued = await enqueuePageCapture(
      { storage, payloadStore, nowMs: () => 1_700_000_000_000 },
      {
        ...OWNER,
        url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        title: "Lecture Video",
        mode: "url_only",
        captureEventId: captureId,
        projectId: PROJECT_ID,
        duplicate: true,
        initialStatus: "polling",
        transcriptText: "00:00 Welcome to the lecture on memory.",
        highlightText: "Welcome to the lecture on memory.",
      },
    );

    let transcriptCalls = 0;
    let highlightCalls = 0;
    const keys: string[] = [];
    const requests: string[] = [];
    const fakeFetch: FetchLike = async (url, init) => {
      requests.push(new URL(url).pathname);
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
      if (url.endsWith("/v1/documents/attach-transcript")) {
        transcriptCalls += 1;
        return new Response(
          JSON.stringify({
            documentId: docId,
            snapshotId: "cccccccc-9999-4999-8999-999999999999",
            format: "txt",
            cueCount: 1,
            wordCount: 7,
            chunksCreated: 1,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/highlights")) {
        highlightCalls += 1;
        keys.push(
          z
            .object({ idempotencyKey: z.string() })
            .parse(JSON.parse(String(init?.body))).idempotencyKey,
        );
        if (highlightCalls === 1) throw new TypeError("Lost Highlight reply");
        return new Response(
          JSON.stringify({
            highlight: {
              id: "hl-retry-ok",
              documentId: docId,
              text: "Welcome to the lecture on memory.",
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

    const firstRun = await flushOfflineQueue({
      config: VALID_CONFIG,
      storage,
      payloadStore,
      fetchImpl: fakeFetch,
      nowMs: () => 1_700_000_001_000,
    });
    expect(firstRun.retried).toBe(1);
    expect(transcriptCalls).toBe(1);
    expect(highlightCalls).toBe(1);

    const queuedAfterFirst = await readOfflineQueue(storage);
    expect(queuedAfterFirst).toHaveLength(1);
    expect(queuedAfterFirst[0]?.documentId).toBe(docId);
    expect(queuedAfterFirst[0]?.transcriptText).toBeUndefined();

    const secondRun = await flushOfflineQueue({
      config: VALID_CONFIG,
      storage,
      payloadStore,
      fetchImpl: fakeFetch,
      force: true,
      nowMs: () => 1_700_000_010_000,
    });
    expect(secondRun.completed).toBe(1);
    expect(secondRun.remaining).toBe(0);
    expect(transcriptCalls).toBe(1);
    expect(highlightCalls).toBe(2);
    expect(keys).toEqual([
      `${queued.idempotencyKey}:hl`,
      `${queued.idempotencyKey}:hl`,
    ]);
    expect(requests).toEqual([
      "/v1/captures/detail",
      "/v1/documents/attach-transcript",
      "/v1/highlights",
      "/v1/highlights",
    ]);
    expect(await readQueueReceipts(storage, VALID_CONFIG)).toEqual([
      {
        url: queued.url,
        queueEntryId: queued.id,
        pageRequest: { key: queued.idempotencyKey, mode: "url_only" },
        projectId: PROJECT_ID,
        documentId: docId,
        highlightId: "hl-retry-ok",
        captureEventId: captureId,
        duplicate: false,
        resolvedToInbox: false,
      },
    ]);
  });

  test("[control:queue-isolation] reconnect keeps foreign payloads and resolves only the same token and host", async () => {
    const deps = queueStores();
    const { storage, payloadStore } = deps;
    const clip = {
      ...PAGE,
      mode: "page_as_seen",
      html: "<p>Private</p>",
    } as const;
    const privateEntries = [];
    for (const owner of [
      { ownerSpaceId: "space-b" },
      { ownerApiBaseUrl: "https://other.invalid" },
      { ownerSpaceId: null, ownerTokenId: "token-b" },
      { ownerSpaceId: null, ownerApiBaseUrl: "https://other.invalid" },
      { ownerSpaceId: null, ownerApiBaseUrl: null },
      { ownerSpaceId: null, ownerTokenId: null },
      { ownerApiBaseUrl: null },
    ]) {
      privateEntries.push(
        await enqueuePageCapture(deps, { ...clip, ...owner }),
      );
    }
    const same = await enqueuePageCapture(deps, {
      ...clip,
      ownerSpaceId: null,
      url: "https://example.invalid/mine",
    });
    expect(await reconcileQueueOwnership(storage, VALID_CONFIG)).toBe(1);
    expect(await reconcileQueueOwnership(storage, VALID_CONFIG)).toBe(0);
    expect(await readOfflineQueue(storage)).toEqual([
      ...privateEntries,
      { ...same, ownerSpaceId: VALID_CONFIG.spaceId },
    ]);
    const posts: unknown[] = [];
    const summary = await flushOfflineQueue({
      ...deps,
      config: VALID_CONFIG,
      fetchImpl: async (_url, init) => {
        posts.push(
          z.object({ url: z.string() }).parse(JSON.parse(String(init?.body))),
        );
        return Response.json({
          captureEventId: EVENT_ID,
          documentId: DOCUMENT_ID,
          uploadId: null,
          mode: "page_as_seen",
          duplicate: true,
          jobQueued: false,
          resolvedToInbox: false,
        });
      },
    });
    expect(posts).toEqual([{ url: same.url }]);
    expect(summary.completed).toBe(1);
    expect(summary.remaining).toBe(0);
    expect(await readOfflineQueue(storage)).toEqual(privateEntries);
    for (const entry of privateEntries) {
      const bytes = await payloadStore.get(entry.payloadBlobKey ?? "");
      expect(bytes === null ? null : await gzipDecompressText(bytes)).toBe(
        clip.html,
      );
    }
  });

  test("Retry and Discard cannot transfer private work or claim unverified legacy work", async () => {
    const deps = queueStores();
    const { storage } = deps;
    for (const owner of [
      { ownerSpaceId: null, ownerTokenId: "token-b" },
      { ownerSpaceId: "space-b" },
      { ownerApiBaseUrl: "https://other.invalid" },
      { ownerSpaceId: null, ownerApiBaseUrl: null, ownerTokenId: null },
    ]) {
      const entry = await enqueuePageCapture(deps, {
        ...PAGE,
        ...owner,
        initialStatus: "failed",
      });
      expect(
        await retryOfflineQueueEntry(storage, entry.id, Date.now, VALID_CONFIG),
      ).toBe(false);
      expect(await discardOfflineQueueEntry(deps, entry.id, VALID_CONFIG)).toBe(
        false,
      );
      expect((await readOfflineQueue(storage)).at(-1)).toEqual(entry);
    }
    const mine = await enqueuePageCapture(deps, {
      ...PAGE,
      initialStatus: "failed",
    });
    expect(await retryOfflineQueueEntry(storage, mine.id)).toBe(false);
    expect(await discardOfflineQueueEntry(deps, mine.id)).toBe(false);
    const renewed = { ...VALID_CONFIG, tokenId: "new-token" };
    await storage.set({ [STORAGE_KEY_CONFIG]: renewed });
    expect(
      await retryOfflineQueueEntry(storage, mine.id, Date.now, renewed),
    ).toBe(true);
    expect(await discardOfflineQueueEntry(deps, mine.id, renewed)).toBe(true);
  });

  test("[control:queue-retry] a forced retry handles only the selected Capture Event", async () => {
    const deps = queueStores();
    const other = await enqueuePageCapture(deps, {
      ...PAGE,
      captureEventId: "other",
    });
    const selected = await enqueuePageCapture(deps, {
      ...PAGE,
      captureEventId: EVENT_ID,
      initialStatus: "failed",
      serverCaptureFailed: true,
    });
    const requests: string[] = [];
    await retryOfflineQueueEntry(
      deps.storage,
      selected.id,
      Date.now,
      VALID_CONFIG,
    );
    const summary = await flushOfflineQueue({
      ...deps,
      config: VALID_CONFIG,
      entryId: selected.id,
      force: true,
      fetchImpl: async (url) => {
        requests.push(url);
        return Response.json({
          capture: {
            spaceId: VALID_CONFIG.spaceId,
            id: EVENT_ID,
            state: "completed",
            resultDocumentId: DOCUMENT_ID,
          },
          jobQueued: false,
        });
      },
    });
    expect(requests).toEqual([`${VALID_CONFIG.apiBaseUrl}/v1/captures/retry`]);
    expect(summary.completed).toBe(1);
    expect(await readOfflineQueue(deps.storage)).toEqual([other]);
  });

  test("[control:queue-result] a completed page keeps the submitted duplicate and Inbox result", async () => {
    const deps = queueStores();
    const pending = await enqueuePageCapture(deps, {
      ...PAGE,
      projectId: PROJECT_ID,
      captureEventId: EVENT_ID,
      initialStatus: "polling",
      duplicate: true,
      resolvedToInbox: true,
    });
    const summary = await flushOfflineQueue({
      ...deps,
      config: VALID_CONFIG,
      fetchImpl: async () =>
        Response.json({
          capture: {
            spaceId: VALID_CONFIG.spaceId,
            id: EVENT_ID,
            state: "completed",
            resultDocumentId: DOCUMENT_ID,
          },
        }),
    });
    expect(summary.completed).toBe(1);
    expect(await readQueueReceipts(deps.storage, VALID_CONFIG)).toEqual([
      {
        url: PAGE.url,
        queueEntryId: pending.id,
        pageRequest: { key: pending.idempotencyKey, mode: "url_only" },
        projectId: null,
        documentId: DOCUMENT_ID,
        highlightId: null,
        captureEventId: EVENT_ID,
        duplicate: true,
        resolvedToInbox: true,
      },
    ]);
  });

  test("pause and resume affect only the active host and Space", async () => {
    for (const status of [401, 402]) {
      const deps = queueStores();
      const { storage } = deps;
      const mine = await enqueuePageCapture(deps, PAGE);
      const foreign = await enqueuePageCapture(deps, {
        ...PAGE,
        ownerSpaceId: "space-b",
      });
      const other = await enqueuePageCapture(deps, {
        ...PAGE,
        ownerApiBaseUrl: "https://other.invalid",
      });
      const second = await enqueuePageCapture(deps, PAGE);
      const configB = { ...VALID_CONFIG, spaceId: "space-b" };
      const requests: string[] = [];
      const fetchImpl: FetchLike = async (url) => {
        requests.push(url);
        return Response.json({}, { status });
      };
      const pausedStatus = status === 401 ? "paused_auth" : "paused_lapsed";
      const resume =
        status === 401
          ? resumeAuthPausedQueueEntries
          : resumeLapsedPausedQueueEntries;
      await flushOfflineQueue({ ...deps, config: VALID_CONFIG, fetchImpl });
      expect(await readOfflineQueue(storage)).toEqual([
        expect.objectContaining({ id: mine.id, status: pausedStatus }),
        foreign,
        other,
        expect.objectContaining({ id: second.id, status: pausedStatus }),
      ]);
      await deps.storage.set({ [STORAGE_KEY_CONFIG]: configB });
      await flushOfflineQueue({ ...deps, config: configB, fetchImpl });
      expect(requests).toEqual(
        Array(2).fill(`${VALID_CONFIG.apiBaseUrl}/v1/captures/page`),
      );
      await storage.set({ [STORAGE_KEY_CONFIG]: VALID_CONFIG });
      expect(await resume(storage, Date.now, VALID_CONFIG)).toBe(2);
      expect(
        (await readOfflineQueue(storage)).map((entry) => entry.status),
      ).toEqual(["pending", pausedStatus, "pending", "pending"]);
    }
  });

  test("disconnection and token expiry leave unrelated entries intact", async () => {
    const deps = queueStores();
    const foreign = await enqueuePageCapture(deps, {
      ...PAGE,
      ownerSpaceId: "space-b",
    });
    const mine = await enqueuePageCapture(deps, PAGE);
    await flushOfflineQueue({ ...deps, config: null });
    expect(await readOfflineQueue(deps.storage)).toEqual([foreign, mine]);
    await flushOfflineQueue({
      ...deps,
      config: { ...VALID_CONFIG, authStatus: "expired" },
    });
    expect(await readOfflineQueue(deps.storage)).toEqual([
      foreign,
      expect.objectContaining({ id: mine.id, status: "paused_auth" }),
    ]);
  });

  test("an unsuccessful Space lookup never sends unresolved work", async () => {
    const deps = queueStores();
    const entry = await enqueuePageCapture(deps, {
      ...PAGE,
      ownerSpaceId: null,
    });
    const config = { ...VALID_CONFIG, spaceId: null };
    await deps.storage.set({ [STORAGE_KEY_CONFIG]: config });
    const requests: string[] = [];
    await flushOfflineQueue({
      ...deps,
      config,
      force: true,
      fetchImpl: async (url) => {
        requests.push(url);
        return Response.json({}, { status: 503 });
      },
    });
    expect(requests).toEqual([`${VALID_CONFIG.apiBaseUrl}/v1/space/me`]);
    expect(await readOfflineQueue(deps.storage)).toEqual([entry]);
    await flushOfflineQueue({
      ...deps,
      config,
      fetchImpl: async (url) => {
        requests.push(url);
        return url.endsWith("/space/me")
          ? Response.json({
              id: VALID_CONFIG.spaceId,
              name: null,
              plan: "trial",
              inboxSlug: "inbox",
            })
          : Response.json({}, { status: 503 });
      },
    });
    expect(requests.map((url) => new URL(url).pathname)).toEqual([
      "/v1/space/me",
      "/v1/space/me",
      "/v1/captures/page",
    ]);
    expect((await readOfflineQueue(deps.storage))[0]?.ownerSpaceId).toBe(
      VALID_CONFIG.spaceId,
    );
  });

  test("an old Space lookup cannot replace the new connection or send a stale request", async () => {
    const deps = queueStores();
    const { storage } = deps;
    const entry = await enqueuePageCapture(deps, PAGE);
    const config = { ...VALID_CONFIG, spaceId: null };
    const newConfig = {
      ...VALID_CONFIG,
      tokenId: "token-b",
      token: "token-b",
      spaceId: "space-b",
    };
    await storage.set({ [STORAGE_KEY_CONFIG]: config });
    const requests: string[] = [];
    await flushOfflineQueue({
      ...deps,
      config,
      fetchImpl: async (url) => {
        requests.push(url);
        await storage.set({ [STORAGE_KEY_CONFIG]: newConfig });
        return Response.json({
          id: VALID_CONFIG.spaceId,
          name: null,
          plan: "trial",
          inboxSlug: "inbox",
        });
      },
    });
    expect(requests).toEqual([`${VALID_CONFIG.apiBaseUrl}/v1/space/me`]);
    expect(await readExtensionConfig(storage)).toEqual(newConfig);
    expect(await readOfflineQueue(storage)).toEqual([entry]);
  });

  test("detail, retry and retry conflict reject another Capture Event and stop on discard", async () => {
    for (const source of ["detail", "retry", "conflict"]) {
      for (const state of ["completed", "discarded", "processing", "failed"]) {
        const deps = queueStores();
        const entry = await enqueuePageCapture(deps, {
          ...PAGE,
          captureEventId: EVENT_ID,
          initialStatus: "polling",
          serverCaptureFailed: source !== "detail",
          highlightText: "Only this passage",
        });
        const requests: string[] = [];
        const flush = () =>
          flushOfflineQueue({
            ...deps,
            config: VALID_CONFIG,
            force: true,
            fetchImpl: async (url) => {
              requests.push(new URL(url).pathname);
              if (source === "conflict" && url.endsWith("/retry"))
                return Response.json({}, { status: 409 });
              return Response.json({
                capture: {
                  spaceId: VALID_CONFIG.spaceId,
                  id:
                    state === "completed"
                      ? "4da99a56-176d-433c-ba46-fdc321d54b2c"
                      : EVENT_ID,
                  state,
                  resultDocumentId: DOCUMENT_ID,
                },
                jobQueued: true,
              });
            },
          });
        await flush();
        const retry = "/v1/captures/retry";
        const detail = "/v1/captures/detail";
        const expected =
          source === "conflict"
            ? [retry, detail]
            : [source === "retry" ? retry : detail];
        expect(requests).toEqual(expected);
        const [pending] = await readOfflineQueue(deps.storage);
        expect(pending).toMatchObject({
          captureEventId: EVENT_ID,
          documentId: null,
          status: state === "processing" ? "polling" : "failed",
          serverCaptureFailed: state === "failed",
          discarded: state === "discarded",
        });
        if (state === "discarded") {
          expect(
            await retryOfflineQueueEntry(
              deps.storage,
              entry.id,
              Date.now,
              VALID_CONFIG,
            ),
          ).toBe(false);
          await flush();
          expect(requests).toEqual(expected);
          expect(
            await discardOfflineQueueEntry(deps, entry.id, VALID_CONFIG),
          ).toBe(true);
        }
      }
    }
  });

  test("polls pending work once per flush up to the attempt limit and resumes by ID", async () => {
    const deps = queueStores();
    const entry = await enqueuePageCapture(deps, {
      ...PAGE,
      captureEventId: EVENT_ID,
      initialStatus: "polling",
    });
    const requests: string[] = [];
    const flush = () =>
      flushOfflineQueue({
        ...deps,
        config: VALID_CONFIG,
        force: true,
        fetchImpl: async (url) => {
          requests.push(url);
          return Response.json({
            capture: {
              spaceId: VALID_CONFIG.spaceId,
              id: EVENT_ID,
              state:
                requests.length > entry.maxAttempts
                  ? "completed"
                  : "processing",
              resultDocumentId: DOCUMENT_ID,
            },
          });
        },
      });
    for (let i = 0; i <= entry.maxAttempts; i++) await flush();
    const detailUrl = `${VALID_CONFIG.apiBaseUrl}/v1/captures/detail?id=${EVENT_ID}`;
    expect(requests).toEqual(Array(entry.maxAttempts).fill(detailUrl));
    expect((await readOfflineQueue(deps.storage))[0]).toMatchObject({
      status: "failed",
      attempts: entry.maxAttempts,
      documentId: null,
      serverCaptureFailed: false,
    });
    expect(
      await retryOfflineQueueEntry(
        deps.storage,
        entry.id,
        Date.now,
        VALID_CONFIG,
      ),
    ).toBe(true);
    expect((await flush()).completed).toBe(1);
    expect(requests).toEqual(Array(entry.maxAttempts + 1).fill(detailUrl));
  });

  test("a local discard during a detail request stops the linked Highlight", async () => {
    const deps = queueStores();
    const entry = await enqueuePageCapture(deps, {
      ...PAGE,
      captureEventId: EVENT_ID,
      highlightText: "Do not send",
    });
    const requests: string[] = [];
    await flushOfflineQueue({
      ...deps,
      config: VALID_CONFIG,
      fetchImpl: async (url) => {
        requests.push(new URL(url).pathname);
        await discardOfflineQueueEntry(deps, entry.id, VALID_CONFIG);
        return Response.json({
          capture: {
            spaceId: VALID_CONFIG.spaceId,
            id: EVENT_ID,
            state: "completed",
            resultDocumentId: DOCUMENT_ID,
          },
        });
      },
    });
    expect(requests).toEqual(["/v1/captures/detail"]);
    expect(await readOfflineQueue(deps.storage)).toEqual([]);
  });

  test("a linked Highlight on another Document cannot complete a queued save", async () => {
    for (const chained of [true, false]) {
      const deps = queueStores();
      const text = "Same text on two pages";
      const input = { ...PAGE, documentId: DOCUMENT_ID };
      const entry = chained
        ? await enqueuePageCapture(deps, {
            ...input,
            captureEventId: EVENT_ID,
            highlightText: text,
          })
        : await enqueueDocumentHighlight(deps, { ...input, text });
      const run = await flushOfflineQueue({
        ...deps,
        config: VALID_CONFIG,
        fetchImpl: async () =>
          Response.json({
            highlight: {
              id: "different",
              documentId: "another",
              text,
              note: null,
            },
            deduplicated: false,
            recallCardCreated: false,
          }),
      });
      expect(run.failed).toBe(1);
      expect(run.completedDocuments).toEqual([]);
      expect((await readOfflineQueue(deps.storage))[0]).toMatchObject({
        id: entry.id,
        documentId: DOCUMENT_ID,
        status: "failed",
        highlightText: text,
      });
    }
  });

  test("receipt history survives concurrent writers and keeps one result per event with only public fields", async () => {
    const storage = createMemoryStorage();
    const otherSpace = { ...VALID_CONFIG, spaceId: "space-b" };
    const otherHost = { ...VALID_CONFIG, apiBaseUrl: "https://other.invalid" };
    const receipt = {
      url: PAGE.url,
      projectId: PROJECT_ID,
      documentId: DOCUMENT_ID,
      highlightId: "linked",
      captureEventId: EVENT_ID,
      highlightCaptureEventId: "highlight-event",
      duplicate: false,
      resolvedToInbox: false,
    };
    const extra = {
      ...receipt,
      token: VALID_CONFIG.token,
      text: "private draft",
      note: "private note",
    };
    await Promise.all([
      recordQueueReceipt(storage, VALID_CONFIG, extra),
      recordQueueReceipt(storage, otherSpace, {
        ...receipt,
        highlightId: "foreign",
      }),
      recordQueueReceipt(storage, otherHost, {
        ...receipt,
        highlightId: "other-host",
      }),
      recordQueueReceipt(storage, VALID_CONFIG, extra),
    ]);
    expect(
      await readQueueReceipts(storage, {
        ...VALID_CONFIG,
        apiBaseUrl: VALID_CONFIG.apiBaseUrl + "/",
        tokenId: "new-token",
      }),
    ).toEqual([receipt]);
    expect(await readQueueReceipts(storage, otherSpace)).toEqual([
      { ...receipt, highlightId: "foreign" },
    ]);
    expect(await readQueueReceipts(storage, otherHost)).toEqual([
      { ...receipt, highlightId: "other-host" },
    ]);
    const before = await storage.get(STORAGE_KEY_RECEIPTS);
    const raw = JSON.stringify(before);
    for (const value of [
      VALID_CONFIG.token,
      "token-a",
      extra.text,
      extra.note,
    ]) {
      expect(raw).not.toContain(value);
    }
    const unresolved = { ...VALID_CONFIG, spaceId: null };
    await recordQueueReceipt(storage, unresolved, extra);
    expect(await readQueueReceipts(storage, unresolved)).toEqual([]);
    expect(await storage.get(STORAGE_KEY_RECEIPTS)).toEqual(before);
    for (let i = 0; i < 21; i++) {
      await recordQueueReceipt(storage, VALID_CONFIG, {
        ...receipt,
        captureEventId: String(i),
      });
    }
    expect(
      (await readQueueReceipts(storage, VALID_CONFIG)).map(
        (item) => item.captureEventId,
      ),
    ).toEqual(Array.from({ length: 20 }, (_, index) => String(20 - index)));
  });

  test("standalone and linked results keep the returned Highlight IDs for the same words", async () => {
    const deps = queueStores();
    const text = "One passage";
    const note = "Never copy this note";
    const standalone = await enqueueStandaloneHighlight(deps, {
      ...PAGE,
      text,
      note,
      projectId: PROJECT_ID,
    });
    const linked = await enqueueDocumentHighlight(deps, {
      ...PAGE,
      text,
      note,
      documentId: DOCUMENT_ID,
    });
    const result = await flushOfflineQueue({
      ...deps,
      config: VALID_CONFIG,
      fetchImpl: async (url) =>
        url.endsWith("/standalone")
          ? Response.json({
              highlight: { id: "standalone", text, note },
              deduplicated: true,
              captureEventId: EVENT_ID,
            })
          : Response.json({
              highlight: { id: "linked", documentId: DOCUMENT_ID, text, note },
              deduplicated: false,
              recallCardCreated: false,
            }),
    });
    expect(result.completed).toBe(2);
    expect(await readQueueReceipts(deps.storage, VALID_CONFIG)).toEqual([
      {
        url: PAGE.url,
        projectId: null,
        documentId: DOCUMENT_ID,
        highlightId: "linked",
        queueEntryId: linked.id,
        captureEventId: null,
        duplicate: false,
        resolvedToInbox: false,
      },
      {
        url: PAGE.url,
        projectId: PROJECT_ID,
        documentId: null,
        highlightId: "standalone",
        queueEntryId: standalone.id,
        captureEventId: EVENT_ID,
        duplicate: true,
        resolvedToInbox: false,
      },
    ]);
    expect(
      JSON.stringify(await deps.storage.get(STORAGE_KEY_RECEIPTS)),
    ).not.toContain(note);
  });

  test("[control:queue-local-retry] a receipt storage failure repeats only the local write for a saved Highlight", async () => {
    const storage = failFirstReceiptWrite();
    const deps = { storage, payloadStore: createMemoryPayloadStore() };
    const text = "One submission";
    const queued = await enqueueStandaloneHighlight(deps, { ...PAGE, text });
    const requests: string[] = [];
    const flush = () =>
      flushOfflineQueue({
        ...deps,
        config: VALID_CONFIG,
        force: true,
        fetchImpl: async (url) => {
          requests.push(new URL(url).pathname);
          return Response.json({
            highlight: { id: "saved", text, note: null },
            captureEventId: EVENT_ID,
            deduplicated: false,
          });
        },
      });
    expect((await flush()).retried).toBe(1);
    expect(await readQueueReceipts(storage, VALID_CONFIG)).toEqual([]);
    expect((await flush()).completed).toBe(1);
    expect(requests).toEqual(["/v1/highlights/standalone"]);
    expect(await readOfflineQueue(storage)).toEqual([]);
    expect(await readQueueReceipts(storage, VALID_CONFIG)).toEqual([
      {
        url: PAGE.url,
        queueEntryId: queued.id,
        documentId: null,
        captureEventId: EVENT_ID,
        projectId: null,
        highlightId: "saved",
        duplicate: false,
        resolvedToInbox: false,
      },
    ]);
  });

  test("a receipt write failure leaves the event ready for recovery with the original destination", async () => {
    const storage = failFirstReceiptWrite();
    const deps = { storage, payloadStore: createMemoryPayloadStore() };
    const queued = await enqueuePageCapture(deps, {
      ...PAGE,
      projectId: PROJECT_ID,
    });
    const requests: string[] = [];
    const flush = () =>
      flushOfflineQueue({
        ...deps,
        config: VALID_CONFIG,
        force: true,
        fetchImpl: async (url) => {
          requests.push(new URL(url).pathname);
          return Response.json({
            captureEventId: EVENT_ID,
            documentId: DOCUMENT_ID,
            uploadId: null,
            mode: "url_only",
            duplicate: true,
            jobQueued: false,
            resolvedToInbox: true,
          });
        },
      });
    expect((await flush()).retried).toBe(1);
    expect(await readQueueReceipts(storage, VALID_CONFIG)).toEqual([]);
    expect((await readOfflineQueue(storage))[0]).toMatchObject({
      documentId: DOCUMENT_ID,
      captureEventId: EVENT_ID,
      duplicate: true,
      resolvedToInbox: true,
      lastError: "Storage full",
    });
    expect((await flush()).completed).toBe(1);
    expect(requests).toEqual(["/v1/captures/page"]);
    expect(await readOfflineQueue(storage)).toEqual([]);
    expect(await readQueueReceipts(storage, VALID_CONFIG)).toEqual([
      {
        url: PAGE.url,
        queueEntryId: queued.id,
        pageRequest: { key: queued.idempotencyKey, mode: "url_only" },
        documentId: DOCUMENT_ID,
        captureEventId: EVENT_ID,
        projectId: null,
        highlightId: null,
        duplicate: true,
        resolvedToInbox: true,
      },
    ]);
  });

  test("switching Spaces during extraction stops further delivery and keeps progress for the original Space", async () => {
    const deps = queueStores();
    const { storage } = deps;
    const next = {
      ...VALID_CONFIG,
      token: "new-token",
      tokenId: "id-b",
      spaceId: "space-b",
    };
    await storage.set({ [STORAGE_KEY_CONFIG]: VALID_CONFIG });
    const entry = await enqueuePageCapture(deps, {
      ...PAGE,
      captureEventId: EVENT_ID,
      highlightText: "Share only with A",
    });
    const requests: string[] = [];
    const flush = () =>
      flushOfflineQueue({
        ...deps,
        config: VALID_CONFIG,
        force: true,
        fetchImpl: async (url) => {
          requests.push(new URL(url).pathname);
          if (url.endsWith("/highlights")) {
            return Response.json({
              highlight: {
                id: "linked",
                documentId: DOCUMENT_ID,
                text: "Share only with A",
                note: null,
              },
              deduplicated: false,
              recallCardCreated: false,
            });
          }
          await storage.set({ [STORAGE_KEY_CONFIG]: next });
          return Response.json({
            capture: {
              spaceId: VALID_CONFIG.spaceId,
              id: EVENT_ID,
              state: "completed",
              resultDocumentId: DOCUMENT_ID,
            },
          });
        },
      });
    expect((await flush()).completed).toBe(0);
    expect((await flush()).completed).toBe(0);
    expect(requests).toEqual(["/v1/captures/detail"]);
    expect((await readOfflineQueue(storage))[0]).toMatchObject({
      id: entry.id,
      ownerSpaceId: VALID_CONFIG.spaceId,
      documentId: DOCUMENT_ID,
    });
    await storage.set({ [STORAGE_KEY_CONFIG]: VALID_CONFIG });
    expect((await flush()).completed).toBe(1);
    expect(requests).toEqual(["/v1/captures/detail", "/v1/highlights"]);
    expect(await readQueueReceipts(storage, next)).toEqual([]);
    expect(
      (await readQueueReceipts(storage, VALID_CONFIG))[0]?.highlightId,
    ).toBe("linked");
  });

  test("an unreadable legacy row cannot erase another owner's valid queue or lose its own payload", async () => {
    const deps = queueStores();
    const foreign = await enqueuePageCapture(deps, {
      ...PAGE,
      ownerSpaceId: "space-b",
    });
    const legacy = {
      id: "legacy",
      payloadBlobKey: "html:old",
      status: "unknown",
    };
    await deps.storage.set({ [STORAGE_KEY_OFFLINE_QUEUE]: [legacy, foreign] });
    const mine = await enqueuePageCapture(deps, PAGE);
    expect(await readOfflineQueue(deps.storage)).toEqual([foreign, mine]);
    expect(await discardOfflineQueueEntry(deps, mine.id, VALID_CONFIG)).toBe(
      true,
    );
    expect(await deps.storage.get(STORAGE_KEY_OFFLINE_QUEUE)).toEqual({
      [STORAGE_KEY_OFFLINE_QUEUE]: [legacy, foreign],
    });
  });

  test("a missing HTML payload cannot change a retry to a URL-only request", async () => {
    const deps = queueStores();
    const entry = await enqueuePageCapture(deps, {
      ...PAGE,
      mode: "page_as_seen",
      html: "<p>private</p>",
    });
    const key = entry.payloadBlobKey;
    if (!key) throw new Error("The clip must have an HTML payload.");
    const html = await deps.payloadStore.get(key);
    if (!html) throw new Error("The HTML payload must exist.");
    await deps.payloadStore.delete(key);
    const sent: unknown[] = [];
    const flush = () =>
      flushOfflineQueue({
        ...deps,
        config: VALID_CONFIG,
        fetchImpl: async (_url, init) => {
          sent.push(JSON.parse(String(init?.body)));
          return Response.json({
            captureEventId: EVENT_ID,
            documentId: DOCUMENT_ID,
            uploadId: null,
            mode: "page_as_seen",
            duplicate: true,
            jobQueued: false,
            resolvedToInbox: false,
          });
        },
      });
    expect((await flush()).failed).toBe(1);
    expect(sent).toEqual([]);
    await deps.payloadStore.put(key, html);
    await retryOfflineQueueEntry(
      deps.storage,
      entry.id,
      Date.now,
      VALID_CONFIG,
    );
    expect((await flush()).completed).toBe(1);
    expect(sent).toEqual([
      expect.objectContaining({
        mode: "page_as_seen",
        html: "<p>private</p>",
        idempotencyKey: entry.idempotencyKey,
      }),
    ]);
  });

  test("a stale owner cannot retry or discard after another connection takes over", async () => {
    const deps = queueStores();
    const { storage } = deps;
    const entry = await enqueuePageCapture(deps, {
      ...PAGE,
      initialStatus: "failed",
    });
    await storage.set({
      [STORAGE_KEY_CONFIG]: {
        ...VALID_CONFIG,
        spaceId: "space-b",
        tokenId: "token-b",
        token: "token-b",
      },
    });
    expect(
      await retryOfflineQueueEntry(storage, entry.id, Date.now, VALID_CONFIG),
    ).toBe(false);
    expect(await discardOfflineQueueEntry(deps, entry.id, VALID_CONFIG)).toBe(
      false,
    );
    expect(await readOfflineQueue(storage)).toEqual([entry]);
    await storage.set({ [STORAGE_KEY_CONFIG]: VALID_CONFIG });
    expect(
      await retryOfflineQueueEntry(storage, entry.id, Date.now, VALID_CONFIG),
    ).toBe(true);
    expect(await discardOfflineQueueEntry(deps, entry.id, VALID_CONFIG)).toBe(
      true,
    );
  });
});

test("Disconnect invalidates a captured config before a flush can start [control:queue-disconnect]", async () => {
  const deps = queueStores();
  const entry = await enqueuePageCapture(deps, PAGE);
  await deps.storage.remove(STORAGE_KEY_CONFIG);
  const calls: string[] = [];
  await flushOfflineQueue({
    ...deps,
    config: VALID_CONFIG,
    fetchImpl: async (url) => {
      calls.push(url);
      return Response.json({}, { status: 503 });
    },
  });
  expect(calls).toEqual([]);
  expect(await readOfflineQueue(deps.storage)).toEqual([entry]);
});

test("Disconnect removes all work and reports an undeleted page even when the first deletion fails [control:disconnect-payload]", async () => {
  const { storage, payloadStore } = queueStores();
  const keys: string[] = [];
  for (const text of ["First", "Second"]) {
    const entry = await enqueuePageCapture(
      { storage, payloadStore },
      { ...PAGE, mode: "page_as_seen", html: text, highlightText: text },
    );
    if (!entry.payloadBlobKey) throw Error("Missing page copy");
    keys.push(entry.payloadBlobKey);
  }
  await storage.set({
    [STORAGE_KEY_PROJECTS_CACHE]: { projects: [] },
    [STORAGE_KEY_PREFERENCES]: { lastProjectId: PROJECT_ID },
    [STORAGE_KEY_RECEIPTS]: [{ url: PAGE.url }],
  });
  const attempts: string[] = [];
  const result = await disconnectExtension({
    storage,
    payloadStore: {
      ...payloadStore,
      async delete(key) {
        attempts.push(key);
        if (attempts.length === 1) throw Error("IndexedDB delete failed");
        await payloadStore.delete(key);
      },
    },
  });
  expect(attempts).toEqual(keys);
  expect(result).toEqual({ undeletedPages: 1 });
  await recordQueueReceipt(storage, VALID_CONFIG, {
    url: PAGE.url,
    projectId: null,
    documentId: DOCUMENT_ID,
    highlightId: null,
    captureEventId: EVENT_ID,
    duplicate: false,
    resolvedToInbox: true,
  });
  expect(
    await storage.get([
      STORAGE_KEY_CONFIG,
      STORAGE_KEY_OFFLINE_QUEUE,
      STORAGE_KEY_PROJECTS_CACHE,
      STORAGE_KEY_PREFERENCES,
      STORAGE_KEY_RECEIPTS,
    ]),
  ).toEqual({});
  await storage.set({ [STORAGE_KEY_CONFIG]: VALID_CONFIG });
  expect(await readOfflineQueue(storage)).toEqual([]);
});
