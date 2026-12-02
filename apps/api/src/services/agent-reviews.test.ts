import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { bootSpaceDb, type SpaceDb } from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  API_SCOPES,
  ClientEventIdSchema,
  type ObservedReviewEvidence,
  PendingAgentReviewSchema,
  ReviewEventOutcomeSchema,
} from "@almetia/schemas";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { createApiApp } from "../app";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_ID = "b2100001-1111-4111-8111-111111111111";

const RecordEventsResponseSchema = z.object({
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

describe("B21 observed agent reviews, pending confirmation, and owner resolution", () => {
  let spaceDb: SpaceDb;
  let app: ReturnType<typeof createApiApp>;
  let ownerJwt: string;
  let spaceId: string;
  let projectAId: string;
  let projectBId: string;
  let highlightAId: string;
  let highlightBId: string;
  let cardAId: string;
  let cardBId: string;
  let grantWriteId: string;
  let agentWriteToken: string;
  let agentWrite2Token: string;
  let agentReadOnlyToken: string;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    const kp = await generateKeyPair("ES256");
    const jwk = await exportJWK(kp.publicKey);
    jwk.kid = "b21-test-key";
    jwk.alg = "ES256";
    jwk.use = "sig";

    const jwksFetch = (async () =>
      new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    await spaceDb.client`delete from auth.users where id = ${USER_ID}::uuid`;
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_ID}::uuid, 'b21-agent-reviews@almetia.test')
    `;

    ownerJwt = await new SignJWT({ sub: USER_ID, role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "b21-test-key" })
      .setIssuer("https://supabase.local/auth/v1")
      .setAudience("authenticated")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(kp.privateKey);

    app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b21", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const meResp = await app.request("/v1/space/me", {
      headers: { authorization: `Bearer ${ownerJwt}` },
    });
    expect(meResp.status).toBe(200);
    spaceId = z.object({ id: z.uuid() }).parse(await meResp.json()).id;

    const createProject = async (name: string) => {
      const resp = await app.request("/v1/projects", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerJwt}`,
        },
        body: JSON.stringify({ name }),
      });
      expect(resp.status).toBe(200);
      return z
        .object({ project: z.object({ id: z.uuid() }) })
        .parse(await resp.json()).project.id;
    };

    projectAId = await createProject("B21 Study Project");
    projectBId = await createProject("B21 Private Project");

    const createHighlightWithCard = async (
      projectId: string,
      text: string,
      front: string,
      back: string,
    ) => {
      const hlResp = await app.request("/v1/highlights/standalone", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerJwt}`,
        },
        body: JSON.stringify({ text, projectId }),
      });
      expect(hlResp.status).toBe(200);
      const highlightId = z
        .object({ highlight: z.object({ id: z.uuid() }) })
        .parse(await hlResp.json()).highlight.id;

      const cardResp = await app.request("/v1/recall/cards", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerJwt}`,
        },
        body: JSON.stringify({
          subject: { kind: "highlight", highlightId },
          mode: "qa",
          front,
          back,
        }),
      });
      expect(cardResp.status).toBe(200);
      const cardId = z
        .object({ card: z.object({ id: z.uuid() }) })
        .parse(await cardResp.json()).card.id;

      return { highlightId, cardId };
    };

    const a = await createHighlightWithCard(
      projectAId,
      "Spaced retrieval strengthens memory consolidation through active recall.",
      "What strengthens memory consolidation?",
      "Spaced retrieval via active recall",
    );
    highlightAId = a.highlightId;
    cardAId = a.cardId;

    const b = await createHighlightWithCard(
      projectBId,
      "Private project highlight outside agent grant.",
      "Private question",
      "Private answer",
    );
    highlightBId = b.highlightId;
    cardBId = b.cardId;

    const createGrantedPat = async (
      label: string,
      operations: readonly string[],
      projectIds: readonly string[],
    ) => {
      const tokenResp = await app.request("/v1/space/tokens", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerJwt}`,
        },
        body: JSON.stringify({ name: label, scopes: API_SCOPES }),
      });
      expect(tokenResp.status).toBe(200);
      const tokenBody = z
        .object({ token: z.object({ id: z.uuid() }), rawToken: z.string() })
        .parse(await tokenResp.json());

      const grantResp = await app.request("/v1/grants", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerJwt}`,
        },
        body: JSON.stringify({
          label,
          projectIds,
          operations,
          expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
          credential: { kind: "pat", apiTokenId: tokenBody.token.id },
        }),
      });
      expect(grantResp.status).toBe(200);
      const grantId = z
        .object({ id: z.uuid() })
        .parse(await grantResp.json()).id;
      return { token: tokenBody.rawToken, grantId };
    };

    const writeGrant = await createGrantedPat(
      "Study Coach",
      ["recall:write"],
      [projectAId],
    );
    agentWriteToken = writeGrant.token;
    grantWriteId = writeGrant.grantId;

    const secondWriteGrant = await createGrantedPat(
      "Second Coach",
      ["recall:write"],
      [projectAId],
    );
    agentWrite2Token = secondWriteGrant.token;

    const readGrant = await createGrantedPat(
      "Read Only Coach",
      ["recall:read"],
      [projectAId],
    );
    agentReadOnlyToken = readGrant.token;
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${USER_ID}::uuid`;
    await spaceDb.close();
  });

  test("enforces evidence_required, blocks legacy submitReview and rediscover, folds clear recall, and audits exposure/reflect", async () => {
    const nowIso = new Date().toISOString();

    const submitLegacyResp = await app.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWriteToken}`,
      },
      body: JSON.stringify({ cardId: cardAId, rating: 3 }),
    });
    expect(submitLegacyResp.status).toBe(403);

    const listPendingAsAgent = await app.request(
      "/v1/review/pending-agent-reviews",
      {
        headers: { authorization: `Bearer ${agentWriteToken}` },
      },
    );
    expect(listPendingAsAgent.status).toBe(403);

    const resolvePendingAsAgent = await app.request(
      "/v1/review/pending-agent-reviews/resolve",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${agentWriteToken}`,
        },
        body: JSON.stringify({ id: randomUUID(), action: "accept" }),
      },
    );
    expect(resolvePendingAsAgent.status).toBe(403);

    const readOnlyWriteResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentReadOnlyToken}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "exposure",
            clientEventId: randomUUID(),
            subject: { kind: "highlight", highlightId: highlightAId },
            reviewedAt: nowIso,
            surface: "agent",
          },
        ],
      }),
    });
    expect(readOnlyWriteResp.status).toBe(403);

    const missingEvidenceResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWriteToken}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: randomUUID(),
            cardId: cardAId,
            rating: 3,
            reviewedAt: nowIso,
          },
        ],
      }),
    });
    expect(missingEvidenceResp.status).toBe(400);
    expect(await missingEvidenceResp.text()).toContain("evidence_required");

    const rediscoverResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWriteToken}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "rediscover",
            clientEventId: randomUUID(),
            subject: { kind: "highlight", highlightId: highlightAId },
            reviewedAt: nowIso,
          },
        ],
      }),
    });
    expect(rediscoverResp.status).toBe(400);

    const badSurfaceResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWriteToken}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "exposure",
            clientEventId: randomUUID(),
            subject: { kind: "highlight", highlightId: highlightAId },
            reviewedAt: nowIso,
            surface: "reader",
          },
        ],
      }),
    });
    expect(badSurfaceResp.status).toBe(400);

    const clearEventId = ClientEventIdSchema.parse(randomUUID());
    const clearEvidence: ObservedReviewEvidence = {
      prompt: "What strengthens memory consolidation?",
      userResponse: "Spaced retrieval through active recall.",
      rationale: "User stated the core concept directly without hints.",
      confidence: "clear",
    };

    const clearResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWriteToken}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: clearEventId,
            cardId: cardAId,
            rating: 3,
            reviewedAt: nowIso,
            durationMs: 4200,
            evidence: clearEvidence,
          },
        ],
      }),
    });
    expect(clearResp.status).toBe(200);
    const clearParsed = RecordEventsResponseSchema.parse(
      await clearResp.json(),
    );
    expect(clearParsed.outcomes[0]?.status).toBe("recorded");
    if (clearParsed.outcomes[0]?.status !== "recorded") {
      throw new Error("Expected recorded clear outcome");
    }
    expect(clearParsed.outcomes[0].card?.reps).toBe(1);
    expect(clearParsed.outcomes[0].card?.stability).toBeGreaterThan(0);

    const replayClearResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWriteToken}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: clearEventId,
            cardId: cardAId,
            rating: 3,
            reviewedAt: nowIso,
            durationMs: 4200,
            evidence: clearEvidence,
          },
        ],
      }),
    });
    expect(replayClearResp.status).toBe(200);
    const replayClear = RecordEventsResponseSchema.parse(
      await replayClearResp.json(),
    );
    expect(replayClear.outcomes[0]?.status).toBe("duplicate");

    const conflictClearResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWriteToken}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: clearEventId,
            cardId: cardAId,
            rating: 4,
            reviewedAt: nowIso,
            durationMs: 4200,
            evidence: clearEvidence,
          },
        ],
      }),
    });
    expect(conflictClearResp.status).toBe(200);
    const conflictClear = RecordEventsResponseSchema.parse(
      await conflictClearResp.json(),
    );
    expect(conflictClear.outcomes[0]?.status).toBe("conflict");

    const outOfGrantCardResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWriteToken}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: randomUUID(),
            cardId: cardBId,
            rating: 3,
            reviewedAt: nowIso,
            evidence: clearEvidence,
          },
        ],
      }),
    });
    expect(outOfGrantCardResp.status).toBe(200);
    const outOfGrantCard = RecordEventsResponseSchema.parse(
      await outOfGrantCardResp.json(),
    );
    expect(outOfGrantCard.outcomes[0]).toMatchObject({
      status: "rejected",
      reason: "card_not_found",
    });

    const [beforeExpCard] = await spaceDb.client<
      { reps: number; stability: number; due_at: string | Date }[]
    >`select reps, stability, due_at from public.recall_cards where id = ${cardAId}::uuid`;

    const exposureAndReflectResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWriteToken}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "exposure",
            clientEventId: randomUUID(),
            subject: { kind: "highlight", highlightId: highlightAId },
            reviewedAt: nowIso,
            surface: "agent",
          },
          {
            mode: "reflect",
            clientEventId: randomUUID(),
            subject: { kind: "highlight", highlightId: highlightAId },
            reviewedAt: nowIso,
            durationMs: 2500,
          },
          {
            mode: "exposure",
            clientEventId: randomUUID(),
            subject: { kind: "highlight", highlightId: highlightBId },
            reviewedAt: nowIso,
            surface: "agent",
          },
        ],
      }),
    });
    expect(exposureAndReflectResp.status).toBe(200);
    const expParsed = RecordEventsResponseSchema.parse(
      await exposureAndReflectResp.json(),
    );
    expect(expParsed.outcomes.map((o) => o.status)).toEqual([
      "recorded",
      "recorded",
      "rejected",
    ]);

    const [afterExpCard] = await spaceDb.client<
      { reps: number; stability: number; due_at: string | Date }[]
    >`select reps, stability, due_at from public.recall_cards where id = ${cardAId}::uuid`;
    expect(afterExpCard?.reps).toBe(beforeExpCard?.reps);
    expect(afterExpCard?.stability).toBe(beforeExpCard?.stability);
    expect(new Date(afterExpCard?.due_at ?? 0).toISOString()).toBe(
      new Date(beforeExpCard?.due_at ?? 0).toISOString(),
    );

    const auditRows = await spaceDb.client<
      { table_name: string | null; operation: string | null }[]
    >`
      select table_name, operation
      from public.agent_grant_events
      where space_id = ${spaceId}::uuid
        and grant_id = ${grantWriteId}::uuid
        and kind = 'write'
    `;
    const auditedTables = new Set(auditRows.map((row) => row.table_name));
    expect(auditedTables.has("review_events")).toBe(true);
    expect(auditedTables.has("recall_cards")).toBe(true);
  });

  test("holds unclear grades in pending_agent_reviews, deduplicates across both tables, and enforces atomic owner accept/adjust/dismiss/expiry", async () => {
    const [cardBefore] = await spaceDb.client<
      { reps: number; stability: number; due_at: string | Date }[]
    >`select reps, stability, due_at from public.recall_cards where id = ${cardAId}::uuid`;
    if (cardBefore === undefined) throw new Error("Missing Card A");

    const unclearClientEventId = ClientEventIdSchema.parse(randomUUID());
    const reviewedAt = new Date().toISOString();
    const unclearEvidence: ObservedReviewEvidence = {
      prompt: "Explain why spaced retrieval beats cramming.",
      userResponse: "You wait between sessions so it sticks better.",
      rationale: "Conceptually right but missed retrieval effort mechanism.",
      confidence: "unclear",
    };

    const submitUnclearResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWriteToken}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: unclearClientEventId,
            cardId: cardAId,
            rating: 2,
            reviewedAt,
            durationMs: 6100,
            evidence: unclearEvidence,
          },
        ],
      }),
    });
    expect(submitUnclearResp.status).toBe(200);
    const unclearBody = RecordEventsResponseSchema.parse(
      await submitUnclearResp.json(),
    );
    const pendingOutcome = unclearBody.outcomes[0];
    expect(pendingOutcome?.status).toBe("pending_confirmation");
    if (pendingOutcome?.status !== "pending_confirmation") {
      throw new Error("Expected pending_confirmation");
    }

    const daysUntilExpiry =
      (Date.parse(pendingOutcome.expiresAt) - Date.now()) / 86_400_000;
    expect(daysUntilExpiry).toBeGreaterThan(29);
    expect(daysUntilExpiry).toBeLessThanOrEqual(30.1);

    const [cardDuringPending] = await spaceDb.client<
      { reps: number; stability: number; due_at: string | Date }[]
    >`select reps, stability, due_at from public.recall_cards where id = ${cardAId}::uuid`;
    expect(cardDuringPending?.reps).toBe(cardBefore.reps);
    expect(cardDuringPending?.stability).toBe(cardBefore.stability);
    expect(new Date(cardDuringPending?.due_at ?? 0).toISOString()).toBe(
      new Date(cardBefore.due_at).toISOString(),
    );

    const eventCountWhilePending = await spaceDb.client<{ count: string }[]>`
      select count(*)::text as count
      from public.review_events
      where space_id = ${spaceId}::uuid
        and client_event_id = ${unclearClientEventId}::uuid
    `;
    expect(Number(eventCountWhilePending[0]?.count ?? 0)).toBe(0);

    const replayPendingResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWriteToken}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: unclearClientEventId,
            cardId: cardAId,
            rating: 2,
            reviewedAt,
            durationMs: 6100,
            evidence: unclearEvidence,
          },
        ],
      }),
    });
    expect(replayPendingResp.status).toBe(200);
    const replayPendingBody = RecordEventsResponseSchema.parse(
      await replayPendingResp.json(),
    );
    expect(replayPendingBody.outcomes[0]).toEqual(pendingOutcome);

    const otherGrantCollisionResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWrite2Token}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: unclearClientEventId,
            cardId: cardAId,
            rating: 2,
            reviewedAt,
            durationMs: 6100,
            evidence: unclearEvidence,
          },
        ],
      }),
    });
    expect(otherGrantCollisionResp.status).toBe(200);
    const otherGrantCollision = RecordEventsResponseSchema.parse(
      await otherGrantCollisionResp.json(),
    );
    expect(otherGrantCollision.outcomes[0]?.status).toBe("conflict");

    const listResp = await app.request(
      "/v1/review/pending-agent-reviews?includeExpired=false",
      {
        headers: { authorization: `Bearer ${ownerJwt}` },
      },
    );
    expect(listResp.status).toBe(200);
    const listBody = ListPendingResponseSchema.parse(await listResp.json());
    const found = listBody.pendingReviews.find(
      (item) => item.id === pendingOutcome.pendingReviewId,
    );
    expect(found).toBeDefined();
    expect(found?.grantLabel).toBe("Study Coach");
    expect(found?.cardFront).toBe("What strengthens memory consolidation?");
    expect(found?.passageText).toContain("Spaced retrieval strengthens");
    expect(found?.proposedRating).toBe(2);

    const adjustResp = await app.request(
      "/v1/review/pending-agent-reviews/resolve",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerJwt}`,
        },
        body: JSON.stringify({
          id: pendingOutcome.pendingReviewId,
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
    expect(adjusted.eventId).not.toBeNull();
    expect(adjusted.card?.reps).toBe(cardBefore.reps + 1);

    const secondResolveResp = await app.request(
      "/v1/review/pending-agent-reviews/resolve",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerJwt}`,
        },
        body: JSON.stringify({
          id: pendingOutcome.pendingReviewId,
          action: "accept",
        }),
      },
    );
    expect(secondResolveResp.status).toBe(409);

    const replayAfterAdjustResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWriteToken}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: unclearClientEventId,
            cardId: cardAId,
            rating: 2,
            reviewedAt,
            durationMs: 6100,
            evidence: unclearEvidence,
          },
        ],
      }),
    });
    expect(replayAfterAdjustResp.status).toBe(200);
    const replayAfterAdjust = RecordEventsResponseSchema.parse(
      await replayAfterAdjustResp.json(),
    );
    expect(replayAfterAdjust.outcomes[0]?.status).toBe("duplicate");
    if (replayAfterAdjust.outcomes[0]?.status === "duplicate") {
      expect(replayAfterAdjust.outcomes[0].eventId).toBe(
        adjusted.eventId ?? "",
      );
      expect(replayAfterAdjust.outcomes[0].card?.reps).toBe(
        cardBefore.reps + 1,
      );
    }

    const acceptEventId = ClientEventIdSchema.parse(randomUUID());
    const acceptTime = new Date(Date.now() + 1_000).toISOString();
    const queueAcceptResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWriteToken}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: acceptEventId,
            cardId: cardAId,
            rating: 3,
            reviewedAt: acceptTime,
            evidence: unclearEvidence,
          },
        ],
      }),
    });
    const acceptPending = RecordEventsResponseSchema.parse(
      await queueAcceptResp.json(),
    ).outcomes[0];
    if (acceptPending?.status !== "pending_confirmation") {
      throw new Error("Expected pending_confirmation for accept case");
    }

    const acceptResolveResp = await app.request(
      "/v1/review/pending-agent-reviews/resolve",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerJwt}`,
        },
        body: JSON.stringify({
          id: acceptPending.pendingReviewId,
          action: "accept",
        }),
      },
    );
    expect(acceptResolveResp.status).toBe(200);
    const accepted = ResolvePendingResponseSchema.parse(
      await acceptResolveResp.json(),
    );
    expect(accepted.pendingReview.status).toBe("accepted");
    expect(accepted.pendingReview.resolvedRating).toBe(3);
    expect(accepted.card?.reps).toBe(cardBefore.reps + 2);

    const dismissEventId = ClientEventIdSchema.parse(randomUUID());
    const dismissTime = new Date(Date.now() + 2_000).toISOString();
    const queueDismissResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWriteToken}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: dismissEventId,
            cardId: cardAId,
            rating: 1,
            reviewedAt: dismissTime,
            evidence: unclearEvidence,
          },
        ],
      }),
    });
    const dismissPending = RecordEventsResponseSchema.parse(
      await queueDismissResp.json(),
    ).outcomes[0];
    if (dismissPending?.status !== "pending_confirmation") {
      throw new Error("Expected pending_confirmation for dismiss case");
    }

    const [cardBeforeDismiss] = await spaceDb.client<
      { reps: number; stability: number; due_at: string | Date }[]
    >`select reps, stability, due_at from public.recall_cards where id = ${cardAId}::uuid`;

    const dismissResolveResp = await app.request(
      "/v1/review/pending-agent-reviews/resolve",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerJwt}`,
        },
        body: JSON.stringify({
          id: dismissPending.pendingReviewId,
          action: "dismiss",
        }),
      },
    );
    expect(dismissResolveResp.status).toBe(200);
    const dismissed = ResolvePendingResponseSchema.parse(
      await dismissResolveResp.json(),
    );
    expect(dismissed.pendingReview.status).toBe("dismissed");
    expect(dismissed.eventId).toBeNull();
    expect(dismissed.card).toBeNull();

    const [cardAfterDismiss] = await spaceDb.client<
      { reps: number; stability: number; due_at: string | Date }[]
    >`select reps, stability, due_at from public.recall_cards where id = ${cardAId}::uuid`;
    expect(cardAfterDismiss?.reps).toBe(cardBeforeDismiss?.reps);
    expect(cardAfterDismiss?.stability).toBe(cardBeforeDismiss?.stability);
    expect(new Date(cardAfterDismiss?.due_at ?? 0).toISOString()).toBe(
      new Date(cardBeforeDismiss?.due_at ?? 0).toISOString(),
    );

    const replayDismissedResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWriteToken}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: dismissEventId,
            cardId: cardAId,
            rating: 1,
            reviewedAt: dismissTime,
            evidence: unclearEvidence,
          },
        ],
      }),
    });
    expect(replayDismissedResp.status).toBe(200);
    const replayDismissed = RecordEventsResponseSchema.parse(
      await replayDismissedResp.json(),
    );
    expect(replayDismissed.outcomes[0]?.status).toBe("duplicate");

    const expiredEventId = ClientEventIdSchema.parse(randomUUID());
    const queueExpiredResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWriteToken}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: expiredEventId,
            cardId: cardAId,
            rating: 2,
            reviewedAt: new Date(Date.now() + 3_000).toISOString(),
            evidence: unclearEvidence,
          },
        ],
      }),
    });
    const expiredPending = RecordEventsResponseSchema.parse(
      await queueExpiredResp.json(),
    ).outcomes[0];
    if (expiredPending?.status !== "pending_confirmation") {
      throw new Error("Expected pending_confirmation for expired case");
    }

    await spaceDb.client`
      update public.pending_agent_reviews
      set created_at = now() - interval '31 days',
          expires_at = now() - interval '1 day'
      where id = ${expiredPending.pendingReviewId}::uuid
    `;

    const defaultListAfterExpiry = ListPendingResponseSchema.parse(
      await (
        await app.request(
          "/v1/review/pending-agent-reviews?includeExpired=false",
          { headers: { authorization: `Bearer ${ownerJwt}` } },
        )
      ).json(),
    );
    expect(
      defaultListAfterExpiry.pendingReviews.some(
        (item) => item.id === expiredPending.pendingReviewId,
      ),
    ).toBe(false);

    const includeExpiredList = ListPendingResponseSchema.parse(
      await (
        await app.request(
          "/v1/review/pending-agent-reviews?includeExpired=true",
          { headers: { authorization: `Bearer ${ownerJwt}` } },
        )
      ).json(),
    );
    expect(
      includeExpiredList.pendingReviews.some(
        (item) => item.id === expiredPending.pendingReviewId,
      ),
    ).toBe(true);

    const resolveExpiredResp = await app.request(
      "/v1/review/pending-agent-reviews/resolve",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerJwt}`,
        },
        body: JSON.stringify({
          id: expiredPending.pendingReviewId,
          action: "accept",
        }),
      },
    );
    expect(resolveExpiredResp.status).toBe(409);

    const [cardAfterExpired] = await spaceDb.client<
      { reps: number; stability: number; due_at: string | Date }[]
    >`select reps, stability, due_at from public.recall_cards where id = ${cardAId}::uuid`;
    expect(cardAfterExpired?.reps).toBe(cardAfterDismiss?.reps);
    expect(cardAfterExpired?.stability).toBe(cardAfterDismiss?.stability);
  });

  test("reserves clientEventId atomically across pending_agent_reviews and review_events for cross-grant and concurrent writes", async () => {
    const [cardBefore] = await spaceDb.client<
      { reps: number; stability: number }[]
    >`select reps, stability from public.recall_cards where id = ${cardAId}::uuid`;
    if (cardBefore === undefined) throw new Error("Missing Card A");

    const sharedCrossGrantEventId = ClientEventIdSchema.parse(randomUUID());
    const reviewedAt = new Date(Date.now() + 10_000).toISOString();
    const unclearEvidence: ObservedReviewEvidence = {
      prompt: "Explain active retrieval.",
      userResponse: "Testing yourself from memory.",
      rationale: "Short phrasing needs owner check.",
      confidence: "unclear",
    };
    const clearEvidence: ObservedReviewEvidence = {
      prompt: "Explain active retrieval.",
      userResponse: "Active retrieval tests recall directly without cues.",
      rationale: "Clear explanation.",
      confidence: "clear",
    };

    const grantAQueueResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWriteToken}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: sharedCrossGrantEventId,
            cardId: cardAId,
            rating: 2,
            reviewedAt,
            evidence: unclearEvidence,
          },
        ],
      }),
    });
    expect(grantAQueueResp.status).toBe(200);
    const grantAOutcome = RecordEventsResponseSchema.parse(
      await grantAQueueResp.json(),
    ).outcomes[0];
    expect(grantAOutcome?.status).toBe("pending_confirmation");
    if (grantAOutcome?.status !== "pending_confirmation") {
      throw new Error("Expected pending_confirmation from grant A");
    }

    const grantBClearResp = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWrite2Token}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: sharedCrossGrantEventId,
            cardId: cardAId,
            rating: 4,
            reviewedAt,
            evidence: clearEvidence,
          },
        ],
      }),
    });
    expect(grantBClearResp.status).toBe(200);
    const grantBOutcome = RecordEventsResponseSchema.parse(
      await grantBClearResp.json(),
    ).outcomes[0];
    expect(grantBOutcome?.status).toBe("conflict");

    const [cardAfterConflict] = await spaceDb.client<
      { reps: number; stability: number }[]
    >`select reps, stability from public.recall_cards where id = ${cardAId}::uuid`;
    expect(cardAfterConflict?.reps).toBe(cardBefore.reps);
    expect(cardAfterConflict?.stability).toBe(cardBefore.stability);

    const resolveGrantAPending = await app.request(
      "/v1/review/pending-agent-reviews/resolve",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerJwt}`,
        },
        body: JSON.stringify({
          id: grantAOutcome.pendingReviewId,
          action: "accept",
        }),
      },
    );
    expect(resolveGrantAPending.status).toBe(200);

    const raceEventId = ClientEventIdSchema.parse(randomUUID());
    const raceReviewedAt = new Date(Date.now() + 20_000).toISOString();
    const [raceUnclearResp, raceClearResp] = await Promise.all([
      app.request("/v1/review/events", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${agentWriteToken}`,
        },
        body: JSON.stringify({
          events: [
            {
              mode: "recall",
              clientEventId: raceEventId,
              cardId: cardAId,
              rating: 2,
              reviewedAt: raceReviewedAt,
              evidence: unclearEvidence,
            },
          ],
        }),
      }),
      app.request("/v1/review/events", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${agentWrite2Token}`,
        },
        body: JSON.stringify({
          events: [
            {
              mode: "recall",
              clientEventId: raceEventId,
              cardId: cardAId,
              rating: 3,
              reviewedAt: raceReviewedAt,
              evidence: clearEvidence,
            },
          ],
        }),
      }),
    ]);
    expect(raceUnclearResp.status).toBe(200);
    expect(raceClearResp.status).toBe(200);
    const raceStatuses = [
      RecordEventsResponseSchema.parse(await raceUnclearResp.json()).outcomes[0]
        ?.status,
      RecordEventsResponseSchema.parse(await raceClearResp.json()).outcomes[0]
        ?.status,
    ].sort();
    expect(
      (raceStatuses[0] === "conflict" &&
        raceStatuses[1] === "pending_confirmation") ||
        (raceStatuses[0] === "conflict" && raceStatuses[1] === "recorded"),
    ).toBe(true);

    const [eventRowsCount] = await spaceDb.client<{ count: string }[]>`
      select count(*)::text as count
      from public.review_events
      where space_id = ${spaceId}::uuid and client_event_id = ${raceEventId}::uuid
    `;
    const [pendingRowsCount] = await spaceDb.client<{ count: string }[]>`
      select count(*)::text as count
      from public.pending_agent_reviews
      where space_id = ${spaceId}::uuid and client_event_id = ${raceEventId}::uuid
    `;
    expect(
      Number(eventRowsCount?.count ?? 0) + Number(pendingRowsCount?.count ?? 0),
    ).toBe(1);

    const deadlockEventId = ClientEventIdSchema.parse(randomUUID());
    const deadlockReviewedAt = new Date(Date.now() + 30_000).toISOString();
    const cardLock: { release?: () => void } = {};
    const cardLockHeld = new Promise<void>((resolve) => {
      void spaceDb.client.begin(async (tx) => {
        await tx`select id from public.recall_cards where id = ${cardAId}::uuid for update`;
        resolve();
        await new Promise<void>((done) => {
          cardLock.release = done;
        });
      });
    });
    await cardLockHeld;

    const clearWhileLocked = app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWrite2Token}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: deadlockEventId,
            cardId: cardAId,
            rating: 3,
            reviewedAt: deadlockReviewedAt,
            evidence: clearEvidence,
          },
        ],
      }),
    });

    const unclearWhileLocked = app.request("/v1/review/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentWriteToken}`,
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: deadlockEventId,
            cardId: cardAId,
            rating: 2,
            reviewedAt: deadlockReviewedAt,
            evidence: unclearEvidence,
          },
        ],
      }),
    });

    await new Promise((resolve) => setTimeout(resolve, 120));
    cardLock.release?.();

    const [clearResp, unclearResp] = await Promise.all([
      clearWhileLocked,
      unclearWhileLocked,
    ]);
    expect(clearResp.status).toBe(200);
    expect(unclearResp.status).toBe(200);
    const deadlockStatuses = [
      RecordEventsResponseSchema.parse(await clearResp.json()).outcomes[0]
        ?.status,
      RecordEventsResponseSchema.parse(await unclearResp.json()).outcomes[0]
        ?.status,
    ].sort();
    expect(
      (deadlockStatuses[0] === "conflict" &&
        deadlockStatuses[1] === "pending_confirmation") ||
        (deadlockStatuses[0] === "conflict" &&
          deadlockStatuses[1] === "recorded"),
    ).toBe(true);
  });
});
