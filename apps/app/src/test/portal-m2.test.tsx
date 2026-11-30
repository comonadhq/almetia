import { afterEach, describe, expect, test } from "bun:test";
import {
  cleanup,
  render,
  screen,
  testNavigation,
  trpcOk,
  waitFor,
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

afterEach(() => {
  cleanup();
  globalThis.fetch = ORIGINAL_FETCH;
  testNavigation.params = {};
  testNavigation.pathname = "/";
  testNavigation.pushed = [];
  window.history.replaceState(null, "", "/");
});

describe("B07 portal M2 regression guards", () => {
  test("Reader classifies existing Project membership past project 25 without dropping Remove control", async () => {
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
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: DocumentReaderPage } =
      await import("../app/(portal)/documents/[id]/page");
    render(<DocumentReaderPage />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Remove from Project 26" }),
      ).toBeTruthy();
    });
  });
});
