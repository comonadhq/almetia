import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyncPushInputSchema } from "@almetia/schemas";
import { z } from "zod";
import { openAutoSqlite } from "./driver";
import { createLocalSpaceStore, wipe } from "./store";
import {
  flushOutbox,
  pullSpacePages,
  translateOutboxItemToSyncPushOp,
} from "./sync-client";

const SPACE_ID = "11111111-1111-4111-8111-111111111111";
const DOC_ID = "22222222-2222-4222-8222-222222222222";
const CARD_ID = "33333333-3333-4333-8333-333333333333";
const EVENT_ID = "44444444-4444-4444-8444-444444444444";

describe("@almetia/sqlite-sync B11 sync.push batching and capture_events pull", () => {
  test("translates legacy M2 outbox rows cleanly (stripping extra legacy fields) and flushes with typed ops in one batch", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);

    const nowIso = "2026-11-30T12:00:00.000Z";
    store.applyDelta({
      cursorXid: 10,
      cursorSeq: 2,
      nextCursor: { xid: 10, seq: 2 },
      hasMore: false,
      documents: [
        {
          id: DOC_ID,
          spaceId: SPACE_ID,
          kind: "web",
          title: "Tracked Progress Doc",
          author: null,
          canonicalUrl: "https://example.com/tracked",
          readingStatus: "inbox",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 0.42,
          syncSeq: 1,
          syncXid: 10,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [
        {
          id: CARD_ID,
          spaceId: SPACE_ID,
          highlightId: null,
          mode: "cloze",
          front: "Recall prompt",
          back: null,
          dueAt: "2026-11-30T11:00:00.000Z",
          reps: 0,
          muted: false,
          syncSeq: 2,
          syncXid: 10,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [
        {
          id: EVENT_ID,
          spaceId: SPACE_ID,
          provider: "ios_share",
          idempotencyKey: "cap-meta-1",
          state: "completed",
          destinationProjectId: null,
          fallbackToInbox: true,
          resolvedToInbox: true,
          resultDocumentId: DOC_ID,
          resultHighlightId: null,
          resultNoteId: null,
          errorCode: null,
          errorMessage: null,
          retryCount: 0,
          payloadPurgedAt: null,
          syncSeq: 2,
          syncXid: 10,
          createdAt: nowIso,
          updatedAt: nowIso,
          completedAt: nowIso,
        },
      ],
    });

    const docs = store.listDocuments();
    expect(docs[0]?.reading_progress).toBe(0.42);

    const captureRows = store.listCaptureEvents();
    expect(captureRows).toHaveLength(1);
    expect(captureRows[0]?.resolved_to_inbox).toBe(1);
    const captureCols = driver
      .all("pragma table_info(capture_events)")
      .map((row) => z.object({ name: z.string() }).parse(row).name);
    expect(captureCols).not.toContain("payload");

    store.enqueueOutbox(
      "legacy-url-1",
      "save_url",
      {
        url: "https://example.com/legacy-url",
        title: "Legacy URL",
        idempotencyKey: "extra-legacy-key-must-be-stripped",
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T12:00:01.000Z" },
    );
    store.enqueueOutbox(
      "legacy-hl-1",
      "create_highlight",
      {
        documentId: DOC_ID,
        text: "Legacy highlight",
        contentHash: "legacy-hash-must-be-stripped",
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T12:00:02.000Z" },
    );
    store.enqueueOutbox(
      "legacy-rev-1",
      "submit_review",
      {
        cardId: CARD_ID,
        rating: 3,
        eventId: "55555555-5555-4555-8555-555555555555",
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T12:00:03.000Z" },
    );
    store.enqueueSyncOp(
      {
        clientOpId: "typed-proj-1",
        kind: "project.create",
        name: "Typed Sync Project",
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T12:00:04.000Z" },
    );

    const legacyItem = store.getOutboxItem("legacy-hl-1");
    if (!legacyItem) throw new Error("Expected legacy item");
    const translatedHl = translateOutboxItemToSyncPushOp(legacyItem);
    expect(translatedHl.ok).toBe(true);
    if (translatedHl.ok) {
      expect("contentHash" in translatedHl.op).toBe(false);
    }

    const requestBodies: Record<string, unknown>[] = [];
    const report = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T12:00:10.000Z",
      fetchFn: async (url, init) => {
        expect(url).toBe("http://api.local/v1/sync/push");
        const body = z
          .object({
            ops: z.array(
              z.object({
                clientOpId: z.string(),
                kind: z.string(),
              }),
            ),
          })
          .parse(JSON.parse(typeof init?.body === "string" ? init.body : "{}"));
        requestBodies.push(body);
        return new Response(
          JSON.stringify({
            results: body.ops.map((op) =>
              op.kind === "recall.review"
                ? {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "applied",
                    replayed: false,
                    card: {
                      id: CARD_ID,
                      mode: "cloze",
                      dueAt: "2026-12-03T12:00:00.000Z",
                      reps: 1,
                      syncSeq: 9,
                      syncXid: 14,
                    },
                  }
                : {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "applied",
                    replayed: false,
                  },
            ),
          }),
          { status: 200 },
        );
      },
    });

    expect(requestBodies).toHaveLength(1);
    expect(report).toEqual({
      flushedCount: 4,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    });
    expect(store.listOutbox()).toEqual([]);
    expect(store.listDueRecallCards("2026-11-30T12:00:10.000Z", 15)).toEqual(
      [],
    );

    wipe(store);
    expect(store.getTableRowCounts()).toEqual({
      documents: 0,
      documentSnapshots: 0,
      highlights: 0,
      recallCards: 0,
      notes: 0,
      knowledgeLinks: 0,
      projects: 0,
      projectItems: 0,
      captureEvents: 0,
      learningEnrolments: 0,
      reviewEvents: 0,
      syncMeta: 0,
      syncOutbox: 0,
    });
    store.close();
  });

  test("chunks batches at 100 ops, surfaces conflicts as failed, schedules forbidden_scope with requiresSignIn, and writes 0 rows on AbortSignal", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);

    for (let i = 0; i < 105; i += 1) {
      store.enqueueSyncOp(
        {
          clientOpId: `chunk-op-${String(i).padStart(3, "0")}`,
          kind: "project.create",
          name: `Project ${i}`,
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: new Date(
            Date.parse("2026-11-30T12:00:00.000Z") + i * 1_000,
          ).toISOString(),
        },
      );
    }

    const chunkSizes: number[] = [];
    const chunkReport = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T12:10:00.000Z",
      fetchFn: async (_url, init) => {
        const body = z
          .object({
            ops: z.array(
              z.object({ clientOpId: z.string(), kind: z.string() }),
            ),
          })
          .parse(JSON.parse(typeof init?.body === "string" ? init.body : "{}"));
        chunkSizes.push(body.ops.length);
        return new Response(
          JSON.stringify({
            results: body.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
            })),
          }),
          { status: 200 },
        );
      },
    });
    expect(chunkSizes).toEqual([100, 5]);
    expect(chunkReport.flushedCount).toBe(105);

    store.enqueueSyncOp(
      {
        clientOpId: "op-conflict",
        kind: "document.triage",
        documentId: DOC_ID,
        readingStatus: "later",
        baseUpdatedAt: "2026-11-30T09:00:00.000Z",
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T12:11:00.000Z" },
    );
    store.enqueueSyncOp(
      {
        clientOpId: "op-scope",
        kind: "project.delete",
        id: DOC_ID,
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T12:11:01.000Z" },
    );

    const mixedReport = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "pat-narrow",
      nowIso: "2026-11-30T12:12:00.000Z",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: "op-conflict",
                kind: "document.triage",
                status: "conflict",
                replayed: false,
                reason: "stale_base",
                message: "Document has a newer version on the server",
              },
              {
                clientOpId: "op-scope",
                kind: "project.delete",
                status: "rejected",
                replayed: false,
                reason: "forbidden_scope",
                message: "Missing required scope: projects:write",
                missingScopes: ["projects:write"],
              },
            ],
          }),
          { status: 200 },
        ),
    });
    expect(mixedReport).toEqual({
      flushedCount: 0,
      failedCount: 1,
      queuedCount: 1,
      requiresSignIn: true,
    });
    const failed = store.listOutbox({ spaceId: SPACE_ID, status: "failed" });
    expect(failed.map((row) => row.id)).toEqual(["op-conflict"]);
    expect(failed[0]?.error_reason).toContain("stale_base");
    expect(store.getOutboxItem("op-scope")?.status).toBe("queued");

    store.enqueueSyncOp(
      {
        clientOpId: "op-abort",
        kind: "project.create",
        name: "Aborted Project",
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T12:13:00.000Z" },
    );
    const controller = new AbortController();
    const abortedReport = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T12:13:05.000Z",
      signal: controller.signal,
      fetchFn: async () => {
        controller.abort();
        return new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: "op-abort",
                kind: "project.create",
                status: "applied",
                replayed: false,
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(abortedReport).toEqual({
      flushedCount: 0,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    });
    expect(store.getOutboxItem("op-abort")?.status).toBe("queued");
    expect(store.getOutboxItem("op-abort")?.attempt_count).toBe(0);

    store.close();
  });

  test("persists bounded per-capture clientOpIds for legacy url:* and overlong save_url outbox rows stably across retries", async () => {
    const driver = await openAutoSqlite(":memory:");
    driver.exec(`
      create table sync_outbox (
        id text primary key,
        space_id text not null default '',
        legacy_unowned integer not null default 0,
        kind text not null,
        payload_json text not null,
        status text not null default 'queued',
        error_reason text,
        attempt_count integer not null default 0,
        next_attempt_at text,
        created_at text not null
      );
    `);
    const longUrl = `https://example.com/articles/${"a".repeat(300)}`;
    const legacyLongId = `url:${longUrl}`;
    const legacyShortUrl = "https://example.com/re-share-me";
    const legacyShortId = `url:${legacyShortUrl}`;
    driver.run(
      `insert into sync_outbox (id, space_id, legacy_unowned, kind, payload_json, status, created_at)
       values (?, ?, 0, 'save_url', ?, 'queued', ?)`,
      [
        legacyLongId,
        SPACE_ID,
        JSON.stringify({ url: longUrl, title: "Long URL" }),
        "2026-11-30T12:00:01.000Z",
      ],
    );
    driver.run(
      `insert into sync_outbox (id, space_id, legacy_unowned, kind, payload_json, status, created_at)
       values (?, ?, 0, 'save_url', ?, 'queued', ?)`,
      [
        legacyShortId,
        SPACE_ID,
        JSON.stringify({ url: legacyShortUrl, title: "Short URL" }),
        "2026-11-30T12:00:02.000Z",
      ],
    );

    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);
    store.enqueueSyncOp(
      {
        clientOpId: "unrelated-proj-1",
        kind: "project.create",
        name: "Unrelated Project",
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T12:00:03.000Z" },
    );

    const firstAttemptBatches: ReturnType<typeof SyncPushInputSchema.parse>[] =
      [];
    const retryReport = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T12:01:00.000Z",
      fetchFn: async (_url, init) => {
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        firstAttemptBatches.push(parsed);
        return new Response(JSON.stringify({ message: "Unavailable" }), {
          status: 503,
        });
      },
    });
    expect(retryReport.queuedCount).toBe(3);
    expect(firstAttemptBatches).toHaveLength(1);
    const firstOps = firstAttemptBatches[0]?.ops ?? [];
    expect(firstOps).toHaveLength(3);
    const firstLongOpId = firstOps[0]?.clientOpId ?? "";
    const firstShortOpId = firstOps[1]?.clientOpId ?? "";
    expect(firstLongOpId.length).toBeLessThanOrEqual(256);
    expect(firstLongOpId.startsWith("url:")).toBe(false);
    expect(firstShortOpId.length).toBeLessThanOrEqual(256);
    expect(firstShortOpId.startsWith("url:")).toBe(false);
    expect(firstLongOpId).not.toBe(firstShortOpId);
    expect(firstOps[2]?.clientOpId).toBe("unrelated-proj-1");

    const secondAttemptBatches: ReturnType<typeof SyncPushInputSchema.parse>[] =
      [];
    const okReport = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T12:05:00.000Z",
      fetchFn: async (_url, init) => {
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        secondAttemptBatches.push(parsed);
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
            })),
          }),
          { status: 200 },
        );
      },
    });
    expect(okReport).toEqual({
      flushedCount: 3,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    });
    expect(secondAttemptBatches[0]?.ops[0]?.clientOpId).toBe(firstLongOpId);
    expect(secondAttemptBatches[0]?.ops[1]?.clientOpId).toBe(firstShortOpId);

    store.enqueueOutbox(
      legacyShortId,
      "save_url",
      { url: legacyShortUrl, title: "Short URL Again" },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T12:10:00.000Z" },
    );
    const reShareOpIds: string[] = [];
    const reShareReport = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T12:11:00.000Z",
      fetchFn: async (_url, init) => {
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        for (const op of parsed.ops) reShareOpIds.push(op.clientOpId);
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
            })),
          }),
          { status: 200 },
        );
      },
    });
    expect(reShareReport.flushedCount).toBe(1);
    expect(reShareOpIds).toHaveLength(1);
    expect(reShareOpIds[0]).not.toBe(firstShortOpId);
    expect(reShareOpIds[0]?.startsWith("url:")).toBe(false);

    store.close();
  });

  test("rebases unattempted queued edits across 100-op chunks after an earlier write advances server syncSeq without masking older stale bases", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);

    for (let i = 0; i < 99; i += 1) {
      store.enqueueSyncOp(
        {
          clientOpId: `pad-${String(i).padStart(3, "0")}`,
          kind: "project.create",
          name: `Pad Project ${String(i)}`,
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: `2026-11-30T13:00:${String(Math.floor(i / 60)).padStart(2, "0")}.${String(i % 60).padStart(3, "0")}Z`,
        },
      );
    }
    store.enqueueSyncOp(
      {
        clientOpId: "chunk1-progress",
        kind: "document.update_progress",
        documentId: DOC_ID,
        readingProgress: 0.5,
        baseSyncSeq: 5,
        baseUpdatedAt: "2026-11-30T12:00:00.000Z",
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T13:02:00.000Z" },
    );
    store.enqueueSyncOp(
      {
        clientOpId: "chunk2-triage-causal",
        kind: "document.triage",
        documentId: DOC_ID,
        readingStatus: "later",
        baseSyncSeq: 5,
        baseUpdatedAt: "2026-11-30T12:00:00.000Z",
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T13:02:01.000Z" },
    );
    store.enqueueSyncOp(
      {
        clientOpId: "chunk2-triage-older-stale",
        kind: "document.triage",
        documentId: DOC_ID,
        readingStatus: "archived",
        baseSyncSeq: 2,
        baseUpdatedAt: "2026-11-30T11:00:00.000Z",
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T13:02:02.000Z" },
    );

    const batches: ReturnType<typeof SyncPushInputSchema.parse>[] = [];
    const report = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T13:05:00.000Z",
      fetchFn: async (_url, init) => {
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        batches.push(parsed);
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => {
              if (op.clientOpId === "chunk1-progress") {
                return {
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  replayed: false,
                  entityId: DOC_ID,
                  serverRecord: {
                    id: DOC_ID,
                    syncSeq: 6,
                    updatedAt: "2026-11-30T13:05:00.000Z",
                  },
                };
              }
              return {
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "applied",
                replayed: false,
              };
            }),
          }),
          { status: 200 },
        );
      },
    });

    expect(report.flushedCount).toBe(102);
    expect(batches).toHaveLength(2);
    const chunk2Causal = batches[1]?.ops.find(
      (op) => op.clientOpId === "chunk2-triage-causal",
    );
    const chunk2Older = batches[1]?.ops.find(
      (op) => op.clientOpId === "chunk2-triage-older-stale",
    );
    expect(chunk2Causal?.kind).toBe("document.triage");
    if (chunk2Causal?.kind === "document.triage") {
      expect(chunk2Causal.baseSyncSeq).toBe(6);
      expect(chunk2Causal.baseUpdatedAt).toBe("2026-11-30T13:05:00.000Z");
    }
    expect(chunk2Older?.kind).toBe("document.triage");
    if (chunk2Older?.kind === "document.triage") {
      expect(chunk2Older.baseSyncSeq).toBe(2);
      expect(chunk2Older.baseUpdatedAt).toBe("2026-11-30T11:00:00.000Z");
    }

    store.close();
  });

  test("validates each translated op against SyncPushOpSchema and excludes invalid rows without failing valid siblings", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);

    store.enqueueSyncOp(
      {
        clientOpId: "op-too-long-hl",
        kind: "highlight.create",
        documentId: DOC_ID,
        text: "x".repeat(20_001),
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T14:00:00.000Z" },
    );
    store.enqueueSyncOp(
      {
        clientOpId: "op-valid-project",
        kind: "project.create",
        name: "Valid Sibling Project",
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T14:00:01.000Z" },
    );
    store.enqueueOutbox(
      "op-valid-url",
      "save_url",
      { url: "https://example.com/valid-sibling" },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T14:00:02.000Z" },
    );

    const sentOpIds: string[] = [];
    const report = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T14:01:00.000Z",
      fetchFn: async (_url, init) => {
        const parsed = SyncPushInputSchema.safeParse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        if (!parsed.success) {
          return new Response(
            JSON.stringify({ message: "Validation failed" }),
            {
              status: 400,
            },
          );
        }
        for (const op of parsed.data.ops) sentOpIds.push(op.clientOpId);
        return new Response(
          JSON.stringify({
            results: parsed.data.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
            })),
          }),
          { status: 200 },
        );
      },
    });

    expect(report).toEqual({
      flushedCount: 2,
      failedCount: 1,
      queuedCount: 0,
      requiresSignIn: false,
    });
    expect(sentOpIds).toEqual(["op-valid-project", "op-valid-url"]);
    const failed = store.listOutbox({ spaceId: SPACE_ID, status: "failed" });
    expect(failed.map((row) => row.id)).toEqual(["op-too-long-hl"]);
    expect(failed[0]?.error_reason).toContain("invalid_payload");

    store.close();
  });

  test("rotates clientOpId when explicitly retrying a failed terminal op while preserving clientOpId for uncertain network retries", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);

    store.enqueueSyncOp(
      {
        clientOpId: "op-dup-project",
        kind: "project.create",
        name: "Duplicate Name Project",
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T15:00:00.000Z" },
    );

    const seenOpIds: string[] = [];
    const firstRetry = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T15:01:00.000Z",
      fetchFn: async (_url, init) => {
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        for (const op of parsed.ops) seenOpIds.push(op.clientOpId);
        return new Response(JSON.stringify({ message: "Unavailable" }), {
          status: 503,
        });
      },
    });
    expect(firstRetry.queuedCount).toBe(1);
    expect(seenOpIds).toEqual(["op-dup-project"]);

    const conflictFlush = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T15:05:00.000Z",
      fetchFn: async (_url, init) => {
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        for (const op of parsed.ops) seenOpIds.push(op.clientOpId);
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "conflict",
              replayed: false,
              reason: "duplicate_name",
              message: "Project name already exists",
            })),
          }),
          { status: 200 },
        );
      },
    });
    expect(conflictFlush.failedCount).toBe(1);
    expect(seenOpIds).toEqual(["op-dup-project", "op-dup-project"]);

    store.retry("op-dup-project");
    const retriedRow = store.getOutboxItem("op-dup-project");
    expect(retriedRow?.status).toBe("queued");
    expect(retriedRow?.client_op_id).toBeTruthy();
    expect(retriedRow?.client_op_id).not.toBe("op-dup-project");

    const recoveredFlush = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T15:06:00.000Z",
      fetchFn: async (_url, init) => {
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        for (const op of parsed.ops) seenOpIds.push(op.clientOpId);
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
            })),
          }),
          { status: 200 },
        );
      },
    });
    expect(recoveredFlush.flushedCount).toBe(1);
    expect(seenOpIds).toHaveLength(3);
    expect(seenOpIds[2]).toBe(retriedRow?.client_op_id ?? undefined);
    expect(seenOpIds[2]).not.toBe("op-dup-project");

    store.close();
  });

  test("defers dependent LWW edits behind backed-off predecessors on the same entity while letting unrelated ops flush", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);

    store.enqueueSyncOp(
      {
        clientOpId: "op-prog-lost-ack",
        kind: "document.update_progress",
        documentId: DOC_ID,
        readingProgress: 0.4,
        baseSyncSeq: 5,
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T15:00:00.000Z" },
    );

    const lostAckFlush = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T15:01:00.000Z",
      fetchFn: async () =>
        new Response(JSON.stringify({ message: "Gateway timeout" }), {
          status: 503,
          headers: { "retry-after": "120" },
        }),
    });
    expect(lostAckFlush.queuedCount).toBe(1);

    store.enqueueSyncOp(
      {
        clientOpId: "op-triage-dependent",
        kind: "document.triage",
        documentId: DOC_ID,
        readingStatus: "later",
        baseSyncSeq: 5,
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T15:01:10.000Z" },
    );
    store.enqueueSyncOp(
      {
        clientOpId: "op-unrelated-after",
        kind: "project.create",
        name: "Unrelated After",
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T15:01:11.000Z" },
    );

    const earlyBatchOpIds: string[] = [];
    const earlyFlush = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T15:01:30.000Z",
      fetchFn: async (_url, init) => {
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        for (const op of parsed.ops) earlyBatchOpIds.push(op.clientOpId);
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
            })),
          }),
          { status: 200 },
        );
      },
    });
    expect(earlyBatchOpIds).toEqual(["op-unrelated-after"]);
    expect(earlyFlush).toEqual({
      flushedCount: 1,
      failedCount: 0,
      queuedCount: 1,
      requiresSignIn: false,
    });
    expect(store.getOutboxItem("op-triage-dependent")?.status).toBe("queued");
    expect(store.getOutboxItem("op-triage-dependent")?.attempt_count).toBe(0);

    const recoveryBatchOpIds: string[] = [];
    const recoveryFlush = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T15:05:00.000Z",
      fetchFn: async (_url, init) => {
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        for (const op of parsed.ops) recoveryBatchOpIds.push(op.clientOpId);
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: op.clientOpId === "op-prog-lost-ack",
            })),
          }),
          { status: 200 },
        );
      },
    });
    expect(recoveryBatchOpIds).toEqual([
      "op-prog-lost-ack",
      "op-triage-dependent",
    ]);
    expect(recoveryFlush).toEqual({
      flushedCount: 2,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    });

    store.close();
  });

  test("persists acknowledged entity revisions and updates local projections across flushes while rejecting stale bases after remote edits", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);

    const t0 = "2026-11-30T15:00:00.000Z";
    const t1 = "2026-11-30T15:01:00.000Z";
    const t2 = "2026-11-30T15:02:00.000Z";
    const tRemote = "2026-11-30T15:05:00.000Z";

    store.applyDelta({
      cursorXid: 100,
      cursorSeq: 5,
      nextCursor: { xid: 100, seq: 5 },
      hasMore: false,
      documents: [
        {
          id: DOC_ID,
          spaceId: SPACE_ID,
          kind: "web",
          title: "Persistent Causal Doc",
          author: null,
          canonicalUrl: "https://example.com/causal",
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

    store.enqueueSyncOp(
      {
        clientOpId: "op-persist-a",
        kind: "document.update_progress",
        documentId: DOC_ID,
        readingProgress: 0.4,
        baseSyncSeq: 5,
        baseUpdatedAt: t0,
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T15:00:10.000Z" },
    );

    const flush1 = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: t1,
      fetchFn: async (_url, init) => {
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
              entityId: DOC_ID,
              serverRecord: {
                id: DOC_ID,
                spaceId: SPACE_ID,
                title: "Persistent Causal Doc",
                readingStatus: "inbox",
                brainStatus: "none",
                readingProgress: 0.4,
                fetchStatus: "ready",
                syncSeq: 6,
                syncXid: 120,
                updatedAt: t1,
              },
            })),
          }),
          { status: 200 },
        );
      },
    });
    expect(flush1.flushedCount).toBe(1);

    expect(store.listDocuments()[0]?.sync_seq).toBe(6);
    expect(store.listDocuments()[0]?.reading_progress).toBe(0.4);

    store.applyDelta({
      cursorXid: 100,
      cursorSeq: 5,
      nextCursor: { xid: 100, seq: 5 },
      hasMore: false,
      documents: [
        {
          id: DOC_ID,
          spaceId: SPACE_ID,
          kind: "web",
          title: "Persistent Causal Doc",
          author: null,
          canonicalUrl: "https://example.com/causal",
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
    expect(store.listDocuments()[0]?.sync_seq).toBe(6);
    expect(store.listDocuments()[0]?.reading_progress).toBe(0.4);

    const reopenedStore = createLocalSpaceStore(driver);
    reopenedStore.initSchema();

    reopenedStore.enqueueSyncOp(
      {
        clientOpId: "op-persist-b-cached-base",
        kind: "document.triage",
        documentId: DOC_ID,
        readingStatus: "later",
        baseSyncSeq: 5,
        baseUpdatedAt: t0,
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T15:01:10.000Z" },
    );
    reopenedStore.enqueueSyncOp(
      {
        clientOpId: "op-persist-c-older-stale",
        kind: "document.triage",
        documentId: DOC_ID,
        readingStatus: "archived",
        baseSyncSeq: 2,
        baseUpdatedAt: "2026-11-30T14:00:00.000Z",
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T15:01:11.000Z" },
    );

    const flush2Batches: ReturnType<typeof SyncPushInputSchema.parse>[] = [];
    const flush2 = await flushOutbox({
      store: reopenedStore,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: t2,
      fetchFn: async (_url, init) => {
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        flush2Batches.push(parsed);
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => {
              if (op.kind === "document.triage" && op.baseSyncSeq === 6) {
                return {
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  replayed: false,
                  entityId: DOC_ID,
                  serverRecord: {
                    id: DOC_ID,
                    spaceId: SPACE_ID,
                    title: "Persistent Causal Doc",
                    readingStatus: "later",
                    brainStatus: "none",
                    readingProgress: 0.4,
                    fetchStatus: "ready",
                    syncSeq: 7,
                    syncXid: 125,
                    updatedAt: t2,
                  },
                };
              }
              return {
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "conflict",
                replayed: false,
                reason: "stale_base",
                message: "Document has a newer version on the server",
                serverRecord: {
                  id: DOC_ID,
                  syncSeq: 7,
                  syncXid: 125,
                  updatedAt: t2,
                },
              };
            }),
          }),
          { status: 200 },
        );
      },
    });
    expect(flush2).toEqual({
      flushedCount: 1,
      failedCount: 1,
      queuedCount: 0,
      requiresSignIn: false,
    });
    const opB = flush2Batches[0]?.ops.find(
      (op) => op.clientOpId === "op-persist-b-cached-base",
    );
    const opC = flush2Batches[0]?.ops.find(
      (op) => op.clientOpId === "op-persist-c-older-stale",
    );
    expect(opB?.kind).toBe("document.triage");
    if (opB?.kind === "document.triage") {
      expect(opB.baseSyncSeq).toBe(6);
      expect(opB.baseUpdatedAt).toBe(t1);
    }
    expect(opC?.kind).toBe("document.triage");
    if (opC?.kind === "document.triage") {
      expect(opC.baseSyncSeq).toBe(2);
    }
    expect(reopenedStore.listDocuments()[0]?.sync_seq).toBe(7);
    expect(reopenedStore.listDocuments()[0]?.reading_status).toBe("later");

    reopenedStore.applyDelta({
      cursorXid: 115,
      cursorSeq: 9,
      nextCursor: { xid: 115, seq: 9 },
      hasMore: false,
      documents: [
        {
          id: DOC_ID,
          spaceId: SPACE_ID,
          kind: "web",
          title: "Persistent Causal Doc",
          author: null,
          canonicalUrl: "https://example.com/causal",
          readingStatus: "archived",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0.4,
          syncSeq: 9,
          syncXid: 115,
          updatedAt: tRemote,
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
    expect(reopenedStore.listDocuments()[0]?.sync_seq).toBe(9);
    expect(reopenedStore.listDocuments()[0]?.reading_status).toBe("archived");

    reopenedStore.enqueueSyncOp(
      {
        clientOpId: "op-persist-d-after-remote",
        kind: "document.update_progress",
        documentId: DOC_ID,
        readingProgress: 0.9,
        baseSyncSeq: 5,
        baseUpdatedAt: t0,
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-11-30T15:05:10.000Z" },
    );

    const flush3Batches: ReturnType<typeof SyncPushInputSchema.parse>[] = [];
    const flush3 = await flushOutbox({
      store: reopenedStore,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-11-30T15:06:00.000Z",
      fetchFn: async (_url, init) => {
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
        );
        flush3Batches.push(parsed);
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "conflict",
              replayed: false,
              reason: "stale_base",
              message: "Remote edit landed",
            })),
          }),
          { status: 200 },
        );
      },
    });
    expect(flush3.failedCount).toBe(1);
    const opD = flush3Batches[0]?.ops[0];
    expect(opD?.kind).toBe("document.update_progress");
    if (opD?.kind === "document.update_progress") {
      expect(opD.baseSyncSeq).toBe(5);
      expect(opD.baseUpdatedAt).toBe(t0);
    }

    wipe(reopenedStore);
    expect(
      driver.all("select entity_key from acknowledged_entity_revisions"),
    ).toEqual([]);

    reopenedStore.close();
  });

  test("extracts reviewAck on review.event.record retry after an earlier pull already delivered the updated card", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);

    const cardId = "44444444-4444-4444-8444-444444444444";
    const hlId = "55555555-5555-4555-8555-555555555555";
    const eventId = "66666666-6666-4666-8666-666666666666";
    const opId = "77777777-7777-4777-8777-777777777777";
    const initialDue = "2026-12-01T08:00:00.000Z";
    const nextDue = "2026-12-04T08:00:00.000Z";

    store.applyDelta({
      cursorXid: 100,
      cursorSeq: 10,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: hlId,
          spaceId: SPACE_ID,
          documentId: null,
          text: "Review ack highlight",
          note: null,
          color: null,
          locationStart: null,
          contentHash: "hash-ack",
          syncSeq: 8,
          syncXid: 100,
          updatedAt: initialDue,
          deletedAt: null,
        },
      ],
      recallCards: [
        {
          id: cardId,
          spaceId: SPACE_ID,
          highlightId: hlId,
          noteId: null,
          mode: "cloze",
          front: "Ack {{c1::card}}",
          back: null,
          dueAt: initialDue,
          reps: 0,
          muted: false,
          syncSeq: 9,
          syncXid: 100,
          updatedAt: initialDue,
          deletedAt: null,
        },
      ],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [
        {
          id: "88888888-8888-4888-8888-888888888888",
          spaceId: SPACE_ID,
          highlightId: hlId,
          noteId: null,
          status: "active",
          enrolledAt: initialDue,
          syncSeq: 10,
          syncXid: 100,
          updatedAt: initialDue,
          deletedAt: null,
        },
      ],
      reviewEvents: [],
    });

    store.enqueueSyncOp(
      {
        clientOpId: opId,
        kind: "review.event.record",
        event: {
          mode: "recall",
          clientEventId: eventId,
          cardId,
          rating: 3,
          reviewedAt: "2026-12-01T09:00:00.000Z",
        },
      },
      { spaceId: SPACE_ID },
    );

    // Suppose the first push committed on the server, its HTTP response dropped,
    // and a pull already delivered the updated card revision (xid: 105, seq: 15, reps: 1).
    store.applyDelta({
      cursorXid: 105,
      cursorSeq: 15,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [
        {
          id: cardId,
          spaceId: SPACE_ID,
          highlightId: hlId,
          noteId: null,
          mode: "cloze",
          front: "Ack {{c1::card}}",
          back: null,
          dueAt: nextDue,
          reps: 1,
          muted: false,
          syncSeq: 15,
          syncXid: 105,
          updatedAt: "2026-12-01T09:00:00.000Z",
          deletedAt: null,
        },
      ],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
      reviewEvents: [],
    });

    const retryFlush = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-12-01T09:01:00.000Z",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: opId,
                kind: "review.event.record",
                status: "applied",
                replayed: true,
                deduplicated: true,
                card: {
                  id: cardId,
                  mode: "cloze",
                  dueAt: nextDue,
                  reps: 1,
                  syncSeq: 15,
                  syncXid: 105,
                },
              },
            ],
          }),
          { status: 200 },
        ),
    });
    expect(retryFlush.flushedCount).toBe(1);
    expect(retryFlush.failedCount).toBe(0);

    // At nextDue, the card MUST appear due instead of being suppressed forever.
    const dueLater = store.listDueRecallCards("2026-12-04T09:00:00.000Z", 15);
    expect(dueLater.map((c) => c.id)).toEqual([cardId]);
    store.close();
  });

  test("flushes a queued create Note and its successor draft across separate batches and blocks successor on create failure", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);

    const createdOp = store.enqueueNoteDraft({
      spaceId: SPACE_ID,
      title: "Recovered Note",
      slug: "recovered-note",
      bodyMarkdown: "Draft v1",
      createdAtIso: "2026-12-01T15:00:00.000Z",
    });
    store.markOutboxDispatched([createdOp.clientOpId]);
    const successorOp = store.enqueueNoteDraft({
      spaceId: SPACE_ID,
      supersedeOpId: createdOp.clientOpId,
      title: "Recovered Note",
      slug: "recovered-note",
      bodyMarkdown: "Draft v2",
      createdAtIso: "2026-12-01T15:01:00.000Z",
    });
    expect(store.getOutboxItem(successorOp.clientOpId)?.supersedes_op_id).toBe(
      createdOp.clientOpId,
    );

    const serverNoteId = "ffffffff-ffff-4fff-8fff-fffffffffff1";
    const batches: {
      readonly clientOpId: string;
      readonly noteId?: string | undefined;
      readonly createOnly?: boolean | undefined;
      readonly baseSyncSeq?: number | undefined;
      readonly baseUpdatedAt?: string | undefined;
      readonly bodyMarkdown: string;
    }[][] = [];

    const report = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-12-01T15:05:00.000Z",
      fetchFn: async (_url, init) => {
        const parsed = z
          .object({
            ops: z.array(
              z.object({
                clientOpId: z.string(),
                noteId: z.string().optional(),
                createOnly: z.boolean().optional(),
                baseSyncSeq: z.number().optional(),
                baseUpdatedAt: z.string().optional(),
                title: z.string(),
                slug: z.string(),
                bodyMarkdown: z.string(),
              }),
            ),
          })
          .parse(JSON.parse(String(init?.body ?? "{}")));
        batches.push(parsed.ops);
        const batchNum = batches.length;
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: "note.upsert",
              status: "applied",
              entityId: serverNoteId,
              serverRecord: {
                id: serverNoteId,
                spaceId: SPACE_ID,
                title: op.title,
                slug: op.slug,
                bodyMarkdown: op.bodyMarkdown,
                syncSeq: 40 + batchNum,
                syncXid: 12,
                updatedAt: `2026-12-01T15:05:0${String(batchNum)}.000Z`,
              },
            })),
          }),
          { status: 200 },
        );
      },
    });

    expect(report.flushedCount).toBe(2);
    expect(report.failedCount).toBe(0);
    expect(batches).toHaveLength(2);
    expect(batches[0]).toHaveLength(1);
    expect(batches[0]?.[0]?.clientOpId).toBe(createdOp.clientOpId);
    expect(batches[0]?.[0]?.createOnly).toBe(true);
    expect(batches[1]).toHaveLength(1);
    expect(batches[1]?.[0]?.clientOpId).toBe(successorOp.clientOpId);
    expect(batches[1]?.[0]?.noteId).toBe(serverNoteId);
    expect(batches[1]?.[0]?.createOnly).toBeUndefined();
    expect(batches[1]?.[0]?.baseSyncSeq).toBe(41);
    expect(batches[1]?.[0]?.baseUpdatedAt).toBe("2026-12-01T15:05:01.000Z");

    const blockedFirst = store.enqueueNoteDraft({
      spaceId: SPACE_ID,
      title: "Blocked Note",
      slug: "blocked-note",
      bodyMarkdown: "v1",
      createdAtIso: "2026-12-01T15:10:00.000Z",
    });
    store.markOutboxDispatched([blockedFirst.clientOpId]);
    const blockedSecond = store.enqueueNoteDraft({
      spaceId: SPACE_ID,
      supersedeOpId: blockedFirst.clientOpId,
      title: "Blocked Note",
      slug: "blocked-note",
      bodyMarkdown: "v2",
      createdAtIso: "2026-12-01T15:11:00.000Z",
    });

    const blockedBatches: string[][] = [];
    const blockedReport = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-1",
      nowIso: "2026-12-01T15:12:00.000Z",
      fetchFn: async (_url, init) => {
        const parsed = z
          .object({
            ops: z.array(z.object({ clientOpId: z.string() })),
          })
          .parse(JSON.parse(String(init?.body ?? "{}")));
        blockedBatches.push(parsed.ops.map((o) => o.clientOpId));
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: "note.upsert",
              status: "conflict",
              reason: "duplicate_name",
              message: "Slug already exists",
            })),
          }),
          { status: 200 },
        );
      },
    });
    expect(blockedBatches).toEqual([[blockedFirst.clientOpId]]);
    expect(blockedReport.failedCount).toBe(1);
    expect(blockedReport.queuedCount).toBe(1);
    expect(store.getOutboxItem(blockedSecond.clientOpId)?.status).toBe(
      "queued",
    );
    store.close();
  });

  test("migrates legacy SQLite documents without reading_progress_unit to scroll and stores utf16 from deltas", async () => {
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
        sync_xid integer not null default 0,
        updated_at text not null,
        deleted_at text
      );
      insert into documents (
        id, space_id, kind, title, author, canonical_url,
        reading_status, brain_status, fetch_status, reading_progress,
        sync_seq, sync_xid, updated_at, deleted_at
      ) values (
        '11111111-1111-4111-8111-111111111111',
        '${SPACE_ID}',
        'web',
        'Legacy Web Bookmark',
        null,
        null,
        'inbox',
        'none',
        'ready',
        0.5165,
        1,
        1,
        '2026-12-01T10:00:00.000Z',
        null
      );
    `);
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);

    const legacy = store.getDocumentById(
      "11111111-1111-4111-8111-111111111111",
    );
    expect(legacy?.reading_progress).toBe(0.5165);
    expect(legacy?.reading_progress_unit).toBe("scroll");

    store.applyDelta({
      cursorSeq: 2,
      cursorXid: 2,
      hasMore: false,
      documents: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          spaceId: SPACE_ID,
          kind: "web",
          title: "Legacy Web Bookmark",
          author: null,
          canonicalUrl: null,
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0.1477,
          readingProgressUnit: "utf16",
          syncSeq: 2,
          syncXid: 2,
          updatedAt: "2026-12-01T10:05:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
    });

    const upgraded = store.getDocumentById(
      "11111111-1111-4111-8111-111111111111",
    );
    expect(upgraded?.reading_progress).toBe(0.1477);
    expect(upgraded?.reading_progress_unit).toBe("utf16");
    store.close();
  });

  test("[criterion:OPS-8] [control:reading-s3-outbox-restart-chain] resolves offline create-edit-assign-enrol chain across restart and blocks dependents on rejected create", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-s3-chain-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const projId = "55555555-5555-4555-8555-555555555555";
    const draftId = "66666666-6666-4666-8666-666666666661";
    const serverHlId = "77777777-7777-4777-8777-777777777771";
    const createOpId = "88888888-8888-4888-8888-888888888801";
    const update1OpId = "88888888-8888-4888-8888-888888888802";
    const update2OpId = "88888888-8888-4888-8888-888888888803";
    const projAddOpId = "88888888-8888-4888-8888-888888888804";
    const enrolOpId = "88888888-8888-4888-8888-888888888805";

    const driver1 = await openAutoSqlite(dbPath);
    const store1 = createLocalSpaceStore(driver1);
    try {
      store1.initSchema();
      store1.setActiveSpaceId(SPACE_ID);
      store1.enqueueSyncOp(
        {
          clientOpId: createOpId,
          kind: "highlight.create",
          documentId: DOC_ID,
          text: "Chained highlight",
          color: "yellow",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T10:00:00.000Z",
          pendingHighlightId: draftId,
        },
      );
      store1.enqueueSyncOp(
        {
          clientOpId: update1OpId,
          kind: "highlight.update",
          id: draftId,
          baseSyncSeq: 0,
          note: "First edit",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T10:00:01.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: draftId,
        },
      );
      store1.enqueueSyncOp(
        {
          clientOpId: projAddOpId,
          kind: "project.items.add",
          projectId: projId,
          items: [{ kind: "highlight", highlightId: draftId }],
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T10:00:02.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: draftId,
        },
      );
      store1.enqueueSyncOp(
        {
          clientOpId: enrolOpId,
          kind: "learning.enrolment.set",
          subject: { kind: "highlight", highlightId: draftId },
          status: "active",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T10:00:03.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: draftId,
        },
      );
      store1.enqueueSyncOp(
        {
          clientOpId: update2OpId,
          kind: "highlight.update",
          id: draftId,
          baseSyncSeq: 0,
          color: "green",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T10:00:04.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: draftId,
        },
      );
    } finally {
      store1.close();
    }

    const driver2 = await openAutoSqlite(dbPath);
    const store2 = createLocalSpaceStore(driver2);
    try {
      store2.initSchema();
      const batches: ReturnType<typeof SyncPushInputSchema.parse>[] = [];
      let currentSeq = 40;
      const report = await flushOutbox({
        store: store2,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-1",
        nowIso: "2026-12-18T10:05:00.000Z",
        fetchFn: async (_url, init) => {
          const parsed = SyncPushInputSchema.parse(
            JSON.parse(String(init?.body ?? "{}")),
          );
          batches.push(parsed);
          return new Response(
            JSON.stringify({
              results: parsed.ops.map((op) => {
                if (op.kind === "highlight.create") {
                  currentSeq = 41;
                  return {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "applied",
                    replayed: false,
                    entityId: serverHlId,
                    deduplicated: false,
                    serverRecord: {
                      id: serverHlId,
                      documentId: DOC_ID,
                      text: op.text,
                      note: null,
                      color: op.color ?? "yellow",
                      syncSeq: 41,
                      syncXid: 90,
                      updatedAt: "2026-12-18T10:05:01.000Z",
                    },
                  };
                }
                if (op.kind === "highlight.update") {
                  if (op.baseSyncSeq !== currentSeq) {
                    return {
                      clientOpId: op.clientOpId,
                      kind: op.kind,
                      status: "conflict",
                      reason: "stale_base",
                      message: `expected ${currentSeq} got ${op.baseSyncSeq}`,
                    };
                  }
                  currentSeq += 1;
                  return {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "applied",
                    replayed: false,
                    entityId: serverHlId,
                    serverRecord: {
                      id: serverHlId,
                      note: op.note ?? "First edit",
                      color: op.color ?? "yellow",
                      syncSeq: currentSeq,
                      syncXid: 90 + currentSeq,
                      updatedAt: `2026-12-18T10:05:0${String(currentSeq - 40)}.000Z`,
                    },
                  };
                }
                return {
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  replayed: false,
                  entityId: serverHlId,
                };
              }),
            }),
            { status: 200 },
          );
        },
      });

      expect(report).toEqual({
        flushedCount: 5,
        failedCount: 0,
        queuedCount: 0,
        requiresSignIn: false,
      });
      expect(batches.map((b) => b.ops.map((o) => o.clientOpId))).toEqual([
        [createOpId],
        [update1OpId, projAddOpId, enrolOpId],
        [update2OpId],
      ]);
      const sentUpdate1 = batches[1]?.ops[0];
      expect(sentUpdate1?.kind).toBe("highlight.update");
      if (sentUpdate1?.kind === "highlight.update") {
        expect(sentUpdate1.id).toBe(serverHlId);
        expect(sentUpdate1.baseSyncSeq).toBe(41);
        expect(sentUpdate1.baseUpdatedAt).toBe("2026-12-18T10:05:01.000Z");
      }
      const sentProj = batches[1]?.ops[1];
      if (sentProj?.kind === "project.items.add") {
        expect(sentProj.items).toEqual([
          { kind: "highlight", highlightId: serverHlId },
        ]);
      }
      const sentEnrol = batches[1]?.ops[2];
      if (sentEnrol?.kind === "learning.enrolment.set") {
        expect(sentEnrol.subject).toEqual({
          kind: "highlight",
          highlightId: serverHlId,
        });
      }
      const sentUpdate2 = batches[2]?.ops[0];
      if (sentUpdate2?.kind === "highlight.update") {
        expect(sentUpdate2.id).toBe(serverHlId);
        expect(sentUpdate2.baseSyncSeq).toBe(42);
        expect(sentUpdate2.baseUpdatedAt).toBe("2026-12-18T10:05:02.000Z");
      }
      expect(store2.getHighlightById(serverHlId)).toMatchObject({
        id: serverHlId,
        color: "green",
        sync_seq: 43,
        sync_xid: 90,
      });

      // Rejected highlight.create must block dependents
      const badCreateId = "88888888-8888-4888-8888-888888888811";
      const badChildId = "88888888-8888-4888-8888-888888888812";
      const badDraftId = "66666666-6666-4666-8666-666666666662";
      store2.enqueueSyncOp(
        {
          clientOpId: badCreateId,
          kind: "highlight.create",
          documentId: DOC_ID,
          text: "Missing doc highlight",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T10:10:00.000Z",
          pendingHighlightId: badDraftId,
        },
      );
      store2.enqueueSyncOp(
        {
          clientOpId: badChildId,
          kind: "highlight.update",
          id: badDraftId,
          baseSyncSeq: 0,
          note: "Blocked edit",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T10:10:01.000Z",
          dependsOnOpId: badCreateId,
          pendingHighlightId: badDraftId,
        },
      );
      const sentOnReject: string[][] = [];
      const rejectReport = await flushOutbox({
        store: store2,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-1",
        nowIso: "2026-12-18T10:11:00.000Z",
        fetchFn: async (_url, init) => {
          const parsed = SyncPushInputSchema.parse(
            JSON.parse(String(init?.body ?? "{}")),
          );
          sentOnReject.push(parsed.ops.map((o) => o.clientOpId));
          return new Response(
            JSON.stringify({
              results: parsed.ops.map((op) => ({
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "rejected",
                reason: "not_found",
                message: "Document not found",
              })),
            }),
            { status: 200 },
          );
        },
      });
      expect(sentOnReject).toEqual([[badCreateId]]);
      expect(rejectReport.failedCount).toBe(1);
      expect(rejectReport.queuedCount).toBe(1);
      expect(store2.getOutboxItem(badChildId)?.status).toBe("queued");
      expect(store2.getOutboxItem(badChildId)?.depends_on_op_id).toBe(
        badCreateId,
      );
    } finally {
      store2.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:OPS-8] [control:reading-s3-revisionless-replay-hold] holds dependents on legacy revisionless highlight.create replay across restarts until delta pull returns revision or conflict", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-s3-revless-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const draftId = "66666666-6666-4666-8666-666666666671";
    const serverHlId = "77777777-7777-4777-8777-777777777772";
    const createOpId = "88888888-8888-4888-8888-888888888821";
    const updateOpId = "88888888-8888-4888-8888-888888888822";

    const driver1 = await openAutoSqlite(dbPath);
    const store1 = createLocalSpaceStore(driver1);
    try {
      store1.initSchema();
      store1.setActiveSpaceId(SPACE_ID);
      store1.enqueueSyncOp(
        {
          clientOpId: createOpId,
          kind: "highlight.create",
          documentId: DOC_ID,
          text: "Legacy replay quote",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T11:00:00.000Z",
          pendingHighlightId: draftId,
        },
      );
      store1.enqueueSyncOp(
        {
          clientOpId: updateOpId,
          kind: "highlight.update",
          id: draftId,
          baseSyncSeq: 0,
          note: "Wait for delta",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T11:00:01.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: draftId,
        },
      );

      const sent1: string[][] = [];
      const r1 = await flushOutbox({
        store: store1,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-1",
        nowIso: "2026-12-18T11:01:00.000Z",
        fetchFn: async (_url, init) => {
          const parsed = SyncPushInputSchema.parse(
            JSON.parse(String(init?.body ?? "{}")),
          );
          sent1.push(parsed.ops.map((o) => o.clientOpId));
          return new Response(
            JSON.stringify({
              results: parsed.ops.map((op) => ({
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "applied",
                replayed: true,
                entityId: serverHlId,
              })),
            }),
            { status: 200 },
          );
        },
      });
      expect(sent1).toEqual([[createOpId]]);
      expect(r1.flushedCount).toBe(1);
      expect(r1.queuedCount).toBe(1);
      const held = store1.getOutboxItem(updateOpId);
      expect(held?.awaiting_revision).toBe(1);
      expect(held?.depends_on_op_id).toBeNull();
      expect(held?.pending_highlight_id).toBe(serverHlId);
    } finally {
      store1.close();
    }

    // Reopen after restart: flushOutbox still refuses to send held op before delta pull
    const driver2 = await openAutoSqlite(dbPath);
    const store2 = createLocalSpaceStore(driver2);
    try {
      store2.initSchema();
      let callsBeforeDelta = 0;
      const r2 = await flushOutbox({
        store: store2,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-1",
        nowIso: "2026-12-18T11:02:00.000Z",
        fetchFn: async () => {
          callsBeforeDelta += 1;
          return new Response(JSON.stringify({ results: [] }), { status: 200 });
        },
      });
      expect(callsBeforeDelta).toBe(0);
      expect(r2.queuedCount).toBe(1);

      // Delta pull arrives with authoritative revision -> releases held update with exact baseSyncSeq + baseUpdatedAt
      store2.applyDelta({
        cursorSeq: 77,
        cursorXid: 177,
        hasMore: false,
        documents: [],
        snapshots: [],
        highlights: [
          {
            id: serverHlId,
            spaceId: SPACE_ID,
            documentId: DOC_ID,
            text: "Legacy replay quote",
            note: null,
            color: "yellow",
            locationStart: "p1",
            provenance: null,
            attributedTo: null,
            attributedWork: null,
            attributedUrl: null,
            attributedLocator: null,
            convertedFromDocumentId: null,
            anchor: null,
            contentHash: "hash-revless",
            syncSeq: 77,
            syncXid: 177,
            updatedAt: "2026-12-18T11:00:30.000Z",
            deletedAt: null,
          },
        ],
        recallCards: [],
        notes: [],
      });

      const released = store2.getOutboxItem(updateOpId);
      expect(released?.awaiting_revision).toBe(0);
      expect(released?.pending_highlight_id).toBeNull();

      const sent3: ReturnType<typeof SyncPushInputSchema.parse>[] = [];
      const r3 = await flushOutbox({
        store: store2,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-1",
        nowIso: "2026-12-18T11:03:00.000Z",
        fetchFn: async (_url, init) => {
          const parsed = SyncPushInputSchema.parse(
            JSON.parse(String(init?.body ?? "{}")),
          );
          sent3.push(parsed);
          return new Response(
            JSON.stringify({
              results: parsed.ops.map((op) => ({
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "applied",
                entityId: serverHlId,
                serverRecord: {
                  id: serverHlId,
                  note: "Wait for delta",
                  syncSeq: 78,
                  syncXid: 178,
                  updatedAt: "2026-12-18T11:03:01.000Z",
                },
              })),
            }),
            { status: 200 },
          );
        },
      });
      expect(r3.flushedCount).toBe(1);
      const sentUpdate = sent3[0]?.ops[0];
      expect(sentUpdate?.kind).toBe("highlight.update");
      if (sentUpdate?.kind === "highlight.update") {
        expect(sentUpdate.id).toBe(serverHlId);
        expect(sentUpdate.baseSyncSeq).toBe(77);
        expect(sentUpdate.baseUpdatedAt).toBe("2026-12-18T11:00:30.000Z");
      }

      // Converted highlight arriving in delta fails held highlight.update instead of dispatching
      const convCreateId = "88888888-8888-4888-8888-888888888831";
      const convUpdateId = "88888888-8888-4888-8888-888888888832";
      const convDraftId = "66666666-6666-4666-8666-666666666672";
      const convServerId = "77777777-7777-4777-8777-777777777773";
      store2.enqueueSyncOp(
        {
          clientOpId: convCreateId,
          kind: "highlight.create",
          documentId: DOC_ID,
          text: "Converted highlight",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T11:05:00.000Z",
          pendingHighlightId: convDraftId,
        },
      );
      store2.enqueueSyncOp(
        {
          clientOpId: convUpdateId,
          kind: "highlight.update",
          id: convDraftId,
          baseSyncSeq: 0,
          note: "Should fail on conversion",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T11:05:01.000Z",
          dependsOnOpId: convCreateId,
          pendingHighlightId: convDraftId,
        },
      );
      await flushOutbox({
        store: store2,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-1",
        nowIso: "2026-12-18T11:06:00.000Z",
        fetchFn: async (_url, init) => {
          const parsed = SyncPushInputSchema.parse(
            JSON.parse(String(init?.body ?? "{}")),
          );
          return new Response(
            JSON.stringify({
              results: parsed.ops.map((op) => ({
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "applied",
                replayed: true,
                entityId: convServerId,
              })),
            }),
            { status: 200 },
          );
        },
      });
      store2.applyDelta({
        cursorSeq: 79,
        cursorXid: 179,
        hasMore: false,
        documents: [],
        snapshots: [],
        highlights: [
          {
            id: convServerId,
            spaceId: SPACE_ID,
            documentId: null,
            text: "Converted highlight",
            note: null,
            color: "yellow",
            locationStart: null,
            provenance: "converted",
            attributedTo: null,
            attributedWork: "Source",
            attributedUrl: null,
            attributedLocator: null,
            convertedFromDocumentId: DOC_ID,
            anchor: null,
            contentHash: "hash-conv",
            syncSeq: 79,
            syncXid: 179,
            updatedAt: "2026-12-18T11:06:30.000Z",
            deletedAt: null,
          },
        ],
        recallCards: [],
        notes: [],
      });
      const failedConv = store2.getOutboxItem(convUpdateId);
      expect(failedConv?.status).toBe("failed");
      expect(failedConv?.awaiting_revision).toBe(0);
    } finally {
      store2.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:OPS-9] [control:reading-s3-dedup-delete-guard] blocks queued deletes on deduplicated Highlights while sibling dependents succeed and failed dependents retry independently", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      store.setActiveSpaceId(SPACE_ID);
      const projId = "55555555-5555-4555-8555-555555555556";
      const draftId = "66666666-6666-4666-8666-666666666681";
      const existingServerId = "77777777-7777-4777-8777-777777777781";
      const createOpId = "88888888-8888-4888-8888-888888888841";
      const deleteOpId = "88888888-8888-4888-8888-888888888842";
      const projOpId = "88888888-8888-4888-8888-888888888843";
      const enrolOpId = "88888888-8888-4888-8888-888888888844";

      store.enqueueSyncOp(
        {
          clientOpId: createOpId,
          kind: "highlight.create",
          documentId: DOC_ID,
          text: "Already exists on server",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:00:00.000Z",
          pendingHighlightId: draftId,
        },
      );
      store.enqueueSyncOp(
        {
          clientOpId: projOpId,
          kind: "project.items.add",
          projectId: projId,
          items: [{ kind: "highlight", highlightId: draftId }],
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:00:01.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: draftId,
        },
      );
      store.enqueueSyncOp(
        {
          clientOpId: enrolOpId,
          kind: "learning.enrolment.set",
          subject: { kind: "highlight", highlightId: draftId },
          status: "active",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:00:02.000Z",
          dependsOnOpId: createOpId,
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
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:00:03.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: draftId,
        },
      );

      const sentOps: string[] = [];
      let failProjOnce = true;
      const r1 = await flushOutbox({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-1",
        nowIso: "2026-12-18T12:01:00.000Z",
        fetchFn: async (_url, init) => {
          const parsed = SyncPushInputSchema.parse(
            JSON.parse(String(init?.body ?? "{}")),
          );
          for (const op of parsed.ops)
            sentOps.push(`${op.kind}:${op.clientOpId}`);
          return new Response(
            JSON.stringify({
              results: parsed.ops.map((op) => {
                if (op.kind === "highlight.create") {
                  return {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "applied",
                    replayed: false,
                    deduplicated: true,
                    entityId: existingServerId,
                    serverRecord: {
                      id: existingServerId,
                      documentId: DOC_ID,
                      text: op.text,
                      syncSeq: 55,
                      syncXid: 155,
                      updatedAt: "2026-12-18T11:50:00.000Z",
                    },
                  };
                }
                if (op.kind === "project.items.add" && failProjOnce) {
                  failProjOnce = false;
                  return {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "rejected",
                    reason: "not_found",
                    message: "Project missing temporarily",
                  };
                }
                return {
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  entityId: existingServerId,
                };
              }),
            }),
            { status: 200 },
          );
        },
      });

      // highlight.delete was NEVER sent!
      expect(sentOps.some((s) => s.startsWith("highlight.delete:"))).toBe(
        false,
      );
      expect(r1.flushedCount).toBe(2); // create + enrol
      expect(r1.failedCount).toBe(2); // proj (rejected) + delete (dedup-protected)
      const blockedDelete = store.getOutboxItem(deleteOpId);
      expect(blockedDelete?.status).toBe("failed");
      expect(blockedDelete?.error_reason).toContain(
        "deduplicated_highlight_protected",
      );
      expect(store.getHighlightById(existingServerId)?.id).toBe(
        existingServerId,
      );

      // Failed dependent retries independently with rotated clientOpId and attempt_count = 0
      const failedProjBefore = store.getOutboxItem(projOpId);
      expect(failedProjBefore?.status).toBe("failed");
      store.retry(projOpId);
      const retriedProj = store.getOutboxItem(projOpId);
      expect(retriedProj?.status).toBe("queued");
      expect(retriedProj?.attempt_count).toBe(0);
      expect(retriedProj?.client_op_id).not.toBe(projOpId);

      const sentRetry: string[] = [];
      const r2 = await flushOutbox({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-1",
        nowIso: "2026-12-18T12:02:00.000Z",
        fetchFn: async (_url, init) => {
          const parsed = SyncPushInputSchema.parse(
            JSON.parse(String(init?.body ?? "{}")),
          );
          for (const op of parsed.ops) sentRetry.push(op.kind);
          return new Response(
            JSON.stringify({
              results: parsed.ops.map((op) => ({
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "applied",
                entityId: projId,
              })),
            }),
            { status: 200 },
          );
        },
      });
      expect(sentRetry).toEqual(["project.items.add"]);
      expect(r2.flushedCount).toBe(1);
      expect(store.getOutboxItem(projOpId)).toBeNull();
      expect(store.getOutboxItem(deleteOpId)?.status).toBe("failed");

      // Retrying a deduplicated-protected delete must NEVER requeue or transmit it.
      const deleteClientOpIdBeforeRetry =
        store.getOutboxItem(deleteOpId)?.client_op_id;
      expect(store.isDeduplicatedDeleteProtected(deleteOpId)).toBe(true);
      store.retry(deleteOpId);
      const afterBlockedRetry = store.getOutboxItem(deleteOpId);
      expect(afterBlockedRetry?.status).toBe("failed");
      expect(afterBlockedRetry?.error_reason).toContain(
        "deduplicated_highlight_protected",
      );
      expect(afterBlockedRetry?.client_op_id).toBe(deleteClientOpIdBeforeRetry);

      const sentAfterBlockedRetry: string[] = [];
      const r3 = await flushOutbox({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-1",
        nowIso: "2026-12-18T12:03:00.000Z",
        fetchFn: async (_url, init) => {
          const parsed = SyncPushInputSchema.parse(
            JSON.parse(String(init?.body ?? "{}")),
          );
          for (const op of parsed.ops) sentAfterBlockedRetry.push(op.kind);
          return new Response(JSON.stringify({ results: [] }), { status: 200 });
        },
      });
      expect(sentAfterBlockedRetry).toEqual([]);
      expect(r3.flushedCount).toBe(0);
      expect(store.getHighlightById(existingServerId)?.id).toBe(
        existingServerId,
      );

      // Even if a persisted row's status/error_reason is reset directly, durable meta still blocks dispatch.
      driver.run(
        "update sync_outbox set status = 'queued', error_reason = null where id = ?",
        [deleteOpId],
      );
      const sentAfterManualReset: string[] = [];
      const r4 = await flushOutbox({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-1",
        nowIso: "2026-12-18T12:04:00.000Z",
        fetchFn: async (_url, init) => {
          const parsed = SyncPushInputSchema.parse(
            JSON.parse(String(init?.body ?? "{}")),
          );
          for (const op of parsed.ops) sentAfterManualReset.push(op.kind);
          return new Response(JSON.stringify({ results: [] }), { status: 200 });
        },
      });
      expect(sentAfterManualReset).toEqual([]);
      expect(r4.flushedCount).toBe(0);
      expect(r4.failedCount).toBe(1);
      expect(store.getOutboxItem(deleteOpId)?.status).toBe("failed");
      expect(store.getOutboxItem(deleteOpId)?.error_reason).toContain(
        "deduplicated_highlight_protected",
      );

      // A late dependent delete enqueued after deduplicated create ack is also durably protected.
      const lateDeleteOpId = "88888888-8888-4888-8888-888888888845";
      store.enqueueSyncOp(
        {
          clientOpId: lateDeleteOpId,
          kind: "highlight.delete",
          id: draftId,
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:04:30.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: draftId,
        },
      );
      expect(store.isDeduplicatedDeleteProtected(lateDeleteOpId)).toBe(true);
      store.retry(lateDeleteOpId);
      expect(store.getOutboxItem(lateDeleteOpId)?.status).toBe("failed");

      // Discarding clears both the outbox row and the durable protection metadata.
      store.discard(deleteOpId);
      store.discard(lateDeleteOpId);
      expect(store.getOutboxItem(deleteOpId)).toBeNull();
      expect(store.isDeduplicatedDeleteProtected(deleteOpId)).toBe(false);
      expect(store.isDeduplicatedDeleteProtected(lateDeleteOpId)).toBe(false);
    } finally {
      store.close();
    }
  });

  test("durably blocks dependent project.items.remove and paused learning.enrolment.set when draft Highlight creation deduplicates", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      store.setActiveSpaceId(SPACE_ID);
      const docId = "11111111-1111-4111-8111-111111111250";
      const projId = "55555555-5555-4555-8555-555555555250";
      const existingId = "22222222-2222-4222-8222-222222222250";
      const draftId = "99999999-9999-4999-8999-999999999250";
      const createOpId = "88888888-8888-4888-8888-888888888251";
      const addProjOpId = "88888888-8888-4888-8888-888888888252";
      const removeProjOpId = "88888888-8888-4888-8888-888888888253";
      const enrolActiveOpId = "88888888-8888-4888-8888-888888888254";
      const enrolPauseOpId = "88888888-8888-4888-8888-888888888255";

      store.enqueueSyncOp(
        {
          clientOpId: createOpId,
          kind: "highlight.create",
          documentId: docId,
          text: "Pre-existing passage with Project and Review state",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:00:00.000Z",
          pendingHighlightId: draftId,
        },
      );
      store.enqueueSyncOp(
        {
          clientOpId: addProjOpId,
          kind: "project.items.add",
          projectId: projId,
          items: [{ kind: "highlight", highlightId: draftId }],
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:00:01.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: draftId,
        },
      );
      store.enqueueSyncOp(
        {
          clientOpId: removeProjOpId,
          kind: "project.items.remove",
          projectId: projId,
          items: [{ kind: "highlight", highlightId: draftId }],
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:00:02.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: draftId,
        },
      );
      store.enqueueSyncOp(
        {
          clientOpId: enrolActiveOpId,
          kind: "learning.enrolment.set",
          subject: { kind: "highlight", highlightId: draftId },
          status: "active",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:00:03.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: draftId,
        },
      );
      store.enqueueSyncOp(
        {
          clientOpId: enrolPauseOpId,
          kind: "learning.enrolment.set",
          subject: { kind: "highlight", highlightId: draftId },
          status: "paused",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:00:04.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: draftId,
        },
      );

      const sentOps: Array<{ kind: string; status?: string }> = [];
      const flushRes = await flushOutbox({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "tok",
        nowIso: "2026-12-18T12:01:00.000Z",
        fetchFn: async (_url, init) => {
          const parsed = SyncPushInputSchema.parse(
            JSON.parse(String(init?.body ?? "{}")),
          );
          for (const op of parsed.ops) {
            sentOps.push({
              kind: op.kind,
              ...(op.kind === "learning.enrolment.set"
                ? { status: op.status }
                : {}),
            });
          }
          return new Response(
            JSON.stringify({
              results: parsed.ops.map((op) =>
                op.kind === "highlight.create"
                  ? {
                      clientOpId: op.clientOpId,
                      kind: op.kind,
                      status: "applied",
                      replayed: false,
                      entityId: existingId,
                      deduplicated: true,
                      serverRecord: {
                        id: existingId,
                        documentId: docId,
                        text: op.text,
                        note: null,
                        color: "amber",
                        syncSeq: 10,
                        syncXid: 10,
                        updatedAt: "2026-12-18T11:00:00.000Z",
                      },
                    }
                  : {
                      clientOpId: op.clientOpId,
                      kind: op.kind,
                      status: "applied",
                      replayed: false,
                    },
              ),
            }),
            { status: 200 },
          );
        },
      });

      expect(flushRes.failedCount).toBe(2);
      expect(sentOps).toEqual([
        { kind: "highlight.create" },
        { kind: "project.items.add" },
        { kind: "learning.enrolment.set", status: "active" },
      ]);
      for (const blockedId of [removeProjOpId, enrolPauseOpId]) {
        const row = store.getOutboxItem(blockedId);
        expect(row?.status).toBe("failed");
        expect(row?.error_reason).toContain("deduplicated_highlight_protected");
        expect(store.isDeduplicatedDeleteProtected(blockedId)).toBe(true);
        store.retry(blockedId);
        expect(store.getOutboxItem(blockedId)?.status).toBe("failed");
      }

      // Even if a protected row is manually reset to queued in SQLite, flushOutbox refuses dispatch.
      driver.run(
        "update sync_outbox set status = 'queued', error_reason = null where id in (?, ?)",
        [removeProjOpId, enrolPauseOpId],
      );
      const sentAfterReset: string[] = [];
      const flush2 = await flushOutbox({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "tok",
        nowIso: "2026-12-18T12:02:00.000Z",
        fetchFn: async (_url, init) => {
          const parsed = SyncPushInputSchema.parse(
            JSON.parse(String(init?.body ?? "{}")),
          );
          for (const op of parsed.ops) sentAfterReset.push(op.kind);
          return new Response(JSON.stringify({ results: [] }), { status: 200 });
        },
      });
      expect(sentAfterReset).toEqual([]);
      expect(flush2.failedCount).toBe(2);
      expect(store.getOutboxItem(removeProjOpId)?.status).toBe("failed");
      expect(store.getOutboxItem(enrolPauseOpId)?.status).toBe("failed");

      // Late-enqueued destructive ops targeting the stale draft ID are also durably blocked.
      const lateRemoveId = "88888888-8888-4888-8888-888888888256";
      const latePauseId = "88888888-8888-4888-8888-888888888257";
      store.enqueueSyncOp(
        {
          clientOpId: lateRemoveId,
          kind: "project.items.remove",
          projectId: projId,
          items: [{ kind: "highlight", highlightId: draftId }],
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:03:00.000Z",
        },
      );
      store.enqueueSyncOp(
        {
          clientOpId: latePauseId,
          kind: "learning.enrolment.set",
          subject: { kind: "highlight", highlightId: draftId },
          status: "paused",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:03:01.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: draftId,
        },
      );
      for (const lateId of [lateRemoveId, latePauseId]) {
        expect(store.getOutboxItem(lateId)?.status).toBe("failed");
        expect(store.isDeduplicatedDeleteProtected(lateId)).toBe(true);
        store.retry(lateId);
        expect(store.getOutboxItem(lateId)?.status).toBe("failed");
        store.discard(lateId);
        expect(store.isDeduplicatedDeleteProtected(lateId)).toBe(false);
      }
    } finally {
      store.close();
    }
  });

  test("acknowledges highlight.standalone.create, rewrites dependent standalone update, project membership, and enrolment ops to the server UUID, and holds revisionless replays until delta pull", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      store.setActiveSpaceId(SPACE_ID);
      const projId = "55555555-5555-4555-8555-555555555561";
      const createOpId = "op-standalone-draft-1";
      const updateOpId = "88888888-8888-4888-8888-888888888851";
      const projOpId = "88888888-8888-4888-8888-888888888852";
      const enrolOpId = "88888888-8888-4888-8888-888888888853";
      const serverStandaloneId = "77777777-7777-4777-8777-777777777791";

      store.enqueueSyncOp(
        {
          clientOpId: createOpId,
          kind: "highlight.standalone.create",
          text: "Offline standalone passage",
          provenance: "unverified",
          attributedWork: "Notebook One",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:10:00.000Z",
          pendingHighlightId: createOpId,
        },
      );
      store.enqueueSyncOp(
        {
          clientOpId: updateOpId,
          kind: "highlight.standalone.update",
          id: createOpId,
          baseSyncSeq: 0,
          note: "Draft note edit",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:10:01.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: createOpId,
        },
      );
      store.enqueueSyncOp(
        {
          clientOpId: projOpId,
          kind: "project.items.add",
          projectId: projId,
          items: [{ kind: "highlight", highlightId: createOpId }],
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:10:02.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: createOpId,
        },
      );
      store.enqueueSyncOp(
        {
          clientOpId: enrolOpId,
          kind: "learning.enrolment.set",
          subject: { kind: "highlight", highlightId: createOpId },
          status: "active",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:10:03.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: createOpId,
        },
      );

      const batches: z.infer<typeof SyncPushInputSchema>["ops"][] = [];
      const report = await flushOutbox({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-1",
        nowIso: "2026-12-18T12:11:00.000Z",
        fetchFn: async (_url, init) => {
          const parsed = SyncPushInputSchema.parse(
            JSON.parse(String(init?.body ?? "{}")),
          );
          batches.push(parsed.ops);
          return new Response(
            JSON.stringify({
              results: parsed.ops.map((op) => {
                if (op.kind === "highlight.standalone.create") {
                  return {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "applied",
                    replayed: false,
                    entityId: serverStandaloneId,
                    serverRecord: {
                      id: serverStandaloneId,
                      documentId: null,
                      text: op.text,
                      note: null,
                      color: "yellow",
                      provenance: "unverified",
                      attributedWork: "Notebook One",
                      syncSeq: 61,
                      syncXid: 161,
                      updatedAt: "2026-12-18T12:11:00.000Z",
                    },
                  };
                }
                return {
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  replayed: false,
                  entityId: serverStandaloneId,
                };
              }),
            }),
            { status: 200 },
          );
        },
      });

      expect(report.flushedCount).toBe(4);
      expect(report.failedCount).toBe(0);
      expect(batches).toHaveLength(2);
      expect(batches[0]?.map((op) => op.kind)).toEqual([
        "highlight.standalone.create",
      ]);
      expect(batches[1]).toMatchObject([
        {
          kind: "highlight.standalone.update",
          id: serverStandaloneId,
          baseSyncSeq: 61,
          baseUpdatedAt: "2026-12-18T12:11:00.000Z",
          note: "Draft note edit",
        },
        {
          kind: "project.items.add",
          projectId: projId,
          items: [{ kind: "highlight", highlightId: serverStandaloneId }],
        },
        {
          kind: "learning.enrolment.set",
          subject: { kind: "highlight", highlightId: serverStandaloneId },
          status: "active",
        },
      ]);
      expect(store.resolveCreatedHighlightId(SPACE_ID, createOpId)).toBe(
        serverStandaloneId,
      );
      expect(
        store.getHighlightById(serverStandaloneId, SPACE_ID),
      ).toMatchObject({
        id: serverStandaloneId,
        document_id: null,
        attributed_work: "Notebook One",
      });
      expect(store.listOutbox({ spaceId: SPACE_ID })).toEqual([]);

      // Legacy revisionless replay of highlight.standalone.create holds dependent standalone update until delta pull.
      const revlessCreateId = "op-standalone-revless-1";
      const revlessUpdateId = "88888888-8888-4888-8888-888888888854";
      const revlessServerId = "77777777-7777-4777-8777-777777777792";
      store.enqueueSyncOp(
        {
          clientOpId: revlessCreateId,
          kind: "highlight.standalone.create",
          text: "Revisionless standalone",
          provenance: "unverified",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:12:00.000Z",
          pendingHighlightId: revlessCreateId,
        },
      );
      store.enqueueSyncOp(
        {
          clientOpId: revlessUpdateId,
          kind: "highlight.standalone.update",
          id: revlessCreateId,
          baseSyncSeq: 0,
          note: "Wait for standalone delta",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:12:01.000Z",
          dependsOnOpId: revlessCreateId,
          pendingHighlightId: revlessCreateId,
        },
      );
      const revlessReport = await flushOutbox({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-1",
        nowIso: "2026-12-18T12:12:30.000Z",
        fetchFn: async (_url, init) => {
          const parsed = SyncPushInputSchema.parse(
            JSON.parse(String(init?.body ?? "{}")),
          );
          return new Response(
            JSON.stringify({
              results: parsed.ops.map((op) => ({
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "applied",
                replayed: true,
                entityId: revlessServerId,
              })),
            }),
            { status: 200 },
          );
        },
      });
      expect(revlessReport.flushedCount).toBe(1);
      expect(revlessReport.queuedCount).toBe(1);
      expect(store.getOutboxItem(revlessUpdateId)?.awaiting_revision).toBe(1);

      store.applyDelta({
        cursorSeq: 90,
        cursorXid: 190,
        hasMore: false,
        documents: [],
        snapshots: [],
        highlights: [
          {
            id: revlessServerId,
            spaceId: SPACE_ID,
            documentId: null,
            text: "Revisionless standalone",
            note: null,
            color: "yellow",
            locationStart: null,
            provenance: "unverified",
            attributedTo: null,
            attributedWork: null,
            attributedUrl: null,
            attributedLocator: null,
            convertedFromDocumentId: null,
            anchor: null,
            contentHash: "hash-revless-standalone",
            syncSeq: 90,
            syncXid: 190,
            updatedAt: "2026-12-18T12:12:45.000Z",
            deletedAt: null,
          },
        ],
        recallCards: [],
        notes: [],
      });
      const released = store.getOutboxItem(revlessUpdateId);
      expect(released?.status).toBe("queued");
      expect(released?.awaiting_revision).toBe(0);
      expect(JSON.parse(released?.payload_json ?? "{}")).toMatchObject({
        id: revlessServerId,
        baseSyncSeq: 90,
        baseUpdatedAt: "2026-12-18T12:12:45.000Z",
      });
    } finally {
      store.close();
    }
  });

  test("rebases queued learning.enrolment.set changes after an in-flight enrolment acknowledgement while preserving stale_base for remote edits", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      store.setActiveSpaceId(SPACE_ID);
      const hlId = "77777777-7777-4777-8777-777777777795";
      const enrolId = "99999999-9999-4999-8999-999999999995";
      const opPauseId = "88888888-8888-4888-8888-888888888871";
      const opReenrolId = "88888888-8888-4888-8888-888888888872";
      const opRemoteStaleId = "88888888-8888-4888-8888-888888888873";

      store.applyDelta({
        cursorSeq: 5,
        cursorXid: 105,
        hasMore: false,
        documents: [],
        snapshots: [],
        highlights: [
          {
            id: hlId,
            spaceId: SPACE_ID,
            documentId: DOC_ID,
            text: "Rebase enrolment target",
            note: null,
            color: "yellow",
            locationStart: null,
            provenance: "document",
            attributedTo: null,
            attributedWork: null,
            attributedUrl: null,
            attributedLocator: null,
            convertedFromDocumentId: null,
            anchor: null,
            contentHash: "hash-enrol-rebase",
            syncSeq: 4,
            syncXid: 104,
            updatedAt: "2026-12-18T09:59:00.000Z",
            deletedAt: null,
          },
        ],
        recallCards: [],
        notes: [],
        learningEnrolments: [
          {
            id: enrolId,
            spaceId: SPACE_ID,
            highlightId: hlId,
            noteId: null,
            status: "active",
            enrolledAt: "2026-12-18T09:00:00.000Z",
            syncSeq: 5,
            syncXid: 105,
            updatedAt: "2026-12-18T10:00:00.000Z",
            deletedAt: null,
          },
        ],
      });

      store.enqueueSyncOp(
        {
          clientOpId: opPauseId,
          kind: "learning.enrolment.set",
          subject: { kind: "highlight", highlightId: hlId },
          status: "paused",
          baseSyncSeq: 5,
          baseUpdatedAt: "2026-12-18T10:00:00.000Z",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T10:00:10.000Z",
        },
      );

      let serverSeq = 5;
      let serverUpdatedAt = "2026-12-18T10:00:00.000Z";
      let serverStatus: "active" | "paused" = "active";
      const observedBases: {
        readonly clientOpId: string;
        readonly baseSyncSeq?: number | undefined;
        readonly baseUpdatedAt?: string | undefined;
      }[] = [];

      const strictServerFetch = async (_url: string, init?: RequestInit) => {
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(String(init?.body ?? "{}")),
        );
        const results = parsed.ops.map((op) => {
          if (op.kind !== "learning.enrolment.set") {
            return {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
            };
          }
          observedBases.push({
            clientOpId: op.clientOpId,
            baseSyncSeq: op.baseSyncSeq,
            baseUpdatedAt: op.baseUpdatedAt,
          });
          // Simulate user re-enrolling while pause op is still in flight.
          if (op.clientOpId === opPauseId) {
            store.enqueueSyncOp(
              {
                clientOpId: opReenrolId,
                kind: "learning.enrolment.set",
                subject: { kind: "highlight", highlightId: hlId },
                status: "active",
                baseSyncSeq: 5,
                baseUpdatedAt: "2026-12-18T10:00:00.000Z",
              },
              {
                spaceId: SPACE_ID,
                createdAtIso: "2026-12-18T10:00:15.000Z",
              },
            );
          }
          const seqStale =
            op.baseSyncSeq !== undefined && op.baseSyncSeq < serverSeq;
          const timeStale =
            op.baseUpdatedAt !== undefined &&
            Date.parse(op.baseUpdatedAt) < Date.parse(serverUpdatedAt);
          if (seqStale || timeStale) {
            return {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "conflict",
              replayed: false,
              reason: "stale_base",
              message: "Learning Enrolment has a newer version on the server",
              serverRecord: {
                id: enrolId,
                highlightId: hlId,
                noteId: null,
                status: serverStatus,
                enrolledAt: "2026-12-18T09:00:00.000Z",
                syncSeq: serverSeq,
                syncXid: 100 + serverSeq,
                updatedAt: serverUpdatedAt,
              },
            };
          }
          serverSeq += 1;
          serverUpdatedAt = `2026-12-18T10:0${serverSeq}:00.000Z`;
          serverStatus = op.status;
          return {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "applied",
            replayed: false,
            entityId: enrolId,
            serverRecord: {
              id: enrolId,
              highlightId: hlId,
              noteId: null,
              status: serverStatus,
              enrolledAt: "2026-12-18T09:00:00.000Z",
              syncSeq: serverSeq,
              syncXid: 100 + serverSeq,
              updatedAt: serverUpdatedAt,
            },
          };
        });
        return new Response(JSON.stringify({ results }), { status: 200 });
      };

      const r1 = await flushOutbox({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-1",
        nowIso: "2026-12-18T10:01:00.000Z",
        fetchFn: strictServerFetch,
      });
      expect(r1.flushedCount).toBe(1);
      expect(r1.failedCount).toBe(0);

      const r2 = await flushOutbox({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-1",
        nowIso: "2026-12-18T10:02:00.000Z",
        fetchFn: strictServerFetch,
      });
      expect(r2.flushedCount).toBe(1);
      expect(r2.failedCount).toBe(0);
      expect(observedBases).toEqual([
        {
          clientOpId: opPauseId,
          baseSyncSeq: 5,
          baseUpdatedAt: "2026-12-18T10:00:00.000Z",
        },
        {
          clientOpId: opReenrolId,
          baseSyncSeq: 6,
          baseUpdatedAt: "2026-12-18T10:06:00.000Z",
        },
      ]);
      expect(store.listLearningEnrolments()).toMatchObject([
        { id: enrolId, status: "active", sync_seq: 7 },
      ]);

      // A remote concurrent edit on another device must still fail with stale_base.
      serverSeq = 12;
      serverUpdatedAt = "2026-12-18T10:12:00.000Z";
      store.enqueueSyncOp(
        {
          clientOpId: opRemoteStaleId,
          kind: "learning.enrolment.set",
          subject: { kind: "highlight", highlightId: hlId },
          status: "paused",
          baseSyncSeq: 7,
          baseUpdatedAt: "2026-12-18T10:07:00.000Z",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T10:12:30.000Z",
        },
      );
      const r3 = await flushOutbox({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-1",
        nowIso: "2026-12-18T10:13:00.000Z",
        fetchFn: strictServerFetch,
      });
      expect(r3.flushedCount).toBe(0);
      expect(r3.failedCount).toBe(1);
      expect(store.getOutboxItem(opRemoteStaleId)?.error_reason).toContain(
        "stale_base",
      );
    } finally {
      store.close();
    }
  });

  test("releases revisionless highlight.create and highlight.standalone.create dependents immediately when the authoritative revision is already local", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      store.setActiveSpaceId(SPACE_ID);

      const projId = "55555555-5555-4555-8555-555555555571";
      const existingDocHlId = "77777777-7777-4777-8777-777777777798";
      const existingStandaloneId = "77777777-7777-4777-8777-777777777799";
      const docDraftId = "66666666-6666-4666-8666-666666666691";
      const docCreateOpId = "88888888-8888-4888-8888-888888888891";
      const docUpdateOpId = "88888888-8888-4888-8888-888888888892";
      const docProjOpId = "88888888-8888-4888-8888-888888888893";
      const docEnrolOpId = "88888888-8888-4888-8888-888888888894";
      const standaloneCreateOpId = "op-local-standalone-revless";
      const standaloneUpdateOpId = "88888888-8888-4888-8888-888888888895";

      // An earlier delta pull already delivered both Highlights with authoritative revisions.
      store.applyDelta({
        cursorSeq: 88,
        cursorXid: 188,
        hasMore: false,
        documents: [],
        snapshots: [],
        highlights: [
          {
            id: existingDocHlId,
            spaceId: SPACE_ID,
            documentId: DOC_ID,
            text: "Already pulled highlight",
            note: null,
            color: "yellow",
            locationStart: null,
            provenance: "document",
            attributedTo: null,
            attributedWork: null,
            attributedUrl: null,
            attributedLocator: null,
            convertedFromDocumentId: null,
            anchor: null,
            contentHash: "hash-already-pulled-doc",
            syncSeq: 87,
            syncXid: 187,
            updatedAt: "2026-12-18T11:30:00.000Z",
            deletedAt: null,
          },
          {
            id: existingStandaloneId,
            spaceId: SPACE_ID,
            documentId: null,
            text: "Already pulled standalone",
            note: null,
            color: "yellow",
            locationStart: null,
            provenance: "unverified",
            attributedTo: null,
            attributedWork: null,
            attributedUrl: null,
            attributedLocator: null,
            convertedFromDocumentId: null,
            anchor: null,
            contentHash: "hash-already-pulled-standalone",
            syncSeq: 88,
            syncXid: 188,
            updatedAt: "2026-12-18T11:31:00.000Z",
            deletedAt: null,
          },
        ],
        recallCards: [],
        notes: [],
      });

      store.enqueueSyncOp(
        {
          clientOpId: docCreateOpId,
          kind: "highlight.create",
          documentId: DOC_ID,
          text: "Already pulled highlight",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T11:32:00.000Z",
          pendingHighlightId: docDraftId,
        },
      );
      store.enqueueSyncOp(
        {
          clientOpId: docUpdateOpId,
          kind: "highlight.update",
          id: docDraftId,
          baseSyncSeq: 0,
          note: "Follow-up after lost create ack",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T11:32:01.000Z",
          dependsOnOpId: docCreateOpId,
          pendingHighlightId: docDraftId,
        },
      );
      store.enqueueSyncOp(
        {
          clientOpId: docProjOpId,
          kind: "project.items.add",
          projectId: projId,
          items: [{ kind: "highlight", highlightId: docDraftId }],
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T11:32:02.000Z",
          dependsOnOpId: docCreateOpId,
          pendingHighlightId: docDraftId,
        },
      );
      store.enqueueSyncOp(
        {
          clientOpId: docEnrolOpId,
          kind: "learning.enrolment.set",
          subject: { kind: "highlight", highlightId: docDraftId },
          status: "active",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T11:32:03.000Z",
          dependsOnOpId: docCreateOpId,
          pendingHighlightId: docDraftId,
        },
      );
      store.enqueueSyncOp(
        {
          clientOpId: standaloneCreateOpId,
          kind: "highlight.standalone.create",
          text: "Already pulled standalone",
          provenance: "unverified",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T11:32:04.000Z",
          pendingHighlightId: standaloneCreateOpId,
        },
      );
      store.enqueueSyncOp(
        {
          clientOpId: standaloneUpdateOpId,
          kind: "highlight.standalone.update",
          id: standaloneCreateOpId,
          baseSyncSeq: 0,
          note: "Standalone follow-up",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T11:32:05.000Z",
          dependsOnOpId: standaloneCreateOpId,
          pendingHighlightId: standaloneCreateOpId,
        },
      );

      const sentOps: z.infer<typeof SyncPushInputSchema>["ops"] = [];
      const report = await flushOutbox({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-1",
        nowIso: "2026-12-18T11:33:00.000Z",
        fetchFn: async (_url, init) => {
          const parsed = SyncPushInputSchema.parse(
            JSON.parse(String(init?.body ?? "{}")),
          );
          sentOps.push(...parsed.ops);
          return new Response(
            JSON.stringify({
              results: parsed.ops.map((op) => {
                if (op.kind === "highlight.create") {
                  return {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "applied",
                    replayed: true,
                    entityId: existingDocHlId,
                  };
                }
                if (op.kind === "highlight.standalone.create") {
                  return {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "applied",
                    replayed: true,
                    entityId: existingStandaloneId,
                  };
                }
                return {
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  replayed: false,
                  entityId: existingDocHlId,
                };
              }),
            }),
            { status: 200 },
          );
        },
      });

      expect(report.flushedCount).toBe(6);
      expect(report.failedCount).toBe(0);
      expect(report.queuedCount).toBe(0);
      expect(store.listOutbox({ spaceId: SPACE_ID })).toEqual([]);
      expect(
        sentOps.find((op) => op.clientOpId === docUpdateOpId),
      ).toMatchObject({
        kind: "highlight.update",
        id: existingDocHlId,
        baseSyncSeq: 87,
        baseUpdatedAt: "2026-12-18T11:30:00.000Z",
      });
      expect(
        sentOps.find((op) => op.clientOpId === standaloneUpdateOpId),
      ).toMatchObject({
        kind: "highlight.standalone.update",
        id: existingStandaloneId,
        baseSyncSeq: 88,
        baseUpdatedAt: "2026-12-18T11:31:00.000Z",
      });
    } finally {
      store.close();
    }
  });

  test("does not dispatch a highlight.delete discarded while an earlier edit on the same Highlight is in flight", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      store.setActiveSpaceId(SPACE_ID);

      const hlId = "77777777-7777-4777-8777-777777777781";
      const updateOpId = "88888888-8888-4888-8888-888888888881";
      const deleteOpId = "88888888-8888-4888-8888-888888888882";

      store.applyDelta({
        cursorSeq: 12,
        cursorXid: 112,
        hasMore: false,
        documents: [],
        snapshots: [],
        highlights: [
          {
            id: hlId,
            spaceId: SPACE_ID,
            documentId: DOC_ID,
            text: "Keep this highlight",
            note: "Initial note",
            color: "yellow",
            locationStart: null,
            provenance: "document",
            attributedTo: null,
            attributedWork: null,
            attributedUrl: null,
            attributedLocator: null,
            convertedFromDocumentId: null,
            anchor: null,
            contentHash: "hash-keep-highlight",
            syncSeq: 12,
            syncXid: 112,
            updatedAt: "2026-12-18T12:00:00.000Z",
            deletedAt: null,
          },
        ],
        recallCards: [],
        notes: [],
      });

      store.enqueueSyncOp(
        {
          clientOpId: updateOpId,
          kind: "highlight.update",
          id: hlId,
          baseSyncSeq: 12,
          baseUpdatedAt: "2026-12-18T12:00:00.000Z",
          note: "Edited before delete",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:01:00.000Z",
        },
      );
      store.enqueueSyncOp(
        {
          clientOpId: deleteOpId,
          kind: "highlight.delete",
          id: hlId,
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:01:01.000Z",
        },
      );

      const PushRequestBodySchema = z.object({
        ops: z.array(
          z.object({
            clientOpId: z.string(),
            kind: z.string(),
          }),
        ),
      });
      const dispatchedKinds: string[] = [];
      let discardedDuringUpdate = false;
      const report = await flushOutbox({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-1",
        nowIso: "2026-12-18T12:02:00.000Z",
        fetchFn: async (_url, init) => {
          const parsed = PushRequestBodySchema.parse(
            JSON.parse(String(init?.body ?? "{}")),
          );
          for (const op of parsed.ops) {
            dispatchedKinds.push(op.kind);
          }
          if (parsed.ops.some((op) => op.clientOpId === updateOpId)) {
            const pendingDelete = store.getOutboxItem(deleteOpId);
            expect(pendingDelete?.dispatched).toBe(0);
            store.discard(deleteOpId);
            discardedDuringUpdate = true;
          }
          return new Response(
            JSON.stringify({
              results: parsed.ops.map((op) => ({
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "applied",
                replayed: false,
                entityId: hlId,
                serverRecord: {
                  syncSeq: 13,
                  syncXid: 113,
                  updatedAt: "2026-12-18T12:02:00.000Z",
                },
              })),
            }),
            { status: 200 },
          );
        },
      });

      expect(discardedDuringUpdate).toBe(true);
      expect(dispatchedKinds).toEqual(["highlight.update"]);
      expect(report.flushedCount).toBe(1);
      expect(report.failedCount).toBe(0);
      expect(store.listOutbox({ spaceId: SPACE_ID })).toEqual([]);
      expect(store.getHighlightById(hlId)?.id).toBe(hlId);
    } finally {
      store.close();
    }
  });

  test("retains standalone Highlight Project membership across restart after acknowledgement before delta pull unless resolvedToInbox is true", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r1-f6-"));
    const dbPath = join(dir, "space.sqlite");
    const projectId = "55555555-5555-4555-8555-555555555586";
    const opKeepProjectId = "88888888-8888-4888-8888-888888888886";
    const opInboxFallbackId = "88888888-8888-4888-8888-888888888887";
    const serverHlAttachedId = "77777777-7777-4777-8777-777777777786";
    const serverHlInboxId = "77777777-7777-4777-8777-777777777787";
    try {
      const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store1.initSchema();
        store1.setActiveSpaceId(SPACE_ID);
        store1.applyDelta({
          cursorSeq: 20,
          cursorXid: 120,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [
            {
              id: projectId,
              spaceId: SPACE_ID,
              name: "Reading Research",
              descriptionMarkdown: "",
              status: "active",
              learningPaused: false,
              syncSeq: 20,
              syncXid: 120,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
          ],
          projectItems: [],
        });

        store1.enqueueSyncOp(
          {
            clientOpId: opKeepProjectId,
            kind: "highlight.standalone.create",
            text: "Standalone passage attached to project",
            provenance: "unverified",
            projectId,
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:01:00.000Z",
            pendingHighlightId: opKeepProjectId,
          },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: opInboxFallbackId,
            kind: "highlight.standalone.create",
            text: "Standalone passage resolved to inbox",
            provenance: "unverified",
            projectId,
            fallbackToInbox: true,
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:01:01.000Z",
            pendingHighlightId: opInboxFallbackId,
          },
        );

        const PushBodySchema = z.object({
          ops: z.array(
            z.object({
              clientOpId: z.string(),
              kind: z.string(),
            }),
          ),
        });
        const flushRes = await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: "2026-12-18T12:02:00.000Z",
          fetchFn: async (_url, init) => {
            const parsed = PushBodySchema.parse(
              JSON.parse(String(init?.body ?? "{}")),
            );
            return new Response(
              JSON.stringify({
                results: parsed.ops.map((op) => {
                  if (op.clientOpId === opKeepProjectId) {
                    return {
                      clientOpId: op.clientOpId,
                      kind: op.kind,
                      status: "applied",
                      replayed: false,
                      entityId: serverHlAttachedId,
                      serverRecord: {
                        id: serverHlAttachedId,
                        documentId: null,
                        text: "Standalone passage attached to project",
                        provenance: "unverified",
                        syncSeq: 21,
                        syncXid: 121,
                        updatedAt: "2026-12-18T12:02:00.000Z",
                      },
                    };
                  }
                  return {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "applied",
                    replayed: false,
                    resolvedToInbox: true,
                    entityId: serverHlInboxId,
                    serverRecord: {
                      id: serverHlInboxId,
                      documentId: null,
                      text: "Standalone passage resolved to inbox",
                      provenance: "unverified",
                      syncSeq: 22,
                      syncXid: 122,
                      updatedAt: "2026-12-18T12:02:01.000Z",
                    },
                  };
                }),
              }),
              { status: 200 },
            );
          },
        });
        expect(flushRes.flushedCount).toBe(2);
      } finally {
        store1.close();
      }

      // Restart before delta pull arrives
      const store2 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        expect(
          store2.listProjectItems(projectId).map((item) => item.highlight_id),
        ).toEqual([serverHlAttachedId]);

        // Delta pull delivers canonical membership cleanly without duplicates
        store2.applyDelta({
          cursorSeq: 23,
          cursorXid: 123,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [
            {
              id: "99999999-9999-4999-8999-999999999986",
              spaceId: SPACE_ID,
              projectId,
              documentId: null,
              highlightId: serverHlAttachedId,
              noteId: null,
              syncSeq: 23,
              syncXid: 123,
              updatedAt: "2026-12-18T12:02:00.000Z",
              deletedAt: null,
            },
          ],
        });
        expect(
          store2.listProjectItems(projectId).map((item) => item.highlight_id),
        ).toEqual([serverHlAttachedId]);
      } finally {
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("retains re-attached standalone Highlight Project membership after deduplicated save following a pulled removal tombstone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r2-f2-"));
    const dbPath = join(dir, "space.sqlite");
    const projectId = "55555555-5555-4555-8555-555555555592";
    const hlId = "77777777-7777-4777-8777-777777777792";
    const opReattachId = "88888888-8888-4888-8888-888888888892";
    const opReplayedOldId = "88888888-8888-4888-8888-888888888893";
    const otherProjectId = "55555555-5555-4555-8555-555555555593";
    try {
      const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store1.initSchema();
        store1.setActiveSpaceId(SPACE_ID);
        store1.applyDelta({
          cursorSeq: 30,
          cursorXid: 130,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [
            {
              id: hlId,
              spaceId: SPACE_ID,
              documentId: null,
              text: "Previously saved standalone passage",
              note: null,
              color: "amber",
              locationStart: null,
              provenance: "unverified",
              attributedTo: null,
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              contentHash: "hash-r2-f2",
              syncSeq: 25,
              syncXid: 125,
              updatedAt: "2026-12-18T10:00:00.000Z",
              deletedAt: null,
            },
          ],
          recallCards: [],
          notes: [],
          projects: [
            {
              id: projectId,
              spaceId: SPACE_ID,
              name: "Reattach Project",
              descriptionMarkdown: "",
              status: "active",
              learningPaused: false,
              syncSeq: 25,
              syncXid: 125,
              updatedAt: "2026-12-18T10:00:00.000Z",
              deletedAt: null,
            },
            {
              id: otherProjectId,
              spaceId: SPACE_ID,
              name: "Do Not Resurrect Project",
              descriptionMarkdown: "",
              status: "active",
              learningPaused: false,
              syncSeq: 25,
              syncXid: 125,
              updatedAt: "2026-12-18T10:00:00.000Z",
              deletedAt: null,
            },
          ],
          projectItems: [
            {
              id: "99999999-9999-4999-8999-999999999992",
              spaceId: SPACE_ID,
              projectId,
              documentId: null,
              highlightId: hlId,
              noteId: null,
              syncSeq: 30,
              syncXid: 130,
              updatedAt: "2026-12-18T11:00:00.000Z",
              deletedAt: "2026-12-18T11:00:00.000Z",
            },
            {
              id: "99999999-9999-4999-8999-999999999993",
              spaceId: SPACE_ID,
              projectId: otherProjectId,
              documentId: null,
              highlightId: hlId,
              noteId: null,
              syncSeq: 30,
              syncXid: 130,
              updatedAt: "2026-12-18T11:00:00.000Z",
              deletedAt: "2026-12-18T11:00:00.000Z",
            },
          ],
        });

        store1.enqueueSyncOp(
          {
            clientOpId: opReattachId,
            kind: "highlight.standalone.create",
            text: "Previously saved standalone passage",
            provenance: "unverified",
            projectId,
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:00.000Z",
            pendingHighlightId: opReattachId,
          },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: opReplayedOldId,
            kind: "highlight.standalone.create",
            text: "Previously saved standalone passage",
            provenance: "unverified",
            projectId: otherProjectId,
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:01.000Z",
            pendingHighlightId: opReplayedOldId,
          },
        );

        const PushBodySchema = z.object({
          ops: z.array(z.object({ clientOpId: z.string(), kind: z.string() })),
        });
        const flushRes = await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: "2026-12-18T12:05:00.000Z",
          fetchFn: async (_url, init) => {
            const parsed = PushBodySchema.parse(
              JSON.parse(String(init?.body ?? "{}")),
            );
            return new Response(
              JSON.stringify({
                serverTime: "2026-12-18T12:05:00.000Z",
                results: parsed.ops.map((op) => ({
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  replayed: op.clientOpId === opReplayedOldId,
                  deduplicated: true,
                  resolvedToInbox: false,
                  entityId: hlId,
                  serverRecord: {
                    id: hlId,
                    documentId: null,
                    text: "Previously saved standalone passage",
                    provenance: "unverified",
                    syncSeq: 25,
                    syncXid: 125,
                    updatedAt: "2026-12-18T10:00:00.000Z",
                  },
                })),
              }),
              { status: 200 },
            );
          },
        });
        expect(flushRes.flushedCount).toBe(2);
      } finally {
        store1.close();
      }

      const store2 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        expect(
          store2.listProjectItems(projectId).map((item) => item.highlight_id),
        ).toEqual([hlId]);
        expect(store2.listProjectItems(otherProjectId)).toEqual([]);
      } finally {
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("persists created and acknowledged Highlight op revisions across SQLite restart and clears them on wipe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-hl-rev-"));
    const dbPath = join(dir, "space.sqlite");
    const createOpId = "99999999-9999-4999-8999-999999999101";
    const updateOpId = "99999999-9999-4999-8999-999999999102";
    const serverHlId = "99999999-9999-4999-8999-999999999103";

    try {
      const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store1.initSchema();
        store1.setActiveSpaceId(SPACE_ID);
        store1.enqueueSyncOp(
          {
            clientOpId: createOpId,
            kind: "highlight.standalone.create",
            text: "Persisted draft revision test",
            note: "Initial note",
            color: "amber",
            provenance: "unverified",
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:00.000Z",
            pendingHighlightId: createOpId,
          },
        );
        const PushBodySchema = z.object({
          ops: z.array(z.object({ clientOpId: z.string(), kind: z.string() })),
        });
        await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: "2026-12-18T12:01:00.000Z",
          fetchFn: async (_url, init) => {
            const parsed = PushBodySchema.parse(
              JSON.parse(String(init?.body ?? "{}")),
            );
            return new Response(
              JSON.stringify({
                results: parsed.ops.map((op) => ({
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  replayed: false,
                  entityId: serverHlId,
                  serverRecord: {
                    id: serverHlId,
                    documentId: null,
                    text: "Persisted draft revision test",
                    note: "Initial note",
                    color: "amber",
                    provenance: "unverified",
                    syncSeq: 30,
                    syncXid: 130,
                    updatedAt: "2026-12-18T12:01:00.000Z",
                  },
                })),
              }),
              { status: 200 },
            );
          },
        });
        store1.enqueueSyncOp(
          {
            clientOpId: updateOpId,
            kind: "highlight.standalone.update",
            id: serverHlId,
            note: "Updated note",
            baseSyncSeq: 30,
            baseUpdatedAt: "2026-12-18T12:01:00.000Z",
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:02:00.000Z",
          },
        );
        await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: "2026-12-18T12:02:30.000Z",
          fetchFn: async (_url, init) => {
            const parsed = PushBodySchema.parse(
              JSON.parse(String(init?.body ?? "{}")),
            );
            return new Response(
              JSON.stringify({
                results: parsed.ops.map((op) => ({
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  replayed: false,
                  entityId: serverHlId,
                  serverRecord: {
                    id: serverHlId,
                    documentId: null,
                    text: "Persisted draft revision test",
                    note: "Updated note",
                    color: "amber",
                    provenance: "unverified",
                    syncSeq: 31,
                    syncXid: 131,
                    updatedAt: "2026-12-18T12:02:30.000Z",
                  },
                })),
              }),
              { status: 200 },
            );
          },
        });
      } finally {
        store1.close();
      }

      const store2 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        expect(
          store2.resolveCreatedHighlightRevision(SPACE_ID, createOpId),
        ).toEqual({
          entityId: serverHlId,
          syncSeq: 30,
          updatedAt: "2026-12-18T12:01:00.000Z",
          note: "Initial note",
          color: "amber",
          hasAuthoritativeRevision: true,
          deduplicated: false,
        });
        expect(
          store2.resolveAcknowledgedHighlightOpRevision(SPACE_ID, updateOpId),
        ).toEqual({
          entityId: serverHlId,
          syncSeq: 31,
          updatedAt: "2026-12-18T12:02:30.000Z",
          note: "Updated note",
        });
        store2.wipe();
        expect(
          store2.resolveCreatedHighlightRevision(SPACE_ID, createOpId),
        ).toBeNull();
        expect(
          store2.resolveAcknowledgedHighlightOpRevision(SPACE_ID, updateOpId),
        ).toBeNull();
      } finally {
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails awaiting Highlight note updates as stale_base when first authoritative pull brings a different remote note while releasing unchanged and color-only edits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r4-f2-"));
    const dbPath = join(dir, "space.sqlite");
    const standaloneCreateOpId = "99999999-9999-4999-8999-999999999201";
    const standaloneServerId = "99999999-9999-4999-8999-999999999202";
    const standaloneUpdateOpId = "99999999-9999-4999-8999-999999999203";
    const standaloneColorOpId = "99999999-9999-4999-8999-999999999204";

    const docCreateOpId = "99999999-9999-4999-8999-999999999211";
    const docServerId = "99999999-9999-4999-8999-999999999212";
    const docUpdateOpId = "99999999-9999-4999-8999-999999999213";

    const okCreateOpId = "99999999-9999-4999-8999-999999999221";
    const okServerId = "99999999-9999-4999-8999-999999999222";
    const okUpdateOpId = "99999999-9999-4999-8999-999999999223";

    try {
      const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store1.initSchema();
        store1.setActiveSpaceId(SPACE_ID);

        store1.enqueueSyncOp(
          {
            clientOpId: standaloneCreateOpId,
            kind: "highlight.standalone.create",
            text: "Standalone revisionless replay quote",
            note: "Initial standalone note",
            color: "amber",
            provenance: "unverified",
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:00.000Z",
            pendingHighlightId: standaloneCreateOpId,
          },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: docCreateOpId,
            kind: "highlight.create",
            documentId: DOC_ID,
            text: "Document revisionless replay quote",
            note: "Initial doc note",
            color: "amber",
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:01.000Z",
            pendingHighlightId: docCreateOpId,
          },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: docUpdateOpId,
            kind: "highlight.update",
            id: docCreateOpId,
            baseSyncSeq: 0,
            note: "Local doc note before pull",
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:02.000Z",
            dependsOnOpId: docCreateOpId,
            pendingHighlightId: docCreateOpId,
          },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: okCreateOpId,
            kind: "highlight.standalone.create",
            text: "Unchanged remote note quote",
            note: "Same note",
            color: "amber",
            provenance: "unverified",
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:03.000Z",
            pendingHighlightId: okCreateOpId,
          },
        );

        const PushBodySchema = z.object({
          ops: z.array(z.object({ clientOpId: z.string(), kind: z.string() })),
        });
        await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: "2026-12-18T12:00:10.000Z",
          fetchFn: async (_url, init) => {
            const parsed = PushBodySchema.parse(
              JSON.parse(String(init?.body ?? "{}")),
            );
            return new Response(
              JSON.stringify({
                results: parsed.ops.map((op) => ({
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  replayed: true,
                  entityId:
                    op.clientOpId === standaloneCreateOpId
                      ? standaloneServerId
                      : op.clientOpId === docCreateOpId
                        ? docServerId
                        : okServerId,
                })),
              }),
              { status: 200 },
            );
          },
        });

        // Queue standalone note edit, standalone color-only edit, and unchanged-note edit BEFORE first delta pull
        store1.enqueueSyncOp(
          {
            clientOpId: standaloneUpdateOpId,
            kind: "highlight.standalone.update",
            id: standaloneServerId,
            note: "Local before first pull",
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:15.000Z",
            awaitingRevision: true,
            pendingHighlightId: standaloneServerId,
          },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: standaloneColorOpId,
            kind: "highlight.standalone.update",
            id: standaloneServerId,
            color: "green",
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:16.000Z",
            awaitingRevision: true,
            pendingHighlightId: standaloneServerId,
          },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: okUpdateOpId,
            kind: "highlight.standalone.update",
            id: okServerId,
            note: "Local safe edit",
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:17.000Z",
            awaitingRevision: true,
            pendingHighlightId: okServerId,
          },
        );
      } finally {
        store1.close();
      }

      const store2 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store2.applyDelta({
          cursorSeq: 90,
          cursorXid: 190,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [
            {
              id: standaloneServerId,
              spaceId: SPACE_ID,
              documentId: null,
              text: "Standalone revisionless replay quote",
              note: "Remote before first pull",
              color: "amber",
              locationStart: null,
              provenance: "unverified",
              attributedTo: null,
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              contentHash: "h-r4-f2-standalone",
              syncSeq: 88,
              syncXid: 188,
              updatedAt: "2026-12-18T12:00:20.000Z",
              deletedAt: null,
            },
            {
              id: docServerId,
              spaceId: SPACE_ID,
              documentId: DOC_ID,
              text: "Document revisionless replay quote",
              note: "Remote doc before first pull",
              color: "amber",
              locationStart: null,
              provenance: "document",
              attributedTo: null,
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              contentHash: "h-r4-f2-doc",
              syncSeq: 89,
              syncXid: 189,
              updatedAt: "2026-12-18T12:00:21.000Z",
              deletedAt: null,
            },
            {
              id: okServerId,
              spaceId: SPACE_ID,
              documentId: null,
              text: "Unchanged remote note quote",
              note: "Same note",
              color: "amber",
              locationStart: null,
              provenance: "unverified",
              attributedTo: null,
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              contentHash: "h-r4-f2-ok",
              syncSeq: 90,
              syncXid: 190,
              updatedAt: "2026-12-18T12:00:22.000Z",
              deletedAt: null,
            },
          ],
          projects: [],
          projectItems: [],
          notes: [],
          recallCards: [],
        });

        const failedStandalone = store2.getOutboxItem(standaloneUpdateOpId);
        expect(failedStandalone?.status).toBe("failed");
        expect(failedStandalone?.awaiting_revision).toBe(0);
        expect(failedStandalone?.error_reason).toContain("stale_base");
        expect(
          JSON.parse(failedStandalone?.payload_json ?? "{}"),
        ).toMatchObject({
          id: standaloneServerId,
          baseSyncSeq: 87,
        });

        const failedDoc = store2.getOutboxItem(docUpdateOpId);
        expect(failedDoc?.status).toBe("failed");
        expect(failedDoc?.awaiting_revision).toBe(0);
        expect(failedDoc?.error_reason).toContain("stale_base");
        expect(JSON.parse(failedDoc?.payload_json ?? "{}")).toMatchObject({
          id: docServerId,
          baseSyncSeq: 88,
        });

        const colorOp = store2.getOutboxItem(standaloneColorOpId);
        expect(colorOp?.status).toBe("queued");
        expect(colorOp?.awaiting_revision).toBe(0);
        expect(JSON.parse(colorOp?.payload_json ?? "{}")).toMatchObject({
          id: standaloneServerId,
          color: "green",
          baseSyncSeq: 88,
        });

        const okOp = store2.getOutboxItem(okUpdateOpId);
        expect(okOp?.status).toBe("queued");
        expect(okOp?.awaiting_revision).toBe(0);
        expect(JSON.parse(okOp?.payload_json ?? "{}")).toMatchObject({
          id: okServerId,
          note: "Local safe edit",
          baseSyncSeq: 90,
        });
      } finally {
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("treats remote Markdown indentation changes as stale_base conflicts on awaiting Standalone and Document Highlight updates", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r5-f1-"));
    const dbPath = join(dir, "space.sqlite");
    const standaloneCreateOpId = "99999999-9999-4999-8999-999999999401";
    const standaloneServerId = "99999999-9999-4999-8999-999999999402";
    const standaloneUpdateOpId = "99999999-9999-4999-8999-999999999403";
    const docCreateOpId = "99999999-9999-4999-8999-999999999411";
    const docServerId = "99999999-9999-4999-8999-999999999412";
    const docUpdateOpId = "99999999-9999-4999-8999-999999999413";

    try {
      const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store1.initSchema();
        store1.setActiveSpaceId(SPACE_ID);
        store1.enqueueSyncOp(
          {
            clientOpId: standaloneCreateOpId,
            kind: "highlight.standalone.create",
            text: "Standalone markdown indent quote",
            note: "Original note",
            color: "amber",
            provenance: "unverified",
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:00.000Z",
            pendingHighlightId: standaloneCreateOpId,
          },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: docCreateOpId,
            kind: "highlight.create",
            documentId: DOC_ID,
            text: "Document markdown indent quote",
            note: "Original note",
            color: "amber",
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:01.000Z",
            pendingHighlightId: docCreateOpId,
          },
        );

        const PushBodySchema = z.object({
          ops: z.array(z.object({ clientOpId: z.string(), kind: z.string() })),
        });
        await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: "2026-12-18T12:00:10.000Z",
          fetchFn: async (_url, init) => {
            const parsed = PushBodySchema.parse(
              JSON.parse(String(init?.body ?? "{}")),
            );
            return new Response(
              JSON.stringify({
                results: parsed.ops.map((op) => ({
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  replayed: true,
                  entityId:
                    op.clientOpId === standaloneCreateOpId
                      ? standaloneServerId
                      : docServerId,
                })),
              }),
              { status: 200 },
            );
          },
        });

        store1.enqueueSyncOp(
          {
            clientOpId: standaloneUpdateOpId,
            kind: "highlight.standalone.update",
            id: standaloneServerId,
            note: "Local before first pull",
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:15.000Z",
            awaitingRevision: true,
            pendingHighlightId: standaloneServerId,
          },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: docUpdateOpId,
            kind: "highlight.update",
            id: docServerId,
            baseSyncSeq: 0,
            note: "Local before first pull",
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:16.000Z",
            awaitingRevision: true,
            pendingHighlightId: docServerId,
          },
        );
      } finally {
        store1.close();
      }

      const store2 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store2.applyDelta({
          cursorSeq: 95,
          cursorXid: 195,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [
            {
              id: standaloneServerId,
              spaceId: SPACE_ID,
              documentId: null,
              text: "Standalone markdown indent quote",
              note: "    Original note",
              color: "amber",
              locationStart: null,
              provenance: "unverified",
              attributedTo: null,
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              contentHash: "h-r5-f1-standalone",
              syncSeq: 94,
              syncXid: 194,
              updatedAt: "2026-12-18T12:00:20.000Z",
              deletedAt: null,
            },
            {
              id: docServerId,
              spaceId: SPACE_ID,
              documentId: DOC_ID,
              text: "Document markdown indent quote",
              note: "    Original note",
              color: "amber",
              locationStart: null,
              provenance: "document",
              attributedTo: null,
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              contentHash: "h-r5-f1-doc",
              syncSeq: 95,
              syncXid: 195,
              updatedAt: "2026-12-18T12:00:21.000Z",
              deletedAt: null,
            },
          ],
          projects: [],
          projectItems: [],
          notes: [],
          recallCards: [],
        });

        const failedStandalone = store2.getOutboxItem(standaloneUpdateOpId);
        expect(failedStandalone?.status).toBe("failed");
        expect(failedStandalone?.error_reason).toContain("stale_base");
        expect(
          JSON.parse(failedStandalone?.payload_json ?? "{}"),
        ).toMatchObject({ id: standaloneServerId, baseSyncSeq: 93 });

        const failedDoc = store2.getOutboxItem(docUpdateOpId);
        expect(failedDoc?.status).toBe("failed");
        expect(failedDoc?.error_reason).toContain("stale_base");
        expect(JSON.parse(failedDoc?.payload_json ?? "{}")).toMatchObject({
          id: docServerId,
          baseSyncSeq: 94,
        });
      } finally {
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("persists replayed project.items.add and project.items.remove across restart before pull without overriding newer canonical deltas", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r4-f3-"));
    const dbPath = join(dir, "space.sqlite");
    const projAddId = "55555555-5555-4555-8555-555555555301";
    const projRemoveId = "55555555-5555-4555-8555-555555555302";
    const projStaleAddId = "55555555-5555-4555-8555-555555555303";
    const projStaleRemoveId = "55555555-5555-4555-8555-555555555304";
    const hlId = "77777777-7777-4777-8777-777777777301";
    const piRemoveId = "66666666-6666-4666-8666-666666666302";
    const piStaleTombstoneId = "66666666-6666-4666-8666-666666666303";
    const piStaleLiveId = "66666666-6666-4666-8666-666666666304";

    const opAddReplay = "99999999-9999-4999-8999-999999999301";
    const opRemoveReplay = "99999999-9999-4999-8999-999999999302";
    const opStaleAddReplay = "99999999-9999-4999-8999-999999999303";
    const opStaleRemoveReplay = "99999999-9999-4999-8999-999999999304";

    try {
      const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store1.initSchema();
        store1.setActiveSpaceId(SPACE_ID);
        store1.applyDelta({
          cursorSeq: 10,
          cursorXid: 110,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [
            {
              id: hlId,
              spaceId: SPACE_ID,
              documentId: null,
              text: "Synced highlight for project replay test",
              note: null,
              color: "amber",
              locationStart: null,
              provenance: "unverified",
              attributedTo: null,
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              contentHash: "h-r4-f3",
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
          ],
          projects: [
            {
              id: projAddId,
              spaceId: SPACE_ID,
              name: "Replay Add Project",
              descriptionMarkdown: "",
              status: "active",
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
            {
              id: projRemoveId,
              spaceId: SPACE_ID,
              name: "Replay Remove Project",
              descriptionMarkdown: "",
              status: "active",
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
            {
              id: projStaleAddId,
              spaceId: SPACE_ID,
              name: "Stale Add Replay Project",
              descriptionMarkdown: "",
              status: "active",
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
            {
              id: projStaleRemoveId,
              spaceId: SPACE_ID,
              name: "Stale Remove Replay Project",
              descriptionMarkdown: "",
              status: "active",
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
          ],
          projectItems: [
            {
              id: piRemoveId,
              spaceId: SPACE_ID,
              projectId: projRemoveId,
              documentId: null,
              highlightId: hlId,
              noteId: null,
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
          ],
          notes: [],
          recallCards: [],
        });

        // Queue all four ops at cursor (110, 10)
        store1.enqueueSyncOp(
          {
            clientOpId: opAddReplay,
            kind: "project.items.add",
            projectId: projAddId,
            items: [{ kind: "highlight", highlightId: hlId }],
          },
          { spaceId: SPACE_ID, createdAtIso: "2026-12-18T12:01:00.000Z" },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: opRemoveReplay,
            kind: "project.items.remove",
            projectId: projRemoveId,
            items: [{ kind: "highlight", highlightId: hlId }],
          },
          { spaceId: SPACE_ID, createdAtIso: "2026-12-18T12:01:01.000Z" },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: opStaleAddReplay,
            kind: "project.items.add",
            projectId: projStaleAddId,
            items: [{ kind: "highlight", highlightId: hlId }],
          },
          { spaceId: SPACE_ID, createdAtIso: "2026-12-18T12:01:02.000Z" },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: opStaleRemoveReplay,
            kind: "project.items.remove",
            projectId: projStaleRemoveId,
            items: [{ kind: "highlight", highlightId: hlId }],
          },
          { spaceId: SPACE_ID, createdAtIso: "2026-12-18T12:01:03.000Z" },
        );

        // First push commits on server at cursor (110, 10) before response drops
        store1.markOutboxDispatched([
          opAddReplay,
          opRemoveReplay,
          opStaleAddReplay,
          opStaleRemoveReplay,
        ]);

        // Before retries finish, newer canonical deltas arrive for the two stale-replay projects
        store1.applyDelta({
          cursorSeq: 12,
          cursorXid: 112,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [],
          projects: [],
          projectItems: [
            {
              id: piStaleTombstoneId,
              spaceId: SPACE_ID,
              projectId: projStaleAddId,
              documentId: null,
              highlightId: hlId,
              noteId: null,
              syncSeq: 11,
              syncXid: 111,
              updatedAt: "2026-12-18T12:02:00.000Z",
              deletedAt: "2026-12-18T12:02:00.000Z",
            },
            {
              id: piStaleLiveId,
              spaceId: SPACE_ID,
              projectId: projStaleRemoveId,
              documentId: null,
              highlightId: hlId,
              noteId: null,
              syncSeq: 12,
              syncXid: 112,
              updatedAt: "2026-12-18T12:02:05.000Z",
              deletedAt: null,
            },
          ],
          notes: [],
          recallCards: [],
        });

        const PushBodySchema = z.object({
          ops: z.array(z.object({ clientOpId: z.string(), kind: z.string() })),
        });
        const flushRes = await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: "2026-12-18T12:03:00.000Z",
          fetchFn: async (_url, init) => {
            const parsed = PushBodySchema.parse(
              JSON.parse(String(init?.body ?? "{}")),
            );
            return new Response(
              JSON.stringify({
                serverTime: "2026-12-18T12:03:00.000Z",
                results: parsed.ops.map((op) => ({
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  replayed: true,
                })),
              }),
              { status: 200 },
            );
          },
        });
        expect(flushRes.flushedCount).toBe(4);
      } finally {
        store1.close();
      }

      const store2 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        expect(
          store2.listProjectItems(projAddId).map((row) => row.highlight_id),
        ).toEqual([hlId]);
        expect(store2.listProjectItems(projRemoveId)).toEqual([]);
        expect(store2.listProjectItems(projStaleAddId)).toEqual([]);
        expect(
          store2
            .listProjectItems(projStaleRemoveId)
            .map((row) => row.highlight_id),
        ).toEqual([hlId]);
      } finally {
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("persists replayed project.items.add and project.items.remove when remote deltas arrive between enqueue and first dispatch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r5-f2-"));
    const dbPath = join(dir, "space.sqlite");
    const projAddId = "55555555-5555-4555-8555-555555555501";
    const projRemoveId = "55555555-5555-4555-8555-555555555502";
    const projCanonicalAddId = "55555555-5555-4555-8555-555555555503";
    const projCanonicalStaleAddId = "55555555-5555-4555-8555-555555555504";
    const hlId = "77777777-7777-4777-8777-777777777501";

    const opAddId = "99999999-9999-4999-8999-999999999501";
    const opRemoveId = "99999999-9999-4999-8999-999999999502";
    const opCanonicalAddId = "99999999-9999-4999-8999-999999999503";
    const opCanonicalStaleAddId = "99999999-9999-4999-8999-999999999504";

    try {
      const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store1.initSchema();
        store1.setActiveSpaceId(SPACE_ID);
        store1.applyDelta({
          cursorSeq: 10,
          cursorXid: 110,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [
            {
              id: hlId,
              spaceId: SPACE_ID,
              documentId: null,
              text: "Highlight for remote-before-commit replay check",
              note: null,
              color: "amber",
              locationStart: null,
              provenance: "unverified",
              attributedTo: null,
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              contentHash: "h-r5-f2",
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
          ],
          projects: [
            {
              id: projAddId,
              spaceId: SPACE_ID,
              name: "Remote Before Commit Add",
              descriptionMarkdown: "",
              status: "active",
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
            {
              id: projRemoveId,
              spaceId: SPACE_ID,
              name: "Remote Before Commit Remove",
              descriptionMarkdown: "",
              status: "active",
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
            {
              id: projCanonicalAddId,
              spaceId: SPACE_ID,
              name: "Canonical Replay Add",
              descriptionMarkdown: "",
              status: "active",
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
            {
              id: projCanonicalStaleAddId,
              spaceId: SPACE_ID,
              name: "Canonical Stale Replay Add",
              descriptionMarkdown: "",
              status: "active",
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
          ],
          projectItems: [
            {
              id: "66666666-6666-4666-8666-666666666501",
              spaceId: SPACE_ID,
              projectId: projRemoveId,
              documentId: null,
              highlightId: hlId,
              noteId: null,
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
          ],
          notes: [],
          recallCards: [],
        });

        // Step 1: Queue add and remove at cursor (110, 10)
        store1.enqueueSyncOp(
          {
            clientOpId: opAddId,
            kind: "project.items.add",
            projectId: projAddId,
            items: [{ kind: "highlight", highlightId: hlId }],
          },
          { spaceId: SPACE_ID, createdAtIso: "2026-12-18T12:01:00.000Z" },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: opRemoveId,
            kind: "project.items.remove",
            projectId: projRemoveId,
            items: [{ kind: "highlight", highlightId: hlId }],
          },
          { spaceId: SPACE_ID, createdAtIso: "2026-12-18T12:01:01.000Z" },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: opCanonicalAddId,
            kind: "project.items.add",
            projectId: projCanonicalAddId,
            items: [{ kind: "highlight", highlightId: hlId }],
          },
          { spaceId: SPACE_ID, createdAtIso: "2026-12-18T12:01:02.000Z" },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: opCanonicalStaleAddId,
            kind: "project.items.add",
            projectId: projCanonicalStaleAddId,
            items: [{ kind: "highlight", highlightId: hlId }],
          },
          { spaceId: SPACE_ID, createdAtIso: "2026-12-18T12:01:03.000Z" },
        );

        // Step 2: Client B changes both projects BEFORE client A's first dispatch, and client A pulls
        store1.applyDelta({
          cursorSeq: 12,
          cursorXid: 112,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [],
          projects: [],
          projectItems: [
            {
              id: "66666666-6666-4666-8666-666666666510",
              spaceId: SPACE_ID,
              projectId: projAddId,
              documentId: null,
              highlightId: hlId,
              noteId: null,
              syncSeq: 11,
              syncXid: 111,
              updatedAt: "2026-12-18T12:02:00.000Z",
              deletedAt: "2026-12-18T12:02:00.000Z",
            },
            {
              id: "66666666-6666-4666-8666-666666666511",
              spaceId: SPACE_ID,
              projectId: projRemoveId,
              documentId: null,
              highlightId: hlId,
              noteId: null,
              syncSeq: 12,
              syncXid: 112,
              updatedAt: "2026-12-18T12:02:05.000Z",
              deletedAt: null,
            },
            {
              id: "66666666-6666-4666-8666-666666666512",
              spaceId: SPACE_ID,
              projectId: projCanonicalAddId,
              documentId: null,
              highlightId: hlId,
              noteId: null,
              syncSeq: 12,
              syncXid: 112,
              updatedAt: "2026-12-18T12:02:06.000Z",
              deletedAt: "2026-12-18T12:02:06.000Z",
            },
            {
              id: "66666666-6666-4666-8666-666666666513",
              spaceId: SPACE_ID,
              projectId: projCanonicalStaleAddId,
              documentId: null,
              highlightId: hlId,
              noteId: null,
              syncSeq: 20,
              syncXid: 120,
              updatedAt: "2026-12-18T12:04:00.000Z",
              deletedAt: "2026-12-18T12:04:00.000Z",
            },
          ],
          notes: [],
          recallCards: [],
        });

        // Step 3: First push commits on server, then HTTP response drops
        await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: "2026-12-18T12:03:00.000Z",
          fetchFn: async () => {
            throw new Error("dropped response after commit");
          },
        });

        // Step 4: Retry returns replayed=true (without canonical rows for first two, with canonical rows for last two)
        const PushBodySchema = z.object({
          ops: z.array(z.object({ clientOpId: z.string(), kind: z.string() })),
        });
        const retryRes = await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: "2026-12-18T12:05:00.000Z",
          fetchFn: async (_url, init) => {
            const parsed = PushBodySchema.parse(
              JSON.parse(String(init?.body ?? "{}")),
            );
            return new Response(
              JSON.stringify({
                serverTime: "2026-12-18T12:05:00.000Z",
                results: parsed.ops.map((op) => {
                  if (op.clientOpId === opCanonicalAddId) {
                    return {
                      clientOpId: op.clientOpId,
                      kind: op.kind,
                      status: "applied",
                      replayed: true,
                      serverRecord: {
                        projectId: projCanonicalAddId,
                        addedCount: 1,
                        alreadyPresentCount: 0,
                        projectItems: [
                          {
                            id: "66666666-6666-4666-8666-666666666522",
                            spaceId: SPACE_ID,
                            projectId: projCanonicalAddId,
                            documentId: null,
                            highlightId: hlId,
                            noteId: null,
                            syncSeq: 15,
                            syncXid: 115,
                            updatedAt: "2026-12-18T12:03:00.000Z",
                            deletedAt: null,
                          },
                        ],
                      },
                    };
                  }
                  if (op.clientOpId === opCanonicalStaleAddId) {
                    return {
                      clientOpId: op.clientOpId,
                      kind: op.kind,
                      status: "applied",
                      replayed: true,
                      serverRecord: {
                        projectId: projCanonicalStaleAddId,
                        addedCount: 1,
                        alreadyPresentCount: 0,
                        projectItems: [
                          {
                            id: "66666666-6666-4666-8666-666666666523",
                            spaceId: SPACE_ID,
                            projectId: projCanonicalStaleAddId,
                            documentId: null,
                            highlightId: hlId,
                            noteId: null,
                            syncSeq: 15,
                            syncXid: 115,
                            updatedAt: "2026-12-18T12:03:00.000Z",
                            deletedAt: null,
                          },
                        ],
                      },
                    };
                  }
                  return {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "applied",
                    replayed: true,
                  };
                }),
              }),
              { status: 200 },
            );
          },
        });
        expect(retryRes.flushedCount).toBe(4);
      } finally {
        store1.close();
      }

      const store2 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        expect(
          store2.listProjectItems(projAddId).map((row) => row.highlight_id),
        ).toEqual([hlId]);
        expect(store2.listProjectItems(projRemoveId)).toEqual([]);
        expect(
          store2
            .listProjectItems(projCanonicalAddId)
            .map((row) => row.highlight_id),
        ).toEqual([hlId]);
        expect(store2.listProjectItems(projCanonicalStaleAddId)).toEqual([]);
      } finally {
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reconciles provisional memberships causally across remove acks, replays, and applyDelta when the device clock is ahead of the server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-skewed-provisional-"));
    const dbPath = join(dir, "space.sqlite");
    const projectDirectRemove = "55555555-5555-4555-8555-555555555611";
    const projectReplayedRemove = "55555555-5555-4555-8555-555555555612";
    const projectRemotePull = "55555555-5555-4555-8555-555555555613";
    const projectRemoteRevisionless = "55555555-5555-4555-8555-555555555614";
    const projectCanonicalCreate = "55555555-5555-4555-8555-555555555615";
    const projectNewerLocalAdd = "55555555-5555-4555-8555-555555555616";
    const hlDirect = "22222222-2222-4222-8222-222222222611";
    const hlReplayed = "22222222-2222-4222-8222-222222222612";
    const hlRemote = "22222222-2222-4222-8222-222222222613";
    const hlRemoteRevless = "22222222-2222-4222-8222-222222222614";
    const hlCanonical = "22222222-2222-4222-8222-222222222615";
    const hlNewerLocal = "22222222-2222-4222-8222-222222222616";
    const deviceSkewedIso = "2026-12-18T12:20:00.000Z";
    const serverCreateIso = "2026-12-18T12:00:00.000Z";
    const serverRemoveIso = "2026-12-18T12:00:30.000Z";

    try {
      const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store1.initSchema();
        store1.setActiveSpaceId(SPACE_ID);
        store1.applyDelta({
          cursorXid: 100,
          cursorSeq: 10,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [
            projectDirectRemove,
            projectReplayedRemove,
            projectRemotePull,
            projectRemoteRevisionless,
            projectCanonicalCreate,
            projectNewerLocalAdd,
          ].map((id, index) => ({
            id,
            spaceId: SPACE_ID,
            name: `Skewed Project ${index}`,
            descriptionMarkdown: "",
            status: "active",
            learningPaused: false,
            syncSeq: index + 1,
            syncXid: 100,
            updatedAt: "2026-12-18T11:55:00.000Z",
            deletedAt: null,
          })),
          projectItems: [],
          captureEvents: [],
          learningEnrolments: [],
        });

        const createSpecs = [
          {
            opId: "op-skew-create-direct",
            projectId: projectDirectRemove,
            highlightId: hlDirect,
            syncXid: 110,
            syncSeq: 20,
            withCanonicalProjectItem: false,
          },
          {
            opId: "op-skew-create-replayed",
            projectId: projectReplayedRemove,
            highlightId: hlReplayed,
            syncXid: 111,
            syncSeq: 21,
            withCanonicalProjectItem: false,
          },
          {
            opId: "op-skew-create-remote",
            projectId: projectRemotePull,
            highlightId: hlRemote,
            syncXid: 112,
            syncSeq: 22,
            withCanonicalProjectItem: false,
          },
          {
            opId: "op-skew-create-revless",
            projectId: projectRemoteRevisionless,
            highlightId: hlRemoteRevless,
            syncXid: null,
            syncSeq: null,
            withCanonicalProjectItem: false,
          },
          {
            opId: "op-skew-create-canonical",
            projectId: projectCanonicalCreate,
            highlightId: hlCanonical,
            syncXid: 114,
            syncSeq: 24,
            withCanonicalProjectItem: true,
          },
          {
            opId: "op-skew-create-newer-local",
            projectId: projectNewerLocalAdd,
            highlightId: hlNewerLocal,
            syncXid: 115,
            syncSeq: 25,
            withCanonicalProjectItem: false,
          },
        ] as const;

        for (const spec of createSpecs) {
          store1.enqueueSyncOp(
            {
              clientOpId: spec.opId,
              kind: "highlight.standalone.create",
              text: `Standalone ${spec.opId}`,
              provenance: "unverified",
              projectId: spec.projectId,
            },
            { spaceId: SPACE_ID, createdAtIso: deviceSkewedIso },
          );
        }

        const createFlush = await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: deviceSkewedIso,
          fetchFn: async () =>
            new Response(
              JSON.stringify({
                results: createSpecs.map((spec) => ({
                  clientOpId: spec.opId,
                  kind: "highlight.standalone.create",
                  status: "applied",
                  replayed: false,
                  entityId: spec.highlightId,
                  deduplicated: false,
                  resolvedToInbox: false,
                  serverRecord: {
                    id: spec.highlightId,
                    text: `Standalone ${spec.opId}`,
                    note: null,
                    color: null,
                    provenance: "unverified",
                    ...(spec.syncXid !== null && spec.syncSeq !== null
                      ? {
                          syncXid: spec.syncXid,
                          syncSeq: spec.syncSeq,
                          updatedAt: serverCreateIso,
                        }
                      : {}),
                    ...(spec.withCanonicalProjectItem
                      ? {
                          projectItems: [
                            {
                              id: "66666666-6666-4666-8666-666666666615",
                              spaceId: SPACE_ID,
                              projectId: spec.projectId,
                              documentId: null,
                              highlightId: spec.highlightId,
                              noteId: null,
                              syncSeq: 25,
                              syncXid: 114,
                              updatedAt: serverCreateIso,
                              deletedAt: null,
                            },
                          ],
                        }
                      : {}),
                  },
                })),
              }),
              { status: 200 },
            ),
        });
        expect(createFlush.flushedCount).toBe(createSpecs.length);
        expect(
          store1.listProjectItems(projectCanonicalCreate).map((row) => row.id),
        ).toEqual(["66666666-6666-4666-8666-666666666615"]);

        store1.enqueueSyncOp(
          {
            clientOpId: "op-skew-remove-direct",
            kind: "project.items.remove",
            projectId: projectDirectRemove,
            items: [{ kind: "highlight", highlightId: hlDirect }],
          },
          { spaceId: SPACE_ID, createdAtIso: deviceSkewedIso },
        );
        const directRemoveFlush = await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: deviceSkewedIso,
          fetchFn: async () =>
            new Response(
              JSON.stringify({
                serverTime: serverRemoveIso,
                results: [
                  {
                    clientOpId: "op-skew-remove-direct",
                    kind: "project.items.remove",
                    status: "applied",
                    replayed: false,
                    serverRecord: {
                      projectId: projectDirectRemove,
                      removedCount: 1,
                      projectItems: [
                        {
                          id: "66666666-6666-4666-8666-666666666611",
                          spaceId: SPACE_ID,
                          projectId: projectDirectRemove,
                          documentId: null,
                          highlightId: hlDirect,
                          noteId: null,
                          syncSeq: 30,
                          syncXid: 120,
                          updatedAt: serverRemoveIso,
                          deletedAt: serverRemoveIso,
                        },
                      ],
                    },
                  },
                ],
              }),
              { status: 200 },
            ),
        });
        expect(directRemoveFlush.flushedCount).toBe(1);
        expect(store1.listProjectItems(projectDirectRemove)).toEqual([]);

        store1.enqueueSyncOp(
          {
            clientOpId: "op-skew-remove-replayed",
            kind: "project.items.remove",
            projectId: projectReplayedRemove,
            items: [{ kind: "highlight", highlightId: hlReplayed }],
          },
          { spaceId: SPACE_ID, createdAtIso: deviceSkewedIso },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: "op-skew-remove-newer-local",
            kind: "project.items.remove",
            projectId: projectNewerLocalAdd,
            items: [{ kind: "highlight", highlightId: hlNewerLocal }],
          },
          { spaceId: SPACE_ID, createdAtIso: deviceSkewedIso },
        );
        await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: deviceSkewedIso,
          fetchFn: async () => {
            throw new Error("dropped remove push response");
          },
        });

        store1.enqueueSyncOp(
          {
            clientOpId: "op-skew-readd-newer-local",
            kind: "highlight.standalone.create",
            text: "Standalone op-skew-create-newer-local",
            provenance: "unverified",
            projectId: projectNewerLocalAdd,
          },
          { spaceId: SPACE_ID, createdAtIso: "2026-12-18T12:20:00.500Z" },
        );
        const PushBodySchema = z.object({
          ops: z.array(z.object({ clientOpId: z.string(), kind: z.string() })),
        });
        const readdFlush = await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: "2026-12-18T12:20:00.500Z",
          fetchFn: async (_url, init) => {
            const parsed = PushBodySchema.parse(
              JSON.parse(String(init?.body ?? "{}")),
            );
            expect(parsed.ops.map((op) => op.clientOpId)).toEqual([
              "op-skew-readd-newer-local",
            ]);
            return new Response(
              JSON.stringify({
                serverTime: serverRemoveIso,
                results: [
                  {
                    clientOpId: "op-skew-readd-newer-local",
                    kind: "highlight.standalone.create",
                    status: "applied",
                    replayed: false,
                    entityId: hlNewerLocal,
                    deduplicated: true,
                    resolvedToInbox: false,
                    serverRecord: {
                      id: hlNewerLocal,
                      text: "Standalone op-skew-create-newer-local",
                      note: null,
                      color: null,
                      provenance: "unverified",
                      syncXid: 115,
                      syncSeq: 25,
                      updatedAt: serverCreateIso,
                    },
                  },
                ],
              }),
              { status: 200 },
            );
          },
        });
        expect(readdFlush.flushedCount).toBe(1);

        const replayedRemoveFlush = await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: "2026-12-18T12:20:05.000Z",
          fetchFn: async (_url, init) => {
            const parsed = PushBodySchema.parse(
              JSON.parse(String(init?.body ?? "{}")),
            );
            return new Response(
              JSON.stringify({
                serverTime: serverRemoveIso,
                results: parsed.ops.map((op) => {
                  if (op.clientOpId === "op-skew-remove-replayed") {
                    return {
                      clientOpId: op.clientOpId,
                      kind: op.kind,
                      status: "applied",
                      replayed: true,
                      serverRecord: {
                        projectId: projectReplayedRemove,
                        removedCount: 1,
                        projectItems: [
                          {
                            id: "66666666-6666-4666-8666-666666666612",
                            spaceId: SPACE_ID,
                            projectId: projectReplayedRemove,
                            documentId: null,
                            highlightId: hlReplayed,
                            noteId: null,
                            syncSeq: 31,
                            syncXid: 121,
                            updatedAt: serverRemoveIso,
                            deletedAt: serverRemoveIso,
                          },
                        ],
                      },
                    };
                  }
                  return {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "applied",
                    replayed: true,
                    serverRecord: {
                      projectId: projectNewerLocalAdd,
                      removedCount: 1,
                      projectItems: [
                        {
                          id: "66666666-6666-4666-8666-666666666616",
                          spaceId: SPACE_ID,
                          projectId: projectNewerLocalAdd,
                          documentId: null,
                          highlightId: hlNewerLocal,
                          noteId: null,
                          syncSeq: 32,
                          syncXid: 122,
                          updatedAt: serverRemoveIso,
                          deletedAt: serverRemoveIso,
                        },
                      ],
                    },
                  };
                }),
              }),
              { status: 200 },
            );
          },
        });
        expect(replayedRemoveFlush.flushedCount).toBe(2);
        expect(store1.listProjectItems(projectReplayedRemove)).toEqual([]);
        expect(
          store1
            .listProjectItems(projectNewerLocalAdd)
            .map((row) => row.highlight_id),
        ).toEqual([hlNewerLocal]);

        store1.applyDelta({
          cursorXid: 125,
          cursorSeq: 40,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [
            {
              id: "66666666-6666-4666-8666-666666666613",
              spaceId: SPACE_ID,
              projectId: projectRemotePull,
              documentId: null,
              highlightId: hlRemote,
              noteId: null,
              syncSeq: 33,
              syncXid: 123,
              updatedAt: serverRemoveIso,
              deletedAt: serverRemoveIso,
            },
            {
              id: "66666666-6666-4666-8666-666666666614",
              spaceId: SPACE_ID,
              projectId: projectRemoteRevisionless,
              documentId: null,
              highlightId: hlRemoteRevless,
              noteId: null,
              syncSeq: 34,
              syncXid: 124,
              updatedAt: serverRemoveIso,
              deletedAt: serverRemoveIso,
            },
            {
              id: "66666666-6666-4666-8666-666666666615",
              spaceId: SPACE_ID,
              projectId: projectCanonicalCreate,
              documentId: null,
              highlightId: hlCanonical,
              noteId: null,
              syncSeq: 35,
              syncXid: 125,
              updatedAt: serverRemoveIso,
              deletedAt: serverRemoveIso,
            },
          ],
          captureEvents: [],
          learningEnrolments: [],
        });
      } finally {
        store1.close();
      }

      const store2 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        expect(store2.listProjectItems(projectDirectRemove)).toEqual([]);
        expect(store2.listProjectItems(projectReplayedRemove)).toEqual([]);
        expect(store2.listProjectItems(projectRemotePull)).toEqual([]);
        expect(store2.listProjectItems(projectRemoteRevisionless)).toEqual([]);
        expect(store2.listProjectItems(projectCanonicalCreate)).toEqual([]);
        expect(
          store2
            .listProjectItems(projectNewerLocalAdd)
            .map((row) => row.highlight_id),
        ).toEqual([hlNewerLocal]);
      } finally {
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves existing server notes when rebasing dependent edits after deduplicated Highlight creation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-dedup-note-conflict-"));
    const dbPath = join(dir, "space.sqlite");
    const serverAuthId = "77777777-7777-4777-8777-777777777711";
    const serverRevlessId = "77777777-7777-4777-8777-777777777712";
    const serverSameNoteId = "77777777-7777-4777-8777-777777777713";
    const serverColorOnlyId = "77777777-7777-4777-8777-777777777714";

    try {
      const store = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store.initSchema();
        store.setActiveSpaceId(SPACE_ID);

        store.enqueueSyncOp(
          {
            clientOpId: "op-dedup-create-auth",
            kind: "highlight.create",
            documentId: DOC_ID,
            text: "Shared passage auth",
            note: "draft initial note",
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:00.000Z",
            pendingHighlightId: "draft-dedup-auth",
          },
        );
        store.enqueueSyncOp(
          {
            clientOpId: "op-dedup-edit-auth",
            kind: "highlight.update",
            id: "draft-dedup-auth",
            note: "offline edit on draft",
            baseSyncSeq: 0,
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:01.000Z",
            dependsOnOpId: "op-dedup-create-auth",
            pendingHighlightId: "draft-dedup-auth",
          },
        );

        store.enqueueSyncOp(
          {
            clientOpId: "op-dedup-create-revless",
            kind: "highlight.create",
            documentId: DOC_ID,
            text: "Shared passage revless",
            note: null,
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:02.000Z",
            pendingHighlightId: "draft-dedup-revless",
          },
        );
        store.enqueueSyncOp(
          {
            clientOpId: "op-dedup-edit-revless",
            kind: "highlight.update",
            id: "draft-dedup-revless",
            note: "offline edit on revless draft",
            baseSyncSeq: 0,
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:03.000Z",
            dependsOnOpId: "op-dedup-create-revless",
            pendingHighlightId: "draft-dedup-revless",
          },
        );

        store.enqueueSyncOp(
          {
            clientOpId: "op-dedup-create-same-note",
            kind: "highlight.create",
            documentId: DOC_ID,
            text: "Shared passage same note",
            note: "    matching code block",
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:04.000Z",
            pendingHighlightId: "draft-dedup-same-note",
          },
        );
        store.enqueueSyncOp(
          {
            clientOpId: "op-dedup-edit-same-note",
            kind: "highlight.update",
            id: "draft-dedup-same-note",
            note: "updated from matching note",
            baseSyncSeq: 0,
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:05.000Z",
            dependsOnOpId: "op-dedup-create-same-note",
            pendingHighlightId: "draft-dedup-same-note",
          },
        );

        store.enqueueSyncOp(
          {
            clientOpId: "op-dedup-create-color-only",
            kind: "highlight.create",
            documentId: DOC_ID,
            text: "Shared passage color only",
            note: null,
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:06.000Z",
            pendingHighlightId: "draft-dedup-color-only",
          },
        );
        store.enqueueSyncOp(
          {
            clientOpId: "op-dedup-edit-color-only",
            kind: "highlight.update",
            id: "draft-dedup-color-only",
            color: "blue",
            baseSyncSeq: 0,
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:00:07.000Z",
            dependsOnOpId: "op-dedup-create-color-only",
            pendingHighlightId: "draft-dedup-color-only",
          },
        );

        const dispatchedUpdates: {
          readonly clientOpId: string;
          readonly id: string;
          readonly baseSyncSeq: number | undefined;
        }[] = [];

        const PushOpSchema = z.object({
          clientOpId: z.string(),
          kind: z.string(),
          id: z.string().optional(),
          baseSyncSeq: z.number().optional(),
        });
        const PushBodySchema = z.object({ ops: z.array(PushOpSchema) });

        await flushOutbox({
          store,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: "2026-12-18T12:01:00.000Z",
          fetchFn: async (_url, init) => {
            const parsed = PushBodySchema.parse(
              JSON.parse(String(init?.body ?? "{}")),
            );
            return new Response(
              JSON.stringify({
                serverTime: "2026-12-18T12:01:00.000Z",
                results: parsed.ops.map((op) => {
                  if (op.kind === "highlight.update") {
                    dispatchedUpdates.push({
                      clientOpId: op.clientOpId,
                      id: op.id ?? "",
                      baseSyncSeq: op.baseSyncSeq,
                    });
                    return {
                      clientOpId: op.clientOpId,
                      kind: op.kind,
                      status: "applied",
                      replayed: false,
                      entityId: op.id,
                      serverRecord: {
                        id: op.id,
                        syncSeq: 60,
                        syncXid: 160,
                        updatedAt: "2026-12-18T12:01:00.000Z",
                      },
                    };
                  }
                  if (op.clientOpId === "op-dedup-create-auth") {
                    return {
                      clientOpId: op.clientOpId,
                      kind: op.kind,
                      status: "applied",
                      replayed: false,
                      deduplicated: true,
                      entityId: serverAuthId,
                      serverRecord: {
                        id: serverAuthId,
                        documentId: DOC_ID,
                        text: "Shared passage auth",
                        note: "existing server note",
                        color: "amber",
                        syncSeq: 50,
                        syncXid: 150,
                        updatedAt: "2026-12-18T12:00:30.000Z",
                      },
                    };
                  }
                  if (op.clientOpId === "op-dedup-create-revless") {
                    return {
                      clientOpId: op.clientOpId,
                      kind: op.kind,
                      status: "applied",
                      replayed: true,
                      deduplicated: true,
                      entityId: serverRevlessId,
                      serverRecord: {
                        id: serverRevlessId,
                        documentId: DOC_ID,
                        text: "Shared passage revless",
                        note: "existing revless server note",
                        color: "amber",
                      },
                    };
                  }
                  if (op.clientOpId === "op-dedup-create-same-note") {
                    return {
                      clientOpId: op.clientOpId,
                      kind: op.kind,
                      status: "applied",
                      replayed: false,
                      deduplicated: true,
                      entityId: serverSameNoteId,
                      serverRecord: {
                        id: serverSameNoteId,
                        documentId: DOC_ID,
                        text: "Shared passage same note",
                        note: "    matching code block",
                        color: "amber",
                        syncSeq: 52,
                        syncXid: 152,
                        updatedAt: "2026-12-18T12:00:30.000Z",
                      },
                    };
                  }
                  return {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "applied",
                    replayed: false,
                    deduplicated: true,
                    entityId: serverColorOnlyId,
                    serverRecord: {
                      id: serverColorOnlyId,
                      documentId: DOC_ID,
                      text: "Shared passage color only",
                      note: "untouched server note",
                      color: "amber",
                      syncSeq: 53,
                      syncXid: 153,
                      updatedAt: "2026-12-18T12:00:30.000Z",
                    },
                  };
                }),
              }),
              { status: 200 },
            );
          },
        });

        await flushOutbox({
          store,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: "2026-12-18T12:01:05.000Z",
          fetchFn: async (_url, init) => {
            const parsed = PushBodySchema.parse(
              JSON.parse(String(init?.body ?? "{}")),
            );
            return new Response(
              JSON.stringify({
                serverTime: "2026-12-18T12:01:05.000Z",
                results: parsed.ops.map((op) => {
                  dispatchedUpdates.push({
                    clientOpId: op.clientOpId,
                    id: op.id ?? "",
                    baseSyncSeq: op.baseSyncSeq,
                  });
                  return {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "applied",
                    replayed: false,
                    entityId: op.id,
                    serverRecord: {
                      id: op.id,
                      syncSeq: 61,
                      syncXid: 161,
                      updatedAt: "2026-12-18T12:01:05.000Z",
                    },
                  };
                }),
              }),
              { status: 200 },
            );
          },
        });

        expect(
          dispatchedUpdates.map((entry) => entry.clientOpId).sort(),
        ).toEqual(["op-dedup-edit-color-only", "op-dedup-edit-same-note"]);
        const failedAuth = store.getOutboxItem("op-dedup-edit-auth");
        expect(failedAuth?.status).toBe("failed");
        expect(failedAuth?.error_reason).toContain("stale_base");
        const failedAuthPayload = z
          .object({
            id: z.string(),
            baseSyncSeq: z.number(),
            baseUpdatedAt: z.string(),
          })
          .parse(JSON.parse(failedAuth?.payload_json ?? "{}"));
        expect(failedAuthPayload.id).toBe(serverAuthId);
        expect(failedAuthPayload.baseSyncSeq).toBe(49);
        expect(
          failedAuthPayload.baseUpdatedAt < "2026-12-18T12:00:30.000Z",
        ).toBe(true);

        store.enqueueSyncOp(
          {
            clientOpId: "op-dedup-late-edit-auth",
            kind: "highlight.update",
            id: "draft-dedup-auth",
            note: "late draft edit after dedup ack",
            baseSyncSeq: 0,
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T12:01:06.000Z",
            dependsOnOpId: "op-dedup-create-auth",
            pendingHighlightId: "draft-dedup-auth",
          },
        );
        const failedLate = store.getOutboxItem("op-dedup-late-edit-auth");
        expect(failedLate?.status).toBe("failed");
        expect(failedLate?.error_reason).toContain("stale_base");

        store.applyDelta({
          cursorXid: 155,
          cursorSeq: 55,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [
            {
              id: serverRevlessId,
              spaceId: SPACE_ID,
              documentId: DOC_ID,
              text: "Shared passage revless",
              note: "existing revless server note",
              color: "amber",
              locationStart: null,
              provenance: "document",
              attributedTo: null,
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              contentHash: "h-revless-dedup",
              syncSeq: 55,
              syncXid: 155,
              updatedAt: "2026-12-18T12:00:30.000Z",
              deletedAt: null,
            },
          ],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
          captureEvents: [],
          learningEnrolments: [],
        });
        const failedRevless = store.getOutboxItem("op-dedup-edit-revless");
        expect(failedRevless?.status).toBe("failed");
        expect(failedRevless?.error_reason).toContain("stale_base");
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("supersedes older live canonical Project Membership rows when a newer canonical row arrives for a different row ID", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-canonical-sibling-"));
    const dbPath = join(dir, "space.sqlite");
    const projAddId = "55555555-5555-4555-8555-555555555701";
    const projRemoveId = "55555555-5555-4555-8555-555555555702";
    const projPreserveId = "55555555-5555-4555-8555-555555555703";
    const hlId = "77777777-7777-4777-8777-777777777701";
    const oldAddRowId = "66666666-6666-4666-8666-666666666701";
    const newAddRowId = "66666666-6666-4666-8666-666666666702";
    const oldRemoveRowId = "66666666-6666-4666-8666-666666666703";
    const newRemoveRowId = "66666666-6666-4666-8666-666666666704";
    const staleRemoveRowId = "66666666-6666-4666-8666-666666666705";
    const newerLiveRowId = "66666666-6666-4666-8666-666666666706";

    try {
      const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store1.initSchema();
        store1.setActiveSpaceId(SPACE_ID);
        store1.applyDelta({
          cursorXid: 112,
          cursorSeq: 12,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [
            {
              id: hlId,
              spaceId: SPACE_ID,
              documentId: null,
              text: "Canonical sibling highlight",
              note: null,
              color: "amber",
              locationStart: null,
              provenance: "unverified",
              attributedTo: null,
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              contentHash: "h-canon-sibling",
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
          ],
          recallCards: [],
          notes: [],
          projects: [projAddId, projRemoveId, projPreserveId].map(
            (id, idx) => ({
              id,
              spaceId: SPACE_ID,
              name: `Sibling Project ${idx}`,
              descriptionMarkdown: "",
              status: "active",
              learningPaused: false,
              syncSeq: idx + 1,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            }),
          ),
          projectItems: [
            {
              id: oldAddRowId,
              spaceId: SPACE_ID,
              projectId: projAddId,
              documentId: null,
              highlightId: hlId,
              noteId: null,
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
            {
              id: oldRemoveRowId,
              spaceId: SPACE_ID,
              projectId: projRemoveId,
              documentId: null,
              highlightId: hlId,
              noteId: null,
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
            {
              id: newerLiveRowId,
              spaceId: SPACE_ID,
              projectId: projPreserveId,
              documentId: null,
              highlightId: hlId,
              noteId: null,
              syncSeq: 12,
              syncXid: 112,
              updatedAt: "2026-12-18T12:02:00.000Z",
              deletedAt: null,
            },
          ],
          captureEvents: [],
          learningEnrolments: [],
        });

        store1.enqueueSyncOp(
          {
            clientOpId: "op-canon-sibling-add",
            kind: "project.items.add",
            projectId: projAddId,
            items: [{ kind: "highlight", highlightId: hlId }],
          },
          { spaceId: SPACE_ID, createdAtIso: "2026-12-18T12:03:00.000Z" },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: "op-canon-sibling-remove",
            kind: "project.items.remove",
            projectId: projRemoveId,
            items: [{ kind: "highlight", highlightId: hlId }],
          },
          { spaceId: SPACE_ID, createdAtIso: "2026-12-18T12:03:01.000Z" },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: "op-canon-sibling-stale-remove",
            kind: "project.items.remove",
            projectId: projPreserveId,
            items: [{ kind: "highlight", highlightId: hlId }],
          },
          { spaceId: SPACE_ID, createdAtIso: "2026-12-18T12:01:00.000Z" },
        );

        await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: "2026-12-18T12:03:02.000Z",
          fetchFn: async () => {
            throw new Error("dropped push response");
          },
        });

        const PushBodySchema = z.object({
          ops: z.array(z.object({ clientOpId: z.string(), kind: z.string() })),
        });
        const replayRes = await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: "2026-12-18T12:03:10.000Z",
          fetchFn: async (_url, init) => {
            const parsed = PushBodySchema.parse(
              JSON.parse(String(init?.body ?? "{}")),
            );
            return new Response(
              JSON.stringify({
                serverTime: "2026-12-18T12:03:10.000Z",
                results: parsed.ops.map((op) => {
                  if (op.clientOpId === "op-canon-sibling-add") {
                    return {
                      clientOpId: op.clientOpId,
                      kind: op.kind,
                      status: "applied",
                      replayed: true,
                      serverRecord: {
                        projectId: projAddId,
                        addedCount: 1,
                        alreadyPresentCount: 0,
                        projectItems: [
                          {
                            id: newAddRowId,
                            spaceId: SPACE_ID,
                            projectId: projAddId,
                            documentId: null,
                            highlightId: hlId,
                            noteId: null,
                            syncSeq: 14,
                            syncXid: 114,
                            updatedAt: "2026-12-18T12:03:02.000Z",
                            deletedAt: null,
                          },
                        ],
                      },
                    };
                  }
                  if (op.clientOpId === "op-canon-sibling-remove") {
                    return {
                      clientOpId: op.clientOpId,
                      kind: op.kind,
                      status: "applied",
                      replayed: true,
                      serverRecord: {
                        projectId: projRemoveId,
                        removedCount: 1,
                        projectItems: [
                          {
                            id: newRemoveRowId,
                            spaceId: SPACE_ID,
                            projectId: projRemoveId,
                            documentId: null,
                            highlightId: hlId,
                            noteId: null,
                            syncSeq: 15,
                            syncXid: 115,
                            updatedAt: "2026-12-18T12:03:03.000Z",
                            deletedAt: "2026-12-18T12:03:03.000Z",
                          },
                        ],
                      },
                    };
                  }
                  return {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "applied",
                    replayed: true,
                    serverRecord: {
                      projectId: projPreserveId,
                      removedCount: 1,
                      projectItems: [
                        {
                          id: staleRemoveRowId,
                          spaceId: SPACE_ID,
                          projectId: projPreserveId,
                          documentId: null,
                          highlightId: hlId,
                          noteId: null,
                          syncSeq: 11,
                          syncXid: 111,
                          updatedAt: "2026-12-18T12:01:00.000Z",
                          deletedAt: "2026-12-18T12:01:00.000Z",
                        },
                      ],
                    },
                  };
                }),
              }),
              { status: 200 },
            );
          },
        });
        expect(replayRes.flushedCount).toBe(3);
      } finally {
        store1.close();
      }

      const store2 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        expect(store2.listProjectItems(projAddId).map((row) => row.id)).toEqual(
          [newAddRowId],
        );
        expect(store2.listProjectItems(projRemoveId)).toEqual([]);
        expect(
          store2.listProjectItems(projPreserveId).map((row) => row.id),
        ).toEqual([newerLiveRowId]);
      } finally {
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reconciles ambiguous legacy project.items replays via delta pull when another client changed membership while the push was in flight", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-legacy-inflight-replay-"));
    const dbPath = join(dir, "space.sqlite");
    const projAddAfterRemoteRemove = "55555555-5555-4555-8555-555555555801";
    const projRemoveAfterRemoteAdd = "55555555-5555-4555-8555-555555555802";
    const hlId = "77777777-7777-4777-8777-777777777801";
    const remoteRemovedRowId = "66666666-6666-4666-8666-666666666801";
    const localAddedRowId = "66666666-6666-4666-8666-666666666802";
    const remoteAddedRowId = "66666666-6666-4666-8666-666666666803";

    try {
      const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store1.initSchema();
        store1.setActiveSpaceId(SPACE_ID);
        store1.applyDelta({
          cursorXid: 110,
          cursorSeq: 10,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [
            {
              id: hlId,
              spaceId: SPACE_ID,
              documentId: null,
              text: "In-flight legacy replay highlight",
              note: null,
              color: "amber",
              locationStart: null,
              provenance: "unverified",
              attributedTo: null,
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              contentHash: "h-inflight-legacy",
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
          ],
          recallCards: [],
          notes: [],
          projects: [projAddAfterRemoteRemove, projRemoveAfterRemoteAdd].map(
            (id, idx) => ({
              id,
              spaceId: SPACE_ID,
              name: `Inflight Legacy Project ${idx}`,
              descriptionMarkdown: "",
              status: "active",
              learningPaused: false,
              syncSeq: idx + 1,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            }),
          ),
          projectItems: [
            {
              id: remoteRemovedRowId,
              spaceId: SPACE_ID,
              projectId: projAddAfterRemoteRemove,
              documentId: null,
              highlightId: hlId,
              noteId: null,
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
          ],
          captureEvents: [],
          learningEnrolments: [],
        });

        store1.enqueueSyncOp(
          {
            clientOpId: "op-inflight-legacy-add",
            kind: "project.items.add",
            projectId: projAddAfterRemoteRemove,
            items: [{ kind: "highlight", highlightId: hlId }],
          },
          { spaceId: SPACE_ID, createdAtIso: "2026-12-18T12:01:00.000Z" },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: "op-inflight-legacy-remove",
            kind: "project.items.remove",
            projectId: projRemoveAfterRemoteAdd,
            items: [{ kind: "highlight", highlightId: hlId }],
          },
          { spaceId: SPACE_ID, createdAtIso: "2026-12-18T12:01:01.000Z" },
        );

        await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: "2026-12-18T12:02:00.000Z",
          fetchFn: async () => {
            store1.applyDelta({
              cursorXid: 111,
              cursorSeq: 11,
              hasMore: false,
              documents: [],
              snapshots: [],
              highlights: [],
              recallCards: [],
              notes: [],
              projects: [],
              projectItems: [
                {
                  id: remoteRemovedRowId,
                  spaceId: SPACE_ID,
                  projectId: projAddAfterRemoteRemove,
                  documentId: null,
                  highlightId: hlId,
                  noteId: null,
                  syncSeq: 11,
                  syncXid: 111,
                  updatedAt: "2026-12-18T12:02:01.000Z",
                  deletedAt: "2026-12-18T12:02:01.000Z",
                },
                {
                  id: remoteAddedRowId,
                  spaceId: SPACE_ID,
                  projectId: projRemoveAfterRemoteAdd,
                  documentId: null,
                  highlightId: hlId,
                  noteId: null,
                  syncSeq: 11,
                  syncXid: 111,
                  updatedAt: "2026-12-18T12:02:01.000Z",
                  deletedAt: null,
                },
              ],
              captureEvents: [],
              learningEnrolments: [],
            });
            throw new Error("dropped response after commit");
          },
        });

        const PushBodySchema = z.object({
          ops: z.array(z.object({ clientOpId: z.string(), kind: z.string() })),
        });
        const retryRes = await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "jwt-1",
          nowIso: "2026-12-18T12:02:10.000Z",
          fetchFn: async (url, init) => {
            if (url.includes("/v1/sync/pull")) {
              return new Response(
                JSON.stringify({
                  cursorXid: 112,
                  cursorSeq: 12,
                  hasMore: false,
                  documents: [],
                  snapshots: [],
                  highlights: [],
                  recallCards: [],
                  notes: [],
                  projects: [],
                  projectItems: [
                    {
                      id: localAddedRowId,
                      spaceId: SPACE_ID,
                      projectId: projAddAfterRemoteRemove,
                      documentId: null,
                      highlightId: hlId,
                      noteId: null,
                      syncSeq: 12,
                      syncXid: 112,
                      updatedAt: "2026-12-18T12:02:02.000Z",
                      deletedAt: null,
                    },
                    {
                      id: remoteAddedRowId,
                      spaceId: SPACE_ID,
                      projectId: projRemoveAfterRemoteAdd,
                      documentId: null,
                      highlightId: hlId,
                      noteId: null,
                      syncSeq: 12,
                      syncXid: 112,
                      updatedAt: "2026-12-18T12:02:02.000Z",
                      deletedAt: "2026-12-18T12:02:02.000Z",
                    },
                  ],
                  captureEvents: [],
                  learningEnrolments: [],
                }),
                { status: 200 },
              );
            }
            const parsed = PushBodySchema.parse(
              JSON.parse(String(init?.body ?? "{}")),
            );
            return new Response(
              JSON.stringify({
                serverTime: "2026-12-18T12:02:10.000Z",
                results: parsed.ops.map((op) => ({
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  replayed: true,
                })),
              }),
              { status: 200 },
            );
          },
        });
        expect(retryRes.flushedCount).toBe(2);
      } finally {
        store1.close();
      }

      const store2 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        expect(
          store2
            .listProjectItems(projAddAfterRemoteRemove)
            .map((row) => row.id),
        ).toEqual([localAddedRowId]);
        expect(store2.listProjectItems(projRemoveAfterRemoteAdd)).toEqual([]);
      } finally {
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves live Project Membership across xid-inverted delta and ack sequences", async () => {
    const projId = "55555555-5555-4555-8555-555555555811";
    const projSameRowId = "55555555-5555-4555-8555-555555555812";
    const hlId = "77777777-7777-4777-8777-777777777811";
    const oldDeadRowId = "66666666-6666-4666-8666-666666666811";
    const liveReaddRowId = "66666666-6666-4666-8666-666666666812";
    const sameRowId = "66666666-6666-4666-8666-666666666813";

    const emptyDelta = {
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
    };
    const seedDelta = {
      ...emptyDelta,
      cursorXid: 1843400,
      cursorSeq: 3483990,
      highlights: [
        {
          id: hlId,
          spaceId: SPACE_ID,
          documentId: null,
          text: "Xid inversion highlight",
          note: null,
          color: "amber",
          locationStart: null,
          provenance: "unverified" as const,
          attributedTo: null,
          attributedWork: null,
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "h-xid-inv",
          syncSeq: 3483988,
          syncXid: 1843399,
          updatedAt: "2026-12-18T12:00:00.000Z",
          deletedAt: null,
        },
      ],
      projects: [projId, projSameRowId].map((id, idx) => ({
        id,
        spaceId: SPACE_ID,
        name: `Xid Project ${idx}`,
        descriptionMarkdown: "",
        status: "active" as const,
        learningPaused: false,
        syncSeq: 3483980 + idx,
        syncXid: 1843398,
        updatedAt: "2026-12-18T12:00:00.000Z",
        deletedAt: null,
      })),
      projectItems: [
        {
          id: oldDeadRowId,
          spaceId: SPACE_ID,
          projectId: projId,
          documentId: null,
          highlightId: hlId,
          noteId: null,
          syncSeq: 3483990,
          syncXid: 1843400,
          updatedAt: "2026-12-18T12:00:01.000Z",
          deletedAt: null,
        },
        {
          id: sameRowId,
          spaceId: SPACE_ID,
          projectId: projSameRowId,
          documentId: null,
          highlightId: hlId,
          noteId: null,
          syncSeq: 3483990,
          syncXid: 1843410,
          updatedAt: "2026-12-18T12:00:01.000Z",
          deletedAt: null,
        },
      ],
    };

    const liveReaddItem = {
      id: liveReaddRowId,
      spaceId: SPACE_ID,
      projectId: projId,
      documentId: null,
      highlightId: hlId,
      noteId: null,
      syncSeq: 3483993,
      syncXid: 1843405,
      updatedAt: "2026-12-18T12:00:03.000Z",
      deletedAt: null,
    };
    const oldDeadItem = {
      id: oldDeadRowId,
      spaceId: SPACE_ID,
      projectId: projId,
      documentId: null,
      highlightId: hlId,
      noteId: null,
      syncSeq: 3483992,
      syncXid: 1843410,
      updatedAt: "2026-12-18T12:00:02.000Z",
      deletedAt: "2026-12-18T12:00:02.000Z",
    };
    const sameRowDeadItem = {
      id: sameRowId,
      spaceId: SPACE_ID,
      projectId: projSameRowId,
      documentId: null,
      highlightId: hlId,
      noteId: null,
      syncSeq: 3483994,
      syncXid: 1843405,
      updatedAt: "2026-12-18T12:00:04.000Z",
      deletedAt: "2026-12-18T12:00:04.000Z",
    };
    const invertedDelta = {
      ...emptyDelta,
      cursorXid: 1843410,
      cursorSeq: 3483994,
      projectItems: [liveReaddItem, oldDeadItem, sameRowDeadItem],
    };

    const pullOnly = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    const ackThenPull = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    const ackThenReaddAck = createLocalSpaceStore(
      await openAutoSqlite(":memory:"),
    );
    try {
      for (const store of [pullOnly, ackThenPull, ackThenReaddAck]) {
        store.initSchema();
        store.setActiveSpaceId(SPACE_ID);
        store.applyDelta(seedDelta);
      }

      pullOnly.applyDelta(invertedDelta);

      ackThenPull.enqueueSyncOp(
        {
          clientOpId: "op-xid-inv-remove-1",
          kind: "project.items.remove",
          projectId: projId,
          items: [{ kind: "highlight", highlightId: hlId }],
        },
        { spaceId: SPACE_ID },
      );
      ackThenPull.acknowledgeProjectItemsOutboxItem({
        outboxId: "op-xid-inv-remove-1",
        spaceId: SPACE_ID,
        projectId: projId,
        mode: "remove",
        items: [{ kind: "highlight", highlightId: hlId }],
        acknowledgedAtIso: "2026-12-18T12:00:02.000Z",
        replayed: false,
        canonicalProjectItems: [oldDeadItem],
      });
      ackThenPull.applyDelta(invertedDelta);

      ackThenReaddAck.enqueueSyncOp(
        {
          clientOpId: "op-xid-inv-remove-2",
          kind: "project.items.remove",
          projectId: projId,
          items: [{ kind: "highlight", highlightId: hlId }],
        },
        { spaceId: SPACE_ID },
      );
      ackThenReaddAck.acknowledgeProjectItemsOutboxItem({
        outboxId: "op-xid-inv-remove-2",
        spaceId: SPACE_ID,
        projectId: projId,
        mode: "remove",
        items: [{ kind: "highlight", highlightId: hlId }],
        acknowledgedAtIso: "2026-12-18T12:00:02.000Z",
        replayed: false,
        canonicalProjectItems: [oldDeadItem],
      });
      ackThenReaddAck.enqueueSyncOp(
        {
          clientOpId: "op-xid-inv-readd-2",
          kind: "project.items.add",
          projectId: projId,
          items: [{ kind: "highlight", highlightId: hlId }],
        },
        { spaceId: SPACE_ID },
      );
      ackThenReaddAck.acknowledgeProjectItemsOutboxItem({
        outboxId: "op-xid-inv-readd-2",
        spaceId: SPACE_ID,
        projectId: projId,
        mode: "add",
        items: [{ kind: "highlight", highlightId: hlId }],
        acknowledgedAtIso: "2026-12-18T12:00:03.000Z",
        replayed: false,
        canonicalProjectItems: [liveReaddItem],
      });

      expect(pullOnly.listProjectItems(projId).map((row) => row.id)).toEqual([
        liveReaddRowId,
      ]);
      expect(pullOnly.listProjectItems(projSameRowId)).toEqual([]);
      expect(ackThenPull.listProjectItems(projId).map((row) => row.id)).toEqual(
        [liveReaddRowId],
      );
      expect(
        ackThenReaddAck.listProjectItems(projId).map((row) => row.id),
      ).toEqual([liveReaddRowId]);
    } finally {
      pullOnly.close();
      ackThenPull.close();
      ackThenReaddAck.close();
    }
  });

  test("reconciles legacy project.items.add replays without leaving ghost memberships under ahead device clocks", async () => {
    const projId = "55555555-5555-4555-8555-555555555821";
    const hlId = "77777777-7777-4777-8777-777777777821";
    const canonicalRowId = "66666666-6666-4666-8666-666666666821";
    const serverT0 = Date.parse("2026-12-18T12:00:00.000Z");
    const iso = (ms: number) => new Date(ms).toISOString();
    const emptyDelta = {
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
    };
    const PushBodySchema = z.object({
      ops: z.array(z.object({ clientOpId: z.string(), kind: z.string() })),
    });

    for (const skewMs of [0, 4_000, 30_000, -30_000]) {
      for (const cursorAdvancedBeforeCommit of [false, true]) {
        const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
        try {
          store.initSchema();
          store.setActiveSpaceId(SPACE_ID);
          store.applyDelta({
            ...emptyDelta,
            cursorXid: 110,
            cursorSeq: 10,
            highlights: [
              {
                id: hlId,
                spaceId: SPACE_ID,
                documentId: null,
                text: "Skewed legacy replay highlight",
                note: null,
                color: "amber",
                locationStart: null,
                provenance: "unverified",
                attributedTo: null,
                attributedWork: null,
                attributedUrl: null,
                attributedLocator: null,
                convertedFromDocumentId: null,
                anchor: null,
                contentHash: "h-skew-legacy",
                syncSeq: 3,
                syncXid: 103,
                updatedAt: iso(serverT0 - 3_600_000),
                deletedAt: null,
              },
            ],
            projects: [
              {
                id: projId,
                spaceId: SPACE_ID,
                name: "Skewed Legacy Project",
                descriptionMarkdown: "",
                status: "active",
                learningPaused: false,
                syncSeq: 2,
                syncXid: 102,
                updatedAt: iso(serverT0 - 3_600_000),
                deletedAt: null,
              },
            ],
          });

          const addSeq = cursorAdvancedBeforeCommit ? 12 : 11;
          const removeSeq = addSeq + 1;
          const removeAtMs = serverT0 + 3_000;
          const retryServerMs = serverT0 + 8_000;

          store.enqueueSyncOp(
            {
              clientOpId: "op-skew-legacy-add",
              kind: "project.items.add",
              projectId: projId,
              items: [{ kind: "highlight", highlightId: hlId }],
            },
            { spaceId: SPACE_ID, createdAtIso: iso(serverT0 + skewMs) },
          );

          await flushOutbox({
            store,
            spaceId: SPACE_ID,
            apiBaseUrl: "http://api.local",
            authToken: "jwt-1",
            nowIso: iso(serverT0 + skewMs),
            fetchFn: async () => {
              if (cursorAdvancedBeforeCommit) {
                store.applyDelta({
                  ...emptyDelta,
                  cursorXid: 111,
                  cursorSeq: 11,
                });
              }
              throw new Error("response dropped after commit");
            },
          });

          const fetchFn = async (url: string, init?: RequestInit) => {
            if (url.includes("/v1/sync/pull")) {
              return new Response(
                JSON.stringify({
                  ...emptyDelta,
                  cursorXid: 100 + removeSeq,
                  cursorSeq: removeSeq,
                  projectItems: [
                    {
                      id: canonicalRowId,
                      spaceId: SPACE_ID,
                      projectId: projId,
                      documentId: null,
                      highlightId: hlId,
                      noteId: null,
                      syncSeq: removeSeq,
                      syncXid: 100 + removeSeq,
                      updatedAt: iso(removeAtMs),
                      deletedAt: iso(removeAtMs),
                    },
                  ],
                }),
                { status: 200 },
              );
            }
            const body = PushBodySchema.parse(
              JSON.parse(String(init?.body ?? "{}")),
            );
            return new Response(
              JSON.stringify({
                serverTime: iso(retryServerMs),
                results: body.ops.map((op) => ({
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  replayed: true,
                  entityId: projId,
                  serverRecord: {
                    projectId: projId,
                    addedCount: 1,
                    alreadyPresentCount: 0,
                  },
                })),
              }),
              { status: 200 },
            );
          };

          const retry = await flushOutbox({
            store,
            spaceId: SPACE_ID,
            apiBaseUrl: "http://api.local",
            authToken: "jwt-1",
            nowIso: iso(retryServerMs + skewMs + 3_600_000),
            fetchFn,
          });
          expect(retry.flushedCount).toBe(1);
          await pullSpacePages({
            store,
            apiBaseUrl: "http://api.local",
            authToken: "jwt-1",
            fetchFn,
          });
          expect(store.listProjectItems(projId)).toEqual([]);
        } finally {
          store.close();
        }
      }
    }
  });
});
