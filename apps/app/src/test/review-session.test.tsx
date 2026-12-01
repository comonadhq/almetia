import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseNoteReferences, type ReviewEventInput } from "@almetia/schemas";
import {
  type ReflectDraftInput,
  type SavedReflectNote,
  saveReflectNote,
} from "@/components/review/reflect-card";
import {
  advanceReviewSession,
  applyQueuedEventsToPlan,
  createInitialReviewSessionState,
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
  clearOfflineStore,
  createOfflineStore,
  enqueueOfflineReviewEvent,
  ensureOfflineSpace,
  type FlushOfflineReviewQueueResult,
  flushOfflineReviewQueue,
  getOfflineStoreGeneration,
  listOfflineNoteDrafts,
  listOfflineReviewEvents,
  OfflineStoreStaleGenerationError,
  readCachedDailyReviewPlan,
  readOfflineStoreSpaceId,
  resetDefaultOfflineStoreForTests,
} from "@/lib/offline-store";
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

  test("advanceReviewSession blocks rating unrevealed Recall cards and orders Rediscover -> Recall -> Reflect", () => {
    const reflectArrow: (
      input: ReflectDraftInput,
    ) => Promise<SavedReflectNote> = saveReflectNote;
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
    state = advanceReviewSession(state, { type: "load", plan, nowMs: 1_000 });

    const first = selectCurrentReviewItem(state);
    expect(first?.kind).toBe("rediscover");
    if (first === null) throw new Error("Expected rediscover item");

    const rediscoverEvent: ReviewEventInput = {
      mode: "rediscover",
      clientEventId: createClientEventId(),
      subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
      reviewedAt: "2026-12-01T12:00:00.000Z",
    };
    state = advanceReviewSession(state, {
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
    const blocked = advanceReviewSession(state, {
      type: "complete_current",
      key: second.key,
      event: recallEvent,
    });
    expect(blocked.completedCount).toBe(1);
    expect(selectCurrentReviewItem(blocked)?.kind).toBe("recall");

    state = advanceReviewSession(state, { type: "reveal_recall" });
    expect(state.revealed).toBe(true);
    state = advanceReviewSession(state, {
      type: "complete_current",
      key: second.key,
      event: recallEvent,
      nowMs: 3_000,
    });
    expect(state.completedCount).toBe(2);
    expect(selectCurrentReviewItem(state)?.kind).toBe("reflect");
  });

  test("runs mixed Rediscover, Cloze Recall with shortcuts, and Reflect citing two Highlights offline, then flushes via tRPC sync.push with 0 /v1 calls", async () => {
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
      await import("@/app/(portal)/recall/page");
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
    await user.type(bodyBox, "Combining @Spaced");
    await user.keyboard("{Control>} {/Control}");
    const firstMention = await screen.findByRole("option", {
      name: /Spaced retrieval builds durable memory traces/i,
    });
    await user.click(firstMention);
    await user.type(bodyBox, "with @Testing");
    await user.keyboard("{Control>} {/Control}");
    const secondMention = await screen.findByRole("option", {
      name: /Testing/i,
    });
    await user.click(secondMention);
    await user.type(bodyBox, "explains durable recall.");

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
    const refs = parseNoteReferences(queuedDrafts[0]?.bodyMarkdown ?? "");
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
      await import("@/app/(portal)/recall/page");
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
      await import("@/app/(portal)/recall/page");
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
      await import("@/app/(portal)/recall/page");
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
      await import("@/app/(portal)/recall/page");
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
      await import("@/app/(portal)/recall/page");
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
    await screen.findByText(/Session complete · 1 reviewed/i);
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
      await import("@/app/(portal)/recall/page");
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
      await import("@/app/(portal)/recall/page");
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
      expect(screen.getByText(/Session complete · 1 reviewed/i)).toBeTruthy();
    });
  });

  test("does not repopulate offline review cache or UI when sign-out clears storage while initial load is in flight", async () => {
    let resolveDocuments: ((res: Response) => void) | null = null;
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
        return new Promise<Response>((resolve) => {
          resolveDocuments = resolve;
        });
      }
      return trpcOk({});
    };
    globalThis.fetch = mockFetch as typeof fetch;

    const { default: DailyRecallPage } =
      await import("@/app/(portal)/recall/page");
    render(<DailyRecallPage />);

    await waitFor(() => {
      expect(spaceMeResolved).toBe(true);
      expect(reviewDailyResolved).toBe(true);
      expect(resolveDocuments).not.toBeNull();
    });

    await act(async () => {
      await clearOfflineStore();
    });

    await act(async () => {
      resolveDocuments?.(trpcOk({ documents: [] }));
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
      await import("@/app/(portal)/recall/page");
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
      saveReflectNote({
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

  test("preserves unfinished Reflection title and answer when switching review modes and clears them on sign-out", async () => {
    const user = userEvent.setup();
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
        return trpcOk(makePlan());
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
      await import("@/app/(portal)/recall/page");
    render(<DailyRecallPage />);

    await screen.findByText("Spaced retrieval builds durable memory traces.");
    await user.click(screen.getByRole("tab", { name: /Reflect/i }));

    const titleInput = (await screen.findByRole("textbox", {
      name: "Reflection Note title",
    })) as HTMLInputElement;
    const answerBox = screen.getByRole("textbox", {
      name: "Reflection answer",
    }) as HTMLTextAreaElement;

    await user.clear(titleInput);
    await user.type(titleInput, "My Preserved Reflection");
    await user.type(answerBox, "Draft synthesis across modes.");

    await user.click(screen.getByRole("tab", { name: /Recall/i }));
    await screen.findByRole("button", { name: /Reveal Answer/i });

    await user.click(screen.getByRole("tab", { name: /Reflect/i }));
    const restoredTitle = (await screen.findByRole("textbox", {
      name: "Reflection Note title",
    })) as HTMLInputElement;
    const restoredAnswer = screen.getByRole("textbox", {
      name: "Reflection answer",
    }) as HTMLTextAreaElement;

    expect(restoredTitle.value).toBe("My Preserved Reflection");
    expect(restoredAnswer.value).toBe("Draft synthesis across modes.");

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
      await import("@/app/(portal)/recall/page");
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
    await screen.findByText(/Session complete · 1 reviewed/i);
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
      await import("@/app/(portal)/recall/page");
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

    await screen.findByText(/Session complete · 1 reviewed/i);
    expect(screen.queryByRole("button", { name: /Reveal Answer/i })).toBeNull();
  });
});
