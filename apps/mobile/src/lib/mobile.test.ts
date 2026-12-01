import { describe, expect, test } from "bun:test";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { z } from "zod";
import {
  createChunkedSecureStorage,
  performMobileLocalWipe,
  performMobileSignOut,
  performMobileSpaceSwitch,
  type SecureStoreBackend,
} from "./auth/sign-out";
import {
  flushOutbox,
  pullMobileDelta,
  queueOfflineHighlight,
  queueOfflineReview,
  runActiveMobileSpaceSync,
  syncMobileSpace,
} from "./mobile-sync";
import {
  captureSharedLink,
  extractSharedUrl,
  extractShareIntentText,
  saveShare,
} from "./share-capture";
import {
  buildDailyRecallWidgetProps,
  clearDailyRecallWidget,
  type DailyRecallWidgetProps,
  SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS,
} from "./widget-props";

describe("@almetia/mobile offline sync, share capture, and widget props", () => {
  test("extracts clean HTTP/HTTPS URL and optional title from Safari shared text", () => {
    const parsed = extractSharedUrl(
      "On Metis and Craft https://almetia.com/essays/metis.",
    );
    expect(parsed).toEqual({
      url: "https://almetia.com/essays/metis",
      title: "On Metis and Craft",
    });
    expect(extractSharedUrl("plain text with no link")).toBeNull();
    expect(
      extractShareIntentText({
        webUrl: "https://almetia.com/essays/metis",
        text: null,
        meta: { title: "On Metis" },
      }),
    ).toBe("On Metis https://almetia.com/essays/metis");
    expect(
      extractShareIntentText({
        webUrl: null,
        text: "Shared note https://almetia.com/note",
      }),
    ).toBe("Shared note https://almetia.com/note");
  });

  test("queues offline share and Highlight writes and flushes once on reconnect [control:mobile-outbox-flush]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    // Simulate airplane mode on share capture
    const shareRes = await captureSharedLink({
      rawText: "Great read https://almetia.com/offline-essay",
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-mobile",
      fetchFn: async () => {
        throw new Error("Network offline");
      },
    });
    expect(shareRes.mode).toBe("queued_offline");

    queueOfflineHighlight(store, {
      id: "hl-offline-1",
      documentId: "11111111-1111-4111-8111-111111111111",
      text: "Offline reading works seamlessly with local SQLite.",
    });
    expect(store.listOutbox().length).toBe(2);

    // Reconnect and sync
    const postedOps: { clientOpId: string; kind: string }[] = [];
    const PushRequestSchema = z.object({
      ops: z.array(
        z.object({
          clientOpId: z.string(),
          kind: z.string(),
        }),
      ),
    });
    const syncRes = await syncMobileSpace({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-mobile",
      nowIso: "2026-11-29T12:00:00.000Z",
      fetchFn: async (url, init) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-1" }), {
            status: 200,
          });
        }
        if (url.includes("/v1/sync/push")) {
          const parsed =
            typeof init?.body === "string"
              ? PushRequestSchema.parse(JSON.parse(init.body))
              : { ops: [] };
          postedOps.push(...parsed.ops);
          return new Response(
            JSON.stringify({
              results: parsed.ops.map((op) => ({
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "applied",
                replayed: false,
              })),
              serverTime: "2026-11-29T12:00:00.000Z",
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            cursorSeq: 7,
            hasMore: false,
            documents: [
              {
                id: "11111111-1111-4111-8111-111111111111",
                spaceId: "space-1",
                kind: "web",
                title: "Offline Craft",
                author: null,
                canonicalUrl: "https://almetia.com/offline-essay",
                readingStatus: "archived",
                brainStatus: "evergreen",
                fetchStatus: "ready",
                readingProgress: 0.4,
                syncSeq: 5,
                updatedAt: "2026-11-29T11:00:00.000Z",
                deletedAt: null,
              },
            ],
            snapshots: [],
            highlights: [
              {
                id: "hl-1",
                spaceId: "space-1",
                documentId: "11111111-1111-4111-8111-111111111111",
                text: "Offline reading works seamlessly with local SQLite.",
                note: null,
                color: "amber",
                locationStart: null,
                contentHash: "hash-offline-1",
                syncSeq: 6,
                updatedAt: "2026-11-29T11:01:00.000Z",
                deletedAt: null,
              },
            ],
            recallCards: [
              {
                id: "card-1",
                spaceId: "space-1",
                highlightId: "hl-1",
                mode: "cloze",
                front: "Offline reading works with {{c1::local SQLite}}.",
                back: "local SQLite",
                dueAt: "2026-11-29T09:00:00.000Z",
                reps: 0,
                muted: false,
                syncSeq: 7,
                updatedAt: "2026-11-29T11:02:00.000Z",
                deletedAt: null,
              },
            ],
            notes: [],
            learningEnrolments: [
              {
                id: "enr-1",
                spaceId: "space-1",
                highlightId: "hl-1",
                noteId: null,
                status: "active",
                enrolledAt: "2026-11-29T11:02:00.000Z",
                syncSeq: 7,
                syncXid: 0,
                updatedAt: "2026-11-29T11:02:00.000Z",
                deletedAt: null,
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    expect(postedOps.map((op) => op.kind)).toEqual([
      "capture.create",
      "highlight.create",
    ]);
    expect(syncRes.flushedCount).toBe(2);
    expect(store.listOutbox().length).toBe(0);
    expect(syncRes.widgetProps).toEqual({
      kind: "due",
      dueCount: 1,
      nextFront: "Offline reading works with [...].",
      sourceTitle: "Offline Craft",
      deepLinkUrl:
        "almetia://recall?source=widget&subjectKind=highlight&subjectId=hl-1",
    });

    expect(buildDailyRecallWidgetProps([]).kind).toBe("clear");
    store.close();
  });

  test("classifies 400 failed, 401 sign-in required, 408/429/503 queued with bounded backoff, and isolates Spaces [control:outbox-replies]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-a");

    const nowIso = "2026-11-30T10:00:00.000Z";
    const batchUrls = [
      "https://almetia.com/bad-400",
      "https://almetia.com/unauth-401",
      "https://almetia.com/timeout-408",
      "https://almetia.com/rate-429",
      "https://almetia.com/down-503",
    ];

    for (const [idx, url] of batchUrls.entries()) {
      store.enqueueOutbox(
        `item-${idx}`,
        "save_url",
        { url },
        { spaceId: "space-a", createdAtIso: `2026-11-30T09:0${idx}:00.000Z` },
      );
    }

    store.enqueueOutbox(
      "item-other-space",
      "save_url",
      { url: "https://almetia.com/space-b-only" },
      { spaceId: "space-b", createdAtIso: "2026-11-30T09:09:00.000Z" },
    );

    const PushCaptureBatchSchema = z.object({
      ops: z.array(
        z.object({
          clientOpId: z.string(),
          kind: z.literal("capture.create"),
          url: z.string(),
        }),
      ),
    });
    const sentUrls: string[] = [];
    const report = await flushOutbox({
      store,
      spaceId: "space-a",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-a",
      nowIso,
      fetchFn: async (url, init) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-a" }), {
            status: 200,
          });
        }
        const body =
          typeof init?.body === "string"
            ? PushCaptureBatchSchema.parse(JSON.parse(init.body))
            : { ops: [] };
        for (const op of body.ops) {
          sentUrls.push(op.url);
        }
        return new Response(
          JSON.stringify({
            results: body.ops.map((op) => {
              if (op.url === "https://almetia.com/bad-400") {
                return {
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "rejected",
                  replayed: false,
                  reason: "bad_request",
                  message: "HTTP 400: Status 400",
                };
              }
              return {
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "rejected",
                replayed: false,
                reason: "forbidden_scope",
                message: "Status 403",
              };
            }),
            serverTime: nowIso,
          }),
          { status: 200 },
        );
      },
    });

    expect(sentUrls).not.toContain("https://almetia.com/space-b-only");
    expect(report).toEqual({
      flushedCount: 0,
      failedCount: 1,
      queuedCount: 4,
      requiresSignIn: true,
    });

    const failed = store.listOutbox({ spaceId: "space-a", status: "failed" });
    expect(failed.length).toBe(1);
    expect(failed[0]?.id).toBe("item-0");
    expect(failed[0]?.error_reason).toContain("400");

    const queuedA = store.listOutbox({ spaceId: "space-a", status: "queued" });
    expect(queuedA.map((i) => i.id)).toEqual([
      "item-1",
      "item-2",
      "item-3",
      "item-4",
    ]);
    for (const item of queuedA) {
      expect(item.attempt_count).toBe(1);
      expect(item.next_attempt_at).not.toBeNull();
      expect((item.next_attempt_at ?? "") > nowIso).toBe(true);
    }

    for (const [offsetMin, status] of [
      [1, 401],
      [2, 408],
      [3, 429],
      [4, 503],
    ] as const) {
      const retryAt = `2026-11-30T10:0${offsetMin}:00.000Z`;
      const statusReport = await flushOutbox({
        store,
        spaceId: "space-a",
        apiBaseUrl: "http://api.local",
        authToken: "jwt-a",
        nowIso: retryAt,
        fetchFn: async (url) => {
          if (url.endsWith("/v1/space/me")) {
            return new Response(JSON.stringify({ id: "space-a" }), {
              status: 200,
            });
          }
          return new Response(
            JSON.stringify({ message: `Status ${String(status)}` }),
            {
              status,
              headers: status === 429 ? { "retry-after": "30" } : {},
            },
          );
        },
      });
      expect(statusReport.flushedCount).toBe(0);
      expect(statusReport.queuedCount).toBe(4);
      expect(statusReport.requiresSignIn).toBe(status === 401);
    }

    const immediateReflush = await flushOutbox({
      store,
      spaceId: "space-a",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-a",
      nowIso,
      fetchFn: async (url) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-a" }), {
            status: 200,
          });
        }
        return new Response("{}", { status: 200 });
      },
    });
    expect(immediateReflush.flushedCount).toBe(0);

    const share401 = await saveShare({
      rawText: "Needs Auth https://almetia.com/share-401",
      store,
      spaceId: "space-a",
      apiBaseUrl: "http://api.local",
      authToken: "expired-jwt",
      nowIso,
      fetchFn: async () =>
        new Response(JSON.stringify({ message: "Expired token" }), {
          status: 401,
        }),
    });
    expect(share401.mode).toBe("sign_in_required");
    const queuedShare401 = store
      .listOutbox({ spaceId: "space-a", status: "queued" })
      .find((item) =>
        item.payload_json.includes("https://almetia.com/share-401"),
      );
    expect(queuedShare401?.status).toBe("queued");
    expect(queuedShare401?.id.startsWith("url:")).toBe(false);

    const share400 = await saveShare({
      rawText: "Rejected https://almetia.com/share-400",
      store,
      spaceId: "space-a",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-a",
      nowIso,
      fetchFn: async () =>
        new Response(JSON.stringify({ message: "Blocked URL" }), {
          status: 400,
        }),
    });
    expect(share400.mode).toBe("failed");
    const failedShare400 = store
      .listOutbox({ spaceId: "space-a", status: "failed" })
      .find((item) =>
        item.payload_json.includes("https://almetia.com/share-400"),
      );
    expect(failedShare400?.status).toBe("failed");
    expect(failedShare400?.id.startsWith("url:")).toBe(false);

    store.close();
  });

  test("loops pullMobileDelta across multiple pages using (sinceXid, sinceSeq) until hasMore is false", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    const requestedUrls: string[] = [];
    const pages = [
      {
        cursorXid: 100,
        cursorSeq: 1,
        nextCursor: { xid: 100, seq: 1 },
        hasMore: true,
        documents: [
          {
            id: "doc-p1",
            spaceId: "space-a",
            kind: "web",
            title: "Page 1 Doc",
            author: null,
            canonicalUrl: null,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 100,
            updatedAt: "2026-11-30T00:00:01.000Z",
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
      },
      {
        cursorXid: 101,
        cursorSeq: 2,
        nextCursor: { xid: 101, seq: 2 },
        hasMore: false,
        documents: [
          {
            id: "doc-p2",
            spaceId: "space-a",
            kind: "web",
            title: "Page 2 Doc",
            author: null,
            canonicalUrl: null,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 2,
            syncXid: 101,
            updatedAt: "2026-11-30T00:00:02.000Z",
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
      },
    ];

    let index = 0;
    const pulled = await pullMobileDelta({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-a",
      limit: 1,
      fetchFn: async (url) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-a" }), {
            status: 200,
          });
        }
        requestedUrls.push(url);
        const page = pages[index];
        index += 1;
        return new Response(JSON.stringify(page), { status: 200 });
      },
    });

    expect(requestedUrls).toEqual([
      "http://api.local/v1/sync/pull?sinceXid=0&sinceSeq=0&limit=1",
      "http://api.local/v1/sync/pull?sinceXid=100&sinceSeq=1&limit=1",
    ]);
    expect(pulled.stats.documentsCount).toBe(2);
    expect(store.getSyncCursor()).toEqual({ xid: 101, seq: 2 });

    await expect(
      pullMobileDelta({
        store,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-a",
        limit: 1,
        fetchFn: async (url) => {
          if (url.endsWith("/v1/space/me")) {
            return new Response(JSON.stringify({ id: "space-a" }), {
              status: 200,
            });
          }
          return new Response(
            JSON.stringify({
              cursorXid: 101,
              cursorSeq: 2,
              nextCursor: { xid: 101, seq: 2 },
              hasMore: true,
              documents: [],
              snapshots: [],
              highlights: [],
              recallCards: [],
              notes: [],
            }),
            { status: 200 },
          );
        },
      }),
    ).rejects.toThrow("cursor did not advance");

    store.close();
  });

  test("verifies token Space before sync, wipes Space A data and outbox when user B signs in without spaceId, and aborts on /v1/space/me failure", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-a");
    store.applyDelta({
      cursorXid: 900,
      cursorSeq: 40,
      nextCursor: { xid: 900, seq: 40 },
      hasMore: false,
      documents: [
        {
          id: "doc-a-1",
          spaceId: "space-a",
          kind: "web",
          title: "User A Secret Doc",
          author: null,
          canonicalUrl: "https://almetia.com/user-a-doc",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 40,
          syncXid: 900,
          updatedAt: "2026-11-30T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
    });
    store.enqueueOutbox(
      "url:https://almetia.com/user-a-secret",
      "save_url",
      { url: "https://almetia.com/user-a-secret" },
      { spaceId: "space-a", createdAtIso: "2026-11-30T00:01:00.000Z" },
    );

    const abortCalls: string[] = [];
    const auth401 = await syncMobileSpace({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "expired-jwt",
      nowIso: "2026-11-30T01:00:00.000Z",
      fetchFn: async (url) => {
        abortCalls.push(url);
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ message: "Unauthorized" }), {
            status: 401,
          });
        }
        return new Response("unexpected", { status: 500 });
      },
    });
    expect(auth401.requiresSignIn).toBe(true);
    expect(abortCalls).toEqual(["http://api.local/v1/space/me"]);
    expect(store.listDocuments().map((d) => d.id)).toEqual(["doc-a-1"]);
    expect(store.listOutbox().length).toBe(1);

    const forbidden403 = await syncMobileSpace({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "forbidden-jwt",
      nowIso: "2026-11-30T01:01:00.000Z",
      fetchFn: async (url) => {
        abortCalls.push(url);
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ message: "Forbidden" }), {
            status: 403,
          });
        }
        return new Response("unexpected", { status: 500 });
      },
    });
    expect(forbidden403.requiresSignIn).toBe(true);
    expect(abortCalls).toEqual([
      "http://api.local/v1/space/me",
      "http://api.local/v1/space/me",
    ]);

    await expect(
      syncMobileSpace({
        store,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-b",
        nowIso: "2026-11-30T01:02:00.000Z",
        fetchFn: async (url) => {
          abortCalls.push(url);
          if (url.endsWith("/v1/space/me")) {
            return new Response("upstream down", { status: 503 });
          }
          return new Response("unexpected", { status: 500 });
        },
      }),
    ).rejects.toThrow("503");
    expect(abortCalls).toEqual([
      "http://api.local/v1/space/me",
      "http://api.local/v1/space/me",
      "http://api.local/v1/space/me",
    ]);

    const postedSaveUrls: string[] = [];
    const pullUrls: string[] = [];
    const resultB = await syncMobileSpace({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-b",
      nowIso: "2026-11-30T01:05:00.000Z",
      confirmPendingChanges: () => true,
      fetchFn: async (url, init) => {
        if (url.endsWith("/v1/space/me")) {
          expect(init?.headers).toMatchObject({
            authorization: "Bearer jwt-b",
          });
          return new Response(JSON.stringify({ id: "space-b" }), {
            status: 200,
          });
        }
        if (url.includes("/v1/documents/save-url")) {
          postedSaveUrls.push(url);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.includes("/v1/sync/pull")) {
          pullUrls.push(url);
          return new Response(
            JSON.stringify({
              cursorXid: 120,
              cursorSeq: 5,
              nextCursor: { xid: 120, seq: 5 },
              hasMore: false,
              documents: [
                {
                  id: "doc-b-1",
                  spaceId: "space-b",
                  kind: "web",
                  title: "User B Doc",
                  author: null,
                  canonicalUrl: "https://almetia.com/user-b-doc",
                  readingStatus: "inbox",
                  brainStatus: "none",
                  fetchStatus: "ready",
                  readingProgress: 0,
                  syncSeq: 5,
                  syncXid: 120,
                  updatedAt: "2026-11-30T01:04:00.000Z",
                  deletedAt: null,
                },
              ],
              snapshots: [],
              highlights: [],
              recallCards: [],
              notes: [],
            }),
            { status: 200 },
          );
        }
        return new Response("unexpected", { status: 404 });
      },
    });

    expect(resultB.requiresSignIn).toBe(false);
    expect(postedSaveUrls).toEqual([]);
    expect(pullUrls).toEqual([
      "http://api.local/v1/sync/pull?sinceXid=0&sinceSeq=0&limit=200",
    ]);
    expect(store.getActiveSpaceId()).toBe("space-b");
    expect(store.listDocuments().map((d) => d.id)).toEqual(["doc-b-1"]);
    expect(store.listOutbox()).toEqual([]);

    const switchedStores: ReturnType<typeof createLocalSpaceStore>[] = [];
    const reopenedResult = await syncMobileSpace({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-c",
      nowIso: "2026-11-30T01:10:00.000Z",
      switchSpace: async (nextSpaceId) => {
        store.wipe();
        store.close();
        const freshDriver = await openAutoSqlite(":memory:");
        const freshStore = createLocalSpaceStore(freshDriver);
        freshStore.initSchema();
        freshStore.setActiveSpaceId(nextSpaceId);
        switchedStores.push(freshStore);
        return { status: "switched", store: freshStore };
      },
      fetchFn: async (url) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-c" }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({
            cursorXid: 1,
            cursorSeq: 1,
            nextCursor: { xid: 1, seq: 1 },
            hasMore: false,
            documents: [
              {
                id: "doc-c-1",
                spaceId: "space-c",
                kind: "web",
                title: "User C Doc",
                author: null,
                canonicalUrl: null,
                readingStatus: "inbox",
                brainStatus: "none",
                fetchStatus: "ready",
                readingProgress: 0,
                syncSeq: 1,
                syncXid: 1,
                updatedAt: "2026-11-30T01:09:00.000Z",
                deletedAt: null,
              },
            ],
            snapshots: [],
            highlights: [],
            recallCards: [],
            notes: [],
          }),
          { status: 200 },
        );
      },
    });
    expect(reopenedResult.stats.documentsCount).toBe(1);
    expect(switchedStores.length).toBe(1);
    const [reopenedStore] = switchedStores;
    expect(reopenedStore?.getActiveSpaceId()).toBe("space-c");
    expect(reopenedStore?.listDocuments().map((d) => d.id)).toEqual([
      "doc-c-1",
    ]);
    reopenedStore?.close();
  });

  test("surfaces requiresSignIn instead of throwing when /v1/sync/pull returns HTTP 401", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-a");

    const fetch401Pull = async (url: string): Promise<Response> => {
      if (url.endsWith("/v1/space/me")) {
        return new Response(JSON.stringify({ id: "space-a" }), {
          status: 200,
        });
      }
      if (url.includes("/v1/sync/pull")) {
        return new Response(JSON.stringify({ message: "Token expired" }), {
          status: 401,
        });
      }
      return new Response("unexpected", { status: 500 });
    };

    const pullResult = await pullMobileDelta({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "expired-on-pull-jwt",
      fetchFn: fetch401Pull,
    });
    expect(pullResult.requiresSignIn).toBe(true);
    expect(pullResult.pagesPulled).toBe(0);

    const syncResult = await syncMobileSpace({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "expired-on-pull-jwt",
      fetchFn: fetch401Pull,
    });
    expect(syncResult.requiresSignIn).toBe(true);
    expect(syncResult.flushedCount).toBe(0);
    expect(syncResult.failedCount).toBe(0);

    store.close();
  });

  test("invalidates in-flight /v1/space/me and /v1/sync/pull syncs on sign-out so SQLite, cursor, and widget stay empty", async () => {
    const createStorage = () => {
      const entries = new Map<string, string>();
      const backend: SecureStoreBackend = {
        async getItemAsync(key) {
          return entries.get(key) ?? null;
        },
        async setItemAsync(key, value) {
          entries.set(key, value);
        },
        async deleteItemAsync(key) {
          entries.delete(key);
        },
      };
      return createChunkedSecureStorage(backend);
    };

    const spaceADelta = {
      cursorXid: 80,
      cursorSeq: 12,
      nextCursor: { xid: 80, seq: 12 },
      hasMore: false,
      documents: [
        {
          id: "doc-race-a",
          spaceId: "space-a",
          kind: "web",
          title: "Private Space A Doc",
          author: null,
          canonicalUrl: "https://almetia.com/private-a",
          readingStatus: "archived",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 10,
          syncXid: 80,
          updatedAt: "2026-11-30T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [
        {
          id: "hl-race-a",
          spaceId: "space-a",
          documentId: "doc-race-a",
          text: "Private highlight",
          note: null,
          color: null,
          locationStart: null,
          contentHash: "hash-race-a",
          syncSeq: 11,
          syncXid: 80,
          updatedAt: "2026-11-30T00:00:01.000Z",
          deletedAt: null,
        },
      ],
      recallCards: [
        {
          id: "card-race-a",
          spaceId: "space-a",
          highlightId: "hl-race-a",
          mode: "cloze",
          front: "Secret Space A card text",
          back: "Secret",
          dueAt: "2026-11-30T00:00:00.000Z",
          reps: 0,
          muted: false,
          syncSeq: 12,
          syncXid: 80,
          updatedAt: "2026-11-30T00:00:02.000Z",
          deletedAt: null,
        },
      ],
      notes: [],
    };

    const createDeferred = <T>(): {
      readonly promise: Promise<T>;
      readonly resolve: (value: T) => void;
    } => {
      let resolveFn: (value: T) => void = () => {};
      const promise = new Promise<T>((resolve) => {
        resolveFn = resolve;
      });
      return {
        promise,
        resolve: (value) => {
          resolveFn(value);
        },
      };
    };

    const driver1 = await openAutoSqlite(":memory:");
    let activeStore: ReturnType<typeof createLocalSpaceStore> | null =
      createLocalSpaceStore(driver1);
    activeStore.initSchema();
    activeStore.applyDelta(spaceADelta);

    let persistedWidget: DailyRecallWidgetProps = {
      kind: "due",
      dueCount: 1,
      nextFront: "Secret Space A card text",
      sourceTitle: "Private Space A Doc",
      deepLinkUrl: "almetia://recall",
    };
    const readWidget = (): DailyRecallWidgetProps => persistedWidget;
    const widgetTarget = {
      updateSnapshot(props: DailyRecallWidgetProps) {
        persistedWidget = props;
      },
    };
    const resetWidget = () => {
      clearDailyRecallWidget(widgetTarget);
    };

    const spaceMeStarted = createDeferred<void>();
    const spaceMeResponse = createDeferred<Response>();

    let reopenCount = 0;
    let pullRequestsAfterSpaceMe = 0;
    const reopenedStores: ReturnType<typeof createLocalSpaceStore>[] = [];

    const inFlightSpaceMeSync = syncMobileSpace({
      store: activeStore,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-a",
      nowIso: "2026-11-30T01:00:00.000Z",
      switchSpace: async (nextSpaceId) => {
        reopenCount += 1;
        const freshDriver = await openAutoSqlite(":memory:");
        const freshStore = createLocalSpaceStore(freshDriver);
        freshStore.initSchema();
        freshStore.setActiveSpaceId(nextSpaceId);
        activeStore = freshStore;
        reopenedStores.push(freshStore);
        return { status: "switched", store: freshStore };
      },
      fetchFn: async (url) => {
        if (url.endsWith("/v1/space/me")) {
          spaceMeStarted.resolve(undefined);
          return spaceMeResponse.promise;
        }
        pullRequestsAfterSpaceMe += 1;
        return new Response(JSON.stringify(spaceADelta), { status: 200 });
      },
    }).then((result) => {
      if (!result.requiresSignIn) {
        widgetTarget.updateSnapshot(result.widgetProps);
      }
      return result;
    });

    await spaceMeStarted.promise;

    const storage1 = createStorage();
    await storage1.setItem("sb-session", '{"access_token":"jwt-a"}');
    const storeToWipe = activeStore;
    await performMobileSignOut({
      store: storeToWipe,
      storage: storage1,
      force: true,
      deleteLocalDatabaseFile: () => {
        storeToWipe.close();
        activeStore = null;
      },
      resetWidget,
    });

    expect(activeStore).toBeNull();
    expect(readWidget()).toEqual(SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS);

    spaceMeResponse.resolve(
      new Response(JSON.stringify({ id: "space-a" }), { status: 200 }),
    );
    await inFlightSpaceMeSync;

    expect(reopenCount).toBe(0);
    expect(pullRequestsAfterSpaceMe).toBe(0);
    expect(activeStore).toBeNull();
    expect(readWidget()).toEqual(SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS);
    for (const s of reopenedStores) {
      s.close();
    }

    const driver2 = await openAutoSqlite(":memory:");
    const store2 = createLocalSpaceStore(driver2);
    store2.initSchema();
    store2.setActiveSpaceId("space-a");

    const pullStarted = createDeferred<void>();
    const pullResponse = createDeferred<Response>();

    const inFlightPullSync = syncMobileSpace({
      store: store2,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-a",
      nowIso: "2026-11-30T01:00:00.000Z",
      fetchFn: async (url) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-a" }), {
            status: 200,
          });
        }
        pullStarted.resolve(undefined);
        return pullResponse.promise;
      },
    }).then((result) => {
      if (!result.requiresSignIn) {
        widgetTarget.updateSnapshot(result.widgetProps);
      }
      return result;
    });

    await pullStarted.promise;

    const storage2 = createStorage();
    await performMobileLocalWipe({
      store: store2,
      storage: storage2,
      resetWidget,
    });

    pullResponse.resolve(
      new Response(JSON.stringify(spaceADelta), { status: 200 }),
    );
    await inFlightPullSync;

    expect(store2.listDocuments()).toEqual([]);
    expect(store2.getSyncCursor()).toEqual({ xid: 0, seq: 0 });
    expect(store2.getActiveSpaceId()).toBeNull();
    expect(readWidget()).toEqual(SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS);

    const activeSpaceMeStarted = createDeferred<void>();
    const activeSpaceMeResponse = createDeferred<Response>();

    let activeGetStoreCalls = 0;
    let activeWidgetWrites = 0;
    let activeFetchCalls = 0;

    const runOneActiveSync = () =>
      runActiveMobileSpaceSync({
        getAccessToken: async () => "jwt-a",
        getStore: () => {
          activeGetStoreCalls += 1;
          return store2;
        },
        apiBaseUrl: "http://api.local",
        switchSpace: async () => ({ status: "unchanged" }),
        updateWidget: (props) => {
          activeWidgetWrites += 1;
          widgetTarget.updateSnapshot(props);
        },
        fetchFn: async (url) => {
          activeFetchCalls += 1;
          if (url.endsWith("/v1/space/me")) {
            activeSpaceMeStarted.resolve(undefined);
            return activeSpaceMeResponse.promise;
          }
          return new Response(JSON.stringify(spaceADelta), { status: 200 });
        },
      });

    const activeSync1 = runOneActiveSync();
    await activeSpaceMeStarted.promise;
    const activeSync2 = runOneActiveSync();

    await performMobileSignOut({
      store: store2,
      storage: createStorage(),
      force: true,
      resetWidget,
    });

    activeSpaceMeResponse.resolve(
      new Response(JSON.stringify({ id: "space-a" }), { status: 200 }),
    );
    const [res1, res2] = await Promise.all([activeSync1, activeSync2]);

    expect(res1).toEqual({ ok: false, reason: "cancelled" });
    expect(res2).toEqual({ ok: false, reason: "cancelled" });
    expect(activeGetStoreCalls).toBe(0);
    expect(activeWidgetWrites).toBe(0);
    expect(activeFetchCalls).toBe(1);
    expect(store2.listDocuments()).toEqual([]);
    expect(readWidget()).toEqual(SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS);

    store2.close();
  });

  test("wipes a legacy pre-B02 queued save_url with no docs or cursor instead of sending it with User B token", async () => {
    const driver = await openAutoSqlite(":memory:");
    driver.exec(`
      create table documents (
        id text primary key,
        space_id text not null,
        kind text not null,
        title text not null,
        author text,
        canonical_url text,
        reading_status text not null,
        brain_status text not null,
        fetch_status text not null,
        reading_progress real not null default 0,
        sync_seq integer not null,
        updated_at text not null,
        deleted_at text
      );
      create table document_snapshots (
        id text primary key,
        space_id text not null,
        document_id text not null,
        markdown_content text not null,
        extracted_with text not null,
        content_hash text not null,
        sync_seq integer not null,
        captured_at text not null,
        deleted_at text
      );
      create table highlights (
        id text primary key,
        space_id text not null,
        document_id text not null,
        text text not null,
        note text,
        color text,
        location_start text,
        content_hash text not null,
        sync_seq integer not null,
        updated_at text not null,
        deleted_at text
      );
      create table recall_cards (
        id text primary key,
        space_id text not null,
        highlight_id text,
        mode text not null,
        front text not null,
        back text,
        due_at text not null,
        reps integer not null default 0,
        muted integer not null default 0,
        sync_seq integer not null,
        updated_at text not null,
        deleted_at text
      );
      create table notes (
        id text primary key,
        space_id text not null,
        title text not null,
        slug text not null,
        body_markdown text not null,
        sync_seq integer not null,
        updated_at text not null,
        deleted_at text
      );
      create table sync_meta (
        key text primary key,
        value text not null
      );
      create table sync_outbox (
        id text primary key,
        kind text not null,
        payload_json text not null,
        created_at text not null
      );
    `);
    driver.run(
      `insert into sync_outbox (id, kind, payload_json, created_at)
       values (?, ?, ?, ?)`,
      [
        "legacy-a-save",
        "save_url",
        JSON.stringify({ url: "https://almetia.com/user-a-secret-legacy" }),
        "2026-11-29T00:05:00.000Z",
      ],
    );

    const store = createLocalSpaceStore(driver);
    store.initSchema();

    const cancelled = await performMobileSpaceSwitch({
      store,
      nextSpaceId: "space-b",
      confirmDiscardPending: () => false,
    });
    expect(cancelled).toEqual({
      status: "cancelled",
      pendingCount: 1,
      warned: true,
    });
    expect(store.getActiveSpaceId()).toBeNull();
    expect(store.getOutboxItem("legacy-a-save")?.space_id).toBe("");

    const sentSaveUrls: string[] = [];
    const syncRes = await syncMobileSpace({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-b",
      nowIso: "2026-11-30T10:00:00.000Z",
      confirmPendingChanges: () => true,
      fetchFn: async (url) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-b" }), {
            status: 200,
          });
        }
        if (url.includes("/v1/documents/save-url")) {
          sentSaveUrls.push(url);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            cursorXid: 1,
            cursorSeq: 1,
            nextCursor: { xid: 1, seq: 1 },
            hasMore: false,
            documents: [],
            snapshots: [],
            highlights: [],
            recallCards: [],
            notes: [],
          }),
          { status: 200 },
        );
      },
    });

    expect(syncRes.flushedCount).toBe(0);
    expect(sentSaveUrls).toEqual([]);
    expect(store.getActiveSpaceId()).toBe("space-b");
    expect(store.listOutbox()).toEqual([]);

    store.close();
  });

  test("defers background Space switch with pending changes and requires foreground confirmation before wiping Space A", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-a");
    store.applyDelta({
      cursorXid: 45,
      cursorSeq: 2,
      nextCursor: { xid: 45, seq: 2 },
      hasMore: false,
      documents: [
        {
          id: "doc-d5-a",
          spaceId: "space-a",
          kind: "web",
          title: "Space A Cached Doc",
          author: null,
          canonicalUrl: null,
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 2,
          syncXid: 45,
          updatedAt: "2026-11-30T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
    });
    store.enqueueOutbox(
      "pending-d5-a",
      "save_url",
      { url: "https://almetia.com/unsynced-a" },
      { spaceId: "space-a", createdAtIso: "2026-11-30T00:01:00.000Z" },
    );

    const postedUrls: string[] = [];
    const pullUrls: string[] = [];
    const spaceBFetch = async (url: string): Promise<Response> => {
      if (url.endsWith("/v1/space/me")) {
        return new Response(JSON.stringify({ id: "space-b" }), { status: 200 });
      }
      if (url.includes("/v1/documents/save-url")) {
        postedUrls.push(url);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.includes("/v1/sync/pull")) {
        pullUrls.push(url);
        return new Response(
          JSON.stringify({
            cursorXid: 50,
            cursorSeq: 1,
            nextCursor: { xid: 50, seq: 1 },
            hasMore: false,
            documents: [
              {
                id: "doc-d5-b",
                spaceId: "space-b",
                kind: "web",
                title: "Space B Doc",
                author: null,
                canonicalUrl: null,
                readingStatus: "inbox",
                brainStatus: "none",
                fetchStatus: "ready",
                readingProgress: 0,
                syncSeq: 1,
                syncXid: 50,
                updatedAt: "2026-11-30T01:00:00.000Z",
                deletedAt: null,
              },
            ],
            snapshots: [],
            highlights: [],
            recallCards: [],
            notes: [],
          }),
          { status: 200 },
        );
      }
      return new Response("unexpected", { status: 404 });
    };

    const bgResult = await syncMobileSpace({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-b",
      nowIso: "2026-11-30T02:00:00.000Z",
      fetchFn: spaceBFetch,
    });

    expect(bgResult.cancelled).toBe(true);
    expect(bgResult.pendingSpaceSwitchCount).toBe(1);
    expect(postedUrls).toEqual([]);
    expect(pullUrls).toEqual([]);
    expect(store.getActiveSpaceId()).toBe("space-a");
    expect(store.listDocuments().map((d) => d.id)).toEqual(["doc-d5-a"]);
    expect(store.listOutbox().map((item) => item.id)).toEqual(["pending-d5-a"]);

    let widgetUpdates = 0;
    const runWithSwitch = (
      confirmPendingChanges?: (
        pendingCount: number,
      ) => Promise<boolean> | boolean,
    ) =>
      runActiveMobileSpaceSync({
        getAccessToken: async () => "jwt-b",
        getStore: () => store,
        apiBaseUrl: "http://api.local",
        nowIso: "2026-11-30T02:00:00.000Z",
        fetchFn: spaceBFetch,
        ...(confirmPendingChanges !== undefined
          ? { confirmPendingChanges }
          : {}),
        switchSpace: async (nextSpaceId, switchOptions) => {
          const outcome = await performMobileSpaceSwitch({
            store,
            nextSpaceId,
            clearSessionKeys: false,
            signal: switchOptions.signal,
            ...(switchOptions.confirmPendingChanges !== undefined
              ? { confirmDiscardPending: switchOptions.confirmPendingChanges }
              : {}),
          });
          if (outcome.status === "cancelled") {
            return { status: "cancelled", pendingCount: outcome.pendingCount };
          }
          return { status: outcome.status };
        },
        updateWidget: () => {
          widgetUpdates += 1;
        },
      });

    const bgActiveOutcome = await runWithSwitch();
    expect(bgActiveOutcome).toEqual({
      ok: false,
      reason: "pending_space_switch_confirmation",
      pendingCount: 1,
    });
    expect(postedUrls).toEqual([]);
    expect(pullUrls).toEqual([]);
    expect(widgetUpdates).toBe(0);
    expect(store.getActiveSpaceId()).toBe("space-a");
    expect(store.listOutbox().map((item) => item.id)).toEqual(["pending-d5-a"]);

    const seenPendingCounts: number[] = [];
    const fgCancelledOutcome = await runWithSwitch((count) => {
      seenPendingCounts.push(count);
      return false;
    });
    expect(seenPendingCounts).toEqual([1]);
    expect(fgCancelledOutcome).toEqual({
      ok: false,
      reason: "pending_space_switch_confirmation",
      pendingCount: 1,
    });
    expect(postedUrls).toEqual([]);
    expect(pullUrls).toEqual([]);
    expect(widgetUpdates).toBe(0);
    expect(store.getActiveSpaceId()).toBe("space-a");
    expect(store.listDocuments().map((d) => d.id)).toEqual(["doc-d5-a"]);
    expect(store.listOutbox().map((item) => item.id)).toEqual(["pending-d5-a"]);

    const fgConfirmedOutcome = await runWithSwitch((count) => {
      seenPendingCounts.push(count);
      return true;
    });
    expect(seenPendingCounts).toEqual([1, 1]);
    expect(fgConfirmedOutcome.ok).toBe(true);
    expect(postedUrls).toEqual([]);
    expect(pullUrls).toEqual([
      "http://api.local/v1/sync/pull?sinceXid=0&sinceSeq=0&limit=200",
    ]);
    expect(widgetUpdates).toBe(1);
    expect(store.getActiveSpaceId()).toBe("space-b");
    expect(store.listDocuments().map((d) => d.id)).toEqual(["doc-d5-b"]);
    expect(store.listOutbox()).toEqual([]);

    store.close();
  });

  test("blocks offline share capture when Space switch is unresolved so User B never queues into Space A", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner("space-a", "user-a");
    store.enqueueOutbox(
      "pending-a-only",
      "save_url",
      { url: "https://almetia.com/user-a-pending" },
      { spaceId: "space-a", createdAtIso: "2026-11-30T00:01:00.000Z" },
    );

    const cancelledSwitch = await syncMobileSpace({
      store,
      userId: "user-b",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-b",
      nowIso: "2026-11-30T02:00:00.000Z",
      confirmPendingChanges: () => false,
      fetchFn: async (url) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-b" }), {
            status: 200,
          });
        }
        return new Response("unexpected", { status: 500 });
      },
    });
    expect(cancelledSwitch.cancelled).toBe(true);
    expect(cancelledSwitch.pendingSpaceSwitchCount).toBe(1);

    const offlineShareB = await saveShare({
      rawText: "User B secret https://almetia.com/user-b-secret",
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-b",
      userId: "user-b",
      nowIso: "2026-11-30T02:05:00.000Z",
      fetchFn: async () => {
        throw new Error("Network offline");
      },
    });
    expect(offlineShareB).toEqual({
      mode: "space_switch_required",
      url: "https://almetia.com/user-b-secret",
      reason: "Open Library and finish switching Spaces before saving offline.",
      spaceSwitchRequired: true,
    });
    expect(store.listOutbox().map((item) => item.id)).toEqual([
      "pending-a-only",
    ]);

    const transient503ShareB = await saveShare({
      rawText: "User B retry https://almetia.com/user-b-503",
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-b",
      userId: "user-b",
      nowIso: "2026-11-30T02:06:00.000Z",
      fetchFn: async () =>
        new Response(JSON.stringify({ message: "Unavailable" }), {
          status: 503,
        }),
    });
    expect(transient503ShareB.mode).toBe("space_switch_required");
    expect(store.listOutbox().map((item) => item.id)).toEqual([
      "pending-a-only",
    ]);

    const untrustedWithoutUserId = await saveShare({
      rawText: "No userId https://almetia.com/user-b-no-id",
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-b",
      nowIso: "2026-11-30T02:07:00.000Z",
      fetchFn: async () => {
        throw new Error("Network offline");
      },
    });
    expect(untrustedWithoutUserId.mode).toBe("space_switch_required");
    expect(store.listOutbox().map((item) => item.id)).toEqual([
      "pending-a-only",
    ]);

    const onlineUploadB = await saveShare({
      rawText: "Online B https://almetia.com/user-b-online",
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-b",
      userId: "user-b",
      nowIso: "2026-11-30T02:08:00.000Z",
      fetchFn: async () =>
        new Response(JSON.stringify({ document: { id: "doc-b-online" } }), {
          status: 200,
        }),
    });
    expect(onlineUploadB).toEqual({
      mode: "uploaded",
      url: "https://almetia.com/user-b-online",
      documentId: "doc-b-online",
    });
    expect(store.listOutbox().map((item) => item.id)).toEqual([
      "pending-a-only",
    ]);

    const PushCapturePayloadSchema = z.object({
      ops: z.array(
        z.object({
          clientOpId: z.string(),
          kind: z.literal("capture.create"),
          url: z.string(),
        }),
      ),
    });
    const urlsSentUnderUserA: string[] = [];
    const userASync = await syncMobileSpace({
      store,
      userId: "user-a",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-a",
      nowIso: "2026-11-30T02:10:00.000Z",
      fetchFn: async (url, init) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-a" }), {
            status: 200,
          });
        }
        if (url.includes("/v1/sync/push")) {
          const parsed =
            typeof init?.body === "string"
              ? PushCapturePayloadSchema.parse(JSON.parse(init.body))
              : { ops: [] };
          for (const op of parsed.ops) {
            urlsSentUnderUserA.push(op.url);
          }
          return new Response(
            JSON.stringify({
              results: parsed.ops.map((op) => ({
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "applied",
                replayed: false,
              })),
              serverTime: "2026-11-29T12:00:00.000Z",
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            cursorXid: 1,
            cursorSeq: 1,
            nextCursor: { xid: 1, seq: 1 },
            hasMore: false,
            documents: [],
            snapshots: [],
            highlights: [],
            recallCards: [],
            notes: [],
          }),
          { status: 200 },
        );
      },
    });
    expect(userASync.flushedCount).toBe(1);
    expect(urlsSentUnderUserA).toEqual(["https://almetia.com/user-a-pending"]);

    const verifiedOfflineShareA = await saveShare({
      rawText: "Verified A https://almetia.com/user-a-offline",
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-a",
      userId: "user-a",
      nowIso: "2026-11-30T02:12:00.000Z",
      fetchFn: async () => {
        throw new Error("Network offline");
      },
    });
    expect(verifiedOfflineShareA).toEqual({
      mode: "queued_offline",
      url: "https://almetia.com/user-a-offline",
    });
    const offlineShareRow = store
      .listOutbox()
      .find((item) =>
        item.payload_json.includes("https://almetia.com/user-a-offline"),
      );
    expect(offlineShareRow?.space_id).toBe("space-a");
    expect(offlineShareRow?.id.startsWith("url:")).toBe(false);

    store.close();
  });

  test("queues offline mobile recall grade with UUID eventId, hides card locally, and flushes eventId and reviewedAt across retries and deduplicated replay", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    const nowIso = "2026-11-29T12:00:00.000Z";
    const retryIso = "2026-11-29T12:05:00.000Z";
    const cardId = "77777777-7777-4777-8777-777777777777";
    store.applyDelta({
      cursorSeq: 3,
      hasMore: false,
      documents: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          spaceId: "space-1",
          kind: "web",
          title: "Offline Craft",
          author: null,
          canonicalUrl: "https://almetia.com/offline-essay",
          readingStatus: "archived",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 0.4,
          syncSeq: 1,
          updatedAt: "2026-11-29T11:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [
        {
          id: "hl-1",
          spaceId: "space-1",
          documentId: "11111111-1111-4111-8111-111111111111",
          text: "Offline reading works with local SQLite.",
          note: null,
          color: "amber",
          locationStart: null,
          contentHash: "hash-offline-review",
          syncSeq: 2,
          updatedAt: "2026-11-29T11:01:00.000Z",
          deletedAt: null,
        },
      ],
      recallCards: [
        {
          id: cardId,
          spaceId: "space-1",
          highlightId: "hl-1",
          mode: "cloze",
          front: "Offline reading works with local SQLite.",
          back: null,
          dueAt: "2026-11-29T09:00:00.000Z",
          reps: 0,
          muted: false,
          syncSeq: 3,
          updatedAt: "2026-11-29T11:02:00.000Z",
          deletedAt: null,
        },
      ],
      notes: [],
      learningEnrolments: [
        {
          id: "enr-mobile-offline-1",
          spaceId: "space-1",
          highlightId: "hl-1",
          noteId: null,
          status: "active",
          enrolledAt: "2026-11-29T11:02:00.000Z",
          syncSeq: 3,
          syncXid: 0,
          updatedAt: "2026-11-29T11:02:00.000Z",
          deletedAt: null,
        },
      ],
    });

    expect(store.listDueRecallCards(nowIso, 15).length).toBe(1);

    const queued = queueOfflineReview(store, {
      cardId,
      rating: 3,
      reviewedAt: nowIso,
      spaceId: "space-1",
    });
    expect(z.uuid().safeParse(queued.eventId).success).toBe(true);
    expect(store.listDueRecallCards(nowIso, 15)).toEqual([]);

    const reviewBodies: string[] = [];
    let reviewAttempts = 0;
    const makeFetch =
      (): ((url: string, init?: RequestInit) => Promise<Response>) =>
      async (url, init) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-1" }), {
            status: 200,
          });
        }
        if (url.includes("/v1/sync/push")) {
          reviewAttempts += 1;
          if (typeof init?.body === "string") {
            reviewBodies.push(init.body);
          }
          if (reviewAttempts === 1) {
            return new Response(
              JSON.stringify({ message: "Temporary outage" }),
              { status: 503 },
            );
          }
          return new Response(
            JSON.stringify({
              results: [
                {
                  clientOpId: queued.eventId,
                  kind: "recall.review",
                  status: "applied",
                  replayed: false,
                  card: {
                    id: cardId,
                    mode: "cloze",
                    dueAt: "2026-11-30T12:00:00.000Z",
                    reps: 1,
                  },
                  deduplicated: true,
                },
              ],
              serverTime: retryIso,
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            cursorSeq: 4,
            hasMore: false,
            documents: [],
            snapshots: [],
            highlights: [],
            recallCards: [],
            notes: [],
          }),
          { status: 200 },
        );
      };

    const firstSync = await syncMobileSpace({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-mobile",
      nowIso,
      fetchFn: makeFetch(),
    });
    expect(firstSync.flushedCount).toBe(0);
    expect(firstSync.queuedCount).toBe(1);

    const retrySync = await syncMobileSpace({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-mobile",
      nowIso: retryIso,
      fetchFn: makeFetch(),
    });
    expect(retrySync.flushedCount).toBe(1);
    expect(reviewBodies.length).toBe(2);

    const SentPushBatchSchema = z.object({
      ops: z.array(
        z.object({
          clientOpId: z.string(),
          kind: z.literal("recall.review"),
          cardId: z.uuid(),
          rating: z.number(),
          eventId: z.uuid(),
          reviewedAt: z.iso.datetime(),
        }),
      ),
    });
    const firstSent = SentPushBatchSchema.parse(
      JSON.parse(reviewBodies[0] ?? "{}"),
    ).ops[0];
    const retrySent = SentPushBatchSchema.parse(
      JSON.parse(reviewBodies[1] ?? "{}"),
    ).ops[0];
    expect(firstSent).toEqual({
      clientOpId: queued.eventId,
      kind: "recall.review",
      cardId,
      rating: 3,
      eventId: queued.eventId,
      reviewedAt: nowIso,
    });
    expect(retrySent).toEqual(firstSent);
    expect(store.listOutbox()).toEqual([]);
    expect(store.listDueRecallCards(retryIso, 15)).toEqual([]);
    expect(driver.all("select card_id from acknowledged_reviews")).toEqual([
      { card_id: cardId },
    ]);
    store.close();
  });
});
