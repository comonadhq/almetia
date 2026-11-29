import type { LocalSpaceStore } from "@almetia/sqlite-sync";

export interface ExtractedShare {
  readonly url: string;
  readonly title?: string;
}

const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"{}|\\^`[\]]+/i;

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

export type MobileFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface ShareCaptureResult {
  readonly mode: "uploaded" | "queued_offline";
  readonly url: string;
  readonly documentId?: string;
}

export async function captureSharedLink(options: {
  readonly rawText: string;
  readonly store: LocalSpaceStore;
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly fetchFn?: MobileFetch;
}): Promise<ShareCaptureResult> {
  const extracted = extractSharedUrl(options.rawText);
  if (extracted === null) {
    throw new Error("No valid HTTP or HTTPS URL found in shared text");
  }
  const fetchFn: MobileFetch =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const base = options.apiBaseUrl.replace(/\/$/, "");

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
      const body = (await resp.json()) as { document?: { id?: string } };
      return {
        mode: "uploaded",
        url: extracted.url,
        ...(body.document?.id !== undefined
          ? { documentId: body.document.id }
          : {}),
      };
    }
  } catch {
    // Offline fallback queues into SQLite outbox below.
  }

  const outboxId = `url:${extracted.url}`;
  options.store.enqueueOutbox(outboxId, "save_url", {
    url: extracted.url,
    ...(extracted.title !== undefined ? { title: extracted.title } : {}),
  });
  return { mode: "queued_offline", url: extracted.url };
}
