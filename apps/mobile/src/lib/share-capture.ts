import type { LocalSpaceStore } from "@almetia/sqlite-sync";
import { z } from "zod";
import {
  classifyOutboxReply,
  computeNextAttemptIso,
  type MobileFetch,
  readResponseReason,
} from "./outbox-policy";

export type { MobileFetch } from "./outbox-policy";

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
      readonly mode: "failed";
      readonly url: string;
      readonly reason: string;
    };

export interface SaveShareOptions {
  readonly rawText: string;
  readonly store: LocalSpaceStore;
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly spaceId?: string;
  readonly nowIso?: string;
  readonly fetchFn?: MobileFetch;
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
  const spaceId = options.spaceId ?? options.store.getActiveSpaceId() ?? "";
  const nowIso = options.nowIso ?? new Date().toISOString();
  const outboxId = `url:${extracted.url}`;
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

    options.store.enqueueOutbox(outboxId, "save_url", outboxPayload, {
      spaceId,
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
    options.store.enqueueOutbox(outboxId, "save_url", outboxPayload, {
      spaceId,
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
