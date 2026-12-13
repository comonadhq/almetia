import { afterEach, describe, expect, test } from "bun:test";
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

function makeProjectSummary(index: number) {
  const suffix = String(index).padStart(12, "0");
  return {
    id: `10000000-0000-4000-8000-${suffix}`,
    spaceId: "20000000-0000-4000-8000-000000000001",
    name: `Project ${String(index)}`,
    descriptionMarkdown: "",
    status: "active" as const,
    documentCount: index === 26 ? 1 : 0,
    highlightCount: 0,
    noteCount: 0,
    syncSeq: index,
    syncXid: 1,
    createdAt: "2026-11-30T10:00:00.000Z",
    updatedAt: "2026-11-30T10:00:00.000Z",
  };
}

function makeStandaloneHighlight(
  id: string,
  text: string,
  provenance:
    "unverified" | "verified" | "secondhand" | "disputed" = "verified",
) {
  return {
    id,
    documentId: null,
    text,
    note: null,
    color: null,
    locationStart: null,
    provenance,
    attributedTo: null,
    attributedWork: null,
    attributedUrl: null,
    attributedLocator: null,
    convertedFromDocumentId: null,
    anchor: null,
    isFavorite: false,
    createdAt: "2026-11-30T10:00:00.000Z",
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

afterEach(() => {
  cleanup();
  globalThis.fetch = ORIGINAL_FETCH;
  testNavigation.params = {};
  testNavigation.pathname = "/";
  testNavigation.pushed = [];
  window.history.replaceState(null, "", "/");
});

describe("B07 portal M2 regression guards", () => {
  test("Reader classifies existing Project membership past project 25 without dropping Remove control [control:reader-project-26-membership]", async () => {
    const docId = "30000000-0000-4000-8000-000000000001";
    const projects = Array.from({ length: 30 }, (_, idx) =>
      makeProjectSummary(idx + 1),
    );
    const project26 = projects[25];
    if (project26 === undefined) {
      throw new Error("Expected project 26");
    }

    testNavigation.params = { id: docId };
    testNavigation.pathname = `/documents/${docId}`;

    installFetchMock((url) => {
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            id: docId,
            spaceId: "20000000-0000-4000-8000-000000000001",
            kind: "web",
            title: "Long Project List Reader Doc",
            author: null,
            canonicalUrl: "https://almetia.com/doc",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            createdAt: "2026-11-30T10:00:00.000Z",
            updatedAt: "2026-11-30T10:00:00.000Z",
          },
          snapshot: null,
          highlights: [],
          projectIds: [project26.id],
        });
      }
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: docId, related: [] });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects });
      }
      if (url.includes("/trpc/projects.suggestForItem")) {
        return trpcOk({
          target: { kind: "document", documentId: docId },
          suggestions: [],
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: DocumentReaderPage } =
      await import("../app/(portal)/documents/[id]/page");
    render(<DocumentReaderPage />);

    await screen.findByText("Project 26");
    expect(
      screen.getByRole("button", { name: "Remove from Project 26" }),
    ).toBeTruthy();
  });

  test("Reader retries active Projects when recovering from a transient Document load error [control:reader-retry-reloads-projects]", async () => {
    const user = userEvent.setup();
    const docId = "30000000-0000-4000-8000-000000000003";
    const project1 = makeProjectSummary(1);
    let outage = true;
    let projectsListCalls = 0;

    testNavigation.params = { id: docId };
    testNavigation.pathname = `/documents/${docId}`;

    installFetchMock((url) => {
      if (url.includes("/trpc/projects.list")) {
        projectsListCalls += 1;
      }
      if (outage) {
        return new Response(
          JSON.stringify({
            error: {
              json: {
                message: "Temporary upstream outage",
                code: -32603,
                data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
              },
            },
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            id: docId,
            spaceId: "20000000-0000-4000-8000-000000000001",
            kind: "web",
            title: "Recovered Reader Doc",
            author: null,
            canonicalUrl: "https://almetia.com/recovered",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            createdAt: "2026-11-30T10:00:00.000Z",
            updatedAt: "2026-11-30T10:00:00.000Z",
          },
          snapshot: null,
          highlights: [],
          projectIds: [project1.id],
        });
      }
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: docId, related: [] });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [project1] });
      }
      if (url.includes("/trpc/projects.suggestForItem")) {
        return trpcOk({
          target: { kind: "document", documentId: docId },
          suggestions: [],
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: DocumentReaderPage } =
      await import("../app/(portal)/documents/[id]/page");
    render(<DocumentReaderPage />);

    await screen.findByText("Could not load Document");
    expect(projectsListCalls).toBe(1);

    outage = false;
    await user.click(screen.getByRole("button", { name: "Retry Document" }));

    await screen.findByText("Project 1");
    expect(projectsListCalls).toBe(2);
    expect(
      screen.getByRole("button", { name: "Remove from Project 1" }),
    ).toBeTruthy();
    expect(screen.queryByText(/No active Projects yet/i)).toBeNull();
  });

  test("Retry Document clears stale Project suggestions before retry requests settle [control:reader-retry-clears-stale-suggestions]", async () => {
    const user = userEvent.setup();
    const docId = "30000000-0000-4000-8000-000000000004";
    const project1 = makeProjectSummary(1);
    const project2 = makeProjectSummary(2);
    const initialDoc = createDeferred<Response>();
    const retryProjectsList = createDeferred<Response>();
    let docCalls = 0;
    let projectsListCalls = 0;
    let suggestCalls = 0;
    let dismissCalls = 0;

    testNavigation.params = { id: docId };
    testNavigation.pathname = `/documents/${docId}`;

    const suggestion = {
      projectId: project2.id,
      projectName: project2.name,
      score: 0.91,
      matchMode: "hybrid" as const,
      reasonSnippet: "Matches Project 2 scope.",
      citedSources: [
        {
          kind: "project_description" as const,
          projectId: project2.id,
          projectName: project2.name,
          snippet: "Matches Project 2 scope.",
        },
      ],
    };

    installFetchMock((url) => {
      if (url.includes("/trpc/documents.get")) {
        docCalls += 1;
        if (docCalls === 1) {
          return initialDoc.promise;
        }
        return trpcOk({
          document: {
            id: docId,
            spaceId: "20000000-0000-4000-8000-000000000001",
            kind: "web",
            title: "Retry Suggestion Doc",
            author: null,
            canonicalUrl: "https://almetia.com/retry-suggestion",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            createdAt: "2026-11-30T10:00:00.000Z",
            updatedAt: "2026-11-30T10:00:00.000Z",
          },
          snapshot: null,
          highlights: [],
          projectIds: [project1.id],
          projects: [
            { id: project1.id, name: project1.name, status: "active" },
          ],
        });
      }
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: docId, related: [] });
      }
      if (url.includes("/trpc/projects.list")) {
        projectsListCalls += 1;
        if (projectsListCalls === 1) {
          return trpcOk({ projects: [project1, project2] });
        }
        return retryProjectsList.promise;
      }
      if (url.includes("/trpc/projects.suggestForItem")) {
        suggestCalls += 1;
        return trpcOk({
          target: { kind: "document", documentId: docId },
          suggestions: [suggestion],
        });
      }
      if (url.includes("/trpc/projects.dismissSuggestion")) {
        dismissCalls += 1;
        return trpcOk({
          dismissed: true,
          alreadyDismissed: false,
          projectId: project2.id,
          target: { kind: "document", documentId: docId },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: DocumentReaderPage } =
      await import("../app/(portal)/documents/[id]/page");
    render(<DocumentReaderPage />);

    await waitFor(() => {
      expect(projectsListCalls).toBe(1);
      expect(suggestCalls).toBe(1);
    });

    await act(async () => {
      initialDoc.resolve(
        new Response(
          JSON.stringify({
            error: {
              json: {
                message: "Temporary upstream outage",
                code: -32603,
                data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
              },
            },
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        ),
      );
    });

    await screen.findByText("Could not load Document");
    await user.click(screen.getByRole("button", { name: "Retry Document" }));

    await screen.findByText("Project 1");
    await waitFor(() => {
      expect(projectsListCalls).toBe(2);
      expect(suggestCalls).toBe(2);
    });

    expect(
      screen.queryAllByRole("button", { name: "Dismiss Project 2 suggestion" }),
    ).toHaveLength(0);
    expect(
      screen.queryAllByRole("combobox", { name: "Assign Project" }),
    ).toHaveLength(0);

    await act(async () => {
      retryProjectsList.resolve(trpcOk({ projects: [project1, project2] }));
    });

    const dismissButton = await screen.findByRole("button", {
      name: "Dismiss Project 2 suggestion",
    });
    await user.click(dismissButton);

    await waitFor(() => {
      expect(dismissCalls).toBe(1);
      expect(
        screen.queryByRole("button", { name: "Dismiss Project 2 suggestion" }),
      ).toBeNull();
    });
  });

  test("Reader starts loading active Projects in parallel before documents.get resolves [control:reader-projects-parallel-load]", async () => {
    const docId = "30000000-0000-4000-8000-000000000002";
    const projects = Array.from({ length: 30 }, (_, idx) =>
      makeProjectSummary(idx + 1),
    );
    const project26 = projects[25];
    if (project26 === undefined) {
      throw new Error("Expected project 26");
    }

    const pendingDoc = createDeferred<Response>();
    let projectsListCalls = 0;

    testNavigation.params = { id: docId };
    testNavigation.pathname = `/documents/${docId}`;

    installFetchMock((url) => {
      if (url.includes("/trpc/documents.get")) {
        return pendingDoc.promise;
      }
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: docId, related: [] });
      }
      if (url.includes("/trpc/projects.list")) {
        projectsListCalls += 1;
        return trpcOk({ projects });
      }
      if (url.includes("/trpc/projects.suggestForItem")) {
        return trpcOk({
          target: { kind: "document", documentId: docId },
          suggestions: [],
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: DocumentReaderPage } =
      await import("../app/(portal)/documents/[id]/page");
    render(<DocumentReaderPage />);

    await waitFor(() => {
      expect(projectsListCalls).toBe(1);
    });

    await act(async () => {
      pendingDoc.resolve(
        trpcOk({
          document: {
            id: docId,
            spaceId: "20000000-0000-4000-8000-000000000001",
            kind: "web",
            title: "Parallel Project List Reader Doc",
            author: null,
            canonicalUrl: "https://almetia.com/doc",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            createdAt: "2026-11-30T10:00:00.000Z",
            updatedAt: "2026-11-30T10:00:00.000Z",
          },
          snapshot: null,
          highlights: [],
          projectIds: [project26.id],
        }),
      );
      await Promise.resolve();
    });

    await screen.findByText("Project 26");
    expect(
      screen.getByRole("button", { name: "Remove from Project 26" }),
    ).toBeTruthy();
  });

  test("Search drops pending results when query is cleared and Project filter changes", async () => {
    const user = userEvent.setup();
    const projectA = makeProjectSummary(1);
    const projectB = makeProjectSummary(2);
    let resolveSearch: ((response: Response) => void) | undefined;

    installFetchMock((url) => {
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [projectA, projectB] });
      }
      if (url.includes("/trpc/brain.search")) {
        return new Promise<Response>((resolve) => {
          resolveSearch = resolve;
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: SearchPage } = await import("../app/(portal)/search/page");
    render(<SearchPage />);

    const queryInput = screen.getByRole("textbox", { name: "Search query" });
    await user.type(queryInput, "metis");
    await user.click(screen.getByRole("button", { name: "Search" }));

    await waitFor(() => {
      expect(resolveSearch).toBeDefined();
    });

    await user.clear(queryInput);

    const projectSelect = screen.getByRole("combobox", {
      name: "Project filter",
    });
    await user.click(projectSelect);
    const optionB = await screen.findByRole("option", { name: "Project 2" });
    await user.click(optionB);

    await act(async () => {
      resolveSearch?.(
        trpcOk({
          query: "metis",
          scope: "evergreen",
          hits: [
            {
              chunkId: "chunk-stale-1",
              documentId: null,
              highlightId: null,
              noteId: null,
              title: "Stale Project 1 Hit",
              content: "Should not appear under Project 2.",
              score: 0.9,
              sources: ["fts"],
            },
          ],
        }),
      );
      await Promise.resolve();
    });

    expect(screen.queryByText("Stale Project 1 Hit")).toBeNull();
  });

  test("Highlights drops stale async edit lookup so it cannot replace a later open editor", async () => {
    const user = userEvent.setup();
    const hlA = makeStandaloneHighlight(
      "40000000-0000-4000-8000-000000000001",
      "Older conflicting highlight A",
    );
    const hlB = makeStandaloneHighlight(
      "40000000-0000-4000-8000-000000000002",
      "Visible highlight B",
    );
    let resolveLookupA: ((response: Response) => void) | undefined;
    let listCallCount = 0;

    installFetchMock((url) => {
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/highlights.createStandalone")) {
        return trpcConflict("Duplicate standalone highlight", hlA.id);
      }
      if (url.includes("/trpc/highlights.list")) {
        listCallCount += 1;
        if (listCallCount === 1) {
          return trpcOk({ highlights: [hlB] });
        }
        return new Promise<Response>((resolve) => {
          resolveLookupA = resolve;
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: HighlightsPage } =
      await import("../app/(portal)/highlights/page");
    render(<HighlightsPage />);

    await screen.findByText("Visible highlight B");

    await user.click(screen.getByRole("button", { name: "New highlight" }));
    const captureDialog = await screen.findByRole("dialog", {
      name: "Capture Standalone Highlight",
    });
    await user.type(
      within(captureDialog).getByRole("textbox", { name: "Passage text" }),
      hlA.text,
    );
    await user.click(
      within(captureDialog).getByRole("button", {
        name: "Save Standalone Highlight",
      }),
    );

    const editExistingLink = await within(captureDialog).findByRole("link", {
      name: "Edit existing Highlight",
    });
    await user.click(editExistingLink);

    await waitFor(() => {
      expect(resolveLookupA).toBeDefined();
    });

    await user.click(screen.getByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Edit Standalone Highlight",
    });
    const dialogTextarea = within(dialog).getByRole("textbox", {
      name: "Passage text",
    });
    await user.type(dialogTextarea, " edited");
    expect(dialogTextarea).toHaveProperty(
      "value",
      "Visible highlight B edited",
    );

    await act(async () => {
      resolveLookupA?.(trpcOk({ highlights: [hlA] }));
      await Promise.resolve();
    });

    const afterDialog = screen.getByRole("dialog", {
      name: "Edit Standalone Highlight",
    });
    const afterTextarea = within(afterDialog).getByRole("textbox", {
      name: "Passage text",
    });
    expect(afterTextarea).toHaveProperty("value", "Visible highlight B edited");
  });

  test("Highlights disables capture inputs while saving and never wipes newer text", async () => {
    const user = userEvent.setup();
    let resolveCreate: ((response: Response) => void) | undefined;

    installFetchMock((url) => {
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/highlights.createStandalone")) {
        return new Promise<Response>((resolve) => {
          resolveCreate = resolve;
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: HighlightsPage } =
      await import("../app/(portal)/highlights/page");
    render(<HighlightsPage />);

    await waitFor(() => {
      expect(
        screen.getAllByRole("button", { name: "New highlight" }).length,
      ).toBeGreaterThan(0);
    });
    const newButtons = screen.getAllByRole("button", { name: "New highlight" });
    const headerNewButton = newButtons[0];
    if (headerNewButton === undefined) {
      throw new Error("Expected New highlight button");
    }
    await user.click(headerNewButton);

    const captureDialog = await screen.findByRole("dialog", {
      name: "Capture Standalone Highlight",
    });
    const passageInput = within(captureDialog).getByRole("textbox", {
      name: "Passage text",
    });
    await user.type(passageInput, "Draft A");
    await user.click(
      within(captureDialog).getByRole("button", {
        name: "Save Standalone Highlight",
      }),
    );

    await waitFor(() => {
      expect(resolveCreate).toBeDefined();
    });

    expect(passageInput).toHaveProperty("disabled", true);

    await act(async () => {
      resolveCreate?.(
        trpcOk({
          highlight: makeStandaloneHighlight(
            "40000000-0000-4000-8000-000000000010",
            "Draft A",
            "unverified",
          ),
          deduplicated: false,
          recallCardCreated: false,
        }),
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Capture Standalone Highlight" }),
      ).toBeNull();
    });

    const reopenButton = screen.getAllByRole("button", {
      name: "New highlight",
    })[0];
    if (reopenButton === undefined) {
      throw new Error("Expected New highlight button after close");
    }
    await user.click(reopenButton);
    const reopenedDialog = await screen.findByRole("dialog", {
      name: "Capture Standalone Highlight",
    });
    const reopenedPassage = within(reopenedDialog).getByRole("textbox", {
      name: "Passage text",
    });
    expect(reopenedPassage).toHaveProperty("disabled", false);
    expect(reopenedPassage).toHaveProperty("value", "");
  });

  test("Highlights resolves conflict edit targets directly by highlightId beyond the first 100 rows", async () => {
    const user = userEvent.setup();
    const olderHighlight = makeStandaloneHighlight(
      "40000000-0000-4000-8000-000000000101",
      "Archived passage number 101",
    );
    const newerHighlights = Array.from({ length: 100 }, (_, idx) =>
      makeStandaloneHighlight(
        `40000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
        `Recent passage ${String(idx + 1)}`,
      ),
    );

    const requestedHighlightIds: unknown[] = [];
    installFetchMock((url, init) => {
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/highlights.createStandalone")) {
        return trpcConflict(
          "Duplicate standalone highlight",
          olderHighlight.id,
        );
      }
      if (url.includes("/trpc/highlights.list")) {
        const parsed = readTrpcInput(url, init);
        const targetId =
          typeof parsed === "object" &&
          parsed !== null &&
          "highlightId" in parsed
            ? parsed.highlightId
            : undefined;
        if (targetId !== undefined) {
          requestedHighlightIds.push(targetId);
        }
        if (targetId === olderHighlight.id) {
          return trpcOk({ highlights: [olderHighlight] });
        }
        return trpcOk({ highlights: newerHighlights });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: HighlightsPage } =
      await import("../app/(portal)/highlights/page");
    render(<HighlightsPage />);

    await screen.findByText("Recent passage 1");

    await user.click(screen.getByRole("button", { name: "New highlight" }));
    const captureDialog = await screen.findByRole("dialog", {
      name: "Capture Standalone Highlight",
    });
    const passageInput = within(captureDialog).getByRole("textbox", {
      name: "Passage text",
    });
    await user.click(passageInput);
    await user.paste(olderHighlight.text);
    await user.click(
      within(captureDialog).getByRole("button", {
        name: "Save Standalone Highlight",
      }),
    );
    const editLink = await within(captureDialog).findByRole("link", {
      name: "Edit existing Highlight",
    });
    await user.click(editLink);

    const dialog = await screen.findByRole("dialog", {
      name: "Edit Standalone Highlight",
    });
    expect(requestedHighlightIds).toEqual([olderHighlight.id]);
    expect(
      within(dialog).getByRole("textbox", { name: "Passage text" }),
    ).toHaveProperty("value", "Archived passage number 101");
  });

  test("Highlights consumes ?edit=<id> once so saving or refreshing does not reopen the dialog", async () => {
    const user = userEvent.setup();
    const hlA = makeStandaloneHighlight(
      "40000000-0000-4000-8000-000000000201",
      "Deep-linked passage",
    );
    let currentText = hlA.text;

    window.history.replaceState(null, "", `/highlights?edit=${hlA.id}`);

    installFetchMock((url) => {
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({
          highlights: [{ ...hlA, text: currentText }],
        });
      }
      if (url.includes("/trpc/highlights.updateStandalone")) {
        currentText = "Deep-linked passage updated";
        return trpcOk({
          highlight: { ...hlA, text: currentText },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: HighlightsPage } =
      await import("../app/(portal)/highlights/page");
    render(<HighlightsPage />);

    const dialog = await screen.findByRole("dialog", {
      name: "Edit Standalone Highlight",
    });
    const dialogTextarea = within(dialog).getByRole("textbox", {
      name: "Passage text",
    });
    await user.clear(dialogTextarea);
    await user.type(dialogTextarea, "Deep-linked passage updated");
    await user.click(
      within(dialog).getByRole("button", { name: "Save changes" }),
    );

    await waitFor(() => {
      expect(screen.getByText("Deep-linked passage updated")).toBeTruthy();
    });

    expect(
      screen.queryByRole("dialog", { name: "Edit Standalone Highlight" }),
    ).toBeNull();
  });

  test("EditStandaloneDialog renders an edit recovery link on 409 target_conflict", async () => {
    const user = userEvent.setup();
    const hlA = makeStandaloneHighlight(
      "40000000-0000-4000-8000-000000000301",
      "First standalone passage",
    );
    const hlB = makeStandaloneHighlight(
      "40000000-0000-4000-8000-000000000302",
      "Second standalone passage",
    );

    installFetchMock((url) => {
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [hlA, hlB] });
      }
      if (url.includes("/trpc/highlights.updateStandalone")) {
        return trpcConflict("Conflicting highlight text", hlB.id);
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: HighlightsPage } =
      await import("../app/(portal)/highlights/page");
    render(<HighlightsPage />);

    await screen.findByText("First standalone passage");
    const editButtons = screen.getAllByRole("button", { name: "Edit" });
    const firstEditButton = editButtons[0];
    if (firstEditButton === undefined) {
      throw new Error("Expected first Edit button");
    }
    await user.click(firstEditButton);

    const dialog = await screen.findByRole("dialog", {
      name: "Edit Standalone Highlight",
    });
    const dialogTextarea = within(dialog).getByRole("textbox", {
      name: "Passage text",
    });
    await user.clear(dialogTextarea);
    await user.type(dialogTextarea, hlB.text);
    await user.click(
      within(dialog).getByRole("button", { name: "Save changes" }),
    );

    const recoveryLink = await within(dialog).findByRole("link", {
      name: "Edit existing Highlight",
    });
    expect(recoveryLink.getAttribute("href")).toBe(
      `/highlights?edit=${encodeURIComponent(hlB.id)}`,
    );
    await user.click(recoveryLink);

    const switchedDialog = await screen.findByRole("dialog", {
      name: "Edit Standalone Highlight",
    });
    expect(
      within(switchedDialog).getByRole("textbox", { name: "Passage text" }),
    ).toHaveProperty("value", hlB.text);
  });

  test("Today displays the true dueTotal and totalDueRecall counts from today.summary", async () => {
    const recallEntries = Array.from({ length: 6 }, (_, idx) => ({
      cardId: `50000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
      subject: {
        kind: "highlight" as const,
        highlightId: `51000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
      },
    }));

    installFetchMock((url) => {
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
            totalDueRecall: 12,
            recall: recallEntries,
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

    await waitFor(() => {
      expect(screen.getByText("6 due")).toBeTruthy();
      expect(screen.getByText("6 items ready for review")).toBeTruthy();
      expect(screen.getByText("12 total Recall cards due")).toBeTruthy();
    });
  });

  test("Highlights resets EditStandaloneDialog draft when reopened after Cancel", async () => {
    const user = userEvent.setup();
    const hlA = makeStandaloneHighlight(
      "60000000-0000-4000-8000-000000000001",
      "Saved standalone passage",
    );

    installFetchMock((url) => {
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [hlA] });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: HighlightsPage } =
      await import("../app/(portal)/highlights/page");
    render(<HighlightsPage />);

    await screen.findByText("Saved standalone passage");
    await user.click(screen.getByRole("button", { name: "Edit" }));

    const firstDialog = await screen.findByRole("dialog", {
      name: "Edit Standalone Highlight",
    });
    const firstTextarea = within(firstDialog).getByRole("textbox", {
      name: "Passage text",
    });
    await user.clear(firstTextarea);
    await user.type(firstTextarea, "Canceled draft text");
    await user.click(
      within(firstDialog).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Edit Standalone Highlight" }),
      ).toBeNull();
    });

    await user.click(screen.getByRole("button", { name: "Edit" }));
    const reopenedDialog = await screen.findByRole("dialog", {
      name: "Edit Standalone Highlight",
    });
    expect(
      within(reopenedDialog).getByRole("textbox", { name: "Passage text" }),
    ).toHaveProperty("value", "Saved standalone passage");
  });

  test("Highlights prevents a late Highlight save from closing another open editor", async () => {
    const user = userEvent.setup();
    const hlA = makeStandaloneHighlight(
      "61000000-0000-4000-8000-000000000001",
      "Passage Alpha",
    );
    const hlB = makeStandaloneHighlight(
      "61000000-0000-4000-8000-000000000002",
      "Passage Beta",
    );
    const pendingSaveA = createDeferred<Response>();

    let refreshCount = 0;
    installFetchMock((url) => {
      if (url.includes("/trpc/highlights.list")) {
        refreshCount += 1;
        return trpcOk({ highlights: [hlA, hlB] });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/highlights.updateStandalone")) {
        return pendingSaveA.promise;
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: HighlightsPage } =
      await import("../app/(portal)/highlights/page");
    render(<HighlightsPage />);

    await screen.findByText("Passage Alpha");
    const editButtons = screen.getAllByRole("button", { name: "Edit" });
    const editA = editButtons[0];
    const editB = editButtons[1];
    if (editA === undefined || editB === undefined) {
      throw new Error("Expected both Edit buttons");
    }

    await user.click(editA);
    const dialogA = await screen.findByRole("dialog", {
      name: "Edit Standalone Highlight",
    });
    await user.click(
      within(dialogA).getByRole("button", { name: "Save changes" }),
    );
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Edit Standalone Highlight" }),
      ).toBeNull();
    });

    await user.click(editB);
    const dialogB = await screen.findByRole("dialog", {
      name: "Edit Standalone Highlight",
    });
    const textareaB = within(dialogB).getByRole("textbox", {
      name: "Passage text",
    });
    await user.clear(textareaB);
    await user.type(textareaB, "Unsaved B draft");

    const beforeResolveRefreshCount = refreshCount;
    await act(async () => {
      pendingSaveA.resolve(trpcOk({ highlight: hlA }));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshCount).toBeGreaterThan(beforeResolveRefreshCount);
    });
    const activeDialog = screen.getByRole("dialog", {
      name: "Edit Standalone Highlight",
    });
    expect(
      within(activeDialog).getByRole("textbox", { name: "Passage text" }),
    ).toHaveProperty("value", "Unsaved B draft");
  });

  test("Reader displays assigned Projects outside the first 100 active Projects", async () => {
    const docId = "30000000-0000-4000-8000-000000000101";
    const topHundredProjects = Array.from({ length: 100 }, (_, idx) =>
      makeProjectSummary(idx + 1),
    );
    const project101 = makeProjectSummary(101);
    testNavigation.params = { id: docId };

    installFetchMock((url) => {
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            id: docId,
            spaceId: "20000000-0000-4000-8000-000000000001",
            kind: "web",
            title: "Project 101 Document",
            author: null,
            canonicalUrl: "https://example.com/project-101",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            fetchError: null,
            fetchAttempts: 1,
            aiSummary: null,
            createdAt: "2026-11-30T10:00:00.000Z",
            updatedAt: "2026-11-30T10:00:00.000Z",
          },
          snapshot: null,
          highlights: [],
          projectIds: [project101.id],
          projects: [
            {
              id: project101.id,
              name: project101.name,
              status: project101.status,
            },
          ],
        });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: topHundredProjects });
      }
      if (url.includes("/trpc/projects.suggestForItem")) {
        return trpcOk({
          target: { kind: "document", documentId: docId },
          suggestions: [],
        });
      }
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: docId, related: [] });
      }
      if (url.includes("/trpc/ghostreader.related")) {
        return trpcOk({ related: [] });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: DocumentReaderPage } =
      await import("../app/(portal)/documents/[id]/page");
    render(<DocumentReaderPage />);

    await screen.findByText("Project 101");
    const removeButton = screen.getByRole("button", {
      name: "Remove from Project 101",
    });
    expect(removeButton).toBeTruthy();
    expect(screen.getByRole("link", { name: "Project 101" })).toBeTruthy();
    expect(screen.queryByText("Not assigned to any Project yet.")).toBeNull();
  });

  test("Projects locks CreateProjectDialog fields during save and preserves a reopened draft", async () => {
    const user = userEvent.setup();
    const pendingCreate = createDeferred<Response>();
    const createdProject = makeProjectSummary(1);

    installFetchMock((url) => {
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/projects.create")) {
        return pendingCreate.promise;
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: ProjectsPage } =
      await import("../app/(portal)/projects/page");
    render(<ProjectsPage />);

    const newButtons = await screen.findAllByRole("button", {
      name: "New Project",
    });
    const headerNewButton = newButtons[0];
    if (headerNewButton === undefined) {
      throw new Error("Expected New Project button");
    }
    await user.click(headerNewButton);

    const dialogA = await screen.findByRole("dialog", { name: "New Project" });
    const nameInputA = within(dialogA).getByRole("textbox", {
      name: "Project name",
    });
    const descriptionInputA = within(dialogA).getByRole("textbox", {
      name: "Description",
    });
    await user.type(nameInputA, "Project Alpha");
    await user.click(
      within(dialogA).getByRole("button", { name: "Create Project" }),
    );

    expect(nameInputA).toHaveProperty("disabled", true);
    expect(descriptionInputA.getAttribute("aria-disabled")).toBe("true");
    expect(descriptionInputA.getAttribute("contenteditable")).toBe("false");

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "New Project" })).toBeNull();
    });

    const reopenButtons = screen.getAllByRole("button", {
      name: "New Project",
    });
    const reopenButton = reopenButtons[0];
    if (reopenButton === undefined) {
      throw new Error("Expected New Project button");
    }
    await user.click(reopenButton);
    const dialogB = await screen.findByRole("dialog", { name: "New Project" });
    const nameInputB = within(dialogB).getByRole("textbox", {
      name: "Project name",
    });
    await user.type(nameInputB, "Project Beta");

    await act(async () => {
      pendingCreate.resolve(trpcOk({ project: createdProject }));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "New Project" })).toBeTruthy();
    });
    expect(
      within(screen.getByRole("dialog", { name: "New Project" })).getByRole(
        "textbox",
        { name: "Project name" },
      ),
    ).toHaveProperty("value", "Project Beta");
  });

  test("Project detail locks EditProjectDialog fields during save, resets after Cancel, and preserves a reopened draft", async () => {
    const user = userEvent.setup();
    const project = makeProjectSummary(1);
    const pendingUpdate = createDeferred<Response>();
    let updateResolved = false;
    testNavigation.params = { id: project.id };

    installFetchMock((url) => {
      if (url.includes("/trpc/projects.get")) {
        return trpcOk({
          project: updateResolved
            ? {
                ...project,
                name: "Saved Name A",
                updatedAt: "2026-11-30T11:00:00.000Z",
              }
            : project,
          documents: [],
          highlights: [],
          notes: [],
        });
      }
      if (url.includes("/trpc/projects.update")) {
        return pendingUpdate.promise;
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: ProjectDetailPage } =
      await import("../app/(portal)/projects/[id]/page");
    render(<ProjectDetailPage />);

    await screen.findByRole("heading", { name: "Project 1" });
    await user.click(screen.getByRole("button", { name: "Edit" }));
    const cancelDialog = await screen.findByRole("dialog", {
      name: "Edit Project",
    });
    const cancelInput = within(cancelDialog).getByRole("textbox", {
      name: "Project name",
    });
    await user.clear(cancelInput);
    await user.type(cancelInput, "Canceled Project Name");
    await user.click(
      within(cancelDialog).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Edit Project" })).toBeNull();
    });

    await user.click(screen.getByRole("button", { name: "Edit" }));
    const dialogA = await screen.findByRole("dialog", { name: "Edit Project" });
    const nameInputA = within(dialogA).getByRole("textbox", {
      name: "Project name",
    });
    expect(nameInputA).toHaveProperty("value", "Project 1");

    await user.clear(nameInputA);
    await user.type(nameInputA, "Saved Name A");
    await user.click(
      within(dialogA).getByRole("button", { name: "Save changes" }),
    );
    expect(nameInputA).toHaveProperty("disabled", true);
    const editDescription = within(dialogA).getByRole("textbox", {
      name: "Description",
    });
    expect(editDescription.getAttribute("aria-disabled")).toBe("true");
    expect(editDescription.getAttribute("contenteditable")).toBe("false");

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Edit Project" })).toBeNull();
    });

    await user.click(screen.getByRole("button", { name: "Edit" }));
    const dialogB = await screen.findByRole("dialog", { name: "Edit Project" });
    const nameInputB = within(dialogB).getByRole("textbox", {
      name: "Project name",
    });
    await user.clear(nameInputB);
    await user.type(nameInputB, "Draft Name B");

    updateResolved = true;
    await act(async () => {
      pendingUpdate.resolve(
        trpcOk({
          project: {
            ...project,
            name: "Saved Name A",
            updatedAt: "2026-11-30T11:00:00.000Z",
          },
        }),
      );
      await Promise.resolve();
    });

    await screen.findByRole("heading", { name: "Saved Name A" });
    const activeDialog = screen.getByRole("dialog", { name: "Edit Project" });
    expect(
      within(activeDialog).getByRole("textbox", { name: "Project name" }),
    ).toHaveProperty("value", "Draft Name B");
  });

  test("Project detail keeps a reopened EditProjectDialog draft when background refresh fails", async () => {
    const user = userEvent.setup();
    const project = makeProjectSummary(2);
    const pendingUpdate = createDeferred<Response>();
    let getCalls = 0;
    testNavigation.params = { id: project.id };

    installFetchMock((url) => {
      if (url.includes("/trpc/projects.get")) {
        getCalls += 1;
        if (getCalls > 1) {
          return new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Transient background outage",
                  code: -32603,
                  data: { httpStatus: 500 },
                },
              },
            }),
            {
              status: 500,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return trpcOk({
          project,
          documents: [],
          highlights: [],
          notes: [],
        });
      }
      if (url.includes("/trpc/projects.update")) {
        return pendingUpdate.promise;
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: ProjectDetailPage } =
      await import("../app/(portal)/projects/[id]/page");
    render(<ProjectDetailPage />);

    await screen.findByRole("heading", { name: "Project 2" });
    await user.click(screen.getByRole("button", { name: "Edit" }));
    const dialogA = await screen.findByRole("dialog", { name: "Edit Project" });
    const nameInputA = within(dialogA).getByRole("textbox", {
      name: "Project name",
    });
    await user.clear(nameInputA);
    await user.type(nameInputA, "Saved Name A");
    await user.click(
      within(dialogA).getByRole("button", { name: "Save changes" }),
    );

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Edit Project" })).toBeNull();
    });

    await user.click(screen.getByRole("button", { name: "Edit" }));
    const dialogB = await screen.findByRole("dialog", { name: "Edit Project" });
    const nameInputB = within(dialogB).getByRole("textbox", {
      name: "Project name",
    });
    await user.clear(nameInputB);
    await user.type(nameInputB, "Draft Name B");

    await act(async () => {
      pendingUpdate.resolve(
        trpcOk({
          project: {
            ...project,
            name: "Saved Name A",
            updatedAt: "2026-11-30T11:00:00.000Z",
          },
        }),
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(getCalls).toBeGreaterThan(1);
    });
    const activeDialog = screen.getByRole("dialog", { name: "Edit Project" });
    expect(
      within(activeDialog).getByRole("textbox", { name: "Project name" }),
    ).toHaveProperty("value", "Draft Name B");
  });
});
