import { z } from "zod";

export type MobileFetch = (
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

export type OutboxReplyAction =
  | { readonly kind: "succeeded" }
  | {
      readonly kind: "auth_required";
      readonly status: 401;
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
  if (status === 401) {
    return { kind: "auth_required", status: 401, reason };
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
