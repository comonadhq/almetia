import { bootSpaceDb, type SpaceDb } from "@almetia/db";
import {
  claimSnapshotMediaRehost,
  createRehostStorageClient,
  markSnapshotMediaRehostDispatched,
  type RehostSnapshotMediaDeps,
  type RehostSnapshotMediaInput,
  type RehostSnapshotMediaOutcome,
  rehostSnapshotMedia,
  type RehostStorageClient,
  revertUnconfirmedFollowUpClaim,
} from "@almetia/domain-ingestion";
import {
  dispatchJobResult,
  JOB_SCHEMAS,
  type JobTransport,
  selectTransport,
} from "@almetia/jobs";
import { logError, logInfo } from "@almetia/logger";
import {
  encodeStorageKey,
  isStorageObjectNotFound,
  MEDIA_BUCKET,
} from "@almetia/schemas";
import { schedules, schemaTask } from "@trigger.dev/sdk/v3";
import { almetiaDbQueue } from "./documents";

const DEFAULT_EXPIRE_BATCH_LIMIT = 200;
const DEFAULT_PURGE_BATCH_LIMIT = 50;
const DEFAULT_MAX_BATCHES = 5;
const DEFAULT_LEASE_SECONDS = 300;
const DEFAULT_MAX_ATTEMPTS = 10;
const DEFAULT_STORAGE_TIMEOUT_MS = 15_000;

export type PurgeDeleteOutcome =
  | { readonly ok: true; readonly alreadyAbsent: boolean }
  | { readonly ok: false; readonly message: string };

export type DeleteStorageObjectFn = (
  storageKey: string,
) => Promise<PurgeDeleteOutcome>;

export interface MediaPurgeSweepDeps {
  readonly spaceDb: SpaceDb;
  readonly supabaseUrl?: string | undefined;
  readonly supabaseServiceRoleKey?: string | undefined;
  readonly deleteObject?: DeleteStorageObjectFn | undefined;
  readonly fetchFn?: typeof fetch | undefined;
  readonly expireBatchLimit?: number | undefined;
  readonly purgeBatchLimit?: number | undefined;
  readonly maxBatches?: number | undefined;
  readonly leaseSeconds?: number | undefined;
  readonly maxAttempts?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export interface MediaPurgeSweepResult {
  readonly expiredCount: number;
  readonly claimedCount: number;
  readonly purgedCount: number;
  readonly retriedCount: number;
  readonly failedCount: number;
}

interface ClaimedPurgeRow {
  readonly id: string;
  readonly space_id: string;
  readonly media_id: string;
  readonly storage_key: string;
  readonly reason: string;
  readonly attempts: number;
  readonly lease_token: string;
}

export function createStorageDeleteFn(input: {
  readonly supabaseUrl: string;
  readonly supabaseServiceRoleKey: string;
  readonly fetchFn?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
}): DeleteStorageObjectFn {
  const baseUrl = input.supabaseUrl.trim().replace(/\/+$/, "");
  const serviceKey = input.supabaseServiceRoleKey.trim();
  const fetchFn = input.fetchFn ?? fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_STORAGE_TIMEOUT_MS;

  return async (storageKey: string): Promise<PurgeDeleteOutcome> => {
    const endpoint = `${baseUrl}/storage/v1/object/${MEDIA_BUCKET}/${encodeStorageKey(storageKey)}`;
    let response: Response;
    try {
      response = await fetchFn(endpoint, {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${serviceKey}`,
          apikey: serviceKey,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : "network error";
      return { ok: false, message: `Storage delete failed: ${detail}` };
    }

    if (response.ok) {
      return { ok: true, alreadyAbsent: false };
    }

    const bodyText = await response.text().catch(() => "");
    if (isStorageObjectNotFound(response.status, bodyText)) {
      return { ok: true, alreadyAbsent: true };
    }

    return {
      ok: false,
      message: `Storage delete failed with HTTP ${String(response.status)}${bodyText.length > 0 ? `: ${bodyText.slice(0, 200)}` : ""}`,
    };
  };
}

/** Expires stale pending/unattached Document Media and drains bounded leased batches from private.document_media_purge_queue. */
export async function executeMediaPurgeSweep(
  deps: MediaPurgeSweepDeps,
): Promise<MediaPurgeSweepResult> {
  let deleteObject = deps.deleteObject;
  if (deleteObject === undefined) {
    const supabaseUrl = deps.supabaseUrl?.trim() ?? "";
    const supabaseServiceRoleKey = deps.supabaseServiceRoleKey?.trim() ?? "";
    if (supabaseUrl.length === 0 || supabaseServiceRoleKey.length === 0) {
      throw new Error(
        "SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for media.purge_scheduled",
      );
    }
    deleteObject = createStorageDeleteFn({
      supabaseUrl,
      supabaseServiceRoleKey,
      fetchFn: deps.fetchFn,
      timeoutMs: deps.timeoutMs,
    });
  }

  const explicitNowIso =
    deps.nowMs !== undefined ? new Date(deps.nowMs()).toISOString() : null;
  const expireBatchLimit = deps.expireBatchLimit ?? DEFAULT_EXPIRE_BATCH_LIMIT;
  const purgeBatchLimit = deps.purgeBatchLimit ?? DEFAULT_PURGE_BATCH_LIMIT;
  const maxBatches = deps.maxBatches ?? DEFAULT_MAX_BATCHES;
  const leaseSeconds = deps.leaseSeconds ?? DEFAULT_LEASE_SECONDS;
  const maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;

  const expiredRows = await deps.spaceDb.client<
    { readonly expired_count: number }[]
  >`
    select private.expire_stale_document_media(
      ${expireBatchLimit}::integer,
      ${explicitNowIso}::timestamptz
    ) as expired_count
  `;
  const expiredCount = Number(expiredRows[0]?.expired_count ?? 0);

  let claimedCount = 0;
  let purgedCount = 0;
  let retriedCount = 0;
  let failedCount = 0;

  for (let batchIdx = 0; batchIdx < maxBatches; batchIdx += 1) {
    const claimed = await deps.spaceDb.client<ClaimedPurgeRow[]>`
      select id, space_id, media_id, storage_key, reason, attempts, lease_token
      from private.claim_media_purge_batch(
        ${purgeBatchLimit}::integer,
        ${leaseSeconds}::integer,
        ${explicitNowIso}::timestamptz
      )
    `;

    if (claimed.length === 0) {
      break;
    }

    claimedCount += claimed.length;

    for (const item of claimed) {
      const outcome = await deleteObject(item.storage_key);
      if (outcome.ok) {
        const completedRows = await deps.spaceDb.client<
          { readonly completed: boolean }[]
        >`
          select private.complete_media_purge(
            ${item.id}::uuid,
            ${item.lease_token}::uuid,
            ${explicitNowIso}::timestamptz
          ) as completed
        `;
        if (completedRows[0]?.completed === true) {
          purgedCount += 1;
        }
      } else {
        const failRows = await deps.spaceDb.client<
          { readonly next_status: string | null }[]
        >`
          select private.fail_media_purge(
            ${item.id}::uuid,
            ${item.lease_token}::uuid,
            ${outcome.message},
            ${maxAttempts}::integer,
            ${explicitNowIso}::timestamptz
          ) as next_status
        `;
        const nextStatus = failRows[0]?.next_status ?? null;
        if (nextStatus === "failed") {
          failedCount += 1;
          logError("task.media.purge_failed_terminal", {
            purgeId: item.id,
            spaceId: item.space_id,
            mediaId: item.media_id,
            attempts: item.attempts + 1,
            error: outcome.message,
          });
        } else if (nextStatus === "pending") {
          retriedCount += 1;
        }
      }
    }

    if (claimed.length < purgeBatchLimit) {
      break;
    }
  }

  return {
    expiredCount,
    claimedCount,
    purgedCount,
    retriedCount,
    failedCount,
  };
}

export const mediaPurgeScheduledTask = schedules.task({
  id: "media.purge_scheduled",
  cron: "*/5 * * * *",
  queue: almetiaDbQueue,
  run: async () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
      throw new Error(
        "DATABASE_URL is required for media.purge_scheduled task",
      );
    }
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (
      supabaseUrl === undefined ||
      supabaseUrl.trim().length === 0 ||
      supabaseServiceRoleKey === undefined ||
      supabaseServiceRoleKey.trim().length === 0
    ) {
      throw new Error(
        "SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for media.purge_scheduled task",
      );
    }

    const spaceDb = bootSpaceDb({ connectionString: databaseUrl, max: 2 });
    try {
      const result = await executeMediaPurgeSweep({
        spaceDb,
        supabaseUrl,
        supabaseServiceRoleKey,
      });
      logInfo("task.media.purge_scheduled.done", {
        expiredCount: result.expiredCount,
        claimedCount: result.claimedCount,
        purgedCount: result.purgedCount,
        retriedCount: result.retriedCount,
        failedCount: result.failedCount,
      });
      return result;
    } finally {
      await spaceDb.close();
    }
  },
});

export interface ExecuteRehostSnapshotMediaDeps {
  readonly spaceDb: SpaceDb;
  readonly supabaseUrl?: string | undefined;
  readonly supabaseServiceRoleKey?: string | undefined;
  readonly storage?: RehostStorageClient | undefined;
  readonly fetchFn?: typeof fetch | undefined;
  readonly fetchBinary?: RehostSnapshotMediaDeps["fetchBinary"];
  readonly lookup?: RehostSnapshotMediaDeps["lookup"];
  readonly createConnection?: RehostSnapshotMediaDeps["createConnection"];
  readonly nowMs?: (() => number) | undefined;
  readonly deadlineMs?: number | undefined;
  readonly maxCandidates?: number | undefined;
  readonly maxTotalBytes?: number | undefined;
  readonly imageTimeoutMs?: number | undefined;
  readonly concurrency?: number | undefined;
  readonly jobTransport?: JobTransport | undefined;
}

/** Executes IDs-only document.rehost_media against Storage and Postgres with bounded caps and fenced claims. */
export async function executeRehostSnapshotMedia(
  payload: RehostSnapshotMediaInput,
  deps: ExecuteRehostSnapshotMediaDeps,
): Promise<RehostSnapshotMediaOutcome> {
  let storage = deps.storage;
  if (storage === undefined) {
    const supabaseUrl = deps.supabaseUrl?.trim() ?? "";
    const supabaseServiceRoleKey = deps.supabaseServiceRoleKey?.trim() ?? "";
    if (supabaseUrl.length === 0 || supabaseServiceRoleKey.length === 0) {
      throw new Error(
        "SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for document.rehost_media",
      );
    }
    storage = createRehostStorageClient({
      supabaseUrl,
      supabaseServiceRoleKey,
      fetchFn: deps.fetchFn,
      timeoutMs: deps.imageTimeoutMs,
    });
  }
  const outcome = await rehostSnapshotMedia(payload, {
    spaceDb: deps.spaceDb,
    storage,
    fetchBinary: deps.fetchBinary,
    lookup: deps.lookup,
    createConnection: deps.createConnection,
    nowMs: deps.nowMs,
    deadlineMs: deps.deadlineMs,
    maxCandidates: deps.maxCandidates,
    maxTotalBytes: deps.maxTotalBytes,
    imageTimeoutMs: deps.imageTimeoutMs,
    concurrency: deps.concurrency,
  });

  if (outcome.status === "partial" && deps.jobTransport !== undefined) {
    const followUpClaim = await claimSnapshotMediaRehost(deps.spaceDb, {
      spaceId: payload.spaceId,
      documentId: payload.documentId,
      snapshotId: payload.snapshotId,
      expectedPriorClaimToken: outcome.claimToken,
      nowMs: deps.nowMs,
    }).catch(() => null);
    if (followUpClaim !== null && followUpClaim.claimed) {
      const dispatched = await dispatchJobResult(
        deps.jobTransport,
        "document.rehost_media",
        {
          spaceId: payload.spaceId,
          documentId: payload.documentId,
          snapshotId: payload.snapshotId,
          claimToken: followUpClaim.claimToken,
        },
        { retryNonce: followUpClaim.claimToken },
      );
      if (dispatched.ok) {
        await markSnapshotMediaRehostDispatched(deps.spaceDb, {
          spaceId: payload.spaceId,
          documentId: payload.documentId,
          claimToken: followUpClaim.claimToken,
        }).catch(() => undefined);
      } else {
        await revertUnconfirmedFollowUpClaim(deps.spaceDb, {
          spaceId: payload.spaceId,
          documentId: payload.documentId,
          snapshotId: payload.snapshotId,
          claimToken: followUpClaim.claimToken,
          priorClaimToken: outcome.claimToken,
          nowMs: deps.nowMs,
        }).catch(() => undefined);
        throw new Error(
          `Failed to enqueue follow-up document.rehost_media job: ${dispatched.error.message}`,
        );
      }
    }
  }

  return outcome;
}

export const documentRehostMediaTask = schemaTask({
  id: "document.rehost_media",
  queue: almetiaDbQueue,
  schema: JOB_SCHEMAS["document.rehost_media"],
  run: async (payload) => {
    const databaseUrl = process.env.DATABASE_URL;
    if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
      throw new Error(
        "DATABASE_URL is required for document.rehost_media task",
      );
    }
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (
      supabaseUrl === undefined ||
      supabaseUrl.trim().length === 0 ||
      supabaseServiceRoleKey === undefined ||
      supabaseServiceRoleKey.trim().length === 0
    ) {
      throw new Error(
        "SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for document.rehost_media task",
      );
    }

    const spaceDb = bootSpaceDb({ connectionString: databaseUrl, max: 2 });
    const transportResult = selectTransport(process.env);
    const jobTransport = transportResult.ok
      ? transportResult.transport
      : undefined;
    try {
      const outcome = await executeRehostSnapshotMedia(payload, {
        spaceDb,
        supabaseUrl,
        supabaseServiceRoleKey,
        ...(jobTransport !== undefined ? { jobTransport } : {}),
      });
      logInfo("task.document.rehost_media.done", {
        spaceId: payload.spaceId,
        documentId: payload.documentId,
        snapshotId: payload.snapshotId,
        status: outcome.status,
      });
      return outcome;
    } finally {
      await spaceDb.close();
    }
  },
});
