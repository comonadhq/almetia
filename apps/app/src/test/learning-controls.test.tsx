import { afterEach, describe, expect, test } from "bun:test";
import {
  cleanup,
  readTrpcInput,
  render,
  screen,
  testNavigation,
  trpcOk,
  userEvent,
  waitFor,
  within,
} from "./setup";

const ORIGINAL_FETCH = globalThis.fetch;

const SPACE_ID = "20000000-0000-4000-8000-000000000001";
const DOC_ID = "30000000-0000-4000-8000-000000000010";
const HIGHLIGHT_ID = "40000000-0000-4000-8000-000000000010";
const NOTE_ID = "50000000-0000-4000-8000-000000000010";
const PROJECT_ID = "10000000-0000-4000-8000-000000000010";

function installTrpcMock(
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

function makeEnrolmentRow(overrides: {
  readonly id?: string;
  readonly highlightId?: string | null;
  readonly noteId?: string | null;
  readonly status?: "active" | "paused";
}) {
  return {
    id: overrides.id ?? "60000000-0000-4000-8000-000000000001",
    spaceId: SPACE_ID,
    highlightId: overrides.highlightId ?? null,
    noteId: overrides.noteId ?? null,
    status: overrides.status ?? "active",
    enrolledAt: "2026-12-01T08:00:00.000Z",
    pausedAt: overrides.status === "paused" ? "2026-12-01T09:00:00.000Z" : null,
    syncSeq: 1,
    syncXid: 1,
    createdAt: "2026-12-01T08:00:00.000Z",
    updatedAt: "2026-12-01T09:00:00.000Z",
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

describe("B14 learning enrolment and Project pause controls [criterion:B14-CONTROLS-1] [prop:b14-trpc-controls] [control:b14-learning-controls]", () => {
  test("Reader sidebar toggles Enrol in learning via /trpc with zero /v1 calls", async () => {
    const user = userEvent.setup();
    const mutations: unknown[] = [];

    testNavigation.params = { id: DOC_ID };
    testNavigation.pathname = `/documents/${DOC_ID}`;

    const tracker = installTrpcMock((url, init) => {
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            id: DOC_ID,
            spaceId: SPACE_ID,
            kind: "web",
            title: "Retrieval Practice Monograph",
            author: "H. Roediger",
            canonicalUrl: "https://example.com/retrieval",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            createdAt: "2026-12-01T08:00:00.000Z",
            updatedAt: "2026-12-01T08:00:00.000Z",
          },
          snapshot: {
            id: "70000000-0000-4000-8000-000000000001",
            markdownContent:
              "Testing strengthens durable retention far more than rereading.",
            extractedWith: "readability",
            capturedAt: "2026-12-01T08:00:00.000Z",
          },
          highlights: [
            {
              id: HIGHLIGHT_ID,
              documentId: DOC_ID,
              text: "Testing strengthens durable retention.",
              note: "Core experimental finding",
              color: null,
              locationStart: null,
              anchor: null,
              isFavorite: false,
              createdAt: "2026-12-01T08:05:00.000Z",
            },
          ],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/learning.listEnrolments")) {
        return trpcOk({ enrolments: [] });
      }
      if (url.includes("/trpc/learning.setEnrolment")) {
        const input = readTrpcInput(url, init);
        mutations.push(input);
        return trpcOk({
          enrolment: makeEnrolmentRow({
            highlightId: HIGHLIGHT_ID,
            status: "active",
          }),
        });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: DOC_ID, related: [] });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: DocumentReaderPage } =
      await import("../app/(portal)/documents/[id]/page");
    render(<DocumentReaderPage />);
    await user.click(
      await screen.findByRole("button", { name: "Show inspector" }),
    );

    const enrolSwitch = await screen.findByRole("switch", {
      name: "Enrol in learning",
    });
    expect(enrolSwitch.getAttribute("aria-checked")).toBe("false");

    await user.click(enrolSwitch);

    await waitFor(() => {
      expect(enrolSwitch.getAttribute("aria-checked")).toBe("true");
    });
    expect(mutations).toEqual([
      {
        subject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
        status: "active",
      },
    ]);
    expect(tracker.urls.some((u) => u.includes("/v1/"))).toBe(false);
  });

  test("Highlights page loads active enrolments and toggles Enrol in learning via /trpc", async () => {
    const user = userEvent.setup();
    const mutations: unknown[] = [];

    const tracker = installTrpcMock((url, init) => {
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/learning.listEnrolments")) {
        return trpcOk({
          enrolments: [
            makeEnrolmentRow({ highlightId: HIGHLIGHT_ID, status: "active" }),
          ],
        });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({
          highlights: [
            {
              id: HIGHLIGHT_ID,
              documentId: null,
              text: "Spaced retrieval compounds memory stability.",
              note: null,
              color: null,
              locationStart: null,
              provenance: "verified",
              attributedTo: null,
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              isFavorite: false,
              createdAt: "2026-12-01T08:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/learning.setEnrolment")) {
        const input = readTrpcInput(url, init);
        mutations.push(input);
        return trpcOk({
          enrolment: makeEnrolmentRow({
            highlightId: HIGHLIGHT_ID,
            status: "paused",
          }),
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: HighlightsPage } =
      await import("../app/(portal)/highlights/page");
    render(<HighlightsPage />);

    const enrolSwitch = await screen.findByRole("switch", {
      name: "Enrol in learning",
    });
    await waitFor(() => {
      expect(enrolSwitch.getAttribute("aria-checked")).toBe("true");
    });

    await user.click(enrolSwitch);

    await waitFor(() => {
      expect(enrolSwitch.getAttribute("aria-checked")).toBe("false");
    });
    expect(mutations).toEqual([
      {
        subject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
        status: "paused",
      },
    ]);
    expect(tracker.urls.some((u) => u.includes("/v1/"))).toBe(false);
  });

  test("Today drops Evergreen auto-recall copy in favor of explicit enrolment review copy", async () => {
    const tracker = installTrpcMock((url) => {
      if (url.includes("/trpc/billing.status")) {
        return trpcOk({
          plan: "trial",
          entitlement: "active",
          trialEndsAt: "2026-12-16T00:00:00.000Z",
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
          windowStart: "2026-11-25T00:00:00.000Z",
          windowEnd: "2026-12-02T00:00:00.000Z",
          captureOrReadCount: 0,
          captureEventCount: 0,
          documentsReadCount: 0,
          highlightCount: 0,
          recallOrReflectCount: 0,
          hasCaptureOrRead: false,
          hasHighlight: false,
          hasRecallOrReflect: false,
          loopCompleted: false,
          onboarding: {
            dismissed: true,
            dismissedAt: "2026-12-01T00:00:00.000Z",
            completedSteps: {
              firstCapture: false,
              firstHighlight: false,
              firstReview: false,
              firstExport: false,
            },
          },
        });
      }
      if (url.includes("/trpc/today.summary")) {
        return trpcOk({
          generatedAt: "2026-12-02T00:00:00.000Z",
          quoteOfTheDay: null,
          review: {
            seed: 20261202,
            totalDueRecall: 0,
            recall: [],
            rediscover: [],
            reflect: [],
          },
          inbox: { count: 0, items: [] },
          continueReading: [],
          recentHighlights: [],
          projects: [],
          recentCaptures: [],
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: TodayPage } = await import("../app/(portal)/page");
    render(<TodayPage />);

    await screen.findByText(/Enrol Highlights or Evergreen Notes/i);
    expect(screen.queryByText(/Promote keepers to Evergreen/i)).toBeNull();
    expect(tracker.urls.some((u) => u.includes("/v1/"))).toBe(false);
  });

  test("Project detail launches Project review, toggles learning_paused, confirms bulk-pause, and enrols items", async () => {
    const user = userEvent.setup();
    let learningPaused = false;
    let enrolments = [
      makeEnrolmentRow({
        id: "60000000-0000-4000-8000-000000000001",
        highlightId: HIGHLIGHT_ID,
        status: "active",
      }),
    ];
    const pauseMutations: unknown[] = [];
    const bulkPauseMutations: unknown[] = [];
    const enrolmentMutations: unknown[] = [];

    testNavigation.params = { id: PROJECT_ID };
    testNavigation.pathname = `/projects/${PROJECT_ID}`;

    const tracker = installTrpcMock((url, init) => {
      if (url.includes("/trpc/projects.get")) {
        return trpcOk({
          project: {
            id: PROJECT_ID,
            spaceId: SPACE_ID,
            name: "Memory Systems",
            descriptionMarkdown: "Spaced repetition research.",
            status: "active",
            learningPaused,
            documentCount: 0,
            highlightCount: 1,
            noteCount: 1,
            syncSeq: 1,
            syncXid: 1,
            createdAt: "2026-12-01T08:00:00.000Z",
            updatedAt: "2026-12-01T08:00:00.000Z",
          },
          documents: [],
          highlights: [
            {
              id: HIGHLIGHT_ID,
              documentId: null,
              documentTitle: null,
              text: "Spaced retrieval improves transfer.",
              note: null,
              color: null,
              locationStart: null,
              isFavorite: false,
              membership: "explicit",
              createdAt: "2026-12-01T08:00:00.000Z",
            },
          ],
          notes: [
            {
              id: NOTE_ID,
              title: "Spacing Effect Synthesis",
              slug: "spacing-effect-synthesis",
              bodyMarkdown: "Core evergreen synthesis.",
              updatedAt: "2026-12-01T08:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/learning.listEnrolments")) {
        return trpcOk({ enrolments });
      }
      if (url.includes("/trpc/projects.setLearningPaused")) {
        const input = readTrpcInput(url, init);
        pauseMutations.push(input);
        learningPaused = true;
        return trpcOk({
          project: {
            id: PROJECT_ID,
            spaceId: SPACE_ID,
            name: "Memory Systems",
            descriptionMarkdown: "Spaced repetition research.",
            status: "active",
            learningPaused: true,
            documentCount: 0,
            highlightCount: 1,
            noteCount: 1,
            syncSeq: 2,
            syncXid: 2,
            createdAt: "2026-12-01T08:00:00.000Z",
            updatedAt: "2026-12-01T09:00:00.000Z",
          },
        });
      }
      if (url.includes("/trpc/learning.bulkPauseProject")) {
        const input = readTrpcInput(url, init);
        bulkPauseMutations.push(input);
        enrolments = enrolments.map((row) => ({ ...row, status: "paused" }));
        return trpcOk({
          projectId: PROJECT_ID,
          status: "paused",
          updatedCount: 1,
          enrolmentIds: ["60000000-0000-4000-8000-000000000001"],
        });
      }
      if (url.includes("/trpc/learning.setEnrolment")) {
        const input = readTrpcInput(url, init);
        enrolmentMutations.push(input);
        const noteRow = makeEnrolmentRow({
          id: "60000000-0000-4000-8000-000000000002",
          noteId: NOTE_ID,
          status: "active",
        });
        enrolments = [...enrolments, noteRow];
        return trpcOk({ enrolment: noteRow });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: ProjectDetailPage } =
      await import("../app/(portal)/projects/[id]/page");
    render(<ProjectDetailPage />);

    const reviewProjectLink = await screen.findByRole("link", {
      name: "Review Project",
    });
    expect(reviewProjectLink.getAttribute("href")).toBe(
      `/review?projectId=${PROJECT_ID}`,
    );

    const pauseSwitch = screen.getByRole("switch", {
      name: "Pause Project learning",
    });
    expect(pauseSwitch.getAttribute("aria-checked")).toBe("false");
    await user.click(pauseSwitch);

    await waitFor(() => {
      expect(pauseSwitch.getAttribute("aria-checked")).toBe("true");
    });
    expect(pauseMutations).toEqual([
      { projectId: PROJECT_ID, learningPaused: true },
    ]);

    const enrolSwitches = screen.getAllByRole("switch", {
      name: "Enrol in learning",
    });
    expect(enrolSwitches).toHaveLength(2);
    expect(enrolSwitches[0]?.getAttribute("aria-checked")).toBe("true");
    expect(enrolSwitches[1]?.getAttribute("aria-checked")).toBe("false");

    const noteSwitch = enrolSwitches[1];
    if (noteSwitch === undefined) {
      throw new Error("Expected Note enrolment switch");
    }
    await user.click(noteSwitch);
    await waitFor(() => {
      expect(noteSwitch.getAttribute("aria-checked")).toBe("true");
    });
    expect(enrolmentMutations).toEqual([
      { subject: { kind: "note", noteId: NOTE_ID }, status: "active" },
    ]);

    await user.click(
      screen.getByRole("button", { name: "Bulk pause enrolments" }),
    );
    const confirmDialog = await screen.findByRole("alertdialog", {
      name: "Pause all enrolments in this Project?",
    });
    await user.click(
      within(confirmDialog).getByRole("button", { name: "Confirm bulk pause" }),
    );

    await waitFor(() => {
      expect(
        screen.queryByRole("alertdialog", {
          name: "Pause all enrolments in this Project?",
        }),
      ).toBeNull();
    });
    expect(bulkPauseMutations).toEqual([
      { projectId: PROJECT_ID, status: "paused" },
    ]);
    expect(tracker.urls.some((u) => u.includes("/v1/"))).toBe(false);
  });

  test("scopes enrolment lookups to displayed subjects beyond a 200-enrolment Space cap", async () => {
    const oldestHighlightId = "40000000-0000-4000-8000-000000000999";
    const oldestNoteId = "50000000-0000-4000-8000-000000000999";
    const fillerHighlights = Array.from({ length: 205 }, (_, idx) => {
      const hex = String(idx + 1).padStart(12, "0");
      return {
        id: `40000000-0000-4000-8000-${hex}`,
        documentId: null,
        documentTitle: null,
        text: `Filler highlight ${String(idx + 1)}`,
        note: null,
        color: null,
        locationStart: null,
        isFavorite: false,
        membership: "explicit" as const,
        createdAt: "2026-12-01T10:00:00.000Z",
      };
    });
    const allEnrolments = [
      ...fillerHighlights.map((hl, idx) =>
        makeEnrolmentRow({
          id: `60000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
          highlightId: hl.id,
          status: "active",
        }),
      ),
      makeEnrolmentRow({
        id: "60000000-0000-4000-8000-000000000998",
        highlightId: oldestHighlightId,
        status: "active",
      }),
      makeEnrolmentRow({
        id: "60000000-0000-4000-8000-000000000999",
        noteId: oldestNoteId,
        status: "active",
      }),
    ];

    const listEnrolmentInputs: unknown[] = [];
    const handleListEnrolments = (url: string, init?: RequestInit) => {
      const input = readTrpcInput(url, init) as
        | {
            readonly highlightIds?: readonly string[];
            readonly noteIds?: readonly string[];
            readonly limit?: number;
          }
        | undefined;
      listEnrolmentInputs.push(input);
      const limit = input?.limit ?? 200;
      const hasSubjectFilter =
        input?.highlightIds !== undefined || input?.noteIds !== undefined;
      const filtered = hasSubjectFilter
        ? allEnrolments.filter(
            (row) =>
              (row.highlightId !== null &&
                (input?.highlightIds ?? []).includes(row.highlightId)) ||
              (row.noteId !== null &&
                (input?.noteIds ?? []).includes(row.noteId)),
          )
        : allEnrolments;
      return trpcOk({ enrolments: filtered.slice(0, limit) });
    };

    testNavigation.params = { id: DOC_ID };
    testNavigation.pathname = `/documents/${DOC_ID}`;
    installTrpcMock((url, init) => {
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            id: DOC_ID,
            spaceId: SPACE_ID,
            kind: "web",
            title: "Older Book",
            author: "Author",
            canonicalUrl: "https://example.com/older-book",
            readingStatus: "later",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            createdAt: "2026-12-01T08:00:00.000Z",
            updatedAt: "2026-12-01T08:00:00.000Z",
          },
          snapshot: {
            id: "70000000-0000-4000-8000-000000000009",
            markdownContent: "Older enrolled passage.",
            extractedWith: "readability",
            capturedAt: "2026-12-01T08:00:00.000Z",
          },
          highlights: [
            {
              id: oldestHighlightId,
              documentId: DOC_ID,
              text: "Older enrolled passage.",
              note: null,
              color: null,
              locationStart: null,
              anchor: null,
              isFavorite: false,
              createdAt: "2026-12-01T08:00:00.000Z",
            },
          ],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/learning.listEnrolments")) {
        return handleListEnrolments(url, init);
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: DOC_ID, related: [] });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: DocumentReaderPage } =
      await import("../app/(portal)/documents/[id]/page");
    const readerView = render(<DocumentReaderPage />);
    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: "Show inspector" }));
    const readerSwitch = await screen.findByRole("switch", {
      name: "Enrol in learning",
    });
    await waitFor(() => {
      expect(readerSwitch.getAttribute("aria-checked")).toBe("true");
    });
    readerView.unmount();

    installTrpcMock((url, init) => {
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/learning.listEnrolments")) {
        return handleListEnrolments(url, init);
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({
          highlights: [
            {
              id: oldestHighlightId,
              documentId: null,
              text: "Older enrolled standalone highlight.",
              note: null,
              color: null,
              locationStart: null,
              provenance: "verified",
              attributedTo: null,
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              isFavorite: false,
              createdAt: "2026-12-01T08:00:00.000Z",
            },
          ],
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: HighlightsPage } =
      await import("../app/(portal)/highlights/page");
    const highlightsView = render(<HighlightsPage />);
    const highlightsSwitch = await screen.findByRole("switch", {
      name: "Enrol in learning",
    });
    await waitFor(() => {
      expect(highlightsSwitch.getAttribute("aria-checked")).toBe("true");
    });
    highlightsView.unmount();

    testNavigation.params = { id: PROJECT_ID };
    testNavigation.pathname = `/projects/${PROJECT_ID}`;
    installTrpcMock((url, init) => {
      if (url.includes("/trpc/projects.get")) {
        return trpcOk({
          project: {
            id: PROJECT_ID,
            spaceId: SPACE_ID,
            name: "Large Research Project",
            descriptionMarkdown: "",
            status: "active",
            learningPaused: false,
            documentCount: 0,
            highlightCount: 206,
            noteCount: 1,
            syncSeq: 1,
            syncXid: 1,
            createdAt: "2026-12-01T08:00:00.000Z",
            updatedAt: "2026-12-01T08:00:00.000Z",
          },
          documents: [],
          highlights: [
            ...fillerHighlights,
            {
              id: oldestHighlightId,
              documentId: null,
              documentTitle: null,
              text: "206th highlight in project.",
              note: null,
              color: null,
              locationStart: null,
              isFavorite: false,
              membership: "explicit",
              createdAt: "2026-12-01T08:00:00.000Z",
            },
          ],
          notes: [
            {
              id: oldestNoteId,
              title: "Older Project Note",
              slug: "older-project-note",
              bodyMarkdown: "Notes body.",
              updatedAt: "2026-12-01T08:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/learning.listEnrolments")) {
        return handleListEnrolments(url, init);
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: ProjectDetailPage } =
      await import("../app/(portal)/projects/[id]/page");
    render(<ProjectDetailPage />);

    await screen.findByText("Older Project Note");
    await waitFor(() => {
      const switches = screen.getAllByRole("switch", {
        name: "Enrol in learning",
      });
      expect(switches).toHaveLength(207);
      expect(switches[205]?.getAttribute("aria-checked")).toBe("true");
      expect(switches[206]?.getAttribute("aria-checked")).toBe("true");
    });
    expect(listEnrolmentInputs.length).toBeGreaterThanOrEqual(4);
  });

  test("marks Highlight enrolled immediately after Make Cloze upgrade on Highlights and Reader pages", async () => {
    const user = userEvent.setup();
    const enrolmentMutations: unknown[] = [];

    installTrpcMock((url, init) => {
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/learning.listEnrolments")) {
        return trpcOk({ enrolments: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({
          highlights: [
            {
              id: HIGHLIGHT_ID,
              documentId: null,
              text: "Upgrading creates an active card and enrols the Highlight.",
              note: null,
              color: null,
              locationStart: null,
              provenance: "verified",
              attributedTo: null,
              attributedWork: null,
              attributedUrl: null,
              attributedLocator: null,
              convertedFromDocumentId: null,
              anchor: null,
              isFavorite: false,
              createdAt: "2026-12-01T08:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/recall.upgradeToActiveCard")) {
        return trpcOk({
          card: {
            id: "80000000-0000-4000-8000-000000000001",
            mode: "cloze",
            front: "Upgrading creates an {{c1::active}} card.",
            back: "active",
          },
        });
      }
      if (url.includes("/trpc/learning.setEnrolment")) {
        enrolmentMutations.push(readTrpcInput(url, init));
        return trpcOk({
          enrolment: makeEnrolmentRow({
            highlightId: HIGHLIGHT_ID,
            status: "paused",
          }),
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: HighlightsPage } =
      await import("../app/(portal)/highlights/page");
    const highlightsView = render(<HighlightsPage />);

    const highlightsSwitch = await screen.findByRole("switch", {
      name: "Enrol in learning",
    });
    expect(highlightsSwitch.getAttribute("aria-checked")).toBe("false");

    await user.click(screen.getByRole("button", { name: "Make Cloze" }));
    await waitFor(() => {
      expect(highlightsSwitch.getAttribute("aria-checked")).toBe("true");
    });

    await user.click(highlightsSwitch);
    await waitFor(() => {
      expect(highlightsSwitch.getAttribute("aria-checked")).toBe("false");
    });
    expect(enrolmentMutations).toEqual([
      {
        subject: { kind: "highlight", highlightId: HIGHLIGHT_ID },
        status: "paused",
      },
    ]);
    highlightsView.unmount();

    testNavigation.params = { id: DOC_ID };
    testNavigation.pathname = `/documents/${DOC_ID}`;
    installTrpcMock((url) => {
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            id: DOC_ID,
            spaceId: SPACE_ID,
            kind: "web",
            title: "Active Recall Reader",
            author: "Author",
            canonicalUrl: "https://example.com/active-recall",
            readingStatus: "later",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            createdAt: "2026-12-01T08:00:00.000Z",
            updatedAt: "2026-12-01T08:00:00.000Z",
          },
          snapshot: {
            id: "70000000-0000-4000-8000-000000000012",
            markdownContent: "Active recall passage.",
            extractedWith: "readability",
            capturedAt: "2026-12-01T08:00:00.000Z",
          },
          highlights: [
            {
              id: HIGHLIGHT_ID,
              documentId: DOC_ID,
              text: "Active recall passage.",
              note: null,
              color: null,
              locationStart: null,
              anchor: null,
              isFavorite: false,
              createdAt: "2026-12-01T08:00:00.000Z",
            },
          ],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/learning.listEnrolments")) {
        return trpcOk({ enrolments: [] });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: DOC_ID, related: [] });
      }
      if (url.includes("/trpc/recall.upgradeToActiveCard")) {
        return trpcOk({
          card: {
            id: "80000000-0000-4000-8000-000000000002",
            mode: "cloze",
            front: "Active {{c1::recall}} passage.",
            back: "recall",
          },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: DocumentReaderPage } =
      await import("../app/(portal)/documents/[id]/page");
    render(<DocumentReaderPage />);
    await user.click(
      await screen.findByRole("button", { name: "Show inspector" }),
    );

    const readerSwitch = await screen.findByRole("switch", {
      name: "Enrol in learning",
    });
    expect(readerSwitch.getAttribute("aria-checked")).toBe("false");

    await user.click(screen.getByRole("button", { name: "Make Cloze" }));
    await waitFor(() => {
      expect(readerSwitch.getAttribute("aria-checked")).toBe("true");
    });
  });
});
