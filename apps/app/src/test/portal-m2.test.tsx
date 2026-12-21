import { afterEach, describe, expect, test } from "bun:test";
import {
  decodeHighlightListCursor,
  encodeHighlightListCursor,
  encodeLibrarySearchCursor,
  type ListHighlightsInput,
  ListHighlightsInputSchema,
} from "@almetia/schemas";
import { HighlightItemSchema, type HighlightListResponse } from "../lib/api";
import {
  act,
  cleanup,
  readTrpcInput,
  render,
  screen,
  testNavigation,
  trpcConflict,
  trpcOk,
  openReaderAction,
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

function makeConflictLibrary() {
  const olderHighlight = makeStandaloneHighlight(
    "40000000-0000-4000-8000-000000000101",
    "Archived passage number 101",
  );
  const newerHighlights = Array.from({ length: 100 }, (_, idx) => ({
    ...makeStandaloneHighlight(
      `40000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
      `Recent passage ${String(idx + 1)}`,
    ),
    createdAt: new Date(
      Date.parse(olderHighlight.createdAt) + (100 - idx) * 1000,
    ).toISOString(),
  }));
  const savedHighlights = HighlightItemSchema.array().parse([
    ...newerHighlights,
    olderHighlight,
  ]);

  function conflictPage(input: ListHighlightsInput): HighlightListResponse {
    const matches =
      input.highlightId === undefined
        ? savedHighlights
        : savedHighlights.filter((item) => item.id === input.highlightId);
    const highlights = matches.slice(0, input.limit);
    const last = highlights.at(-1);
    return {
      highlights,
      nextCursor:
        last !== undefined && matches.length > input.limit
          ? encodeHighlightListCursor(last)
          : null,
    };
  }

  return { olderHighlight, conflictPage };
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
  testNavigation.searchParams = new URLSearchParams();
  window.history.replaceState(null, "", "/");
});

function inputValue(element: HTMLElement): string {
  if (!(element instanceof HTMLInputElement)) {
    throw new Error("Expected an input element");
  }
  return element.value;
}

interface PendingSearch {
  readonly input: unknown;
  readonly signal: AbortSignal | null;
  readonly respond: (response: Response) => void;
}

function installSearchFetch(projects: readonly unknown[]): PendingSearch[] {
  const searches: PendingSearch[] = [];
  installFetchMock((url, init) => {
    if (url.includes("/trpc/projects.list")) {
      return trpcOk({ projects });
    }
    if (url.includes("/trpc/library.search")) {
      const signal = init?.signal ?? null;
      return new Promise<Response>((resolve, reject) => {
        signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
        searches.push({
          input: readTrpcInput(url, init),
          signal,
          respond: resolve,
        });
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  return searches;
}

function documentHit(id: string, title: string, snippet: string) {
  return {
    kind: "document" as const,
    id,
    title,
    snippet,
    snippetMasked: false,
    matchedIn: ["title" as const],
    sources: ["fts" as const],
    score: 0.5,
    appUrl: `https://app.almetia.com/documents/${id}`,
    citation: {
      kind: "document" as const,
      documentId: id,
      title,
      author: null,
      canonicalUrl: null,
      projectIds: [],
    },
  };
}

function noteHit(id: string, snippet: string) {
  return {
    kind: "note" as const,
    id,
    title: null,
    snippet,
    snippetMasked: true,
    matchedIn: ["note" as const],
    sources: ["vector" as const],
    score: 0.4,
    appUrl: `https://app.almetia.com/notes/${id}`,
    citation: {
      kind: "note" as const,
      noteId: id,
      title: null,
      slug: null,
      projectIds: [],
    },
  };
}

function searchOutput(
  query: string,
  hits: readonly unknown[],
  options: {
    readonly requestedMode?: "hybrid" | "lexical";
    readonly effectiveMode?: "hybrid" | "lexical";
    readonly nextCursor?: string | null;
  } = {},
) {
  return {
    query,
    requestedMode: options.requestedMode ?? "hybrid",
    effectiveMode: options.effectiveMode ?? "hybrid",
    hits,
    nextCursor: options.nextCursor ?? null,
  };
}

function searchCursor(id: string): string {
  return encodeLibrarySearchCursor({
    version: 1,
    fingerprint: "fp",
    effectiveMode: "hybrid",
    score: 0.5,
    kind: "document",
    id,
  });
}

async function respondTo(search: PendingSearch | undefined, body: unknown) {
  await act(async () => {
    search?.respond(trpcOk(body));
    await Promise.resolve();
  });
}

const DEFAULT_SEARCH_INPUT = {
  mode: "hybrid",
  readingStatuses: ["inbox", "later", "archived"],
  limit: 20,
};

describe("B07 portal M2 regression guards", () => {
  test("a saved passage keeps its Project links and adds a direct membership without enrolling [control:passage-project]", async () => {
    const user = userEvent.setup();
    const { default: HighlightDetailPage } =
      await import("../app/(portal)/highlights/[id]/page");
    const item = makeStandaloneHighlight(
      "40000000-0000-4000-8000-000000000021",
      "Project passage",
    );
    const first = makeProjectSummary(1);
    const later = makeProjectSummary(101);
    testNavigation.params = { id: item.id };
    const writes: unknown[] = [];
    const offsets: unknown[] = [];
    installFetchMock((url, init) => {
      if (url.includes("/trpc/highlights.list"))
        return trpcOk({
          highlights: [
            {
              ...item,
              note: "My *annotation*",
              citation: { projectIds: [later.id] },
            },
          ],
        });
      if (url.includes("/trpc/projects.list")) {
        const request = readTrpcInput(url, init);
        offsets.push(request);
        if (offsets.length === 1)
          return trpcOk({ projects: [first], nextOffset: 100 });
        return trpcOk({ projects: [later], nextOffset: null });
      }
      if (init?.method === "POST") writes.push(readTrpcInput(url, init));
      if (url.includes("/trpc/projects.addItems"))
        return trpcOk({
          projectId: first.id,
          addedCount: 1,
          alreadyPresentCount: 0,
        });
      return trpcOk({ backlinks: [] });
    });
    render(<HighlightDetailPage />);
    const notes = await screen.findByRole("region", {
      name: "Evergreen Notes",
    });
    await within(notes).findByRole("button", { name: "Add note" });
    expect(
      (await screen.findByRole("link", { name: later.name })).getAttribute(
        "href",
      ),
    ).toBe(`/projects/${later.id}`);
    expect(screen.getByText("annotation").tagName).toBe("EM");
    expect(
      screen.getByRole("link", { name: "Edit" }).getAttribute("href"),
    ).toBe(`/highlights?edit=${item.id}`);
    expect(offsets).toEqual([
      { status: "active", limit: 100, offset: 0 },
      { status: "active", limit: 100, offset: 100 },
    ]);
    await user.click(screen.getByRole("button", { name: "Add to Project" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Add Highlight to Project",
    });
    expect(writes).toEqual([]);
    await user.click(
      within(dialog).getByRole("button", { name: "Add to Project" }),
    );
    expect(
      (await screen.findByRole("link", { name: first.name })).getAttribute(
        "href",
      ),
    ).toBe(`/projects/${first.id}`);
    expect(writes).toEqual([
      {
        projectId: first.id,
        items: [{ kind: "highlight", highlightId: item.id }],
      },
    ]);
  });

  test.each([false, true])(
    "search restores the second of two passages with one parent or none, standalone %s [control:passage-search]",
    async (standalone) => {
      const { default: SearchPage } =
        await import("../app/(portal)/search/page");
      const { ReaderReturnProvider } =
        await import("../components/reader/reader-return");
      const first = "40000000-0000-4000-8000-000000000031";
      const second = "40000000-0000-4000-8000-000000000032";
      const parent = standalone ? null : "30000000-0000-4000-8000-000000000033";
      const hits = [first, second].map((id, index) => ({
        kind: "highlight",
        id,
        title: "One source",
        snippet: `<mark>map</mark> number ${index + 1}`,
        snippetMasked: false,
        matchedIn: ["highlight"],
        sources: ["fts"],
        score: 1,
        appUrl: `https://app.almetia.com/highlights/${id}`,
        citation: {
          kind: "highlight",
          highlightId: id,
          documentId: parent,
          documentTitle: null,
          documentAuthor: null,
          canonicalUrl: null,
          locationStart: null,
          locationEnd: null,
          chapter: null,
          anchor: null,
          provenance: null,
          attributedTo: null,
          attributedWork: null,
          attributedUrl: null,
          attributedLocator: null,
          projectIds: [],
        },
      }));
      const response = searchOutput("map", [
        ...hits,
        { ...documentHit(first, "Former title", "Removed text"), appUrl: null },
      ]);
      const requests = installSearchFetch([]);
      testNavigation.pathname = "/search";
      testNavigation.searchParams = new URLSearchParams({ q: "map" });
      const results = (
        <ReaderReturnProvider>
          <SearchPage />
        </ReaderReturnProvider>
      );
      const view = render(results);
      await waitFor(() => expect(requests).toHaveLength(1));
      await respondTo(requests[0], response);
      const link = await screen.findByRole("link", {
        name: /One source.*map number 2/,
      });
      expect(screen.queryByText("Former title")).toBeNull();
      expect(
        screen.getByText("This result is no longer available."),
      ).toBeTruthy();
      const target = standalone
        ? `/highlights/${second}`
        : `/documents/${parent}`;
      const prefix = standalone ? "?" : `?highlight=${second}&`;
      expect(link.getAttribute("href")).toBe(
        `${target}${prefix}from=%2Fsearch%3Fq%3Dmap`,
      );
      link.addEventListener("click", (event) => event.preventDefault());
      await userEvent.setup().click(link);
      testNavigation.pathname = target;
      view.rerender(<ReaderReturnProvider>Passage</ReaderReturnProvider>);
      testNavigation.pathname = "/search";
      view.rerender(results);
      await waitFor(() => expect(requests).toHaveLength(2));
      await respondTo(requests[1], response);
      expect(document.activeElement).toBe(
        await screen.findByRole("link", { name: /One source.*map number 2/ }),
      );
    },
  );

  test.each([false, true])(
    "Reader returns to the selected Document on a later page when the first page grows %s [control:reader-paged-return]",
    async (grew) => {
      const { default: SearchPage } =
        await import("../app/(portal)/search/page");
      const { ReaderReturnProvider } =
        await import("../components/reader/reader-return");
      const id = "20000000-0000-4000-8000-000000000001";
      const first = "20000000-0000-4000-8000-000000000002";
      const cursor = searchCursor(first);
      const searches = installSearchFetch([]);
      const user = userEvent.setup();
      testNavigation.pathname = "/search";
      testNavigation.searchParams = new URLSearchParams({ q: "metis" });
      const page = (
        <ReaderReturnProvider>
          <SearchPage />
        </ReaderReturnProvider>
      );
      const view = render(page);
      const firstPage = searchOutput("metis", [noteHit(first, "metis")], {
        nextCursor: cursor,
      });
      const secondPage = searchOutput("metis", [
        documentHit(id, "Last Document", "metis"),
      ]);
      await waitFor(() => expect(searches).toHaveLength(1));
      await respondTo(searches[0], firstPage);
      await user.click(
        await screen.findByRole("button", { name: "Load more" }),
      );
      await waitFor(() => expect(searches).toHaveLength(2));
      await respondTo(searches[1], secondPage);
      const link = await screen.findByRole("link", { name: "Last Document" });
      link.addEventListener("click", (event) => event.preventDefault());
      await user.click(link);
      testNavigation.pathname = `/documents/${id}`;
      view.rerender(<ReaderReturnProvider>Reader</ReaderReturnProvider>);
      testNavigation.pathname = "/search";
      view.rerender(page);
      await waitFor(() => expect(searches).toHaveLength(3));
      const expanded = searchOutput(
        "metis",
        [
          noteHit(first, "metis"),
          documentHit(
            "20000000-0000-4000-8000-000000000003",
            "New Document",
            "metis",
          ),
        ],
        { nextCursor: cursor },
      );
      await respondTo(searches[2], grew ? expanded : firstPage);
      await waitFor(() => expect(searches).toHaveLength(4));
      expect(searches[3]?.input).toEqual({
        ...DEFAULT_SEARCH_INPUT,
        query: "metis",
        cursor,
      });
      await respondTo(searches[3], secondPage);
      const restored = await screen.findByRole("link", {
        name: "Last Document",
      });
      expect(document.activeElement === restored).toBe(true);
    },
  );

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

    await openReaderAction("Projects");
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

    await openReaderAction("Projects");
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

    await openReaderAction("Projects");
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

    await openReaderAction("Projects");
    await screen.findByText("Project 26");
    expect(
      screen.getByRole("button", { name: "Remove from Project 26" }),
    ).toBeTruthy();
  });

  test("Search aborts and drops a pending result when the Project filter changes [control:search-stale-filter]", async () => {
    const user = userEvent.setup();
    const projectA = makeProjectSummary(1);
    const projectB = makeProjectSummary(2);
    const searches = installSearchFetch([projectA, projectB]);

    const { default: SearchPage } = await import("../app/(portal)/search/page");
    render(<SearchPage />);

    const queryInput = screen.getByRole("textbox", { name: "Search query" });
    await user.type(queryInput, "metis");
    await user.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(searches).toHaveLength(1));
    expect(window.location.pathname + window.location.search).toBe(
      "/search?q=metis",
    );
    expect(testNavigation.pushed).toEqual([]);

    await user.click(screen.getByRole("combobox", { name: "Project filter" }));
    await user.click(await screen.findByRole("option", { name: "Project 2" }));
    await waitFor(() => expect(searches).toHaveLength(2));
    expect(searches[0]?.signal?.aborted).toBe(true);
    expect(searches[1]?.input).toEqual({
      query: "metis",
      ...DEFAULT_SEARCH_INPUT,
      projectIds: [projectB.id],
    });

    await respondTo(
      searches[0],
      searchOutput("metis", [
        documentHit(
          "30000000-0000-4000-8000-000000000101",
          "Stale Project 1 Hit",
          "Should not appear under Project 2.",
        ),
      ]),
    );
    expect(screen.queryByText("Stale Project 1 Hit")).toBeNull();

    await respondTo(
      searches[1],
      searchOutput("metis", [
        documentHit(
          "30000000-0000-4000-8000-000000000102",
          "Project 2 Hit",
          "Fresh <mark>metis</mark> passage.",
        ),
      ]),
    );
    await screen.findByText("Project 2 Hit");
    expect(screen.queryByText("Stale Project 1 Hit")).toBeNull();
  });

  test("Search hydrates ?q= from the URL, follows Back and Forward without stale overwrites, and submits without duplicate fetches [criterion:LIB-SEARCH-UX-1] [control:search-url-history]", async () => {
    const user = userEvent.setup();
    const searches = installSearchFetch([]);
    testNavigation.searchParams = new URLSearchParams("q=spacing");

    const { default: SearchPage } = await import("../app/(portal)/search/page");
    const view = render(<SearchPage />);

    const queryInput = screen.getByRole("textbox", { name: "Search query" });
    expect(inputValue(queryInput)).toBe("spacing");
    await waitFor(() => expect(searches).toHaveLength(1));
    expect(searches[0]?.input).toEqual({
      query: "spacing",
      ...DEFAULT_SEARCH_INPUT,
    });
    await respondTo(
      searches[0],
      searchOutput("spacing", [
        documentHit(
          "30000000-0000-4000-8000-000000000201",
          "Spacing Doc",
          "The <mark>spacing</mark> effect &lt;mark&gt;raw&lt;/mark&gt; &lt;foo&gt; &amp; &amp;lt; <script>alert(1)</script> <img src=x onerror=alert(2)>",
        ),
        noteHit(
          "50000000-0000-4000-8000-000000000201",
          "Notes on <mark>spaced</mark> recall",
        ),
      ]),
    );

    const results = await screen.findByRole("list", { name: "Search results" });
    const docLink = within(results).getByRole("link", { name: "Spacing Doc" });
    expect(docLink.getAttribute("href")).toBe(
      "/documents/30000000-0000-4000-8000-000000000201?from=%2Fsearch%3Fq%3Dspacing",
    );
    const noteLink = within(results).getByRole("link", {
      name: "Notes on spaced recall",
    });
    expect(noteLink.getAttribute("href")).toBe(
      "/notes/50000000-0000-4000-8000-000000000201",
    );
    expect(
      Array.from(results.querySelectorAll("mark"), (mark) => mark.textContent),
    ).toEqual(["spacing", "spaced"]);
    expect(results.querySelectorAll("script, img")).toHaveLength(0);
    expect(results.textContent).toContain(
      "<mark>raw</mark> <foo> & &lt; <script>alert(1)</script> <img src=x onerror=alert(2)>",
    );
    expect(within(results).getByText("Document")).toBeTruthy();
    expect(within(results).getByText("Note")).toBeTruthy();
    expect(within(results).getByText("Exact")).toBeTruthy();
    expect(within(results).getByText("Semantic")).toBeTruthy();
    expect(within(results).getByText("Matched in Title")).toBeTruthy();
    expect(within(results).getByText("Source text hidden")).toBeTruthy();

    testNavigation.searchParams = new URLSearchParams("q=recall");
    view.rerender(<SearchPage />);
    expect(inputValue(queryInput)).toBe("recall");
    await waitFor(() => expect(searches).toHaveLength(2));
    expect(searches[1]?.input).toEqual({
      query: "recall",
      ...DEFAULT_SEARCH_INPUT,
    });

    testNavigation.searchParams = new URLSearchParams("q=spacing");
    view.rerender(<SearchPage />);
    expect(inputValue(queryInput)).toBe("spacing");
    await waitFor(() => expect(searches).toHaveLength(3));
    expect(searches[1]?.signal?.aborted).toBe(true);

    await respondTo(
      searches[1],
      searchOutput("recall", [
        documentHit(
          "30000000-0000-4000-8000-000000000202",
          "Stale Recall Doc",
          "stale",
        ),
      ]),
    );
    await respondTo(
      searches[2],
      searchOutput("spacing", [
        documentHit(
          "30000000-0000-4000-8000-000000000203",
          "Fresh Spacing Doc",
          "fresh",
        ),
      ]),
    );
    await screen.findByText("Fresh Spacing Doc");
    expect(screen.queryByText("Stale Recall Doc")).toBeNull();
    expect(testNavigation.pushed).toEqual([]);

    await user.clear(queryInput);
    await user.type(queryInput, " metis ");
    await user.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(searches).toHaveLength(4));
    expect(searches[3]?.input).toEqual({
      query: "metis",
      ...DEFAULT_SEARCH_INPUT,
    });
    expect(window.location.pathname + window.location.search).toBe(
      "/search?q=metis",
    );
    expect(testNavigation.pushed).toEqual([]);

    testNavigation.searchParams = new URLSearchParams("q=metis");
    view.rerender(<SearchPage />);
    await respondTo(searches[3], searchOutput("metis", []));
    await screen.findByText("No matching results");
    expect(searches).toHaveLength(4);
  });

  test("Search combines type, mode, Project, reading, and Brain filters, shows the degraded-mode notice, and pages with deduplicated Load more [control:search-filters-paging]", async () => {
    const user = userEvent.setup();
    const projectA = makeProjectSummary(1);
    const projectB = makeProjectSummary(2);
    const searches = installSearchFetch([projectA, projectB]);
    testNavigation.searchParams = new URLSearchParams("q=metis");

    const { default: SearchPage } = await import("../app/(portal)/search/page");
    render(<SearchPage />);
    await waitFor(() => expect(searches).toHaveLength(1));
    await respondTo(
      searches[0],
      searchOutput("metis", [], {
        requestedMode: "hybrid",
        effectiveMode: "lexical",
      }),
    );
    await screen.findByText(
      "Semantic search is unavailable right now. Showing exact matches only.",
    );

    await user.click(screen.getByRole("button", { name: "Documents" }));
    await user.click(screen.getByRole("button", { name: "Notes" }));
    await user.click(screen.getByRole("radio", { name: "Exact" }));
    await user.click(screen.getByRole("combobox", { name: "Project filter" }));
    await user.click(await screen.findByRole("option", { name: "Project 2" }));
    await user.click(screen.getByRole("combobox", { name: "Reading status" }));
    await user.click(
      await screen.findByRole("option", { name: "Include Discarded" }),
    );
    await user.click(screen.getByRole("combobox", { name: "Brain status" }));
    await user.click(await screen.findByRole("option", { name: "Evergreen" }));

    const filtered = searches.at(-1);
    expect(filtered?.input).toEqual({
      query: "metis",
      mode: "lexical",
      readingStatuses: ["inbox", "later", "archived", "discarded"],
      limit: 20,
      types: ["document", "note"],
      projectIds: [projectB.id],
      brainStatuses: ["evergreen"],
    });
    for (const earlier of searches.slice(0, -1)) {
      if (earlier !== searches[0]) {
        expect(earlier.signal?.aborted).toBe(true);
      }
    }

    const firstId = "30000000-0000-4000-8000-000000000301";
    const secondId = "30000000-0000-4000-8000-000000000302";
    const thirdId = "30000000-0000-4000-8000-000000000303";
    const cursorOne = searchCursor(firstId);
    await respondTo(
      filtered,
      searchOutput("metis", [documentHit(firstId, "Page One Doc", "one")], {
        requestedMode: "lexical",
        effectiveMode: "lexical",
        nextCursor: cursorOne,
      }),
    );
    await screen.findByText("Page One Doc");
    expect(
      screen.queryByText(
        "Semantic search is unavailable right now. Showing exact matches only.",
      ),
    ).toBeNull();

    const searchCount = searches.length;
    await user.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(searches).toHaveLength(searchCount + 1));
    const pageTwo = searches.at(-1);
    expect(pageTwo?.input).toEqual({
      query: "metis",
      mode: "lexical",
      readingStatuses: ["inbox", "later", "archived", "discarded"],
      limit: 20,
      types: ["document", "note"],
      projectIds: [projectB.id],
      brainStatuses: ["evergreen"],
      cursor: cursorOne,
    });
    const cursorTwo = searchCursor(secondId);
    await respondTo(
      pageTwo,
      searchOutput(
        "metis",
        [
          documentHit(firstId, "Page One Doc", "one"),
          documentHit(secondId, "Page Two Doc", "two"),
        ],
        {
          requestedMode: "lexical",
          effectiveMode: "lexical",
          nextCursor: cursorTwo,
        },
      ),
    );
    await screen.findByText("Page Two Doc");
    const results = screen.getByRole("list", { name: "Search results" });
    expect(within(results).getAllByRole("listitem")).toHaveLength(2);

    await user.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(searches).toHaveLength(searchCount + 2));
    const pageThree = searches.at(-1);
    await act(async () => {
      pageThree?.respond(
        new Response(
          JSON.stringify({
            error: {
              json: {
                message: "Search cursor is stale",
                code: -32600,
                data: { code: "BAD_REQUEST", httpStatus: 400 },
              },
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
      );
      await Promise.resolve();
    });
    await screen.findByText(
      "These results changed since the last page. Run the search again to see fresh results.",
    );
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    expect(within(results).getAllByRole("listitem")).toHaveLength(2);

    await user.click(screen.getByRole("button", { name: "Run again" }));
    await waitFor(() => expect(searches).toHaveLength(searchCount + 3));
    const rerun = searches.at(-1);
    expect(rerun?.input).toEqual(filtered?.input);
    await respondTo(
      rerun,
      searchOutput("metis", [documentHit(thirdId, "Rerun Doc", "fresh")], {
        requestedMode: "lexical",
        effectiveMode: "lexical",
        nextCursor: searchCursor(thirdId),
      }),
    );
    await screen.findByText("Rerun Doc");
    expect(screen.queryByText("Page Two Doc")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(searches).toHaveLength(searchCount + 4));
    const staleMore = searches.at(-1);
    await user.click(screen.getByRole("radio", { name: "Hybrid" }));
    await waitFor(() => expect(searches).toHaveLength(searchCount + 5));
    expect(staleMore?.signal?.aborted).toBe(true);
    await respondTo(
      staleMore,
      searchOutput("metis", [
        documentHit(secondId, "Stale Load More Doc", "stale"),
      ]),
    );
    await respondTo(
      searches.at(-1),
      searchOutput("metis", [documentHit(firstId, "Hybrid Doc", "hybrid")]),
    );
    await screen.findByText("Hybrid Doc");
    expect(screen.queryByText("Stale Load More Doc")).toBeNull();
  });

  test("Search allows Enter during an active search, hides raw error bodies, handles offline submits without router navigation, and wraps long snippet tokens", async () => {
    const user = userEvent.setup();
    const searches = installSearchFetch([]);
    testNavigation.searchParams = new URLSearchParams("q=initial");

    const { default: SearchPage } = await import("../app/(portal)/search/page");
    render(<SearchPage />);
    await waitFor(() => expect(searches).toHaveLength(1));

    const queryInput = screen.getByRole("textbox", { name: "Search query" });
    await user.clear(queryInput);
    await user.type(queryInput, "replacement{Enter}");
    await waitFor(() => expect(searches).toHaveLength(2));
    expect(searches[0]?.signal?.aborted).toBe(true);
    expect(searches[1]?.input).toEqual({
      query: "replacement",
      ...DEFAULT_SEARCH_INPUT,
    });

    await act(async () => {
      searches[1]?.respond(
        new Response("<html><body>502 Bad Gateway raw html</body></html>", {
          status: 502,
          headers: { "content-type": "text/html" },
        }),
      );
      await Promise.resolve();
    });
    await screen.findByText("Search failed");
    expect(screen.queryByText(/502 Bad Gateway/i)).toBeNull();

    const onlineDescriptor = Object.getOwnPropertyDescriptor(
      window.navigator,
      "onLine",
    );
    Object.defineProperty(window.navigator, "onLine", {
      configurable: true,
      value: false,
    });
    try {
      const pushedBefore = testNavigation.pushed.length;
      await user.clear(queryInput);
      await user.type(queryInput, "offlinecheck{Enter}");
      await waitFor(() => expect(searches).toHaveLength(3));
      expect(testNavigation.pushed).toHaveLength(pushedBefore);
      expect(window.location.search).toBe("?q=offlinecheck");
    } finally {
      if (onlineDescriptor !== undefined) {
        Object.defineProperty(window.navigator, "onLine", onlineDescriptor);
      } else {
        Object.defineProperty(window.navigator, "onLine", {
          configurable: true,
          value: true,
        });
      }
    }

    const longToken = "x".repeat(120);
    await respondTo(
      searches[2],
      searchOutput("offlinecheck", [
        documentHit(
          "30000000-0000-4000-8000-000000000401",
          "Wrap Doc",
          longToken,
        ),
      ]),
    );
    const snippetEl = await screen.findByText(longToken);
    expect(snippetEl.closest("p")?.className).toContain("break-words");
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
      name: "Save a passage",
    });
    await user.type(
      within(captureDialog).getByRole("textbox", { name: "Passage text" }),
      hlA.text,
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
      name: "Save a passage",
    });
    const passageInput = within(captureDialog).getByRole("textbox", {
      name: "Passage text",
    });
    await user.type(passageInput, "Draft A");
    await user.click(
      within(captureDialog).getByRole("button", {
        name: "Save passage",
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
        screen.queryByRole("dialog", { name: "Save a passage" }),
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
      name: "Save a passage",
    });
    const reopenedPassage = within(reopenedDialog).getByRole("textbox", {
      name: "Passage text",
    });
    expect(reopenedPassage).toHaveProperty("disabled", false);
    expect(reopenedPassage).toHaveProperty("value", "");
  });

  test("Highlight pages keep their order and cursors across request compositions [control:conflict-page-composition]", async () => {
    const { olderHighlight, conflictPage } = makeConflictLibrary();
    const compose =
      <A, B, C>(first: (value: A) => B, second: (value: B) => C) =>
      (value: A) =>
        second(first(value));
    const identity = <T,>(value: T) => value;
    const decode = ListHighlightsInputSchema.parse;
    const left = compose(compose(decode, conflictPage), trpcOk);
    const right = compose(decode, compose(conflictPage, trpcOk));
    const lookup = { highlightId: olderHighlight.id, limit: 1 };
    const requests = [1, 25, 50, 100].map((limit) => ({ limit }));
    for (const input of [...requests, lookup]) {
      const page = conflictPage(input);
      const last = page.highlights.at(-1);
      if (last === undefined)
        throw new Error("Expected a nonempty Highlight page");
      expect(page.highlights).toHaveLength(input.limit);
      if ("highlightId" in input) {
        expect(last.id).toBe(olderHighlight.id);
        expect(page.nextCursor).toBeNull();
      } else {
        expect(
          page.highlights.every(
            (item) => item.createdAt > olderHighlight.createdAt,
          ),
        ).toBe(true);
        expect(decodeHighlightListCursor(page.nextCursor ?? "")).toEqual({
          id: last.id,
          createdAt: last.createdAt,
        });
      }
      const expected = await trpcOk(page).text();
      for (const run of [
        left,
        right,
        compose(identity, left),
        compose(right, identity),
      ]) {
        expect(await run(input).text()).toBe(expected);
      }
    }
  });

  test("Highlights resolves conflict edit targets directly by highlightId beyond the first 100 rows [control:conflict-page-limit]", async () => {
    const user = userEvent.setup();
    const { olderHighlight, conflictPage } = makeConflictLibrary();
    const listRequests: ListHighlightsInput[] = [];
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
        const input = ListHighlightsInputSchema.parse(readTrpcInput(url, init));
        listRequests.push(input);
        return trpcOk(conflictPage(input));
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: HighlightsPage } =
      await import("../app/(portal)/highlights/page");
    render(<HighlightsPage />);

    await screen.findByText("Recent passage 1");
    expect(screen.getByText(/^Saved passages \(/).textContent).toBe(
      "Saved passages (25+)",
    );

    const toolbar = within(screen.getByRole("banner"));
    await user.click(toolbar.getByRole("button", { name: "New highlight" }));
    const captureDialog = await screen.findByRole("dialog", {
      name: "Save a passage",
    });
    const passageInput = within(captureDialog).getByRole("textbox", {
      name: "Passage text",
    });
    await user.click(passageInput);
    await user.paste(olderHighlight.text);
    await user.click(
      within(captureDialog).getByRole("button", {
        name: "Save passage",
      }),
    );
    const editLink = await within(captureDialog).findByRole("link", {
      name: "Edit existing Highlight",
    });
    await user.click(editLink);

    const dialog = await screen.findByRole("dialog", {
      name: "Edit Standalone Highlight",
    });
    expect(listRequests).toEqual([
      { limit: 25 },
      { highlightId: olderHighlight.id, limit: 1 },
    ]);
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

  test("Highlights opens the edit dialog when ?edit=<id> arrives while already on /highlights", async () => {
    const user = userEvent.setup();
    const hlA = makeStandaloneHighlight(
      "40000000-0000-4000-8000-000000000202",
      "Same-route Cmd+K passage",
    );
    window.history.replaceState(null, "", "/highlights");
    testNavigation.searchParams = new URLSearchParams();

    installFetchMock((url) => {
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [hlA] });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: HighlightsPage } =
      await import("../app/(portal)/highlights/page");
    const view = render(<HighlightsPage />);
    await screen.findByText("Same-route Cmd+K passage");
    expect(
      screen.queryByRole("dialog", { name: "Edit Standalone Highlight" }),
    ).toBeNull();

    testNavigation.searchParams = new URLSearchParams(`edit=${hlA.id}`);
    view.rerender(<HighlightsPage />);

    const dialog = await screen.findByRole("dialog", {
      name: "Edit Standalone Highlight",
    });
    expect(
      within(dialog).getByRole("textbox", { name: "Passage text" }),
    ).toHaveProperty("value", "Same-route Cmd+K passage");

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Edit Standalone Highlight" }),
      ).toBeNull();
    });

    testNavigation.searchParams = new URLSearchParams();
    view.rerender(<HighlightsPage />);
    testNavigation.searchParams = new URLSearchParams(`edit=${hlA.id}`);
    view.rerender(<HighlightsPage />);

    await screen.findByRole("dialog", { name: "Edit Standalone Highlight" });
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
      expect(screen.getByText("12 due")).toBeTruthy();
      expect(screen.getByText("12 items ready for review")).toBeTruthy();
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

    await openReaderAction("Projects");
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
