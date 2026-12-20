import { afterEach, describe, expect, test } from "bun:test";
import {
  findReaderMatches,
  projectMarkdownToReaderText,
} from "@almetia/schemas";
import { z } from "zod";
import { buildBlockSegments } from "../components/reader/reader-anchors";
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
const ORIGINAL_SCROLL_TO = window.scrollTo;

const DOC_A_ID = "11111111-1111-4111-8111-111111111111";
const DOC_B_ID = "22222222-2222-4222-8222-222222222222";
const SNAP_A_V1 = "33333333-3333-4333-8333-333333333331";
const SNAP_A_V2 = "33333333-3333-4333-8333-333333333332";
const SNAP_B = "44444444-4444-4444-8444-444444444444";

const MARKDOWN_A = [
  "# Systems Memory",
  "",
  "Alpha memory shapes daily recall across memory links.",
  "",
  "Second paragraph keeps memory durable across devices.",
].join("\n");

const MARKDOWN_B = [
  "# Second Document",
  "",
  "Fresh essay content for route switch check.",
].join("\n");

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

function setWindowScrollMetrics(metrics: {
  readonly scrollY: number;
  readonly scrollHeight: number;
  readonly innerHeight: number;
}): void {
  Object.defineProperty(window, "scrollY", {
    configurable: true,
    value: metrics.scrollY,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    value: metrics.innerHeight,
  });
  Object.defineProperty(document.documentElement, "scrollHeight", {
    configurable: true,
    value: metrics.scrollHeight,
  });
}

afterEach(() => {
  cleanup();
  globalThis.fetch = ORIGINAL_FETCH;
  Reflect.set(window, "scrollTo", ORIGINAL_SCROLL_TO);
  testNavigation.params = {};
  testNavigation.pathname = "/";
  testNavigation.pushed = [];
  testNavigation.searchParams = new URLSearchParams();
  window.localStorage.clear();
});

const { default: DocumentReaderPage } =
  await import("../app/(portal)/documents/[id]/page");

describe("Web Reader mounted behavior", () => {
  test("maps selection across split <mark> nodes to an exact HighlightAnchor, rejects outside-prose selection, iterates full-document Find, and renders re-anchor badges [control:b09-reader-selection-marks]", async () => {
    const user = userEvent.setup();
    const projectionA = projectMarkdownToReaderText(MARKDOWN_A);
    const existingStart = projectionA.plainText.indexOf("daily recall");
    const existingEnd = existingStart + "daily recall".length;

    const seenUrls: string[] = [];
    const createdHighlights: unknown[] = [];

    testNavigation.params = { id: DOC_A_ID };
    installFetchMock((url, init) => {
      seenUrls.push(url);
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            id: DOC_A_ID,
            spaceId: "99999999-9999-4999-8999-999999999999",
            kind: "web",
            title: "Systems Memory",
            author: "Ada Lovelace",
            canonicalUrl: "https://example.com/systems-memory",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0.25,
            createdAt: "2026-11-30T10:00:00.000Z",
            updatedAt: "2026-11-30T10:00:00.000Z",
          },
          snapshot: {
            id: SNAP_A_V2,
            markdownContent: MARKDOWN_A,
            sanitizedHtml: "<p>Systems Memory</p>",
            contentHash: "snap-a-v2-hash",
            extractedWith: "defuddle",
            syncSeq: 12,
            syncXid: 400,
            capturedAt: "2026-11-30T10:00:00.000Z",
          },
          highlights: [
            {
              id: "55555555-5555-4555-8555-555555555551",
              documentId: DOC_A_ID,
              text: "daily recall",
              note: null,
              color: "amber",
              locationStart: `offset:${existingStart}`,
              anchor: {
                snapshotId: SNAP_A_V1,
                exact: "daily recall",
                prefix: "Alpha memory shapes ",
                suffix: " across memory links.",
                startOffset: Math.max(0, existingStart - 5),
                endOffset: Math.max(1, existingEnd - 5),
              },
              createdAt: "2026-11-30T10:00:00.000Z",
            },
            {
              id: "55555555-5555-4555-8555-555555555552",
              documentId: DOC_A_ID,
              text: "removed sentence no longer present",
              note: null,
              color: "amber",
              locationStart: "offset:2",
              anchor: {
                snapshotId: SNAP_A_V1,
                exact: "removed sentence no longer present",
                prefix: "",
                suffix: "",
                startOffset: 2,
                endOffset: 36,
              },
              createdAt: "2026-11-30T10:00:00.000Z",
            },
          ],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: DOC_A_ID, related: [] });
      }
      if (url.includes("/trpc/highlights.create")) {
        const input = readTrpcInput(url, init);
        createdHighlights.push(input);
        return trpcOk({
          highlight: {
            id: "55555555-5555-4555-8555-555555555599",
            documentId: DOC_A_ID,
            text: "shapes daily recall across",
            note: "Spans mark boundary",
            color: "amber",
            locationStart: "offset:29",
            anchor: null,
            createdAt: "2026-11-30T10:05:00.000Z",
          },
          deduplicated: false,
          recallCardCreated: true,
        });
      }
      return trpcOk({});
    });

    render(<DocumentReaderPage />);

    await openReaderAction("Highlights and details");
    const inspector = within(
      await screen.findByRole("dialog", { name: "Document inspector" }),
    );
    expect(inspector.getAllByText("Re-anchored")).toHaveLength(1);
    expect(inspector.getAllByText("Unanchored")).toHaveLength(1);
    await user.click(
      inspector.getByRole("button", { name: "Close inspector" }),
    );

    await user.click(screen.getByRole("button", { name: "Find in Document" }));
    const findInput = screen.getByRole("textbox", {
      name: "Search passage text",
    });
    await user.type(findInput, "memory");

    await waitFor(() => {
      expect(screen.getByText("1 / 4")).toBeTruthy();
    });
    await user.click(screen.getByRole("button", { name: "Next match" }));
    expect(screen.getByText("2 / 4")).toBeTruthy();

    const proseEl = document.querySelector('[data-slot="reader-prose"]');
    expect(proseEl).toBeTruthy();
    if (!(proseEl instanceof HTMLElement)) return;

    const outsideLink = screen.getByRole("link", { name: "Back to Library" });
    const outsideRange = document.createRange();
    outsideRange.selectNodeContents(outsideLink);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(outsideRange);
    fireEvent.mouseUp(proseEl);
    expect(
      document.querySelector('[data-slot="selection-highlight-popover"]'),
    ).toBeNull();

    const block1 = proseEl.querySelector('[data-reader-block-id="block-1"]');
    expect(block1).toBeTruthy();
    if (!(block1 instanceof HTMLElement)) return;

    const walker = document.createTreeWalker(block1, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    let current = walker.nextNode();
    while (current !== null) {
      if (current instanceof Text) {
        textNodes.push(current);
      }
      current = walker.nextNode();
    }
    expect(textNodes.length).toBeGreaterThanOrEqual(4);

    const startNode = textNodes.find((n) => n.data.includes("shapes "));
    const endNode = textNodes.find((n) => n.data.includes(" across "));
    expect(startNode).toBeDefined();
    expect(endNode).toBeDefined();
    if (startNode === undefined || endNode === undefined) return;

    const splitRange = document.createRange();
    splitRange.setStart(startNode, startNode.data.indexOf("shapes "));
    splitRange.setEnd(
      endNode,
      endNode.data.indexOf(" across ") + " across".length,
    );
    selection?.removeAllRanges();
    selection?.addRange(splitRange);

    fireEvent.mouseUp(proseEl);

    await waitFor(() => {
      expect(
        document.querySelector('[data-slot="selection-highlight-popover"]'),
      ).toBeTruthy();
    });

    const noteField = screen.getByRole("textbox", { name: "Selection note" });
    await user.type(noteField, "Spans mark boundary");
    await user.click(
      screen.getByRole("button", { name: "Highlight selection" }),
    );

    await waitFor(() => {
      expect(createdHighlights).toHaveLength(1);
    });

    const SavedSchema = z.object({
      documentId: z.string(),
      text: z.string(),
      note: z.string().optional(),
      anchor: z.object({
        snapshotId: z.string(),
        exact: z.string(),
        startOffset: z.number(),
        endOffset: z.number(),
      }),
    });
    const parsedSaved = SavedSchema.parse(createdHighlights[0]);
    expect(parsedSaved.anchor.snapshotId).toBe(SNAP_A_V2);
    expect(parsedSaved.anchor.exact).toBe("shapes daily recall across");
    expect(
      projectionA.plainText.slice(
        parsedSaved.anchor.startOffset,
        parsedSaved.anchor.endOffset,
      ),
    ).toBe(parsedSaved.anchor.exact);

    expect(seenUrls.some((u) => u.includes("/v1/"))).toBe(false);
  });

  test("restores progress before arming scroll writes, guards short Documents, and cancels timers on route switch [control:b09-trpc-reader]", async () => {
    const progressWrites: {
      readonly documentId: string;
      readonly readingProgress: number;
    }[] = [];
    const seenUrls: string[] = [];
    const scrollCalls: number[] = [];

    Reflect.set(window, "scrollTo", (options?: ScrollToOptions | number) => {
      if (
        typeof options === "object" &&
        options !== null &&
        typeof options.top === "number"
      ) {
        scrollCalls.push(options.top);
      }
    });

    setWindowScrollMetrics({
      scrollY: 0,
      scrollHeight: 2000,
      innerHeight: 1000,
    });
    testNavigation.params = { id: DOC_A_ID };

    installFetchMock((url, init) => {
      seenUrls.push(url);
      if (url.includes("/trpc/documents.get")) {
        const input = z
          .object({ documentId: z.string() })
          .parse(readTrpcInput(url, init));
        const isDocA = input.documentId === DOC_A_ID;
        return trpcOk({
          document: {
            id: input.documentId,
            spaceId: "99999999-9999-4999-8999-999999999999",
            kind: "web",
            title: isDocA ? "Doc A" : "Doc B",
            author: null,
            canonicalUrl: null,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: isDocA ? 0.65 : 0.1,
            createdAt: "2026-11-30T10:00:00.000Z",
            updatedAt: "2026-11-30T10:00:00.000Z",
          },
          snapshot: {
            id: isDocA ? SNAP_A_V2 : SNAP_B,
            markdownContent: isDocA ? MARKDOWN_A : MARKDOWN_B,
            extractedWith: "defuddle",
            capturedAt: "2026-11-30T10:00:00.000Z",
          },
          highlights: [],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/documents.updateProgress")) {
        const parsed = z
          .object({ documentId: z.string(), readingProgress: z.number() })
          .parse(readTrpcInput(url, init));
        progressWrites.push(parsed);
        return trpcOk({
          document: {
            id: parsed.documentId,
            readingProgress: parsed.readingProgress,
            syncSeq: 20,
            syncXid: 401,
            updatedAt: "2026-11-30T10:05:00.000Z",
          },
        });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: DOC_A_ID, related: [] });
      }
      return trpcOk({});
    });

    const view = render(<DocumentReaderPage />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
        "Doc A",
      );
    });

    await waitFor(() => {
      expect(scrollCalls).toContain(650);
    });
    expect(progressWrites).toHaveLength(0);

    setWindowScrollMetrics({
      scrollY: 0,
      scrollHeight: 800,
      innerHeight: 1000,
    });
    fireEvent.scroll(window);
    await new Promise((resolve) => setTimeout(resolve, 460));
    expect(progressWrites).toHaveLength(0);

    setWindowScrollMetrics({
      scrollY: 800,
      scrollHeight: 2000,
      innerHeight: 1000,
    });
    fireEvent.scroll(window);

    testNavigation.params = { id: DOC_B_ID };
    await act(async () => {
      view.rerender(<DocumentReaderPage />);
    });

    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
        "Doc B",
      );
    });
    await new Promise((resolve) => setTimeout(resolve, 460));
    expect(progressWrites.some((w) => w.documentId === DOC_A_ID)).toBe(false);

    setWindowScrollMetrics({
      scrollY: 500,
      scrollHeight: 2000,
      innerHeight: 1000,
    });
    fireEvent.scroll(window);

    await waitFor(
      () => {
        expect(progressWrites).toEqual([
          { documentId: DOC_B_ID, readingProgress: 0.5 },
        ]);
      },
      { timeout: 1500 },
    );

    expect(seenUrls.some((u) => u.includes("/v1/"))).toBe(false);
  });

  test("locates an inner nested Highlight even when a newer enclosing Highlight appears first", async () => {
    const user = userEvent.setup();
    const projectionA = projectMarkdownToReaderText(MARKDOWN_A);
    const outerStart = projectionA.plainText.indexOf(
      "Alpha memory shapes daily recall across memory links.",
    );
    const outerEnd =
      outerStart +
      "Alpha memory shapes daily recall across memory links.".length;
    const innerStart = projectionA.plainText.indexOf("daily recall");
    const innerEnd = innerStart + "daily recall".length;

    const outerId = "55555555-5555-4555-8555-555555555601";
    const innerId = "55555555-5555-4555-8555-555555555602";

    const scrolledTexts: string[] = [];
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolledTexts.push(this.textContent ?? "");
    };

    try {
      testNavigation.params = { id: DOC_A_ID };
      installFetchMock((url) => {
        if (url.includes("/trpc/documents.get")) {
          return trpcOk({
            document: {
              id: DOC_A_ID,
              spaceId: "99999999-9999-4999-8999-999999999999",
              kind: "web",
              title: "Systems Memory",
              author: null,
              canonicalUrl: null,
              readingStatus: "inbox",
              brainStatus: "evergreen",
              fetchStatus: "ready",
              readingProgress: 0,
              createdAt: "2026-11-30T10:00:00.000Z",
              updatedAt: "2026-11-30T10:00:00.000Z",
            },
            snapshot: {
              id: SNAP_A_V2,
              markdownContent: MARKDOWN_A,
              extractedWith: "defuddle",
              capturedAt: "2026-11-30T10:00:00.000Z",
            },
            highlights: [
              {
                id: outerId,
                documentId: DOC_A_ID,
                text: "Alpha memory shapes daily recall across memory links.",
                note: "Outer enclosing highlight",
                color: "amber",
                locationStart: `offset:${outerStart}`,
                anchor: {
                  snapshotId: SNAP_A_V2,
                  exact:
                    "Alpha memory shapes daily recall across memory links.",
                  prefix: "",
                  suffix: "",
                  startOffset: outerStart,
                  endOffset: outerEnd,
                },
                createdAt: "2026-11-30T10:05:00.000Z",
              },
              {
                id: innerId,
                documentId: DOC_A_ID,
                text: "daily recall",
                note: "Inner nested highlight",
                color: "amber",
                locationStart: `offset:${innerStart}`,
                anchor: {
                  snapshotId: SNAP_A_V2,
                  exact: "daily recall",
                  prefix: "Alpha memory shapes ",
                  suffix: " across memory links.",
                  startOffset: innerStart,
                  endOffset: innerEnd,
                },
                createdAt: "2026-11-30T10:00:00.000Z",
              },
            ],
            projectIds: [],
            projects: [],
          });
        }
        if (url.includes("/trpc/projects.list"))
          return trpcOk({ projects: [] });
        if (url.includes("/trpc/brain.relatedHighlights")) {
          return trpcOk({ documentId: DOC_A_ID, related: [] });
        }
        return trpcOk({});
      });

      render(<DocumentReaderPage />);
      const trigger = await screen.findByRole("button", {
        name: "More document actions",
      });
      for (const count of [1, 2]) {
        await openReaderAction("Highlights and details");
        const locateButtons = screen.getAllByRole("button", { name: "Locate" });
        expect(locateButtons).toHaveLength(2);
        const innerLocate = locateButtons[1];
        if (innerLocate === undefined)
          throw new Error("Missing inner Highlight");
        await user.click(innerLocate);
        await waitFor(() => {
          expect(
            scrolledTexts.filter((text) => text === "daily recall"),
          ).toHaveLength(count);
          expect(
            screen.queryByRole("dialog", { name: "Document inspector" }),
          ).toBeNull();
          expect(document.activeElement).toBe(trigger);
        });
      }
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  test("segments 20,000 Find matches across a 260 KB Document in linear time", () => {
    const paragraph = "alpha memory ".repeat(100).trim();
    const markdown = Array.from({ length: 200 }, () => paragraph).join("\n\n");
    const projection = projectMarkdownToReaderText(markdown);
    const matches = findReaderMatches(projection.plainText, "memory");
    expect(matches).toHaveLength(20_000);

    const startMs = performance.now();
    let matchedSegments = 0;
    for (const block of projection.blocks) {
      const segs = buildBlockSegments(block, [], matches, 12_345);
      for (const seg of segs) {
        if (seg.findMatchIndex !== null) {
          matchedSegments += 1;
        }
      }
    }
    const elapsedMs = performance.now() - startMs;

    expect(matchedSegments).toBe(20_000);
    expect(elapsedMs).toBeLessThan(150);
  });

  test("retries failed 100% readingProgress writes because lastPersistedRef advances only after success", async () => {
    let attempts = 0;
    Reflect.set(window, "scrollTo", () => {});
    setWindowScrollMetrics({
      scrollY: 0,
      scrollHeight: 2000,
      innerHeight: 1000,
    });
    testNavigation.params = { id: DOC_A_ID };

    installFetchMock((url) => {
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            id: DOC_A_ID,
            spaceId: "99999999-9999-4999-8999-999999999999",
            kind: "web",
            title: "Retry Progress Doc",
            author: null,
            canonicalUrl: null,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            createdAt: "2026-11-30T10:00:00.000Z",
            updatedAt: "2026-11-30T10:00:00.000Z",
          },
          snapshot: {
            id: SNAP_A_V2,
            markdownContent: MARKDOWN_A,
            extractedWith: "defuddle",
            capturedAt: "2026-11-30T10:00:00.000Z",
          },
          highlights: [],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/documents.updateProgress")) {
        attempts += 1;
        if (attempts === 1) {
          return new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Transient network error",
                  code: -32603,
                  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                },
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        return trpcOk({
          document: {
            id: DOC_A_ID,
            readingProgress: 1,
            syncSeq: 22,
            syncXid: 405,
            updatedAt: "2026-11-30T10:06:00.000Z",
          },
        });
      }
      if (url.includes("/trpc/projects.list")) return trpcOk({ projects: [] });
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: DOC_A_ID, related: [] });
      }
      return trpcOk({});
    });

    render(<DocumentReaderPage />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
        "Retry Progress Doc",
      );
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    setWindowScrollMetrics({
      scrollY: 1000,
      scrollHeight: 2000,
      innerHeight: 1000,
    });
    fireEvent.scroll(window);

    await waitFor(
      () => {
        expect(attempts).toBe(1);
      },
      { timeout: 1500 },
    );

    fireEvent.scroll(window);

    await waitFor(
      () => {
        expect(attempts).toBe(2);
      },
      { timeout: 1500 },
    );
  });

  test("scrolls to the updated Find result when a new query keeps the same match count", async () => {
    const user = userEvent.setup();
    const scrolledTexts: string[] = [];
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolledTexts.push(this.textContent ?? "");
    };

    try {
      testNavigation.params = { id: DOC_A_ID };
      installFetchMock((url) => {
        if (url.includes("/trpc/documents.get")) {
          return trpcOk({
            document: {
              id: DOC_A_ID,
              spaceId: "99999999-9999-4999-8999-999999999999",
              kind: "web",
              title: "Systems Memory",
              author: null,
              canonicalUrl: null,
              readingStatus: "inbox",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              createdAt: "2026-11-30T10:00:00.000Z",
              updatedAt: "2026-11-30T10:00:00.000Z",
            },
            snapshot: {
              id: SNAP_A_V2,
              markdownContent: MARKDOWN_A,
              extractedWith: "defuddle",
              capturedAt: "2026-11-30T10:00:00.000Z",
            },
            highlights: [],
            projectIds: [],
            projects: [],
          });
        }
        if (url.includes("/trpc/projects.list"))
          return trpcOk({ projects: [] });
        if (url.includes("/trpc/brain.relatedHighlights")) {
          return trpcOk({ documentId: DOC_A_ID, related: [] });
        }
        return trpcOk({});
      });

      render(<DocumentReaderPage />);
      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: "Find in Document" }),
        ).toBeTruthy();
      });

      await user.click(
        screen.getByRole("button", { name: "Find in Document" }),
      );
      const findInput = screen.getByRole("textbox", {
        name: "Search passage text",
      });
      await user.type(findInput, "Alpha");
      await waitFor(() => {
        expect(screen.getByText("1 / 1")).toBeTruthy();
        expect(scrolledTexts).toContain("Alpha");
      });

      fireEvent.change(findInput, { target: { value: "devices" } });
      await waitFor(() => {
        expect(screen.getByText("1 / 1")).toBeTruthy();
        expect(scrolledTexts).toContain("devices");
      });
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  test.each(["refresh", "navigate"])(
    "keeps a draft in its own Document during %s [control:reader-draft]",
    async (scenario) => {
      const user = userEvent.setup();
      const gate = Promise.withResolvers<Response>();
      const writes: unknown[] = [];
      let refreshed = false;
      const createdAt = "2026-11-30T10:00:00.000Z";
      testNavigation.params = { id: DOC_A_ID };
      installFetchMock((url, init) => {
        if (url.includes("/trpc/documents.get")) {
          const other = testNavigation.params.id === DOC_B_ID;
          return trpcOk({
            document: {
              id: other ? DOC_B_ID : DOC_A_ID,
              spaceId: DOC_B_ID,
              kind: "web",
              title: other ? "Second Document" : "Systems Memory",
              author: null,
              canonicalUrl: "https://example.org/reading",
              readingStatus: "inbox",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0,
              createdAt,
              updatedAt: createdAt,
            },
            snapshot: {
              id: other ? SNAP_B : refreshed ? SNAP_A_V2 : SNAP_A_V1,
              markdownContent: other || refreshed ? MARKDOWN_B : MARKDOWN_A,
              extractedWith: "defuddle",
              capturedAt: createdAt,
            },
            highlights: [],
          });
        }
        if (url.includes("/trpc/documents.refresh")) {
          refreshed = true;
          return trpcOk({
            queued: true,
            reason: "queued",
            documentId: DOC_A_ID,
          });
        }
        if (url.includes("/trpc/highlights.create")) {
          writes.push(readTrpcInput(url, init));
          return gate.promise;
        }
        if (url.includes("/trpc/projects.list"))
          return trpcOk({ projects: [] });
        return trpcOk({});
      });
      const view = render(<DocumentReaderPage />);
      const select = async (text: RegExp) => {
        const node = await screen.findByText(text, { selector: "span" });
        const range = document.createRange();
        range.selectNodeContents(node);
        const selected = window.getSelection();
        selected?.removeAllRanges();
        selected?.addRange(range);
        fireEvent.mouseUp(node);
        return screen.findByLabelText("Selection note");
      };
      const note = await select(/^Alpha memory/);
      await user.type(note, "Save this thought");
      if (scenario === "refresh") {
        await openReaderAction("Refresh copy");
        await waitFor(() => expect(refreshed).toBe(true));
        await screen.findByText(/A newer copy is ready/);
        expect(screen.getByLabelText("Selection note")).toBe(note);
        expect(note instanceof HTMLInputElement ? note.value : null).toBe(
          "Save this thought",
        );
        expect(document.querySelector("blockquote")?.textContent).toBe(
          "Alpha memory shapes daily recall across memory links.",
        );
        await user.click(
          screen.getByRole("button", { name: "Dismiss selection" }),
        );
        await screen.findByText(/^Fresh essay/);
        expect(writes).toEqual([]);
        return;
      }
      await user.click(
        screen.getByRole("button", { name: "Highlight selection" }),
      );
      await waitFor(() => expect(writes).toHaveLength(1));
      testNavigation.params = { id: DOC_B_ID };
      view.rerender(<DocumentReaderPage />);
      await select(/^Fresh essay/);
      await act(async () => {
        gate.resolve(
          trpcOk({
            highlight: {
              id: SNAP_A_V2,
              documentId: DOC_A_ID,
              text: "Alpha memory shapes daily recall across memory links.",
              note: "Save this thought",
              color: "amber",
              anchor: null,
              createdAt,
            },
            deduplicated: false,
            recallCardCreated: false,
          }),
        );
        await gate.promise;
      });
      expect(window.getSelection()?.toString()).toBe(
        "Fresh essay content for route switch check.",
      );
      expect(screen.getByLabelText("Selection note") === note).toBe(false);
    },
  );

  test("preserves pending selection anchor and reflection note when highlights.create fails so the user can retry", async () => {
    const user = userEvent.setup();
    let createAttempts = 0;
    const savedNotes: (string | undefined)[] = [];

    testNavigation.params = { id: DOC_A_ID };
    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.get")) {
        if (createAttempts === 2) throw new TypeError("Lost refresh");
        return trpcOk({
          document: {
            id: DOC_A_ID,
            spaceId: "99999999-9999-4999-8999-999999999999",
            kind: "web",
            title: "Systems Memory",
            author: null,
            canonicalUrl: null,
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            createdAt: "2026-11-30T10:00:00.000Z",
            updatedAt: "2026-11-30T10:00:00.000Z",
          },
          snapshot: {
            id: SNAP_A_V2,
            markdownContent: MARKDOWN_A,
            extractedWith: "defuddle",
            capturedAt: "2026-11-30T10:00:00.000Z",
          },
          highlights: [],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/highlights.create")) {
        createAttempts += 1;
        const input = z
          .object({ note: z.string().optional(), anchor: z.unknown() })
          .parse(readTrpcInput(url, init));
        if (createAttempts === 1) {
          return new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Transient server failure",
                  code: -32603,
                  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                },
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        savedNotes.push(input.note);
        return trpcOk({
          highlight: {
            id: "55555555-5555-4555-8555-555555555701",
            documentId: DOC_A_ID,
            text: "Alpha memory shapes",
            note: input.note ?? null,
            color: "amber",
            locationStart: "offset:16",
            anchor: input.anchor,
            createdAt: "2026-11-30T10:06:00.000Z",
          },
          deduplicated: false,
          recallCardCreated: true,
        });
      }
      if (url.includes("/trpc/projects.list")) return trpcOk({ projects: [] });
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: DOC_A_ID, related: [] });
      }
      return trpcOk({});
    });

    render(<DocumentReaderPage />);
    await waitFor(() => {
      expect(
        document.querySelector('[data-reader-block-id="block-1"]'),
      ).toBeTruthy();
    });

    const block1 = document.querySelector('[data-reader-block-id="block-1"]');
    if (!(block1 instanceof HTMLElement)) return;
    const walker = document.createTreeWalker(block1, NodeFilter.SHOW_TEXT);
    const firstText = walker.nextNode();
    if (!(firstText instanceof Text)) return;
    const range = document.createRange();
    range.setStart(firstText, 0);
    range.setEnd(firstText, 19);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    fireEvent.mouseUp(block1);

    await waitFor(() => {
      expect(
        document.querySelector('[data-slot="selection-highlight-popover"]'),
      ).toBeTruthy();
    });

    const noteField = screen.getByRole("textbox", { name: "Selection note" });
    await user.type(noteField, "Keep this reflection across retry");
    await user.click(
      screen.getByRole("button", { name: "Highlight selection" }),
    );

    await waitFor(() => {
      expect(createAttempts).toBe(1);
    });
    expect(
      document.querySelector('[data-slot="selection-highlight-popover"]'),
    ).toBeTruthy();
    const preservedNote = screen.getByRole("textbox", {
      name: "Selection note",
    });
    expect(
      preservedNote instanceof HTMLInputElement ? preservedNote.value : null,
    ).toBe("Keep this reflection across retry");

    await user.click(screen.getByRole("button", { name: "Retry highlight" }));
    await waitFor(() => {
      expect(createAttempts).toBe(2);
      expect(
        document.querySelector('[data-slot="selection-highlight-popover"]'),
      ).toBeNull();
    });
    expect(savedNotes).toEqual(["Keep this reflection across retry"]);
    expect(
      document.querySelector(
        'mark[data-highlight-id="55555555-5555-4555-8555-555555555701"]',
      )?.textContent,
    ).toBe("Alpha memory shapes");
  });

  test.each([
    { previous: 8, undo: 10 },
    { previous: 9, undo: 8 },
  ])(
    "Undo follows only this Reader's progress when the archive response arrives last %#",
    async ({ previous, undo }) => {
      const user = userEvent.setup();
      const gate = Promise.withResolvers<Response>();
      const choices: unknown[] = [];
      const writes: unknown[] = [];
      const scrollCalls: number[] = [];
      const article = {
        id: DOC_A_ID,
        spaceId: DOC_B_ID,
        kind: "web",
        title: "Read in place",
        author: null,
        canonicalUrl: null,
        readingStatus: "later",
        brainStatus: "none",
        syncSeq: 7,
        readingProgress: 0.2,
        fetchStatus: "ready",
        createdAt: "2026-11-30T10:00:00.000Z",
        updatedAt: "2026-11-30T10:00:00.000Z",
      };
      Reflect.set(window, "scrollTo", (options: ScrollToOptions) =>
        scrollCalls.push(options.top ?? 0),
      );
      setWindowScrollMetrics({
        scrollY: 0,
        scrollHeight: 2000,
        innerHeight: 1000,
      });
      testNavigation.params = { id: DOC_A_ID };
      installFetchMock((url, init) => {
        if (url.includes("/trpc/documents.get"))
          return trpcOk({
            document: article,
            snapshot: {
              id: SNAP_A_V2,
              markdownContent: MARKDOWN_A,
              extractedWith: "defuddle",
              capturedAt: article.createdAt,
            },
            highlights: [],
          });
        if (url.includes("/trpc/documents.updateProgress")) {
          writes.push(readTrpcInput(url, init));
          return trpcOk({
            document: {
              id: DOC_A_ID,
              previousSyncSeq: previous,
              syncSeq: 10,
              syncXid: 410,
              updatedAt: article.updatedAt,
              readingProgress: 0.5,
            },
          });
        }
        if (url.includes("/trpc/documents.triage")) {
          choices.push(readTrpcInput(url, init));
          if (choices.length === 1) return gate.promise;
          return trpcOk({
            document: { ...article, syncSeq: 11 },
            previousReadingStatus: "archived",
            recallCardsEnrolled: 0,
          });
        }
        if (url.includes("/trpc/projects.list"))
          return trpcOk({ projects: [] });
        return trpcOk({});
      });
      render(<DocumentReaderPage />);
      await waitFor(() => expect(scrollCalls).toEqual([200]));
      await user.click(screen.getByRole("button", { name: "Mark as read" }));
      setWindowScrollMetrics({
        scrollY: 500,
        scrollHeight: 2000,
        innerHeight: 1000,
      });
      fireEvent.scroll(window);
      await waitFor(
        () =>
          expect(writes).toEqual([
            {
              documentId: DOC_A_ID,
              readingProgress: 0.5,
              readingProgressUnit: "utf16",
            },
          ]),
        { timeout: 1500 },
      );
      await act(async () => {
        gate.resolve(
          trpcOk({
            document: { ...article, syncSeq: 8, readingStatus: "archived" },
            previousReadingStatus: "later",
            recallCardsEnrolled: 0,
          }),
        );
        await gate.promise;
      });
      await user.click(await screen.findByRole("button", { name: "Undo" }));
      expect(choices).toEqual([
        { documentId: DOC_A_ID, readingStatus: "archived", baseSyncSeq: 7 },
        { documentId: DOC_A_ID, readingStatus: "later", baseSyncSeq: undo },
      ]);
      expect(scrollCalls).toEqual([200]);
    },
  );

  test("does not re-restore scroll position or cancel pending scroll writes when loadDocument refreshes the same Document", async () => {
    let serverProgress = 0.2;
    let brainStatus: "none" | "evergreen" = "none";
    const progressWrites: number[] = [];
    const scrollCalls: number[] = [];

    Reflect.set(window, "scrollTo", (options?: ScrollToOptions | number) => {
      if (
        typeof options === "object" &&
        options !== null &&
        typeof options.top === "number"
      ) {
        scrollCalls.push(options.top);
      }
    });

    setWindowScrollMetrics({
      scrollY: 0,
      scrollHeight: 2000,
      innerHeight: 1000,
    });
    testNavigation.params = { id: DOC_A_ID };

    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            id: DOC_A_ID,
            spaceId: "99999999-9999-4999-8999-999999999999",
            kind: "web",
            title: "Refresh Stable Reader",
            syncSeq: 20,
            author: null,
            canonicalUrl: null,
            readingStatus: "inbox",
            brainStatus,
            fetchStatus: "ready",
            readingProgress: serverProgress,
            createdAt: "2026-11-30T10:00:00.000Z",
            updatedAt: "2026-11-30T10:00:00.000Z",
          },
          snapshot: {
            id: SNAP_A_V2,
            markdownContent: MARKDOWN_A,
            extractedWith: "defuddle",
            capturedAt: "2026-11-30T10:00:00.000Z",
          },
          highlights: [],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/documents.updateProgress")) {
        const parsed = z
          .object({ readingProgress: z.number() })
          .parse(readTrpcInput(url, init));
        serverProgress = parsed.readingProgress;
        progressWrites.push(parsed.readingProgress);
        return trpcOk({
          document: {
            id: DOC_A_ID,
            readingProgress: parsed.readingProgress,
            previousSyncSeq: 20,
            syncSeq: 25,
            syncXid: 410,
            updatedAt: "2026-11-30T10:06:00.000Z",
          },
        });
      }
      if (url.includes("/trpc/documents.triage")) {
        expect(readTrpcInput(url, init)).toEqual({
          documentId: DOC_A_ID,
          brainStatus: "evergreen",
          baseSyncSeq: 25,
        });
        brainStatus = "evergreen";
        return trpcOk({
          document: {
            id: DOC_A_ID,
            syncSeq: 26,
            readingStatus: "inbox",
            brainStatus: "evergreen",
          },
          previousReadingStatus: "inbox",
          recallCardsEnrolled: 0,
        });
      }
      if (url.includes("/trpc/projects.list")) return trpcOk({ projects: [] });
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: DOC_A_ID, related: [] });
      }
      return trpcOk({});
    });

    render(<DocumentReaderPage />);
    await waitFor(() => {
      expect(scrollCalls).toEqual([200]);
    });

    setWindowScrollMetrics({
      scrollY: 500,
      scrollHeight: 2000,
      innerHeight: 1000,
    });
    fireEvent.scroll(window);
    await waitFor(
      () => {
        expect(progressWrites).toEqual([0.5]);
      },
      { timeout: 1500 },
    );

    setWindowScrollMetrics({
      scrollY: 800,
      scrollHeight: 2000,
      innerHeight: 1000,
    });
    fireEvent.scroll(window);

    await openReaderAction("Keep in Second Brain");
    await screen.findByText("Kept in Second Brain");

    await waitFor(
      () => {
        expect(progressWrites).toEqual([0.5, 0.8]);
      },
      { timeout: 1500 },
    );
    expect(scrollCalls).toEqual([200]);
  });

  test("preserves saved progress on passive upward scroll while an earlier forward write is still in flight", async () => {
    const progressWrites: number[] = [];
    const firstWriteStarted = Promise.withResolvers<void>();
    const firstWriteGate = Promise.withResolvers<Response>();
    const scrollCalls: number[] = [];
    Object.defineProperty(window, "scrollTo", {
      configurable: true,
      writable: true,
      value: (options: ScrollToOptions | number) => {
        if (typeof options === "object" && typeof options.top === "number") {
          scrollCalls.push(options.top);
        }
      },
    });
    setWindowScrollMetrics({
      scrollY: 0,
      scrollHeight: 2000,
      innerHeight: 1000,
    });
    testNavigation.params = { id: DOC_A_ID };

    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            id: DOC_A_ID,
            spaceId: "99999999-9999-4999-8999-999999999999",
            kind: "web",
            title: "In-Flight Progress Reader",
            author: null,
            canonicalUrl: null,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0.2,
            createdAt: "2026-11-30T10:00:00.000Z",
            updatedAt: "2026-11-30T10:00:00.000Z",
          },
          snapshot: {
            id: SNAP_A_V2,
            markdownContent: MARKDOWN_A,
            extractedWith: "defuddle",
            capturedAt: "2026-11-30T10:00:00.000Z",
          },
          highlights: [],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/documents.updateProgress")) {
        const parsed = z
          .object({ readingProgress: z.number() })
          .parse(readTrpcInput(url, init));
        progressWrites.push(parsed.readingProgress);
        if (progressWrites.length === 1) {
          firstWriteStarted.resolve();
          return firstWriteGate.promise;
        }
        return trpcOk({
          document: {
            id: DOC_A_ID,
            readingProgress: parsed.readingProgress,
            syncSeq: 26,
            syncXid: 411,
            updatedAt: "2026-11-30T10:07:00.000Z",
          },
        });
      }
      if (url.includes("/trpc/projects.list")) return trpcOk({ projects: [] });
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: DOC_A_ID, related: [] });
      }
      return trpcOk({});
    });

    render(<DocumentReaderPage />);
    await waitFor(() => {
      expect(scrollCalls).toEqual([200]);
    });

    setWindowScrollMetrics({
      scrollY: 800,
      scrollHeight: 2000,
      innerHeight: 1000,
    });
    fireEvent.scroll(window);
    await firstWriteStarted.promise;
    expect(progressWrites).toEqual([0.8]);

    setWindowScrollMetrics({
      scrollY: 200,
      scrollHeight: 2000,
      innerHeight: 1000,
    });
    fireEvent.scroll(window);
    await Bun.sleep(450);

    firstWriteGate.resolve(
      trpcOk({
        document: {
          id: DOC_A_ID,
          readingProgress: 0.8,
          syncSeq: 25,
          syncXid: 410,
          updatedAt: "2026-11-30T10:06:00.000Z",
        },
      }),
    );

    await Bun.sleep(450);
    expect(progressWrites).toEqual([0.8]);
  });

  test("preserves a newer selection passage and note when an earlier Highlight save completes", async () => {
    const user = userEvent.setup();
    const saveStarted = Promise.withResolvers<void>();
    const saveGate = Promise.withResolvers<Response>();
    testNavigation.params = { id: DOC_A_ID };

    installFetchMock((url) => {
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            id: DOC_A_ID,
            spaceId: "99999999-9999-4999-8999-999999999999",
            kind: "web",
            title: "Concurrent Selection Draft",
            author: null,
            canonicalUrl: null,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            createdAt: "2026-11-30T10:00:00.000Z",
            updatedAt: "2026-11-30T10:00:00.000Z",
          },
          snapshot: {
            id: SNAP_A_V2,
            markdownContent: MARKDOWN_A,
            extractedWith: "defuddle",
            capturedAt: "2026-11-30T10:00:00.000Z",
          },
          highlights: [],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/highlights.create")) {
        saveStarted.resolve();
        return saveGate.promise;
      }
      if (url.includes("/trpc/projects.list")) return trpcOk({ projects: [] });
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: DOC_A_ID, related: [] });
      }
      return trpcOk({});
    });

    render(<DocumentReaderPage />);
    const blockOne = await waitFor(() => {
      const node = document.querySelector(
        '[data-slot="reader-prose"] [data-reader-block-id="block-1"]',
      );
      expect(node).not.toBeNull();
      return node;
    });
    const blockTwo = document.querySelector(
      '[data-slot="reader-prose"] [data-reader-block-id="block-2"]',
    );
    if (
      !(blockOne instanceof HTMLElement) ||
      !(blockTwo instanceof HTMLElement)
    ) {
      throw new Error("Expected prose blocks");
    }

    const selectBlockText = (blockEl: HTMLElement) => {
      const walker = document.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT);
      const firstText = walker.nextNode();
      if (!(firstText instanceof Text)) {
        throw new Error("Expected text node");
      }
      const range = document.createRange();
      range.setStart(firstText, 0);
      range.setEnd(firstText, Math.min(18, firstText.data.length));
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      fireEvent.mouseUp(document);
    };

    selectBlockText(blockOne);
    const noteInput = await screen.findByLabelText("Selection note");
    await user.type(noteInput, "First note");
    await user.click(
      screen.getByRole("button", { name: "Highlight selection" }),
    );
    await saveStarted.promise;

    selectBlockText(blockTwo);
    await user.clear(noteInput);
    await user.type(noteInput, "Second draft note");

    saveGate.resolve(
      trpcOk({
        highlight: {
          id: "66666666-6666-4666-8666-666666666666",
          documentId: DOC_A_ID,
          text: "First passage",
          note: "First note",
          color: "amber",
          locationStart: "offset:16",
          anchor: null,
          createdAt: "2026-11-30T10:06:00.000Z",
        },
        deduplicated: false,
        recallCardCreated: false,
      }),
    );

    await waitFor(() => {
      const btn = screen.queryByRole("button", { name: "Highlight selection" });
      expect(btn).not.toBeNull();
      expect(btn?.hasAttribute("disabled")).toBe(false);
    });
    expect(
      document.querySelector('[data-slot="selection-highlight-popover"]'),
    ).not.toBeNull();
    const noteAfter = screen.getByLabelText("Selection note");
    expect(noteAfter instanceof HTMLInputElement ? noteAfter.value : "").toBe(
      "Second draft note",
    );
  });

  test("measures and restores readingProgress against reader prose height regardless of tall sidebar content", async () => {
    const progressWrites: number[] = [];
    const scrollCalls: number[] = [];
    Object.defineProperty(window, "scrollTo", {
      configurable: true,
      writable: true,
      value: (options: ScrollToOptions | number) => {
        if (typeof options === "object" && typeof options.top === "number") {
          scrollCalls.push(options.top);
        }
      },
    });
    setWindowScrollMetrics({
      scrollY: 0,
      scrollHeight: 8000,
      innerHeight: 1000,
    });
    testNavigation.params = { id: DOC_A_ID };

    const originalGetBoundingClientRect =
      HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function mockProseRect() {
      if (this.getAttribute("data-slot") === "reader-prose") {
        const top = 200 - window.scrollY;
        return new DOMRect(0, top, 600, 2000);
      }
      return originalGetBoundingClientRect.call(this);
    };

    try {
      installFetchMock((url, init) => {
        if (url.includes("/trpc/documents.get")) {
          return trpcOk({
            document: {
              id: DOC_A_ID,
              spaceId: "99999999-9999-4999-8999-999999999999",
              kind: "web",
              title: "Mobile Stacked Sidebar Reader",
              author: null,
              canonicalUrl: null,
              readingStatus: "inbox",
              brainStatus: "none",
              fetchStatus: "ready",
              readingProgress: 0.5,
              createdAt: "2026-11-30T10:00:00.000Z",
              updatedAt: "2026-11-30T10:00:00.000Z",
            },
            snapshot: {
              id: SNAP_A_V2,
              markdownContent: MARKDOWN_A,
              extractedWith: "defuddle",
              capturedAt: "2026-11-30T10:00:00.000Z",
            },
            highlights: [],
            projectIds: [],
            projects: [],
          });
        }
        if (url.includes("/trpc/documents.updateProgress")) {
          const parsed = z
            .object({ readingProgress: z.number() })
            .parse(readTrpcInput(url, init));
          progressWrites.push(parsed.readingProgress);
          return trpcOk({
            document: {
              id: DOC_A_ID,
              readingProgress: parsed.readingProgress,
              syncSeq: 26,
              syncXid: 411,
              updatedAt: "2026-11-30T10:07:00.000Z",
            },
          });
        }
        if (url.includes("/trpc/projects.list"))
          return trpcOk({ projects: [] });
        if (url.includes("/trpc/brain.relatedHighlights")) {
          return trpcOk({ documentId: DOC_A_ID, related: [] });
        }
        return trpcOk({});
      });

      render(<DocumentReaderPage />);
      await waitFor(() => {
        expect(scrollCalls).toEqual([700]);
      });

      setWindowScrollMetrics({
        scrollY: 1200,
        scrollHeight: 16000,
        innerHeight: 1000,
      });
      fireEvent.scroll(window);
      await waitFor(
        () => {
          expect(progressWrites).toEqual([1]);
        },
        { timeout: 1500 },
      );
    } finally {
      HTMLElement.prototype.getBoundingClientRect =
        originalGetBoundingClientRect;
    }
  });

  test("captures touch selections via selectionchange without requiring mouseup or keyup", async () => {
    testNavigation.params = { id: DOC_A_ID };
    installFetchMock((url) => {
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            id: DOC_A_ID,
            spaceId: "99999999-9999-4999-8999-999999999999",
            kind: "web",
            title: "Touch Selection Reader",
            author: null,
            canonicalUrl: null,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            createdAt: "2026-11-30T10:00:00.000Z",
            updatedAt: "2026-11-30T10:00:00.000Z",
          },
          snapshot: {
            id: SNAP_A_V2,
            markdownContent: MARKDOWN_A,
            extractedWith: "defuddle",
            capturedAt: "2026-11-30T10:00:00.000Z",
          },
          highlights: [],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/projects.list")) return trpcOk({ projects: [] });
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: DOC_A_ID, related: [] });
      }
      return trpcOk({});
    });

    render(<DocumentReaderPage />);
    const blockOne = await waitFor(() => {
      const node = document.querySelector(
        '[data-slot="reader-prose"] [data-reader-block-id="block-1"]',
      );
      expect(node).not.toBeNull();
      return node;
    });
    if (!(blockOne instanceof HTMLElement)) {
      throw new Error("Expected prose block");
    }
    const walker = document.createTreeWalker(blockOne, NodeFilter.SHOW_TEXT);
    const firstText = walker.nextNode();
    if (!(firstText instanceof Text)) {
      throw new Error("Expected text node");
    }
    const range = document.createRange();
    range.setStart(firstText, 0);
    range.setEnd(firstText, Math.min(20, firstText.data.length));
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);

    fireEvent(document, new Event("selectionchange"));

    await waitFor(() => {
      const popover = document.querySelector(
        '[data-slot="selection-highlight-popover"]',
      );
      expect(popover).not.toBeNull();
    });
  });
});

describe("Web Reader polish: skeleton, 404 vs retryable error, origin Back link, triage, temporary inspector, and mod+f [control:b03-reader-polish]", () => {
  test("renders Document-scoped Skeleton while loading, distinct 404 without Retry, and retryable error with recovery", async () => {
    const user = userEvent.setup();
    let resolvePendingDoc: ((res: Response) => void) | null = null;
    let mode: "pending" | "not_found" | "server_error" | "ready" = "pending";

    testNavigation.params = { id: DOC_A_ID };
    testNavigation.searchParams = new URLSearchParams("from=/library");

    installFetchMock((url) => {
      if (url.includes("/trpc/documents.get")) {
        if (mode === "pending") {
          return new Promise<Response>((resolve) => {
            resolvePendingDoc = resolve;
          });
        }
        if (mode === "not_found") {
          return new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Document not found",
                  code: -32004,
                  data: { code: "NOT_FOUND", httpStatus: 404 },
                },
              },
            }),
            { status: 404, headers: { "content-type": "application/json" } },
          );
        }
        if (mode === "server_error") {
          return new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "Database temporarily unavailable",
                  code: -32603,
                  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                },
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        return trpcOk({
          document: {
            id: DOC_B_ID,
            spaceId: "99999999-9999-4999-8999-999999999999",
            kind: "web",
            title: "Recovered Essay",
            author: null,
            canonicalUrl: null,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            createdAt: "2026-11-30T10:00:00.000Z",
            updatedAt: "2026-11-30T10:00:00.000Z",
          },
          snapshot: {
            id: SNAP_B,
            markdownContent: MARKDOWN_B,
            extractedWith: "defuddle",
            capturedAt: "2026-11-30T10:00:00.000Z",
          },
          highlights: [],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/projects.list")) return trpcOk({ projects: [] });
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: DOC_B_ID, related: [] });
      }
      return trpcOk({});
    });

    const view = render(<DocumentReaderPage />);
    expect(document.querySelector('[data-slot="skeleton"]')).not.toBeNull();
    const libraryBackLink = screen.getByRole("link", {
      name: "Back to Library",
    });
    expect(libraryBackLink.getAttribute("href")).toBe("/library");

    await waitFor(() => {
      expect(resolvePendingDoc).not.toBeNull();
    });

    await act(async () => {
      resolvePendingDoc?.(
        new Response(
          JSON.stringify({
            error: {
              json: {
                message: "Document not found",
                code: -32004,
                data: { code: "NOT_FOUND", httpStatus: 404 },
              },
            },
          }),
          { status: 404, headers: { "content-type": "application/json" } },
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    await screen.findByText("Document not found");
    expect(screen.queryByRole("button", { name: /Retry/i })).toBeNull();

    mode = "server_error";
    testNavigation.params = { id: DOC_B_ID };
    testNavigation.searchParams = new URLSearchParams(
      "from=https://evil.com/x",
    );
    await act(async () => {
      view.rerender(<DocumentReaderPage />);
    });

    await screen.findByText("Could not load Document");
    const fallbackBackLink = screen.getByRole("link", {
      name: "Back to Library",
    });
    expect(fallbackBackLink.getAttribute("href")).toBe("/library");

    mode = "ready";
    await user.click(screen.getByRole("button", { name: /Retry Document/i }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
        "Recovered Essay",
      );
    });
  });

  test("supports Triage State actions, restores inspector drafts and focus on Escape, and focuses Find with mod+f [criterion:READ-CONTEXT]", async () => {
    const user = userEvent.setup();
    let readingStatus: "inbox" | "later" | "archived" = "inbox";
    const triagePayloads: {
      readonly documentId: string;
      readonly readingStatus?: string;
      readonly brainStatus?: string;
    }[] = [];

    testNavigation.params = { id: DOC_A_ID };
    testNavigation.searchParams = new URLSearchParams(
      "from=/projects/55555555-5555-4555-8555-555555555501",
    );

    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            id: DOC_A_ID,
            spaceId: "99999999-9999-4999-8999-999999999999",
            kind: "web",
            title: "Polished Reader Article",
            syncSeq: 3,
            author: "Ada Lovelace",
            canonicalUrl: "https://example.com/polished",
            readingStatus,
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            createdAt: "2026-11-30T10:00:00.000Z",
            updatedAt: "2026-11-30T10:00:00.000Z",
          },
          snapshot: {
            id: SNAP_A_V2,
            markdownContent: MARKDOWN_A,
            extractedWith: "defuddle",
            capturedAt: "2026-11-30T10:00:00.000Z",
          },
          highlights: [],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/documents.triage")) {
        const parsed = z
          .object({
            documentId: z.string(),
            readingStatus: z.enum(["inbox", "later", "archived"]).optional(),
            brainStatus: z.enum(["none", "evergreen"]).optional(),
          })
          .parse(readTrpcInput(url, init));
        triagePayloads.push(parsed);
        if (parsed.readingStatus !== undefined) {
          readingStatus = parsed.readingStatus;
        }
        return trpcOk({
          document: {
            id: DOC_A_ID,
            readingStatus,
            brainStatus: parsed.brainStatus ?? "none",
            syncSeq: 3 + triagePayloads.length,
          },
          recallCardsEnrolled: 0,
        });
      }
      if (url.includes("/trpc/projects.list")) return trpcOk({ projects: [] });
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: DOC_A_ID, related: [] });
      }
      return trpcOk({});
    });

    render(<DocumentReaderPage />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
        "Polished Reader Article",
      );
    });

    const projectBackLink = screen.getByRole("link", {
      name: "Back to Project",
    });
    expect(projectBackLink.getAttribute("href")).toBe(
      "/projects/55555555-5555-4555-8555-555555555501",
    );

    await openReaderAction("Move to Later");
    await waitFor(() => {
      expect(triagePayloads).toEqual([
        { documentId: DOC_A_ID, readingStatus: "later" },
      ]);
    });

    await user.click(screen.getByRole("button", { name: "Mark as read" }));
    await waitFor(() => {
      expect(triagePayloads).toHaveLength(2);
      expect(triagePayloads[1]).toEqual({
        documentId: DOC_A_ID,
        readingStatus: "archived",
      });
    });

    const showInspectorBtn = screen.getByRole("button", {
      name: "More document actions",
    });
    expect(showInspectorBtn.getAttribute("aria-expanded")).toBe("false");
    expect(
      screen.queryByRole("textbox", { name: "Highlight passage" }),
    ).toBeNull();
    expect(
      screen.getByRole("link", { name: "Open original" }).getAttribute("href"),
    ).toBe("https://example.com/polished");
    showInspectorBtn.focus();
    await user.keyboard("{Enter}");
    await user.click(
      await screen.findByRole("menuitem", { name: "Highlights and details" }),
    );
    const inspector = await screen.findByRole("dialog", {
      name: "Document inspector",
    });
    expect(inspector.getAttribute("aria-modal")).toBe("true");
    expect(showInspectorBtn.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(
      within(inspector).getByRole("button", { name: "Close inspector" }),
    );
    expect(
      within(inspector).getByRole("heading", { name: "Projects" }).textContent,
    ).toBe("Projects");
    const highlightDraftInput = within(inspector).getByRole("textbox", {
      name: "Highlight passage",
    });
    await user.type(highlightDraftInput, "Unsaved highlight draft text");

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Document inspector" }),
      ).toBeNull();
      expect(document.activeElement).toBe(showInspectorBtn);
    });
    expect(showInspectorBtn.getAttribute("aria-expanded")).toBe("false");

    await openReaderAction("Highlights and details");
    const restoredDraftInput = screen.getByRole("textbox", {
      name: "Highlight passage",
    });
    expect(
      restoredDraftInput instanceof HTMLTextAreaElement
        ? restoredDraftInput.value
        : "",
    ).toBe("Unsaved highlight draft text");
    await user.click(screen.getByRole("button", { name: "Close inspector" }));
    await waitFor(() => expect(document.activeElement).toBe(showInspectorBtn));

    const findToggle = screen.getByRole("button", { name: "Find in Document" });
    expect(findToggle.getAttribute("aria-label")).toBeNull();
    expect(findToggle.getAttribute("aria-keyshortcuts")).toBeTruthy();

    fireEvent.keyDown(document.body, { key: "f", code: "KeyF", ctrlKey: true });
    const findInput = await screen.findByRole("textbox", {
      name: "Search passage text",
    });
    expect(document.activeElement).toBe(findInput);

    findToggle.focus();
    expect(document.activeElement).toBe(findToggle);
    fireEvent.keyDown(findToggle, { key: "f", code: "KeyF", ctrlKey: true });
    expect(document.activeElement).toBe(findInput);
  });

  test("treats a non-UUID document route parameter as Not Found without Retry and without API fetch", async () => {
    testNavigation.params = { id: "not-a-valid-uuid" };
    testNavigation.searchParams = new URLSearchParams();
    let apiCalls = 0;
    installFetchMock(() => {
      apiCalls += 1;
      return trpcOk({});
    });

    render(<DocumentReaderPage />);
    await screen.findByText("Document not found");
    expect(screen.queryByRole("button", { name: /Retry/i })).toBeNull();
    expect(apiCalls).toBe(0);
  });

  test("wires ?from= origin from real portal DocumentListCard links into Reader Back link", async () => {
    const { DocumentListCard } =
      await import("../components/document-list-card");
    const doc = {
      id: DOC_A_ID,
      spaceId: "00000000-0000-4000-8000-000000000001",
      kind: "pdf" as const,
      title: "Library Origin Paper",
      author: "Grace Hopper",
      canonicalUrl: "https://example.com/paper.pdf",
      readingStatus: "archived" as const,
      brainStatus: "evergreen" as const,
      fetchStatus: "ready" as const,
      fetchError: null,
      readingProgress: 0.4,
      lastReadAt: null,
      metadata: {},
      createdAt: "2026-11-30T10:00:00.000Z",
      updatedAt: "2026-11-30T10:00:00.000Z",
    };

    const { unmount } = render(
      <DocumentListCard
        doc={doc}
        fromPath="/library?format=pdf"
        onTriage={() => {}}
      />,
    );
    const cardLink = screen.getByRole("link", { name: "Library Origin Paper" });
    const href = cardLink.getAttribute("href") ?? "";
    expect(href).toBe(
      `/documents/${DOC_A_ID}?from=${encodeURIComponent("/library?format=pdf")}`,
    );
    unmount();

    const parsedHref = new URL(href, "http://almetia.local");
    testNavigation.params = { id: DOC_A_ID };
    testNavigation.searchParams = parsedHref.searchParams;
    installFetchMock((url) => {
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            ...doc,
            metadata: {},
          },
          snapshot: {
            id: SNAP_A_V2,
            markdownContent: MARKDOWN_A,
            extractedWith: "defuddle",
            capturedAt: "2026-11-30T10:00:00.000Z",
          },
          highlights: [],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/projects.list")) return trpcOk({ projects: [] });
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: DOC_A_ID, related: [] });
      }
      return trpcOk({});
    });

    render(<DocumentReaderPage />);
    const backLink = await screen.findByRole("link", {
      name: "Back to Library",
    });
    expect(backLink.getAttribute("href")).toBe("/library?format=pdf");
  });

  test("renders inline Markdown styles inside ReaderSurface while keeping DOM selection UTF-16 offsets byte-identical across styles, emoji, Highlight, and Find marks [control:b04-reader-offset-parity]", async () => {
    const user = userEvent.setup();
    const styledMarkdown = [
      "# Inline **Styled** Title",
      "",
      'Study **bold 🧪 notes**, *italic recall*, ~~old draft~~, `code span`, [Evergreen](almetia://note/11111111-1111-4111-8111-111111111111), [Ref](HTTPS://example.com/guide "Guide"), and [Blocked](javascript:void).',
    ].join("\n");
    const projection = projectMarkdownToReaderText(styledMarkdown);
    const hlTarget = "bold 🧪 notes, italic recall";
    const hlStart = projection.plainText.indexOf(hlTarget);
    const hlEnd = hlStart + hlTarget.length;
    const createdHighlights: unknown[] = [];

    testNavigation.params = { id: DOC_A_ID };
    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            id: DOC_A_ID,
            spaceId: "99999999-9999-4999-8999-999999999999",
            kind: "web",
            title: "Inline Styled Title",
            author: "Ada Lovelace",
            canonicalUrl: "https://example.com/styled",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0,
            createdAt: "2026-11-30T10:00:00.000Z",
            updatedAt: "2026-11-30T10:00:00.000Z",
          },
          snapshot: {
            id: SNAP_A_V2,
            markdownContent: styledMarkdown,
            sanitizedHtml: null,
            contentHash: "styled-hash",
            extractedWith: "defuddle",
            syncSeq: 15,
            syncXid: 405,
            capturedAt: "2026-11-30T10:00:00.000Z",
          },
          highlights: [
            {
              id: "55555555-5555-4555-8555-555555555561",
              documentId: DOC_A_ID,
              text: hlTarget,
              note: null,
              color: "amber",
              locationStart: `offset:${hlStart}`,
              anchor: {
                snapshotId: SNAP_A_V2,
                exact: hlTarget,
                prefix: "Study ",
                suffix: ", old draft",
                startOffset: hlStart,
                endOffset: hlEnd,
              },
              createdAt: "2026-11-30T10:00:00.000Z",
            },
          ],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/projects.list")) return trpcOk({ projects: [] });
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: DOC_A_ID, related: [] });
      }
      if (url.includes("/trpc/highlights.create")) {
        createdHighlights.push(readTrpcInput(url, init));
        return trpcOk({
          highlight: {
            id: "55555555-5555-4555-8555-555555555562",
            documentId: DOC_A_ID,
            text: "italic recall, old draft, code span, Evergreen",
            note: null,
            color: "amber",
            locationStart: "offset:36",
            anchor: null,
            createdAt: "2026-11-30T10:01:00.000Z",
          },
          deduplicated: false,
          recallCardCreated: true,
        });
      }
      return trpcOk({});
    });

    render(<DocumentReaderPage />);

    const proseEl = await waitFor(() => {
      const node = document.querySelector('[data-slot="reader-prose"]');
      expect(node).toBeTruthy();
      return node;
    });
    if (!(proseEl instanceof HTMLElement)) return;

    await user.click(screen.getByRole("button", { name: "Find in Document" }));
    await user.type(
      screen.getByRole("textbox", { name: "Search passage text" }),
      "recall",
    );
    await waitFor(() => {
      expect(screen.getByText("1 / 1")).toBeTruthy();
    });

    const block1 = proseEl.querySelector('[data-reader-block-id="block-1"]');
    expect(block1).toBeTruthy();
    if (!(block1 instanceof HTMLElement)) return;

    expect(block1.querySelector("strong")?.textContent).toBe("bold 🧪 notes");
    expect(block1.querySelector("em")).toBeTruthy();
    expect(block1.querySelector("del")?.textContent).toBe("old draft");
    expect(block1.querySelector("code")?.textContent).toBe("code span");

    const anchors = Array.from(block1.querySelectorAll("a"));
    expect(anchors.map((el) => el.getAttribute("href"))).toEqual([
      "/notes/11111111-1111-4111-8111-111111111111",
      "HTTPS://example.com/guide",
    ]);
    expect(anchors[1]?.getAttribute("target")).toBe("_blank");
    expect(anchors[1]?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(block1.textContent).toBe(projection.blocks[1]?.text ?? "");

    const walker = document.createTreeWalker(block1, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    let node = walker.nextNode();
    while (node !== null) {
      if (node instanceof Text) {
        textNodes.push(node);
      }
      node = walker.nextNode();
    }
    const startNode = textNodes.find((t) => t.data.includes("italic "));
    const endNode = textNodes.find((t) => t.data.includes("Evergreen"));
    expect(startNode).toBeDefined();
    expect(endNode).toBeDefined();
    if (startNode === undefined || endNode === undefined) return;

    const range = document.createRange();
    range.setStart(startNode, startNode.data.indexOf("italic "));
    range.setEnd(
      endNode,
      endNode.data.indexOf("Evergreen") + "Evergreen".length,
    );
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    fireEvent.mouseUp(proseEl);

    await waitFor(() => {
      expect(
        document.querySelector('[data-slot="selection-highlight-popover"]'),
      ).toBeTruthy();
    });
    await user.click(
      screen.getByRole("button", { name: "Highlight selection" }),
    );
    await waitFor(() => {
      expect(createdHighlights).toHaveLength(1);
    });

    const SavedSchema = z.object({
      anchor: z.object({
        exact: z.string(),
        startOffset: z.number(),
        endOffset: z.number(),
      }),
    });
    const saved = SavedSchema.parse(createdHighlights[0]);
    expect(saved.anchor.exact).toBe(
      "italic recall, old draft, code span, Evergreen",
    );
    expect(
      projection.plainText.slice(
        saved.anchor.startOffset,
        saved.anchor.endOffset,
      ),
    ).toBe(saved.anchor.exact);
    expect(saved.anchor.startOffset).toBe(
      projection.plainText.indexOf(saved.anchor.exact),
    );
  });

  test("renders signed almetia-media figures with 403 refresh, KaTeX math with exact post-math Highlight offsets, sup/sub, Mermaid diagrams, and Refresh copy action [criterion:B08-UI-1] [prop:b08-web-reader-render] [control:b08-web-reader-render]", async () => {
    const user = userEvent.setup();
    const mediaDiagramId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const mediaEmptyAltId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const richMarkdown = [
      "Runtime is $O(n * log(n)^{1+\\epsilon})$ with O(n<sup>9/4</sup>) and exact anchor target after math.",
      "",
      `![FFT Butterfly Diagram](almetia-media:${mediaDiagramId})`,
      "",
      `![](almetia-media:${mediaEmptyAltId})`,
      "",
      "$$",
      "\\begin{aligned}",
      "= \\frac{1}{2} * 2 * 123 \\\\ = 123",
      "\\end{aligned}",
      "$$",
      "",
      "```mermaid",
      "graph TD",
      "  A[Input] --> B[FFT]",
      "```",
    ].join("\n");
    const projection = projectMarkdownToReaderText(richMarkdown);
    const createdHighlights: unknown[] = [];
    let resolveCount = 0;
    let refreshCalled = 0;

    testNavigation.params = { id: DOC_A_ID };
    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            id: DOC_A_ID,
            spaceId: "99999999-9999-4999-8999-999999999999",
            kind: "web",
            title: "Sub-n-log-n Multiplication",
            author: "Vitalik Buterin",
            canonicalUrl: "https://vitalik.eth.limo/math.html",
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            createdAt: "2026-12-08T10:00:00.000Z",
            updatedAt: "2026-12-08T10:00:00.000Z",
          },
          snapshot: {
            id: SNAP_A_V2,
            markdownContent: richMarkdown,
            sanitizedHtml: null,
            contentHash: "math-hash",
            extractedWith: "defuddle",
            syncSeq: 20,
            syncXid: 410,
            capturedAt: "2026-12-08T10:00:00.000Z",
          },
          highlights: [],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/media.resolve")) {
        resolveCount += 1;
        const version = resolveCount;
        return trpcOk({
          items: [
            {
              mediaId: mediaDiagramId,
              url: `https://storage.almetia.test/sign/diagram-v${version}.png`,
              mimeType: "image/png",
              byteSize: 24500,
              width: 1272,
              height: 736,
              contentHash: "a".repeat(64),
              expiresAt: "2026-12-08T10:10:00.000Z",
            },
            {
              mediaId: mediaEmptyAltId,
              url: `https://storage.almetia.test/sign/empty-v${version}.png`,
              mimeType: "image/png",
              byteSize: 18400,
              width: 800,
              height: 600,
              contentHash: "b".repeat(64),
              expiresAt: "2026-12-08T10:10:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/documents.refresh")) {
        refreshCalled += 1;
        return trpcOk({
          queued: true,
          reason: "queued",
          documentId: DOC_A_ID,
        });
      }
      if (url.includes("/trpc/highlights.create")) {
        const parsedBody = z
          .object({ json: z.unknown() })
          .parse(JSON.parse(String(init?.body ?? "{}")));
        createdHighlights.push(parsedBody.json);
        return trpcOk({
          highlight: {
            id: "55555555-5555-4555-8555-555555555599",
            documentId: DOC_A_ID,
            text: "exact anchor target",
            note: null,
            color: "amber",
            locationStart: "offset:0",
            anchor: null,
            createdAt: "2026-12-08T10:01:00.000Z",
          },
          recallCardCreated: false,
        });
      }
      if (url.includes("/trpc/projects.list")) {
        return trpcOk({ projects: [] });
      }
      if (url.includes("/trpc/projects.suggestForItem")) {
        return trpcOk({ suggestions: [] });
      }
      if (url.includes("/trpc/learning.listEnrolmentsForSubjects")) {
        return trpcOk({ enrolments: [] });
      }
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ related: [] });
      }
      return trpcOk({});
    });

    const { container } = render(<DocumentReaderPage />);

    await waitFor(() => {
      const imgs = container.querySelectorAll(
        '[data-slot="reader-media-figure"] img',
      );
      expect(imgs).toHaveLength(2);
      expect(imgs[0]?.getAttribute("src")).toBe(
        "https://storage.almetia.test/sign/diagram-v1.png",
      );
    });

    const firstImg = container.querySelector(
      '[data-slot="reader-media-figure"] img',
    );
    expect(firstImg).not.toBeNull();
    if (firstImg !== null) {
      fireEvent.error(firstImg);
    }
    await waitFor(() => {
      expect(
        container
          .querySelector('[data-slot="reader-media-figure"] img')
          ?.getAttribute("src"),
      ).toBe("https://storage.almetia.test/sign/diagram-v2.png");
    });

    expect(
      container.querySelectorAll('[data-slot="math-inline"] .katex').length,
    ).toBe(1);
    expect(
      container.querySelectorAll('[data-slot="math-block"] .katex').length,
    ).toBe(1);
    expect(container.querySelector("sup")?.textContent).toBe("9/4");
    expect(
      container.querySelector('[data-slot="mermaid-diagram"] svg'),
    ).not.toBeNull();

    const proseEl = container.querySelector('[data-slot="reader-prose"]');
    expect(proseEl).not.toBeNull();
    const block0 = container.querySelector('[data-reader-block-id="block-0"]');
    expect(block0).not.toBeNull();
    if (proseEl !== null && block0 !== null) {
      const walker = document.createTreeWalker(block0, NodeFilter.SHOW_TEXT);
      let targetTextNode: Text | null = null;
      let node = walker.nextNode();
      while (node !== null) {
        if (
          node instanceof Text &&
          (node.textContent ?? "").includes("exact anchor target")
        ) {
          targetTextNode = node;
          break;
        }
        node = walker.nextNode();
      }
      expect(targetTextNode).not.toBeNull();
      if (targetTextNode !== null) {
        const idx =
          targetTextNode.textContent?.indexOf("exact anchor target") ?? 0;
        const range = document.createRange();
        range.setStart(targetTextNode, idx);
        range.setEnd(targetTextNode, idx + "exact anchor target".length);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        fireEvent.mouseUp(proseEl);

        await waitFor(() => {
          expect(
            document.querySelector('[data-slot="selection-highlight-popover"]'),
          ).toBeTruthy();
        });
        await user.click(
          screen.getByRole("button", { name: "Highlight selection" }),
        );
        await waitFor(() => {
          expect(createdHighlights).toHaveLength(1);
        });
        const SavedSchema = z.object({
          anchor: z.object({
            exact: z.string(),
            startOffset: z.number(),
            endOffset: z.number(),
          }),
        });
        const saved = SavedSchema.parse(createdHighlights[0]);
        expect(saved.anchor.exact).toBe("exact anchor target");
        expect(saved.anchor.startOffset).toBe(
          projection.plainText.indexOf("exact anchor target"),
        );
      }
    }

    await openReaderAction("Refresh copy");
    await waitFor(() => {
      expect(refreshCalled).toBe(1);
    });
  });

  test("keeps Find inside inline math atomic, bounds ReaderMediaFigure retry to 1 attempt, and hides Refresh copy on non-web Documents", async () => {
    const user = userEvent.setup();
    const mediaFailId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const mediaSameId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    let resolveCalls = 0;

    testNavigation.params = { id: DOC_A_ID };
    installFetchMock((url) => {
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            id: DOC_A_ID,
            spaceId: "99999999-9999-4999-8999-999999999999",
            kind: "book",
            title: "Imported Book With URL",
            author: null,
            canonicalUrl: "https://books.example.com/book-1",
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            createdAt: "2026-12-08T10:00:00.000Z",
            updatedAt: "2026-12-08T10:00:00.000Z",
          },
          snapshot: {
            id: SNAP_A_V2,
            markdownContent: [
              "Let $x + x$ run with [![chart](almetia-media:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee)](https://example.com/full) inline.",
              "",
              "```math",
              "\\alpha + \\beta",
              "```",
              "",
              `![Changing Failing](almetia-media:${mediaFailId})`,
              "",
              `![Same URL Failing](almetia-media:${mediaSameId})`,
            ].join("\n"),
            sanitizedHtml: null,
            contentHash: "book-math-hash",
            extractedWith: "epub",
            syncSeq: 21,
            syncXid: 411,
            capturedAt: "2026-12-08T10:00:00.000Z",
          },
          highlights: [
            {
              id: "55555555-5555-4555-8555-555555555588",
              text: "\\alpha + \\beta",
              note: null,
              color: "amber",
              locationStart: "offset:18",
              anchor: {
                snapshotId: SNAP_A_V2,
                exact: "\\alpha + \\beta",
                prefix: "Let x + x run with chart inline.\n\n",
                suffix: "",
                startOffset: 34,
                endOffset: 48,
              },
              createdAt: "2026-12-08T10:00:00.000Z",
            },
          ],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/media.resolve")) {
        resolveCalls += 1;
        return trpcOk({
          items: [
            {
              mediaId: mediaFailId,
              url: `https://storage.almetia.test/sign/fail-v${resolveCalls}.png`,
              mimeType: "image/png",
              byteSize: 1000,
              width: 400,
              height: 200,
              contentHash: "c".repeat(64),
              expiresAt: "2026-12-08T10:10:00.000Z",
            },
            {
              mediaId: mediaSameId,
              url: "https://storage.almetia.test/sign/same-static.png",
              mimeType: "image/png",
              byteSize: 1000,
              width: 400,
              height: 200,
              contentHash: "d".repeat(64),
              expiresAt: "2026-12-08T10:10:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/projects.list")) return trpcOk({ projects: [] });
      if (url.includes("/trpc/projects.suggestForItem")) {
        return trpcOk({ suggestions: [] });
      }
      if (url.includes("/trpc/learning.listEnrolmentsForSubjects")) {
        return trpcOk({ enrolments: [] });
      }
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ related: [] });
      }
      return trpcOk({});
    });

    const { container } = render(<DocumentReaderPage />);
    await waitFor(() => {
      expect(
        container.querySelectorAll('[data-slot="reader-media-figure"] img'),
      ).toHaveLength(2);
    });

    await user.click(
      screen.getByRole("button", { name: "More document actions" }),
    );
    expect(screen.queryByRole("menuitem", { name: "Refresh copy" })).toBeNull();
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: "Find in Document" }));
    const findInput = screen.getByRole("textbox", {
      name: "Search passage text",
    });
    await user.type(findInput, "x");
    await waitFor(() => {
      expect(
        container.querySelectorAll('[data-slot="math-inline"] .katex'),
      ).toHaveLength(1);
      expect(
        container.querySelector('[data-find-match-index="0"]'),
      ).not.toBeNull();
    });
    await user.click(screen.getByRole("button", { name: "Next match" }));
    await waitFor(() => {
      expect(
        container.querySelector('[data-find-match-index="1"]'),
      ).not.toBeNull();
      expect(
        container.querySelectorAll('[data-slot="math-inline"] .katex'),
      ).toHaveLength(1);
    });

    await user.clear(findInput);
    await user.type(findInput, "chart");
    await waitFor(() => {
      const inlineMediaMatch = container.querySelector(
        '[data-find-match-index="0"] a[href="https://example.com/full"] [data-media-id="eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"]',
      );
      expect(inlineMediaMatch).not.toBeNull();
    });

    await user.clear(findInput);
    await user.type(findInput, "alpha");
    await waitFor(() => {
      const mathBlockMatch = container.querySelector(
        '[data-reader-block-id="block-1"][data-find-match-index="0"]',
      );
      expect(mathBlockMatch).not.toBeNull();
      expect(mathBlockMatch?.getAttribute("data-highlight-ids")).toContain(
        "55555555-5555-4555-8555-555555555588",
      );
    });

    const imgs = container.querySelectorAll(
      '[data-slot="reader-media-figure"] img',
    );
    const changingImg = imgs[0];
    const sameImg = imgs[1];
    expect(changingImg).toBeDefined();
    expect(sameImg).toBeDefined();

    if (changingImg !== undefined) {
      fireEvent.error(changingImg);
    }
    await waitFor(() => {
      expect(
        container
          .querySelector('[data-slot="reader-media-figure"] img')
          ?.getAttribute("src"),
      ).toBe("https://storage.almetia.test/sign/fail-v2.png");
    });

    const retriedImg = container.querySelector(
      '[data-slot="reader-media-figure"] img',
    );
    if (retriedImg !== null) {
      fireEvent.error(retriedImg);
    }
    await waitFor(() => {
      expect(
        container.querySelectorAll('[data-slot="reader-media-figure"] img'),
      ).toHaveLength(1);
    });
    const callsAfterFirstFallback = resolveCalls;

    if (sameImg !== undefined) {
      fireEvent.error(sameImg);
    }
    await waitFor(() => {
      expect(
        container.querySelectorAll('[data-slot="reader-media-figure"] img'),
      ).toHaveLength(0);
    });
    expect(resolveCalls).toBe(callsAfterFirstFallback + 1);
  });

  test("[control:reader-drag-no-shift] defers selection capture during pointer drag, keeps popover out of prose flow, and preserves keyboard and programmatic selection [criterion:BUG-157-1]", async () => {
    const user = userEvent.setup();
    const multiParagraphMarkdown = [
      "# Pointer Selection Stability",
      "",
      "First paragraph establishes steady reading geometry across lines.",
      "",
      "Second paragraph carries the target phrase for drag selection verification.",
    ].join("\n");
    const createdHighlights: unknown[] = [];

    testNavigation.params = { id: DOC_A_ID };
    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            id: DOC_A_ID,
            spaceId: "99999999-9999-4999-8999-999999999999",
            kind: "web",
            title: "Pointer Selection Stability",
            author: null,
            canonicalUrl: null,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0,
            createdAt: "2026-11-30T10:00:00.000Z",
            updatedAt: "2026-11-30T10:00:00.000Z",
          },
          snapshot: {
            id: SNAP_A_V2,
            markdownContent: multiParagraphMarkdown,
            extractedWith: "defuddle",
            capturedAt: "2026-11-30T10:00:00.000Z",
          },
          highlights: [],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/projects.list")) return trpcOk({ projects: [] });
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: DOC_A_ID, related: [] });
      }
      if (url.includes("/trpc/highlights.create")) {
        createdHighlights.push(readTrpcInput(url, init));
        return trpcOk({
          highlight: {
            id: "55555555-5555-4555-8555-555555555599",
            documentId: DOC_A_ID,
            text: "steady reading geometry",
            note: null,
            color: "amber",
            locationStart: "offset:40",
            anchor: null,
            createdAt: "2026-11-30T10:05:00.000Z",
          },
        });
      }
      return trpcOk({});
    });

    render(<DocumentReaderPage />);
    await waitFor(() => {
      expect(
        document.querySelector(
          '[data-slot="reader-prose"] [data-reader-block-id="block-1"]',
        ),
      ).not.toBeNull();
    });

    const proseEl = document.querySelector('[data-slot="reader-prose"]');
    const block1 = proseEl?.querySelector('[data-reader-block-id="block-1"]');
    const block2 = proseEl?.querySelector('[data-reader-block-id="block-2"]');
    expect(proseEl instanceof HTMLElement).toBe(true);
    expect(block1 instanceof HTMLElement).toBe(true);
    expect(block2 instanceof HTMLElement).toBe(true);
    if (
      !(proseEl instanceof HTMLElement) ||
      !(block1 instanceof HTMLElement) ||
      !(block2 instanceof HTMLElement)
    ) {
      return;
    }

    const selectPhrase = (block: HTMLElement, phrase: string) => {
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      const textNode = walker.nextNode();
      expect(textNode instanceof Text).toBe(true);
      if (!(textNode instanceof Text)) return;
      const start = textNode.data.indexOf(phrase);
      expect(start).toBeGreaterThanOrEqual(0);
      const range = document.createRange();
      range.setStart(textNode, start);
      range.setEnd(textNode, start + phrase.length);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    };

    fireEvent.pointerDown(block1, { button: 0, pointerType: "mouse" });
    fireEvent.mouseDown(block1, { button: 0 });
    selectPhrase(block1, "steady reading geometry");
    act(() => {
      document.dispatchEvent(new Event("selectionchange"));
      document.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift" }));
      window.dispatchEvent(
        new MouseEvent("mouseup", { button: 2, buttons: 1, bubbles: true }),
      );
    });
    expect(
      document.querySelector('[data-slot="selection-highlight-popover"]') ===
        null,
    ).toBe(true);

    fireEvent.pointerUp(window, { button: 0, pointerType: "mouse" });
    fireEvent.mouseUp(window, { button: 0 });

    const popover = document.querySelector(
      '[data-slot="selection-highlight-popover"]',
    );
    expect(popover !== null).toBe(true);
    expect(popover?.className.split(/\s+/)).toContain("fixed");
    expect(popover?.textContent).toContain("steady reading geometry");

    await user.click(screen.getByRole("button", { name: "Dismiss selection" }));
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift" }));
    });
    expect(
      document.querySelector('[data-slot="selection-highlight-popover"]') ===
        null,
    ).toBe(true);

    selectPhrase(block2, "target phrase");
    act(() => {
      document.dispatchEvent(new Event("selectionchange"));
      document.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowRight" }));
    });
    const keyboardPopover = document.querySelector(
      '[data-slot="selection-highlight-popover"]',
    );
    expect(keyboardPopover?.textContent).toContain("target phrase");

    await user.click(screen.getByRole("button", { name: "Dismiss selection" }));
    window.getSelection()?.removeAllRanges();

    selectPhrase(block1, "steady reading geometry");
    act(() => {
      document.dispatchEvent(new Event("selectionchange"));
    });
    const programmaticPopover = document.querySelector(
      '[data-slot="selection-highlight-popover"]',
    );
    expect(programmaticPopover?.textContent).toContain(
      "steady reading geometry",
    );

    await user.click(
      screen.getByRole("button", { name: "Highlight selection" }),
    );
    await waitFor(() => {
      expect(createdHighlights).toHaveLength(1);
    });
  });

  test("[control:reader-pinned-controls-ui] keeps sticky dock controls reachable, preserves saved progress across upward scroll and Find jumps, anchors typography reflow, and persists explicit set-here [criterion:TYPO-ANCHOR-1] [criterion:PROG-JUMP-1] [criterion:UI-A11Y-1]", async () => {
    const user = userEvent.setup();
    const writes: number[] = [];
    const scrollCalls: number[] = [];

    Reflect.set(window, "scrollTo", (options?: ScrollToOptions | number) => {
      if (
        typeof options === "object" &&
        options !== null &&
        typeof options.top === "number"
      ) {
        scrollCalls.push(options.top);
      }
    });

    setWindowScrollMetrics({
      scrollY: 0,
      scrollHeight: 2000,
      innerHeight: 1000,
    });
    testNavigation.params = { id: DOC_A_ID };

    installFetchMock((url, init) => {
      if (url.includes("/trpc/documents.get")) {
        return trpcOk({
          document: {
            id: DOC_A_ID,
            spaceId: "99999999-9999-4999-8999-999999999999",
            kind: "web",
            title: "Pinned Dock Article",
            author: "Ada Lovelace",
            canonicalUrl: "https://example.com/pinned-dock",
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
            readingProgress: 0.6,
            createdAt: "2026-12-13T10:00:00.000Z",
            updatedAt: "2026-12-13T10:00:00.000Z",
          },
          snapshot: {
            id: SNAP_A_V2,
            markdownContent: MARKDOWN_A,
            extractedWith: "defuddle",
            capturedAt: "2026-12-13T10:00:00.000Z",
          },
          highlights: [],
          projectIds: [],
          projects: [],
        });
      }
      if (url.includes("/trpc/documents.updateProgress")) {
        const parsed = z
          .object({ readingProgress: z.number() })
          .parse(readTrpcInput(url, init));
        writes.push(parsed.readingProgress);
        return trpcOk({
          document: {
            id: DOC_A_ID,
            readingProgress: parsed.readingProgress,
            syncSeq: 30,
            syncXid: 500,
            updatedAt: "2026-12-13T10:01:00.000Z",
          },
        });
      }
      if (url.includes("/trpc/projects.list")) return trpcOk({ projects: [] });
      if (url.includes("/trpc/brain.relatedHighlights")) {
        return trpcOk({ documentId: DOC_A_ID, related: [] });
      }
      return trpcOk({});
    });

    const view = render(<DocumentReaderPage />);
    await waitFor(() => {
      expect(scrollCalls).toEqual([600]);
    });

    const dock = view.container.querySelector(
      '[data-slot="reader-sticky-dock"]',
    );
    expect(dock).not.toBeNull();
    expect(dock?.className).toContain("sticky");

    setWindowScrollMetrics({
      scrollY: 150,
      scrollHeight: 2000,
      innerHeight: 1000,
    });
    fireEvent.scroll(window);
    await Bun.sleep(450);

    expect(writes).toEqual([]);
    const returnButton = screen.getByRole("button", {
      name: "Return to 60% saved reading position",
    });
    expect(returnButton).toBeDefined();

    await user.click(returnButton);
    expect(scrollCalls).toEqual([600, 600]);
    expect(writes).toEqual([]);
    expect(
      screen.queryByRole("button", {
        name: "Return to 60% saved reading position",
      }),
    ).toBeNull();

    setWindowScrollMetrics({
      scrollY: 600,
      scrollHeight: 2000,
      innerHeight: 1000,
    });
    const firstBlock = view.container.querySelector(
      '[data-slot="reader-prose"] [data-reader-block-id]',
    );
    expect(firstBlock instanceof HTMLElement).toBe(true);
    if (firstBlock instanceof HTMLElement) {
      firstBlock.getBoundingClientRect = () => {
        const isSans =
          firstBlock
            .closest('[data-slot="reader-prose"]')
            ?.className.includes("font-sans") ?? false;
        const blockTop = isSans ? 240 : 180;
        return {
          top: blockTop,
          bottom: blockTop + 120,
          height: 120,
          left: 0,
          right: 600,
          width: 600,
          x: 0,
          y: blockTop,
          toJSON: () => ({}),
        };
      };
    }

    await user.click(
      screen.getByRole("button", { name: "Reading appearance" }),
    );
    await user.click(screen.getByRole("button", { name: "Sans" }));

    await waitFor(() => {
      expect(scrollCalls.at(-1)).toBe(660);
    });
    await Bun.sleep(450);
    expect(writes).toEqual([]);

    setWindowScrollMetrics({
      scrollY: 200,
      scrollHeight: 2000,
      innerHeight: 1000,
    });
    fireEvent.scroll(window);
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: /Reading position/ }));
    await user.click(
      screen.getByRole("button", {
        name: "Set here (20% saved reading position)",
      }),
    );
    await waitFor(() => {
      expect(writes).toEqual([0.2]);
    });

    setWindowScrollMetrics({
      scrollY: 950,
      scrollHeight: 1950,
      innerHeight: 1000,
    });
    if (firstBlock instanceof HTMLElement) {
      firstBlock.getBoundingClientRect = () => ({
        top: -200,
        bottom: -80,
        height: 120,
        left: 0,
        right: 600,
        width: 600,
        x: 0,
        y: -200,
        toJSON: () => ({}),
      });
    }
    await user.click(
      screen.getByRole("button", { name: "Reading appearance" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Mono" }));
    fireEvent.scroll(window);
    await Bun.sleep(450);
    expect(writes).toEqual([0.2]);
  });
});
