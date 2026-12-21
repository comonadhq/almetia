import {
  type ClearTodayQuoteInput,
  ClearTodayQuoteInputSchema,
  type ClearTodayQuoteResult,
  ClearTodayQuoteResultSchema,
  compareQuoteObservedAt,
  HighlightDeleteSyncOpSchema,
  isSameLearningSubject,
  isTodayQuoteExpired,
  type LearningSubject,
  PinTodayQuoteInputSchema,
  type TodayQuote,
  type TodayQuoteResult,
  TodayQuoteResultSchema,
} from "@almetia/schemas";
import { removalFromOutbox } from "./removal-outbox";
import type { LocalSpaceStore, SyncFetch } from "@almetia/sqlite-sync";
import {
  getMobileSyncEpoch,
  isMobileSyncInvalidated,
  subscribeMobileSyncInvalidation,
} from "./sync-lifecycle";

export type MobileTodayQuoteHref =
  `/document/${string}` | "/highlights" | `/notes/${string}`;

export interface MobileTodayQuoteCardModel {
  readonly kind: TodayQuote["kind"];
  readonly kindLabel:
    "Document Highlight" | "Standalone Highlight" | "Evergreen Note";
  readonly href: MobileTodayQuoteHref;
  readonly linkLabel:
    "Open Document" | "Open Highlights" | "Open Evergreen Note";
  readonly attribution: string | null;
}

function trimToNull(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function joinUniqueAttribution(
  parts: readonly (string | null)[],
): string | null {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of parts) {
    const cleaned = trimToNull(raw);
    if (cleaned !== null && !seen.has(cleaned)) {
      seen.add(cleaned);
      unique.push(cleaned);
    }
  }
  return unique.length > 0 ? unique.join(" · ") : null;
}

export function isMobileTodayQuoteHighlightDeleted(
  quote: TodayQuote,
  store: LocalSpaceStore,
  spaceId: string,
): boolean {
  for (const item of store.listOutbox({ spaceId, status: "queued" })) {
    const action = removalFromOutbox(item);
    if (
      action?.kind === "delete_note" &&
      quote.kind === "note" &&
      action.noteId === quote.subject.noteId
    )
      return true;
    if (
      quote.kind === "highlight" &&
      ((action?.kind === "delete_highlight" &&
        quote.subject.highlightId === action.highlightId) ||
        (action?.kind === "delete_document" &&
          action.includeHighlights &&
          quote.documentId === action.documentId))
    )
      return true;
  }
  if (quote.kind !== "highlight") {
    return false;
  }
  const highlightId = quote.subject.highlightId;
  const presence = store.getHighlightDocumentPresence(
    highlightId,
    quote.documentId ?? "__check__",
    spaceId,
  );
  if (presence === "deleted") {
    return true;
  }
  for (const item of store.listOutbox({ spaceId, status: "queued" })) {
    if (item.kind !== "highlight.delete") continue;
    if (item.pending_highlight_id === highlightId) {
      return true;
    }
    try {
      const parsed = HighlightDeleteSyncOpSchema.safeParse(
        JSON.parse(item.payload_json),
      );
      if (parsed.success && parsed.data.id === highlightId) {
        return true;
      }
    } catch {}
  }
  return false;
}

export function filterVisibleMobileTodayQuote(
  quote: TodayQuote | null,
  store: LocalSpaceStore,
  spaceId: string,
): TodayQuote | null {
  if (!quote || isMobileTodayQuoteHighlightDeleted(quote, store, spaceId))
    return null;
  if (quote.kind === "highlight" && quote.documentId !== null) {
    const current = store.getHighlightById(quote.subject.highlightId, spaceId);
    if (
      current?.document_id === null &&
      current.converted_from_document_id === quote.documentId
    )
      return {
        ...quote,
        documentId: null,
        attributedTo: current.attributed_to,
        attributedWork: current.attributed_work,
      };
  }
  return quote;
}

export function resolveMobileTodayQuoteCard(
  quote: TodayQuote,
): MobileTodayQuoteCardModel {
  switch (quote.kind) {
    case "highlight": {
      if (quote.documentId !== null) {
        return {
          kind: "highlight",
          kindLabel: "Document Highlight",
          href: `/document/${quote.documentId}`,
          linkLabel: "Open Document",
          attribution: joinUniqueAttribution([quote.sourceTitle, quote.author]),
        };
      }
      return {
        kind: "highlight",
        kindLabel: "Standalone Highlight",
        href: "/highlights",
        linkLabel: "Open Highlights",
        attribution: joinUniqueAttribution([
          quote.sourceTitle ?? quote.attributedWork,
          quote.author ?? quote.attributedTo,
        ]),
      };
    }
    case "note": {
      return {
        kind: "note",
        kindLabel: "Evergreen Note",
        href: `/notes/${quote.subject.noteId}`,
        linkLabel: "Open Evergreen Note",
        attribution: null,
      };
    }
    default: {
      const unhandled: never = quote;
      return unhandled;
    }
  }
}

export type MobileQuoteRequestErrorKind =
  | "invalid_input"
  | "unauthorized"
  | "lapsed"
  | "not_found"
  | "network_error"
  | "server_error";

export type MobileQuoteApiOutcome<T> =
  | { readonly kind: "ok"; readonly result: T }
  | { readonly kind: MobileQuoteRequestErrorKind; readonly message: string };

interface MobileQuoteRequestBase {
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly fetchFn?: SyncFetch;
  readonly signal?: AbortSignal;
}

function normalizeBaseUrl(apiBaseUrl: string): string {
  return apiBaseUrl.replace(/\/+$/, "");
}

function mapHttpErrorStatus(
  status: number,
  fallbackMessage: string,
): { readonly kind: MobileQuoteRequestErrorKind; readonly message: string } {
  if (status === 401 || status === 403) {
    return {
      kind: "unauthorized",
      message: "Sign in again to access Quote of the Day.",
    };
  }
  if (status === 402) {
    return {
      kind: "lapsed",
      message: "Subscription required to update Quote of the Day.",
    };
  }
  if (status === 404) {
    return {
      kind: "not_found",
      message: "Sync this item before pinning as Quote of the Day.",
    };
  }
  return {
    kind: "server_error",
    message: fallbackMessage,
  };
}

export async function fetchMobileTodayQuote(
  params: MobileQuoteRequestBase,
): Promise<MobileQuoteApiOutcome<TodayQuoteResult>> {
  if (params.authToken.trim().length === 0) {
    return {
      kind: "unauthorized",
      message: "Sign in again to access Quote of the Day.",
    };
  }
  const fetchFn = params.fetchFn ?? fetch;
  const url = `${normalizeBaseUrl(params.apiBaseUrl)}/v1/today/quote`;
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${params.authToken}`,
      },
      ...(params.signal !== undefined ? { signal: params.signal } : {}),
    });
  } catch {
    return {
      kind: "network_error",
      message: "Connect to the internet to load Quote of the Day.",
    };
  }
  if (!response.ok) {
    return mapHttpErrorStatus(
      response.status,
      "Could not load Quote of the Day.",
    );
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    return {
      kind: "server_error",
      message: "Could not load Quote of the Day.",
    };
  }
  const parsed = TodayQuoteResultSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      kind: "server_error",
      message: "Could not load Quote of the Day.",
    };
  }
  return { kind: "ok", result: parsed.data };
}

export async function pinMobileTodayQuote(
  params: MobileQuoteRequestBase & {
    readonly subject: LearningSubject;
  },
): Promise<MobileQuoteApiOutcome<TodayQuoteResult>> {
  if (params.authToken.trim().length === 0) {
    return {
      kind: "unauthorized",
      message: "Sign in again to access Quote of the Day.",
    };
  }
  const validated = PinTodayQuoteInputSchema.safeParse({
    subject: params.subject,
  });
  if (!validated.success) {
    return {
      kind: "invalid_input",
      message: "Sync this item before pinning as Quote of the Day.",
    };
  }
  const fetchFn = params.fetchFn ?? fetch;
  const url = `${normalizeBaseUrl(params.apiBaseUrl)}/v1/today/quote`;
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${params.authToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(validated.data),
      ...(params.signal !== undefined ? { signal: params.signal } : {}),
    });
  } catch {
    return {
      kind: "network_error",
      message: "Connect to the internet to pin Quote of the Day.",
    };
  }
  if (!response.ok) {
    return mapHttpErrorStatus(
      response.status,
      "Could not pin Quote of the Day.",
    );
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    return {
      kind: "server_error",
      message: "Could not pin Quote of the Day.",
    };
  }
  const parsed = TodayQuoteResultSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      kind: "server_error",
      message: "Could not pin Quote of the Day.",
    };
  }
  return { kind: "ok", result: parsed.data };
}

export async function clearMobileTodayQuote(
  params: MobileQuoteRequestBase & {
    readonly input?: ClearTodayQuoteInput;
  },
): Promise<MobileQuoteApiOutcome<ClearTodayQuoteResult>> {
  if (params.authToken.trim().length === 0) {
    return {
      kind: "unauthorized",
      message: "Sign in again to access Quote of the Day.",
    };
  }
  const validated = ClearTodayQuoteInputSchema.safeParse(params.input ?? {});
  if (!validated.success) {
    return {
      kind: "invalid_input",
      message: "Could not clear Quote of the Day.",
    };
  }
  const fetchFn = params.fetchFn ?? fetch;
  const url = `${normalizeBaseUrl(params.apiBaseUrl)}/v1/today/quote`;
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${params.authToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(validated.data),
      ...(params.signal !== undefined ? { signal: params.signal } : {}),
    });
  } catch {
    return {
      kind: "network_error",
      message: "Connect to the internet to clear Quote of the Day.",
    };
  }
  if (!response.ok) {
    return mapHttpErrorStatus(
      response.status,
      "Could not clear Quote of the Day.",
    );
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    return {
      kind: "server_error",
      message: "Could not clear Quote of the Day.",
    };
  }
  const parsed = ClearTodayQuoteResultSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      kind: "server_error",
      message: "Could not clear Quote of the Day.",
    };
  }
  return { kind: "ok", result: parsed.data };
}

export interface MobileQuoteScope {
  readonly sessionUserId: string | null;
  readonly spaceId: string | null;
  readonly authToken: string | null;
}

export interface MobileQuoteSnapshot {
  readonly quote: TodayQuote | null;
  readonly busy: boolean;
  readonly busyAction: "pin" | "clear" | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly notice: string | null;
  readonly serverSkewExpiresAt: string | null;
}

const EMPTY_SNAPSHOT: MobileQuoteSnapshot = Object.freeze({
  quote: null,
  busy: false,
  busyAction: null,
  loading: false,
  error: null,
  notice: null,
  serverSkewExpiresAt: null,
});

type LastMobileQuoteWrite =
  | {
      readonly kind: "pin";
      readonly quote: TodayQuote | null;
      readonly startedAtMs: number;
      readonly observedAt: string | undefined;
    }
  | {
      readonly kind: "clear";
      readonly clearedTarget: TodayQuote;
      readonly observedAt: string | undefined;
    };

interface BufferedQuoteRead {
  readonly readSeq: number;
  readonly scopeEpoch: number;
  readonly syncEpoch: number;
  readonly writeEpochAtStart: number;
  readonly startedAtMs: number;
  readonly quote: TodayQuote | null;
  readonly observedAt: string | undefined;
}

function normalizeScopeKey(scope: MobileQuoteScope): string | null {
  if (
    scope.sessionUserId === null ||
    scope.sessionUserId.length === 0 ||
    scope.spaceId === null ||
    scope.spaceId.length === 0
  ) {
    return null;
  }
  return `${scope.sessionUserId}:${scope.spaceId}`;
}

function isSameActiveQuote(
  left: TodayQuote | null,
  right: TodayQuote | null,
): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return (
    isSameLearningSubject(left.subject, right.subject) &&
    left.pinnedDate === right.pinnedDate &&
    left.pinnedAt === right.pinnedAt
  );
}

function isReadNewerThanWrite(
  readQuote: TodayQuote | null,
  readObservedAt: string | undefined,
  write: LastMobileQuoteWrite,
): boolean {
  const observedCmp = compareQuoteObservedAt(readObservedAt, write.observedAt);
  if (observedCmp !== null) {
    return observedCmp > 0;
  }
  if (readQuote === null) {
    return false;
  }
  switch (write.kind) {
    case "pin": {
      if (write.quote === null) {
        const readMs = Date.parse(readQuote.pinnedAt);
        return Number.isFinite(readMs) && readMs >= write.startedAtMs;
      }
      if (isSameActiveQuote(readQuote, write.quote)) {
        return false;
      }
      const readMs = Date.parse(readQuote.pinnedAt);
      const writeMs = Date.parse(write.quote.pinnedAt);
      return (
        Number.isFinite(readMs) && Number.isFinite(writeMs) && readMs > writeMs
      );
    }
    case "clear": {
      if (isSameActiveQuote(readQuote, write.clearedTarget)) {
        return false;
      }
      const readMs = Date.parse(readQuote.pinnedAt);
      const targetMs = Date.parse(write.clearedTarget.pinnedAt);
      if (Number.isFinite(readMs) && Number.isFinite(targetMs)) {
        return readMs >= targetMs;
      }
      return true;
    }
    default: {
      const unhandled: never = write;
      return unhandled;
    }
  }
}

export interface MobileQuoteController {
  readonly getSnapshot: (scope: MobileQuoteScope) => MobileQuoteSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly refresh: (
    scope: MobileQuoteScope,
    options?: { readonly silent?: boolean },
  ) => Promise<void>;
  readonly togglePin: (
    scope: MobileQuoteScope,
    subject: LearningSubject,
  ) => Promise<void>;
  readonly clearDisplayed: (
    scope: MobileQuoteScope,
    target: TodayQuote,
  ) => Promise<void>;
  readonly expireIfNeeded: (scope: MobileQuoteScope) => boolean;
  readonly clearFeedback: (scope: MobileQuoteScope) => void;
  readonly dispose: () => void;
}

export function createMobileQuoteController(options: {
  readonly apiBaseUrl: string;
  readonly fetchFn?: SyncFetch;
  readonly now?: () => number;
}): MobileQuoteController {
  const now = options.now ?? Date.now;
  const listeners = new Set<() => void>();

  let activeScopeKey: string | null = null;
  let scopeEpoch = 0;
  let readSeq = 0;
  let lastAppliedReadSeq = 0;
  let writeEpoch = 0;
  let writeErrorEpoch = 0;
  let writeInFlight = false;
  let activeReads = 0;
  let lastAppliedObservedAt: string | undefined;
  let lastWrite: LastMobileQuoteWrite | null = null;
  let bufferedRead: BufferedQuoteRead | null = null;
  let state: MobileQuoteSnapshot = EMPTY_SNAPSHOT;

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const setState = (next: MobileQuoteSnapshot) => {
    state = next;
    emit();
  };

  const resetAll = (nextScopeKey: string | null) => {
    activeScopeKey = nextScopeKey;
    scopeEpoch += 1;
    readSeq += 1;
    lastAppliedReadSeq = readSeq;
    writeEpoch += 1;
    writeErrorEpoch += 1;
    writeInFlight = false;
    activeReads = 0;
    lastAppliedObservedAt = undefined;
    lastWrite = null;
    bufferedRead = null;
    setState(EMPTY_SNAPSHOT);
  };

  const unsubscribeInvalidation = subscribeMobileSyncInvalidation(() => {
    resetAll(null);
  });

  const ensureScope = (scope: MobileQuoteScope): string | null => {
    const key = normalizeScopeKey(scope);
    if (key === null) {
      if (activeScopeKey !== null || state !== EMPTY_SNAPSHOT) {
        resetAll(null);
      }
      return null;
    }
    if (activeScopeKey !== key) {
      resetAll(key);
    }
    return key;
  };

  const isLocallyActive = (quote: TodayQuote | null): quote is TodayQuote =>
    quote !== null &&
    (!isTodayQuoteExpired(quote, now()) ||
      state.serverSkewExpiresAt === quote.expiresAt);

  const resolveQuoteWithSkew = (
    next: TodayQuote | null,
    startedAtMs?: number,
  ): {
    readonly quote: TodayQuote | null;
    readonly serverSkewExpiresAt: string | null;
  } => {
    const nowMs = now();
    let nextSkew = state.serverSkewExpiresAt;
    if (
      next !== null &&
      startedAtMs !== undefined &&
      isTodayQuoteExpired(next, startedAtMs)
    ) {
      nextSkew = next.expiresAt;
    } else if (next === null || !isTodayQuoteExpired(next, nowMs)) {
      nextSkew = null;
    }
    const resolved =
      next !== null &&
      isTodayQuoteExpired(next, nowMs) &&
      nextSkew !== next.expiresAt
        ? null
        : next;
    return { quote: resolved, serverSkewExpiresAt: nextSkew };
  };

  const isBufferedEligible = (
    candidate: BufferedQuoteRead | null,
    expectedScopeEpoch: number,
    expectedSyncEpoch: number,
  ): candidate is BufferedQuoteRead => {
    if (
      candidate === null ||
      candidate.scopeEpoch !== expectedScopeEpoch ||
      candidate.syncEpoch !== expectedSyncEpoch
    ) {
      return false;
    }
    const cmp = compareQuoteObservedAt(
      candidate.observedAt,
      lastAppliedObservedAt,
    );
    return cmp !== -1 && (cmp === 1 || candidate.readSeq >= lastAppliedReadSeq);
  };

  const takeBufferedRead = (): BufferedQuoteRead | null => {
    const value = bufferedRead;
    bufferedRead = null;
    return value;
  };

  const recordObservedAt = (observedAt: string | undefined) => {
    if (
      observedAt !== undefined &&
      compareQuoteObservedAt(observedAt, lastAppliedObservedAt) !== -1
    ) {
      lastAppliedObservedAt = observedAt;
    }
  };

  const refresh = async (
    scope: MobileQuoteScope,
    refreshOptions?: { readonly silent?: boolean },
  ): Promise<void> => {
    const key = ensureScope(scope);
    const token = scope.authToken?.trim() ?? "";
    if (key === null || token.length === 0) {
      return;
    }
    const scopeEpochAtStart = scopeEpoch;
    const syncEpochAtStart = getMobileSyncEpoch();
    const currentReadSeq = ++readSeq;
    const writeEpochAtStart = writeEpoch;
    const writeErrorEpochAtStart = writeErrorEpoch;
    const startedAtMs = now();
    const silent = refreshOptions?.silent === true;

    activeReads += 1;
    if (!silent && !state.loading) {
      setState({ ...state, loading: true });
    }

    try {
      const outcome = await fetchMobileTodayQuote({
        apiBaseUrl: options.apiBaseUrl,
        authToken: token,
        ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      });
      if (
        scopeEpochAtStart !== scopeEpoch ||
        isMobileSyncInvalidated(syncEpochAtStart)
      ) {
        return;
      }
      if (outcome.kind !== "ok") {
        if (
          !silent &&
          !writeInFlight &&
          currentReadSeq === readSeq &&
          writeEpoch === writeEpochAtStart &&
          writeErrorEpoch === writeErrorEpochAtStart
        ) {
          setState({
            ...state,
            loading: activeReads > 1,
            error: outcome.message,
          });
        }
        return;
      }
      const { quote, observedAt } = outcome.result;
      const observedCmp = compareQuoteObservedAt(
        observedAt,
        lastAppliedObservedAt,
      );
      if (
        observedCmp === -1 ||
        (observedCmp !== 1 && currentReadSeq < lastAppliedReadSeq)
      ) {
        return;
      }
      if (writeEpoch !== writeEpochAtStart) {
        if (
          lastWrite === null ||
          !isReadNewerThanWrite(quote, observedAt, lastWrite)
        ) {
          return;
        }
      }
      lastAppliedReadSeq = Math.max(lastAppliedReadSeq, currentReadSeq);
      if (writeInFlight) {
        if (
          bufferedRead !== null &&
          bufferedRead.scopeEpoch === scopeEpochAtStart &&
          compareQuoteObservedAt(observedAt, bufferedRead.observedAt) === -1
        ) {
          return;
        }
        bufferedRead = {
          readSeq: currentReadSeq,
          scopeEpoch: scopeEpochAtStart,
          syncEpoch: syncEpochAtStart,
          writeEpochAtStart,
          startedAtMs,
          quote,
          observedAt,
        };
        return;
      }
      bufferedRead = null;
      recordObservedAt(observedAt);
      const resolved = resolveQuoteWithSkew(quote, startedAtMs);
      const quoteChanged = !isSameActiveQuote(state.quote, resolved.quote);
      const shouldClearError =
        currentReadSeq === readSeq &&
        writeErrorEpoch === writeErrorEpochAtStart;
      setState({
        ...state,
        quote: resolved.quote,
        serverSkewExpiresAt: resolved.serverSkewExpiresAt,
        loading: activeReads > 1,
        error: shouldClearError ? null : state.error,
        notice: quoteChanged ? null : state.notice,
      });
    } finally {
      if (scopeEpochAtStart === scopeEpoch) {
        activeReads = Math.max(0, activeReads - 1);
        if (activeReads === 0 && state.loading) {
          setState({ ...state, loading: false });
        }
      }
    }
  };

  const runClear = async (
    scope: MobileQuoteScope,
    target: TodayQuote,
  ): Promise<void> => {
    const key = ensureScope(scope);
    const token = scope.authToken?.trim() ?? "";
    if (key === null || token.length === 0 || writeInFlight) {
      return;
    }
    const scopeEpochAtStart = scopeEpoch;
    const syncEpochAtStart = getMobileSyncEpoch();
    writeInFlight = true;
    takeBufferedRead();
    setState({
      ...state,
      busy: true,
      busyAction: "clear",
      error: null,
      notice: null,
    });

    try {
      const clearOutcome = await clearMobileTodayQuote({
        apiBaseUrl: options.apiBaseUrl,
        authToken: token,
        input: {
          expectedSubject: target.subject,
          expectedPinnedDate: target.pinnedDate,
        },
        ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      });
      if (
        scopeEpochAtStart !== scopeEpoch ||
        isMobileSyncInvalidated(syncEpochAtStart)
      ) {
        return;
      }
      if (clearOutcome.kind !== "ok") {
        applyWriteFailure(
          clearOutcome.message,
          scopeEpochAtStart,
          syncEpochAtStart,
        );
        return;
      }

      if (!clearOutcome.result.cleared) {
        const reloadStartedAtMs = now();
        const reloadOutcome = await fetchMobileTodayQuote({
          apiBaseUrl: options.apiBaseUrl,
          authToken: token,
          ...(options.fetchFn !== undefined
            ? { fetchFn: options.fetchFn }
            : {}),
        });
        if (
          scopeEpochAtStart !== scopeEpoch ||
          isMobileSyncInvalidated(syncEpochAtStart)
        ) {
          return;
        }
        if (reloadOutcome.kind !== "ok") {
          applyWriteFailure(
            reloadOutcome.message,
            scopeEpochAtStart,
            syncEpochAtStart,
          );
          return;
        }
        const buffered = takeBufferedRead();
        writeEpoch += 1;
        const reloadWrite: LastMobileQuoteWrite =
          reloadOutcome.result.quote === null
            ? {
                kind: "clear",
                clearedTarget: target,
                observedAt: reloadOutcome.result.observedAt,
              }
            : {
                kind: "pin",
                quote: reloadOutcome.result.quote,
                startedAtMs: reloadStartedAtMs,
                observedAt: reloadOutcome.result.observedAt,
              };
        const bufferedWins =
          isBufferedEligible(buffered, scopeEpochAtStart, syncEpochAtStart) &&
          isReadNewerThanWrite(
            buffered.quote,
            buffered.observedAt,
            reloadWrite,
          );
        const finalQuote = bufferedWins
          ? buffered.quote
          : reloadOutcome.result.quote;
        const finalStartedAtMs = bufferedWins
          ? buffered.startedAtMs
          : reloadStartedAtMs;
        const finalObservedAt = bufferedWins
          ? buffered.observedAt
          : reloadOutcome.result.observedAt;
        if (bufferedWins) {
          lastAppliedReadSeq = Math.max(lastAppliedReadSeq, buffered.readSeq);
          lastWrite = {
            kind: "pin",
            quote: buffered.quote,
            startedAtMs: buffered.startedAtMs,
            observedAt: buffered.observedAt,
          };
        } else {
          lastWrite = reloadWrite;
        }
        recordObservedAt(finalObservedAt);
        const resolved = resolveQuoteWithSkew(finalQuote, finalStartedAtMs);
        setState({
          ...state,
          quote: resolved.quote,
          serverSkewExpiresAt: resolved.serverSkewExpiresAt,
          busy: false,
          busyAction: null,
          error: null,
          notice:
            resolved.quote === null
              ? "Cleared Quote of the Day."
              : "Quote of the Day changed. Updated to the latest pin.",
        });
        return;
      }

      const buffered = takeBufferedRead();
      writeEpoch += 1;
      const write: LastMobileQuoteWrite = {
        kind: "clear",
        clearedTarget: target,
        observedAt: clearOutcome.result.observedAt,
      };
      const bufferedWins =
        isBufferedEligible(buffered, scopeEpochAtStart, syncEpochAtStart) &&
        isReadNewerThanWrite(buffered.quote, buffered.observedAt, write);
      const finalObservedAt = bufferedWins
        ? buffered.observedAt
        : clearOutcome.result.observedAt;
      recordObservedAt(finalObservedAt);
      if (bufferedWins) {
        lastAppliedReadSeq = Math.max(lastAppliedReadSeq, buffered.readSeq);
        lastWrite = {
          kind: "pin",
          quote: buffered.quote,
          startedAtMs: buffered.startedAtMs,
          observedAt: buffered.observedAt,
        };
        const resolved = resolveQuoteWithSkew(
          buffered.quote,
          buffered.startedAtMs,
        );
        setState({
          ...state,
          quote: resolved.quote,
          serverSkewExpiresAt: resolved.serverSkewExpiresAt,
          busy: false,
          busyAction: null,
          error: null,
          notice:
            resolved.quote === null
              ? "Cleared Quote of the Day."
              : "Quote of the Day changed. Updated to the latest pin.",
        });
      } else {
        lastWrite = write;
        setState({
          ...state,
          quote: null,
          serverSkewExpiresAt: null,
          busy: false,
          busyAction: null,
          error: null,
          notice: "Cleared Quote of the Day.",
        });
      }
    } finally {
      if (scopeEpochAtStart === scopeEpoch) {
        writeInFlight = false;
        if (state.busy) {
          setState({ ...state, busy: false, busyAction: null });
        }
      }
    }
  };

  const applyWriteFailure = (
    message: string,
    scopeEpochAtStart: number,
    syncEpochAtStart: number,
  ) => {
    writeErrorEpoch += 1;
    const buffered = takeBufferedRead();
    if (
      isBufferedEligible(buffered, scopeEpochAtStart, syncEpochAtStart) &&
      (buffered.writeEpochAtStart === writeEpoch ||
        (lastWrite !== null &&
          isReadNewerThanWrite(buffered.quote, buffered.observedAt, lastWrite)))
    ) {
      recordObservedAt(buffered.observedAt);
      const resolved = resolveQuoteWithSkew(
        buffered.quote,
        buffered.startedAtMs,
      );
      setState({
        ...state,
        quote: resolved.quote,
        serverSkewExpiresAt: resolved.serverSkewExpiresAt,
        busy: false,
        busyAction: null,
        error: message,
        notice: null,
      });
      return;
    }
    setState({
      ...state,
      busy: false,
      busyAction: null,
      error: message,
      notice: null,
    });
  };

  const togglePin = async (
    scope: MobileQuoteScope,
    subject: LearningSubject,
  ): Promise<void> => {
    const key = ensureScope(scope);
    const token = scope.authToken?.trim() ?? "";
    if (key === null || token.length === 0 || writeInFlight) {
      return;
    }
    const currentPinned = isLocallyActive(state.quote) ? state.quote : null;
    if (
      currentPinned !== null &&
      isSameLearningSubject(currentPinned.subject, subject)
    ) {
      await runClear(scope, currentPinned);
      return;
    }

    const scopeEpochAtStart = scopeEpoch;
    const syncEpochAtStart = getMobileSyncEpoch();
    const pinStartedAtMs = now();
    writeInFlight = true;
    takeBufferedRead();
    setState({
      ...state,
      busy: true,
      busyAction: "pin",
      error: null,
      notice: null,
    });

    try {
      const pinOutcome = await pinMobileTodayQuote({
        apiBaseUrl: options.apiBaseUrl,
        authToken: token,
        subject,
        ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      });
      if (
        scopeEpochAtStart !== scopeEpoch ||
        isMobileSyncInvalidated(syncEpochAtStart)
      ) {
        return;
      }
      if (pinOutcome.kind !== "ok") {
        applyWriteFailure(
          pinOutcome.message,
          scopeEpochAtStart,
          syncEpochAtStart,
        );
        return;
      }

      const buffered = takeBufferedRead();
      writeEpoch += 1;
      const write: LastMobileQuoteWrite = {
        kind: "pin",
        quote: pinOutcome.result.quote,
        startedAtMs: pinStartedAtMs,
        observedAt: pinOutcome.result.observedAt,
      };
      const bufferedWins =
        isBufferedEligible(buffered, scopeEpochAtStart, syncEpochAtStart) &&
        isReadNewerThanWrite(buffered.quote, buffered.observedAt, write);
      const finalQuote = bufferedWins
        ? buffered.quote
        : pinOutcome.result.quote;
      const finalStartedAtMs = bufferedWins
        ? buffered.startedAtMs
        : pinStartedAtMs;
      const finalObservedAt = bufferedWins
        ? buffered.observedAt
        : pinOutcome.result.observedAt;
      if (bufferedWins) {
        lastAppliedReadSeq = Math.max(lastAppliedReadSeq, buffered.readSeq);
      }
      recordObservedAt(finalObservedAt);
      const resolved = resolveQuoteWithSkew(finalQuote, finalStartedAtMs);
      lastWrite = {
        kind: "pin",
        quote: resolved.quote,
        startedAtMs: finalStartedAtMs,
        observedAt: finalObservedAt,
      };
      const targetWon =
        resolved.quote !== null &&
        isSameLearningSubject(resolved.quote.subject, subject) &&
        (!bufferedWins ||
          isSameActiveQuote(pinOutcome.result.quote, resolved.quote));
      let notice: string;
      if (targetWon) {
        notice = "Pinned as Quote of the Day.";
      } else if (resolved.quote === null) {
        notice =
          !bufferedWins &&
          finalQuote !== null &&
          isSameLearningSubject(finalQuote.subject, subject) &&
          isTodayQuoteExpired(finalQuote, now())
            ? "Quote of the Day expired at midnight. Pin again for today."
            : "Quote of the Day changed.";
      } else {
        notice = "Quote of the Day changed. Updated to the latest pin.";
      }
      setState({
        ...state,
        quote: resolved.quote,
        serverSkewExpiresAt: resolved.serverSkewExpiresAt,
        busy: false,
        busyAction: null,
        error: null,
        notice,
      });
    } finally {
      if (scopeEpochAtStart === scopeEpoch) {
        writeInFlight = false;
        if (state.busy) {
          setState({ ...state, busy: false, busyAction: null });
        }
      }
    }
  };

  const expireIfNeeded = (scope: MobileQuoteScope): boolean => {
    const key = normalizeScopeKey(scope);
    if (key === null || key !== activeScopeKey || writeInFlight) {
      return false;
    }
    if (
      state.quote !== null &&
      isTodayQuoteExpired(state.quote, now()) &&
      state.serverSkewExpiresAt !== state.quote.expiresAt
    ) {
      setState({
        ...state,
        quote: null,
        serverSkewExpiresAt: null,
        notice: null,
      });
      return true;
    }
    return false;
  };

  const clearFeedback = (scope: MobileQuoteScope): void => {
    const key = normalizeScopeKey(scope);
    if (key === null || key !== activeScopeKey) {
      return;
    }
    if (state.error !== null || state.notice !== null) {
      setState({ ...state, error: null, notice: null });
    }
  };

  const getSnapshot = (scope: MobileQuoteScope): MobileQuoteSnapshot => {
    const key = normalizeScopeKey(scope);
    if (key === null || key !== activeScopeKey) {
      return EMPTY_SNAPSHOT;
    }
    return state;
  };

  return {
    getSnapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    togglePin,
    clearDisplayed: runClear,
    expireIfNeeded,
    clearFeedback,
    dispose() {
      unsubscribeInvalidation();
      listeners.clear();
    },
  };
}
