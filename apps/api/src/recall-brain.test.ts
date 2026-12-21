import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { bootSpaceDb, reviewEvents, type SpaceDb } from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { createApiApp } from "./app";
import { waitForSyncVisibility } from "../../../tooling/e2e/sync-visibility";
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
    expect(hlBody.recallCardCreated).toBe(false);

    // 3. Upgrade Highlight to active Cloze card (AI drafted via FakeAiLayer), activating enrolment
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

    // 4. Daily recall returns the enrolled active card and grading advances dueAt + inserts review_event
    const dailyBefore = await app.request("/v1/recall/daily", {
      headers: { authorization: `Bearer ${jwt1}` },
    });
    expect(dailyBefore.status).toBe(200);
    const dailyBody = (await dailyBefore.json()) as {
      cards: { id: string; mode: string; reps: number }[];
    };
    expect(dailyBody.cards.length).toBe(1);
    const cardId = dailyBody.cards[0]?.id;
    expect(cardId).toBe(upgradeBody.card.id);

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

    const mcpSearch = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwt1}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "library_search",
          arguments: { query: "metis", brainStatuses: ["evergreen"] },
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

    const restAll = await app.request("/v1/library/search?query=metis", {
      headers: { authorization: `Bearer ${jwt1}` },
    });
    expect(restAll.status).toBe(200);
    const restAllBody = (await restAll.json()) as {
      hits: { title: string | null }[];
    };
    expect(
      restAllBody.hits.some((h) => h.title === "Inbox Noise About Metis"),
    ).toBe(true);

    const user2Search = await app.request("/v1/library/search?query=metis", {
      headers: { authorization: `Bearer ${jwt2}` },
    });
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
      const createdHl = z
        .object({ highlight: z.object({ id: z.uuid() }) })
        .parse(await hl.json());
      const createdCard = await app.request("/v1/recall/cards", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt2}`,
        },
        body: JSON.stringify({
          subject: { kind: "highlight", highlightId: createdHl.highlight.id },
          mode: "cloze",
          front: passage,
        }),
      });
      expect(createdCard.status).toBe(200);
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
      select count(*)::text as count from public.review_events where client_event_id = ${event1}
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
        reviewedAt: reviewEvents.reviewedAt,
        clientReviewedAt: reviewEvents.clientReviewedAt,
      })
      .from(reviewEvents)
      .where(eq(reviewEvents.clientEventId, event2));
    const savedLog = savedLogRows[0];
    expect(savedLog).toBeDefined();
    expect(savedLog?.clientReviewedAt?.toISOString()).toBe(olderTime);
    expect(savedLog?.reviewedAt.getTime()).toBeGreaterThanOrEqual(
      new Date(olderTime).getTime(),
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

  test("supports Standalone Highlights, 409 target_conflict across 3 doors, Snapshot anchors, Document delete conversion, and null-Document paths", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/brain", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const StandaloneResponseSchema = z.object({
      highlight: z.object({
        id: z.uuid(),
        documentId: z.string().nullable(),
        text: z.string(),
        note: z.string().nullable(),
        provenance: z.string().nullable(),
        attributedTo: z.string().nullable(),
        attributedWork: z.string().nullable(),
        attributedUrl: z.string().nullable(),
        attributedLocator: z.string().nullable(),
        convertedFromDocumentId: z.string().nullable(),
      }),
      deduplicated: z.boolean(),
      recallCardCreated: z.boolean(),
    });

    const RestConflictSchema = z.object({
      error: z.literal("conflict"),
      reason: z.literal("target_conflict"),
      existingHighlightId: z.uuid(),
      message: z.string(),
    });

    const TrpcConflictSchema = z.object({
      error: z.object({
        json: z.object({
          data: z.object({
            code: z.literal("CONFLICT"),
            httpStatus: z.literal(409),
            reason: z.literal("target_conflict"),
            existingHighlightId: z.uuid(),
          }),
        }),
      }),
    });

    const McpConflictTextSchema = z.object({
      error: z.literal("conflict"),
      status: z.literal(409),
      reason: z.literal("target_conflict"),
      existingHighlightId: z.uuid(),
      message: z.string(),
    });

    const sharedPassage =
      "B06 astrolabe triangulation quote shared across direct and converted rows.";

    const createdDirectResp = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        text: sharedPassage,
        note: "Direct standalone note",
        provenance: "secondhand",
        attributedTo: "Hipparchus",
        attributedWork: "Star Catalogue",
        attributedUrl: "https://example.com/star-catalogue",
        attributedLocator: "Book II",
      }),
    });
    expect(createdDirectResp.status).toBe(200);
    const createdDirect = StandaloneResponseSchema.parse(
      await createdDirectResp.json(),
    );
    expect(createdDirect.highlight.documentId).toBeNull();
    expect(createdDirect.highlight.provenance).toBe("secondhand");
    expect(createdDirect.deduplicated).toBe(false);
    expect(createdDirect.recallCardCreated).toBe(false);

    const idempotentRetry = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        text: sharedPassage,
        note: "Direct standalone note",
        provenance: "secondhand",
        attributedTo: "Hipparchus",
        attributedWork: "Star Catalogue",
        attributedUrl: "https://example.com/star-catalogue",
        attributedLocator: "Book II",
      }),
    });
    expect(idempotentRetry.status).toBe(200);
    const retryBody = StandaloneResponseSchema.parse(
      await idempotentRetry.json(),
    );
    expect(retryBody.deduplicated).toBe(true);
    expect(retryBody.highlight.id).toBe(createdDirect.highlight.id);

    const restConflictResp = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        text: sharedPassage.toUpperCase(),
        provenance: "disputed",
        attributedTo: "Different Author",
      }),
    });
    expect(restConflictResp.status).toBe(409);
    const restConflict = RestConflictSchema.parse(
      await restConflictResp.json(),
    );
    expect(restConflict.existingHighlightId).toBe(createdDirect.highlight.id);

    const trpcConflictResp = await app.request(
      "/trpc/highlights.createStandalone",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt1}`,
        },
        body: JSON.stringify({
          json: {
            text: sharedPassage,
            provenance: "unverified",
            attributedTo: "Changed Over tRPC",
          },
        }),
      },
    );
    expect(trpcConflictResp.status).toBe(409);
    const trpcConflict = TrpcConflictSchema.parse(
      await trpcConflictResp.json(),
    );
    expect(trpcConflict.error.json.data.existingHighlightId).toBe(
      createdDirect.highlight.id,
    );

    const mcpConflictResp = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwt1}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "highlights_create_standalone",
          arguments: {
            text: sharedPassage,
            provenance: "verified",
            attributedTo: "Changed Over MCP",
          },
        },
      }),
    });
    expect(mcpConflictResp.status).toBe(200);
    const mcpConflictRaw = z
      .object({
        result: z.object({
          isError: z.literal(true),
          content: z.array(z.object({ text: z.string() })),
        }),
      })
      .parse(await mcpConflictResp.json());
    const mcpConflict = McpConflictTextSchema.parse(
      JSON.parse(mcpConflictRaw.result.content[0]?.text ?? "{}"),
    );
    expect(mcpConflict.existingHighlightId).toBe(createdDirect.highlight.id);

    const secondStandaloneResp = await app.request(
      "/v1/highlights/standalone",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt1}`,
        },
        body: JSON.stringify({
          text: "B06 secondary standalone highlight for update conflict check.",
          provenance: "unverified",
        }),
      },
    );
    expect(secondStandaloneResp.status).toBe(200);
    const secondStandalone = StandaloneResponseSchema.parse(
      await secondStandaloneResp.json(),
    );

    const updateConflictResp = await app.request("/v1/highlights/standalone", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        id: secondStandalone.highlight.id,
        text: sharedPassage,
      }),
    });
    expect(updateConflictResp.status).toBe(409);
    const updateConflict = RestConflictSchema.parse(
      await updateConflictResp.json(),
    );
    expect(updateConflict.existingHighlightId).toBe(createdDirect.highlight.id);

    const updateOkResp = await app.request("/v1/highlights/standalone", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        id: secondStandalone.highlight.id,
        provenance: "verified",
        attributedWork: "Longitude Notes",
      }),
    });
    expect(updateOkResp.status).toBe(200);
    const updatedStandalone = z
      .object({
        highlight: z.object({
          id: z.uuid(),
          provenance: z.string().nullable(),
          attributedWork: z.string().nullable(),
        }),
      })
      .parse(await updateOkResp.json());
    expect(updatedStandalone.highlight.provenance).toBe("verified");
    expect(updatedStandalone.highlight.attributedWork).toBe("Longitude Notes");

    const raceText = "B06 concurrent race standalone highlight passage.";
    const raceResults = await Promise.all([
      app.request("/v1/highlights/standalone", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt1}`,
        },
        body: JSON.stringify({
          text: raceText,
          provenance: "secondhand",
          attributedTo: "Race Author A",
        }),
      }),
      app.request("/v1/highlights/standalone", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt1}`,
        },
        body: JSON.stringify({
          text: raceText,
          provenance: "disputed",
          attributedTo: "Race Author B",
        }),
      }),
    ]);
    const raceStatuses = raceResults.map((r) => r.status).sort();
    expect(raceStatuses).toEqual([200, 409]);

    const readerDocResp = await app.request("/v1/ingestion/newsletter", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        to: "read+b06@inbox.almetia.com",
        from: "Ada Lovelace <ada@example.com>",
        subject: "B06 Anchor And Delete Subject",
        html: "<p>Astrolabe triangulation guides ocean navigation cleanly.</p>",
      }),
    });
    expect(readerDocResp.status).toBe(200);

    const listDocsResp = await app.request("/v1/documents?limit=20", {
      headers: { authorization: `Bearer ${jwt1}` },
    });
    expect(listDocsResp.status).toBe(200);
    const docsList = z
      .object({
        documents: z.array(z.object({ id: z.uuid(), title: z.string() })),
      })
      .parse(await listDocsResp.json());
    const targetDoc = docsList.documents.find(
      (d) => d.title === "B06 Anchor And Delete Subject",
    );
    expect(targetDoc).toBeDefined();
    if (targetDoc === undefined) return;

    const docDetailResp = await app.request(
      `/v1/documents/detail?documentId=${targetDoc.id}`,
      { headers: { authorization: `Bearer ${jwt1}` } },
    );
    expect(docDetailResp.status).toBe(200);
    const docDetail = z
      .object({
        snapshot: z.object({ id: z.uuid() }).nullable(),
      })
      .parse(await docDetailResp.json());
    expect(docDetail.snapshot).not.toBeNull();
    const validSnapId = docDetail.snapshot?.id;
    if (validSnapId === undefined) return;

    const foreignAnchorResp = await app.request("/v1/highlights", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        documentId: targetDoc.id,
        text: "Foreign snapshot anchor must fail 400",
        anchor: {
          snapshotId: "99999999-9999-4999-8999-999999999999",
          exact: "Foreign snapshot anchor must fail 400",
          prefix: "",
          suffix: "",
          startOffset: 0,
          endOffset: 37,
        },
      }),
    });
    expect(foreignAnchorResp.status).toBe(400);

    await app.request("/v1/documents/triage", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        documentId: targetDoc.id,
        readingStatus: "archived",
        brainStatus: "evergreen",
      }),
    });

    const anchoredHlResp = await app.request("/v1/highlights", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        documentId: targetDoc.id,
        text: sharedPassage,
        note: "Doc highlight note preserved across delete",
        locationStart: "p. 42",
        anchor: {
          snapshotId: validSnapId,
          exact: sharedPassage,
          prefix: "",
          suffix: "",
          startOffset: 0,
          endOffset: sharedPassage.length,
        },
      }),
    });
    expect(anchoredHlResp.status).toBe(200);
    const anchoredHl = z
      .object({
        highlight: z.object({
          id: z.uuid(),
          anchor: z.object({ snapshotId: z.uuid() }).nullable(),
        }),
        recallCardCreated: z.boolean(),
      })
      .parse(await anchoredHlResp.json());
    expect(anchoredHl.highlight.anchor?.snapshotId).toBe(validSnapId);
    expect(anchoredHl.recallCardCreated).toBe(false);

    const deleteDocResp = await app.request(
      `/v1/documents?documentId=${targetDoc.id}`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${jwt1}` },
      },
    );
    expect(deleteDocResp.status).toBe(200);
    const deletedDoc = z
      .object({
        documentId: z.uuid(),
        convertedHighlightCount: z.number(),
        convertedHighlightIds: z.array(z.uuid()),
      })
      .parse(await deleteDocResp.json());
    expect(deletedDoc.convertedHighlightCount).toBe(1);
    expect(deletedDoc.convertedHighlightIds).toEqual([anchoredHl.highlight.id]);

    const standaloneListResp = await app.request(
      "/v1/highlights?origin=standalone&limit=50",
      { headers: { authorization: `Bearer ${jwt1}` } },
    );
    expect(standaloneListResp.status).toBe(200);
    const standaloneList = z
      .object({
        highlights: z.array(
          z.object({
            id: z.uuid(),
            documentId: z.string().nullable(),
            provenance: z.string().nullable(),
            attributedWork: z.string().nullable(),
            attributedLocator: z.string().nullable(),
            convertedFromDocumentId: z.string().nullable(),
            note: z.string().nullable(),
          }),
        ),
      })
      .parse(await standaloneListResp.json());
    const convertedRow = standaloneList.highlights.find(
      (h) => h.id === anchoredHl.highlight.id,
    );
    expect(convertedRow).toBeDefined();
    expect(convertedRow?.documentId).toBeNull();
    expect(convertedRow?.provenance).toBe("verified");
    expect(convertedRow?.attributedWork).toBe("B06 Anchor And Delete Subject");
    expect(convertedRow?.attributedLocator).toBe("p. 42");
    expect(convertedRow?.convertedFromDocumentId).toBe(targetDoc.id);
    expect(convertedRow?.note).toBe(
      "Doc highlight note preserved across delete",
    );

    const directStillUnchanged = standaloneList.highlights.find(
      (h) => h.id === createdDirect.highlight.id,
    );
    expect(directStillUnchanged?.provenance).toBe("secondhand");
    expect(directStillUnchanged?.convertedFromDocumentId).toBeNull();

    const searchStandaloneResp = await app.request(
      "/v1/library/search?query=triangulation&brainStatuses=evergreen",
      { headers: { authorization: `Bearer ${jwt1}` } },
    );
    expect(searchStandaloneResp.status).toBe(200);
    const searchStandalone = z
      .object({
        hits: z.array(
          z.object({
            kind: z.enum(["document", "highlight", "note"]),
            id: z.string(),
            citation: z.object({
              kind: z.string(),
              documentId: z.string().nullable().optional(),
            }),
          }),
        ),
      })
      .parse(await searchStandaloneResp.json());
    expect(
      searchStandalone.hits.some(
        (h) =>
          h.kind === "highlight" &&
          h.id === createdDirect.highlight.id &&
          h.citation.documentId === null,
      ),
    ).toBe(true);
    expect(
      searchStandalone.hits.some(
        (h) =>
          h.kind === "highlight" &&
          h.id === anchoredHl.highlight.id &&
          h.citation.documentId === null,
      ),
    ).toBe(true);

    const upgradeStandaloneResp = await app.request("/v1/recall/upgrade", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        highlightId: createdDirect.highlight.id,
        mode: "cloze",
      }),
    });
    expect(upgradeStandaloneResp.status).toBe(200);
    const upgradedCard = z
      .object({
        card: z.object({
          id: z.uuid(),
          highlightId: z.uuid().nullable(),
          mode: z.literal("cloze"),
        }),
      })
      .parse(await upgradeStandaloneResp.json());
    expect(upgradedCard.card.highlightId).toBe(createdDirect.highlight.id);

    const readingDocResp = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        url: "https://almetia.com/b06/navigation-reader",
        title: "Astrolabe Triangulation Reader",
      }),
    });
    expect(readingDocResp.status).toBe(200);
    const readingDocId = z
      .object({ document: z.object({ id: z.uuid() }) })
      .parse(await readingDocResp.json()).document.id;

    const relatedResp = await app.request(
      `/v1/brain/related-highlights?documentId=${readingDocId}&query=astrolabe%20triangulation`,
      { headers: { authorization: `Bearer ${jwt1}` } },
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
          item.highlightId === createdDirect.highlight.id &&
          item.documentId === null &&
          item.documentTitle === "Star Catalogue",
      ),
    ).toBe(true);

    const ghostResp = await app.request("/v1/brain/ghostreader", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        documentId: readingDocId,
        prompt: "Connect astrolabe triangulation highlights",
        includeRelated: true,
      }),
    });
    expect(ghostResp.status).toBe(200);

    await waitForSyncVisibility(spaceDb);
    const syncPullResp = await app.request(
      "/v1/sync/pull?sinceXid=0&sinceSeq=0&limit=500",
      { headers: { authorization: `Bearer ${jwt1}` } },
    );
    expect(syncPullResp.status).toBe(200);
    const syncPull = z
      .object({
        highlights: z.array(
          z.object({
            id: z.uuid(),
            documentId: z.string().nullable(),
            provenance: z.string().nullable(),
            convertedFromDocumentId: z.string().nullable(),
          }),
        ),
      })
      .parse(await syncPullResp.json());
    const syncedConverted = syncPull.highlights.find(
      (h) => h.id === anchoredHl.highlight.id,
    );
    expect(syncedConverted).toEqual({
      id: anchoredHl.highlight.id,
      documentId: null,
      provenance: "verified",
      convertedFromDocumentId: targetDoc.id,
    });
  });
});
