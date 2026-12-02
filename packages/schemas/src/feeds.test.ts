import { describe, expect, test } from "bun:test";
import {
  CAPTURE_PROVIDERS,
  CAPTURE_UPLOAD_PROVIDERS,
  DEFAULT_FEED_SUBSCRIBE_BACKFILL,
  ExportSourceSchema,
  FeedImportOpmlInputSchema,
  FeedSubscribeInputSchema,
  FeedUpdateInputSchema,
  MAX_FEEDS_PER_SPACE,
  parseFeedCursor,
  SourceKindSchema,
} from "./index";

describe("B23 feed and OPML schemas", () => {
  test("validates http/https feed URLs, backfill bounds, update refinements, and OPML mutual exclusion", () => {
    const sub = FeedSubscribeInputSchema.parse({
      url: "https://blog.example.com/rss.xml",
    });
    expect(sub.backfillLimit).toBe(DEFAULT_FEED_SUBSCRIBE_BACKFILL);
    expect(MAX_FEEDS_PER_SPACE).toBe(100);

    expect(
      FeedSubscribeInputSchema.safeParse({
        url: "ftp://files.example.com/feed.xml",
      }).success,
    ).toBe(false);
    expect(
      FeedSubscribeInputSchema.safeParse({
        url: "https://blog.example.com/rss.xml",
        backfillLimit: 25,
      }).success,
    ).toBe(false);

    expect(
      FeedUpdateInputSchema.safeParse({
        id: "11111111-1111-4111-8111-111111111111",
      }).success,
    ).toBe(false);
    expect(
      FeedUpdateInputSchema.safeParse({
        id: "11111111-1111-4111-8111-111111111111",
        name: "Renamed Feed",
      }).success,
    ).toBe(true);

    expect(
      FeedImportOpmlInputSchema.safeParse({
        uploadId: "11111111-1111-4111-8111-111111111111",
        opmlXml: "<opml/>",
      }).success,
    ).toBe(false);
    expect(FeedImportOpmlInputSchema.safeParse({}).success).toBe(false);
    expect(
      FeedImportOpmlInputSchema.safeParse({
        opmlXml: "<opml version='2.0'><body/></opml>",
      }).success,
    ).toBe(true);
  });

  test("includes rss and opml providers and parses optional ExportSource cursor", () => {
    expect(SourceKindSchema.safeParse("rss").success).toBe(true);
    expect(CAPTURE_PROVIDERS).toContain("rss");
    expect(CAPTURE_PROVIDERS).toContain("opml");
    expect(CAPTURE_UPLOAD_PROVIDERS).toContain("opml");
    expect(CAPTURE_UPLOAD_PROVIDERS).not.toContain("rss");

    const cursor = parseFeedCursor({
      etag: '"v1"',
      lastModified: "Mon, 01 Dec 2026 00:00:00 GMT",
      defaultProjectId: "22222222-2222-4222-8222-222222222222",
      failureCount: 0,
    });
    expect(cursor.etag).toBe('"v1"');
    expect(parseFeedCursor("invalid")).toEqual({});

    const exported = ExportSourceSchema.parse({
      id: "33333333-3333-4333-8333-333333333333",
      kind: "rss",
      name: "Weekly Notes",
      externalId: "https://notes.example.com/feed.xml",
      cursor: { etag: '"v1"' },
      lastSyncedAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(exported.cursor).toEqual({ etag: '"v1"' });
  });

  test("preserves valid cursor fields when optional remote metadata exceeds limits", () => {
    const projectId = "22222222-2222-4222-8222-222222222222";
    const pendingDocId = "44444444-4444-4444-8444-444444444444";
    const parsed = parseFeedCursor({
      etag: `"${"e".repeat(600)}"`,
      lastModified: "x".repeat(200),
      siteUrl: `https://example.com/${"p".repeat(2200)}`,
      defaultProjectId: projectId,
      backfillCompleted: true,
      skippedEntryHashesBlob: "AQIDBA==",
      pendingCacheDocumentIds: [pendingDocId],
      failureCount: 2,
    });

    expect(parsed.etag).toBeUndefined();
    expect(parsed.lastModified).toBeUndefined();
    expect(parsed.siteUrl).toBeUndefined();
    expect(parsed.defaultProjectId).toBe(projectId);
    expect(parsed.backfillCompleted).toBe(true);
    expect(parsed.skippedEntryHashesBlob).toBe("AQIDBA==");
    expect(parsed.pendingCacheDocumentIds).toEqual([pendingDocId]);
    expect(parsed.failureCount).toBe(2);
  });
});
