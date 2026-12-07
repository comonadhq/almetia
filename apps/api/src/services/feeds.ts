import {
  discoverFeedUrlsFromHtml,
  type ParsedFeedDocument,
  parseFeedDocument,
  parseOpmlDocument,
} from "@almetia/connectors";
import {
  projects,
  type SpaceDb,
  sources,
  withSpaceTransaction,
} from "@almetia/db";
import {
  acknowledgeFeedCacheDispatches,
  FEED_ACCEPT_HEADER,
  FetchFailed,
  type FeedFetcherFn,
  type FeedSnapshotRehostTarget,
  fetchGuardedResource,
  finalizePersistedSnapshotMedia,
  insertOpmlFeedSourcesInTx,
  normalizeFeedUrl,
  pollFeedSourceCore,
} from "@almetia/domain-ingestion";
import { dispatchJobResult, type JobTransport } from "@almetia/jobs";
import { logError } from "@almetia/logger";
import {
  type FeedCursor,
  type FeedIdInput,
  type FeedImportOpmlInput,
  type FeedImportOpmlResult,
  type FeedListInput,
  type FeedPollOutcome,
  type FeedSubscribeInput,
  type FeedSubscriptionSummary,
  type FeedUpdateInput,
  MAX_FEEDS_PER_SPACE,
  MAX_OPML_XML_BYTES,
  parseFeedCursor,
  sanitizeFeedRemoteMetadata,
} from "@almetia/schemas";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { sessionClaimsForPrincipal, type SpacePrincipal } from "../auth/jwks";
import { embedBatchTexts } from "./brain";
import {
  deriveCaptureIdempotencyKey,
  recordCaptureEvent,
  runFencedCaptureMutation,
  transitionCaptureEvent,
} from "./captures";
import { loadCaptureUpload } from "./ingestion";

export type { FeedFetcherFn };

export interface FeedsDeps {
  readonly feedFetcher?: FeedFetcherFn | undefined;
  readonly nowMs?: (() => number) | undefined;
}

function sourceRowToSummary(row: {
  readonly id: string;
  readonly name: string;
  readonly externalId: string | null;
  readonly cursor: Record<string, unknown>;
  readonly lastSyncedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}): FeedSubscriptionSummary {
  const cursor = parseFeedCursor(row.cursor);
  return {
    id: row.id,
    name: row.name,
    feedUrl: row.externalId ?? "",
    siteUrl: cursor.siteUrl ?? null,
    defaultProjectId: cursor.defaultProjectId ?? null,
    etag: cursor.etag ?? null,
    lastModified: cursor.lastModified ?? null,
    lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
    lastPolledAt: cursor.lastPolledAt ?? null,
    lastError: cursor.lastError ?? null,
    failureCount: cursor.failureCount ?? 0,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function dispatchDocumentCacheJobs(
  spaceDb: SpaceDb,
  jobTransport: JobTransport,
  input: {
    readonly spaceId: string;
    readonly ownerId: string;
    readonly sourceId: string;
    readonly documentIds: readonly string[];
  },
): Promise<number> {
  const succeededIds: string[] = [];
  for (const documentId of input.documentIds) {
    const dispatchedRes = await dispatchJobResult(
      jobTransport,
      "document.cache_url",
      { spaceId: input.spaceId, documentId },
    );
    if (dispatchedRes.ok) {
      succeededIds.push(documentId);
    } else {
      logError("feeds.dispatch_cache_url_failed", {
        spaceId: input.spaceId,
        sourceId: input.sourceId,
        documentId,
      });
    }
  }
  if (succeededIds.length > 0) {
    await acknowledgeFeedCacheDispatches(spaceDb, {
      spaceId: input.spaceId,
      ownerId: input.ownerId,
      sourceId: input.sourceId,
      dispatchedDocumentIds: succeededIds,
    });
  }
  return succeededIds.length;
}

async function dispatchFeedSnapshotRehostJobs(
  spaceDb: SpaceDb,
  jobTransport: JobTransport,
  input: {
    readonly spaceId: string;
    readonly sourceId: string;
    readonly rehostSnapshots: readonly FeedSnapshotRehostTarget[];
  },
): Promise<void> {
  if (input.rehostSnapshots.length === 0) return;
  try {
    await finalizePersistedSnapshotMedia(spaceDb, {
      spaceId: input.spaceId,
      snapshots: input.rehostSnapshots.map((snap) => ({
        documentId: snap.documentId,
        snapshotId: snap.snapshotId,
        hasExternalMedia: true,
      })),
      storage: null,
      dispatchRehost: async (payload) => {
        const res = await dispatchJobResult(
          jobTransport,
          "document.rehost_media",
          payload,
          { retryNonce: payload.claimToken },
        );
        if (!res.ok) {
          logError("feeds.dispatch_rehost_media_failed", {
            spaceId: input.spaceId,
            sourceId: input.sourceId,
            documentId: payload.documentId,
            snapshotId: payload.snapshotId,
          });
        }
        return res.ok;
      },
    });
  } catch (err) {
    logError("feeds.dispatch_rehost_media_error", {
      spaceId: input.spaceId,
      sourceId: input.sourceId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function listFeeds(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  input: FeedListInput,
): Promise<{ readonly feeds: readonly FeedSubscriptionSummary[] }> {
  const rows = await withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(principal),
    async (tx) =>
      tx
        .select({
          id: sources.id,
          name: sources.name,
          externalId: sources.externalId,
          cursor: sources.cursor,
          lastSyncedAt: sources.lastSyncedAt,
          createdAt: sources.createdAt,
          updatedAt: sources.updatedAt,
        })
        .from(sources)
        .where(
          and(
            eq(sources.spaceId, principal.spaceId),
            eq(sources.kind, "rss"),
            isNull(sources.deletedAt),
          ),
        )
        .orderBy(desc(sources.createdAt))
        .limit(input.limit),
  );
  return { feeds: rows.map(sourceRowToSummary) };
}

interface ResolvedFeedResponse {
  readonly parsed: ParsedFeedDocument;
  readonly feedUrl: string;
  readonly finalUrl: string;
  readonly etag: string | null;
  readonly lastModified: string | null;
}

type FetchAndDiscoverOutcome =
  | { readonly ok: true; readonly resolved: ResolvedFeedResponse }
  | { readonly ok: false; readonly message: string };

async function fetchAndDiscoverFeed(
  rawUrl: string,
  fetcher: FeedFetcherFn,
): Promise<FetchAndDiscoverOutcome> {
  let initialRes: Awaited<ReturnType<FeedFetcherFn>>;
  try {
    initialRes = await fetcher(rawUrl, { accept: FEED_ACCEPT_HEADER });
  } catch (err) {
    if (err instanceof FetchFailed && err.code === "blocked_target") {
      return {
        ok: false,
        message: "Feed URL targets a blocked or private host",
      };
    }
    return {
      ok: false,
      message: err instanceof Error ? err.message : "Failed to fetch feed URL",
    };
  }

  if (initialRes.status === "not_modified") {
    return { ok: false, message: "Unexpected 304 response during subscribe" };
  }

  try {
    const parsed = parseFeedDocument(initialRes.body, initialRes.finalUrl);
    const feedUrl =
      normalizeFeedUrl(initialRes.finalUrl) ?? normalizeFeedUrl(rawUrl);
    if (feedUrl === null) {
      return { ok: false, message: "Feed URL must use http or https" };
    }
    return {
      ok: true,
      resolved: {
        parsed,
        feedUrl,
        finalUrl: initialRes.finalUrl,
        etag: initialRes.etag,
        lastModified: initialRes.lastModified,
      },
    };
  } catch {
    const discovered = discoverFeedUrlsFromHtml(
      initialRes.body,
      initialRes.finalUrl,
    );
    const firstLink = discovered[0];
    if (firstLink === undefined) {
      return {
        ok: false,
        message: "No valid RSS or Atom feed found at that URL",
      };
    }

    let hopRes: Awaited<ReturnType<FeedFetcherFn>>;
    try {
      hopRes = await fetcher(firstLink.url, { accept: FEED_ACCEPT_HEADER });
    } catch (err) {
      if (err instanceof FetchFailed && err.code === "blocked_target") {
        return {
          ok: false,
          message: "Discovered feed URL targets a blocked or private host",
        };
      }
      return {
        ok: false,
        message:
          err instanceof Error
            ? err.message
            : "Failed to fetch discovered feed URL",
      };
    }

    if (hopRes.status === "not_modified") {
      return { ok: false, message: "Unexpected 304 response during discovery" };
    }

    try {
      const parsed = parseFeedDocument(hopRes.body, hopRes.finalUrl);
      const feedUrl =
        normalizeFeedUrl(hopRes.finalUrl) ?? normalizeFeedUrl(firstLink.url);
      if (feedUrl === null) {
        return { ok: false, message: "Feed URL must use http or https" };
      }
      return {
        ok: true,
        resolved: {
          parsed,
          feedUrl,
          finalUrl: hopRes.finalUrl,
          etag: hopRes.etag,
          lastModified: hopRes.lastModified,
        },
      };
    } catch (err) {
      return {
        ok: false,
        message:
          err instanceof Error
            ? `Invalid feed document: ${err.message}`
            : "Invalid feed document",
      };
    }
  }
}

export type FeedSubscribeOutcome =
  | {
      readonly kind: "ok";
      readonly feed: FeedSubscriptionSummary;
      readonly created: boolean;
      readonly poll: FeedPollOutcome;
    }
  | { readonly kind: "bad_request"; readonly message: string }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "conflict"; readonly message: string };

export async function subscribeFeed(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  jobTransport: JobTransport,
  input: FeedSubscribeInput,
  deps?: FeedsDeps,
): Promise<FeedSubscribeOutcome> {
  const requestedProjectId = input.defaultProjectId;
  if (requestedProjectId !== undefined && requestedProjectId !== null) {
    const projectExists = await withSpaceTransaction(
      spaceDb,
      sessionClaimsForPrincipal(principal),
      async (tx) => {
        const rows = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(
              eq(projects.spaceId, principal.spaceId),
              eq(projects.id, requestedProjectId),
              isNull(projects.deletedAt),
            ),
          )
          .limit(1);
        return rows[0] !== undefined;
      },
    );
    if (!projectExists) {
      return { kind: "not_found", message: "Default Project not found" };
    }
  }

  const fetcher = deps?.feedFetcher ?? fetchGuardedResource;
  const discovery = await fetchAndDiscoverFeed(input.url, fetcher);
  if (!discovery.ok) {
    return { kind: "bad_request", message: discovery.message };
  }
  const { resolved } = discovery;

  const upsert = await withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(principal),
    async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`feeds:${principal.spaceId}`}, 0))`,
      );

      const existingRows = await tx
        .select({
          id: sources.id,
          name: sources.name,
          externalId: sources.externalId,
          cursor: sources.cursor,
        })
        .from(sources)
        .where(
          and(
            eq(sources.spaceId, principal.spaceId),
            eq(sources.kind, "rss"),
            eq(sources.externalId, resolved.feedUrl),
            isNull(sources.deletedAt),
          ),
        )
        .limit(1);

      const safeSiteUrl = sanitizeFeedRemoteMetadata({
        siteUrl: resolved.parsed.siteUrl,
      }).siteUrl;

      const existing = existingRows[0];
      if (existing !== undefined) {
        const cursorPatch: Partial<FeedCursor> = {
          ...(safeSiteUrl !== null ? { siteUrl: safeSiteUrl } : {}),
          ...(input.defaultProjectId !== undefined
            ? { defaultProjectId: input.defaultProjectId }
            : {}),
        };
        if (input.name !== undefined || Object.keys(cursorPatch).length > 0) {
          await tx
            .update(sources)
            .set({
              ...(input.name !== undefined
                ? { name: input.name.slice(0, 200) }
                : {}),
              ...(Object.keys(cursorPatch).length > 0
                ? {
                    cursor: sql`coalesce(${sources.cursor}, '{}'::jsonb) || ${JSON.stringify(cursorPatch)}::jsonb`,
                  }
                : {}),
            })
            .where(
              and(
                eq(sources.spaceId, principal.spaceId),
                eq(sources.id, existing.id),
              ),
            );
        }
        return { kind: "ok" as const, sourceId: existing.id, created: false };
      }

      const activeRows = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(sources)
        .where(
          and(
            eq(sources.spaceId, principal.spaceId),
            eq(sources.kind, "rss"),
            isNull(sources.deletedAt),
          ),
        );
      if ((activeRows[0]?.count ?? 0) >= MAX_FEEDS_PER_SPACE) {
        return { kind: "cap_reached" as const };
      }

      const initialCursor: FeedCursor = {
        etag: null,
        lastModified: null,
        siteUrl: safeSiteUrl,
        defaultProjectId: input.defaultProjectId ?? null,
        initialBackfillLimit: input.backfillLimit,
        lastPolledAt: null,
        lastError: null,
        failureCount: 0,
      };
      const [inserted] = await tx
        .insert(sources)
        .values({
          spaceId: principal.spaceId,
          kind: "rss",
          name: (input.name ?? resolved.parsed.title).slice(0, 200),
          externalId: resolved.feedUrl,
          cursor: initialCursor,
        })
        .returning({ id: sources.id });

      if (inserted === undefined) {
        throw new Error("Failed to insert feed Source");
      }
      return { kind: "ok" as const, sourceId: inserted.id, created: true };
    },
  );

  if (upsert.kind === "cap_reached") {
    return {
      kind: "conflict",
      message: `Feed limit of ${String(MAX_FEEDS_PER_SPACE)} active subscriptions per Space reached`,
    };
  }

  const pollCore = await pollFeedSourceCore({
    spaceDb,
    spaceId: principal.spaceId,
    ownerId: principal.userId,
    sourceId: upsert.sourceId,
    feedFetcher: fetcher,
    embedTexts: embedBatchTexts,
    prefetchedFeed: {
      parsed: resolved.parsed,
      finalUrl: resolved.finalUrl,
      etag: resolved.etag,
      lastModified: resolved.lastModified,
    },
    maxEntries: input.backfillLimit,
    nowMs: deps?.nowMs,
  });

  const cacheJobsDispatched =
    pollCore.kind === "ok"
      ? await dispatchDocumentCacheJobs(spaceDb, jobTransport, {
          spaceId: principal.spaceId,
          ownerId: principal.userId,
          sourceId: upsert.sourceId,
          documentIds: pollCore.documentIdsToCache,
        })
      : 0;
  if (pollCore.kind === "ok" && pollCore.rehostSnapshots.length > 0) {
    await dispatchFeedSnapshotRehostJobs(spaceDb, jobTransport, {
      spaceId: principal.spaceId,
      sourceId: upsert.sourceId,
      rehostSnapshots: pollCore.rehostSnapshots,
    });
  }

  const pollOutcome: FeedPollOutcome =
    pollCore.kind === "ok"
      ? { ...pollCore.outcome, cacheJobsDispatched }
      : {
          sourceId: upsert.sourceId,
          status: "error",
          entriesFound: 0,
          entriesIngested: 0,
          entriesDuplicate: 0,
          cacheJobsDispatched: 0,
          error: "Feed disappeared during initial poll",
        };

  const refreshed = await withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(principal),
    async (tx) => {
      const rows = await tx
        .select({
          id: sources.id,
          name: sources.name,
          externalId: sources.externalId,
          cursor: sources.cursor,
          lastSyncedAt: sources.lastSyncedAt,
          createdAt: sources.createdAt,
          updatedAt: sources.updatedAt,
        })
        .from(sources)
        .where(
          and(
            eq(sources.spaceId, principal.spaceId),
            eq(sources.id, upsert.sourceId),
            isNull(sources.deletedAt),
          ),
        )
        .limit(1);
      return rows[0];
    },
  );
  if (refreshed === undefined) {
    return { kind: "not_found", message: "Feed subscription not found" };
  }

  return {
    kind: "ok",
    feed: sourceRowToSummary(refreshed),
    created: upsert.created,
    poll: pollOutcome,
  };
}

export type FeedUpdateOutcome =
  | { readonly kind: "ok"; readonly feed: FeedSubscriptionSummary }
  | { readonly kind: "not_found"; readonly message: string };

export async function updateFeed(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  input: FeedUpdateInput,
): Promise<FeedUpdateOutcome> {
  return withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(principal),
    async (tx) => {
      if (
        input.defaultProjectId !== undefined &&
        input.defaultProjectId !== null
      ) {
        const projRows = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(
              eq(projects.spaceId, principal.spaceId),
              eq(projects.id, input.defaultProjectId),
              isNull(projects.deletedAt),
            ),
          )
          .limit(1);
        if (projRows[0] === undefined) {
          return {
            kind: "not_found" as const,
            message: "Default Project not found",
          };
        }
      }

      const existingRows = await tx
        .select({
          id: sources.id,
          name: sources.name,
          externalId: sources.externalId,
          cursor: sources.cursor,
        })
        .from(sources)
        .where(
          and(
            eq(sources.spaceId, principal.spaceId),
            eq(sources.id, input.id),
            eq(sources.kind, "rss"),
            isNull(sources.deletedAt),
          ),
        )
        .limit(1);
      const existing = existingRows[0];
      if (existing === undefined) {
        return {
          kind: "not_found" as const,
          message: "Feed subscription not found",
        };
      }

      const cursorPatch: Partial<FeedCursor> =
        input.defaultProjectId !== undefined
          ? { defaultProjectId: input.defaultProjectId }
          : {};

      const [updated] = await tx
        .update(sources)
        .set({
          ...(input.name !== undefined
            ? { name: input.name.slice(0, 200) }
            : {}),
          ...(Object.keys(cursorPatch).length > 0
            ? {
                cursor: sql`coalesce(${sources.cursor}, '{}'::jsonb) || ${JSON.stringify(cursorPatch)}::jsonb`,
              }
            : {}),
        })
        .where(
          and(
            eq(sources.spaceId, principal.spaceId),
            eq(sources.id, input.id),
            isNull(sources.deletedAt),
          ),
        )
        .returning({
          id: sources.id,
          name: sources.name,
          externalId: sources.externalId,
          cursor: sources.cursor,
          lastSyncedAt: sources.lastSyncedAt,
          createdAt: sources.createdAt,
          updatedAt: sources.updatedAt,
        });

      if (updated === undefined) {
        return {
          kind: "not_found" as const,
          message: "Feed subscription not found",
        };
      }
      return { kind: "ok" as const, feed: sourceRowToSummary(updated) };
    },
  );
}

export type FeedUnsubscribeOutcome =
  | { readonly kind: "ok"; readonly id: string; readonly deleted: true }
  | { readonly kind: "not_found"; readonly message: string };

export async function unsubscribeFeed(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  input: FeedIdInput,
): Promise<FeedUnsubscribeOutcome> {
  const deleted = await withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(principal),
    async (tx) => {
      const rows = await tx
        .update(sources)
        .set({ deletedAt: new Date() })
        .where(
          and(
            eq(sources.spaceId, principal.spaceId),
            eq(sources.id, input.id),
            eq(sources.kind, "rss"),
            isNull(sources.deletedAt),
          ),
        )
        .returning({ id: sources.id });
      return rows[0] ?? null;
    },
  );
  if (deleted === null) {
    return { kind: "not_found", message: "Feed subscription not found" };
  }
  return { kind: "ok", id: deleted.id, deleted: true };
}

export type FeedPollApiOutcome =
  | { readonly kind: "ok"; readonly poll: FeedPollOutcome }
  | { readonly kind: "not_found"; readonly message: string };

export async function pollFeed(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  jobTransport: JobTransport,
  input: FeedIdInput,
  deps?: FeedsDeps,
): Promise<FeedPollApiOutcome> {
  const result = await pollFeedSourceCore({
    spaceDb,
    spaceId: principal.spaceId,
    ownerId: principal.userId,
    sourceId: input.id,
    feedFetcher: deps?.feedFetcher,
    embedTexts: embedBatchTexts,
    nowMs: deps?.nowMs,
  });
  if (result.kind === "not_found") {
    return { kind: "not_found", message: "Feed subscription not found" };
  }
  const cacheJobsDispatched = await dispatchDocumentCacheJobs(
    spaceDb,
    jobTransport,
    {
      spaceId: principal.spaceId,
      ownerId: principal.userId,
      sourceId: input.id,
      documentIds: result.documentIdsToCache,
    },
  );
  if (result.rehostSnapshots.length > 0) {
    await dispatchFeedSnapshotRehostJobs(spaceDb, jobTransport, {
      spaceId: principal.spaceId,
      sourceId: input.id,
      rehostSnapshots: result.rehostSnapshots,
    });
  }
  return {
    kind: "ok",
    poll: { ...result.outcome, cacheJobsDispatched },
  };
}

const OpmlResultSummarySchema = z.object({
  feedsParsed: z.number().int().nonnegative(),
  feedsSubscribed: z.number().int().nonnegative(),
  feedsExisting: z.number().int().nonnegative(),
  feedsSkippedCap: z.number().int().nonnegative(),
});

export type FeedImportOpmlOutcome =
  | { readonly kind: "ok"; readonly result: FeedImportOpmlResult }
  | { readonly kind: "bad_request"; readonly message: string }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "conflict"; readonly message: string };

export async function importOpmlFeeds(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  jobTransport: JobTransport,
  input: FeedImportOpmlInput,
): Promise<FeedImportOpmlOutcome> {
  let xmlText: string;
  let uploadId: string | undefined;
  let uploadSha256: string | undefined;

  if (input.uploadId !== undefined) {
    const loaded = await loadCaptureUpload(
      spaceDb,
      principal,
      input.uploadId,
      "opml",
    );
    if (loaded.kind === "not_found") {
      return { kind: "not_found", message: loaded.message };
    }
    if (loaded.kind === "bad_request") {
      return { kind: "bad_request", message: loaded.message };
    }
    xmlText = loaded.upload.contentText;
    uploadId = loaded.upload.id;
    uploadSha256 = loaded.upload.sha256;
  } else {
    xmlText = input.opmlXml ?? "";
  }

  if (Buffer.byteLength(xmlText, "utf8") > MAX_OPML_XML_BYTES) {
    return {
      kind: "bad_request",
      message: "OPML payload must be 5 MB or smaller",
    };
  }

  let parsedFeeds: ReturnType<typeof parseOpmlDocument>;
  try {
    parsedFeeds = parseOpmlDocument(xmlText);
  } catch (err) {
    return {
      kind: "bad_request",
      message: err instanceof Error ? err.message : "Invalid OPML document",
    };
  }

  const capturePayload =
    uploadId !== undefined
      ? {
          uploadId,
          uploadSha256,
          defaultProjectId: input.defaultProjectId ?? null,
        }
      : {
          opmlXml: xmlText,
          defaultProjectId: input.defaultProjectId ?? null,
        };

  const idempotencyKey = deriveCaptureIdempotencyKey(
    "opml",
    capturePayload,
    input.idempotencyKey,
  );
  const recorded = await recordCaptureEvent(spaceDb, principal, {
    provider: "opml",
    idempotencyKey,
    payload: capturePayload,
    uploadId: uploadId ?? null,
    destinationProjectId: input.defaultProjectId ?? null,
    fallbackToInbox: false,
  });

  if (recorded.kind === "payload_conflict") {
    return { kind: "conflict", message: recorded.message };
  }
  if (recorded.kind === "project_not_found") {
    return { kind: "not_found", message: recorded.message };
  }
  if (recorded.kind === "existing") {
    const parsedSummary = OpmlResultSummarySchema.safeParse(
      recorded.event.resultSummary,
    );
    if (recorded.event.state === "completed" && parsedSummary.success) {
      return {
        kind: "ok",
        result: {
          captureEventId: recorded.event.id,
          ...parsedSummary.data,
          pollJobsDispatched: 0,
        },
      };
    }
    return {
      kind: "conflict",
      message: `OPML import capture event is already in state "${recorded.event.state}"`,
    };
  }

  try {
    const fenced = await runFencedCaptureMutation(spaceDb, principal, {
      eventId: recorded.event.id,
      claimToken: recorded.claimToken,
      mutate: async (tx) => {
        const inserted = await insertOpmlFeedSourcesInTx(tx, {
          spaceId: principal.spaceId,
          feeds: parsedFeeds,
          defaultProjectId: recorded.destinationProjectId,
        });
        return {
          complete: true as const,
          value: inserted,
          resultSummary: {
            feedsParsed: inserted.feedsParsed,
            feedsSubscribed: inserted.feedsSubscribed,
            feedsExisting: inserted.feedsExisting,
            feedsSkippedCap: inserted.feedsSkippedCap,
          },
          resolvedToInbox: recorded.resolvedToInbox,
        };
      },
    });

    if (fenced.kind !== "completed") {
      return {
        kind: "conflict",
        message: "OPML import claim was superseded",
      };
    }

    let pollJobsDispatched = 0;
    for (const sourceId of fenced.value.createdSourceIds) {
      const dispatchedRes = await dispatchJobResult(
        jobTransport,
        "feeds.poll_source",
        {
          spaceId: principal.spaceId,
          sourceId,
        },
      );
      if (dispatchedRes.ok) {
        pollJobsDispatched += 1;
      } else {
        logError("feeds.dispatch_poll_source_failed", {
          spaceId: principal.spaceId,
          sourceId,
        });
      }
    }

    return {
      kind: "ok",
      result: {
        captureEventId: recorded.event.id,
        feedsParsed: fenced.value.feedsParsed,
        feedsSubscribed: fenced.value.feedsSubscribed,
        feedsExisting: fenced.value.feedsExisting,
        feedsSkippedCap: fenced.value.feedsSkippedCap,
        pollJobsDispatched,
      },
    };
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "OPML feed import failed";
    await transitionCaptureEvent(spaceDb, principal, {
      kind: "fail",
      eventId: recorded.event.id,
      claimToken: recorded.claimToken,
      errorCode: "opml_import_failed",
      errorMessage: message,
      resolvedToInbox: recorded.resolvedToInbox,
    });
    throw err;
  }
}
