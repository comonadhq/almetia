import { afterEach, describe, expect, mock, test } from "bun:test";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  cleanup,
  fireEvent,
  installMobileAppTestMocks,
  render,
  screen,
} from "./native";
import { discardFailedOutboxEntry } from "../lib/failed-outbox";
import {
  queueMobileDocumentTriage,
  readVerifiedMobileInboxView,
  readVerifiedMobileLibraryView,
  readVerifiedMobileProjectDetailView,
  readVerifiedMobileTodayView,
} from "../lib/mobile-parity";
import {
  markMobileSpaceVerified,
  resetMobileSpaceVerificationState,
} from "../lib/mobile-space-view";
import { getMobileSyncEpoch } from "../lib/sync-lifecycle";

installMobileAppTestMocks();

mock.module("expo-secure-store", () => ({
  getItemAsync: async () => null,
  setItemAsync: async () => {},
  deleteItemAsync: async () => {},
}));

const { buildDocumentRowMenuActions, DocumentRow } =
  await import("../components/DocumentRow");
const {
  canApplyRevisionBoundUndo,
  createTriageUndoEntry,
  executeRevisionBoundUndo,
  findVerifiedOverlayDocumentById,
  UndoToast,
} = await import("../components/UndoToast");

const SPACE_ID = "11111111-1111-4111-8111-111111111160";
const USER_ID = "user-step6-rows";
const DOC_ID = "22222222-2222-4222-8222-222222222261";
const PROJECT_ID = "33333333-3333-4333-8333-333333333361";
const UPDATED_AT = "2026-12-10T10:00:00.000Z";

async function createSeededStore() {
  const driver = await openAutoSqlite(":memory:");
  const store = createLocalSpaceStore(driver);
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  resetMobileSpaceVerificationState();
  markMobileSpaceVerified({
    userId: USER_ID,
    spaceId: SPACE_ID,
    syncEpoch: getMobileSyncEpoch(),
    store,
  });
  store.applyDelta({
    cursorXid: 1,
    cursorSeq: 3,
    nextCursor: { xid: 1, seq: 3 },
    hasMore: false,
    documents: [
      {
        id: DOC_ID,
        spaceId: SPACE_ID,
        kind: "web",
        title: "Deep Work Architecture",
        author: "Cal Newport",
        canonicalUrl: "https://example.com/deep-work",
        readingStatus: "inbox",
        brainStatus: "reference",
        fetchStatus: "ready",
        readingProgress: 0.4,
        syncSeq: 1,
        syncXid: 1,
        updatedAt: UPDATED_AT,
        deletedAt: null,
      },
    ],
    snapshots: [],
    highlights: [],
    recallCards: [],
    notes: [],
    projects: [
      {
        id: PROJECT_ID,
        spaceId: SPACE_ID,
        name: "Reading Systems",
        descriptionMarkdown: "",
        status: "active",
        syncSeq: 2,
        syncXid: 1,
        updatedAt: UPDATED_AT,
        deletedAt: null,
      },
    ],
    projectItems: [
      {
        id: "44444444-4444-4444-8444-444444444461",
        spaceId: SPACE_ID,
        projectId: PROJECT_ID,
        documentId: DOC_ID,
        highlightId: null,
        noteId: null,
        syncSeq: 3,
        syncXid: 1,
        updatedAt: UPDATED_AT,
        deletedAt: null,
      },
    ],
    captureEvents: [],
    learningEnrolments: [],
    reviewEvents: [],
  });
  return store;
}

afterEach(() => {
  cleanup();
  resetMobileSpaceVerificationState();
});

describe("DocumentRow, NativeContextMenu, and revision-bound UndoToast [criterion:ROW-1] [criterion:ROW-2] [criterion:ROW-3] [prop:reading-s1-state] [control:document-row-undo]", () => {
  test("guards revision-bound Undo against expiry, concurrent pulls, and newer triage while restoring matching triage [criterion:ROW-1]", async () => {
    const store = await createSeededStore();
    const initialDoc = store.getDocumentById(DOC_ID);
    if (initialDoc === null) throw new Error("Expected seeded doc");

    const applied = queueMobileDocumentTriage({
      sessionUserId: USER_ID,
      getStore: () => store,
      documentId: DOC_ID,
      readingStatus: "archived",
    });
    expect(applied.kind).toBe("ok");

    const undoEntry = createTriageUndoEntry({
      document: initialDoc,
      label: "Archived",
      appliedReadingStatus: "archived",
      nowMs: 1000,
      ttlMs: 5000,
    });
    expect(undoEntry).not.toBeNull();
    if (undoEntry === null) throw new Error("Expected undo entry");

    expect(
      canApplyRevisionBoundUndo(
        undoEntry,
        {
          reading_status: "archived",
          brain_status: "reference",
          sync_seq: initialDoc.sync_seq,
          updated_at: initialDoc.updated_at,
        },
        6000,
      ),
    ).toEqual({ ok: false, reason: "expired" });

    expect(
      canApplyRevisionBoundUndo(
        undoEntry,
        {
          reading_status: "archived",
          brain_status: "reference",
          sync_seq: initialDoc.sync_seq + 1,
          updated_at: "2026-12-10T10:05:00.000Z",
        },
        2000,
      ),
    ).toEqual({ ok: false, reason: "concurrent_pull" });

    expect(
      canApplyRevisionBoundUndo(
        undoEntry,
        {
          reading_status: "discarded",
          brain_status: "reference",
          sync_seq: initialDoc.sync_seq,
          updated_at: initialDoc.updated_at,
        },
        2000,
      ),
    ).toEqual({ ok: false, reason: "newer_triage" });

    let undoClicks = 0;
    let dismissClicks = 0;
    render(
      <UndoToast
        entry={undoEntry}
        nowMs={2000}
        onUndo={() => {
          undoClicks += 1;
        }}
        onDismiss={() => {
          dismissClicks += 1;
        }}
      />,
    );

    expect(screen.getByRole("alert").textContent).toContain("Archived");
    fireEvent.click(screen.getByLabelText("Undo triage action"));
    fireEvent.click(screen.getByLabelText("Dismiss undo notice"));
    expect(undoClicks).toBe(1);
    expect(dismissClicks).toBe(1);

    const liveBeforeUndo = readVerifiedMobileLibraryView({
      sessionUserId: USER_ID,
      getStore: () => store,
      readingFilter: "all",
      brainFilter: "all",
      query: "",
    }).items.find((item) => item.id === DOC_ID);
    expect(liveBeforeUndo?.reading_status).toBe("archived");
    expect(liveBeforeUndo?.brain_status).toBe("reference");

    const undone = executeRevisionBoundUndo({
      entry: undoEntry,
      currentDoc: liveBeforeUndo ?? null,
      nowMs: 2500,
      sessionUserId: USER_ID,
      getStore: () => store,
    });
    expect(undone.ok).toBe(true);

    const afterUndo = readVerifiedMobileLibraryView({
      sessionUserId: USER_ID,
      getStore: () => store,
      readingFilter: "all",
      brainFilter: "all",
      query: "",
    }).items.find((item) => item.id === DOC_ID);
    expect(afterUndo?.reading_status).toBe("inbox");
    expect(afterUndo?.brain_status).toBe("reference");

    const discarded = queueMobileDocumentTriage({
      sessionUserId: USER_ID,
      getStore: () => store,
      documentId: DOC_ID,
      readingStatus: "discarded",
    });
    expect(discarded.kind).toBe("ok");
    const discardUndoEntry = createTriageUndoEntry({
      document: initialDoc,
      label: "Discarded",
      appliedReadingStatus: "discarded",
      nowMs: 3000,
      ttlMs: 5000,
    });
    expect(discardUndoEntry).not.toBeNull();
    if (discardUndoEntry === null) {
      throw new Error("Expected discard undo entry");
    }
    const discardedLiveDoc = findVerifiedOverlayDocumentById({
      sessionUserId: USER_ID,
      getStore: () => store,
      documentId: DOC_ID,
    });
    expect(discardedLiveDoc?.reading_status).toBe("discarded");
    const restoredFromDiscard = executeRevisionBoundUndo({
      entry: discardUndoEntry,
      currentDoc: discardedLiveDoc,
      nowMs: 3500,
      sessionUserId: USER_ID,
      getStore: () => store,
    });
    expect(restoredFromDiscard.ok).toBe(true);
    expect(
      findVerifiedOverlayDocumentById({
        sessionUserId: USER_ID,
        getStore: () => store,
        documentId: DOC_ID,
      })?.reading_status,
    ).toBe("inbox");

    store.close();
  });

  test("exposes accessible offline menu actions and one-tap resume without gestures [criterion:ROW-2]", async () => {
    const store = await createSeededStore();
    const doc = store.getDocumentById(DOC_ID);
    if (doc === null) throw new Error("Expected seeded doc");

    const menuActions = buildDocumentRowMenuActions(doc, {
      isPinnedOffline: false,
      canPinOffline: true,
    });
    expect(menuActions.map((action) => action.id)).toContain("triage:later");
    expect(menuActions.map((action) => action.id)).toContain("triage:archived");
    expect(menuActions.map((action) => action.id)).toContain(
      "triage:discarded",
    );
    expect(menuActions.map((action) => action.id)).not.toContain(
      "triage:inbox",
    );
    expect(menuActions.map((action) => action.id)).toContain("brain:evergreen");
    expect(menuActions.map((action) => action.id)).toContain("pin:toggle");

    const openedIds: string[] = [];
    const triageEvents: string[] = [];
    const pinEvents: boolean[] = [];

    render(
      <DocumentRow
        document={doc}
        isPinnedOffline={false}
        onOpen={(id) => {
          openedIds.push(id);
        }}
        onTriage={(id, update) => {
          triageEvents.push(
            `${id}:${update.readingStatus ?? ""}:${update.brainStatus ?? ""}`,
          );
        }}
        onTogglePinOffline={(_id, nextPinned) => {
          pinEvents.push(nextPinned);
        }}
      />,
    );

    fireEvent.click(screen.getByLabelText("Open Deep Work Architecture"));
    expect(openedIds).toEqual([DOC_ID]);

    fireEvent.click(
      screen.getByLabelText("Actions for Deep Work Architecture"),
    );
    fireEvent.click(screen.getByLabelText("Move to Later"));
    expect(triageEvents).toEqual([`${DOC_ID}:later:`]);

    fireEvent.click(
      screen.getByLabelText("Actions for Deep Work Architecture"),
    );
    fireEvent.click(screen.getByLabelText("Keep offline"));
    expect(pinEvents).toEqual([true]);

    store.close();
  });

  test("derives Today, Inbox, Library, and Project views from one projection across triage and rejection discard while keeping Brain State separate [criterion:ROW-3]", async () => {
    const store = await createSeededStore();

    const triage = queueMobileDocumentTriage({
      sessionUserId: USER_ID,
      getStore: () => store,
      documentId: DOC_ID,
      readingStatus: "later",
    });
    expect(triage.kind).toBe("ok");
    if (triage.kind !== "ok") throw new Error("Expected ok");

    const readAll = () => ({
      today: readVerifiedMobileTodayView({
        sessionUserId: USER_ID,
        getStore: () => store,
      }),
      inbox: readVerifiedMobileInboxView({
        sessionUserId: USER_ID,
        getStore: () => store,
      }),
      library: readVerifiedMobileLibraryView({
        sessionUserId: USER_ID,
        getStore: () => store,
        readingFilter: "all",
        brainFilter: "all",
        query: "",
      }),
      project: readVerifiedMobileProjectDetailView({
        sessionUserId: USER_ID,
        getStore: () => store,
        projectId: PROJECT_ID,
      }),
    });

    const afterQueue = readAll();
    expect(afterQueue.inbox.items).toHaveLength(0);
    expect(afterQueue.today.inboxCount).toBe(0);
    expect(afterQueue.library.items[0]?.reading_status).toBe("later");
    expect(afterQueue.library.items[0]?.brain_status).toBe("reference");
    expect(afterQueue.project.documents[0]?.reading_status).toBe("later");
    expect(afterQueue.project.documents[0]?.brain_status).toBe("reference");

    store.markFailed(triage.clientOpId, "stale_base");
    discardFailedOutboxEntry(store, triage.clientOpId);

    const afterDiscard = readAll();
    expect(afterDiscard.inbox.items.map((doc) => doc.id)).toEqual([DOC_ID]);
    expect(afterDiscard.today.inboxCount).toBe(1);
    expect(afterDiscard.library.items[0]?.reading_status).toBe("inbox");
    expect(afterDiscard.library.items[0]?.brain_status).toBe("reference");
    expect(afterDiscard.project.documents[0]?.reading_status).toBe("inbox");
    expect(afterDiscard.project.documents[0]?.brain_status).toBe("reference");

    store.close();
  });

  test("[criterion:ROW-1] rejects stale Undo when newer triage returns to the same status (Archived -> Later -> Inbox -> Later)", async () => {
    const store = await createSeededStore();
    try {
      const archived = queueMobileDocumentTriage({
        sessionUserId: USER_ID,
        getStore: () => store,
        documentId: DOC_ID,
        readingStatus: "archived",
      });
      expect(archived.kind).toBe("ok");

      const beforeFirstLater = findVerifiedOverlayDocumentById({
        sessionUserId: USER_ID,
        getStore: () => store,
        documentId: DOC_ID,
      });
      expect(beforeFirstLater?.reading_status).toBe("archived");
      if (beforeFirstLater === null) throw new Error("Expected doc");

      const firstLater = queueMobileDocumentTriage({
        sessionUserId: USER_ID,
        getStore: () => store,
        documentId: DOC_ID,
        readingStatus: "later",
      });
      expect(firstLater.kind).toBe("ok");
      if (firstLater.kind !== "ok") throw new Error("Expected ok");

      const firstUndoEntry = createTriageUndoEntry({
        document: beforeFirstLater,
        label: "Moved to Later",
        appliedReadingStatus: "later",
        appliedClientOpId: firstLater.clientOpId,
        nowMs: 1000,
        ttlMs: 5000,
      });
      expect(firstUndoEntry).not.toBeNull();
      if (firstUndoEntry === null) throw new Error("Expected undo entry");

      const backToInbox = queueMobileDocumentTriage({
        sessionUserId: USER_ID,
        getStore: () => store,
        documentId: DOC_ID,
        readingStatus: "inbox",
      });
      expect(backToInbox.kind).toBe("ok");

      const secondLater = queueMobileDocumentTriage({
        sessionUserId: USER_ID,
        getStore: () => store,
        documentId: DOC_ID,
        readingStatus: "later",
      });
      expect(secondLater.kind).toBe("ok");

      const currentDoc = findVerifiedOverlayDocumentById({
        sessionUserId: USER_ID,
        getStore: () => store,
        documentId: DOC_ID,
      });
      expect(currentDoc?.reading_status).toBe("later");

      const staleUndoResult = executeRevisionBoundUndo({
        entry: firstUndoEntry,
        currentDoc,
        sessionUserId: USER_ID,
        getStore: () => store,
        nowMs: 2000,
      });
      expect(staleUndoResult).toEqual({ ok: false, reason: "newer_triage" });

      const afterStaleUndo = findVerifiedOverlayDocumentById({
        sessionUserId: USER_ID,
        getStore: () => store,
        documentId: DOC_ID,
      });
      expect(afterStaleUndo?.reading_status).toBe("later");
    } finally {
      store.close();
    }
  });
});
