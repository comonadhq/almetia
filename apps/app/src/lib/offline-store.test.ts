import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  ClientEventIdSchema,
  type ReviewEventInput,
  SYNC_PUSH_MAX_BATCH_SIZE,
  type SyncPushOpInput,
} from "@almetia/schemas";
import type { DailyReviewPlan } from "./api";
import { signOutAccount } from "./auth/sign-in";
import {
  cacheDailyReviewPlan,
  clearOfflineStore,
  createOfflineStore,
  enqueueOfflineReviewEvent,
  ensureOfflineSpace,
  flushAllOfflineQueues,
  flushOfflineReviewQueue,
  getOfflineStoreGeneration,
  isOfflineOwnerAuthorized,
  listOfflineNoteDrafts,
  listOfflineReviewEvents,
  OfflineStoreStaleGenerationError,
  pruneCachedDailyReviewPlans,
  readCachedDailyReviewPlan,
  readOfflineStoreSpaceId,
  resetDefaultOfflineStoreForTests,
  saveOfflineNoteDraft,
  subscribeOfflineStoreClear,
} from "./offline-store";

const SPACE_A = "11111111-1111-4111-8111-111111111111";
const SPACE_B = "22222222-2222-4222-8222-222222222222";
const OWNER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const HIGHLIGHT_ID = "33333333-3333-4333-8333-333333333333";
const CARD_ID = "44444444-4444-4444-8444-444444444444";
const PROJECT_ID = "55555555-5555-4555-8555-555555555555";

function makeSamplePlan(projectId: string | null = null): DailyReviewPlan {
  return {
    projectId,
    projectPaused: false,
    seed: 20261201,
    totalDueRecall: 1,
    recall: [
      {
        cardId: CARD_ID,
        subject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
        mode: "cloze",
        front: "Testing {{c1::retrieval}} strengthens memory.",
        back: "Active recall beats passive rereading.",
        dueAt: "2026-12-01T10:00:00.000Z",
        stability: 1.5,
        difficulty: 5.0,
        elapsedDays: 0,
        scheduledDays: 1,
        reps: 0,
        lapses: 0,
        state: 0,
        lastReviewAt: null,
        documentId: null,
        documentTitle: "Make It Stick",
        documentAuthor: "Brown et al.",
        noteTitle: null,
      },
    ],
    rediscover: [
      {
        subject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
        text: "Effortful retrieval yields durable learning.",
        note: "Key thesis.",
        title: "Make It Stick",
        author: "Brown et al.",
        documentId: null,
        isFavorite: true,
        lastSeenAt: null,
        createdAt: "2026-11-29T10:00:00.000Z",
      },
    ],
    reflect: [
      {
        subject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
        text: "How does spacing interact with interleaving?",
        note: null,
        title: "Make It Stick",
        author: "Brown et al.",
        documentId: null,
        lastReflectedAt: null,
        createdAt: "2026-11-28T10:00:00.000Z",
      },
    ],
  };
}

function makeUuid(seq: number): ReturnType<typeof ClientEventIdSchema.parse> {
  const hex = seq.toString(16).padStart(12, "0");
  return ClientEventIdSchema.parse(`66666666-6666-4666-8666-${hex}`);
}

describe("Web offline review store [control:b14-offline-store]", () => {
  beforeEach(async () => {
    resetDefaultOfflineStoreForTests(createOfflineStore({ indexedDB: null }));
    await clearOfflineStore();
  });

  afterEach(async () => {
    await clearOfflineStore();
    resetDefaultOfflineStoreForTests(null);
  });

  test("persists daily review cache and queued Review Events with stable clientEventId deduplication and flushes through sync.push", async () => {
    await ensureOfflineSpace(SPACE_A, OWNER_A);
    const plan = makeSamplePlan(PROJECT_ID);
    await cacheDailyReviewPlan({
      spaceId: SPACE_A,
      projectId: PROJECT_ID,
      plan,
      cachedAt: "2026-12-01T12:00:00.000Z",
    });

    const cached = await readCachedDailyReviewPlan({
      spaceId: SPACE_A,
      projectId: PROJECT_ID,
    });
    expect(cached?.plan.recall[0]?.cardId).toBe(CARD_ID);
    expect(cached?.plan.rediscover).toHaveLength(1);
    expect(cached?.plan.reflect).toHaveLength(1);

    const recallId = makeUuid(1);
    const rediscoverId = makeUuid(2);
    const recallEvent: ReviewEventInput = {
      mode: "recall",
      clientEventId: recallId,
      cardId: CARD_ID,
      rating: 3,
      reviewedAt: "2026-12-01T12:01:00.000Z",
      durationMs: 2400,
    };
    const rediscoverEvent: ReviewEventInput = {
      mode: "rediscover",
      clientEventId: rediscoverId,
      subject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
      reviewedAt: "2026-12-01T12:02:00.000Z",
    };

    await enqueueOfflineReviewEvent({ spaceId: SPACE_A, event: recallEvent });
    await enqueueOfflineReviewEvent({ spaceId: SPACE_A, event: recallEvent });
    await enqueueOfflineReviewEvent({
      spaceId: SPACE_A,
      event: rediscoverEvent,
    });

    const queued = await listOfflineReviewEvents(SPACE_A);
    expect(queued).toHaveLength(2);
    expect(queued.map((e) => e.clientEventId)).toEqual([
      recallId,
      rediscoverId,
    ]);

    const pushedOps: SyncPushOpInput[] = [];
    const flushResult = await flushOfflineReviewQueue({
      spaceId: SPACE_A,
      pushSyncOps: async (ops) => {
        pushedOps.push(...ops);
        return {
          results: ops.map((op) => ({
            clientOpId: op.clientOpId,
            status: "applied" as const,
          })),
        };
      },
    });
    expect(flushResult.flushedCount).toBe(2);
    expect(flushResult.conflictCount).toBe(0);
    expect(flushResult.errorCount).toBe(0);
    expect(flushResult.appliedEventIds).toEqual([recallId, rediscoverId]);
    expect(pushedOps.map((op) => op.kind)).toEqual([
      "review.event.record",
      "review.event.record",
    ]);
    expect(await listOfflineReviewEvents(SPACE_A)).toEqual([]);

    const cachedAfterFlush = await readCachedDailyReviewPlan({
      spaceId: SPACE_A,
      projectId: PROJECT_ID,
    });
    expect(cachedAfterFlush?.plan.totalDueRecall).toBe(0);
    expect(cachedAfterFlush?.plan.recall).toEqual([]);
    expect(cachedAfterFlush?.plan.rediscover).toEqual([]);
    expect(cachedAfterFlush?.plan.reflect).toHaveLength(1);

    await pruneCachedDailyReviewPlans({
      spaceId: SPACE_A,
      events: [
        {
          mode: "reflect",
          clientEventId: makeUuid(3),
          subject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
          reviewedAt: "2026-12-01T12:03:00.000Z",
        },
      ],
    });
    const cachedAfterReflect = await readCachedDailyReviewPlan({
      spaceId: SPACE_A,
      projectId: PROJECT_ID,
    });
    expect(cachedAfterReflect?.plan.reflect).toEqual([]);
  });

  test("wipes queued Review Events, cached review payloads, and Note drafts on offline sign-out and Space switch", async () => {
    await ensureOfflineSpace(SPACE_A, OWNER_A);
    await cacheDailyReviewPlan({
      spaceId: SPACE_A,
      plan: makeSamplePlan(),
    });
    await enqueueOfflineReviewEvent({
      spaceId: SPACE_A,
      event: {
        mode: "rediscover",
        clientEventId: makeUuid(10),
        subject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
        reviewedAt: "2026-12-01T12:05:00.000Z",
      },
    });
    await saveOfflineNoteDraft({
      spaceId: SPACE_A,
      title: "Reflect Note",
      slug: "reflect-note",
      bodyMarkdown: "Body citing highlights.",
    });

    let redirected = false;
    await signOutAccount({
      signOutGlobal: async () => {
        throw new Error("Network offline");
      },
      signOutLocal: async () => undefined,
      redirectToLogin: () => {
        redirected = true;
      },
    });

    expect(redirected).toBe(true);
    expect(await listOfflineReviewEvents(SPACE_A)).toEqual([]);
    expect(await listOfflineNoteDrafts(SPACE_A)).toEqual([]);
    expect(await readCachedDailyReviewPlan({ spaceId: SPACE_A })).toBeNull();

    await ensureOfflineSpace(SPACE_A, OWNER_A);
    await cacheDailyReviewPlan({ spaceId: SPACE_A, plan: makeSamplePlan() });
    await enqueueOfflineReviewEvent({
      spaceId: SPACE_A,
      event: {
        mode: "reflect",
        clientEventId: makeUuid(11),
        subject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
        reviewedAt: "2026-12-01T12:06:00.000Z",
      },
    });

    const switched = await ensureOfflineSpace(SPACE_B);
    expect(switched.wiped).toBe(true);
    expect(await listOfflineReviewEvents(SPACE_B)).toEqual([]);
    expect(await readCachedDailyReviewPlan({ spaceId: SPACE_B })).toBeNull();
  });

  test("batches > 100 Review Events cleanly, deduplicates concurrent flush, and flushes Notes and Reviews together", async () => {
    await ensureOfflineSpace(SPACE_A, OWNER_A);
    for (let i = 1; i <= SYNC_PUSH_MAX_BATCH_SIZE + 5; i += 1) {
      await enqueueOfflineReviewEvent({
        spaceId: SPACE_A,
        event: {
          mode: "rediscover",
          clientEventId: makeUuid(100 + i),
          subject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
          reviewedAt: `2026-12-01T12:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
        },
      });
    }
    await saveOfflineNoteDraft({
      spaceId: SPACE_A,
      title: "Reflect Draft",
      slug: "reflect-draft",
      bodyMarkdown: "Synthesis note.",
    });

    const batchSizes: number[] = [];
    const batchKinds: string[][] = [];
    const pushedReviewIds: string[] = [];
    const pushedNoteIds: string[] = [];
    const [combined, concurrentReview] = await Promise.all([
      flushAllOfflineQueues({
        spaceId: SPACE_A,
        pushSyncOps: async (ops) => {
          batchSizes.push(ops.length);
          batchKinds.push(ops.map((o) => o.kind));
          for (const op of ops) {
            if (op.kind === "review.event.record") {
              pushedReviewIds.push(op.clientOpId);
            } else if (op.kind === "note.upsert") {
              pushedNoteIds.push(op.clientOpId);
            }
          }
          return {
            results: ops.map((op) => ({
              clientOpId: op.clientOpId,
              status: "applied" as const,
              entityId: "77777777-7777-4777-8777-777777777777",
            })),
          };
        },
      }),
      flushOfflineReviewQueue({
        spaceId: SPACE_A,
        pushSyncOps: async (ops) => {
          batchSizes.push(ops.length);
          batchKinds.push(ops.map((o) => o.kind));
          for (const op of ops) {
            if (op.kind === "review.event.record") {
              pushedReviewIds.push(op.clientOpId);
            }
          }
          return {
            results: ops.map((op) => ({
              clientOpId: op.clientOpId,
              status: "applied" as const,
            })),
          };
        },
      }),
    ]);

    expect(combined.notes.flushedCount).toBe(1);
    expect(pushedNoteIds).toHaveLength(1);
    expect(pushedReviewIds).toHaveLength(SYNC_PUSH_MAX_BATCH_SIZE + 5);
    expect(Math.max(...batchSizes)).toBeLessThanOrEqual(
      SYNC_PUSH_MAX_BATCH_SIZE,
    );
    expect(
      combined.reviews.flushedCount === SYNC_PUSH_MAX_BATCH_SIZE + 5 ||
        concurrentReview.flushedCount === SYNC_PUSH_MAX_BATCH_SIZE + 5,
    ).toBe(true);
    expect(await listOfflineReviewEvents(SPACE_A)).toEqual([]);
    expect(await listOfflineNoteDrafts(SPACE_A)).toEqual([]);
  });

  test("aborts stale writes across clear generations and refuses writes for unauthorized browser owners", async () => {
    let clearNotifications = 0;
    const unsubscribe = subscribeOfflineStoreClear(() => {
      clearNotifications += 1;
    });
    const staleGeneration = getOfflineStoreGeneration();
    await clearOfflineStore();
    unsubscribe();

    expect(clearNotifications).toBe(1);
    expect(getOfflineStoreGeneration()).toBe(staleGeneration + 1);

    const abortedEnsure = await ensureOfflineSpace(SPACE_A, OWNER_A, {
      expectedGeneration: staleGeneration,
    });
    expect(abortedEnsure.aborted).toBe(true);
    expect(await readOfflineStoreSpaceId()).toBeNull();

    await expect(
      cacheDailyReviewPlan({
        spaceId: SPACE_A,
        ownerId: OWNER_A,
        plan: makeSamplePlan(),
        expectedGeneration: staleGeneration,
      }),
    ).rejects.toBeInstanceOf(OfflineStoreStaleGenerationError);
    await expect(
      enqueueOfflineReviewEvent({
        spaceId: SPACE_A,
        event: {
          mode: "rediscover",
          clientEventId: makeUuid(201),
          subject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
          reviewedAt: "2026-12-01T12:10:00.000Z",
        },
        expectedGeneration: staleGeneration,
      }),
    ).rejects.toBeInstanceOf(OfflineStoreStaleGenerationError);
    expect(await readOfflineStoreSpaceId()).toBeNull();
    expect(await readCachedDailyReviewPlan({ spaceId: SPACE_A })).toBeNull();
    expect(await readOfflineStoreSpaceId()).toBeNull();

    await ensureOfflineSpace(SPACE_A, OWNER_A);
    await cacheDailyReviewPlan({ spaceId: SPACE_A, plan: makeSamplePlan() });
    const signedOutAuthorized = await isOfflineOwnerAuthorized(OWNER_A, {
      readSessionIdentity: async () => ({ kind: "signed_out" }),
    });
    expect(signedOutAuthorized).toBe(false);
    expect(await readOfflineStoreSpaceId()).toBeNull();

    await ensureOfflineSpace(SPACE_A, OWNER_A);
    const foreignOwnerAuthorized = await isOfflineOwnerAuthorized(OWNER_A, {
      readSessionIdentity: async () => ({
        kind: "authenticated",
        userId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      }),
    });
    expect(foreignOwnerAuthorized).toBe(false);
    expect(await readOfflineStoreSpaceId()).toBeNull();
  });

  test("prunes cached daily reviews for each applied sync batch before deleting queued events when a later batch fails", async () => {
    await ensureOfflineSpace(SPACE_A, OWNER_A);
    await cacheDailyReviewPlan({
      spaceId: SPACE_A,
      plan: makeSamplePlan(),
    });
    await enqueueOfflineReviewEvent({
      spaceId: SPACE_A,
      event: {
        mode: "recall",
        clientEventId: makeUuid(300),
        cardId: CARD_ID,
        rating: 3,
        reviewedAt: "2026-12-01T10:00:00.000Z",
      },
    });
    for (let i = 1; i <= SYNC_PUSH_MAX_BATCH_SIZE + 4; i += 1) {
      await enqueueOfflineReviewEvent({
        spaceId: SPACE_A,
        event: {
          mode: "rediscover",
          clientEventId: makeUuid(300 + i),
          subject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
          reviewedAt: `2026-12-01T11:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
        },
      });
    }

    let batchCalls = 0;
    await expect(
      flushOfflineReviewQueue({
        spaceId: SPACE_A,
        pushSyncOps: async (ops) => {
          batchCalls += 1;
          if (batchCalls === 2) {
            throw new TypeError("Failed to fetch");
          }
          return {
            results: ops.map((op) => ({
              clientOpId: op.clientOpId,
              status: "applied" as const,
            })),
          };
        },
      }),
    ).rejects.toThrow("Failed to fetch");

    const cachedAfterPartialFlush = await readCachedDailyReviewPlan({
      spaceId: SPACE_A,
    });
    expect(cachedAfterPartialFlush?.plan.recall).toEqual([]);
    expect(cachedAfterPartialFlush?.plan.totalDueRecall).toBe(0);
    expect(cachedAfterPartialFlush?.plan.rediscover).toEqual([]);
    expect(await listOfflineReviewEvents(SPACE_A)).toHaveLength(5);
  });
});
