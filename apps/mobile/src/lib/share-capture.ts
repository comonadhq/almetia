import {
  CaptureEventSummarySchema,
  DEFAULT_CAPTURE_MAX_RETRIES,
  type SyncPushOp,
  SyncPushOpSchema,
  SyncPushResultSchema,
} from "@almetia/schemas";
import {
  classifyOutboxReply,
  computeNextAttemptIso,
  createClientOpId,
  type LocalCaptureEventRow,
  type LocalSpaceStore,
  readResponseReason,
  type SyncFetch,
} from "@almetia/sqlite-sync";
import { z } from "zod";
import {
  isTrustedOfflineCache,
  notifyMobileSpaceViewChange,
  resolveAuthorizedMobileSpaceId,
} from "./mobile-space-view";
import {
  type ActiveMobileSpaceSyncOutcome,
  drainPendingAppGroupShares,
  type SerializedShareDrainOptions,
} from "./mobile-sync";
import { classifySharedText, parseBareHttpUrl } from "./share-classify";
import type { ShareKeyStore } from "./share-intent-guard";
import {
  type AppGroupFileBackend,
  drainAppGroupShareQueue,
  type ImageShareBackend,
  type ShareDrainResult,
  submitImageShare,
  syncProjectsSnapshot,
  wipeAppGroupQueue,
} from "./share-queue";
import {
  createCoalescedSyncScheduler,
  getMobileSyncEpoch,
  isMobileSyncInvalidated,
  notifyMobileOutboxEnqueued,
  subscribeMobileOutboxEnqueued,
} from "./sync-lifecycle";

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

const AppliedStandaloneHighlightServerRecordSchema = z.object({
  id: z.string().min(1).optional(),
  text: z.string().optional(),
  note: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  provenance: z.string().nullable().optional(),
  attributedTo: z.string().nullable().optional(),
  attributedWork: z.string().nullable().optional(),
  attributedUrl: z.string().nullable().optional(),
  attributedLocator: z.string().nullable().optional(),
  convertedFromDocumentId: z.string().nullable().optional(),
  contentHash: z.string().optional(),
  syncSeq: z.number().int().nonnegative().optional(),
  syncXid: z.number().int().nonnegative().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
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
  if (
    options.authToken.trim().length === 0 ||
    options.userId === null ||
    options.userId === ""
  ) {
    return {
      mode: "sign_in_required",
      url: extracted.url,
      reason: "Sign in to Almetia before saving.",
    };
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
  readonly imageBackend?: ImageShareBackend;
  readonly verifyAuthorizedSpace?: () => string | null;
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
      readonly captureEventId?: string;
      readonly resolvedToInbox?: boolean;
    }
  | {
      readonly mode: "queued_offline";
      readonly contentKind: "url" | "passage" | "image";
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
  const classified =
    options.payload.kind === "image"
      ? options.payload
      : {
          ...classifySharedText(options.payload.rawText),
          payload: options.payload,
        };
  const content = classified.kind;
  if (content === "empty")
    return {
      mode: "failed_terminal",
      contentKind: content,
      reason: "Enter a link or passage to save.",
    };
  const userId = options.userId ?? null;
  if (
    options.authToken.trim().length === 0 ||
    userId === null ||
    userId.length === 0
  ) {
    return {
      mode: "sign_in_required",
      contentKind: content,
      reason: "Sign in to Almetia before saving.",
    };
  }
  const startEpoch = getMobileSyncEpoch();
  let spaceId: string | null = null;
  try {
    spaceId = options.spaceId ?? options.store.getActiveSpaceId();
  } catch {
    spaceId = null;
  }
  function verifyAuthorizedSpace(): string | null {
    if (
      options.signal?.aborted ||
      isMobileSyncInvalidated(startEpoch) ||
      spaceId === null
    ) {
      return null;
    }
    try {
      if (
        isTrustedOfflineCache(options.store, userId) === false ||
        options.store.getActiveSpaceId() !== spaceId ||
        (options.verifyAuthorizedSpace &&
          options.verifyAuthorizedSpace() !== spaceId)
      ) {
        return null;
      }
      return spaceId;
    } catch {
      return null;
    }
  }
  if (spaceId === null || verifyAuthorizedSpace() === null) {
    return {
      mode: "space_switch_required",
      contentKind: content,
      reason: SPACE_SWITCH_REQUIRED_REASON,
    };
  }
  const opId = options.idempotencyKey ?? createClientOpId();
  const fetchFn: MobileFetch =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const base = options.apiBaseUrl.replace(/\/$/, "");
  const nowIso = options.nowIso ?? new Date().toISOString();

  if (classified.kind === "image") {
    const label = classified.title?.trim() || "Shared Image";
    const uploaded = await submitImageShare({
      spaceId,
      createdAt: nowIso,
      syncEpoch: startEpoch,
      verifyAuthorizedSpace,
      ...(options.imageBackend ? { backend: options.imageBackend } : {}),
      apiBaseUrl: base,
      authToken: options.authToken,
      provider: "api",
      bytes: classified.bytes,
      idempotencyKey: opId,
      ...(classified.title !== undefined ? { title: classified.title } : {}),
      ...(classified.caption !== undefined
        ? { caption: classified.caption }
        : {}),
      ...(classified.projectId !== undefined
        ? { projectId: classified.projectId }
        : {}),
      fetchFn,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    if (verifyAuthorizedSpace() !== spaceId)
      return {
        mode: "space_switch_required",
        contentKind: "image",
        reason: SPACE_SWITCH_REQUIRED_REASON,
      };
    switch (uploaded.status) {
      case "queued":
        return { mode: "queued_offline", contentKind: "image", label };
      case "uploaded":
        return {
          mode: "uploaded",
          contentKind: "image",
          label,
          entityId: uploaded.result.documentId,
          captureEventId: uploaded.result.captureEventId,
          resolvedToInbox: uploaded.result.resolvedToInbox,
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

  const contentKind: "url" | "passage" = classified.kind;
  const label = classified.kind === "url" ? classified.url : "Passage";
  const trimmedTitle = classified.payload.title?.trim() ?? "";
  const trimmedNote = classified.payload.note?.trim() ?? "";
  const projectId =
    classified.payload.projectId !== undefined &&
    classified.payload.projectId !== null &&
    classified.payload.projectId.trim().length > 0
      ? classified.payload.projectId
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
      classified.payload.sourceUrl !== undefined &&
      classified.payload.sourceUrl !== null &&
      classified.payload.sourceUrl.trim().length > 0
        ? parseBareHttpUrl(classified.payload.sourceUrl)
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
    if (verifyAuthorizedSpace() !== spaceId) {
      return {
        mode: "space_switch_required",
        contentKind,
        reason: SPACE_SWITCH_REQUIRED_REASON,
      };
    }
    const existing = options.store.getOutboxItem(syncOp.clientOpId);
    if (existing === null) {
      options.store.enqueueSyncOp(syncOp, {
        spaceId,
        createdAtIso: nowIso,
      });
      notifyMobileOutboxEnqueued();
    }
    return {
      mode: "queued_offline",
      contentKind,
      label,
      ...(reason !== undefined ? { reason } : {}),
    };
  };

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

    if (verifyAuthorizedSpace() !== spaceId) {
      return {
        mode: "space_switch_required",
        contentKind,
        reason: SPACE_SWITCH_REQUIRED_REASON,
      };
    }

    if (resp.ok) {
      const rawReply: unknown = await resp.json();
      if (verifyAuthorizedSpace() !== spaceId) {
        return {
          mode: "space_switch_required",
          contentKind,
          reason: SPACE_SWITCH_REQUIRED_REASON,
        };
      }
      const parsedReply = SyncPushResultSchema.safeParse(rawReply);
      if (!parsedReply.success) {
        return queueOffline("Unexpected sync response");
      }
      const opResult = parsedReply.data.results[0];
      if (
        opResult === undefined ||
        opResult.clientOpId !== opId ||
        opResult.kind !== syncOp.kind
      ) {
        return queueOffline("Missing sync operation result");
      }
      switch (opResult.status) {
        case "applied": {
          if (syncOp.kind === "highlight.standalone.create") {
            const parsedRecord =
              opResult.serverRecord !== undefined
                ? AppliedStandaloneHighlightServerRecordSchema.safeParse(
                    opResult.serverRecord,
                  )
                : null;
            const record = parsedRecord?.success
              ? parsedRecord.data
              : undefined;
            const highlightId =
              opResult.entityId !== null &&
              opResult.entityId !== undefined &&
              opResult.entityId.length > 0
                ? opResult.entityId
                : record?.id;
            if (
              highlightId !== undefined &&
              verifyAuthorizedSpace() === spaceId
            ) {
              try {
                const hydrated = options.store.upsertStandaloneHighlight({
                  id: highlightId,
                  spaceId,
                  text: record?.text ?? syncOp.text,
                  note:
                    record !== undefined && record.note !== undefined
                      ? record.note
                      : (syncOp.note ?? null),
                  color:
                    record !== undefined && record.color !== undefined
                      ? record.color
                      : (syncOp.color ?? null),
                  provenance:
                    record !== undefined && record.provenance !== undefined
                      ? record.provenance
                      : (syncOp.provenance ?? "unverified"),
                  attributedTo:
                    record !== undefined && record.attributedTo !== undefined
                      ? record.attributedTo
                      : (syncOp.attributedTo ?? null),
                  attributedWork:
                    record !== undefined && record.attributedWork !== undefined
                      ? record.attributedWork
                      : (syncOp.attributedWork ?? null),
                  attributedUrl:
                    record !== undefined && record.attributedUrl !== undefined
                      ? record.attributedUrl
                      : (syncOp.attributedUrl ?? null),
                  attributedLocator:
                    record !== undefined &&
                    record.attributedLocator !== undefined
                      ? record.attributedLocator
                      : (syncOp.attributedLocator ?? null),
                  convertedFromDocumentId:
                    record !== undefined &&
                    record.convertedFromDocumentId !== undefined
                      ? record.convertedFromDocumentId
                      : null,
                  contentHash: record?.contentHash ?? `ack:${highlightId}`,
                  syncSeq: record?.syncSeq ?? 0,
                  syncXid: record?.syncXid ?? 0,
                  updatedAt: opResult.replayed
                    ? (record?.updatedAt ??
                      record?.createdAt ??
                      "1970-01-01T00:00:00.000Z")
                    : (record?.updatedAt ?? record?.createdAt ?? nowIso),
                  ...(syncOp.projectId !== undefined &&
                  opResult.resolvedToInbox !== true
                    ? {
                        projectId: syncOp.projectId,
                        projectAttachedAt: opResult.replayed
                          ? "1970-01-01T00:00:00.000Z"
                          : nowIso,
                        projectAllowAfterTombstone: !opResult.replayed,
                      }
                    : {}),
                  requireActiveSpaceMatch: true,
                });
                if (hydrated) {
                  notifyMobileSpaceViewChange();
                }
              } catch {}
            }
          }
          return {
            mode: "uploaded",
            contentKind,
            label,
            ...(opResult.captureEventId
              ? { captureEventId: opResult.captureEventId }
              : {}),
            ...(opResult.resolvedToInbox === undefined
              ? {}
              : { resolvedToInbox: opResult.resolvedToInbox }),
            ...(opResult.entityId !== null && opResult.entityId !== undefined
              ? { entityId: opResult.entityId }
              : {}),
          };
        }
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
    if (verifyAuthorizedSpace() !== spaceId) {
      return {
        mode: "space_switch_required",
        contentKind,
        reason: SPACE_SWITCH_REQUIRED_REASON,
      };
    }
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

export function canResumeShareDraft(
  draft: { readonly userId: string | null; readonly spaceId: string | null },
  userId: string | null,
  spaceId: string | null,
): boolean {
  return (
    userId !== null &&
    spaceId !== null &&
    (draft.userId === null || draft.userId === userId) &&
    (draft.spaceId === null || draft.spaceId === spaceId)
  );
}

export type ShareCaptureEvent = Pick<
  LocalCaptureEventRow,
  | "id"
  | "space_id"
  | "idempotency_key"
  | "state"
  | "retry_count"
  | "resolved_to_inbox"
  | "result_document_id"
  | "payload_purged_at"
>;

export function takeInboxNotice(
  event: Pick<ShareCaptureEvent, "id" | "resolved_to_inbox">,
  storage: ShareKeyStore,
): string | null {
  const key = "capture-inbox:" + event.id;
  if (event.resolved_to_inbox !== 1 || storage.get(key) !== undefined)
    return null;
  storage.set(key, "seen");
  return "Project was removed; saved to Inbox";
}

export function canRetryCapture(
  event: ShareCaptureEvent,
  maxRetries = DEFAULT_CAPTURE_MAX_RETRIES,
): boolean {
  return (
    event.state === "failed" &&
    event.retry_count < maxRetries &&
    event.payload_purged_at === null
  );
}

const CaptureReplySchema = z.object({
  capture: CaptureEventSummarySchema.pick({
    id: true,
    spaceId: true,
    idempotencyKey: true,
    state: true,
    retryCount: true,
    resolvedToInbox: true,
    resultDocumentId: true,
    payloadPurgedAt: true,
  }).strip(),
});

export async function retryCaptureEvent(
  event: ShareCaptureEvent,
  options: {
    readonly spaceId: string;
    readonly authToken: string;
    readonly apiBaseUrl: string;
    readonly maxRetries?: number;
    readonly fetchFn?: MobileFetch;
    readonly signal?: AbortSignal;
  },
): Promise<ShareCaptureEvent | null> {
  if (
    event.space_id !== options.spaceId ||
    options.authToken.trim().length === 0 ||
    options.signal?.aborted ||
    canRetryCapture(event, options.maxRetries) === false
  )
    return null;
  const request: MobileFetch = options.fetchFn ?? fetch;
  const response = await request(
    options.apiBaseUrl.replace(/\/$/, "") + "/v1/captures/retry",
    {
      method: "POST",
      headers: {
        authorization: "Bearer " + options.authToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: event.id }),
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
  if (response.ok === false)
    throw new Error(await readResponseReason(response));
  const { capture } = CaptureReplySchema.parse(await response.json());
  if (
    capture.spaceId !== options.spaceId ||
    capture.id !== event.id ||
    capture.idempotencyKey !== event.idempotency_key
  )
    throw new Error("The retry returned a different Capture Event.");
  return {
    id: capture.id,
    space_id: capture.spaceId,
    idempotency_key: capture.idempotencyKey,
    state: capture.state,
    retry_count: capture.retryCount,
    resolved_to_inbox: Number(capture.resolvedToInbox),
    result_document_id: capture.resultDocumentId,
    payload_purged_at: capture.payloadPurgedAt,
  };
}

export async function waitForCaptureDocument(options: {
  readonly documentId?: string | null;
  readonly poll: () => string | null | Promise<string | null>;
  readonly signal: AbortSignal;
  readonly maxAttempts?: number;
  readonly intervalMs?: number;
}): Promise<string | null> {
  const { signal, documentId, maxAttempts = 12, intervalMs = 500 } = options;
  if (signal.aborted) return null;
  if (documentId) return documentId;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const id = await options.poll();
    if (signal.aborted) return null;
    if (id) return id;
    if (attempt + 1 < maxAttempts)
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, intervalMs);
        signal.addEventListener("abort", done, { once: true });
      });
    if (signal.aborted) return null;
  }
  return null;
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

export interface MobileSyncNetworkState {
  readonly isConnected?: boolean | null | undefined;
  readonly isInternetReachable?: boolean | null | undefined;
}

export interface MobileSyncBootstrapOptions {
  readonly initialAppState: string | null | undefined;
  readonly subscribeAppState: (
    listener: (nextState: string) => void,
  ) => () => void;
  readonly subscribeNetwork: (
    listener: (state: MobileSyncNetworkState) => void,
  ) => () => void;
  readonly getInitialNetworkState?: () => Promise<MobileSyncNetworkState>;
  readonly runDrain: () => Promise<void>;
}

function isNetworkOnline(state: MobileSyncNetworkState): boolean {
  return state.isConnected === true && state.isInternetReachable !== false;
}

export function startMobileSyncBootstrap(
  options: MobileSyncBootstrapOptions,
): () => void {
  let active = true;
  let isOnline = true;
  let wasOffline = false;
  let hasNetworkEvent = false;
  let pendingWhileOffline = false;

  const scheduler = createCoalescedSyncScheduler(async () => {
    if (!active || !isOnline) {
      pendingWhileOffline = true;
      return;
    }
    pendingWhileOffline = false;
    await options.runDrain();
  });

  if (options.getInitialNetworkState !== undefined) {
    void options
      .getInitialNetworkState()
      .then((state) => {
        if (!active || hasNetworkEvent) return;
        const online = isNetworkOnline(state);
        isOnline = online;
        if (!online) {
          wasOffline = true;
          scheduler.cancelPending();
        }
      })
      .catch(() => undefined);
  }

  const stopForegroundDrain = startForegroundShareDrainBootstrap({
    initialState: options.initialAppState,
    subscribeAppState: options.subscribeAppState,
    drain: () => {
      if (!isOnline) {
        pendingWhileOffline = true;
        return Promise.resolve();
      }
      return scheduler.trigger();
    },
  });

  const stopNetwork = options.subscribeNetwork((state) => {
    hasNetworkEvent = true;
    const online = isNetworkOnline(state);
    isOnline = online;
    if (!online) {
      wasOffline = true;
      scheduler.cancelPending();
      return;
    }
    if (wasOffline || pendingWhileOffline) {
      wasOffline = false;
      pendingWhileOffline = false;
      void scheduler.trigger().catch(() => undefined);
    }
  });

  const stopOutbox = subscribeMobileOutboxEnqueued(() => {
    if (isOnline) {
      void scheduler.trigger().catch(() => undefined);
    } else {
      pendingWhileOffline = true;
    }
  });

  return () => {
    active = false;
    stopOutbox();
    stopForegroundDrain();
    stopNetwork();
    scheduler.cancelPending();
  };
}
