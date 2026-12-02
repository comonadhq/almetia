import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  bootSpaceDb,
  captureUploads,
  documents,
  projectItems,
  type SpaceDb,
  sources,
  spaces,
} from "@almetia/db";
import {
  FetchFailed,
  type GuardedResourceRequestOptions,
  type GuardedResourceResult,
} from "@almetia/domain-ingestion";
import { createInMemoryJobTransport, type JobTransport } from "@almetia/jobs";
import { ExportManifestV1Schema } from "@almetia/schemas";
import { and, eq, isNull } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { createApiApp } from "../app";
import { type FetchLike, sha256Hex } from "../auth/jwks";
import { subscribeFeed } from "./feeds";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_ID = "b2311111-1111-4111-8111-111111111111";

function buildRssXml(
  title: string,
  entries: readonly {
    readonly guid: string;
    readonly title: string;
    readonly link: string;
    readonly fullContent?: string;
    readonly description?: string;
  }[],
): string {
  const items = entries
    .map(
      (entry) => `
    <item>
      <title>${entry.title}</title>
      <link>${entry.link}</link>
      <guid>${entry.guid}</guid>
      <dc:creator>Ada</dc:creator>
      <pubDate>Tue, 01 Dec 2026 10:00:00 GMT</pubDate>
      ${
        entry.fullContent !== undefined
          ? `<content:encoded><![CDATA[${entry.fullContent}]]></content:encoded>`
          : ""
      }
      ${
        entry.description !== undefined
          ? `<description><![CDATA[${entry.description}]]></description>`
          : ""
      }
    </item>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>${title}</title>
    <link>https://journal.example.com/</link>
    ${items}
  </channel>
</rss>`;
}

const LONG_BODY = `<p>${Array.from({ length: 100 }, (_, i) => `word${i}`).join(" ")}</p>`;

describe("B23 feeds service and 3-door API", () => {
  let spaceDb: SpaceDb;
  let spaceId = "";
  let jwt = "";
  let patDocsWriteOnly = "";
  let jwksFetch: FetchLike;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    await spaceDb.client`delete from auth.users where id = ${USER_ID}`;
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_ID}, 'b23-feeds@almetia.test')
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_ID));
    const row = rows[0];
    if (row === undefined) throw new Error("Expected Space for B23 test user");
    spaceId = row.id;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "b23-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });

    jwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "b23-k1" })
      .setSubject(USER_ID)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);

    patDocsWriteOnly = "alm_pat_b23_docs_write_only_token_123456";
    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (${spaceId}, 'b23-docs-write-only', ${sha256Hex(patDocsWriteOnly)}, ${["documents:read", "documents:write"]})
    `;
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${USER_ID}`;
    await spaceDb.close();
  });

  test("discovers feed via 1-hop HTML link, caps initial backfill at 10, handles 304, dedupes repeats, and dispatches cache_url for summary-only entries", async () => {
    const seenHeaders: GuardedResourceRequestOptions[] = [];
    const jobTransport = createInMemoryJobTransport();

    const fourteenEntries = Array.from({ length: 14 }, (_, idx) => ({
      guid: `post-${idx + 1}`,
      title: `Post ${idx + 1}`,
      link: `https://journal.example.com/posts/${idx + 1}`,
      ...(idx === 0
        ? { description: "Short summary only entry." }
        : { fullContent: LONG_BODY }),
    }));
    let feedEntries = [...fourteenEntries];
    let currentEtag = '"feed-v1"';
    let returnNotModifiedWhenMatched = true;

    const feedFetcher = async (
      url: string,
      options?: GuardedResourceRequestOptions,
    ): Promise<GuardedResourceResult> => {
      seenHeaders.push(options ?? {});
      if (url === "https://journal.example.com/") {
        return {
          status: "ok",
          statusCode: 200,
          finalUrl: "https://journal.example.com/",
          contentType: "text/html",
          etag: null,
          lastModified: null,
          body: `<html><head><link rel="alternate" type="application/rss+xml" title="Journal" href="/rss.xml" /></head><body>Home</body></html>`,
        };
      }
      if (url === "https://journal.example.com/rss.xml") {
        if (
          returnNotModifiedWhenMatched &&
          options?.allowNotModified &&
          options.ifNoneMatch === currentEtag
        ) {
          return {
            status: "not_modified",
            statusCode: 304,
            finalUrl: url,
            etag: currentEtag,
            lastModified: "Tue, 01 Dec 2026 10:00:00 GMT",
          };
        }
        return {
          status: "ok",
          statusCode: 200,
          finalUrl: url,
          contentType: "application/rss+xml",
          etag: currentEtag,
          lastModified: "Tue, 01 Dec 2026 10:00:00 GMT",
          body: buildRssXml("Shared Title", feedEntries),
        };
      }
      if (url === "https://second.example.com/rss.xml") {
        return {
          status: "ok",
          statusCode: 200,
          finalUrl: url,
          contentType: "application/rss+xml",
          etag: '"second-v1"',
          lastModified: null,
          body: buildRssXml("Shared Title", [
            {
              guid: "second-1",
              title: "Second Feed Entry",
              link: "https://second.example.com/posts/1",
              fullContent: LONG_BODY,
            },
          ]),
        };
      }
      if (url.includes("127.0.0.1")) {
        throw new FetchFailed({
          url,
          code: "blocked_target",
          reason: "Loopback IP blocked",
          retryable: false,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b23", fetchFn: jwksFetch },
      jobTransport,
      feedFetcher,
    });

    const createProjResp = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ name: "Feed Reading Project" }),
    });
    expect(createProjResp.status).toBe(200);
    const projectId = z
      .object({ project: z.object({ id: z.uuid() }) })
      .parse(await createProjResp.json()).project.id;

    const missingProjectScope = await app.request("/v1/feeds", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${patDocsWriteOnly}`,
      },
      body: JSON.stringify({
        url: "https://journal.example.com/",
        defaultProjectId: projectId,
      }),
    });
    expect(missingProjectScope.status).toBe(403);

    const blockedSsrf = await app.request("/v1/feeds", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ url: "http://127.0.0.1/feed.xml" }),
    });
    expect(blockedSsrf.status).toBe(400);

    const subResp = await app.request("/v1/feeds", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://journal.example.com/",
        defaultProjectId: projectId,
      }),
    });
    expect(subResp.status).toBe(200);
    const subBody = z
      .object({
        feed: z.object({
          id: z.uuid(),
          name: z.string(),
          feedUrl: z.string(),
          etag: z.string().nullable(),
          defaultProjectId: z.uuid().nullable(),
        }),
        created: z.boolean(),
        poll: z.object({
          status: z.string(),
          entriesFound: z.number(),
          entriesIngested: z.number(),
          entriesDuplicate: z.number(),
          cacheJobsDispatched: z.number(),
        }),
      })
      .parse(await subResp.json());

    expect(subBody.created).toBe(true);
    expect(subBody.feed.feedUrl).toBe("https://journal.example.com/rss.xml");
    expect(subBody.feed.defaultProjectId).toBe(projectId);
    expect(subBody.poll.status).toBe("ok");
    expect(subBody.poll.entriesFound).toBe(14);
    expect(subBody.poll.entriesIngested).toBe(10);
    expect(subBody.poll.cacheJobsDispatched).toBe(1);
    expect(
      jobTransport.runs.filter((run) => run.taskId === "document.cache_url")
        .length,
    ).toBe(1);

    const ingestedDocs = await spaceDb.db
      .select({
        id: documents.id,
        readingStatus: documents.readingStatus,
        brainStatus: documents.brainStatus,
        fetchStatus: documents.fetchStatus,
      })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, spaceId),
          eq(documents.sourceId, subBody.feed.id),
          isNull(documents.deletedAt),
        ),
      );
    expect(ingestedDocs.length).toBe(10);
    for (const doc of ingestedDocs) {
      expect(doc.readingStatus).toBe("inbox");
      expect(doc.brainStatus).toBe("none");
    }
    expect(ingestedDocs.filter((d) => d.fetchStatus === "pending").length).toBe(
      1,
    );
    expect(ingestedDocs.filter((d) => d.fetchStatus === "ready").length).toBe(
      9,
    );

    const projMemberships = await spaceDb.db
      .select({ documentId: projectItems.documentId })
      .from(projectItems)
      .where(
        and(
          eq(projectItems.spaceId, spaceId),
          eq(projectItems.projectId, projectId),
          isNull(projectItems.deletedAt),
        ),
      );
    expect(projMemberships.length).toBe(10);

    const secondFeedResp = await app.request("/v1/feeds", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ url: "https://second.example.com/rss.xml" }),
    });
    expect(secondFeedResp.status).toBe(200);

    const poll304Resp = await app.request("/v1/feeds/poll", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ id: subBody.feed.id }),
    });
    expect(poll304Resp.status).toBe(200);
    const poll304 = z
      .object({
        poll: z.object({
          status: z.string(),
          entriesIngested: z.number(),
        }),
      })
      .parse(await poll304Resp.json());
    expect(poll304.poll.status).toBe("not_modified");
    expect(poll304.poll.entriesIngested).toBe(0);

    returnNotModifiedWhenMatched = false;
    const pollRepeat200Resp = await app.request("/v1/feeds/poll", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ id: subBody.feed.id }),
    });
    expect(pollRepeat200Resp.status).toBe(200);
    const pollRepeat200 = z
      .object({
        poll: z.object({
          status: z.string(),
          entriesIngested: z.number(),
          entriesDuplicate: z.number(),
        }),
      })
      .parse(await pollRepeat200Resp.json());
    expect(pollRepeat200.poll.status).toBe("ok");
    expect(pollRepeat200.poll.entriesIngested).toBe(0);
    expect(pollRepeat200.poll.entriesDuplicate).toBe(14);

    currentEtag = '"feed-v2"';
    feedEntries = [
      {
        guid: "post-15-new",
        title: "Post 15 New",
        link: "https://journal.example.com/posts/15",
        fullContent: LONG_BODY,
      },
      ...feedEntries,
    ];
    const pollNewEntryResp = await app.request("/v1/feeds/poll", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ id: subBody.feed.id }),
    });
    expect(pollNewEntryResp.status).toBe(200);
    const pollNewEntry = z
      .object({
        poll: z.object({
          entriesIngested: z.number(),
          entriesDuplicate: z.number(),
        }),
      })
      .parse(await pollNewEntryResp.json());
    expect(pollNewEntry.poll.entriesIngested).toBe(1);
    expect(pollNewEntry.poll.entriesDuplicate).toBe(14);

    const exportResp = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({}),
    });
    expect(exportResp.status).toBe(200);
    const exported = z
      .object({
        manifest: ExportManifestV1Schema,
      })
      .parse(await exportResp.json());
    const exportedFeed = exported.manifest.sources.find(
      (s) => s.id === subBody.feed.id,
    );
    expect(exportedFeed?.kind).toBe("rss");
    expect(exportedFeed?.cursor?.etag).toBe('"feed-v2"');

    const restoreResp = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ manifest: exported.manifest }),
    });
    expect(restoreResp.status).toBe(200);

    const updateResp = await app.request("/v1/feeds", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        id: subBody.feed.id,
        name: "Renamed Journal Feed",
        defaultProjectId: null,
      }),
    });
    expect(updateResp.status).toBe(200);

    const unsubResp = await app.request(`/v1/feeds?id=${subBody.feed.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(unsubResp.status).toBe(200);

    const remainingDocs = await spaceDb.db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, spaceId),
          eq(documents.sourceId, subBody.feed.id),
          isNull(documents.deletedAt),
        ),
      );
    expect(remainingDocs.length).toBe(11);
  });

  test("enforces 100-feed Space cap on subscribe and OPML import and dispatches IDs-only feeds.poll_source jobs", async () => {
    const jobTransport = createInMemoryJobTransport();
    const feedFetcher = async (
      url: string,
    ): Promise<GuardedResourceResult> => ({
      status: "ok",
      statusCode: 200,
      finalUrl: url,
      contentType: "application/rss+xml",
      etag: null,
      lastModified: null,
      body: buildRssXml("Cap Feed", []),
    });

    await spaceDb.client`
      update public.sources set deleted_at = now()
      where space_id = ${spaceId} and kind = 'rss' and deleted_at is null
    `;

    const existingValues = Array.from({ length: 98 }, (_, idx) => ({
      spaceId,
      kind: "rss",
      name: `Seed Feed ${idx + 1}`,
      externalId: `https://seed.example.com/feed-${idx + 1}.xml`,
      cursor: {},
    }));
    await spaceDb.db.insert(sources).values(existingValues);

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b23", fetchFn: jwksFetch },
      jobTransport,
      feedFetcher,
    });

    const opmlXml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Seed 1" type="rss" xmlUrl="https://seed.example.com/feed-1.xml" />
    <outline text="New 99" type="rss" xmlUrl="https://opml.example.com/feed-99.xml" />
    <outline text="New 100" type="rss" xmlUrl="https://opml.example.com/feed-100.xml" />
    <outline text="Overflow 101" type="rss" xmlUrl="https://opml.example.com/feed-101.xml" />
  </body>
</opml>`;

    const importResp = await app.request("/v1/feeds/import-opml", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ opmlXml, idempotencyKey: "opml-cap-test-1" }),
    });
    expect(importResp.status).toBe(200);
    const importBody = z
      .object({
        feedsParsed: z.number(),
        feedsSubscribed: z.number(),
        feedsExisting: z.number(),
        feedsSkippedCap: z.number(),
        pollJobsDispatched: z.number(),
      })
      .parse(await importResp.json());

    expect(importBody).toEqual({
      feedsParsed: 4,
      feedsSubscribed: 2,
      feedsExisting: 1,
      feedsSkippedCap: 1,
      pollJobsDispatched: 2,
    });
    const pollRuns = jobTransport.runs.filter(
      (run) => run.taskId === "feeds.poll_source",
    );
    expect(pollRuns.length).toBe(2);
    for (const run of pollRuns) {
      expect(Object.keys(run.payload).sort()).toEqual(["sourceId", "spaceId"]);
    }

    const overCapSub = await app.request("/v1/feeds", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ url: "https://opml.example.com/feed-102.xml" }),
    });
    expect(overCapSub.status).toBe(409);

    const repeatImport = await app.request("/v1/feeds/import-opml", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ opmlXml, idempotencyKey: "opml-cap-test-1" }),
    });
    expect(repeatImport.status).toBe(200);
    const repeatBody = z
      .object({ pollJobsDispatched: z.number() })
      .parse(await repeatImport.json());
    expect(repeatBody.pollJobsDispatched).toBe(0);
  });

  test("preserves concurrent feeds.update defaultProjectId changes while polling", async () => {
    await spaceDb.client`
      update public.sources set deleted_at = now()
      where space_id = ${spaceId} and kind = 'rss' and deleted_at is null
    `;

    const jobTransport = createInMemoryJobTransport();
    let onFetchHook: (() => Promise<void>) | null = null;
    let pollMode: "ok" | "not_modified" | "error" = "ok";

    const feedFetcher = async (
      url: string,
      options?: GuardedResourceRequestOptions,
    ): Promise<GuardedResourceResult> => {
      if (onFetchHook !== null) {
        await onFetchHook();
      }
      if (pollMode === "error") {
        throw new Error("Simulated upstream timeout");
      }
      if (pollMode === "not_modified" && options?.allowNotModified) {
        return {
          status: "not_modified",
          statusCode: 304,
          finalUrl: url,
          etag: '"conc-v1"',
          lastModified: null,
        };
      }
      return {
        status: "ok",
        statusCode: 200,
        finalUrl: url,
        contentType: "application/rss+xml",
        etag: '"conc-v1"',
        lastModified: null,
        body: buildRssXml("Concurrent Feed", [
          {
            guid: `conc-${Date.now()}-${Math.random()}`,
            title: "Concurrent Entry",
            link: `https://conc.example.com/posts/${Date.now()}-${Math.floor(Math.random() * 10_000)}`,
            fullContent: LONG_BODY,
          },
        ]),
      };
    };

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b23", fetchFn: jwksFetch },
      jobTransport,
      feedFetcher,
    });

    const createProject = async (name: string) => {
      const resp = await app.request("/v1/projects", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({ name }),
      });
      return z
        .object({ project: z.object({ id: z.uuid() }) })
        .parse(await resp.json()).project.id;
    };

    const projectA = await createProject("Concurrent Project A");
    const projectB = await createProject("Concurrent Project B");
    const projectC = await createProject("Concurrent Project C");

    const subResp = await app.request("/v1/feeds", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://conc.example.com/rss.xml",
        defaultProjectId: projectA,
      }),
    });
    expect(subResp.status).toBe(200);
    const feedId = z
      .object({ feed: z.object({ id: z.uuid() }) })
      .parse(await subResp.json()).feed.id;

    const updateProject = async (nextProjectId: string | null) => {
      const resp = await app.request("/v1/feeds", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({ id: feedId, defaultProjectId: nextProjectId }),
      });
      expect(resp.status).toBe(200);
    };

    const readDefaultProjectId = async () => {
      const resp = await app.request("/v1/feeds", {
        headers: { authorization: `Bearer ${jwt}` },
      });
      const list = z
        .object({
          feeds: z.array(
            z.object({
              id: z.uuid(),
              defaultProjectId: z.uuid().nullable(),
            }),
          ),
        })
        .parse(await resp.json());
      return list.feeds.find((f) => f.id === feedId)?.defaultProjectId;
    };

    pollMode = "ok";
    onFetchHook = () => updateProject(projectB);
    await app.request("/v1/feeds/poll", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ id: feedId }),
    });
    expect(await readDefaultProjectId()).toBe(projectB);

    pollMode = "not_modified";
    onFetchHook = () => updateProject(projectC);
    await app.request("/v1/feeds/poll", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ id: feedId }),
    });
    expect(await readDefaultProjectId()).toBe(projectC);

    pollMode = "error";
    onFetchHook = () => updateProject(null);
    await app.request("/v1/feeds/poll", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ id: feedId }),
    });
    expect(await readDefaultProjectId()).toBeNull();
  });

  test("recovers failed document.cache_url job dispatches on a subsequent 304 poll", async () => {
    await spaceDb.client`
      update public.sources set deleted_at = now()
      where space_id = ${spaceId} and kind = 'rss' and deleted_at is null
    `;

    let failCacheDispatch = true;
    const dispatchedDocIds: string[] = [];
    const flakyTransport: JobTransport = {
      async trigger({ taskId, payload }) {
        if (taskId === "document.cache_url") {
          if (failCacheDispatch) {
            throw new Error("Trigger.dev temporarily unavailable");
          }
          if (typeof payload.documentId === "string") {
            dispatchedDocIds.push(payload.documentId);
          }
        }
        return { runId: `flaky_${dispatchedDocIds.length}` };
      },
    };

    const feedFetcher = async (
      url: string,
      options?: GuardedResourceRequestOptions,
    ): Promise<GuardedResourceResult> => {
      if (options?.allowNotModified && options.ifNoneMatch === '"flaky-v1"') {
        return {
          status: "not_modified",
          statusCode: 304,
          finalUrl: url,
          etag: '"flaky-v1"',
          lastModified: null,
        };
      }
      return {
        status: "ok",
        statusCode: 200,
        finalUrl: url,
        contentType: "application/rss+xml",
        etag: '"flaky-v1"',
        lastModified: null,
        body: buildRssXml("Flaky Cache Feed", [
          {
            guid: "flaky-summary-1",
            title: "Summary Needing Cache Recovery",
            link: "https://flaky-cache.example.com/posts/1",
            description: "Short summary only.",
          },
        ]),
      };
    };

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b23", fetchFn: jwksFetch },
      jobTransport: flakyTransport,
      feedFetcher,
    });

    const subResp = await app.request("/v1/feeds", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ url: "https://flaky-cache.example.com/rss.xml" }),
    });
    expect(subResp.status).toBe(200);
    const subBody = z
      .object({
        feed: z.object({ id: z.uuid() }),
        poll: z.object({
          entriesIngested: z.number(),
          cacheJobsDispatched: z.number(),
        }),
      })
      .parse(await subResp.json());
    expect(subBody.poll.entriesIngested).toBe(1);
    expect(subBody.poll.cacheJobsDispatched).toBe(0);
    expect(dispatchedDocIds).toHaveLength(0);

    failCacheDispatch = false;
    const recoverResp = await app.request("/v1/feeds/poll", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ id: subBody.feed.id }),
    });
    expect(recoverResp.status).toBe(200);
    const recoverBody = z
      .object({
        poll: z.object({
          status: z.string(),
          cacheJobsDispatched: z.number(),
        }),
      })
      .parse(await recoverResp.json());
    expect(recoverBody.poll.status).toBe("not_modified");
    expect(recoverBody.poll.cacheJobsDispatched).toBe(1);
    expect(dispatchedDocIds).toHaveLength(1);

    const thirdResp = await app.request("/v1/feeds/poll", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ id: subBody.feed.id }),
    });
    expect(thirdResp.status).toBe(200);
    const thirdBody = z
      .object({
        poll: z.object({
          status: z.string(),
          cacheJobsDispatched: z.number(),
        }),
      })
      .parse(await thirdResp.json());
    expect(thirdBody.poll.status).toBe("not_modified");
    expect(thirdBody.poll.cacheJobsDispatched).toBe(0);
  });

  test("defers persisting initial HTTP validators until initial ingestion commits", async () => {
    const feedUrl = "https://defer-validators.example.com/rss.xml";
    const etag = '"defer-v1"';
    const lastModified = "Tue, 01 Dec 2026 10:00:00 GMT";
    const feedFetcher = async (
      url: string,
      options?: GuardedResourceRequestOptions,
    ): Promise<GuardedResourceResult> => {
      if (
        options?.allowNotModified &&
        (options.ifNoneMatch === etag ||
          options.ifModifiedSince === lastModified)
      ) {
        return {
          status: "not_modified",
          statusCode: 304,
          finalUrl: url,
          etag,
          lastModified,
        };
      }
      return {
        status: "ok",
        statusCode: 200,
        finalUrl: url,
        contentType: "application/rss+xml",
        etag,
        lastModified,
        body: buildRssXml("Deferred Validator Feed", [
          {
            guid: "defer-post-1",
            title: "First Post After Transient Failure",
            link: "https://defer-validators.example.com/posts/1",
            fullContent: LONG_BODY,
          },
        ]),
      };
    };

    const transport = createInMemoryJobTransport();
    await expect(
      subscribeFeed(
        spaceDb,
        {
          kind: "jwt",
          userId: USER_ID,
          spaceId,
          scopes: ["capture:write", "capture:read"],
          plan: "beta",
          trialEndsAt: null,
        },
        transport,
        { url: feedUrl, backfillLimit: 10 },
        {
          feedFetcher,
          nowMs: () => {
            throw new Error("Simulated initial poll failure");
          },
        },
      ),
    ).rejects.toThrow("Simulated initial poll failure");

    const sourceRows = await spaceDb.db
      .select({ id: sources.id, cursor: sources.cursor })
      .from(sources)
      .where(
        and(
          eq(sources.spaceId, spaceId),
          eq(sources.kind, "rss"),
          eq(sources.externalId, feedUrl),
          isNull(sources.deletedAt),
        ),
      );
    const createdSource = sourceRows[0];
    expect(createdSource).toBeDefined();
    if (createdSource === undefined) return;
    expect(createdSource.cursor.etag).toBeNull();
    expect(createdSource.cursor.lastModified).toBeNull();

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b23", fetchFn: jwksFetch },
      jobTransport: transport,
      feedFetcher,
    });

    const retryResp = await app.request("/v1/feeds/poll", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ id: createdSource.id }),
    });
    expect(retryResp.status).toBe(200);
    const retryBody = z
      .object({
        poll: z.object({
          status: z.string(),
          entriesIngested: z.number(),
        }),
      })
      .parse(await retryResp.json());
    expect(retryBody.poll.status).toBe("ok");
    expect(retryBody.poll.entriesIngested).toBe(1);

    const next304Resp = await app.request("/v1/feeds/poll", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ id: createdSource.id }),
    });
    expect(next304Resp.status).toBe(200);
    const next304Body = z
      .object({
        poll: z.object({
          status: z.string(),
          entriesIngested: z.number(),
        }),
      })
      .parse(await next304Resp.json());
    expect(next304Body.poll.status).toBe("not_modified");
    expect(next304Body.poll.entriesIngested).toBe(0);
  });

  test("rejects OPML uploads exceeding 5 MB at upload creation and import", async () => {
    const oversizedOpml = `<?xml version="1.0"?><opml version="2.0"><body><!--${"x".repeat(5 * 1024 * 1024 + 128)}--><outline text="Too Big" xmlUrl="https://oversized-opml.example.com/rss.xml"/></body></opml>`;
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b23", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const uploadResp = await app.request("/v1/captures/uploads", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        provider: "opml",
        filename: "oversized.opml",
        contentType: "text/xml",
        contentText: oversizedOpml,
      }),
    });
    expect(uploadResp.status).toBe(400);

    const [insertedUpload] = await spaceDb.db
      .insert(captureUploads)
      .values({
        spaceId,
        provider: "opml",
        filename: "preexisting-oversized.opml",
        contentType: "text/xml",
        byteSize: Buffer.byteLength(oversizedOpml, "utf8"),
        sha256: sha256Hex(oversizedOpml),
        contentText: oversizedOpml,
      })
      .returning({ id: captureUploads.id });
    expect(insertedUpload).toBeDefined();
    if (insertedUpload === undefined) return;

    const importResp = await app.request("/v1/feeds/import-opml", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ uploadId: insertedUpload.id }),
    });
    expect(importResp.status).toBe(400);
  });

  test("enforces the 100-feed cap on export restore while keeping unchanged 100-feed restores idempotent", async () => {
    await spaceDb.client`
      update public.sources set deleted_at = now()
      where space_id = ${spaceId} and kind = 'rss' and deleted_at is null
    `;
    await spaceDb.db.insert(sources).values({
      spaceId,
      kind: "rss",
      name: "Preexisting Feed",
      externalId: "https://restore-cap.example.com/existing.xml",
      cursor: {},
    });

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b23", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const exportResp = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({}),
    });
    expect(exportResp.status).toBe(200);
    const baseManifest = z
      .object({ manifest: ExportManifestV1Schema })
      .parse(await exportResp.json()).manifest;

    const makeRssSources = (count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        id: `99999999-9999-4999-8999-${String(idx + 1).padStart(12, "0")}`,
        kind: "rss" as const,
        name: `Restored Feed ${idx + 1}`,
        externalId: `https://restore-cap.example.com/feed-${idx + 1}.xml`,
        cursor: {},
        lastSyncedAt: null,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      }));

    const overCapResp = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        manifest: {
          ...baseManifest,
          sources: makeRssSources(100),
        },
      }),
    });
    expect(overCapResp.status).toBe(409);

    const activeAfterReject = await spaceDb.db
      .select({ id: sources.id })
      .from(sources)
      .where(
        and(
          eq(sources.spaceId, spaceId),
          eq(sources.kind, "rss"),
          isNull(sources.deletedAt),
        ),
      );
    expect(activeAfterReject).toHaveLength(1);

    const atCapResp = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        manifest: {
          ...baseManifest,
          sources: makeRssSources(99),
        },
      }),
    });
    expect(atCapResp.status).toBe(200);

    const fullExportResp = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({}),
    });
    expect(fullExportResp.status).toBe(200);
    const fullManifest = z
      .object({ manifest: ExportManifestV1Schema })
      .parse(await fullExportResp.json()).manifest;

    const idempotentResp = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ manifest: fullManifest }),
    });
    expect(idempotentResp.status).toBe(200);
  });
});
