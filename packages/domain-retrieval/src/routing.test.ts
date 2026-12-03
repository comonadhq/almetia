import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  bootSpaceDb,
  chunks,
  documents,
  highlights,
  notes,
  projectItems,
  projectRoutingDismissals,
  projects,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { makeSpaceDbLayer } from "@almetia/runtime";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import {
  extractRoutingTerms,
  loadRoutingSubjectSignals,
  passesRoutingFtsFloor,
  rankRawRoutingCandidates,
  scoreProjectRouting,
} from "./routing";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_ID = "e5b31111-1111-4111-8111-111111111111";

function unitVector(hotIndex: number): number[] {
  return Array.from({ length: 1536 }, (_, i) => (i === hotIndex ? 1 : 0));
}

describe("B31 routing pure scoring helpers", () => {
  test("extractRoutingTerms strips stop words and normalizes diacritics", () => {
    const terms = extractRoutingTerms(
      "The Café Guide to PostgreSQL B-tree Indexing & Query Planners 2026",
    );
    expect(terms).toContain("cafe");
    expect(terms).toContain("postgresql");
    expect(terms).toContain("indexing");
    expect(terms).toContain("planners");
    expect(terms).not.toContain("the");
    expect(terms).not.toContain("guide");
    expect(terms).not.toContain("2026");
  });

  test("passesRoutingFtsFloor rejects noisy single-token matches on multi-term queries", () => {
    expect(
      passesRoutingFtsFloor({
        ftsRank: 0.3,
        distinctHits: 1,
        queryTermCount: 5,
      }),
    ).toBe(false);
    expect(
      passesRoutingFtsFloor({
        ftsRank: 0.2,
        distinctHits: 2,
        queryTermCount: 5,
      }),
    ).toBe(true);
    expect(
      passesRoutingFtsFloor({
        ftsRank: 0.1,
        distinctHits: 1,
        queryTermCount: 1,
      }),
    ).toBe(true);
    expect(
      passesRoutingFtsFloor({
        ftsRank: 0.1,
        distinctHits: 1,
        queryTermCount: 4,
        exactProjectNameMatch: true,
      }),
    ).toBe(true);
  });

  test("rankRawRoutingCandidates ranks hybrid evidence above FTS-only and deduplicates same source", () => {
    const ranked = rankRawRoutingCandidates(
      [
        {
          projectId: "p-hybrid",
          projectName: "Databases",
          kind: "document",
          sourceId: "d-1",
          snippet: "PostgreSQL HNSW vector cosine index internals",
          vectorSimilarity: 0.88,
          ftsRank: 0.35,
          distinctHits: 3,
        },
        {
          projectId: "p-hybrid",
          projectName: "Databases",
          kind: "document",
          sourceId: "d-1",
          snippet: "Another chunk of the same document",
          vectorSimilarity: 0.4,
          ftsRank: 0.2,
          distinctHits: 2,
        },
        {
          projectId: "p-fts",
          projectName: "Search Systems",
          kind: "project_description",
          sourceId: "p-fts",
          snippet: "Hybrid PostgreSQL indexing and query planner design",
          vectorSimilarity: 0,
          ftsRank: 0.25,
          distinctHits: 2,
        },
        {
          projectId: "p-noise",
          projectName: "Gardening",
          kind: "document",
          sourceId: "d-noise",
          snippet: "Spring soil planner calendar for tomatoes",
          vectorSimilarity: 0.05,
          ftsRank: 0.1,
          distinctHits: 1,
        },
      ],
      5,
      5,
    );

    expect(ranked.map((item) => item.projectId)).toEqual(["p-hybrid", "p-fts"]);
    expect(ranked[0]?.matchMode).toBe("hybrid");
    expect(ranked[0]?.evidence).toHaveLength(1);
    expect(ranked[1]?.matchMode).toBe("fts");
  });
});

describe("scoreProjectRouting database integration [control:b31-routing-evidence-citations] [criterion:B31-ROUTING-1]", () => {
  let spaceDb: SpaceDb;
  let spaceId = "";
  let projDbId = "";
  let projDescOnlyId = "";
  let projArchivedId = "";
  let projNoiseId = "";
  let projAlreadyLinkedId = "";
  let inboxHybridDocId = "";
  let coldStartInboxDocId = "";
  let discardedDocId = "";
  let standaloneHlId = "";
  let attachedHlId = "";
  let memberDocId = "";
  let memberNoteId = "";

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_ID}, 'routing-scorer@almetia.test')
      on conflict (id) do nothing
    `;
    const spaceRows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_ID));
    const space = spaceRows[0];
    if (space === undefined) throw new Error("Expected Space for routing test");
    spaceId = space.id;

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        await tx
          .delete(projectRoutingDismissals)
          .where(eq(projectRoutingDismissals.spaceId, spaceId));
        await tx.delete(chunks).where(eq(chunks.spaceId, spaceId));
        await tx.delete(projectItems).where(eq(projectItems.spaceId, spaceId));
        await tx.delete(highlights).where(eq(highlights.spaceId, spaceId));
        await tx.delete(notes).where(eq(notes.spaceId, spaceId));
        await tx.delete(documents).where(eq(documents.spaceId, spaceId));
        await tx.delete(projects).where(eq(projects.spaceId, spaceId));

        const [pDb, pDesc, pArch, pNoise, pLinked] = await tx
          .insert(projects)
          .values([
            {
              spaceId,
              name: "PostgreSQL Internals",
              descriptionMarkdown:
                "Deep dive on MVCC visibility, B-tree pages, and query planner cost models.",
              status: "active",
            },
            {
              spaceId,
              name: "Spaced Repetition Research",
              descriptionMarkdown:
                "FSRS scheduling stability, retrievability curves, and memory consolidation.",
              status: "active",
            },
            {
              spaceId,
              name: "Archived PostgreSQL Lab",
              descriptionMarkdown:
                "PostgreSQL MVCC query planner benchmarks from last year.",
              status: "archived",
            },
            {
              spaceId,
              name: "Kitchen Gardening",
              descriptionMarkdown:
                "Tomato pruning calendar and spring soil moisture tracking.",
              status: "active",
            },
            {
              spaceId,
              name: "Linked Postgres Project",
              descriptionMarkdown:
                "PostgreSQL MVCC and query planner experiments already linked.",
              status: "active",
            },
          ])
          .returning({ id: projects.id });

        if (!pDb || !pDesc || !pArch || !pNoise || !pLinked) {
          throw new Error("Expected seeded projects");
        }
        projDbId = pDb.id;
        projDescOnlyId = pDesc.id;
        projArchivedId = pArch.id;
        projNoiseId = pNoise.id;
        projAlreadyLinkedId = pLinked.id;

        const [
          dMember,
          dArchMember,
          dNoiseMember,
          dInboxHybrid,
          dColdStart,
          dDiscarded,
        ] = await tx
          .insert(documents)
          .values([
            {
              spaceId,
              kind: "web",
              title: "PostgreSQL Query Planner & MVCC",
              author: "Bruce Momjian",
              readingStatus: "archived",
              brainStatus: "evergreen",
            },
            {
              spaceId,
              kind: "web",
              title: "Archived Postgres Notes",
              readingStatus: "archived",
              brainStatus: "evergreen",
            },
            {
              spaceId,
              kind: "web",
              title: "Spring Tomato Calendar",
              readingStatus: "archived",
              brainStatus: "evergreen",
            },
            {
              spaceId,
              kind: "web",
              title: "Understanding MVCC Vacuum and Query Planner Internals",
              author: "Tomas Vondra",
              readingStatus: "inbox",
              brainStatus: "none",
            },
            {
              spaceId,
              kind: "web",
              title: "FSRS Retrievability Curves for Memory Consolidation",
              author: "Jarrett Ye",
              readingStatus: "inbox",
              brainStatus: "none",
            },
            {
              spaceId,
              kind: "web",
              title: "Discarded PostgreSQL MVCC Draft",
              readingStatus: "discarded",
              brainStatus: "none",
            },
          ])
          .returning({ id: documents.id });

        if (
          !dMember ||
          !dArchMember ||
          !dNoiseMember ||
          !dInboxHybrid ||
          !dColdStart ||
          !dDiscarded
        ) {
          throw new Error("Expected seeded documents");
        }
        memberDocId = dMember.id;
        inboxHybridDocId = dInboxHybrid.id;
        coldStartInboxDocId = dColdStart.id;
        discardedDocId = dDiscarded.id;

        const [nMember] = await tx
          .insert(notes)
          .values({
            spaceId,
            title: "MVCC Visibility Map",
            slug: "mvcc-visibility-map",
            bodyMarkdown:
              "PostgreSQL visibility maps accelerate index-only scans during vacuum.",
          })
          .returning({ id: notes.id });
        if (!nMember) throw new Error("Expected member note");
        memberNoteId = nMember.id;

        const [hlStandalone, hlAttached] = await tx
          .insert(highlights)
          .values([
            {
              spaceId,
              documentId: null,
              text: "FSRS stability decay tracks retrievability curves across spaced repetition intervals.",
              contentHash: "b31-hl-standalone",
              provenance: "unverified",
              attributedWork: "Memory Consolidation Paper",
            },
            {
              spaceId,
              documentId: dInboxHybrid.id,
              text: "MVCC tuples stay invisible to older snapshots until vacuum freezes transaction IDs.",
              contentHash: "b31-hl-attached",
            },
          ])
          .returning({ id: highlights.id });
        if (!hlStandalone || !hlAttached) {
          throw new Error("Expected seeded highlights");
        }
        standaloneHlId = hlStandalone.id;
        attachedHlId = hlAttached.id;

        await tx.insert(projectItems).values([
          { spaceId, projectId: projDbId, documentId: memberDocId },
          { spaceId, projectId: projDbId, noteId: memberNoteId },
          { spaceId, projectId: projArchivedId, documentId: dArchMember.id },
          { spaceId, projectId: projNoiseId, documentId: dNoiseMember.id },
          {
            spaceId,
            projectId: projAlreadyLinkedId,
            documentId: inboxHybridDocId,
          },
        ]);

        await tx.insert(chunks).values([
          {
            spaceId,
            documentId: memberDocId,
            chunkIndex: 0,
            content:
              "PostgreSQL MVCC vacuum and query planner cost models evaluate B-tree scans.",
            embedding: unitVector(7),
          },
          {
            spaceId,
            noteId: memberNoteId,
            chunkIndex: 0,
            content:
              "Visibility maps accelerate PostgreSQL vacuum freeze and index-only scans.",
            embedding: unitVector(7),
          },
          {
            spaceId,
            documentId: dArchMember.id,
            chunkIndex: 0,
            content:
              "PostgreSQL MVCC vacuum and query planner cost models in archived project.",
            embedding: unitVector(7),
          },
          {
            spaceId,
            documentId: dNoiseMember.id,
            chunkIndex: 0,
            content:
              "Spring soil moisture and tomato pruning calendar with basic planner notes.",
            embedding: unitVector(99),
          },
          {
            spaceId,
            documentId: inboxHybridDocId,
            chunkIndex: 0,
            content:
              "PostgreSQL MVCC vacuum and query planner internals explained clearly.",
            embedding: unitVector(7),
          },
        ]);
      },
    );
  });

  afterAll(async () => {
    await spaceDb.close();
  });

  test("ranks active Projects by hybrid vector + FTS evidence and excludes archived, linked, and noisy Projects", async () => {
    const layer = makeSpaceDbLayer(spaceDb);
    const result = await Effect.runPromise(
      scoreProjectRouting({
        userId: USER_ID,
        spaceId,
        target: { kind: "document", documentId: inboxHybridDocId },
        limit: 5,
      }).pipe(Effect.provide(layer)),
    );

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.usedEmbedding).toBe(true);
    const ids = result.candidates.map((c) => c.projectId);
    expect(ids).toEqual([projDbId]);
    expect(ids).not.toContain(projArchivedId);
    expect(ids).not.toContain(projAlreadyLinkedId);
    expect(ids).not.toContain(projNoiseId);

    const top = result.candidates[0];
    expect(top?.matchMode).toBe("hybrid");
    expect(top?.evidence.length).toBeGreaterThanOrEqual(1);
    expect(
      top?.evidence.some(
        (e) => e.kind === "document" && e.sourceId === memberDocId,
      ),
    ).toBe(true);
  });

  test("scores 0-chunk cold-start Inbox Document in FTS-only fallback mode with project_description evidence", async () => {
    const layer = makeSpaceDbLayer(spaceDb);
    const signals = await Effect.runPromise(
      loadRoutingSubjectSignals({
        userId: USER_ID,
        spaceId,
        target: { kind: "document", documentId: coldStartInboxDocId },
      }).pipe(Effect.provide(layer)),
    );
    expect(signals.status).toBe("ok");
    if (signals.status === "ok") {
      expect(signals.hasStoredEmbedding).toBe(false);
      expect(signals.queryText).toContain("Retrievability");
    }

    const result = await Effect.runPromise(
      scoreProjectRouting({
        userId: USER_ID,
        spaceId,
        target: { kind: "document", documentId: coldStartInboxDocId },
        limit: 5,
      }).pipe(Effect.provide(layer)),
    );

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.usedEmbedding).toBe(false);
    expect(result.candidates.map((c) => c.projectId)).toEqual([projDescOnlyId]);
    expect(result.candidates[0]?.matchMode).toBe("fts");
    expect(result.candidates[0]?.evidence[0]?.kind).toBe("project_description");
  });

  test("scores Standalone Highlight and excludes parent-Document-linked Projects for attached Highlights", async () => {
    const layer = makeSpaceDbLayer(spaceDb);
    const standaloneRes = await Effect.runPromise(
      scoreProjectRouting({
        userId: USER_ID,
        spaceId,
        target: { kind: "highlight", highlightId: standaloneHlId },
        limit: 5,
      }).pipe(Effect.provide(layer)),
    );
    expect(standaloneRes.status).toBe("ok");
    if (standaloneRes.status === "ok") {
      expect(standaloneRes.candidates.map((c) => c.projectId)).toEqual([
        projDescOnlyId,
      ]);
    }

    const attachedRes = await Effect.runPromise(
      scoreProjectRouting({
        userId: USER_ID,
        spaceId,
        target: { kind: "highlight", highlightId: attachedHlId },
        limit: 5,
      }).pipe(Effect.provide(layer)),
    );
    expect(attachedRes.status).toBe("ok");
    if (attachedRes.status === "ok") {
      const ids = attachedRes.candidates.map((c) => c.projectId);
      expect(ids).toContain(projDbId);
      expect(ids).not.toContain(projAlreadyLinkedId);
    }
  });

  test("excludes dismissed pairs, returns discarded for discarded Documents, not_found for missing, and writes zero mutations", async () => {
    const layer = makeSpaceDbLayer(spaceDb);

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      async (tx) => {
        await tx.insert(projectRoutingDismissals).values({
          spaceId,
          projectId: projDbId,
          documentId: inboxHybridDocId,
        });
      },
    );

    const afterDismiss = await Effect.runPromise(
      scoreProjectRouting({
        userId: USER_ID,
        spaceId,
        target: { kind: "document", documentId: inboxHybridDocId },
        limit: 5,
      }).pipe(Effect.provide(layer)),
    );
    expect(afterDismiss.status).toBe("ok");
    if (afterDismiss.status === "ok") {
      expect(afterDismiss.candidates.map((c) => c.projectId)).not.toContain(
        projDbId,
      );
    }

    const discardedRes = await Effect.runPromise(
      scoreProjectRouting({
        userId: USER_ID,
        spaceId,
        target: { kind: "document", documentId: discardedDocId },
        limit: 5,
      }).pipe(Effect.provide(layer)),
    );
    expect(discardedRes).toEqual({ status: "discarded", candidates: [] });

    const missingRes = await Effect.runPromise(
      scoreProjectRouting({
        userId: USER_ID,
        spaceId,
        target: {
          kind: "document",
          documentId: "00000000-0000-4000-8000-000000000999",
        },
        limit: 5,
      }).pipe(Effect.provide(layer)),
    );
    expect(missingRes).toEqual({ status: "not_found" });

    const [docAfter] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_ID, role: "authenticated" },
      (tx) =>
        tx
          .select({
            readingStatus: documents.readingStatus,
            brainStatus: documents.brainStatus,
          })
          .from(documents)
          .where(eq(documents.id, coldStartInboxDocId)),
    );
    expect(docAfter).toEqual({
      readingStatus: "inbox",
      brainStatus: "none",
    });
  });
});
