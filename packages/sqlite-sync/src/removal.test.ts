import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type RemovalAction,
  type RemovalConfirmSyncOp,
  type RemovalRevision,
  SyncPushInputSchema,
  type SyncPushOp,
} from "@almetia/schemas";
import { openAutoSqlite } from "./driver";
import { createLocalSpaceStore } from "./store";
import { flushOutbox, type SyncFetch } from "./sync-client";

const spaceId = "11111111-1111-4111-8111-111111111111";
const documentId = "22222222-2222-4222-8222-222222222222";
const highlightId = "33333333-3333-4333-8333-333333333333";
const noteId = "44444444-4444-4444-8444-444444444444";
const cardId = "55555555-5555-4555-8555-555555555555";
const enrolmentId = "66666666-6666-4666-8666-666666666666";
const projectId = "77777777-7777-4777-8777-777777777777";
const otherId = "88888888-8888-4888-8888-888888888888";
const snapshotId = "99999999-9999-4999-8999-999999999999";
const linkId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const now = "2026-12-21T10:00:00.000Z";
const live = { spaceId, syncXid: 1, updatedAt: now, deletedAt: null };
const emptyDelta = {
  cursorXid: 2,
  cursorSeq: 20,
  hasMore: false,
  documents: [],
  snapshots: [],
  highlights: [],
  notes: [],
  recallCards: [],
};
const passage = {
  ...live,
  id: highlightId,
  documentId,
  text: "Orchard",
  note: null,
  color: null,
  locationStart: "14",
  contentHash: "first",
  syncSeq: 3,
};
const enrolment = {
  ...live,
  id: enrolmentId,
  highlightId,
  noteId: null,
  status: "active",
  enrolledAt: now,
  syncSeq: 6,
} as const;
const card = {
  ...live,
  id: cardId,
  highlightId,
  noteId: null,
  mode: "qa",
  front: "Fruit",
  back: "Apple",
  dueAt: now,
  reps: 1,
  muted: false,
  syncSeq: 5,
};
const subject = { kind: "highlight", highlightId } as const;
const end = { kind: "end_learning", subject } as const;
const convert = {
  kind: "delete_document",
  documentId,
  includeHighlights: false,
} as const;
const deleteNote = { kind: "delete_note", noteId } as const;
const origin = { documentId, convertedFromDocumentId: null };
const practiceRows: RemovalRevision[] = [
  { kind: "highlight", id: highlightId, syncSeq: 3, ...origin },
  { kind: "card", id: cardId, syncSeq: 5 },
  { kind: "enrolment", id: enrolmentId, syncSeq: 6 },
];
async function openStore(path = ":memory:") {
  const driver = await openAutoSqlite(path);
  const store = createLocalSpaceStore(driver);
  store.initSchema();
  store.setActiveSpaceOwner(spaceId, "owner");
  return store;
}

async function library(path?: string) {
  const store = await openStore(path);
  store.applyDelta({
    ...emptyDelta,
    cursorXid: 1,
    documents: [
      {
        ...live,
        id: documentId,
        title: "Orchard",
        kind: "web",
        author: "Jean",
        canonicalUrl: null,
        readingStatus: "archived",
        brainStatus: "none",
        fetchStatus: "ready",
        readingProgress: 1,
        syncSeq: 1,
      },
    ],
    snapshots: [
      {
        ...live,
        id: snapshotId,
        documentId,
        markdownContent: "Harvest",
        extractedWith: "reader",
        contentHash: "md",
        capturedAt: now,
        syncSeq: 2,
      },
    ],
    highlights: [
      passage,
      {
        ...passage,
        id: otherId,
        documentId: null,
        convertedFromDocumentId: documentId,
        syncSeq: 4,
      },
      { ...passage, id: linkId, deletedAt: now, syncSeq: 14 },
    ],
    recallCards: [
      card,
      { ...card, id: otherId, highlightId: null, noteId, syncSeq: 15 },
    ],
    learningEnrolments: [
      enrolment,
      { ...enrolment, id: otherId, highlightId: null, noteId, syncSeq: 16 },
    ],
    notes: [
      {
        ...live,
        id: noteId,
        title: "Orchard",
        slug: "orchard",
        bodyMarkdown: "Fruit",
        syncSeq: 7,
      },
    ],
    projects: [
      {
        ...live,
        id: projectId,
        name: "Trees",
        descriptionMarkdown: "",
        status: "active",
        syncSeq: 8,
      },
    ],
    projectItems: [
      {
        ...live,
        id: documentId,
        projectId,
        documentId,
        highlightId: null,
        noteId: null,
        syncSeq: 9,
      },
      {
        ...live,
        id: highlightId,
        projectId,
        documentId: null,
        highlightId,
        noteId: null,
        syncSeq: 10,
      },
      {
        ...live,
        id: noteId,
        projectId,
        documentId: null,
        highlightId: null,
        noteId,
        syncSeq: 11,
      },
    ],
    knowledgeLinks: [
      {
        ...live,
        id: linkId,
        fromType: "note",
        fromId: noteId,
        toType: "document",
        toId: documentId,
        relation: "backlink",
        createdAt: now,
        syncSeq: 12,
      },
      {
        ...live,
        id: otherId,
        fromType: "highlight",
        fromId: highlightId,
        toType: "note",
        toId: noteId,
        relation: "supports",
        createdAt: now,
        syncSeq: 13,
      },
    ],
  });
  return store;
}

test("[control:sqlite-exact-revisions] [criterion:IMPACT] one verified Space supplies raw live versions, including both link directions and the exact Highlight origin", async () => {
  const store = await library();
  try {
    expect(store.removalRevisions(end)).toEqual(practiceRows);
    expect(store.removalRevisions(convert)).toEqual([
      { kind: "document", id: documentId, syncSeq: 1 },
      ...practiceRows,
      { kind: "snapshot", id: snapshotId, syncSeq: 2 },
      { kind: "project", id: documentId, syncSeq: 9 },
      { kind: "project", id: highlightId, syncSeq: 10 },
      { kind: "link", id: otherId, syncSeq: 13 },
      { kind: "link", id: linkId, syncSeq: 12 },
    ]);
    expect(
      store.removalRevisions({
        kind: "delete_highlight",
        highlightId: otherId,
      }),
    ).toEqual([
      {
        kind: "highlight",
        id: otherId,
        syncSeq: 4,
        documentId: null,
        convertedFromDocumentId: documentId,
      },
    ]);
    expect(store.removalRevisions(deleteNote)).toEqual([
      { kind: "note", id: noteId, syncSeq: 7 },
      { kind: "card", id: otherId, syncSeq: 15 },
      { kind: "enrolment", id: otherId, syncSeq: 16 },
      { kind: "project", id: noteId, syncSeq: 11 },
      { kind: "link", id: otherId, syncSeq: 13 },
      { kind: "link", id: linkId, syncSeq: 12 },
    ]);
    expect(
      store.removalRevisions({ kind: "delete_highlight", highlightId: linkId }),
    ).toBeNull();
    store.applyDelta({
      ...emptyDelta,
      recallCards: [{ ...card, id: linkId, syncSeq: 0 }],
    });
    expect(store.removalRevisions(end)).toBeNull();
    store.clearVerifiedUserId();
    expect(store.removalRevisions(deleteNote)).toBeNull();
    store.setActiveSpaceOwner(spaceId, "owner");
    store.applyDelta({
      ...emptyDelta,
      recallCards: [{ ...card, id: linkId, noteId, syncSeq: 18, syncXid: 2 }],
    });
    expect(store.removalRevisions(end)).toBeNull();
    expect(store.removalRevisions(deleteNote)).toBeNull();
  } finally {
    store.close();
  }
});

function confirmation(
  store: ReturnType<typeof createLocalSpaceStore>,
  action: RemovalAction,
  clientOpId = "remove",
) {
  const rows = store.removalRevisions(action);
  if (!rows) throw new Error("Expected a synced selection");
  return {
    kind: "removal.confirm",
    clientOpId,
    action,
    spaceId,
    basis: { kind: "cached", rows },
  } as const;
}
const ids = (rows: readonly { id: string }[]) =>
  rows.map((row) => row.id).sort();

test("[control:sqlite-restore-index] [criterion:IMPACT] Undo restores the same Documents, links, Projects and FTS page after conversion or deletion", async () => {
  const store = await library();
  try {
    const op = confirmation(store, convert);
    const search = { spaceId, query: "Orchard" };
    const original = store.searchLocalLibrary(search);
    expect(ids(original)).toEqual([documentId, highlightId, noteId, otherId]);
    store.enqueueSyncOp(op);
    expect(store.removalOverlay(spaceId)).toEqual({
      document: new Set([documentId]),
      conversion: new Set([highlightId]),
      highlight: new Set(),
      note: new Set(),
    });
    expect(store.removalOverlay(otherId).conversion.size).toBe(0);
    expect(store.listDocuments()).toEqual([]);
    expect(store.getDocumentById(documentId)).toBeNull();
    expect(store.getLatestSnapshot(documentId)).toBeNull();
    expect(store.listHighlights(documentId)).toEqual([]);
    expect(store.getHighlightById(highlightId)).toMatchObject({
      document_id: null,
      converted_from_document_id: documentId,
      attributed_to: "Jean",
      attributed_work: "Orchard",
      attributed_locator: "14",
      anchor_json: null,
    });
    expect(ids(store.listProjectItems())).toEqual([highlightId, noteId]);
    expect(ids(store.listKnowledgeLinks())).toEqual([otherId]);
    expect(ids(store.listDueRecallCards(now))).toEqual([cardId, otherId]);
    expect(
      store.searchLocalLibrary({
        ...search,
        projectIds: [projectId],
        types: ["highlight"],
      }),
    ).toMatchObject([{ id: highlightId, documentId: null }]);
    expect(store.removalRevisions(convert)).toEqual(op.basis.rows);
    store.discard(op.clientOpId);
    expect(store.searchLocalLibrary(search)).toEqual(original);
    expect(ids(store.listHighlights(documentId))).toEqual([highlightId]);

    const all = confirmation(store, { ...convert, includeHighlights: true });
    store.enqueueSyncOp(all);
    store.markOutboxInFlight([all.clientOpId]);
    expect(ids(store.listHighlights())).toEqual([otherId]);
    expect(store.getHighlightById(highlightId)).toBeNull();
    expect(ids(store.listRecallCards())).toEqual([otherId]);
    expect(ids(store.listLearningEnrolments())).toEqual([otherId]);
    expect(ids(store.listProjectItems(projectId))).toEqual([noteId]);
    expect(store.listKnowledgeLinks()).toEqual([]);
    expect(ids(store.searchLocalLibrary({ ...search, limit: 2 }))).toEqual([
      noteId,
      otherId,
    ]);
    expect(ids(store.searchLocalSpace(search.query).highlights)).toEqual([
      otherId,
    ]);
    store.clearOutboxInFlight([all.clientOpId]);
    store.discard(all.clientOpId);
    expect(store.searchLocalLibrary(search)).toEqual(original);

    const note = confirmation(store, deleteNote, "remove-note");
    store.enqueueSyncOp(note);
    expect(
      store.getPendingDeletionTitle(spaceId, note.clientOpId, deleteNote),
    ).toBe("Orchard");
    expect(
      store.getPendingDeletionTitle(otherId, note.clientOpId, deleteNote),
    ).toBeNull();
    expect(store.getNoteById(noteId)).toBeNull();
    expect(store.listNotes()).toEqual([]);
    expect(ids(store.listLearningEnrolments("active"))).toEqual([enrolmentId]);
    expect(ids(store.listProjectItems())).toEqual([documentId, highlightId]);
    expect(ids(store.listDueRecallCards(now))).toEqual([cardId]);
    expect(ids(store.searchLocalLibrary(search))).toEqual([
      documentId,
      highlightId,
      otherId,
    ]);
    store.markFailed(note.clientOpId, "stale_base");
    expect(
      store.getPendingDeletionTitle(spaceId, note.clientOpId, deleteNote),
    ).toBeNull();
    expect(store.searchLocalLibrary(search)).toEqual(original);
  } finally {
    store.close();
  }
});

const send = (
  store: ReturnType<typeof createLocalSpaceStore>,
  fetchFn: SyncFetch,
  nowIso = now,
) =>
  flushOutbox({
    store,
    spaceId,
    fetchFn,
    nowIso,
    authToken: "owner",
    apiBaseUrl: "http://api.local",
  });
function receipt(op: RemovalConfirmSyncOp, entityId: string) {
  return {
    clientOpId: op.clientOpId,
    kind: op.kind,
    status: "applied",
    entityId,
    serverRecord: {
      spaceId,
      action: op.action,
      appliedAt: now,
      highlightCount: 1,
      cardCount: 1,
      enrolmentCount: 1,
    },
  };
}
const readOps = (init?: RequestInit) =>
  SyncPushInputSchema.parse(JSON.parse(String(init?.body))).ops;

test("[control:sqlite-lost-reply] [criterion:END] [criterion:REPLAY] a lost reply repeats the same selection once and a later enrolment keeps its own card", async () => {
  const dir = mkdtempSync(join(tmpdir(), "almetia-removal-"));
  const path = join(dir, "space.db");
  let store = await library(path);
  try {
    const op = confirmation(store, end);
    const searches = store.searchLocalLibrary({ spaceId, query: "Orchard" });
    store.enqueueSyncOp(op);
    expect(ids(store.listRecallCards())).toEqual([otherId]);
    expect(ids(store.listLearningEnrolments())).toEqual([otherId]);
    expect(store.getHighlightById(highlightId)?.text).toBe("Orchard");
    expect(store.searchLocalLibrary({ spaceId, query: "Orchard" })).toEqual(
      searches,
    );
    expect(ids(store.listProjectItems())).toEqual([
      documentId,
      highlightId,
      noteId,
    ]);
    const sent: SyncPushOp[] = [];
    const lost = await send(store, async (_, init) => {
      sent.push(...readOps(init));
      throw new Error("lost response");
    });
    expect(lost).toEqual({
      flushedCount: 0,
      failedCount: 0,
      queuedCount: 1,
      requiresSignIn: false,
    });
    store.close();
    store = await openStore(path);
    expect(ids(store.listDueRecallCards(now))).toEqual([otherId]);
    const ack = await send(
      store,
      async (_, init) => {
        sent.push(...readOps(init));
        return Response.json({
          results: [{ ...receipt(op, highlightId), replayed: true }],
        });
      },
      "2026-12-21T10:01:00.000Z",
    );
    expect(sent).toEqual([op, op]);
    expect(ack).toEqual({
      flushedCount: 1,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    });
    store.close();
    store = await openStore(path);
    expect(store.listOutbox()).toEqual([]);
    expect(ids(store.listDueRecallCards(now))).toEqual([otherId]);
    expect(ids(store.listLearningEnrolments())).toEqual([otherId]);
    store.applyDelta({
      ...emptyDelta,
      learningEnrolments: [
        { ...enrolment, id: linkId, syncSeq: 17, syncXid: 2 },
      ],
      recallCards: [{ ...card, id: linkId, syncSeq: 18, syncXid: 2 }],
    });
    expect(ids(store.listDueRecallCards(now))).toEqual([otherId, linkId]);
    expect(ids(store.listLearningEnrolments())).toEqual([otherId, linkId]);
    store.applyDelta({
      ...emptyDelta,
      learningEnrolments: [
        { ...enrolment, deletedAt: now, syncSeq: 19, syncXid: 2 },
      ],
      recallCards: [{ ...card, deletedAt: now, syncSeq: 20, syncXid: 2 }],
    });
    expect(ids(store.listDueRecallCards(now))).toEqual([otherId, linkId]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[control:sqlite-stale-receipt] [criterion:ORIGIN] stale confirmation keeps the original origin and rejects a misdirected receipt", async () => {
  const store = await library();
  try {
    const action = { kind: "delete_highlight", highlightId } as const;
    const op = confirmation(store, action);
    store.enqueueSyncOp(op);
    expect(store.getPendingDeletionTitle(spaceId, op.clientOpId, action)).toBe(
      "Orchard",
    );
    const result = receipt(op, highlightId);
    const wrong = await send(store, async () =>
      Response.json({ results: [{ ...result, entityId: otherId }] }),
    );
    expect(wrong.queuedCount).toBe(1);
    store.applyDelta({
      ...emptyDelta,
      highlights: [
        {
          ...passage,
          documentId: null,
          convertedFromDocumentId: documentId,
          syncSeq: 17,
          syncXid: 2,
        },
      ],
    });
    expect(ids(store.listHighlights())).toEqual([highlightId, otherId]);
    expect(
      store.getPendingDeletionTitle(spaceId, op.clientOpId, action),
    ).toBeNull();
    const sent: SyncPushOp[] = [];
    const report = await send(
      store,
      async (_, init) => {
        sent.push(...readOps(init));
        return Response.json({
          results: [
            {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "conflict",
              reason: "stale_base",
              message: "Changed origin",
            },
          ],
        });
      },
      "2026-12-21T10:01:00.000Z",
    );
    expect(sent).toEqual([op]);
    expect(report.failedCount).toBe(1);
    expect(store.getOutboxItem(op.clientOpId)?.error_reason).toBe(
      "stale_base: Changed origin",
    );
    expect(ids(store.listRecallCards())).toEqual([cardId, otherId]);
    expect(ids(store.listProjectItems())).toEqual([
      documentId,
      highlightId,
      noteId,
    ]);
    store.retry(op.clientOpId);
    expect(store.getOutboxItem(op.clientOpId)?.status).toBe("failed");
  } finally {
    store.close();
  }
});

test("[control:sqlite-space-switch] [criterion:REPLAY] a changed Space cannot send or acknowledge a removal and a preview only covers the original selection", async () => {
  const store = await library();
  try {
    const op = {
      ...confirmation(store, end),
      basis: {
        kind: "preview",
        previewKey: "f".repeat(64),
        expiresAt: "2026-12-21T10:15:00.000Z",
      },
    } as const;
    store.enqueueSyncOp(op);
    store.setActiveSpaceId(otherId);
    let calls = 0;
    const reply = async () => {
      calls++;
      store.setActiveSpaceId(otherId);
      return Response.json({ results: [receipt(op, highlightId)] });
    };
    await send(store, reply);
    expect(calls).toBe(0);
    store.setActiveSpaceId(spaceId);
    store.setActiveSpaceOwner(spaceId, "owner");
    expect(ids(store.listDueRecallCards(now))).toEqual([otherId]);
    await send(store, reply);
    expect(calls).toBe(1);
    expect(store.getOutboxItem(op.clientOpId)?.status).toBe("queued");
    store.setActiveSpaceId(spaceId);
    store.setActiveSpaceOwner(spaceId, "owner");
    store.applyDelta({
      ...emptyDelta,
      learningEnrolments: [
        { ...enrolment, id: linkId, syncSeq: 17, syncXid: 2 },
      ],
      recallCards: [{ ...card, id: linkId, syncSeq: 18, syncXid: 2 }],
    });
    expect(ids(store.listDueRecallCards(now))).toEqual([otherId, linkId]);
  } finally {
    store.close();
  }
});

function draftDelete(
  store: ReturnType<typeof createLocalSpaceStore>,
  standalone: boolean,
) {
  const create = standalone
    ? ({
        kind: "highlight.standalone.create",
        text: "Orchard",
        provenance: "unverified",
        clientOpId: "create",
      } as const)
    : ({
        kind: "highlight.create",
        documentId,
        text: "Orchard",
        clientOpId: "create",
      } as const);
  store.enqueueSyncOp(create, { pendingHighlightId: "draft" });
  const deletion = {
    kind: "highlight.delete",
    clientOpId: "delete",
    id: "draft",
  } as const;
  const depends = {
    pendingHighlightId: "draft",
    dependsOnOpId: create.clientOpId,
  };
  store.enqueueSyncOp(deletion, depends);
  return { deletion, depends };
}

test.each([false, true])(
  "[control:sqlite-bind-draft] [criterion:ORIGIN] create binds a dependent delete and late draft references to the accepted revision (standalone %p)",
  async (standalone) => {
    const store = await openStore();
    try {
      const { deletion, depends } = draftDelete(store, standalone);
      expect(store.removalOverlay(spaceId).highlight).toEqual(
        new Set(["draft"]),
      );
      expect(store.removalOverlay(otherId).highlight.size).toBe(0);
      const parent = standalone ? null : documentId;
      const sent: SyncPushOp[] = [];
      const result = await send(store, async (_, init) => {
        const ops = readOps(init);
        sent.push(...ops);
        return Response.json({
          results: ops.map((op) =>
            op.kind === "highlight.delete"
              ? {
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "conflict",
                  reason: "stale_base",
                  message: "Changed",
                }
              : {
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  entityId: highlightId,
                  serverRecord: { ...passage, documentId: parent },
                },
          ),
        });
      });
      const expected = {
        ...deletion,
        id: highlightId,
        baseSyncSeq: 3,
        origin: { documentId: parent, convertedFromDocumentId: null },
      };
      expect(sent.slice(1)).toEqual([expected]);
      expect(result.failedCount).toBe(1);
      store.applyDelta({
        ...emptyDelta,
        highlights: [
          { ...passage, documentId: parent, syncSeq: 16, syncXid: 2 },
        ],
      });
      store.enqueueSyncOp({ ...deletion, clientOpId: "late" }, depends);
      expect(
        JSON.parse(store.getOutboxItem("late")?.payload_json ?? "null"),
      ).toEqual({ ...expected, clientOpId: "late" });
      expect(ids(store.listHighlights())).toEqual([highlightId]);
    } finally {
      store.close();
    }
  },
);

test.each([false, true])(
  "[control:sqlite-revisionless-restart] [criterion:REPLAY] a revisionless reply waits through restart for a matching delta (standalone %p)",
  async (standalone) => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-hold-"));
    const path = join(dir, "space.db");
    let store = await openStore(path);
    try {
      draftDelete(store, standalone);
      const sent: SyncPushOp[] = [];
      const reply: SyncFetch = async (_, init) => {
        const ops = readOps(init);
        sent.push(...ops);
        return Response.json({
          results: ops.map((op) => ({
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "applied",
            replayed: true,
            entityId: highlightId,
          })),
        });
      };
      await send(store, reply);
      expect(store.getOutboxItem("delete")?.awaiting_revision).toBe(1);
      store.close();
      store = await openStore(path);
      const parent = standalone ? null : documentId;
      store.applyDelta({
        ...emptyDelta,
        highlights: [
          { ...passage, documentId: parent, syncSeq: 0, syncXid: 1 },
        ],
      });
      await send(store, reply);
      expect(sent.length).toBe(1);
      store.applyDelta({
        ...emptyDelta,
        highlights: [
          { ...passage, documentId: parent, syncSeq: 17, syncXid: 2 },
        ],
      });
      await send(store, reply);
      expect(sent.slice(1)).toEqual([
        {
          kind: "highlight.delete",
          clientOpId: "delete",
          id: highlightId,
          baseSyncSeq: 17,
          origin: { documentId: parent, convertedFromDocumentId: null },
        },
      ]);
      expect(store.getHighlightById(highlightId)).toBeNull();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("[control:sqlite-origin-change] [criterion:ORIGIN] a revisionless create cannot follow a changed Document or retry an unversioned delete", async () => {
  const store = await openStore();
  try {
    draftDelete(store, false);
    const sent: SyncPushOp[] = [];
    const reply: SyncFetch = async (_, init) => {
      const ops = readOps(init);
      sent.push(...ops);
      return Response.json({
        results: ops.map((op) => ({
          clientOpId: op.clientOpId,
          kind: op.kind,
          status: "applied",
          replayed: true,
          entityId: highlightId,
        })),
      });
    };
    await send(store, reply);
    store.applyDelta({
      ...emptyDelta,
      highlights: [
        { ...passage, documentId: otherId, syncSeq: 17, syncXid: 2 },
      ],
    });
    expect(store.getOutboxItem("delete")?.status).toBe("failed");
    store.retry("delete");
    await send(store, reply);
    expect(sent.map((op) => op.kind)).toEqual(["highlight.create"]);
    expect(store.getHighlightById(highlightId)?.document_id).toBe(otherId);
  } finally {
    store.close();
  }
});

test("a failure to read an enrolment stops the due count without dropping Pause [criterion:END]", async () => {
  const driver = await openAutoSqlite(":memory:");
  const failure = new Error("Cannot read the practice revision");
  let failRead = false;
  const store = createLocalSpaceStore({
    ...driver,
    all(query, values) {
      if (
        failRead &&
        values?.includes(highlightId) &&
        query.includes("retained_learning_enrolments")
      )
        throw failure;
      return driver.all(query, values);
    },
  });
  try {
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, "owner");
    store.applyDelta({
      ...emptyDelta,
      highlights: [passage],
      learningEnrolments: [enrolment],
      recallCards: [card],
    });
    expect(ids(store.listDueRecallCards(now))).toEqual([cardId]);
    store.enqueueSyncOp({
      kind: "learning.enrolment.set",
      clientOpId: "pause",
      subject,
      status: "paused",
      baseSyncSeq: 6,
      enrolmentId,
    });
    failRead = true;
    expect(() => store.listDueRecallCards(now)).toThrow(failure);
    failRead = false;
    expect(store.listDueRecallCards(now)).toEqual([]);
    expect(store.listOutbox().map((item) => item.id)).toEqual(["pause"]);
  } finally {
    store.close();
  }
});

test("[control:sqlite-pause-receipt] [criterion:END] Pause binds only the matching enrolment and a late receipt cannot replace fresh practice", async () => {
  const store = await library();
  try {
    const pause = {
      kind: "learning.enrolment.set",
      clientOpId: "pause",
      subject,
      status: "paused",
      baseSyncSeq: 6,
    } as const;
    store.enqueueSyncOp(pause);
    expect(ids(store.listDueRecallCards(now))).toEqual([otherId]);
    const sent: SyncPushOp[] = [];
    let during: string[] = [];
    await send(store, async (_, init) => {
      sent.push(...readOps(init));
      store.applyDelta({
        ...emptyDelta,
        learningEnrolments: [
          { ...enrolment, deletedAt: now, syncSeq: 17, syncXid: 2 },
          { ...enrolment, id: linkId, syncSeq: 18, syncXid: 2 },
        ],
        recallCards: [
          { ...card, deletedAt: now, syncSeq: 19, syncXid: 2 },
          { ...card, id: linkId, syncSeq: 20, syncXid: 2 },
        ],
      });
      during = ids(store.listDueRecallCards(now));
      return Response.json({
        results: [
          {
            clientOpId: pause.clientOpId,
            kind: pause.kind,
            status: "applied",
            entityId: enrolmentId,
            replayed: true,
          },
        ],
      });
    });
    expect(sent).toEqual([{ ...pause, enrolmentId }]);
    expect(during).toEqual([otherId, linkId]);
    expect(ids(store.listLearningEnrolments("active"))).toEqual([
      otherId,
      linkId,
    ]);
    expect(ids(store.listDueRecallCards(now))).toEqual([otherId, linkId]);
    store.enqueueSyncOp({ ...pause, clientOpId: "stale" });
    expect(ids(store.listDueRecallCards(now))).toEqual([otherId, linkId]);
    expect(
      JSON.parse(store.getOutboxItem("stale")?.payload_json ?? "null"),
    ).toEqual({ ...pause, clientOpId: "stale" });
  } finally {
    store.close();
  }
});

test("[control:sqlite-late-receipt] [criterion:ORIGIN] a late delete receipt cannot tombstone a converted Highlight", async () => {
  const store = await library();
  try {
    const op = {
      kind: "highlight.delete",
      id: highlightId,
      clientOpId: "delete",
      baseSyncSeq: 3,
      origin,
    } as const;
    store.enqueueSyncOp(op);
    expect(
      ids(
        store.searchLocalLibrary({
          spaceId,
          query: "Orchard",
          types: ["highlight"],
        }),
      ),
    ).toEqual([otherId]);
    const result = await send(store, async () => {
      store.applyDelta({
        ...emptyDelta,
        highlights: [
          {
            ...passage,
            documentId: null,
            convertedFromDocumentId: documentId,
            syncSeq: 17,
            syncXid: 2,
          },
        ],
      });
      return Response.json({
        results: [
          {
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "applied",
            entityId: highlightId,
            replayed: true,
          },
        ],
      });
    });
    expect(result.flushedCount).toBe(1);
    expect(
      store.getHighlightById(highlightId)?.converted_from_document_id,
    ).toBe(documentId);
    expect(
      ids(
        store.searchLocalLibrary({
          spaceId,
          query: "Orchard",
          types: ["highlight"],
        }),
      ),
    ).toEqual([highlightId, otherId]);
  } finally {
    store.close();
  }
});

test("[control:sqlite-partial-pull] [criterion:IMPACT] indexed conversion survives a partial pull and releases the receipt when the server version arrives", async () => {
  const store = await library();
  try {
    const op = confirmation(store, convert);
    const search = { spaceId, query: "Jean" };
    store.enqueueSyncOp(op);
    expect(ids(store.searchLocalLibrary(search))).toEqual([highlightId]);
    expect(store.getStats()).toMatchObject({
      documentsCount: 0,
      highlightsCount: 2,
      notesCount: 1,
    });
    expect(store.getDocumentDownloadState(documentId)).toBe("not_downloaded");
    store.discard(op.clientOpId);
    expect(ids(store.searchLocalLibrary(search))).toEqual([documentId]);
    store.enqueueSyncOp(op);
    const report = await send(store, async () =>
      Response.json({ results: [receipt(op, documentId)] }),
    );
    expect(report.flushedCount).toBe(1);
    store.enqueueSyncOp(op);
    expect(store.listOutbox()).toEqual([]);
    store.applyDelta({
      ...emptyDelta,
      hasMore: true,
      documents: [
        {
          ...live,
          id: documentId,
          kind: "web",
          title: "Orchard",
          author: "Jean",
          canonicalUrl: null,
          readingStatus: "archived",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 1,
          deletedAt: now,
          syncSeq: 17,
          syncXid: 2,
        },
      ],
    });
    store.rebuildSearchIndex();
    expect(ids(store.searchLocalLibrary(search))).toEqual([highlightId]);
    expect(ids(store.listDueRecallCards(now))).toEqual([cardId, otherId]);
    store.applyDelta({
      ...emptyDelta,
      highlights: [
        {
          ...passage,
          documentId: null,
          convertedFromDocumentId: documentId,
          attributedTo: "Alice",
          syncSeq: 18,
          syncXid: 2,
        },
      ],
    });
    expect(ids(store.searchLocalLibrary(search))).toEqual([]);
    expect(
      ids(store.searchLocalLibrary({ ...search, query: "Alice" })),
    ).toEqual([highlightId]);
  } finally {
    store.close();
  }
});

test("[control:sqlite-replace] [criterion:REPLAY] absent targets, foreign Spaces and same-count replacements cannot remove unrelated records", async () => {
  const store = await library();
  try {
    const op = confirmation(store, end);
    const missing = {
      ...op,
      action: { kind: "delete_highlight", highlightId: linkId },
      basis: {
        kind: "preview",
        previewKey: "e".repeat(64),
        expiresAt: "2026-12-21T10:15:00.000Z",
      },
    } as const;
    store.enqueueOutbox("missing", "removal.confirm", {
      ...missing,
      clientOpId: "missing",
    });
    store.enqueueSyncOp({ ...op, clientOpId: "foreign", spaceId: otherId });
    store.enqueueSyncOp(
      { ...op, clientOpId: "draft" },
      { dependsOnOpId: "create", pendingHighlightId: highlightId },
    );
    store.enqueueSyncOp({
      ...op,
      basis: {
        kind: "cached",
        rows: op.basis.rows.map((row) =>
          row.kind === "card" ? { ...row, id: otherId } : row,
        ),
      },
    });
    store.enqueueSyncOp({
      kind: "project.create",
      clientOpId: "safe",
      name: "Birds",
    });
    const sent: SyncPushOp[] = [];
    await send(store, async (_, init) => {
      sent.push(...readOps(init));
      return Response.json({
        results: [
          {
            clientOpId: "safe",
            kind: "project.create",
            status: "applied",
            entityId: otherId,
          },
        ],
      });
    });
    expect(sent.map((o) => o.clientOpId)).toEqual(["safe"]);
    expect(ids(store.listDueRecallCards(now))).toEqual([cardId, otherId]);
    expect(ids(store.listLearningEnrolments())).toEqual([enrolmentId, otherId]);
  } finally {
    store.close();
  }
});

test("[control:sqlite-rollback] [criterion:REPLAY] a failed queue or receipt write leaves one recoverable selection and preserves the first error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "almetia-rollback-"));
  const path = join(dir, "space.db");
  const store = await library(path);
  const driver = await openAutoSqlite(path);
  try {
    const op = confirmation(store, deleteNote);
    driver.exec(
      "create trigger break_queue after insert on sync_outbox begin select raise(abort,'failed queue'); end",
    );
    expect(() => store.enqueueSyncOp(op)).toThrow("failed queue");
    expect(ids(store.listNotes())).toEqual([noteId]);
    expect(store.listOutbox()).toEqual([]);
    driver.exec("drop trigger break_queue");
    const stale = confirmation(store, end, "prior-conflict");
    store.enqueueSyncOp(stale);
    store.enqueueSyncOp(op);
    driver.exec(
      "create trigger break_ack after delete on sync_outbox begin select raise(abort,'failed acknowledgement'); end",
    );
    const sent: SyncPushOp[] = [];
    const reply: SyncFetch = async (_, init) => {
      const batch = readOps(init);
      sent.push(...batch);
      const result = receipt(op, noteId);
      return Response.json({
        results: [
          ...batch
            .filter((row) => row.clientOpId === stale.clientOpId)
            .map((row) => ({
              clientOpId: row.clientOpId,
              kind: row.kind,
              status: "conflict",
              reason: "stale_base",
              message: "Changed",
            })),
          {
            ...result,
            serverRecord: { ...result.serverRecord, highlightCount: 0 },
          },
        ],
      });
    };
    const report = await send(store, reply);
    expect(store.getOutboxItem(stale.clientOpId)?.error_reason).toBe(
      "stale_base: Changed",
    );
    expect(ids(store.listDueRecallCards(now))).toEqual([cardId]);
    expect(report.queuedCount).toBe(1);
    expect(store.getOutboxItem(op.clientOpId)?.error_reason).toContain(
      "failed acknowledgement",
    );
    expect(store.listNotes()).toEqual([]);
    driver.exec("drop trigger break_ack");
    store.discard(stale.clientOpId);
    const replay = await send(store, reply, "2026-12-21T10:01:00.000Z");
    expect(sent).toEqual([stale, op, op]);
    expect(replay.flushedCount).toBe(1);
    expect(store.listNotes()).toEqual([]);
    expect(store.listOutbox()).toEqual([]);
    expect(ids(store.listProjectItems())).toEqual([documentId, highlightId]);
  } finally {
    driver.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[control:sqlite-wrong-reply] [criterion:REPLAY] a mismatched Highlight receipt cannot release draft writes or switch Space", async () => {
  const store = await openStore();
  try {
    draftDelete(store, false);
    const sent: SyncPushOp[] = [];
    const reply: SyncFetch = async (_, init) => {
      const ops = readOps(init);
      sent.push(...ops);
      return Response.json({
        results: ops.map((op) => ({
          clientOpId: op.clientOpId,
          kind: op.kind,
          status: "applied",
          entityId: highlightId,
          serverRecord: { ...passage, documentId: otherId },
        })),
      });
    };
    await send(store, reply);
    expect(sent.map((op) => op.kind)).toEqual(["highlight.create"]);
    expect(store.getOutboxItem("create")?.status).toBe("queued");
    expect(store.resolveCreatedHighlightId(spaceId, "draft")).toBeNull();
    const late = await send(
      store,
      async () => {
        store.setActiveSpaceId(otherId);
        return Response.json({
          results: [
            {
              clientOpId: "create",
              kind: "highlight.create",
              status: "applied",
              entityId: highlightId,
              serverRecord: passage,
            },
          ],
        });
      },
      "2026-12-21T10:01:00.000Z",
    );
    expect(late.flushedCount).toBe(0);
    expect(store.getOutboxItem("delete")?.depends_on_op_id).toBe("create");
    expect(store.getHighlightById(highlightId, spaceId)).toBeNull();
  } finally {
    store.close();
  }
});

test("[control:sqlite-unrelated-draft] [criterion:REPLAY] a pending create cannot claim a delete for another Highlight", async () => {
  const store = await library();
  try {
    const { deletion, depends } = draftDelete(store, false);
    store.discard(deletion.clientOpId);
    store.enqueueSyncOp(
      { ...deletion, id: otherId, clientOpId: "unrelated" },
      depends,
    );
    const sent: SyncPushOp[] = [];
    await send(store, async (_, init) => {
      const ops = readOps(init);
      sent.push(...ops);
      return Response.json({
        results: ops.map((op) => ({
          clientOpId: op.clientOpId,
          kind: op.kind,
          status: "applied",
          entityId: linkId,
          serverRecord: { ...passage, id: linkId, syncSeq: 18, syncXid: 2 },
        })),
      });
    });
    expect(sent.map((op) => op.kind)).toEqual(["highlight.create"]);
    expect(store.getOutboxItem("unrelated")?.status).toBe("failed");
    expect(store.getHighlightById(otherId)?.text).toBe("Orchard");
  } finally {
    store.close();
  }
});

test("[control:sqlite-server-preview] [criterion:IMPACT] an online preview can cover incomplete local dependencies without inventing revisions", async () => {
  const store = await library();
  try {
    const action = { kind: "delete_highlight", highlightId } as const;
    const op = {
      kind: "removal.confirm",
      clientOpId: "preview",
      spaceId,
      action,
      basis: {
        kind: "preview",
        previewKey: "b".repeat(64),
        expiresAt: "2026-12-21T10:15:00.000Z",
      },
    } as const;
    store.applyDelta({
      ...emptyDelta,
      projectItems: [
        {
          ...live,
          id: "provisional",
          projectId: otherId,
          documentId: null,
          highlightId,
          noteId: null,
          syncSeq: 0,
        },
      ],
    });
    expect(store.removalRevisions(action)).toBeNull();
    store.enqueueSyncOp(op);
    const sent: SyncPushOp[] = [];
    const report = await send(store, async (_, init) => {
      sent.push(...readOps(init));
      return Response.json({ results: [receipt(op, highlightId)] });
    });
    expect(sent).toEqual([op]);
    expect(report.flushedCount).toBe(1);
    expect(ids(store.listHighlights())).toEqual([otherId]);
    expect(ids(store.listProjectItems())).toEqual([documentId, noteId]);
  } finally {
    store.close();
  }
});
