import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApiApp } from "@almetia/api";
import {
  bootSpaceDb,
  captureEvents,
  documents,
  highlights,
  learningEnrolments,
  notes,
  projects,
  recallCards,
  type SpaceDb,
  spaces,
  syncOps,
  withSpaceTransaction,
} from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { listFailedOutboxEntries } from "@almetia/mobile/failed-outbox";
import {
  flushOutbox,
  pullMobileDelta,
  queueOfflineDocumentProgress,
  queueOfflineProjectCreate,
  queueOfflineProjectUpdate,
  queueOfflineReview,
} from "@almetia/mobile/sync";
import { SyncPushResultSchema } from "@almetia/schemas";
import {
  createLocalSpaceStore,
  flushOutbox as flushSqliteOutbox,
  pullSpacePages,
  openAutoSqlite,
} from "@almetia/sqlite-sync";
import { and, eq, isNull, sql } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { waitForSyncVisibility } from "../sync-visibility";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_A = "aa11b110-1111-4111-8111-111111111111";
const USER_B = "bb11b110-2222-4222-8222-222222222222";

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

function pgErrorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null) {
    if ("code" in error && typeof error.code === "string") {
      return error.code;
    }
    if ("cause" in error) {
      return pgErrorCode(error.cause);
    }
  }
  return null;
}

const TokenCreateResponseSchema = z.object({
  rawToken: z.string().min(1),
});

const TrpcResultEnvelopeSchema = z.object({
  result: z.object({
    data: z.object({
      json: z.unknown(),
    }),
  }),
});

const McpToolsListSchema = z.object({
  result: z.object({
    tools: z.array(z.object({ name: z.string() })),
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

const PullResponseSchema = z.object({
  cursorXid: z.number(),
  cursorSeq: z.number(),
  nextCursor: z.object({ xid: z.number(), seq: z.number() }),
  hasMore: z.boolean(),
  documents: z.array(z.record(z.string(), z.unknown())),
  snapshots: z.array(z.record(z.string(), z.unknown())),
  highlights: z.array(z.record(z.string(), z.unknown())),
  recallCards: z.array(z.record(z.string(), z.unknown())),
  notes: z.array(z.record(z.string(), z.unknown())),
  knowledgeLinks: z.array(z.record(z.string(), z.unknown())),
  projects: z.array(z.record(z.string(), z.unknown())),
  projectItems: z.array(z.record(z.string(), z.unknown())),
  captureEvents: z.array(z.record(z.string(), z.unknown())),
});

describe("pilot-m3 B11 sync.push and capture_events pull end-to-end journey", () => {
  let spaceDb: SpaceDb;
  let spaceAId = "";
  let jwtA = "";
  let jobTransport = createInMemoryJobTransport();
  let app: ReturnType<typeof createApiApp>;

  async function apiFetch(url: string, init?: RequestInit): Promise<Response> {
    const parsed = new URL(url);
    return app.request(`${parsed.pathname}${parsed.search}`, init);
  }

  async function issuePat(
    scopes: readonly string[],
    name: string,
  ): Promise<string> {
    const resp = await app.request("/v1/space/tokens", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({ name, scopes }),
    });
    expect(resp.status).toBe(200);
    return TokenCreateResponseSchema.parse(await resp.json()).rawToken;
  }

  async function parseMcpBody(resp: Response): Promise<unknown> {
    const text = await resp.text();
    const contentType = resp.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      const dataLine = text
        .split("\n")
        .find((line) => line.startsWith("data: "));
      if (dataLine === undefined) {
        throw new Error(`Expected SSE data line in MCP response: ${text}`);
      }
      return JSON.parse(dataLine.slice("data: ".length));
    }
    return JSON.parse(text);
  }

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 8 });

    await spaceDb.client`delete from auth.users where id in (${USER_A}, ${USER_B})`;
    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${USER_A}, 'b11-a@almetia.test'),
        (${USER_B}, 'b11-b@almetia.test')
    `;

    const [spaceA] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_A))
      .limit(1);
    const [spaceB] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_B))
      .limit(1);
    if (spaceA === undefined || spaceB === undefined) {
      throw new Error("Expected auto-provisioned spaces for B11 E2E users");
    }
    spaceAId = spaceA.id;

    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const jwkPublic = {
      ...(await exportJWK(publicKey)),
      kid: "b11-e2e-key",
      alg: "ES256",
      use: "sig",
    };

    jwtA = await new SignJWT({
      role: "authenticated",
      email: "b11-a@almetia.test",
    })
      .setProtectedHeader({ alg: "ES256", kid: "b11-e2e-key" })
      .setSubject(USER_A)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);

    jobTransport = createInMemoryJobTransport();
    app = createApiApp({
      spaceDb,
      jwks: {
        jwksUrl: "https://jwks.local/b11-e2e",
        fetchFn: async () =>
          new Response(JSON.stringify({ keys: [jwkPublic] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      },
      jobTransport,
      rateLimit: { windowMs: 60_000, maxRequests: 1_000 },
    });
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id in (${USER_A}, ${USER_B})`;
    await spaceDb.close();
  });

  test("[criterion:B11-IDEM-1] [control:sync-push-idempotent] replays duplicate and intra-batch clientOpId with zero extra writes, rejects payload mismatch with op_id_conflict, and blocks sync_ops UPDATE/DELETE with 42501", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const opId = `b11-idem-proj-${Date.now()}`;
    const projectName = `B11 Idem Project ${Date.now()}`;

    const firstRestResp = await app.request("/v1/sync/push", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        ops: [
          {
            clientOpId: opId,
            kind: "project.create",
            name: projectName,
            descriptionMarkdown: "Initial body",
          },
          {
            clientOpId: opId,
            kind: "project.create",
            name: projectName,
            descriptionMarkdown: "Initial body",
          },
        ],
      }),
    });
    expect(firstRestResp.status).toBe(200);
    const firstBatch = SyncPushResultSchema.parse(await firstRestResp.json());
    expect(firstBatch.results).toHaveLength(2);
    expect(firstBatch.results[0]).toMatchObject({
      clientOpId: opId,
      kind: "project.create",
      status: "applied",
      replayed: false,
    });
    expect(firstBatch.results[1]).toMatchObject({
      clientOpId: opId,
      kind: "project.create",
      status: "applied",
      replayed: true,
    });
    const createdProjectId =
      firstBatch.results[0]?.status === "applied"
        ? firstBatch.results[0].entityId
        : null;
    expect(createdProjectId).toBeTruthy();

    const secondTrpcResp = await app.request("/trpc/sync.push", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        json: {
          ops: [
            {
              clientOpId: opId,
              kind: "project.create",
              name: projectName,
              descriptionMarkdown: "Initial body",
            },
          ],
        },
      }),
    });
    expect(secondTrpcResp.status).toBe(200);
    const trpcEnvelope = TrpcResultEnvelopeSchema.parse(
      await secondTrpcResp.json(),
    );
    const secondBatch = SyncPushResultSchema.parse(
      trpcEnvelope.result.data.json,
    );
    expect(secondBatch.results[0]).toMatchObject({
      clientOpId: opId,
      kind: "project.create",
      status: "applied",
      replayed: true,
      entityId: createdProjectId,
    });

    const mismatchResp = await app.request("/v1/sync/push", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        ops: [
          {
            clientOpId: opId,
            kind: "project.create",
            name: `${projectName} Tampered`,
            descriptionMarkdown: "Different body",
          },
        ],
      }),
    });
    expect(mismatchResp.status).toBe(200);
    const mismatchBatch = SyncPushResultSchema.parse(await mismatchResp.json());
    expect(mismatchBatch.results[0]).toMatchObject({
      clientOpId: opId,
      kind: "project.create",
      status: "rejected",
      reason: "op_id_conflict",
    });

    const matchingProjects = await spaceDb.db
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(
        and(
          eq(projects.spaceId, spaceAId),
          eq(projects.name, projectName),
          isNull(projects.deletedAt),
        ),
      );
    expect(matchingProjects).toHaveLength(1);

    let updateCode: string | null = null;
    try {
      await withSpaceTransaction(
        spaceDb,
        { userId: USER_A, role: "authenticated" },
        async (tx) => {
          await tx.execute(sql`
            update public.sync_ops
               set status = 'rejected'
             where space_id = ${spaceAId}::uuid
               and client_op_id = ${opId}
          `);
        },
      );
    } catch (error) {
      updateCode = pgErrorCode(error);
    }
    expect(updateCode).toBe("42501");

    let deleteCode: string | null = null;
    try {
      await withSpaceTransaction(
        spaceDb,
        { userId: USER_A, role: "authenticated" },
        async (tx) => {
          await tx.execute(sql`
            delete from public.sync_ops
             where space_id = ${spaceAId}::uuid
               and client_op_id = ${opId}
          `);
        },
      );
    } catch (error) {
      deleteCode = pgErrorCode(error);
    }
    expect(deleteCode).toBe("42501");

    const spaceBVisibleOps = await withSpaceTransaction(
      spaceDb,
      { userId: USER_B, role: "authenticated" },
      async (tx) => tx.select({ id: syncOps.id }).from(syncOps),
    );
    expect(spaceBVisibleOps).toHaveLength(0);
  });

  test("[criterion:B11-SCOPE-1] [control:sync-push-scopes] enforces per-op scopes across tRPC, REST, and MCP for narrow write PATs, blocks space:read PATs, and allows retry after scope upgrade", async () => {
    const seed = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [doc] = await tx
          .insert(documents)
          .values({
            spaceId: spaceAId,
            kind: "web",
            title: "B11 Scope Target Doc",
            canonicalUrl: `https://example.com/b11-scope-${Date.now()}`,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
          })
          .returning({ id: documents.id });
        const [proj] = await tx
          .insert(projects)
          .values({
            spaceId: spaceAId,
            name: `B11 Scope Protected Project ${Date.now()}`,
            descriptionMarkdown: "",
            status: "active",
          })
          .returning({ id: projects.id });
        if (doc === undefined || proj === undefined) {
          throw new Error("Failed to seed scope test rows");
        }
        return { docId: doc.id, projectId: proj.id };
      },
    );

    const highlightsPat = await issuePat(
      ["highlights:write"],
      `b11-hl-only-${Date.now()}`,
    );
    const readOnlyPat = await issuePat(
      ["space:read"],
      `b11-read-only-${Date.now()}`,
    );
    const projectsPat = await issuePat(
      ["projects:write"],
      `b11-proj-write-${Date.now()}`,
    );

    const deleteOpId = `b11-scope-del-${Date.now()}`;

    const restMixedResp = await app.request("/v1/sync/push", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${highlightsPat}`,
      },
      body: JSON.stringify({
        ops: [
          {
            clientOpId: `b11-scope-hl-rest-${Date.now()}`,
            kind: "highlight.create",
            documentId: seed.docId,
            text: "REST narrow write PAT highlight",
          },
          {
            clientOpId: deleteOpId,
            kind: "project.delete",
            id: seed.projectId,
          },
        ],
      }),
    });
    expect(restMixedResp.status).toBe(200);
    const restMixed = SyncPushResultSchema.parse(await restMixedResp.json());
    expect(restMixed.results[0]).toMatchObject({
      kind: "highlight.create",
      status: "applied",
      replayed: false,
    });
    expect(restMixed.results[1]).toMatchObject({
      clientOpId: deleteOpId,
      kind: "project.delete",
      status: "rejected",
      replayed: false,
      reason: "forbidden_scope",
      missingScopes: ["projects:write"],
    });

    const trpcMixedResp = await app.request("/trpc/sync.push", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${highlightsPat}`,
      },
      body: JSON.stringify({
        json: {
          ops: [
            {
              clientOpId: `b11-scope-hl-trpc-${Date.now()}`,
              kind: "highlight.create",
              documentId: seed.docId,
              text: "tRPC narrow write PAT highlight",
            },
            {
              clientOpId: deleteOpId,
              kind: "project.delete",
              id: seed.projectId,
            },
          ],
        },
      }),
    });
    expect(trpcMixedResp.status).toBe(200);
    const trpcMixed = SyncPushResultSchema.parse(
      TrpcResultEnvelopeSchema.parse(await trpcMixedResp.json()).result.data
        .json,
    );
    expect(trpcMixed.results[0]?.status).toBe("applied");
    expect(trpcMixed.results[1]).toMatchObject({
      clientOpId: deleteOpId,
      status: "rejected",
      reason: "forbidden_scope",
    });

    const mcpDelete = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${projectsPat}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "sync_push",
          arguments: {
            ops: [
              {
                clientOpId: deleteOpId,
                kind: "project.delete",
                id: seed.projectId,
              },
            ],
          },
        },
      }),
    });
    expect(mcpDelete.status).toBe(200);
    expect(
      McpCallResultSchema.parse(await parseMcpBody(mcpDelete)).result.isError,
    ).toBe(true);

    const updateOpId = `b11-scope-update-${Date.now()}`;
    const mcpMixedResp = await app.request("/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${highlightsPat}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "sync_push",
          arguments: {
            ops: [
              {
                clientOpId: `b11-scope-hl-mcp-${Date.now()}`,
                kind: "highlight.create",
                documentId: seed.docId,
                text: "MCP narrow write PAT highlight",
              },
              {
                clientOpId: updateOpId,
                kind: "project.update",
                id: seed.projectId,
                name: "Out of scope",
              },
            ],
          },
        },
      }),
    });
    expect(mcpMixedResp.status).toBe(200);
    const mcpCall = McpCallResultSchema.parse(await parseMcpBody(mcpMixedResp));
    expect(mcpCall.result.isError).not.toBe(true);
    const mcpMixed = SyncPushResultSchema.parse(
      JSON.parse(mcpCall.result.content[0]?.text ?? "{}"),
    );
    expect(mcpMixed.results[0]?.status).toBe("applied");
    expect(mcpMixed.results[1]).toMatchObject({
      clientOpId: updateOpId,
      kind: "project.update",
      status: "rejected",
      reason: "forbidden_scope",
      missingScopes: ["projects:write"],
    });

    const poisonedRows = await spaceDb.db
      .select({ id: syncOps.id })
      .from(syncOps)
      .where(
        and(eq(syncOps.spaceId, spaceAId), eq(syncOps.clientOpId, deleteOpId)),
      );
    expect(poisonedRows).toHaveLength(0);

    const readOnlyRestResp = await app.request("/v1/sync/push", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${readOnlyPat}`,
      },
      body: JSON.stringify({
        ops: [
          {
            clientOpId: `b11-read-only-blocked-${Date.now()}`,
            kind: "project.delete",
            id: seed.projectId,
          },
        ],
      }),
    });
    expect(readOnlyRestResp.status).toBe(403);

    const readOnlyMcpToolsResp = await app.request("/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${readOnlyPat}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      }),
    });
    expect(readOnlyMcpToolsResp.status).toBe(200);
    const mcpTools = McpToolsListSchema.parse(
      await parseMcpBody(readOnlyMcpToolsResp),
    );
    expect(mcpTools.result.tools.map((tool) => tool.name).sort()).toEqual([
      "billing_status",
      "metrics_weekly_loop",
      "space_me",
      "sync_pull",
      "telegram_status",
    ]);

    const upgradedResp = await app.request("/v1/sync/push", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${projectsPat}`,
      },
      body: JSON.stringify({
        ops: [
          {
            clientOpId: deleteOpId,
            kind: "project.delete",
            id: seed.projectId,
          },
        ],
      }),
    });
    expect(upgradedResp.status).toBe(200);
    const upgraded = SyncPushResultSchema.parse(await upgradedResp.json());
    expect(upgraded.results[0]).toMatchObject({
      clientOpId: deleteOpId,
      kind: "project.delete",
      status: "applied",
      replayed: false,
      entityId: seed.projectId,
    });

    const [deletedProj] = await spaceDb.db
      .select({ deletedAt: projects.deletedAt })
      .from(projects)
      .where(eq(projects.id, seed.projectId))
      .limit(1);
    expect(deletedProj?.deletedAt).not.toBeNull();
  });

  test("[criterion:B11-CONFLICT-1] [control:sync-push-conflicts] returns stale_base conflicts with server records under skewed clocks, target_conflict for standalone Highlight collisions, and applies sibling ops", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const uniq = Date.now();
    const noteSlug = `b11-conflict-note-${uniq}`;

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [doc] = await tx
          .insert(documents)
          .values({
            spaceId: spaceAId,
            kind: "web",
            title: "Conflict Doc",
            canonicalUrl: `https://example.com/b11-conflict-${uniq}`,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
          })
          .returning({
            id: documents.id,
            updatedAt: documents.updatedAt,
            syncSeq: documents.syncSeq,
          });
        const [proj] = await tx
          .insert(projects)
          .values({
            spaceId: spaceAId,
            name: `Conflict Project ${uniq}`,
            descriptionMarkdown: "v1",
            status: "active",
          })
          .returning({
            id: projects.id,
            updatedAt: projects.updatedAt,
            syncSeq: projects.syncSeq,
          });
        const [note] = await tx
          .insert(notes)
          .values({
            spaceId: spaceAId,
            slug: noteSlug,
            title: "Note v1",
            bodyMarkdown: "Original note body",
          })
          .returning({
            id: notes.id,
            updatedAt: notes.updatedAt,
            syncSeq: notes.syncSeq,
          });
        if (doc === undefined || proj === undefined || note === undefined) {
          throw new Error("Failed to seed conflict rows");
        }
        return { doc, proj, note };
      },
    );

    const staleUpdatedAt = new Date(
      seeded.doc.updatedAt.getTime() - 60_000,
    ).toISOString();

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        await tx
          .update(documents)
          .set({
            readingStatus: "archived",
            brainStatus: "evergreen",
            updatedAt: new Date(seeded.doc.updatedAt.getTime() + 10_000),
          })
          .where(eq(documents.id, seeded.doc.id));
        await tx
          .update(projects)
          .set({
            name: `Conflict Project v2 ${uniq}`,
            descriptionMarkdown: "Authoritative v2",
            updatedAt: new Date(seeded.proj.updatedAt.getTime() + 10_000),
          })
          .where(eq(projects.id, seeded.proj.id));
        await tx
          .update(notes)
          .set({
            title: "Note v2 Authoritative",
            bodyMarkdown: "Server v2 body",
            updatedAt: new Date(seeded.note.updatedAt.getTime() + 10_000),
          })
          .where(eq(notes.id, seeded.note.id));
      },
    );

    const standaloneSeedResp = await app.request("/v1/sync/push", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        ops: [
          {
            clientOpId: `b11-sa-seed-${uniq}`,
            kind: "highlight.standalone.create",
            text: `Unique standalone text ${uniq}`,
            provenance: "verified",
            attributedTo: "Original Author",
          },
        ],
      }),
    });
    expect(standaloneSeedResp.status).toBe(200);
    const standaloneSeed = SyncPushResultSchema.parse(
      await standaloneSeedResp.json(),
    );
    const existingStandaloneId =
      standaloneSeed.results[0]?.status === "applied"
        ? standaloneSeed.results[0].entityId
        : null;
    expect(existingStandaloneId).toBeTruthy();

    const conflictBatchResp = await app.request("/v1/sync/push", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        ops: [
          {
            clientOpId: `b11-stale-doc-${uniq}`,
            kind: "document.triage",
            documentId: seeded.doc.id,
            readingStatus: "later",
            baseUpdatedAt: staleUpdatedAt,
            baseSyncSeq: seeded.doc.syncSeq,
          },
          {
            clientOpId: `b11-stale-proj-${uniq}`,
            kind: "project.update",
            id: seeded.proj.id,
            name: `Stale Client Rename ${uniq}`,
            baseUpdatedAt: staleUpdatedAt,
            baseSyncSeq: seeded.proj.syncSeq,
          },
          {
            clientOpId: `b11-stale-note-${uniq}`,
            kind: "note.upsert",
            slug: noteSlug,
            title: "Stale Client Note",
            bodyMarkdown: "Should not overwrite v2",
            baseUpdatedAt: staleUpdatedAt,
            baseSyncSeq: seeded.note.syncSeq,
          },
          {
            clientOpId: `b11-sa-collide-${uniq}`,
            kind: "highlight.standalone.create",
            text: `Unique standalone text ${uniq}`,
            provenance: "secondhand",
            attributedTo: "Conflicting Author",
          },
          {
            clientOpId: `b11-sibling-ok-${uniq}`,
            kind: "project.create",
            name: `Sibling Survivor ${uniq}`,
            descriptionMarkdown: "Applied alongside conflicts",
          },
        ],
      }),
    });
    expect(conflictBatchResp.status).toBe(200);
    const conflictBatch = SyncPushResultSchema.parse(
      await conflictBatchResp.json(),
    );

    expect(conflictBatch.results[0]).toMatchObject({
      kind: "document.triage",
      status: "conflict",
      reason: "stale_base",
    });
    expect(
      conflictBatch.results[0]?.status === "conflict"
        ? conflictBatch.results[0].serverRecord
        : undefined,
    ).toMatchObject({
      id: seeded.doc.id,
      readingStatus: "archived",
      brainStatus: "evergreen",
    });

    expect(conflictBatch.results[1]).toMatchObject({
      kind: "project.update",
      status: "conflict",
      reason: "stale_base",
    });
    expect(
      conflictBatch.results[1]?.status === "conflict"
        ? conflictBatch.results[1].serverRecord
        : undefined,
    ).toMatchObject({
      id: seeded.proj.id,
      name: `Conflict Project v2 ${uniq}`,
    });

    expect(conflictBatch.results[2]).toMatchObject({
      kind: "note.upsert",
      status: "conflict",
      reason: "stale_base",
    });
    expect(
      conflictBatch.results[2]?.status === "conflict"
        ? conflictBatch.results[2].serverRecord
        : undefined,
    ).toMatchObject({
      id: seeded.note.id,
      title: "Note v2 Authoritative",
    });

    expect(conflictBatch.results[3]).toMatchObject({
      kind: "highlight.standalone.create",
      status: "conflict",
      reason: "target_conflict",
      existingHighlightId: existingStandaloneId,
    });

    expect(conflictBatch.results[4]).toMatchObject({
      kind: "project.create",
      status: "applied",
      replayed: false,
    });

    const [docAfter] = await spaceDb.db
      .select({ readingStatus: documents.readingStatus })
      .from(documents)
      .where(eq(documents.id, seeded.doc.id))
      .limit(1);
    const [noteAfter] = await spaceDb.db
      .select({ title: notes.title })
      .from(notes)
      .where(eq(notes.id, seeded.note.id))
      .limit(1);
    expect(docAfter?.readingStatus).toBe("archived");
    expect(noteAfter?.title).toBe("Note v2 Authoritative");
  });

  test("[criterion:B11-CAPTURE-1] [control:sync-pull-captures] resolves deleted-Project capture.create to Inbox or project_not_found and pulls capture_events metadata without raw payload below xmin", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const uniq = Date.now();

    const [deletedProject] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) =>
        tx
          .insert(projects)
          .values({
            spaceId: spaceAId,
            name: `Deleted Destination ${uniq}`,
            descriptionMarkdown: "",
            status: "active",
            deletedAt: new Date(),
          })
          .returning({ id: projects.id }),
    );
    if (deletedProject === undefined) {
      throw new Error("Expected deleted destination Project");
    }

    const jobsBefore = jobTransport.runs.length;
    const pushResp = await app.request("/v1/sync/push", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        ops: [
          {
            clientOpId: `b11-cap-fallback-${uniq}`,
            kind: "capture.create",
            provider: "ios_share",
            url: `https://example.com/b11-fallback-inbox-${uniq}`,
            title: "Fallback To Inbox Article",
            projectId: deletedProject.id,
            fallbackToInbox: true,
          },
          {
            clientOpId: `b11-cap-strict-${uniq}`,
            kind: "capture.create",
            provider: "web_clip",
            url: `https://example.com/b11-strict-fail-${uniq}`,
            title: "Strict Missing Project Article",
            projectId: deletedProject.id,
            fallbackToInbox: false,
          },
        ],
      }),
    });
    expect(pushResp.status).toBe(200);
    const pushRes = SyncPushResultSchema.parse(await pushResp.json());

    expect(pushRes.results[0]).toMatchObject({
      kind: "capture.create",
      status: "applied",
      replayed: false,
      resolvedToInbox: true,
    });
    expect(pushRes.results[1]).toMatchObject({
      kind: "capture.create",
      status: "rejected",
      reason: "project_not_found",
    });
    expect(jobTransport.runs.length).toBeGreaterThan(jobsBefore);

    const captureEventId =
      pushRes.results[0]?.status === "applied"
        ? pushRes.results[0].captureEventId
        : null;
    expect(captureEventId).toBeTruthy();

    const [storedCapture] = await spaceDb.db
      .select({
        resolvedToInbox: captureEvents.resolvedToInbox,
        payload: captureEvents.payload,
      })
      .from(captureEvents)
      .where(eq(captureEvents.id, captureEventId ?? ""))
      .limit(1);
    expect(storedCapture?.resolvedToInbox).toBe(true);
    expect(storedCapture?.payload).not.toBeNull();

    await waitForSyncVisibility(spaceDb);
    const pullResp = await app.request(
      "/v1/sync/pull?sinceXid=0&sinceSeq=0&limit=500",
      {
        headers: { authorization: `Bearer ${jwtA}` },
      },
    );
    expect(pullResp.status).toBe(200);
    const pulled = PullResponseSchema.parse(await pullResp.json());
    const pulledCapture = pulled.captureEvents.find(
      (row) => row.id === captureEventId,
    );
    expect(pulledCapture).toBeDefined();
    expect(pulledCapture?.resolvedToInbox).toBe(true);
    for (const row of pulled.captureEvents) {
      expect("payload" in row).toBe(false);
    }
  });

  test("[criterion:B11-SQLITE-1] [control:sqlite-push-outbox] migrates legacy M2 outbox rows with typed ops, suppresses review xmin lag, writes 0 rows on AbortSignal, surfaces failures, returns reading_progress, and wipes to 0 rows", async () => {
    const uniq = Date.now();
    const nowIso = "2026-11-30T15:00:00.000Z";

    const seeded = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [doc] = await tx
          .insert(documents)
          .values({
            spaceId: spaceAId,
            kind: "web",
            title: "SQLite Push Journey Doc",
            canonicalUrl: `https://example.com/b11-sqlite-${uniq}`,
            readingStatus: "inbox",
            brainStatus: "evergreen",
            fetchStatus: "ready",
            readingProgress: 0.1,
          })
          .returning({ id: documents.id });
        const [proj] = await tx
          .insert(projects)
          .values({
            spaceId: spaceAId,
            name: `SQLite Stale Project ${uniq}`,
            descriptionMarkdown: "v1",
            status: "active",
          })
          .returning({
            id: projects.id,
            syncSeq: projects.syncSeq,
            updatedAt: projects.updatedAt,
          });
        if (doc === undefined || proj === undefined) {
          throw new Error("Expected seeded SQLite doc and project");
        }
        const [hl] = await tx
          .insert(highlights)
          .values({
            spaceId: spaceAId,
            documentId: doc.id,
            text: `SQLite review highlight ${uniq}`,
            contentHash: `b11-sqlite-hl-${uniq}`,
            color: "amber",
          })
          .returning({ id: highlights.id });
        if (hl === undefined) {
          throw new Error("Expected seeded highlight");
        }
        const [card] = await tx
          .insert(recallCards)
          .values({
            spaceId: spaceAId,
            highlightId: hl.id,
            mode: "cloze",
            front: "SQLite review prompt",
            dueAt: new Date("2026-11-30T10:00:00.000Z"),
            reps: 0,
            muted: false,
          })
          .returning({ id: recallCards.id });
        if (card === undefined) {
          throw new Error("Expected seeded recall card");
        }
        await tx.insert(learningEnrolments).values({
          spaceId: spaceAId,
          highlightId: hl.id,
          status: "active",
        });
        return { docId: doc.id, proj, cardId: card.id };
      },
    );

    const driver = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(driver);
    store.initSchema();

    await pullMobileDelta({
      store,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      nowIso,
      fetchFn: apiFetch,
    });

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        await tx
          .update(projects)
          .set({
            name: `SQLite Newer Server Project ${uniq}`,
            updatedAt: new Date(seeded.proj.updatedAt.getTime() + 15_000),
          })
          .where(eq(projects.id, seeded.proj.id));
      },
    );

    store.enqueueOutbox(
      `legacy-save-${uniq}`,
      "save_url",
      {
        url: `https://example.com/b11-legacy-m2-${uniq}`,
        title: "Legacy M2 Save",
        idempotencyKey: "extra-legacy-key",
      },
      { spaceId: spaceAId },
    );
    store.enqueueOutbox(
      `legacy-hl-${uniq}`,
      "create_highlight",
      {
        documentId: seeded.docId,
        text: `Legacy M2 Highlight ${uniq}`,
        contentHash: "legacy-hash-stripped",
      },
      { spaceId: spaceAId },
    );
    const queuedReview = queueOfflineReview(store, {
      cardId: seeded.cardId,
      rating: 3,
      reviewedAt: nowIso,
      spaceId: spaceAId,
    });
    queueOfflineDocumentProgress(store, {
      id: `typed-progress-${uniq}`,
      documentId: seeded.docId,
      readingProgress: 0.72,
      spaceId: spaceAId,
    });
    queueOfflineProjectCreate(store, {
      id: `typed-proj-create-${uniq}`,
      name: `SQLite Typed Project ${uniq}`,
      spaceId: spaceAId,
    });
    queueOfflineProjectUpdate(store, {
      clientOpId: `typed-proj-stale-${uniq}`,
      id: seeded.proj.id,
      name: "Stale Offline Rename",
      baseUpdatedAt: new Date(
        seeded.proj.updatedAt.getTime() - 60_000,
      ).toISOString(),
      baseSyncSeq: seeded.proj.syncSeq,
      spaceId: spaceAId,
    });

    const flushReport = await flushOutbox({
      store,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      nowIso,
      fetchFn: apiFetch,
    });
    expect(flushReport).toEqual({
      flushedCount: 5,
      failedCount: 1,
      queuedCount: 0,
      requiresSignIn: false,
    });

    expect(store.listDueRecallCards(nowIso, 15).map((c) => c.id)).not.toContain(
      seeded.cardId,
    );
    expect(
      driver.all("select card_id from acknowledged_reviews where card_id = ?", [
        seeded.cardId,
      ]),
    ).toHaveLength(1);
    expect(store.getOutboxItem(queuedReview.eventId)).toBeNull();

    const failedRows = store.listOutbox({
      spaceId: spaceAId,
      status: "failed",
    });
    expect(failedRows.map((row) => row.id)).toEqual([
      `typed-proj-stale-${uniq}`,
    ]);
    const formattedFailed = listFailedOutboxEntries(store, spaceAId);
    expect(formattedFailed).toMatchObject([
      {
        id: `typed-proj-stale-${uniq}`,
        kind: "project.update",
        label: "Project edit",
      },
    ]);
    expect(formattedFailed[0]?.reason).toContain("stale_base");

    await pullMobileDelta({
      store,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      nowIso,
      fetchFn: apiFetch,
    });
    const localDoc = store
      .listDocuments()
      .find((doc) => doc.id === seeded.docId);
    expect(localDoc?.reading_progress).toBeCloseTo(0.72, 2);

    const dupProjectName = `Recoverable Duplicate ${uniq}`;
    const blockerResp = await apiFetch("http://api.local/v1/projects", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({ name: dupProjectName }),
    });
    expect(blockerResp.status).toBe(200);
    const blockerProject = z
      .object({ project: z.object({ id: z.uuid() }) })
      .parse(await blockerResp.json()).project;

    const retryDupOpId = `dup-proj-retry-${uniq}`;
    queueOfflineProjectCreate(store, {
      id: retryDupOpId,
      name: dupProjectName,
      spaceId: spaceAId,
    });
    const dupFlush = await flushSqliteOutbox({
      store,
      spaceId: spaceAId,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      nowIso,
      fetchFn: apiFetch,
    });
    expect(dupFlush.failedCount).toBe(1);
    expect(store.getOutboxItem(retryDupOpId)?.status).toBe("failed");

    const deleteBlockerResp = await apiFetch("http://api.local/v1/sync/push", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({
        ops: [
          {
            clientOpId: `del-blocker-${uniq}`,
            kind: "project.delete",
            id: blockerProject.id,
          },
        ],
      }),
    });
    expect(deleteBlockerResp.status).toBe(200);

    store.retry(retryDupOpId);
    const recoveredDupFlush = await flushSqliteOutbox({
      store,
      spaceId: spaceAId,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      nowIso,
      fetchFn: apiFetch,
    });
    expect(recoveredDupFlush).toEqual({
      flushedCount: 1,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    });
    expect(store.getOutboxItem(retryDupOpId)).toBeNull();

    const abortOpId = `abort-op-${uniq}`;
    queueOfflineProjectCreate(store, {
      id: abortOpId,
      name: `Aborted Flush Project ${uniq}`,
      spaceId: spaceAId,
    });
    const abortController = new AbortController();
    const abortedReport = await flushSqliteOutbox({
      store,
      spaceId: spaceAId,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      nowIso,
      signal: abortController.signal,
      fetchFn: async (url, init) => {
        const resp = await apiFetch(url, init);
        abortController.abort();
        return resp;
      },
    });
    expect(abortedReport.flushedCount).toBe(0);
    expect(store.getOutboxItem(abortOpId)?.status).toBe("queued");

    store.wipe();
    expect(store.getTableRowCounts()).toEqual({
      documents: 0,
      documentSnapshots: 0,
      highlights: 0,
      recallCards: 0,
      notes: 0,
      knowledgeLinks: 0,
      projects: 0,
      projectItems: 0,
      captureEvents: 0,
      learningEnrolments: 0,
      reviewEvents: 0,
      syncMeta: 0,
      syncOutbox: 0,
    });

    store.close();
  });
  test("two phones keep converted passages after a lost reply and reject the earlier delete [control:mobile-two-clocks]", async () => {
    const spaceId = spaceAId;
    const documentId = randomUUID(),
      first = randomUUID(),
      second = randomUUID(),
      card = randomUUID();
    const q = spaceDb.client;
    await q`insert into public.documents(id,space_id,title,kind,reading_status) values (${documentId},${spaceId},'Offline reading','web','archived')`;
    await q`insert into public.highlights(id,space_id,document_id,text,content_hash) values (${first},${spaceId},${documentId},'Two devices',${first}),(${second},${spaceId},${documentId},'One source',${second})`;
    await q`insert into public.learning_enrolments(space_id,highlight_id) values(${spaceId},${first})`;
    await q`insert into public.recall_cards(id,space_id,highlight_id,front,due_at) values(${card},${spaceId},${first},'Which devices?', '2027-01-21T08:00:00.000Z')`;
    await waitForSyncVisibility(spaceDb);
    const dir = mkdtempSync(join(tmpdir(), "b07-pilot-"));
    async function device(filename: string) {
      const store = createLocalSpaceStore(
        await openAutoSqlite(join(dir, filename)),
      );
      store.initSchema();
      store.setActiveSpaceOwner(spaceId, USER_A);
      return store;
    }
    let reader = await device("reader.db");
    const other = await device("other.db");
    const options = {
      spaceId,
      apiBaseUrl: "http://api.local",
      authToken: jwtA,
      fetchFn: apiFetch,
    };
    const slow = "2024-01-01T00:00:00.000Z";
    const fast = "2030-05-01T00:00:00.000Z";
    try {
      for (const store of [reader, other])
        await pullSpacePages({ ...options, store });
      const keep = {
        kind: "delete_document",
        documentId,
        includeHighlights: false,
      } as const;
      const stale = { kind: "delete_highlight", highlightId: first } as const;
      const documentRows = reader.removalRevisions(keep);
      const previous = other.removalRevisions(stale);
      if (!documentRows || !previous)
        throw new Error("Missing offline preview");
      expect(
        documentRows.filter((row) => row.kind === "highlight"),
      ).toHaveLength(2);
      const clientOpId = randomUUID();
      reader.enqueueSyncOp(
        {
          kind: "removal.confirm",
          action: keep,
          clientOpId,
          spaceId,
          basis: { kind: "cached", rows: documentRows },
        },
        { spaceId, createdAtIso: slow },
      );
      const deleteId = randomUUID();
      other.enqueueSyncOp(
        {
          kind: "removal.confirm",
          action: stale,
          clientOpId: deleteId,
          spaceId,
          basis: { kind: "cached", rows: previous },
        },
        { spaceId, createdAtIso: fast },
      );
      const replies: unknown[] = [];
      const lost = await flushSqliteOutbox({
        ...options,
        store: reader,
        nowIso: slow,
        fetchFn: async (url, init) => {
          const response = await apiFetch(url, init);
          replies.push(await response.json());
          throw new Error("Connection closed after server commit");
        },
      });
      const firstReply = SyncPushResultSchema.parse(replies[0]);
      expect(replies).toHaveLength(1);
      expect(firstReply.results).toEqual([
        {
          clientOpId,
          status: "applied",
          replayed: false,
          entityId: documentId,
          kind: "removal.confirm",
          serverRecord: {
            spaceId,
            action: keep,
            highlightCount: 2,
            cardCount: 1,
            enrolmentCount: 1,
            appliedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
          },
        },
      ]);
      expect(lost.queuedCount).toBe(1);
      reader.close();
      reader = await device("reader.db");
      expect(reader.getOutboxItem(clientOpId)?.dispatched).toBe(1);
      const retry = await flushSqliteOutbox({
        ...options,
        store: reader,
        nowIso: "2024-01-02T00:00:00.000Z",
        fetchFn: async (url, init) => {
          const response = await apiFetch(url, init);
          replies.push(await response.clone().json());
          return response;
        },
      });
      expect(replies).toHaveLength(2);
      expect(SyncPushResultSchema.parse(replies[1]).results).toEqual(
        firstReply.results.map((result) => ({ ...result, replayed: true })),
      );
      expect(retry.flushedCount).toBe(1);
      const blocked = await flushSqliteOutbox({
        ...options,
        store: other,
        nowIso: fast,
      });
      expect(blocked.failedCount).toBe(1);
      expect(other.getOutboxItem(deleteId)?.error_reason).toContain(
        "stale_base",
      );
      await waitForSyncVisibility(spaceDb);
      for (const store of [reader, other]) {
        await pullSpacePages({ ...options, store });
        expect(store.getDocumentById(documentId)).toBeNull();
        for (const id of [first, second])
          expect(store.getHighlightById(id, spaceId)).toMatchObject({
            document_id: null,
            converted_from_document_id: documentId,
          });
        expect(
          store.listRecallCards().find((row) => row.id === card),
        ).toMatchObject({ due_at: "2027-01-21T08:00:00.000Z", reps: 0 });
      }
      const next = reader.removalRevisions(stale);
      if (!next) throw new Error("Missing converted passage");
      reader.enqueueSyncOp(
        {
          kind: "removal.confirm",
          action: stale,
          clientOpId: randomUUID(),
          spaceId,
          basis: { kind: "cached", rows: next },
        },
        { spaceId, createdAtIso: slow },
      );
      expect(
        (await flushSqliteOutbox({ ...options, store: reader, nowIso: slow }))
          .flushedCount,
      ).toBe(1);
      await waitForSyncVisibility(spaceDb);
      await pullSpacePages({ ...options, store: other });
      expect(other.getHighlightById(first, spaceId)).toBeNull();
      expect(other.getHighlightById(second, spaceId)?.text).toBe("One source");
      expect(other.listRecallCards().some((row) => row.id === card)).toBe(
        false,
      );
    } finally {
      reader.close();
      other.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
