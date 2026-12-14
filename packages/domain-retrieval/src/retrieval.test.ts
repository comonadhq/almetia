import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  bootSpaceDb,
  chunks,
  documents,
  documentSnapshots,
  notes,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { AiService, FakeAiLayer } from "@almetia/domain-ai";
import { makeSpaceDbLayer } from "@almetia/runtime";
import type { ApiScope } from "@almetia/schemas";
import { Effect, Layer } from "effect";
import { capPerDocument, mmrDiversify } from "./diversify";
import { searchLibrary } from "./library-search";
import {
  assignCompetitionRanks,
  compareFusedRows,
  mergeFusedRows,
  type RankedList,
  reciprocalRankFusion,
} from "./rrf";
import { RawSignalScoreSchema } from "./sql-score";

const ALL_READ_SCOPES: readonly ApiScope[] = [
  "documents:read",
  "highlights:read",
  "brain:read",
  "source:read",
  "projects:read",
];

function searchLayer(spaceDb: SpaceDb, embedding: readonly number[]) {
  const aiLayer = Layer.effect(
    AiService,
    Effect.map(AiService, (base) => ({
      ...base,
      embedTexts: (texts: readonly string[]) =>
        Effect.succeed(texts.map(() => [...embedding])),
    })),
  ).pipe(Layer.provide(FakeAiLayer));
  return Layer.merge(makeSpaceDbLayer(spaceDb), aiLayer);
}

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_1 = "e1111111-1111-4111-8111-111111111111";
const USER_2 = "e2222222-2222-4222-8222-222222222222";

function unitVector(hotIndex: number): number[] {
  return Array.from({ length: 1536 }, (_, i) => (i === hotIndex ? 1 : 0));
}

describe("@almetia/domain-retrieval pure ranking", () => {
  test("fuses FTS and vector lists with RRF so dual-signal hits outrank single-signal hits", () => {
    const fused = reciprocalRankFusion([
      {
        source: "fts",
        direction: "desc",
        items: [
          { id: "a", score: 0.9 },
          { id: "b", score: 0.5 },
          { id: "c", score: 0.1 },
        ],
      },
      {
        source: "vector",
        direction: "asc",
        items: [
          { id: "c", score: 0.1 },
          { id: "b", score: 0.4 },
          { id: "d", score: 0.8 },
        ],
      },
    ]);
    expect(fused[0]?.id).toBe("c");
    expect(fused[1]?.id).toBe("b");
    expect(fused[0]?.contributions).toEqual([
      { source: "fts", rank: 3 },
      { source: "vector", rank: 1 },
    ]);
  });

  test("assigns competition ranks across score ties and stays invariant to tied input order [criterion:BUG-172-1] [control:rrf-competition-rank]", () => {
    expect(
      assignCompetitionRanks(
        [
          { id: "note", score: 0.1 },
          { id: "doc", score: 0.1 },
          { id: "tail", score: 0.05 },
          { id: "unscored", score: null },
        ],
        "desc",
      ),
    ).toEqual([
      { id: "doc", rank: 1 },
      { id: "note", rank: 1 },
      { id: "tail", rank: 3 },
      { id: "unscored", rank: 4 },
    ]);

    expect(
      assignCompetitionRanks(
        [
          { id: "dup", score: 1 },
          { id: "dup", score: 0 },
          { id: "mid", score: 0.5 },
          { id: "zero-vec", score: Number.NaN },
        ],
        "asc",
      ),
    ).toEqual([
      { id: "dup", rank: 1 },
      { id: "mid", rank: 2 },
      { id: "zero-vec", rank: 3 },
    ]);

    const ftsNoteFirst: RankedList = {
      source: "fts",
      direction: "desc",
      items: [
        { id: "note", score: 0.1 },
        { id: "doc", score: 0.1 },
      ],
    };
    const ftsDocFirst: RankedList = {
      source: "fts",
      direction: "desc",
      items: [
        { id: "doc", score: 0.1 },
        { id: "note", score: 0.1 },
      ],
    };
    const vectorList: RankedList = {
      source: "vector",
      direction: "asc",
      items: [
        { id: "doc", score: 0 },
        { id: "note", score: 1 },
      ],
    };

    const noteFirstFused = reciprocalRankFusion([ftsNoteFirst, vectorList]);
    const docFirstFused = reciprocalRankFusion([ftsDocFirst, vectorList]);

    expect(noteFirstFused).toEqual(docFirstFused);
    expect(noteFirstFused.map((r) => r.id)).toEqual(["doc", "note"]);
    expect(noteFirstFused[0]?.score).toBe(2 / 61);
    expect(noteFirstFused[1]?.score).toBe(1 / 61 + 1 / 62);
    expect(noteFirstFused[0]?.contributions).toEqual([
      { source: "fts", rank: 1 },
      { source: "vector", rank: 1 },
    ]);
    expect(noteFirstFused[1]?.contributions).toEqual([
      { source: "fts", rank: 1 },
      { source: "vector", rank: 2 },
    ]);
  });

  test("satisfies identity, list commutativity, and total-order comparator laws [criterion:BUG-172-1] [control:rrf-algebraic-laws]", () => {
    const ftsList: RankedList = {
      source: "fts",
      direction: "desc",
      items: [
        { id: "b", score: 0.2 },
        { id: "a", score: 0.2 },
        { id: "c", score: 0.1 },
      ],
    };
    const vecList: RankedList = {
      source: "vector",
      direction: "asc",
      items: [
        { id: "c", score: 0.1 },
        { id: "b", score: 0.4 },
        { id: "a", score: 0.4 },
      ],
    };
    const emptyList: RankedList = {
      source: "empty",
      direction: "desc",
      items: [],
    };

    expect(reciprocalRankFusion([])).toEqual([]);
    expect(reciprocalRankFusion([ftsList, emptyList])).toEqual(
      reciprocalRankFusion([ftsList]),
    );
    expect(reciprocalRankFusion([emptyList, ftsList])).toEqual(
      reciprocalRankFusion([ftsList]),
    );

    const ftsThenVec = reciprocalRankFusion([ftsList, vecList]);
    const vecThenFts = reciprocalRankFusion([vecList, ftsList]);
    expect(ftsThenVec).toEqual(vecThenFts);

    const thirdList: RankedList = {
      source: "boost",
      direction: "desc",
      items: [
        { id: "a", score: 2 },
        { id: "c", score: 1 },
      ],
    };
    const fusedFts = reciprocalRankFusion([ftsList]);
    const fusedVec = reciprocalRankFusion([vecList]);
    const fusedThird = reciprocalRankFusion([thirdList]);

    expect(mergeFusedRows([], fusedFts)).toEqual(fusedFts);
    expect(mergeFusedRows(fusedFts, [])).toEqual(fusedFts);
    expect(mergeFusedRows(fusedFts, fusedVec)).toEqual(
      mergeFusedRows(fusedVec, fusedFts),
    );

    const leftGrouped = mergeFusedRows(
      mergeFusedRows(fusedFts, fusedVec),
      fusedThird,
    );
    const rightGrouped = mergeFusedRows(
      fusedFts,
      mergeFusedRows(fusedVec, fusedThird),
    );
    expect(leftGrouped).toEqual(rightGrouped);
    expect(leftGrouped).toEqual(
      reciprocalRankFusion([ftsList, vecList, thirdList]),
    );
    expect(reciprocalRankFusion([thirdList, vecList, ftsList])).toEqual(
      leftGrouped,
    );

    for (const a of ftsThenVec) {
      expect(compareFusedRows(a, a)).toBe(0);
      for (const b of ftsThenVec) {
        expect(compareFusedRows(a, b) + compareFusedRows(b, a)).toBe(0);
        for (const c of ftsThenVec) {
          if (compareFusedRows(a, b) <= 0 && compareFusedRows(b, c) <= 0) {
            expect(compareFusedRows(a, c)).toBeLessThanOrEqual(0);
          }
        }
      }
    }
  });

  test("maintains a strict total order in compareFusedRows across NaN, Infinity, and signed zero", () => {
    const rows = [
      { id: "nan-b", score: Number.NaN, contributions: [] },
      { id: "nan-a", score: Number.NaN, contributions: [] },
      { id: "inf", score: Number.POSITIVE_INFINITY, contributions: [] },
      { id: "neg-inf", score: Number.NEGATIVE_INFINITY, contributions: [] },
      { id: "neg-zero", score: -0, contributions: [] },
      { id: "pos-zero", score: 0, contributions: [] },
      { id: "finite", score: 0.5, contributions: [] },
    ];

    for (const a of rows) {
      expect(compareFusedRows(a, a)).toBe(0);
      for (const b of rows) {
        expect(compareFusedRows(a, b) + compareFusedRows(b, a)).toBe(0);
        for (const c of rows) {
          if (compareFusedRows(a, b) <= 0 && compareFusedRows(b, c) <= 0) {
            expect(compareFusedRows(a, c)).toBeLessThanOrEqual(0);
          }
        }
      }
    }

    const sorted = [...rows].sort(compareFusedRows);
    expect(sorted.map((r) => r.id)).toEqual([
      "finite",
      "neg-zero",
      "pos-zero",
      "inf",
      "nan-a",
      "nan-b",
      "neg-inf",
    ]);
  });

  test("guards non-finite or negative k and non-finite limit options in reciprocalRankFusion", () => {
    const list: RankedList = {
      source: "fts",
      direction: "desc",
      items: [
        { id: "first", score: 0.9 },
        { id: "second", score: 0.2 },
      ],
    };

    const baseline = reciprocalRankFusion([list]);
    expect(reciprocalRankFusion([list], { k: Number.NaN })).toEqual(baseline);
    expect(reciprocalRankFusion([list], { k: -1 })).toEqual(baseline);
    expect(reciprocalRankFusion([list], { k: -10 })).toEqual(baseline);
    expect(
      reciprocalRankFusion([list], { k: Number.POSITIVE_INFINITY }),
    ).toEqual(baseline);
    expect(reciprocalRankFusion([list], { k: 0 }).map((r) => r.score)).toEqual([
      1, 0.5,
    ]);

    expect(reciprocalRankFusion([list], { limit: Number.NaN })).toEqual(
      baseline,
    );
    expect(
      reciprocalRankFusion([list], { limit: Number.POSITIVE_INFINITY }),
    ).toEqual(baseline);
    expect(
      reciprocalRankFusion([list], { limit: Number.NEGATIVE_INFINITY }),
    ).toEqual([]);
    expect(reciprocalRankFusion([list], { limit: -1 })).toEqual([]);
    expect(
      reciprocalRankFusion([list], { limit: 1.9 }).map((r) => r.id),
    ).toEqual(["first"]);
  });

  test("parses valid SQL scores and rejects corrupt or infinite score payloads", () => {
    expect(RawSignalScoreSchema.parse(null)).toBeNull();
    expect(RawSignalScoreSchema.parse(0)).toBe(0);
    expect(RawSignalScoreSchema.parse(0.1)).toBe(0.1);
    expect(RawSignalScoreSchema.parse("0.25")).toBe(0.25);
    expect(RawSignalScoreSchema.parse(" 1e-4 ")).toBe(1e-4);
    expect(RawSignalScoreSchema.parse("NaN")).toBeNull();
    expect(RawSignalScoreSchema.parse(Number.NaN)).toBeNull();

    expect(RawSignalScoreSchema.safeParse("").success).toBe(false);
    expect(RawSignalScoreSchema.safeParse("   ").success).toBe(false);
    expect(RawSignalScoreSchema.safeParse("corrupt").success).toBe(false);
    expect(RawSignalScoreSchema.safeParse("Infinity").success).toBe(false);
    expect(
      RawSignalScoreSchema.safeParse(Number.POSITIVE_INFINITY).success,
    ).toBe(false);
    expect(
      RawSignalScoreSchema.safeParse(Number.NEGATIVE_INFINITY).success,
    ).toBe(false);
  });

  test("caps chunks per Document and diversifies near-duplicate text with MMR", () => {
    const capped = capPerDocument(
      [
        { documentId: "doc-1", content: "one" },
        { documentId: "doc-1", content: "two" },
        { documentId: "doc-1", content: "three" },
        { documentId: "doc-2", content: "four" },
      ],
      2,
    );
    expect(capped.map((r) => r.content)).toEqual(["one", "two", "four"]);

    const diverse = mmrDiversify(
      [
        { content: "spaced repetition strengthens long term memory recall" },
        { content: "spaced repetition strengthens long term memory recall" },
        { content: "cunning metis guides adaptive strategy under uncertainty" },
      ],
      { lambda: 0.5, limit: 2 },
    );
    expect(diverse.map((r) => r.content)).toEqual([
      "spaced repetition strengthens long term memory recall",
      "cunning metis guides adaptive strategy under uncertainty",
    ]);
  });
});

describe("@almetia/domain-retrieval live Postgres hybrid FTS + pgvector search", () => {
  let spaceDb: SpaceDb;
  let space1Id = "";
  let space2Id = "";

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_1}, 'retrieval-1@almetia.test'), (${USER_2}, 'retrieval-2@almetia.test')
      on conflict (id) do nothing
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id, ownerId: spaces.ownerId })
      .from(spaces);
    const s1 = rows.find((r) => r.ownerId === USER_1);
    const s2 = rows.find((r) => r.ownerId === USER_2);
    if (s1 === undefined || s2 === undefined) {
      throw new Error("Expected Spaces for test users");
    }
    space1Id = s1.id;
    space2Id = s2.id;

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_1, role: "authenticated" },
      async (tx) => {
        const [evergreenDoc] = await tx
          .insert(documents)
          .values({
            spaceId: space1Id,
            kind: "book",
            title: "The Odyssey of Metis",
            readingStatus: "archived",
            brainStatus: "evergreen",
            fetchStatus: "ready",
          })
          .returning({ id: documents.id });

        const [inboxDoc] = await tx
          .insert(documents)
          .values({
            spaceId: space1Id,
            kind: "web",
            title: "Unread Inbox Metis Article",
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
          })
          .returning({ id: documents.id });

        const [evergreenNote] = await tx
          .insert(notes)
          .values({
            spaceId: space1Id,
            title: "Metis Synthesis Note",
            slug: "synthesis-note",
            bodyMarkdown: "Links adaptive judgment to practical craft.",
          })
          .returning({ id: notes.id });

        if (
          evergreenDoc === undefined ||
          inboxDoc === undefined ||
          evergreenNote === undefined
        ) {
          throw new Error("Failed to seed test records");
        }

        await tx.insert(documentSnapshots).values([
          {
            spaceId: space1Id,
            documentId: evergreenDoc.id,
            markdownContent:
              "Metis is practical cunning intelligence forged through craft and navigation.",
            extractedWith: "test",
            contentHash: "ret-evergreen-snap",
          },
          {
            spaceId: space1Id,
            documentId: inboxDoc.id,
            markdownContent:
              "Unread inbox link mentioning metis intelligence that must stay hidden by default.",
            extractedWith: "test",
            contentHash: "ret-inbox-snap",
          },
        ]);

        await tx.insert(chunks).values([
          {
            spaceId: space1Id,
            documentId: evergreenDoc.id,
            chunkIndex: 0,
            content:
              "Metis is practical cunning intelligence forged through craft and navigation.",
            embedding: unitVector(0),
          },
          {
            spaceId: space1Id,
            documentId: inboxDoc.id,
            chunkIndex: 0,
            content:
              "Unread inbox link mentioning metis intelligence that must stay hidden by default.",
            embedding: unitVector(0),
          },
          {
            spaceId: space1Id,
            noteId: evergreenNote.id,
            chunkIndex: 0,
            content:
              "Evergreen note synthesizing metis and Odysseus navigation principles.",
            embedding: unitVector(1),
          },
        ]);
      },
    );
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id in (${USER_1}, ${USER_2})`;
    await spaceDb.close();
  });

  test("excludes none inbox Documents under brainStatuses=evergreen, includes them by default, and enforces Space RLS", async () => {
    const layer = searchLayer(spaceDb, unitVector(0));

    const evergreenRes = await Effect.runPromise(
      Effect.provide(
        searchLibrary({
          userId: USER_1,
          spaceId: space1Id,
          scopes: ALL_READ_SCOPES,
          query: "metis",
          brainStatuses: ["evergreen"],
        }),
        layer,
      ),
    );
    expect(evergreenRes.hits.length).toBe(2);
    expect(evergreenRes.hits[0]?.title).toBe("The Odyssey of Metis");
    expect([...(evergreenRes.hits[0]?.sources ?? [])].sort()).toEqual([
      "fts",
      "vector",
    ]);
    expect(
      evergreenRes.hits.some((h) => h.title === "Unread Inbox Metis Article"),
    ).toBe(false);

    const allRes = await Effect.runPromise(
      Effect.provide(
        searchLibrary({
          userId: USER_1,
          spaceId: space1Id,
          scopes: ALL_READ_SCOPES,
          query: "metis",
        }),
        layer,
      ),
    );
    expect(allRes.hits.length).toBe(3);
    expect(
      allRes.hits.some((h) => h.title === "Unread Inbox Metis Article"),
    ).toBe(true);

    const otherSpaceRes = await Effect.runPromise(
      Effect.provide(
        searchLibrary({
          userId: USER_2,
          spaceId: space2Id,
          scopes: ALL_READ_SCOPES,
          query: "metis",
        }),
        layer,
      ),
    );
    expect(otherSpaceRes.hits).toEqual([]);
  });

  test("ranks an exact vector Document above an Evergreen Note on an FTS tie regardless of insertion order [criterion:BUG-172-1] [control:hybrid-search-tie-order]", async () => {
    const tieUser = "e1720001-1720-4172-8172-172000000001";
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${tieUser}, 'retrieval-tie-172@almetia.test')
      on conflict (id) do nothing
    `;
    try {
      const rows = await spaceDb.db
        .select({ id: spaces.id, ownerId: spaces.ownerId })
        .from(spaces);
      const tieSpace = rows.find((r) => r.ownerId === tieUser);
      if (tieSpace === undefined) {
        throw new Error("Expected Space for tieUser");
      }

      await withSpaceTransaction(
        spaceDb,
        { userId: tieUser, role: "authenticated" },
        async (tx) => {
          const [evergreenNote] = await tx
            .insert(notes)
            .values({
              spaceId: tieSpace.id,
              title: "Metis Synthesis Note",
              slug: "synthesis-note-tie",
              bodyMarkdown: "Links adaptive judgment to practical craft.",
            })
            .returning({ id: notes.id });

          const [evergreenDoc] = await tx
            .insert(documents)
            .values({
              spaceId: tieSpace.id,
              kind: "book",
              title: "The Odyssey of Metis",
              readingStatus: "archived",
              brainStatus: "evergreen",
              fetchStatus: "ready",
            })
            .returning({ id: documents.id });

          const [strongFtsDoc] = await tx
            .insert(documents)
            .values({
              spaceId: tieSpace.id,
              kind: "book",
              title: "Astrolabe Guide and Astrolabe Manual",
              readingStatus: "archived",
              brainStatus: "evergreen",
              fetchStatus: "ready",
            })
            .returning({ id: documents.id });

          const [weakFtsNote] = await tx
            .insert(notes)
            .values({
              spaceId: tieSpace.id,
              title: "Single Astrolabe Note",
              slug: "single-instrument-note-tie",
              bodyMarkdown: "Instrument note with one occurrence.",
            })
            .returning({ id: notes.id });

          const [zeroVecNote] = await tx
            .insert(notes)
            .values({
              spaceId: tieSpace.id,
              title: "Zero Vector Metis Note",
              slug: "zero-vector-note-tie",
              bodyMarkdown: "Note with an unnormalized zero embedding vector.",
            })
            .returning({ id: notes.id });

          if (
            evergreenNote === undefined ||
            evergreenDoc === undefined ||
            strongFtsDoc === undefined ||
            weakFtsNote === undefined ||
            zeroVecNote === undefined
          ) {
            throw new Error("Failed to seed tie regression records");
          }

          await tx.insert(documentSnapshots).values([
            {
              spaceId: tieSpace.id,
              documentId: evergreenDoc.id,
              markdownContent:
                "Metis is practical cunning intelligence forged through craft and navigation.",
              extractedWith: "test",
              contentHash: "ret-tie-evergreen-snap",
            },
            {
              spaceId: tieSpace.id,
              documentId: strongFtsDoc.id,
              markdownContent:
                "Astrolabe calibration astrolabe guide astrolabe measurements.",
              extractedWith: "test",
              contentHash: "ret-tie-strong-snap",
            },
          ]);

          await tx.insert(chunks).values([
            {
              spaceId: tieSpace.id,
              noteId: evergreenNote.id,
              chunkIndex: 0,
              content:
                "Evergreen note synthesizing metis and Odysseus navigation principles.",
              embedding: unitVector(1),
            },
            {
              spaceId: tieSpace.id,
              documentId: evergreenDoc.id,
              chunkIndex: 0,
              content:
                "Metis is practical cunning intelligence forged through craft and navigation.",
              embedding: unitVector(0),
            },
            {
              spaceId: tieSpace.id,
              noteId: zeroVecNote.id,
              chunkIndex: 0,
              content:
                "Metis observation stored with an unnormalized zero vector.",
              embedding: Array.from({ length: 1536 }, () => 0),
            },
            {
              spaceId: tieSpace.id,
              noteId: weakFtsNote.id,
              chunkIndex: 0,
              content: "Astrolabe note referencing a single instrument term.",
              embedding: unitVector(2),
            },
            {
              spaceId: tieSpace.id,
              documentId: strongFtsDoc.id,
              chunkIndex: 0,
              content:
                "Astrolabe calibration astrolabe guide astrolabe measurements.",
              embedding: unitVector(2),
            },
          ]);
        },
      );

      const ftsTieRes = await Effect.runPromise(
        Effect.provide(
          searchLibrary({
            userId: tieUser,
            spaceId: tieSpace.id,
            scopes: ALL_READ_SCOPES,
            query: "metis",
            brainStatuses: ["evergreen"],
          }),
          searchLayer(spaceDb, unitVector(0)),
        ),
      );

      expect(ftsTieRes.hits.slice(0, 3).map((h) => h.title)).toEqual([
        "The Odyssey of Metis",
        "Metis Synthesis Note",
        "Zero Vector Metis Note",
      ]);
      expect(ftsTieRes.hits[0]?.score).toBeGreaterThan(
        ftsTieRes.hits[1]?.score ?? Number.POSITIVE_INFINITY,
      );
      expect(ftsTieRes.hits[1]?.score).toBeGreaterThan(
        ftsTieRes.hits[2]?.score ?? Number.POSITIVE_INFINITY,
      );

      const vecTieRes = await Effect.runPromise(
        Effect.provide(
          searchLibrary({
            userId: tieUser,
            spaceId: tieSpace.id,
            scopes: ALL_READ_SCOPES,
            query: "astrolabe",
            brainStatuses: ["evergreen"],
          }),
          searchLayer(spaceDb, unitVector(2)),
        ),
      );

      expect(vecTieRes.hits.slice(0, 2).map((h) => h.title)).toEqual([
        "Astrolabe Guide and Astrolabe Manual",
        "Single Astrolabe Note",
      ]);
      expect(vecTieRes.hits[0]?.score).toBeGreaterThan(
        vecTieRes.hits[1]?.score ?? Number.POSITIVE_INFINITY,
      );
    } finally {
      await spaceDb.client`delete from auth.users where id = ${tieUser}`;
    }
  });

  test("preserves exact winners when SQL candidate limits split 31-row FTS or vector ties across UUID orders [criterion:BUG-172-1] [control:hybrid-search-split-tie]", async () => {
    for (const [caseIndex, exactChunkId] of [
      "ffffffff-ffff-4fff-8fff-fffffffffff1",
      "00000000-0000-4000-8000-000000000001",
    ].entries()) {
      const splitUser = `e777777${caseIndex}-7777-4777-8777-777777777777`;
      await spaceDb.client`delete from auth.users where id = ${splitUser}`;
      await spaceDb.client`
        insert into auth.users (id, email)
        values (${splitUser}, ${`hybrid-split-${caseIndex}@almetia.test`})
      `;

      try {
        const ownedSpaces = await spaceDb.client<{ id: string }[]>`
          select id::text as id from public.spaces where owner_id = ${splitUser}::uuid
        `;
        const ownedSpace = ownedSpaces[0];
        if (ownedSpace === undefined) {
          throw new Error("Expected auto-created split-tie Space");
        }

        await withSpaceTransaction(
          spaceDb,
          { userId: splitUser, role: "authenticated" },
          async (tx) => {
            const [exactDoc] = await tx
              .insert(documents)
              .values({
                spaceId: ownedSpace.id,
                kind: "book",
                title: "Exact Sextant Manual",
                readingStatus: "archived",
                brainStatus: "evergreen",
                fetchStatus: "ready",
              })
              .returning({ id: documents.id });
            if (exactDoc === undefined) {
              throw new Error("Expected exact Document");
            }

            const decoyNotes = await tx
              .insert(notes)
              .values(
                Array.from({ length: 30 }, (_, idx) => ({
                  spaceId: ownedSpace.id,
                  title: `Sextant Decoy Note ${idx + 1}`,
                  slug: `decoy-note-a-${caseIndex}-${idx + 1}`,
                  bodyMarkdown: "Observation decoy note.",
                })),
              )
              .returning({ id: notes.id });

            await tx.insert(documentSnapshots).values({
              spaceId: ownedSpace.id,
              documentId: exactDoc.id,
              markdownContent: "Sextant calibration guide for clear skies.",
              extractedWith: "test",
              contentHash: `ret-split-exact-snap-${caseIndex}`,
            });

            await tx.insert(chunks).values([
              {
                id: exactChunkId,
                spaceId: ownedSpace.id,
                documentId: exactDoc.id,
                chunkIndex: 0,
                content: "Sextant calibration guide for clear skies.",
                embedding: unitVector(5),
              },
              ...decoyNotes.map((note, idx) => ({
                id: `5000000${caseIndex}-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
                spaceId: ownedSpace.id,
                noteId: note.id,
                chunkIndex: 0,
                content: "Sextant observation note for calm weather.",
                embedding: unitVector(6),
              })),
            ]);

            const [strongFtsDoc] = await tx
              .insert(documents)
              .values({
                spaceId: ownedSpace.id,
                kind: "book",
                title: "Chronometer Exact Chronometer Guide",
                readingStatus: "archived",
                brainStatus: "evergreen",
                fetchStatus: "ready",
              })
              .returning({ id: documents.id });
            if (strongFtsDoc === undefined) {
              throw new Error("Expected strong FTS Document");
            }

            const vecDecoys = await tx
              .insert(notes)
              .values(
                Array.from({ length: 30 }, (_, idx) => ({
                  spaceId: ownedSpace.id,
                  title: `Chronometer Decoy Note ${idx + 1}`,
                  slug: `decoy-note-b-${caseIndex}-${idx + 1}`,
                  bodyMarkdown: "Instrument decoy note.",
                })),
              )
              .returning({ id: notes.id });

            await tx.insert(documentSnapshots).values({
              spaceId: ownedSpace.id,
              documentId: strongFtsDoc.id,
              markdownContent:
                "Chronometer calibration chronometer log chronometer drift.",
              extractedWith: "test",
              contentHash: `ret-split-strong-snap-${caseIndex}`,
            });

            await tx.insert(chunks).values([
              {
                id: `ffffffff-ffff-4fff-8fff-fffffffffff${caseIndex + 3}`,
                spaceId: ownedSpace.id,
                documentId: strongFtsDoc.id,
                chunkIndex: 0,
                content:
                  "Chronometer calibration chronometer log chronometer drift.",
                embedding: unitVector(7),
              },
              ...vecDecoys.map((note, idx) => ({
                id: `6000000${caseIndex}-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
                spaceId: ownedSpace.id,
                noteId: note.id,
                chunkIndex: 0,
                content: "Chronometer note recorded once at noon.",
                embedding: unitVector(7),
              })),
            ]);
          },
        );

        const ftsSplitRes = await Effect.runPromise(
          Effect.provide(
            searchLibrary({
              userId: splitUser,
              spaceId: ownedSpace.id,
              scopes: ALL_READ_SCOPES,
              query: "sextant",
              brainStatuses: ["evergreen"],
              limit: 1,
            }),
            searchLayer(spaceDb, unitVector(5)),
          ),
        );
        expect(ftsSplitRes.hits[0]?.title).toBe("Exact Sextant Manual");
        expect(ftsSplitRes.hits[0]?.score).toBeCloseTo(2.5 / 61, 10);

        const vecSplitRes = await Effect.runPromise(
          Effect.provide(
            searchLibrary({
              userId: splitUser,
              spaceId: ownedSpace.id,
              scopes: ALL_READ_SCOPES,
              query: "chronometer",
              brainStatuses: ["evergreen"],
              limit: 1,
            }),
            searchLayer(spaceDb, unitVector(7)),
          ),
        );
        expect(vecSplitRes.hits[0]?.title).toBe(
          "Chronometer Exact Chronometer Guide",
        );
        expect(vecSplitRes.hits[0]?.score).toBeCloseTo(2.5 / 61, 10);
      } finally {
        await spaceDb.client`delete from auth.users where id = ${splitUser}`;
      }
    }
  });
});
