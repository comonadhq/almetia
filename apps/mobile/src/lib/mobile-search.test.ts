import { beforeEach, expect, test } from "bun:test";
import {
  buildDocumentCitation,
  buildHighlightCitation,
  buildNoteCitation,
  encodeLibrarySearchCursor,
  type LibrarySearchHit,
} from "@almetia/schemas";
import {
  createLocalSpaceStore,
  openAutoSqlite,
  type SyncFetch,
} from "@almetia/sqlite-sync";
import {
  createMobileSearchController,
  type MobileSearchPage,
  type MobileSearchRequest,
} from "./mobile-search";
import {
  resetMobileSpaceVerificationState,
  resolveReading,
} from "./mobile-space-view";

const spaceId = "10000000-0000-4000-8000-000000000001";
const session = { user: { id: "reader" }, access_token: "token" };
const request = { session, query: "Atlas", offline: false };
const revision = {
  spaceId,
  updatedAt: "2026-12-14T12:00:00Z",
  syncSeq: 1,
  deletedAt: null,
};
const book = {
  ...revision,
  id: "20000000-0000-4000-8000-000000000001",
  title: "Atlas",
  author: null,
  canonicalUrl: null,
  kind: "book",
  readingStatus: "archived",
  brainStatus: "reference",
  fetchStatus: "ready",
  readingProgress: 1,
};
const delta = {
  cursorSeq: 1,
  hasMore: false,
  documents: [book],
  notes: [],
  snapshots: [],
  highlights: [],
  recallCards: [],
};

beforeEach(resetMobileSpaceVerificationState);

async function fixture(fetchFn: SyncFetch) {
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.setActiveSpaceOwner(spaceId, session.user.id);
  store.applyDelta(delta);
  const controller = createMobileSearchController({
    getStore: () => store,
    apiBaseUrl: "https://api.example",
    fetchFn,
  });
  return { store, controller };
}

test("HTTP and invalid replies never expose cached matches [criterion:SEARCH-2] [control:reading-s1-denied]", async () => {
  const replies = [
    [401, "unauthorized"],
    [402, "payment_required"],
    [403, "forbidden"],
    [500, "http_error"],
    [200, "malformed_response"],
  ] as const;
  for (const [status, error] of replies) {
    const { store, controller } = await fixture(
      async () => new Response("{}", { status }),
    );
    expect(await controller.search(request)).toEqual({ ok: false, error });
    const cached = await controller.search({ ...request, offline: true });
    expect(cached.ok && cached.value.hits.map((hit) => hit.id)).toEqual([
      book.id,
    ]);
    store.close();
  }
});

const other = {
  ...book,
  id: "20000000-0000-4000-8000-000000000002",
  title: "Atlas maps",
};
const last = {
  ...book,
  id: "20000000-0000-4000-8000-000000000003",
  title: "Atlas routes",
};
const projectId = "40000000-0000-4000-8000-000000000001";
const cursor = encodeLibrarySearchCursor({
  version: 1,
  fingerprint: "library",
  effectiveMode: "hybrid",
  kind: "document",
  id: book.id,
  score: 1,
});
function documentHit(id: string): LibrarySearchHit {
  return {
    kind: "document",
    id,
    title: "Atlas",
    snippet: "A <mark>map</mark>",
    snippetMasked: false,
    sources: ["fts"],
    score: 1,
    matchedIn: ["title"],
    appUrl: "https://other.example",
    citation: buildDocumentCitation(
      { documentId: id, projectIds: [] },
      new Set(),
    ),
  };
}
function response(
  hits: LibrarySearchHit[],
  nextCursor: string | null = null,
  query = request.query,
) {
  return Response.json({
    hits,
    nextCursor,
    query,
    requestedMode: "hybrid",
    effectiveMode: "hybrid",
  });
}
type Controller = ReturnType<typeof createMobileSearchController>;
async function page(
  controller: Controller,
  input: MobileSearchRequest = request,
  previous?: MobileSearchPage,
) {
  const result = await controller.search(input, previous?.next ?? undefined);
  if (result.ok === false) throw new Error(result.error);
  return result.value;
}

test("drop late pages on every identity change [criterion:SEARCH-1] [prop:reading-s1-state] [control:reading-s1-stale]", async () => {
  for (const change of [
    { query: "Maps" },
    { types: ["note"] },
    { session: { ...session, access_token: "new" } },
    { session: null },
    {},
  ] satisfies Partial<MobileSearchRequest>[]) {
    const late = Promise.withResolvers<Response>();
    const signals: (AbortSignal | null | undefined)[] = [];
    const { store, controller } = await fixture(async (url, init) => {
      signals.push(init?.signal);
      if (signals.length === 1) return response([documentHit(book.id)], cursor);
      if (signals.length === 2) return late.promise;
      return response([], null, new URL(url).searchParams.get("query") ?? "");
    });
    const input = { ...request, limit: 1 };
    const first = await page(controller, input);
    const pending = controller.search(input, first.next ?? undefined);
    const replacement = await controller.search({ ...request, ...change });
    expect(replacement.ok).toBe(change.session !== null);
    expect(signals[1]?.aborted).toBe(true);
    late.resolve(response([documentHit(other.id)]));
    expect(await pending).toEqual({ ok: false, error: "stale" });
    expect(await controller.search(input, first.next ?? undefined)).toEqual({
      ok: false,
      error: "stale",
    });
    expect(signals.length).toBe(change.session === null ? 2 : 3);
    store.close();
  }
});

test("Space switch blocks late network fallback [criterion:SEARCH-1] [control:reading-s1-space]", async () => {
  const late = Promise.withResolvers<Response>();
  const { store, controller } = await fixture(() => late.promise);
  const pending = controller.search(request);
  store.wipe();
  store.setActiveSpaceOwner("new-space", session.user.id);
  late.reject(new TypeError("offline"));
  expect(await pending).toEqual({ ok: false, error: "stale" });
  store.close();
});

test("abort and broken JSON stop search, only transport errors use FTS5 [criterion:SEARCH-2] [control:reading-s1-transport]", async () => {
  const { store, controller } = await fixture(async () => {
    throw new DOMException("Abort", "AbortError");
  });
  expect(await controller.search(request)).toEqual({
    ok: false,
    error: "aborted",
  });
  store.close();
  const broken = await fixture(async () => new Response("{"));
  expect(await broken.controller.search(request)).toEqual({
    ok: false,
    error: "malformed_response",
  });
  broken.store.close();
  const offline = await fixture(async () => {
    throw new TypeError("network");
  });
  expect((await page(offline.controller)).source).toBe("fts5");
  offline.store.close();
});

test("send validated filters, reset cursor and offset across sources [criterion:SEARCH-7] [prop:reading-s1-state] [control:reading-s1-reset]", async () => {
  const urls: URL[] = [];
  const methods: string[] = [];
  const { store, controller } = await fixture(async (url, init) => {
    urls.push(new URL(url));
    methods.push(
      `${init?.method} ${new Headers(init?.headers).get("authorization")}`,
    );
    if (urls.length === 2) throw new TypeError("offline");
    return response([documentHit(last.id)], cursor);
  });
  store.applyDelta({ ...delta, documents: [other] });
  const filtered: MobileSearchRequest = {
    ...request,
    types: ["document", "note"],
    brainStatuses: ["reference"],
    projectIds: [projectId],
    includeDiscarded: true,
    limit: 1,
  };
  await page(controller, filtered);
  const params = urls[0]?.searchParams;
  expect(methods).toEqual(["GET Bearer token"]);
  expect(urls[0]?.pathname).toBe("/v1/library/search");
  expect(params?.get("types")).toBe("document,note");
  expect(params?.get("readingStatuses")?.split(",").sort()).toEqual([
    "archived",
    "discarded",
    "inbox",
    "later",
  ]);
  expect(params?.get("brainStatuses")).toBe("reference");
  expect(params?.get("projectIds")).toBe(projectId);
  expect(params?.get("limit")).toBe("1");
  const input = { ...request, limit: 1 };
  const online = await page(controller, input);
  expect(online.source).toBe("fts5");
  const local = await page(controller, input, online);
  expect(local.hits.map((hit) => hit.id)).toEqual([book.id, other.id]);
  const fresh = await page(controller, input);
  expect(fresh.hits.map((hit) => hit.id)).toEqual([last.id]);
  const disconnected = await page(
    controller,
    { ...input, offline: true },
    fresh,
  );
  expect(disconnected.hits.map((hit) => hit.id)).toEqual([book.id]);
  expect(disconnected.pageChainId).not.toBe(fresh.pageChainId);
  const restored = await page(controller, input, disconnected);
  expect(restored.hits.map((hit) => hit.id)).toEqual([last.id]);
  expect(
    urls.map((url) => [
      url.searchParams.get("offset"),
      url.searchParams.get("cursor"),
    ]),
  ).toEqual(Array.from({ length: 4 }, () => [null, null]));
  store.close();
});

const snapshot = {
  ...revision,
  id: "50000000-0000-4000-8000-000000000001",
  documentId: book.id,
  markdownContent: "old",
  capturedAt: revision.updatedAt,
  extractedWith: "test",
  contentHash: "hash",
};
test("literal FTS terms use the latest snapshot and retain metadata after eviction [criterion:SEARCH-3] [criterion:SEARCH-4] [control:reading-s1-cache]", async () => {
  const { store, controller } = await fixture(async () => response([]));
  store.applyDelta({
    ...delta,
    documents: [{ ...other, title: "100 axb" }],
    snapshots: [
      snapshot,
      {
        ...snapshot,
        id: "50000000-0000-4000-8000-000000000002",
        markdownContent: "100% a_b",
      },
    ],
  });
  async function ids(query: string) {
    return (
      await page(controller, { ...request, query, offline: true })
    ).hits.map((hit) => hit.id);
  }
  for (const query of ["100%", '"a_b*^:()-'])
    expect(await ids(query)).toEqual([book.id]);
  for (const query of ["old", "%_", "???"])
    expect(await ids(query)).toEqual([]);
  store.evictSnapshotsToCap({ maxBytes: 1 });
  expect(await ids("a_b")).toEqual([]);
  expect(await ids("Atlas")).toEqual([book.id]);
  store.close();
});

test("remove pending deletes before slicing either source and refill from the cursor [criterion:SEARCH-5] [control:reading-s1-pages]", async () => {
  for (const offline of [true, false]) {
    const cursors: (string | null)[] = [];
    const { store, controller } = await fixture(async (url) => {
      const after = new URL(url).searchParams.get("cursor");
      cursors.push(after);
      if (after === null) return response([documentHit(book.id)], cursor);
      if (after === cursor)
        return response(
          [documentHit(other.id)],
          encodeLibrarySearchCursor({
            version: 1,
            fingerprint: "library",
            kind: "document",
            id: other.id,
            effectiveMode: "hybrid",
            score: 1,
          }),
        );
      return response([documentHit(other.id), documentHit(last.id)]);
    });
    store.applyDelta({ ...delta, documents: [other, last] });
    store.enqueueSyncOp(
      { kind: "document.delete", documentId: book.id, clientOpId: "delete" },
      { spaceId },
    );
    store.enqueueSyncOp(
      {
        kind: "project.create",
        name: "Atlas notes",
        descriptionMarkdown: "",
        clientOpId: "draft",
      },
      { spaceId },
    );
    const input = { ...request, offline, limit: 1 };
    const first = await page(controller, input);
    expect(first.hits.map((hit) => hit.id)).toEqual([other.id]);
    expect(first.projects.map((project) => project.id)).toEqual(["draft"]);
    expect(first.projects[0]?.route).toEqual({
      pathname: "/projects/[id]",
      params: { id: "draft" },
    });
    expect(cursors).toEqual(offline ? [] : [null, cursor]);
    const second = await page(controller, input, first);
    expect(second.hits.map((hit) => hit.id)).toEqual([other.id, last.id]);
    expect(second.next).toBeNull();
    store.close();
  }
});

test("apply triage, project membership, edits and drafts before both result sets [criterion:SEARCH-5] [control:reading-s1-overlay]", async () => {
  const noteId = "60000000-0000-4000-8000-000000000001";
  const { store, controller } = await fixture(async () =>
    response([
      documentHit(book.id),
      {
        ...documentHit(noteId),
        kind: "note",
        citation: buildNoteCitation({ noteId, projectIds: [] }, new Set()),
      },
    ]),
  );
  store.applyDelta({
    ...delta,
    documents: [other],
    notes: [
      {
        ...revision,
        id: noteId,
        title: "Atlas",
        slug: "atlas",
        bodyMarkdown: "Atlas",
      },
    ],
    projects: [
      {
        ...revision,
        id: projectId,
        name: "Atlas",
        descriptionMarkdown: "",
        status: "active",
        learningPaused: false,
      },
    ],
  });
  store.enqueueSyncOp(
    {
      kind: "document.triage",
      documentId: book.id,
      readingStatus: "discarded",
      clientOpId: "hide",
    },
    { spaceId },
  );
  store.enqueueSyncOp(
    {
      kind: "document.triage",
      documentId: other.id,
      brainStatus: "evergreen",
      clientOpId: "promote",
    },
    { spaceId },
  );
  store.enqueueSyncOp(
    {
      kind: "project.items.add",
      projectId,
      items: [{ kind: "document", documentId: other.id }],
      clientOpId: "add",
    },
    { spaceId },
  );
  store.enqueueSyncOp(
    {
      kind: "note.upsert",
      noteId,
      title: "Changed",
      slug: "changed",
      bodyMarkdown: "map",
      clientOpId: "edit",
    },
    { spaceId },
  );
  store.enqueueSyncOp(
    {
      kind: "highlight.create",
      documentId: other.id,
      text: "Atlas",
      clientOpId: "local",
    },
    { spaceId },
  );
  for (const offline of [true, false]) {
    const input: MobileSearchRequest = {
      ...request,
      offline,
      projectIds: [projectId],
      brainStatuses: ["evergreen"],
    };
    expect(
      (await page(controller, input)).hits.map((hit) => hit.id).sort(),
    ).toEqual([other.id, "local"]);
    expect(
      (await page(controller, { ...request, offline })).hits
        .map((hit) => hit.id)
        .sort(),
    ).toEqual([other.id, "local"]);
  }
  store.close();
});

const anchor = {
  snapshotId: snapshot.id,
  startOffset: 3,
  endOffset: 10,
  exact: "Atlas🌎",
  prefix: "",
  suffix: "",
};
const highlightId = "30000000-0000-4000-8000-000000000001";
function passage(
  parent: string | null,
  location: typeof anchor | null,
): LibrarySearchHit {
  return {
    ...documentHit(highlightId),
    kind: "highlight",
    citation: buildHighlightCitation(
      { highlightId, documentId: parent, anchor: location, projectIds: [] },
      new Set(),
    ),
  };
}
test("online and cached UTF-16 anchors produce the same safe route [criterion:SEARCH-6] [prop:reading-s1-route] [control:reading-s1-route]", async () => {
  const { store, controller } = await fixture(async () =>
    response([passage(book.id, anchor)]),
  );
  store.applyDelta({
    ...delta,
    snapshots: [{ ...snapshot, markdownContent: "🌏 Atlas🌎" }],
    highlights: [
      {
        ...revision,
        id: highlightId,
        documentId: book.id,
        text: anchor.exact,
        note: null,
        color: null,
        locationStart: null,
        contentHash: "hash",
        anchor,
      },
    ],
  });
  for (const offline of [true, false]) {
    const result = await page(controller, {
      ...request,
      offline,
      types: ["highlight"],
    });
    expect(result.hits[0]?.route).toEqual({
      pathname: "/document/[id]",
      params: {
        id: book.id,
        highlightId,
        snapshotId: snapshot.id,
        startOffset: "3",
        endOffset: "10",
      },
    });
  }
  store.close();
});
test("masked, private and unanchored hits never expose parent links or raw markup [criterion:SEARCH-6] [control:reading-s1-masked]", async () => {
  for (const hit of [
    passage(null, anchor),
    passage(book.id, null),
    passage(null, null),
    { ...passage(book.id, anchor), snippetMasked: true, snippet: "secret" },
  ]) {
    const { store, controller } = await fixture(async () =>
      response([
        hit,
        {
          ...documentHit(book.id),
          snippet: "&lt;img&gt; <mark>map &amp; key</mark>",
        },
      ]),
    );
    const result = await page(controller);
    expect(result.hits[0]?.route).toEqual({
      pathname: "/highlights",
      params: { highlightId },
    });
    if (hit.snippetMasked)
      expect(result.hits[0]?.segments).toEqual([
        { start: 0, text: "Preview unavailable.", marked: false },
      ]);
    expect(result.hits[1]?.segments).toEqual([
      { start: 0, text: "<img> ", marked: false },
      { start: 18, text: "map & key", marked: true },
    ]);
    expect(result.hits[1]?.route).toEqual({
      pathname: "/document/[id]",
      params: { id: book.id },
    });
    store.close();
  }
});

test("resolveReading preserves the first search error and refuses signed-out requests [criterion:SEARCH-2] [control:reading-s1-intent]", async () => {
  const calls: string[] = [];
  const { store, controller } = await fixture(async (url) => {
    calls.push(new URL(url).pathname);
    return new Response("{");
  });
  const intent = { kind: "search", controller, request } as const;
  expect(
    await resolveReading({ ...intent, request: { ...request, session: null } }),
  ).toEqual({
    ok: false,
    error: { kind: "Unauthorized", reason: "unauthorized" },
  });
  expect(
    await resolveReading({ ...intent, request: { ...request, limit: 0 } }),
  ).toEqual({
    ok: false,
    error: { kind: "InvalidInput", reason: "invalid_input" },
  });
  expect(await resolveReading(intent)).toEqual({
    ok: false,
    error: { kind: "Unavailable", reason: "malformed_response" },
  });
  expect(calls).toEqual(["/v1/library/search"]);
  const result = await resolveReading({
    ...intent,
    request: { ...request, offline: true },
  });
  expect(result.ok && result.value.page.hits.map((hit) => hit.id)).toEqual([
    book.id,
  ]);
  store.close();
});

test("reject mismatched citations and repeated cursors [criterion:SEARCH-6] [criterion:SEARCH-1] [control:reading-s1-citation]", async () => {
  const mismatch = await fixture(async () =>
    response([{ ...documentHit(book.id), id: other.id }]),
  );
  expect(await mismatch.controller.search(request)).toEqual({
    ok: false,
    error: "malformed_response",
  });
  mismatch.store.close();
  const repeated = await fixture(async () =>
    response([documentHit(book.id)], cursor),
  );
  expect(await repeated.controller.search(request)).toEqual({
    ok: false,
    error: "malformed_response",
  });
  repeated.store.close();
});

test("transport failure during load more starts a new cache page [criterion:SEARCH-7] [control:reading-s1-mid-page]", async () => {
  const { store, controller } = await fixture(async (url) => {
    if (new URL(url).searchParams.get("cursor") === cursor)
      throw new TypeError("Disconnected");
    return response([documentHit(last.id)], cursor);
  });
  const input = { ...request, limit: 1 };
  const first = await page(controller, input);
  if (first.next === null) throw new Error("Expected next page");
  const second = await resolveReading({
    kind: "searchMore",
    controller,
    request: input,
    next: first.next,
  });
  expect(second.ok && second.value.page.source).toBe("fts5");
  expect(second.ok && second.value.page.hits.map((hit) => hit.id)).toEqual([
    book.id,
  ]);
  expect(second.ok && second.value.page.pageChainId).not.toBe(
    first.pageChainId,
  );
  store.close();
});

test("queued changes cannot expose masked text or replace a private parent [criterion:SEARCH-6] [control:reading-s1-private]", async () => {
  const { store, controller } = await fixture(async () =>
    response([
      { ...documentHit(book.id), snippetMasked: true, snippet: "protected" },
    ]),
  );
  store.enqueueSyncOp(
    {
      kind: "document.triage",
      clientOpId: "promote",
      documentId: book.id,
      brainStatus: "evergreen",
    },
    { spaceId },
  );
  expect((await page(controller)).hits[0]?.segments).toEqual([
    { start: 0, text: "Preview unavailable.", marked: false },
  ]);
  store.close();
});

test("legacy non-SyncPushOp outbox rows do not break online or offline search [criterion:SEARCH-5] [control:reading-s1-legacy-outbox]", async () => {
  const { store, controller } = await fixture(async () =>
    response([documentHit(book.id)]),
  );
  store.enqueueOutbox(
    "legacy-save-url-op",
    "save_url",
    { url: "https://example.com/legacy" },
    { spaceId },
  );
  const online = await page(controller);
  expect(online.hits.map((hit) => hit.id)).toEqual([book.id]);
  expect(online.hasPendingWrites).toBe(true);
  const offline = await page(controller, { ...request, offline: true });
  expect(offline.hits.map((hit) => hit.id)).toContain(book.id);
  expect(offline.hasPendingWrites).toBe(true);
  store.close();
});

test("[criterion:SEARCH-5] matches pending Note and Highlight edits with FTS5 token, cross-field, and diacritic semantics", async () => {
  const noteId = "60000000-0000-4000-8000-000000000091";
  const crossNoteId = "60000000-0000-4000-8000-000000000092";
  const diacriticNoteId = "60000000-0000-4000-8000-000000000093";
  const { store, controller } = await fixture(async (url) =>
    Response.json({
      query: new URL(url).searchParams.get("query") ?? "",
      requestedMode: "hybrid",
      effectiveMode: "hybrid",
      hits: [],
      nextCursor: null,
    }),
  );
  store.applyDelta({
    ...delta,
    notes: [
      {
        ...revision,
        id: noteId,
        title: "Gap Note",
        slug: "gap-note",
        bodyMarkdown: "alpha intervening beta",
      },
      {
        ...revision,
        id: crossNoteId,
        title: "Alpha Heading",
        slug: "alpha-heading",
        bodyMarkdown: "contains beta in body",
      },
      {
        ...revision,
        id: diacriticNoteId,
        title: "Café Notes",
        slug: "cafe-notes",
        bodyMarkdown: "espresso",
      },
    ],
  });
  store.enqueueSyncOp(
    {
      kind: "note.upsert",
      noteId,
      title: "Gap Note",
      slug: "gap-note",
      bodyMarkdown: "alpha intervening beta",
      clientOpId: "edit-gap-note",
    },
    { spaceId },
  );
  store.enqueueSyncOp(
    {
      kind: "note.upsert",
      noteId: crossNoteId,
      title: "Alpha Heading",
      slug: "alpha-heading",
      bodyMarkdown: "contains beta in body",
      clientOpId: "edit-cross-note",
    },
    { spaceId },
  );
  store.enqueueSyncOp(
    {
      kind: "note.upsert",
      noteId: diacriticNoteId,
      title: "Café Notes",
      slug: "cafe-notes",
      bodyMarkdown: "espresso",
      clientOpId: "edit-cafe-note",
    },
    { spaceId },
  );
  store.enqueueSyncOp(
    {
      kind: "highlight.create",
      documentId: book.id,
      text: "Alpha passage",
      note: "beta annotation",
      clientOpId: "hl-cross",
    },
    { spaceId },
  );

  for (const offline of [true, false]) {
    const multiword = await page(controller, {
      ...request,
      offline,
      query: "alpha beta",
    });
    expect(multiword.hits.map((hit) => hit.id).sort()).toEqual(
      [noteId, crossNoteId, "hl-cross"].sort(),
    );

    const diacritic = await page(controller, {
      ...request,
      offline,
      query: "cafe",
    });
    expect(diacritic.hits.map((hit) => hit.id)).toEqual([diacriticNoteId]);
  }
  store.close();
});

test("[criterion:SEARCH-5] includes Snapshot-only and remote-only body matches after pending Archived-to-Later triage without leaking untouched Documents", async () => {
  const archivedCachedId = "20000000-0000-4000-8000-000000000091";
  const archivedEvictedId = "20000000-0000-4000-8000-000000000092";
  const remoteUntouchedDiscardedId = "20000000-0000-4000-8000-000000000093";
  const { store, controller } = await fixture(async (url) => {
    const params = new URL(url).searchParams;
    const statuses = (params.get("readingStatuses") ?? "").split(",");
    const hits: LibrarySearchHit[] = [];
    if (statuses.includes("archived")) {
      hits.push({
        ...documentHit(archivedEvictedId),
        title: "Remote Evicted Title",
        snippet: "Matched <mark>nebula</mark> on server",
      });
    }
    if (statuses.includes("discarded")) {
      hits.push({
        ...documentHit(remoteUntouchedDiscardedId),
        title: "Untouched Discarded Remote",
        snippet: "Matched <mark>nebula</mark> discarded",
      });
    }
    return Response.json({
      query: params.get("query") ?? "",
      requestedMode: "hybrid",
      effectiveMode: "hybrid",
      hits,
      nextCursor: null,
    });
  });

  store.applyDelta({
    ...delta,
    documents: [
      {
        ...book,
        id: archivedCachedId,
        title: "Neutral Metadata Only",
        author: "No Match Author",
        canonicalUrl: "https://example.com/neutral-1",
        readingStatus: "archived",
      },
      {
        ...book,
        id: archivedEvictedId,
        title: "Remote Evicted Title",
        author: "No Match Author",
        canonicalUrl: "https://example.com/neutral-2",
        readingStatus: "archived",
      },
    ],
    snapshots: [
      {
        ...snapshot,
        id: "50000000-0000-4000-8000-000000000091",
        documentId: archivedCachedId,
        markdownContent: "Only the cached Snapshot body mentions nebula.",
      },
    ],
  });

  store.enqueueSyncOp(
    {
      kind: "document.triage",
      documentId: archivedCachedId,
      readingStatus: "later",
      clientOpId: "triage-cached-to-later",
    },
    { spaceId },
  );
  store.enqueueSyncOp(
    {
      kind: "document.triage",
      documentId: archivedEvictedId,
      readingStatus: "later",
      clientOpId: "triage-evicted-to-later",
    },
    { spaceId },
  );

  const offlineLater = await page(controller, {
    ...request,
    offline: true,
    query: "nebula",
    readingStatuses: ["later"],
  });
  expect(offlineLater.hits.map((hit) => hit.id)).toEqual([archivedCachedId]);

  const onlineLater = await page(controller, {
    ...request,
    offline: false,
    query: "nebula",
    readingStatuses: ["later"],
  });
  expect(onlineLater.hits.map((hit) => hit.id).sort()).toEqual(
    [archivedCachedId, archivedEvictedId].sort(),
  );
  store.close();
});

test("[criterion:SEARCH-5] paginates broadened pending-filter searches past rank 50 and rejects repeated broadened cursors", async () => {
  const rank51DocId = "20000000-0000-4000-8000-000000000095";
  const page2Cursor = encodeLibrarySearchCursor({
    version: 1,
    fingerprint: "broadened-p2",
    effectiveMode: "hybrid",
    kind: "document",
    id: "20000000-0000-4000-8000-000000000050",
    score: 0.5,
  });
  let repeatLoop = false;
  const { store, controller } = await fixture(async (url) => {
    const params = new URL(url).searchParams;
    const statuses = (params.get("readingStatuses") ?? "").split(",");
    const reqCursor = params.get("cursor");
    if (!statuses.includes("archived")) {
      return response([], null, "quasar");
    }
    if (repeatLoop) {
      return response([], page2Cursor, "quasar");
    }
    if (reqCursor === null) {
      const fillers = Array.from({ length: 50 }, (_, index) => ({
        ...documentHit(
          `20000000-0000-4000-8000-${String(100000000000 + index)}`,
        ),
        title: `Untouched Archived ${String(index + 1)}`,
        snippet: "Matched <mark>quasar</mark>",
      }));
      return response(fillers, page2Cursor, "quasar");
    }
    if (reqCursor === page2Cursor) {
      return response(
        [
          {
            ...documentHit(rank51DocId),
            title: "Evicted Rank 51",
            snippet: "Matched <mark>quasar</mark> on page 2",
          },
        ],
        null,
        "quasar",
      );
    }
    return response([], null, "quasar");
  });

  store.applyDelta({
    ...delta,
    documents: [
      {
        ...book,
        id: rank51DocId,
        title: "Neutral Title",
        author: null,
        canonicalUrl: null,
        readingStatus: "archived",
      },
    ],
  });
  store.enqueueSyncOp(
    {
      kind: "document.triage",
      documentId: rank51DocId,
      readingStatus: "later",
      clientOpId: "triage-rank51-to-later",
    },
    { spaceId },
  );

  const onlineLater = await page(controller, {
    ...request,
    offline: false,
    query: "quasar",
    readingStatuses: ["later"],
  });
  expect(onlineLater.hits.map((hit) => hit.id)).toEqual([rank51DocId]);

  repeatLoop = true;
  const looped = await controller.search({
    ...request,
    offline: false,
    query: "quasar",
    readingStatuses: ["later"],
  });
  expect(looped).toEqual({ ok: false, error: "malformed_response" });
  store.close();
});

test("[criterion:SEARCH-5] combined status and Project filters exclude hits that satisfy only one pending axis while keeping dual-pending hits", async () => {
  const archivedAddedToProjectId = "20000000-0000-4000-8000-000000000096";
  const movedToLaterOutsideProjectId = "20000000-0000-4000-8000-000000000097";
  const movedToLaterAndAddedId = "20000000-0000-4000-8000-000000000098";
  const serverHitsById = new Map<
    string,
    {
      readonly readingStatus: "archived" | "later";
      readonly projectIds: readonly string[];
      readonly hit: LibrarySearchHit;
    }
  >([
    [
      archivedAddedToProjectId,
      {
        readingStatus: "archived",
        projectIds: [],
        hit: {
          ...documentHit(archivedAddedToProjectId),
          title: "Archived Added To P",
          snippet: "Body mentions <mark>pulsar</mark>",
        },
      },
    ],
    [
      movedToLaterOutsideProjectId,
      {
        readingStatus: "archived",
        projectIds: [],
        hit: {
          ...documentHit(movedToLaterOutsideProjectId),
          title: "Later Outside P",
          snippet: "Body mentions <mark>pulsar</mark>",
        },
      },
    ],
    [
      movedToLaterAndAddedId,
      {
        readingStatus: "archived",
        projectIds: [],
        hit: {
          ...documentHit(movedToLaterAndAddedId),
          title: "Later And In P",
          snippet: "Body mentions <mark>pulsar</mark>",
        },
      },
    ],
  ]);

  const { store, controller } = await fixture(async (url) => {
    const params = new URL(url).searchParams;
    const statuses = new Set((params.get("readingStatuses") ?? "").split(","));
    const requestedProjects = params.get("projectIds")
      ? new Set((params.get("projectIds") ?? "").split(","))
      : null;
    const hits: LibrarySearchHit[] = [];
    for (const entry of serverHitsById.values()) {
      if (!statuses.has(entry.readingStatus)) continue;
      if (
        requestedProjects !== null &&
        !entry.projectIds.some((id) => requestedProjects.has(id))
      ) {
        continue;
      }
      hits.push(entry.hit);
    }
    return response(hits, null, "pulsar");
  });

  store.applyDelta({
    ...delta,
    projects: [
      {
        ...revision,
        id: projectId,
        name: "Physics",
        descriptionMarkdown: "",
        status: "active",
      },
    ],
    documents: [
      {
        ...book,
        id: archivedAddedToProjectId,
        title: "Neutral A",
        readingStatus: "archived",
      },
      {
        ...book,
        id: movedToLaterOutsideProjectId,
        title: "Neutral B",
        readingStatus: "archived",
      },
      {
        ...book,
        id: movedToLaterAndAddedId,
        title: "Neutral C",
        readingStatus: "archived",
      },
    ],
  });

  store.enqueueSyncOp(
    {
      kind: "project.items.add",
      projectId,
      items: [{ kind: "document", documentId: archivedAddedToProjectId }],
      clientOpId: "add-a-to-p",
    },
    { spaceId },
  );
  store.enqueueSyncOp(
    {
      kind: "document.triage",
      documentId: movedToLaterOutsideProjectId,
      readingStatus: "later",
      clientOpId: "triage-b-to-later",
    },
    { spaceId },
  );

  const onlySingleAxis = await page(controller, {
    ...request,
    offline: false,
    query: "pulsar",
    readingStatuses: ["later"],
    projectIds: [projectId],
  });
  expect(onlySingleAxis.hits.map((hit) => hit.id)).toEqual([]);

  store.enqueueSyncOp(
    {
      kind: "project.items.add",
      projectId,
      items: [{ kind: "document", documentId: movedToLaterAndAddedId }],
      clientOpId: "add-c-to-p",
    },
    { spaceId },
  );
  store.enqueueSyncOp(
    {
      kind: "document.triage",
      documentId: movedToLaterAndAddedId,
      readingStatus: "later",
      clientOpId: "triage-c-to-later",
    },
    { spaceId },
  );

  const withDualAxis = await page(controller, {
    ...request,
    offline: false,
    query: "pulsar",
    readingStatuses: ["later"],
    projectIds: [projectId],
  });
  expect(withDualAxis.hits.map((hit) => hit.id)).toEqual([
    movedToLaterAndAddedId,
  ]);
  store.close();
});

test("[criterion:SEARCH-5] matches pending Note edits with the exact FTS5 unicode61 diacritic rules for Vietnamese and Greek", async () => {
  const vnNoteId = "30000000-0000-4000-8000-000000000098";
  const grNoteId = "30000000-0000-4000-8000-000000000099";
  const { store, controller } = await fixture(async (url) =>
    response([], null, new URL(url).searchParams.get("query") ?? ""),
  );

  store.applyDelta({
    ...delta,
    notes: [
      {
        ...revision,
        id: vnNoteId,
        title: "Tiếng Việt",
        slug: "tieng-viet",
        bodyMarkdown: "Tiếng",
      },
      {
        ...revision,
        id: grNoteId,
        title: "Ελληνικά",
        slug: "ellinika",
        bodyMarkdown: "άλλος",
      },
    ],
  });

  const beforeVn = await page(controller, {
    ...request,
    offline: true,
    query: "tieng",
  });
  const beforeGr = await page(controller, {
    ...request,
    offline: true,
    query: "αλλος",
  });
  expect(beforeVn.hits).toEqual([]);
  expect(beforeGr.hits).toEqual([]);

  store.enqueueSyncOp(
    {
      kind: "note.upsert",
      noteId: vnNoteId,
      title: "Tiếng Việt",
      slug: "tieng-viet",
      bodyMarkdown: "Tiếng",
      clientOpId: "noop-vn-edit",
    },
    { spaceId },
  );
  store.enqueueSyncOp(
    {
      kind: "note.upsert",
      noteId: grNoteId,
      title: "Ελληνικά",
      slug: "ellinika",
      bodyMarkdown: "άλλος",
      clientOpId: "noop-gr-edit",
    },
    { spaceId },
  );

  for (const offline of [true, false]) {
    const afterVn = await page(controller, {
      ...request,
      offline,
      query: "tieng",
    });
    const afterGr = await page(controller, {
      ...request,
      offline,
      query: "αλλος",
    });
    expect(afterVn.hits).toEqual([]);
    expect(afterGr.hits).toEqual([]);

    const exactVn = await page(controller, {
      ...request,
      offline,
      query: "tiếng",
    });
    const exactGr = await page(controller, {
      ...request,
      offline,
      query: "άλλος",
    });
    expect(exactVn.hits.map((hit) => hit.id)).toEqual([vnNoteId]);
    expect(exactGr.hits.map((hit) => hit.id)).toEqual([grNoteId]);
  }
  store.close();
});

test("[criterion:SEARCH-5] refreshes pending overlay after broadened requests so a Document deleted mid-request is excluded", async () => {
  const deletedMidBroadenId = "20000000-0000-4000-8000-00000000009a";
  let enqueueDelete: (() => void) | null = null;
  const { store, controller } = await fixture(async (url) => {
    const params = new URL(url).searchParams;
    const statuses = (params.get("readingStatuses") ?? "").split(",");
    if (!statuses.includes("archived")) {
      return response([], null, "zenith");
    }
    enqueueDelete?.();
    return response(
      [
        {
          ...documentHit(deletedMidBroadenId),
          title: "Zenith Deleted Mid-Broaden",
          snippet: "Body mentions <mark>zenith</mark>",
        },
      ],
      null,
      "zenith",
    );
  });

  store.applyDelta({
    ...delta,
    documents: [
      {
        ...book,
        id: deletedMidBroadenId,
        title: "Neutral Title",
        readingStatus: "archived",
      },
    ],
  });
  store.enqueueSyncOp(
    {
      kind: "document.triage",
      documentId: deletedMidBroadenId,
      readingStatus: "later",
      clientOpId: "triage-mid-broaden",
    },
    { spaceId },
  );
  enqueueDelete = () => {
    store.enqueueSyncOp(
      {
        kind: "document.delete",
        documentId: deletedMidBroadenId,
        clientOpId: "delete-mid-broaden",
      },
      { spaceId },
    );
  };

  const result = await page(controller, {
    ...request,
    offline: false,
    query: "zenith",
    readingStatuses: ["later"],
  });
  expect(result.hits).toEqual([]);
  store.close();
});

test("[criterion:SEARCH-2] [criterion:SEARCH-5] falls back to FTS5 when a broadened pending-filter page hits a transport error", async () => {
  const docId = "20000000-0000-4000-8000-00000000009b";
  const page2Cursor = encodeLibrarySearchCursor({
    version: 1,
    fingerprint: "broadened-err-p2",
    effectiveMode: "hybrid",
    kind: "document",
    id: "20000000-0000-4000-8000-000000000050",
    score: 0.5,
  });
  const { store, controller } = await fixture(async (url) => {
    const params = new URL(url).searchParams;
    const statuses = (params.get("readingStatuses") ?? "").split(",");
    const reqCursor = params.get("cursor");
    if (!statuses.includes("archived")) {
      return response([], null, "solstice");
    }
    if (reqCursor === null) {
      return response(
        [documentHit("20000000-0000-4000-8000-000000000050")],
        page2Cursor,
        "solstice",
      );
    }
    throw new TypeError("offline during broadened page 2");
  });

  store.applyDelta({
    ...delta,
    documents: [
      {
        ...book,
        id: docId,
        title: "Solstice Local Title",
        readingStatus: "archived",
      },
    ],
  });
  store.enqueueSyncOp(
    {
      kind: "document.triage",
      documentId: docId,
      readingStatus: "later",
      clientOpId: "triage-solstice",
    },
    { spaceId },
  );

  const result = await page(controller, {
    ...request,
    offline: false,
    query: "solstice",
    readingStatuses: ["later"],
  });
  expect(result.source).toBe("fts5");
  expect(result.hits.map((hit) => hit.id)).toEqual([docId]);
  store.close();
});

test("[criterion:SEARCH-5] excludes archived or out-of-project broadened hits when the queued triage or membership op fails mid-request", async () => {
  const archivedDocId = "20000000-0000-4000-8000-00000000009c";
  const outOfProjectDocId = "20000000-0000-4000-8000-00000000009d";
  const targetProjectId = "50000000-0000-4000-8000-00000000009c";
  let failTriageOp: (() => void) | null = null;
  let failProjectOp: (() => void) | null = null;
  const { store, controller } = await fixture(async (url) => {
    const params = new URL(url).searchParams;
    const query = params.get("query") ?? "";
    const statuses = (params.get("readingStatuses") ?? "").split(",");
    const projects = params.get("projectIds");
    if (query === "eclipse") {
      if (!statuses.includes("archived")) {
        return response([], null, "eclipse");
      }
      failTriageOp?.();
      return response(
        [
          {
            ...documentHit(archivedDocId),
            title: "Eclipse Archived Doc",
            snippet: "Body mentions <mark>eclipse</mark>",
          },
        ],
        null,
        "eclipse",
      );
    }
    if (projects !== null) {
      return response([], null, "comet");
    }
    failProjectOp?.();
    return response(
      [
        {
          ...documentHit(outOfProjectDocId),
          title: "Comet Outside Project Doc",
          snippet: "Body mentions <mark>comet</mark>",
        },
      ],
      null,
      "comet",
    );
  });

  store.applyDelta({
    ...delta,
    documents: [
      {
        ...book,
        id: archivedDocId,
        title: "Eclipse Archived Doc",
        readingStatus: "archived",
      },
      {
        ...book,
        id: outOfProjectDocId,
        title: "Comet Outside Project Doc",
        readingStatus: "later",
      },
    ],
    projects: [
      {
        ...revision,
        id: targetProjectId,
        name: "Target Project",
        descriptionMarkdown: "",
        status: "active",
        learningPaused: false,
      },
    ],
  });
  store.enqueueSyncOp(
    {
      kind: "document.triage",
      documentId: archivedDocId,
      readingStatus: "later",
      clientOpId: "triage-failed-mid-broaden",
    },
    { spaceId },
  );
  failTriageOp = () => {
    store.markFailed("triage-failed-mid-broaden", "rejected by server");
  };

  const onlineLater = await page(controller, {
    ...request,
    offline: false,
    query: "eclipse",
    readingStatuses: ["later"],
  });
  const offlineLater = await page(controller, {
    ...request,
    offline: true,
    query: "eclipse",
    readingStatuses: ["later"],
  });
  expect(offlineLater.hits).toEqual([]);
  expect(onlineLater.hits).toEqual([]);

  store.enqueueSyncOp(
    {
      kind: "project.items.add",
      projectId: targetProjectId,
      items: [{ kind: "document", documentId: outOfProjectDocId }],
      clientOpId: "project-add-failed-mid-broaden",
    },
    { spaceId },
  );
  failProjectOp = () => {
    store.markFailed("project-add-failed-mid-broaden", "rejected by server");
  };

  const onlineProject = await page(controller, {
    ...request,
    offline: false,
    query: "comet",
    readingStatuses: ["later"],
    projectIds: [targetProjectId],
  });
  const offlineProject = await page(controller, {
    ...request,
    offline: true,
    query: "comet",
    readingStatuses: ["later"],
    projectIds: [targetProjectId],
  });
  expect(offlineProject.hits).toEqual([]);
  expect(onlineProject.hits).toEqual([]);
  store.close();
});

test("[criterion:SEARCH-2] [criterion:SEARCH-5] FTS5 continuations match fresh results after triage or project overlay ops are rejected or queued between pages", async () => {
  const triageProjectId = "50000000-0000-4000-8000-00000000009e";
  const triageDocs = [
    "20000000-0000-4000-8000-0000000000a1",
    "20000000-0000-4000-8000-0000000000a2",
    "20000000-0000-4000-8000-0000000000a3",
    "20000000-0000-4000-8000-0000000000a4",
  ] as const;
  const projectDocs = [
    "20000000-0000-4000-8000-0000000000b1",
    "20000000-0000-4000-8000-0000000000b2",
    "20000000-0000-4000-8000-0000000000b3",
    "20000000-0000-4000-8000-0000000000b4",
  ] as const;

  for (const offline of [true, false]) {
    const { store, controller } = await fixture(async () => {
      throw new TypeError("offline");
    });
    store.applyDelta({
      ...delta,
      documents: [
        ...triageDocs.map((id, index) => {
          const readingStatus: "archived" | "later" =
            index === 0 ? "archived" : "later";
          return {
            ...book,
            id,
            title: "Quasar shared body",
            readingStatus,
          };
        }),
        ...projectDocs.map((id) => ({
          ...book,
          id,
          title: "Pulsar shared body",
          readingStatus: "later" as const,
        })),
      ],
      projects: [
        {
          ...revision,
          id: triageProjectId,
          name: "Pulsar Project",
          descriptionMarkdown: "",
          status: "active",
          learningPaused: false,
        },
      ],
      projectItems: projectDocs.slice(1).map((documentId, index) => ({
        ...revision,
        id: `60000000-0000-4000-8000-0000000000b${index + 2}`,
        projectId: triageProjectId,
        documentId,
        highlightId: null,
        noteId: null,
        addedBy: "owner" as const,
      })),
    });

    const triageOpId = `r10-triage-${offline}`;
    store.enqueueSyncOp(
      {
        kind: "document.triage",
        documentId: triageDocs[0],
        readingStatus: "later",
        clientOpId: triageOpId,
      },
      { spaceId },
    );
    const triageReq = {
      ...request,
      offline,
      query: "Quasar",
      readingStatuses: ["later" as const],
      limit: 1,
    };
    const triagePage1 = await page(controller, triageReq);
    expect(triagePage1.source).toBe("fts5");
    expect(triagePage1.hits.map((hit) => hit.id)).toEqual([triageDocs[0]]);
    expect(triagePage1.next).not.toBeNull();

    store.markFailed(triageOpId, "rejected by server");
    const triagePage2Res = await controller.search(
      triageReq,
      triagePage1.next ?? undefined,
    );
    expect(triagePage2Res.ok).toBe(true);
    if (triagePage2Res.ok) {
      expect(triagePage2Res.value.source).toBe("fts5");
      expect(triagePage2Res.value.hits.map((hit) => hit.id)).toEqual([
        triageDocs[1],
        triageDocs[2],
      ]);
      expect(triagePage2Res.value.next).not.toBeNull();
      const triagePage3Res = await controller.search(
        triageReq,
        triagePage2Res.value.next ?? undefined,
      );
      expect(triagePage3Res.ok).toBe(true);
      if (triagePage3Res.ok) {
        expect(triagePage3Res.value.hits.map((hit) => hit.id)).toEqual([
          triageDocs[1],
          triageDocs[2],
          triageDocs[3],
        ]);
        expect(triagePage3Res.value.next).toBeNull();
      }
    }

    const narrowedPage1 = await page(controller, triageReq);
    expect(narrowedPage1.hits.map((hit) => hit.id)).toEqual([triageDocs[1]]);
    store.enqueueSyncOp(
      {
        kind: "document.triage",
        documentId: triageDocs[0],
        readingStatus: "later",
        clientOpId: `r10-triage-requeue-${offline}`,
      },
      { spaceId },
    );
    const broadenedPage2Res = await controller.search(
      triageReq,
      narrowedPage1.next ?? undefined,
    );
    expect(broadenedPage2Res.ok).toBe(true);
    if (broadenedPage2Res.ok) {
      expect(broadenedPage2Res.value.hits.map((hit) => hit.id)).toEqual([
        triageDocs[0],
        triageDocs[1],
      ]);
    }
    store.markFailed(`r10-triage-requeue-${offline}`, "cleanup");

    const projectOpId = `r10-project-${offline}`;
    store.enqueueSyncOp(
      {
        kind: "project.items.add",
        projectId: triageProjectId,
        items: [{ kind: "document", documentId: projectDocs[0] }],
        clientOpId: projectOpId,
      },
      { spaceId },
    );
    const projectReq = {
      ...request,
      offline,
      query: "Pulsar",
      readingStatuses: ["later" as const],
      projectIds: [triageProjectId],
      limit: 1,
    };
    const projectPage1 = await page(controller, projectReq);
    expect(projectPage1.source).toBe("fts5");
    expect(projectPage1.hits.map((hit) => hit.id)).toEqual([projectDocs[0]]);
    expect(projectPage1.next).not.toBeNull();

    store.markFailed(projectOpId, "rejected by server");
    const projectPage2Res = await controller.search(
      projectReq,
      projectPage1.next ?? undefined,
    );
    expect(projectPage2Res.ok).toBe(true);
    if (projectPage2Res.ok) {
      expect(projectPage2Res.value.source).toBe("fts5");
      expect(projectPage2Res.value.hits.map((hit) => hit.id)).toEqual([
        projectDocs[1],
        projectDocs[2],
      ]);
      expect(projectPage2Res.value.next).not.toBeNull();
      const projectPage3Res = await controller.search(
        projectReq,
        projectPage2Res.value.next ?? undefined,
      );
      expect(projectPage3Res.ok).toBe(true);
      if (projectPage3Res.ok) {
        expect(projectPage3Res.value.hits.map((hit) => hit.id)).toEqual([
          projectDocs[1],
          projectDocs[2],
          projectDocs[3],
        ]);
        expect(projectPage3Res.value.next).toBeNull();
      }
    }
    store.close();
  }
});
