import { afterEach, describe, expect, test } from "bun:test";
import {
  type MemoriseInput,
  MemoriseInputSchema,
  type PreviewRecallInput,
  PreviewRecallInputSchema,
  type PreviewRecallResult,
} from "@almetia/schemas";
import { clearOfflineStore } from "@/lib/offline-store";
import {
  act,
  cleanup,
  fireEvent,
  readTrpcInput,
  render,
  screen,
  testNavigation,
  trpcOk,
  openReaderAction,
  userEvent,
  waitFor,
  within,
} from "./setup";

const ORIGINAL_FETCH = globalThis.fetch;

const SPACE_ID = "20000000-0000-4000-8000-000000000001";
const DOC_ID = "30000000-0000-4000-8000-000000000010";
const HIGHLIGHT_ID = "40000000-0000-4000-8000-000000000010";
const NOTE_ID = "50000000-0000-4000-8000-000000000010";
const ENROLMENT_ID = "60000000-0000-4000-8000-000000000001";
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
    id: overrides.id ?? ENROLMENT_ID,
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
    await openReaderAction("Highlights and details");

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
        enrolmentId: null,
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
        enrolmentId: ENROLMENT_ID,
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
      {
        subject: { kind: "note", noteId: NOTE_ID },
        status: "active",
        enrolmentId: null,
      },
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
      {
        projectId: PROJECT_ID,
        status: "paused",
        enrolmentIds: enrolments.map((row) => row.id),
      },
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
    await openReaderAction("Highlights and details");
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
});

const passage = "Testing strengthens recall.";
const snapshotId = "70000000-0000-4000-8000-000000000012";
const createdAt = "2026-12-01T08:00:00.000Z";
const subject = {
  kind: "highlight",
  highlightId: HIGHLIGHT_ID,
} satisfies MemoriseInput["source"];
const highlight = {
  id: HIGHLIGHT_ID,
  text: passage,
  note: "Original note",
  color: null,
  createdAt,
};
const preview = {
  version: "a".repeat(64),
  text: passage,
  title: "Active recall",
  author: "R. Wells",
  eligible: true,
  paused: false,
  suggestion: { mode: "qa", front: "What helps?", back: "Testing" },
} satisfies PreviewRecallResult;
const receipt = { cardId: "80000000-0000-4000-8000-000000000001", subject };

function serveMemorise(
  options: {
    readonly inspector?: boolean;
    readonly suggest?: (
      input: PreviewRecallInput,
    ) => Response | Promise<Response>;
    readonly add?: (input: MemoriseInput) => Response | Promise<Response>;
  } = {},
) {
  const previews: PreviewRecallInput[] = [];
  const writes: MemoriseInput[] = [];
  const enrolments: unknown[] = [];
  const { urls } = installTrpcMock((url, init) => {
    switch (new URL(url).pathname) {
      case "/trpc/documents.get":
        return trpcOk({
          document: {
            id: DOC_ID,
            spaceId: SPACE_ID,
            kind: "web",
            title: preview.title,
            author: preview.author,
            canonicalUrl: null,
            readingStatus: "later",
            brainStatus: "none",
            fetchStatus: "ready",
            createdAt,
            updatedAt: createdAt,
          },
          snapshot: {
            id: snapshotId,
            markdownContent: passage,
            extractedWith: "readability",
            capturedAt: createdAt,
          },
          highlights: options.inspector
            ? [{ ...highlight, documentId: DOC_ID }]
            : [],
          projects: [],
          projectIds: [],
        });
      case "/trpc/projects.list":
        return trpcOk({ projects: [] });
      case "/trpc/projects.suggestForItem":
        return trpcOk({ suggestions: [] });
      case "/trpc/brain.relatedHighlights":
        return trpcOk({ documentId: DOC_ID, related: [] });
      case "/trpc/notes.backlinks":
        return trpcOk({ backlinks: [] });
      case "/trpc/highlights.list":
        return trpcOk({
          highlights: [
            {
              ...highlight,
              documentId: null,
              provenance: "verified",
              attributedWork: preview.title,
              attributedTo: preview.author,
            },
          ],
        });
      case "/trpc/learning.listEnrolments":
        return trpcOk({
          enrolments: writes.length
            ? [makeEnrolmentRow({ highlightId: HIGHLIGHT_ID })]
            : [],
        });
      case "/trpc/learning.setEnrolment":
        enrolments.push(readTrpcInput(url, init));
        return trpcOk({
          enrolment: makeEnrolmentRow({
            highlightId: HIGHLIGHT_ID,
            status: "paused",
          }),
        });
      case "/trpc/recall.preview": {
        const input = PreviewRecallInputSchema.parse(readTrpcInput(url, init));
        previews.push(input);
        return options.suggest?.(input) ?? trpcOk(preview);
      }
      case "/trpc/recall.memorise": {
        const input = MemoriseInputSchema.parse(readTrpcInput(url, init));
        writes.push(input);
        return options.add?.(input) ?? trpcOk(receipt);
      }
      default:
        throw new Error(`Unexpected request: ${url}`);
    }
  });
  return { previews, writes, enrolments, urls };
}

async function selectPassage() {
  testNavigation.params = { id: DOC_ID };
  testNavigation.pathname = `/documents/${DOC_ID}`;
  const { default: DocumentReaderPage } =
    await import("../app/(portal)/documents/[id]/page");
  render(<DocumentReaderPage />);
  const text = await screen.findByText(passage);
  const range = document.createRange();
  range.selectNodeContents(text);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  fireEvent.mouseUp(text);
  return screen.findByRole("textbox", { name: "Selection note" });
}

describe("B05 Memorise", () => {
  test("previews a saved Highlight, edits both fields and enrols only on confirmation [control:memorise-preview]", async () => {
    const user = userEvent.setup();
    const { previews, writes, enrolments } = serveMemorise({
      suggest: () => trpcOk({ ...preview, paused: true }),
    });
    const { default: HighlightsPage } =
      await import("../app/(portal)/highlights/page");
    render(<HighlightsPage />);
    const toggle = await screen.findByRole("switch", {
      name: "Enrol in learning",
    });
    expect(
      screen.queryAllByRole("button", { name: /Make Cloze|Make Q&A/ }),
    ).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Memorise" }));
    const dialog = within(
      await screen.findByRole("dialog", { name: "Memorise" }),
    );
    const question = await dialog.findByDisplayValue("What helps?");
    const answer = dialog.getByRole("textbox", { name: "Answer" });
    expect(answer).toHaveProperty("value", "Testing");
    expect(dialog.getByText(passage).textContent).toBe(passage);
    expect(dialog.getByText(/Active recall/).textContent).toContain("R. Wells");
    expect(dialog.getByText(/resume/i).textContent).toContain("paused");
    expect(previews).toEqual([{ source: subject, mode: "qa" }]);
    expect(writes).toEqual([]);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    const add = dialog.getByRole("button", { name: "Add to Review" });
    await user.clear(question);
    await user.clear(answer);
    await user.type(question, "What improves?");
    expect(add).toHaveProperty("disabled", true);
    await user.type(answer, "Recall");
    await user.click(add);
    await waitFor(() =>
      expect(toggle.getAttribute("aria-checked")).toBe("true"),
    );
    expect(writes).toEqual([
      {
        source: subject,
        version: preview.version,
        operationId: expect.any(String),
        draft: { mode: "qa", front: "What improves?", back: "Recall" },
      },
    ]);
    await user.click(toggle);
    await waitFor(() =>
      expect(toggle.getAttribute("aria-checked")).toBe("false"),
    );
    expect(enrolments).toEqual([
      { subject, status: "paused", enrolmentId: ENROLMENT_ID },
    ]);
    expect(screen.getByText(highlight.note).textContent).toBe(highlight.note);
  });

  test("the inspector validates one missing phrase against the source before scheduling [control:memorise-phrase]", async () => {
    const user = userEvent.setup();
    const { previews, writes } = serveMemorise({
      inspector: true,
      suggest: ({ mode }) =>
        trpcOk({
          ...preview,
          eligible: false,
          suggestion:
            mode === "qa"
              ? preview.suggestion
              : {
                  mode,
                  front: "{{c1::Testing}} strengthens recall.",
                },
        }),
    });
    testNavigation.params = { id: DOC_ID };
    testNavigation.pathname = `/documents/${DOC_ID}`;
    const { default: DocumentReaderPage } =
      await import("../app/(portal)/documents/[id]/page");
    render(<DocumentReaderPage />);
    await openReaderAction("Highlights and details");
    const toggle = await screen.findByRole("switch", {
      name: "Enrol in learning",
    });
    await user.click(screen.getByRole("button", { name: "Memorise" }));
    const dialog = within(
      await screen.findByRole("dialog", { name: "Memorise" }),
    );
    await dialog.findByDisplayValue("What helps?");
    await user.click(dialog.getByRole("radio", { name: "Missing phrase" }));
    const phrase = await dialog.findByRole("textbox", {
      name: "Missing phrase",
    });
    await waitFor(() => expect(phrase).toHaveProperty("value", "Testing"));
    expect(dialog.getByText(/archive/i).textContent).toContain("unread");
    const add = dialog.getByRole("button", { name: "Add to Review" });
    await user.clear(phrase);
    await user.type(phrase, "fabricated");
    expect(add).toHaveProperty("disabled", true);
    expect(writes).toEqual([]);
    await user.clear(phrase);
    await user.type(phrase, "recall");
    await user.click(add);
    await waitFor(() =>
      expect(toggle.getAttribute("aria-checked")).toBe("true"),
    );
    expect(previews).toEqual([
      { source: subject, mode: "qa" },
      { source: subject, mode: "cloze" },
    ]);
    expect(writes).toEqual([
      {
        source: subject,
        version: preview.version,
        operationId: expect.any(String),
        draft: { mode: "cloze", front: "Testing strengthens {{c1::recall}}." },
      },
    ]);
  });

  test("Escape and Cancel keep the selected passage, note and focus without saving [control:memorise-cancel]", async () => {
    const user = userEvent.setup();
    const { writes, urls, previews } = serveMemorise();
    const note = await selectPassage();
    await user.type(note, "Read again");
    const trigger = screen.getByRole("button", { name: "Memorise" });
    await user.click(trigger);
    await user.clear(await screen.findByDisplayValue("Testing"));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    await user.click(trigger);
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(screen.getByLabelText("Selection note")).toHaveProperty(
      "value",
      "Read again",
    );
    expect(
      screen.getByRole("button", { name: "Highlight selection" }),
    ).toHaveProperty("disabled", false);
    expect(previews).toHaveLength(2);
    expect(writes).toEqual([]);
    expect(urls.filter((url) => url.includes("highlights.create"))).toEqual([]);
  });

  test("a lost reply retries exactly the same selection, anchor, note and card [control:memorise-retry]", async () => {
    const user = userEvent.setup();
    let attempts = 0;
    const { previews, writes, urls } = serveMemorise({
      add: () =>
        ++attempts === 1
          ? Promise.reject(new TypeError("Lost reply"))
          : trpcOk(receipt),
    });
    const note = await selectPassage();
    await user.type(note, "Keep this");
    await user.click(screen.getByRole("button", { name: "Memorise" }));
    const question = await screen.findByDisplayValue("What helps?");
    await user.type(question, " Why?");
    await user.click(screen.getByRole("button", { name: "Add to Review" }));
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByRole("alert").textContent).toContain("confirm");
    expect(question).toHaveProperty("value", "What helps? Why?");
    expect(note).toHaveProperty("value", "Keep this");
    await user.click(retry);
    await waitFor(() =>
      expect(screen.queryByLabelText("Selection note")).toBeNull(),
    );
    const source: MemoriseInput["source"] = {
      kind: "selection",
      documentId: DOC_ID,
      color: "amber",
      note: "Keep this",
      anchor: {
        snapshotId,
        exact: passage,
        prefix: "",
        suffix: "",
        startOffset: 0,
        endOffset: passage.length,
      },
    };
    expect(previews).toEqual([{ source, mode: "qa" }]);
    expect(writes).toHaveLength(2);
    expect(writes[0]).toEqual({
      operationId: expect.any(String),
      source,
      version: preview.version,
      draft: { ...preview.suggestion, front: "What helps? Why?" },
    });
    expect(writes[1]).toEqual(writes[0]);
    expect(
      urls
        .map((url) => new URL(url).pathname)
        .filter(
          (path) =>
            path === "/trpc/documents.get" ||
            path.includes("recall.") ||
            path.includes("highlights.create") ||
            path.includes("learning.setEnrolment"),
        ),
    ).toEqual([
      "/trpc/documents.get",
      "/trpc/recall.preview",
      "/trpc/recall.memorise",
      "/trpc/recall.memorise",
      "/trpc/documents.get",
    ]);
  });

  test("late suggestions never replace manual edits on Standalone Highlight details [control:memorise-late]", async () => {
    const user = userEvent.setup();
    const pending = Promise.withResolvers<Response>();
    const { writes } = serveMemorise({ suggest: () => pending.promise });
    testNavigation.params = { id: HIGHLIGHT_ID };
    const { default: HighlightDetailPage } =
      await import("../app/(portal)/highlights/[id]/page");
    render(<HighlightDetailPage />);
    await user.click(await screen.findByRole("button", { name: "Memorise" }));
    const dialog = within(
      await screen.findByRole("dialog", { name: "Memorise" }),
    );
    await user.type(
      dialog.getByRole("textbox", { name: "Question" }),
      "Which skill?",
    );
    await user.type(dialog.getByRole("textbox", { name: "Answer" }), "Recall");
    const add = dialog.getByRole("button", { name: "Add to Review" });
    expect(add).toHaveProperty("disabled", true);
    await act(async () => pending.resolve(trpcOk(preview)));
    await waitFor(() => expect(add).toHaveProperty("disabled", false));
    await user.click(add);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(writes).toEqual([
      {
        source: subject,
        version: preview.version,
        operationId: expect.any(String),
        draft: { mode: "qa", front: "Which skill?", back: "Recall" },
      },
    ]);
  });

  test("a changed source requires a fresh preview and preserves both confirmed fields [control:memorise-version]", async () => {
    const user = userEvent.setup();
    const revision = {
      ...preview,
      version: "c".repeat(64),
      text: "Practice helps.",
      suggestion: null,
    };
    let changed = false;
    const { writes } = serveMemorise({
      suggest: () => trpcOk(changed ? revision : preview),
      add: () => {
        if (changed) return trpcOk(receipt);
        changed = true;
        return new Response("Source changed", { status: 409 });
      },
    });
    const { default: HighlightsPage } =
      await import("../app/(portal)/highlights/page");
    render(<HighlightsPage />);
    await user.click(await screen.findByRole("button", { name: "Memorise" }));
    await user.type(await screen.findByDisplayValue("What helps?"), " Why?");
    await user.click(screen.getByRole("button", { name: "Add to Review" }));
    await user.click(
      await screen.findByRole("button", { name: "Retry preview" }),
    );
    await screen.findByText(revision.text);
    expect(writes).toHaveLength(1);
    expect(screen.getByLabelText("Question")).toHaveProperty(
      "value",
      "What helps? Why?",
    );
    expect(screen.getByLabelText("Answer")).toHaveProperty("value", "Testing");
    await user.click(screen.getByRole("button", { name: "Add to Review" }));
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes.map((input) => input.version)).toEqual([
      preview.version,
      revision.version,
    ]);
    expect(writes[1]?.operationId).not.toBe(writes[0]?.operationId);
  });

  test("a long Note can hide one literal phrase in its own paragraph without a suggestion [control:memorise-long-note]", async () => {
    const user = userEvent.setup();
    const text = "A long paragraph. ".repeat(1200) + "\n\nPlan $5 for lunch.";
    const source = {
      kind: "note",
      noteId: NOTE_ID,
    } satisfies MemoriseInput["source"];
    const { writes } = serveMemorise({
      suggest: () => trpcOk({ ...preview, text, suggestion: null }),
      add: () => trpcOk({ ...receipt, subject: source }),
    });
    const { MemoriseDialog } =
      await import("@/components/review/memorise-dialog");
    render(<MemoriseDialog source={source} />);
    await user.click(screen.getByRole("button", { name: "Memorise" }));
    await user.click(screen.getByRole("radio", { name: "Missing phrase" }));
    await user.type(
      screen.getByRole("textbox", { name: "Missing phrase" }),
      "$5",
    );
    expect(screen.getByText("Plan ____ for lunch.").textContent).toBe(
      "Plan ____ for lunch.",
    );
    await user.click(screen.getByRole("button", { name: "Add to Review" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]?.draft).toEqual({
      mode: "cloze",
      front: "Plan {{c1::$5}} for lunch.",
    });
  });

  test("sign-out clears the selection and ignores a late confirmation [control:memorise-sign-out]", async () => {
    const user = userEvent.setup();
    const pending = Promise.withResolvers<Response>();
    const { writes, urls } = serveMemorise({ add: () => pending.promise });
    await selectPassage();
    await user.click(screen.getByRole("button", { name: "Memorise" }));
    await screen.findByDisplayValue("What helps?");
    await user.click(screen.getByRole("button", { name: "Add to Review" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    const saving = screen.getByRole("button", { name: "Adding..." });
    expect(document.activeElement).toBe(saving);
    await user.keyboard("{Escape}");
    expect(screen.getByLabelText("Question")).toHaveProperty("readOnly", true);
    await act(async () => clearOfflineStore());
    await act(async () => pending.resolve(trpcOk(receipt)));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByLabelText("Selection note")).toBeNull();
    expect(screen.queryByText(passage)).toBeNull();
    expect(urls.filter((url) => url.includes("documents.get"))).toHaveLength(1);
  });
});
