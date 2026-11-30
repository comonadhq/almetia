import { describe, expect, test } from "bun:test";
import { openAutoSqlite } from "./driver";
import type { SyncDeltaPayload } from "./schema";
import { createLocalSpaceStore, markFailed, wipe } from "./store";

describe("@almetia/sqlite-sync", () => {
  test("applies monotonic sync_seq deltas idempotently and propagates soft deletes [control:sqlite-sync-idempotent]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    expect(store.getCursor()).toBe(0);

    const delta1: SyncDeltaPayload = {
      cursorSeq: 12,
      hasMore: false,
      documents: [
        {
          id: "doc-1",
          spaceId: "space-1",
          kind: "book",
          title: "Cunning Intelligence",
          author: "Detienne & Vernant",
          canonicalUrl: null,
          readingStatus: "archived",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 1,
          syncSeq: 10,
          updatedAt: "2026-11-29T12:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [
        {
          id: "hl-1",
          spaceId: "space-1",
          documentId: "doc-1",
          text: "Metis operates in shifting, uncertain terrain.",
          note: "Core theme",
          color: "amber",
          locationStart: "120",
          contentHash: "hash-1",
          syncSeq: 11,
          updatedAt: "2026-11-29T12:01:00.000Z",
          deletedAt: null,
        },
      ],
      recallCards: [],
      notes: [
        {
          id: "note-1",
          spaceId: "space-1",
          title: "Metis",
          slug: "metis",
          bodyMarkdown: "Practical wisdom.",
          syncSeq: 12,
          updatedAt: "2026-11-29T12:02:00.000Z",
          deletedAt: null,
        },
      ],
    };

    const first = store.applyDelta(delta1);
    const replay = store.applyDelta(delta1);

    expect(first).toEqual({
      cursorSeq: 12,
      documentsCount: 1,
      highlightsCount: 1,
      notesCount: 1,
    });
    expect(replay).toEqual(first);

    // Soft-delete highlight at higher sync_seq
    const delta2: SyncDeltaPayload = {
      cursorSeq: 15,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: "hl-1",
          spaceId: "space-1",
          documentId: "doc-1",
          text: "Metis operates in shifting, uncertain terrain.",
          note: "Core theme",
          color: "amber",
          locationStart: "120",
          contentHash: "hash-1",
          syncSeq: 15,
          updatedAt: "2026-11-29T12:05:00.000Z",
          deletedAt: "2026-11-29T12:05:00.000Z",
        },
      ],
      recallCards: [],
      notes: [],
    };

    const afterDelete = store.applyDelta(delta2);
    expect(afterDelete.cursorSeq).toBe(15);
    expect(afterDelete.highlightsCount).toBe(0);
    expect(store.listDocuments().length).toBe(1);
    expect(store.listNotes().length).toBe(1);

    // Offline outbox enqueue, list, and delete
    store.enqueueOutbox("ob-1", "create_highlight", {
      documentId: "doc-1",
      text: "Offline passage",
    });
    store.enqueueOutbox("ob-1", "create_highlight", {
      documentId: "doc-1",
      text: "Offline passage",
    });
    expect(store.listOutbox().length).toBe(1);
    store.deleteOutboxItem("ob-1");
    expect(store.listOutbox().length).toBe(0);

    store.close();
  });

  test("stores Space on outbox items, marks rejected items failed with reason, retries, discards, and filters by Space", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    store.enqueueOutbox(
      "ob-a-1",
      "save_url",
      { url: "https://almetia.com/a" },
      { spaceId: "space-a", createdAtIso: "2026-11-30T01:00:00.000Z" },
    );
    store.enqueueOutbox(
      "ob-b-1",
      "save_url",
      { url: "https://almetia.com/b" },
      { spaceId: "space-b", createdAtIso: "2026-11-30T01:01:00.000Z" },
    );

    expect(
      store.listOutbox({ spaceId: "space-a" }).map((item) => item.id),
    ).toEqual(["ob-a-1"]);
    expect(
      store.listOutbox({ spaceId: "space-b" }).map((item) => item.id),
    ).toEqual(["ob-b-1"]);

    markFailed(store, "ob-a-1", "HTTP 400: Invalid URL");
    const failedItems = store.listOutbox({
      spaceId: "space-a",
      status: "failed",
    });
    expect(failedItems).toEqual([
      {
        id: "ob-a-1",
        space_id: "space-a",
        kind: "save_url",
        payload_json: JSON.stringify({ url: "https://almetia.com/a" }),
        status: "failed",
        error_reason: "HTTP 400: Invalid URL",
        attempt_count: 1,
        next_attempt_at: null,
        created_at: "2026-11-30T01:00:00.000Z",
      },
    ]);
    expect(store.listOutbox({ spaceId: "space-a", status: "queued" })).toEqual(
      [],
    );

    store.retry("ob-a-1");
    expect(
      store.listOutbox({ spaceId: "space-a", status: "queued" })[0],
    ).toMatchObject({
      id: "ob-a-1",
      status: "queued",
      error_reason: null,
      next_attempt_at: null,
    });

    store.scheduleRetry(
      "ob-a-1",
      "2026-11-30T01:05:00.000Z",
      "HTTP 503: Unavailable",
    );
    expect(
      store.listOutbox({
        spaceId: "space-a",
        status: "queued",
        dueBeforeIso: "2026-11-30T01:02:00.000Z",
      }),
    ).toEqual([]);
    expect(
      store
        .listOutbox({
          spaceId: "space-a",
          status: "queued",
          dueBeforeIso: "2026-11-30T01:05:00.000Z",
        })
        .map((item) => item.id),
    ).toEqual(["ob-a-1"]);

    store.discard("ob-a-1");
    expect(store.listOutbox({ spaceId: "space-a" })).toEqual([]);
    expect(store.listOutbox({ spaceId: "space-b" }).length).toBe(1);

    store.close();
  });

  test("advances tuple (xid, seq) cursor without skipping lower seq at higher xid", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    expect(store.getSyncCursor()).toEqual({ xid: 0, seq: 0 });

    store.applyDelta({
      cursorXid: 100,
      cursorSeq: 12,
      nextCursor: { xid: 100, seq: 12 },
      hasMore: true,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
    });
    expect(store.getSyncCursor()).toEqual({ xid: 100, seq: 12 });

    store.applyDelta({
      cursorXid: 101,
      cursorSeq: 11,
      nextCursor: { xid: 101, seq: 11 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
    });
    expect(store.getSyncCursor()).toEqual({ xid: 101, seq: 11 });

    store.close();
  });

  test("wipes every synced table, sync_meta, and sync_outbox to zero rows [control:wipe-empty]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    store.applyDelta({
      cursorXid: 20,
      cursorSeq: 5,
      nextCursor: { xid: 20, seq: 5 },
      hasMore: false,
      documents: [
        {
          id: "doc-wipe-1",
          spaceId: "space-a",
          kind: "web",
          title: "Doc",
          author: null,
          canonicalUrl: null,
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          syncXid: 20,
          updatedAt: "2026-11-30T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "snap-wipe-1",
          spaceId: "space-a",
          documentId: "doc-wipe-1",
          markdownContent: "# Body",
          extractedWith: "defuddle",
          contentHash: "h1",
          syncSeq: 2,
          syncXid: 20,
          capturedAt: "2026-11-30T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      highlights: [
        {
          id: "hl-wipe-1",
          spaceId: "space-a",
          documentId: "doc-wipe-1",
          text: "Passage",
          note: null,
          color: null,
          locationStart: null,
          contentHash: "h2",
          syncSeq: 3,
          syncXid: 20,
          updatedAt: "2026-11-30T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      recallCards: [
        {
          id: "card-wipe-1",
          spaceId: "space-a",
          highlightId: "hl-wipe-1",
          mode: "cloze",
          front: "Front",
          back: null,
          dueAt: "2026-11-30T00:00:00.000Z",
          reps: 0,
          muted: false,
          syncSeq: 4,
          syncXid: 20,
          updatedAt: "2026-11-30T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      notes: [
        {
          id: "note-wipe-1",
          spaceId: "space-a",
          title: "Note",
          slug: "note-wipe",
          bodyMarkdown: "Body",
          syncSeq: 5,
          syncXid: 20,
          updatedAt: "2026-11-30T00:00:00.000Z",
          deletedAt: null,
        },
      ],
    });
    store.enqueueOutbox(
      "ob-wipe-1",
      "save_url",
      { url: "https://almetia.com/wipe" },
      { spaceId: "space-a" },
    );

    expect(store.getTableRowCounts()).toEqual({
      documents: 1,
      documentSnapshots: 1,
      highlights: 1,
      recallCards: 1,
      notes: 1,
      syncMeta: 3,
      syncOutbox: 1,
    });

    wipe(store);

    expect(store.getTableRowCounts()).toEqual({
      documents: 0,
      documentSnapshots: 0,
      highlights: 0,
      recallCards: 0,
      notes: 0,
      syncMeta: 0,
      syncOutbox: 0,
    });
    expect(store.getSyncCursor()).toEqual({ xid: 0, seq: 0 });
    expect(store.getActiveSpaceId()).toBeNull();

    store.close();
  });
});
