import { afterEach, expect, test } from "bun:test";
import {
  type ApplyRemovalInput,
  ApplyRemovalInputSchema,
  type RemovalAction,
} from "@almetia/schemas";
import {
  cacheDailyReviewPlan,
  clearOfflineStore,
  ensureOfflineSpace,
  readCachedDailyReviewPlan,
} from "@/lib/offline-store";
import {
  act,
  cleanup,
  openReaderAction,
  readTrpcInput,
  render,
  screen,
  testNavigation,
  trpcOk,
  userEvent,
  waitFor,
  within,
} from "./setup";
import { removalPreview, removalReceipt } from "./removal-fixture";

const original = globalThis.fetch;
const documentId = "30000000-0000-4000-8000-000000000010";
const spaceId = "20000000-0000-4000-8000-000000000001";
const createdAt = "2026-12-01T08:00:00.000Z";
const article = {
  id: documentId,
  spaceId,
  kind: "web",
  title: "On reading",
  author: null,
  canonicalUrl: null,
  readingStatus: "later",
  brainStatus: "none",
  fetchStatus: "ready",
  createdAt,
  updatedAt: createdAt,
};
const keep = {
  kind: "delete_document",
  documentId,
  includeHighlights: false,
} satisfies RemovalAction;
const include = { ...keep, includeHighlights: true };

test("an offline or expired preview never enables a write and each refresh starts with Highlights kept [control:removal-expiry]", async () => {
  const { RemovalButton } = await import("@/components/removal-dialog");
  const user = userEvent.setup();
  const effects: RemovalAction[] = [];
  const writes: ApplyRemovalInput[] = [];
  const late = Promise.withResolvers<Response>();
  serve((url, init) => {
    if (url.includes("/trpc/removal.preview")) {
      const preview = removalPreview(url, init);
      effects.push(preview.action);
      if (effects.length === 1) throw new TypeError("Offline");
      if (effects.length === 3) return late.promise;
      if (effects.length === 5)
        return trpcOk({ ...preview, expiresAt: "2020-01-01T00:00:00.000Z" });
      return trpcOk(preview);
    }
    const input = ApplyRemovalInputSchema.parse(readTrpcInput(url, init));
    writes.push(input);
    return removalReceipt(input);
  });
  render(<RemovalButton action={keep} onApplied={() => {}} />);
  const trigger = screen.getByRole("button", { name: "Delete document" });
  await user.click(trigger);
  const dialog = within(await screen.findByRole("alertdialog"));
  await dialog.findByText(/Could not load the preview/);
  await user.click(dialog.getByRole("button", { name: "Refresh preview" }));
  await dialog.findByText(/Keep 2 Highlights/);
  const checkbox = dialog.getByRole("checkbox");
  await user.click(checkbox);
  expect(
    dialog.getByRole("button", { name: "Delete document and Highlights" }),
  ).toHaveProperty("disabled", true);
  await user.click(checkbox);
  await dialog.findByText(/Keep 2 Highlights/);
  await act(async () =>
    late.resolve(
      trpcOk({
        action: include,
        title: "Late title",
        highlightCount: 7,
        cardCount: 1,
        enrolmentCount: 0,
        previewKey: "a".repeat(64),
        expiresAt: "2099-01-01T00:00:00.000Z",
      }),
    ),
  );
  expect(dialog.getByRole("status").textContent).toContain("Keep 2 Highlights");
  await user.click(checkbox);
  await dialog.findByText(/Delete 2 Highlights/);
  await user.click(
    dialog.getByRole("button", { name: "Delete document and Highlights" }),
  );
  await user.click(
    await dialog.findByRole("button", { name: "Refresh preview" }),
  );
  await dialog.findByText(/Keep 2 Highlights/);
  expect(dialog.getByRole("checkbox")).toHaveProperty("checked", false);
  expect(document.activeElement).toBe(
    dialog.getByRole("button", { name: "Cancel" }),
  );
  expect(effects).toEqual([keep, keep, include, keep, include, keep]);
  expect(writes).toEqual([]);
  await user.click(dialog.getByRole("button", { name: "Delete document" }));
  await waitFor(() =>
    expect(writes.map((input) => input.action)).toEqual([keep]),
  );
});

test("a mismatched preview cannot include unchecked Highlights [control:removal-target]", async () => {
  const { RemovalButton } = await import("@/components/removal-dialog");
  const user = userEvent.setup();
  serve((url, init) => trpcOk(removalPreview(url, init, { action: include })));
  render(<RemovalButton action={keep} onApplied={() => {}} />);
  await user.click(screen.getByRole("button", { name: "Delete document" }));
  const dialog = within(await screen.findByRole("alertdialog"));
  await dialog.findByRole("button", { name: "Refresh preview" });
  expect(dialog.queryByRole("button", { name: "Delete document" })).toBeNull();
  expect(dialog.getByRole("alert").textContent).toContain(
    "Check a new preview",
  );
});

function serve(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  Reflect.set(
    globalThis,
    "fetch",
    async (request: string | URL | Request, init?: RequestInit) =>
      handler(
        request instanceof Request ? request.url : request.toString(),
        init,
      ),
  );
}

afterEach(async () => {
  cleanup();
  globalThis.fetch = original;
  testNavigation.params = {};
  testNavigation.searchParams = new URLSearchParams();
  testNavigation.pushed = [];
  testNavigation.pathname = "/";
  await clearOfflineStore();
});

test("Reader previews retained cards by default and retries the same explicit deletion after a lost reply [control:removal-preview]", async () => {
  const { default: Reader } =
    await import("../app/(portal)/documents/[id]/page");
  const user = userEvent.setup();
  const previews: RemovalAction[] = [];
  const writes: ApplyRemovalInput[] = [];
  serve((url, init) => {
    if (url.includes("/trpc/documents.get"))
      return trpcOk({ document: article, snapshot: null, highlights: [] });
    if (url.includes("/trpc/projects.list")) return trpcOk({ projects: [] });
    if (url.includes("/trpc/removal.preview")) {
      const preview = removalPreview(url, init, {
        previewKey: previews.length === 0 ? "a".repeat(64) : "b".repeat(64),
      });
      previews.push(preview.action);
      return trpcOk(preview);
    }
    if (url.includes("/trpc/removal.confirm")) {
      const input = ApplyRemovalInputSchema.parse(readTrpcInput(url, init));
      writes.push(input);
      if (writes.length === 1) throw new TypeError("Lost reply");
      return removalReceipt(input);
    }
    throw new Error("Unexpected request " + url);
  });
  testNavigation.params = { id: documentId };
  testNavigation.searchParams = new URLSearchParams({ from: "/inbox" });
  render(<Reader />);
  await openReaderAction("Delete document");
  const dialog = within(await screen.findByRole("alertdialog"));
  const choice = await dialog.findByRole("checkbox", {
    name: "Also delete these Highlights",
  });
  expect(choice).toHaveProperty("checked", false);
  expect(dialog.getByRole("status").textContent).toContain("Keep 2 Highlights");
  expect(dialog.getByRole("status").textContent).toContain("3 cards");
  expect(dialog.getByText("On reading").textContent).toBe(article.title);
  act(() => choice.focus());
  await user.keyboard(" ");
  await dialog.findByText(/Delete 2 Highlights/);
  expect(previews).toEqual([keep, include]);
  expect(writes).toEqual([]);
  const confirm = dialog.getByRole("button", {
    name: "Delete document and Highlights",
  });
  expect(confirm.getAttribute("data-agent-confirm")).toContain("Highlights");
  await user.click(confirm);
  const retry = await dialog.findByRole("button", { name: "Retry" });
  expect(choice).toHaveProperty("disabled", true);
  expect(testNavigation.pushed).toEqual([]);
  await user.click(retry);
  await waitFor(() => expect(testNavigation.pushed).toEqual(["/inbox"]));
  expect(writes).toHaveLength(2);
  expect(writes[0]).toEqual({
    action: include,
    previewKey: "b".repeat(64),
    expiresAt: "2099-01-01T00:00:00.000Z",
    operationId: expect.any(String),
  });
  expect(writes[1]).toEqual(writes[0]);
});

const highlightId = "40000000-0000-4000-8000-000000000010";
const enrolmentId = "50000000-0000-4000-8000-000000000010";
const subject = { kind: "highlight", highlightId } as const;
const enrolment = {
  id: enrolmentId,
  spaceId,
  highlightId,
  noteId: null,
  status: "active",
  enrolledAt: createdAt,
  updatedAt: createdAt,
  syncSeq: 1,
  syncXid: 1,
};
const passage = {
  id: highlightId,
  documentId: null,
  text: "A retained passage.",
  note: "Separate thought.",
  color: null,
  provenance: "verified",
  createdAt,
};

test("Reader removes the confirmed Highlight and restores inspector focus if the next read fails [control:removal-inspector]", async () => {
  const { default: Reader } =
    await import("../app/(portal)/documents/[id]/page");
  const user = userEvent.setup();
  const effects: unknown[] = [];
  serve((url, init) => {
    if (url.includes("/trpc/documents.get")) {
      effects.push("read");
      if (effects.length > 1) throw new TypeError("Offline");
      return trpcOk({
        document: article,
        snapshot: null,
        highlights: [{ ...passage, documentId }],
      });
    }
    if (url.includes("/trpc/projects.list")) return trpcOk({ projects: [] });
    if (url.includes("/trpc/learning.listEnrolments"))
      return trpcOk({ enrolments: [enrolment] });
    if (url.includes("/trpc/removal.preview"))
      return trpcOk(removalPreview(url, init, { title: passage.text }));
    if (url.includes("/trpc/removal.confirm")) {
      const input = ApplyRemovalInputSchema.parse(readTrpcInput(url, init));
      effects.push(input.action);
      return removalReceipt(input);
    }
    return trpcOk({});
  });
  testNavigation.params = { id: documentId };
  render(<Reader />);
  await openReaderAction("Highlights and details");
  const inspector = within(
    await screen.findByRole("dialog", { name: "Document inspector" }),
  );
  await user.click(inspector.getByRole("button", { name: "Delete" }));
  const dialog = within(await screen.findByRole("alertdialog"));
  await dialog.findByText(passage.text);
  await user.click(dialog.getByRole("button", { name: "Delete Highlight" }));
  await waitFor(() =>
    expect(effects).toEqual([
      "read",
      { kind: "delete_highlight", highlightId },
      "read",
    ]),
  );
  expect(inspector.queryByText(passage.text)).toBeNull();
  expect(document.activeElement).toBe(
    inspector.getByRole("heading", { name: "Highlights (0)" }),
  );
});

test("a conflict at the same card count needs a new choice before ending practice [control:removal-conflict]", async () => {
  const user = userEvent.setup();
  const writes: ApplyRemovalInput[] = [];
  const learning: unknown[] = [];
  const { default: Highlights } =
    await import("../app/(portal)/highlights/page");
  serve((url, init) => {
    if (url.includes("/trpc/highlights.list"))
      return trpcOk({ highlights: [passage] });
    if (url.includes("/trpc/projects.list")) return trpcOk({ projects: [] });
    if (url.includes("/trpc/learning.listEnrolments"))
      return trpcOk({ enrolments: writes.length < 2 ? [enrolment] : [] });
    if (url.includes("/trpc/learning.setEnrolment")) {
      learning.push(readTrpcInput(url, init));
      return trpcOk({ enrolment: { ...enrolment, id: crypto.randomUUID() } });
    }
    if (url.includes("/trpc/removal.preview"))
      return trpcOk(
        removalPreview(url, init, {
          title: writes.length === 0 ? passage.text : "Revised passage.",
          previewKey: (writes.length === 0 ? "a" : "b").repeat(64),
        }),
      );
    if (url.includes("/trpc/removal.confirm")) {
      const input = ApplyRemovalInputSchema.parse(readTrpcInput(url, init));
      writes.push(input);
      return writes.length === 1
        ? new Response("Conflict", { status: 409 })
        : removalReceipt(input);
    }
    throw new Error("Unexpected request " + url);
  });
  render(<Highlights />);
  const trigger = await screen.findByRole("button", {
    name: "Remove from memory",
  });
  await user.click(trigger);
  const dialog = within(await screen.findByRole("alertdialog"));
  await dialog.findByText(/retire 3 cards/);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(writes).toEqual([]);
  await user.click(trigger);
  const second = within(await screen.findByRole("alertdialog"));
  await second.findByText(/retire 3 cards/);
  await user.click(second.getByRole("button", { name: "Remove from memory" }));
  await user.click(
    await second.findByRole("button", { name: "Refresh preview" }),
  );
  await second.findByText("Revised passage.");
  expect(writes).toHaveLength(1);
  await user.click(second.getByRole("button", { name: "Remove from memory" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(
    writes.map(({ action, previewKey }) => ({ action, previewKey })),
  ).toEqual([
    { action: { kind: "end_learning", subject }, previewKey: "a".repeat(64) },
    { action: { kind: "end_learning", subject }, previewKey: "b".repeat(64) },
  ]);
  expect(writes[1]?.operationId).not.toBe(writes[0]?.operationId);
  expect(screen.getByText(passage.text).textContent).toBe(passage.text);
  const toggle = screen.getByRole("switch", { name: "Enrol in learning" });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(document.activeElement === toggle).toBe(true);
  await user.click(toggle);
  await waitFor(() =>
    expect(learning).toEqual([
      { subject, status: "active", enrolmentId: null },
    ]),
  );
});

const secondId = "30000000-0000-4000-8000-000000000011";
const noteId = "60000000-0000-4000-8000-000000000011";
const space = {
  id: spaceId,
  ownerId: "10000000-0000-4000-8000-000000000010",
  name: "Space",
  inboxSlug: "0123456789",
  plan: "pro",
  createdAt,
};

test.each(["Library", "Inbox", "Search"])(
  "%s keeps a valid row in focus after deleting a Document [control:removal-list]",
  async (page) => {
    const user = userEvent.setup();
    const writes: RemovalAction[] = [];
    const other = { ...article, id: secondId, title: "Other reading" };
    const documents = () => (writes.length ? [other] : [article, other]);
    serve((url, init) => {
      if (url.includes("/trpc/documents.list"))
        return trpcOk({ documents: documents() });
      if (url.includes("/trpc/projects.list")) return trpcOk({ projects: [] });
      if (url.includes("/trpc/projects.suggestForItem"))
        return trpcOk({ suggestions: [] });
      if (url.includes("/trpc/library.search"))
        return trpcOk({
          query: "reading",
          requestedMode: "hybrid",
          effectiveMode: "hybrid",
          nextCursor: null,
          hits: documents().map(({ id, title }) => ({
            kind: "document",
            id,
            title,
            snippet: "reading",
            snippetMasked: false,
            matchedIn: ["title"],
            sources: ["fts"],
            score: 1,
            appUrl: "https://app.almetia.com/documents/" + id,
            citation: {
              kind: "document",
              documentId: id,
              title,
              author: null,
              canonicalUrl: null,
              projectIds: [],
            },
          })),
        });
      if (url.includes("/trpc/removal.preview"))
        return trpcOk(removalPreview(url, init));
      if (url.includes("/trpc/removal.confirm")) {
        const input = ApplyRemovalInputSchema.parse(readTrpcInput(url, init));
        writes.push(input.action);
        return removalReceipt(input);
      }
      return trpcOk({});
    });
    testNavigation.searchParams = new URLSearchParams({ q: "reading" });
    const { default: Page } =
      page === "Library"
        ? await import("../app/(portal)/library/page")
        : page === "Search"
          ? await import("../app/(portal)/search/page")
          : await import("../app/(portal)/inbox/page");
    render(<Page />);
    const row = (
      await screen.findByRole("link", { name: article.title })
    ).closest("li");
    if (!row) throw new Error("Missing Document row");
    await user.click(
      within(row).getByRole("button", { name: "Delete document" }),
    );
    const dialog = within(await screen.findByRole("alertdialog"));
    await dialog.findByText(/Keep 2 Highlights/);
    await user.click(dialog.getByRole("button", { name: "Delete document" }));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("link", { name: other.title }),
      ),
    );
    expect(writes).toEqual([keep]);
    expect(screen.queryByRole("link", { name: article.title })).toBeNull();
  },
);

test.each(["Highlight", "Note"])(
  "%s detail keeps other sources when deleting just one subject [control:removal-source]",
  async (kind) => {
    const user = userEvent.setup();
    const note = {
      id: noteId,
      spaceId,
      title: "Saved note",
      slug: "saved-note",
      bodyMarkdown: "My synthesis",
      createdAt,
      updatedAt: createdAt,
    };
    const writes: RemovalAction[] = [];
    serve((url, init) => {
      if (url.includes("/trpc/space.me")) return trpcOk(space);
      if (url.includes("/trpc/documents.list"))
        return trpcOk({ documents: [] });
      if (url.includes("/trpc/notes.get"))
        return trpcOk({ note, backlinks: [], outgoingLinks: [] });
      if (url.includes("/trpc/notes.list")) return trpcOk({ notes: [note] });
      if (url.includes("/trpc/notes.backlinks"))
        return trpcOk({ backlinks: [] });
      if (url.includes("/trpc/highlights.list"))
        return trpcOk({ highlights: [passage] });
      if (url.includes("/trpc/learning.listEnrolments"))
        return trpcOk({ enrolments: [] });
      if (url.includes("/trpc/removal.preview"))
        return trpcOk(
          removalPreview(url, init, {
            title: kind === "Note" ? note.title : passage.text,
            cardCount: 0,
            enrolmentCount: 0,
          }),
        );
      if (url.includes("/trpc/removal.confirm")) {
        const input = ApplyRemovalInputSchema.parse(readTrpcInput(url, init));
        writes.push(input.action);
        return removalReceipt(input);
      }
      throw new Error("Unexpected request " + url);
    });
    testNavigation.params = { id: kind === "Note" ? noteId : highlightId };
    const { default: Page } =
      kind === "Note"
        ? await import("../app/(portal)/notes/[id]/page")
        : await import("../app/(portal)/highlights/[id]/page");
    render(<Page />);
    const name = "Delete " + kind;
    await user.click(await screen.findByRole("button", { name }));
    const dialog = within(await screen.findByRole("alertdialog"));
    await dialog.findByText(/No Recall Cards will change/);
    await user.click(dialog.getByRole("button", { name }));
    await waitFor(() =>
      expect(testNavigation.pushed).toEqual([
        kind === "Note" ? "/notes" : "/highlights",
      ]),
    );
    expect(writes).toEqual([
      kind === "Note"
        ? { kind: "delete_note", noteId }
        : { kind: "delete_highlight", highlightId },
    ]);
  },
);

function practicePlan() {
  const cards = ["Question one", "Question two"].map((front) => ({
    cardId: crypto.randomUUID(),
    subject,
    mode: "qa" as const,
    front,
    back: "Answer",
    dueAt: createdAt,
    stability: 1,
    difficulty: 5,
    elapsedDays: 0,
    scheduledDays: 1,
    reps: 1,
    lapses: 0,
    state: 2,
    lastReviewAt: createdAt,
    documentId: null,
    documentTitle: null,
    documentAuthor: null,
    noteTitle: null,
  }));
  const plan = {
    projectId: null,
    projectPaused: false,
    seed: 20261201,
    totalDueRecall: 2,
    rediscover: [],
    recall: cards,
    reflect: [],
  };
  return { cards, plan };
}

test("approving a request also clears the cached questions for this subject [control:request-offline]", async () => {
  const { AgentRequests } =
    await import("@/components/settings/agent-requests");
  const user = userEvent.setup();
  const { plan } = practicePlan();
  await ensureOfflineSpace(spaceId, space.ownerId);
  await cacheDailyReviewPlan({ spaceId, ownerId: space.ownerId, plan });
  expect(
    (await readCachedDailyReviewPlan({ spaceId }))?.plan.recall,
  ).toHaveLength(2);
  const id = crypto.randomUUID();
  const expiresAt = "2099-01-01T00:00:00.000Z";
  serve((url) => {
    if (url.includes("/trpc/agentRequests.list"))
      return trpcOk({
        requests: [
          {
            id,
            action: { kind: "end_learning", subject },
            status: "pending",
            createdAt,
            expiresAt,
            clientName: "Tutor",
            title: passage.text,
            highlightCount: 1,
            enrolmentCount: 1,
            cardCount: 2,
          },
        ],
      });
    if (url.includes("/trpc/agentRequests.resolve"))
      return trpcOk({ id, expiresAt, status: "approved" });
    throw new Error("Unexpected request " + url);
  });
  render(<AgentRequests />);
  await user.click(
    await screen.findByRole("button", { name: /^Review Remove/ }),
  );
  await user.click(
    await screen.findByRole("button", { name: "Approve request" }),
  );
  await screen.findByText("Approved");
  expect(await readCachedDailyReviewPlan({ spaceId })).toBeNull();
});

test("Review pauses both cards, drops cached questions and resumes the same enrolment [control:removal-pause]", async () => {
  const { default: Review } = await import("../app/(portal)/review/page");
  const user = userEvent.setup();
  const calls: unknown[] = [];
  let paused = false;
  const { cards, plan } = practicePlan();
  await ensureOfflineSpace(spaceId, space.ownerId);
  const projectId = crypto.randomUUID();
  const otherProject = crypto.randomUUID();
  const unrelated = {
    ...plan,
    projectId: otherProject,
    recall: cards.map((card) => ({
      ...card,
      cardId: crypto.randomUUID(),
      subject: { kind: "highlight" as const, highlightId: secondId },
    })),
  };
  await cacheDailyReviewPlan({
    spaceId,
    ownerId: space.ownerId,
    projectId: otherProject,
    plan: unrelated,
  });
  await cacheDailyReviewPlan({
    spaceId,
    ownerId: space.ownerId,
    projectId,
    plan: { ...plan, projectId },
  });
  expect(
    (await readCachedDailyReviewPlan({ spaceId, projectId }))?.plan.recall,
  ).toEqual(cards);
  serve((url, init) => {
    switch (new URL(url).pathname) {
      case "/trpc/space.me":
        return trpcOk(space);
      case "/trpc/projects.list":
        return trpcOk({ projects: [] });
      case "/trpc/today.quote":
        return trpcOk({ quote: null });
      case "/trpc/review.listPendingAgentReviews":
        return trpcOk({ reviews: [] });
      case "/trpc/review.daily":
        return trpcOk(
          paused ? { ...plan, totalDueRecall: 0, recall: [] } : plan,
        );
      case "/trpc/learning.listEnrolments":
        return trpcOk({
          enrolments: [{ ...enrolment, status: paused ? "paused" : "active" }],
        });
      case "/trpc/learning.paused":
        calls.push(readTrpcInput(url, init));
        return trpcOk({
          subjects: paused
            ? [
                {
                  enrolmentId,
                  subject,
                  title: passage.text,
                  source: "On memory · Author",
                  cardCount: 2,
                },
              ]
            : [],
        });
      case "/trpc/learning.setEnrolment":
        calls.push(readTrpcInput(url, init));
        paused = !paused;
        return trpcOk({
          enrolment: { ...enrolment, status: paused ? "paused" : "active" },
        });
      default:
        throw new Error("Unexpected request " + url);
    }
  });
  render(<Review />);
  await screen.findByText("Question one");
  await user.click(await screen.findByRole("button", { name: "Pause" }));
  await waitFor(() => expect(screen.queryByText("Question one")).toBeNull());
  await waitFor(() =>
    expect(document.activeElement?.getAttribute("aria-selected")).toBe("true"),
  );
  expect(await readCachedDailyReviewPlan({ spaceId, projectId })).toBeNull();
  expect(
    (await readCachedDailyReviewPlan({ spaceId, projectId: otherProject }))
      ?.plan,
  ).toEqual(unrelated);
  const trigger = await screen.findByRole("button", {
    name: "Paused subjects",
  });
  await user.click(trigger);
  const dialog = within(
    await screen.findByRole("dialog", { name: "Paused subjects" }),
  );
  await dialog.findByText(passage.text);
  expect(dialog.getByText("On memory · Author").textContent).toBe(
    "On memory · Author",
  );
  expect(
    dialog.getByRole("link", { name: passage.text }).getAttribute("href"),
  ).toBe(`/highlights/${highlightId}`);
  expect(dialog.getByText("2 cards").textContent).toBe("2 cards");
  await user.click(dialog.getByRole("button", { name: "Resume" }));
  await screen.findByText("Question one");
  expect(calls).toEqual([
    { subject, status: "paused", enrolmentId },
    {},
    { subject, status: "active", enrolmentId },
  ]);
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

test("stale Resume requests never opt in again and refresh only on request [control:removal-resume]", async () => {
  const { PausedSubjects } =
    await import("@/components/review/paused-subjects");
  const user = userEvent.setup();
  const effects: unknown[] = [];
  serve((url, init) => {
    if (url.includes("/trpc/learning.paused")) {
      effects.push("read");
      return trpcOk({
        subjects:
          effects.length === 1
            ? [{ enrolmentId, subject, title: passage.text, cardCount: 0 }]
            : [],
      });
    }
    effects.push(readTrpcInput(url, init));
    return new Response("Stale enrolment", { status: 409 });
  });
  render(
    <PausedSubjects
      disabled={false}
      onChanged={() => effects.push("changed")}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Paused subjects" }));
  await user.click(await screen.findByRole("button", { name: "Resume" }));
  const refresh = await screen.findByRole("button", {
    name: "Refresh paused subjects",
  });
  expect(effects).toEqual(["read", { subject, status: "active", enrolmentId }]);
  await user.click(refresh);
  await screen.findByText("No paused subjects.");
  expect(effects).toEqual([
    "read",
    { subject, status: "active", enrolmentId },
    "read",
  ]);
});

test("Extra Practice leaves the current questions after removal without sending a grade [control:removal-extra]", async () => {
  const user = userEvent.setup();
  const { default: Review } = await import("../app/(portal)/review/page");
  const writes: unknown[] = [];
  serve((url, init) => {
    const path = new URL(url).pathname;
    if (init?.method === "POST") writes.push(path);
    switch (path) {
      case "/trpc/space.me":
        return trpcOk(space);
      case "/trpc/projects.list":
        return trpcOk({ projects: [] });
      case "/trpc/today.quote":
        return trpcOk({ quote: null });
      case "/trpc/review.listPendingAgentReviews":
        return trpcOk({ reviews: [] });
      case "/trpc/review.daily":
        return trpcOk({
          projectId: null,
          projectPaused: false,
          seed: 20261201,
          totalDueRecall: 0,
          rediscover: [],
          recall: [],
          reflect: [],
        });
      case "/trpc/review.practice":
        return trpcOk({
          questions: [
            {
              subject,
              cardId: crypto.randomUUID(),
              mode: "qa",
              front: "Extra question",
              back: "Answer",
              title: passage.text,
              author: null,
              documentId: null,
            },
          ],
        });
      case "/trpc/learning.listEnrolments":
        return trpcOk({ enrolments: [enrolment] });
      case "/trpc/removal.preview":
        return trpcOk(removalPreview(url, init, { title: passage.text }));
      case "/trpc/removal.confirm":
        return removalReceipt(
          ApplyRemovalInputSchema.parse(readTrpcInput(url, init)),
        );
      default:
        throw new Error("Unexpected request " + url);
    }
  });
  render(<Review />);
  await user.click(
    await screen.findByRole("button", { name: "Practise five more" }),
  );
  await screen.findByText("Extra question");
  const more = await screen.findByRole("button", {
    name: "More practice actions",
  });
  expect(screen.queryByRole("button", { name: "Delete Highlight" })).toBeNull();
  await user.click(more);
  expect(
    screen.getByRole("menuitem", { name: "Delete Highlight" }),
  ).toBeDefined();
  await user.click(
    await screen.findByRole("menuitem", { name: "Remove from memory" }),
  );
  const dialog = within(await screen.findByRole("alertdialog"));
  await dialog.findByText(/retire 3 cards/);
  await user.click(dialog.getByRole("button", { name: "Remove from memory" }));
  await screen.findByRole("button", { name: "Practise five more" });
  expect(screen.queryByText("Extra question")).toBeNull();
  expect(writes).toEqual(["/trpc/removal.preview", "/trpc/removal.confirm"]);
});
