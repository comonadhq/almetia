import {
  act,
  cleanup,
  fireEvent,
  readTrpcInput,
  render,
  screen,
  TestNextRedirectError,
  testNavigation,
  trpcOk,
  userEvent,
  waitFor,
  within,
} from "./setup";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  parseNoteReferences,
  PinTodayQuoteInputSchema,
} from "@almetia/schemas";
import { z } from "zod";
import type { DailyReviewPlan } from "@/lib/api";
import { safePostAuthPath } from "@/lib/auth/internal-path";
import {
  clearOfflineStore,
  createOfflineStore,
  listOfflineNoteDrafts,
  resetDefaultOfflineStoreForTests,
} from "@/lib/offline-store";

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

const RecordEventsInputSchema = z.object({
  events: z.array(
    z.object({
      clientEventId: z.string(),
      mode: z.string(),
      rating: z.number().optional(),
    }),
  ),
});

const CreateNoteInputSchema = z.object({
  title: z.string(),
  slug: z.string(),
  bodyMarkdown: z.string(),
  links: z.array(z.unknown()).optional(),
});

function installFetchMock(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
): void {
  const mocked = async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    return handler(url, init);
  };
  Reflect.set(globalThis, "fetch", mocked);
}

function makeMultiItemPlan(projectId: string | null = null): DailyReviewPlan {
  return {
    projectId,
    projectPaused: false,
    seed: 20261207,
    totalDueRecall: 1,
    rediscover: [
      {
        subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
        text: "Spaced retrieval builds durable memory traces.",
        note: "Chapter 2.",
        title: "Make It Stick",
        author: "Brown et al.",
        documentId: null,
        isFavorite: true,
        lastSeenAt: null,
        createdAt: "2026-11-29T10:00:00.000Z",
      },
      {
        subject: { kind: "highlight", highlightId: HIGHLIGHT_2 },
        text: "Interleaved practice sharpens discrimination across concepts.",
        note: null,
        title: "Make It Stick",
        author: "Brown et al.",
        documentId: null,
        isFavorite: false,
        lastSeenAt: null,
        createdAt: "2026-11-29T11:00:00.000Z",
      },
    ],
    recall: [
      {
        cardId: CARD_1,
        subject: { kind: "highlight", highlightId: HIGHLIGHT_2 },
        mode: "cloze",
        front: "Testing {{c1::active retrieval}} beats passive rereading.",
        back: "Retrieval practice strengthens consolidation.",
        dueAt: "2026-12-07T08:00:00.000Z",
        stability: 1.5,
        difficulty: 5.0,
        elapsedDays: 0,
        scheduledDays: 1,
        reps: 1,
        lapses: 0,
        state: 2,
        lastReviewAt: "2026-12-06T08:00:00.000Z",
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

describe("Review hotkeys, single-grade guard, Skip Undo, and ShortcutHelpDialog [control:b03-review-hotkeys-fsrs]", () => {
  beforeEach(async () => {
    resetDefaultOfflineStoreForTests(createOfflineStore({ indexedDB: null }));
    await clearOfflineStore();
    testNavigation.pathname = "/review";
    testNavigation.pushed = [];
    testNavigation.redirected = [];
    testNavigation.searchParams = new URLSearchParams();
  });

  afterEach(async () => {
    cleanup();
    globalThis.fetch = originalFetch;
    await clearOfflineStore();
    resetDefaultOfflineStoreForTests(null);
  });

  test("grades once on 1-4 from focused buttons, pauses under shift+? modal, yields Space on buttons, skips with s + Undo, and renders per-mode TabsPanel counts", async () => {
    const user = userEvent.setup();
    const recordEventsPayloads: {
      readonly mode: string;
      readonly rating?: number;
    }[] = [];
    let resolveRecallRecord: (() => void) | null = null;

    installFetchMock((url, init) => {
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
        return trpcOk(makeMultiItemPlan());
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/review.listPendingAgentReviews")) {
        return trpcOk({ items: [] });
      }
      if (url.includes("/trpc/review.recordEvents")) {
        const parsed = RecordEventsInputSchema.parse(readTrpcInput(url, init));
        for (const ev of parsed.events) {
          recordEventsPayloads.push({
            mode: ev.mode,
            ...(ev.rating !== undefined ? { rating: ev.rating } : {}),
          });
        }
        if (parsed.events.some((ev) => ev.mode === "recall")) {
          return new Promise<Response>((resolve) => {
            resolveRecallRecord = () =>
              resolve(
                trpcOk({
                  outcomes: parsed.events.map((ev) => ({
                    clientEventId: ev.clientEventId,
                    status: "recorded",
                    eventId: "88888888-8888-4888-8888-888888888801",
                  })),
                }),
              );
          });
        }
        return trpcOk({
          outcomes: parsed.events.map((ev) => ({
            clientEventId: ev.clientEventId,
            status: "recorded",
            eventId: "88888888-8888-4888-8888-888888888802",
          })),
        });
      }
      return trpcOk({});
    });

    const { AppShell } = await import("@/components/app-shell");
    const { default: DailyReviewPage } =
      await import("@/app/(portal)/review/page");
    render(
      <AppShell userEmail="reader@almetia.test">
        <DailyReviewPage />
      </AppShell>,
    );

    await screen.findByText("Spaced retrieval builds durable memory traces.");
    expect(screen.getByRole("tabpanel")).toBeTruthy();
    expect(screen.getByText(/4 remaining/i)).toBeTruthy();

    await user.click(
      within(screen.getByRole("main")).getByRole("button", {
        name: /Shortcuts/i,
      }),
    );
    const buttonHelpDialog = await screen.findByRole("dialog", {
      name: "Keyboard shortcuts",
    });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(buttonHelpDialog.textContent).toContain("General");
    expect(buttonHelpDialog.textContent).toContain("Open command palette");
    expect(buttonHelpDialog.textContent).toContain("Review");
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Keyboard shortcuts" }),
      ).toBeNull();
    });

    const continueBtn = screen.getByRole("button", { name: "Continue" });
    const skipBtn = screen.getByRole("button", { name: "Skip" });
    expect(continueBtn.getAttribute("aria-keyshortcuts")).toBe("Space");
    expect(skipBtn.getAttribute("aria-keyshortcuts")).toBe("S");

    fireEvent.keyDown(document.body, { key: "s", code: "KeyS" });
    await screen.findByText(
      "Interleaved practice sharpens discrimination across concepts.",
    );
    expect(recordEventsPayloads).toEqual([]);
    expect(screen.getByText(/3 remaining/i)).toBeTruthy();

    const undoButton = await screen.findByRole("button", {
      name: /Undo skip/i,
    });
    await user.click(undoButton);
    await screen.findByText("Spaced retrieval builds durable memory traces.");
    expect(screen.getByText(/4 remaining/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Undo skip/i })).toBeNull();

    const recallTab = screen.getByRole("tab", { name: /Recall/i });
    await user.click(recallTab);
    await screen.findByRole("button", { name: "Reveal Answer" });
    expect(screen.getByText(/1 remaining/i)).toBeTruthy();
    expect(screen.queryByText(/4 remaining/i)).toBeNull();

    const revealBtn = screen.getByRole("button", { name: "Reveal Answer" });
    expect(revealBtn.getAttribute("aria-keyshortcuts")).toBeTruthy();
    const skipRecallBtn = screen.getByRole("button", { name: "Skip" });
    skipRecallBtn.focus();
    const yieldSpace = new KeyboardEvent("keydown", {
      key: " ",
      code: "Space",
      bubbles: true,
      cancelable: true,
    });
    skipRecallBtn.dispatchEvent(yieldSpace);
    expect(yieldSpace.defaultPrevented).toBe(false);
    expect(screen.queryByRole("button", { name: /Good/i })).toBeNull();

    await user.click(revealBtn);
    const goodBtn = await screen.findByRole("button", { name: /Good/i });
    expect(goodBtn.getAttribute("aria-keyshortcuts")).toBe("3");

    fireEvent.keyDown(document.body, {
      key: "?",
      code: "Slash",
      shiftKey: true,
    });
    const helpDialog = await screen.findByRole("dialog", {
      name: "Keyboard shortcuts",
    });
    expect(helpDialog.textContent).toContain("Review");
    expect(helpDialog.textContent).toContain("Rate Good");
    expect(helpDialog.textContent).toContain("Skip card");

    fireEvent.keyDown(helpDialog, { key: "3", code: "Digit3" });
    fireEvent.keyDown(helpDialog, { key: "s", code: "KeyS" });
    expect(recordEventsPayloads).toEqual([]);

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Keyboard shortcuts" }),
      ).toBeNull();
    });

    goodBtn.focus();
    fireEvent.keyDown(goodBtn, { key: "3", code: "Digit3" });
    fireEvent.keyDown(goodBtn, { key: "4", code: "Digit4" });
    fireEvent.keyDown(goodBtn, { key: "3", code: "Digit3" });

    await waitFor(() => {
      expect(resolveRecallRecord).not.toBeNull();
    });
    expect(recordEventsPayloads).toEqual([{ mode: "recall", rating: 3 }]);

    await act(async () => {
      resolveRecallRecord?.();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await screen.findByText("1 reviewed so far");
    expect(screen.queryByText(/Session complete/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy();
  });

  test("submits Reflect via mod+enter shortcut inside the Reflection textarea", async () => {
    const user = userEvent.setup();
    const createdNotes: {
      readonly title: string;
      readonly bodyMarkdown: string;
      readonly links?: readonly unknown[];
    }[] = [];

    installFetchMock((url, init) => {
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
        return trpcOk(makeMultiItemPlan());
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/review.listPendingAgentReviews")) {
        return trpcOk({ items: [] });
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
      if (url.includes("/trpc/review.recordEvents")) {
        const parsed = RecordEventsInputSchema.parse(readTrpcInput(url, init));
        return trpcOk({
          outcomes: parsed.events.map((ev) => ({
            clientEventId: ev.clientEventId,
            status: "recorded",
            eventId: "88888888-8888-4888-8888-888888888803",
          })),
        });
      }
      if (url.includes("/trpc/notes.create")) {
        const parsed = CreateNoteInputSchema.parse(readTrpcInput(url, init));
        createdNotes.push(parsed);
        return trpcOk({
          note: {
            id: "99999999-9999-4999-8999-999999999911",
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
    });

    const { default: DailyReviewPage } =
      await import("@/app/(portal)/review/page");
    render(<DailyReviewPage />);

    await screen.findByText("Spaced retrieval builds durable memory traces.");
    await user.click(screen.getByRole("tab", { name: /Reflect/i }));

    const answerBox = await screen.findByRole("textbox", {
      name: "Reflection answer",
    });
    const saveButton = screen.getByRole("button", {
      name: "Save Reflection Note",
    });
    expect(saveButton.getAttribute("aria-keyshortcuts")).toBeTruthy();

    await user.click(answerBox);
    await user.type(answerBox, "Spacing multiplies retrieval strength.");
    fireEvent.keyDown(answerBox, {
      key: "Enter",
      code: "Enter",
      ctrlKey: true,
    });

    await screen.findByText("1 reviewed so far");
    expect(screen.queryByText(/Session complete/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy();
    expect(createdNotes).toHaveLength(1);
    const savedBody = createdNotes[0]?.bodyMarkdown ?? "";
    expect(savedBody).toContain("Spacing multiplies retrieval strength.");
    expect(savedBody).toContain(
      `[Source](almetia://highlight/${HIGHLIGHT_1}?rel=supports)`,
    );
    expect(createdNotes[0]?.links).toEqual([
      { toType: "highlight", toId: HIGHLIGHT_1, relation: "supports" },
    ]);
  });
});

describe("Lazy Reflect mentions, durable source auto-links, and /recall redirect [control:b03-lazy-mentions-redirect]", () => {
  beforeEach(async () => {
    resetDefaultOfflineStoreForTests(createOfflineStore({ indexedDB: null }));
    await clearOfflineStore();
    testNavigation.pathname = "/review";
    testNavigation.pushed = [];
    testNavigation.redirected = [];
    testNavigation.searchParams = new URLSearchParams();
  });

  afterEach(async () => {
    cleanup();
    globalThis.fetch = originalFetch;
    await clearOfflineStore();
    resetDefaultOfflineStoreForTests(null);
  });

  test("/recall invokes non-permanent redirect to /review preserving query params and safePostAuthPath preserves /recall?projectId", async () => {
    expect(safePostAuthPath(`/recall?projectId=${PROJECT_1}`)).toBe(
      `/recall?projectId=${PROJECT_1}`,
    );

    const { default: LegacyRecallRedirectPage } =
      await import("@/app/(portal)/recall/page");

    let caughtWithQuery: unknown = null;
    try {
      await LegacyRecallRedirectPage({
        searchParams: Promise.resolve({
          projectId: PROJECT_1,
          mode: "recall",
        }),
      });
    } catch (err) {
      caughtWithQuery = err;
    }
    expect(caughtWithQuery).toBeInstanceOf(TestNextRedirectError);
    if (caughtWithQuery instanceof TestNextRedirectError) {
      expect(caughtWithQuery.permanent).toBe(false);
      expect(caughtWithQuery.target).toBe(
        `/review?projectId=${PROJECT_1}&mode=recall`,
      );
    }

    let caughtPlain: unknown = null;
    try {
      await LegacyRecallRedirectPage({
        searchParams: Promise.resolve({}),
      });
    } catch (err) {
      caughtPlain = err;
    }
    expect(caughtPlain).toBeInstanceOf(TestNextRedirectError);
    if (caughtPlain instanceof TestNextRedirectError) {
      expect(caughtPlain.permanent).toBe(false);
      expect(caughtPlain.target).toBe("/review");
    }
  });

  test("fires zero mention calls during Rediscover and Recall, keeps Reflect usable if mention fetch fails, and drops stale mention responses", async () => {
    const user = userEvent.setup();
    const mentionRequests: string[] = [];
    let failMentions = true;

    installFetchMock((url, init) => {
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
        return trpcOk(makeMultiItemPlan());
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
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/review.listPendingAgentReviews")) {
        return trpcOk({ items: [] });
      }
      if (
        url.includes("/trpc/highlights.list") ||
        url.includes("/trpc/notes.list") ||
        url.includes("/trpc/documents.list")
      ) {
        mentionRequests.push(url);
        if (failMentions) {
          return new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Transient mention backend error",
                  code: -32603,
                  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                },
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        return trpcOk({ highlights: [], notes: [], documents: [] });
      }
      if (url.includes("/trpc/review.recordEvents")) {
        const parsed = RecordEventsInputSchema.parse(readTrpcInput(url, init));
        return trpcOk({
          outcomes: parsed.events.map((ev) => ({
            clientEventId: ev.clientEventId,
            status: "recorded",
            eventId: "88888888-8888-4888-8888-888888888804",
          })),
        });
      }
      if (url.includes("/trpc/notes.create")) {
        const parsed = CreateNoteInputSchema.parse(readTrpcInput(url, init));
        if (
          parsed.bodyMarkdown.includes(HIGHLIGHT_1) ||
          (parsed.links?.length ?? 0) > 0
        ) {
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
        return trpcOk({
          note: {
            id: "99999999-9999-4999-8999-999999999912",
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
    });

    const { default: DailyReviewPage } =
      await import("@/app/(portal)/review/page");
    render(<DailyReviewPage />);

    await screen.findByText("Spaced retrieval builds durable memory traces.");
    expect(mentionRequests).toEqual([]);

    await user.click(screen.getByRole("tab", { name: /Recall/i }));
    await screen.findByRole("button", { name: "Reveal Answer" });
    expect(mentionRequests).toEqual([]);

    await user.click(screen.getByRole("tab", { name: /Reflect/i }));
    const answerBox = await screen.findByRole("textbox", {
      name: "Reflection answer",
    });
    await waitFor(() => {
      expect(mentionRequests.length).toBeGreaterThan(0);
    });

    await user.type(
      answerBox,
      "Keep my reflection text even when mention load failed and source was deleted.",
    );
    await user.click(
      screen.getByRole("button", { name: "Save Reflection Note" }),
    );
    await screen.findByText("1 reviewed so far");
    expect(screen.queryByText(/Session complete/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy();
    failMentions = false;
  });

  test("merges plan targets on partial mention failure, retries failed mention scopes, and drops stale Space mentions in the live @ popover", async () => {
    const user = userEvent.setup();
    const SPACE_B = "22222222-2222-4222-8222-222222222222";
    const OWNER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const HIGHLIGHT_B = "33333333-3333-4333-8333-333333333399";
    const NOTE_1 = "66666666-6666-4666-8666-666666666601";

    let activeSpace = SPACE_A;
    let activeOwner = OWNER_A;
    let failHighlights = true;
    let highlightsCalls = 0;
    let resolveStaleSpaceAHighlights: ((value: Response) => void) | null = null;

    installFetchMock((url) => {
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: activeSpace,
          ownerId: activeOwner,
          name: activeSpace === SPACE_A ? "Space A" : "Space B",
          inboxSlug: "0123456789",
          plan: "pro",
          createdAt: "2026-11-01T00:00:00.000Z",
        });
      }
      if (url.includes("/trpc/review.daily")) {
        if (activeSpace === SPACE_B) {
          return trpcOk({
            ...makeMultiItemPlan(),
            rediscover: [],
            recall: [],
            totalDueRecall: 0,
            reflect: [
              {
                subject: { kind: "highlight", highlightId: HIGHLIGHT_B },
                text: "Space B current highlight prompt.",
                note: null,
                title: "Space B Book",
                author: null,
                documentId: null,
                lastReflectedAt: null,
                createdAt: "2026-11-28T10:00:00.000Z",
              },
            ],
          });
        }
        return trpcOk(makeMultiItemPlan());
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/review.listPendingAgentReviews")) {
        return trpcOk({ items: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        highlightsCalls += 1;
        if (failHighlights && highlightsCalls === 1) {
          return new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Highlights transient outage",
                  code: -32603,
                  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                },
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        if (activeSpace === SPACE_A) {
          return new Promise<Response>((resolve) => {
            resolveStaleSpaceAHighlights = resolve;
          });
        }
        return trpcOk({
          highlights: [
            {
              id: HIGHLIGHT_B,
              documentId: null,
              text: "Space B verified mention highlight",
              note: null,
              color: "amber",
              createdAt: "2026-11-29T10:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/notes.list")) {
        if (activeSpace === SPACE_A) {
          return trpcOk({
            notes: [
              {
                id: NOTE_1,
                title: "Spaced Repetition Notes",
                slug: "spaced-repetition-notes",
                bodyMarkdown: "Notes",
                createdAt: "2026-11-29T10:00:00.000Z",
                updatedAt: "2026-11-29T10:00:00.000Z",
              },
            ],
          });
        }
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      return trpcOk({});
    });

    const { default: DailyReviewPage } =
      await import("@/app/(portal)/review/page");
    render(<DailyReviewPage />);

    await screen.findByText("Spaced retrieval builds durable memory traces.");
    await user.click(screen.getByRole("tab", { name: /Reflect/i }));
    const answerBox = await screen.findByRole("textbox", {
      name: "Reflection answer",
    });

    await waitFor(() => {
      expect(highlightsCalls).toBe(1);
    });
    await user.type(answerBox, "@Spaced");
    await user.keyboard("{Control>} {/Control}");
    await screen.findByRole("option", { name: /Spaced Repetition Notes/i });
    expect(
      screen.getByRole("option", {
        name: /Spaced retrieval builds durable memory traces/i,
      }),
    ).toBeTruthy();

    failHighlights = false;
    await user.click(screen.getByRole("tab", { name: /Rediscover/i }));
    await user.click(screen.getByRole("tab", { name: /Reflect/i }));
    await waitFor(() => {
      expect(resolveStaleSpaceAHighlights).not.toBeNull();
    });

    activeSpace = SPACE_B;
    activeOwner = OWNER_B;
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByText("Space B current highlight prompt.");

    await act(async () => {
      resolveStaleSpaceAHighlights?.(
        trpcOk({
          highlights: [
            {
              id: HIGHLIGHT_2,
              documentId: null,
              text: "Secret stale account highlight",
              note: null,
              color: "amber",
              createdAt: "2026-11-29T10:00:00.000Z",
            },
          ],
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const spaceBBox = await screen.findByRole("textbox", {
      name: "Reflection answer",
    });
    await user.clear(spaceBBox);
    await user.type(spaceBBox, "@Space");
    await user.keyboard("{Control>} {/Control}");
    await screen.findByRole("option", {
      name: /Space B verified mention highlight/i,
    });
    expect(
      screen.queryByRole("option", {
        name: /Secret stale account highlight/i,
      }),
    ).toBeNull();
  });

  test("ignores invalid URL projectId, binds scope errors to requested Project, and defers scope reload while a grade is in flight", async () => {
    const user = userEvent.setup();
    const PROJECT_2 = "55555555-5555-4555-8555-555555555502";
    testNavigation.searchParams = new URLSearchParams("projectId=not-a-uuid");

    const requestedProjectIds: (string | undefined)[] = [];
    let resolveGrade: (() => void) | null = null;
    let failProject2 = false;

    const DailyInputSchema = z.object({
      projectId: z.string().optional(),
    });

    installFetchMock((url, init) => {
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
            {
              id: PROJECT_2,
              spaceId: SPACE_A,
              name: "Systems Engineering",
              descriptionMarkdown: "",
              status: "active",
              learningPaused: false,
              documentCount: 1,
              highlightCount: 1,
              noteCount: 0,
              syncSeq: 1,
              syncXid: 1,
              createdAt: "2026-11-01T00:00:00.000Z",
              updatedAt: "2026-11-01T00:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/review.listPendingAgentReviews")) {
        return trpcOk({ items: [] });
      }
      if (url.includes("/trpc/review.daily")) {
        const parsed = DailyInputSchema.parse(readTrpcInput(url, init) ?? {});
        requestedProjectIds.push(parsed.projectId);
        if (parsed.projectId === PROJECT_2 && failProject2) {
          return new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Project 2 unavailable",
                  code: -32603,
                  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                },
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        if (parsed.projectId === PROJECT_1) {
          return trpcOk({
            ...makeMultiItemPlan(PROJECT_1),
            rediscover: [
              {
                subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
                text: "Project 1 scoped Rediscover card.",
                note: null,
                title: "Memory Science",
                author: null,
                documentId: null,
                isFavorite: false,
                lastSeenAt: null,
                createdAt: "2026-11-29T10:00:00.000Z",
              },
            ],
            recall: [],
            reflect: [],
            totalDueRecall: 0,
          });
        }
        return trpcOk(makeMultiItemPlan(parsed.projectId ?? null));
      }
      if (url.includes("/trpc/review.recordEvents")) {
        const parsed = RecordEventsInputSchema.parse(readTrpcInput(url, init));
        return new Promise<Response>((resolve) => {
          resolveGrade = () =>
            resolve(
              trpcOk({
                outcomes: parsed.events.map((ev) => ({
                  clientEventId: ev.clientEventId,
                  status: "recorded",
                  eventId: "88888888-8888-4888-8888-888888888844",
                })),
              }),
            );
        });
      }
      return trpcOk({});
    });

    const { default: DailyReviewPage } =
      await import("@/app/(portal)/review/page");
    const { rerender } = render(<DailyReviewPage />);

    await screen.findByText("Spaced retrieval builds durable memory traces.");
    expect(requestedProjectIds).toEqual([undefined]);

    failProject2 = true;
    await user.click(screen.getByRole("combobox", { name: /Project scope/i }));
    await user.click(
      await screen.findByRole("option", { name: "Systems Engineering" }),
    );
    await screen.findByText(/Project 2 unavailable/i);
    expect(
      screen.queryByText("Spaced retrieval builds durable memory traces."),
    ).toBeNull();

    failProject2 = false;
    await user.click(screen.getByRole("combobox", { name: /Project scope/i }));
    await user.click(
      await screen.findByRole("option", { name: "All active Projects" }),
    );
    await screen.findByText("Spaced retrieval builds durable memory traces.");

    await user.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => {
      expect(resolveGrade).not.toBeNull();
    });

    testNavigation.searchParams = new URLSearchParams(`projectId=${PROJECT_1}`);
    rerender(<DailyReviewPage />);

    await act(async () => {
      resolveGrade?.();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    await screen.findByText("Project 1 scoped Rediscover card.");
    expect(requestedProjectIds[requestedProjectIds.length - 1]).toBe(PROJECT_1);
  });

  test("queues offline Reflect Note with canonical source citation and links, and syncs projectId filter to URL", async () => {
    const user = userEvent.setup();
    let offline = false;

    installFetchMock((url) => {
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
        return trpcOk(makeMultiItemPlan());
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
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/review.listPendingAgentReviews")) {
        return trpcOk({ items: [] });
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
    });

    const { default: DailyReviewPage } =
      await import("@/app/(portal)/review/page");
    render(<DailyReviewPage />);

    await screen.findByText("Spaced retrieval builds durable memory traces.");

    const projectTrigger = screen.getByRole("combobox", {
      name: /Project scope/i,
    });
    await user.click(projectTrigger);
    await user.click(
      await screen.findByRole("option", { name: "Memory Science" }),
    );
    await waitFor(() => {
      expect(testNavigation.pushed).toContain(`/review?projectId=${PROJECT_1}`);
    });

    await user.click(screen.getByRole("tab", { name: /Reflect/i }));
    const answerBox = await screen.findByRole("textbox", {
      name: "Reflection answer",
    });

    offline = true;
    await user.type(answerBox, "Offline synthesis without manual mention.");
    await user.click(
      screen.getByRole("button", { name: "Save Reflection Note" }),
    );
    await screen.findByText("1 reviewed so far");
    expect(screen.queryByText(/Session complete/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy();

    const drafts = await listOfflineNoteDrafts(SPACE_A);
    expect(drafts).toHaveLength(1);
    const body = drafts[0]?.bodyMarkdown ?? "";
    expect(body).toContain("Offline synthesis without manual mention.");
    expect(parseNoteReferences(body)).toEqual([
      expect.objectContaining({
        label: "Source",
        toType: "highlight",
        toId: HIGHLIGHT_1,
        relation: "supports",
      }),
    ]);
    expect(drafts[0]?.links).toEqual([
      { toType: "highlight", toId: HIGHLIGHT_1, relation: "supports" },
    ]);
  });

  test("Daily Review p hotkey pins and toggles off in place, guards double press, stays visible pre/post Recall reveal, and yields in inputs and Select options [criterion:QOTD-1] [criterion:QOTD-RACE-1] [criterion:QOTD-A11Y-1] [criterion:QOTD-A11Y-2] [control:daily-quote-review-hotkeys]", async () => {
    const user = userEvent.setup();
    const pinnedSubjects: unknown[] = [];
    let clearCalls = 0;
    let recordEventCalls = 0;
    let deferredPin: ReturnType<typeof Promise.withResolvers<Response>> | null =
      null;

    installFetchMock((url, init) => {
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
        return trpcOk(makeMultiItemPlan());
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
              documentCount: 0,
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
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: null });
      }
      if (url.includes("/trpc/today.pinQuote")) {
        const input = readTrpcInput(url, init);
        pinnedSubjects.push(input);
        if (deferredPin !== null) {
          return deferredPin.promise;
        }
        const parsed = PinTodayQuoteInputSchema.parse(input);
        if (parsed.subject.kind === "note") {
          return trpcOk({
            quote: {
              kind: "note",
              subject: parsed.subject,
              pinnedDate: "2026-12-13",
              pinnedAt: "2026-12-13T10:00:00.000Z",
              expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
              title: "Pinned Note",
              bodyMarkdown: "Body",
            },
          });
        }
        return trpcOk({
          quote: {
            kind: "highlight",
            subject: parsed.subject,
            pinnedDate: "2026-12-13",
            pinnedAt: "2026-12-13T10:00:00.000Z",
            expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
            text: "Spaced retrieval builds durable memory traces.",
            note: "Chapter 2.",
            documentId: null,
            sourceTitle: "Make It Stick",
            author: "Brown et al.",
            attributedTo: "Brown et al.",
            attributedWork: "Make It Stick",
            provenance: "verified",
          },
        });
      }
      if (url.includes("/trpc/today.clearQuote")) {
        clearCalls += 1;
        return trpcOk({ cleared: true });
      }
      if (url.includes("/trpc/review.recordEvents")) {
        recordEventCalls += 1;
        return trpcOk({ accepted: [], duplicates: [] });
      }
      if (url.includes("/trpc/review.listPendingAgentReviews")) {
        return trpcOk({ items: [] });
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
    });

    const { default: DailyReviewPage } =
      await import("@/app/(portal)/review/page");
    render(<DailyReviewPage />);

    await screen.findByText("Spaced retrieval builds durable memory traces.");
    const pinBtn = screen.getByRole("button", { name: "Quote of the Day" });
    expect(pinBtn.getAttribute("aria-pressed")).toBe("false");
    expect(pinBtn.getAttribute("aria-keyshortcuts")).toBe("P");

    deferredPin = Promise.withResolvers<Response>();
    fireEvent.keyDown(document.body, { key: "p", code: "KeyP" });
    fireEvent.keyDown(document.body, { key: "p", code: "KeyP" });
    await waitFor(() => {
      expect(pinnedSubjects).toHaveLength(1);
    });
    expect(pinnedSubjects[0]).toEqual({
      subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
    });

    deferredPin.resolve(
      trpcOk({
        quote: {
          kind: "highlight",
          subject: { kind: "highlight", highlightId: HIGHLIGHT_1 },
          pinnedDate: "2026-12-13",
          pinnedAt: "2026-12-13T10:00:00.000Z",
          expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
          text: "Spaced retrieval builds durable memory traces.",
          note: "Chapter 2.",
          documentId: null,
          sourceTitle: "Make It Stick",
          author: "Brown et al.",
          attributedTo: "Brown et al.",
          attributedWork: "Make It Stick",
          provenance: "verified",
        },
      }),
    );
    deferredPin = null;

    const pinnedBtn = await screen.findByRole("button", {
      name: "Pinned for Today",
    });
    expect(pinnedBtn.getAttribute("aria-pressed")).toBe("true");
    expect(recordEventCalls).toBe(0);
    expect(
      screen.getByText("Spaced retrieval builds durable memory traces."),
    ).toBeTruthy();

    fireEvent.keyDown(document.body, { key: "p", code: "KeyP" });
    await waitFor(() => {
      expect(clearCalls).toBe(1);
    });
    await waitFor(() => {
      expect(
        screen
          .getByRole("button", { name: "Quote of the Day" })
          .getAttribute("aria-pressed"),
      ).toBe("false");
    });

    await user.click(screen.getByRole("tab", { name: /Recall/i }));
    await screen.findByRole("button", { name: /Reveal Answer/i });
    expect(
      screen.getByRole("button", { name: "Quote of the Day" }),
    ).toBeTruthy();

    await user.click(screen.getByRole("button", { name: /Reveal Answer/i }));
    await screen.findByRole("button", { name: /Good/i });
    const postRevealPin = screen.getByRole("button", {
      name: "Quote of the Day",
    });
    await user.click(postRevealPin);
    await screen.findByRole("button", { name: "Pinned for Today" });
    expect(pinnedSubjects).toHaveLength(2);
    expect(recordEventCalls).toBe(0);

    await user.click(screen.getByRole("tab", { name: /Reflect/i }));
    const titleInput = await screen.findByLabelText("Reflection Note title");
    await user.click(titleInput);
    fireEvent.keyDown(titleInput, { key: "p", code: "KeyP" });
    const answerBox = screen.getByRole("textbox", {
      name: "Reflection answer",
    });
    await user.click(answerBox);
    fireEvent.keyDown(answerBox, { key: "p", code: "KeyP" });

    const projectTrigger = screen.getByRole("combobox", {
      name: /Project scope/i,
    });
    await user.click(projectTrigger);
    const projectOption = await screen.findByRole("option", {
      name: "Memory Science",
    });
    await act(async () => {
      projectTrigger.focus();
    });
    expect(projectTrigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(projectTrigger, { key: "p", code: "KeyP" });
    expect(pinnedSubjects).toHaveLength(2);
    expect(clearCalls).toBe(1);

    await act(async () => {
      projectOption.focus();
    });
    fireEvent.keyDown(projectOption, { key: "p", code: "KeyP" });

    expect(pinnedSubjects).toHaveLength(2);
    expect(clearCalls).toBe(1);

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(projectTrigger.getAttribute("aria-expanded")).toBe("false");
    });
    await act(async () => {
      document.body.focus();
    });
    fireEvent.keyDown(document.body, { key: "p", code: "KeyP" });
    await waitFor(() => {
      expect(pinnedSubjects.length + clearCalls).toBe(4);
    });
  });
});
