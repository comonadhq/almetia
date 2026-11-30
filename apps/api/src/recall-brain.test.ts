import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { bootSpaceDb, reviewLogs, type SpaceDb } from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { createApiApp } from "./app";
import type { FetchLike } from "./auth/jwks";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_1 = "b5111111-1111-4111-8111-111111111111";
const USER_2 = "b5222222-2222-4222-8222-222222222222";

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

describe("apps/api recall, highlights, notes, and hybrid brain search doors", () => {
  let spaceDb: SpaceDb;
  let jwt1 = "";
  let jwt2 = "";
  let jwksFetch: FetchLike;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_1}, 'brain-1@almetia.test'), (${USER_2}, 'brain-2@almetia.test')
      on conflict (id) do nothing
    `;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "brain-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });

    jwt1 = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "brain-k1" })
      .setSubject(USER_1)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);
    jwt2 = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "brain-k1" })
      .setSubject(USER_2)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id in (${USER_1}, ${USER_2})`;
    await spaceDb.close();
  });

  test("runs daily FSRS recall, writes Review Log, upgrades to Cloze, and serves scoped hybrid search on REST and MCP", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/brain", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    // 1. Save an unread inbox link (brainStatus = none) and highlight it
    const inboxSave = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        url: "https://almetia.com/inbox/odyssey-noise",
        title: "Inbox Noise About Metis",
      }),
    });
    expect(inboxSave.status).toBe(200);
    const inboxDoc = (await inboxSave.json()) as {
      document: { id: string };
    };

    const inboxHl = await app.request("/v1/highlights", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        documentId: inboxDoc.document.id,
        text: "Unpromoted inbox passage mentioning Odysseus and metis.",
      }),
    });
    expect(inboxHl.status).toBe(200);
    const inboxHlBody = (await inboxHl.json()) as {
      recallCardCreated: boolean;
    };
    expect(inboxHlBody.recallCardCreated).toBe(false);

    // 2. Save a second link, promote to evergreen, and create a Highlight
    const keepSave = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        url: "https://almetia.com/library/cunning-intelligence",
        title: "Cunning Intelligence in Greek Culture",
      }),
    });
    expect(keepSave.status).toBe(200);
    const keepDoc = (await keepSave.json()) as { document: { id: string } };

    const promoteResp = await app.request("/v1/documents/triage", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        documentId: keepDoc.document.id,
        readingStatus: "archived",
        brainStatus: "evergreen",
      }),
    });
    expect(promoteResp.status).toBe(200);

    const hlResp = await app.request("/v1/highlights", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        documentId: keepDoc.document.id,
        text: "Metis combines foresight, resourcefulness, and adaptive judgment under uncertainty.",
        note: "Core principle for Almetia",
      }),
    });
    expect(hlResp.status).toBe(200);
    const hlBody = (await hlResp.json()) as {
      highlight: { id: string };
      recallCardCreated: boolean;
    };
    expect(hlBody.recallCardCreated).toBe(true);

    // 3. Daily recall returns the passive card and grading advances dueAt + inserts review_log
    const dailyBefore = await app.request("/v1/recall/daily", {
      headers: { authorization: `Bearer ${jwt1}` },
    });
    expect(dailyBefore.status).toBe(200);
    const dailyBody = (await dailyBefore.json()) as {
      cards: { id: string; mode: string; reps: number }[];
    };
    expect(dailyBody.cards.length).toBe(1);
    const cardId = dailyBody.cards[0]?.id;
    expect(cardId).toBeDefined();

    const reviewResp = await app.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        cardId,
        rating: 3,
        reviewDurationMs: 2400,
      }),
    });
    expect(reviewResp.status).toBe(200);
    const reviewBody = (await reviewResp.json()) as {
      card: { reps: number; dueAt: string };
      reviewLogId: string;
    };
    expect(reviewBody.card.reps).toBe(1);
    expect(new Date(reviewBody.card.dueAt).getTime()).toBeGreaterThan(
      Date.now(),
    );
    expect(reviewBody.reviewLogId.length).toBeGreaterThan(0);

    // 4. Upgrade Highlight to active Cloze card (AI drafted via FakeAiLayer)
    const upgradeResp = await app.request("/v1/recall/upgrade", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        highlightId: hlBody.highlight.id,
        mode: "cloze",
      }),
    });
    expect(upgradeResp.status).toBe(200);
    const upgradeBody = (await upgradeResp.json()) as {
      card: { id: string; mode: string; front: string };
    };
    expect(upgradeBody.card.mode).toBe("cloze");
    expect(upgradeBody.card.front).toContain("{{c1::");

    // 5. Upsert Evergreen Note linked to the Highlight
    const noteResp = await app.request("/v1/notes", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        title: "Metis and Spaced Recall",
        slug: "metis-and-spaced-recall",
        bodyMarkdown:
          "Metis thrives when curated highlights resurface at the edge of forgetting.",
        links: [
          {
            toType: "highlight",
            toId: hlBody.highlight.id,
            relation: "supports",
          },
        ],
      }),
    });
    expect(noteResp.status).toBe(200);
    const noteBody = (await noteResp.json()) as {
      note: { id: string };
      linksCreated: number;
    };
    expect(noteBody.linksCreated).toBe(1);

    // 6. Hybrid search via MCP brain_search excludes inbox noise by default
    const mcpSearch = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwt1}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "brain_search",
          arguments: { query: "metis", scope: "evergreen" },
        },
      }),
    });
    expect(mcpSearch.status).toBe(200);
    const mcpBody = (await mcpSearch.json()) as {
      result: { content: { text: string }[] };
    };
    const parsedSearch = JSON.parse(
      mcpBody.result.content[0]?.text ?? "{}",
    ) as { hits: { title: string | null }[] };
    expect(parsedSearch.hits.length).toBeGreaterThanOrEqual(2);
    expect(
      parsedSearch.hits.some((h) => h.title === "Inbox Noise About Metis"),
    ).toBe(false);

    // 7. REST search with scope=all includes the inbox item, while User 2 sees 0 hits
    const restAll = await app.request(
      "/v1/brain/search?query=metis&scope=all",
      {
        headers: { authorization: `Bearer ${jwt1}` },
      },
    );
    expect(restAll.status).toBe(200);
    const restAllBody = (await restAll.json()) as {
      hits: { title: string | null }[];
    };
    expect(
      restAllBody.hits.some((h) => h.title === "Inbox Noise About Metis"),
    ).toBe(true);

    const user2Search = await app.request(
      "/v1/brain/search?query=metis&scope=all",
      {
        headers: { authorization: `Bearer ${jwt2}` },
      },
    );
    expect(user2Search.status).toBe(200);
    const user2Body = (await user2Search.json()) as { hits: unknown[] };
    expect(user2Body.hits).toEqual([]);
  });

  test("deduplicates replayed reviews by eventId, rejects conflicts with 409/CONFLICT/MCP error, and clamps reverse-order review times", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/brain", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const ReviewResponseSchema = z.object({
      card: z.object({
        id: z.string(),
        reps: z.number(),
        dueAt: z.string(),
      }),
      reviewLogId: z.string(),
      eventId: z.uuid(),
      deduplicated: z.boolean(),
    });
    const ErrorResponseSchema = z.object({
      error: z.string(),
      message: z.string(),
    });
    const McpToolResultSchema = z.object({
      result: z.object({
        isError: z.boolean().optional(),
        content: z.array(z.object({ text: z.string() })),
      }),
    });

    const docResp = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt2}`,
      },
      body: JSON.stringify({
        url: "https://almetia.com/library/idempotent-recall",
        title: "Idempotent Recall Study",
      }),
    });
    expect(docResp.status).toBe(200);
    const docId = z
      .object({ document: z.object({ id: z.uuid() }) })
      .parse(await docResp.json()).document.id;

    const promote = await app.request("/v1/documents/triage", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt2}`,
      },
      body: JSON.stringify({
        documentId: docId,
        readingStatus: "archived",
        brainStatus: "evergreen",
      }),
    });
    expect(promote.status).toBe(200);

    for (const passage of [
      "First passage for idempotent recall grading.",
      "Second passage for cross-card conflict testing.",
    ]) {
      const hl = await app.request("/v1/highlights", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt2}`,
        },
        body: JSON.stringify({ documentId: docId, text: passage }),
      });
      expect(hl.status).toBe(200);
    }

    const dailyResp = await app.request("/v1/recall/daily", {
      headers: { authorization: `Bearer ${jwt2}` },
    });
    expect(dailyResp.status).toBe(200);
    const cards = z
      .object({ cards: z.array(z.object({ id: z.uuid() })) })
      .parse(await dailyResp.json()).cards;
    const cardA = cards[0]?.id;
    const cardB = cards[1]?.id;
    expect(cardA).toBeDefined();
    expect(cardB).toBeDefined();
    if (cardA === undefined || cardB === undefined) return;

    const event1 = "d1111111-1111-4111-8111-111111111111";
    const newerTime = new Date(Date.now() - 5_000).toISOString();
    const olderTime = new Date(Date.now() - 60_000).toISOString();

    const first = await app.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt2}`,
      },
      body: JSON.stringify({
        cardId: cardA,
        rating: 3,
        eventId: event1,
        reviewedAt: newerTime,
      }),
    });
    expect(first.status).toBe(200);
    const firstBody = ReviewResponseSchema.parse(await first.json());
    expect(firstBody.card.reps).toBe(1);
    expect(firstBody.eventId).toBe(event1);
    expect(firstBody.deduplicated).toBe(false);

    const replay = await app.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt2}`,
      },
      body: JSON.stringify({
        cardId: cardA,
        rating: 3,
        eventId: event1,
        reviewedAt: newerTime,
      }),
    });
    expect(replay.status).toBe(200);
    const replayBody = ReviewResponseSchema.parse(await replay.json());
    expect(replayBody.card.reps).toBe(1);
    expect(replayBody.reviewLogId).toBe(firstBody.reviewLogId);
    expect(replayBody.deduplicated).toBe(true);

    const logCountRows = await spaceDb.client<{ count: string }[]>`
      select count(*)::text as count from public.review_logs where client_event_id = ${event1}
    `;
    expect(Number(logCountRows[0]?.count ?? "0")).toBe(1);

    const restConflict = await app.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt2}`,
      },
      body: JSON.stringify({
        cardId: cardA,
        rating: 1,
        eventId: event1,
      }),
    });
    expect(restConflict.status).toBe(409);
    const restConflictBody = ErrorResponseSchema.parse(
      await restConflict.json(),
    );
    expect(restConflictBody.error).toBe("conflict");

    const crossCardConflict = await app.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt2}`,
      },
      body: JSON.stringify({
        cardId: cardB,
        rating: 3,
        eventId: event1,
      }),
    });
    expect(crossCardConflict.status).toBe(409);

    const trpcConflict = await app.request("/trpc/recall.submitReview", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt2}`,
      },
      body: JSON.stringify({
        json: {
          cardId: cardA,
          rating: 4,
          eventId: event1,
        },
      }),
    });
    expect(trpcConflict.status).toBe(409);

    const mcpConflict = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwt2}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "recall_submit_review",
          arguments: {
            cardId: cardA,
            rating: 2,
            eventId: event1,
          },
        },
      }),
    });
    expect(mcpConflict.status).toBe(200);
    const mcpConflictBody = McpToolResultSchema.parse(await mcpConflict.json());
    expect(mcpConflictBody.result.isError).toBe(true);

    const event2 = "d2222222-2222-4222-8222-222222222222";
    const reverseOrder = await app.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt2}`,
      },
      body: JSON.stringify({
        cardId: cardA,
        rating: 3,
        eventId: event2,
        reviewedAt: olderTime,
      }),
    });
    expect(reverseOrder.status).toBe(200);
    const reverseBody = ReviewResponseSchema.parse(await reverseOrder.json());
    expect(reverseBody.card.reps).toBe(2);
    expect(new Date(reverseBody.card.dueAt).getTime()).toBeGreaterThan(
      new Date(newerTime).getTime(),
    );

    const savedLogRows = await spaceDb.db
      .select({
        reviewedAt: reviewLogs.reviewedAt,
        clientReviewedAt: reviewLogs.clientReviewedAt,
      })
      .from(reviewLogs)
      .where(eq(reviewLogs.clientEventId, event2));
    const savedLog = savedLogRows[0];
    expect(savedLog).toBeDefined();
    expect(savedLog?.clientReviewedAt?.toISOString()).toBe(olderTime);
    expect(savedLog?.reviewedAt.getTime()).toBeGreaterThanOrEqual(
      new Date(newerTime).getTime(),
    );

    const lateReplay = await app.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt2}`,
      },
      body: JSON.stringify({
        cardId: cardA,
        rating: 3,
        eventId: event1,
        reviewedAt: newerTime,
      }),
    });
    expect(lateReplay.status).toBe(200);
    const lateReplayBody = ReviewResponseSchema.parse(await lateReplay.json());
    expect(lateReplayBody.reviewLogId).toBe(firstBody.reviewLogId);
    expect(lateReplayBody.deduplicated).toBe(true);
    expect(lateReplayBody.card.reps).toBe(firstBody.card.reps);
    expect(lateReplayBody.card.dueAt).toBe(firstBody.card.dueAt);

    const legacy = await app.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt2}`,
      },
      body: JSON.stringify({
        cardId: cardB,
        rating: 3,
      }),
    });
    expect(legacy.status).toBe(200);
    const legacyBody = ReviewResponseSchema.parse(await legacy.json());
    expect(legacyBody.card.reps).toBe(1);
    expect(legacyBody.deduplicated).toBe(false);
  });
});
