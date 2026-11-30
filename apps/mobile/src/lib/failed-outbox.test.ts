import { describe, expect, test } from "bun:test";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  discardFailedOutboxEntry,
  listFailedOutboxEntries,
  retryFailedOutboxEntry,
} from "./failed-outbox";
import {
  flushOutbox,
  queueOfflineHighlight,
  queueOfflineReview,
} from "./mobile-sync";

describe("@almetia/mobile failed outbox inspection and recovery", () => {
  test("lists failed outbox items with stored error reasons for the active Space, retries them, and discards them", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-a");

    queueOfflineHighlight(store, {
      id: "hl-bad-1",
      documentId: "doc-1",
      text: "Rejected offline passage",
      spaceId: "space-a",
    });
    queueOfflineReview(store, {
      id: "rev-bad-1",
      cardId: "card-9",
      rating: 3,
      spaceId: "space-a",
    });
    store.enqueueOutbox(
      "url-other-space",
      "save_url",
      { url: "https://almetia.com/other" },
      { spaceId: "space-b" },
    );
    store.markFailed("url-other-space", "HTTP 400: Other space failure");

    const initialFlush = await flushOutbox({
      store,
      spaceId: "space-a",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-a",
      nowIso: "2026-11-30T10:00:00.000Z",
      fetchFn: async (url) => {
        if (url.endsWith("/v1/highlights")) {
          return new Response(
            JSON.stringify({ message: "Document not found" }),
            { status: 404 },
          );
        }
        return new Response(JSON.stringify({ message: "Invalid card state" }), {
          status: 422,
        });
      },
    });
    expect(initialFlush.failedCount).toBe(2);

    const failed = listFailedOutboxEntries(store);
    expect(failed.map((item) => item.id)).toEqual(["hl-bad-1", "rev-bad-1"]);
    expect(failed[0]).toMatchObject({
      id: "hl-bad-1",
      kind: "create_highlight",
      label: "Highlight",
      detail: "Rejected offline passage",
      reason: "HTTP 404: Document not found",
    });
    expect(failed[1]).toMatchObject({
      id: "rev-bad-1",
      kind: "submit_review",
      label: "Recall review",
      detail: "Card card-9",
      reason: "HTTP 422: Invalid card state",
    });

    const afterRetry = await retryFailedOutboxEntry({
      store,
      id: "hl-bad-1",
      sync: async () => {
        await flushOutbox({
          store,
          spaceId: "space-a",
          apiBaseUrl: "http://api.local",
          authToken: "jwt-a",
          nowIso: "2026-11-30T10:01:00.000Z",
          fetchFn: async () =>
            new Response(JSON.stringify({ ok: true }), { status: 200 }),
        });
      },
    });
    expect(afterRetry.map((item) => item.id)).toEqual(["rev-bad-1"]);
    expect(store.getOutboxItem("hl-bad-1")).toBeNull();

    const afterDiscard = discardFailedOutboxEntry(store, "rev-bad-1");
    expect(afterDiscard).toEqual([]);
    expect(store.getOutboxItem("rev-bad-1")).toBeNull();
    expect(store.getOutboxItem("url-other-space")?.status).toBe("failed");

    store.close();
  });

  test("surfaces failed pre-sign-in items before an active Space is established", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    store.enqueueOutbox(
      "url:https://almetia.com/bad",
      "save_url",
      { url: "https://almetia.com/bad", title: "Broken Link" },
      { spaceId: "" },
    );
    store.markFailed("url:https://almetia.com/bad", "HTTP 400: Blocked URL");

    expect(listFailedOutboxEntries(store)).toMatchObject([
      {
        id: "url:https://almetia.com/bad",
        kind: "save_url",
        label: "Saved link",
        detail: "Broken Link",
        reason: "HTTP 400: Blocked URL",
      },
    ]);

    store.close();
  });
});
