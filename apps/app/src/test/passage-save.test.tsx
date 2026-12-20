import { afterEach, describe, expect, test } from "bun:test";
import {
  type SaveUrlInput,
  SaveUrlInputSchema,
  type StandaloneHighlightCreateInput,
  StandaloneHighlightCreateInputSchema,
} from "@almetia/schemas";
import { clearOfflineStore } from "@/lib/offline-store";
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
  within,
} from "./setup";

const { ReaderReturnProvider } =
  await import("@/components/reader/reader-return");
const { default: HighlightsPage } =
  await import("@/app/(portal)/highlights/page");
const { default: TriageQueuePage } = await import("@/app/(portal)/inbox/page");
const originalFetch = globalThis.fetch;
const highlight = {
  id: "44444444-4444-4444-8444-444444444444",
  text: "A steady rhythm",
  note: null,
  color: null,
  createdAt: "2026-12-01T00:00:00Z",
};
const destination = `/highlights/${highlight.id}?from=%2Fhighlights`;

function passageField() {
  return screen.getByRole("textbox", { name: "Passage text" });
}

function saveButton() {
  return screen.getByRole("button", { name: "Save passage" });
}

function renderCapture(
  Page: typeof HighlightsPage | typeof TriageQueuePage,
  save: (input: unknown) => Response | Promise<Response>,
) {
  const writes: string[] = [];
  Reflect.set(
    globalThis,
    "fetch",
    async (request: string | URL | Request, init?: RequestInit) => {
      const url = request instanceof Request ? request.url : request.toString();
      const path = new URL(url).pathname;
      if (init?.method === "POST") writes.push(path);
      if (path === "/trpc/documents.list") return trpcOk({ documents: [] });
      if (path === "/trpc/captures.list") return trpcOk({ captures: [] });
      if (path === "/trpc/projects.list") return trpcOk({ projects: [] });
      if (path === "/trpc/highlights.list") return trpcOk({ highlights: [] });
      if (
        path === "/trpc/highlights.createStandalone" ||
        path === "/trpc/documents.saveUrl"
      ) {
        return save(readTrpcInput(url, init));
      }
      throw new Error(`Unexpected request: ${path}`);
    },
  );
  const user = userEvent.setup();
  const view = render(
    <ReaderReturnProvider>
      <Page />
    </ReaderReturnProvider>,
  );
  const rerender = () =>
    view.rerender(
      <ReaderReturnProvider>
        <Page />
      </ReaderReturnProvider>,
    );
  async function returnToList() {
    testNavigation.pathname = `/highlights/${highlight.id}`;
    view.rerender(<ReaderReturnProvider>Saved Highlight</ReaderReturnProvider>);
    testNavigation.pathname = "/highlights";
    await act(async () => rerender());
  }
  return { user, writes, rerender, returnToList };
}

afterEach(() => {
  cleanup();
  testNavigation.pathname = "/";
  testNavigation.pushed = [];
  testNavigation.searchParams = new URLSearchParams();
  window.history.replaceState(null, "", "/");
  Reflect.set(globalThis, "fetch", originalFetch);
});

describe("Link and passage saves [control:passage-save]", () => {
  test.each(["link", "passage"])(
    "an account change clears a %s draft and ignores a late retry",
    async (kind) => {
      const passage = kind === "passage";
      if (passage)
        window.history.replaceState(null, "", "/highlights?save=passage");
      const pending = Promise.withResolvers<Response>();
      let attempt = 0;
      const { user, writes } = renderCapture(
        passage ? HighlightsPage : TriageQueuePage,
        () => {
          attempt += 1;
          if (attempt === 1) throw new TypeError("Reply lost");
          return pending.promise;
        },
      );
      const url = "https://example.com/private";
      const field = passage
        ? passageField()
        : screen.getByRole("textbox", { name: "URL" });
      const submit = passage
        ? saveButton()
        : screen.getByRole("button", { name: "Save Link" });
      await user.type(field, passage ? highlight.text : url);
      await user.click(submit);
      expect(screen.getByRole("alert").textContent).toBe(
        "Could not confirm the save. Try again.",
      );
      await user.click(submit);
      expect(field).toHaveProperty("disabled", true);
      await act(() => clearOfflineStore());
      expect(field.isConnected).toBe(false);
      await act(async () =>
        pending.resolve(
          trpcOk(
            passage
              ? { highlight, deduplicated: true, recallCardCreated: false }
              : {
                  document: {
                    id: highlight.id,
                    title: "Private",
                    canonicalUrl: url,
                    fetchStatus: "ready",
                    fetchError: null,
                  },
                  deduplicated: true,
                  jobQueued: false,
                },
          ),
        ),
      );
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByRole("link", { name: "Open Document" })).toBeNull();
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(testNavigation.pushed).toEqual([]);
      const path = passage
        ? "/trpc/highlights.createStandalone"
        : "/trpc/documents.saveUrl";
      expect(writes).toEqual([path, path]);
    },
  );

  test.each(["link", "passage"])(
    "a %s save shows recovery steps without the response body",
    async (kind) => {
      const passage = kind === "passage";
      if (passage)
        window.history.replaceState(null, "", "/highlights?save=passage");
      const value = passage ? highlight.text : "https://example.com/essay";
      let status = 500;
      const { user } = renderCapture(
        passage ? HighlightsPage : TriageQueuePage,
        () => new Response("<html>Internal service error</html>", { status }),
      );
      const field = passage
        ? passageField()
        : screen.getByRole("textbox", { name: "URL" });
      const submit = passage
        ? saveButton()
        : screen.getByRole("button", { name: "Save Link" });
      await user.type(field, value);
      await user.click(submit);
      expect(screen.getByRole("alert").textContent).toBe(
        "Could not confirm the save. Try again.",
      );
      status = 400;
      await user.click(submit);
      expect(screen.getByRole("alert").textContent).toBe(
        passage
          ? "Check the passage and source, then try again."
          : "Check the URL and title, then try again.",
      );
      status = 403;
      await user.click(submit);
      expect(screen.getByRole("alert").textContent).toBe(
        "You do not have permission to save this item.",
      );
      expect(field).toHaveProperty("value", value);
      expect(testNavigation.pushed).toEqual([]);
    },
  );

  test("a lost link reply keeps the draft and key until the title changes or the save succeeds", async () => {
    const attempts: SaveUrlInput[] = [];
    const url = "https://example.com/paper";
    const { user } = renderCapture(TriageQueuePage, (input) => {
      attempts.push(SaveUrlInputSchema.parse(input));
      if (attempts.length <= 2) throw new TypeError("Reply lost");
      return trpcOk({
        document: {
          id: "11111111-1111-4111-8111-111111111111",
          title: "Stored paper",
          canonicalUrl: url,
          fetchStatus: "ready",
          fetchError: null,
        },
        deduplicated: true,
        jobQueued: false,
      });
    });
    const field = screen.getByRole("textbox", { name: "URL" });
    const title = screen.getByRole("textbox", { name: "Optional title" });
    const submit = screen.getByRole("button", { name: "Save Link" });
    await user.type(field, url);
    await user.type(title, "Draft");
    await user.click(submit);
    expect(screen.getByRole("alert").textContent).toBe(
      "Could not confirm the save. Try again.",
    );
    expect(field).toHaveProperty("value", url);
    expect(title).toHaveProperty("value", "Draft");
    expect(screen.queryByRole("link", { name: "Open Document" })).toBeNull();
    await user.click(submit);
    await user.type(title, " title");
    await user.click(submit);
    await screen.findByText("Already saved. Copy ready.");
    expect(field).toHaveProperty("value", "");
    expect(title).toHaveProperty("value", "");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.type(field, url);
    await user.type(title, "Draft title");
    await user.click(submit);

    expect(attempts.map((input) => input.title)).toEqual([
      "Draft",
      "Draft",
      "Draft title",
      "Draft title",
    ]);
    const keys = attempts.map((input) => input.idempotencyKey);
    expect(keys).toEqual([
      expect.any(String),
      keys[0],
      expect.any(String),
      expect.any(String),
    ]);
    expect(new Set(keys).size).toBe(3);
  });

  test("Save passage opens once per request and Cancel preserves the draft without a write", async () => {
    const path = "/highlights?sort=recent&save=passage#list";
    window.history.replaceState(null, "", path);
    testNavigation.searchParams = new URLSearchParams(window.location.search);
    const { user, writes, rerender } = renderCapture(HighlightsPage, () =>
      trpcOk({}),
    );
    const field = passageField();
    expect(window.location.search + window.location.hash).toBe(
      "?sort=recent#list",
    );
    await user.type(field, highlight.text);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    testNavigation.searchParams = new URLSearchParams(window.location.search);
    rerender();
    expect(screen.queryByRole("dialog")).toBeNull();

    window.history.replaceState(null, "", path);
    testNavigation.searchParams = new URLSearchParams(window.location.search);
    rerender();
    expect(passageField()).toHaveProperty("value", highlight.text);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([]);
    expect(testNavigation.pushed).toEqual([]);
  });

  test.each([false, true])(
    "opens the receipt even when a filter hides the result (duplicate %p)",
    async (deduplicated) => {
      testNavigation.pathname = "/highlights";
      const { user, writes, returnToList } = renderCapture(HighlightsPage, () =>
        trpcOk({ highlight, deduplicated, recallCardCreated: false }),
      );
      await screen.findByText("No Highlights yet");
      await user.type(
        screen.getByRole("textbox", { name: "Search highlights" }),
        "unrelated{Enter}",
      );
      await screen.findByText("No Highlights match this filter");
      await user.click(screen.getByRole("button", { name: "New highlight" }));
      await user.type(passageField(), highlight.text);
      await user.click(saveButton());

      expect(testNavigation.pushed).toEqual([destination]);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(writes).toEqual(["/trpc/highlights.createStandalone"]);
      await returnToList();
      await screen.findByText("No Highlights match this filter");
      expect(
        screen.getByRole("textbox", { name: "Search highlights" }),
      ).toHaveProperty("value", "unrelated");
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "New highlight" }),
      );
    },
  );

  test.each(["lost", "malformed"])(
    "a %s reply keeps the draft and reuses its key only until the receipt arrives",
    async (failure) => {
      const attempts: StandaloneHighlightCreateInput[] = [];
      window.history.replaceState(null, "", "/highlights?save=passage");
      const { user } = renderCapture(HighlightsPage, (input) => {
        attempts.push(StandaloneHighlightCreateInputSchema.parse(input));
        if (attempts.length === 1 && failure === "lost")
          throw new TypeError("Reply lost");
        return trpcOk({
          highlight:
            attempts.length === 1 ? { ...highlight, id: "invalid" } : highlight,
          deduplicated: true,
          recallCardCreated: false,
        });
      });
      await user.type(passageField(), highlight.text);
      await user.click(saveButton());
      expect(testNavigation.pushed).toEqual([]);
      expect(passageField()).toHaveProperty("value", highlight.text);
      expect(attempts[0]).toEqual({
        text: highlight.text,
        note: null,
        provenance: "unverified",
        attributedTo: null,
        attributedWork: null,
        attributedUrl: null,
        attributedLocator: null,
        idempotencyKey: expect.any(String),
      });
      expect(screen.getByRole("alert").textContent).toBe(
        "Could not confirm the save. Try again.",
      );
      await user.type(passageField(), " ");
      await user.click(saveButton());
      expect(attempts[1]).toEqual(attempts[0]);
      expect(testNavigation.pushed).toEqual([destination]);

      await user.click(
        within(screen.getByRole("banner")).getByRole("button", {
          name: "New highlight",
        }),
      );
      expect(passageField()).toHaveProperty("value", "");
      await user.type(passageField(), highlight.text);
      await user.click(saveButton());
      expect(attempts[2]?.idempotencyKey).toEqual(expect.any(String));
      expect(attempts[2]?.idempotencyKey).not.toBe(attempts[0]?.idempotencyKey);
      expect(testNavigation.pushed).toEqual([destination, destination]);
    },
  );

  test("changed attribution uses a new key and a conflict keeps explicit Edit recovery", async () => {
    const attempts: StandaloneHighlightCreateInput[] = [];
    window.history.replaceState(null, "", "/highlights?save=passage");
    const { user } = renderCapture(HighlightsPage, (input) => {
      attempts.push(StandaloneHighlightCreateInputSchema.parse(input));
      if (attempts.length === 1) throw new TypeError("Reply lost");
      return trpcConflict("Different attribution", highlight.id);
    });
    await user.type(passageField(), highlight.text);
    await user.click(saveButton());
    const source = screen.getByRole("button", {
      name: "Source and attribution",
    });
    expect(source.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("textbox", { name: "Attributed to" })).toBeNull();
    await user.click(source);
    const author = screen.getByRole("textbox", { name: "Attributed to" });
    await user.type(author, "Ada");
    const url = screen.getByRole("textbox", { name: "Source URL" });
    await user.type(url, "https://");
    expect(saveButton()).toHaveProperty("disabled", true);
    await user.type(url, "example.com/lecture");
    expect(saveButton()).toHaveProperty("disabled", false);
    await user.click(source);
    expect(source.textContent).toContain("Ada");
    await user.click(source);
    expect(
      screen.getByRole("textbox", { name: "Attributed to" }),
    ).toHaveProperty("value", "Ada");
    await user.click(saveButton());
    expect(attempts[1]?.attributedTo).toBe("Ada");
    expect(attempts[1]?.attributedUrl).toBe("https://example.com/lecture");
    expect(attempts[1]?.idempotencyKey).toEqual(expect.any(String));
    expect(attempts[1]?.idempotencyKey).not.toBe(attempts[0]?.idempotencyKey);
    expect(screen.getByRole("alert").textContent).not.toContain(
      "Different attribution",
    );
    expect(screen.getByText("You already saved this passage.")).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "Edit existing Highlight" })
        .getAttribute("href"),
    ).toBe(`/highlights?edit=${highlight.id}`);
    expect(passageField()).toHaveProperty("value", highlight.text);
    expect(
      screen.getByRole("textbox", { name: "Attributed to" }),
    ).toHaveProperty("value", "Ada");
    expect(testNavigation.pushed).toEqual([]);
  });
});
