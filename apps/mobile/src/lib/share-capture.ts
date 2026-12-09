import {
  type SyncPushOp,
  SyncPushOpSchema,
  SyncPushResultSchema,
} from "@almetia/schemas";
import {
  classifyOutboxReply,
  computeNextAttemptIso,
  createClientOpId,
  type LocalSpaceStore,
  readResponseReason,
  type SyncFetch,
} from "@almetia/sqlite-sync";
import { z } from "zod";
import {
  isTrustedOfflineCache,
  resolveAuthorizedMobileSpaceId,
} from "./mobile-space-view";
import {
  type ActiveMobileSpaceSyncOutcome,
  drainPendingAppGroupShares,
  type SerializedShareDrainOptions,
} from "./mobile-sync";
import { classifySharedText, parseBareHttpUrl } from "./share-classify";
import {
  type AppGroupFileBackend,
  drainAppGroupShareQueue,
  type ShareDrainResult,
  syncProjectsSnapshot,
  uploadImageCapture,
  wipeAppGroupQueue,
} from "./share-queue";

export {
  drainAppGroupShareQueue,
  drainPendingAppGroupShares,
  type SerializedShareDrainOptions,
  type ShareDrainResult,
  syncProjectsSnapshot,
  wipeAppGroupQueue,
};

export type MobileFetch = SyncFetch;

export interface ExtractedShare {
  readonly url: string;
  readonly title?: string;
}

const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"{}|\\^`[\]]+/i;

const SaveUrlResponseSchema = z.object({
  document: z
    .object({
      id: z.string().min(1).optional(),
    })
    .optional(),
});

export interface IncomingShareIntentPayload {
  readonly webUrl?: string | null;
  readonly text?: string | null;
  readonly meta?: { readonly title?: string | undefined } | null;
}

export function extractShareIntentText(
  intent: IncomingShareIntentPayload,
): string {
  const webUrl = intent.webUrl?.trim() ?? "";
  if (webUrl.length > 0) {
    const title = intent.meta?.title?.trim() ?? "";
    return title.length > 0 ? `${title} ${webUrl}` : webUrl;
  }
  return intent.text?.trim() ?? "";
}

export function extractSharedUrl(rawText: string): ExtractedShare | null {
  const match = URL_IN_TEXT_RE.exec(rawText);
  if (match === null) return null;
  const candidate = match[0].replace(/[.,;:!?)]+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  const remainder = rawText.replace(match[0], "").trim();
  return remainder.length > 0
    ? { url: parsed.toString(), title: remainder.slice(0, 240) }
    : { url: parsed.toString() };
}

export type ShareCaptureResult =
  | {
      readonly mode: "uploaded";
      readonly url: string;
      readonly documentId?: string;
    }
  | {
      readonly mode: "queued_offline";
      readonly url: string;
      readonly reason?: string;
    }
  | {
      readonly mode: "sign_in_required";
      readonly url: string;
      readonly reason: string;
    }
  | {
      readonly mode: "space_switch_required";
      readonly url: string;
      readonly reason: string;
      readonly spaceSwitchRequired: true;
    }
  | {
      readonly mode: "failed";
      readonly url: string;
      readonly reason: string;
    };

export interface SaveShareOptions {
  readonly rawText: string;
  readonly store: LocalSpaceStore;
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly userId?: string | null;
  readonly spaceId?: string;
  readonly nowIso?: string;
  readonly fetchFn?: MobileFetch;
}

const SPACE_SWITCH_REQUIRED_REASON =
  "Open Library and finish switching Spaces before saving offline.";

type OfflineShareTarget =
  | { readonly kind: "allowed"; readonly spaceId: string }
  | { readonly kind: "space_switch_required" };

function resolveOfflineShareTarget(
  options: Pick<SaveShareOptions, "store" | "spaceId" | "userId">,
): OfflineShareTarget {
  const cachedSpace = options.store.resolveCachedSpace();
  switch (cachedSpace.kind) {
    case "ambiguous":
    case "unowned_data":
      return { kind: "space_switch_required" };
    case "empty":
      return { kind: "allowed", spaceId: options.spaceId ?? "" };
    case "assigned": {
      const hasUserId =
        options.userId !== undefined &&
        options.userId !== null &&
        options.userId.length > 0;
      if (hasUserId) {
        if (!isTrustedOfflineCache(options.store, options.userId ?? null)) {
          return { kind: "space_switch_required" };
        }
        if (
          options.spaceId !== undefined &&
          options.spaceId.length > 0 &&
          options.spaceId !== cachedSpace.spaceId
        ) {
          return { kind: "space_switch_required" };
        }
        return { kind: "allowed", spaceId: cachedSpace.spaceId };
      }
      if (
        options.userId === undefined &&
        options.spaceId !== undefined &&
        options.spaceId.length > 0 &&
        options.spaceId === cachedSpace.spaceId
      ) {
        return { kind: "allowed", spaceId: options.spaceId };
      }
      return { kind: "space_switch_required" };
    }
    default: {
      const unhandled: never = cachedSpace;
      return unhandled;
    }
  }
}

export async function saveShare(
  options: SaveShareOptions,
): Promise<ShareCaptureResult> {
  const extracted = extractSharedUrl(options.rawText);
  if (extracted === null) {
    throw new Error("No valid HTTP or HTTPS URL found in shared text");
  }
  const fetchFn: MobileFetch =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const base = options.apiBaseUrl.replace(/\/$/, "");
  const nowIso = options.nowIso ?? new Date().toISOString();
  const outboxId = createClientOpId();
  const outboxPayload = {
    url: extracted.url,
    ...(extracted.title !== undefined ? { title: extracted.title } : {}),
  };

  try {
    const resp = await fetchFn(`${base}/v1/documents/save-url`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${options.authToken}`,
      },
      body: JSON.stringify(extracted),
    });

    if (resp.ok) {
      const parsedBody = SaveUrlResponseSchema.safeParse(await resp.json());
      const documentId = parsedBody.success
        ? parsedBody.data.document?.id
        : undefined;
      return {
        mode: "uploaded",
        url: extracted.url,
        ...(documentId !== undefined ? { documentId } : {}),
      };
    }

    const reason = await readResponseReason(resp);
    const action = classifyOutboxReply(resp.status, reason);
    const offlineTarget = resolveOfflineShareTarget(options);

    if (offlineTarget.kind === "space_switch_required") {
      switch (action.kind) {
        case "succeeded":
          return { mode: "uploaded", url: extracted.url };
        case "failed":
          return {
            mode: "failed",
            url: extracted.url,
            reason: action.reason,
          };
        case "auth_required":
          return {
            mode: "sign_in_required",
            url: extracted.url,
            reason: action.reason,
          };
        case "retry_backoff":
          return {
            mode: "space_switch_required",
            url: extracted.url,
            reason: SPACE_SWITCH_REQUIRED_REASON,
            spaceSwitchRequired: true,
          };
        default: {
          const unhandled: never = action;
          return unhandled;
        }
      }
    }

    options.store.enqueueOutbox(outboxId, "save_url", outboxPayload, {
      spaceId: offlineTarget.spaceId,
      createdAtIso: nowIso,
    });

    switch (action.kind) {
      case "succeeded":
        return { mode: "uploaded", url: extracted.url };
      case "failed":
        options.store.markFailed(outboxId, action.reason);
        return {
          mode: "failed",
          url: extracted.url,
          reason: action.reason,
        };
      case "auth_required": {
        const nextAttempt = computeNextAttemptIso(nowIso, 0);
        options.store.scheduleRetry(outboxId, nextAttempt, action.reason);
        return {
          mode: "sign_in_required",
          url: extracted.url,
          reason: action.reason,
        };
      }
      case "retry_backoff": {
        const nextAttempt = computeNextAttemptIso(
          nowIso,
          0,
          resp.headers.get("retry-after"),
        );
        options.store.scheduleRetry(outboxId, nextAttempt, action.reason);
        return {
          mode: "queued_offline",
          url: extracted.url,
          reason: action.reason,
        };
      }
      default: {
        const unhandled: never = action;
        return unhandled;
      }
    }
  } catch {
    const offlineTarget = resolveOfflineShareTarget(options);
    if (offlineTarget.kind === "space_switch_required") {
      return {
        mode: "space_switch_required",
        url: extracted.url,
        reason: SPACE_SWITCH_REQUIRED_REASON,
        spaceSwitchRequired: true,
      };
    }
    options.store.enqueueOutbox(outboxId, "save_url", outboxPayload, {
      spaceId: offlineTarget.spaceId,
      createdAtIso: nowIso,
    });
    return { mode: "queued_offline", url: extracted.url };
  }
}

export async function captureSharedLink(
  options: SaveShareOptions,
): Promise<ShareCaptureResult> {
  return saveShare(options);
}

export type SharedContentPayload =
  | {
      readonly kind: "text";
      readonly rawText: string;
      readonly title?: string | null;
      readonly note?: string | null;
      readonly sourceUrl?: string | null;
      readonly projectId?: string | null;
    }
  | {
      readonly kind: "image";
      readonly bytes: Uint8Array;
      readonly title?: string | null;
      readonly caption?: string | null;
      readonly projectId?: string | null;
    };

export interface SaveSharedContentOptions {
  readonly payload: SharedContentPayload;
  readonly idempotencyKey?: string;
  readonly store: LocalSpaceStore;
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly userId?: string | null;
  readonly spaceId?: string;
  readonly nowIso?: string;
  readonly fetchFn?: MobileFetch;
  readonly signal?: AbortSignal;
}

export type SaveSharedContentResult =
  | {
      readonly mode: "uploaded";
      readonly contentKind: "url" | "passage" | "image";
      readonly label: string;
      readonly entityId?: string;
    }
  | {
      readonly mode: "queued_offline";
      readonly contentKind: "url" | "passage";
      readonly label: string;
      readonly reason?: string;
    }
  | {
      readonly mode: "sign_in_required";
      readonly contentKind: "url" | "passage" | "image";
      readonly reason: string;
    }
  | {
      readonly mode: "billing_required";
      readonly contentKind: "url" | "passage" | "image";
      readonly reason: string;
    }
  | {
      readonly mode: "space_switch_required";
      readonly contentKind: "url" | "passage" | "image";
      readonly reason: string;
    }
  | {
      readonly mode: "failed_retryable";
      readonly contentKind: "url" | "passage" | "image";
      readonly reason: string;
    }
  | {
      readonly mode: "failed_terminal";
      readonly contentKind: "url" | "passage" | "image" | "empty";
      readonly reason: string;
    };

export async function saveSharedContent(
  options: SaveSharedContentOptions,
): Promise<SaveSharedContentResult> {
  const opId = options.idempotencyKey ?? createClientOpId();
  const fetchFn: MobileFetch =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const base = options.apiBaseUrl.replace(/\/$/, "");
  const nowIso = options.nowIso ?? new Date().toISOString();

  if (options.payload.kind === "image") {
    const label = options.payload.title?.trim() || "Shared Image";
    const uploaded = await uploadImageCapture({
      apiBaseUrl: base,
      authToken: options.authToken,
      provider: "api",
      bytes: options.payload.bytes,
      idempotencyKey: opId,
      ...(options.payload.title !== undefined
        ? { title: options.payload.title }
        : {}),
      ...(options.payload.caption !== undefined
        ? { caption: options.payload.caption }
        : {}),
      ...(options.payload.projectId !== undefined
        ? { projectId: options.payload.projectId }
        : {}),
      fetchFn,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    switch (uploaded.status) {
      case "uploaded":
        return {
          mode: "uploaded",
          contentKind: "image",
          label,
          entityId: uploaded.result.documentId,
        };
      case "auth_required":
        return {
          mode: "sign_in_required",
          contentKind: "image",
          reason: uploaded.reason,
        };
      case "billing_required":
        return {
          mode: "billing_required",
          contentKind: "image",
          reason: uploaded.reason,
        };
      case "invalid_media":
      case "permanent_failure":
        return {
          mode: "failed_terminal",
          contentKind: "image",
          reason: uploaded.reason,
        };
      case "transient_failure":
        return {
          mode: "failed_retryable",
          contentKind: "image",
          reason: uploaded.reason,
        };
      case "aborted":
        return {
          mode: "failed_retryable",
          contentKind: "image",
          reason: "Image upload cancelled.",
        };
      default: {
        const exhaustive: never = uploaded;
        return exhaustive;
      }
    }
  }

  const classified = classifySharedText(options.payload.rawText);
  if (classified.kind === "empty") {
    return {
      mode: "failed_terminal",
      contentKind: "empty",
      reason: "Enter a link or passage to save.",
    };
  }

  const contentKind: "url" | "passage" = classified.kind;
  const label = classified.kind === "url" ? classified.url : "Passage";
  const trimmedTitle = options.payload.title?.trim() ?? "";
  const trimmedNote = options.payload.note?.trim() ?? "";
  const projectId =
    options.payload.projectId !== undefined &&
    options.payload.projectId !== null &&
    options.payload.projectId.trim().length > 0
      ? options.payload.projectId
      : undefined;

  let candidateOp: unknown;
  if (classified.kind === "url") {
    const resolvedTitle =
      trimmedTitle.length > 0 ? trimmedTitle : (classified.title ?? "");
    candidateOp = {
      clientOpId: opId,
      kind: "capture.create",
      provider: "ios_share",
      url: classified.url,
      ...(resolvedTitle.length > 0
        ? { title: resolvedTitle.slice(0, 500) }
        : {}),
      readingStatus: "inbox",
      tags: [],
      ...(projectId !== undefined ? { projectId } : {}),
      fallbackToInbox: true,
    };
  } else {
    const fallbackSourceUrl =
      options.payload.sourceUrl !== undefined &&
      options.payload.sourceUrl !== null &&
      options.payload.sourceUrl.trim().length > 0
        ? parseBareHttpUrl(options.payload.sourceUrl)
        : null;
    const rawAttributedUrl = classified.sourceUrl ?? fallbackSourceUrl;
    const attributedUrl =
      rawAttributedUrl !== null && z.url().safeParse(rawAttributedUrl).success
        ? rawAttributedUrl
        : null;
    candidateOp = {
      clientOpId: opId,
      kind: "highlight.standalone.create",
      text: classified.text.slice(0, 20_000),
      provenance: "unverified",
      ...(trimmedNote.length > 0 ? { note: trimmedNote.slice(0, 20_000) } : {}),
      ...(trimmedTitle.length > 0
        ? { attributedWork: trimmedTitle.slice(0, 512) }
        : {}),
      ...(attributedUrl !== null ? { attributedUrl } : {}),
      ...(projectId !== undefined ? { projectId, fallbackToInbox: true } : {}),
    };
  }

  const parsedOp = SyncPushOpSchema.safeParse(candidateOp);
  if (!parsedOp.success) {
    return {
      mode: "failed_terminal",
      contentKind,
      reason: parsedOp.error.issues[0]?.message ?? "Invalid share payload",
    };
  }
  const syncOp: SyncPushOp = parsedOp.data;

  const queueOffline = (reason?: string): SaveSharedContentResult => {
    const offlineTarget = resolveOfflineShareTarget(options);
    if (offlineTarget.kind === "space_switch_required") {
      return {
        mode: "space_switch_required",
        contentKind,
        reason: SPACE_SWITCH_REQUIRED_REASON,
      };
    }
    const existing = options.store.getOutboxItem(syncOp.clientOpId);
    if (existing === null) {
      options.store.enqueueSyncOp(syncOp, {
        spaceId: offlineTarget.spaceId,
        createdAtIso: nowIso,
      });
    }
    return {
      mode: "queued_offline",
      contentKind,
      label,
      ...(reason !== undefined ? { reason } : {}),
    };
  };

  if (options.authToken.trim().length === 0) {
    return {
      mode: "sign_in_required",
      contentKind,
      reason: "Sign in to Almetia before saving.",
    };
  }

  try {
    const resp = await fetchFn(`${base}/v1/sync/push`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${options.authToken}`,
      },
      body: JSON.stringify({ ops: [syncOp] }),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });

    if (resp.ok) {
      const parsedReply = SyncPushResultSchema.safeParse(await resp.json());
      if (!parsedReply.success) {
        return queueOffline("Unexpected sync response");
      }
      const opResult = parsedReply.data.results[0];
      if (opResult === undefined) {
        return queueOffline("Missing sync operation result");
      }
      switch (opResult.status) {
        case "applied":
          return {
            mode: "uploaded",
            contentKind,
            label,
            ...(opResult.entityId !== null && opResult.entityId !== undefined
              ? { entityId: opResult.entityId }
              : {}),
          };
        case "conflict":
        case "rejected":
          return {
            mode: "failed_terminal",
            contentKind,
            reason: opResult.message,
          };
        default: {
          const exhaustive: never = opResult;
          return exhaustive;
        }
      }
    }

    const reason = await readResponseReason(resp);
    if (resp.status === 402) {
      return { mode: "billing_required", contentKind, reason };
    }
    const action = classifyOutboxReply(resp.status, reason);
    switch (action.kind) {
      case "succeeded":
        return { mode: "uploaded", contentKind, label };
      case "auth_required":
        return { mode: "sign_in_required", contentKind, reason: action.reason };
      case "failed":
        return { mode: "failed_terminal", contentKind, reason: action.reason };
      case "retry_backoff":
        return queueOffline(action.reason);
      default: {
        const exhaustive: never = action;
        return exhaustive;
      }
    }
  } catch {
    return queueOffline();
  }
}

export type ForegroundShareDrainOutcome =
  | { readonly mode: "synced"; readonly outcome: ActiveMobileSpaceSyncOutcome }
  | { readonly mode: "drained_offline"; readonly result: ShareDrainResult }
  | { readonly mode: "skipped_untrusted" };

export async function drainForegroundSharedCaptures(params: {
  readonly sessionUserId: string;
  readonly getStore: () => LocalSpaceStore;
  readonly syncActiveSpace: () => Promise<ActiveMobileSpaceSyncOutcome>;
  readonly appGroupBackend?: AppGroupFileBackend | null;
}): Promise<ForegroundShareDrainOutcome> {
  try {
    const outcome = await params.syncActiveSpace();
    return { mode: "synced", outcome };
  } catch {
    const store = params.getStore();
    const authorizedSpaceId = resolveAuthorizedMobileSpaceId({
      sessionUserId: params.sessionUserId,
      getStore: () => store,
    });
    if (authorizedSpaceId === null) {
      return { mode: "skipped_untrusted" };
    }
    const result = await drainPendingAppGroupShares({
      store,
      authorizedSpaceId,
      sessionUserId: params.sessionUserId,
      ...(params.appGroupBackend !== undefined
        ? { appGroupBackend: params.appGroupBackend }
        : {}),
    });
    return { mode: "drained_offline", result };
  }
}

export interface ForegroundShareDrainBootstrapOptions {
  readonly initialState: string | null | undefined;
  readonly subscribeAppState: (
    listener: (nextState: string) => void,
  ) => () => void;
  readonly drain: () => Promise<unknown>;
}

export function startForegroundShareDrainBootstrap(
  options: ForegroundShareDrainBootstrapOptions,
): () => void {
  let previousState = options.initialState;
  const runDrain = () => {
    void options.drain().catch(() => undefined);
  };

  if (previousState === "active") {
    runDrain();
  }

  return options.subscribeAppState((nextState) => {
    const prev = previousState;
    previousState = nextState;
    if (prev !== "active" && nextState === "active") {
      runDrain();
    }
  });
}
