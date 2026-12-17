import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openAutoSqlite } from "./driver";
import {
  createBunRuntimeLeaseLiveness,
  type SqliteDriver,
} from "./expo-driver";
import type { SyncDeltaPayload } from "./schema";
import { createLocalSpaceStore, markFailed, recordReview, wipe } from "./store";
import {
  classifyOutboxReply,
  flushOutbox,
  pullSpacePages,
} from "./sync-client";

const PRE_B02_LEGACY_DDL = `
create table if not exists documents (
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
  updated_at text not null,
  deleted_at text
);
create index if not exists documents_space_seq_idx on documents (space_id, sync_seq);

create table if not exists document_snapshots (
  id text primary key,
  space_id text not null,
  document_id text not null,
  markdown_content text not null,
  extracted_with text not null,
  content_hash text not null,
  sync_seq integer not null,
  captured_at text not null,
  deleted_at text
);

create table if not exists highlights (
  id text primary key,
  space_id text not null,
  document_id text not null,
  text text not null,
  note text,
  color text,
  location_start text,
  content_hash text not null,
  sync_seq integer not null,
  updated_at text not null,
  deleted_at text
);
create index if not exists highlights_doc_idx on highlights (document_id);

create table if not exists recall_cards (
  id text primary key,
  space_id text not null,
  highlight_id text,
  mode text not null,
  front text not null,
  back text,
  due_at text not null,
  reps integer not null default 0,
  muted integer not null default 0,
  sync_seq integer not null,
  updated_at text not null,
  deleted_at text
);

create table if not exists notes (
  id text primary key,
  space_id text not null,
  title text not null,
  slug text not null,
  body_markdown text not null,
  sync_seq integer not null,
  updated_at text not null,
  deleted_at text
);

create table if not exists sync_meta (
  key text primary key,
  value text not null
);

create table if not exists sync_outbox (
  id text primary key,
  kind text not null,
  payload_json text not null,
  created_at text not null
);
`;

const IndexNameRowSchema = z.object({ name: z.string() });
const LegacyFlagRowSchema = z.object({ legacy_unowned: z.number() });
const TableColumnRowSchema = z.object({ name: z.string() });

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
        client_op_id: "ob-a-1",
        space_id: "space-a",
        kind: "save_url",
        payload_json: JSON.stringify({ url: "https://almetia.com/a" }),
        status: "failed",
        error_reason: "HTTP 400: Invalid URL",
        attempt_count: 1,
        dispatched: 0,
        supersedes_op_id: null,
        depends_on_op_id: null,
        pending_highlight_id: null,
        awaiting_revision: 0,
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
      knowledgeLinks: 0,
      projects: 0,
      projectItems: 0,
      captureEvents: 0,
      learningEnrolments: 0,
      reviewEvents: 0,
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
      knowledgeLinks: 0,
      projects: 0,
      projectItems: 0,
      captureEvents: 0,
      learningEnrolments: 0,
      reviewEvents: 0,
      syncMeta: 0,
      syncOutbox: 0,
    });
    expect(store.getSyncCursor()).toEqual({ xid: 0, seq: 0 });
    expect(store.getActiveSpaceId()).toBeNull();

    store.close();
  });

  test("migrates a pre-B02 SQLite schema before creating indexes that reference sync_xid and outbox columns", async () => {
    const driver = await openAutoSqlite(":memory:");
    driver.exec(PRE_B02_LEGACY_DDL);
    driver.run(
      `insert into documents (
         id, space_id, kind, title, author, canonical_url,
         reading_status, brain_status, fetch_status, reading_progress,
         sync_seq, updated_at, deleted_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "legacy-doc-1",
        "space-legacy",
        "web",
        "Legacy Article",
        null,
        "https://almetia.com/legacy",
        "inbox",
        "none",
        "ready",
        0,
        4,
        "2026-11-29T00:00:00.000Z",
        null,
      ],
    );
    driver.run(
      `insert into sync_outbox (id, kind, payload_json, created_at)
       values (?, ?, ?, ?)`,
      [
        "legacy-ob-1",
        "save_url",
        JSON.stringify({ url: "https://almetia.com/queued" }),
        "2026-11-29T00:01:00.000Z",
      ],
    );

    const store = createLocalSpaceStore(driver);
    store.initSchema();

    const indexNames = driver
      .all("select name from sqlite_master where type = 'index'")
      .map((row) => IndexNameRowSchema.parse(row).name);
    expect(indexNames).toContain("documents_space_xid_seq_idx");
    expect(indexNames).toContain("sync_outbox_space_status_idx");

    expect(store.getActiveSpaceId()).toBe("space-legacy");
    expect(store.listDocuments().map((doc) => doc.id)).toEqual([
      "legacy-doc-1",
    ]);
    expect(store.listOutbox({ status: "queued" })).toEqual([
      {
        id: "legacy-ob-1",
        client_op_id: "legacy-ob-1",
        space_id: "",
        kind: "save_url",
        payload_json: JSON.stringify({ url: "https://almetia.com/queued" }),
        status: "queued",
        error_reason: null,
        attempt_count: 0,
        dispatched: 0,
        supersedes_op_id: null,
        depends_on_op_id: null,
        pending_highlight_id: null,
        awaiting_revision: 0,
        next_attempt_at: null,
        created_at: "2026-11-29T00:01:00.000Z",
      },
    ]);

    store.close();
  });

  test("binds pre-sign-in unassigned outbox captures to active Space after transient failure and pull without adopting another Space", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    const startIso = "2026-11-30T10:00:00.000Z";
    const afterBackoffIso = "2026-11-30T10:05:00.000Z";

    store.enqueueOutbox(
      "pre-signin-link",
      "save_url",
      { url: "https://almetia.com/pre-signin" },
      { spaceId: "", createdAtIso: startIso },
    );
    store.enqueueOutbox(
      "other-space-link",
      "save_url",
      { url: "https://almetia.com/space-a-only" },
      { spaceId: "space-a", createdAtIso: startIso },
    );

    const firstFlush = await flushOutbox({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-b",
      nowIso: startIso,
      fetchFn: async () =>
        new Response(JSON.stringify({ message: "Temporarily unavailable" }), {
          status: 503,
        }),
    });
    expect(firstFlush).toEqual({
      flushedCount: 0,
      failedCount: 0,
      queuedCount: 1,
      requiresSignIn: false,
    });

    await pullSpacePages({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-b",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            cursorXid: 30,
            cursorSeq: 1,
            nextCursor: { xid: 30, seq: 1 },
            hasMore: false,
            documents: [
              {
                id: "doc-space-b",
                spaceId: "space-b",
                kind: "web",
                title: "Space B Doc",
                author: null,
                canonicalUrl: null,
                readingStatus: "inbox",
                brainStatus: "none",
                fetchStatus: "ready",
                readingProgress: 0,
                syncSeq: 1,
                syncXid: 30,
                updatedAt: startIso,
                deletedAt: null,
              },
            ],
            snapshots: [],
            highlights: [],
            recallCards: [],
            notes: [],
          }),
          { status: 200 },
        ),
    });

    expect(store.getActiveSpaceId()).toBe("space-b");
    expect(store.getOutboxItem("pre-signin-link")?.space_id).toBe("space-b");
    expect(store.getOutboxItem("other-space-link")?.space_id).toBe("space-a");

    const sentPayloads: string[] = [];
    const secondFlush = await flushOutbox({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-b",
      nowIso: afterBackoffIso,
      fetchFn: async (_url, init) => {
        if (typeof init?.body === "string") {
          sentPayloads.push(init.body);
          const parsed = z
            .object({
              ops: z.array(
                z.object({ clientOpId: z.string(), kind: z.string() }),
              ),
            })
            .parse(JSON.parse(init.body));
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
        }
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      },
    });

    expect(secondFlush).toEqual({
      flushedCount: 1,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    });
    expect(sentPayloads).toEqual([
      JSON.stringify({
        ops: [
          {
            clientOpId: "pre-signin-link",
            kind: "capture.create",
            provider: "web_clip",
            url: "https://almetia.com/pre-signin",
            readingStatus: "inbox",
            tags: [],
            fallbackToInbox: true,
          },
        ],
      }),
    ]);
    expect(store.getOutboxItem("pre-signin-link")).toBeNull();
    expect(store.getOutboxItem("other-space-link")?.space_id).toBe("space-a");

    store.enqueueOutbox(
      "pre-signin-explicit",
      "save_url",
      { url: "https://almetia.com/explicit-bind" },
      { spaceId: "", createdAtIso: afterBackoffIso },
    );
    const explicitSent: string[] = [];
    const thirdFlush = await flushOutbox({
      store,
      spaceId: "space-b",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-b",
      nowIso: afterBackoffIso,
      fetchFn: async (_url, init) => {
        if (typeof init?.body === "string") {
          explicitSent.push(init.body);
          const parsed = z
            .object({
              ops: z.array(
                z.object({ clientOpId: z.string(), kind: z.string() }),
              ),
            })
            .parse(JSON.parse(init.body));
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
        }
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      },
    });
    expect(thirdFlush.flushedCount).toBe(1);
    expect(explicitSent).toEqual([
      JSON.stringify({
        ops: [
          {
            clientOpId: "pre-signin-explicit",
            kind: "capture.create",
            provider: "web_clip",
            url: "https://almetia.com/explicit-bind",
            readingStatus: "inbox",
            tags: [],
            fallbackToInbox: true,
          },
        ],
      }),
    ]);
    expect(store.getOutboxItem("other-space-link")?.space_id).toBe("space-a");

    store.close();
  });

  test("resolves cached Space from existing rows and flags ambiguous or unowned data when active_space_id is absent", async () => {
    const emptyDriver = await openAutoSqlite(":memory:");
    const emptyStore = createLocalSpaceStore(emptyDriver);
    emptyStore.initSchema();
    expect(emptyStore.resolveCachedSpace()).toEqual({ kind: "empty" });
    emptyStore.close();

    const noteDriver = await openAutoSqlite(":memory:");
    const noteStore = createLocalSpaceStore(noteDriver);
    noteStore.initSchema();
    noteDriver.run(
      `insert into notes (
         id, space_id, title, slug, body_markdown,
         sync_seq, sync_xid, updated_at, deleted_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "note-1",
        "space-recovered",
        "Recovered",
        "recovered",
        "Body",
        1,
        5,
        "2026-11-30T00:00:00.000Z",
        null,
      ],
    );
    expect(noteStore.resolveCachedSpace()).toEqual({
      kind: "assigned",
      spaceId: "space-recovered",
    });
    expect(noteStore.getActiveSpaceId()).toBe("space-recovered");
    noteStore.close();

    const mixedDriver = await openAutoSqlite(":memory:");
    const mixedStore = createLocalSpaceStore(mixedDriver);
    mixedStore.initSchema();
    mixedStore.enqueueOutbox(
      "ob-a",
      "save_url",
      { url: "https://almetia.com/a" },
      { spaceId: "space-a" },
    );
    mixedStore.enqueueOutbox(
      "ob-b",
      "save_url",
      { url: "https://almetia.com/b" },
      { spaceId: "space-b" },
    );
    expect(mixedStore.resolveCachedSpace()).toEqual({
      kind: "ambiguous",
      spaceIds: ["space-a", "space-b"],
    });
    expect(mixedStore.getActiveSpaceId()).toBeNull();
    mixedStore.close();

    const unownedDriver = await openAutoSqlite(":memory:");
    const unownedStore = createLocalSpaceStore(unownedDriver);
    unownedStore.initSchema();
    unownedDriver.run(
      `insert into highlights (
         id, space_id, document_id, text, note, color,
         location_start, content_hash, sync_seq, sync_xid, updated_at, deleted_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "hl-empty-space",
        "",
        "doc-1",
        "Orphan passage",
        null,
        null,
        null,
        "hash-orphan",
        1,
        5,
        "2026-11-30T00:00:00.000Z",
        null,
      ],
    );
    expect(unownedStore.resolveCachedSpace()).toEqual({ kind: "unowned_data" });
    unownedStore.close();

    const cursorOnlyDriver = await openAutoSqlite(":memory:");
    const cursorOnlyStore = createLocalSpaceStore(cursorOnlyDriver);
    cursorOnlyStore.initSchema();
    cursorOnlyDriver.run(`insert into sync_meta (key, value) values (?, ?)`, [
      "cursor_seq",
      "9",
    ]);
    expect(cursorOnlyStore.resolveCachedSpace()).toEqual({
      kind: "unowned_data",
    });
    cursorOnlyStore.close();
  });

  test("treats a pre-B02 fixture with unowned queued save_url and no docs or cursor as unowned_data and never assigns or flushes it to Space B", async () => {
    const legacyDriver = await openAutoSqlite(":memory:");
    legacyDriver.exec(PRE_B02_LEGACY_DDL);
    legacyDriver.run(
      `insert into sync_outbox (id, kind, payload_json, created_at)
       values (?, ?, ?, ?)`,
      [
        "legacy-unowned-save",
        "save_url",
        JSON.stringify({ url: "https://almetia.com/user-a-legacy-only" }),
        "2026-11-29T00:01:00.000Z",
      ],
    );

    const legacyStore = createLocalSpaceStore(legacyDriver);
    legacyStore.initSchema();

    expect(legacyStore.resolveCachedSpace()).toEqual({ kind: "unowned_data" });
    expect(legacyStore.getActiveSpaceId()).toBeNull();
    expect(legacyStore.countPendingOutbox()).toBe(1);

    const sentForB: string[] = [];
    const flushRes = await flushOutbox({
      store: legacyStore,
      spaceId: "space-b",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-b",
      nowIso: "2026-11-30T10:00:00.000Z",
      fetchFn: async (url) => {
        sentForB.push(url);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    expect(flushRes.flushedCount).toBe(0);
    expect(sentForB).toEqual([]);
    expect(legacyStore.getOutboxItem("legacy-unowned-save")?.space_id).toBe("");

    legacyStore.initSchema();
    expect(legacyStore.resolveCachedSpace()).toEqual({ kind: "unowned_data" });
    legacyStore.close();

    const nullableDriver = await openAutoSqlite(":memory:");
    nullableDriver.exec(`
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
      create table document_snapshots (
        id text primary key,
        space_id text not null,
        document_id text not null,
        markdown_content text not null,
        extracted_with text not null,
        content_hash text not null,
        sync_seq integer not null,
        sync_xid integer not null default 0,
        captured_at text not null,
        deleted_at text
      );
      create table highlights (
        id text primary key,
        space_id text not null,
        document_id text not null,
        text text not null,
        note text,
        color text,
        location_start text,
        content_hash text not null,
        sync_seq integer not null,
        sync_xid integer not null default 0,
        updated_at text not null,
        deleted_at text
      );
      create table recall_cards (
        id text primary key,
        space_id text not null,
        highlight_id text,
        mode text not null,
        front text not null,
        back text,
        due_at text not null,
        reps integer not null default 0,
        muted integer not null default 0,
        sync_seq integer not null,
        sync_xid integer not null default 0,
        updated_at text not null,
        deleted_at text
      );
      create table notes (
        id text primary key,
        space_id text not null,
        title text not null,
        slug text not null,
        body_markdown text not null,
        sync_seq integer not null,
        sync_xid integer not null default 0,
        updated_at text not null,
        deleted_at text
      );
      create table sync_meta (
        key text primary key,
        value text not null
      );
      create table sync_outbox (
        id text primary key,
        space_id text,
        kind text not null,
        payload_json text not null,
        status text not null default 'queued',
        error_reason text,
        attempt_count integer not null default 0,
        next_attempt_at text,
        created_at text not null
      );
    `);
    nullableDriver.run(
      `insert into sync_outbox (id, space_id, kind, payload_json, created_at)
       values (?, null, ?, ?, ?)`,
      [
        "null-space-save",
        "save_url",
        JSON.stringify({ url: "https://almetia.com/null-space-legacy" }),
        "2026-11-29T00:02:00.000Z",
      ],
    );
    const nullableStore = createLocalSpaceStore(nullableDriver);
    nullableStore.initSchema();

    expect(nullableStore.resolveCachedSpace()).toEqual({
      kind: "unowned_data",
    });
    expect(nullableStore.countPendingOutbox()).toBe(1);
    const sentForNullTest: string[] = [];
    await flushOutbox({
      store: nullableStore,
      spaceId: "space-b",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-b",
      nowIso: "2026-11-30T10:00:00.000Z",
      fetchFn: async (url) => {
        sentForNullTest.push(url);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    expect(sentForNullTest).toEqual([]);
    nullableStore.close();
  });

  test("persists verified active_user_id alongside active_space_id and clears it on Space change, explicit clear, or wipe", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    expect(store.getVerifiedUserId()).toBeNull();

    store.setActiveSpaceOwner("space-a", "user-a");
    expect(store.getActiveSpaceId()).toBe("space-a");
    expect(store.getVerifiedUserId()).toBe("user-a");

    store.setActiveSpaceId("space-a");
    expect(store.getVerifiedUserId()).toBe("user-a");

    store.setActiveSpaceId("space-b");
    expect(store.getActiveSpaceId()).toBe("space-b");
    expect(store.getVerifiedUserId()).toBeNull();

    store.setActiveSpaceOwner("space-b", "user-b");
    expect(store.getVerifiedUserId()).toBe("user-b");

    store.setActiveSpaceOwner("space-b", "user-a");
    expect(store.getActiveSpaceId()).toBe("space-b");
    expect(store.getVerifiedUserId()).toBe("user-b");

    store.setActiveSpaceOwner("space-a", "user-a");
    expect(store.getActiveSpaceId()).toBe("space-b");
    expect(store.getVerifiedUserId()).toBe("user-b");

    store.clearVerifiedUserId();
    expect(store.getActiveSpaceId()).toBe("space-b");
    expect(store.getVerifiedUserId()).toBeNull();

    store.setActiveSpaceOwner("space-b", "user-b");
    wipe(store);
    expect(store.getActiveSpaceId()).toBeNull();
    expect(store.getVerifiedUserId()).toBeNull();

    store.close();
  });

  test("marks pre-existing outbox rows legacy_unowned = 1 even when reopening a partially-upgraded DB that already added space_id", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-sqlite-partial-upgrade-"));
    const dbPath = join(dir, "partial.db");
    try {
      const legacyDriver = await openAutoSqlite(dbPath);
      legacyDriver.exec(PRE_B02_LEGACY_DDL);
      legacyDriver.run(
        `insert into sync_outbox (id, kind, payload_json, created_at)
         values (?, ?, ?, ?)`,
        [
          "legacy-partial-save",
          "save_url",
          JSON.stringify({ url: "https://almetia.com/user-a-partial" }),
          "2026-11-29T00:01:00.000Z",
        ],
      );
      legacyDriver.exec(
        "alter table sync_outbox add column space_id text not null default ''",
      );
      legacyDriver.close();

      const reopenedDriver = await openAutoSqlite(dbPath);
      const reopenedStore = createLocalSpaceStore(reopenedDriver);
      reopenedStore.initSchema();

      const legacyRows = reopenedDriver
        .all("select legacy_unowned from sync_outbox where id = ?", [
          "legacy-partial-save",
        ])
        .map((row) => LegacyFlagRowSchema.parse(row).legacy_unowned);
      expect(legacyRows).toEqual([1]);
      expect(reopenedStore.resolveCachedSpace()).toEqual({
        kind: "unowned_data",
      });
      expect(reopenedStore.getActiveSpaceId()).toBeNull();

      const sentUrls: string[] = [];
      const flushResult = await flushOutbox({
        store: reopenedStore,
        spaceId: "space-b",
        apiBaseUrl: "http://api.local",
        authToken: "jwt-b",
        nowIso: "2026-11-30T10:00:00.000Z",
        fetchFn: async (url) => {
          sentUrls.push(url);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });
      expect(flushResult.flushedCount).toBe(0);
      expect(sentUrls).toEqual([]);

      reopenedStore.enqueueOutbox(
        "fresh-after-migration",
        "save_url",
        { url: "https://almetia.com/fresh-pre-signin" },
        { spaceId: "" },
      );
      const freshRows = reopenedDriver
        .all("select legacy_unowned from sync_outbox where id = ?", [
          "fresh-after-migration",
        ])
        .map((row) => LegacyFlagRowSchema.parse(row).legacy_unowned);
      expect(freshRows).toEqual([0]);

      reopenedStore.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rolls back initSchema atomically when an error interrupts migration after adding space_id", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-sqlite-atomic-upgrade-"));
    const dbPath = join(dir, "atomic.db");
    try {
      const setupDriver = await openAutoSqlite(dbPath);
      setupDriver.exec(PRE_B02_LEGACY_DDL);
      setupDriver.run(
        `insert into sync_outbox (id, kind, payload_json, created_at)
         values (?, ?, ?, ?)`,
        [
          "legacy-rollback-save",
          "save_url",
          JSON.stringify({ url: "https://almetia.com/user-a-rollback" }),
          "2026-11-29T00:02:00.000Z",
        ],
      );
      setupDriver.close();

      const rawDriver = await openAutoSqlite(dbPath);
      let sawSpaceIdAlter = false;
      const crashingDriver: SqliteDriver = {
        exec(sqlText) {
          if (sawSpaceIdAlter) {
            throw new Error("Simulated crash mid-migration");
          }
          rawDriver.exec(sqlText);
          if (
            sqlText.includes("alter table sync_outbox add column space_id ")
          ) {
            sawSpaceIdAlter = true;
          }
        },
        run(sqlText, params) {
          if (sawSpaceIdAlter) {
            throw new Error("Simulated crash mid-migration");
          }
          rawDriver.run(sqlText, params);
        },
        all(sqlText, params) {
          return rawDriver.all(sqlText, params);
        },
        transaction(fn) {
          return rawDriver.transaction(fn);
        },
        close() {
          rawDriver.close();
        },
      };

      const crashingStore = createLocalSpaceStore(crashingDriver);
      expect(() => crashingStore.initSchema()).toThrow(
        "Simulated crash mid-migration",
      );
      expect(sawSpaceIdAlter).toBe(true);

      const colsAfterRollback = rawDriver
        .all("pragma table_info(sync_outbox)")
        .map((row) => TableColumnRowSchema.parse(row).name);
      expect(colsAfterRollback).not.toContain("space_id");
      expect(colsAfterRollback).not.toContain("legacy_unowned");
      rawDriver.close();

      const recoveredDriver = await openAutoSqlite(dbPath);
      const recoveredStore = createLocalSpaceStore(recoveredDriver);
      recoveredStore.initSchema();

      const legacyRows = recoveredDriver
        .all("select legacy_unowned from sync_outbox where id = ?", [
          "legacy-rollback-save",
        ])
        .map((row) => LegacyFlagRowSchema.parse(row).legacy_unowned);
      expect(legacyRows).toEqual([1]);
      expect(recoveredStore.resolveCachedSpace()).toEqual({
        kind: "unowned_data",
      });

      const sentUrls: string[] = [];
      const flushResult = await flushOutbox({
        store: recoveredStore,
        spaceId: "space-b",
        apiBaseUrl: "http://api.local",
        authToken: "jwt-b",
        nowIso: "2026-11-30T10:00:00.000Z",
        fetchFn: async (url) => {
          sentUrls.push(url);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });
      expect(flushResult.flushedCount).toBe(0);
      expect(sentUrls).toEqual([]);

      recoveredStore.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("suppresses acknowledged reviews across minimal POST responses and stale delta replays until a newer card revision arrives or store wipes", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    const ackCardId = "11111111-1111-4111-8111-111111111101";
    const initialDelta: SyncDeltaPayload = {
      cursorXid: 100,
      cursorSeq: 10,
      nextCursor: { xid: 100, seq: 10 },
      hasMore: false,
      documents: [
        {
          id: "doc-ack-1",
          spaceId: "space-a",
          kind: "web",
          title: "Evergreen Book",
          author: null,
          canonicalUrl: null,
          readingStatus: "archived",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 1,
          syncSeq: 8,
          syncXid: 100,
          updatedAt: "2026-11-30T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [
        {
          id: "hl-ack-1",
          spaceId: "space-a",
          documentId: "doc-ack-1",
          text: "Keep acknowledged reviews suppressed until pulled.",
          note: null,
          color: null,
          locationStart: null,
          contentHash: "hash-ack-1",
          syncSeq: 9,
          syncXid: 100,
          updatedAt: "2026-11-30T00:00:01.000Z",
          deletedAt: null,
        },
      ],
      recallCards: [
        {
          id: ackCardId,
          spaceId: "space-a",
          highlightId: "hl-ack-1",
          mode: "cloze",
          front: "Keep acknowledged reviews {{c1::suppressed}}.",
          back: "suppressed",
          dueAt: "2026-11-30T00:00:00.000Z",
          reps: 0,
          muted: false,
          syncSeq: 10,
          syncXid: 100,
          updatedAt: "2026-11-30T00:00:02.000Z",
          deletedAt: null,
        },
      ],
      notes: [],
      learningEnrolments: [
        {
          id: "enr-ack-1",
          spaceId: "space-a",
          highlightId: "hl-ack-1",
          noteId: null,
          status: "active",
          enrolledAt: "2026-11-30T00:00:02.000Z",
          syncSeq: 10,
          syncXid: 100,
          updatedAt: "2026-11-30T00:00:02.000Z",
          deletedAt: null,
        },
      ],
    };
    store.applyDelta(initialDelta);

    const nowIso = "2026-11-30T01:00:00.000Z";
    expect(store.listDueRecallCards(nowIso, 15).map((c) => c.id)).toEqual([
      ackCardId,
    ]);

    store.enqueueOutbox(
      "review:card-ack-1:1",
      "submit_review",
      { cardId: ackCardId, rating: 3 },
      { spaceId: "space-a", createdAtIso: nowIso },
    );

    const flushedMinimal = await flushOutbox({
      store,
      spaceId: "space-a",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-a",
      nowIso,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: "review:card-ack-1:1",
                kind: "recall.review",
                status: "applied",
                replayed: false,
              },
            ],
          }),
          { status: 200 },
        ),
    });
    expect(flushedMinimal).toEqual({
      flushedCount: 1,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    });
    expect(store.countPendingOutbox()).toBe(0);
    expect(store.listOutbox()).toEqual([]);
    expect(store.listDueRecallCards(nowIso, 15)).toEqual([]);

    store.applyDelta(initialDelta);
    expect(store.listDueRecallCards(nowIso, 15)).toEqual([]);

    store.applyDelta({
      cursorXid: 102,
      cursorSeq: 12,
      nextCursor: { xid: 102, seq: 12 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [
        {
          id: ackCardId,
          spaceId: "space-a",
          highlightId: "hl-ack-1",
          mode: "cloze",
          front: "Keep acknowledged reviews {{c1::suppressed}}.",
          back: "suppressed",
          dueAt: "2026-12-03T01:00:00.000Z",
          reps: 1,
          muted: false,
          syncSeq: 12,
          syncXid: 102,
          updatedAt: "2026-11-30T01:00:05.000Z",
          deletedAt: null,
        },
      ],
      notes: [],
    });
    expect(store.listDueRecallCards(nowIso, 15)).toEqual([]);
    expect(
      store
        .listDueRecallCards("2026-12-03T02:00:00.000Z", 15)
        .map((c) => ({ id: c.id, reps: c.reps })),
    ).toEqual([{ id: ackCardId, reps: 1 }]);

    store.enqueueOutbox(
      "review:card-ack-1:2",
      "submit_review",
      { cardId: ackCardId, rating: 3 },
      { spaceId: "space-a", createdAtIso: "2026-12-03T02:00:00.000Z" },
    );
    await flushOutbox({
      store,
      spaceId: "space-a",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-a",
      nowIso: "2026-12-03T02:00:00.000Z",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: "review:card-ack-1:2",
                kind: "recall.review",
                status: "applied",
                replayed: false,
              },
            ],
          }),
          { status: 200 },
        ),
    });
    expect(driver.all("select card_id from acknowledged_reviews").length).toBe(
      1,
    );

    wipe(store);
    expect(driver.all("select card_id from acknowledged_reviews").length).toBe(
      0,
    );

    store.close();
  });

  test("records a local review with stable UUID eventId as outbox op id and removes graded card from due queue offline [control:local-graded]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    const nowIso = "2026-11-29T12:00:00.000Z";
    const cardId = "33333333-3333-4333-8333-333333333333";
    const eventId = "44444444-4444-4444-8444-444444444444";

    store.applyDelta({
      cursorSeq: 20,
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
          syncSeq: 18,
          updatedAt: "2026-11-29T10:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [
        {
          id: "hl-1",
          spaceId: "space-1",
          documentId: "doc-1",
          text: "Metis operates in shifting terrain.",
          note: null,
          color: "amber",
          locationStart: null,
          contentHash: "hash-hl-1",
          syncSeq: 19,
          updatedAt: "2026-11-29T10:01:00.000Z",
          deletedAt: null,
        },
      ],
      recallCards: [
        {
          id: cardId,
          spaceId: "space-1",
          highlightId: "hl-1",
          mode: "cloze",
          front: "Metis operates in shifting terrain.",
          back: null,
          dueAt: "2026-11-29T09:00:00.000Z",
          reps: 0,
          muted: false,
          syncSeq: 20,
          updatedAt: "2026-11-29T10:02:00.000Z",
          deletedAt: null,
        },
      ],
      notes: [],
      learningEnrolments: [
        {
          id: "enr-local-1",
          spaceId: "space-1",
          highlightId: "hl-1",
          noteId: null,
          status: "active",
          enrolledAt: "2026-11-29T10:02:00.000Z",
          syncSeq: 20,
          syncXid: 0,
          updatedAt: "2026-11-29T10:02:00.000Z",
          deletedAt: null,
        },
      ],
    });

    expect(store.listDueRecallCards(nowIso, 15).map((c) => c.id)).toEqual([
      cardId,
    ]);

    const recorded = recordReview(store, {
      cardId,
      rating: 3,
      eventId,
      reviewedAt: nowIso,
      reviewDurationMs: 1500,
    });
    expect(recorded).toEqual({
      cardId,
      rating: 3,
      eventId,
      reviewedAt: nowIso,
    });

    recordReview(store, {
      cardId,
      rating: 3,
      eventId,
      reviewedAt: nowIso,
      reviewDurationMs: 1500,
    });

    const outbox = store.listOutbox();
    expect(outbox.length).toBe(1);
    expect(outbox[0]?.id).toBe(eventId);
    expect(outbox[0]?.kind).toBe("submit_review");
    const parsedPayload = z
      .object({
        cardId: z.uuid(),
        rating: z.number(),
        eventId: z.uuid(),
        reviewedAt: z.iso.datetime(),
        reviewDurationMs: z.number(),
      })
      .parse(JSON.parse(outbox[0]?.payload_json ?? "{}"));
    expect(parsedPayload).toEqual({
      cardId,
      rating: 3,
      eventId,
      reviewedAt: nowIso,
      reviewDurationMs: 1500,
    });

    expect(store.listDueRecallCards(nowIso, 15)).toEqual([]);

    store.markFailed(eventId, "HTTP 409: conflict");
    expect(store.listDueRecallCards(nowIso, 15)).toEqual([]);
    store.discard(eventId);
    expect(store.listDueRecallCards(nowIso, 15).map((c) => c.id)).toEqual([
      cardId,
    ]);

    const generated = recordReview(store, {
      cardId: "55555555-5555-4555-8555-555555555555",
      rating: 4,
    });
    expect(z.uuid().safeParse(generated.eventId).success).toBe(true);
    expect(store.listOutbox().some((o) => o.id === generated.eventId)).toBe(
      true,
    );

    store.close();
  });

  test("keeps a newer pulled recall card and skips the acknowledgement marker when a deduplicated review retry arrives late", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    const cardId = "66666666-6666-4666-8666-666666666661";
    const exactCardId = "66666666-6666-4666-8666-666666666662";
    const legacyCardId = "66666666-6666-4666-8666-666666666663";
    const laggedCardId = "66666666-6666-4666-8666-666666666664";
    const eventId1 = "77777777-7777-4777-8777-777777777771";
    const eventIdExact = "77777777-7777-4777-8777-777777777772";
    const eventIdLegacy = "77777777-7777-4777-8777-777777777773";
    const eventIdLagged = "77777777-7777-4777-8777-777777777774";

    const dueInitial = "2026-11-30T00:00:00.000Z";
    const reviewTime = "2026-11-30T01:00:00.000Z";
    const dueAfterReview1 = "2026-12-02T01:00:00.000Z";
    const dueAfterReview2 = "2026-12-06T01:00:00.000Z";
    const afterDue1 = "2026-12-02T02:00:00.000Z";
    const afterDue2 = "2026-12-06T02:00:00.000Z";

    store.applyDelta({
      cursorXid: 100,
      cursorSeq: 14,
      nextCursor: { xid: 100, seq: 14 },
      hasMore: false,
      documents: [
        {
          id: "doc-replay-ack",
          spaceId: "space-a",
          kind: "web",
          title: "Replay Ack Doc",
          author: null,
          canonicalUrl: null,
          readingStatus: "archived",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 1,
          syncSeq: 8,
          syncXid: 100,
          updatedAt: dueInitial,
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [
        {
          id: "hl-replay-ack",
          spaceId: "space-a",
          documentId: "doc-replay-ack",
          text: "Do not revert pulled recall revisions on deduplicated retries.",
          note: null,
          color: null,
          locationStart: null,
          contentHash: "hash-replay-ack",
          syncSeq: 9,
          syncXid: 100,
          updatedAt: dueInitial,
          deletedAt: null,
        },
      ],
      recallCards: [
        {
          id: cardId,
          spaceId: "space-a",
          highlightId: "hl-replay-ack",
          mode: "cloze",
          front: "Newer pull wins over replayed snapshot.",
          back: "wins",
          dueAt: dueInitial,
          reps: 0,
          muted: false,
          syncSeq: 10,
          syncXid: 100,
          updatedAt: dueInitial,
          deletedAt: null,
        },
        {
          id: exactCardId,
          spaceId: "space-a",
          highlightId: "hl-replay-ack",
          mode: "cloze",
          front: "Exact pulled revision skips marker.",
          back: "skips",
          dueAt: dueInitial,
          reps: 0,
          muted: false,
          syncSeq: 11,
          syncXid: 100,
          updatedAt: dueInitial,
          deletedAt: null,
        },
        {
          id: legacyCardId,
          spaceId: "space-a",
          highlightId: "hl-replay-ack",
          mode: "cloze",
          front: "Legacy replay without cursor keeps higher reps.",
          back: "keeps",
          dueAt: dueInitial,
          reps: 0,
          muted: false,
          syncSeq: 12,
          syncXid: 100,
          updatedAt: dueInitial,
          deletedAt: null,
        },
        {
          id: laggedCardId,
          spaceId: "space-a",
          highlightId: "hl-replay-ack",
          mode: "cloze",
          front: "Lagged revision stays hidden across older intermediate pull.",
          back: "hidden",
          dueAt: dueInitial,
          reps: 0,
          muted: false,
          syncSeq: 13,
          syncXid: 100,
          updatedAt: dueInitial,
          deletedAt: null,
        },
      ],
      notes: [],
      learningEnrolments: [
        {
          id: "enr-replay-ack",
          spaceId: "space-a",
          highlightId: "hl-replay-ack",
          noteId: null,
          status: "active",
          enrolledAt: dueInitial,
          syncSeq: 14,
          syncXid: 100,
          updatedAt: dueInitial,
          deletedAt: null,
        },
      ],
    });

    recordReview(store, {
      cardId,
      rating: 3,
      eventId: eventId1,
      reviewedAt: reviewTime,
      spaceId: "space-a",
    });
    recordReview(store, {
      cardId: exactCardId,
      rating: 3,
      eventId: eventIdExact,
      reviewedAt: reviewTime,
      spaceId: "space-a",
    });
    recordReview(store, {
      cardId: legacyCardId,
      rating: 3,
      eventId: eventIdLegacy,
      reviewedAt: reviewTime,
      spaceId: "space-a",
    });
    recordReview(store, {
      cardId: laggedCardId,
      rating: 3,
      eventId: eventIdLagged,
      reviewedAt: reviewTime,
      spaceId: "space-a",
    });

    store.applyDelta({
      cursorXid: 105,
      cursorSeq: 22,
      nextCursor: { xid: 105, seq: 22 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [
        {
          id: cardId,
          spaceId: "space-a",
          highlightId: "hl-replay-ack",
          mode: "cloze",
          front: "Newer pull wins over replayed snapshot.",
          back: "wins",
          dueAt: dueAfterReview2,
          reps: 2,
          muted: false,
          syncSeq: 20,
          syncXid: 105,
          updatedAt: reviewTime,
          deletedAt: null,
        },
        {
          id: exactCardId,
          spaceId: "space-a",
          highlightId: "hl-replay-ack",
          mode: "cloze",
          front: "Exact pulled revision skips marker.",
          back: "skips",
          dueAt: dueAfterReview1,
          reps: 1,
          muted: false,
          syncSeq: 18,
          syncXid: 103,
          updatedAt: reviewTime,
          deletedAt: null,
        },
        {
          id: legacyCardId,
          spaceId: "space-a",
          highlightId: "hl-replay-ack",
          mode: "cloze",
          front: "Legacy replay without cursor keeps higher reps.",
          back: "keeps",
          dueAt: dueAfterReview2,
          reps: 2,
          muted: false,
          syncSeq: 21,
          syncXid: 105,
          updatedAt: reviewTime,
          deletedAt: null,
        },
      ],
      notes: [],
    });

    const flushResult = await flushOutbox({
      store,
      spaceId: "space-a",
      apiBaseUrl: "http://api.local",
      authToken: "jwt-a",
      nowIso: reviewTime,
      fetchFn: async (_url, init) => {
        const body = z
          .object({
            ops: z.array(
              z.object({
                clientOpId: z.string(),
                cardId: z.string(),
              }),
            ),
          })
          .parse(JSON.parse(typeof init?.body === "string" ? init.body : "{}"));
        const results = body.ops.map((op) => {
          if (op.cardId === cardId) {
            return {
              clientOpId: op.clientOpId,
              kind: "recall.review",
              status: "applied",
              replayed: false,
              card: {
                id: cardId,
                mode: "cloze",
                dueAt: dueAfterReview1,
                reps: 1,
                syncSeq: 16,
                syncXid: 102,
              },
              deduplicated: true,
            };
          }
          if (op.cardId === exactCardId) {
            return {
              clientOpId: op.clientOpId,
              kind: "recall.review",
              status: "applied",
              replayed: false,
              card: {
                id: exactCardId,
                mode: "cloze",
                dueAt: dueAfterReview1,
                reps: 1,
                syncSeq: 18,
                syncXid: 103,
              },
              deduplicated: true,
            };
          }
          if (op.cardId === legacyCardId) {
            return {
              clientOpId: op.clientOpId,
              kind: "recall.review",
              status: "applied",
              replayed: false,
              card: {
                id: legacyCardId,
                mode: "cloze",
                dueAt: dueAfterReview1,
                reps: 1,
              },
              deduplicated: true,
            };
          }
          return {
            clientOpId: op.clientOpId,
            kind: "recall.review",
            status: "applied",
            replayed: false,
            card: {
              id: laggedCardId,
              mode: "cloze",
              dueAt: dueAfterReview1,
              reps: 1,
              syncSeq: 30,
              syncXid: 110,
            },
            deduplicated: false,
          };
        });
        return new Response(JSON.stringify({ results }), { status: 200 });
      },
    });

    expect(flushResult).toEqual({
      flushedCount: 4,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    });
    expect(store.listOutbox()).toEqual([]);

    const CardStateRowSchema = z.object({
      id: z.string(),
      reps: z.number(),
      due_at: z.string(),
      sync_xid: z.number(),
      sync_seq: z.number(),
    });
    const storedCards = driver
      .all(
        `select id, reps, due_at, sync_xid, sync_seq
         from recall_cards
         where id in (?, ?, ?)
         order by id asc`,
        [cardId, exactCardId, legacyCardId],
      )
      .map((row) => CardStateRowSchema.parse(row));

    expect(storedCards).toEqual([
      {
        id: cardId,
        reps: 2,
        due_at: dueAfterReview2,
        sync_xid: 105,
        sync_seq: 20,
      },
      {
        id: exactCardId,
        reps: 1,
        due_at: dueAfterReview1,
        sync_xid: 103,
        sync_seq: 18,
      },
      {
        id: legacyCardId,
        reps: 2,
        due_at: dueAfterReview2,
        sync_xid: 105,
        sync_seq: 21,
      },
    ]);

    const ackRows = driver
      .all("select card_id from acknowledged_reviews order by card_id asc")
      .map((row) => z.object({ card_id: z.string() }).parse(row).card_id);
    expect(ackRows).toEqual([laggedCardId]);

    expect(
      store
        .listDueRecallCards(afterDue1, 15)
        .map((card) => ({ id: card.id, reps: card.reps, due_at: card.due_at })),
    ).toEqual([{ id: exactCardId, reps: 1, due_at: dueAfterReview1 }]);
    expect(
      store
        .listDueRecallCards(afterDue2, 15)
        .map((card) => ({ id: card.id, reps: card.reps, due_at: card.due_at })),
    ).toEqual([
      { id: exactCardId, reps: 1, due_at: dueAfterReview1 },
      { id: cardId, reps: 2, due_at: dueAfterReview2 },
      { id: legacyCardId, reps: 2, due_at: dueAfterReview2 },
    ]);

    store.applyDelta({
      cursorXid: 108,
      cursorSeq: 26,
      nextCursor: { xid: 108, seq: 26 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [
        {
          id: laggedCardId,
          spaceId: "space-a",
          highlightId: "hl-replay-ack",
          mode: "cloze",
          front: "Lagged revision stays hidden across older intermediate pull.",
          back: "hidden",
          dueAt: dueInitial,
          reps: 0,
          muted: false,
          syncSeq: 26,
          syncXid: 108,
          updatedAt: reviewTime,
          deletedAt: null,
        },
      ],
      notes: [],
    });
    expect(
      store.listDueRecallCards(reviewTime, 15).map((card) => card.id),
    ).not.toContain(laggedCardId);
    expect(
      driver
        .all("select card_id from acknowledged_reviews")
        .map((row) => z.object({ card_id: z.string() }).parse(row).card_id),
    ).toEqual([laggedCardId]);

    store.applyDelta({
      cursorXid: 110,
      cursorSeq: 30,
      nextCursor: { xid: 110, seq: 30 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [
        {
          id: laggedCardId,
          spaceId: "space-a",
          highlightId: "hl-replay-ack",
          mode: "cloze",
          front: "Lagged revision stays hidden across older intermediate pull.",
          back: "hidden",
          dueAt: dueAfterReview1,
          reps: 1,
          muted: false,
          syncSeq: 30,
          syncXid: 110,
          updatedAt: reviewTime,
          deletedAt: null,
        },
      ],
      notes: [],
    });
    expect(driver.all("select card_id from acknowledged_reviews")).toEqual([]);
    expect(
      store
        .listDueRecallCards(afterDue1, 15)
        .filter((card) => card.id === laggedCardId)
        .map((card) => ({ id: card.id, reps: card.reps, due_at: card.due_at })),
    ).toEqual([{ id: laggedCardId, reps: 1, due_at: dueAfterReview1 }]);

    store.close();
  });

  test("migrates an existing acknowledged_reviews table missing reviewed revision columns", async () => {
    const driver = await openAutoSqlite(":memory:");
    driver.exec(`
      create table acknowledged_reviews (
        card_id text primary key,
        space_id text not null default '',
        base_sync_xid integer not null default 0,
        base_sync_seq integer not null default 0,
        acknowledged_at text not null
      );
    `);
    driver.run(
      `insert into acknowledged_reviews (
         card_id, space_id, base_sync_xid, base_sync_seq, acknowledged_at
       ) values (?, ?, ?, ?, ?)`,
      ["card-legacy-ack", "space-a", 100, 10, "2026-11-30T01:00:00.000Z"],
    );

    const store = createLocalSpaceStore(driver);
    store.initSchema();

    const cols = driver
      .all("pragma table_info(acknowledged_reviews)")
      .map((row) => TableColumnRowSchema.parse(row).name);
    expect(cols).toContain("reviewed_sync_xid");
    expect(cols).toContain("reviewed_sync_seq");

    store.close();
  });

  test("syncs Projects and memberships with tombstones, detects Space from Project-only DB, and wipes both tables", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    store.applyDelta({
      cursorXid: 201,
      cursorSeq: 10,
      nextCursor: { xid: 201, seq: 10 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [
        {
          id: "proj-1",
          spaceId: "space-proj-only",
          name: "Stoicism",
          descriptionMarkdown: "Daily notes",
          status: "active",
          syncSeq: 9,
          syncXid: 201,
          updatedAt: "2026-11-30T01:00:00.000Z",
          deletedAt: null,
        },
      ],
      projectItems: [
        {
          id: "pi-1",
          spaceId: "space-proj-only",
          projectId: "proj-1",
          documentId: "doc-1",
          highlightId: null,
          noteId: null,
          syncSeq: 10,
          syncXid: 201,
          updatedAt: "2026-11-30T01:00:00.000Z",
          deletedAt: null,
        },
      ],
    });

    expect(store.listProjects()).toEqual([
      {
        id: "proj-1",
        name: "Stoicism",
        description_markdown: "Daily notes",
        status: "active",
        learning_paused: 0,
        sync_seq: 9,
        updated_at: "2026-11-30T01:00:00.000Z",
      },
    ]);
    expect(store.listProjectItems("proj-1")).toEqual([
      {
        id: "pi-1",
        project_id: "proj-1",
        document_id: "doc-1",
        highlight_id: null,
        note_id: null,
        sync_seq: 10,
      },
    ]);

    driver.run("delete from sync_meta where key = 'active_space_id'");
    expect(store.resolveCachedSpace()).toEqual({
      kind: "assigned",
      spaceId: "space-proj-only",
    });

    store.applyDelta({
      cursorXid: 202,
      cursorSeq: 12,
      nextCursor: { xid: 202, seq: 12 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [
        {
          id: "proj-1",
          spaceId: "space-proj-only",
          name: "Stoicism",
          descriptionMarkdown: "Daily notes",
          status: "active",
          syncSeq: 11,
          syncXid: 202,
          updatedAt: "2026-11-30T01:05:00.000Z",
          deletedAt: "2026-11-30T01:05:00.000Z",
        },
      ],
      projectItems: [
        {
          id: "pi-1",
          spaceId: "space-proj-only",
          projectId: "proj-1",
          documentId: "doc-1",
          highlightId: null,
          noteId: null,
          syncSeq: 12,
          syncXid: 202,
          updatedAt: "2026-11-30T01:05:00.000Z",
          deletedAt: "2026-11-30T01:05:00.000Z",
        },
      ],
    });

    expect(store.listProjects()).toEqual([]);
    expect(store.listProjectItems()).toEqual([]);
    expect(store.getTableRowCounts().projects).toBe(1);
    expect(store.getTableRowCounts().projectItems).toBe(1);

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

  test("rebuilds pre-B02 and post-B02 highlights tables atomically for nullable document_id and applies conversion deltas", async () => {
    const preB02Driver = await openAutoSqlite(":memory:");
    preB02Driver.exec(`
      create table highlights (
        id text primary key,
        space_id text not null,
        document_id text not null,
        text text not null,
        note text,
        color text,
        location_start text,
        content_hash text not null,
        sync_seq integer not null,
        updated_at text not null,
        deleted_at text
      );
      insert into highlights (
        id, space_id, document_id, text, note, color, location_start,
        content_hash, sync_seq, updated_at, deleted_at
      ) values (
        'hl-pre-b02', 'space-hl', 'doc-legacy', 'Legacy pre-B02 quote', 'Keep note',
        'yellow', 'p. 12', 'hash-pre-b02', 5, '2026-11-29T10:00:00.000Z', null
      );
    `);

    const preStore = createLocalSpaceStore(preB02Driver);
    preStore.initSchema();

    const preCols = preB02Driver
      .all("pragma table_info(highlights)")
      .map((row) =>
        z.object({ name: z.string(), notnull: z.number() }).parse(row),
      );
    const preDocIdCol = preCols.find((col) => col.name === "document_id");
    expect(preDocIdCol?.notnull).toBe(0);
    expect(preStore.listHighlights()).toEqual([
      {
        id: "hl-pre-b02",
        document_id: "doc-legacy",
        text: "Legacy pre-B02 quote",
        note: "Keep note",
        color: "yellow",
        location_start: "p. 12",
        provenance: null,
        attributed_to: null,
        attributed_work: null,
        attributed_url: null,
        attributed_locator: null,
        converted_from_document_id: null,
        anchor_json: null,
        sync_seq: 5,
        sync_xid: 0,
        updated_at: "2026-11-29T10:00:00.000Z",
      },
    ]);
    preStore.close();

    const postB02Driver = await openAutoSqlite(":memory:");
    postB02Driver.exec(`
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
      create table highlights (
        id text primary key,
        space_id text not null,
        document_id text not null,
        text text not null,
        note text,
        color text,
        location_start text,
        content_hash text not null,
        sync_seq integer not null,
        sync_xid integer not null default 0,
        updated_at text not null,
        deleted_at text
      );
      create table recall_cards (
        id text primary key,
        space_id text not null,
        highlight_id text,
        mode text not null,
        front text not null,
        back text,
        due_at text not null,
        reps integer not null default 0,
        muted integer not null default 0,
        sync_seq integer not null,
        sync_xid integer not null default 0,
        updated_at text not null,
        deleted_at text
      );
      insert into documents (
        id, space_id, kind, title, author, canonical_url, reading_status,
        brain_status, fetch_status, reading_progress, sync_seq, sync_xid, updated_at, deleted_at
      ) values (
        'doc-1', 'space-hl', 'book', 'Latitude', 'Dava Sobel', null, 'archived',
        'evergreen', 'fetched', 1, 10, 50, '2026-11-30T01:00:00.000Z', null
      );
      insert into highlights (
        id, space_id, document_id, text, note, color, location_start,
        content_hash, sync_seq, sync_xid, updated_at, deleted_at
      ) values (
        'hl-conv', 'space-hl', 'doc-1', 'Harrison built H4 to solve longitude', 'Crucial note',
        'amber', 'ch. 9', 'hash-doc', 11, 50, '2026-11-30T01:00:00.000Z', null
      );
      insert into recall_cards (
        id, space_id, highlight_id, mode, front, back, due_at, reps, muted,
        sync_seq, sync_xid, updated_at, deleted_at
      ) values (
        'card-conv', 'space-hl', 'hl-conv', 'qa', 'Who built H4?', 'John Harrison',
        '2026-11-30T00:00:00.000Z', 1, 0, 12, 50, '2026-11-30T01:00:00.000Z', null
      );
    `);

    const postStore = createLocalSpaceStore(postB02Driver);
    postStore.initSchema();

    const postCols = postB02Driver
      .all("pragma table_info(highlights)")
      .map((row) =>
        z.object({ name: z.string(), notnull: z.number() }).parse(row),
      );
    expect(postCols.find((col) => col.name === "document_id")?.notnull).toBe(0);

    postStore.applyDelta({
      cursorXid: 51,
      cursorSeq: 22,
      nextCursor: { xid: 51, seq: 22 },
      hasMore: false,
      documents: [
        {
          id: "doc-1",
          spaceId: "space-hl",
          kind: "book",
          title: "Latitude",
          author: "Dava Sobel",
          canonicalUrl: null,
          readingStatus: "archived",
          brainStatus: "evergreen",
          fetchStatus: "fetched",
          readingProgress: 1,
          syncSeq: 20,
          syncXid: 51,
          updatedAt: "2026-11-30T02:00:00.000Z",
          deletedAt: "2026-11-30T02:00:00.000Z",
        },
      ],
      snapshots: [],
      highlights: [
        {
          id: "hl-conv",
          spaceId: "space-hl",
          documentId: null,
          text: "Harrison built H4 to solve longitude",
          note: "Crucial note",
          color: "amber",
          locationStart: null,
          provenance: "verified",
          attributedTo: "Dava Sobel",
          attributedWork: "Latitude",
          attributedUrl: null,
          attributedLocator: "ch. 9",
          convertedFromDocumentId: "doc-1",
          anchor: null,
          contentHash: "hash-standalone",
          syncSeq: 21,
          syncXid: 51,
          updatedAt: "2026-11-30T02:00:00.000Z",
          deletedAt: null,
        },
        {
          id: "hl-standalone",
          spaceId: "space-hl",
          documentId: null,
          text: "Direct standalone quote",
          note: null,
          color: null,
          locationStart: null,
          provenance: "unverified",
          attributedTo: "Ada Lovelace",
          attributedWork: "Notes on the Analytical Engine",
          attributedUrl: "https://example.com/notes",
          attributedLocator: "Note G",
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "hash-direct",
          syncSeq: 22,
          syncXid: 51,
          updatedAt: "2026-11-30T02:01:00.000Z",
          deletedAt: null,
        },
      ],
      recallCards: [],
      notes: [],
      learningEnrolments: [
        {
          id: "enr-conv",
          spaceId: "space-hl",
          highlightId: "hl-conv",
          noteId: null,
          status: "active",
          enrolledAt: "2026-11-30T02:00:00.000Z",
          syncSeq: 22,
          syncXid: 51,
          updatedAt: "2026-11-30T02:00:00.000Z",
          deletedAt: null,
        },
      ],
    });

    expect(postStore.listHighlights("doc-1")).toEqual([]);
    const allHighlights = postStore.listHighlights();
    const converted = allHighlights.find((h) => h.id === "hl-conv");
    expect(converted).toEqual({
      id: "hl-conv",
      document_id: null,
      text: "Harrison built H4 to solve longitude",
      note: "Crucial note",
      color: "amber",
      location_start: null,
      provenance: "verified",
      attributed_to: "Dava Sobel",
      attributed_work: "Latitude",
      attributed_url: null,
      attributed_locator: "ch. 9",
      converted_from_document_id: "doc-1",
      anchor_json: null,
      sync_seq: 21,
      sync_xid: 51,
      updated_at: "2026-11-30T02:00:00.000Z",
    });

    const due = postStore.listDueRecallCards("2026-11-30T03:00:00.000Z");
    expect(due).toHaveLength(1);
    expect(due[0]?.id).toBe("card-conv");
    expect(due[0]?.document_title).toBe("Latitude");

    postStore.close();
  });

  test("updates recall_cards.highlight_id on conflict so reassigned cards join the keeper Highlight", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    store.applyDelta({
      cursorXid: 60,
      cursorSeq: 3,
      nextCursor: { xid: 60, seq: 3 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: "hl-dup",
          spaceId: "space-reassign",
          documentId: null,
          text: "Shared text",
          note: null,
          color: null,
          locationStart: null,
          provenance: "unverified",
          attributedTo: null,
          attributedWork: "Old Duplicate Work",
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "hash-dup",
          syncSeq: 1,
          syncXid: 60,
          updatedAt: "2026-11-30T01:00:00.000Z",
          deletedAt: null,
        },
        {
          id: "hl-keeper",
          spaceId: "space-reassign",
          documentId: null,
          text: "Shared text",
          note: "Merged note",
          color: null,
          locationStart: null,
          provenance: "verified",
          attributedTo: "Keeper Author",
          attributedWork: "Keeper Work",
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "hash-keeper",
          syncSeq: 2,
          syncXid: 60,
          updatedAt: "2026-11-30T01:00:00.000Z",
          deletedAt: null,
        },
      ],
      recallCards: [
        {
          id: "card-reassigned",
          spaceId: "space-reassign",
          highlightId: "hl-dup",
          mode: "qa",
          front: "Question?",
          back: "Answer",
          dueAt: "2026-11-30T00:00:00.000Z",
          reps: 1,
          muted: false,
          syncSeq: 3,
          syncXid: 60,
          updatedAt: "2026-11-30T01:00:00.000Z",
          deletedAt: null,
        },
      ],
      notes: [],
    });

    store.applyDelta({
      cursorXid: 61,
      cursorSeq: 5,
      nextCursor: { xid: 61, seq: 5 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: "hl-dup",
          spaceId: "space-reassign",
          documentId: null,
          text: "Shared text",
          note: null,
          color: null,
          locationStart: null,
          provenance: "unverified",
          attributedTo: null,
          attributedWork: "Old Duplicate Work",
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "hash-dup",
          syncSeq: 4,
          syncXid: 61,
          updatedAt: "2026-11-30T02:00:00.000Z",
          deletedAt: "2026-11-30T02:00:00.000Z",
        },
      ],
      recallCards: [
        {
          id: "card-reassigned",
          spaceId: "space-reassign",
          highlightId: "hl-keeper",
          mode: "qa",
          front: "Question?",
          back: "Answer",
          dueAt: "2026-11-30T00:00:00.000Z",
          reps: 1,
          muted: false,
          syncSeq: 5,
          syncXid: 61,
          updatedAt: "2026-11-30T02:00:00.000Z",
          deletedAt: null,
        },
      ],
      notes: [],
      learningEnrolments: [
        {
          id: "enr-keeper",
          spaceId: "space-reassign",
          highlightId: "hl-keeper",
          noteId: null,
          status: "active",
          enrolledAt: "2026-11-30T02:00:00.000Z",
          syncSeq: 5,
          syncXid: 61,
          updatedAt: "2026-11-30T02:00:00.000Z",
          deletedAt: null,
        },
      ],
    });

    const due = store.listDueRecallCards("2026-11-30T03:00:00.000Z");
    expect(due).toHaveLength(1);
    expect(due[0]?.highlight_id).toBe("hl-keeper");
    expect(due[0]?.document_title).toBe("Keeper Work");
    store.close();
  });

  test("rewinds pull cursor once when upgrading a pre-capture_events schema while preserving pending outbox and unowned guards", async () => {
    const upgradeSpaceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const upgradeDocId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const driver = await openAutoSqlite(":memory:");
    driver.exec(PRE_B02_LEGACY_DDL);
    driver.run(
      "insert into sync_meta (key, value) values ('active_space_id', ?)",
      [upgradeSpaceId],
    );
    driver.run(
      "insert into sync_meta (key, value) values ('active_user_id', 'user-upgrade')",
    );
    driver.run(
      "insert into sync_meta (key, value) values ('cursor_xid', '500')",
    );
    driver.run(
      "insert into sync_meta (key, value) values ('cursor_seq', '42')",
    );
    driver.run(
      `insert into documents (
         id, space_id, kind, title, author, canonical_url,
         reading_status, brain_status, fetch_status, reading_progress,
         sync_seq, updated_at, deleted_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        upgradeDocId,
        upgradeSpaceId,
        "web",
        "Cached Before Upgrade",
        null,
        "https://almetia.com/pre-upgrade",
        "inbox",
        "none",
        "ready",
        0.5,
        42,
        "2026-11-30T00:00:00.000Z",
        null,
      ],
    );
    driver.run(
      `insert into sync_outbox (id, kind, payload_json, created_at)
       values (?, ?, ?, ?)`,
      [
        "pending-before-upgrade",
        "save_url",
        JSON.stringify({ url: "https://almetia.com/pending-upgrade" }),
        "2026-11-30T00:01:00.000Z",
      ],
    );

    const store = createLocalSpaceStore(driver);
    store.initSchema();

    expect(store.getSyncCursor()).toEqual({ xid: 0, seq: 0 });
    expect(store.getActiveSpaceId()).toBe(upgradeSpaceId);
    expect(store.getVerifiedUserId()).toBe("user-upgrade");
    expect(store.listDocuments().map((doc) => doc.id)).toEqual([upgradeDocId]);
    expect(store.getOutboxItem("pending-before-upgrade")?.status).toBe(
      "queued",
    );

    const requestedUrls: string[] = [];
    const pullRes = await pullSpacePages({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-upgrade",
      fetchFn: async (url) => {
        requestedUrls.push(url);
        return new Response(
          JSON.stringify({
            cursorXid: 500,
            cursorSeq: 42,
            nextCursor: { xid: 500, seq: 42 },
            hasMore: false,
            documents: [],
            snapshots: [],
            highlights: [],
            recallCards: [],
            notes: [],
            projects: [],
            projectItems: [],
            captureEvents: [
              {
                id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                spaceId: upgradeSpaceId,
                provider: "web_clip",
                idempotencyKey: "historical-cap-1",
                state: "completed",
                destinationProjectId: null,
                fallbackToInbox: true,
                resolvedToInbox: false,
                resultDocumentId: upgradeDocId,
                resultHighlightId: null,
                resultNoteId: null,
                errorCode: null,
                errorMessage: null,
                retryCount: 0,
                payloadPurgedAt: null,
                syncSeq: 15,
                syncXid: 120,
                createdAt: "2026-11-29T12:00:00.000Z",
                updatedAt: "2026-11-29T12:00:00.000Z",
                completedAt: "2026-11-29T12:00:01.000Z",
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(pullRes.pagesPulled).toBe(1);
    expect(requestedUrls[0]).toContain("sinceXid=0&sinceSeq=0");
    expect(store.listCaptureEvents().map((ev) => ev.idempotency_key)).toEqual([
      "historical-cap-1",
    ]);
    expect(store.getSyncCursor()).toEqual({ xid: 500, seq: 42 });

    store.initSchema();
    expect(store.getSyncCursor()).toEqual({ xid: 500, seq: 42 });
    store.close();

    const unownedDriver = await openAutoSqlite(":memory:");
    unownedDriver.exec(PRE_B02_LEGACY_DDL);
    unownedDriver.run(
      "insert into sync_meta (key, value) values ('cursor_seq', '50')",
    );
    const unownedStore = createLocalSpaceStore(unownedDriver);
    unownedStore.initSchema();
    expect(unownedStore.resolveCachedSpace()).toEqual({
      kind: "unowned_data",
    });
    expect(unownedStore.getCursor()).toBe(50);
    unownedStore.close();
  });

  test("[criterion:B10-EVICT-1] enforces UTF-8 byte_size LRU Snapshot eviction pinning the open Document, pausing unread overflow, preserving Highlights, and clearing evicted state on wipe", async () => {
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const docReadOld = "22222222-2222-4222-8222-222222222201";
    const docReadPinned = "22222222-2222-4222-8222-222222222202";
    const docReadProgress = "22222222-2222-4222-8222-222222222203";
    const docUnread = "22222222-2222-4222-8222-222222222204";
    const docNeverCached = "22222222-2222-4222-8222-222222222205";
    const docOverflowNew = "22222222-2222-4222-8222-222222222206";

    const emojiChunk = "🚀".repeat(25);
    expect(new TextEncoder().encode(emojiChunk).byteLength).toBe(100);
    expect(emojiChunk.length).toBe(50);

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver, { snapshotCacheCapBytes: 250 });
    store.initSchema();
    store.setActiveSpaceId(spaceId);
    store.setPinnedDocumentId(docReadPinned);

    store.applyDelta({
      cursorXid: 10,
      cursorSeq: 10,
      nextCursor: { xid: 10, seq: 10 },
      hasMore: false,
      documents: [
        {
          id: docReadOld,
          spaceId,
          kind: "web",
          title: "Archived Oldest Read",
          author: null,
          canonicalUrl: "https://example.com/old-read",
          readingStatus: "archived",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 1,
          syncSeq: 1,
          syncXid: 10,
          updatedAt: "2026-11-30T10:00:00.000Z",
          deletedAt: null,
        },
        {
          id: docReadPinned,
          spaceId,
          kind: "web",
          title: "Pinned Open Read Doc",
          author: null,
          canonicalUrl: "https://example.com/pinned-read",
          readingStatus: "archived",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 1,
          syncSeq: 2,
          syncXid: 10,
          updatedAt: "2026-11-30T09:00:00.000Z",
          deletedAt: null,
        },
        {
          id: docReadProgress,
          spaceId,
          kind: "web",
          title: "Progress >= 0.9 Read Doc",
          author: null,
          canonicalUrl: "https://example.com/progress-read",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0.92,
          syncSeq: 3,
          syncXid: 10,
          updatedAt: "2026-11-30T11:00:00.000Z",
          deletedAt: null,
        },
        {
          id: docUnread,
          spaceId,
          kind: "web",
          title: "Unread Inbox Doc",
          author: null,
          canonicalUrl: "https://example.com/unread",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0.25,
          syncSeq: 4,
          syncXid: 10,
          updatedAt: "2026-11-30T08:00:00.000Z",
          deletedAt: null,
        },
        {
          id: docNeverCached,
          spaceId,
          kind: "web",
          title: "Never Downloaded Doc",
          author: null,
          canonicalUrl: "https://example.com/never",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "pending",
          readingProgress: 0,
          syncSeq: 5,
          syncXid: 10,
          updatedAt: "2026-11-30T12:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "snap-read-old",
          spaceId,
          documentId: docReadOld,
          markdownContent: emojiChunk,
          extractedWith: "defuddle",
          contentHash: "hash-old",
          syncSeq: 6,
          syncXid: 10,
          capturedAt: "2026-11-30T10:00:00.000Z",
          deletedAt: null,
        },
        {
          id: "snap-read-pinned",
          spaceId,
          documentId: docReadPinned,
          markdownContent: emojiChunk,
          extractedWith: "defuddle",
          contentHash: "hash-pinned",
          syncSeq: 7,
          syncXid: 10,
          capturedAt: "2026-11-30T09:00:00.000Z",
          deletedAt: null,
        },
        {
          id: "snap-read-progress",
          spaceId,
          documentId: docReadProgress,
          markdownContent: emojiChunk,
          extractedWith: "defuddle",
          contentHash: "hash-progress",
          syncSeq: 8,
          syncXid: 10,
          capturedAt: "2026-11-30T11:00:00.000Z",
          deletedAt: null,
        },
        {
          id: "snap-unread",
          spaceId,
          documentId: docUnread,
          markdownContent: emojiChunk,
          extractedWith: "defuddle",
          contentHash: "hash-unread",
          syncSeq: 9,
          syncXid: 10,
          capturedAt: "2026-11-30T08:00:00.000Z",
          deletedAt: null,
        },
      ],
      highlights: [
        {
          id: "hl-evicted-doc",
          spaceId,
          documentId: docReadOld,
          text: "Preserved passage on evicted doc",
          note: "Must survive eviction",
          color: "amber",
          locationStart: "0",
          contentHash: "hash-hl-1",
          syncSeq: 10,
          syncXid: 10,
          updatedAt: "2026-11-30T10:01:00.000Z",
          deletedAt: null,
        },
      ],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
    });

    expect(store.getDocumentDownloadState(docReadOld)).toBe("evicted");
    expect(store.getDocumentDownloadState(docReadProgress)).toBe("evicted");
    expect(store.getDocumentDownloadState(docReadPinned)).toBe("downloaded");
    expect(store.getDocumentDownloadState(docUnread)).toBe("downloaded");
    expect(store.getDocumentDownloadState(docNeverCached)).toBe(
      "not_downloaded",
    );

    const byId = new Map(store.listDocuments().map((d) => [d.id, d]));
    expect(byId.get(docReadOld)?.download_state).toBe("evicted");
    expect(byId.get(docNeverCached)?.download_state).toBe("not_downloaded");
    expect(byId.get(docUnread)?.download_state).toBe("downloaded");
    expect(store.listHighlights(docReadOld).map((h) => h.id)).toEqual([
      "hl-evicted-doc",
    ]);
    expect(store.getLatestSnapshot(docUnread)?.byte_size).toBe(100);
    expect(store.getSnapshotCacheStats()).toEqual({
      totalBytes: 200,
      mediaBytes: 0,
      maxBytes: 250,
      snapshotCount: 2,
      evictedCount: 2,
      autoCachePaused: false,
      pinnedDocumentId: docReadPinned,
    });

    store.setPinnedDocumentId(null);
    const refetchReport = store.upsertDocumentSnapshot(
      {
        id: "snap-read-old-v2",
        spaceId,
        documentId: docReadOld,
        markdownContent: "🚀".repeat(30),
        extractedWith: "defuddle",
        contentHash: "hash-old-v2",
        syncSeq: 12,
        syncXid: 12,
        capturedAt: "2026-11-30T12:10:00.000Z",
        deletedAt: null,
      },
      { nowIso: "2026-11-30T12:15:00.000Z", pinDocument: true },
    );
    expect(refetchReport.evictedDocumentIds).toEqual([docReadPinned]);
    expect(store.getDocumentDownloadState(docReadOld)).toBe("downloaded");
    expect(store.getDocumentDownloadState(docReadPinned)).toBe("evicted");
    const restoredSnap = store.getLatestSnapshot(docReadOld);
    expect(restoredSnap?.content_hash).toBe("hash-old-v2");
    expect(restoredSnap?.sync_seq).toBe(12);
    expect(restoredSnap?.sync_xid).toBe(12);
    expect(restoredSnap?.byte_size).toBe(120);
    expect(restoredSnap?.last_accessed_at).toBe("2026-11-30T12:15:00.000Z");

    store.applyDelta({
      cursorXid: 20,
      cursorSeq: 20,
      nextCursor: { xid: 20, seq: 20 },
      hasMore: false,
      documents: [
        {
          id: docUnread,
          spaceId,
          kind: "web",
          title: "Unread Inbox Doc",
          author: null,
          canonicalUrl: "https://example.com/unread",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0.25,
          syncSeq: 15,
          syncXid: 20,
          updatedAt: "2026-11-30T13:00:00.000Z",
          deletedAt: null,
        },
        {
          id: docOverflowNew,
          spaceId,
          kind: "web",
          title: "Overflow Unread Doc",
          author: null,
          canonicalUrl: "https://example.com/overflow",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 16,
          syncXid: 20,
          updatedAt: "2026-11-30T13:01:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "snap-unread-huge",
          spaceId,
          documentId: docUnread,
          markdownContent: "x".repeat(300),
          extractedWith: "defuddle",
          contentHash: "hash-unread-huge",
          syncSeq: 17,
          syncXid: 20,
          capturedAt: "2026-11-30T13:00:00.000Z",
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
    expect(store.getSnapshotCacheStats().autoCachePaused).toBe(true);
    expect(store.getDocumentDownloadState(docUnread)).toBe("downloaded");
    expect(store.getDocumentDownloadState(docReadOld)).toBe("evicted");

    store.applyDelta({
      cursorXid: 21,
      cursorSeq: 21,
      nextCursor: { xid: 21, seq: 21 },
      hasMore: false,
      documents: [],
      snapshots: [
        {
          id: "snap-overflow-new",
          spaceId,
          documentId: docOverflowNew,
          markdownContent: "paused auto-download body",
          extractedWith: "defuddle",
          contentHash: "hash-overflow-new",
          syncSeq: 21,
          syncXid: 21,
          capturedAt: "2026-11-30T13:02:00.000Z",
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
    expect(store.getDocumentDownloadState(docOverflowNew)).toBe(
      "not_downloaded",
    );

    wipe(store);
    expect(driver.all("select document_id from evicted_snapshots")).toEqual([]);
    expect(store.getSnapshotCacheStats().autoCachePaused).toBe(false);
    expect(store.getSnapshotCacheStats().evictedCount).toBe(0);
    store.close();

    const preB10Driver = await openAutoSqlite(":memory:");
    preB10Driver.exec(`
      create table document_snapshots (
        id text primary key,
        space_id text not null,
        document_id text not null,
        markdown_content text not null,
        extracted_with text not null,
        content_hash text not null,
        sync_seq integer not null,
        sync_xid integer not null default 0,
        captured_at text not null,
        deleted_at text
      );
    `);
    preB10Driver.run(
      `insert into document_snapshots (
         id, space_id, document_id, markdown_content, extracted_with,
         content_hash, sync_seq, sync_xid, captured_at, deleted_at
       ) values ('snap-pre-b10', ?, ?, ?, 'defuddle', 'hash-pre', 1, 1, '2026-11-29T00:00:00.000Z', null)`,
      [spaceId, docUnread, "Hello 🚀"],
    );
    const migratedStore = createLocalSpaceStore(preB10Driver);
    migratedStore.initSchema();
    const migratedSnap = migratedStore.getLatestSnapshot(docUnread);
    expect(migratedSnap?.byte_size).toBe(10);
    expect(migratedSnap?.last_accessed_at).toBe("2026-11-29T00:00:00.000Z");
    migratedStore.close();
  });

  test("pauses snapshot insertion mid-page as soon as unread storage would exceed the cache cap", async () => {
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const docU1 = "33333333-3333-4333-8333-333333333301";
    const docU2 = "33333333-3333-4333-8333-333333333302";
    const docU3 = "33333333-3333-4333-8333-333333333303";
    const docU4 = "33333333-3333-4333-8333-333333333304";
    const chunk = "a".repeat(100);

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver, { snapshotCacheCapBytes: 250 });
    store.initSchema();
    store.setActiveSpaceId(spaceId);

    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 8,
      nextCursor: { xid: 1, seq: 8 },
      hasMore: false,
      documents: [docU1, docU2, docU3, docU4].map((id, idx) => ({
        id,
        spaceId,
        kind: "web",
        title: `Unread ${idx + 1}`,
        author: null,
        canonicalUrl: `https://example.com/u-${idx + 1}`,
        readingStatus: "inbox",
        brainStatus: "none",
        fetchStatus: "ready",
        readingProgress: 0,
        syncSeq: idx + 1,
        syncXid: 1,
        updatedAt: `2026-12-01T00:0${idx}:00.000Z`,
        deletedAt: null,
      })),
      snapshots: [docU1, docU2, docU3, docU4].map((docId, idx) => ({
        id: `snap-u-${idx + 1}`,
        spaceId,
        documentId: docId,
        markdownContent: chunk,
        extractedWith: "defuddle",
        contentHash: `hash-u-${idx + 1}`,
        syncSeq: idx + 5,
        syncXid: 1,
        capturedAt: `2026-12-01T00:0${idx}:00.000Z`,
        deletedAt: null,
      })),
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
    });

    expect(store.getSnapshotCacheStats().autoCachePaused).toBe(true);
    expect(store.getSnapshotCacheStats().totalBytes).toBeLessThanOrEqual(250);
    expect(store.getDocumentDownloadState(docU1)).toBe("downloaded");
    expect(store.getDocumentDownloadState(docU2)).toBe("downloaded");
    expect(store.getDocumentDownloadState(docU3)).toBe("not_downloaded");
    expect(store.getDocumentDownloadState(docU4)).toBe("not_downloaded");

    const docU5 = "33333333-3333-4333-8333-333333333305";
    store.applyDelta({
      cursorXid: 2,
      cursorSeq: 11,
      nextCursor: { xid: 2, seq: 11 },
      hasMore: false,
      documents: [
        {
          id: docU1,
          spaceId,
          kind: "web",
          title: "Unread 1 Now Archived",
          author: null,
          canonicalUrl: "https://example.com/u-1",
          readingStatus: "archived",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 1,
          syncSeq: 9,
          syncXid: 2,
          updatedAt: "2026-12-01T01:00:00.000Z",
          deletedAt: null,
        },
        {
          id: docU5,
          spaceId,
          kind: "web",
          title: "Unread 5 After Archive",
          author: null,
          canonicalUrl: "https://example.com/u-5",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 10,
          syncXid: 2,
          updatedAt: "2026-12-01T01:01:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "snap-u-5",
          spaceId,
          documentId: docU5,
          markdownContent: chunk,
          extractedWith: "defuddle",
          contentHash: "hash-u-5",
          syncSeq: 11,
          syncXid: 2,
          capturedAt: "2026-12-01T01:01:00.000Z",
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

    expect(store.getDocumentDownloadState(docU1)).toBe("evicted");
    expect(store.getDocumentDownloadState(docU5)).toBe("downloaded");
    expect(store.getSnapshotCacheStats().totalBytes).toBe(200);
    expect(store.getSnapshotCacheStats().autoCachePaused).toBe(false);
    store.close();
  });

  test("reevaluates cache eviction and clears autoCachePaused when releasing the open reader pin", async () => {
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const docUnread = "44444444-4444-4444-8444-444444444401";
    const docArchived = "44444444-4444-4444-8444-444444444402";

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver, { snapshotCacheCapBytes: 250 });
    store.initSchema();
    store.setActiveSpaceId(spaceId);

    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 3,
      nextCursor: { xid: 1, seq: 3 },
      hasMore: false,
      documents: [
        {
          id: docUnread,
          spaceId,
          kind: "web",
          title: "Unread Near Cap",
          author: null,
          canonicalUrl: "https://example.com/pin-unread",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0.1,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: "2026-12-01T00:00:00.000Z",
          deletedAt: null,
        },
        {
          id: docArchived,
          spaceId,
          kind: "web",
          title: "Archived Reopened",
          author: null,
          canonicalUrl: "https://example.com/pin-archived",
          readingStatus: "archived",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 1,
          syncSeq: 2,
          syncXid: 1,
          updatedAt: "2026-12-01T00:01:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "snap-pin-unread",
          spaceId,
          documentId: docUnread,
          markdownContent: "u".repeat(200),
          extractedWith: "defuddle",
          contentHash: "hash-pin-unread",
          syncSeq: 3,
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

    store.setPinnedDocumentId(docArchived);
    store.upsertDocumentSnapshot(
      {
        id: "snap-pin-archived",
        spaceId,
        documentId: docArchived,
        markdownContent: "a".repeat(100),
        extractedWith: "defuddle",
        contentHash: "hash-pin-archived",
        syncSeq: 4,
        syncXid: 2,
        capturedAt: "2026-12-01T00:02:00.000Z",
        deletedAt: null,
      },
      { pinDocument: true },
    );
    expect(store.getSnapshotCacheStats().totalBytes).toBe(300);
    expect(store.getSnapshotCacheStats().autoCachePaused).toBe(true);
    expect(store.getDocumentDownloadState(docArchived)).toBe("downloaded");

    store.setPinnedDocumentId(null);
    expect(store.getDocumentDownloadState(docArchived)).toBe("evicted");
    expect(store.getSnapshotCacheStats().totalBytes).toBe(200);
    expect(store.getSnapshotCacheStats().autoCachePaused).toBe(false);
    store.close();
  });

  test("enforces the snapshot cache cap and autoCachePaused immediately after migrating an oversized pre-B10 cache", async () => {
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const docRead = "55555555-5555-4555-8555-555555555501";
    const docUnreadA = "55555555-5555-4555-8555-555555555502";
    const docUnreadB = "55555555-5555-4555-8555-555555555503";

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
      create table document_snapshots (
        id text primary key,
        space_id text not null,
        document_id text not null,
        markdown_content text not null,
        extracted_with text not null,
        content_hash text not null,
        sync_seq integer not null,
        sync_xid integer not null default 0,
        captured_at text not null,
        deleted_at text
      );
    `);
    driver.run(
      `insert into documents (
         id, space_id, kind, title, reading_status, brain_status, fetch_status,
         reading_progress, sync_seq, sync_xid, updated_at
       ) values
         (?, ?, 'web', 'Old Archived', 'archived', 'none', 'ready', 1, 1, 1, '2026-11-29T00:00:00.000Z'),
         (?, ?, 'web', 'Unread A', 'inbox', 'none', 'ready', 0.1, 2, 1, '2026-11-29T00:01:00.000Z'),
         (?, ?, 'web', 'Unread B', 'inbox', 'none', 'ready', 0.2, 3, 1, '2026-11-29T00:02:00.000Z')`,
      [docRead, spaceId, docUnreadA, spaceId, docUnreadB, spaceId],
    );
    driver.run(
      `insert into document_snapshots (
         id, space_id, document_id, markdown_content, extracted_with,
         content_hash, sync_seq, sync_xid, captured_at
       ) values
         ('snap-old-read', ?, ?, ?, 'defuddle', 'h1', 4, 1, '2026-11-29T00:00:00.000Z'),
         ('snap-unread-a', ?, ?, ?, 'defuddle', 'h2', 5, 1, '2026-11-29T00:01:00.000Z'),
         ('snap-unread-b', ?, ?, ?, 'defuddle', 'h3', 6, 1, '2026-11-29T00:02:00.000Z')`,
      [
        spaceId,
        docRead,
        "r".repeat(100),
        spaceId,
        docUnreadA,
        "a".repeat(150),
        spaceId,
        docUnreadB,
        "b".repeat(150),
      ],
    );

    const store = createLocalSpaceStore(driver, { snapshotCacheCapBytes: 250 });
    store.initSchema();

    expect(store.getDocumentDownloadState(docRead)).toBe("evicted");
    expect(store.getDocumentDownloadState(docUnreadA)).toBe("downloaded");
    expect(store.getDocumentDownloadState(docUnreadB)).toBe("downloaded");
    expect(store.getSnapshotCacheStats().totalBytes).toBe(300);
    expect(store.getSnapshotCacheStats().autoCachePaused).toBe(true);
    store.close();
  });

  test("backfills pre-B10 snapshot UTF-8 byte_size inside SQLite without loading snapshot bodies into JS memory", async () => {
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const docId = "66666666-6666-4666-8666-666666666601";
    const body = "Family 👨‍👩‍👧‍👦 café 東京 🚀";
    const expectedUtf8Bytes = new TextEncoder().encode(body).byteLength;

    const inner = await openAutoSqlite(":memory:");
    inner.exec(`
      create table document_snapshots (
        id text primary key,
        space_id text not null,
        document_id text not null,
        markdown_content text not null,
        extracted_with text not null,
        content_hash text not null,
        sync_seq integer not null,
        sync_xid integer not null default 0,
        captured_at text not null,
        deleted_at text
      );
    `);
    inner.run(
      `insert into document_snapshots (
         id, space_id, document_id, markdown_content, extracted_with,
         content_hash, sync_seq, sync_xid, captured_at, deleted_at
       ) values
         ('snap-utf8-live', ?, ?, ?, 'defuddle', 'h1', 1, 1, '2026-11-29T00:00:00.000Z', null),
         ('snap-utf8-deleted', ?, ?, ?, 'defuddle', 'h2', 2, 1, '2026-11-29T00:01:00.000Z', '2026-11-29T00:02:00.000Z')`,
      [spaceId, docId, body, spaceId, docId, body],
    );

    const observedQueries: string[] = [];
    const spyingDriver = {
      ...inner,
      all(sql: string, params?: readonly (string | number | null)[]) {
        observedQueries.push(sql);
        return inner.all(sql, params);
      },
    };

    const store = createLocalSpaceStore(spyingDriver);
    store.initSchema();

    expect(
      observedQueries.some((q) => q.toLowerCase().includes("markdown_content")),
    ).toBe(false);
    expect(store.getLatestSnapshot(docId)?.byte_size).toBe(expectedUtf8Bytes);
    const deletedRow = inner.all(
      "select byte_size from document_snapshots where id = 'snap-utf8-deleted'",
    )[0];
    expect(
      z.object({ byte_size: z.number() }).parse(deletedRow).byte_size,
    ).toBe(0);
    store.close();
  });

  test("preserves the globally focused reader pin when another Document completes an on-demand Snapshot upsert", async () => {
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const docA = "77777777-7777-4777-8777-777777777701";
    const docB = "77777777-7777-4777-8777-777777777702";

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver, { snapshotCacheCapBytes: 150 });
    store.initSchema();
    store.setActiveSpaceId(spaceId);

    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 3,
      nextCursor: { xid: 1, seq: 3 },
      hasMore: false,
      documents: [
        {
          id: docA,
          spaceId,
          kind: "web",
          title: "Reader A Late Download",
          author: null,
          canonicalUrl: "https://example.com/reader-a",
          readingStatus: "archived",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 1,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: "2026-12-01T00:00:00.000Z",
          deletedAt: null,
        },
        {
          id: docB,
          spaceId,
          kind: "web",
          title: "Reader B Focused",
          author: null,
          canonicalUrl: "https://example.com/reader-b",
          readingStatus: "archived",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 1,
          syncSeq: 2,
          syncXid: 1,
          updatedAt: "2026-12-01T00:01:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "snap-reader-b",
          spaceId,
          documentId: docB,
          markdownContent: "b".repeat(100),
          extractedWith: "defuddle",
          contentHash: "hash-reader-b",
          syncSeq: 3,
          syncXid: 1,
          capturedAt: "2026-12-01T00:01:00.000Z",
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

    store.setPinnedDocumentId(docB);
    store.upsertDocumentSnapshot(
      {
        id: "snap-reader-a",
        spaceId,
        documentId: docA,
        markdownContent: "a".repeat(100),
        extractedWith: "defuddle",
        contentHash: "hash-reader-a",
        syncSeq: 4,
        syncXid: 2,
        capturedAt: "2026-12-01T00:02:00.000Z",
        deletedAt: null,
      },
      { pinDocument: true },
    );

    expect(store.getDocumentDownloadState(docB)).toBe("downloaded");
    expect(store.getDocumentDownloadState(docA)).toBe("downloaded");
    store.close();
  });

  test("reconciles paused caching after applying snapshot tombstones before inserting new snapshots in the same delta", async () => {
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const docHuge = "88888888-8888-4888-8888-888888888801";
    const docFresh = "88888888-8888-4888-8888-888888888802";

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver, { snapshotCacheCapBytes: 250 });
    store.initSchema();
    store.setActiveSpaceId(spaceId);

    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 2,
      nextCursor: { xid: 1, seq: 2 },
      hasMore: false,
      documents: [
        {
          id: docHuge,
          spaceId,
          kind: "web",
          title: "Oversized Unread",
          author: null,
          canonicalUrl: "https://example.com/huge-unread",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: "2026-12-01T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "snap-huge",
          spaceId,
          documentId: docHuge,
          markdownContent: "h".repeat(100),
          extractedWith: "defuddle",
          contentHash: "hash-huge-1",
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

    store.applyDelta({
      cursorXid: 2,
      cursorSeq: 3,
      nextCursor: { xid: 2, seq: 3 },
      hasMore: false,
      documents: [],
      snapshots: [
        {
          id: "snap-huge",
          spaceId,
          documentId: docHuge,
          markdownContent: "h".repeat(300),
          extractedWith: "defuddle",
          contentHash: "hash-huge-2",
          syncSeq: 3,
          syncXid: 2,
          capturedAt: "2026-12-01T00:01:00.000Z",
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
    expect(store.getSnapshotCacheStats().totalBytes).toBe(300);
    expect(store.getSnapshotCacheStats().autoCachePaused).toBe(true);

    store.applyDelta({
      cursorXid: 3,
      cursorSeq: 6,
      nextCursor: { xid: 3, seq: 6 },
      hasMore: false,
      documents: [
        {
          id: docHuge,
          spaceId,
          kind: "web",
          title: "Oversized Unread",
          author: null,
          canonicalUrl: "https://example.com/huge-unread",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 4,
          syncXid: 3,
          updatedAt: "2026-12-01T00:02:00.000Z",
          deletedAt: "2026-12-01T00:02:00.000Z",
        },
        {
          id: docFresh,
          spaceId,
          kind: "web",
          title: "Fresh After Tombstone",
          author: null,
          canonicalUrl: "https://example.com/fresh-after-tombstone",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 5,
          syncXid: 3,
          updatedAt: "2026-12-01T00:02:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "snap-fresh",
          spaceId,
          documentId: docFresh,
          markdownContent: "f".repeat(100),
          extractedWith: "defuddle",
          contentHash: "hash-fresh",
          syncSeq: 6,
          syncXid: 3,
          capturedAt: "2026-12-01T00:02:00.000Z",
          deletedAt: null,
        },
        {
          id: "snap-huge",
          spaceId,
          documentId: docHuge,
          markdownContent: "",
          extractedWith: "defuddle",
          contentHash: "hash-huge-deleted",
          syncSeq: 5,
          syncXid: 3,
          capturedAt: "2026-12-01T00:02:00.000Z",
          deletedAt: "2026-12-01T00:02:00.000Z",
        },
      ],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
    });

    expect(store.getDocumentDownloadState(docFresh)).toBe("downloaded");
    expect(store.getSnapshotCacheStats().totalBytes).toBe(100);
    expect(store.getSnapshotCacheStats().autoCachePaused).toBe(false);
    store.close();
  });

  test("persists knowledge_links deltas, tombstones deleted links, and resets cursor when knowledge_links table is newly added", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-kl");

    store.applyDelta({
      cursorXid: 40,
      cursorSeq: 12,
      nextCursor: { xid: 40, seq: 12 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [
        {
          id: "note-kl-1",
          spaceId: "space-kl",
          title: "Spaced Repetition",
          slug: "spaced-repetition",
          bodyMarkdown: "Links to target.",
          syncSeq: 10,
          syncXid: 40,
          updatedAt: "2026-12-01T10:00:00.000Z",
          deletedAt: null,
        },
      ],
      knowledgeLinks: [
        {
          id: "kl-1",
          spaceId: "space-kl",
          fromType: "note",
          fromId: "note-kl-1",
          toType: "document",
          toId: "doc-kl-1",
          relation: "supports",
          syncSeq: 11,
          syncXid: 40,
          createdAt: "2026-12-01T10:00:01.000Z",
          deletedAt: null,
        },
        {
          id: "kl-2",
          spaceId: "space-kl",
          fromType: "note",
          fromId: "note-kl-2",
          toType: "note",
          toId: "note-kl-1",
          relation: "backlink",
          syncSeq: 12,
          syncXid: 40,
          createdAt: "2026-12-01T10:00:02.000Z",
          deletedAt: null,
        },
      ],
      projects: [],
      projectItems: [],
      captureEvents: [],
    });

    expect(store.getTableRowCounts().knowledgeLinks).toBe(2);
    expect(
      store.listKnowledgeLinks({ fromType: "note", fromId: "note-kl-1" }),
    ).toHaveLength(1);
    expect(
      store.listKnowledgeLinks({ toType: "note", toId: "note-kl-1" }),
    ).toEqual([
      {
        id: "kl-2",
        from_type: "note",
        from_id: "note-kl-2",
        to_type: "note",
        to_id: "note-kl-1",
        relation: "backlink",
        sync_seq: 12,
        created_at: "2026-12-01T10:00:02.000Z",
      },
    ]);

    store.applyDelta({
      cursorXid: 41,
      cursorSeq: 13,
      nextCursor: { xid: 41, seq: 13 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      knowledgeLinks: [
        {
          id: "kl-1",
          spaceId: "space-kl",
          fromType: "note",
          fromId: "note-kl-1",
          toType: "document",
          toId: "doc-kl-1",
          relation: "supports",
          syncSeq: 13,
          syncXid: 41,
          createdAt: "2026-12-01T10:00:01.000Z",
          deletedAt: "2026-12-01T10:01:00.000Z",
        },
      ],
      projects: [],
      projectItems: [],
      captureEvents: [],
    });

    expect(
      store.listKnowledgeLinks({ fromType: "note", fromId: "note-kl-1" }),
    ).toEqual([]);
    expect(store.getSyncCursor()).toEqual({ xid: 41, seq: 13 });

    driver.exec("drop table knowledge_links;");
    store.initSchema();
    expect(store.getSyncCursor()).toEqual({ xid: 0, seq: 0 });
    expect(store.getActiveSpaceId()).toBe("space-kl");

    wipe(store);
    expect(store.getTableRowCounts().knowledgeLinks).toBe(0);
    store.close();
  });

  test("enqueueNoteDraft supersedes unattempted drafts and resolves synced noteId and base revision", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-draft");

    const noteId = "11111111-1111-4111-8111-111111111111";
    store.applyDelta({
      cursorXid: 50,
      cursorSeq: 7,
      nextCursor: { xid: 50, seq: 7 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [
        {
          id: noteId,
          spaceId: "space-draft",
          title: "Evergreen",
          slug: "evergreen",
          bodyMarkdown: "Initial body",
          syncSeq: 7,
          syncXid: 50,
          updatedAt: "2026-12-01T09:00:00.000Z",
          deletedAt: null,
        },
      ],
      knowledgeLinks: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
    });

    expect(store.getNoteById(noteId)?.slug).toBe("evergreen");

    const firstEdit = store.enqueueNoteDraft({
      noteId,
      title: "Evergreen v2",
      slug: "evergreen-v2",
      bodyMarkdown: "Draft one",
      createdAtIso: "2026-12-01T09:05:00.000Z",
    });
    const secondEdit = store.enqueueNoteDraft({
      noteId,
      title: "Evergreen v3",
      slug: "evergreen-v3",
      bodyMarkdown: "Draft two",
      createdAtIso: "2026-12-01T09:06:00.000Z",
    });

    const newNoteFirst = store.enqueueNoteDraft({
      title: "Offline Idea",
      slug: "offline-idea",
      bodyMarkdown: "First pass",
      createdAtIso: "2026-12-01T09:07:00.000Z",
    });
    const newNoteSecond = store.enqueueNoteDraft({
      supersedeOpId: newNoteFirst.clientOpId,
      title: "Offline Idea Updated",
      slug: "offline-idea",
      bodyMarkdown: "Second pass",
      createdAtIso: "2026-12-01T09:08:00.000Z",
    });
    const separateFreshNote = store.enqueueNoteDraft({
      title: "Offline Idea Separate",
      slug: "offline-idea",
      bodyMarkdown: "Separate fresh creation",
      createdAtIso: "2026-12-01T09:09:00.000Z",
    });

    const outbox = store.listOutbox({ spaceId: "space-draft" });
    expect(outbox).toHaveLength(3);
    expect(outbox.map((item) => item.id)).toEqual([
      secondEdit.clientOpId,
      newNoteSecond.clientOpId,
      separateFreshNote.clientOpId,
    ]);
    expect(outbox.some((item) => item.id === firstEdit.clientOpId)).toBe(false);
    expect(outbox.some((item) => item.id === newNoteFirst.clientOpId)).toBe(
      false,
    );

    const parsedExistingOp = z
      .object({
        noteId: z.string(),
        slug: z.string(),
        baseSyncSeq: z.number(),
        baseUpdatedAt: z.string(),
      })
      .parse(JSON.parse(outbox[0]?.payload_json ?? "{}"));
    expect(parsedExistingOp).toEqual({
      noteId,
      slug: "evergreen-v3",
      baseSyncSeq: 7,
      baseUpdatedAt: "2026-12-01T09:00:00.000Z",
    });

    store.applyDelta({
      cursorXid: 55,
      cursorSeq: 9,
      nextCursor: { xid: 55, seq: 9 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [
        {
          id: noteId,
          spaceId: "space-draft",
          title: "Evergreen Remote Update",
          slug: "evergreen-remote",
          bodyMarkdown: "Updated on another device",
          syncSeq: 9,
          syncXid: 55,
          updatedAt: "2026-12-01T10:00:00.000Z",
          deletedAt: null,
        },
      ],
      knowledgeLinks: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
    });

    const thirdEdit = store.enqueueNoteDraft({
      noteId,
      title: "Evergreen v4",
      slug: "evergreen-v4",
      bodyMarkdown: "Draft three after background sync",
      createdAtIso: "2026-12-01T10:05:00.000Z",
    });
    const replacedItem = store.getOutboxItem(thirdEdit.clientOpId);
    const parsedAfterRemote = z
      .object({
        noteId: z.string(),
        slug: z.string(),
        baseSyncSeq: z.number(),
        baseUpdatedAt: z.string(),
      })
      .parse(JSON.parse(replacedItem?.payload_json ?? "{}"));
    expect(parsedAfterRemote).toEqual({
      noteId,
      slug: "evergreen-v4",
      baseSyncSeq: 7,
      baseUpdatedAt: "2026-12-01T09:00:00.000Z",
    });

    const collidingNewNote = store.enqueueNoteDraft({
      title: "New Note Same Slug",
      slug: "evergreen-remote",
      bodyMarkdown: "Should not overwrite cached Note",
      createdAtIso: "2026-12-01T10:06:00.000Z",
    });
    expect(collidingNewNote.noteId).toBeUndefined();
    const collidingItem = store.getOutboxItem(collidingNewNote.clientOpId);
    const parsedColliding = z
      .object({
        kind: z.literal("note.upsert"),
        noteId: z.string().optional(),
        createOnly: z.boolean().optional(),
        slug: z.string(),
      })
      .parse(JSON.parse(collidingItem?.payload_json ?? "{}"));
    expect(parsedColliding).toEqual({
      kind: "note.upsert",
      createOnly: true,
      slug: "evergreen-remote",
    });
    store.close();
  });

  test("rewinds pull cursor once on pre-B13 DB, syncs learning_enrolments/review_events/FSRS recall_cards, and isolates paused Projects [prop:learning-rls-sync]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-b13");
    driver.run(
      "insert or replace into sync_meta (key, value) values ('cursor_xid', '700'), ('cursor_seq', '88')",
    );
    // Simulate a pre-B13 client that has capture_events but lacks learning_enrolments & review_events
    driver.exec("drop table learning_enrolments; drop table review_events;");

    store.initSchema();
    expect(store.getSyncCursor()).toEqual({ xid: 0, seq: 0 });

    const nowIso = "2026-12-01T12:00:00.000Z";
    store.applyDelta({
      cursorXid: 710,
      cursorSeq: 95,
      nextCursor: { xid: 710, seq: 95 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: "hl-paused-only",
          spaceId: "space-b13",
          documentId: null,
          text: "Only in paused project",
          note: null,
          color: null,
          locationStart: null,
          contentHash: "h-po",
          syncSeq: 90,
          syncXid: 710,
          updatedAt: nowIso,
          deletedAt: null,
        },
        {
          id: "hl-shared",
          spaceId: "space-b13",
          documentId: null,
          text: "Shared with active project",
          note: null,
          color: null,
          locationStart: null,
          contentHash: "h-sh",
          syncSeq: 91,
          syncXid: 710,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      recallCards: [
        {
          id: "card-paused-only",
          spaceId: "space-b13",
          highlightId: "hl-paused-only",
          noteId: null,
          mode: "cloze",
          front: "Paused card",
          back: null,
          dueAt: "2026-12-01T08:00:00.000Z",
          stability: 4.5,
          difficulty: 5.1,
          elapsedDays: 2,
          scheduledDays: 4,
          reps: 2,
          lapses: 0,
          state: 2,
          lastReviewAt: "2026-11-29T08:00:00.000Z",
          muted: false,
          syncSeq: 92,
          syncXid: 710,
          createdAt: "2026-11-20T08:00:00.000Z",
          updatedAt: nowIso,
          deletedAt: null,
        },
        {
          id: "card-shared",
          spaceId: "space-b13",
          highlightId: "hl-shared",
          noteId: null,
          mode: "qa",
          front: "Shared card",
          back: "Answer",
          dueAt: "2026-12-01T08:00:00.000Z",
          stability: 3.2,
          difficulty: 4.8,
          elapsedDays: 1,
          scheduledDays: 3,
          reps: 1,
          lapses: 0,
          state: 2,
          lastReviewAt: "2026-11-30T08:00:00.000Z",
          muted: false,
          syncSeq: 93,
          syncXid: 710,
          createdAt: "2026-11-20T08:00:00.000Z",
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      notes: [],
      projects: [
        {
          id: "proj-paused",
          spaceId: "space-b13",
          name: "Paused Project",
          descriptionMarkdown: "",
          status: "active",
          learningPaused: true,
          syncSeq: 90,
          syncXid: 710,
          updatedAt: nowIso,
          deletedAt: null,
        },
        {
          id: "proj-active",
          spaceId: "space-b13",
          name: "Active Project",
          descriptionMarkdown: "",
          status: "active",
          learningPaused: false,
          syncSeq: 90,
          syncXid: 710,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      projectItems: [
        {
          id: "pi-p1",
          spaceId: "space-b13",
          projectId: "proj-paused",
          documentId: null,
          highlightId: "hl-paused-only",
          noteId: null,
          syncSeq: 91,
          syncXid: 710,
          updatedAt: nowIso,
          deletedAt: null,
        },
        {
          id: "pi-p2",
          spaceId: "space-b13",
          projectId: "proj-paused",
          documentId: null,
          highlightId: "hl-shared",
          noteId: null,
          syncSeq: 91,
          syncXid: 710,
          updatedAt: nowIso,
          deletedAt: null,
        },
        {
          id: "pi-a1",
          spaceId: "space-b13",
          projectId: "proj-active",
          documentId: null,
          highlightId: "hl-shared",
          noteId: null,
          syncSeq: 91,
          syncXid: 710,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      learningEnrolments: [
        {
          id: "enr-po",
          spaceId: "space-b13",
          highlightId: "hl-paused-only",
          noteId: null,
          status: "active",
          enrolledAt: nowIso,
          syncSeq: 94,
          syncXid: 710,
          updatedAt: nowIso,
          deletedAt: null,
        },
        {
          id: "enr-sh",
          spaceId: "space-b13",
          highlightId: "hl-shared",
          noteId: null,
          status: "active",
          enrolledAt: nowIso,
          syncSeq: 94,
          syncXid: 710,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      reviewEvents: [
        {
          id: "rev-1",
          spaceId: "space-b13",
          clientEventId: "11111111-1111-4111-8111-111111111111",
          mode: "recall",
          highlightId: "hl-shared",
          noteId: null,
          cardId: "card-shared",
          rating: 3,
          surface: null,
          reviewedAt: "2026-11-30T08:00:00.000Z",
          clientReviewedAt: "2026-11-30T08:00:00.000Z",
          receivedAt: "2026-11-30T08:01:00.000Z",
          durationMs: 1200,
          syncSeq: 95,
          syncXid: 710,
          createdAt: "2026-11-30T08:01:00.000Z",
        },
      ],
    });

    // Re-running initSchema after tables exist must NOT reset cursor again
    store.initSchema();
    expect(store.getSyncCursor()).toEqual({ xid: 710, seq: 95 });

    const due = store.listDueRecallCards(nowIso, 15);
    expect(due.map((c) => c.id)).toEqual(["card-shared"]);
    expect(due[0]?.stability).toBe(3.2);
    expect(due[0]?.difficulty).toBe(4.8);
    expect(due[0]?.created_at).toBe("2026-11-20T08:00:00.000Z");

    expect(store.listLearningEnrolments("active")).toHaveLength(2);
    expect(store.listReviewEvents("card-shared")).toHaveLength(1);
    expect(store.getTableRowCounts().learningEnrolments).toBe(2);
    expect(store.getTableRowCounts().reviewEvents).toBe(1);

    // Enqueueing review.event.record for recall suppresses card-shared offline
    store.enqueueSyncOp(
      {
        clientOpId: "22222222-2222-4222-8222-222222222222",
        kind: "review.event.record",
        event: {
          mode: "recall",
          clientEventId: "22222222-2222-4222-8222-222222222222",
          cardId: "card-shared",
          rating: 3,
          reviewedAt: nowIso,
        },
      },
      { spaceId: "space-b13" },
    );
    expect(store.listDueRecallCards(nowIso, 15)).toEqual([]);

    wipe(store);
    expect(store.getTableRowCounts().learningEnrolments).toBe(0);
    expect(store.getTableRowCounts().reviewEvents).toBe(0);
    store.close();
  });

  test("excludes active enrolled Recall Cards on unread none Documents in listDueRecallCards", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId("space-unread-none");

    const nowIso = "2026-12-01T12:00:00.000Z";
    store.applyDelta({
      cursorSeq: 10,
      cursorXid: 10,
      hasMore: false,
      documents: [
        {
          id: "doc-unread-none",
          spaceId: "space-unread-none",
          kind: "web",
          title: "Unread None Doc",
          author: null,
          canonicalUrl: "https://almetia.test/unread",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          syncXid: 10,
          updatedAt: nowIso,
          deletedAt: null,
        },
        {
          id: "doc-archived-none",
          spaceId: "space-unread-none",
          kind: "web",
          title: "Archived None Doc",
          author: null,
          canonicalUrl: "https://almetia.test/archived",
          readingStatus: "archived",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 1,
          syncSeq: 2,
          syncXid: 10,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [
        {
          id: "hl-unread",
          spaceId: "space-unread-none",
          documentId: "doc-unread-none",
          text: "Unread none highlight",
          note: null,
          color: null,
          locationStart: null,
          contentHash: "hash-u",
          syncSeq: 3,
          syncXid: 10,
          updatedAt: nowIso,
          deletedAt: null,
        },
        {
          id: "hl-archived",
          spaceId: "space-unread-none",
          documentId: "doc-archived-none",
          text: "Archived none highlight",
          note: null,
          color: null,
          locationStart: null,
          contentHash: "hash-a",
          syncSeq: 4,
          syncXid: 10,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      recallCards: [
        {
          id: "card-unread",
          spaceId: "space-unread-none",
          highlightId: "hl-unread",
          noteId: null,
          mode: "cloze",
          front: "Unread card",
          back: null,
          dueAt: "2026-12-01T10:00:00.000Z",
          reps: 0,
          muted: false,
          syncSeq: 5,
          syncXid: 10,
          updatedAt: nowIso,
          deletedAt: null,
        },
        {
          id: "card-archived",
          spaceId: "space-unread-none",
          highlightId: "hl-archived",
          noteId: null,
          mode: "cloze",
          front: "Archived card",
          back: null,
          dueAt: "2026-12-01T10:00:00.000Z",
          reps: 0,
          muted: false,
          syncSeq: 6,
          syncXid: 10,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [
        {
          id: "enrol-unread",
          spaceId: "space-unread-none",
          highlightId: "hl-unread",
          noteId: null,
          status: "active",
          enrolledAt: nowIso,
          syncSeq: 7,
          syncXid: 10,
          updatedAt: nowIso,
          deletedAt: null,
        },
        {
          id: "enrol-archived",
          spaceId: "space-unread-none",
          highlightId: "hl-archived",
          noteId: null,
          status: "active",
          enrolledAt: nowIso,
          syncSeq: 8,
          syncXid: 10,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      reviewEvents: [],
    });

    const due = store.listDueRecallCards(nowIso, 15);
    expect(due.map((c) => c.id)).toEqual(["card-archived"]);
    store.close();
  });

  test("deletes retired passive_resurface cards during initSchema upgrade so backfilled enrolments never resurface stale cards", async () => {
    const driver = await openAutoSqlite(":memory:");
    driver.exec(`
      create table sync_meta (
        key text primary key,
        value text not null
      );
      create table recall_cards (
        id text primary key,
        space_id text not null,
        highlight_id text,
        note_id text,
        mode text not null,
        front text not null,
        back text,
        due_at text not null,
        reps integer not null default 0,
        muted integer not null default 0,
        sync_seq integer not null default 0,
        sync_xid integer not null default 0,
        updated_at text not null,
        deleted_at text
      );
      create table acknowledged_reviews (
        card_id text primary key,
        space_id text not null,
        base_sync_xid integer not null default 0,
        base_sync_seq integer not null default 0,
        reviewed_sync_xid integer,
        reviewed_sync_seq integer,
        acknowledged_at text not null
      );
    `);
    const nowIso = "2026-12-01T12:00:00.000Z";
    driver.run(
      "insert into sync_meta (key, value) values ('active_space_id', 'space-upgrade'), ('cursor_xid', '400'), ('cursor_seq', '80')",
    );
    driver.run(
      `insert into recall_cards (
         id, space_id, highlight_id, note_id, mode, front, back, due_at,
         reps, muted, sync_seq, sync_xid, updated_at, deleted_at
       ) values
         ('card-passive-old', 'space-upgrade', 'hl-1', null, 'passive_resurface', 'Passive quote', null, '2026-12-01T08:00:00.000Z', 2, 0, 10, 400, ?, null),
         ('card-cloze-live', 'space-upgrade', 'hl-1', null, 'cloze', 'Active {{c1::cloze}}', null, '2026-12-01T09:00:00.000Z', 1, 0, 11, 400, ?, null)`,
      [nowIso, nowIso],
    );
    driver.run(
      `insert into acknowledged_reviews (
         card_id, space_id, base_sync_xid, base_sync_seq, acknowledged_at
       ) values ('card-passive-old', 'space-upgrade', 400, 10, ?)`,
      [nowIso],
    );

    const store = createLocalSpaceStore(driver);
    store.initSchema();

    expect(store.getSyncCursor()).toEqual({ xid: 0, seq: 0 });
    expect(store.listRecallCards().map((c) => c.id)).toEqual([
      "card-cloze-live",
    ]);

    store.applyDelta({
      cursorSeq: 90,
      cursorXid: 410,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: "hl-1",
          spaceId: "space-upgrade",
          documentId: null,
          text: "Passive quote",
          note: null,
          color: null,
          locationStart: null,
          contentHash: "hash-upgrade-1",
          syncSeq: 85,
          syncXid: 410,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [
        {
          id: "enrol-backfilled",
          spaceId: "space-upgrade",
          highlightId: "hl-1",
          noteId: null,
          status: "active",
          enrolledAt: nowIso,
          syncSeq: 90,
          syncXid: 410,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      reviewEvents: [],
    });

    expect(store.listDueRecallCards(nowIso, 15).map((c) => c.id)).toEqual([
      "card-cloze-live",
    ]);
    expect(
      driver.all(
        "select card_id from acknowledged_reviews where card_id = 'card-passive-old'",
      ),
    ).toHaveLength(0);
    store.close();
  });

  test("keeps HTTP 402 payment_required outbox ops queued with backoff and flushes them after plan renewal [criterion:B18-GATE-1]", async () => {
    expect(classifyOutboxReply(402, "HTTP 402: Plan lapsed")).toEqual({
      kind: "retry_backoff",
      status: 402,
      reason: "HTTP 402: Plan lapsed",
    });

    const spaceId = "11111111-1111-4111-8111-111111111402";
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(spaceId);

    store.enqueueOutbox("b18-op-402-1", "highlight.standalone.create", {
      text: "Offline quote queued during lapsed trial",
      provenance: "verified",
    });

    const lapsedReport = await flushOutbox({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "token-lapsed",
      nowIso: "2026-12-01T10:00:05.000Z",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            error: "payment_required",
            message: "Your Almetia trial has lapsed.",
          }),
          {
            status: 402,
            headers: { "content-type": "application/json" },
          },
        ),
    });

    expect(lapsedReport).toEqual({
      flushedCount: 0,
      failedCount: 0,
      queuedCount: 1,
      requiresSignIn: false,
    });
    expect(store.listOutbox({ status: "failed" })).toHaveLength(0);
    const queuedAfter402 = store.listOutbox({ status: "queued" });
    expect(queuedAfter402).toHaveLength(1);
    expect(queuedAfter402[0]?.status).toBe("queued");
    expect(queuedAfter402[0]?.error_reason).toContain("402");

    const renewedReport = await flushOutbox({
      store,
      apiBaseUrl: "http://api.local",
      authToken: "token-pro",
      nowIso: "2026-12-01T10:05:00.000Z",
      fetchFn: async (_input, init) => {
        const parsed = z
          .object({ ops: z.array(z.object({ clientOpId: z.string() })) })
          .parse(JSON.parse(String(init?.body ?? "{}")));
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: "highlight.standalone.create",
              status: "applied",
              replayed: false,
              entityId: "99999999-9999-4999-8999-999999999402",
            })),
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
    });

    expect(renewedReport).toEqual({
      flushedCount: 1,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    });
    expect(store.listOutbox()).toHaveLength(0);
    expect(store.listOutbox({ status: "failed" })).toHaveLength(0);
    store.close();
  });

  test("accounts for Document Media bytes within LRU cap, evicts unshared media paths with their Document, and preserves aspect ratio metadata [criterion:B08-SQLITE-1] [prop:b08-sqlite-media-lru] [control:b08-sqlite-media-lru]", async () => {
    const spaceId = "11111111-1111-4111-8111-111111111808";
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver, { snapshotCacheCapBytes: 320 });
    store.initSchema();
    store.setActiveSpaceId(spaceId);

    const t1 = "2026-12-08T10:00:00.000Z";
    const t2 = "2026-12-08T10:05:00.000Z";
    store.applyDelta({
      cursorSeq: 2,
      cursorXid: 10,
      hasMore: false,
      documents: [
        {
          id: "doc-old-media",
          spaceId,
          kind: "web",
          title: "Archived with Diagrams",
          author: null,
          canonicalUrl: "https://almetia.test/old-media",
          readingStatus: "archived",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 1,
          syncSeq: 1,
          syncXid: 10,
          updatedAt: t1,
          deletedAt: null,
        },
        {
          id: "doc-new-media",
          spaceId,
          kind: "web",
          title: "Fresh Reading",
          author: null,
          canonicalUrl: "https://almetia.test/new-media",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0.2,
          syncSeq: 2,
          syncXid: 10,
          updatedAt: t2,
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

    store.upsertDocumentSnapshot(
      {
        id: "snap-old-media",
        spaceId,
        documentId: "doc-old-media",
        markdownContent: "A".repeat(50),
        extractedWith: "defuddle",
        contentHash: "hash-old",
        syncSeq: 3,
        syncXid: 10,
        capturedAt: t1,
        deletedAt: null,
      },
      { nowIso: t1, pinDocument: false },
    );
    store.upsertDocumentMediaCache(
      {
        documentId: "doc-old-media",
        mediaId: "media-exclusive",
        spaceId,
        localPath: "/cache/media-exclusive.png",
        mimeType: "image/png",
        byteSize: 150,
        width: 1272,
        height: 736,
      },
      { nowIso: t1, pinDocument: false },
    );
    store.upsertDocumentMediaCache(
      {
        documentId: "doc-old-media",
        mediaId: "media-shared",
        spaceId,
        localPath: "/cache/media-shared.png",
        mimeType: "image/png",
        byteSize: 60,
        width: 800,
        height: 400,
      },
      { nowIso: t1, pinDocument: false },
    );

    expect(store.getSnapshotCacheStats().mediaBytes).toBe(210);
    expect(store.getSnapshotCacheStats().totalBytes).toBe(260);

    store.upsertDocumentSnapshot(
      {
        id: "snap-new-media",
        spaceId,
        documentId: "doc-new-media",
        markdownContent: "B".repeat(50),
        extractedWith: "defuddle",
        contentHash: "hash-new",
        syncSeq: 4,
        syncXid: 10,
        capturedAt: t2,
        deletedAt: null,
      },
      { nowIso: t2 },
    );
    const sharedReport = store.upsertDocumentMediaCache(
      {
        documentId: "doc-new-media",
        mediaId: "media-shared",
        spaceId,
        localPath: "/cache/media-shared.png",
        mimeType: "image/png",
        byteSize: 60,
        width: 800,
        height: 400,
      },
      { nowIso: t2 },
    );
    expect(sharedReport.evictedDocumentIds).toEqual([]);
    expect(store.getSnapshotCacheStats().totalBytes).toBe(310);

    const report = store.upsertDocumentMediaCache(
      {
        documentId: "doc-new-media",
        mediaId: "media-fresh",
        spaceId,
        localPath: "/cache/media-fresh.png",
        mimeType: "image/png",
        byteSize: 40,
        width: 640,
        height: 360,
      },
      { nowIso: t2 },
    );

    expect(report.evictedDocumentIds).toEqual(["doc-old-media"]);
    expect(report.evictedMediaPaths).toEqual(["/cache/media-exclusive.png"]);
    expect(store.getSnapshotCacheStats().mediaBytes).toBe(100);
    expect(store.getSnapshotCacheStats().totalBytes).toBe(150);

    const oldMedia = store.listDocumentMedia("doc-old-media");
    const evictedExclusive = oldMedia.find(
      (item) => item.media_id === "media-exclusive",
    );
    expect(evictedExclusive?.local_path).toBeNull();
    expect(evictedExclusive?.evicted_at).toBe(t2);
    expect(evictedExclusive?.width).toBe(1272);
    expect(evictedExclusive?.height).toBe(736);

    const newMedia = store.listDocumentMedia("doc-new-media");
    expect(
      newMedia.find((item) => item.media_id === "media-shared")?.local_path,
    ).toBe("/cache/media-shared.png");
    expect(
      newMedia.find((item) => item.media_id === "media-fresh")?.local_path,
    ).toBe("/cache/media-fresh.png");
    store.close();
  });

  test("deduplicates shared local_path bytes across mediaIds and reclaims orphaned media when a Document is tombstoned", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver, { snapshotCacheCapBytes: 800 });
    store.initSchema();

    const spaceId = "space-media-reclaim";
    const t1 = "2026-12-08T10:00:00.000Z";
    const t2 = "2026-12-08T10:05:00.000Z";

    store.applyDelta({
      cursorXid: 10,
      cursorSeq: 1,
      hasMore: false,
      documents: [
        {
          id: "doc-tomb",
          spaceId,
          kind: "web",
          title: "Tombstone Me",
          author: null,
          canonicalUrl: "https://example.com/tomb",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          syncXid: 10,
          updatedAt: t1,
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

    store.upsertDocumentSnapshot(
      {
        id: "snap-tomb",
        spaceId,
        documentId: "doc-tomb",
        markdownContent: "A".repeat(40),
        extractedWith: "defuddle",
        contentHash: "hash-tomb",
        syncSeq: 2,
        syncXid: 10,
        capturedAt: t1,
        deletedAt: null,
      },
      { nowIso: t1 },
    );
    store.upsertDocumentMediaCache(
      {
        documentId: "doc-tomb",
        mediaId: "media-a",
        spaceId,
        localPath: "/cache/shared-by-hash.png",
        mimeType: "image/png",
        byteSize: 600,
        width: 800,
        height: 400,
      },
      { nowIso: t1 },
    );
    store.upsertDocumentMediaCache(
      {
        documentId: "doc-tomb",
        mediaId: "media-b",
        spaceId,
        localPath: "/cache/shared-by-hash.png",
        mimeType: "image/png",
        byteSize: 600,
        width: 800,
        height: 400,
      },
      { nowIso: t1 },
    );

    expect(store.getSnapshotCacheStats().mediaBytes).toBe(600);
    expect(store.getSnapshotCacheStats().autoCachePaused).toBe(false);

    store.applyDelta({
      cursorXid: 11,
      cursorSeq: 3,
      hasMore: false,
      documents: [
        {
          id: "doc-tomb",
          spaceId,
          kind: "web",
          title: "Tombstone Me",
          author: null,
          canonicalUrl: "https://example.com/tomb",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 3,
          syncXid: 11,
          updatedAt: t2,
          deletedAt: t2,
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

    const reclaimReport = store.evictSnapshotsToCap({ nowIso: t2 });
    expect(reclaimReport.evictedMediaPaths).toEqual([
      "/cache/shared-by-hash.png",
    ]);
    expect(store.listPendingMediaDeletes()).toEqual([
      "/cache/shared-by-hash.png",
    ]);
    store.acknowledgeMediaDeletes(["/cache/shared-by-hash.png"]);
    expect(store.listPendingMediaDeletes()).toEqual([]);
    expect(store.getSnapshotCacheStats().mediaBytes).toBe(0);
    expect(store.getSnapshotCacheStats().autoCachePaused).toBe(false);

    const underCapDriver = await openAutoSqlite(":memory:");
    const underCapStore = createLocalSpaceStore(underCapDriver, {
      snapshotCacheCapBytes: 100_000,
    });
    underCapStore.initSchema();
    underCapStore.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      hasMore: false,
      documents: [
        {
          id: "doc-under",
          spaceId,
          kind: "web",
          title: "Under Cap Doc",
          author: null,
          canonicalUrl: "https://example.com/under",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: t1,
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
    underCapStore.upsertDocumentSnapshot(
      {
        id: "snap-under",
        spaceId,
        documentId: "doc-under",
        markdownContent: "Under cap content",
        extractedWith: "defuddle",
        contentHash: "hash-under",
        syncSeq: 2,
        syncXid: 1,
        capturedAt: t1,
        deletedAt: null,
      },
      { nowIso: t1 },
    );
    underCapStore.upsertDocumentMediaCache(
      {
        documentId: "doc-under",
        mediaId: "media-under",
        spaceId,
        localPath: "/cache/under-v1.png",
        mimeType: "image/png",
        byteSize: 500,
        width: 200,
        height: 100,
      },
      { nowIso: t1 },
    );
    const replaceReport = underCapStore.upsertDocumentMediaCache(
      {
        documentId: "doc-under",
        mediaId: "media-under",
        spaceId,
        localPath: "/cache/under-v2.png",
        mimeType: "image/png",
        byteSize: 500,
        width: 200,
        height: 100,
      },
      { nowIso: t2 },
    );
    expect(replaceReport.evictedMediaPaths).toEqual(["/cache/under-v1.png"]);
    expect(underCapStore.listPendingMediaDeletes()).toEqual([
      "/cache/under-v1.png",
    ]);
    underCapStore.acknowledgeMediaDeletes(["/cache/under-v1.png"]);

    underCapStore.applyDelta({
      cursorXid: 2,
      cursorSeq: 3,
      hasMore: false,
      documents: [
        {
          id: "doc-under",
          spaceId,
          kind: "web",
          title: "Under Cap Doc",
          author: null,
          canonicalUrl: "https://example.com/under",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 3,
          syncXid: 2,
          updatedAt: t2,
          deletedAt: t2,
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
    expect(underCapStore.listPendingMediaDeletes()).toEqual([
      "/cache/under-v2.png",
    ]);
    expect(
      underCapStore.listDocumentMedia("doc-under")[0]?.local_path,
    ).toBeNull();
    underCapStore.close();

    store.applyDelta({
      cursorXid: 12,
      cursorSeq: 4,
      hasMore: false,
      documents: [
        {
          id: "doc-auto-evict",
          spaceId,
          kind: "web",
          title: "Archived With Media",
          author: null,
          canonicalUrl: "https://example.com/archived",
          readingStatus: "archived",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 1,
          syncSeq: 4,
          syncXid: 12,
          updatedAt: t2,
          deletedAt: null,
        },
        {
          id: "doc-incoming",
          spaceId,
          kind: "web",
          title: "Incoming Unread",
          author: null,
          canonicalUrl: "https://example.com/incoming",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 5,
          syncXid: 12,
          updatedAt: t2,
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
    store.upsertDocumentSnapshot(
      {
        id: "snap-auto-evict",
        spaceId,
        documentId: "doc-auto-evict",
        markdownContent: "X".repeat(100),
        extractedWith: "defuddle",
        contentHash: "hash-auto-evict",
        syncSeq: 6,
        syncXid: 12,
        capturedAt: t2,
        deletedAt: null,
      },
      { nowIso: t2, pinDocument: false },
    );
    store.upsertDocumentMediaCache(
      {
        documentId: "doc-auto-evict",
        mediaId: "media-auto",
        spaceId,
        localPath: "/cache/auto-evicted.png",
        mimeType: "image/png",
        byteSize: 600,
        width: 400,
        height: 200,
      },
      { nowIso: t2, pinDocument: false },
    );

    store.applyDelta({
      cursorXid: 13,
      cursorSeq: 7,
      hasMore: false,
      documents: [],
      snapshots: [
        {
          id: "snap-incoming",
          spaceId,
          documentId: "doc-incoming",
          markdownContent: "Y".repeat(200),
          extractedWith: "defuddle",
          contentHash: "hash-incoming",
          syncSeq: 7,
          syncXid: 13,
          capturedAt: t2,
          deletedAt: null,
        },
      ],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
      reviewEvents: [],
    });

    expect(store.listPendingMediaDeletes()).toEqual([
      "/cache/auto-evicted.png",
    ]);
    expect(store.evictSnapshotsToCap({ nowIso: t2 }).evictedMediaPaths).toEqual(
      ["/cache/auto-evicted.png"],
    );
    store.upsertDocumentMediaCache(
      {
        documentId: "doc-incoming",
        mediaId: "media-auto-reused",
        spaceId,
        localPath: "/cache/auto-evicted.png",
        mimeType: "image/png",
        byteSize: 500,
        width: 400,
        height: 200,
      },
      { nowIso: t2 },
    );
    expect(store.listPendingMediaDeletes()).toEqual([]);
    store.close();
  });

  test("returns document metadata fields and searches local Space safely excluding discarded docs [control:b13-sqlite-search] [criterion:B13-DATA-1]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    const spaceId = "space-search-1";
    const t1 = "2026-12-09T10:00:00.000Z";
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      hasMore: false,
      documents: [
        {
          id: "doc-live",
          spaceId,
          kind: "newsletter",
          title: "100% Pure Functions",
          author: "Ada",
          canonicalUrl: "https://example.com/pure",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0.2,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: t1,
          deletedAt: null,
        },
        {
          id: "doc-discarded",
          spaceId,
          kind: "web",
          title: "100% Discarded Draft",
          author: "Ada",
          canonicalUrl: "https://example.com/discarded",
          readingStatus: "discarded",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 2,
          syncXid: 1,
          updatedAt: t1,
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [
        {
          id: "hl-1",
          spaceId,
          documentId: "doc-live",
          text: "Keep 100% pure core logic.",
          note: "Great insight",
          color: "amber",
          locationStart: "0",
          contentHash: "hash-hl-1",
          provenance: "document",
          attributedTo: null,
          attributedWork: null,
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          syncSeq: 3,
          syncXid: 1,
          updatedAt: t1,
          deletedAt: null,
        },
      ],
      recallCards: [],
      notes: [
        {
          id: "note-1",
          spaceId,
          title: "Functional Core",
          slug: "functional-core",
          bodyMarkdown: "100% pure boundaries.",
          syncSeq: 4,
          syncXid: 1,
          updatedAt: t1,
          deletedAt: null,
        },
      ],
      projects: [
        {
          id: "proj-1",
          spaceId,
          name: "100% Offline",
          descriptionMarkdown: "Local SQLite parity",
          status: "active",
          learningPaused: false,
          syncSeq: 5,
          syncXid: 1,
          updatedAt: t1,
          deletedAt: null,
        },
      ],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
      reviewEvents: [],
    });

    const doc = store.getDocumentById("doc-live");
    expect(doc?.kind).toBe("newsletter");
    expect(doc?.canonical_url).toBe("https://example.com/pure");
    expect(doc?.fetch_status).toBe("ready");
    expect(store.listProjects()[0]?.updated_at).toBe(t1);

    const percentHits = store.searchLocalSpace("100%");
    expect(percentHits.documents.map((d) => d.id)).toEqual(["doc-live"]);
    expect(percentHits.highlights.map((h) => h.id)).toEqual(["hl-1"]);
    expect(percentHits.notes.map((n) => n.id)).toEqual(["note-1"]);
    expect(percentHits.projects.map((p) => p.id)).toEqual(["proj-1"]);

    const underscoreHits = store.searchLocalSpace("100_");
    expect(underscoreHits.documents).toEqual([]);
    expect(underscoreHits.highlights).toEqual([]);
    expect(underscoreHits.notes).toEqual([]);
    expect(underscoreHits.projects).toEqual([]);

    expect(store.searchLocalSpace("   ")).toEqual({
      documents: [],
      highlights: [],
      notes: [],
      projects: [],
    });

    const mediaId = "99999999-9999-4999-8999-999999999999";
    store.upsertDocumentSnapshot(
      {
        id: "snap-live-1",
        spaceId,
        documentId: "doc-live",
        markdownContent: `![Diagram](almetia-media:${mediaId})`,
        extractedWith: "defuddle",
        contentHash: "snap-hash-live-1",
        syncSeq: 6,
        syncXid: 1,
        capturedAt: t1,
        deletedAt: null,
      },
      { nowIso: t1, pinDocument: true },
    );
    store.upsertDocumentMediaCache(
      {
        documentId: "doc-live",
        mediaId,
        spaceId,
        localPath: "file:///cache/live.png",
        mimeType: "image/png",
        byteSize: 120,
        width: 100,
        height: 80,
      },
      { nowIso: t1, pinDocument: true },
    );
    expect(store.getCachedMediaPathById(mediaId)).toBe(
      "file:///cache/live.png",
    );
    expect(store.getCachedMediaPathById(mediaId.toUpperCase())).toBe(
      "file:///cache/live.png",
    );
    expect(store.hasLiveMediaPathReference("file:///cache/live.png")).toBe(
      true,
    );
    expect(store.hasLiveMediaPathReference("file:///cache/missing.png")).toBe(
      false,
    );
    expect(store.getCachedMediaPathById("missing-media-id")).toBeNull();

    store.close();
  });
});

describe("Keep offline", () => {
  const spaceId = "offline";
  const nowIso = "2026-12-14T10:00:00Z";
  const documents = ["a", "b"].map((id) => ({
    id,
    spaceId,
    kind: "book",
    title: "Archive",
    author: null,
    canonicalUrl: null,
    readingStatus: id === "a" ? "archived" : "later",
    readingProgress: id === "a" ? 0 : 0.9,
    brainStatus: "reference",
    fetchStatus: "ready",
    syncSeq: 1,
    updatedAt: nowIso,
    deletedAt: null,
  }));
  const page = {
    documents,
    snapshots: documents.map(({ id }) => ({
      id,
      spaceId,
      documentId: id,
      markdownContent: "voyage",
      extractedWith: "test",
      contentHash: id,
      syncSeq: 1,
      capturedAt: nowIso,
      deletedAt: null,
    })),
    cursorSeq: 1,
    hasMore: false,
    highlights: [],
    notes: [],
    recallCards: [],
  } satisfies SyncDeltaPayload;
  const media = {
    spaceId,
    mediaId: "map",
    localPath: "/cache/map",
    mimeType: "image/png",
    byteSize: 50,
  };

  test("pins survive restart and release a shared file only on final eviction [criterion:CACHE-1] [criterion:CACHE-2] [control:reading-s1-pins] [prop:reading-s1-local]", async () => {
    const driver = await openAutoSqlite(":memory:");
    let fail = false;
    const store = createLocalSpaceStore({
      ...driver,
      run(sql, params) {
        driver.run(sql, params);
        if (fail && sql.includes("insert into evicted_snapshots"))
          throw new Error("eviction failed");
      },
    });
    store.initSchema();
    store.applyDelta(page);
    const capBytes = 500 * 1024 * 1024;
    for (const documentId of ["a", "b"])
      store.pinDocumentOffline(documentId, spaceId, nowIso);
    for (const documentId of ["a", "b"])
      store.upsertDocumentMediaCache(
        { ...media, documentId, byteSize: capBytes, storageRoot: "document" },
        { pinDocument: false },
      );
    const reopened = createLocalSpaceStore(driver);
    reopened.initSchema();
    expect(reopened.listPinnedOfflineDocumentIds(spaceId)).toEqual(["a", "b"]);
    expect(reopened.listPinnedOfflineDocumentIds("other")).toEqual([]);
    expect(reopened.getCacheBreakdown(spaceId)).toEqual({
      totalBytes: capBytes + 12,
      pinnedBytes: capBytes + 12,
      unpinnedBytes: 0,
      pinnedCount: 2,
      autoCachePaused: true,
      capBytes,
    });
    expect(reopened.getCacheBreakdown("other").totalBytes).toBe(0);
    expect(reopened.evictSnapshotsToCap().evictedDocumentIds).toEqual([]);
    fail = true;
    expect(() => store.unpinDocumentOffline("a", nowIso)).toThrow(
      "eviction failed",
    );
    expect(store.isDocumentPinnedOffline("a")).toBe(true);
    expect(store.getLatestSnapshot("a")?.markdown_content).toBe("voyage");
    fail = false;
    store.unpinDocumentOffline("a", nowIso);
    expect(store.isDocumentPinnedOffline("a")).toBe(false);
    expect(
      store
        .searchLocalLibrary({ spaceId, query: "voyage" })
        .map((hit) => hit.id),
    ).toEqual(["b"]);
    expect(store.listPendingMediaDeletes()).toEqual([]);
    expect(store.listAllLiveMediaPaths()).toEqual([media.localPath]);
    store.unpinDocumentOffline("b", nowIso);
    expect(store.listPendingMediaDeletes()).toEqual([media.localPath]);
    expect(store.listAllLiveMediaPaths()).toEqual([]);
    expect(store.getCacheBreakdown()).toEqual({
      totalBytes: 0,
      pinnedBytes: 0,
      unpinnedBytes: 0,
      pinnedCount: 0,
      autoCachePaused: false,
      capBytes,
    });
    store.close();
  });

  test("migrates cache paths, switches roots, and reclaims only the last reference [criterion:CACHE-2] [control:reading-s1-media]", async () => {
    const driver = await openAutoSqlite(":memory:");
    driver.exec(`create table document_media_cache (
      document_id text not null,media_id text not null,space_id text not null,
      local_path text,mime_type text not null,byte_size integer not null,
      width integer,height integer,evicted_at text,last_accessed_at text not null,
      primary key(document_id,media_id));
      insert into document_media_cache values ('a','map','offline','/cache/map','image/png',50,null,null,null,'today');`);
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.applyDelta(page);
    expect(store.listDocumentMedia("a")[0]?.storage_root).toBe("cache");
    store.upsertDocumentMediaCache({ ...media, documentId: "b" });
    store.pinDocumentOffline("a", spaceId);
    expect(store.getCacheBreakdown().pinnedBytes).toBe(56);
    expect(store.getCacheBreakdown().unpinnedBytes).toBe(6);
    const move = {
      mediaId: "map",
      localPath: "/document/map",
      storageRoot: "document",
      nowIso,
    } as const;
    store.updateDocumentMediaPath({ ...move, documentId: "a", byteSize: 51 });
    expect(store.listDocumentMedia("a")[0]).toMatchObject({
      local_path: move.localPath,
      storage_root: "document",
      byte_size: 51,
    });
    store.upsertDocumentMediaCache({
      ...media,
      documentId: "a",
      localPath: move.localPath,
      byteSize: 51,
    });
    expect(store.listDocumentMedia("a")[0]?.storage_root).toBe("document");
    expect(driver.all("select local_path from pending_media_deletes")).toEqual(
      [],
    );
    expect(store.listPendingMediaDeletes()).toEqual([]);
    expect(store.listAllLiveMediaPaths()).toEqual([
      media.localPath,
      move.localPath,
    ]);
    store.updateDocumentMediaPath({ ...move, documentId: "b" });
    expect(store.listPendingMediaDeletes()).toEqual([media.localPath]);
    expect(driver.all("select local_path from pending_media_deletes")).toEqual([
      { local_path: media.localPath },
    ]);
    expect(store.listDocumentMedia("b")[0]?.byte_size).toBe(50);
    for (const id of ["a", "b"]) {
      store.applyDelta({
        ...page,
        documents: documents
          .filter((doc) => doc.id === id)
          .map((doc) => ({ ...doc, syncSeq: 2, deletedAt: nowIso })),
        snapshots: [],
      });
      expect(store.listPendingMediaDeletes()).toEqual(
        id === "a" ? [media.localPath] : [media.localPath, move.localPath],
      );
    }
    expect(store.listPinnedOfflineDocumentIds()).toEqual([]);
    store.close();
  });

  test("rolls back both storage roots, pins and search together on failed wipe [criterion:CACHE-1] [criterion:CACHE-2] [control:reading-s1-wipe]", async () => {
    const driver = await openAutoSqlite(":memory:");
    let fail = false;
    const store = createLocalSpaceStore({
      ...driver,
      run(sql, params) {
        driver.run(sql, params);
        if (fail && sql === "delete from sync_meta")
          throw new Error("wipe failed");
      },
    });
    store.initSchema();
    store.applyDelta(page);
    store.upsertDocumentMediaCache({ ...media, documentId: "a" });
    store.updateDocumentMediaPath({
      documentId: "a",
      mediaId: "map",
      localPath: "/document/map",
      storageRoot: "document",
    });
    store.pinDocumentOffline("a", spaceId);
    store.upsertDocumentMediaCache({
      ...media,
      documentId: "b",
      localPath: "/cache/other",
    });
    fail = true;
    expect(() => store.wipe()).toThrow("wipe failed");
    expect(store.getCursor()).toBe(1);
    expect(store.listPinnedOfflineDocumentIds()).toEqual(["a"]);
    expect(store.listPendingMediaDeletes()).toEqual([media.localPath]);
    expect(store.listAllLiveMediaPaths()).toEqual([
      "/cache/other",
      "/document/map",
    ]);
    expect(store.searchLocalLibrary({ spaceId, query: "voyage" })).toHaveLength(
      2,
    );
    fail = false;
    store.wipe();
    expect(store.getCursor()).toBe(0);
    expect(store.listPinnedOfflineDocumentIds()).toEqual([]);
    expect(store.listPendingMediaDeletes()).toEqual([]);
    expect(store.listAllLiveMediaPaths()).toEqual([]);
    expect(
      store.searchLocalLibrary({
        spaceId,
        query: "voyage",
        includeDiscarded: true,
      }),
    ).toEqual([]);
    store.close();
  });

  test("rejects omitted storageRoot cache inserts on offline-pinned Documents [criterion:CACHE-3]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.applyDelta(page);
    store.pinDocumentOffline("a", spaceId, nowIso);
    store.upsertDocumentMediaCache({ ...media, documentId: "a" });
    expect(store.listDocumentMedia("a")).toEqual([]);
    store.upsertDocumentMediaCache({
      ...media,
      documentId: "a",
      localPath: "/document/map",
      storageRoot: "document",
    });
    expect(store.listDocumentMedia("a")[0]?.storage_root).toBe("document");
    store.close();
  });

  test("bumps revision across sibling rows sharing a repaired local media path [criterion:CACHE-3] [criterion:CACHE-4]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.applyDelta(page);
    const sharedPath = "/document/shared-map";
    store.upsertDocumentMediaCache({
      ...media,
      documentId: "a",
      localPath: sharedPath,
      storageRoot: "document",
    });
    store.upsertDocumentMediaCache({
      ...media,
      documentId: "b",
      localPath: sharedPath,
      storageRoot: "document",
    });
    store.pinDocumentOffline("a", spaceId, nowIso);
    store.pinDocumentOffline("b", spaceId, nowIso);

    const revABeforeUpsert = store.listDocumentMedia("a")[0]?.revision ?? 0;
    store.upsertDocumentMediaCache({
      ...media,
      documentId: "b",
      localPath: sharedPath,
      storageRoot: "document",
    });
    const revAAfterUpsert = store.listDocumentMedia("a")[0]?.revision ?? 0;
    expect(revAAfterUpsert).toBeGreaterThan(revABeforeUpsert);

    store.markDocumentMediaMissingOnDisk(
      "a",
      [
        {
          mediaId: media.mediaId,
          expectedLocalPath: sharedPath,
          expectedRevision: revABeforeUpsert,
        },
      ],
      nowIso,
    );
    expect(store.listDocumentMedia("a")[0]?.local_path).toBe(sharedPath);
    expect(store.listDocumentMedia("a")[0]?.evicted_at).toBeNull();

    store.upsertDocumentMediaCache({
      ...media,
      documentId: "b",
      mediaId: "map-2",
      localPath: "/cache/temp-map",
      storageRoot: "document",
    });
    const revABeforePathUpdate = store.listDocumentMedia("a")[0]?.revision ?? 0;
    expect(
      store.updateDocumentMediaPath({
        documentId: "b",
        mediaId: "map-2",
        localPath: sharedPath,
        storageRoot: "document",
        nowIso,
      }),
    ).toBe(true);
    expect(store.listDocumentMedia("a")[0]?.revision ?? 0).toBeGreaterThan(
      revABeforePathUpdate,
    );
    store.close();
  });

  test("lists all live media rows in a space ordered durable-first without cross-space leakage [criterion:CACHE-3] [criterion:CACHE-4]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.applyDelta(page);
    store.upsertDocumentMediaCache(
      {
        ...media,
        documentId: "a",
        localPath: "/cache/map",
        storageRoot: "cache",
      },
      { nowIso: "2026-04-12T00:00:02.000Z" },
    );
    store.upsertDocumentMediaCache(
      {
        ...media,
        documentId: "b",
        localPath: "/document/map",
        storageRoot: "document",
      },
      { nowIso: "2026-04-12T00:00:01.000Z" },
    );
    const listed = store.listLiveMediaInSpace(spaceId, media.mediaId);
    expect(listed.map((row) => [row.document_id, row.storage_root])).toEqual([
      ["b", "document"],
      ["a", "cache"],
    ]);
    expect(store.listLiveMediaInSpace("other-space", media.mediaId)).toEqual(
      [],
    );
    store.close();
  });

  test("distinguishes live, deleted, detached, and unknown Highlights per Document and Space [criterion:SEARCH-6]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.applyDelta({
      ...page,
      highlights: [
        {
          id: "hl-live",
          spaceId,
          documentId: "a",
          text: "Live quote",
          note: null,
          color: "amber",
          locationStart: null,
          contentHash: "hash-live",
          anchor: null,
          syncSeq: 2,
          syncXid: 1,
          updatedAt: "2026-04-12T00:00:01.000Z",
          deletedAt: null,
        },
        {
          id: "hl-deleted",
          spaceId,
          documentId: "a",
          text: "Deleted quote",
          note: null,
          color: "amber",
          locationStart: null,
          contentHash: "hash-deleted",
          anchor: null,
          syncSeq: 3,
          syncXid: 1,
          updatedAt: "2026-04-12T00:00:02.000Z",
          deletedAt: "2026-04-12T00:00:02.000Z",
        },
        {
          id: "hl-detached",
          spaceId,
          documentId: null,
          text: "Standalone quote",
          note: null,
          color: "amber",
          locationStart: null,
          contentHash: "hash-detached",
          anchor: null,
          syncSeq: 4,
          syncXid: 1,
          updatedAt: "2026-04-12T00:00:03.000Z",
          deletedAt: null,
        },
      ],
    });
    expect(store.getHighlightDocumentPresence("hl-live", "a", spaceId)).toBe(
      "live",
    );
    expect(store.getHighlightDocumentPresence("hl-live", "b", spaceId)).toBe(
      "detached",
    );
    expect(store.getHighlightDocumentPresence("hl-deleted", "a", spaceId)).toBe(
      "deleted",
    );
    expect(
      store.getHighlightDocumentPresence("hl-detached", "a", spaceId),
    ).toBe("detached");
    expect(
      store.getHighlightDocumentPresence("hl-uncached", "a", spaceId),
    ).toBe("unknown");
    expect(
      store.getHighlightDocumentPresence("hl-deleted", "a", "other-space"),
    ).toBe("unknown");
    store.close();
  });

  test("migrates legacy pending_media_deletes and records Space-scoped provenance on path switch [criterion:CACHE-4]", async () => {
    const driver = await openAutoSqlite(":memory:");
    driver.exec(
      "create table pending_media_deletes (local_path text primary key, queued_at text not null)",
    );
    driver.run(
      "insert into pending_media_deletes (local_path, queued_at) values (?, ?)",
      ["/cache/legacy.png", "2026-04-11T00:00:00.000Z"],
    );
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.applyDelta(page);
    store.upsertDocumentMediaCache(
      {
        ...media,
        documentId: "a",
        localPath: "/cache/map",
        storageRoot: "cache",
      },
      { nowIso: "2026-04-12T00:00:01.000Z" },
    );
    expect(
      store.updateDocumentMediaPath({
        documentId: "a",
        mediaId: media.mediaId,
        localPath: "/document/map",
        storageRoot: "document",
        nowIso: "2026-04-12T00:00:02.000Z",
      }),
    ).toBe(true);
    const entries = store.listPendingMediaDeleteEntries();
    expect(entries.map((entry) => entry.local_path)).toEqual([
      "/cache/legacy.png",
      "/cache/map",
    ]);
    expect(entries[0]?.space_id).toBeNull();
    const byMedia = store.listPendingMediaDeletesForMedia(
      spaceId,
      media.mediaId,
    );
    expect(byMedia).toHaveLength(1);
    expect(byMedia[0]?.local_path).toBe("/cache/map");
    expect(byMedia[0]?.storage_root).toBe("cache");
    expect(byMedia[0]?.byte_size).toBe(media.byteSize);
    const firstSeq = byMedia[0]?.entry_seq ?? 0;
    expect(firstSeq).toBeGreaterThan(0);
    expect(store.getPendingMediaDeleteEntrySeq("/cache/map")).toBe(firstSeq);
    expect(store.getMediaPathDeleteGuardState("/cache/map")).toEqual({
      kind: "pending",
      entrySeq: firstSeq,
    });
    expect(store.getMediaPathDeleteGuardState("/document/map")).toEqual({
      kind: "live",
    });
    expect(store.getMediaPathDeleteGuardState("/cache/unknown")).toEqual({
      kind: "untracked",
    });
    store.upsertDocumentMediaCache(
      {
        ...media,
        documentId: "b",
        localPath: "/cache/map",
        storageRoot: "cache",
      },
      { nowIso: "2026-04-12T00:00:03.000Z" },
    );
    expect(store.getPendingMediaDeleteEntrySeq("/cache/map")).toBeNull();
    const reportedPendingSeqs: number[] = [];
    expect(
      store.updateDocumentMediaPath(
        {
          documentId: "b",
          mediaId: media.mediaId,
          localPath: "/document/map-b",
          storageRoot: "document",
          nowIso: "2026-04-12T00:00:04.000Z",
        },
        {
          onQueuedPendingDelete: (entry) => {
            if (entry.localPath === "/cache/map") {
              reportedPendingSeqs.push(entry.entrySeq);
            }
          },
        },
      ),
    ).toBe(true);
    const reQueued = store.listPendingMediaDeletesForMedia(
      spaceId,
      media.mediaId,
    );
    expect(reQueued[0]?.entry_seq ?? 0).toBeGreaterThan(firstSeq);
    expect(reportedPendingSeqs).toEqual(
      reQueued[0] !== undefined ? [reQueued[0].entry_seq] : [],
    );
    expect(store.getPendingMediaDeleteEntrySeq("/cache/map")).toBe(
      reQueued[0]?.entry_seq ?? null,
    );
    store.acknowledgeMediaDeletes([
      { localPath: "/cache/map", expectedEntrySeq: firstSeq },
    ]);
    expect(store.listPendingMediaDeletes()).toContain("/cache/map");
    store.acknowledgeMediaDeletes([
      { localPath: "/cache/map", expectedEntrySeq: reQueued[0]?.entry_seq },
    ]);
    expect(store.listPendingMediaDeletes()).not.toContain("/cache/map");
    expect(store.getPendingMediaDeleteEntrySeq("/cache/map")).toBeNull();
    expect(
      store.listPendingMediaDeletesForMedia("other-space", media.mediaId),
    ).toEqual([]);

    const missingQueued = store.markDocumentMediaMissingOnDisk(
      "b",
      [media.mediaId],
      "2026-04-12T00:00:05.000Z",
    );
    expect(missingQueued).toHaveLength(1);
    expect(missingQueued[0]?.localPath).toBe("/document/map-b");
    expect(store.getPendingMediaDeleteEntrySeq("/document/map-b")).toBe(
      missingQueued[0]?.entrySeq ?? null,
    );
    const missingEntries = store.listPendingMediaDeletesForMedia(
      spaceId,
      media.mediaId,
    );
    expect(missingEntries).toHaveLength(1);
    expect(missingEntries[0]?.storage_root).toBe("document");
    store.close();
  });

  test("withMediaWriteLock holds BEGIN IMMEDIATE across async work, rejects concurrent writes, and rolls back on error", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-media-write-lock-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      const spaceId = "11111111-1111-4111-8111-111111119611";
      storeA.setActiveSpaceOwner(spaceId, "user-lock");
      storeA.applyDelta({
        cursorSeq: 2,
        hasMore: false,
        documents: [
          {
            id: "doc-lock-1",
            spaceId,
            kind: "web",
            title: "Lock Doc",
            author: null,
            canonicalUrl: "https://example.com/lock-1",
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: "2026-12-15T05:00:00.000Z",
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "snap-lock-1",
            documentId: "doc-lock-1",
            spaceId,
            markdownContent: "![Img](almetia-media:media-lock-1)",
            extractedWith: "defuddle",
            contentHash: "hash-lock-1",
            capturedAt: "2026-12-15T05:00:00.000Z",
            syncSeq: 2,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });
      storeA.upsertDocumentMediaCache(
        {
          documentId: "doc-lock-1",
          mediaId: "media-lock-1",
          spaceId,
          localPath: "/cache/lock-1.png",
          storageRoot: "cache",
          mimeType: "image/png",
          byteSize: 8,
          width: 10,
          height: 10,
        },
        { nowIso: "2026-12-15T05:00:01.000Z" },
      );
      storeA.updateDocumentMediaPath({
        documentId: "doc-lock-1",
        mediaId: "media-lock-1",
        localPath: "/document/lock-1.png",
        storageRoot: "document",
        byteSize: 8,
        nowIso: "2026-12-15T05:00:02.000Z",
      });
      const seq = storeA.getPendingMediaDeleteEntrySeq("/cache/lock-1.png");
      expect(seq).not.toBeNull();

      let releaseGate = (): void => {};
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      let entered = false;
      const order: string[] = [];

      const first = storeA.withMediaWriteLock(async (tx) => {
        order.push("first-start");
        entered = true;
        expect(tx.getMediaPathDeleteGuardState("/cache/lock-1.png")).toEqual({
          kind: "pending",
          entrySeq: seq ?? -1,
        });
        await gate;
        tx.acknowledgeMediaDeletes([
          { localPath: "/cache/lock-1.png", expectedEntrySeq: seq ?? -1 },
        ]);
        order.push("first-end");
      });

      const second = storeA.withMediaWriteLock(async (tx) => {
        order.push("second-start");
        expect(tx.getMediaPathDeleteGuardState("/cache/lock-1.png")).toEqual({
          kind: "untracked",
        });
        order.push("second-end");
      });

      await Promise.resolve();
      expect(entered).toBe(true);
      expect(() =>
        storeA.upsertDocumentMediaCache({
          documentId: "doc-lock-1",
          mediaId: "media-lock-1",
          spaceId,
          localPath: "/cache/lock-1.png",
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: 8,
        }),
      ).toThrow(/SQLITE_BUSY/);
      expect(() =>
        storeB.upsertDocumentMediaCache({
          documentId: "doc-lock-1",
          mediaId: "media-lock-1",
          spaceId,
          localPath: "/cache/lock-1.png",
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: 8,
        }),
      ).toThrow();

      releaseGate();
      await Promise.all([first, second]);
      expect(order).toEqual([
        "first-start",
        "first-end",
        "second-start",
        "second-end",
      ]);
      expect(
        storeA.getPendingMediaDeleteEntrySeq("/cache/lock-1.png"),
      ).toBeNull();

      const missingQueued = storeA.markDocumentMediaMissingOnDisk(
        "doc-lock-1",
        ["media-lock-1"],
        "2026-12-15T05:00:05.000Z",
      );
      const docSeq = missingQueued[0]?.entrySeq ?? 0;
      await expect(
        storeA.withMediaWriteLock(async (tx) => {
          tx.acknowledgeMediaDeletes([
            { localPath: "/document/lock-1.png", expectedEntrySeq: docSeq },
          ]);
          throw new Error("abort lock");
        }),
      ).rejects.toThrow("abort lock");
      expect(storeA.getPendingMediaDeleteEntrySeq("/document/lock-1.png")).toBe(
        docSeq,
      );

      const evictedRev = storeA.listDocumentMedia("doc-lock-1")[0]?.revision;
      expect(evictedRev).toBeDefined();
      let appliedWrongRev = false;
      storeA.upsertDocumentMediaCache(
        {
          documentId: "doc-lock-1",
          mediaId: "media-lock-1",
          spaceId,
          localPath: "/document/stale.png",
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: 8,
        },
        {
          nowIso: "2026-12-15T05:00:06.000Z",
          expectedRevision: (evictedRev ?? 0) + 99,
          onlyIfEvicted: true,
          onApplied: () => {
            appliedWrongRev = true;
          },
        },
      );
      expect(appliedWrongRev).toBe(false);
      expect(storeA.listDocumentMedia("doc-lock-1")[0]?.local_path).toBeNull();

      let appliedRightRev = false;
      storeA.upsertDocumentMediaCache(
        {
          documentId: "doc-lock-1",
          mediaId: "media-lock-1",
          spaceId,
          localPath: "/document/repaired.png",
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: 8,
        },
        {
          nowIso: "2026-12-15T05:00:07.000Z",
          expectedRevision: evictedRev,
          onlyIfEvicted: true,
          onApplied: () => {
            appliedRightRev = true;
          },
        },
      );
      expect(appliedRightRev).toBe(true);
      expect(storeA.listDocumentMedia("doc-lock-1")[0]?.local_path).toBe(
        "/document/repaired.png",
      );

      let overwroteLive = false;
      storeA.upsertDocumentMediaCache(
        {
          documentId: "doc-lock-1",
          mediaId: "media-lock-1",
          spaceId,
          localPath: "/document/clobber.png",
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: 8,
        },
        {
          nowIso: "2026-12-15T05:00:08.000Z",
          onlyIfEvicted: true,
          onApplied: () => {
            overwroteLive = true;
          },
        },
      );
      expect(overwroteLive).toBe(false);
      expect(storeA.listDocumentMedia("doc-lock-1")[0]?.local_path).toBe(
        "/document/repaired.png",
      );
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("media_path_commits increments across connections on commit and delete acknowledgement and resets on wipe", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-sqlite-commit-seq-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      const spaceId = "10000000-0000-4000-8000-000000000098";
      storeA.setActiveSpaceOwner(spaceId, "user-seq");
      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 2,
        hasMore: false,
        documents: [
          {
            id: "doc-seq-1",
            spaceId,
            kind: "web",
            title: "Seq Doc",
            author: null,
            canonicalUrl: "https://example.com/seq",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: "2026-12-15T07:00:00.000Z",
            deletedAt: null,
          },
        ],
        snapshots: [
          {
            id: "snap-seq-1",
            documentId: "doc-seq-1",
            spaceId,
            markdownContent: "Body",
            extractedWith: "defuddle",
            contentHash: "h-seq-1",
            capturedAt: "2026-12-15T07:00:00.000Z",
            syncSeq: 2,
            deletedAt: null,
          },
        ],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });

      const cachePath = "/cache/seq.png";
      const durablePath = "/document/seq.png";
      expect(storeA.getMediaPathCommitSeq(cachePath)).toBe(0);
      expect(storeA.getMediaPathCommitSeq(durablePath)).toBe(0);

      storeB.upsertDocumentMediaCache({
        documentId: "doc-seq-1",
        mediaId: "media-seq-1",
        spaceId,
        localPath: cachePath,
        storageRoot: "cache",
        mimeType: "image/png",
        byteSize: 8,
      });
      expect(storeA.getMediaPathCommitSeq(cachePath)).toBe(1);

      expect(
        storeB.updateDocumentMediaPath({
          documentId: "doc-seq-1",
          mediaId: "media-seq-1",
          localPath: durablePath,
          storageRoot: "document",
          byteSize: 8,
          nowIso: "2026-12-15T07:00:01.000Z",
        }),
      ).toBe(true);
      expect(storeA.getMediaPathCommitSeq(durablePath)).toBe(1);

      storeB.acknowledgeMediaDeletes(["/nonexistent/path.png"]);
      expect(storeA.getMediaPathCommitSeq("/nonexistent/path.png")).toBe(0);

      const pendingSeq = storeB.getPendingMediaDeleteEntrySeq(cachePath);
      expect(pendingSeq).not.toBeNull();
      storeB.acknowledgeMediaDeletes([
        { localPath: cachePath, expectedEntrySeq: pendingSeq ?? -1 },
      ]);
      expect(storeA.getMediaPathCommitSeq(cachePath)).toBe(2);

      const lockSeq = await storeA.withMediaWriteLock((tx) =>
        tx.getMediaPathCommitSeq(durablePath),
      );
      expect(lockSeq).toBe(1);

      storeA.wipe();
      expect(storeA.getMediaPathCommitSeq(cachePath)).toBe(0);
      expect(storeA.getMediaPathCommitSeq(durablePath)).toBe(0);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("media_write_leases protects live cross-process leases, prunes dead or orphaned leases under lock, and clears on wipe", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-sqlite-write-leases-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      storeA.acquireMediaWriteLease({
        leaseId: "live-foreign",
        localPath: "/document/live-foreign.png",
        ownerPid: process.pid,
        ownerInstanceId: "other-instance",
        nowIso: "2026-12-15T07:20:00.000Z",
      });
      storeA.acquireMediaWriteLease({
        leaseId: "dead-foreign",
        localPath: "/document/dead-foreign.png",
        ownerPid: 99999999,
        ownerInstanceId: "dead-instance",
        nowIso: "2026-12-15T07:20:00.000Z",
      });
      storeA.acquireMediaWriteLease({
        leaseId: "orphan-local",
        localPath: "/document/orphan-local.png",
        ownerPid: process.pid,
        ownerInstanceId: "self-instance",
        nowIso: "2026-12-15T07:20:00.000Z",
      });
      storeA.acquireMediaWriteLease({
        leaseId: "expired-null-pid",
        localPath: "/document/expired-null.png",
        ownerPid: null,
        ownerInstanceId: "rn-instance",
        nowIso: "2026-12-15T07:00:00.000Z",
      });

      const checkOpts = {
        currentOwnerInstanceId: "self-instance",
        liveLocalLeaseIds: new Set<string>(),
        isPidAlive: (pid: number) => pid === process.pid,
        nowIso: "2026-12-15T07:20:00.000Z",
      };

      expect(
        await storeB.hasActiveMediaWriteLease(
          "/document/live-foreign.png",
          checkOpts,
        ),
      ).toBe(true);
      expect(
        await storeB.hasActiveMediaWriteLease("/document/live-foreign.png", {
          ...checkOpts,
          excludeLeaseIds: new Set(["live-foreign"]),
        }),
      ).toBe(false);
      expect(
        await storeB.hasActiveMediaWriteLease(
          "/document/dead-foreign.png",
          checkOpts,
        ),
      ).toBe(false);

      const livePathsUnderLock = await storeB.withMediaWriteLock((tx) =>
        tx.listActiveMediaWriteLeasePaths(checkOpts),
      );
      expect(livePathsUnderLock).toEqual(["/document/live-foreign.png"]);
      expect(
        await storeB.listActiveMediaWriteLeasePaths({
          isPidAlive: () => true,
          nowIso: "2026-12-15T07:01:00.000Z",
        }),
      ).toEqual(["/document/live-foreign.png"]);

      storeA.releaseMediaWriteLease("live-foreign");
      expect(
        await storeB.hasActiveMediaWriteLease(
          "/document/live-foreign.png",
          checkOpts,
        ),
      ).toBe(false);

      storeA.acquireMediaWriteLease({
        leaseId: "renewed-null-pid",
        localPath: "/document/renewed.png",
        ownerPid: null,
        ownerInstanceId: "rn-instance",
        nowIso: "2026-12-15T07:00:00.000Z",
      });
      storeA.touchMediaWriteLease(
        "renewed-null-pid",
        "2026-12-15T07:19:00.000Z",
      );
      expect(
        await storeB.hasActiveMediaWriteLease(
          "/document/renewed.png",
          checkOpts,
        ),
      ).toBe(true);

      storeA.acquireMediaWriteLease({
        leaseId: "to-wipe",
        localPath: "/document/to-wipe.png",
        ownerPid: process.pid,
        ownerInstanceId: "other-instance",
      });
      storeA.wipe();
      expect(await storeB.listActiveMediaWriteLeasePaths(checkOpts)).toEqual(
        [],
      );
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("readSnapshot isolates reads from concurrent commits, supports nesting, and rolls back on throw", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-sqlite-read-snap-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeA = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      storeA.initSchema();
      const spaceId = "10000000-0000-4000-8000-000000000097";
      storeA.setActiveSpaceOwner(spaceId, "user-snap");
      storeA.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: "doc-snap-1",
            spaceId,
            kind: "web",
            title: "Snap Doc",
            author: null,
            canonicalUrl: "https://example.com/snap",
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            updatedAt: "2026-12-15T07:40:00.000Z",
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });

      const snapshotResult = storeA.readSnapshot(() => {
        const firstRead = storeA.listDocuments()[0]?.reading_status;
        storeB.applyDelta({
          cursorXid: 1,
          cursorSeq: 2,
          hasMore: false,
          documents: [
            {
              id: "doc-snap-1",
              spaceId,
              kind: "web",
              title: "Snap Doc",
              author: null,
              canonicalUrl: "https://example.com/snap",
              readingStatus: "discarded",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              syncSeq: 2,
              updatedAt: "2026-12-15T07:41:00.000Z",
              deletedAt: null,
            },
          ],
          snapshots: [],
          highlights: [],
          recallCards: [],
          notes: [],
          projects: [],
          projectItems: [],
        });
        const nestedRead = storeA.readSnapshot(
          () => storeA.listDocuments()[0]?.reading_status,
        );
        return { firstRead, nestedRead };
      });
      expect(snapshotResult).toEqual({
        firstRead: "inbox",
        nestedRead: "inbox",
      });
      expect(storeA.listDocuments()[0]?.reading_status).toBe("discarded");

      expect(() =>
        storeA.readSnapshot(() => {
          storeA.listDocuments();
          throw new Error("snapshot read error");
        }),
      ).toThrow("snapshot read error");
      expect(
        storeA.readSnapshot(() => storeA.listDocuments()[0]?.reading_status),
      ).toBe("discarded");
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Unix socket lease liveness treats ambiguous probe errors as alive, survives SIGKILL cleanup, and falls back from read-only TMPDIR", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-r27-liveness-"));
    const restrictedSocket = join("/tmp", `almetia-r27-perm-${Date.now()}.s`);
    const childSocket = join("/tmp", `almetia-r27-kill-${Date.now()}.s`);
    const liveness = createBunRuntimeLeaseLiveness(tmpDir);
    expect(liveness).toBeDefined();
    if (liveness === undefined) {
      rmSync(tmpDir, { recursive: true, force: true });
      return;
    }

    const resettingServer = Bun.listen({
      unix: restrictedSocket,
      socket: {
        open(socket) {
          socket.terminate();
        },
        data() {},
      },
    });
    const child = Bun.spawn(
      [
        "bun",
        "-e",
        `const s = Bun.listen({ unix: ${JSON.stringify(childSocket)}, socket: { open() {}, data() {} } }); console.log("READY"); setInterval(() => {}, 10000);`,
      ],
      { stdout: "pipe" },
    );
    try {
      await child.stdout.getReader().read();
      for (let i = 0; i < 30; i += 1) {
        expect(await liveness.isAlive(restrictedSocket)).toBe(true);
      }
      chmodSync(restrictedSocket, 0o000);
      expect(await liveness.isAlive(restrictedSocket)).toBe(true);

      expect(await liveness.isAlive(childSocket)).toBe(true);
      child.kill(9);
      await child.exited;
      expect(existsSync(childSocket)).toBe(true);
      expect(await liveness.isAlive(childSocket)).toBe(false);
      await liveness.cleanupDeadSocket(childSocket);
      expect(existsSync(childSocket)).toBe(false);
      expect(await liveness.isAlive(childSocket)).toBe(false);
    } finally {
      try {
        chmodSync(restrictedSocket, 0o600);
      } catch {}
      try {
        resettingServer.stop(true);
      } catch {}
      try {
        child.kill(9);
      } catch {}
      await liveness.cleanupDeadSocket(restrictedSocket);
      await liveness.cleanupDeadSocket(childSocket);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("openBunSqlite stores absolute lease socket paths for relative filenames, and Node liveness preserves live leases under wrapExpoSqlite and EACCES", async () => {
    const tmpDir = mkdtempSync(join("/tmp", "almetia-r28-sock-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const prevCwd = process.cwd();
    try {
      process.chdir(tmpDir);
      const relDriver = await openAutoSqlite("space.sqlite");
      const relSocket = relDriver.leaseLiveness?.acquire("rel-lease") ?? null;
      try {
        expect(relSocket).not.toBeNull();
        expect(relSocket?.startsWith("/")).toBe(true);
      } finally {
        if (relSocket !== null) {
          relDriver.leaseLiveness?.release(relSocket);
        }
        relDriver.close();
      }
    } finally {
      process.chdir(prevCwd);
    }

    const socketDir = mkdtempSync(join("/tmp", "almetia-r28-eacces-"));
    const bunLiveness = createBunRuntimeLeaseLiveness(socketDir);
    const liveSock = bunLiveness?.acquire("eacces-lease") ?? null;
    expect(liveSock).not.toBeNull();
    const driverModulePath = join(import.meta.dir, "driver.ts");
    const expoModulePath = join(import.meta.dir, "expo-driver.ts");
    const builtDriver = await Bun.build({
      entrypoints: [driverModulePath],
      outdir: tmpDir,
      target: "node",
      external: ["bun:sqlite"],
      naming: "driver-node.mjs",
    });
    expect(builtDriver.success).toBe(true);
    const builtDriverPath = join(tmpDir, "driver-node.mjs");
    try {
      if (liveSock === null) {
        return;
      }
      chmodSync(socketDir, 0o600);
      const nodeOwner = Bun.spawn(
        [
          "node",
          "--input-type=module",
          "-e",
          `import { wrapExpoSqlite } from ${JSON.stringify(expoModulePath)};
import { DatabaseSync } from "node:sqlite";

const raw = new DatabaseSync(${JSON.stringify(dbPath)});
const expoDriver = wrapExpoSqlite({
  execSync(sql) { raw.exec(sql); },
  runSync(sql, ...params) { return raw.prepare(sql).run(...params); },
  getAllSync(sql, ...params) { return raw.prepare(sql).all(...params); },
  withTransactionSync(fn) {
    raw.exec("BEGIN");
    try { fn(); raw.exec("COMMIT"); } catch (e) { try { raw.exec("ROLLBACK"); } catch {} throw e; }
  },
  closeSync() { raw.close(); },
});
const expoSock = expoDriver.leaseLiveness?.acquire("node-expo-lease") ?? null;
console.log(JSON.stringify({ expoSock }));
setInterval(() => {}, 10_000);`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      try {
        const ownerChunk = await nodeOwner.stdout.getReader().read();
        const ownerPayload = z
          .object({ expoSock: z.string().nullable() })
          .parse(JSON.parse(new TextDecoder().decode(ownerChunk.value).trim()));
        expect(ownerPayload.expoSock).not.toBeNull();
        expect(ownerPayload.expoSock?.startsWith("/")).toBe(true);
        const ownerSock = ownerPayload.expoSock ?? "";

        const runNodeProbe = (targetSock: string, cleanupDead: boolean) => {
          const proc = Bun.spawnSync(
            [
              "node",
              "--input-type=module",
              "-e",
              `import { openNodeSqlite } from ${JSON.stringify(builtDriverPath)};
const nodeDriver = await openNodeSqlite(${JSON.stringify(dbPath)});
const eaccesAlive = await nodeDriver.leaseLiveness?.isAlive(${JSON.stringify(liveSock)});
const ownerAlive = await nodeDriver.leaseLiveness?.isAlive(${JSON.stringify(targetSock)});
if (${JSON.stringify(cleanupDead)} && ownerAlive === false) {
  await nodeDriver.leaseLiveness?.cleanupDeadSocket(${JSON.stringify(targetSock)});
}
nodeDriver.close();
console.log(JSON.stringify({ eaccesAlive, ownerAlive }));`,
            ],
            { stdout: "pipe", stderr: "pipe" },
          );
          if (proc.exitCode !== 0) {
            throw new Error(
              `Node liveness check failed: ${new TextDecoder().decode(proc.stderr)}`,
            );
          }
          return z
            .object({
              eaccesAlive: z.boolean().optional(),
              ownerAlive: z.boolean().optional(),
            })
            .parse(JSON.parse(new TextDecoder().decode(proc.stdout).trim()));
        };

        const whileAlive = runNodeProbe(ownerSock, false);
        expect(whileAlive.eaccesAlive).toBe(true);
        expect(whileAlive.ownerAlive).toBe(true);

        nodeOwner.kill(9);
        await nodeOwner.exited;
        expect(existsSync(ownerSock)).toBe(true);

        const afterKill = runNodeProbe(ownerSock, true);
        expect(afterKill.ownerAlive).toBe(false);
        expect(existsSync(ownerSock)).toBe(false);
      } finally {
        try {
          nodeOwner.kill(9);
        } catch {}
      }
    } finally {
      try {
        chmodSync(socketDir, 0o700);
      } catch {}
      if (liveSock !== null) {
        bunLiveness?.release(liveSock);
      }
      rmSync(socketDir, { recursive: true, force: true });
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("withMediaWriteLock keeps external outbox writes blocked during async dead-socket cleanup so failed sweeps cannot roll them back", async () => {
    const tmpDir = mkdtempSync(join("/tmp", "almetia-r28-f2-lock-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const baseDriver = await openAutoSqlite(dbPath);
    const storeB = createLocalSpaceStore(await openAutoSqlite(dbPath));
    let enqueueErrorDuringCleanup: unknown = null;
    let enqueueSucceededDuringCleanup = false;
    let storeARef: ReturnType<typeof createLocalSpaceStore> | null = null;

    const wrappedDriver: SqliteDriver = {
      ...baseDriver,
      ...(baseDriver.leaseLiveness !== undefined
        ? {
            leaseLiveness: {
              ...baseDriver.leaseLiveness,
              async cleanupDeadSocket(socketPath) {
                await Promise.resolve();
                try {
                  storeARef?.enqueueOutbox(
                    "op-during-cleanup",
                    "save_url",
                    { url: "https://example.com/r28-f2" },
                    { spaceId: "10000000-0000-4000-8000-000000000098" },
                  );
                  enqueueSucceededDuringCleanup = true;
                } catch (error) {
                  enqueueErrorDuringCleanup = error;
                }
                await baseDriver.leaseLiveness?.cleanupDeadSocket(socketPath);
              },
            },
          }
        : {}),
    };

    const storeA = createLocalSpaceStore(wrappedDriver);
    storeARef = storeA;
    try {
      storeA.initSchema();
      storeA.setActiveSpaceOwner(
        "10000000-0000-4000-8000-000000000098",
        "user-r28-f2",
      );
      storeA.acquireMediaWriteLease({
        leaseId: "stale-dead-socket-lease",
        localPath: "/document/r28-f2.png",
        ownerPid: null,
        ownerInstanceId: "dead-instance",
        trackLiveness: true,
      });
      const deadSock = baseDriver.all(
        "select liveness_socket from media_write_leases where lease_id = 'stale-dead-socket-lease'",
      )[0]?.liveness_socket;
      expect(typeof deadSock).toBe("string");
      if (typeof deadSock === "string") {
        baseDriver.leaseLiveness?.release(deadSock);
      }

      await expect(
        storeA.withMediaWriteLock(async (tx) => {
          await tx.listActiveMediaWriteLeasePaths();
          throw new Error("EIO: simulated sweep failure");
        }),
      ).rejects.toThrow("EIO: simulated sweep failure");

      expect(enqueueSucceededDuringCleanup).toBe(false);
      expect(enqueueErrorDuringCleanup).toBeInstanceOf(Error);
      expect(String(enqueueErrorDuringCleanup)).toContain("SQLITE_BUSY");
      expect(storeB.listOutbox()).toEqual([]);

      storeA.enqueueOutbox(
        "op-after-lock",
        "save_url",
        { url: "https://example.com/r28-f2-after" },
        { spaceId: "10000000-0000-4000-8000-000000000098" },
      );
      expect(storeB.listOutbox().map((item) => item.id)).toEqual([
        "op-after-lock",
      ]);
    } finally {
      storeB.close();
      storeA.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Node wrapExpoSqlite recovery probe destroys the client socket and exits cleanly while the lease writer is suspended with SIGSTOP", async () => {
    const tmpDir = mkdtempSync(join("/tmp", "almetia-r29-sigstop-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const storeModulePath = join(import.meta.dir, "store.ts");
    const expoModulePath = join(import.meta.dir, "expo-driver.ts");
    const builtBundle = await Bun.build({
      entrypoints: [storeModulePath, expoModulePath],
      outdir: tmpDir,
      target: "node",
      external: ["bun:sqlite"],
      naming: "[name].mjs",
    });
    expect(builtBundle.success).toBe(true);
    const storeMjsPath = join(tmpDir, "store.mjs");
    const expoMjsPath = join(tmpDir, "expo-driver.mjs");

    const openExpoSnippet = `
import { DatabaseSync } from "node:sqlite";
import { wrapExpoSqlite } from ${JSON.stringify(expoMjsPath)};
import { createLocalSpaceStore } from ${JSON.stringify(storeMjsPath)};

function openExpoStore(filePath) {
  const raw = new DatabaseSync(filePath);
  const driver = wrapExpoSqlite({
    execSync(sql) { raw.exec(sql); },
    runSync(sql, ...params) { return raw.prepare(sql).run(...params); },
    getAllSync(sql, ...params) { return raw.prepare(sql).all(...params); },
    withTransactionSync(fn) {
      raw.exec("BEGIN");
      try { fn(); raw.exec("COMMIT"); } catch (e) { try { raw.exec("ROLLBACK"); } catch {} throw e; }
    },
    closeSync() { raw.close(); },
  });
  const store = createLocalSpaceStore(driver);
  store.initSchema();
  return store;
}
`;

    const writer = Bun.spawn(
      [
        "node",
        "--input-type=module",
        "-e",
        `${openExpoSnippet}
const store = openExpoStore(${JSON.stringify(dbPath)});
store.acquireMediaWriteLease({
  leaseId: "r29-sigstop-lease",
  localPath: "/document/r29-sigstop.png",
  ownerPid: null,
  ownerInstanceId: "node-writer-1",
  trackLiveness: true,
});
console.log("WRITER_READY");
setInterval(() => {}, 10_000);`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );

    let writerStopped = false;
    try {
      const readyChunk = await writer.stdout.getReader().read();
      expect(new TextDecoder().decode(readyChunk.value)).toContain(
        "WRITER_READY",
      );

      process.kill(writer.pid, "SIGSTOP");
      writerStopped = true;

      const reader = Bun.spawn(
        [
          "node",
          "--input-type=module",
          "-e",
          `${openExpoSnippet}
const store = openExpoStore(${JSON.stringify(dbPath)});
const activePaths = await store.withMediaWriteLock((tx) =>
  tx.listActiveMediaWriteLeasePaths({ staleAfterMs: 0 }),
);
store.close();
console.log(JSON.stringify({ activePaths: [...activePaths] }));`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );

      try {
        const exitedPromise: Promise<
          | { readonly exited: true; readonly code: number }
          | { readonly exited: false }
        > = reader.exited.then((code) => ({ exited: true, code }));
        const timeoutPromise: Promise<
          | { readonly exited: true; readonly code: number }
          | { readonly exited: false }
        > = new Promise((resolve) => {
          setTimeout(() => resolve({ exited: false }), 1500);
        });
        const outcome = await Promise.race([exitedPromise, timeoutPromise]);
        expect(outcome).toEqual({ exited: true, code: 0 });
        const readerOut = await new Response(reader.stdout).text();
        expect(JSON.parse(readerOut.trim())).toEqual({
          activePaths: ["/document/r29-sigstop.png"],
        });
      } finally {
        try {
          reader.kill(9);
        } catch {}
      }
    } finally {
      if (writerStopped) {
        try {
          process.kill(writer.pid, "SIGCONT");
        } catch {}
      }
      try {
        writer.kill(9);
      } catch {}
      await writer.exited;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("withMediaWriteLock serializes tx.wipe, space metadata writes, rollback, and closeAfterCommit", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-store-lock-wipe-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const store = createLocalSpaceStore(await openAutoSqlite(dbPath));
    const observer = createLocalSpaceStore(await openAutoSqlite(dbPath));
    try {
      store.initSchema();
      const spaceA = "11111111-1111-4111-8111-111111111111";
      const spaceB = "22222222-2222-4222-8222-222222222222";
      store.setActiveSpaceOwner(spaceA, "user-1");
      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: "33333333-3333-4333-8333-333333333333",
            spaceId: spaceA,
            kind: "web",
            title: "Locked Wipe Doc",
            author: null,
            canonicalUrl: "https://example.com/locked-wipe",
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: "2026-12-15T12:00:00.000Z",
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [],
        projectItems: [],
      });

      await expect(
        store.withMediaWriteLock((tx) => {
          tx.wipe();
          tx.closeAfterCommit();
          throw new Error("Simulated failure before commit");
        }),
      ).rejects.toThrow("Simulated failure before commit");

      expect(store.isClosed?.()).toBe(false);
      expect(observer.listDocuments().length).toBe(1);
      expect(observer.getActiveSpaceId()).toBe(spaceA);
      expect(observer.getVerifiedUserId()).toBe("user-1");

      const gate: { release?: () => void } = {};
      const firstGate = new Promise<void>((resolve) => {
        gate.release = resolve;
      });
      const first = store.withMediaWriteLock(async () => {
        await firstGate;
      });
      const second = store.withMediaWriteLock((tx) => {
        const resolved = tx.resolveCachedSpace();
        expect(resolved).toEqual({ kind: "assigned", spaceId: spaceA });
        tx.clearVerifiedUserId();
        tx.wipe();
        tx.setActiveSpaceId(spaceB);
      });
      const third = store.withMediaWriteLock((tx) => {
        tx.wipe();
        tx.closeAfterCommit();
      });
      const fourth = store.withMediaWriteLock(() => "unreachable");

      gate.release?.();
      await first;
      await second;
      expect(observer.listDocuments()).toEqual([]);
      expect(observer.getActiveSpaceId()).toBe(spaceB);
      expect(observer.getVerifiedUserId()).toBeNull();

      await third;
      expect(store.isClosed?.()).toBe(true);
      expect(observer.getActiveSpaceId()).toBeNull();
      await expect(fourth).rejects.toThrow("local space store is closed");
    } finally {
      observer.close();
      store.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("listDeletedProjectIds returns tombstoned Projects per Space and clears when restored or wiped", async () => {
    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    try {
      store.initSchema();
      const spaceA = "11111111-1111-4111-8111-111111111111";
      const projectA = "22222222-2222-4222-8222-222222222221";
      const projectB = "22222222-2222-4222-8222-222222222222";
      store.setActiveSpaceId(spaceA);
      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [
          {
            id: projectA,
            spaceId: spaceA,
            name: "Alpha",
            descriptionMarkdown: "",
            status: "active",
            learningPaused: false,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: "2026-12-15T12:00:00.000Z",
            deletedAt: null,
          },
          {
            id: projectB,
            spaceId: spaceA,
            name: "Beta",
            descriptionMarkdown: "",
            status: "active",
            learningPaused: false,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: "2026-12-15T12:00:00.000Z",
            deletedAt: "2026-12-15T12:01:00.000Z",
          },
        ],
        projectItems: [],
      });

      expect(store.listDeletedProjectIds(spaceA)).toEqual([projectB]);
      expect(store.listDeletedProjectIds("other-space")).toEqual([]);
      expect(store.listDeletedProjectIds()).toEqual([projectB]);

      store.applyDelta({
        cursorXid: 2,
        cursorSeq: 2,
        hasMore: false,
        documents: [],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [
          {
            id: projectB,
            spaceId: spaceA,
            name: "Beta Restored",
            descriptionMarkdown: "",
            status: "active",
            learningPaused: false,
            syncSeq: 2,
            syncXid: 2,
            updatedAt: "2026-12-15T12:02:00.000Z",
            deletedAt: null,
          },
        ],
        projectItems: [],
      });
      expect(store.listDeletedProjectIds(spaceA)).toEqual([]);

      store.applyDelta({
        cursorXid: 3,
        cursorSeq: 3,
        hasMore: false,
        documents: [],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        projects: [
          {
            id: projectA,
            spaceId: spaceA,
            name: "Alpha",
            descriptionMarkdown: "",
            status: "active",
            learningPaused: false,
            syncSeq: 3,
            syncXid: 3,
            updatedAt: "2026-12-15T12:03:00.000Z",
            deletedAt: "2026-12-15T12:03:00.000Z",
          },
        ],
        projectItems: [],
      });
      expect(store.listDeletedProjectIds(spaceA)).toEqual([projectA]);

      store.wipe();
      expect(store.listDeletedProjectIds()).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("[criterion:CACHE-4] clears stale native active_media_sweep_lock metadata when caller already holds the native sweep lock", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-stale-native-sweep-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const driver = await openAutoSqlite(dbPath);
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      const stalePayload = JSON.stringify({
        sweepId: "crashed-sweep-1",
        ownerInstanceId: "crashed-process-instance",
        ownerPid: process.pid,
        hasNativeSweepLock: true,
        updatedAt: new Date().toISOString(),
      });
      driver.run(
        "insert or replace into sync_meta (key, value) values ('active_media_sweep_lock', ?)",
        [stalePayload],
      );

      const abortController = new AbortController();
      const timer = setTimeout(() => {
        abortController.abort();
      }, 150);
      try {
        const writeResult = await store.withMediaWriteLock(
          () => "recovered-write",
          { waitForLock: true, signal: abortController.signal },
        );
        expect(writeResult).toBe("recovered-write");
      } finally {
        clearTimeout(timer);
      }

      driver.run(
        "insert or replace into sync_meta (key, value) values ('active_media_sweep_lock', ?)",
        [stalePayload],
      );
      const sweepResult = await store.withMediaSweepLock(
        () => "recovered-sweep",
      );
      expect(sweepResult).toBe("recovered-sweep");
    } finally {
      store.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:READ-7] [control:reading-s2-prefs-sqlite] persists per-device Reader preferences across reopen, ignores corrupt JSON, and clears atomically on wipe", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-reader-prefs-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const driver1 = await openAutoSqlite(dbPath);
    const store1 = createLocalSpaceStore(driver1);
    try {
      store1.initSchema();
      expect(store1.getReaderPreferences()).toBeNull();

      const saved = store1.setReaderPreferences({
        fontFamily: "sans",
        fontSize: 20,
        lineHeightMultiple: 1.8,
        horizontalMargin: "wide",
        theme: "sepia",
      });
      expect(saved).toEqual({
        fontFamily: "sans",
        fontSize: 20,
        lineHeightMultiple: 1.8,
        horizontalMargin: "wide",
        theme: "sepia",
      });
      expect(store1.getReaderPreferences()).toEqual(saved);
    } finally {
      store1.close();
    }

    const driver2 = await openAutoSqlite(dbPath);
    const store2 = createLocalSpaceStore(driver2);
    try {
      store2.initSchema();
      expect(store2.getReaderPreferences()).toEqual({
        fontFamily: "sans",
        fontSize: 20,
        lineHeightMultiple: 1.8,
        horizontalMargin: "wide",
        theme: "sepia",
      });

      driver2.run(
        "insert or replace into sync_meta (key, value) values ('reader_preferences', ?)",
        ["{not-valid-json"],
      );
      expect(store2.getReaderPreferences()).toBeNull();

      store2.setReaderPreferences({
        fontFamily: "mono",
        fontSize: 16,
        lineHeightMultiple: 1.5,
        horizontalMargin: "compact",
        theme: "dark",
      });
      expect(() =>
        store2.setReaderPreferences({
          fontFamily: "mono",
          fontSize: 99,
          lineHeightMultiple: 1.5,
          horizontalMargin: "compact",
          theme: "dark",
        }),
      ).toThrow();
      expect(store2.getReaderPreferences()?.fontSize).toBe(16);

      store2.wipe();
      expect(store2.getReaderPreferences()).toBeNull();
      expect(store2.getTableRowCounts().syncMeta).toBe(0);
    } finally {
      store2.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:OPS-8] [control:reading-s3-outbox-deps-store] persists Highlight dependencies across reopen, resolves server IDs atomically, and fails orphaned children on discard", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "almetia-hl-deps-"));
    const dbPath = join(tmpDir, "space.sqlite");
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const docId = "22222222-2222-4222-8222-222222222222";
    const projId = "33333333-3333-4333-8333-333333333333";
    const draftId = "44444444-4444-4444-8444-444444444444";
    const serverId = "55555555-5555-4555-8555-555555555555";
    const createOpId = "66666666-6666-4666-8666-666666666661";
    const updateOpId = "66666666-6666-4666-8666-666666666662";
    const projOpId = "66666666-6666-4666-8666-666666666663";
    const enrolOpId = "66666666-6666-4666-8666-666666666664";
    const discardCreateId = "66666666-6666-4666-8666-666666666665";
    const discardChildId = "66666666-6666-4666-8666-666666666666";
    const discardDraftId = "44444444-4444-4444-8444-444444444445";

    const driver1 = await openAutoSqlite(dbPath);
    const store1 = createLocalSpaceStore(driver1);
    try {
      store1.initSchema();
      store1.setActiveSpaceId(spaceId);
      store1.enqueueSyncOp(
        {
          clientOpId: createOpId,
          kind: "highlight.create",
          documentId: docId,
          text: "Offline quote",
          color: "yellow",
        },
        {
          spaceId,
          createdAtIso: "2026-12-18T10:00:00.000Z",
          pendingHighlightId: draftId,
        },
      );
      store1.enqueueSyncOp(
        {
          clientOpId: updateOpId,
          kind: "highlight.update",
          id: draftId,
          baseSyncSeq: 0,
          note: "Draft note",
          color: "blue",
        },
        {
          spaceId,
          createdAtIso: "2026-12-18T10:00:01.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: draftId,
        },
      );
      store1.enqueueSyncOp(
        {
          clientOpId: projOpId,
          kind: "project.items.add",
          projectId: projId,
          items: [{ kind: "highlight", highlightId: draftId }],
        },
        {
          spaceId,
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
          spaceId,
          createdAtIso: "2026-12-18T10:00:03.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: draftId,
        },
      );
      store1.enqueueSyncOp(
        {
          clientOpId: discardCreateId,
          kind: "highlight.create",
          documentId: docId,
          text: "Abandoned draft",
        },
        {
          spaceId,
          createdAtIso: "2026-12-18T10:00:04.000Z",
          pendingHighlightId: discardDraftId,
        },
      );
      store1.enqueueSyncOp(
        {
          clientOpId: discardChildId,
          kind: "highlight.update",
          id: discardDraftId,
          baseSyncSeq: 0,
          note: "Never dispatch draft UUID",
        },
        {
          spaceId,
          createdAtIso: "2026-12-18T10:00:05.000Z",
          dependsOnOpId: discardCreateId,
          pendingHighlightId: discardDraftId,
        },
      );
    } finally {
      store1.close();
    }

    const driver2 = await openAutoSqlite(dbPath);
    const store2 = createLocalSpaceStore(driver2);
    try {
      store2.initSchema();
      expect(store2.getOutboxItem(updateOpId)?.depends_on_op_id).toBe(
        createOpId,
      );
      expect(store2.getOutboxItem(updateOpId)?.pending_highlight_id).toBe(
        draftId,
      );
      expect(store2.getOutboxItem(updateOpId)?.awaiting_revision).toBe(0);

      store2.acknowledgeCreatedHighlightOutboxItem({
        outboxId: createOpId,
        clientOpId: createOpId,
        spaceId,
        entityId: serverId,
        documentId: docId,
        text: "Offline quote",
        note: null,
        color: "yellow",
        locationStart: "p1",
        anchorJson: null,
        contentHash: "hash-1",
        syncSeq: 42,
        syncXid: 100,
        updatedAt: "2026-12-18T10:01:00.000Z",
        hasAuthoritativeRevision: true,
        deduplicated: false,
      });

      expect(store2.getOutboxItem(createOpId)).toBeNull();
      expect(store2.resolveCreatedHighlightId(spaceId, draftId)).toBe(serverId);
      expect(store2.resolveCreatedHighlightId(spaceId, createOpId)).toBe(
        serverId,
      );

      const resolvedUpdate = store2.getOutboxItem(updateOpId);
      expect(resolvedUpdate?.depends_on_op_id).toBeNull();
      expect(resolvedUpdate?.pending_highlight_id).toBeNull();
      expect(resolvedUpdate?.awaiting_revision).toBe(0);
      expect(JSON.parse(resolvedUpdate?.payload_json ?? "{}")).toMatchObject({
        id: serverId,
        baseSyncSeq: 42,
        baseUpdatedAt: "2026-12-18T10:01:00.000Z",
        note: "Draft note",
        color: "blue",
      });

      const resolvedProj = store2.getOutboxItem(projOpId);
      expect(resolvedProj?.depends_on_op_id).toBeNull();
      expect(JSON.parse(resolvedProj?.payload_json ?? "{}")).toMatchObject({
        projectId: projId,
        items: [{ kind: "highlight", highlightId: serverId }],
      });

      const resolvedEnrol = store2.getOutboxItem(enrolOpId);
      expect(resolvedEnrol?.depends_on_op_id).toBeNull();
      expect(JSON.parse(resolvedEnrol?.payload_json ?? "{}")).toMatchObject({
        subject: { kind: "highlight", highlightId: serverId },
        status: "active",
      });

      store2.discard(discardCreateId);
      const orphanedChild = store2.getOutboxItem(discardChildId);
      expect(orphanedChild?.status).toBe("failed");
      expect(orphanedChild?.depends_on_op_id).toBeNull();
      expect(orphanedChild?.error_reason).toContain("parent_create_discarded");
    } finally {
      store2.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("[criterion:ACT-1] [criterion:ACT-3] [control:reading-s3-tombstone-enrolment-store] hides tombstoned and queued-deleted Highlights from Search and Recall and overlays offline enrolment without moving FSRS", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    try {
      store.initSchema();
      const spaceId = "11111111-1111-4111-8111-111111111111";
      const docId = "22222222-2222-4222-8222-222222222222";
      const hlLiveId = "33333333-3333-4333-8333-333333333331";
      const hlTombId = "33333333-3333-4333-8333-333333333332";
      const hlQueuedDelId = "33333333-3333-4333-8333-333333333333";
      const cardLiveId = "44444444-4444-4444-8444-444444444441";
      const cardTombId = "44444444-4444-4444-8444-444444444442";
      const cardQueuedDelId = "44444444-4444-4444-8444-444444444443";
      store.setActiveSpaceId(spaceId);

      store.applyDelta({
        cursorSeq: 10,
        cursorXid: 10,
        hasMore: false,
        documents: [
          {
            id: docId,
            spaceId,
            kind: "web",
            title: "Recall Source",
            author: "Ada",
            canonicalUrl: "https://example.com/recall",
            readingStatus: "archived",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0.5,
            syncSeq: 1,
            syncXid: 1,
            updatedAt: "2026-12-18T09:00:00.000Z",
            deletedAt: null,
          },
        ],
        snapshots: [],
        highlights: [
          {
            id: hlLiveId,
            spaceId,
            documentId: docId,
            text: "Almetia live passage alpha",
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
            contentHash: "h1",
            syncSeq: 2,
            syncXid: 2,
            updatedAt: "2026-12-18T09:01:00.000Z",
            deletedAt: null,
          },
          {
            id: hlTombId,
            spaceId,
            documentId: docId,
            text: "Almetia tombstoned passage beta",
            note: null,
            color: "yellow",
            locationStart: "p2",
            provenance: null,
            attributedTo: null,
            attributedWork: null,
            attributedUrl: null,
            attributedLocator: null,
            convertedFromDocumentId: null,
            anchor: null,
            contentHash: "h2",
            syncSeq: 3,
            syncXid: 3,
            updatedAt: "2026-12-18T09:02:00.000Z",
            deletedAt: null,
          },
          {
            id: hlQueuedDelId,
            spaceId,
            documentId: docId,
            text: "Almetia queued delete passage gamma",
            note: null,
            color: "yellow",
            locationStart: "p3",
            provenance: null,
            attributedTo: null,
            attributedWork: null,
            attributedUrl: null,
            attributedLocator: null,
            convertedFromDocumentId: null,
            anchor: null,
            contentHash: "h3",
            syncSeq: 4,
            syncXid: 4,
            updatedAt: "2026-12-18T09:03:00.000Z",
            deletedAt: null,
          },
        ],
        recallCards: [
          {
            id: cardLiveId,
            spaceId,
            highlightId: hlLiveId,
            noteId: null,
            mode: "cloze",
            front: "Live?",
            back: "Alpha",
            dueAt: "2026-12-18T08:00:00.000Z",
            stability: 4.5,
            difficulty: 5.25,
            elapsedDays: 3,
            scheduledDays: 7,
            reps: 2,
            lapses: 1,
            state: 2,
            lastReviewAt: "2026-12-15T08:00:00.000Z",
            muted: false,
            syncSeq: 5,
            syncXid: 5,
            createdAt: "2026-12-10T08:00:00.000Z",
            updatedAt: "2026-12-18T09:04:00.000Z",
            deletedAt: null,
          },
          {
            id: cardTombId,
            spaceId,
            highlightId: hlTombId,
            noteId: null,
            mode: "cloze",
            front: "Tomb?",
            back: "Beta",
            dueAt: "2026-12-18T08:00:00.000Z",
            stability: 2,
            difficulty: 5,
            elapsedDays: 1,
            scheduledDays: 2,
            reps: 1,
            lapses: 0,
            state: 2,
            lastReviewAt: "2026-12-17T08:00:00.000Z",
            muted: false,
            syncSeq: 6,
            syncXid: 6,
            createdAt: "2026-12-10T08:00:00.000Z",
            updatedAt: "2026-12-18T09:04:00.000Z",
            deletedAt: null,
          },
          {
            id: cardQueuedDelId,
            spaceId,
            highlightId: hlQueuedDelId,
            noteId: null,
            mode: "cloze",
            front: "QueuedDel?",
            back: "Gamma",
            dueAt: "2026-12-18T08:00:00.000Z",
            stability: 2,
            difficulty: 5,
            elapsedDays: 1,
            scheduledDays: 2,
            reps: 1,
            lapses: 0,
            state: 2,
            lastReviewAt: "2026-12-17T08:00:00.000Z",
            muted: false,
            syncSeq: 7,
            syncXid: 7,
            createdAt: "2026-12-10T08:00:00.000Z",
            updatedAt: "2026-12-18T09:04:00.000Z",
            deletedAt: null,
          },
        ],
        notes: [],
        learningEnrolments: [
          {
            id: "55555555-5555-4555-8555-555555555552",
            spaceId,
            highlightId: hlTombId,
            noteId: null,
            status: "active",
            enrolledAt: "2026-12-18T09:00:00.000Z",
            syncSeq: 8,
            syncXid: 8,
            updatedAt: "2026-12-18T09:05:00.000Z",
            deletedAt: null,
          },
          {
            id: "55555555-5555-4555-8555-555555555553",
            spaceId,
            highlightId: hlQueuedDelId,
            noteId: null,
            status: "active",
            enrolledAt: "2026-12-18T09:00:00.000Z",
            syncSeq: 9,
            syncXid: 9,
            updatedAt: "2026-12-18T09:05:00.000Z",
            deletedAt: null,
          },
        ],
      });

      const nowIso = "2026-12-18T12:00:00.000Z";
      expect(store.listDueRecallCards(nowIso, 15).map((c) => c.id)).toEqual([
        cardTombId,
        cardQueuedDelId,
      ]);

      // Tombstone hlTombId directly (even with stale FTS row if present)
      driver.run(
        "update highlights set deleted_at = '2026-12-18T11:00:00.000Z' where id = ?",
        [hlTombId],
      );
      expect(
        store
          .searchLocalLibrary({ query: "tombstoned", spaceId })
          .map((h) => h.id),
      ).toEqual([]);
      expect(store.listRecallCards().map((c) => c.id)).not.toContain(
        cardTombId,
      );
      expect(store.listDueRecallCards(nowIso, 15).map((c) => c.id)).toEqual([
        cardQueuedDelId,
      ]);

      // Queue highlight.delete for hlQueuedDelId offline -> hidden from Recall immediately
      store.enqueueSyncOp(
        {
          clientOpId: "77777777-7777-4777-8777-777777777771",
          kind: "highlight.delete",
          id: hlQueuedDelId,
        },
        { spaceId, createdAtIso: "2026-12-18T11:05:00.000Z" },
      );
      expect(store.listDueRecallCards(nowIso, 15)).toEqual([]);
      expect(store.listRecallCards().map((c) => c.id)).toEqual([cardLiveId]);

      // Queue explicit learning.enrolment.set active for hlLiveId offline -> becomes due without moving FSRS
      store.enqueueSyncOp(
        {
          clientOpId: "77777777-7777-4777-8777-777777777772",
          kind: "learning.enrolment.set",
          subject: { kind: "highlight", highlightId: hlLiveId },
          status: "active",
        },
        { spaceId, createdAtIso: "2026-12-18T11:06:00.000Z" },
      );
      const dueAfterEnrol = store.listDueRecallCards(nowIso, 15);
      expect(dueAfterEnrol.map((c) => c.id)).toEqual([cardLiveId]);
      expect(dueAfterEnrol[0]).toMatchObject({
        stability: 4.5,
        difficulty: 5.25,
        elapsed_days: 3,
        scheduled_days: 7,
        reps: 2,
        lapses: 1,
        state: 2,
        last_review_at: "2026-12-15T08:00:00.000Z",
        due_at: "2026-12-18T08:00:00.000Z",
      });

      // Pause hlLiveId offline -> removed from due list immediately, FSRS still untouched
      store.enqueueSyncOp(
        {
          clientOpId: "77777777-7777-4777-8777-777777777773",
          kind: "learning.enrolment.set",
          subject: { kind: "highlight", highlightId: hlLiveId },
          status: "paused",
        },
        { spaceId, createdAtIso: "2026-12-18T11:07:00.000Z" },
      );
      expect(store.listDueRecallCards(nowIso, 15)).toEqual([]);
      expect(store.listRecallCards()[0]).toMatchObject({
        id: cardLiveId,
        stability: 4.5,
        difficulty: 5.25,
        reps: 2,
        lapses: 1,
      });

      // Acknowledge highlight.delete -> tombstones locally and clears FTS immediately
      store.acknowledgeDeletedHighlightOutboxItem({
        outboxId: "77777777-7777-4777-8777-777777777771",
        spaceId,
        entityId: hlQueuedDelId,
        deletedAtIso: "2026-12-18T11:08:00.000Z",
      });
      expect(store.getHighlightById(hlQueuedDelId)).toBeNull();
      expect(store.getHighlightDocumentPresence(hlQueuedDelId, docId)).toBe(
        "deleted",
      );
      expect(
        store.searchLocalLibrary({ query: "gamma", spaceId }).map((h) => h.id),
      ).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("hides queued and in-flight highlight.delete Highlights from both listHighlights forms across restart until Undo discard", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r1-f5-"));
    const dbPath = join(dir, "space.sqlite");
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const docId = "22222222-2222-4222-8222-222222222221";
    const hlKeepId = "33333333-3333-4333-8333-333333333311";
    const hlDelId = "33333333-3333-4333-8333-333333333312";
    const delOpId = "77777777-7777-4777-8777-777777777795";
    try {
      const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store1.initSchema();
        store1.setActiveSpaceId(spaceId);
        store1.applyDelta({
          cursorSeq: 15,
          cursorXid: 115,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [
            {
              id: hlKeepId,
              spaceId,
              documentId: docId,
              text: "Visible highlight",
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
              contentHash: "hash-r1-f5-keep",
              syncSeq: 14,
              syncXid: 114,
              updatedAt: "2026-12-18T11:00:00.000Z",
              deletedAt: null,
            },
            {
              id: hlDelId,
              spaceId,
              documentId: docId,
              text: "Pending delete highlight",
              note: null,
              color: "blue",
              locationStart: null,
              provenance: "document",
              attributedTo: null,
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              contentHash: "hash-r1-f5-del",
              syncSeq: 15,
              syncXid: 115,
              updatedAt: "2026-12-18T11:01:00.000Z",
              deletedAt: null,
            },
          ],
          recallCards: [],
          notes: [],
        });

        store1.enqueueSyncOp(
          {
            clientOpId: delOpId,
            kind: "highlight.delete",
            id: hlDelId,
          },
          { spaceId, createdAtIso: "2026-12-18T11:02:00.000Z" },
        );
      } finally {
        store1.close();
      }

      const store2 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        expect(store2.listHighlights().map((row) => row.id)).toEqual([
          hlKeepId,
        ]);
        expect(store2.listHighlights(docId).map((row) => row.id)).toEqual([
          hlKeepId,
        ]);

        store2.discard(delOpId);

        expect(
          store2
            .listHighlights()
            .map((row) => row.id)
            .sort(),
        ).toEqual([hlKeepId, hlDelId]);
        expect(
          store2
            .listHighlights(docId)
            .map((row) => row.id)
            .sort(),
        ).toEqual([hlKeepId, hlDelId]);
      } finally {
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
