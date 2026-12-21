import {
  CaptureEventDetailSchema,
  type ExtensionBrowser,
  ExtensionTokenExchangeSuccessSchema,
  HttpUrlSchema,
  type MediaMime,
  MediaCreateUploadResultSchema,
  MediaFinalizeResultSchema,
  type PageCaptureInput,
  type PageCaptureResult,
  PageCaptureResultSchema,
  type PageCaptureUploadedMedia,
} from "@almetia/schemas";
import { z } from "zod";
import type { CaptureReceipt } from "./capture-receipt";

export const DEFAULT_API_BASE_URL = "https://api.almetia.com";
export const DEFAULT_PORTAL_BASE_URL = "https://app.almetia.com";
export const STORAGE_KEY_CONFIG = "almetia_clipper_config_v1";
export const STORAGE_KEY_PREFERENCES = "almetia_clipper_prefs_v1";
export const STORAGE_KEY_PROJECTS_CACHE = "almetia_clipper_projects_v1";

export const ExtensionConfigSchema = z.object({
  apiBaseUrl: HttpUrlSchema,
  portalBaseUrl: HttpUrlSchema.optional(),
  token: z.string().trim().min(1),
  tokenId: z.string().optional(),
  expiresAt: z.string().nullable().optional(),
  authMethod: z.enum(["pkce", "pat"]).optional(),
  browser: z.enum(["chrome", "edge", "firefox"]).optional(),
  scopes: z.array(z.string()).optional(),
  spaceId: z.string().min(1).nullable().optional(),
  spaceCheckFailures: z.number().int().nonnegative().optional(),
  spaceName: z.string().nullable().optional(),
  authStatus: z.enum(["valid", "expired", "lapsed"]).optional(),
});
export type ExtensionConfig = z.infer<typeof ExtensionConfigSchema>;

export const ExtensionPreferencesSchema = z.object({
  pageAsSeenDefault: z.boolean().default(true),
  lastProjectId: z.uuid().nullable().default(null),
  defaultReadingStatus: z.enum(["inbox", "later", "archived"]).default("inbox"),
});
export type ExtensionPreferences = z.infer<typeof ExtensionPreferencesSchema>;

export const CachedProjectSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1),
  status: z.enum(["active", "archived"]).default("active"),
});
export type CachedProject = z.infer<typeof CachedProjectSchema>;

export function projectCache(
  config: ExtensionConfig,
  projects: readonly CachedProject[],
) {
  return {
    apiBaseUrl: normalizeBaseUrl(config.apiBaseUrl),
    spaceId: config.spaceId ?? null,
    projects,
  };
}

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
    fetchStatus: z.enum(["pending", "fetching", "ready", "failed"]),
  }),
  jobQueued: z.boolean(),
  captureEventId: z.uuid(),
  deduplicated: z.boolean().optional(),
  resolvedToInbox: z.boolean().optional(),
});
export type SaveUrlResponse = z.infer<typeof SaveUrlResponseSchema>;

export const DocumentSummaryItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  canonicalUrl: z.string().nullable(),
  readingStatus: z.string(),
  brainStatus: z.string().optional(),
  fetchStatus: z.string(),
  updatedAt: z.string().optional(),
});
export type DocumentSummaryItem = z.infer<typeof DocumentSummaryItemSchema>;

export const ListDocumentsResponseSchema = z.object({
  documents: z.array(DocumentSummaryItemSchema),
  nextCursor: z.string().nullable(),
});
export type ListDocumentsResponse = z.infer<typeof ListDocumentsResponseSchema>;

export const DocumentDetailHighlightSchema = z.object({
  id: z.string(),
  text: z.string(),
  note: z.string().nullable(),
  color: z.string().nullable().optional(),
  anchor: z
    .object({
      prefix: z.string().optional(),
      suffix: z.string().optional(),
    })
    .nullable()
    .optional(),
  createdAt: z.string(),
});
export type DocumentDetailHighlight = z.infer<
  typeof DocumentDetailHighlightSchema
>;

export const DocumentDetailResponseSchema = z.object({
  document: DocumentSummaryItemSchema,
  highlights: z.array(DocumentDetailHighlightSchema).default([]),
  projects: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        status: z.enum(["active", "archived"]),
      }),
    )
    .default([]),
  projectIds: z.array(z.string()).default([]),
});
export type DocumentDetailResponse = z.infer<
  typeof DocumentDetailResponseSchema
>;

export const ListProjectsResponseSchema = z.object({
  projects: z.array(
    z.object({
      id: z.uuid(),
      name: z.string().min(1),
      status: z.enum(["active", "archived"]).default("active"),
    }),
  ),
});

export const CreateProjectResponseSchema = z.object({
  project: z.object({
    id: z.uuid(),
    name: z.string().min(1),
    status: z.enum(["active", "archived"]).default("active"),
  }),
});

export const CaptureDetailResponseSchema = z.object({
  capture: CaptureEventDetailSchema.pick({
    id: true,
    spaceId: true,
    state: true,
    resultDocumentId: true,
    destinationProjectId: true,
    resolvedToInbox: true,
    errorMessage: true,
    errorCode: true,
  })
    .partial({
      destinationProjectId: true,
      resolvedToInbox: true,
      errorMessage: true,
      errorCode: true,
    })
    .strip(),
});
export type CaptureDetailResponse = z.infer<typeof CaptureDetailResponseSchema>;

export const CaptureRetryResponseSchema = z.object({
  capture: CaptureDetailResponseSchema.shape.capture,
  jobQueued: z.boolean(),
});
export type CaptureRetryResponse = z.infer<typeof CaptureRetryResponseSchema>;

export const CreateHighlightResponseSchema = z.object({
  highlight: z.object({
    id: z.string(),
    documentId: z.string(),
    text: z.string(),
    note: z.string().nullable(),
  }),
  deduplicated: z.boolean(),
  recallCardCreated: z.boolean(),
  captureEventId: z.string().min(1).optional(),
});
export type CreateHighlightResponse = z.infer<
  typeof CreateHighlightResponseSchema
>;

export const CreateStandaloneHighlightResponseSchema = z.object({
  highlight: z.object({
    id: z.string(),
    text: z.string(),
    note: z.string().nullable(),
  }),
  deduplicated: z.boolean().optional(),
  captureEventId: z.string().optional(),
});
export type CreateStandaloneHighlightResponse = z.infer<
  typeof CreateStandaloneHighlightResponseSchema
>;

export const AttachTranscriptResponseSchema = z.object({
  documentId: z.string(),
  snapshotId: z.string(),
  format: z.enum(["vtt", "srt", "txt"]),
  cueCount: z.number().int().nonnegative(),
  wordCount: z.number().int().nonnegative(),
  chunksCreated: z.number().int().nonnegative(),
});
export type AttachTranscriptResponse = z.infer<
  typeof AttachTranscriptResponseSchema
>;

const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);

export function isYouTubeVideoUrl(rawUrl: string | undefined): boolean {
  if (rawUrl === undefined || rawUrl.trim().length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (host === "youtu.be" || host === "www.youtu.be") {
    return segments.length === 1 && YOUTUBE_VIDEO_ID_RE.test(segments[0] ?? "");
  }
  if (!YOUTUBE_HOSTS.has(host)) return false;
  const head = (segments[0] ?? "").toLowerCase();
  if (head === "watch") {
    return (
      segments.length === 1 &&
      YOUTUBE_VIDEO_ID_RE.test(parsed.searchParams.get("v") ?? "")
    );
  }
  if (
    head === "shorts" ||
    head === "embed" ||
    head === "live" ||
    head === "v"
  ) {
    return segments.length === 2 && YOUTUBE_VIDEO_ID_RE.test(segments[1] ?? "");
  }
  return false;
}

export function cleanYouTubeTabTitle(
  rawTitle: string | undefined,
): string | undefined {
  if (rawTitle === undefined) return undefined;
  const cleaned = rawTitle
    .trim()
    .replace(/^\(\d+\)\s+/, "")
    .replace(/\s+-\s+YouTube$/i, "")
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

const ApiErrorBodySchema = z.object({
  error: z.string().optional(),
  message: z.string().optional(),
  code: z.string().optional(),
});

export class ExtensionApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly isAuthError: boolean;
  readonly isLapsedError: boolean;
  readonly isNetworkError: boolean;

  constructor(
    message: string,
    options: {
      readonly status: number;
      readonly code?: string | null;
      readonly isNetworkError?: boolean;
    },
  ) {
    super(message);
    this.name = "ExtensionApiError";
    this.status = options.status;
    this.code = options.code ?? null;
    this.isAuthError = options.status === 401;
    this.isLapsedError = options.status === 402;
    this.isNetworkError = options.isNetworkError ?? false;
  }
}

export function isRetryableCaptureError(error: unknown): boolean {
  if (error instanceof ExtensionApiError) {
    if (error.isAuthError || error.isLapsedError) return false;
    if (error.isNetworkError) return true;
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  return true;
}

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

export function derivePortalBaseUrl(config?: {
  readonly portalBaseUrl?: string | undefined;
  readonly apiBaseUrl?: string | undefined;
}): string {
  if (
    config?.portalBaseUrl !== undefined &&
    config.portalBaseUrl.trim().length > 0
  ) {
    return normalizeBaseUrl(config.portalBaseUrl);
  }
  if (config?.apiBaseUrl !== undefined) {
    try {
      const parsed = new URL(config.apiBaseUrl);
      if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") {
        return `${parsed.protocol}//${parsed.hostname}:3601`;
      }
    } catch {
      return DEFAULT_PORTAL_BASE_URL;
    }
  }
  return DEFAULT_PORTAL_BASE_URL;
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

export function buildPortalSettingsBillingUrl(
  portalBaseUrl = DEFAULT_PORTAL_BASE_URL,
): string {
  const cleanBase = portalBaseUrl.replace(/\/+$/, "");
  return `${cleanBase}/settings#billing`;
}

export function buildPortalTokensUrl(
  portalBaseUrl = DEFAULT_PORTAL_BASE_URL,
): string {
  const cleanBase = portalBaseUrl.replace(/\/+$/, "");
  return `${cleanBase}/settings#tokens`;
}

async function parseErrorResponse(response: Response): Promise<{
  readonly message: string;
  readonly code: string | null;
}> {
  try {
    const raw: unknown = await response.json();
    const parsed = ApiErrorBodySchema.safeParse(raw);
    if (parsed.success) {
      const code = parsed.data.error ?? parsed.data.code ?? null;
      if (parsed.data.message !== undefined) {
        return { message: parsed.data.message, code };
      }
      if (parsed.data.error !== undefined) {
        return { message: parsed.data.error, code };
      }
    }
  } catch {
    return { message: statusFallbackMessage(response.status), code: null };
  }
  return { message: statusFallbackMessage(response.status), code: null };
}

function statusFallbackMessage(status: number): string {
  if (status === 401) {
    return "Token rejected. Reconnect the extension or check your Personal Access Token in Settings.";
  }
  if (status === 402) {
    return "Your Almetia Space trial or subscription has lapsed. Update billing in Settings.";
  }
  if (status === 403) {
    return "Token lacks required scopes (space:read, documents:write, highlights:write, projects:write).";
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
      ? { method: init.method, headers, credentials: "omit" }
      : { method: init.method, headers, body, credentials: "omit" };

  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}${path}`, requestInit);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Network request failed";
    throw new ExtensionApiError(message, {
      status: 0,
      code: "network_error",
      isNetworkError: true,
    });
  }

  if (!response.ok) {
    const parsedErr = await parseErrorResponse(response);
    throw new ExtensionApiError(parsedErr.message, {
      status: response.status,
      code: parsedErr.code,
    });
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

export async function listProjects(
  config: ExtensionConfig,
  fetchImpl: FetchLike = fetch,
): Promise<readonly CachedProject[]> {
  const validConfig = ExtensionConfigSchema.parse(config);
  const res = await apiJsonRequest(
    validConfig,
    "/v1/projects?status=active&limit=100",
    { method: "GET" },
    ListProjectsResponseSchema,
    fetchImpl,
  );
  return res.projects.map((p) => ({
    id: p.id,
    name: p.name,
    status: p.status,
  }));
}

export async function createProject(
  config: ExtensionConfig,
  input: { readonly name: string; readonly descriptionMarkdown?: string },
  fetchImpl: FetchLike = fetch,
): Promise<CachedProject> {
  const validConfig = ExtensionConfigSchema.parse(config);
  const trimmedName = input.name.trim();
  const body =
    input.descriptionMarkdown !== undefined
      ? { name: trimmedName, descriptionMarkdown: input.descriptionMarkdown }
      : { name: trimmedName };
  const res = await apiJsonRequest(
    validConfig,
    "/v1/projects",
    { method: "POST", body },
    CreateProjectResponseSchema,
    fetchImpl,
  );
  return {
    id: res.project.id,
    name: res.project.name,
    status: res.project.status,
  };
}

export async function findDocumentByUrl(
  config: ExtensionConfig,
  rawUrl: string,
  fetchImpl: FetchLike = fetch,
): Promise<DocumentSummaryItem | null> {
  const validConfig = ExtensionConfigSchema.parse(config);
  const checked = validateClippableUrl(rawUrl);
  if (!checked.ok) return null;
  const res = await apiJsonRequest(
    validConfig,
    `/v1/documents?url=${encodeURIComponent(checked.url)}&limit=1`,
    { method: "GET" },
    ListDocumentsResponseSchema,
    fetchImpl,
  );
  return res.documents[0] ?? null;
}

export async function getDocumentDetail(
  config: ExtensionConfig,
  documentId: string,
  fetchImpl: FetchLike = fetch,
): Promise<DocumentDetailResponse> {
  const validConfig = ExtensionConfigSchema.parse(config);
  return apiJsonRequest(
    validConfig,
    `/v1/documents/detail?documentId=${encodeURIComponent(documentId)}`,
    { method: "GET" },
    DocumentDetailResponseSchema,
    fetchImpl,
  );
}

export async function createMediaUpload(
  config: ExtensionConfig,
  input: {
    readonly mimeType: MediaMime;
    readonly byteSize: number;
    readonly sourceUrl?: string | undefined;
  },
  fetchImpl: FetchLike = fetch,
) {
  const validConfig = ExtensionConfigSchema.parse(config);
  const body: Record<string, unknown> = {
    mimeType: input.mimeType,
    byteSize: input.byteSize,
    origin: "clip",
  };
  if (input.sourceUrl !== undefined) {
    body.sourceUrl = input.sourceUrl;
  }
  return apiJsonRequest(
    validConfig,
    "/v1/media/uploads",
    { method: "POST", body },
    MediaCreateUploadResultSchema,
    fetchImpl,
  );
}

export async function uploadMediaBytes(
  uploadUrl: string,
  bytes: Uint8Array,
  mimeType: MediaMime,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  let response: Response;
  try {
    response = await fetchImpl(uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": mimeType },
      body: copy.buffer,
      credentials: "omit",
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Media upload failed";
    throw new ExtensionApiError(message, {
      status: 0,
      code: "network_error",
      isNetworkError: true,
    });
  }
  if (!response.ok) {
    throw new ExtensionApiError(`Media upload failed (${response.status})`, {
      status: response.status,
      code: "media_upload_failed",
    });
  }
}

export async function finalizeMediaUpload(
  config: ExtensionConfig,
  input: {
    readonly mediaId: string;
    readonly expectedSha256?: string | undefined;
  },
  fetchImpl: FetchLike = fetch,
) {
  const validConfig = ExtensionConfigSchema.parse(config);
  const body: Record<string, unknown> = { mediaId: input.mediaId };
  if (input.expectedSha256 !== undefined) {
    body.expectedSha256 = input.expectedSha256;
  }
  return apiJsonRequest(
    validConfig,
    "/v1/media/finalize",
    { method: "POST", body },
    MediaFinalizeResultSchema,
    fetchImpl,
  );
}

export type CaptureIntent = PageCaptureInput;

export async function submitCapture(
  config: ExtensionConfig,
  input: CaptureIntent,
  fetchImpl: FetchLike = fetch,
): Promise<PageCaptureResult> {
  const validConfig = ExtensionConfigSchema.parse(config);
  return apiJsonRequest(
    validConfig,
    "/v1/captures/page",
    { method: "POST", body: input },
    PageCaptureResultSchema,
    fetchImpl,
  );
}

export async function getCaptureDetail(
  config: ExtensionConfig,
  captureEventId: string,
  fetchImpl: FetchLike = fetch,
): Promise<CaptureDetailResponse> {
  const validConfig = ExtensionConfigSchema.parse(config);
  return apiJsonRequest(
    validConfig,
    `/v1/captures/detail?id=${encodeURIComponent(captureEventId)}`,
    { method: "GET" },
    CaptureDetailResponseSchema,
    fetchImpl,
  );
}

export async function checkCapture(
  config: ExtensionConfig,
  receipt: CaptureReceipt,
  fetchImpl: FetchLike = fetch,
): Promise<CaptureReceipt> {
  if (receipt.state !== "pending") return receipt;
  const { capture } = await getCaptureDetail(
    config,
    receipt.captureEventId,
    fetchImpl,
  );
  if (
    capture.id !== receipt.captureEventId ||
    capture.spaceId !== config.spaceId
  ) {
    throw new Error("The reply belongs to another save.");
  }
  const identity = {
    captureEventId: receipt.captureEventId,
    duplicate: receipt.duplicate,
    resolvedToInbox:
      receipt.resolvedToInbox || capture.resolvedToInbox === true,
  };
  switch (capture.state) {
    case "received":
    case "processing":
      return { ...identity, state: "pending", documentId: null };
    case "completed":
      if (capture.resultDocumentId === null)
        throw new Error("The server returned no Document for this save.");
      return {
        ...identity,
        state: "completed",
        documentId: capture.resultDocumentId,
      };
    case "failed":
    case "discarded":
      return {
        ...identity,
        state: capture.state,
        documentId: null,
        error:
          capture.errorMessage ??
          (capture.state === "discarded"
            ? "The server discarded this save."
            : "The server could not save this page."),
      };
    default: {
      const exhaustive: never = capture.state;
      return exhaustive;
    }
  }
}

export async function retryCaptureEvent(
  config: ExtensionConfig,
  captureEventId: string,
  fetchImpl: FetchLike = fetch,
): Promise<CaptureRetryResponse> {
  const validConfig = ExtensionConfigSchema.parse(config);
  return apiJsonRequest(
    validConfig,
    "/v1/captures/retry",
    { method: "POST", body: { id: captureEventId } },
    CaptureRetryResponseSchema,
    fetchImpl,
  );
}

export async function createDocumentHighlight(
  config: ExtensionConfig,
  input: {
    readonly documentId: string;
    readonly text: string;
    readonly note?: string | undefined;
    readonly color?: string | undefined;
    readonly idempotencyKey?: string | undefined;
  },
  fetchImpl: FetchLike = fetch,
): Promise<CreateHighlightResponse> {
  const validConfig = ExtensionConfigSchema.parse(config);
  const body: Record<string, unknown> = {
    documentId: input.documentId,
    text: input.text.trim().slice(0, 20_000),
  };
  if (input.note !== undefined && input.note.trim().length > 0) {
    body.note = input.note.trim().slice(0, 20_000);
  }
  if (input.color !== undefined && input.color.trim().length > 0) {
    body.color = input.color.trim().slice(0, 32);
  }
  if (input.idempotencyKey !== undefined) {
    body.idempotencyKey = input.idempotencyKey;
  }
  const created = await apiJsonRequest(
    validConfig,
    "/v1/highlights",
    { method: "POST", body },
    CreateHighlightResponseSchema,
    fetchImpl,
  );
  if (created.highlight.documentId !== input.documentId)
    throw new ExtensionApiError("The passage belongs to another Document.", {
      status: 409,
      code: "wrong_document",
    });
  return created;
}

export async function createStandaloneHighlight(
  config: ExtensionConfig,
  input: {
    readonly text: string;
    readonly note?: string | undefined;
    readonly color?: string | undefined;
    readonly attributedUrl?: string | undefined;
    readonly attributedWork?: string | undefined;
    readonly projectId?: string | null | undefined;
    readonly idempotencyKey?: string | undefined;
  },
  fetchImpl: FetchLike = fetch,
): Promise<CreateStandaloneHighlightResponse> {
  const validConfig = ExtensionConfigSchema.parse(config);
  const body: Record<string, unknown> = {
    text: input.text.trim().slice(0, 20_000),
    provenance: "verified",
  };
  if (input.note !== undefined && input.note.trim().length > 0) {
    body.note = input.note.trim().slice(0, 20_000);
  }
  if (input.color !== undefined && input.color.trim().length > 0) {
    body.color = input.color.trim().slice(0, 32);
  }
  if (input.attributedUrl !== undefined) {
    const validAttr = validateClippableUrl(input.attributedUrl);
    if (validAttr.ok) {
      body.attributedUrl = validAttr.url;
    }
  }
  if (
    input.attributedWork !== undefined &&
    input.attributedWork.trim().length > 0
  ) {
    body.attributedWork = input.attributedWork.trim().slice(0, 500);
  }
  if (input.projectId !== undefined && input.projectId !== null) {
    body.projectId = input.projectId;
  }
  if (input.idempotencyKey !== undefined) {
    body.idempotencyKey = input.idempotencyKey;
  }
  return apiJsonRequest(
    validConfig,
    "/v1/highlights/standalone",
    { method: "POST", body },
    CreateStandaloneHighlightResponseSchema,
    fetchImpl,
  );
}

export async function attachDocumentTranscript(
  config: ExtensionConfig,
  input: {
    readonly documentId: string;
    readonly transcript: string;
  },
  fetchImpl: FetchLike = fetch,
): Promise<AttachTranscriptResponse> {
  const validConfig = ExtensionConfigSchema.parse(config);
  const attached = await apiJsonRequest(
    validConfig,
    "/v1/documents/attach-transcript",
    {
      method: "POST",
      body: {
        documentId: input.documentId,
        transcript: input.transcript.trim(),
        format: "auto",
        source: "clipper",
      },
    },
    AttachTranscriptResponseSchema,
    fetchImpl,
  );
  if (attached.documentId !== input.documentId)
    throw new ExtensionApiError("The transcript belongs to another Document.", {
      status: 409,
      code: "wrong_document",
    });
  return attached;
}

export async function exchangeExtensionToken(
  apiBaseUrl: string,
  input: {
    readonly code: string;
    readonly codeVerifier: string;
    readonly redirectUri: string;
  },
  fetchImpl: FetchLike = fetch,
) {
  const baseUrl = normalizeBaseUrl(apiBaseUrl);
  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}/v1/extension/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(input),
      credentials: "omit",
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Token exchange network error";
    throw new ExtensionApiError(message, {
      status: 0,
      code: "network_error",
      isNetworkError: true,
    });
  }
  if (!response.ok) {
    const parsedErr = await parseErrorResponse(response);
    throw new ExtensionApiError(parsedErr.message, {
      status: response.status,
      code: parsedErr.code,
    });
  }
  const raw: unknown = await response.json();
  return ExtensionTokenExchangeSuccessSchema.parse(raw);
}

export interface CaptureRequest {
  readonly url: string;
  readonly title?: string | undefined;
  readonly mode: "page_as_seen" | "url_only";
  readonly html?: string | undefined;
  readonly uploadedMedia?: readonly PageCaptureUploadedMedia[] | undefined;
  readonly remoteMediaUrls?: readonly string[] | undefined;
  readonly projectId?: string | null | undefined;
  readonly fallbackToInbox?: boolean | undefined;
  readonly readingStatus?: "inbox" | "later" | "archived" | undefined;
  readonly idempotencyKey?: string | undefined;
}

export interface CaptureSubmissionResult {
  readonly captureEventId: string;
  readonly documentId: string | null;
  readonly uploadId: string | null;
  readonly mode: "page_as_seen" | "url_only";
  readonly duplicate: boolean;
  readonly jobQueued: boolean;
  readonly resolvedToInbox: boolean;
  readonly portalUrl: string | null;
}

/** Submits an active page capture through POST /v1/captures/page. */
export async function captureActivePage(
  config: ExtensionConfig,
  request: CaptureRequest,
  fetchImpl: FetchLike = fetch,
): Promise<CaptureSubmissionResult> {
  const validConfig = ExtensionConfigSchema.parse(config);
  const checkedUrl = validateClippableUrl(request.url);
  if (!checkedUrl.ok) {
    throw new Error(checkedUrl.reason);
  }
  const normalizedTitle = isYouTubeVideoUrl(checkedUrl.url)
    ? cleanYouTubeTabTitle(request.title)
    : request.title?.trim();
  const titleField =
    normalizedTitle !== undefined && normalizedTitle.length > 0
      ? { title: normalizedTitle.slice(0, 500) }
      : {};
  const commonFields = {
    url: checkedUrl.url,
    ...titleField,
    projectId: request.projectId ?? null,
    fallbackToInbox: request.fallbackToInbox ?? true,
    readingStatus: request.readingStatus ?? ("inbox" as const),
    ...(request.idempotencyKey !== undefined
      ? { idempotencyKey: request.idempotencyKey }
      : {}),
  };

  const payload: PageCaptureInput =
    request.mode === "page_as_seen" &&
    request.html !== undefined &&
    request.html.trim().length > 0
      ? {
          ...commonFields,
          mode: "page_as_seen",
          html: request.html,
          uploadedMedia: [...(request.uploadedMedia ?? [])],
          remoteMediaUrls: [...(request.remoteMediaUrls ?? [])],
        }
      : {
          ...commonFields,
          mode: "url_only",
        };

  const res = await submitCapture(validConfig, payload, fetchImpl);
  const portalBase = derivePortalBaseUrl(validConfig);
  return {
    captureEventId: res.captureEventId,
    documentId: res.documentId,
    uploadId: res.uploadId,
    mode: res.mode,
    duplicate: res.duplicate,
    jobQueued: res.jobQueued,
    resolvedToInbox: res.resolvedToInbox,
    portalUrl:
      res.documentId !== null
        ? buildPortalDocumentUrl(res.documentId, portalBase)
        : null,
  };
}

export interface ClipInput {
  readonly idempotencyKey?: string | undefined;
  readonly url: string;
  readonly title?: string | undefined;
  readonly selectionText?: string | undefined;
  readonly note?: string | undefined;
  readonly transcriptText?: string | undefined;
  readonly projectId?: string | null | undefined;
  readonly onProgress?:
    | ((progress: {
        readonly documentId?: string | undefined;
        readonly saved?: SaveUrlResponse;
        readonly transcriptAttached?: boolean | undefined;
      }) => void)
    | undefined;
}

export interface ClipResult {
  readonly documentId: string;
  readonly title: string;
  readonly portalUrl: string;
  readonly highlightId: string | null;
  readonly highlightDeduplicated: boolean;
  readonly highlightCaptureEventId?: string | undefined;
  readonly transcriptAttached?: boolean;
}

export async function saveClipUrl(
  config: ExtensionConfig,
  input: ClipInput,
  fetchImpl: FetchLike = fetch,
): Promise<SaveUrlResponse> {
  const validConfig = ExtensionConfigSchema.parse(config);
  const checkedUrl = validateClippableUrl(input.url);
  if (!checkedUrl.ok) {
    throw new Error(checkedUrl.reason);
  }

  const normalizedTitle = isYouTubeVideoUrl(checkedUrl.url)
    ? cleanYouTubeTabTitle(input.title)
    : input.title?.trim();
  const savePayload: {
    url: string;
    title?: string;
    projectId?: string;
    idempotencyKey?: string;
  } = {
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    url: checkedUrl.url,
    ...(normalizedTitle !== undefined && normalizedTitle.length > 0
      ? { title: normalizedTitle.slice(0, 500) }
      : {}),
    ...(input.projectId !== undefined && input.projectId !== null
      ? { projectId: input.projectId }
      : {}),
  };

  return apiJsonRequest(
    validConfig,
    "/v1/documents/save-url",
    { method: "POST", body: savePayload },
    SaveUrlResponseSchema,
    fetchImpl,
  );
}

export function resolveVideoCapture(saved: SaveUrlResponse): CaptureReceipt {
  const identity = {
    captureEventId: saved.captureEventId,
    duplicate: saved.deduplicated ?? false,
    resolvedToInbox: saved.resolvedToInbox ?? false,
  };
  const status = saved.document.fetchStatus;
  switch (status) {
    case "ready":
      return { ...identity, state: "completed", documentId: saved.document.id };
    case "failed":
      return {
        ...identity,
        state: "failed",
        documentId: null,
        error: "The video copy failed. Select Retry.",
      };
    case "pending":
    case "fetching":
      return { ...identity, state: "pending", documentId: null };
    default: {
      const unhandled: never = status;
      return unhandled;
    }
  }
}

export async function clipPageAndOptionalHighlight(
  config: ExtensionConfig,
  input: ClipInput,
  fetchImpl: FetchLike = fetch,
): Promise<
  | ClipResult
  | { unfinished: Extract<CaptureReceipt, { state: "pending" | "failed" }> }
> {
  const validConfig = ExtensionConfigSchema.parse(config);
  const saved = await saveClipUrl(validConfig, input, fetchImpl);
  const receipt = resolveVideoCapture(saved);
  if (receipt.state === "pending" || receipt.state === "failed")
    return { unfinished: receipt };
  input.onProgress?.({ documentId: saved.document.id, saved });

  const trimmedTranscript = input.transcriptText?.trim() ?? "";
  let transcriptAttached = false;
  if (trimmedTranscript.length > 0) {
    await attachDocumentTranscript(
      validConfig,
      {
        documentId: saved.document.id,
        transcript: trimmedTranscript,
      },
      fetchImpl,
    );
    transcriptAttached = true;
    input.onProgress?.({
      documentId: saved.document.id,
      transcriptAttached: true,
    });
  }

  const trimmedSelection = input.selectionText?.trim() ?? "";
  const trimmedNote = input.note?.trim() ?? "";
  const portalBase = derivePortalBaseUrl(validConfig);

  if (trimmedSelection.length === 0) {
    return {
      documentId: saved.document.id,
      title: saved.document.title,
      portalUrl: buildPortalDocumentUrl(saved.document.id, portalBase),
      highlightId: null,
      highlightDeduplicated: false,
      ...(transcriptAttached ? { transcriptAttached: true } : {}),
    };
  }

  const createdHighlight = await createDocumentHighlight(
    validConfig,
    {
      documentId: saved.document.id,
      text: trimmedSelection,
      idempotencyKey: input.idempotencyKey
        ? input.idempotencyKey + ":hl"
        : undefined,
      ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
    },
    fetchImpl,
  );

  return {
    documentId: saved.document.id,
    title: saved.document.title,
    portalUrl: buildPortalDocumentUrl(saved.document.id, portalBase),
    highlightId: createdHighlight.highlight.id,
    highlightDeduplicated: createdHighlight.deduplicated,
    ...(createdHighlight.captureEventId
      ? { highlightCaptureEventId: createdHighlight.captureEventId }
      : {}),
    ...(transcriptAttached ? { transcriptAttached: true } : {}),
  };
}

export type { ExtensionBrowser };
