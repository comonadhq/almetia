import { z } from "zod";

export const DEFAULT_API_BASE_URL = "https://api.almetia.com";
export const DEFAULT_PORTAL_BASE_URL = "https://app.almetia.com";
export const STORAGE_KEY_CONFIG = "almetia_clipper_config_v1";

export const ExtensionConfigSchema = z.object({
  apiBaseUrl: z.url(),
  token: z.string().trim().min(1),
});
export type ExtensionConfig = z.infer<typeof ExtensionConfigSchema>;

export const SpaceMeResponseSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  inboxSlug: z.string(),
  plan: z.string(),
});
export type SpaceMeResponse = z.infer<typeof SpaceMeResponseSchema>;

export function formatSpaceDisplayName(name: string | null): string {
  if (name === null) return "your Almetia Space";
  const trimmed = name.trim();
  return trimmed.length > 0 ? trimmed : "your Almetia Space";
}

export const SaveUrlResponseSchema = z.object({
  document: z.object({
    id: z.string(),
    title: z.string(),
    canonicalUrl: z.string().nullable(),
    readingStatus: z.string(),
    fetchStatus: z.string(),
  }),
  jobQueued: z.boolean(),
});
export type SaveUrlResponse = z.infer<typeof SaveUrlResponseSchema>;

export const CreateHighlightResponseSchema = z.object({
  highlight: z.object({
    id: z.string(),
    documentId: z.string(),
    text: z.string(),
    note: z.string().nullable(),
  }),
  deduplicated: z.boolean(),
  recallCardCreated: z.boolean(),
});
export type CreateHighlightResponse = z.infer<
  typeof CreateHighlightResponseSchema
>;

const ApiErrorBodySchema = z.object({
  error: z.string().optional(),
  message: z.string().optional(),
});

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export type UrlValidationResult =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly reason: string };

export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("API URL must use http or https");
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

export function validateClippableUrl(
  rawUrl: string | undefined,
): UrlValidationResult {
  if (rawUrl === undefined || rawUrl.trim().length === 0) {
    return { ok: false, reason: "Active tab has no URL to save." };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Active tab URL is invalid." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      reason: "Almetia can only clip http and https web pages.",
    };
  }
  return { ok: true, url: parsed.toString() };
}

export function buildPortalDocumentUrl(
  documentId: string,
  portalBaseUrl = DEFAULT_PORTAL_BASE_URL,
): string {
  const cleanBase = portalBaseUrl.replace(/\/+$/, "");
  return `${cleanBase}/documents/${encodeURIComponent(documentId)}`;
}

async function parseErrorMessage(response: Response): Promise<string> {
  try {
    const raw: unknown = await response.json();
    const parsed = ApiErrorBodySchema.safeParse(raw);
    if (parsed.success && parsed.data.message !== undefined) {
      return parsed.data.message;
    }
    if (parsed.success && parsed.data.error !== undefined) {
      return parsed.data.error;
    }
  } catch {
    return statusFallbackMessage(response.status);
  }
  return statusFallbackMessage(response.status);
}

function statusFallbackMessage(status: number): string {
  if (status === 401) {
    return "Token rejected. Check your Personal Access Token in Settings.";
  }
  if (status === 403) {
    return "Token lacks required scopes (space:read, documents:write, highlights:write).";
  }
  return `API request failed (${status})`;
}

async function apiJsonRequest<T>(
  config: ExtensionConfig,
  path: string,
  init: { readonly method: "GET" | "POST"; readonly body?: unknown },
  schema: z.ZodType<T>,
  fetchImpl: FetchLike,
): Promise<T> {
  const baseUrl = normalizeBaseUrl(config.apiBaseUrl);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.token.trim()}`,
    Accept: "application/json",
  };
  let body: string | undefined;
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  const requestInit: RequestInit =
    body === undefined
      ? { method: init.method, headers }
      : { method: init.method, headers, body };
  const response = await fetchImpl(`${baseUrl}${path}`, requestInit);
  if (!response.ok) {
    throw new Error(await parseErrorMessage(response));
  }
  const json: unknown = await response.json();
  return schema.parse(json);
}

export async function testApiConnection(
  config: ExtensionConfig,
  fetchImpl: FetchLike = fetch,
): Promise<SpaceMeResponse> {
  const validConfig = ExtensionConfigSchema.parse(config);
  return apiJsonRequest(
    validConfig,
    "/v1/space/me",
    { method: "GET" },
    SpaceMeResponseSchema,
    fetchImpl,
  );
}

export interface ClipInput {
  readonly url: string;
  readonly title?: string | undefined;
  readonly selectionText?: string | undefined;
  readonly note?: string | undefined;
}

export interface ClipResult {
  readonly documentId: string;
  readonly title: string;
  readonly portalUrl: string;
  readonly highlightId: string | null;
  readonly highlightDeduplicated: boolean;
}

export async function clipPageAndOptionalHighlight(
  config: ExtensionConfig,
  input: ClipInput,
  fetchImpl: FetchLike = fetch,
): Promise<ClipResult> {
  const validConfig = ExtensionConfigSchema.parse(config);
  const checkedUrl = validateClippableUrl(input.url);
  if (!checkedUrl.ok) {
    throw new Error(checkedUrl.reason);
  }

  const trimmedTitle = input.title?.trim();
  const savePayload: { url: string; title?: string } =
    trimmedTitle !== undefined && trimmedTitle.length > 0
      ? { url: checkedUrl.url, title: trimmedTitle.slice(0, 500) }
      : { url: checkedUrl.url };

  const saved = await apiJsonRequest(
    validConfig,
    "/v1/documents/save-url",
    { method: "POST", body: savePayload },
    SaveUrlResponseSchema,
    fetchImpl,
  );

  const trimmedSelection = input.selectionText?.trim() ?? "";
  const trimmedNote = input.note?.trim() ?? "";

  if (trimmedSelection.length === 0) {
    return {
      documentId: saved.document.id,
      title: saved.document.title,
      portalUrl: buildPortalDocumentUrl(saved.document.id),
      highlightId: null,
      highlightDeduplicated: false,
    };
  }

  const highlightPayload: {
    documentId: string;
    text: string;
    note?: string;
  } =
    trimmedNote.length > 0
      ? {
          documentId: saved.document.id,
          text: trimmedSelection.slice(0, 20_000),
          note: trimmedNote.slice(0, 20_000),
        }
      : {
          documentId: saved.document.id,
          text: trimmedSelection.slice(0, 20_000),
        };

  const createdHighlight = await apiJsonRequest(
    validConfig,
    "/v1/highlights",
    { method: "POST", body: highlightPayload },
    CreateHighlightResponseSchema,
    fetchImpl,
  );

  return {
    documentId: saved.document.id,
    title: saved.document.title,
    portalUrl: buildPortalDocumentUrl(saved.document.id),
    highlightId: createdHighlight.highlight.id,
    highlightDeduplicated: createdHighlight.deduplicated,
  };
}
