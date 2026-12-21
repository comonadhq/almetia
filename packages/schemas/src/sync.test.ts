import { describe, expect, test } from "bun:test";
import {
  canonicalSyncPushOpMaterial,
  requiredScopesForSyncPushOp,
  SYNC_PUSH_MAX_BATCH_SIZE,
  SYNC_PUSH_OP_KINDS,
  SYNC_PUSH_WRITE_SCOPES,
  SyncCaptureEventSchema,
  McpSyncPushInputSchema,
  type SyncPushOpInput,
  SyncPushInputSchema,
  SyncPushOpResultSchema,
  SyncPushOpSchema,
} from "./sync";

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";
const ISO_TS = "2026-11-30T12:00:00.000Z";

function makeSampleOps() {
  return [
    {
      clientOpId: "op-1",
      kind: "project.create",
      name: "Stoicism",
    },
    {
      clientOpId: "op-2",
      kind: "project.update",
      id: UUID_A,
      name: "Stoicism v2",
      baseUpdatedAt: ISO_TS,
    },
    {
      clientOpId: "op-3",
      kind: "project.delete",
      id: UUID_A,
    },
    {
      clientOpId: "op-4",
      kind: "project.items.add",
      projectId: UUID_A,
      items: [{ kind: "document", documentId: UUID_B }],
    },
    {
      clientOpId: "op-5",
      kind: "project.items.remove",
      projectId: UUID_A,
      items: [{ kind: "highlight", highlightId: UUID_B }],
    },
    {
      clientOpId: "op-6",
      kind: "highlight.create",
      documentId: UUID_A,
      text: "Anchored excerpt",
      anchor: {
        snapshotId: UUID_B,
        exact: "Anchored excerpt",
        prefix: "",
        suffix: "",
        startOffset: 0,
        endOffset: 16,
      },
    },
    {
      clientOpId: "op-6b",
      kind: "highlight.update",
      id: UUID_A,
      note: "Updated margin note",
      color: "amber",
      baseSyncSeq: 7,
      baseUpdatedAt: ISO_TS,
    },
    {
      clientOpId: "op-6c",
      kind: "highlight.delete",
      id: UUID_A,
    },
    {
      clientOpId: "op-7",
      kind: "highlight.standalone.create",
      text: "Standalone aphorism",
      provenance: "verified",
      attributedTo: "Seneca",
    },
    {
      clientOpId: "op-8",
      kind: "highlight.standalone.update",
      id: UUID_A,
      note: "Updated reflection",
      baseUpdatedAt: ISO_TS,
    },
    {
      clientOpId: "op-9",
      kind: "document.triage",
      documentId: UUID_A,
      readingStatus: "archived",
      brainStatus: "evergreen",
      baseUpdatedAt: ISO_TS,
    },
    {
      clientOpId: "op-10",
      kind: "document.update_progress",
      documentId: UUID_A,
      readingProgress: 0.75,
      baseSyncSeq: 42,
    },
    {
      clientOpId: "op-11",
      kind: "document.delete",
      documentId: UUID_A,
    },
    {
      clientOpId: "op-12",
      kind: "note.upsert",
      slug: "stoic-notes",
      title: "Stoic Notes",
      bodyMarkdown: "Focus on what you control.",
      baseUpdatedAt: ISO_TS,
    },
    {
      clientOpId: "op-13",
      kind: "recall.review",
      cardId: UUID_A,
      rating: 3,
      eventId: UUID_B,
      reviewedAt: ISO_TS,
    },
    {
      clientOpId: "op-14",
      kind: "capture.create",
      provider: "ios_share",
      url: "https://example.com/essay",
      projectId: UUID_A,
      fallbackToInbox: true,
    },
    {
      clientOpId: "op-15",
      kind: "learning.enrolment.set",
      subject: { kind: "highlight", highlightId: UUID_A },
      status: "active",
    },
    {
      clientOpId: "op-16",
      kind: "learning.enrolment.bulk_pause",
      projectId: UUID_A,
      status: "paused",
    },
    {
      clientOpId: "op-17",
      kind: "project.learning_pause.set",
      projectId: UUID_A,
      learningPaused: true,
    },
    {
      clientOpId: "op-18",
      kind: "review.event.record",
      event: {
        mode: "recall",
        clientEventId: UUID_B,
        cardId: UUID_A,
        rating: 3,
        reviewedAt: ISO_TS,
      },
    },
    {
      clientOpId: "op-19",
      kind: "removal.confirm",
      spaceId: UUID_A,
      action: { kind: "delete_note", noteId: UUID_B },
      basis: {
        kind: "cached",
        rows: [{ kind: "note", id: UUID_B, syncSeq: 12 }],
      },
    },
  ] as const;
}

describe("sync.push and capture_events pull schemas", () => {
  test("enforces 1..100 batch size bounds on SyncPushInputSchema", () => {
    expect(SyncPushInputSchema.safeParse({ ops: [] }).success).toBe(false);

    const maxBatch = Array.from(
      { length: SYNC_PUSH_MAX_BATCH_SIZE },
      (_, idx) => ({
        clientOpId: `op-${idx}`,
        kind: "project.delete" as const,
        id: UUID_A,
      }),
    );
    expect(SyncPushInputSchema.safeParse({ ops: maxBatch }).success).toBe(true);

    const oversized = [
      ...maxBatch,
      {
        clientOpId: "op-overflow",
        kind: "project.delete" as const,
        id: UUID_A,
      },
    ];
    expect(SyncPushInputSchema.safeParse({ ops: oversized }).success).toBe(
      false,
    );
  });

  test("parses all discriminated op kinds, rejects empty highlight.update patches, rejects missing triage statuses, and rejects unknown keys [criterion:OPS-2]", () => {
    const sample = makeSampleOps();
    const parsed = SyncPushInputSchema.parse({ ops: [...sample] });
    expect(parsed.ops.map((op) => op.kind)).toEqual([...SYNC_PUSH_OP_KINDS]);

    expect(
      SyncPushOpSchema.safeParse({
        clientOpId: "empty-hl-update",
        kind: "highlight.update",
        id: UUID_A,
        baseSyncSeq: 3,
      }).success,
    ).toBe(false);

    expect(
      SyncPushOpSchema.safeParse({
        clientOpId: "missing-base-hl-update",
        kind: "highlight.update",
        id: UUID_A,
        note: "Missing baseSyncSeq",
      }).success,
    ).toBe(false);

    expect(
      SyncPushOpSchema.safeParse({
        clientOpId: "valid-hl-update-clear-note",
        kind: "highlight.update",
        id: UUID_A,
        note: null,
        color: null,
        baseSyncSeq: 0,
      }).success,
    ).toBe(true);

    expect(
      SyncPushOpSchema.safeParse({
        clientOpId: "bad-triage",
        kind: "document.triage",
        documentId: UUID_A,
      }).success,
    ).toBe(false);

    expect(
      SyncPushOpSchema.safeParse({
        clientOpId: "extra-standalone",
        kind: "highlight.standalone.create",
        text: "Strictness test",
        extraField: true,
      }).success,
    ).toBe(false);
  });

  test("maps every op kind to exact entity write scopes within SYNC_PUSH_WRITE_SCOPES", () => {
    const allowed = new Set<string>(SYNC_PUSH_WRITE_SCOPES);
    const parsed = SyncPushInputSchema.parse({ ops: [...makeSampleOps()] });

    const byKind = new Map(parsed.ops.map((op) => [op.kind, op]));
    for (const op of parsed.ops) {
      const scopes = requiredScopesForSyncPushOp(op);
      expect(scopes.length).toBeGreaterThan(0);
      for (const scope of scopes) {
        expect(allowed.has(scope)).toBe(true);
      }
    }

    const projectOp = byKind.get("project.create");
    const highlightOp = byKind.get("highlight.create");
    const reviewOp = byKind.get("recall.review");
    const noteOp = byKind.get("note.upsert");
    const captureWithProject = byKind.get("capture.create");
    if (
      !projectOp ||
      !highlightOp ||
      !reviewOp ||
      !noteOp ||
      !captureWithProject
    ) {
      throw new Error("Expected sample ops");
    }
    expect(requiredScopesForSyncPushOp(projectOp)).toEqual(["projects:write"]);
    expect(requiredScopesForSyncPushOp(highlightOp)).toEqual([
      "highlights:write",
    ]);
    expect(requiredScopesForSyncPushOp(reviewOp)).toEqual(["recall:write"]);
    expect(requiredScopesForSyncPushOp(noteOp)).toEqual(["brain:write"]);
    expect(requiredScopesForSyncPushOp(captureWithProject)).toEqual([
      "documents:write",
      "projects:write",
    ]);

    const captureWithoutProject = SyncPushOpSchema.parse({
      clientOpId: "op-cap-inbox",
      kind: "capture.create",
      url: "https://example.com/inbox-only",
    });
    expect(requiredScopesForSyncPushOp(captureWithoutProject)).toEqual([
      "documents:write",
    ]);

    const highlightUpdateOp = SyncPushOpSchema.parse({
      clientOpId: "op-hl-upd",
      kind: "highlight.update",
      id: UUID_A,
      color: "blue",
      baseSyncSeq: 5,
    });
    expect(requiredScopesForSyncPushOp(highlightUpdateOp)).toEqual([
      "highlights:write",
    ]);

    const highlightDeleteOp = SyncPushOpSchema.parse({
      clientOpId: "op-hl-del",
      kind: "highlight.delete",
      id: UUID_A,
    });
    expect(requiredScopesForSyncPushOp(highlightDeleteOp)).toEqual([
      "highlights:write",
    ]);

    const standaloneWithoutProject = SyncPushOpSchema.parse({
      clientOpId: "op-sh-inbox",
      kind: "highlight.standalone.create",
      text: "Passage without project",
    });
    expect(requiredScopesForSyncPushOp(standaloneWithoutProject)).toEqual([
      "highlights:write",
    ]);
    expect("fallbackToInbox" in standaloneWithoutProject).toBe(false);

    const standaloneWithProject = SyncPushOpSchema.parse({
      clientOpId: "op-sh-project",
      kind: "highlight.standalone.create",
      text: "Passage routed to project",
      projectId: UUID_A,
      fallbackToInbox: true,
    });
    expect(requiredScopesForSyncPushOp(standaloneWithProject)).toEqual([
      "highlights:write",
      "projects:write",
    ]);
  });

  test("computes deterministic key-order-independent canonical material per op", () => {
    const opA = SyncPushOpSchema.parse({
      clientOpId: "op-hash",
      kind: "project.update",
      id: UUID_A,
      name: "Alpha",
      baseUpdatedAt: ISO_TS,
    });
    const opB = SyncPushOpSchema.parse({
      baseUpdatedAt: ISO_TS,
      name: "Alpha",
      id: UUID_A,
      kind: "project.update",
      clientOpId: "op-hash",
    });
    const opDifferent = SyncPushOpSchema.parse({
      clientOpId: "op-hash",
      kind: "project.update",
      id: UUID_A,
      name: "Beta",
      baseUpdatedAt: ISO_TS,
    });

    expect(canonicalSyncPushOpMaterial(opA)).toBe(
      canonicalSyncPushOpMaterial(opB),
    );
    expect(canonicalSyncPushOpMaterial(opA)).not.toBe(
      canonicalSyncPushOpMaterial(opDifferent),
    );
  });

  test("validates applied, conflict, and rejected SyncPushOpResult variants and rejects raw payload on SyncCaptureEventSchema", () => {
    expect(
      SyncPushOpResultSchema.safeParse({
        clientOpId: "op-1",
        kind: "recall.review",
        status: "applied",
        replayed: false,
        entityId: UUID_A,
        card: {
          id: UUID_A,
          mode: "cloze",
          dueAt: ISO_TS,
          reps: 2,
          syncSeq: 12,
          syncXid: 1001,
        },
      }).success,
    ).toBe(true);

    expect(
      SyncPushOpResultSchema.safeParse({
        clientOpId: "op-2",
        kind: "document.triage",
        status: "conflict",
        replayed: false,
        reason: "stale_base",
        message: "Server row is newer than baseUpdatedAt",
        serverRecord: { id: UUID_A, readingStatus: "archived" },
      }).success,
    ).toBe(true);

    expect(
      SyncPushOpResultSchema.safeParse({
        clientOpId: "op-3",
        kind: "project.delete",
        status: "rejected",
        replayed: false,
        reason: "forbidden_scope",
        message: "Missing required scope: projects:write",
        missingScopes: ["projects:write"],
      }).success,
    ).toBe(true);

    const summary = {
      id: UUID_A,
      spaceId: UUID_B,
      provider: "ios_share",
      idempotencyKey: "cap-1",
      state: "completed",
      destinationProjectId: null,
      fallbackToInbox: true,
      resolvedToInbox: true,
      resultDocumentId: UUID_B,
      resultHighlightId: null,
      resultNoteId: null,
      errorCode: null,
      errorMessage: null,
      retryCount: 0,
      payloadPurgedAt: null,
      syncSeq: 7,
      syncXid: 101,
      createdAt: ISO_TS,
      updatedAt: ISO_TS,
      completedAt: ISO_TS,
    };
    expect(SyncCaptureEventSchema.safeParse(summary).success).toBe(true);
    expect(
      SyncCaptureEventSchema.safeParse({
        ...summary,
        payload: { secretHtml: "never synced" },
      }).success,
    ).toBe(false);
  });
});

test("offline confirmations bind the Space, target, origin and revision without exposing removal to MCP [control:offline-command]", () => {
  const row = {
    kind: "highlight",
    id: UUID_B,
    documentId: null,
    convertedFromDocumentId: UUID_A,
    syncSeq: 10,
  } as const;
  const op = {
    clientOpId: "confirmed",
    kind: "removal.confirm",
    spaceId: UUID_A,
    action: { kind: "delete_highlight", highlightId: UUID_B },
    basis: { kind: "cached", rows: [row] },
  } satisfies SyncPushOpInput;
  expect(SyncPushOpSchema.parse(op)).toEqual(op);
  expect(McpSyncPushInputSchema.safeParse({ ops: [op] }).success).toBe(false);
  for (const rows of [
    [],
    [row, row],
    [{ ...row, syncSeq: 0 }],
    [{ ...row, documentId: UUID_A }],
    [{ ...row, convertedFromDocumentId: undefined }],
    [{ ...row, id: UUID_A }],
  ]) {
    expect(
      SyncPushOpSchema.safeParse({ ...op, basis: { ...op.basis, rows } })
        .success,
    ).toBe(false);
  }
  const preview = {
    ...op,
    action: {
      kind: "delete_document",
      documentId: UUID_B,
      includeHighlights: true,
    },
    basis: { kind: "preview", expiresAt: ISO_TS, previewKey: "a".repeat(64) },
  };
  expect(requiredScopesForSyncPushOp(SyncPushOpSchema.parse(preview))).toEqual([
    "documents:write",
    "highlights:write",
  ]);
  const pause = {
    kind: "learning.enrolment.set",
    clientOpId: "p",
    status: "paused",
    subject: { kind: "highlight", highlightId: UUID_B },
    enrolmentId: UUID_A,
  } satisfies SyncPushOpInput;
  expect(SyncPushOpSchema.safeParse(pause).success).toBe(false);
  const first = {
    ...pause,
    status: "active",
    enrolmentId: null,
  } satisfies SyncPushOpInput;
  expect(
    SyncPushOpSchema.safeParse({ ...pause, enrolmentId: null }).success,
  ).toBe(false);
  expect(SyncPushOpSchema.safeParse({ ...first, baseSyncSeq: 1 }).success).toBe(
    false,
  );
  expect(SyncPushOpSchema.parse(first)).toEqual(first);
  expect(SyncPushOpSchema.parse({ ...pause, baseSyncSeq: 2 })).toEqual({
    ...pause,
    baseSyncSeq: 2,
  });
  const deletion = {
    kind: "highlight.delete",
    id: UUID_A,
    clientOpId: "delete",
    origin: { documentId: null, convertedFromDocumentId: UUID_B },
  } satisfies SyncPushOpInput;
  expect(SyncPushOpSchema.safeParse(deletion).success).toBe(false);
  expect(SyncPushOpSchema.parse({ ...deletion, baseSyncSeq: 2 })).toEqual({
    ...deletion,
    baseSyncSeq: 2,
  });
});
