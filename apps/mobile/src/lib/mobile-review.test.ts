import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  ClientEventIdSchema,
  parseNoteReferences,
  type SyncPushOpInput,
} from "@almetia/schemas";
import {
  createLocalSpaceStore,
  openAutoSqlite,
  type SyncDeltaPayload,
} from "@almetia/sqlite-sync";
import {
  queueMobileProjectItemsChange,
  readVerifiedMobileTodayView,
} from "./mobile-parity";
import {
  advanceMobileReviewSession,
  appendMobileReflectCitation,
  clearMobileReflectDraftForItem,
  consumeWidgetExposureOpening,
  EMPTY_MOBILE_REFLECT_DRAFT,
  EMPTY_MOBILE_REFLECT_DRAFT_ENTRY,
  EMPTY_WIDGET_EXPOSURE_TRACKER_STATE,
  ensureMobileReflectSourceCitation,
  formatMobileClozePrompt,
  mobileExtraPractice,
  mobileReviewOwnerKey,
  mobileReviewRemainder,
  parseWidgetExposureDeepLink,
  previewMobileRecallGrade,
  readMobileReflectDraftForItem,
  readVerifiedMobileReviewSession,
  receiveWidgetExposureRouteParams,
  receiveWidgetExposureUrl,
  reconcileMobileReflectDraft,
  recordMobileReviewEvent,
  recordMobileWidgetExposure,
  resumeMobileReviewSession,
  saveMobileReflectNote,
  toggleMobileLearningEnrolment,
  updateMobileReflectDraftForItem,
} from "./mobile-review";
import {
  readVerifiedDocumentReaderView,
  resetMobileSpaceVerificationState,
} from "./mobile-space-view";
import { resolveHighlightAction } from "./mobile-highlight-actions";
import { syncMobileSpace } from "./mobile-sync";
import { buildDailyRecallWidgetProps } from "./widget-props";

const USER_ID = "user-b14-mobile";
const SPACE_ID = "20000000-0000-4000-8000-000000000001";
const DOC_ID = "30000000-0000-4000-8000-000000000001";
const UNREAD_DOC_ID = "30000000-0000-4000-8000-000000000002";
const HL_RECALL_ID = "40000000-0000-4000-8000-000000000001";
const HL_REDISCOVER_ID = "40000000-0000-4000-8000-000000000002";
const HL_REFLECT_ID = "40000000-0000-4000-8000-000000000003";
const HL_UNREAD_ID = "40000000-0000-4000-8000-000000000004";
const CARD_ID = "50000000-0000-4000-8000-000000000001";
const PROJECT_PAUSED_ID = "60000000-0000-4000-8000-000000000001";
const PROJECT_ACTIVE_ID = "60000000-0000-4000-8000-000000000002";

const NOW_ISO = "2026-12-01T12:00:00.000Z";

async function seedMobileStore() {
  const driver = await openAutoSqlite(":memory:");
  const store = createLocalSpaceStore(driver);
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);

  const delta: SyncDeltaPayload = {
    cursorSeq: 20,
    nextCursor: { xid: 1, seq: 20 },
    hasMore: false,
    documents: [
      {
        id: DOC_ID,
        spaceId: SPACE_ID,
        kind: "web",
        title: "Retrieval Practice Handbook",
        author: "H. Roediger",
        canonicalUrl: "https://example.com/retrieval-handbook",
        readingStatus: "later",
        brainStatus: "evergreen",
        fetchStatus: "ready",
        readingProgress: 0.75,
        syncSeq: 1,
        updatedAt: "2026-12-01T08:00:00.000Z",
        deletedAt: null,
      },
      {
        id: UNREAD_DOC_ID,
        spaceId: SPACE_ID,
        kind: "web",
        title: "Unread Inbox Article",
        author: null,
        canonicalUrl: "https://example.com/unread-inbox",
        readingStatus: "inbox",
        brainStatus: "none",
        fetchStatus: "ready",
        readingProgress: 0,
        syncSeq: 2,
        updatedAt: "2026-12-01T08:00:00.000Z",
        deletedAt: null,
      },
    ],
    snapshots: [],
    highlights: [
      {
        id: HL_RECALL_ID,
        spaceId: SPACE_ID,
        documentId: DOC_ID,
        text: "Testing improves long-term retention compared to rereading.",
        note: "Key recall evidence",
        color: null,
        locationStart: null,
        contentHash: "hash-hl-recall",
        syncSeq: 3,
        updatedAt: "2026-12-01T08:05:00.000Z",
        deletedAt: null,
      },
      {
        id: HL_REDISCOVER_ID,
        spaceId: SPACE_ID,
        documentId: DOC_ID,
        text: "Desirable difficulty strengthens transfer across domains.",
        note: null,
        color: null,
        locationStart: null,
        contentHash: "hash-hl-rediscover",
        syncSeq: 4,
        updatedAt: "2026-12-01T08:06:00.000Z",
        deletedAt: null,
      },
      {
        id: HL_REFLECT_ID,
        spaceId: SPACE_ID,
        documentId: null,
        text: "Synthesis links concrete evidence into reusable mental models.",
        note: "Standalone insight",
        color: null,
        locationStart: null,
        contentHash: "hash-hl-reflect",
        syncSeq: 5,
        updatedAt: "2026-12-01T08:07:00.000Z",
        deletedAt: null,
      },
      {
        id: HL_UNREAD_ID,
        spaceId: SPACE_ID,
        documentId: UNREAD_DOC_ID,
        text: "Unread none Document Highlight must never enter daily review.",
        note: null,
        color: null,
        locationStart: null,
        contentHash: "hash-hl-unread",
        syncSeq: 6,
        updatedAt: "2026-12-01T08:08:00.000Z",
        deletedAt: null,
      },
    ],
    recallCards: [
      {
        id: CARD_ID,
        spaceId: SPACE_ID,
        highlightId: HL_RECALL_ID,
        noteId: null,
        mode: "cloze",
        front: "Active {{c1::retrieval}} strengthens memory traces.",
        back: "retrieval",
        dueAt: "2026-12-01T09:00:00.000Z",
        stability: 0,
        difficulty: 0,
        elapsedDays: 0,
        scheduledDays: 0,
        reps: 0,
        lapses: 0,
        state: 0,
        lastReviewAt: null,
        muted: false,
        syncSeq: 7,
        createdAt: "2026-12-01T08:10:00.000Z",
        updatedAt: "2026-12-01T08:10:00.000Z",
        deletedAt: null,
      },
    ],
    notes: [],
    learningEnrolments: [
      {
        id: "70000000-0000-4000-8000-000000000001",
        spaceId: SPACE_ID,
        highlightId: HL_RECALL_ID,
        noteId: null,
        status: "active",
        enrolledAt: "2026-12-01T08:10:00.000Z",
        syncSeq: 8,
        syncXid: 1,
        updatedAt: "2026-12-01T08:10:00.000Z",
        deletedAt: null,
      },
      {
        id: "70000000-0000-4000-8000-000000000002",
        spaceId: SPACE_ID,
        highlightId: HL_REDISCOVER_ID,
        noteId: null,
        status: "active",
        enrolledAt: "2026-12-01T08:11:00.000Z",
        syncSeq: 9,
        syncXid: 1,
        updatedAt: "2026-12-01T08:11:00.000Z",
        deletedAt: null,
      },
      {
        id: "70000000-0000-4000-8000-000000000003",
        spaceId: SPACE_ID,
        highlightId: HL_REFLECT_ID,
        noteId: null,
        status: "active",
        enrolledAt: "2026-12-01T08:12:00.000Z",
        syncSeq: 10,
        syncXid: 1,
        updatedAt: "2026-12-01T08:12:00.000Z",
        deletedAt: null,
      },
      {
        id: "70000000-0000-4000-8000-000000000004",
        spaceId: SPACE_ID,
        highlightId: HL_UNREAD_ID,
        noteId: null,
        status: "active",
        enrolledAt: "2026-12-01T08:13:00.000Z",
        syncSeq: 11,
        syncXid: 1,
        updatedAt: "2026-12-01T08:13:00.000Z",
        deletedAt: null,
      },
    ],
    reviewEvents: [],
    projects: [
      {
        id: PROJECT_PAUSED_ID,
        spaceId: SPACE_ID,
        name: "Paused Research",
        descriptionMarkdown: "",
        status: "active",
        learningPaused: true,
        syncSeq: 12,
        updatedAt: "2026-12-01T08:15:00.000Z",
        deletedAt: null,
      },
      {
        id: PROJECT_ACTIVE_ID,
        spaceId: SPACE_ID,
        name: "Active Synthesis",
        descriptionMarkdown: "",
        status: "active",
        learningPaused: false,
        syncSeq: 13,
        updatedAt: "2026-12-01T08:16:00.000Z",
        deletedAt: null,
      },
    ],
    projectItems: [],
  };

  store.applyDelta(delta);
  return store;
}

describe("B14 mobile offline review, local FSRS fold, Reflect-to-Note, and widget exposure [criterion:B14-MOBILE-1] [control:b14-mobile-review]", () => {
  beforeEach(() => {
    resetMobileSpaceVerificationState();
  });

  afterEach(() => {
    resetMobileSpaceVerificationState();
  });

  test("runs Rediscover, Cloze Recall with local foldRecallCard preview, and Reflect-to-Note citing two Highlights offline, then drains via sync.push [criterion:B14-REFLECT-1]", async () => {
    const store = await seedMobileStore();

    const initial = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261201,
      limits: { recall: 10, rediscover: 1, reflect: 1 },
    });
    expect(initial.authorized).toBe(true);
    expect(initial.recall).toHaveLength(1);
    expect(initial.rediscover.length).toBeGreaterThanOrEqual(1);
    expect(initial.reflect.length).toBeGreaterThanOrEqual(1);

    // Unread `none` Document Highlight never enters daily review (ADR 0004)
    expect(
      initial.items.some(
        (item) =>
          item.subject.kind === "highlight" &&
          item.subject.highlightId === HL_UNREAD_ID,
      ),
    ).toBe(false);

    const recallItem = initial.recall[0];
    if (recallItem === undefined) {
      throw new Error("Expected due Recall item");
    }
    expect(formatMobileClozePrompt(recallItem.front, false)).toBe(
      "Active [...] strengthens memory traces.",
    );
    expect(formatMobileClozePrompt(recallItem.front, true)).toBe(
      "Active retrieval strengthens memory traces.",
    );

    const dueBeforeNonRecall = store.listRecallCards()[0]?.due_at;

    // 1) Rediscover offline — zero rating, leaves FSRS due_at untouched
    const rediscoverItem = initial.rediscover[0];
    if (rediscoverItem === undefined) {
      throw new Error("Expected Rediscover item");
    }
    const rediscoverOutcome = recordMobileReviewEvent({
      sessionUserId: USER_ID,
      getStore: () => store,
      event: {
        clientEventId: ClientEventIdSchema.parse(
          "90000000-0000-4000-8000-000000000001",
        ),
        mode: "rediscover",
        subject: rediscoverItem.subject,
        reviewedAt: NOW_ISO,
      },
    });
    expect(rediscoverOutcome.kind).toBe("ok");
    if (rediscoverOutcome.kind === "ok") {
      expect(rediscoverOutcome.foldedCard).toBeNull();
    }
    expect(store.listRecallCards()[0]?.due_at).toBe(dueBeforeNonRecall);

    // 2) Reflect-to-Note citing two Highlights offline — queues note.upsert + reflect event
    const reflectItem = initial.reflect[0];
    if (reflectItem === undefined) {
      throw new Error("Expected Reflect item");
    }
    const hlCandidates = initial.linkCandidates.filter(
      (c) => c.entityType === "highlight",
    );
    const firstCite = hlCandidates[0];
    const secondCite = hlCandidates[1];
    if (firstCite === undefined || secondCite === undefined) {
      throw new Error("Expected at least two Highlight link candidates");
    }
    let body = "Offline mobile synthesis combining";
    body = appendMobileReflectCitation(body, firstCite, "supports");
    body = appendMobileReflectCitation(body, secondCite, "contradicts");
    expect(parseNoteReferences(body)).toHaveLength(2);

    const reflectOutcome = saveMobileReflectNote({
      sessionUserId: USER_ID,
      getStore: () => store,
      subject: reflectItem.subject,
      title: "Mobile Retrieval Synthesis",
      bodyMarkdown: body,
      clientEventId: "90000000-0000-4000-8000-000000000002",
      reviewedAtIso: NOW_ISO,
    });
    expect(reflectOutcome.kind).toBe("ok");
    expect(store.listRecallCards()[0]?.due_at).toBe(dueBeforeNonRecall);

    // 3) Cloze Recall offline — deterministic local foldRecallCard preview + queued event
    const previewGood = previewMobileRecallGrade({
      store,
      spaceId: SPACE_ID,
      card: recallItem.rawCard,
      rating: 3,
      reviewedAtIso: NOW_ISO,
    });
    expect(previewGood.reps).toBe(1);
    expect(previewGood.dueAt.getTime()).toBeGreaterThan(Date.parse(NOW_ISO));

    const recallOutcome = recordMobileReviewEvent({
      sessionUserId: USER_ID,
      getStore: () => store,
      event: {
        clientEventId: ClientEventIdSchema.parse(
          "90000000-0000-4000-8000-000000000003",
        ),
        mode: "recall",
        cardId: CARD_ID,
        rating: 3,
        reviewedAt: NOW_ISO,
      },
    });
    expect(recallOutcome.kind).toBe("ok");
    if (recallOutcome.kind === "ok") {
      expect(recallOutcome.foldedCard?.reps).toBe(1);
      expect(recallOutcome.foldedCard?.dueAt.toISOString()).toBe(
        previewGood.dueAt.toISOString(),
      );
    }

    // Re-reading offline session reflects folded Recall card (no longer due) and completed non-recall items
    const afterSession = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261201,
    });
    expect(afterSession.recall).toHaveLength(0);
    expect(afterSession.pendingReviewEventCount).toBe(3);

    // 4) Reconnect sync drains queued note.upsert + review.event.record ops via sync.push
    const pushedOps: SyncPushOpInput[] = [];
    const syncRes = await syncMobileSpace({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "jwt-mobile",
      nowIso: NOW_ISO,
      fetchFn: async (url, init) => {
        if (url.endsWith("/v1/space/me")) {
          return new Response(JSON.stringify({ id: SPACE_ID }), {
            status: 200,
          });
        }
        if (url.endsWith("/v1/sync/push")) {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as {
            ops: SyncPushOpInput[];
          };
          pushedOps.push(...parsed.ops);
          return new Response(
            JSON.stringify({
              results: parsed.ops.map((op) => ({
                clientOpId: op.clientOpId,
                status: "applied",
                entityId:
                  op.kind === "note.upsert"
                    ? "80000000-0000-4000-8000-000000000001"
                    : op.clientOpId,
              })),
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            cursorSeq: 20,
            nextCursor: { xid: 1, seq: 20 },
            hasMore: false,
            documents: [],
            snapshots: [],
            highlights: [],
            recallCards: [],
            notes: [],
          }),
          { status: 200 },
        );
      },
    });

    expect(syncRes.flushedCount).toBe(4);
    expect(store.listOutbox()).toHaveLength(0);
    expect(pushedOps.map((op) => op.kind)).toEqual([
      "review.event.record",
      "note.upsert",
      "review.event.record",
      "review.event.record",
    ]);

    store.close();
  });

  test("read-only iOS widget emits exposure deep link and opening almetia://recall?source=widget records exposure only without mutating FSRS [prop:review-non-recall-surface]", async () => {
    const store = await seedMobileStore();
    const dueCards = store.listDueRecallCards(NOW_ISO, 15);
    const widgetProps = buildDailyRecallWidgetProps(dueCards);
    expect(widgetProps).toEqual({
      kind: "due",
      dueCount: 1,
      nextFront: "Active [...] strengthens memory traces.",
      sourceTitle: "Retrieval Practice Handbook",
      deepLinkUrl: `almetia://recall?source=widget&subjectKind=highlight&subjectId=${HL_RECALL_ID}`,
    });

    const cardBefore = store.listRecallCards()[0];
    const parsedUrl = new URL(widgetProps.deepLinkUrl);
    const exposure = recordMobileWidgetExposure({
      sessionUserId: USER_ID,
      getStore: () => store,
      source: parsedUrl.searchParams.get("source") ?? undefined,
      subjectKind: parsedUrl.searchParams.get("subjectKind") ?? undefined,
      subjectId: parsedUrl.searchParams.get("subjectId") ?? undefined,
      clientEventId: "90000000-0000-4000-8000-000000000010",
      reviewedAtIso: NOW_ISO,
    });
    expect(exposure).toEqual({
      kind: "recorded",
      clientEventId: "90000000-0000-4000-8000-000000000010",
      subject: { kind: "highlight", highlightId: HL_RECALL_ID },
    });

    const outbox = store.listOutbox({ spaceId: SPACE_ID });
    expect(outbox).toHaveLength(1);
    const queuedPayload = JSON.parse(outbox[0]?.payload_json ?? "{}") as {
      kind: string;
      event: { mode: string; surface: string; rating?: number };
    };
    expect(queuedPayload.kind).toBe("review.event.record");
    expect(queuedPayload.event.mode).toBe("exposure");
    expect(queuedPayload.event.surface).toBe("widget");
    expect(queuedPayload.event.rating).toBeUndefined();

    // FSRS card state and due_at remain completely untouched
    const cardAfter = store.listRecallCards()[0];
    expect(cardAfter?.due_at).toBe(cardBefore?.due_at);
    expect(cardAfter?.reps).toBe(0);

    // Non-widget openings do not emit exposure
    const skipped = recordMobileWidgetExposure({
      sessionUserId: USER_ID,
      getStore: () => store,
      source: "tab",
    });
    expect(skipped).toEqual({ kind: "skipped" });

    store.close();
  });

  test("offline enrolment toggle and Project learning_paused isolation control review scope cleanly", async () => {
    const store = await seedMobileStore();
    // Attach HL_REDISCOVER_ID exclusively to paused Project, and HL_RECALL_ID to both paused and active Projects
    store.applyDelta({
      cursorSeq: 25,
      nextCursor: { xid: 1, seq: 25 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projectItems: [
        {
          id: "71000000-0000-4000-8000-000000000001",
          spaceId: SPACE_ID,
          projectId: PROJECT_PAUSED_ID,
          documentId: null,
          highlightId: HL_REDISCOVER_ID,
          noteId: null,
          syncSeq: 21,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
        {
          id: "71000000-0000-4000-8000-000000000002",
          spaceId: SPACE_ID,
          projectId: PROJECT_PAUSED_ID,
          documentId: null,
          highlightId: HL_RECALL_ID,
          noteId: null,
          syncSeq: 22,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
        {
          id: "71000000-0000-4000-8000-000000000003",
          spaceId: SPACE_ID,
          projectId: PROJECT_ACTIVE_ID,
          documentId: null,
          highlightId: HL_RECALL_ID,
          noteId: null,
          syncSeq: 23,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
    });

    // Global review excludes paused-only HL_REDISCOVER_ID while keeping shared HL_RECALL_ID active
    const globalSession = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261201,
    });
    expect(
      globalSession.items.some(
        (item) =>
          item.subject.kind === "highlight" &&
          item.subject.highlightId === HL_REDISCOVER_ID,
      ),
    ).toBe(false);
    expect(globalSession.recall.some((item) => item.cardId === CARD_ID)).toBe(
      true,
    );
    expect(
      mobileExtraPractice(globalSession, "ROEDIGER").map((q) => q.cardId),
    ).toEqual([CARD_ID]);

    // Paused Project view reports projectPaused=true with zero items
    const pausedProjectSession = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      projectId: PROJECT_PAUSED_ID,
      nowIso: NOW_ISO,
    });
    expect(pausedProjectSession.projectPaused).toBe(true);
    expect(pausedProjectSession.items).toHaveLength(0);
    expect(mobileExtraPractice(pausedProjectSession, "")).toEqual([]);

    // Pausing HL_RECALL_ID offline immediately removes it from the queue
    const pauseOutcome = toggleMobileLearningEnrolment({
      sessionUserId: USER_ID,
      getStore: () => store,
      subject: { kind: "highlight", highlightId: HL_RECALL_ID },
      status: "paused",
    });
    expect(pauseOutcome.kind).toBe("ok");

    const afterPause = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261201,
    });
    expect(afterPause.recall).toHaveLength(0);
    expect(mobileExtraPractice(afterPause, "")).toEqual([]);

    const signedOut = readVerifiedMobileReviewSession({
      sessionUserId: null,
      getStore: () => store,
      nowIso: NOW_ISO,
    });
    expect(signedOut.authorized).toBe(false);
    expect(signedOut.items).toHaveLength(0);
    expect(mobileExtraPractice(signedOut, "")).toEqual([]);

    store.close();
  });

  test("a changed enrolment rejects stale Resume and Recall even when the replacement clock is older [control:mobile-review-fresh-learning]", async () => {
    const store = await seedMobileStore();
    const scope = {
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
    };
    const initial = readVerifiedMobileReviewSession(scope);
    const subject = { kind: "highlight" as const, highlightId: HL_RECALL_ID };
    const key = `highlight:${HL_RECALL_ID}`;
    const first = initial.enrolments.get(key);
    const item = initial.recall[0];
    if (!first || !item) throw new Error("Expected an active enrolment");
    const skipped = { ...initial, skippedKeys: new Set([item.key]) };
    expect(mobileReviewRemainder(skipped)).toEqual({ skipped: 1, unseen: 0 });
    const paused = toggleMobileLearningEnrolment({
      ...scope,
      subject,
      status: "paused",
      expected: first,
    });
    if (paused.kind !== "ok") throw new Error("Expected a queued pause");
    const queued = readVerifiedMobileReviewSession(scope).enrolments.get(key);
    if (!queued) throw new Error("Expected a paused enrolment");
    expect(queued.status).toBe("paused");
    store.markOutboxDispatched([paused.clientOpId]);
    expect(
      toggleMobileLearningEnrolment({
        ...scope,
        subject,
        status: "active",
        expected: queued,
      }),
    ).toEqual({ kind: "conflict" });
    expect(
      mobileReviewRemainder(
        resumeMobileReviewSession(
          skipped,
          readVerifiedMobileReviewSession(scope),
        ),
      ),
    ).toEqual({ skipped: 0, unseen: 0 });
    const grade = () =>
      recordMobileReviewEvent({
        ...scope,
        expectedRecall: { item, enrolment: first, projectId: null },
        event: {
          clientEventId: ClientEventIdSchema.parse(
            "90000000-0000-4000-8000-000000000088",
          ),
          mode: "recall",
          cardId: CARD_ID,
          rating: 3,
          reviewedAt: NOW_ISO,
        },
      });
    expect(grade()).toEqual({
      kind: "invalid",
      message: "This card is no longer due. Refresh Review.",
    });
    const display = () =>
      readVerifiedMobileTodayView(scope).recentHighlights.find(
        (h) => h.id === HL_RECALL_ID,
      );
    const inReader = () =>
      readVerifiedDocumentReaderView({
        ...scope,
        documentId: DOC_ID,
      }).highlights.find((h) => h.id === HL_RECALL_ID);
    expect(display()).toMatchObject({ paused: true, enrolled: false });
    expect(inReader()).toMatchObject({ paused: true, enrolled: false });
    const replacement = "70000000-0000-4000-8000-000000000016";
    const older = "2026-10-01T00:00:00.000Z";
    const next = {
      cursorSeq: 31,
      cursorXid: 2,
      hasMore: false,
      documents: [],
      snapshots: [],
      notes: [],
      highlights: [],
      recallCards: [],
      learningEnrolments: [
        {
          id: replacement,
          spaceId: SPACE_ID,
          highlightId: HL_RECALL_ID,
          noteId: null,
          status: "active" as const,
          enrolledAt: older,
          syncSeq: 31,
          syncXid: 2,
          updatedAt: older,
          deletedAt: null,
        },
      ],
    };
    store.applyDelta(next);
    const fresh = readVerifiedMobileReviewSession(scope);
    expect(fresh.enrolments.get(key)).toMatchObject({
      status: "active",
      pendingOpId: null,
      row: { id: replacement },
    });
    for (const view of [display(), inReader()]) {
      expect(view).toMatchObject({
        enrolled: true,
        paused: false,
        enrolment: { id: replacement, sync_seq: 31 },
      });
    }
    const obsolete = resolveHighlightAction(
      { sessionUserId: USER_ID, getStore: scope.getStore },
      {
        kind: "set_enrolment",
        highlightId: HL_RECALL_ID,
        status: "active",
        expectedEnrolment: queued.row,
      },
    );
    expect(obsolete).toMatchObject({ ok: false, error: { kind: "conflict" } });
    const current = resolveHighlightAction(
      { sessionUserId: USER_ID, getStore: scope.getStore },
      {
        kind: "set_enrolment",
        highlightId: HL_RECALL_ID,
        status: "paused",
        expectedEnrolment: fresh.enrolments.get(key)?.row,
      },
    );
    expect(current).toMatchObject({
      ok: true,
      value: { enrolmentId: replacement, baseSyncSeq: 31 },
    });
    const staleUnboundId = "89000000-0000-4000-8000-000000000088";
    store.enqueueSyncOp(
      {
        kind: "learning.enrolment.set",
        clientOpId: staleUnboundId,
        subject,
        status: "paused",
      },
      { spaceId: SPACE_ID, createdAtIso: "2027-02-01T12:00:00.000Z" },
    );
    expect(
      readVerifiedMobileReviewSession(scope).enrolments.get(key)?.status,
    ).toBe("active");
    store.deleteOutboxItem(staleUnboundId);
    expect(grade()).toEqual({
      kind: "invalid",
      message: "This card is no longer due. Refresh Review.",
    });
    expect(
      toggleMobileLearningEnrolment({
        ...scope,
        subject,
        status: "paused",
        expected: first,
      }),
    ).toEqual({ kind: "conflict" });
    store.applyDelta({
      ...next,
      cursorSeq: 32,
      learningEnrolments: next.learningEnrolments.map((row) => ({
        ...row,
        status: "paused",
        syncSeq: 32,
        updatedAt: "2027-02-01T12:00:00.000Z",
      })),
    });
    expect(
      readVerifiedMobileReviewSession(scope).enrolments.get(key)?.row.id,
    ).toBe(replacement);
    expect(
      toggleMobileLearningEnrolment({
        ...scope,
        subject,
        status: "active",
        expected: queued,
      }),
    ).toEqual({ kind: "conflict" });
    store.applyDelta({
      ...next,
      cursorSeq: 34,
      learningEnrolments: next.learningEnrolments.flatMap((row) => [
        { ...row, id: first.row.id, syncSeq: 33, deletedAt: NOW_ISO },
        { ...row, syncSeq: 34, deletedAt: NOW_ISO },
      ]),
    });
    const retired = readVerifiedMobileReviewSession(scope);
    expect(retired.enrolments.has(key)).toBe(false);
    expect(mobileExtraPractice(retired, "")).toEqual([]);
    expect(grade()).toEqual({
      kind: "invalid",
      message: "This card is no longer due. Refresh Review.",
    });
    expect(store.listOutbox().map((row) => row.id)).toEqual([
      paused.clientOpId,
    ]);
    expect(store.listRecallCards()[0]?.due_at).toBe("2026-12-01T09:00:00.000Z");
    store.applyDelta({
      ...next,
      cursorSeq: 35,
      learningEnrolments: next.learningEnrolments.map((row) => ({
        ...row,
        id: "70000000-0000-4000-8000-000000000017",
        syncSeq: 0,
        syncXid: 0,
      })),
    });
    const pending = readVerifiedMobileReviewSession(scope);
    expect(pending.enrolments.get(key)?.canChange).toBe(false);
    expect(pending.dueRecallIds).toEqual([]);
    expect(mobileExtraPractice(pending, "")).toEqual([]);
    expect(
      toggleMobileLearningEnrolment({ ...scope, subject, status: "paused" }),
    ).toEqual({ kind: "conflict" });
    expect(store.listOutbox().map((row) => row.id)).toEqual([
      paused.clientOpId,
    ]);
    store.close();
  });

  test("offline Archive releases a chosen question. A future card stays in practice, outside scheduled Recall [control:mobile-review-eligibility]", async () => {
    const store = await seedMobileStore();
    const scope = {
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
    };
    const questionId = "50000000-0000-4000-8000-000000000099";
    const future = "50000000-0000-4000-8000-000000000098";
    const card = {
      spaceId: SPACE_ID,
      mode: "qa",
      front: "How many?",
      back: "Five",
      reps: 0,
      muted: false,
      dueAt: NOW_ISO,
      createdAt: "2026-11-21T12:00:00.000Z",
      updatedAt: NOW_ISO,
      deletedAt: null,
    };
    store.applyDelta({
      cursorSeq: 32,
      cursorXid: 2,
      hasMore: false,
      documents: [],
      snapshots: [],
      notes: [],
      highlights: [],
      recallCards: [
        { ...card, id: questionId, highlightId: HL_UNREAD_ID, syncSeq: 29 },
        {
          ...card,
          id: future,
          highlightId: HL_REFLECT_ID,
          syncSeq: 30,
          dueAt: "2026-12-20T00:00:00.000Z",
        },
        {
          ...card,
          id: "50000000-0000-4000-8000-000000000097",
          highlightId: HL_RECALL_ID,
          syncSeq: 31,
          muted: true,
        },
        {
          ...card,
          id: "50000000-0000-4000-8000-000000000096",
          highlightId: "40000000-0000-4000-8000-000000000096",
          syncSeq: 32,
        },
      ],
    });
    const initial = readVerifiedMobileReviewSession(scope);
    expect(initial.dueRecallIds).toEqual([CARD_ID]);
    expect(mobileExtraPractice(initial, "").map((q) => q.cardId)).toEqual([
      CARD_ID,
      future,
    ]);
    expect(
      recordMobileReviewEvent({
        ...scope,
        event: {
          clientEventId: ClientEventIdSchema.parse(
            "90000000-0000-4000-8000-000000000089",
          ),
          mode: "recall",
          cardId: future,
          rating: 3,
          reviewedAt: NOW_ISO,
        },
      }),
    ).toEqual({
      kind: "invalid",
      message: "This card is no longer due. Refresh Review.",
    });
    expect(store.listOutbox()).toEqual([]);
    const opId = "80000000-0000-4000-8000-000000000096";
    store.enqueueSyncOp(
      {
        kind: "document.triage",
        documentId: UNREAD_DOC_ID,
        readingStatus: "archived",
        baseSyncSeq: 2,
        baseUpdatedAt: "2026-12-01T08:00:00.000Z",
        clientOpId: opId,
      },
      { spaceId: SPACE_ID },
    );
    const archived = readVerifiedMobileReviewSession(scope);
    expect(archived.dueRecallIds).toEqual([CARD_ID, questionId]);
    expect(
      mobileExtraPractice(archived, " Unread Inbox ").map((q) => q.cardId),
    ).toEqual([questionId]);
    expect(readVerifiedMobileTodayView(scope).inboxCount).toBe(0);
    store.applyDelta({
      cursorSeq: 33,
      cursorXid: 2,
      hasMore: false,
      documents: [
        {
          id: UNREAD_DOC_ID,
          spaceId: SPACE_ID,
          kind: "web",
          title: "Unread Inbox Article",
          author: null,
          canonicalUrl: "https://example.com/unread-inbox",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 33,
          syncXid: 2,
          updatedAt: "2026-11-29T08:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [],
      notes: [],
      highlights: [],
      recallCards: [],
    });
    const refreshed = readVerifiedMobileTodayView(scope);
    expect([
      refreshed.inboxCount,
      refreshed.reviewSession.dueRecallIds,
    ]).toEqual([1, [CARD_ID]]);
    expect(
      mobileExtraPractice(refreshed.reviewSession, "Unread Inbox"),
    ).toEqual([]);
    expect(
      recordMobileReviewEvent({
        ...scope,
        event: {
          clientEventId: ClientEventIdSchema.parse(
            "90000000-0000-4000-8000-000000000098",
          ),
          mode: "recall",
          cardId: questionId,
          rating: 3,
          reviewedAt: NOW_ISO,
        },
      }),
    ).toEqual({
      kind: "invalid",
      message: "This card is no longer due. Refresh Review.",
    });
    expect(store.listOutbox().map((item) => item.id)).toEqual([opId]);
    store.deleteOutboxItem(opId);
    expect(readVerifiedMobileReviewSession(scope).dueRecallIds).toEqual([
      CARD_ID,
    ]);
    const reviewAt = "2026-11-24T12:00:00.000Z";
    store.applyDelta({
      cursorSeq: 34,
      cursorXid: 2,
      hasMore: false,
      documents: [],
      snapshots: [],
      notes: [],
      highlights: [],
      recallCards: [],
      reviewEvents: [
        {
          id: "93000000-0000-4000-8000-000000000089",
          clientEventId: "90000000-0000-4000-8000-000000000089",
          spaceId: SPACE_ID,
          mode: "recall",
          highlightId: HL_REFLECT_ID,
          noteId: null,
          cardId: future,
          rating: 1,
          surface: null,
          reviewedAt: reviewAt,
          clientReviewedAt: reviewAt,
          receivedAt: reviewAt,
          durationMs: null,
          syncSeq: 34,
          syncXid: 2,
          createdAt: reviewAt,
        },
      ],
    });
    const ranked = readVerifiedMobileReviewSession(scope);
    expect(mobileExtraPractice(ranked, "").map((q) => q.cardId)).toEqual([
      future,
      CARD_ID,
    ]);
    expect(ranked.dueRecallIds).toEqual([CARD_ID]);
    store.close();
  });

  test("excludes muted Recall Cards from the mobile daily review session", async () => {
    const store = await seedMobileStore();
    const mutedNewCardId = "50000000-0000-4000-8000-000000000002";
    const mutedReviewedCardId = "50000000-0000-4000-8000-000000000003";
    store.applyDelta({
      cursorSeq: 26,
      nextCursor: { xid: 1, seq: 26 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      notes: [],
      recallCards: [
        {
          id: mutedNewCardId,
          spaceId: SPACE_ID,
          highlightId: HL_REDISCOVER_ID,
          noteId: null,
          mode: "cloze",
          front: "Muted {{c1::new}} card should stay hidden.",
          back: "new",
          dueAt: "2026-12-01T08:00:00.000Z",
          stability: 0,
          difficulty: 0,
          elapsedDays: 0,
          scheduledDays: 0,
          reps: 0,
          lapses: 0,
          state: 0,
          lastReviewAt: null,
          muted: true,
          syncSeq: 24,
          createdAt: "2026-12-01T07:00:00.000Z",
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
        {
          id: mutedReviewedCardId,
          spaceId: SPACE_ID,
          highlightId: HL_REFLECT_ID,
          noteId: null,
          mode: "qa",
          front: "Muted reviewed card should also stay hidden.",
          back: "hidden",
          dueAt: "2026-12-01T08:00:00.000Z",
          stability: 2.5,
          difficulty: 5.0,
          elapsedDays: 1,
          scheduledDays: 2,
          reps: 2,
          lapses: 0,
          state: 2,
          lastReviewAt: "2026-11-30T08:00:00.000Z",
          muted: true,
          syncSeq: 25,
          createdAt: "2026-11-28T07:00:00.000Z",
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
    });

    const session = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261201,
    });
    expect(session.recall.map((item) => item.cardId)).toEqual([CARD_ID]);
    expect(session.totalDueRecall).toBe(1);

    store.close();
  });

  test("includes archived paused Projects when resolving Space-wide mobile learning pauses", async () => {
    const store = await seedMobileStore();
    const archivedPausedProjectId = "60000000-0000-4000-8000-000000000009";
    store.applyDelta({
      cursorSeq: 27,
      nextCursor: { xid: 1, seq: 27 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [
        {
          id: archivedPausedProjectId,
          spaceId: SPACE_ID,
          name: "Archived Paused Research",
          descriptionMarkdown: "",
          status: "archived",
          learningPaused: true,
          syncSeq: 24,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
      projectItems: [
        {
          id: "71000000-0000-4000-8000-000000000011",
          spaceId: SPACE_ID,
          projectId: archivedPausedProjectId,
          documentId: null,
          highlightId: HL_REDISCOVER_ID,
          noteId: null,
          syncSeq: 25,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
        {
          id: "71000000-0000-4000-8000-000000000012",
          spaceId: SPACE_ID,
          projectId: archivedPausedProjectId,
          documentId: null,
          highlightId: HL_RECALL_ID,
          noteId: null,
          syncSeq: 26,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
        {
          id: "71000000-0000-4000-8000-000000000013",
          spaceId: SPACE_ID,
          projectId: PROJECT_ACTIVE_ID,
          documentId: null,
          highlightId: HL_RECALL_ID,
          noteId: null,
          syncSeq: 27,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
    });

    const globalSession = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261201,
    });
    expect(
      globalSession.projects.some((p) => p.id === archivedPausedProjectId),
    ).toBe(false);
    expect(
      globalSession.items.some(
        (item) =>
          item.subject.kind === "highlight" &&
          item.subject.highlightId === HL_REDISCOVER_ID,
      ),
    ).toBe(false);
    expect(globalSession.recall.map((item) => item.cardId)).toEqual([CARD_ID]);

    const directArchivedSession = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      projectId: archivedPausedProjectId,
      nowIso: NOW_ISO,
      seed: 20261201,
    });
    expect(directArchivedSession.projectPaused).toBe(true);
    expect(directArchivedSession.items).toHaveLength(0);

    store.close();
  });

  test("skips widget exposure when the deep link omits or names a missing subject", async () => {
    const store = await seedMobileStore();

    const emptyWidget = recordMobileWidgetExposure({
      sessionUserId: USER_ID,
      getStore: () => store,
      source: "widget",
      reviewedAtIso: NOW_ISO,
    });
    expect(emptyWidget).toEqual({ kind: "skipped" });

    const missingHighlight = recordMobileWidgetExposure({
      sessionUserId: USER_ID,
      getStore: () => store,
      source: "widget",
      subjectKind: "highlight",
      subjectId: "40000000-0000-4000-8000-000000000999",
      reviewedAtIso: NOW_ISO,
    });
    expect(missingHighlight).toEqual({ kind: "skipped" });

    const missingNote = recordMobileWidgetExposure({
      sessionUserId: USER_ID,
      getStore: () => store,
      source: "widget",
      subjectKind: "note",
      subjectId: "50000000-0000-4000-8000-000000000999",
      reviewedAtIso: NOW_ISO,
    });
    expect(missingNote).toEqual({ kind: "skipped" });

    expect(store.listOutbox({ spaceId: SPACE_ID })).toHaveLength(0);

    store.close();
  });

  test("suppresses acknowledged Recall grades when delta pull fails and preserves newer card projections ahead of partial ledgers", async () => {
    const store = await seedMobileStore();
    const priorReviewAt = "2026-11-29T09:00:00.000Z";
    const priorEventId = "90000000-0000-4000-8000-000000000091";
    store.applyDelta({
      cursorSeq: 22,
      nextCursor: { xid: 1, seq: 22 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      notes: [],
      recallCards: [
        {
          id: CARD_ID,
          spaceId: SPACE_ID,
          highlightId: HL_RECALL_ID,
          noteId: null,
          mode: "cloze",
          front: "Active {{c1::retrieval}} strengthens memory traces.",
          back: "retrieval",
          dueAt: "2026-12-01T09:00:00.000Z",
          stability: 1.5,
          difficulty: 5.0,
          elapsedDays: 0,
          scheduledDays: 2,
          reps: 1,
          lapses: 0,
          state: 2,
          lastReviewAt: priorReviewAt,
          muted: false,
          syncSeq: 21,
          createdAt: "2026-11-28T08:10:00.000Z",
          updatedAt: priorReviewAt,
          deletedAt: null,
        },
      ],
      reviewEvents: [
        {
          id: "91000000-0000-4000-8000-000000000091",
          spaceId: SPACE_ID,
          clientEventId: priorEventId,
          mode: "recall",
          highlightId: HL_RECALL_ID,
          noteId: null,
          cardId: CARD_ID,
          rating: 3,
          surface: null,
          reviewedAt: priorReviewAt,
          clientReviewedAt: priorReviewAt,
          receivedAt: priorReviewAt,
          durationMs: 1200,
          syncSeq: 22,
          syncXid: 1,
          createdAt: priorReviewAt,
        },
      ],
    });

    const beforeGrade = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261201,
    });
    expect(beforeGrade.recall.map((item) => item.cardId)).toEqual([CARD_ID]);

    const secondEventId = "90000000-0000-4000-8000-000000000092";
    const outcome = recordMobileReviewEvent({
      sessionUserId: USER_ID,
      getStore: () => store,
      event: {
        clientEventId: ClientEventIdSchema.parse(secondEventId),
        mode: "recall",
        cardId: CARD_ID,
        rating: 3,
        reviewedAt: NOW_ISO,
      },
    });
    expect(outcome.kind).toBe("ok");

    await expect(
      syncMobileSpace({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-mobile",
        nowIso: NOW_ISO,
        fetchFn: async (url, init) => {
          if (url.endsWith("/v1/space/me")) {
            return new Response(JSON.stringify({ id: SPACE_ID }), {
              status: 200,
            });
          }
          if (url.endsWith("/v1/sync/push")) {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as {
              ops: SyncPushOpInput[];
            };
            return new Response(
              JSON.stringify({
                results: parsed.ops.map((op) => ({
                  clientOpId: op.clientOpId,
                  status: "applied",
                  entityId: CARD_ID,
                  serverRecord: {
                    id: CARD_ID,
                    dueAt: "2026-12-10T12:00:00.000Z",
                    reps: 2,
                    syncSeq: 25,
                    syncXid: 2,
                  },
                })),
              }),
              { status: 200 },
            );
          }
          return new Response("Pull temporarily unavailable", { status: 503 });
        },
      }),
    ).rejects.toThrow();

    expect(store.listOutbox({ spaceId: SPACE_ID })).toHaveLength(0);

    const afterPushBeforePull = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261201,
    });
    expect(afterPushBeforePull.recall).toHaveLength(0);
    expect(afterPushBeforePull.totalDueRecall).toBe(0);

    store.applyDelta({
      cursorSeq: 25,
      nextCursor: { xid: 2, seq: 25 },
      hasMore: true,
      documents: [],
      snapshots: [],
      highlights: [],
      notes: [],
      recallCards: [
        {
          id: CARD_ID,
          spaceId: SPACE_ID,
          highlightId: HL_RECALL_ID,
          noteId: null,
          mode: "cloze",
          front: "Active {{c1::retrieval}} strengthens memory traces.",
          back: "retrieval",
          dueAt: "2026-12-10T12:00:00.000Z",
          stability: 6.4,
          difficulty: 4.9,
          elapsedDays: 2,
          scheduledDays: 9,
          reps: 2,
          lapses: 0,
          state: 2,
          lastReviewAt: NOW_ISO,
          muted: false,
          syncSeq: 25,
          syncXid: 2,
          createdAt: "2026-11-28T08:10:00.000Z",
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
      reviewEvents: [],
    });

    const afterPartialCardPull = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261201,
    });
    expect(afterPartialCardPull.recall).toHaveLength(0);
    expect(afterPartialCardPull.totalDueRecall).toBe(0);

    store.close();
  });

  test("binds mobile Reflect drafts to each review item within the owner scope and clears all drafts on account or Space change", () => {
    const ownerA = mobileReviewOwnerKey(USER_ID, SPACE_ID);
    expect(ownerA).toBe(`${USER_ID}:${SPACE_ID}`);
    expect(mobileReviewOwnerKey(null, SPACE_ID)).toBeNull();
    expect(mobileReviewOwnerKey(USER_ID, null)).toBeNull();

    const itemKeyA = `reflect:highlight:${HL_REDISCOVER_ID}`;
    const itemKeyB = `reflect:highlight:${HL_RECALL_ID}`;

    let drafts = updateMobileReflectDraftForItem(
      EMPTY_MOBILE_REFLECT_DRAFT,
      ownerA,
      itemKeyA,
      {
        title: "Private synthesis for Project A",
        body: "Confidential thoughts for subject A.",
      },
    );
    expect(readMobileReflectDraftForItem(drafts, ownerA, itemKeyA)).toEqual({
      title: "Private synthesis for Project A",
      body: "Confidential thoughts for subject A.",
    });
    expect(readMobileReflectDraftForItem(drafts, ownerA, itemKeyB)).toEqual(
      EMPTY_MOBILE_REFLECT_DRAFT_ENTRY,
    );

    drafts = updateMobileReflectDraftForItem(drafts, ownerA, itemKeyB, {
      title: "Project B reflection",
      body: "Subject B synthesis.",
    });
    drafts = clearMobileReflectDraftForItem(drafts, ownerA, itemKeyB);
    expect(readMobileReflectDraftForItem(drafts, ownerA, itemKeyB)).toEqual(
      EMPTY_MOBILE_REFLECT_DRAFT_ENTRY,
    );
    expect(readMobileReflectDraftForItem(drafts, ownerA, itemKeyA)).toEqual({
      title: "Private synthesis for Project A",
      body: "Confidential thoughts for subject A.",
    });

    const signedOutDraft = reconcileMobileReflectDraft(drafts, null);
    expect(signedOutDraft).toEqual(EMPTY_MOBILE_REFLECT_DRAFT);

    const ownerB = mobileReviewOwnerKey(
      "user-b-other",
      "20000000-0000-4000-8000-000000000002",
    );
    expect(reconcileMobileReflectDraft(drafts, ownerB)).toEqual({
      ownerKey: ownerB,
      draftsByItemKey: {},
    });

    const sameUserSpaceB = mobileReviewOwnerKey(
      USER_ID,
      "20000000-0000-4000-8000-000000000002",
    );
    expect(reconcileMobileReflectDraft(drafts, sameUserSpaceB)).toEqual({
      ownerKey: sameUserSpaceB,
      draftsByItemKey: {},
    });
  });

  test("preserves pending submit_review and recall.review grades from the previous mobile screen until synced", async () => {
    const store = await seedMobileStore();
    const secondCardId = "50000000-0000-4000-8000-000000000099";
    store.applyDelta({
      cursorSeq: 22,
      nextCursor: { xid: 1, seq: 22 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      notes: [],
      recallCards: [
        {
          id: secondCardId,
          spaceId: SPACE_ID,
          highlightId: HL_REDISCOVER_ID,
          noteId: null,
          mode: "qa",
          front: "What strengthens transfer across domains?",
          back: "Desirable difficulty.",
          dueAt: "2026-12-01T09:00:00.000Z",
          stability: 0,
          difficulty: 0,
          elapsedDays: 0,
          scheduledDays: 0,
          reps: 0,
          lapses: 0,
          state: 0,
          lastReviewAt: null,
          muted: false,
          syncSeq: 22,
          createdAt: "2026-12-01T08:10:00.000Z",
          updatedAt: "2026-12-01T08:10:00.000Z",
          deletedAt: null,
        },
      ],
    });

    store.recordReview({
      spaceId: SPACE_ID,
      cardId: CARD_ID,
      rating: 3,
      eventId: "90000000-0000-4000-8000-000000000095",
      reviewedAt: NOW_ISO,
    });
    store.enqueueSyncOp(
      {
        clientOpId: "90000000-0000-4000-8000-000000000096",
        kind: "recall.review",
        cardId: secondCardId,
        rating: 1,
        eventId: "90000000-0000-4000-8000-000000000096",
        reviewedAt: "2026-12-01T11:30:00.000Z",
      },
      { spaceId: SPACE_ID, createdAtIso: "2026-12-01T11:30:00.000Z" },
    );

    const session = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261201,
    });
    expect(session.recall).toHaveLength(0);
    expect(session.totalDueRecall).toBe(0);
    expect(session.pendingReviewEventCount).toBe(2);

    store.close();
  });

  test("preserves selected mobile plan while advancing completed items and excludes completed subjects across modes on reload", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_ID, USER_ID);
    store.applyDelta({
      cursorSeq: 10,
      nextCursor: { xid: 1, seq: 10 },
      hasMore: false,
      documents: [],
      snapshots: [],
      recallCards: [],
      notes: [],
      highlights: [
        {
          id: HL_REDISCOVER_ID,
          spaceId: SPACE_ID,
          documentId: null,
          text: "First enrolled standalone highlight.",
          note: null,
          color: null,
          locationStart: null,
          contentHash: "hash-a",
          syncSeq: 1,
          updatedAt: "2026-12-01T08:00:00.000Z",
          deletedAt: null,
        },
        {
          id: HL_REFLECT_ID,
          spaceId: SPACE_ID,
          documentId: null,
          text: "Second enrolled standalone highlight.",
          note: null,
          color: null,
          locationStart: null,
          contentHash: "hash-b",
          syncSeq: 2,
          updatedAt: "2026-12-01T08:01:00.000Z",
          deletedAt: null,
        },
      ],
      learningEnrolments: [
        {
          id: "70000000-0000-4000-8000-000000000021",
          spaceId: SPACE_ID,
          highlightId: HL_REDISCOVER_ID,
          noteId: null,
          status: "active",
          enrolledAt: "2026-12-01T08:00:00.000Z",
          syncSeq: 3,
          syncXid: 1,
          updatedAt: "2026-12-01T08:00:00.000Z",
          deletedAt: null,
        },
        {
          id: "70000000-0000-4000-8000-000000000022",
          spaceId: SPACE_ID,
          highlightId: HL_REFLECT_ID,
          noteId: null,
          status: "active",
          enrolledAt: "2026-12-01T08:01:00.000Z",
          syncSeq: 4,
          syncXid: 1,
          updatedAt: "2026-12-01T08:01:00.000Z",
          deletedAt: null,
        },
      ],
      reviewEvents: [],
      projects: [],
      projectItems: [],
    });

    const initial = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261201,
      limits: { recall: 10, rediscover: 1, reflect: 1 },
    });
    expect(initial.rediscover).toHaveLength(1);
    expect(initial.reflect).toHaveLength(1);
    const firstRediscover = initial.rediscover[0];
    const originalReflect = initial.reflect[0];
    if (firstRediscover === undefined || originalReflect === undefined) {
      throw new Error("Expected Rediscover and Reflect items");
    }

    const recordRes = recordMobileReviewEvent({
      sessionUserId: USER_ID,
      getStore: () => store,
      event: {
        clientEventId: ClientEventIdSchema.parse(
          "90000000-0000-4000-8000-000000000097",
        ),
        mode: "rediscover",
        subject: firstRediscover.subject,
        reviewedAt: NOW_ISO,
      },
    });
    expect(recordRes.kind).toBe("ok");

    const advanced = advanceMobileReviewSession(initial, firstRediscover.key);
    expect(advanced.rediscover).toHaveLength(0);
    expect(advanced.reflect.map((item) => item.key)).toEqual([
      originalReflect.key,
    ]);
    expect(advanced.items.map((item) => item.key)).toEqual([
      originalReflect.key,
    ]);
    expect(advanced.pendingReviewEventCount).toBe(
      initial.pendingReviewEventCount + 1,
    );

    const reloaded = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261201,
    });
    const completedHighlightId =
      firstRediscover.subject.kind === "highlight"
        ? firstRediscover.subject.highlightId
        : null;
    expect(
      reloaded.items.some(
        (item) =>
          item.subject.kind === "highlight" &&
          item.subject.highlightId === completedHighlightId,
      ),
    ).toBe(false);

    store.close();
  });

  test("retains acknowledged learning.enrolment.set and bulk_pause changes when delta pull fails", async () => {
    const store = await seedMobileStore();

    const pauseOutcome = toggleMobileLearningEnrolment({
      sessionUserId: USER_ID,
      getStore: () => store,
      subject: { kind: "highlight", highlightId: HL_RECALL_ID },
      status: "paused",
    });
    expect(pauseOutcome.kind).toBe("ok");

    await expect(
      syncMobileSpace({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-mobile",
        nowIso: NOW_ISO,
        fetchFn: async (url, init) => {
          if (url.endsWith("/v1/space/me")) {
            return new Response(JSON.stringify({ id: SPACE_ID }), {
              status: 200,
            });
          }
          if (url.endsWith("/v1/sync/push")) {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as {
              ops: SyncPushOpInput[];
            };
            return new Response(
              JSON.stringify({
                results: parsed.ops.map((op) => ({
                  clientOpId: op.clientOpId,
                  status: "applied",
                  entityId: "70000000-0000-4000-8000-000000000001",
                  serverRecord: {
                    id: "70000000-0000-4000-8000-000000000001",
                    spaceId: SPACE_ID,
                    highlightId: HL_RECALL_ID,
                    noteId: null,
                    status: "paused",
                    enrolledAt: "2026-12-01T08:10:00.000Z",
                    syncSeq: 25,
                    syncXid: 2,
                    updatedAt: NOW_ISO,
                  },
                })),
              }),
              { status: 200 },
            );
          }
          return new Response("Pull unavailable", { status: 503 });
        },
      }),
    ).rejects.toThrow();

    expect(store.listOutbox({ spaceId: SPACE_ID })).toHaveLength(0);

    const afterFailedPull = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261201,
    });
    expect(afterFailedPull.recall).toHaveLength(0);
    expect(
      afterFailedPull.activeEnrolmentKeys.has(`highlight:${HL_RECALL_ID}`),
    ).toBe(false);

    store.enqueueSyncOp(
      {
        clientOpId: "90000000-0000-4000-8000-000000000098",
        kind: "learning.enrolment.bulk_pause",
        projectId: PROJECT_ACTIVE_ID,
        status: "paused",
      },
      { spaceId: SPACE_ID, createdAtIso: NOW_ISO },
    );

    await expect(
      syncMobileSpace({
        store,
        spaceId: SPACE_ID,
        apiBaseUrl: "http://api.local",
        authToken: "jwt-mobile",
        nowIso: NOW_ISO,
        fetchFn: async (url, init) => {
          if (url.endsWith("/v1/space/me")) {
            return new Response(JSON.stringify({ id: SPACE_ID }), {
              status: 200,
            });
          }
          if (url.endsWith("/v1/sync/push")) {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as {
              ops: SyncPushOpInput[];
            };
            return new Response(
              JSON.stringify({
                results: parsed.ops.map((op) => ({
                  clientOpId: op.clientOpId,
                  status: "applied",
                  entityId: PROJECT_ACTIVE_ID,
                  serverRecord: {
                    projectId: PROJECT_ACTIVE_ID,
                    status: "paused",
                    updatedCount: 1,
                    enrolmentIds: ["70000000-0000-4000-8000-000000000002"],
                  },
                })),
              }),
              { status: 200 },
            );
          }
          return new Response("Pull unavailable", { status: 503 });
        },
      }),
    ).rejects.toThrow();

    const afterBulkFailedPull = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261201,
    });
    expect(
      afterBulkFailedPull.activeEnrolmentKeys.has(
        `highlight:${HL_REDISCOVER_ID}`,
      ),
    ).toBe(false);

    store.close();
  });

  test("preserves projected FSRS history when previewing or queuing offline Recall grades ahead of partial ledgers", async () => {
    const store = await seedMobileStore();
    store.applyDelta({
      cursorSeq: 30,
      nextCursor: { xid: 1, seq: 30 },
      hasMore: true,
      documents: [],
      snapshots: [],
      highlights: [],
      notes: [],
      recallCards: [
        {
          id: CARD_ID,
          spaceId: SPACE_ID,
          highlightId: HL_RECALL_ID,
          noteId: null,
          mode: "cloze",
          front: "Active {{c1::retrieval}} strengthens memory traces.",
          back: "retrieval",
          dueAt: "2026-12-01T08:00:00.000Z",
          stability: 15,
          difficulty: 5,
          elapsedDays: 14,
          scheduledDays: 14,
          reps: 4,
          lapses: 0,
          state: 2,
          lastReviewAt: "2026-11-17T08:00:00.000Z",
          muted: false,
          syncSeq: 30,
          createdAt: "2026-10-01T08:00:00.000Z",
          updatedAt: "2026-11-17T08:00:00.000Z",
          deletedAt: null,
        },
      ],
      reviewEvents: [],
    });

    const storedCard = store
      .listRecallCards()
      .find((row) => row.id === CARD_ID);
    expect(storedCard).toBeDefined();
    if (storedCard === undefined) {
      throw new Error("Expected stored recall card");
    }

    const preview = previewMobileRecallGrade({
      store,
      spaceId: SPACE_ID,
      card: storedCard,
      rating: 3,
      reviewedAtIso: NOW_ISO,
    });
    expect(preview.reps).toBe(5);
    expect(preview.state).toBe(2);
    expect(preview.scheduledDays).toBeGreaterThanOrEqual(15);

    const outcome = recordMobileReviewEvent({
      sessionUserId: USER_ID,
      getStore: () => store,
      event: {
        clientEventId: ClientEventIdSchema.parse(
          "90000000-0000-4000-8000-000000000099",
        ),
        mode: "recall",
        cardId: CARD_ID,
        rating: 3,
        reviewedAt: NOW_ISO,
      },
    });
    expect(outcome.kind).toBe("ok");

    const sessionFifteenMinutesLater = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: "2026-12-01T12:15:00.000Z",
      seed: 20261201,
    });
    expect(
      sessionFifteenMinutesLater.recall.map((item) => item.cardId),
    ).toEqual([]);

    store.close();
  });

  test("records a fresh widget exposure for each distinct opening of the same subject while deduplicating echoes of one opening", async () => {
    const store = await seedMobileStore();
    const widgetUrl = `almetia://recall?source=widget&subjectKind=highlight&subjectId=${HL_RECALL_ID}`;

    expect(parseWidgetExposureDeepLink(widgetUrl)).toEqual({
      source: "widget",
      subjectKind: "highlight",
      subjectId: HL_RECALL_ID,
    });
    expect(parseWidgetExposureDeepLink("almetia://notes")).toBeNull();

    let tracker = EMPTY_WIDGET_EXPOSURE_TRACKER_STATE;
    tracker = receiveWidgetExposureRouteParams(
      tracker,
      {
        source: "widget",
        subjectKind: "highlight",
        subjectId: HL_RECALL_ID,
      },
      1_000,
    );
    expect(tracker.pendingOpening?.openingId).toBe(1);

    const firstOutcome = recordMobileWidgetExposure({
      sessionUserId: USER_ID,
      getStore: () => store,
      source: tracker.pendingOpening?.source,
      subjectKind: tracker.pendingOpening?.subjectKind,
      subjectId: tracker.pendingOpening?.subjectId,
      reviewedAtIso: "2026-12-01T12:00:00.000Z",
    });
    expect(firstOutcome.kind).toBe("recorded");
    tracker = consumeWidgetExposureOpening(tracker, 1);
    expect(tracker.pendingOpening).toBeNull();

    const repeatedRender = receiveWidgetExposureRouteParams(
      tracker,
      {
        source: "widget",
        subjectKind: "highlight",
        subjectId: HL_RECALL_ID,
      },
      1_100,
    );
    expect(repeatedRender.pendingOpening).toBeNull();

    tracker = receiveWidgetExposureRouteParams(
      repeatedRender,
      { source: undefined, subjectKind: undefined, subjectId: undefined },
      1_200,
    );
    expect(tracker.paramsConsumed).toBe(false);

    tracker = receiveWidgetExposureUrl(tracker, widgetUrl, 86_400_000);
    expect(tracker.pendingOpening?.openingId).toBe(2);

    const echoedParams = receiveWidgetExposureRouteParams(
      tracker,
      {
        source: "widget",
        subjectKind: "highlight",
        subjectId: HL_RECALL_ID,
      },
      86_400_050,
    );
    expect(echoedParams.pendingOpening?.openingId).toBe(2);

    const secondOutcome = recordMobileWidgetExposure({
      sessionUserId: USER_ID,
      getStore: () => store,
      source: echoedParams.pendingOpening?.source,
      subjectKind: echoedParams.pendingOpening?.subjectKind,
      subjectId: echoedParams.pendingOpening?.subjectId,
      reviewedAtIso: "2026-12-02T12:00:00.000Z",
    });
    expect(secondOutcome.kind).toBe("recorded");
    tracker = consumeWidgetExposureOpening(echoedParams, 2);

    const exposures = store
      .listOutbox({ spaceId: SPACE_ID })
      .filter((item) => item.kind === "review.event.record");
    expect(exposures).toHaveLength(2);
    expect(exposures[0]?.client_op_id).not.toBe(exposures[1]?.client_op_id);

    store.close();
  });

  test("counts synced and queued Recall events toward mobile Rediscover last-seen recency", async () => {
    const store = await seedMobileStore();
    toggleMobileLearningEnrolment({
      sessionUserId: USER_ID,
      getStore: () => store,
      subject: { kind: "highlight", highlightId: HL_REFLECT_ID },
      status: "paused",
    });
    store.applyDelta({
      cursorSeq: 40,
      nextCursor: { xid: 1, seq: 40 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      notes: [],
      recallCards: [
        {
          id: CARD_ID,
          spaceId: SPACE_ID,
          highlightId: HL_RECALL_ID,
          noteId: null,
          mode: "cloze",
          front: "Active {{c1::retrieval}} strengthens memory traces.",
          back: "retrieval",
          dueAt: "2027-01-15T08:00:00.000Z",
          stability: 30,
          difficulty: 5,
          elapsedDays: 14,
          scheduledDays: 45,
          reps: 1,
          lapses: 0,
          state: 2,
          lastReviewAt: "2026-11-30T12:00:00.000Z",
          muted: false,
          syncSeq: 38,
          createdAt: "2026-10-01T08:00:00.000Z",
          updatedAt: "2026-11-30T12:00:00.000Z",
          deletedAt: null,
        },
      ],
      reviewEvents: [
        {
          id: "91000000-0000-4000-8000-000000000101",
          spaceId: SPACE_ID,
          clientEventId: "90000000-0000-4000-8000-000000000101",
          mode: "recall",
          highlightId: HL_RECALL_ID,
          noteId: null,
          cardId: CARD_ID,
          rating: 4,
          surface: null,
          reviewedAt: "2026-11-30T12:00:00.000Z",
          clientReviewedAt: "2026-11-30T12:00:00.000Z",
          receivedAt: "2026-11-30T12:00:00.000Z",
          durationMs: 1200,
          syncSeq: 39,
          syncXid: 1,
          createdAt: "2026-11-30T12:00:00.000Z",
        },
        {
          id: "91000000-0000-4000-8000-000000000102",
          spaceId: SPACE_ID,
          clientEventId: "90000000-0000-4000-8000-000000000102",
          mode: "rediscover",
          highlightId: HL_REDISCOVER_ID,
          noteId: null,
          cardId: null,
          rating: null,
          surface: null,
          reviewedAt: "2026-10-01T12:00:00.000Z",
          clientReviewedAt: "2026-10-01T12:00:00.000Z",
          receivedAt: "2026-10-01T12:00:00.000Z",
          durationMs: 900,
          syncSeq: 40,
          syncXid: 1,
          createdAt: "2026-10-01T12:00:00.000Z",
        },
      ],
    });

    const session = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261201,
    });
    expect(session.recall).toEqual([]);
    expect(session.rediscover[0]?.subject).toEqual({
      kind: "highlight",
      highlightId: HL_REDISCOVER_ID,
    });

    store.close();
  });

  test("excludes synced and queued mode=exposure events from mobile rediscover lastSeen ordering [criterion:B27-ISOLATION-1] [prop:b27-digest-zero-learning-drift]", async () => {
    const store = await seedMobileStore();

    store.applyDelta({
      cursorSeq: 41,
      nextCursor: { xid: 1, seq: 41 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      notes: [],
      recallCards: [
        {
          id: CARD_ID,
          spaceId: SPACE_ID,
          highlightId: HL_RECALL_ID,
          noteId: null,
          mode: "cloze",
          front: "Active {{c1::retrieval}} strengthens memory traces.",
          back: "retrieval",
          dueAt: "2027-01-15T08:00:00.000Z",
          stability: 30,
          difficulty: 5,
          elapsedDays: 14,
          scheduledDays: 45,
          reps: 1,
          lapses: 0,
          state: 2,
          lastReviewAt: "2026-11-30T12:00:00.000Z",
          muted: false,
          syncSeq: 40,
          createdAt: "2026-10-01T08:00:00.000Z",
          updatedAt: "2026-11-30T12:00:00.000Z",
          deletedAt: null,
        },
      ],
      reviewEvents: [
        {
          id: "91000000-0000-4000-8000-000000000201",
          spaceId: SPACE_ID,
          clientEventId: "90000000-0000-4000-8000-000000000201",
          mode: "rediscover",
          highlightId: HL_REFLECT_ID,
          noteId: null,
          cardId: null,
          rating: null,
          surface: null,
          reviewedAt: "2026-11-26T12:00:00.000Z",
          clientReviewedAt: "2026-11-26T12:00:00.000Z",
          receivedAt: "2026-11-26T12:00:00.000Z",
          durationMs: 500,
          syncSeq: 41,
          syncXid: 1,
          createdAt: "2026-11-26T12:00:00.000Z",
        },
      ],
    });

    const baseline = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261201,
      limits: { recall: 5, rediscover: 3, reflect: 2 },
    });
    const baselineOrder = baseline.rediscover.map((item) => item.key);
    expect(baselineOrder[0]).toBe(`rediscover:highlight:${HL_REDISCOVER_ID}`);

    store.applyDelta({
      cursorSeq: 42,
      nextCursor: { xid: 1, seq: 42 },
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      notes: [],
      recallCards: [],
      reviewEvents: [
        {
          id: "91000000-0000-4000-8000-000000000202",
          spaceId: SPACE_ID,
          clientEventId: "90000000-0000-4000-8000-000000000202",
          mode: "exposure",
          highlightId: HL_REDISCOVER_ID,
          noteId: null,
          cardId: null,
          rating: null,
          surface: "digest",
          reviewedAt: NOW_ISO,
          clientReviewedAt: NOW_ISO,
          receivedAt: NOW_ISO,
          durationMs: null,
          syncSeq: 42,
          syncXid: 1,
          createdAt: NOW_ISO,
        },
      ],
    });

    const afterSyncedExposure = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261201,
      limits: { recall: 5, rediscover: 3, reflect: 2 },
    });
    expect(afterSyncedExposure.rediscover.map((item) => item.key)).toEqual(
      baselineOrder,
    );

    const queuedExposure = recordMobileWidgetExposure({
      sessionUserId: USER_ID,
      getStore: () => store,
      source: "widget",
      subjectKind: "highlight",
      subjectId: HL_REDISCOVER_ID,
      reviewedAtIso: NOW_ISO,
    });
    expect(queuedExposure.kind).toBe("recorded");

    const afterQueuedExposure = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261201,
      limits: { recall: 5, rediscover: 3, reflect: 2 },
    });
    expect(afterQueuedExposure.rediscover.map((item) => item.key)).toEqual(
      baselineOrder,
    );

    store.close();
  });

  test("caps Review to TODAY_REVIEW_LIMITS, preserves uncapped totalDueRecall, auto-links Reflect source, and parses /review widget links [control:b13-mobile-review-parity] [criterion:B13-REVIEW-1]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_ID, USER_ID);
    const extraHighlights = Array.from({ length: 12 }, (_, idx) => {
      const hex = (idx + 1).toString(16).padStart(12, "0");
      return {
        id: `10000000-0000-4000-8000-${hex}`,
        spaceId: SPACE_ID,
        documentId: DOC_ID,
        text: `Due highlight ${idx + 1}`,
        note: null,
        color: "amber",
        locationStart: `${idx * 10}`,
        contentHash: `hash-due-${idx}`,
        provenance: "document" as const,
        attributedTo: null,
        attributedWork: null,
        attributedUrl: null,
        attributedLocator: null,
        convertedFromDocumentId: null,
        anchor: null,
        syncSeq: 100 + idx,
        syncXid: 10,
        updatedAt: NOW_ISO,
        deletedAt: null,
      };
    });
    const extraRediscoverHighlights = Array.from({ length: 8 }, (_, idx) => {
      const hex = (idx + 50).toString(16).padStart(12, "0");
      return {
        id: `20000000-0000-4000-8000-${hex}`,
        spaceId: SPACE_ID,
        documentId: DOC_ID,
        text: `Rediscover highlight ${idx + 1}`,
        note: null,
        color: "blue",
        locationStart: `${200 + idx * 10}`,
        contentHash: `hash-rediscover-${idx}`,
        provenance: "document" as const,
        attributedTo: null,
        attributedWork: null,
        attributedUrl: null,
        attributedLocator: null,
        convertedFromDocumentId: null,
        anchor: null,
        syncSeq: 200 + idx,
        syncXid: 10,
        updatedAt: NOW_ISO,
        deletedAt: null,
      };
    });

    store.applyDelta({
      cursorXid: 10,
      cursorSeq: 400,
      hasMore: false,
      documents: [
        {
          id: DOC_ID,
          spaceId: SPACE_ID,
          kind: "web",
          title: "Parity Essay",
          author: "Ada",
          canonicalUrl: "https://example.com/parity",
          readingStatus: "archived",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 1,
          syncSeq: 1,
          syncXid: 10,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: [...extraHighlights, ...extraRediscoverHighlights],
      recallCards: extraHighlights.map((hl, idx) => ({
        id: `30000000-0000-4000-8000-${(idx + 1).toString(16).padStart(12, "0")}`,
        spaceId: SPACE_ID,
        highlightId: hl.id,
        noteId: null,
        mode: "qa",
        front: `Question ${idx + 1}?`,
        back: `Answer ${idx + 1}`,
        dueAt: "2026-12-01T00:00:00.000Z",
        stability: 1,
        difficulty: 5,
        elapsedDays: 1,
        scheduledDays: 1,
        reps: 1,
        lapses: 0,
        state: 2,
        lastReviewAt: "2026-11-30T00:00:00.000Z",
        muted: false,
        syncSeq: 300 + idx,
        syncXid: 10,
        createdAt: "2026-11-29T00:00:00.000Z",
        updatedAt: NOW_ISO,
        deletedAt: null,
      })),
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [
        ...extraHighlights,
        ...extraRediscoverHighlights,
      ].map((hl, idx) => ({
        id: `40000000-0000-4000-8000-${(idx + 1).toString(16).padStart(12, "0")}`,
        spaceId: SPACE_ID,
        highlightId: hl.id,
        noteId: null,
        status: "active",
        enrolledAt: "2026-11-29T00:00:00.000Z",
        syncSeq: 350 + idx,
        syncXid: 10,
        updatedAt: NOW_ISO,
        deletedAt: null,
      })),
      reviewEvents: [],
    });

    const session = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261209,
    });
    expect(session.authorized).toBe(true);
    expect(session.recall.length).toBe(10);
    expect(session.totalDueRecall).toBe(12);
    expect(session.rediscover.length).toBe(5);
    expect(session.reflect.length).toBe(3);

    const sourceHighlightId = extraRediscoverHighlights[0]?.id ?? "";
    const linked = ensureMobileReflectSourceCitation("My reflection.", {
      kind: "highlight",
      highlightId: sourceHighlightId,
    });
    expect(linked).toContain(
      `almetia://highlight/${sourceHighlightId}?rel=supports`,
    );
    expect(
      ensureMobileReflectSourceCitation(linked, {
        kind: "highlight",
        highlightId: sourceHighlightId,
      }),
    ).toBe(linked);

    const saved = saveMobileReflectNote({
      sessionUserId: USER_ID,
      getStore: () => store,
      subject: { kind: "highlight", highlightId: sourceHighlightId },
      title: "Parity Reflect",
      bodyMarkdown: "Fresh synthesis without manual link.",
      reviewedAtIso: NOW_ISO,
    });
    expect(saved.kind).toBe("ok");
    if (saved.kind === "ok") {
      expect(saved.draft.bodyMarkdown).toContain(
        `almetia://highlight/${sourceHighlightId}?rel=supports`,
      );
    }

    expect(
      parseWidgetExposureDeepLink(
        `almetia://review?source=widget&subjectKind=highlight&subjectId=${sourceHighlightId}`,
      ),
    ).toEqual({
      source: "widget",
      subjectKind: "highlight",
      subjectId: sourceHighlightId,
    });
    expect(
      parseWidgetExposureDeepLink(
        `almetia://recall?source=widget&subjectKind=highlight&subjectId=${sourceHighlightId}`,
      ),
    ).toEqual({
      source: "widget",
      subjectKind: "highlight",
      subjectId: sourceHighlightId,
    });

    store.close();
  });

  test("applies queued offline Project membership additions and removals to Project-scoped Review sessions [criterion:B13-REVIEW-1]", async () => {
    const store = await seedMobileStore();

    const emptyBefore = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      projectId: PROJECT_ACTIVE_ID,
      nowIso: NOW_ISO,
      seed: 20261209,
    });
    expect(emptyBefore.authorized).toBe(true);
    expect(emptyBefore.items).toHaveLength(0);

    expect(
      queueMobileProjectItemsChange({
        sessionUserId: USER_ID,
        getStore: () => store,
        projectId: PROJECT_ACTIVE_ID,
        action: "add",
        items: [{ kind: "document", documentId: DOC_ID }],
        nowIso: NOW_ISO,
      }).kind,
    ).toBe("ok");

    const afterAdd = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      projectId: PROJECT_ACTIVE_ID,
      nowIso: NOW_ISO,
      seed: 20261209,
    });
    expect(afterAdd.recall.map((item) => item.cardId)).toContain(CARD_ID);
    expect(afterAdd.items.length).toBeGreaterThan(0);

    expect(
      queueMobileProjectItemsChange({
        sessionUserId: USER_ID,
        getStore: () => store,
        projectId: PROJECT_ACTIVE_ID,
        action: "remove",
        items: [{ kind: "document", documentId: DOC_ID }],
        nowIso: NOW_ISO,
      }).kind,
    ).toBe("ok");

    const afterRemove = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      projectId: PROJECT_ACTIVE_ID,
      nowIso: NOW_ISO,
      seed: 20261209,
    });
    expect(afterRemove.items).toHaveLength(0);

    store.close();
  });

  test("matches server flat TODAY_REVIEW_LIMITS with 3 eligible non-recall Highlights and ignores muted Recall Cards [criterion:B13-REVIEW-1]", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceOwner(SPACE_ID, USER_ID);
    const hlIds = [
      "40000000-0000-4000-8000-000000000201",
      "40000000-0000-4000-8000-000000000202",
      "40000000-0000-4000-8000-000000000203",
    ] as const;
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 20,
      hasMore: false,
      documents: [
        {
          id: DOC_ID,
          spaceId: SPACE_ID,
          kind: "web",
          title: "Parity Doc",
          author: "Author",
          canonicalUrl: "https://example.com/parity",
          readingStatus: "later",
          brainStatus: "reference",
          fetchStatus: "ready",
          readingProgress: 0.5,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
      snapshots: [],
      highlights: hlIds.map((id, idx) => ({
        id,
        spaceId: SPACE_ID,
        documentId: DOC_ID,
        text: `Eligible quote ${idx + 1}`,
        note: null,
        color: "amber",
        locationStart: String(idx),
        contentHash: `hash-parity-${idx + 1}`,
        provenance: "unverified",
        attributedTo: null,
        attributedWork: null,
        attributedUrl: null,
        attributedLocator: null,
        convertedFromDocumentId: null,
        anchor: null,
        syncSeq: 2 + idx,
        syncXid: 1,
        updatedAt: NOW_ISO,
        deletedAt: null,
      })),
      recallCards: [
        {
          id: "50000000-0000-4000-8000-000000000299",
          spaceId: SPACE_ID,
          highlightId: hlIds[0],
          noteId: null,
          mode: "cloze",
          front: "Muted {{c1::card}}",
          back: null,
          dueAt: "2026-11-30T00:00:00.000Z",
          reps: 1,
          muted: true,
          syncSeq: 10,
          syncXid: 1,
          createdAt: "2026-11-29T00:00:00.000Z",
          updatedAt: NOW_ISO,
          deletedAt: null,
        },
      ],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: hlIds.map((hlId, idx) => ({
        id: `70000000-0000-4000-8000-00000000020${idx + 1}`,
        spaceId: SPACE_ID,
        highlightId: hlId,
        noteId: null,
        status: "active",
        enrolledAt: "2026-11-29T00:00:00.000Z",
        syncSeq: 11 + idx,
        syncXid: 1,
        updatedAt: NOW_ISO,
        deletedAt: null,
      })),
      reviewEvents: [],
    });

    const session = readVerifiedMobileReviewSession({
      sessionUserId: USER_ID,
      getStore: () => store,
      nowIso: NOW_ISO,
      seed: 20261209,
    });
    expect(session.authorized).toBe(true);
    expect(session.recall).toHaveLength(0);
    expect(session.totalDueRecall).toBe(0);
    expect(session.rediscover).toHaveLength(3);
    expect(session.reflect).toHaveLength(0);

    store.close();
  });
});
