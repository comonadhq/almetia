import { afterEach, describe, expect, test } from "bun:test";
import {
  ClientEventIdSchema,
  type DocumentKind,
  type TodayQuote,
  type TodaySummary,
} from "@almetia/schemas";
import { resolveTodayQuoteCard } from "@/lib/today-view";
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

const ORIGINAL_FETCH = globalThis.fetch;
const DEFAULT_QUOTE_EXPIRES_AT = new Date(
  Date.now() + 24 * 60 * 60 * 1000,
).toISOString();
const SPACE_ID = "b0200000-0000-4000-8000-000000000001";
const DOC_1_ID = "b0200000-0000-4000-8000-000000000011";
const DOC_2_ID = "b0200000-0000-4000-8000-000000000012";
const DOC_3_ID = "b0200000-0000-4000-8000-000000000013";
const HL_1_ID = "b0200000-0000-4000-8000-000000000021";
const HL_2_ID = "b0200000-0000-4000-8000-000000000022";
const HL_3_ID = "b0200000-0000-4000-8000-000000000023";
const CARD_1_ID = "b0200000-0000-4000-8000-000000000031";
const PROJECT_1_ID = "b0200000-0000-4000-8000-000000000041";
const FEED_1_ID = "b0200000-0000-4000-8000-000000000051";

function installFetchMock(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
): { readonly urls: string[] } {
  const urls: string[] = [];
  const mocked = async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    urls.push(url);
    return handler(url, init);
  };
  Reflect.set(globalThis, "fetch", mocked);
  return { urls };
}

function createDeferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeTodaySummary(overrides: Partial<TodaySummary> = {}): TodaySummary {
  return {
    generatedAt: "2026-12-06T12:00:00.000Z",
    quoteOfTheDay: null,
    review: {
      seed: 20261206,
      totalDueRecall: 4,
      recall: [
        {
          cardId: CARD_1_ID,
          subject: { kind: "highlight", highlightId: HL_1_ID },
        },
      ],
      rediscover: [
        { subject: { kind: "highlight", highlightId: HL_2_ID } },
        { subject: { kind: "highlight", highlightId: HL_3_ID } },
      ],
      reflect: [{ subject: { kind: "highlight", highlightId: HL_1_ID } }],
    },
    inbox: {
      count: 3,
      items: [
        {
          id: DOC_1_ID,
          kind: "web",
          title: "Attention as a Resource",
          author: "Ada Lovelace",
          canonicalUrl: "https://example.com/attention",
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          lastReadAt: null,
          createdAt: "2026-12-06T10:00:00.000Z",
          updatedAt: "2026-12-06T10:00:00.000Z",
        },
      ],
    },
    continueReading: [
      {
        id: DOC_2_ID,
        kind: "web",
        title: "Designing Deep Modules",
        author: "John Ousterhout",
        canonicalUrl: "https://example.com/deep-modules",
        readingStatus: "later",
        brainStatus: "reference",
        fetchStatus: "ready",
        readingProgress: 0.42,
        lastReadAt: "2026-12-06T11:30:00.000Z",
        createdAt: "2026-12-05T10:00:00.000Z",
        updatedAt: "2026-12-06T11:30:00.000Z",
      },
    ],
    recentHighlights: [
      {
        id: HL_1_ID,
        documentId: DOC_2_ID,
        sourceTitle: "Designing Deep Modules",
        text: "Modules should be deep: simple interface, powerful functionality.",
        note: "Key architecture rule",
        provenance: null,
        attributedTo: null,
        attributedWork: null,
        createdAt: "2026-12-06T11:35:00.000Z",
      },
    ],
    projects: [
      {
        id: PROJECT_1_ID,
        name: "Systems Craft",
        descriptionMarkdown: "Software design principles.",
        status: "active",
        learningPaused: false,
        documentCount: 4,
        highlightCount: 9,
        noteCount: 2,
        updatedAt: "2026-12-06T11:00:00.000Z",
      },
    ],
    recentCaptures: [],
    ...overrides,
  };
}

function makeDocument(overrides: {
  readonly id: string;
  readonly title: string;
  readonly readingStatus?: "inbox" | "later" | "archived" | "discarded";
  readonly brainStatus?: "none" | "reference" | "evergreen";
  readonly kind?: DocumentKind;
}) {
  return {
    id: overrides.id,
    spaceId: SPACE_ID,
    kind: overrides.kind ?? "web",
    title: overrides.title,
    author: "Ada Lovelace",
    canonicalUrl: `https://example.com/${overrides.id}`,
    readingStatus: overrides.readingStatus ?? "inbox",
    brainStatus: overrides.brainStatus ?? "none",
    fetchStatus: "ready",
    readingProgress: 0,
    metadata: {},
    createdAt: "2026-12-06T10:00:00.000Z",
    updatedAt: "2026-12-06T10:00:00.000Z",
  };
}

afterEach(async () => {
  cleanup();
  globalThis.fetch = ORIGINAL_FETCH;
  testNavigation.params = {};
  testNavigation.pathname = "/";
  testNavigation.pushed = [];
  testNavigation.redirected = [];
  testNavigation.searchParams = new URLSearchParams();
  window.history.replaceState(null, "", "/");
  const { resetDefaultOfflineStoreForTests } =
    await import("../lib/offline-store");
  resetDefaultOfflineStoreForTests();
});

describe("B02/S1 Today, Inbox, Library, Feeds, and Search views", () => {
  test("Today renders today.summary counts, subtracts offline queued Review Events, shows titled Highlights, and avoids EmptyState flash [control:b02-today-view-ui]", async () => {
    const { ensureOfflineSpace, enqueueOfflineReviewEvent } =
      await import("../lib/offline-store");
    await ensureOfflineSpace(SPACE_ID);
    await enqueueOfflineReviewEvent({
      spaceId: SPACE_ID,
      event: {
        clientEventId: ClientEventIdSchema.parse(
          "b0200000-0000-4000-8000-000000000099",
        ),
        mode: "rediscover",
        subject: { kind: "highlight", highlightId: HL_2_ID },
        reviewedAt: "2026-12-06T12:05:00.000Z",
      },
    });

    const summaryDeferred = createDeferred<Response>();
    installFetchMock((url, init) => {
      if (url.includes("/trpc/billing.status")) {
        return trpcOk({
          plan: "trial",
          entitlement: "active",
          trialEndsAt: "2026-12-20T00:00:00.000Z",
          trialDaysRemaining: 14,
          currentPeriodEnd: null,
          stripeSubscriptionStatus: null,
          hasStripeCustomer: false,
          hasActiveSubscription: false,
          canUpgrade: true,
          canManageBilling: false,
          pricing: { monthlyUsd: 10, annualUsd: 96 },
        });
      }
      if (url.includes("/trpc/metrics.weeklyLoop")) {
        return trpcOk({
          windowDays: 7,
          windowStart: "2026-11-29T00:00:00.000Z",
          windowEnd: "2026-12-06T00:00:00.000Z",
          captureOrReadCount: 1,
          captureEventCount: 1,
          documentsReadCount: 1,
          highlightCount: 1,
          recallOrReflectCount: 0,
          hasCaptureOrRead: true,
          hasHighlight: true,
          hasRecallOrReflect: false,
          loopCompleted: false,
          onboarding: {
            dismissed: true,
            dismissedAt: "2026-12-06T00:00:00.000Z",
            completedSteps: {
              firstCapture: true,
              firstHighlight: true,
              firstReview: false,
              firstExport: false,
            },
          },
        });
      }
      if (url.includes("/trpc/today.summary")) {
        expect(readTrpcInput(url, init)).toEqual({ recallIndex: "ids" });
        return summaryDeferred.promise;
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: TodayPage } = await import("../app/(portal)/page");
    render(<TodayPage />);

    expect(screen.queryByText("No Highlights yet")).toBeNull();
    expect(screen.queryByText("No active Projects")).toBeNull();
    expect(screen.queryByText("All caught up on Review")).toBeNull();

    await act(async () => {
      summaryDeferred.resolve(trpcOk(makeTodaySummary()));
      await Promise.resolve();
    });

    await screen.findByText("6 due");
    expect(
      screen
        .getByRole("link", { name: /Modules should be deep/ })
        .getAttribute("href"),
    ).toBe(`/documents/${DOC_2_ID}?highlight=${HL_1_ID}&from=%2F`);

    expect(screen.getByText(/4 Recall/)).toBeTruthy();
    expect(screen.getByText(/1 Rediscover/)).toBeTruthy();
    expect(screen.getByText(/1 Reflect/)).toBeTruthy();
    expect(screen.getByText("Attention as a Resource")).toBeTruthy();
    expect(
      screen.getAllByText("Designing Deep Modules").length,
    ).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("42%")).toBeTruthy();
    expect(
      document.querySelector('[data-slot="progress-indicator"]'),
    ).not.toBeNull();
    expect(screen.getByText("Systems Craft")).toBeTruthy();
  });

  test("Inbox exposes Inbox and Later tabs only, wires useHotkeys triage shortcuts, hides none pills, and avoids EmptyState flash", async () => {
    const queueDeferred = createDeferred<Response>();
    const triageMutations: unknown[] = [];

    installFetchMock((url, init) => {
      if (url.includes("/trpc/captures.list")) {
        return trpcOk({ captures: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return queueDeferred.promise;
      }
      if (url.includes("/trpc/projects.suggestInboxItems")) {
        return trpcOk({ items: [] });
      }
      if (url.includes("/trpc/documents.triage")) {
        triageMutations.push(readTrpcInput(url, init));
        return trpcOk({
          document: makeDocument({
            id: DOC_1_ID,
            title: "First Inbox Read",
            readingStatus: "later",
          }),
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: InboxPage } = await import("../app/(portal)/inbox/page");
    render(<InboxPage />);

    const tabs = screen
      .getAllByRole("tab")
      .map((tab) => tab.textContent?.trim());
    expect(tabs).toEqual(["Inbox", "Later"]);
    expect(screen.queryByText("No Documents in Inbox")).toBeNull();

    await act(async () => {
      queueDeferred.resolve(
        trpcOk({
          documents: [
            makeDocument({
              id: DOC_1_ID,
              title: "First Inbox Read",
              readingStatus: "inbox",
              brainStatus: "none",
            }),
            makeDocument({
              id: DOC_2_ID,
              title: "Second Inbox Read",
              readingStatus: "inbox",
              brainStatus: "evergreen",
            }),
          ],
          nextCursor: null,
        }),
      );
      await Promise.resolve();
    });

    await screen.findByText("First Inbox Read");
    expect(screen.queryByText("none")).toBeNull();

    fireEvent.keyDown(document.body, { key: "j", code: "KeyJ" });
    fireEvent.keyDown(document.body, { key: "l", code: "KeyL" });

    await waitFor(() => {
      expect(triageMutations).toEqual([
        { documentId: DOC_2_ID, readingStatus: "later" },
      ]);
    });
  });

  test("Library loads All non-discarded Documents with cursor pagination, Unsorted chip, stale-response guard, and zero EmptyState flash [control:b02-library-view-ui]", async () => {
    const user = userEvent.setup();
    const listInputs: unknown[] = [];
    const firstPageDeferred = createDeferred<Response>();
    const unsortedDeferred = createDeferred<Response>();

    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.list")) {
        const input = readTrpcInput(url, init);
        listInputs.push(input);
        if (
          typeof input === "object" &&
          input !== null &&
          "kind" in input &&
          input.kind === "pdf"
        ) {
          return trpcOk({
            documents: [
              makeDocument({
                id: DOC_3_ID,
                kind: "pdf",
                title: "Server Filtered PDF",
                readingStatus: "archived",
                brainStatus: "none",
              }),
            ],
            nextCursor: null,
          });
        }
        if (
          typeof input === "object" &&
          input !== null &&
          "cursor" in input &&
          input.cursor === "cursor-page-2"
        ) {
          return trpcOk({
            documents: [
              makeDocument({
                id: DOC_3_ID,
                title: "Page Two Document",
                readingStatus: "archived",
                brainStatus: "reference",
              }),
            ],
            nextCursor: null,
          });
        }
        if (
          typeof input === "object" &&
          input !== null &&
          "brainStatus" in input &&
          input.brainStatus === "none"
        ) {
          return unsortedDeferred.promise;
        }
        return firstPageDeferred.promise;
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: LibraryPage } =
      await import("../app/(portal)/library/page");
    render(<LibraryPage />);

    expect(screen.queryByText(/No Documents/i)).toBeNull();

    await user.click(screen.getByRole("radio", { name: "Unsorted" }));

    await act(async () => {
      unsortedDeferred.resolve(
        trpcOk({
          documents: [
            makeDocument({
              id: DOC_2_ID,
              title: "Unsorted Draft",
              readingStatus: "later",
              brainStatus: "none",
            }),
          ],
          nextCursor: "cursor-page-2",
        }),
      );
      await Promise.resolve();
    });

    await screen.findByText("Unsorted Draft");
    expect(screen.queryByText("none")).toBeNull();

    await act(async () => {
      firstPageDeferred.resolve(
        trpcOk({
          documents: [
            makeDocument({
              id: DOC_1_ID,
              title: "Stale All Page Doc",
              readingStatus: "archived",
              brainStatus: "evergreen",
            }),
          ],
          nextCursor: null,
        }),
      );
      await Promise.resolve();
    });

    expect(screen.queryByText("Stale All Page Doc")).toBeNull();
    expect(listInputs[0]).toMatchObject({ excludeDiscarded: true });
    expect(listInputs[1]).toMatchObject({
      excludeDiscarded: true,
      brainStatus: "none",
    });

    await user.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText("Page Two Document");

    await user.click(screen.getByRole("combobox", { name: "Format" }));
    await user.click(await screen.findByRole("option", { name: "PDF" }));
    await screen.findByText("Server Filtered PDF");
    await waitFor(() => {
      expect(listInputs.at(-1)).toMatchObject({
        excludeDiscarded: true,
        brainStatus: "none",
        kind: "pdf",
      });
    });
  });

  test("Standalone /feeds route loads FeedsPanel, /search drops pgvector and duplicate Note form, and /brain redirects to /search", async () => {
    installFetchMock((url) => {
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/feeds.list")) {
        return trpcOk({
          feeds: [
            {
              id: FEED_1_ID,
              name: "Architecture Notes",
              feedUrl: "https://arch.example.com/rss.xml",
              siteUrl: "https://arch.example.com/",
              defaultProjectId: null,
              etag: null,
              lastModified: null,
              lastSyncedAt: "2026-12-06T10:00:00.000Z",
              lastPolledAt: "2026-12-06T10:00:00.000Z",
              lastError: null,
              failureCount: 0,
              createdAt: "2026-12-06T10:00:00.000Z",
              updatedAt: "2026-12-06T10:00:00.000Z",
            },
          ],
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: FeedsPage } = await import("../app/(portal)/feeds/page");
    render(<FeedsPage />);
    expect(
      screen.getByRole("heading", { level: 1, name: "Feeds" }),
    ).toBeTruthy();
    await screen.findByText("Architecture Notes");

    cleanup();

    const { default: SearchPage } = await import("../app/(portal)/search/page");
    const { container } = render(<SearchPage />);
    expect(
      screen.getByRole("heading", { level: 1, name: "Search" }),
    ).toBeTruthy();
    expect(container.textContent?.toLowerCase()).not.toContain("pgvector");
    expect(screen.queryByText("New Evergreen Note")).toBeNull();

    const { default: BrainRedirectPage } =
      await import("../app/(portal)/brain/page");
    expect(() => BrainRedirectPage()).toThrow(TestNextRedirectError);
    expect(testNavigation.redirected).toEqual(["/search"]);
  });

  test("AppShell NAV_GROUPS includes /feeds and /search on live routes", async () => {
    const { AppShell } = await import("../components/app-shell");
    const { container } = render(
      <AppShell userEmail="reader@example.com" initialSidebarState="expanded">
        <div>Body</div>
      </AppShell>,
    );
    const aside = container.querySelector("aside");
    expect(aside).not.toBeNull();
    if (!(aside instanceof HTMLElement)) {
      throw new Error("Expected desktop aside");
    }
    const hrefs = within(aside)
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));
    expect(hrefs).toContain("/feeds");
    expect(hrefs).toContain("/search");
    expect(hrefs).not.toContain("/brain");
  });

  test("Library and Inbox show retryable error states on failed initial loads, and Today reloads after offline store clear", async () => {
    const user = userEvent.setup();
    let libraryCalls = 0;
    installFetchMock((url) => {
      if (url.includes("/trpc/documents.list")) {
        libraryCalls += 1;
        if (libraryCalls === 1) {
          return new Response(
            JSON.stringify({ error: { json: { message: "Library offline" } } }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        return trpcOk({
          documents: [
            makeDocument({ id: DOC_1_ID, title: "Recovered Library Doc" }),
          ],
          nextCursor: null,
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: LibraryPage } =
      await import("../app/(portal)/library/page");
    render(<LibraryPage />);
    await screen.findByText("Could not load Library");
    expect(screen.queryByText("No Documents match these filters")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Recovered Library Doc");
    cleanup();

    let inboxCalls = 0;
    installFetchMock((url) => {
      if (url.includes("/trpc/captures.list")) {
        return trpcOk({ captures: [] });
      }
      if (url.includes("/trpc/projects.suggestInbox")) {
        return trpcOk({ items: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        inboxCalls += 1;
        if (inboxCalls === 1) {
          return new Response(
            JSON.stringify({ error: { json: { message: "Inbox offline" } } }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        return trpcOk({
          documents: [
            makeDocument({ id: DOC_2_ID, title: "Recovered Inbox Doc" }),
          ],
          nextCursor: null,
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: InboxPage } = await import("../app/(portal)/inbox/page");
    render(<InboxPage />);
    await screen.findByText("Could not load Inbox");
    expect(screen.queryByText("No Documents in Inbox")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Recovered Inbox Doc");
    cleanup();

    let todayCalls = 0;
    installFetchMock((url) => {
      if (url.includes("/trpc/billing.status")) {
        return trpcOk({
          plan: "trial",
          lapsed: false,
          trialEndsAt: null,
          stripeCustomerId: null,
          stripeSubscriptionStatus: null,
        });
      }
      if (url.includes("/trpc/metrics.weeklyLoop")) {
        return trpcOk({
          windowDays: 7,
          activeReviewDays: 0,
          documentsCaptured: 0,
          highlightsCreated: 0,
          reviewsCompleted: 0,
          onboarding: {
            dismissed: true,
            dismissedAt: "2026-12-06T00:00:00.000Z",
            steps: [],
          },
        });
      }
      if (url.includes("/trpc/today.summary")) {
        todayCalls += 1;
        return trpcOk(
          makeTodaySummary({
            inbox: {
              count: todayCalls === 1 ? 1 : 0,
              items:
                todayCalls === 1
                  ? [
                      {
                        id: DOC_1_ID,
                        kind: "web",
                        title: "Session One Doc",
                        author: null,
                        canonicalUrl: null,
                        readingStatus: "inbox",
                        brainStatus: "none",
                        fetchStatus: "ready",
                        readingProgress: 0,
                        lastReadAt: null,
                        createdAt: "2026-12-06T08:00:00.000Z",
                        updatedAt: "2026-12-06T08:00:00.000Z",
                      },
                    ]
                  : [],
            },
          }),
        );
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: TodayPage } = await import("../app/(portal)/page");
    render(<TodayPage />);
    await screen.findByText("Session One Doc");
    expect(todayCalls).toBe(1);

    const { clearOfflineStore } = await import("../lib/offline-store");
    await act(async () => {
      await clearOfflineStore();
    });

    await waitFor(() => {
      expect(todayCalls).toBe(2);
    });
    await waitFor(() => {
      expect(screen.queryByText("Session One Doc")).toBeNull();
    });
  });

  test("DocumentListCard styles selection via data-selected attribute rather than conditional className", async () => {
    const { DocumentListCard } =
      await import("../components/document-list-card");
    const doc = makeDocument({ id: DOC_1_ID, title: "Styled Card" });
    const { container, rerender } = render(
      <DocumentListCard
        doc={doc}
        onDeleted={() => {}}
        selected={false}
        onTriage={() => {}}
      />,
    );
    const card = container.querySelector('[data-slot="card"]');
    expect(card).not.toBeNull();
    const unselectedClass = card?.getAttribute("class") ?? "";
    expect(card?.getAttribute("data-selected")).toBeNull();
    expect(unselectedClass).toContain("data-[selected=true]:ring-2");

    rerender(
      <DocumentListCard
        doc={doc}
        onDeleted={() => {}}
        selected
        onTriage={() => {}}
      />,
    );
    expect(card?.getAttribute("data-selected")).toBe("true");
    expect(card?.getAttribute("class")).toBe(unselectedClass);
  });

  test("Today does not reload recursively when offline-store clear fires during a signed-out session", async () => {
    const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54921";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";

    let todayCalls = 0;
    let clearEvents = 0;
    const { clearOfflineStore, subscribeOfflineStoreClear } =
      await import("../lib/offline-store");
    const unsubscribe = subscribeOfflineStoreClear(() => {
      clearEvents += 1;
    });

    try {
      installFetchMock((url) => {
        if (url.includes("/trpc/billing.status")) {
          return trpcOk({
            plan: "trial",
            entitlement: "active",
            trialEndsAt: null,
            trialDaysRemaining: 0,
            currentPeriodEnd: null,
            stripeSubscriptionStatus: null,
            hasStripeCustomer: false,
            hasActiveSubscription: false,
            canUpgrade: true,
            canManageBilling: false,
            pricing: { monthlyUsd: 10, annualUsd: 96 },
          });
        }
        if (url.includes("/trpc/metrics.weeklyLoop")) {
          return trpcOk({
            windowDays: 7,
            windowStart: "2026-11-29T00:00:00.000Z",
            windowEnd: "2026-12-06T00:00:00.000Z",
            activeReviewDays: 0,
            documentsCaptured: 0,
            highlightsCreated: 0,
            reviewsCompleted: 0,
            onboarding: {
              dismissed: true,
              dismissedAt: "2026-12-06T00:00:00.000Z",
              steps: [],
            },
          });
        }
        if (url.includes("/trpc/today.summary")) {
          todayCalls += 1;
          return new Response(
            JSON.stringify({ error: { json: { message: "Unauthorized" } } }),
            { status: 401, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({}), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      });

      const { default: TodayPage } = await import("../app/(portal)/page");
      render(<TodayPage />);
      await screen.findByText("Could not load Today");

      await act(async () => {
        await clearOfflineStore();
        await new Promise((resolve) => setTimeout(resolve, 60));
      });

      expect(todayCalls).toBeLessThanOrEqual(2);
      expect(clearEvents).toBeLessThanOrEqual(2);
    } finally {
      unsubscribe();
      if (prevUrl === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
      }
      if (prevKey === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevKey;
      }
    }
  });

  test("Inbox k shortcut navigates backward from clamped selection index after triaging the last item [control:inbox-k-clamped-selection]", async () => {
    let queueDocs = [
      makeDocument({ id: DOC_1_ID, title: "First Inbox Doc" }),
      makeDocument({ id: DOC_2_ID, title: "Second Inbox Doc" }),
      makeDocument({ id: DOC_3_ID, title: "Third Inbox Doc" }),
    ];

    installFetchMock((url, init) => {
      if (url.includes("/trpc/captures.list")) {
        return trpcOk({ captures: [] });
      }
      if (url.includes("/trpc/projects.suggestInboxItems")) {
        return trpcOk({ items: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: queueDocs, nextCursor: null });
      }
      if (url.includes("/trpc/documents.triage")) {
        const input = readTrpcInput(url, init);
        if (
          typeof input === "object" &&
          input !== null &&
          "documentId" in input
        ) {
          queueDocs = queueDocs.filter((doc) => doc.id !== input.documentId);
        }
        return trpcOk({
          document: makeDocument({
            id: DOC_3_ID,
            title: "Third Inbox Doc",
            readingStatus: "archived",
          }),
          recallCardsEnrolled: 0,
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: InboxPage } = await import("../app/(portal)/inbox/page");
    const { container } = render(<InboxPage />);
    await screen.findByText("Third Inbox Doc");

    fireEvent.keyDown(document.body, { key: "j", code: "KeyJ" });
    fireEvent.keyDown(document.body, { key: "j", code: "KeyJ" });
    await waitFor(() => {
      const selected = container.querySelector('[data-selected="true"]');
      expect(selected?.textContent).toContain("Third Inbox Doc");
    });

    fireEvent.keyDown(document.body, { key: "e", code: "KeyE" });
    await waitFor(() => {
      expect(screen.queryByText("Third Inbox Doc") === null).toBe(true);
    });
    await waitFor(() => {
      const selected = container.querySelector('[data-selected="true"]');
      expect(selected?.textContent).toContain("Second Inbox Doc");
    });

    fireEvent.keyDown(document.body, { key: "k", code: "KeyK" });
    await waitFor(() => {
      const selected = container.querySelector('[data-selected="true"]');
      expect(selected?.textContent).toContain("First Inbox Doc");
    });
  });

  test("resolveTodayQuoteCard maps Document, Standalone, and Note links and omits empty attribution [criterion:QOTD-UI-1] [control:daily-quote-ui-links]", () => {
    const docHighlight: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "State legibility simplifies local practice.",
      note: null,
      documentId: DOC_1_ID,
      sourceTitle: "Seeing Like a State",
      author: "James C. Scott",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };
    expect(resolveTodayQuoteCard(docHighlight)).toEqual({
      kind: "highlight",
      kindLabel: "Document Highlight",
      href: `/documents/${DOC_1_ID}?highlight=${HL_1_ID}&from=%2F`,
      linkLabel: "Open Document",
      attribution: "Seeing Like a State · James C. Scott",
    });

    const unattributedStandalone: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_2_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "A quote without attribution.",
      note: null,
      documentId: null,
      sourceTitle: null,
      author: null,
      attributedTo: null,
      attributedWork: null,
      provenance: "unverified",
    };
    expect(resolveTodayQuoteCard(unattributedStandalone)).toEqual({
      kind: "highlight",
      kindLabel: "Standalone Highlight",
      href: `/highlights/${HL_2_ID}?from=%2F`,
      linkLabel: "Open Highlight",
      attribution: null,
    });

    const noteQuote: TodayQuote = {
      kind: "note",
      subject: { kind: "note", noteId: "b0200000-0000-4000-8000-000000000091" },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      title: "Focus Principle",
      bodyMarkdown: "",
    };
    expect(resolveTodayQuoteCard(noteQuote)).toEqual({
      kind: "note",
      kindLabel: "Evergreen Note",
      href: "/notes/b0200000-0000-4000-8000-000000000091",
      linkLabel: "Open Evergreen Note",
      attribution: null,
    });

    const id = <T,>(value: T): T => value;
    for (const quote of [docHighlight, unattributedStandalone, noteQuote]) {
      const card = resolveTodayQuoteCard(quote);
      expect(id(resolveTodayQuoteCard(quote))).toEqual(card);
      expect(resolveTodayQuoteCard(id(quote))).toEqual(card);
    }
  });

  test("Today renders Quote of the Day above Due for Review, clears with focus return, and preserves card on Clear error [criterion:QOTD-2] [criterion:QOTD-A11Y-3] [criterion:QOTD-ERR-2] [criterion:QOTD-UI-1] [control:daily-quote-today-ui]", async () => {
    const user = userEvent.setup();
    const docQuote: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Simplicity is prerequisite for reliability.",
      note: null,
      documentId: DOC_1_ID,
      sourceTitle: "Truths That Might Hurt",
      author: "Edsger W. Dijkstra",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };

    let clearCalls = 0;
    let deferredClear = Promise.withResolvers<Response>();

    installFetchMock((url) => {
      if (url.includes("/trpc/billing.status")) {
        return trpcOk({
          plan: "pro",
          entitlement: "active",
          trialEndsAt: null,
          trialDaysRemaining: 0,
          hasActiveSubscription: true,
          canUpgrade: false,
          canManageBilling: true,
          pricing: { monthlyUsd: 10, annualUsd: 96 },
        });
      }
      if (url.includes("/trpc/metrics.weeklyLoop")) {
        return trpcOk({
          windowDays: 7,
          windowStart: "2026-12-06T00:00:00.000Z",
          windowEnd: "2026-12-13T00:00:00.000Z",
          activeReviewDays: 3,
          documentsCaptured: 2,
          highlightsCreated: 4,
          reviewsCompleted: 6,
          onboarding: {
            dismissed: true,
            dismissedAt: "2026-12-06T00:00:00.000Z",
            steps: [],
          },
        });
      }
      if (url.includes("/trpc/today.summary")) {
        return trpcOk(makeTodaySummary({ quoteOfTheDay: docQuote }));
      }
      if (url.includes("/trpc/today.clearQuote")) {
        clearCalls += 1;
        return deferredClear.promise;
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: TodayPage } = await import("../app/(portal)/page");
    render(<TodayPage />);

    const quoteHeading = await screen.findByRole("heading", {
      name: "Quote of the Day",
    });
    const reviewHeading = screen.getByRole("heading", {
      name: "Due for Review",
    });
    expect(
      Boolean(
        quoteHeading.compareDocumentPosition(reviewHeading) &
        Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);

    expect(
      screen.getByText("Simplicity is prerequisite for reliability."),
    ).toBeTruthy();
    expect(
      screen.getByText("Truths That Might Hurt · Edsger W. Dijkstra"),
    ).toBeTruthy();
    const sourceLink = screen.getByRole("link", { name: "Open Document" });
    expect(sourceLink.getAttribute("href")).toBe(
      `/documents/${DOC_1_ID}?highlight=${HL_1_ID}&from=%2F`,
    );

    const clearBtn = screen.getByRole("button", {
      name: "Clear Quote of the Day",
    });
    await user.click(clearBtn);
    await user.click(clearBtn);
    expect(clearCalls).toBe(1);

    deferredClear.resolve(
      new Response(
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
      ),
    );
    await screen.findByRole("alert");
    expect(
      screen.getByText("Simplicity is prerequisite for reliability."),
    ).toBeTruthy();

    deferredClear = Promise.withResolvers<Response>();
    const retryClearBtn = screen.getByRole("button", {
      name: "Clear Quote of the Day",
    });
    retryClearBtn.focus();
    await user.click(retryClearBtn);
    expect(clearCalls).toBe(2);
    deferredClear.resolve(trpcOk({ cleared: true }));

    await waitFor(() => {
      expect(
        screen.queryByRole("heading", { name: "Quote of the Day" }),
      ).toBeNull();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(reviewHeading);
    });
  });

  test("Today renders unattributed Standalone Highlight, empty-body Evergreen Note, and long clamped passage cleanly [criterion:QOTD-UI-1] [control:daily-quote-today-edge-ui]", async () => {
    const emptyBodyNote: TodayQuote = {
      kind: "note",
      subject: { kind: "note", noteId: "b0200000-0000-4000-8000-000000000099" },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      title: "Title Only Note",
      bodyMarkdown: "",
    };

    installFetchMock((url) => {
      if (url.includes("/trpc/billing.status")) {
        return trpcOk({
          plan: "pro",
          entitlement: "active",
          trialEndsAt: null,
          trialDaysRemaining: 0,
          hasActiveSubscription: true,
          canUpgrade: false,
          canManageBilling: true,
          pricing: { monthlyUsd: 10, annualUsd: 96 },
        });
      }
      if (url.includes("/trpc/metrics.weeklyLoop")) {
        return trpcOk({
          windowDays: 7,
          windowStart: "2026-12-06T00:00:00.000Z",
          windowEnd: "2026-12-13T00:00:00.000Z",
          activeReviewDays: 1,
          documentsCaptured: 1,
          highlightsCreated: 1,
          reviewsCompleted: 1,
          onboarding: {
            dismissed: true,
            dismissedAt: "2026-12-06T00:00:00.000Z",
            steps: [],
          },
        });
      }
      if (url.includes("/trpc/today.summary")) {
        return trpcOk(makeTodaySummary({ quoteOfTheDay: emptyBodyNote }));
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: TodayPage } = await import("../app/(portal)/page");
    render(<TodayPage />);

    await screen.findByRole("heading", { name: "Quote of the Day" });
    expect(screen.getByText("Title Only Note")).toBeTruthy();
    const noteLink = screen.getByRole("link", { name: "Open Evergreen Note" });
    expect(noteLink.getAttribute("href")).toBe(
      "/notes/b0200000-0000-4000-8000-000000000099",
    );

    cleanup();

    const longStandalone: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_2_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "A".repeat(5_000),
      note: null,
      documentId: null,
      sourceTitle: null,
      author: null,
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };
    installFetchMock((url) => {
      if (url.includes("/trpc/billing.status")) {
        return trpcOk({
          plan: "pro",
          entitlement: "active",
          trialEndsAt: null,
          trialDaysRemaining: 0,
          hasActiveSubscription: true,
          canUpgrade: false,
          canManageBilling: true,
          pricing: { monthlyUsd: 10, annualUsd: 96 },
        });
      }
      if (url.includes("/trpc/metrics.weeklyLoop")) {
        return trpcOk({
          windowDays: 7,
          windowStart: "2026-12-06T00:00:00.000Z",
          windowEnd: "2026-12-13T00:00:00.000Z",
          activeReviewDays: 1,
          documentsCaptured: 1,
          highlightsCreated: 1,
          reviewsCompleted: 1,
          onboarding: {
            dismissed: true,
            dismissedAt: "2026-12-06T00:00:00.000Z",
            steps: [],
          },
        });
      }
      if (url.includes("/trpc/today.summary")) {
        return trpcOk(makeTodaySummary({ quoteOfTheDay: longStandalone }));
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { container } = render(<TodayPage />);
    await screen.findByRole("heading", { name: "Quote of the Day" });
    const hlLink = screen.getByRole("link", { name: "Open Highlight" });
    expect(hlLink.getAttribute("href")).toBe(`/highlights/${HL_2_ID}?from=%2F`);
    const quoteSection = container.querySelector(
      'section[aria-labelledby="today-quote-heading"]',
    );
    expect(quoteSection?.textContent).not.toContain("· ");
    expect(
      quoteSection?.querySelector("blockquote p.line-clamp-5.break-words"),
    ).not.toBeNull();
  });

  test("Today Refresh during in-flight Clear does not restore the cleared card and still moves focus to Due for Review [criterion:QOTD-2] [criterion:QOTD-A11Y-3] [control:daily-quote-today-refresh-race]", async () => {
    const user = userEvent.setup();
    const pinnedQuote: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Focus stays steady across Refresh and Clear.",
      note: null,
      documentId: DOC_1_ID,
      sourceTitle: "Seeing Like a State",
      author: "James C. Scott",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };
    const deferredClear = Promise.withResolvers<Response>();
    const deferredRefreshSummary = Promise.withResolvers<Response>();
    let summaryCalls = 0;

    installFetchMock((url) => {
      if (url.includes("/trpc/billing.status")) {
        return trpcOk({
          plan: "pro",
          entitlement: "active",
          trialEndsAt: null,
          trialDaysRemaining: 0,
          hasActiveSubscription: true,
          canUpgrade: false,
          canManageBilling: true,
          pricing: { monthlyUsd: 10, annualUsd: 96 },
        });
      }
      if (url.includes("/trpc/metrics.weeklyLoop")) {
        return trpcOk({
          windowDays: 7,
          windowStart: "2026-12-06T00:00:00.000Z",
          windowEnd: "2026-12-13T00:00:00.000Z",
          activeReviewDays: 1,
          documentsCaptured: 1,
          highlightsCreated: 1,
          reviewsCompleted: 1,
          onboarding: {
            dismissed: true,
            dismissedAt: "2026-12-06T00:00:00.000Z",
            steps: [],
          },
        });
      }
      if (url.includes("/trpc/today.summary")) {
        summaryCalls += 1;
        if (summaryCalls === 1) {
          return trpcOk(makeTodaySummary({ quoteOfTheDay: pinnedQuote }));
        }
        return deferredRefreshSummary.promise;
      }
      if (url.includes("/trpc/today.clearQuote")) {
        return deferredClear.promise;
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: TodayPage } = await import("@/app/(portal)/page");
    render(<TodayPage />);
    await screen.findByRole("heading", { name: "Quote of the Day" });

    await user.click(
      screen.getByRole("button", { name: "Clear Quote of the Day" }),
    );
    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    await user.click(refreshButton);

    await act(async () => {
      deferredClear.resolve(trpcOk({ cleared: true }));
    });
    await act(async () => {
      deferredRefreshSummary.resolve(
        trpcOk(makeTodaySummary({ quoteOfTheDay: pinnedQuote })),
      );
    });

    await screen.findByRole("heading", { name: "Due for Review" });
    expect(
      screen.queryByRole("heading", { name: "Quote of the Day" }) === null,
    ).toBe(true);
    expect(document.activeElement?.id).toBe("today-review-heading");

    const postClearRefreshSummary = Promise.withResolvers<Response>();
    const deferredFailedClear = Promise.withResolvers<Response>();
    const deferredRaceRefreshSummary = Promise.withResolvers<Response>();
    let phase: "postClear" | "failClearRace" = "postClear";

    installFetchMock((url) => {
      if (url.includes("/trpc/billing.status")) {
        return trpcOk({
          plan: "pro",
          entitlement: "active",
          trialEndsAt: null,
          trialDaysRemaining: 0,
          hasActiveSubscription: true,
          canUpgrade: false,
          canManageBilling: true,
          pricing: { monthlyUsd: 10, annualUsd: 96 },
        });
      }
      if (url.includes("/trpc/metrics.weeklyLoop")) {
        return trpcOk({
          windowDays: 7,
          windowStart: "2026-12-06T00:00:00.000Z",
          windowEnd: "2026-12-13T00:00:00.000Z",
          activeReviewDays: 1,
          documentsCaptured: 1,
          highlightsCreated: 1,
          reviewsCompleted: 1,
          onboarding: {
            dismissed: true,
            dismissedAt: "2026-12-06T00:00:00.000Z",
            steps: [],
          },
        });
      }
      if (url.includes("/trpc/today.summary")) {
        return phase === "postClear"
          ? postClearRefreshSummary.promise
          : deferredRaceRefreshSummary.promise;
      }
      if (url.includes("/trpc/today.clearQuote")) {
        return deferredFailedClear.promise;
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await act(async () => {
      postClearRefreshSummary.resolve(
        trpcOk(makeTodaySummary({ quoteOfTheDay: pinnedQuote })),
      );
    });
    await screen.findByRole("heading", { name: "Quote of the Day" });
    expect(screen.queryByText("Quote of the Day cleared.") === null).toBe(true);

    phase = "failClearRace";
    await user.click(
      screen.getByRole("button", { name: "Clear Quote of the Day" }),
    );
    await user.click(screen.getByRole("button", { name: "Refresh" }));

    await act(async () => {
      deferredFailedClear.resolve(
        new Response(
          JSON.stringify({
            error: {
              json: {
                message: "Clear failed during Refresh",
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
      deferredRaceRefreshSummary.resolve(
        trpcOk(makeTodaySummary({ quoteOfTheDay: pinnedQuote })),
      );
    });

    await screen.findByRole("heading", { name: "Quote of the Day" });
    expect(screen.getByRole("alert").textContent).toContain(
      "Clear failed during Refresh",
    );
  });

  test("Today Clear matches the displayed pin and reloads a newer pin instead of clearing it [criterion:QOTD-3] [control:daily-quote-today-stale-clear]", async () => {
    const user = userEvent.setup();
    const staleHighlightQuote: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Displayed Highlight before another tab pinned a Note.",
      note: null,
      documentId: DOC_1_ID,
      sourceTitle: "Seeing Like a State",
      author: "James C. Scott",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };
    const newerNoteQuote: TodayQuote = {
      kind: "note",
      subject: { kind: "note", noteId: DOC_2_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:05:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      title: "Newer Pinned Recall Note",
      bodyMarkdown: "Pinned in Daily Review after Today loaded.",
    };
    const clearInputs: unknown[] = [];
    const deferredClear = createDeferred<Response>();
    const deferredStaleRefresh = createDeferred<Response>();
    let summaryCalls = 0;
    let clearCalls = 0;
    let quoteReloadCalls = 0;

    installFetchMock((url, init) => {
      if (url.includes("/trpc/billing.status")) {
        return trpcOk({
          plan: "pro",
          entitlement: "active",
          trialEndsAt: null,
          trialDaysRemaining: 0,
          hasActiveSubscription: true,
          canUpgrade: false,
          canManageBilling: true,
          pricing: { monthlyUsd: 10, annualUsd: 96 },
        });
      }
      if (url.includes("/trpc/metrics.weeklyLoop")) {
        return trpcOk({
          windowDays: 7,
          windowStart: "2026-12-06T00:00:00.000Z",
          windowEnd: "2026-12-13T00:00:00.000Z",
          activeReviewDays: 1,
          documentsCaptured: 1,
          highlightsCreated: 1,
          reviewsCompleted: 1,
          onboarding: {
            dismissed: true,
            dismissedAt: "2026-12-06T00:00:00.000Z",
            steps: [],
          },
        });
      }
      if (url.includes("/trpc/today.summary")) {
        summaryCalls += 1;
        if (summaryCalls === 1) {
          return trpcOk(
            makeTodaySummary({ quoteOfTheDay: staleHighlightQuote }),
          );
        }
        return deferredStaleRefresh.promise;
      }
      if (url.includes("/trpc/today.clearQuote")) {
        clearCalls += 1;
        clearInputs.push(readTrpcInput(url, init));
        return clearCalls === 1
          ? deferredClear.promise
          : trpcOk({ cleared: false });
      }
      if (url.includes("/trpc/today.quote")) {
        quoteReloadCalls += 1;
        return trpcOk({
          quote: quoteReloadCalls === 1 ? newerNoteQuote : null,
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: TodayPage } = await import("@/app/(portal)/page");
    render(<TodayPage />);
    await screen.findByText(
      "Displayed Highlight before another tab pinned a Note.",
    );

    await user.click(
      screen.getByRole("button", { name: "Clear Quote of the Day" }),
    );
    await user.click(screen.getByRole("button", { name: "Refresh" }));

    await act(async () => {
      deferredClear.resolve(trpcOk({ cleared: false }));
    });
    await act(async () => {
      deferredStaleRefresh.resolve(
        trpcOk(makeTodaySummary({ quoteOfTheDay: staleHighlightQuote })),
      );
    });

    await screen.findByText("Newer Pinned Recall Note");
    expect(clearInputs).toEqual([
      {
        expectedSubject: { kind: "highlight", highlightId: HL_1_ID },
        expectedPinnedDate: "2026-12-13",
      },
    ]);
    expect(screen.queryByText("Quote of the Day cleared.") === null).toBe(true);

    await user.click(
      screen.getByRole("button", { name: "Clear Quote of the Day" }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("heading", { name: "Quote of the Day" }) === null,
      ).toBe(true);
    });
    expect(clearInputs[1]).toEqual({
      expectedSubject: { kind: "note", noteId: DOC_2_ID },
      expectedPinnedDate: "2026-12-13",
    });
    expect(document.activeElement?.id).toBe("today-review-heading");
  });

  test("Today drops expired Quote of the Day at Space midnight and rechecks when a suspended tab resumes [criterion:QOTD-4] [control:daily-quote-today-midnight]", async () => {
    const originalDateNow = Date.now;
    const originalVisibilityState = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState",
    );
    let clockOffsetMs =
      Date.parse("2026-12-13T19:59:59.930Z") - originalDateNow();
    Date.now = () => originalDateNow() + clockOffsetMs;

    const dubaiMidnightIso = "2026-12-13T20:00:00.000Z";
    const dubaiMidnightMs = Date.parse(dubaiMidnightIso);
    const expiringQuote: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T19:59:40.000Z",
      expiresAt: dubaiMidnightIso,
      text: "Highlight pinned right before Asia/Dubai midnight.",
      note: null,
      documentId: DOC_1_ID,
      sourceTitle: "Seeing Like a State",
      author: "James C. Scott",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };
    const nextDayNoteQuote: TodayQuote = {
      kind: "note",
      subject: { kind: "note", noteId: DOC_2_ID },
      pinnedDate: "2026-12-14",
      pinnedAt: "2026-12-13T20:02:00.000Z",
      expiresAt: "2026-12-14T20:00:00.000Z",
      title: "Morning December 14 Pin",
      bodyMarkdown: "Pinned in another tab after midnight.",
    };
    let quoteRechecks = 0;
    let returnNextDayPin = false;

    try {
      installFetchMock((url) => {
        if (url.includes("/trpc/billing.status")) {
          return trpcOk({
            plan: "pro",
            entitlement: "active",
            trialEndsAt: null,
            trialDaysRemaining: 0,
            hasActiveSubscription: true,
            canUpgrade: false,
            canManageBilling: true,
            pricing: { monthlyUsd: 10, annualUsd: 96 },
          });
        }
        if (url.includes("/trpc/metrics.weeklyLoop")) {
          return trpcOk({
            windowDays: 7,
            windowStart: "2026-12-06T00:00:00.000Z",
            windowEnd: "2026-12-13T00:00:00.000Z",
            activeReviewDays: 1,
            documentsCaptured: 1,
            highlightsCreated: 1,
            reviewsCompleted: 1,
            onboarding: {
              dismissed: true,
              dismissedAt: "2026-12-06T00:00:00.000Z",
              steps: [],
            },
          });
        }
        if (url.includes("/trpc/today.summary")) {
          return trpcOk(makeTodaySummary({ quoteOfTheDay: expiringQuote }));
        }
        if (url.includes("/trpc/today.quote")) {
          quoteRechecks += 1;
          if (returnNextDayPin) {
            return trpcOk({ quote: nextDayNoteQuote });
          }
          return trpcOk({
            quote: Date.now() >= dubaiMidnightMs ? null : expiringQuote,
          });
        }
        throw new Error(`Unexpected request: ${url}`);
      });

      const { default: TodayPage } = await import("@/app/(portal)/page");
      render(<TodayPage />);
      await screen.findByText(
        "Highlight pinned right before Asia/Dubai midnight.",
      );
      const clearButton = screen.getByRole("button", {
        name: "Clear Quote of the Day",
      });
      clearButton.focus();

      await waitFor(() => {
        expect(
          screen.queryByRole("heading", { name: "Quote of the Day" }) === null,
        ).toBe(true);
      });
      expect(quoteRechecks).toBeGreaterThanOrEqual(1);
      expect(document.activeElement?.id).toBe("today-review-heading");

      returnNextDayPin = true;
      clockOffsetMs += 120_000;
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "visible",
      });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await screen.findByText("Morning December 14 Pin");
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
    }
  });

  test("Today rearms clock-skew expiry timer after unchanged responses and transient errors until midnight expires [criterion:QOTD-4] [control:daily-quote-today-skew-rearm]", async () => {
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

    const skewedQuote: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T19:59:40.000Z",
      expiresAt: skewedMidnightIso,
      text: "Highlight active while browser clock is ahead of server.",
      note: null,
      documentId: DOC_1_ID,
      sourceTitle: "Seeing Like a State",
      author: "James C. Scott",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };
    let quoteRechecks = 0;

    try {
      installFetchMock((url) => {
        if (url.includes("/trpc/billing.status")) {
          return trpcOk({
            plan: "pro",
            entitlement: "active",
            trialEndsAt: null,
            trialDaysRemaining: 0,
            hasActiveSubscription: true,
            canUpgrade: false,
            canManageBilling: true,
            pricing: { monthlyUsd: 10, annualUsd: 96 },
          });
        }
        if (url.includes("/trpc/metrics.weeklyLoop")) {
          return trpcOk({
            windowDays: 7,
            windowStart: "2026-12-06T00:00:00.000Z",
            windowEnd: "2026-12-13T00:00:00.000Z",
            activeReviewDays: 1,
            documentsCaptured: 1,
            highlightsCreated: 1,
            reviewsCompleted: 1,
            onboarding: {
              dismissed: true,
              dismissedAt: "2026-12-06T00:00:00.000Z",
              steps: [],
            },
          });
        }
        if (url.includes("/trpc/today.summary")) {
          return trpcOk(makeTodaySummary({ quoteOfTheDay: skewedQuote }));
        }
        if (url.includes("/trpc/today.quote")) {
          quoteRechecks += 1;
          if (quoteRechecks === 1) {
            return trpcOk({ quote: skewedQuote });
          }
          if (quoteRechecks === 2) {
            return new Response(
              JSON.stringify({
                error: {
                  json: {
                    message: "Transient recheck error",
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
        throw new Error(`Unexpected request: ${url}`);
      });

      const { default: TodayPage } = await import("@/app/(portal)/page");
      render(<TodayPage />);
      await screen.findByText(
        "Highlight active while browser clock is ahead of server.",
      );

      await waitFor(() => {
        expect(quoteRechecks).toBe(3);
        expect(
          screen.queryByRole("heading", { name: "Quote of the Day" }) === null,
        ).toBe(true);
      });
    } finally {
      Reflect.set(window, "setTimeout", originalSetTimeout);
      Date.now = originalDateNow;
    }
  });

  test("Today resets prior Clear error and status feedback when focus recheck loads a different pin [criterion:QOTD-2] [criterion:QOTD-ERR-2] [control:daily-quote-today-resume-feedback]", async () => {
    const noteId = "b0200000-0000-4000-8000-000000000061";
    const highlightQuote: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Initial Highlight quote on Today.",
      note: null,
      documentId: DOC_1_ID,
      sourceTitle: "Seeing Like a State",
      author: "James C. Scott",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };
    const noteQuote: TodayQuote = {
      kind: "note",
      subject: { kind: "note", noteId },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T11:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      title: "Replacement Note Quote",
      bodyMarkdown: "Freshly pinned in another tab.",
    };
    let serverQuote: TodayQuote | null = highlightQuote;
    let failNextClear = true;

    installFetchMock((url) => {
      if (url.includes("/trpc/billing.status")) {
        return trpcOk({
          plan: "pro",
          entitlement: "active",
          trialEndsAt: null,
          trialDaysRemaining: 0,
          hasActiveSubscription: true,
          canUpgrade: false,
          canManageBilling: true,
          pricing: { monthlyUsd: 10, annualUsd: 96 },
        });
      }
      if (url.includes("/trpc/metrics.weeklyLoop")) {
        return trpcOk({
          windowDays: 7,
          windowStart: "2026-12-06T00:00:00.000Z",
          windowEnd: "2026-12-13T00:00:00.000Z",
          activeReviewDays: 1,
          documentsCaptured: 1,
          highlightsCreated: 1,
          reviewsCompleted: 1,
          onboarding: {
            dismissed: true,
            dismissedAt: "2026-12-06T00:00:00.000Z",
            steps: [],
          },
        });
      }
      if (url.includes("/trpc/today.summary")) {
        return trpcOk(makeTodaySummary({ quoteOfTheDay: serverQuote }));
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({ quote: serverQuote });
      }
      if (url.includes("/trpc/today.clearQuote")) {
        if (failNextClear) {
          failNextClear = false;
          return new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Clear failed on Highlight",
                  code: -32603,
                  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                },
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        serverQuote = null;
        return trpcOk({ cleared: true });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: TodayPage } = await import("@/app/(portal)/page");
    render(<TodayPage />);
    await screen.findByText("Initial Highlight quote on Today.");

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Clear Quote of the Day" }),
      );
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent ?? "").toContain("Clear failed on Highlight");

    serverQuote = noteQuote;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await screen.findByText("Replacement Note Quote");
    expect(screen.queryByRole("alert") === null).toBe(true);

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Clear Quote of the Day" }),
      );
    });
    await screen.findByText("Quote of the Day cleared.");

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(screen.getByText("Quote of the Day cleared.")).toBeTruthy();

    serverQuote = {
      ...highlightQuote,
      pinnedAt: "2026-12-13T12:00:00.000Z",
    };
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await screen.findByText("Initial Highlight quote on Today.");
    expect(screen.queryByText("Quote of the Day cleared.") === null).toBe(true);
  });

  test("Today preserves a newer pin returned by Refresh in both response orders during in-flight Clear [criterion:QOTD-2] [criterion:QOTD-3] [control:daily-quote-today-clear-newer-pin]", async () => {
    const noteId = "b0200000-0000-4000-8000-000000000062";
    const highlightQuote: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Cleared Highlight on Today.",
      note: null,
      documentId: DOC_1_ID,
      sourceTitle: "Seeing Like a State",
      author: "James C. Scott",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };
    const newerNoteQuote: TodayQuote = {
      kind: "note",
      subject: { kind: "note", noteId },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:05:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      title: "Newer Note During Clear",
      bodyMarkdown: "Pinned via REST while Clear was in flight.",
    };

    const runOrder = async (order: "clear-first" | "refresh-first") => {
      let summaryCall = 0;
      const clearDeferred = createDeferred<Response>();
      const refreshDeferred = createDeferred<Response>();

      installFetchMock((url) => {
        if (url.includes("/trpc/billing.status")) {
          return trpcOk({
            plan: "pro",
            entitlement: "active",
            trialEndsAt: null,
            trialDaysRemaining: 0,
            hasActiveSubscription: true,
            canUpgrade: false,
            canManageBilling: true,
            pricing: { monthlyUsd: 10, annualUsd: 96 },
          });
        }
        if (url.includes("/trpc/metrics.weeklyLoop")) {
          return trpcOk({
            windowDays: 7,
            windowStart: "2026-12-06T00:00:00.000Z",
            windowEnd: "2026-12-13T00:00:00.000Z",
            activeReviewDays: 1,
            documentsCaptured: 1,
            highlightsCreated: 1,
            reviewsCompleted: 1,
            onboarding: {
              dismissed: true,
              dismissedAt: "2026-12-06T00:00:00.000Z",
              steps: [],
            },
          });
        }
        if (url.includes("/trpc/today.summary")) {
          summaryCall += 1;
          if (summaryCall === 1) {
            return trpcOk(makeTodaySummary({ quoteOfTheDay: highlightQuote }));
          }
          return refreshDeferred.promise;
        }
        if (url.includes("/trpc/today.clearQuote")) {
          return clearDeferred.promise;
        }
        throw new Error(`Unexpected request: ${url}`);
      });

      const { default: TodayPage } = await import("@/app/(portal)/page");
      render(<TodayPage />);
      await screen.findByText("Cleared Highlight on Today.");

      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Clear Quote of the Day" }),
        );
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      });

      if (order === "clear-first") {
        await act(async () => {
          clearDeferred.resolve(trpcOk({ cleared: true }));
        });
        await act(async () => {
          refreshDeferred.resolve(
            trpcOk(makeTodaySummary({ quoteOfTheDay: newerNoteQuote })),
          );
        });
      } else {
        await act(async () => {
          refreshDeferred.resolve(
            trpcOk(makeTodaySummary({ quoteOfTheDay: newerNoteQuote })),
          );
        });
        await screen.findByText("Newer Note During Clear");
        await act(async () => {
          clearDeferred.resolve(trpcOk({ cleared: true }));
        });
      }

      await screen.findByText("Newer Note During Clear");
      expect(screen.queryByText("Quote of the Day cleared.") === null).toBe(
        true,
      );
      cleanup();
    };

    await runOrder("clear-first");
    await runOrder("refresh-first");
  });

  test("Today drops stale Clear HTTP 500 alert when Refresh loads a different pin in either response order [criterion:QOTD-ERR-2] [control:daily-quote-today-clear-error-newer-pin]", async () => {
    const noteId = "b0200000-0000-4000-8000-000000000063";
    const highlightQuote: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Highlight whose Clear returns HTTP 500.",
      note: null,
      documentId: DOC_1_ID,
      sourceTitle: "Seeing Like a State",
      author: "James C. Scott",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };
    const newerNoteQuote: TodayQuote = {
      kind: "note",
      subject: { kind: "note", noteId },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:05:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      title: "Newer Note Replaces Failed Clear",
      bodyMarkdown: "Pinned via REST while Highlight Clear failed.",
    };

    const runOrder = async (order: "error-first" | "refresh-first") => {
      let summaryCall = 0;
      const clearDeferred = createDeferred<Response>();
      const refreshDeferred = createDeferred<Response>();

      installFetchMock((url) => {
        if (url.includes("/trpc/billing.status")) {
          return trpcOk({
            plan: "pro",
            entitlement: "active",
            trialEndsAt: null,
            trialDaysRemaining: 0,
            hasActiveSubscription: true,
            canUpgrade: false,
            canManageBilling: true,
            pricing: { monthlyUsd: 10, annualUsd: 96 },
          });
        }
        if (url.includes("/trpc/metrics.weeklyLoop")) {
          return trpcOk({
            windowDays: 7,
            windowStart: "2026-12-06T00:00:00.000Z",
            windowEnd: "2026-12-13T00:00:00.000Z",
            activeReviewDays: 1,
            documentsCaptured: 1,
            highlightsCreated: 1,
            reviewsCompleted: 1,
            onboarding: {
              dismissed: true,
              dismissedAt: "2026-12-06T00:00:00.000Z",
              steps: [],
            },
          });
        }
        if (url.includes("/trpc/today.summary")) {
          summaryCall += 1;
          if (summaryCall === 1) {
            return trpcOk(makeTodaySummary({ quoteOfTheDay: highlightQuote }));
          }
          return refreshDeferred.promise;
        }
        if (url.includes("/trpc/today.quote")) {
          return trpcOk({ quote: newerNoteQuote });
        }
        if (url.includes("/trpc/today.clearQuote")) {
          return clearDeferred.promise;
        }
        throw new Error(`Unexpected request: ${url}`);
      });

      const { default: TodayPage } = await import("@/app/(portal)/page");
      render(<TodayPage />);
      await screen.findByText("Highlight whose Clear returns HTTP 500.");

      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Clear Quote of the Day" }),
        );
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      });

      const clearErrorResponse = () =>
        new Response(
          JSON.stringify({
            error: {
              json: {
                message: "Highlight Clear HTTP 500",
                code: -32603,
                data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
              },
            },
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        );

      if (order === "error-first") {
        await act(async () => {
          clearDeferred.resolve(clearErrorResponse());
        });
        await act(async () => {
          refreshDeferred.resolve(
            trpcOk(makeTodaySummary({ quoteOfTheDay: newerNoteQuote })),
          );
        });
      } else {
        await act(async () => {
          refreshDeferred.resolve(
            trpcOk(makeTodaySummary({ quoteOfTheDay: newerNoteQuote })),
          );
        });
        await screen.findByText("Newer Note Replaces Failed Clear");
        await act(async () => {
          clearDeferred.resolve(clearErrorResponse());
        });
      }

      await screen.findByText("Newer Note Replaces Failed Clear");
      expect(screen.queryByRole("alert") === null).toBe(true);
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(screen.queryByRole("alert") === null).toBe(true);
      cleanup();
    };

    await runOrder("error-first");
    await runOrder("refresh-first");
  });

  test("Today does not restore a cleared Note from a held Clear mismatch reload when Refresh observes null in either delivery order [criterion:QOTD-2] [criterion:QOTD-3] [control:daily-quote-today-stale-mismatch-reload]", async () => {
    const noteId = "b0200000-0000-4000-8000-000000000064";
    const highlightQuote: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Highlight replaced before Clear mismatch reload.",
      note: null,
      documentId: DOC_1_ID,
      sourceTitle: "Seeing Like a State",
      author: "James C. Scott",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };
    const clearedNoteQuote: TodayQuote = {
      kind: "note",
      subject: { kind: "note", noteId },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:01:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      title: "Cleared Note From Stale Reload",
      bodyMarkdown: "Already cleared via REST before Refresh.",
    };

    const runOrder = async (order: "reload-first" | "refresh-first") => {
      let summaryCall = 0;
      let reloadStarted = false;
      const reloadDeferred = createDeferred<Response>();
      const refreshDeferred = createDeferred<Response>();

      installFetchMock((url) => {
        if (url.includes("/trpc/billing.status")) {
          return trpcOk({
            plan: "pro",
            entitlement: "active",
            trialEndsAt: null,
            trialDaysRemaining: 0,
            hasActiveSubscription: true,
            canUpgrade: false,
            canManageBilling: true,
            pricing: { monthlyUsd: 10, annualUsd: 96 },
          });
        }
        if (url.includes("/trpc/metrics.weeklyLoop")) {
          return trpcOk({
            windowDays: 7,
            windowStart: "2026-12-06T00:00:00.000Z",
            windowEnd: "2026-12-13T00:00:00.000Z",
            activeReviewDays: 1,
            documentsCaptured: 1,
            highlightsCreated: 1,
            reviewsCompleted: 1,
            onboarding: {
              dismissed: true,
              dismissedAt: "2026-12-06T00:00:00.000Z",
              steps: [],
            },
          });
        }
        if (url.includes("/trpc/today.summary")) {
          summaryCall += 1;
          if (summaryCall === 1) {
            return trpcOk(
              makeTodaySummary({
                quoteOfTheDay: highlightQuote,
                quoteObservedAt: "2026-12-13T10:00:00.100000Z",
              }),
            );
          }
          return refreshDeferred.promise;
        }
        if (url.includes("/trpc/today.clearQuote")) {
          return trpcOk({
            cleared: false,
            observedAt: "2026-12-13T10:01:00.200000Z",
          });
        }
        if (url.includes("/trpc/today.quote")) {
          reloadStarted = true;
          return reloadDeferred.promise;
        }
        throw new Error(`Unexpected request: ${url}`);
      });

      const { default: TodayPage } = await import("@/app/(portal)/page");
      render(<TodayPage />);
      await screen.findByText(
        "Highlight replaced before Clear mismatch reload.",
      );

      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Clear Quote of the Day" }),
        );
      });
      await waitFor(() => {
        expect(reloadStarted).toBe(true);
      });

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      });
      await waitFor(() => {
        expect(summaryCall).toBe(2);
      });

      const reloadResponse = trpcOk({
        quote: clearedNoteQuote,
        observedAt: "2026-12-13T10:01:00.300000Z",
      });
      const refreshResponse = trpcOk(
        makeTodaySummary({
          quoteOfTheDay: null,
          quoteObservedAt: "2026-12-13T10:02:00.400000Z",
        }),
      );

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

      await waitFor(() => {
        expect(
          screen.queryByRole("heading", { name: "Quote of the Day" }) === null,
        ).toBe(true);
        expect(
          screen.queryByText("Cleared Note From Stale Reload") === null,
        ).toBe(true);
      });
      cleanup();
    };

    await runOrder("reload-first");
    await runOrder("refresh-first");
  });

  test("Today dismisses stale Quote of the Day toasts when Refresh supersedes a settled Clear while keeping valid Clear toasts on stale Refresh [criterion:QOTD-2] [control:daily-quote-today-stale-toast]", async () => {
    const { Toaster, toast } = await import("@almetia/ui");
    const { default: TodayPage } = await import("@/app/(portal)/page");
    const noteId = "b0200000-0000-4000-8000-000000000065";
    const highlightQuote: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Highlight for Today stale toast race.",
      note: null,
      documentId: DOC_1_ID,
      sourceTitle: "Seeing Like a State",
      author: "James C. Scott",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };
    const newerNoteQuote: TodayQuote = {
      kind: "note",
      subject: { kind: "note", noteId },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:01:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      title: "Newer Note Superseding Clear Toast",
      bodyMarkdown: "Pinned via REST before Refresh settled.",
    };

    const runCase = async (
      scenario:
        | "clear-then-newer-note"
        | "mismatch-reload-then-null"
        | "error-then-newer-note"
        | "clear-then-stale-highlight",
    ) => {
      toast.dismiss();
      let summaryCall = 0;
      let reloadStarted = false;
      const clearDeferred = createDeferred<Response>();
      const reloadDeferred = createDeferred<Response>();
      const refreshDeferred = createDeferred<Response>();

      installFetchMock((url) => {
        if (url.includes("/trpc/billing.status")) {
          return trpcOk({
            plan: "pro",
            entitlement: "active",
            trialEndsAt: null,
            trialDaysRemaining: 0,
            hasActiveSubscription: true,
            canUpgrade: false,
            canManageBilling: true,
            pricing: { monthlyUsd: 10, annualUsd: 96 },
          });
        }
        if (url.includes("/trpc/metrics.weeklyLoop")) {
          return trpcOk({
            windowDays: 7,
            windowStart: "2026-12-06T00:00:00.000Z",
            windowEnd: "2026-12-13T00:00:00.000Z",
            activeReviewDays: 1,
            documentsCaptured: 1,
            highlightsCreated: 1,
            reviewsCompleted: 1,
            onboarding: {
              dismissed: true,
              dismissedAt: "2026-12-06T00:00:00.000Z",
              steps: [],
            },
          });
        }
        if (url.includes("/trpc/today.summary")) {
          summaryCall += 1;
          if (summaryCall === 1) {
            return trpcOk(
              makeTodaySummary({
                quoteOfTheDay: highlightQuote,
                quoteObservedAt: "2026-12-13T10:00:00.100000Z",
              }),
            );
          }
          return refreshDeferred.promise;
        }
        if (url.includes("/trpc/today.clearQuote")) {
          if (scenario === "mismatch-reload-then-null") {
            return trpcOk({
              cleared: false,
              observedAt: "2026-12-13T10:01:00.200000Z",
            });
          }
          return clearDeferred.promise;
        }
        if (url.includes("/trpc/today.quote")) {
          reloadStarted = true;
          return reloadDeferred.promise;
        }
        throw new Error(`Unexpected request: ${url}`);
      });

      render(
        <>
          <TodayPage />
          <Toaster />
        </>,
      );
      await screen.findByText("Highlight for Today stale toast race.");

      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Clear Quote of the Day" }),
        );
      });
      if (scenario === "mismatch-reload-then-null") {
        await waitFor(() => {
          expect(reloadStarted).toBe(true);
        });
      }

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      });
      await waitFor(() => {
        expect(summaryCall).toBe(2);
      });

      const readVisibleToastTitles = () =>
        Array.from(document.querySelectorAll('[data-slot="toast-title"]')).map(
          (node) => node.textContent ?? "",
        );
      const readTodayStatusTexts = () =>
        Array.from(document.querySelectorAll('p[role="status"]')).map(
          (node) => node.textContent ?? "",
        );

      if (scenario === "clear-then-newer-note") {
        await act(async () => {
          clearDeferred.resolve(
            trpcOk({
              cleared: true,
              observedAt: "2026-12-13T10:00:10.000000Z",
            }),
          );
        });
        await waitFor(() => {
          expect(readVisibleToastTitles()).toContain(
            "Quote of the Day cleared.",
          );
        });
        await act(async () => {
          refreshDeferred.resolve(
            trpcOk(
              makeTodaySummary({
                quoteOfTheDay: newerNoteQuote,
                quoteObservedAt: "2026-12-13T10:01:00.400000Z",
              }),
            ),
          );
        });
        await screen.findByText("Newer Note Superseding Clear Toast");
        await waitFor(() => {
          expect(readVisibleToastTitles()).not.toContain(
            "Quote of the Day cleared.",
          );
          expect(readTodayStatusTexts()).not.toContain(
            "Quote of the Day cleared.",
          );
        });
      } else if (scenario === "mismatch-reload-then-null") {
        await act(async () => {
          reloadDeferred.resolve(
            trpcOk({
              quote: newerNoteQuote,
              observedAt: "2026-12-13T10:01:00.300000Z",
            }),
          );
        });
        await waitFor(() => {
          expect(readVisibleToastTitles()).toContain(
            "Quote of the Day changed. Showing the latest pin.",
          );
        });
        await act(async () => {
          refreshDeferred.resolve(
            trpcOk(
              makeTodaySummary({
                quoteOfTheDay: null,
                quoteObservedAt: "2026-12-13T10:02:00.400000Z",
              }),
            ),
          );
        });
        await screen.findByRole("heading", { name: "Due for Review" });
        await waitFor(() => {
          expect(
            screen.queryByRole("heading", { name: "Quote of the Day" }) ===
              null,
          ).toBe(true);
          expect(readVisibleToastTitles()).not.toContain(
            "Quote of the Day changed. Showing the latest pin.",
          );
          expect(readTodayStatusTexts()).not.toContain(
            "Quote of the Day changed. Showing the latest pin.",
          );
        });
      } else if (scenario === "error-then-newer-note") {
        await act(async () => {
          clearDeferred.resolve(
            new Response(
              JSON.stringify({
                error: {
                  json: {
                    message: "Stale Clear Toast HTTP 500",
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
          expect(readVisibleToastTitles()).toContain(
            "Stale Clear Toast HTTP 500",
          );
        });
        await act(async () => {
          refreshDeferred.resolve(
            trpcOk(
              makeTodaySummary({
                quoteOfTheDay: newerNoteQuote,
                quoteObservedAt: "2026-12-13T10:01:00.400000Z",
              }),
            ),
          );
        });
        await screen.findByText("Newer Note Superseding Clear Toast");
        await waitFor(() => {
          expect(readVisibleToastTitles()).not.toContain(
            "Stale Clear Toast HTTP 500",
          );
          expect(
            document.querySelector(
              '[aria-labelledby="today-quote-heading"] [role="alert"]',
            ) === null,
          ).toBe(true);
        });
      } else {
        await act(async () => {
          clearDeferred.resolve(
            trpcOk({
              cleared: true,
              observedAt: "2026-12-13T10:00:10.000000Z",
            }),
          );
        });
        await waitFor(() => {
          expect(readVisibleToastTitles()).toContain(
            "Quote of the Day cleared.",
          );
        });
        await act(async () => {
          refreshDeferred.resolve(
            trpcOk(
              makeTodaySummary({
                quoteOfTheDay: highlightQuote,
                quoteObservedAt: "2026-12-13T10:00:05.000000Z",
              }),
            ),
          );
        });
        await screen.findByRole("heading", { name: "Due for Review" });
        expect(
          screen.queryByRole("heading", { name: "Quote of the Day" }) === null,
        ).toBe(true);
        expect(readVisibleToastTitles()).toContain("Quote of the Day cleared.");
        expect(readTodayStatusTexts()).toContain("Quote of the Day cleared.");
      }

      cleanup();
      await act(async () => {
        toast.dismiss();
      });
    };

    try {
      await runCase("clear-then-newer-note");
      await runCase("mismatch-reload-then-null");
      await runCase("error-then-newer-note");
      await runCase("clear-then-stale-highlight");
    } finally {
      await act(async () => {
        toast.dismiss();
      });
    }
  });

  test("Today clears a replaced Note when a held Clear mismatch reload returns a newer null observedAt after Refresh [criterion:QOTD-2] [criterion:QOTD-3] [control:daily-quote-today-mismatch-newer-null]", async () => {
    const noteId = "b0200000-0000-4000-8000-000000000066";
    const highlightQuote: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Highlight before MCP Note pin and held Clear mismatch.",
      note: null,
      documentId: DOC_1_ID,
      sourceTitle: "Seeing Like a State",
      author: "James C. Scott",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };
    const newerNoteQuote: TodayQuote = {
      kind: "note",
      subject: { kind: "note", noteId },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:01:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      title: "MCP Note Cleared Before Mismatch Reload",
      bodyMarkdown: "Loaded by Refresh before REST cleared it.",
    };

    let summaryCall = 0;
    const clearDeferred = createDeferred<Response>();

    installFetchMock((url) => {
      if (url.includes("/trpc/billing.status")) {
        return trpcOk({
          plan: "pro",
          entitlement: "active",
          trialEndsAt: null,
          trialDaysRemaining: 0,
          hasActiveSubscription: true,
          canUpgrade: false,
          canManageBilling: true,
          pricing: { monthlyUsd: 10, annualUsd: 96 },
        });
      }
      if (url.includes("/trpc/metrics.weeklyLoop")) {
        return trpcOk({
          windowDays: 7,
          windowStart: "2026-12-06T00:00:00.000Z",
          windowEnd: "2026-12-13T00:00:00.000Z",
          activeReviewDays: 1,
          documentsCaptured: 1,
          highlightsCreated: 1,
          reviewsCompleted: 1,
          onboarding: {
            dismissed: true,
            dismissedAt: "2026-12-06T00:00:00.000Z",
            steps: [],
          },
        });
      }
      if (url.includes("/trpc/today.summary")) {
        summaryCall += 1;
        if (summaryCall === 1) {
          return trpcOk(
            makeTodaySummary({
              quoteOfTheDay: highlightQuote,
              quoteObservedAt: "2026-12-13T10:00:00.100000Z",
            }),
          );
        }
        return trpcOk(
          makeTodaySummary({
            quoteOfTheDay: newerNoteQuote,
            quoteObservedAt: "2026-12-13T10:01:00.200000Z",
          }),
        );
      }
      if (url.includes("/trpc/today.clearQuote")) {
        return clearDeferred.promise;
      }
      if (url.includes("/trpc/today.quote")) {
        return trpcOk({
          quote: null,
          observedAt: "2026-12-13T10:02:00.300000Z",
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: TodayPage } = await import("@/app/(portal)/page");
    render(<TodayPage />);
    await screen.findByText(
      "Highlight before MCP Note pin and held Clear mismatch.",
    );

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Clear Quote of the Day" }),
      );
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    });
    await screen.findByText("MCP Note Cleared Before Mismatch Reload");

    await act(async () => {
      clearDeferred.resolve(
        trpcOk({
          cleared: false,
          observedAt: "2026-12-13T10:01:00.150000Z",
        }),
      );
    });

    await waitFor(() => {
      expect(
        screen.queryByRole("heading", { name: "Quote of the Day" }) === null,
      ).toBe(true);
      expect(
        screen.queryByText("MCP Note Cleared Before Mismatch Reload") === null,
      ).toBe(true);
    });
  });

  test("Today honors a newer focus quote result over Refresh in both delivery orders while dropping older focus results [criterion:QOTD-2] [control:daily-quote-today-focus-refresh-order]", async () => {
    const highlightQuote: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Highlight for Today focus versus Refresh race.",
      note: null,
      documentId: DOC_1_ID,
      sourceTitle: "Seeing Like a State",
      author: "James C. Scott",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };

    const runScenario = async (
      scenario: "refresh-first" | "focus-first" | "stale-focus",
    ) => {
      let summaryCall = 0;
      let focusStarted = false;
      const focusDeferred = createDeferred<Response>();
      const refreshDeferred = createDeferred<Response>();

      installFetchMock((url) => {
        if (url.includes("/trpc/billing.status")) {
          return trpcOk({
            plan: "pro",
            entitlement: "active",
            trialEndsAt: null,
            trialDaysRemaining: 0,
            hasActiveSubscription: true,
            canUpgrade: false,
            canManageBilling: true,
            pricing: { monthlyUsd: 10, annualUsd: 96 },
          });
        }
        if (url.includes("/trpc/metrics.weeklyLoop")) {
          return trpcOk({
            windowDays: 7,
            windowStart: "2026-12-06T00:00:00.000Z",
            windowEnd: "2026-12-13T00:00:00.000Z",
            activeReviewDays: 1,
            documentsCaptured: 1,
            highlightsCreated: 1,
            reviewsCompleted: 1,
            onboarding: {
              dismissed: true,
              dismissedAt: "2026-12-06T00:00:00.000Z",
              steps: [],
            },
          });
        }
        if (url.includes("/trpc/today.summary")) {
          summaryCall += 1;
          if (summaryCall === 1) {
            return trpcOk(
              makeTodaySummary({
                quoteOfTheDay: highlightQuote,
                quoteObservedAt: "2026-12-13T10:00:00.100000Z",
              }),
            );
          }
          return refreshDeferred.promise;
        }
        if (url.includes("/trpc/today.quote")) {
          focusStarted = true;
          return focusDeferred.promise;
        }
        throw new Error(`Unexpected request: ${url}`);
      });

      const { default: TodayPage } = await import("@/app/(portal)/page");
      render(<TodayPage />);
      await screen.findByText("Highlight for Today focus versus Refresh race.");

      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(() => {
        expect(focusStarted).toBe(true);
      });

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      });
      await waitFor(() => {
        expect(summaryCall).toBe(2);
      });

      if (scenario === "refresh-first") {
        await act(async () => {
          refreshDeferred.resolve(
            trpcOk(
              makeTodaySummary({
                quoteOfTheDay: highlightQuote,
                quoteObservedAt: "2026-12-13T10:00:01.000000Z",
              }),
            ),
          );
        });
        await screen.findByText(
          "Highlight for Today focus versus Refresh race.",
        );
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
            screen.queryByRole("heading", { name: "Quote of the Day" }) ===
              null,
          ).toBe(true);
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
            trpcOk(
              makeTodaySummary({
                quoteOfTheDay: highlightQuote,
                quoteObservedAt: "2026-12-13T10:00:01.000000Z",
              }),
            ),
          );
        });
        await screen.findByRole("heading", { name: "Due for Review" });
        expect(
          screen.queryByRole("heading", { name: "Quote of the Day" }) === null,
        ).toBe(true);
      } else {
        await act(async () => {
          refreshDeferred.resolve(
            trpcOk(
              makeTodaySummary({
                quoteOfTheDay: null,
                quoteObservedAt: "2026-12-13T10:00:02.000000Z",
              }),
            ),
          );
        });
        await screen.findByRole("heading", { name: "Due for Review" });
        await act(async () => {
          focusDeferred.resolve(
            trpcOk({
              quote: highlightQuote,
              observedAt: "2026-12-13T10:00:00.500000Z",
            }),
          );
        });
        expect(
          screen.queryByRole("heading", { name: "Quote of the Day" }) === null,
        ).toBe(true);
      }

      cleanup();
    };

    await runScenario("refresh-first");
    await runScenario("focus-first");
    await runScenario("stale-focus");
  });

  test("Today buffers a newer focus quote result arriving during in-flight Clear and shows the replacement pin instead of clearing it [criterion:QOTD-2] [criterion:QOTD-3] [control:daily-quote-today-focus-during-clear]", async () => {
    const noteId = "b0200000-0000-4000-8000-000000000067";
    const highlightQuote: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Highlight before focus recheck plus Clear race.",
      note: null,
      documentId: DOC_1_ID,
      sourceTitle: "Seeing Like a State",
      author: "James C. Scott",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };
    const replacementNoteQuote: TodayQuote = {
      kind: "note",
      subject: { kind: "note", noteId },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:02.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      title: "Note Buffered During Clear",
      bodyMarkdown: "Pinned right after Clear committed.",
    };

    const runCase = async (scenario: "newer-note" | "stale-highlight") => {
      let focusStarted = false;
      let clearStarted = false;
      const focusDeferred = createDeferred<Response>();
      const clearDeferred = createDeferred<Response>();

      installFetchMock((url) => {
        if (url.includes("/trpc/billing.status")) {
          return trpcOk({
            plan: "pro",
            entitlement: "active",
            trialEndsAt: null,
            trialDaysRemaining: 0,
            hasActiveSubscription: true,
            canUpgrade: false,
            canManageBilling: true,
            pricing: { monthlyUsd: 10, annualUsd: 96 },
          });
        }
        if (url.includes("/trpc/metrics.weeklyLoop")) {
          return trpcOk({
            windowDays: 7,
            windowStart: "2026-12-06T00:00:00.000Z",
            windowEnd: "2026-12-13T00:00:00.000Z",
            activeReviewDays: 1,
            documentsCaptured: 1,
            highlightsCreated: 1,
            reviewsCompleted: 1,
            onboarding: {
              dismissed: true,
              dismissedAt: "2026-12-06T00:00:00.000Z",
              steps: [],
            },
          });
        }
        if (url.includes("/trpc/today.summary")) {
          return trpcOk(
            makeTodaySummary({
              quoteOfTheDay: highlightQuote,
              quoteObservedAt: "2026-12-13T10:00:00.100000Z",
            }),
          );
        }
        if (url.includes("/trpc/today.quote")) {
          focusStarted = true;
          return focusDeferred.promise;
        }
        if (url.includes("/trpc/today.clearQuote")) {
          clearStarted = true;
          return clearDeferred.promise;
        }
        throw new Error(`Unexpected request: ${url}`);
      });

      const { default: TodayPage } = await import("@/app/(portal)/page");
      render(<TodayPage />);
      await screen.findByText(
        "Highlight before focus recheck plus Clear race.",
      );

      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(() => {
        expect(focusStarted).toBe(true);
      });

      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Clear Quote of the Day" }),
        );
      });
      await waitFor(() => {
        expect(clearStarted).toBe(true);
      });

      await act(async () => {
        focusDeferred.resolve(
          trpcOk(
            scenario === "newer-note"
              ? {
                  quote: replacementNoteQuote,
                  observedAt: "2026-12-13T10:00:03.000000Z",
                }
              : {
                  quote: highlightQuote,
                  observedAt: "2026-12-13T10:00:00.500000Z",
                },
          ),
        );
      });

      await act(async () => {
        clearDeferred.resolve(
          trpcOk({
            cleared: true,
            observedAt: "2026-12-13T10:00:01.000000Z",
          }),
        );
      });

      if (scenario === "newer-note") {
        await screen.findByText("Note Buffered During Clear");
        expect(screen.queryByText("Quote of the Day cleared.") === null).toBe(
          true,
        );
      } else {
        await waitFor(() => {
          expect(
            screen.queryByRole("heading", { name: "Quote of the Day" }) ===
              null,
          ).toBe(true);
        });
      }

      cleanup();
    };

    await runCase("newer-note");
    await runCase("stale-highlight");
  });

  test("Today accepts a newer focus quote after Clear plus null Refresh or Clear HTTP 500 while dropping stale focus quotes after Clear [criterion:QOTD-2] [criterion:QOTD-ERR-2] [control:daily-quote-today-focus-after-clear]", async () => {
    const { Toaster, toast } = await import("@almetia/ui");
    const { default: TodayPage } = await import("@/app/(portal)/page");
    const noteId = "b0200000-0000-4000-8000-000000000068";
    const highlightQuote: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Highlight before focus after Clear race.",
      note: null,
      documentId: DOC_1_ID,
      sourceTitle: "Seeing Like a State",
      author: "James C. Scott",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };
    const replacementNoteQuote: TodayQuote = {
      kind: "note",
      subject: { kind: "note", noteId },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:02:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      title: "Note Arriving After Clear Epoch",
      bodyMarkdown: "Pinned after Clear and empty Refresh.",
    };
    const getVisibleToastTitles = () =>
      Array.from(document.querySelectorAll('[data-slot="toast-title"]')).map(
        (node) => node.textContent ?? "",
      );

    const runScenario = async (
      scenario:
        | "clear-then-refresh-then-focus"
        | "refresh-then-clear-then-focus"
        | "clear-error-then-focus"
        | "clear-then-stale-focus",
    ) => {
      toast.dismiss();
      let summaryCall = 0;
      let focusStarted = false;
      let clearStarted = false;
      const focusDeferred = createDeferred<Response>();
      const clearDeferred = createDeferred<Response>();
      const refreshDeferred = createDeferred<Response>();

      installFetchMock((url) => {
        if (url.includes("/trpc/billing.status")) {
          return trpcOk({
            plan: "pro",
            entitlement: "active",
            trialEndsAt: null,
            trialDaysRemaining: 0,
            hasActiveSubscription: true,
            canUpgrade: false,
            canManageBilling: true,
            pricing: { monthlyUsd: 10, annualUsd: 96 },
          });
        }
        if (url.includes("/trpc/metrics.weeklyLoop")) {
          return trpcOk({
            windowDays: 7,
            windowStart: "2026-12-06T00:00:00.000Z",
            windowEnd: "2026-12-13T00:00:00.000Z",
            activeReviewDays: 1,
            documentsCaptured: 1,
            highlightsCreated: 1,
            reviewsCompleted: 1,
            onboarding: {
              dismissed: true,
              dismissedAt: "2026-12-06T00:00:00.000Z",
              steps: [],
            },
          });
        }
        if (url.includes("/trpc/today.summary")) {
          summaryCall += 1;
          if (summaryCall === 1) {
            return trpcOk(
              makeTodaySummary({
                quoteOfTheDay: highlightQuote,
                quoteObservedAt: "2026-12-13T10:00:00.100000Z",
              }),
            );
          }
          return refreshDeferred.promise;
        }
        if (url.includes("/trpc/today.quote")) {
          focusStarted = true;
          return focusDeferred.promise;
        }
        if (url.includes("/trpc/today.clearQuote")) {
          clearStarted = true;
          return clearDeferred.promise;
        }
        throw new Error(`Unexpected request: ${url}`);
      });

      render(
        <>
          <TodayPage />
          <Toaster />
        </>,
      );
      await screen.findByText("Highlight before focus after Clear race.");

      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(() => {
        expect(focusStarted).toBe(true);
      });

      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Clear Quote of the Day" }),
        );
      });
      await waitFor(() => {
        expect(clearStarted).toBe(true);
      });

      if (
        scenario === "clear-then-refresh-then-focus" ||
        scenario === "refresh-then-clear-then-focus"
      ) {
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
        });
        await waitFor(() => {
          expect(summaryCall).toBe(2);
        });

        if (scenario === "clear-then-refresh-then-focus") {
          await act(async () => {
            clearDeferred.resolve(
              trpcOk({
                cleared: true,
                observedAt: "2026-12-13T10:00:01.000000Z",
              }),
            );
          });
          await act(async () => {
            refreshDeferred.resolve(
              trpcOk(
                makeTodaySummary({
                  quoteOfTheDay: null,
                  quoteObservedAt: "2026-12-13T10:00:02.000000Z",
                }),
              ),
            );
          });
        } else {
          await act(async () => {
            refreshDeferred.resolve(
              trpcOk(
                makeTodaySummary({
                  quoteOfTheDay: null,
                  quoteObservedAt: "2026-12-13T10:00:02.000000Z",
                }),
              ),
            );
          });
          await act(async () => {
            clearDeferred.resolve(
              trpcOk({
                cleared: true,
                observedAt: "2026-12-13T10:00:01.000000Z",
              }),
            );
          });
        }

        await screen.findByRole("heading", { name: "Due for Review" });
        await act(async () => {
          focusDeferred.resolve(
            trpcOk({
              quote: replacementNoteQuote,
              observedAt: "2026-12-13T10:00:03.000000Z",
            }),
          );
        });

        await screen.findByText("Note Arriving After Clear Epoch");
        expect(
          getVisibleToastTitles().includes("Quote of the Day cleared."),
        ).toBe(false);
      } else if (scenario === "clear-error-then-focus") {
        await act(async () => {
          clearDeferred.resolve(
            new Response(
              JSON.stringify({
                error: {
                  json: {
                    message: "Clear failed before focus reply.",
                    code: -32603,
                    data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                  },
                },
              }),
              {
                status: 500,
                headers: { "content-type": "application/json" },
              },
            ),
          );
        });
        await waitFor(() => {
          expect(
            document.querySelector(
              '[aria-labelledby="today-quote-heading"] [role="alert"]',
            )?.textContent,
          ).toContain("Clear failed before focus reply.");
        });

        await act(async () => {
          focusDeferred.resolve(
            trpcOk({
              quote: replacementNoteQuote,
              observedAt: "2026-12-13T10:00:03.000000Z",
            }),
          );
        });

        await screen.findByText("Note Arriving After Clear Epoch");
        await waitFor(() => {
          expect(
            document.querySelector(
              '[aria-labelledby="today-quote-heading"] [role="alert"]',
            ) === null,
          ).toBe(true);
          expect(
            getVisibleToastTitles().includes(
              "Clear failed before focus reply.",
            ),
          ).toBe(false);
        });
      } else {
        await act(async () => {
          clearDeferred.resolve(
            trpcOk({
              cleared: true,
              observedAt: "2026-12-13T10:00:01.000000Z",
            }),
          );
        });
        await waitFor(() => {
          expect(
            screen.queryByRole("heading", { name: "Quote of the Day" }) ===
              null,
          ).toBe(true);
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
          screen.queryByRole("heading", { name: "Quote of the Day" }) === null,
        ).toBe(true);
      }

      toast.dismiss();
      cleanup();
    };

    await runScenario("clear-then-refresh-then-focus");
    await runScenario("refresh-then-clear-then-focus");
    await runScenario("clear-error-then-focus");
    await runScenario("clear-then-stale-focus");
  });

  test("Today suppresses stale Clear error alerts and toasts when a buffered focus quote replaces the pin during Refresh while keeping valid Clear errors [criterion:QOTD-ERR-2] [control:daily-quote-today-buffered-clear-error]", async () => {
    const { Toaster, toast } = await import("@almetia/ui");
    const { default: TodayPage } = await import("@/app/(portal)/page");
    const noteId = "b0200000-0000-4000-8000-000000000069";
    const highlightQuote: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Highlight before buffered Clear error race.",
      note: null,
      documentId: DOC_1_ID,
      sourceTitle: "Seeing Like a State",
      author: "James C. Scott",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };
    const replacementNoteQuote: TodayQuote = {
      kind: "note",
      subject: { kind: "note", noteId },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:02:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      title: "Buffered Note Replaces Failed Clear",
      bodyMarkdown: "Pinned before Clear HTTP 500 settled.",
    };
    const errorMessage = "Clear failed while buffered Note arrived.";
    const getVisibleToastTitles = () =>
      Array.from(document.querySelectorAll('[data-slot="toast-title"]')).map(
        (node) => node.textContent ?? "",
      );

    const runScenario = async (
      scenario:
        | "buffered-note-stale-highlight-refresh"
        | "buffered-note-stale-null-refresh"
        | "buffered-null-stale-highlight-refresh"
        | "buffered-same-highlight-keeps-error"
        | "prior-error-dismissed-on-stale-refresh",
    ) => {
      toast.dismiss();
      let summaryCall = 0;
      let focusStarted = false;
      let clearStarted = false;
      const focusDeferred = createDeferred<Response>();
      const clearDeferred = createDeferred<Response>();
      const refreshDeferred = createDeferred<Response>();

      installFetchMock((url) => {
        if (url.includes("/trpc/billing.status")) {
          return trpcOk({
            plan: "pro",
            entitlement: "active",
            trialEndsAt: null,
            trialDaysRemaining: 0,
            hasActiveSubscription: true,
            canUpgrade: false,
            canManageBilling: true,
            pricing: { monthlyUsd: 10, annualUsd: 96 },
          });
        }
        if (url.includes("/trpc/metrics.weeklyLoop")) {
          return trpcOk({
            windowDays: 7,
            windowStart: "2026-12-06T00:00:00.000Z",
            windowEnd: "2026-12-13T00:00:00.000Z",
            activeReviewDays: 1,
            documentsCaptured: 1,
            highlightsCreated: 1,
            reviewsCompleted: 1,
            onboarding: {
              dismissed: true,
              dismissedAt: "2026-12-06T00:00:00.000Z",
              steps: [],
            },
          });
        }
        if (url.includes("/trpc/today.summary")) {
          summaryCall += 1;
          if (summaryCall === 1) {
            return trpcOk(
              makeTodaySummary({
                quoteOfTheDay: highlightQuote,
                quoteObservedAt: "2026-12-13T10:00:00.100000Z",
              }),
            );
          }
          return refreshDeferred.promise;
        }
        if (url.includes("/trpc/today.quote")) {
          focusStarted = true;
          return focusDeferred.promise;
        }
        if (url.includes("/trpc/today.clearQuote")) {
          clearStarted = true;
          return clearDeferred.promise;
        }
        throw new Error(`Unexpected request: ${url}`);
      });

      render(
        <>
          <TodayPage />
          <Toaster />
        </>,
      );
      await screen.findByText("Highlight before buffered Clear error race.");

      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(() => {
        expect(focusStarted).toBe(true);
      });

      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Clear Quote of the Day" }),
        );
      });
      await waitFor(() => {
        expect(clearStarted).toBe(true);
      });

      const makeClearErrorResponse = () =>
        new Response(
          JSON.stringify({
            error: {
              json: {
                message: errorMessage,
                code: -32603,
                data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
              },
            },
          }),
          {
            status: 500,
            headers: { "content-type": "application/json" },
          },
        );

      if (scenario === "prior-error-dismissed-on-stale-refresh") {
        await act(async () => {
          clearDeferred.resolve(makeClearErrorResponse());
        });
        await waitFor(() => {
          expect(getVisibleToastTitles().includes(errorMessage)).toBe(true);
        });
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
        });
        await waitFor(() => {
          expect(summaryCall).toBe(2);
        });
        await act(async () => {
          focusDeferred.resolve(
            trpcOk({
              quote: highlightQuote,
              observedAt: "2026-12-13T10:00:03.000000Z",
            }),
          );
        });
        await act(async () => {
          refreshDeferred.resolve(
            trpcOk(
              makeTodaySummary({
                quoteOfTheDay: highlightQuote,
                quoteObservedAt: "2026-12-13T10:00:02.000000Z",
              }),
            ),
          );
        });
        await screen.findByText("Highlight before buffered Clear error race.");
        await waitFor(() => {
          expect(
            document.querySelector(
              '[aria-labelledby="today-quote-heading"] [role="alert"]',
            ) === null,
          ).toBe(true);
          expect(getVisibleToastTitles().includes(errorMessage)).toBe(false);
        });
      } else {
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
        });
        await waitFor(() => {
          expect(summaryCall).toBe(2);
        });

        await act(async () => {
          focusDeferred.resolve(
            trpcOk({
              quote:
                scenario === "buffered-null-stale-highlight-refresh"
                  ? null
                  : scenario === "buffered-same-highlight-keeps-error"
                    ? highlightQuote
                    : replacementNoteQuote,
              observedAt: "2026-12-13T10:00:03.000000Z",
            }),
          );
        });

        await act(async () => {
          clearDeferred.resolve(makeClearErrorResponse());
        });

        await act(async () => {
          refreshDeferred.resolve(
            trpcOk(
              makeTodaySummary({
                quoteOfTheDay:
                  scenario === "buffered-note-stale-null-refresh"
                    ? null
                    : highlightQuote,
                quoteObservedAt: "2026-12-13T10:00:02.000000Z",
              }),
            ),
          );
        });

        if (scenario === "buffered-same-highlight-keeps-error") {
          await screen.findByText(
            "Highlight before buffered Clear error race.",
          );
          await waitFor(() => {
            expect(
              document.querySelector(
                '[aria-labelledby="today-quote-heading"] [role="alert"]',
              )?.textContent,
            ).toContain(errorMessage);
            expect(getVisibleToastTitles().includes(errorMessage)).toBe(true);
          });
        } else if (scenario === "buffered-null-stale-highlight-refresh") {
          await screen.findByRole("heading", { name: "Due for Review" });
          expect(
            screen.queryByRole("heading", { name: "Quote of the Day" }) ===
              null,
          ).toBe(true);
          expect(getVisibleToastTitles().includes(errorMessage)).toBe(false);
        } else {
          await screen.findByText("Buffered Note Replaces Failed Clear");
          expect(
            document.querySelector(
              '[aria-labelledby="today-quote-heading"] [role="alert"]',
            ) === null,
          ).toBe(true);
          expect(getVisibleToastTitles().includes(errorMessage)).toBe(false);
        }
      }

      toast.dismiss();
      cleanup();
    };

    await runScenario("buffered-note-stale-highlight-refresh");
    await runScenario("buffered-note-stale-null-refresh");
    await runScenario("buffered-null-stale-highlight-refresh");
    await runScenario("buffered-same-highlight-keeps-error");
    await runScenario("prior-error-dismissed-on-stale-refresh");
  });

  test("Today keeps Clear focusable while pending and returns focus to Due for Review when a failed Clear overlaps a read that removes the card [criterion:QOTD-A11Y-3] [control:daily-quote-today-clear-error-focus]", async () => {
    const { Toaster, toast } = await import("@almetia/ui");
    const { default: TodayPage } = await import("@/app/(portal)/page");
    const highlightQuote: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Highlight before keyboard Clear error focus race.",
      note: null,
      documentId: DOC_1_ID,
      sourceTitle: "Seeing Like a State",
      author: "James C. Scott",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };

    const runScenario = async (
      scenario:
        | "read-null-then-clear-500"
        | "clear-500-then-read-null"
        | "focus-outside-quote",
    ) => {
      toast.dismiss();
      const user = userEvent.setup();
      let focusStarted = false;
      let clearCalls = 0;
      const focusDeferred = createDeferred<Response>();
      const clearDeferred = createDeferred<Response>();

      installFetchMock((url) => {
        if (url.includes("/trpc/billing.status")) {
          return trpcOk({
            plan: "pro",
            entitlement: "active",
            trialEndsAt: null,
            trialDaysRemaining: 0,
            hasActiveSubscription: true,
            canUpgrade: false,
            canManageBilling: true,
            pricing: { monthlyUsd: 10, annualUsd: 96 },
          });
        }
        if (url.includes("/trpc/metrics.weeklyLoop")) {
          return trpcOk({
            windowDays: 7,
            windowStart: "2026-12-06T00:00:00.000Z",
            windowEnd: "2026-12-13T00:00:00.000Z",
            activeReviewDays: 1,
            documentsCaptured: 1,
            highlightsCreated: 1,
            reviewsCompleted: 1,
            onboarding: {
              dismissed: true,
              dismissedAt: "2026-12-06T00:00:00.000Z",
              steps: [],
            },
          });
        }
        if (url.includes("/trpc/today.summary")) {
          return trpcOk(
            makeTodaySummary({
              quoteOfTheDay: highlightQuote,
              quoteObservedAt: "2026-12-13T10:00:00.100000Z",
            }),
          );
        }
        if (url.includes("/trpc/today.quote")) {
          focusStarted = true;
          return focusDeferred.promise;
        }
        if (url.includes("/trpc/today.clearQuote")) {
          clearCalls += 1;
          return clearDeferred.promise;
        }
        throw new Error(`Unexpected request: ${url}`);
      });

      render(
        <>
          <TodayPage />
          <Toaster />
        </>,
      );
      await screen.findByText(
        "Highlight before keyboard Clear error focus race.",
      );

      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(() => {
        expect(focusStarted).toBe(true);
      });

      if (scenario === "focus-outside-quote") {
        const refreshButton = screen.getByRole("button", { name: "Refresh" });
        refreshButton.focus();
        expect(document.activeElement).toBe(refreshButton);
        await act(async () => {
          focusDeferred.resolve(
            trpcOk({
              quote: null,
              observedAt: "2026-12-13T10:00:02.000000Z",
            }),
          );
        });
        await waitFor(() => {
          expect(
            screen.queryByRole("heading", { name: "Quote of the Day" }) ===
              null,
          ).toBe(true);
        });
        expect(document.activeElement).toBe(refreshButton);
      } else {
        const clearButton = screen.getByRole("button", {
          name: "Clear Quote of the Day",
        });
        clearButton.focus();
        expect(document.activeElement).toBe(clearButton);

        await user.keyboard("{Enter}");
        await waitFor(() => {
          expect(clearCalls).toBe(1);
        });

        const clearingButton = screen.getByRole("button", {
          name: "Clearing... Quote of the Day",
        });
        expect(clearingButton.hasAttribute("disabled")).toBe(false);
        expect(clearingButton.getAttribute("aria-disabled")).toBe("true");
        expect(document.activeElement).toBe(clearingButton);

        await user.keyboard("{Enter}");
        await user.click(clearingButton);
        expect(clearCalls).toBe(1);

        const clearErrorResponse = new Response(
          JSON.stringify({
            error: {
              json: {
                message: "Clear failed after REST clear.",
                code: -32603,
                data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
              },
            },
          }),
          {
            status: 500,
            headers: { "content-type": "application/json" },
          },
        );

        if (scenario === "read-null-then-clear-500") {
          await act(async () => {
            focusDeferred.resolve(
              trpcOk({
                quote: null,
                observedAt: "2026-12-13T10:00:02.000000Z",
              }),
            );
          });
          await act(async () => {
            clearDeferred.resolve(clearErrorResponse);
          });
        } else {
          await act(async () => {
            clearDeferred.resolve(clearErrorResponse);
          });
          await waitFor(() => {
            expect(document.activeElement).toBe(
              screen.getByRole("button", { name: "Clear Quote of the Day" }),
            );
          });
          await act(async () => {
            focusDeferred.resolve(
              trpcOk({
                quote: null,
                observedAt: "2026-12-13T10:00:02.000000Z",
              }),
            );
          });
        }

        await waitFor(() => {
          expect(
            screen.queryByRole("heading", { name: "Quote of the Day" }) ===
              null,
          ).toBe(true);
          expect(document.activeElement?.id).toBe("today-review-heading");
        });
      }

      toast.dismiss();
      cleanup();
    };

    await runScenario("read-null-then-clear-500");
    await runScenario("clear-500-then-read-null");
    await runScenario("focus-outside-quote");
  });

  test("Today restores Quote focus across online refresh only when the reader did not move focus elsewhere [criterion:QOTD-A11Y-3] [control:daily-quote-today-online-refresh-focus]", async () => {
    const { Toaster, toast } = await import("@almetia/ui");
    const { default: TodayPage } = await import("@/app/(portal)/page");
    const highlightQuote: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Highlight for Today online refresh focus preservation.",
      note: null,
      documentId: DOC_1_ID,
      sourceTitle: "Seeing Like a State",
      author: "James C. Scott",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };

    const runScenario = async (
      scenario:
        | "same-pin-then-read-null-then-clear-500"
        | "same-pin-then-clear-500-then-read-null"
        | "empty-online-refresh-keeps-moved-focus"
        | "empty-online-refresh-unmoved-focus-returns-to-review",
    ) => {
      toast.dismiss();
      const user = userEvent.setup();
      let summaryCalls = 0;
      let focusStarted = false;
      let clearCalls = 0;
      const focusDeferred = createDeferred<Response>();
      const clearDeferred = createDeferred<Response>();
      const onlineRefreshDeferred = createDeferred<Response>();

      installFetchMock((url) => {
        if (url.includes("/trpc/billing.status")) {
          return trpcOk({
            plan: "pro",
            entitlement: "active",
            trialEndsAt: null,
            trialDaysRemaining: 0,
            hasActiveSubscription: true,
            canUpgrade: false,
            canManageBilling: true,
            pricing: { monthlyUsd: 10, annualUsd: 96 },
          });
        }
        if (url.includes("/trpc/metrics.weeklyLoop")) {
          return trpcOk({
            windowDays: 7,
            windowStart: "2026-12-06T00:00:00.000Z",
            windowEnd: "2026-12-13T00:00:00.000Z",
            activeReviewDays: 1,
            documentsCaptured: 1,
            highlightsCreated: 1,
            reviewsCompleted: 1,
            onboarding: {
              dismissed: true,
              dismissedAt: "2026-12-06T00:00:00.000Z",
              steps: [],
            },
          });
        }
        if (url.includes("/trpc/today.summary")) {
          summaryCalls += 1;
          if (summaryCalls === 1) {
            return trpcOk(
              makeTodaySummary({
                quoteOfTheDay: highlightQuote,
                quoteObservedAt: "2026-12-13T10:00:00.100000Z",
              }),
            );
          }
          return onlineRefreshDeferred.promise;
        }
        if (url.includes("/trpc/today.quote")) {
          focusStarted = true;
          return focusDeferred.promise;
        }
        if (url.includes("/trpc/today.clearQuote")) {
          clearCalls += 1;
          return clearDeferred.promise;
        }
        throw new Error(`Unexpected request: ${url}`);
      });

      render(
        <>
          <a href="/settings">Open Settings</a>
          <TodayPage />
          <Toaster />
        </>,
      );
      await screen.findByText(
        "Highlight for Today online refresh focus preservation.",
      );

      const clearButton = screen.getByRole("button", {
        name: "Clear Quote of the Day",
      });

      if (
        scenario === "same-pin-then-read-null-then-clear-500" ||
        scenario === "same-pin-then-clear-500-then-read-null"
      ) {
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
        });
        await waitFor(() => {
          expect(focusStarted).toBe(true);
        });

        clearButton.focus();
        await user.keyboard("{Enter}");
        await waitFor(() => {
          expect(clearCalls).toBe(1);
        });

        await act(async () => {
          window.dispatchEvent(new Event("online"));
        });
        await waitFor(() => {
          expect(summaryCalls).toBe(2);
          expect(
            screen.queryByRole("heading", { name: "Quote of the Day" }) ===
              null,
          ).toBe(true);
        });

        await act(async () => {
          onlineRefreshDeferred.resolve(
            trpcOk(
              makeTodaySummary({
                quoteOfTheDay: highlightQuote,
                quoteObservedAt: "2026-12-13T10:00:01.000000Z",
              }),
            ),
          );
        });

        await waitFor(() => {
          expect(document.activeElement).toBe(
            screen.getByRole("button", {
              name: "Clearing... Quote of the Day",
            }),
          );
        });

        const clearErrorResponse = new Response(
          JSON.stringify({
            error: {
              json: {
                message: "Clear failed after online refresh.",
                code: -32603,
                data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
              },
            },
          }),
          {
            status: 500,
            headers: { "content-type": "application/json" },
          },
        );

        if (scenario === "same-pin-then-read-null-then-clear-500") {
          await act(async () => {
            focusDeferred.resolve(
              trpcOk({
                quote: null,
                observedAt: "2026-12-13T10:00:03.000000Z",
              }),
            );
          });
          await act(async () => {
            clearDeferred.resolve(clearErrorResponse);
          });
        } else {
          await act(async () => {
            clearDeferred.resolve(clearErrorResponse);
          });
          await waitFor(() => {
            expect(document.activeElement).toBe(
              screen.getByRole("button", { name: "Clear Quote of the Day" }),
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
        }

        await waitFor(() => {
          expect(
            screen.queryByRole("heading", { name: "Quote of the Day" }) ===
              null,
          ).toBe(true);
          expect(document.activeElement?.id).toBe("today-review-heading");
        });
      } else {
        clearButton.focus();
        expect(document.activeElement).toBe(clearButton);

        await act(async () => {
          window.dispatchEvent(new Event("online"));
        });
        await waitFor(() => {
          expect(summaryCalls).toBe(2);
          expect(
            screen.queryByRole("heading", { name: "Quote of the Day" }) ===
              null,
          ).toBe(true);
        });

        const settingsLink = screen.getByRole("link", {
          name: "Open Settings",
        });
        if (scenario === "empty-online-refresh-keeps-moved-focus") {
          settingsLink.focus();
          expect(document.activeElement).toBe(settingsLink);
        }

        await act(async () => {
          onlineRefreshDeferred.resolve(
            trpcOk(
              makeTodaySummary({
                quoteOfTheDay: null,
                quoteObservedAt: "2026-12-13T10:00:01.000000Z",
              }),
            ),
          );
        });

        await screen.findByRole("heading", { name: "Due for Review" });
        expect(
          screen.queryByRole("heading", { name: "Quote of the Day" }) === null,
        ).toBe(true);
        if (scenario === "empty-online-refresh-keeps-moved-focus") {
          expect(document.activeElement).toBe(settingsLink);
        } else {
          expect(document.activeElement?.id).toBe("today-review-heading");
        }
      }

      toast.dismiss();
      cleanup();
    };

    await runScenario("same-pin-then-read-null-then-clear-500");
    await runScenario("same-pin-then-clear-500-then-read-null");
    await runScenario("empty-online-refresh-keeps-moved-focus");
    await runScenario("empty-online-refresh-unmoved-focus-returns-to-review");
  });

  test("Today online refresh restores exact focus on Open Highlight, second Markdown link, first Markdown link, and falls back when replaced [criterion:QOTD-A11Y-3] [control:daily-quote-today-online-refresh-link-focus]", async () => {
    const { Toaster, toast } = await import("@almetia/ui");
    const { default: TodayPage } = await import("@/app/(portal)/page");
    const noteId = "b0200000-0000-4000-8000-000000000071";
    const highlightWithLinks: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Standalone Highlight with two Markdown links in note.",
      note: "See [First External](https://example.com/first) and [Second External](https://example.com/second).",
      documentId: null,
      sourceTitle: null,
      author: null,
      attributedTo: "Ada Lovelace",
      attributedWork: "Notes",
      provenance: null,
    };
    const replacementNoteQuote: TodayQuote = {
      kind: "note",
      subject: { kind: "note", noteId },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:02:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      title: "Replacement Note Without Markdown Links",
      bodyMarkdown: "Plain body without links.",
    };

    const runScenario = async (
      scenario:
        | "open-highlight-link"
        | "second-markdown-link"
        | "first-markdown-link"
        | "replaced-pin-without-markdown-link",
    ) => {
      toast.dismiss();
      let summaryCalls = 0;
      const onlineRefreshDeferred = createDeferred<Response>();

      installFetchMock((url) => {
        if (url.includes("/trpc/billing.status")) {
          return trpcOk({
            plan: "pro",
            entitlement: "active",
            trialEndsAt: null,
            trialDaysRemaining: 0,
            hasActiveSubscription: true,
            canUpgrade: false,
            canManageBilling: true,
            pricing: { monthlyUsd: 10, annualUsd: 96 },
          });
        }
        if (url.includes("/trpc/metrics.weeklyLoop")) {
          return trpcOk({
            windowDays: 7,
            windowStart: "2026-12-06T00:00:00.000Z",
            windowEnd: "2026-12-13T00:00:00.000Z",
            activeReviewDays: 1,
            documentsCaptured: 1,
            highlightsCreated: 1,
            reviewsCompleted: 1,
            onboarding: {
              dismissed: true,
              dismissedAt: "2026-12-06T00:00:00.000Z",
              steps: [],
            },
          });
        }
        if (url.includes("/trpc/today.summary")) {
          summaryCalls += 1;
          if (summaryCalls === 1) {
            return trpcOk(
              makeTodaySummary({
                quoteOfTheDay: highlightWithLinks,
                quoteObservedAt: "2026-12-13T10:00:00.100000Z",
              }),
            );
          }
          return onlineRefreshDeferred.promise;
        }
        throw new Error(`Unexpected request: ${url}`);
      });

      render(
        <>
          <TodayPage />
          <Toaster />
        </>,
      );
      await screen.findByText(
        "Standalone Highlight with two Markdown links in note.",
      );

      const initialTargetName =
        scenario === "open-highlight-link"
          ? "Open Highlight"
          : scenario === "first-markdown-link"
            ? "First External"
            : "Second External";
      const initialLink = screen.getByRole("link", { name: initialTargetName });
      initialLink.focus();
      expect(document.activeElement).toBe(initialLink);

      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(() => {
        expect(summaryCalls).toBe(2);
        expect(
          screen.queryByRole("heading", { name: "Quote of the Day" }) === null,
        ).toBe(true);
      });

      await act(async () => {
        onlineRefreshDeferred.resolve(
          trpcOk(
            makeTodaySummary({
              quoteOfTheDay:
                scenario === "replaced-pin-without-markdown-link"
                  ? replacementNoteQuote
                  : highlightWithLinks,
              quoteObservedAt: "2026-12-13T10:02:00.100000Z",
            }),
          ),
        );
      });

      if (scenario === "replaced-pin-without-markdown-link") {
        await screen.findByText("Replacement Note Without Markdown Links");
        await waitFor(() => {
          expect(document.activeElement).toBe(
            screen.getByRole("button", { name: "Clear Quote of the Day" }),
          );
        });
      } else {
        await screen.findByText(
          "Standalone Highlight with two Markdown links in note.",
        );
        await waitFor(() => {
          expect(document.activeElement).toBe(
            screen.getByRole("link", { name: initialTargetName }),
          );
        });
      }

      toast.dismiss();
      cleanup();
    };

    await runScenario("open-highlight-link");
    await runScenario("second-markdown-link");
    await runScenario("first-markdown-link");
    await runScenario("replaced-pin-without-markdown-link");
  });

  test("Today Clear returns focus to Due for Review only when focus stays in Quote or unmoved and never steals focus from Open Settings [criterion:QOTD-A11Y-3] [control:daily-quote-today-clear-respects-moved-focus]", async () => {
    const { Toaster, toast } = await import("@almetia/ui");
    const { default: TodayPage } = await import("@/app/(portal)/page");
    const highlightQuote: TodayQuote = {
      kind: "highlight",
      subject: { kind: "highlight", highlightId: HL_1_ID },
      pinnedDate: "2026-12-13",
      pinnedAt: "2026-12-13T10:00:00.000Z",
      expiresAt: DEFAULT_QUOTE_EXPIRES_AT,
      text: "Highlight for Clear focus-stealing guard.",
      note: null,
      documentId: DOC_1_ID,
      sourceTitle: "Seeing Like a State",
      author: "James C. Scott",
      attributedTo: null,
      attributedWork: null,
      provenance: null,
    };

    const runScenario = async (
      scenario:
        | "online-clear-first-focus-moved-before-clear"
        | "online-clear-first-focus-moved-after-clear"
        | "online-refresh-first-focus-moved"
        | "no-refresh-focus-moved-before-clear"
        | "online-unmoved-focus-returns-to-review",
    ) => {
      toast.dismiss();
      const user = userEvent.setup();
      let summaryCalls = 0;
      let clearCalls = 0;
      const clearDeferred = createDeferred<Response>();
      const onlineRefreshDeferred = createDeferred<Response>();

      installFetchMock((url) => {
        if (url.includes("/trpc/billing.status")) {
          return trpcOk({
            plan: "pro",
            entitlement: "active",
            trialEndsAt: null,
            trialDaysRemaining: 0,
            hasActiveSubscription: true,
            canUpgrade: false,
            canManageBilling: true,
            pricing: { monthlyUsd: 10, annualUsd: 96 },
          });
        }
        if (url.includes("/trpc/metrics.weeklyLoop")) {
          return trpcOk({
            windowDays: 7,
            windowStart: "2026-12-06T00:00:00.000Z",
            windowEnd: "2026-12-13T00:00:00.000Z",
            activeReviewDays: 1,
            documentsCaptured: 1,
            highlightsCreated: 1,
            reviewsCompleted: 1,
            onboarding: {
              dismissed: true,
              dismissedAt: "2026-12-06T00:00:00.000Z",
              steps: [],
            },
          });
        }
        if (url.includes("/trpc/today.summary")) {
          summaryCalls += 1;
          if (summaryCalls === 1) {
            return trpcOk(
              makeTodaySummary({
                quoteOfTheDay: highlightQuote,
                quoteObservedAt: "2026-12-13T10:00:00.100000Z",
              }),
            );
          }
          return onlineRefreshDeferred.promise;
        }
        if (url.includes("/trpc/today.clearQuote")) {
          clearCalls += 1;
          return clearDeferred.promise;
        }
        throw new Error(`Unexpected request: ${url}`);
      });

      render(
        <>
          <a href="/settings">Open Settings</a>
          <TodayPage />
          <Toaster />
        </>,
      );
      await screen.findByText("Highlight for Clear focus-stealing guard.");

      const settingsLink = screen.getByRole("link", { name: "Open Settings" });
      const clearButton = screen.getByRole("button", {
        name: "Clear Quote of the Day",
      });
      clearButton.focus();
      await user.keyboard("{Enter}");
      await waitFor(() => {
        expect(clearCalls).toBe(1);
      });

      if (scenario === "no-refresh-focus-moved-before-clear") {
        settingsLink.focus();
        expect(document.activeElement === settingsLink).toBe(true);
        await act(async () => {
          clearDeferred.resolve(
            trpcOk({
              cleared: true,
              observedAt: "2026-12-13T10:00:01.000000Z",
            }),
          );
        });
        await waitFor(() => {
          expect(
            screen.queryByRole("heading", { name: "Quote of the Day" }) ===
              null,
          ).toBe(true);
        });
        expect(document.activeElement === settingsLink).toBe(true);
      } else {
        await act(async () => {
          window.dispatchEvent(new Event("online"));
        });
        await waitFor(() => {
          expect(summaryCalls).toBe(2);
          expect(
            screen.queryByRole("heading", { name: "Quote of the Day" }) ===
              null,
          ).toBe(true);
        });

        if (
          scenario === "online-clear-first-focus-moved-before-clear" ||
          scenario === "online-refresh-first-focus-moved"
        ) {
          settingsLink.focus();
          expect(document.activeElement === settingsLink).toBe(true);
        }

        if (scenario === "online-refresh-first-focus-moved") {
          await act(async () => {
            onlineRefreshDeferred.resolve(
              trpcOk(
                makeTodaySummary({
                  quoteOfTheDay: highlightQuote,
                  quoteObservedAt: "2026-12-13T10:00:00.500000Z",
                }),
              ),
            );
          });
          await screen.findByRole("heading", { name: "Quote of the Day" });
          expect(document.activeElement === settingsLink).toBe(true);
          await act(async () => {
            clearDeferred.resolve(
              trpcOk({
                cleared: true,
                observedAt: "2026-12-13T10:00:01.000000Z",
              }),
            );
          });
        } else {
          await act(async () => {
            clearDeferred.resolve(
              trpcOk({
                cleared: true,
                observedAt: "2026-12-13T10:00:01.000000Z",
              }),
            );
          });
          if (scenario === "online-clear-first-focus-moved-after-clear") {
            settingsLink.focus();
            expect(document.activeElement === settingsLink).toBe(true);
          }
          await act(async () => {
            onlineRefreshDeferred.resolve(
              trpcOk(
                makeTodaySummary({
                  quoteOfTheDay: null,
                  quoteObservedAt: "2026-12-13T10:00:02.000000Z",
                }),
              ),
            );
          });
        }

        await screen.findByRole("heading", { name: "Due for Review" });
        await waitFor(() => {
          expect(
            screen.queryByRole("heading", { name: "Quote of the Day" }) ===
              null,
          ).toBe(true);
        });
        if (scenario === "online-unmoved-focus-returns-to-review") {
          expect(document.activeElement?.id).toBe("today-review-heading");
        } else {
          expect(document.activeElement === settingsLink).toBe(true);
        }
      }

      toast.dismiss();
      cleanup();
    };

    await runScenario("online-clear-first-focus-moved-before-clear");
    await runScenario("online-clear-first-focus-moved-after-clear");
    await runScenario("online-refresh-first-focus-moved");
    await runScenario("no-refresh-focus-moved-before-clear");
    await runScenario("online-unmoved-focus-returns-to-review");
  });
});
