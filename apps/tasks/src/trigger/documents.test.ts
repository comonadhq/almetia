import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import net from "node:net";
import {
  bootSpaceDb,
  documents,
  documentSnapshots,
  type SpaceDb,
  spaces,
} from "@almetia/db";
import { FakeAiLayer } from "@almetia/domain-ai";
import {
  makeGuardedWebFetchLayer,
  WebFetchService,
} from "@almetia/domain-ingestion";
import { and, eq } from "drizzle-orm";
import { Layer } from "effect";
import {
  executeCacheDocumentUrl,
  runCacheAndEnrichPipeline,
  STALL_TIMEOUT_MS,
  sweepStalled,
} from "./documents";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const TASK_USER = "d6666666-6666-4666-8666-666666666666";

const FIXTURE_PAGES: readonly {
  readonly slug: string;
  readonly title: string;
  readonly body: string;
}[] = [
  {
    slug: "essay-1",
    title: "Commonplace Books in Practice",
    body: "A personal commonplace book collects excerpts and observations across books, essays, and conversations so ideas compound across years of reading.",
  },
  {
    slug: "essay-2",
    title: "Spaced Repetition and Retrieval",
    body: "Active recall spaced across expanding intervals builds durable memory traces far better than highlighting passively and never revisiting passages.",
  },
  {
    slug: "essay-3",
    title: "Offline Reading Architectures",
    body: "Local SQLite mirrors paired with monotonic sync sequences let readers open cached Snapshots on airplanes without waiting for cloud round trips.",
  },
  {
    slug: "essay-4",
    title: "Guarded Web Extraction",
    body: "Pinning the validated IP address at socket creation blocks DNS rebinding attacks while keeping normal article extraction reliable and fast.",
  },
  {
    slug: "essay-5",
    title: "Evergreen Synthesis Notes",
    body: "Linking atomic notes back to exact Highlight passages preserves provenance while helping readers refine rough thoughts into clear arguments.",
  },
];

describe("apps/tasks cache and enrich pipeline", () => {
  test("extracts Markdown, chunks passages, enriches summary, and returns 1536-dim embeddings", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Cunning Intelligence</title></head>
        <body>
          <article>
            <h1>Cunning Intelligence</h1>
            <p>Metis denotes practical wisdom that adapts swiftly to shifting situations across craft and strategy.</p>
            <h2>Spaced Retrieval</h2>
            <p>Active retrieval over curated passages builds durable conceptual links without burying readers in inbox noise.</p>
          </article>
        </body>
      </html>`;

    const stubFetchLayer = Layer.succeed(WebFetchService, {
      fetchHtml: async () => html,
    });

    const result = await runCacheAndEnrichPipeline(
      "https://almetia.com/essays/metis?utm_source=rss",
      {
        webFetchLayer: stubFetchLayer,
        aiLayer: FakeAiLayer,
      },
    );

    expect(result.extracted.canonicalUrl).toBe(
      "https://almetia.com/essays/metis",
    );
    expect(result.extracted.extractedWith).toBe("defuddle");
    expect(result.chunks.length).toBeGreaterThanOrEqual(1);
    expect(result.enrichment.summaryBullets.length).toBeGreaterThanOrEqual(1);
    expect(result.embeddings.length).toBe(result.chunks.length);
    expect(result.embeddings[0]?.length).toBe(1536);
  });
});

describe("apps/tasks cacheDocumentUrlTask [control:cache-terminal]", () => {
  let spaceDb: SpaceDb;
  let spaceId = "";
  let server: http.Server;
  let port = 0;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${TASK_USER}, 'tasks-b01@almetia.test')
      on conflict (id) do nothing
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, TASK_USER));
    const first = rows[0];
    if (first === undefined) throw new Error("Expected Space for TASK_USER");
    spaceId = first.id;

    server = http.createServer((req, res) => {
      const urlPath = req.url ?? "/";
      if (urlPath === "/fail-500") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("upstream error");
        return;
      }
      const page = FIXTURE_PAGES.find((p) => `/${p.slug}` === urlPath);
      if (page === undefined) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><head><title>${page.title}</title></head><body><article><h1>${page.title}</h1><p>${page.body}</p><script>evil()</script><img src="https://cdn.example.com/a.png" onerror="alert(1)" /></article></body></html>`,
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const addr = server.address();
    port = typeof addr === "object" && addr !== null ? addr.port : 0;
  });

  afterAll(async () => {
    server.close();
    await spaceDb.client`delete from auth.users where id = ${TASK_USER}`;
    await spaceDb.close();
  });

  test("caches 5 of 5 fixture pages into sanitized Snapshots and records failed attempts on errors", async () => {
    const webFetchLayer = makeGuardedWebFetchLayer({
      lookup: async (hostname) => {
        if (hostname === "fixtures.almetia.test") {
          return [{ address: "93.184.216.34", family: 4 }];
        }
        return [{ address: "127.0.0.1", family: 4 }];
      },
      createConnection: () => net.connect({ host: "127.0.0.1", port }),
    });

    let readyCount = 0;
    for (const page of FIXTURE_PAGES) {
      const inserted = await spaceDb.db
        .insert(documents)
        .values({
          spaceId,
          kind: "web",
          title: `http://fixtures.almetia.test:${port}/${page.slug}`,
          canonicalUrl: `http://fixtures.almetia.test:${port}/${page.slug}`,
          fetchStatus: "pending",
        })
        .returning({ id: documents.id });
      const docId = inserted[0]?.id;
      expect(docId).toBeDefined();
      if (docId === undefined) continue;

      const settled = await executeCacheDocumentUrl(
        { spaceId, documentId: docId },
        { spaceDb, webFetchLayer },
      );
      expect(settled.status).toBe("ready");
      if (settled.status === "ready") {
        readyCount += 1;
      }

      const [updatedDoc] = await spaceDb.db
        .select({
          title: documents.title,
          fetchStatus: documents.fetchStatus,
          fetchError: documents.fetchError,
          fetchAttempts: documents.fetchAttempts,
        })
        .from(documents)
        .where(eq(documents.id, docId));
      expect(updatedDoc?.fetchStatus).toBe("ready");
      expect(updatedDoc?.fetchError).toBeNull();
      expect(updatedDoc?.fetchAttempts).toBe(1);
      expect(updatedDoc?.title).toBe(page.title);

      const snaps = await spaceDb.db
        .select({
          markdownContent: documentSnapshots.markdownContent,
          sanitizedHtml: documentSnapshots.sanitizedHtml,
        })
        .from(documentSnapshots)
        .where(
          and(
            eq(documentSnapshots.spaceId, spaceId),
            eq(documentSnapshots.documentId, docId),
          ),
        );
      expect(snaps.length).toBe(1);
      expect(snaps[0]?.markdownContent).toContain(page.body);
      expect(snaps[0]?.sanitizedHtml).not.toContain("<script");
      expect(snaps[0]?.sanitizedHtml).not.toContain("onerror");
    }
    expect(readyCount).toBe(5);

    const [blockedDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Loopback Target",
        canonicalUrl: `http://127.0.0.1:${port}/essay-1`,
        fetchStatus: "pending",
      })
      .returning({ id: documents.id });
    const blockedResult = await executeCacheDocumentUrl(
      { spaceId, documentId: blockedDoc?.id ?? "" },
      { spaceDb, webFetchLayer },
    );
    expect(blockedResult).toEqual({
      status: "failed",
      documentId: blockedDoc?.id ?? "",
      error: "blocked_target",
      attempts: 1,
    });

    const [httpFailDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Server Error Target",
        canonicalUrl: `http://fixtures.almetia.test:${port}/fail-500`,
        fetchStatus: "pending",
      })
      .returning({ id: documents.id });
    const httpFailResult = await executeCacheDocumentUrl(
      { spaceId, documentId: httpFailDoc?.id ?? "" },
      { spaceDb, webFetchLayer },
    );
    expect(httpFailResult.status).toBe("failed");
    if (httpFailResult.status === "failed") {
      expect(httpFailResult.attempts).toBe(1);
      expect(httpFailResult.error).toContain("500");
    }
  });

  test("sweepStalled marks pending and fetching Documents past 15 minutes failed with stalled and leaves fresh or blocked_target rows untouched", async () => {
    const now = new Date();
    const sixteenMinutesAgo = new Date(
      now.getTime() - STALL_TIMEOUT_MS - 60_000,
    );
    const fiveMinutesAgo = new Date(now.getTime() - 5 * 60 * 1000);

    const [stalledFetching] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Stalled Fetching",
        canonicalUrl: "https://stalled.example/fetching",
        fetchStatus: "fetching",
        updatedAt: sixteenMinutesAgo,
      })
      .returning({ id: documents.id });

    const [stalledPending] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Stalled Pending",
        canonicalUrl: "https://stalled.example/pending",
        fetchStatus: "pending",
        updatedAt: sixteenMinutesAgo,
      })
      .returning({ id: documents.id });

    const [freshFetching] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Fresh Fetching",
        canonicalUrl: "https://stalled.example/fresh",
        fetchStatus: "fetching",
        updatedAt: fiveMinutesAgo,
      })
      .returning({ id: documents.id });

    const [blockedOld] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Blocked Old",
        canonicalUrl: "http://127.0.0.1/blocked-old",
        fetchStatus: "failed",
        fetchError: "blocked_target",
        fetchAttempts: 1,
        updatedAt: sixteenMinutesAgo,
      })
      .returning({ id: documents.id });

    const sweep = await sweepStalled(spaceDb, { now, spaceId });
    expect([...sweep.stalledDocumentIds].sort()).toEqual(
      [stalledFetching?.id ?? "", stalledPending?.id ?? ""].sort(),
    );

    const [fetchingAfter] = await spaceDb.db
      .select({
        fetchStatus: documents.fetchStatus,
        fetchError: documents.fetchError,
      })
      .from(documents)
      .where(eq(documents.id, stalledFetching?.id ?? ""));
    expect(fetchingAfter).toEqual({
      fetchStatus: "failed",
      fetchError: "stalled",
    });

    const [pendingAfter] = await spaceDb.db
      .select({
        fetchStatus: documents.fetchStatus,
        fetchError: documents.fetchError,
      })
      .from(documents)
      .where(eq(documents.id, stalledPending?.id ?? ""));
    expect(pendingAfter).toEqual({
      fetchStatus: "failed",
      fetchError: "stalled",
    });

    const [freshAfter] = await spaceDb.db
      .select({
        fetchStatus: documents.fetchStatus,
        fetchError: documents.fetchError,
      })
      .from(documents)
      .where(eq(documents.id, freshFetching?.id ?? ""));
    expect(freshAfter).toEqual({ fetchStatus: "fetching", fetchError: null });

    const [blockedAfter] = await spaceDb.db
      .select({
        fetchStatus: documents.fetchStatus,
        fetchError: documents.fetchError,
      })
      .from(documents)
      .where(eq(documents.id, blockedOld?.id ?? ""));
    expect(blockedAfter).toEqual({
      fetchStatus: "failed",
      fetchError: "blocked_target",
    });

    const blockedRetryAttempt = await executeCacheDocumentUrl(
      { spaceId, documentId: blockedOld?.id ?? "" },
      { spaceDb },
    );
    expect(blockedRetryAttempt).toEqual({
      status: "failed",
      documentId: blockedOld?.id ?? "",
      error: "blocked_target",
      attempts: 1,
    });
  });

  test("keeps transient DNS lookup errors retryable in executeCacheDocumentUrl until DNS recovers", async () => {
    let dnsRecovered = false;
    const flakyDnsLayer = makeGuardedWebFetchLayer({
      lookup: async (hostname) => {
        if (!dnsRecovered) {
          const err = new Error(`getaddrinfo EAI_AGAIN ${hostname}`);
          throw Object.assign(err, { code: "EAI_AGAIN" });
        }
        return [{ address: "93.184.216.34", family: 4 }];
      },
      createConnection: () => net.connect({ host: "127.0.0.1", port }),
    });

    const [doc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Transient DNS Target",
        canonicalUrl: `http://transient-dns.almetia.test:${port}/essay-1`,
        fetchStatus: "pending",
      })
      .returning({ id: documents.id });
    const docId = doc?.id ?? "";
    expect(docId.length).toBeGreaterThan(0);

    const firstAttempt = await executeCacheDocumentUrl(
      { spaceId, documentId: docId },
      { spaceDb, webFetchLayer: flakyDnsLayer },
    );
    expect(firstAttempt.status).toBe("failed");
    if (firstAttempt.status === "failed") {
      expect(firstAttempt.error).toContain("dns_lookup_failed");
      expect(firstAttempt.error).not.toBe("blocked_target");
      expect(firstAttempt.attempts).toBe(1);
    }

    dnsRecovered = true;
    const retryAttempt = await executeCacheDocumentUrl(
      { spaceId, documentId: docId },
      { spaceDb, webFetchLayer: flakyDnsLayer },
    );
    expect(retryAttempt.status).toBe("ready");
  });
});
