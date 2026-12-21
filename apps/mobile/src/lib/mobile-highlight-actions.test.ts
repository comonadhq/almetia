import {
  discardPendingRemoval,
  type MobileRemovalIntent,
  type MobileRemovalFacts,
  readRemoval,
  planRemoval,
  queueRemoval,
} from "./mobile-removal";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Result,
  SyncPushInputSchema,
  type TodayQuote,
  buildHighlightCitation,
} from "@almetia/schemas";
import {
  createLocalSpaceStore,
  flushOutbox,
  openAutoSqlite,
} from "@almetia/sqlite-sync";
import {
  createHighlightShareGuard,
  formatAttributedHighlightText,
  shareAttributedHighlightText,
  shareHighlightCardPng,
} from "./highlight-share";
import {
  applyHighlightAction,
  captureHighlightEditSessionBase,
  type HighlightActionEnv,
  highlightFlow,
  listAssignableProjectsForHighlight,
  mergePromotedHighlightRowKeys,
  resolveHighlightAction,
  resolveHighlightEditSaveBase,
  verifyHighlightContextLink,
} from "./mobile-highlight-actions";
import {
  queueMobileStandaloneHighlight,
  readVerifiedMobileHighlightsView,
  readVerifiedMobileProjectDetailView,
} from "./mobile-parity";
import { readVerifiedNoteDetail } from "./mobile-notes";
import { filterVisibleMobileTodayQuote } from "./mobile-quote";
import {
  readVerifiedMobileReviewSession,
  toggleMobileLearningEnrolment,
} from "./mobile-review";
import { createMobileSearchController } from "./mobile-search";
import {
  readVerifiedDocumentReaderView,
  resetMobileSpaceVerificationState,
} from "./mobile-space-view";
import { queueOfflineHighlight } from "./mobile-sync";
import {
  resetMobileSessionUser,
  syncMobileSessionUser,
} from "./sync-lifecycle";

const USER_ID = "user-s3-1";
const SPACE_ID = "11111111-1111-4111-8111-111111111111";
const DOC_ID = "22222222-2222-4222-8222-222222222221";
const DOC_EVICTED_ID = "22222222-2222-4222-8222-222222222222";
const HL_LIVE_ID = "33333333-3333-4333-8333-333333333331";
const HL_CONVERTED_ID = "33333333-3333-4333-8333-333333333332";
const HL_EVICTED_ID = "33333333-3333-4333-8333-333333333333";
const HL_DELETED_ID = "33333333-3333-4333-8333-333333333334";
const PROJECT_ID = "44444444-4444-4444-8444-444444444441";
const DELETED_PROJECT_ID = "44444444-4444-4444-8444-444444444442";
const CARD_LIVE_ID = "55555555-5555-4555-8555-555555555551";

const pinnedQuote: TodayQuote = {
  kind: "highlight",
  subject: { kind: "highlight", highlightId: HL_LIVE_ID },
  text: "Cognitive patience sustains deep attention.",
  note: null,
  documentId: DOC_ID,
  sourceTitle: "Deep Reading",
  author: "Maryanne Wolf",
  attributedTo: null,
  attributedWork: null,
  provenance: null,
  pinnedDate: "2026-12-18",
  pinnedAt: "2026-12-18T08:00:00.000Z",
  expiresAt: "2026-12-19T00:00:00.000Z",
};

async function createSeededStore() {
  resetMobileSpaceVerificationState();
  resetMobileSessionUser();
  const driver = await openAutoSqlite(":memory:");
  const store = createLocalSpaceStore(driver);
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  syncMobileSessionUser(USER_ID);
  store.applyDelta({
    cursorSeq: 20,
    cursorXid: 20,
    hasMore: false,
    documents: [
      {
        id: DOC_ID,
        spaceId: SPACE_ID,
        kind: "web",
        title: "Deep Reading",
        author: "Maryanne Wolf",
        canonicalUrl: "https://example.com/deep-reading",
        readingStatus: "archived",
        brainStatus: "evergreen",
        fetchStatus: "ready",
        readingProgress: 0.4,
        syncSeq: 1,
        syncXid: 1,
        updatedAt: "2026-12-18T09:00:00.000Z",
        deletedAt: null,
      },
      {
        id: DOC_EVICTED_ID,
        spaceId: SPACE_ID,
        kind: "web",
        title: "Evicted Essay",
        author: "Author Two",
        canonicalUrl: "https://example.com/evicted",
        readingStatus: "later",
        brainStatus: "reference",
        fetchStatus: "ready",
        readingProgress: 0.2,
        syncSeq: 2,
        syncXid: 2,
        updatedAt: "2026-12-18T09:01:00.000Z",
        deletedAt: null,
      },
    ],
    snapshots: [
      {
        id: "66666666-6666-4666-8666-666666666661",
        spaceId: SPACE_ID,
        documentId: DOC_ID,
        markdownContent:
          "# Deep Reading\n\nCognitive patience sustains deep attention across long passages.",
        extractedWith: "readability",
        contentHash: "snap-1",
        syncSeq: 3,
        syncXid: 3,
        capturedAt: "2026-12-18T09:02:00.000Z",
        deletedAt: null,
      },
    ],
    highlights: [
      {
        id: HL_LIVE_ID,
        spaceId: SPACE_ID,
        documentId: DOC_ID,
        text: "Cognitive patience sustains deep attention.",
        note: "Initial thought",
        color: "yellow",
        locationStart: "Chapter 2",
        provenance: null,
        attributedTo: null,
        attributedWork: null,
        attributedUrl: null,
        attributedLocator: null,
        convertedFromDocumentId: null,
        anchor: {
          version: 1,
          start: 16,
          end: 59,
          exact: "Cognitive patience sustains deep attention.",
        },
        contentHash: "hl-1",
        syncSeq: 10,
        syncXid: 10,
        updatedAt: "2026-12-18T09:05:00.000Z",
        deletedAt: null,
      },
      {
        id: HL_CONVERTED_ID,
        spaceId: SPACE_ID,
        documentId: null,
        text: "Converted standalone passage.",
        note: null,
        color: "blue",
        locationStart: null,
        provenance: "verified",
        attributedTo: "Cal Newport",
        attributedWork: "Deep Work",
        attributedUrl: null,
        attributedLocator: "p. 42",
        convertedFromDocumentId: "22222222-2222-4222-8222-222222222299",
        anchor: null,
        contentHash: "hl-2",
        syncSeq: 11,
        syncXid: 11,
        updatedAt: "2026-12-18T09:06:00.000Z",
        deletedAt: null,
      },
      {
        id: HL_EVICTED_ID,
        spaceId: SPACE_ID,
        documentId: DOC_EVICTED_ID,
        text: "Evicted document passage.",
        note: null,
        color: "green",
        locationStart: "p. 8",
        provenance: null,
        attributedTo: null,
        attributedWork: null,
        attributedUrl: null,
        attributedLocator: null,
        convertedFromDocumentId: null,
        anchor: null,
        contentHash: "hl-3",
        syncSeq: 12,
        syncXid: 12,
        updatedAt: "2026-12-18T09:07:00.000Z",
        deletedAt: null,
      },
      {
        id: HL_DELETED_ID,
        spaceId: SPACE_ID,
        documentId: DOC_ID,
        text: "Deleted server passage.",
        note: null,
        color: "pink",
        locationStart: null,
        provenance: null,
        attributedTo: null,
        attributedWork: null,
        attributedUrl: null,
        attributedLocator: null,
        convertedFromDocumentId: null,
        anchor: null,
        contentHash: "hl-4",
        syncSeq: 13,
        syncXid: 13,
        updatedAt: "2026-12-18T09:08:00.000Z",
        deletedAt: "2026-12-18T09:09:00.000Z",
      },
    ],
    recallCards: [
      {
        id: CARD_LIVE_ID,
        spaceId: SPACE_ID,
        highlightId: HL_LIVE_ID,
        noteId: null,
        mode: "cloze",
        front: "What sustains deep attention?",
        back: "Cognitive patience",
        dueAt: "2026-12-18T08:00:00.000Z",
        stability: 6.2,
        difficulty: 4.1,
        elapsedDays: 5,
        scheduledDays: 10,
        reps: 3,
        lapses: 1,
        state: 2,
        lastReviewAt: "2026-12-13T08:00:00.000Z",
        muted: false,
        syncSeq: 14,
        syncXid: 14,
        createdAt: "2026-12-01T08:00:00.000Z",
        updatedAt: "2026-12-18T09:10:00.000Z",
        deletedAt: null,
      },
    ],
    notes: [],
    projects: [
      {
        id: PROJECT_ID,
        spaceId: SPACE_ID,
        name: "Reading Research",
        descriptionMarkdown: "",
        status: "active",
        learningPaused: false,
        syncSeq: 15,
        syncXid: 15,
        updatedAt: "2026-12-18T09:11:00.000Z",
        deletedAt: null,
      },
      {
        id: DELETED_PROJECT_ID,
        spaceId: SPACE_ID,
        name: "Removed Project",
        descriptionMarkdown: "",
        status: "archived",
        learningPaused: false,
        syncSeq: 16,
        syncXid: 16,
        updatedAt: "2026-12-18T09:12:00.000Z",
        deletedAt: "2026-12-18T09:13:00.000Z",
      },
    ],
    projectItems: [
      {
        id: "77777777-7777-4777-8777-777777777771",
        spaceId: SPACE_ID,
        projectId: PROJECT_ID,
        documentId: null,
        highlightId: HL_LIVE_ID,
        noteId: null,
        syncSeq: 17,
        syncXid: 17,
        updatedAt: "2026-12-18T09:14:00.000Z",
        deletedAt: null,
      },
    ],
  });

  const env: HighlightActionEnv = {
    sessionUserId: USER_ID,
    getStore: () => store,
    nowIso: () => "2026-12-18T12:00:00.000Z",
  };
  return { store, env };
}

beforeEach(() => {
  resetMobileSpaceVerificationState();
  resetMobileSessionUser();
});

afterEach(() => {
  resetMobileSpaceVerificationState();
  resetMobileSessionUser();
});

describe("mobile Highlight actions, card share, context verification, and tombstones", () => {
  test("[criterion:ACT-1] [control:reading-s3-context-links] verifies Document and Highlight pairs for live, evicted, converted, deleted, and unauthorized records", async () => {
    const { store, env } = await createSeededStore();
    try {
      expect(
        verifyHighlightContextLink(env, {
          highlightId: HL_LIVE_ID,
          expectedDocumentId: DOC_ID,
        }),
      ).toEqual({
        kind: "document_highlight",
        documentId: DOC_ID,
        highlightId: HL_LIVE_ID,
        href: `/document/${DOC_ID}`,
      });

      expect(
        verifyHighlightContextLink(env, {
          highlightId: HL_EVICTED_ID,
          expectedDocumentId: DOC_EVICTED_ID,
        }),
      ).toEqual({
        kind: "document_highlight",
        documentId: DOC_EVICTED_ID,
        highlightId: HL_EVICTED_ID,
        href: `/document/${DOC_EVICTED_ID}`,
        warning: "snapshot_evicted",
      });

      expect(
        verifyHighlightContextLink(env, {
          highlightId: HL_CONVERTED_ID,
        }),
      ).toEqual({
        kind: "standalone_highlight",
        highlightId: HL_CONVERTED_ID,
        href: "/highlights",
        convertedFromDocumentId: "22222222-2222-4222-8222-222222222299",
      });

      expect(
        verifyHighlightContextLink(env, {
          highlightId: HL_DELETED_ID,
          expectedDocumentId: DOC_ID,
        }),
      ).toMatchObject({
        kind: "unavailable",
        reason: "deleted",
      });

      expect(
        verifyHighlightContextLink(
          { ...env, sessionUserId: null },
          { highlightId: HL_LIVE_ID },
        ),
      ).toMatchObject({
        kind: "unavailable",
        reason: "unauthorized",
      });
    } finally {
      store.close();
    }
  });

  test("[criterion:ACT-2] [control:reading-s3-card-share-fallback] falls back to attributed text on PNG failure or cancel, cleans temp files, and prevents repeated shares on retry", async () => {
    const attribution = {
      text: "Cognitive patience sustains deep attention.",
      note: "Core thesis",
      sourceTitle: "Deep Reading",
      author: "Maryanne Wolf",
      locator: "Chapter 2",
      url: "https://example.com/deep-reading",
    };
    const formatted = formatAttributedHighlightText(attribution);
    expect(formatted).toContain(
      '"Cognitive patience sustains deep attention."',
    );
    expect(formatted).toContain("Deep Reading | Maryanne Wolf | Chapter 2");

    // 1. Capture failure -> fallback text share, zero leaked temp files, idempotent retry
    const guard1 = createHighlightShareGuard();
    let captureAttempts = 0;
    let textShares: string[] = [];
    const deletedFiles: string[] = [];

    const failCaptureOutcome = await shareHighlightCardPng(attribution, {
      viewRef: null,
      requestId: "req-fail-capture",
      guard: guard1,
      runtime: {
        captureCard: async () => {
          captureAttempts += 1;
          throw new Error("GPU capture unavailable");
        },
        shareText: async ({ message }) => {
          textShares.push(message);
          return { action: "sharedAction" };
        },
        deleteTempFile: async (uri) => {
          deletedFiles.push(uri);
        },
      },
    });
    expect(failCaptureOutcome).toMatchObject({
      kind: "shared_text",
      fallbackFromCard: true,
      cleanedUp: true,
    });
    expect(textShares).toEqual([formatted]);

    // Retrying the same requestId produces 0 repeated shares
    const retryAfterFallback = await shareHighlightCardPng(attribution, {
      viewRef: null,
      requestId: "req-fail-capture",
      guard: guard1,
      runtime: {
        captureCard: async () => {
          captureAttempts += 1;
          return "file:///tmp/should-not-run.png";
        },
        shareText: async ({ message }) => {
          textShares.push(message);
          return { action: "sharedAction" };
        },
      },
    });
    expect(retryAfterFallback).toMatchObject({
      kind: "shared_text",
      replayed: true,
    });
    expect(captureAttempts).toBe(1);
    expect(textShares).toHaveLength(1);

    // 2. Share cancel after PNG file creation -> cleans temp file in finally AND falls back to attributed text
    textShares = [];
    const cancelledTempUri = "file:///tmp/almetia-card-cancel.png";
    const cancelOutcome = await shareHighlightCardPng(attribution, {
      viewRef: null,
      requestId: "req-cancel-png",
      guard: createHighlightShareGuard(),
      runtime: {
        captureCard: async () => cancelledTempUri,
        isFileSharingAvailable: async () => true,
        shareFile: async () => ({ cancelled: true }),
        shareText: async ({ message }) => {
          textShares.push(message);
          return { action: "sharedAction" };
        },
        deleteTempFile: async (uri) => {
          deletedFiles.push(uri);
        },
      },
    });
    expect(cancelOutcome).toMatchObject({
      kind: "shared_text",
      fallbackFromCard: true,
      cleanedUp: true,
    });
    expect(deletedFiles).toContain(cancelledTempUri);
    expect(textShares).toEqual([formatted]);

    // 3. Successful PNG share -> cleans temp file in finally AND retry repeats 0 times
    const guard3 = createHighlightShareGuard();
    const okTempUri = "file:///tmp/almetia-card-ok.png";
    let fileShares = 0;
    const okOutcome = await shareHighlightCardPng(attribution, {
      viewRef: null,
      requestId: "req-ok-png",
      guard: guard3,
      runtime: {
        captureCard: async () => okTempUri,
        isFileSharingAvailable: async () => true,
        shareFile: async () => {
          fileShares += 1;
          return { cancelled: false };
        },
        deleteTempFile: async (uri) => {
          deletedFiles.push(uri);
        },
      },
    });
    expect(okOutcome).toEqual({
      kind: "shared_card",
      fileUri: okTempUri,
      cleanedUp: true,
    });
    expect(deletedFiles).toContain(okTempUri);
    expect(fileShares).toBe(1);

    const retryOk = await shareHighlightCardPng(attribution, {
      viewRef: null,
      requestId: "req-ok-png",
      guard: guard3,
      runtime: {
        captureCard: async () => okTempUri,
        isFileSharingAvailable: async () => true,
        shareFile: async () => {
          fileShares += 1;
          return { cancelled: false };
        },
      },
    });
    expect(retryOk).toMatchObject({ kind: "shared_card", replayed: true });
    expect(fileShares).toBe(1);
  });

  test("[criterion:ACT-3] [control:reading-s3-enrolment-tombstones] toggles Learning Enrolment without moving FSRS and hides deleted Highlights across Reader, Highlights, Projects, Search, Review, and Quote of the Day", async () => {
    const { store, env } = await createSeededStore();
    try {
      // Explicit Learning Enrolment via highlightFlow -> changes eligibility only, FSRS unchanged
      const enrolResult = await highlightFlow(env, {
        kind: "set_enrolment",
        highlightId: HL_LIVE_ID,
        status: "active",
      });
      expect(enrolResult.ok).toBe(true);
      const reviewAfterEnrol = readVerifiedMobileReviewSession({
        sessionUserId: USER_ID,
        getStore: () => store,
        nowIso: "2026-12-18T12:00:00.000Z",
      });
      expect(reviewAfterEnrol.recall.length).toBe(1);
      expect(store.listRecallCards()[0]).toMatchObject({
        id: CARD_LIVE_ID,
        stability: 6.2,
        difficulty: 4.1,
        elapsed_days: 5,
        scheduled_days: 10,
        reps: 3,
        lapses: 1,
        state: 2,
      });

      // Also verify toggleMobileLearningEnrolment passes existing base revisions when synced
      toggleMobileLearningEnrolment({
        sessionUserId: USER_ID,
        getStore: () => store,
        subject: { kind: "highlight", highlightId: HL_LIVE_ID },
        status: "paused",
        createdAtIso: "2026-12-18T12:00:01.000Z",
      });
      expect(
        readVerifiedMobileReviewSession({
          sessionUserId: USER_ID,
          getStore: () => store,
          nowIso: "2026-12-18T12:00:00.000Z",
        }).recall.length,
      ).toBe(0);

      // Re-enrol then edit note/color offline and confirm Reader + Highlights overlays
      await highlightFlow(
        { ...env, nowIso: () => "2026-12-18T12:00:02.000Z" },
        {
          kind: "set_enrolment",
          highlightId: HL_LIVE_ID,
          status: "active",
        },
      );
      const editResult = await highlightFlow(env, {
        kind: "update",
        highlightId: HL_LIVE_ID,
        patch: { note: "Edited note", color: "purple" },
      });
      expect(editResult.ok).toBe(true);

      const readerBeforeDelete = readVerifiedDocumentReaderView({
        documentId: DOC_ID,
        targetHighlightId: HL_LIVE_ID,
        sessionUserId: USER_ID,
        getStore: () => store,
      });
      expect(readerBeforeDelete.highlights[0]).toMatchObject({
        id: HL_LIVE_ID,
        note: "Edited note",
        color: "purple",
        enrolled: true,
      });
      expect(readerBeforeDelete.targetHighlightDeleted).toBe(false);

      // Delete Highlight offline -> hidden immediately across ALL 6 surfaces
      const deleteResult = await highlightFlow(env, {
        kind: "delete",
        highlightId: HL_LIVE_ID,
      });
      expect(deleteResult.ok).toBe(true);
      const deleteOpId =
        deleteResult.ok && deleteResult.value.event.kind === "deleted"
          ? deleteResult.value.event.clientOpId
          : "";

      // 1. Reader
      const readerAfterDelete = readVerifiedDocumentReaderView({
        documentId: DOC_ID,
        targetHighlightId: HL_LIVE_ID,
        sessionUserId: USER_ID,
        getStore: () => store,
      });
      expect(
        readerAfterDelete.highlights.some((h) => h.id === HL_LIVE_ID),
      ).toBe(false);
      expect(readerAfterDelete.targetHighlightDeleted).toBe(true);

      // 2. Highlights list
      const hlView = readVerifiedMobileHighlightsView({
        sessionUserId: USER_ID,
        getStore: () => store,
      });
      expect(hlView.items.some((h) => h.id === HL_LIVE_ID)).toBe(false);

      // 3. Project detail
      const projView = readVerifiedMobileProjectDetailView({
        sessionUserId: USER_ID,
        getStore: () => store,
        projectId: PROJECT_ID,
      });
      expect(projView.highlights.some((h) => h.id === HL_LIVE_ID)).toBe(false);

      // 4. Search (offline FTS5 + pending overlay)
      const searchCtrl = createMobileSearchController({
        apiBaseUrl: "http://api.local",
        getStore: () => store,
        fetchFn: async () => {
          throw new Error("offline");
        },
      });
      const searchResult = await searchCtrl.search({
        session: { user: { id: USER_ID }, access_token: "tok" },
        query: "patience",
        readingStatuses: ["inbox", "later", "archived"],
        offline: true,
      });
      expect(searchResult.ok).toBe(true);
      if (searchResult.ok) {
        expect(
          searchResult.value.hits.some(
            (item) => item.kind === "highlight" && item.id === HL_LIVE_ID,
          ),
        ).toBe(false);
      }

      // 5. Daily Review (Recall + Rediscover + Reflect)
      const reviewAfterDelete = readVerifiedMobileReviewSession({
        sessionUserId: USER_ID,
        getStore: () => store,
        nowIso: "2026-12-18T12:00:00.000Z",
      });
      expect(
        reviewAfterDelete.items.some(
          (item) =>
            item.subject.kind === "highlight" &&
            item.subject.highlightId === HL_LIVE_ID,
        ),
      ).toBe(false);

      // 6. Quote of the Day
      expect(
        filterVisibleMobileTodayQuote(pinnedQuote, store, SPACE_ID),
      ).toBeNull();

      // Undo delete before sync restores Highlight immediately
      const undoResult = await highlightFlow(env, {
        kind: "undo_delete",
        outboxOpId: deleteOpId,
        highlightId: HL_LIVE_ID,
      });
      expect(undoResult.ok).toBe(true);
      expect(
        filterVisibleMobileTodayQuote(pinnedQuote, store, SPACE_ID),
      ).not.toBeNull();
      expect(
        readVerifiedDocumentReaderView({
          documentId: DOC_ID,
          sessionUserId: USER_ID,
          getStore: () => store,
        }).highlights.some((h) => h.id === HL_LIVE_ID),
      ).toBe(true);
    } finally {
      store.close();
    }
  });

  test("[criterion:OPS-8] [control:reading-s3-kleisli-draft-actions] queues dependent actions on local draft Highlight and preserves first errors across resolveHighlightAction >=> applyHighlightAction", async () => {
    const { store, env } = await createSeededStore();
    try {
      const draftId = "99999999-9999-4999-8999-999999999991";
      queueOfflineHighlight(store, {
        id: draftId,
        documentId: DOC_ID,
        text: "Fresh offline draft highlight",
        color: "yellow",
        spaceId: SPACE_ID,
      });

      const editRes = await highlightFlow(env, {
        kind: "update",
        highlightId: draftId,
        patch: { note: "Note on draft", color: "green" },
      });
      expect(editRes.ok).toBe(true);
      if (editRes.ok && editRes.value.event.kind === "updated") {
        expect(editRes.value.event.dependsOnOpId).toBe(draftId);
        const queuedEdit = store.getOutboxItem(editRes.value.event.clientOpId);
        expect(queuedEdit?.depends_on_op_id).toBe(draftId);
        expect(queuedEdit?.pending_highlight_id).toBe(draftId);
      }

      const projRes = await highlightFlow(env, {
        kind: "assign_project",
        highlightId: draftId,
        projectId: PROJECT_ID,
        mode: "add",
      });
      expect(projRes.ok).toBe(true);
      if (
        projRes.ok &&
        projRes.value.event.kind === "project_membership_updated"
      ) {
        expect(projRes.value.event.dependsOnOpId).toBe(draftId);
      }

      // First error preserved: empty patch fails in resolve without writing to outbox
      const outboxBefore = store.countPendingOutbox(SPACE_ID);
      const invalidPlan = resolveHighlightAction(env, {
        kind: "update",
        highlightId: draftId,
        patch: {},
      });
      expect(invalidPlan).toEqual({
        ok: false,
        error: {
          kind: "invalid_input",
          message: "At least one Highlight field must be changed.",
        },
      });
      const invalidFlow = await highlightFlow(env, {
        kind: "update",
        highlightId: draftId,
        patch: {},
      });
      expect(invalidFlow.ok).toBe(false);
      if (!invalidFlow.ok && !invalidPlan.ok) {
        expect(invalidFlow.error).toEqual(invalidPlan.error);
      }
      expect(store.countPendingOutbox(SPACE_ID)).toBe(outboxBefore);

      // Deleted Project rejected cleanly without enqueueing
      const deletedProjRes = await highlightFlow(env, {
        kind: "assign_project",
        highlightId: draftId,
        projectId: DELETED_PROJECT_ID,
        mode: "add",
      });
      expect(deletedProjRes).toMatchObject({
        ok: false,
        error: { kind: "not_found" },
      });

      // Undo after dispatched returns conflict error
      const delPlan = resolveHighlightAction(env, {
        kind: "delete",
        highlightId: HL_LIVE_ID,
      });
      expect(delPlan.ok).toBe(true);
      if (delPlan.ok) {
        const appliedDel = await applyHighlightAction(env, delPlan.value);
        expect(appliedDel.ok).toBe(true);
        if (appliedDel.ok && appliedDel.value.event.kind === "deleted") {
          store.markOutboxDispatched([appliedDel.value.event.clientOpId]);
          const lateUndo = await highlightFlow(env, {
            kind: "undo_delete",
            outboxOpId: appliedDel.value.event.clientOpId,
            highlightId: HL_LIVE_ID,
          });
          expect(lateUndo).toMatchObject({
            ok: false,
            error: { kind: "conflict" },
          });
        }
      }
    } finally {
      store.close();
    }
  });

  test("queues offline standalone Highlight edits, project assignments, and enrolments behind standalone create and resolves them to the server UUID on sync", async () => {
    const { store, env } = await createSeededStore();
    try {
      const draftOpId = "standalone-draft-op-1";
      const serverStandaloneId = "33333333-3333-4333-8333-333333333399";
      const queuedCreate = queueMobileStandaloneHighlight({
        sessionUserId: USER_ID,
        getStore: () => store,
        text: "Offline standalone thought",
        attributedWork: "Pocket Notebook",
        clientOpId: draftOpId,
        nowIso: "2026-12-18T11:59:00.000Z",
      });
      expect(queuedCreate).toEqual({ kind: "ok", clientOpId: draftOpId });

      const editRes = await highlightFlow(env, {
        kind: "update",
        highlightId: draftOpId,
        patch: { note: "Updated standalone note" },
        clientOpId: "88888888-8888-4888-8888-888888888861",
      });
      expect(editRes.ok).toBe(true);
      if (editRes.ok && editRes.value.event.kind === "updated") {
        expect(editRes.value.event.dependsOnOpId).toBe(draftOpId);
      }

      const projRes = await highlightFlow(env, {
        kind: "assign_project",
        highlightId: draftOpId,
        projectId: PROJECT_ID,
        mode: "add",
        clientOpId: "88888888-8888-4888-8888-888888888862",
      });
      expect(projRes.ok).toBe(true);
      if (
        projRes.ok &&
        projRes.value.event.kind === "project_membership_updated"
      ) {
        expect(projRes.value.event.dependsOnOpId).toBe(draftOpId);
      }

      const enrolRes = await highlightFlow(env, {
        kind: "set_enrolment",
        highlightId: draftOpId,
        status: "active",
        clientOpId: "88888888-8888-4888-8888-888888888863",
      });
      expect(enrolRes.ok).toBe(true);
      if (enrolRes.ok && enrolRes.value.event.kind === "enrolment_updated") {
        expect(enrolRes.value.event.dependsOnOpId).toBe(draftOpId);
      }

      expect(
        store.getOutboxItem("88888888-8888-4888-8888-888888888861")
          ?.depends_on_op_id,
      ).toBe(draftOpId);

      // Before sync, offline Highlights overlay reflects the edited note, project, and enrolment on the draft.
      const beforeSync = readVerifiedMobileHighlightsView({
        sessionUserId: USER_ID,
        getStore: () => store,
        filter: "standalone",
      });
      const draftItem = beforeSync.items.find((item) => item.id === draftOpId);
      expect(draftItem).toMatchObject({
        id: draftOpId,
        note: "Updated standalone note",
        enrolled: true,
        projectIds: [PROJECT_ID],
      });

      const sentOps: ReturnType<typeof SyncPushInputSchema.parse>["ops"] = [];
      const flushReport = await flushOutbox({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "tok",
        nowIso: "2026-12-18T12:21:00.000Z",
        fetchFn: async (_url, init) => {
          const parsed = SyncPushInputSchema.parse(
            JSON.parse(String(init?.body ?? "{}")),
          );
          sentOps.push(...parsed.ops);
          return new Response(
            JSON.stringify({
              results: parsed.ops.map((op) =>
                op.kind === "highlight.standalone.create"
                  ? {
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
                        attributedWork: "Pocket Notebook",
                        syncSeq: 70,
                        syncXid: 170,
                        updatedAt: "2026-12-18T12:21:00.000Z",
                      },
                    }
                  : {
                      clientOpId: op.clientOpId,
                      kind: op.kind,
                      status: "applied",
                      replayed: false,
                      entityId: serverStandaloneId,
                    },
              ),
            }),
            { status: 200 },
          );
        },
      });
      expect(flushReport.flushedCount).toBe(4);
      expect(flushReport.failedCount).toBe(0);
      expect(sentOps).toMatchObject([
        { kind: "highlight.standalone.create", clientOpId: draftOpId },
        {
          kind: "highlight.standalone.update",
          id: serverStandaloneId,
          baseSyncSeq: 70,
          note: "Updated standalone note",
        },
        {
          kind: "project.items.add",
          projectId: PROJECT_ID,
          items: [{ kind: "highlight", highlightId: serverStandaloneId }],
        },
        {
          kind: "learning.enrolment.set",
          subject: { kind: "highlight", highlightId: serverStandaloneId },
          status: "active",
        },
      ]);
      expect(store.listOutbox({ spaceId: SPACE_ID })).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("exposes persisted and queued Project memberships on Document Reader Highlights", async () => {
    const { store, env } = await createSeededStore();
    try {
      const initialView = readVerifiedDocumentReaderView({
        documentId: DOC_ID,
        sessionUserId: USER_ID,
        getStore: () => store,
      });
      expect(
        initialView.highlights.find((hl) => hl.id === HL_LIVE_ID)?.project_ids,
      ).toEqual([PROJECT_ID]);

      const removeRes = await highlightFlow(env, {
        kind: "assign_project",
        highlightId: HL_LIVE_ID,
        projectId: PROJECT_ID,
        mode: "remove",
      });
      expect(removeRes.ok).toBe(true);
      const afterRemove = readVerifiedDocumentReaderView({
        documentId: DOC_ID,
        sessionUserId: USER_ID,
        getStore: () => store,
      });
      expect(
        afterRemove.highlights.find((hl) => hl.id === HL_LIVE_ID)?.project_ids,
      ).toEqual([]);

      const addRes = await highlightFlow(env, {
        kind: "assign_project",
        highlightId: HL_LIVE_ID,
        projectId: PROJECT_ID,
        mode: "add",
      });
      expect(addRes.ok).toBe(true);
      const afterAdd = readVerifiedDocumentReaderView({
        documentId: DOC_ID,
        sessionUserId: USER_ID,
        getStore: () => store,
      });
      expect(
        afterAdd.highlights.find((hl) => hl.id === HL_LIVE_ID)?.project_ids,
      ).toEqual([PROJECT_ID]);

      const draftId = "66666666-6666-4666-8666-666666666677";
      queueOfflineHighlight(store, {
        id: draftId,
        documentId: DOC_ID,
        text: "Draft reader highlight",
        spaceId: SPACE_ID,
      });
      const draftAdd = await highlightFlow(env, {
        kind: "assign_project",
        highlightId: draftId,
        projectId: PROJECT_ID,
        mode: "add",
      });
      expect(draftAdd.ok).toBe(true);
      const withDraft = readVerifiedDocumentReaderView({
        documentId: DOC_ID,
        sessionUserId: USER_ID,
        getStore: () => store,
      });
      expect(
        withDraft.highlights.find((hl) => hl.id === draftId)?.project_ids,
      ).toEqual([PROJECT_ID]);
    } finally {
      store.close();
    }
  });

  test("rebases highlightFlow re-enrolment queued while toggleMobileLearningEnrolment pause is in flight", async () => {
    const { store, env } = await createSeededStore();
    try {
      const enrolId = "99999999-9999-4999-8999-999999999901";
      store.applyDelta({
        cursorSeq: 20,
        cursorXid: 120,
        hasMore: false,
        documents: [],
        snapshots: [],
        highlights: [],
        recallCards: [],
        notes: [],
        learningEnrolments: [
          {
            id: enrolId,
            spaceId: SPACE_ID,
            highlightId: HL_LIVE_ID,
            noteId: null,
            status: "active",
            enrolledAt: "2026-12-18T11:00:00.000Z",
            syncSeq: 20,
            syncXid: 120,
            updatedAt: "2026-12-18T11:00:00.000Z",
            deletedAt: null,
          },
        ],
      });

      const pauseOutcome = toggleMobileLearningEnrolment({
        sessionUserId: USER_ID,
        getStore: () => store,
        subject: { kind: "highlight", highlightId: HL_LIVE_ID },
        status: "paused",
        clientOpId: "88888888-8888-4888-8888-888888888881",
        createdAtIso: "2026-12-18T12:00:01.000Z",
      });
      expect(pauseOutcome.kind).toBe("ok");

      let serverSeq = 20;
      let serverUpdatedAt = "2026-12-18T11:00:00.000Z";
      let queuedReenrol = false;

      const fetchFn = async (_url: string, init?: RequestInit) => {
        const parsed = SyncPushInputSchema.parse(
          JSON.parse(String(init?.body ?? "{}")),
        );
        if (!queuedReenrol) {
          queuedReenrol = true;
          const reenrol = await highlightFlow(
            { ...env, nowIso: () => "2026-12-18T12:00:02.000Z" },
            {
              kind: "set_enrolment",
              highlightId: HL_LIVE_ID,
              status: "active",
              clientOpId: "88888888-8888-4888-8888-888888888882",
            },
          );
          expect(reenrol.ok).toBe(true);
        }
        return new Response(
          JSON.stringify({
            results: parsed.ops.map((op) => {
              if (op.kind !== "learning.enrolment.set") {
                return {
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "applied",
                  replayed: false,
                };
              }
              if (
                (op.baseSyncSeq !== undefined && op.baseSyncSeq < serverSeq) ||
                (op.baseUpdatedAt !== undefined &&
                  Date.parse(op.baseUpdatedAt) < Date.parse(serverUpdatedAt))
              ) {
                return {
                  clientOpId: op.clientOpId,
                  kind: op.kind,
                  status: "conflict",
                  replayed: false,
                  reason: "stale_base",
                  message: "Stale enrolment base",
                };
              }
              serverSeq += 1;
              serverUpdatedAt = `2026-12-18T12:${String(serverSeq).padStart(2, "0")}:00.000Z`;
              return {
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "applied",
                replayed: false,
                entityId: enrolId,
                serverRecord: {
                  id: enrolId,
                  highlightId: HL_LIVE_ID,
                  noteId: null,
                  status: op.status,
                  enrolledAt: "2026-12-18T11:00:00.000Z",
                  syncSeq: serverSeq,
                  syncXid: 100 + serverSeq,
                  updatedAt: serverUpdatedAt,
                },
              };
            }),
          }),
          { status: 200 },
        );
      };

      const r1 = await flushOutbox({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "tok",
        nowIso: "2026-12-18T12:01:00.000Z",
        fetchFn,
      });
      expect(r1.flushedCount).toBe(1);
      expect(r1.failedCount).toBe(0);

      const r2 = await flushOutbox({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "tok",
        nowIso: "2026-12-18T12:02:00.000Z",
        fetchFn,
      });
      expect(r2.flushedCount).toBe(1);
      expect(r2.failedCount).toBe(0);
      expect(
        store
          .listLearningEnrolments()
          .find((row) => row.highlight_id === HL_LIVE_ID),
      ).toMatchObject({
        status: "active",
        sync_seq: 22,
      });
    } finally {
      store.close();
    }
  });

  test("blocks deleting a deduplicated Highlight by stale draft ID after restart while allowing deletion by live server ID", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r1-f2-"));
    const dbPath = join(dir, "space.sqlite");
    const staleDraftId = "66666666-6666-4666-8666-666666666682";
    const createOpId = "77777777-7777-4777-8777-777777777782";
    try {
      const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store1.initSchema();
        store1.setActiveSpaceOwner(SPACE_ID, USER_ID);
        store1.applyDelta({
          cursorSeq: 10,
          cursorXid: 110,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [
            {
              id: HL_LIVE_ID,
              spaceId: SPACE_ID,
              documentId: DOC_ID,
              text: "Existing canonical highlight",
              note: "Keep me",
              color: "yellow",
              locationStart: null,
              provenance: "document",
              attributedTo: null,
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              contentHash: "hash-canonical-r1-f2",
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T10:00:00.000Z",
              deletedAt: null,
            },
          ],
          recallCards: [],
          notes: [],
        });

        store1.enqueueSyncOp(
          {
            clientOpId: createOpId,
            kind: "highlight.create",
            documentId: DOC_ID,
            text: "Existing canonical highlight",
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T10:04:00.000Z",
            pendingHighlightId: staleDraftId,
          },
        );

        const flushRes = await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "tok",
          nowIso: "2026-12-18T10:05:00.000Z",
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
                  replayed: false,
                  deduplicated: true,
                  entityId: HL_LIVE_ID,
                  serverRecord: {
                    id: HL_LIVE_ID,
                    documentId: DOC_ID,
                    text: "Existing canonical highlight",
                    note: "Keep me",
                    color: "yellow",
                    syncSeq: 10,
                    syncXid: 110,
                    updatedAt: "2026-12-18T10:00:00.000Z",
                  },
                })),
              }),
              { status: 200 },
            );
          },
        });
        expect(flushRes.flushedCount).toBe(1);
      } finally {
        store1.close();
      }

      // Reopen on-disk SQLite after restart
      const store2 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        syncMobileSessionUser(USER_ID);
        const env2: HighlightActionEnv = {
          sessionUserId: USER_ID,
          getStore: () => store2,
          nowIso: () => "2026-12-18T10:10:00.000Z",
        };

        const blockedByDraft = await highlightFlow(env2, {
          kind: "delete",
          highlightId: staleDraftId,
        });
        expect(blockedByDraft.ok).toBe(false);
        if (!blockedByDraft.ok) {
          expect(blockedByDraft.error.kind).toBe("conflict");
        }
        expect(store2.listOutbox({ spaceId: SPACE_ID })).toEqual([]);
        expect(store2.getHighlightById(HL_LIVE_ID, SPACE_ID)?.id).toBe(
          HL_LIVE_ID,
        );

        const blockedByCreateOpId = await highlightFlow(env2, {
          kind: "delete",
          highlightId: createOpId,
        });
        expect(blockedByCreateOpId.ok).toBe(false);
        expect(store2.listOutbox({ spaceId: SPACE_ID })).toEqual([]);

        const allowedByLiveId = await highlightFlow(env2, {
          kind: "delete",
          highlightId: HL_LIVE_ID,
        });
        expect(allowedByLiveId.ok).toBe(true);
        expect(
          store2
            .listOutbox({ spaceId: SPACE_ID })
            .filter((item) => item.kind === "highlight.delete"),
        ).toHaveLength(1);
      } finally {
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("holds Document and Standalone Highlight edits queued after revisionless create replays across restart until delta pull delivers revisions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r1-f3-"));
    const dbPath = join(dir, "space.sqlite");
    const docDraftId = "66666666-6666-4666-8666-666666666693";
    const docCreateOpId = "77777777-7777-4777-8777-777777777793";
    const docServerId = "33333333-3333-4333-8333-333333333393";
    const standaloneCreateOpId = "77777777-7777-4777-8777-777777777794";
    const standaloneServerId = "33333333-3333-4333-8333-333333333394";
    try {
      const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store1.initSchema();
        store1.setActiveSpaceOwner(SPACE_ID, USER_ID);
        store1.enqueueSyncOp(
          {
            clientOpId: docCreateOpId,
            kind: "highlight.create",
            documentId: DOC_ID,
            text: "Doc highlight created via legacy replay",
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T11:00:00.000Z",
            pendingHighlightId: docDraftId,
          },
        );
        store1.enqueueSyncOp(
          {
            clientOpId: standaloneCreateOpId,
            kind: "highlight.standalone.create",
            text: "Standalone highlight created via legacy replay",
            provenance: "unverified",
          },
          {
            spaceId: SPACE_ID,
            createdAtIso: "2026-12-18T11:00:01.000Z",
            pendingHighlightId: standaloneCreateOpId,
          },
        );

        const ackRes = await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "tok",
          nowIso: "2026-12-18T11:01:00.000Z",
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
                  entityId:
                    op.kind === "highlight.create"
                      ? docServerId
                      : standaloneServerId,
                })),
              }),
              { status: 200 },
            );
          },
        });
        expect(ackRes.flushedCount).toBe(2);
      } finally {
        store1.close();
      }

      // Restart before delta pull arrives
      const store2 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        syncMobileSessionUser(USER_ID);
        const env2: HighlightActionEnv = {
          sessionUserId: USER_ID,
          getStore: () => store2,
          nowIso: () => "2026-12-18T11:02:00.000Z",
        };

        const editDocByDraft = await highlightFlow(env2, {
          kind: "update",
          highlightId: docDraftId,
          patch: { note: "Edited doc via draft ID" },
        });
        expect(editDocByDraft.ok).toBe(true);

        const editDocByServer = await highlightFlow(env2, {
          kind: "update",
          highlightId: docServerId,
          patch: { color: "blue" },
        });
        expect(editDocByServer.ok).toBe(true);

        const editStandaloneByDraft = await highlightFlow(env2, {
          kind: "update",
          highlightId: standaloneCreateOpId,
          patch: { note: "Edited standalone via draft ID" },
        });
        expect(editStandaloneByDraft.ok).toBe(true);

        const editStandaloneByServer = await highlightFlow(env2, {
          kind: "update",
          highlightId: standaloneServerId,
          patch: { color: "green" },
        });
        expect(editStandaloneByServer.ok).toBe(true);

        let sentBeforeDelta = 0;
        const heldFlush = await flushOutbox({
          store: store2,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "tok",
          nowIso: "2026-12-18T11:03:00.000Z",
          fetchFn: async () => {
            sentBeforeDelta += 1;
            return new Response(JSON.stringify({ results: [] }), {
              status: 200,
            });
          },
        });
        expect(sentBeforeDelta).toBe(0);
        expect(heldFlush.flushedCount).toBe(0);
        expect(heldFlush.failedCount).toBe(0);
        expect(heldFlush.queuedCount).toBe(4);

        // Delta pull delivers authoritative revisions
        store2.applyDelta({
          cursorSeq: 41,
          cursorXid: 141,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [
            {
              id: docServerId,
              spaceId: SPACE_ID,
              documentId: DOC_ID,
              text: "Doc highlight created via legacy replay",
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
              contentHash: "hash-revless-doc",
              syncSeq: 40,
              syncXid: 140,
              updatedAt: "2026-12-18T11:00:30.000Z",
              deletedAt: null,
            },
            {
              id: standaloneServerId,
              spaceId: SPACE_ID,
              documentId: null,
              text: "Standalone highlight created via legacy replay",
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
              syncSeq: 41,
              syncXid: 141,
              updatedAt: "2026-12-18T11:00:31.000Z",
              deletedAt: null,
            },
          ],
          recallCards: [],
          notes: [],
        });

        const serverSeqById = new Map<string, number>([
          [docServerId, 40],
          [standaloneServerId, 41],
        ]);
        const dispatchedBases: Array<{
          kind: string;
          id: string;
          baseSyncSeq?: number | undefined;
        }> = [];
        const releasedFlush = await flushOutbox({
          store: store2,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "tok",
          nowIso: "2026-12-18T11:04:00.000Z",
          fetchFn: async (_url, init) => {
            const parsed = SyncPushInputSchema.parse(
              JSON.parse(String(init?.body ?? "{}")),
            );
            return new Response(
              JSON.stringify({
                results: parsed.ops.map((op) => {
                  if (
                    op.kind === "highlight.update" ||
                    op.kind === "highlight.standalone.update"
                  ) {
                    dispatchedBases.push({
                      kind: op.kind,
                      id: op.id,
                      baseSyncSeq: op.baseSyncSeq,
                    });
                    const current = serverSeqById.get(op.id) ?? 0;
                    if (op.baseSyncSeq !== current) {
                      return {
                        clientOpId: op.clientOpId,
                        kind: op.kind,
                        status: "conflict",
                        reason: "stale_base",
                        message: `expected ${current}`,
                      };
                    }
                    const next = current + 1;
                    serverSeqById.set(op.id, next);
                    return {
                      clientOpId: op.clientOpId,
                      kind: op.kind,
                      status: "applied",
                      replayed: false,
                      entityId: op.id,
                      serverRecord: {
                        id: op.id,
                        syncSeq: next,
                        syncXid: 100 + next,
                        updatedAt: `2026-12-18T11:04:${String(next).padStart(2, "0")}.000Z`,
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
        expect(releasedFlush.flushedCount).toBe(4);
        expect(releasedFlush.failedCount).toBe(0);
        expect(dispatchedBases).toEqual([
          { kind: "highlight.update", id: docServerId, baseSyncSeq: 40 },
          { kind: "highlight.update", id: docServerId, baseSyncSeq: 41 },
          {
            kind: "highlight.standalone.update",
            id: standaloneServerId,
            baseSyncSeq: 41,
          },
          {
            kind: "highlight.standalone.update",
            id: standaloneServerId,
            baseSyncSeq: 42,
          },
        ]);
      } finally {
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hides queued-deleted Highlights from the Note link picker across restart until Undo restores them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r1-f5-note-"));
    const dbPath = join(dir, "space.sqlite");
    const noteId = "88888888-8888-4888-8888-888888888811";
    let deleteOpId = "";
    try {
      const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store1.initSchema();
        store1.setActiveSpaceOwner(SPACE_ID, USER_ID);
        syncMobileSessionUser(USER_ID);
        store1.applyDelta({
          cursorSeq: 10,
          cursorXid: 110,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [
            {
              id: HL_LIVE_ID,
              spaceId: SPACE_ID,
              documentId: DOC_ID,
              text: "Highlight for note link picker",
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
              contentHash: "hash-note-link-r1-f5",
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
          ],
          recallCards: [],
          notes: [
            {
              id: noteId,
              spaceId: SPACE_ID,
              title: "Synthesis Note",
              slug: "synthesis-note",
              bodyMarkdown: "Draft body",
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T12:00:00.000Z",
              deletedAt: null,
            },
          ],
        });

        const delRes = await highlightFlow(
          {
            sessionUserId: USER_ID,
            getStore: () => store1,
            nowIso: () => "2026-12-18T12:01:00.000Z",
          },
          { kind: "delete", highlightId: HL_LIVE_ID },
        );
        expect(delRes.ok).toBe(true);
        if (delRes.ok && delRes.value.event.kind === "deleted") {
          deleteOpId = delRes.value.event.clientOpId;
        }
      } finally {
        store1.close();
      }

      const store2 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        syncMobileSessionUser(USER_ID);
        const detailBeforeUndo = readVerifiedNoteDetail({
          routeId: noteId,
          sessionUserId: USER_ID,
          getStore: () => store2,
        });
        expect(
          detailBeforeUndo.linkCandidates.some(
            (candidate) =>
              candidate.entityType === "highlight" &&
              candidate.entityId === HL_LIVE_ID,
          ),
        ).toBe(false);

        const undoRes = await highlightFlow(
          {
            sessionUserId: USER_ID,
            getStore: () => store2,
            nowIso: () => "2026-12-18T12:02:00.000Z",
          },
          {
            kind: "undo_delete",
            outboxOpId: deleteOpId,
            highlightId: HL_LIVE_ID,
          },
        );
        expect(undoRes.ok).toBe(true);

        const detailAfterUndo = readVerifiedNoteDetail({
          routeId: noteId,
          sessionUserId: USER_ID,
          getStore: () => store2,
        });
        expect(
          detailAfterUndo.linkCandidates.some(
            (candidate) =>
              candidate.entityType === "highlight" &&
              candidate.entityId === HL_LIVE_ID,
          ),
        ).toBe(true);
      } finally {
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects assigning a Highlight to a Project that has a queued project.delete op", async () => {
    const { store, env } = await createSeededStore();
    try {
      store.enqueueSyncOp(
        {
          clientOpId: "77777777-7777-4777-8777-777777777797",
          kind: "project.delete",
          id: PROJECT_ID,
        },
        { spaceId: SPACE_ID, createdAtIso: "2026-12-18T12:15:00.000Z" },
      );

      const res = await highlightFlow(env, {
        kind: "assign_project",
        highlightId: HL_LIVE_ID,
        projectId: PROJECT_ID,
        mode: "add",
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.kind).toBe("not_found");
      }
      expect(
        store
          .listOutbox({ spaceId: SPACE_ID })
          .filter((item) => item.kind === "project.items.add"),
      ).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("deduplicates concurrent shareHighlightCardPng and shareAttributedHighlightText calls sharing one requestId", async () => {
    const guard = createHighlightShareGuard();
    let captureCalls = 0;
    let fileShareCalls = 0;
    const releaseFileShares: Array<() => void> = [];
    const runtime = {
      captureCard: async () => {
        captureCalls += 1;
        return "file:///tmp/concurrent-card.png";
      },
      isFileSharingAvailable: async () => true,
      shareFile: async () => {
        fileShareCalls += 1;
        await new Promise<void>((resolve) => {
          releaseFileShares.push(resolve);
        });
        return { cancelled: false };
      },
      deleteTempFile: async () => undefined,
      shareText: async () => ({ action: "sharedAction" as const }),
    };

    const p1 = shareHighlightCardPng(
      { text: "Concurrent card share quote", sourceTitle: "Craft" },
      { viewRef: 11, requestId: "req-concurrent-card", guard, runtime },
    );
    const p2 = shareHighlightCardPng(
      { text: "Concurrent card share quote", sourceTitle: "Craft" },
      { viewRef: 11, requestId: "req-concurrent-card", guard, runtime },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    for (const release of releaseFileShares) {
      release();
    }
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(captureCalls).toBe(1);
    expect(fileShareCalls).toBe(1);
    expect(r1.kind).toBe("shared_card");
    expect(r2.kind).toBe("shared_card");
    if (r2.kind === "shared_card") {
      expect(r2.replayed).toBe(true);
    }

    let textShareCalls = 0;
    const releaseTextShares: Array<() => void> = [];
    const textRuntime = {
      shareText: async () => {
        textShareCalls += 1;
        await new Promise<void>((resolve) => {
          releaseTextShares.push(resolve);
        });
        return { action: "sharedAction" as const };
      },
    };
    const t1 = shareAttributedHighlightText(
      { text: "Concurrent text share quote" },
      { requestId: "req-concurrent-text", guard, runtime: textRuntime },
    );
    const t2 = shareAttributedHighlightText(
      { text: "Concurrent text share quote" },
      { requestId: "req-concurrent-text", guard, runtime: textRuntime },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    for (const release of releaseTextShares) {
      release();
    }
    const [tr1, tr2] = await Promise.all([t1, t2]);
    expect(textShareCalls).toBe(1);
    expect(tr1.kind).toBe("shared_text");
    expect(tr2.kind).toBe("shared_text");
    if (tr2.kind === "shared_text") {
      expect(tr2.replayed).toBe(true);
    }
  });

  test("reports shared_card_unconfirmed with attributed fallbackText when Expo shareAsync resolves void", async () => {
    const attribution = {
      text: "Cancelable card quote",
      sourceTitle: "Slow Reading Craft",
      author: "Maryanne Wolf",
    };
    const formatted = formatAttributedHighlightText(attribution);
    const guard = createHighlightShareGuard();
    const deleted: string[] = [];

    const outcome = await shareHighlightCardPng(attribution, {
      viewRef: 17,
      requestId: "req-expo-void",
      guard,
      runtime: {
        captureCard: async () => "file:///tmp/expo-void-card.png",
        isFileSharingAvailable: async () => true,
        shareFile: async () => undefined,
        deleteTempFile: async (uri) => {
          deleted.push(uri);
        },
      },
    });

    expect(outcome).toEqual({
      kind: "shared_card_unconfirmed",
      fileUri: "file:///tmp/expo-void-card.png",
      fallbackText: formatted,
      cleanedUp: true,
    });
    expect(deleted).toEqual(["file:///tmp/expo-void-card.png"]);
  });

  test("deduplicates concurrent unconfirmed PNG shares while allowing a fresh retry after shared_card_unconfirmed", async () => {
    const attribution = {
      text: "Retryable card quote",
      sourceTitle: "Slow Reading Craft",
      author: "Maryanne Wolf",
    };
    const guard = createHighlightShareGuard();
    let captureCalls = 0;
    let fileShareCalls = 0;
    const deleted: string[] = [];
    const releaseShares: Array<() => void> = [];
    const runtime = {
      captureCard: async () => {
        captureCalls += 1;
        return `file:///tmp/retry-card-${String(captureCalls)}.png`;
      },
      isFileSharingAvailable: async () => true,
      shareFile: async () => {
        fileShareCalls += 1;
        if (fileShareCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseShares.push(resolve);
          });
        }
        return undefined;
      },
      deleteTempFile: async (uri: string) => {
        deleted.push(uri);
      },
    };

    const p1 = shareHighlightCardPng(attribution, {
      viewRef: 17,
      requestId: "req-unconfirmed-retry",
      guard,
      runtime,
    });
    const p2 = shareHighlightCardPng(attribution, {
      viewRef: 17,
      requestId: "req-unconfirmed-retry",
      guard,
      runtime,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    for (const release of releaseShares) {
      release();
    }
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(captureCalls).toBe(1);
    expect(fileShareCalls).toBe(1);
    expect(r1.kind).toBe("shared_card_unconfirmed");
    expect(r2.kind).toBe("shared_card_unconfirmed");
    if (r2.kind === "shared_card_unconfirmed") {
      expect(r2.replayed).toBe(true);
    }

    const r3 = await shareHighlightCardPng(attribution, {
      viewRef: 17,
      requestId: "req-unconfirmed-retry",
      guard,
      runtime,
    });
    expect(captureCalls).toBe(2);
    expect(fileShareCalls).toBe(2);
    expect(r3).toMatchObject({
      kind: "shared_card_unconfirmed",
      fileUri: "file:///tmp/retry-card-2.png",
      cleanedUp: true,
    });
    if (r3.kind === "shared_card_unconfirmed") {
      expect(r3.replayed).toBeUndefined();
    }
    expect(deleted).toEqual([
      "file:///tmp/retry-card-1.png",
      "file:///tmp/retry-card-2.png",
    ]);
  });

  test("reports cleanedUp=false and cleanupError when deleteTempFile throws during card share or fallback", async () => {
    const attribution = {
      text: "Temp cleanup failure quote",
      sourceTitle: "Slow Reading Craft",
    };

    const cardOutcome = await shareHighlightCardPng(attribution, {
      viewRef: 19,
      requestId: "req-cleanup-fail-card",
      guard: createHighlightShareGuard(),
      runtime: {
        captureCard: async () => "file:///tmp/leaked-card.png",
        isFileSharingAvailable: async () => true,
        shareFile: async () => ({ cancelled: false }),
        deleteTempFile: async () => {
          throw new Error("EACCES: unlink failed");
        },
      },
    });
    expect(cardOutcome).toMatchObject({
      kind: "shared_card",
      fileUri: "file:///tmp/leaked-card.png",
      cleanedUp: false,
      cleanupError: "EACCES: unlink failed",
    });

    const fallbackOutcome = await shareHighlightCardPng(attribution, {
      viewRef: 19,
      requestId: "req-cleanup-fail-fallback",
      guard: createHighlightShareGuard(),
      runtime: {
        captureCard: async () => "file:///tmp/leaked-fallback.png",
        isFileSharingAvailable: async () => true,
        shareFile: async () => ({ cancelled: true }),
        shareText: async () => ({ action: "sharedAction" as const }),
        deleteTempFile: async () => {
          throw new Error("EIO: disk busy");
        },
      },
    });
    expect(fallbackOutcome).toMatchObject({
      kind: "shared_text",
      fallbackFromCard: true,
      cleanedUp: false,
      cleanupError: "EIO: disk busy",
    });
  });

  test("persists Highlight Project add and remove across flush and SQLite restart before delta pull across Reader, Highlights, and Projects", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r2-f3-"));
    const dbPath = join(dir, "space.sqlite");
    const projectBId = "44444444-4444-4444-8444-444444444493";
    try {
      const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store1.initSchema();
        store1.setActiveSpaceOwner(SPACE_ID, USER_ID);
        syncMobileSessionUser(USER_ID);
        store1.applyDelta({
          cursorSeq: 10,
          cursorXid: 110,
          hasMore: false,
          documents: [
            {
              id: DOC_ID,
              spaceId: SPACE_ID,
              kind: "article",
              title: "Membership Persistence",
              author: "A. Reader",
              canonicalUrl: "https://example.com/membership",
              readingStatus: "inbox",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0.25,
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T10:00:00.000Z",
              deletedAt: null,
            },
          ],
          snapshots: [
            {
              id: "66666666-6666-4666-8666-666666666693",
              spaceId: SPACE_ID,
              documentId: DOC_ID,
              markdownContent: "Membership persistence body.",
              extractedWith: "defuddle",
              contentHash: "hash-snap-r2-f3",
              syncSeq: 10,
              syncXid: 110,
              capturedAt: "2026-12-18T10:00:00.000Z",
              deletedAt: null,
            },
          ],
          highlights: [
            {
              id: HL_LIVE_ID,
              spaceId: SPACE_ID,
              documentId: DOC_ID,
              text: "Membership persistence body.",
              note: null,
              color: "amber",
              locationStart: null,
              provenance: "document",
              attributedTo: null,
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              contentHash: "hash-hl-r2-f3",
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T10:00:00.000Z",
              deletedAt: null,
            },
          ],
          projects: [
            {
              id: PROJECT_ID,
              spaceId: SPACE_ID,
              name: "Project Alpha",
              descriptionMarkdown: "",
              status: "active",
              learningPaused: false,
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T10:00:00.000Z",
              deletedAt: null,
            },
            {
              id: projectBId,
              spaceId: SPACE_ID,
              name: "Project Beta",
              descriptionMarkdown: "",
              status: "active",
              learningPaused: false,
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T10:00:00.000Z",
              deletedAt: null,
            },
          ],
          projectItems: [
            {
              id: "99999999-9999-4999-8999-999999999901",
              spaceId: SPACE_ID,
              projectId: PROJECT_ID,
              documentId: null,
              highlightId: HL_LIVE_ID,
              noteId: null,
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T10:00:00.000Z",
              deletedAt: null,
            },
          ],
          recallCards: [],
          notes: [],
        });

        const env1: HighlightActionEnv = {
          sessionUserId: USER_ID,
          getStore: () => store1,
          nowIso: () => "2026-12-18T11:00:00.000Z",
        };
        const removeRes = await highlightFlow(env1, {
          kind: "assign_project",
          highlightId: HL_LIVE_ID,
          projectId: PROJECT_ID,
          mode: "remove",
        });
        expect(removeRes.ok).toBe(true);

        const addRes = await highlightFlow(env1, {
          kind: "assign_project",
          highlightId: HL_LIVE_ID,
          projectId: projectBId,
          mode: "add",
        });
        expect(addRes.ok).toBe(true);

        const flushRes = await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "tok",
          nowIso: "2026-12-18T11:01:00.000Z",
          fetchFn: async (_url, init) => {
            const parsed = SyncPushInputSchema.parse(
              JSON.parse(String(init?.body ?? "{}")),
            );
            return new Response(
              JSON.stringify({
                serverTime: "2026-12-18T11:01:00.000Z",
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
        expect(flushRes.flushedCount).toBe(2);
      } finally {
        store1.close();
      }

      // Restart SQLite before next delta pull
      const store2 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        syncMobileSessionUser(USER_ID);
        const readerView = readVerifiedDocumentReaderView({
          documentId: DOC_ID,
          sessionUserId: USER_ID,
          getStore: () => store2,
        });
        expect(
          readerView.highlights.find((hl) => hl.id === HL_LIVE_ID)?.project_ids,
        ).toEqual([projectBId]);

        const highlightsView = readVerifiedMobileHighlightsView({
          sessionUserId: USER_ID,
          getStore: () => store2,
          filter: "all",
          query: "",
        });
        expect(
          highlightsView.items.find((hl) => hl.id === HL_LIVE_ID)?.projectIds,
        ).toEqual([projectBId]);

        const projAView = readVerifiedMobileProjectDetailView({
          projectId: PROJECT_ID,
          sessionUserId: USER_ID,
          getStore: () => store2,
        });
        expect(projAView.highlights.map((hl) => hl.id)).toEqual([]);

        const projBView = readVerifiedMobileProjectDetailView({
          projectId: projectBId,
          sessionUserId: USER_ID,
          getStore: () => store2,
        });
        expect(projBView.highlights.map((hl) => hl.id)).toEqual([HL_LIVE_ID]);
      } finally {
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("tombstones deleted Projects on project.delete ack so restarts before pull hide and reject them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "almetia-r2-f4-"));
    const dbPath = join(dir, "space.sqlite");
    const delProjOpId = "77777777-7777-4777-8777-777777777794";
    try {
      const store1 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        store1.initSchema();
        store1.setActiveSpaceOwner(SPACE_ID, USER_ID);
        syncMobileSessionUser(USER_ID);
        store1.applyDelta({
          cursorSeq: 10,
          cursorXid: 110,
          hasMore: false,
          documents: [],
          snapshots: [],
          highlights: [
            {
              id: HL_LIVE_ID,
              spaceId: SPACE_ID,
              documentId: DOC_ID,
              text: "Highlight after project delete",
              note: null,
              color: "amber",
              locationStart: null,
              provenance: "document",
              attributedTo: null,
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              contentHash: "hash-hl-r2-f4",
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T10:00:00.000Z",
              deletedAt: null,
            },
          ],
          projects: [
            {
              id: PROJECT_ID,
              spaceId: SPACE_ID,
              name: "Soon Deleted Project",
              descriptionMarkdown: "",
              status: "active",
              learningPaused: false,
              syncSeq: 10,
              syncXid: 110,
              updatedAt: "2026-12-18T10:00:00.000Z",
              deletedAt: null,
            },
          ],
          projectItems: [],
          recallCards: [],
          notes: [],
        });

        store1.enqueueSyncOp(
          {
            clientOpId: delProjOpId,
            kind: "project.delete",
            id: PROJECT_ID,
          },
          { spaceId: SPACE_ID, createdAtIso: "2026-12-18T11:00:00.000Z" },
        );

        const flushRes = await flushOutbox({
          store: store1,
          spaceId: SPACE_ID,
          apiBaseUrl: "http://api.local",
          authToken: "tok",
          nowIso: "2026-12-18T11:01:00.000Z",
          fetchFn: async (_url, init) => {
            const parsed = SyncPushInputSchema.parse(
              JSON.parse(String(init?.body ?? "{}")),
            );
            return new Response(
              JSON.stringify({
                serverTime: "2026-12-18T11:01:00.000Z",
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
        expect(flushRes.flushedCount).toBe(1);
      } finally {
        store1.close();
      }

      // Restart SQLite before delta pull
      const store2 = createLocalSpaceStore(await openAutoSqlite(dbPath));
      try {
        syncMobileSessionUser(USER_ID);
        expect(listAssignableProjectsForHighlight(store2, SPACE_ID)).toEqual(
          [],
        );
        expect(store2.listDeletedProjectIds(SPACE_ID)).toContain(PROJECT_ID);

        const assignRes = await highlightFlow(
          {
            sessionUserId: USER_ID,
            getStore: () => store2,
            nowIso: () => "2026-12-18T11:02:00.000Z",
          },
          {
            kind: "assign_project",
            highlightId: HL_LIVE_ID,
            projectId: PROJECT_ID,
            mode: "add",
          },
        );
        expect(assignRes.ok).toBe(false);
        if (!assignRes.ok) {
          expect(assignRes.error.kind).toBe("not_found");
        }
      } finally {
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns dismissed outcome when Share.share returns dismissedAction on direct text share or card fallback", async () => {
    const attribution = {
      text: "Dismissed share quote",
      sourceTitle: "Craft",
    };

    const directRes = await shareAttributedHighlightText(attribution, {
      requestId: "req-dismiss-direct",
      guard: createHighlightShareGuard(),
      runtime: {
        shareText: async () => ({ action: "dismissedAction" }),
      },
    });
    expect(directRes).toMatchObject({
      kind: "dismissed",
      fallbackFromCard: false,
      cleanedUp: true,
    });

    const fallbackRes = await shareHighlightCardPng(attribution, {
      viewRef: 21,
      requestId: "req-dismiss-fallback",
      guard: createHighlightShareGuard(),
      runtime: {
        captureCard: async () => "file:///tmp/dismiss-fallback.png",
        isFileSharingAvailable: async () => true,
        shareFile: async () => ({ cancelled: true }),
        shareText: async () => ({ action: "dismissedAction" }),
        deleteTempFile: async () => undefined,
      },
    });
    expect(fallbackRes).toMatchObject({
      kind: "dismissed",
      fallbackFromCard: true,
      cleanedUp: true,
    });
  });

  test("preserves temp cleanup failure details when both deleteTempFile and fallback shareText throw", async () => {
    const { store, env } = await createSeededStore();
    try {
      const res = await highlightFlow(
        {
          ...env,
          cardViewRef: 23,
          shareRuntime: {
            captureCard: async () => "file:///tmp/double-error.png",
            isFileSharingAvailable: async () => true,
            shareFile: async () => ({ cancelled: true }),
            deleteTempFile: async () => {
              throw new Error("EACCES: unlink failed");
            },
            shareText: async () => {
              throw new Error("Share sheet unavailable");
            },
          },
        },
        {
          kind: "share_card",
          highlightId: HL_LIVE_ID,
          requestId: "req-double-error",
        },
      );

      expect(res.ok).toBe(false);
      if (!res.ok && res.error.kind === "share_error") {
        expect(res.error.cleanedUp).toBe(false);
        expect(res.error.cleanupError).toBe("EACCES: unlink failed");
        expect(res.error.message).toContain("Share sheet unavailable");
        expect(res.error.message).toContain("EACCES: unlink failed");
      } else {
        throw new Error("Expected share_error");
      }
    } finally {
      store.close();
    }
  });

  test("returns conflict from resolveHighlightEditSaveBase when a draft with a queued note edit deduplicates onto a Highlight with a different note", async () => {
    const { store } = await createSeededStore();
    try {
      const createOpId = "99999999-9999-4999-8999-999999999801";
      const draftId = "draft-dedup-reopen-1";
      const existingServerId = "77777777-7777-4777-8777-777777777801";

      store.enqueueSyncOp(
        {
          clientOpId: createOpId,
          kind: "highlight.create",
          documentId: DOC_ID,
          text: "Dedup reopened passage",
          note: "draft note",
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:00:00.000Z",
          pendingHighlightId: draftId,
        },
      );
      store.enqueueSyncOp(
        {
          clientOpId: "99999999-9999-4999-8999-999999999802",
          kind: "highlight.update",
          id: draftId,
          note: "queued draft edit",
          baseSyncSeq: 0,
        },
        {
          spaceId: SPACE_ID,
          createdAtIso: "2026-12-18T12:00:01.000Z",
          dependsOnOpId: createOpId,
          pendingHighlightId: draftId,
        },
      );

      const session = captureHighlightEditSessionBase(
        store,
        draftId,
        "queued draft edit",
      );

      store.acknowledgeCreatedHighlightOutboxItem({
        outboxId: createOpId,
        clientOpId: createOpId,
        spaceId: SPACE_ID,
        entityId: existingServerId,
        documentId: DOC_ID,
        text: "Dedup reopened passage",
        note: "unseen server note",
        color: "amber",
        locationStart: null,
        anchorJson: null,
        contentHash: "h-dedup-reopen",
        syncSeq: 50,
        syncXid: 150,
        updatedAt: "2026-12-18T12:00:30.000Z",
        hasAuthoritativeRevision: true,
        deduplicated: true,
      });

      const resolved = resolveHighlightEditSaveBase(store, draftId, session);
      expect(resolved.kind).toBe("conflict");
    } finally {
      store.close();
    }
  });

  test("mergePromotedHighlightRowKeys preserves the active row across coexisting server/draft collapse, multi-draft dedup, and prevents key collisions", () => {
    const normal = mergePromotedHighlightRowKeys({
      current: {},
      previousIds: ["draft-1"],
      nextIds: ["server-1"],
      promotions: [{ draftId: "draft-1", serverId: "server-1" }],
      activeIds: new Set(["draft-1"]),
    });
    expect(normal).toEqual({
      rowKeys: { "server-1": "draft-1" },
      activeTransfers: [{ draftId: "draft-1", serverId: "server-1" }],
    });

    const serverActive = mergePromotedHighlightRowKeys({
      current: {},
      previousIds: ["server-1", "draft-1"],
      nextIds: ["server-1"],
      promotions: [{ draftId: "draft-1", serverId: "server-1" }],
      activeIds: new Set(["server-1"]),
    });
    expect(serverActive).toEqual({ rowKeys: {}, activeTransfers: [] });

    const neitherActive = mergePromotedHighlightRowKeys({
      current: { "server-1": "earlier-draft" },
      previousIds: ["server-1", "draft-2"],
      nextIds: ["server-1"],
      promotions: [{ draftId: "draft-2", serverId: "server-1" }],
      activeIds: new Set(),
    });
    expect(neitherActive).toEqual({
      rowKeys: { "server-1": "earlier-draft" },
      activeTransfers: [],
    });

    const draftActiveCoexisting = mergePromotedHighlightRowKeys({
      current: {},
      previousIds: ["server-1", "draft-1"],
      nextIds: ["server-1"],
      promotions: [{ draftId: "draft-1", serverId: "server-1" }],
      activeIds: new Set(["draft-1"]),
    });
    expect(draftActiveCoexisting).toEqual({
      rowKeys: { "server-1": "draft-1" },
      activeTransfers: [{ draftId: "draft-1", serverId: "server-1" }],
    });

    const multiDraftFirstActive = mergePromotedHighlightRowKeys({
      current: {},
      previousIds: ["draft-1", "draft-2"],
      nextIds: ["server-1"],
      promotions: [
        { draftId: "draft-1", serverId: "server-1" },
        { draftId: "draft-2", serverId: "server-1" },
      ],
      activeIds: new Set(["draft-1"]),
    });
    expect(multiDraftFirstActive).toEqual({
      rowKeys: { "server-1": "draft-1" },
      activeTransfers: [{ draftId: "draft-1", serverId: "server-1" }],
    });

    const multiDraftSecondActive = mergePromotedHighlightRowKeys({
      current: {},
      previousIds: ["draft-1", "draft-2"],
      nextIds: ["server-1"],
      promotions: [
        { draftId: "draft-1", serverId: "server-1" },
        { draftId: "draft-2", serverId: "server-1" },
      ],
      activeIds: new Set(["draft-2"]),
    });
    expect(multiDraftSecondActive).toEqual({
      rowKeys: { "server-1": "draft-2" },
      activeTransfers: [{ draftId: "draft-2", serverId: "server-1" }],
    });

    const collisionPrevented = mergePromotedHighlightRowKeys({
      current: {},
      previousIds: ["draft-1"],
      nextIds: ["draft-1", "server-1"],
      promotions: [{ draftId: "draft-1", serverId: "server-1" }],
      activeIds: new Set(["draft-1"]),
    });
    expect(collisionPrevented).toEqual({ rowKeys: {}, activeTransfers: [] });

    const dedupInactiveSkipsTransfer = mergePromotedHighlightRowKeys({
      current: {},
      previousIds: ["draft-1"],
      nextIds: ["server-1"],
      promotions: [
        { draftId: "draft-1", serverId: "server-1", deduplicated: true },
      ],
      activeIds: new Set(),
    });
    expect(dedupInactiveSkipsTransfer).toEqual({
      rowKeys: {},
      activeTransfers: [],
    });

    const dedupActivePreservesModal = mergePromotedHighlightRowKeys({
      current: {},
      previousIds: ["draft-1"],
      nextIds: ["server-1"],
      promotions: [
        { draftId: "draft-1", serverId: "server-1", deduplicated: true },
      ],
      activeIds: new Set(["draft-1"]),
    });
    expect(dedupActivePreservesModal).toEqual({
      rowKeys: { "server-1": "draft-1" },
      activeTransfers: [{ draftId: "draft-1", serverId: "server-1" }],
    });
  });

  test("blocks Project removal and Daily Review pause via a deduplicated draft alias while allowing them on the live server ID", async () => {
    const { store, env } = await createSeededStore();
    try {
      const draftId = "99999999-9999-4999-8999-999999999977";
      queueOfflineHighlight(store, {
        id: draftId,
        documentId: DOC_ID,
        text: "Attention deepens when passages are revisited.",
        spaceId: SPACE_ID,
      });
      const createOp = store
        .listOutbox({ spaceId: SPACE_ID, status: "queued" })
        .find((row) => row.kind === "highlight.create");
      expect(createOp).toBeDefined();
      store.acknowledgeCreatedHighlightOutboxItem({
        outboxId: createOp?.id ?? draftId,
        clientOpId: createOp?.id ?? draftId,
        spaceId: SPACE_ID,
        entityId: HL_LIVE_ID,
        documentId: DOC_ID,
        text: "Attention deepens when passages are revisited.",
        note: "Existing note",
        color: "amber",
        locationStart: null,
        anchorJson: null,
        contentHash: "h-dedup-proj",
        syncSeq: 12,
        syncXid: 12,
        updatedAt: "2026-12-18T12:00:30.000Z",
        hasAuthoritativeRevision: true,
        deduplicated: true,
      });

      const blockedRemove = await highlightFlow(env, {
        kind: "assign_project",
        highlightId: draftId,
        projectId: PROJECT_ID,
        mode: "remove",
      });
      expect(blockedRemove).toMatchObject({
        ok: false,
        error: {
          kind: "conflict",
          message:
            "This capture matched an existing Highlight. Open the synced Highlight to remove it from a Project.",
        },
      });

      const blockedPause = await highlightFlow(env, {
        kind: "set_enrolment",
        highlightId: draftId,
        status: "paused",
      });
      expect(blockedPause).toMatchObject({
        ok: false,
        error: {
          kind: "conflict",
          message:
            "This capture matched an existing Highlight. Open the synced Highlight to pause Daily Review.",
        },
      });

      const allowedRemove = await highlightFlow(env, {
        kind: "assign_project",
        highlightId: HL_LIVE_ID,
        projectId: PROJECT_ID,
        mode: "remove",
      });
      expect(allowedRemove.ok).toBe(true);
    } finally {
      store.close();
    }
  });
});
test("a confirmed passage keeps its revision and origin through Undo [control:mobile-exact-origin]", async () => {
  const { store, env } = await createSeededStore();
  try {
    for (const [highlightId, syncSeq, documentId] of [
      [HL_LIVE_ID, 10, DOC_ID],
      [HL_CONVERTED_ID, 11, null],
    ] as const) {
      const result = await highlightFlow(env, { kind: "delete", highlightId });
      if (!result.ok || result.value.event.kind !== "deleted")
        throw new Error("No pending delete");
      const outboxOpId = result.value.event.clientOpId;
      const row = store.getOutboxItem(outboxOpId);
      expect(JSON.parse(row?.payload_json ?? "{}")).toMatchObject({
        id: highlightId,
        baseSyncSeq: syncSeq,
        origin: {
          documentId,
          convertedFromDocumentId: documentId
            ? null
            : "22222222-2222-4222-8222-222222222299",
        },
      });
      expect(
        (
          await highlightFlow(env, {
            kind: "undo_delete",
            outboxOpId,
            highlightId: HL_DELETED_ID,
          })
        ).ok,
      ).toBe(false);
      expect(
        (
          await highlightFlow(env, {
            kind: "undo_delete",
            outboxOpId,
            highlightId,
          })
        ).ok,
      ).toBe(true);
      expect(store.getHighlightById(highlightId, SPACE_ID)?.sync_seq).toBe(
        syncSeq,
      );
    }
  } finally {
    store.close();
  }
});

test("offline choices have ordered effects and preserve the first storage error [control:mobile-removal-order]", async () => {
  const { store, env } = await createSeededStore();
  try {
    const action = {
      kind: "delete_document",
      documentId: DOC_ID,
      includeHighlights: false,
    } as const;
    const intent = { action, clientOpId: "this-change" };
    const before = store.getDocumentById(DOC_ID);
    const trace: string[] = [];
    const failure = new Error("Disk full");
    for (const step of ["before", "after", "success"]) {
      const boundary = {
        ...store,
        removalRevisions: (
          target: Parameters<typeof store.removalRevisions>[0],
        ) => {
          trace.push("read");
          return store.removalRevisions(target);
        },
        enqueueSyncOp: (...args: Parameters<typeof store.enqueueSyncOp>) => {
          trace.push("write");
          if (step === "before") throw failure;
          store.enqueueSyncOp(...args);
          if (step === "after") throw failure;
        },
      };
      const scope = { ...env, getStore: () => boundary };
      const read = readRemoval(scope, intent);
      if (!read.ok) throw new Error("Missing source");
      const selection = planRemoval(read.value);
      expect(selection).toMatchObject({
        title: "Deep Reading",
        counts: { highlightCount: 1, cardCount: 1, enrolmentCount: 0 },
        action,
        spaceId: SPACE_ID,
      });
      expect(store.getOutboxItem(intent.clientOpId)).toBeNull();
      const saved = queueRemoval(scope, selection);
      expect(trace.splice(0)).toEqual(["read", "read", "write"]);
      if (step !== "success") {
        expect(saved).toEqual({
          ok: false,
          error: { kind: "storage_error", message: failure.message },
        });
        expect(store.getDocumentById(DOC_ID)).toEqual(before);
        expect(store.getOutboxItem(intent.clientOpId)).toBeNull();
      } else {
        expect(saved).toEqual({
          ok: true,
          value: { kind: "queued", clientOpId: intent.clientOpId },
        });
        expect(queueRemoval(scope, selection)).toEqual(saved);
        expect(store.listOutbox()).toHaveLength(1);
        expect(store.getDocumentById(DOC_ID)).toBeNull();
        expect(
          store.getHighlightById(HL_LIVE_ID, SPACE_ID)?.document_id,
        ).toBeNull();
        expect(
          store.getHighlightById(HL_CONVERTED_ID, SPACE_ID)?.sync_seq,
        ).toBe(11);
      }
    }
  } finally {
    store.close();
  }
});

test("a stale selection and a Space switch stop before a write [control:mobile-removal-stale]", async () => {
  const { store, env } = await createSeededStore();
  try {
    const action = {
      kind: "end_learning",
      subject: { kind: "highlight", highlightId: HL_LIVE_ID },
    } as const;
    const read = readRemoval(env, { action, clientOpId: "end-practice" });
    if (!read.ok) throw new Error("Missing subject");
    const choice = planRemoval(read.value);
    const changed = {
      ...store,
      removalRevisions: () =>
        store
          .removalRevisions(action)
          ?.map((row) => ({ ...row, syncSeq: row.syncSeq + 1 })) ?? null,
    };
    expect(
      queueRemoval({ ...env, getStore: () => changed }, choice),
    ).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(
      queueRemoval({ ...env, sessionUserId: "other" }, choice),
    ).toMatchObject({ ok: false, error: { kind: "unauthorized" } });
    expect(store.listOutbox()).toHaveLength(0);
    expect(store.listRecallCards()[0]?.reps).toBe(3);
  } finally {
    store.close();
  }
});

test("grouping removal steps preserves their first error and effects [control:mobile-removal-composition]", async () => {
  type ErrorResult = Extract<
    ReturnType<typeof readRemoval>,
    { ok: false }
  >["error"];
  type Step<A, B> = (value: A) => Result<B, ErrorResult>;
  function then<A, B, C>(left: Step<A, B>, right: Step<B, C>): Step<A, C> {
    return (value) => {
      const result = left(value);
      return result.ok ? right(result.value) : result;
    };
  }
  const identity = <T>(value: T) => ({ ok: true, value }) as const;
  const intent: MobileRemovalIntent = {
    action: {
      kind: "delete_document",
      documentId: DOC_ID,
      includeHighlights: false,
    },
    clientOpId: "remove-series",
  };
  for (const stop of ["read", "write", "none"]) {
    const { store, env } = await createSeededStore();
    try {
      const effects: string[] = [];
      const scope = {
        ...env,
        getStore: () => ({
          ...store,
          removalRevisions: (
            ...args: Parameters<typeof store.removalRevisions>
          ) => {
            effects.push("inspect");
            if (stop === "read") throw new Error("read failed");
            return store.removalRevisions(...args);
          },
          enqueueSyncOp: (...args: Parameters<typeof store.enqueueSyncOp>) => {
            effects.push("enqueue");
            if (stop === "write") throw new Error("write failed");
            return store.enqueueSyncOp(...args);
          },
        }),
      };
      const read = (value: MobileRemovalIntent) => readRemoval(scope, value);
      const decide = (value: MobileRemovalFacts) =>
        identity(planRemoval(value));
      const save = (value: ReturnType<typeof planRemoval>) =>
        queueRemoval(scope, value);
      const flow = then(then(read, decide), save);
      for (const run of [
        flow,
        then(read, then(decide, save)),
        then(identity<MobileRemovalIntent>, flow),
        then(flow, identity),
      ]) {
        const result = run(intent);
        expect(result).toEqual(
          stop === "none"
            ? {
                ok: true,
                value: { kind: "queued", clientOpId: intent.clientOpId },
              }
            : {
                ok: false,
                error: { kind: "storage_error", message: stop + " failed" },
              },
        );
        expect(effects.splice(0)).toEqual(
          stop === "read" ? ["inspect"] : ["inspect", "inspect", "enqueue"],
        );
        expect(store.listOutbox()).toHaveLength(stop === "none" ? 1 : 0);
        if (result.ok) store.discard(intent.clientOpId);
      }
    } finally {
      store.close();
    }
  }
});

test.each([false, true])(
  "Project, Search and the pin follow pending Document deletion and Discard (include Highlights %p) [control:mobile-removal-views]",
  async (includeHighlights) => {
    const { store, env } = await createSeededStore();
    try {
      const scope = { sessionUserId: USER_ID, getStore: () => store };
      const project = () =>
        readVerifiedMobileProjectDetailView({
          ...scope,
          projectId: PROJECT_ID,
        });
      const pin = () =>
        filterVisibleMobileTodayQuote(pinnedQuote, store, SPACE_ID);
      const search = async (offline = true) => {
        const result = await createMobileSearchController({
          apiBaseUrl: "http://api.local",
          getStore: () => store,
          fetchFn: async () =>
            Response.json({
              hits: [
                {
                  kind: "highlight",
                  id: HL_LIVE_ID,
                  title: "Deep Reading",
                  snippet: "Cognitive <mark>patience</mark>",
                  snippetMasked: false,
                  sources: ["fts"],
                  score: 1,
                  matchedIn: ["title"],
                  appUrl: "https://app.example",
                  citation: buildHighlightCitation(
                    {
                      highlightId: HL_LIVE_ID,
                      documentId: DOC_ID,
                      anchor: null,
                      projectIds: [PROJECT_ID],
                    },
                    new Set(),
                  ),
                },
              ],
              nextCursor: null,
              query: "patience",
              requestedMode: "hybrid",
              effectiveMode: "hybrid",
            }),
        }).search({
          session: { user: { id: USER_ID }, access_token: "tok" },
          query: "patience",
          readingStatuses: ["inbox", "later", "archived"],
          offline,
          types: ["highlight"],
        });
        if (!result.ok) throw new Error(result.error);
        return result.value.hits;
      };
      const initial = await search();
      expect(initial.map((hit) => hit.id)).toEqual([HL_LIVE_ID]);
      expect((await search(false)).map((hit) => hit.id)).toEqual([HL_LIVE_ID]);
      expect(pin()).toEqual(pinnedQuote);
      expect(project().project?.highlightCount).toBe(1);
      const clientOpId = "view-change";
      const read = readRemoval(env, {
        clientOpId,
        action: {
          kind: "delete_document",
          documentId: DOC_ID,
          includeHighlights,
        },
      });
      if (!read.ok) throw new Error(read.error.message);
      expect(queueRemoval(env, planRemoval(read.value))).toEqual({
        ok: true,
        value: { kind: "queued", clientOpId },
      });
      expect(project().project?.highlightCount).toBe(includeHighlights ? 0 : 1);
      expect(store.listRecallCards().map((card) => card.id)).toEqual(
        includeHighlights ? [] : [CARD_LIVE_ID],
      );
      for (const offline of [true, false]) {
        expect((await search(offline)).map((hit) => hit.route)).toEqual(
          includeHighlights
            ? []
            : [
                {
                  pathname: "/highlights",
                  params: { highlightId: HL_LIVE_ID },
                },
              ],
        );
      }
      if (includeHighlights) expect(pin()).toBeNull();
      else
        expect(pin()).toMatchObject({
          documentId: null,
          sourceTitle: "Deep Reading",
          author: "Maryanne Wolf",
        });
      expect(discardPendingRemoval(scope, clientOpId)).toBe(true);
      expect(await search()).toEqual(initial);
      expect(project().project?.highlightCount).toBe(1);
      expect(pin()).toEqual(pinnedQuote);
      expect(store.listRecallCards().map((card) => card.id)).toEqual([
        CARD_LIVE_ID,
      ]);
    } finally {
      store.close();
    }
  },
);

test.each([true, false])(
  "a stale delete keeps the converted Highlight in saved views and Search (versioned %p)",
  async (versioned) => {
    const { store } = await createSeededStore();
    try {
      const scope = { sessionUserId: USER_ID, getStore: () => store };
      store.enqueueSyncOp(
        {
          kind: "highlight.delete",
          clientOpId: "previous-origin",
          id: HL_CONVERTED_ID,
          ...(versioned
            ? {
                baseSyncSeq: 9,
                origin: { documentId: DOC_ID, convertedFromDocumentId: null },
              }
            : {}),
        },
        { spaceId: SPACE_ID },
      );
      expect(store.listHighlights().map((h) => h.id)).toContain(
        HL_CONVERTED_ID,
      );
      expect(
        readVerifiedMobileHighlightsView(scope).items.map((h) => h.id),
      ).toContain(HL_CONVERTED_ID);
      const result = await createMobileSearchController({
        apiBaseUrl: "http://api.local",
        getStore: scope.getStore,
      }).search({
        session: { user: { id: USER_ID }, access_token: "tok" },
        query: "Converted standalone",
        offline: true,
        types: ["highlight"],
      });
      if (!result.ok) throw new Error(result.error);
      expect(result.value.hits.map((h) => h.id)).toEqual([HL_CONVERTED_ID]);
      const quote = {
        ...pinnedQuote,
        subject: { kind: "highlight", highlightId: HL_CONVERTED_ID },
        documentId: null,
      } as const;
      expect(filterVisibleMobileTodayQuote(quote, store, SPACE_ID)).toEqual(
        quote,
      );
    } finally {
      store.close();
    }
  },
);

test("an incomplete local copy stays visible for a new decision and cannot be sent [control:mobile-removal-incomplete]", async () => {
  const { store, env } = await createSeededStore();
  try {
    const action = {
      kind: "delete_document",
      documentId: DOC_ID,
      includeHighlights: true,
    } as const;
    const clientOpId = "incomplete-copy";
    const read = readRemoval(
      { ...env, getStore: () => ({ ...store, removalRevisions: () => null }) },
      { clientOpId, action },
    );
    if (!read.ok) throw new Error(read.error.message);
    const choice = planRemoval(read.value);
    expect(choice.basis).toBeNull();
    expect(queueRemoval(env, choice)).toEqual({
      ok: true,
      value: { clientOpId, kind: "review" },
    });
    expect(store.getOutboxItem(clientOpId)?.status).toBe("failed");
    expect(store.getDocumentById(DOC_ID)?.title).toBe("Deep Reading");
    expect(store.listOutbox({ status: "queued" })).toHaveLength(0);
    expect(store.getHighlightById(HL_LIVE_ID, SPACE_ID)?.document_id).toBe(
      DOC_ID,
    );
  } finally {
    store.close();
  }
});

test("a server preview for a missing local target cannot replace the failed choice [control:mobile-preview-replaced]", async () => {
  const { store, env } = await createSeededStore();
  try {
    const action = {
      kind: "delete_highlight",
      highlightId: HL_DELETED_ID,
    } as const;
    const replaces = "failed-source";
    const preview = {
      action,
      highlightCount: 1,
      cardCount: 0,
      enrolmentCount: 0,
      title: "Missing selection",
      expiresAt: "2030-01-01T08:01:00.000Z",
      previewKey: "d".repeat(64),
    };
    store.enqueueOutbox(
      replaces,
      "removal.confirm",
      { spaceId: SPACE_ID, action },
      { spaceId: SPACE_ID, awaitingRevision: true },
    );
    const previous = store.getOutboxItem(replaces);
    if (!previous) throw new Error("Missing failed selection");
    expect(previous.status).toBe("failed");
    const read = readRemoval(env, {
      action,
      clientOpId: "new-source",
      preview,
      replaces,
    });
    if (!read.ok) throw new Error(read.error.message);
    expect(queueRemoval(env, planRemoval(read.value))).toMatchObject({
      ok: false,
      error: { kind: "conflict" },
    });
    expect(store.listOutbox()).toEqual([previous]);
  } finally {
    store.close();
  }
});
