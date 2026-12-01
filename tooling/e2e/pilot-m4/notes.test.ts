import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createApiApp } from "@almetia/api";
import {
  bootSpaceDb,
  documents,
  highlights,
  knowledgeLinks,
  notes,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  createLocalSpaceStore,
  flushOutbox,
  openAutoSqlite,
  pullSpacePages,
  wipe,
} from "@almetia/sqlite-sync";
import { and, eq, isNull, sql } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_A = "aa15b150-1111-4111-8111-111111111111";
const USER_B = "bb15b150-2222-4222-8222-222222222222";

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

const NoteDetailResponseSchema = z.object({
  note: z.object({
    id: z.uuid(),
    spaceId: z.uuid(),
    title: z.string(),
    slug: z.string(),
    bodyMarkdown: z.string(),
    syncSeq: z.number().int().nonnegative(),
    syncXid: z.number().int().nonnegative(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
  outgoingLinks: z.array(
    z.object({
      id: z.uuid(),
      toType: z.enum(["document", "highlight", "note"]),
      toId: z.uuid(),
      toTitle: z.string(),
      relation: z.enum(["backlink", "supports", "contradicts", "related_ai"]),
      createdAt: z.string(),
    }),
  ),
  backlinks: z.array(
    z.object({
      linkId: z.uuid(),
      fromNoteId: z.uuid(),
      fromNoteTitle: z.string(),
      fromNoteSlug: z.string(),
      relation: z.enum(["backlink", "supports", "contradicts", "related_ai"]),
      excerpt: z.string(),
      updatedAt: z.string(),
    }),
  ),
});

const BacklinksResponseSchema = z.object({
  backlinks: z.array(
    z.object({
      linkId: z.uuid(),
      fromNoteId: z.uuid(),
      fromNoteTitle: z.string(),
      fromNoteSlug: z.string(),
      relation: z.enum(["backlink", "supports", "contradicts", "related_ai"]),
      excerpt: z.string(),
      updatedAt: z.string(),
    }),
  ),
});

const NoteDeleteResponseSchema = z.object({
  id: z.uuid(),
  deletedAt: z.string(),
  deletedLinkCount: z.number().int().nonnegative(),
  deletedChunkCount: z.number().int().nonnegative(),
  deletedProjectItemCount: z.number().int().nonnegative(),
  deletedRecallCardCount: z.number().int().nonnegative(),
});

const TrpcEnvelopeSchema = z.object({
  result: z.object({
    data: z.object({
      json: z.unknown(),
    }),
  }),
});

const McpCallResultSchema = z.object({
  result: z.object({
    content: z.array(
      z.object({
        type: z.literal("text"),
        text: z.string(),
      }),
    ),
    isError: z.boolean().optional(),
  }),
});

async function parseMcpBody(resp: Response): Promise<unknown> {
  const text = await resp.text();
  const contentType = resp.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const dataLine = text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.startsWith("data:"));
    if (dataLine === undefined) {
      throw new Error(`Missing SSE data payload: ${text}`);
    }
    return JSON.parse(dataLine.slice("data:".length).trim());
  }
  return JSON.parse(text);
}

describe("pilot-m4 B15 Markdown Evergreen Notes end-to-end journey", () => {
  let spaceDb: SpaceDb;
  let spaceAId = "";
  let spaceBId = "";
  let docAId = "";
  let docBId = "";
  let hlAId = "";
  let jwtA = "";
  let jwtB = "";
  let app: ReturnType<typeof createApiApp>;

  async function apiFetch(url: string, init?: RequestInit): Promise<Response> {
    const parsed = new URL(url);
    return app.request(`${parsed.pathname}${parsed.search}`, init);
  }

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL });
    const { privateKey, publicKey } = await generateKeyPair("ES256");
    const jwk = await exportJWK(publicKey);
    const kid = "b15-m4-notes-key";
    const jwksBody = JSON.stringify({
      keys: [{ ...jwk, kid, alg: "ES256", use: "sig" }],
    });
    const jwksFetch = async () =>
      new Response(jwksBody, {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    jwtA = await new SignJWT({ role: "authenticated", email: "a@b15.test" })
      .setProtectedHeader({ alg: "ES256", kid })
      .setSubject(USER_A)
      .setIssuedAt()
      .setExpirationTime("2h")
      .sign(privateKey);

    jwtB = await new SignJWT({ role: "authenticated", email: "b@b15.test" })
      .setProtectedHeader({ alg: "ES256", kid })
      .setSubject(USER_B)
      .setIssuedAt()
      .setExpirationTime("2h")
      .sign(privateKey);

    app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b15-m4", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      rateLimit: { windowMs: 60_000, maxRequests: 1_000 },
    });

    await spaceDb.client`
      delete from auth.users where id in (${USER_A}, ${USER_B})
    `;
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_A}, 'a@b15.test'), (${USER_B}, 'b@b15.test')
    `;

    const [sa] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_A))
      .limit(1);
    const [sb] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_B))
      .limit(1);
    if (sa === undefined || sb === undefined) {
      throw new Error("Expected auto-provisioned Spaces for B15 E2E users");
    }
    spaceAId = sa.id;
    spaceBId = sb.id;

    const seededA = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [doc] = await tx
          .insert(documents)
          .values({
            spaceId: spaceAId,
            kind: "web",
            title: "How to Take Smart Notes",
            author: "Sönke Ahrens",
            canonicalUrl: "https://example.com/smart-notes",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
          })
          .returning();
        if (doc === undefined) throw new Error("Failed to seed Doc A");
        const [hl] = await tx
          .insert(highlights)
          .values({
            spaceId: spaceAId,
            documentId: doc.id,
            text: "Write permanent notes as if writing for someone else.",
            contentHash: "b15-e2e-hl-a",
          })
          .returning();
        if (hl === undefined) throw new Error("Failed to seed Highlight A");
        return { docId: doc.id, hlId: hl.id };
      },
    );
    docAId = seededA.docId;
    hlAId = seededA.hlId;

    const seededB = await withSpaceTransaction(
      spaceDb,
      { userId: USER_B, role: "authenticated" },
      async (tx) => {
        const [doc] = await tx
          .insert(documents)
          .values({
            spaceId: spaceBId,
            kind: "web",
            title: "Space B Private Document",
            canonicalUrl: "https://example.com/space-b-private",
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
          })
          .returning();
        if (doc === undefined) throw new Error("Failed to seed Doc B");
        return { docId: doc.id };
      },
    );
    docBId = seededB.docId;
  });

  afterAll(async () => {
    await spaceDb.client`
      delete from public.spaces where owner_id in (${USER_A}, ${USER_B})
    `;
    await spaceDb.client`
      delete from auth.users where id in (${USER_A}, ${USER_B})
    `;
    await spaceDb.close();
  });

  test("[criterion:B15-DOORS-1] [criterion:B15-LINKS-1] reconciles canonical Markdown links across REST, tRPC, and MCP, preserves related_ai, rejects cross-Space targets 404, and cascades delete", async () => {
    const baseNoteResp = await app.request("/v1/notes/create", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "Atomic Ideas",
        slug: "atomic-ideas",
        bodyMarkdown: [
          "One idea per note.",
          "",
          "```markdown",
          `Ignored code link: [Fake](almetia://document/${docBId})`,
          "```",
          "",
          `Inline ignored \`[Inline](almetia://document/${docBId})\` and real [Smart Notes](almetia://document/${docAId}?rel=supports).`,
          `Duplicate link [Smart Notes Again](almetia://document/${docAId}?rel=supports).`,
        ].join("\n"),
      }),
    });
    expect(baseNoteResp.status).toBe(200);
    const baseDetail = NoteDetailResponseSchema.parse(
      await baseNoteResp.json(),
    );
    expect(baseDetail.outgoingLinks).toHaveLength(1);
    expect(baseDetail.outgoingLinks[0]?.toId).toBe(docAId);
    expect(baseDetail.outgoingLinks[0]?.relation).toBe("supports");

    const aiLinkId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [inserted] = await tx
          .insert(knowledgeLinks)
          .values({
            spaceId: spaceAId,
            fromType: "note",
            fromId: baseDetail.note.id,
            toType: "highlight",
            toId: hlAId,
            relation: "related_ai",
          })
          .returning();
        if (inserted === undefined) throw new Error("Failed to seed AI link");
        return inserted.id;
      },
    );

    const citingTrpcResp = await app.request("/trpc/notes.create", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        json: {
          title: "Spaced Synthesis",
          slug: "spaced-synthesis",
          bodyMarkdown: `Builds on [Atomic Ideas](almetia://note/${baseDetail.note.id}?rel=contradicts) and cites [Permanent Notes](almetia://highlight/${hlAId}).`,
        },
      }),
    });
    expect(citingTrpcResp.status).toBe(200);
    const citingEnvelope = TrpcEnvelopeSchema.parse(
      await citingTrpcResp.json(),
    );
    const citingDetail = NoteDetailResponseSchema.parse(
      citingEnvelope.result.data.json,
    );
    expect(citingDetail.outgoingLinks).toHaveLength(2);

    const backlinksRestResp = await app.request(
      `/v1/notes/backlinks?targetType=note&targetId=${baseDetail.note.id}`,
      {
        headers: { authorization: `Bearer ${jwtA}` },
      },
    );
    expect(backlinksRestResp.status).toBe(200);
    const backlinksRest = BacklinksResponseSchema.parse(
      await backlinksRestResp.json(),
    );
    expect(backlinksRest.backlinks).toHaveLength(1);
    expect(backlinksRest.backlinks[0]?.fromNoteId).toBe(citingDetail.note.id);
    expect(backlinksRest.backlinks[0]?.relation).toBe("contradicts");
    expect(backlinksRest.backlinks[0]?.excerpt).toContain("Atomic Ideas");

    const mcpBacklinksResp = await app.request("/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "notes_backlinks",
          arguments: {
            targetType: "note",
            targetId: baseDetail.note.id,
          },
        },
      }),
    });
    expect(mcpBacklinksResp.status).toBe(200);
    const mcpParsed = McpCallResultSchema.parse(
      await parseMcpBody(mcpBacklinksResp),
    );
    const mcpBacklinks = BacklinksResponseSchema.parse(
      JSON.parse(mcpParsed.result.content[0]?.text ?? "{}"),
    );
    expect(mcpBacklinks.backlinks).toHaveLength(1);
    expect(mcpBacklinks.backlinks[0]?.relation).toBe("contradicts");

    const crossSpaceResp = await app.request("/v1/notes", {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: baseDetail.note.id,
        bodyMarkdown: `Steal [Space B](almetia://document/${docBId}).`,
      }),
    });
    expect(crossSpaceResp.status).toBe(404);

    const removeLinkResp = await app.request("/v1/notes", {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: baseDetail.note.id,
        bodyMarkdown: "Removed document citation while keeping AI link.",
      }),
    });
    expect(removeLinkResp.status).toBe(200);
    const afterRemove = NoteDetailResponseSchema.parse(
      await removeLinkResp.json(),
    );
    expect(afterRemove.outgoingLinks).toHaveLength(1);
    expect(afterRemove.outgoingLinks[0]?.id).toBe(aiLinkId);
    expect(afterRemove.outgoingLinks[0]?.relation).toBe("related_ai");

    const deletedDocLinkRows = await spaceDb.db
      .select({ id: knowledgeLinks.id, deletedAt: knowledgeLinks.deletedAt })
      .from(knowledgeLinks)
      .where(
        and(
          eq(knowledgeLinks.spaceId, spaceAId),
          eq(knowledgeLinks.fromId, baseDetail.note.id),
          eq(knowledgeLinks.toId, docAId),
        ),
      );
    expect(deletedDocLinkRows).toHaveLength(1);
    expect(deletedDocLinkRows[0]?.deletedAt).not.toBeNull();

    const detailRestResp = await app.request(
      `/v1/notes/detail?id=${baseDetail.note.id}`,
      {
        headers: { authorization: `Bearer ${jwtA}` },
      },
    );
    expect(detailRestResp.status).toBe(200);
    const detailRest = NoteDetailResponseSchema.parse(
      await detailRestResp.json(),
    );
    expect(detailRest.backlinks).toHaveLength(1);

    const spaceBGetResp = await app.request(
      `/v1/notes/detail?id=${baseDetail.note.id}`,
      {
        headers: { authorization: `Bearer ${jwtB}` },
      },
    );
    expect(spaceBGetResp.status).toBe(404);

    const deleteResp = await app.request(`/v1/notes?id=${baseDetail.note.id}`, {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${jwtA}`,
      },
    });
    expect(deleteResp.status).toBe(200);
    const deleteResult = NoteDeleteResponseSchema.parse(
      await deleteResp.json(),
    );
    expect(deleteResult.deletedLinkCount).toBe(2);

    const remainingActiveLinks = await spaceDb.db
      .select({ count: sql<number>`count(*)::int` })
      .from(knowledgeLinks)
      .where(
        and(
          eq(knowledgeLinks.spaceId, spaceAId),
          isNull(knowledgeLinks.deletedAt),
          sql`(${knowledgeLinks.fromId} = ${baseDetail.note.id} or ${knowledgeLinks.toId} = ${baseDetail.note.id})`,
        ),
      );
    expect(remainingActiveLinks[0]?.count).toBe(0);

    const remainingActiveNote = await spaceDb.db
      .select({ id: notes.id })
      .from(notes)
      .where(and(eq(notes.id, baseDetail.note.id), isNull(notes.deletedAt)));
    expect(remainingActiveNote).toEqual([]);
  });

  test("[criterion:B15-OFFLINE-1] sync.pull delivers knowledge_links with tombstones and sync.push updates Notes by noteId before slug", async () => {
    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();
    store.setActiveSpaceId(spaceAId);

    const pull1 = await pullSpacePages({
      store,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      fetchFn: apiFetch,
    });
    expect(pull1.requiresSignIn).toBe(false);
    const syncedNotes = store.listNotes();
    expect(syncedNotes.length).toBeGreaterThanOrEqual(1);
    const citingNote = syncedNotes.find((n) => n.slug === "spaced-synthesis");
    expect(citingNote).toBeDefined();
    if (citingNote === undefined) return;

    const pulledLinks = store.listKnowledgeLinks({
      fromType: "note",
      fromId: citingNote.id,
    });
    expect(pulledLinks.some((l) => l.to_id === hlAId)).toBe(true);

    store.enqueueNoteDraft({
      noteId: citingNote.id,
      title: "Spaced Synthesis Renamed",
      slug: "spaced-synthesis-renamed",
      bodyMarkdown: `Renamed offline with [Smart Notes](almetia://document/${docAId}?rel=supports).`,
    });

    const flush1 = await flushOutbox({
      store,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      spaceId: spaceAId,
      fetchFn: apiFetch,
    });
    expect(flush1).toEqual({
      flushedCount: 1,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    });
    expect(store.getNoteById(citingNote.id)?.slug).toBe(
      "spaced-synthesis-renamed",
    );

    const pull2 = await pullSpacePages({
      store,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      fetchFn: apiFetch,
    });
    expect(pull2.requiresSignIn).toBe(false);
    const updatedLinks = store.listKnowledgeLinks({
      fromType: "note",
      fromId: citingNote.id,
    });
    expect(updatedLinks.some((l) => l.to_id === docAId)).toBe(true);
    expect(updatedLinks.some((l) => l.to_id === hlAId)).toBe(false);

    const createCollisionResp = await app.request("/v1/sync/push", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ops: [
          {
            clientOpId: "b15-create-only-collision-1",
            kind: "note.upsert",
            createOnly: true,
            title: "Overwrite Attempt",
            slug: "spaced-synthesis-renamed",
            bodyMarkdown: "Attempted overwrite without links.",
          },
        ],
      }),
    });
    expect(createCollisionResp.status).toBe(200);
    const collisionBody = z
      .object({
        results: z.array(
          z.object({
            clientOpId: z.string(),
            status: z.string(),
            reason: z.string().optional(),
          }),
        ),
      })
      .parse(await createCollisionResp.json());
    expect(collisionBody.results[0]).toEqual({
      clientOpId: "b15-create-only-collision-1",
      status: "conflict",
      reason: "duplicate_name",
    });

    const unchangedDetailResp = await app.request(
      `/v1/notes/detail?id=${citingNote.id}`,
      {
        headers: { authorization: `Bearer ${jwtA}` },
      },
    );
    expect(unchangedDetailResp.status).toBe(200);
    const unchangedDetail = NoteDetailResponseSchema.parse(
      await unchangedDetailResp.json(),
    );
    expect(unchangedDetail.note.title).toBe("Spaced Synthesis Renamed");
    expect(unchangedDetail.outgoingLinks.some((l) => l.toId === docAId)).toBe(
      true,
    );

    wipe(store);
    expect(store.getTableRowCounts().notes).toBe(0);
    expect(store.getTableRowCounts().knowledgeLinks).toBe(0);
    store.close();
  });
});
