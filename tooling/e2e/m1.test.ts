import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setInterval } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createApiApp } from "@almetia/api";
import { bootSpaceDb, type SpaceDb } from "@almetia/db";
import {
  createCompanionApp,
  generateLaunchToken,
} from "@almetia/desktop/companion";
import { FakeAiLayer } from "@almetia/domain-ai";
import { WebFetchService } from "@almetia/domain-ingestion";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import { runCacheAndEnrichPipeline } from "@almetia/tasks/documents";
import { Layer } from "effect";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const PERSONA_USER = "aa111111-1111-4111-8111-111111111111";

const SyncSnapshotSchema = z.object({
  xmin: z.coerce.bigint(),
  xmax: z.coerce.bigint(),
});

async function readSyncSnapshot(spaceDb: SpaceDb) {
  const [row] = await spaceDb.client`
    select pg_snapshot_xmin(s)::text as xmin, pg_snapshot_xmax(s)::text as xmax
    from pg_current_snapshot() s
  `;
  return SyncSnapshotSchema.parse(row);
}

async function waitForSyncVisibility(spaceDb: SpaceDb) {
  const { xmin, xmax: afterWrites } = await readSyncSnapshot(spaceDb);
  if (xmin >= afterWrites) return;
  for await (const start of setInterval(10, performance.now())) {
    const { xmin: oldest } = await readSyncSnapshot(spaceDb);
    if (oldest >= afterWrites) return;
    if (performance.now() - start >= 1_000) {
      throw new Error(
        `Sync snapshot xmin ${oldest} did not reach ${afterWrites}`,
      );
    }
  }
}

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

const READWISE_ARCHIVE = {
  count: 1,
  nextPageCursor: null,
  results: [
    {
      user_book_id: 9901,
      title: "How to Take Smart Notes",
      author: "Sönke Ahrens",
      category: "books",
      source: "kindle",
      asin: "B06WVYW33Y",
      highlights: [
        {
          id: 5001,
          text: "Permanent notes turn fleeting reading highlights into durable thinking infrastructure.",
          note: "Second brain backbone",
          location: 312,
          color: "yellow",
          tags: [{ name: "evergreen" }],
        },
      ],
    },
  ],
};

const KINDLE_CLIPPINGS = `Cunning Intelligence in Greek Culture (Marcel Detienne)
- Your Highlight on Location 88-92 | Added on Friday, November 29, 2026 9:15:00 AM

Metis operates with foresight and adaptive craft wherever rules alone fall short.
==========
`;

const ARTICLE_HTML = `<!doctype html>
<html>
  <head><title>Adaptive Craft and Spaced Memory</title></head>
  <body>
    <article>
      <h1>Adaptive Craft and Spaced Memory</h1>
      <p>Spaced repetition works best when paired with deliberate curation rather than flooding a deck with unread bookmarks.</p>
      <h2>Separating Triage from Memory</h2>
      <p>Keeping an inbox separate from evergreen knowledge preserves focus during daily review.</p>
    </article>
  </body>
</html>`;

describe("Almetia M1 End-to-End Journey [control:desktop-sync-snapshot]", () => {
  let spaceDb: SpaceDb;
  let jwt = "";
  let jwksFetch: (url: string) => Promise<Response>;
  let tempDir = "";
  let clippingsFile = "";

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 4 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${PERSONA_USER}, 'odysseus-m1@almetia.test')
      on conflict (id) do nothing
    `;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "m1-e2e-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });

    jwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "m1-e2e-k1" })
      .setSubject(PERSONA_USER)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);

    tempDir = await mkdtemp(join(tmpdir(), "almetia-m1-e2e-"));
    clippingsFile = join(tempDir, "My Clippings.txt");
    await writeFile(clippingsFile, KINDLE_CLIPPINGS, "utf8");
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${PERSONA_USER}`;
    await spaceDb.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  test("imports Readwise, syncs Kindle through Electron companion, caches and promotes a link, completes FSRS review, searches via MCP, and syncs SQLite", async () => {
    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/m1", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    // 1. Idempotent Readwise import
    const rw1 = await apiApp.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ format: "v2_json", payload: READWISE_ARCHIVE }),
    });
    expect(rw1.status).toBe(200);
    const rw1Body = (await rw1.json()) as {
      highlightsCreated: number;
      recallCardsCreated: number;
    };
    expect(rw1Body.highlightsCreated).toBe(1);
    expect(rw1Body.recallCardsCreated).toBe(0);

    const rw2 = await apiApp.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ format: "v2_json", payload: READWISE_ARCHIVE }),
    });
    expect(rw2.status).toBe(200);
    expect(
      ((await rw2.json()) as { highlightsCreated: number }).highlightsCreated,
    ).toBe(0);

    // 2. Electron desktop companion syncs Kindle USB My Clippings.txt + pulls SQLite delta
    const driver = await openAutoSqlite(":memory:");
    const localStore = createLocalSpaceStore(driver);
    localStore.initSchema();
    const launchToken = generateLaunchToken();
    const companionApp = createCompanionApp({
      launchToken,
      store: localStore,
      cloudApiBaseUrl: "http://api.local",
      cloudAuthToken: jwt,
      kindleUsbPath: clippingsFile,
      fetchFn: async (url, init) => {
        const parsedUrl = new URL(url);
        if (parsedUrl.pathname === "/v1/sync/pull") {
          await waitForSyncVisibility(spaceDb);
        }
        return apiApp.request(`${parsedUrl.pathname}${parsedUrl.search}`, init);
      },
    });

    const usbSync = await companionApp.request("/kindle/scan-usb", {
      method: "POST",
      headers: { authorization: `Bearer ${launchToken}` },
    });
    expect(usbSync.status).toBe(200);
    const usbBody = (await usbSync.json()) as {
      status: string;
      stats: {
        cursorSeq: number;
        documentsCount: number;
        highlightsCount: number;
      };
    };
    expect(usbBody.status).toBe("synced");
    expect(usbBody.stats.documentsCount).toBe(2);
    expect(usbBody.stats.highlightsCount).toBe(2);

    // 3. Save an unread inbox link (kept hidden from recall/default search) and a keeper link promoted to evergreen
    const unreadResp = await apiApp.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://almetia.com/inbox/fleeting-metis-link",
        title: "Fleeting Inbox Link",
      }),
    });
    expect(unreadResp.status).toBe(200);
    const unreadDocId = (
      (await unreadResp.json()) as { document: { id: string } }
    ).document.id;

    await apiApp.request("/v1/highlights", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        documentId: unreadDocId,
        text: "Fleeting inbox note mentioning metis that should stay out of evergreen search.",
      }),
    });

    const keeperResp = await apiApp.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://almetia.com/essays/adaptive-craft?utm_source=demo",
        title: "Adaptive Craft and Spaced Memory",
      }),
    });
    expect(keeperResp.status).toBe(200);
    const keeperDocId = (
      (await keeperResp.json()) as { document: { id: string } }
    ).document.id;

    // Run real Trigger.dev defuddle + AI enrichment pipeline
    const pipeline = await runCacheAndEnrichPipeline(
      "https://almetia.com/essays/adaptive-craft?utm_source=demo",
      {
        webFetchLayer: Layer.succeed(WebFetchService, {
          fetchHtml: async () => ARTICLE_HTML,
        }),
        aiLayer: FakeAiLayer,
      },
    );
    expect(pipeline.extracted.canonicalUrl).toBe(
      "https://almetia.com/essays/adaptive-craft",
    );
    expect(pipeline.chunks.length).toBeGreaterThanOrEqual(1);
    expect(pipeline.embeddings[0]?.length).toBe(1536);

    // Promote keeper to evergreen and highlight it
    const promoteResp = await apiApp.request("/v1/documents/triage", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        documentId: keeperDocId,
        readingStatus: "archived",
        brainStatus: "evergreen",
      }),
    });
    expect(promoteResp.status).toBe(200);

    const hlResp = await apiApp.request("/v1/highlights", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        documentId: keeperDocId,
        text: "Keeping an inbox separate from evergreen knowledge preserves focus during daily review.",
      }),
    });
    expect(hlResp.status).toBe(200);
    const hlCreated = (await hlResp.json()) as {
      highlight: { id: string };
      recallCardCreated: boolean;
    };
    expect(hlCreated.recallCardCreated).toBe(false);

    const cardResp = await apiApp.request("/v1/recall/cards", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        subject: { kind: "highlight", highlightId: hlCreated.highlight.id },
        mode: "cloze",
        front:
          "Keeping an inbox separate from {{c1::evergreen knowledge}} preserves focus during daily review.",
        back: "evergreen knowledge",
      }),
    });
    expect(cardResp.status).toBe(200);

    // 4. Complete a daily FSRS recall review
    const dailyResp = await apiApp.request("/v1/recall/daily", {
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(dailyResp.status).toBe(200);
    const dailyCards = ((await dailyResp.json()) as { cards: { id: string }[] })
      .cards;
    expect(dailyCards.length).toBe(1);

    const reviewEventId = "aa222222-2222-4222-8222-222222222222";
    const reviewedAt = new Date().toISOString();
    const reviewResp = await apiApp.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        cardId: dailyCards[0]?.id,
        rating: 3,
        eventId: reviewEventId,
        reviewedAt,
        reviewDurationMs: 1850,
      }),
    });
    expect(reviewResp.status).toBe(200);
    const M1ReviewSchema = z.object({
      card: z.object({ reps: z.number(), dueAt: z.string() }),
      reviewLogId: z.string(),
      eventId: z.uuid(),
      deduplicated: z.boolean(),
    });
    const reviewBody = M1ReviewSchema.parse(await reviewResp.json());
    expect(reviewBody.card.reps).toBe(1);
    expect(reviewBody.eventId).toBe(reviewEventId);
    expect(reviewBody.deduplicated).toBe(false);
    expect(new Date(reviewBody.card.dueAt).getTime()).toBeGreaterThan(
      Date.now(),
    );
    expect(reviewBody.reviewLogId.length).toBeGreaterThan(0);

    const reviewReplay = await apiApp.request("/v1/recall/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        cardId: dailyCards[0]?.id,
        rating: 3,
        eventId: reviewEventId,
        reviewedAt,
        reviewDurationMs: 1850,
      }),
    });
    expect(reviewReplay.status).toBe(200);
    const replayBody = M1ReviewSchema.parse(await reviewReplay.json());
    expect(replayBody.card.reps).toBe(1);
    expect(replayBody.reviewLogId).toBe(reviewBody.reviewLogId);
    expect(replayBody.deduplicated).toBe(true);

    // 5. Search Second Brain via MCP /mcp excluding unread inbox noise
    const mcpResp = await apiApp.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwt}` },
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
    expect(mcpResp.status).toBe(200);
    const mcpBody = (await mcpResp.json()) as {
      result: { content: { text: string }[] };
    };
    const searchData = JSON.parse(mcpBody.result.content[0]?.text ?? "{}") as {
      hits: { title: string | null }[];
    };
    expect(
      searchData.hits.some(
        (h) => h.title === "Cunning Intelligence in Greek Culture",
      ),
    ).toBe(true);
    expect(searchData.hits.some((h) => h.title === "Fleeting Inbox Link")).toBe(
      false,
    );

    // 6. Final desktop SQLite delta pull reflects all 4 Documents offline
    const finalSync = await companionApp.request("/sync/now", {
      method: "POST",
      headers: { authorization: `Bearer ${launchToken}` },
    });
    expect(finalSync.status).toBe(200);
    const finalStats = (await finalSync.json()) as {
      cursorSeq: number;
      documentsCount: number;
      highlightsCount: number;
    };
    expect(finalStats.cursorSeq).toBeGreaterThan(usbBody.stats.cursorSeq);
    expect(finalStats.documentsCount).toBe(4);
    expect(finalStats.highlightsCount).toBe(4);

    localStore.close();
  });
});
