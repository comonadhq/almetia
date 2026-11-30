import type { ReviewRating } from "@almetia/schemas";
import {
  compareSyncCursor,
  type LocalSpaceStore,
  type SyncCursor,
  type SyncCursorState,
  SyncDeltaPayloadSchema,
} from "@almetia/sqlite-sync";
import {
  classifyOutboxReply,
  computeNextAttemptIso,
  type MobileFetch,
  readResponseReason,
} from "./outbox-policy";
import {
  buildDailyRecallWidgetProps,
  type DailyRecallWidgetProps,
} from "./widget-props";

export type { SyncCursor };
export {
  classifyOutboxReply,
  computeNextAttemptIso,
  computeOutboxBackoffMs,
  OUTBOX_BASE_BACKOFF_MS,
  OUTBOX_MAX_BACKOFF_ATTEMPTS,
  OUTBOX_MAX_BACKOFF_MS,
  type OutboxReplyAction,
} from "./outbox-policy";

export interface SyncFailed {
  readonly kind: "sync_failed";
  readonly status: number;
  readonly message: string;
}

export interface MobileSyncOptions {
  readonly store: LocalSpaceStore;
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly spaceId?: string;
  readonly fetchFn?: MobileFetch;
  readonly nowIso?: string;
  readonly limit?: number;
  readonly maxPages?: number;
}

export interface OutboxReport {
  readonly flushedCount: number;
  readonly failedCount: number;
  readonly queuedCount: number;
  readonly requiresSignIn: boolean;
}

export type FlushedOutboxResult = OutboxReport;

export interface MobileSyncResult {
  readonly flushedCount: number;
  readonly failedCount: number;
  readonly queuedCount: number;
  readonly requiresSignIn: boolean;
  readonly stats: SyncCursorState;
  readonly widgetProps: DailyRecallWidgetProps;
}

export function queueOfflineHighlight(
  store: LocalSpaceStore,
  input: {
    readonly id: string;
    readonly documentId: string;
    readonly text: string;
    readonly note?: string;
    readonly color?: string;
    readonly spaceId?: string;
  },
): void {
  store.enqueueOutbox(
    input.id,
    "create_highlight",
    {
      documentId: input.documentId,
      text: input.text,
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(input.color !== undefined ? { color: input.color } : {}),
    },
    input.spaceId !== undefined ? { spaceId: input.spaceId } : undefined,
  );
}

export function queueOfflineReview(
  store: LocalSpaceStore,
  input: {
    readonly id: string;
    readonly cardId: string;
    readonly rating: ReviewRating;
    readonly reviewDurationMs?: number;
    readonly spaceId?: string;
  },
): void {
  store.enqueueOutbox(
    input.id,
    "submit_review",
    {
      cardId: input.cardId,
      rating: input.rating,
      ...(input.reviewDurationMs !== undefined
        ? { reviewDurationMs: input.reviewDurationMs }
        : {}),
    },
    input.spaceId !== undefined ? { spaceId: input.spaceId } : undefined,
  );
}

export async function flushOutbox(
  options: MobileSyncOptions,
): Promise<OutboxReport> {
  const fetchFn: MobileFetch =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const base = options.apiBaseUrl.replace(/\/$/, "");
  const activeSpaceId =
    options.spaceId ?? options.store.getActiveSpaceId() ?? "";
  const nowIso = options.nowIso ?? new Date().toISOString();
  const items = options.store.listOutbox({
    spaceId: activeSpaceId,
    status: "queued",
    dueBeforeIso: nowIso,
  });

  let flushedCount = 0;
  let failedCount = 0;
  let queuedCount = 0;
  let requiresSignIn = false;

  for (const item of items) {
    const endpoint =
      item.kind === "save_url"
        ? "/v1/documents/save-url"
        : item.kind === "create_highlight"
          ? "/v1/highlights"
          : "/v1/recall/review";
    try {
      const resp = await fetchFn(`${base}${endpoint}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${options.authToken}`,
        },
        body: item.payload_json,
      });
      if (resp.ok) {
        options.store.deleteOutboxItem(item.id);
        flushedCount += 1;
        continue;
      }

      const reason = await readResponseReason(resp);
      const action = classifyOutboxReply(resp.status, reason);

      switch (action.kind) {
        case "succeeded":
          options.store.deleteOutboxItem(item.id);
          flushedCount += 1;
          break;
        case "failed":
          options.store.markFailed(item.id, action.reason);
          failedCount += 1;
          break;
        case "auth_required": {
          const nextAttempt = computeNextAttemptIso(nowIso, item.attempt_count);
          options.store.scheduleRetry(item.id, nextAttempt, action.reason);
          queuedCount += 1;
          requiresSignIn = true;
          break;
        }
        case "retry_backoff": {
          const nextAttempt = computeNextAttemptIso(
            nowIso,
            item.attempt_count,
            resp.headers.get("retry-after"),
          );
          options.store.scheduleRetry(item.id, nextAttempt, action.reason);
          queuedCount += 1;
          break;
        }
        default: {
          const unhandled: never = action;
          return unhandled;
        }
      }
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : "Network request failed";
      const nextAttempt = computeNextAttemptIso(nowIso, item.attempt_count);
      options.store.scheduleRetry(item.id, nextAttempt, reason);
      queuedCount += 1;
    }
  }

  return { flushedCount, failedCount, queuedCount, requiresSignIn };
}

export async function pullMobileDelta(options: MobileSyncOptions): Promise<{
  readonly stats: SyncCursorState;
  readonly widgetProps: DailyRecallWidgetProps;
  readonly pagesPulled: number;
}> {
  const fetchFn: MobileFetch =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const base = options.apiBaseUrl.replace(/\/$/, "");
  const limit = options.limit ?? 200;
  const maxPages = options.maxPages ?? 1_000;

  let cursor = options.store.getSyncCursor();
  let stats = options.store.getStats();
  let pagesPulled = 0;

  while (pagesPulled < maxPages) {
    const resp = await fetchFn(
      `${base}/v1/sync/pull?sinceXid=${cursor.xid}&sinceSeq=${cursor.seq}&limit=${limit}`,
      {
        headers: {
          authorization: `Bearer ${options.authToken}`,
        },
      },
    );
    if (!resp.ok) {
      throw new Error(`Mobile sync pull failed with HTTP ${resp.status}`);
    }
    const delta = SyncDeltaPayloadSchema.parse(await resp.json());
    stats = options.store.applyDelta(delta);
    pagesPulled += 1;
    if (!delta.hasMore) {
      const dueCards = options.store.listDueRecallCards(options.nowIso, 15);
      const widgetProps = buildDailyRecallWidgetProps(dueCards);
      return { stats, widgetProps, pagesPulled };
    }
    const nextCursor = options.store.getSyncCursor();
    if (compareSyncCursor(nextCursor, cursor) <= 0) {
      throw new Error(
        "Mobile sync pull cursor did not advance while hasMore was true",
      );
    }
    cursor = nextCursor;
  }

  throw new Error(`Mobile sync pull exceeded maximum page limit (${maxPages})`);
}

export async function syncMobileSpace(
  options: MobileSyncOptions,
): Promise<MobileSyncResult> {
  const flushed = await flushOutbox(options);
  const pulled = await pullMobileDelta(options);
  return {
    flushedCount: flushed.flushedCount,
    failedCount: flushed.failedCount,
    queuedCount: flushed.queuedCount,
    requiresSignIn: flushed.requiresSignIn,
    stats: pulled.stats,
    widgetProps: pulled.widgetProps,
  };
}
