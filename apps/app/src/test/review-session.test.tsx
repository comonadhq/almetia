import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  act,
  cleanup,
  readTrpcInput,
  render,
  screen,
  testNavigation,
  trpcOk,
  userEvent,
  waitFor,
} from "./setup";
import {
  type LearningSubject,
  NOTE_BODY_MAX_LENGTH,
  parseNoteReferences,
  RecordReviewEventsInputSchema,
  type ReviewEventInput,
  type SyncPushOpInput,
} from "@almetia/schemas";
import { Toaster, toast } from "@almetia/ui";
import { z } from "zod";
import type {
  ReflectDraftInput,
  SavedReflectNote,
} from "@/components/review/reflect-card";
import {
  applyQueuedEventsToPlan,
  applyReviewAction,
  countRemainingByMode,
  countRemainingForMode,
  recallRemainder,
  createInitialReviewSessionState,
  type ReviewResume,
  type ReviewSessionState,
  selectCurrentReviewItem,
} from "@/components/review/review-session";
import {
  ApiClientError,
  createApiClient,
  createClientEventId,
  createNote,
  type DailyReviewPlan,
} from "@/lib/api";
import {
  cacheDailyReviewPlan,
  clearOfflineStore,
  createOfflineStore,
  enqueueOfflineReviewEvent,
  ensureOfflineSpace,
  flushOfflineNoteDrafts,
  type FlushOfflineReviewQueueResult,
  flushOfflineReviewQueue,
  getOfflineStoreGeneration,
  listOfflineNoteDrafts,
  listOfflineReviewEvents,
  OfflineNoteDraftSchema,
  OfflineStoreStaleGenerationError,
  readCachedDailyReviewPlan,
  readOfflineStoreSpaceId,
  resetDefaultOfflineStoreForTests,
  saveOfflineNoteDraft,
  stripNoteReferences,
} from "@/lib/offline-store";

const { ensureReflectSourceCitation, submitReflectWithCitation } =
  await import("@/components/review/reflect-card");
await import("@/app/(portal)/review/page");

const DEFAULT_QUOTE_EXPIRES_AT = new Date(
  Date.now() + 24 * 60 * 60 * 1000,
).toISOString();

const SPACE_A = "11111111-1111-4111-8111-111111111111";
const OWNER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const HIGHLIGHT_1 = "33333333-3333-4333-8333-333333333301";
const HIGHLIGHT_2 = "33333333-3333-4333-8333-333333333302";
const CARD_1 = "44444444-4444-4444-8444-444444444401";
const PROJECT_1 = "55555555-5555-4555-8555-555555555501";

const originalFetch = globalThis.fetch;

function makePlan(options?: {
  readonly projectId?: string | null;
  readonly projectPaused?: boolean;
}): DailyReviewPlan {
  return {
    projectId: options?.projectId ?? null,
    projectPaused: options?.projectPaused ?? false,
    seed: 20261201,
    totalDueRecall: 1,
    rediscover: [
      {
        subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
        text: "Spaced retrieval builds durable memory traces.",
        note: "From chapter 2.",
        title: "Make It Stick",
        author: "Brown et al.",
        documentId: null,
        isFavorite: true,
        lastSeenAt: null,
        createdAt: "2026-11-29T10:00:00.000Z",
      },
    ],
    recall: [
      {
        cardId: CARD_1,
        subject: { kind: "highlight", highlightId: HIGHLIGHT_2 },
        mode: "cloze",
        front: "Testing {{c1::active retrieval}} beats passive rereading.",
        back: "Retrieval practice strengthens consolidation.",
        dueAt: "2026-12-01T08:00:00.000Z",
        stability: 1.2,
        difficulty: 5.0,
        elapsedDays: 0,
        scheduledDays: 1,
        reps: 1,
        lapses: 0,
        state: 2,
        lastReviewAt: "2026-11-30T08:00:00.000Z",
        documentId: null,
        documentTitle: "Make It Stick",
        documentAuthor: "Brown et al.",
        noteTitle: null,
      },
    ],
    reflect: [
      {
        subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
        text: "Synthesize how spacing and retrieval reinforce each other.",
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

function reviewDeck(size: number): DailyReviewPlan["recall"] {
  const [sample] = makePlan().recall;
  if (!sample) throw new Error("Missing Recall sample");
  return Array.from({ length: size }, (_, index) => ({
    ...sample,
    cardId: crypto.randomUUID(),
    mode: "qa",
    front: "Question " + (index + 1),
    back: "Answer " + (index + 1),
  }));
}

function mockPractice(
  deck: ReturnType<typeof reviewDeck>,
  practiceSize = 5,
  otherModes?: Pick<DailyReviewPlan, "rediscover" | "reflect">,
) {
  const grades: string[] = [];
  const gradedElsewhere = new Set<string>();
  const requests: unknown[] = [];
  const topics: unknown[] = [];
  const questions = reviewDeck(practiceSize).map(
    ({ subject, cardId }, index) => ({
      subject,
      cardId,
      mode: "qa",
      front: "Flight " + (index + 1),
      back: "Extra answer " + (index + 1),
      documentId: null,
      title: "Flight school",
      author: null,
    }),
  );
  const handler = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url.includes("/trpc/space.me"))
      return trpcOk({
        id: SPACE_A,
        ownerId: OWNER_A,
        name: "Space",
        inboxSlug: "0123456789",
        plan: "pro",
        createdAt: "2026-11-01T00:00:00.000Z",
      });
    if (url.includes("/trpc/review.daily")) {
      const { recallIndex, ...query } = z
        .object({
          recallIndex: z.literal("ids").optional(),
          recallCursor: z.string().optional(),
          recallLimit: z.number().int().min(1).max(50),
        })
        .parse(readTrpcInput(url, init));
      requests.push(query);
      const due = deck.filter(
        (card) =>
          !grades.includes(card.cardId) && !gradedElsewhere.has(card.cardId),
      );
      const cursor = (index: number) =>
        index === 9 ? "next-batch" : "after-" + (index + 1);
      const after = query.recallCursor
        ? deck.findIndex((_, index) => cursor(index) === query.recallCursor)
        : -1;
      if (query.recallCursor && after < 0)
        throw new Error("Unexpected Recall cursor");
      const rest = due.filter((card) => deck.indexOf(card) > after);
      const recall = rest.slice(0, query.recallLimit);
      const last = recall.at(-1);
      return trpcOk({
        ...makePlan(),
        rediscover: requests.length === 1 ? (otherModes?.rediscover ?? []) : [],
        reflect: requests.length === 1 ? (otherModes?.reflect ?? []) : [],
        totalDueRecall: due.length,
        ...(recallIndex
          ? { dueRecallIds: due.map((card) => card.cardId) }
          : {}),
        recall,
        ...(last && recall.length < rest.length
          ? { nextRecallCursor: cursor(deck.indexOf(last)) }
          : {}),
      });
    }
    if (url.includes("/trpc/review.practice")) {
      topics.push(readTrpcInput(url, init));
      return trpcOk({ questions });
    }
    if (url.includes("/trpc/review.recordEvents")) {
      const { events } = RecordReviewEventsInputSchema.parse(
        readTrpcInput(url, init),
      );
      for (const event of events)
        if (event.mode === "recall") grades.push(event.cardId);
      return trpcOk({
        outcomes: events.map(({ clientEventId }) => ({
          clientEventId,
          status: "recorded",
          eventId: crypto.randomUUID(),
        })),
      });
    }
    if (url.includes("/trpc/today.quote")) return trpcOk({ quote: null });
    if (url.includes("/trpc/projects.list")) return trpcOk({ projects: [] });
    if (url.includes("/trpc/review.listPendingAgentReviews"))
      return trpcOk({ reviews: [] });
    throw new Error("Unexpected request " + url);
  };
  globalThis.fetch = Object.assign(handler, originalFetch);
  return { grades, gradedElsewhere, requests, topics };
}

describe("Web daily review session (Rediscover, Recall, Reflect) [control:b14-web-review]", () => {
  beforeEach(async () => {
    resetDefaultOfflineStoreForTests(createOfflineStore({ indexedDB: null }));
    await clearOfflineStore();
    testNavigation.searchParams = new URLSearchParams();
  });

  afterEach(async () => {
    cleanup();
    globalThis.fetch = originalFetch;
    await clearOfflineStore();
    resetDefaultOfflineStoreForTests(null);
  });

  test("Continue from an empty mode opens the first unseen card before fetching another batch [control:review-mode-return]", async () => {
    const user = userEvent.setup();
    const { grades, requests } = mockPractice(reviewDeck(11));
    const { default: ReviewPage } = await import("@/app/(portal)/review/page");
    render(<ReviewPage />);
    await screen.findByText("Question 1");
    await user.click(screen.getByRole("tab", { name: /Reflect/ }));
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(requests).toEqual([{ recallLimit: 10 }]);
    expect(screen.getByText("Question 1")).toBeTruthy();
    expect(grades).toEqual([]);
  });

  async function reviewQuestions(
    user: ReturnType<typeof userEvent.setup>,
    first: number,
    last: number,
    skipThrough = 0,
  ) {
    for (let n = first; n <= last; n++) {
      await screen.findByText("Question " + n);
      if (n <= skipThrough)
        await user.click(screen.getByRole("button", { name: "Skip" }));
      else {
        await user.click(screen.getByRole("button", { name: "Reveal Answer" }));
        await user.click(screen.getByRole("button", { name: /Good/ }));
      }
    }
  }

  test("Continue drops skips graded elsewhere and keeps the last unseen card reachable [control:review-stale-skips]", async () => {
    const user = userEvent.setup();
    const deck = reviewDeck(21);
    const { grades, gradedElsewhere } = mockPractice(deck);
    const { default: ReviewPage } = await import("@/app/(portal)/review/page");
    render(<ReviewPage />);
    await reviewQuestions(user, 1, 10, 1);
    for (const card of deck.slice(0, 1)) gradedElsewhere.add(card.cardId);
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await reviewQuestions(user, 11, 20);
    expect(screen.getByText("1 Recall card due")).toBeTruthy();
    expect(screen.getByText("1 unseen · 0 skipped")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Review skipped" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByText("Question 21");
    expect(grades).toEqual(deck.slice(1, 20).map((card) => card.cardId));
  });

  test("only the last skip counts when another device grades both earlier skips", async () => {
    const user = userEvent.setup();
    const deck = reviewDeck(11);
    const { gradedElsewhere } = mockPractice(deck);
    const { default: ReviewPage } = await import("@/app/(portal)/review/page");
    render(<ReviewPage />);
    await reviewQuestions(user, 1, 10, 2);
    for (const card of deck.slice(0, 2)) gradedElsewhere.add(card.cardId);
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await reviewQuestions(user, 11, 11, 11);
    expect(screen.getByText("0 unseen · 1 skipped")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Review skipped" }));
    await screen.findByText("Question 11");
  });

  test("Continue retains 60 valid skips across the 50 card limit and lets the reader undo the last one", async () => {
    const user = userEvent.setup();
    const { grades, requests } = mockPractice(reviewDeck(61));
    const { default: ReviewPage } = await import("@/app/(portal)/review/page");
    render(<ReviewPage />);
    for (let first = 1; first <= 51; first += 10) {
      await reviewQuestions(user, first, first + 9, 60);
      await user.click(screen.getByRole("button", { name: "Continue" }));
    }
    await screen.findByText("Question 61");
    expect(requests.slice(-3)).toEqual([
      { recallLimit: 50 },
      { recallLimit: 10, recallCursor: "after-50" },
      { recallLimit: 10, recallCursor: "after-60" },
    ]);
    await user.click(screen.getByRole("button", { name: "Undo skip" }));
    await screen.findByText("Question 60");
    expect(grades).toEqual([]);
  });

  for (const skipCount of [0, 1, 10]) {
    test(`11 due with ${skipCount} skipped offers the next batch and keeps the skips [control:review-continue]`, async () => {
      const user = userEvent.setup();
      const deck = reviewDeck(11);
      const { grades, requests } = mockPractice(deck);
      const { default: ReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<ReviewPage />);
      await reviewQuestions(user, 1, 10, skipCount);
      expect(screen.queryByText(/Session complete|All caught up/)).toBeNull();
      expect(
        screen.getByText(
          skipCount === 0
            ? "1 Recall card due"
            : `${skipCount + 1} Recall cards due`,
        ),
      ).toBeTruthy();
      expect(screen.getByText(`1 unseen · ${skipCount} skipped`)).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Continue" }));
      await screen.findByText("Question 11");
      expect(requests).toEqual([
        { recallLimit: 10 },
        ...(skipCount ? [{ recallLimit: skipCount }] : []),
        {
          recallLimit: 10,
          recallCursor: skipCount === 1 ? "after-1" : "next-batch",
        },
      ]);
      expect(grades).toHaveLength(10 - skipCount);
      await user.click(screen.getByRole("button", { name: "Skip" }));
      await user.click(screen.getByRole("button", { name: "Review skipped" }));
      await screen.findByText(skipCount === 0 ? "Question 11" : "Question 1");
      expect(grades).toHaveLength(10 - skipCount);
    });
  }

  test("the last online grade clears the offline due count after Continue [control:review-offline-batch]", async () => {
    const user = userEvent.setup();
    const deck = reviewDeck(11);
    const { grades } = mockPractice(deck);
    const { default: ReviewPage } = await import("@/app/(portal)/review/page");
    const mounted = render(<ReviewPage />);
    await reviewQuestions(user, 1, 10);
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await reviewQuestions(user, 11, 11);
    await screen.findByText("Session complete · 11 reviewed");
    expect(grades).toEqual(deck.map((card) => card.cardId));
    const cached = await readCachedDailyReviewPlan({
      spaceId: SPACE_A,
      projectId: null,
    });
    expect(cached?.plan.totalDueRecall).toBe(0);
    expect(cached?.plan.recall).toEqual([]);
    mounted.unmount();
    globalThis.fetch = Object.assign(async () => {
      throw new TypeError("Failed to fetch");
    }, originalFetch);
    render(<ReviewPage />);
    await screen.findByText("Reviewing offline from cached Space data");
    await screen.findByText("All caught up for today");
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  test("applies a queued grade from the next batch once to a cached plan [control:review-queued-batches]", async () => {
    const deck = reviewDeck(11);
    const last = deck.at(-1);
    if (!last) throw new Error("Missing card");
    await ensureOfflineSpace(SPACE_A, OWNER_A);
    const scope = { spaceId: SPACE_A, projectId: null };
    const plan = {
      ...makePlan(),
      totalDueRecall: deck.length,
      dueRecallIds: deck.map((card) => card.cardId),
      recall: deck.slice(0, 10),
    };
    await cacheDailyReviewPlan({ ...scope, ownerId: OWNER_A, plan });
    await enqueueOfflineReviewEvent({
      spaceId: SPACE_A,
      event: {
        mode: "recall",
        clientEventId: createClientEventId(),
        cardId: last.cardId,
        rating: 3,
        reviewedAt: "2026-12-01T12:00:00.000Z",
      },
    });
    const cached = await readCachedDailyReviewPlan(scope);
    if (!cached) throw new Error("Missing cached plan");
    const queue = await listOfflineReviewEvents(SPACE_A);
    const remaining = applyQueuedEventsToPlan(cached.plan, queue);
    expect(remaining.totalDueRecall).toBe(10);
    expect(remaining.dueRecallIds).toEqual(plan.dueRecallIds.slice(0, 10));
    expect(remaining.recall).toEqual(plan.recall);
    expect(applyQueuedEventsToPlan(remaining, queue)).toBe(remaining);
    expect(
      applyQueuedEventsToPlan(
        cached.plan,
        queue.map((entry) => ({ ...entry, status: "error" })),
      ),
    ).toBe(cached.plan);
  });

  test("the offline plan keeps valid skips, queued grades and pending Reflect work across batches", async () => {
    const user = userEvent.setup();
    const deck = reviewDeck(11);
    const [first] = deck;
    if (!first) throw new Error("Missing queued card");
    await ensureOfflineSpace(SPACE_A, OWNER_A);
    await enqueueOfflineReviewEvent({
      spaceId: SPACE_A,
      event: {
        mode: "recall",
        clientEventId: createClientEventId(),
        cardId: first.cardId,
        rating: 3,
        reviewedAt: "2026-12-01T12:00:00.000Z",
      },
    });
    const otherModes = makePlan();
    mockPractice(deck, 5, otherModes);
    const { default: ReviewPage } = await import("@/app/(portal)/review/page");
    render(<ReviewPage />);
    await screen.findByText("Spaced retrieval builds durable memory traces.");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByText("Question 2");
    await user.click(screen.getByRole("tab", { name: /Recall/ }));
    await reviewQuestions(user, 2, 10, 2);
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByText("Question 11");
    const cached = await readCachedDailyReviewPlan({
      spaceId: SPACE_A,
      projectId: null,
    });
    if (!cached) throw new Error("Missing offline plan");
    expect(cached.plan.totalDueRecall).toBe(3);
    expect(cached.plan.dueRecallIds).toEqual(
      cached.plan.recall.map((card) => card.cardId),
    );
    expect(cached.plan.recall.map((card) => card.front)).toEqual([
      "Question 1",
      "Question 2",
      "Question 11",
    ]);
    expect(cached.plan.rediscover).toEqual([]);
    expect(cached.plan.reflect).toEqual(otherModes.reflect);
    const offline = applyQueuedEventsToPlan(
      cached.plan,
      await listOfflineReviewEvents(SPACE_A),
    );
    expect(offline.totalDueRecall).toBe(2);
    expect(offline.recall.map((card) => card.front)).toEqual([
      "Question 2",
      "Question 11",
    ]);
  });

  test("five extra questions accept no grades, even with shortcuts or a topic [control:extra-local]", async () => {
    const user = userEvent.setup();
    const { grades, topics } = mockPractice(reviewDeck(0));
    const { default: ReviewPage } = await import("@/app/(portal)/review/page");
    render(<ReviewPage />);
    const start = await screen.findByRole("button", {
      name: "Practise five more",
    });
    expect(screen.getByText(/does not change due dates/i)).toBeTruthy();
    await user.type(
      screen.getByRole("textbox", { name: "Topic (optional)" }),
      "Flight",
    );
    await user.click(start);
    for (let n = 1; n <= 5; n++) {
      await screen.findByText("Flight " + n);
      await user.click(screen.getByRole("button", { name: "Reveal Answer" }));
      await screen.findByText("Extra answer " + n);
      await user.keyboard("1234");
      expect(screen.queryByRole("button", { name: /Good/ })).toBeNull();
      await user.click(
        screen.getByRole("button", {
          name: n === 5 ? "Finish practice" : "Next question",
        }),
      );
    }
    await screen.findByText("5 questions practised");
    expect(topics).toEqual([{ topic: "Flight" }]);
    expect(grades).toHaveLength(0);
    expect(await listOfflineReviewEvents(SPACE_A)).toEqual([]);
  });

  test("a shorter practice set explains the limit and links to the saved passage [control:extra-short]", async () => {
    const user = userEvent.setup();
    const { grades } = mockPractice(reviewDeck(0), 1);
    const { default: ReviewPage } = await import("@/app/(portal)/review/page");
    render(<ReviewPage />);
    await user.click(
      await screen.findByRole("button", { name: "Practise five more" }),
    );
    await screen.findByText("Only 1 question matches this selection.");
    expect(
      screen.getByRole("link", { name: "Flight school" }).getAttribute("href"),
    ).toBe(`/highlights/${HIGHLIGHT_2}?from=%2Freview`);
    expect(grades).toEqual([]);
  });

  test("a fresh Rediscover suggestion waits for the reader to leave Extra Practice [control:practice-source-return]", () => {
    const plan = makePlan();
    const practice = { cardId: CARD_1, topic: "Retrieval", revealed: true };
    const resume: ReviewResume = {
      seed: plan.seed,
      key: "practice:" + CARD_1,
      modeFilter: "all",
      completedKeys: [],
      skippedKeys: [],
      revealed: false,
      completedCount: 1,
      practice,
    };
    const returned = applyReviewAction(createInitialReviewSessionState(0), {
      type: "load",
      plan,
      resume,
    });
    expect(selectCurrentReviewItem(returned)).toBeNull();
    expect(returned.practiceResume).toEqual(practice);
    expect(countRemainingByMode(returned).rediscover).toBe(1);
    const daily = applyReviewAction(returned, {
      type: "set_mode",
      mode: "all",
    });
    expect(daily.practiceResume).toBeUndefined();
    expect(selectCurrentReviewItem(daily)?.kind).toBe("rediscover");
    const tomorrow = applyReviewAction(returned, {
      type: "load",
      plan: { ...plan, seed: plan.seed + 1 },
      resume,
    });
    expect(tomorrow.practiceResume).toBeUndefined();
    expect(selectCurrentReviewItem(tomorrow)?.kind).toBe("rediscover");
  });

  test("return from a source restores the same question and reveal state only while eligible [control:reader-return-review]", () => {
    const plan = makePlan();
    const state = applyReviewAction(createInitialReviewSessionState(1), {
      type: "load",
      plan,
      modeFilter: "recall",
    });
    const revealed = applyReviewAction(state, { type: "reveal_recall" });
    const resume = {
      seed: plan.seed,
      key: `recall:${CARD_1}:2026-12-01T08:00:00.000Z`,
      modeFilter: revealed.modeFilter,
      completedKeys: [],
      skippedKeys: [],
      revealed: true,
      completedCount: 3,
    };
    const returned = applyReviewAction(createInitialReviewSessionState(2), {
      type: "load",
      plan,
      resume,
    });
    expect(selectCurrentReviewItem(returned)).toEqual(
      selectCurrentReviewItem(revealed),
    );
    expect(returned.revealed).toBe(true);
    expect(returned.completedCount).toBe(3);
    const nextDue = applyReviewAction(returned, {
      type: "load",
      plan: {
        ...plan,
        recall: plan.recall.map((card) => ({
          ...card,
          dueAt: "2026-12-01T08:05:00.000Z",
        })),
      },
      resume,
    });
    expect(nextDue.revealed).toBe(false);
    expect(selectCurrentReviewItem(nextDue)?.key).toBe(
      `recall:${CARD_1}:2026-12-01T08:05:00.000Z`,
    );
    const tomorrow = applyReviewAction(returned, {
      type: "load",
      plan: { ...plan, seed: plan.seed + 1 },
      resume: {
        ...resume,
        completedKeys: ["recall:yesterday"],
        skippedKeys: ["reflect:yesterday"],
      },
    });
    expect(tomorrow.modeFilter).toBe("recall");
    expect(tomorrow.revealed).toBe(false);
    expect(tomorrow.revealedKeys).toEqual([]);
    expect(tomorrow.resumeKey).toBeUndefined();
    expect(tomorrow.completedCount).toBe(0);
    expect(tomorrow.completedKeys).toEqual([]);
    expect(tomorrow.skippedKeys).toEqual([]);
    const changed = applyReviewAction(createInitialReviewSessionState(2), {
      type: "load",
      plan: { ...plan, recall: [] },
      resume,
    });
    expect(changed.revealed).toBe(false);
    expect(changed.revealedKeys).toEqual([]);
  });

  test("advanceReviewSession blocks rating unrevealed Recall cards and orders Rediscover -> Recall -> Reflect", () => {
    const reflectArrow: (
      input: ReflectDraftInput,
    ) => Promise<SavedReflectNote> = submitReflectWithCitation;
    const flushArrow: (params: {
      readonly spaceId: string;
      readonly pushSyncOps: Parameters<
        typeof flushOfflineReviewQueue
      >[0]["pushSyncOps"];
    }) => Promise<FlushOfflineReviewQueueResult> = flushOfflineReviewQueue;
    expect(typeof reflectArrow).toBe("function");
    expect(typeof flushArrow).toBe("function");

    const plan = makePlan();
    let state: ReviewSessionState = createInitialReviewSessionState(1_000);
    state = applyReviewAction(state, { type: "load", plan, nowMs: 1_000 });

    const first = selectCurrentReviewItem(state);
    expect(first?.kind).toBe("rediscover");
    if (first === null) throw new Error("Expected rediscover item");

    const rediscoverEvent: ReviewEventInput = {
      mode: "rediscover",
      clientEventId: createClientEventId(),
      subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
      reviewedAt: "2026-12-01T12:00:00.000Z",
    };
    state = applyReviewAction(state, {
      type: "complete_current",
      key: first.key,
      event: rediscoverEvent,
      nowMs: 2_000,
    });

    const second = selectCurrentReviewItem(state);
    expect(second?.kind).toBe("recall");
    if (second === null) throw new Error("Expected recall item");

    const recallEvent: ReviewEventInput = {
      mode: "recall",
      clientEventId: createClientEventId(),
      cardId: CARD_1,
      rating: 3,
      reviewedAt: "2026-12-01T12:01:00.000Z",
    };
    const blocked = applyReviewAction(state, {
      type: "complete_current",
      key: second.key,
      event: recallEvent,
    });
    expect(blocked.completedCount).toBe(1);
    expect(selectCurrentReviewItem(blocked)?.kind).toBe("recall");

    state = applyReviewAction(state, { type: "reveal_recall" });
    expect(state.revealed).toBe(true);
    state = applyReviewAction(state, {
      type: "complete_current",
      key: second.key,
      event: recallEvent,
      nowMs: 3_000,
    });
    expect(state.completedCount).toBe(2);
    expect(selectCurrentReviewItem(state)?.kind).toBe("reflect");
  });

  test("runs mixed Rediscover, Cloze Recall with shortcuts, and Reflect citing two Highlights offline, then flushes via tRPC sync.push with 0 /v1 calls [control:reflect-sequential-mentions]", async () => {
    let networkOffline = false;
    const requestedUrls: string[] = [];
    const pushedOps: Record<string, unknown>[] = [];

    const mockFetch = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      requestedUrls.push(url);
      if (networkOffline) {
        throw new TypeError("Failed to fetch");
      }
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_A,
          ownerId: OWNER_A,
          name: "Pilot Space",
          inboxSlug: "0123456789",
          plan: "pro",
          createdAt: "2026-11-01T00:00:00.000Z",
        });
      }
      if (url.includes("/trpc/review.daily")) {
        return trpcOk(makePlan());
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({
          projects: [
            {
              id: PROJECT_1,
              spaceId: SPACE_A,
              name: "Memory Science",
              descriptionMarkdown: "",
              status: "active",
              learningPaused: false,
              documentCount: 1,
              highlightCount: 2,
              noteCount: 0,
              syncSeq: 1,
              syncXid: 1,
              createdAt: "2026-11-01T00:00:00.000Z",
              updatedAt: "2026-11-01T00:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({
          highlights: [
            {
              id: HIGHLIGHT_1,
              documentId: null,
              text: "Spaced retrieval builds durable memory traces.",
              note: null,
              color: "amber",
              createdAt: "2026-11-29T10:00:00.000Z",
            },
            {
              id: HIGHLIGHT_2,
              documentId: null,
              text: "Testing active retrieval beats passive rereading.",
              note: null,
              color: "amber",
              createdAt: "2026-11-29T11:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      if (url.includes("/trpc/sync.push")) {
        const parsed = readTrpcInput(url, init);
        const ops =
          typeof parsed === "object" &&
          parsed !== null &&
          "ops" in parsed &&
          Array.isArray(parsed.ops)
            ? (parsed.ops as Record<string, unknown>[])
            : [];
        pushedOps.push(...ops);
        return trpcOk({
          results: ops.map((op) => ({
            clientOpId: String(op.clientOpId ?? ""),
            kind: String(op.kind ?? ""),
            status: "applied",
            entityId: "99999999-9999-4999-8999-999999999999",
          })),
        });
      }
      return trpcOk({});
    };
    globalThis.fetch = mockFetch as typeof fetch;

    const { default: DailyRecallPage } =
      await import("@/app/(portal)/review/page");
    const user = userEvent.setup();

    const firstRender = render(<DailyRecallPage />);
    await screen.findByText("Spaced retrieval builds durable memory traces.");
    firstRender.unmount();

    networkOffline = true;
    render(<DailyRecallPage />);

    await screen.findByText("Reviewing offline from cached Space data");
    await screen.findByText("Spaced retrieval builds durable memory traces.");

    await user.keyboard(" ");
    await screen.findByText("[...]");
    expect(screen.queryByRole("button", { name: /Good/i })).toBeNull();

    await user.keyboard(" ");
    await screen.findByText("active retrieval");
    await screen.findByRole("button", { name: /Good/i });

    await user.keyboard("3");
    await screen.findByText(
      "Synthesize how spacing and retrieval reinforce each other.",
    );

    const bodyBox = screen.getByRole("textbox", { name: "Reflection answer" });
    await user.click(bodyBox);
    await user.type(bodyBox, "Combining @Spaced", { skipClick: true });
    await user.keyboard("{Control>} {/Control}");
    const firstMention = await screen.findByRole("option", {
      name: /Spaced retrieval builds durable memory traces/i,
    });
    await user.click(firstMention);
    await user.type(bodyBox, "with @Testing", { skipClick: true });
    await user.keyboard("{Control>} {/Control}");
    const secondMention = await screen.findByRole("option", {
      name: /Testing/i,
    });
    await user.click(secondMention);
    await user.type(bodyBox, "explains durable recall.", { skipClick: true });

    await waitFor(() => {
      expect(screen.getByText(/2 canonical links/i)).toBeTruthy();
    });

    await user.click(
      screen.getByRole("button", { name: "Save Reflection Note" }),
    );
    await screen.findByText(/Session complete · 3 reviewed/i);

    const queuedEvents = await listOfflineReviewEvents(SPACE_A);
    expect(queuedEvents).toHaveLength(3);
    expect(queuedEvents.map((entry) => entry.event.mode)).toEqual([
      "rediscover",
      "recall",
      "reflect",
    ]);
    const rediscoverQueued = queuedEvents[0]?.event;
    const recallQueued = queuedEvents[1]?.event;
    const reflectQueued = queuedEvents[2]?.event;
    expect(rediscoverQueued?.mode).toBe("rediscover");
    expect("rating" in (rediscoverQueued ?? {})).toBe(false);
    expect(recallQueued?.mode === "recall" ? recallQueued.rating : null).toBe(
      3,
    );
    expect(reflectQueued?.mode).toBe("reflect");
    expect("rating" in (reflectQueued ?? {})).toBe(false);

    const queuedDrafts = await listOfflineNoteDrafts(SPACE_A);
    expect(queuedDrafts).toHaveLength(1);
    const savedBody = queuedDrafts[0]?.bodyMarkdown ?? "";
    expect(savedBody.startsWith("Combining [")).toBe(true);
    expect(savedBody.endsWith("explains durable recall.")).toBe(true);
    const refs = parseNoteReferences(savedBody);
    expect(refs).toHaveLength(2);
    expect(refs.map((r) => r.toId)).toEqual([HIGHLIGHT_1, HIGHLIGHT_2]);

    networkOffline = false;
    await user.click(
      screen.getByRole("button", { name: "Sync Queued Reviews" }),
    );
    await waitFor(() => {
      expect(pushedOps).toHaveLength(4);
    });
    expect(pushedOps.map((op) => op.kind)).toEqual([
      "note.upsert",
      "review.event.record",
      "review.event.record",
      "review.event.record",
    ]);
    expect(await listOfflineReviewEvents(SPACE_A)).toEqual([]);
    expect(await listOfflineNoteDrafts(SPACE_A)).toEqual([]);
    expect(requestedUrls.filter((u) => u.includes("/v1/"))).toEqual([]);
  });

  test("shows paused Project banner when opened with a paused projectId query param", async () => {
    testNavigation.searchParams = new URLSearchParams(`projectId=${PROJECT_1}`);
    let requestedProjectId: string | undefined;
    const mockFetch = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_A,
          ownerId: OWNER_A,
          name: "Pilot Space",
          inboxSlug: "0123456789",
          plan: "pro",
          createdAt: "2026-11-01T00:00:00.000Z",
        });
      }
      if (url.includes("/trpc/review.daily")) {
        const parsed = readTrpcInput(url, init);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          "projectId" in parsed &&
          typeof parsed.projectId === "string"
        ) {
          requestedProjectId = parsed.projectId;
        }
        return trpcOk(makePlan({ projectId: PROJECT_1, projectPaused: true }));
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      return trpcOk({});
    };
    globalThis.fetch = mockFetch as typeof fetch;

    const { default: DailyRecallPage } =
      await import("@/app/(portal)/review/page");
    await act(async () => {
      render(<DailyRecallPage />);
    });
    await screen.findByText("This Project is paused from global Daily Review");
    expect(requestedProjectId).toBe(PROJECT_1);
  });

  test("prunes online completed Recall cards from the cached review plan before offline reload", async () => {
    const user = userEvent.setup();
    let offline = false;
    const mockFetch = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (offline) {
        throw new TypeError("Failed to fetch");
      }
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_A,
          ownerId: OWNER_A,
          name: "Pilot Space",
          inboxSlug: "0123456789",
          plan: "pro",
          createdAt: "2026-11-01T00:00:00.000Z",
        });
      }
      if (url.includes("/trpc/review.daily")) {
        return trpcOk(makePlan());
      }
      if (url.includes("/trpc/review.recordEvents")) {
        const parsed = readTrpcInput(url, init) as {
          events: readonly { clientEventId: string }[];
        };
        return trpcOk({
          outcomes: parsed.events.map((ev) => ({
            clientEventId: ev.clientEventId,
            status: "recorded",
            eventId: "88888888-8888-4888-8888-888888888881",
          })),
        });
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      return trpcOk({});
    };
    globalThis.fetch = mockFetch as typeof fetch;

    const { default: DailyRecallPage } =
      await import("@/app/(portal)/review/page");
    const firstRender = render(<DailyRecallPage />);

    await screen.findByText("Spaced retrieval builds durable memory traces.");
    await user.click(screen.getByRole("button", { name: /Continue/i }));

    await screen.findByRole("button", { name: /Reveal Answer/i });
    await user.click(screen.getByRole("button", { name: /Reveal Answer/i }));
    await user.click(screen.getByRole("button", { name: /Good/i }));

    await screen.findByRole("textbox", { name: "Reflection answer" });
    firstRender.unmount();

    offline = true;
    render(<DailyRecallPage />);

    await screen.findByRole("textbox", { name: "Reflection answer" });
    expect(
      screen.queryByText("Spaced retrieval builds durable memory traces."),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /Reveal Answer/i })).toBeNull();
  });

  test("keeps current card open and avoids orphan Notes when review.recordEvents returns a rejected outcome", async () => {
    const user = userEvent.setup();
    let noteCreateCalls = 0;
    const mockFetch = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_A,
          ownerId: OWNER_A,
          name: "Pilot Space",
          inboxSlug: "0123456789",
          plan: "pro",
          createdAt: "2026-11-01T00:00:00.000Z",
        });
      }
      if (url.includes("/trpc/review.daily")) {
        return trpcOk(makePlan());
      }
      if (url.includes("/trpc/review.recordEvents")) {
        const parsed = readTrpcInput(url, init) as {
          events: readonly { clientEventId: string; mode: string }[];
        };
        return trpcOk({
          outcomes: parsed.events.map((ev) => ({
            clientEventId: ev.clientEventId,
            status: "rejected",
            reason: ev.mode === "recall" ? "card_not_found" : "not_enrolled",
            message:
              ev.mode === "recall"
                ? "Recall Card was deleted on another device."
                : "Learning enrolment is paused for this subject.",
          })),
        });
      }
      if (url.includes("/trpc/notes.create")) {
        noteCreateCalls += 1;
        return trpcOk({
          note: {
            id: "99999999-9999-4999-8999-999999999999",
            spaceId: SPACE_A,
            title: "Orphan",
            slug: "orphan",
            bodyMarkdown: "Body",
            syncSeq: 1,
            syncXid: 1,
            createdAt: "2026-12-01T12:00:00.000Z",
            updatedAt: "2026-12-01T12:00:00.000Z",
          },
          outgoingLinks: [],
          backlinks: [],
        });
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      return trpcOk({});
    };
    globalThis.fetch = mockFetch as typeof fetch;

    const { default: DailyRecallPage } =
      await import("@/app/(portal)/review/page");
    render(<DailyRecallPage />);

    await screen.findByText("Spaced retrieval builds durable memory traces.");
    await user.click(screen.getByRole("button", { name: /Continue/i }));
    await waitFor(() => {
      expect(
        screen.getByText("Spaced retrieval builds durable memory traces."),
      ).toBeTruthy();
      expect(
        screen.queryByRole("button", { name: /Reveal Answer/i }),
      ).toBeNull();
    });

    await user.click(screen.getByRole("tab", { name: /Recall/i }));
    await screen.findByRole("button", { name: /Reveal Answer/i });
    await user.click(screen.getByRole("button", { name: /Reveal Answer/i }));
    await user.click(screen.getByRole("button", { name: /Good/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Good/i })).toBeTruthy();
      expect(
        screen.queryByRole("textbox", { name: "Reflection answer" }),
      ).toBeNull();
    });

    await user.click(screen.getByRole("tab", { name: /Reflect/i }));
    const reflectionBox = await screen.findByRole("textbox", {
      name: "Reflection answer",
    });
    await user.type(reflectionBox, "Testing rejected reflect outcome.");
    await user.click(
      screen.getByRole("button", { name: "Save Reflection Note" }),
    );

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "Learning enrolment is paused for this subject.",
    );
    expect(noteCreateCalls).toBe(0);
    expect(screen.queryByText(/Session complete/i)).toBeNull();
  });

  test("ignores global review shortcuts when Space or Enter is pressed on a focused interactive control", async () => {
    const user = userEvent.setup();
    let recordEventCalls = 0;
    const mockFetch = async (input: RequestInfo | URL): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_A,
          ownerId: OWNER_A,
          name: "Pilot Space",
          inboxSlug: "0123456789",
          plan: "pro",
          createdAt: "2026-11-01T00:00:00.000Z",
        });
      }
      if (url.includes("/trpc/review.daily")) {
        return trpcOk(makePlan());
      }
      if (url.includes("/trpc/review.recordEvents")) {
        recordEventCalls += 1;
        return trpcOk({ outcomes: [] });
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      return trpcOk({});
    };
    globalThis.fetch = mockFetch as typeof fetch;

    const { default: DailyRecallPage } =
      await import("@/app/(portal)/review/page");
    render(<DailyRecallPage />);

    await screen.findByText("Spaced retrieval builds durable memory traces.");
    const rediscoverSkip = screen.getByRole("button", { name: "Skip" });
    rediscoverSkip.focus();
    await user.keyboard("{Enter}");

    await screen.findByRole("button", { name: /Reveal Answer/i });
    expect(recordEventCalls).toBe(0);

    const recallSkip = screen.getByRole("button", { name: "Skip" });
    recallSkip.focus();
    await user.keyboard(" ");

    await screen.findByRole("textbox", { name: "Reflection answer" });
    expect(screen.queryByRole("button", { name: /Good/i })).toBeNull();
    expect(recordEventCalls).toBe(0);
  });

  test("reuses the accepted Reflect event across Note save retries and resolves slug conflicts without recording duplicate Reflect events", async () => {
    const user = userEvent.setup();
    const recordedClientEventIds: string[] = [];
    const attemptedSlugs: string[] = [];
    let noteCreateAttempts = 0;

    const mockFetch = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_A,
          ownerId: OWNER_A,
          name: "Pilot Space",
          inboxSlug: "0123456789",
          plan: "pro",
          createdAt: "2026-11-01T00:00:00.000Z",
        });
      }
      if (url.includes("/trpc/review.daily")) {
        return trpcOk(makePlan());
      }
      if (url.includes("/trpc/review.recordEvents")) {
        const parsed = readTrpcInput(url, init) as {
          events: readonly { clientEventId: string }[];
        };
        for (const ev of parsed.events) {
          recordedClientEventIds.push(ev.clientEventId);
        }
        return trpcOk({
          outcomes: parsed.events.map((ev) => ({
            clientEventId: ev.clientEventId,
            status: "recorded",
            eventId: "88888888-8888-4888-8888-888888888889",
          })),
        });
      }
      if (url.includes("/trpc/notes.create")) {
        const parsed = readTrpcInput(url, init) as {
          title: string;
          slug: string;
          bodyMarkdown: string;
        };
        noteCreateAttempts += 1;
        attemptedSlugs.push(parsed.slug);
        if (noteCreateAttempts === 1) {
          return new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "A Note with this slug already exists.",
                  code: -32009,
                  data: { code: "CONFLICT", httpStatus: 409 },
                },
              },
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        if (noteCreateAttempts === 2) {
          return new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Temporary Note storage outage.",
                  code: -32603,
                  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                },
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        return trpcOk({
          note: {
            id: "99999999-9999-4999-8999-999999999991",
            spaceId: SPACE_A,
            title: parsed.title,
            slug: parsed.slug,
            bodyMarkdown: parsed.bodyMarkdown,
            syncSeq: 1,
            syncXid: 1,
            createdAt: "2026-12-01T12:00:00.000Z",
            updatedAt: "2026-12-01T12:00:00.000Z",
          },
          outgoingLinks: [],
          backlinks: [],
        });
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      return trpcOk({});
    };
    globalThis.fetch = mockFetch as typeof fetch;

    const { default: DailyRecallPage } =
      await import("@/app/(portal)/review/page");
    render(<DailyRecallPage />);

    await screen.findByText("Spaced retrieval builds durable memory traces.");
    await user.click(screen.getByRole("tab", { name: /Reflect/i }));
    const reflectionBox = await screen.findByRole("textbox", {
      name: "Reflection answer",
    });
    await user.type(
      reflectionBox,
      "Retrying Note creation must not double-record Reflect.",
    );
    await user.click(
      screen.getByRole("button", { name: "Save Reflection Note" }),
    );

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Temporary Note storage outage.");
    expect(recordedClientEventIds).toHaveLength(1);
    expect(attemptedSlugs).toHaveLength(2);
    expect(attemptedSlugs[1]).not.toBe(attemptedSlugs[0]);

    await user.click(
      screen.getByRole("button", { name: "Save Reflection Note" }),
    );
    await screen.findByText("1 reviewed so far");
    expect(screen.queryByText(/Session complete/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy();
    expect(recordedClientEventIds).toHaveLength(1);
    expect(noteCreateAttempts).toBe(3);
  });

  test("excludes rejected offline review events from plan pruning and surfaces them for dismissal", async () => {
    const user = userEvent.setup();
    const plan = makePlan();
    const rejectedEvent: ReviewEventInput = {
      mode: "recall",
      clientEventId: createClientEventId(),
      cardId: CARD_1,
      rating: 3,
      reviewedAt: "2026-12-01T12:00:00.000Z",
    };

    const filteredWithRejected = applyQueuedEventsToPlan(plan, [
      {
        clientEventId: rejectedEvent.clientEventId,
        spaceId: SPACE_A,
        event: rejectedEvent,
        createdAt: rejectedEvent.reviewedAt,
        status: "error",
        errorMessage: "Learning enrolment is paused.",
      },
    ]);
    expect(filteredWithRejected.recall.map((c) => c.cardId)).toEqual([CARD_1]);
    expect(filteredWithRejected.totalDueRecall).toBe(1);

    await ensureOfflineSpace(SPACE_A, OWNER_A);
    await enqueueOfflineReviewEvent({ spaceId: SPACE_A, event: rejectedEvent });
    await flushOfflineReviewQueue({
      spaceId: SPACE_A,
      pushSyncOps: async (ops) => ({
        results: ops.map((op) => ({
          clientOpId: op.clientOpId,
          status: "rejected" as const,
          reason: "not_enrolled",
          message: "Learning enrolment is paused.",
        })),
      }),
    });

    const mockFetch = async (input: RequestInfo | URL): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_A,
          ownerId: OWNER_A,
          name: "Pilot Space",
          inboxSlug: "0123456789",
          plan: "pro",
          createdAt: "2026-11-01T00:00:00.000Z",
        });
      }
      if (url.includes("/trpc/review.daily")) {
        return trpcOk(makePlan());
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      return trpcOk({});
    };
    globalThis.fetch = mockFetch as typeof fetch;

    const { default: DailyRecallPage } =
      await import("@/app/(portal)/review/page");
    render(<DailyRecallPage />);

    await screen.findByText(/Learning enrolment is paused/i);
    await user.click(screen.getByRole("tab", { name: /Recall/i }));
    await screen.findByRole("button", { name: /Reveal Answer/i });

    await user.click(screen.getByRole("button", { name: /Dismiss failed/i }));
    await waitFor(async () => {
      expect(await listOfflineReviewEvents(SPACE_A)).toEqual([]);
    });
  });

  test("preserves an accepted Recall grade when the reader switches review mode tabs while submission is pending", async () => {
    const user = userEvent.setup();
    let resolveRecordRequest: ((res: Response) => void) | null = null;

    const mockFetch = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_A,
          ownerId: OWNER_A,
          name: "Pilot Space",
          inboxSlug: "0123456789",
          plan: "pro",
          createdAt: "2026-11-01T00:00:00.000Z",
        });
      }
      if (url.includes("/trpc/review.daily")) {
        return trpcOk(makePlan());
      }
      if (url.includes("/trpc/review.recordEvents")) {
        const parsed = readTrpcInput(url, init) as {
          events: readonly { clientEventId: string }[];
        };
        return new Promise<Response>((resolve) => {
          resolveRecordRequest = () =>
            resolve(
              trpcOk({
                outcomes: parsed.events.map((ev) => ({
                  clientEventId: ev.clientEventId,
                  status: "recorded",
                  eventId: "88888888-8888-4888-8888-888888888890",
                })),
              }),
            );
        });
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      return trpcOk({});
    };
    globalThis.fetch = mockFetch as typeof fetch;

    const { default: DailyRecallPage } =
      await import("@/app/(portal)/review/page");
    render(<DailyRecallPage />);

    await screen.findByText("Spaced retrieval builds durable memory traces.");
    await user.click(screen.getByRole("tab", { name: /Recall/i }));
    await user.click(
      await screen.findByRole("button", { name: /Reveal Answer/i }),
    );
    await user.click(screen.getByRole("button", { name: /Good/i }));

    await waitFor(() => {
      expect(resolveRecordRequest).not.toBeNull();
    });

    await user.click(screen.getByRole("tab", { name: /Reflect/i }));
    await screen.findByRole("textbox", { name: "Reflection answer" });

    await act(async () => {
      resolveRecordRequest?.(new Response());
    });

    await user.click(screen.getByRole("tab", { name: /Recall/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: /Reveal Answer/i }),
      ).toBeNull();
      expect(screen.getByText("1 reviewed so far")).toBeTruthy();
      expect(screen.queryByText(/Session complete/i)).toBeNull();
      expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy();
    });
  });

  test("does not repopulate offline review cache or UI when sign-out clears storage while initial load is in flight", async () => {
    let resolveProjects: ((res: Response) => void) | null = null;
    let spaceMeResolved = false;
    let reviewDailyResolved = false;

    const mockFetch = async (input: RequestInfo | URL): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/trpc/space.me")) {
        spaceMeResolved = true;
        return trpcOk({
          id: SPACE_A,
          ownerId: OWNER_A,
          name: "Pilot Space",
          inboxSlug: "0123456789",
          plan: "pro",
          createdAt: "2026-11-01T00:00:00.000Z",
        });
      }
      if (url.includes("/trpc/review.daily")) {
        reviewDailyResolved = true;
        return trpcOk(makePlan());
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/projects.list")) {
        return new Promise<Response>((resolve) => {
          resolveProjects = resolve;
        });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      return trpcOk({});
    };
    globalThis.fetch = mockFetch as typeof fetch;

    const { default: DailyRecallPage } =
      await import("@/app/(portal)/review/page");
    render(<DailyRecallPage />);

    await waitFor(() => {
      expect(spaceMeResolved).toBe(true);
      expect(reviewDailyResolved).toBe(true);
      expect(resolveProjects).not.toBeNull();
    });

    await act(async () => {
      await clearOfflineStore();
    });

    await act(async () => {
      resolveProjects?.(trpcOk({ projects: [] }));
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(await readOfflineStoreSpaceId()).toBeNull();
    expect(await readCachedDailyReviewPlan({ spaceId: SPACE_A })).toBeNull();
    expect(await readOfflineStoreSpaceId()).toBeNull();
    expect(
      screen.queryByText("Spaced retrieval builds durable memory traces."),
    ).toBeNull();
  });

  test("aborts Reflect Note creation when sign-out or account switch occurs while review.recordEvents is pending", async () => {
    const user = userEvent.setup();
    let resolveRecordEvents: (() => void) | null = null;
    let noteCreateCalls = 0;

    const mockFetch = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_A,
          ownerId: OWNER_A,
          name: "Pilot Space",
          inboxSlug: "0123456789",
          plan: "pro",
          createdAt: "2026-11-01T00:00:00.000Z",
        });
      }
      if (url.includes("/trpc/review.daily")) {
        return trpcOk(makePlan());
      }
      if (url.includes("/trpc/review.recordEvents")) {
        const parsed = readTrpcInput(url, init) as {
          events: readonly { clientEventId: string }[];
        };
        return new Promise<Response>((resolve) => {
          resolveRecordEvents = () =>
            resolve(
              trpcOk({
                outcomes: parsed.events.map((ev) => ({
                  clientEventId: ev.clientEventId,
                  status: "recorded",
                  eventId: "88888888-8888-4888-8888-888888888895",
                })),
              }),
            );
        });
      }
      if (url.includes("/trpc/notes.create")) {
        noteCreateCalls += 1;
        return trpcOk({
          note: {
            id: "99999999-9999-4999-8999-999999999995",
            spaceId: SPACE_A,
            title: "Leaked Reflection",
            slug: "leaked-reflection",
            bodyMarkdown: "Private Account A reflection.",
            syncSeq: 1,
            syncXid: 1,
            createdAt: "2026-12-01T12:00:00.000Z",
            updatedAt: "2026-12-01T12:00:00.000Z",
          },
          outgoingLinks: [],
          backlinks: [],
        });
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      return trpcOk({});
    };
    globalThis.fetch = mockFetch as typeof fetch;

    const { default: DailyRecallPage } =
      await import("@/app/(portal)/review/page");
    render(<DailyRecallPage />);

    await screen.findByText("Spaced retrieval builds durable memory traces.");
    await user.click(screen.getByRole("tab", { name: /Reflect/i }));
    const reflectionBox = await screen.findByRole("textbox", {
      name: "Reflection answer",
    });
    await user.type(reflectionBox, "Private Account A reflection.");
    await user.click(
      screen.getByRole("button", { name: "Save Reflection Note" }),
    );

    await waitFor(() => {
      expect(resolveRecordEvents).not.toBeNull();
    });

    await act(async () => {
      await clearOfflineStore();
    });

    await act(async () => {
      resolveRecordEvents?.();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(noteCreateCalls).toBe(0);
    expect(await readOfflineStoreSpaceId()).toBeNull();
    expect(screen.queryByText(/Session complete/i)).toBeNull();
  });

  test("stops slug-conflict retry and owner-bound API calls when browser auth switches to another account", async () => {
    const OWNER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    let currentOwnerId = OWNER_A;
    let noteCreateCalls = 0;

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/trpc/review.recordEvents")) {
        const parsed = readTrpcInput(url, init) as {
          events: readonly { clientEventId: string }[];
        };
        return trpcOk({
          outcomes: parsed.events.map((ev) => ({
            clientEventId: ev.clientEventId,
            status: "recorded",
            eventId: "88888888-8888-4888-8888-888888888896",
          })),
        });
      }
      if (url.includes("/trpc/notes.create")) {
        noteCreateCalls += 1;
        currentOwnerId = OWNER_B;
        return new Response(
          JSON.stringify({
            error: {
              json: {
                message: "A Note with this slug already exists.",
                code: -32009,
                data: { code: "CONFLICT", httpStatus: 409 },
              },
            },
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
      }
      return trpcOk({});
    }) as typeof fetch;

    await ensureOfflineSpace(SPACE_A, OWNER_A);
    const plan = makePlan();
    const reflectItem = plan.reflect[0];
    if (reflectItem === undefined) {
      throw new Error("Expected reflect item");
    }

    await expect(
      submitReflectWithCitation({
        spaceId: SPACE_A,
        ownerId: OWNER_A,
        item: reflectItem,
        title: "Account A Reflection",
        bodyMarkdown: "Private synthesis.",
        expectedGeneration: getOfflineStoreGeneration(),
        readSessionIdentity: async () => ({
          kind: "authenticated",
          userId: currentOwnerId,
        }),
      }),
    ).rejects.toBeInstanceOf(OfflineStoreStaleGenerationError);

    expect(noteCreateCalls).toBe(1);
    expect(await readOfflineStoreSpaceId()).toBeNull();

    let ownerBoundFetchCalls = 0;
    const ownerBoundClient = createApiClient({
      expectedOwnerId: OWNER_A,
      readBrowserSession: async () => ({
        accessToken: "jwt-account-b",
        userId: OWNER_B,
      }),
      fetchFn: async () => {
        ownerBoundFetchCalls += 1;
        return trpcOk({});
      },
    });
    let caughtError: unknown = null;
    try {
      await createNote(ownerBoundClient, {
        title: "Must Not Leak",
        slug: "must-not-leak",
        bodyMarkdown: "Account A body.",
      });
    } catch (err) {
      caughtError = err;
    }
    expect(caughtError).toBeInstanceOf(ApiClientError);
    expect(
      caughtError instanceof ApiClientError ? caughtError.status : null,
    ).toBe(401);
    expect(
      caughtError instanceof ApiClientError ? caughtError.reason : null,
    ).toBe("owner_changed");
    expect(ownerBoundFetchCalls).toBe(0);
  });

  test("preserves unfinished Reflection title and answer across modes and source navigation and clears them on sign-out [control:reflect-source-draft]", async () => {
    const user = userEvent.setup();
    const writes: string[] = [];
    let seed = makePlan().seed;
    globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_A,
          ownerId: OWNER_A,
          name: "Pilot Space",
          inboxSlug: "0123456789",
          plan: "pro",
          createdAt: "2026-11-01T00:00:00.000Z",
        });
      }
      if (url.includes("/trpc/review.daily")) {
        return trpcOk({ ...makePlan(), seed });
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      if (
        url.includes("/trpc/review.recordEvents") ||
        url.includes("/trpc/notes.create")
      )
        writes.push(url);
      return trpcOk({});
    }) as typeof fetch;

    const { default: DailyRecallPage } =
      await import("@/app/(portal)/review/page");
    const { ReaderReturnProvider } =
      await import("@/components/reader/reader-return");
    testNavigation.pathname = "/review";
    const review = (
      <ReaderReturnProvider>
        <DailyRecallPage />
      </ReaderReturnProvider>
    );
    const view = render(review);
    async function visitSource() {
      const link = screen.getByRole("link", { name: /Make It Stick/ });
      expect(link.getAttribute("href")).toBe(
        `/highlights/${HIGHLIGHT_1}?from=%2Freview`,
      );
      link.addEventListener("click", (event) => event.preventDefault());
      await user.click(link);
      testNavigation.pathname = "/highlights/" + HIGHLIGHT_1;
      view.rerender(<ReaderReturnProvider>Passage</ReaderReturnProvider>);
      testNavigation.pathname = "/review";
      view.rerender(review);
      await screen.findByRole("textbox", { name: "Reflection Note title" });
    }

    await screen.findByText("Spaced retrieval builds durable memory traces.");
    await user.click(screen.getByRole("tab", { name: /Reflect/i }));

    const titleInput = (await screen.findByRole("textbox", {
      name: "Reflection Note title",
    })) as HTMLInputElement;
    const answerBox = screen.getByRole("textbox", {
      name: "Reflection answer",
    });

    await user.clear(titleInput);
    await user.type(titleInput, "My Preserved Reflection");
    await user.click(answerBox);
    await user.type(answerBox, "Draft synthesis across modes.", {
      skipClick: true,
    });

    await user.click(screen.getByRole("tab", { name: /Recall/i }));
    await screen.findByRole("button", { name: /Reveal Answer/i });

    await user.click(screen.getByRole("tab", { name: /Reflect/i }));
    const restoredTitle = (await screen.findByRole("textbox", {
      name: "Reflection Note title",
    })) as HTMLInputElement;
    const restoredAnswer = screen.getByRole("textbox", {
      name: "Reflection answer",
    });

    expect(restoredTitle.value).toBe("My Preserved Reflection");
    expect(restoredAnswer.textContent).toBe("Draft synthesis across modes.");

    await visitSource();
    expect(screen.getByDisplayValue("My Preserved Reflection")).toBeTruthy();
    expect(
      screen.getByRole("textbox", { name: "Reflection answer" }).textContent,
    ).toBe("Draft synthesis across modes.");
    expect(writes).toEqual([]);

    seed += 1;
    await visitSource();
    expect(screen.queryByDisplayValue("My Preserved Reflection")).toBeNull();
    expect(
      screen.getByRole("textbox", { name: "Reflection answer" }).textContent,
    ).toBe("");
    const nextTitle = screen.getByRole("textbox", {
      name: "Reflection Note title",
    });
    await user.clear(nextTitle);
    await user.type(nextTitle, "My Preserved Reflection");
    expect(screen.getByDisplayValue("My Preserved Reflection")).toBeTruthy();
    await act(async () => {
      await clearOfflineStore();
    });
    expect(screen.queryByDisplayValue("My Preserved Reflection")).toBeNull();
  });

  test("preserves the Reflect save lock across mode switches and completes cleanly without duplicate notes.create calls", async () => {
    const user = userEvent.setup();
    let resolveNoteCreate: (() => void) | null = null;
    let noteCreateCalls = 0;

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_A,
          ownerId: OWNER_A,
          name: "Pilot Space",
          inboxSlug: "0123456789",
          plan: "pro",
          createdAt: "2026-11-01T00:00:00.000Z",
        });
      }
      if (url.includes("/trpc/review.daily")) {
        return trpcOk(makePlan());
      }
      if (url.includes("/trpc/review.recordEvents")) {
        const parsed = readTrpcInput(url, init) as {
          events: readonly { clientEventId: string }[];
        };
        return trpcOk({
          outcomes: parsed.events.map((ev) => ({
            clientEventId: ev.clientEventId,
            status: "recorded",
            eventId: "88888888-8888-4888-8888-888888888897",
          })),
        });
      }
      if (url.includes("/trpc/notes.create")) {
        const parsed = readTrpcInput(url, init) as {
          title: string;
          slug: string;
          bodyMarkdown: string;
        };
        noteCreateCalls += 1;
        return new Promise<Response>((resolve) => {
          resolveNoteCreate = () =>
            resolve(
              trpcOk({
                note: {
                  id: "99999999-9999-4999-8999-999999999997",
                  spaceId: SPACE_A,
                  title: parsed.title,
                  slug: parsed.slug,
                  bodyMarkdown: parsed.bodyMarkdown,
                  syncSeq: 1,
                  syncXid: 1,
                  createdAt: "2026-12-01T12:00:00.000Z",
                  updatedAt: "2026-12-01T12:00:00.000Z",
                },
                outgoingLinks: [],
                backlinks: [],
              }),
            );
        });
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      return trpcOk({});
    }) as typeof fetch;

    const { default: DailyRecallPage } =
      await import("@/app/(portal)/review/page");
    render(<DailyRecallPage />);

    await screen.findByText("Spaced retrieval builds durable memory traces.");
    await user.click(screen.getByRole("tab", { name: /Reflect/i }));
    const answerBox = await screen.findByRole("textbox", {
      name: "Reflection answer",
    });
    await user.type(answerBox, "In-flight reflection save.");
    await user.click(
      screen.getByRole("button", { name: "Save Reflection Note" }),
    );

    await waitFor(() => {
      expect(resolveNoteCreate).not.toBeNull();
    });
    expect(noteCreateCalls).toBe(1);

    await user.click(screen.getByRole("tab", { name: /Recall/i }));
    await screen.findByRole("button", { name: /Reveal Answer/i });

    await user.click(screen.getByRole("tab", { name: /Reflect/i }));
    const savingButton = (await screen.findByRole("button", {
      name: /Saving/i,
    })) as HTMLButtonElement;
    expect(savingButton.disabled).toBe(true);
    await user.click(savingButton);
    expect(noteCreateCalls).toBe(1);

    await user.click(screen.getByRole("tab", { name: /Recall/i }));
    await act(async () => {
      resolveNoteCreate?.();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    await user.click(screen.getByRole("tab", { name: /Reflect/i }));
    await screen.findByText("1 reviewed so far");
    expect(screen.queryByText(/Session complete/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy();
    expect(noteCreateCalls).toBe(1);
  });

  test("serializes Refresh with pending Recall submissions and discards pre-grade Refresh responses started before grading", async () => {
    const user = userEvent.setup();
    let dailyCalls = 0;
    let resolveSecondDaily: (() => void) | null = null;
    let resolveRecordEvents: (() => void) | null = null;

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_A,
          ownerId: OWNER_A,
          name: "Pilot Space",
          inboxSlug: "0123456789",
          plan: "pro",
          createdAt: "2026-11-01T00:00:00.000Z",
        });
      }
      if (url.includes("/trpc/review.daily")) {
        dailyCalls += 1;
        if (dailyCalls === 1) {
          return trpcOk(makePlan());
        }
        return new Promise<Response>((resolve) => {
          resolveSecondDaily = () => resolve(trpcOk(makePlan()));
        });
      }
      if (url.includes("/trpc/review.recordEvents")) {
        const parsed = readTrpcInput(url, init) as {
          events: readonly { clientEventId: string }[];
        };
        return new Promise<Response>((resolve) => {
          resolveRecordEvents = () =>
            resolve(
              trpcOk({
                outcomes: parsed.events.map((ev) => ({
                  clientEventId: ev.clientEventId,
                  status: "recorded",
                  eventId: "88888888-8888-4888-8888-888888888898",
                })),
              }),
            );
        });
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      return trpcOk({});
    }) as typeof fetch;

    const { default: DailyRecallPage } =
      await import("@/app/(portal)/review/page");
    render(<DailyRecallPage />);

    await screen.findByText("Spaced retrieval builds durable memory traces.");
    await user.click(screen.getByRole("tab", { name: /Recall/i }));
    await user.click(
      await screen.findByRole("button", { name: /Reveal Answer/i }),
    );

    const refreshButton = screen.getByRole("button", {
      name: /Refresh/i,
    }) as HTMLButtonElement;
    await user.click(refreshButton);
    await waitFor(() => {
      expect(resolveSecondDaily).not.toBeNull();
    });

    await user.click(screen.getByRole("button", { name: /Good/i }));
    await waitFor(() => {
      expect(resolveRecordEvents).not.toBeNull();
    });
    expect(refreshButton.disabled).toBe(true);

    await act(async () => {
      resolveSecondDaily?.();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(screen.queryByRole("button", { name: /Reveal Answer/i })).toBeNull();

    await act(async () => {
      resolveRecordEvents?.();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    await screen.findByText("1 reviewed so far");
    expect(screen.queryByText(/Session complete/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Reveal Answer/i })).toBeNull();
  });
});

describe("Review session skip-undo and per-mode counts [control:b03-skip-undo-counts]", () => {
  test("Continue and Review skipped use the time of the action, including a day change", () => {
    const plan = makePlan();
    const state = applyReviewAction(createInitialReviewSessionState(0), {
      type: "load",
      plan,
      nowMs: 1,
    });
    const more = applyReviewAction(state, { type: "more", plan, nowMs: 2 });
    expect(more.itemStartedAtMs).toBe(2);
    expect(
      applyReviewAction(more, { type: "revisit", nowMs: 3 }).itemStartedAtMs,
    ).toBe(3);
    expect(
      applyReviewAction(more, {
        type: "more",
        plan: { ...plan, seed: plan.seed + 1 },
        nowMs: 4,
      }).itemStartedAtMs,
    ).toBe(4);
  });

  test("Continue clears stale Undo when the same card has another due time", () => {
    const plan = makePlan();
    const loaded = applyReviewAction(createInitialReviewSessionState(0), {
      type: "load",
      plan,
      modeFilter: "recall",
    });
    const first = selectCurrentReviewItem(loaded);
    if (!first) throw new Error("Missing first question");
    const skipped = applyReviewAction(loaded, {
      type: "skip_current",
      key: first.key,
    });
    const dueAt = "2026-12-01T08:15:00.000Z";
    const next = applyReviewAction(skipped, {
      type: "more",
      plan: {
        ...plan,
        recall: plan.recall.map((card) => ({ ...card, dueAt })),
      },
      nowMs: 2,
    });
    expect(next.skippedKeys).toEqual([]);
    expect(next.lastSkippedKey).toBeNull();
    expect(next.skipToken).toBeGreaterThan(skipped.skipToken);
    expect(selectCurrentReviewItem(next)?.key).toBe(
      `recall:${CARD_1}:${dueAt}`,
    );
  });

  test("a skip and an unseen card both remain due after nine grades [control:review-remainder]", () => {
    const base = makePlan();
    const first = base.recall[0];
    if (!first) throw new Error("Expected a Recall Card");
    const plan = {
      ...base,
      totalDueRecall: 11,
      recall: Array.from({ length: 10 }, (_, n) => ({
        ...first,
        cardId: `44444444-4444-4444-8444-${String(n).padStart(12, "0")}`,
      })),
    };
    let state = applyReviewAction(createInitialReviewSessionState(1), {
      type: "load",
      plan,
      modeFilter: "recall",
    });
    for (let n = 0; n < 9; n++) {
      const current = selectCurrentReviewItem(state);
      if (current?.kind !== "recall") throw new Error("Expected Recall");
      state = applyReviewAction(state, { type: "reveal_recall" });
      state = applyReviewAction(state, {
        type: "complete_current",
        key: current.key,
        event: {
          mode: "recall",
          cardId: current.item.cardId,
          clientEventId: createClientEventId(),
          rating: 3,
          reviewedAt: "2026-12-01T08:01:00.000Z",
        },
      });
    }
    const next = selectCurrentReviewItem(state);
    if (!next) throw new Error("Expected final batch card");
    state = applyReviewAction(state, { type: "skip_current", key: next.key });
    expect(recallRemainder(state)).toEqual({ due: 2, unseen: 1, skipped: 1 });
    expect(selectCurrentReviewItem(state)).toBeNull();
    const refreshed = applyReviewAction(state, {
      type: "load",
      plan: { ...plan, recall: plan.recall.slice(-1), totalDueRecall: 2 },
    });
    expect(recallRemainder(refreshed)).toEqual({
      due: 2,
      unseen: 1,
      skipped: 0,
    });
  });

  test("restores the last skipped item on undo_skip and keeps exact per-mode counts", () => {
    const basePlan = makePlan();
    const extraRediscover = basePlan.rediscover[0];
    if (extraRediscover === undefined) {
      throw new Error("Expected rediscover item");
    }
    const plan: DailyReviewPlan = {
      ...basePlan,
      rediscover: [
        extraRediscover,
        {
          ...extraRediscover,
          subject: { kind: "highlight", highlightId: HIGHLIGHT_2 },
          text: "Interleaving strengthens discrimination across topics.",
        },
      ],
    };

    let state = createInitialReviewSessionState(1_000);
    state = applyReviewAction(state, { type: "load", plan, nowMs: 1_000 });

    expect(countRemainingByMode(state)).toEqual({
      all: 4,
      rediscover: 2,
      recall: 1,
      reflect: 1,
    });
    expect(countRemainingForMode(state)).toBe(4);
    expect(countRemainingForMode(state, "recall")).toBe(1);

    state = applyReviewAction(state, {
      type: "set_mode",
      mode: "recall",
      nowMs: 1_500,
    });
    expect(countRemainingForMode(state)).toBe(1);

    const recallItem = selectCurrentReviewItem(state);
    if (recallItem === null) throw new Error("Expected recall item");

    state = applyReviewAction(state, {
      type: "skip_current",
      key: recallItem.key,
      nowMs: 2_000,
    });
    expect(state.completedCount).toBe(0);
    expect(state.lastSkippedKey).toBe(recallItem.key);
    expect(countRemainingForMode(state)).toBe(0);
    expect(countRemainingByMode(state).all).toBe(3);

    const tokenBeforeUndo = state.skipToken;
    state = applyReviewAction(state, {
      type: "undo_skip",
      key: recallItem.key,
      skipToken: tokenBeforeUndo,
      nowMs: 2_500,
    });
    expect(state.lastSkippedKey).toBeNull();
    expect(selectCurrentReviewItem(state)?.key).toBe(recallItem.key);
    expect(countRemainingForMode(state)).toBe(1);
    expect(countRemainingByMode(state).all).toBe(4);

    const replayUndo = applyReviewAction(state, {
      type: "undo_skip",
      key: recallItem.key,
      skipToken: tokenBeforeUndo,
      nowMs: 2_600,
    });
    expect(replayUndo).toBe(state);
  });

  test("invalidates skip undo after reset, reload, or completion", () => {
    const plan = makePlan();
    let state = applyReviewAction(createInitialReviewSessionState(1_000), {
      type: "load",
      plan,
      nowMs: 1_000,
    });

    const first = selectCurrentReviewItem(state);
    if (first === null) throw new Error("Expected first item");

    state = applyReviewAction(state, {
      type: "skip_current",
      key: first.key,
      nowMs: 2_000,
    });
    const staleResetToken = state.skipToken;

    const afterReset = applyReviewAction(state, {
      type: "reset",
      nowMs: 3_000,
    });
    expect(afterReset.lastSkippedKey).toBeNull();
    expect(afterReset.skipToken).toBeGreaterThan(staleResetToken);

    const reloaded = applyReviewAction(afterReset, {
      type: "load",
      plan,
      nowMs: 3_100,
    });
    const skippedAgain = applyReviewAction(reloaded, {
      type: "skip_current",
      key: first.key,
      nowMs: 3_200,
    });
    const staleAfterResetUndo = applyReviewAction(skippedAgain, {
      type: "undo_skip",
      key: first.key,
      skipToken: staleResetToken,
      nowMs: 3_300,
    });
    expect(staleAfterResetUndo).toBe(skippedAgain);
    expect(staleAfterResetUndo.skippedKeys).toContain(first.key);

    const afterReload = applyReviewAction(skippedAgain, {
      type: "load",
      plan,
      nowMs: 3_400,
    });
    expect(afterReload.lastSkippedKey).toBeNull();
    expect(
      applyReviewAction(afterReload, {
        type: "undo_skip",
        key: first.key,
        skipToken: skippedAgain.skipToken,
        nowMs: 3_500,
      }),
    ).toBe(afterReload);

    const skippedBeforeComplete = applyReviewAction(afterReload, {
      type: "skip_current",
      key: first.key,
      nowMs: 4_000,
    });
    const skipTokenBeforeComplete = skippedBeforeComplete.skipToken;
    const revealedRecall = applyReviewAction(skippedBeforeComplete, {
      type: "reveal_recall",
    });
    const recallItem = selectCurrentReviewItem(revealedRecall);
    if (recallItem === null) throw new Error("Expected recall item");

    const afterComplete = applyReviewAction(revealedRecall, {
      type: "complete_current",
      key: recallItem.key,
      event: {
        mode: "recall",
        clientEventId: createClientEventId(),
        cardId: CARD_1,
        rating: 3,
        reviewedAt: "2026-12-01T12:01:00.000Z",
      },
      nowMs: 4_500,
    });
    expect(afterComplete.lastSkippedKey).toBeNull();
    expect(
      applyReviewAction(afterComplete, {
        type: "undo_skip",
        key: first.key,
        skipToken: skipTokenBeforeComplete,
        nowMs: 4_600,
      }),
    ).toBe(afterComplete);
    expect(afterComplete.skippedKeys).toContain(first.key);
  });

  test("satisfies left and right identity laws for no-op applyReviewAction commands", () => {
    const plan = makePlan();
    const loaded = applyReviewAction(createInitialReviewSessionState(1_000), {
      type: "load",
      plan,
      nowMs: 1_000,
    });
    const first = selectCurrentReviewItem(loaded);
    if (first === null) throw new Error("Expected first review item");

    const idCommand = { type: "set_mode", mode: loaded.modeFilter } as const;
    const afterIdBeforeSkip = applyReviewAction(loaded, idCommand);
    expect(afterIdBeforeSkip).toBe(loaded);

    const skippedAfterId = applyReviewAction(afterIdBeforeSkip, {
      type: "skip_current",
      key: first.key,
      nowMs: 1_500,
    });
    const skippedDirect = applyReviewAction(loaded, {
      type: "skip_current",
      key: first.key,
      nowMs: 1_500,
    });
    expect(skippedAfterId).toEqual(skippedDirect);

    const afterIdAfterSkip = applyReviewAction(skippedDirect, {
      type: "set_mode",
      mode: skippedDirect.modeFilter,
    });
    expect(afterIdAfterSkip).toBe(skippedDirect);
    expect(
      applyReviewAction(skippedDirect, {
        type: "undo_skip",
        key: "unknown-key",
        skipToken: skippedDirect.skipToken,
      }),
    ).toBe(skippedDirect);
  });
});

describe("Offline Reflect draft links and deleted-target recovery [control:b03-reflect-autolink]", () => {
  beforeEach(async () => {
    resetDefaultOfflineStoreForTests(createOfflineStore({ indexedDB: null }));
    await clearOfflineStore();
  });

  afterEach(async () => {
    cleanup();
    globalThis.fetch = originalFetch;
    await clearOfflineStore();
    resetDefaultOfflineStoreForTests(null);
  });

  test("persists links on OfflineNoteDraftSchema and forwards links during flushOfflineNoteDrafts", async () => {
    await ensureOfflineSpace(SPACE_A, OWNER_A);
    const sourceLink = {
      toType: "highlight" as const,
      toId: HIGHLIGHT_1,
      relation: "supports" as const,
    };

    const saved = await saveOfflineNoteDraft({
      spaceId: SPACE_A,
      title: "Spacing reflection",
      slug: "spacing-reflection",
      bodyMarkdown: `My reflection.\n\n[Source](almetia://highlight/${HIGHLIGHT_1}?rel=supports)`,
      links: [sourceLink],
    });
    expect(OfflineNoteDraftSchema.parse(saved).links).toEqual([sourceLink]);

    const pushedOps: SyncPushOpInput[] = [];
    const result = await flushOfflineNoteDrafts({
      spaceId: SPACE_A,
      pushSyncOps: async (ops) => {
        for (const op of ops) {
          pushedOps.push(op);
        }
        return {
          results: ops.map((op) => ({
            clientOpId: op.clientOpId,
            status: "applied" as const,
            entityId: "99999999-9999-4999-8999-999999999901",
          })),
        };
      },
    });

    expect(result.flushedCount).toBe(1);
    expect(result.errorCount).toBe(0);
    expect(pushedOps).toHaveLength(1);
    const firstOp = pushedOps[0];
    expect(firstOp?.kind).toBe("note.upsert");
    if (firstOp?.kind === "note.upsert") {
      expect(firstOp.links).toEqual([sourceLink]);
    }
    expect(await listOfflineNoteDrafts(SPACE_A)).toEqual([]);
  });

  test("recovers without losing Reflection text when a linked target was deleted before offline flush", async () => {
    await ensureOfflineSpace(SPACE_A, OWNER_A);
    const otherNoteId = "77777777-7777-4777-8777-777777777701";
    const sourceLink = {
      toType: "highlight" as const,
      toId: HIGHLIGHT_1,
      relation: "supports" as const,
    };

    await saveOfflineNoteDraft({
      spaceId: SPACE_A,
      title: "Deleted highlight reflection",
      slug: "deleted-highlight-reflection",
      bodyMarkdown: `Spaced retrieval connects to [Memory Palace](almetia://note/${otherNoteId}).\n\n[Source](almetia://highlight/${HIGHLIGHT_1}?rel=supports)`,
      links: [sourceLink],
    });

    const attempts: {
      readonly clientOpId: string;
      readonly bodyMarkdown: string;
      readonly links: readonly unknown[] | undefined;
    }[] = [];

    const result = await flushOfflineNoteDrafts({
      spaceId: SPACE_A,
      pushSyncOps: async (ops) => ({
        results: ops.map((op) => {
          if (op.kind !== "note.upsert") {
            return { clientOpId: op.clientOpId, status: "applied" as const };
          }
          const bodyMarkdown = op.bodyMarkdown ?? "";
          attempts.push({
            clientOpId: op.clientOpId,
            bodyMarkdown,
            links: op.links,
          });
          const refs = parseNoteReferences(bodyMarkdown);
          const citesDeletedHighlight =
            refs.some(
              (ref) => ref.toType === "highlight" && ref.toId === HIGHLIGHT_1,
            ) ||
            (op.links ?? []).some(
              (link) =>
                link.toType === "highlight" && link.toId === HIGHLIGHT_1,
            );
          if (citesDeletedHighlight) {
            return {
              clientOpId: op.clientOpId,
              status: "rejected" as const,
              reason: "not_found",
              message: "Linked target not found in this Space",
            };
          }
          return {
            clientOpId: op.clientOpId,
            status: "applied" as const,
            entityId: "99999999-9999-4999-8999-999999999902",
          };
        }),
      }),
    });

    expect(attempts).toHaveLength(2);
    expect(attempts[1]?.clientOpId).not.toBe(attempts[0]?.clientOpId);
    expect(attempts[1]?.links).toBeUndefined();
    expect(attempts[1]?.bodyMarkdown).toContain(
      `Spaced retrieval connects to [Memory Palace](almetia://note/${otherNoteId}).`,
    );
    expect(attempts[1]?.bodyMarkdown).not.toContain(HIGHLIGHT_1);
    expect(result.flushedCount).toBe(1);
    expect(result.errorCount).toBe(0);
    expect(result.appliedNotes[0]?.bodyMarkdown).toBe(
      attempts[1]?.bodyMarkdown,
    );
    expect(await listOfflineNoteDrafts(SPACE_A)).toEqual([]);
  });

  test("falls back to stripping all broken inline mentions when both source Highlight and inline target were deleted", async () => {
    await ensureOfflineSpace(SPACE_A, OWNER_A);
    const deletedNoteId = "77777777-7777-4777-8777-777777777702";
    await saveOfflineNoteDraft({
      spaceId: SPACE_A,
      title: "Two deleted targets reflection",
      slug: "two-deleted-targets-reflection",
      bodyMarkdown: `Builds on [Removed Concept](almetia://note/${deletedNoteId}).\n\n[Source](almetia://highlight/${HIGHLIGHT_1}?rel=supports)`,
      links: [{ toType: "highlight", toId: HIGHLIGHT_1, relation: "supports" }],
    });

    const attempts: string[] = [];
    const result = await flushOfflineNoteDrafts({
      spaceId: SPACE_A,
      pushSyncOps: async (ops) => ({
        results: ops.map((op) => {
          if (op.kind !== "note.upsert") {
            return { clientOpId: op.clientOpId, status: "applied" as const };
          }
          const bodyMarkdown = op.bodyMarkdown ?? "";
          attempts.push(bodyMarkdown);
          if (
            parseNoteReferences(bodyMarkdown).length > 0 ||
            (op.links?.length ?? 0) > 0
          ) {
            return {
              clientOpId: op.clientOpId,
              status: "rejected" as const,
              reason: "not_found",
              message: "Linked target not found in this Space",
            };
          }
          return {
            clientOpId: op.clientOpId,
            status: "applied" as const,
            entityId: "99999999-9999-4999-8999-999999999903",
          };
        }),
      }),
    });

    expect(attempts).toHaveLength(4);
    expect(attempts[3]).toBe("Builds on Removed Concept.");
    expect(result.flushedCount).toBe(1);
    expect(result.errorCount).toBe(0);
    expect(await listOfflineNoteDrafts(SPACE_A)).toEqual([]);
  });

  test("does not strip links when an existing Note update fails because the Note itself was deleted", async () => {
    await ensureOfflineSpace(SPACE_A, OWNER_A);
    await saveOfflineNoteDraft({
      spaceId: SPACE_A,
      noteId: "88888888-8888-4888-8888-888888888801",
      title: "Deleted note update",
      slug: "deleted-note-update",
      bodyMarkdown: `Body citing [Source](almetia://highlight/${HIGHLIGHT_1}?rel=supports)`,
      links: [{ toType: "highlight", toId: HIGHLIGHT_1, relation: "supports" }],
    });

    let pushCalls = 0;
    const result = await flushOfflineNoteDrafts({
      spaceId: SPACE_A,
      pushSyncOps: async (ops) => {
        pushCalls += 1;
        return {
          results: ops.map((op) => ({
            clientOpId: op.clientOpId,
            status: "rejected" as const,
            reason: "not_found",
            message: "Note not found",
          })),
        };
      },
    });

    expect(pushCalls).toBe(1);
    expect(result.flushedCount).toBe(0);
    expect(result.errorCount).toBe(1);
    const drafts = await listOfflineNoteDrafts(SPACE_A);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.status).toBe("error");
  });

  test("does not strip links from an existing Note edit when a linked target was deleted", async () => {
    await ensureOfflineSpace(SPACE_A, OWNER_A);
    const healthyDocId = "77777777-7777-4777-8777-777777777710";
    const originalBody = `See [Reference](almetia://document/${healthyDocId}) and [Deleted](almetia://highlight/${HIGHLIGHT_1}).`;
    await saveOfflineNoteDraft({
      spaceId: SPACE_A,
      noteId: "88888888-8888-4888-8888-888888888802",
      title: "Existing Note with broken link",
      slug: "existing-note-broken-link",
      bodyMarkdown: originalBody,
    });

    let pushCalls = 0;
    const result = await flushOfflineNoteDrafts({
      spaceId: SPACE_A,
      pushSyncOps: async (ops) => {
        pushCalls += 1;
        return {
          results: ops.map((op) => ({
            clientOpId: op.clientOpId,
            status: "rejected" as const,
            reason: "not_found",
            message: "Linked target not found in this Space",
          })),
        };
      },
    });

    expect(pushCalls).toBe(1);
    expect(result.flushedCount).toBe(0);
    expect(result.errorCount).toBe(1);
    const drafts = await listOfflineNoteDrafts(SPACE_A);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.status).toBe("error");
    expect(drafts[0]?.bodyMarkdown).toBe(originalBody);
  });

  test("preserves the healthy Reflect source link when only a secondary inline mention was deleted", async () => {
    await ensureOfflineSpace(SPACE_A, OWNER_A);
    const deletedNoteId = "77777777-7777-4777-8777-777777777709";
    const sourceLink = {
      toType: "highlight" as const,
      toId: HIGHLIGHT_1,
      relation: "supports" as const,
    };

    await saveOfflineNoteDraft({
      spaceId: SPACE_A,
      title: "Healthy source with deleted mention",
      slug: "healthy-source-deleted-mention",
      bodyMarkdown: `Paragraph 1.\n\n\nMentions [Deleted Note](almetia://note/${deletedNoteId}).\n\n[Source](almetia://highlight/${HIGHLIGHT_1}?rel=supports)`,
      links: [sourceLink],
    });

    const appliedPayloads: {
      readonly bodyMarkdown: string;
      readonly links: readonly unknown[] | undefined;
    }[] = [];

    const result = await flushOfflineNoteDrafts({
      spaceId: SPACE_A,
      pushSyncOps: async (ops) => ({
        results: ops.map((op) => {
          if (op.kind !== "note.upsert") {
            return { clientOpId: op.clientOpId, status: "applied" as const };
          }
          const bodyMarkdown = op.bodyMarkdown ?? "";
          const citesDeletedNote = parseNoteReferences(bodyMarkdown).some(
            (ref) => ref.toType === "note" && ref.toId === deletedNoteId,
          );
          if (citesDeletedNote) {
            return {
              clientOpId: op.clientOpId,
              status: "rejected" as const,
              reason: "not_found",
              message: "Linked target not found in this Space",
            };
          }
          appliedPayloads.push({ bodyMarkdown, links: op.links });
          return {
            clientOpId: op.clientOpId,
            status: "applied" as const,
            entityId: "99999999-9999-4999-8999-999999999904",
          };
        }),
      }),
    });

    expect(result.flushedCount).toBe(1);
    expect(result.errorCount).toBe(0);
    expect(appliedPayloads).toHaveLength(1);
    expect(appliedPayloads[0]?.links).toEqual([sourceLink]);
    expect(appliedPayloads[0]?.bodyMarkdown).toBe(
      `Paragraph 1.\n\n\nMentions Deleted Note.\n\n[Source](almetia://highlight/${HIGHLIGHT_1}?rel=supports)`,
    );
  });

  test("persists a stable recovery clientOpId before retry push so lost retry responses replay idempotently", async () => {
    await ensureOfflineSpace(SPACE_A, OWNER_A);
    await saveOfflineNoteDraft({
      spaceId: SPACE_A,
      title: "Idempotent recovery reflection",
      slug: "idempotent-recovery-reflection",
      bodyMarkdown: `Preserved insight.\n\n[Source](almetia://highlight/${HIGHLIGHT_1}?rel=supports)`,
      links: [{ toType: "highlight", toId: HIGHLIGHT_1, relation: "supports" }],
    });

    const seenOpIds = new Set<string>();
    const retryOpIds: string[] = [];
    let shouldDropRetryResponse = true;

    await expect(
      flushOfflineNoteDrafts({
        spaceId: SPACE_A,
        pushSyncOps: async (ops) => {
          const results = ops.map((op) => {
            if (op.kind !== "note.upsert") {
              return { clientOpId: op.clientOpId, status: "applied" as const };
            }
            const bodyMarkdown = op.bodyMarkdown ?? "";
            const hasSource =
              parseNoteReferences(bodyMarkdown).length > 0 ||
              (op.links?.length ?? 0) > 0;
            if (hasSource) {
              return {
                clientOpId: op.clientOpId,
                status: "rejected" as const,
                reason: "not_found",
                message: "Linked target not found in this Space",
              };
            }
            retryOpIds.push(op.clientOpId);
            seenOpIds.add(op.clientOpId);
            return {
              clientOpId: op.clientOpId,
              status: "applied" as const,
              entityId: "99999999-9999-4999-8999-999999999905",
            };
          });
          if (retryOpIds.length > 0 && shouldDropRetryResponse) {
            shouldDropRetryResponse = false;
            throw new TypeError("Network response dropped after server commit");
          }
          return { results };
        },
      }),
    ).rejects.toThrow("Network response dropped");

    const secondFlush = await flushOfflineNoteDrafts({
      spaceId: SPACE_A,
      pushSyncOps: async (ops) => ({
        results: ops.map((op) => {
          if (op.kind !== "note.upsert") {
            return { clientOpId: op.clientOpId, status: "applied" as const };
          }
          retryOpIds.push(op.clientOpId);
          if (seenOpIds.has(op.clientOpId)) {
            return {
              clientOpId: op.clientOpId,
              status: "applied" as const,
              entityId: "99999999-9999-4999-8999-999999999905",
            };
          }
          return {
            clientOpId: op.clientOpId,
            status: "conflict" as const,
            reason: "slug_conflict",
            message: "Duplicate slug created under a new clientOpId",
          };
        }),
      }),
    });

    expect(retryOpIds).toHaveLength(2);
    expect(retryOpIds[1]).toBe(retryOpIds[0]);
    expect(secondFlush.flushedCount).toBe(1);
    expect(secondFlush.conflictCount).toBe(0);
    expect(await listOfflineNoteDrafts(SPACE_A)).toEqual([]);
  });

  test("saves Reflection Note without deleted source citation when review.recordEvents rejects with subject_not_found", async () => {
    await ensureOfflineSpace(SPACE_A, OWNER_A);
    const healthyNoteId = "77777777-7777-4777-8777-777777777721";
    const createdPayloads: {
      readonly bodyMarkdown: string;
      readonly links?: readonly unknown[];
    }[] = [];

    const createInputSchema = z.object({
      title: z.string(),
      slug: z.string(),
      bodyMarkdown: z.string(),
      links: z.array(z.unknown()).optional(),
    });
    const recordInputSchema = z.object({
      events: z.array(z.object({ clientEventId: z.string() })),
    });

    Reflect.set(
      globalThis,
      "fetch",
      async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/review.recordEvents")) {
          const parsed = recordInputSchema.parse(readTrpcInput(url, init));
          return trpcOk({
            outcomes: parsed.events.map((ev) => ({
              clientEventId: ev.clientEventId,
              status: "rejected",
              reason: "subject_not_found",
              message: "Learning subject not found",
            })),
          });
        }
        if (url.includes("/trpc/notes.create")) {
          const parsed = createInputSchema.parse(readTrpcInput(url, init));
          createdPayloads.push(parsed);
          return trpcOk({
            note: {
              id: "99999999-9999-4999-8999-999999999921",
              spaceId: SPACE_A,
              title: parsed.title,
              slug: parsed.slug,
              bodyMarkdown: parsed.bodyMarkdown,
              syncSeq: 1,
              syncXid: 1,
              createdAt: "2026-12-07T12:00:00.000Z",
              updatedAt: "2026-12-07T12:00:00.000Z",
            },
            outgoingLinks: [],
            backlinks: [],
          });
        }
        return trpcOk({});
      },
    );

    const saved = await submitReflectWithCitation({
      spaceId: SPACE_A,
      ownerId: OWNER_A,
      readSessionIdentity: async () => ({
        kind: "authenticated",
        userId: OWNER_A,
      }),
      item: {
        subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
        text: "Deleted before save",
        note: null,
        title: "Source Book",
        author: null,
        documentId: null,
        lastReflectedAt: null,
        createdAt: "2026-11-28T10:00:00.000Z",
      },
      title: "Deleted source reflection",
      bodyMarkdown: `Still connects to [Healthy Note](almetia://note/${healthyNoteId}).`,
    });

    expect(saved.mode).toBe("online");
    expect(saved.reviewEventStatus).toBe("skipped_subject_not_found");
    expect(createdPayloads).toHaveLength(1);
    expect(createdPayloads[0]?.links).toBeUndefined();
    expect(createdPayloads[0]?.bodyMarkdown).toBe(
      `Still connects to [Healthy Note](almetia://note/${healthyNoteId}).`,
    );
  });

  test("online submitReflectWithCitation preserves healthy source link when only a secondary mention is deleted", async () => {
    await ensureOfflineSpace(SPACE_A, OWNER_A);
    const deletedNoteId = "77777777-7777-4777-8777-777777777722";
    const createInputSchema = z.object({
      title: z.string(),
      slug: z.string(),
      bodyMarkdown: z.string(),
      links: z.array(z.unknown()).optional(),
    });
    const recordInputSchema = z.object({
      events: z.array(z.object({ clientEventId: z.string() })),
    });
    let savedBody = "";
    let savedLinks: readonly unknown[] | undefined;

    Reflect.set(
      globalThis,
      "fetch",
      async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/review.recordEvents")) {
          const parsed = recordInputSchema.parse(readTrpcInput(url, init));
          return trpcOk({
            outcomes: parsed.events.map((ev) => ({
              clientEventId: ev.clientEventId,
              status: "recorded",
              eventId: "88888888-8888-4888-8888-888888888822",
            })),
          });
        }
        if (url.includes("/trpc/notes.create")) {
          const parsed = createInputSchema.parse(readTrpcInput(url, init));
          const citesDeletedNote = parseNoteReferences(
            parsed.bodyMarkdown,
          ).some((ref) => ref.toType === "note" && ref.toId === deletedNoteId);
          if (citesDeletedNote) {
            return new Response(
              JSON.stringify({
                error: {
                  json: {
                    message: "Linked target not found in this Space",
                    code: -32004,
                    data: { code: "NOT_FOUND", httpStatus: 404 },
                  },
                },
              }),
              { status: 404, headers: { "content-type": "application/json" } },
            );
          }
          savedBody = parsed.bodyMarkdown;
          savedLinks = parsed.links;
          return trpcOk({
            note: {
              id: "99999999-9999-4999-8999-999999999922",
              spaceId: SPACE_A,
              title: parsed.title,
              slug: parsed.slug,
              bodyMarkdown: parsed.bodyMarkdown,
              syncSeq: 1,
              syncXid: 1,
              createdAt: "2026-12-07T12:00:00.000Z",
              updatedAt: "2026-12-07T12:00:00.000Z",
            },
            outgoingLinks: [],
            backlinks: [],
          });
        }
        return trpcOk({});
      },
    );

    const saved = await submitReflectWithCitation({
      spaceId: SPACE_A,
      ownerId: OWNER_A,
      readSessionIdentity: async () => ({
        kind: "authenticated",
        userId: OWNER_A,
      }),
      item: {
        subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
        text: "Healthy source highlight",
        note: null,
        title: "Source Book",
        author: null,
        documentId: null,
        lastReflectedAt: null,
        createdAt: "2026-11-28T10:00:00.000Z",
      },
      title: "Online mixed recovery",
      bodyMarkdown: `Links to [Gone Note](almetia://note/${deletedNoteId}).`,
    });

    expect(saved.mode).toBe("online");
    expect(savedLinks).toEqual([
      { toType: "highlight", toId: HIGHLIGHT_1, relation: "supports" },
    ]);
    expect(savedBody).toBe(
      `Links to Gone Note.\n\n[Source](almetia://highlight/${HIGHLIGHT_1}?rel=supports)`,
    );
  });

  test("rejects a full-length Reflection before calling review.recordEvents when the durable source citation exceeds NOTE_BODY_MAX_LENGTH", async () => {
    await ensureOfflineSpace(SPACE_A, OWNER_A);
    let fetchCalls = 0;
    Reflect.set(globalThis, "fetch", async () => {
      fetchCalls += 1;
      return trpcOk({});
    });

    await expect(
      submitReflectWithCitation({
        spaceId: SPACE_A,
        ownerId: OWNER_A,
        readSessionIdentity: async () => ({
          kind: "authenticated",
          userId: OWNER_A,
        }),
        item: {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: "Long body test",
          note: null,
          title: "Source Book",
          author: null,
          documentId: null,
          lastReflectedAt: null,
          createdAt: "2026-11-28T10:00:00.000Z",
        },
        title: "Near max length reflection",
        bodyMarkdown: "x".repeat(NOTE_BODY_MAX_LENGTH - 5),
      }),
    ).rejects.toThrow(/source citation/i);
    expect(fetchCalls).toBe(0);
  });

  test("inserts a canonical Note source citation for Note-subject Reflections", async () => {
    await ensureOfflineSpace(SPACE_A, OWNER_A);
    const sourceNoteId = "77777777-7777-4777-8777-777777777723";
    const createInputSchema = z.object({
      title: z.string(),
      slug: z.string(),
      bodyMarkdown: z.string(),
      links: z.array(z.unknown()).optional(),
    });
    const recordInputSchema = z.object({
      events: z.array(z.object({ clientEventId: z.string() })),
    });
    let savedBody = "";
    let savedLinks: readonly unknown[] | undefined;

    Reflect.set(
      globalThis,
      "fetch",
      async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/review.recordEvents")) {
          const parsed = recordInputSchema.parse(readTrpcInput(url, init));
          return trpcOk({
            outcomes: parsed.events.map((ev) => ({
              clientEventId: ev.clientEventId,
              status: "recorded",
              eventId: "88888888-8888-4888-8888-888888888823",
            })),
          });
        }
        if (url.includes("/trpc/notes.create")) {
          const parsed = createInputSchema.parse(readTrpcInput(url, init));
          savedBody = parsed.bodyMarkdown;
          savedLinks = parsed.links;
          return trpcOk({
            note: {
              id: "99999999-9999-4999-8999-999999999923",
              spaceId: SPACE_A,
              title: parsed.title,
              slug: parsed.slug,
              bodyMarkdown: parsed.bodyMarkdown,
              syncSeq: 1,
              syncXid: 1,
              createdAt: "2026-12-07T12:00:00.000Z",
              updatedAt: "2026-12-07T12:00:00.000Z",
            },
            outgoingLinks: [],
            backlinks: [],
          });
        }
        return trpcOk({});
      },
    );

    const saved = await submitReflectWithCitation({
      spaceId: SPACE_A,
      ownerId: OWNER_A,
      readSessionIdentity: async () => ({
        kind: "authenticated",
        userId: OWNER_A,
      }),
      item: {
        subject: { kind: "note", noteId: sourceNoteId },
        text: "Original evergreen note",
        note: null,
        title: "Evergreen Synthesis",
        author: null,
        documentId: null,
        lastReflectedAt: null,
        createdAt: "2026-11-28T10:00:00.000Z",
      },
      title: "Follow-up synthesis",
      bodyMarkdown: "Extends the earlier argument.",
    });

    expect(saved.mode).toBe("online");
    expect(savedLinks).toEqual([
      { toType: "note", toId: sourceNoteId, relation: "supports" },
    ]);
    expect(savedBody).toBe(
      `Extends the earlier argument.\n\n[Source](almetia://note/${sourceNoteId}?rel=supports)`,
    );
  });

  test("preserves Reflect recovery metadata when subject_not_found falls back offline and a secondary mention is also deleted", async () => {
    await ensureOfflineSpace(SPACE_A, OWNER_A);
    const deletedNoteId = "77777777-7777-4777-8777-777777777724";
    const recordInputSchema = z.object({
      events: z.array(z.object({ clientEventId: z.string() })),
    });

    Reflect.set(
      globalThis,
      "fetch",
      async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/review.recordEvents")) {
          const parsed = recordInputSchema.parse(readTrpcInput(url, init));
          return trpcOk({
            outcomes: parsed.events.map((ev) => ({
              clientEventId: ev.clientEventId,
              status: "rejected",
              reason: "subject_not_found",
              message: "Learning subject not found",
            })),
          });
        }
        if (url.includes("/trpc/notes.create")) {
          throw new TypeError("Failed to fetch");
        }
        return trpcOk({});
      },
    );

    const saved = await submitReflectWithCitation({
      spaceId: SPACE_A,
      ownerId: OWNER_A,
      readSessionIdentity: async () => ({
        kind: "authenticated",
        userId: OWNER_A,
      }),
      item: {
        subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
        text: "Deleted source highlight",
        note: null,
        title: "Source Book",
        author: null,
        documentId: null,
        lastReflectedAt: null,
        createdAt: "2026-11-28T10:00:00.000Z",
      },
      title: "Offline after subject_not_found",
      bodyMarkdown: `Cites [Also Deleted](almetia://note/${deletedNoteId}).`,
    });

    expect(saved.mode).toBe("offline");
    expect(saved.reviewEventStatus).toBe("skipped_subject_not_found");

    const pushedBodies: string[] = [];
    const pushedLinks: (readonly unknown[] | undefined)[] = [];
    const flush = await flushOfflineNoteDrafts({
      spaceId: SPACE_A,
      pushSyncOps: async (ops) => ({
        results: ops.map((op) => {
          if (op.kind !== "note.upsert") {
            return { clientOpId: op.clientOpId, status: "applied" as const };
          }
          const bodyMarkdown = op.bodyMarkdown ?? "";
          pushedBodies.push(bodyMarkdown);
          pushedLinks.push(op.links);
          if (
            parseNoteReferences(bodyMarkdown).length > 0 ||
            (op.links?.length ?? 0) > 0
          ) {
            return {
              clientOpId: op.clientOpId,
              status: "rejected" as const,
              reason: "not_found",
              message: "Linked target not found in this Space",
            };
          }
          return {
            clientOpId: op.clientOpId,
            status: "applied" as const,
            entityId: "99999999-9999-4999-8999-999999999924",
          };
        }),
      }),
    });

    expect(flush.flushedCount).toBe(1);
    expect(flush.errorCount).toBe(0);
    expect(pushedBodies).toEqual([
      `Cites [Also Deleted](almetia://note/${deletedNoteId}).`,
      "Cites Also Deleted.",
    ]);
    expect(pushedLinks).toEqual([undefined, undefined]);
  });

  test("inserts the Reflect source citation outside an unclosed Markdown code fence so parseNoteReferences and recovery still see it", () => {
    const bodyWithUnclosedFence = "Notes:\n```ts\nconst spacing = true;";
    const cited = ensureReflectSourceCitation(bodyWithUnclosedFence, {
      kind: "highlight",
      highlightId: HIGHLIGHT_1,
    });

    expect(cited.citationInserted).toBe(true);
    expect(parseNoteReferences(cited.bodyMarkdown)).toEqual([
      expect.objectContaining({
        label: "Source",
        toType: "highlight",
        toId: HIGHLIGHT_1,
        relation: "supports",
      }),
    ]);

    const stripped = stripNoteReferences(cited.bodyMarkdown, {
      targetKeys: new Set([`highlight:${HIGHLIGHT_1}`]),
      removeTrailingAutoSourceKey: `highlight:${HIGHLIGHT_1}`,
    });
    expect(stripped).toBe(bodyWithUnclosedFence);
  });

  test("preserves Reflect recovery metadata across offline NoteEditor edits and recomputes recovery body from edited text", async () => {
    await ensureOfflineSpace(SPACE_A, OWNER_A);
    const sourceLink = {
      toType: "highlight" as const,
      toId: HIGHLIGHT_1,
      relation: "supports" as const,
    };
    const deletedNoteId = "77777777-7777-4777-8777-777777777725";

    const queuedNormal = await saveOfflineNoteDraft({
      spaceId: SPACE_A,
      title: "Queued reflection",
      slug: "queued-reflection",
      bodyMarkdown: `Initial thought.\n\n[Source](almetia://highlight/${HIGHLIGHT_1}?rel=supports)`,
      links: [sourceLink],
    });
    const editedNormal = await saveOfflineNoteDraft({
      spaceId: SPACE_A,
      draftKey: queuedNormal.draftKey,
      noteId: null,
      title: "Queued reflection",
      slug: queuedNormal.slug,
      bodyMarkdown: `Edited thought.\n\n[Source](almetia://highlight/${HIGHLIGHT_1}?rel=contradicts)`,
    });
    expect(editedNormal.links).toEqual([
      { toType: "highlight", toId: HIGHLIGHT_1, relation: "contradicts" },
    ]);

    const queuedSourceDeleted = await saveOfflineNoteDraft({
      spaceId: SPACE_A,
      title: "Source-deleted reflection",
      slug: "source-deleted-reflection",
      bodyMarkdown: `Draft.\n\n[Source](almetia://highlight/${HIGHLIGHT_1}?rel=supports)`,
      links: [sourceLink],
      initialRecovery: {
        stage: "stripped_all",
        bodyMarkdown: "Draft.",
        includeLinks: false,
      },
    });
    await saveOfflineNoteDraft({
      spaceId: SPACE_A,
      draftKey: queuedSourceDeleted.draftKey,
      noteId: null,
      title: "Source-deleted reflection",
      slug: queuedSourceDeleted.slug,
      bodyMarkdown: `Edited draft with [Broken](almetia://note/${deletedNoteId}).`,
    });

    const pushedInitialLinksBySlug = new Map<
      string,
      readonly {
        readonly toType: string;
        readonly toId: string;
        readonly relation?: string;
      }[]
    >();
    const appliedBodiesBySlug = new Map<string, string>();
    const flush = await flushOfflineNoteDrafts({
      spaceId: SPACE_A,
      pushSyncOps: async (ops) => ({
        results: ops.map((op) => {
          if (op.kind !== "note.upsert") {
            return { clientOpId: op.clientOpId, status: "applied" as const };
          }
          if (!pushedInitialLinksBySlug.has(op.slug)) {
            pushedInitialLinksBySlug.set(op.slug, op.links ?? []);
          }
          const bodyMarkdown = op.bodyMarkdown ?? "";
          if (
            parseNoteReferences(bodyMarkdown).length > 0 ||
            (op.links?.length ?? 0) > 0
          ) {
            return {
              clientOpId: op.clientOpId,
              status: "rejected" as const,
              reason: "not_found",
              message: "Linked target not found in this Space",
            };
          }
          appliedBodiesBySlug.set(op.slug, bodyMarkdown);
          return {
            clientOpId: op.clientOpId,
            status: "applied" as const,
            entityId:
              op.slug === queuedNormal.slug
                ? "99999999-9999-4999-8999-999999999925"
                : "99999999-9999-4999-8999-999999999926",
          };
        }),
      }),
    });

    expect(flush.flushedCount).toBe(2);
    expect(flush.errorCount).toBe(0);
    expect(pushedInitialLinksBySlug.get(queuedNormal.slug)).toEqual([
      { toType: "highlight", toId: HIGHLIGHT_1, relation: "contradicts" },
    ]);
    expect(appliedBodiesBySlug.get(queuedNormal.slug)).toBe(
      "Edited thought.\n\nSource",
    );
    expect(appliedBodiesBySlug.get(queuedSourceDeleted.slug)).toBe(
      "Edited draft with Broken.",
    );
  });

  test("Daily Review tracks pin by confirmed subject across Skip/Undo, handles pin errors and failed quote load, disables offline pin, and resets on auth invalidation [criterion:QOTD-RACE-2] [criterion:QOTD-ERR-1] [control:daily-quote-review-session]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    let deferredPin = Promise.withResolvers<Response>();
    const deferredInitialQuote = Promise.withResolvers<Response>();
    let failInitialQuote = true;
    let pinMode: "defer" | "fail402" | "fail404" = "defer";
    let offline = false;

    const twoCardPlan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 0,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: "Card A passage for deferred pin test.",
          note: null,
          title: "Book A",
          author: "Author A",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_2 },
          text: "Card B passage after skip.",
          note: null,
          title: "Book B",
          author: "Author B",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-02T00:00:00.000Z",
        },
      ],
      recall: [],
      reflect: [],
    };

    try {
      const mocked = async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (offline) {
          throw new TypeError("Failed to fetch");
        }
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(twoCardPlan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/today.quote")) {
          if (failInitialQuote) {
            return deferredInitialQuote.promise;
          }
          return trpcOk({ quote: null });
        }
        if (url.includes("/trpc/today.pinQuote")) {
          if (pinMode === "fail402") {
            return new Response(
              JSON.stringify({
                error: {
                  json: {
                    message: "Upgrade in Settings -> Billing to resume writes.",
                    code: -32002,
                    data: { code: "PAYMENT_REQUIRED", httpStatus: 402 },
                  },
                },
              }),
              { status: 402, headers: { "content-type": "application/json" } },
            );
          }
          if (pinMode === "fail404") {
            return new Response(
              JSON.stringify({
                error: {
                  json: {
                    message: "Highlight not found",
                    code: -32004,
                    data: { code: "NOT_FOUND", httpStatus: 404 },
                  },
                },
              }),
              { status: 404, headers: { "content-type": "application/json" } },
            );
          }
          return deferredPin.promise;
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);

      await screen.findByText("Card A passage for deferred pin test.");

      deferredInitialQuote.resolve(
        new Response(
          JSON.stringify({
            error: {
              json: {
                message: "Quote service unavailable",
                code: -32603,
                data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
              },
            },
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        ),
      );
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toContain(
          "Quote service unavailable",
        );
      });

      await user.click(
        screen.getByRole("button", { name: "Quote of the Day" }),
      );
      await user.click(screen.getByRole("button", { name: /Skip/i }));
      await screen.findByText("Card B passage after skip.");

      deferredPin.resolve(
        trpcOk({
          quote: {
            kind: "highlight",
            subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
            pinnedDate: "2026-12-13",
            pinnedAt: "2026-12-13T10:00:00.000Z",
            expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
            text: "Card A passage for deferred pin test.",
            note: null,
            documentId: null,
            sourceTitle: "Book A",
            author: "Author A",
            attributedTo: "Author A",
            attributedWork: "Book A",
            provenance: "verified",
          },
        }),
      );

      await waitFor(() => {
        const btn = screen.getByRole("button", { name: "Quote of the Day" });
        expect(btn.getAttribute("aria-pressed")).toBe("false");
        expect(btn.hasAttribute("disabled")).toBe(false);
      });

      await user.click(screen.getByRole("button", { name: /Undo/i }));
      await screen.findByText("Card A passage for deferred pin test.");
      expect(
        screen
          .getByRole("button", { name: "Pinned for Today" })
          .getAttribute("aria-pressed"),
      ).toBe("true");

      await user.click(screen.getByRole("button", { name: /Skip/i }));
      await screen.findByText("Card B passage after skip.");

      pinMode = "fail402";
      await user.click(
        screen.getByRole("button", { name: "Quote of the Day" }),
      );
      await screen.findByRole("alert");
      expect(
        screen
          .getByRole("button", { name: "Quote of the Day" })
          .getAttribute("aria-pressed"),
      ).toBe("false");

      pinMode = "fail404";
      await user.click(
        screen.getByRole("button", { name: "Quote of the Day" }),
      );
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toContain(
          "Highlight not found",
        );
      });

      await act(async () => {
        await clearOfflineStore();
      });
      await waitFor(() => {
        expect(
          screen.queryByRole("button", { name: "Pinned for Today" }),
        ).toBeNull();
      });

      cleanup();
      await resetDefaultOfflineStoreForTests();
      await ensureOfflineSpace(SPACE_A, OWNER_A);
      await cacheDailyReviewPlan({
        spaceId: SPACE_A,
        ownerId: OWNER_A,
        projectId: null,
        plan: twoCardPlan,
      });
      failInitialQuote = false;
      offline = true;
      deferredPin = Promise.withResolvers<Response>();

      render(<DailyReviewPage />);
      await screen.findByText("Card A passage for deferred pin test.");
      const offlinePinBtn = screen.getByRole("button", {
        name: "Quote of the Day",
      });
      expect(offlinePinBtn.hasAttribute("disabled")).toBe(true);
    } finally {
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review Refresh during in-flight Pin does not reset confirmed aria-pressed back to false [criterion:QOTD-RACE-2] [control:daily-quote-review-refresh-race]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const deferredPin = Promise.withResolvers<Response>();
    const deferredRefreshQuote = Promise.withResolvers<Response>();
    let quoteCallCount = 0;

    const singleCardPlan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 0,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: "Card A passage for Refresh during Pin race.",
          note: null,
          title: "Book A",
          author: "Author A",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      recall: [],
      reflect: [],
    };

    try {
      const mocked = async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(singleCardPlan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/today.quote")) {
          quoteCallCount += 1;
          if (quoteCallCount === 1) {
            return trpcOk({ quote: null });
          }
          return deferredRefreshQuote.promise;
        }
        if (url.includes("/trpc/today.pinQuote")) {
          return deferredPin.promise;
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);

      await screen.findByText("Card A passage for Refresh during Pin race.");

      await user.click(
        screen.getByRole("button", { name: "Quote of the Day" }),
      );
      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await screen.findByText("Card A passage for Refresh during Pin race.");

      await act(async () => {
        deferredPin.resolve(
          trpcOk({
            quote: {
              kind: "highlight",
              subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
              pinnedDate: "2026-12-13",
              pinnedAt: "2026-12-13T10:00:00.000Z",
              expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
              text: "Card A passage for Refresh during Pin race.",
              note: null,
              documentId: null,
              sourceTitle: "Book A",
              author: "Author A",
              attributedTo: "Author A",
              attributedWork: "Book A",
              provenance: "verified",
            },
          }),
        );
      });

      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
      });

      deferredRefreshQuote.resolve(trpcOk({ quote: null }));
      await act(async () => {
        await Promise.resolve();
      });

      expect(
        screen
          .getByRole("button", { name: "Pinned for Today" })
          .getAttribute("aria-pressed"),
      ).toBe("true");

      const deferredUnpin = Promise.withResolvers<Response>();
      const secondRefreshQuote = Promise.withResolvers<Response>();
      const prevFetch = globalThis.fetch;
      Reflect.set(
        globalThis,
        "fetch",
        async (input: string | URL | Request) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          if (url.includes("/trpc/today.quote")) {
            return secondRefreshQuote.promise;
          }
          if (url.includes("/trpc/today.clearQuote")) {
            return deferredUnpin.promise;
          }
          return prevFetch(input);
        },
      );

      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await screen.findByText("Card A passage for Refresh during Pin race.");
      await user.click(
        screen.getByRole("button", { name: "Pinned for Today" }),
      );
      await act(async () => {
        deferredUnpin.resolve(trpcOk({ cleared: true }));
      });
      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Quote of the Day" })
            .getAttribute("aria-pressed"),
        ).toBe("false");
      });

      secondRefreshQuote.resolve(
        trpcOk({
          quote: {
            kind: "highlight",
            subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
            pinnedDate: "2026-12-13",
            pinnedAt: "2026-12-13T10:00:00.000Z",
            expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
            text: "Card A passage for Refresh during Pin race.",
            note: null,
            documentId: null,
            sourceTitle: "Book A",
            author: "Author A",
            attributedTo: "Author A",
            attributedWork: "Book A",
            provenance: "verified",
          },
        }),
      );
      await act(async () => {
        await Promise.resolve();
      });

      expect(
        screen
          .getByRole("button", { name: "Quote of the Day" })
          .getAttribute("aria-pressed"),
      ).toBe("false");
    } finally {
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review preserves delayed today.quote response after Rediscover Continue and reloads quote on Space switch [criterion:QOTD-RACE-2] [control:daily-quote-review-submit-race]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const deferredInitialQuote = Promise.withResolvers<Response>();
    const NOTE_PIN = "66666666-6666-4666-8666-666666666601";
    const SPACE_B = "22222222-2222-4222-8222-222222222222";
    const OWNER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    let activeSpace: "A" | "B" = "A";
    let recordEventsCalls = 0;
    let spaceBQuoteCalls = 0;

    const spaceAPlan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 1,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: "First Rediscover card before slow quote settles.",
          note: null,
          title: "Book A",
          author: "Author A",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      recall: [
        {
          cardId: CARD_1,
          subject: { kind: "note", noteId: NOTE_PIN },
          mode: "qa",
          front: "Recall prompt for pinned Evergreen Note.",
          back: "Pinned Note answer.",
          documentId: null,
          documentTitle: null,
          documentAuthor: null,
          noteTitle: "Pinned Focus Note",
          dueAt: "2026-12-13T00:00:00.000Z",
          elapsedDays: 0,
          scheduledDays: 1,
          state: 2,
          lastReviewAt: null,
          stability: 5,
          difficulty: 5,
          reps: 1,
          lapses: 0,
        },
      ],
      reflect: [],
    };

    const spaceBPlan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 0,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_2 },
          text: "Space B Rediscover card after Space change.",
          note: null,
          title: "Book B",
          author: "Author B",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-02T00:00:00.000Z",
        },
      ],
      recall: [],
      reflect: [],
    };

    try {
      const mocked = async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: activeSpace === "A" ? SPACE_A : SPACE_B,
            ownerId: activeSpace === "A" ? OWNER_A : OWNER_B,
            name: activeSpace === "A" ? "Personal A" : "Personal B",
            inboxSlug: activeSpace === "A" ? "almetia001" : "almetia002",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(activeSpace === "A" ? spaceAPlan : spaceBPlan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/review.recordEvents")) {
          recordEventsCalls += 1;
          const body = readTrpcInput(url, init);
          const parsed = z
            .object({
              events: z.array(z.object({ clientEventId: z.string() })),
            })
            .parse(body);
          return trpcOk({
            outcomes: parsed.events.map((e) => ({
              clientEventId: e.clientEventId,
              status: "recorded",
              eventId: "88888888-8888-4888-8888-888888888881",
            })),
          });
        }
        if (url.includes("/trpc/today.quote")) {
          if (activeSpace === "A") {
            return deferredInitialQuote.promise;
          }
          spaceBQuoteCalls += 1;
          return trpcOk({
            quote: {
              kind: "highlight",
              subject: { kind: "highlight", highlightId: HIGHLIGHT_2 },
              pinnedDate: "2026-12-13",
              pinnedAt: "2026-12-13T10:00:00.000Z",
              expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
              text: "Space B Rediscover card after Space change.",
              note: null,
              documentId: null,
              sourceTitle: "Book B",
              author: "Author B",
              attributedTo: "Author B",
              attributedWork: "Book B",
              provenance: "verified",
            },
          });
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);

      await screen.findByText(
        "First Rediscover card before slow quote settles.",
      );

      await user.click(screen.getByRole("button", { name: "Continue" }));
      await screen.findByText("Recall prompt for pinned Evergreen Note.");

      await act(async () => {
        deferredInitialQuote.resolve(
          trpcOk({
            quote: {
              kind: "note",
              subject: { kind: "note", noteId: NOTE_PIN },
              pinnedDate: "2026-12-13",
              pinnedAt: "2026-12-13T10:00:00.000Z",
              expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
              title: "Pinned Focus Note",
              bodyMarkdown: "Focus note body.",
            },
          }),
        );
      });

      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
      });

      activeSpace = "B";
      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await screen.findByText("Space B Rediscover card after Space change.");
      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
      });
      expect(recordEventsCalls).toBe(1);
      expect(spaceBQuoteCalls).toBeGreaterThanOrEqual(2);
    } finally {
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review shows today.quote HTTP 500 alert when refreshing from an offline cached plan even if quote fails before review.daily resolves [criterion:QOTD-ERR-1] [control:daily-quote-offline-refresh-error]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const deferredOnlineReview = Promise.withResolvers<Response>();
    let offline = true;

    const cachedPlan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 0,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: "Cached offline passage for reconnect alert test.",
          note: null,
          title: "Book A",
          author: "Author A",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      recall: [],
      reflect: [],
    };

    try {
      await resetDefaultOfflineStoreForTests();
      await ensureOfflineSpace(SPACE_A, OWNER_A);
      await cacheDailyReviewPlan({
        spaceId: SPACE_A,
        ownerId: OWNER_A,
        projectId: null,
        plan: cachedPlan,
      });

      const mocked = async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (offline) {
          throw new TypeError("Failed to fetch");
        }
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal A",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return deferredOnlineReview.promise;
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/today.quote")) {
          return new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Quote service down after reconnect",
                  code: -32603,
                  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                },
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);

      await screen.findByText("Reviewing offline from cached Space data");
      expect(screen.queryByRole("alert")).toBeNull();

      offline = false;
      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await act(async () => {
        await Promise.resolve();
      });

      await act(async () => {
        deferredOnlineReview.resolve(trpcOk(cachedPlan));
      });

      await waitFor(() => {
        expect(
          screen.queryByText("Reviewing offline from cached Space data"),
        ).toBeNull();
        expect(screen.getByRole("alert").textContent).toContain(
          "Quote service down after reconnect",
        );
      });
    } finally {
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review preserves delayed or buffered today.quote reads after a failed Pin write so Recall stays pinned and p clears it [criterion:QOTD-RACE-2] [control:daily-quote-failed-write-read-race]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const deferredInitialQuote = Promise.withResolvers<Response>();
    const deferredBufferedPin = Promise.withResolvers<Response>();
    const deferredBufferedQuote = Promise.withResolvers<Response>();
    const NOTE_PIN = "66666666-6666-4666-8666-666666666602";
    let pinCalls = 0;
    let clearCalls = 0;
    let quoteCalls = 0;

    const plan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 1,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: "Rediscover Highlight before failed Pin replacement.",
          note: null,
          title: "Book A",
          author: "Author A",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      recall: [
        {
          cardId: CARD_1,
          subject: { kind: "note", noteId: NOTE_PIN },
          mode: "qa",
          front: "Recall prompt for already-pinned Note.",
          back: "Pinned Note answer.",
          documentId: null,
          documentTitle: null,
          documentAuthor: null,
          noteTitle: "Pinned Recall Note",
          dueAt: "2026-12-13T00:00:00.000Z",
          elapsedDays: 0,
          scheduledDays: 1,
          state: 2,
          lastReviewAt: null,
          stability: 5,
          difficulty: 5,
          reps: 1,
          lapses: 0,
        },
      ],
      reflect: [],
    };

    const noteQuotePayload = {
      quote: {
        kind: "note",
        subject: { kind: "note", noteId: NOTE_PIN },
        pinnedDate: "2026-12-13",
        pinnedAt: "2026-12-13T10:00:00.000Z",
        expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
        title: "Pinned Recall Note",
        bodyMarkdown: "Pinned Note body.",
      },
    };

    try {
      const mocked = async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal A",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(plan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/review.recordEvents")) {
          const parsed = z
            .object({
              events: z.array(z.object({ clientEventId: z.string() })),
            })
            .parse(readTrpcInput(url, init));
          return trpcOk({
            outcomes: parsed.events.map((ev) => ({
              clientEventId: ev.clientEventId,
              status: "recorded",
              eventId: "88888888-8888-4888-8888-888888888882",
            })),
          });
        }
        if (url.includes("/trpc/today.quote")) {
          quoteCalls += 1;
          if (quoteCalls === 1) {
            return deferredInitialQuote.promise;
          }
          return deferredBufferedQuote.promise;
        }
        if (url.includes("/trpc/today.pinQuote")) {
          pinCalls += 1;
          if (pinCalls === 1) {
            return new Response(
              JSON.stringify({
                error: {
                  json: {
                    message: "Pin replacement failed",
                    code: -32603,
                    data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                  },
                },
              }),
              { status: 500, headers: { "content-type": "application/json" } },
            );
          }
          return deferredBufferedPin.promise;
        }
        if (url.includes("/trpc/today.clearQuote")) {
          clearCalls += 1;
          return trpcOk({ cleared: true });
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);

      await screen.findByText(
        "Rediscover Highlight before failed Pin replacement.",
      );

      await user.click(
        screen.getByRole("button", { name: "Quote of the Day" }),
      );
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toContain(
          "Pin replacement failed",
        );
      });

      await user.click(screen.getByRole("button", { name: "Continue" }));
      await screen.findByText("Recall prompt for already-pinned Note.");

      await act(async () => {
        deferredInitialQuote.resolve(trpcOk(noteQuotePayload));
      });

      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
      });

      await user.keyboard("p");
      await waitFor(() => {
        expect(clearCalls).toBe(1);
        expect(
          screen
            .getByRole("button", { name: "Quote of the Day" })
            .getAttribute("aria-pressed"),
        ).toBe("false");
      });
      expect(pinCalls).toBe(1);

      await user.click(
        screen.getByRole("button", { name: "Quote of the Day" }),
      );
      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await act(async () => {
        deferredBufferedQuote.resolve(trpcOk(noteQuotePayload));
      });
      await act(async () => {
        deferredBufferedPin.resolve(
          new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Second Pin failed",
                  code: -32603,
                  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                },
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          ),
        );
      });

      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toContain(
          "Second Pin failed",
        );
      });
      await user.click(screen.getByRole("button", { name: "Continue" }));
      await screen.findByText("Recall prompt for already-pinned Note.");
      expect(
        screen
          .getByRole("button", { name: "Pinned for Today" })
          .getAttribute("aria-pressed"),
      ).toBe("true");
    } finally {
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review surfaces today.quote HTTP 500 alerts online when Continue cancels Refresh regardless of settlement order, while suppressing offline quote errors [criterion:QOTD-ERR-1] [control:daily-quote-refresh-continue-error]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const deferredRefreshPlan1 = Promise.withResolvers<Response>();
    const deferredRefreshPlan2 = Promise.withResolvers<Response>();
    const deferredRefreshQuote2 = Promise.withResolvers<Response>();
    const deferredRefreshPlan3 = Promise.withResolvers<Response>();
    const deferredRefreshQuote3 = Promise.withResolvers<Response>();
    let reviewCalls = 0;
    let quoteCalls = 0;
    let recordOffline = false;

    const plan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 1,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: "First Rediscover card for Refresh plus Continue race.",
          note: null,
          title: "Book A",
          author: "Author A",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_2 },
          text: "Second Rediscover card for post-cancel quote failure.",
          note: null,
          title: "Book B",
          author: "Author B",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-02T00:00:00.000Z",
        },
      ],
      recall: [
        {
          cardId: CARD_1,
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          mode: "qa",
          front: "Recall prompt after two cancelled Refreshes.",
          back: "Recall answer.",
          documentId: null,
          documentTitle: "Book A",
          documentAuthor: "Author A",
          noteTitle: null,
          dueAt: "2026-12-13T00:00:00.000Z",
          elapsedDays: 0,
          scheduledDays: 1,
          state: 2,
          lastReviewAt: null,
          stability: 5,
          difficulty: 5,
          reps: 1,
          lapses: 0,
        },
      ],
      reflect: [],
    };

    try {
      const mocked = async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal A",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          reviewCalls += 1;
          if (reviewCalls === 1) {
            return trpcOk(plan);
          }
          if (reviewCalls === 2) {
            return deferredRefreshPlan1.promise;
          }
          if (reviewCalls === 3) {
            return deferredRefreshPlan2.promise;
          }
          return deferredRefreshPlan3.promise;
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/review.recordEvents")) {
          if (recordOffline) {
            throw new TypeError("Failed to fetch");
          }
          const parsed = z
            .object({
              events: z.array(z.object({ clientEventId: z.string() })),
            })
            .parse(readTrpcInput(url, init));
          return trpcOk({
            outcomes: parsed.events.map((ev) => ({
              clientEventId: ev.clientEventId,
              status: "recorded",
              eventId: "88888888-8888-4888-8888-888888888883",
            })),
          });
        }
        if (url.includes("/trpc/today.quote")) {
          quoteCalls += 1;
          if (quoteCalls === 1) {
            return trpcOk({ quote: null });
          }
          if (quoteCalls === 2) {
            return new Response(
              JSON.stringify({
                error: {
                  json: {
                    message: "Quote failed before Continue",
                    code: -32603,
                    data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                  },
                },
              }),
              { status: 500, headers: { "content-type": "application/json" } },
            );
          }
          if (quoteCalls === 3) {
            return deferredRefreshQuote2.promise;
          }
          return deferredRefreshQuote3.promise;
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);

      await screen.findByText(
        "First Rediscover card for Refresh plus Continue race.",
      );

      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await act(async () => {
        await Promise.resolve();
      });

      await user.click(screen.getByRole("button", { name: "Continue" }));
      await screen.findByText(
        "Second Rediscover card for post-cancel quote failure.",
      );
      await act(async () => {
        deferredRefreshPlan1.resolve(trpcOk(plan));
      });

      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toContain(
          "Quote failed before Continue",
        );
      });

      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await user.click(screen.getByRole("button", { name: "Continue" }));
      await screen.findByText("Recall prompt after two cancelled Refreshes.");
      await act(async () => {
        deferredRefreshPlan2.resolve(trpcOk(plan));
      });
      await act(async () => {
        deferredRefreshQuote2.resolve(
          new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Quote failed after Refresh cancelled",
                  code: -32603,
                  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                },
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          ),
        );
      });

      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toContain(
          "Quote failed after Refresh cancelled",
        );
      });

      recordOffline = true;
      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await user.click(screen.getByRole("button", { name: /Reveal Answer/i }));
      await user.click(screen.getByRole("button", { name: /Good/i }));
      await screen.findByText("Reviewing offline from cached Space data");
      await act(async () => {
        deferredRefreshPlan3.reject(new TypeError("Failed to fetch"));
        deferredRefreshQuote3.resolve(
          new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Offline quote error should stay hidden",
                  code: -32603,
                  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                },
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          ),
        );
      });
      expect(screen.queryByRole("alert") === null).toBe(true);
    } finally {
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review reconciles Quote of the Day when Space scope recovers from null during in-flight Pin or Clear [criterion:QOTD-RACE-2] [control:daily-quote-space-recovery-write]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const deferredPin = Promise.withResolvers<Response>();
    const deferredClear = Promise.withResolvers<Response>();
    let spaceMeCalls = 0;
    let pinCalls = 0;
    let clearCalls = 0;
    let serverPinned: LearningSubject | null = null;

    const plan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 0,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: "Rediscover Highlight for space.me recovery during Pin and Clear.",
          note: null,
          title: "Book A",
          author: "Author A",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      recall: [],
      reflect: [],
    };

    const makeQuoteBody = (subject: LearningSubject | null) =>
      subject === null
        ? { quote: null }
        : {
            quote: {
              kind: "highlight" as const,
              subject: {
                kind: "highlight" as const,
                highlightId: HIGHLIGHT_1,
              },
              pinnedDate: "2026-12-13",
              pinnedAt: "2026-12-13T10:00:00.000Z",
              expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
              text: "Rediscover Highlight for space.me recovery during Pin and Clear.",
              note: null,
              documentId: null,
              sourceTitle: "Book A",
              author: "Author A",
              attributedTo: "Author A",
              attributedWork: "Book A",
              provenance: "verified" as const,
            },
          };

    const runScenario = async (mode: "pin" | "clear") => {
      cleanup();
      await resetDefaultOfflineStoreForTests();
      spaceMeCalls = 0;
      pinCalls = 0;
      clearCalls = 0;
      serverPinned =
        mode === "clear"
          ? { kind: "highlight", highlightId: HIGHLIGHT_1 }
          : null;
      let failNextQuotes = false;
      const deferredWrite = mode === "pin" ? deferredPin : deferredClear;

      const mocked = async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          spaceMeCalls += 1;
          if (spaceMeCalls === 1) {
            return new Response(
              JSON.stringify({
                error: {
                  json: {
                    message: "Transient space.me error",
                    code: -32603,
                    data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                  },
                },
              }),
              { status: 500, headers: { "content-type": "application/json" } },
            );
          }
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal A",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(plan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/today.quote")) {
          if (failNextQuotes) {
            return new Response(
              JSON.stringify({
                error: {
                  json: {
                    message: "Follow-up quote read failed",
                    code: -32603,
                    data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                  },
                },
              }),
              { status: 500, headers: { "content-type": "application/json" } },
            );
          }
          return trpcOk(makeQuoteBody(serverPinned));
        }
        if (url.includes("/trpc/today.pinQuote")) {
          pinCalls += 1;
          if (pinCalls === 1 && mode === "pin") {
            return deferredWrite.promise;
          }
          serverPinned = { kind: "highlight", highlightId: HIGHLIGHT_1 };
          return trpcOk(makeQuoteBody(serverPinned));
        }
        if (url.includes("/trpc/today.clearQuote")) {
          clearCalls += 1;
          if (clearCalls === 1 && mode === "clear") {
            return deferredWrite.promise;
          }
          serverPinned = null;
          return trpcOk({ cleared: true });
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);

      await screen.findByText(
        "Rediscover Highlight for space.me recovery during Pin and Clear.",
      );
      if (mode === "clear") {
        await waitFor(() => {
          expect(
            screen
              .getByRole("button", { name: "Pinned for Today" })
              .getAttribute("aria-pressed"),
          ).toBe("true");
        });
      }

      await user.click(
        screen.getByRole("button", {
          name: mode === "pin" ? "Quote of the Day" : "Pinned for Today",
        }),
      );
      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await waitFor(() => {
        expect(spaceMeCalls).toBe(2);
      });

      failNextQuotes = true;
      serverPinned =
        mode === "pin" ? { kind: "highlight", highlightId: HIGHLIGHT_1 } : null;
      await act(async () => {
        deferredWrite.resolve(
          mode === "pin"
            ? trpcOk(makeQuoteBody(serverPinned))
            : trpcOk({ cleared: true }),
        );
      });

      if (mode === "pin") {
        await waitFor(() => {
          expect(
            screen
              .getByRole("button", { name: "Pinned for Today" })
              .getAttribute("aria-pressed"),
          ).toBe("true");
        });
        await user.keyboard("p");
        await waitFor(() => {
          expect(clearCalls).toBe(1);
        });
        expect(pinCalls).toBe(1);
      } else {
        await waitFor(() => {
          expect(
            screen
              .getByRole("button", { name: "Quote of the Day" })
              .getAttribute("aria-pressed"),
          ).toBe("false");
        });
        await user.keyboard("p");
        await waitFor(() => {
          expect(pinCalls).toBe(1);
        });
        expect(clearCalls).toBe(1);
      }

      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toContain(
          "Follow-up quote read failed",
        );
      });
    };

    try {
      await runScenario("pin");
      await runScenario("clear");
    } finally {
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review suppresses a late today.quote HTTP 500 error after a Refresh finishes online and a subsequent submission queues offline [criterion:QOTD-ERR-1] [control:daily-quote-late-offline-error]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const deferredRefreshQuote = Promise.withResolvers<Response>();
    let quoteCalls = 0;

    const plan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 0,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: "First Rediscover card before late quote failure offline.",
          note: null,
          title: "Book A",
          author: "Author A",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_2 },
          text: "Second Rediscover card shown after offline queue.",
          note: null,
          title: "Book B",
          author: "Author B",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-02T00:00:00.000Z",
        },
      ],
      recall: [],
      reflect: [],
    };

    try {
      const mocked = async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal A",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(plan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/today.quote")) {
          quoteCalls += 1;
          if (quoteCalls === 1) {
            return trpcOk({ quote: null });
          }
          return deferredRefreshQuote.promise;
        }
        if (url.includes("/trpc/review.recordEvents")) {
          return new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Service unavailable",
                  code: -32603,
                  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 503 },
                },
              },
            }),
            { status: 503, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);

      await screen.findByText(
        "First Rediscover card before late quote failure offline.",
      );

      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Refresh" })
            .hasAttribute("disabled"),
        ).toBe(false);
      });

      await user.click(screen.getByRole("button", { name: "Continue" }));
      await screen.findByText("Reviewing offline from cached Space data");
      await screen.findByText(
        "Second Rediscover card shown after offline queue.",
      );

      await act(async () => {
        deferredRefreshQuote.resolve(
          new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Late quote error after offline queue",
                  code: -32603,
                  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                },
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          ),
        );
      });

      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.queryByRole("alert") === null).toBe(true);
    } finally {
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review disables Pin button and p shortcut immediately when browser connectivity goes offline and re-enables online [criterion:QOTD-RACE-2] [control:daily-quote-browser-offline]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const originalOnLineDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      "onLine",
    );
    let browserOnline = true;
    let pinCalls = 0;

    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      get: () => browserOnline,
    });

    const plan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 0,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: "Rediscover Highlight for browser offline connectivity test.",
          note: null,
          title: "Book A",
          author: "Author A",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      recall: [],
      reflect: [],
    };

    try {
      const mocked = async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal A",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(plan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/today.quote")) {
          return trpcOk({ quote: null });
        }
        if (url.includes("/trpc/today.pinQuote")) {
          pinCalls += 1;
          return trpcOk({
            quote: {
              kind: "highlight",
              subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
              pinnedDate: "2026-12-13",
              pinnedAt: "2026-12-13T10:00:00.000Z",
              expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
              text: "Rediscover Highlight for browser offline connectivity test.",
              note: null,
              documentId: null,
              sourceTitle: "Book A",
              author: "Author A",
              attributedTo: "Author A",
              attributedWork: "Book A",
              provenance: "verified",
            },
          });
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);

      await screen.findByText(
        "Rediscover Highlight for browser offline connectivity test.",
      );
      const pinButton = screen.getByRole("button", {
        name: "Quote of the Day",
      });
      expect(pinButton.hasAttribute("disabled")).toBe(false);

      browserOnline = false;
      await act(async () => {
        window.dispatchEvent(new Event("offline"));
      });

      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Quote of the Day" })
            .hasAttribute("disabled"),
        ).toBe(true);
      });
      await user.click(
        screen.getByRole("button", { name: "Quote of the Day" }),
      );
      await user.keyboard("p");
      expect(pinCalls).toBe(0);
      expect(screen.queryByRole("alert") === null).toBe(true);

      browserOnline = true;
      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });

      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Quote of the Day" })
            .hasAttribute("disabled"),
        ).toBe(false);
      });
      await user.keyboard("p");
      await waitFor(() => {
        expect(pinCalls).toBe(1);
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
      });
    } finally {
      if (originalOnLineDescriptor !== undefined) {
        Object.defineProperty(navigator, "onLine", originalOnLineDescriptor);
      } else {
        Reflect.deleteProperty(navigator, "onLine");
      }
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review preserves buffered or earlier confirmed today.quote reads when a newer Refresh read fails during Pin or before settlement [criterion:QOTD-ERR-1] [control:daily-quote-failed-refresh-during-pin]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const NOTE_PIN = "66666666-6666-4666-8666-666666666609";

    const plan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 1,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: "Rediscover Highlight for failed Refresh during Pin test.",
          note: null,
          title: "Book A",
          author: "Author A",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      recall: [
        {
          cardId: CARD_1,
          subject: { kind: "note", noteId: NOTE_PIN },
          mode: "qa",
          front: "Recall prompt for buffered pinned Note.",
          back: "Pinned Note answer.",
          documentId: null,
          documentTitle: null,
          documentAuthor: null,
          noteTitle: "Buffered Pinned Note",
          dueAt: "2026-12-13T00:00:00.000Z",
          elapsedDays: 0,
          scheduledDays: 1,
          state: 2,
          lastReviewAt: null,
          stability: 5,
          difficulty: 5,
          reps: 1,
          lapses: 0,
        },
      ],
      reflect: [],
    };

    const noteQuotePayload = {
      quote: {
        kind: "note",
        subject: { kind: "note", noteId: NOTE_PIN },
        pinnedDate: "2026-12-13",
        pinnedAt: "2026-12-13T10:00:00.000Z",
        expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
        title: "Buffered Pinned Note",
        bodyMarkdown: "Buffered note body.",
      },
    };

    try {
      const deferredInitialQuote = Promise.withResolvers<Response>();
      const deferredPin = Promise.withResolvers<Response>();
      let quoteCalls = 0;
      let pinCalls = 0;
      let clearCalls = 0;

      const mocked = async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal A",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(plan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/today.quote")) {
          quoteCalls += 1;
          if (quoteCalls === 1) {
            return deferredInitialQuote.promise;
          }
          return new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Refresh quote read failed",
                  code: -32603,
                  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                },
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/trpc/today.pinQuote")) {
          pinCalls += 1;
          return deferredPin.promise;
        }
        if (url.includes("/trpc/today.clearQuote")) {
          clearCalls += 1;
          return trpcOk({ cleared: true });
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);

      await screen.findByText(
        "Rediscover Highlight for failed Refresh during Pin test.",
      );

      await user.click(
        screen.getByRole("button", { name: "Quote of the Day" }),
      );
      await act(async () => {
        deferredInitialQuote.resolve(trpcOk(noteQuotePayload));
      });

      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await waitFor(() => {
        expect(quoteCalls).toBe(2);
      });

      await act(async () => {
        deferredPin.resolve(
          new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Pin write failed during Refresh",
                  code: -32603,
                  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                },
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          ),
        );
      });

      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toContain(
          "Pin write failed during Refresh",
        );
      });

      await user.click(screen.getByRole("tab", { name: /Recall/i }));
      await screen.findByText("Recall prompt for buffered pinned Note.");
      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
      });

      await user.keyboard("p");
      await waitFor(() => {
        expect(clearCalls).toBe(1);
      });
      expect(pinCalls).toBe(1);

      cleanup();
      await resetDefaultOfflineStoreForTests();
      const deferredInitialQuote2 = Promise.withResolvers<Response>();
      quoteCalls = 0;

      Reflect.set(
        globalThis,
        "fetch",
        async (input: string | URL | Request) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          if (url.includes("/trpc/today.quote")) {
            quoteCalls += 1;
            if (quoteCalls === 1) {
              return deferredInitialQuote2.promise;
            }
          }
          return mocked(input);
        },
      );

      render(<DailyReviewPage />);
      await screen.findByText(
        "Rediscover Highlight for failed Refresh during Pin test.",
      );
      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toContain(
          "Refresh quote read failed",
        );
      });

      await act(async () => {
        deferredInitialQuote2.resolve(trpcOk(noteQuotePayload));
      });
      await user.click(screen.getByRole("tab", { name: /Recall/i }));
      await screen.findByText("Recall prompt for buffered pinned Note.");
      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
      });
      expect(screen.getByRole("alert").textContent).toContain(
        "Refresh quote read failed",
      );
    } finally {
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review Clear matches the displayed pin and reloads a newer pin on mismatch [criterion:QOTD-3] [control:daily-quote-review-stale-clear]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const NOTE_PIN = "66666666-6666-4666-8666-666666666610";
    const clearInputs: unknown[] = [];
    let quoteCalls = 0;

    const initialHighlightQuote = {
      quote: {
        kind: "highlight" as const,
        subject: { kind: "highlight" as const, highlightId: HIGHLIGHT_1 },
        pinnedDate: "2026-12-13",
        pinnedAt: "2026-12-13T10:00:00.000Z",
        expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
        text: "Rediscover Highlight before another tab pinned a Note.",
        note: null,
        documentId: null,
        sourceTitle: "Book A",
        author: "Author A",
        attributedTo: "Author A",
        attributedWork: "Book A",
        provenance: "verified" as const,
      },
    };
    const newerNoteQuote = {
      quote: {
        kind: "note" as const,
        subject: { kind: "note" as const, noteId: NOTE_PIN },
        pinnedDate: "2026-12-13",
        pinnedAt: "2026-12-13T10:05:00.000Z",
        expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
        title: "Newer Recall Note",
        bodyMarkdown: "Pinned in another tab.",
      },
    };
    const plan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 1,
      rediscover: [
        {
          subject: { kind: "highlight" as const, highlightId: HIGHLIGHT_1 },
          text: "Rediscover Highlight before another tab pinned a Note.",
          note: null,
          title: "Book A",
          author: "Author A",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      recall: [
        {
          cardId: CARD_1,
          subject: { kind: "note" as const, noteId: NOTE_PIN },
          mode: "qa",
          front: "Recall prompt for newer Note pin.",
          back: "Answer for newer Note pin.",
          documentId: null,
          documentTitle: null,
          documentAuthor: null,
          noteTitle: "Newer Recall Note",
          dueAt: "2026-12-13T00:00:00.000Z",
          elapsedDays: 0,
          scheduledDays: 1,
          state: 2,
          lastReviewAt: null,
          stability: 5,
          difficulty: 5,
          reps: 2,
          lapses: 0,
        },
      ],
      reflect: [],
    };

    try {
      const mocked = async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal A",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(plan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/today.quote")) {
          quoteCalls += 1;
          return trpcOk(
            quoteCalls === 1 ? initialHighlightQuote : newerNoteQuote,
          );
        }
        if (url.includes("/trpc/today.clearQuote")) {
          clearInputs.push(readTrpcInput(url, init));
          return trpcOk({ cleared: false });
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);

      await screen.findByText(
        "Rediscover Highlight before another tab pinned a Note.",
      );
      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
      });

      await user.click(
        screen.getByRole("button", { name: "Pinned for Today" }),
      );
      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Quote of the Day" })
            .getAttribute("aria-pressed"),
        ).toBe("false");
      });
      expect(clearInputs).toEqual([
        {
          expectedSubject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          expectedPinnedDate: "2026-12-13",
        },
      ]);

      await user.click(screen.getByRole("tab", { name: /Recall/i }));
      await screen.findByText("Recall prompt for newer Note pin.");
      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
      });
    } finally {
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review expires pinned quote at Space midnight and on resumed tab so first p pins for the new day [criterion:QOTD-4] [criterion:QOTD-1] [control:daily-quote-review-midnight]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const originalDateNow = Date.now;
    const originalVisibilityState = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState",
    );
    let clockOffsetMs =
      Date.parse("2026-12-13T19:59:40.000Z") - originalDateNow();
    Date.now = () => originalDateNow() + clockOffsetMs;

    const dubaiMidnightDay1Iso = "2026-12-13T20:00:00.000Z";
    const dubaiMidnightDay1Ms = Date.parse(dubaiMidnightDay1Iso);
    const dubaiMidnightDay2Iso = "2026-12-14T20:00:00.000Z";
    const dubaiMidnightDay3Iso = "2026-12-15T20:00:00.000Z";
    const dubaiMidnightDay3Ms = Date.parse(dubaiMidnightDay3Iso);
    let pinCalls = 0;
    let clearCalls = 0;
    let quoteCalls = 0;

    const plan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 0,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: "Rediscover Highlight across Asia/Dubai midnight.",
          note: null,
          title: "Book Midnight",
          author: "Author M",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      recall: [],
      reflect: [],
    };

    try {
      const mocked = async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal A",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(plan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/today.quote")) {
          quoteCalls += 1;
          if (Date.now() >= dubaiMidnightDay1Ms) {
            return trpcOk({ quote: null });
          }
          return trpcOk({
            quote: {
              kind: "highlight",
              subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
              pinnedDate: "2026-12-13",
              pinnedAt: "2026-12-13T19:59:40.000Z",
              expiresAt: dubaiMidnightDay1Iso,
              text: "Rediscover Highlight across Asia/Dubai midnight.",
              note: null,
              documentId: null,
              sourceTitle: "Book Midnight",
              author: "Author M",
              attributedTo: "Author M",
              attributedWork: "Book Midnight",
              provenance: "verified",
            },
          });
        }
        if (url.includes("/trpc/today.pinQuote")) {
          pinCalls += 1;
          if (pinCalls === 1) {
            return trpcOk({
              quote: {
                kind: "highlight",
                subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
                pinnedDate: "2026-12-14",
                pinnedAt: "2026-12-13T20:01:40.000Z",
                expiresAt: dubaiMidnightDay2Iso,
                text: "Rediscover Highlight across Asia/Dubai midnight.",
                note: null,
                documentId: null,
                sourceTitle: "Book Midnight",
                author: "Author M",
                attributedTo: "Author M",
                attributedWork: "Book Midnight",
                provenance: "verified",
              },
            });
          }
          return trpcOk({
            quote: {
              kind: "highlight",
              subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
              pinnedDate: "2026-12-15",
              pinnedAt: new Date(dubaiMidnightDay3Ms - 70).toISOString(),
              expiresAt: dubaiMidnightDay3Iso,
              text: "Rediscover Highlight across Asia/Dubai midnight.",
              note: null,
              documentId: null,
              sourceTitle: "Book Midnight",
              author: "Author M",
              attributedTo: "Author M",
              attributedWork: "Book Midnight",
              provenance: "verified",
            },
          });
        }
        if (url.includes("/trpc/today.clearQuote")) {
          clearCalls += 1;
          return trpcOk({ cleared: false });
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);

      await screen.findByText(
        "Rediscover Highlight across Asia/Dubai midnight.",
      );
      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
      });

      clockOffsetMs += 120_000;
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "visible",
      });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });

      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Quote of the Day" })
            .getAttribute("aria-pressed"),
        ).toBe("false");
      });
      expect(quoteCalls).toBeGreaterThanOrEqual(2);

      await user.keyboard("p");
      await waitFor(() => {
        expect(pinCalls).toBe(1);
        expect(clearCalls).toBe(0);
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
      });

      clockOffsetMs = dubaiMidnightDay3Ms - 70 - originalDateNow();
      await user.keyboard("p");
      await waitFor(() => {
        expect(pinCalls).toBe(2);
        expect(clearCalls).toBe(0);
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
      });

      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Quote of the Day" })
            .getAttribute("aria-pressed"),
        ).toBe("false");
      });
    } finally {
      if (originalVisibilityState !== undefined) {
        Object.defineProperty(
          document,
          "visibilityState",
          originalVisibilityState,
        );
      } else {
        Reflect.deleteProperty(document, "visibilityState");
      }
      Date.now = originalDateNow;
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review releases background quote recheck guard when Refresh overlaps it [criterion:QOTD-RACE-2] [control:daily-quote-recheck-overlap]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const originalVisibilityState = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState",
    );
    const NOTE_PIN = "66666666-6666-4666-8666-666666666611";
    const deferredFocusRecheck = Promise.withResolvers<Response>();
    let quoteCalls = 0;

    const highlightQuotePayload = {
      quote: {
        kind: "highlight" as const,
        subject: { kind: "highlight" as const, highlightId: HIGHLIGHT_1 },
        pinnedDate: "2026-12-13",
        pinnedAt: "2026-12-13T10:00:00.000Z",
        expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
        text: "Rediscover Highlight for overlapping recheck and Refresh.",
        note: null,
        documentId: null,
        sourceTitle: "Book O",
        author: "Author O",
        attributedTo: "Author O",
        attributedWork: "Book O",
        provenance: "verified" as const,
      },
    };
    const newerNoteQuotePayload = {
      quote: {
        kind: "note" as const,
        subject: { kind: "note" as const, noteId: NOTE_PIN },
        pinnedDate: "2026-12-13",
        pinnedAt: "2026-12-13T10:05:00.000Z",
        expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
        title: "Post-Overlap Pinned Note",
        bodyMarkdown: "Synced on resume after overlapping Refresh.",
      },
    };
    const plan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 1,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: "Rediscover Highlight for overlapping recheck and Refresh.",
          note: null,
          title: "Book O",
          author: "Author O",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      recall: [
        {
          cardId: CARD_1,
          subject: { kind: "note", noteId: NOTE_PIN },
          mode: "qa",
          front: "Recall prompt for post-overlap Note.",
          back: "Answer for post-overlap Note.",
          documentId: null,
          documentTitle: null,
          documentAuthor: null,
          noteTitle: "Post-Overlap Pinned Note",
          dueAt: "2026-12-13T00:00:00.000Z",
          elapsedDays: 0,
          scheduledDays: 1,
          state: 2,
          lastReviewAt: null,
          stability: 5,
          difficulty: 5,
          reps: 1,
          lapses: 0,
        },
      ],
      reflect: [],
    };

    try {
      const mocked = async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal A",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(plan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/today.quote")) {
          quoteCalls += 1;
          if (quoteCalls === 1) {
            return trpcOk(highlightQuotePayload);
          }
          if (quoteCalls === 2) {
            return deferredFocusRecheck.promise;
          }
          if (quoteCalls === 3) {
            return trpcOk(highlightQuotePayload);
          }
          return trpcOk(newerNoteQuotePayload);
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);

      await screen.findByText(
        "Rediscover Highlight for overlapping recheck and Refresh.",
      );
      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
      });

      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(() => {
        expect(quoteCalls).toBe(2);
      });

      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await waitFor(() => {
        expect(quoteCalls).toBe(3);
      });

      await act(async () => {
        deferredFocusRecheck.resolve(trpcOk(highlightQuotePayload));
      });

      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "visible",
      });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });

      await waitFor(() => {
        expect(quoteCalls).toBe(4);
        expect(
          screen
            .getByRole("button", { name: "Quote of the Day" })
            .getAttribute("aria-pressed"),
        ).toBe("false");
      });
    } finally {
      if (originalVisibilityState !== undefined) {
        Object.defineProperty(
          document,
          "visibilityState",
          originalVisibilityState,
        );
      } else {
        Reflect.deleteProperty(document, "visibilityState");
      }
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review rearms clock-skew expiry timer after unchanged responses and transient errors [criterion:QOTD-4] [control:daily-quote-review-skew-rearm]", async () => {
    const originalFetch = globalThis.fetch;
    const originalDateNow = Date.now;
    const originalSetTimeout = window.setTimeout;
    const skewedMidnightIso = "2026-12-13T20:00:00.000Z";
    const skewedNowMs = Date.parse("2026-12-13T20:00:02.000Z");
    Date.now = () => skewedNowMs;
    Reflect.set(
      window,
      "setTimeout",
      (fn: TimerHandler, delay?: number, ...args: unknown[]) =>
        originalSetTimeout(fn, delay === 5_000 ? 15 : delay, ...args),
    );

    const skewedQuotePayload = {
      quote: {
        kind: "highlight" as const,
        subject: { kind: "highlight" as const, highlightId: HIGHLIGHT_1 },
        pinnedDate: "2026-12-13",
        pinnedAt: "2026-12-13T19:59:40.000Z",
        expiresAt: skewedMidnightIso,
        text: "Rediscover Highlight while browser clock is ahead of server.",
        note: null,
        documentId: null,
        sourceTitle: "Book Skew",
        author: "Author S",
        attributedTo: "Author S",
        attributedWork: "Book Skew",
        provenance: "verified" as const,
      },
    };
    const plan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 0,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: "Rediscover Highlight while browser clock is ahead of server.",
          note: null,
          title: "Book Skew",
          author: "Author S",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      recall: [],
      reflect: [],
    };
    let quoteCalls = 0;

    try {
      const mocked = async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal A",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(plan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/today.quote")) {
          quoteCalls += 1;
          if (quoteCalls <= 2) {
            return trpcOk(skewedQuotePayload);
          }
          if (quoteCalls === 3) {
            return new Response(
              JSON.stringify({
                error: {
                  json: {
                    message: "Transient skew recheck error",
                    code: -32603,
                    data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                  },
                },
              }),
              { status: 500, headers: { "content-type": "application/json" } },
            );
          }
          return trpcOk({ quote: null });
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);

      await screen.findByText(
        "Rediscover Highlight while browser clock is ahead of server.",
      );
      await waitFor(() => {
        expect(quoteCalls).toBe(4);
        expect(
          screen
            .getByRole("button", { name: "Quote of the Day" })
            .getAttribute("aria-pressed"),
        ).toBe("false");
      });
    } finally {
      Reflect.set(window, "setTimeout", originalSetTimeout);
      Date.now = originalDateNow;
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review preserves a newer pin returned by Refresh in both response orders during Pin and Clear [criterion:QOTD-RACE-2] [control:daily-quote-review-newer-pin-refresh]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const NOTE_PIN = "66666666-6666-4666-8666-666666666612";

    const highlightT1 = {
      kind: "highlight" as const,
      subject: { kind: "highlight" as const, highlightId: HIGHLIGHT_1 },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Rediscover Highlight for Refresh vs write race.",
      note: null,
      documentId: null,
      sourceTitle: "Book Race",
      author: "Author R",
      attributedTo: "Author R",
      attributedWork: "Book Race",
      provenance: "verified" as const,
    };
    const highlightT2 = {
      ...highlightT1,
      pinnedAt: "2026-12-13T10:05:00.000Z",
    };
    const newerNoteT2 = {
      kind: "note" as const,
      subject: { kind: "note" as const, noteId: NOTE_PIN },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:05:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      title: "Newer Note During Pin",
      bodyMarkdown: "Pinned via REST while Highlight Pin was in flight.",
    };
    const plan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 0,
      recall: [],
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: highlightT1.text,
          note: null,
          title: "Book Race",
          author: "Author R",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      reflect: [],
    };

    const runScenario = async (
      mode: "pin" | "clear",
      order: "write-first" | "refresh-first",
    ) => {
      let quoteCalls = 0;
      const writeDeferred = Promise.withResolvers<Response>();
      const refreshQuoteDeferred = Promise.withResolvers<Response>();

      const mocked = async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal A",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(plan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/today.quote")) {
          quoteCalls += 1;
          if (quoteCalls === 1) {
            return trpcOk({ quote: mode === "clear" ? highlightT1 : null });
          }
          return refreshQuoteDeferred.promise;
        }
        if (url.includes("/trpc/today.pinQuote")) {
          return writeDeferred.promise;
        }
        if (url.includes("/trpc/today.clearQuote")) {
          return writeDeferred.promise;
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);
      await screen.findByText(highlightT1.text);
      await waitFor(() => {
        expect(
          screen
            .getByRole("button", {
              name: mode === "clear" ? "Pinned for Today" : "Quote of the Day",
            })
            .getAttribute("aria-pressed"),
        ).toBe(mode === "clear" ? "true" : "false");
      });

      await user.keyboard("p");
      await waitFor(() => {
        expect(
          screen
            .getByRole("button", {
              name: mode === "clear" ? "Unpinning..." : "Pinning...",
            })
            .getAttribute("aria-disabled"),
        ).toBe("true");
      });

      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await waitFor(() => {
        expect(quoteCalls).toBe(2);
      });

      const writePayload =
        mode === "pin"
          ? trpcOk({ quote: highlightT1 })
          : trpcOk({ cleared: true });
      const refreshPayload = trpcOk({
        quote: mode === "pin" ? newerNoteT2 : highlightT2,
      });

      if (order === "write-first") {
        await act(async () => {
          writeDeferred.resolve(writePayload);
        });
        await act(async () => {
          refreshQuoteDeferred.resolve(refreshPayload);
        });
      } else {
        await act(async () => {
          refreshQuoteDeferred.resolve(refreshPayload);
        });
        await act(async () => {
          writeDeferred.resolve(writePayload);
        });
      }

      const expectedLabel =
        mode === "pin" ? "Quote of the Day" : "Pinned for Today";
      const expectedPressed = mode === "pin" ? "false" : "true";
      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: expectedLabel })
            .getAttribute("aria-pressed"),
        ).toBe(expectedPressed);
      });
      cleanup();
    };

    try {
      await runScenario("pin", "write-first");
      await runScenario("pin", "refresh-first");
      await runScenario("clear", "write-first");
      await runScenario("clear", "refresh-first");
    } finally {
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review reports change notice instead of Pinned success when another pin wins a Pin race [criterion:QOTD-1] [criterion:QOTD-RACE-2] [control:daily-quote-review-pin-superseded-toast]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const successSpy = spyOn(toast, "success");
    const infoSpy = spyOn(toast, "info");
    const NOTE_PIN = "66666666-6666-4666-8666-666666666613";
    let pinCall = 0;

    const highlightQuote = {
      kind: "highlight" as const,
      subject: { kind: "highlight" as const, highlightId: HIGHLIGHT_1 },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Rediscover Highlight that loses a Pin race to a Note.",
      note: null,
      documentId: null,
      sourceTitle: "Book Toast",
      author: "Author T",
      attributedTo: "Author T",
      attributedWork: "Book Toast",
      provenance: "verified" as const,
    };
    const winningNoteQuote = {
      kind: "note" as const,
      subject: { kind: "note" as const, noteId: NOTE_PIN },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:05:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      title: "Winning Concurrent Note",
      bodyMarkdown: "Won the SQL pin race while Highlight waited for a lock.",
    };
    const plan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 0,
      recall: [],
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: highlightQuote.text,
          note: null,
          title: "Book Toast",
          author: "Author T",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      reflect: [],
    };

    try {
      const mocked = async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal A",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(plan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/today.quote")) {
          return trpcOk({ quote: null });
        }
        if (url.includes("/trpc/today.pinQuote")) {
          pinCall += 1;
          if (pinCall === 1) {
            return trpcOk({ quote: winningNoteQuote });
          }
          return trpcOk({ quote: highlightQuote });
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);
      await screen.findByText(highlightQuote.text);

      await user.keyboard("p");
      await waitFor(() => {
        expect(pinCall).toBe(1);
        expect(
          screen
            .getByRole("button", { name: "Quote of the Day" })
            .getAttribute("aria-pressed"),
        ).toBe("false");
      });
      expect(successSpy).not.toHaveBeenCalledWith(
        "Pinned as Quote of the Day.",
      );
      expect(infoSpy).toHaveBeenCalledWith(
        "Quote of the Day changed. Updated to the latest pin.",
      );

      successSpy.mockClear();
      infoSpy.mockClear();

      await user.keyboard("p");
      await waitFor(() => {
        expect(pinCall).toBe(2);
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
      });
      expect(successSpy).toHaveBeenCalledWith("Pinned as Quote of the Day.");
      expect(infoSpy).not.toHaveBeenCalled();
    } finally {
      successSpy.mockRestore();
      infoSpy.mockRestore();
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review honors a newer null Refresh over a held Pin response in both delivery orders and sends Pin on next p [criterion:QOTD-RACE-2] [control:daily-quote-review-newer-clear]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;

    const highlightT1 = {
      kind: "highlight" as const,
      subject: { kind: "highlight" as const, highlightId: HIGHLIGHT_1 },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Rediscover Highlight cleared via REST while Pin response is held.",
      note: null,
      documentId: null,
      sourceTitle: "Book Clear",
      author: "Author C",
      attributedTo: "Author C",
      attributedWork: "Book Clear",
      provenance: "verified" as const,
    };
    const plan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 0,
      recall: [],
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: highlightT1.text,
          note: null,
          title: "Book Clear",
          author: "Author C",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      reflect: [],
    };

    const runOrder = async (order: "pin-first" | "refresh-first") => {
      let quoteCalls = 0;
      let pinCalls = 0;
      let clearCalls = 0;
      const pinDeferred = Promise.withResolvers<Response>();
      const refreshDeferred = Promise.withResolvers<Response>();

      const mocked = async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal A",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(plan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/today.quote")) {
          quoteCalls += 1;
          if (quoteCalls === 1) {
            return trpcOk({
              quote: null,
              observedAt: "2026-12-13T09:59:59.000000Z",
            });
          }
          return refreshDeferred.promise;
        }
        if (url.includes("/trpc/today.pinQuote")) {
          pinCalls += 1;
          if (pinCalls === 1) {
            return pinDeferred.promise;
          }
          return trpcOk({
            quote: {
              ...highlightT1,
              pinnedAt: "2026-12-13T10:00:05.000Z",
            },
            observedAt: "2026-12-13T10:00:05.000000Z",
          });
        }
        if (url.includes("/trpc/today.clearQuote")) {
          clearCalls += 1;
          return trpcOk({
            cleared: false,
            observedAt: "2026-12-13T10:00:06.000000Z",
          });
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);
      await screen.findByText(highlightT1.text);

      await user.keyboard("p");
      await waitFor(() => {
        expect(pinCalls).toBe(1);
      });
      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await waitFor(() => {
        expect(quoteCalls).toBe(2);
      });

      const pinResponse = trpcOk({
        quote: highlightT1,
        observedAt: "2026-12-13T10:00:00.100000Z",
      });
      const refreshResponse = trpcOk({
        quote: null,
        observedAt: "2026-12-13T10:00:01.200000Z",
      });

      if (order === "pin-first") {
        await act(async () => {
          pinDeferred.resolve(pinResponse);
        });
        await act(async () => {
          refreshDeferred.resolve(refreshResponse);
        });
      } else {
        await act(async () => {
          refreshDeferred.resolve(refreshResponse);
        });
        await act(async () => {
          pinDeferred.resolve(pinResponse);
        });
      }

      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Quote of the Day" })
            .getAttribute("aria-pressed"),
        ).toBe("false");
      });

      await user.keyboard("p");
      await waitFor(() => {
        expect(pinCalls).toBe(2);
        expect(clearCalls).toBe(0);
      });
      cleanup();
    };

    try {
      await runOrder("pin-first");
      await runOrder("refresh-first");
    } finally {
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review does not restore a cleared Note from a held Clear mismatch reload when Refresh observes null in either delivery order [criterion:QOTD-3] [criterion:QOTD-RACE-2] [control:daily-quote-review-stale-mismatch-reload]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const NOTE_PIN = "66666666-6666-4666-8666-666666666614";

    const highlightQuote = {
      kind: "highlight" as const,
      subject: { kind: "highlight" as const, highlightId: HIGHLIGHT_1 },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Rediscover Highlight replaced before Clear mismatch reload.",
      note: null,
      documentId: null,
      sourceTitle: "Book Mismatch",
      author: "Author X",
      attributedTo: "Author X",
      attributedWork: "Book Mismatch",
      provenance: "verified" as const,
    };
    const clearedNoteQuote = {
      kind: "note" as const,
      subject: { kind: "note" as const, noteId: NOTE_PIN },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:01:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      title: "Cleared Recall Note",
      bodyMarkdown: "Already cleared via REST before Refresh.",
    };
    const plan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 1,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: highlightQuote.text,
          note: null,
          title: "Book Mismatch",
          author: "Author X",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      recall: [
        {
          cardId: CARD_1,
          subject: { kind: "note", noteId: NOTE_PIN },
          mode: "qa",
          front: "Recall prompt for cleared Note.",
          back: "Recall answer for cleared Note.",
          documentId: null,
          documentTitle: null,
          documentAuthor: null,
          noteTitle: "Cleared Recall Note",
          dueAt: "2026-12-13T00:00:00.000Z",
          elapsedDays: 0,
          scheduledDays: 1,
          state: 2,
          lastReviewAt: null,
          stability: 5,
          difficulty: 5,
          reps: 1,
          lapses: 0,
        },
      ],
      reflect: [],
    };

    const runOrder = async (order: "reload-first" | "refresh-first") => {
      let quoteCalls = 0;
      const reloadDeferred = Promise.withResolvers<Response>();
      const refreshDeferred = Promise.withResolvers<Response>();

      const mocked = async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal A",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(plan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/today.quote")) {
          quoteCalls += 1;
          if (quoteCalls === 1) {
            return trpcOk({
              quote: highlightQuote,
              observedAt: "2026-12-13T10:00:00.100000Z",
            });
          }
          if (quoteCalls === 2) {
            return reloadDeferred.promise;
          }
          return refreshDeferred.promise;
        }
        if (url.includes("/trpc/today.clearQuote")) {
          return trpcOk({
            cleared: false,
            observedAt: "2026-12-13T10:01:00.200000Z",
          });
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);
      await screen.findByText(highlightQuote.text);
      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
      });

      await user.keyboard("p");
      await waitFor(() => {
        expect(quoteCalls).toBe(2);
      });

      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await waitFor(() => {
        expect(quoteCalls).toBe(3);
      });

      const reloadResponse = trpcOk({
        quote: clearedNoteQuote,
        observedAt: "2026-12-13T10:01:00.300000Z",
      });
      const refreshResponse = trpcOk({
        quote: null,
        observedAt: "2026-12-13T10:02:00.400000Z",
      });

      if (order === "reload-first") {
        await act(async () => {
          reloadDeferred.resolve(reloadResponse);
        });
        await act(async () => {
          refreshDeferred.resolve(refreshResponse);
        });
      } else {
        await act(async () => {
          refreshDeferred.resolve(refreshResponse);
        });
        await act(async () => {
          reloadDeferred.resolve(reloadResponse);
        });
      }

      await user.click(screen.getByRole("tab", { name: /Recall/i }));
      await screen.findByText("Recall prompt for cleared Note.");
      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Quote of the Day" })
            .getAttribute("aria-pressed"),
        ).toBe("false");
      });
      cleanup();
    };

    try {
      await runOrder("reload-first");
      await runOrder("refresh-first");
    } finally {
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review dismisses stale Quote of the Day toasts when Refresh supersedes a settled Pin or Clear while keeping valid Pin toasts on stale Refresh [criterion:QOTD-RACE-2] [control:daily-quote-review-stale-toast]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const NOTE_PIN = "66666666-6666-4666-8666-666666666615";

    const highlightQuote = {
      kind: "highlight" as const,
      subject: { kind: "highlight" as const, highlightId: HIGHLIGHT_1 },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Rediscover Highlight for Daily Review stale toast race.",
      note: null,
      documentId: null,
      sourceTitle: "Book Toast",
      author: "Author T",
      attributedTo: "Author T",
      attributedWork: "Book Toast",
      provenance: "verified" as const,
    };
    const newerNoteQuote = {
      kind: "note" as const,
      subject: { kind: "note" as const, noteId: NOTE_PIN },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:01:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      title: "Newer Recall Note Superseding Pin Toast",
      bodyMarkdown: "Pinned via REST before Refresh settled.",
    };
    const plan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 1,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: highlightQuote.text,
          note: null,
          title: "Book Toast",
          author: "Author T",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      recall: [
        {
          cardId: CARD_1,
          subject: { kind: "note", noteId: NOTE_PIN },
          mode: "qa",
          front: "Recall prompt for newer Note in stale toast race.",
          back: "Recall answer for newer Note.",
          documentId: null,
          documentTitle: null,
          documentAuthor: null,
          noteTitle: "Newer Recall Note Superseding Pin Toast",
          dueAt: "2026-12-13T00:00:00.000Z",
          elapsedDays: 0,
          scheduledDays: 1,
          state: 2,
          lastReviewAt: null,
          stability: 5,
          difficulty: 5,
          reps: 1,
          lapses: 0,
        },
      ],
      reflect: [],
    };

    const runCase = async (
      scenario:
        | "pin-then-newer-note"
        | "pin-then-newer-null"
        | "clear-then-newer-note"
        | "pin-then-stale-null",
    ) => {
      toast.dismiss();
      let quoteCalls = 0;
      let writeCalls = 0;
      const writeDeferred = Promise.withResolvers<Response>();
      const refreshDeferred = Promise.withResolvers<Response>();

      const mocked = async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal A",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(plan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/today.quote")) {
          quoteCalls += 1;
          if (quoteCalls === 1) {
            return trpcOk({
              quote:
                scenario === "clear-then-newer-note" ? highlightQuote : null,
              observedAt: "2026-12-13T10:00:00.100000Z",
            });
          }
          return refreshDeferred.promise;
        }
        if (url.includes("/trpc/today.pinQuote")) {
          writeCalls += 1;
          return writeDeferred.promise;
        }
        if (url.includes("/trpc/today.clearQuote")) {
          writeCalls += 1;
          return writeDeferred.promise;
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(
        <>
          <DailyReviewPage />
          <Toaster />
        </>,
      );
      await screen.findByText(highlightQuote.text);
      if (scenario === "clear-then-newer-note") {
        await waitFor(() => {
          expect(
            screen
              .getByRole("button", { name: "Pinned for Today" })
              .getAttribute("aria-pressed"),
          ).toBe("true");
        });
      }

      await user.keyboard("p");
      await waitFor(() => {
        expect(writeCalls).toBe(1);
      });
      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await waitFor(() => {
        expect(quoteCalls).toBe(2);
      });

      const readVisibleToastTitles = () =>
        Array.from(document.querySelectorAll('[data-slot="toast-title"]')).map(
          (node) => node.textContent ?? "",
        );

      if (scenario === "pin-then-newer-note") {
        await act(async () => {
          writeDeferred.resolve(
            trpcOk({
              quote: highlightQuote,
              observedAt: "2026-12-13T10:00:10.000000Z",
            }),
          );
        });
        await waitFor(() => {
          expect(readVisibleToastTitles()).toContain(
            "Pinned as Quote of the Day.",
          );
        });
        await act(async () => {
          refreshDeferred.resolve(
            trpcOk({
              quote: newerNoteQuote,
              observedAt: "2026-12-13T10:01:00.400000Z",
            }),
          );
        });
        await waitFor(() => {
          expect(
            screen
              .getByRole("button", { name: "Quote of the Day" })
              .getAttribute("aria-pressed"),
          ).toBe("false");
          expect(readVisibleToastTitles()).not.toContain(
            "Pinned as Quote of the Day.",
          );
        });
      } else if (scenario === "pin-then-newer-null") {
        await act(async () => {
          writeDeferred.resolve(
            trpcOk({
              quote: highlightQuote,
              observedAt: "2026-12-13T10:00:10.000000Z",
            }),
          );
        });
        await waitFor(() => {
          expect(readVisibleToastTitles()).toContain(
            "Pinned as Quote of the Day.",
          );
        });
        await act(async () => {
          refreshDeferred.resolve(
            trpcOk({
              quote: null,
              observedAt: "2026-12-13T10:01:00.400000Z",
            }),
          );
        });
        await waitFor(() => {
          expect(
            screen
              .getByRole("button", { name: "Quote of the Day" })
              .getAttribute("aria-pressed"),
          ).toBe("false");
          expect(readVisibleToastTitles()).not.toContain(
            "Pinned as Quote of the Day.",
          );
        });
      } else if (scenario === "clear-then-newer-note") {
        await act(async () => {
          writeDeferred.resolve(
            trpcOk({
              cleared: true,
              observedAt: "2026-12-13T10:00:10.000000Z",
            }),
          );
        });
        await waitFor(() => {
          expect(readVisibleToastTitles()).toContain(
            "Cleared Quote of the Day.",
          );
        });
        await act(async () => {
          refreshDeferred.resolve(
            trpcOk({
              quote: newerNoteQuote,
              observedAt: "2026-12-13T10:01:00.400000Z",
            }),
          );
        });
        await waitFor(() => {
          expect(readVisibleToastTitles()).not.toContain(
            "Cleared Quote of the Day.",
          );
        });
        await user.click(screen.getByRole("tab", { name: /Recall/i }));
        await screen.findByText(
          "Recall prompt for newer Note in stale toast race.",
        );
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
      } else {
        await act(async () => {
          writeDeferred.resolve(
            trpcOk({
              quote: highlightQuote,
              observedAt: "2026-12-13T10:00:10.000000Z",
            }),
          );
        });
        await waitFor(() => {
          expect(readVisibleToastTitles()).toContain(
            "Pinned as Quote of the Day.",
          );
        });
        await act(async () => {
          refreshDeferred.resolve(
            trpcOk({
              quote: null,
              observedAt: "2026-12-13T10:00:05.000000Z",
            }),
          );
        });
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
        expect(readVisibleToastTitles()).toContain(
          "Pinned as Quote of the Day.",
        );
      }

      cleanup();
      await act(async () => {
        toast.dismiss();
      });
    };

    try {
      await runCase("pin-then-newer-note");
      await runCase("pin-then-newer-null");
      await runCase("clear-then-newer-note");
      await runCase("pin-then-stale-null");
    } finally {
      await act(async () => {
        toast.dismiss();
      });
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review honors a newer focus quote result over Refresh in both delivery orders while dropping older focus results and cross-Space focus results [criterion:QOTD-RACE-2] [control:daily-quote-review-focus-refresh-order]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const SPACE_B = "22222222-2222-4222-8222-222222222222";

    const highlightQuote = {
      kind: "highlight" as const,
      subject: { kind: "highlight" as const, highlightId: HIGHLIGHT_1 },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Rediscover Highlight for focus versus Refresh observedAt race.",
      note: null,
      documentId: null,
      sourceTitle: "Book Focus",
      author: "Author F",
      attributedTo: "Author F",
      attributedWork: "Book Focus",
      provenance: "verified" as const,
    };
    const plan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 0,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: highlightQuote.text,
          note: null,
          title: "Book Focus",
          author: "Author F",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      recall: [],
      reflect: [],
    };

    const runScenario = async (
      scenario:
        "refresh-first" | "focus-first" | "stale-focus" | "space-switch",
    ) => {
      let spaceCall = 0;
      let quoteCalls = 0;
      let pinCalls = 0;
      let clearCalls = 0;
      const focusDeferred = Promise.withResolvers<Response>();
      const refreshDeferred = Promise.withResolvers<Response>();
      const spaceBQuoteDeferred = Promise.withResolvers<Response>();

      const mocked = async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          spaceCall += 1;
          const spaceIdForCall =
            scenario === "space-switch" && spaceCall >= 2 ? SPACE_B : SPACE_A;
          return trpcOk({
            id: spaceIdForCall,
            ownerId: OWNER_A,
            name: spaceIdForCall === SPACE_A ? "Personal A" : "Personal B",
            inboxSlug: spaceIdForCall === SPACE_A ? "almetia001" : "almetia002",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(plan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/today.quote")) {
          quoteCalls += 1;
          if (quoteCalls === 1) {
            return trpcOk({
              quote: highlightQuote,
              observedAt: "2026-12-13T10:00:00.100000Z",
            });
          }
          if (quoteCalls === 2) {
            return focusDeferred.promise;
          }
          if (quoteCalls === 3) {
            return refreshDeferred.promise;
          }
          return spaceBQuoteDeferred.promise;
        }
        if (url.includes("/trpc/today.pinQuote")) {
          pinCalls += 1;
          return trpcOk({
            quote: {
              ...highlightQuote,
              pinnedAt: "2026-12-13T10:00:05.000Z",
            },
            observedAt: "2026-12-13T10:00:05.000000Z",
          });
        }
        if (url.includes("/trpc/today.clearQuote")) {
          clearCalls += 1;
          return trpcOk({
            cleared: false,
            observedAt: "2026-12-13T10:00:06.000000Z",
          });
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);
      await screen.findByText(highlightQuote.text);
      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
      });

      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(() => {
        expect(quoteCalls).toBe(2);
      });

      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await waitFor(() => {
        expect(quoteCalls).toBeGreaterThanOrEqual(3);
      });

      if (scenario === "refresh-first") {
        await act(async () => {
          refreshDeferred.resolve(
            trpcOk({
              quote: highlightQuote,
              observedAt: "2026-12-13T10:00:01.000000Z",
            }),
          );
        });
        await act(async () => {
          focusDeferred.resolve(
            trpcOk({
              quote: null,
              observedAt: "2026-12-13T10:00:03.000000Z",
            }),
          );
        });
        await waitFor(() => {
          expect(
            screen
              .getByRole("button", { name: "Quote of the Day" })
              .getAttribute("aria-pressed"),
          ).toBe("false");
        });
        await user.keyboard("p");
        await waitFor(() => {
          expect(pinCalls).toBe(1);
          expect(clearCalls).toBe(0);
        });
      } else if (scenario === "focus-first") {
        await act(async () => {
          focusDeferred.resolve(
            trpcOk({
              quote: null,
              observedAt: "2026-12-13T10:00:03.000000Z",
            }),
          );
        });
        await act(async () => {
          refreshDeferred.resolve(
            trpcOk({
              quote: highlightQuote,
              observedAt: "2026-12-13T10:00:01.000000Z",
            }),
          );
        });
        await waitFor(() => {
          expect(
            screen
              .getByRole("button", { name: "Quote of the Day" })
              .getAttribute("aria-pressed"),
          ).toBe("false");
        });
        await user.keyboard("p");
        await waitFor(() => {
          expect(pinCalls).toBe(1);
          expect(clearCalls).toBe(0);
        });
      } else if (scenario === "stale-focus") {
        await act(async () => {
          refreshDeferred.resolve(
            trpcOk({
              quote: null,
              observedAt: "2026-12-13T10:00:02.000000Z",
            }),
          );
        });
        await waitFor(() => {
          expect(
            screen
              .getByRole("button", { name: "Quote of the Day" })
              .getAttribute("aria-pressed"),
          ).toBe("false");
        });
        await act(async () => {
          focusDeferred.resolve(
            trpcOk({
              quote: highlightQuote,
              observedAt: "2026-12-13T10:00:00.500000Z",
            }),
          );
        });
        expect(
          screen
            .getByRole("button", { name: "Quote of the Day" })
            .getAttribute("aria-pressed"),
        ).toBe("false");
      } else {
        await waitFor(() => {
          expect(quoteCalls).toBe(4);
        });
        await act(async () => {
          refreshDeferred.resolve(
            trpcOk({
              quote: highlightQuote,
              observedAt: "2026-12-13T10:00:01.000000Z",
            }),
          );
          spaceBQuoteDeferred.resolve(
            trpcOk({
              quote: null,
              observedAt: "2026-12-13T10:00:02.000000Z",
            }),
          );
        });
        await act(async () => {
          focusDeferred.resolve(
            trpcOk({
              quote: highlightQuote,
              observedAt: "2026-12-13T10:00:04.000000Z",
            }),
          );
        });
        expect(
          screen
            .getByRole("button", { name: "Quote of the Day" })
            .getAttribute("aria-pressed"),
        ).toBe("false");
      }

      cleanup();
    };

    try {
      await runScenario("refresh-first");
      await runScenario("focus-first");
      await runScenario("stale-focus");
      await runScenario("space-switch");
    } finally {
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review does not announce Pinned success when Space midnight expires the pin before settlement [criterion:QOTD-1] [criterion:QOTD-4] [control:daily-quote-review-midnight-pin-toast]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const originalDateNow = Date.now;
    const utcMidnightIso = "2026-12-14T00:00:00.000Z";
    let nowMs = Date.parse("2026-12-13T23:59:59.500Z");

    const highlightQuote = {
      kind: "highlight" as const,
      subject: { kind: "highlight" as const, highlightId: HIGHLIGHT_1 },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T23:59:59.500Z",
      expiresAt: utcMidnightIso,
      text: "Highlight pinned right before UTC midnight.",
      note: null,
      documentId: null,
      sourceTitle: "Midnight Book",
      author: "Author M",
      attributedTo: "Author M",
      attributedWork: "Midnight Book",
      provenance: "verified" as const,
    };
    const plan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 0,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: highlightQuote.text,
          note: null,
          title: "Midnight Book",
          author: "Author M",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      recall: [],
      reflect: [],
    };

    const readVisibleToastTitles = () =>
      Array.from(document.querySelectorAll('[data-slot="toast-title"]')).map(
        (node) => node.textContent ?? "",
      );

    try {
      Date.now = () => nowMs;

      const pinDeferred = Promise.withResolvers<Response>();
      let pinCalls = 0;
      const mocked = async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal A",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(plan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/today.quote")) {
          return trpcOk({
            quote: null,
            observedAt: "2026-12-13T23:59:59.100000Z",
          });
        }
        if (url.includes("/trpc/today.pinQuote")) {
          pinCalls += 1;
          if (pinCalls === 1) {
            return pinDeferred.promise;
          }
          return trpcOk({
            quote: highlightQuote,
            observedAt: "2026-12-13T23:59:59.900000Z",
          });
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };
      Reflect.set(globalThis, "fetch", mocked);

      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(
        <>
          <DailyReviewPage />
          <Toaster />
        </>,
      );
      await screen.findByText(highlightQuote.text);

      await user.keyboard("p");
      await waitFor(() => {
        expect(pinCalls).toBe(1);
      });

      nowMs = Date.parse("2026-12-14T00:00:00.250Z");
      await act(async () => {
        pinDeferred.resolve(
          trpcOk({
            quote: highlightQuote,
            observedAt: "2026-12-13T23:59:59.600000Z",
          }),
        );
      });

      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Quote of the Day" })
            .getAttribute("aria-pressed"),
        ).toBe("false");
        expect(readVisibleToastTitles()).toContain(
          "Quote of the Day expired at midnight. Pin again for today.",
        );
      });
      expect(readVisibleToastTitles()).not.toContain(
        "Pinned as Quote of the Day.",
      );

      await user.keyboard("p");
      await waitFor(() => {
        expect(pinCalls).toBe(2);
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
        expect(readVisibleToastTitles()).toContain(
          "Pinned as Quote of the Day.",
        );
      });
    } finally {
      cleanup();
      await act(async () => {
        toast.dismiss();
      });
      Date.now = originalDateNow;
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });

  test("Daily Review applies a newer buffered quote read after a failed second write in both Pin and Clear directions while dropping stale reads [criterion:QOTD-RACE-2] [control:daily-quote-review-second-write-error]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const { toast } = await import("@almetia/ui");

    const initialHighlightQuote = {
      kind: "highlight" as const,
      subject: { kind: "highlight" as const, highlightId: HIGHLIGHT_1 },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Highlight for failed second write buffered read race.",
      note: null,
      documentId: null,
      sourceTitle: "Book A",
      author: "Author A",
      attributedTo: "Author A",
      attributedWork: "Book A",
      provenance: "verified" as const,
    };
    const rePinnedHighlightQuote = {
      ...initialHighlightQuote,
      pinnedAt: "2026-12-13T10:02:00.000Z",
    };

    const plan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 0,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: initialHighlightQuote.text,
          note: null,
          title: "Book A",
          author: "Author A",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      recall: [],
      reflect: [],
    };

    const makeErrorResponse = (message: string) =>
      new Response(
        JSON.stringify({
          error: {
            json: {
              message,
              code: -32603,
              data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
            },
          },
        }),
        { status: 500, headers: { "content-type": "application/json" } },
      );

    const runScenario = async (
      scenario:
        | "clear-then-failed-pin-focus"
        | "clear-then-failed-pin-refresh"
        | "pin-then-failed-clear-focus"
        | "stale-read-dropped",
    ) => {
      let quoteCall = 0;
      let pinCalls = 0;
      let clearCalls = 0;
      const heldRead = Promise.withResolvers<Response>();
      const secondWrite = Promise.withResolvers<Response>();

      const mocked = async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/trpc/space.me")) {
          return trpcOk({
            id: SPACE_A,
            ownerId: OWNER_A,
            name: "Personal A",
            inboxSlug: "almetia001",
            plan: "pro",
            createdAt: "2026-11-01T00:00:00.000Z",
          });
        }
        if (url.includes("/trpc/review.daily")) {
          return trpcOk(plan);
        }
        if (url.includes("/trpc/projects.list")) {
          return trpcOk({ projects: [] });
        }
        if (url.includes("/trpc/today.quote")) {
          quoteCall += 1;
          if (quoteCall === 1) {
            return trpcOk({
              quote:
                scenario === "pin-then-failed-clear-focus"
                  ? null
                  : initialHighlightQuote,
              observedAt: "2026-12-13T10:00:00.100000Z",
            });
          }
          return heldRead.promise;
        }
        if (url.includes("/trpc/today.clearQuote")) {
          clearCalls += 1;
          if (scenario === "pin-then-failed-clear-focus" && clearCalls === 1) {
            return secondWrite.promise;
          }
          return trpcOk({
            cleared: true,
            observedAt:
              clearCalls === 1
                ? "2026-12-13T10:01:00.000000Z"
                : "2026-12-13T10:04:00.000000Z",
          });
        }
        if (url.includes("/trpc/today.pinQuote")) {
          pinCalls += 1;
          if (scenario === "pin-then-failed-clear-focus") {
            return trpcOk({
              quote:
                pinCalls === 1 ? initialHighlightQuote : rePinnedHighlightQuote,
              observedAt:
                pinCalls === 1
                  ? "2026-12-13T10:01:00.000000Z"
                  : "2026-12-13T10:04:00.000000Z",
            });
          }
          return secondWrite.promise;
        }
        if (url.includes("/trpc/review.listPendingAgentReviews")) {
          return trpcOk({ items: [] });
        }
        return trpcOk({});
      };

      Reflect.set(globalThis, "fetch", mocked);
      try {
        const { default: DailyReviewPage } =
          await import("@/app/(portal)/review/page");
        render(<DailyReviewPage />);
        await screen.findByText(initialHighlightQuote.text);

        if (scenario === "pin-then-failed-clear-focus") {
          await waitFor(() => {
            expect(
              screen
                .getByRole("button", { name: "Quote of the Day" })
                .getAttribute("aria-pressed"),
            ).toBe("false");
          });
        } else {
          await waitFor(() => {
            expect(
              screen
                .getByRole("button", { name: "Pinned for Today" })
                .getAttribute("aria-pressed"),
            ).toBe("true");
          });
        }

        if (scenario === "clear-then-failed-pin-refresh") {
          await user.click(screen.getByRole("button", { name: "Refresh" }));
        } else {
          await act(async () => {
            window.dispatchEvent(new Event("focus"));
          });
        }
        await waitFor(() => {
          expect(quoteCall).toBe(2);
        });

        await user.keyboard("p");
        if (scenario === "pin-then-failed-clear-focus") {
          await waitFor(() => {
            expect(pinCalls).toBe(1);
            expect(
              screen
                .getByRole("button", { name: "Pinned for Today" })
                .getAttribute("aria-pressed"),
            ).toBe("true");
          });
        } else {
          await waitFor(() => {
            expect(clearCalls).toBe(1);
            expect(
              screen
                .getByRole("button", { name: "Quote of the Day" })
                .getAttribute("aria-pressed"),
            ).toBe("false");
          });
        }

        await user.keyboard("p");
        await waitFor(() => {
          expect(
            scenario === "pin-then-failed-clear-focus" ? clearCalls : pinCalls,
          ).toBe(1);
        });

        await act(async () => {
          heldRead.resolve(
            trpcOk(
              scenario === "pin-then-failed-clear-focus"
                ? { quote: null, observedAt: "2026-12-13T10:03:00.000000Z" }
                : scenario === "stale-read-dropped"
                  ? {
                      quote: initialHighlightQuote,
                      observedAt: "2026-12-13T10:00:30.000000Z",
                    }
                  : {
                      quote: rePinnedHighlightQuote,
                      observedAt: "2026-12-13T10:03:00.000000Z",
                    },
            ),
          );
        });

        await act(async () => {
          secondWrite.resolve(makeErrorResponse("Second write failed"));
        });

        await waitFor(() => {
          expect(screen.getByRole("alert").textContent).toContain(
            "Second write failed",
          );
        });

        if (scenario === "pin-then-failed-clear-focus") {
          expect(
            screen
              .getByRole("button", { name: "Quote of the Day" })
              .getAttribute("aria-pressed"),
          ).toBe("false");
          await user.keyboard("p");
          await waitFor(() => {
            expect(pinCalls).toBe(2);
            expect(clearCalls).toBe(1);
          });
        } else if (scenario === "stale-read-dropped") {
          expect(
            screen
              .getByRole("button", { name: "Quote of the Day" })
              .getAttribute("aria-pressed"),
          ).toBe("false");
        } else {
          expect(
            screen
              .getByRole("button", { name: "Pinned for Today" })
              .getAttribute("aria-pressed"),
          ).toBe("true");
          await user.keyboard("p");
          await waitFor(() => {
            expect(clearCalls).toBe(2);
            expect(pinCalls).toBe(1);
          });
        }
      } finally {
        cleanup();
        await act(async () => {
          toast.dismiss();
        });
        Reflect.set(globalThis, "fetch", originalFetch);
      }
    };

    await runScenario("clear-then-failed-pin-focus");
    await runScenario("clear-then-failed-pin-refresh");
    await runScenario("pin-then-failed-clear-focus");
    await runScenario("stale-read-dropped");
  });

  test("Daily Review keeps Pin button focusable while busy so repeated Enter during Clear or after failed Pin never triggers Rediscover Continue [criterion:QOTD-RACE-1] [criterion:QOTD-A11Y-1] [control:daily-quote-review-pin-button-enter-focus]", async () => {
    const user = userEvent.setup();
    const originalFetch = globalThis.fetch;
    const { toast } = await import("@almetia/ui");

    const highlightQuote = {
      kind: "highlight" as const,
      subject: { kind: "highlight" as const, highlightId: HIGHLIGHT_1 },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Highlight for repeated Enter Pin button focus guard.",
      note: null,
      documentId: null,
      sourceTitle: "Book A",
      author: "Author A",
      attributedTo: "Author A",
      attributedWork: "Book A",
      provenance: "verified" as const,
    };

    const plan: DailyReviewPlan = {
      projectId: null,
      projectPaused: false,
      seed: 20261213,
      totalDueRecall: 0,
      rediscover: [
        {
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          text: highlightQuote.text,
          note: null,
          title: "Book A",
          author: "Author A",
          documentId: null,
          isFavorite: false,
          lastSeenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      recall: [],
      reflect: [],
    };

    let clearCalls = 0;
    let pinCalls = 0;
    let recordEventCalls = 0;
    const clearDeferred = Promise.withResolvers<Response>();
    const firstPinDeferred = Promise.withResolvers<Response>();
    const secondPinDeferred = Promise.withResolvers<Response>();

    const mocked = async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_A,
          ownerId: OWNER_A,
          name: "Personal A",
          inboxSlug: "almetia001",
          plan: "pro",
          createdAt: "2026-11-01T00:00:00.000Z",
        });
      }
      if (url.includes("/trpc/review.daily")) {
        return trpcOk(plan);
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({
          quote: highlightQuote,
          observedAt: "2026-12-13T10:00:00.100000Z",
        });
      }
      if (url.includes("/trpc/today.clearQuote")) {
        clearCalls += 1;
        return clearDeferred.promise;
      }
      if (url.includes("/trpc/today.pinQuote")) {
        pinCalls += 1;
        return pinCalls === 1
          ? firstPinDeferred.promise
          : secondPinDeferred.promise;
      }
      if (url.includes("/trpc/review.recordEvents")) {
        recordEventCalls += 1;
        return trpcOk({ outcomes: [] });
      }
      if (url.includes("/trpc/review.listPendingAgentReviews")) {
        return trpcOk({ items: [] });
      }
      return trpcOk({});
    };

    Reflect.set(globalThis, "fetch", mocked);
    try {
      const { default: DailyReviewPage } =
        await import("@/app/(portal)/review/page");
      render(<DailyReviewPage />);
      await screen.findByText(highlightQuote.text);

      const pinnedButton = await screen.findByRole("button", {
        name: "Pinned for Today",
      });
      pinnedButton.focus();
      expect(document.activeElement).toBe(pinnedButton);

      await user.keyboard("{Enter}");
      await waitFor(() => {
        expect(clearCalls).toBe(1);
      });

      const unpinningButton = screen.getByRole("button", {
        name: "Unpinning...",
      });
      expect(unpinningButton.hasAttribute("disabled")).toBe(false);
      expect(unpinningButton.getAttribute("aria-disabled")).toBe("true");
      expect(document.activeElement).toBe(unpinningButton);

      await user.keyboard("{Enter}");
      expect(clearCalls).toBe(1);
      expect(recordEventCalls).toBe(0);
      expect(screen.getByText(highlightQuote.text)).toBeTruthy();

      await act(async () => {
        clearDeferred.resolve(
          trpcOk({
            cleared: true,
            observedAt: "2026-12-13T10:01:00.000000Z",
          }),
        );
      });

      await waitFor(() => {
        const unpinnedButton = screen.getByRole("button", {
          name: "Quote of the Day",
        });
        expect(unpinnedButton.getAttribute("aria-pressed")).toBe("false");
        expect(document.activeElement).toBe(unpinnedButton);
      });

      await user.keyboard("{Enter}");
      await waitFor(() => {
        expect(pinCalls).toBe(1);
      });

      const pinningButton = screen.getByRole("button", {
        name: "Pinning...",
      });
      expect(pinningButton.hasAttribute("disabled")).toBe(false);
      expect(pinningButton.getAttribute("aria-disabled")).toBe("true");
      expect(document.activeElement).toBe(pinningButton);

      await user.keyboard("{Enter}");
      expect(pinCalls).toBe(1);
      expect(recordEventCalls).toBe(0);

      await act(async () => {
        firstPinDeferred.resolve(
          new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Pin HTTP 500 during Enter focus test",
                  code: -32603,
                  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                },
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          ),
        );
      });

      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toContain(
          "Pin HTTP 500 during Enter focus test",
        );
        expect(document.activeElement).toBe(
          screen.getByRole("button", { name: "Quote of the Day" }),
        );
      });

      await user.keyboard("{Enter}");
      await waitFor(() => {
        expect(pinCalls).toBe(2);
      });
      expect(recordEventCalls).toBe(0);

      await act(async () => {
        secondPinDeferred.resolve(
          trpcOk({
            quote: highlightQuote,
            observedAt: "2026-12-13T10:02:00.000000Z",
          }),
        );
      });

      await waitFor(() => {
        expect(
          screen
            .getByRole("button", { name: "Pinned for Today" })
            .getAttribute("aria-pressed"),
        ).toBe("true");
      });
      expect(recordEventCalls).toBe(0);
    } finally {
      cleanup();
      await act(async () => {
        toast.dismiss();
      });
      Reflect.set(globalThis, "fetch", originalFetch);
    }
  });
});
