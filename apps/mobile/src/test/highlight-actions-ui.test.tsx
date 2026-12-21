import { afterEach, describe, expect, test } from "bun:test";
import {
  createLocalSpaceStore,
  type LocalSpaceStore,
  openAutoSqlite,
} from "@almetia/sqlite-sync";
import {
  cleanup,
  fireEvent,
  getRecordedAccessibilityFocusTags,
  getRecordedClipboardTexts,
  getRecordedFileShares,
  getRecordedReleasedCaptures,
  getRecordedTextShares,
  installMobileAppTestMocks,
  render,
  resetMobileTestHarness,
  screen,
  setMockCaptureRefHandler,
  setMockMobileAuthState,
  setMockMobileSpaceStore,
  setTestWindowDimensions,
  waitFor,
} from "./native";
import {
  markMobileSpaceVerified,
  resetMobileSpaceVerificationState,
} from "../lib/mobile-space-view";
import {
  getMobileSyncEpoch,
  resetMobileSessionUser,
  syncMobileSessionUser,
} from "../lib/sync-lifecycle";

installMobileAppTestMocks();

const { findNodeHandle } = await import("react-native");

let activeTestStore: LocalSpaceStore | null = null;

const { HighlightActionsMenu, HighlightUndoBar } =
  await import("../components/HighlightActionsMenu");
const { FailedSyncBanner } = await import("../components/FailedSyncBanner");
const { ReaderHighlightsDrawer } =
  await import("../components/reader/ReaderHighlightsDrawer");
const { GEIST_MOBILE_PALETTES } =
  await import("../components/reader/geist-theme");
const { resetDefaultHighlightShareGuard } =
  await import("../lib/highlight-share");

const USER_ID = "user-s3-ui";
const SPACE_ID = "11111111-1111-4111-8111-111111111170";
const DOC_ID = "22222222-2222-4222-8222-222222222271";
const HL_ID = "33333333-3333-4333-8333-333333333371";
const PROJECT_ID = "44444444-4444-4444-8444-444444444471";
const CARD_ID = "55555555-5555-4555-8555-555555555571";

async function createSeededStore() {
  const driver = await openAutoSqlite(":memory:");
  const store = createLocalSpaceStore(driver);
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  syncMobileSessionUser(USER_ID);
  resetMobileSpaceVerificationState();
  markMobileSpaceVerified({
    userId: USER_ID,
    spaceId: SPACE_ID,
    syncEpoch: getMobileSyncEpoch(),
    store,
  });
  store.applyDelta({
    cursorSeq: 10,
    cursorXid: 10,
    hasMore: false,
    documents: [
      {
        id: DOC_ID,
        spaceId: SPACE_ID,
        kind: "web",
        title: "Slow Reading Craft",
        author: "M. Wolf",
        canonicalUrl: "https://example.com/slow-reading",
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
    snapshots: [
      {
        id: "66666666-6666-4666-8666-666666666671",
        spaceId: SPACE_ID,
        documentId: DOC_ID,
        markdownContent:
          "# Slow Reading Craft\n\nAttention deepens when passages are revisited.",
        extractedWith: "readability",
        contentHash: "snap-ui-1",
        syncSeq: 2,
        syncXid: 2,
        capturedAt: "2026-12-18T09:01:00.000Z",
        deletedAt: null,
      },
    ],
    highlights: [
      {
        id: HL_ID,
        spaceId: SPACE_ID,
        documentId: DOC_ID,
        text: "Attention deepens when passages are revisited.",
        note: "Initial note",
        color: "amber",
        locationStart: "p. 14",
        provenance: null,
        attributedTo: null,
        attributedWork: null,
        attributedUrl: null,
        attributedLocator: null,
        convertedFromDocumentId: null,
        anchor: {
          version: 1,
          start: 20,
          end: 66,
          exact: "Attention deepens when passages are revisited.",
        },
        contentHash: "hl-ui-1",
        syncSeq: 3,
        syncXid: 3,
        updatedAt: "2026-12-18T09:02:00.000Z",
        deletedAt: null,
      },
    ],
    recallCards: [
      {
        id: CARD_ID,
        spaceId: SPACE_ID,
        highlightId: HL_ID,
        noteId: null,
        mode: "cloze",
        front: "What deepens?",
        back: "Attention",
        dueAt: "2026-12-18T08:00:00.000Z",
        stability: 5.5,
        difficulty: 4.2,
        elapsedDays: 4,
        scheduledDays: 8,
        reps: 2,
        lapses: 0,
        state: 2,
        lastReviewAt: "2026-12-14T08:00:00.000Z",
        muted: false,
        syncSeq: 4,
        syncXid: 4,
        createdAt: "2026-12-01T08:00:00.000Z",
        updatedAt: "2026-12-18T09:03:00.000Z",
        deletedAt: null,
      },
    ],
    notes: [],
    projects: [
      {
        id: PROJECT_ID,
        spaceId: SPACE_ID,
        name: "Reading Habits",
        descriptionMarkdown: "",
        status: "active",
        learningPaused: false,
        syncSeq: 5,
        syncXid: 5,
        updatedAt: "2026-12-18T09:04:00.000Z",
        deletedAt: null,
      },
    ],
  });
  activeTestStore = store;
  setMockMobileSpaceStore(store);
  setMockMobileAuthState({
    session: {
      user: { id: USER_ID, app_metadata: {} },
      access_token: "tok",
    },
    userEmail: "reader@example.com",
    loading: false,
    configured: true,
  });
  return store;
}

afterEach(() => {
  cleanup();
  activeTestStore?.close();
  activeTestStore = null;
  resetMobileTestHarness();
  resetMobileSpaceVerificationState();
  resetMobileSessionUser();
  resetDefaultHighlightShareGuard();
});

describe("mounted Highlight actions menu, card share, enrolment, and Undo UI", () => {
  test("[criterion:ACT-1] [criterion:ACT-2] [criterion:ACT-3] [control:reading-s3-highlight-actions-ui] runs edit, copy, card share fallback, Project assign, Review enrolment without FSRS move, and delete with Undo", async () => {
    const store = await createSeededStore();
    const notices: string[] = [];
    const contextResolutions: string[] = [];
    let pendingUndo: {
      readonly outboxOpId: string;
      readonly highlightId: string;
      readonly message: string;
    } | null = null;

    const subject = {
      id: HL_ID,
      documentId: DOC_ID,
      text: "Attention deepens when passages are revisited.",
      note: "Initial note",
      color: "amber",
      sourceTitle: "Slow Reading Craft",
      author: "M. Wolf",
      locator: "p. 14",
      enrolled: false,
      projectIds: [] as readonly string[],
      isStandalone: false,
    };

    const view = render(
      <ReaderHighlightsDrawer
        items={[
          {
            id: HL_ID,
            text: subject.text,
            note: subject.note,
            color: subject.color,
            enrolled: false,
            status: "exact",
            startOffset: 20,
          },
        ]}
        palette={GEIST_MOBILE_PALETTES.light}
        renderItemActions={() => (
          <HighlightActionsMenu
            highlight={subject}
            sessionUserId={USER_ID}
            showOpenContext
            onNotice={(msg) => notices.push(msg)}
            onDeleted={(undo) => {
              pendingUndo = undo;
            }}
            onOpenContext={(res) => contextResolutions.push(res.kind)}
          />
        )}
      />,
    );

    const openMenu = () => {
      fireEvent.click(
        screen.getByLabelText(
          "Highlight actions for Attention deepens when passages",
        ),
      );
    };

    // 1. Edit color + note
    openMenu();
    fireEvent.click(screen.getByLabelText("Edit note & color"));
    fireEvent.click(screen.getByLabelText("Set Highlight color Green"));
    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    fireEvent.change(
      screen.getByLabelText("Highlight note editor raw Markdown"),
      {
        target: { value: "Revised synthesis note" },
      },
    );
    fireEvent.click(screen.getByLabelText("Save Highlight edit"));
    await waitFor(() => {
      expect(
        store
          .listOutbox({ spaceId: SPACE_ID, status: "queued" })
          .some((row) => row.kind === "highlight.update"),
      ).toBe(true);
    });
    const queuedEdit = store
      .listOutbox({ spaceId: SPACE_ID, status: "queued" })
      .find((row) => row.kind === "highlight.update");
    expect(JSON.parse(queuedEdit?.payload_json ?? "{}")).toMatchObject({
      id: HL_ID,
      color: "green",
      note: "Revised synthesis note",
      baseSyncSeq: 3,
    });

    // 2. Copy with attribution
    openMenu();
    fireEvent.click(screen.getByLabelText("Copy with attribution"));
    await waitFor(() => {
      expect(getRecordedClipboardTexts()).toHaveLength(1);
    });
    expect(getRecordedClipboardTexts()[0]).toContain("Slow Reading Craft");

    // 3. Share card PNG via Expo -> captures, cleans temp file, and offers attributed text fallback on native void result
    openMenu();
    fireEvent.click(screen.getByLabelText("Share card image"));
    expect(screen.getByTestId("highlight-share-card")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Share PNG card"));
    await waitFor(() => {
      expect(getRecordedFileShares()).toHaveLength(1);
    });
    expect(getRecordedReleasedCaptures()).toEqual([
      "file:///tmp/almetia-highlight-card.png",
    ]);
    await waitFor(() => {
      expect(
        screen.getByLabelText("Share attributed text fallback"),
      ).toBeTruthy();
    });
    fireEvent.click(screen.getByLabelText("Cancel share card"));
    await waitFor(() => {
      expect(screen.queryByTestId("highlight-share-card")).toBeNull();
    });

    // 4. Share card PNG failure -> falls back to attributed text
    setMockCaptureRefHandler(async () => {
      throw new Error("view-shot unavailable");
    });
    openMenu();
    fireEvent.click(screen.getByLabelText("Share card image"));
    fireEvent.click(screen.getByLabelText("Share PNG card"));
    await waitFor(() => {
      expect(getRecordedTextShares()).toHaveLength(1);
    });
    expect(getRecordedTextShares()[0]?.message).toContain(
      "Attention deepens when passages are revisited.",
    );

    // 5. Assign to Project
    openMenu();
    fireEvent.click(screen.getByLabelText("Assign to Project"));
    fireEvent.click(screen.getByLabelText("Add to Project Reading Habits"));
    await waitFor(() => {
      expect(
        store
          .listOutbox({ spaceId: SPACE_ID, status: "queued" })
          .some((row) => row.kind === "project.items.add"),
      ).toBe(true);
    });

    // 6. Enrol in Daily Review -> eligibility changes, FSRS stays identical
    openMenu();
    fireEvent.click(screen.getByLabelText("Enrol in Daily Review"));
    await waitFor(() => {
      expect(
        store
          .listDueRecallCards("2026-12-18T12:00:00.000Z", 15)
          .map((c) => c.id),
      ).toEqual([CARD_ID]);
    });
    expect(store.listRecallCards()[0]).toMatchObject({
      stability: 5.5,
      difficulty: 4.2,
      reps: 2,
      lapses: 0,
      state: 2,
    });

    // 7. Verified context link
    openMenu();
    fireEvent.click(screen.getByLabelText("Open in context"));
    await waitFor(() => {
      expect(contextResolutions).toEqual(["document_highlight"]);
    });

    // 8. Delete Highlight + Undo bar restores cleanly
    openMenu();
    fireEvent.click(screen.getByLabelText("Delete Highlight"));
    expect(pendingUndo).toBeNull();
    fireEvent.click(screen.getByLabelText("Cancel removal"));
    expect(
      store.listOutbox().filter((item) => item.kind === "removal.confirm"),
    ).toHaveLength(0);
    openMenu();
    fireEvent.click(screen.getByLabelText("Delete Highlight"));
    fireEvent.click(screen.getByLabelText("Confirm Delete Highlight"));
    await waitFor(() => {
      expect(pendingUndo).not.toBeNull();
    });
    expect(store.listDueRecallCards("2026-12-18T12:00:00.000Z", 15)).toEqual(
      [],
    );

    const restoredMessages: string[] = [];
    view.rerender(
      <HighlightUndoBar
        entry={pendingUndo}
        sessionUserId={USER_ID}
        onRestored={(msg) => restoredMessages.push(msg)}
        onError={(msg) => notices.push(msg)}
        onDismiss={() => {
          pendingUndo = null;
        }}
      />,
    );
    fireEvent.click(screen.getByLabelText("Undo delete Highlight"));
    await waitFor(() => {
      expect(restoredMessages).toEqual(["Restored Highlight."]);
    });
    expect(
      store
        .listOutbox({ spaceId: SPACE_ID, status: "queued" })
        .some(
          (row) =>
            row.kind === "highlight.delete" || row.kind === "removal.confirm",
        ),
    ).toBe(false);
    expect(
      store.listDueRecallCards("2026-12-18T12:00:00.000Z", 15).map((c) => c.id),
    ).toEqual([CARD_ID]);
  });

  test("FailedSyncBanner hides Retry for deduplicated-delete protection failures while keeping Discard", () => {
    const retried: string[] = [];
    const discarded: string[] = [];
    render(
      <FailedSyncBanner
        items={[
          {
            id: "op-protected-del",
            kind: "highlight.delete",
            label: "Highlight delete",
            detail: HL_ID,
            reason:
              "deduplicated_highlight_protected: Existing server highlight matched this capture; queued delete was blocked",
            retryable: false,
            createdAt: "2026-12-18T12:00:00.000Z",
          },
          {
            id: "op-normal-fail",
            kind: "highlight.update",
            label: "Highlight edit",
            detail: "Retryable note",
            reason: "stale_base: Outdated revision",
            retryable: true,
            createdAt: "2026-12-18T12:01:00.000Z",
          },
        ]}
        busyId={null}
        onRetry={(id) => retried.push(id)}
        onDiscard={(id) => discarded.push(id)}
      />,
    );

    const retryButtons = screen.getAllByText("Retry");
    expect(retryButtons).toHaveLength(1);
    const discardButtons = screen.getAllByText("Discard");
    expect(discardButtons).toHaveLength(2);
    const firstRetry = retryButtons[0];
    const firstDiscard = discardButtons[0];
    expect(firstRetry).toBeDefined();
    expect(firstDiscard).toBeDefined();
    if (firstRetry !== undefined) {
      fireEvent.click(firstRetry);
    }
    expect(retried).toEqual(["op-normal-fail"]);
    if (firstDiscard !== undefined) {
      fireEvent.click(firstDiscard);
    }
    expect(discarded).toEqual(["op-protected-del"]);
  });

  test("Reader HighlightActionsMenu receives persisted and queued project memberships in both live and offline drawers", async () => {
    const mobileRoot = new URL("../../", import.meta.url).pathname;
    const script = `
import { mock } from "bun:test";
import React from "react";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  cleanup,
  fireEvent,
  installMobileAppTestMocks,
  render,
  screen,
  setMockMobileAuthState,
  setMockMobileSpaceStore,
  setMockRouteParams,
  setTestPlatformOs,
  waitFor,
} from "./src/test/native";

installMobileAppTestMocks();
mock.module("@/lib/mobile-media-fs", () => ({
  createExpoMediaFileBackend: () => ({
    mediaFilePath: () => "file:///tmp/cache/m.png",
    ensureSpaceMediaDir: async () => {},
    fileExists: async () => false,
    getFileSize: async () => null,
    readFileBytes: async () => null,
    downloadToPath: async () => {},
    deleteFile: async () => {},
    copyFile: async () => {},
    listFiles: async () => [],
  }),
}));

const { MobileThemeProvider } = await import("./src/theme/theme-context");
const { default: MobileDocumentReaderScreen } = await import("./app/document/[id]");

const USER_ID = "${USER_ID}";
const SPACE_ID = "${SPACE_ID}";
const DOC_LIVE = "${DOC_ID}";
const DOC_OFFLINE = "22222222-2222-4222-8222-222222222229";
const SNAP_ID = "66666666-6666-4666-8666-666666666661";
const HL_LIVE = "${HL_ID}";
const HL_OFFLINE = "33333333-3333-4333-8333-333333333339";
const PROJ_ID = "${PROJECT_ID}";

setTestPlatformOs("android");
setMockMobileAuthState({
  session: { access_token: "token-s3", user: { id: USER_ID, app_metadata: {} } },
  userEmail: "reader@example.com",
  configured: true,
  loading: false,
});

const db = await openAutoSqlite(":memory:");
const store = createLocalSpaceStore(db);
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);
const now = "2026-12-18T12:00:00.000Z";
store.applyDelta({
  cursorXid: 1,
  cursorSeq: 5,
  hasMore: false,
  documents: [
    {
      id: DOC_LIVE, spaceId: SPACE_ID, kind: "article", title: "Live Reader",
      author: "M. Wolf", canonicalUrl: "https://example.com/live", fetchStatus: "ready",
      readingStatus: "inbox", brainStatus: "none", readingProgress: 0.2,
      readingProgressUnit: "utf16", activeSnapshotId: SNAP_ID, syncSeq: 1,
      deletedAt: null, createdAt: now, updatedAt: now,
    },
    {
      id: DOC_OFFLINE, spaceId: SPACE_ID, kind: "article", title: "Offline Reader",
      author: "M. Wolf", canonicalUrl: "https://example.com/offline", fetchStatus: "ready",
      readingStatus: "inbox", brainStatus: "none", readingProgress: 0,
      readingProgressUnit: "utf16", activeSnapshotId: null, syncSeq: 2,
      deletedAt: null, createdAt: now, updatedAt: now,
    },
  ],
  snapshots: [
    {
      id: SNAP_ID, spaceId: SPACE_ID, documentId: DOC_LIVE,
      markdownContent: "Attention deepens when passages are revisited.",
      extractedWith: "defuddle", contentHash: "h-snap", capturedAt: now, syncSeq: 2,
      deletedAt: null, createdAt: now, updatedAt: now,
    },
  ],
  highlights: [
    {
      id: HL_LIVE, spaceId: SPACE_ID, documentId: DOC_LIVE,
      text: "Attention deepens when passages are revisited.",
      note: null, color: "amber", locationStart: null, contentHash: "h-hl-1",
      anchor: null, syncSeq: 3, deletedAt: null, createdAt: now, updatedAt: now,
    },
    {
      id: HL_OFFLINE, spaceId: SPACE_ID, documentId: DOC_OFFLINE,
      text: "Offline evicted highlight.",
      note: null, color: "amber", locationStart: null, contentHash: "h-hl-2",
      anchor: null, syncSeq: 4, deletedAt: null, createdAt: now, updatedAt: now,
    },
  ],
  projects: [
    {
      id: PROJ_ID, spaceId: SPACE_ID, name: "Reading Habits", descriptionMarkdown: "",
      status: "active", learningPaused: false, syncSeq: 5,
      deletedAt: null, createdAt: now, updatedAt: now,
    },
  ],
  projectItems: [
    {
      id: "77777777-7777-4777-8777-777777777771", spaceId: SPACE_ID, projectId: PROJ_ID,
      documentId: null, highlightId: HL_LIVE, noteId: null,
      addedAt: now, syncSeq: 5, deletedAt: null, updatedAt: now,
    },
    {
      id: "77777777-7777-4777-8777-777777777772", spaceId: SPACE_ID, projectId: PROJ_ID,
      documentId: null, highlightId: HL_OFFLINE, noteId: null,
      addedAt: now, syncSeq: 5, deletedAt: null, updatedAt: now,
    },
  ],
  notes: [], recallCards: [], reviewEvents: [],
});
setMockMobileSpaceStore(store);

// 1. Live Reader Highlights drawer: shows Remove, removes, then shows Add, adds, then shows Remove again
setMockRouteParams({ id: DOC_LIVE });
render(React.createElement(MobileThemeProvider, null, React.createElement(MobileDocumentReaderScreen)));
fireEvent.click(screen.getByLabelText("Document Highlights"));
fireEvent.click(screen.getByLabelText("Highlight actions for Attention deepens when passages"));
fireEvent.click(screen.getByLabelText("Assign to Project"));
fireEvent.click(screen.getByLabelText("Remove from Project Reading Habits"));
await waitFor(() => {
  const kinds = store.listOutbox({ spaceId: SPACE_ID, status: "queued" }).map((o) => o.kind);
  if (!kinds.includes("project.items.remove")) throw new Error("Expected project.items.remove");
});

fireEvent.click(screen.getByLabelText("Highlight actions for Attention deepens when passages"));
fireEvent.click(screen.getByLabelText("Assign to Project"));
fireEvent.click(screen.getByLabelText("Add to Project Reading Habits"));
await waitFor(() => {
  const kinds = store.listOutbox({ spaceId: SPACE_ID, status: "queued" }).map((o) => o.kind);
  if (!kinds.includes("project.items.add")) throw new Error("Expected project.items.add");
});

fireEvent.click(screen.getByLabelText("Highlight actions for Attention deepens when passages"));
fireEvent.click(screen.getByLabelText("Assign to Project"));
screen.getByLabelText("Remove from Project Reading Habits");
cleanup();

// 2. Offline/evicted Reader Highlights drawer: also shows Remove for assigned Project
setMockRouteParams({ id: DOC_OFFLINE });
render(React.createElement(MobileThemeProvider, null, React.createElement(MobileDocumentReaderScreen)));
fireEvent.click(screen.getByLabelText("Highlight actions for Offline evicted highlight."));
fireEvent.click(screen.getByLabelText("Assign to Project"));
screen.getByLabelText("Remove from Project Reading Habits");
cleanup();
store.close();
`;
    const proc = Bun.spawn(["bun", "-e", script], {
      cwd: mobileRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(
        `Reader project membership test failed (${exitCode}):\n${stdout}\n${stderr}`,
      );
    }
    expect(exitCode).toBe(0);
  });

  test("Share Highlight Card modal bounds long previews inside a ScrollView, keeps controls pinned outside, and supports backdrop dismissal", async () => {
    await createSeededStore();
    setTestWindowDimensions({
      width: 375,
      height: 667,
      scale: 2,
      fontScale: 1,
    });
    const longPassage =
      "Long reading passage about memory and attention. ".repeat(50);
    const longNote = "Detailed marginalia note for export testing. ".repeat(20);

    render(
      <HighlightActionsMenu
        highlight={{
          id: HL_ID,
          documentId: DOC_ID,
          text: longPassage,
          note: longNote,
          color: "amber",
          sourceTitle: "Slow Reading Craft",
          author: "M. Wolf",
          locator: "p. 14",
          enrolled: false,
          projectIds: [],
          isStandalone: false,
        }}
        sessionUserId={USER_ID}
      />,
    );

    fireEvent.click(
      screen.getByLabelText(
        `Highlight actions for ${longPassage.slice(0, 32).trim()}`,
      ),
    );
    fireEvent.click(screen.getByLabelText("Share card image"));

    const previewScroll = screen.getByTestId("share-card-preview-scroll");
    expect(previewScroll.getAttribute("data-scrollview")).toBe("true");
    const previewMaxHeight = Number(
      previewScroll.getAttribute("data-max-height"),
    );
    expect(Number.isFinite(previewMaxHeight)).toBe(true);
    expect(previewMaxHeight).toBeGreaterThan(0);
    expect(previewMaxHeight).toBeLessThanOrEqual(Math.floor(667 * 0.55));

    const shareCard = screen.getByTestId("highlight-share-card");
    const shareButton = screen.getByLabelText("Share PNG card");
    const cancelButton = screen.getByLabelText("Cancel share card");
    expect(previewScroll.contains(shareCard)).toBe(true);
    expect(previewScroll.contains(shareButton)).toBe(false);
    expect(previewScroll.contains(cancelButton)).toBe(false);

    fireEvent.click(screen.getByLabelText("Dismiss share card modal"));
    await waitFor(() => {
      expect(screen.queryByTestId("highlight-share-card")).toBeNull();
    });
  });

  test("Edit Highlight modal bounds long notes inside a ScrollView, keeps Save and Cancel pinned outside, and supports backdrop dismissal", async () => {
    await createSeededStore();
    setTestWindowDimensions({
      width: 375,
      height: 667,
      scale: 2,
      fontScale: 1,
    });
    const longNote = "Detailed marginalia note for edit modal testing. ".repeat(
      40,
    );

    render(
      <HighlightActionsMenu
        highlight={{
          id: HL_ID,
          documentId: DOC_ID,
          text: "Attention deepens when passages are revisited.",
          note: longNote,
          color: "amber",
          sourceTitle: "Slow Reading Craft",
          author: "M. Wolf",
          locator: "p. 14",
          enrolled: false,
          projectIds: [],
          isStandalone: false,
        }}
        sessionUserId={USER_ID}
      />,
    );

    fireEvent.click(
      screen.getByLabelText(
        "Highlight actions for Attention deepens when passages",
      ),
    );
    fireEvent.click(screen.getByLabelText("Edit note & color"));

    const editScroll = screen.getByTestId("edit-highlight-body-scroll");
    expect(editScroll.getAttribute("data-scrollview")).toBe("true");
    const editMaxHeight = Number(editScroll.getAttribute("data-max-height"));
    expect(Number.isFinite(editMaxHeight)).toBe(true);
    expect(editMaxHeight).toBeGreaterThan(0);
    expect(editMaxHeight).toBeLessThanOrEqual(Math.floor(667 * 0.55));

    const swatchBtn = screen.getByLabelText("Set Highlight color Green");
    const noteEditor = screen.getByLabelText("Highlight note editor");
    const saveBtn = screen.getByLabelText("Save Highlight edit");
    const cancelBtn = screen.getByLabelText("Cancel Highlight edit");
    expect(editScroll.contains(swatchBtn)).toBe(true);
    expect(editScroll.contains(noteEditor)).toBe(true);
    expect(editScroll.contains(saveBtn)).toBe(false);
    expect(editScroll.contains(cancelBtn)).toBe(false);

    fireEvent.click(screen.getByLabelText("Dismiss edit Highlight modal"));
    await waitFor(() => {
      expect(screen.queryByTestId("edit-highlight-body-scroll")).toBeNull();
    });

    fireEvent.click(
      screen.getByLabelText(
        "Highlight actions for Attention deepens when passages",
      ),
    );
    fireEvent.click(screen.getByLabelText("Assign to Project"));
    fireEvent.click(screen.getByLabelText("Dismiss Project picker modal"));
    await waitFor(() => {
      expect(screen.queryByLabelText("Close Project picker")).toBeNull();
    });
  });

  test("excludes Projects with a queued project.delete from the HighlightActionsMenu Project picker", async () => {
    const store = await createSeededStore();
    store.enqueueSyncOp(
      {
        clientOpId: "77777777-7777-4777-8777-777777777798",
        kind: "project.delete",
        id: PROJECT_ID,
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-12-18T12:16:00.000Z" },
    );

    render(
      <HighlightActionsMenu
        highlight={{
          id: HL_ID,
          documentId: DOC_ID,
          text: "Attention deepens when passages are revisited.",
          note: null,
          color: "amber",
          sourceTitle: "Slow Reading Craft",
          author: "M. Wolf",
          locator: "p. 14",
          enrolled: false,
          projectIds: [],
          isStandalone: false,
        }}
        sessionUserId={USER_ID}
      />,
    );

    fireEvent.click(
      screen.getByLabelText(
        "Highlight actions for Attention deepens when passages",
      ),
    );
    fireEvent.click(screen.getByLabelText("Assign to Project"));
    expect(screen.queryByLabelText("Add to Project Reading Habits")).toBeNull();
    expect(
      screen.queryByLabelText("Remove from Project Reading Habits"),
    ).toBeNull();
    expect(
      screen.getByText("No active Projects in this Space yet."),
    ).toBeTruthy();
  });

  test("ignores a synchronous double tap on Share PNG before React re-renders", async () => {
    await createSeededStore();
    const releaseCaptures: Array<() => void> = [];
    setMockCaptureRefHandler(async () => {
      await new Promise<void>((resolve) => {
        releaseCaptures.push(resolve);
      });
      return "file:///tmp/double-tap-card.png";
    });

    render(
      <HighlightActionsMenu
        highlight={{
          id: HL_ID,
          documentId: DOC_ID,
          text: "Attention deepens when passages are revisited.",
          note: null,
          color: "amber",
          sourceTitle: "Slow Reading Craft",
          author: "M. Wolf",
          locator: "p. 14",
          enrolled: false,
          projectIds: [],
          isStandalone: false,
        }}
        sessionUserId={USER_ID}
      />,
    );

    fireEvent.click(
      screen.getByLabelText(
        "Highlight actions for Attention deepens when passages",
      ),
    );
    fireEvent.click(screen.getByLabelText("Share card image"));

    const shareButton = screen.getByLabelText("Share PNG card");
    shareButton.click();
    shareButton.click();

    await waitFor(() => {
      expect(releaseCaptures.length).toBeGreaterThan(0);
    });
    for (const release of releaseCaptures) {
      release();
    }

    await waitFor(() => {
      expect(
        screen.getByLabelText("Share attributed text fallback"),
      ).toBeTruthy();
    });
    expect(getRecordedFileShares()).toHaveLength(1);
  });

  test("offers attributed text fallback in the Share Card modal when Expo shareAsync resolves void", async () => {
    await createSeededStore();
    const notices: string[] = [];
    render(
      <HighlightActionsMenu
        highlight={{
          id: HL_ID,
          documentId: DOC_ID,
          text: "Attention deepens when passages are revisited.",
          note: null,
          color: "amber",
          sourceTitle: "Slow Reading Craft",
          author: "M. Wolf",
          locator: "p. 14",
          enrolled: false,
          projectIds: [],
          isStandalone: false,
        }}
        sessionUserId={USER_ID}
        onNotice={(msg) => notices.push(msg)}
      />,
    );

    fireEvent.click(
      screen.getByLabelText(
        "Highlight actions for Attention deepens when passages",
      ),
    );
    fireEvent.click(screen.getByLabelText("Share card image"));
    fireEvent.click(screen.getByLabelText("Share PNG card"));

    await waitFor(() => {
      expect(
        screen.getByLabelText("Share attributed text fallback"),
      ).toBeTruthy();
    });
    expect(notices).not.toContain("Shared Highlight card.");

    fireEvent.click(screen.getByLabelText("Share attributed text fallback"));
    await waitFor(() => {
      expect(getRecordedTextShares()).toHaveLength(1);
    });
    expect(getRecordedTextShares()[0]?.message).toContain(
      "Attention deepens when passages are revisited.",
    );
    await waitFor(() => {
      expect(screen.queryByTestId("highlight-share-card")).toBeNull();
    });
  });

  test("allows retrying Share PNG inside the still-open modal after an unconfirmed void share sheet closes", async () => {
    await createSeededStore();
    let captureCount = 0;
    setMockCaptureRefHandler(async () => {
      captureCount += 1;
      return `file:///tmp/retry-ui-card-${String(captureCount)}.png`;
    });

    render(
      <HighlightActionsMenu
        highlight={{
          id: HL_ID,
          documentId: DOC_ID,
          text: "Attention deepens when passages are revisited.",
          note: null,
          color: "amber",
          sourceTitle: "Slow Reading Craft",
          author: "M. Wolf",
          locator: "p. 14",
          enrolled: false,
          projectIds: [],
          isStandalone: false,
        }}
        sessionUserId={USER_ID}
      />,
    );

    fireEvent.click(
      screen.getByLabelText(
        "Highlight actions for Attention deepens when passages",
      ),
    );
    fireEvent.click(screen.getByLabelText("Share card image"));
    fireEvent.click(screen.getByLabelText("Share PNG card"));

    await waitFor(() => {
      expect(
        screen.getByLabelText("Share attributed text fallback"),
      ).toBeTruthy();
    });
    expect(captureCount).toBe(1);
    expect(getRecordedFileShares()).toHaveLength(1);

    fireEvent.click(screen.getByLabelText("Share PNG card"));
    await waitFor(() => {
      expect(getRecordedFileShares()).toHaveLength(2);
    });
    expect(captureCount).toBe(2);
    expect(getRecordedReleasedCaptures()).toEqual([
      "file:///tmp/retry-ui-card-1.png",
      "file:///tmp/retry-ui-card-2.png",
    ]);
  });

  test("returns accessibility focus to the Actions trigger button after Save, Assign, Share, and backdrop dismiss", async () => {
    await createSeededStore();
    render(
      <HighlightActionsMenu
        highlight={{
          id: HL_ID,
          documentId: DOC_ID,
          text: "Attention deepens when passages are revisited.",
          note: "Initial note",
          color: "amber",
          sourceTitle: "Slow Reading Craft",
          author: "M. Wolf",
          locator: "p. 14",
          enrolled: false,
          projectIds: [],
          isStandalone: false,
        }}
        sessionUserId={USER_ID}
        shareRuntime={{
          captureCard: async () => "file:///tmp/focus-card.png",
          isFileSharingAvailable: async () => true,
          shareFile: async () => ({ cancelled: false }),
          deleteTempFile: async () => undefined,
        }}
      />,
    );

    const triggerButton = screen.getByLabelText(
      "Highlight actions for Attention deepens when passages",
    );
    const triggerTag = findNodeHandle(triggerButton);
    expect(triggerTag).not.toBeNull();
    const wrapperTag = findNodeHandle(triggerButton.parentElement);
    expect(wrapperTag).not.toBe(triggerTag);

    // 1. Save edit -> focuses trigger button
    fireEvent.click(triggerButton);
    fireEvent.click(screen.getByLabelText("Edit note & color"));
    const countBeforeSave = getRecordedAccessibilityFocusTags().length;
    fireEvent.click(screen.getByLabelText("Set Highlight color Green"));
    fireEvent.click(screen.getByLabelText("Save Highlight edit"));
    await waitFor(() => {
      expect(getRecordedAccessibilityFocusTags().length).toBeGreaterThan(
        countBeforeSave,
      );
    });
    expect(getRecordedAccessibilityFocusTags().at(-1)).toBe(triggerTag);

    // 2. Assign project -> focuses trigger button
    fireEvent.click(triggerButton);
    fireEvent.click(screen.getByLabelText("Assign to Project"));
    const countBeforeAssign = getRecordedAccessibilityFocusTags().length;
    fireEvent.click(screen.getByLabelText("Add to Project Reading Habits"));
    await waitFor(() => {
      expect(getRecordedAccessibilityFocusTags().length).toBeGreaterThan(
        countBeforeAssign,
      );
    });
    expect(getRecordedAccessibilityFocusTags().at(-1)).toBe(triggerTag);

    // 3. Share PNG card -> focuses trigger button
    fireEvent.click(triggerButton);
    fireEvent.click(screen.getByLabelText("Share card image"));
    const countBeforeShare = getRecordedAccessibilityFocusTags().length;
    fireEvent.click(screen.getByLabelText("Share PNG card"));
    await waitFor(() => {
      expect(getRecordedAccessibilityFocusTags().length).toBeGreaterThan(
        countBeforeShare,
      );
    });
    expect(getRecordedAccessibilityFocusTags().at(-1)).toBe(triggerTag);

    // 4. Backdrop dismissal -> focuses trigger button, NOT wrapper View
    fireEvent.click(triggerButton);
    fireEvent.click(screen.getByLabelText("Assign to Project"));
    const countBeforeBackdrop = getRecordedAccessibilityFocusTags().length;
    fireEvent.click(screen.getByLabelText("Dismiss Project picker modal"));
    await waitFor(() => {
      expect(getRecordedAccessibilityFocusTags().length).toBeGreaterThan(
        countBeforeBackdrop,
      );
    });
    expect(getRecordedAccessibilityFocusTags().at(-1)).toBe(triggerTag);
    expect(getRecordedAccessibilityFocusTags().at(-1)).not.toBe(wrapperTag);
  });

  test("omits unchanged note on color-only edits across mid-edit remote pulls and preserves opened baseSyncSeq when note changes", async () => {
    const store = await createSeededStore();
    const STANDALONE_ID = "33333333-3333-4333-8333-333333333379";
    store.applyDelta({
      cursorSeq: 11,
      cursorXid: 11,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: HL_ID,
          spaceId: SPACE_ID,
          documentId: DOC_ID,
          text: "Attention deepens when passages are revisited.",
          note: "Old local note",
          color: "amber",
          locationStart: null,
          provenance: "document",
          attributedTo: null,
          attributedWork: null,
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "h-hl-1",
          syncSeq: 10,
          syncXid: 10,
          updatedAt: "2026-12-18T10:00:00.000Z",
          deletedAt: null,
        },
        {
          id: STANDALONE_ID,
          spaceId: SPACE_ID,
          documentId: null,
          text: "Standalone craft passage.",
          note: "Old standalone note",
          color: "amber",
          locationStart: null,
          provenance: "unverified",
          attributedTo: null,
          attributedWork: "Craft",
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "h-hl-standalone",
          syncSeq: 11,
          syncXid: 11,
          updatedAt: "2026-12-18T10:01:00.000Z",
          deletedAt: null,
        },
      ],
      projects: [],
      projectItems: [],
      notes: [],
      recallCards: [],
    });

    // 1. Document Highlight color-only edit with mid-edit remote note pull
    const view = render(
      <HighlightActionsMenu
        highlight={{
          id: HL_ID,
          documentId: DOC_ID,
          text: "Attention deepens when passages are revisited.",
          note: "Old local note",
          color: "amber",
          sourceTitle: "Slow Reading Craft",
          author: "M. Wolf",
          locator: "p. 14",
          enrolled: false,
          projectIds: [],
          isStandalone: false,
        }}
        sessionUserId={USER_ID}
      />,
    );

    fireEvent.click(
      screen.getByLabelText(
        "Highlight actions for Attention deepens when passages",
      ),
    );
    fireEvent.click(screen.getByLabelText("Edit note & color"));
    fireEvent.click(screen.getByLabelText("Set Highlight color Green"));

    // Mid-edit pull updates remote note and advances syncSeq
    store.applyDelta({
      cursorSeq: 15,
      cursorXid: 15,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: HL_ID,
          spaceId: SPACE_ID,
          documentId: DOC_ID,
          text: "Attention deepens when passages are revisited.",
          note: "Remote newer note",
          color: "amber",
          locationStart: null,
          provenance: "document",
          attributedTo: null,
          attributedWork: null,
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "h-hl-1",
          syncSeq: 15,
          syncXid: 15,
          updatedAt: "2026-12-18T10:05:00.000Z",
          deletedAt: null,
        },
      ],
      projects: [],
      projectItems: [],
      notes: [],
      recallCards: [],
    });

    fireEvent.click(screen.getByLabelText("Save Highlight edit"));
    await waitFor(() => {
      expect(
        store
          .listOutbox({ spaceId: SPACE_ID, status: "queued" })
          .some((row) => row.kind === "highlight.update"),
      ).toBe(true);
    });
    const docOp = store
      .listOutbox({ spaceId: SPACE_ID, status: "queued" })
      .find((row) => row.kind === "highlight.update");
    const docPayload: unknown = JSON.parse(docOp?.payload_json ?? "{}");
    expect(docPayload).toMatchObject({ id: HL_ID, color: "green" });
    expect(docPayload).not.toHaveProperty("note");

    // 2. Standalone Highlight color-only edit with mid-edit remote note pull
    view.rerender(
      <HighlightActionsMenu
        highlight={{
          id: STANDALONE_ID,
          documentId: null,
          text: "Standalone craft passage.",
          note: "Old standalone note",
          color: "amber",
          sourceTitle: "Craft",
          author: null,
          locator: null,
          enrolled: false,
          projectIds: [],
          isStandalone: true,
        }}
        sessionUserId={USER_ID}
      />,
    );

    fireEvent.click(
      screen.getByLabelText("Highlight actions for Standalone craft passage."),
    );
    fireEvent.click(screen.getByLabelText("Edit note & color"));
    fireEvent.click(screen.getByLabelText("Set Highlight color Blue"));

    store.applyDelta({
      cursorSeq: 16,
      cursorXid: 16,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: STANDALONE_ID,
          spaceId: SPACE_ID,
          documentId: null,
          text: "Standalone craft passage.",
          note: "Remote newer standalone note",
          color: "amber",
          locationStart: null,
          provenance: "unverified",
          attributedTo: null,
          attributedWork: "Craft",
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "h-hl-standalone",
          syncSeq: 16,
          syncXid: 16,
          updatedAt: "2026-12-18T10:06:00.000Z",
          deletedAt: null,
        },
      ],
      projects: [],
      projectItems: [],
      notes: [],
      recallCards: [],
    });

    fireEvent.click(screen.getByLabelText("Save Highlight edit"));
    await waitFor(() => {
      expect(
        store
          .listOutbox({ spaceId: SPACE_ID, status: "queued" })
          .some((row) => row.kind === "highlight.standalone.update"),
      ).toBe(true);
    });
    const standaloneOp = store
      .listOutbox({ spaceId: SPACE_ID, status: "queued" })
      .find((row) => row.kind === "highlight.standalone.update");
    const standalonePayload: unknown = JSON.parse(
      standaloneOp?.payload_json ?? "{}",
    );
    expect(standalonePayload).toMatchObject({
      id: STANDALONE_ID,
      color: "blue",
    });
    expect(standalonePayload).not.toHaveProperty("note");

    // 3. Note edit with mid-edit remote pull keeps the opened baseSyncSeq (16) so server detects stale_base
    fireEvent.click(
      screen.getByLabelText("Highlight actions for Standalone craft passage."),
    );
    fireEvent.click(screen.getByLabelText("Edit note & color"));
    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    fireEvent.change(
      screen.getByLabelText("Highlight note editor raw Markdown"),
      { target: { value: "Conflicting local note" } },
    );

    store.applyDelta({
      cursorSeq: 17,
      cursorXid: 17,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: STANDALONE_ID,
          spaceId: SPACE_ID,
          documentId: null,
          text: "Standalone craft passage.",
          note: "Another remote note",
          color: "amber",
          locationStart: null,
          provenance: "unverified",
          attributedTo: null,
          attributedWork: "Craft",
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "h-hl-standalone",
          syncSeq: 17,
          syncXid: 17,
          updatedAt: "2026-12-18T10:07:00.000Z",
          deletedAt: null,
        },
      ],
      projects: [],
      projectItems: [],
      notes: [],
      recallCards: [],
    });

    fireEvent.click(screen.getByLabelText("Save Highlight edit"));
    await waitFor(() => {
      expect(
        store
          .listOutbox({ spaceId: SPACE_ID, status: "queued" })
          .filter((row) => row.kind === "highlight.standalone.update"),
      ).toHaveLength(2);
    });
    const noteEditOp = store
      .listOutbox({ spaceId: SPACE_ID, status: "queued" })
      .filter((row) => row.kind === "highlight.standalone.update")[1];
    expect(JSON.parse(noteEditOp?.payload_json ?? "{}")).toMatchObject({
      id: STANDALONE_ID,
      note: "Conflicting local note",
      baseSyncSeq: 16,
      baseUpdatedAt: "2026-12-18T10:06:00.000Z",
    });
  });

  test("ignores a synchronous double tap on the attributed text fallback button before React re-renders", async () => {
    await createSeededStore();
    const releaseTextShares: Array<() => void> = [];
    let textShareCalls = 0;

    render(
      <HighlightActionsMenu
        highlight={{
          id: HL_ID,
          documentId: DOC_ID,
          text: "Attention deepens when passages are revisited.",
          note: null,
          color: "amber",
          sourceTitle: "Slow Reading Craft",
          author: "M. Wolf",
          locator: "p. 14",
          enrolled: false,
          projectIds: [],
          isStandalone: false,
        }}
        sessionUserId={USER_ID}
        shareRuntime={{
          captureCard: async () => "file:///tmp/void-fallback-card.png",
          isFileSharingAvailable: async () => true,
          shareFile: async () => undefined,
          deleteTempFile: async () => undefined,
          shareText: async () => {
            textShareCalls += 1;
            await new Promise<void>((resolve) => {
              releaseTextShares.push(resolve);
            });
            return { action: "sharedAction" as const };
          },
        }}
      />,
    );

    fireEvent.click(
      screen.getByLabelText(
        "Highlight actions for Attention deepens when passages",
      ),
    );
    fireEvent.click(screen.getByLabelText("Share card image"));
    fireEvent.click(screen.getByLabelText("Share PNG card"));

    await waitFor(() => {
      expect(
        screen.getByLabelText("Share attributed text fallback"),
      ).toBeTruthy();
    });

    const fallbackBtn = screen.getByLabelText("Share attributed text fallback");
    fallbackBtn.click();
    fallbackBtn.click();

    await waitFor(() => {
      expect(releaseTextShares.length).toBeGreaterThan(0);
    });
    for (const release of releaseTextShares) {
      release();
    }

    await waitFor(() => {
      expect(screen.queryByTestId("highlight-share-card")).toBeNull();
    });
    expect(textShareCalls).toBe(1);
  });

  test("does not report shared success when the attributed text fallback share sheet is dismissed", async () => {
    await createSeededStore();
    const notices: string[] = [];

    render(
      <HighlightActionsMenu
        highlight={{
          id: HL_ID,
          documentId: DOC_ID,
          text: "Attention deepens when passages are revisited.",
          note: null,
          color: "amber",
          sourceTitle: "Slow Reading Craft",
          author: "M. Wolf",
          locator: "p. 14",
          enrolled: false,
          projectIds: [],
          isStandalone: false,
        }}
        sessionUserId={USER_ID}
        onNotice={(msg) => notices.push(msg)}
        shareRuntime={{
          captureCard: async () => "file:///tmp/dismiss-text-card.png",
          isFileSharingAvailable: async () => true,
          shareFile: async () => undefined,
          deleteTempFile: async () => undefined,
          shareText: async () => ({ action: "dismissedAction" }),
        }}
      />,
    );

    fireEvent.click(
      screen.getByLabelText(
        "Highlight actions for Attention deepens when passages",
      ),
    );
    fireEvent.click(screen.getByLabelText("Share card image"));
    fireEvent.click(screen.getByLabelText("Share PNG card"));

    await waitFor(() => {
      expect(
        screen.getByLabelText("Share attributed text fallback"),
      ).toBeTruthy();
    });
    fireEvent.click(screen.getByLabelText("Share attributed text fallback"));

    await waitFor(() => {
      expect(screen.queryByTestId("highlight-share-card")).toBeNull();
    });
    expect(notices).not.toContain("Shared Highlight as attributed text.");
    expect(notices.at(-1)).toBe("Share cancelled.");
  });

  test("preserves open ReaderHighlightsDrawer note editor and unsaved text when a draft Highlight promotes to its server ID", async () => {
    const mobileRoot = new URL("../../", import.meta.url).pathname;
    const script = `
import { mock } from "bun:test";
import React from "react";
import { projectMarkdownToReaderText, SyncPushInputSchema } from "@almetia/schemas";
import { createLocalSpaceStore, flushOutbox, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  act,
  cleanup,
  fireEvent,
  installMobileAppTestMocks,
  render,
  screen,
  setMockMobileAuthState,
  setMockMobileSpaceStore,
  setMockRouteParams,
  setMockRouterCanGoBack,
  setTestPlatformOs,
  waitFor,
} from "./src/test/native";
import { notifyMobileSpaceViewChange, resetMobileSpaceVerificationState } from "./src/lib/mobile-space-view";
import { queueAnchoredHighlight } from "./src/lib/mobile-sync";
import { resetMobileSessionUser } from "./src/lib/sync-lifecycle";

installMobileAppTestMocks();
mock.module("@/lib/mobile-media-fs", () => ({
  createExpoMediaFileBackend: () => ({
    mediaFilePath: () => "file:///tmp/cache/m.png",
    ensureSpaceMediaDir: async () => {},
    fileExists: async () => false,
    getFileSize: async () => null,
    readFileBytes: async () => null,
    downloadToPath: async () => {},
    deleteFile: async () => {},
    copyFile: async () => {},
    listFiles: async () => [],
  }),
}));

const { MobileThemeProvider } = await import("./src/theme/theme-context");
const { default: MobileDocumentReaderScreen } = await import("./app/document/[id]");

const USER_ID = "${USER_ID}";
const SPACE_ID = "${SPACE_ID}";
const DOC_ID = "${DOC_ID}";
const SNAP_ID = "66666666-6666-4666-8666-666666666691";
const SERVER_ID = "55555555-5555-4555-8555-55555555ab91";
const NOW = "2026-12-18T12:00:00.000Z";
const MARKDOWN = "# Heading\\n\\nFirst paragraph.\\n\\nDraft passage edited during promotion.";

resetMobileSpaceVerificationState();
resetMobileSessionUser();
setTestPlatformOs("ios");
setMockRouteParams({ id: DOC_ID });
setMockRouterCanGoBack(true);
setMockMobileAuthState({
  session: { access_token: "token-s3", user: { id: USER_ID, app_metadata: {} } },
  userEmail: "reader@example.com",
  configured: true,
  loading: false,
});

const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);
store.applyDelta({
  cursorXid: 5,
  cursorSeq: 5,
  hasMore: false,
  documents: [
    {
      id: DOC_ID, spaceId: SPACE_ID, kind: "article", title: "Promotion Reader Doc",
      author: "M. Wolf", canonicalUrl: "https://example.com/promote", fetchStatus: "ready",
      readingStatus: "inbox", brainStatus: "none", readingProgress: 0,
      readingProgressUnit: "utf16", activeSnapshotId: SNAP_ID, syncSeq: 1,
      deletedAt: null, createdAt: NOW, updatedAt: NOW,
    },
  ],
  snapshots: [
    {
      id: SNAP_ID, spaceId: SPACE_ID, documentId: DOC_ID, markdownContent: MARKDOWN,
      extractedWith: "defuddle", contentHash: "h-snap-promote", capturedAt: NOW, syncSeq: 2,
      deletedAt: null, createdAt: NOW, updatedAt: NOW,
    },
  ],
  highlights: [],
  projects: [],
  projectItems: [],
  notes: [],
  recallCards: [],
  reviewEvents: [],
});
setMockMobileSpaceStore(store);

const plain = projectMarkdownToReaderText(MARKDOWN).plainText;
const exact = "Draft passage edited during promotion.";
const start = plain.indexOf(exact);
const created = queueAnchoredHighlight(store, {
  documentId: DOC_ID,
  selection: { snapshotId: SNAP_ID, plainText: plain, startOffset: start, endOffset: start + exact.length, exact },
  color: "amber",
  sessionUserId: USER_ID,
  authorizeSpace: () => SPACE_ID,
});
if (!created.ok) throw new Error("Expected draft creation");

render(React.createElement(MobileThemeProvider, null, React.createElement(MobileDocumentReaderScreen)));
await waitFor(() => {
  if (screen.queryByLabelText("Document Highlights") === null) {
    throw new Error("Waiting for Document Highlights button");
  }
});
fireEvent.click(screen.getByLabelText("Document Highlights"));
fireEvent.click(screen.getByLabelText("Highlight actions for " + exact.slice(0, 32).trim()));
fireEvent.click(screen.getByLabelText("Edit note & color"));
fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
fireEvent.change(screen.getByLabelText("Highlight note editor raw Markdown"), {
  target: { value: "reader drawer unsaved note" },
});

const flushRes = await flushOutbox({
  store,
  spaceId: SPACE_ID,
  apiBaseUrl: "http://api.local",
  authToken: "token-s3",
  nowIso: "2026-12-18T12:30:00.000Z",
  fetchFn: async (_url, init) => {
    const parsed = SyncPushInputSchema.parse(JSON.parse(String(init?.body ?? "{}")));
    return new Response(
      JSON.stringify({
        results: parsed.ops.map((op) => ({
          clientOpId: op.clientOpId,
          kind: op.kind,
          status: "applied",
          replayed: false,
          entityId: SERVER_ID,
          serverRecord: {
            id: SERVER_ID,
            documentId: DOC_ID,
            text: exact,
            note: null,
            color: "amber",
            anchor: op.kind === "highlight.create" ? (op.anchor ?? null) : null,
            syncSeq: 50,
            syncXid: 50,
            updatedAt: "2026-12-18T12:30:00.000Z",
          },
        })),
      }),
      { status: 200 },
    );
  },
});
if (flushRes.failedCount !== 0) throw new Error("Expected flush ok");
act(() => {
  notifyMobileSpaceViewChange();
});
await new Promise((done) => setTimeout(done, 50));

const rows = Array.from(document.querySelectorAll("[data-testid^='reader-highlight-row-']")).map((el) =>
  el.getAttribute("data-testid"),
);
const rawEl = screen.queryByLabelText("Highlight note editor raw Markdown");
const rawValue = rawEl !== null && "value" in rawEl ? String(rawEl.value) : null;
if (rawValue !== "reader drawer unsaved note") {
  throw new Error("Editor lost unsaved text across promotion: " + JSON.stringify({ rawValue, rows }));
}
fireEvent.click(screen.getByLabelText("Save Highlight edit"));
await waitFor(() => {
  const updates = store.listOutbox({ spaceId: SPACE_ID, status: "queued" }).filter((r) => r.kind === "highlight.update");
  if (updates.length !== 1) throw new Error("Waiting for highlight.update");
});
const queued = store.listOutbox({ spaceId: SPACE_ID, status: "queued" }).find((r) => r.kind === "highlight.update");
const payload = JSON.parse(queued?.payload_json ?? "{}");
if (payload.id !== SERVER_ID || payload.note !== "reader drawer unsaved note" || payload.baseSyncSeq !== 50) {
  throw new Error("Unexpected update payload: " + JSON.stringify(payload));
}
cleanup();
store.close();
console.log("READER_DRAWER_PROMOTE_OK:" + JSON.stringify(rows));
`;
    const proc = Bun.spawnSync(["bun", "-e", script], {
      cwd: mobileRoot,
      env: process.env,
    });
    const stdout = proc.stdout.toString();
    const stderr = proc.stderr.toString();
    expect({ exitCode: proc.exitCode, stdout, stderr }).toEqual({
      exitCode: 0,
      stdout: expect.stringContaining(
        `READER_DRAWER_PROMOTE_OK:["reader-highlight-row-55555555-5555-4555-8555-55555555ab91"]`,
      ),
      stderr: expect.any(String),
    });
  });

  test("preserves open Highlight note editor and unsaved text across draft promotion in Project detail and Today screens", async () => {
    const mobileRoot = new URL("../../", import.meta.url).pathname;
    const script = `
import { mock } from "bun:test";
import React from "react";
import { SyncPushInputSchema } from "@almetia/schemas";
import { createLocalSpaceStore, flushOutbox, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  act,
  cleanup,
  fireEvent,
  installMobileAppTestMocks,
  render,
  screen,
  setMockMobileAuthState,
  setMockMobileSpaceStore,
  setMockRouteParams,
  setTestPlatformOs,
  setTestWindowDimensions,
  waitFor,
} from "./src/test/native";

installMobileAppTestMocks();
let activeRouteParams = {};
const stableRouter = {
  push: () => {},
  replace: () => {},
  back: () => {},
  canGoBack: () => true,
};
mock.module("expo-router", () => ({
  Link: ({ children }) => children ?? null,
  Stack: Object.assign(() => null, { Screen: () => null }),
  useRouter: () => stableRouter,
  usePathname: () => "/projects/x",
  useLocalSearchParams: () => activeRouteParams,
  useFocusEffect: (cb) => {
    React.useEffect(() => cb(), [cb]);
  },
}));
mock.module("@/lib/mobile-media-fs", () => ({
  createExpoMediaFileBackend: () => ({
    mediaFilePath: () => "file:///tmp/cache/m.png",
    ensureSpaceMediaDir: async () => {},
    fileExists: async () => false,
    getFileSize: async () => null,
    readFileBytes: async () => null,
    downloadToPath: async () => {},
    deleteFile: async () => {},
    copyFile: async () => {},
    listFiles: async () => [],
  }),
}));

const { notifyMobileSpaceViewChange, resetMobileSpaceVerificationState } = await import("./src/lib/mobile-space-view");
const { queueOfflineHighlight } = await import("./src/lib/mobile-sync");
const { resetMobileSessionUser } = await import("./src/lib/sync-lifecycle");
const { MobileThemeProvider } = await import("./src/theme/theme-context");
const { default: MobileProjectDetailScreen } = await import("./app/projects/[id]");
const { default: MobileTodayScreen } = await import("./app/(tabs)/index");
const { highlightFlow } = await import("./src/lib/mobile-highlight-actions");

const USER_ID = "${USER_ID}";
const SPACE_ID = "${SPACE_ID}";
const DOC_ID = "${DOC_ID}";
const PROJECT_ID = "${PROJECT_ID}";
const NOW = "2026-12-18T12:00:00.000Z";

async function runScreenCheck(mode) {
  resetMobileSpaceVerificationState();
  resetMobileSessionUser();
  setTestPlatformOs("ios");
  setTestWindowDimensions({ width: 390, height: 844 });
  setMockMobileAuthState({
    session: { access_token: "token-s3", user: { id: USER_ID, app_metadata: {} } },
    userEmail: "reader@example.com",
    configured: true,
    loading: false,
  });

  const draftId = mode === "project"
    ? "99999999-9999-4999-8999-99999999ab92"
    : "99999999-9999-4999-8999-99999999ab93";
  const serverId = mode === "project"
    ? "55555555-5555-4555-8555-55555555ab92"
    : "55555555-5555-4555-8555-55555555ab93";
  const text = mode === "project"
    ? "Project draft passage edited during promotion"
    : "Today draft passage edited during promotion";
  const unsavedNote = mode === "project" ? "project unsaved note" : "today unsaved note";

  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  store.applyDelta({
    cursorXid: 5,
    cursorSeq: 5,
    hasMore: false,
    documents: [
      {
        id: DOC_ID, spaceId: SPACE_ID, kind: "article", title: "Promotion Source Doc",
        author: "M. Wolf", canonicalUrl: "https://example.com/p", fetchStatus: "ready",
        readingStatus: "inbox", brainStatus: "none", readingProgress: 0,
        readingProgressUnit: "utf16", activeSnapshotId: null, syncSeq: 1,
        deletedAt: null, createdAt: NOW, updatedAt: NOW,
      },
    ],
    snapshots: [],
    highlights: [],
    projects: [
      {
        id: PROJECT_ID, spaceId: SPACE_ID, name: "Promotion Project", descriptionMarkdown: "",
        status: "active", learningPaused: false, syncSeq: 4, syncXid: 4, updatedAt: NOW, deletedAt: null,
      },
    ],
    projectItems: [],
    notes: [],
    recallCards: [],
    reviewEvents: [],
  });
  setMockMobileSpaceStore(store);

  queueOfflineHighlight(store, {
    id: draftId,
    documentId: DOC_ID,
    text,
    note: null,
    spaceId: SPACE_ID,
  });
  if (mode === "project") {
    const assigned = await highlightFlow(
      { sessionUserId: USER_ID, getStore: () => store },
      { kind: "assign_project", highlightId: draftId, projectId: PROJECT_ID, mode: "add" },
    );
    if (!assigned.ok) throw new Error("Expected project assignment");
    activeRouteParams = { id: PROJECT_ID };
    render(React.createElement(MobileThemeProvider, null, React.createElement(MobileProjectDetailScreen)));
  } else {
    activeRouteParams = {};
    render(React.createElement(MobileThemeProvider, null, React.createElement(MobileTodayScreen)));
  }

  const actionLabel = "Highlight actions for " + text.slice(0, 32).trim();
  await waitFor(() => {
    if (screen.queryAllByLabelText(actionLabel).length === 0) {
      throw new Error("Waiting for highlight action trigger");
    }
  });
  const btn = screen.getAllByLabelText(actionLabel)[0];
  if (btn === undefined) throw new Error("Missing action trigger");
  fireEvent.click(btn);
  fireEvent.click(screen.getByLabelText("Edit note & color"));
  fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
  fireEvent.change(screen.getByLabelText("Highlight note editor raw Markdown"), {
    target: { value: unsavedNote },
  });

  const flushRes = await flushOutbox({
    store,
    spaceId: SPACE_ID,
    apiBaseUrl: "http://api.local",
    authToken: "token-s3",
    nowIso: "2026-12-18T12:30:00.000Z",
    fetchFn: async (_url, init) => {
      const parsed = SyncPushInputSchema.parse(JSON.parse(String(init?.body ?? "{}")));
      return new Response(
        JSON.stringify({
          results: parsed.ops.map((op) =>
            op.kind === "highlight.create"
              ? {
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  replayed: false,
                  entityId: serverId,
                  serverRecord: {
                    id: serverId,
                    documentId: op.documentId,
                    text: op.text,
                    note: op.note ?? null,
                    color: op.color ?? "amber",
                    anchor: op.anchor ?? null,
                    syncSeq: 50,
                    syncXid: 50,
                    updatedAt: "2026-12-18T12:30:00.000Z",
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
  if (flushRes.failedCount !== 0) throw new Error("Expected flush ok in " + mode);
  act(() => {
    notifyMobileSpaceViewChange();
  });
  await new Promise((done) => setTimeout(done, 50));

  const rawEl = screen.queryByLabelText("Highlight note editor raw Markdown");
  const rawValue = rawEl !== null && "value" in rawEl ? String(rawEl.value) : null;
  if (rawValue !== unsavedNote) {
    throw new Error(mode + " lost unsaved text across promotion: " + JSON.stringify({ rawValue }));
  }
  fireEvent.click(screen.getByLabelText("Save Highlight edit"));
  await waitFor(() => {
    const updates = store.listOutbox({ spaceId: SPACE_ID, status: "queued" }).filter((r) => r.kind === "highlight.update");
    if (updates.length !== 1) throw new Error("Waiting for highlight.update in " + mode);
  });
  const queued = store.listOutbox({ spaceId: SPACE_ID, status: "queued" }).find((r) => r.kind === "highlight.update");
  const payload = JSON.parse(queued?.payload_json ?? "{}");
  if (payload.id !== serverId || payload.note !== unsavedNote || payload.baseSyncSeq !== 50) {
    throw new Error("Unexpected payload in " + mode + ": " + JSON.stringify(payload));
  }
  cleanup();
  store.close();
}

await runScreenCheck("project");
await runScreenCheck("today");
console.log("PROJECT_AND_TODAY_PROMOTE_OK");
`;
    const proc = Bun.spawnSync(["bun", "-e", script], {
      cwd: mobileRoot,
      env: process.env,
    });
    const stdout = proc.stdout.toString();
    const stderr = proc.stderr.toString();
    expect({ exitCode: proc.exitCode, stdout, stderr }).toEqual({
      exitCode: 0,
      stdout: expect.stringContaining("PROJECT_AND_TODAY_PROMOTE_OK"),
      stderr: expect.any(String),
    });
  });

  function checkCoexistingEditors(casesCode: string, okMarker: string) {
    const mobileRoot = new URL("../..", import.meta.url).pathname;
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { projectMarkdownToReaderText, SyncPushInputSchema } from "@almetia/schemas";
import { createLocalSpaceStore, flushOutbox, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  act,
  cleanup,
  fireEvent,
  getActiveMockWebView,
  installMobileAppTestMocks,
  render,
  resetMobileTestHarness,
  screen,
  setMockMobileAuthState,
  setMockMobileSpaceStore,
  setMockRouterCanGoBack,
  setTestPlatformOs,
  setTestWindowDimensions,
  waitFor,
} from "./src/test/native.tsx";

installMobileAppTestMocks();

let activeRouteParams = {};
const stableRouter = {
  push: () => {},
  replace: () => {},
  back: () => {},
  canGoBack: () => true,
};
mock.module("expo-router", () => ({
  Link: ({ children }) => children ?? null,
  Stack: Object.assign(() => null, { Screen: () => null }),
  useRouter: () => stableRouter,
  usePathname: () => "/highlights",
  useLocalSearchParams: () => activeRouteParams,
  useFocusEffect: (cb) => {
    React.useEffect(() => cb(), [cb]);
  },
}));
mock.module("@/lib/mobile-media-fs", () => ({
  createExpoMediaFileBackend: () => ({
    mediaFilePath: () => "file:///tmp/cache/m.png",
    ensureSpaceMediaDir: async () => {},
    fileExists: async () => false,
    getFileSize: async () => null,
    readFileBytes: async () => null,
    downloadToPath: async () => {},
    deleteFile: async () => {},
    copyFile: async () => {},
    listFiles: async () => [],
  }),
}));

const { notifyMobileSpaceViewChange, resetMobileSpaceVerificationState } = await import("./src/lib/mobile-space-view.ts");
const { queueAnchoredHighlight, queueOfflineHighlight } = await import("./src/lib/mobile-sync.ts");
const { resetMobileSessionUser } = await import("./src/lib/sync-lifecycle.ts");
const { highlightFlow } = await import("./src/lib/mobile-highlight-actions.ts");
const { MobileThemeProvider } = await import("./src/theme/theme-context.tsx");
const { default: MobileDocumentReaderScreen } = await import("./app/document/[id].tsx");
const { default: MobileProjectDetailScreen } = await import("./app/projects/[id].tsx");
const { default: MobileTodayScreen } = await import("./app/(tabs)/index.tsx");
const { default: MobileHighlightsScreen } = await import("./app/highlights.tsx");

const USER_ID = "user-r8-dedup-matrix";
const SPACE_ID = "11111111-1111-4111-8111-111111111801";
const DOC_ID = "22222222-2222-4222-8222-222222222801";
const SNAP_ID = "33333333-3333-4333-8333-333333333801";
const PROJECT_ID = "66666666-6666-4666-8666-666666666801";
const SERVER_ID = "44444444-4444-4444-8444-444444444801";
const DRAFT_ID = "99999999-9999-4999-8999-999999999801";
const NOW = "2026-12-18T12:00:00.000Z";
const PASSAGE = "Feedback loops stabilize adaptive reading environments.";
const MARKDOWN = "# Heading\\n\\n" + PASSAGE + "\\n\\nSecond paragraph for context.";
const PLAIN = projectMarkdownToReaderText(MARKDOWN).plainText;
const ACTION_LABEL = "Highlight actions for " + PASSAGE.slice(0, 32).trim();

const consoleErrors = [];
const origError = console.error;
console.error = (...args) => {
  consoleErrors.push(args.map((a) => String(a)).join(" "));
};

function assertNoDupKeyWarnings(label) {
  const dups = consoleErrors.filter((e) => /same key|unique "key"/i.test(e));
  if (dups.length > 0) {
    throw new Error(label + " emitted duplicate key warnings: " + JSON.stringify(dups));
  }
}

function rowOf(btn) {
  let el = btn;
  while (el !== null && !(el.textContent ?? "").includes(PASSAGE)) {
    el = el.parentElement;
  }
  return el;
}

function openEditor(btn, value) {
  fireEvent.click(btn);
  fireEvent.click(screen.getByLabelText("Edit note & color"));
  fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
  fireEvent.change(screen.getByLabelText("Highlight note editor raw Markdown"), {
    target: { value },
  });
}

function editorValue() {
  const el = screen.queryByLabelText("Highlight note editor raw Markdown");
  return el !== null && "value" in el ? String(el.value) : null;
}

async function seedBaseStore(opts) {
  resetMobileTestHarness();
  resetMobileSpaceVerificationState();
  resetMobileSessionUser();
  setTestPlatformOs("android");
  setTestWindowDimensions({ width: 390, height: 844 });
  setMockRouterCanGoBack(true);
  setMockMobileAuthState({
    session: { access_token: "tok", user: { id: USER_ID, app_metadata: {} } },
    userEmail: "reader@example.com",
    configured: true,
    loading: false,
  });
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  const start = PLAIN.indexOf(PASSAGE);
  store.applyDelta({
    cursorXid: 5,
    cursorSeq: 5,
    hasMore: false,
    documents: [
      {
        id: DOC_ID,
        spaceId: SPACE_ID,
        kind: "article",
        title: "Adaptive Reader",
        author: "M. Reader",
        canonicalUrl: "https://example.com/a",
        fetchStatus: "ready",
        readingStatus: "inbox",
        brainStatus: "none",
        readingProgress: 0,
        readingProgressUnit: "utf16",
        activeSnapshotId: opts.withSnapshot ? SNAP_ID : null,
        syncSeq: 1,
        deletedAt: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    snapshots: opts.withSnapshot
      ? [
          {
            id: SNAP_ID,
            spaceId: SPACE_ID,
            documentId: DOC_ID,
            markdownContent: MARKDOWN,
            extractedWith: "defuddle",
            contentHash: "h-snap",
            capturedAt: NOW,
            syncSeq: 2,
            deletedAt: null,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ]
      : [],
    highlights: opts.includeExistingServer
      ? [
          {
            id: SERVER_ID,
            spaceId: SPACE_ID,
            documentId: DOC_ID,
            text: PASSAGE,
            note: "Existing thesis",
            color: "amber",
            locationStart: "offset:" + start,
            contentHash: "h-server",
            anchor: opts.withSnapshot
              ? { snapshotId: SNAP_ID, startOffset: start, endOffset: start + PASSAGE.length, exact: PASSAGE }
              : null,
            syncSeq: 3,
            syncXid: 3,
            deletedAt: null,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ]
      : [],
    projects: [
      {
        id: PROJECT_ID,
        spaceId: SPACE_ID,
        name: "Adaptive Project",
        descriptionMarkdown: "",
        status: "active",
        learningPaused: false,
        syncSeq: 4,
        syncXid: 4,
        updatedAt: NOW,
        deletedAt: null,
      },
    ],
    projectItems: opts.includeExistingServer
      ? [
          {
            id: "77777777-7777-4777-8777-777777777801",
            spaceId: SPACE_ID,
            projectId: PROJECT_ID,
            documentId: null,
            highlightId: SERVER_ID,
            noteId: null,
            position: 0,
            syncSeq: 4,
            syncXid: 4,
            createdAt: NOW,
            updatedAt: NOW,
            deletedAt: null,
          },
        ]
      : [],
    notes: [],
    recallCards: [],
    reviewEvents: [],
  });
  setMockMobileSpaceStore(store);
  return store;
}

async function runCase(surface, mode, editOn) {
  const label = surface + ":" + mode + ":" + editOn;
  consoleErrors.length = 0;
  const withSnapshot = surface === "reader_live";
  const store = await seedBaseStore({
    withSnapshot,
    includeExistingServer: mode === "dedup",
  });
  try {
    let draftId = DRAFT_ID;
    if (withSnapshot) {
      const start = PLAIN.indexOf(PASSAGE);
      const created = queueAnchoredHighlight(store, {
        documentId: DOC_ID,
        selection: {
          snapshotId: SNAP_ID,
          plainText: PLAIN,
          startOffset: start,
          endOffset: start + PASSAGE.length,
          exact: PASSAGE,
        },
        color: "amber",
        sessionUserId: USER_ID,
        authorizeSpace: () => SPACE_ID,
      });
      if (!created.ok) throw new Error(label + ": queueAnchoredHighlight failed");
      draftId = created.value.highlightId ?? created.value.outboxId;
    } else {
      queueOfflineHighlight(store, {
        id: DRAFT_ID,
        documentId: DOC_ID,
        text: PASSAGE,
        spaceId: SPACE_ID,
      });
    }
    if (surface === "project") {
      const assigned = await highlightFlow(
        { sessionUserId: USER_ID, getStore: () => store },
        { kind: "assign_project", highlightId: draftId, projectId: PROJECT_ID, mode: "add" },
      );
      if (!assigned.ok) throw new Error(label + ": assign_project failed");
    }

    if (surface === "reader_live" || surface === "reader_offline") {
      activeRouteParams = { id: DOC_ID };
      render(React.createElement(MobileThemeProvider, null, React.createElement(MobileDocumentReaderScreen)));
      if (withSnapshot) {
        await waitFor(() => {
          if (screen.queryByLabelText("Document Highlights") === null) {
            throw new Error("waiting Document Highlights trigger");
          }
        });
        fireEvent.click(screen.getByLabelText("Document Highlights"));
      }
    } else if (surface === "project") {
      activeRouteParams = { id: PROJECT_ID };
      render(React.createElement(MobileThemeProvider, null, React.createElement(MobileProjectDetailScreen)));
    } else if (surface === "today") {
      activeRouteParams = {};
      render(React.createElement(MobileThemeProvider, null, React.createElement(MobileTodayScreen)));
    } else {
      activeRouteParams = {};
      render(React.createElement(MobileThemeProvider, null, React.createElement(MobileHighlightsScreen)));
    }

    if (mode === "lost_ack") {
      await flushOutbox({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "tok",
        nowIso: "2026-12-18T12:20:00.000Z",
        fetchFn: async () => {
          throw new TypeError("Network request failed");
        },
      });
      const start = PLAIN.indexOf(PASSAGE);
      store.applyDelta({
        cursorXid: 40,
        cursorSeq: 40,
        hasMore: false,
        documents: [],
        snapshots: [],
        highlights: [
          {
            id: SERVER_ID,
            spaceId: SPACE_ID,
            documentId: DOC_ID,
            text: PASSAGE,
            note: "Existing thesis",
            color: "amber",
            locationStart: "offset:" + start,
            contentHash: "h-server-pull",
            anchor: withSnapshot
              ? { snapshotId: SNAP_ID, startOffset: start, endOffset: start + PASSAGE.length, exact: PASSAGE }
              : null,
            syncSeq: 40,
            syncXid: 40,
            deletedAt: null,
            createdAt: NOW,
            updatedAt: "2026-12-18T12:20:00.000Z",
          },
        ],
        projects: [],
        projectItems:
          surface === "project"
            ? [
                {
                  id: "77777777-7777-4777-8777-777777777840",
                  spaceId: SPACE_ID,
                  projectId: PROJECT_ID,
                  documentId: null,
                  highlightId: SERVER_ID,
                  noteId: null,
                  position: 0,
                  syncSeq: 41,
                  syncXid: 41,
                  createdAt: NOW,
                  updatedAt: NOW,
                  deletedAt: null,
                },
              ]
            : [],
        notes: [],
        recallCards: [],
        reviewEvents: [],
      });
      act(() => {
        notifyMobileSpaceViewChange();
      });
    }

    await waitFor(() => {
      if (screen.queryAllByLabelText(ACTION_LABEL).length < 2) {
        throw new Error(label + ": waiting for coexisting server and draft rows");
      }
    });

    const buttons = screen.getAllByLabelText(ACTION_LABEL);
    const serverBtn = buttons.find((b) => (rowOf(b)?.textContent ?? "").includes("Existing thesis"));
    const draftBtn = buttons.find((b) => !(rowOf(b)?.textContent ?? "").includes("Existing thesis"));
    if (serverBtn === undefined || draftBtn === undefined) {
      throw new Error(label + ": missing server or draft trigger");
    }

    const expectedText = "unsaved-" + label;
    openEditor(editOn === "server" ? serverBtn : draftBtn, expectedText);

    const flushRes = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "tok",
      nowIso: "2026-12-19T12:30:00.000Z",
      fetchFn: async (_url, init) => {
        const parsed = SyncPushInputSchema.parse(JSON.parse(String(init?.body ?? "{}")));
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) =>
              op.kind === "highlight.create"
                ? {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "applied",
                    replayed: mode === "lost_ack",
                    entityId: SERVER_ID,
                    ...(mode === "dedup" ? { deduplicated: true } : {}),
                    serverRecord: {
                      id: SERVER_ID,
                      documentId: DOC_ID,
                      text: PASSAGE,
                      note: "Existing thesis",
                      color: "amber",
                      anchor: op.anchor ?? null,
                      syncSeq: mode === "dedup" ? 3 : 40,
                      syncXid: mode === "dedup" ? 3 : 40,
                      updatedAt: NOW,
                    },
                  }
                : {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "applied",
                    replayed: mode === "lost_ack",
                  },
            ),
          }),
          { status: 200 },
        );
      },
    });
    if (flushRes.failedCount !== 0) {
      throw new Error(label + ": flush failed " + JSON.stringify(flushRes));
    }
    act(() => {
      notifyMobileSpaceViewChange();
    });
    await waitFor(() => {
      if (screen.queryAllByLabelText(ACTION_LABEL).length !== 1) {
        throw new Error(label + ": expected collapsed single row, got " + screen.queryAllByLabelText(ACTION_LABEL).length);
      }
    });

    const actualValue = editorValue();
    if (actualValue !== expectedText) {
      throw new Error(label + ": editor lost unsaved text, got " + JSON.stringify(actualValue));
    }
    assertNoDupKeyWarnings(label);
  } finally {
    cleanup();
    store.close();
  }
}

${casesCode}

console.error = origError;
console.log(${JSON.stringify(okMarker)});
`;
    const proc = Bun.spawnSync(["bun", "-e", script], {
      cwd: mobileRoot,
      env: process.env,
    });
    const stdout = proc.stdout.toString();
    const stderr = proc.stderr.toString();
    expect({ exitCode: proc.exitCode, stdout, stderr }).toEqual({
      exitCode: 0,
      stdout: expect.stringContaining(okMarker),
      stderr: expect.any(String),
    });
  }

  test.each([
    ["reader_live", "dedup"],
    ["reader_offline", "dedup"],
    ["reader_live", "lost_ack"],
  ])(
    "preserves server and draft editors when coexisting rows collapse in %s via %s",
    (surface, mode) => {
      checkCoexistingEditors(
        `
const surface = ${JSON.stringify(surface)};
const mode = ${JSON.stringify(mode)};
await runCase(surface, mode, "server");
await runCase(surface, mode, "draft");
`,
        "COEXISTING_READER_EDITORS_OK",
      );
    },
  );

  test("preserves the open Reader editor when the Highlight ID resolver throws", () => {
    checkCoexistingEditors(
      `
{
  consoleErrors.length = 0;
  const store = await seedBaseStore({ withSnapshot: true, includeExistingServer: true });
  try {
    let throwResolve = false;
    const proxied = new Proxy(store, {
      get(target, prop) {
        if (prop === "resolveCreatedHighlightId") {
          return (spaceId, draftId) => {
            if (throwResolve) throw new Error("resolver boom");
            return target.resolveCreatedHighlightId(spaceId, draftId);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    setMockMobileSpaceStore(proxied);
    activeRouteParams = { id: DOC_ID };
    render(React.createElement(MobileThemeProvider, null, React.createElement(MobileDocumentReaderScreen)));
    await waitFor(() => {
      if (getActiveMockWebView() === null) throw new Error("waiting webview");
    });
    fireEvent.click(screen.getByLabelText("Document Highlights"));
    await waitFor(() => {
      if (screen.queryAllByLabelText(ACTION_LABEL).length === 0) throw new Error("waiting row");
    });
    openEditor(screen.getAllByLabelText(ACTION_LABEL)[0], "k12-survives");
    throwResolve = true;
    await act(async () => {
      notifyMobileSpaceViewChange();
    });
    if (editorValue() !== "k12-survives") {
      throw new Error("k12: editor did not survive throwing resolver");
    }
  } finally {
    cleanup();
    store.close();
  }
}
`,
      "COEXISTING_READER_EDITORS_OK",
    );
  });

  test.each(["project", "today", "highlights"])(
    "preserves server and draft editors when coexisting rows collapse in %s",
    (surface) => {
      checkCoexistingEditors(
        `
const surface = ${JSON.stringify(surface)};
await runCase(surface, "dedup", "server");
await runCase(surface, "dedup", "draft");
if (surface !== "highlights") await runCase(surface, "lost_ack", "server");
`,
        "COEXISTING_LIST_EDITORS_OK",
      );
    },
  );

  test("blocks deleting or removing Projects from an existing server Highlight when a menu or picker opened on draft D collapses via deduplicated ack", () => {
    const mobileRoot = new URL("../..", import.meta.url).pathname;
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { projectMarkdownToReaderText, SyncPushInputSchema } from "@almetia/schemas";
import { createLocalSpaceStore, flushOutbox, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  act,
  cleanup,
  fireEvent,
  getActiveMockWebView,
  installMobileAppTestMocks,
  render,
  resetMobileTestHarness,
  screen,
  setMockMobileAuthState,
  setMockMobileSpaceStore,
  setMockRouterCanGoBack,
  setTestPlatformOs,
  setTestWindowDimensions,
  waitFor,
} from "./src/test/native.tsx";

installMobileAppTestMocks();

let activeRouteParams = {};
const stableRouter = {
  push: () => {},
  replace: () => {},
  back: () => {},
  canGoBack: () => true,
};
mock.module("expo-router", () => ({
  Link: ({ children }) => children ?? null,
  Stack: Object.assign(() => null, { Screen: () => null }),
  useRouter: () => stableRouter,
  usePathname: () => "/document/doc",
  useLocalSearchParams: () => activeRouteParams,
  useFocusEffect: (cb) => {
    React.useEffect(() => cb(), [cb]);
  },
}));
mock.module("@/lib/mobile-media-fs", () => ({
  createExpoMediaFileBackend: () => ({
    mediaFilePath: () => "file:///tmp/cache/m.png",
    ensureSpaceMediaDir: async () => {},
    fileExists: async () => false,
    getFileSize: async () => null,
    readFileBytes: async () => null,
    downloadToPath: async () => {},
    deleteFile: async () => {},
    copyFile: async () => {},
    listFiles: async () => [],
  }),
}));

const { notifyMobileSpaceViewChange, resetMobileSpaceVerificationState } = await import("./src/lib/mobile-space-view.ts");
const { queueAnchoredHighlight, queueOfflineHighlight } = await import("./src/lib/mobile-sync.ts");
const { resetMobileSessionUser } = await import("./src/lib/sync-lifecycle.ts");
const { MobileThemeProvider } = await import("./src/theme/theme-context.tsx");
const { default: MobileDocumentReaderScreen } = await import("./app/document/[id].tsx");

const USER_ID = "user-r9-dedup-guard";
const SPACE_ID = "11111111-1111-4111-8111-111111111901";
const DOC_ID = "22222222-2222-4222-8222-222222222901";
const SNAP_ID = "33333333-3333-4333-8333-333333333901";
const PROJECT_ID = "66666666-6666-4666-8666-666666666901";
const SERVER_ID = "44444444-4444-4444-8444-444444444901";
const SERVER_ID_2 = "44444444-4444-4444-8444-444444444902";
const NOW = "2026-12-18T12:00:00.000Z";
const P1 = "Feedback loops stabilize adaptive reading environments.";
const P2 = "Second independent draft passage for normal promotion delete.";
const MARKDOWN = "# Heading\\n\\n" + P1 + "\\n\\n" + P2;
const PLAIN = projectMarkdownToReaderText(MARKDOWN).plainText;

async function setupReader(withSnapshot, drafts) {
  resetMobileTestHarness();
  resetMobileSpaceVerificationState();
  resetMobileSessionUser();
  setTestPlatformOs("android");
  setTestWindowDimensions({ width: 390, height: 844 });
  setMockRouterCanGoBack(true);
  setMockMobileAuthState({
    session: { access_token: "tok", user: { id: USER_ID, app_metadata: {} } },
    userEmail: "reader@example.com",
    configured: true,
    loading: false,
  });
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  const start = PLAIN.indexOf(P1);
  store.applyDelta({
    cursorXid: 5,
    cursorSeq: 5,
    hasMore: false,
    documents: [
      {
        id: DOC_ID,
        spaceId: SPACE_ID,
        kind: "article",
        title: "Adaptive Reader",
        author: "M. Reader",
        canonicalUrl: "https://example.com/a",
        fetchStatus: "ready",
        readingStatus: "inbox",
        brainStatus: "none",
        readingProgress: 0,
        readingProgressUnit: "utf16",
        activeSnapshotId: withSnapshot ? SNAP_ID : null,
        syncSeq: 1,
        deletedAt: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    snapshots: withSnapshot
      ? [
          {
            id: SNAP_ID,
            spaceId: SPACE_ID,
            documentId: DOC_ID,
            markdownContent: MARKDOWN,
            extractedWith: "defuddle",
            contentHash: "h-snap",
            capturedAt: NOW,
            syncSeq: 2,
            deletedAt: null,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ]
      : [],
    highlights: [
      {
        id: SERVER_ID,
        spaceId: SPACE_ID,
        documentId: DOC_ID,
        text: P1,
        note: "Existing thesis",
        color: "amber",
        locationStart: "offset:" + start,
        contentHash: "h-s1",
        anchor: withSnapshot
          ? { snapshotId: SNAP_ID, startOffset: start, endOffset: start + P1.length, exact: P1 }
          : null,
        syncSeq: 3,
        syncXid: 3,
        deletedAt: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    projects: [
      {
        id: PROJECT_ID,
        spaceId: SPACE_ID,
        name: "Reading Craft",
        descriptionMarkdown: "",
        status: "active",
        learningPaused: false,
        syncSeq: 4,
        syncXid: 4,
        updatedAt: NOW,
        deletedAt: null,
      },
    ],
    projectItems: [
      {
        id: "77777777-7777-4777-8777-777777777901",
        spaceId: SPACE_ID,
        projectId: PROJECT_ID,
        documentId: null,
        highlightId: SERVER_ID,
        noteId: null,
        position: 0,
        syncSeq: 4,
        syncXid: 4,
        createdAt: NOW,
        updatedAt: NOW,
        deletedAt: null,
      },
    ],
    notes: [],
    recallCards: [],
    reviewEvents: [],
  });
  setMockMobileSpaceStore(store);

  const draftIds = [];
  for (let i = 0; i < drafts.length; i += 1) {
    const text = drafts[i];
    const s = PLAIN.indexOf(text);
    if (withSnapshot) {
      const created = queueAnchoredHighlight(store, {
        documentId: DOC_ID,
        selection: { snapshotId: SNAP_ID, plainText: PLAIN, startOffset: s, endOffset: s + text.length, exact: text },
        color: "amber",
        sessionUserId: USER_ID,
        authorizeSpace: () => SPACE_ID,
      });
      if (!created.ok) throw new Error("queueAnchoredHighlight failed");
      draftIds.push(created.value.highlightId ?? created.value.outboxId);
    } else {
      const id = "99999999-9999-4999-8999-99999999990" + String(i + 1);
      queueOfflineHighlight(store, { id, documentId: DOC_ID, text, spaceId: SPACE_ID });
      draftIds.push(id);
    }
  }

  activeRouteParams = { id: DOC_ID };
  render(React.createElement(MobileThemeProvider, null, React.createElement(MobileDocumentReaderScreen)));
  if (withSnapshot) {
    await waitFor(() => {
      if (getActiveMockWebView() === null) throw new Error("waiting webview");
    });
    fireEvent.click(screen.getByLabelText("Document Highlights"));
  }
  await waitFor(() => {
    const rows = document.querySelectorAll("[data-testid^='reader-highlight-row-']");
    if (rows.length < 1 + drafts.length) throw new Error("waiting rows");
  });
  return { store, draftIds };
}

function clickRowMenu(rowId, text) {
  const row = document.querySelector("[data-testid='reader-highlight-row-" + rowId + "']");
  if (row === null) throw new Error("missing row " + rowId);
  const btn = row.querySelector("[aria-label='Highlight actions for " + text.slice(0, 32).trim() + "']");
  if (btn === null) throw new Error("missing trigger in row " + rowId);
  fireEvent.click(btn);
}

async function flushAck(store, serverId, text, deduplicated) {
  const report = await flushOutbox({
    store,
    spaceId: SPACE_ID,
    apiBaseUrl: "http://api.local",
    authToken: "tok",
    nowIso: "2026-12-18T12:30:00.000Z",
    fetchFn: async (_url, init) => {
      const parsed = SyncPushInputSchema.parse(JSON.parse(String(init?.body ?? "{}")));
      return new Response(
        JSON.stringify({
          results: parsed.ops.map((op) => ({
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "applied",
            replayed: false,
            entityId: serverId,
            ...(deduplicated ? { deduplicated: true } : {}),
            serverRecord: {
              id: serverId,
              documentId: DOC_ID,
              text,
              note: deduplicated ? "Existing thesis" : null,
              color: "amber",
              anchor: op.kind === "highlight.create" ? (op.anchor ?? null) : null,
              syncSeq: deduplicated ? 3 : 40,
              syncXid: deduplicated ? 3 : 40,
              updatedAt: NOW,
            },
          })),
        }),
        { status: 200 },
      );
    },
  });
  if (report.failedCount !== 0) throw new Error("flush failed: " + JSON.stringify(report));
  act(() => {
    notifyMobileSpaceViewChange();
  });
  await new Promise((r) => setTimeout(r, 50));
}

for (const withSnapshot of [true, false]) {
  const mode = withSnapshot ? "live" : "offline";
  const { store, draftIds } = await setupReader(withSnapshot, [P1]);
  try {
    clickRowMenu(draftIds[0], P1);
    await flushAck(store, SERVER_ID, P1, true);
    fireEvent.click(screen.getByLabelText("Delete Highlight"));
    await new Promise((r) => setTimeout(r, 50));
    const deletes = store.listOutbox({ spaceId: SPACE_ID, status: "queued" }).filter((r) => r.kind === "removal.confirm" || r.kind === "highlight.delete");
    if (deletes.length !== 0) {
      throw new Error(mode + ": dedup menu delete bypassed OPS-9 guard and queued highlight.delete");
    }
    if (store.getHighlightById(SERVER_ID, SPACE_ID) === null) {
      throw new Error(mode + ": existing server Highlight S was removed");
    }
    if (screen.queryByText("This capture matched an existing Highlight. Open the synced Highlight to delete it.") === null) {
      throw new Error(mode + ": missing deduplicated delete conflict notice");
    }
    // Control: opening the menu directly on S deletes S and Undo restores it.
    clickRowMenu(SERVER_ID, P1);
    fireEvent.click(screen.getByLabelText("Delete Highlight"));
    fireEvent.click(screen.getByLabelText("Confirm Delete Highlight"));
    await waitFor(() => {
      if (screen.queryByLabelText("Undo delete Highlight") === null) throw new Error("waiting undo");
    });
    const serverDeletes = store.listOutbox({ spaceId: SPACE_ID, status: "queued" }).filter((r) => r.kind === "removal.confirm" || r.kind === "highlight.delete");
    if (serverDeletes.length !== 1) {
      throw new Error(mode + ": expected direct S delete to queue 1 op");
    }
    fireEvent.click(screen.getByLabelText("Undo delete Highlight"));
    await waitFor(() => {
      const remaining = store.listOutbox({ spaceId: SPACE_ID, status: "queued" }).filter((r) => r.kind === "removal.confirm" || r.kind === "highlight.delete");
      if (remaining.length !== 0) throw new Error("waiting undo cleanup");
    });
  } finally {
    cleanup();
    store.close();
  }
}

// Assign-to-Project picker opened on draft D refuses removing S from a Project after dedup collapse.
{
  const { store, draftIds } = await setupReader(true, [P1]);
  try {
    clickRowMenu(draftIds[0], P1);
    fireEvent.click(screen.getByLabelText("Assign to Project"));
    await flushAck(store, SERVER_ID, P1, true);
    fireEvent.click(screen.getByLabelText("Remove from Project Reading Craft"));
    await new Promise((r) => setTimeout(r, 50));
    const removals = store.listOutbox({ spaceId: SPACE_ID, status: "queued" }).filter((r) => r.kind === "project.items.remove");
    if (removals.length !== 0) {
      throw new Error("dedup project picker queued project.items.remove for S");
    }
    if (screen.queryByText("This capture matched an existing Highlight. Open the synced Highlight to remove it from a Project.") === null) {
      throw new Error("missing dedup project removal conflict notice");
    }
  } finally {
    cleanup();
    store.close();
  }
}

// Control: non-deduplicated promotion allows deleting the promoted server Highlight and Undo targets S2.
{
  const { store, draftIds } = await setupReader(true, [P2]);
  try {
    clickRowMenu(draftIds[0], P2);
    await flushAck(store, SERVER_ID_2, P2, false);
    fireEvent.click(screen.getByLabelText("Delete Highlight"));
    fireEvent.click(screen.getByLabelText("Confirm Delete Highlight"));
    await waitFor(() => {
      if (screen.queryByLabelText("Undo delete Highlight") === null) throw new Error("waiting undo");
    });
    const deletes = store.listOutbox({ spaceId: SPACE_ID, status: "queued" }).filter((r) => r.kind === "removal.confirm" || r.kind === "highlight.delete");
    if (deletes.length !== 1 || JSON.parse(deletes[0].payload_json).action.highlightId !== SERVER_ID_2) {
      throw new Error("expected promoted delete to target S2");
    }
    fireEvent.click(screen.getByLabelText("Undo delete Highlight"));
    await waitFor(() => {
      const remaining = store.listOutbox({ spaceId: SPACE_ID, status: "queued" }).filter((r) => r.kind === "removal.confirm" || r.kind === "highlight.delete");
      if (remaining.length !== 0) throw new Error("waiting undo cleanup for S2");
    });
  } finally {
    cleanup();
    store.close();
  }
}

console.log("DEDUP_MENU_AND_PROJECT_GUARD_OK");
`;
    const proc = Bun.spawnSync(["bun", "-e", script], {
      cwd: mobileRoot,
      env: process.env,
    });
    const stdout = proc.stdout.toString();
    const stderr = proc.stderr.toString();
    expect({ exitCode: proc.exitCode, stdout, stderr }).toEqual({
      exitCode: 0,
      stdout: expect.stringContaining("DEDUP_MENU_AND_PROJECT_GUARD_OK"),
      stderr: expect.any(String),
    });
  });

  test("keeps open Highlight editor alive on Today when a row falls past the 5 recent Highlights via dedup onto an older Highlight or a newer incoming Highlight", () => {
    const mobileRoot = new URL("../..", import.meta.url).pathname;
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { SyncPushInputSchema } from "@almetia/schemas";
import { createLocalSpaceStore, flushOutbox, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  act,
  cleanup,
  fireEvent,
  installMobileAppTestMocks,
  render,
  resetMobileTestHarness,
  screen,
  setMockMobileAuthState,
  setMockMobileSpaceStore,
  setTestPlatformOs,
  setTestWindowDimensions,
  waitFor,
} from "./src/test/native.tsx";

installMobileAppTestMocks();

const stableRouter = {
  push: () => {},
  replace: () => {},
  back: () => {},
  canGoBack: () => true,
};
mock.module("expo-router", () => ({
  Link: ({ children }) => children ?? null,
  Stack: Object.assign(() => null, { Screen: () => null }),
  useRouter: () => stableRouter,
  usePathname: () => "/",
  useLocalSearchParams: () => ({}),
  useFocusEffect: (cb) => {
    React.useEffect(() => cb(), [cb]);
  },
}));
mock.module("@/lib/mobile-media-fs", () => ({
  createExpoMediaFileBackend: () => ({
    mediaFilePath: () => "file:///tmp/cache/m.png",
    ensureSpaceMediaDir: async () => {},
    fileExists: async () => false,
    getFileSize: async () => null,
    readFileBytes: async () => null,
    downloadToPath: async () => {},
    deleteFile: async () => {},
    copyFile: async () => {},
    listFiles: async () => [],
  }),
}));

const { notifyMobileSpaceViewChange, resetMobileSpaceVerificationState } = await import("./src/lib/mobile-space-view.ts");
const { queueOfflineHighlight } = await import("./src/lib/mobile-sync.ts");
const { resetMobileSessionUser } = await import("./src/lib/sync-lifecycle.ts");
const { MobileThemeProvider } = await import("./src/theme/theme-context.tsx");
const { default: MobileTodayScreen } = await import("./app/(tabs)/index.tsx");

const USER_ID = "user-r9-today-evict";
const SPACE_ID = "11111111-1111-4111-8111-111111111910";
const DOC_ID = "22222222-2222-4222-8222-222222222910";
const OLD_S_ID = "44444444-4444-4444-8444-444444444910";
const DRAFT_ID = "99999999-9999-4999-8999-999999999910";
const OLD_PASSAGE = "Older archived passage outside the five most recent Highlights.";

function recentActionTriggerCount() {
  return document.querySelectorAll("[aria-label^='Highlight actions for ']").length;
}

function editorValue() {
  const el = screen.queryByLabelText("Highlight note editor raw Markdown");
  return el !== null && "value" in el ? String(el.value) : null;
}

async function seedStore(includeDraft) {
  resetMobileTestHarness();
  resetMobileSpaceVerificationState();
  resetMobileSessionUser();
  setTestPlatformOs("android");
  setTestWindowDimensions({ width: 390, height: 844 });
  setMockMobileAuthState({
    session: { access_token: "tok", user: { id: USER_ID, app_metadata: {} } },
    userEmail: "reader@example.com",
    configured: true,
    loading: false,
  });
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  const highlights = [
    {
      id: OLD_S_ID,
      spaceId: SPACE_ID,
      documentId: DOC_ID,
      text: OLD_PASSAGE,
      note: null,
      color: "amber",
      locationStart: null,
      contentHash: "h-old-s",
      anchor: null,
      syncSeq: 3,
      syncXid: 3,
      deletedAt: null,
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
    },
  ];
  for (let i = 1; i <= 6; i += 1) {
    highlights.push({
      id: "44444444-4444-4444-8444-44444444491" + String(i),
      spaceId: SPACE_ID,
      documentId: DOC_ID,
      text: "Newer recent passage number " + String(i) + " on Today screen.",
      note: null,
      color: "amber",
      locationStart: null,
      contentHash: "h-new-" + String(i),
      anchor: null,
      syncSeq: 10 + i,
      syncXid: 10 + i,
      deletedAt: null,
      createdAt: "2026-12-1" + String(i) + "T10:00:00.000Z",
      updatedAt: "2026-12-1" + String(i) + "T10:00:00.000Z",
    });
  }
  store.applyDelta({
    cursorXid: 20,
    cursorSeq: 20,
    hasMore: false,
    documents: [
      {
        id: DOC_ID,
        spaceId: SPACE_ID,
        kind: "article",
        title: "Today Reading",
        author: "M. Reader",
        canonicalUrl: "https://example.com/t",
        fetchStatus: "ready",
        readingStatus: "inbox",
        brainStatus: "none",
        readingProgress: 0,
        readingProgressUnit: "utf16",
        activeSnapshotId: null,
        syncSeq: 1,
        deletedAt: null,
        createdAt: "2026-12-01T09:00:00.000Z",
        updatedAt: "2026-12-01T09:00:00.000Z",
      },
    ],
    snapshots: [],
    highlights,
    projects: [],
    projectItems: [],
    notes: [],
    recallCards: [],
    reviewEvents: [],
  });
  setMockMobileSpaceStore(store);
  if (includeDraft) {
    queueOfflineHighlight(store, {
      id: DRAFT_ID,
      documentId: DOC_ID,
      text: OLD_PASSAGE,
      spaceId: SPACE_ID,
    });
  }
  render(React.createElement(MobileThemeProvider, null, React.createElement(MobileTodayScreen)));
  await waitFor(() => {
    if (recentActionTriggerCount() < 5) throw new Error("waiting for 5 recent Highlights");
  });
  return store;
}

// Steps A: draft D dedups onto older server Highlight S outside the 5 most recent items.
{
  const store = await seedStore(true);
  try {
    const label = "Highlight actions for " + OLD_PASSAGE.slice(0, 32).trim();
    fireEvent.click(screen.getByLabelText(label));
    fireEvent.click(screen.getByLabelText("Edit note & color"));
    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    fireEvent.change(screen.getByLabelText("Highlight note editor raw Markdown"), {
      target: { value: "today steps-a unsaved" },
    });

    const flushRes = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "tok",
      nowIso: "2026-12-18T12:30:00.000Z",
      fetchFn: async (_url, init) => {
        const parsed = SyncPushInputSchema.parse(JSON.parse(String(init?.body ?? "{}")));
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => ({
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
              entityId: OLD_S_ID,
              deduplicated: true,
              serverRecord: {
                id: OLD_S_ID,
                documentId: DOC_ID,
                text: OLD_PASSAGE,
                note: null,
                color: "amber",
                anchor: null,
                syncSeq: 3,
                syncXid: 3,
                updatedAt: "2026-12-01T10:00:00.000Z",
              },
            })),
          }),
          { status: 200 },
        );
      },
    });
    if (flushRes.failedCount !== 0) throw new Error("Steps A flush failed");
    act(() => {
      notifyMobileSpaceViewChange();
    });
    await new Promise((r) => setTimeout(r, 50));

    if (editorValue() !== "today steps-a unsaved") {
      throw new Error("Steps A lost open editor on Today, got " + JSON.stringify(editorValue()));
    }
    fireEvent.click(screen.getByLabelText("Save Highlight edit"));
    await waitFor(() => {
      const updates = store.listOutbox({ spaceId: SPACE_ID, status: "queued" }).filter((r) => r.kind === "highlight.update");
      if (updates.length !== 1) throw new Error("waiting Steps A save");
    });
    const queued = store.listOutbox({ spaceId: SPACE_ID, status: "queued" }).find((r) => r.kind === "highlight.update");
    const payload = JSON.parse(queued.payload_json);
    if (payload.id !== OLD_S_ID || payload.note !== "today steps-a unsaved" || payload.baseSyncSeq !== 3) {
      throw new Error("Steps A wrong payload: " + JSON.stringify(payload));
    }
    await waitFor(() => {
      if (recentActionTriggerCount() !== 5) throw new Error("expected Today to return to 5 recent rows after save");
    });
  } finally {
    cleanup();
    store.close();
  }
}

// Steps B: 5th Today row is bumped to 6th when a newer Highlight arrives via delta pull.
{
  const store = await seedStore(false);
  try {
    const fifthText = "Newer recent passage number 2 on Today screen.";
    const fifthLabel = "Highlight actions for " + fifthText.slice(0, 32).trim();
    fireEvent.click(screen.getByLabelText(fifthLabel));
    fireEvent.click(screen.getByLabelText("Edit note & color"));
    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    fireEvent.change(screen.getByLabelText("Highlight note editor raw Markdown"), {
      target: { value: "today steps-b unsaved" },
    });

    store.applyDelta({
      cursorXid: 30,
      cursorSeq: 30,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: "44444444-4444-4444-8444-444444444999",
          spaceId: SPACE_ID,
          documentId: DOC_ID,
          text: "Brand new synced passage pushing the fifth row down.",
          note: null,
          color: "amber",
          locationStart: null,
          contentHash: "h-newest",
          anchor: null,
          syncSeq: 30,
          syncXid: 30,
          deletedAt: null,
          createdAt: "2026-12-19T12:00:00.000Z",
          updatedAt: "2026-12-19T12:00:00.000Z",
        },
      ],
      projects: [],
      projectItems: [],
      notes: [],
      recallCards: [],
      reviewEvents: [],
    });
    act(() => {
      notifyMobileSpaceViewChange();
    });
    await new Promise((r) => setTimeout(r, 50));

    if (editorValue() !== "today steps-b unsaved") {
      throw new Error("Steps B lost open editor on Today, got " + JSON.stringify(editorValue()));
    }
    fireEvent.click(screen.getByLabelText("Cancel Highlight edit"));
    await waitFor(() => {
      if (recentActionTriggerCount() !== 5) {
        throw new Error("expected Today to collapse back to 5 rows after Cancel, got " + recentActionTriggerCount());
      }
    });
  } finally {
    cleanup();
    store.close();
  }
}

console.log("TODAY_PINNED_ACTIVE_EDITOR_OK");
`;
    const proc = Bun.spawnSync(["bun", "-e", script], {
      cwd: mobileRoot,
      env: process.env,
    });
    const stdout = proc.stdout.toString();
    const stderr = proc.stderr.toString();
    expect({ exitCode: proc.exitCode, stdout, stderr }).toEqual({
      exitCode: 0,
      stdout: expect.stringContaining("TODAY_PINNED_ACTIVE_EDITOR_OK"),
      stderr: expect.any(String),
    });
  });

  test("preserves active draft tracking across Project detail route id changes and isolates per-item resolver throws", () => {
    const mobileRoot = new URL("../..", import.meta.url).pathname;
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { SyncPushInputSchema } from "@almetia/schemas";
import { createLocalSpaceStore, flushOutbox, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  act,
  cleanup,
  fireEvent,
  installMobileAppTestMocks,
  render,
  resetMobileTestHarness,
  screen,
  setMockMobileAuthState,
  setMockMobileSpaceStore,
  setTestPlatformOs,
  setTestWindowDimensions,
  waitFor,
} from "./src/test/native.tsx";

installMobileAppTestMocks();

let activeRouteParams = {};
const stableRouter = {
  push: () => {},
  replace: () => {},
  back: () => {},
  canGoBack: () => true,
};
mock.module("expo-router", () => ({
  Link: ({ children }) => children ?? null,
  Stack: Object.assign(() => null, { Screen: () => null }),
  useRouter: () => stableRouter,
  usePathname: () => "/projects/p",
  useLocalSearchParams: () => activeRouteParams,
  useFocusEffect: (cb) => {
    React.useEffect(() => cb(), [cb]);
  },
}));
mock.module("@/lib/mobile-media-fs", () => ({
  createExpoMediaFileBackend: () => ({
    mediaFilePath: () => "file:///tmp/cache/m.png",
    ensureSpaceMediaDir: async () => {},
    fileExists: async () => false,
    getFileSize: async () => null,
    readFileBytes: async () => null,
    downloadToPath: async () => {},
    deleteFile: async () => {},
    copyFile: async () => {},
    listFiles: async () => [],
  }),
}));

const { notifyMobileSpaceViewChange, resetMobileSpaceVerificationState } = await import("./src/lib/mobile-space-view.ts");
const { queueOfflineHighlight } = await import("./src/lib/mobile-sync.ts");
const { resetMobileSessionUser } = await import("./src/lib/sync-lifecycle.ts");
const { highlightFlow } = await import("./src/lib/mobile-highlight-actions.ts");
const { MobileThemeProvider } = await import("./src/theme/theme-context.tsx");
const { default: MobileProjectDetailScreen } = await import("./app/projects/[id].tsx");

const USER_ID = "user-r9-p3-project-reset";
const SPACE_ID = "11111111-1111-4111-8111-111111111920";
const DOC_ID = "22222222-2222-4222-8222-222222222920";
const PROJECT_A = "66666666-6666-4666-8666-666666666921";
const PROJECT_B = "66666666-6666-4666-8666-666666666922";
const SERVER_ID = "44444444-4444-4444-8444-444444444921";
const OTHER_SERVER_ID = "44444444-4444-4444-8444-444444444922";
const DRAFT_ID = "99999999-9999-4999-8999-999999999921";
const NOW = "2026-12-18T12:00:00.000Z";
const PASSAGE = "Shared passage present across both Projects.";
const ACTION_LABEL = "Highlight actions for " + PASSAGE.slice(0, 32).trim();

function rowOf(btn) {
  let el = btn;
  while (el !== null && !(el.textContent ?? "").includes(PASSAGE)) {
    el = el.parentElement;
  }
  return el;
}

resetMobileTestHarness();
resetMobileSpaceVerificationState();
resetMobileSessionUser();
setTestPlatformOs("android");
setTestWindowDimensions({ width: 390, height: 844 });
setMockMobileAuthState({
  session: { access_token: "tok", user: { id: USER_ID, app_metadata: {} } },
  userEmail: "reader@example.com",
  configured: true,
  loading: false,
});

const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);
store.applyDelta({
  cursorXid: 5,
  cursorSeq: 5,
  hasMore: false,
  documents: [
    {
      id: DOC_ID,
      spaceId: SPACE_ID,
      kind: "article",
      title: "Project Doc",
      author: "M. Reader",
      canonicalUrl: "https://example.com/p",
      fetchStatus: "ready",
      readingStatus: "inbox",
      brainStatus: "none",
      readingProgress: 0,
      readingProgressUnit: "utf16",
      activeSnapshotId: null,
      syncSeq: 1,
      deletedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    },
  ],
  snapshots: [],
  highlights: [
    {
      id: OTHER_SERVER_ID,
      spaceId: SPACE_ID,
      documentId: DOC_ID,
      text: "Unrelated Highlight whose lookup throws during sync.",
      note: null,
      color: "amber",
      locationStart: null,
      contentHash: "h-other",
      anchor: null,
      syncSeq: 2,
      syncXid: 2,
      deletedAt: null,
      createdAt: NOW,
      updatedAt: "2026-12-18T12:05:00.000Z",
    },
    {
      id: SERVER_ID,
      spaceId: SPACE_ID,
      documentId: DOC_ID,
      text: PASSAGE,
      note: "Existing thesis",
      color: "amber",
      locationStart: null,
      contentHash: "h-s",
      anchor: null,
      syncSeq: 3,
      syncXid: 3,
      deletedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    },
  ],
  projects: [
    {
      id: PROJECT_A,
      spaceId: SPACE_ID,
      name: "Project Alpha",
      descriptionMarkdown: "",
      status: "active",
      learningPaused: false,
      syncSeq: 4,
      syncXid: 4,
      updatedAt: NOW,
      deletedAt: null,
    },
    {
      id: PROJECT_B,
      spaceId: SPACE_ID,
      name: "Project Beta",
      descriptionMarkdown: "",
      status: "active",
      learningPaused: false,
      syncSeq: 5,
      syncXid: 5,
      updatedAt: NOW,
      deletedAt: null,
    },
  ],
  projectItems: [
    {
      id: "77777777-7777-4777-8777-777777777921",
      spaceId: SPACE_ID,
      projectId: PROJECT_A,
      documentId: null,
      highlightId: SERVER_ID,
      noteId: null,
      position: 0,
      syncSeq: 4,
      syncXid: 4,
      createdAt: NOW,
      updatedAt: NOW,
      deletedAt: null,
    },
    {
      id: "77777777-7777-4777-8777-777777777922",
      spaceId: SPACE_ID,
      projectId: PROJECT_B,
      documentId: null,
      highlightId: OTHER_SERVER_ID,
      noteId: null,
      position: 0,
      syncSeq: 5,
      syncXid: 5,
      createdAt: NOW,
      updatedAt: NOW,
      deletedAt: null,
    },
    {
      id: "77777777-7777-4777-8777-777777777923",
      spaceId: SPACE_ID,
      projectId: PROJECT_B,
      documentId: null,
      highlightId: SERVER_ID,
      noteId: null,
      position: 1,
      syncSeq: 5,
      syncXid: 5,
      createdAt: NOW,
      updatedAt: NOW,
      deletedAt: null,
    },
  ],
  notes: [],
  recallCards: [],
  reviewEvents: [],
});

let throwForOther = false;
const proxied = new Proxy(store, {
  get(target, prop) {
    if (prop === "resolveCreatedHighlightId") {
      return (spaceId, draftId) => {
        if (throwForOther && draftId === OTHER_SERVER_ID) {
          throw new Error("isolated lookup boom");
        }
        return target.resolveCreatedHighlightId(spaceId, draftId);
      };
    }
    const v = Reflect.get(target, prop);
    return typeof v === "function" ? v.bind(target) : v;
  },
});
setMockMobileSpaceStore(proxied);

queueOfflineHighlight(store, {
  id: DRAFT_ID,
  documentId: DOC_ID,
  text: PASSAGE,
  spaceId: SPACE_ID,
});
for (const pid of [PROJECT_A, PROJECT_B]) {
  const res = await highlightFlow(
    { sessionUserId: USER_ID, getStore: () => store },
    { kind: "assign_project", highlightId: DRAFT_ID, projectId: pid, mode: "add" },
  );
  if (!res.ok) throw new Error("assign_project failed for " + pid);
}

try {
  activeRouteParams = { id: PROJECT_A };
  const view = render(
    React.createElement(MobileThemeProvider, null, React.createElement(MobileProjectDetailScreen)),
  );
  await waitFor(() => {
    if (screen.queryAllByLabelText(ACTION_LABEL).length < 2) throw new Error("waiting rows on A");
  });
  const btns = screen.getAllByLabelText(ACTION_LABEL);
  const draftBtn = btns.find((b) => !(rowOf(b)?.textContent ?? "").includes("Existing thesis"));
  if (draftBtn === undefined) throw new Error("missing D button on A");
  fireEvent.click(draftBtn);
  fireEvent.click(screen.getByLabelText("Edit note & color"));
  fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
  fireEvent.change(screen.getByLabelText("Highlight note editor raw Markdown"), {
    target: { value: "survives project route change" },
  });

  // Switch route param id from PROJECT_A to PROJECT_B while D stays mounted.
  activeRouteParams = { id: PROJECT_B };
  view.rerender(
    React.createElement(MobileThemeProvider, null, React.createElement(MobileProjectDetailScreen)),
  );
  await waitFor(() => {
    if (screen.queryByText("Project Beta") === null) throw new Error("waiting for Project Beta");
  });

  throwForOther = true;
  const flushRes = await flushOutbox({
    store,
    spaceId: SPACE_ID,
    apiBaseUrl: "http://api.local",
    authToken: "tok",
    nowIso: "2026-12-18T12:30:00.000Z",
    fetchFn: async (_url, init) => {
      const parsed = SyncPushInputSchema.parse(JSON.parse(String(init?.body ?? "{}")));
      return new Response(
        JSON.stringify({
          results: parsed.ops.map((op) =>
            op.kind === "highlight.create"
              ? {
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  replayed: false,
                  entityId: SERVER_ID,
                  deduplicated: true,
                  serverRecord: {
                    id: SERVER_ID,
                    documentId: DOC_ID,
                    text: PASSAGE,
                    note: "Existing thesis",
                    color: "amber",
                    anchor: null,
                    syncSeq: 3,
                    syncXid: 3,
                    updatedAt: NOW,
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
  if (flushRes.failedCount !== 0) throw new Error("flush failed");
  act(() => {
    notifyMobileSpaceViewChange();
  });
  await new Promise((r) => setTimeout(r, 50));

  const el = screen.queryByLabelText("Highlight note editor raw Markdown");
  const val = el !== null && "value" in el ? String(el.value) : null;
  if (val !== "survives project route change") {
    throw new Error("editor lost after project route change + dedup, got " + JSON.stringify(val));
  }
} finally {
  cleanup();
  store.close();
}

console.log("PROJECT_ROUTE_RESET_ACTIVE_OK");
`;
    const proc = Bun.spawnSync(["bun", "-e", script], {
      cwd: mobileRoot,
      env: process.env,
    });
    const stdout = proc.stdout.toString();
    const stderr = proc.stderr.toString();
    expect({ exitCode: proc.exitCode, stdout, stderr }).toEqual({
      exitCode: 0,
      stdout: expect.stringContaining("PROJECT_ROUTE_RESET_ACTIVE_OK"),
      stderr: expect.any(String),
    });
  });

  test("preserves both the Highlights inline editor on S and an open modal on draft D across deduplicated collapse", () => {
    const mobileRoot = new URL("../..", import.meta.url).pathname;
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { SyncPushInputSchema } from "@almetia/schemas";
import { createLocalSpaceStore, flushOutbox, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  act,
  cleanup,
  fireEvent,
  installMobileAppTestMocks,
  render,
  resetMobileTestHarness,
  screen,
  setMockMobileAuthState,
  setMockMobileSpaceStore,
  setTestPlatformOs,
  setTestWindowDimensions,
  waitFor,
} from "./src/test/native.tsx";

installMobileAppTestMocks();

const stableRouter = {
  push: () => {},
  replace: () => {},
  back: () => {},
  canGoBack: () => true,
};
mock.module("expo-router", () => ({
  Link: ({ children }) => children ?? null,
  Stack: Object.assign(() => null, { Screen: () => null }),
  useRouter: () => stableRouter,
  usePathname: () => "/highlights",
  useLocalSearchParams: () => ({}),
  useFocusEffect: (cb) => {
    React.useEffect(() => cb(), [cb]);
  },
}));
mock.module("@/lib/mobile-media-fs", () => ({
  createExpoMediaFileBackend: () => ({
    mediaFilePath: () => "file:///tmp/cache/m.png",
    ensureSpaceMediaDir: async () => {},
    fileExists: async () => false,
    getFileSize: async () => null,
    readFileBytes: async () => null,
    downloadToPath: async () => {},
    deleteFile: async () => {},
    copyFile: async () => {},
    listFiles: async () => [],
  }),
}));

const { notifyMobileSpaceViewChange, resetMobileSpaceVerificationState } = await import("./src/lib/mobile-space-view.ts");
const { queueMobileStandaloneHighlight } = await import("./src/lib/mobile-parity.ts");
const { resetMobileSessionUser } = await import("./src/lib/sync-lifecycle.ts");
const { MobileThemeProvider } = await import("./src/theme/theme-context.tsx");
const { default: MobileHighlightsScreen } = await import("./app/highlights.tsx");

const USER_ID = "user-r9-p3-hl-inline";
const SPACE_ID = "11111111-1111-4111-8111-111111111930";
const SERVER_ID = "44444444-4444-4444-8444-444444444930";
const NOW = "2026-12-18T12:00:00.000Z";
const PASSAGE = "Standalone passage edited inline while duplicate draft opens modal.";
const ACTION_LABEL = "Highlight actions for " + PASSAGE.slice(0, 32).trim();

function rowOf(btn) {
  let el = btn;
  while (el !== null && !(el.textContent ?? "").includes(PASSAGE)) {
    el = el.parentElement;
  }
  return el;
}

async function setupHighlights() {
  resetMobileTestHarness();
  resetMobileSpaceVerificationState();
  resetMobileSessionUser();
  setTestPlatformOs("android");
  setTestWindowDimensions({ width: 390, height: 844 });
  setMockMobileAuthState({
    session: { access_token: "tok", user: { id: USER_ID, app_metadata: {} } },
    userEmail: "reader@example.com",
    configured: true,
    loading: false,
  });
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  store.applyDelta({
    cursorXid: 5,
    cursorSeq: 5,
    hasMore: false,
    documents: [],
    snapshots: [],
    highlights: [
      {
        id: SERVER_ID,
        spaceId: SPACE_ID,
        documentId: null,
        text: PASSAGE,
        note: "Existing thesis",
        color: "amber",
        locationStart: null,
        provenance: "unverified",
        attributedWork: "Notebook",
        contentHash: "h-standalone-s",
        anchor: null,
        syncSeq: 3,
        syncXid: 3,
        deletedAt: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    projects: [],
    projectItems: [],
    notes: [],
    recallCards: [],
    reviewEvents: [],
  });
  setMockMobileSpaceStore(store);
  const queued = queueMobileStandaloneHighlight({
    sessionUserId: USER_ID,
    getStore: () => store,
    text: PASSAGE,
    attributedWork: "Notebook",
    clientOpId: "99999999-9999-4999-8999-999999999930",
    nowIso: "2026-12-18T12:05:00.000Z",
  });
  if (queued.kind !== "ok") throw new Error("queueMobileStandaloneHighlight failed");
  render(React.createElement(MobileThemeProvider, null, React.createElement(MobileHighlightsScreen)));
  await waitFor(() => {
    if (screen.queryAllByLabelText(ACTION_LABEL).length < 2) throw new Error("waiting rows");
  });
  return store;
}

async function ackDedup(store) {
  const report = await flushOutbox({
    store,
    spaceId: SPACE_ID,
    apiBaseUrl: "http://api.local",
    authToken: "tok",
    nowIso: "2026-12-18T12:30:00.000Z",
    fetchFn: async (_url, init) => {
      const parsed = SyncPushInputSchema.parse(JSON.parse(String(init?.body ?? "{}")));
      return new Response(
        JSON.stringify({
          results: parsed.ops.map((op) => ({
            clientOpId: op.clientOpId,
            kind: op.kind,
            status: "applied",
            replayed: false,
            entityId: SERVER_ID,
            deduplicated: true,
            serverRecord: {
              id: SERVER_ID,
              documentId: null,
              text: PASSAGE,
              note: "Existing thesis",
              color: "amber",
              provenance: "unverified",
              attributedWork: "Notebook",
              syncSeq: 3,
              syncXid: 3,
              updatedAt: NOW,
            },
          })),
        }),
        { status: 200 },
      );
    },
  });
  if (report.failedCount !== 0) throw new Error("ackDedup failed");
  act(() => {
    notifyMobileSpaceViewChange();
  });
  await new Promise((r) => setTimeout(r, 50));
}

// Case 1: inline editor open on S AND modal open on D -> both survive dedup collapse.
{
  const store = await setupHighlights();
  try {
    fireEvent.click(screen.getByText("Edit note"));
    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    fireEvent.change(screen.getByLabelText("Edit Highlight note raw Markdown"), {
      target: { value: "inline draft on S" },
    });

    const btns = screen.getAllByLabelText(ACTION_LABEL);
    const draftBtn = btns.find((b) => !(rowOf(b)?.textContent ?? "").includes("Save Note"));
    if (draftBtn === undefined) throw new Error("missing draft row button");
    fireEvent.click(draftBtn);
    fireEvent.click(screen.getByLabelText("Edit note & color"));
    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    fireEvent.change(screen.getByLabelText("Highlight note editor raw Markdown"), {
      target: { value: "modal draft on D" },
    });

    await ackDedup(store);

    const modalEl = screen.queryByLabelText("Highlight note editor raw Markdown");
    const modalVal = modalEl !== null && "value" in modalEl ? String(modalEl.value) : null;
    if (modalVal !== "modal draft on D") {
      throw new Error("modal on D lost after collapse, got " + JSON.stringify(modalVal));
    }
    if (screen.queryByText("Save Note") === null) {
      throw new Error("inline editor on S closed after collapse");
    }
    // Verify the inline draft text is also preserved when switched back to raw.
    const inlineRaw = screen.queryByLabelText("Edit Highlight note raw Markdown");
    if (inlineRaw !== null && "value" in inlineRaw) {
      if (String(inlineRaw.value) !== "inline draft on S") {
        throw new Error("inline draft value mismatch: " + String(inlineRaw.value));
      }
    } else {
      fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
      const rawAfterSwitch = screen.queryByLabelText("Edit Highlight note raw Markdown");
      const val = rawAfterSwitch !== null && "value" in rawAfterSwitch ? String(rawAfterSwitch.value) : null;
      if (val !== "inline draft on S") {
        throw new Error("inline draft lost after collapse, got " + JSON.stringify(val));
      }
    }
  } finally {
    cleanup();
    store.close();
  }
}

// Case 2 control: ONLY inline editor open on S -> stays in raw mode without remounting.
{
  const store = await setupHighlights();
  try {
    fireEvent.click(screen.getByText("Edit note"));
    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    fireEvent.change(screen.getByLabelText("Edit Highlight note raw Markdown"), {
      target: { value: "inline only on S" },
    });
    await ackDedup(store);
    const inlineRaw = screen.queryByLabelText("Edit Highlight note raw Markdown");
    const val = inlineRaw !== null && "value" in inlineRaw ? String(inlineRaw.value) : null;
    if (val !== "inline only on S") {
      throw new Error("control inline-only editor lost raw mode/value, got " + JSON.stringify(val));
    }
  } finally {
    cleanup();
    store.close();
  }
}

console.log("HIGHLIGHTS_INLINE_AND_MODAL_OK");
`;
    const proc = Bun.spawnSync(["bun", "-e", script], {
      cwd: mobileRoot,
      env: process.env,
    });
    const stdout = proc.stdout.toString();
    const stderr = proc.stderr.toString();
    expect({ exitCode: proc.exitCode, stdout, stderr }).toEqual({
      exitCode: 0,
      stdout: expect.stringContaining("HIGHLIGHTS_INLINE_AND_MODAL_OK"),
      stderr: expect.any(String),
    });
  });

  test("passes the Document author into HighlightShareCard across Highlights list, tablet detail pane, Today, and Project detail", () => {
    const mobileRoot = new URL("../..", import.meta.url).pathname;
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  cleanup,
  fireEvent,
  installMobileAppTestMocks,
  render,
  resetMobileTestHarness,
  screen,
  setMockMobileAuthState,
  setMockMobileSpaceStore,
  setTestPlatformOs,
  setTestWindowDimensions,
  waitFor,
} from "./src/test/native.tsx";

installMobileAppTestMocks();

let activeRouteParams = {};
const stableRouter = {
  push: () => {},
  replace: () => {},
  back: () => {},
  canGoBack: () => true,
};
mock.module("expo-router", () => ({
  Link: ({ children }) => children ?? null,
  Stack: Object.assign(() => null, { Screen: () => null }),
  useRouter: () => stableRouter,
  usePathname: () => "/highlights",
  useLocalSearchParams: () => activeRouteParams,
  useFocusEffect: (cb) => {
    React.useEffect(() => cb(), [cb]);
  },
}));
mock.module("@/lib/mobile-media-fs", () => ({
  createExpoMediaFileBackend: () => ({
    mediaFilePath: () => "file:///tmp/cache/m.png",
    ensureSpaceMediaDir: async () => {},
    fileExists: async () => false,
    getFileSize: async () => null,
    readFileBytes: async () => null,
    downloadToPath: async () => {},
    deleteFile: async () => {},
    copyFile: async () => {},
    listFiles: async () => [],
  }),
}));

const { resetMobileSpaceVerificationState } = await import("./src/lib/mobile-space-view.ts");
const { resetMobileSessionUser } = await import("./src/lib/sync-lifecycle.ts");
const { MobileThemeProvider } = await import("./src/theme/theme-context.tsx");
const { default: MobileHighlightsScreen } = await import("./app/highlights.tsx");
const { default: MobileTodayScreen } = await import("./app/(tabs)/index.tsx");
const { default: MobileProjectDetailScreen } = await import("./app/projects/[id].tsx");

const USER_ID = "user-codex-card-author";
const SPACE_ID = "11111111-1111-4111-8111-111111111940";
const DOC_ID = "22222222-2222-4222-8222-222222222940";
const HL_ID = "44444444-4444-4444-8444-444444444940";
const PROJECT_ID = "66666666-6666-4666-8666-666666666940";
const NOW = "2026-12-18T12:00:00.000Z";
const PASSAGE = "Deep reading builds cognitive patience over time.";
const ACTION_LABEL = "Highlight actions for " + PASSAGE.slice(0, 32).trim();

async function checkSurface(surface) {
  resetMobileTestHarness();
  resetMobileSpaceVerificationState();
  resetMobileSessionUser();
  setTestPlatformOs("android");
  setTestWindowDimensions(
    surface === "highlights_detail"
      ? { width: 1200, height: 844 }
      : { width: 390, height: 844 },
  );
  setMockMobileAuthState({
    session: { access_token: "tok", user: { id: USER_ID, app_metadata: {} } },
    userEmail: "reader@example.com",
    configured: true,
    loading: false,
  });
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  store.applyDelta({
    cursorXid: 5,
    cursorSeq: 5,
    hasMore: false,
    documents: [
      {
        id: DOC_ID,
        spaceId: SPACE_ID,
        kind: "article",
        title: "Deep Reading",
        author: "Maryanne Wolf",
        canonicalUrl: "https://example.com/deep-reading",
        fetchStatus: "ready",
        readingStatus: "archived",
        brainStatus: "evergreen",
        readingProgress: 0.5,
        syncSeq: 1,
        deletedAt: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    snapshots: [],
    highlights: [
      {
        id: HL_ID,
        spaceId: SPACE_ID,
        documentId: DOC_ID,
        text: PASSAGE,
        note: null,
        color: "amber",
        locationStart: "p. 42",
        attributedTo: null,
        contentHash: "h-doc-author",
        anchor: null,
        syncSeq: 3,
        syncXid: 3,
        deletedAt: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    projects: [
      {
        id: PROJECT_ID,
        spaceId: SPACE_ID,
        name: "Reading Craft",
        descriptionMarkdown: "",
        status: "active",
        learningPaused: false,
        syncSeq: 4,
        syncXid: 4,
        updatedAt: NOW,
        deletedAt: null,
      },
    ],
    projectItems: [
      {
        id: "77777777-7777-4777-8777-777777777940",
        spaceId: SPACE_ID,
        projectId: PROJECT_ID,
        documentId: null,
        highlightId: HL_ID,
        noteId: null,
        position: 0,
        syncSeq: 4,
        syncXid: 4,
        createdAt: NOW,
        updatedAt: NOW,
        deletedAt: null,
      },
    ],
    notes: [],
    recallCards: [],
    reviewEvents: [],
  });
  setMockMobileSpaceStore(store);

  try {
    if (surface === "highlights_list") {
      activeRouteParams = {};
      render(React.createElement(MobileThemeProvider, null, React.createElement(MobileHighlightsScreen)));
    } else if (surface === "highlights_detail") {
      activeRouteParams = { highlightId: HL_ID };
      render(React.createElement(MobileThemeProvider, null, React.createElement(MobileHighlightsScreen)));
    } else if (surface === "today") {
      activeRouteParams = {};
      render(React.createElement(MobileThemeProvider, null, React.createElement(MobileTodayScreen)));
    } else {
      activeRouteParams = { id: PROJECT_ID };
      render(React.createElement(MobileThemeProvider, null, React.createElement(MobileProjectDetailScreen)));
    }

    await waitFor(() => {
      const triggers = screen.queryAllByLabelText(ACTION_LABEL);
      if (surface === "highlights_detail" ? triggers.length < 2 : triggers.length < 1) {
        throw new Error(surface + ": waiting for Highlight actions trigger");
      }
    });
    const triggers = screen.getAllByLabelText(ACTION_LABEL);
    const trigger = surface === "highlights_detail" ? triggers[1] : triggers[0];
    fireEvent.click(trigger);
    fireEvent.click(screen.getByLabelText("Share card image"));
    const card = screen.getByTestId("highlight-share-card");
    const cardText = card.textContent ?? "";
    if (!cardText.includes("Maryanne Wolf")) {
      throw new Error(surface + ": HighlightShareCard omitted Document author, got " + JSON.stringify(cardText));
    }
  } finally {
    cleanup();
    store.close();
  }
}

for (const surface of ["highlights_list", "highlights_detail", "today", "project"]) {
  await checkSurface(surface);
}
console.log("SHARE_CARD_DOC_AUTHOR_OK");
`;
    const proc = Bun.spawnSync(["bun", "-e", script], {
      cwd: mobileRoot,
      env: process.env,
    });
    const stdout = proc.stdout.toString();
    const stderr = proc.stderr.toString();
    expect({ exitCode: proc.exitCode, stdout, stderr }).toEqual({
      exitCode: 0,
      stdout: expect.stringContaining("SHARE_CARD_DOC_AUTHOR_OK"),
      stderr: expect.any(String),
    });
  });

  function buildIosDedupContextMenuScript(
    casesCode: string,
    okMarker: string,
  ): string {
    return `
import { mock } from "bun:test";
import * as React from "react";
import { projectMarkdownToReaderText, SyncPushInputSchema } from "@almetia/schemas";
import { createLocalSpaceStore, flushOutbox, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  act,
  cleanup,
  fireEvent,
  installMobileAppTestMocks,
  render,
  resetMobileTestHarness,
  screen,
  setMockMobileAuthState,
  setMockMobileSpaceStore,
  setMockRouterCanGoBack,
  setTestPlatformOs,
  setTestWindowDimensions,
  waitFor,
} from "./src/test/native.tsx";

installMobileAppTestMocks();

const MenuOpenCtx = React.createContext(null);
function MockSwiftHost({ children }) {
  return React.createElement("div", { "data-swift-host": "true" }, children);
}
function MockSwiftContextMenu({ children }) {
  const [open, setOpen] = React.useState(false);
  return React.createElement(
    MenuOpenCtx.Provider,
    { value: { open, setOpen } },
    React.createElement("div", { "data-swift-context-menu": open ? "open" : "closed" }, children),
  );
}
MockSwiftContextMenu.Trigger = function Trigger({ children }) {
  const ctx = React.useContext(MenuOpenCtx);
  return React.createElement(
    "div",
    {
      onClick: () => ctx?.setOpen((v) => !v),
    },
    children,
  );
};
MockSwiftContextMenu.Items = function Items({ children }) {
  const ctx = React.useContext(MenuOpenCtx);
  if (!ctx?.open) return null;
  return React.createElement("div", { "data-swift-menu-items": "true" }, children);
};
function MockSwiftText({ children, modifiers }) {
  let a11y;
  if (Array.isArray(modifiers)) {
    for (const m of modifiers) {
      if (m && typeof m === "object" && "accessibilityLabel" in m) {
        a11y = m.accessibilityLabel;
      }
    }
  }
  return React.createElement(
    "button",
    { type: "button", "aria-label": a11y ?? String(children ?? "") },
    children,
  );
}
function MockSwiftButton({ label, onPress }) {
  const ctx = React.useContext(MenuOpenCtx);
  return React.createElement(
    "button",
    {
      type: "button",
      "aria-label": label,
      onClick: () => {
        ctx?.setOpen(false);
        onPress?.();
      },
    },
    label,
  );
}
mock.module("@expo/ui/swift-ui", () => ({
  Button: MockSwiftButton,
  ContextMenu: MockSwiftContextMenu,
  Host: MockSwiftHost,
  HStack: ({ children }) => React.createElement("div", null, children),
  Picker: ({ children }) => React.createElement("div", null, children),
  Stepper: () => null,
  Text: MockSwiftText,
}));
mock.module("@expo/ui/swift-ui/modifiers", () => ({
  accessibilityLabel: (value) => ({ accessibilityLabel: value }),
  pickerStyle: (value) => ({ pickerStyle: value }),
  tag: (value) => ({ tag: value }),
}));

const iosControls = await import("./src/ui/native/controls.ios.tsx");
mock.module("@/ui/native/controls", () => iosControls);

let activeRouteParams = {};
const stableRouter = {
  push: () => {},
  replace: () => {},
  back: () => {},
  canGoBack: () => true,
};
mock.module("expo-router", () => ({
  Link: ({ children }) => children ?? null,
  Stack: Object.assign(() => null, { Screen: () => null }),
  useRouter: () => stableRouter,
  usePathname: () => "/highlights",
  useLocalSearchParams: () => activeRouteParams,
  useFocusEffect: (cb) => {
    React.useEffect(() => cb(), [cb]);
  },
}));
mock.module("@/lib/mobile-media-fs", () => ({
  createExpoMediaFileBackend: () => ({
    mediaFilePath: () => "file:///tmp/cache/m.png",
    ensureSpaceMediaDir: async () => {},
    fileExists: async () => false,
    getFileSize: async () => null,
    readFileBytes: async () => null,
    downloadToPath: async () => {},
    deleteFile: async () => {},
    copyFile: async () => {},
    listFiles: async () => [],
  }),
}));

const { notifyMobileSpaceViewChange, resetMobileSpaceVerificationState } = await import("./src/lib/mobile-space-view.ts");
const { queueAnchoredHighlight, queueOfflineHighlight } = await import("./src/lib/mobile-sync.ts");
const { resetMobileSessionUser } = await import("./src/lib/sync-lifecycle.ts");
const { highlightFlow } = await import("./src/lib/mobile-highlight-actions.ts");
const { MobileThemeProvider } = await import("./src/theme/theme-context.tsx");
const { default: MobileDocumentReaderScreen } = await import("./app/document/[id].tsx");
const { default: MobileHighlightsScreen } = await import("./app/highlights.tsx");
const { default: MobileTodayScreen } = await import("./app/(tabs)/index.tsx");
const { default: MobileProjectDetailScreen } = await import("./app/projects/[id].tsx");

const USER_ID = "user-r10-ios-dedup";
const SPACE_ID = "11111111-1111-4111-8111-111111111950";
const DOC_ID = "22222222-2222-4222-8222-222222222950";
const SNAP_ID = "33333333-3333-4333-8333-333333333950";
const PROJECT_ID = "66666666-6666-4666-8666-666666666950";
const SERVER_ID = "44444444-4444-4444-8444-444444444950";
const SERVER_ID_2 = "44444444-4444-4444-8444-444444444952";
const DRAFT_ID = "99999999-9999-4999-8999-999999999950";
const NOW = "2026-12-18T12:00:00.000Z";
const P1 = "Feedback loops stabilize adaptive reading environments.";
const P2 = "Independent iOS draft passage for normal promotion control.";
const MARKDOWN = "# Heading\\n\\n" + P1 + "\\n\\n" + P2;
const PLAIN = projectMarkdownToReaderText(MARKDOWN).plainText;
const ACTION_LABEL_P1 = "Highlight actions for " + P1.slice(0, 32).trim();
const ACTION_LABEL_P2 = "Highlight actions for " + P2.slice(0, 32).trim();

async function runSurface(surface, opts) {
  resetMobileTestHarness();
  resetMobileSpaceVerificationState();
  resetMobileSessionUser();
  setTestPlatformOs("ios");
  setTestWindowDimensions(
    surface === "highlights_detail"
      ? { width: 1200, height: 844 }
      : { width: 390, height: 844 },
  );
  setMockRouterCanGoBack(true);
  setMockMobileAuthState({
    session: { access_token: "tok", user: { id: USER_ID, app_metadata: {} } },
    userEmail: "reader@example.com",
    configured: true,
    loading: false,
  });
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  const withSnapshot = surface === "reader_live";
  const start = PLAIN.indexOf(P1);
  store.applyDelta({
    cursorXid: 5,
    cursorSeq: 5,
    hasMore: false,
    documents: [
      {
        id: DOC_ID,
        spaceId: SPACE_ID,
        kind: "article",
        title: "Adaptive Reader",
        author: "M. Reader",
        canonicalUrl: "https://example.com/a",
        fetchStatus: "ready",
        readingStatus: "inbox",
        brainStatus: "none",
        readingProgress: 0,
        readingProgressUnit: "utf16",
        activeSnapshotId: withSnapshot ? SNAP_ID : null,
        syncSeq: 1,
        deletedAt: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    snapshots: withSnapshot
      ? [
          {
            id: SNAP_ID,
            spaceId: SPACE_ID,
            documentId: DOC_ID,
            markdownContent: MARKDOWN,
            extractedWith: "defuddle",
            contentHash: "h-snap",
            capturedAt: NOW,
            syncSeq: 2,
            deletedAt: null,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ]
      : [],
    highlights: opts.serverOnDevice
      ? [
          {
            id: SERVER_ID,
            spaceId: SPACE_ID,
            documentId: DOC_ID,
            text: P1,
            note: "Existing thesis",
            color: "amber",
            locationStart: "offset:" + start,
            contentHash: "h-s1",
            anchor: withSnapshot
              ? { snapshotId: SNAP_ID, startOffset: start, endOffset: start + P1.length, exact: P1 }
              : null,
            syncSeq: 3,
            syncXid: 3,
            deletedAt: null,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ]
      : [],
    projects: [
      {
        id: PROJECT_ID,
        spaceId: SPACE_ID,
        name: "Reading Craft",
        descriptionMarkdown: "",
        status: "active",
        learningPaused: false,
        syncSeq: 4,
        syncXid: 4,
        updatedAt: NOW,
        deletedAt: null,
      },
    ],
    projectItems: [],
    notes: [],
    recallCards: [],
    reviewEvents: [],
  });
  setMockMobileSpaceStore(store);

  const passage = opts.deduplicated ? P1 : P2;
  const actionLabel = opts.deduplicated ? ACTION_LABEL_P1 : ACTION_LABEL_P2;
  let draftId = DRAFT_ID;
  if (withSnapshot) {
    const s = PLAIN.indexOf(passage);
    const created = queueAnchoredHighlight(store, {
      documentId: DOC_ID,
      selection: { snapshotId: SNAP_ID, plainText: PLAIN, startOffset: s, endOffset: s + passage.length, exact: passage },
      color: "amber",
      sessionUserId: USER_ID,
      authorizeSpace: () => SPACE_ID,
    });
    if (!created.ok) throw new Error("queueAnchoredHighlight failed");
    draftId = created.value.highlightId ?? created.value.outboxId;
  } else {
    queueOfflineHighlight(store, { id: DRAFT_ID, documentId: DOC_ID, text: passage, spaceId: SPACE_ID });
  }
  if (surface === "project") {
    const assigned = await highlightFlow(
      { sessionUserId: USER_ID, getStore: () => store },
      { kind: "assign_project", highlightId: draftId, projectId: PROJECT_ID, mode: "add" },
    );
    if (!assigned.ok) throw new Error("assign failed");
  }

  try {
    if (surface === "reader_live" || surface === "reader_offline") {
      activeRouteParams = { id: DOC_ID };
      render(React.createElement(MobileThemeProvider, null, React.createElement(MobileDocumentReaderScreen)));
      if (withSnapshot) {
        await waitFor(() => {
          if (screen.queryByLabelText("Document Highlights") === null) {
            throw new Error("waiting Document Highlights trigger");
          }
        });
        fireEvent.click(screen.getByLabelText("Document Highlights"));
      }
    } else if (surface === "highlights_list") {
      activeRouteParams = {};
      render(React.createElement(MobileThemeProvider, null, React.createElement(MobileHighlightsScreen)));
    } else if (surface === "highlights_detail") {
      activeRouteParams = { highlightId: draftId };
      render(React.createElement(MobileThemeProvider, null, React.createElement(MobileHighlightsScreen)));
    } else if (surface === "today") {
      activeRouteParams = {};
      render(React.createElement(MobileThemeProvider, null, React.createElement(MobileTodayScreen)));
    } else {
      activeRouteParams = { id: PROJECT_ID };
      render(React.createElement(MobileThemeProvider, null, React.createElement(MobileProjectDetailScreen)));
    }

    await waitFor(() => {
      const triggers = screen.queryAllByLabelText(actionLabel);
      const minTriggers = surface === "highlights_detail" ? (opts.serverOnDevice ? 3 : 2) : 1;
      if (triggers.length < minTriggers) throw new Error(surface + ": waiting triggers");
    });
    const triggers = screen.getAllByLabelText(actionLabel);
    const trigger = surface === "highlights_detail" ? triggers[triggers.length - 1] : triggers[0];
    fireEvent.click(trigger);
    if (screen.queryByLabelText("Delete Highlight") === null) {
      throw new Error(surface + ": expected iOS ContextMenu to open on D");
    }

    const targetServerId = opts.deduplicated ? SERVER_ID : SERVER_ID_2;
    const flushRes = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "tok",
      nowIso: "2026-12-18T12:30:00.000Z",
      fetchFn: async (_url, init) => {
        const parsed = SyncPushInputSchema.parse(JSON.parse(String(init?.body ?? "{}")));
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) =>
              op.kind === "highlight.create"
                ? {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "applied",
                    replayed: false,
                    entityId: targetServerId,
                    ...(opts.deduplicated ? { deduplicated: true } : {}),
                    serverRecord: {
                      id: targetServerId,
                      documentId: DOC_ID,
                      text: passage,
                      note: opts.deduplicated ? "Existing thesis" : null,
                      color: "amber",
                      anchor: op.anchor ?? null,
                      syncSeq: opts.deduplicated ? 3 : 40,
                      syncXid: opts.deduplicated ? 3 : 40,
                      updatedAt: NOW,
                    },
                  }
                : {
                    clientOpId: op.clientOpId,
                    kind: op.kind,
                    status: "applied",
                    replayed: false,
                    ...(op.kind === "project.items.add" ? {serverRecord: {
                      projectItems: [{
                        id: "77777777-7777-4777-8777-777777777950",
                        projectId: PROJECT_ID,
                        spaceId: SPACE_ID,
                        highlightId: targetServerId,
                        documentId: null,
                        noteId: null,
                        syncSeq: 41,
                        syncXid: 41,
                        updatedAt: NOW,
                        deletedAt: null,
                      }],
                    }} : {}),
                  },
            ),
          }),
          { status: 200 },
        );
      },
    });
    if (flushRes.failedCount !== 0) throw new Error(surface + ": flush failed");
    await act(async () => {
      notifyMobileSpaceViewChange();
    });

    if (opts.deduplicated) {
      await waitFor(() => {
        if (screen.queryByLabelText("Delete Highlight") !== null) {
          throw new Error(surface + ": stale iOS ContextMenu stayed open on S after deduplicated collapse");
        }
      });
      const freshTriggers = screen.getAllByLabelText(actionLabel);
      fireEvent.click(freshTriggers[freshTriggers.length - 1]);
      fireEvent.click(screen.getByLabelText("Delete Highlight"));
      fireEvent.click(screen.getByLabelText("Confirm Delete Highlight"));
      await waitFor(() => {
        const dels = store.listOutbox({ spaceId: SPACE_ID, status: "queued" }).filter((r) => r.kind === "removal.confirm" || r.kind === "highlight.delete");
        if (dels.length !== 1) throw new Error(surface + ": expected explicit S menu delete to queue 1 op");
      });
    } else {
      if (screen.queryByLabelText("Delete Highlight") === null) {
        throw new Error(surface + ": normal promotion unexpectedly closed iOS ContextMenu");
      }
      fireEvent.click(screen.getByLabelText("Delete Highlight"));
      fireEvent.click(screen.getByLabelText("Confirm Delete Highlight"));
      await waitFor(() => {
        const dels = store.listOutbox({ spaceId: SPACE_ID, status: "queued" }).filter((r) => r.kind === "removal.confirm" || r.kind === "highlight.delete");
        if (dels.length !== 1 || JSON.parse(dels[0].payload_json).action.highlightId !== SERVER_ID_2) {
          throw new Error(surface + ": expected normal promotion delete to target S2");
        }
      });
    }
  } finally {
    cleanup();
    store.close();
  }
}

${casesCode}

console.log(${JSON.stringify(okMarker)});
`;
  }

  test("dismisses stale iOS SwiftUI ContextMenu on deduplicated Highlight collapse in Reader, Today, and Project screens while preserving normal promotion", () => {
    const mobileRoot = new URL("../..", import.meta.url).pathname;
    const script = buildIosDedupContextMenuScript(
      `
for (const surface of ["reader_live", "reader_offline", "today", "project"]) {
  await runSurface(surface, { serverOnDevice: false, deduplicated: true });
}
await runSurface("project", { serverOnDevice: true, deduplicated: true });
await runSurface("reader_live", { serverOnDevice: false, deduplicated: false });
`,
      "IOS_DEDUP_CONTEXT_MENU_READER_TODAY_PROJECT_OK",
    );
    const proc = Bun.spawnSync(["bun", "-e", script], {
      cwd: mobileRoot,
      env: process.env,
    });
    const stdout = proc.stdout.toString();
    const stderr = proc.stderr.toString();
    expect({ exitCode: proc.exitCode, stdout, stderr }).toEqual({
      exitCode: 0,
      stdout: expect.stringContaining(
        "IOS_DEDUP_CONTEXT_MENU_READER_TODAY_PROJECT_OK",
      ),
      stderr: expect.any(String),
    });
  });

  test("dismisses stale iOS SwiftUI ContextMenu on deduplicated Highlight collapse in Highlights list and tablet detail pane while preserving normal promotion", () => {
    const mobileRoot = new URL("../..", import.meta.url).pathname;
    const script = buildIosDedupContextMenuScript(
      `
await runSurface("highlights_list", { serverOnDevice: false, deduplicated: true });
await runSurface("highlights_detail", { serverOnDevice: false, deduplicated: true });
await runSurface("highlights_detail", { serverOnDevice: true, deduplicated: true });
await runSurface("highlights_detail", { serverOnDevice: false, deduplicated: false });
`,
      "IOS_DEDUP_CONTEXT_MENU_HIGHLIGHTS_OK",
    );
    const proc = Bun.spawnSync(["bun", "-e", script], {
      cwd: mobileRoot,
      env: process.env,
    });
    const stdout = proc.stdout.toString();
    const stderr = proc.stderr.toString();
    expect({ exitCode: proc.exitCode, stdout, stderr }).toEqual({
      exitCode: 0,
      stdout: expect.stringContaining("IOS_DEDUP_CONTEXT_MENU_HIGHLIGHTS_OK"),
      stderr: expect.any(String),
    });
  });

  test("preserves open promoted Highlight editor when Project detail switches route id after a deduplicated collapse", () => {
    const mobileRoot = new URL("../..", import.meta.url).pathname;
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { SyncPushInputSchema } from "@almetia/schemas";
import { createLocalSpaceStore, flushOutbox, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  act,
  cleanup,
  fireEvent,
  installMobileAppTestMocks,
  render,
  resetMobileTestHarness,
  screen,
  setMockMobileAuthState,
  setMockMobileSpaceStore,
  setTestPlatformOs,
  setTestWindowDimensions,
  waitFor,
} from "./src/test/native.tsx";

installMobileAppTestMocks();

let activeRouteParams = {};
const stableRouter = {
  push: () => {},
  replace: () => {},
  back: () => {},
  canGoBack: () => true,
};
mock.module("expo-router", () => ({
  Link: ({ children }) => children ?? null,
  Stack: Object.assign(() => null, { Screen: () => null }),
  useRouter: () => stableRouter,
  usePathname: () => "/projects/p",
  useLocalSearchParams: () => activeRouteParams,
  useFocusEffect: (cb) => {
    React.useEffect(() => cb(), [cb]);
  },
}));
mock.module("@/lib/mobile-media-fs", () => ({
  createExpoMediaFileBackend: () => ({
    mediaFilePath: () => "file:///tmp/cache/m.png",
    ensureSpaceMediaDir: async () => {},
    fileExists: async () => false,
    getFileSize: async () => null,
    readFileBytes: async () => null,
    downloadToPath: async () => {},
    deleteFile: async () => {},
    copyFile: async () => {},
    listFiles: async () => [],
  }),
}));

const { notifyMobileSpaceViewChange, resetMobileSpaceVerificationState } = await import("./src/lib/mobile-space-view.ts");
const { queueOfflineHighlight } = await import("./src/lib/mobile-sync.ts");
const { resetMobileSessionUser } = await import("./src/lib/sync-lifecycle.ts");
const { highlightFlow } = await import("./src/lib/mobile-highlight-actions.ts");
const { MobileThemeProvider } = await import("./src/theme/theme-context.tsx");
const { default: MobileProjectDetailScreen } = await import("./app/projects/[id].tsx");

const USER_ID = "user-r10-p3-merge-then-route";
const SPACE_ID = "11111111-1111-4111-8111-111111111960";
const DOC_ID = "22222222-2222-4222-8222-222222222960";
const PROJECT_A = "66666666-6666-4666-8666-666666666961";
const PROJECT_B = "66666666-6666-4666-8666-666666666962";
const SERVER_ID = "44444444-4444-4444-8444-444444444961";
const DRAFT_ID = "99999999-9999-4999-8999-999999999961";
const NOW = "2026-12-18T12:00:00.000Z";
const PASSAGE = "Shared passage edited through merge then route change.";
const ACTION_LABEL = "Highlight actions for " + PASSAGE.slice(0, 32).trim();

function rowOf(btn) {
  let el = btn;
  while (el !== null && !(el.textContent ?? "").includes(PASSAGE)) {
    el = el.parentElement;
  }
  return el;
}

resetMobileTestHarness();
resetMobileSpaceVerificationState();
resetMobileSessionUser();
setTestPlatformOs("android");
setTestWindowDimensions({ width: 390, height: 844 });
setMockMobileAuthState({
  session: { access_token: "tok", user: { id: USER_ID, app_metadata: {} } },
  userEmail: "reader@example.com",
  configured: true,
  loading: false,
});

const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);
store.applyDelta({
  cursorXid: 5,
  cursorSeq: 5,
  hasMore: false,
  documents: [
    {
      id: DOC_ID,
      spaceId: SPACE_ID,
      kind: "article",
      title: "Project Doc",
      author: "M. Reader",
      canonicalUrl: "https://example.com/p",
      fetchStatus: "ready",
      readingStatus: "inbox",
      brainStatus: "none",
      readingProgress: 0,
      readingProgressUnit: "utf16",
      activeSnapshotId: null,
      syncSeq: 1,
      deletedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    },
  ],
  snapshots: [],
  highlights: [
    {
      id: SERVER_ID,
      spaceId: SPACE_ID,
      documentId: DOC_ID,
      text: PASSAGE,
      note: "Existing thesis",
      color: "amber",
      locationStart: null,
      contentHash: "h-s",
      anchor: null,
      syncSeq: 3,
      syncXid: 3,
      deletedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    },
  ],
  projects: [
    {
      id: PROJECT_A,
      spaceId: SPACE_ID,
      name: "Project Alpha",
      descriptionMarkdown: "",
      status: "active",
      learningPaused: false,
      syncSeq: 4,
      syncXid: 4,
      updatedAt: NOW,
      deletedAt: null,
    },
    {
      id: PROJECT_B,
      spaceId: SPACE_ID,
      name: "Project Beta",
      descriptionMarkdown: "",
      status: "active",
      learningPaused: false,
      syncSeq: 5,
      syncXid: 5,
      updatedAt: NOW,
      deletedAt: null,
    },
  ],
  projectItems: [
    {
      id: "77777777-7777-4777-8777-777777777961",
      spaceId: SPACE_ID,
      projectId: PROJECT_A,
      documentId: null,
      highlightId: SERVER_ID,
      noteId: null,
      position: 0,
      syncSeq: 4,
      syncXid: 4,
      createdAt: NOW,
      updatedAt: NOW,
      deletedAt: null,
    },
    {
      id: "77777777-7777-4777-8777-777777777962",
      spaceId: SPACE_ID,
      projectId: PROJECT_B,
      documentId: null,
      highlightId: SERVER_ID,
      noteId: null,
      position: 0,
      syncSeq: 5,
      syncXid: 5,
      createdAt: NOW,
      updatedAt: NOW,
      deletedAt: null,
    },
  ],
  notes: [],
  recallCards: [],
  reviewEvents: [],
});
setMockMobileSpaceStore(store);

queueOfflineHighlight(store, {
  id: DRAFT_ID,
  documentId: DOC_ID,
  text: PASSAGE,
  spaceId: SPACE_ID,
});
const assigned = await highlightFlow(
  { sessionUserId: USER_ID, getStore: () => store },
  { kind: "assign_project", highlightId: DRAFT_ID, projectId: PROJECT_A, mode: "add" },
);
if (!assigned.ok) throw new Error("assign failed");

try {
  activeRouteParams = { id: PROJECT_A };
  const view = render(
    React.createElement(MobileThemeProvider, null, React.createElement(MobileProjectDetailScreen)),
  );
  await waitFor(() => {
    if (screen.queryAllByLabelText(ACTION_LABEL).length < 2) throw new Error("waiting rows on A");
  });
  const btns = screen.getAllByLabelText(ACTION_LABEL);
  const draftBtn = btns.find((b) => !(rowOf(b)?.textContent ?? "").includes("Existing thesis"));
  if (draftBtn === undefined) throw new Error("missing draft button");
  fireEvent.click(draftBtn);
  fireEvent.click(screen.getByLabelText("Edit note & color"));
  fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
  fireEvent.change(screen.getByLabelText("Highlight note editor raw Markdown"), {
    target: { value: "survives merge then route change" },
  });

  // Merge D onto S first while editor is open on Project A.
  const flushRes = await flushOutbox({
    store,
    spaceId: SPACE_ID,
    apiBaseUrl: "http://api.local",
    authToken: "tok",
    nowIso: "2026-12-18T12:30:00.000Z",
    fetchFn: async (_url, init) => {
      const parsed = SyncPushInputSchema.parse(JSON.parse(String(init?.body ?? "{}")));
      return new Response(
        JSON.stringify({
          results: parsed.ops.map((op) =>
            op.kind === "highlight.create"
              ? {
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  replayed: false,
                  entityId: SERVER_ID,
                  deduplicated: true,
                  serverRecord: {
                    id: SERVER_ID,
                    documentId: DOC_ID,
                    text: PASSAGE,
                    note: "Existing thesis",
                    color: "amber",
                    anchor: null,
                    syncSeq: 3,
                    syncXid: 3,
                    updatedAt: NOW,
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
  if (flushRes.failedCount !== 0) throw new Error("flush failed");
  act(() => {
    notifyMobileSpaceViewChange();
  });
  await new Promise((r) => setTimeout(r, 50));

  // Now switch route param id from PROJECT_A to PROJECT_B which also holds S.
  activeRouteParams = { id: PROJECT_B };
  view.rerender(
    React.createElement(MobileThemeProvider, null, React.createElement(MobileProjectDetailScreen)),
  );
  await waitFor(() => {
    if (screen.queryByText("Project Beta") === null) throw new Error("waiting for Project Beta");
  });

  const el = screen.queryByLabelText("Highlight note editor raw Markdown");
  const val = el !== null && "value" in el ? String(el.value) : null;
  if (val !== "survives merge then route change") {
    throw new Error("editor lost after merge then route change, got " + JSON.stringify(val));
  }
} finally {
  cleanup();
  store.close();
}

console.log("PROJECT_MERGE_THEN_ROUTE_OK");
`;
    const proc = Bun.spawnSync(["bun", "-e", script], {
      cwd: mobileRoot,
      env: process.env,
    });
    const stdout = proc.stdout.toString();
    const stderr = proc.stderr.toString();
    expect({ exitCode: proc.exitCode, stdout, stderr }).toEqual({
      exitCode: 0,
      stdout: expect.stringContaining("PROJECT_MERGE_THEN_ROUTE_OK"),
      stderr: expect.any(String),
    });
  });

  test("passes Highlight locator and fallback attributedTo into HighlightShareCard in both live and offline Reader drawers", () => {
    const mobileRoot = new URL("../..", import.meta.url).pathname;
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { projectMarkdownToReaderText } from "@almetia/schemas";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  cleanup,
  fireEvent,
  installMobileAppTestMocks,
  render,
  resetMobileTestHarness,
  screen,
  setMockMobileAuthState,
  setMockMobileSpaceStore,
  setMockRouterCanGoBack,
  setTestPlatformOs,
  setTestWindowDimensions,
  waitFor,
} from "./src/test/native.tsx";

installMobileAppTestMocks();

let activeRouteParams = {};
const stableRouter = {
  push: () => {},
  replace: () => {},
  back: () => {},
  canGoBack: () => true,
};
mock.module("expo-router", () => ({
  Link: ({ children }) => children ?? null,
  Stack: Object.assign(() => null, { Screen: () => null }),
  useRouter: () => stableRouter,
  usePathname: () => "/document/doc",
  useLocalSearchParams: () => activeRouteParams,
  useFocusEffect: (cb) => {
    React.useEffect(() => cb(), [cb]);
  },
}));
mock.module("@/lib/mobile-media-fs", () => ({
  createExpoMediaFileBackend: () => ({
    mediaFilePath: () => "file:///tmp/cache/m.png",
    ensureSpaceMediaDir: async () => {},
    fileExists: async () => false,
    getFileSize: async () => null,
    readFileBytes: async () => null,
    downloadToPath: async () => {},
    deleteFile: async () => {},
    copyFile: async () => {},
    listFiles: async () => [],
  }),
}));

const { resetMobileSpaceVerificationState } = await import("./src/lib/mobile-space-view.ts");
const { resetMobileSessionUser } = await import("./src/lib/sync-lifecycle.ts");
const { MobileThemeProvider } = await import("./src/theme/theme-context.tsx");
const { default: MobileDocumentReaderScreen } = await import("./app/document/[id].tsx");

const USER_ID = "user-r10-reader-card-meta";
const SPACE_ID = "11111111-1111-4111-8111-111111111970";
const DOC_ID = "22222222-2222-4222-8222-222222222970";
const SNAP_ID = "33333333-3333-4333-8333-333333333970";
const HL_ID = "44444444-4444-4444-8444-444444444970";
const NOW = "2026-12-18T12:00:00.000Z";
const PASSAGE = "Deliberate focus compounds across uninterrupted reading sessions.";
const MARKDOWN = "# Focus\\n\\n" + PASSAGE;
const PLAIN = projectMarkdownToReaderText(MARKDOWN).plainText;
const ACTION_LABEL = "Highlight actions for " + PASSAGE.slice(0, 32).trim();

for (const withSnapshot of [true, false]) {
  const mode = withSnapshot ? "live" : "offline";
  resetMobileTestHarness();
  resetMobileSpaceVerificationState();
  resetMobileSessionUser();
  setTestPlatformOs("android");
  setTestWindowDimensions({ width: 390, height: 844 });
  setMockRouterCanGoBack(true);
  setMockMobileAuthState({
    session: { access_token: "tok", user: { id: USER_ID, app_metadata: {} } },
    userEmail: "reader@example.com",
    configured: true,
    loading: false,
  });
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  const start = PLAIN.indexOf(PASSAGE);
  store.applyDelta({
    cursorXid: 5,
    cursorSeq: 5,
    hasMore: false,
    documents: [
      {
        id: DOC_ID,
        spaceId: SPACE_ID,
        kind: "article",
        title: "Deep Work Notes",
        author: null,
        canonicalUrl: "https://example.com/focus",
        fetchStatus: "ready",
        readingStatus: "inbox",
        brainStatus: "none",
        readingProgress: 0,
        readingProgressUnit: "utf16",
        activeSnapshotId: withSnapshot ? SNAP_ID : null,
        syncSeq: 1,
        deletedAt: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    snapshots: withSnapshot
      ? [
          {
            id: SNAP_ID,
            spaceId: SPACE_ID,
            documentId: DOC_ID,
            markdownContent: MARKDOWN,
            extractedWith: "defuddle",
            contentHash: "h-snap-focus",
            capturedAt: NOW,
            syncSeq: 2,
            deletedAt: null,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ]
      : [],
    highlights: [
      {
        id: HL_ID,
        spaceId: SPACE_ID,
        documentId: DOC_ID,
        text: PASSAGE,
        note: null,
        color: "amber",
        locationStart: "Chapter 4, p. 88",
        attributedTo: "Cal Newport",
        contentHash: "h-hl-focus",
        anchor: withSnapshot
          ? { snapshotId: SNAP_ID, startOffset: start, endOffset: start + PASSAGE.length, exact: PASSAGE }
          : null,
        syncSeq: 3,
        syncXid: 3,
        deletedAt: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    projects: [],
    projectItems: [],
    notes: [],
    recallCards: [],
    reviewEvents: [],
  });
  setMockMobileSpaceStore(store);

  try {
    activeRouteParams = { id: DOC_ID };
    render(React.createElement(MobileThemeProvider, null, React.createElement(MobileDocumentReaderScreen)));
    if (withSnapshot) {
      await waitFor(() => {
        if (screen.queryByLabelText("Document Highlights") === null) throw new Error("waiting HL button");
      });
      fireEvent.click(screen.getByLabelText("Document Highlights"));
    }
    await waitFor(() => {
      if (screen.queryByLabelText(ACTION_LABEL) === null) throw new Error("waiting row action trigger");
    });
    fireEvent.click(screen.getByLabelText(ACTION_LABEL));
    fireEvent.click(screen.getByLabelText("Share card image"));
    const cardText = screen.getByTestId("highlight-share-card").textContent ?? "";
    if (!cardText.includes("Chapter 4, p. 88") || !cardText.includes("Cal Newport")) {
      throw new Error(mode + ": Reader HighlightShareCard missing locator or attributedTo, got " + JSON.stringify(cardText));
    }
  } finally {
    cleanup();
    store.close();
  }
}

console.log("READER_SHARE_CARD_META_OK");
`;
    const proc = Bun.spawnSync(["bun", "-e", script], {
      cwd: mobileRoot,
      env: process.env,
    });
    const stdout = proc.stdout.toString();
    const stderr = proc.stderr.toString();
    expect({ exitCode: proc.exitCode, stdout, stderr }).toEqual({
      exitCode: 0,
      stdout: expect.stringContaining("READER_SHARE_CARD_META_OK"),
      stderr: expect.any(String),
    });
  });
});

test("preview shows retained passages and always resets the delete option [control:mobile-impact-sheet]", async () => {
  const store = await createSeededStore();
  const { MobileRemovalSheet } =
    await import("../components/MobileRemovalSheet");
  const action = {
    kind: "delete_document",
    documentId: DOC_ID,
    includeHighlights: true,
  } as const;
  const saved: string[] = [];
  let cancelled = 0;
  const props = {
    sessionUserId: USER_ID,
    action,
    onSaved: (id: string) => saved.push(id),
    onClose: () => {
      cancelled += 1;
    },
  };
  const sheet = render(<MobileRemovalSheet {...props} />);
  const toggle = () => screen.getByLabelText("Also delete Highlights");
  expect(
    screen.getByText("Keep 1 Highlight as a standalone passage. Keep 1 card."),
  ).toBeTruthy();
  fireEvent.click(toggle());
  expect(
    screen.getByText("Delete 1 Highlight and retire 1 card."),
  ).toBeTruthy();
  fireEvent.click(screen.getByLabelText("Cancel removal"));
  expect(cancelled).toBe(1);
  expect(store.listOutbox()).toHaveLength(0);
  sheet.unmount();
  render(<MobileRemovalSheet {...props} />);
  expect(
    screen.getByText("Keep 1 Highlight as a standalone passage. Keep 1 card."),
  ).toBeTruthy();
  fireEvent.click(screen.getByLabelText("Confirm Delete Document"));
  expect(saved).toHaveLength(1);
  const item = store.getOutboxItem(saved[0] ?? "");
  expect(JSON.parse(item?.payload_json ?? "{}")).toMatchObject({
    action: { ...action, includeHighlights: false },
    spaceId: SPACE_ID,
  });
});
test("a rejected removal needs a current preview and another confirmation [control:mobile-review-change]", async () => {
  const store = await createSeededStore();
  const { listFailedOutboxEntries, retryFailedOutboxEntry } =
    await import("../lib/failed-outbox");
  const key = "earlier-change";
  const action = {
    kind: "delete_document",
    documentId: DOC_ID,
    includeHighlights: true,
  } as const;
  store.enqueueSyncOp({
    clientOpId: key,
    kind: "removal.confirm",
    spaceId: SPACE_ID,
    action,
    basis: {
      kind: "preview",
      expiresAt: "2026-01-01T08:01:00.000Z",
      previewKey: "f".repeat(64),
    },
  });
  store.markFailed(key, "stale_base: changed");
  await retryFailedOutboxEntry({ store, id: key });
  expect(store.getOutboxItem(key)?.status).toBe("failed");
  const original = globalThis.fetch;
  const requests: unknown[] = [];
  const next = { ...action, includeHighlights: false };
  try {
    globalThis.fetch = Object.assign(
      async (_: unknown, options?: RequestInit) => {
        requests.push(JSON.parse(String(options?.body)));
        return Response.json({
          action: next,
          title: "Updated source",
          highlightCount: 2,
          cardCount: 4,
          enrolmentCount: 1,
          previewKey: "e".repeat(64),
          expiresAt: "2030-01-01T08:00:00.000Z",
        });
      },
      { preconnect: original.preconnect },
    );
    render(
      <FailedSyncBanner
        items={listFailedOutboxEntries(store)}
        busyId={null}
        onRetry={() => {
          throw new Error("Unexpected Retry");
        }}
        onDiscard={() => {
          throw new Error("Unexpected Discard");
        }}
      />,
    );
    fireEvent.click(screen.getByLabelText("Review change"));
    fireEvent.click(screen.getByLabelText("Check current details"));
    await waitFor(() =>
      expect(screen.getByText("Updated source")).toBeTruthy(),
    );
    expect(
      screen.getByText(
        "Keep 2 Highlights as standalone passages. Keep 4 cards.",
      ),
    ).toBeTruthy();
    expect(requests).toEqual([{ action: next }]);
    expect(store.listOutbox({ status: "queued" })).toHaveLength(0);
    fireEvent.click(screen.getByLabelText("Confirm Delete Document"));
    expect(store.getOutboxItem(key)).toBeNull();
    const queued = store.listOutbox();
    expect(queued).toHaveLength(1);
    expect(JSON.parse(queued[0]?.payload_json ?? "{}")).toMatchObject({
      action: next,
      basis: { kind: "preview", previewKey: "e".repeat(64) },
    });
  } finally {
    globalThis.fetch = original;
  }
});
async function openSavedNote() {
  const store = await createSeededStore();
  const id = "22222222-2222-4222-8222-222222222295";
  const lost = "22222222-2222-4222-8222-222222222299";
  const bodyMarkdown =
    "Read [Original](almetia://document/" + lost + "?rel=supports).";
  store.applyDelta({
    cursorXid: 20,
    cursorSeq: 20,
    hasMore: false,
    documents: [],
    snapshots: [],
    highlights: [],
    recallCards: [],
    notes: [
      {
        id,
        spaceId: SPACE_ID,
        title: "Keep the text",
        slug: "keep-text",
        bodyMarkdown,
        syncSeq: 19,
        syncXid: 20,
        updatedAt: "2026-12-01T08:01:00.000Z",
        deletedAt: null,
      },
    ],
  });
  const { setMockRouteParams } = await import("./native");
  setMockRouteParams({ id });
  const { default: Note } = await import("../../app/notes/[id]");
  render(<Note />);
  await waitFor(() =>
    expect(
      screen.getByText("Source unavailable on this device · Original"),
    ).toBeTruthy(),
  );
  return { store, id, bodyMarkdown };
}

test("first Note enrolment explicitly requests practice without a card and keeps the Note visible", async () => {
  const { store, id } = await openSavedNote();
  fireEvent.click(screen.getByLabelText("Note actions"));
  fireEvent.click(screen.getByLabelText("Enrol in Daily Review"));
  const queued = store.listOutbox({ spaceId: SPACE_ID, status: "queued" });
  expect(queued).toHaveLength(1);
  expect(JSON.parse(queued[0]?.payload_json ?? "{}")).toEqual({
    clientOpId: queued[0]?.id,
    kind: "learning.enrolment.set",
    subject: { kind: "note", noteId: id },
    status: "active",
    enrolmentId: null,
  });
  expect(store.listRecallCards().filter((row) => row.note_id === id)).toEqual(
    [],
  );
  expect(store.getNoteById(id)?.title).toBe("Keep the text");
  expect(screen.getByText("Practice active. Pending sync.")).toBeTruthy();
  fireEvent.click(screen.getByLabelText("Note actions"));
  expect(screen.queryByLabelText("Enrol in Daily Review")).toBeNull();
  expect(screen.queryByLabelText("Resume Daily Review")).toBeNull();
  fireEvent.click(screen.getByLabelText("Close actions menu"));
});

test("a Note keeps editable text when its source is missing [control:mobile-note-source]", async () => {
  const { store, bodyMarkdown } = await openSavedNote();
  fireEvent.click(screen.getByLabelText("Note actions"));
  expect(screen.getByLabelText("Memorise")).toBeTruthy();
  fireEvent.click(screen.getByLabelText("Delete Note"));
  fireEvent.click(screen.getByLabelText("Cancel removal"));
  fireEvent.change(screen.getByLabelText("Note title"), {
    target: { value: "I can still edit" },
  });
  fireEvent.click(screen.getByLabelText("Save draft offline"));
  expect(store.listOutbox().map((item) => item.kind)).toEqual(["note.upsert"]);
  expect(JSON.parse(store.listOutbox()[0]?.payload_json ?? "{}")).toMatchObject(
    { title: "I can still edit", bodyMarkdown },
  );
});
