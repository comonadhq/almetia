import { bootSpaceDb, type SpaceDb } from "@almetia/db";
import { logError, logInfo } from "@almetia/logger";
import { MEDIA_BUCKET } from "@almetia/schemas";
import { schedules } from "@trigger.dev/sdk/v3";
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
}

function encodeStorageKey(storageKey: string): string {
  return storageKey
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function isStorageNotFoundPayload(status: number, bodyText: string): boolean {
  if (status === 404) return true;
  if (status !== 400) return false;
  const lowered = bodyText.toLowerCase();
  return (
    lowered.includes("not_found") ||
    lowered.includes("object not found") ||
    lowered.includes('"statuscode":"404"')
  );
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
    if (isStorageNotFoundPayload(response.status, bodyText)) {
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

  const expiredRows =
    explicitNowIso !== null
      ? await deps.spaceDb.client<{ readonly expired_count: number }[]>`
          select private.expire_stale_document_media(
            ${expireBatchLimit}::integer,
            ${explicitNowIso}::timestamptz
          ) as expired_count
        `
      : await deps.spaceDb.client<{ readonly expired_count: number }[]>`
          select private.expire_stale_document_media(
            ${expireBatchLimit}::integer
          ) as expired_count
        `;
  const expiredCount = Number(expiredRows[0]?.expired_count ?? 0);

  let claimedCount = 0;
  let purgedCount = 0;
  let retriedCount = 0;
  let failedCount = 0;

  for (let batchIdx = 0; batchIdx < maxBatches; batchIdx += 1) {
    const claimed =
      explicitNowIso !== null
        ? await deps.spaceDb.client<ClaimedPurgeRow[]>`
            select id, space_id, media_id, storage_key, reason, attempts
            from private.claim_media_purge_batch(
              ${purgeBatchLimit}::integer,
              ${leaseSeconds}::integer,
              ${explicitNowIso}::timestamptz
            )
          `
        : await deps.spaceDb.client<ClaimedPurgeRow[]>`
            select id, space_id, media_id, storage_key, reason, attempts
            from private.claim_media_purge_batch(
              ${purgeBatchLimit}::integer,
              ${leaseSeconds}::integer
            )
          `;

    if (claimed.length === 0) {
      break;
    }

    claimedCount += claimed.length;

    for (const item of claimed) {
      const outcome = await deleteObject(item.storage_key);
      if (outcome.ok) {
        if (explicitNowIso !== null) {
          await deps.spaceDb.client`
            select private.complete_media_purge(
              ${item.id}::uuid,
              ${explicitNowIso}::timestamptz
            )
          `;
        } else {
          await deps.spaceDb.client`
            select private.complete_media_purge(${item.id}::uuid)
          `;
        }
        purgedCount += 1;
      } else {
        const failRows =
          explicitNowIso !== null
            ? await deps.spaceDb.client<
                { readonly next_status: string | null }[]
              >`
                select private.fail_media_purge(
                  ${item.id}::uuid,
                  ${outcome.message},
                  ${maxAttempts}::integer,
                  ${explicitNowIso}::timestamptz
                ) as next_status
              `
            : await deps.spaceDb.client<
                { readonly next_status: string | null }[]
              >`
                select private.fail_media_purge(
                  ${item.id}::uuid,
                  ${outcome.message},
                  ${maxAttempts}::integer
                ) as next_status
              `;
        const nextStatus = failRows[0]?.next_status ?? "pending";
        if (nextStatus === "failed") {
          failedCount += 1;
          logError("task.media.purge_failed_terminal", {
            purgeId: item.id,
            spaceId: item.space_id,
            mediaId: item.media_id,
            attempts: item.attempts + 1,
            error: outcome.message,
          });
        } else {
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
