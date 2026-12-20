import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { NoteUpsertSyncOpSchema, SyncPushInputSchema } from "@almetia/schemas";
import { HighlightItemSchema } from "@/lib/api";
import { clearOfflineStore } from "@/lib/offline-store";
import {
  act,
  cleanup,
  readTrpcInput,
  render,
  screen,
  trpcOk,
  userEvent,
  waitFor,
} from "./setup";

const { PassageNotes } = await import("@/components/notes/passage-notes");

const originalFetch = globalThis.fetch;
const createdAt = "2026-12-20T13:00:00.000Z";
const highlight = HighlightItemSchema.parse({
  id: "11111111-1111-4111-8111-111111111111",
  text: "A [false link](almetia://highlight/22222222-2222-4222-8222-222222222222)",
  note: "Private inline annotation",
  color: null,
  createdAt,
});
const citation = `[Saved passage](almetia://highlight/${highlight.id})`;
const note = {
  id: "33333333-3333-4333-8333-333333333333",
  title: "Recall",
  slug: "recall",
  bodyMarkdown: `${citation}\n\nTesting strengthens recall.`,
  createdAt,
  updatedAt: createdAt,
};
const link = {
  id: "44444444-4444-4444-8444-444444444444",
  toType: "highlight",
  toId: highlight.id,
  toTitle: highlight.text,
  relation: "backlink",
  createdAt,
};
const backlink = {
  linkId: link.id,
  fromNoteId: note.id,
  fromNoteTitle: note.title,
  fromNoteSlug: note.slug,
  relation: link.relation,
  excerpt: note.bodyMarkdown,
  updatedAt: createdAt,
};

function serve(
  handler: (path: string, input: unknown) => Response | Promise<Response>,
) {
  const requests: { path: string; input: unknown }[] = [];
  Reflect.set(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const input = readTrpcInput(url, init);
    requests.push({ path, input });
    return handler(path, input);
  });
  return requests;
}

function noteOp(input: unknown) {
  const { ops } = SyncPushInputSchema.parse(input);
  expect(ops).toHaveLength(1);
  return NoteUpsertSyncOpSchema.parse(ops[0]);
}

function applied(input: unknown) {
  const { clientOpId, kind } = noteOp(input);
  return trpcOk({
    results: [{ clientOpId, kind, status: "applied", entityId: note.id }],
  });
}

const readNotes = {
  path: "/trpc/notes.backlinks",
  input: { targetType: "highlight", targetId: highlight.id },
};

describe("Evergreen Notes on a saved passage [control:passage-note]", () => {
  afterEach(() => {
    cleanup();
    Reflect.set(globalThis, "fetch", originalFetch);
  });

  test("a draft cites only this passage and Cancel returns focus without writing", async () => {
    const requests = serve(() => trpcOk({ backlinks: [] }));
    const user = userEvent.setup();
    render(<PassageNotes highlight={highlight} />);

    const add = await screen.findByRole("button", { name: "Add note" });
    expect(
      screen.getByRole("region", { name: "Evergreen Notes" }).textContent,
    ).toContain("No notes cite this passage yet.");
    expect(screen.queryByText(highlight.note ?? "")).toBeNull();
    await user.click(add);
    const title = await screen.findByRole("textbox", { name: "Note title" });
    await user.type(title, "First draft");
    const open = spyOn(window, "open").mockReturnValue(null);
    try {
      await user.click(
        await screen.findByRole("link", { name: "Saved passage" }),
      );
      expect(open.mock.calls).toEqual([
        [`/highlights/${highlight.id}`, "_blank", "noopener,noreferrer"],
      ]);
      expect(title).toHaveProperty("value", "First draft");
    } finally {
      open.mockRestore();
    }
    await user.click(screen.getByRole("button", { name: "Raw Markdown" }));
    expect(screen.getByRole("textbox", { name: "Note body" })).toHaveProperty(
      "value",
      citation,
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(add));

    await user.click(add);
    expect(
      await screen.findByRole("textbox", { name: "Note title" }),
    ).toHaveProperty("value", "");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(requests).toEqual([readNotes]);
  });

  test("retry keeps the draft, creates one linked Note and refreshes only this passage without learning writes", async () => {
    let attempts = 0;
    const requests = serve((path, input) => {
      if (path === "/trpc/sync.push") {
        attempts += 1;
        if (attempts === 1) return new Response("Offline", { status: 503 });
        return applied(input);
      }
      return trpcOk({ backlinks: attempts === 2 ? [backlink] : [] });
    });
    const user = userEvent.setup();
    render(<PassageNotes highlight={highlight} />);
    await user.click(await screen.findByRole("button", { name: "Add note" }));
    const title = await screen.findByRole("textbox", { name: "Note title" });
    await user.type(title, note.title);
    await user.click(screen.getByRole("button", { name: "Raw Markdown" }));
    const body = screen.getByRole("textbox", { name: "Note body" });
    await user.type(body, "{End}{Enter}{Enter}Testing strengthens recall.");
    expect(requests).toEqual([readNotes]);

    const save = screen.getByRole("button", { name: "Save note" });
    await user.click(save);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not save this note. Try again.",
    );
    expect(title).toHaveProperty("value", note.title);
    expect(body).toHaveProperty("value", note.bodyMarkdown);
    await user.click(save);
    const saved = await screen.findByRole("link", { name: note.title });
    expect(saved.getAttribute("href")).toBe(`/notes/${note.id}`);
    expect(screen.queryByRole("dialog")).toBeNull();
    const saveRequest = {
      path: "/trpc/sync.push",
      input: {
        ops: [
          {
            clientOpId: noteOp(requests[1]?.input).clientOpId,
            kind: "note.upsert",
            createOnly: true,
            title: note.title,
            slug: note.slug,
            bodyMarkdown: note.bodyMarkdown,
          },
        ],
      },
    };
    expect(requests).toEqual([readNotes, saveRequest, saveRequest, readNotes]);
  });

  test("a lost reply reuses the operation but two non-Latin titles get distinct slugs", async () => {
    const created = new Map<string, string>();
    const attempts: string[] = [];
    serve((path, input) => {
      if (path === readNotes.path) return trpcOk({ backlinks: [] });
      const op = noteOp(input);
      attempts.push(op.clientOpId);
      const previous = created.get(op.clientOpId);
      created.set(op.clientOpId, op.slug);
      if (attempts.length === 1) throw new TypeError("Lost reply");
      return trpcOk({
        results: [
          {
            kind: op.kind,
            clientOpId: op.clientOpId,
            status: "applied",
            replayed: previous !== undefined,
            entityId: created.size === 1 ? note.id : link.id,
          },
        ],
      });
    });
    const user = userEvent.setup();
    render(<PassageNotes highlight={highlight} />);
    for (const name of ["東京", "京都"]) {
      await user.click(await screen.findByRole("button", { name: "Add note" }));
      await user.type(
        await screen.findByRole("textbox", { name: "Note title" }),
        name,
      );
      const save = screen.getByRole("button", { name: "Save note" });
      await user.click(save);
      if (name === "東京") {
        await screen.findByRole("alert");
        await user.click(save);
      }
      await screen.findByRole("link", { name });
    }
    expect(attempts).toEqual([
      expect.any(String),
      attempts[0],
      expect.any(String),
    ]);
    expect(created.size).toBe(2);
    expect(new Set(created.values()).size).toBe(2);
  });

  test("a failed read retries the same Highlight and lists each citing Note once", async () => {
    const requests = serve(() =>
      requests.length === 1
        ? new Response("Unavailable", { status: 503 })
        : trpcOk({
            backlinks: [
              backlink,
              {
                ...backlink,
                linkId: "66666666-6666-4666-8666-666666666666",
                relation: "supports",
              },
              {
                ...backlink,
                linkId: "77777777-7777-4777-8777-777777777777",
                fromNoteId: "88888888-8888-4888-8888-888888888888",
                fromNoteTitle: "Suggestion",
                relation: "related_ai",
              },
            ],
          }),
    );
    const user = userEvent.setup();
    render(<PassageNotes highlight={highlight} />);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    const links = await screen.findAllByRole("link");
    expect(links.map((item) => item.textContent)).toEqual([note.title]);
    expect(requests).toEqual([readNotes, readNotes]);
  });

  test("late backlinks do not reappear after the reader opens an unavailable passage", async () => {
    const pending = Promise.withResolvers<Response>();
    const next = { ...highlight, id: "55555555-5555-4555-8555-555555555555" };
    const requests = serve(() =>
      requests.length === 1
        ? pending.promise
        : new Response("Gone", { status: 404 }),
    );
    const view = render(<PassageNotes highlight={highlight} />);
    await waitFor(() => expect(requests).toEqual([readNotes]));
    view.rerender(<PassageNotes highlight={next} />);
    await screen.findByText("Notes are unavailable for this passage.");
    await act(async () => pending.resolve(trpcOk({ backlinks: [backlink] })));
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add note" })).toBeNull();
    view.rerender(
      <PassageNotes highlight={{ ...highlight, id: "invalid#injected" }} />,
    );
    expect(requests).toEqual([
      readNotes,
      {
        path: readNotes.path,
        input: { ...readNotes.input, targetId: next.id },
      },
    ]);
  });

  test("sign-out removes the open draft and ignores a late save without reading more notes", async () => {
    const pending = Promise.withResolvers<Response>();
    const requests = serve((path) =>
      path === readNotes.path
        ? trpcOk({ backlinks: [backlink] })
        : pending.promise,
    );
    const user = userEvent.setup();
    render(<PassageNotes highlight={highlight} />);
    await screen.findByRole("link", { name: note.title });
    await user.click(screen.getByRole("button", { name: "Add note" }));
    await user.type(
      await screen.findByRole("textbox", { name: "Note title" }),
      "Private",
    );
    await user.click(screen.getByRole("button", { name: "Save note" }));
    await screen.findByRole("button", { name: "Saving..." });
    await user.keyboard("{Escape}");
    expect(screen.getByRole("textbox", { name: "Note title" })).toHaveProperty(
      "readOnly",
      true,
    );
    await act(async () => clearOfflineStore());
    await act(async () =>
      pending.resolve(trpcOk({ note, outgoingLinks: [link], backlinks: [] })),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      screen.queryByRole("region", { name: "Evergreen Notes" }),
    ).toBeNull();
    expect(requests.map((request) => request.path)).toEqual([
      readNotes.path,
      "/trpc/sync.push",
    ]);
  });

  test("a missing target keeps the draft, and an access rejection clears the passage notes", async () => {
    const requests = serve((path) => {
      if (path === readNotes.path) return trpcOk({ backlinks: [backlink] });
      return new Response("Unavailable", {
        status: requests.length === 2 ? 404 : 403,
      });
    });
    const user = userEvent.setup();
    render(<PassageNotes highlight={highlight} />);
    await user.click(await screen.findByRole("button", { name: "Add note" }));
    const title = await screen.findByRole("textbox", { name: "Note title" });
    await user.type(title, "New note");
    const save = screen.getByRole("button", { name: "Save note" });
    await user.click(save);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "A linked item is unavailable. Your draft is still here.",
    );
    expect(title).toHaveProperty("value", "New note");
    await user.click(save);
    await screen.findByText("Notes are unavailable for this passage.");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    expect(requests.map((request) => request.path)).toEqual([
      readNotes.path,
      "/trpc/sync.push",
      "/trpc/sync.push",
    ]);
  });

  test("a failed refresh keeps the saved Note and a second draft, and Retry repeats only the read", async () => {
    const refresh = Promise.withResolvers<Response>();
    const updatedTitle = "Recall under pressure";
    const requests = serve((path, input) => {
      if (path === "/trpc/sync.push") return applied(input);
      if (requests.length === 3) return refresh.promise;
      return trpcOk({
        backlinks:
          requests.length === 1
            ? []
            : [{ ...backlink, fromNoteTitle: updatedTitle }],
      });
    });
    const user = userEvent.setup();
    render(<PassageNotes highlight={highlight} />);
    await user.click(await screen.findByRole("button", { name: "Add note" }));
    const title = await screen.findByRole("textbox", { name: "Note title" });
    await user.click(screen.getByRole("button", { name: "Save note" }));
    expect(title).toHaveProperty(
      "validity",
      expect.objectContaining({ valueMissing: true }),
    );
    await user.type(title, note.title);
    await user.click(screen.getByRole("button", { name: "Raw Markdown" }));
    const body = screen.getByRole("textbox", { name: "Note body" });
    await user.clear(body);
    await user.type(body, "Testing strengthens recall.");
    await user.click(screen.getByRole("button", { name: "Save note" }));
    await screen.findByRole("link", { name: note.title });
    expect(noteOp(requests[1]?.input)).toEqual({
      clientOpId: expect.any(String),
      kind: "note.upsert",
      createOnly: true,
      title: note.title,
      slug: note.slug,
      bodyMarkdown: note.bodyMarkdown,
    });
    await user.click(screen.getByRole("button", { name: "Add note" }));
    await user.type(
      await screen.findByRole("textbox", { name: "Note title" }),
      "Second",
    );
    await act(async () =>
      refresh.resolve(new Response("Offline", { status: 503 })),
    );
    await screen.findByText("Could not load notes.");
    expect(screen.getByRole("textbox", { name: "Note title" })).toHaveProperty(
      "value",
      "Second",
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      screen.getByRole("link", { name: note.title }).getAttribute("href"),
    ).toBe(`/notes/${note.id}`);
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByRole("link", { name: updatedTitle });
    expect(screen.queryByRole("link", { name: note.title })).toBeNull();
    expect(requests.map((request) => request.path)).toEqual([
      readNotes.path,
      "/trpc/sync.push",
      readNotes.path,
      readNotes.path,
    ]);
  });
});
