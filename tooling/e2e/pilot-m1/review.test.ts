import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createApiApp } from "@almetia/api";
import {
  bootSpaceDb,
  recallCards,
  reviewEvents,
  type SpaceDb,
} from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  flushOutbox,
  pullMobileDelta,
  queueOfflineReview,
  syncMobileSpace,
} from "@almetia/mobile/sync";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const REVIEW_USER = "b3111111-1111-4111-8111-111111111111";

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

const ReviewResponseSchema = z.object({
  card: z.object({
    id: z.uuid(),
    reps: z.number(),
    dueAt: z.string(),
    stability: z.number(),
    syncSeq: z.number().int().positive().optional(),
    syncXid: z.number().int().positive().optional(),
  }),
  reviewLogId: z.uuid(),
  eventId: z.uuid(),
  deduplicated: z.boolean(),
});

const TrpcOkReviewSchema = z.object({
  result: z.object({
    data: z.object({
      json: ReviewResponseSchema,
    }),
  }),
});

const TrpcErrorSchema = z.object({
  error: z.object({
    json: z.object({
      data: z.object({
        code: z.string(),
      }),
    }),
  }),
});

const McpCallResponseSchema = z.object({
  result: z.object({
    isError: z.boolean().optional(),
    content: z.array(z.object({ text: z.string() })),
  }),
});

const RestErrorSchema = z.object({
  error: z.string(),
  message: z.string(),
});

describe("B03/S1 pilot M1 idempotent recall review", () => {
  let spaceDb: SpaceDb;
  let jwt = "";
  let jwksFetch: (url: string) => Promise<Response>;
  let cardIds: readonly string[] = [];

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 4 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${REVIEW_USER}, 'b03-review@almetia.test')
      on conflict (id) do nothing
    `;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "b03-e2e-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });

    jwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "b03-e2e-k1" })
      .setSubject(REVIEW_USER)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);

    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b03", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const saveResp = await apiApp.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://almetia.com/pilot/b03-idempotent-recall",
        title: "Pilot B03 Replay Safety",
      }),
    });
    expect(saveResp.status).toBe(200);
    const docId = z
      .object({ document: z.object({ id: z.uuid() }) })
      .parse(await saveResp.json()).document.id;

    const triageResp = await apiApp.request("/v1/documents/triage", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        documentId: docId,
        readingStatus: "archived",
        brainStatus: "evergreen",
      }),
    });
    expect(triageResp.status).toBe(200);

    const passages = [
      "Card one verifies replay safety across all three API doors.",
      "Card two verifies reverse arrival order clamping preserves schedule monotonicity.",
      "Card three verifies legacy clients with no eventId across REST, tRPC, and MCP.",
      "Card four verifies mobile offline grading leaves the local queue at once.",
      "Card five verifies a lost review response followed by a newer pull keeps the newer revision.",
    ];
    for (const text of passages) {
      const hlResp = await apiApp.request("/v1/highlights", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({ documentId: docId, text }),
      });
      expect(hlResp.status).toBe(200);
      const createdHl = z
        .object({ highlight: z.object({ id: z.uuid() }) })
        .parse(await hlResp.json());
      const cardResp = await apiApp.request("/v1/recall/cards", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({
          subject: { kind: "highlight", highlightId: createdHl.highlight.id },
          mode: "cloze",
          front: text,
        }),
      });
      expect(cardResp.status).toBe(200);
    }

    const dailyResp = await apiApp.request("/v1/recall/daily", {
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(dailyResp.status).toBe(200);
    cardIds = z
      .object({ cards: z.array(z.object({ id: z.uuid() })) })
      .parse(await dailyResp.json())
      .cards.map((c) => c.id);
    expect(cardIds.length).toBe(5);
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${REVIEW_USER}`;
    await spaceDb.close();
  });

  test("replaying one review event across REST, tRPC, and MCP leaves reps plus 1 and 1 Review Log row [control:review-replay]", async () => {
    const cardId = cardIds[0];
    expect(cardId).toBeDefined();
    if (cardId === undefined) return;

    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b03", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const eventId = "e1111111-1111-4111-8111-111111111111";
    const reviewedAt = new Date(Date.now() - 1_000).toISOString();

    const firstResp = await apiApp.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        cardId,
        rating: 3,
        eventId,
        reviewedAt,
        reviewDurationMs: 1200,
      }),
    });
    expect(firstResp.status).toBe(200);
    const first = ReviewResponseSchema.parse(await firstResp.json());
    expect(first.card.reps).toBe(1);
    expect(first.eventId).toBe(eventId);
    expect(first.deduplicated).toBe(false);

    const restReplayResp = await apiApp.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ cardId, rating: 3, eventId, reviewedAt }),
    });
    expect(restReplayResp.status).toBe(200);
    const restReplay = ReviewResponseSchema.parse(await restReplayResp.json());
    expect(restReplay.card.reps).toBe(1);
    expect(restReplay.card.dueAt).toBe(first.card.dueAt);
    expect(restReplay.reviewLogId).toBe(first.reviewLogId);
    expect(restReplay.deduplicated).toBe(true);

    const trpcReplayResp = await apiApp.request("/trpc/recall.submitReview", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        json: { cardId, rating: 3, eventId, reviewedAt },
      }),
    });
    expect(trpcReplayResp.status).toBe(200);
    const trpcReplay = TrpcOkReviewSchema.parse(await trpcReplayResp.json())
      .result.data.json;
    expect(trpcReplay.card.reps).toBe(1);
    expect(trpcReplay.reviewLogId).toBe(first.reviewLogId);
    expect(trpcReplay.deduplicated).toBe(true);

    const mcpReplayResp = await apiApp.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwt}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "recall_submit_review",
          arguments: { cardId, rating: 3, eventId, reviewedAt },
        },
      }),
    });
    expect(mcpReplayResp.status).toBe(200);
    const mcpCall = McpCallResponseSchema.parse(await mcpReplayResp.json());
    expect(mcpCall.result.isError).toBeUndefined();
    const mcpReplay = ReviewResponseSchema.parse(
      JSON.parse(mcpCall.result.content[0]?.text ?? "{}"),
    );
    expect(mcpReplay.card.reps).toBe(1);
    expect(mcpReplay.reviewLogId).toBe(first.reviewLogId);
    expect(mcpReplay.deduplicated).toBe(true);

    const logs = await spaceDb.db
      .select({ id: reviewEvents.id })
      .from(reviewEvents)
      .where(eq(reviewEvents.clientEventId, eventId));
    expect(logs.length).toBe(1);

    const [storedCard] = await spaceDb.db
      .select({ reps: recallCards.reps })
      .from(recallCards)
      .where(eq(recallCards.id, cardId));
    expect(storedCard?.reps).toBe(1);
  });

  test("reusing an eventId with another rating or card returns 409/CONFLICT/MCP error and leaves FSRS unchanged [control:review-conflict]", async () => {
    const cardA = cardIds[0];
    const cardB = cardIds[1];
    expect(cardA).toBeDefined();
    expect(cardB).toBeDefined();
    if (cardA === undefined || cardB === undefined) return;

    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b03", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const eventId = "e1111111-1111-4111-8111-111111111111";
    const [cardABefore] = await spaceDb.db
      .select({
        reps: recallCards.reps,
        dueAt: recallCards.dueAt,
        stability: recallCards.stability,
      })
      .from(recallCards)
      .where(eq(recallCards.id, cardA));
    const [cardBBefore] = await spaceDb.db
      .select({ reps: recallCards.reps })
      .from(recallCards)
      .where(eq(recallCards.id, cardB));

    const restRatingConflict = await apiApp.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ cardId: cardA, rating: 1, eventId }),
    });
    expect(restRatingConflict.status).toBe(409);
    expect(RestErrorSchema.parse(await restRatingConflict.json()).error).toBe(
      "conflict",
    );

    const restCardConflict = await apiApp.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ cardId: cardB, rating: 3, eventId }),
    });
    expect(restCardConflict.status).toBe(409);

    const trpcConflict = await apiApp.request("/trpc/recall.submitReview", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        json: { cardId: cardA, rating: 4, eventId },
      }),
    });
    expect(trpcConflict.status).toBe(409);
    expect(
      TrpcErrorSchema.parse(await trpcConflict.json()).error.json.data.code,
    ).toBe("CONFLICT");

    const mcpConflict = await apiApp.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwt}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "recall_submit_review",
          arguments: { cardId: cardA, rating: 2, eventId },
        },
      }),
    });
    expect(mcpConflict.status).toBe(200);
    expect(
      McpCallResponseSchema.parse(await mcpConflict.json()).result.isError,
    ).toBe(true);

    const [cardAAfter] = await spaceDb.db
      .select({
        reps: recallCards.reps,
        dueAt: recallCards.dueAt,
        stability: recallCards.stability,
      })
      .from(recallCards)
      .where(eq(recallCards.id, cardA));
    const [cardBAfter] = await spaceDb.db
      .select({ reps: recallCards.reps })
      .from(recallCards)
      .where(eq(recallCards.id, cardB));

    expect(cardAAfter?.reps).toBe(cardABefore?.reps);
    expect(cardAAfter?.dueAt.toISOString()).toBe(
      cardABefore?.dueAt.toISOString(),
    );
    expect(cardAAfter?.stability).toBe(cardABefore?.stability);
    expect(cardBAfter?.reps).toBe(cardBBefore?.reps);

    const logs = await spaceDb.db
      .select({ id: reviewEvents.id })
      .from(reviewEvents)
      .where(eq(reviewEvents.clientEventId, eventId));
    expect(logs.length).toBe(1);
  });

  test("when an older grade arrives after a newer grade, FSRS clamps to the newer time and due date stays after it [control:review-order]", async () => {
    const cardId = cardIds[1];
    expect(cardId).toBeDefined();
    if (cardId === undefined) return;

    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const olderTime = new Date(Date.now() - 30 * 60 * 1000);
    const newerTime = new Date(Date.now() - 10 * 60 * 1000);

    await spaceDb.db
      .update(recallCards)
      .set({ createdAt: twoHoursAgo, dueAt: twoHoursAgo })
      .where(eq(recallCards.id, cardId));

    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b03", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const newerEventId = "e2222222-2222-4222-8222-222222222222";
    const olderEventId = "e3333333-3333-4333-8333-333333333333";

    const newerResp = await apiApp.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        cardId,
        rating: 3,
        eventId: newerEventId,
        reviewedAt: newerTime.toISOString(),
      }),
    });
    expect(newerResp.status).toBe(200);
    const newer = ReviewResponseSchema.parse(await newerResp.json());
    expect(newer.card.reps).toBe(1);

    const olderResp = await apiApp.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        cardId,
        rating: 3,
        eventId: olderEventId,
        reviewedAt: olderTime.toISOString(),
      }),
    });
    expect(olderResp.status).toBe(200);
    const older = ReviewResponseSchema.parse(await olderResp.json());
    expect(older.card.reps).toBe(2);
    expect(new Date(older.card.dueAt).getTime()).toBeGreaterThan(
      newerTime.getTime(),
    );

    const [olderLog] = await spaceDb.db
      .select({
        reviewedAt: reviewEvents.reviewedAt,
        clientReviewedAt: reviewEvents.clientReviewedAt,
      })
      .from(reviewEvents)
      .where(eq(reviewEvents.clientEventId, olderEventId));
    expect(olderLog?.clientReviewedAt?.toISOString()).toBe(
      olderTime.toISOString(),
    );
    expect(olderLog?.reviewedAt.toISOString()).toBe(olderTime.toISOString());

    const [storedCard] = await spaceDb.db
      .select({ lastReviewAt: recallCards.lastReviewAt })
      .from(recallCards)
      .where(eq(recallCards.id, cardId));
    expect(storedCard?.lastReviewAt?.getTime()).toBeGreaterThanOrEqual(
      newerTime.getTime(),
    );
  });

  test("accepts legacy reviews with no eventId across REST, tRPC, and MCP [control:review-legacy-doors]", async () => {
    const cardId = cardIds[2];
    expect(cardId).toBeDefined();
    if (cardId === undefined) return;

    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b03", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const restResp = await apiApp.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ cardId, rating: 3 }),
    });
    expect(restResp.status).toBe(200);
    const restResult = ReviewResponseSchema.parse(await restResp.json());
    expect(restResult.card.reps).toBe(1);
    expect(restResult.deduplicated).toBe(false);

    const trpcResp = await apiApp.request("/trpc/recall.submitReview", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ json: { cardId, rating: 3 } }),
    });
    expect(trpcResp.status).toBe(200);
    const trpcResult = TrpcOkReviewSchema.parse(await trpcResp.json()).result
      .data.json;
    expect(trpcResult.card.reps).toBe(2);
    expect(trpcResult.eventId).not.toBe(restResult.eventId);

    const mcpResp = await apiApp.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwt}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "recall_submit_review",
          arguments: { cardId, rating: 4 },
        },
      }),
    });
    expect(mcpResp.status).toBe(200);
    const mcpCall = McpCallResponseSchema.parse(await mcpResp.json());
    expect(mcpCall.result.isError).toBeUndefined();
    const mcpResult = ReviewResponseSchema.parse(
      JSON.parse(mcpCall.result.content[0]?.text ?? "{}"),
    );
    expect(mcpResult.card.reps).toBe(3);
    expect(mcpResult.eventId).not.toBe(trpcResult.eventId);

    const logs = await spaceDb.db
      .select({ clientReviewedAt: reviewEvents.clientReviewedAt })
      .from(reviewEvents)
      .where(eq(reviewEvents.cardId, cardId));
    expect(logs.length).toBe(3);
    expect(logs.every((l) => l.clientReviewedAt === null)).toBe(true);
  });

  test("mobile offline grading removes the card locally and flushes idempotently on reconnect [control:mobile-local-queue]", async () => {
    const cardId = cardIds[3];
    expect(cardId).toBeDefined();
    if (cardId === undefined) return;

    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b03", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const driver = await openAutoSqlite(":memory:");
    const localStore = createLocalSpaceStore(driver);
    localStore.initSchema();

    const nowIso = new Date().toISOString();
    await syncMobileSpace({
      store: localStore,
      apiBaseUrl: "http://api.local",
      authToken: jwt,
      nowIso,
      fetchFn: async (url, init) => {
        const parsed = new URL(url);
        return apiApp.request(`${parsed.pathname}${parsed.search}`, init);
      },
    });

    const beforeOffline = localStore.listDueRecallCards(nowIso, 15);
    expect(beforeOffline.some((c) => c.id === cardId)).toBe(true);

    const recorded = queueOfflineReview(localStore, {
      cardId,
      rating: 3,
      reviewedAt: nowIso,
    });
    expect(z.uuid().safeParse(recorded.eventId).success).toBe(true);

    const afterOfflineReload = localStore.listDueRecallCards(nowIso, 15);
    expect(afterOfflineReload.some((c) => c.id === cardId)).toBe(false);

    const outboxBefore = localStore.listOutbox();
    expect(outboxBefore.length).toBe(1);
    expect(outboxBefore[0]?.id).toBe(recorded.eventId);

    const firstFlush = await flushOutbox({
      store: localStore,
      apiBaseUrl: "http://api.local",
      authToken: jwt,
      fetchFn: async (url, init) => {
        const parsed = new URL(url);
        return apiApp.request(`${parsed.pathname}${parsed.search}`, init);
      },
    });
    expect(firstFlush.flushedCount).toBe(1);

    const replayResp = await apiApp.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: outboxBefore[0]?.payload_json ?? "{}",
    });
    expect(replayResp.status).toBe(200);
    const replay = ReviewResponseSchema.parse(await replayResp.json());
    expect(replay.card.reps).toBe(1);
    expect(replay.deduplicated).toBe(true);

    const logs = await spaceDb.db
      .select({ id: reviewEvents.id })
      .from(reviewEvents)
      .where(eq(reviewEvents.clientEventId, recorded.eventId));
    expect(logs.length).toBe(1);

    localStore.close();
  });

  test("keeps a newer pulled revision and surfaces the card when due after a lost review response retries", async () => {
    const cardId = cardIds[4];
    expect(cardId).toBeDefined();
    if (cardId === undefined) return;

    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b03", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });
    const apiFetch = async (url: string, init?: RequestInit) => {
      const parsed = new URL(url);
      return apiApp.request(`${parsed.pathname}${parsed.search}`, init);
    };

    const driver = await openAutoSqlite(":memory:");
    const localStore = createLocalSpaceStore(driver);
    localStore.initSchema();

    const t1Iso = new Date().toISOString();
    await syncMobileSpace({
      store: localStore,
      apiBaseUrl: "http://api.local",
      authToken: jwt,
      nowIso: t1Iso,
      fetchFn: apiFetch,
    });

    const recorded = queueOfflineReview(localStore, {
      cardId,
      rating: 3,
      eventId: "e5555555-5555-4555-8555-555555555551",
      reviewedAt: t1Iso,
    });

    const PushReviewResultSchema = z.object({
      results: z.array(
        z.object({
          clientOpId: z.string(),
          kind: z.literal("recall.review"),
          status: z.literal("applied"),
          replayed: z.boolean(),
          deduplicated: z.boolean().optional(),
          card: z.object({
            id: z.uuid(),
            mode: z.string(),
            dueAt: z.string(),
            reps: z.number(),
            syncSeq: z.number().optional(),
            syncXid: z.number().optional(),
          }),
        }),
      ),
    });

    let droppedFirstResponse = false;
    let firstReviewRevision: {
      readonly syncSeq: number;
      readonly syncXid: number;
    } | null = null;
    const lostFlush = await flushOutbox({
      store: localStore,
      apiBaseUrl: "http://api.local",
      authToken: jwt,
      nowIso: t1Iso,
      fetchFn: async (url, init) => {
        const resp = await apiFetch(url, init);
        if (
          new URL(url).pathname === "/v1/sync/push" &&
          !droppedFirstResponse
        ) {
          expect(resp.status).toBe(200);
          const pushed = PushReviewResultSchema.parse(await resp.json());
          const committedFirst = pushed.results[0];
          expect(committedFirst).toBeDefined();
          if (committedFirst === undefined) {
            throw new Error("Expected recall.review push result");
          }
          expect(committedFirst.card.reps).toBe(1);
          expect(committedFirst.replayed).toBe(false);
          expect(committedFirst.deduplicated).toBe(false);
          expect(committedFirst.card.syncSeq).toBeDefined();
          expect(committedFirst.card.syncXid).toBeDefined();
          if (
            committedFirst.card.syncSeq !== undefined &&
            committedFirst.card.syncXid !== undefined
          ) {
            firstReviewRevision = {
              syncSeq: committedFirst.card.syncSeq,
              syncXid: committedFirst.card.syncXid,
            };
          }
          droppedFirstResponse = true;
          throw new Error("Simulated lost response after server commit");
        }
        return resp;
      },
    });
    expect(droppedFirstResponse).toBe(true);
    expect(firstReviewRevision).not.toBeNull();
    expect(lostFlush.flushedCount).toBe(0);
    expect(lostFlush.queuedCount).toBe(1);
    expect(localStore.listOutbox().map((item) => item.id)).toEqual([
      recorded.eventId,
    ]);

    const t2Iso = new Date(Date.parse(t1Iso) + 5_000).toISOString();
    const secondClientResp = await apiApp.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        cardId,
        rating: 4,
        eventId: "e5555555-5555-4555-8555-555555555552",
        reviewedAt: t2Iso,
      }),
    });
    expect(secondClientResp.status).toBe(200);
    const secondClient = ReviewResponseSchema.parse(
      await secondClientResp.json(),
    );
    expect(secondClient.card.reps).toBe(2);
    expect(secondClient.deduplicated).toBe(false);
    expect(secondClient.card.syncSeq).toBeDefined();
    expect(secondClient.card.syncXid).toBeDefined();

    await pullMobileDelta({
      store: localStore,
      apiBaseUrl: "http://api.local",
      authToken: jwt,
      nowIso: t2Iso,
      fetchFn: apiFetch,
    });

    const retryNowIso = new Date(Date.parse(t2Iso) + 10_000).toISOString();
    let replayObserved = false;
    const retryFlush = await flushOutbox({
      store: localStore,
      apiBaseUrl: "http://api.local",
      authToken: jwt,
      nowIso: retryNowIso,
      fetchFn: async (url, init) => {
        const resp = await apiFetch(url, init);
        if (new URL(url).pathname === "/v1/sync/push") {
          const text = await resp.text();
          const replayBody = PushReviewResultSchema.parse(JSON.parse(text));
          const replayedOp = replayBody.results[0];
          expect(replayedOp).toBeDefined();
          expect(replayedOp?.replayed).toBe(true);
          expect(replayedOp?.card.reps).toBe(1);
          expect(replayedOp?.card.syncSeq).toBe(firstReviewRevision?.syncSeq);
          expect(replayedOp?.card.syncXid).toBe(firstReviewRevision?.syncXid);
          replayObserved = true;
          return new Response(text, {
            status: resp.status,
            headers: resp.headers,
          });
        }
        return resp;
      },
    });
    expect(replayObserved).toBe(true);
    expect(retryFlush.flushedCount).toBe(1);
    expect(localStore.listOutbox()).toEqual([]);

    const localRow = z
      .object({
        reps: z.number(),
        due_at: z.string(),
        sync_xid: z.number(),
        sync_seq: z.number(),
      })
      .parse(
        driver.all(
          "select reps, due_at, sync_xid, sync_seq from recall_cards where id = ?",
          [cardId],
        )[0],
      );
    expect(localRow).toEqual({
      reps: 2,
      due_at: secondClient.card.dueAt,
      sync_xid: secondClient.card.syncXid ?? 0,
      sync_seq: secondClient.card.syncSeq ?? 0,
    });

    expect(
      driver.all("select card_id from acknowledged_reviews where card_id = ?", [
        cardId,
      ]),
    ).toEqual([]);

    const afterDue2Iso = new Date(
      Date.parse(secondClient.card.dueAt) + 60_000,
    ).toISOString();
    const dueCards = localStore.listDueRecallCards(afterDue2Iso, 15);
    const resurfaced = dueCards.find((card) => card.id === cardId);
    expect(resurfaced?.reps).toBe(2);
    expect(resurfaced?.due_at).toBe(secondClient.card.dueAt);

    const serverLogs = await spaceDb.db
      .select({ id: reviewEvents.id })
      .from(reviewEvents)
      .where(eq(reviewEvents.cardId, cardId));
    expect(serverLogs.length).toBe(2);

    const [serverCard] = await spaceDb.db
      .select({ reps: recallCards.reps })
      .from(recallCards)
      .where(eq(recallCards.id, cardId));
    expect(serverCard?.reps).toBe(2);

    localStore.close();
  });
});
