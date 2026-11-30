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
import { z } from "zod";
import { performMobileSpaceSwitch } from "./auth/sign-out";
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

const SpaceMeResponseSchema = z.object({
  id: z.string().min(1),
});

export type MobileSyncSpaceSwitchResult =
  | { readonly status: "unchanged"; readonly store: LocalSpaceStore }
  | { readonly status: "switched"; readonly store: LocalSpaceStore }
  | { readonly status: "cancelled" };

export interface MobileSyncOptions {
  readonly store: LocalSpaceStore;
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly spaceId?: string;
  readonly fetchFn?: SyncFetch;
  readonly nowIso?: string;
  readonly limit?: number;
  readonly maxPages?: number;
  readonly switchSpace?: (
    nextSpaceId: string,
  ) => Promise<MobileSyncSpaceSwitchResult> | MobileSyncSpaceSwitchResult;
  readonly resetWidget?: () => Promise<void> | void;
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

export interface MobilePullResult {
  readonly stats: SyncCursorState;
  readonly widgetProps: DailyRecallWidgetProps;
  readonly pagesPulled: number;
  readonly requiresSignIn: boolean;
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

type ResolvedMobileSpace =
  | { readonly kind: "resolved"; readonly spaceId: string }
  | { readonly kind: "auth_required"; readonly status: 401 | 403 };

async function resolveAuthenticatedSpace(
  options: Pick<MobileSyncOptions, "apiBaseUrl" | "authToken" | "fetchFn">,
): Promise<ResolvedMobileSpace> {
  const fetchFn: SyncFetch =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const base = options.apiBaseUrl.replace(/\/$/, "");
  const resp = await fetchFn(`${base}/v1/space/me`, {
    headers: {
      authorization: `Bearer ${options.authToken}`,
    },
  });
  if (resp.status === 401 || resp.status === 403) {
    return { kind: "auth_required", status: resp.status };
  }
  if (!resp.ok) {
    throw new Error(`Mobile Space lookup failed with HTTP ${resp.status}`);
  }
  const parsed = SpaceMeResponseSchema.parse(await resp.json());
  return { kind: "resolved", spaceId: parsed.id };
}

type PreparedMobileSpace =
  | {
      readonly kind: "ready";
      readonly spaceId: string;
      readonly store: LocalSpaceStore;
    }
  | { readonly kind: "auth_required" };

async function prepareMobileSyncSpace(
  options: MobileSyncOptions,
): Promise<PreparedMobileSpace> {
  const resolved = await resolveAuthenticatedSpace(options);
  if (resolved.kind === "auth_required") {
    return { kind: "auth_required" };
  }
  if (options.switchSpace !== undefined) {
    const switched = await options.switchSpace(resolved.spaceId);
    if (switched.status === "cancelled") {
      throw new Error("Mobile Space switch was cancelled");
    }
    return {
      kind: "ready",
      spaceId: resolved.spaceId,
      store: switched.store,
    };
  }
  const outcome = await performMobileSpaceSwitch({
    store: options.store,
    nextSpaceId: resolved.spaceId,
    force: true,
    clearSessionKeys: false,
    ...(options.resetWidget !== undefined
      ? { resetWidget: options.resetWidget }
      : {}),
  });
  if (outcome.status === "cancelled") {
    throw new Error("Mobile Space switch was cancelled");
  }
  return {
    kind: "ready",
    spaceId: resolved.spaceId,
    store: options.store,
  };
}

async function pullMobileDeltaPrepared(
  options: MobileSyncOptions,
  store: LocalSpaceStore,
): Promise<MobilePullResult> {
  const result = await pullSpacePages({ ...options, store });
  const dueCards = store.listDueRecallCards(options.nowIso, 15);
  const widgetProps = buildDailyRecallWidgetProps(dueCards);
  return {
    stats: result.stats,
    widgetProps,
    pagesPulled: result.pagesPulled,
    requiresSignIn: result.requiresSignIn,
  };
}

async function syncMobileSpaceUnlocked(
  options: MobileSyncOptions,
): Promise<MobileSyncResult> {
  const prepared = await prepareMobileSyncSpace(options);
  if (prepared.kind === "auth_required") {
    const dueCards = options.store.listDueRecallCards(options.nowIso, 15);
    return {
      flushedCount: 0,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: true,
      stats: options.store.getStats(),
      widgetProps: buildDailyRecallWidgetProps(dueCards),
    };
  }
  const flushed = await flushSyncOutbox({
    ...options,
    store: prepared.store,
    spaceId: prepared.spaceId,
  });
  if (flushed.requiresSignIn) {
    const dueCards = prepared.store.listDueRecallCards(options.nowIso, 15);
    return {
      flushedCount: flushed.flushedCount,
      failedCount: flushed.failedCount,
      queuedCount: flushed.queuedCount,
      requiresSignIn: true,
      stats: prepared.store.getStats(),
      widgetProps: buildDailyRecallWidgetProps(dueCards),
    };
  }
  const pulled = await pullMobileDeltaPrepared(options, prepared.store);
  return {
    flushedCount: flushed.flushedCount,
    failedCount: flushed.failedCount,
    queuedCount: flushed.queuedCount,
    requiresSignIn: pulled.requiresSignIn,
    stats: pulled.stats,
    widgetProps: pulled.widgetProps,
  };
}

export async function flushOutbox(
  options: MobileSyncOptions,
): Promise<OutboxReport> {
  return serializeMobileSync(async () => {
    const prepared = await prepareMobileSyncSpace(options);
    if (prepared.kind === "auth_required") {
      return {
        flushedCount: 0,
        failedCount: 0,
        queuedCount: 0,
        requiresSignIn: true,
      };
    }
    return flushSyncOutbox({
      ...options,
      store: prepared.store,
      spaceId: prepared.spaceId,
    });
  });
}

export async function pullMobileDelta(
  options: MobileSyncOptions,
): Promise<MobilePullResult> {
  return serializeMobileSync(async () => {
    const prepared = await prepareMobileSyncSpace(options);
    if (prepared.kind === "auth_required") {
      const dueCards = options.store.listDueRecallCards(options.nowIso, 15);
      return {
        stats: options.store.getStats(),
        widgetProps: buildDailyRecallWidgetProps(dueCards),
        pagesPulled: 0,
        requiresSignIn: true,
      };
    }
    return pullMobileDeltaPrepared(options, prepared.store);
  });
}

export async function syncMobileSpace(
  options: MobileSyncOptions,
): Promise<MobileSyncResult> {
  return serializeMobileSync(() => syncMobileSpaceUnlocked(options));
}
