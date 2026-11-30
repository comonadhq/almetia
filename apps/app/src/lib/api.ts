import {
  BrainStateSchema,
  type BrainState,
  type GhostreaderResponse,
  GhostreaderResponseSchema,
  type ReviewRating,
  TriageStateSchema,
  type TriageState,
} from "@almetia/schemas";
import { z } from "zod";
import { createBrowserSupabaseClient } from "./supabase/browser";
import { readSupabasePublicEnv } from "./supabase/env";

export const DEFAULT_API_BASE_URL =
  process.env.NEXT_PUBLIC_API_URL ?? "http://127.0.0.1:3602";

let inMemoryApiToken = "";

export function readStoredApiToken(): string {
  return inMemoryApiToken;
}

export function writeStoredApiToken(token: string): void {
  inMemoryApiToken = token.trim();
}

export class ApiClientError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
  }
}

export const DocumentItemSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  kind: z.string(),
  title: z.string(),
  author: z.string().nullable(),
  canonicalUrl: z.string().nullable(),
  readingStatus: TriageStateSchema,
  brainStatus: BrainStateSchema,
  fetchStatus: z.string(),
  fetchError: z.string().nullable().optional(),
  fetchAttempts: z.number().int().nonnegative().optional(),
  readingProgress: z.number().optional(),
  aiSummary: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DocumentItem = z.infer<typeof DocumentItemSchema>;

export const DocumentListResponseSchema = z.object({
  documents: z.array(DocumentItemSchema),
});
export type DocumentListResponse = z.infer<typeof DocumentListResponseSchema>;

export const HighlightItemSchema = z.object({
  id: z.string(),
  text: z.string(),
  note: z.string().nullable(),
  color: z.string().nullable(),
  locationStart: z.string().nullable(),
  isFavorite: z.boolean().optional(),
  createdAt: z.string(),
});
export type HighlightItem = z.infer<typeof HighlightItemSchema>;

export const DocumentDetailResponseSchema = z.object({
  document: DocumentItemSchema,
  snapshot: z
    .object({
      id: z.string(),
      markdownContent: z.string(),
      extractedWith: z.string(),
      capturedAt: z.string(),
    })
    .nullable(),
  highlights: z.array(HighlightItemSchema),
});
export type DocumentDetailResponse = z.infer<
  typeof DocumentDetailResponseSchema
>;

export const RecallCardItemSchema = z.object({
  id: z.string(),
  mode: z.enum(["passive_resurface", "cloze", "qa"]),
  front: z.string(),
  back: z.string().nullable(),
  dueAt: z.string(),
  reps: z.number(),
  lapses: z.number(),
  stability: z.number(),
  difficulty: z.number(),
  state: z.number(),
  highlightId: z.string().nullable(),
  highlightNote: z.string().nullable(),
  documentId: z.string().nullable(),
  documentTitle: z.string().nullable(),
  documentAuthor: z.string().nullable(),
});
export type RecallCardItem = z.infer<typeof RecallCardItemSchema>;

export const RecallQueueResponseSchema = z.object({
  cards: z.array(RecallCardItemSchema),
});
export type RecallQueueResponse = z.infer<typeof RecallQueueResponseSchema>;

export const SearchHitItemSchema = z.object({
  chunkId: z.string(),
  documentId: z.string().nullable(),
  highlightId: z.string().nullable(),
  noteId: z.string().nullable(),
  title: z.string().nullable(),
  content: z.string(),
  score: z.number(),
  sources: z.array(z.string()),
});
export type SearchHitItem = z.infer<typeof SearchHitItemSchema>;

export const BrainSearchResponseSchema = z.object({
  query: z.string(),
  scope: z.enum(["evergreen", "all"]),
  hits: z.array(SearchHitItemSchema),
});
export type BrainSearchResponse = z.infer<typeof BrainSearchResponseSchema>;

export const NoteItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  slug: z.string(),
  bodyMarkdown: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type NoteItem = z.infer<typeof NoteItemSchema>;

export const NoteListResponseSchema = z.object({
  notes: z.array(NoteItemSchema),
});

export const ImportSummaryResponseSchema = z.object({
  sourceId: z.string(),
  documentsCreated: z.number(),
  documentsMatched: z.number(),
  highlightsCreated: z.number(),
  highlightsSkipped: z.number(),
  recallCardsCreated: z.number(),
});
export type ImportSummaryResponse = z.infer<typeof ImportSummaryResponseSchema>;

export const RelatedHighlightItemSchema = z.object({
  highlightId: z.string(),
  documentId: z.string(),
  documentTitle: z.string(),
  documentAuthor: z.string().nullable(),
  sourceKind: z.string().nullable(),
  text: z.string(),
  note: z.string().nullable(),
  score: z.number(),
  sources: z.array(z.string()),
});
export type RelatedHighlightItem = z.infer<typeof RelatedHighlightItemSchema>;

export const RelatedHighlightsResponseSchema = z.object({
  documentId: z.string(),
  related: z.array(RelatedHighlightItemSchema),
});
export type RelatedHighlightsResponse = z.infer<
  typeof RelatedHighlightsResponseSchema
>;

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface AlmetiaApiClient {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetchFn: FetchFn;
}

export function createApiClient(options?: {
  readonly baseUrl?: string;
  readonly token?: string;
  readonly fetchFn?: FetchFn;
}): AlmetiaApiClient {
  return {
    baseUrl: (options?.baseUrl ?? DEFAULT_API_BASE_URL).replace(/\/$/, ""),
    token: options?.token ?? readStoredApiToken(),
    fetchFn: options?.fetchFn ?? ((url, init) => fetch(url, init)),
  };
}

async function resolveBearerToken(client: AlmetiaApiClient): Promise<string> {
  if (client.token.length > 0) {
    return client.token;
  }
  if (typeof window === "undefined" || readSupabasePublicEnv() === null) {
    return "";
  }
  const supabase = createBrowserSupabaseClient();
  const {
    data: { session },
  } = await supabase.auth.getSession();
  return session?.access_token ?? "";
}

async function requestJson<T>(
  client: AlmetiaApiClient,
  path: string,
  schema: z.ZodType<T>,
  init?: RequestInit,
): Promise<T> {
  const headers = new Headers(init?.headers);
  const bearer = await resolveBearerToken(client);
  if (bearer.length > 0) {
    headers.set("authorization", `Bearer ${bearer}`);
  }
  if (init?.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const resp = await client.fetchFn(`${client.baseUrl}/v1${path}`, {
    ...init,
    headers,
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new ApiClientError(
      resp.status,
      text.length > 0 ? text : `HTTP ${resp.status}`,
    );
  }
  const parsed: unknown = text.length > 0 ? JSON.parse(text) : {};
  return schema.parse(parsed);
}

export interface TriageFilter {
  readonly readingStatus?: TriageState;
  readonly brainStatus?: BrainState;
  readonly limit?: number;
}

export function fetchTriageQueue(
  client: AlmetiaApiClient,
  filter: TriageFilter = {},
): Promise<DocumentListResponse> {
  const params = new URLSearchParams();
  if (filter.readingStatus !== undefined) {
    params.set("readingStatus", filter.readingStatus);
  }
  if (filter.brainStatus !== undefined) {
    params.set("brainStatus", filter.brainStatus);
  }
  if (filter.limit !== undefined) {
    params.set("limit", String(filter.limit));
  }
  const qs = params.toString();
  return requestJson(
    client,
    `/documents${qs.length > 0 ? `?${qs}` : ""}`,
    DocumentListResponseSchema,
  );
}

export function getDocumentDetail(
  client: AlmetiaApiClient,
  documentId: string,
): Promise<DocumentDetailResponse> {
  const params = new URLSearchParams({ documentId });
  return requestJson(
    client,
    `/documents/detail?${params.toString()}`,
    DocumentDetailResponseSchema,
  );
}

export function saveUrl(
  client: AlmetiaApiClient,
  input: { readonly url: string; readonly title?: string },
) {
  return requestJson(
    client,
    "/documents/save-url",
    z.object({
      document: z.object({ id: z.string(), title: z.string() }),
      jobQueued: z.boolean(),
    }),
    { method: "POST", body: JSON.stringify(input) },
  );
}

export function retryDocumentCache(
  client: AlmetiaApiClient,
  documentId: string,
) {
  return requestJson(
    client,
    "/documents/retry-cache",
    z.object({
      document: z.object({
        id: z.string(),
        fetchStatus: z.string(),
        fetchError: z.string().nullable(),
        fetchAttempts: z.number().int().nonnegative(),
      }),
      jobQueued: z.boolean(),
      idempotencyKey: z.string().nullable(),
    }),
    { method: "POST", body: JSON.stringify({ documentId }) },
  );
}

export function triageDocument(
  client: AlmetiaApiClient,
  input: {
    readonly documentId: string;
    readonly readingStatus?: TriageState;
    readonly brainStatus?: BrainState;
  },
) {
  return requestJson(
    client,
    "/documents/triage",
    z.object({
      document: z.object({
        id: z.string(),
        readingStatus: TriageStateSchema,
        brainStatus: BrainStateSchema,
      }),
      recallCardsEnrolled: z.number(),
    }),
    { method: "PATCH", body: JSON.stringify(input) },
  );
}

export function createHighlight(
  client: AlmetiaApiClient,
  input: {
    readonly documentId: string;
    readonly text: string;
    readonly note?: string;
    readonly color?: string;
  },
) {
  return requestJson(
    client,
    "/highlights",
    z.object({
      highlight: HighlightItemSchema,
      deduplicated: z.boolean(),
      recallCardCreated: z.boolean(),
    }),
    { method: "POST", body: JSON.stringify(input) },
  );
}

export function fetchDailyRecall(
  client: AlmetiaApiClient,
  limit = 15,
): Promise<RecallQueueResponse> {
  return requestJson(
    client,
    `/recall/daily?limit=${limit}`,
    RecallQueueResponseSchema,
  );
}

export function createReviewEventId(): string {
  return globalThis.crypto.randomUUID();
}

export function submitRecallReview(
  client: AlmetiaApiClient,
  input: {
    readonly cardId: string;
    readonly rating: ReviewRating;
    readonly eventId?: string;
    readonly reviewedAt?: string;
    readonly reviewDurationMs?: number;
  },
) {
  const payload = {
    cardId: input.cardId,
    rating: input.rating,
    eventId: input.eventId ?? createReviewEventId(),
    reviewedAt: input.reviewedAt ?? new Date().toISOString(),
    ...(input.reviewDurationMs !== undefined
      ? { reviewDurationMs: input.reviewDurationMs }
      : {}),
  };
  return requestJson(
    client,
    "/recall/review",
    z.object({
      card: z.object({ id: z.string(), dueAt: z.string(), reps: z.number() }),
      reviewLogId: z.string(),
      eventId: z.string().optional(),
      deduplicated: z.boolean().optional(),
    }),
    { method: "POST", body: JSON.stringify(payload) },
  );
}

export function upgradeRecallCard(
  client: AlmetiaApiClient,
  input: { readonly highlightId: string; readonly mode: "cloze" | "qa" },
) {
  return requestJson(
    client,
    "/recall/upgrade",
    z.object({
      card: z.object({
        id: z.string(),
        mode: z.string(),
        front: z.string(),
        back: z.string().nullable(),
      }),
    }),
    { method: "POST", body: JSON.stringify(input) },
  );
}

export function searchBrain(
  client: AlmetiaApiClient,
  input: {
    readonly query: string;
    readonly scope: "evergreen" | "all";
    readonly limit?: number;
  },
): Promise<BrainSearchResponse> {
  const params = new URLSearchParams({
    query: input.query,
    scope: input.scope,
    limit: String(input.limit ?? 12),
  });
  return requestJson(
    client,
    `/brain/search?${params.toString()}`,
    BrainSearchResponseSchema,
  );
}

export function listNotes(client: AlmetiaApiClient) {
  return requestJson(client, "/notes", NoteListResponseSchema);
}

export function upsertNote(
  client: AlmetiaApiClient,
  input: {
    readonly title: string;
    readonly slug: string;
    readonly bodyMarkdown: string;
  },
) {
  return requestJson(
    client,
    "/notes",
    z.object({ note: NoteItemSchema, linksCreated: z.number() }),
    { method: "POST", body: JSON.stringify(input) },
  );
}

export function importReadwise(
  client: AlmetiaApiClient,
  input: {
    readonly format: "v2_json" | "csv" | "reader_v3";
    readonly payload: unknown;
  },
): Promise<ImportSummaryResponse> {
  return requestJson(
    client,
    "/ingestion/readwise",
    ImportSummaryResponseSchema,
    { method: "POST", body: JSON.stringify(input) },
  );
}

export function importKindleClippings(
  client: AlmetiaApiClient,
  clippingsText: string,
): Promise<ImportSummaryResponse> {
  return requestJson(
    client,
    "/ingestion/kindle-clippings",
    ImportSummaryResponseSchema,
    { method: "POST", body: JSON.stringify({ clippingsText }) },
  );
}

export function importAppleBooks(
  client: AlmetiaApiClient,
  payload: unknown,
): Promise<ImportSummaryResponse> {
  return requestJson(
    client,
    "/ingestion/apple-books",
    ImportSummaryResponseSchema,
    { method: "POST", body: JSON.stringify(payload) },
  );
}

export function importKobo(
  client: AlmetiaApiClient,
  payload: unknown,
): Promise<ImportSummaryResponse> {
  return requestJson(client, "/ingestion/kobo", ImportSummaryResponseSchema, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function importNewsletter(
  client: AlmetiaApiClient,
  input: {
    readonly from: string;
    readonly to: string;
    readonly subject: string;
    readonly html?: string;
    readonly text?: string;
  },
): Promise<ImportSummaryResponse> {
  return requestJson(
    client,
    "/ingestion/newsletter",
    ImportSummaryResponseSchema,
    { method: "POST", body: JSON.stringify(input) },
  );
}

export const SpaceMeResponseSchema = z.object({
  id: z.string(),
  ownerId: z.string(),
  name: z.string().nullable(),
  inboxSlug: z.string(),
  inboxSlugRotatedAt: z.string().nullable().optional(),
  plan: z.string(),
  createdAt: z.string(),
});
export type SpaceMeResponse = z.infer<typeof SpaceMeResponseSchema>;

export const RotateInboxSlugResponseSchema = z.object({
  id: z.string(),
  inboxSlug: z.string(),
  inboxSlugRotatedAt: z.string(),
});
export type RotateInboxSlugResponse = z.infer<
  typeof RotateInboxSlugResponseSchema
>;

export const INBOUND_EMAIL_DOMAIN = "inbox.almetia.com";

export function formatSpaceInboxAddress(inboxSlug: string): string {
  return `${inboxSlug.trim().toLowerCase()}@${INBOUND_EMAIL_DOMAIN}`;
}

export function fetchSpaceMe(
  client: AlmetiaApiClient,
): Promise<SpaceMeResponse> {
  return requestJson(client, "/space/me", SpaceMeResponseSchema);
}

export function rotateSpaceInboxSlug(
  client: AlmetiaApiClient,
): Promise<RotateInboxSlugResponse> {
  return requestJson(
    client,
    "/space/rotate-inbox-slug",
    RotateInboxSlugResponseSchema,
    { method: "POST" },
  );
}

export const API_SCOPES = [
  "space:read",
  "space:write",
  "documents:read",
  "documents:write",
  "highlights:read",
  "highlights:write",
  "recall:read",
  "recall:write",
  "brain:read",
  "brain:write",
] as const;
export type ApiScope = (typeof API_SCOPES)[number];

export const ApiTokenItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  scopes: z.array(z.string()),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type ApiTokenItem = z.infer<typeof ApiTokenItemSchema>;

export const ListApiTokensResponseSchema = z.object({
  tokens: z.array(ApiTokenItemSchema),
});
export type ListApiTokensResponse = z.infer<typeof ListApiTokensResponseSchema>;

export const CreateApiTokenResponseSchema = z.object({
  token: ApiTokenItemSchema,
  rawToken: z.string(),
});
export type CreateApiTokenResponse = z.infer<
  typeof CreateApiTokenResponseSchema
>;

export const RevokeApiTokenResponseSchema = z.object({
  id: z.string(),
  revokedAt: z.string(),
});
export type RevokeApiTokenResponse = z.infer<
  typeof RevokeApiTokenResponseSchema
>;

export function listApiTokens(
  client: AlmetiaApiClient,
): Promise<ListApiTokensResponse> {
  return requestJson(client, "/space/tokens", ListApiTokensResponseSchema);
}

export function createApiToken(
  client: AlmetiaApiClient,
  input: {
    readonly name: string;
    readonly scopes: readonly ApiScope[];
    readonly expiresInDays?: number | null;
  },
): Promise<CreateApiTokenResponse> {
  return requestJson(client, "/space/tokens", CreateApiTokenResponseSchema, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function revokeApiToken(
  client: AlmetiaApiClient,
  tokenId: string,
): Promise<RevokeApiTokenResponse> {
  return requestJson(
    client,
    "/space/tokens/revoke",
    RevokeApiTokenResponseSchema,
    {
      method: "POST",
      body: JSON.stringify({ tokenId }),
    },
  );
}

export function buildMcpConfigSnippet(
  rawToken: string,
  apiBaseUrl = DEFAULT_API_BASE_URL,
): string {
  const cleanBase = apiBaseUrl.replace(/\/$/, "");
  return JSON.stringify(
    {
      mcpServers: {
        almetia: {
          url: `${cleanBase}/mcp`,
          headers: {
            Authorization: `Bearer ${rawToken}`,
          },
        },
      },
    },
    null,
    2,
  );
}

export function fetchRelatedHighlights(
  client: AlmetiaApiClient,
  input: {
    readonly documentId: string;
    readonly query?: string;
    readonly limit?: number;
  },
): Promise<RelatedHighlightsResponse> {
  const params = new URLSearchParams({ documentId: input.documentId });
  if (input.query) params.set("query", input.query);
  if (input.limit !== undefined) params.set("limit", String(input.limit));
  return requestJson(
    client,
    `/brain/related-highlights?${params.toString()}`,
    RelatedHighlightsResponseSchema,
  );
}

export function askGhostreader(
  client: AlmetiaApiClient,
  input: {
    readonly documentId: string;
    readonly prompt: string;
    readonly includeRelated?: boolean;
  },
): Promise<GhostreaderResponse> {
  return requestJson(client, "/brain/ghostreader", GhostreaderResponseSchema, {
    method: "POST",
    body: JSON.stringify(input),
  });
}
