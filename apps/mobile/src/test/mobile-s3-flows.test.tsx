import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  createLocalSpaceStore,
  flushOutbox,
  openAutoSqlite,
  type SyncFetch,
} from "@almetia/sqlite-sync";
import {
  HighlightDeleteSyncOpSchema,
  HighlightUpdateSyncOpSchema,
  projectMarkdownToReaderText,
  type Result,
  SyncPushInputSchema,
} from "@almetia/schemas";
import {
  createHighlightShareGuard,
  type HighlightShareRuntime,
} from "../lib/highlight-share";
import {
  applyHighlightAction,
  type HighlightActionApplyError,
  type HighlightActionEnv,
  type HighlightActionIntent,
  type HighlightActionPlan,
  type HighlightActionResolveError,
  highlightFlow,
  type MobileHighlightSession,
  resolveHighlightAction,
} from "../lib/mobile-highlight-actions";
import { filterVisibleMobileTodayQuote } from "../lib/mobile-quote";
import { readVerifiedMobileReviewSession } from "../lib/mobile-review";
import {
  markMobileSpaceVerified,
  readVerifiedDocumentReaderView,
  resetMobileSpaceVerificationState,
} from "../lib/mobile-space-view";
import { queueAnchoredHighlight } from "../lib/mobile-sync";
import {
  createDocumentBoundProgressController,
  resolveQuietChromeVisible,
} from "../lib/reader-anchors";
import {
  getMobileSyncEpoch,
  resetMobileSessionUser,
  syncMobileSessionUser,
} from "../lib/sync-lifecycle";

const USER_ID = "user-s3-flows";
const SPACE_ID = "11111111-1111-4111-8111-111111111180";
const DOC_ID = "22222222-2222-4222-8222-222222222281";
const SNAP_ID = "33333333-3333-4333-8333-333333333381";
const SERVER_HL_ID = "44444444-4444-4444-8444-444444444481";
const CARD_ID = "55555555-5555-4555-8555-555555555581";
const PROJECT_ID = "66666666-6666-4666-8666-666666666681";
const NOW_ISO = "2026-12-18T14:00:00.000Z";

type HighlightFlowError =
  HighlightActionResolveError | HighlightActionApplyError;
type KleisliArrow<A, B> = (input: A) => Promise<Result<B, HighlightFlowError>>;

function kleisliIdentity<A>(value: A): Promise<Result<A, HighlightFlowError>> {
  return Promise.resolve({ ok: true, value });
}

function kleisliCompose<A, B, C>(
  first: KleisliArrow<A, B>,
  second: KleisliArrow<B, C>,
): KleisliArrow<A, C> {
  return async (input: A): Promise<Result<C, HighlightFlowError>> => {
    const firstResult = await first(input);
    if (!firstResult.ok) {
      return firstResult;
    }
    return second(firstResult.value);
  };
}

async function createSeededS3Store() {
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
  });

  const markdown = [
    "# Calm Reading Patterns",
    "",
    "Offline captures, quiet prose, and dependable highlights keep readers in flow.",
    "",
    "## Long-Term Recall",
    "",
    "Explicit learning enrolment schedules cards without altering FSRS history.",
  ].join("\n");

  store.applyDelta({
    cursorXid: 10,
    cursorSeq: 10,
    hasMore: false,
    documents: [
      {
        id: DOC_ID,
        spaceId: SPACE_ID,
        kind: "article",
        title: "Calm Reading Patterns",
        author: "A. Author",
        canonicalUrl: "https://example.com/calm-reading",
        readingStatus: "archived",
        brainStatus: "none",
        fetchStatus: "ready",
        readingProgress: 0.15,
        readingProgressUnit: "utf16",
        syncSeq: 1,
        syncXid: 1,
        updatedAt: NOW_ISO,
        deletedAt: null,
      },
    ],
    snapshots: [
      {
        id: SNAP_ID,
        spaceId: SPACE_ID,
        documentId: DOC_ID,
        markdownContent: markdown,
        extractedWith: "defuddle",
        contentHash: "hash-s3-ux1-snap",
        capturedAt: NOW_ISO,
        syncSeq: 2,
        syncXid: 2,
        deletedAt: null,
      },
    ],
    highlights: [],
    projects: [
      {
        id: PROJECT_ID,
        spaceId: SPACE_ID,
        name: "Reading Craft",
        descriptionMarkdown: "",
        status: "active",
        learningPaused: false,
        syncSeq: 3,
        syncXid: 3,
        updatedAt: NOW_ISO,
        deletedAt: null,
      },
    ],
    projectItems: [],
    notes: [],
    recallCards: [],
    reviewEvents: [],
  });

  return { store, markdown };
}

afterEach(() => {
  resetMobileSpaceVerificationState();
  resetMobileSessionUser();
});

describe("S3 UX-1 full journey, Kleisli laws, and formal property controls", () => {
  test("[criterion:OPS-1] [criterion:OPS-8] [criterion:OPS-9] [criterion:ACT-1] [criterion:ACT-2] [criterion:ACT-3] [criterion:UX-2] [control:reading-s3-ux1-journey] [prop:reading-s3-outbox-deps] [prop:reading-s3-enrolment-tombstones] completes Capture, Read now, quiet Reader, Highlight edit, card share fallback, offline resume, Search, Review enrolment, and delete/Undo with 0 duplicates and 0 FSRS drift", async () => {
    const { store, markdown } = await createSeededS3Store();
    try {
      setSystemTime(new Date(NOW_ISO));
      const projection = projectMarkdownToReaderText(markdown);

      expect(
        resolveQuietChromeVisible({
          userChromeVisible: false,
          hasOpenDrawer: false,
          hasSelection: false,
          hasProjection: true,
        }),
      ).toBe(false);

      const progressWrites: number[] = [];
      const progress = createDocumentBoundProgressController({
        delayMs: 10,
        onCommit: (payload) => {
          progressWrites.push(payload.progress);
          payload.resolve();
        },
      });
      progress.openDocument(DOC_ID, 0.15, true);
      progress.handleUserScroll(0.55, "forward");
      progress.flushPending();
      expect(progressWrites).toEqual([0.55]);

      const exact =
        "Offline captures, quiet prose, and dependable highlights keep readers in flow.";
      const startOffset = projection.plainText.indexOf(exact);
      const endOffset = startOffset + exact.length;

      const created = queueAnchoredHighlight(store, {
        documentId: DOC_ID,
        selection: {
          snapshotId: SNAP_ID,
          plainText: projection.plainText,
          startOffset,
          endOffset,
          exact,
        },
        color: "amber",
        sessionUserId: USER_ID,
        authorizeSpace: () => SPACE_ID,
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const draftHighlights = readVerifiedDocumentReaderView({
        documentId: DOC_ID,
        sessionUserId: USER_ID,
        getStore: () => store,
      }).highlights;
      expect(draftHighlights).toHaveLength(1);
      const draftId = draftHighlights[0]?.id ?? "";
      expect(draftId.length).toBeGreaterThan(0);

      const shareEvents: string[] = [];
      const tempFilesCleaned: string[] = [];
      const shareRuntime: HighlightShareRuntime = {
        copyText: async (text) => {
          shareEvents.push(`copy:${text.slice(0, 12)}`);
          return true;
        },
        shareText: async (input) => {
          shareEvents.push(`text:${input.message.slice(0, 12)}`);
          return { action: "sharedAction" };
        },
        captureCard: async () => {
          throw new Error("view-shot unavailable in headless fallback");
        },
        isFileSharingAvailable: async () => true,
        shareFile: async () => {},
        deleteTempFile: async (uri) => {
          tempFilesCleaned.push(uri);
        },
      };
      const shareGuard = createHighlightShareGuard();

      const env: HighlightActionEnv = {
        sessionUserId: USER_ID,
        getStore: () => store,
        shareRuntime,
        shareGuard,
        cardViewRef: 101,
        nowIso: () => "2026-12-18T14:01:00.000Z",
      };

      const editRes = await highlightFlow(env, {
        kind: "update",
        highlightId: draftId,
        patch: { color: "sage", note: "Revised thesis note" },
      });
      expect(editRes.ok).toBe(true);

      const assignRes = await highlightFlow(
        { ...env, nowIso: () => "2026-12-18T14:01:05.000Z" },
        {
          kind: "assign_project",
          highlightId: draftId,
          projectId: PROJECT_ID,
          mode: "add",
        },
      );
      expect(assignRes.ok).toBe(true);

      const share1 = await highlightFlow(env, {
        kind: "share_card",
        highlightId: draftId,
        requestId: "ux1-card-req-1",
      });
      expect(share1.ok).toBe(true);
      if (share1.ok && share1.value.event.kind === "shared") {
        expect(share1.value.event.outcome.kind).toBe("shared_text");
        if (share1.value.event.outcome.kind === "shared_text") {
          expect(share1.value.event.outcome.fallbackFromCard).toBe(true);
        }
      }
      const shareRepeat = await highlightFlow(env, {
        kind: "share_card",
        highlightId: draftId,
        requestId: "ux1-card-req-1",
      });
      expect(shareRepeat.ok).toBe(true);
      if (shareRepeat.ok && shareRepeat.value.event.kind === "shared") {
        expect(
          shareRepeat.value.event.outcome.kind === "shared_text" &&
            shareRepeat.value.event.outcome.replayed === true,
        ).toBe(true);
      }
      expect(shareEvents.filter((e) => e.startsWith("text:")).length).toBe(1);
      expect(tempFilesCleaned).toEqual([]);

      const pushedOps: ReturnType<typeof SyncPushInputSchema.parse>["ops"] = [];
      const syncFetch: SyncFetch = async (url, init) => {
        if (url.endsWith("/v1/sync/push")) {
          const parsed = SyncPushInputSchema.parse(
            JSON.parse(String(init?.body ?? "{}")),
          );
          const results = parsed.ops.map((op) => {
            pushedOps.push(op);
            if (op.kind === "highlight.create") {
              return {
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "applied",
                replayed: false,
                entityId: SERVER_HL_ID,
                deduplicated: false,
                serverRecord: {
                  id: SERVER_HL_ID,
                  documentId: DOC_ID,
                  text: op.text,
                  note: null,
                  color: op.color ?? "amber",
                  syncSeq: 20,
                  syncXid: 20,
                  updatedAt: "2026-12-18T14:02:00.000Z",
                },
              };
            }
            if (op.kind === "highlight.update") {
              return {
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "applied",
                replayed: false,
                entityId: SERVER_HL_ID,
                serverRecord: {
                  id: SERVER_HL_ID,
                  documentId: DOC_ID,
                  text: exact,
                  note: op.note ?? null,
                  color: op.color ?? "amber",
                  syncSeq: 21,
                  syncXid: 21,
                  updatedAt: "2026-12-18T14:02:05.000Z",
                },
              };
            }
            return {
              clientOpId: op.clientOpId,
              kind: op.kind,
              status: "applied",
              replayed: false,
              entityId: PROJECT_ID,
            };
          });
          return new Response(JSON.stringify({ results }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            cursorXid: 21,
            cursorSeq: 21,
            hasMore: false,
            documents: [],
            snapshots: [],
            highlights: [],
            projects: [],
            projectItems: [],
            notes: [],
            recallCards: [],
            reviewEvents: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };

      const pushSummary = await flushOutbox({
        store,
        apiBaseUrl: "https://api.almetia.test",
        authToken: "token-ux1",
        spaceId: SPACE_ID,
        fetchFn: syncFetch,
        nowIso: "2026-12-18T14:02:00.000Z",
      });
      expect(pushSummary.failedCount).toBe(0);
      expect(pushedOps.map((op) => op.kind)).toEqual([
        "highlight.create",
        "highlight.update",
        "project.items.add",
      ]);
      const pushedUpdate = pushedOps[1];
      expect(pushedUpdate?.kind).toBe("highlight.update");
      if (pushedUpdate?.kind === "highlight.update") {
        expect(pushedUpdate.id).toBe(SERVER_HL_ID);
        expect(pushedUpdate.baseSyncSeq).toBe(20);
      }
      expect(store.listHighlights(DOC_ID)).toHaveLength(1);

      const searchHits = store.searchLocalLibrary({
        spaceId: SPACE_ID,
        query: "Revised thesis note",
        limit: 10,
      });
      expect(
        searchHits.some(
          (hit) => hit.kind === "highlight" && hit.id === SERVER_HL_ID,
        ),
      ).toBe(true);

      store.applyDelta({
        cursorXid: 22,
        cursorSeq: 22,
        hasMore: false,
        documents: [],
        snapshots: [],
        highlights: [],
        notes: [],
        recallCards: [
          {
            id: CARD_ID,
            spaceId: SPACE_ID,
            highlightId: SERVER_HL_ID,
            noteId: null,
            mode: "cloze",
            front: "What keeps readers in flow?",
            back: "Dependable highlights",
            dueAt: "2026-12-16T08:00:00.000Z",
            stability: 6.25,
            difficulty: 4.1,
            elapsedDays: 3,
            scheduledDays: 7,
            reps: 2,
            lapses: 0,
            state: 2,
            lastReviewAt: "2026-12-15T08:00:00.000Z",
            muted: false,
            syncSeq: 22,
            syncXid: 22,
            createdAt: "2026-12-01T08:00:00.000Z",
            updatedAt: "2026-12-18T14:02:10.000Z",
            deletedAt: null,
          },
        ],
      });

      const beforeCard = store.listRecallCards().find((c) => c.id === CARD_ID);
      const enrolRes = await highlightFlow(
        { ...env, nowIso: () => "2026-12-18T14:03:00.000Z" },
        {
          kind: "set_enrolment",
          highlightId: SERVER_HL_ID,
          status: "paused",
        },
      );
      expect(enrolRes.ok).toBe(true);
      const pausedReview = readVerifiedMobileReviewSession({
        sessionUserId: USER_ID,
        getStore: () => store,
      });
      expect(pausedReview.recall).toHaveLength(0);

      const reEnrolRes = await highlightFlow(
        { ...env, nowIso: () => "2026-12-18T14:03:05.000Z" },
        {
          kind: "set_enrolment",
          highlightId: SERVER_HL_ID,
          status: "active",
        },
      );
      expect(reEnrolRes.ok).toBe(true);
      const activeReview = readVerifiedMobileReviewSession({
        sessionUserId: USER_ID,
        getStore: () => store,
      });
      expect(activeReview.recall).toHaveLength(1);
      const afterCard = store.listRecallCards().find((c) => c.id === CARD_ID);
      expect(afterCard?.stability).toBe(beforeCard?.stability);
      expect(afterCard?.difficulty).toBe(beforeCard?.difficulty);
      expect(afterCard?.reps).toBe(beforeCard?.reps);
      expect(afterCard?.lapses).toBe(beforeCard?.lapses);
      expect(afterCard?.state).toBe(beforeCard?.state);

      const deletedRes = await highlightFlow(
        { ...env, nowIso: () => "2026-12-18T14:04:00.000Z" },
        { kind: "delete", highlightId: SERVER_HL_ID },
      );
      expect(deletedRes.ok).toBe(true);
      if (!deletedRes.ok || deletedRes.value.event.kind !== "deleted") return;

      const readerAfterDelete = readVerifiedDocumentReaderView({
        documentId: DOC_ID,
        sessionUserId: USER_ID,
        getStore: () => store,
      });
      expect(readerAfterDelete.highlights).toHaveLength(0);
      expect(
        store.searchLocalLibrary({
          spaceId: SPACE_ID,
          query: "Revised thesis note",
          limit: 10,
        }),
      ).toHaveLength(0);
      expect(
        readVerifiedMobileReviewSession({
          sessionUserId: USER_ID,
          getStore: () => store,
        }).recall,
      ).toHaveLength(0);

      expect(
        filterVisibleMobileTodayQuote(
          {
            kind: "highlight",
            subject: { kind: "highlight", highlightId: SERVER_HL_ID },
            text: exact,
            note: "Revised thesis note",
            documentId: DOC_ID,
            sourceTitle: "Calm Reading Patterns",
            author: "A. Author",
            attributedTo: null,
            attributedWork: null,
            provenance: null,
            pinnedDate: "2026-12-18",
            pinnedAt: "2026-12-18T08:00:00.000Z",
            expiresAt: "2026-12-19T00:00:00.000Z",
          },
          store,
          SPACE_ID,
        ),
      ).toBeNull();

      const undoRes = await highlightFlow(env, {
        kind: "undo_delete",
        outboxOpId: deletedRes.value.event.clientOpId,
        highlightId: SERVER_HL_ID,
      });
      expect(undoRes.ok).toBe(true);
      expect(store.listHighlights(DOC_ID)).toHaveLength(1);
    } finally {
      setSystemTime();
      store.close();
    }
  });

  test("[criterion:OPS-2] [criterion:OPS-8] [criterion:ACT-1] [criterion:ACT-2] [criterion:ACT-3] [control:reading-s3-flow-laws] [prop:reading-s3-sync-ops] witnesses Kleisli and monad laws, ordered effects, first error preservation, and schema rejection of invalid highlight ops", async () => {
    const emptyPatch = HighlightUpdateSyncOpSchema.safeParse({
      clientOpId: "11111111-1111-4111-8111-111111111111",
      kind: "highlight.update",
      id: SERVER_HL_ID,
      baseSyncSeq: 1,
    });
    expect(emptyPatch.success).toBe(false);

    const validDelete = HighlightDeleteSyncOpSchema.safeParse({
      clientOpId: "22222222-2222-4222-8222-222222222222",
      kind: "highlight.delete",
      id: SERVER_HL_ID,
    });
    expect(validDelete.success).toBe(true);

    const makeHarness = async () => {
      const { store } = await createSeededS3Store();
      store.applyDelta({
        cursorXid: 11,
        cursorSeq: 11,
        hasMore: false,
        documents: [],
        snapshots: [],
        recallCards: [],
        notes: [],
        highlights: [
          {
            id: SERVER_HL_ID,
            spaceId: SPACE_ID,
            documentId: DOC_ID,
            text: "Laws verify composition across effect boundaries.",
            note: "Original note",
            color: "amber",
            locationStart: "offset:0",
            contentHash: "hash-law-hl",
            anchor: null,
            syncSeq: 11,
            syncXid: 11,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
      });
      const effects: string[] = [];
      const env: HighlightActionEnv = {
        sessionUserId: USER_ID,
        getStore: () => store,
        shareRuntime: {
          copyText: async (text) => {
            effects.push(`copy:${text.length}`);
            return true;
          },
          shareText: async (input) => {
            effects.push(`share:${input.message.length}`);
            return { action: "sharedAction" };
          },
          captureCard: async () => "file:///tmp/law-card.png",
          isFileSharingAvailable: async () => true,
          shareFile: async (uri) => {
            effects.push(`file:${uri}`);
          },
          deleteTempFile: async (uri) => {
            effects.push(`delete:${uri}`);
          },
        },
        nowIso: () => NOW_ISO,
      };
      return { store, env, effects };
    };

    const resolveArrow =
      (
        env: HighlightActionEnv,
      ): KleisliArrow<HighlightActionIntent, HighlightActionPlan> =>
      async (intent) =>
        resolveHighlightAction(env, intent);

    const applyArrow =
      (
        env: HighlightActionEnv,
      ): KleisliArrow<HighlightActionPlan, MobileHighlightSession> =>
      async (plan) =>
        applyHighlightAction(env, plan);

    const flowArrow =
      (
        env: HighlightActionEnv,
      ): KleisliArrow<HighlightActionIntent, MobileHighlightSession> =>
      async (intent) => {
        const plan = resolveHighlightAction(env, intent);
        if (!plan.ok) {
          return plan;
        }
        return applyHighlightAction(env, plan.value);
      };

    const summaryArrow: KleisliArrow<MobileHighlightSession, string> = async (
      session,
    ) => ({
      ok: true,
      value: JSON.stringify(session),
    });

    const intents: readonly HighlightActionIntent[] = [
      { kind: "copy_attributed", highlightId: SERVER_HL_ID },
      {
        kind: "update",
        highlightId: SERVER_HL_ID,
        patch: { color: "sky", note: "Updated note" },
        clientOpId: "77777777-7777-4777-8777-777777777771",
      },
      {
        kind: "update",
        highlightId: SERVER_HL_ID,
        patch: {},
        clientOpId: "77777777-7777-4777-8777-777777777772",
      },
      {
        kind: "delete",
        highlightId: "99999999-9999-4999-8999-999999999999",
        clientOpId: "77777777-7777-4777-8777-777777777773",
      },
    ];

    for (const intent of intents) {
      const h1 = await makeHarness();
      const h2 = await makeHarness();
      const h3 = await makeHarness();
      const h4 = await makeHarness();
      const h5 = await makeHarness();
      const h6 = await makeHarness();

      try {
        const direct = await resolveArrow(h1.env)(intent);
        const leftId = await kleisliCompose(
          kleisliIdentity<HighlightActionIntent>,
          resolveArrow(h2.env),
        )(intent);
        const rightId = await kleisliCompose(
          resolveArrow(h3.env),
          kleisliIdentity,
        )(intent);
        expect(leftId).toEqual(direct);
        expect(rightId).toEqual(direct);
        expect(h2.effects).toEqual(h1.effects);
        expect(h3.effects).toEqual(h1.effects);

        const assocLeft = await kleisliCompose(
          kleisliCompose(resolveArrow(h4.env), applyArrow(h4.env)),
          summaryArrow,
        )(intent);
        const assocRight = await kleisliCompose(
          resolveArrow(h5.env),
          kleisliCompose(applyArrow(h5.env), summaryArrow),
        )(intent);
        expect(assocLeft).toEqual(assocRight);
        expect(h4.effects).toEqual(h5.effects);

        const directFlow = await highlightFlow(h6.env, intent);
        const manualFlow = await flowArrow(h6.env)(intent);
        if (!directFlow.ok && !manualFlow.ok) {
          expect(directFlow.error.kind).toBe(manualFlow.error.kind);
        } else {
          expect(directFlow.ok).toBe(manualFlow.ok);
        }
      } finally {
        h1.store.close();
        h2.store.close();
        h3.store.close();
        h4.store.close();
        h5.store.close();
        h6.store.close();
      }
    }

    const unauth = await makeHarness();
    try {
      const result = await highlightFlow(
        { ...unauth.env, sessionUserId: null },
        { kind: "copy_attributed", highlightId: SERVER_HL_ID },
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("unauthorized");
      }
      expect(unauth.effects).toEqual([]);
    } finally {
      unauth.store.close();
    }
  });
});
