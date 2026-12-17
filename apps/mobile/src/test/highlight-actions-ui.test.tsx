import { afterEach, describe, expect, test } from "bun:test";
import {
  createLocalSpaceStore,
  type LocalSpaceStore,
  openAutoSqlite,
} from "@almetia/sqlite-sync";
import {
  cleanup,
  fireEvent,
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

    // 3. Share card PNG happy path -> captures & cleans temp file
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
        .some((row) => row.kind === "highlight.delete"),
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
});
