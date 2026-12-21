import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createLocalSpaceStore,
  flushOutbox,
  openAutoSqlite,
  pullSpacePages,
  wipe,
} from "@almetia/sqlite-sync";
import { z } from "zod";
import {
  appendCanonicalLinkToMarkdown,
  commitMobileNoteDraftEdit,
  hydrateMissingMobileNoteDetail,
  readVerifiedNoteDetail,
  readVerifiedNotesView,
  reconcileMobileNoteEditorAfterSync,
  reloadVerifiedNoteDetail,
  resolveMobileNoteRouteAfterSync,
  saveMobileNoteDraft,
} from "./mobile-notes";
import {
  markMobileSpaceVerified,
  resetMobileSpaceVerificationState,
} from "./mobile-space-view";
import { getMobileSyncEpoch } from "./sync-lifecycle";

const SPACE_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "user-mobile-notes-1";
const NOTE_A_ID = "22222222-2222-4222-8222-222222222222";
const NOTE_B_ID = "33333333-3333-4333-8333-333333333333";
const DOC_A_ID = "44444444-4444-4444-8444-444444444444";

describe("mobile offline Evergreen Notes", () => {
  beforeEach(() => {
    resetMobileSpaceVerificationState();
  });

  test("lists verified notes, resolves backlinks, drafts canonical links offline, and flushes via sync.push", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);
    store.setActiveSpaceOwner(SPACE_ID, USER_ID);
    markMobileSpaceVerified({
      userId: USER_ID,
      spaceId: SPACE_ID,
      syncEpoch: getMobileSyncEpoch(),
      store,
    });

    store.applyDelta({
      cursorXid: 10,
      cursorSeq: 5,
      nextCursor: { xid: 10, seq: 5 },
      hasMore: false,
      documents: [
        {
          id: DOC_A_ID,
          spaceId: SPACE_ID,
          kind: "web",
          title: "How to Take Smart Notes",
          author: "Sönke Ahrens",
          canonicalUrl: "https://example.com/smart-notes",
          readingStatus: "reading",
          brainStatus: "active",
          fetchStatus: "ready",
          readingProgress: 0.4,
          syncSeq: 1,
          syncXid: 10,
          updatedAt: "2026-12-01T08:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [
        {
          id: NOTE_A_ID,
          spaceId: SPACE_ID,
          title: "Evergreen Notes",
          slug: "evergreen-notes",
          bodyMarkdown: "Atomic ideas compound.",
          syncSeq: 2,
          syncXid: 10,
          updatedAt: "2026-12-01T08:01:00.000Z",
          deletedAt: null,
        },
        {
          id: NOTE_B_ID,
          spaceId: SPACE_ID,
          title: "Spaced Repetition",
          slug: "spaced-repetition",
          bodyMarkdown: `Builds on [Evergreen Notes](almetia://note/${NOTE_A_ID}?rel=supports).`,
          syncSeq: 3,
          syncXid: 10,
          updatedAt: "2026-12-01T08:02:00.000Z",
          deletedAt: null,
        },
      ],
      knowledgeLinks: [
        {
          id: "55555555-5555-4555-8555-555555555555",
          spaceId: SPACE_ID,
          fromType: "note",
          fromId: NOTE_B_ID,
          toType: "note",
          toId: NOTE_A_ID,
          relation: "supports",
          syncSeq: 4,
          syncXid: 10,
          createdAt: "2026-12-01T08:02:01.000Z",
          deletedAt: null,
        },
      ],
      projects: [],
      projectItems: [],
      captureEvents: [],
    });

    const initialList = readVerifiedNotesView({
      sessionUserId: USER_ID,
      getStore: () => store,
    });
    expect(initialList.authorized).toBe(true);
    expect(initialList.notes.map((n) => n.id)).toEqual([NOTE_B_ID, NOTE_A_ID]);
    expect(initialList.notes[1]?.backlinkCount).toBe(1);

    const detailA = readVerifiedNoteDetail({
      routeId: NOTE_A_ID,
      sessionUserId: USER_ID,
      getStore: () => store,
    });
    expect(detailA.backlinks).toHaveLength(1);
    expect(detailA.backlinks[0]?.sourceNoteId).toBe(NOTE_B_ID);
    expect(detailA.backlinks[0]?.relation).toBe("supports");
    expect(detailA.linkCandidates.some((c) => c.entityId === DOC_A_ID)).toBe(
      true,
    );

    const docCandidate = detailA.linkCandidates.find(
      (c) => c.entityId === DOC_A_ID,
    );
    expect(docCandidate).toBeDefined();
    const updatedBody = appendCanonicalLinkToMarkdown(
      detailA.note?.bodyMarkdown ?? "",
      docCandidate ?? {
        entityType: "document",
        entityId: DOC_A_ID,
        label: "How to Take Smart Notes",
        subtitle: "Sönke Ahrens",
      },
      "supports",
    );
    expect(updatedBody).toContain(
      `[How to Take Smart Notes](almetia://document/${DOC_A_ID}?rel=supports)`,
    );

    const editOutcome = saveMobileNoteDraft({
      sessionUserId: USER_ID,
      getStore: () => store,
      noteId: NOTE_A_ID,
      title: "Evergreen Notes",
      slug: "evergreen-notes",
      bodyMarkdown: updatedBody,
      createdAtIso: "2026-12-01T09:00:00.000Z",
    });
    expect(editOutcome.kind).toBe("ok");

    const newDraftOutcome = saveMobileNoteDraft({
      sessionUserId: USER_ID,
      getStore: () => store,
      title: "Offline Synthesis",
      bodyMarkdown: `Cites [Evergreen Notes](almetia://note/${NOTE_A_ID}).`,
      createdAtIso: "2026-12-01T09:05:00.000Z",
    });
    expect(newDraftOutcome.kind).toBe("ok");
    const newDraftRouteId =
      newDraftOutcome.kind === "ok" ? newDraftOutcome.routeId : "";
    expect(newDraftRouteId.startsWith("draft:")).toBe(true);

    const offlineList = readVerifiedNotesView({
      sessionUserId: USER_ID,
      getStore: () => store,
    });
    expect(offlineList.notes).toHaveLength(3);
    expect(offlineList.notes[0]?.title).toBe("Offline Synthesis");
    expect(offlineList.notes[0]?.pendingSync).toBe(true);
    expect(offlineList.notes.find((n) => n.id === NOTE_A_ID)?.pendingSync).toBe(
      true,
    );

    const pushedPayloads: unknown[] = [];
    const createdServerId = "66666666-6666-4666-8666-666666666666";
    const report = await flushOutbox({
      store,
      apiBaseUrl: "http://127.0.0.1:3601",
      authToken: "token-1",
      spaceId: SPACE_ID,
      nowIso: "2026-12-01T09:10:00.000Z",
      fetchFn: async (_url, init) => {
        const parsed = z
          .object({
            ops: z.array(
              z.object({
                clientOpId: z.string(),
                noteId: z.string().optional(),
                slug: z.string(),
                title: z.string(),
                bodyMarkdown: z.string(),
              }),
            ),
          })
          .parse(JSON.parse(String(init?.body ?? "{}")));
        pushedPayloads.push(parsed.ops);
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op, index) => {
              const id = op.noteId ?? createdServerId;
              return {
                clientOpId: op.clientOpId,
                kind: "note.upsert",
                status: "applied",
                entityId: id,
                serverRecord: {
                  id,
                  spaceId: SPACE_ID,
                  title: op.title,
                  slug: op.slug,
                  bodyMarkdown: op.bodyMarkdown,
                  syncSeq: 20 + index,
                  syncXid: 11,
                  updatedAt: "2026-12-01T09:10:00.000Z",
                },
              };
            }),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(report).toEqual({
      flushedCount: 2,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    });
    expect(pushedPayloads).toHaveLength(1);
    expect(store.getNoteById(createdServerId)?.slug).toBe("offline-synthesis");

    await pullSpacePages({
      store,
      apiBaseUrl: "http://127.0.0.1:3601",
      authToken: "token-1",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            cursorXid: 11,
            cursorSeq: 25,
            nextCursor: { xid: 11, seq: 25 },
            hasMore: false,
            documents: [],
            snapshots: [],
            highlights: [],
            recallCards: [],
            notes: [],
            knowledgeLinks: [
              {
                id: "77777777-7777-4777-8777-777777777777",
                spaceId: SPACE_ID,
                fromType: "note",
                fromId: NOTE_A_ID,
                toType: "document",
                toId: DOC_A_ID,
                relation: "supports",
                syncSeq: 25,
                syncXid: 11,
                createdAt: "2026-12-01T09:10:01.000Z",
                deletedAt: null,
              },
            ],
            projects: [],
            projectItems: [],
            captureEvents: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    const syncedDetailA = readVerifiedNoteDetail({
      routeId: NOTE_A_ID,
      sessionUserId: USER_ID,
      getStore: () => store,
    });
    expect(syncedDetailA.outgoingLinks).toHaveLength(1);
    expect(syncedDetailA.outgoingLinks[0]?.to_id).toBe(DOC_A_ID);

    const unauthorized = readVerifiedNotesView({
      sessionUserId: "different-user",
      getStore: () => store,
    });
    expect(unauthorized.authorized).toBe(false);
    expect(unauthorized.notes).toEqual([]);

    wipe(store);
    expect(store.getTableRowCounts().notes).toBe(0);
    expect(store.getTableRowCounts().knowledgeLinks).toBe(0);
    store.close();
  });

  test("replaces draft route id across repeated offline edits and after sync without losing detail view", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);
    store.setActiveSpaceOwner(SPACE_ID, USER_ID);
    markMobileSpaceVerified({
      userId: USER_ID,
      spaceId: SPACE_ID,
      syncEpoch: getMobileSyncEpoch(),
      store,
    });

    const initial = saveMobileNoteDraft({
      sessionUserId: USER_ID,
      getStore: () => store,
      title: "Offline First Draft",
      slug: "offline-first-draft",
      bodyMarkdown: "Initial offline body.",
      createdAtIso: "2026-12-01T10:00:00.000Z",
    });
    expect(initial.kind).toBe("ok");
    const firstRouteId = initial.kind === "ok" ? initial.routeId : "";
    expect(firstRouteId.startsWith("draft:")).toBe(true);

    const replacedRoutes: string[] = [];
    const secondEdit = commitMobileNoteDraftEdit({
      currentRouteId: firstRouteId,
      sessionUserId: USER_ID,
      getStore: () => store,
      noteId: null,
      title: "Offline First Draft",
      slug: "offline-first-draft",
      bodyMarkdown: "Second offline revision.",
      createdAtIso: "2026-12-01T10:01:00.000Z",
      onReplaceRoute: (nextRouteId) => {
        replacedRoutes.push(nextRouteId);
      },
    });
    expect(secondEdit.kind).toBe("ok");
    if (secondEdit.kind !== "ok") {
      throw new Error("Expected ok outcome");
    }
    expect(secondEdit.replacedRoute).toBe(true);
    expect(secondEdit.routeId).not.toBe(firstRouteId);
    expect(replacedRoutes).toEqual([secondEdit.routeId]);
    expect(secondEdit.detail.note?.bodyMarkdown).toBe(
      "Second offline revision.",
    );
    expect(
      readVerifiedNoteDetail({
        routeId: firstRouteId,
        sessionUserId: USER_ID,
        getStore: () => store,
      }).note,
    ).toBeNull();

    const renamedEdit = commitMobileNoteDraftEdit({
      currentRouteId: secondEdit.routeId,
      sessionUserId: USER_ID,
      getStore: () => store,
      noteId: null,
      title: "Renamed Offline Draft",
      slug: "renamed-offline-draft",
      bodyMarkdown: "Third offline revision after slug edit.",
      createdAtIso: "2026-12-01T10:02:00.000Z",
      onReplaceRoute: (nextRouteId) => {
        replacedRoutes.push(nextRouteId);
      },
    });
    expect(renamedEdit.kind).toBe("ok");
    if (renamedEdit.kind !== "ok") {
      throw new Error("Expected ok outcome");
    }
    expect(renamedEdit.detail.note?.slug).toBe("renamed-offline-draft");
    expect(
      readVerifiedNotesView({
        sessionUserId: USER_ID,
        getStore: () => store,
      }).notes,
    ).toHaveLength(1);

    const syncedServerId = "88888888-8888-4888-8888-888888888888";
    await flushOutbox({
      store,
      apiBaseUrl: "http://127.0.0.1:3601",
      authToken: "token-1",
      spaceId: SPACE_ID,
      nowIso: "2026-12-01T10:03:00.000Z",
      fetchFn: async (_url, init) => {
        const parsed = z
          .object({
            ops: z.array(
              z.object({
                clientOpId: z.string(),
                slug: z.string(),
                title: z.string(),
                bodyMarkdown: z.string(),
              }),
            ),
          })
          .parse(JSON.parse(String(init?.body ?? "{}")));
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: "note.upsert",
              status: "applied",
              entityId: syncedServerId,
              serverRecord: {
                id: syncedServerId,
                spaceId: SPACE_ID,
                title: op.title,
                slug: op.slug,
                bodyMarkdown: op.bodyMarkdown,
                syncSeq: 30,
                syncXid: 12,
                updatedAt: "2026-12-01T10:03:00.000Z",
              },
            })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const postSync = resolveMobileNoteRouteAfterSync({
      routeId: renamedEdit.routeId,
      slug: "renamed-offline-draft",
      sessionUserId: USER_ID,
      getStore: () => store,
      onReplaceRoute: (nextRouteId) => {
        replacedRoutes.push(nextRouteId);
      },
    });
    expect(postSync.replacedRoute).toBe(true);
    expect(postSync.routeId).toBe(syncedServerId);
    expect(postSync.detail.note?.id).toBe(syncedServerId);
    expect(replacedRoutes[replacedRoutes.length - 1]).toBe(syncedServerId);
    store.close();
  });

  test("preserves originally hydrated Note base revision across background sync and repeated draft saves", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);
    store.setActiveSpaceOwner(SPACE_ID, USER_ID);
    markMobileSpaceVerified({
      userId: USER_ID,
      spaceId: SPACE_ID,
      syncEpoch: getMobileSyncEpoch(),
      store,
    });

    store.applyDelta({
      cursorXid: 10,
      cursorSeq: 2,
      nextCursor: { xid: 10, seq: 2 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [
        {
          id: NOTE_A_ID,
          spaceId: SPACE_ID,
          title: "Evergreen Notes",
          slug: "evergreen-notes",
          bodyMarkdown: "Revision A displayed in editor.",
          syncSeq: 2,
          syncXid: 10,
          updatedAt: "2026-12-01T08:01:00.000Z",
          deletedAt: null,
        },
      ],
      knowledgeLinks: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
    });

    const hydrated = readVerifiedNoteDetail({
      routeId: NOTE_A_ID,
      sessionUserId: USER_ID,
      getStore: () => store,
    });
    expect(hydrated.note?.baseSyncSeq).toBe(2);
    expect(hydrated.note?.baseUpdatedAt).toBe("2026-12-01T08:01:00.000Z");

    store.applyDelta({
      cursorXid: 11,
      cursorSeq: 5,
      nextCursor: { xid: 11, seq: 5 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [
        {
          id: NOTE_A_ID,
          spaceId: SPACE_ID,
          title: "Evergreen Notes Remote",
          slug: "evergreen-notes",
          bodyMarkdown: "Revision B from another device.",
          syncSeq: 5,
          syncXid: 11,
          updatedAt: "2026-12-01T10:00:00.000Z",
          deletedAt: null,
        },
      ],
      knowledgeLinks: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
    });

    const firstSave = commitMobileNoteDraftEdit({
      currentRouteId: NOTE_A_ID,
      sessionUserId: USER_ID,
      getStore: () => store,
      noteId: hydrated.note?.noteId ?? null,
      title: "Evergreen Notes",
      slug: "evergreen-notes",
      bodyMarkdown: "Revision A edited locally.",
      baseSyncSeq: hydrated.note?.baseSyncSeq,
      baseUpdatedAt: hydrated.note?.baseUpdatedAt,
      createdAtIso: "2026-12-01T10:01:00.000Z",
    });
    expect(firstSave.kind).toBe("ok");
    if (firstSave.kind !== "ok") {
      throw new Error("Expected ok outcome");
    }

    const firstOutbox = store.getOutboxItem(firstSave.draft.clientOpId);
    const firstPayload = z
      .object({
        baseSyncSeq: z.number(),
        baseUpdatedAt: z.string(),
      })
      .parse(JSON.parse(firstOutbox?.payload_json ?? "{}"));
    expect(firstPayload).toEqual({
      baseSyncSeq: 2,
      baseUpdatedAt: "2026-12-01T08:01:00.000Z",
    });
    expect(firstSave.detail.note?.baseSyncSeq).toBe(2);
    expect(firstSave.detail.note?.baseUpdatedAt).toBe(
      "2026-12-01T08:01:00.000Z",
    );

    const secondSave = commitMobileNoteDraftEdit({
      currentRouteId: NOTE_A_ID,
      sessionUserId: USER_ID,
      getStore: () => store,
      noteId: NOTE_A_ID,
      title: "Evergreen Notes",
      slug: "evergreen-notes",
      bodyMarkdown: "Revision A edited a second time.",
      createdAtIso: "2026-12-01T10:02:00.000Z",
    });
    expect(secondSave.kind).toBe("ok");
    if (secondSave.kind !== "ok") {
      throw new Error("Expected ok outcome");
    }
    const secondOutbox = store.getOutboxItem(secondSave.draft.clientOpId);
    const secondPayload = z
      .object({
        baseSyncSeq: z.number(),
        baseUpdatedAt: z.string(),
      })
      .parse(JSON.parse(secondOutbox?.payload_json ?? "{}"));
    expect(secondPayload).toEqual({
      baseSyncSeq: 2,
      baseUpdatedAt: "2026-12-01T08:01:00.000Z",
    });
    store.close();
  });

  test("preserves edits typed while mobile Note sync is running and keeps local text when sync fails", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);
    store.setActiveSpaceOwner(SPACE_ID, USER_ID);
    markMobileSpaceVerified({
      userId: USER_ID,
      spaceId: SPACE_ID,
      syncEpoch: getMobileSyncEpoch(),
      store,
    });

    const saved = saveMobileNoteDraft({
      sessionUserId: USER_ID,
      getStore: () => store,
      title: "  Field Notes  ",
      slug: "field-notes",
      bodyMarkdown: "Submitted paragraph.",
      createdAtIso: "2026-12-01T11:00:00.000Z",
    });
    expect(saved.kind).toBe("ok");
    if (saved.kind !== "ok") {
      throw new Error("Expected ok outcome");
    }

    const syncedServerId = "99999999-9999-4999-8999-999999999999";
    await flushOutbox({
      store,
      apiBaseUrl: "http://127.0.0.1:3601",
      authToken: "token-1",
      spaceId: SPACE_ID,
      nowIso: "2026-12-01T11:01:00.000Z",
      fetchFn: async (_url, init) => {
        const parsed = z
          .object({
            ops: z.array(
              z.object({
                clientOpId: z.string(),
                slug: z.string(),
                title: z.string(),
                bodyMarkdown: z.string(),
              }),
            ),
          })
          .parse(JSON.parse(String(init?.body ?? "{}")));
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: "note.upsert",
              status: "applied",
              entityId: syncedServerId,
              serverRecord: {
                id: syncedServerId,
                spaceId: SPACE_ID,
                title: op.title,
                slug: op.slug,
                bodyMarkdown: op.bodyMarkdown,
                syncSeq: 40,
                syncXid: 14,
                updatedAt: "2026-12-01T11:01:00.000Z",
              },
            })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const resolved = resolveMobileNoteRouteAfterSync({
      routeId: saved.routeId,
      slug: saved.draft.slug,
      sessionUserId: USER_ID,
      getStore: () => store,
    });
    expect(resolved.detail.note?.id).toBe(syncedServerId);

    const withIntervening = reconcileMobileNoteEditorAfterSync({
      store,
      clientOpId: saved.draft.clientOpId,
      submitted: {
        title: "  Field Notes  ",
        slug: "field-notes",
        bodyMarkdown: "Submitted paragraph.",
      },
      current: {
        title: "  Field Notes  ",
        slug: "field-notes",
        bodyMarkdown: "Submitted paragraph. Typed while sync ran.",
      },
      syncedNote: resolved.detail.note,
    });
    expect(withIntervening.outcome).toBe("synced_with_intervening_edits");
    expect(withIntervening.fields).toEqual({
      title: "Field Notes",
      slug: "field-notes",
      bodyMarkdown: "Submitted paragraph. Typed while sync ran.",
    });
    expect(withIntervening.updateHydratedBase).toBe(true);

    const withoutIntervening = reconcileMobileNoteEditorAfterSync({
      store,
      clientOpId: saved.draft.clientOpId,
      submitted: {
        title: "  Field Notes  ",
        slug: "field-notes",
        bodyMarkdown: "Submitted paragraph.",
      },
      current: {
        title: "  Field Notes  ",
        slug: "field-notes",
        bodyMarkdown: "Submitted paragraph.",
      },
      syncedNote: resolved.detail.note,
    });
    expect(withoutIntervening.outcome).toBe("synced");
    expect(withoutIntervening.fields).toEqual({
      title: "Field Notes",
      slug: "field-notes",
      bodyMarkdown: "Submitted paragraph.",
    });
    expect(withoutIntervening.updateHydratedBase).toBe(true);

    const conflicting = saveMobileNoteDraft({
      sessionUserId: USER_ID,
      getStore: () => store,
      noteId: syncedServerId,
      title: "Field Notes Local Conflict",
      slug: "field-notes",
      bodyMarkdown: "Unsynced conflict body.",
      baseSyncSeq: 40,
      baseUpdatedAt: "2026-12-01T11:01:00.000Z",
      createdAtIso: "2026-12-01T11:02:00.000Z",
    });
    expect(conflicting.kind).toBe("ok");
    if (conflicting.kind !== "ok") {
      throw new Error("Expected ok outcome");
    }
    store.markFailed(
      conflicting.draft.clientOpId,
      "Note has a newer version on the server",
    );

    const failedSync = reconcileMobileNoteEditorAfterSync({
      store,
      clientOpId: conflicting.draft.clientOpId,
      submitted: {
        title: "Field Notes Local Conflict",
        slug: "field-notes",
        bodyMarkdown: "Unsynced conflict body.",
      },
      current: {
        title: "Field Notes Local Conflict",
        slug: "field-notes",
        bodyMarkdown: "Unsynced conflict body. Plus more typing.",
      },
      syncedNote: resolved.detail.note,
    });
    expect(failedSync.outcome).toBe("failed");
    expect(failedSync.fields.bodyMarkdown).toBe(
      "Unsynced conflict body. Plus more typing.",
    );
    expect(failedSync.updateHydratedBase).toBe(false);
    expect(failedSync.statusMessage).toBe(
      "Note has a newer version on the server",
    );
    store.close();
  });

  test("reconciles open draft route on foreground Space-view updates and keeps failed drafts editable", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);
    store.setActiveSpaceOwner(SPACE_ID, USER_ID);
    markMobileSpaceVerified({
      userId: USER_ID,
      spaceId: SPACE_ID,
      syncEpoch: getMobileSyncEpoch(),
      store,
    });

    const created = saveMobileNoteDraft({
      sessionUserId: USER_ID,
      getStore: () => store,
      title: "Foreground Draft",
      slug: "foreground-draft",
      bodyMarkdown: "Draft created offline.",
      createdAtIso: "2026-12-01T12:00:00.000Z",
    });
    expect(created.kind).toBe("ok");
    if (created.kind !== "ok") {
      throw new Error("Expected ok outcome");
    }

    const syncedServerId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    await flushOutbox({
      store,
      apiBaseUrl: "http://127.0.0.1:3601",
      authToken: "token-1",
      spaceId: SPACE_ID,
      nowIso: "2026-12-01T12:01:00.000Z",
      fetchFn: async (_url, init) => {
        const parsed = z
          .object({
            ops: z.array(
              z.object({
                clientOpId: z.string(),
                slug: z.string(),
                title: z.string(),
                bodyMarkdown: z.string(),
              }),
            ),
          })
          .parse(JSON.parse(String(init?.body ?? "{}")));
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: "note.upsert",
              status: "applied",
              entityId: syncedServerId,
              serverRecord: {
                id: syncedServerId,
                spaceId: SPACE_ID,
                title: op.title,
                slug: op.slug,
                bodyMarkdown: op.bodyMarkdown,
                syncSeq: 50,
                syncXid: 15,
                updatedAt: "2026-12-01T12:01:00.000Z",
              },
            })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const replacedRoutes: string[] = [];
    const reloaded = reloadVerifiedNoteDetail({
      routeId: created.routeId,
      trackedDraftSlug: "foreground-draft",
      sessionUserId: USER_ID,
      getStore: () => store,
      onReplaceRoute: (nextRouteId) => {
        replacedRoutes.push(nextRouteId);
      },
    });
    expect(reloaded.replacedRoute).toBe(true);
    expect(reloaded.routeId).toBe(syncedServerId);
    expect(replacedRoutes).toEqual([syncedServerId]);
    expect(reloaded.detail.note?.id).toBe(syncedServerId);
    expect(reloaded.detail.note?.baseSyncSeq).toBe(50);

    const collidingDraft = store.enqueueNoteDraft({
      spaceId: SPACE_ID,
      title: "Colliding Foreground Draft",
      slug: "foreground-draft",
      bodyMarkdown: "Draft colliding with existing slug.",
      createdAtIso: "2026-12-01T12:02:00.000Z",
    });
    const collidingRouteId = `draft:${collidingDraft.clientOpId}`;
    store.markFailed(
      collidingDraft.clientOpId,
      "A Note with this slug already exists",
    );

    const failedReload = reloadVerifiedNoteDetail({
      routeId: collidingRouteId,
      trackedDraftSlug: "foreground-draft",
      sessionUserId: USER_ID,
      getStore: () => store,
      onReplaceRoute: (nextRouteId) => {
        replacedRoutes.push(nextRouteId);
      },
    });
    expect(failedReload.replacedRoute).toBe(false);
    expect(failedReload.routeId).toBe(collidingRouteId);
    expect(failedReload.detail.note?.id).toBe(collidingRouteId);
    expect(failedReload.detail.note?.noteId).toBeNull();
    expect(replacedRoutes).toEqual([syncedServerId]);
    store.close();
  });

  test("allocates a unique slug for repeated fresh mobile drafts and rejects explicit local slug collisions", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);
    store.setActiveSpaceOwner(SPACE_ID, USER_ID);
    markMobileSpaceVerified({
      userId: USER_ID,
      spaceId: SPACE_ID,
      syncEpoch: getMobileSyncEpoch(),
      store,
    });

    const firstMeeting = saveMobileNoteDraft({
      sessionUserId: USER_ID,
      getStore: () => store,
      title: "Meeting",
      bodyMarkdown: "First meeting notes.",
      createdAtIso: "2026-12-01T13:00:00.000Z",
    });
    expect(firstMeeting.kind).toBe("ok");
    if (firstMeeting.kind !== "ok") {
      throw new Error("Expected ok outcome");
    }
    expect(firstMeeting.draft.slug).toBe("meeting");

    const secondMeeting = saveMobileNoteDraft({
      sessionUserId: USER_ID,
      getStore: () => store,
      title: "Meeting",
      bodyMarkdown: "Second meeting notes.",
      createdAtIso: "2026-12-01T13:01:00.000Z",
    });
    expect(secondMeeting.kind).toBe("ok");
    if (secondMeeting.kind !== "ok") {
      throw new Error("Expected ok outcome");
    }
    expect(secondMeeting.draft.slug).toBe("meeting-2");

    const notesView = readVerifiedNotesView({
      sessionUserId: USER_ID,
      getStore: () => store,
    });
    expect(notesView.notes).toHaveLength(2);
    expect(notesView.notes.map((n) => n.slug)).toEqual([
      "meeting-2",
      "meeting",
    ]);
    expect(
      notesView.notes.find((n) => n.slug === "meeting")?.bodyMarkdown,
    ).toBe("First meeting notes.");
    expect(
      notesView.notes.find((n) => n.slug === "meeting-2")?.bodyMarkdown,
    ).toBe("Second meeting notes.");

    const collidingExplicitEdit = commitMobileNoteDraftEdit({
      currentRouteId: secondMeeting.routeId,
      sessionUserId: USER_ID,
      getStore: () => store,
      noteId: null,
      title: "Meeting",
      slug: "meeting",
      bodyMarkdown: "Attempt to collide on explicit slug edit.",
      createdAtIso: "2026-12-01T13:02:00.000Z",
    });
    expect(collidingExplicitEdit.kind).toBe("invalid");

    const collidingFreshExplicit = saveMobileNoteDraft({
      sessionUserId: USER_ID,
      getStore: () => store,
      title: "Third Meeting",
      slug: "meeting",
      bodyMarkdown: "Explicit collision.",
      createdAtIso: "2026-12-01T13:03:00.000Z",
    });
    expect(collidingFreshExplicit.kind).toBe("invalid");

    expect(
      readVerifiedNotesView({
        sessionUserId: USER_ID,
        getStore: () => store,
      }).notes.find((n) => n.slug === "meeting")?.bodyMarkdown,
    ).toBe("First meeting notes.");
    store.close();
  });

  test("rejects oversized mobile Note title or Markdown body before enqueueing or superseding an existing draft", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);
    store.setActiveSpaceOwner(SPACE_ID, USER_ID);
    markMobileSpaceVerified({
      userId: USER_ID,
      spaceId: SPACE_ID,
      syncEpoch: getMobileSyncEpoch(),
      store,
    });

    const valid = saveMobileNoteDraft({
      sessionUserId: USER_ID,
      getStore: () => store,
      title: "a".repeat(300),
      bodyMarkdown: "b".repeat(200_000),
      createdAtIso: "2026-12-01T14:00:00.000Z",
    });
    expect(valid.kind).toBe("ok");
    if (valid.kind !== "ok") {
      throw new Error("Expected boundary draft to succeed");
    }
    expect(
      readVerifiedNoteDetail({
        routeId: valid.routeId,
        sessionUserId: USER_ID,
        getStore: () => store,
      }).note?.title.length,
    ).toBe(300);

    const tooLongTitle = commitMobileNoteDraftEdit({
      currentRouteId: valid.routeId,
      sessionUserId: USER_ID,
      getStore: () => store,
      noteId: null,
      title: "a".repeat(301),
      slug: valid.draft.slug,
      bodyMarkdown: "Short body.",
      createdAtIso: "2026-12-01T14:01:00.000Z",
    });
    expect(tooLongTitle.kind).toBe("invalid");

    const tooLongBody = commitMobileNoteDraftEdit({
      currentRouteId: valid.routeId,
      sessionUserId: USER_ID,
      getStore: () => store,
      noteId: null,
      title: "Valid Title",
      slug: valid.draft.slug,
      bodyMarkdown: "b".repeat(200_001),
      createdAtIso: "2026-12-01T14:02:00.000Z",
    });
    expect(tooLongBody.kind).toBe("invalid");

    expect(store.listOutbox({ spaceId: SPACE_ID })).toHaveLength(1);
    expect(
      readVerifiedNoteDetail({
        routeId: valid.routeId,
        sessionUserId: USER_ID,
        getStore: () => store,
      }).note?.bodyMarkdown.length,
    ).toBe(200_000);
    store.close();
  });

  test("reconciles mobile successor drafts saved while an initial Note create is in flight", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);
    store.setActiveSpaceOwner(SPACE_ID, USER_ID);
    markMobileSpaceVerified({
      userId: USER_ID,
      spaceId: SPACE_ID,
      syncEpoch: getMobileSyncEpoch(),
      store,
    });

    const created = saveMobileNoteDraft({
      sessionUserId: USER_ID,
      getStore: () => store,
      title: "In Flight Note",
      bodyMarkdown: "Version 1.",
      createdAtIso: "2026-12-01T15:00:00.000Z",
    });
    expect(created.kind).toBe("ok");
    if (created.kind !== "ok") {
      throw new Error("Expected initial draft save to succeed");
    }

    const syncedServerId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    let releaseFirstPushStarted: (() => void) | undefined;
    const firstPushStarted = new Promise<void>((resolve) => {
      releaseFirstPushStarted = resolve;
    });
    let resolveFirstPush: (() => void) | undefined;
    const pushedBatches: {
      readonly clientOpId: string;
      readonly noteId?: string | undefined;
      readonly createOnly?: boolean | undefined;
      readonly slug: string;
      readonly title: string;
      readonly bodyMarkdown: string;
      readonly baseSyncSeq?: number | undefined;
      readonly baseUpdatedAt?: string | undefined;
    }[][] = [];

    const firstFlushPromise = flushOutbox({
      store,
      apiBaseUrl: "https://api.almetia.test",
      authToken: "token",
      spaceId: SPACE_ID,
      fetchFn: async (_url, init) => {
        const parsed = z
          .object({
            ops: z.array(
              z.object({
                clientOpId: z.string(),
                noteId: z.string().optional(),
                createOnly: z.boolean().optional(),
                slug: z.string(),
                title: z.string(),
                bodyMarkdown: z.string(),
                baseSyncSeq: z.number().optional(),
                baseUpdatedAt: z.string().optional(),
              }),
            ),
          })
          .parse(JSON.parse(String(init?.body ?? "{}")));
        pushedBatches.push(parsed.ops);
        releaseFirstPushStarted?.();
        await new Promise<void>((resolve) => {
          resolveFirstPush = resolve;
        });
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: "note.upsert",
              status: "applied",
              entityId: syncedServerId,
              serverRecord: {
                id: syncedServerId,
                spaceId: SPACE_ID,
                title: op.title,
                slug: op.slug,
                bodyMarkdown: op.bodyMarkdown,
                syncSeq: 30,
                syncXid: 9,
                updatedAt: "2026-12-01T15:05:00.000Z",
              },
            })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    await firstPushStarted;

    const secondDraft = commitMobileNoteDraftEdit({
      currentRouteId: created.routeId,
      sessionUserId: USER_ID,
      getStore: () => store,
      noteId: null,
      title: "In Flight Note",
      slug: created.draft.slug,
      bodyMarkdown: "Version 2.",
      createdAtIso: "2026-12-01T15:01:00.000Z",
    });
    expect(secondDraft.kind).toBe("ok");
    if (secondDraft.kind !== "ok") {
      throw new Error("Expected second offline save during push to succeed");
    }

    const thirdDraft = commitMobileNoteDraftEdit({
      currentRouteId: secondDraft.routeId,
      sessionUserId: USER_ID,
      getStore: () => store,
      noteId: null,
      title: "In Flight Note",
      slug: secondDraft.draft.slug,
      bodyMarkdown: "Version 3.",
      createdAtIso: "2026-12-01T15:02:00.000Z",
    });
    expect(thirdDraft.kind).toBe("ok");
    if (thirdDraft.kind !== "ok") {
      throw new Error("Expected third offline save during push to succeed");
    }

    resolveFirstPush?.();
    const firstReport = await firstFlushPromise;
    expect(firstReport.flushedCount).toBe(1);

    const remainingOutbox = store.listOutbox({ spaceId: SPACE_ID });
    expect(remainingOutbox).toHaveLength(1);
    const remainingPayload = z
      .object({
        noteId: z.string().optional(),
        createOnly: z.boolean().optional(),
        slug: z.string(),
        bodyMarkdown: z.string(),
        baseSyncSeq: z.number().optional(),
        baseUpdatedAt: z.string().optional(),
      })
      .parse(JSON.parse(remainingOutbox[0]?.payload_json ?? "{}"));
    expect(remainingPayload.noteId).toBe(syncedServerId);
    expect(remainingPayload.createOnly).toBeUndefined();
    expect(remainingPayload.baseSyncSeq).toBe(30);
    expect(remainingPayload.baseUpdatedAt).toBe("2026-12-01T15:05:00.000Z");
    expect(remainingPayload.bodyMarkdown).toBe("Version 3.");

    const replacedRoutes: string[] = [];
    const resolvedRoute = resolveMobileNoteRouteAfterSync({
      routeId: thirdDraft.routeId,
      slug: thirdDraft.draft.slug,
      sessionUserId: USER_ID,
      getStore: () => store,
      onReplaceRoute: (nextRouteId) => {
        replacedRoutes.push(nextRouteId);
      },
    });
    expect(resolvedRoute.replacedRoute).toBe(true);
    expect(resolvedRoute.routeId).toBe(syncedServerId);
    expect(replacedRoutes).toEqual([syncedServerId]);
    expect(resolvedRoute.detail.note?.bodyMarkdown).toBe("Version 3.");
    expect(resolvedRoute.detail.note?.pendingSync).toBe(true);

    const secondReport = await flushOutbox({
      store,
      apiBaseUrl: "https://api.almetia.test",
      authToken: "token",
      spaceId: SPACE_ID,
      fetchFn: async (_url, init) => {
        const parsed = z
          .object({
            ops: z.array(
              z.object({
                clientOpId: z.string(),
                noteId: z.string().optional(),
                createOnly: z.boolean().optional(),
                slug: z.string(),
                title: z.string(),
                bodyMarkdown: z.string(),
                baseSyncSeq: z.number().optional(),
                baseUpdatedAt: z.string().optional(),
              }),
            ),
          })
          .parse(JSON.parse(String(init?.body ?? "{}")));
        pushedBatches.push(parsed.ops);
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: "note.upsert",
              status: "applied",
              entityId: syncedServerId,
              serverRecord: {
                id: syncedServerId,
                spaceId: SPACE_ID,
                title: op.title,
                slug: op.slug,
                bodyMarkdown: op.bodyMarkdown,
                syncSeq: 31,
                syncXid: 10,
                updatedAt: "2026-12-01T15:06:00.000Z",
              },
            })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(secondReport.flushedCount).toBe(1);
    expect(pushedBatches).toHaveLength(2);
    expect(pushedBatches[1]?.[0]?.noteId).toBe(syncedServerId);
    expect(pushedBatches[1]?.[0]?.createOnly).toBeUndefined();
    expect(pushedBatches[1]?.[0]?.baseSyncSeq).toBe(30);
    expect(pushedBatches[1]?.[0]?.baseUpdatedAt).toBe(
      "2026-12-01T15:05:00.000Z",
    );
    expect(store.listOutbox({ spaceId: SPACE_ID })).toHaveLength(0);
    store.close();
  });

  test("keeps failed mobile Note drafts navigable in the Notes list and replaces the failed op when corrected", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(SPACE_ID);
    store.setActiveSpaceOwner(SPACE_ID, USER_ID);
    markMobileSpaceVerified({
      userId: USER_ID,
      spaceId: SPACE_ID,
      syncEpoch: getMobileSyncEpoch(),
      store,
    });

    const created = saveMobileNoteDraft({
      sessionUserId: USER_ID,
      getStore: () => store,
      title: "Conflict Draft",
      slug: "server-taken-slug",
      bodyMarkdown: "Draft text written offline.",
      createdAtIso: "2026-12-01T15:30:00.000Z",
    });
    expect(created.kind).toBe("ok");
    if (created.kind !== "ok") {
      throw new Error("Expected initial draft save to succeed");
    }

    const failedReport = await flushOutbox({
      store,
      apiBaseUrl: "https://api.almetia.test",
      authToken: "token",
      spaceId: SPACE_ID,
      fetchFn: async (_url, init) => {
        const parsed = z
          .object({
            ops: z.array(z.object({ clientOpId: z.string() })),
          })
          .parse(JSON.parse(String(init?.body ?? "{}")));
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: "note.upsert",
              status: "conflict",
              reason: "duplicate_name",
              message: "A Note with this slug already exists",
            })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(failedReport.failedCount).toBe(1);

    const listAfterFailure = readVerifiedNotesView({
      sessionUserId: USER_ID,
      getStore: () => store,
    });
    expect(listAfterFailure.notes).toHaveLength(1);
    expect(listAfterFailure.notes[0]?.id).toBe(created.routeId);
    expect(listAfterFailure.notes[0]?.syncFailed).toBe(true);
    expect(listAfterFailure.notes[0]?.syncError).toContain("duplicate_name");
    expect(listAfterFailure.notes[0]?.bodyMarkdown).toBe(
      "Draft text written offline.",
    );

    const reopenedDetail = readVerifiedNoteDetail({
      routeId: created.routeId,
      sessionUserId: USER_ID,
      getStore: () => store,
    });
    expect(reopenedDetail.note?.id).toBe(created.routeId);
    expect(reopenedDetail.note?.syncFailed).toBe(true);

    const replacedRoutes: string[] = [];
    const fixed = commitMobileNoteDraftEdit({
      currentRouteId: created.routeId,
      sessionUserId: USER_ID,
      getStore: () => store,
      noteId: null,
      title: "Conflict Draft",
      slug: "unique-fixed-slug",
      bodyMarkdown: "Draft text written offline.",
      onReplaceRoute: (nextRouteId) => {
        replacedRoutes.push(nextRouteId);
      },
      createdAtIso: "2026-12-01T15:31:00.000Z",
    });
    expect(fixed.kind).toBe("ok");
    if (fixed.kind !== "ok") {
      throw new Error("Expected corrected draft save to succeed");
    }
    expect(replacedRoutes).toEqual([fixed.routeId]);

    const listAfterFix = readVerifiedNotesView({
      sessionUserId: USER_ID,
      getStore: () => store,
    });
    expect(listAfterFix.failedItems).toHaveLength(0);
    expect(listAfterFix.notes).toHaveLength(1);
    expect(listAfterFix.notes[0]?.id).toBe(fixed.routeId);
    expect(listAfterFix.notes[0]?.slug).toBe("unique-fixed-slug");
    expect(listAfterFix.notes[0]?.syncFailed).toBe(false);
    expect(store.listOutbox({ spaceId: SPACE_ID })).toHaveLength(1);
    store.close();
  });

  test("[criterion:SRCH-1] hydrates an uncached remote Note via Space sync before showing missing state", async () => {
    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_ID, USER_ID);
    const remoteNoteId = "99999999-9999-4999-8999-999999999991";

    let syncCalls = 0;
    const loaded = await hydrateMissingMobileNoteDetail({
      routeId: remoteNoteId,
      sessionUserId: USER_ID,
      getStore: () => store,
      syncSpace: async (expectedUserId) => {
        syncCalls += 1;
        expect(expectedUserId).toBe(USER_ID);
        store.applyDelta({
          cursorXid: 1,
          cursorSeq: 5,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [],
          recallCards: [],
          notes: [
            {
              id: remoteNoteId,
              spaceId: SPACE_ID,
              title: "Created on Desktop",
              slug: "created-on-desktop",
              bodyMarkdown: "Synced from another device.",
              syncSeq: 5,
              syncXid: 1,
              updatedAt: "2026-12-14T12:00:00.000Z",
              deletedAt: null,
            },
          ],
          projects: [],
          projectItems: [],
          captureEvents: [],
          learningEnrolments: [],
          reviewEvents: [],
        });
      },
    });
    expect(syncCalls).toBe(1);
    expect(loaded.kind).toBe("loaded");
    if (loaded.kind === "loaded") {
      expect(loaded.synced).toBe(true);
      expect(loaded.detail.note?.id).toBe(remoteNoteId);
      expect(loaded.detail.note?.title).toBe("Created on Desktop");
    }

    const cachedAgain = await hydrateMissingMobileNoteDetail({
      routeId: remoteNoteId,
      sessionUserId: USER_ID,
      getStore: () => store,
      syncSpace: async () => {
        syncCalls += 1;
      },
    });
    expect(syncCalls).toBe(1);
    expect(cachedAgain.kind).toBe("loaded");
    if (cachedAgain.kind === "loaded") {
      expect(cachedAgain.synced).toBe(false);
    }

    const offlineMissing = await hydrateMissingMobileNoteDetail({
      routeId: "99999999-9999-4999-8999-999999999992",
      sessionUserId: USER_ID,
      getStore: () => store,
      syncSpace: async () => {
        throw new Error("Offline");
      },
    });
    expect(offlineMissing.kind).toBe("not_found");

    let current = true;
    const cancelled = await hydrateMissingMobileNoteDetail({
      routeId: "99999999-9999-4999-8999-999999999993",
      sessionUserId: USER_ID,
      getStore: () => store,
      syncSpace: async () => {
        current = false;
      },
      isCurrentNavigation: () => current,
    });
    expect(cancelled.kind).toBe("cancelled");

    const screenSource = readFileSync(
      join(import.meta.dir, "../../app/notes/[id].tsx"),
      "utf8",
    );
    expect(screenSource).toContain("hydrateMissingMobileNoteDetail");
    store.close();
  });

  test("[criterion:SRCH-1] clears Note hydration loading state when Note arrives before sync resolves so later deletion shows Retry sync", () => {
    const script = `
import { mock } from "bun:test";
import React from "react";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";

const SPACE_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "user-note-probe";
const NOTE_ID = "99999999-9999-4999-8999-999999999999";

const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);

let finishSync = null;
const router = { replace: () => {} };
const authVal = { session: { user: { id: USER_ID } }, userEmail: null };
const themeVal = {
  tokens: {
    colors: {
      background: "#fff", surface: "#fff", surfaceRaised: "#eee",
      border: "#ccc", text: "#000", textMuted: "#666", textFaint: "#999",
      accent: "#00f", onAccent: "#fff",
    },
    radii: { small: 4, medium: 8 },
  },
};

mock.module("expo-router", () => ({
  Link: ({ children }) => children,
  Stack: { Screen: () => null },
  useFocusEffect: () => {},
  useLocalSearchParams: () => ({ id: NOTE_ID }),
  useRouter: () => router,
}));
mock.module("@/lib/auth/auth-context", () => ({ useMobileAuth: () => authVal }));
mock.module("@/lib/auth/supabase",()=>({DEFAULT_MOBILE_API_URL:"https://api.almetia.test"}));
mock.module("@/lib/local-db", () => ({ getMobileSpaceStore: () => store, getOpenMobileSpaceStore: () => store }));
mock.module("@/theme/theme-context", () => ({ useMobileTheme: () => themeVal }));
mock.module("@/components/markdown/MobileMarkdownContent", () => ({ MobileMarkdownContent: () => null }));
mock.module("@/components/markdown/MobileMarkdownEditor", () => ({ MobileMarkdownEditor: () => null }));

const { notifyMobileSpaceViewChange } = await import("./src/lib/mobile-space-view");

mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => {
    store.applyDelta({
      cursorXid: 1, cursorSeq: 1, hasMore: false,
      documents: [], snapshots: [], highlights: [], recallCards: [],
      notes: [{
        id: NOTE_ID, spaceId: SPACE_ID, title: "Synced Note", slug: "synced-note",
        bodyMarkdown: "Body", syncSeq: 1, syncXid: 1,
        updatedAt: "2026-12-14T12:00:00.000Z", deletedAt: null,
      }],
      projects: [], projectItems: [], captureEvents: [],
      learningEnrolments: [], reviewEvents: [],
    });
    notifyMobileSpaceViewChange();
    await new Promise((r) => { finishSync = r; });
  },
}));

const { act, render, screen } = await import("./src/test/native");
const { default: MobileNoteDetailScreen } = await import("./app/notes/[id]");

render(React.createElement(MobileNoteDetailScreen));
await act(async () => { await Promise.resolve(); await Promise.resolve(); });
finishSync?.();
await act(async () => { await Promise.resolve(); await Promise.resolve(); });

store.applyDelta({
  cursorXid: 1, cursorSeq: 2, hasMore: false,
  documents: [], snapshots: [], highlights: [], recallCards: [],
  notes: [{
    id: NOTE_ID, spaceId: SPACE_ID, title: "Synced Note", slug: "synced-note",
    bodyMarkdown: "Body", syncSeq: 2, syncXid: 1,
    updatedAt: "2026-12-14T12:05:00.000Z", deletedAt: "2026-12-14T12:05:00.000Z",
  }],
  projects: [], projectItems: [], captureEvents: [],
  learningEnrolments: [], reviewEvents: [],
});
await act(async () => { notifyMobileSpaceViewChange(); await Promise.resolve(); });

const result = {
  hasLoading: screen.queryByText("Loading Note...") !== null,
  hasNotFound: screen.queryByText("Note not found in the local Space cache.") !== null,
  hasRetry: screen.queryByText("Retry sync") !== null,
};
console.log(JSON.stringify(result));
`;
    const proc = Bun.spawnSync({
      cmd: [process.execPath, "-e", script],
      cwd: join(import.meta.dir, "../.."),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const out = z
      .object({
        hasLoading: z.boolean(),
        hasNotFound: z.boolean(),
        hasRetry: z.boolean(),
      })
      .parse(JSON.parse(proc.stdout.toString().trim()));
    expect(out).toEqual({
      hasLoading: false,
      hasNotFound: true,
      hasRetry: true,
    });
  });

  test("[criterion:SRCH-1] preserves unsaved Note edits made after early arrival when hydration sync finishes", () => {
    const script = `
import { mock } from "bun:test";
import React from "react";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";

const SPACE_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "user-note-edit-probe";
const NOTE_ID = "99999999-9999-4999-8999-999999999998";

const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);

let finishSync = null;
const router = { replace: () => {} };
const authVal = { session: { user: { id: USER_ID } }, userEmail: null };
const themeVal = {
  tokens: {
    colors: {
      background: "#fff", surface: "#fff", surfaceRaised: "#eee",
      border: "#ccc", text: "#000", textMuted: "#666", textFaint: "#999",
      accent: "#00f", onAccent: "#fff",
    },
    radii: { small: 4, medium: 8 },
  },
};

mock.module("expo-router", () => ({
  Link: ({ children }) => children,
  Stack: { Screen: () => null },
  useFocusEffect: () => {},
  useLocalSearchParams: () => ({ id: NOTE_ID }),
  useRouter: () => router,
}));
mock.module("@/lib/auth/auth-context", () => ({ useMobileAuth: () => authVal }));
mock.module("@/lib/auth/supabase",()=>({DEFAULT_MOBILE_API_URL:"https://api.almetia.test"}));
mock.module("@/lib/local-db", () => ({ getMobileSpaceStore: () => store, getOpenMobileSpaceStore: () => store }));
mock.module("@/theme/theme-context", () => ({ useMobileTheme: () => themeVal }));
mock.module("@/components/markdown/MobileMarkdownContent", () => ({ MobileMarkdownContent: () => null }));
mock.module("@/components/markdown/MobileMarkdownEditor", () => ({ MobileMarkdownEditor: () => null }));

const { notifyMobileSpaceViewChange } = await import("./src/lib/mobile-space-view");

mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => {
    store.applyDelta({
      cursorXid: 1, cursorSeq: 1, hasMore: false,
      documents: [], snapshots: [], highlights: [], recallCards: [],
      notes: [{
        id: NOTE_ID, spaceId: SPACE_ID, title: "Stored Title", slug: "stored-title",
        bodyMarkdown: "Body", syncSeq: 1, syncXid: 1,
        updatedAt: "2026-12-14T12:00:00.000Z", deletedAt: null,
      }],
      projects: [], projectItems: [], captureEvents: [],
      learningEnrolments: [], reviewEvents: [],
    });
    notifyMobileSpaceViewChange();
    await new Promise((r) => { finishSync = r; });
  },
}));

const { act, fireEvent, render, screen } = await import("./src/test/native");
const { default: MobileNoteDetailScreen } = await import("./app/notes/[id]");

render(React.createElement(MobileNoteDetailScreen));
await act(async () => { await Promise.resolve(); await Promise.resolve(); });

const titleInput = screen.getByLabelText("Note title");
await act(async () => {
  fireEvent.change(titleInput, { target: { value: "Unsaved Edited Title" } });
});
const beforeFinish = titleInput.value;

finishSync?.();
await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
const afterFinish = screen.getByLabelText("Note title").value;

console.log(JSON.stringify({ beforeFinish, afterFinish }));
`;
    const proc = Bun.spawnSync({
      cmd: [process.execPath, "-e", script],
      cwd: join(import.meta.dir, "../.."),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      throw new Error(proc.stderr.toString());
    }
    const out = z
      .object({
        beforeFinish: z.string(),
        afterFinish: z.string(),
      })
      .parse(JSON.parse(proc.stdout.toString().trim()));
    expect(out).toEqual({
      beforeFinish: "Unsaved Edited Title",
      afterFinish: "Unsaved Edited Title",
    });
  });
});
