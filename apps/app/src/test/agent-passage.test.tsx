import { afterEach, expect, test } from "bun:test";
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
  waitFor,
} from "./setup";

const { default: DocumentReaderPage } =
  await import("../app/(portal)/documents/[id]/page");
const { default: HighlightDetailPage } =
  await import("../app/(portal)/highlights/[id]/page");

const fetchBefore = globalThis.fetch;
const scrollBefore = window.scrollTo;
const scrollYBefore = Object.getOwnPropertyDescriptor(window, "scrollY");
const locateBefore = HTMLElement.prototype.scrollIntoView;
const originalHeight = Object.getOwnPropertyDescriptor(
  document.documentElement,
  "scrollHeight",
);
const documentId = "11111111-1111-4111-8111-111111111111";
const highlightId = "22222222-2222-4222-8222-222222222222";
const snapshotId = "33333333-3333-4333-8333-333333333333";
const saved = {
  id: highlightId,
  documentId,
  text: "A steady rhythm",
  anchor: {
    snapshotId,
    exact: "A steady rhythm",
    startOffset: 0,
    endOffset: 15,
    prefix: "",
    suffix: "",
  },
  note: null,
  color: "amber",
  createdAt: "2026-12-01T00:00:00Z",
};
const detail = {
  document: {
    id: documentId,
    spaceId: "44444444-4444-4444-8444-444444444444",
    title: "The rhythm of reading",
    kind: "web",
    author: null,
    canonicalUrl: null,
    readingStatus: "later",
    brainStatus: "none",
    fetchStatus: "ready",
    readingProgress: 0.2,
    readingProgressUnit: "utf16",
    createdAt: saved.createdAt,
    updatedAt: saved.createdAt,
  },
  snapshot: {
    id: "55555555-5555-4555-8555-555555555555",
    markdownContent: "New introduction.\n\nA steady rhythm helps.",
    extractedWith: "defuddle",
    capturedAt: saved.createdAt,
  },
  highlights: [],
};

function openLink(highlights: readonly unknown[], copy: unknown = detail) {
  testNavigation.params = { id: documentId };
  testNavigation.searchParams = new URLSearchParams({ highlight: highlightId });
  const effects: unknown[] = [];
  Reflect.set(
    globalThis,
    "fetch",
    async (request: string | URL | Request, init?: RequestInit) => {
      const url = request instanceof Request ? request.url : request.toString();
      if (url.includes("/trpc/highlights.list")) {
        effects.push(readTrpcInput(url, init));
        return trpcOk({ highlights });
      }
      if (url.includes("/trpc/documents.get")) {
        effects.push(readTrpcInput(url, init));
        return trpcOk(copy);
      }
      if (url.includes("/trpc/documents.updateProgress")) {
        effects.push(readTrpcInput(url, init));
        return trpcOk({
          document: {
            ...detail.document,
            readingProgress: 1,
            syncSeq: 2,
            syncXid: 3,
          },
        });
      }
      return trpcOk({ projects: [], suggestions: [], enrolments: [] });
    },
  );
  return effects;
}

afterEach(() => {
  cleanup();
  globalThis.fetch = fetchBefore;
  window.scrollTo = scrollBefore;
  HTMLElement.prototype.scrollIntoView = locateBefore;
  if (scrollYBefore) Object.defineProperty(window, "scrollY", scrollYBefore);
  if (originalHeight) {
    Object.defineProperty(
      document.documentElement,
      "scrollHeight",
      originalHeight,
    );
  } else {
    Reflect.deleteProperty(document.documentElement, "scrollHeight");
  }
  testNavigation.params = {};
  testNavigation.searchParams = new URLSearchParams();
});

test("a citation restores the saved place before it locates a passage in a changed copy [control:agent-passage]", async () => {
  const effects = openLink([saved]);
  Object.defineProperty(document.documentElement, "scrollHeight", {
    configurable: true,
    value: window.innerHeight + 1000,
  });
  function scroll(top: number) {
    Object.defineProperty(window, "scrollY", {
      configurable: true,
      value: top,
    });
    window.dispatchEvent(new Event("scroll"));
  }
  Reflect.set(window, "scrollTo", ({ top }: ScrollToOptions) => {
    effects.push(top);
    scroll(top ?? 0);
  });
  HTMLElement.prototype.scrollIntoView = function () {
    effects.push(this.textContent);
    scroll(800);
  };
  render(<DocumentReaderPage />);
  await waitFor(() =>
    expect(effects).toEqual([
      { highlightId, limit: 1 },
      { documentId },
      200,
      "A steady rhythm",
    ]),
  );
  expect(document.activeElement?.textContent).toBe("A steady rhythm helps.");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("progressbar").getAttribute("aria-valuetext")).toBe(
    "80% current, 20% saved",
  );
  fireEvent.wheel(window);
  act(() => scroll(1000));
  await waitFor(() =>
    expect(effects.slice(4)).toEqual([
      { documentId, readingProgress: 1, readingProgressUnit: "utf16" },
    ]),
  );
});

test.each([
  [
    "ambiguous",
    "A steady rhythm here.\n\nA steady rhythm there.",
    detail.snapshot.id,
  ],
  [
    "stale offsets",
    "Preceding text.\n\nA steady rhythm here.\n\nA steady rhythm there.",
    snapshotId,
  ],
  ["missing", "An unrelated replacement.", detail.snapshot.id],
  ["pending", null, detail.snapshot.id],
] as const)(
  "%s result shows the saved passage without a guessed position [control:agent-passage-fallback]",
  async (_, markdownContent, id) => {
    const effects = openLink([saved], {
      ...detail,
      snapshot:
        markdownContent === null
          ? null
          : { ...detail.snapshot, id, markdownContent },
    });
    HTMLElement.prototype.scrollIntoView = function () {
      effects.push(this.textContent);
    };
    render(<DocumentReaderPage />);
    expect((await screen.findByRole("status")).textContent).toBe(
      "We could not locate this passage in the current copy.",
    );
    expect(screen.getByRole("blockquote").textContent).toBe(saved.text);
    expect(
      screen.getByRole("link", { name: "Open Document" }).getAttribute("href"),
    ).toBe(`/documents/${documentId}`);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(effects).toEqual([{ highlightId, limit: 1 }, { documentId }]);
  },
);

test("an old link reads the retained passage after its Document is deleted", async () => {
  const effects = openLink([
    {
      ...saved,
      documentId: null,
      convertedFromDocumentId: documentId,
      provenance: "unverified",
    },
  ]);
  testNavigation.searchParams.set("from", "/search?q=rhythm");
  render(<DocumentReaderPage />);
  expect((await screen.findByRole("blockquote")).textContent).toBe(saved.text);
  expect(
    screen
      .getByRole("link", { name: "Notes and Projects" })
      .getAttribute("href"),
  ).toBe(`/highlights/${highlightId}?from=%2Fsearch%3Fq%3Drhythm`);
  expect(
    screen.getByRole("link", { name: "Back to results" }).getAttribute("href"),
  ).toBe("/search?q=rhythm");
  expect(screen.queryByRole("link", { name: "Open Document" })).toBeNull();
  expect(document.body.textContent).not.toContain(detail.document.title);
  expect(effects).toEqual([{ highlightId, limit: 1 }]);
  await act(() => clearOfflineStore());
  await screen.findByText("Highlight unavailable");
  expect(document.body.textContent).not.toContain(saved.text);
});

test("a different Document response cannot supply the context of a permitted Highlight", async () => {
  const effects = openLink([saved], {
    ...detail,
    document: { ...detail.document, id: snapshotId },
  });
  render(<DocumentReaderPage />);
  await screen.findByText("Highlight unavailable");
  expect(document.body.textContent).not.toContain(detail.document.title);
  expect(effects).toEqual([{ highlightId, limit: 1 }, { documentId }]);
});

test("a unique context locates a repeated phrase even if the offsets are stale", async () => {
  openLink([{ ...saved, anchor: { ...saved.anchor, suffix: " there." } }], {
    ...detail,
    snapshot: {
      ...detail.snapshot,
      id: snapshotId,
      markdownContent: "A steady rhythm here.\n\nA steady rhythm there.",
    },
  });
  render(<DocumentReaderPage />);
  await waitFor(() =>
    expect(document.activeElement?.textContent).toBe("A steady rhythm there."),
  );
});

test("duplicate Highlight parameters do not choose a passage or load its Document", async () => {
  const effects = openLink([saved]);
  testNavigation.searchParams.append("highlight", snapshotId);
  render(<DocumentReaderPage />);
  await screen.findByText("Highlight unavailable");
  expect(effects).toEqual([]);
});

test.each([
  ["missing", []],
  ["different", [{ ...saved, id: snapshotId }]],
  ["masked", [{ ...saved, documentId: null }]],
  [
    "another former parent",
    [{ ...saved, documentId: null, convertedFromDocumentId: snapshotId }],
  ],
  ["wrong Document", [{ ...saved, documentId: snapshotId }]],
] as const)(
  "a %s Highlight reveals neither passage nor Document [control:agent-passage-private]",
  async (_, highlights) => {
    const effects = openLink(highlights);
    render(<DocumentReaderPage />);
    await screen.findByText("Highlight unavailable");
    expect(document.body.textContent).not.toContain(saved.text);
    expect(document.body.textContent).not.toContain(detail.document.title);
    expect(effects).toEqual([{ highlightId, limit: 1 }]);
  },
);

test("a saved Highlight links to the passage in its visible Document [control:agent-passage-parent]", async () => {
  const effects = openLink([
    { ...saved, documentTitle: detail.document.title },
  ]);
  testNavigation.params = { id: highlightId };
  render(<HighlightDetailPage />);
  expect((await screen.findByRole("blockquote")).textContent).toBe(saved.text);
  expect(
    screen
      .getByRole("link", { name: detail.document.title })
      .getAttribute("href"),
  ).toBe(`/documents/${documentId}?highlight=${highlightId}`);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(effects).toEqual([{ highlightId, limit: 1 }]);
});

test("a Standalone Highlight opens for reading with its provenance [control:agent-passage-standalone]", async () => {
  const effects = openLink([
    {
      ...saved,
      documentId: null,
      anchor: null,
      provenance: "secondhand",
      attributedTo: "Ada",
      attributedWork: "Letters",
      attributedLocator: "Page 4",
      attributedUrl: "https://example.org/letters",
    },
  ]);
  testNavigation.params = { id: highlightId };
  render(<HighlightDetailPage />);
  expect((await screen.findByRole("blockquote")).textContent).toBe(saved.text);
  expect(screen.getByText("Secondhand").textContent).toBe("Secondhand");
  expect(screen.getByText("Ada · Letters · Page 4").textContent).toBe(
    "Ada · Letters · Page 4",
  );
  expect(
    screen.getByRole("link", { name: "Source" }).getAttribute("href"),
  ).toBe("https://example.org/letters");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(effects).toEqual([{ highlightId, limit: 1 }]);
});

test("a masked source shows only the permitted passage and clears it on sign-out [control:agent-passage-masked]", async () => {
  const effects = openLink([
    {
      ...saved,
      documentId: null,
      documentTitle: "Hidden title",
      locationStart: "Hidden location",
      provenance: null,
      attributedUrl: "https://example.org/hidden",
    },
  ]);
  testNavigation.params = { id: highlightId };
  render(<HighlightDetailPage />);
  expect((await screen.findByRole("blockquote")).textContent).toBe(saved.text);
  expect(document.body.textContent).not.toContain("Hidden");
  expect(screen.queryByRole("region", { name: "Evergreen Notes" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Add to Project" })).toBeNull();
  expect(
    screen.getAllByRole("link").map((link) => link.getAttribute("href")),
  ).toEqual(["/highlights"]);
  await act(() => clearOfflineStore());
  await screen.findByText("Highlight unavailable");
  expect(document.body.textContent).not.toContain(saved.text);
  expect(effects).toEqual([{ highlightId, limit: 1 }]);
});

test("sign-out removes a linked passage from the Reader [control:agent-passage-session]", async () => {
  openLink([saved]);
  render(<DocumentReaderPage />);
  await screen.findByRole("heading", { name: detail.document.title });
  await act(() => clearOfflineStore());
  await screen.findByText("Highlight unavailable");
  expect(document.body.textContent).not.toContain(saved.text);
  expect(document.body.textContent).not.toContain(detail.document.title);
});

test("a saved passage can return to its Note or continue to the Reader with that origin", async () => {
  openLink([{ ...saved, documentTitle: detail.document.title }]);
  testNavigation.params = { id: highlightId };
  testNavigation.searchParams = new URLSearchParams({
    from: `/notes/${snapshotId}`,
  });
  render(<HighlightDetailPage />);
  const source = await screen.findByRole("link", {
    name: detail.document.title,
  });
  expect(source.getAttribute("href")).toBe(
    `/documents/${documentId}?highlight=${highlightId}&from=%2Fnotes%2F${snapshotId}`,
  );
  expect(
    screen.getByRole("link", { name: "Back to Note" }).getAttribute("href"),
  ).toBe(`/notes/${snapshotId}`);
});
