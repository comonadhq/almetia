import { expect, test } from "bun:test";
import {
  createLocalSpaceStore,
  openAutoSqlite,
  type SyncDeltaPayload,
  LOCAL_SQLITE_DDL,
} from "./index";

const spaceId = "reading";
const updatedAt = "2026-12-14T12:00:00Z";
const revision = { spaceId, updatedAt, syncSeq: 1, deletedAt: null };
const doc = {
  ...revision,
  id: "book",
  title: "Atlas",
  author: "Homer",
  canonicalUrl: "https://ithaca.test",
  kind: "book",
  readingStatus: "archived",
  brainStatus: "reference",
  fetchStatus: "ready",
  readingProgress: 1,
};
const snapshot = {
  ...revision,
  documentId: doc.id,
  id: "a",
  markdownContent: "earlier",
  capturedAt: updatedAt,
  extractedWith: "test",
  contentHash: "hash",
};
const highlight = {
  ...revision,
  id: "passage",
  documentId: doc.id,
  text: "Atlas",
  note: "voyage",
  color: null,
  locationStart: null,
  contentHash: "hash",
  attributedTo: "Odysseus",
};
const note = {
  ...revision,
  id: "draft",
  title: "Atlas",
  slug: "draft",
  bodyMarkdown: "Sirens",
};
const page = {
  cursorSeq: 1,
  hasMore: false,
  documents: [doc],
  highlights: [highlight],
  notes: [note],
  snapshots: [snapshot],
  recallCards: [],
} satisfies SyncDeltaPayload;

test("Reader, eviction and search agree on tied Snapshots and retain metadata [criterion:SEARCH-4] [control:reading-s1-index] [prop:reading-s1-index]", async () => {
  const driver = await openAutoSqlite(":memory:");
  const store = createLocalSpaceStore(driver);
  store.initSchema();
  store.applyDelta(page);
  store.upsertDocumentSnapshot({
    ...snapshot,
    id: "z",
    markdownContent: "[later](https://hidden.test)",
  });
  expect(store.getLatestSnapshot(doc.id)?.id).toBe("z");
  const hits = (query: string) => store.searchLocalLibrary({ spaceId, query });
  expect(hits("later").map((hit) => hit.id)).toEqual([doc.id]);
  expect(hits("hidden")).toEqual([]);
  expect(hits("earlier")).toEqual([]);
  expect(store.evictSnapshotsToCap({ maxBytes: 1 }).evictedDocumentIds).toEqual(
    [doc.id],
  );
  expect(driver.all("select snapshot_id from evicted_snapshots")).toEqual([
    { snapshot_id: "z" },
  ]);
  const results = () =>
    ["later", "earlier", "Atlas", "Homer", "ithaca", "voyage", "Sirens"].map(
      hits,
    );
  const before = results();
  expect(before.map((rows) => rows.length)).toEqual([0, 0, 3, 1, 1, 1, 1]);
  store.rebuildSearchIndex();
  expect(results()).toEqual(before);
  store.close();
});

test("quotes syntax, keeps percent and underscore literal and escapes snippet HTML [criterion:SEARCH-3] [control:reading-s1-literals]", async () => {
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.applyDelta({
    ...page,
    notes: [
      {
        ...note,
        bodyMarkdown:
          "<img> save 100% today & flag a_b AND OR NOT NEAR </mark>",
      },
      {
        ...note,
        id: "other",
        bodyMarkdown: "save 100 today, save 1000 today, flag axb a-b",
      },
    ],
  });
  const hits = (query: string) => store.searchLocalLibrary({ spaceId, query });
  for (const query of ["", "  ", "???", "---", "...", "%_", '"*^:()-'])
    expect(hits(query)).toEqual([]);
  for (const query of [
    "100%",
    "a_b",
    "AND",
    "OR",
    "NOT",
    "NEAR",
    '"a_b*^:()-',
  ]) {
    expect(hits(query).map((hit) => hit.id)).toEqual([note.id]);
  }
  expect(hits("100%")[0]?.snippet).toContain(
    "&lt;img&gt; save <mark>100%</mark> today &amp;",
  );
  expect(hits("a_b")[0]?.snippet).toContain("&lt;/mark&gt;");
  store.close();
});

test("filters live Space and Project hits before paging and drops deleted parents [criterion:SEARCH-4] [control:reading-s1-scope]", async () => {
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.applyDelta({
    ...page,
    documents: [
      doc,
      { ...doc, id: "foreign", spaceId: "other" },
      { ...doc, id: "discard", readingStatus: "discarded" },
    ],
    projects: [
      {
        ...revision,
        id: "group",
        name: "Travel",
        descriptionMarkdown: "",
        status: "active",
      },
    ],
    projectItems: [
      {
        ...revision,
        id: "item",
        projectId: "group",
        documentId: doc.id,
        highlightId: null,
        noteId: null,
      },
    ],
  });
  const query = { spaceId, query: "Atlas" };
  const hits = store.searchLocalLibrary(query);
  expect(hits.map((hit) => hit.id).sort()).toEqual([
    "book",
    "draft",
    "passage",
  ]);
  expect(
    store
      .searchLocalLibrary({
        ...query,
        includeDiscarded: true,
        types: ["document"],
      })
      .map((hit) => hit.id)
      .sort(),
  ).toEqual(["book", "discard"]);
  expect(
    store.searchLocalLibrary({
      ...query,
      readingStatuses: ["inbox"],
      types: ["highlight"],
    }),
  ).toEqual([]);
  expect(
    store.searchLocalLibrary({ ...query, brainStatuses: ["none"] }),
  ).toEqual([]);
  expect(
    store
      .searchLocalLibrary({ ...query, projectIds: ["group"] })
      .map((hit) => hit.id)
      .sort(),
  ).toEqual(["book", "passage"]);
  expect(store.searchLocalLibrary({ ...query, limit: 1, offset: 1 })).toEqual(
    hits.slice(1, 2),
  );
  expect(
    store
      .searchLocalLibrary({ ...query, query: "Odysseus" })
      .map((hit) => hit.id),
  ).toEqual(["passage"]);
  store.applyDelta({
    ...page,
    documents: [{ ...doc, deletedAt: updatedAt, syncSeq: 2 }],
    highlights: [],
    snapshots: [],
  });
  expect(store.searchLocalLibrary(query).map((hit) => hit.id)).toEqual([
    "draft",
  ]);
  store.close();
});

test("failed cursor commit rolls back body, FTS and delta together before retry [criterion:SEARCH-4] [control:reading-s1-rollback]", async () => {
  const driver = await openAutoSqlite(":memory:");
  let fail = false;
  const store = createLocalSpaceStore({
    ...driver,
    run(sql, params) {
      driver.run(sql, params);
      if (fail && params?.[0] === "cursor_seq")
        throw new Error("cursor write failed");
    },
  });
  store.initSchema();
  store.applyDelta(page);
  const change = {
    ...page,
    cursorSeq: 2,
    snapshots: [{ ...snapshot, syncSeq: 2, markdownContent: "replacement" }],
  };
  fail = true;
  expect(() => store.applyDelta(change)).toThrow("cursor write failed");
  expect(store.getCursor()).toBe(1);
  expect(store.getLatestSnapshot(doc.id)?.markdown_content).toBe("earlier");
  const ids = (query: string) =>
    store.searchLocalLibrary({ spaceId, query }).map((hit) => hit.id);
  expect(ids("earlier")).toEqual([doc.id]);
  expect(ids("replacement")).toEqual([]);
  fail = false;
  store.applyDelta(change);
  expect(store.getCursor()).toBe(2);
  expect(ids("earlier")).toEqual([]);
  expect(ids("replacement")).toEqual([doc.id]);
  store.close();
});

test("backfills 500 Documents and a 2 MiB Snapshot once on upgrade [criterion:SEARCH-4] [control:reading-s1-backfill]", async () => {
  const driver = await openAutoSqlite(":memory:");
  driver.exec(LOCAL_SQLITE_DDL);
  driver.exec("drop table library_search_fts");
  driver.exec(`with recursive ids(n) as (select 1 union all select n+1 from ids where n < 500)
    insert into documents(id,space_id,kind,title,reading_status,brain_status,fetch_status,sync_seq,updated_at)
    select n,'reading','book','Atlas '||n,'later','none','ready',n,'today' from ids`);
  const body = "An ocean voyage across the world. "
    .repeat(62000)
    .slice(0, 2 ** 21);
  expect(body.length).toBe(2 ** 21);
  driver.run(
    `insert into document_snapshots(id,space_id,document_id,markdown_content,extracted_with,content_hash,byte_size,sync_seq,captured_at)
    values ('body','reading','1',?,'test','hash',?,501,'today')`,
    [body, body.length],
  );
  const store = createLocalSpaceStore(driver);
  const start = performance.now();
  store.initSchema();
  const duration = performance.now() - start;
  console.log("SQLite library backfill (ms)", duration);
  expect(duration).toBeLessThan(1500);
  expect(
    store.searchLocalLibrary({ spaceId, query: "Atlas", limit: 500 }),
  ).toHaveLength(500);
  expect(
    store.searchLocalLibrary({ spaceId, query: "ocean" }).map((hit) => hit.id),
  ).toEqual(["1"]);
  const writes = () => driver.all("select total_changes() as writes");
  const before = writes();
  store.initSchema();
  expect(writes()).toEqual(before);
  store.close();
});

test("acknowledged creates and edits replace stale search terms [criterion:SEARCH-4] [control:reading-s1-acks]", async () => {
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.applyDelta(page);
  const ack = { spaceId, outboxId: "op", acknowledgedAtIso: updatedAt };
  store.acknowledgeCreatedHighlightOutboxItem({
    ...highlight,
    ...ack,
    entityId: "created",
    text: "Cyclops",
    note: null,
    anchorJson: null,
    syncXid: 1,
  });
  store.acknowledgeEntityOutboxItem({
    ...ack,
    target: { kind: "note", slug: "home" },
    serverRecord: {
      id: "home",
      title: "Penelope",
      bodyMarkdown: "Ithaca",
      syncSeq: 1,
    },
  });
  const hits = (query: string) =>
    store.searchLocalLibrary({ spaceId, query }).map((hit) => hit.id);
  expect(hits("Cyclops")).toEqual(["created"]);
  expect(hits("Penelope")).toEqual(["home"]);
  store.acknowledgeEntityOutboxItem({
    ...ack,
    target: { kind: "document", id: doc.id },
    serverRecord: { title: "Odyssey", syncSeq: 2 },
  });
  store.acknowledgeEntityOutboxItem({
    ...ack,
    target: { kind: "highlight", id: highlight.id },
    serverRecord: { text: "Odyssey", syncSeq: 2 },
  });
  store.acknowledgeEntityOutboxItem({
    ...ack,
    target: { kind: "note", id: note.id, slug: note.slug },
    serverRecord: { title: "Odyssey", syncSeq: 2 },
  });
  expect(hits("Atlas")).toEqual([]);
  expect(hits("Odyssey").sort()).toEqual(["book", "draft", "passage"]);
  store.close();
});

test("snippets mark the full token even after an earlier substring or a diacritic [criterion:SEARCH-3] [control:reading-s1-snippet]", async () => {
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.applyDelta({
    ...page,
    notes: [
      {
        ...note,
        bodyMarkdown: "TeaHouse " + "filler ".repeat(100) + "Café tea",
      },
    ],
  });
  for (const query of ["tea", "cafe"]) {
    expect(store.searchLocalLibrary({ spaceId, query })[0]?.snippet).toContain(
      query === "tea" ? "<mark>tea</mark>" : "<mark>Café</mark>",
    );
  }
  store.close();
});

test("treats Standalone Highlights and Notes as evergreen under brainStatuses filters [criterion:SEARCH-4] [control:reading-s1-brain-filter]", async () => {
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.applyDelta({
    ...page,
    documents: [{ ...doc, brainStatus: "none", title: "Solstice" }],
    highlights: [
      {
        ...highlight,
        id: "standalone-solstice",
        documentId: null,
        text: "Solstice standalone",
        attributedWork: "Field Notes",
      },
    ],
    notes: [{ ...note, id: "note-solstice", title: "Solstice note" }],
  });
  expect(
    store
      .searchLocalLibrary({
        spaceId,
        query: "Solstice",
        brainStatuses: ["none"],
      })
      .map((hit) => hit.id),
  ).toEqual([doc.id]);
  expect(
    store
      .searchLocalLibrary({
        spaceId,
        query: "Solstice",
        brainStatuses: ["evergreen"],
      })
      .map((hit) => hit.id)
      .sort(),
  ).toEqual(["note-solstice", "standalone-solstice"]);
  store.close();
});
