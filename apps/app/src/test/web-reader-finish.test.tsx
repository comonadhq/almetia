import { afterEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  openReaderAction,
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
import { ApplyRemovalInputSchema } from "@almetia/schemas";
import { removalPreview, removalReceipt } from "./removal-fixture";
const { default: DocumentReaderPage } =
  await import("../app/(portal)/documents/[id]/page");

const original = globalThis.fetch;
const id = "12345678-1111-4111-8111-111111111111";
const nextId = "12345678-2222-4222-8222-222222222222";
const article = {
  id,
  spaceId: nextId,
  kind: "web",
  title: "On reading",
  author: null,
  canonicalUrl: "https://example.org/reading",
  readingStatus: "later",
  brainStatus: "none",
  syncSeq: 7,
  readingProgress: 0.33,
  fetchStatus: "ready",
  createdAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-01T00:00:00Z",
};
const archived = { ...article, readingStatus: "archived", syncSeq: 8 };
const receipt = () =>
  trpcOk({
    document: archived,
    previousReadingStatus: "later",
    recallCardsEnrolled: 0,
  });

function mount(
  write: (index: number) => Response | Promise<Response>,
  read: (index: number) => typeof article,
  deleteFailure?: Response,
) {
  testNavigation.params = { id };
  const effects: unknown[] = [];
  let reads = 0;
  let writes = 0;
  Reflect.set(
    globalThis,
    "fetch",
    async (request: string | URL | Request, init?: RequestInit) => {
      const url = request instanceof Request ? request.url : request.toString();
      if (url.includes("/trpc/documents.get")) {
        effects.push("read");
        return trpcOk({
          document: read(reads++),
          snapshot: null,
          highlights: [],
        });
      }
      if (url.includes("/trpc/documents.triage")) {
        effects.push(readTrpcInput(url, init));
        return write(writes++);
      }
      if (url.includes("/trpc/removal.preview")) {
        const preview = removalPreview(url, init);
        effects.push(preview.action);
        return trpcOk(preview);
      }
      if (url.includes("/trpc/removal.confirm")) {
        const input = ApplyRemovalInputSchema.parse(readTrpcInput(url, init));
        effects.push(input.action);
        if (deleteFailure) return deleteFailure;
        return removalReceipt(input);
      }
      if (url.includes("/trpc/projects.list")) return trpcOk({ projects: [] });
      if (init?.method === "POST") effects.push(url);
      return trpcOk({});
    },
  );
  const view = render(<DocumentReaderPage />);
  return { effects, view, user: userEvent.setup() };
}
afterEach(() => {
  cleanup();
  globalThis.fetch = original;
  testNavigation.params = {};
  testNavigation.searchParams = new URLSearchParams();
  testNavigation.pushed = [];
});

const keepHighlights = {
  kind: "delete_document",
  documentId: id,
  includeHighlights: false,
};
const finish = () => screen.findByRole("button", { name: "Mark as read" });
const archiveWrite = {
  documentId: id,
  readingStatus: "archived",
  baseSyncSeq: 7,
};
const undoWrite = { documentId: id, readingStatus: "later", baseSyncSeq: 8 };

describe("Finish in place [control:reader-finish]", () => {
  test("Retry keeps the original Keep decision after a lost reply and a newer read", async () => {
    const kept = { ...article, brainStatus: "evergreen", syncSeq: 8 };
    const { user, effects } = mount(
      (index) => {
        if (index === 0) throw new TypeError("Lost write reply");
        return trpcConflict("Already updated", id);
      },
      (index) => {
        if (index === 1) throw new TypeError("Lost read reply");
        return index === 0 ? article : kept;
      },
    );
    await finish();
    const reload = screen.getByRole("button", { name: "Retry" });
    await openReaderAction("Keep in Second Brain");
    const message = (await screen.findByText("Lost write reply")).parentElement;
    if (!message) throw new Error("Expected retry action");
    await user.click(reload);
    await user.click(
      screen.getByRole("button", { name: "More document actions" }),
    );
    await screen.findByRole("menuitem", { name: "Remove from Second Brain" });
    await user.keyboard("{Escape}");
    await user.click(within(message).getByRole("button", { name: "Retry" }));
    await screen.findByText("Document changed. Kept in Second Brain.");
    const originalChoice = {
      documentId: id,
      baseSyncSeq: 7,
      brainStatus: "evergreen",
    };
    expect(effects).toEqual([
      "read",
      originalChoice,
      "read",
      "read",
      originalChoice,
      "read",
    ]);
  });

  test("restores Later from the archive receipt without changing progress, Keep, or cards", async () => {
    const { user, effects } = mount(
      (index) =>
        index === 0
          ? receipt()
          : trpcOk({
              document: { ...article, syncSeq: 9 },
              previousReadingStatus: "archived",
              recallCardsEnrolled: 0,
            }),
      () => article,
    );
    await user.click(await finish());
    expect(
      (await screen.findByText("Moved to Archive")).getAttribute("role"),
    ).toBe("status");
    expect(
      screen.getByRole("button", { name: "Read" }).hasAttribute("disabled"),
    ).toBe(true);
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await finish();
    expect(effects).toEqual(["read", archiveWrite, undoWrite]);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(
      screen
        .getByRole("link", { name: "Back to Library" })
        .getAttribute("href"),
    ).toBe("/library");
  });
  test("an unchanged queue after a failed archive keeps the same Retry and hides the proxy body", async () => {
    const { user, effects } = mount(
      (index) =>
        index === 0
          ? new Response("<html>Proxy failure</html>", { status: 500 })
          : receipt(),
      () => article,
    );
    await user.click(await finish());
    const error = await screen.findByText("Could not update this document.");
    expect(screen.queryByText(/Proxy failure/)).toBeNull();
    if (!error.parentElement) throw new Error("Missing Retry");
    await user.click(
      within(error.parentElement).getByRole("button", { name: "Retry" }),
    );
    await screen.findByRole("button", { name: "Undo" });
    expect(effects).toEqual(["read", archiveWrite, "read", archiveWrite]);
  });

  test("a failed delete keeps the confirmation open without the raw server body", async () => {
    const { user, effects } = mount(
      receipt,
      () => article,
      Response.json({ upstream: "Private data" }, { status: 502 }),
    );
    await openReaderAction("Delete document");
    const dialog = within(await screen.findByRole("alertdialog"));
    await user.click(dialog.getByRole("button", { name: "Delete document" }));
    expect((await dialog.findByRole("alert")).textContent).toBe(
      "Could not confirm the change. Check your connection and retry the same request.",
    );
    expect(effects).toEqual(["read", keepHighlights, keepHighlights]);
    expect(testNavigation.pushed).toEqual([]);
  });

  test("a lost reply refreshes only the current choice once and never offers Undo", async () => {
    const { user, effects } = mount(
      () => {
        throw new TypeError("Lost reply");
      },
      (index) => (index === 0 ? article : archived),
    );
    await user.click(await finish());
    await screen.findByRole("button", { name: "Read" });
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(effects).toEqual(["read", archiveWrite, "read"]);
  });
  test("stale Undo shows the current Inbox and allows another action", async () => {
    const { user, effects } = mount(
      (index) => (index === 0 ? receipt() : trpcConflict("Changed", id)),
      (index) =>
        index === 0
          ? article
          : { ...article, readingStatus: "inbox", syncSeq: 42 },
    );
    await user.click(await finish());
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await finish();
    expect(
      (await screen.findByText(/Inbox/, { selector: '[role="status"]' }))
        .textContent,
    ).toBe("Document changed. In Inbox.");
    expect(effects).toEqual(["read", archiveWrite, undoWrite, "read"]);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });
  test.each([
    { document: archived },
    { document: article, previousReadingStatus: "later" },
    {
      document: { ...archived, syncSeq: undefined },
      previousReadingStatus: "later",
    },
    { document: { ...archived, id: nextId }, previousReadingStatus: "later" },
  ])(
    "checks the saved queue when the receipt is incomplete or unrelated %#",
    async (data) => {
      const { user, effects } = mount(
        () => trpcOk({ ...data, recallCardsEnrolled: 0 }),
        (index) => (index === 0 ? article : archived),
      );
      await user.click(await finish());
      await screen.findByRole("button", { name: "Read" });
      expect(effects).toEqual(["read", archiveWrite, "read"]);
      expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    },
  );
  test("a truncated archive receipt checks the saved queue before offering any further write", async () => {
    const { user, effects } = mount(
      () => trpcOk({ document: { id } }),
      (index) => (index === 0 ? article : archived),
    );
    await user.click(await finish());
    await screen.findByRole("button", { name: "Read" });
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(effects).toEqual(["read", archiveWrite, "read"]);
  });
  test("a newer Inbox copy takes precedence over a late archive receipt", async () => {
    const gate = Promise.withResolvers<Response>();
    const { user, effects } = mount(
      () => gate.promise,
      (index) =>
        index === 0
          ? article
          : { ...article, readingStatus: "inbox", syncSeq: 10 },
    );
    await user.click(await finish());
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(effects).toEqual(["read", archiveWrite, "read"]),
    );
    await act(async () => {
      gate.resolve(receipt());
      await gate.promise;
    });
    expect(screen.queryByText("Moved to Archive")).toBeNull();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect((await finish()).hasAttribute("disabled")).toBe(false);
  });

  test("does not announce a late receipt on another Document", async () => {
    const gate = Promise.withResolvers<Response>();
    const { user, view, effects } = mount(
      () => gate.promise,
      (index) =>
        index === 0
          ? article
          : { ...article, id: nextId, title: "Next article" },
    );
    await user.click(await finish());
    await waitFor(() => expect(effects).toEqual(["read", archiveWrite]));
    testNavigation.params = { id: nextId };
    view.rerender(<DocumentReaderPage />);
    await screen.findByText("Next article");
    await act(async () => {
      gate.resolve(receipt());
      await gate.promise;
    });
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(screen.queryByText("Moved to Archive")).toBeNull();
    await finish();
  });
  test("deletes a Document only after confirmation and returns to the safe origin", async () => {
    const { user, effects } = mount(receipt, () => article);
    for (const answer of ["Cancel", "Delete document"]) {
      await user.click(
        await screen.findByRole("button", { name: "More document actions" }),
      );
      await user.click(
        await screen.findByRole("menuitem", { name: "Delete document" }),
      );
      const dialog = within(await screen.findByRole("alertdialog"));
      await dialog.findByText(/Keep 2 Highlights/);
      expect(effects).toEqual(
        answer === "Cancel"
          ? ["read", keepHighlights]
          : ["read", keepHighlights, keepHighlights],
      );
      await user.click(screen.getByRole("button", { name: answer }));
    }
    await waitFor(() => expect(testNavigation.pushed).toEqual(["/library"]));
    expect(effects).toEqual([
      "read",
      keepHighlights,
      keepHighlights,
      keepHighlights,
    ]);
  });
});
