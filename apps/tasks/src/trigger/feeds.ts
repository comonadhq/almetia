import { bootSpaceDb, type SpaceDb } from "@almetia/db";
import { type AiService, embedTextsWithFallback } from "@almetia/domain-ai";
import {
  acknowledgeFeedCacheDispatches,
  type FeedFetcherFn,
  finalizePersistedSnapshotMedia,
  pollFeedSourceCore,
} from "@almetia/domain-ingestion";
import {
  dispatchJob,
  dispatchJobResult,
  JOB_SCHEMAS,
  type JobTransport,
  selectTransport,
} from "@almetia/jobs";
import { logError, logInfo } from "@almetia/logger";
import {
  type FeedPollOutcome,
  isSpaceEntitled,
  SpacePlanSchema,
} from "@almetia/schemas";
import { schedules, schemaTask } from "@trigger.dev/sdk/v3";
import { Effect, Exit, type Layer } from "effect";
import { almetiaDbQueue } from "./documents";

export interface PollFeedSourcePayload {
  readonly spaceId: string;
  readonly sourceId: string;
}

export interface PollFeedSourceDeps {
  readonly spaceDb: SpaceDb;
  readonly jobTransport?: JobTransport | undefined;
  readonly feedFetcher?: FeedFetcherFn | undefined;
  readonly aiLayer?: Layer.Layer<AiService> | undefined;
  readonly nowMs?: (() => number) | undefined;
}

async function lookupSpaceOwnerId(
  spaceDb: SpaceDb,
  spaceId: string,
): Promise<string | null> {
  const rows = await spaceDb.client<{ readonly owner_id: string }[]>`
    select owner_id from public.spaces where id = ${spaceId} limit 1
  `;
  return rows[0]?.owner_id ?? null;
}

export async function executePollFeedSource(
  payload: PollFeedSourcePayload,
  deps: PollFeedSourceDeps,
): Promise<FeedPollOutcome> {
  const ownerId = await lookupSpaceOwnerId(deps.spaceDb, payload.spaceId);
  if (ownerId === null) {
    return {
      sourceId: payload.sourceId,
      status: "error",
      entriesFound: 0,
      entriesIngested: 0,
      entriesDuplicate: 0,
      cacheJobsDispatched: 0,
      error: "space_not_found",
    };
  }

  const result = await pollFeedSourceCore({
    spaceDb: deps.spaceDb,
    spaceId: payload.spaceId,
    ownerId,
    sourceId: payload.sourceId,
    feedFetcher: deps.feedFetcher,
    embedTexts: (texts) =>
      embedTextsWithFallback(texts, { aiLayer: deps.aiLayer }),
    nowMs: deps.nowMs,
  });

  if (result.kind === "not_found") {
    return {
      sourceId: payload.sourceId,
      status: "error",
      entriesFound: 0,
      entriesIngested: 0,
      entriesDuplicate: 0,
      cacheJobsDispatched: 0,
      error: "feed_not_found",
    };
  }

  const succeededCacheIds: string[] = [];
  if (result.documentIdsToCache.length > 0 && deps.jobTransport !== undefined) {
    for (const documentId of result.documentIdsToCache) {
      const dispatched = await dispatchJobResult(
        deps.jobTransport,
        "document.cache_url",
        {
          spaceId: payload.spaceId,
          documentId,
        },
      );
      if (dispatched.ok) {
        succeededCacheIds.push(documentId);
      } else {
        logError("task.feeds.poll_source.cache_dispatch_failed", {
          spaceId: payload.spaceId,
          sourceId: payload.sourceId,
          documentId,
        });
      }
    }
    if (succeededCacheIds.length > 0) {
      await acknowledgeFeedCacheDispatches(deps.spaceDb, {
        spaceId: payload.spaceId,
        ownerId,
        sourceId: payload.sourceId,
        dispatchedDocumentIds: succeededCacheIds,
      });
    }
  }

  if (result.rehostSnapshots.length > 0 && deps.jobTransport !== undefined) {
    const transport = deps.jobTransport;
    await finalizePersistedSnapshotMedia(deps.spaceDb, {
      spaceId: payload.spaceId,
      snapshots: result.rehostSnapshots.map((snap) => ({
        documentId: snap.documentId,
        snapshotId: snap.snapshotId,
        hasExternalMedia: true,
      })),
      storage: null,
      dispatchRehost: async (rehostPayload) => {
        const dispatched = await dispatchJobResult(
          transport,
          "document.rehost_media",
          rehostPayload,
          { retryNonce: rehostPayload.claimToken },
        );
        if (!dispatched.ok) {
          logError("task.feeds.poll_source.rehost_dispatch_failed", {
            spaceId: payload.spaceId,
            sourceId: payload.sourceId,
            documentId: rehostPayload.documentId,
            snapshotId: rehostPayload.snapshotId,
          });
        }
        return dispatched.ok;
      },
    });
  }

  return {
    ...result.outcome,
    cacheJobsDispatched: succeededCacheIds.length,
  };
}

export interface PollScheduledFeedsDeps {
  readonly spaceDb: SpaceDb;
  readonly jobTransport: JobTransport;
  readonly spaceId?: string | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export interface PollScheduledFeedsResult {
  readonly scannedFeeds: number;
  readonly dispatchedJobs: number;
  readonly skippedLapsed: number;
}

export async function executePollScheduledFeeds(
  deps: PollScheduledFeedsDeps,
): Promise<PollScheduledFeedsResult> {
  const nowValue = (deps.nowMs ?? Date.now)();
  const hourBucket = new Date(nowValue).toISOString().slice(0, 13);

  const rows =
    deps.spaceId !== undefined
      ? await deps.spaceDb.client<
          {
            readonly space_id: string;
            readonly source_id: string;
            readonly plan: string;
            readonly trial_ends_at: Date | string | null;
          }[]
        >`
          select
            s.id as space_id,
            src.id as source_id,
            s.plan,
            s.trial_ends_at
          from public.sources src
          join public.spaces s on s.id = src.space_id
          where src.space_id = ${deps.spaceId}
            and src.kind = 'rss'
            and src.deleted_at is null
            and src.external_id is not null
          order by src.created_at asc
        `
      : await deps.spaceDb.client<
          {
            readonly space_id: string;
            readonly source_id: string;
            readonly plan: string;
            readonly trial_ends_at: Date | string | null;
          }[]
        >`
          select
            s.id as space_id,
            src.id as source_id,
            s.plan,
            s.trial_ends_at
          from public.sources src
          join public.spaces s on s.id = src.space_id
          where src.kind = 'rss'
            and src.deleted_at is null
            and src.external_id is not null
          order by src.created_at asc
        `;

  let dispatchedJobs = 0;
  let skippedLapsed = 0;

  for (const row of rows) {
    const plan = SpacePlanSchema.parse(row.plan);
    const trialEndsAt =
      row.trial_ends_at === null
        ? null
        : row.trial_ends_at instanceof Date
          ? row.trial_ends_at
          : new Date(String(row.trial_ends_at));
    if (!isSpaceEntitled({ plan, trialEndsAt }, nowValue)) {
      skippedLapsed += 1;
      continue;
    }

    const exit = await Effect.runPromiseExit(
      dispatchJob(
        deps.jobTransport,
        "feeds.poll_source",
        { spaceId: row.space_id, sourceId: row.source_id },
        { retryNonce: hourBucket },
      ),
    );
    if (Exit.isSuccess(exit)) {
      dispatchedJobs += 1;
    } else {
      logError("task.feeds.poll_scheduled.dispatch_failed", {
        spaceId: row.space_id,
        sourceId: row.source_id,
      });
    }
  }

  return {
    scannedFeeds: rows.length,
    dispatchedJobs,
    skippedLapsed,
  };
}

export const feedsPollSourceTask = schemaTask({
  id: "feeds.poll_source",
  queue: almetiaDbQueue,
  schema: JOB_SCHEMAS["feeds.poll_source"],
  run: async (payload) => {
    logInfo("task.feeds.poll_source.started", {
      spaceId: payload.spaceId,
      sourceId: payload.sourceId,
    });
    const databaseUrl = process.env.DATABASE_URL;
    if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
      throw new Error("DATABASE_URL is required for feeds.poll_source task");
    }
    const transportSelection = selectTransport(process.env);
    if (!transportSelection.ok) {
      throw new Error(transportSelection.message);
    }
    const spaceDb = bootSpaceDb({ connectionString: databaseUrl, max: 2 });
    try {
      const outcome = await executePollFeedSource(payload, {
        spaceDb,
        jobTransport: transportSelection.transport,
      });
      logInfo("task.feeds.poll_source.done", {
        spaceId: payload.spaceId,
        sourceId: payload.sourceId,
        status: outcome.status,
        entriesIngested: outcome.entriesIngested,
        entriesDuplicate: outcome.entriesDuplicate,
        cacheJobsDispatched: outcome.cacheJobsDispatched,
      });
      return outcome;
    } finally {
      await spaceDb.close();
    }
  },
});

export const feedsPollScheduledTask = schedules.task({
  id: "feeds.poll_scheduled",
  cron: "15 * * * *",
  queue: almetiaDbQueue,
  run: async () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
      throw new Error("DATABASE_URL is required for feeds.poll_scheduled task");
    }
    const transportSelection = selectTransport(process.env);
    if (!transportSelection.ok) {
      throw new Error(transportSelection.message);
    }
    const spaceDb = bootSpaceDb({ connectionString: databaseUrl, max: 2 });
    try {
      const result = await executePollScheduledFeeds({
        spaceDb,
        jobTransport: transportSelection.transport,
      });
      logInfo("task.feeds.poll_scheduled.done", {
        scannedFeeds: result.scannedFeeds,
        dispatchedJobs: result.dispatchedJobs,
        skippedLapsed: result.skippedLapsed,
      });
      return result;
    } finally {
      await spaceDb.close();
    }
  },
});
