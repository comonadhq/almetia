import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  bootSpaceDb,
  chunks,
  documents,
  documentSnapshots,
  highlights,
  notes,
  projectItems,
  projects,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { AiService, FakeAiLayer } from "@almetia/domain-ai";
import { makeSpaceDbLayer } from "@almetia/runtime";
import type { ApiScope } from "@almetia/schemas";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { searchLibrary } from "./library-search";
import { findRelatedHighlights } from "./related";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_1 = "e5551111-1111-4111-8111-111111111111";

const ALL_READ_SCOPES: readonly ApiScope[] = [
  "documents:read",
  "highlights:read",
  "brain:read",
  "source:read",
  "projects:read",
];

function unitVector(hotIndex: number): number[] {
  return Array.from({ length: 1536 }, (_, i) => (i === hotIndex ? 1 : 0));
}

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

describe("searchLibrary projectIds filter", () => {
  let spaceDb: SpaceDb;
  let spaceId = "";
  let projectAlphaId = "";
  let projectDeletedId = "";
  let inheritedHlId = "";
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
        inheritedHlId = hlInherited.id;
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

        await tx.insert(documentSnapshots).values({
          spaceId,
          documentId: docOut.id,
          markdownContent: "Astrolabe chapter only in outside document",
          extractedWith: "test",
          contentHash: "search-doc-out-snap",
        });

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
    const layer = searchLayer(spaceDb, unitVector(0));
    const filtered = await Effect.runPromise(
      Effect.provide(
        searchLibrary({
          userId: USER_1,
          spaceId,
          scopes: ALL_READ_SCOPES,
          query: "astrolabe",
          brainStatuses: ["evergreen"],
          projectIds: [projectAlphaId],
          limit: 10,
        }),
        layer,
      ),
    );

    const snippets = filtered.hits.map((h) =>
      h.snippet.replaceAll(/<\/?mark>/g, ""),
    );
    expect(filtered.hits).toHaveLength(3);
    expect(
      filtered.hits.some(
        (h) => h.kind === "highlight" && h.id === inheritedHlId,
      ),
    ).toBe(true);
    expect(
      filtered.hits.some(
        (h) => h.kind === "highlight" && h.id === explicitHlId,
      ),
    ).toBe(true);
    expect(
      filtered.hits.some((h) => h.kind === "note" && h.id === noteInsideId),
    ).toBe(true);
    expect(
      snippets.some(
        (c) =>
          c.includes("tombstoned") ||
          c.includes("outside document") ||
          c.includes("soft-deleted"),
      ),
    ).toBe(false);

    const deletedProjRes = await Effect.runPromise(
      Effect.provide(
        searchLibrary({
          userId: USER_1,
          spaceId,
          scopes: ALL_READ_SCOPES,
          query: "astrolabe",
          projectIds: [projectDeletedId],
        }),
        layer,
      ),
    );
    expect(deletedProjRes.hits).toEqual([]);

    const unfiltered = await Effect.runPromise(
      Effect.provide(
        searchLibrary({
          userId: USER_1,
          spaceId,
          scopes: ALL_READ_SCOPES,
          query: "astrolabe",
          limit: 10,
        }),
        layer,
      ),
    );
    expect(
      unfiltered.hits.some(
        (h) =>
          h.kind === "document" &&
          h.id === outsideDocId &&
          h.snippet.replaceAll(/<\/?mark>/g, "").includes("outside document"),
      ),
    ).toBe(true);
    expect(
      unfiltered.hits.some((h) =>
        h.snippet.replaceAll(/<\/?mark>/g, "").includes("soft-deleted"),
      ),
    ).toBe(false);
  });
});

const USER_STANDALONE = "e5552222-2222-4222-8222-222222222222";

describe("Standalone Highlights in searchLibrary and findRelatedHighlights", () => {
  let spaceDb: SpaceDb;
  let spaceId = "";
  let readingDocId = "";
  let nonEvergreenDocId = "";
  let standaloneWorkHlId = "";
  let standaloneUnattributedHlId = "";
  let standaloneProjectId = "";

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_STANDALONE}, 'search-standalone@almetia.test')
      on conflict (id) do nothing
    `;
    const spaceRows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_STANDALONE));
    const space = spaceRows[0];
    if (space === undefined) throw new Error("Expected Space");
    spaceId = space.id;

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_STANDALONE, role: "authenticated" },
      async (tx) => {
        const [proj] = await tx
          .insert(projects)
          .values({ spaceId, name: "Standalone Research" })
          .returning({ id: projects.id });
        const [readingDoc] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "book",
            title: "Current Reading Document",
            readingStatus: "later",
            brainStatus: "evergreen",
          })
          .returning({ id: documents.id });
        const [nonEvergreenDoc] = await tx
          .insert(documents)
          .values({
            spaceId,
            kind: "book",
            title: "Unread Inbox Document",
            readingStatus: "inbox",
            brainStatus: "none",
          })
          .returning({ id: documents.id });
        if (
          proj === undefined ||
          readingDoc === undefined ||
          nonEvergreenDoc === undefined
        ) {
          throw new Error("Expected seed records");
        }
        standaloneProjectId = proj.id;
        readingDocId = readingDoc.id;
        nonEvergreenDocId = nonEvergreenDoc.id;

        const [hlAttributed] = await tx
          .insert(highlights)
          .values({
            spaceId,
            documentId: null,
            provenance: "secondhand",
            attributedTo: "Maria Sibylla Merian",
            attributedWork: "Metamorphosis Insectorum",
            text: "Chronometer sextant observations recorded without a linked document",
            contentHash: "standalone-search-work-hash",
          })
          .returning({ id: highlights.id });
        const [hlUnattributed] = await tx
          .insert(highlights)
          .values({
            spaceId,
            documentId: null,
            provenance: "unverified",
            text: "Chronometer drift notes saved directly with null attribution",
            contentHash: "standalone-search-unattr-hash",
          })
          .returning({ id: highlights.id });
        const [hlDeleted] = await tx
          .insert(highlights)
          .values({
            spaceId,
            documentId: null,
            provenance: "unverified",
            text: "Chronometer deleted standalone highlight must not appear",
            contentHash: "standalone-search-del-hash",
            deletedAt: new Date(),
          })
          .returning({ id: highlights.id });
        const [hlInboxDoc] = await tx
          .insert(highlights)
          .values({
            spaceId,
            documentId: nonEvergreenDoc.id,
            text: "Chronometer quote inside unread non-evergreen document",
            contentHash: "standalone-search-none-hash",
          })
          .returning({ id: highlights.id });
        const [hlCurrentDoc] = await tx
          .insert(highlights)
          .values({
            spaceId,
            documentId: readingDoc.id,
            text: "Chronometer quote inside current reading document",
            contentHash: "standalone-search-current-hash",
          })
          .returning({ id: highlights.id });

        if (
          hlAttributed === undefined ||
          hlUnattributed === undefined ||
          hlDeleted === undefined ||
          hlInboxDoc === undefined ||
          hlCurrentDoc === undefined
        ) {
          throw new Error("Expected seed highlights");
        }
        standaloneWorkHlId = hlAttributed.id;
        standaloneUnattributedHlId = hlUnattributed.id;

        await tx.insert(projectItems).values({
          spaceId,
          projectId: proj.id,
          highlightId: hlAttributed.id,
        });

        await tx.insert(chunks).values([
          {
            spaceId,
            documentId: null,
            highlightId: hlAttributed.id,
            chunkIndex: 0,
            content:
              "Chronometer sextant observations recorded without a linked document",
            embedding: unitVector(1),
          },
          {
            spaceId,
            documentId: null,
            highlightId: hlUnattributed.id,
            chunkIndex: 0,
            content:
              "Chronometer drift notes saved directly with null attribution",
            embedding: unitVector(1),
          },
          {
            spaceId,
            documentId: null,
            highlightId: hlDeleted.id,
            chunkIndex: 0,
            content: "Chronometer deleted standalone highlight must not appear",
            embedding: unitVector(1),
          },
          {
            spaceId,
            documentId: nonEvergreenDoc.id,
            highlightId: hlInboxDoc.id,
            chunkIndex: 0,
            content: "Chronometer quote inside unread non-evergreen document",
            embedding: unitVector(1),
          },
          {
            spaceId,
            documentId: readingDoc.id,
            highlightId: hlCurrentDoc.id,
            chunkIndex: 0,
            content: "Chronometer quote inside current reading document",
            embedding: unitVector(1),
          },
        ]);
      },
    );
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${USER_STANDALONE}`;
    await spaceDb.close();
  });

  test("includes Standalone Highlights in evergreen search, Project filter, and related Highlights with nullable documentId", async () => {
    const layer = searchLayer(spaceDb, unitVector(1));
    const evergreen = await Effect.runPromise(
      Effect.provide(
        searchLibrary({
          userId: USER_STANDALONE,
          spaceId,
          scopes: ALL_READ_SCOPES,
          query: "chronometer",
          brainStatuses: ["evergreen"],
          limit: 10,
        }),
        layer,
      ),
    );

    const attributedHit = evergreen.hits.find(
      (h) => h.kind === "highlight" && h.id === standaloneWorkHlId,
    );
    const unattributedHit = evergreen.hits.find(
      (h) => h.kind === "highlight" && h.id === standaloneUnattributedHlId,
    );
    expect(attributedHit).toBeDefined();
    expect(
      attributedHit?.citation.kind === "highlight"
        ? attributedHit.citation.documentId
        : "not-highlight",
    ).toBeNull();
    expect(attributedHit?.title).toBe("Metamorphosis Insectorum");
    expect(unattributedHit).toBeDefined();
    expect(
      unattributedHit?.citation.kind === "highlight"
        ? unattributedHit.citation.documentId
        : "not-highlight",
    ).toBeNull();
    expect(unattributedHit?.title).toBeNull();
    expect(
      evergreen.hits.some(
        (h) =>
          h.id === nonEvergreenDocId ||
          (h.citation.kind === "highlight" &&
            h.citation.documentId === nonEvergreenDocId),
      ),
    ).toBe(false);
    expect(
      evergreen.hits.some((h) =>
        h.snippet.replaceAll(/<\/?mark>/g, "").includes("deleted standalone"),
      ),
    ).toBe(false);

    const projectFiltered = await Effect.runPromise(
      Effect.provide(
        searchLibrary({
          userId: USER_STANDALONE,
          spaceId,
          scopes: ALL_READ_SCOPES,
          query: "chronometer",
          brainStatuses: ["evergreen"],
          projectIds: [standaloneProjectId],
          limit: 10,
        }),
        layer,
      ),
    );
    expect(projectFiltered.hits.map((h) => h.id)).toEqual([standaloneWorkHlId]);

    const related = await Effect.runPromise(
      Effect.provide(
        findRelatedHighlights({
          userId: USER_STANDALONE,
          spaceId,
          excludeDocumentId: readingDocId,
          queryText: "chronometer sextant drift observations",
          queryEmbedding: unitVector(1),
          limit: 6,
        }),
        layer,
      ),
    );
    const relatedAttributed = related.find(
      (h) => h.highlightId === standaloneWorkHlId,
    );
    const relatedUnattributed = related.find(
      (h) => h.highlightId === standaloneUnattributedHlId,
    );
    expect(relatedAttributed).toBeDefined();
    expect(relatedAttributed?.documentId).toBeNull();
    expect(relatedAttributed?.documentTitle).toBe("Metamorphosis Insectorum");
    expect(relatedAttributed?.documentAuthor).toBe("Maria Sibylla Merian");
    expect(relatedUnattributed).toBeDefined();
    expect(relatedUnattributed?.documentId).toBeNull();
    expect(relatedUnattributed?.documentTitle).toBeNull();
    expect(related.some((h) => h.documentId === readingDocId)).toBe(false);
    expect(related.some((h) => h.documentId === nonEvergreenDocId)).toBe(false);
    expect(related.some((h) => h.text.includes("deleted standalone"))).toBe(
      false,
    );
  });

  test("ranks an exact vector related Highlight first when FTS scores tie regardless of insertion order [criterion:BUG-172-2] [control:related-highlights-tie-order]", async () => {
    const tieUser = "e5553333-3333-4333-8333-333333333333";
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${tieUser}, 'related-tie-172@almetia.test')
      on conflict (id) do nothing
    `;
    try {
      const spaceRows = await spaceDb.db
        .select({ id: spaces.id })
        .from(spaces)
        .where(eq(spaces.ownerId, tieUser));
      const tieSpace = spaceRows[0];
      if (tieSpace === undefined) {
        throw new Error("Expected Space for related tie test");
      }

      let currentDocId = "";
      let exactHlId = "";
      let orthogonalHlId = "";
      await withSpaceTransaction(
        spaceDb,
        { userId: tieUser, role: "authenticated" },
        async (tx) => {
          const [currentDoc] = await tx
            .insert(documents)
            .values({
              spaceId: tieSpace.id,
              kind: "book",
              title: "Active Reading Document",
              readingStatus: "later",
              brainStatus: "evergreen",
            })
            .returning({ id: documents.id });
          const [sourceDoc] = await tx
            .insert(documents)
            .values({
              spaceId: tieSpace.id,
              kind: "book",
              title: "Navigation Treatise",
              readingStatus: "archived",
              brainStatus: "evergreen",
            })
            .returning({ id: documents.id });
          if (currentDoc === undefined || sourceDoc === undefined) {
            throw new Error("Expected seed documents");
          }
          currentDocId = currentDoc.id;

          const [orthogonalHl] = await tx
            .insert(highlights)
            .values({
              spaceId: tieSpace.id,
              documentId: sourceDoc.id,
              text: "Sextant observation note recorded during calm weather.",
              contentHash: "related-tie-orthogonal-172",
            })
            .returning({ id: highlights.id });
          const [exactHl] = await tx
            .insert(highlights)
            .values({
              spaceId: tieSpace.id,
              documentId: sourceDoc.id,
              text: "Sextant calibration rule verified against horizon sights.",
              contentHash: "related-tie-exact-172",
            })
            .returning({ id: highlights.id });
          if (orthogonalHl === undefined || exactHl === undefined) {
            throw new Error("Expected seed highlights");
          }
          orthogonalHlId = orthogonalHl.id;
          exactHlId = exactHl.id;

          await tx.insert(chunks).values([
            {
              spaceId: tieSpace.id,
              documentId: sourceDoc.id,
              highlightId: orthogonalHl.id,
              chunkIndex: 0,
              content: "Sextant observation note recorded during calm weather.",
              embedding: unitVector(4),
            },
            {
              spaceId: tieSpace.id,
              documentId: sourceDoc.id,
              highlightId: exactHl.id,
              chunkIndex: 0,
              content:
                "Sextant calibration rule verified against horizon sights.",
              embedding: unitVector(3),
            },
          ]);
        },
      );

      const layer = makeSpaceDbLayer(spaceDb);
      const related = await Effect.runPromise(
        Effect.provide(
          findRelatedHighlights({
            userId: tieUser,
            spaceId: tieSpace.id,
            excludeDocumentId: currentDocId,
            queryText: "sextant",
            queryEmbedding: unitVector(3),
            limit: 6,
          }),
          layer,
        ),
      );

      expect(related.map((h) => h.highlightId)).toEqual([
        exactHlId,
        orthogonalHlId,
      ]);
      expect(related[0]?.score).toBeGreaterThan(
        related[1]?.score ?? Number.POSITIVE_INFINITY,
      );
    } finally {
      await spaceDb.client`delete from auth.users where id = ${tieUser}`;
    }
  });

  test("preserves exact related Highlight winners when SQL candidate limits split 25-row FTS or vector ties across UUID orders [criterion:BUG-172-2] [control:related-highlights-split-tie]", async () => {
    for (const [caseIndex, exactChunkId] of [
      "ffffffff-ffff-4fff-8fff-fffffffffff5",
      "00000000-0000-4000-8000-000000000005",
    ].entries()) {
      const splitUser = `e888888${caseIndex}-8888-4888-8888-888888888888`;
      await spaceDb.client`delete from auth.users where id = ${splitUser}`;
      await spaceDb.client`
        insert into auth.users (id, email)
        values (${splitUser}, ${`related-split-${caseIndex}@almetia.test`})
      `;

      try {
        const ownedSpaces = await spaceDb.db
          .select({ id: spaces.id })
          .from(spaces)
          .where(eq(spaces.ownerId, splitUser));
        const ownedSpace = ownedSpaces[0];
        if (ownedSpace === undefined) {
          throw new Error("Expected auto-created related split-tie Space");
        }

        let currentDocId = "";
        let exactFtsHlId = "";
        let exactVecHlId = "";

        await withSpaceTransaction(
          spaceDb,
          { userId: splitUser, role: "authenticated" },
          async (tx) => {
            const [currentDoc] = await tx
              .insert(documents)
              .values({
                spaceId: ownedSpace.id,
                kind: "book",
                title: "Current Reading Book",
                readingStatus: "archived",
                brainStatus: "evergreen",
                fetchStatus: "ready",
              })
              .returning({ id: documents.id });
            const [sourceDoc] = await tx
              .insert(documents)
              .values({
                spaceId: ownedSpace.id,
                kind: "book",
                title: "Navigation Corpus",
                readingStatus: "archived",
                brainStatus: "evergreen",
                fetchStatus: "ready",
              })
              .returning({ id: documents.id });
            if (currentDoc === undefined || sourceDoc === undefined) {
              throw new Error("Expected seed documents");
            }
            currentDocId = currentDoc.id;

            const [exactFtsHl] = await tx
              .insert(highlights)
              .values({
                spaceId: ownedSpace.id,
                documentId: sourceDoc.id,
                text: "Sextant calibration rule verified against horizon sights.",
                contentHash: `related-split-exact-fts-${caseIndex}`,
              })
              .returning({ id: highlights.id });
            if (exactFtsHl === undefined) {
              throw new Error("Expected exact FTS Highlight");
            }
            exactFtsHlId = exactFtsHl.id;

            const ftsDecoyHls = await tx
              .insert(highlights)
              .values(
                Array.from({ length: 24 }, (_, idx) => ({
                  spaceId: ownedSpace.id,
                  documentId: sourceDoc.id,
                  text: `Sextant observation note ${idx + 1} in calm weather.`,
                  contentHash: `related-split-decoy-fts-${caseIndex}-${idx + 1}`,
                })),
              )
              .returning({ id: highlights.id });

            await tx.insert(chunks).values([
              {
                id: exactChunkId,
                spaceId: ownedSpace.id,
                documentId: sourceDoc.id,
                highlightId: exactFtsHl.id,
                chunkIndex: 0,
                content:
                  "Sextant calibration rule verified against horizon sights.",
                embedding: unitVector(8),
              },
              ...ftsDecoyHls.map((hl, idx) => ({
                id: `7000000${caseIndex}-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
                spaceId: ownedSpace.id,
                documentId: sourceDoc.id,
                highlightId: hl.id,
                chunkIndex: 0,
                content: `Sextant observation note ${idx + 1} in calm weather.`,
                embedding: unitVector(9),
              })),
            ]);

            const [exactVecHl] = await tx
              .insert(highlights)
              .values({
                spaceId: ownedSpace.id,
                documentId: sourceDoc.id,
                text: "Chronometer drift chronometer table chronometer sight.",
                contentHash: `related-split-exact-vec-${caseIndex}`,
              })
              .returning({ id: highlights.id });
            if (exactVecHl === undefined) {
              throw new Error("Expected exact vector Highlight");
            }
            exactVecHlId = exactVecHl.id;

            const vecDecoyHls = await tx
              .insert(highlights)
              .values(
                Array.from({ length: 24 }, (_, idx) => ({
                  spaceId: ownedSpace.id,
                  documentId: sourceDoc.id,
                  text: `Chronometer note ${idx + 1} logged once at noon.`,
                  contentHash: `related-split-decoy-vec-${caseIndex}-${idx + 1}`,
                })),
              )
              .returning({ id: highlights.id });

            await tx.insert(chunks).values([
              {
                id: `ffffffff-ffff-4fff-8fff-fffffffffff${caseIndex + 7}`,
                spaceId: ownedSpace.id,
                documentId: sourceDoc.id,
                highlightId: exactVecHl.id,
                chunkIndex: 0,
                content:
                  "Chronometer drift chronometer table chronometer sight.",
                embedding: unitVector(10),
              },
              ...vecDecoyHls.map((hl, idx) => ({
                id: `8000000${caseIndex}-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
                spaceId: ownedSpace.id,
                documentId: sourceDoc.id,
                highlightId: hl.id,
                chunkIndex: 0,
                content: `Chronometer note ${idx + 1} logged once at noon.`,
                embedding: unitVector(10),
              })),
            ]);
          },
        );

        const layer = makeSpaceDbLayer(spaceDb);
        const ftsSplitRelated = await Effect.runPromise(
          Effect.provide(
            findRelatedHighlights({
              userId: splitUser,
              spaceId: ownedSpace.id,
              excludeDocumentId: currentDocId,
              queryText: "sextant",
              queryEmbedding: unitVector(8),
              limit: 1,
            }),
            layer,
          ),
        );
        expect(ftsSplitRelated[0]?.highlightId).toBe(exactFtsHlId);
        expect(ftsSplitRelated[0]?.score).toBeCloseTo(2 / 61, 10);

        const vecSplitRelated = await Effect.runPromise(
          Effect.provide(
            findRelatedHighlights({
              userId: splitUser,
              spaceId: ownedSpace.id,
              excludeDocumentId: currentDocId,
              queryText: "chronometer",
              queryEmbedding: unitVector(10),
              limit: 1,
            }),
            layer,
          ),
        );
        expect(vecSplitRelated[0]?.highlightId).toBe(exactVecHlId);
        expect(vecSplitRelated[0]?.score).toBeCloseTo(2 / 61, 10);
      } finally {
        await spaceDb.client`delete from auth.users where id = ${splitUser}`;
      }
    }
  });

  test("aggregates best FTS and vector scores across multi-chunk Highlights when SQL limits split ties across UUID orders [criterion:BUG-172-2] [control:related-highlights-multichunk-tie]", async () => {
    const oppositeVector = (hotIndex: number): number[] =>
      Array.from({ length: 1536 }, (_, i) => (i === hotIndex ? -1 : 0));

    for (const [caseIndex, tiedTargetChunkId] of [
      "ffffffff-ffff-4fff-8fff-fffffffffff9",
      "00000000-0000-4000-8000-000000000009",
    ].entries()) {
      const multiUser = `e999999${caseIndex}-9999-4999-8999-999999999999`;
      await spaceDb.client`delete from auth.users where id = ${multiUser}`;
      await spaceDb.client`
        insert into auth.users (id, email)
        values (${multiUser}, ${`related-multichunk-${caseIndex}@almetia.test`})
      `;

      try {
        const ownedSpaces = await spaceDb.db
          .select({ id: spaces.id })
          .from(spaces)
          .where(eq(spaces.ownerId, multiUser));
        const ownedSpace = ownedSpaces[0];
        if (ownedSpace === undefined) {
          throw new Error("Expected auto-created multichunk Space");
        }

        let currentDocId = "";
        let ftsTargetHlId = "";
        let vecTargetHlId = "";

        await withSpaceTransaction(
          spaceDb,
          { userId: multiUser, role: "authenticated" },
          async (tx) => {
            const [currentDoc] = await tx
              .insert(documents)
              .values({
                spaceId: ownedSpace.id,
                kind: "book",
                title: "Active Reading Document",
                readingStatus: "archived",
                brainStatus: "evergreen",
                fetchStatus: "ready",
              })
              .returning({ id: documents.id });
            const [sourceDoc] = await tx
              .insert(documents)
              .values({
                spaceId: ownedSpace.id,
                kind: "book",
                title: "Multi-Chunk Corpus",
                readingStatus: "archived",
                brainStatus: "evergreen",
                fetchStatus: "ready",
              })
              .returning({ id: documents.id });
            if (currentDoc === undefined || sourceDoc === undefined) {
              throw new Error("Expected seed documents");
            }
            currentDocId = currentDoc.id;

            const [ftsTargetHl] = await tx
              .insert(highlights)
              .values({
                spaceId: ownedSpace.id,
                documentId: sourceDoc.id,
                text: "Sextant calibration excerpt paired with a zenith vector passage.",
                contentHash: `multichunk-fts-target-${caseIndex}`,
              })
              .returning({ id: highlights.id });
            if (ftsTargetHl === undefined) {
              throw new Error("Expected multichunk FTS target Highlight");
            }
            ftsTargetHlId = ftsTargetHl.id;

            const ftsDecoys = await tx
              .insert(highlights)
              .values(
                Array.from({ length: 24 }, (_, idx) => ({
                  spaceId: ownedSpace.id,
                  documentId: sourceDoc.id,
                  text: `Sextant observation note ${idx + 1}.`,
                  contentHash: `multichunk-fts-decoy-${caseIndex}-${idx + 1}`,
                })),
              )
              .returning({ id: highlights.id });

            await tx.insert(chunks).values([
              {
                id: tiedTargetChunkId,
                spaceId: ownedSpace.id,
                documentId: sourceDoc.id,
                highlightId: ftsTargetHl.id,
                chunkIndex: 0,
                content: "Sextant observation recorded in overcast conditions.",
                embedding: oppositeVector(11),
              },
              {
                id: `9000000${caseIndex}-0000-4000-8000-000000000099`,
                spaceId: ownedSpace.id,
                documentId: sourceDoc.id,
                highlightId: ftsTargetHl.id,
                chunkIndex: 1,
                content: "Zenith altitude table for open ocean navigation.",
                embedding: unitVector(11),
              },
              ...ftsDecoys.map((hl, idx) => ({
                id: `5000000${caseIndex}-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
                spaceId: ownedSpace.id,
                documentId: sourceDoc.id,
                highlightId: hl.id,
                chunkIndex: 0,
                content: `Sextant observation note ${idx + 1}.`,
                embedding: unitVector(12),
              })),
            ]);

            const [vecTargetHl] = await tx
              .insert(highlights)
              .values({
                spaceId: ownedSpace.id,
                documentId: sourceDoc.id,
                text: "Chronometer drift chronometer table paired with a zenith passage.",
                contentHash: `multichunk-vec-target-${caseIndex}`,
              })
              .returning({ id: highlights.id });
            if (vecTargetHl === undefined) {
              throw new Error("Expected multichunk vector target Highlight");
            }
            vecTargetHlId = vecTargetHl.id;

            const vecDecoys = await tx
              .insert(highlights)
              .values(
                Array.from({ length: 24 }, (_, idx) => ({
                  spaceId: ownedSpace.id,
                  documentId: sourceDoc.id,
                  text: `Chronometer note ${idx + 1} recorded at noon.`,
                  contentHash: `multichunk-vec-decoy-${caseIndex}-${idx + 1}`,
                })),
              )
              .returning({ id: highlights.id });

            const vecTiedChunkId =
              caseIndex === 0
                ? "ffffffff-ffff-4fff-8fff-fffffffffffa"
                : "00000000-0000-4000-8000-00000000000a";

            await tx.insert(chunks).values([
              {
                id: `9100000${caseIndex}-0000-4000-8000-000000000099`,
                spaceId: ownedSpace.id,
                documentId: sourceDoc.id,
                highlightId: vecTargetHl.id,
                chunkIndex: 0,
                content:
                  "Chronometer calibration chronometer sight chronometer log.",
                embedding: oppositeVector(13),
              },
              {
                id: vecTiedChunkId,
                spaceId: ownedSpace.id,
                documentId: sourceDoc.id,
                highlightId: vecTargetHl.id,
                chunkIndex: 1,
                content: "Zenith angle measurement for clear nights.",
                embedding: unitVector(13),
              },
              ...vecDecoys.map((hl, idx) => ({
                id: `6000000${caseIndex}-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
                spaceId: ownedSpace.id,
                documentId: sourceDoc.id,
                highlightId: hl.id,
                chunkIndex: 0,
                content: `Chronometer note ${idx + 1} recorded at noon.`,
                embedding: unitVector(13),
              })),
            ]);
          },
        );

        const layer = makeSpaceDbLayer(spaceDb);
        const ftsMultiRes = await Effect.runPromise(
          Effect.provide(
            findRelatedHighlights({
              userId: multiUser,
              spaceId: ownedSpace.id,
              excludeDocumentId: currentDocId,
              queryText: "sextant",
              queryEmbedding: unitVector(11),
              limit: 1,
            }),
            layer,
          ),
        );
        expect(ftsMultiRes[0]?.highlightId).toBe(ftsTargetHlId);
        expect(ftsMultiRes[0]?.score).toBeCloseTo(2 / 61, 10);

        const vecMultiRes = await Effect.runPromise(
          Effect.provide(
            findRelatedHighlights({
              userId: multiUser,
              spaceId: ownedSpace.id,
              excludeDocumentId: currentDocId,
              queryText: "chronometer",
              queryEmbedding: unitVector(13),
              limit: 1,
            }),
            layer,
          ),
        );
        expect(vecMultiRes[0]?.highlightId).toBe(vecTargetHlId);
        expect(vecMultiRes[0]?.score).toBeCloseTo(2 / 61, 10);
      } finally {
        await spaceDb.client`delete from auth.users where id = ${multiUser}`;
      }
    }
  });
});
