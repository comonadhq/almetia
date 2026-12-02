import { z } from "zod";

export const MAX_FEEDS_PER_SPACE = 100;
export const DEFAULT_FEED_SUBSCRIBE_BACKFILL = 10;
export const DEFAULT_OPML_FEED_BACKFILL = 5;
export const FEED_SUMMARY_MIN_WORDS = 80;
export const MAX_OPML_XML_BYTES = 5 * 1024 * 1024;

export const FeedUrlSchema = z.url().refine((value) => {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}, "Feed URL must use http or https");

export const FeedCursorSchema = z
  .object({
    etag: z.string().max(512).nullable().optional(),
    lastModified: z.string().max(128).nullable().optional(),
    siteUrl: z.string().max(2048).nullable().optional(),
    defaultProjectId: z.uuid().nullable().optional(),
    initialBackfillLimit: z.number().int().min(1).max(20).nullable().optional(),
    backfillCompleted: z.boolean().optional(),
    lastPolledAt: z.string().max(64).nullable().optional(),
    lastError: z.string().max(500).nullable().optional(),
    failureCount: z.number().int().nonnegative().optional(),
    skippedEntryHashes: z.array(z.string().max(32)).max(500).optional(),
    skippedEntryHashesBlob: z.string().nullable().optional(),
    pendingCacheDocumentIds: z.array(z.uuid()).max(200).optional(),
  })
  .catchall(z.unknown());
export type FeedCursor = z.infer<typeof FeedCursorSchema>;

export function parseFeedCursor(raw: unknown): FeedCursor {
  const checked = FeedCursorSchema.safeParse(raw);
  return checked.success ? checked.data : {};
}

export const FeedListInputSchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(MAX_FEEDS_PER_SPACE).default(100),
});
export type FeedListInput = z.infer<typeof FeedListInputSchema>;

export const FeedSubscribeInputSchema = z.strictObject({
  url: FeedUrlSchema,
  name: z.string().trim().min(1).max(200).optional(),
  defaultProjectId: z.uuid().nullable().optional(),
  backfillLimit: z.coerce
    .number()
    .int()
    .min(1)
    .max(DEFAULT_FEED_SUBSCRIBE_BACKFILL)
    .default(DEFAULT_FEED_SUBSCRIBE_BACKFILL),
});
export type FeedSubscribeInput = z.infer<typeof FeedSubscribeInputSchema>;

export const FeedUpdateInputSchema = z
  .strictObject({
    id: z.uuid(),
    name: z.string().trim().min(1).max(200).optional(),
    defaultProjectId: z.uuid().nullable().optional(),
  })
  .refine(
    (value) => value.name !== undefined || value.defaultProjectId !== undefined,
    "Provide name or defaultProjectId",
  );
export type FeedUpdateInput = z.infer<typeof FeedUpdateInputSchema>;

export const FeedIdInputSchema = z.strictObject({
  id: z.uuid(),
});
export type FeedIdInput = z.infer<typeof FeedIdInputSchema>;

export const FeedImportOpmlInputSchema = z
  .strictObject({
    uploadId: z.uuid().optional(),
    opmlXml: z.string().min(1).optional(),
    defaultProjectId: z.uuid().nullable().optional(),
    idempotencyKey: z.string().trim().min(1).max(256).optional(),
  })
  .refine(
    (value) => (value.uploadId !== undefined) !== (value.opmlXml !== undefined),
    {
      message: "Provide either uploadId or opmlXml",
      path: ["opmlXml"],
    },
  )
  .refine(
    (value) => {
      if (value.opmlXml === undefined) return true;
      return (
        new TextEncoder().encode(value.opmlXml).byteLength <= MAX_OPML_XML_BYTES
      );
    },
    {
      message: "OPML payload must be 5 MB or smaller",
      path: ["opmlXml"],
    },
  );
export type FeedImportOpmlInput = z.infer<typeof FeedImportOpmlInputSchema>;

export const FeedSubscriptionSummarySchema = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1),
  feedUrl: z.string().min(1),
  siteUrl: z.string().nullable(),
  defaultProjectId: z.uuid().nullable(),
  etag: z.string().nullable(),
  lastModified: z.string().nullable(),
  lastSyncedAt: z.iso.datetime().nullable(),
  lastPolledAt: z.string().nullable(),
  lastError: z.string().nullable(),
  failureCount: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type FeedSubscriptionSummary = z.infer<
  typeof FeedSubscriptionSummarySchema
>;

export const FeedPollStatusSchema = z.enum([
  "ok",
  "not_modified",
  "skipped_lapsed",
  "error",
]);
export type FeedPollStatus = z.infer<typeof FeedPollStatusSchema>;

export const FeedPollOutcomeSchema = z.strictObject({
  sourceId: z.uuid(),
  status: FeedPollStatusSchema,
  entriesFound: z.number().int().nonnegative(),
  entriesIngested: z.number().int().nonnegative(),
  entriesDuplicate: z.number().int().nonnegative(),
  cacheJobsDispatched: z.number().int().nonnegative(),
  error: z.string().nullable(),
});
export type FeedPollOutcome = z.infer<typeof FeedPollOutcomeSchema>;

export const FeedImportOpmlResultSchema = z.strictObject({
  captureEventId: z.uuid(),
  feedsParsed: z.number().int().nonnegative(),
  feedsSubscribed: z.number().int().nonnegative(),
  feedsExisting: z.number().int().nonnegative(),
  feedsSkippedCap: z.number().int().nonnegative(),
  pollJobsDispatched: z.number().int().nonnegative(),
});
export type FeedImportOpmlResult = z.infer<typeof FeedImportOpmlResultSchema>;
