import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  bootSpaceDb,
  captureEvents,
  chunks,
  documentMedia,
  documentMediaLinks,
  documents,
  documentSnapshots,
  highlights,
  type SpaceDb,
  spaces,
} from "@almetia/db";
import { AiError, AiService, FakeAiLayer } from "@almetia/domain-ai";
import {
  chunkMarkdown,
  derivePlaceholderTitleFromUrl,
  extractMarkdownImageUrls,
  makeGuardedWebFetchLayer,
  rasterizeInlineSvgToPng,
  resolveBundledSvgFontFiles,
  WebFetchService,
} from "@almetia/domain-ingestion";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { and, eq, isNull } from "drizzle-orm";
import { Effect, Layer } from "effect";
import triggerConfig, {
  bundleSvgRasterFontsIntoOutput,
} from "../../trigger.config";
import {
  executeCacheDocumentUrl,
  repairLegacyDocumentSnapshots,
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
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });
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
    await spaceDb.client`delete from private.document_media_purge_queue where space_id = ${spaceId}::uuid`;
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

    await spaceDb.db
      .update(documents)
      .set({ fetchStatus: "pending", fetchError: null })
      .where(eq(documents.id, docId));

    dnsRecovered = true;
    const retryAttempt = await executeCacheDocumentUrl(
      { spaceId, documentId: docId },
      { spaceDb, webFetchLayer: flakyDnsLayer },
    );
    expect(retryAttempt.status).toBe("ready");
  });

  test("claims only pending Documents atomically and never overwrites a ready Document from a stale worker", async () => {
    const [readyDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Already Ready Article",
        canonicalUrl: `http://fixtures.almetia.test:${port}/race-ready`,
        fetchStatus: "ready",
        fetchError: null,
        fetchAttempts: 1,
      })
      .returning({ id: documents.id });
    const readyDocId = readyDoc?.id ?? "";
    expect(readyDocId.length).toBeGreaterThan(0);

    const [existingSnap] = await spaceDb.db
      .insert(documentSnapshots)
      .values({
        spaceId,
        documentId: readyDocId,
        markdownContent: "Existing archived snapshot body.",
        sanitizedHtml: "<p>Existing archived snapshot body.</p>",
        extractedWith: "defuddle",
        contentHash: "ready-doc-hash-1",
      })
      .returning({ id: documentSnapshots.id });
    const existingSnapId = existingSnap?.id ?? "";
    expect(existingSnapId.length).toBeGreaterThan(0);

    let readyFetchCalls = 0;
    const failingLayer = Layer.succeed(WebFetchService, {
      fetchHtml: async () => {
        readyFetchCalls += 1;
        throw new Error("stale upstream failure");
      },
    });

    const staleReadyRun = await executeCacheDocumentUrl(
      { spaceId, documentId: readyDocId },
      { spaceDb, webFetchLayer: failingLayer },
    );
    expect(staleReadyRun).toEqual({
      status: "ready",
      documentId: readyDocId,
      snapshotId: existingSnapId,
    });
    expect(readyFetchCalls).toBe(0);

    const [readyDocAfter] = await spaceDb.db
      .select({
        fetchStatus: documents.fetchStatus,
        fetchError: documents.fetchError,
        fetchAttempts: documents.fetchAttempts,
      })
      .from(documents)
      .where(eq(documents.id, readyDocId));
    expect(readyDocAfter).toEqual({
      fetchStatus: "ready",
      fetchError: null,
      fetchAttempts: 1,
    });

    const [concurrentDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Concurrent Claim Target",
        canonicalUrl: `http://fixtures.almetia.test:${port}/race-concurrent`,
        fetchStatus: "pending",
      })
      .returning({ id: documents.id });
    const concurrentDocId = concurrentDoc?.id ?? "";
    expect(concurrentDocId.length).toBeGreaterThan(0);

    let concurrentFetchCalls = 0;
    let notifyFirstFetchStarted: (() => void) | undefined;
    const firstFetchStarted = new Promise<void>((resolve) => {
      notifyFirstFetchStarted = resolve;
    });
    let releaseFirstFetch: (() => void) | undefined;
    const firstFetchGate = new Promise<void>((resolve) => {
      releaseFirstFetch = resolve;
    });
    const concurrentLayer = Layer.succeed(WebFetchService, {
      fetchHtml: async () => {
        concurrentFetchCalls += 1;
        notifyFirstFetchStarted?.();
        await firstFetchGate;
        return `<!doctype html><html><head><title>Concurrent Winner</title></head><body><article><h1>Concurrent Winner</h1><p>${FIXTURE_PAGES[1]?.body ?? ""}</p></article></body></html>`;
      },
    });

    const firstRunPromise = executeCacheDocumentUrl(
      { spaceId, documentId: concurrentDocId },
      { spaceDb, webFetchLayer: concurrentLayer },
    );
    await firstFetchStarted;

    const secondRunResult = await executeCacheDocumentUrl(
      { spaceId, documentId: concurrentDocId },
      { spaceDb, webFetchLayer: concurrentLayer },
    );
    expect(secondRunResult).toEqual({
      status: "failed",
      documentId: concurrentDocId,
      error: "already_fetching",
      attempts: 1,
    });

    releaseFirstFetch?.();
    const firstRunResult = await firstRunPromise;

    expect(concurrentFetchCalls).toBe(1);
    expect(firstRunResult.status).toBe("ready");
    const [concurrentDocAfter] = await spaceDb.db
      .select({
        fetchStatus: documents.fetchStatus,
        fetchError: documents.fetchError,
        fetchAttempts: documents.fetchAttempts,
      })
      .from(documents)
      .where(eq(documents.id, concurrentDocId));
    expect(concurrentDocAfter).toEqual({
      fetchStatus: "ready",
      fetchError: null,
      fetchAttempts: 1,
    });

    const [staleRaceDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Stale Worker Race Target",
        canonicalUrl: `http://fixtures.almetia.test:${port}/race-stale`,
        fetchStatus: "pending",
      })
      .returning({ id: documents.id });
    const staleRaceDocId = staleRaceDoc?.id ?? "";
    expect(staleRaceDocId.length).toBeGreaterThan(0);

    let notifyWorkerAClaimed: (() => void) | undefined;
    const workerAClaimed = new Promise<void>((resolve) => {
      notifyWorkerAClaimed = resolve;
    });
    let releaseWorkerA: (() => void) | undefined;
    const workerAGate = new Promise<void>((resolve) => {
      releaseWorkerA = resolve;
    });

    const staleWorkerALayer = Layer.succeed(WebFetchService, {
      fetchHtml: async () => {
        notifyWorkerAClaimed?.();
        await workerAGate;
        throw new Error("worker A timed out after retry succeeded");
      },
    });
    const freshWorkerBLayer = Layer.succeed(WebFetchService, {
      fetchHtml: async () =>
        `<!doctype html><html><head><title>Fresh Retry Winner</title></head><body><article><h1>Fresh Retry Winner</h1><p>${FIXTURE_PAGES[2]?.body ?? ""}</p></article></body></html>`,
    });

    const workerAPromise = executeCacheDocumentUrl(
      { spaceId, documentId: staleRaceDocId },
      { spaceDb, webFetchLayer: staleWorkerALayer },
    );
    await workerAClaimed;

    await spaceDb.db
      .update(documents)
      .set({ fetchStatus: "pending", fetchError: null })
      .where(eq(documents.id, staleRaceDocId));

    const workerBResult = await executeCacheDocumentUrl(
      { spaceId, documentId: staleRaceDocId },
      { spaceDb, webFetchLayer: freshWorkerBLayer },
    );
    expect(workerBResult.status).toBe("ready");

    releaseWorkerA?.();
    await workerAPromise;

    const [staleRaceAfter] = await spaceDb.db
      .select({
        fetchStatus: documents.fetchStatus,
        fetchError: documents.fetchError,
        fetchAttempts: documents.fetchAttempts,
      })
      .from(documents)
      .where(eq(documents.id, staleRaceDocId));
    expect(staleRaceAfter).toEqual({
      fetchStatus: "ready",
      fetchError: null,
      fetchAttempts: 2,
    });
  });

  test("batches Document chunk inserts below PostgreSQL parameter limits on heading-dense sources", async () => {
    const sections = Array.from(
      { length: 11_500 },
      (_, i) => `<h2>Section ${String(i)}</h2><p>Note ${String(i)}</p>`,
    ).join("");
    const largeHtml = `<!doctype html><html><head><title>Large Heading Dense Essay</title></head><body><article>${sections}</article></body></html>`;

    const [createdDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Large Heading Dense Essay",
        canonicalUrl: `https://almetia.test/large-chunks-${String(Date.now())}`,
        fetchStatus: "pending",
      })
      .returning({ id: documents.id });
    if (createdDoc === undefined) {
      throw new Error("Expected created Document for large chunk test");
    }

    const emptyEmbedAiLayer = Layer.effect(
      AiService,
      Effect.map(AiService, (base) => ({
        ...base,
        embedTexts: (texts) => Effect.succeed(texts.map(() => [])),
      })),
    ).pipe(Layer.provide(FakeAiLayer));

    const settled = await executeCacheDocumentUrl(
      { spaceId, documentId: createdDoc.id },
      {
        spaceDb,
        webFetchLayer: Layer.succeed(WebFetchService, {
          fetchHtml: async () => largeHtml,
        }),
        aiLayer: emptyEmbedAiLayer,
      },
    );
    expect(settled.status).toBe("ready");

    const insertedChunks = await spaceDb.db
      .select({ id: chunks.id })
      .from(chunks)
      .where(
        and(
          eq(chunks.spaceId, spaceId),
          eq(chunks.documentId, createdDoc.id),
          isNull(chunks.deletedAt),
        ),
      );
    expect(insertedChunks.length).toBeGreaterThan(11_000);
  });

  test("caches YouTube URL via pinned oEmbed to kind=video ready with 0 timedtext calls and preserves pre-attached transcripts [criterion:B26-OEMBED-1]", async () => {
    const requestedUrls: string[] = [];
    const ytLayer = Layer.succeed(WebFetchService, {
      fetchHtml: async (url: string) => {
        requestedUrls.push(url);
        return JSON.stringify({
          title: "Designing Spaced Repetition Systems",
          author_name: "Almetia Lectures",
          author_url: "https://www.youtube.com/@almetia",
          thumbnail_url: "https://i.ytimg.com/vi/ytB26Task01/hqdefault.jpg",
          thumbnail_width: 480,
          thumbnail_height: 360,
        });
      },
    });

    const [ytDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "https://www.youtube.com/watch?v=ytB26Task01",
        canonicalUrl: "https://www.youtube.com/watch?v=ytB26Task01",
        fetchStatus: "pending",
        metadata: { telegramUpdateId: 42 },
      })
      .returning({ id: documents.id });
    if (ytDoc === undefined) {
      throw new Error("Expected seeded YouTube Document");
    }

    const settled = await executeCacheDocumentUrl(
      { spaceId, documentId: ytDoc.id },
      { spaceDb, webFetchLayer: ytLayer, aiLayer: FakeAiLayer },
    );
    expect(settled.status).toBe("ready");
    expect(requestedUrls).toEqual([
      "https://www.youtube.com/oembed?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3DytB26Task01&format=json",
    ]);
    expect(requestedUrls.some((url) => url.includes("timedtext"))).toBe(false);

    const [updatedDoc] = await spaceDb.db
      .select({
        kind: documents.kind,
        title: documents.title,
        author: documents.author,
        fetchStatus: documents.fetchStatus,
        metadata: documents.metadata,
      })
      .from(documents)
      .where(eq(documents.id, ytDoc.id));
    expect(updatedDoc?.kind).toBe("video");
    expect(updatedDoc?.title).toBe("Designing Spaced Repetition Systems");
    expect(updatedDoc?.author).toBe("Almetia Lectures");
    expect(updatedDoc?.fetchStatus).toBe("ready");
    expect(updatedDoc?.metadata).toMatchObject({
      telegramUpdateId: 42,
      provider: "youtube",
      videoId: "ytB26Task01",
      channelName: "Almetia Lectures",
      thumbnailUrl: "https://i.ytimg.com/vi/ytB26Task01/hqdefault.jpg",
      hasTranscript: false,
    });

    const [preClipDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "video",
        title: "https://www.youtube.com/watch?v=ytB26Task02",
        canonicalUrl: "https://www.youtube.com/watch?v=ytB26Task02",
        fetchStatus: "pending",
        wordCount: 5,
        metadata: {
          provider: "youtube",
          videoId: "ytB26Task02",
          hasTranscript: true,
          transcriptSource: "clipper",
          transcriptFormat: "txt",
        },
      })
      .returning({ id: documents.id });
    if (preClipDoc === undefined) {
      throw new Error("Expected pre-clipped YouTube Document");
    }
    const [preSnap] = await spaceDb.db
      .insert(documentSnapshots)
      .values({
        spaceId,
        documentId: preClipDoc.id,
        markdownContent: "[00:01] Pre-attached clipper transcript line.",
        sanitizedHtml:
          '<p><span data-timestamp="1">[00:01]</span> Pre-attached clipper transcript line.</p>',
        extractedWith: "youtube_transcript_txt",
        contentHash: "pre-clip-hash-001",
      })
      .returning({ id: documentSnapshots.id });

    const settledPre = await executeCacheDocumentUrl(
      { spaceId, documentId: preClipDoc.id },
      { spaceDb, webFetchLayer: ytLayer, aiLayer: FakeAiLayer },
    );
    expect(settledPre.status).toBe("ready");
    if (settledPre.status === "ready") {
      expect(settledPre.snapshotId).toBe(preSnap?.id ?? "");
    }
    const [preAfter] = await spaceDb.db
      .select({
        title: documents.title,
        wordCount: documents.wordCount,
        metadata: documents.metadata,
      })
      .from(documents)
      .where(eq(documents.id, preClipDoc.id));
    expect(preAfter?.title).toBe("Designing Spaced Repetition Systems");
    expect(preAfter?.wordCount).toBe(5);
    expect(preAfter?.metadata).toMatchObject({
      hasTranscript: true,
      transcriptSource: "clipper",
      channelName: "Almetia Lectures",
    });
  });

  test("preserves ready status and completes linked capture when transcript attaches during failing or stalled oEmbed fetch", async () => {
    const [raceDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "video",
        title: "https://www.youtube.com/watch?v=ytB26Race01",
        canonicalUrl: "https://www.youtube.com/watch?v=ytB26Race01",
        fetchStatus: "pending",
        metadata: {
          provider: "youtube",
          videoId: "ytB26Race01",
          hasTranscript: false,
        },
      })
      .returning({ id: documents.id });
    if (raceDoc === undefined) {
      throw new Error("Expected race YouTube Document");
    }

    const claimToken = crypto.randomUUID();
    const [captureRow] = await spaceDb.db
      .insert(captureEvents)
      .values({
        spaceId,
        provider: "telegram",
        idempotencyKey: `yt-race-${crypto.randomUUID()}`,
        payloadDigest: "sha256:yt-race-test",
        state: "processing",
        payload: { url: "https://www.youtube.com/watch?v=ytB26Race01" },
        claimToken,
        leaseExpiresAt: new Date(Date.now() + 60_000),
        resultDocumentId: raceDoc.id,
        resolvedToInbox: true,
      })
      .returning({ id: captureEvents.id });
    if (captureRow === undefined) {
      throw new Error("Expected linked processing capture event");
    }

    let notifyFetchStarted: (() => void) | undefined;
    const fetchStarted = new Promise<void>((resolve) => {
      notifyFetchStarted = resolve;
    });
    let releaseFetch: (() => void) | undefined;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    const failingOEmbedLayer = Layer.succeed(WebFetchService, {
      fetchHtml: async () => {
        notifyFetchStarted?.();
        await fetchGate;
        throw new Error("HTTP 500 oEmbed unavailable");
      },
    });

    const fetchPromise = executeCacheDocumentUrl(
      { spaceId, documentId: raceDoc.id },
      { spaceDb, webFetchLayer: failingOEmbedLayer, aiLayer: FakeAiLayer },
    );
    await fetchStarted;

    const [attachedSnap] = await spaceDb.db
      .insert(documentSnapshots)
      .values({
        spaceId,
        documentId: raceDoc.id,
        markdownContent:
          "[00:05] Transcript attached while oEmbed is fetching.",
        sanitizedHtml:
          '<p><span data-timestamp="5">[00:05]</span> Transcript attached while oEmbed is fetching.</p>',
        extractedWith: "youtube_transcript_txt",
        contentHash: "yt-race-transcript-hash",
      })
      .returning({ id: documentSnapshots.id });
    if (attachedSnap === undefined) {
      throw new Error("Expected attached transcript Snapshot");
    }

    await spaceDb.db
      .update(documents)
      .set({
        wordCount: 7,
        metadata: {
          provider: "youtube",
          videoId: "ytB26Race01",
          hasTranscript: true,
          transcriptSource: "clipper",
          transcriptFormat: "txt",
        },
      })
      .where(eq(documents.id, raceDoc.id));

    releaseFetch?.();
    const settled = await fetchPromise;

    expect(settled).toEqual({
      status: "ready",
      documentId: raceDoc.id,
      snapshotId: attachedSnap.id,
    });

    const [raceDocAfter] = await spaceDb.db
      .select({
        fetchStatus: documents.fetchStatus,
        fetchError: documents.fetchError,
        wordCount: documents.wordCount,
      })
      .from(documents)
      .where(eq(documents.id, raceDoc.id));
    expect(raceDocAfter).toEqual({
      fetchStatus: "ready",
      fetchError: null,
      wordCount: 7,
    });

    const [captureAfter] = await spaceDb.db
      .select({
        state: captureEvents.state,
        errorCode: captureEvents.errorCode,
      })
      .from(captureEvents)
      .where(eq(captureEvents.id, captureRow.id));
    expect(captureAfter).toEqual({
      state: "completed",
      errorCode: null,
    });

    const stalledAt = new Date(Date.now() - STALL_TIMEOUT_MS - 60_000);
    const [stalledTranscriptDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "video",
        title: "Stalled Video With Transcript",
        canonicalUrl: "https://www.youtube.com/watch?v=ytB26Race02",
        fetchStatus: "pending",
        wordCount: 4,
        updatedAt: stalledAt,
        metadata: {
          provider: "youtube",
          videoId: "ytB26Race02",
          hasTranscript: true,
          transcriptSource: "clipper",
        },
      })
      .returning({ id: documents.id });
    if (stalledTranscriptDoc === undefined) {
      throw new Error("Expected stalled transcript Document");
    }
    await spaceDb.db.insert(documentSnapshots).values({
      spaceId,
      documentId: stalledTranscriptDoc.id,
      markdownContent: "[00:01] Attached before stall.",
      sanitizedHtml:
        '<p><span data-timestamp="1">[00:01]</span> Attached before stall.</p>',
      extractedWith: "youtube_transcript_txt",
      contentHash: "yt-stalled-transcript-hash",
    });

    const sweepResult = await sweepStalled(spaceDb, { spaceId });
    expect(sweepResult.stalledDocumentIds).not.toContain(
      stalledTranscriptDoc.id,
    );

    const [stalledDocAfter] = await spaceDb.db
      .select({
        fetchStatus: documents.fetchStatus,
        fetchError: documents.fetchError,
      })
      .from(documents)
      .where(eq(documents.id, stalledTranscriptDoc.id));
    expect(stalledDocAfter).toEqual({
      fetchStatus: "ready",
      fetchError: null,
    });
  });

  describe("locked-row placeholder titles [control:b02-slug-title-replace]", () => {
    const EXTRACTED_TITLE = "Extracted B02 Title";
    const pageHtml = (title: string | null) =>
      `<!doctype html><html><head>${title === null ? "" : `<title>${title}</title>`}</head><body><article>${title === null ? "" : `<h1>${title}</h1>`}<p>${FIXTURE_PAGES[0]?.body ?? ""}</p></article></body></html>`;
    const staticLayer = (html: string) =>
      Layer.succeed(WebFetchService, { fetchHtml: async () => html });

    async function seedPending(
      title: string,
      canonicalUrl: string,
      metadata: Record<string, unknown> = { titleSource: "url_fallback" },
    ): Promise<string> {
      const [row] = await spaceDb.db
        .insert(documents)
        .values({
          spaceId,
          kind: "web",
          title,
          canonicalUrl,
          fetchStatus: "pending",
          metadata,
        })
        .returning({ id: documents.id });
      if (row === undefined) throw new Error("Expected seeded Document");
      return row.id;
    }

    async function readTitleAndMetadata(documentId: string) {
      const [row] = await spaceDb.db
        .select({
          title: documents.title,
          author: documents.author,
          metadata: documents.metadata,
        })
        .from(documents)
        .where(eq(documents.id, documentId));
      return row;
    }

    const slugUrl = "https://fixtures.almetia.test/b02-slug/some-article";
    const hostUrl = "https://fixtures.almetia.test/b02-host/some-article";
    const longUrl = `https://fixtures.almetia.test/b02-long/${"a".repeat(290)}`;

    test.each([
      [
        "derived slug fallback",
        derivePlaceholderTitleFromUrl(slugUrl),
        slugUrl,
      ],
      ["bare hostname fallback", "fixtures.almetia.test", hostUrl],
      [
        "300-character slice of an over-300-character URL",
        longUrl.slice(0, 300),
        longUrl,
      ],
    ])(
      "replaces the %s with the extracted title and records titleSource extracted",
      async (_name, title, canonicalUrl) => {
        const documentId = await seedPending(title, canonicalUrl);

        const settled = await executeCacheDocumentUrl(
          { spaceId, documentId },
          { spaceDb, webFetchLayer: staticLayer(pageHtml(EXTRACTED_TITLE)) },
        );

        expect(settled.status).toBe("ready");
        const after = await readTitleAndMetadata(documentId);
        expect(after?.title).toBe(EXTRACTED_TITLE);
        expect(after?.metadata).toMatchObject({ titleSource: "extracted" });
      },
    );

    test("keeps the fallback title when the page has no title and the extractor falls back to the URL", async () => {
      const url = "https://fixtures.almetia.test/b02-untitled/some-article";
      const title = derivePlaceholderTitleFromUrl(url);
      const documentId = await seedPending(title, url);

      const settled = await executeCacheDocumentUrl(
        { spaceId, documentId },
        { spaceDb, webFetchLayer: staticLayer(pageHtml(null)) },
      );

      expect(settled.status).toBe("ready");
      const after = await readTitleAndMetadata(documentId);
      expect(after?.title).toBe(title);
      expect(after?.metadata).toMatchObject({ titleSource: "url_fallback" });
    });

    test("preserves a title the user renames while the fetch is in flight", async () => {
      const url = "https://fixtures.almetia.test/b02-rename/some-article";
      const documentId = await seedPending(
        derivePlaceholderTitleFromUrl(url),
        url,
      );

      let notifyFetchStarted: (() => void) | undefined;
      const fetchStarted = new Promise<void>((resolve) => {
        notifyFetchStarted = resolve;
      });
      let releaseFetch: (() => void) | undefined;
      const fetchGate = new Promise<void>((resolve) => {
        releaseFetch = resolve;
      });
      const gatedLayer = Layer.succeed(WebFetchService, {
        fetchHtml: async () => {
          notifyFetchStarted?.();
          await fetchGate;
          return pageHtml(EXTRACTED_TITLE);
        },
      });

      const runPromise = executeCacheDocumentUrl(
        { spaceId, documentId },
        { spaceDb, webFetchLayer: gatedLayer },
      );
      await fetchStarted;
      await spaceDb.db
        .update(documents)
        .set({ title: "My Custom Reading Title" })
        .where(eq(documents.id, documentId));
      releaseFetch?.();
      const settled = await runPromise;

      expect(settled.status).toBe("ready");
      const after = await readTitleAndMetadata(documentId);
      expect(after?.title).toBe("My Custom Reading Title");
      expect(after?.metadata).not.toMatchObject({ titleSource: "extracted" });
    });

    test("preserves an explicit user title even when it equals the bare hostname", async () => {
      const url = "https://fixtures.almetia.test/b02-explicit-host/article";
      const documentId = await seedPending("fixtures.almetia.test", url, {
        titleSource: "user",
      });

      const settled = await executeCacheDocumentUrl(
        { spaceId, documentId },
        { spaceDb, webFetchLayer: staticLayer(pageHtml(EXTRACTED_TITLE)) },
      );

      expect(settled.status).toBe("ready");
      const after = await readTitleAndMetadata(documentId);
      expect(after?.title).toBe("fixtures.almetia.test");
      expect(after?.metadata).toMatchObject({ titleSource: "user" });
    });

    test("preserves an author edited while the fetch is in flight", async () => {
      const url = "https://fixtures.almetia.test/b02-author-rename/article";
      const documentId = await seedPending(
        derivePlaceholderTitleFromUrl(url),
        url,
      );

      let notifyFetchStarted: (() => void) | undefined;
      const fetchStarted = new Promise<void>((resolve) => {
        notifyFetchStarted = resolve;
      });
      let releaseFetch: (() => void) | undefined;
      const fetchGate = new Promise<void>((resolve) => {
        releaseFetch = resolve;
      });
      const authoredHtml = `<!doctype html><html><head><title>${EXTRACTED_TITLE}</title><meta name="author" content="Extracted Author"></head><body><article><h1>${EXTRACTED_TITLE}</h1><p>${FIXTURE_PAGES[0]?.body ?? ""}</p></article></body></html>`;
      const gatedLayer = Layer.succeed(WebFetchService, {
        fetchHtml: async () => {
          notifyFetchStarted?.();
          await fetchGate;
          return authoredHtml;
        },
      });

      const runPromise = executeCacheDocumentUrl(
        { spaceId, documentId },
        { spaceDb, webFetchLayer: gatedLayer },
      );
      await fetchStarted;
      await spaceDb.db
        .update(documents)
        .set({ author: "User Mid-Fetch Author" })
        .where(eq(documents.id, documentId));
      releaseFetch?.();
      const settled = await runPromise;

      expect(settled.status).toBe("ready");
      const after = await readTitleAndMetadata(documentId);
      expect(after?.author).toBe("User Mid-Fetch Author");
    });

    test("dispatches IDs-only document.rehost_media with fenced claimToken when cached web article contains images [criterion:B07-REHOST-1]", async () => {
      const url = "https://fixtures.almetia.test/b07-rehost-dispatch/article";
      const documentId = await seedPending(
        derivePlaceholderTitleFromUrl(url),
        url,
      );
      const transport = createInMemoryJobTransport();
      const htmlWithImg = `<!doctype html><html><head><title>Illustrated Essay</title></head><body><article><h1>Illustrated Essay</h1><p>${FIXTURE_PAGES[0]?.body ?? ""}</p><figure><img src="https://cdn.example/illustrated.png" alt="Figure 1"></figure></article></body></html>`;

      const settled = await executeCacheDocumentUrl(
        { spaceId, documentId },
        {
          spaceDb,
          webFetchLayer: staticLayer(htmlWithImg),
          jobTransport: transport,
        },
      );

      expect(settled.status).toBe("ready");
      if (settled.status !== "ready") return;
      expect(transport.runs).toHaveLength(1);
      expect(transport.runs[0]?.taskId).toBe("document.rehost_media");
      expect(transport.runs[0]?.payload).toMatchObject({
        spaceId,
        documentId,
        snapshotId: settled.snapshotId,
      });
      expect(transport.runs[0]?.payload.claimToken).toBeDefined();
    });

    test("preserves feed-only cover images through cache_url when extracted web HTML has no images and dispatches rehost", async () => {
      const url = "https://fixtures.almetia.test/b07-feed-cover/article";
      const documentId = await seedPending("Feed Cover Story", url, {
        feedEntryKey: "guid-feed-cover-1",
        feedUrl: "https://fixtures.almetia.test/rss.xml",
        feedMediaUrls: ["https://cdn.example/feed-cover.png"],
      });
      const transport = createInMemoryJobTransport();
      const textOnlyHtml = `<!doctype html><html><head><title>Feed Cover Story</title></head><body><article><h1>Feed Cover Story</h1><p>${FIXTURE_PAGES[0]?.body ?? ""}</p></article></body></html>`;

      const settled = await executeCacheDocumentUrl(
        { spaceId, documentId },
        {
          spaceDb,
          webFetchLayer: staticLayer(textOnlyHtml),
          jobTransport: transport,
        },
      );

      expect(settled.status).toBe("ready");
      if (settled.status !== "ready") return;
      const [snap] = await spaceDb.db
        .select({ markdownContent: documentSnapshots.markdownContent })
        .from(documentSnapshots)
        .where(eq(documentSnapshots.id, settled.snapshotId ?? ""));
      expect(snap?.markdownContent).toContain(
        "![](https://cdn.example/feed-cover.png)",
      );
      expect(transport.runs).toHaveLength(1);
      expect(transport.runs[0]?.taskId).toBe("document.rehost_media");
    });

    test("merges distinct feed cover images even when extracted page already contains other images without duplicating shared URLs", async () => {
      const url = "https://fixtures.almetia.test/b07-feed-merge/article";
      const documentId = await seedPending("Feed Merge Story", url, {
        feedEntryKey: "guid-feed-merge-1",
        feedUrl: "https://fixtures.almetia.test/rss.xml",
        feedMediaUrls: [
          "https://cdn.example/distinct-cover.png",
          "https://cdn.example/shared-inline.png",
        ],
      });
      const transport = createInMemoryJobTransport();
      const htmlWithInline = `<!doctype html><html><head><title>Feed Merge Story</title></head><body><article><h1>Feed Merge Story</h1><p>${FIXTURE_PAGES[0]?.body ?? ""}</p><p><img src="https://cdn.example/shared-inline.png" alt="Shared Inline" /></p></article></body></html>`;

      const settled = await executeCacheDocumentUrl(
        { spaceId, documentId },
        {
          spaceDb,
          webFetchLayer: staticLayer(htmlWithInline),
          jobTransport: transport,
        },
      );

      expect(settled.status).toBe("ready");
      if (settled.status !== "ready") return;
      const [snap] = await spaceDb.db
        .select({ markdownContent: documentSnapshots.markdownContent })
        .from(documentSnapshots)
        .where(eq(documentSnapshots.id, settled.snapshotId ?? ""));
      expect(snap?.markdownContent).toContain(
        "![](https://cdn.example/distinct-cover.png)",
      );
      const sharedMatches = snap?.markdownContent.match(
        /https:\/\/cdn\.example\/shared-inline\.png/g,
      );
      expect(sharedMatches).toHaveLength(1);
    });

    test("stamps rehostDispatchPending on cached Snapshots and recovers dispatch on cache replay when first claim never ran", async () => {
      const url = "https://fixtures.almetia.test/b07-cache-replay/article";
      const documentId = await seedPending("Cache Replay Recovery", url);
      const htmlWithImg = `<!doctype html><html><head><title>Cache Replay Recovery</title></head><body><article><h1>Cache Replay Recovery</h1><p>${FIXTURE_PAGES[0]?.body ?? ""}</p><p><img src="https://cdn.example/cache-replay.png" alt="Replay" /></p></article></body></html>`;

      const committedWithoutClaim = await executeCacheDocumentUrl(
        { spaceId, documentId },
        {
          spaceDb,
          webFetchLayer: staticLayer(htmlWithImg),
        },
      );
      expect(committedWithoutClaim.status).toBe("ready");

      const [docBeforeReplay] = await spaceDb.db
        .select({ metadata: documents.metadata })
        .from(documents)
        .where(eq(documents.id, documentId));
      const metaBefore = docBeforeReplay?.metadata;
      expect(
        typeof metaBefore === "object" &&
          metaBefore !== null &&
          "rehostDispatchPending" in metaBefore &&
          metaBefore.rehostDispatchPending === true,
      ).toBe(true);

      const transport = createInMemoryJobTransport();
      const replayed = await executeCacheDocumentUrl(
        { spaceId, documentId },
        {
          spaceDb,
          webFetchLayer: staticLayer(htmlWithImg),
          jobTransport: transport,
        },
      );
      expect(replayed.status).toBe("ready");
      expect(transport.runs).toHaveLength(1);
      expect(transport.runs[0]?.taskId).toBe("document.rehost_media");

      const [docAfterReplay] = await spaceDb.db
        .select({ metadata: documents.metadata })
        .from(documents)
        .where(eq(documents.id, documentId));
      const metaAfter = docAfterReplay?.metadata;
      expect(
        typeof metaAfter === "object" &&
          metaAfter !== null &&
          "rehostDispatchPending" in metaAfter,
      ).toBe(false);

      const secondReplay = await executeCacheDocumentUrl(
        { spaceId, documentId },
        {
          spaceDb,
          webFetchLayer: staticLayer(htmlWithImg),
          jobTransport: transport,
        },
      );
      expect(secondReplay.status).toBe("ready");
      expect(transport.runs).toHaveLength(1);
    });

    test("recovers unconfirmed YouTube thumbnail rehost on cache replay after a transcript creates a newer Snapshot", async () => {
      const ytUrl = "https://www.youtube.com/watch?v=ytB07Repl01";
      const documentId = await seedPending(ytUrl, ytUrl);
      const ytLayer = Layer.succeed(WebFetchService, {
        fetchHtml: async () =>
          JSON.stringify({
            title: "Transcript Replay Lecture",
            author_name: "Almetia Lectures",
            thumbnail_url: "https://i.ytimg.com/vi/ytB07Repl01/hqdefault.jpg",
            thumbnail_width: 480,
            thumbnail_height: 360,
          }),
      });

      const failingTransport = {
        async trigger() {
          throw new Error("HTTP 503 queue outage");
        },
      };
      const firstRun = await executeCacheDocumentUrl(
        { spaceId, documentId },
        {
          spaceDb,
          webFetchLayer: ytLayer,
          jobTransport: failingTransport,
        },
      );
      expect(firstRun.status).toBe("ready");

      const [transcriptSnap] = await spaceDb.db
        .insert(documentSnapshots)
        .values({
          spaceId,
          documentId,
          markdownContent: "Attached YouTube transcript text.",
          sanitizedHtml: "<p>Attached YouTube transcript text.</p>",
          extractedWith: "youtube_transcript_txt",
          contentHash: "a".repeat(64),
          capturedAt: new Date(Date.now() + 60_000),
        })
        .returning({ id: documentSnapshots.id });
      if (transcriptSnap === undefined) {
        throw new Error("Expected transcript Snapshot");
      }

      const healthyTransport = createInMemoryJobTransport();
      const replayRun = await executeCacheDocumentUrl(
        { spaceId, documentId },
        {
          spaceDb,
          webFetchLayer: ytLayer,
          jobTransport: healthyTransport,
        },
      );
      expect(replayRun.status).toBe("ready");
      expect(healthyTransport.runs).toHaveLength(1);
      expect(healthyTransport.runs[0]?.taskId).toBe("document.rehost_media");
      expect(healthyTransport.runs[0]?.payload).toMatchObject({
        documentId,
        snapshotId: transcriptSnap.id,
      });
    });

    test("preserves unencoded parentheses when prepending signed feedMediaUrls onto cached Snapshots", async () => {
      const signedMediaUrl =
        "https://cdn.example/figure(2026).png?signature=exact-request-target";
      const pageUrl = "https://fixtures.almetia.test/b07/signed-feed-media";
      const documentId = await seedPending("Signed Feed Page", pageUrl, {
        feedMediaUrls: [signedMediaUrl],
      });

      const settled = await executeCacheDocumentUrl(
        { spaceId, documentId },
        { spaceDb, webFetchLayer: staticLayer(pageHtml("Signed Feed Page")) },
      );
      expect(settled.status).toBe("ready");

      const [snap] = await spaceDb.db
        .select({ markdownContent: documentSnapshots.markdownContent })
        .from(documentSnapshots)
        .where(eq(documentSnapshots.documentId, documentId));
      expect(snap?.markdownContent).not.toContain("%28");
      expect(snap?.markdownContent).not.toContain("%29");
      expect(extractMarkdownImageUrls(snap?.markdownContent ?? "")).toEqual([
        signedMediaUrl,
      ]);
    });

    test("dispatches media rehosting when a cached Web article has an image only inside sanitizedHtml code tags", async () => {
      const pageUrl = "https://fixtures.almetia.test/b07/code-only-html-img";
      const documentId = await seedPending("Code HTML Image Page", pageUrl);
      const htmlWithCodeImg = `<!doctype html><html><head><title>Code HTML Image Page</title></head><body><article><h1>Code HTML Image Page</h1><p>${FIXTURE_PAGES[0]?.body ?? ""}</p><p><code><img src="https://example.com/a.png" alt="caption"></code></p></article></body></html>`;
      const transport = createInMemoryJobTransport();

      const settled = await executeCacheDocumentUrl(
        { spaceId, documentId },
        {
          spaceDb,
          webFetchLayer: staticLayer(htmlWithCodeImg),
          jobTransport: transport,
        },
      );
      expect(settled.status).toBe("ready");
      expect(transport.runs).toHaveLength(1);
      expect(transport.runs[0]?.taskId).toBe("document.rehost_media");
    });

    test("stages inline SVG diagrams into private Storage as almetia-media links during cacheDocument and strips placeholders when storage is absent [criterion:B08-MEDIA-1]", async () => {
      const pageUrl = "https://fixtures.almetia.test/b08/inline-svg-diagram";
      const htmlWithSvg = `<!doctype html><html><head><title>SVG Diagram Article</title></head><body><article><h1>SVG Diagram Article</h1><p>${FIXTURE_PAGES[0]?.body ?? ""}</p><p><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 180" width="360" height="180"><title>FFT Architecture</title><rect width="360" height="180" fill="#ffffff" stroke="#111827"/><text x="180" y="96" text-anchor="middle">O(n log n)</text></svg></p></article></body></html>`;

      const uploadedKeys: string[] = [];
      const docWithStorage = await seedPending("SVG Diagram Article", pageUrl);
      const settledWithStorage = await executeCacheDocumentUrl(
        { spaceId, documentId: docWithStorage },
        {
          spaceDb,
          webFetchLayer: staticLayer(htmlWithSvg),
          mediaStorage: {
            uploadObject: async (key, bytes) => {
              uploadedKeys.push(key);
              expect(bytes.byteLength).toBeGreaterThan(100);
              return { ok: true };
            },
            deleteObject: async () => ({ ok: true, alreadyAbsent: false }),
          },
        },
      );
      expect(settledWithStorage.status).toBe("ready");
      expect(uploadedKeys).toHaveLength(1);

      const [snapWithStorage] = await spaceDb.db
        .select({
          id: documentSnapshots.id,
          markdownContent: documentSnapshots.markdownContent,
        })
        .from(documentSnapshots)
        .where(eq(documentSnapshots.documentId, docWithStorage));
      expect(snapWithStorage?.markdownContent).toMatch(
        /!\[FFT Architecture\]\(almetia-media:[0-9a-f-]+\)/,
      );
      expect(snapWithStorage?.markdownContent).not.toContain(
        "almetia-inline-media:",
      );
      const linkedRows = await spaceDb.db
        .select({
          mediaId: documentMediaLinks.mediaId,
          expiresAt: documentMedia.expiresAt,
        })
        .from(documentMediaLinks)
        .innerJoin(
          documentMedia,
          eq(documentMedia.id, documentMediaLinks.mediaId),
        )
        .where(
          and(
            eq(documentMediaLinks.documentId, docWithStorage),
            eq(documentMediaLinks.snapshotId, snapWithStorage?.id ?? ""),
          ),
        );
      expect(linkedRows).toHaveLength(1);
      expect(linkedRows[0]?.expiresAt).toBeNull();

      const docNoStorage = await seedPending(
        "SVG No Storage",
        "https://fixtures.almetia.test/b08/inline-svg-no-storage",
      );
      const settledNoStorage = await executeCacheDocumentUrl(
        { spaceId, documentId: docNoStorage },
        {
          spaceDb,
          webFetchLayer: staticLayer(htmlWithSvg),
          mediaStorage: null,
        },
      );
      expect(settledNoStorage.status).toBe("ready");
      const [snapNoStorage] = await spaceDb.db
        .select({ markdownContent: documentSnapshots.markdownContent })
        .from(documentSnapshots)
        .where(eq(documentSnapshots.documentId, docNoStorage));
      expect(snapNoStorage?.markdownContent).not.toContain(
        "almetia-inline-media:",
      );
      expect(snapNoStorage?.markdownContent).toContain("FFT Architecture");

      const docRefreshRehost = await seedPending(
        "Refreshed Article",
        "https://fixtures.almetia.test/b08/refresh-rehost-clear",
        {
          mediaRehost: {
            snapshotId: "00000000-0000-4000-8000-000000000001",
            claimToken: "00000000-0000-4000-8000-000000000002",
            status: "done",
            retryCount: 0,
            dispatchConfirmed: true,
          },
        },
      );
      const htmlWithImgAndLiteralPlaceholder = `<!doctype html><html><head><title>Refreshed Article</title></head><body><article><h1>Refreshed Article</h1><p>${FIXTURE_PAGES[0]?.body ?? ""}</p><p><img src="https://example.com/fresh.png" alt="Fresh"></p><p><img src="almetia-inline-media:deadbeef" alt="Stale"></p></article></body></html>`;
      const refreshTransport = createInMemoryJobTransport();
      const settledRefresh = await executeCacheDocumentUrl(
        { spaceId, documentId: docRefreshRehost },
        {
          spaceDb,
          webFetchLayer: staticLayer(htmlWithImgAndLiteralPlaceholder),
          jobTransport: refreshTransport,
        },
      );
      expect(settledRefresh.status).toBe("ready");
      const [refreshedSnap] = await spaceDb.db
        .select({ markdownContent: documentSnapshots.markdownContent })
        .from(documentSnapshots)
        .where(eq(documentSnapshots.documentId, docRefreshRehost));
      expect(refreshedSnap?.markdownContent).not.toContain(
        "almetia-inline-media:",
      );
      expect(refreshTransport.runs).toHaveLength(1);
      expect(refreshTransport.runs[0]?.taskId).toBe("document.rehost_media");
    });

    test("respects MAX_MEDIA_PER_DOCUMENT during refresh by reusing linked inline SVGs and stripping excess new ones without failing", async () => {
      const pageUrl = "https://fixtures.almetia.test/b08/media-budget-refresh";
      const reusedSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120" width="240" height="120"><title>Reused Diagram</title><rect width="240" height="120" fill="#ffffff" stroke="#111827"/><text x="120" y="64" text-anchor="middle">v1</text></svg>';
      const overflowSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120" width="240" height="120"><title>Overflow Diagram</title><rect width="240" height="120" fill="#f8fafc" stroke="#0f172a"/><circle cx="120" cy="60" r="36" fill="#38bdf8"/></svg>';
      const initialHtml = `<!doctype html><html><head><title>Budget Article</title></head><body><article><h1>Budget Article</h1><p>${FIXTURE_PAGES[0]?.body ?? ""}</p><p>${reusedSvg}</p></article></body></html>`;
      const refreshedHtml = `<!doctype html><html><head><title>Budget Article</title></head><body><article><h1>Budget Article</h1><p>${FIXTURE_PAGES[0]?.body ?? ""}</p><p>${reusedSvg}</p><p>${overflowSvg}</p></article></body></html>`;

      const uploadedKeys: string[] = [];
      const storage = {
        uploadObject: async (key: string) => {
          uploadedKeys.push(key);
          return { ok: true as const };
        },
        deleteObject: async () => ({ ok: true as const, alreadyAbsent: false }),
      };

      const docId = await seedPending("Budget Article", pageUrl);
      const firstRun = await executeCacheDocumentUrl(
        { spaceId, documentId: docId },
        {
          spaceDb,
          webFetchLayer: staticLayer(initialHtml),
          mediaStorage: storage,
        },
      );
      expect(firstRun.status).toBe("ready");
      if (firstRun.status !== "ready") return;
      expect(uploadedKeys).toHaveLength(1);

      const firstSnapLinks = await spaceDb.db
        .select({ mediaId: documentMediaLinks.mediaId })
        .from(documentMediaLinks)
        .where(eq(documentMediaLinks.documentId, docId));
      expect(firstSnapLinks).toHaveLength(1);
      const reusedMediaId = firstSnapLinks[0]?.mediaId ?? "";

      const extraMediaRows = Array.from({ length: 199 }, (_, idx) => {
        const mediaId = crypto.randomUUID();
        return {
          id: mediaId,
          spaceId,
          storageKey: `${spaceId}/${mediaId}`,
          contentHash: `${String(idx).padStart(8, "0")}${mediaId.replaceAll("-", "")}${"0".repeat(24)}`,
          mimeType: "image/png" as const,
          byteSize: 256,
          width: 64,
          height: 64,
          origin: "rehost" as const,
          status: "ready" as const,
          expiresAt: null,
        };
      });
      await spaceDb.db.insert(documentMedia).values(extraMediaRows);
      const concurrentRow = extraMediaRows[198];
      expect(concurrentRow).toBeDefined();
      if (concurrentRow === undefined) return;
      await spaceDb.db.insert(documentMediaLinks).values(
        extraMediaRows.slice(0, 198).map((row) => ({
          spaceId,
          mediaId: row.id,
          documentId: docId,
          snapshotId: firstRun.snapshotId,
        })),
      );

      await spaceDb.db
        .update(documents)
        .set({ fetchStatus: "pending", fetchError: null })
        .where(eq(documents.id, docId));

      uploadedKeys.length = 0;
      let injectedConcurrentLink = false;
      const toctouRun = await executeCacheDocumentUrl(
        { spaceId, documentId: docId },
        {
          spaceDb,
          webFetchLayer: staticLayer(refreshedHtml),
          mediaStorage: {
            uploadObject: async (key: string) => {
              uploadedKeys.push(key);
              if (!injectedConcurrentLink) {
                injectedConcurrentLink = true;
                await spaceDb.db.insert(documentMediaLinks).values({
                  spaceId,
                  mediaId: concurrentRow.id,
                  documentId: docId,
                  snapshotId: firstRun.snapshotId,
                });
              }
              return { ok: true as const };
            },
            deleteObject: async () => ({
              ok: true as const,
              alreadyAbsent: false,
            }),
          },
        },
      );
      expect(toctouRun.status).toBe("ready");
      if (toctouRun.status !== "ready") return;
      expect(uploadedKeys).toHaveLength(1);
      const [toctouSnap] = await spaceDb.db
        .select({ markdownContent: documentSnapshots.markdownContent })
        .from(documentSnapshots)
        .where(eq(documentSnapshots.id, toctouRun.snapshotId));
      expect(toctouSnap?.markdownContent).toContain(
        `![Reused Diagram](almetia-media:${reusedMediaId})`,
      );
      expect(toctouSnap?.markdownContent).toContain("Overflow Diagram");
      expect(toctouSnap?.markdownContent).not.toContain(
        "almetia-inline-media:",
      );
      expect(
        (toctouSnap?.markdownContent.match(/almetia-media:/g) ?? []).length,
      ).toBe(1);
      const toctouSnapLinks = await spaceDb.db
        .select({ mediaId: documentMediaLinks.mediaId })
        .from(documentMediaLinks)
        .where(
          and(
            eq(documentMediaLinks.documentId, docId),
            eq(documentMediaLinks.snapshotId, toctouRun.snapshotId),
          ),
        );
      expect(toctouSnapLinks.map((row) => row.mediaId)).toEqual([
        reusedMediaId,
      ]);

      await spaceDb.db
        .update(documents)
        .set({ fetchStatus: "pending", fetchError: null })
        .where(eq(documents.id, docId));

      uploadedKeys.length = 0;
      const refreshedRun = await executeCacheDocumentUrl(
        { spaceId, documentId: docId },
        {
          spaceDb,
          webFetchLayer: staticLayer(refreshedHtml),
          mediaStorage: storage,
        },
      );
      expect(refreshedRun.status).toBe("ready");
      if (refreshedRun.status !== "ready") return;
      expect(uploadedKeys).toHaveLength(0);

      const [refreshedSnap] = await spaceDb.db
        .select({ markdownContent: documentSnapshots.markdownContent })
        .from(documentSnapshots)
        .where(eq(documentSnapshots.id, refreshedRun.snapshotId));
      expect(refreshedSnap?.markdownContent).toContain(
        `![Reused Diagram](almetia-media:${reusedMediaId})`,
      );
      expect(refreshedSnap?.markdownContent).toContain("Overflow Diagram");
      expect(refreshedSnap?.markdownContent).not.toContain(
        "almetia-inline-media:",
      );

      const secondSnapLinks = await spaceDb.db
        .select({ mediaId: documentMediaLinks.mediaId })
        .from(documentMediaLinks)
        .where(
          and(
            eq(documentMediaLinks.documentId, docId),
            eq(documentMediaLinks.snapshotId, refreshedRun.snapshotId),
          ),
        );
      expect(secondSnapLinks.map((row) => row.mediaId)).toEqual([
        reusedMediaId,
      ]);
    });

    test("Trigger.dev build extension bundles Geist and KaTeX TTF fonts into svg-fonts for SVG text rasterization", async () => {
      const extensions = triggerConfig.build?.extensions ?? [];
      expect(
        extensions.some((ext) => ext.name === "almetia-svg-raster-fonts"),
      ).toBe(true);

      const tmpOut = mkdtempSync(join(tmpdir(), "almetia-trigger-svg-fonts-"));
      try {
        const tasksDir = resolve(import.meta.dirname, "../..");
        const copied = bundleSvgRasterFontsIntoOutput(tasksDir, tmpOut);
        expect(copied).toBeGreaterThanOrEqual(20);

        const fontDir = join(tmpOut, "svg-fonts");
        const files = readdirSync(fontDir);
        expect(files).toContain("Geist-Regular.ttf");
        expect(files).toContain("GeistMono-Regular.ttf");
        expect(files).toContain("KaTeX_Main-Regular.ttf");

        const prevEnv = process.env.ALMETIA_SVG_FONTS_DIR;
        process.env.ALMETIA_SVG_FONTS_DIR = fontDir;
        try {
          expect(resolveBundledSvgFontFiles().length).toBe(copied);
          const blankPng = await rasterizeInlineSvgToPng(
            `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="80" viewBox="0 0 240 80"><rect width="240" height="80" fill="#ffffff"/></svg>`,
          );
          const textPng = await rasterizeInlineSvgToPng(
            `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="80" viewBox="0 0 240 80"><text x="120" y="48" text-anchor="middle" font-family="Inter, sans-serif" font-size="22" font-weight="700" fill="#111827">O(n log n)</text></svg>`,
          );
          expect(blankPng).not.toBeNull();
          expect(textPng).not.toBeNull();
          if (blankPng !== null && textPng !== null) {
            expect(Buffer.compare(blankPng.bytes, textPng.bytes)).not.toBe(0);
          }
        } finally {
          if (prevEnv === undefined) {
            delete process.env.ALMETIA_SVG_FONTS_DIR;
          } else {
            process.env.ALMETIA_SVG_FONTS_DIR = prevEnv;
          }
        }
      } finally {
        rmSync(tmpOut, { recursive: true, force: true });
      }
    });
  });
});

describe("cache_url title_embedding and Snapshot chunk replacement [control:snapshot-chunks-replace]", () => {
  let spaceDb: SpaceDb;
  const userId = randomUUID();
  let spaceId = "";
  const EXTRACTED_TITLE = "Embedding Extracted Title";
  const pageHtml = `<!doctype html><html><head><title>${EXTRACTED_TITLE}</title></head><body><article><h1>${EXTRACTED_TITLE}</h1><p>${FIXTURE_PAGES[1]?.body ?? ""}</p></article></body></html>`;
  const staticLayer = Layer.succeed(WebFetchService, {
    fetchHtml: async () => pageHtml,
  });
  const failingEmbedAiLayer = Layer.effect(
    AiService,
    Effect.map(AiService, (base) => ({
      ...base,
      embedTexts: () =>
        Effect.fail(
          new AiError({ operation: "embed", message: "gateway down" }),
        ),
    })),
  ).pipe(Layer.provide(FakeAiLayer));
  const staleVector = Array.from({ length: 1536 }, () => 0.25);

  async function seedPendingWithStaleVector(): Promise<string> {
    const url = `https://fixtures.almetia.test/title-embed/${randomUUID()}`;
    const [row] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: derivePlaceholderTitleFromUrl(url),
        canonicalUrl: url,
        fetchStatus: "pending",
        metadata: { titleSource: "url_fallback" },
        titleEmbedding: staleVector,
      })
      .returning({ id: documents.id });
    if (row === undefined) throw new Error("Expected seeded Document");
    return row.id;
  }

  async function readDocument(documentId: string) {
    const [row] = await spaceDb.db
      .select({
        title: documents.title,
        titleEmbedding: documents.titleEmbedding,
      })
      .from(documents)
      .where(eq(documents.id, documentId));
    return row;
  }

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 4 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${userId}::uuid, ${`tasks-title-embed-${userId}@almetia.test`})
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, userId));
    const first = rows[0];
    if (first === undefined) throw new Error("Expected Space for test user");
    spaceId = first.id;
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${userId}::uuid`;
    await spaceDb.close();
  });

  test("writes a fresh 1536-dim title_embedding for the extracted title", async () => {
    const documentId = await seedPendingWithStaleVector();

    const settled = await executeCacheDocumentUrl(
      { spaceId, documentId },
      { spaceDb, webFetchLayer: staticLayer, aiLayer: FakeAiLayer },
    );

    expect(settled.status).toBe("ready");
    const after = await readDocument(documentId);
    expect(after?.title).toBe(EXTRACTED_TITLE);
    expect(after?.titleEmbedding).toHaveLength(1536);
    expect(after?.titleEmbedding).not.toEqual(staleVector);
  });

  test("clears title_embedding to null when the title changes and embedTexts fails", async () => {
    const documentId = await seedPendingWithStaleVector();

    const settled = await executeCacheDocumentUrl(
      { spaceId, documentId },
      { spaceDb, webFetchLayer: staticLayer, aiLayer: failingEmbedAiLayer },
    );

    expect(settled.status).toBe("ready");
    const after = await readDocument(documentId);
    expect(after?.title).toBe(EXTRACTED_TITLE);
    expect(after?.titleEmbedding).toBeNull();
  });

  test("retires superseded Snapshot body chunks and keeps Highlight chunks intact", async () => {
    const documentId = await seedPendingWithStaleVector();
    const [legacy] = await spaceDb.db
      .insert(chunks)
      .values({ spaceId, documentId, chunkIndex: 0, content: "old body" })
      .returning({ id: chunks.id });
    const [hl] = await spaceDb.db
      .insert(highlights)
      .values({
        spaceId,
        documentId,
        text: "kept highlight",
        contentHash: randomUUID(),
      })
      .returning({ id: highlights.id });
    if (legacy === undefined || hl === undefined) {
      throw new Error("Expected seeded chunk and Highlight");
    }
    const [hlChunk] = await spaceDb.db
      .insert(chunks)
      .values({
        spaceId,
        documentId,
        highlightId: hl.id,
        chunkIndex: 0,
        content: "kept highlight",
      })
      .returning({ id: chunks.id });

    const settled = await executeCacheDocumentUrl(
      { spaceId, documentId },
      { spaceDb, webFetchLayer: staticLayer, aiLayer: FakeAiLayer },
    );

    expect(settled.status).toBe("ready");
    const rows = await spaceDb.db
      .select({
        id: chunks.id,
        highlightId: chunks.highlightId,
        content: chunks.content,
        deletedAt: chunks.deletedAt,
      })
      .from(chunks)
      .where(eq(chunks.documentId, documentId));
    expect(rows.find((row) => row.id === legacy.id)?.deletedAt).not.toBeNull();
    expect(rows.find((row) => row.id === hlChunk?.id)).toMatchObject({
      content: "kept highlight",
      deletedAt: null,
    });
    const activeBody = rows.filter(
      (row) => row.highlightId === null && row.deletedAt === null,
    );
    expect(activeBody.length).toBeGreaterThan(0);
    expect(
      activeBody.some((row) =>
        row.content.includes(FIXTURE_PAGES[1]?.body.slice(0, 40) ?? "missing"),
      ),
    ).toBe(true);
  });

  test("repairLegacyDocumentSnapshots repairs legacy oversized web and transcript Documents idempotently", async () => {
    const webBody = `${Array.from({ length: 2_300 }, (_, i) => `webword${i}`).join(" ")} webtailmarker`;
    const transcriptBody = `${Array.from({ length: 700 }, (_, i) => `cueword${i}`).join(" ")} cuetailmarker`;
    const [webDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Legacy Web Cache",
        canonicalUrl: `https://example.com/legacy-web-${randomUUID()}`,
        fetchStatus: "ready",
      })
      .returning({ id: documents.id });
    const [videoDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "video",
        title: "Legacy Video Transcript",
        canonicalUrl: `https://www.youtube.com/watch?v=legacy${randomUUID().slice(0, 6)}`,
        fetchStatus: "ready",
      })
      .returning({ id: documents.id });
    if (webDoc === undefined || videoDoc === undefined) {
      throw new Error("Expected legacy web and video Documents");
    }
    await spaceDb.db.insert(documentSnapshots).values([
      {
        spaceId,
        documentId: webDoc.id,
        markdownContent: webBody,
        sanitizedHtml: null,
        extractedWith: "defuddle",
        contentHash: randomUUID(),
      },
      {
        spaceId,
        documentId: videoDoc.id,
        markdownContent: transcriptBody,
        sanitizedHtml: null,
        extractedWith: "youtube_transcript_txt",
        contentHash: randomUUID(),
      },
    ]);
    await spaceDb.db.insert(chunks).values([
      {
        spaceId,
        documentId: webDoc.id,
        chunkIndex: 0,
        content: webBody.slice(0, 12_000),
      },
      {
        spaceId,
        documentId: videoDoc.id,
        chunkIndex: 0,
        content: transcriptBody,
      },
    ]);

    const first = await repairLegacyDocumentSnapshots(spaceDb, {
      spaceId,
      limit: 10,
      aiLayer: FakeAiLayer,
    });
    expect(first.repairedDocumentIds).toContain(webDoc.id);
    expect(first.repairedDocumentIds).toContain(videoDoc.id);

    const webChunks = await spaceDb.db
      .select({ content: chunks.content, embedding: chunks.embedding })
      .from(chunks)
      .where(
        and(
          eq(chunks.documentId, webDoc.id),
          isNull(chunks.highlightId),
          isNull(chunks.noteId),
          isNull(chunks.deletedAt),
        ),
      );
    expect(webChunks.length).toBeGreaterThan(10);
    expect(webChunks.every((row) => row.content.length <= 1360)).toBe(true);
    expect(webChunks.every((row) => row.embedding !== null)).toBe(true);
    expect(webChunks.some((row) => row.content.includes("webtailmarker"))).toBe(
      true,
    );

    const videoChunks = await spaceDb.db
      .select({ content: chunks.content, embedding: chunks.embedding })
      .from(chunks)
      .where(
        and(
          eq(chunks.documentId, videoDoc.id),
          isNull(chunks.highlightId),
          isNull(chunks.noteId),
          isNull(chunks.deletedAt),
        ),
      );
    expect(videoChunks.length).toBeGreaterThan(2);
    expect(videoChunks.every((row) => row.content.length <= 1360)).toBe(true);
    expect(videoChunks.every((row) => row.embedding !== null)).toBe(true);
    expect(
      videoChunks.some((row) => row.content.includes("cuetailmarker")),
    ).toBe(true);

    const second = await repairLegacyDocumentSnapshots(spaceDb, {
      spaceId,
      limit: 10,
      aiLayer: FakeAiLayer,
    });
    expect(second.scanned).toBe(0);
    expect(second.repairedDocumentIds).toEqual([]);
  });

  test("repairLegacyDocumentSnapshots skips CRLF repaired, NBSP-only, and lapsed-Space Documents and prioritizes structural repairs over failing embeddings", async () => {
    const failingAiLayer = Layer.succeed(AiService, {
      enrichDocument: () =>
        Effect.fail(
          new AiError({ operation: "enrich", message: "gateway down" }),
        ),
      embedTexts: () =>
        Effect.fail(
          new AiError({ operation: "embed", message: "gateway down" }),
        ),
      draftRecallCard: () =>
        Effect.fail(
          new AiError({ operation: "draft_card", message: "gateway down" }),
        ),
      askGhostreader: () =>
        Effect.fail(
          new AiError({ operation: "ghostreader", message: "gateway down" }),
        ),
    });

    const unitVec = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0));
    const crlfBody = `${Array.from({ length: 2_200 }, (_, i) => `p${i}`).join("\r\n\r\n\r\n\r\n")}\r\n\r\n`;
    expect(crlfBody.replace(/\r\n/g, "\n").trim().length).toBeGreaterThan(
      12_000,
    );
    const crlfChunks = chunkMarkdown(crlfBody);
    const crlfChunkCharSum = crlfChunks.reduce(
      (sum, piece) => sum + piece.content.length,
      0,
    );
    expect(crlfChunkCharSum).toBeLessThan(crlfBody.trim().length);

    const [crlfDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Already Repaired CRLF",
        canonicalUrl: `https://example.com/crlf-ok-${randomUUID()}`,
        fetchStatus: "ready",
      })
      .returning({ id: documents.id });
    const [nbspDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "NBSP Only Snapshot",
        canonicalUrl: `https://example.com/nbsp-only-${randomUUID()}`,
        fetchStatus: "ready",
      })
      .returning({ id: documents.id });

    const olderLegacyBody = `${Array.from({ length: 2_300 }, (_, i) => `oldword${i}`).join(" ")} oldertailmarker`;
    const [olderLegacyDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Older Truncated Legacy Doc",
        canonicalUrl: `https://example.com/older-legacy-${randomUUID()}`,
        fetchStatus: "ready",
      })
      .returning({ id: documents.id });
    const nullEmbedDocIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const [doc] = await spaceDb.db
        .insert(documents)
        .values({
          spaceId,
          kind: "web",
          title: `Newer Null Embed ${i}`,
          canonicalUrl: `https://example.com/null-embed-${i}-${randomUUID()}`,
          fetchStatus: "ready",
        })
        .returning({ id: documents.id });
      if (doc === undefined) throw new Error("Expected null embed doc");
      nullEmbedDocIds.push(doc.id);
    }

    const lapsedUserId = randomUUID();
    await spaceDb.client`
      insert into auth.users (id, email, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
      values (${lapsedUserId}::uuid, ${`lapsed-${lapsedUserId}@example.com`}, '{}'::jsonb, '{}'::jsonb, now(), now())
    `;
    const [lapsedSpace] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, lapsedUserId));
    if (
      crlfDoc === undefined ||
      nbspDoc === undefined ||
      olderLegacyDoc === undefined ||
      lapsedSpace === undefined
    ) {
      throw new Error("Expected seeded docs and lapsed space");
    }

    try {
      await spaceDb.client`
        update public.spaces
        set plan = 'trial', trial_ends_at = now() - interval '2 days'
        where id = ${lapsedSpace.id}::uuid
      `;
      const [lapsedDoc] = await spaceDb.db
        .insert(documents)
        .values({
          spaceId: lapsedSpace.id,
          kind: "web",
          title: "Lapsed Space Legacy Doc",
          canonicalUrl: `https://example.com/lapsed-${randomUUID()}`,
          fetchStatus: "ready",
        })
        .returning({ id: documents.id });
      if (lapsedDoc === undefined) throw new Error("Expected lapsed doc");
      await spaceDb.db.insert(documentSnapshots).values({
        spaceId: lapsedSpace.id,
        documentId: lapsedDoc.id,
        markdownContent: olderLegacyBody,
        sanitizedHtml: null,
        extractedWith: "defuddle",
        contentHash: randomUUID(),
      });

      await spaceDb.db.insert(documentSnapshots).values([
        {
          spaceId,
          documentId: crlfDoc.id,
          markdownContent: crlfBody,
          sanitizedHtml: null,
          extractedWith: "defuddle",
          contentHash: randomUUID(),
        },
        {
          spaceId,
          documentId: nbspDoc.id,
          markdownContent: "\u00A0\u00A0\r\n\u2003\uFEFF",
          sanitizedHtml: null,
          extractedWith: "defuddle",
          contentHash: randomUUID(),
        },
        {
          spaceId,
          documentId: olderLegacyDoc.id,
          markdownContent: olderLegacyBody,
          sanitizedHtml: null,
          extractedWith: "defuddle",
          contentHash: randomUUID(),
        },
        ...nullEmbedDocIds.map((id, idx) => ({
          spaceId,
          documentId: id,
          markdownContent: `Already chunked body ${idx}`,
          sanitizedHtml: null,
          extractedWith: "defuddle",
          contentHash: randomUUID(),
        })),
      ]);

      await spaceDb.db.insert(chunks).values([
        ...crlfChunks.map((piece) => ({
          spaceId,
          documentId: crlfDoc.id,
          chunkIndex: piece.chunkIndex,
          content: piece.content,
          anchor: { ...piece.anchor },
          embedding: unitVec,
        })),
        {
          spaceId,
          documentId: olderLegacyDoc.id,
          chunkIndex: 0,
          content: olderLegacyBody.slice(0, 12_000),
          anchor: {},
        },
        ...nullEmbedDocIds.flatMap((id, idx) =>
          chunkMarkdown(`Already chunked body ${idx}`).map((piece) => ({
            spaceId,
            documentId: id,
            chunkIndex: piece.chunkIndex,
            content: piece.content,
            anchor: { ...piece.anchor },
            embedding: null,
          })),
        ),
      ]);

      await Bun.sleep(10);
      for (const id of nullEmbedDocIds) {
        await spaceDb.client`
          update public.documents set title = title where id = ${id}::uuid
        `;
      }

      const run1 = await repairLegacyDocumentSnapshots(spaceDb, {
        spaceId,
        limit: 2,
        aiLayer: failingAiLayer,
      });
      expect(run1.repairedDocumentIds).toEqual([olderLegacyDoc.id]);

      const repairedChunks = await spaceDb.db
        .select({ content: chunks.content })
        .from(chunks)
        .where(
          and(
            eq(chunks.documentId, olderLegacyDoc.id),
            isNull(chunks.highlightId),
            isNull(chunks.noteId),
            isNull(chunks.deletedAt),
          ),
        );
      expect(repairedChunks.length).toBeGreaterThan(10);
      expect(repairedChunks.every((row) => row.content.length <= 1360)).toBe(
        true,
      );
      expect(
        repairedChunks.some((row) => row.content.includes("oldertailmarker")),
      ).toBe(true);

      const lapsedCheck = await repairLegacyDocumentSnapshots(spaceDb, {
        spaceId: lapsedSpace.id,
        limit: 5,
        aiLayer: FakeAiLayer,
      });
      expect(lapsedCheck.scanned).toBe(0);
      expect(lapsedCheck.repairedDocumentIds).toEqual([]);

      await spaceDb.db
        .update(chunks)
        .set({ embedding: unitVec })
        .where(eq(chunks.spaceId, spaceId));
      const cleanCheck = await repairLegacyDocumentSnapshots(spaceDb, {
        spaceId,
        limit: 10,
        aiLayer: FakeAiLayer,
      });
      expect(cleanCheck.scanned).toBe(0);
      expect(cleanCheck.repairedDocumentIds).toEqual([]);
    } finally {
      await spaceDb.client`delete from auth.users where id = ${lapsedUserId}::uuid`;
      for (const id of [
        crlfDoc.id,
        nbspDoc.id,
        olderLegacyDoc.id,
        ...nullEmbedDocIds,
      ]) {
        await spaceDb.client`delete from public.documents where id = ${id}::uuid`;
      }
    }
  });

  test("repairLegacyDocumentSnapshots repairs short multi-chunk Documents that lack chunk overlap", async () => {
    const unitVec = Array.from({ length: 1536 }, (_, idx) =>
      idx === 0 ? 1 : 0,
    );
    const p1 = `${"alpha ".repeat(160)}boundarylead`;
    const p2 = `boundarytail ${"omega ".repeat(160)}`;
    const twoParaMd = `${p1}\n\n${p2}`;
    expect(twoParaMd.length).toBeLessThan(12_000);
    const zeroOverlap = chunkMarkdown(twoParaMd, 1200, 0);
    expect(zeroOverlap.length).toBe(2);
    expect(zeroOverlap[1]?.anchor.charStart).toBeGreaterThanOrEqual(
      zeroOverlap[0]?.anchor.charEnd ?? 0,
    );

    const [doc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Short Zero-Overlap Legacy Doc",
        canonicalUrl: `https://example.com/zero-overlap-${randomUUID()}`,
        fetchStatus: "ready",
        readingStatus: "later",
      })
      .returning({ id: documents.id });
    if (doc === undefined) throw new Error("Expected doc");

    try {
      await spaceDb.db.insert(documentSnapshots).values({
        spaceId,
        documentId: doc.id,
        markdownContent: twoParaMd,
        extractedWith: "defuddle",
        contentHash: randomUUID(),
      });
      for (const chunk of zeroOverlap) {
        await spaceDb.db.insert(chunks).values({
          spaceId,
          documentId: doc.id,
          chunkIndex: chunk.chunkIndex,
          content: chunk.content,
          anchor: chunk.anchor,
          embedding: unitVec,
        });
      }

      const first = await repairLegacyDocumentSnapshots(spaceDb, {
        spaceId,
        limit: 10,
        aiLayer: FakeAiLayer,
      });
      expect(first.repairedDocumentIds).toContain(doc.id);

      const repaired = await spaceDb.db
        .select({
          chunkIndex: chunks.chunkIndex,
          content: chunks.content,
          anchor: chunks.anchor,
        })
        .from(chunks)
        .where(
          and(
            eq(chunks.documentId, doc.id),
            isNull(chunks.highlightId),
            isNull(chunks.noteId),
            isNull(chunks.deletedAt),
          ),
        );
      repaired.sort((a, b) => a.chunkIndex - b.chunkIndex);
      expect(repaired.length).toBe(2);
      expect(repaired[1]?.content).toContain("boundarylead\n\nboundarytail");

      const second = await repairLegacyDocumentSnapshots(spaceDb, {
        spaceId,
        limit: 10,
        aiLayer: FakeAiLayer,
      });
      expect(second.scanned).toBe(0);
      expect(second.repairedDocumentIds).toEqual([]);
    } finally {
      await spaceDb.client`delete from public.documents where id = ${doc.id}::uuid`;
    }
  });
});
