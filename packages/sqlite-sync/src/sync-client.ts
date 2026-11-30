import { z } from "zod";
import { type SyncCursor, SyncDeltaPayloadSchema } from "./schema";
import {
  type AcknowledgedRecallCardUpdate,
  compareSyncCursor,
  type LocalSpaceStore,
  type OutboxItem,
  type SyncCursorState,
} from "./store";

export type SyncFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export const OUTBOX_BASE_BACKOFF_MS = 1_000;
export const OUTBOX_MAX_BACKOFF_MS = 300_000;
export const OUTBOX_MAX_BACKOFF_ATTEMPTS = 10;

const ErrorPayloadSchema = z.object({
  message: z.string().min(1).optional(),
  error: z.string().min(1).optional(),
});

const ReviewOutboxPayloadSchema = z.object({
  cardId: z.string().min(1),
});

const ReviewResponseSchema = z.object({
  card: z
    .object({
      id: z.string().min(1).optional(),
      mode: z.string().min(1).optional(),
      dueAt: z.string().min(1).optional(),
      due: z.string().min(1).optional(),
      reps: z.number().int().nonnegative().optional(),
      syncSeq: z.number().int().nonnegative().optional(),
      syncXid: z.number().int().nonnegative().optional(),
    })
    .optional(),
  deduplicated: z.boolean().optional(),
});

interface AcknowledgedReviewResponse {
  readonly cardUpdate?: AcknowledgedRecallCardUpdate;
  readonly reviewedCursor?: SyncCursor;
  readonly deduplicated?: boolean;
}

function parseReviewOutboxCardId(payloadJson: string): string | undefined {
  try {
    const parsed = ReviewOutboxPayloadSchema.safeParse(JSON.parse(payloadJson));
    return parsed.success ? parsed.data.cardId : undefined;
  } catch {
    return undefined;
  }
}

async function parseAcknowledgedReviewResponse(
  resp: Response,
  signal?: AbortSignal,
): Promise<AcknowledgedReviewResponse | undefined> {
  try {
    const rawText = (await raceWithAbortSignal(resp.text(), signal)).trim();
    if (rawText.length === 0) {
      return undefined;
    }
    const parsed = ReviewResponseSchema.safeParse(JSON.parse(rawText));
    if (!parsed.success) {
      return undefined;
    }
    const card = parsed.data.card;
    const dueAt = card?.dueAt ?? card?.due;
    const cardUpdate: AcknowledgedRecallCardUpdate = {
      ...(dueAt !== undefined ? { dueAt } : {}),
      ...(card?.reps !== undefined ? { reps: card.reps } : {}),
      ...(card?.mode !== undefined ? { mode: card.mode } : {}),
    };
    const reviewedCursor: SyncCursor | undefined =
      card !== undefined &&
      (card.syncSeq !== undefined || card.syncXid !== undefined)
        ? { xid: card.syncXid ?? 0, seq: card.syncSeq ?? 0 }
        : undefined;
    const response: AcknowledgedReviewResponse = {
      ...(Object.keys(cardUpdate).length > 0 ? { cardUpdate } : {}),
      ...(reviewedCursor !== undefined ? { reviewedCursor } : {}),
      ...(parsed.data.deduplicated !== undefined
        ? { deduplicated: parsed.data.deduplicated }
        : {}),
    };
    return Object.keys(response).length > 0 ? response : undefined;
  } catch (error) {
    if (signal?.aborted || error instanceof SyncClientAbortedError) {
      throw error;
    }
    return undefined;
  }
}

function finalizeSucceededOutboxItem(params: {
  readonly store: LocalSpaceStore;
  readonly item: OutboxItem;
  readonly activeSpaceId: string;
  readonly nowIso: string;
  readonly reviewAck?: AcknowledgedReviewResponse | undefined;
}): void {
  if (params.item.kind === "submit_review") {
    const cardId = parseReviewOutboxCardId(params.item.payload_json);
    if (cardId !== undefined) {
      const spaceId =
        params.item.space_id.length > 0
          ? params.item.space_id
          : params.activeSpaceId;
      params.store.acknowledgeReviewOutboxItem({
        outboxId: params.item.id,
        cardId,
        spaceId,
        acknowledgedAtIso: params.nowIso,
        ...(params.reviewAck?.cardUpdate !== undefined
          ? { cardUpdate: params.reviewAck.cardUpdate }
          : {}),
        ...(params.reviewAck?.reviewedCursor !== undefined
          ? { reviewedCursor: params.reviewAck.reviewedCursor }
          : {}),
        ...(params.reviewAck?.deduplicated !== undefined
          ? { deduplicated: params.reviewAck.deduplicated }
          : {}),
      });
      return;
    }
  }
  params.store.deleteOutboxItem(params.item.id);
}

export type OutboxReplyAction =
  | { readonly kind: "succeeded" }
  | {
      readonly kind: "auth_required";
      readonly status: 401 | 403;
      readonly reason: string;
    }
  | {
      readonly kind: "retry_backoff";
      readonly status: number;
      readonly reason: string;
    }
  | {
      readonly kind: "failed";
      readonly status: number;
      readonly reason: string;
    };

export interface SyncFailed {
  readonly kind: "sync_failed";
  readonly status: number;
  readonly message: string;
}

export interface OutboxReport {
  readonly flushedCount: number;
  readonly failedCount: number;
  readonly queuedCount: number;
  readonly requiresSignIn: boolean;
}

export interface PullPagesOptions {
  readonly store: LocalSpaceStore;
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly fetchFn?: SyncFetch;
  readonly signal?: AbortSignal;
  readonly limit?: number;
  readonly maxPages?: number;
}

export interface PullPagesResult {
  readonly stats: SyncCursorState;
  readonly cursor: SyncCursor;
  readonly pagesPulled: number;
  readonly requiresSignIn: boolean;
  readonly authErrorStatus?: 401 | 403;
}

export interface FlushOutboxOptions {
  readonly store: LocalSpaceStore;
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly spaceId?: string;
  readonly fetchFn?: SyncFetch;
  readonly signal?: AbortSignal;
  readonly nowIso?: string;
}

export interface SyncSession {
  readonly store: LocalSpaceStore;
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly spaceId?: string;
  readonly fetchFn?: SyncFetch;
  readonly signal?: AbortSignal;
  readonly nowIso?: string;
  readonly limit?: number;
  readonly maxPages?: number;
}

export interface PulledSession {
  readonly session: SyncSession;
  readonly pull: PullPagesResult;
}

export interface SyncCycleReport {
  readonly pull: PullPagesResult;
  readonly outbox: OutboxReport;
}

export async function readResponseReason(resp: Response): Promise<string> {
  const prefix = `HTTP ${String(resp.status)}`;
  try {
    const rawText = (await resp.text()).trim();
    if (rawText.length === 0) return prefix;
    try {
      const parsed = ErrorPayloadSchema.safeParse(JSON.parse(rawText));
      if (parsed.success) {
        const detail = parsed.data.message ?? parsed.data.error;
        if (detail !== undefined) {
          return `${prefix}: ${detail}`;
        }
      }
    } catch {
      return `${prefix}: ${rawText.slice(0, 200)}`;
    }
    return `${prefix}: ${rawText.slice(0, 200)}`;
  } catch {
    return prefix;
  }
}

export function classifyOutboxReply(
  status: number,
  reason: string,
): OutboxReplyAction {
  if (status >= 200 && status < 300) {
    return { kind: "succeeded" };
  }
  if (status === 401 || status === 403) {
    return { kind: "auth_required", status, reason };
  }
  if (status === 408 || status === 429 || status >= 500) {
    return { kind: "retry_backoff", status, reason };
  }
  if (status >= 400 && status < 500) {
    return { kind: "failed", status, reason };
  }
  return { kind: "retry_backoff", status, reason };
}

export function computeOutboxBackoffMs(
  attemptCount: number,
  retryAfterHeader?: string | null,
): number {
  if (retryAfterHeader !== undefined && retryAfterHeader !== null) {
    const seconds = Number.parseInt(retryAfterHeader.trim(), 10);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(seconds * 1_000, OUTBOX_MAX_BACKOFF_MS);
    }
  }
  const exponent = Math.min(
    Math.max(0, attemptCount),
    OUTBOX_MAX_BACKOFF_ATTEMPTS,
  );
  return Math.min(
    OUTBOX_BASE_BACKOFF_MS * 2 ** exponent,
    OUTBOX_MAX_BACKOFF_MS,
  );
}

export function computeNextAttemptIso(
  nowIso: string,
  attemptCount: number,
  retryAfterHeader?: string | null,
): string {
  const nowMs = Date.parse(nowIso);
  const baseMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const delayMs = computeOutboxBackoffMs(attemptCount, retryAfterHeader);
  return new Date(baseMs + delayMs).toISOString();
}

class SyncClientAbortedError extends Error {
  constructor() {
    super("Sync aborted");
    this.name = "SyncClientAbortedError";
  }
}

const EMPTY_SYNC_CURSOR_STATE: SyncCursorState = {
  cursorSeq: 0,
  documentsCount: 0,
  highlightsCount: 0,
  notesCount: 0,
};

function raceWithAbortSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal === undefined) {
    return promise;
  }
  if (signal.aborted) {
    void promise.then(
      () => undefined,
      () => undefined,
    );
    return Promise.reject(new SyncClientAbortedError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new SyncClientAbortedError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function pullSpacePages(
  options: PullPagesOptions,
): Promise<PullPagesResult> {
  if (options.signal?.aborted) {
    return {
      stats: EMPTY_SYNC_CURSOR_STATE,
      cursor: { xid: 0, seq: 0 },
      pagesPulled: 0,
      requiresSignIn: false,
    };
  }
  const fetchFn: SyncFetch =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const base = options.apiBaseUrl.replace(/\/$/, "");
  const limit = options.limit ?? 200;
  const maxPages = options.maxPages ?? 1_000;

  let cursor = options.store.getSyncCursor();
  let stats = options.store.getStats();
  let pagesPulled = 0;

  while (pagesPulled < maxPages) {
    if (options.signal?.aborted) {
      return { stats, cursor, pagesPulled, requiresSignIn: false };
    }
    let resp: Response;
    try {
      resp = await raceWithAbortSignal(
        fetchFn(
          `${base}/v1/sync/pull?sinceXid=${cursor.xid}&sinceSeq=${cursor.seq}&limit=${limit}`,
          {
            headers: {
              authorization: `Bearer ${options.authToken}`,
            },
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
          },
        ),
        options.signal,
      );
    } catch (error) {
      if (options.signal?.aborted || error instanceof SyncClientAbortedError) {
        return { stats, cursor, pagesPulled, requiresSignIn: false };
      }
      throw error;
    }
    if (options.signal?.aborted) {
      return { stats, cursor, pagesPulled, requiresSignIn: false };
    }
    if (resp.status === 401 || resp.status === 403) {
      return {
        stats,
        cursor,
        pagesPulled,
        requiresSignIn: true,
        authErrorStatus: resp.status,
      };
    }
    if (!resp.ok) {
      throw new Error(`Sync pull failed with HTTP ${resp.status}`);
    }
    let rawDelta: unknown;
    try {
      rawDelta = await raceWithAbortSignal(resp.json(), options.signal);
    } catch (error) {
      if (options.signal?.aborted || error instanceof SyncClientAbortedError) {
        return { stats, cursor, pagesPulled, requiresSignIn: false };
      }
      throw error;
    }
    if (options.signal?.aborted) {
      return { stats, cursor, pagesPulled, requiresSignIn: false };
    }
    const delta = SyncDeltaPayloadSchema.parse(rawDelta);
    stats = options.store.applyDelta(delta);
    pagesPulled += 1;
    const nextCursor = options.store.getSyncCursor();
    if (!delta.hasMore) {
      return { stats, cursor: nextCursor, pagesPulled, requiresSignIn: false };
    }
    if (compareSyncCursor(nextCursor, cursor) <= 0) {
      throw new Error(
        "Sync pull cursor did not advance while hasMore was true",
      );
    }
    cursor = nextCursor;
  }

  throw new Error(`Sync pull exceeded maximum page limit (${maxPages})`);
}

export async function pullMobileDelta(
  options: PullPagesOptions,
): Promise<PullPagesResult> {
  return pullSpacePages(options);
}

export async function flushOutbox(
  options: FlushOutboxOptions,
): Promise<OutboxReport> {
  if (options.signal?.aborted) {
    return {
      flushedCount: 0,
      failedCount: 0,
      queuedCount: 0,
      requiresSignIn: false,
    };
  }
  const fetchFn: SyncFetch =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const base = options.apiBaseUrl.replace(/\/$/, "");
  const activeSpaceId =
    options.spaceId ?? options.store.getActiveSpaceId() ?? "";
  if (activeSpaceId.length > 0) {
    options.store.assignUnassignedOutboxSpace(activeSpaceId);
  }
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
    if (options.signal?.aborted) {
      break;
    }
    const endpoint =
      item.kind === "save_url"
        ? "/v1/documents/save-url"
        : item.kind === "create_highlight"
          ? "/v1/highlights"
          : "/v1/recall/review";
    try {
      const resp = await raceWithAbortSignal(
        fetchFn(`${base}${endpoint}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${options.authToken}`,
          },
          body: item.payload_json,
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        }),
        options.signal,
      );
      if (options.signal?.aborted) {
        break;
      }
      if (resp.ok) {
        const reviewAck =
          item.kind === "submit_review"
            ? await parseAcknowledgedReviewResponse(resp, options.signal)
            : undefined;
        if (options.signal?.aborted) {
          break;
        }
        finalizeSucceededOutboxItem({
          store: options.store,
          item,
          activeSpaceId,
          nowIso,
          reviewAck,
        });
        flushedCount += 1;
        continue;
      }

      const reason = await raceWithAbortSignal(
        readResponseReason(resp),
        options.signal,
      );
      if (options.signal?.aborted) {
        break;
      }
      const action = classifyOutboxReply(resp.status, reason);

      switch (action.kind) {
        case "succeeded":
          finalizeSucceededOutboxItem({
            store: options.store,
            item,
            activeSpaceId,
            nowIso,
          });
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
      if (options.signal?.aborted || error instanceof SyncClientAbortedError) {
        break;
      }
      const reason =
        error instanceof Error ? error.message : "Network request failed";
      const nextAttempt = computeNextAttemptIso(nowIso, item.attempt_count);
      options.store.scheduleRetry(item.id, nextAttempt, reason);
      queuedCount += 1;
    }
  }

  return { flushedCount, failedCount, queuedCount, requiresSignIn };
}

export async function pullSyncSession(
  session: SyncSession,
): Promise<PulledSession> {
  const pull = await pullSpacePages(session);
  return { session, pull };
}

export async function flushPulledSession(
  pulled: PulledSession,
): Promise<SyncCycleReport> {
  const outbox = await flushOutbox(pulled.session);
  return { pull: pulled.pull, outbox };
}
