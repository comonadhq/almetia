import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseNoteReferences } from "@almetia/schemas";
import { AppShell } from "@/components/app-shell";
import type { DailyReviewPlan } from "@/lib/api";
import { safePostAuthPath } from "@/lib/auth/internal-path";
import {
  clearOfflineStore,
  createOfflineStore,
  listOfflineNoteDrafts,
  resetDefaultOfflineStoreForTests,
} from "@/lib/offline-store";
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
} from "./setup";

const SPACE_A = "11111111-1111-4111-8111-111111111111";
const OWNER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const HIGHLIGHT_1 = "33333333-3333-4333-8333-333333333301";
const HIGHLIGHT_2 = "33333333-3333-4333-8333-333333333302";
const CARD_1 = "44444444-4444-4444-8444-444444444401";
const PROJECT_1 = "55555555-5555-4555-8555-555555555501";

const originalFetch = globalThis.fetch;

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
        return trpcOk(makeMultiItemPlan());
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/review.listPendingAgentReviews")) {
        return trpcOk({ items: [] });
      }
      if (url.includes("/trpc/review.recordEvents")) {
        const parsed = readTrpcInput(url, init) as {
          events: readonly {
            clientEventId: string;
            mode: string;
            rating?: number;
          }[];
        };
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
    }) as typeof fetch;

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
    await screen.findByText(/Session complete · 1 reviewed/i);
  });

  test("submits Reflect via mod+enter shortcut inside the Reflection textarea", async () => {
    const user = userEvent.setup();
    const createdNotes: {
      readonly title: string;
      readonly bodyMarkdown: string;
      readonly links?: readonly unknown[];
    }[] = [];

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
        return trpcOk(makeMultiItemPlan());
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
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
        const parsed = readTrpcInput(url, init) as {
          events: readonly { clientEventId: string }[];
        };
        return trpcOk({
          outcomes: parsed.events.map((ev) => ({
            clientEventId: ev.clientEventId,
            status: "recorded",
            eventId: "88888888-8888-4888-8888-888888888803",
          })),
        });
      }
      if (url.includes("/trpc/notes.create")) {
        const parsed = readTrpcInput(url, init) as {
          title: string;
          slug: string;
          bodyMarkdown: string;
          links?: readonly unknown[];
        };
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
    }) as typeof fetch;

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

    await screen.findByText(/Session complete · 1 reviewed/i);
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

  test("/recall server-redirects 307 to /review preserving query params and safePostAuthPath preserves /recall?projectId through login", async () => {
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
        const parsed = readTrpcInput(url, init) as {
          events: readonly { clientEventId: string }[];
        };
        return trpcOk({
          outcomes: parsed.events.map((ev) => ({
            clientEventId: ev.clientEventId,
            status: "recorded",
            eventId: "88888888-8888-4888-8888-888888888804",
          })),
        });
      }
      if (url.includes("/trpc/notes.create")) {
        const parsed = readTrpcInput(url, init) as {
          title: string;
          slug: string;
          bodyMarkdown: string;
          links?: readonly unknown[];
        };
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
    }) as typeof fetch;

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
    await screen.findByText(/Session complete · 1 reviewed/i);
    failMentions = false;
  });

  test("discards late mention target responses when auth clears while lazy mention load is in flight", async () => {
    const user = userEvent.setup();
    let resolveStaleHighlights: ((value: Response) => void) | null = null;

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
        return trpcOk(makeMultiItemPlan());
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/review.listPendingAgentReviews")) {
        return trpcOk({ items: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return new Promise<Response>((resolve) => {
          resolveStaleHighlights = resolve;
        });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      return trpcOk({});
    }) as typeof fetch;

    const { default: DailyReviewPage } =
      await import("@/app/(portal)/review/page");
    render(<DailyReviewPage />);

    await screen.findByText("Spaced retrieval builds durable memory traces.");
    await user.click(screen.getByRole("tab", { name: /Reflect/i }));
    await screen.findByRole("textbox", { name: "Reflection answer" });

    await waitFor(() => {
      expect(resolveStaleHighlights).not.toBeNull();
    });

    await act(async () => {
      await clearOfflineStore();
    });

    await act(async () => {
      resolveStaleHighlights?.(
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

    expect(screen.queryByText(/Secret stale account highlight/i)).toBeNull();
  });

  test("queues offline Reflect Note with canonical source citation and links, and syncs projectId filter to URL", async () => {
    const user = userEvent.setup();
    let offline = false;

    globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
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
    }) as typeof fetch;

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
    await screen.findByText(/Session complete · 1 reviewed/i);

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
});
