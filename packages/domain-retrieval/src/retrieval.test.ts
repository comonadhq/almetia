import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  bootSpaceDb,
  chunks,
  documents,
  notes,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { makeSpaceDbLayer } from "@almetia/runtime";
import { Effect } from "effect";
import { capPerDocument, mmrDiversify } from "./diversify";
import { reciprocalRankFusion } from "./rrf";
import { hybridSearch } from "./search";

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
      { source: "fts", ids: ["a", "b", "c"] },
      { source: "vector", ids: ["c", "b", "d"] },
    ]);
    // b is rank 2 in both (2/62), c is rank 3 + rank 1 (1/63 + 1/61 ≈ 0.032266 vs 0.032258)
    expect(fused[0]?.id).toBe("c");
    expect(fused[1]?.id).toBe("b");
    expect(fused[0]?.contributions).toEqual([
      { source: "fts", rank: 3 },
      { source: "vector", rank: 1 },
    ]);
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
            slug: "metis-synthesis-note",
            bodyMarkdown: "Metis links adaptive judgment to practical craft.",
          })
          .returning({ id: notes.id });

        if (
          evergreenDoc === undefined ||
          inboxDoc === undefined ||
          evergreenNote === undefined
        ) {
          throw new Error("Failed to seed test records");
        }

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

  test("excludes none inbox Documents by default, includes them under scope=all, and enforces Space RLS", async () => {
    const layer = makeSpaceDbLayer(spaceDb);
    const queryEmbedding = unitVector(0);

    const evergreenRes = await Effect.runPromise(
      Effect.provide(
        hybridSearch({
          userId: USER_1,
          spaceId: space1Id,
          query: "metis",
          queryEmbedding,
          scope: "evergreen",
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
        hybridSearch({
          userId: USER_1,
          spaceId: space1Id,
          query: "metis",
          queryEmbedding,
          scope: "all",
        }),
        layer,
      ),
    );
    expect(allRes.hits.length).toBe(3);
    expect(
      allRes.hits.some((h) => h.title === "Unread Inbox Metis Article"),
    ).toBe(true);

    // Cross-Space isolation: User 2 sees 0 results
    const otherSpaceRes = await Effect.runPromise(
      Effect.provide(
        hybridSearch({
          userId: USER_2,
          spaceId: space2Id,
          query: "metis",
          queryEmbedding,
          scope: "all",
        }),
        layer,
      ),
    );
    expect(otherSpaceRes.hits).toEqual([]);
  });
});
