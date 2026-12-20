import { afterEach, expect, test } from "bun:test";
import type { PendingAgentReview } from "@almetia/schemas";
import { ClientEventIdSchema } from "@almetia/schemas";
import superjson from "superjson";
import { clearOfflineStore } from "@/lib/offline-store";
import {
  act,
  cleanup,
  readTrpcInput,
  render,
  screen,
  trpcOk,
  userEvent,
  waitFor,
} from "./setup";

const { PendingAgentGrades } =
  await import("../components/review/pending-agent-grades");

function trpcError(
  code: string,
  message: string,
  httpStatus: number,
): Response {
  return new Response(
    JSON.stringify({
      error: superjson.serialize({
        code: -32009,
        message,
        data: { code, httpStatus },
      }),
    }),
    {
      status: httpStatus,
      headers: { "content-type": "application/json" },
    },
  );
}

const fetchBefore = globalThis.fetch;

const SPACE_ID = "11111111-1111-4111-8111-111111111111";
const GRANT_ID = "22222222-2222-4222-8222-222222222222";
const CARD_1_ID = "33333333-3333-4333-8333-333333333333";
const CARD_2_ID = "44444444-4444-4444-8444-444444444444";
const CARD_3_ID = "55555555-5555-4555-8555-555555555555";
const firstHighlight = {
  kind: "highlight",
  highlightId: "66666666-6666-4666-8666-666666666666",
} as const;
const secondHighlight = {
  kind: "highlight",
  highlightId: "77777777-7777-4777-8777-777777777777",
} as const;
const note = {
  kind: "note",
  noteId: "88888888-8888-4888-8888-888888888888",
} as const;
const PENDING_1_ID = "99999999-9999-4999-8999-999999999991";
const PENDING_2_ID = "99999999-9999-4999-8999-999999999992";
const PENDING_3_ID = "99999999-9999-4999-8999-999999999993";

function makePending(
  id: string,
  cardId: string,
  subject: PendingAgentReview["subject"],
  cardFront: string,
  grantLabel: string,
  proposedRating: 1 | 2 | 3 | 4,
): PendingAgentReview {
  return {
    id,
    spaceId: SPACE_ID,
    grantId: GRANT_ID,
    grantLabel,
    clientEventId: ClientEventIdSchema.parse(id),
    cardId,
    subject,
    cardFront,
    cardBack: "Active recall strengthens retrieval pathways.",
    passageText: `Passage for ${cardFront}`,
    proposedRating,
    reviewedAt: "2026-12-02T10:00:00.000Z",
    durationMs: 4800,
    evidence: {
      prompt: `Quiz prompt for ${cardFront}`,
      userResponse: `User answer for ${cardFront}`,
      rationale: `Rationale for ${cardFront}`,
      confidence: "unclear",
    },
    status: "pending",
    resolvedRating: null,
    resolvedEventId: null,
    resolvedAt: null,
    expiresAt: "2027-01-01T10:00:00.000Z",
    createdAt: "2026-12-02T10:00:00.000Z",
  };
}

afterEach(() => {
  cleanup();
  globalThis.fetch = fetchBefore;
});

test("keeps evidence and decisions pending on source inspection, then runs Accept, Adjust (1 to 4), and Dismiss over /trpc [criterion:B21-UI-1] [control:agent-pending-source]", async () => {
  const item1 = makePending(
    PENDING_1_ID,
    CARD_1_ID,
    firstHighlight,
    "What builds durable memory traces?",
    "Study Coach",
    2,
  );
  const item2 = makePending(
    PENDING_2_ID,
    CARD_2_ID,
    secondHighlight,
    "Why does testing beat rereading?",
    "Quiz Bot",
    2,
  );
  const item3 = makePending(
    PENDING_3_ID,
    CARD_3_ID,
    note,
    "When does interference peak?",
    "Podcast Coach",
    1,
  );

  const requestedPaths: string[] = [];
  const resolvePayloads: unknown[] = [];
  let serverQueue: PendingAgentReview[] = [item1, item2, item3];

  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    requestedPaths.push(url.pathname);
    if (url.pathname === "/trpc/review.listPendingAgentReviews") {
      return trpcOk({ pendingReviews: serverQueue });
    }
    if (url.pathname === "/trpc/review.resolvePendingAgentReview") {
      const payload = readTrpcInput(String(input), init) as {
        id: string;
        action: "accept" | "adjust" | "dismiss";
        rating?: 1 | 2 | 3 | 4;
      };
      resolvePayloads.push(payload);
      const source = serverQueue.find((entry) => entry.id === payload.id);
      if (source === undefined) {
        return trpcError("NOT_FOUND", "Pending review not found", 404);
      }
      serverQueue = serverQueue.filter((entry) => entry.id !== payload.id);
      const nextStatus =
        payload.action === "accept"
          ? "accepted"
          : payload.action === "adjust"
            ? "adjusted"
            : "dismissed";
      return trpcOk({
        pendingReview: {
          ...source,
          status: nextStatus,
          resolvedRating:
            payload.action === "dismiss"
              ? null
              : (payload.rating ?? source.proposedRating),
          resolvedEventId: payload.action === "dismiss" ? null : CARD_1_ID,
          resolvedAt: "2026-12-02T11:00:00.000Z",
        },
        eventId: payload.action === "dismiss" ? null : CARD_1_ID,
        card: null,
      });
    }
    throw new Error(`Unexpected path ${url.pathname}`);
  }) as typeof fetch;

  let resolvedCallbacks = 0;
  const user = userEvent.setup();
  render(
    <PendingAgentGrades
      onResolved={() => {
        resolvedCallbacks += 1;
      }}
    />,
  );

  await screen.findByText("Pending Agent Grades");
  const source = screen.getByRole("link", {
    name: /Open source for What builds durable memory traces/,
  });
  expect(source.getAttribute("href")).toBe(
    `/highlights/${firstHighlight.highlightId}`,
  );
  expect(source.getAttribute("target")).toBe("_blank");
  await user.click(source);
  expect(requestedPaths).toEqual(["/trpc/review.listPendingAgentReviews"]);
  expect(
    screen
      .getByRole("link", {
        name: /Open source for When does interference peak/,
      })
      .getAttribute("href"),
  ).toBe(`/notes/${note.noteId}`);
  expect(screen.getByText("Study Coach")).toBeDefined();
  expect(
    screen.getByText("Passage: Passage for What builds durable memory traces?"),
  ).toBeDefined();
  expect(
    screen.getByText("Quiz prompt for What builds durable memory traces?"),
  ).toBeDefined();
  expect(
    screen.getByText("User answer for What builds durable memory traces?"),
  ).toBeDefined();
  expect(
    screen.getByText("Rationale for What builds durable memory traces?"),
  ).toBeDefined();

  await user.click(
    screen.getByRole("button", {
      name: "Accept Hard grade from Study Coach",
    }),
  );
  await waitFor(() =>
    expect(screen.queryByText("What builds durable memory traces?")).toBeNull(),
  );

  const adjustGroup = screen.getByRole("group", {
    name: "Adjust rating for Why does testing beat rereading?",
  });
  const easyButton = adjustGroup.querySelector(
    'button[aria-label="Adjust rating to 4 Easy"]',
  );
  if (!(easyButton instanceof HTMLElement)) {
    throw new Error("Missing Easy adjust button");
  }
  await user.click(easyButton);
  await waitFor(() =>
    expect(screen.queryByText("Why does testing beat rereading?")).toBeNull(),
  );

  await user.click(
    screen.getByRole("button", {
      name: "Dismiss pending grade from Podcast Coach",
    }),
  );
  await waitFor(() =>
    expect(screen.queryByText("Pending Agent Grades")).toBeNull(),
  );

  expect(resolvePayloads).toEqual([
    { id: PENDING_1_ID, action: "accept" },
    { id: PENDING_2_ID, action: "adjust", rating: 4 },
    { id: PENDING_3_ID, action: "dismiss" },
  ]);
  expect(resolvedCallbacks).toBe(2);
  expect(requestedPaths.length).toBeGreaterThan(0);
  expect(requestedPaths.every((path) => path.startsWith("/trpc/"))).toBe(true);
  expect(requestedPaths.some((path) => path.startsWith("/v1/"))).toBe(false);
});

test("shows an inline alert when resolving an expired pending agent review fails with 409", async () => {
  const item = makePending(
    PENDING_1_ID,
    CARD_1_ID,
    firstHighlight,
    "Expired question",
    "Study Coach",
    3,
  );
  globalThis.fetch = (async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/trpc/review.listPendingAgentReviews") {
      return trpcOk({ pendingReviews: [item] });
    }
    if (url.pathname === "/trpc/review.resolvePendingAgentReview") {
      return trpcError("CONFLICT", "Pending agent review has expired", 409);
    }
    throw new Error(`Unexpected path ${url.pathname}`);
  }) as typeof fetch;

  const user = userEvent.setup();
  render(<PendingAgentGrades />);
  await screen.findByText("Expired question");
  await user.click(
    screen.getByRole("button", { name: "Accept Good grade from Study Coach" }),
  );
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Pending agent review has expired");
  expect(screen.getByText("Expired question")).toBeDefined();
});

test("refills remaining pending grades after resolving a batch and reloads on refreshSignal", async () => {
  const item1 = makePending(
    PENDING_1_ID,
    CARD_1_ID,
    firstHighlight,
    "First queued card",
    "Study Coach",
    2,
  );
  const item2 = makePending(
    PENDING_2_ID,
    CARD_2_ID,
    secondHighlight,
    "Next batch card",
    "Study Coach",
    3,
  );
  const item3 = makePending(
    PENDING_3_ID,
    CARD_3_ID,
    note,
    "Freshly arrived card",
    "Quiz Bot",
    4,
  );

  let listCalls = 0;
  let remaining: PendingAgentReview[] = [item1, item2];

  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/trpc/review.listPendingAgentReviews") {
      listCalls += 1;
      if (listCalls === 1) {
        return trpcOk({ pendingReviews: [item1] });
      }
      return trpcOk({ pendingReviews: remaining });
    }
    if (url.pathname === "/trpc/review.resolvePendingAgentReview") {
      const payload = readTrpcInput(String(input), init) as { id: string };
      const target = remaining.find((entry) => entry.id === payload.id);
      if (target === undefined) {
        return trpcError("NOT_FOUND", "Not found", 404);
      }
      remaining = remaining.filter((entry) => entry.id !== payload.id);
      return trpcOk({
        pendingReview: {
          ...target,
          status: "accepted",
          resolvedRating: target.proposedRating,
          resolvedEventId: CARD_1_ID,
          resolvedAt: "2026-12-02T11:00:00.000Z",
        },
        eventId: CARD_1_ID,
        card: null,
      });
    }
    throw new Error(`Unexpected path ${url.pathname}`);
  }) as typeof fetch;

  const user = userEvent.setup();
  const view = render(<PendingAgentGrades refreshSignal={0} />);
  await screen.findByText("First queued card");

  await user.click(
    screen.getByRole("button", {
      name: "Accept Hard grade from Study Coach",
    }),
  );
  await screen.findByText("Next batch card");

  remaining = [item2, item3];
  view.rerender(<PendingAgentGrades refreshSignal={1} />);
  await screen.findByText("Freshly arrived card");
});

test("clears pending review evidence on auth invalidation and ignores late in-flight responses", async () => {
  const secretItem = makePending(
    PENDING_1_ID,
    CARD_1_ID,
    firstHighlight,
    "Sensitive owner-a card",
    "Study Coach",
    2,
  );
  let listCall = 0;
  let resolveLateFetch: ((response: Response) => void) | null = null;

  globalThis.fetch = (async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/trpc/review.listPendingAgentReviews") {
      listCall += 1;
      if (listCall === 1) {
        return trpcOk({ pendingReviews: [secretItem] });
      }
      return new Promise<Response>((resolve) => {
        resolveLateFetch = resolve;
      });
    }
    throw new Error(`Unexpected path ${url.pathname}`);
  }) as typeof fetch;

  const view = render(
    <PendingAgentGrades ownerId="owner-a" refreshSignal={0} />,
  );
  await screen.findByText("Sensitive owner-a card");

  view.rerender(<PendingAgentGrades ownerId="owner-a" refreshSignal={1} />);
  await waitFor(() => {
    expect(resolveLateFetch).not.toBeNull();
  });

  await act(async () => {
    await clearOfflineStore();
  });

  expect(screen.queryByText("Sensitive owner-a card") === null).toBe(true);
  expect(screen.queryByText("Pending Agent Grades") === null).toBe(true);

  await act(async () => {
    resolveLateFetch?.(trpcOk({ pendingReviews: [secretItem] }));
    await new Promise((resolve) => setTimeout(resolve, 25));
  });

  expect(screen.queryByText("Sensitive owner-a card") === null).toBe(true);
  expect(screen.queryByText("Pending Agent Grades") === null).toBe(true);
});

test("serializes concurrent resolution clicks so resolving two rows never resurrects the first row", async () => {
  const item1 = makePending(
    PENDING_1_ID,
    CARD_1_ID,
    firstHighlight,
    "Concurrent card one",
    "Coach One",
    2,
  );
  const item2 = makePending(
    PENDING_2_ID,
    CARD_2_ID,
    secondHighlight,
    "Concurrent card two",
    "Coach Two",
    3,
  );

  let serverItems: PendingAgentReview[] = [item1, item2];
  const pendingResolvers: Array<() => void> = [];

  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/trpc/review.listPendingAgentReviews") {
      return trpcOk({ pendingReviews: serverItems });
    }
    if (url.pathname === "/trpc/review.resolvePendingAgentReview") {
      const payload = readTrpcInput(String(input), init) as { id: string };
      const target = serverItems.find((entry) => entry.id === payload.id);
      return new Promise<Response>((resolve) => {
        pendingResolvers.push(() => {
          serverItems = serverItems.filter((entry) => entry.id !== payload.id);
          resolve(
            trpcOk({
              pendingReview: {
                ...(target ?? item1),
                status: "accepted",
                resolvedRating: target?.proposedRating ?? 2,
                resolvedEventId: CARD_1_ID,
                resolvedAt: "2026-12-02T11:00:00.000Z",
              },
              eventId: CARD_1_ID,
              card: null,
            }),
          );
        });
      });
    }
    throw new Error(`Unexpected path ${url.pathname}`);
  }) as typeof fetch;

  const user = userEvent.setup();
  render(<PendingAgentGrades />);
  await screen.findByText("Concurrent card one");
  await screen.findByText("Concurrent card two");

  const acceptOne = screen.getByRole("button", {
    name: "Accept Hard grade from Coach One",
  });
  const acceptTwo = screen.getByRole("button", {
    name: "Accept Good grade from Coach Two",
  });

  await user.click(acceptOne);
  await waitFor(() => {
    expect(pendingResolvers.length).toBe(1);
  });
  expect(acceptTwo.hasAttribute("disabled")).toBe(true);

  await act(async () => {
    pendingResolvers[0]?.();
  });
  await waitFor(() => {
    expect(screen.queryByText("Concurrent card one") === null).toBe(true);
  });

  await user.click(
    screen.getByRole("button", {
      name: "Accept Good grade from Coach Two",
    }),
  );
  await waitFor(() => {
    expect(pendingResolvers.length).toBe(2);
  });
  await act(async () => {
    pendingResolvers[1]?.();
  });
  await waitFor(() => {
    expect(screen.queryByText("Concurrent card two") === null).toBe(true);
  });
  expect(screen.queryByText("Concurrent card one") === null).toBe(true);
});
