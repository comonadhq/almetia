import { afterEach, describe, expect, test } from "bun:test";
import {
  MemoriseInputSchema,
  projectMarkdownToReaderText,
  SyncPushInputSchema,
} from "@almetia/schemas";
import { signOutAccount } from "@/lib/auth/sign-in";
import {
  clearOfflineStore,
  createOfflineStore,
  ensureOfflineSpace,
  flushOfflineNoteDrafts,
  listOfflineNoteDrafts,
  recoverAuthorizedOfflineSpaceId,
  resetDefaultOfflineStoreForTests,
  saveOfflineNoteDraft,
} from "@/lib/offline-store";
import {
  act,
  cleanup,
  readTrpcInput,
  render,
  screen,
  testNavigation,
  trpcOk,
  userEvent,
  waitFor,
  within,
} from "./setup";

await import("@/app/(portal)/notes/[id]/page");
await import("@/app/(portal)/notes/page");

const ORIGINAL_FETCH = globalThis.fetch;

async function appendInEditor(
  user: ReturnType<typeof userEvent.setup>,
  editor: HTMLElement,
  text: string,
): Promise<void> {
  await user.click(editor);
  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
  let lastText: Text | null = null;
  let current = walker.nextNode();
  while (current !== null) {
    if (current instanceof Text) {
      lastText = current;
    }
    current = walker.nextNode();
  }
  if (lastText !== null) {
    const range = document.createRange();
    range.setStart(lastText, lastText.data.length);
    range.collapse(true);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  }
  await user.type(editor, text, { skipClick: true });
}

const SPACE_A = "11111111-1111-4111-8111-111111111111";
const SPACE_B = "22222222-2222-4222-8222-222222222222";
const NOTE_ID = "33333333-3333-4333-8333-333333333333";
const CITING_NOTE_ID = "44444444-4444-4444-8444-444444444444";
const DOC_ID = "55555555-5555-4555-8555-555555555555";
const LINK_ID = "66666666-6666-4666-8666-666666666666";
const HIGHLIGHT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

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

function makeSpaceResponse(spaceId: string) {
  return {
    id: spaceId,
    ownerId: "user-notes-1",
    name: "Research",
    inboxSlug: "research-inbox",
    inboxSlugRotatedAt: null,
    plan: "free",
    createdAt: "2026-12-01T08:00:00.000Z",
  };
}

function makeNoteDetail(bodyMarkdown: string) {
  return {
    note: {
      id: NOTE_ID,
      spaceId: SPACE_A,
      title: "Evergreen Synthesis",
      slug: "evergreen-synthesis",
      bodyMarkdown,
      syncSeq: 12,
      syncXid: 40,
      createdAt: "2026-12-01T08:00:00.000Z",
      updatedAt: "2026-12-01T09:00:00.000Z",
    },
    outgoingLinks: [
      {
        id: "77777777-7777-4777-8777-777777777777",
        toType: "document" as const,
        toId: DOC_ID,
        toTitle: "Spaced Repetition Systems",
        relation: "supports" as const,
        createdAt: "2026-12-01T09:00:00.000Z",
      },
    ],
    backlinks: [
      {
        linkId: LINK_ID,
        fromNoteId: CITING_NOTE_ID,
        fromNoteTitle: "Memory Systems",
        fromNoteSlug: "memory-systems",
        relation: "contradicts" as const,
        excerpt: "Questions Evergreen Synthesis under noisy cues.",
        updatedAt: "2026-12-01T09:30:00.000Z",
      },
    ],
  };
}

describe("Web Evergreen Notes editor and offline store [control:notes-offline-drafts]", () => {
  afterEach(async () => {
    cleanup();
    await clearOfflineStore();
    resetDefaultOfflineStoreForTests(null);
    Reflect.set(globalThis, "fetch", ORIGINAL_FETCH);
    testNavigation.params = {};
    testNavigation.pushed = [];
  });

  test("Markdown and Reader open the same passage for a Highlight citation", async () => {
    const { MarkdownContent } = await import("@almetia/ui");
    const { ReaderSurface } =
      await import("@/components/reader/reader-surface");
    const { createReaderPreferences } =
      await import("@/components/reader/reader-preferences");
    const citation = `[Evidence](almetia://highlight/${HIGHLIGHT_ID}?rel=supports)`;
    render(
      <>
        <MarkdownContent content={citation} />
        <ReaderSurface
          snapshotId={DOC_ID}
          projection={projectMarkdownToReaderText(citation)}
          preferences={createReaderPreferences("test-note-citation")}
          highlightSpans={[]}
          findMatches={[]}
          activeMatchIndex={-1}
          focusedHighlightId={null}
          savingSelection={false}
          onSaveSelectionHighlight={async () => false}
        />
      </>,
    );

    expect(
      screen
        .getAllByRole("link", { name: "Evidence" })
        .map((link) => link.getAttribute("href")),
    ).toEqual([`/highlights/${HIGHLIGHT_ID}`, `/highlights/${HIGHLIGHT_ID}`]);
  });

  test("Memorise uses the saved Note and keeps unsaved edits when a suggestion fails [control:memorise-manual]", async () => {
    const detail = makeNoteDetail("Spacing supports recall.");
    const source = { kind: "note", noteId: NOTE_ID };
    const version = "b".repeat(64);
    const effects: unknown[] = [];
    installFetchMock((url, init) => {
      const path = new URL(url).pathname;
      if (init?.method === "POST")
        effects.push([path, readTrpcInput(url, init)]);
      if (path === "/trpc/space.me") return trpcOk(makeSpaceResponse(SPACE_A));
      if (path === "/trpc/notes.get") return trpcOk(detail);
      if (path === "/trpc/notes.list") return trpcOk({ notes: [detail.note] });
      if (path === "/trpc/documents.list") return trpcOk({ documents: [] });
      if (path === "/trpc/highlights.list") return trpcOk({ highlights: [] });
      if (path === "/trpc/recall.preview")
        return trpcOk({
          text: detail.note.bodyMarkdown,
          title: detail.note.title,
          author: null,
          eligible: true,
          paused: false,
          version,
          suggestion: null,
        });
      if (path === "/trpc/recall.memorise") {
        MemoriseInputSchema.parse(readTrpcInput(url, init));
        return trpcOk({
          subject: source,
          cardId: "88888888-8888-4888-8888-888888888888",
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    const user = userEvent.setup();
    const { default: NotesIndexPage } =
      await import("@/app/(portal)/notes/page");
    const list = render(<NotesIndexPage />);
    await screen.findByRole("link", { name: detail.note.title });
    await user.click(screen.getByRole("button", { name: "Memorise" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    list.unmount();

    testNavigation.params = { id: NOTE_ID };
    const { default: NoteDetailPage } =
      await import("@/app/(portal)/notes/[id]/page");
    render(<NoteDetailPage />);
    const title = await screen.findByRole("textbox", { name: "Note title" });
    await user.type(title, " (draft)");
    await user.click(screen.getByRole("button", { name: "Memorise" }));
    const dialog = within(
      await screen.findByRole("dialog", { name: "Memorise" }),
    );
    await dialog.findByText(detail.note.bodyMarkdown);
    await user.type(
      dialog.getByRole("textbox", { name: "Question" }),
      "What helps recall?",
    );
    await user.type(dialog.getByRole("textbox", { name: "Answer" }), "Spacing");
    await user.click(dialog.getByRole("button", { name: "Add to Review" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(title).toHaveProperty("value", "Evergreen Synthesis (draft)");
    expect(effects).toEqual([
      ["/trpc/recall.preview", { source, mode: "qa" }],
      ["/trpc/recall.preview", { source, mode: "qa" }],
      [
        "/trpc/recall.memorise",
        {
          source,
          version,
          operationId: expect.any(String),
          draft: { mode: "qa", front: "What helps recall?", back: "Spacing" },
        },
      ],
    ]);
  });

  test("a citation opens its passage with a return to the source Note and keeps unsaved edits", async () => {
    const citation = `[Saved passage](almetia://highlight/${HIGHLIGHT_ID})`;
    const href = `/highlights/${HIGHLIGHT_ID}?from=%2Fnotes%2F${NOTE_ID}`;
    const detail = makeNoteDetail(citation);
    const writes: string[] = [];
    installFetchMock((url, init) => {
      if (init?.method === "POST") writes.push(new URL(url).pathname);
      if (url.includes("/trpc/space.me"))
        return trpcOk(makeSpaceResponse(SPACE_A));
      if (url.includes("/trpc/notes.get")) {
        return trpcOk({
          ...detail,
          outgoingLinks: detail.outgoingLinks.map((link) => ({
            ...link,
            toType: "highlight",
            toId: HIGHLIGHT_ID,
            toTitle: "The second passage",
          })),
          backlinks: detail.backlinks.map((item) => ({
            ...item,
            excerpt: `[Supporting passage](almetia://highlight/${HIGHLIGHT_ID})`,
          })),
        });
      }
      if (url.includes("/trpc/documents.list"))
        return trpcOk({ documents: [] });
      if (url.includes("/trpc/highlights.list"))
        return trpcOk({ highlights: [], nextCursor: "more" });
      if (url.includes("/trpc/notes.list"))
        return trpcOk({ notes: [detail.note] });
      return trpcOk({});
    });

    const user = userEvent.setup();
    const { default: NotesIndexPage } =
      await import("@/app/(portal)/notes/page");
    const index = render(<NotesIndexPage />);
    const preview = await screen.findByRole("link", { name: "Saved passage" });
    expect(preview.getAttribute("href")).toBe(href);
    await user.click(screen.getByRole("button", { name: "New Note" }));
    await user.type(
      screen.getByRole("textbox", { name: "Note title" }),
      "Unsaved",
    );
    expect(
      screen
        .getByRole("link", { name: "Saved passage" })
        .getAttribute("target"),
    ).toBe("_blank");
    await act(async () => clearOfflineStore());
    expect(screen.queryByRole("link", { name: "Saved passage" })).toBeNull();
    index.unmount();

    testNavigation.params = { id: NOTE_ID };
    const { default: NoteDetailPage } =
      await import("@/app/(portal)/notes/[id]/page");
    render(<NoteDetailPage />);
    const outgoing = await screen.findByRole("link", {
      name: /The second passage/,
    });
    expect(outgoing.getAttribute("href")).toBe(href);
    expect(outgoing.getAttribute("target")).toBeNull();
    const excerpt = screen.getByRole("link", { name: "Supporting passage" });
    expect(excerpt.getAttribute("href")).toBe(
      `/highlights/${HIGHLIGHT_ID}?from=%2Fnotes%2F${CITING_NOTE_ID}`,
    );
    await user.click(
      await screen.findByRole("link", { name: "Saved passage" }),
    );
    expect(testNavigation.pushed).toEqual([href]);

    const title = screen.getByRole("textbox", { name: "Note title" });
    await user.type(title, " draft");
    expect(outgoing.getAttribute("target")).toBe("_blank");
    expect(
      screen
        .getByRole("link", { name: "Supporting passage" })
        .getAttribute("target"),
    ).toBe("_blank");
    await user.click(outgoing);
    expect(title).toHaveProperty("value", "Evergreen Synthesis draft");
    expect(writes).toEqual([]);
    await act(async () => clearOfflineStore());
    expect(
      screen.queryByRole("link", { name: /The second passage/ }),
    ).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Note title" })).toBeNull();
  });

  test("inserts typed @ mention with selected relation, renders preview switch and backlinks, and saves over /trpc with 0 /v1 calls", async () => {
    const requestedUrls: string[] = [];
    let savedBody = "";

    installFetchMock((url, init) => {
      requestedUrls.push(url);
      if (url.includes("/trpc/space.me")) {
        return trpcOk(makeSpaceResponse(SPACE_A));
      }
      if (url.includes("/trpc/notes.get")) {
        return trpcOk(makeNoteDetail("Initial text."));
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({
          documents: [
            {
              id: DOC_ID,
              spaceId: SPACE_A,
              kind: "web",
              title: "Spaced Repetition Systems",
              author: "Andy Matuschak",
              canonicalUrl: "https://example.com/srs",
              readingStatus: "inbox",
              brainStatus: "evergreen",
              fetchStatus: "ready",
              createdAt: "2026-12-01T08:00:00.000Z",
              updatedAt: "2026-12-01T08:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/notes.update")) {
        const input = readTrpcInput(url, init);
        if (
          typeof input === "object" &&
          input !== null &&
          "bodyMarkdown" in input &&
          typeof input.bodyMarkdown === "string"
        ) {
          savedBody = input.bodyMarkdown;
        }
        return trpcOk(makeNoteDetail(savedBody));
      }
      return trpcOk({});
    });

    testNavigation.params = { id: NOTE_ID };
    const { default: NoteDetailPage } =
      await import("@/app/(portal)/notes/[id]/page");
    const user = userEvent.setup();
    render(<NoteDetailPage />);

    const editor = await screen.findByRole("textbox", { name: "Note body" });
    expect(screen.getByText("Backlinks (1)")).toBeTruthy();
    expect(screen.getByText("Memory Systems")).toBeTruthy();
    expect(screen.getByText("Contradicts")).toBeTruthy();

    const relationTrigger = screen.getByRole("combobox", {
      name: "Mention relation",
    });
    await user.click(relationTrigger);
    const supportsOption = await screen.findByRole("option", {
      name: "Supports",
    });
    await user.click(supportsOption);

    await appendInEditor(user, editor, " See @Spaced");
    await user.keyboard("{Control>} {/Control}");

    const mentionOption = await screen.findByRole("option", {
      name: /Spaced Repetition Systems/i,
    });
    await user.click(mentionOption);

    const expectedLink = `[Spaced Repetition Systems](almetia://document/${DOC_ID}?rel=supports)`;
    await waitFor(() => {
      const insertedAnchor = editor.querySelector(
        `a[href="almetia://document/${DOC_ID}?rel=supports"]`,
      );
      expect(insertedAnchor?.textContent).toBe("Spaced Repetition Systems");
    });

    expect(
      screen.queryByRole("switch", { name: "Live Markdown preview" }),
    ).toBeNull();
    await user.click(screen.getByRole("button", { name: "Raw Markdown" }));
    const rawBody = screen.getByRole("textbox", { name: "Note body" });
    expect(rawBody).toHaveProperty(
      "value",
      expect.stringContaining(expectedLink),
    );
    await user.click(screen.getByRole("button", { name: "Rich editor" }));

    await user.click(screen.getByRole("button", { name: "Save Note" }));
    await waitFor(() => {
      expect(savedBody).toContain(expectedLink);
    });

    expect(requestedUrls.some((u) => u.includes("/v1/"))).toBe(false);
    expect(requestedUrls.some((u) => u.includes("/trpc/notes.update"))).toBe(
      true,
    );
  });

  test("persists offline Note draft across remount reload and flushes once via tRPC sync.push with 0 /v1 calls", async () => {
    const requestedUrls: string[] = [];
    const syncPushCalls: unknown[] = [];

    installFetchMock((url, init) => {
      requestedUrls.push(url);
      if (url.includes("/trpc/space.me")) {
        return trpcOk(makeSpaceResponse(SPACE_A));
      }
      if (url.includes("/trpc/notes.get")) {
        return trpcOk(makeNoteDetail("Server baseline."));
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/sync.push")) {
        const input = readTrpcInput(url, init);
        syncPushCalls.push(input);
        const ops =
          typeof input === "object" &&
          input !== null &&
          "ops" in input &&
          Array.isArray(input.ops)
            ? input.ops
            : [];
        return trpcOk({
          results: ops.map((op) => ({
            clientOpId:
              typeof op === "object" &&
              op !== null &&
              "clientOpId" in op &&
              typeof op.clientOpId === "string"
                ? op.clientOpId
                : "op-1",
            kind: "note.upsert",
            status: "applied",
            entityId: NOTE_ID,
            serverRecord: {
              id: NOTE_ID,
              slug: "evergreen-synthesis",
              title: "Evergreen Synthesis",
              bodyMarkdown: "Server baseline. Offline edit saved.",
              syncSeq: 13,
              updatedAt: "2026-12-01T10:00:00.000Z",
            },
          })),
        });
      }
      return trpcOk({});
    });

    testNavigation.params = { id: NOTE_ID };
    const { default: NoteDetailPage } =
      await import("@/app/(portal)/notes/[id]/page");
    const user = userEvent.setup();

    const firstRender = render(<NoteDetailPage />);
    const editor = await screen.findByRole("textbox", { name: "Note body" });
    await appendInEditor(user, editor, " Offline edit saved.");
    await user.click(
      screen.getByRole("button", { name: "Save Offline Draft" }),
    );

    await waitFor(async () => {
      const drafts = await listOfflineNoteDrafts(SPACE_A);
      expect(drafts).toHaveLength(1);
      expect(drafts[0]?.bodyMarkdown).toContain("Offline edit saved.");
    });

    firstRender.unmount();

    render(<NoteDetailPage />);
    const reloadedEditor = await screen.findByRole("textbox", {
      name: "Note body",
    });
    await waitFor(() => {
      expect(reloadedEditor.textContent).toContain("Offline edit saved.");
      expect(screen.getByText("Offline draft queued")).toBeTruthy();
    });

    await user.click(
      screen.getByRole("button", { name: "Sync Queued Drafts" }),
    );
    await waitFor(async () => {
      expect(syncPushCalls).toHaveLength(1);
      expect(await listOfflineNoteDrafts(SPACE_A)).toEqual([]);
    });

    expect(requestedUrls.some((u) => u.includes("/v1/"))).toBe(false);
    expect(requestedUrls.some((u) => u.includes("/trpc/sync.push"))).toBe(true);
  });

  test("wipes Space-scoped offline store on offline sign-out finally, Space mismatch, and deduplicates concurrent flush", async () => {
    await saveOfflineNoteDraft({
      spaceId: SPACE_A,
      noteId: NOTE_ID,
      title: "Secret Space A Note",
      slug: "secret-space-a-note",
      bodyMarkdown: "Private draft.",
    });
    expect(await listOfflineNoteDrafts(SPACE_A)).toHaveLength(1);

    let localSignOutCalled = false;
    let redirected = false;
    await signOutAccount({
      signOutGlobal: async () => {
        throw new TypeError("Failed to fetch while offline");
      },
      signOutLocal: async () => {
        localSignOutCalled = true;
      },
      redirectToLogin: () => {
        redirected = true;
      },
    });
    expect(localSignOutCalled).toBe(true);
    expect(redirected).toBe(true);
    expect(await listOfflineNoteDrafts(SPACE_A)).toEqual([]);

    const store = createOfflineStore({ indexedDB: null });
    await store.saveDraft({
      spaceId: SPACE_A,
      title: "Space A Only",
      slug: "space-a-only",
      bodyMarkdown: "Draft A",
    });
    expect(await store.listDrafts(SPACE_A)).toHaveLength(1);

    const switched = await store.ensureSpace(SPACE_B);
    expect(switched.wiped).toBe(true);
    expect(switched.previousSpaceId).toBe(SPACE_A);
    expect(await store.listDrafts(SPACE_B)).toEqual([]);

    await store.saveDraft({
      spaceId: SPACE_B,
      title: "Idempotent Flush",
      slug: "idempotent-flush",
      bodyMarkdown: "Flush once",
    });

    let pushCount = 0;
    const [firstFlush, secondFlush] = await Promise.all([
      store.flushDrafts({
        spaceId: SPACE_B,
        pushSyncOps: async (ops) => {
          pushCount += 1;
          await new Promise((resolve) => setTimeout(resolve, 15));
          return {
            results: ops.map((op) => ({
              clientOpId: op.clientOpId,
              status: "applied",
              entityId: NOTE_ID,
            })),
          };
        },
      }),
      store.flushDrafts({
        spaceId: SPACE_B,
        pushSyncOps: async () => {
          pushCount += 1;
          return { results: [] };
        },
      }),
    ]);

    expect(pushCount).toBe(1);
    expect(firstFlush.flushedCount).toBe(1);
    expect(secondFlush.flushedCount).toBe(1);
    expect(await store.listDrafts(SPACE_B)).toEqual([]);

    const singletonSwitch = await ensureOfflineSpace(SPACE_B);
    expect(singletonSwitch.spaceId).toBe(SPACE_B);
    const noopFlush = await flushOfflineNoteDrafts({
      spaceId: SPACE_B,
      pushSyncOps: async () => ({ results: [] }),
    });
    expect(noopFlush.flushedCount).toBe(0);
  });

  test("splits offline draft flushes into batches of at most 100 ops and stops if store clears mid-flush", async () => {
    const store = createOfflineStore({ indexedDB: null });
    for (let i = 1; i <= 105; i += 1) {
      await store.saveDraft({
        spaceId: SPACE_A,
        title: `Queued Note ${String(i)}`,
        slug: `queued-note-${String(i)}`,
        bodyMarkdown: `Draft body ${String(i)}`,
      });
    }
    expect(await store.listDrafts(SPACE_A)).toHaveLength(105);

    const batchSizes: number[] = [];
    const flushResult = await store.flushDrafts({
      spaceId: SPACE_A,
      pushSyncOps: async (ops) => {
        SyncPushInputSchema.parse({ ops });
        batchSizes.push(ops.length);
        return {
          results: ops.map((op, index) => ({
            clientOpId: op.clientOpId,
            status: "applied",
            entityId: `99999999-9999-4999-8999-${String(batchSizes.length * 1000 + index).padStart(12, "0")}`,
          })),
        };
      },
    });

    expect(batchSizes).toEqual([100, 5]);
    expect(flushResult.flushedCount).toBe(105);
    expect(flushResult.conflictCount).toBe(0);
    expect(flushResult.errorCount).toBe(0);
    expect(flushResult.appliedNotes).toHaveLength(105);
    expect(await store.listDrafts(SPACE_A)).toEqual([]);

    for (let i = 1; i <= 105; i += 1) {
      await store.saveDraft({
        spaceId: SPACE_A,
        title: `Interrupted Note ${String(i)}`,
        slug: `interrupted-note-${String(i)}`,
        bodyMarkdown: `Body ${String(i)}`,
      });
    }
    const interruptedBatches: number[] = [];
    await store.flushDrafts({
      spaceId: SPACE_A,
      pushSyncOps: async (ops) => {
        SyncPushInputSchema.parse({ ops });
        interruptedBatches.push(ops.length);
        await store.clear();
        return {
          results: ops.map((op) => ({
            clientOpId: op.clientOpId,
            status: "applied",
            entityId: NOTE_ID,
          })),
        };
      },
    });
    expect(interruptedBatches).toEqual([100]);
    expect(await store.readActiveSpaceId()).toBeNull();
  });

  test("recovers cached Space offline on /notes/[id] and /notes when API is unreachable, while wiping on HTTP 401", async () => {
    await saveOfflineNoteDraft({
      spaceId: SPACE_A,
      noteId: NOTE_ID,
      title: "Offline Recovery Note",
      slug: "offline-recovery-note",
      bodyMarkdown: "Draft preserved while API is unreachable.",
      baseSyncSeq: 12,
      baseUpdatedAt: "2026-12-01T09:00:00.000Z",
    });

    installFetchMock(() => {
      throw new TypeError("Failed to fetch");
    });

    testNavigation.params = { id: NOTE_ID };
    const { default: NoteDetailPage } =
      await import("@/app/(portal)/notes/[id]/page");
    const detailRender = render(<NoteDetailPage />);

    const editor = await screen.findByRole("textbox", { name: "Note body" });
    await waitFor(() => {
      expect(editor.textContent).toBe(
        "Draft preserved while API is unreachable.",
      );
      expect(screen.getByText("Offline draft queued")).toBeTruthy();
    });
    detailRender.unmount();

    const { default: NotesIndexPage } =
      await import("@/app/(portal)/notes/page");
    const indexRender = render(<NotesIndexPage />);
    await waitFor(() => {
      expect(screen.getByText("Offline drafts (1)")).toBeTruthy();
      expect(screen.getByText("Offline Recovery Note")).toBeTruthy();
    });
    indexRender.unmount();

    installFetchMock(
      () =>
        new Response(JSON.stringify({ message: "Unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    );

    const unauthorizedRender = render(<NoteDetailPage />);
    await waitFor(async () => {
      expect(screen.getByText("Could not load Note")).toBeTruthy();
      expect(await listOfflineNoteDrafts(SPACE_A)).toEqual([]);
    });
    unauthorizedRender.unmount();

    const isolatedStore = createOfflineStore({ indexedDB: null });
    await isolatedStore.ensureSpace(SPACE_A, "user-a");
    await isolatedStore.saveDraft({
      spaceId: SPACE_A,
      title: "User A Secret",
      slug: "user-a-secret",
      bodyMarkdown: "Only for user A.",
    });
    expect(
      await recoverAuthorizedOfflineSpaceId({
        store: isolatedStore,
        readSessionIdentity: async () => ({
          kind: "authenticated",
          userId: "user-a",
        }),
      }),
    ).toBe(SPACE_A);
    expect(
      await recoverAuthorizedOfflineSpaceId({
        store: isolatedStore,
        readSessionIdentity: async () => ({
          kind: "authenticated",
          userId: "user-b",
        }),
      }),
    ).toBeNull();
    expect(await isolatedStore.readActiveSpaceId()).toBeNull();
  });

  test("retains original draft baseSyncSeq and baseUpdatedAt when resaving a draft against a newer server revision", async () => {
    await saveOfflineNoteDraft({
      spaceId: SPACE_A,
      noteId: NOTE_ID,
      title: "Evergreen Synthesis",
      slug: "evergreen-synthesis",
      bodyMarkdown: "Draft based on rev A.",
      baseSyncSeq: 12,
      baseUpdatedAt: "2026-12-01T09:00:00.000Z",
    });

    installFetchMock((url) => {
      if (url.includes("/trpc/space.me")) {
        return trpcOk(makeSpaceResponse(SPACE_A));
      }
      if (url.includes("/trpc/notes.get")) {
        const revB = makeNoteDetail("Server revision B from another device.");
        return trpcOk({
          ...revB,
          note: {
            ...revB.note,
            syncSeq: 15,
            updatedAt: "2026-12-01T11:00:00.000Z",
          },
        });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      return trpcOk({});
    });

    testNavigation.params = { id: NOTE_ID };
    const { default: NoteDetailPage } =
      await import("@/app/(portal)/notes/[id]/page");
    const user = userEvent.setup();
    render(<NoteDetailPage />);

    const editor = await screen.findByRole("textbox", { name: "Note body" });
    await waitFor(() => {
      expect(editor.textContent).toBe("Draft based on rev A.");
    });

    await appendInEditor(user, editor, " Resaved offline.");
    await user.click(
      screen.getByRole("button", { name: "Save Offline Draft" }),
    );

    await waitFor(async () => {
      const drafts = await listOfflineNoteDrafts(SPACE_A);
      expect(drafts).toHaveLength(1);
      expect(drafts[0]?.bodyMarkdown).toContain("Resaved offline.");
      expect(drafts[0]?.baseSyncSeq).toBe(12);
      expect(drafts[0]?.baseUpdatedAt).toBe("2026-12-01T09:00:00.000Z");
    });

    await user.click(
      screen.getByRole("button", { name: "Use Server Version" }),
    );
    await waitFor(() => {
      const reconciled = screen.getByRole("textbox", { name: "Note body" });
      expect(reconciled.textContent).toBe(
        "Server revision B from another device.",
      );
    });

    await user.click(
      screen.getByRole("button", { name: "Save Offline Draft" }),
    );
    await waitFor(async () => {
      const drafts = await listOfflineNoteDrafts(SPACE_A);
      expect(drafts).toHaveLength(1);
      expect(drafts[0]?.baseSyncSeq).toBe(15);
      expect(drafts[0]?.baseUpdatedAt).toBe("2026-12-01T11:00:00.000Z");
    });
  });

  test("preserves unsaved editor changes on reconnect with zero queued drafts, foreign draft flush, and dirty current draft flush", async () => {
    let notesGetCalls = 0;
    let currentServerBody = "Initial text.";
    let currentServerSeq = 12;

    installFetchMock((url, init) => {
      if (url.includes("/trpc/space.me")) {
        return trpcOk(makeSpaceResponse(SPACE_A));
      }
      if (url.includes("/trpc/notes.get")) {
        notesGetCalls += 1;
        const base = makeNoteDetail(currentServerBody);
        return trpcOk({
          ...base,
          note: { ...base.note, syncSeq: currentServerSeq },
        });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/sync.push")) {
        const input = readTrpcInput(url, init);
        const ops =
          typeof input === "object" &&
          input !== null &&
          "ops" in input &&
          Array.isArray(input.ops)
            ? input.ops
            : [];
        return trpcOk({
          results: ops.map((op) => {
            const clientOpId =
              typeof op === "object" &&
              op !== null &&
              "clientOpId" in op &&
              typeof op.clientOpId === "string"
                ? op.clientOpId
                : "op-1";
            const opNoteId =
              typeof op === "object" &&
              op !== null &&
              "noteId" in op &&
              typeof op.noteId === "string"
                ? op.noteId
                : NOTE_ID;
            const opBody =
              typeof op === "object" &&
              op !== null &&
              "bodyMarkdown" in op &&
              typeof op.bodyMarkdown === "string"
                ? op.bodyMarkdown
                : currentServerBody;
            if (opNoteId === NOTE_ID) {
              currentServerBody = opBody;
              currentServerSeq += 1;
            }
            return {
              clientOpId,
              kind: "note.upsert",
              status: "applied",
              entityId: opNoteId,
              serverRecord: {
                id: opNoteId,
                slug: "evergreen-synthesis",
                title: "Evergreen Synthesis",
                bodyMarkdown: opBody,
                syncSeq: currentServerSeq,
                updatedAt: "2026-12-01T12:00:00.000Z",
              },
            };
          }),
        });
      }
      return trpcOk({});
    });

    testNavigation.params = { id: NOTE_ID };
    const { default: NoteDetailPage } =
      await import("@/app/(portal)/notes/[id]/page");
    const user = userEvent.setup();
    render(<NoteDetailPage />);

    const editor = await screen.findByRole("textbox", { name: "Note body" });
    expect(notesGetCalls).toBe(1);

    await appendInEditor(user, editor, " Unsaved local typing.");

    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(notesGetCalls).toBe(1);
    const afterEmptyOnline = screen.getByRole("textbox", { name: "Note body" });
    expect(afterEmptyOnline.textContent).toBe(
      "Initial text. Unsaved local typing.",
    );

    await saveOfflineNoteDraft({
      spaceId: SPACE_A,
      noteId: CITING_NOTE_ID,
      title: "Other Note Draft",
      slug: "other-note-draft",
      bodyMarkdown: "Draft for another Note.",
    });

    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(async () => {
      expect(await listOfflineNoteDrafts(SPACE_A)).toEqual([]);
    });
    expect(notesGetCalls).toBe(1);
    const afterForeignFlush = screen.getByRole("textbox", {
      name: "Note body",
    });
    expect(afterForeignFlush.textContent).toBe(
      "Initial text. Unsaved local typing.",
    );

    await user.click(
      screen.getByRole("button", { name: "Save Offline Draft" }),
    );
    await waitFor(async () => {
      expect(await listOfflineNoteDrafts(SPACE_A)).toHaveLength(1);
    });

    const editorAfterDraft = screen.getByRole("textbox", { name: "Note body" });
    await appendInEditor(user, editorAfterDraft, " Even newer unsaved text.");

    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(async () => {
      expect(await listOfflineNoteDrafts(SPACE_A)).toEqual([]);
    });
    const afterDirtyFlush = screen.getByRole("textbox", { name: "Note body" });
    expect(afterDirtyFlush.textContent).toBe(
      "Initial text. Unsaved local typing. Even newer unsaved text.",
    );
  });

  test("preserves createOnly intent when flushing new offline Note drafts so duplicate slugs conflict instead of overwriting", async () => {
    const store = createOfflineStore({ indexedDB: null });
    await store.saveDraft({
      spaceId: SPACE_A,
      noteId: null,
      title: "Colliding Offline Note",
      slug: "existing-server-slug",
      bodyMarkdown: "Brand new offline body.",
    });

    const pushedOps: unknown[] = [];
    const result = await store.flushDrafts({
      spaceId: SPACE_A,
      pushSyncOps: async (ops) => {
        pushedOps.push(...ops);
        return {
          results: ops.map((op) => ({
            clientOpId: op.clientOpId,
            status: "conflict",
            reason: "duplicate_name",
            message: "A Note with this slug already exists",
          })),
        };
      },
    });

    expect(pushedOps).toHaveLength(1);
    const firstOp = pushedOps[0];
    expect(firstOp).toMatchObject({
      kind: "note.upsert",
      createOnly: true,
      slug: "existing-server-slug",
    });
    expect(
      typeof firstOp === "object" && firstOp !== null && "noteId" in firstOp,
    ).toBe(false);
    expect(result.flushedCount).toBe(0);
    expect(result.conflictCount).toBe(1);

    const remaining = await store.listDrafts(SPACE_A);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.status).toBe("conflict");
    expect(remaining[0]?.errorMessage).toBe(
      "A Note with this slug already exists",
    );
  });

  test("reopens newly created offline drafts from /notes banner to resume editing or resolve a slug conflict", async () => {
    installFetchMock((url) => {
      if (url.includes("/trpc/space.me")) {
        return trpcOk(makeSpaceResponse(SPACE_A));
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      return trpcOk({});
    });

    const { default: NotesIndexPage } =
      await import("@/app/(portal)/notes/page");
    const user = userEvent.setup();
    const firstRender = render(<NotesIndexPage />);

    const newNoteButtons = await screen.findAllByRole("button", {
      name: "New Note",
    });
    const headerNewButton = newNoteButtons[0];
    if (headerNewButton === undefined) {
      throw new Error("Expected New Note button");
    }
    await user.click(headerNewButton);

    const titleInput = await screen.findByRole("textbox", {
      name: "Note title",
    });
    const bodyInput = screen.getByRole("textbox", { name: "Note body" });
    await user.type(titleInput, "Offline New Draft");
    await user.type(bodyInput, "First draft paragraph.");
    await user.click(
      screen.getByRole("button", { name: "Save Offline Draft" }),
    );

    await waitFor(async () => {
      expect(await listOfflineNoteDrafts(SPACE_A)).toHaveLength(1);
    });
    firstRender.unmount();

    await flushOfflineNoteDrafts({
      spaceId: SPACE_A,
      pushSyncOps: async (ops) => ({
        results: ops.map((op) => ({
          clientOpId: op.clientOpId,
          status: "conflict",
          reason: "duplicate_name",
          message: "A Note with this slug already exists",
        })),
      }),
    });

    installFetchMock(() => {
      throw new TypeError("Failed to fetch");
    });

    render(<NotesIndexPage />);
    const editDraftButton = await screen.findByRole("button", {
      name: "Edit offline draft Offline New Draft",
    });
    await user.click(editDraftButton);

    const reopenedTitle = await screen.findByRole("textbox", {
      name: "Note title",
    });
    const reopenedSlug = screen.getByRole("textbox", { name: "Slug" });
    const reopenedBody = screen.getByRole("textbox", { name: "Note body" });
    expect(reopenedTitle).toHaveProperty("value", "Offline New Draft");
    expect(reopenedSlug).toHaveProperty("value", "offline-new-draft");
    expect(reopenedBody.textContent).toBe("First draft paragraph.");
    expect(screen.getByRole("alert").textContent).toContain(
      "A Note with this slug already exists",
    );

    await user.clear(reopenedSlug);
    await user.type(reopenedSlug, "offline-new-draft-2");
    await appendInEditor(user, reopenedBody, " Resumed offline.");
    await user.click(
      screen.getByRole("button", { name: "Save Offline Draft" }),
    );

    await waitFor(async () => {
      const drafts = await listOfflineNoteDrafts(SPACE_A);
      expect(drafts).toHaveLength(1);
      expect(drafts[0]?.slug).toBe("offline-new-draft-2");
      expect(drafts[0]?.bodyMarkdown).toBe(
        "First draft paragraph. Resumed offline.",
      );
      expect(drafts[0]?.status).toBe("queued");
    });
  });

  test("adopts synced Note identity when keeping a dirty /notes composer open after flushing a new offline draft [control:notes-append-order]", async () => {
    const createdNoteId = "88888888-8888-4888-8888-888888888888";
    const createdCalls: unknown[] = [];
    const updatedCalls: unknown[] = [];

    installFetchMock((url, init) => {
      if (url.includes("/trpc/space.me")) {
        return trpcOk(makeSpaceResponse(SPACE_A));
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/sync.push")) {
        const input = readTrpcInput(url, init);
        const ops =
          typeof input === "object" &&
          input !== null &&
          "ops" in input &&
          Array.isArray(input.ops)
            ? input.ops
            : [];
        return trpcOk({
          results: ops.map((op) => ({
            clientOpId:
              typeof op === "object" &&
              op !== null &&
              "clientOpId" in op &&
              typeof op.clientOpId === "string"
                ? op.clientOpId
                : "op-1",
            kind: "note.upsert",
            status: "applied",
            entityId: createdNoteId,
            serverRecord: {
              id: createdNoteId,
              slug: "draft-then-sync",
              title: "Draft Then Sync",
              bodyMarkdown: "First line.",
              syncSeq: 20,
              updatedAt: "2026-12-01T12:00:00.000Z",
            },
          })),
        });
      }
      if (url.includes("/trpc/notes.create")) {
        createdCalls.push(readTrpcInput(url, init));
        return new Response(
          JSON.stringify({ message: "Duplicate slug conflict" }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/trpc/notes.update")) {
        const input = readTrpcInput(url, init);
        updatedCalls.push(input);
        return trpcOk({
          ...makeNoteDetail("First line. Second unsaved line."),
          note: {
            ...makeNoteDetail("First line. Second unsaved line.").note,
            id: createdNoteId,
            title: "Draft Then Sync",
            slug: "draft-then-sync",
          },
        });
      }
      return trpcOk({});
    });

    const { default: NotesIndexPage } =
      await import("@/app/(portal)/notes/page");
    const user = userEvent.setup();
    render(<NotesIndexPage />);

    const newNoteButtons = await screen.findAllByRole("button", {
      name: "New Note",
    });
    const headerNewButton = newNoteButtons[0];
    if (headerNewButton === undefined) {
      throw new Error("Expected New Note button");
    }
    await user.click(headerNewButton);

    const titleInput = await screen.findByRole("textbox", {
      name: "Note title",
    });
    const bodyInput = screen.getByRole("textbox", { name: "Note body" });
    await user.type(titleInput, "Draft Then Sync");
    await user.type(bodyInput, "First line.");
    await user.click(
      screen.getByRole("button", { name: "Save Offline Draft" }),
    );
    await waitFor(async () => {
      expect(await listOfflineNoteDrafts(SPACE_A)).toHaveLength(1);
    });

    await appendInEditor(user, bodyInput, " Second unsaved line.");

    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });

    const saveNoteButton = await screen.findByRole("button", {
      name: "Save Note",
    });
    expect(bodyInput.textContent).toBe("First line. Second unsaved line.");

    await user.click(
      screen.getByRole("button", { name: "Save Offline Draft" }),
    );
    await waitFor(async () => {
      const drafts = await listOfflineNoteDrafts(SPACE_A);
      expect(drafts).toHaveLength(1);
      expect(drafts[0]?.noteId).toBe(createdNoteId);
      expect(drafts[0]?.baseSyncSeq).toBe(20);
      expect(drafts[0]?.baseUpdatedAt).toBe("2026-12-01T12:00:00.000Z");
    });

    await user.click(saveNoteButton);
    await waitFor(() => {
      expect(updatedCalls).toHaveLength(1);
    });
    expect(createdCalls).toEqual([]);
    expect(updatedCalls[0]).toMatchObject({
      id: createdNoteId,
      bodyMarkdown: "First line. Second unsaved line.",
    });
  });

  test("attaches acknowledged Note id and revision to a replacement draft saved while sync.push is in flight", async () => {
    const store = createOfflineStore({ indexedDB: null });
    const createdNoteId = "77777777-7777-4777-8777-777777777777";
    const initial = await store.saveDraft({
      spaceId: SPACE_A,
      noteId: null,
      title: "Mid-Flight Draft",
      slug: "mid-flight-draft",
      bodyMarkdown: "Revision 1.",
    });

    const firstFlush = await store.flushDrafts({
      spaceId: SPACE_A,
      pushSyncOps: async (ops) => {
        await store.saveDraft({
          spaceId: SPACE_A,
          draftKey: initial.draftKey,
          noteId: null,
          title: "Mid-Flight Draft",
          slug: "mid-flight-draft",
          bodyMarkdown: "Revision 2 saved mid-flight.",
        });
        return {
          results: ops.map((op) => ({
            clientOpId: op.clientOpId,
            status: "applied",
            entityId: createdNoteId,
            serverRecord: {
              id: createdNoteId,
              slug: "mid-flight-draft",
              title: "Mid-Flight Draft",
              bodyMarkdown: "Revision 1.",
              syncSeq: 20,
              updatedAt: "2026-12-01T12:00:00.000Z",
            },
          })),
        };
      },
    });

    expect(firstFlush.flushedCount).toBe(1);
    expect(firstFlush.appliedNotes[0]?.noteId).toBe(createdNoteId);

    const remaining = await store.listDrafts(SPACE_A);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({
      draftKey: initial.draftKey,
      noteId: createdNoteId,
      bodyMarkdown: "Revision 2 saved mid-flight.",
      baseSyncSeq: 20,
      baseUpdatedAt: "2026-12-01T12:00:00.000Z",
      status: "queued",
    });

    const secondOps: unknown[] = [];
    const secondFlush = await store.flushDrafts({
      spaceId: SPACE_A,
      pushSyncOps: async (ops) => {
        secondOps.push(...ops);
        return {
          results: ops.map((op) => ({
            clientOpId: op.clientOpId,
            status: "applied",
            entityId: createdNoteId,
            serverRecord: {
              id: createdNoteId,
              slug: "mid-flight-draft",
              title: "Mid-Flight Draft",
              bodyMarkdown: "Revision 2 saved mid-flight.",
              syncSeq: 21,
              updatedAt: "2026-12-01T12:01:00.000Z",
            },
          })),
        };
      },
    });

    expect(secondFlush.flushedCount).toBe(1);
    expect(secondOps).toHaveLength(1);
    expect(secondOps[0]).toMatchObject({
      kind: "note.upsert",
      noteId: createdNoteId,
      baseSyncSeq: 20,
      baseUpdatedAt: "2026-12-01T12:00:00.000Z",
      bodyMarkdown: "Revision 2 saved mid-flight.",
    });
    expect(
      typeof secondOps[0] === "object" &&
        secondOps[0] !== null &&
        "createOnly" in secondOps[0],
    ).toBe(false);
    expect(await store.listDrafts(SPACE_A)).toEqual([]);
  });

  test("allocates distinct draft keys and slugs for repeated fresh web offline Notes instead of overwriting earlier drafts", async () => {
    installFetchMock((url) => {
      if (url.includes("/trpc/space.me")) {
        return trpcOk(makeSpaceResponse(SPACE_A));
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      return trpcOk({});
    });

    const { default: NotesIndexPage } =
      await import("@/app/(portal)/notes/page");
    const user = userEvent.setup();
    render(<NotesIndexPage />);

    const openNewNote = async () => {
      const buttons = await screen.findAllByRole("button", {
        name: "New Note",
      });
      const button = buttons[0];
      if (button === undefined) {
        throw new Error("Expected New Note button");
      }
      await user.click(button);
    };

    await openNewNote();
    await user.type(
      await screen.findByRole("textbox", { name: "Note title" }),
      "Meeting",
    );
    await user.type(
      screen.getByRole("textbox", { name: "Note body" }),
      "First meeting body.",
    );
    await user.click(
      screen.getByRole("button", { name: "Save Offline Draft" }),
    );
    await waitFor(async () => {
      expect(await listOfflineNoteDrafts(SPACE_A)).toHaveLength(1);
    });

    await user.click(screen.getByRole("button", { name: "Close Editor" }));

    await openNewNote();
    await user.type(
      await screen.findByRole("textbox", { name: "Note title" }),
      "Meeting",
    );
    await user.type(
      screen.getByRole("textbox", { name: "Note body" }),
      "Second meeting body.",
    );
    await user.click(
      screen.getByRole("button", { name: "Save Offline Draft" }),
    );

    await waitFor(async () => {
      const drafts = await listOfflineNoteDrafts(SPACE_A);
      expect(drafts).toHaveLength(2);
      expect(new Set(drafts.map((d) => d.draftKey)).size).toBe(2);
      expect(drafts.map((d) => d.slug).sort()).toEqual([
        "meeting",
        "meeting-2",
      ]);
      expect(drafts.find((d) => d.slug === "meeting")?.bodyMarkdown).toBe(
        "First meeting body.",
      );
      expect(drafts.find((d) => d.slug === "meeting-2")?.bodyMarkdown).toBe(
        "Second meeting body.",
      );
    });

    const slugInput = screen.getByRole("textbox", { name: "Slug" });
    expect(slugInput).toHaveProperty("value", "meeting-2");

    await user.clear(slugInput);
    await user.type(slugInput, "meeting");
    await user.click(
      screen.getByRole("button", { name: "Save Offline Draft" }),
    );
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("slug");
    });
    const draftsAfterConflict = await listOfflineNoteDrafts(SPACE_A);
    expect(
      draftsAfterConflict.find((d) => d.slug === "meeting")?.bodyMarkdown,
    ).toBe("First meeting body.");
  });

  test("reads live dirty state when a web draft flush completes so edits typed during sync.push stay intact on /notes and /notes/[id]", async () => {
    const createdNoteId = "66666666-6666-4666-8666-666666666666";
    let releasePush: (() => void) | null = null;
    const pushStarted = new Promise<void>((resolve) => {
      releasePush = resolve;
    });
    let resolvePushResponse: ((resp: Response) => void) | null = null;

    installFetchMock((url, init) => {
      if (url.includes("/trpc/space.me")) {
        return trpcOk(makeSpaceResponse(SPACE_A));
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/sync.push")) {
        const input = readTrpcInput(url, init);
        const ops =
          typeof input === "object" &&
          input !== null &&
          "ops" in input &&
          Array.isArray(input.ops)
            ? input.ops
            : [];
        releasePush?.();
        return new Promise<Response>((resolve) => {
          resolvePushResponse = () => {
            resolve(
              trpcOk({
                results: ops.map((op) => ({
                  clientOpId:
                    typeof op === "object" &&
                    op !== null &&
                    "clientOpId" in op &&
                    typeof op.clientOpId === "string"
                      ? op.clientOpId
                      : "op-1",
                  kind: "note.upsert",
                  status: "applied",
                  entityId: createdNoteId,
                  serverRecord: {
                    id: createdNoteId,
                    slug: "mid-sync-typing",
                    title: "Mid-Sync Typing",
                    bodyMarkdown: "Initial saved line.",
                    syncSeq: 22,
                    updatedAt: "2026-12-01T12:30:00.000Z",
                  },
                })),
              }),
            );
          };
        });
      }
      return trpcOk({});
    });

    const { default: NotesIndexPage } =
      await import("@/app/(portal)/notes/page");
    const user = userEvent.setup();
    const indexRender = render(<NotesIndexPage />);

    const newNoteButtons = await screen.findAllByRole("button", {
      name: "New Note",
    });
    const firstNewBtn = newNoteButtons[0];
    if (firstNewBtn === undefined) {
      throw new Error("Expected New Note button");
    }
    await user.click(firstNewBtn);

    await user.type(
      await screen.findByRole("textbox", { name: "Note title" }),
      "Mid-Sync Typing",
    );
    const bodyInput = screen.getByRole("textbox", { name: "Note body" });
    await user.type(bodyInput, "Initial saved line.");
    await user.click(
      screen.getByRole("button", { name: "Save Offline Draft" }),
    );
    await waitFor(async () => {
      expect(await listOfflineNoteDrafts(SPACE_A)).toHaveLength(1);
    });

    const syncButtons = screen.getAllByRole("button", {
      name: "Sync Queued Drafts",
    });
    const editorSyncButton = syncButtons[0];
    if (editorSyncButton === undefined) {
      throw new Error("Expected Sync Queued Drafts button");
    }
    await user.click(editorSyncButton);
    await pushStarted;

    await appendInEditor(user, bodyInput, " Typed while flushing.");

    await act(async () => {
      resolvePushResponse?.(trpcOk({}));
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Save Note" })).toBeTruthy();
    });
    const survivingBody = screen.getByRole("textbox", { name: "Note body" });
    expect(survivingBody.textContent).toBe(
      "Initial saved line. Typed while flushing.",
    );
    indexRender.unmount();

    await clearOfflineStore();
    let releaseDetailPush: (() => void) | null = null;
    const detailPushStarted = new Promise<void>((resolve) => {
      releaseDetailPush = resolve;
    });
    let resolveDetailPush: (() => void) | null = null;

    installFetchMock((url, init) => {
      if (url.includes("/trpc/space.me")) {
        return trpcOk(makeSpaceResponse(SPACE_A));
      }
      if (url.includes("/trpc/notes.get")) {
        return trpcOk(makeNoteDetail("Server line."));
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/sync.push")) {
        const input = readTrpcInput(url, init);
        const ops =
          typeof input === "object" &&
          input !== null &&
          "ops" in input &&
          Array.isArray(input.ops)
            ? input.ops
            : [];
        releaseDetailPush?.();
        return new Promise<Response>((resolve) => {
          resolveDetailPush = () => {
            resolve(
              trpcOk({
                results: ops.map((op) => ({
                  clientOpId:
                    typeof op === "object" &&
                    op !== null &&
                    "clientOpId" in op &&
                    typeof op.clientOpId === "string"
                      ? op.clientOpId
                      : "op-detail-1",
                  kind: "note.upsert",
                  status: "applied",
                  entityId: NOTE_ID,
                  serverRecord: {
                    id: NOTE_ID,
                    slug: "evergreen-synthesis",
                    title: "Evergreen Synthesis",
                    bodyMarkdown: "Server line. Draft edit.",
                    syncSeq: 13,
                    updatedAt: "2026-12-01T12:35:00.000Z",
                  },
                })),
              }),
            );
          };
        });
      }
      return trpcOk({});
    });

    testNavigation.params = { id: NOTE_ID };
    const { default: NoteDetailPage } =
      await import("@/app/(portal)/notes/[id]/page");
    render(<NoteDetailPage />);

    const detailBody = await screen.findByRole("textbox", {
      name: "Note body",
    });
    await appendInEditor(user, detailBody, " Draft edit.");
    await user.click(
      screen.getByRole("button", { name: "Save Offline Draft" }),
    );
    await waitFor(async () => {
      expect(await listOfflineNoteDrafts(SPACE_A)).toHaveLength(1);
    });

    await user.click(
      screen.getByRole("button", { name: "Sync Queued Drafts" }),
    );
    await detailPushStarted;

    await appendInEditor(user, detailBody, " Typed during detail flush.");

    await act(async () => {
      resolveDetailPush?.();
    });

    await waitFor(async () => {
      expect(await listOfflineNoteDrafts(SPACE_A)).toEqual([]);
    });
    const survivingDetailBody = screen.getByRole("textbox", {
      name: "Note body",
    });
    expect(survivingDetailBody.textContent).toBe(
      "Server line. Draft edit. Typed during detail flush.",
    );
  });

  test("rejects oversized Note title or Markdown body before saving a web offline draft", async () => {
    installFetchMock((url) => {
      if (url.includes("/trpc/space.me")) {
        return trpcOk(makeSpaceResponse(SPACE_A));
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      return trpcOk({});
    });

    const { default: NotesIndexPage } =
      await import("@/app/(portal)/notes/page");
    const user = userEvent.setup();
    render(<NotesIndexPage />);

    const newNoteButtons = await screen.findAllByRole("button", {
      name: "New Note",
    });
    const firstBtn = newNoteButtons[0];
    if (firstBtn === undefined) {
      throw new Error("Expected New Note button");
    }
    await user.click(firstBtn);

    const titleInput = await screen.findByRole("textbox", {
      name: "Note title",
    });
    await user.click(titleInput);
    await user.paste("t".repeat(301));
    await user.click(
      screen.getByRole("button", { name: "Save Offline Draft" }),
    );

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("300");
    });
    expect(await listOfflineNoteDrafts(SPACE_A)).toEqual([]);
  });

  test("preserves edits typed while online createNote is pending and switches composer to edit mode", async () => {
    const CREATED_NOTE_ID = "99999999-9999-4999-8999-999999999901";
    let resolveCreate: (() => void) | undefined;
    let releaseCreateStarted: (() => void) | undefined;
    const createStarted = new Promise<void>((resolve) => {
      releaseCreateStarted = resolve;
    });
    const updateInputs: Record<string, unknown>[] = [];
    let createCalls = 0;

    installFetchMock((url, init) => {
      if (url.includes("/trpc/space.me")) {
        return trpcOk(makeSpaceResponse(SPACE_A));
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      if (url.includes("/trpc/notes.create")) {
        createCalls += 1;
        releaseCreateStarted?.();
        return new Promise<Response>((resolve) => {
          resolveCreate = () => {
            resolve(
              trpcOk({
                note: {
                  id: CREATED_NOTE_ID,
                  spaceId: SPACE_A,
                  title: "Online Note",
                  slug: "online-note",
                  bodyMarkdown: "Initial line.",
                  syncSeq: 5,
                  createdAt: "2026-12-01T15:20:00.000Z",
                  updatedAt: "2026-12-01T15:20:00.000Z",
                },
                outgoingLinks: [],
                backlinks: [],
              }),
            );
          };
        });
      }
      if (url.includes("/trpc/notes.update")) {
        const input = readTrpcInput(url, init);
        if (typeof input === "object" && input !== null) {
          updateInputs.push(input as Record<string, unknown>);
        }
        return trpcOk({
          note: {
            id: CREATED_NOTE_ID,
            spaceId: SPACE_A,
            title: "Online Note",
            slug: "online-note",
            bodyMarkdown: "Initial line. Typed while creating.",
            syncSeq: 6,
            createdAt: "2026-12-01T15:20:00.000Z",
            updatedAt: "2026-12-01T15:21:00.000Z",
          },
          outgoingLinks: [],
          backlinks: [],
        });
      }
      return trpcOk({});
    });

    const { default: NotesIndexPage } =
      await import("@/app/(portal)/notes/page");
    const user = userEvent.setup();
    render(<NotesIndexPage />);

    const newNoteButtons = await screen.findAllByRole("button", {
      name: "New Note",
    });
    const firstBtn = newNoteButtons[0];
    if (firstBtn === undefined) {
      throw new Error("Expected New Note button");
    }
    await user.click(firstBtn);

    const titleInput = await screen.findByRole("textbox", {
      name: "Note title",
    });
    const bodyInput = screen.getByRole("textbox", { name: "Note body" });
    await user.type(titleInput, "Online Note");
    await user.type(bodyInput, "Initial line.");
    await user.click(screen.getByRole("button", { name: "Create Note" }));
    await createStarted;

    await appendInEditor(user, bodyInput, " Typed while creating.");

    await act(async () => {
      resolveCreate?.();
    });

    await waitFor(() => {
      expect(screen.getByText("Edit Evergreen Note")).toBeTruthy();
    });
    expect(testNavigation.pushed).toEqual([]);
    expect(screen.getByRole("textbox", { name: "Note body" }).textContent).toBe(
      "Initial line. Typed while creating.",
    );

    await user.click(screen.getByRole("button", { name: "Save Note" }));
    await waitFor(() => {
      expect(updateInputs).toHaveLength(1);
    });
    expect(createCalls).toBe(1);
    expect(updateInputs[0]?.id).toBe(CREATED_NOTE_ID);
    expect(updateInputs[0]?.bodyMarkdown).toBe(
      "Initial line. Typed while creating.",
    );
    expect(testNavigation.pushed).toEqual([`/notes/${CREATED_NOTE_ID}`]);
  });

  test("reports localStorage fallback write failures instead of claiming an offline draft was saved", async () => {
    installFetchMock((url) => {
      if (url.includes("/trpc/space.me")) {
        return trpcOk(makeSpaceResponse(SPACE_A));
      }
      if (url.includes("/trpc/notes.list")) {
        return trpcOk({ notes: [] });
      }
      if (url.includes("/trpc/documents.list")) {
        return trpcOk({ documents: [] });
      }
      if (url.includes("/trpc/highlights.list")) {
        return trpcOk({ highlights: [] });
      }
      return trpcOk({});
    });

    const originalStorage = globalThis.localStorage;
    const throwingStorage: Storage = {
      get length() {
        return originalStorage.length;
      },
      clear() {
        originalStorage.clear();
      },
      getItem(key: string) {
        return originalStorage.getItem(key);
      },
      key(index: number) {
        return originalStorage.key(index);
      },
      removeItem(key: string) {
        originalStorage.removeItem(key);
      },
      setItem() {
        throw new Error("QuotaExceededError");
      },
    };
    Object.defineProperty(globalThis, "localStorage", {
      value: throwingStorage,
      configurable: true,
      writable: true,
    });

    try {
      await expect(
        saveOfflineNoteDraft({
          spaceId: SPACE_A,
          title: "Quota Note",
          slug: "quota-note",
          bodyMarkdown: "Draft body",
        }),
      ).rejects.toThrow(/browser storage|QuotaExceededError/i);

      const { default: NotesIndexPage } =
        await import("@/app/(portal)/notes/page");
      const user = userEvent.setup();
      render(<NotesIndexPage />);

      const newNoteButtons = await screen.findAllByRole("button", {
        name: "New Note",
      });
      const firstBtn = newNoteButtons[0];
      if (firstBtn === undefined) {
        throw new Error("Expected New Note button");
      }
      await user.click(firstBtn);

      const titleInput = await screen.findByRole("textbox", {
        name: "Note title",
      });
      await user.type(titleInput, "Quota Note");
      await user.click(
        screen.getByRole("button", { name: "Save Offline Draft" }),
      );

      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toMatch(
          /browser storage|QuotaExceededError/i,
        );
      });
      expect(screen.queryByText("Offline draft queued")).toBeNull();
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        value: originalStorage,
        configurable: true,
        writable: true,
      });
    }
  });
});
