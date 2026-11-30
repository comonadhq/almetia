import { describe, expect, test } from "bun:test";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { z } from "zod";
import {
  flushOutbox,
  pullMobileDelta,
  queueOfflineHighlight,
  syncMobileSpace,
} from "./mobile-sync";
import {
  captureSharedLink,
  extractSharedUrl,
  extractShareIntentText,
  saveShare,
} from "./share-capture";
import { buildDailyRecallWidgetProps } from "./widget-props";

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
    const posted: string[] = [];
    const syncRes = await syncMobileSpace({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-mobile",
      nowIso: "2026-11-29T12:00:00.000Z",
      fetchFn: async (url) => {
        if (
          url.includes("/v1/documents/save-url") ||
          url.includes("/v1/highlights")
        ) {
          posted.push(url);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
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
          }),
          { status: 200 },
        );
      },
    });

    expect(posted.length).toBe(2);
    expect(syncRes.flushedCount).toBe(2);
    expect(store.listOutbox().length).toBe(0);
    expect(syncRes.widgetProps).toEqual({
      kind: "due",
      dueCount: 1,
      nextFront: "Offline reading works with [...].",
      sourceTitle: "Offline Craft",
      deepLinkUrl: "almetia://recall",
    });

    expect(buildDailyRecallWidgetProps([]).kind).toBe("clear");
    store.close();
  });

  test("classifies 400 failed, 401 sign-in required, 408/429/503 queued with bounded backoff, and isolates Spaces [control:outbox-replies]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    const nowIso = "2026-11-30T10:00:00.000Z";
    const statusesById: Record<string, number> = {
      "https://almetia.com/bad-400": 400,
      "https://almetia.com/unauth-401": 401,
      "https://almetia.com/timeout-408": 408,
      "https://almetia.com/rate-429": 429,
      "https://almetia.com/down-503": 503,
    };

    for (const [idx, url] of Object.keys(statusesById).entries()) {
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

    const UrlBodySchema = z.object({ url: z.string().optional() });
    const sentUrls: string[] = [];
    const report = await flushOutbox({
      store,
      spaceId: "space-a",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-a",
      nowIso,
      fetchFn: async (_url, init) => {
        const body =
          typeof init?.body === "string"
            ? UrlBodySchema.parse(JSON.parse(init.body))
            : {};
        const targetUrl = body.url ?? "";
        sentUrls.push(targetUrl);
        const status = statusesById[targetUrl] ?? 500;
        return new Response(
          JSON.stringify({ message: `Status ${String(status)}` }),
          {
            status,
            headers: status === 429 ? { "retry-after": "30" } : {},
          },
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

    const immediateReflush = await flushOutbox({
      store,
      spaceId: "space-a",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-a",
      nowIso,
      fetchFn: async () => new Response("{}", { status: 200 }),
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
    expect(
      store.getOutboxItem("url:https://almetia.com/share-401")?.status,
    ).toBe("queued");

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
    expect(
      store.getOutboxItem("url:https://almetia.com/share-400")?.status,
    ).toBe("failed");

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
        fetchFn: async () =>
          new Response(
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
          ),
      }),
    ).rejects.toThrow("cursor did not advance");

    store.close();
  });
});
