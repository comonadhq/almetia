import { describe, expect, test } from "bun:test";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { queueOfflineHighlight, syncMobileSpace } from "./mobile-sync";
import {
  captureSharedLink,
  extractSharedUrl,
  extractShareIntentText,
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
});
