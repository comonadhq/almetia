import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  bootSpaceDb,
  captureUploads,
  documents,
  documentSnapshots,
  projects,
  type SpaceDb,
  sources,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { FakeAiLayer } from "@almetia/domain-ai";
import {
  type GuardedResourceRequestOptions,
  type GuardedResourceResult,
  materializeFeedEntryDocumentInTx,
} from "@almetia/domain-ingestion";
import { createInMemoryJobTransport, type JobTransport } from "@almetia/jobs";
import { projectMarkdownToReaderText } from "@almetia/schemas";
import { and, eq, isNull } from "drizzle-orm";
import { executeCaptureReplay } from "./captures";
import { executePollFeedSource, executePollScheduledFeeds } from "./feeds";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const ACTIVE_USER = "b2322222-2222-4222-8222-222222222222";
const LAPSED_USER = "b2333333-3333-4333-8333-333333333333";

const EIGHT_ENTRIES_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>OPML Poller Feed</title>
    <link>https://poller.example.com/</link>
    ${Array.from(
      { length: 8 },
      (_, idx) => `
    <item>
      <title>OPML Post ${idx + 1}</title>
      <link>https://poller.example.com/posts/${idx + 1}</link>
      <guid>opml-post-${idx + 1}</guid>
      <description>Short summary ${idx + 1}</description>
    </item>`,
    ).join("\n")}
  </channel>
</rss>`;

describe("B23 Trigger.dev feed polling and rss/opml capture replay", () => {
  let spaceDb: SpaceDb;
  let activeSpaceId = "";
  let lapsedSpaceId = "";

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    await spaceDb.client`
      delete from auth.users where id in (${ACTIVE_USER}, ${LAPSED_USER})
    `;
    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${ACTIVE_USER}, 'b23-active-task@almetia.test'),
        (${LAPSED_USER}, 'b23-lapsed-task@almetia.test')
    `;
    const activeRows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, ACTIVE_USER));
    const lapsedRows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, LAPSED_USER));
    if (activeRows[0] === undefined || lapsedRows[0] === undefined) {
      throw new Error("Expected Spaces for B23 task test users");
    }
    activeSpaceId = activeRows[0].id;
    lapsedSpaceId = lapsedRows[0].id;

    await spaceDb.client`
      update public.spaces
      set plan = 'lapsed', trial_ends_at = now() - interval '2 days'
      where id = ${lapsedSpaceId}
    `;
  });

  afterAll(async () => {
    await spaceDb.client`
      delete from auth.users where id in (${ACTIVE_USER}, ${LAPSED_USER})
    `;
    await spaceDb.close();
  });

  test("enforces 5-entry OPML backfill cap, honors HTTP 304, and skips lapsed Spaces cleanly", async () => {
    const [activeSource] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId: activeSpaceId,
        kind: "rss",
        name: "OPML Poller Feed",
        externalId: "https://poller.example.com/rss.xml",
        cursor: { initialBackfillLimit: 5 },
      })
      .returning({ id: sources.id });
    const [lapsedSource] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId: lapsedSpaceId,
        kind: "rss",
        name: "Lapsed Space Feed",
        externalId: "https://lapsed.example.com/rss.xml",
        cursor: { initialBackfillLimit: 5 },
      })
      .returning({ id: sources.id });
    if (activeSource === undefined || lapsedSource === undefined) {
      throw new Error("Expected inserted RSS sources");
    }

    const transport = createInMemoryJobTransport();
    const seenIfNoneMatch: (string | null | undefined)[] = [];
    const feedFetcher = async (
      url: string,
      options?: GuardedResourceRequestOptions,
    ): Promise<GuardedResourceResult> => {
      seenIfNoneMatch.push(options?.ifNoneMatch);
      if (options?.ifNoneMatch === '"poller-etag-1"') {
        return {
          status: "not_modified",
          statusCode: 304,
          finalUrl: url,
          etag: '"poller-etag-1"',
          lastModified: null,
        };
      }
      return {
        status: "ok",
        statusCode: 200,
        finalUrl: url,
        contentType: "application/rss+xml",
        etag: '"poller-etag-1"',
        lastModified: null,
        body: EIGHT_ENTRIES_RSS,
      };
    };

    const firstPoll = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: activeSource.id },
      {
        spaceDb,
        jobTransport: transport,
        feedFetcher,
        aiLayer: FakeAiLayer,
      },
    );
    expect(firstPoll.status).toBe("ok");
    expect(firstPoll.entriesFound).toBe(8);
    expect(firstPoll.entriesIngested).toBe(5);
    expect(firstPoll.cacheJobsDispatched).toBe(5);

    const secondPoll = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: activeSource.id },
      {
        spaceDb,
        jobTransport: transport,
        feedFetcher,
        aiLayer: FakeAiLayer,
      },
    );
    expect(secondPoll.status).toBe("not_modified");
    expect(secondPoll.entriesIngested).toBe(0);
    expect(seenIfNoneMatch).toEqual([null, '"poller-etag-1"']);

    const lapsedPoll = await executePollFeedSource(
      { spaceId: lapsedSpaceId, sourceId: lapsedSource.id },
      {
        spaceDb,
        jobTransport: transport,
        feedFetcher: async () => {
          throw new Error("Should not fetch network for lapsed Space");
        },
        aiLayer: FakeAiLayer,
      },
    );
    expect(lapsedPoll.status).toBe("skipped_lapsed");

    const scheduleTransport = createInMemoryJobTransport();
    const activeSchedule = await executePollScheduledFeeds({
      spaceDb,
      jobTransport: scheduleTransport,
      spaceId: activeSpaceId,
    });
    expect(activeSchedule.dispatchedJobs).toBe(1);
    expect(activeSchedule.skippedLapsed).toBe(0);

    const lapsedSchedule = await executePollScheduledFeeds({
      spaceDb,
      jobTransport: scheduleTransport,
      spaceId: lapsedSpaceId,
    });
    expect(lapsedSchedule.dispatchedJobs).toBe(0);
    expect(lapsedSchedule.skippedLapsed).toBe(1);
  });

  test("preserves 5-entry initial backfill cap when the first OPML poll fails transiently", async () => {
    const [retrySource] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId: activeSpaceId,
        kind: "rss",
        name: "Transient Fail OPML Feed",
        externalId: "https://transient-fail.example.com/rss.xml",
        cursor: { initialBackfillLimit: 5 },
      })
      .returning({ id: sources.id });
    if (retrySource === undefined) throw new Error("Expected retrySource");

    const transport = createInMemoryJobTransport();
    const failedFirst = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: retrySource.id },
      {
        spaceDb,
        jobTransport: transport,
        feedFetcher: async () => {
          throw new Error("HTTP 503 temporary outage");
        },
        aiLayer: FakeAiLayer,
      },
    );
    expect(failedFirst.status).toBe("error");

    const recoveredSecond = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: retrySource.id },
      {
        spaceDb,
        jobTransport: transport,
        feedFetcher: async (url) => ({
          status: "ok",
          statusCode: 200,
          finalUrl: url,
          contentType: "application/rss+xml",
          etag: '"recovered-v1"',
          lastModified: null,
          body: EIGHT_ENTRIES_RSS.replaceAll(
            "https://poller.example.com",
            "https://transient-fail.example.com",
          ).replaceAll("opml-post-", "retry-post-"),
        }),
        aiLayer: FakeAiLayer,
      },
    );
    expect(recoveredSecond.status).toBe("ok");
    expect(recoveredSecond.entriesIngested).toBe(5);

    const repeatThird = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: retrySource.id },
      {
        spaceDb,
        jobTransport: transport,
        feedFetcher: async (url) => ({
          status: "ok",
          statusCode: 200,
          finalUrl: url,
          contentType: "application/rss+xml",
          etag: '"recovered-v2"',
          lastModified: null,
          body: EIGHT_ENTRIES_RSS.replaceAll(
            "https://poller.example.com",
            "https://transient-fail.example.com",
          ).replaceAll("opml-post-", "retry-post-"),
        }),
        aiLayer: FakeAiLayer,
      },
    );
    expect(repeatThird.status).toBe("ok");
    expect(repeatThird.entriesIngested).toBe(0);
  });

  test("retains overflow entries beyond 50 per poll without advancing validators prematurely", async () => {
    const [burstSource] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId: activeSpaceId,
        kind: "rss",
        name: "Burst Feed",
        externalId: "https://burst.example.com/rss.xml",
        lastSyncedAt: new Date("2026-12-01T00:00:00Z"),
        cursor: {
          etag: '"burst-v1"',
          backfillCompleted: true,
          lastPolledAt: "2026-12-01T00:00:00.000Z",
        },
      })
      .returning({ id: sources.id });
    if (burstSource === undefined) throw new Error("Expected burstSource");

    const fiftyFiveRss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>Burst Feed</title>
    <link>https://burst.example.com/</link>
    ${Array.from(
      { length: 55 },
      (_, idx) => `
    <item>
      <title>Burst Post ${idx + 1}</title>
      <link>https://burst.example.com/posts/${idx + 1}</link>
      <guid>burst-post-${idx + 1}</guid>
      <content:encoded><![CDATA[<p>${Array.from({ length: 85 }, (__, w) => `w${w}`).join(" ")}</p>]]></content:encoded>
    </item>`,
    ).join("\n")}
  </channel>
</rss>`;

    const transport = createInMemoryJobTransport();
    const seenIfNoneMatch: (string | null | undefined)[] = [];
    const feedFetcher = async (
      url: string,
      options?: GuardedResourceRequestOptions,
    ): Promise<GuardedResourceResult> => {
      seenIfNoneMatch.push(options?.ifNoneMatch);
      if (options?.ifNoneMatch === '"burst-v2"') {
        return {
          status: "not_modified",
          statusCode: 304,
          finalUrl: url,
          etag: '"burst-v2"',
          lastModified: null,
        };
      }
      return {
        status: "ok",
        statusCode: 200,
        finalUrl: url,
        contentType: "application/rss+xml",
        etag: '"burst-v2"',
        lastModified: null,
        body: fiftyFiveRss,
      };
    };

    const poll1 = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: burstSource.id },
      { spaceDb, jobTransport: transport, feedFetcher, aiLayer: FakeAiLayer },
    );
    expect(poll1.status).toBe("ok");
    expect(poll1.entriesIngested).toBe(50);

    const poll2 = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: burstSource.id },
      { spaceDb, jobTransport: transport, feedFetcher, aiLayer: FakeAiLayer },
    );
    expect(poll2.status).toBe("ok");
    expect(poll2.entriesIngested).toBe(5);

    const poll3 = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: burstSource.id },
      { spaceDb, jobTransport: transport, feedFetcher, aiLayer: FakeAiLayer },
    );
    expect(poll3.status).toBe("not_modified");
    expect(seenIfNoneMatch).toEqual(['"burst-v1"', '"burst-v1"', '"burst-v2"']);
  });

  test("resolves concurrent canonical-URL insert conflicts without failing the feed batch", async () => {
    const [raceSource] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId: activeSpaceId,
        kind: "rss",
        name: "Race Feed",
        externalId: "https://race-feed.example.com/rss.xml",
        cursor: {},
      })
      .returning({ id: sources.id });
    if (raceSource === undefined) throw new Error("Expected raceSource");

    const sharedUrl = "https://shared-race.example.com/article-conflict";
    let notifyTx1Inserted: (() => void) | undefined;
    const tx1Inserted = new Promise<void>((resolve) => {
      notifyTx1Inserted = resolve;
    });
    let releaseTx1: (() => void) | undefined;
    const tx1CanCommit = new Promise<void>((resolve) => {
      releaseTx1 = resolve;
    });

    const tx1Promise = withSpaceTransaction(
      spaceDb,
      { userId: ACTIVE_USER, role: "authenticated" },
      async (tx) => {
        const [inserted] = await tx
          .insert(documents)
          .values({
            spaceId: activeSpaceId,
            kind: "web",
            title: "Winner From Concurrent Feed",
            canonicalUrl: sharedUrl,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
          })
          .returning({ id: documents.id });
        notifyTx1Inserted?.();
        await tx1CanCommit;
        if (inserted === undefined) throw new Error("Expected inserted doc");
        return inserted.id;
      },
    );

    await tx1Inserted;

    const tx2Promise = withSpaceTransaction(
      spaceDb,
      { userId: ACTIVE_USER, role: "authenticated" },
      async (tx) =>
        materializeFeedEntryDocumentInTx(tx, {
          spaceId: activeSpaceId,
          sourceId: raceSource.id,
          feedUrl: "https://race-feed.example.com/rss.xml",
          entry: {
            entryKey: "race-entry-1",
            title: "Second Feed Duplicate",
            url: sharedUrl,
            author: "Ada",
            publishedAt: null,
            markdownBody: "Body text.",
            wordCount: 2,
            needsFullFetch: false,
          },
          activeProjectId: null,
        }),
    );

    await new Promise((resolve) => setTimeout(resolve, 60));
    releaseTx1?.();

    const [winnerDocId, materialized] = await Promise.all([
      tx1Promise,
      tx2Promise,
    ]);
    expect(materialized.kind).toBe("matched");
    expect(materialized.documentId).toBe(winnerDocId);
    expect(materialized.shouldQueueCache).toBe(false);
  });

  test("preserves backfill exclusions for feeds with more than 500 historical entries", async () => {
    const [largeSource] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId: activeSpaceId,
        kind: "rss",
        name: "Large Archive Feed",
        externalId: "https://large-archive.example.com/rss.xml",
        cursor: { initialBackfillLimit: 5 },
      })
      .returning({ id: sources.id });
    if (largeSource === undefined) throw new Error("Expected largeSource");

    const buildArchiveRss = (
      includeNewest: boolean,
    ) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Large Archive Feed</title>
    <link>https://large-archive.example.com/</link>
    ${
      includeNewest
        ? `<item>
      <title>Brand New Post 601</title>
      <link>https://large-archive.example.com/posts/601</link>
      <guid>archive-post-601</guid>
      <description>Short summary 601</description>
    </item>`
        : ""
    }
    ${Array.from(
      { length: 600 },
      (_, idx) => `<item>
      <title>Archive Post ${idx + 1}</title>
      <link>https://large-archive.example.com/posts/${idx + 1}</link>
      <guid>archive-post-${idx + 1}</guid>
      <description>Short summary ${idx + 1}</description>
    </item>`,
    ).join("\n")}
  </channel>
</rss>`;

    let includeNewest = false;
    let etag = '"archive-v1"';
    const transport = createInMemoryJobTransport();
    const feedFetcher = async (
      url: string,
    ): Promise<GuardedResourceResult> => ({
      status: "ok",
      statusCode: 200,
      finalUrl: url,
      contentType: "application/rss+xml",
      etag,
      lastModified: null,
      body: buildArchiveRss(includeNewest),
    });

    const firstPoll = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: largeSource.id },
      { spaceDb, jobTransport: transport, feedFetcher, aiLayer: FakeAiLayer },
    );
    expect(firstPoll.status).toBe("ok");
    expect(firstPoll.entriesFound).toBe(600);
    expect(firstPoll.entriesIngested).toBe(5);

    includeNewest = true;
    etag = '"archive-v2"';
    const secondPoll = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: largeSource.id },
      { spaceDb, jobTransport: transport, feedFetcher, aiLayer: FakeAiLayer },
    );
    expect(secondPoll.status).toBe("ok");
    expect(secondPoll.entriesIngested).toBe(1);
    expect(secondPoll.entriesDuplicate).toBe(600);
  });

  test("selects newest entries first during initial backfill for oldest-first feeds", async () => {
    const [ascSource] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId: activeSpaceId,
        kind: "rss",
        name: "Ascending Feed",
        externalId: "https://ascending.example.com/rss.xml",
        cursor: { initialBackfillLimit: 5 },
      })
      .returning({ id: sources.id });
    if (ascSource === undefined) throw new Error("Expected ascSource");

    const ascXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Ascending Feed</title>
    <link>https://ascending.example.com/</link>
    ${Array.from({ length: 15 }, (_, idx) => {
      const day = String(idx + 1).padStart(2, "0");
      return `<item>
      <title>Chrono Post ${idx + 1}</title>
      <link>https://ascending.example.com/posts/${idx + 1}</link>
      <guid>chrono-${idx + 1}</guid>
      <pubDate>${new Date(`2026-11-${day}T12:00:00Z`).toUTCString()}</pubDate>
      <description>Summary ${idx + 1}</description>
    </item>`;
    }).join("\n")}
  </channel>
</rss>`;

    const transport = createInMemoryJobTransport();
    const feedFetcher = async (
      url: string,
    ): Promise<GuardedResourceResult> => ({
      status: "ok",
      statusCode: 200,
      finalUrl: url,
      contentType: "application/rss+xml",
      etag: null,
      lastModified: null,
      body: ascXml,
    });

    const firstPoll = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: ascSource.id },
      { spaceDb, jobTransport: transport, feedFetcher, aiLayer: FakeAiLayer },
    );
    expect(firstPoll.status).toBe("ok");
    expect(firstPoll.entriesIngested).toBe(5);

    const ingestedDocs = await spaceDb.db
      .select({ title: documents.title })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, activeSpaceId),
          eq(documents.sourceId, ascSource.id),
        ),
      );
    const titles = ingestedDocs.map((row) => row.title).sort();
    expect(titles).toEqual([
      "Chrono Post 11",
      "Chrono Post 12",
      "Chrono Post 13",
      "Chrono Post 14",
      "Chrono Post 15",
    ]);

    const secondPoll = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: ascSource.id },
      { spaceDb, jobTransport: transport, feedFetcher, aiLayer: FakeAiLayer },
    );
    expect(secondPoll.entriesIngested).toBe(0);
    expect(secondPoll.entriesDuplicate).toBe(15);
  });

  test("aborts ingestion and cache dispatch when the subscription is deleted during fetch", async () => {
    const [doomedSource] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId: activeSpaceId,
        kind: "rss",
        name: "Unsubscribed Mid-Fetch Feed",
        externalId: "https://unsub-race.example.com/rss.xml",
        cursor: {},
      })
      .returning({ id: sources.id });
    if (doomedSource === undefined) throw new Error("Expected doomedSource");

    const transport = createInMemoryJobTransport();
    const feedFetcher = async (url: string): Promise<GuardedResourceResult> => {
      await spaceDb.db
        .update(sources)
        .set({ deletedAt: new Date() })
        .where(eq(sources.id, doomedSource.id));
      return {
        status: "ok",
        statusCode: 200,
        finalUrl: url,
        contentType: "application/rss+xml",
        etag: '"doomed-v1"',
        lastModified: null,
        body: `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Unsubscribed Mid-Fetch Feed</title>
    <link>https://unsub-race.example.com/</link>
    <item>
      <title>Post After Unsubscribe</title>
      <link>https://unsub-race.example.com/posts/1</link>
      <guid>unsub-post-1</guid>
      <description>Short summary needing cache</description>
    </item>
  </channel>
</rss>`,
      };
    };

    const outcome = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: doomedSource.id },
      { spaceDb, jobTransport: transport, feedFetcher, aiLayer: FakeAiLayer },
    );
    expect(outcome.status).toBe("error");
    expect(outcome.error).toBe("feed_not_found");
    expect(outcome.entriesIngested).toBe(0);
    expect(outcome.cacheJobsDispatched).toBe(0);
    expect(transport.runs).toHaveLength(0);

    const createdDocs = await spaceDb.db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, activeSpaceId),
          eq(documents.sourceId, doomedSource.id),
        ),
      );
    expect(createdDocs).toHaveLength(0);

    const createdCaptures = await spaceDb.client<{ readonly count: number }[]>`
      select count(*)::int as count
      from public.capture_events
      where space_id = ${activeSpaceId}::uuid
        and provider = 'rss'
        and payload->>'sourceId' = ${doomedSource.id}
    `;
    expect(createdCaptures[0]?.count ?? 0).toBe(0);
  });

  test("sanitizes oversized remote ETag and siteUrl without dropping backfill exclusions or project routing", async () => {
    const [proj] = await spaceDb.db
      .insert(projects)
      .values({
        spaceId: activeSpaceId,
        name: "Oversized Metadata Routing Project",
      })
      .returning({ id: projects.id });
    if (proj === undefined) throw new Error("Expected routing project");

    const [oversizedSource] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId: activeSpaceId,
        kind: "rss",
        name: "Oversized Metadata Feed",
        externalId: "https://oversized-meta.example.com/rss.xml",
        cursor: {
          initialBackfillLimit: 5,
          defaultProjectId: proj.id,
        },
      })
      .returning({ id: sources.id });
    if (oversizedSource === undefined) {
      throw new Error("Expected oversizedSource");
    }

    const oversizedSiteUrl = `https://oversized-meta.example.com/${"x".repeat(2200)}`;
    const oversizedEtag = `"${"e".repeat(600)}"`;
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Oversized Metadata Feed</title>
    <link>${oversizedSiteUrl}</link>
    ${Array.from(
      { length: 8 },
      (_, idx) => `<item>
      <title>Meta Post ${idx + 1}</title>
      <link>https://oversized-meta.example.com/posts/${idx + 1}</link>
      <guid>meta-post-${idx + 1}</guid>
      <description>Summary ${idx + 1}</description>
    </item>`,
    ).join("\n")}
  </channel>
</rss>`;

    const transport = createInMemoryJobTransport();
    const feedFetcher = async (
      url: string,
    ): Promise<GuardedResourceResult> => ({
      status: "ok",
      statusCode: 200,
      finalUrl: url,
      contentType: "application/rss+xml",
      etag: oversizedEtag,
      lastModified: "x".repeat(200),
      body: xml,
    });

    const firstPoll = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: oversizedSource.id },
      { spaceDb, jobTransport: transport, feedFetcher, aiLayer: FakeAiLayer },
    );
    expect(firstPoll.status).toBe("ok");
    expect(firstPoll.entriesIngested).toBe(5);

    const secondPoll = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: oversizedSource.id },
      { spaceDb, jobTransport: transport, feedFetcher, aiLayer: FakeAiLayer },
    );
    expect(secondPoll.status).toBe("ok");
    expect(secondPoll.entriesIngested).toBe(0);
    expect(secondPoll.entriesDuplicate).toBe(8);

    const [afterSource] = await spaceDb.db
      .select({ cursor: sources.cursor })
      .from(sources)
      .where(eq(sources.id, oversizedSource.id));
    expect(afterSource?.cursor.etag).toBeNull();
    expect(afterSource?.cursor.lastModified).toBeNull();
    expect(afterSource?.cursor.siteUrl).toBeNull();
    expect(afterSource?.cursor.defaultProjectId).toBe(proj.id);
  });

  test("rechecks initialization against the locked live cursor during overlapping initial polls", async () => {
    const [overlapSource] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId: activeSpaceId,
        kind: "rss",
        name: "Overlapping Init Feed",
        externalId: "https://overlap-init.example.com/rss.xml",
        cursor: { initialBackfillLimit: 5 },
      })
      .returning({ id: sources.id });
    if (overlapSource === undefined) throw new Error("Expected overlapSource");

    const buildRangeRss = (from: number, to: number) => {
      const items: string[] = [];
      for (let num = from; num >= to; num -= 1) {
        const day = String(num).padStart(2, "0");
        items.push(`<item>
          <title>Overlap Post ${num}</title>
          <link>https://overlap-init.example.com/posts/${num}</link>
          <guid>overlap-post-${num}</guid>
          <pubDate>${new Date(`2026-11-${day}T12:00:00Z`).toUTCString()}</pubDate>
          <description>Summary ${num}</description>
        </item>`);
      }
      return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Overlapping Init Feed</title>
    <link>https://overlap-init.example.com/</link>
    ${items.join("\n")}
  </channel>
</rss>`;
    };

    let notifyPollBFetchStarted: (() => void) | undefined;
    const pollBFetchStarted = new Promise<void>((resolve) => {
      notifyPollBFetchStarted = resolve;
    });
    let releasePollBFetch: (() => void) | undefined;
    const pollBFetchCanFinish = new Promise<void>((resolve) => {
      releasePollBFetch = resolve;
    });

    const transport = createInMemoryJobTransport();

    const pollBPromise = executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: overlapSource.id },
      {
        spaceDb,
        jobTransport: transport,
        aiLayer: FakeAiLayer,
        feedFetcher: async (url: string): Promise<GuardedResourceResult> => {
          notifyPollBFetchStarted?.();
          await pollBFetchCanFinish;
          return {
            status: "ok",
            statusCode: 200,
            finalUrl: url,
            contentType: "application/rss+xml",
            etag: null,
            lastModified: null,
            body: buildRangeRss(8, 1),
          };
        },
      },
    );

    await pollBFetchStarted;

    const pollA = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: overlapSource.id },
      {
        spaceDb,
        jobTransport: transport,
        aiLayer: FakeAiLayer,
        feedFetcher: async (url: string): Promise<GuardedResourceResult> => ({
          status: "ok",
          statusCode: 200,
          finalUrl: url,
          contentType: "application/rss+xml",
          etag: null,
          lastModified: null,
          body: buildRangeRss(10, 1),
        }),
      },
    );
    expect(pollA.status).toBe("ok");
    expect(pollA.entriesIngested).toBe(5);

    releasePollBFetch?.();
    const pollB = await pollBPromise;
    expect(pollB.status).toBe("ok");
    expect(pollB.entriesIngested).toBe(0);

    const ingestedDocs = await spaceDb.db
      .select({ title: documents.title })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, activeSpaceId),
          eq(documents.sourceId, overlapSource.id),
        ),
      );
    expect(ingestedDocs).toHaveLength(5);

    const pollC = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: overlapSource.id },
      {
        spaceDb,
        jobTransport: transport,
        aiLayer: FakeAiLayer,
        feedFetcher: async (url: string): Promise<GuardedResourceResult> => ({
          status: "ok",
          statusCode: 200,
          finalUrl: url,
          contentType: "application/rss+xml",
          etag: null,
          lastModified: null,
          body: buildRangeRss(10, 1),
        }),
      },
    );
    expect(pollC.status).toBe("ok");
    expect(pollC.entriesIngested).toBe(0);
    expect(pollC.entriesDuplicate).toBe(10);
  });

  test("retains and recovers more than 200 pending cache jobs across polls without loss", async () => {
    const [queueSource] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId: activeSpaceId,
        kind: "rss",
        name: "Large Pending Cache Queue Feed",
        externalId: "https://cache-queue-250.example.com/rss.xml",
        cursor: { backfillCompleted: true },
        lastSyncedAt: new Date("2026-12-01T00:00:00Z"),
      })
      .returning({ id: sources.id });
    if (queueSource === undefined) throw new Error("Expected queueSource");

    const xml220 = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Large Pending Cache Queue Feed</title>
    <link>https://cache-queue-250.example.com/</link>
    ${Array.from(
      { length: 220 },
      (_, idx) => `<item>
      <title>Queue Post ${idx + 1}</title>
      <link>https://cache-queue-250.example.com/posts/${idx + 1}</link>
      <guid>queue-post-${idx + 1}</guid>
      <description>Short summary ${idx + 1}</description>
    </item>`,
    ).join("\n")}
  </channel>
</rss>`;

    let failDispatch = true;
    const dispatchedIds: string[] = [];
    const flakyTransport: JobTransport = {
      async trigger({ taskId, payload }) {
        if (taskId === "document.cache_url") {
          if (failDispatch) {
            throw new Error("Queue outage");
          }
          if (typeof payload.documentId === "string") {
            dispatchedIds.push(payload.documentId);
          }
        }
        return { runId: `q_${dispatchedIds.length}` };
      },
    };

    const feedFetcher = async (
      url: string,
      options?: GuardedResourceRequestOptions,
    ): Promise<GuardedResourceResult> => {
      if (options?.allowNotModified && options.ifNoneMatch === '"q-220"') {
        return {
          status: "not_modified",
          statusCode: 304,
          finalUrl: url,
          etag: '"q-220"',
          lastModified: null,
        };
      }
      return {
        status: "ok",
        statusCode: 200,
        finalUrl: url,
        contentType: "application/rss+xml",
        etag: '"q-220"',
        lastModified: null,
        body: xml220,
      };
    };

    let totalIngested = 0;
    for (let round = 0; round < 5; round += 1) {
      const res = await executePollFeedSource(
        { spaceId: activeSpaceId, sourceId: queueSource.id },
        {
          spaceDb,
          jobTransport: flakyTransport,
          feedFetcher,
          aiLayer: FakeAiLayer,
        },
      );
      expect(res.status).toBe("ok");
      expect(res.cacheJobsDispatched).toBe(0);
      totalIngested += res.entriesIngested;
    }
    expect(totalIngested).toBe(220);

    failDispatch = false;
    const recover = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: queueSource.id },
      {
        spaceDb,
        jobTransport: flakyTransport,
        feedFetcher,
        aiLayer: FakeAiLayer,
      },
    );
    expect(recover.status).toBe("not_modified");
    expect(recover.cacheJobsDispatched).toBe(220);
    expect(new Set(dispatchedIds).size).toBe(220);

    const afterRecover = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: queueSource.id },
      {
        spaceDb,
        jobTransport: flakyTransport,
        feedFetcher,
        aiLayer: FakeAiLayer,
      },
    );
    expect(afterRecover.status).toBe("not_modified");
    expect(afterRecover.cacheJobsDispatched).toBe(0);
  });

  test("replays rss and opml Capture Events cleanly", async () => {
    const [rssSource] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId: activeSpaceId,
        kind: "rss",
        name: "Replay Source",
        externalId: "https://replay.example.com/rss.xml",
        cursor: {},
      })
      .returning({ id: sources.id });
    if (rssSource === undefined) throw new Error("Expected replay source");

    const rssClaim = "11111111-2222-4333-8444-555555555555";
    const [rssEvent] = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.capture_events (
        space_id,
        provider,
        idempotency_key,
        payload_digest,
        state,
        claim_token,
        lease_expires_at,
        payload
      ) values (
        ${activeSpaceId}::uuid,
        'rss',
        'rss:replay-test-1',
        'digest-rss-replay-1',
        'processing',
        ${rssClaim}::uuid,
        now() + interval '5 minutes',
        ${JSON.stringify({
          sourceId: rssSource.id,
          feedUrl: "https://replay.example.com/rss.xml",
          entryKey: "replay-entry-1",
          title: "Replayed RSS Entry",
          url: "https://replay.example.com/posts/1",
          author: "Ada",
          publishedAt: null,
          markdownBody: "Replayed RSS body text.",
          wordCount: 4,
          needsFullFetch: false,
          defaultProjectId: null,
        })}::jsonb
      )
      returning id::text as id
    `;
    if (rssEvent === undefined) throw new Error("Expected RSS capture event");

    const rssOutcome = await executeCaptureReplay(
      {
        spaceId: activeSpaceId,
        captureEventId: rssEvent.id,
        claimToken: rssClaim,
      },
      { spaceDb, aiLayer: FakeAiLayer },
    );
    expect(rssOutcome.outcome).toBe("completed");

    const createdDocs = await spaceDb.db
      .select({ id: documents.id, title: documents.title })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, activeSpaceId),
          eq(documents.sourceId, rssSource.id),
          isNull(documents.deletedAt),
        ),
      );
    expect(createdDocs.length).toBe(1);
    expect(createdDocs[0]?.title).toBe("Replayed RSS Entry");

    const opmlClaim = "22222222-3333-4444-8555-666666666666";
    const [opmlEvent] = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.capture_events (
        space_id,
        provider,
        idempotency_key,
        payload_digest,
        state,
        claim_token,
        lease_expires_at,
        payload
      ) values (
        ${activeSpaceId}::uuid,
        'opml',
        'opml:replay-test-1',
        'digest-opml-replay-1',
        'processing',
        ${opmlClaim}::uuid,
        now() + interval '5 minutes',
        ${JSON.stringify({
          opmlXml: `<opml version="2.0"><body><outline text="Replayed OPML Feed" type="rss" xmlUrl="https://replayed-opml.example.com/feed.xml" /></body></opml>`,
          defaultProjectId: null,
        })}::jsonb
      )
      returning id::text as id
    `;
    if (opmlEvent === undefined) throw new Error("Expected OPML capture event");

    const replayTransport = createInMemoryJobTransport();
    const opmlOutcome = await executeCaptureReplay(
      {
        spaceId: activeSpaceId,
        captureEventId: opmlEvent.id,
        claimToken: opmlClaim,
      },
      { spaceDb, aiLayer: FakeAiLayer, jobTransport: replayTransport },
    );
    expect(opmlOutcome.outcome).toBe("completed");
    expect(
      replayTransport.runs.filter((run) => run.taskId === "feeds.poll_source")
        .length,
    ).toBe(1);

    const oversizedOpml = `<?xml version="1.0"?><opml version="2.0"><body><!--${"z".repeat(5 * 1024 * 1024 + 128)}--><outline text="Big" xmlUrl="https://big-replay.example.com/rss.xml"/></body></opml>`;
    const [oversizedUpload] = await spaceDb.db
      .insert(captureUploads)
      .values({
        spaceId: activeSpaceId,
        provider: "opml",
        filename: "big.opml",
        contentType: "text/xml",
        byteSize: Buffer.byteLength(oversizedOpml, "utf8"),
        sha256: "b".repeat(64),
        contentText: oversizedOpml,
      })
      .returning({ id: captureUploads.id });
    if (oversizedUpload === undefined) {
      throw new Error("Expected oversizedUpload");
    }
    const bigClaim = "33333333-4444-4555-8666-777777777777";
    const [bigOpmlEvent] = await spaceDb.client<{ readonly id: string }[]>`
      insert into public.capture_events (
        space_id,
        provider,
        idempotency_key,
        payload_digest,
        state,
        claim_token,
        lease_expires_at,
        upload_id,
        payload
      ) values (
        ${activeSpaceId}::uuid,
        'opml',
        'opml:replay-oversized-1',
        'digest-opml-oversized-1',
        'processing',
        ${bigClaim}::uuid,
        now() + interval '5 minutes',
        ${oversizedUpload.id}::uuid,
        ${JSON.stringify({ uploadId: oversizedUpload.id })}::jsonb
      )
      returning id::text as id
    `;
    if (bigOpmlEvent === undefined) throw new Error("Expected bigOpmlEvent");
    const bigReplay = await executeCaptureReplay(
      {
        spaceId: activeSpaceId,
        captureEventId: bigOpmlEvent.id,
        claimToken: bigClaim,
      },
      { spaceDb, aiLayer: FakeAiLayer, jobTransport: replayTransport },
    );
    expect(bigReplay.outcome).toBe("failed");
    if (bigReplay.outcome === "failed") {
      expect(bigReplay.errorCode).toBe("opml_payload_too_large");
    }
  });

  test("recovers unconfirmed document.rehost_media dispatches on subsequent 304 and 200 feed polls after a queue outage", async () => {
    const [rehostSource] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId: activeSpaceId,
        kind: "rss",
        name: "Rehost Recovery Feed",
        externalId: "https://rehost-recover.example.com/rss.xml",
      })
      .returning({ id: sources.id });
    if (rehostSource === undefined) throw new Error("Expected rehostSource");

    const longWords = Array.from({ length: 90 }, (_, i) => `word${i}`).join(
      " ",
    );
    const feedXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>Rehost Recovery Feed</title>
    <link>https://rehost-recover.example.com/</link>
    <item>
      <title>Visual Essay</title>
      <link>https://rehost-recover.example.com/posts/visual-1</link>
      <guid>rehost-recover-post-1</guid>
      <content:encoded><![CDATA[<p><img src="https://cdn.example/rehost-recover.png" alt="Hero" /></p><p>${longWords}</p>]]></content:encoded>
    </item>
  </channel>
</rss>`;

    let failRehostDispatch = true;
    let rehostAttempts = 0;
    let rehostSuccesses = 0;
    const flakyTransport: JobTransport = {
      async trigger({ taskId }) {
        if (taskId === "document.rehost_media") {
          rehostAttempts += 1;
          if (failRehostDispatch) {
            throw new Error("HTTP 503 queue outage");
          }
          rehostSuccesses += 1;
        }
        return { runId: `rh_${rehostAttempts}` };
      },
    };

    const okFetcher = async (url: string): Promise<GuardedResourceResult> => ({
      status: "ok",
      statusCode: 200,
      finalUrl: url,
      contentType: "application/rss+xml",
      etag: '"rh-v1"',
      lastModified: null,
      body: feedXml,
    });
    const notModifiedFetcher = async (
      url: string,
    ): Promise<GuardedResourceResult> => ({
      status: "not_modified",
      statusCode: 304,
      finalUrl: url,
      etag: '"rh-v1"',
      lastModified: null,
    });

    const poll1 = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: rehostSource.id },
      {
        spaceDb,
        jobTransport: flakyTransport,
        feedFetcher: okFetcher,
        aiLayer: FakeAiLayer,
      },
    );
    expect(poll1.status).toBe("ok");
    expect(poll1.entriesIngested).toBe(1);
    expect(rehostAttempts).toBe(1);
    expect(rehostSuccesses).toBe(0);

    const poll2 = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: rehostSource.id },
      {
        spaceDb,
        jobTransport: flakyTransport,
        feedFetcher: notModifiedFetcher,
        aiLayer: FakeAiLayer,
      },
    );
    expect(poll2.status).toBe("not_modified");
    expect(rehostAttempts).toBe(2);
    expect(rehostSuccesses).toBe(0);

    failRehostDispatch = false;
    const poll3 = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: rehostSource.id },
      {
        spaceDb,
        jobTransport: flakyTransport,
        feedFetcher: okFetcher,
        aiLayer: FakeAiLayer,
      },
    );
    expect(poll3.status).toBe("ok");
    expect(poll3.entriesIngested).toBe(0);
    expect(rehostAttempts).toBe(3);
    expect(rehostSuccesses).toBe(1);

    const [docRow] = await spaceDb.db
      .select({ metadata: documents.metadata })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, activeSpaceId),
          eq(documents.sourceId, rehostSource.id),
          isNull(documents.deletedAt),
        ),
      );
    const meta = docRow?.metadata;
    const mediaRehost =
      typeof meta === "object" && meta !== null && "mediaRehost" in meta
        ? meta.mediaRehost
        : null;
    expect(
      typeof mediaRehost === "object" &&
        mediaRehost !== null &&
        "dispatchConfirmed" in mediaRehost &&
        mediaRehost.dispatchConfirmed === true,
    ).toBe(true);

    const poll4 = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: rehostSource.id },
      {
        spaceDb,
        jobTransport: flakyTransport,
        feedFetcher: notModifiedFetcher,
        aiLayer: FakeAiLayer,
      },
    );
    expect(poll4.status).toBe("not_modified");
    expect(rehostAttempts).toBe(3);
  });

  test("dispatches media rehosting for mixed Markdown RSS content:encoded and Atom untyped content containing raw img tags without article links", async () => {
    const mixedBody =
      '# Heading\n\n<img src="https://example.com/a.png" alt="Figure">';
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel>
          <title>No-Link Mixed RSS</title>
          <item>
            <guid>urn:rss:no-link-img:1</guid>
            <title>RSS Mixed Image Post</title>
            <content:encoded><![CDATA[${mixedBody}]]></content:encoded>
          </item>
        </channel>
      </rss>`;
    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>No-Link Mixed Atom</title>
        <entry>
          <id>urn:atom:no-link-img:1</id>
          <title>Atom Mixed Image Post</title>
          <content><![CDATA[${mixedBody}]]></content>
        </entry>
      </feed>`;

    const [rssSource] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId: activeSpaceId,
        kind: "rss",
        name: "No-Link Mixed RSS",
        externalId: "https://mixed-rss.example.com/feed.xml",
      })
      .returning({ id: sources.id });
    const [atomSource] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId: activeSpaceId,
        kind: "rss",
        name: "No-Link Mixed Atom",
        externalId: "https://mixed-atom.example.com/atom.xml",
      })
      .returning({ id: sources.id });
    if (rssSource === undefined || atomSource === undefined) {
      throw new Error("Expected feed sources");
    }

    const transport = createInMemoryJobTransport();
    const rssPoll = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: rssSource.id },
      {
        spaceDb,
        jobTransport: transport,
        feedFetcher: async (url: string): Promise<GuardedResourceResult> => ({
          status: "ok",
          statusCode: 200,
          body: rssXml,
          finalUrl: url,
          contentType: "application/rss+xml",
          etag: null,
          lastModified: null,
        }),
        aiLayer: FakeAiLayer,
      },
    );
    const atomPoll = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: atomSource.id },
      {
        spaceDb,
        jobTransport: transport,
        feedFetcher: async (url: string): Promise<GuardedResourceResult> => ({
          status: "ok",
          statusCode: 200,
          body: atomXml,
          finalUrl: url,
          contentType: "application/atom+xml",
          etag: null,
          lastModified: null,
        }),
        aiLayer: FakeAiLayer,
      },
    );

    expect(rssPoll.status).toBe("ok");
    expect(atomPoll.status).toBe("ok");
    const rehostRuns = transport.runs.filter(
      (run) => run.taskId === "document.rehost_media",
    );
    expect(rehostRuns).toHaveLength(2);
  });

  test("preserves explicit Atom text entries literally without dispatching image rehosting or stripping script tags", async () => {
    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Explicit Plain-Text Atom</title>
        <entry>
          <id>urn:atom:text-literal:1</id>
          <title>Literal Markdown Image Syntax</title>
          <content type="text"><![CDATA[![Literal](http://fixture.almetia.test/assets/feed.png)]]></content>
        </entry>
        <entry>
          <id>urn:atom:text-literal:2</id>
          <title>Literal Script Tag</title>
          <content type="text">Use &lt;script&gt;x&lt;/script&gt; literally.</content>
        </entry>
        <entry>
          <id>urn:atom:text-enclosure:3</id>
          <title>Literal Text With Image Enclosure</title>
          <link rel="enclosure" type="image/png" href="http://fixture.almetia.test/assets/enclosure.png" />
          <content type="text"><![CDATA[![Literal](http://fixture.almetia.test/assets/enclosure.png)]]></content>
        </entry>
      </feed>`;

    const [atomSource] = await spaceDb.db
      .insert(sources)
      .values({
        spaceId: activeSpaceId,
        kind: "rss",
        name: "Explicit Plain-Text Atom",
        externalId: "http://fixture.almetia.test/assets/r23-text.atom.xml",
      })
      .returning({ id: sources.id });
    if (atomSource === undefined) {
      throw new Error("Expected Atom feed source");
    }

    const transport = createInMemoryJobTransport();
    const pollResult = await executePollFeedSource(
      { spaceId: activeSpaceId, sourceId: atomSource.id },
      {
        spaceDb,
        jobTransport: transport,
        feedFetcher: async (url: string): Promise<GuardedResourceResult> => ({
          status: "ok",
          statusCode: 200,
          body: atomXml,
          finalUrl: url,
          contentType: "application/atom+xml",
          etag: null,
          lastModified: null,
        }),
        aiLayer: FakeAiLayer,
      },
    );
    expect(pollResult.status).toBe("ok");
    expect(pollResult.entriesIngested).toBe(3);

    const rehostRuns = transport.runs.filter(
      (run) => run.taskId === "document.rehost_media",
    );
    expect(rehostRuns).toHaveLength(1);

    const rows = await spaceDb.db
      .select({
        title: documents.title,
        markdownContent: documentSnapshots.markdownContent,
        sanitizedHtml: documentSnapshots.sanitizedHtml,
      })
      .from(documents)
      .innerJoin(
        documentSnapshots,
        eq(documentSnapshots.documentId, documents.id),
      )
      .where(
        and(
          eq(documents.spaceId, activeSpaceId),
          eq(documents.sourceId, atomSource.id),
        ),
      );

    const byTitle = new Map(rows.map((row) => [row.title, row]));
    const imageSyntaxDoc = byTitle.get("Literal Markdown Image Syntax");
    const scriptDoc = byTitle.get("Literal Script Tag");
    const enclosureDoc = byTitle.get("Literal Text With Image Enclosure");
    expect(imageSyntaxDoc).toBeDefined();
    expect(scriptDoc).toBeDefined();
    expect(enclosureDoc).toBeDefined();

    expect(
      projectMarkdownToReaderText(imageSyntaxDoc?.markdownContent ?? "")
        .plainText,
    ).toBe("![Literal](http://fixture.almetia.test/assets/feed.png)");
    expect(
      projectMarkdownToReaderText(scriptDoc?.markdownContent ?? "").plainText,
    ).toBe("Use <script>x</script> literally.");
    expect(scriptDoc?.sanitizedHtml).toContain(
      "Use &lt;script&gt;x&lt;/script&gt; literally.",
    );
    expect(enclosureDoc?.markdownContent).toContain(
      "![](http://fixture.almetia.test/assets/enclosure.png)",
    );
    expect(
      projectMarkdownToReaderText(enclosureDoc?.markdownContent ?? "")
        .plainText,
    ).toBe("![Literal](http://fixture.almetia.test/assets/enclosure.png)");
  });
});
