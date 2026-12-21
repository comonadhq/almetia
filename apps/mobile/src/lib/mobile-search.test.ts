import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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
  type SqliteParam,
  type SyncFetch,
  wrapExpoSqlite,
} from "@almetia/sqlite-sync";
import { z } from "zod";
import {
  type MobileMediaFileBackend,
  recoverMediaStorageOnStartup,
} from "./mobile-media";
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

test("uncached remote Highlight on an older Snapshot preserves its full anchor, re-anchors on Reader open, hydrates via sync, and clears on invalidation [criterion:SEARCH-6]", () => {
  const script = `
Reflect.set(globalThis, "__DEV__", false);
import React from "react";
import { mock } from "bun:test";
import {
  buildHighlightCitation,
  projectMarkdownToReaderText,
} from "@almetia/schemas";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";

const SPACE_ID = "10000000-0000-4000-8000-000000000001";
const DOC_ID = "20000000-0000-4000-8000-000000000001";
const HL_ID = "30000000-0000-4000-8000-000000000009";
const SNAP_V1 = "40000000-0000-4000-8000-000000000001";
const SNAP_V2 = "40000000-0000-4000-8000-000000000002";
const USER_ID = "reader";

const driver = await openAutoSqlite(":memory:");
const store = createLocalSpaceStore(driver);
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);

const v1Markdown = "Intro before Atlas🌎 quote after.";
const v2Markdown = "Preamble added later.\\n\\nIntro before Atlas🌎 quote after.";
const v1Plain = projectMarkdownToReaderText(v1Markdown).plainText;
const v2Plain = projectMarkdownToReaderText(v2Markdown).plainText;
const exact = "Atlas🌎 quote";
const v1Start = v1Plain.indexOf(exact);
const v2Start = v2Plain.indexOf(exact);

const oldAnchor = {
  snapshotId: SNAP_V1,
  exact,
  prefix: "Intro before ",
  suffix: " after.",
  startOffset: v1Start,
  endOffset: v1Start + exact.length,
};

store.applyDelta({
  cursorXid: 1,
  cursorSeq: 1,
  hasMore: false,
  documents: [{
    id: DOC_ID,
    spaceId: SPACE_ID,
    title: "Atlas",
    author: null,
    canonicalUrl: null,
    kind: "book",
    readingStatus: "later",
    brainStatus: "none",
    readingProgress: 0.75,
    fetchStatus: "ready",
    sourceType: "web",
    wordCount: 12,
    readingTimeMinutes: 1,
    syncSeq: 1,
    syncXid: 1,
    updatedAt: "2026-12-14T12:00:00.000Z",
    deletedAt: null,
  }],
  snapshots: [{
    id: SNAP_V2,
    spaceId: SPACE_ID,
    documentId: DOC_ID,
    markdownContent: v2Markdown,
    contentHash: "hash-v2",
    extractedWith: "test",
    capturedAt: "2026-12-14T12:05:00.000Z",
    syncSeq: 1,
    syncXid: 1,
    deletedAt: null,
  }],
  highlights: [],
  recallCards: [],
  notes: [],
  projects: [],
  projectItems: [],
  captureEvents: [],
  learningEnrolments: [],
  reviewEvents: [],
});

const { createMobileSearchController } = await import("./src/lib/mobile-search");
const controller = createMobileSearchController({
  getStore: () => store,
  apiBaseUrl: "https://api.example.test",
  fetchFn: async () =>
    new Response(
      JSON.stringify({
        query: "Atlas",
        requestedMode: "hybrid",
        effectiveMode: "hybrid",
        nextCursor: null,
        hits: [{
          kind: "highlight",
          id: HL_ID,
          title: "Atlas",
          snippet: "Intro before <mark>Atlas🌎 quote</mark> after.",
          snippetMasked: false,
          sources: ["fts"],
          score: 1,
          matchedIn: ["body"],
          appUrl: "https://almetia.example/document/" + DOC_ID,
          citation: buildHighlightCitation(
            { highlightId: HL_ID, documentId: DOC_ID, anchor: oldAnchor, projectIds: [] },
            new Set(),
          ),
        }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
});

const searchRes = await controller.search({
  session: { user: { id: USER_ID }, access_token: "token" },
  offline: false,
  query: "Atlas",
  types: ["highlight"],
});
if (!searchRes.ok) throw new Error("search failed: " + searchRes.error);
const routeParams = searchRes.value.hits[0].route.params;

let activeRouteParams = routeParams;
let capturedSurfaceProps = [];
let syncCalls = 0;
let finishSync = null;

mock.module("expo", () => ({
  requireNativeView: () => null,
  requireOptionalNativeModule: () => null,
}));
mock.module("expo-router", () => ({
  Link: ({ children }) => children,
  Stack: { Screen: () => null },
  useFocusEffect: (cb) => {
    React.useEffect(() => cb(), [cb]);
  },
  useLocalSearchParams: () => activeRouteParams,
  useRouter: () => ({ push: () => {}, replace: () => {}, back: () => {} }),
}));
mock.module("@/lib/auth/supabase", () => ({
  DEFAULT_MOBILE_API_URL: "https://api.example.test",
}));
mock.module("@/lib/auth/auth-context", () => ({
  useMobileAuth: () => ({
    session: { user: { id: USER_ID }, access_token: "token" },
    userEmail: "reader@example.test",
  }),
}));
mock.module("@/lib/local-db", () => ({ getMobileSpaceStore: () => store, getOpenMobileSpaceStore: () => store }));
mock.module("@/theme/theme-context", () => ({
  useMobileTheme: () => ({
    scheme: "light",
    tokens: { colors: {}, radii: {} },
  }),
}));
mock.module("@/components/markdown/MobileMarkdownEditor", () => ({
  MobileMarkdownEditor: () => null,
}));
mock.module("@/components/reader/ReaderSurface", () => ({
  ReaderSurface: (props) => {
    capturedSurfaceProps.push({
      scrollRequest: props.scrollRequest,
      initialProgress: props.initialProgress,
      highlights: props.highlights,
    });
    return null;
  },
}));
mock.module("@/lib/mobile-media-fs", () => ({
  createExpoMediaFileBackend: () => ({
    mediaFilePath: () => "file:///cache/x.png",
    ensureSpaceMediaDir: async () => {},
    fileExists: async () => false,
    getFileSize: async () => null,
    readFileBytes: async () => null,
    downloadToPath: async () => {},
    deleteFileIfExists: async () => {},
    purgeAllMedia: async () => {},
  }),
}));

const { notifyMobileSpaceViewChange } = await import("./src/lib/mobile-space-view");
const { invalidateMobileSync } = await import("./src/lib/sync-lifecycle");

mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => {
    syncCalls += 1;
    await new Promise((resolve) => {
      finishSync = resolve;
    });
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 2,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [{
        id: HL_ID,
        spaceId: SPACE_ID,
        documentId: DOC_ID,
        text: exact,
        note: "Synced note",
        color: "mint",
        locationStart: "offset:" + v1Start,
        contentHash: "hash-hl-9",
        anchor: oldAnchor,
        syncSeq: 2,
        syncXid: 1,
        updatedAt: "2026-12-14T12:06:00.000Z",
        deletedAt: null,
      }],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
      captureEvents: [],
      learningEnrolments: [],
      reviewEvents: [],
    });
    notifyMobileSpaceViewChange();
    return {
      ok: true,
      result: {
        flushedCount: 0,
        failedCount: 0,
        queuedCount: 0,
        requiresSignIn: false,
        stats: { cursorSeq: 2, documentsCount: 1, highlightsCount: 1, notesCount: 0 },
        widgetProps: { state: "empty", items: [] },
      },
    };
  },
}));

const { act, render, screen } = await import("./src/test/native");
const { default: MobileDocumentReaderScreen } = await import("./app/document/[id]");

const firstRender = render(React.createElement(MobileDocumentReaderScreen));
await act(async () => {
  await Promise.resolve();
  await Promise.resolve();
});

const beforeSync = capturedSurfaceProps[capturedSurfaceProps.length - 1] ?? null;
const beforeSyncCalls = syncCalls;

finishSync?.();
await act(async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
});

const afterSync = capturedSurfaceProps[capturedSurfaceProps.length - 1] ?? null;
const afterSyncHlButton = screen.queryByText("HL (1)") !== null;

store.applyDelta({
  cursorXid: 1,
  cursorSeq: 3,
  hasMore: false,
  documents: [],
  snapshots: [],
  highlights: [{
    id: HL_ID,
    spaceId: SPACE_ID,
    documentId: DOC_ID,
    text: exact,
    note: "Synced note",
    color: "mint",
    locationStart: "offset:" + v1Start,
    contentHash: "hash-hl-9",
    anchor: oldAnchor,
    syncSeq: 3,
    syncXid: 1,
    updatedAt: "2026-12-14T12:07:00.000Z",
    deletedAt: "2026-12-14T12:07:00.000Z",
  }],
  recallCards: [],
  notes: [],
  projects: [],
  projectItems: [],
  captureEvents: [],
  learningEnrolments: [],
  reviewEvents: [],
});
await act(async () => {
  notifyMobileSpaceViewChange();
  await Promise.resolve();
  await Promise.resolve();
});

const afterDelete = capturedSurfaceProps[capturedSurfaceProps.length - 1] ?? null;
const afterDeleteHlButton = screen.queryByText("HL (0)") !== null;
const afterDeleteSyncCalls = syncCalls;
firstRender.unmount();

const { rememberReaderHighlightAnchor, readReaderHighlightAnchor } = await import("./src/lib/reader-anchors");
rememberReaderHighlightAnchor({
  spaceId: SPACE_ID,
  documentId: DOC_ID,
  highlightId: HL_ID,
  anchor: oldAnchor,
});
await invalidateMobileSync();
const afterInvalidationAnchor = readReaderHighlightAnchor({
  spaceId: SPACE_ID,
  documentId: DOC_ID,
  highlightId: HL_ID,
});

console.log(JSON.stringify({
  v1Start,
  v2Start,
  beforeSync,
  beforeSyncCalls,
  afterSync,
  afterSyncHlButton,
  afterDelete,
  afterDeleteHlButton,
  afterDeleteSyncCalls,
  afterInvalidationAnchor,
}));
store.close();
`;
  const proc = spawnSync(process.execPath, ["-e", script], {
    cwd: path.resolve(import.meta.dir, "../.."),
    encoding: "utf8",
  });
  if (proc.status !== 0) {
    throw new Error(proc.stderr);
  }
  const surfaceSnapshotSchema = z.object({
    scrollRequest: z.object({ offset: z.number() }).nullable(),
    initialProgress: z.number(),
    highlights: z.array(
      z.object({
        id: z.string(),
        startOffset: z.number(),
        endOffset: z.number(),
        color: z.string(),
      }),
    ),
  });
  const parsed = z
    .object({
      v1Start: z.number(),
      v2Start: z.number(),
      beforeSync: surfaceSnapshotSchema.nullable(),
      beforeSyncCalls: z.number(),
      afterSync: surfaceSnapshotSchema.nullable(),
      afterSyncHlButton: z.boolean(),
      afterDelete: surfaceSnapshotSchema.nullable(),
      afterDeleteHlButton: z.boolean(),
      afterDeleteSyncCalls: z.number(),
      afterInvalidationAnchor: z.unknown(),
    })
    .parse(JSON.parse(proc.stdout.trim()));
  expect(parsed.v2Start).toBeGreaterThan(parsed.v1Start);
  expect(parsed.beforeSync?.scrollRequest?.offset).toBe(parsed.v2Start);
  expect(parsed.beforeSync?.initialProgress).toBe(0);
  expect(parsed.beforeSync?.highlights).toEqual([
    {
      id: "30000000-0000-4000-8000-000000000009",
      startOffset: parsed.v2Start,
      endOffset: parsed.v2Start + "Atlas🌎 quote".length,
      color: "amber",
    },
  ]);
  expect(parsed.beforeSyncCalls).toBe(1);
  expect(parsed.afterSync?.scrollRequest?.offset).toBe(parsed.v2Start);
  expect(parsed.afterSync?.highlights).toEqual([
    {
      id: "30000000-0000-4000-8000-000000000009",
      startOffset: parsed.v2Start,
      endOffset: parsed.v2Start + "Atlas🌎 quote".length,
      color: "mint",
    },
  ]);
  expect(parsed.afterSyncHlButton).toBe(true);
  expect(parsed.afterDeleteHlButton).toBe(true);
  expect(parsed.afterDelete?.highlights).toEqual([]);
  expect(parsed.afterDelete?.scrollRequest).toBeNull();
  expect(parsed.afterDeleteSyncCalls).toBe(1);
  expect(parsed.afterInvalidationAnchor).toBeNull();
});

test("Reader suppresses a Highlight tombstoned in SQLite before open across matching and mismatched Snapshots even when offline sync fails [criterion:SEARCH-6]", () => {
  const script = `
Reflect.set(globalThis, "__DEV__", false);
import React from "react";
import { mock } from "bun:test";
import {
  buildHighlightCitation,
  projectMarkdownToReaderText,
} from "@almetia/schemas";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";

const SPACE_ID = "10000000-0000-4000-8000-000000000001";
const DOC_ID = "20000000-0000-4000-8000-000000000001";
const HL_ID = "30000000-0000-4000-8000-000000000011";
const SNAP_V1 = "40000000-0000-4000-8000-000000000001";
const SNAP_V2 = "40000000-0000-4000-8000-000000000002";
const USER_ID = "reader";

const v1Markdown = "Intro before Atlas🌎 quote after.";
const v2Markdown = "Preamble added later.\\n\\nIntro before Atlas🌎 quote after.";
const v1Plain = projectMarkdownToReaderText(v1Markdown).plainText;
const v2Plain = projectMarkdownToReaderText(v2Markdown).plainText;
const exact = "Atlas🌎 quote";
const v1Start = v1Plain.indexOf(exact);
const v2Start = v2Plain.indexOf(exact);

let activeStore = null;
let activeRouteParams = {};
let capturedSurfaceProps = [];
let syncCalls = 0;

mock.module("expo", () => ({
  requireNativeView: () => null,
  requireOptionalNativeModule: () => null,
}));
mock.module("expo-router", () => ({
  Link: ({ children }) => children,
  Stack: { Screen: () => null },
  useFocusEffect: (cb) => {
    React.useEffect(() => cb(), [cb]);
  },
  useLocalSearchParams: () => activeRouteParams,
  useRouter: () => ({ push: () => {}, replace: () => {}, back: () => {} }),
}));
mock.module("@/lib/auth/supabase", () => ({
  DEFAULT_MOBILE_API_URL: "https://api.example.test",
}));
mock.module("@/lib/auth/auth-context", () => ({
  useMobileAuth: () => ({
    session: { user: { id: USER_ID }, access_token: "token" },
    userEmail: "reader@example.test",
  }),
}));
mock.module("@/lib/local-db", () => ({ getMobileSpaceStore: () => activeStore, getOpenMobileSpaceStore: () => activeStore }));
mock.module("@/theme/theme-context", () => ({
  useMobileTheme: () => ({
    scheme: "light",
    tokens: { colors: {}, radii: {} },
  }),
}));
mock.module("@/components/markdown/MobileMarkdownEditor", () => ({
  MobileMarkdownEditor: () => null,
}));
mock.module("@/components/reader/ReaderSurface", () => ({
  ReaderSurface: (props) => {
    capturedSurfaceProps.push({
      scrollRequest: props.scrollRequest,
      highlights: props.highlights,
    });
    return null;
  },
}));
mock.module("@/lib/mobile-media-fs", () => ({
  createExpoMediaFileBackend: () => ({
    mediaFilePath: () => "file:///cache/x.png",
    ensureSpaceMediaDir: async () => {},
    fileExists: async () => false,
    getFileSize: async () => null,
    readFileBytes: async () => null,
    downloadToPath: async () => {},
    deleteFileIfExists: async () => {},
    purgeAllMedia: async () => {},
  }),
}));
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => {
    syncCalls += 1;
    throw new Error("Offline");
  },
}));

const { createMobileSearchController } = await import("./src/lib/mobile-search");
const { readReaderHighlightAnchor } = await import("./src/lib/reader-anchors");
const { act, render, screen } = await import("./src/test/native");
const { default: MobileDocumentReaderScreen } = await import("./app/document/[id]");

const results = {};
for (const variant of ["mismatched", "matching", "detached"]) {
  const driver = await openAutoSqlite(":memory:");
  const store = createLocalSpaceStore(driver);
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  activeStore = store;
  capturedSurfaceProps = [];
  syncCalls = 0;

  const anchor = variant === "matching"
    ? {
        snapshotId: SNAP_V2,
        exact,
        prefix: "Intro before ",
        suffix: " after.",
        startOffset: v2Start,
        endOffset: v2Start + exact.length,
      }
    : {
        snapshotId: SNAP_V1,
        exact,
        prefix: "Intro before ",
        suffix: " after.",
        startOffset: v1Start,
        endOffset: v1Start + exact.length,
      };

  store.applyDelta({
    cursorXid: 1,
    cursorSeq: 1,
    hasMore: false,
    documents: [{
      id: DOC_ID,
      spaceId: SPACE_ID,
      title: "Atlas",
      author: null,
      canonicalUrl: null,
      kind: "book",
      readingStatus: "later",
      brainStatus: "none",
      readingProgress: 0.75,
      fetchStatus: "ready",
      sourceType: "web",
      wordCount: 12,
      readingTimeMinutes: 1,
      syncSeq: 1,
      syncXid: 1,
      updatedAt: "2026-12-14T12:00:00.000Z",
      deletedAt: null,
    }],
    snapshots: [{
      id: SNAP_V2,
      spaceId: SPACE_ID,
      documentId: DOC_ID,
      markdownContent: v2Markdown,
      contentHash: "hash-v2",
      extractedWith: "test",
      capturedAt: "2026-12-14T12:05:00.000Z",
      syncSeq: 1,
      syncXid: 1,
      deletedAt: null,
    }],
    highlights: [],
    recallCards: [],
    notes: [],
    projects: [],
    projectItems: [],
    captureEvents: [],
    learningEnrolments: [],
    reviewEvents: [],
  });

  const controller = createMobileSearchController({
    getStore: () => store,
    apiBaseUrl: "https://api.example.test",
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          query: "Atlas",
          requestedMode: "hybrid",
          effectiveMode: "hybrid",
          nextCursor: null,
          hits: [{
            kind: "highlight",
            id: HL_ID,
            title: "Atlas",
            snippet: "Intro before <mark>Atlas🌎 quote</mark> after.",
            snippetMasked: false,
            sources: ["fts"],
            score: 1,
            matchedIn: ["body"],
            appUrl: "https://almetia.example/document/" + DOC_ID,
            citation: buildHighlightCitation(
              { highlightId: HL_ID, documentId: DOC_ID, anchor, projectIds: [] },
              new Set(),
            ),
          }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  const searchRes = await controller.search({
    session: { user: { id: USER_ID }, access_token: "token" },
    offline: false,
    query: "Atlas",
    types: ["highlight"],
  });
  if (!searchRes.ok) throw new Error("search failed: " + searchRes.error);
  activeRouteParams = searchRes.value.hits[0].route.params;

  store.applyDelta({
    cursorXid: 1,
    cursorSeq: 2,
    hasMore: false,
    documents: [],
    snapshots: [],
    highlights: [{
      id: HL_ID,
      spaceId: SPACE_ID,
      documentId: variant === "detached" ? null : DOC_ID,
      text: exact,
      note: null,
      color: "amber",
      locationStart: "offset:" + anchor.startOffset,
      contentHash: "hash-hl-11",
      anchor,
      syncSeq: 2,
      syncXid: 1,
      updatedAt: "2026-12-14T12:06:00.000Z",
      deletedAt: variant === "detached" ? null : "2026-12-14T12:06:00.000Z",
    }],
    recallCards: [],
    notes: [],
    projects: [],
    projectItems: [],
    captureEvents: [],
    learningEnrolments: [],
    reviewEvents: [],
  });

  const rendered = render(React.createElement(MobileDocumentReaderScreen));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  results[variant] = {
    last: capturedSurfaceProps[capturedSurfaceProps.length - 1] ?? null,
    hlZero: screen.queryByText("HL (0)") !== null,
    syncCalls,
    rememberedAnchor: readReaderHighlightAnchor({
      spaceId: SPACE_ID,
      documentId: DOC_ID,
      highlightId: HL_ID,
    }),
  };
  rendered.unmount();
  store.close();
}

console.log(JSON.stringify(results));
`;
  const proc = spawnSync(process.execPath, ["-e", script], {
    cwd: path.resolve(import.meta.dir, "../.."),
    encoding: "utf8",
  });
  if (proc.status !== 0) {
    throw new Error(proc.stderr);
  }
  const variantSchema = z.object({
    last: z
      .object({
        scrollRequest: z.object({ offset: z.number() }).nullable(),
        highlights: z.array(z.unknown()),
      })
      .nullable(),
    hlZero: z.boolean(),
    syncCalls: z.number(),
    rememberedAnchor: z.unknown().nullable(),
  });
  const parsed = z
    .object({
      mismatched: variantSchema,
      matching: variantSchema,
      detached: variantSchema,
    })
    .parse(JSON.parse(proc.stdout.trim()));

  for (const variant of [parsed.mismatched, parsed.matching, parsed.detached]) {
    expect(variant.hlZero).toBe(true);
    expect(variant.last?.highlights).toEqual([]);
    expect(variant.last?.scrollRequest).toBeNull();
    expect(variant.syncCalls).toBe(0);
    expect(variant.rememberedAnchor).toBeNull();
  }
});

test("[criterion:SEARCH-1] [criterion:SEARCH-5] Expo SQLite driver supports online and offline search with a queued Document triage change inside readSnapshot", async () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), "almetia-r26-f1-expo-"));
  const dbPath = path.join(tmpDir, "expo-search.sqlite");
  const rawDb = new Database(dbPath);
  const expoLike = {
    execSync(sqlText: string) {
      rawDb.exec(sqlText);
    },
    runSync(sqlText: string, ...params: readonly SqliteParam[]) {
      return rawDb.query(sqlText).run(...params);
    },
    getAllSync(sqlText: string, ...params: readonly SqliteParam[]) {
      return rawDb
        .query(sqlText)
        .all(...params)
        .filter(
          (row): row is Record<string, unknown> =>
            typeof row === "object" && row !== null,
        );
    },
    withTransactionSync(fn: () => void) {
      rawDb.exec("BEGIN");
      try {
        fn();
        rawDb.exec("COMMIT");
      } catch (error) {
        try {
          rawDb.exec("ROLLBACK");
        } catch {}
        throw error;
      }
    },
    closeSync() {
      rawDb.close();
    },
  };
  const store = createLocalSpaceStore(wrapExpoSqlite(expoLike));
  const writerDb = new Database(dbPath);
  try {
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, session.user.id);
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      hasMore: false,
      documents: [book],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
    });
    store.enqueueSyncOp(
      {
        clientOpId: "op-triage-expo-1",
        kind: "document.triage",
        documentId: book.id,
        readingStatus: "later",
        baseUpdatedAt: book.updatedAt,
        baseSyncSeq: book.syncSeq,
      },
      { spaceId, createdAtIso: "2026-12-14T12:01:00Z" },
    );

    const controller = createMobileSearchController({
      getStore: () => store,
      apiBaseUrl: "https://api.example.test",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            query: "Atlas",
            requestedMode: "hybrid",
            effectiveMode: "hybrid",
            nextCursor: null,
            hits: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    const onlineResult = await controller.search({
      session,
      query: "Atlas",
      offline: false,
    });
    expect(onlineResult.ok).toBe(true);
    if (onlineResult.ok) {
      expect(onlineResult.value.hits.map((hit) => hit.id)).toEqual([book.id]);
    }

    writerDb.exec("BEGIN IMMEDIATE");
    try {
      const offlineResult = await controller.search({
        session,
        query: "Atlas",
        offline: true,
      });
      expect(offlineResult.ok).toBe(true);
      if (offlineResult.ok) {
        expect(offlineResult.value.hits.map((hit) => hit.id)).toEqual([
          book.id,
        ]);
      }
    } finally {
      writerDb.exec("ROLLBACK");
    }
  } finally {
    writerDb.close();
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("[criterion:SEARCH-6] already-mounted MobileDocumentReaderScreen mints fresh monotonic scrollRequest IDs when route Highlight changes while staying stable across unrelated renders", () => {
  const script = `
import React from "react";
import { mock } from "bun:test";
import { openAutoSqlite, createLocalSpaceStore } from "@almetia/sqlite-sync";
import { projectMarkdownToReaderText } from "@almetia/schemas";

const SPACE_ID = "10000000-0000-4000-8000-000000000031";
const USER_ID = "user-r29-scroll";
const DOC_ID = "20000000-0000-4000-8000-000000000031";
const SNAP_ID = "30000000-0000-4000-8000-000000000031";
const HL_1 = "40000000-0000-4000-8000-000000000031";
const HL_2 = "40000000-0000-4000-8000-000000000032";

const markdown = "Opening paragraph with First target quote here.\\n\\nMiddle filler text to separate passages cleanly.\\n\\nClosing paragraph with Second target quote here.";
const projected = projectMarkdownToReaderText(markdown).plainText;
const exact1 = "First target quote";
const exact2 = "Second target quote";
const start1 = projected.indexOf(exact1);
const start2 = projected.indexOf(exact2);

let activeStore = null;
let activeRouteParams = {};
const captured = [];

mock.module("expo", () => ({
  requireNativeView: () => null,
  requireOptionalNativeModule: () => null,
}));
mock.module("expo-router", () => ({
  Link: ({ children }) => children,
  Stack: { Screen: () => null },
  useFocusEffect: (cb) => {
    React.useEffect(() => cb(), [cb]);
  },
  useLocalSearchParams: () => activeRouteParams,
  useRouter: () => ({ push: () => {}, replace: () => {}, back: () => {} }),
}));
mock.module("@/lib/auth/supabase", () => ({
  DEFAULT_MOBILE_API_URL: "https://api.example.test",
}));
mock.module("@/lib/auth/auth-context", () => ({
  useMobileAuth: () => ({
    session: { user: { id: USER_ID }, access_token: "token" },
    userEmail: "reader@example.test",
  }),
}));
mock.module("@/lib/local-db", () => ({ getMobileSpaceStore: () => activeStore, getOpenMobileSpaceStore: () => activeStore }));
mock.module("@/theme/theme-context", () => ({
  useMobileTheme: () => ({
    scheme: "light",
    tokens: { colors: {}, radii: {} },
  }),
}));
mock.module("@/components/markdown/MobileMarkdownEditor", () => ({
  MobileMarkdownEditor: () => null,
}));
mock.module("@/components/reader/ReaderSurface", () => ({
  ReaderSurface: (props) => {
    captured.push({
      scrollRequest: props.scrollRequest,
      initialProgress: props.initialProgress,
    });
    return null;
  },
}));
mock.module("@/lib/mobile-media-fs", () => ({
  createExpoMediaFileBackend: () => ({
    mediaFilePath: () => "file:///cache/x.png",
    ensureSpaceMediaDir: async () => {},
    fileExists: async () => false,
    getFileSize: async () => null,
    readFileBytes: async () => null,
    downloadToPath: async () => {},
    deleteFileIfExists: async () => {},
    purgeAllMedia: async () => {},
  }),
}));
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true, result: { failedCount: 0 } }),
}));

const { act, fireEvent, render, screen } = await import("./src/test/native");
const { default: MobileDocumentReaderScreen } = await import("./app/document/[id]");

const driver = await openAutoSqlite(":memory:");
const store = createLocalSpaceStore(driver);
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);
store.applyDelta({
  cursorXid: 1,
  cursorSeq: 1,
  hasMore: false,
  documents: [{
    id: DOC_ID,
    spaceId: SPACE_ID,
    title: "Atlas",
    author: null,
    canonicalUrl: null,
    kind: "book",
    readingStatus: "later",
    brainStatus: "none",
    readingProgress: 0.75,
    fetchStatus: "ready",
    sourceType: "web",
    wordCount: 24,
    readingTimeMinutes: 1,
    syncSeq: 1,
    syncXid: 1,
    updatedAt: "2026-12-15T10:00:00.000Z",
    deletedAt: null,
  }],
  snapshots: [{
    id: SNAP_ID,
    spaceId: SPACE_ID,
    documentId: DOC_ID,
    markdownContent: markdown,
    contentHash: "hash-r29-scroll",
    extractedWith: "test",
    capturedAt: "2026-12-15T10:00:00.000Z",
    syncSeq: 1,
    syncXid: 1,
    deletedAt: null,
  }],
  highlights: [
    {
      id: HL_1,
      spaceId: SPACE_ID,
      documentId: DOC_ID,
      text: exact1,
      note: null,
      color: "amber",
      locationStart: "offset:" + start1,
      contentHash: "hash-hl-1",
      anchor: {
        snapshotId: SNAP_ID,
        exact: exact1,
        prefix: "Opening paragraph with ",
        suffix: " here.",
        startOffset: start1,
        endOffset: start1 + exact1.length,
      },
      syncSeq: 1,
      syncXid: 1,
      updatedAt: "2026-12-15T10:00:00.000Z",
      deletedAt: null,
    },
    {
      id: HL_2,
      spaceId: SPACE_ID,
      documentId: DOC_ID,
      text: exact2,
      note: null,
      color: "amber",
      locationStart: "offset:" + start2,
      contentHash: "hash-hl-2",
      anchor: {
        snapshotId: SNAP_ID,
        exact: exact2,
        prefix: "Closing paragraph with ",
        suffix: " here.",
        startOffset: start2,
        endOffset: start2 + exact2.length,
      },
      syncSeq: 1,
      syncXid: 1,
      updatedAt: "2026-12-15T10:00:00.000Z",
      deletedAt: null,
    },
  ],
  recallCards: [],
  notes: [],
  projects: [],
  projectItems: [],
  captureEvents: [],
  learningEnrolments: [],
  reviewEvents: [],
});
activeStore = store;

const paramsHl1 = {
  id: DOC_ID,
  highlightId: HL_1,
  snapshotId: SNAP_ID,
  startOffset: String(start1),
  endOffset: String(start1 + exact1.length),
};
const paramsHl2 = {
  id: DOC_ID,
  highlightId: HL_2,
  snapshotId: SNAP_ID,
  startOffset: String(start2),
  endOffset: String(start2 + exact2.length),
};
const paramsPlain = { id: DOC_ID };

const lastCaptured = () => captured[captured.length - 1] ?? null;

activeRouteParams = paramsHl1;
const rendered = render(React.createElement(MobileDocumentReaderScreen));
await act(async () => {
  await Promise.resolve();
  await Promise.resolve();
});
const afterInitial = lastCaptured();

await act(async () => {
  rendered.rerender(React.createElement(MobileDocumentReaderScreen));
});
const afterUnrelatedRerender = lastCaptured();

await act(async () => {
  fireEvent.click(screen.getByLabelText("Document Highlights"));
});
await act(async () => {
  fireEvent.click(screen.getByText(exact2));
});
const afterManualJump = lastCaptured();

await act(async () => {
  rendered.rerender(React.createElement(MobileDocumentReaderScreen));
});
const afterManualRerender = lastCaptured();

activeRouteParams = paramsHl2;
await act(async () => {
  rendered.rerender(React.createElement(MobileDocumentReaderScreen));
});
const afterRouteHl2 = lastCaptured();

activeRouteParams = paramsHl1;
await act(async () => {
  rendered.rerender(React.createElement(MobileDocumentReaderScreen));
});
const afterRouteBackToHl1 = lastCaptured();

activeRouteParams = paramsPlain;
await act(async () => {
  rendered.rerender(React.createElement(MobileDocumentReaderScreen));
});
const afterRouteCleared = lastCaptured();

activeRouteParams = paramsHl2;
await act(async () => {
  rendered.rerender(React.createElement(MobileDocumentReaderScreen));
});
const afterRouteHl2Again = lastCaptured();

rendered.unmount();
store.close();

console.log(JSON.stringify({
  start1,
  start2,
  afterInitial,
  afterUnrelatedRerender,
  afterManualJump,
  afterManualRerender,
  afterRouteHl2,
  afterRouteBackToHl1,
  afterRouteCleared,
  afterRouteHl2Again,
}));
`;

  const proc = spawnSync(process.execPath, ["-e", script], {
    cwd: path.resolve(import.meta.dir, "../.."),
    encoding: "utf8",
  });
  if (proc.status !== 0) {
    throw new Error(proc.stderr);
  }
  const captureSchema = z
    .object({
      scrollRequest: z
        .object({ offset: z.number(), requestId: z.number() })
        .nullable(),
      initialProgress: z.number(),
    })
    .nullable();
  const parsed = z
    .object({
      start1: z.number(),
      start2: z.number(),
      afterInitial: captureSchema,
      afterUnrelatedRerender: captureSchema,
      afterManualJump: captureSchema,
      afterManualRerender: captureSchema,
      afterRouteHl2: captureSchema,
      afterRouteBackToHl1: captureSchema,
      afterRouteCleared: captureSchema,
      afterRouteHl2Again: captureSchema,
    })
    .parse(JSON.parse(proc.stdout.trim()));

  expect(parsed.afterInitial).toEqual({
    scrollRequest: { offset: parsed.start1, requestId: 1 },
    initialProgress: 0,
  });
  expect(parsed.afterUnrelatedRerender?.scrollRequest).toEqual({
    offset: parsed.start1,
    requestId: 1,
  });
  expect(parsed.afterManualJump?.scrollRequest).toEqual({
    offset: parsed.start2,
    requestId: 2,
  });
  expect(parsed.afterManualRerender?.scrollRequest).toEqual({
    offset: parsed.start2,
    requestId: 2,
  });
  expect(parsed.afterRouteHl2?.scrollRequest).toEqual({
    offset: parsed.start2,
    requestId: 3,
  });
  expect(parsed.afterRouteBackToHl1?.scrollRequest).toEqual({
    offset: parsed.start1,
    requestId: 4,
  });
  expect(parsed.afterRouteCleared?.scrollRequest).toBeNull();
  expect(parsed.afterRouteHl2Again?.scrollRequest).toEqual({
    offset: parsed.start2,
    requestId: 5,
  });
});

test("[criterion:SEARCH-2] falls back to FTS5 when the HTTP 200 socket drops mid-body while keeping complete broken JSON as malformed_response", async () => {
  const { createServer } = await import("node:net");
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.setActiveSpaceOwner(spaceId, session.user.id);
  try {
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      hasMore: false,
      documents: [book],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
    });

    const runAgainstSocketServer = async (
      onSocket: (sock: import("node:net").Socket) => void,
    ) => {
      const server = createServer(onSocket);
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        throw new Error("Expected TCP address");
      }
      try {
        const controller = createMobileSearchController({
          getStore: () => store,
          apiBaseUrl: `http://127.0.0.1:${String(address.port)}`,
        });
        return await controller.search({
          session,
          offline: false,
          query: "Atlas",
        });
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      }
    };

    const resetMidBody = await runAgainstSocketServer((sock) => {
      sock.once("data", () => {
        sock.write(
          'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 200\r\n\r\n{"query":"Atlas',
        );
        setTimeout(() => sock.resetAndDestroy(), 10);
      });
    });
    expect(resetMidBody.ok).toBe(true);
    if (resetMidBody.ok) {
      expect(resetMidBody.value.source).toBe("fts5");
      expect(resetMidBody.value.hits.map((hit) => hit.id)).toEqual([book.id]);
    }

    const completeBrokenJson = await runAgainstSocketServer((sock) => {
      sock.once("data", () => {
        const body = "{broken";
        sock.write(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${String(body.length)}\r\n\r\n${body}`,
        );
        sock.end();
      });
    });
    expect(completeBrokenJson).toEqual({
      ok: false,
      error: "malformed_response",
    });
  } finally {
    store.close();
  }
});

test("[criterion:SEARCH-5] excludes queued Standalone Highlights when their Project has a pending delete or removal while preserving non-deleted Project memberships", async () => {
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.setActiveSpaceOwner(spaceId, session.user.id);
  const projectA = "30000000-0000-4000-8000-0000000000a1";
  const projectB = "30000000-0000-4000-8000-0000000000b2";
  const hlA = "40000000-0000-4000-8000-0000000000a1";
  const hlBRemoved = "40000000-0000-4000-8000-0000000000b2";
  const hlAB = "40000000-0000-4000-8000-0000000000ab";
  try {
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [
        {
          id: projectA,
          spaceId,
          name: "Project Alpha",
          descriptionMarkdown: "",
          status: "active",
          learningPaused: false,
          syncSeq: 1,
          updatedAt: "2026-12-15T10:00:00.000Z",
          deletedAt: null,
        },
        {
          id: projectB,
          spaceId,
          name: "Project Beta",
          descriptionMarkdown: "",
          status: "active",
          learningPaused: false,
          syncSeq: 1,
          updatedAt: "2026-12-15T10:00:00.000Z",
          deletedAt: null,
        },
      ],
      projectItems: [],
    });

    store.enqueueSyncOp(
      {
        clientOpId: hlA,
        kind: "highlight.standalone.create",
        text: "Quantum lattice passage alpha",
        projectId: projectA,
      },
      { spaceId, createdAtIso: "2026-12-15T10:01:00.000Z" },
    );

    const controller = createMobileSearchController({
      getStore: () => store,
      apiBaseUrl: "https://api.example.test",
    });

    const beforeDelete = await controller.search({
      session,
      offline: true,
      query: "Quantum",
      projectIds: [projectA],
    });
    expect(beforeDelete.ok).toBe(true);
    if (beforeDelete.ok) {
      expect(beforeDelete.value.hits.map((hit) => hit.id)).toEqual([hlA]);
    }

    store.enqueueSyncOp(
      {
        clientOpId: "50000000-0000-4000-8000-000000000001",
        kind: "project.delete",
        id: projectA,
      },
      { spaceId, createdAtIso: "2026-12-15T10:02:00.000Z" },
    );

    const afterDelete = await controller.search({
      session,
      offline: true,
      query: "Quantum",
      projectIds: [projectA],
    });
    expect(afterDelete.ok).toBe(true);
    if (afterDelete.ok) {
      expect(afterDelete.value.hits).toEqual([]);
    }

    store.enqueueSyncOp(
      {
        clientOpId: hlBRemoved,
        kind: "highlight.standalone.create",
        text: "Quantum removed passage beta",
        projectId: projectB,
      },
      { spaceId, createdAtIso: "2026-12-15T10:03:00.000Z" },
    );
    store.enqueueSyncOp(
      {
        clientOpId: "50000000-0000-4000-8000-000000000002",
        kind: "project.items.remove",
        projectId: projectB,
        items: [{ kind: "highlight", highlightId: hlBRemoved }],
      },
      { spaceId, createdAtIso: "2026-12-15T10:04:00.000Z" },
    );

    const afterRemove = await controller.search({
      session,
      offline: true,
      query: "Quantum",
      projectIds: [projectB],
    });
    expect(afterRemove.ok).toBe(true);
    if (afterRemove.ok) {
      expect(afterRemove.value.hits).toEqual([]);
    }

    store.enqueueSyncOp(
      {
        clientOpId: hlAB,
        kind: "highlight.standalone.create",
        text: "Quantum surviving dual passage",
        projectId: projectA,
      },
      { spaceId, createdAtIso: "2026-12-15T10:05:00.000Z" },
    );
    store.enqueueSyncOp(
      {
        clientOpId: "50000000-0000-4000-8000-000000000003",
        kind: "project.items.add",
        projectId: projectB,
        items: [{ kind: "highlight", highlightId: hlAB }],
      },
      { spaceId, createdAtIso: "2026-12-15T10:06:00.000Z" },
    );

    const dualInDeletedOnly = await controller.search({
      session,
      offline: true,
      query: "Quantum",
      projectIds: [projectA],
    });
    expect(dualInDeletedOnly.ok).toBe(true);
    if (dualInDeletedOnly.ok) {
      expect(dualInDeletedOnly.value.hits).toEqual([]);
    }

    const dualInBoth = await controller.search({
      session,
      offline: true,
      query: "Quantum",
      projectIds: [projectA, projectB],
    });
    expect(dualInBoth.ok).toBe(true);
    if (dualInBoth.ok) {
      expect(dualInBoth.value.hits.map((hit) => hit.id)).toEqual([hlAB]);
    }
  } finally {
    store.close();
  }
});

test("[criterion:SEARCH-5] excludes queued Standalone Highlights and stale online hits for Projects tombstoned by sync delta while keeping unfiltered and live-Project matches", async () => {
  const projectA = "20000000-0000-4000-8000-000000000071";
  const projectB = "20000000-0000-4000-8000-000000000072";
  const hlA = "30000000-0000-4000-8000-000000000071";
  const remoteDocB = "40000000-0000-4000-8000-000000000072";

  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  try {
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, session.user.id);
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [
        {
          id: projectA,
          spaceId,
          name: "Project Alpha",
          descriptionMarkdown: "",
          status: "active",
          learningPaused: false,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: "2026-12-15T10:00:00.000Z",
          deletedAt: null,
        },
        {
          id: projectB,
          spaceId,
          name: "Project Beta",
          descriptionMarkdown: "",
          status: "active",
          learningPaused: false,
          syncSeq: 1,
          syncXid: 1,
          updatedAt: "2026-12-15T10:00:00.000Z",
          deletedAt: null,
        },
      ],
      projectItems: [],
    });

    store.enqueueSyncOp(
      {
        clientOpId: hlA,
        kind: "highlight.standalone.create",
        text: "Iridescent passage captured offline",
        projectId: projectA,
      },
      { spaceId, createdAtIso: "2026-12-15T10:01:00.000Z" },
    );

    const controller = createMobileSearchController({
      getStore: () => store,
      apiBaseUrl: "https://api.example.test",
      fetchFn: async (input) => {
        const url = new URL(input);
        const requestedProjects = url.searchParams.get("projectIds") ?? "";
        const hits: LibrarySearchHit[] =
          requestedProjects === projectB
            ? [
                {
                  kind: "document",
                  id: remoteDocB,
                  title: "Iridescent Beta Essay",
                  snippet: "Iridescent server match in Beta",
                  snippetMasked: false,
                  sources: ["fts"],
                  score: 1,
                  matchedIn: ["title"],
                  appUrl: "https://other.example",
                  citation: buildDocumentCitation(
                    { documentId: remoteDocB, projectIds: [projectB] },
                    new Set(),
                  ),
                },
              ]
            : [
                {
                  kind: "document",
                  id: "40000000-0000-4000-8000-000000000071",
                  title: "Stale Alpha Essay",
                  snippet: "Iridescent stale match in Alpha",
                  snippetMasked: false,
                  sources: ["fts"],
                  score: 1,
                  matchedIn: ["title"],
                  appUrl: "https://other.example",
                  citation: buildDocumentCitation(
                    {
                      documentId: "40000000-0000-4000-8000-000000000071",
                      projectIds: [projectA],
                    },
                    new Set(),
                  ),
                },
              ];
        return response(hits, null, "Iridescent");
      },
    });

    const beforeSyncDelete = await controller.search({
      session,
      offline: true,
      query: "Iridescent",
      projectIds: [projectA],
    });
    expect(beforeSyncDelete.ok).toBe(true);
    if (beforeSyncDelete.ok) {
      expect(beforeSyncDelete.value.hits.map((hit) => hit.id)).toEqual([hlA]);
    }

    store.applyDelta({
      cursorXid: 2,
      cursorSeq: 2,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [
        {
          id: projectA,
          spaceId,
          name: "Project Alpha",
          descriptionMarkdown: "",
          status: "active",
          learningPaused: false,
          syncSeq: 2,
          syncXid: 2,
          updatedAt: "2026-12-15T10:05:00.000Z",
          deletedAt: "2026-12-15T10:05:00.000Z",
        },
      ],
      projectItems: [],
    });

    const afterSyncDelete = await controller.search({
      session,
      offline: true,
      query: "Iridescent",
      projectIds: [projectA],
    });
    expect(afterSyncDelete.ok).toBe(true);
    if (afterSyncDelete.ok) {
      expect(afterSyncDelete.value.hits).toEqual([]);
    }

    const unfilteredOffline = await controller.search({
      session,
      offline: true,
      query: "Iridescent",
    });
    expect(unfilteredOffline.ok).toBe(true);
    if (unfilteredOffline.ok) {
      expect(unfilteredOffline.value.hits.map((hit) => hit.id)).toEqual([hlA]);
    }

    const onlineDeletedProject = await controller.search({
      session,
      offline: false,
      query: "Iridescent",
      projectIds: [projectA],
    });
    expect(onlineDeletedProject.ok).toBe(true);
    if (onlineDeletedProject.ok) {
      expect(onlineDeletedProject.value.hits).toEqual([]);
    }

    const onlineLiveProject = await controller.search({
      session,
      offline: false,
      query: "Iridescent",
      projectIds: [projectB],
    });
    expect(onlineLiveProject.ok).toBe(true);
    if (onlineLiveProject.ok) {
      expect(onlineLiveProject.value.hits.map((hit) => hit.id)).toEqual([
        remoteDocB,
      ]);
    }

    store.enqueueSyncOp(
      {
        clientOpId: "50000000-0000-4000-8000-000000000073",
        kind: "project.items.add",
        projectId: projectB,
        items: [{ kind: "highlight", highlightId: hlA }],
      },
      { spaceId, createdAtIso: "2026-12-15T10:06:00.000Z" },
    );

    const dualAfterSyncDelete = await controller.search({
      session,
      offline: true,
      query: "Iridescent",
      projectIds: [projectA, projectB],
    });
    expect(dualAfterSyncDelete.ok).toBe(true);
    if (dualAfterSyncDelete.ok) {
      expect(dualAfterSyncDelete.value.hits.map((hit) => hit.id)).toEqual([
        hlA,
      ]);
    }
  } finally {
    store.close();
  }
});

test("[criterion:SEARCH-1] [criterion:SEARCH-5] online and offline Search find queued Highlights during startup media sweep and active media write lock", async () => {
  const hlId = "30000000-0000-4000-8000-000000000081";
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  try {
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, session.user.id);
    store.enqueueSyncOp(
      {
        clientOpId: hlId,
        kind: "highlight.standalone.create",
        text: "Iridescent passage queued offline",
      },
      { spaceId, createdAtIso: "2026-12-15T12:30:00.000Z" },
    );

    let remoteRequests = 0;
    const controller = createMobileSearchController({
      getStore: () => store,
      apiBaseUrl: "https://api.example.test",
      fetchFn: async () => {
        remoteRequests += 1;
        return response([], null, "Iridescent");
      },
    });

    const sweepGate: { entered?: () => void; release?: () => void } = {};
    const sweepEntered = new Promise<void>((resolve) => {
      sweepGate.entered = resolve;
    });
    const sweepPending = new Promise<void>((resolve) => {
      sweepGate.release = resolve;
    });
    const sweepBackend: MobileMediaFileBackend = {
      ensureSpaceMediaDir: async () => {},
      mediaFilePath: () => "/cache/noop.png",
      fileExists: async () => false,
      readFileBytes: async () => null,
      downloadToPath: async () => {},
      deleteFileIfExists: async () => {},
      purgeAllMedia: async () => {},
      sweepLeftoverMedia: async () => {
        sweepGate.entered?.();
        await sweepPending;
        return [];
      },
    };
    const recovery = recoverMediaStorageOnStartup({
      getStore: () => store,
      fileBackend: sweepBackend,
    });
    await sweepEntered;

    const onlineDuringSweep = await controller.search({
      session,
      offline: false,
      query: "Iridescent",
    });
    expect(onlineDuringSweep.ok).toBe(true);
    if (onlineDuringSweep.ok) {
      expect(onlineDuringSweep.value.hits.map((hit) => hit.id)).toEqual([hlId]);
    }
    expect(remoteRequests).toBe(1);

    const offlineDuringSweep = await controller.search({
      session,
      offline: true,
      query: "Iridescent",
    });
    expect(offlineDuringSweep.ok).toBe(true);
    if (offlineDuringSweep.ok) {
      expect(offlineDuringSweep.value.hits.map((hit) => hit.id)).toEqual([
        hlId,
      ]);
    }

    sweepGate.release?.();
    await recovery;

    const writeLockGate: { entered?: () => void; release?: () => void } = {};
    const writeLockEntered = new Promise<void>((resolve) => {
      writeLockGate.entered = resolve;
    });
    const writeLockPending = new Promise<void>((resolve) => {
      writeLockGate.release = resolve;
    });
    const heldWriteLock = store.withMediaWriteLock(async () => {
      writeLockGate.entered?.();
      await writeLockPending;
      throw new Error("Simulated write-lock rollback");
    });
    await writeLockEntered;

    const onlineDuringWriteLock = await controller.search({
      session,
      offline: false,
      query: "Iridescent",
    });
    expect(onlineDuringWriteLock.ok).toBe(true);
    if (onlineDuringWriteLock.ok) {
      expect(onlineDuringWriteLock.value.hits.map((hit) => hit.id)).toEqual([
        hlId,
      ]);
    }
    expect(remoteRequests).toBe(2);

    const offlineDuringWriteLock = await controller.search({
      session,
      offline: true,
      query: "Iridescent",
    });
    expect(offlineDuringWriteLock.ok).toBe(true);
    if (offlineDuringWriteLock.ok) {
      expect(offlineDuringWriteLock.value.hits.map((hit) => hit.id)).toEqual([
        hlId,
      ]);
    }

    writeLockGate.release?.();
    await expect(heldWriteLock).rejects.toThrow(
      "Simulated write-lock rollback",
    );

    const afterRollback = await controller.search({
      session,
      offline: true,
      query: "Iridescent",
    });
    expect(afterRollback.ok).toBe(true);
    if (afterRollback.ok) {
      expect(afterRollback.value.hits.map((hit) => hit.id)).toEqual([hlId]);
    }
  } finally {
    store.close();
  }
});
