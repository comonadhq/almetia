import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  act,
  cleanup,
  readTrpcInput,
  render,
  screen,
  testNavigation,
  trpcConflict,
  trpcOk,
  userEvent,
  waitFor,
  within,
} from "./setup";

const ORIGINAL_FETCH = globalThis.fetch;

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

function assertValidHeadingHierarchy(container: HTMLElement): void {
  const headings = Array.from(
    container.querySelectorAll("h1, h2, h3, h4, h5, h6"),
  );
  const levels = headings.map((node) => Number(node.tagName.slice(1)));
  expect(levels.filter((level) => level === 1)).toHaveLength(1);
  expect(levels[0]).toBe(1);
  for (let index = 1; index < levels.length; index += 1) {
    const previous = levels[index - 1];
    const current = levels[index];
    if (previous === undefined || current === undefined) {
      throw new Error("Unexpected missing heading level");
    }
    expect(current).toBeLessThanOrEqual(previous + 1);
  }
}

function makeHighlight(overrides: {
  readonly id: string;
  readonly text: string;
  readonly documentId?: string | null;
  readonly documentTitle?: string | null;
  readonly documentAuthor?: string | null;
  readonly provenance?:
    "unverified" | "verified" | "secondhand" | "disputed" | null;
}) {
  return {
    id: overrides.id,
    documentId: overrides.documentId ?? null,
    documentTitle: overrides.documentTitle ?? null,
    documentAuthor: overrides.documentAuthor ?? null,
    text: overrides.text,
    note: null,
    color: null,
    locationStart: null,
    provenance:
      overrides.provenance !== undefined
        ? overrides.provenance
        : overrides.documentId
          ? null
          : "verified",
    attributedTo: null,
    attributedWork: null,
    attributedUrl: null,
    attributedLocator: null,
    convertedFromDocumentId: null,
    anchor: null,
    isFavorite: false,
    createdAt: "2026-12-07T12:00:00.000Z",
  };
}

function makeProjectSummary(id: string, name: string) {
  return {
    id,
    spaceId: "20000000-0000-4000-8000-000000000001",
    name,
    descriptionMarkdown: "",
    status: "active" as const,
    documentCount: 1,
    highlightCount: 2,
    noteCount: 1,
    syncSeq: 1,
    syncXid: 1,
    createdAt: "2026-12-07T12:00:00.000Z",
    updatedAt: "2026-12-07T12:00:00.000Z",
  };
}

afterEach(() => {
  cleanup();
  globalThis.fetch = ORIGINAL_FETCH;
  testNavigation.params = {};
  testNavigation.pathname = "/";
  testNavigation.pushed = [];
  testNavigation.searchParams = new URLSearchParams();
  window.history.replaceState(null, "", "/");
});

describe("B05/S1 portal polish, Highlights paging, copy scrub, layouts, and headings", () => {
  test("Highlights collapses capture into a Dialog, hydrates Document titles, pages via cursor, and drops stale Load more responses [criterion:B05-HIGHLIGHTS-1] [criterion:B05-LAYOUT-1] [prop:b05-highlights-paging] [control:b05-highlights-ui]", async () => {
    const user = userEvent.setup();
    const projectAId = "10000000-0000-4000-8000-000000000001";
    const docId = "30000000-0000-4000-8000-000000000001";
    const hl1 = makeHighlight({
      id: "40000000-0000-4000-8000-000000000001",
      text: "Page one passage from Thinking in Systems",
      documentId: docId,
      documentTitle: "Thinking in Systems",
      documentAuthor: "Donella Meadows",
    });
    const hl2 = makeHighlight({
      id: "40000000-0000-4000-8000-000000000002",
      text: "Page two standalone passage",
    });
    const hlFiltered = makeHighlight({
      id: "40000000-0000-4000-8000-000000000003",
      text: "Project filtered passage",
      documentId: docId,
      documentTitle: "Thinking in Systems",
      documentAuthor: "Donella Meadows",
    });

    const listInputs: unknown[] = [];
    let resolveStalePageTwo: ((response: Response) => void) | undefined;
    let cursorCalls = 0;

    installFetchMock((url, init) => {
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({
          projects: [makeProjectSummary(projectAId, "Systems Theory")],
        });
      }
      if (url.includes("/trpc/learning.listEnrolmentsForSubjects")) {
        return trpcOk({
          enrolments: [
            {
              id: "60000000-0000-4000-8000-000000000002",
              highlightId: hl2.id,
              noteId: null,
              status: "active",
            },
          ],
        });
      }
      if (url.includes("/trpc/highlights.list")) {
        const input = readTrpcInput(url, init);
        listInputs.push(input);
        const parsed = z
          .object({
            cursor: z.string().optional(),
            projectId: z.string().optional(),
            query: z.string().optional(),
          })
          .safeParse(input);
        const rec = parsed.success ? parsed.data : {};
        if (rec.projectId === projectAId) {
          return trpcOk({ highlights: [hlFiltered], nextCursor: null });
        }
        if (rec.query === "Meadows") {
          return trpcOk({ highlights: [hl1], nextCursor: null });
        }
        if (rec.cursor === "cursor-page-2") {
          cursorCalls += 1;
          if (cursorCalls === 1) {
            return trpcOk({
              highlights: [hl2],
              nextCursor: "cursor-page-3",
            });
          }
        }
        if (rec.cursor === "cursor-page-3") {
          return new Promise<Response>((resolve) => {
            resolveStalePageTwo = resolve;
          });
        }
        return trpcOk({
          highlights: [hl1],
          nextCursor: "cursor-page-2",
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: HighlightsPage } =
      await import("@/app/(portal)/highlights/page");
    const { container } = render(<HighlightsPage />);

    await screen.findByText("Page one passage from Thinking in Systems");
    expect(screen.queryByRole("textbox", { name: "Passage text" })).toBeNull();
    expect(screen.queryByText("Open Document")).toBeNull();

    const docLink = screen.getByRole("link", {
      name: /Thinking in Systems.*Donella Meadows/,
    });
    expect(docLink.getAttribute("href")).toBe(
      `/documents/${docId}?highlight=${hl1.id}&from=%2Fhighlights`,
    );
    assertValidHeadingHierarchy(container);

    await user.click(screen.getByRole("button", { name: "New highlight" }));
    const captureDialog = await screen.findByRole("dialog", {
      name: "Save a passage",
    });
    expect(
      within(captureDialog).getByRole("textbox", { name: "Passage text" }),
    ).toBeTruthy();
    await user.click(
      within(captureDialog).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Save a passage" }),
      ).toBeNull();
    });

    await user.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText("Page two standalone passage");
    expect(screen.getByText("Saved passages (2+)")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: hl2.text }).getAttribute("href"),
    ).toBe(`/highlights/${hl2.id}?from=%2Fhighlights`);

    await user.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => {
      expect(resolveStalePageTwo).toBeDefined();
    });

    const projectSelect = screen.getByRole("combobox", {
      name: "Project filter",
    });
    await user.click(projectSelect);
    const projectOption = await screen.findByRole("option", {
      name: "Systems Theory",
    });
    await user.click(projectOption);
    await screen.findByText("Project filtered passage");

    await act(async () => {
      resolveStalePageTwo?.(
        trpcOk({
          highlights: [
            makeHighlight({
              id: "40000000-0000-4000-8000-000000000099",
              text: "Stale page three leak",
            }),
          ],
          nextCursor: null,
        }),
      );
      await Promise.resolve();
    });

    expect(screen.queryByText("Stale page three leak")).toBeNull();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Reset filters" }));
    await screen.findByText("Page one passage from Thinking in Systems");

    const searchInput = screen.getByRole("textbox", {
      name: "Search highlights",
    });
    await user.type(searchInput, "Meadows");
    await user.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => {
      expect(listInputs).toContainEqual({ query: "Meadows", limit: 25 });
    });
  });

  test("Highlights resolves off-page ?edit=<id> lookup directly without paging to page 2 [criterion:B05-HIGHLIGHTS-1] [prop:b05-highlights-paging] [control:b05-highlights-offpage-edit]", async () => {
    const offPageHighlight = makeHighlight({
      id: "40000000-0000-4000-8000-000000000555",
      text: "Off-page highlight 105",
    });
    window.history.replaceState(
      null,
      "",
      `/highlights?edit=${offPageHighlight.id}`,
    );

    const requestedIds: string[] = [];
    installFetchMock((url, init) => {
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/learning.listEnrolmentsForSubjects")) {
        return trpcOk({ enrolments: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        const input = readTrpcInput(url, init);
        if (
          typeof input === "object" &&
          input !== null &&
          "highlightId" in input &&
          typeof input.highlightId === "string"
        ) {
          requestedIds.push(input.highlightId);
          return trpcOk({ highlights: [offPageHighlight], nextCursor: null });
        }
        return trpcOk({
          highlights: [
            makeHighlight({
              id: "40000000-0000-4000-8000-000000000001",
              text: "First page only",
            }),
          ],
          nextCursor: "cursor-page-2",
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: HighlightsPage } =
      await import("@/app/(portal)/highlights/page");
    render(<HighlightsPage />);

    const dialog = await screen.findByRole("dialog", {
      name: "Edit Standalone Highlight",
    });
    expect(requestedIds).toEqual([offPageHighlight.id]);
    expect(
      within(dialog).getByRole("textbox", { name: "Passage text" }),
    ).toHaveProperty("value", "Off-page highlight 105");
  });

  test("Projects detail links Notes to /notes/[id], hides raw none brainStatus pills, and keeps valid headings [criterion:B05-LAYOUT-1] [criterion:B05-COPY-1] [prop:b05-copy-headings] [control:b05-project-links]", async () => {
    const projectId = "10000000-0000-4000-8000-000000000011";
    const docId = "30000000-0000-4000-8000-000000000011";
    const noteId = "70000000-0000-4000-8000-000000000011";
    const direct = makeHighlight({
      id: "40000000-0000-4000-8000-000000000011",
      text: "Direct words",
    });
    const via = makeHighlight({
      id: "40000000-0000-4000-8000-000000000012",
      text: "Inherited words",
      documentId: docId,
      documentTitle: "Unread Field Paper",
    });
    testNavigation.params = { id: projectId };
    testNavigation.pathname = `/projects/${projectId}`;

    installFetchMock((url) => {
      if (url.includes("/trpc/projects.get")) {
        return trpcOk({
          project: {
            id: projectId,
            spaceId: "20000000-0000-4000-8000-000000000001",
            name: "Memory Systems",
            descriptionMarkdown: "Research on spaced recall.",
            status: "active",
            emailAlias: null,
            learningPaused: false,
            documentCount: 1,
            highlightCount: 2,
            noteCount: 1,
            syncSeq: 1,
            syncXid: 1,
            createdAt: "2026-12-07T12:00:00.000Z",
            updatedAt: "2026-12-07T12:00:00.000Z",
          },
          documents: [
            {
              id: docId,
              title: "Unread Field Paper",
              author: "Ada Lovelace",
              kind: "web",
              readingStatus: "inbox",
              brainStatus: "none",
              fetchStatus: "ready",
              addedAt: "2026-12-07T12:00:00.000Z",
              updatedAt: "2026-12-07T12:00:00.000Z",
            },
          ],
          highlights: [
            { ...direct, membership: "explicit" },
            { ...via, membership: "inherited" },
          ],
          notes: [
            {
              id: noteId,
              title: "Spacing Effect Synthesis",
              slug: "spacing-effect-synthesis",
              bodyMarkdown: "Active recall outperforms passive rereading.",
              addedAt: "2026-12-07T12:00:00.000Z",
              updatedAt: "2026-12-07T12:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: "20000000-0000-4000-8000-000000000001",
          ownerId: "90000000-0000-4000-8000-000000000001",
          name: "Personal",
          inboxSlug: "personal-slug",
        });
      }
      if (url.includes("/trpc/learning.listEnrolmentsForSubjects")) {
        return trpcOk({ enrolments: [] });
      }
      if (url.includes("/trpc/routing.suggestInbox")) {
        return trpcOk({ items: [] });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: ProjectDetailPage } =
      await import("@/app/(portal)/projects/[id]/page");
    const { container } = render(<ProjectDetailPage />);

    const noteLink = await screen.findByRole("link", {
      name: "Spacing Effect Synthesis",
    });
    expect(noteLink.getAttribute("href")).toBe(`/notes/${noteId}`);

    const directLink = screen.getByRole("link", { name: direct.text });
    const viaLink = screen.getByRole("link", { name: via.text });
    expect(directLink.getAttribute("href")).toBe(
      `/highlights/${direct.id}?from=%2Fprojects%2F${projectId}`,
    );
    expect(viaLink.getAttribute("href")).toBe(
      `/documents/${docId}?highlight=${via.id}&from=%2Fprojects%2F${projectId}`,
    );
    expect(directLink.closest("li")?.textContent).toContain("Explicit");
    expect(directLink.closest("li")?.textContent).toContain("Remove");
    expect(viaLink.closest("li")?.textContent).toContain(
      "Inherited from Document",
    );
    expect(viaLink.closest("li")?.textContent).not.toContain("Remove");
    const badges = Array.from(
      container.querySelectorAll('[data-slot="badge"]'),
    ).map((node) => node.textContent?.trim() ?? "");
    expect(badges).not.toContain("none");
    expect(badges).toContain("Inbox");
    expect(badges).toContain("Web");
    assertValidHeadingHierarchy(container);
  });

  test("Notes hides raw slugs, Import wraps tabs without capture_uploads, Settings has section jump nav, Search maps pgvector, and Reader AI strips Ghostreader [criterion:B05-LAYOUT-1] [criterion:B05-COPY-1] [prop:b05-copy-headings] [control:b05-copy-headings]", async () => {
    const user = userEvent.setup();
    const noteId = "70000000-0000-4000-8000-000000000022";

    installFetchMock((url) => {
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: "20000000-0000-4000-8000-000000000001",
          ownerId: "90000000-0000-4000-8000-000000000001",
          name: "Personal",
          inboxSlug: "personal-slug",
        });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({
          notes: [
            {
              id: noteId,
              title: "Atomic Concepts",
              slug: "atomic-concepts-raw-slug",
              bodyMarkdown: "One idea per note.",
              outgoingLinkCount: 1,
              backlinkCount: 2,
              syncSeq: 1,
              createdAt: "2026-12-07T12:00:00.000Z",
              updatedAt: "2026-12-07T12:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [], nextCursor: null });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [], nextCursor: null });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: NotesIndexPage } =
      await import("@/app/(portal)/notes/page");
    const notesRender = render(<NotesIndexPage />);
    await screen.findByRole("link", { name: "Atomic Concepts" });
    expect(notesRender.container.textContent).not.toContain(
      "/atomic-concepts-raw-slug",
    );
    assertValidHeadingHierarchy(notesRender.container);
    notesRender.unmount();

    installFetchMock((url) => {
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: "20000000-0000-4000-8000-000000000001",
          ownerId: "90000000-0000-4000-8000-000000000001",
          name: "Personal",
          inboxSlug: "personal-slug",
        });
      }
      if (url.includes("/trpc/space.listSenderAllowlist")) {
        return trpcOk({ rules: [] });
      }
      if (url.includes("/trpc/feeds.list")) {
        return trpcOk({ feeds: [] });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      return trpcOk({});
    });

    const { default: ImportPage } = await import("@/app/(portal)/import/page");
    const importRender = render(<ImportPage />);
    const tablist = screen.getByRole("tablist", { name: "Import source tabs" });
    expect(tablist.className).toContain("flex-wrap");
    expect(within(tablist).getAllByRole("tab")).toHaveLength(9);
    expect(importRender.container.textContent).not.toContain("capture_uploads");
    assertValidHeadingHierarchy(importRender.container);
    importRender.unmount();

    installFetchMock((url) => {
      if (url.includes("/trpc/billing.status")) {
        return trpcOk({
          plan: "trial",
          entitlement: "active",
          trialEndsAt: "2026-12-21T00:00:00.000Z",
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
          windowStart: "2026-12-01T00:00:00.000Z",
          windowEnd: "2026-12-07T00:00:00.000Z",
          captureOrReadCount: 1,
          captureEventCount: 1,
          documentsReadCount: 1,
          highlightCount: 1,
          recallOrReflectCount: 1,
          hasCaptureOrRead: true,
          hasHighlight: true,
          hasRecallOrReflect: true,
          loopCompleted: true,
          onboarding: {
            dismissed: true,
            dismissedAt: "2026-12-07T00:00:00.000Z",
            completedSteps: {
              firstCapture: true,
              firstHighlight: true,
              firstReview: true,
              firstExport: false,
            },
          },
        });
      }
      if (url.includes("/trpc/digests.getPreferences")) {
        return trpcOk({
          enabled: false,
          cadence: "daily",
          sendHourLocal: 8,
          timezone: "UTC",
          maxItems: 5,
          lastSentAt: null,
        });
      }
      if (url.includes("/trpc/tokens.list")) {
        return trpcOk({ tokens: [] });
      }
      if (url.includes("/trpc/grants.list")) {
        return trpcOk({ grants: [] });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/telegram.status")) {
        return trpcOk({
          linked: false,
          botUsername: "almetia_bot",
          telegramUsername: null,
          linkedAt: null,
          pendingCode: null,
        });
      }
      return trpcOk({});
    });

    const { default: SettingsPage } =
      await import("@/app/(portal)/settings/page");
    const settingsRender = render(<SettingsPage />);
    const settingsNav = screen.getByRole("navigation", {
      name: "Settings sections",
    });
    const jumpLinks = within(settingsNav).getAllByRole("link");
    expect(jumpLinks.length).toBeGreaterThanOrEqual(8);
    for (const link of jumpLinks) {
      const href = link.getAttribute("href");
      expect(href?.startsWith("#")).toBe(true);
      const targetId = href?.slice(1) ?? "";
      expect(
        settingsRender.container.querySelector(`#${targetId}`),
      ).toBeTruthy();
    }
    expect(settingsRender.container.textContent?.toLowerCase()).not.toContain(
      "ghostreader",
    );
    assertValidHeadingHierarchy(settingsRender.container);
    settingsRender.unmount();

    installFetchMock((url) => {
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/library.search")) {
        return trpcOk({
          query: "recall",
          requestedMode: "hybrid",
          effectiveMode: "hybrid",
          nextCursor: null,
          hits: [
            {
              kind: "document",
              id: "30000000-0000-4000-8000-000000000099",
              title: "Active Recall Notes",
              snippet: "Retrieval <mark>recall</mark> hit.",
              snippetMasked: false,
              matchedIn: ["title", "body"],
              sources: ["vector", "fts"],
              score: 0.91,
              appUrl:
                "https://app.almetia.com/documents/30000000-0000-4000-8000-000000000099",
              citation: {
                kind: "document",
                documentId: "30000000-0000-4000-8000-000000000099",
                title: "Active Recall Notes",
                author: null,
                canonicalUrl: null,
                projectIds: [],
              },
            },
          ],
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: SearchPage } = await import("@/app/(portal)/search/page");
    const searchRender = render(<SearchPage />);
    await user.type(
      screen.getByRole("textbox", { name: "Search query" }),
      "recall",
    );
    await user.click(screen.getByRole("button", { name: "Search" }));
    await screen.findByText("Active Recall Notes");
    expect(searchRender.container.textContent?.toLowerCase()).not.toContain(
      "pgvector",
    );
    const searchResults = screen.getByRole("list", { name: "Search results" });
    expect(within(searchResults).getByText("Semantic")).toBeTruthy();
    expect(within(searchResults).getByText("Exact")).toBeTruthy();
    assertValidHeadingHierarchy(searchRender.container);
    searchRender.unmount();

    installFetchMock((url) => {
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({
          documentId: "30000000-0000-4000-8000-000000000050",
          related: [
            {
              highlightId: "40000000-0000-4000-8000-000000000050",
              documentId: "30000000-0000-4000-8000-000000000051",
              documentTitle: "Book Notes",
              documentAuthor: "Cal Newport",
              sourceKind: "apple_books",
              text: "Related passage",
              note: null,
              score: 0.88,
              sources: ["vector"],
            },
          ],
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { ReaderMarginIntelligence } =
      await import("@/components/ghostreader/reader-margin-intelligence");
    const { LapsedSpaceBanner } =
      await import("@/components/settings/billing-card");
    const marginRender = render(
      <div>
        <h1>Document Title</h1>
        <ReaderMarginIntelligence documentId="30000000-0000-4000-8000-000000000050" />
        <LapsedSpaceBanner />
      </div>,
    );
    await screen.findByText("Book Notes");
    expect(
      screen.getByRole("heading", { level: 2, name: "Reader AI" }),
    ).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Ask Reader AI" })).toBeTruthy();
    expect(screen.getByText("Apple Books")).toBeTruthy();
    expect(marginRender.container.textContent?.toLowerCase()).not.toContain(
      "ghostreader",
    );
    expect(marginRender.container.textContent).not.toContain("apple_books");
    assertValidHeadingHierarchy(marginRender.container);
  });

  test("All 12 portal route server layouts export metadata.title and render children [criterion:B05-COPY-1] [prop:b05-copy-headings] [control:b05-route-layouts]", async () => {
    const routeLayouts = [
      {
        expectedTitle: "Inbox",
        mod: await import("@/app/(portal)/inbox/layout"),
      },
      {
        expectedTitle: "Library",
        mod: await import("@/app/(portal)/library/layout"),
      },
      {
        expectedTitle: "Reader",
        mod: await import("@/app/(portal)/documents/layout"),
      },
      {
        expectedTitle: "Highlights",
        mod: await import("@/app/(portal)/highlights/layout"),
      },
      {
        expectedTitle: "Notes",
        mod: await import("@/app/(portal)/notes/layout"),
      },
      {
        expectedTitle: "Projects",
        mod: await import("@/app/(portal)/projects/layout"),
      },
      {
        expectedTitle: "Review",
        mod: await import("@/app/(portal)/review/layout"),
      },
      {
        expectedTitle: "Feeds",
        mod: await import("@/app/(portal)/feeds/layout"),
      },
      {
        expectedTitle: "Search",
        mod: await import("@/app/(portal)/search/layout"),
      },
      {
        expectedTitle: "Import",
        mod: await import("@/app/(portal)/import/layout"),
      },
      {
        expectedTitle: "Settings",
        mod: await import("@/app/(portal)/settings/layout"),
      },
      {
        expectedTitle: "Authorize",
        mod: await import("@/app/(portal)/oauth/layout"),
      },
    ];

    for (const { expectedTitle, mod } of routeLayouts) {
      expect(mod.metadata.title).toBe(expectedTitle);
      const rendered = mod.default({ children: expectedTitle });
      expect(rendered).toBe(expectedTitle);
    }
  });

  test("Highlights resets Load more state when Refresh interrupts an append and keeps Capture/Edit dialogs mutually exclusive during pending conflict lookup [criterion:B05-HIGHLIGHTS-1] [criterion:B05-LAYOUT-1] [control:b05-highlights-concurrency]", async () => {
    const user = userEvent.setup();
    const hl1 = makeHighlight({
      id: "40000000-0000-4000-8000-000000000601",
      text: "Page one passage before refresh",
    });
    const hlConflict = makeHighlight({
      id: "40000000-0000-4000-8000-000000000602",
      text: "Existing conflict passage",
    });

    let resolveAppend: ((response: Response) => void) | undefined;
    let resolveConflictLookup: ((response: Response) => void) | undefined;
    let page1Calls = 0;

    installFetchMock((url, init) => {
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/learning.listEnrolmentsForSubjects")) {
        return trpcOk({ enrolments: [] });
      }
      if (url.includes("/trpc/highlights.createStandalone")) {
        return trpcConflict("Duplicate standalone highlight", hlConflict.id);
      }
      if (url.includes("/trpc/highlights.list")) {
        const input = readTrpcInput(url, init);
        const parsed = z
          .object({
            cursor: z.string().optional(),
            highlightId: z.string().optional(),
          })
          .safeParse(input);
        const rec = parsed.success ? parsed.data : {};
        if (rec.highlightId === hlConflict.id) {
          return new Promise<Response>((resolve) => {
            resolveConflictLookup = resolve;
          });
        }
        if (rec.cursor === "cursor-p2") {
          return new Promise<Response>((resolve) => {
            resolveAppend = resolve;
          });
        }
        page1Calls += 1;
        return trpcOk({
          highlights: [hl1],
          nextCursor: "cursor-p2",
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: HighlightsPage } =
      await import("@/app/(portal)/highlights/page");
    render(<HighlightsPage />);

    await screen.findByText("Page one passage before refresh");

    await user.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => {
      expect(resolveAppend).toBeDefined();
    });

    await user.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => {
      expect(page1Calls).toBe(2);
    });

    await act(async () => {
      resolveAppend?.(
        trpcOk({
          highlights: [
            makeHighlight({
              id: "40000000-0000-4000-8000-000000000699",
              text: "Stale interrupted append row",
            }),
          ],
          nextCursor: null,
        }),
      );
      await Promise.resolve();
    });

    const loadMoreAfterInterrupt = screen.getByRole("button", {
      name: "Load more",
    });
    expect(loadMoreAfterInterrupt).toHaveProperty("disabled", false);
    expect(screen.queryByText("Stale interrupted append row")).toBeNull();

    await user.click(screen.getByRole("button", { name: "New highlight" }));
    const captureDialog = await screen.findByRole("dialog", {
      name: "Save a passage",
    });
    await user.type(
      within(captureDialog).getByRole("textbox", { name: "Passage text" }),
      hlConflict.text,
    );
    await user.click(
      within(captureDialog).getByRole("button", {
        name: "Save passage",
      }),
    );
    const editExistingLink = await within(captureDialog).findByRole("link", {
      name: "Edit existing Highlight",
    });
    await user.click(editExistingLink);

    await waitFor(() => {
      expect(resolveConflictLookup).toBeDefined();
    });

    await user.click(screen.getByRole("button", { name: "New highlight" }));
    await screen.findByRole("dialog", {
      name: "Save a passage",
    });

    await act(async () => {
      resolveConflictLookup?.(
        trpcOk({ highlights: [hlConflict], nextCursor: null }),
      );
      await Promise.resolve();
    });

    expect(
      screen.queryByRole("dialog", { name: "Edit Standalone Highlight" }),
    ).toBeNull();
    expect(screen.getByRole("dialog", { name: "Save a passage" })).toBeTruthy();
  });

  test("ReaderSurface normalizes Markdown headings starting at ## or skipping levels without breaking h1 to h3 order [criterion:B05-COPY-1] [prop:b05-copy-headings] [control:b05-reader-headings]", async () => {
    const { projectMarkdownToReaderText } = await import("@almetia/schemas");
    const { ReaderSurface } =
      await import("@/components/reader/reader-surface");
    const { createReaderPreferences } =
      await import("@/components/reader/reader-preferences");
    const { formatSourceLabel } = await import("@/lib/portal-m2");

    expect(formatSourceLabel("readwise_import")).toBe("Readwise");
    expect(formatSourceLabel("web_clip")).toBe("Web");
    expect(formatSourceLabel("ios_share")).toBe("iOS Share");

    const projection = projectMarkdownToReaderText(
      [
        "## First Section",
        "",
        "Intro paragraph.",
        "",
        "#### Deep Subsection",
        "",
        "Nested paragraph.",
        "",
        "### Sibling Subsection",
        "",
        "Trailing paragraph.",
      ].join("\n"),
    );

    const { container } = render(
      <article>
        <h1>Document Heading</h1>
        <ReaderSurface
          snapshotId="50000000-0000-4000-8000-000000000001"
          projection={projection}
          preferences={createReaderPreferences("test-reader-headings")}
          highlightSpans={[]}
          findMatches={[]}
          activeMatchIndex={-1}
          focusedHighlightId={null}
          savingSelection={false}
          onSaveSelectionHighlight={async () => false}
        />
      </article>,
    );

    assertValidHeadingHierarchy(container);
    expect(
      screen.getByRole("heading", { level: 2, name: "First Section" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("heading", { level: 3, name: "Deep Subsection" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("heading", { level: 3, name: "Sibling Subsection" }),
    ).toBeTruthy();
  });

  test("Highlights preserves loaded pages after editing, deleting, and capturing on a Load more page [criterion:B05-HIGHLIGHTS-1] [control:b05-highlights-refresh-pages]", async () => {
    const user = userEvent.setup();
    let page1Items = [
      makeHighlight({
        id: "40000000-0000-4000-8000-000000000701",
        text: "Row 1 on page one",
      }),
      makeHighlight({
        id: "40000000-0000-4000-8000-000000000702",
        text: "Row 2 on page one",
      }),
    ];
    let page2Items = [
      makeHighlight({
        id: "40000000-0000-4000-8000-000000000703",
        text: "Row 36 on page two",
      }),
      makeHighlight({
        id: "40000000-0000-4000-8000-000000000704",
        text: "Row 37 to delete on page two",
      }),
    ];

    installFetchMock((url, init) => {
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/learning.listEnrolmentsForSubjects")) {
        return trpcOk({ enrolments: [] });
      }
      if (url.includes("/trpc/highlights.updateStandalone")) {
        const input = z
          .object({ id: z.string(), text: z.string() })
          .parse(readTrpcInput(url, init));
        page2Items = page2Items.map((item) =>
          item.id === input.id ? { ...item, text: input.text } : item,
        );
        const updated = page2Items.find((item) => item.id === input.id);
        return trpcOk({ highlight: updated });
      }
      if (url.includes("/trpc/highlights.delete")) {
        const input = z
          .object({ id: z.string() })
          .parse(readTrpcInput(url, init));
        page2Items = page2Items.filter((item) => item.id !== input.id);
        return trpcOk({
          highlightId: input.id,
          deletedAt: "2026-12-07T17:00:00.000Z",
          recallCardsDeleted: 0,
          enrolmentsDeleted: 0,
        });
      }
      if (url.includes("/trpc/highlights.createStandalone")) {
        const input = z
          .object({ text: z.string() })
          .parse(readTrpcInput(url, init));
        const created = makeHighlight({
          id: "40000000-0000-4000-8000-000000000705",
          text: input.text,
        });
        const all = [created, ...page1Items, ...page2Items];
        page1Items = all.slice(0, 2);
        page2Items = all.slice(2);
        return trpcOk({
          highlight: created,
          deduplicated: false,
          recallCardCreated: false,
        });
      }
      if (url.includes("/trpc/highlights.list")) {
        const parsed = z
          .object({ cursor: z.string().optional() })
          .safeParse(readTrpcInput(url, init));
        if (parsed.success && parsed.data.cursor === "cursor-p2") {
          return trpcOk({ highlights: page2Items, nextCursor: null });
        }
        return trpcOk({
          highlights: page1Items,
          nextCursor: page2Items.length > 0 ? "cursor-p2" : null,
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: HighlightsPage } =
      await import("@/app/(portal)/highlights/page");
    render(<HighlightsPage />);

    await screen.findByText("Row 1 on page one");
    await user.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText("Row 36 on page two");
    expect(screen.getByText("Saved passages (4)")).toBeTruthy();

    const row36Card = screen
      .getByText("Row 36 on page two")
      .closest('[data-slot="card"]');
    if (!(row36Card instanceof HTMLElement)) {
      throw new Error("Expected Row 36 card");
    }
    await user.click(within(row36Card).getByRole("button", { name: "Edit" }));
    const editDialog = await screen.findByRole("dialog", {
      name: "Edit Standalone Highlight",
    });
    const passageInput = within(editDialog).getByRole("textbox", {
      name: "Passage text",
    });
    await user.clear(passageInput);
    await user.type(passageInput, "Row 36 updated on page two");
    await user.click(
      within(editDialog).getByRole("button", { name: "Save changes" }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Edit Standalone Highlight" }),
      ).toBeNull();
    });
    await screen.findByText("Row 36 updated on page two");
    expect(screen.getByText("Saved passages (4)")).toBeTruthy();

    const row37Card = screen
      .getByText("Row 37 to delete on page two")
      .closest('[data-slot="card"]');
    if (!(row37Card instanceof HTMLElement)) {
      throw new Error("Expected Row 37 card");
    }
    await user.click(within(row37Card).getByRole("button", { name: "Delete" }));
    const deleteDialog = await screen.findByRole("alertdialog");
    await user.click(
      within(deleteDialog).getByRole("button", { name: "Delete Highlight" }),
    );
    await waitFor(() => {
      expect(screen.queryByText("Row 37 to delete on page two")).toBeNull();
    });
    expect(screen.getByText("Row 36 updated on page two")).toBeTruthy();
    expect(screen.getByText("Saved passages (3)")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "New highlight" }));
    const captureDialog = await screen.findByRole("dialog", {
      name: "Save a passage",
    });
    await user.type(
      within(captureDialog).getByRole("textbox", { name: "Passage text" }),
      "Newly captured row on expanded view",
    );
    await user.click(
      within(captureDialog).getByRole("button", {
        name: "Save passage",
      }),
    );
    await screen.findByText("Newly captured row on expanded view");
    expect(screen.getByText("Row 36 updated on page two")).toBeTruthy();
    expect(screen.getByText("Saved passages (4)")).toBeTruthy();
  });
});
