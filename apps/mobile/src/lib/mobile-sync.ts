import type { ReviewRating } from "@almetia/schemas";
import {
  flushOutbox as flushSyncOutbox,
  type LocalSpaceStore,
  type OutboxReport,
  pullSpacePages,
  type SyncCursor,
  type SyncCursorState,
  type SyncFailed,
  type SyncFetch,
} from "@almetia/sqlite-sync";
import {
  buildDailyRecallWidgetProps,
  type DailyRecallWidgetProps,
} from "./widget-props";

export type { OutboxReport, SyncCursor, SyncFailed };
export {
  classifyOutboxReply,
  computeNextAttemptIso,
  computeOutboxBackoffMs,
  OUTBOX_BASE_BACKOFF_MS,
  OUTBOX_MAX_BACKOFF_ATTEMPTS,
  OUTBOX_MAX_BACKOFF_MS,
  type OutboxReplyAction,
} from "@almetia/sqlite-sync";

export interface MobileSyncOptions {
  readonly store: LocalSpaceStore;
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly spaceId?: string;
  readonly fetchFn?: SyncFetch;
  readonly nowIso?: string;
  readonly limit?: number;
  readonly maxPages?: number;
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

let syncQueueTail: Promise<void> = Promise.resolve();

function serializeMobileSync<T>(operation: () => Promise<T>): Promise<T> {
  const next = syncQueueTail.then(operation, operation);
  syncQueueTail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function pullMobileDeltaUnlocked(options: MobileSyncOptions): Promise<{
  readonly stats: SyncCursorState;
  readonly widgetProps: DailyRecallWidgetProps;
  readonly pagesPulled: number;
}> {
  const result = await pullSpacePages(options);
  const dueCards = options.store.listDueRecallCards(options.nowIso, 15);
  const widgetProps = buildDailyRecallWidgetProps(dueCards);
  return {
    stats: result.stats,
    widgetProps,
    pagesPulled: result.pagesPulled,
  };
}

async function syncMobileSpaceUnlocked(
  options: MobileSyncOptions,
): Promise<MobileSyncResult> {
  const flushed = await flushSyncOutbox(options);
  const pulled = await pullMobileDeltaUnlocked(options);
  return {
    flushedCount: flushed.flushedCount,
    failedCount: flushed.failedCount,
    queuedCount: flushed.queuedCount,
    requiresSignIn: flushed.requiresSignIn,
    stats: pulled.stats,
    widgetProps: pulled.widgetProps,
  };
}

export async function flushOutbox(
  options: MobileSyncOptions,
): Promise<OutboxReport> {
  return serializeMobileSync(() => flushSyncOutbox(options));
}

export async function pullMobileDelta(options: MobileSyncOptions): Promise<{
  readonly stats: SyncCursorState;
  readonly widgetProps: DailyRecallWidgetProps;
  readonly pagesPulled: number;
}> {
  return serializeMobileSync(() => pullMobileDeltaUnlocked(options));
}

export async function syncMobileSpace(
  options: MobileSyncOptions,
): Promise<MobileSyncResult> {
  return serializeMobileSync(() => syncMobileSpaceUnlocked(options));
}
