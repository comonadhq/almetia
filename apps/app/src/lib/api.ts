import type { AppRouter } from "@almetia/api/trpc";
import {
  type ApplyRemovalInput,
  type ResolveAgentRequestInput,
  type RemovalAction,
  AgentRequestsSchema,
  AgentRequestStatusSchema,
  PausedSubjectsSchema,
  RemovalPreviewSchema,
  RemovalReceiptSchema,
  type AgentConsentChoice,
  type AgentConsentPreview,
  type AgentGrantId,
  AgentGrantIdSchema,
  type AgentOperation,
  type AgentGrantUpdateInput,
  API_SCOPES,
  type ApiScope,
  ApiScopeSchema,
  type AttachTranscriptResult,
  AttachTranscriptResultSchema,
  type BillingCheckoutResult,
  BillingCheckoutResultSchema,
  type BillingInterval,
  type BillingPortalResult,
  BillingPortalResultSchema,
  type BillingStatus,
  BillingStatusSchema,
  type BrainState,
  BrainStateSchema,
  CaptureEventDetailSchema,
  CaptureEventIdSchema,
  type CaptureEventState,
  CaptureEventSummarySchema,
  type CaptureProvider,
  type CaptureUploadProvider,
  CaptureUploadSummarySchema,
  type ClearTodayQuoteInput,
  type ClearTodayQuoteResult,
  ClearTodayQuoteResultSchema,
  type ClientEventId,
  ClientEventIdSchema,
  type DailyReviewQueryInput,
  type DigestChannel,
  type DigestPreviewResult,
  DigestPreviewResultSchema,
  type DigestSendTestResult,
  DigestSendTestResultSchema,
  type DismissSuggestionOutput,
  DismissSuggestionOutputSchema,
  type DocumentKind,
  DocumentKindSchema,
  type DocumentRefreshResult,
  DocumentRefreshResultSchema,
  type ExportBundleV1,
  ExportBundleV1Schema,
  type ExportManifestV1,
  type ExportRestoreSummary,
  ExportRestoreSummarySchema,
  type FeedImportOpmlResult,
  FeedImportOpmlResultSchema,
  type FeedPollOutcome,
  FeedPollOutcomeSchema,
  type FeedSubscriptionSummary,
  FeedSubscriptionSummarySchema,
  FetchStatusSchema,
  type GhostreaderResponse,
  GhostreaderResponseSchema,
  type GrantCredential,
  GrantCredentialSchema,
  GrantScopeKindSchema,
  type HighlightAnchor,
  HighlightAnchorSchema,
  HighlightCitationSchema,
  type HighlightProjectMembership,
  HighlightProjectMembershipSchema,
  type HighlightProvenance,
  HighlightProvenanceSchema,
  type InboxRoutingItemSuggestions,
  OAuthGrantRequestSchema,
  type OAuthGrantRequest,
  type ItemSubject,
  type KnowledgeEntityType,
  type LibrarySearchHit,
  type LibrarySearchInput,
  type LibrarySearchOutput,
  LibrarySearchOutputSchema,
  type LearningBulkPauseProjectInput,
  type LearningEnrolmentStatus,
  LearningEnrolmentStatusSchema,
  type LearningListEnrolmentsInput,
  type LearningSetEnrolmentInput,
  type LearningSubject,
  LearningSubjectSchema,
  type ListPendingAgentReviewsInput,
  type MediaResolveResult,
  MediaResolveResultSchema,
  type MemoriseInput,
  MemoriseReceiptSchema,
  type NoteBacklinkDto,
  NoteBacklinkDtoSchema,
  type NoteLinkInput,
  type NoteOutgoingLinkDto,
  NoteOutgoingLinkDtoSchema,
  type PendingAgentReview,
  PendingAgentReviewSchema,
  type PreviewRecallInput,
  PreviewRecallResultSchema,
  type ProjectId,
  ProjectIdSchema,
  type ProjectRoutingSuggestion,
  type ProjectStatus,
  ProjectStatusSchema,
  type ReadingProgressUnit,
  ReadingProgressUnitSchema,
  RecallModeSchema,
  type ResolvePendingAgentReviewInput,
  type ReviewEventInput,
  type ReviewEventOutcome,
  ReviewEventOutcomeSchema,
  type ReviewRating,
  type RoutingCitedSource,
  type SpaceDeleteInput,
  type SpaceDeleteResult,
  SpaceDeleteResultSchema,
  type SpaceSettings,
  SpaceSettingsSchema,
  type SpaceSettingsUpdateInput,
  type SuggestForItemOutput,
  SuggestForItemOutputSchema,
  type SuggestInboxItemsOutput,
  SuggestInboxItemsOutputSchema,
  SYNC_PUSH_OP_KINDS,
  type SyncPushOpInput,
  type TelegramCreateLinkTokenResult,
  TelegramCreateLinkTokenResultSchema,
  type TelegramStatus,
  TelegramStatusSchema,
  type TelegramUnlinkResult,
  TelegramUnlinkResultSchema,
  type TodayQuote,
  type TodayQuoteResult,
  TodayQuoteResultSchema,
  TodayReviewSchema,
  type TodaySummary,
  TodaySummarySchema,
  type TriageState,
  TriageStateSchema,
  type ExtraPracticeInput,
  ExtraPracticeResultSchema,
  type WeeklyLoopMetrics,
  WeeklyLoopMetricsSchema,
} from "@almetia/schemas";
import {
  createTRPCClient,
  httpLink,
  TRPCClientError,
  type TRPCClient,
} from "@trpc/client";
import type { inferRouterInputs } from "@trpc/server";
import superjson from "superjson";
import { z } from "zod";
import { createBrowserSupabaseClient } from "./supabase/browser";
import { readSupabasePublicEnv } from "./supabase/env";

type RouterInputs = inferRouterInputs<AppRouter>;

export type AlmetiaTrpcClient = TRPCClient<AppRouter>;

export const DEFAULT_API_BASE_URL =
  process.env.NEXT_PUBLIC_API_URL ?? "http://127.0.0.1:3602";

let inMemoryApiToken = "";

export function readStoredApiToken(): string {
  return inMemoryApiToken;
}

export function writeStoredApiToken(token: string): void {
  inMemoryApiToken = token.trim();
}

export interface ApiClientErrorDetails {
  readonly reason?: string | undefined;
  readonly existingHighlightId?: string | undefined;
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly reason: string | undefined;
  readonly existingHighlightId: string | undefined;
  constructor(
    status: number,
    message: string,
    details?: ApiClientErrorDetails,
  ) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.reason = details?.reason;
    this.existingHighlightId = details?.existingHighlightId;
  }
}

export const DocumentItemSchema = z.object({
  syncSeq: z.number().int().nonnegative().optional(),
  id: z.string(),
  spaceId: z.string(),
  kind: DocumentKindSchema,
  title: z.string(),
  author: z.string().nullable(),
  canonicalUrl: z.string().nullable(),
  readingStatus: TriageStateSchema,
  brainStatus: BrainStateSchema,
  fetchStatus: z.string(),
  fetchError: z.string().nullable().optional(),
  fetchAttempts: z.number().int().nonnegative().optional(),
  readingProgress: z.number().optional(),
  readingProgressUnit: ReadingProgressUnitSchema.optional(),
  aiSummary: z.string().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional().default({}),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DocumentItem = z.infer<typeof DocumentItemSchema>;

export const DocumentListResponseSchema = z.object({
  documents: z.array(DocumentItemSchema),
  nextCursor: z.string().nullable().optional().default(null),
});
export type DocumentListResponse = z.infer<typeof DocumentListResponseSchema>;

export const HighlightItemSchema = z.object({
  citation: z
    .object({ projectIds: HighlightCitationSchema.shape.projectIds })
    .optional(),
  id: z.string(),
  documentId: z.string().nullable().optional().default(null),
  documentTitle: z.string().nullable().optional().default(null),
  documentAuthor: z.string().nullable().optional().default(null),
  text: z.string(),
  note: z.string().nullable(),
  color: z.string().nullable(),
  locationStart: z.string().nullable().optional().default(null),
  provenance: HighlightProvenanceSchema.nullable().optional().default(null),
  attributedTo: z.string().nullable().optional().default(null),
  attributedWork: z.string().nullable().optional().default(null),
  attributedUrl: z.string().nullable().optional().default(null),
  attributedLocator: z.string().nullable().optional().default(null),
  convertedFromDocumentId: z.string().nullable().optional().default(null),
  anchor: HighlightAnchorSchema.nullable().optional().default(null),
  isFavorite: z.boolean().optional(),
  createdAt: z.string(),
});
export type HighlightItem = z.infer<typeof HighlightItemSchema>;

export const HighlightListResponseSchema = z.object({
  highlights: z.array(HighlightItemSchema),
  nextCursor: z.string().nullable().optional().default(null),
});
export type HighlightListResponse = z.infer<typeof HighlightListResponseSchema>;

export const StandaloneHighlightCreateResponseSchema = z.object({
  highlight: HighlightItemSchema.extend({ id: z.uuid() }),
  deduplicated: z.boolean(),
  recallCardCreated: z.boolean(),
});
export type StandaloneHighlightCreateResponse = z.infer<
  typeof StandaloneHighlightCreateResponseSchema
>;

export const StandaloneHighlightUpdateResponseSchema = z.object({
  highlight: HighlightItemSchema,
});
export type StandaloneHighlightUpdateResponse = z.infer<
  typeof StandaloneHighlightUpdateResponseSchema
>;

export const HighlightDeleteResponseSchema = z.object({
  highlightId: z.string(),
  deletedAt: z.string(),
  recallCardsDeleted: z.number().int().nonnegative(),
  enrolmentsDeleted: z.number().int().nonnegative(),
});
export type HighlightDeleteResponse = z.infer<
  typeof HighlightDeleteResponseSchema
>;

export const CaptureUploadResponseSchema = z.object({
  upload: CaptureUploadSummarySchema,
});
export type CaptureUploadResponse = z.infer<typeof CaptureUploadResponseSchema>;

export const DocumentDeleteResponseSchema = z.object({
  documentId: z.string(),
  deletedAt: z.string(),
  convertedHighlightCount: z.number().int().nonnegative(),
  convertedHighlightIds: z.array(z.string()),
});
export type DocumentDeleteResponse = z.infer<
  typeof DocumentDeleteResponseSchema
>;

export const ProjectSummarySchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  name: z.string(),
  descriptionMarkdown: z.string(),
  emailAlias: z.string().nullable().optional().default(null),
  status: ProjectStatusSchema,
  learningPaused: z.boolean().optional().default(false),
  documentCount: z.number().int().nonnegative(),
  highlightCount: z.number().int().nonnegative(),
  noteCount: z.number().int().nonnegative(),
  syncSeq: z.number().int().nonnegative(),
  syncXid: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;

export const ProjectListResponseSchema = z.object({
  projects: z.array(ProjectSummarySchema),
  nextOffset: z.number().int().nonnegative().nullish(),
});
export type ProjectListResponse = z.infer<typeof ProjectListResponseSchema>;

export const ProjectMutationResponseSchema = z.object({
  project: ProjectSummarySchema,
});
export type ProjectMutationResponse = z.infer<
  typeof ProjectMutationResponseSchema
>;

export const ProjectDetailDocumentSchema = z.object({
  id: z.string(),
  title: z.string(),
  author: z.string().nullable(),
  kind: DocumentKindSchema,
  readingStatus: TriageStateSchema,
  brainStatus: BrainStateSchema,
  fetchStatus: z.string(),
  updatedAt: z.string(),
});
export type ProjectDetailDocument = z.infer<typeof ProjectDetailDocumentSchema>;

export const ProjectDetailHighlightSchema = z.object({
  id: z.string(),
  documentId: z.string().nullable(),
  documentTitle: z.string().nullable(),
  text: z.string(),
  note: z.string().nullable(),
  color: z.string().nullable(),
  locationStart: z.string().nullable(),
  isFavorite: z.boolean(),
  membership: HighlightProjectMembershipSchema,
  createdAt: z.string(),
});
export type ProjectDetailHighlight = z.infer<
  typeof ProjectDetailHighlightSchema
>;

export const ProjectDetailNoteSchema = z.object({
  id: z.string(),
  title: z.string(),
  slug: z.string(),
  bodyMarkdown: z.string(),
  updatedAt: z.string(),
});
export type ProjectDetailNote = z.infer<typeof ProjectDetailNoteSchema>;

export const ProjectDetailSchema = z.object({
  project: ProjectSummarySchema,
  documents: z.array(ProjectDetailDocumentSchema),
  highlights: z.array(ProjectDetailHighlightSchema),
  notes: z.array(ProjectDetailNoteSchema),
});
export type ProjectDetail = z.infer<typeof ProjectDetailSchema>;

export const ProjectDeleteResponseSchema = z.object({
  id: z.string(),
  deletedAt: z.string(),
  removedMembershipCount: z.number().int().nonnegative(),
});
export type ProjectDeleteResponse = z.infer<typeof ProjectDeleteResponseSchema>;

export const ProjectItemsAddResponseSchema = z.object({
  projectId: z.string(),
  addedCount: z.number().int().nonnegative(),
  alreadyPresentCount: z.number().int().nonnegative(),
});
export type ProjectItemsAddResponse = z.infer<
  typeof ProjectItemsAddResponseSchema
>;

export const ProjectItemsRemoveResponseSchema = z.object({
  projectId: z.string(),
  removedCount: z.number().int().nonnegative(),
});
export type ProjectItemsRemoveResponse = z.infer<
  typeof ProjectItemsRemoveResponseSchema
>;

export type ProjectMembershipAction =
  | {
      readonly kind: "add";
      readonly projectId: string;
      readonly items: readonly ItemSubject[];
    }
  | {
      readonly kind: "remove";
      readonly projectId: string;
      readonly items: readonly ItemSubject[];
    };

export type { HighlightProjectMembership, HighlightProvenance, ProjectStatus };

export const DocumentAssignedProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: ProjectStatusSchema,
});
export type DocumentAssignedProject = z.infer<
  typeof DocumentAssignedProjectSchema
>;

export const DocumentDetailResponseSchema = z.object({
  document: DocumentItemSchema,
  snapshot: z
    .object({
      id: z.string(),
      markdownContent: z.string(),
      sanitizedHtml: z.string().nullable().optional(),
      contentHash: z.string().optional(),
      extractedWith: z.string(),
      syncSeq: z.number().int().nonnegative().optional(),
      syncXid: z.number().int().nonnegative().optional(),
      capturedAt: z.string(),
    })
    .nullable(),
  highlights: z.array(HighlightItemSchema),
  projectIds: z.array(z.string()).optional().default([]),
  projects: z.array(DocumentAssignedProjectSchema).optional().default([]),
});
export type DocumentDetailResponse = z.infer<
  typeof DocumentDetailResponseSchema
>;

export const ReadingProgressResultSchema = z.object({
  document: z.object({
    previousSyncSeq: z.number().int().nonnegative().optional(),
    id: z.string(),
    readingProgress: z.number().min(0).max(1),
    readingProgressUnit: ReadingProgressUnitSchema.optional(),
    syncSeq: z.number().int().nonnegative(),
    syncXid: z.number().int().nonnegative(),
    updatedAt: z.string(),
  }),
});
export type ReadingProgressResult = z.infer<typeof ReadingProgressResultSchema>;

export interface ReadingProgressInput {
  readonly documentId: string;
  readonly readingProgress: number;
  readonly readingProgressUnit?: ReadingProgressUnit | undefined;
}

export const RecallCardItemSchema = z.object({
  id: z.string(),
  mode: z.enum(["cloze", "qa"]),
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
  totalDue: z.number().int().nonnegative().optional(),
});
export type RecallQueueResponse = z.infer<typeof RecallQueueResponseSchema>;

export type LibrarySearchHitItem = LibrarySearchHit;
export type LibrarySearchResponse = LibrarySearchOutput;

export const NoteItemSchema = z.object({
  id: z.string(),
  spaceId: z.string().optional(),
  title: z.string(),
  slug: z.string(),
  bodyMarkdown: z.string(),
  outgoingLinkCount: z.number().int().nonnegative().optional(),
  backlinkCount: z.number().int().nonnegative().optional(),
  syncSeq: z.number().int().nonnegative().optional(),
  syncXid: z.number().int().nonnegative().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type NoteItem = z.infer<typeof NoteItemSchema>;

export const NoteListResponseSchema = z.object({
  notes: z.array(NoteItemSchema),
});
export type NoteListResponse = z.infer<typeof NoteListResponseSchema>;

export const NoteDetailResponseSchema = z.object({
  note: NoteItemSchema,
  outgoingLinks: z.array(NoteOutgoingLinkDtoSchema),
  backlinks: z.array(NoteBacklinkDtoSchema),
});
export type NoteDetailResponse = z.infer<typeof NoteDetailResponseSchema>;

export const NoteDeleteResponseSchema = z.object({
  id: z.string(),
  deletedAt: z.string(),
  deletedLinkCount: z.number().int().nonnegative(),
  deletedChunkCount: z.number().int().nonnegative(),
  deletedProjectItemCount: z.number().int().nonnegative(),
  deletedRecallCardCount: z.number().int().nonnegative(),
});
export type NoteDeleteResponse = z.infer<typeof NoteDeleteResponseSchema>;

export const NoteBacklinksResponseSchema = z.object({
  backlinks: z.array(NoteBacklinkDtoSchema),
});
export type NoteBacklinksResponse = z.infer<typeof NoteBacklinksResponseSchema>;

export const SyncPushResultItemSchema = z.discriminatedUnion("status", [
  z.object({
    clientOpId: z.string().min(1),
    kind: z.enum(SYNC_PUSH_OP_KINDS).optional(),
    status: z.literal("applied"),
    replayed: z.boolean().optional(),
    entityId: z.string().nullable().optional(),
    serverRecord: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    clientOpId: z.string().min(1),
    kind: z.enum(SYNC_PUSH_OP_KINDS).optional(),
    status: z.literal("conflict"),
    replayed: z.boolean().optional(),
    reason: z.string().min(1),
    message: z.string().min(1),
    serverRecord: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    clientOpId: z.string().min(1),
    kind: z.enum(SYNC_PUSH_OP_KINDS).optional(),
    status: z.literal("rejected"),
    replayed: z.boolean().optional(),
    reason: z.string().min(1),
    message: z.string().min(1),
  }),
]);

export const SyncPushResponseSchema = z.object({
  results: z.array(SyncPushResultItemSchema),
  serverTime: z.string().optional(),
});
export type SyncPushResponse = z.infer<typeof SyncPushResponseSchema>;
export type { NoteBacklinkDto, NoteOutgoingLinkDto };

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
  documentId: z.string().nullable(),
  documentTitle: z.string().nullable(),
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

const AppleBooksImportInputSchema = z.strictObject({
  annotations: z
    .array(
      z.strictObject({
        annotationId: z.string().trim().min(1).nullable().optional(),
        assetId: z.string().min(1),
        title: z.string().min(1),
        author: z.string().nullable().optional(),
        selectedText: z.string(),
        note: z.string().nullable().optional(),
        chapter: z.string().nullable().optional(),
        location: z.string().nullable().optional(),
        style: z.number().int().min(0).max(5).nullable().optional(),
        createdAt: z.string().nullable().optional(),
      }),
    )
    .max(50_000),
}) satisfies z.ZodType<RouterInputs["ingestion"]["importAppleBooks"]>;

const KoboImportInputSchema = z.strictObject({
  bookmarks: z
    .array(
      z.strictObject({
        bookmarkId: z.string().trim().min(1).nullable().optional(),
        volumeId: z.string().min(1),
        title: z.string().min(1),
        author: z.string().nullable().optional(),
        text: z.string(),
        annotation: z.string().nullable().optional(),
        chapter: z.string().nullable().optional(),
        location: z.string().nullable().optional(),
        color: z.number().int().min(0).max(4).nullable().optional(),
        dateCreated: z.string().nullable().optional(),
      }),
    )
    .max(50_000),
}) satisfies z.ZodType<RouterInputs["ingestion"]["importKobo"]>;

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface BrowserAuthSessionSnapshot {
  readonly accessToken: string | null;
  readonly userId: string | null;
}

export interface AlmetiaApiClient {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetchFn: FetchFn;
  readonly trpc: AlmetiaTrpcClient;
}

async function resolveBearerToken(params: {
  readonly token: string;
  readonly expectedOwnerId?: string | null | undefined;
  readonly readBrowserSession?:
    (() => Promise<BrowserAuthSessionSnapshot | null>) | undefined;
}): Promise<string> {
  if (params.token.length > 0 && params.readBrowserSession === undefined) {
    return params.token;
  }
  let session: BrowserAuthSessionSnapshot | null = null;
  if (params.readBrowserSession !== undefined) {
    session = await params.readBrowserSession();
  } else if (
    typeof window !== "undefined" &&
    readSupabasePublicEnv() !== null
  ) {
    const supabase = createBrowserSupabaseClient();
    const {
      data: { session: browserSession },
    } = await supabase.auth.getSession();
    session = {
      accessToken: browserSession?.access_token ?? null,
      userId: browserSession?.user.id ?? null,
    };
  }
  if (
    session !== null &&
    params.expectedOwnerId !== undefined &&
    params.expectedOwnerId !== null &&
    params.expectedOwnerId.length > 0 &&
    session.userId !== params.expectedOwnerId
  ) {
    throw new ApiClientError(
      401,
      "Authenticated account changed before this request completed.",
      {
        reason: "owner_changed",
      },
    );
  }
  if (params.token.length > 0) {
    return params.token;
  }
  return session?.accessToken ?? "";
}

function requestInputToUrl(input: URL | RequestInfo): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

function normalizeRequestInit(
  init:
    | RequestInit
    | {
        readonly body?: BodyInit | null | undefined;
        readonly cache?: RequestCache | undefined;
        readonly credentials?: RequestCredentials | undefined;
        readonly headers?: HeadersInit | undefined;
        readonly method?: string | undefined;
        readonly mode?: RequestMode | undefined;
        readonly redirect?: RequestRedirect | undefined;
        readonly referrer?: string | undefined;
        readonly referrerPolicy?: ReferrerPolicy | undefined;
        readonly signal?: AbortSignal | null | undefined;
      }
    | undefined,
): RequestInit | undefined {
  if (init === undefined) {
    return undefined;
  }
  const normalized: RequestInit = {};
  if (init.body !== undefined) normalized.body = init.body;
  if (init.cache !== undefined) normalized.cache = init.cache;
  if (init.credentials !== undefined) normalized.credentials = init.credentials;
  if (init.headers !== undefined) normalized.headers = init.headers;
  if (init.method !== undefined) normalized.method = init.method;
  if (init.mode !== undefined) normalized.mode = init.mode;
  if (init.redirect !== undefined) normalized.redirect = init.redirect;
  if (init.referrer !== undefined) normalized.referrer = init.referrer;
  if (init.referrerPolicy !== undefined) {
    normalized.referrerPolicy = init.referrerPolicy;
  }
  if (init.signal !== undefined) normalized.signal = init.signal;
  return normalized;
}

export function createApiClient(options?: {
  readonly baseUrl?: string;
  readonly token?: string;
  readonly expectedOwnerId?: string | null | undefined;
  readonly readBrowserSession?:
    (() => Promise<BrowserAuthSessionSnapshot | null>) | undefined;
  readonly fetchFn?: FetchFn;
}): AlmetiaApiClient {
  const baseUrl = (options?.baseUrl ?? DEFAULT_API_BASE_URL).replace(/\/$/, "");
  const token = options?.token ?? readStoredApiToken();
  const fetchFn: FetchFn =
    options?.fetchFn ?? ((url, init) => fetch(url, init));

  const trpc = createTRPCClient<AppRouter>({
    links: [
      httpLink({
        url: `${baseUrl}/trpc`,
        transformer: superjson,
        headers: async () => {
          const bearer = await resolveBearerToken({
            token,
            expectedOwnerId: options?.expectedOwnerId,
            readBrowserSession: options?.readBrowserSession,
          });
          if (bearer.length === 0) {
            return {};
          }
          return { authorization: `Bearer ${bearer}` };
        },
        fetch: async (input, init) => {
          const response = await fetchFn(
            requestInputToUrl(input),
            normalizeRequestInit(init),
          );
          if (!response.ok) {
            const contentType = response.headers.get("content-type") ?? "";
            if (!contentType.toLowerCase().includes("application/json")) {
              const body = (await response.text()).trim();
              throw new ApiClientError(
                response.status,
                body.length > 0 ? body : `HTTP ${String(response.status)}`,
              );
            }
            const cloneText = await response.clone().text();
            let parsed: unknown;
            try {
              parsed = JSON.parse(cloneText);
            } catch {
              const body = cloneText.trim();
              throw new ApiClientError(
                response.status,
                body.length > 0 ? body : `HTTP ${String(response.status)}`,
              );
            }
            if (
              typeof parsed !== "object" ||
              parsed === null ||
              !("error" in parsed)
            ) {
              const body = cloneText.trim();
              throw new ApiClientError(
                response.status,
                body.length > 0 ? body : `HTTP ${String(response.status)}`,
              );
            }
          }
          return response;
        },
      }),
    ],
  });

  return { baseUrl, token, fetchFn, trpc };
}

const TrpcErrorDataSchema = z.object({
  httpStatus: z.number().int().optional(),
  reason: z.string().optional(),
  existingHighlightId: z.string().optional(),
});

const TrpcErrorMetaSchema = z.object({
  response: z
    .object({
      status: z.number().int(),
    })
    .optional(),
});

export function mapTrpcError(error: unknown): ApiClientError {
  if (error instanceof ApiClientError) {
    return error;
  }
  if (error instanceof TRPCClientError) {
    if (error.cause instanceof ApiClientError) {
      return error.cause;
    }
    const parsedData = TrpcErrorDataSchema.safeParse(error.data);
    const parsedMeta = TrpcErrorMetaSchema.safeParse(error.meta);
    const hasHttpStatus =
      (parsedData.success && parsedData.data.httpStatus !== undefined) ||
      (parsedMeta.success && parsedMeta.data.response !== undefined);
    const status =
      parsedData.success && parsedData.data.httpStatus !== undefined
        ? parsedData.data.httpStatus
        : parsedMeta.success && parsedMeta.data.response !== undefined
          ? parsedMeta.data.response.status
          : !hasHttpStatus && error.cause instanceof TypeError
            ? 0
            : 500;
    const message =
      error.message.length > 0 ? error.message : `HTTP ${String(status)}`;
    const reason = parsedData.success ? parsedData.data.reason : undefined;
    const existingHighlightId = parsedData.success
      ? parsedData.data.existingHighlightId
      : undefined;
    return new ApiClientError(status, message, {
      reason,
      existingHighlightId,
    });
  }
  if (error instanceof TypeError) {
    return new ApiClientError(0, error.message);
  }
  if (error instanceof Error) {
    return new ApiClientError(500, error.message);
  }
  return new ApiClientError(500, "API request failed");
}

export function isOfflineNetworkFailure(error: unknown): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return true;
  }
  if (error instanceof ApiClientError) {
    return error.status === 0 || error.status >= 502;
  }
  return error instanceof TypeError;
}

async function runTrpc<T>(
  invoke: () => Promise<unknown>,
  schema: z.ZodType<T>,
): Promise<T> {
  try {
    const data = await invoke();
    return schema.parse(data);
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw error;
    }
    throw mapTrpcError(error);
  }
}

export interface TriageFilter {
  readonly readingStatus?: TriageState;
  readonly brainStatus?: BrainState;
  readonly kind?: DocumentKind;
  readonly excludeDiscarded?: boolean;
  readonly cursor?: string;
  readonly limit?: number;
}

export function fetchTriageQueue(
  client: AlmetiaApiClient,
  filter: TriageFilter = {},
): Promise<DocumentListResponse> {
  const input: RouterInputs["documents"]["list"] = {
    ...(filter.readingStatus !== undefined
      ? { readingStatus: filter.readingStatus }
      : {}),
    ...(filter.brainStatus !== undefined
      ? { brainStatus: filter.brainStatus }
      : {}),
    ...(filter.kind !== undefined ? { kind: filter.kind } : {}),
    ...(filter.excludeDiscarded !== undefined
      ? { excludeDiscarded: filter.excludeDiscarded }
      : {}),
    ...(filter.cursor !== undefined ? { cursor: filter.cursor } : {}),
    ...(filter.limit !== undefined ? { limit: filter.limit } : {}),
  };
  return runTrpc(
    () => client.trpc.documents.list.query(input),
    DocumentListResponseSchema,
  );
}

export function fetchTodaySummary(
  client: AlmetiaApiClient,
): Promise<TodaySummary> {
  return runTrpc(
    () => client.trpc.today.summary.query({ recallIndex: "ids" }),
    TodaySummarySchema,
  );
}

export function fetchTodayQuote(
  client: AlmetiaApiClient,
): Promise<TodayQuoteResult> {
  return runTrpc(
    () => client.trpc.today.quote.query({}),
    TodayQuoteResultSchema,
  );
}

export function pinTodayQuote(
  client: AlmetiaApiClient,
  subject: LearningSubject,
): Promise<TodayQuoteResult> {
  return runTrpc(
    () => client.trpc.today.pinQuote.mutate({ subject }),
    TodayQuoteResultSchema,
  );
}

export function clearTodayQuote(
  client: AlmetiaApiClient,
  input: ClearTodayQuoteInput = {},
): Promise<ClearTodayQuoteResult> {
  return runTrpc(
    () => client.trpc.today.clearQuote.mutate(input),
    ClearTodayQuoteResultSchema,
  );
}

export type { ClearTodayQuoteResult, TodayQuote, TodayQuoteResult };

export function getDocumentDetail(
  client: AlmetiaApiClient,
  documentId: string,
): Promise<DocumentDetailResponse> {
  return runTrpc(
    () => client.trpc.documents.get.query({ documentId }),
    DocumentDetailResponseSchema,
  );
}

export function saveUrl(
  client: AlmetiaApiClient,
  input: Readonly<
    Pick<
      RouterInputs["documents"]["saveUrl"],
      "url" | "title" | "idempotencyKey"
    >
  >,
) {
  return runTrpc(
    () => client.trpc.documents.saveUrl.mutate(input),
    z.object({
      document: z.object({
        id: z.uuid(),
        title: z.string(),
        canonicalUrl: z.string().nullable(),
        fetchStatus: FetchStatusSchema,
        fetchError: z.string().nullable(),
      }),
      deduplicated: z.boolean(),
      jobQueued: z.boolean(),
    }),
  );
}

export type LinkReceipt = Awaited<ReturnType<typeof saveUrl>>;

export function retryDocumentCache(
  client: AlmetiaApiClient,
  documentId: string,
) {
  return runTrpc(
    () => client.trpc.documents.retryCache.mutate({ documentId }),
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
  );
}

export function triageDocument(
  client: AlmetiaApiClient,
  input: {
    readonly documentId: string;
    readonly baseSyncSeq?: number;
    readonly readingStatus?: TriageState;
    readonly brainStatus?: BrainState;
  },
) {
  return runTrpc(
    () => client.trpc.documents.triage.mutate(input),
    z
      .object({
        document: z.object({
          id: z.string(),
          syncSeq: z.number().int().nonnegative().optional(),
          readingStatus: TriageStateSchema,
          brainStatus: BrainStateSchema,
        }),
        previousReadingStatus: TriageStateSchema.optional(),
        recallCardsEnrolled: z.number(),
      })
      .refine(
        ({ document, previousReadingStatus }) =>
          input.baseSyncSeq === undefined ||
          (document.id === input.documentId &&
            previousReadingStatus !== undefined &&
            document.syncSeq !== undefined &&
            document.syncSeq > input.baseSyncSeq &&
            (input.readingStatus === undefined ||
              document.readingStatus === input.readingStatus) &&
            (input.brainStatus === undefined ||
              document.brainStatus === input.brainStatus)),
      ),
  );
}

export function updateDocumentProgress(
  client: AlmetiaApiClient,
  input: ReadingProgressInput,
): Promise<ReadingProgressResult> {
  return runTrpc(
    () => client.trpc.documents.updateProgress.mutate(input),
    ReadingProgressResultSchema.refine(
      ({ document }) => document.id === input.documentId,
    ),
  );
}

export function deleteDocument(
  client: AlmetiaApiClient,
  documentId: string,
): Promise<DocumentDeleteResponse> {
  return runTrpc(
    () => client.trpc.documents.delete.mutate({ documentId }),
    DocumentDeleteResponseSchema,
  );
}

export function createHighlight(
  client: AlmetiaApiClient,
  input: {
    readonly documentId: string;
    readonly text: string;
    readonly note?: string;
    readonly color?: string;
    readonly locationStart?: string;
    readonly anchor?: HighlightAnchor;
  },
) {
  return runTrpc(
    () => client.trpc.highlights.create.mutate(input),
    z.object({
      highlight: HighlightItemSchema,
      deduplicated: z.boolean(),
      recallCardCreated: z.boolean(),
    }),
  );
}

export interface HighlightFilter {
  readonly highlightId?: string;
  readonly documentId?: string;
  readonly projectId?: string;
  readonly origin?: "document" | "standalone";
  readonly provenance?: HighlightProvenance;
  readonly query?: string;
  readonly cursor?: string;
  readonly limit?: number;
}

export function listHighlights(
  client: AlmetiaApiClient,
  filter: HighlightFilter = {},
): Promise<HighlightListResponse> {
  const input: RouterInputs["highlights"]["list"] = {
    ...(filter.highlightId !== undefined
      ? { highlightId: filter.highlightId }
      : {}),
    ...(filter.documentId !== undefined
      ? { documentId: filter.documentId }
      : {}),
    ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
    ...(filter.origin !== undefined ? { origin: filter.origin } : {}),
    ...(filter.provenance !== undefined
      ? { provenance: filter.provenance }
      : {}),
    ...(filter.query !== undefined ? { query: filter.query } : {}),
    ...(filter.cursor !== undefined ? { cursor: filter.cursor } : {}),
    ...(filter.limit !== undefined ? { limit: filter.limit } : {}),
  };
  return runTrpc(
    () => client.trpc.highlights.list.query(input),
    HighlightListResponseSchema,
  );
}

export function createStandaloneHighlight(
  client: AlmetiaApiClient,
  input: Readonly<
    Omit<RouterInputs["highlights"]["createStandalone"], "projectId">
  >,
): Promise<StandaloneHighlightCreateResponse> {
  const payload: RouterInputs["highlights"]["createStandalone"] = {
    text: input.text,
    ...(input.idempotencyKey !== undefined
      ? { idempotencyKey: input.idempotencyKey }
      : {}),
    ...(input.note !== undefined ? { note: input.note } : {}),
    ...(input.color !== undefined ? { color: input.color } : {}),
    ...(input.provenance !== undefined ? { provenance: input.provenance } : {}),
    ...(input.attributedTo !== undefined
      ? { attributedTo: input.attributedTo }
      : {}),
    ...(input.attributedWork !== undefined
      ? { attributedWork: input.attributedWork }
      : {}),
    ...(input.attributedUrl !== undefined
      ? { attributedUrl: input.attributedUrl }
      : {}),
    ...(input.attributedLocator !== undefined
      ? { attributedLocator: input.attributedLocator }
      : {}),
  };
  return runTrpc(
    () => client.trpc.highlights.createStandalone.mutate(payload),
    StandaloneHighlightCreateResponseSchema,
  );
}

export function updateStandaloneHighlight(
  client: AlmetiaApiClient,
  input: {
    readonly id: string;
    readonly text?: string;
    readonly note?: string | null;
    readonly color?: string | null;
    readonly provenance?: HighlightProvenance;
    readonly attributedTo?: string | null;
    readonly attributedWork?: string | null;
    readonly attributedUrl?: string | null;
    readonly attributedLocator?: string | null;
  },
): Promise<StandaloneHighlightUpdateResponse> {
  const payload: RouterInputs["highlights"]["updateStandalone"] = {
    id: input.id,
    ...(input.text !== undefined ? { text: input.text } : {}),
    ...(input.note !== undefined ? { note: input.note } : {}),
    ...(input.color !== undefined ? { color: input.color } : {}),
    ...(input.provenance !== undefined ? { provenance: input.provenance } : {}),
    ...(input.attributedTo !== undefined
      ? { attributedTo: input.attributedTo }
      : {}),
    ...(input.attributedWork !== undefined
      ? { attributedWork: input.attributedWork }
      : {}),
    ...(input.attributedUrl !== undefined
      ? { attributedUrl: input.attributedUrl }
      : {}),
    ...(input.attributedLocator !== undefined
      ? { attributedLocator: input.attributedLocator }
      : {}),
  };
  return runTrpc(
    () => client.trpc.highlights.updateStandalone.mutate(payload),
    StandaloneHighlightUpdateResponseSchema,
  );
}

export function updateHighlight(
  client: AlmetiaApiClient,
  input: {
    readonly id: string;
    readonly text?: string;
    readonly note?: string | null;
    readonly color?: string | null;
    readonly chapter?: string | null;
    readonly isFavorite?: boolean;
    readonly provenance?: HighlightProvenance;
    readonly attributedTo?: string | null;
    readonly attributedWork?: string | null;
    readonly attributedUrl?: string | null;
    readonly attributedLocator?: string | null;
  },
): Promise<StandaloneHighlightUpdateResponse> {
  const payload: RouterInputs["highlights"]["update"] = {
    id: input.id,
    ...(input.text !== undefined ? { text: input.text } : {}),
    ...(input.note !== undefined ? { note: input.note } : {}),
    ...(input.color !== undefined ? { color: input.color } : {}),
    ...(input.chapter !== undefined ? { chapter: input.chapter } : {}),
    ...(input.isFavorite !== undefined ? { isFavorite: input.isFavorite } : {}),
    ...(input.provenance !== undefined ? { provenance: input.provenance } : {}),
    ...(input.attributedTo !== undefined
      ? { attributedTo: input.attributedTo }
      : {}),
    ...(input.attributedWork !== undefined
      ? { attributedWork: input.attributedWork }
      : {}),
    ...(input.attributedUrl !== undefined
      ? { attributedUrl: input.attributedUrl }
      : {}),
    ...(input.attributedLocator !== undefined
      ? { attributedLocator: input.attributedLocator }
      : {}),
  };
  return runTrpc(
    () => client.trpc.highlights.update.mutate(payload),
    StandaloneHighlightUpdateResponseSchema,
  );
}

export function deleteHighlight(
  client: AlmetiaApiClient,
  id: string,
): Promise<HighlightDeleteResponse> {
  return runTrpc(
    () => client.trpc.highlights.delete.mutate({ id }),
    HighlightDeleteResponseSchema,
  );
}

export function fetchDailyRecall(
  client: AlmetiaApiClient,
  limit = 15,
): Promise<RecallQueueResponse> {
  return runTrpc(
    () => client.trpc.recall.dailyGet.query({ limit }),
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
  const payload: RouterInputs["recall"]["submitReview"] = {
    cardId: input.cardId,
    rating: input.rating,
    eventId: input.eventId ?? createReviewEventId(),
    reviewedAt: input.reviewedAt ?? new Date().toISOString(),
    ...(input.reviewDurationMs !== undefined
      ? { reviewDurationMs: input.reviewDurationMs }
      : {}),
  };
  return runTrpc(
    () => client.trpc.recall.submitReview.mutate(payload),
    z.object({
      card: z.object({ id: z.string(), dueAt: z.string(), reps: z.number() }),
      reviewLogId: z.string(),
      eventId: z.string().optional(),
      deduplicated: z.boolean().optional(),
    }),
  );
}

export function previewRemoval(
  client: AlmetiaApiClient,
  action: RemovalAction,
) {
  return runTrpc(
    () => client.trpc.removal.preview.mutate({ action }),
    RemovalPreviewSchema,
  );
}
export function applyRemoval(
  client: AlmetiaApiClient,
  input: ApplyRemovalInput,
) {
  return runTrpc(
    () => client.trpc.removal.confirm.mutate(input),
    RemovalReceiptSchema,
  );
}
export function listPausedSubjects(client: AlmetiaApiClient) {
  return runTrpc(
    () => client.trpc.learning.paused.query({}),
    PausedSubjectsSchema,
  );
}
export function listAgentRequests(client: AlmetiaApiClient) {
  return runTrpc(
    () => client.trpc.agentRequests.list.query({}),
    AgentRequestsSchema,
  );
}
export function resolveAgentRequest(
  client: AlmetiaApiClient,
  input: ResolveAgentRequestInput,
) {
  return runTrpc(
    () => client.trpc.agentRequests.resolve.mutate(input),
    AgentRequestStatusSchema,
  );
}

export function previewRecall(
  client: AlmetiaApiClient,
  input: PreviewRecallInput,
) {
  return runTrpc(
    () => client.trpc.recall.preview.mutate(input),
    PreviewRecallResultSchema,
  );
}

export function memorise(client: AlmetiaApiClient, input: MemoriseInput) {
  return runTrpc(
    () => client.trpc.recall.memorise.mutate(input),
    MemoriseReceiptSchema,
  );
}

export type LibrarySearchClientInput = Pick<
  LibrarySearchInput,
  | "query"
  | "types"
  | "projectIds"
  | "brainStatuses"
  | "highlightOrigin"
  | "highlightProvenance"
  | "cursor"
> &
  Partial<Pick<LibrarySearchInput, "mode" | "readingStatuses" | "limit">>;

export function searchLibrary(
  client: AlmetiaApiClient,
  input: LibrarySearchClientInput,
  options?: { readonly signal?: AbortSignal | undefined },
): Promise<LibrarySearchOutput> {
  const signal = options?.signal;
  return runTrpc(
    () =>
      client.trpc.library.search.query(
        input,
        signal !== undefined ? { signal } : undefined,
      ),
    LibrarySearchOutputSchema,
  );
}

function parseProjectIdOrThrow(
  id: string,
  invalidStatus: 400 | 404,
): ProjectId {
  const parsed = ProjectIdSchema.safeParse(id);
  if (!parsed.success) {
    throw new ApiClientError(
      invalidStatus,
      invalidStatus === 404 ? "Project not found" : "Invalid Project ID",
    );
  }
  return parsed.data;
}

export interface ProjectFilter {
  readonly status?: ProjectStatus;
  readonly limit?: number;
  readonly offset?: number;
}

export function listProjects(
  client: AlmetiaApiClient,
  filter: ProjectFilter = {},
): Promise<ProjectListResponse> {
  const input: RouterInputs["projects"]["list"] = {
    ...(filter.status !== undefined ? { status: filter.status } : {}),
    ...(filter.limit !== undefined ? { limit: filter.limit } : {}),
    ...(filter.offset !== undefined ? { offset: filter.offset } : {}),
  };
  return runTrpc(
    () => client.trpc.projects.list.query(input),
    ProjectListResponseSchema,
  );
}

export function loadProjectDetail(
  client: AlmetiaApiClient,
  id: string,
): Promise<ProjectDetail> {
  const projectId = parseProjectIdOrThrow(id, 404);
  return runTrpc(
    () => client.trpc.projects.get.query({ id: projectId }),
    ProjectDetailSchema,
  );
}

export function createProject(
  client: AlmetiaApiClient,
  input: {
    readonly name: string;
    readonly descriptionMarkdown?: string;
    readonly emailAlias?: string | null;
  },
): Promise<ProjectMutationResponse> {
  const payload: RouterInputs["projects"]["create"] = {
    name: input.name,
    ...(input.descriptionMarkdown !== undefined
      ? { descriptionMarkdown: input.descriptionMarkdown }
      : {}),
    ...(input.emailAlias !== undefined ? { emailAlias: input.emailAlias } : {}),
  };
  return runTrpc(
    () => client.trpc.projects.create.mutate(payload),
    ProjectMutationResponseSchema,
  );
}

export function updateProject(
  client: AlmetiaApiClient,
  input: {
    readonly id: string;
    readonly name?: string;
    readonly descriptionMarkdown?: string;
    readonly emailAlias?: string | null;
    readonly status?: ProjectStatus;
  },
): Promise<ProjectMutationResponse> {
  const projectId = parseProjectIdOrThrow(input.id, 400);
  const payload: RouterInputs["projects"]["update"] = {
    id: projectId,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.descriptionMarkdown !== undefined
      ? { descriptionMarkdown: input.descriptionMarkdown }
      : {}),
    ...(input.emailAlias !== undefined ? { emailAlias: input.emailAlias } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
  };
  return runTrpc(
    () => client.trpc.projects.update.mutate(payload),
    ProjectMutationResponseSchema,
  );
}

export function deleteProject(
  client: AlmetiaApiClient,
  id: string,
): Promise<ProjectDeleteResponse> {
  const projectId = parseProjectIdOrThrow(id, 404);
  return runTrpc(
    () => client.trpc.projects.delete.mutate({ id: projectId }),
    ProjectDeleteResponseSchema,
  );
}

export function addProjectItems(
  client: AlmetiaApiClient,
  input: {
    readonly projectId: string;
    readonly items: readonly ItemSubject[];
  },
): Promise<ProjectItemsAddResponse> {
  const projectId = parseProjectIdOrThrow(input.projectId, 400);
  return runTrpc(
    () =>
      client.trpc.projects.addItems.mutate({
        projectId,
        items: [...input.items],
      }),
    ProjectItemsAddResponseSchema,
  );
}

export function removeProjectItems(
  client: AlmetiaApiClient,
  input: {
    readonly projectId: string;
    readonly items: readonly ItemSubject[];
  },
): Promise<ProjectItemsRemoveResponse> {
  const projectId = parseProjectIdOrThrow(input.projectId, 400);
  return runTrpc(
    () =>
      client.trpc.projects.removeItems.mutate({
        projectId,
        items: [...input.items],
      }),
    ProjectItemsRemoveResponseSchema,
  );
}

export type {
  DismissSuggestionOutput,
  InboxRoutingItemSuggestions,
  ProjectRoutingSuggestion,
  RoutingCitedSource,
  SuggestForItemOutput,
  SuggestInboxItemsOutput,
};

export function suggestProjectsForItem(
  client: AlmetiaApiClient,
  input: {
    readonly documentId?: string;
    readonly highlightId?: string;
    readonly limit?: number;
  },
): Promise<SuggestForItemOutput> {
  const payload: RouterInputs["projects"]["suggestForItem"] = {
    ...(input.documentId !== undefined ? { documentId: input.documentId } : {}),
    ...(input.highlightId !== undefined
      ? { highlightId: input.highlightId }
      : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
  };
  return runTrpc(
    () => client.trpc.projects.suggestForItem.query(payload),
    SuggestForItemOutputSchema,
  );
}

export function suggestInboxItems(
  client: AlmetiaApiClient,
  input?: {
    readonly projectId?: string;
    readonly documentIds?: readonly string[];
    readonly limit?: number;
    readonly limitPerItem?: number;
  },
): Promise<SuggestInboxItemsOutput> {
  const payload: RouterInputs["projects"]["suggestInboxItems"] = {
    ...(input?.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input?.documentIds !== undefined && input.documentIds.length > 0
      ? { documentIds: [...input.documentIds] }
      : {}),
    ...(input?.limit !== undefined ? { limit: input.limit } : {}),
    ...(input?.limitPerItem !== undefined
      ? { limitPerItem: input.limitPerItem }
      : {}),
  };
  return runTrpc(
    () => client.trpc.projects.suggestInboxItems.query(payload),
    SuggestInboxItemsOutputSchema,
  );
}

export function dismissProjectSuggestion(
  client: AlmetiaApiClient,
  input: {
    readonly projectId: string;
    readonly documentId?: string;
    readonly highlightId?: string;
  },
): Promise<DismissSuggestionOutput> {
  const payload: RouterInputs["projects"]["dismissSuggestion"] = {
    projectId: input.projectId,
    ...(input.documentId !== undefined ? { documentId: input.documentId } : {}),
    ...(input.highlightId !== undefined
      ? { highlightId: input.highlightId }
      : {}),
  };
  return runTrpc(
    () => client.trpc.projects.dismissSuggestion.mutate(payload),
    DismissSuggestionOutputSchema,
  );
}

export function listNotes(
  client: AlmetiaApiClient,
  input?: { readonly query?: string; readonly limit?: number },
): Promise<NoteListResponse> {
  const payload: RouterInputs["notes"]["list"] = {
    ...(input?.query !== undefined && input.query.trim().length > 0
      ? { query: input.query.trim() }
      : {}),
    ...(input?.limit !== undefined ? { limit: input.limit } : {}),
  };
  return runTrpc(
    () => client.trpc.notes.list.query(payload),
    NoteListResponseSchema,
  );
}

export function getNoteDetail(
  client: AlmetiaApiClient,
  id: string,
): Promise<NoteDetailResponse> {
  return runTrpc(
    () => client.trpc.notes.get.query({ id }),
    NoteDetailResponseSchema,
  );
}

export function createNote(
  client: AlmetiaApiClient,
  input: {
    readonly title: string;
    readonly slug?: string;
    readonly bodyMarkdown?: string;
    readonly links?: readonly NoteLinkInput[];
  },
): Promise<NoteDetailResponse> {
  return runTrpc(
    () =>
      client.trpc.notes.create.mutate({
        title: input.title,
        ...(input.slug !== undefined ? { slug: input.slug } : {}),
        bodyMarkdown: input.bodyMarkdown ?? "",
        ...(input.links !== undefined ? { links: [...input.links] } : {}),
      }),
    NoteDetailResponseSchema,
  );
}

export function updateNote(
  client: AlmetiaApiClient,
  input: {
    readonly id: string;
    readonly title?: string;
    readonly slug?: string;
    readonly bodyMarkdown?: string;
    readonly links?: readonly NoteLinkInput[];
  },
): Promise<NoteDetailResponse> {
  return runTrpc(
    () =>
      client.trpc.notes.update.mutate({
        id: input.id,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.slug !== undefined ? { slug: input.slug } : {}),
        ...(input.bodyMarkdown !== undefined
          ? { bodyMarkdown: input.bodyMarkdown }
          : {}),
        ...(input.links !== undefined ? { links: [...input.links] } : {}),
      }),
    NoteDetailResponseSchema,
  );
}

export function deleteNote(
  client: AlmetiaApiClient,
  id: string,
): Promise<NoteDeleteResponse> {
  return runTrpc(
    () => client.trpc.notes.delete.mutate({ id }),
    NoteDeleteResponseSchema,
  );
}

export function listNoteBacklinks(
  client: AlmetiaApiClient,
  input: {
    readonly targetType: KnowledgeEntityType;
    readonly targetId: string;
    readonly limit?: number;
  },
): Promise<NoteBacklinksResponse> {
  return runTrpc(
    () =>
      client.trpc.notes.backlinks.query({
        targetType: input.targetType,
        targetId: input.targetId,
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      }),
    NoteBacklinksResponseSchema,
  );
}

export function pushSyncOps(
  client: AlmetiaApiClient,
  ops: readonly SyncPushOpInput[],
): Promise<SyncPushResponse> {
  return runTrpc(
    () => client.trpc.sync.push.mutate({ ops: [...ops] }),
    SyncPushResponseSchema,
  );
}

export function upsertNote(
  client: AlmetiaApiClient,
  input: {
    readonly noteId?: string;
    readonly title: string;
    readonly slug: string;
    readonly bodyMarkdown: string;
  },
) {
  return runTrpc(
    () => client.trpc.notes.upsert.mutate(input),
    z.object({ note: NoteItemSchema, linksCreated: z.number() }),
  );
}

export function uploadCaptureFile(
  client: AlmetiaApiClient,
  input: {
    readonly provider: CaptureUploadProvider;
    readonly filename: string;
    readonly contentType?: string;
    readonly contentText: string;
  },
): Promise<CaptureUploadResponse> {
  return runTrpc(
    () =>
      client.trpc.captures.upload.mutate({
        provider: input.provider,
        filename: input.filename,
        contentType: input.contentType ?? "text/plain",
        contentText: input.contentText,
      }),
    CaptureUploadResponseSchema,
  );
}

export function importReadwise(
  client: AlmetiaApiClient,
  input: {
    readonly format: "v2_json" | "csv" | "reader_v3";
    readonly payload?: unknown;
    readonly uploadId?: string;
  },
): Promise<ImportSummaryResponse> {
  return runTrpc(
    () => client.trpc.ingestion.importReadwise.mutate(input),
    ImportSummaryResponseSchema,
  );
}

export function importKindleClippings(
  client: AlmetiaApiClient,
  input:
    string | { readonly clippingsText?: string; readonly uploadId?: string },
): Promise<ImportSummaryResponse> {
  const payload = typeof input === "string" ? { clippingsText: input } : input;
  return runTrpc(
    () => client.trpc.ingestion.importKindleClippings.mutate(payload),
    ImportSummaryResponseSchema,
  );
}

const UploadIdOnlySchema = z.strictObject({
  uploadId: z.uuid(),
});

export function importAppleBooks(
  client: AlmetiaApiClient,
  payload: unknown,
): Promise<ImportSummaryResponse> {
  const uploadOnly = UploadIdOnlySchema.safeParse(payload);
  if (uploadOnly.success) {
    return runTrpc(
      () => client.trpc.ingestion.importAppleBooks.mutate(uploadOnly.data),
      ImportSummaryResponseSchema,
    );
  }
  const parsed = AppleBooksImportInputSchema.parse(payload);
  return runTrpc(
    () => client.trpc.ingestion.importAppleBooks.mutate(parsed),
    ImportSummaryResponseSchema,
  );
}

export function importKobo(
  client: AlmetiaApiClient,
  payload: unknown,
): Promise<ImportSummaryResponse> {
  const uploadOnly = UploadIdOnlySchema.safeParse(payload);
  if (uploadOnly.success) {
    return runTrpc(
      () => client.trpc.ingestion.importKobo.mutate(uploadOnly.data),
      ImportSummaryResponseSchema,
    );
  }
  const parsed = KoboImportInputSchema.parse(payload);
  return runTrpc(
    () => client.trpc.ingestion.importKobo.mutate(parsed),
    ImportSummaryResponseSchema,
  );
}

export function importGooglePlayBooks(
  client: AlmetiaApiClient,
  input: {
    readonly format: "html" | "markdown" | "docx";
    readonly filename?: string;
    readonly contentText?: string;
    readonly contentBase64?: string;
    readonly uploadId?: string;
  },
): Promise<ImportSummaryResponse> {
  return runTrpc(
    () => client.trpc.ingestion.importGooglePlayBooks.mutate(input),
    ImportSummaryResponseSchema,
  );
}

export function importPocket(
  client: AlmetiaApiClient,
  input: {
    readonly format: "html" | "csv";
    readonly contentText?: string;
    readonly uploadId?: string;
  },
): Promise<ImportSummaryResponse> {
  return runTrpc(
    () => client.trpc.ingestion.importPocket.mutate(input),
    ImportSummaryResponseSchema,
  );
}

export function importInstapaper(
  client: AlmetiaApiClient,
  input: {
    readonly format: "csv" | "html";
    readonly contentText?: string;
    readonly uploadId?: string;
  },
): Promise<ImportSummaryResponse> {
  return runTrpc(
    () => client.trpc.ingestion.importInstapaper.mutate(input),
    ImportSummaryResponseSchema,
  );
}

export function importNewsletter(
  client: AlmetiaApiClient,
  input: {
    readonly from?: string;
    readonly to?: string;
    readonly subject?: string;
    readonly html?: string;
    readonly text?: string;
    readonly uploadId?: string;
  },
): Promise<ImportSummaryResponse> {
  return runTrpc(
    () => client.trpc.ingestion.importNewsletter.mutate(input),
    ImportSummaryResponseSchema,
  );
}

export const SpaceMeResponseSchema = z.object({
  id: z.string(),
  ownerId: z.string(),
  name: z.string().nullable(),
  inboxSlug: z.string(),
  inboxSlugRotatedAt: z.string().nullable().optional(),
  plan: z.string(),
  settings: SpaceSettingsSchema.optional(),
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

export function formatProjectInboxAddress(
  inboxSlug: string,
  emailAlias: string,
): string {
  return `${inboxSlug.trim().toLowerCase()}+${emailAlias.trim().toLowerCase()}@${INBOUND_EMAIL_DOMAIN}`;
}

export function fetchSpaceMe(
  client: AlmetiaApiClient,
): Promise<SpaceMeResponse> {
  return runTrpc(() => client.trpc.space.me.query({}), SpaceMeResponseSchema);
}

export function rotateSpaceInboxSlug(
  client: AlmetiaApiClient,
): Promise<RotateInboxSlugResponse> {
  return runTrpc(
    () => client.trpc.space.rotateInboxSlug.mutate({}),
    RotateInboxSlugResponseSchema,
  );
}

export { API_SCOPES, type ApiScope };

export { OAuthGrantRequestSchema, type OAuthGrantRequest };

const grantTimestamp = z.iso.datetime({ offset: true });
const grantStatus = z.enum(["active", "expired", "revoked"]);
const AgentGrantSchema = z.object({
  id: AgentGrantIdSchema,
  label: z.string(),
  credential: GrantCredentialSchema,
  status: grantStatus,
  credentialStatus: grantStatus.nullable(),
  scopeKind: GrantScopeKindSchema,
  projectIds: z.array(ProjectIdSchema),
  projectNames: z.array(z.string()),
  operations: z.array(ApiScopeSchema),
  expiresAt: grantTimestamp,
  credentialExpiresAt: grantTimestamp.nullable(),
  renewableUntil: grantTimestamp.nullable().default(null),
  lastUsedAt: grantTimestamp.nullable(),
  createdAt: grantTimestamp,
  revokedAt: grantTimestamp.nullable(),
});
export type AgentGrant = z.infer<typeof AgentGrantSchema>;

const count = z.number().int().nonnegative();
const GrantPreviewSchema = z.object({
  projectCount: count,
  documentCount: count,
  highlightCount: count,
  noteCount: count,
  recallCardCount: count,
  snapshotsShared: z.boolean(),
  documentChunksShared: z.boolean(),
  previewKey: z.string().min(1),
  operations: z.array(ApiScopeSchema),
  preset: z.enum(["read_only", "full", "custom"]),
  expiresAt: grantTimestamp,
});
export type GrantPreview = z.infer<typeof GrantPreviewSchema>;
export type GrantPreviewInput = AgentConsentPreview & {
  readonly credential: GrantCredential;
  readonly scopes?: AgentOperation[];
  readonly offlineAccess?: boolean;
  readonly expiresAt: string;
  readonly replaceId?: AgentGrantId;
};
export type ReviewedGrant = AgentConsentChoice &
  Pick<GrantPreview, "previewKey">;

async function runGrantDoor<T>(invoke: () => Promise<T>): Promise<T> {
  try {
    return await invoke();
  } catch (error) {
    throw mapTrpcError(error);
  }
}

export function listAgentGrants(client: AlmetiaApiClient) {
  return runTrpc(
    () => client.trpc.grants.list.query({}),
    z.object({ grants: z.array(AgentGrantSchema) }),
  );
}

export function previewAgentGrant(
  client: AlmetiaApiClient,
  input: GrantPreviewInput,
) {
  return runTrpc(
    () => client.trpc.grants.preview.query(input),
    GrantPreviewSchema.refine((preview) => {
      const selected = new Set<ApiScope>(input.operations);
      return (
        preview.operations.every((operation) => selected.has(operation)) &&
        Date.parse(preview.expiresAt) <= Date.parse(input.expiresAt)
      );
    }, "The preview exceeds the requested access"),
  );
}

export function createAgentGrant(
  client: AlmetiaApiClient,
  input: ReviewedGrant & { readonly credential: GrantCredential },
) {
  return runTrpc(
    () => client.trpc.grants.create.mutate(input),
    AgentGrantSchema,
  );
}

export function updateAgentGrant(
  client: AlmetiaApiClient,
  input: AgentGrantUpdateInput,
) {
  return runTrpc(
    () => client.trpc.grants.update.mutate(input),
    AgentGrantSchema.extend({ rawToken: z.string().min(1).optional() }),
  );
}

export function revokeAgentGrant(client: AlmetiaApiClient, id: string) {
  return runTrpc(
    () => client.trpc.grants.revoke.mutate({ id }),
    AgentGrantSchema,
  );
}

export function listAgentGrantEvents(client: AlmetiaApiClient, id: string) {
  return runGrantDoor(() => client.trpc.grants.events.query({ id }));
}

export function inspectOAuthClient(
  client: AlmetiaApiClient,
  input: RouterInputs["grants"]["inspectOAuthClient"],
) {
  return runTrpc(
    () => client.trpc.grants.inspectOAuthClient.query(input),
    z.object({
      name: z.string().trim().min(1).max(120),
      allowRefresh: z.boolean().default(false),
    }),
  );
}

export function authorizeOAuthClient(
  client: AlmetiaApiClient,
  input: OAuthGrantRequest & ReviewedGrant,
) {
  return runTrpc(
    () => client.trpc.grants.authorizeOAuthClient.mutate(input),
    z.object({ redirectUrl: z.url() }),
  );
}

export function inspectExtensionConnect(
  client: AlmetiaApiClient,
  input: RouterInputs["extension"]["inspect"],
) {
  return runGrantDoor(() => client.trpc.extension.inspect.query(input));
}

export function authorizeExtensionConnect(
  client: AlmetiaApiClient,
  input: RouterInputs["extension"]["authorize"],
) {
  return runGrantDoor(() => client.trpc.extension.authorize.mutate(input));
}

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
  return runTrpc(
    () => client.trpc.space.listTokens.query({}),
    ListApiTokensResponseSchema,
  );
}

export function createApiToken(
  client: AlmetiaApiClient,
  input: {
    readonly name: string;
    readonly scopes: readonly ApiScope[];
    readonly expiresInDays?: number | null;
  },
): Promise<CreateApiTokenResponse> {
  return runTrpc(
    () =>
      client.trpc.space.createToken.mutate({
        name: input.name,
        scopes: [...input.scopes],
        ...(input.expiresInDays !== undefined
          ? { expiresInDays: input.expiresInDays }
          : {}),
      }),
    CreateApiTokenResponseSchema,
  );
}

export function revokeApiToken(
  client: AlmetiaApiClient,
  tokenId: string,
): Promise<RevokeApiTokenResponse> {
  return runTrpc(
    () => client.trpc.space.revokeToken.mutate({ tokenId }),
    RevokeApiTokenResponseSchema,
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
  return runTrpc(
    () =>
      client.trpc.brain.relatedHighlights.query({
        documentId: input.documentId,
        ...(input.query !== undefined ? { query: input.query } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      }),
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
  return runTrpc(
    () =>
      client.trpc.brain.ghostreader.mutate({
        documentId: input.documentId,
        prompt: input.prompt,
        ...(input.includeRelated !== undefined
          ? { includeRelated: input.includeRelated }
          : {}),
      }),
    GhostreaderResponseSchema,
  );
}

export const CaptureListResponseSchema = z.object({
  captures: z.array(CaptureEventSummarySchema),
});
export type CaptureListResponse = z.infer<typeof CaptureListResponseSchema>;
export type CaptureListItem = CaptureListResponse["captures"][number];

export const CaptureRetryResponseSchema = z.object({
  capture: CaptureEventDetailSchema,
  jobQueued: z.boolean(),
});
export type CaptureRetryResponse = z.infer<typeof CaptureRetryResponseSchema>;

export const CaptureDiscardResponseSchema = z.object({
  capture: CaptureEventDetailSchema,
});
export type CaptureDiscardResponse = z.infer<
  typeof CaptureDiscardResponseSchema
>;

export function listCaptures(
  client: AlmetiaApiClient,
  input?: {
    readonly state?: CaptureEventState;
    readonly provider?: CaptureProvider;
    readonly includeExpiredProcessing?: boolean;
    readonly limit?: number;
  },
): Promise<CaptureListResponse> {
  return runTrpc(
    () =>
      client.trpc.captures.list.query({
        ...(input?.state !== undefined ? { state: input.state } : {}),
        ...(input?.provider !== undefined ? { provider: input.provider } : {}),
        ...(input?.includeExpiredProcessing !== undefined
          ? { includeExpiredProcessing: input.includeExpiredProcessing }
          : {}),
        limit: input?.limit ?? 50,
      }),
    CaptureListResponseSchema,
  );
}

export function retryCapture(
  client: AlmetiaApiClient,
  captureId: string,
): Promise<CaptureRetryResponse> {
  const id = CaptureEventIdSchema.parse(captureId);
  return runTrpc(
    () => client.trpc.captures.retry.mutate({ id }),
    CaptureRetryResponseSchema,
  );
}

export function discardCapture(
  client: AlmetiaApiClient,
  captureId: string,
): Promise<CaptureDiscardResponse> {
  const id = CaptureEventIdSchema.parse(captureId);
  return runTrpc(
    () => client.trpc.captures.discard.mutate({ id }),
    CaptureDiscardResponseSchema,
  );
}

export const LearningEnrolmentSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  highlightId: z.string().nullable(),
  noteId: z.string().nullable(),
  status: LearningEnrolmentStatusSchema,
  enrolledAt: z.string(),
  syncSeq: z.number().int().nonnegative(),
  syncXid: z.number().int().nonnegative(),
  updatedAt: z.string(),
});
export type LearningEnrolment = z.infer<typeof LearningEnrolmentSchema>;

export const LearningEnrolmentMutationResponseSchema = z.object({
  enrolment: LearningEnrolmentSchema,
});
export type LearningEnrolmentMutationResponse = z.infer<
  typeof LearningEnrolmentMutationResponseSchema
>;

export const LearningEnrolmentListResponseSchema = z.object({
  enrolments: z.array(LearningEnrolmentSchema),
});
export type LearningEnrolmentListResponse = z.infer<
  typeof LearningEnrolmentListResponseSchema
>;

export const LearningBulkPauseResultSchema = z.object({
  projectId: z.string(),
  status: LearningEnrolmentStatusSchema,
  updatedCount: z.number().int().nonnegative(),
  enrolmentIds: z.array(z.string()),
});
export type LearningBulkPauseResult = z.infer<
  typeof LearningBulkPauseResultSchema
>;

export const DailyReviewRecallItemSchema = z.object({
  cardId: z.string(),
  subject: LearningSubjectSchema,
  mode: RecallModeSchema,
  front: z.string(),
  back: z.string().nullable(),
  dueAt: z.string(),
  stability: z.number(),
  difficulty: z.number(),
  elapsedDays: z.number().int().nonnegative(),
  scheduledDays: z.number().int().nonnegative(),
  reps: z.number().int().nonnegative(),
  lapses: z.number().int().nonnegative(),
  state: z.number().int().min(0).max(3),
  lastReviewAt: z.string().nullable(),
  documentId: z.string().nullable(),
  documentTitle: z.string().nullable(),
  documentAuthor: z.string().nullable(),
  noteTitle: z.string().nullable(),
});
export type DailyReviewRecallItem = z.infer<typeof DailyReviewRecallItemSchema>;

export const DailyReviewRediscoverItemSchema = z.object({
  subject: LearningSubjectSchema,
  text: z.string(),
  note: z.string().nullable(),
  title: z.string().nullable(),
  author: z.string().nullable(),
  documentId: z.string().nullable(),
  isFavorite: z.boolean(),
  lastSeenAt: z.string().nullable(),
  createdAt: z.string(),
});
export type DailyReviewRediscoverItem = z.infer<
  typeof DailyReviewRediscoverItemSchema
>;

export const DailyReviewReflectItemSchema = z.object({
  subject: LearningSubjectSchema,
  text: z.string(),
  note: z.string().nullable(),
  title: z.string().nullable(),
  author: z.string().nullable(),
  documentId: z.string().nullable(),
  lastReflectedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type DailyReviewReflectItem = z.infer<
  typeof DailyReviewReflectItemSchema
>;

export const DailyReviewPlanSchema = z.object({
  dueRecallIds: TodayReviewSchema.shape.dueRecallIds,
  nextRecallCursor: z.string().optional(),
  projectId: z.string().nullable(),
  projectPaused: z.boolean(),
  seed: z.number().int(),
  totalDueRecall: z.number().int().nonnegative(),
  recall: z.array(DailyReviewRecallItemSchema),
  rediscover: z.array(DailyReviewRediscoverItemSchema),
  reflect: z.array(DailyReviewReflectItemSchema),
});
export type DailyReviewPlan = z.infer<typeof DailyReviewPlanSchema>;

export const RecordReviewEventsResponseSchema = z.object({
  outcomes: z.array(ReviewEventOutcomeSchema),
});
export type RecordReviewEventsResponse = z.infer<
  typeof RecordReviewEventsResponseSchema
>;

export function createClientEventId(): ClientEventId {
  return ClientEventIdSchema.parse(globalThis.crypto.randomUUID());
}

export function getExtraPractice(
  client: AlmetiaApiClient,
  input: ExtraPracticeInput,
) {
  return runTrpc(
    () => client.trpc.review.practice.query(input),
    ExtraPracticeResultSchema,
  );
}

export function getDailyReview(
  client: AlmetiaApiClient,
  input?: {
    readonly projectId?: string | undefined;
    readonly recallLimit?: number | undefined;
    readonly recallCursor?: string | undefined;
    readonly resumeReflect?: DailyReviewQueryInput["resumeReflect"];
    readonly rediscoverLimit?: number | undefined;
    readonly reflectLimit?: number | undefined;
    readonly seed?: number | undefined;
  },
): Promise<DailyReviewPlan> {
  return runTrpc(
    () =>
      client.trpc.review.daily.query({
        recallIndex: "ids",
        ...(input?.projectId !== undefined
          ? { projectId: input.projectId }
          : {}),
        ...(input?.resumeReflect ? { resumeReflect: input.resumeReflect } : {}),
        ...(input?.recallCursor ? { recallCursor: input.recallCursor } : {}),
        recallLimit: input?.recallLimit ?? 10,
        rediscoverLimit: input?.rediscoverLimit ?? 10,
        reflectLimit: input?.reflectLimit ?? 3,
        ...(input?.seed !== undefined ? { seed: input.seed } : {}),
      }),
    DailyReviewPlanSchema,
  );
}

export function recordReviewEvents(
  client: AlmetiaApiClient,
  events: readonly ReviewEventInput[],
): Promise<RecordReviewEventsResponse> {
  return runTrpc(
    () => client.trpc.review.recordEvents.mutate({ events: [...events] }),
    RecordReviewEventsResponseSchema,
  );
}

export function assertReviewEventAccepted(
  response: RecordReviewEventsResponse,
  clientEventId: ClientEventId,
): ReviewEventOutcome {
  const outcome = response.outcomes.find(
    (entry) => entry.clientEventId === clientEventId,
  );
  if (outcome === undefined) {
    throw new ApiClientError(
      500,
      "Server returned no outcome for the review event.",
    );
  }
  switch (outcome.status) {
    case "recorded":
    case "duplicate":
    case "pending_confirmation":
      return outcome;
    case "conflict":
      throw new ApiClientError(409, outcome.message);
    case "rejected":
      throw new ApiClientError(409, outcome.message, {
        reason: outcome.reason,
      });
    default: {
      const unhandled: never = outcome;
      return unhandled;
    }
  }
}

export const ListPendingAgentReviewsResponseSchema = z.object({
  pendingReviews: z.array(PendingAgentReviewSchema),
});
export type ListPendingAgentReviewsResponse = z.infer<
  typeof ListPendingAgentReviewsResponseSchema
>;

export const ResolvePendingAgentReviewResponseSchema = z.object({
  pendingReview: PendingAgentReviewSchema,
  eventId: z.uuid().nullable(),
  card: z
    .object({
      id: z.uuid(),
      mode: RecallModeSchema,
      dueAt: z.iso.datetime(),
      stability: z.number(),
      difficulty: z.number(),
      elapsedDays: z.number().int().nonnegative(),
      scheduledDays: z.number().int().nonnegative(),
      reps: z.number().int().nonnegative(),
      lapses: z.number().int().nonnegative(),
      state: z.number().int().min(0).max(3),
      lastReviewAt: z.iso.datetime().nullable(),
      syncSeq: z.number().int().nonnegative(),
      syncXid: z.number().int().nonnegative(),
    })
    .nullable(),
});
export type ResolvePendingAgentReviewResponse = z.infer<
  typeof ResolvePendingAgentReviewResponseSchema
>;

export function listPendingAgentReviews(
  client: AlmetiaApiClient,
  input?: Partial<ListPendingAgentReviewsInput>,
): Promise<ListPendingAgentReviewsResponse> {
  return runTrpc(
    () =>
      client.trpc.review.listPendingAgentReviews.query({
        ...(input?.status !== undefined ? { status: input.status } : {}),
        includeExpired: input?.includeExpired ?? false,
        limit: input?.limit ?? 50,
      }),
    ListPendingAgentReviewsResponseSchema,
  );
}

export function resolvePendingAgentReview(
  client: AlmetiaApiClient,
  input: ResolvePendingAgentReviewInput,
): Promise<ResolvePendingAgentReviewResponse> {
  return runTrpc(
    () => client.trpc.review.resolvePendingAgentReview.mutate(input),
    ResolvePendingAgentReviewResponseSchema,
  );
}

export type { PendingAgentReview };

export function setLearningEnrolment(
  client: AlmetiaApiClient,
  input: LearningSetEnrolmentInput,
): Promise<LearningEnrolmentMutationResponse> {
  return runTrpc(
    () => client.trpc.learning.setEnrolment.mutate(input),
    LearningEnrolmentMutationResponseSchema,
  );
}

export function listLearningEnrolments(
  client: AlmetiaApiClient,
  input?: {
    readonly status?: LearningEnrolmentStatus | undefined;
    readonly projectId?: string | undefined;
    readonly highlightIds?: readonly string[] | undefined;
    readonly noteIds?: readonly string[] | undefined;
    readonly limit?: number | undefined;
  },
): Promise<LearningEnrolmentListResponse> {
  const payload: LearningListEnrolmentsInput = {
    ...(input?.status !== undefined ? { status: input.status } : {}),
    ...(input?.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input?.highlightIds !== undefined
      ? { highlightIds: [...input.highlightIds] }
      : {}),
    ...(input?.noteIds !== undefined ? { noteIds: [...input.noteIds] } : {}),
    limit: input?.limit ?? 200,
  };
  return runTrpc(
    () => client.trpc.learning.listEnrolments.query(payload),
    LearningEnrolmentListResponseSchema,
  );
}

const LEARNING_ENROLMENT_SUBJECT_CHUNK_SIZE = 100;

export async function listLearningEnrolmentsForSubjects(
  client: AlmetiaApiClient,
  input: {
    readonly status?: LearningEnrolmentStatus | undefined;
    readonly projectId?: string | undefined;
    readonly highlightIds?: readonly string[] | undefined;
    readonly noteIds?: readonly string[] | undefined;
  },
): Promise<LearningEnrolmentListResponse> {
  const uniqueHighlightIds = Array.from(new Set(input.highlightIds ?? []));
  const uniqueNoteIds = Array.from(new Set(input.noteIds ?? []));
  if (uniqueHighlightIds.length === 0 && uniqueNoteIds.length === 0) {
    return { enrolments: [] };
  }

  const chunks: {
    readonly highlightIds?: readonly string[];
    readonly noteIds?: readonly string[];
  }[] = [];

  for (
    let i = 0;
    i < uniqueHighlightIds.length;
    i += LEARNING_ENROLMENT_SUBJECT_CHUNK_SIZE
  ) {
    chunks.push({
      highlightIds: uniqueHighlightIds.slice(
        i,
        i + LEARNING_ENROLMENT_SUBJECT_CHUNK_SIZE,
      ),
    });
  }
  for (
    let i = 0;
    i < uniqueNoteIds.length;
    i += LEARNING_ENROLMENT_SUBJECT_CHUNK_SIZE
  ) {
    const slice = uniqueNoteIds.slice(
      i,
      i + LEARNING_ENROLMENT_SUBJECT_CHUNK_SIZE,
    );
    const last = chunks[chunks.length - 1];
    if (
      last !== undefined &&
      last.noteIds === undefined &&
      (last.highlightIds?.length ?? 0) + slice.length <=
        LEARNING_ENROLMENT_SUBJECT_CHUNK_SIZE
    ) {
      chunks[chunks.length - 1] = {
        ...last,
        noteIds: slice,
      };
    } else {
      chunks.push({ noteIds: slice });
    }
  }

  const responses = await Promise.all(
    chunks.map((chunk) =>
      listLearningEnrolments(client, {
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.projectId !== undefined
          ? { projectId: input.projectId }
          : {}),
        ...(chunk.highlightIds !== undefined
          ? { highlightIds: chunk.highlightIds }
          : {}),
        ...(chunk.noteIds !== undefined ? { noteIds: chunk.noteIds } : {}),
        limit: 200,
      }),
    ),
  );

  return {
    enrolments: responses.flatMap((res) => res.enrolments),
  };
}

export function bulkPauseProjectLearning(
  client: AlmetiaApiClient,
  input: LearningBulkPauseProjectInput,
): Promise<LearningBulkPauseResult> {
  return runTrpc(
    () => client.trpc.learning.bulkPauseProject.mutate(input),
    LearningBulkPauseResultSchema,
  );
}

export function setProjectLearningPaused(
  client: AlmetiaApiClient,
  input: {
    readonly projectId: string;
    readonly learningPaused: boolean;
  },
): Promise<ProjectMutationResponse> {
  const projectId = ProjectIdSchema.parse(input.projectId);
  return runTrpc(
    () =>
      client.trpc.projects.setLearningPaused.mutate({
        projectId,
        learningPaused: input.learningPaused,
      }),
    ProjectMutationResponseSchema,
  );
}

export function createSpaceExport(
  client: AlmetiaApiClient,
  input: { readonly projectId?: string } = {},
): Promise<ExportBundleV1> {
  return runTrpc(
    () => client.trpc.export.create.mutate(input),
    ExportBundleV1Schema,
  );
}

export function resolveMediaUrls(
  client: AlmetiaApiClient,
  mediaIds: readonly string[],
): Promise<MediaResolveResult> {
  return runTrpc(
    () => client.trpc.media.resolve.query({ mediaIds: [...mediaIds] }),
    MediaResolveResultSchema,
  );
}

export function refreshDocument(
  client: AlmetiaApiClient,
  documentId: string,
): Promise<DocumentRefreshResult> {
  return runTrpc(
    () => client.trpc.documents.refresh.mutate({ documentId }),
    DocumentRefreshResultSchema,
  );
}

export function restoreSpaceExport(
  client: AlmetiaApiClient,
  manifest: ExportManifestV1,
): Promise<ExportRestoreSummary> {
  return runTrpc(
    () => client.trpc.export.restore.mutate({ manifest }),
    ExportRestoreSummarySchema,
  );
}

export function deleteOwnerSpace(
  client: AlmetiaApiClient,
  input: SpaceDeleteInput,
): Promise<SpaceDeleteResult> {
  return runTrpc(
    () => client.trpc.space.delete.mutate(input),
    SpaceDeleteResultSchema,
  );
}

const SpaceSettingsResponseSchema = z.object({
  settings: SpaceSettingsSchema,
});

export function fetchBillingStatus(
  client: AlmetiaApiClient,
): Promise<BillingStatus> {
  return runTrpc(
    () => client.trpc.billing.status.query({}),
    BillingStatusSchema,
  );
}

export function createBillingCheckoutSession(
  client: AlmetiaApiClient,
  input: {
    readonly interval: BillingInterval;
    readonly successUrl?: string;
    readonly cancelUrl?: string;
  },
): Promise<BillingCheckoutResult> {
  return runTrpc(
    () => client.trpc.billing.createCheckoutSession.mutate(input),
    BillingCheckoutResultSchema,
  );
}

export function createBillingPortalSession(
  client: AlmetiaApiClient,
  input: { readonly returnUrl?: string } = {},
): Promise<BillingPortalResult> {
  return runTrpc(
    () => client.trpc.billing.createPortalSession.mutate(input),
    BillingPortalResultSchema,
  );
}

export function fetchWeeklyLoopMetrics(
  client: AlmetiaApiClient,
  input: { readonly windowDays?: number } = {},
): Promise<WeeklyLoopMetrics> {
  return runTrpc(
    () =>
      client.trpc.metrics.weeklyLoop.query({
        windowDays: input.windowDays ?? 7,
      }),
    WeeklyLoopMetricsSchema,
  );
}

export function updateSpaceSettings(
  client: AlmetiaApiClient,
  input: SpaceSettingsUpdateInput,
): Promise<{ readonly settings: SpaceSettings }> {
  return runTrpc(
    () => client.trpc.space.updateSettings.mutate(input),
    SpaceSettingsResponseSchema,
  );
}

const FeedListResponseSchema = z.object({
  feeds: z.array(FeedSubscriptionSummarySchema),
});

const FeedSubscribeResponseSchema = z.object({
  feed: FeedSubscriptionSummarySchema,
  created: z.boolean(),
  poll: FeedPollOutcomeSchema,
});

const FeedUpdateResponseSchema = z.object({
  feed: FeedSubscriptionSummarySchema,
});

const FeedUnsubscribeResponseSchema = z.object({
  id: z.uuid(),
  deleted: z.literal(true),
});

const FeedPollResponseSchema = z.object({
  poll: FeedPollOutcomeSchema,
});

export function fetchFeeds(
  client: AlmetiaApiClient,
  input: { readonly limit?: number } = {},
): Promise<{ readonly feeds: readonly FeedSubscriptionSummary[] }> {
  return runTrpc(
    () => client.trpc.feeds.list.query({ limit: input.limit ?? 100 }),
    FeedListResponseSchema,
  );
}

export function subscribeFeed(
  client: AlmetiaApiClient,
  input: {
    readonly url: string;
    readonly name?: string;
    readonly defaultProjectId?: string | null;
    readonly backfillLimit?: number;
  },
): Promise<{
  readonly feed: FeedSubscriptionSummary;
  readonly created: boolean;
  readonly poll: FeedPollOutcome;
}> {
  return runTrpc(
    () =>
      client.trpc.feeds.subscribe.mutate({
        url: input.url,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.defaultProjectId !== undefined
          ? { defaultProjectId: input.defaultProjectId }
          : {}),
        backfillLimit: input.backfillLimit ?? 10,
      }),
    FeedSubscribeResponseSchema,
  );
}

export function updateFeedSubscription(
  client: AlmetiaApiClient,
  input: {
    readonly id: string;
    readonly name?: string;
    readonly defaultProjectId?: string | null;
  },
): Promise<{ readonly feed: FeedSubscriptionSummary }> {
  return runTrpc(
    () =>
      client.trpc.feeds.update.mutate({
        id: input.id,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.defaultProjectId !== undefined
          ? { defaultProjectId: input.defaultProjectId }
          : {}),
      }),
    FeedUpdateResponseSchema,
  );
}

export function unsubscribeFeedSubscription(
  client: AlmetiaApiClient,
  id: string,
): Promise<{ readonly id: string; readonly deleted: true }> {
  return runTrpc(
    () => client.trpc.feeds.unsubscribe.mutate({ id }),
    FeedUnsubscribeResponseSchema,
  );
}

export function pollFeedSubscription(
  client: AlmetiaApiClient,
  id: string,
): Promise<{ readonly poll: FeedPollOutcome }> {
  return runTrpc(
    () => client.trpc.feeds.poll.mutate({ id }),
    FeedPollResponseSchema,
  );
}

export function importOpmlFeeds(
  client: AlmetiaApiClient,
  input: {
    readonly uploadId?: string;
    readonly opmlXml?: string;
    readonly defaultProjectId?: string | null;
    readonly idempotencyKey?: string;
  },
): Promise<FeedImportOpmlResult> {
  return runTrpc(
    () =>
      client.trpc.feeds.importOpml.mutate({
        ...(input.uploadId !== undefined ? { uploadId: input.uploadId } : {}),
        ...(input.opmlXml !== undefined ? { opmlXml: input.opmlXml } : {}),
        ...(input.defaultProjectId !== undefined
          ? { defaultProjectId: input.defaultProjectId }
          : {}),
        ...(input.idempotencyKey !== undefined
          ? { idempotencyKey: input.idempotencyKey }
          : {}),
      }),
    FeedImportOpmlResultSchema,
  );
}

export function fetchTelegramStatus(
  client: AlmetiaApiClient,
): Promise<TelegramStatus> {
  return runTrpc(
    () => client.trpc.telegram.status.query(),
    TelegramStatusSchema,
  );
}

export function createTelegramLinkToken(
  client: AlmetiaApiClient,
): Promise<TelegramCreateLinkTokenResult> {
  return runTrpc(
    () => client.trpc.telegram.createLinkToken.mutate(),
    TelegramCreateLinkTokenResultSchema,
  );
}

export function unlinkTelegramBot(
  client: AlmetiaApiClient,
): Promise<TelegramUnlinkResult> {
  return runTrpc(
    () => client.trpc.telegram.unlink.mutate(),
    TelegramUnlinkResultSchema,
  );
}

export function attachDocumentTranscript(
  client: AlmetiaApiClient,
  input: {
    readonly documentId: string;
    readonly transcript: string;
    readonly format?: "auto" | "vtt" | "srt" | "txt";
    readonly source?: "paste" | "upload" | "clipper";
    readonly filename?: string;
  },
): Promise<AttachTranscriptResult> {
  return runTrpc(
    () =>
      client.trpc.documents.attachTranscript.mutate({
        documentId: input.documentId,
        transcript: input.transcript,
        format: input.format ?? "auto",
        source: input.source ?? "paste",
        ...(input.filename !== undefined ? { filename: input.filename } : {}),
      }),
    AttachTranscriptResultSchema,
  );
}

export function previewDigest(
  client: AlmetiaApiClient,
  input: {
    readonly date?: string;
    readonly maxItems?: number;
    readonly projectId?: string | null;
  } = {},
): Promise<DigestPreviewResult> {
  return runTrpc(
    () =>
      client.trpc.digests.preview.query({
        ...(input.date !== undefined ? { date: input.date } : {}),
        ...(input.maxItems !== undefined ? { maxItems: input.maxItems } : {}),
        ...(input.projectId !== undefined
          ? { projectId: input.projectId }
          : {}),
      }),
    DigestPreviewResultSchema,
  );
}

export function sendTestDigest(
  client: AlmetiaApiClient,
  input: {
    readonly channel: DigestChannel;
    readonly date?: string;
    readonly maxItems?: number;
    readonly projectId?: string | null;
  },
): Promise<DigestSendTestResult> {
  return runTrpc(
    () =>
      client.trpc.digests.sendTest.mutate({
        channel: input.channel,
        ...(input.date !== undefined ? { date: input.date } : {}),
        ...(input.maxItems !== undefined ? { maxItems: input.maxItems } : {}),
        ...(input.projectId !== undefined
          ? { projectId: input.projectId }
          : {}),
      }),
    DigestSendTestResultSchema,
  );
}
