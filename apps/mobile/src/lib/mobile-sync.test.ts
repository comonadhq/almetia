import { describe, expect, test } from "bun:test";
import { crc32 } from "node:zlib";
import {
  projectMarkdownToReaderText,
  resolveHighlightAnchor,
  SyncPushInputSchema,
} from "@almetia/schemas";
import {
  createLocalSpaceStore,
  flushOutbox as flushSqliteOutbox,
  openAutoSqlite,
} from "@almetia/sqlite-sync";
import { listFailedOutboxEntries } from "./failed-outbox";
import {
  markMobileSpaceVerified,
  readVerifiedDocumentReaderView,
  readVerifiedLibraryView,
  resetMobileSpaceVerificationState,
} from "./mobile-space-view";
import {
  drainPendingAppGroupShares,
  ensureDocumentSnapshot,
  flushOutbox,
  getMobileSyncEpoch,
  invalidateMobileSync,
  queueAnchoredHighlight,
  queueOfflineCapture,
  queueOfflineDocumentProgress,
  queueOfflineDocumentTriage,
  queueOfflineHighlight,
  queueOfflineProjectCreate,
  queueOfflineProjectItemsAdd,
  queueOfflineProjectUpdate,
  queueOfflineSyncOp,
  queueReadingProgress,
  runActiveMobileSpaceSync,
  syncMobileSpace,
} from "./mobile-sync";
import {
  drainForegroundSharedCaptures,
  saveShare,
  startForegroundShareDrainBootstrap,
} from "./share-capture";
import {
  createCoalescedSyncScheduler,
  invalidateMobileSync as invalidateLifecycleSync,
} from "./sync-lifecycle";
import {
  createInMemoryAppGroupBackend,
  PENDING_CAPTURES_DIR,
  PENDING_MEDIA_DIR,
  PROJECTS_SNAPSHOT_FILE,
  ProjectsSnapshotSchema,
  writePendingCaptureAtomic,
} from "./share-queue";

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

  test("[criterion:B10-DOWNLOAD-1] queues Space-authorized anchored Highlights and progress, re-fetches evicted Snapshots with full columns, and writes 0 rows if sign-out aborts mid-refetch", async () => {
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const userId = "user-reader-1";
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver, { snapshotCacheCapBytes: 120 });
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, userId);

    const markdown = "# Mobile Reader 🚀\n\nAnchored passage with 👨‍👩‍👧‍👦 emoji.";
    const projection = projectMarkdownToReaderText(markdown);
    const targetPhrase = "Anchored passage with 👨‍👩‍👧‍👦 emoji.";
    const startOffset = projection.plainText.indexOf(targetPhrase);
    const endOffset = startOffset + targetPhrase.length;

    const unauthorizedHighlight = queueAnchoredHighlight(store, {
      documentId: DOC_ID,
      selection: {
        snapshotId: SNAPSHOT_ID,
        plainText: projection.plainText,
        startOffset,
        endOffset,
        exact: targetPhrase,
      },
      sessionUserId: "wrong-user",
    });
    expect(unauthorizedHighlight).toEqual({
      ok: false,
      error: "unauthorized_space",
    });
    expect(store.listOutbox()).toEqual([]);

    const queuedHighlight = queueAnchoredHighlight(store, {
      id: "op-anchored-hl-1",
      documentId: DOC_ID,
      selection: {
        snapshotId: SNAPSHOT_ID,
        plainText: projection.plainText,
        startOffset,
        endOffset,
        exact: targetPhrase,
      },
      note: "Saved offline on iPhone",
      color: "amber",
      sessionUserId: userId,
    });
    expect(queuedHighlight.ok).toBe(true);
    if (queuedHighlight.ok) {
      expect(
        resolveHighlightAnchor(
          projection.plainText,
          queuedHighlight.value.anchor,
          SNAPSHOT_ID,
        ).status,
      ).toBe("exact");
    }

    store.applyDelta({
      cursorXid: 10,
      cursorSeq: 5,
      nextCursor: { xid: 10, seq: 5 },
      hasMore: false,
      documents: [
        {
          id: DOC_ID,
          spaceId,
          kind: "web",
          title: "Evicted Reader Doc",
          author: null,
          canonicalUrl: "https://example.com/evicted-reader",
          readingStatus: "archived",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 1,
          syncSeq: 5,
          syncXid: 10,
          updatedAt: "2026-11-30T10:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: SNAPSHOT_ID,
          spaceId,
          documentId: DOC_ID,
          markdownContent: "x".repeat(200),
          extractedWith: "defuddle",
          contentHash: "hash-before-evict",
          syncSeq: 5,
          syncXid: 10,
          capturedAt: "2026-11-30T10:00:00.000Z",
          deletedAt: null,
        },
      ],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
    });
    expect(store.getDocumentDownloadState(DOC_ID)).toBe("evicted");

    const queuedProgress = queueReadingProgress(store, {
      id: "op-progress-1",
      documentId: DOC_ID,
      readingProgress: 0.72,
      sessionUserId: userId,
    });
    expect(queuedProgress.ok).toBe(true);

    const fetched = await ensureDocumentSnapshot({
      store,
      documentId: DOC_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      sessionUserId: userId,
      nowIso: "2026-11-30T12:00:00.000Z",
      fetchFn: async (url) => {
        expect(url).toBe(
          `http://api.local/v1/documents/detail?documentId=${DOC_ID}`,
        );
        return new Response(
          JSON.stringify({
            document: { id: DOC_ID, spaceId },
            snapshot: {
              id: SNAPSHOT_ID,
              markdownContent: markdown,
              contentHash: "hash-refetched-full",
              extractedWith: "defuddle",
              syncSeq: 9,
              syncXid: 42,
              capturedAt: "2026-11-30T11:55:00.000Z",
            },
          }),
          { status: 200 },
        );
      },
    });
    expect(fetched.kind).toBe("fetched");
    if (fetched.kind === "fetched") {
      expect(fetched.snapshot.content_hash).toBe("hash-refetched-full");
      expect(fetched.snapshot.sync_seq).toBe(9);
      expect(fetched.snapshot.sync_xid).toBe(42);
      expect(fetched.snapshot.byte_size).toBe(
        new TextEncoder().encode(markdown).byteLength,
      );
    }
    expect(store.getDocumentDownloadState(DOC_ID)).toBe("downloaded");

    const cachedSecond = await ensureDocumentSnapshot({
      store,
      documentId: DOC_ID,
      apiBaseUrl: "http://api.local",
      authToken: "",
      sessionUserId: userId,
      nowIso: "2026-11-30T12:05:00.000Z",
      fetchFn: async () => {
        throw new Error("Offline cached read must not hit network");
      },
    });
    expect(cachedSecond.kind).toBe("cached");
    if (cachedSecond.kind === "cached") {
      expect(cachedSecond.snapshot.last_accessed_at).toBe(
        "2026-11-30T12:05:00.000Z",
      );
    }

    const docNeverId = "44444444-4444-4444-8444-444444444444";
    let releaseFetch: () => void = () => {};
    const fetchWaiting = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let markFetchStarted: () => void = () => {};
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });

    const refetchPromise = ensureDocumentSnapshot({
      store,
      documentId: docNeverId,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      sessionUserId: userId,
      fetchFn: async () => {
        markFetchStarted();
        await fetchWaiting;
        return new Response(
          JSON.stringify({
            document: { id: docNeverId, spaceId },
            snapshot: {
              id: "55555555-5555-4555-8555-555555555555",
              markdownContent: "Must never persist after sign-out",
              contentHash: "hash-aborted",
              extractedWith: "defuddle",
              syncSeq: 12,
              syncXid: 50,
              capturedAt: "2026-11-30T12:10:00.000Z",
            },
          }),
          { status: 200 },
        );
      },
    });
    await fetchStarted;
    invalidateMobileSync();
    store.wipe();
    releaseFetch();

    const cancelledOutcome = await refetchPromise;
    expect(cancelledOutcome).toEqual({ kind: "cancelled" });
    expect(store.getLatestSnapshot(docNeverId)).toBeNull();
    expect(store.getTableRowCounts().documentSnapshots).toBe(0);

    store.close();
  });

  test("reconciles queued offline anchored Highlights with their server-assigned identity without duplicating", async () => {
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const userId = "user-hl-reconcile";
    const docId = "22222222-2222-4222-8222-222222222222";
    const snapId = "33333333-3333-4333-8333-333333333333";
    const serverHighlightId = "99999999-9999-4999-8999-999999999999";

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, userId);
    resetMobileSpaceVerificationState();
    markMobileSpaceVerified({
      userId,
      spaceId,
      syncEpoch: getMobileSyncEpoch(),
      store,
    });

    const plainText = "Reconcile this exact offline passage across sync.";
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 2,
      nextCursor: { xid: 1, seq: 2 },
      hasMore: false,
      documents: [
        {
          id: docId,
          spaceId,
          kind: "web",
          title: "Reconcile Test Doc",
          author: null,
          canonicalUrl: "https://example.com/reconcile",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0.2,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: "2026-12-01T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: snapId,
          spaceId,
          documentId: docId,
          markdownContent: plainText,
          extractedWith: "defuddle",
          contentHash: "hash-reconcile",
          syncSeq: 2,
          syncXid: 1,
          capturedAt: "2026-12-01T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
    });

    const phrase = "exact offline passage";
    const startOffset = plainText.indexOf(phrase);
    const queued = queueAnchoredHighlight(store, {
      documentId: docId,
      selection: {
        snapshotId: snapId,
        plainText,
        startOffset,
        endOffset: startOffset + phrase.length,
        exact: phrase,
      },
      note: "Offline note",
      color: "blue",
      sessionUserId: userId,
    });
    expect(queued.ok).toBe(true);
    if (!queued.ok) {
      throw new Error("Expected highlight to queue");
    }

    const beforeSyncView = readVerifiedDocumentReaderView({
      documentId: docId,
      sessionUserId: userId,
      getStore: () => store,
    });
    expect(beforeSyncView.highlights).toHaveLength(1);
    expect(beforeSyncView.highlights[0]?.id).toBe(queued.value.outboxId);
    expect(beforeSyncView.highlights[0]?.text).toBe(phrase);
    expect(beforeSyncView.highlights[0]?.color).toBe("blue");

    const flushResult = await flushOutbox({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      userId,
      fetchFn: async (url) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: spaceId }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: queued.value.outboxId,
                kind: "highlight.create",
                status: "applied",
                replayed: false,
                entityId: serverHighlightId,
                serverRecord: {
                  id: serverHighlightId,
                  spaceId,
                  documentId: docId,
                  text: phrase,
                  note: "Offline note",
                  color: "blue",
                  anchor: queued.value.anchor,
                  contentHash: "hash-server-hl",
                  syncSeq: 10,
                  syncXid: 2,
                  updatedAt: "2026-12-01T00:05:00.000Z",
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(flushResult.flushedCount).toBe(1);

    const afterFlushView = readVerifiedDocumentReaderView({
      documentId: docId,
      sessionUserId: userId,
      getStore: () => store,
    });
    expect(afterFlushView.highlights).toHaveLength(1);
    expect(afterFlushView.highlights[0]?.id).toBe(serverHighlightId);
    expect(afterFlushView.highlights[0]?.color).toBe("blue");

    store.applyDelta({
      cursorXid: 2,
      cursorSeq: 10,
      nextCursor: { xid: 2, seq: 10 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: serverHighlightId,
          spaceId,
          documentId: docId,
          text: phrase,
          note: "Offline note",
          color: "blue",
          locationStart: null,
          anchor: queued.value.anchor,
          contentHash: "hash-server-hl",
          syncSeq: 10,
          syncXid: 2,
          updatedAt: "2026-12-01T00:05:00.000Z",
          deletedAt: null,
        },
      ],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
    });

    const afterPullView = readVerifiedDocumentReaderView({
      documentId: docId,
      sessionUserId: userId,
      getStore: () => store,
    });
    expect(afterPullView.highlights).toHaveLength(1);
    expect(afterPullView.highlights[0]?.id).toBe(serverHighlightId);
    expect(afterPullView.highlights[0]?.color).toBe("blue");

    store.close();
  });

  test("preserves pending offline reading progress in Reader and Library views when reopening before sync", async () => {
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const userId = "user-offline-progress";
    const docId = "22222222-2222-4222-8222-222222222225";

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, userId);
    resetMobileSpaceVerificationState();
    markMobileSpaceVerified({
      userId,
      spaceId,
      syncEpoch: getMobileSyncEpoch(),
      store,
    });

    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      nextCursor: { xid: 1, seq: 1 },
      hasMore: false,
      documents: [
        {
          id: docId,
          spaceId,
          kind: "web",
          title: "Offline Progress Doc",
          author: null,
          canonicalUrl: "https://example.com/offline-progress",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0.15,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: "2026-12-01T00:00:00.000Z",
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

    const firstQueued = queueReadingProgress(store, {
      documentId: docId,
      readingProgress: 0.72,
      sessionUserId: userId,
    });
    expect(firstQueued.ok).toBe(true);

    const reopenedReader = readVerifiedDocumentReaderView({
      documentId: docId,
      sessionUserId: userId,
      getStore: () => store,
    });
    expect(reopenedReader.document?.reading_progress).toBe(0.72);

    const libraryView = readVerifiedLibraryView({
      sessionUserId: userId,
      getStore: () => store,
    });
    expect(
      libraryView.docs.find((doc) => doc.id === docId)?.reading_progress,
    ).toBe(0.72);

    const secondQueued = queueReadingProgress(store, {
      documentId: docId,
      readingProgress: 0.85,
      sessionUserId: userId,
    });
    expect(secondQueued.ok).toBe(true);

    expect(
      readVerifiedDocumentReaderView({
        documentId: docId,
        sessionUserId: userId,
        getStore: () => store,
      }).document?.reading_progress,
    ).toBe(0.85);

    store.close();
  });

  test("[control:b12-sync-queue-idempotent] serializes concurrent foreground and background App Group drains through sync.push, refreshes projects-snapshot.json, and clears snapshot on HTTP 401", async () => {
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const userId = "user-share-drain";
    const projectActiveId = "33333333-3333-4333-8333-333333333331";
    const projectArchivedId = "33333333-3333-4333-8333-333333333332";
    const urlCaptureId = "44444444-4444-4444-8444-444444444441";
    const passageCaptureId = "44444444-4444-4444-8444-444444444442";

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, userId);
    resetMobileSpaceVerificationState();
    markMobileSpaceVerified({
      userId,
      spaceId,
      syncEpoch: getMobileSyncEpoch(),
      store,
    });

    const appGroup = createInMemoryAppGroupBackend();
    await writePendingCaptureAtomic(appGroup, {
      version: 1,
      captureId: urlCaptureId,
      spaceId,
      kind: "url",
      url: "https://example.com/native-share-article",
      title: "Native Share Article",
      projectId: projectActiveId,
      createdAt: "2026-12-01T08:00:00.000Z",
    });
    await writePendingCaptureAtomic(appGroup, {
      version: 1,
      captureId: passageCaptureId,
      spaceId,
      kind: "passage",
      text: "Selected quote from Safari share sheet.",
      note: "Check later",
      sourceTitle: "Safari Quote Source",
      sourceUrl: "https://example.com/quote-source",
      createdAt: "2026-12-01T08:01:00.000Z",
    });

    const pushedOpIds: string[] = [];
    const pushedKinds: string[] = [];

    const mockFetch = async (
      url: string,
      init?: RequestInit,
    ): Promise<Response> => {
      if (url.endsWith("/v1/space/me")) {
        return new Response(JSON.stringify({ id: spaceId }), { status: 200 });
      }
      if (url.endsWith("/v1/sync/push")) {
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(String(init?.body ?? "{}")),
        );
        for (const op of parsed.ops) {
          pushedOpIds.push(op.clientOpId);
          pushedKinds.push(op.kind);
        }
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              status: "applied",
            })),
          }),
          { status: 200 },
        );
      }
      if (url.includes("/v1/sync/pull")) {
        return new Response(
          JSON.stringify({
            cursorXid: 10,
            cursorSeq: 2,
            nextCursor: { xid: 10, seq: 2 },
            hasMore: false,
            documents: [],
            snapshots: [],
            highlights: [],
            recallCards: [],
            notes: [],
            projects: [
              {
                id: projectActiveId,
                spaceId,
                name: "Pilot Reading",
                descriptionMarkdown: "",
                status: "active",
                syncSeq: 1,
                syncXid: 10,
                updatedAt: "2026-12-01T08:02:00.000Z",
                deletedAt: null,
              },
              {
                id: projectArchivedId,
                spaceId,
                name: "Archived List",
                descriptionMarkdown: "",
                status: "archived",
                syncSeq: 2,
                syncXid: 10,
                updatedAt: "2026-12-01T08:02:00.000Z",
                deletedAt: null,
              },
            ],
            projectItems: [],
            captureEvents: [],
          }),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const [foregroundResult, backgroundOutcome, directDrain] =
      await Promise.all([
        syncMobileSpace({
          store,
          userId,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-ok",
          nowIso: "2026-12-01T08:05:00.000Z",
          appGroupBackend: appGroup,
          fetchFn: mockFetch,
        }),
        runActiveMobileSpaceSync({
          getAccessToken: async () => "jwt-ok",
          getStore: () => store,
          userId,
          apiBaseUrl: "http://api.local",
          nowIso: "2026-12-01T08:05:01.000Z",
          appGroupBackend: appGroup,
          switchSpace: async () => ({ status: "unchanged" }),
          updateWidget: () => {},
          fetchFn: mockFetch,
        }),
        drainPendingAppGroupShares({
          store,
          authorizedSpaceId: spaceId,
          sessionUserId: userId,
          appGroupBackend: appGroup,
        }),
      ]);

    expect(foregroundResult.requiresSignIn).toBe(false);
    expect(backgroundOutcome.ok).toBe(true);
    expect(directDrain.enqueuedCount).toBe(0);
    expect(pushedOpIds).toEqual([urlCaptureId, passageCaptureId]);
    expect(pushedKinds).toEqual([
      "capture.create",
      "highlight.standalone.create",
    ]);
    expect(await appGroup.listFiles(PENDING_CAPTURES_DIR)).toEqual([]);

    const rawSnapshot = await appGroup.readFile(PROJECTS_SNAPSHOT_FILE);
    expect(rawSnapshot).not.toBeNull();
    const parsedSnapshot = ProjectsSnapshotSchema.parse(
      JSON.parse(rawSnapshot ?? "{}"),
    );
    expect(parsedSnapshot.spaceId).toBe(spaceId);
    expect(parsedSnapshot.projects).toEqual([
      { id: projectActiveId, name: "Pilot Reading" },
    ]);

    const offlineCaptureId = "44444444-4444-4444-8444-444444444443";
    await writePendingCaptureAtomic(appGroup, {
      version: 1,
      captureId: offlineCaptureId,
      spaceId,
      kind: "url",
      url: "https://example.com/offline-foreground-drain",
      createdAt: "2026-12-01T08:06:00.000Z",
    });

    const offlineDrain = await drainForegroundSharedCaptures({
      sessionUserId: userId,
      getStore: () => store,
      appGroupBackend: appGroup,
      syncActiveSpace: async () => {
        throw new Error("Network offline");
      },
    });
    expect(offlineDrain.mode).toBe("drained_offline");
    if (offlineDrain.mode === "drained_offline") {
      expect(offlineDrain.result.enqueuedCount).toBe(1);
    }
    expect(store.getOutboxItem(offlineCaptureId)?.kind).toBe("capture.create");
    expect(await appGroup.listFiles(PENDING_CAPTURES_DIR)).toEqual([]);

    const auth401 = await syncMobileSpace({
      store,
      userId,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-revoked",
      appGroupBackend: appGroup,
      fetchFn: async () =>
        new Response(JSON.stringify({ message: "Unauthorized" }), {
          status: 401,
        }),
    });
    expect(auth401.requiresSignIn).toBe(true);
    expect(await appGroup.readFile(PROJECTS_SNAPSHOT_FILE)).toBeNull();

    store.close();
  });

  test("drains queued App Group shares immediately on an already-active offline cold start and on background-to-active transitions", async () => {
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const userId = "user-cold-start-drain";
    const coldCaptureId = "44444444-4444-4444-8444-444444444451";
    const resumeCaptureId = "44444444-4444-4444-8444-444444444452";

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, userId);
    resetMobileSpaceVerificationState();

    const appGroup = createInMemoryAppGroupBackend();
    await writePendingCaptureAtomic(appGroup, {
      version: 1,
      captureId: coldCaptureId,
      spaceId,
      kind: "url",
      url: "https://example.com/cold-start-offline-share",
      createdAt: "2026-12-01T10:10:00.000Z",
    });

    let emitAppState: (nextState: string) => void = () => {};
    let drainCalls = 0;
    const drainPromises: Promise<unknown>[] = [];

    const stop = startForegroundShareDrainBootstrap({
      initialState: "active",
      subscribeAppState: (listener) => {
        emitAppState = listener;
        return () => {
          emitAppState = () => {};
        };
      },
      drain: () => {
        drainCalls += 1;
        const p = drainForegroundSharedCaptures({
          sessionUserId: userId,
          getStore: () => store,
          appGroupBackend: appGroup,
          syncActiveSpace: async () => {
            throw new Error("Offline cold start");
          },
        });
        drainPromises.push(p);
        return p;
      },
    });

    await Promise.all(drainPromises);
    expect(drainCalls).toBe(1);
    expect(store.getOutboxItem(coldCaptureId)?.kind).toBe("capture.create");
    expect(await appGroup.listFiles(PENDING_CAPTURES_DIR)).toEqual([]);

    await writePendingCaptureAtomic(appGroup, {
      version: 1,
      captureId: resumeCaptureId,
      spaceId,
      kind: "url",
      url: "https://example.com/resume-offline-share",
      createdAt: "2026-12-01T10:11:00.000Z",
    });

    emitAppState("background");
    emitAppState("active");
    await Promise.all(drainPromises);
    expect(drainCalls).toBe(2);
    expect(store.getOutboxItem(resumeCaptureId)?.kind).toBe("capture.create");
    expect(await appGroup.listFiles(PENDING_CAPTURES_DIR)).toEqual([]);

    stop();

    let bgDrainCalls = 0;
    const stopBg = startForegroundShareDrainBootstrap({
      initialState: "background",
      subscribeAppState: () => () => {},
      drain: async () => {
        bgDrainCalls += 1;
      },
    });
    expect(bgDrainCalls).toBe(0);
    stopBg();

    store.close();
  });

  test("uploads staged App Group image captures during syncMobileSpace before pulling delta and deletes staged files after ack", async () => {
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const userId = "user-image-sync";
    const captureId = "55555555-5555-4555-8555-555555555551";
    const mediaId = "66666666-6666-4666-8666-666666666661";

    const u32BE = (n: number): number[] => [
      (n >>> 24) & 0xff,
      (n >>> 16) & 0xff,
      (n >>> 8) & 0xff,
      n & 0xff,
    ];
    const pngChunk = (type: string, data: readonly number[]): number[] => {
      const typeAndData = [
        ...Array.from(type, (ch) => ch.charCodeAt(0)),
        ...data,
      ];
      return [
        ...u32BE(data.length),
        ...typeAndData,
        ...u32BE(crc32(Uint8Array.from(typeAndData)) >>> 0),
      ];
    };
    const pngBytes = new Uint8Array([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      ...pngChunk("IHDR", [...u32BE(4), ...u32BE(4), 8, 2, 0, 0, 0]),
      ...pngChunk(
        "IDAT",
        [0x78, 0x9c, 0x63, 0x02, 0x00, 0x00, 0x02, 0x00, 0x01],
      ),
      ...pngChunk("IEND", []),
    ]);

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, userId);

    const appGroup = createInMemoryAppGroupBackend();
    appGroup.writeBinaryFile(`${PENDING_MEDIA_DIR}/${captureId}.png`, pngBytes);
    await writePendingCaptureAtomic(appGroup, {
      version: 1,
      captureId,
      spaceId,
      kind: "image",
      mediaFileName: `${captureId}.png`,
      mimeType: "image/png",
      byteSize: pngBytes.byteLength,
      width: 4,
      height: 4,
      title: "Page Photo",
      caption: "Margin diagram",
      createdAt: "2026-12-09T11:00:00.000Z",
    });

    const order: string[] = [];
    const result = await syncMobileSpace({
      store,
      userId,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-valid",
      appGroupBackend: appGroup,
      fetchFn: async (input, init) => {
        const url = String(input);
        order.push(`${init?.method ?? "GET"} ${url}`);
        if (url === "http://api.local/v1/space/me") {
          return new Response(JSON.stringify({ id: spaceId }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === "http://api.local/v1/media/uploads") {
          return new Response(
            JSON.stringify({
              mediaId,
              storageKey: `${spaceId}/${mediaId}`,
              uploadUrl: "http://storage.local/upload/img-1",
              token: "tok",
              expiresAt: "2026-12-09T12:00:00.000Z",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "http://storage.local/upload/img-1") {
          return new Response(null, { status: 200 });
        }
        if (url === "http://api.local/v1/media/finalize") {
          return new Response(
            JSON.stringify({
              media: {
                id: mediaId,
                spaceId,
                storageKey: `${spaceId}/${mediaId}`,
                contentHash: "b".repeat(64),
                mimeType: "image/png",
                byteSize: pngBytes.byteLength,
                width: 4,
                height: 4,
                origin: "share",
                sourceUrl: null,
                status: "ready",
                expiresAt: null,
                createdAt: "2026-12-09T11:00:00.000Z",
                updatedAt: "2026-12-09T11:00:00.000Z",
              },
              deduplicated: false,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "http://api.local/v1/captures/image") {
          return new Response(
            JSON.stringify({
              captureEventId: "77777777-7777-4777-8777-777777777771",
              documentId: "77777777-7777-4777-8777-777777777772",
              snapshotId: "77777777-7777-4777-8777-777777777773",
              mediaId,
              duplicate: false,
              resolvedToInbox: true,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.startsWith("http://api.local/v1/sync/pull")) {
          return new Response(
            JSON.stringify({
              cursorXid: 1,
              cursorSeq: 1,
              hasMore: false,
              documents: [],
              snapshots: [],
              highlights: [],
              recallCards: [],
              notes: [],
              projects: [],
              projectItems: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });

    expect(result.requiresSignIn).toBe(false);
    expect(result.flushedCount).toBe(1);
    expect(order).toEqual([
      "GET http://api.local/v1/space/me",
      "POST http://api.local/v1/media/uploads",
      "PUT http://storage.local/upload/img-1",
      "POST http://api.local/v1/media/finalize",
      "POST http://api.local/v1/captures/image",
      "GET http://api.local/v1/sync/pull?sinceXid=0&sinceSeq=0&limit=200",
    ]);
    expect(await appGroup.listFiles(PENDING_CAPTURES_DIR)).toEqual([]);
    expect(await appGroup.listFiles(PENDING_MEDIA_DIR)).toEqual([]);

    store.close();
  });

  test("coalesces reconnect bursts into one drain, runs one follow-up for mid-drain work, and drops follow-ups on invalidation [criterion:SYNC-1] [control:reconnect-coalesce]", async () => {
    let activeCount = 0;
    let maxConcurrent = 0;
    let totalRuns = 0;
    let releaseFirstRun: () => void = () => {};

    const scheduler = createCoalescedSyncScheduler(async () => {
      totalRuns += 1;
      activeCount += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      if (totalRuns === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstRun = resolve;
        });
      }
      activeCount -= 1;
    });

    const p1 = scheduler.trigger();
    const p2 = scheduler.trigger();
    const p3 = scheduler.trigger();
    await Promise.resolve();
    expect(totalRuns).toBe(1);

    const midDrainTrigger = scheduler.trigger();
    const midDrainBurst = scheduler.trigger();
    releaseFirstRun();
    await Promise.all([p1, p2, p3, midDrainTrigger, midDrainBurst]);

    expect(maxConcurrent).toBe(1);
    expect(totalRuns).toBe(2);

    let releaseSecondCycle: () => void = () => {};
    const cancellingScheduler = createCoalescedSyncScheduler(async () => {
      totalRuns += 1;
      if (totalRuns === 3) {
        await new Promise<void>((resolve) => {
          releaseSecondCycle = resolve;
        });
      }
    });
    const first = cancellingScheduler.trigger();
    await Promise.resolve();
    const queuedDuringInvalidation = cancellingScheduler.trigger();
    const invalidatePromise = invalidateLifecycleSync();
    releaseSecondCycle();
    await Promise.all([first, queuedDuringInvalidation, invalidatePromise]);
    expect(totalRuns).toBe(3);
  });

  test("resumes mid-drain disconnects before and after server ack using original keys and tuple cursor order [criterion:SYNC-2] [prop:reading-s1-replay] [control:mid-drain-disconnect]", async () => {
    const spaceId = "11111111-1111-4111-8111-111111111199";
    const userId = "user-sync-2";
    const opKey = "99999999-9999-4999-8999-999999999901";
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, userId);
    resetMobileSpaceVerificationState();
    markMobileSpaceVerified({
      userId,
      spaceId,
      syncEpoch: getMobileSyncEpoch(),
      store,
    });

    queueOfflineCapture(store, {
      id: opKey,
      url: "https://example.com/sync-2-article",
      spaceId,
    });

    const seenPushKeys: string[] = [];
    const appliedKeys = new Set<string>();
    const pullCursors: string[] = [];
    let phase: "drop_before_ack" | "drop_after_ack_lost_pull" | "online" =
      "drop_before_ack";

    const fetchFn = async (
      url: string,
      init?: RequestInit,
    ): Promise<Response> => {
      if (url.endsWith("/v1/space/me")) {
        return new Response(JSON.stringify({ id: spaceId }), { status: 200 });
      }
      if (url.endsWith("/v1/sync/push")) {
        const body = SyncPushInputSchema.parse(
          JSON.parse(String(init?.body ?? "{}")),
        );
        for (const op of body.ops) {
          seenPushKeys.push(op.clientOpId);
        }
        if (phase === "drop_before_ack") {
          throw new TypeError("network lost before ack");
        }
        const results = body.ops.map((op) => {
          const already = appliedKeys.has(op.clientOpId);
          appliedKeys.add(op.clientOpId);
          return {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "applied",
            replayed: already,
            entityId: DOC_ID,
          };
        });
        if (phase === "drop_after_ack_lost_pull") {
          throw new TypeError("network lost after server applied");
        }
        return new Response(JSON.stringify({ results }), { status: 200 });
      }
      if (url.includes("/v1/sync/pull")) {
        if (phase === "drop_before_ack") {
          throw new TypeError("network still disconnected during pull");
        }
        const parsedUrl = new URL(url);
        const sinceXid = parsedUrl.searchParams.get("sinceXid") ?? "0";
        const sinceSeq = parsedUrl.searchParams.get("sinceSeq") ?? "0";
        pullCursors.push(`${sinceXid}:${sinceSeq}`);
        if (sinceSeq === "0") {
          return new Response(
            JSON.stringify({
              cursorXid: 1,
              cursorSeq: 1,
              nextCursor: { xid: 1, seq: 1 },
              hasMore: true,
              documents: [
                {
                  id: DOC_ID,
                  spaceId,
                  kind: "web",
                  title: "Sync 2 Article",
                  author: null,
                  canonicalUrl: "https://example.com/sync-2-article",
                  readingStatus: "inbox",
                  brainStatus: "none",
                  fetchStatus: "ready",
                  readingProgress: 0,
                  syncSeq: 1,
                  syncXid: 1,
                  updatedAt: "2026-12-10T00:00:00.000Z",
                  deletedAt: null,
                },
              ],
              snapshots: [],
              highlights: [],
              recallCards: [],
              notes: [],
              projects: [],
              projectItems: [],
            }),
            { status: 200 },
          );
        }
        if (phase === "drop_after_ack_lost_pull") {
          throw new TypeError("network lost on pull page 2");
        }
        return new Response(
          JSON.stringify({
            cursorXid: 1,
            cursorSeq: 2,
            nextCursor: { xid: 1, seq: 2 },
            hasMore: false,
            documents: [],
            snapshots: [],
            highlights: [],
            recallCards: [],
            notes: [],
            projects: [],
            projectItems: [],
          }),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    await expect(
      syncMobileSpace({
        store,
        apiBaseUrl: "http://api.local",
        authToken: "tok-sync-2",
        userId,
        spaceId,
        nowIso: "2026-12-10T00:00:00.000Z",
        fetchFn,
      }),
    ).rejects.toThrow("network still disconnected during pull");
    expect(store.getOutboxItem(opKey)?.client_op_id).toBe(opKey);
    expect(store.getCursor()).toBe(0);

    phase = "drop_after_ack_lost_pull";
    await expect(
      syncMobileSpace({
        store,
        apiBaseUrl: "http://api.local",
        authToken: "tok-sync-2",
        userId,
        spaceId,
        nowIso: "2026-12-10T00:05:00.000Z",
        fetchFn,
      }),
    ).rejects.toThrow("network lost on pull page 2");
    expect(store.getOutboxItem(opKey)?.client_op_id).toBe(opKey);
    expect(appliedKeys.size).toBe(1);
    expect(store.getCursor()).toBe(1);

    phase = "online";
    const thirdAttempt = await syncMobileSpace({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "tok-sync-2",
      userId,
      spaceId,
      nowIso: "2026-12-10T00:15:00.000Z",
      fetchFn,
    });
    expect(thirdAttempt.flushedCount).toBe(1);
    expect(seenPushKeys).toEqual([opKey, opKey, opKey]);
    expect(appliedKeys.size).toBe(1);
    expect(pullCursors).toEqual(["0:0", "1:1", "1:1"]);
    expect(store.getCursor()).toBe(2);
    expect(store.listDocuments().map((doc) => doc.id)).toEqual([DOC_ID]);

    store.close();
  });

  test("[criterion:SYNC-1] drains triage queued during an active pull automatically via startMobileSyncBootstrap without waiting for reconnect", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const layoutSource = readFileSync(
      join(import.meta.dir, "..", "..", "app", "_layout.tsx"),
      "utf8",
    );
    expect(layoutSource).toContain("startMobileSyncBootstrap");

    const captureModule = await import("./share-capture");
    const parityModule = await import("./mobile-parity");
    expect(typeof captureModule.startMobileSyncBootstrap).toBe("function");

    const spaceId = "11111111-1111-4111-8111-111111111111";
    const userId = "user-mid-drain-bootstrap";
    const docId = "22222222-2222-4222-8222-222222222299";
    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, userId);
    resetMobileSpaceVerificationState();
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      hasMore: false,
      documents: [
        {
          id: docId,
          spaceId,
          kind: "web",
          title: "Mid-drain doc",
          author: null,
          canonicalUrl: "https://example.com/mid-drain",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: "2026-12-10T00:00:00.000Z",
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
      learningEnrolments: [],
      reviewEvents: [],
    });

    let emitNetwork: (state: {
      readonly isConnected?: boolean | null;
      readonly isInternetReachable?: boolean | null;
    }) => void = () => {};
    let runs = 0;
    const pushed: string[] = [];
    const gate: {
      firstRunStarted: (() => void) | null;
      releaseFirstRun: (() => void) | null;
      secondRunDone: (() => void) | null;
      thirdRunDone: (() => void) | null;
    } = {
      firstRunStarted: null,
      releaseFirstRun: null,
      secondRunDone: null,
      thirdRunDone: null,
    };
    const firstRunStartedPromise = new Promise<void>((resolve) => {
      gate.firstRunStarted = resolve;
    });
    const secondRunDonePromise = new Promise<void>((resolve) => {
      gate.secondRunDone = resolve;
    });
    const thirdRunDonePromise = new Promise<void>((resolve) => {
      gate.thirdRunDone = resolve;
    });

    const stop = captureModule.startMobileSyncBootstrap({
      initialAppState: "active",
      subscribeAppState: () => () => {},
      subscribeNetwork: (listener) => {
        emitNetwork = listener;
        return () => {
          emitNetwork = () => {};
        };
      },
      runDrain: async () => {
        runs += 1;
        const currentRun = runs;
        if (currentRun === 1) {
          gate.firstRunStarted?.();
          await new Promise<void>((resolve) => {
            gate.releaseFirstRun = resolve;
          });
          return;
        }
        for (const item of store.listOutbox({ spaceId, status: "queued" })) {
          pushed.push(item.id);
          store.deleteOutboxItem(item.id);
        }
        if (currentRun === 2) {
          gate.secondRunDone?.();
        }
        if (currentRun === 3) {
          gate.thirdRunDone?.();
        }
      },
    });

    try {
      await firstRunStartedPromise;
      const queued = parityModule.queueMobileDocumentTriage({
        sessionUserId: userId,
        getStore: () => store,
        documentId: docId,
        readingStatus: "later",
        clientOpId: "mid-drain",
      });
      expect(queued).toEqual({ kind: "ok", clientOpId: "mid-drain" });

      gate.releaseFirstRun?.();
      await secondRunDonePromise;

      expect(runs).toBe(2);
      expect(pushed).toEqual(["mid-drain"]);
      expect(store.listOutbox({ spaceId, status: "queued" })).toEqual([]);

      emitNetwork({ isConnected: false, isInternetReachable: false });
      const offlineQueued = parityModule.queueMobileDocumentTriage({
        sessionUserId: userId,
        getStore: () => store,
        documentId: docId,
        readingStatus: "archived",
        clientOpId: "queued-offline",
      });
      expect(offlineQueued).toEqual({
        kind: "ok",
        clientOpId: "queued-offline",
      });
      await Promise.resolve();
      expect(runs).toBe(2);

      emitNetwork({ isConnected: true, isInternetReachable: true });
      await thirdRunDonePromise;
      expect(runs).toBe(3);
      expect(pushed).toEqual(["mid-drain", "queued-offline"]);
      expect(store.listOutbox({ spaceId, status: "queued" })).toEqual([]);
    } finally {
      stop();
      store.close();
    }
  });

  test("[criterion:SYNC-1] ignores stale initial network probe results after live events and cancels pending follow-up drains on disconnect", async () => {
    const captureModule = await import("./share-capture");
    const { notifyMobileOutboxEnqueued } = await import("./sync-lifecycle");

    {
      let emitNetwork: (state: {
        readonly isConnected?: boolean | null;
        readonly isInternetReachable?: boolean | null;
      }) => void = () => {};
      const probeGate: {
        resolve: ((state: { readonly isConnected: boolean }) => void) | null;
      } = { resolve: null };
      let runs = 0;

      const stop = captureModule.startMobileSyncBootstrap({
        initialAppState: "background",
        subscribeAppState: () => () => {},
        subscribeNetwork: (listener) => {
          emitNetwork = listener;
          return () => {};
        },
        getInitialNetworkState: () =>
          new Promise((resolve) => {
            probeGate.resolve = resolve;
          }),
        runDrain: async () => {
          runs += 1;
        },
      });
      try {
        emitNetwork({ isConnected: true, isInternetReachable: true });
        probeGate.resolve?.({ isConnected: false });
        await Promise.resolve();
        await Promise.resolve();

        notifyMobileOutboxEnqueued();
        await Promise.resolve();
        expect(runs).toBe(1);
      } finally {
        stop();
      }
    }

    {
      let emitNetwork: (state: {
        readonly isConnected?: boolean | null;
        readonly isInternetReachable?: boolean | null;
      }) => void = () => {};
      const probeGate: {
        resolve: ((state: { readonly isConnected: boolean }) => void) | null;
      } = { resolve: null };
      let runs = 0;

      const stop = captureModule.startMobileSyncBootstrap({
        initialAppState: "background",
        subscribeAppState: () => () => {},
        subscribeNetwork: (listener) => {
          emitNetwork = listener;
          return () => {};
        },
        getInitialNetworkState: () =>
          new Promise((resolve) => {
            probeGate.resolve = resolve;
          }),
        runDrain: async () => {
          runs += 1;
        },
      });
      try {
        emitNetwork({ isConnected: false, isInternetReachable: false });
        probeGate.resolve?.({ isConnected: true });
        await Promise.resolve();
        await Promise.resolve();

        notifyMobileOutboxEnqueued();
        await Promise.resolve();
        expect(runs).toBe(0);
      } finally {
        stop();
      }
    }

    {
      let emitNetwork: (state: {
        readonly isConnected?: boolean | null;
        readonly isInternetReachable?: boolean | null;
      }) => void = () => {};
      const drainGate: { releaseFirst: (() => void) | null } = {
        releaseFirst: null,
      };
      let runs = 0;

      const stop = captureModule.startMobileSyncBootstrap({
        initialAppState: "active",
        subscribeAppState: () => () => {},
        subscribeNetwork: (listener) => {
          emitNetwork = listener;
          return () => {};
        },
        runDrain: async () => {
          runs += 1;
          if (runs === 1) {
            await new Promise<void>((resolve) => {
              drainGate.releaseFirst = resolve;
            });
          }
        },
      });
      try {
        await Promise.resolve();
        expect(runs).toBe(1);
        notifyMobileOutboxEnqueued();
        emitNetwork({ isConnected: false, isInternetReachable: false });
        drainGate.releaseFirst?.();
        await Promise.resolve();
        await Promise.resolve();
        expect(runs).toBe(1);

        emitNetwork({ isConnected: true, isInternetReachable: true });
        await Promise.resolve();
        await Promise.resolve();
        expect(runs).toBe(2);
      } finally {
        stop();
      }
    }
  });
});
