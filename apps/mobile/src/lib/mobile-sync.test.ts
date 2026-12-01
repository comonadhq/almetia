import { describe, expect, test } from "bun:test";
import { SyncPushInputSchema } from "@almetia/schemas";
import {
  createLocalSpaceStore,
  flushOutbox as flushSqliteOutbox,
  openAutoSqlite,
} from "@almetia/sqlite-sync";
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

  test("excludes in-flight progress writes from coalescing and rebases edits queued mid-flush", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-1");

    queueOfflineDocumentProgress(store, {
      id: "prog-inflight",
      documentId: DOC_ID,
      readingProgress: 0.3,
      baseSyncSeq: 5,
      baseUpdatedAt: "2026-11-30T14:00:00.000Z",
      spaceId: "space-1",
    });

    let markPushInFlight: () => void = () => undefined;
    const pushInFlight = new Promise<void>((resolve) => {
      markPushInFlight = resolve;
    });
    let releasePushResponse: () => void = () => undefined;
    const pushCanFinish = new Promise<void>((resolve) => {
      releasePushResponse = resolve;
    });

    let serverSeq = 5;
    let serverUpdatedAt = "2026-11-30T14:00:00.000Z";
    let serverProgress = 0;
    let serverReadingStatus = "inbox";

    const firstFlushPromise = flushOutbox({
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
        markPushInFlight();
        await pushCanFinish;
        const results = parsed.ops.map((op) => {
          if (op.kind === "document.update_progress") {
            if (op.baseSyncSeq !== undefined && serverSeq > op.baseSyncSeq) {
              return {
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "conflict" as const,
                replayed: false,
                reason: "stale_base",
                message: "Stale base",
              };
            }
            serverSeq += 1;
            serverUpdatedAt = "2026-11-30T14:05:00.000Z";
            serverProgress = op.readingProgress;
            return {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied" as const,
              replayed: false,
              entityId: DOC_ID,
              serverRecord: {
                id: DOC_ID,
                syncSeq: serverSeq,
                updatedAt: serverUpdatedAt,
              },
            };
          }
          return {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "applied" as const,
            replayed: false,
          };
        });
        return new Response(
          JSON.stringify({ results, serverTime: serverUpdatedAt }),
          { status: 200 },
        );
      },
    });

    await pushInFlight;

    queueOfflineDocumentProgress(store, {
      id: "prog-mid-1",
      documentId: DOC_ID,
      readingProgress: 0.6,
      baseSyncSeq: 5,
      baseUpdatedAt: "2026-11-30T14:00:00.000Z",
      spaceId: "space-1",
    });
    queueOfflineDocumentProgress(store, {
      id: "prog-mid-2",
      documentId: DOC_ID,
      readingProgress: 0.85,
      baseSyncSeq: 5,
      baseUpdatedAt: "2026-11-30T14:00:00.000Z",
      spaceId: "space-1",
    });
    queueOfflineDocumentTriage(store, {
      id: "triage-mid",
      documentId: DOC_ID,
      readingStatus: "later",
      baseSyncSeq: 5,
      baseUpdatedAt: "2026-11-30T14:00:00.000Z",
      spaceId: "space-1",
    });

    expect(
      store
        .listOutbox({ spaceId: "space-1", status: "queued" })
        .map((item) => item.id),
    ).toEqual(["prog-inflight", "prog-mid-2", "triage-mid"]);

    releasePushResponse();
    const firstReport = await firstFlushPromise;
    expect(firstReport).toEqual({
      flushedCount: 1,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    });
    expect(serverProgress).toBe(0.3);

    const secondBatches: ReturnType<typeof SyncPushInputSchema.parse>[] = [];
    const secondReport = await flushOutbox({
      store,
      spaceId: "space-1",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T14:06:00.000Z",
      fetchFn: async (url, init) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-1" }), {
            status: 200,
          });
        }
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        secondBatches.push(parsed);
        const batchPreSeq = serverSeq;
        const results = parsed.ops.map((op) => {
          if (
            op.kind === "document.update_progress" ||
            op.kind === "document.triage"
          ) {
            if (op.baseSyncSeq !== undefined && batchPreSeq > op.baseSyncSeq) {
              return {
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "conflict" as const,
                replayed: false,
                reason: "stale_base",
                message: "Stale base",
              };
            }
            serverSeq += 1;
            if (op.kind === "document.update_progress") {
              serverProgress = op.readingProgress;
            } else if (op.readingStatus !== undefined) {
              serverReadingStatus = op.readingStatus;
            }
            return {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied" as const,
              replayed: false,
              entityId: DOC_ID,
              serverRecord: {
                id: DOC_ID,
                syncSeq: serverSeq,
                updatedAt: "2026-11-30T14:06:00.000Z",
              },
            };
          }
          return {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "applied" as const,
            replayed: false,
          };
        });
        return new Response(
          JSON.stringify({ results, serverTime: "2026-11-30T14:06:00.000Z" }),
          { status: 200 },
        );
      },
    });

    expect(secondReport).toEqual({
      flushedCount: 2,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    });
    expect(secondBatches).toHaveLength(1);
    const secondOps = secondBatches[0]?.ops ?? [];
    expect(secondOps.map((op) => op.clientOpId)).toEqual([
      "prog-mid-2",
      "triage-mid",
    ]);
    for (const op of secondOps) {
      if (
        op.kind === "document.update_progress" ||
        op.kind === "document.triage"
      ) {
        expect(op.baseSyncSeq).toBe(6);
        expect(op.baseUpdatedAt).toBe("2026-11-30T14:05:00.000Z");
      }
    }
    expect(serverProgress).toBe(0.85);
    expect(serverReadingStatus).toBe("later");

    store.close();
  });

  test("persists dispatched state before send so aborted or restarted progress writes are never coalesced or mutated", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-1");

    const t0 = "2026-11-30T16:00:00.000Z";
    const t1 = "2026-11-30T16:01:00.000Z";
    const t2 = "2026-11-30T16:02:00.000Z";

    store.applyDelta({
      cursorXid: 100,
      cursorSeq: 5,
      nextCursor: { xid: 100, seq: 5 },
      hasMore: false,
      documents: [
        {
          id: DOC_ID,
          spaceId: "space-1",
          kind: "web",
          title: "Aborted Dispatch Doc",
          author: null,
          canonicalUrl: "https://example.com/aborted-dispatch",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 5,
          syncXid: 100,
          updatedAt: t0,
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
    });

    queueOfflineDocumentProgress(store, {
      id: "prog-aborted-a",
      documentId: DOC_ID,
      readingProgress: 0.4,
      baseSyncSeq: 5,
      baseUpdatedAt: t0,
      spaceId: "space-1",
    });

    let serverSeq = 5;
    let serverProgress = 0;
    const committedOps = new Map<
      string,
      { readonly syncSeq: number; readonly updatedAt: string }
    >();

    const abortController = new AbortController();
    const abortedFlush = await flushSqliteOutbox({
      store,
      spaceId: "space-1",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: t1,
      signal: abortController.signal,
      fetchFn: async (_url, init) => {
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        for (const op of parsed.ops) {
          if (op.kind === "document.update_progress") {
            serverSeq += 1;
            serverProgress = op.readingProgress;
            committedOps.set(op.clientOpId, {
              syncSeq: serverSeq,
              updatedAt: t1,
            });
          }
        }
        abortController.abort();
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      },
    });
    expect(abortedFlush.flushedCount).toBe(0);
    expect(store.getOutboxItem("prog-aborted-a")?.attempt_count).toBe(0);
    expect(serverSeq).toBe(6);
    expect(serverProgress).toBe(0.4);

    const reopenedStore = createLocalSpaceStore(driver);
    reopenedStore.initSchema();

    queueOfflineDocumentProgress(reopenedStore, {
      id: "prog-after-abort-b",
      documentId: DOC_ID,
      readingProgress: 0.8,
      baseSyncSeq: 5,
      baseUpdatedAt: t0,
      spaceId: "space-1",
    });

    expect(
      reopenedStore
        .listOutbox({ spaceId: "space-1", status: "queued" })
        .map((item) => item.id),
    ).toEqual(["prog-aborted-a", "prog-after-abort-b"]);
    expect(
      reopenedStore.updateQueuedOutboxPayload("prog-aborted-a", {
        clientOpId: "prog-aborted-a",
        kind: "document.update_progress",
        documentId: DOC_ID,
        readingProgress: 0.4,
        baseSyncSeq: 6,
      }),
    ).toBe(false);

    const sentOpIds: string[] = [];
    const recoveryFlush = await flushOutbox({
      store: reopenedStore,
      spaceId: "space-1",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: t2,
      fetchFn: async (url, init) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: "space-1" }), {
            status: 200,
          });
        }
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        let batchPreSeq: number | null = null;
        const results = parsed.ops.map((op) => {
          sentOpIds.push(op.clientOpId);
          if (op.kind !== "document.update_progress") {
            return {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied" as const,
              replayed: false,
            };
          }
          const prior = committedOps.get(op.clientOpId);
          if (prior !== undefined) {
            batchPreSeq = op.baseSyncSeq ?? prior.syncSeq;
            return {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied" as const,
              replayed: true,
              entityId: DOC_ID,
              serverRecord: {
                id: DOC_ID,
                readingProgress: 0.4,
                syncSeq: prior.syncSeq,
                updatedAt: prior.updatedAt,
              },
            };
          }
          const effectiveSeq = batchPreSeq ?? serverSeq;
          if (op.baseSyncSeq !== undefined && effectiveSeq > op.baseSyncSeq) {
            return {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "conflict" as const,
              replayed: false,
              reason: "stale_base",
              message: "Document has a newer version on the server",
            };
          }
          serverSeq += 1;
          serverProgress = op.readingProgress;
          return {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "applied" as const,
            replayed: false,
            entityId: DOC_ID,
            serverRecord: {
              id: DOC_ID,
              readingProgress: op.readingProgress,
              syncSeq: serverSeq,
              updatedAt: t2,
            },
          };
        });
        return new Response(JSON.stringify({ results, serverTime: t2 }), {
          status: 200,
        });
      },
    });

    expect(sentOpIds).toEqual(["prog-aborted-a", "prog-after-abort-b"]);
    expect(recoveryFlush).toEqual({
      flushedCount: 2,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    });
    expect(serverProgress).toBe(0.8);
    expect(reopenedStore.listDocuments()[0]?.sync_seq).toBe(7);
    expect(reopenedStore.listDocuments()[0]?.reading_progress).toBe(0.8);

    reopenedStore.close();
  });
});
