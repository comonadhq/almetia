import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DocumentTriageSyncOpSchema,
  SyncPushInputSchema,
} from "@almetia/schemas";
import {
  createLocalSpaceStore,
  flushOutbox,
  type LocalSpaceStore,
  openAutoSqlite,
  type SyncFetch,
} from "@almetia/sqlite-sync";
import {
  notifyMobileSpaceViewChange,
  readVerifiedDocumentReaderView,
  readVerifiedLibraryView,
  resetMobileSpaceVerificationState,
  subscribeMobileSpaceView,
} from "../lib/mobile-space-view";
import { planRemoval, queueRemoval, readRemoval } from "../lib/mobile-removal";
import { changeReaderArchive } from "../lib/reader-archive";
import { subscribeMobileOutboxEnqueued } from "../lib/sync-lifecycle";
import {
  act,
  cleanup,
  fireEvent,
  getRecordedAnnouncements,
  getRecordedRouterBackCount,
  installMobileAppTestMocks,
  render,
  resetMobileTestHarness,
  screen,
  setMockMobileAuthState,
  setMockMobileSpaceStore,
  setMockRouteParams,
  setTestColorScheme,
  setTestPlatformOs,
  setTestReduceMotion,
  triggerMockHardwareBackPress,
} from "./native";

installMobileAppTestMocks();
mock.module("expo-file-system", () => ({
  File: class {},
  Directory: class {},
  Paths: {},
}));
const { MobileThemeProvider } = await import("../theme/theme-context");
const { PendingRemovals } = await import("../components/FailedSyncBanner");
const { default: Reader } = await import("../../app/document/[id]");

const userId = "user-mobile-test";
const spaceId = "11111111-1111-4111-8111-111111111107";
const documentId = "22222222-2222-4222-8222-222222222207";
const snapshotId = "33333333-3333-4333-8333-333333333307";
const updatedAt = "2026-12-20T10:00:00.000Z";
const train = {
  id: documentId,
  spaceId,
  kind: "article",
  title: "On the train",
  author: null,
  canonicalUrl: null,
  readingStatus: "later",
  brainStatus: "reference",
  fetchStatus: "ready",
  readingProgress: 0.42,
  readingProgressUnit: "utf16",
  syncSeq: 7,
  syncXid: 1,
  updatedAt,
  deletedAt: null,
} as const;
const emptyDelta = {
  cursorXid: 2,
  cursorSeq: 9,
  hasMore: false,
  documents: [],
  snapshots: [],
  highlights: [],
  projects: [],
  projectItems: [],
  notes: [],
  recallCards: [],
  reviewEvents: [],
};

const stores: LocalSpaceStore[] = [];

async function openReaderStore(
  path = ":memory:",
  syncSeq: number = train.syncSeq,
) {
  const database = await openAutoSqlite(path);
  const store = createLocalSpaceStore(database);
  stores.push(store);
  store.initSchema();
  if (store.getActiveSpaceId() !== null) return { store, database };
  store.setActiveSpaceOwner(spaceId, userId);
  store.applyDelta({
    ...emptyDelta,
    cursorXid: 1,
    cursorSeq: 8,
    documents: [{ ...train, syncSeq }],
    snapshots: [
      {
        id: snapshotId,
        spaceId,
        documentId,
        markdownContent: "The next station is York.",
        extractedWith: "defuddle",
        contentHash: "train",
        capturedAt: updatedAt,
        syncSeq: 8,
        syncXid: 1,
        deletedAt: null,
      },
    ],
  });
  return { store, database };
}

function mountReader(
  store: LocalSpaceStore,
  platform: "ios" | "android" = "android",
) {
  setMockMobileAuthState({
    session: { access_token: "", user: { id: userId, app_metadata: {} } },
  });
  setMockMobileSpaceStore(store);
  setMockRouteParams({ id: documentId });
  setTestPlatformOs(platform);
  setTestReduceMotion(true);
  return render(
    <MobileThemeProvider>
      <Reader />
    </MobileThemeProvider>,
  );
}

function readDocument(store: LocalSpaceStore) {
  const { document } = readVerifiedDocumentReaderView({
    sessionUserId: userId,
    getStore: () => store,
    documentId,
  });
  if (document === null) throw new Error("Missing Document");
  return document;
}

function selection(store: LocalSpaceStore) {
  const { triage } = readVerifiedDocumentReaderView({
    sessionUserId: userId,
    getStore: () => store,
    documentId,
  });
  if (triage === null) throw new Error("Missing Reader controls");
  return triage;
}

function press(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

function archiveOp(store: LocalSpaceStore) {
  const [item] = store.listOutbox();
  if (item === undefined) throw new Error("Missing Archive");
  return DocumentTriageSyncOpSchema.parse(JSON.parse(item.payload_json));
}

beforeEach(resetMobileSpaceVerificationState);

afterEach(() => {
  cleanup();
  resetMobileTestHarness();
  resetMobileSpaceVerificationState();
  for (const store of stores.splice(0)) {
    if (!store.isClosed?.()) store.close();
  }
});

test.each(["Archive Document", "Mark as read"])(
  "[criterion:FINISH] [control:mobile-reader-finish] %s moves only this Document to Archive and Undo cancels the unsent change",
  async (action) => {
    const { store } = await openReaderStore();
    mountReader(store);
    const before = readDocument(store);
    expect(before.reading_status).toBe("later");
    if (action === "Archive Document") press("Document actions");
    press(action);
    const [archive] = store.listOutbox();
    if (archive === undefined) throw new Error("Missing Archive");
    expect(archiveOp(store)).toEqual({
      clientOpId: archive.id,
      kind: "document.triage",
      documentId,
      readingStatus: "archived",
      baseSyncSeq: 7,
      baseUpdatedAt: updatedAt,
    });
    expect(readDocument(store)).toEqual({
      ...before,
      reading_status: "archived",
    });
    expect(
      readVerifiedLibraryView({ sessionUserId: userId, getStore: () => store })
        .docs,
    ).toEqual([{ ...before, reading_status: "archived" }]);
    expect(store.listRecallCards()).toEqual([]);
    expect(screen.getByRole("alert").textContent).toBe(
      "Moved to Archive. Pending sync.",
    );
    expect(screen.getByRole("alert").getAttribute("aria-live")).toBe("polite");
    press("Undo archive");
    expect(readDocument(store)).toEqual(before);
    expect(store.listOutbox()).toEqual([]);
    expect(store.listRecallCards()).toEqual([]);
    expect(screen.getByRole("alert").textContent).toBe("Archive cancelled.");
  },
);

test("[criterion:FINISH] a lost reply keeps the sent Archive intact across restart and replays its exact input", async () => {
  const directory = mkdtempSync(join(tmpdir(), "reader-archive-"));
  const path = join(directory, "phone.sqlite");
  try {
    const { store } = await openReaderStore(path);
    const reader = mountReader(store);
    press("Mark as read");
    const original = archiveOp(store);
    const requests: unknown[] = [];
    const fetchFn: SyncFetch = async (_url, init) => {
      requests.push(SyncPushInputSchema.parse(JSON.parse(String(init?.body))));
      if (requests.length === 1) throw new Error("Lost reply");
      return Response.json({
        results: [
          {
            kind: original.kind,
            clientOpId: original.clientOpId,
            status: "applied",
            replayed: true,
            entityId: documentId,
            serverRecord: {
              id: documentId,
              readingStatus: "archived",
              syncSeq: 9,
              updatedAt,
            },
          },
        ],
        serverTime: updatedAt,
      });
    };
    const sync = {
      apiBaseUrl: "https://example.test",
      authToken: "reader",
      spaceId,
      fetchFn,
    };
    expect(await flushOutbox({ ...sync, store, nowIso: updatedAt })).toEqual({
      flushedCount: 0,
      queuedCount: 1,
      failedCount: 0,
      requiresSignIn: false,
    });
    press("Undo archive");
    expect(screen.getByRole("alert").textContent).toBe(
      "Archive sent. Waiting for confirmation.",
    );
    expect(archiveOp(store)).toEqual(original);
    expect(store.listOutbox()).toHaveLength(1);
    reader.unmount();
    store.close();

    const { store: reopened } = await openReaderStore(path);
    const resumed = mountReader(reopened);
    expect(screen.queryByLabelText("Undo archive")).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe(
      "Archive sent. Waiting for confirmation.",
    );
    expect(
      await flushOutbox({
        ...sync,
        store: reopened,
        nowIso: "2026-12-21T11:00:00.000Z",
      }),
    ).toEqual({
      flushedCount: 1,
      queuedCount: 0,
      failedCount: 0,
      requiresSignIn: false,
    });
    act(notifyMobileSpaceViewChange);
    expect(requests).toEqual([{ ops: [original] }, { ops: [original] }]);
    expect(reopened.listOutbox()).toEqual([]);
    expect(readDocument(reopened)).toMatchObject({
      reading_status: "archived",
      brain_status: "reference",
      reading_progress: 0.42,
      reading_progress_unit: "utf16",
      sync_seq: 9,
    });
    expect(screen.getByRole("alert").textContent).toBe("In Archive");
    resumed.unmount();
    reopened.close();
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("[criterion:FINISH] the next sync replaces a pending notice even if Undo raced with dispatch", async () => {
  const { store } = await openReaderStore();
  mountReader(store);
  press("Mark as read");
  const op = archiveOp(store);
  store.markOutboxDispatched([op.clientOpId]);
  press("Undo archive");
  expect(store.listOutbox()).toHaveLength(1);
  store.markFailed(op.clientOpId, "stale_base: a newer version exists");
  act(notifyMobileSpaceViewChange);
  expect(readDocument(store).reading_status).toBe("later");
  expect(screen.getByRole("alert").textContent).toBe(
    "The Document changed. This device shows Later.",
  );
});

test("[criterion:FINISH] rejecting Archive leaves an earlier pending move visible in Reader and Library", async () => {
  const { store } = await openReaderStore();
  store.enqueueSyncOp(
    {
      kind: "document.triage",
      documentId,
      clientOpId: "inbox",
      readingStatus: "inbox",
      baseSyncSeq: 7,
      baseUpdatedAt: updatedAt,
    },
    { spaceId },
  );
  mountReader(store);
  expect(readDocument(store).reading_status).toBe("inbox");
  press("Mark as read");
  const opId = selection(store).clientOpId;
  if (opId === null) throw new Error("Missing Archive");
  expect(readDocument(store).reading_status).toBe("archived");
  store.markFailed(opId, "bad_request: rejected");
  act(notifyMobileSpaceViewChange);
  expect(readDocument(store).reading_status).toBe("inbox");
  expect(
    readVerifiedLibraryView({ sessionUserId: userId, getStore: () => store })
      .docs[0]?.reading_status,
  ).toBe("inbox");
  expect(screen.getByRole("alert").textContent).toBe(
    "The move did not sync. Check failed changes.",
  );
  expect(screen.queryByLabelText("Undo archive")).toBeNull();
});

test("[criterion:FINISH] a second device with an older clock can move the Document before Undo", async () => {
  const { store } = await openReaderStore();
  mountReader(store);
  press("Mark as read");
  const original = store.listOutbox();
  store.applyDelta({
    ...emptyDelta,
    documents: [
      {
        ...train,
        readingStatus: "inbox",
        brainStatus: "evergreen",
        readingProgress: 0.8,
        syncSeq: 9,
        syncXid: 2,
        updatedAt: "2026-12-19T10:00:00.000Z",
      },
    ],
  });
  press("Undo archive");
  expect(readDocument(store)).toMatchObject({
    reading_status: "inbox",
    brain_status: "evergreen",
    reading_progress: 0.8,
    sync_seq: 9,
  });
  expect(store.listOutbox()).toEqual(original);
  expect(screen.queryByLabelText("Undo archive")).toBeNull();
  expect(screen.getByRole("alert").textContent).toBe(
    "The Document changed. This device shows Inbox.",
  );
});

test("[criterion:FINISH] the Reader cannot archive a newer revision or a different Space behind the same button", async () => {
  const { store } = await openReaderStore();
  const shown = selection(store);
  const reader = mountReader(store);
  store.applyDelta({
    ...emptyDelta,
    documents: [{ ...train, syncSeq: 9, syncXid: 2 }],
  });
  press("Mark as read");
  expect(screen.getByRole("alert").textContent).toBe(
    "The Document changed. This device shows Later.",
  );
  expect(store.listOutbox()).toEqual([]);
  reader.unmount();
  store.setActiveSpaceId("another-space");
  store.setActiveSpaceOwner("another-space", userId);
  expect(store.getActiveSpaceId()).toBe("another-space");
  expect(
    changeReaderArchive({
      sessionUserId: userId,
      getStore: () => store,
      selection: shown,
      action: "archive",
    }),
  ).toEqual({ ok: false, error: "unauthorized" });
  expect(store.listOutbox()).toEqual([]);
});

test("[criterion:FINISH] a Document without a server revision needs sync before Archive", async () => {
  const { store } = await openReaderStore(":memory:", 0);
  mountReader(store);
  expect(screen.getByRole("alert").textContent).toBe(
    "Sync this Document before you archive it.",
  );
  expect(screen.queryByLabelText("Mark as read")).toBeNull();
  act(() => {
    expect(
      changeReaderArchive({
        sessionUserId: userId,
        getStore: () => store,
        selection: selection(store),
        action: "archive",
      }),
    ).toEqual({ ok: false, error: "stale" });
  });
  expect(store.listOutbox()).toEqual([]);
  store.applyDelta({
    ...emptyDelta,
    documents: [{ ...train, syncSeq: 9, syncXid: 2 }],
  });
  act(notifyMobileSpaceViewChange);
  press("Mark as read");
  expect(archiveOp(store).baseSyncSeq).toBe(9);
});

test("[criterion:FINISH] returning to Archive through a later local move cannot reuse the first Undo", async () => {
  const { store } = await openReaderStore();
  mountReader(store);
  press("Mark as read");
  const original = archiveOp(store);
  store.enqueueSyncOp(
    { ...original, clientOpId: "second", readingStatus: "later" },
    { spaceId },
  );
  store.enqueueSyncOp({ ...original, clientOpId: "third" }, { spaceId });
  press("Undo archive");
  expect(store.listOutbox().map((item) => item.id)).toEqual([
    original.clientOpId,
    "second",
    "third",
  ]);
  expect(readDocument(store).reading_status).toBe("archived");
  expect(screen.queryByLabelText("Undo archive")).toBeNull();
  expect(screen.getByRole("alert").textContent).toBe(
    "The Document changed. This device shows Archived.",
  );
});

test("[criterion:FINISH] Undo preserves pending progress, Brain State, the original Highlight and its practice schedule", async () => {
  const { store } = await openReaderStore();
  const highlightId = "44444444-4444-4444-8444-444444444407";
  const cardId = "55555555-5555-4555-8555-555555555507";
  const revision = {
    spaceId,
    syncSeq: 9,
    syncXid: 2,
    updatedAt,
    deletedAt: null,
  };
  store.applyDelta({
    ...emptyDelta,
    highlights: [
      {
        ...revision,
        id: highlightId,
        documentId,
        text: "York",
        contentHash: "york",
        note: null,
        color: null,
        locationStart: null,
      },
    ],
    learningEnrolments: [
      {
        ...revision,
        id: "66666666-6666-4666-8666-666666666607",
        highlightId,
        noteId: null,
        status: "active",
        enrolledAt: updatedAt,
      },
    ],
    recallCards: [
      {
        ...revision,
        id: cardId,
        highlightId,
        mode: "cloze",
        front: "Next stop?",
        back: "York",
        dueAt: "2027-01-01T09:00:00.000Z",
        reps: 3,
        muted: false,
      },
    ],
  });
  store.enqueueSyncOp(
    {
      kind: "document.update_progress",
      documentId,
      clientOpId: "position",
      readingProgress: 0.74,
      readingProgressUnit: "utf16",
      baseSyncSeq: 7,
    },
    { spaceId },
  );
  const [position] = store.listOutbox();
  const cards = store.listRecallCards();
  const subjects = store.listLearningEnrolments("active");
  expect(cards.map((card) => [card.id, card.due_at, card.reps])).toEqual([
    [cardId, "2027-01-01T09:00:00.000Z", 3],
  ]);
  expect(subjects.map((subject) => subject.highlight_id)).toEqual([
    highlightId,
  ]);
  mountReader(store);
  press("Mark as read");
  expect(readDocument(store)).toMatchObject({
    reading_status: "archived",
    reading_progress: 0.74,
    brain_status: "reference",
  });
  expect(store.listRecallCards()).toEqual(cards);
  store.enqueueSyncOp(
    {
      kind: "document.triage",
      documentId,
      clientOpId: "curation",
      brainStatus: "evergreen",
      baseSyncSeq: 7,
      baseUpdatedAt: updatedAt,
    },
    { spaceId },
  );
  const curation = store.getOutboxItem("curation");
  if (position === undefined || curation === null)
    throw new Error("Missing pending edits");
  press("Undo archive");
  expect(readDocument(store)).toMatchObject({
    reading_status: "later",
    reading_progress: 0.74,
    brain_status: "evergreen",
  });
  expect(store.listOutbox()).toEqual([position, curation]);
  expect(store.listHighlights(documentId).map((row) => row.text)).toEqual([
    "York",
  ]);
  expect(store.listRecallCards()).toEqual(cards);
  expect(store.listLearningEnrolments("active")).toEqual(subjects);
});

test.each(["before insert", "after insert", "after delete"])(
  "[criterion:FINISH] aborting %s preserves the first SQLite error and only publishes a committed change",
  async (point) => {
    const { store, database } = await openReaderStore();
    const undo = point === "after delete";
    const scope = { sessionUserId: userId, getStore: () => store };
    if (undo) {
      expect(
        changeReaderArchive({
          ...scope,
          action: "archive",
          selection: selection(store),
        }),
      ).toEqual({ ok: true, value: "queued" });
    }
    const before = store.listOutbox();
    const intent = {
      ...scope,
      action: undo ? ("undo" as const) : ("archive" as const),
      selection: selection(store),
    };
    const effects: string[] = [];
    const stopViews = subscribeMobileSpaceView(() =>
      effects.push(readDocument(store).reading_status),
    );
    const stopSync = subscribeMobileOutboxEnqueued(() => effects.push("sync"));
    try {
      database.exec(`create temp trigger interrupt_archive ${point} on sync_outbox
        begin select raise(abort, 'storage interrupted'); end`);
      const failed = changeReaderArchive(intent);
      if (failed.ok || typeof failed.error !== "object")
        throw new Error("Expected a storage failure");
      expect(failed.error.kind).toBe("storage");
      expect(failed.error.cause).toBeInstanceOf(Error);
      expect(String(failed.error.cause)).toContain("storage interrupted");
      expect(effects).toEqual([]);
      expect(store.listOutbox()).toEqual(before);
      database.exec("drop trigger interrupt_archive");
      expect(changeReaderArchive(intent)).toEqual({
        ok: true,
        value: undo ? "cancelled" : "queued",
      });
      expect(effects).toEqual(undo ? ["later"] : ["archived", "sync"]);
      expect(store.listOutbox()).toHaveLength(undo ? 0 : 1);
    } finally {
      stopSync();
      stopViews();
    }
  },
);

test("[criterion:FINISH] Back keeps a pending Archive and iOS announces each result once in the dark Reader", async () => {
  const { store } = await openReaderStore();
  const reader = mountReader(store);
  press("Mark as read");
  expect(screen.getByRole("alert").textContent).toBe(
    "Moved to Archive. Pending sync.",
  );
  act(() => {
    expect(triggerMockHardwareBackPress()).toBe(true);
  });
  expect(getRecordedRouterBackCount()).toBe(1);
  expect(store.listOutbox()).toHaveLength(1);
  reader.unmount();
  setTestColorScheme("dark");
  mountReader(store, "ios");
  expect(getRecordedAnnouncements()).toEqual([]);
  press("Undo archive");
  press("Mark as read");
  act(notifyMobileSpaceViewChange);
  expect(getRecordedAnnouncements()).toEqual([
    "Archive cancelled.",
    "Moved to Archive. Pending sync.",
  ]);
});

test("Document actions cancel deletion without changing the Reader [control:reader-cancel-removal]", async () => {
  const { store } = await openReaderStore();
  mountReader(store);
  const before = readDocument(store);
  press("Document actions");
  press("Delete Document");
  press("Cancel removal");
  expect(readDocument(store)).toEqual(before);
  expect(store.listOutbox()).toEqual([]);
  expect(screen.getByRole("button", { name: "Mark as read" })).toBeTruthy();
});

test("Today names each pending Document so Discard restores only the selected one", async () => {
  const { store } = await openReaderStore();
  const secondId = "22222222-2222-4222-8222-222222222208";
  store.applyDelta({
    ...emptyDelta,
    documents: [
      {
        ...train,
        id: secondId,
        title: "At the station",
        syncSeq: 9,
        syncXid: 2,
      },
    ],
  });
  setMockMobileSpaceStore(store);
  const scope = { sessionUserId: userId, getStore: () => store };
  for (const id of [documentId, secondId]) {
    const read = readRemoval(scope, {
      clientOpId: "delete-" + id,
      action: {
        kind: "delete_document",
        documentId: id,
        includeHighlights: false,
      },
    });
    if (!read.ok) throw new Error(read.error.message);
    expect(queueRemoval(scope, planRemoval(read.value))).toEqual({
      ok: true,
      value: { kind: "queued", clientOpId: "delete-" + id },
    });
  }
  expect(store.listDocuments()).toHaveLength(0);
  render(
    <MobileThemeProvider>
      <PendingRemovals sessionUserId={userId} />
    </MobileThemeProvider>,
  );
  expect(screen.getByText("On the train")).toBeTruthy();
  expect(screen.getByText("At the station")).toBeTruthy();
  expect(
    screen.getByRole("button", {
      name: "Discard pending deletion of Document, On the train",
    }),
  ).toBeTruthy();
  press("Discard pending deletion of Document, At the station");
  expect(store.listOutbox().map((item) => item.id)).toEqual([
    "delete-" + documentId,
  ]);
  expect(store.listDocuments().map((doc) => doc.title)).toEqual([
    "At the station",
  ]);
});
