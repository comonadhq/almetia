import { describe, expect, test } from "bun:test";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { z } from "zod";
import {
  discardFailedOutboxEntry,
  getFailedOutboxControlState,
  listFailedOutboxEntries,
  retryFailedOutboxEntry,
} from "./failed-outbox";
import {
  flushOutbox,
  queueOfflineHighlight,
  queueOfflineReview,
  syncMobileSpace,
} from "./mobile-sync";

const DOC_1_ID = "11111111-1111-4111-8111-111111111101";
const CARD_9_ID = "22222222-2222-4222-8222-222222222209";
const CARD_A_ID = "33333333-3333-4333-8333-333333333301";
const CARD_B_ID = "33333333-3333-4333-8333-333333333302";
const CARD_C_ID = "33333333-3333-4333-8333-333333333303";

describe("@almetia/mobile failed outbox inspection and recovery", () => {
  test("lists failed outbox items with stored error reasons for the active Space, retries them, and discards them", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-a");

    queueOfflineHighlight(store, {
      id: "hl-bad-1",
      documentId: DOC_1_ID,
      text: "Rejected offline passage",
      spaceId: "space-a",
    });
    queueOfflineReview(store, {
      id: "rev-bad-1",
      cardId: CARD_9_ID,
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

    const PushBodySchema = z.object({
      ops: z.array(
        z.object({
          clientOpId: z.string(),
          kind: z.string(),
        }),
      ),
    });

    const initialFlush = await flushOutbox({
      store,
      spaceId: "space-a",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-a",
      nowIso: "2026-11-30T10:00:00.000Z",
      fetchFn: async (url, init) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-a" }), {
            status: 200,
          });
        }
        const parsed =
          typeof init?.body === "string"
            ? PushBodySchema.parse(JSON.parse(init.body))
            : { ops: [] };
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) =>
              op.kind === "highlight.create"
                ? {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "rejected",
                    replayed: false,
                    reason: "not_found",
                    message: "Document not found",
                  }
                : {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "rejected",
                    replayed: false,
                    reason: "bad_request",
                    message: "Invalid card state",
                  },
            ),
            serverTime: "2026-11-30T10:00:00.000Z",
          }),
          { status: 200 },
        );
      },
    });
    expect(initialFlush.failedCount).toBe(2);

    const failed = listFailedOutboxEntries(store);
    expect(failed.map((item) => item.id)).toEqual(["hl-bad-1", "rev-bad-1"]);
    expect(failed[0]).toMatchObject({
      id: "hl-bad-1",
      kind: "highlight.create",
      label: "Highlight",
      detail: "Rejected offline passage",
      reason: "not_found: Document not found",
    });
    expect(failed[1]).toMatchObject({
      id: "rev-bad-1",
      kind: "submit_review",
      label: "Recall review",
      detail: `Card ${CARD_9_ID}`,
      reason: "bad_request: Invalid card state",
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
          fetchFn: async (url, init) => {
            if (url.endsWith("/v1/space/me")) {
              return new Response(JSON.stringify({ id: "space-a" }), {
                status: 200,
              });
            }
            const parsed =
              typeof init?.body === "string"
                ? PushBodySchema.parse(JSON.parse(init.body))
                : { ops: [] };
            return new Response(
              JSON.stringify({
                results: parsed.ops.map((op) => ({
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  replayed: false,
                })),
                serverTime: "2026-11-30T10:01:00.000Z",
              }),
              { status: 200 },
            );
          },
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

  test("serializes concurrent retries of two failed reviews so each item is sent once in order", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-a");

    queueOfflineReview(store, {
      id: "rev-a",
      cardId: CARD_A_ID,
      rating: 3,
      spaceId: "space-a",
    });
    queueOfflineReview(store, {
      id: "rev-b",
      cardId: CARD_B_ID,
      rating: 4,
      spaceId: "space-a",
    });
    store.markFailed("rev-a", "HTTP 422: Retry A");
    store.markFailed("rev-b", "HTTP 422: Retry B");

    const PushReviewBatchSchema = z.object({
      ops: z.array(
        z.object({
          clientOpId: z.string(),
          kind: z.literal("recall.review"),
          cardId: z.string(),
        }),
      ),
    });
    const sentCardIds: string[] = [];

    let markFirstStarted: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const emptyDelta = {
      cursorXid: 10,
      cursorSeq: 1,
      nextCursor: { xid: 10, seq: 1 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
    };

    const fetchFn = async (
      url: string,
      init?: RequestInit,
    ): Promise<Response> => {
      if (url.endsWith("/v1/space/me")) {
        return new Response(JSON.stringify({ id: "space-a" }), { status: 200 });
      }
      if (url.includes("/v1/sync/pull")) {
        return new Response(JSON.stringify(emptyDelta), { status: 200 });
      }
      const parsed =
        typeof init?.body === "string"
          ? PushReviewBatchSchema.parse(JSON.parse(init.body))
          : { ops: [] };
      for (const op of parsed.ops) {
        sentCardIds.push(op.cardId);
      }
      if (parsed.ops[0]?.cardId === CARD_A_ID && sentCardIds.length === 1) {
        markFirstStarted?.();
        await firstGate;
      }
      return new Response(
        JSON.stringify({
          results: parsed.ops.map((op) => ({
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "applied",
            replayed: false,
          })),
          serverTime: "2026-11-30T10:05:00.000Z",
        }),
        { status: 200 },
      );
    };

    const runSync = async () => {
      await syncMobileSpace({
        store,
        spaceId: "space-a",
        apiBaseUrl: "http://api.local",
        authToken: "jwt-a",
        nowIso: "2026-11-30T10:05:00.000Z",
        fetchFn,
      });
    };

    const retryA = retryFailedOutboxEntry({
      store,
      id: "rev-a",
      spaceId: "space-a",
      sync: runSync,
    });
    await firstStarted;

    const retryB = retryFailedOutboxEntry({
      store,
      id: "rev-b",
      spaceId: "space-a",
      sync: runSync,
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(sentCardIds).toEqual([CARD_A_ID]);

    releaseFirst?.();
    await Promise.all([retryA, retryB]);

    expect(sentCardIds).toEqual([CARD_A_ID, CARD_B_ID]);
    expect(listFailedOutboxEntries(store)).toEqual([]);
    expect(store.listOutbox()).toEqual([]);

    queueOfflineReview(store, {
      id: "rev-after-err",
      cardId: CARD_C_ID,
      rating: 3,
      spaceId: "space-a",
    });
    const failedPull = syncMobileSpace({
      store,
      spaceId: "space-a",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-a",
      nowIso: "2026-11-30T10:06:00.000Z",
      fetchFn: async (url) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-a" }), {
            status: 200,
          });
        }
        if (url.includes("/v1/sync/pull")) {
          return new Response("upstream failure", { status: 500 });
        }
        return new Response("offline", { status: 503 });
      },
    });
    const recoveredFlush = flushOutbox({
      store,
      spaceId: "space-a",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-a",
      nowIso: "2026-11-30T10:10:00.000Z",
      fetchFn: async (url, init) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-a" }), {
            status: 200,
          });
        }
        const parsed =
          typeof init?.body === "string"
            ? PushReviewBatchSchema.parse(JSON.parse(init.body))
            : { ops: [] };
        for (const op of parsed.ops) {
          sentCardIds.push(op.cardId);
        }
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
            })),
            serverTime: "2026-11-30T10:10:00.000Z",
          }),
          { status: 200 },
        );
      },
    });
    await expect(failedPull).rejects.toThrow("HTTP 500");
    expect((await recoveredFlush).flushedCount).toBe(1);
    expect(sentCardIds).toEqual([CARD_A_ID, CARD_B_ID, CARD_C_ID]);

    expect(getFailedOutboxControlState("rev-a", "rev-a", false)).toEqual({
      isRetrying: true,
      isDisabled: true,
    });
    expect(getFailedOutboxControlState("rev-b", "rev-a", false)).toEqual({
      isRetrying: false,
      isDisabled: true,
    });
    expect(getFailedOutboxControlState("rev-b", null, true)).toEqual({
      isRetrying: false,
      isDisabled: true,
    });
    expect(getFailedOutboxControlState("rev-b", null, false)).toEqual({
      isRetrying: false,
      isDisabled: false,
    });

    store.close();
  });

  test("marks deduplicated-delete protection failures non-retryable and refuses retry without running sync", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      store.setActiveSpaceId("space-a");

      const draftId = "66666666-6666-4666-8666-666666666699";
      const createOpId = "88888888-8888-4888-8888-888888888891";
      const deleteOpId = "88888888-8888-4888-8888-888888888892";
      const existingServerId = "77777777-7777-4777-8777-777777777799";

      store.enqueueSyncOp(
        {
          clientOpId: createOpId,
          kind: "highlight.create",
          documentId: DOC_1_ID,
          text: "Existing passage",
        },
        {
          spaceId: "space-a",
          createdAtIso: "2026-12-18T12:00:00.000Z",
          pendingHighlightId: draftId,
        },
      );
      store.enqueueSyncOp(
        {
          clientOpId: deleteOpId,
          kind: "highlight.delete",
          id: draftId,
        },
        {
          spaceId: "space-a",
          createdAtIso: "2026-12-18T12:00:01.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: draftId,
        },
      );
      store.acknowledgeCreatedHighlightOutboxItem({
        outboxId: createOpId,
        clientOpId: createOpId,
        spaceId: "space-a",
        entityId: existingServerId,
        documentId: DOC_1_ID,
        text: "Existing passage",
        note: null,
        color: "yellow",
        locationStart: null,
        anchorJson: null,
        contentHash: "hash-existing",
        syncSeq: 55,
        syncXid: 155,
        updatedAt: "2026-12-18T11:50:00.000Z",
        deduplicated: true,
      });

      const failed = listFailedOutboxEntries(store, "space-a");
      expect(failed).toHaveLength(1);
      expect(failed[0]?.id).toBe(deleteOpId);
      expect(failed[0]?.retryable).toBe(false);

      let syncCalls = 0;
      const afterRetry = await retryFailedOutboxEntry({
        store,
        id: deleteOpId,
        spaceId: "space-a",
        sync: async () => {
          syncCalls += 1;
        },
      });
      expect(syncCalls).toBe(0);
      expect(afterRetry).toHaveLength(1);
      expect(afterRetry[0]?.id).toBe(deleteOpId);
      expect(store.getOutboxItem(deleteOpId)?.status).toBe("failed");

      const afterDiscard = discardFailedOutboxEntry(
        store,
        deleteOpId,
        "space-a",
      );
      expect(afterDiscard).toEqual([]);
      expect(store.getOutboxItem(deleteOpId)).toBeNull();
    } finally {
      store.close();
    }
  });
});
