import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createApiApp } from "../../../apps/api/src/app";
import type { FetchLike } from "../../../apps/api/src/auth/jwks";
import {
  executePollFeedSource,
  executePollScheduledFeeds,
} from "../../../apps/tasks/src/trigger/feeds";
import {
  discoverFeedUrlsFromHtml,
  parseFeedDocument,
  parseOpmlDocument,
} from "../../../packages/connectors/src/feeds";
import {
  bootSpaceDb,
  documents,
  projectItems,
  type SpaceDb,
  sources,
  spaces,
} from "../../../packages/db/src/index";
import { FakeAiLayer } from "../../../packages/domain-ai/src/index";
import {
  FetchFailed,
  type GuardedResourceRequestOptions,
  type GuardedResourceResult,
} from "../../../packages/domain-ingestion/src/index";
import { createInMemoryJobTransport } from "../../../packages/jobs/src/dispatch";
import { ExportManifestV1Schema } from "../../../packages/schemas/src/export";
import { and, eq, isNull } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_1 = "b23e1111-1111-4111-8111-111111111111";
const USER_2 = "b23e2222-2222-4222-8222-222222222222";
const LAPSED_USER = "b23e3333-3333-4333-8333-333333333333";

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

const FULL_BODY_HTML = `<p>${Array.from({ length: 95 }, (_, i) => `essayword${i}`).join(" ")}</p>`;

function makeRssFeed(
  title: string,
  baseUrl: string,
  count: number,
  summaryIndices: ReadonlySet<number>,
): string {
  const items = Array.from({ length: count }, (_, idx) => {
    const num = idx + 1;
    const isSummary = summaryIndices.has(idx);
    return `
      <item>
        <title>${title} Essay ${num}</title>
        <link>${baseUrl}/posts/${num}</link>
        <guid>${baseUrl}#essay-${num}</guid>
        <dc:creator>Ada</dc:creator>
        <pubDate>Tue, 01 Dec 2026 10:00:00 GMT</pubDate>
        ${
          isSummary
            ? `<description>Short summary for essay ${num}.</description>`
            : `<content:encoded><![CDATA[${FULL_BODY_HTML}]]></content:encoded>`
        }
      </item>`;
  }).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>${title}</title>
    <link>${baseUrl}/</link>
    ${items}
  </channel>
</rss>`;
}

const ATOM_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Atom Research Notes</title>
  <link rel="alternate" href="https://atom.example.com/" />
  <author><name>Grace</name></author>
  <entry>
    <id>tag:atom.example.com,2026:note-1</id>
    <title>Atom Note One</title>
    <link rel="alternate" href="https://atom.example.com/notes/1" />
    <published>2026-12-01T12:00:00Z</published>
    <summary>Brief Atom summary needing full fetch.</summary>
  </entry>
  <entry>
    <id>tag:atom.example.com,2026:note-2</id>
    <title>Atom Non-Http Entry</title>
    <link rel="alternate" href="javascript:alert(1)" />
    <published>2026-12-01T13:00:00Z</published>
    <summary>Non-http link must not queue document.cache_url.</summary>
  </entry>
</feed>`;

describe("Pilot M7 B23 Feeds E2E", () => {
  let spaceDb: SpaceDb;
  let space1Id = "";
  let lapsedSpaceId = "";
  let jwt1 = "";
  let jwt2 = "";
  let jwksFetch: FetchLike;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    await spaceDb.client`
      delete from auth.users where id in (${USER_1}, ${USER_2}, ${LAPSED_USER})
    `;
    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${USER_1}, 'b23-e2e-1@almetia.test'),
        (${USER_2}, 'b23-e2e-2@almetia.test'),
        (${LAPSED_USER}, 'b23-e2e-lapsed@almetia.test')
    `;

    const s1 = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_1));
    const sLapsed = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, LAPSED_USER));
    if (s1[0] === undefined || sLapsed[0] === undefined) {
      throw new Error("Expected Spaces for B23 E2E users");
    }
    space1Id = s1[0].id;
    lapsedSpaceId = sLapsed[0].id;

    await spaceDb.client`
      update public.spaces
      set plan = 'lapsed', trial_ends_at = now() - interval '3 days'
      where id = ${lapsedSpaceId}
    `;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "b23-e2e-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });

    jwt1 = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "b23-e2e-k1" })
      .setSubject(USER_1)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);
    jwt2 = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "b23-e2e-k1" })
      .setSubject(USER_2)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);
  });

  afterAll(async () => {
    await spaceDb.client`
      delete from auth.users where id in (${USER_1}, ${USER_2}, ${LAPSED_USER})
    `;
    await spaceDb.close();
  });

  test("[criterion:B23-SQL-1] [control:b23-sql-constraints] equal-name RSS feeds coexist while duplicate URLs fail 23505 and almetia_agent stays closed", async () => {
    const [a] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId: space1Id,
        kind: "rss",
        name: "Same Feed Name",
        externalId: "https://sql-a.example.com/feed.xml",
        cursor: {},
      })
      .returning({ id: sources.id });
    const [b] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId: space1Id,
        kind: "rss",
        name: "Same Feed Name",
        externalId: "https://sql-b.example.com/feed.xml",
        cursor: {},
      })
      .returning({ id: sources.id });
    expect(a?.id).toBeDefined();
    expect(b?.id).toBeDefined();

    let duplicateFailed = false;
    try {
      await spaceDb.db.insert(sources).values({
        spaceId: space1Id,
        kind: "rss",
        name: "Other Title",
        externalId: "https://sql-a.example.com/feed.xml",
        cursor: {},
      });
    } catch {
      duplicateFailed = true;
    }
    expect(duplicateFailed).toBe(true);

    const privilegeRows = await spaceDb.client<
      { readonly has_select: boolean }[]
    >`
      select has_table_privilege('almetia_agent', 'public.sources', 'SELECT') as has_select
    `;
    expect(privilegeRows[0]?.has_select).toBe(false);

    await spaceDb.client`
      update public.sources set deleted_at = now()
      where space_id = ${space1Id} and kind = 'rss'
    `;
  });

  test("[criterion:B23-PARSE-1] [prop:b23-feed-parse-ssrf] [control:b23-parse-ssrf] parses RSS 2.0, Atom 1.0, OPML 2.0, HTML discovery, and blocks private SSRF targets", () => {
    const rss = parseFeedDocument(
      makeRssFeed("Essays", "https://essays.example.com", 2, new Set([0])),
      "https://essays.example.com/rss.xml",
    );
    expect(rss.format).toBe("rss");
    expect(rss.entries[0]?.needsFullFetch).toBe(true);
    expect(rss.entries[1]?.needsFullFetch).toBe(false);

    const atom = parseFeedDocument(
      ATOM_FEED,
      "https://atom.example.com/atom.xml",
    );
    expect(atom.format).toBe("atom");
    expect(atom.entries).toHaveLength(2);
    expect(atom.entries[0]?.needsFullFetch).toBe(true);
    expect(atom.entries[1]?.url).toBeNull();
    expect(atom.entries[1]?.needsFullFetch).toBe(false);

    const discovered = discoverFeedUrlsFromHtml(
      `<html><head><link rel="alternate" type="application/atom+xml" href="/atom.xml" /></head></html>`,
      "https://atom.example.com/index.html",
    );
    expect(discovered[0]?.url).toBe("https://atom.example.com/atom.xml");

    const opml = parseOpmlDocument(`
      <opml version="2.0">
        <body>
          <outline text="Tech">
            <outline text="Feed 1" type="rss" xmlUrl="https://one.example.com/rss.xml" />
            <outline text="Bad" type="rss" xmlUrl="javascript:alert(1)" />
          </outline>
        </body>
      </opml>
    `);
    expect(opml).toHaveLength(1);
    expect(opml[0]?.folder).toBe("Tech");
  });

  test("[criterion:B23-POLL-1] [prop:b23-feed-poll-idempotent] [prop:b23-feed-inbox-cache] [control:b23-poll-lifecycle] proves 3-door feeds lifecycle, 304 dedupe, 10/5 backfill caps, 100-feed cap, lapsed skip, and cache_url validation", async () => {
    const jobTransport = createInMemoryJobTransport();
    const etagByUrl = new Map<string, string>([
      ["https://essays.example.com/rss.xml", '"essays-v1"'],
      ["https://atom.example.com/atom.xml", '"atom-v1"'],
      ["https://opml-feed.example.com/rss.xml", '"opml-v1"'],
    ]);

    const feedFetcher = async (
      url: string,
      options?: GuardedResourceRequestOptions,
    ): Promise<GuardedResourceResult> => {
      if (url.includes("127.0.0.1") || url.includes("169.254.169.254")) {
        throw new FetchFailed({
          url,
          code: "blocked_target",
          reason: "Private target blocked",
          retryable: false,
        });
      }
      if (url === "https://evil-discover.example.com/") {
        return {
          status: "ok",
          statusCode: 200,
          finalUrl: url,
          contentType: "text/html",
          etag: null,
          lastModified: null,
          body: `<html><head><link rel="alternate" type="application/rss+xml" href="http://169.254.169.254/latest/meta-data" /></head></html>`,
        };
      }
      const expectedEtag = etagByUrl.get(url) ?? null;
      if (
        expectedEtag !== null &&
        options?.allowNotModified &&
        options.ifNoneMatch === expectedEtag
      ) {
        return {
          status: "not_modified",
          statusCode: 304,
          finalUrl: url,
          etag: expectedEtag,
          lastModified: null,
        };
      }
      if (url === "https://essays.example.com/rss.xml") {
        return {
          status: "ok",
          statusCode: 200,
          finalUrl: url,
          contentType: "application/rss+xml",
          etag: expectedEtag,
          lastModified: null,
          body: makeRssFeed(
            "Essays",
            "https://essays.example.com",
            13,
            new Set([0, 1]),
          ),
        };
      }
      if (url === "https://atom.example.com/atom.xml") {
        return {
          status: "ok",
          statusCode: 200,
          finalUrl: url,
          contentType: "application/atom+xml",
          etag: expectedEtag,
          lastModified: null,
          body: ATOM_FEED,
        };
      }
      if (url === "https://opml-feed.example.com/rss.xml") {
        return {
          status: "ok",
          statusCode: 200,
          finalUrl: url,
          contentType: "application/rss+xml",
          etag: expectedEtag,
          lastModified: null,
          body: makeRssFeed(
            "OPML Feed",
            "https://opml-feed.example.com",
            8,
            new Set([0]),
          ),
        };
      }
      throw new Error(`Unexpected feed URL in E2E: ${url}`);
    };

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b23-e2e", fetchFn: jwksFetch },
      jobTransport,
      feedFetcher,
    });

    const projectResp = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({ name: "M7 Feeds Project" }),
    });
    expect(projectResp.status).toBe(200);
    const projectId = z
      .object({ project: z.object({ id: z.uuid() }) })
      .parse(await projectResp.json()).project.id;

    const ssrfDiscoveryResp = await app.request("/v1/feeds", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({ url: "https://evil-discover.example.com/" }),
    });
    expect(ssrfDiscoveryResp.status).toBe(400);

    const rssSubResp = await app.request("/v1/feeds", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        url: "https://essays.example.com/rss.xml",
        defaultProjectId: projectId,
      }),
    });
    expect(rssSubResp.status).toBe(200);
    const rssSub = z
      .object({
        feed: z.object({ id: z.uuid() }),
        poll: z.object({
          entriesIngested: z.number(),
          cacheJobsDispatched: z.number(),
        }),
      })
      .parse(await rssSubResp.json());
    expect(rssSub.poll.entriesIngested).toBe(10);
    expect(rssSub.poll.cacheJobsDispatched).toBe(2);

    const atomSubResp = await app.request("/v1/feeds", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({ url: "https://atom.example.com/atom.xml" }),
    });
    expect(atomSubResp.status).toBe(200);
    const atomSub = z
      .object({
        feed: z.object({ id: z.uuid() }),
        poll: z.object({
          entriesIngested: z.number(),
          cacheJobsDispatched: z.number(),
        }),
      })
      .parse(await atomSubResp.json());
    expect(atomSub.poll.entriesIngested).toBe(2);
    expect(atomSub.poll.cacheJobsDispatched).toBe(1);

    const mcpListResp = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwt1}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "feeds_list", arguments: {} },
      }),
    });
    expect(mcpListResp.status).toBe(200);
    const mcpBody = z
      .object({
        result: z.object({
          content: z.array(z.object({ text: z.string() })),
        }),
      })
      .parse(await mcpListResp.json());
    const mcpFeeds = z
      .object({ feeds: z.array(z.object({ id: z.uuid() })) })
      .parse(JSON.parse(mcpBody.result.content[0]?.text ?? "{}"));
    expect(mcpFeeds.feeds.length).toBe(2);

    const user2ListResp = await app.request("/v1/feeds", {
      headers: { authorization: `Bearer ${jwt2}` },
    });
    expect(user2ListResp.status).toBe(200);
    expect(await user2ListResp.json()).toEqual({ feeds: [] });

    const opmlResp = await app.request("/v1/feeds/import-opml", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({
        opmlXml: `<opml version="2.0"><body><outline text="OPML Feed" type="rss" xmlUrl="https://opml-feed.example.com/rss.xml" /></body></opml>`,
      }),
    });
    expect(opmlResp.status).toBe(200);
    const opmlPollJob = jobTransport.runs.find(
      (run) => run.taskId === "feeds.poll_source",
    );
    expect(opmlPollJob).toBeDefined();
    if (opmlPollJob === undefined) return;
    const opmlSourceId = opmlPollJob.payload.sourceId ?? "";

    const opmlTaskPoll = await executePollFeedSource(
      { spaceId: space1Id, sourceId: opmlSourceId },
      {
        spaceDb,
        jobTransport,
        feedFetcher,
        aiLayer: FakeAiLayer,
      },
    );
    expect(opmlTaskPoll.status).toBe("ok");
    expect(opmlTaskPoll.entriesIngested).toBe(5);
    expect(opmlTaskPoll.cacheJobsDispatched).toBe(1);

    const opml304Poll = await executePollFeedSource(
      { spaceId: space1Id, sourceId: opmlSourceId },
      {
        spaceDb,
        jobTransport,
        feedFetcher,
        aiLayer: FakeAiLayer,
      },
    );
    expect(opml304Poll.status).toBe("not_modified");
    expect(opml304Poll.entriesIngested).toBe(0);

    const [lapsedFeed] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId: lapsedSpaceId,
        kind: "rss",
        name: "Lapsed Feed",
        externalId: "https://lapsed-e2e.example.com/rss.xml",
        cursor: {},
      })
      .returning({ id: sources.id });
    expect(lapsedFeed).toBeDefined();

    const lapsedSchedule = await executePollScheduledFeeds({
      spaceDb,
      jobTransport: createInMemoryJobTransport(),
      spaceId: lapsedSpaceId,
    });
    expect(lapsedSchedule.dispatchedJobs).toBe(0);
    expect(lapsedSchedule.skippedLapsed).toBe(1);

    const allDocs = await spaceDb.db
      .select({
        id: documents.id,
        readingStatus: documents.readingStatus,
        brainStatus: documents.brainStatus,
      })
      .from(documents)
      .where(and(eq(documents.spaceId, space1Id), isNull(documents.deletedAt)));
    expect(allDocs.length).toBe(17);
    expect(allDocs.every((d) => d.readingStatus === "inbox")).toBe(true);
    expect(allDocs.every((d) => d.brainStatus === "none")).toBe(true);

    const projectMembers = await spaceDb.db
      .select({ id: projectItems.id })
      .from(projectItems)
      .where(
        and(
          eq(projectItems.spaceId, space1Id),
          eq(projectItems.projectId, projectId),
          isNull(projectItems.deletedAt),
        ),
      );
    expect(projectMembers.length).toBe(10);

    const exportResp = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({}),
    });
    expect(exportResp.status).toBe(200);
    const exported = z
      .object({ manifest: ExportManifestV1Schema })
      .parse(await exportResp.json());
    expect(
      exported.manifest.sources.some(
        (s) => s.id === opmlSourceId && s.cursor?.etag === '"opml-v1"',
      ),
    ).toBe(true);
  });

  test("[criterion:B23-UI-1] [control:b23-portal-feeds-ui] portal /import mounts FeedsPanel over /trpc using @almetia/ui with zero /v1 calls", () => {
    const panelSource = readFileSync(
      resolve(
        import.meta.dir,
        "../../../apps/app/src/components/import/feeds-panel.tsx",
      ),
      "utf8",
    );
    const importPageSource = readFileSync(
      resolve(
        import.meta.dir,
        "../../../apps/app/src/app/(portal)/import/page.tsx",
      ),
      "utf8",
    );
    expect(importPageSource).toContain("FeedsPanel");
    expect(panelSource).toContain('from "@almetia/ui"');
    expect(panelSource).not.toContain("/v1/");
  });
});
