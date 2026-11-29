import type { ReviewRating } from "@almetia/schemas";
import {
  type LocalSpaceStore,
  type SyncCursorState,
  SyncDeltaPayloadSchema,
} from "@almetia/sqlite-sync";
import type { MobileFetch } from "./share-capture";
import {
  buildDailyRecallWidgetProps,
  type DailyRecallWidgetProps,
} from "./widget-props";

export interface MobileSyncOptions {
  readonly store: LocalSpaceStore;
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly fetchFn?: MobileFetch;
  readonly nowIso?: string;
}

export interface FlushedOutboxResult {
  readonly flushedCount: number;
  readonly failedCount: number;
}

export interface MobileSyncResult {
  readonly flushedCount: number;
  readonly failedCount: number;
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
  },
): void {
  store.enqueueOutbox(input.id, "create_highlight", {
    documentId: input.documentId,
    text: input.text,
    ...(input.note !== undefined ? { note: input.note } : {}),
    ...(input.color !== undefined ? { color: input.color } : {}),
  });
}

export function queueOfflineReview(
  store: LocalSpaceStore,
  input: {
    readonly id: string;
    readonly cardId: string;
    readonly rating: ReviewRating;
    readonly reviewDurationMs?: number;
  },
): void {
  store.enqueueOutbox(input.id, "submit_review", {
    cardId: input.cardId,
    rating: input.rating,
    ...(input.reviewDurationMs !== undefined
      ? { reviewDurationMs: input.reviewDurationMs }
      : {}),
  });
}

export async function flushOutbox(
  options: MobileSyncOptions,
): Promise<FlushedOutboxResult> {
  const fetchFn: MobileFetch =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const base = options.apiBaseUrl.replace(/\/$/, "");
  const items = options.store.listOutbox();
  let flushedCount = 0;
  let failedCount = 0;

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
      } else {
        failedCount += 1;
      }
    } catch {
      failedCount += 1;
    }
  }

  return { flushedCount, failedCount };
}

export async function pullMobileDelta(options: MobileSyncOptions): Promise<{
  readonly stats: SyncCursorState;
  readonly widgetProps: DailyRecallWidgetProps;
}> {
  const fetchFn: MobileFetch =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const base = options.apiBaseUrl.replace(/\/$/, "");
  const sinceSeq = options.store.getCursor();
  const resp = await fetchFn(
    `${base}/v1/sync/pull?sinceSeq=${sinceSeq}&limit=200`,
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
  const stats = options.store.applyDelta(delta);
  const dueCards = options.store.listDueRecallCards(options.nowIso, 15);
  const widgetProps = buildDailyRecallWidgetProps(dueCards);
  return { stats, widgetProps };
}

export async function syncMobileSpace(
  options: MobileSyncOptions,
): Promise<MobileSyncResult> {
  const flushed = await flushOutbox(options);
  const pulled = await pullMobileDelta(options);
  return {
    flushedCount: flushed.flushedCount,
    failedCount: flushed.failedCount,
    stats: pulled.stats,
    widgetProps: pulled.widgetProps,
  };
}
