import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { bootSpaceDb, type SpaceDb } from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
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
});
