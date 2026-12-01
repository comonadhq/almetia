import { describe, expect, test } from "bun:test";
import { SyncPushInputSchema } from "@almetia/schemas";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { listFailedOutboxEntries } from "./failed-outbox";
import {
  flushOutbox,
  queueOfflineCapture,
  queueOfflineDocumentProgress,
  queueOfflineDocumentTriage,
  queueOfflineHighlight,
  queueOfflineProjectCreate,
  queueOfflineProjectItemsAdd,
  queueOfflineProjectUpdate,
  queueOfflineSyncOp,
} from "./mobile-sync";
import { saveShare } from "./share-capture";

const DOC_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const SNAPSHOT_ID = "33333333-3333-4333-8333-333333333333";

describe("@almetia/mobile typed sync.push outbox helpers", () => {
  test("queues all typed offline helpers and flushes them in one /v1/sync/push batch", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-1");

    queueOfflineCapture(store, {
      id: "op-capture-1",
      url: "https://almetia.com/articles/sync-push",
      title: "Offline Sync Push",
      projectId: PROJECT_ID,
      fallbackToInbox: true,
      spaceId: "space-1",
    });
    queueOfflineHighlight(store, {
      id: "op-hl-1",
      documentId: DOC_ID,
      text: "Anchored mobile highlight",
      anchor: {
        snapshotId: SNAPSHOT_ID,
        exact: "Anchored mobile highlight",
        prefix: "Before ",
        suffix: " after",
        startOffset: 12,
        endOffset: 37,
      },
      spaceId: "space-1",
    });
    queueOfflineProjectCreate(store, {
      id: "op-proj-create",
      name: "Research Reading",
      descriptionMarkdown: "Notes on offline sync",
      spaceId: "space-1",
    });
    queueOfflineProjectUpdate(store, {
      clientOpId: "op-proj-update",
      id: PROJECT_ID,
      name: "Research Reading v2",
      status: "active",
      baseSyncSeq: 4,
      spaceId: "space-1",
    });
    queueOfflineProjectItemsAdd(store, {
      id: "op-proj-items",
      projectId: PROJECT_ID,
      items: [{ kind: "document", documentId: DOC_ID }],
      spaceId: "space-1",
    });
    queueOfflineDocumentProgress(store, {
      id: "op-progress",
      documentId: DOC_ID,
      readingProgress: 0.65,
      baseSyncSeq: 5,
      spaceId: "space-1",
    });
    queueOfflineDocumentTriage(store, {
      id: "op-triage",
      documentId: DOC_ID,
      readingStatus: "later",
      brainStatus: "evergreen",
      baseSyncSeq: 5,
      spaceId: "space-1",
    });
    queueOfflineSyncOp(
      store,
      {
        clientOpId: "op-note-1",
        kind: "note.upsert",
        slug: "sync-notes",
        title: "Sync Notes",
        bodyMarkdown: "Offline note body",
      },
      { spaceId: "space-1" },
    );

    const batches: ReturnType<typeof SyncPushInputSchema.parse>[] = [];
    const report = await flushOutbox({
      store,
      spaceId: "space-1",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T14:00:00.000Z",
      fetchFn: async (url, init) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-1" }), {
            status: 200,
          });
        }
        expect(url).toBe("http://api.local/v1/sync/push");
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        batches.push(parsed);
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
            })),
            serverTime: "2026-11-30T14:00:00.000Z",
          }),
          { status: 200 },
        );
      },
    });

    expect(batches).toHaveLength(1);
    expect(batches[0]?.ops.map((op) => op.kind)).toEqual([
      "capture.create",
      "highlight.create",
      "project.create",
      "project.update",
      "project.items.add",
      "document.update_progress",
      "document.triage",
      "note.upsert",
    ]);
    expect(report).toEqual({
      flushedCount: 8,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    });
    expect(store.listOutbox()).toEqual([]);

    store.close();
  });

  test("surfaces stale_base conflicts and rejected typed ops via listFailedOutboxEntries", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-1");

    queueOfflineProjectUpdate(store, {
      clientOpId: "op-stale-project",
      id: PROJECT_ID,
      name: "Stale Rename",
      baseSyncSeq: 1,
      spaceId: "space-1",
    });
    queueOfflineDocumentProgress(store, {
      id: "op-stale-progress",
      documentId: DOC_ID,
      readingProgress: 0.42,
      baseSyncSeq: 1,
      spaceId: "space-1",
    });
    queueOfflineSyncOp(
      store,
      {
        clientOpId: "op-note-conflict",
        kind: "note.upsert",
        slug: "conflict-note",
        title: "Conflict Note",
        bodyMarkdown: "Stale body",
        baseSyncSeq: 2,
      },
      { spaceId: "space-1" },
    );

    const report = await flushOutbox({
      store,
      spaceId: "space-1",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T14:05:00.000Z",
      fetchFn: async (url, init) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-1" }), {
            status: 200,
          });
        }
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "conflict",
              replayed: false,
              reason: "stale_base",
              message: "Server record is newer than client base",
              serverRecord: { id: op.clientOpId, syncSeq: 9 },
            })),
            serverTime: "2026-11-30T14:05:00.000Z",
          }),
          { status: 200 },
        );
      },
    });

    expect(report).toEqual({
      flushedCount: 0,
      failedCount: 3,
      queuedCount: 0,
      requiresSignIn: false,
    });

    const failed = listFailedOutboxEntries(store, "space-1");
    expect(failed).toMatchObject([
      {
        id: "op-stale-project",
        kind: "project.update",
        label: "Project edit",
        detail: "Stale Rename",
        reason: "stale_base: Server record is newer than client base",
      },
      {
        id: "op-stale-progress",
        kind: "document.update_progress",
        label: "Reading progress",
        detail: "42%",
        reason: "stale_base: Server record is newer than client base",
      },
      {
        id: "op-note-conflict",
        kind: "note.upsert",
        label: "Evergreen Note",
        detail: "Conflict Note",
        reason: "stale_base: Server record is newer than client base",
      },
    ]);

    store.close();
  });

  test("assigns saveShare bounded per-capture operation IDs for long and re-shared offline URLs", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-1");

    const longUrl = `https://almetia.com/read/${"q".repeat(300)}`;
    const firstShare = await saveShare({
      rawText: `Long read ${longUrl}`,
      store,
      spaceId: "space-1",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T15:00:00.000Z",
      fetchFn: async () => {
        throw new Error("Network offline");
      },
    });
    expect(firstShare.mode).toBe("queued_offline");

    const firstRow = store.listOutbox()[0];
    expect(firstRow).toBeDefined();
    expect(firstRow?.id.length ?? 999).toBeLessThanOrEqual(256);
    expect(firstRow?.id.startsWith("url:")).toBe(false);

    const pushedOpIds: string[] = [];
    const flushOne = await flushOutbox({
      store,
      spaceId: "space-1",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T15:01:00.000Z",
      fetchFn: async (url, init) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-1" }), {
            status: 200,
          });
        }
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        for (const op of parsed.ops) pushedOpIds.push(op.clientOpId);
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
            })),
            serverTime: "2026-11-30T15:01:00.000Z",
          }),
          { status: 200 },
        );
      },
    });
    expect(flushOne.flushedCount).toBe(1);

    const secondShare = await saveShare({
      rawText: `Long read ${longUrl}`,
      store,
      spaceId: "space-1",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T15:02:00.000Z",
      fetchFn: async () => {
        throw new Error("Network offline");
      },
    });
    expect(secondShare.mode).toBe("queued_offline");

    const flushTwo = await flushOutbox({
      store,
      spaceId: "space-1",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T15:03:00.000Z",
      fetchFn: async (url, init) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-1" }), {
            status: 200,
          });
        }
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        for (const op of parsed.ops) pushedOpIds.push(op.clientOpId);
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
            })),
            serverTime: "2026-11-30T15:03:00.000Z",
          }),
          { status: 200 },
        );
      },
    });
    expect(flushTwo.flushedCount).toBe(1);
    expect(pushedOpIds).toHaveLength(2);
    expect(pushedOpIds[0]).not.toBe(pushedOpIds[1]);

    store.close();
  });

  test("coalesces unattempted offline document progress updates for the same Document while keeping attempted rows intact", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-1");

    queueOfflineDocumentProgress(store, {
      id: "prog-1",
      documentId: DOC_ID,
      readingProgress: 0.25,
      baseSyncSeq: 5,
      baseUpdatedAt: "2026-11-30T14:00:00.000Z",
      spaceId: "space-1",
    });
    queueOfflineDocumentProgress(store, {
      id: "prog-2",
      documentId: DOC_ID,
      readingProgress: 0.75,
      baseSyncSeq: 5,
      baseUpdatedAt: "2026-11-30T14:00:00.000Z",
      spaceId: "space-1",
    });

    const queued = store.listOutbox({ spaceId: "space-1", status: "queued" });
    expect(queued).toHaveLength(1);
    expect(queued[0]?.id).toBe("prog-2");
    expect(JSON.parse(queued[0]?.payload_json ?? "{}")).toMatchObject({
      clientOpId: "prog-2",
      documentId: DOC_ID,
      readingProgress: 0.75,
      baseSyncSeq: 5,
      baseUpdatedAt: "2026-11-30T14:00:00.000Z",
    });

    store.scheduleRetry("prog-2", "2026-11-30T14:10:00.000Z", "HTTP 503");
    queueOfflineDocumentProgress(store, {
      id: "prog-3",
      documentId: DOC_ID,
      readingProgress: 0.9,
      baseSyncSeq: 5,
      spaceId: "space-1",
    });

    const afterAttempt = store.listOutbox({
      spaceId: "space-1",
      status: "queued",
    });
    expect(afterAttempt.map((item) => item.id)).toEqual(["prog-2", "prog-3"]);

    store.close();
  });
});
