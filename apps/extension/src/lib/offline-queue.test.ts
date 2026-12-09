import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { readExtensionConfig } from "./auth";
import type { ExtensionConfig, FetchLike } from "./clipper";
import {
  computeQueueBackoffMs,
  createMemoryPayloadStore,
  discardOfflineQueueEntry,
  enqueuePageCapture,
  enqueueStandaloneHighlight,
  flushOfflineQueue,
  gzipCompressText,
  gzipDecompressText,
  type QueuePayloadStore,
  purgeForeignOfflineQueueEntries,
  readOfflineQueue,
  resumeAuthPausedQueueEntries,
  retryOfflineQueueEntry,
} from "./offline-queue";

function createMemoryStorage(): WebExtStorageArea {
  const store = new Map<string, unknown>();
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

const VALID_CONFIG: ExtensionConfig = {
  apiBaseUrl: "https://api.almetia.com",
  token: "alm_pat_queue_test_token",
  expiresAt: "2027-06-01T00:00:00.000Z",
  authStatus: "valid",
};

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
      await resumeAuthPausedQueueEntries(storage, () => 1_700_000_000_500),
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

    expect(await retryOfflineQueueEntry(storage, entry.id)).toBe(true);
    expect((await readOfflineQueue(storage))[0]?.status).toBe("pending");

    expect(
      await discardOfflineQueueEntry({ storage, payloadStore }, entry.id),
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

    await retryOfflineQueueEntry(storage, entry.id, () => 1_700_000_005_000);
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
        url: "https://example.invalid/one",
        text: "First standalone quote",
      },
    );
    const second = await enqueueStandaloneHighlight(
      { storage, nowMs: () => 1_700_000_000_001 },
      {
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
          await discardOfflineQueueEntry({ storage, payloadStore }, second.id);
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

  test("checkpoints successful transcript attachment so retrying a transient Highlight failure does not re-attach transcript", async () => {
    const storage = createMemoryStorage();
    const payloadStore = createMemoryPayloadStore();
    await storage.set({ almetia_clipper_config_v1: VALID_CONFIG });

    const captureId = "aaaaaaaa-7777-4777-8777-777777777777";
    const docId = "bbbbbbbb-8888-4888-8888-888888888888";

    await enqueuePageCapture(
      { storage, payloadStore, nowMs: () => 1_700_000_000_000 },
      {
        url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        title: "Lecture Video",
        mode: "url_only",
        captureEventId: captureId,
        initialStatus: "polling",
        transcriptText: "00:00 Welcome to the lecture on memory.",
        highlightText: "Welcome to the lecture on memory.",
      },
    );

    let transcriptCalls = 0;
    let highlightCalls = 0;
    const fakeFetch: FetchLike = async (url) => {
      if (url.includes("/v1/captures/detail")) {
        return new Response(
          JSON.stringify({
            capture: {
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
        if (highlightCalls === 1) {
          return new Response(
            JSON.stringify({ error: { message: "Temporary 503" } }),
            { status: 503, headers: { "content-type": "application/json" } },
          );
        }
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
  });

  test("retains unresolved-space queued entries on reconnect without cross-Space auto-flush and backfills same-token ownership", async () => {
    const storage = createMemoryStorage();
    const payloadStore = createMemoryPayloadStore();
    const reconnectedConfig: ExtensionConfig = {
      ...VALID_CONFIG,
      tokenId: "tok-reconnected",
      spaceId: "space-a",
      spaceName: "Space A",
    };

    const unresolvedFromPriorToken = await enqueuePageCapture(
      { storage, payloadStore, nowMs: () => 1_700_000_000_000 },
      {
        url: "https://example.invalid/unresolved-prior-token",
        title: "Unresolved Prior Token Page",
        mode: "page_as_seen",
        html: "<article><p>Saved before /v1/space/me succeeded</p></article>",
        ownerSpaceId: null,
        ownerTokenId: "tok-prior",
        ownerApiBaseUrl: "https://api.almetia.com",
      },
    );
    const unresolvedFromSameToken = await enqueuePageCapture(
      { storage, payloadStore, nowMs: () => 1_700_000_000_001 },
      {
        url: "https://example.invalid/unresolved-same-token",
        title: "Unresolved Same Token Page",
        mode: "page_as_seen",
        html: "<article><p>Saved under same token</p></article>",
        ownerSpaceId: null,
        ownerTokenId: "tok-reconnected",
        ownerApiBaseUrl: "https://api.almetia.com",
      },
    );
    const foreignSpace = await enqueuePageCapture(
      { storage, payloadStore, nowMs: () => 1_700_000_000_002 },
      {
        url: "https://example.invalid/foreign-space",
        title: "Foreign Space Page",
        mode: "page_as_seen",
        html: "<article><p>Space B private</p></article>",
        ownerSpaceId: "space-b",
        ownerApiBaseUrl: "https://api.almetia.com",
      },
    );
    const foreignOrigin = await enqueuePageCapture(
      { storage, payloadStore, nowMs: () => 1_700_000_000_003 },
      {
        url: "https://example.invalid/foreign-origin",
        title: "Foreign Origin Page",
        mode: "page_as_seen",
        html: "<article><p>Other server private</p></article>",
        ownerSpaceId: null,
        ownerApiBaseUrl: "https://other.almetia.com",
      },
    );

    const purgedCount = await purgeForeignOfflineQueueEntries(
      { storage, payloadStore },
      reconnectedConfig,
    );
    expect(purgedCount).toBe(2);

    const remaining = await readOfflineQueue(storage);
    expect(remaining.map((entry) => entry.id)).toEqual([
      unresolvedFromPriorToken.id,
      unresolvedFromSameToken.id,
    ]);
    expect(remaining[0]?.status).toBe("paused_auth");
    expect(remaining[1]?.ownerSpaceId).toBe("space-a");
    expect(
      unresolvedFromPriorToken.payloadBlobKey !== null
        ? await payloadStore.get(unresolvedFromPriorToken.payloadBlobKey)
        : null,
    ).not.toBeNull();
    expect(
      foreignSpace.payloadBlobKey !== null
        ? await payloadStore.get(foreignSpace.payloadBlobKey)
        : null,
    ).toBeNull();
    expect(
      foreignOrigin.payloadBlobKey !== null
        ? await payloadStore.get(foreignOrigin.payloadBlobKey)
        : null,
    ).toBeNull();

    const docId = "dddddddd-1111-4111-8111-111111111111";
    const deliveredUrls: string[] = [];
    const fakeFetch: FetchLike = async (url, init) => {
      if (url.endsWith("/v1/captures/page")) {
        const parsed = z
          .object({ url: z.string() })
          .parse(
            typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
          );
        deliveredUrls.push(parsed.url);
        return new Response(
          JSON.stringify({
            captureEventId: "eeeeeeee-2222-4222-8222-222222222222",
            documentId: docId,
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

    const autoFlush = await flushOfflineQueue({
      config: reconnectedConfig,
      storage,
      payloadStore,
      fetchImpl: fakeFetch,
      nowMs: () => 1_700_000_005_000,
    });
    expect(autoFlush.completed).toBe(1);
    expect(autoFlush.remaining).toBe(1);
    expect(deliveredUrls).toEqual([
      "https://example.invalid/unresolved-same-token",
    ]);

    const retried = await retryOfflineQueueEntry(
      storage,
      unresolvedFromPriorToken.id,
      () => 1_700_000_006_000,
      reconnectedConfig,
    );
    expect(retried).toBe(true);

    const manualFlush = await flushOfflineQueue({
      config: reconnectedConfig,
      storage,
      payloadStore,
      fetchImpl: fakeFetch,
      force: true,
      nowMs: () => 1_700_000_006_000,
    });
    expect(manualFlush.completed).toBe(1);
    expect(manualFlush.remaining).toBe(0);
    expect(deliveredUrls).toEqual([
      "https://example.invalid/unresolved-same-token",
      "https://example.invalid/unresolved-prior-token",
    ]);
  });
});
