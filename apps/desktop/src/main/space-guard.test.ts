import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { spaceGuard } from "./index";

describe("@almetia/desktop spaceGuard", () => {
  let tempDir = "";

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "almetia-desktop-guard-"));
  });

  afterAll(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  test("keeps local data for the same Space, warns when pending changes wait, and wipes SQLite file when token names a new Space", async () => {
    const dbPath = join(tempDir, "almetia-local.sqlite");
    const driver = await openAutoSqlite(dbPath);
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    store.applyDelta({
      cursorXid: 10,
      cursorSeq: 2,
      nextCursor: { xid: 10, seq: 2 },
      hasMore: false,
      documents: [
        {
          id: "doc-space-a",
          spaceId: "space-a",
          kind: "book",
          title: "Space A Book",
          author: "Homer",
          canonicalUrl: null,
          readingStatus: "archived",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 0.5,
          syncSeq: 1,
          syncXid: 10,
          updatedAt: "2026-11-30T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [
        {
          id: "hl-space-a",
          spaceId: "space-a",
          documentId: "doc-space-a",
          text: "Space A highlight",
          note: null,
          color: null,
          locationStart: null,
          contentHash: "hash-a",
          syncSeq: 2,
          syncXid: 10,
          updatedAt: "2026-11-30T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      recallCards: [],
      notes: [],
    });

    const sameSpace = await spaceGuard({
      store,
      dbPath,
      cloudApiBaseUrl: "http://cloud.local",
      cloudAuthToken: "token-a",
      fetchFn: async () =>
        new Response(JSON.stringify({ id: "space-a" }), { status: 200 }),
    });
    expect(sameSpace.status).toBe("kept");
    expect(sameSpace.wiped).toBe(false);
    expect(sameSpace.store.listDocuments().length).toBe(1);

    sameSpace.store.enqueueOutbox(
      "desktop-pending-a",
      "save_url",
      { url: "https://almetia.com/pending" },
      { spaceId: "space-a" },
    );

    const cancelled = await spaceGuard({
      store: sameSpace.store,
      dbPath,
      cloudApiBaseUrl: "http://cloud.local",
      cloudAuthToken: "token-b",
      fetchFn: async () =>
        new Response(JSON.stringify({ id: "space-b" }), { status: 200 }),
      confirmDiscardPending: () => false,
    });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.warned).toBe(true);
    expect(cancelled.store.listDocuments().length).toBe(1);

    let clearedKeys = 0;
    const switched = await spaceGuard({
      store: cancelled.store,
      dbPath,
      cloudApiBaseUrl: "http://cloud.local",
      cloudAuthToken: "token-b",
      fetchFn: async () =>
        new Response(JSON.stringify({ id: "space-b" }), { status: 200 }),
      confirmDiscardPending: (count) => count === 1,
      clearSessionKeys: () => {
        clearedKeys += 1;
      },
    });
    expect(switched.status).toBe("wiped");
    expect(switched.wiped).toBe(true);
    expect(switched.spaceId).toBe("space-b");
    expect(clearedKeys).toBe(1);
    expect(existsSync(dbPath)).toBe(true);
    expect(switched.store.getTableRowCounts()).toEqual({
      documents: 0,
      documentSnapshots: 0,
      highlights: 0,
      recallCards: 0,
      notes: 0,
      syncMeta: 1,
      syncOutbox: 0,
    });
    expect(switched.store.getActiveSpaceId()).toBe("space-b");
    expect(switched.store.getSyncCursor()).toEqual({ xid: 0, seq: 0 });

    switched.store.close();
  });
});
