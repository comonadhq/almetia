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
} from "./setup";

const ORIGINAL_FETCH = globalThis.fetch;

const SPACE_ID = "20000000-0000-4000-8000-00000000b311";
const DOC_1_ID = "10000000-0000-4000-8000-00000000b311";
const DOC_2_ID = "10000000-0000-4000-8000-00000000b312";
const CITED_DOC_ID = "10000000-0000-4000-8000-00000000b319";
const PROJ_1_ID = "30000000-0000-4000-8000-00000000b311";
const PROJ_2_ID = "30000000-0000-4000-8000-00000000b312";
const PROJ_ARCHIVED_ID = "30000000-0000-4000-8000-00000000b313";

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

const SAMPLE_SUGGESTION_1 = {
  projectId: PROJ_1_ID,
  projectName: "Distributed Consensus",
  score: 0.92,
  matchMode: "hybrid" as const,
  reasonSnippet:
    "Raft leader election and replicated state machine durability.",
  citedSources: [
    {
      kind: "document" as const,
      documentId: CITED_DOC_ID,
      title: "Raft Paper Notes",
      author: "Diego Ongaro",
      canonicalUrl: null,
      projectIds: [PROJ_1_ID],
    },
  ],
};

const SAMPLE_SUGGESTION_2 = {
  projectId: PROJ_2_ID,
  projectName: "Storage Engines",
  score: 0.71,
  matchMode: "fts" as const,
  reasonSnippet: "Write-ahead logs and LSM compaction tradeoffs.",
  citedSources: [
    {
      kind: "project_description" as const,
      projectId: PROJ_2_ID,
      projectName: "Storage Engines",
      snippet: "Write-ahead logs and LSM compaction tradeoffs.",
    },
  ],
};

afterEach(() => {
  cleanup();
  globalThis.fetch = ORIGINAL_FETCH;
  testNavigation.params = {};
  testNavigation.pathname = "/";
  testNavigation.pushed = [];
  testNavigation.searchParams = new URLSearchParams();
  window.history.replaceState(null, "", "/");
});

describe("B31 Portal semantic routing cards on @almetia/ui over /trpc [criterion:B31-M8-E2E-1]", () => {
  test("TriageQueuePage batch-fetches Inbox suggestions once, confirms via projects.addItems without triage mutations, and dismisses via projects.dismissSuggestion", async () => {
    const user = userEvent.setup();
    const batchInputs: unknown[] = [];
    const addItemsInputs: unknown[] = [];
    const dismissInputs: unknown[] = [];
    const triageCalls: unknown[] = [];

    const tracker = installTrpcMock((url, init) => {
      if (url.includes("/trpc/captures.list")) {
        return trpcOk({ captures: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({
          documents: [
            {
              id: DOC_1_ID,
              spaceId: SPACE_ID,
              title: "Raft Leader Election Deep Dive",
              author: "Diego Ongaro",
              kind: "web",
              canonicalUrl: "https://example.com/raft",
              readingStatus: "inbox",
              brainStatus: "none",
              fetchStatus: "ready",
              fetchError: null,
              readingProgress: 0,
              createdAt: "2026-12-03T08:00:00.000Z",
              updatedAt: "2026-12-03T08:00:00.000Z",
            },
            {
              id: DOC_2_ID,
              spaceId: SPACE_ID,
              title: "Unmatched Inbox Article",
              author: null,
              kind: "web",
              canonicalUrl: null,
              readingStatus: "inbox",
              brainStatus: "none",
              fetchStatus: "ready",
              fetchError: null,
              readingProgress: 0,
              createdAt: "2026-12-03T07:00:00.000Z",
              updatedAt: "2026-12-03T07:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/projects.suggestInboxItems")) {
        batchInputs.push(readTrpcInput(url, init));
        return trpcOk({
          items: [
            {
              documentId: DOC_1_ID,
              title: "Raft Leader Election Deep Dive",
              author: "Diego Ongaro",
              canonicalUrl: "https://example.com/raft",
              suggestions: [SAMPLE_SUGGESTION_1, SAMPLE_SUGGESTION_2],
            },
          ],
        });
      }
      if (url.includes("/trpc/projects.addItems")) {
        addItemsInputs.push(readTrpcInput(url, init));
        return trpcOk({
          projectId: PROJ_1_ID,
          addedCount: 1,
          alreadyPresentCount: 0,
        });
      }
      if (url.includes("/trpc/projects.dismissSuggestion")) {
        dismissInputs.push(readTrpcInput(url, init));
        return trpcOk({
          dismissed: true,
          alreadyDismissed: false,
          projectId: PROJ_2_ID,
          target: { kind: "document", documentId: DOC_1_ID },
        });
      }
      if (url.includes("/trpc/documents.triage")) {
        triageCalls.push(readTrpcInput(url, init));
        return trpcOk({});
      }
      return trpcOk({});
    });

    const { default: TriageQueuePage } =
      await import("../app/(portal)/inbox/page");
    render(<TriageQueuePage />);

    await screen.findByText("Distributed Consensus");
    expect(screen.getByText("Raft Paper Notes")).toBeTruthy();
    expect(screen.getByText("Storage Engines")).toBeTruthy();

    // Batch fetch called once with both inbox document IDs (no N+1)
    expect(batchInputs).toHaveLength(1);
    expect(batchInputs[0]).toEqual({
      documentIds: [DOC_1_ID, DOC_2_ID],
      limitPerItem: 3,
    });

    // Confirm first suggestion -> calls projects.addItems only
    await user.click(
      screen.getByRole("button", {
        name: "Add to Project Distributed Consensus",
      }),
    );
    await waitFor(() => {
      expect(addItemsInputs).toHaveLength(1);
    });
    expect(addItemsInputs[0]).toEqual({
      projectId: PROJ_1_ID,
      items: [{ kind: "document", documentId: DOC_1_ID }],
    });
    expect(triageCalls).toHaveLength(0);

    // Dismiss second suggestion -> calls projects.dismissSuggestion
    await user.click(
      screen.getByRole("button", {
        name: "Dismiss Storage Engines suggestion",
      }),
    );
    await waitFor(() => {
      expect(dismissInputs).toHaveLength(1);
    });
    expect(dismissInputs[0]).toEqual({
      projectId: PROJ_2_ID,
      documentId: DOC_1_ID,
    });

    // Zero /v1 REST calls from Portal
    expect(tracker.urls.filter((u) => u.includes("/v1/"))).toEqual([]);
  });

  test("Reader DocumentProjectsCard loads suggestForItem and wires explicit confirm and dismiss over /trpc", async () => {
    const user = userEvent.setup();
    testNavigation.params = { id: DOC_1_ID };
    const addItemsInputs: unknown[] = [];
    const dismissInputs: unknown[] = [];

    const tracker = installTrpcMock((url, init) => {
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            id: DOC_1_ID,
            spaceId: SPACE_ID,
            title: "Raft Leader Election Deep Dive",
            author: "Diego Ongaro",
            kind: "web",
            canonicalUrl: "https://example.com/raft",
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            fetchError: null,
            readingProgress: 0,
            lastReadAt: null,
            metadata: {},
            createdAt: "2026-12-03T08:00:00.000Z",
            updatedAt: "2026-12-03T08:00:00.000Z",
          },
          snapshot: {
            id: "40000000-0000-4000-8000-00000000b311",
            markdownContent: "Raft achieves consensus via leader election.",
            wordCount: 6,
            extractedWith: "readability",
            capturedAt: "2026-12-03T08:00:00.000Z",
          },
          highlights: [],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({
          projects: [
            {
              id: PROJ_1_ID,
              spaceId: SPACE_ID,
              name: "Distributed Consensus",
              descriptionMarkdown: "Raft and Paxos.",
              emailAlias: null,
              status: "active",
              learningPaused: false,
              documentCount: 1,
              highlightCount: 0,
              noteCount: 0,
              syncSeq: 1,
              syncXid: 1,
              createdAt: "2026-12-03T08:00:00.000Z",
              updatedAt: "2026-12-03T08:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/projects.suggestForItem")) {
        return trpcOk({
          target: { kind: "document", documentId: DOC_1_ID },
          suggestions: [SAMPLE_SUGGESTION_1, SAMPLE_SUGGESTION_2],
        });
      }
      if (url.includes("/trpc/projects.addItems")) {
        addItemsInputs.push(readTrpcInput(url, init));
        return trpcOk({
          projectId: PROJ_1_ID,
          addedCount: 1,
          alreadyPresentCount: 0,
        });
      }
      if (url.includes("/trpc/projects.dismissSuggestion")) {
        dismissInputs.push(readTrpcInput(url, init));
        return trpcOk({
          dismissed: true,
          alreadyDismissed: false,
          projectId: PROJ_2_ID,
          target: { kind: "document", documentId: DOC_1_ID },
        });
      }
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ hits: [] });
      }
      if (url.includes("/trpc/learning.listEnrolments")) {
        return trpcOk({ enrolments: [] });
      }
      return trpcOk({});
    });

    const { default: DocumentDetailPage } =
      await import("../app/(portal)/documents/[id]/page");
    render(<DocumentDetailPage />);
    await user.click(
      await screen.findByRole("button", { name: "Show inspector" }),
    );

    await screen.findByText("Suggested Projects");
    await user.click(
      screen.getByRole("button", {
        name: "Add to Project Distributed Consensus",
      }),
    );
    await waitFor(() => {
      expect(addItemsInputs).toHaveLength(1);
    });
    expect(addItemsInputs[0]).toEqual({
      projectId: PROJ_1_ID,
      items: [{ kind: "document", documentId: DOC_1_ID }],
    });

    await user.click(
      screen.getByRole("button", {
        name: "Dismiss Storage Engines suggestion",
      }),
    );
    await waitFor(() => {
      expect(dismissInputs).toHaveLength(1);
    });
    expect(tracker.urls.filter((u) => u.includes("/v1/"))).toEqual([]);
  });

  test("ProjectDetailPage renders ProjectSuggestedInboxCard for active Projects and hides it for archived Projects", async () => {
    const user = userEvent.setup();
    testNavigation.params = { id: PROJ_1_ID };
    const addItemsInputs: unknown[] = [];
    let suggestInboxCalls = 0;

    const tracker = installTrpcMock((url, init) => {
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_ID,
          ownerId: "50000000-0000-4000-8000-00000000b311",
          name: "Pilot",
          inboxSlug: "0123456789",
          plan: "trial",
          createdAt: "2026-12-03T08:00:00.000Z",
        });
      }
      if (url.includes("/trpc/projects.get")) {
        return trpcOk({
          project: {
            id: PROJ_1_ID,
            spaceId: SPACE_ID,
            name: "Distributed Consensus",
            descriptionMarkdown: "Raft and Paxos.",
            emailAlias: null,
            status: "active",
            learningPaused: false,
            documentCount: 0,
            highlightCount: 0,
            noteCount: 0,
            syncSeq: 1,
            syncXid: 1,
            createdAt: "2026-12-03T08:00:00.000Z",
            updatedAt: "2026-12-03T08:00:00.000Z",
          },
          documents: [],
          highlights: [],
          notes: [],
        });
      }
      if (url.includes("/trpc/projects.suggestInboxItems")) {
        suggestInboxCalls += 1;
        return trpcOk({
          items: [
            {
              documentId: DOC_1_ID,
              title: "Raft Leader Election Deep Dive",
              author: "Diego Ongaro",
              canonicalUrl: "https://example.com/raft",
              suggestions: [SAMPLE_SUGGESTION_1],
            },
          ],
        });
      }
      if (url.includes("/trpc/projects.addItems")) {
        addItemsInputs.push(readTrpcInput(url, init));
        return trpcOk({
          projectId: PROJ_1_ID,
          addedCount: 1,
          alreadyPresentCount: 0,
        });
      }
      if (url.includes("/trpc/learning.listEnrolments")) {
        return trpcOk({ enrolments: [] });
      }
      return trpcOk({});
    });

    const { default: ProjectDetailPage } =
      await import("../app/(portal)/projects/[id]/page");
    render(<ProjectDetailPage />);

    await screen.findByText(/Suggested from Inbox \(1\)/i);
    await user.click(
      screen.getByRole("button", {
        name: "Add to Project Distributed Consensus: Raft Leader Election Deep Dive",
      }),
    );
    await waitFor(() => {
      expect(addItemsInputs).toHaveLength(1);
    });
    expect(suggestInboxCalls).toBeGreaterThanOrEqual(1);
    expect(tracker.urls.filter((u) => u.includes("/v1/"))).toEqual([]);

    // Now render archived project and assert zero suggestInboxItems calls and no card
    cleanup();
    testNavigation.params = { id: PROJ_ARCHIVED_ID };
    let archivedSuggestCalls = 0;
    installTrpcMock((url) => {
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_ID,
          ownerId: "50000000-0000-4000-8000-00000000b311",
          name: "Pilot",
          inboxSlug: "0123456789",
          plan: "trial",
          createdAt: "2026-12-03T08:00:00.000Z",
        });
      }
      if (url.includes("/trpc/projects.get")) {
        return trpcOk({
          project: {
            id: PROJ_ARCHIVED_ID,
            spaceId: SPACE_ID,
            name: "Archived Consensus",
            descriptionMarkdown: "Old notes.",
            emailAlias: null,
            status: "archived",
            learningPaused: false,
            documentCount: 0,
            highlightCount: 0,
            noteCount: 0,
            syncSeq: 1,
            syncXid: 1,
            createdAt: "2026-12-03T08:00:00.000Z",
            updatedAt: "2026-12-03T08:00:00.000Z",
          },
          documents: [],
          highlights: [],
          notes: [],
        });
      }
      if (url.includes("/trpc/projects.suggestInboxItems")) {
        archivedSuggestCalls += 1;
        return trpcOk({ items: [] });
      }
      if (url.includes("/trpc/learning.listEnrolments")) {
        return trpcOk({ enrolments: [] });
      }
      return trpcOk({});
    });

    render(<ProjectDetailPage />);
    await screen.findByText("Archived Consensus");
    expect(screen.queryByText(/Suggested from Inbox/i)).toBeNull();
    expect(archivedSuggestCalls).toBe(0);
  });

  test("keeps visible confirm and dismiss labels verbatim inside accessible names in idle and busy states [criterion:BUG-187-1] [control:suggestions-label-a11y-unit]", async () => {
    const {
      formatSuggestionConfirmLabel,
      ProjectSuggestionsStrip,
      ProjectSuggestedInboxCard,
    } = await import("../components/routing/project-suggestions-strip");

    const idInput = (input: {
      readonly busy: boolean;
      readonly projectName: string;
      readonly documentTitle?: string;
    }) => ({ ...input });
    const idOutput = (
      output: ReturnType<typeof formatSuggestionConfirmLabel>,
    ) => ({
      ...output,
    });
    const labelCases = [
      { busy: false, projectName: "Distributed Consensus" },
      { busy: true, projectName: "Distributed Consensus" },
      {
        busy: false,
        projectName: "Distributed Consensus",
        documentTitle: "Raft Leader Election Deep Dive",
      },
      {
        busy: true,
        projectName: "  Distributed Consensus  ",
        documentTitle: "  Raft Leader Election Deep Dive  ",
      },
      { busy: false, projectName: "   " },
    ];
    for (const item of labelCases) {
      const direct = formatSuggestionConfirmLabel(item);
      expect(formatSuggestionConfirmLabel(idInput(item))).toEqual(direct);
      expect(idOutput(direct)).toEqual(direct);
      expect(direct.accessibleName.startsWith(direct.visibleText)).toBe(true);
    }
    expect(
      formatSuggestionConfirmLabel({ busy: false, projectName: "   " }),
    ).toEqual({
      visibleText: "Add to Project",
      accessibleName: "Add to Project",
    });

    const idleView = render(
      <ProjectSuggestionsStrip
        suggestions={[SAMPLE_SUGGESTION_1]}
        onConfirm={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(
      screen.getByRole("group", { name: "Suggested Projects" }),
    ).toBeTruthy();
    const stripConfirmIdle = screen.getByRole("button", {
      name: "Add to Project Distributed Consensus",
    });
    expect(stripConfirmIdle.textContent).toContain("Add to Project");
    const stripDismissIdle = screen.getByRole("button", {
      name: "Dismiss Distributed Consensus suggestion",
    });
    expect(stripDismissIdle.textContent).toContain("Dismiss");
    idleView.unmount();

    const busyView = render(
      <ProjectSuggestionsStrip
        suggestions={[SAMPLE_SUGGESTION_1]}
        busyProjectId={PROJ_1_ID}
        onConfirm={() => {}}
        onDismiss={() => {}}
      />,
    );
    const stripConfirmBusy = screen.getByRole("button", {
      name: "Adding... Distributed Consensus",
    });
    expect(stripConfirmBusy.textContent).toContain("Adding...");
    const stripDismissBusy = screen.getByRole("button", {
      name: "Dismiss Distributed Consensus suggestion",
    });
    expect(stripDismissBusy.textContent).toContain("Dismiss");
    busyView.unmount();

    const addGate = Promise.withResolvers<Response>();
    installTrpcMock((url) => {
      if (url.includes("/trpc/projects.suggestInboxItems")) {
        return trpcOk({
          items: [
            {
              documentId: DOC_1_ID,
              title: "Raft Leader Election Deep Dive",
              author: "Diego Ongaro",
              canonicalUrl: "https://example.com/raft",
              suggestions: [SAMPLE_SUGGESTION_1],
            },
          ],
        });
      }
      if (url.includes("/trpc/projects.addItems")) {
        return addGate.promise;
      }
      return trpcOk({});
    });

    const user = userEvent.setup();
    render(
      <ProjectSuggestedInboxCard
        projectId={PROJ_1_ID}
        projectName="Distributed Consensus"
        projectStatus="active"
        refreshKey={0}
        onAdded={async () => {}}
      />,
    );
    const cardConfirmIdle = await screen.findByRole("button", {
      name: "Add to Project Distributed Consensus: Raft Leader Election Deep Dive",
    });
    expect(cardConfirmIdle.textContent).toContain("Add to Project");
    const cardDismissIdle = screen.getByRole("button", {
      name: "Dismiss Raft Leader Election Deep Dive suggestion",
    });
    expect(cardDismissIdle.textContent).toContain("Dismiss");

    const clickPromise = user.click(cardConfirmIdle);
    const cardConfirmBusy = await screen.findByRole("button", {
      name: "Adding... Distributed Consensus: Raft Leader Election Deep Dive",
    });
    expect(cardConfirmBusy.textContent).toContain("Adding...");
    const cardDismissBusy = screen.getByRole("button", {
      name: "Dismiss Raft Leader Election Deep Dive suggestion",
    });
    expect(cardDismissBusy.textContent).toContain("Dismiss");
    addGate.resolve(
      trpcOk({
        projectId: PROJ_1_ID,
        addedCount: 1,
        alreadyPresentCount: 0,
      }),
    );
    await clickPromise;
  });
});
