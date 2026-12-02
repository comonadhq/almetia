import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { createApiApp } from "@almetia/api";
import { bootSpaceDb, type SpaceDb } from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  API_SCOPES,
  ClientEventIdSchema,
  type ObservedReviewEvidence,
  PendingAgentReviewSchema,
  ReviewEventOutcomeSchema,
} from "@almetia/schemas";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const RecordEventsStructuredSchema = z.object({
  outcomes: z.array(ReviewEventOutcomeSchema),
});

const ListPendingResponseSchema = z.object({
  pendingReviews: z.array(PendingAgentReviewSchema),
});

const ResolvePendingResponseSchema = z.object({
  pendingReview: PendingAgentReviewSchema,
  eventId: z.uuid().nullable(),
  card: z
    .object({
      id: z.uuid(),
      reps: z.number().int(),
      stability: z.number(),
      dueAt: z.iso.datetime(),
    })
    .nullable(),
});

async function connectMcpClient(mcpUrl: string, accessToken: string) {
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: { authorization: `Bearer ${accessToken}` },
    },
  });
  const client = new Client({
    name: "almetia-b21-e2e-client",
    version: "1.0.0",
  });
  const adapter: Transport = {
    start: () => transport.start(),
    send: (message, options) => transport.send(message, options),
    close: () => transport.close(),
    setProtocolVersion: (version) => transport.setProtocolVersion(version),
  };
  Object.defineProperties(adapter, {
    onclose: {
      enumerable: true,
      get: () => transport.onclose,
      set: (fn: StreamableHTTPClientTransport["onclose"]) => {
        if (fn === undefined) delete transport.onclose;
        else transport.onclose = fn;
      },
    },
    onerror: {
      enumerable: true,
      get: () => transport.onerror,
      set: (fn: StreamableHTTPClientTransport["onerror"]) => {
        if (fn === undefined) delete transport.onerror;
        else transport.onerror = fn;
      },
    },
    onmessage: {
      enumerable: true,
      get: () => transport.onmessage,
      set: (fn: StreamableHTTPClientTransport["onmessage"]) => {
        if (fn === undefined) delete transport.onmessage;
        else transport.onmessage = fn;
      },
    },
  });
  await client.connect(adapter);
  return {
    client,
    close: async () => {
      await client.close();
      await transport.close();
    },
  };
}

describe("B21 M6 E2E observed agent reviews across MCP, REST, and PostgreSQL", () => {
  const userId = randomUUID();
  const projectA = randomUUID();
  const projectB = randomUUID();
  const hlA = randomUUID();
  const hlB = randomUUID();
  const cardA = randomUUID();
  const cardB = randomUUID();
  const patId = randomUUID();
  const agentToken = `alm_pat_${randomUUID()}`;

  let db: SpaceDb;
  let spaceId = "";
  let grantId = "";
  let ownerJwt = "";
  let baseUrl = "";
  let server: ReturnType<typeof Bun.serve> | null = null;

  beforeAll(async () => {
    db = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    await db.client`insert into auth.users (id, email) values (${userId}, ${`b21-e2e-${userId}@almetia.test`})`;
    const [space] = await db.client<{ id: string }[]>`
      select id from public.spaces where owner_id = ${userId}
    `;
    if (space === undefined) throw new Error("Missing Space for B21 E2E user");
    spaceId = space.id;

    await db.client`insert into public.projects (id, space_id, name) values
      (${projectA}, ${spaceId}, 'B21 E2E Project A'),
      (${projectB}, ${spaceId}, 'B21 E2E Project B')`;
    await db.client`insert into public.highlights (id, space_id, document_id, text, provenance, content_hash) values
      (${hlA}, ${spaceId}, null, 'Active retrieval builds resilient recall curves.', 'verified', 'b21-e2e-hl-a'),
      (${hlB}, ${spaceId}, null, 'Private Project B highlight outside recall grant.', 'verified', 'b21-e2e-hl-b')`;
    await db.client`insert into public.project_items (space_id, project_id, highlight_id) values
      (${spaceId}, ${projectA}, ${hlA}),
      (${spaceId}, ${projectB}, ${hlB})`;
    await db.client`insert into public.learning_enrolments (space_id, highlight_id, status) values
      (${spaceId}, ${hlA}, 'active'),
      (${spaceId}, ${hlB}, 'active')`;
    await db.client`insert into public.recall_cards (id, space_id, highlight_id, mode, front, back, due_at) values
      (${cardA}, ${spaceId}, ${hlA}, 'qa', 'What builds resilient recall curves?', 'Active retrieval', now() - interval '1 hour'),
      (${cardB}, ${spaceId}, ${hlB}, 'qa', 'Private B card', 'Private B answer', now() - interval '1 hour')`;

    await db.client`
      insert into private.api_tokens (id, space_id, name, token_hash, scopes)
      values (${patId}, ${spaceId}, 'B21 E2E Agent PAT', ${sha256Hex(agentToken)}, ${[...API_SCOPES]})
    `;

    const kp = await generateKeyPair("ES256");
    const jwk = await exportJWK(kp.publicKey);
    jwk.kid = "b21-e2e-key";
    jwk.alg = "ES256";
    jwk.use = "sig";

    ownerJwt = await new SignJWT({ sub: userId, role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "b21-e2e-key" })
      .setIssuer("https://supabase.local/auth/v1")
      .setAudience("authenticated")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(kp.privateKey);

    const jwksFetch = (async () =>
      new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const app = createApiApp({
      spaceDb: db,
      jwks: { jwksUrl: "https://jwks.local/b21-e2e", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => app.fetch(request),
    });
    baseUrl = `http://127.0.0.1:${String(server.port)}`;

    const grantResp = await fetch(`${baseUrl}/v1/grants`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ownerJwt}`,
      },
      body: JSON.stringify({
        label: "B21 Retrieval Coach",
        projectIds: [projectA],
        operations: ["recall:write"],
        expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
        credential: { kind: "pat", apiTokenId: patId },
      }),
    });
    expect(grantResp.status).toBe(200);
    grantId = z.object({ id: z.uuid() }).parse(await grantResp.json()).id;
  });

  afterAll(async () => {
    if (server !== null) {
      server.stop(true);
    }
    await db.client`delete from auth.users where id = ${userId}`;
    await db.close();
  });

  test("enforces SQL append-only review_events, 9-column recall_cards grant, and agent evidence constraint [criterion:B21-SQL-1] [control:b21-sql-invariants]", async () => {
    const claims = JSON.stringify({
      sub: userId,
      role: "almetia_agent",
      grant_id: grantId,
    });

    const runAgentSqlExpectCode = async (
      fn: (tx: SpaceDb["client"]) => Promise<unknown>,
    ): Promise<string | null> => {
      try {
        await db.client.begin(async (tx) => {
          await tx`select set_config('request.jwt.claims', ${claims}, true)`;
          await tx`set local role almetia_agent`;
          await fn(tx as unknown as SpaceDb["client"]);
        });
        return null;
      } catch (error) {
        return typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : null;
      }
    };

    expect(
      await runAgentSqlExpectCode(
        (tx) =>
          tx`update public.recall_cards set front = 'tampered' where id = ${cardA}::uuid`,
      ),
    ).toBe("42501");

    expect(
      await runAgentSqlExpectCode(
        (tx) => tx`
          insert into public.review_events (
            space_id, client_event_id, mode, highlight_id, card_id, rating, reviewed_at, grant_id, evidence
          ) values (
            ${spaceId}::uuid, ${randomUUID()}::uuid, 'recall', ${hlA}::uuid, ${cardA}::uuid, 3, now(), ${grantId}::uuid, null
          )
        `,
      ),
    ).toBe("42501");

    let checkConstraintCode: string | null = null;
    try {
      await db.client`
        insert into public.review_events (
          space_id, client_event_id, mode, highlight_id, card_id, rating, reviewed_at, grant_id, evidence
        ) values (
          ${spaceId}::uuid, ${randomUUID()}::uuid, 'recall', ${hlA}::uuid, ${cardA}::uuid, 3, now(), ${grantId}::uuid, null
        )
      `;
    } catch (error) {
      checkConstraintCode =
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : null;
    }
    expect(checkConstraintCode).toBe("23514");

    expect(
      await runAgentSqlExpectCode(
        (tx) =>
          tx`update public.review_events set rating = 1 where space_id = ${spaceId}::uuid`,
      ),
    ).toBe("42501");
  });

  test("executes MCP clear recall fold, missing-evidence 400, submitReview 403, and exposure/reflect audit [criterion:B21-CLEAR-1] [prop:b21-evidence-required] [control:b21-evidence-required] [prop:b21-exposure-reflect-audit] [control:b21-exposure-reflect-audit]", async () => {
    const mcp = await connectMcpClient(`${baseUrl}/mcp`, agentToken);
    try {
      const listed = await mcp.client.listTools();
      const toolNames = listed.tools.map((t) => t.name);
      expect(toolNames).toContain("review_record_events");
      expect(toolNames).not.toContain("recall_submit_review");
      expect(toolNames).not.toContain("review_list_pending_agent_reviews");
      expect(toolNames).not.toContain("review_resolve_pending_agent_review");

      const legacyResp = await fetch(`${baseUrl}/v1/recall/review`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${agentToken}`,
        },
        body: JSON.stringify({ cardId: cardA, rating: 3 }),
      });
      expect(legacyResp.status).toBe(403);

      const nowIso = new Date().toISOString();

      const restMissingEvidence = await fetch(`${baseUrl}/v1/review/events`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${agentToken}`,
        },
        body: JSON.stringify({
          events: [
            {
              mode: "recall",
              clientEventId: randomUUID(),
              cardId: cardA,
              rating: 3,
              reviewedAt: nowIso,
            },
          ],
        }),
      });
      expect(restMissingEvidence.status).toBe(400);
      expect(await restMissingEvidence.text()).toContain("evidence_required");

      const readMcpError = async (
        call: () => Promise<Awaited<ReturnType<typeof mcp.client.callTool>>>,
      ): Promise<string> => {
        try {
          const result = await call();
          expect(result.isError).toBe(true);
          const content = Array.isArray(result.content) ? result.content : [];
          return content
            .map((item) =>
              typeof item === "object" &&
              item !== null &&
              "text" in item &&
              typeof item.text === "string"
                ? item.text
                : "",
            )
            .join("\n");
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      };

      const missingEvidenceErr = await readMcpError(() =>
        mcp.client.callTool({
          name: "review_record_events",
          arguments: {
            events: [
              {
                mode: "recall",
                clientEventId: randomUUID(),
                cardId: cardA,
                rating: 3,
                reviewedAt: nowIso,
              },
            ],
          },
        }),
      );
      expect(missingEvidenceErr).toContain("evidence_required");

      const rediscoverErr = await readMcpError(() =>
        mcp.client.callTool({
          name: "review_record_events",
          arguments: {
            events: [
              {
                mode: "rediscover",
                clientEventId: randomUUID(),
                subject: { kind: "highlight", highlightId: hlA },
                reviewedAt: nowIso,
              },
            ],
          },
        }),
      );
      expect(rediscoverErr).toContain("mode_not_allowed");

      const clearId = ClientEventIdSchema.parse(randomUUID());
      const clearEvidence: ObservedReviewEvidence = {
        prompt: "What builds resilient recall curves?",
        userResponse: "Active retrieval builds resilient recall curves.",
        rationale: "Exact recall without scaffolding.",
        confidence: "clear",
      };
      const clearResult = await mcp.client.callTool({
        name: "review_record_events",
        arguments: {
          events: [
            {
              mode: "recall",
              clientEventId: clearId,
              cardId: cardA,
              rating: 3,
              reviewedAt: nowIso,
              durationMs: 3100,
              evidence: clearEvidence,
            },
          ],
        },
      });
      const clearParsed = RecordEventsStructuredSchema.parse(
        clearResult.structuredContent,
      );
      expect(clearParsed.outcomes[0]?.status).toBe("recorded");
      if (clearParsed.outcomes[0]?.status === "recorded") {
        expect(clearParsed.outcomes[0].card?.reps).toBe(1);
        expect(clearParsed.outcomes[0].card?.stability).toBeGreaterThan(0);
      }

      const replayClear = await mcp.client.callTool({
        name: "review_record_events",
        arguments: {
          events: [
            {
              mode: "recall",
              clientEventId: clearId,
              cardId: cardA,
              rating: 3,
              reviewedAt: nowIso,
              durationMs: 3100,
              evidence: clearEvidence,
            },
          ],
        },
      });
      expect(
        RecordEventsStructuredSchema.parse(replayClear.structuredContent)
          .outcomes[0]?.status,
      ).toBe("duplicate");

      const [beforeNonRecall] = await db.client<
        { reps: number; stability: number; due_at: string | Date }[]
      >`select reps, stability, due_at from public.recall_cards where id = ${cardA}::uuid`;

      const expResult = await mcp.client.callTool({
        name: "review_record_events",
        arguments: {
          events: [
            {
              mode: "exposure",
              clientEventId: randomUUID(),
              subject: { kind: "highlight", highlightId: hlA },
              reviewedAt: nowIso,
              surface: "agent",
            },
            {
              mode: "reflect",
              clientEventId: randomUUID(),
              subject: { kind: "highlight", highlightId: hlA },
              reviewedAt: nowIso,
              durationMs: 1800,
            },
          ],
        },
      });
      expect(
        RecordEventsStructuredSchema.parse(
          expResult.structuredContent,
        ).outcomes.map((o) => o.status),
      ).toEqual(["recorded", "recorded"]);

      const [afterNonRecall] = await db.client<
        { reps: number; stability: number; due_at: string | Date }[]
      >`select reps, stability, due_at from public.recall_cards where id = ${cardA}::uuid`;
      expect(afterNonRecall?.reps).toBe(beforeNonRecall?.reps);
      expect(afterNonRecall?.stability).toBe(beforeNonRecall?.stability);
      expect(new Date(afterNonRecall?.due_at ?? 0).toISOString()).toBe(
        new Date(beforeNonRecall?.due_at ?? 0).toISOString(),
      );

      const grantEventsResp = await fetch(
        `${baseUrl}/v1/grants/events?id=${grantId}`,
        { headers: { authorization: `Bearer ${ownerJwt}` } },
      );
      expect(grantEventsResp.status).toBe(200);
      const grantEventsBody = z
        .object({
          events: z.array(
            z.object({
              kind: z.string(),
              tableName: z.string().nullable().optional(),
            }),
          ),
        })
        .parse(await grantEventsResp.json());
      const writtenTables = new Set(
        grantEventsBody.events
          .filter((e) => e.kind === "write")
          .map((e) => e.tableName),
      );
      expect(writtenTables.has("review_events")).toBe(true);
      expect(writtenTables.has("recall_cards")).toBe(true);
    } finally {
      await mcp.close();
    }
  });

  test("holds unclear MCP grades in pending_agent_reviews, deduplicates replays across tables, and enforces owner resolution lifecycle [criterion:B21-PENDING-1] [prop:b21-unclear-pending-hold] [control:b21-unclear-pending-hold] [prop:b21-owner-resolution] [control:b21-owner-resolution]", async () => {
    const mcp = await connectMcpClient(`${baseUrl}/mcp`, agentToken);
    try {
      const [before] = await db.client<
        { reps: number; stability: number; due_at: string | Date }[]
      >`select reps, stability, due_at from public.recall_cards where id = ${cardA}::uuid`;
      if (before === undefined) throw new Error("Missing Card A");

      const unclearId = ClientEventIdSchema.parse(randomUUID());
      const reviewedAt = new Date().toISOString();
      const unclearEvidence: ObservedReviewEvidence = {
        prompt: "What builds resilient recall curves?",
        userResponse: "Reviewing stuff repeatedly.",
        rationale: "Vague phrasing; unclear if active retrieval was recalled.",
        confidence: "unclear",
      };

      const queued = RecordEventsStructuredSchema.parse(
        (
          await mcp.client.callTool({
            name: "review_record_events",
            arguments: {
              events: [
                {
                  mode: "recall",
                  clientEventId: unclearId,
                  cardId: cardA,
                  rating: 2,
                  reviewedAt,
                  durationMs: 5200,
                  evidence: unclearEvidence,
                },
              ],
            },
          })
        ).structuredContent,
      ).outcomes[0];
      expect(queued?.status).toBe("pending_confirmation");
      if (queued?.status !== "pending_confirmation") {
        throw new Error("Expected pending_confirmation");
      }

      const [duringPending] = await db.client<
        { reps: number; stability: number; due_at: string | Date }[]
      >`select reps, stability, due_at from public.recall_cards where id = ${cardA}::uuid`;
      expect(duringPending?.reps).toBe(before.reps);
      expect(duringPending?.stability).toBe(before.stability);
      expect(new Date(duringPending?.due_at ?? 0).toISOString()).toBe(
        new Date(before.due_at).toISOString(),
      );

      const replayedPending = RecordEventsStructuredSchema.parse(
        (
          await mcp.client.callTool({
            name: "review_record_events",
            arguments: {
              events: [
                {
                  mode: "recall",
                  clientEventId: unclearId,
                  cardId: cardA,
                  rating: 2,
                  reviewedAt,
                  durationMs: 5200,
                  evidence: unclearEvidence,
                },
              ],
            },
          })
        ).structuredContent,
      ).outcomes[0];
      expect(replayedPending).toEqual(queued);

      const listResp = await fetch(
        `${baseUrl}/v1/review/pending-agent-reviews?includeExpired=false`,
        { headers: { authorization: `Bearer ${ownerJwt}` } },
      );
      expect(listResp.status).toBe(200);
      const listBody = ListPendingResponseSchema.parse(await listResp.json());
      expect(
        listBody.pendingReviews.some((p) => p.id === queued.pendingReviewId),
      ).toBe(true);

      const adjustResp = await fetch(
        `${baseUrl}/v1/review/pending-agent-reviews/resolve`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${ownerJwt}`,
          },
          body: JSON.stringify({
            id: queued.pendingReviewId,
            action: "adjust",
            rating: 4,
          }),
        },
      );
      expect(adjustResp.status).toBe(200);
      const adjusted = ResolvePendingResponseSchema.parse(
        await adjustResp.json(),
      );
      expect(adjusted.pendingReview.status).toBe("adjusted");
      expect(adjusted.pendingReview.resolvedRating).toBe(4);
      expect(adjusted.card?.reps).toBe(before.reps + 1);

      const dupResolveResp = await fetch(
        `${baseUrl}/v1/review/pending-agent-reviews/resolve`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${ownerJwt}`,
          },
          body: JSON.stringify({
            id: queued.pendingReviewId,
            action: "accept",
          }),
        },
      );
      expect(dupResolveResp.status).toBe(409);

      const replayedAfterAdjust = RecordEventsStructuredSchema.parse(
        (
          await mcp.client.callTool({
            name: "review_record_events",
            arguments: {
              events: [
                {
                  mode: "recall",
                  clientEventId: unclearId,
                  cardId: cardA,
                  rating: 2,
                  reviewedAt,
                  durationMs: 5200,
                  evidence: unclearEvidence,
                },
              ],
            },
          })
        ).structuredContent,
      ).outcomes[0];
      expect(replayedAfterAdjust?.status).toBe("duplicate");

      const dismissId = ClientEventIdSchema.parse(randomUUID());
      const queuedDismiss = RecordEventsStructuredSchema.parse(
        (
          await mcp.client.callTool({
            name: "review_record_events",
            arguments: {
              events: [
                {
                  mode: "recall",
                  clientEventId: dismissId,
                  cardId: cardA,
                  rating: 1,
                  reviewedAt: new Date(Date.now() + 1_000).toISOString(),
                  evidence: unclearEvidence,
                },
              ],
            },
          })
        ).structuredContent,
      ).outcomes[0];
      if (queuedDismiss?.status !== "pending_confirmation") {
        throw new Error("Expected pending_confirmation");
      }

      const dismissResp = await fetch(
        `${baseUrl}/v1/review/pending-agent-reviews/resolve`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${ownerJwt}`,
          },
          body: JSON.stringify({
            id: queuedDismiss.pendingReviewId,
            action: "dismiss",
          }),
        },
      );
      expect(dismissResp.status).toBe(200);
      const dismissed = ResolvePendingResponseSchema.parse(
        await dismissResp.json(),
      );
      expect(dismissed.eventId).toBeNull();
      expect(dismissed.card).toBeNull();

      const expiredId = ClientEventIdSchema.parse(randomUUID());
      const queuedExpired = RecordEventsStructuredSchema.parse(
        (
          await mcp.client.callTool({
            name: "review_record_events",
            arguments: {
              events: [
                {
                  mode: "recall",
                  clientEventId: expiredId,
                  cardId: cardA,
                  rating: 2,
                  reviewedAt: new Date(Date.now() + 2_000).toISOString(),
                  evidence: unclearEvidence,
                },
              ],
            },
          })
        ).structuredContent,
      ).outcomes[0];
      if (queuedExpired?.status !== "pending_confirmation") {
        throw new Error("Expected pending_confirmation");
      }
      await db.client`
        update public.pending_agent_reviews
        set created_at = now() - interval '31 days',
            expires_at = now() - interval '1 day'
        where id = ${queuedExpired.pendingReviewId}::uuid
      `;
      const expiredResolve = await fetch(
        `${baseUrl}/v1/review/pending-agent-reviews/resolve`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${ownerJwt}`,
          },
          body: JSON.stringify({
            id: queuedExpired.pendingReviewId,
            action: "accept",
          }),
        },
      );
      expect(expiredResolve.status).toBe(409);

      const [afterDismissAndExpiry] = await db.client<
        { reps: number; stability: number }[]
      >`select reps, stability from public.recall_cards where id = ${cardA}::uuid`;
      expect(afterDismissAndExpiry?.reps).toBe(before.reps + 1);
    } finally {
      await mcp.close();
    }
  });
});
