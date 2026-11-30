import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  bootSpaceDb,
  chunks,
  documents,
  highlights,
  notes,
  projectItems,
  projects,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { makeSpaceDbLayer } from "@almetia/runtime";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { hybridSearch } from "./search";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_1 = "e5551111-1111-4111-8111-111111111111";

function unitVector(hotIndex: number): number[] {
  return Array.from({ length: 1536 }, (_, i) => (i === hotIndex ? 1 : 0));
}

describe("hybridSearch projectId filter", () => {
  let spaceDb: SpaceDb;
  let spaceId = "";
  let projectAlphaId = "";
  let projectDeletedId = "";
  let memberDocId = "";
  let explicitHlId = "";
  let noteInsideId = "";
  let outsideDocId = "";

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_1}, 'search-proj@almetia.test')
      on conflict (id) do nothing
    `;
    const spaceRows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_1));
    const space = spaceRows[0];
    if (space === undefined) throw new Error("Expected Space");
    spaceId = space.id;

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_1, role: "authenticated" },
      async (tx) => {
        const [projAlpha] = await tx
          .insert(projects)
          .values({ spaceId, name: "Alpha Project" })
          .returning({ id: projects.id });
        const [projDeleted] = await tx
          .insert(projects)
          .values({
            spaceId,
            name: "Deleted Project",
            deletedAt: new Date(),
          })
          .returning({ id: projects.id });

        const [docIn] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "book",
            title: "Member Document",
            readingStatus: "archived",
            brainStatus: "evergreen",
          })
          .returning({ id: documents.id });
        const [docOut] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "book",
            title: "Outside Document",
            readingStatus: "archived",
            brainStatus: "evergreen",
          })
          .returning({ id: documents.id });
        const [docSoftDeleted] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "book",
            title: "Soft Deleted Member Document",
            readingStatus: "archived",
            brainStatus: "evergreen",
            deletedAt: new Date(),
          })
          .returning({ id: documents.id });

        if (
          projAlpha === undefined ||
          projDeleted === undefined ||
          docIn === undefined ||
          docOut === undefined ||
          docSoftDeleted === undefined
        ) {
          throw new Error("Expected seed projects and documents");
        }
        projectAlphaId = projAlpha.id;
        projectDeletedId = projDeleted.id;
        memberDocId = docIn.id;
        outsideDocId = docOut.id;

        const [hlInherited] = await tx
          .insert(highlights)
          .values({
            spaceId,
            documentId: docIn.id,
            text: "Astrolabe calibration inherited from member book",
            contentHash: "search-hl-inh",
          })
          .returning({ id: highlights.id });
        const [hlExplicit] = await tx
          .insert(highlights)
          .values({
            spaceId,
            documentId: docOut.id,
            text: "Astrolabe azimuth explicit highlight from outside book",
            contentHash: "search-hl-exp",
          })
          .returning({ id: highlights.id });
        const [hlTombstonedMembership] = await tx
          .insert(highlights)
          .values({
            spaceId,
            documentId: docOut.id,
            text: "Astrolabe tombstoned membership highlight",
            contentHash: "search-hl-tomb",
          })
          .returning({ id: highlights.id });
        const [noteIn] = await tx
          .insert(notes)
          .values({
            spaceId,
            title: "Astrolabe Note",
            slug: "astrolabe-note",
            bodyMarkdown: "Astrolabe note inside alpha project",
          })
          .returning({ id: notes.id });

        if (
          hlInherited === undefined ||
          hlExplicit === undefined ||
          hlTombstonedMembership === undefined ||
          noteIn === undefined
        ) {
          throw new Error("Expected seed highlights and note");
        }
        explicitHlId = hlExplicit.id;
        noteInsideId = noteIn.id;

        await tx.insert(projectItems).values([
          { spaceId, projectId: projAlpha.id, documentId: docIn.id },
          { spaceId, projectId: projAlpha.id, documentId: docSoftDeleted.id },
          { spaceId, projectId: projAlpha.id, highlightId: hlExplicit.id },
          {
            spaceId,
            projectId: projAlpha.id,
            highlightId: hlTombstonedMembership.id,
            deletedAt: new Date(),
          },
          { spaceId, projectId: projAlpha.id, noteId: noteIn.id },
          { spaceId, projectId: projDeleted.id, documentId: docOut.id },
        ]);

        await tx.insert(chunks).values([
          {
            spaceId,
            documentId: docIn.id,
            highlightId: hlInherited.id,
            chunkIndex: 0,
            content: "Astrolabe calibration inherited from member book",
            embedding: unitVector(0),
          },
          {
            spaceId,
            documentId: docOut.id,
            highlightId: hlExplicit.id,
            chunkIndex: 1,
            content: "Astrolabe azimuth explicit highlight from outside book",
            embedding: unitVector(0),
          },
          {
            spaceId,
            documentId: docOut.id,
            highlightId: hlTombstonedMembership.id,
            chunkIndex: 2,
            content: "Astrolabe tombstoned membership highlight",
            embedding: unitVector(0),
          },
          {
            spaceId,
            documentId: docOut.id,
            chunkIndex: 3,
            content: "Astrolabe chapter only in outside document",
            embedding: unitVector(0),
          },
          {
            spaceId,
            documentId: docSoftDeleted.id,
            chunkIndex: 4,
            content: "Astrolabe content inside soft-deleted document",
            embedding: unitVector(0),
          },
          {
            spaceId,
            noteId: noteIn.id,
            chunkIndex: 0,
            content: "Astrolabe note inside alpha project",
            embedding: unitVector(0),
          },
        ]);
      },
    );
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${USER_1}`;
    await spaceDb.close();
  });

  test("returns only active explicit and inherited hits for an active Project and excludes deleted records", async () => {
    const layer = makeSpaceDbLayer(spaceDb);
    const filtered = await Effect.runPromise(
      Effect.provide(
        hybridSearch({
          userId: USER_1,
          spaceId,
          query: "astrolabe",
          queryEmbedding: unitVector(0),
          scope: "evergreen",
          projectId: projectAlphaId,
          limit: 10,
        }),
        layer,
      ),
    );

    const contents = filtered.hits.map((h) => h.content);
    expect(contents).toHaveLength(3);
    expect(contents).toContain(
      "Astrolabe calibration inherited from member book",
    );
    expect(contents).toContain(
      "Astrolabe azimuth explicit highlight from outside book",
    );
    expect(contents).toContain("Astrolabe note inside alpha project");
    expect(filtered.hits.some((h) => h.documentId === memberDocId)).toBe(true);
    expect(filtered.hits.some((h) => h.highlightId === explicitHlId)).toBe(
      true,
    );
    expect(filtered.hits.some((h) => h.noteId === noteInsideId)).toBe(true);
    expect(
      contents.some(
        (c) =>
          c.includes("tombstoned") ||
          c.includes("outside document") ||
          c.includes("soft-deleted"),
      ),
    ).toBe(false);

    const deletedProjRes = await Effect.runPromise(
      Effect.provide(
        hybridSearch({
          userId: USER_1,
          spaceId,
          query: "astrolabe",
          queryEmbedding: unitVector(0),
          scope: "all",
          projectId: projectDeletedId,
        }),
        layer,
      ),
    );
    expect(deletedProjRes.hits).toEqual([]);

    const unfiltered = await Effect.runPromise(
      Effect.provide(
        hybridSearch({
          userId: USER_1,
          spaceId,
          query: "astrolabe",
          queryEmbedding: unitVector(0),
          scope: "all",
          limit: 10,
        }),
        layer,
      ),
    );
    expect(
      unfiltered.hits.some(
        (h) =>
          h.documentId === outsideDocId &&
          h.content.includes("outside document"),
      ),
    ).toBe(true);
    expect(
      unfiltered.hits.some((h) => h.content.includes("soft-deleted")),
    ).toBe(false);
  });
});
