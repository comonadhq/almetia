import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createApiApp } from "@almetia/api";
import {
  bootSpaceDb,
  chunks,
  highlights,
  type SpaceDb,
  spaces,
} from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { contentHashMaterial } from "@almetia/schemas";
import {
  createLocalSpaceStore,
  openAutoSqlite,
  pullSpacePages,
} from "@almetia/sqlite-sync";
import { and, eq, isNull } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_A = "aa660001-1111-4111-8111-111111111111";
const USER_B = "bb660002-2222-4222-8222-222222222222";

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

describe("pilot-m2 B06 Standalone Highlights end-to-end journey", () => {
  let spaceDb: SpaceDb;
  let spaceAId = "";
  let jwtA = "";
  let jwtB = "";
  let app: ReturnType<typeof createApiApp>;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 8 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_A}, 'pilot-m2-b06-a@almetia.test'), (${USER_B}, 'pilot-m2-b06-b@almetia.test')
      on conflict (id) do nothing
    `;
    const spaceRows = await spaceDb.db
      .select({ id: spaces.id, ownerId: spaces.ownerId })
      .from(spaces);
    const spaceA = spaceRows.find((r) => r.ownerId === USER_A);
    if (spaceA === undefined) {
      throw new Error("Expected Space for B06 e2e user");
    }
    spaceAId = spaceA.id;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "m2-b06-k1",
      alg: "ES256",
      use: "sig",
    };

    jwtA = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "m2-b06-k1" })
      .setSubject(USER_A)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);
    jwtB = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "m2-b06-k1" })
      .setSubject(USER_B)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);

    app = createApiApp({
      spaceDb,
      jwks: {
        jwksUrl: "https://jwks.local/m2-b06",
        fetchFn: async () =>
          new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }),
      },
      jobTransport: createInMemoryJobTransport(),
      rateLimit: { windowMs: 60_000, maxRequests: 400 },
    });
  });

  afterAll(async () => {
    await spaceDb.client`
      delete from auth.users where id in (${USER_A}, ${USER_B})
    `;
    await spaceDb.close();
  });

  test("rejects invalid origins in SQL, rejects foreign Snapshot anchors with 400, and unifies highlight hashing [criterion:B06-HASH-1] [control:highlights-origin-hash]", async () => {
    let invalidOriginCode: string | null = null;
    try {
      await spaceDb.client`
        insert into public.highlights (space_id, document_id, provenance, text, content_hash)
        values (${spaceAId}, null, null, 'Missing both origin columns', 'invalid-none-hash')
      `;
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string"
      ) {
        invalidOriginCode = error.code;
      }
    }
    expect(invalidOriginCode).toBe("23514");

    const newsResp = await app.request("/v1/ingestion/newsletter", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        to: "read+b06-hash@inbox.almetia.com",
        from: "John Harrison <harrison@example.com>",
        subject: "B06 Marine Chronometer",
        html: "<p>Temperature compensation keeps marine chronometers accurate at sea.</p>",
      }),
    });
    expect(newsResp.status).toBe(200);

    const listResp = await app.request("/v1/documents?limit=20", {
      headers: { authorization: `Bearer ${jwtA}` },
    });
    const docs = z
      .object({
        documents: z.array(z.object({ id: z.uuid(), title: z.string() })),
      })
      .parse(await listResp.json()).documents;
    const doc = docs.find((d) => d.title === "B06 Marine Chronometer");
    expect(doc).toBeDefined();
    if (doc === undefined) return;

    const detailResp = await app.request(
      `/v1/documents/detail?documentId=${doc.id}`,
      { headers: { authorization: `Bearer ${jwtA}` } },
    );
    const detail = z
      .object({ snapshot: z.object({ id: z.uuid() }).nullable() })
      .parse(await detailResp.json());
    expect(detail.snapshot).not.toBeNull();
    const snapshotId = detail.snapshot?.id;
    if (snapshotId === undefined) return;

    const otherUserDocResp = await app.request("/v1/ingestion/newsletter", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtB}`,
      },
      body: JSON.stringify({
        to: "read+b06-other@inbox.almetia.com",
        from: "Other <other@example.com>",
        subject: "Other Space Snapshot",
        html: "<p>Belongs to Space B.</p>",
      }),
    });
    expect(otherUserDocResp.status).toBe(200);
    const docsB = z
      .object({ documents: z.array(z.object({ id: z.uuid() })) })
      .parse(
        await (
          await app.request("/v1/documents?limit=5", {
            headers: { authorization: `Bearer ${jwtB}` },
          })
        ).json(),
      ).documents;
    const docBId = docsB[0]?.id;
    expect(docBId).toBeDefined();
    if (docBId === undefined) return;
    const snapB = z
      .object({ snapshot: z.object({ id: z.uuid() }).nullable() })
      .parse(
        await (
          await app.request(`/v1/documents/detail?documentId=${docBId}`, {
            headers: { authorization: `Bearer ${jwtB}` },
          })
        ).json(),
      ).snapshot;
    expect(snapB).not.toBeNull();
    if (snapB === null) return;

    const badAnchorResp = await app.request("/v1/highlights", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        documentId: doc.id,
        text: "Temperature compensation keeps marine chronometers accurate at sea.",
        anchor: {
          snapshotId: snapB.id,
          exact:
            "Temperature compensation keeps marine chronometers accurate at sea.",
          prefix: "",
          suffix: "",
          startOffset: 0,
          endOffset: 67,
        },
      }),
    });
    expect(badAnchorResp.status).toBe(400);

    const goodAnchorResp = await app.request("/v1/highlights", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        documentId: doc.id,
        text: "Temperature compensation keeps marine chronometers accurate at sea.",
        locationStart: "p. 1",
        anchor: {
          snapshotId,
          exact:
            "Temperature compensation keeps marine chronometers accurate at sea.",
          prefix: "",
          suffix: "",
          startOffset: 0,
          endOffset: 67,
        },
      }),
    });
    expect(goodAnchorResp.status).toBe(200);
    const createdHl = z
      .object({
        highlight: z.object({
          id: z.uuid(),
          anchor: z
            .object({
              snapshotId: z.uuid(),
              startOffset: z.number(),
              endOffset: z.number(),
            })
            .nullable(),
        }),
      })
      .parse(await goodAnchorResp.json());
    expect(createdHl.highlight.anchor?.snapshotId).toBe(snapshotId);

    const storedRows = await spaceDb.db
      .select({ contentHash: highlights.contentHash })
      .from(highlights)
      .where(eq(highlights.id, createdHl.highlight.id));
    expect(storedRows[0]?.contentHash).toBe(
      sha256Hex(
        contentHashMaterial(
          {
            kind: "document",
            documentKey: doc.id,
            locationStart: "p. 1",
          },
          "Temperature compensation keeps marine chronometers accurate at sea.",
        ),
      ),
    );
  });

  test("returns 409 target_conflict with existingHighlightId across all three doors on duplicate and concurrent writes [criterion:B06-CONF-1] [control:highlights-conflict]", async () => {
    const passage =
      "Sextant horizon calibration must hold steady across three doors.";

    const firstResp = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        text: passage,
        note: "Initial attribution note",
        provenance: "secondhand",
        attributedTo: "Nathaniel Bowditch",
        attributedWork: "American Practical Navigator",
      }),
    });
    expect(firstResp.status).toBe(200);
    const first = z
      .object({
        highlight: z.object({
          id: z.uuid(),
          documentId: z.null(),
          provenance: z.literal("secondhand"),
          attributedTo: z.literal("Nathaniel Bowditch"),
        }),
        deduplicated: z.literal(false),
        recallCardCreated: z.literal(false),
      })
      .parse(await firstResp.json());

    const restConflict = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        text: `  ${passage.toUpperCase()}  `,
        provenance: "disputed",
        attributedTo: "Changed Author REST",
      }),
    });
    expect(restConflict.status).toBe(409);
    const restErr = z
      .object({
        error: z.literal("conflict"),
        reason: z.literal("target_conflict"),
        existingHighlightId: z.uuid(),
      })
      .parse(await restConflict.json());
    expect(restErr.existingHighlightId).toBe(first.highlight.id);

    const trpcConflict = await app.request(
      "/trpc/highlights.createStandalone",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtA}`,
        },
        body: JSON.stringify({
          json: {
            text: passage,
            provenance: "verified",
            attributedTo: "Changed Author tRPC",
          },
        }),
      },
    );
    expect(trpcConflict.status).toBe(409);
    const trpcErr = z
      .object({
        error: z.object({
          json: z.object({
            data: z.object({
              reason: z.literal("target_conflict"),
              existingHighlightId: z.uuid(),
            }),
          }),
        }),
      })
      .parse(await trpcConflict.json());
    expect(trpcErr.error.json.data.existingHighlightId).toBe(
      first.highlight.id,
    );

    const mcpConflict = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtA}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "highlights_create_standalone",
          arguments: {
            text: passage,
            provenance: "unverified",
            attributedTo: "Changed Author MCP",
          },
        },
      }),
    });
    expect(mcpConflict.status).toBe(200);
    const mcpRaw = z
      .object({
        result: z.object({
          isError: z.literal(true),
          content: z.array(z.object({ text: z.string() })),
        }),
      })
      .parse(await mcpConflict.json());
    const mcpErr = z
      .object({
        status: z.literal(409),
        reason: z.literal("target_conflict"),
        existingHighlightId: z.uuid(),
      })
      .parse(JSON.parse(mcpRaw.result.content[0]?.text ?? "{}"));
    expect(mcpErr.existingHighlightId).toBe(first.highlight.id);

    const storedRows = await spaceDb.db
      .select({
        provenance: highlights.provenance,
        attributedTo: highlights.attributedTo,
        note: highlights.note,
      })
      .from(highlights)
      .where(eq(highlights.id, first.highlight.id));
    expect(storedRows[0]).toEqual({
      provenance: "secondhand",
      attributedTo: "Nathaniel Bowditch",
      note: "Initial attribution note",
    });

    const otherResp = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        text: "Distinct standalone highlight to test update target_conflict.",
        provenance: "unverified",
      }),
    });
    expect(otherResp.status).toBe(200);
    const otherId = z
      .object({ highlight: z.object({ id: z.uuid() }) })
      .parse(await otherResp.json()).highlight.id;

    const patchConflict = await app.request("/v1/highlights/standalone", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({ id: otherId, text: passage }),
    });
    expect(patchConflict.status).toBe(409);
    const patchErr = z
      .object({
        reason: z.literal("target_conflict"),
        existingHighlightId: z.uuid(),
      })
      .parse(await patchConflict.json());
    expect(patchErr.existingHighlightId).toBe(first.highlight.id);

    const racePassage =
      "Concurrent standalone creation race must elect one winner cleanly.";
    const [raceOne, raceTwo] = await Promise.all([
      app.request("/v1/highlights/standalone", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtA}`,
        },
        body: JSON.stringify({
          text: racePassage,
          provenance: "secondhand",
          attributedTo: "Contender One",
        }),
      }),
      app.request("/v1/highlights/standalone", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtA}`,
        },
        body: JSON.stringify({
          text: racePassage,
          provenance: "disputed",
          attributedTo: "Contender Two",
        }),
      }),
    ]);
    expect([raceOne.status, raceTwo.status].sort()).toEqual([200, 409]);
    const winnerResp = raceOne.status === 200 ? raceOne : raceTwo;
    const loserResp = raceOne.status === 409 ? raceOne : raceTwo;
    const winnerId = z
      .object({ highlight: z.object({ id: z.uuid() }) })
      .parse(await winnerResp.json()).highlight.id;
    const loserErr = z
      .object({
        reason: z.literal("target_conflict"),
        existingHighlightId: z.uuid(),
      })
      .parse(await loserResp.json());
    expect(loserErr.existingHighlightId).toBe(winnerId);
  });

  test("converts Highlights and chunks on Document delete without colliding with matching standalone text and serializes concurrent writes [criterion:B06-CONV-1] [control:highlights-doc-delete-convert]", async () => {
    const collidingText =
      "Dead reckoning drifts without periodic astronomical fixes at dusk.";

    const directResp = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        text: collidingText,
        provenance: "unverified",
        attributedTo: "Direct Pre-Existing",
      }),
    });
    expect(directResp.status).toBe(200);
    const directId = z
      .object({ highlight: z.object({ id: z.uuid() }) })
      .parse(await directResp.json()).highlight.id;

    const projectResp = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({ name: "B06 Celestial Navigation" }),
    });
    expect(projectResp.status).toBe(200);
    const projectId = z
      .object({ project: z.object({ id: z.uuid() }) })
      .parse(await projectResp.json()).project.id;

    const importResp = await app.request("/v1/ingestion/newsletter", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        to: "read+b06-conv@inbox.almetia.com",
        from: "Dava Sobel <sobel@example.com>",
        subject: "B06 Dead Reckoning Treatise",
        html: "<p>Dead reckoning drifts without periodic astronomical fixes at dusk.</p>",
      }),
    });
    expect(importResp.status).toBe(200);

    const docsResp = await app.request("/v1/documents?limit=25", {
      headers: { authorization: `Bearer ${jwtA}` },
    });
    const docs = z
      .object({
        documents: z.array(z.object({ id: z.uuid(), title: z.string() })),
      })
      .parse(await docsResp.json()).documents;
    const convDoc = docs.find((d) => d.title === "B06 Dead Reckoning Treatise");
    expect(convDoc).toBeDefined();
    if (convDoc === undefined) return;

    await app.request("/v1/documents/triage", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        documentId: convDoc.id,
        readingStatus: "archived",
        brainStatus: "evergreen",
      }),
    });

    const docHlResp = await app.request("/v1/highlights", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        documentId: convDoc.id,
        text: collidingText,
        note: "Converted highlight preserves note and Recall Card",
        locationStart: "ch. 4",
      }),
    });
    expect(docHlResp.status).toBe(200);
    const docHl = z
      .object({
        highlight: z.object({ id: z.uuid() }),
        recallCardCreated: z.literal(false),
      })
      .parse(await docHlResp.json());

    const convCardResp = await app.request("/v1/recall/cards", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        subject: { kind: "highlight", highlightId: docHl.highlight.id },
        mode: "cloze",
        front: collidingText,
      }),
    });
    expect(convCardResp.status).toBe(200);

    const addProjResp = await app.request("/v1/projects/items", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        projectId,
        items: [
          { kind: "document", documentId: convDoc.id },
          { kind: "highlight", highlightId: docHl.highlight.id },
        ],
      }),
    });
    expect(addProjResp.status).toBe(200);

    const delResp = await app.request(
      `/v1/documents?documentId=${convDoc.id}`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${jwtA}` },
      },
    );
    expect(delResp.status).toBe(200);
    const delBody = z
      .object({
        documentId: z.uuid(),
        convertedHighlightCount: z.literal(1),
        convertedHighlightIds: z.array(z.uuid()),
      })
      .parse(await delResp.json());
    expect(delBody.convertedHighlightIds).toEqual([docHl.highlight.id]);

    const convertedChunks = await spaceDb.db
      .select({
        documentId: chunks.documentId,
        highlightId: chunks.highlightId,
        deletedAt: chunks.deletedAt,
      })
      .from(chunks)
      .where(eq(chunks.highlightId, docHl.highlight.id));
    expect(convertedChunks).toHaveLength(1);
    expect(convertedChunks[0]?.documentId).toBeNull();
    expect(convertedChunks[0]?.deletedAt).toBeNull();

    const activeBodyChunks = await spaceDb.db
      .select({ id: chunks.id })
      .from(chunks)
      .where(
        and(
          eq(chunks.documentId, convDoc.id),
          isNull(chunks.highlightId),
          isNull(chunks.deletedAt),
        ),
      );
    expect(activeBodyChunks).toEqual([]);

    const projDetailResp = await app.request(
      `/v1/projects/detail?id=${projectId}`,
      { headers: { authorization: `Bearer ${jwtA}` } },
    );
    expect(projDetailResp.status).toBe(200);
    const projDetail = z
      .object({
        documents: z.array(z.unknown()),
        highlights: z.array(
          z.object({
            id: z.uuid(),
            documentId: z.string().nullable(),
            documentTitle: z.string().nullable(),
          }),
        ),
      })
      .parse(await projDetailResp.json());
    expect(projDetail.documents).toEqual([]);
    expect(projDetail.highlights).toEqual([
      {
        id: docHl.highlight.id,
        documentId: null,
        documentTitle: "B06 Dead Reckoning Treatise",
      },
    ]);

    const directRows = await spaceDb.db
      .select({ id: highlights.id, provenance: highlights.provenance })
      .from(highlights)
      .where(eq(highlights.id, directId));
    expect(directRows[0]?.provenance).toBe("unverified");

    for (let round = 0; round < 8; round += 1) {
      const raceDocResp = await app.request("/v1/documents/save-url", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtA}`,
        },
        body: JSON.stringify({
          url: `https://almetia.com/b06/race-${round}`,
          title: `B06 Race Doc ${round}`,
        }),
      });
      expect(raceDocResp.status).toBe(200);
      const raceDocId = z
        .object({ document: z.object({ id: z.uuid() }) })
        .parse(await raceDocResp.json()).document.id;

      await Promise.all([
        app.request("/v1/highlights", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${jwtA}`,
          },
          body: JSON.stringify({
            documentId: raceDocId,
            text: `Concurrent highlight created during delete round ${round}`,
          }),
        }),
        app.request(`/v1/documents?documentId=${raceDocId}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${jwtA}` },
        }),
      ]);

      const orphaned = await spaceDb.db
        .select({ id: highlights.id })
        .from(highlights)
        .where(
          and(
            eq(highlights.documentId, raceDocId),
            isNull(highlights.deletedAt),
          ),
        );
      expect(orphaned).toEqual([]);
    }
  });

  test("serves Standalone Highlights across search, related Highlights, Ghostreader, and active card upgrade [criterion:B06-NULL-1] [control:highlights-null-doc]", async () => {
    const uniqueTerm = "b06pelorusazimuth";
    const createdResp = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        text: `The ${uniqueTerm} bearing compass works without any Document row.`,
        provenance: "verified",
        attributedTo: "Matthew Fontaine Maury",
        attributedWork: "Wind and Current Charts",
      }),
    });
    expect(createdResp.status).toBe(200);
    const hlId = z
      .object({ highlight: z.object({ id: z.uuid() }) })
      .parse(await createdResp.json()).highlight.id;

    const searchResp = await app.request(
      `/v1/library/search?query=${uniqueTerm}&brainStatuses=evergreen`,
      { headers: { authorization: `Bearer ${jwtA}` } },
    );
    expect(searchResp.status).toBe(200);
    const searchBody = z
      .object({
        hits: z.array(
          z.object({
            kind: z.enum(["document", "highlight", "note"]),
            id: z.string(),
            title: z.string().nullable(),
            citation: z.object({
              kind: z.string(),
              documentId: z.string().nullable().optional(),
            }),
          }),
        ),
      })
      .parse(await searchResp.json());
    expect(
      searchBody.hits.some(
        (hit) =>
          hit.kind === "highlight" &&
          hit.id === hlId &&
          hit.citation.documentId === null &&
          hit.title === "Wind and Current Charts",
      ),
    ).toBe(true);

    const readerDocResp = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        url: "https://almetia.com/b06/pelorus-reader",
        title: "Pelorus Bearing Handbook",
      }),
    });
    const readerDocId = z
      .object({ document: z.object({ id: z.uuid() }) })
      .parse(await readerDocResp.json()).document.id;

    const relatedResp = await app.request(
      `/v1/brain/related-highlights?documentId=${readerDocId}&query=${uniqueTerm}`,
      { headers: { authorization: `Bearer ${jwtA}` } },
    );
    expect(relatedResp.status).toBe(200);
    const relatedBody = z
      .object({
        related: z.array(
          z.object({
            highlightId: z.uuid(),
            documentId: z.string().nullable(),
            documentTitle: z.string().nullable(),
          }),
        ),
      })
      .parse(await relatedResp.json());
    expect(
      relatedBody.related.some(
        (item) =>
          item.highlightId === hlId &&
          item.documentId === null &&
          item.documentTitle === "Wind and Current Charts",
      ),
    ).toBe(true);

    const ghostResp = await app.request("/v1/brain/ghostreader", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        documentId: readerDocId,
        prompt: `Connect ${uniqueTerm} notes`,
        includeRelated: true,
      }),
    });
    expect(ghostResp.status).toBe(200);

    const upgradeResp = await app.request("/v1/recall/upgrade", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        highlightId: hlId,
        mode: "cloze",
      }),
    });
    expect(upgradeResp.status).toBe(200);
    const cardId = z
      .object({ card: z.object({ id: z.uuid() }) })
      .parse(await upgradeResp.json()).card.id;

    const dailyResp = await app.request("/v1/recall/daily?limit=50", {
      headers: { authorization: `Bearer ${jwtA}` },
    });
    expect(dailyResp.status).toBe(200);
    const dailyCards = z
      .object({
        cards: z.array(
          z.object({
            id: z.uuid(),
            documentId: z.string().nullable(),
            documentTitle: z.string().nullable(),
          }),
        ),
      })
      .parse(await dailyResp.json()).cards;
    const standaloneCard = dailyCards.find((c) => c.id === cardId);
    expect(standaloneCard).toEqual({
      id: cardId,
      documentId: null,
      documentTitle: "Wind and Current Charts",
    });
  });

  test("rebuilds pre-B02 and post-B02 SQLite stores and syncs Document-to-Standalone conversion deltas [criterion:B06-SQLITE-1] [control:highlights-sqlite-rebuild]", async () => {
    const syncDocResp = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtB}`,
      },
      body: JSON.stringify({
        url: "https://almetia.com/b06/sqlite-conversion",
        title: "B06 Offline Conversion Book",
      }),
    });
    expect(syncDocResp.status).toBe(200);
    const syncDocId = z
      .object({ document: z.object({ id: z.uuid() }) })
      .parse(await syncDocResp.json()).document.id;

    await app.request("/v1/documents/triage", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtB}`,
      },
      body: JSON.stringify({
        documentId: syncDocId,
        readingStatus: "archived",
        brainStatus: "evergreen",
      }),
    });

    const syncHlResp = await app.request("/v1/highlights", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtB}`,
      },
      body: JSON.stringify({
        documentId: syncDocId,
        text: "Offline SQLite sync must update document_id to null after Document deletion.",
        locationStart: "loc 104",
      }),
    });
    expect(syncHlResp.status).toBe(200);
    const syncHlId = z
      .object({ highlight: z.object({ id: z.uuid() }) })
      .parse(await syncHlResp.json()).highlight.id;

    const syncCardResp = await app.request("/v1/recall/cards", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtB}`,
      },
      body: JSON.stringify({
        subject: { kind: "highlight", highlightId: syncHlId },
        mode: "cloze",
        front: "Offline SQLite sync updates {{c1::document_id}} to null.",
      }),
    });
    expect(syncCardResp.status).toBe(200);

    const driver = await openAutoSqlite(":memory:");
    driver.exec(`
      create table highlights (
        id text primary key,
        space_id text not null,
        document_id text not null,
        text text not null,
        note text,
        color text,
        location_start text,
        content_hash text not null,
        sync_seq integer not null,
        updated_at text not null,
        deleted_at text
      );
    `);

    const store = createLocalSpaceStore(driver);
    store.initSchema();

    const syncFetch = (input: string, init?: RequestInit) =>
      Promise.resolve(
        app.request(input.replace("http://almetia.local", ""), init),
      );

    await pullSpacePages({
      store,
      apiBaseUrl: "http://almetia.local",
      authToken: jwtB,
      fetchFn: syncFetch,
      limit: 100,
    });

    const beforeDelete = store
      .listHighlights()
      .find((item) => item.id === syncHlId);
    expect(beforeDelete?.document_id).toBe(syncDocId);

    const delResp = await app.request(`/v1/documents?documentId=${syncDocId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${jwtB}` },
    });
    expect(delResp.status).toBe(200);

    await pullSpacePages({
      store,
      apiBaseUrl: "http://almetia.local",
      authToken: jwtB,
      fetchFn: syncFetch,
      limit: 100,
    });

    const afterDelete = store
      .listHighlights()
      .find((item) => item.id === syncHlId);
    expect(afterDelete?.document_id).toBeNull();
    expect(afterDelete?.provenance).toBe("verified");
    expect(afterDelete?.converted_from_document_id).toBe(syncDocId);
    expect(afterDelete?.attributed_work).toBe("B06 Offline Conversion Book");
    expect(afterDelete?.attributed_locator).toBe("loc 104");

    const dueOffline = store.listDueRecallCards(
      new Date(Date.now() + 60_000).toISOString(),
    );
    expect(dueOffline.some((c) => c.highlight_id === syncHlId)).toBe(true);
    expect(
      dueOffline.find((c) => c.highlight_id === syncHlId)?.document_title,
    ).toBe("B06 Offline Conversion Book");

    store.close();
  });

  test("matches SQL backfill hash with JS contentHashMaterial across tabs, newlines, NBSP, and BOM and avoids duplicate re-imports", async () => {
    const migrationSql = readFileSync(
      resolve(
        import.meta.dir,
        "../../../packages/supabase/supabase/migrations/20261130050000_standalone_highlights.sql",
      ),
      "utf8",
    );
    const updateMatch = migrationSql.match(
      /update public\.highlights\s+set content_hash = [\s\S]*?where document_id is not null;/,
    );
    expect(updateMatch).not.toBeNull();
    const backfillSql = updateMatch?.[0];
    if (backfillSql === undefined) return;

    const clippings = [
      "Whitespace Parity Book (Ada Lovelace)",
      "- Your Highlight on Location 140-142 | Added on Monday, January 1, 2026 10:00:00 AM",
      "",
      "Tabs and unicode spaces must match on backfill.",
      "==========",
    ].join("\n");

    const firstImport = await app.request("/v1/ingestion/kindle-clippings", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({ clippingsText: clippings }),
    });
    expect(firstImport.status).toBe(200);
    const firstSummary = z
      .object({
        highlightsCreated: z.number(),
        highlightsSkipped: z.number(),
        recallCardsCreated: z.number(),
      })
      .parse(await firstImport.json());
    expect(firstSummary.highlightsCreated).toBe(1);

    const importedDocs = await spaceDb.client<{ id: string }[]>`
      select id from public.documents
      where space_id = ${spaceAId} and title = 'Whitespace Parity Book' and deleted_at is null
      limit 1
    `;
    const importedDocId = importedDocs[0]?.id;
    expect(importedDocId).toBeDefined();
    if (importedDocId === undefined) return;

    await spaceDb.client`
      update public.highlights
      set
        location_start = ${"\t140\t"},
        text = ${"\ufeffTabs\u00a0and\tunicode\u3000spaces must match on backfill.\ufeff"},
        content_hash = 'legacy-pre-b06-hash'
      where space_id = ${spaceAId} and document_id = ${importedDocId} and deleted_at is null
    `;

    const scopedBackfill = backfillSql.replace(
      "where document_id is not null;",
      `where space_id = '${spaceAId}' and document_id = '${importedDocId}';`,
    );
    await spaceDb.client.unsafe(scopedBackfill);

    const updatedRows = await spaceDb.client<{ content_hash: string }[]>`
      select content_hash from public.highlights
      where space_id = ${spaceAId} and document_id = ${importedDocId} and deleted_at is null
    `;
    const expectedHash = sha256Hex(
      contentHashMaterial(
        {
          kind: "document",
          documentKey: importedDocId,
          locationStart: "\t140\t",
        },
        "\ufeffTabs\u00a0and\tunicode\u3000spaces must match on backfill.\ufeff",
      ),
    );
    expect(updatedRows[0]?.content_hash).toBe(expectedHash);

    const secondImport = await app.request("/v1/ingestion/kindle-clippings", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({ clippingsText: clippings }),
    });
    expect(secondImport.status).toBe(200);
    const secondSummary = z
      .object({
        highlightsCreated: z.number(),
        highlightsSkipped: z.number(),
        recallCardsCreated: z.number(),
      })
      .parse(await secondImport.json());
    expect(secondSummary).toEqual({
      highlightsCreated: 0,
      highlightsSkipped: 1,
      recallCardsCreated: 0,
    });

    await spaceDb.client`
      update public.highlights
      set
        location_start = ${"\u0085140\u0085"},
        text = ${"\u0085NEL stays literal\u0085"},
        content_hash = 'legacy-nel-hash'
      where space_id = ${spaceAId} and document_id = ${importedDocId} and deleted_at is null
    `;
    await spaceDb.client.unsafe(scopedBackfill);
    const nelRows = await spaceDb.client<{ content_hash: string }[]>`
      select content_hash from public.highlights
      where space_id = ${spaceAId} and document_id = ${importedDocId} and deleted_at is null
    `;
    const expectedNelHash = sha256Hex(
      contentHashMaterial(
        {
          kind: "document",
          documentKey: importedDocId,
          locationStart: "\u0085140\u0085",
        },
        "\u0085NEL stays literal\u0085",
      ),
    );
    expect(nelRows[0]?.content_hash).toBe(expectedNelHash);
  });

  test("reconciles colliding legacy Document Highlights during migration while preserving notes, Recall Cards, Project memberships, and links", async () => {
    const migrationSql = readFileSync(
      resolve(
        import.meta.dir,
        "../../../packages/supabase/supabase/migrations/20261130050000_standalone_highlights.sql",
      ),
      "utf8",
    );
    const schemaName = "b06_mig_reconcile";
    const rewrittenMigration = migrationSql.replaceAll(
      "public.",
      `${schemaName}.`,
    );

    const outcome = await spaceDb.client.begin(async (tx) => {
      await tx.unsafe(`
        create schema ${schemaName};
        create table ${schemaName}.spaces (
          id uuid primary key
        );
        create table ${schemaName}.documents (
          id uuid primary key,
          space_id uuid not null references ${schemaName}.spaces (id) on delete cascade,
          unique (space_id, id)
        );
        create table ${schemaName}.highlights (
          id uuid primary key,
          space_id uuid not null references ${schemaName}.spaces (id) on delete cascade,
          document_id uuid not null references ${schemaName}.documents (id) on delete cascade,
          text text not null,
          note text,
          color text,
          location_start text,
          location_end text,
          chapter text,
          anchor jsonb not null default '{}'::jsonb,
          content_hash text not null,
          is_favorite boolean not null default false,
          created_at timestamptz not null default now(),
          updated_at timestamptz not null default now(),
          deleted_at timestamptz,
          unique (space_id, id)
        );
        create unique index highlights_space_doc_hash_uidx
          on ${schemaName}.highlights (space_id, document_id, content_hash)
          where deleted_at is null;
        create table ${schemaName}.recall_cards (
          id uuid primary key,
          space_id uuid not null,
          highlight_id uuid references ${schemaName}.highlights (id) on delete cascade,
          deleted_at timestamptz
        );
        create table ${schemaName}.projects (
          id uuid primary key,
          space_id uuid not null
        );
        create table ${schemaName}.project_items (
          id uuid primary key,
          space_id uuid not null,
          project_id uuid not null references ${schemaName}.projects (id) on delete cascade,
          highlight_id uuid,
          created_at timestamptz not null default now(),
          deleted_at timestamptz,
          foreign key (space_id, highlight_id) references ${schemaName}.highlights (space_id, id) on delete cascade
        );
        create unique index project_items_highlight_uidx
          on ${schemaName}.project_items (space_id, highlight_id, project_id)
          where highlight_id is not null and deleted_at is null;
        create table ${schemaName}.knowledge_links (
          id uuid primary key,
          space_id uuid not null,
          from_type text not null,
          from_id uuid not null,
          to_type text not null,
          to_id uuid not null
        );
        create table ${schemaName}.chunks (
          id uuid primary key,
          space_id uuid not null,
          highlight_id uuid references ${schemaName}.highlights (id) on delete cascade,
          content text not null,
          deleted_at timestamptz
        );

        insert into ${schemaName}.spaces (id) values ('10000000-0000-4000-8000-000000000001');
        insert into ${schemaName}.documents (id, space_id) values
          ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001');
        insert into ${schemaName}.projects (id, space_id) values
          ('30000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001'),
          ('30000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001');

        insert into ${schemaName}.highlights (
          id, space_id, document_id, text, note, color, content_hash, is_favorite, created_at
        ) values
          (
            '40000000-0000-4000-8000-000000000001',
            '10000000-0000-4000-8000-000000000001',
            '20000000-0000-4000-8000-000000000001',
            'Hello world',
            'Note A',
            null,
            'legacy-hash-1',
            false,
            '2026-11-29T01:00:00Z'
          ),
          (
            '40000000-0000-4000-8000-000000000002',
            '10000000-0000-4000-8000-000000000001',
            '20000000-0000-4000-8000-000000000001',
            'Hello   world',
            'Note B',
            'amber',
            'legacy-hash-2',
            true,
            '2026-11-29T02:00:00Z'
          ),
          (
            '40000000-0000-4000-8000-000000000003',
            '10000000-0000-4000-8000-000000000001',
            '20000000-0000-4000-8000-000000000001',
            E'hello\tworld',
            'Note A',
            'yellow',
            'legacy-hash-3',
            false,
            '2026-11-29T03:00:00Z'
          );

        insert into ${schemaName}.recall_cards (id, space_id, highlight_id) values
          ('50000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000001'),
          ('50000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000002'),
          ('50000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000003');

        insert into ${schemaName}.project_items (id, space_id, project_id, highlight_id, created_at) values
          ('60000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000001', '2026-11-29T01:00:00Z'),
          ('60000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000002', '2026-11-29T02:00:00Z'),
          ('60000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000002', '40000000-0000-4000-8000-000000000002', '2026-11-29T02:01:00Z'),
          ('60000000-0000-4000-8000-000000000004', '10000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000002', '40000000-0000-4000-8000-000000000003', '2026-11-29T03:00:00Z');

        insert into ${schemaName}.knowledge_links (id, space_id, from_type, from_id, to_type, to_id) values
          ('70000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'highlight', '40000000-0000-4000-8000-000000000002', 'note', '80000000-0000-4000-8000-000000000001'),
          ('70000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'note', '80000000-0000-4000-8000-000000000001', 'highlight', '40000000-0000-4000-8000-000000000003');

        insert into ${schemaName}.chunks (id, space_id, highlight_id, content) values
          ('90000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000001', 'Hello world'),
          ('90000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000002', 'Hello   world'),
          ('90000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000003', 'hello world');
      `);

      await tx.unsafe(rewrittenMigration);

      const activeHls = await tx.unsafe<
        {
          id: string;
          note: string | null;
          is_favorite: boolean;
          color: string | null;
        }[]
      >(`
        select id, note, is_favorite, color
        from ${schemaName}.highlights
        where deleted_at is null
      `);
      const deletedHls = await tx.unsafe<{ id: string }[]>(`
        select id from ${schemaName}.highlights where deleted_at is not null
      `);
      const cards = await tx.unsafe<{ highlight_id: string }[]>(`
        select highlight_id from ${schemaName}.recall_cards order by id
      `);
      const activeProjectItems = await tx.unsafe<
        { project_id: string; highlight_id: string }[]
      >(`
        select project_id, highlight_id
        from ${schemaName}.project_items
        where deleted_at is null
        order by project_id
      `);
      const links = await tx.unsafe<{ from_id: string; to_id: string }[]>(`
        select from_id, to_id from ${schemaName}.knowledge_links order by id
      `);
      const activeChunks = await tx.unsafe<
        { highlight_id: string; content: string }[]
      >(`
        select highlight_id, content from ${schemaName}.chunks where deleted_at is null
      `);

      await tx.unsafe(`drop schema ${schemaName} cascade`);
      return {
        activeHls,
        deletedHls,
        cards,
        activeProjectItems,
        links,
        activeChunks,
      };
    });

    expect(outcome.activeHls).toHaveLength(1);
    const keeper = outcome.activeHls[0];
    expect(keeper).toBeDefined();
    if (keeper === undefined) return;
    expect(keeper.is_favorite).toBe(true);
    expect(keeper.note).toContain("Note A");
    expect(keeper.note).toContain("Note B");
    expect(keeper.note?.split("Note A").length).toBe(2);
    expect(outcome.deletedHls).toHaveLength(2);
    expect(outcome.cards.map((c) => c.highlight_id)).toEqual([
      keeper.id,
      keeper.id,
      keeper.id,
    ]);
    expect(Array.from(outcome.activeProjectItems)).toEqual([
      {
        project_id: "30000000-0000-4000-8000-000000000001",
        highlight_id: keeper.id,
      },
      {
        project_id: "30000000-0000-4000-8000-000000000002",
        highlight_id: keeper.id,
      },
    ]);
    expect(outcome.links[0]?.from_id).toBe(keeper.id);
    expect(outcome.links[1]?.to_id).toBe(keeper.id);
    expect(outcome.activeChunks).toHaveLength(1);
    expect(outcome.activeChunks[0]?.highlight_id).toBe(keeper.id);
    expect(outcome.activeChunks[0]?.content).toContain("Note B");
  });
});
