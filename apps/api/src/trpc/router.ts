import { randomBytes, randomUUID } from "node:crypto";
import {
  AppleBooksAnnotationRowSchema,
  AppleBooksImportPayloadSchema,
  type CanonicalImportBatch,
  GooglePlayBooksFormatSchema,
  InboundNewsletterPayloadSchema,
  InstapaperFormatSchema,
  KoboBookmarkRowSchema,
  KoboImportPayloadSchema,
  PocketFormatSchema,
  parseAppleBooksAnnotations,
  parseGooglePlayBooksExport,
  parseInboundNewsletter,
  parseInstapaperExport,
  parseKindleClippings,
  parseKindleNotebookHighlightsHtml,
  parseKoboBookmarks,
  parsePocketExport,
  parseReadwiseCsv,
  parseReadwiseReaderV3,
  parseReadwiseV2Export,
} from "@almetia/connectors";
import {
  type AlmetiaDb,
  captureEvents,
  documents,
  documentSnapshots,
  highlights,
  projectItems,
  projects,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import {
  type AiService,
  FakeAiLayer,
  makeGatewayAiLayer,
} from "@almetia/domain-ai";
import {
  claimSnapshotMediaRehost,
  countExternalMediaCandidates,
  embedDocumentTitleCandidates,
  finalizePersistedSnapshotMedia,
  markSnapshotMediaRehostDispatched,
  MAX_REHOST_ATTEMPTS,
  parseMediaRehostState,
  parseYouTubeVideoUrl,
  type PersistedSnapshotMediaTarget,
  TITLE_SOURCE_URL_FALLBACK,
  TITLE_SOURCE_USER,
  titleEmbeddingFor,
} from "@almetia/domain-ingestion";
import {
  findRelatedHighlights,
  type LibrarySearchCursorStale,
  type RetrievalError,
  searchLibrary,
  withLibraryReadTx,
} from "@almetia/domain-retrieval";
import {
  dispatchJob,
  dispatchJobResult,
  type JobError,
  type JobTransport,
} from "@almetia/jobs";
import { logError } from "@almetia/logger";
import {
  makeSpaceDbLayer,
  runDomainEffect,
  withSpaceTxEffect,
} from "@almetia/runtime";
import {
  ApplyRemovalInputSchema,
  PreviewRemovalInputSchema,
  ProposeRemovalInputSchema,
  ResolveAgentRequestInputSchema,
  type AgentCaptureSubmission,
  AgentGrantCreateInputSchema,
  AgentGrantEventsInputSchema,
  AgentGrantIdInputSchema,
  AgentGrantPreviewInputSchema,
  AgentGrantUpdateInputSchema,
  API_SCOPES,
  AttachTranscriptInputSchema,
  AuthorizeOAuthClientInputSchema,
  InspectOAuthClientInputSchema,
  ApiScopeSchema,
  BillingCheckoutInputSchema,
  BillingPortalInputSchema,
  BrainStateSchema,
  buildDocumentCitation,
  CaptureDiscardInputSchema,
  type CaptureEventDetail,
  CaptureIdInputSchema,
  CaptureListInputSchema,
  type CaptureProvider,
  CaptureRetryInputSchema,
  CaptureUploadCreateInputSchema,
  type CaptureUploadProvider,
  classifyListCursor,
  CreateRecallCardInputSchema,
  PreviewRecallInputSchema,
  MemoriseInputSchema,
  DailyReviewQueryInputSchema,
  ExtraPracticeInputSchema,
  decodeDocumentListCursor,
  DigestPreviewInputSchema,
  DigestSendTestInputSchema,
  DismissSuggestionInputSchema,
  DocumentProgressUpdateInputSchema,
  DocumentRefreshInputSchema,
  type DocumentRefreshResult,
  DocumentRehostMediaInputSchema,
  type DocumentRehostMediaResult,
  encodeDocumentListCursor,
  encodeHighlightListCursor,
  ExportCreateInputSchema,
  ExportRestoreInputSchema,
  ExtensionAuthorizeInputSchema,
  ExtensionInspectInputSchema,
  FeedIdInputSchema,
  FeedImportOpmlInputSchema,
  FeedListInputSchema,
  FeedSubscribeInputSchema,
  FeedUpdateInputSchema,
  HighlightAnchorSchema,
  HighlightDeleteInputSchema,
  HighlightUpdateInputSchema,
  ImportSummarySchema,
  isSpaceEntitled,
  LearningBulkPauseProjectInputSchema,
  LearningListEnrolmentsInputSchema,
  LearningSetEnrolmentInputSchema,
  type LearningSubject,
  LibrarySearchInputSchema,
  ListDocumentsInputSchema,
  ListHighlightsInputSchema,
  ListPendingAgentReviewsInputSchema,
  MAX_CAPTURE_UPLOAD_BYTES,
  McpSyncPushInputSchema,
  MediaCreateUploadInputSchema,
  MediaFinalizeInputSchema,
  MediaResolveInputSchema,
  NoteBacklinksInputSchema,
  NoteCreateInputSchema,
  NoteDeleteInputSchema,
  NoteGetInputSchema,
  NoteLinkInputSchema,
  NoteListInputSchema,
  NoteSlugSchema,
  NoteUpdateInputSchema,
  ImageCaptureInputSchema,
  PageCaptureInputSchema,
  parseSpaceSettings,
  ProjectCreateInputSchema,
  ProjectIdInputSchema,
  ProjectItemsChangeInputSchema,
  ProjectSetLearningPausedInputSchema,
  ProjectStatusSchema,
  ProjectUpdateInputSchema,
  type ReadingProgressUnit,
  readReadingProgressUnitFromMetadata,
  RecallReviewInputSchema,
  RecordReviewEventsInputSchema,
  ResolvePendingAgentReviewInputSchema,
  SaveUrlInputSchema,
  SpaceDeleteInputSchema,
  SpaceSettingsUpdateInputSchema,
  StandaloneHighlightCreateInputSchema,
  ClearTodayQuoteInputSchema,
  PinTodayQuoteInputSchema,
  StandaloneHighlightUpdateInputSchema,
  SuggestForItemInputSchema,
  SuggestInboxItemsInputSchema,
  SYNC_PUSH_WRITE_SCOPES,
  SyncPushInputSchema,
  TodayQuoteQueryInputSchema,
  TodaySummaryInputSchema,
  TriageStateSchema,
  validateAgentEvidence,
  WeeklyLoopInputSchema,
} from "@almetia/schemas";
import { TRPCError } from "@trpc/server";
import {
  requireMemoriseAccess,
  loadMemoriseSource,
  suggestRecall,
  memorise,
} from "../services/memorise";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import { z } from "zod";
import {
  principalHasScope,
  sessionClaimsForPrincipal,
  sha256Hex,
  effectivePrincipalScopes,
} from "../auth/jwks";
import { authorizeOAuthClient, inspectOAuthClient } from "../oauth/consent";
import {
  createAgentGrant,
  listAgentGrantEvents,
  listAgentGrants,
  previewAgentGrant,
  revokeAgentGrant,
  updateAgentGrant,
} from "../services/grants";
import {
  createCheckoutSession,
  createPortalSession,
  getSpaceBillingStatus,
} from "../services/billing";
import { previewSpaceDigest, sendTestSpaceDigest } from "../services/digests";
import {
  askGhostreaderWithAi,
  createHighlightAndIndex,
  createStandaloneHighlight,
  deleteDocumentConvertingHighlights,
  deleteHighlightById,
  embedBatchTexts,
  embedQueryText,
  getDailyRecallQueue,
  type StandaloneHighlightOutcome,
  submitRecallReview,
  updateAgentHighlight,
  updateHighlightById,
  updateStandaloneHighlight,
  upgradeHighlightToActiveCard,
  upsertEvergreenNote,
} from "../services/brain";
import {
  type AgentCaptureOutcome,
  attachDocumentToProject,
  attachHighlightToProject,
  attachNoteToProject,
  computeCapturePayloadDigest,
  captureImageDocument,
  createPageCapture,
  deriveCaptureIdempotencyKey,
  discardSpaceCaptureEvent,
  getCapturedDocumentById,
  getCapturedHighlightById,
  getCapturedNoteById,
  getSpaceCaptureEvent,
  listSpaceCaptureEvents,
  type ReclaimedDocumentCapture,
  reclaimFailedCaptureEvent,
  reclaimFailedCapturesForDocumentInTx,
  recordCaptureEvent,
  retryCaptureEvent,
  runFencedCaptureLinkMutation,
  runFencedCaptureMutation,
  submitAgentCapture,
  transitionCaptureEvent,
} from "../services/captures";
import {
  citeHighlight,
  citeNote,
  highlightSource,
  resolveVisibleCitations,
} from "../services/citations";
import {
  attachExportMediaDownloads,
  createSpaceExport,
  deleteOwnerSpace,
  restoreSpaceExport,
} from "../services/export";
import {
  authorizeExtensionConnect,
  inspectExtensionConnect,
} from "../services/extension-auth";
import {
  finalizeMediaUpload,
  type MediaServiceOutcome,
  reserveMediaUpload,
  resolveMediaUrls,
} from "../services/media";
import {
  importOpmlFeeds,
  listFeeds,
  pollFeed,
  subscribeFeed,
  unsubscribeFeed,
  updateFeed,
} from "../services/feeds";
import {
  createTelegramLinkToken,
  getTelegramStatus,
  unlinkTelegramSpace,
} from "../services/telegram";
import { attachDocumentTranscript } from "../services/youtube";
import {
  getWeeklyLoopMetrics,
  recordFirstExportOnboardingFlag,
  updateSpaceSettings,
} from "../services/metrics";
import {
  CANONICAL_URL_DOCUMENT_FIELDS,
  type CanonicalUrlDocumentRow,
  createCaptureUpload,
  findDocumentByCanonicalUrl,
  loadCaptureUpload,
  persistImportBatch,
  tryCanonicalizeUrl,
} from "../services/ingestion";
import {
  bulkPauseProjectLearning,
  createRecallCard,
  getDailyReviewPlan,
  getExtraPractice,
  type LearningOutcome,
  listLearningEnrolments,
  listPendingAgentReviews,
  recordReviewEvents,
  resolvePendingAgentReview,
  setLearningEnrolment,
  setProjectLearningPaused,
} from "../services/learning";
import {
  createNote,
  deleteNoteById,
  getNoteById,
  hydrateNotesByIds,
  listNoteBacklinks,
  listNotes,
  type NoteOutcome,
  updateAgentNote,
  updateNoteById,
} from "../services/notes";
import {
  addProjectItems,
  createProject,
  deleteProject,
  getProjectDetail,
  listProjects,
  type ProjectOutcome,
  removeProjectItems,
  updateProject,
} from "../services/projects";
import {
  dismissRoutingSuggestion,
  type RoutingOutcome,
  suggestInboxItemsForRouting,
  suggestProjectsForItem,
} from "../services/routing";
import {
  clearTodayQuote,
  fetchTodayQuote,
  pinTodayQuote,
} from "../services/daily-quote";
import { pullSpaceDelta, pushSpaceOps } from "../services/sync";
import { fetchTodaySummary } from "../services/today";
import {
  previewRemoval,
  confirmRemoval,
  proposeRemoval,
  listAgentRequests,
  resolveAgentRequest,
  listPausedSubjects,
} from "../services/removal";
import { createTRPCRouter, scopedProcedure, TargetConflictCause } from "./init";

function resolveLibraryAiLayer(ctx: {
  readonly aiLayer?: Layer.Layer<AiService> | undefined;
}): Layer.Layer<AiService> {
  if (ctx.aiLayer !== undefined) {
    return ctx.aiLayer;
  }
  const apiKey = process.env.AI_GATEWAY_API_KEY;
  return apiKey !== undefined && apiKey.trim().length > 0
    ? makeGatewayAiLayer({ apiKey })
    : FakeAiLayer;
}

function throwLibrarySearchFailure(
  error: RetrievalError | LibrarySearchCursorStale,
): never {
  switch (error._tag) {
    case "LibrarySearchCursorStale":
      if (error.reason === "inactive_visibility") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: error.message,
        });
      }
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: error.message,
      });
    case "RetrievalError":
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "Library search failed",
      });
    default: {
      const unhandled: never = error;
      return unhandled;
    }
  }
}

async function resetFailedDocumentToPending(
  tx: AlmetiaDb,
  spaceId: string,
  documentId: string,
): Promise<CanonicalUrlDocumentRow | undefined> {
  const updatedRows = await tx
    .update(documents)
    .set({
      fetchStatus: "pending",
      fetchError: null,
    })
    .where(
      and(
        eq(documents.spaceId, spaceId),
        eq(documents.id, documentId),
        eq(documents.fetchStatus, "failed"),
        or(
          isNull(documents.fetchError),
          ne(documents.fetchError, "blocked_target"),
        ),
        isNotNull(documents.canonicalUrl),
        sql`btrim(${documents.canonicalUrl}) <> ''`,
        isNull(documents.deletedAt),
      ),
    )
    .returning(CANONICAL_URL_DOCUMENT_FIELDS);
  return updatedRows[0];
}

function formatDispatchFailure(exit: Exit.Failure<unknown, JobError>): string {
  const failure = Option.getOrUndefined(Cause.failureOption(exit.cause));
  const detail =
    failure !== undefined && failure.message.trim().length > 0
      ? failure.message.trim()
      : "Failed to enqueue background job";
  return `dispatch_failed: ${detail}`.slice(0, 500);
}

async function markDispatchFailed(
  spaceDb: SpaceDb,
  principal: { readonly userId: string; readonly spaceId: string },
  document: CanonicalUrlDocumentRow,
  fetchError: string,
): Promise<CanonicalUrlDocumentRow> {
  const layer = makeSpaceDbLayer(spaceDb);
  const updated = await runDomainEffect(
    withSpaceTxEffect(sessionClaimsForPrincipal(principal), (tx) =>
      Effect.promise<CanonicalUrlDocumentRow>(async () => {
        const failedRows = await tx
          .update(documents)
          .set({
            fetchStatus: "failed",
            fetchError,
          })
          .where(
            and(
              eq(documents.spaceId, principal.spaceId),
              eq(documents.id, document.id),
              eq(documents.fetchStatus, "pending"),
              eq(documents.fetchAttempts, document.fetchAttempts),
              isNull(documents.deletedAt),
            ),
          )
          .returning(CANONICAL_URL_DOCUMENT_FIELDS);
        if (failedRows[0] !== undefined) {
          return failedRows[0];
        }
        const latestRows = await tx
          .select(CANONICAL_URL_DOCUMENT_FIELDS)
          .from(documents)
          .where(
            and(
              eq(documents.spaceId, principal.spaceId),
              eq(documents.id, document.id),
              isNull(documents.deletedAt),
            ),
          )
          .limit(1);
        return latestRows[0] ?? document;
      }),
    ),
    layer,
  );
  if (!updated.ok) {
    logError("documents.mark_dispatch_failed", {
      spaceId: principal.spaceId,
      documentId: document.id,
      error:
        updated.kind === "failure"
          ? updated.error.message
          : updated.correlationId,
    });
    return document;
  }
  return updated.value;
}

type RetryDispatchResult =
  | {
      readonly jobQueued: true;
      readonly idempotencyKey: string;
    }
  | {
      readonly jobQueued: false;
      readonly idempotencyKey: null;
      readonly error: string;
    };

async function dispatchRetryCacheJob(
  jobTransport: JobTransport,
  spaceId: string,
  documentId: string,
  fetchAttempts: number,
): Promise<RetryDispatchResult> {
  const retryNonce = `retry:${String(fetchAttempts)}:${randomUUID()}`;
  const dispatched = await Effect.runPromiseExit(
    dispatchJob(
      jobTransport,
      "document.cache_url",
      { spaceId, documentId },
      { retryNonce },
    ),
  );
  if (Exit.isSuccess(dispatched)) {
    return {
      jobQueued: true,
      idempotencyKey: dispatched.value.idempotencyKey,
    };
  }
  return {
    jobQueued: false,
    idempotencyKey: null,
    error: formatDispatchFailure(dispatched),
  };
}

function toRetryDocumentView(document: CanonicalUrlDocumentRow) {
  return {
    id: document.id,
    spaceId: document.spaceId,
    title: document.title,
    canonicalUrl: document.canonicalUrl,
    fetchStatus: document.fetchStatus,
    fetchError: document.fetchError,
    fetchAttempts: document.fetchAttempts,
  };
}

const EmptyInputSchema = z.strictObject({});

const DocumentIdInputSchema = z.strictObject({
  documentId: z.uuid(),
});

async function lockReaderDocument(
  tx: AlmetiaDb,
  spaceId: string,
  documentId: string,
) {
  const target = and(
    eq(documents.spaceId, spaceId),
    eq(documents.id, documentId),
    isNull(documents.deletedAt),
  );
  const [previous] = await tx
    .select({
      readingStatus: documents.readingStatus,
      brainStatus: documents.brainStatus,
      syncSeq: documents.syncSeq,
    })
    .from(documents)
    .where(target)
    .for("update");
  return { target, previous };
}

const TriageDocumentInputSchema = z.strictObject({
  baseSyncSeq: z.number().int().nonnegative().optional(),
  documentId: z.uuid(),
  readingStatus: TriageStateSchema.optional(),
  brainStatus: BrainStateSchema.optional(),
});

const ImportReadwiseInputSchema = z
  .strictObject({
    format: z.enum(["v2_json", "csv", "reader_v3"]),
    payload: z.unknown().optional(),
    uploadId: z.uuid().optional(),
    idempotencyKey: z.string().trim().min(1).max(256).optional(),
  })
  .refine((v) => v.uploadId !== undefined || v.payload !== undefined, {
    message: "Provide either payload or uploadId",
  });

const ImportKindleClippingsInputSchema = z
  .strictObject({
    clippingsText: z.string().min(1).max(20_000_000).optional(),
    uploadId: z.uuid().optional(),
    idempotencyKey: z.string().trim().min(1).max(256).optional(),
  })
  .refine((v) => v.uploadId !== undefined || v.clippingsText !== undefined, {
    message: "Provide either clippingsText or uploadId",
  });

const ImportKindleCloudHtmlInputSchema = z
  .strictObject({
    asin: z.string().min(1).max(64),
    title: z.string().min(1).max(500),
    author: z.string().max(250).nullable().optional(),
    annotationsHtml: z.string().min(1).max(10_000_000).optional(),
    uploadId: z.uuid().optional(),
    idempotencyKey: z.string().trim().min(1).max(256).optional(),
  })
  .refine((v) => v.uploadId !== undefined || v.annotationsHtml !== undefined, {
    message: "Provide either annotationsHtml or uploadId",
  });

const ImportAppleBooksInputSchema = z
  .strictObject({
    annotations: z.array(AppleBooksAnnotationRowSchema).max(50_000).optional(),
    uploadId: z.uuid().optional(),
    idempotencyKey: z.string().trim().min(1).max(256).optional(),
  })
  .refine((v) => v.uploadId !== undefined || v.annotations !== undefined, {
    message: "Provide either annotations or uploadId",
  });

const ImportKoboInputSchema = z
  .strictObject({
    bookmarks: z.array(KoboBookmarkRowSchema).max(50_000).optional(),
    uploadId: z.uuid().optional(),
    idempotencyKey: z.string().trim().min(1).max(256).optional(),
  })
  .refine((v) => v.uploadId !== undefined || v.bookmarks !== undefined, {
    message: "Provide either bookmarks or uploadId",
  });

const ImportNewsletterInputSchema = z
  .strictObject({
    from: z.string().min(1).optional(),
    to: z
      .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
      .optional(),
    subject: z.string().min(1).max(500).optional(),
    html: z.string().nullable().optional(),
    text: z.string().nullable().optional(),
    messageId: z.string().max(300).nullable().optional(),
    canonicalUrl: z.url().nullable().optional(),
    receivedAt: z.string().nullable().optional(),
    uploadId: z.uuid().optional(),
    idempotencyKey: z.string().trim().min(1).max(256).optional(),
  })
  .refine(
    (v) =>
      v.uploadId !== undefined ||
      (v.from !== undefined && v.to !== undefined && v.subject !== undefined),
    {
      message: "Provide uploadId or newsletter from, to, and subject fields",
    },
  );

const ImportGooglePlayBooksInputSchema = z
  .strictObject({
    format: GooglePlayBooksFormatSchema,
    filename: z.string().trim().min(1).max(255).optional(),
    contentText: z.string().max(MAX_CAPTURE_UPLOAD_BYTES).optional(),
    contentBase64: z.string().max(MAX_CAPTURE_UPLOAD_BYTES).optional(),
    uploadId: z.uuid().optional(),
    idempotencyKey: z.string().trim().min(1).max(256).optional(),
  })
  .refine(
    (v) =>
      v.uploadId !== undefined ||
      (v.format === "docx"
        ? typeof v.contentBase64 === "string" &&
          v.contentBase64.trim().length > 0
        : typeof v.contentText === "string" && v.contentText.length > 0),
    {
      message:
        "Provide uploadId, contentBase64 for docx, or contentText for html/markdown",
    },
  );

const ImportPocketInputSchema = z
  .strictObject({
    format: PocketFormatSchema,
    contentText: z.string().max(MAX_CAPTURE_UPLOAD_BYTES).optional(),
    uploadId: z.uuid().optional(),
    idempotencyKey: z.string().trim().min(1).max(256).optional(),
  })
  .refine(
    (v) =>
      v.uploadId !== undefined ||
      (typeof v.contentText === "string" && v.contentText.length > 0),
    {
      message: "Provide either contentText or uploadId",
    },
  );

const ImportInstapaperInputSchema = z
  .strictObject({
    format: InstapaperFormatSchema,
    contentText: z.string().max(MAX_CAPTURE_UPLOAD_BYTES).optional(),
    uploadId: z.uuid().optional(),
    idempotencyKey: z.string().trim().min(1).max(256).optional(),
  })
  .refine(
    (v) =>
      v.uploadId !== undefined ||
      (typeof v.contentText === "string" && v.contentText.length > 0),
    {
      message: "Provide either contentText or uploadId",
    },
  );

const SyncPullInputSchema = z.strictObject({
  sinceXid: z.coerce.number().int().nonnegative().optional(),
  sinceSeq: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

const CreateHighlightInputSchema = z.strictObject({
  documentId: z.uuid(),
  text: z.string().min(1).max(20_000),
  note: z.string().max(20_000).nullable().optional(),
  color: z.string().max(32).nullable().optional(),
  locationStart: z.string().max(128).nullable().optional(),
  locationEnd: z.string().max(128).nullable().optional(),
  chapter: z.string().max(256).nullable().optional(),
  anchor: HighlightAnchorSchema.nullable().optional(),
  idempotencyKey: z.string().trim().min(1).max(256).optional(),
});

const StandaloneHighlightDoorInputSchema = StandaloneHighlightCreateInputSchema;

function unwrapLearningOutcome<T>(outcome: LearningOutcome<T>): T {
  switch (outcome.kind) {
    case "ok":
      return outcome.value;
    case "not_found":
      throw new TRPCError({ code: "NOT_FOUND", message: outcome.message });
    default: {
      const exhaustive: never = outcome;
      return exhaustive;
    }
  }
}

function unwrapStandaloneHighlightOutcome<T>(
  outcome: StandaloneHighlightOutcome<T>,
): T {
  switch (outcome.kind) {
    case "ok":
      return outcome.value;
    case "not_found":
      throw new TRPCError({ code: "NOT_FOUND", message: outcome.message });
    case "bad_request":
      throw new TRPCError({ code: "BAD_REQUEST", message: outcome.message });
    case "conflict":
      throw new TRPCError({
        code: "CONFLICT",
        message: outcome.message,
        cause: new TargetConflictCause(
          outcome.existingHighlightId,
          outcome.message,
        ),
      });
    default: {
      const exhaustive: never = outcome;
      return exhaustive;
    }
  }
}

type ActiveCaptureOutcome =
  | {
      readonly kind: "claimed";
      readonly event: CaptureEventDetail;
      readonly claimToken: string;
      readonly destinationProjectId: string | null;
      readonly resolvedToInbox: boolean;
    }
  | { readonly kind: "existing"; readonly event: CaptureEventDetail };

async function reclaimExistingFailedCapture(
  spaceDb: SpaceDb,
  actor: { readonly userId: string; readonly spaceId: string },
  recorded: ActiveCaptureOutcome,
): Promise<ActiveCaptureOutcome> {
  if (recorded.kind !== "existing" || recorded.event.state !== "failed") {
    return recorded;
  }
  const reclaimed = await reclaimFailedCaptureEvent(
    spaceDb,
    actor,
    recorded.event.id,
  );
  if (reclaimed.kind === "claimed") {
    return {
      kind: "claimed",
      event: reclaimed.event,
      claimToken: reclaimed.claimToken,
      destinationProjectId: reclaimed.event.destinationProjectId,
      resolvedToInbox: reclaimed.event.resolvedToInbox,
    };
  }
  if (
    reclaimed.event !== null &&
    (reclaimed.event.state === "processing" ||
      reclaimed.event.state === "completed")
  ) {
    return {
      kind: "existing",
      event: reclaimed.event,
    };
  }
  throw new TRPCError({
    code: "CONFLICT",
    message: "Capture Event cannot be retried; inspect or retry it from Inbox",
  });
}

function formatIdempotentImportSummary(
  stored: z.infer<typeof ImportSummarySchema>,
  captureEventId: string,
) {
  return {
    sourceId: stored.sourceId,
    documentsCreated: 0,
    documentsMatched: stored.documentsCreated + stored.documentsMatched,
    highlightsCreated: 0,
    highlightsSkipped: stored.highlightsCreated + stored.highlightsSkipped,
    recallCardsCreated: 0,
    captureEventId,
  };
}

async function resolveUploadOrCompletedReplay(
  spaceDb: SpaceDb,
  actor: { readonly userId: string; readonly spaceId: string },
  uploadId: string,
  provider: CaptureUploadProvider,
  capturePayload: Readonly<Record<string, unknown>>,
  idempotencyKey?: string,
): Promise<
  | {
      readonly kind: "upload";
      readonly upload: Extract<
        Awaited<ReturnType<typeof loadCaptureUpload>>,
        { readonly kind: "ok" }
      >["upload"];
    }
  | {
      readonly kind: "replayed";
      readonly summary: ReturnType<typeof formatIdempotentImportSummary>;
    }
> {
  const loaded = await loadCaptureUpload(spaceDb, actor, uploadId, provider);
  switch (loaded.kind) {
    case "ok":
      return { kind: "upload", upload: loaded.upload };
    case "bad_request":
      throw new TRPCError({ code: "BAD_REQUEST", message: loaded.message });
    case "not_found": {
      const payloadDigest = computeCapturePayloadDigest(capturePayload);
      const resolvedKey = deriveCaptureIdempotencyKey(
        provider,
        capturePayload,
        idempotencyKey,
      );
      const existingRows = await withSpaceTransaction(
        spaceDb,
        sessionClaimsForPrincipal(actor),
        (tx) =>
          tx
            .select({
              id: captureEvents.id,
              state: captureEvents.state,
              payloadDigest: captureEvents.payloadDigest,
              resultSummary: captureEvents.resultSummary,
            })
            .from(captureEvents)
            .where(
              and(
                eq(captureEvents.spaceId, actor.spaceId),
                eq(captureEvents.provider, provider),
                eq(captureEvents.idempotencyKey, resolvedKey),
              ),
            )
            .limit(1),
      );
      const existing = existingRows[0];
      if (existing !== undefined) {
        if (existing.payloadDigest !== payloadDigest) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Idempotency key already used with a different capture payload",
          });
        }
        if (existing.state === "completed") {
          const parsedSummary = ImportSummarySchema.safeParse(
            existing.resultSummary,
          );
          if (parsedSummary.success) {
            return {
              kind: "replayed",
              summary: formatIdempotentImportSummary(
                parsedSummary.data,
                existing.id,
              ),
            };
          }
        }
      }
      throw new TRPCError({ code: "NOT_FOUND", message: loaded.message });
    }
    default: {
      const exhaustive: never = loaded;
      return exhaustive;
    }
  }
}

async function runCapturedImport(input: {
  readonly spaceDb: SpaceDb;
  readonly principal: { readonly userId: string; readonly spaceId: string };
  readonly jobTransport?: JobTransport | undefined;
  readonly provider: CaptureProvider;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly uploadId?: string | null;
  readonly idempotencyKey?: string | undefined;
  readonly batch: CanonicalImportBatch;
  readonly errorMessage: string;
}) {
  const actor = {
    userId: input.principal.userId,
    spaceId: input.principal.spaceId,
  };
  const recorded = await recordCaptureEvent(input.spaceDb, actor, {
    provider: input.provider,
    idempotencyKey: input.idempotencyKey ?? "",
    payload: input.payload,
    ...(input.uploadId !== undefined ? { uploadId: input.uploadId } : {}),
  });
  if (recorded.kind === "payload_conflict") {
    throw new TRPCError({ code: "CONFLICT", message: recorded.message });
  }
  if (recorded.kind === "project_not_found") {
    throw new TRPCError({ code: "NOT_FOUND", message: recorded.message });
  }
  const activeCapture = await reclaimExistingFailedCapture(
    input.spaceDb,
    actor,
    recorded,
  );

  const finalizeCreatedSnapshots = async (
    createdSnapshots: readonly PersistedSnapshotMediaTarget[],
  ) => {
    if (createdSnapshots.length === 0 || input.jobTransport === undefined) {
      return;
    }
    const transport = input.jobTransport;
    try {
      await finalizePersistedSnapshotMedia(input.spaceDb, {
        spaceId: input.principal.spaceId,
        snapshots: createdSnapshots,
        dispatchRehost: async (rehostPayload) => {
          const res = await dispatchJobResult(
            transport,
            "document.rehost_media",
            rehostPayload,
            {
              retryNonce: rehostPayload.claimToken,
            },
          );
          return res.ok;
        },
      });
    } catch (err) {
      logError("ingestion.import.media_finalize_failed", {
        spaceId: input.principal.spaceId,
        provider: input.provider,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  if (activeCapture.kind === "claimed") {
    const createdSnapshots: PersistedSnapshotMediaTarget[] = [];
    let fenced: Awaited<
      ReturnType<
        typeof runFencedCaptureMutation<
          Awaited<ReturnType<typeof persistImportBatch>>
        >
      >
    >;
    try {
      fenced = await runFencedCaptureMutation(input.spaceDb, actor, {
        eventId: activeCapture.event.id,
        claimToken: activeCapture.claimToken,
        mutate: async (tx) => {
          let firstDocumentId: string | null = null;
          const persisted = await persistImportBatch(
            tx,
            input.principal.spaceId,
            input.batch,
            {
              onFirstDocumentId: (docId) => {
                firstDocumentId = docId;
              },
              onSnapshotCreated: (target) => {
                createdSnapshots.push(target);
              },
            },
          );
          return {
            complete: true,
            value: persisted,
            resultDocumentId: firstDocumentId,
            resultSummary: { ...persisted },
          };
        },
      });
    } catch {
      await transitionCaptureEvent(input.spaceDb, actor, {
        kind: "fail",
        eventId: activeCapture.event.id,
        claimToken: activeCapture.claimToken,
        errorCode: "import_failed",
        errorMessage: input.errorMessage,
      });
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: input.errorMessage,
      });
    }
    if (fenced.kind === "fenced_out") {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Capture Event claim is no longer active",
      });
    }
    await finalizeCreatedSnapshots(createdSnapshots);
    return {
      ...fenced.value,
      captureEventId: activeCapture.event.id,
    };
  }

  if (activeCapture.event.state !== "completed") {
    throw new TRPCError({
      code: "CONFLICT",
      message: `Capture Event is already ${activeCapture.event.state}`,
    });
  }

  const parsedSummary = ImportSummarySchema.safeParse(
    activeCapture.event.resultSummary,
  );
  if (parsedSummary.success) {
    return formatIdempotentImportSummary(
      parsedSummary.data,
      activeCapture.event.id,
    );
  }

  const fallbackCreatedSnapshots: PersistedSnapshotMediaTarget[] = [];
  let persisted: Awaited<ReturnType<typeof persistImportBatch>>;
  try {
    persisted = await withSpaceTransaction(
      input.spaceDb,
      sessionClaimsForPrincipal(input.principal),
      (tx) =>
        persistImportBatch(tx, input.principal.spaceId, input.batch, {
          onSnapshotCreated: (target) => {
            fallbackCreatedSnapshots.push(target);
          },
        }),
    );
  } catch {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: input.errorMessage,
    });
  }
  await finalizeCreatedSnapshots(fallbackCreatedSnapshots);
  return {
    ...persisted,
    captureEventId: activeCapture.event.id,
  };
}

const UpsertNoteInputSchema = z.strictObject({
  noteId: z.uuid().optional(),
  title: z.string().min(1).max(300),
  slug: NoteSlugSchema,
  bodyMarkdown: z.string().max(200_000).default(""),
  idempotencyKey: z.string().trim().min(1).max(256).optional(),
  links: z.array(NoteLinkInputSchema).max(50).optional(),
});

function unwrapNoteOutcome<T>(outcome: NoteOutcome<T>): T {
  switch (outcome.kind) {
    case "ok":
      return outcome.value;
    case "not_found":
      throw new TRPCError({ code: "NOT_FOUND", message: outcome.message });
    case "conflict":
      throw new TRPCError({ code: "CONFLICT", message: outcome.message });
    default: {
      const exhaustive: never = outcome;
      return exhaustive;
    }
  }
}

const DailyRecallInputSchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(50).default(15),
});

const UpgradeActiveCardInputSchema = z.strictObject({
  highlightId: z.uuid(),
  mode: z.enum(["cloze", "qa"]),
  front: z.string().min(1).max(4000).optional(),
  back: z.string().max(4000).optional(),
});

const ListProjectsInputSchema = z.strictObject({
  status: ProjectStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().nonnegative().optional(),
});

function unwrapProjectOutcome<T>(outcome: ProjectOutcome<T>): T {
  switch (outcome.kind) {
    case "ok":
      return outcome.value;
    case "not_found":
      throw new TRPCError({ code: "NOT_FOUND", message: outcome.message });
    case "conflict":
      throw new TRPCError({ code: "CONFLICT", message: outcome.message });
    default: {
      const exhaustive: never = outcome;
      return exhaustive;
    }
  }
}

function unwrapRoutingOutcome<T>(outcome: RoutingOutcome<T>): T {
  switch (outcome.kind) {
    case "ok":
      return outcome.value;
    case "not_found":
      throw new TRPCError({ code: "NOT_FOUND", message: outcome.message });
    case "bad_request":
      throw new TRPCError({ code: "BAD_REQUEST", message: outcome.message });
    case "error":
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: outcome.message,
      });
    default: {
      const exhaustive: never = outcome;
      return exhaustive;
    }
  }
}

function unwrapAgentCaptureOutcome(
  outcome: AgentCaptureOutcome,
): AgentCaptureSubmission {
  switch (outcome.kind) {
    case "submitted":
      return {
        ...outcome.event,
        queued: outcome.jobQueued && outcome.event.state === "processing",
        jobQueued: outcome.jobQueued,
        deduplicated: outcome.deduplicated,
        captureEventId: outcome.event.id,
      };
    case "payload_conflict":
      throw new TRPCError({ code: "CONFLICT", message: outcome.message });
    case "forbidden":
      throw new TRPCError({ code: "FORBIDDEN", message: outcome.message });
    default: {
      const exhaustive: never = outcome;
      return exhaustive;
    }
  }
}

const RelatedHighlightsInputSchema = z.strictObject({
  documentId: z.uuid(),
  projectId: z.uuid().optional(),
  query: z.string().max(1000).optional(),
  limit: z.coerce.number().int().min(1).max(12).default(6),
});

const GhostreaderInputSchema = z.strictObject({
  documentId: z.uuid(),
  prompt: z.string().min(1).max(1000),
  includeRelated: z.boolean().default(true),
});

const CreateApiTokenInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  scopes: z.array(ApiScopeSchema).min(1).max(API_SCOPES.length),
  expiresInDays: z.number().int().min(1).max(365).nullable().optional(),
});

const RevokeApiTokenInputSchema = z.strictObject({
  tokenId: z.uuid(),
});

type PgTimestamp = Date | string;

interface ApiTokenDbRow {
  readonly id: string;
  readonly name: string;
  readonly scopes: string[];
  readonly expires_at: PgTimestamp | null;
  readonly revoked_at: PgTimestamp | null;
  readonly last_used_at: PgTimestamp | null;
  readonly created_at: PgTimestamp;
}

function toIsoTimestamp(value: PgTimestamp): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function serializeApiTokenRow(row: ApiTokenDbRow) {
  return {
    id: row.id,
    name: row.name,
    scopes: row.scopes,
    expiresAt: row.expires_at === null ? null : toIsoTimestamp(row.expires_at),
    revokedAt: row.revoked_at === null ? null : toIsoTimestamp(row.revoked_at),
    lastUsedAt:
      row.last_used_at === null ? null : toIsoTimestamp(row.last_used_at),
    createdAt: toIsoTimestamp(row.created_at),
  };
}

function requireInteractiveSession(kind: "jwt" | "pat" | "oauth"): void {
  if (kind !== "jwt") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Personal Access Tokens can only be managed from an interactive session",
    });
  }
}

const RotatedInboxRowSchema = z.object({
  id: z.string(),
  inbox_slug: z.string(),
  inbox_slug_rotated_at: z.string(),
});

const ProposalScope = {
  anyOf: [
    "documents:archive",
    "highlights:write",
    "brain:write",
    "recall:write",
  ],
} as const;

export const appRouter = createTRPCRouter({
  removal: createTRPCRouter({
    preview: scopedProcedure("space:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/removal/preview" },
        mcp: {
          tool: "removal_preview",
          access: "hidden",
          title: "Preview removal",
          description: "Show the owner the impact without changing content.",
          readOnly: false,
          idempotent: true,
        },
        scope: "space:read",
        lapsedAccess: "block",
        inputSchema: PreviewRemovalInputSchema,
      })
      .input(PreviewRemovalInputSchema)
      .mutation(({ ctx, input }) =>
        previewRemoval(ctx.spaceDb, ctx.principal, input.action),
      ),
    confirm: scopedProcedure("space:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/removal/confirm" },
        mcp: {
          tool: "removal_confirm",
          access: "hidden",
          title: "Confirm removal",
          description: "Apply one current preview in the owner session.",
          readOnly: false,
          destructive: true,
          idempotent: true,
        },
        scope: "space:write",
        lapsedAccess: "block",
        inputSchema: ApplyRemovalInputSchema,
      })
      .input(ApplyRemovalInputSchema)
      .mutation(({ ctx, input }) =>
        confirmRemoval(ctx.spaceDb, ctx.principal, input),
      ),
  }),
  agentRequests: createTRPCRouter({
    propose: scopedProcedure(ProposalScope)
      .meta({
        agentPolicy: {
          access: "granted",
          operation: ProposalScope,
          projectTarget: "rls",
        },
        rest: { method: "POST", path: "/agent-requests/propose" },
        mcp: {
          tool: "agent_requests_propose",
          access: "grant",
          title: "Ask the reader to remove one item",
          description:
            "Propose one deletion or end practice for a saved Highlight or Note. Requires read and matching write or archive access. Set includeHighlights to false to keep passages. The reader decides in Almetia Settings. Reuse the same operationId and action to retrieve the decision.",
          readOnly: false,
          idempotent: true,
        },
        scope: ProposalScope,
        lapsedAccess: "block",
        inputSchema: ProposeRemovalInputSchema,
      })
      .input(ProposeRemovalInputSchema)
      .mutation(({ ctx, input }) =>
        proposeRemoval(ctx.spaceDb, ctx.principal, input),
      ),
    list: scopedProcedure("space:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "GET", path: "/agent-requests" },
        mcp: {
          tool: "agent_requests_list",
          access: "hidden",
          title: "Review Agent Requests",
          description: "Show pending and recent proposals in Settings.",
          readOnly: true,
        },
        scope: "space:read",
        lapsedAccess: "allow",
        inputSchema: EmptyInputSchema,
      })
      .input(EmptyInputSchema)
      .query(({ ctx }) => listAgentRequests(ctx.spaceDb, ctx.principal)),
    resolve: scopedProcedure("space:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/agent-requests/resolve" },
        mcp: {
          tool: "agent_requests_resolve",
          access: "hidden",
          title: "Decide an Agent Request",
          description: "Accept or decline one request in the owner session.",
          readOnly: false,
          destructive: true,
          idempotent: true,
        },
        scope: "space:write",
        lapsedAccess: "block",
        inputSchema: ResolveAgentRequestInputSchema,
      })
      .input(ResolveAgentRequestInputSchema)
      .mutation(({ ctx, input }) =>
        resolveAgentRequest(ctx.spaceDb, ctx.principal, input),
      ),
  }),
  space: createTRPCRouter({
    me: scopedProcedure("space:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "GET", path: "/space/me" },
        mcp: {
          tool: "space_me",
          title: "Get active Space",
          description:
            "Returns the authenticated caller's Space metadata and inbox slug.",
          readOnly: true,
        },
        scope: "space:read",
        lapsedAccess: "allow",
        inputSchema: EmptyInputSchema,
      })
      .input(EmptyInputSchema.optional())
      .query(async ({ ctx }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              tx
                .select({
                  id: spaces.id,
                  ownerId: spaces.ownerId,
                  name: spaces.name,
                  inboxSlug: spaces.inboxSlug,
                  inboxSlugRotatedAt: spaces.inboxSlugRotatedAt,
                  plan: spaces.plan,
                  settings: spaces.settings,
                  createdAt: spaces.createdAt,
                })
                .from(spaces)
                .where(eq(spaces.id, ctx.principal.spaceId))
                .limit(1),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Space lookup failed",
          });
        }
        const row = result.value[0];
        if (row === undefined) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Space not found",
          });
        }
        return {
          id: row.id,
          ownerId: row.ownerId,
          name: row.name,
          inboxSlug: row.inboxSlug,
          inboxSlugRotatedAt: row.inboxSlugRotatedAt?.toISOString() ?? null,
          plan: row.plan,
          settings: parseSpaceSettings(row.settings),
          createdAt: row.createdAt.toISOString(),
        };
      }),

    rotateInboxSlug: scopedProcedure("space:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/space/rotate-inbox-slug" },
        mcp: {
          tool: "space_rotate_inbox_slug",
          title: "Rotate Space inbox slug",
          description:
            "Generates a new inbox.almetia.com slug for the caller's Space and invalidates the previous address.",
          readOnly: false,
        },
        scope: "space:write",
        lapsedAccess: "block",
        inputSchema: EmptyInputSchema,
      })
      .input(EmptyInputSchema.optional())
      .mutation(async ({ ctx }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(async () => {
              const raw = await tx.execute(sql`
                  select
                    id::text as id,
                    inbox_slug,
                    to_char(
                      inbox_slug_rotated_at at time zone 'UTC',
                      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
                    ) as inbox_slug_rotated_at
                  from public.rotate_space_inbox_slug()
                `);
              return z.array(RotatedInboxRowSchema).parse(Array.from(raw));
            }),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Space inbox slug rotation failed",
          });
        }
        const row = result.value[0];
        if (row === undefined) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Space not found",
          });
        }
        return {
          id: row.id,
          inboxSlug: row.inbox_slug,
          inboxSlugRotatedAt: row.inbox_slug_rotated_at,
        };
      }),

    listTokens: scopedProcedure("space:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "GET", path: "/space/tokens" },
        mcp: {
          tool: "space_list_tokens",
          access: "hidden",
          title: "List Personal Access Tokens",
          description:
            "Lists Personal Access Token metadata for the active Space.",
          readOnly: true,
        },
        scope: "space:write",
        lapsedAccess: "allow",
        inputSchema: EmptyInputSchema,
      })
      .input(EmptyInputSchema.optional())
      .query(async ({ ctx }) => {
        requireInteractiveSession(ctx.principal.kind);
        const rows = await ctx.spaceDb.client<ApiTokenDbRow[]>`
          select id, name, scopes, expires_at, revoked_at, last_used_at, created_at
          from private.api_tokens
          where space_id = ${ctx.principal.spaceId}
          order by created_at desc
          limit 50
        `;
        return { tokens: rows.map(serializeApiTokenRow) };
      }),

    createToken: scopedProcedure("space:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/space/tokens" },
        mcp: {
          tool: "space_create_token",
          title: "Create Personal Access Token",
          description:
            "Creates a scoped alm_pat_ Personal Access Token and returns the raw secret once.",
          readOnly: false,
        },
        scope: "space:write",
        lapsedAccess: "block",
        inputSchema: CreateApiTokenInputSchema,
      })
      .input(CreateApiTokenInputSchema)
      .mutation(async ({ ctx, input }) => {
        requireInteractiveSession(ctx.principal.kind);
        const dedupedScopes = Array.from(new Set(input.scopes));
        const rawToken = `alm_pat_${randomBytes(24).toString("hex")}`;
        const tokenHash = sha256Hex(rawToken);
        const expiresAtIso =
          input.expiresInDays != null
            ? new Date(
                Date.now() + input.expiresInDays * 86_400_000,
              ).toISOString()
            : null;
        const rows = await ctx.spaceDb.client<ApiTokenDbRow[]>`
          insert into private.api_tokens (space_id, name, token_hash, scopes, expires_at)
          values (${ctx.principal.spaceId}, ${input.name}, ${tokenHash}, ${dedupedScopes}, ${expiresAtIso}::timestamptz)
          returning id, name, scopes, expires_at, revoked_at, last_used_at, created_at
        `;
        const row = rows[0];
        if (row === undefined) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Token creation failed",
          });
        }
        return {
          token: serializeApiTokenRow(row),
          rawToken,
        };
      }),

    revokeToken: scopedProcedure("space:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/space/tokens/revoke" },
        mcp: {
          tool: "space_revoke_token",
          title: "Revoke Personal Access Token",
          description:
            "Immediately revokes a Personal Access Token belonging to the active Space.",
          readOnly: false,
        },
        scope: "space:write",
        lapsedAccess: "allow",
        inputSchema: RevokeApiTokenInputSchema,
      })
      .input(RevokeApiTokenInputSchema)
      .mutation(async ({ ctx, input }) => {
        requireInteractiveSession(ctx.principal.kind);
        const rows = await ctx.spaceDb.client<
          { id: string; revoked_at: PgTimestamp }[]
        >`
          update private.api_tokens
             set revoked_at = now()
           where id = ${input.tokenId}
             and space_id = ${ctx.principal.spaceId}
             and revoked_at is null
          returning id, revoked_at
        `;
        const row = rows[0];
        if (row === undefined) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Token not found or already revoked",
          });
        }
        return {
          id: row.id,
          revokedAt: toIsoTimestamp(row.revoked_at),
        };
      }),

    updateSettings: scopedProcedure("space:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "PATCH", path: "/space/settings" },
        mcp: {
          tool: "space_update_settings",
          title: "Update Space settings",
          description:
            "Atomically merges whitelisted Space settings such as onboarding checklist dismissal, daily recall limit, or timezone.",
          readOnly: false,
        },
        scope: "space:write",
        lapsedAccess: "block",
        inputSchema: SpaceSettingsUpdateInputSchema,
      })
      .input(SpaceSettingsUpdateInputSchema)
      .mutation(async ({ ctx, input }) => {
        const updated = await withSpaceTransaction(
          ctx.spaceDb,
          sessionClaimsForPrincipal(ctx.principal),
          (tx) =>
            updateSpaceSettings(
              tx,
              ctx.principal.spaceId,
              input,
              (ctx.nowMs ?? Date.now)(),
            ),
        );
        if (updated === null) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Space not found",
          });
        }
        return { settings: updated };
      }),

    delete: scopedProcedure("space:write")
      .use(({ ctx, next }) => {
        requireInteractiveSession(ctx.principal.kind);
        return next({ ctx });
      })
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "DELETE", path: "/space" },
        mcp: {
          tool: "space_delete",
          title: "Delete Space and account",
          description:
            "Permanently deletes the owner's Space, cancels any active Stripe plan first, and cascades all tenant records.",
          readOnly: false,
          destructive: true,
        },
        scope: "space:write",
        lapsedAccess: "allow",
        inputSchema: SpaceDeleteInputSchema,
      })
      .input(SpaceDeleteInputSchema)
      .mutation(async ({ ctx, input }) => {
        const outcome = await deleteOwnerSpace(
          ctx.spaceDb,
          ctx.principal,
          input,
          ctx.spaceDeleteDeps,
        );
        switch (outcome.kind) {
          case "ok":
            return outcome.value;
          case "bad_request":
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: outcome.message,
            });
          case "forbidden":
            throw new TRPCError({
              code: "FORBIDDEN",
              message: outcome.message,
            });
          case "not_found":
            throw new TRPCError({
              code: "NOT_FOUND",
              message: outcome.message,
            });
          case "upstream_error":
            throw new TRPCError({
              code:
                outcome.status === 503 ? "SERVICE_UNAVAILABLE" : "BAD_GATEWAY",
              message: outcome.message,
            });
          default: {
            const exhaustive: never = outcome;
            return exhaustive;
          }
        }
      }),
  }),

  export: createTRPCRouter({
    create: scopedProcedure("space:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/export" },
        mcp: {
          tool: "export_create",
          access: "session",
          title: "Export Space or Project",
          description:
            "Exports the active Space or a single Project as a formatVersion 1 manifest and deterministic Markdown files.",
          readOnly: false,
        },
        scope: "space:read",
        lapsedAccess: "allow",
        inputSchema: ExportCreateInputSchema,
      })
      .input(ExportCreateInputSchema.default({}))
      .mutation(async ({ ctx, input }) => {
        const outcome = await withSpaceTransaction(
          ctx.spaceDb,
          sessionClaimsForPrincipal(ctx.principal),
          (tx) => createSpaceExport(tx, ctx.principal.spaceId, input),
          { isolationLevel: "repeatable read", accessMode: "read only" },
        );
        switch (outcome.kind) {
          case "ok": {
            const withDownloads = await attachExportMediaDownloads(
              outcome.value,
              ctx.principal.spaceId,
              ctx.mediaDeps,
            );
            if (withDownloads.kind === "upstream_error") {
              throw new TRPCError({
                code:
                  withDownloads.status === 503
                    ? "SERVICE_UNAVAILABLE"
                    : "BAD_GATEWAY",
                message: withDownloads.message,
              });
            }
            if (ctx.principal.grantId === undefined) {
              await recordFirstExportOnboardingFlag(
                ctx.spaceDb.db,
                ctx.principal.spaceId,
                withDownloads.value.manifest.exportedAt,
              );
            }
            return withDownloads.value;
          }
          case "not_found":
            throw new TRPCError({
              code: "NOT_FOUND",
              message: outcome.message,
            });
          default: {
            const exhaustive: never = outcome;
            return exhaustive;
          }
        }
      }),

    restore: scopedProcedure("space:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/export/restore" },
        mcp: {
          tool: "export_restore",
          title: "Restore Space export",
          description:
            "Atomically restores a formatVersion 1 export manifest into the caller's Space preserving exact UUIDs and rebuilding search chunks.",
          readOnly: false,
        },
        scope: "space:write",
        lapsedAccess: "block",
        inputSchema: ExportRestoreInputSchema,
      })
      .input(ExportRestoreInputSchema)
      .mutation(async ({ ctx, input }) => {
        const outcome = await restoreSpaceExport(
          ctx.spaceDb,
          ctx.principal,
          input,
        );
        switch (outcome.kind) {
          case "ok":
            return outcome.value;
          case "bad_request":
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: outcome.message,
            });
          case "conflict":
            throw new TRPCError({
              code: "CONFLICT",
              message: outcome.message,
            });
          default: {
            const exhaustive: never = outcome;
            return exhaustive;
          }
        }
      }),
  }),

  grants: createTRPCRouter({
    list: scopedProcedure("space:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "GET", path: "/grants" },
        mcp: {
          tool: "grants_list",
          access: "hidden",
          title: "List Agent Grants",
          description:
            "List connections, their library scope and effective permissions.",
          readOnly: true,
        },
        scope: "space:read",
        lapsedAccess: "allow",
        inputSchema: EmptyInputSchema,
      })
      .input(EmptyInputSchema)
      .query(async ({ ctx }) => ({
        grants: await listAgentGrants(ctx.spaceDb, ctx.principal),
      })),

    preview: scopedProcedure("space:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "GET", path: "/grants/preview" },
        mcp: {
          tool: "grants_preview",
          access: "hidden",
          title: "Preview Agent Grant",
          description:
            "Preview content counts and source access for this connection.",
          readOnly: true,
        },
        scope: "space:read",
        lapsedAccess: "allow",
        inputSchema: AgentGrantPreviewInputSchema,
      })
      .input(AgentGrantPreviewInputSchema)
      .query(async ({ ctx, input }) =>
        previewAgentGrant(ctx.spaceDb, ctx.principal, input),
      ),

    create: scopedProcedure("space:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/grants" },
        mcp: {
          tool: "grants_create",
          access: "hidden",
          title: "Create Agent Grant",
          description:
            "Bind library scope and permitted actions to a personal access token.",
          readOnly: false,
        },
        scope: "space:write",
        lapsedAccess: "block",
        inputSchema: AgentGrantCreateInputSchema,
      })
      .input(AgentGrantCreateInputSchema)
      .mutation(async ({ ctx, input }) =>
        createAgentGrant(ctx.spaceDb, ctx.principal, input),
      ),

    update: scopedProcedure("space:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "PATCH", path: "/grants" },
        mcp: {
          tool: "grants_update",
          access: "hidden",
          title: "Update Agent Grant",
          description: "Update the label, expiry or rights of a connection.",
          readOnly: false,
        },
        scope: "space:write",
        lapsedAccess: "block",
        inputSchema: AgentGrantUpdateInputSchema,
      })
      .input(AgentGrantUpdateInputSchema)
      .mutation(async ({ ctx, input }) =>
        updateAgentGrant(ctx.spaceDb, ctx.principal, input),
      ),

    revoke: scopedProcedure("space:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/grants/revoke" },
        mcp: {
          tool: "grants_revoke",
          access: "hidden",
          title: "Revoke Agent Grant",
          description: "Revoke an Agent Grant immediately.",
          readOnly: false,
        },
        scope: "space:write",
        lapsedAccess: "allow",
        inputSchema: AgentGrantIdInputSchema,
      })
      .input(AgentGrantIdInputSchema)
      .mutation(async ({ ctx, input }) =>
        revokeAgentGrant(ctx.spaceDb, ctx.principal, input.id),
      ),

    events: scopedProcedure("space:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "GET", path: "/grants/events" },
        mcp: {
          tool: "grants_events",
          access: "hidden",
          title: "List Agent Grant events",
          description:
            "List the recent call and write audit events for an Agent Grant.",
          readOnly: true,
        },
        scope: "space:read",
        lapsedAccess: "allow",
        inputSchema: AgentGrantEventsInputSchema,
      })
      .input(AgentGrantEventsInputSchema)
      .query(async ({ ctx, input }) => ({
        events: await listAgentGrantEvents(ctx.spaceDb, ctx.principal, input),
      })),

    inspectOAuthClient: scopedProcedure("space:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "GET", path: "/grants/oauth-client" },
        mcp: {
          tool: "grants_inspect_oauth_client",
          access: "hidden",
          title: "Inspect OAuth client",
          description:
            "Verify the OAuth client and its registered callback before consent.",
          readOnly: true,
        },
        scope: "space:read",
        lapsedAccess: "allow",
        inputSchema: InspectOAuthClientInputSchema,
      })
      .input(InspectOAuthClientInputSchema)
      .query(async ({ ctx, input }) =>
        inspectOAuthClient(ctx.spaceDb, ctx.principal, input),
      ),

    authorizeOAuthClient: scopedProcedure("space:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/grants/oauth-client/authorize" },
        mcp: {
          tool: "grants_authorize_oauth_client",
          access: "hidden",
          title: "Authorize OAuth client",
          description:
            "Create an Agent Grant and issue an OAuth authorization code.",
          readOnly: false,
        },
        scope: "space:write",
        lapsedAccess: "block",
        inputSchema: AuthorizeOAuthClientInputSchema,
      })
      .input(AuthorizeOAuthClientInputSchema)
      .mutation(async ({ ctx, input }) =>
        authorizeOAuthClient(
          ctx.spaceDb,
          ctx.principal,
          input,
          ctx.oauthResource ?? "http://localhost:3602/mcp",
          ctx.nowMs,
        ),
      ),
  }),

  billing: createTRPCRouter({
    status: scopedProcedure("space:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "GET", path: "/billing/status" },
        mcp: {
          tool: "billing_status",
          title: "Get Space billing status",
          description:
            "Returns the active Space plan, trial window, Stripe subscription state, and upgrade options.",
          readOnly: true,
        },
        scope: "space:read",
        lapsedAccess: "allow",
        inputSchema: EmptyInputSchema,
      })
      .input(EmptyInputSchema.optional())
      .query(async ({ ctx }) => {
        const status = await withSpaceTransaction(
          ctx.spaceDb,
          sessionClaimsForPrincipal(ctx.principal),
          (tx) =>
            getSpaceBillingStatus(
              tx,
              ctx.principal.spaceId,
              (ctx.nowMs ?? Date.now)(),
            ),
        );
        if (status === null) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Space not found",
          });
        }
        return status;
      }),

    createCheckoutSession: scopedProcedure("space:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/billing/checkout" },
        mcp: {
          tool: "billing_create_checkout_session",
          title: "Create Stripe Checkout session",
          description:
            "Creates a monthly or annual Stripe Checkout session to upgrade a trial or lapsed Space.",
          readOnly: false,
        },
        scope: "space:write",
        lapsedAccess: "allow",
        inputSchema: BillingCheckoutInputSchema,
      })
      .input(BillingCheckoutInputSchema)
      .mutation(async ({ ctx, input }) => {
        requireInteractiveSession(ctx.principal.kind);
        const outcome = await createCheckoutSession(
          ctx.spaceDb,
          ctx.principal,
          input,
          ctx.billingDeps,
        );
        switch (outcome.kind) {
          case "ok":
            return outcome.value;
          case "bad_request":
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: outcome.message,
            });
          case "not_found":
            throw new TRPCError({
              code: "NOT_FOUND",
              message: outcome.message,
            });
          case "conflict":
            throw new TRPCError({
              code: "CONFLICT",
              message: outcome.message,
            });
          case "unavailable":
            throw new TRPCError({
              code: "SERVICE_UNAVAILABLE",
              message: outcome.message,
            });
          case "upstream_error":
            throw new TRPCError({
              code: "BAD_GATEWAY",
              message: outcome.message,
            });
          default: {
            const exhaustive: never = outcome;
            return exhaustive;
          }
        }
      }),

    createPortalSession: scopedProcedure("space:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/billing/portal" },
        mcp: {
          tool: "billing_create_portal_session",
          title: "Create Stripe Billing Portal session",
          description:
            "Creates a Stripe Billing Portal session for managing payment methods or canceling a subscription.",
          readOnly: false,
        },
        scope: "space:write",
        lapsedAccess: "allow",
        inputSchema: BillingPortalInputSchema,
      })
      .input(BillingPortalInputSchema.default({}))
      .mutation(async ({ ctx, input }) => {
        requireInteractiveSession(ctx.principal.kind);
        const outcome = await createPortalSession(
          ctx.spaceDb,
          ctx.principal,
          input,
          ctx.billingDeps,
        );
        switch (outcome.kind) {
          case "ok":
            return outcome.value;
          case "bad_request":
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: outcome.message,
            });
          case "not_found":
            throw new TRPCError({
              code: "NOT_FOUND",
              message: outcome.message,
            });
          case "conflict":
            throw new TRPCError({
              code: "CONFLICT",
              message: outcome.message,
            });
          case "unavailable":
            throw new TRPCError({
              code: "SERVICE_UNAVAILABLE",
              message: outcome.message,
            });
          case "upstream_error":
            throw new TRPCError({
              code: "BAD_GATEWAY",
              message: outcome.message,
            });
          default: {
            const exhaustive: never = outcome;
            return exhaustive;
          }
        }
      }),
  }),

  metrics: createTRPCRouter({
    weeklyLoop: scopedProcedure("space:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "GET", path: "/metrics/weekly-loop" },
        mcp: {
          tool: "metrics_weekly_loop",
          title: "Get weekly reading loop metrics",
          description:
            "Derives D16 weekly reading, highlighting, and review counts plus onboarding status strictly from Space data.",
          readOnly: true,
        },
        scope: "space:read",
        lapsedAccess: "allow",
        inputSchema: WeeklyLoopInputSchema,
      })
      .input(WeeklyLoopInputSchema.default({ windowDays: 7 }))
      .query(async ({ ctx, input }) => {
        const metrics = await withSpaceTransaction(
          ctx.spaceDb,
          sessionClaimsForPrincipal(ctx.principal),
          (tx) =>
            getWeeklyLoopMetrics(
              tx,
              ctx.principal.spaceId,
              input,
              (ctx.nowMs ?? Date.now)(),
            ),
        );
        if (metrics === null) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Space not found",
          });
        }
        return metrics;
      }),
  }),

  documents: createTRPCRouter({
    list: scopedProcedure("documents:read")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "documents:read",
          projectTarget: "rls",
        },
        rest: { method: "GET", path: "/documents" },
        mcp: {
          tool: "documents_list",
          title: "List Documents",
          description:
            "Lists Documents in the active Space, newest update first, filtered by readingStatus, brainStatus, kind, and optional canonical url lookup. Set excludeDiscarded to drop discarded Documents. Pass nextCursor back as cursor to read the next page.",
          readOnly: true,
        },
        scope: "documents:read",
        lapsedAccess: "allow",
        inputSchema: ListDocumentsInputSchema,
      })
      .input(ListDocumentsInputSchema.default({ limit: 25 }))
      .query(async ({ ctx, input }) => {
        const decodedCursor =
          input.cursor !== undefined
            ? decodeDocumentListCursor(input.cursor)
            : null;
        if (input.cursor !== undefined && decodedCursor === null) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Invalid Document list cursor",
          });
        }
        const canonicalLookupUrl =
          input.url !== undefined ? tryCanonicalizeUrl(input.url) : null;
        if (input.url !== undefined && canonicalLookupUrl === null) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Invalid URL",
          });
        }
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(async () => {
              const conditions = [
                eq(documents.spaceId, ctx.principal.spaceId),
                isNull(documents.deletedAt),
              ];
              if (canonicalLookupUrl !== null) {
                const matched = await findDocumentByCanonicalUrl(
                  tx,
                  ctx.principal.spaceId,
                  canonicalLookupUrl,
                );
                if (matched === undefined) {
                  return [];
                }
                conditions.push(eq(documents.id, matched.id));
              }
              if (input.readingStatus !== undefined) {
                conditions.push(
                  eq(documents.readingStatus, input.readingStatus),
                );
              }
              if (input.brainStatus !== undefined) {
                conditions.push(eq(documents.brainStatus, input.brainStatus));
              }
              if (input.kind !== undefined) {
                conditions.push(eq(documents.kind, input.kind));
              }
              if (input.excludeDiscarded === true) {
                conditions.push(ne(documents.readingStatus, "discarded"));
              }
              if (decodedCursor !== null) {
                conditions.push(
                  sql`(${documents.updatedAt}, ${documents.id}) < (${decodedCursor.updatedAt}::timestamptz, ${decodedCursor.id}::uuid)`,
                );
              }
              return tx
                .select({
                  id: documents.id,
                  spaceId: documents.spaceId,
                  kind: documents.kind,
                  title: documents.title,
                  author: documents.author,
                  canonicalUrl: documents.canonicalUrl,
                  readingStatus: documents.readingStatus,
                  brainStatus: documents.brainStatus,
                  fetchStatus: documents.fetchStatus,
                  fetchError: documents.fetchError,
                  fetchAttempts: documents.fetchAttempts,
                  readingProgress: documents.readingProgress,
                  syncSeq: documents.syncSeq,
                  createdAt: documents.createdAt,
                  updatedAt: documents.updatedAt,
                  cursorUpdatedAt: sql<string>`to_char(${documents.updatedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
                })
                .from(documents)
                .where(and(...conditions))
                .orderBy(desc(documents.updatedAt), desc(documents.id))
                .limit(input.limit + 1);
            }),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Document query failed",
          });
        }
        const page = result.value.slice(0, input.limit);
        const lastRow = page.at(-1);
        return {
          documents: page.map(({ cursorUpdatedAt: _cursor, ...row }) => ({
            ...row,
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
          })),
          nextCursor:
            result.value.length > input.limit && lastRow !== undefined
              ? encodeDocumentListCursor({
                  updatedAt: lastRow.cursorUpdatedAt,
                  id: lastRow.id,
                })
              : null,
        };
      }),

    get: scopedProcedure("documents:read")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "documents:read",
          projectTarget: "rls",
        },
        rest: { method: "GET", path: "/documents/detail" },
        mcp: {
          tool: "documents_get",
          title: "Get Document with Snapshot and Highlights",
          description:
            "Returns one Document, its latest cached Markdown Snapshot, and its Highlights.",
          readOnly: true,
        },
        scope: "documents:read",
        lapsedAccess: "allow",
        inputSchema: DocumentIdInputSchema,
      })
      .input(DocumentIdInputSchema)
      .query(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(async () => {
              const docRows = await tx
                .select()
                .from(documents)
                .where(
                  and(
                    eq(documents.spaceId, ctx.principal.spaceId),
                    eq(documents.id, input.documentId),
                    isNull(documents.deletedAt),
                  ),
                )
                .limit(1);
              const doc = docRows[0];
              if (doc === undefined) return null;

              const allowedScopes = new Set(
                effectivePrincipalScopes(ctx.principal),
              );
              const sourceTextRedacted = !allowedScopes.has("source:read");
              const snapRows = sourceTextRedacted
                ? []
                : await tx
                    .select({
                      id: documentSnapshots.id,
                      markdownContent: documentSnapshots.markdownContent,
                      sanitizedHtml: documentSnapshots.sanitizedHtml,
                      contentHash: documentSnapshots.contentHash,
                      extractedWith: documentSnapshots.extractedWith,
                      syncSeq: documentSnapshots.syncSeq,
                      syncXid: documentSnapshots.syncXid,
                      capturedAt: documentSnapshots.capturedAt,
                    })
                    .from(documentSnapshots)
                    .where(
                      and(
                        eq(documentSnapshots.spaceId, ctx.principal.spaceId),
                        eq(documentSnapshots.documentId, doc.id),
                        isNull(documentSnapshots.deletedAt),
                      ),
                    )
                    .orderBy(
                      desc(documentSnapshots.capturedAt),
                      desc(documentSnapshots.syncSeq),
                      desc(documentSnapshots.id),
                    )
                    .limit(1);

              const hlRows = !allowedScopes.has("highlights:read")
                ? []
                : await tx
                    .select({
                      id: highlights.id,
                      text: highlights.text,
                      note: highlights.note,
                      color: highlights.color,
                      locationStart: highlights.locationStart,
                      isFavorite: highlights.isFavorite,
                      createdAt: highlights.createdAt,
                    })
                    .from(highlights)
                    .where(
                      and(
                        eq(highlights.spaceId, ctx.principal.spaceId),
                        eq(highlights.documentId, doc.id),
                        isNull(highlights.deletedAt),
                      ),
                    )
                    .orderBy(desc(highlights.createdAt));

              const canReadProjects = allowedScopes.has("projects:read");
              let assignedProjects:
                | {
                    readonly id: string;
                    readonly name: string;
                    readonly status: "active" | "archived";
                  }[]
                | undefined;
              if (canReadProjects) {
                const projectRows = await tx
                  .select({
                    id: projects.id,
                    name: projects.name,
                    status: projects.status,
                  })
                  .from(projectItems)
                  .innerJoin(
                    projects,
                    and(
                      eq(projects.id, projectItems.projectId),
                      eq(projects.spaceId, projectItems.spaceId),
                      isNull(projects.deletedAt),
                    ),
                  )
                  .where(
                    and(
                      eq(projectItems.spaceId, ctx.principal.spaceId),
                      eq(projectItems.documentId, doc.id),
                      isNull(projectItems.deletedAt),
                    ),
                  )
                  .orderBy(desc(projects.updatedAt));

                const assignedProjectsById = new Map<
                  string,
                  {
                    readonly id: string;
                    readonly name: string;
                    readonly status: "active" | "archived";
                  }
                >();
                for (const row of projectRows) {
                  if (!assignedProjectsById.has(row.id)) {
                    assignedProjectsById.set(row.id, {
                      id: row.id,
                      name: row.name,
                      status: row.status === "archived" ? "archived" : "active",
                    });
                  }
                }
                assignedProjects = Array.from(assignedProjectsById.values());
              }

              const citations = await resolveVisibleCitations(
                tx,
                ctx.principal.spaceId,
                {
                  documentIds: [doc.id],
                  highlightIds: hlRows.map((h) => h.id),
                },
                { allowedScopes },
              );
              const latestSnap = snapRows[0] ?? null;
              const citation =
                citations.documents.get(doc.id) ??
                buildDocumentCitation(
                  { documentId: doc.id, projectIds: [] },
                  citations.visibleProjectIds,
                );
              return {
                document: {
                  id: doc.id,
                  spaceId: doc.spaceId,
                  kind: doc.kind,
                  title: doc.title,
                  author: doc.author,
                  canonicalUrl: doc.canonicalUrl,
                  syncSeq: doc.syncSeq,
                  readingStatus: doc.readingStatus,
                  brainStatus: doc.brainStatus,
                  fetchStatus: doc.fetchStatus,
                  fetchError: doc.fetchError,
                  fetchAttempts: doc.fetchAttempts,
                  readingProgress: doc.readingProgress,
                  readingProgressUnit: readReadingProgressUnitFromMetadata(
                    doc.metadata,
                  ),
                  aiSummary: sourceTextRedacted ? null : doc.aiSummary,
                  metadata: (() => {
                    if (
                      ctx.principal.grantId !== undefined ||
                      sourceTextRedacted
                    )
                      return {};
                    const parsedMeta = z
                      .record(z.string(), z.unknown())
                      .safeParse(doc.metadata);
                    return parsedMeta.success ? parsedMeta.data : {};
                  })(),
                  createdAt: doc.createdAt.toISOString(),
                  updatedAt: doc.updatedAt.toISOString(),
                },
                citation,
                appUrl: citations.appUrl(citation, ctx.portalBaseUrl),
                sourceTextRedacted,
                snapshot:
                  latestSnap === null
                    ? null
                    : {
                        id: latestSnap.id,
                        markdownContent: latestSnap.markdownContent,
                        sanitizedHtml: latestSnap.sanitizedHtml,
                        contentHash: latestSnap.contentHash,
                        extractedWith: latestSnap.extractedWith,
                        syncSeq: latestSnap.syncSeq,
                        syncXid: latestSnap.syncXid,
                        capturedAt: latestSnap.capturedAt.toISOString(),
                      },
                highlights: hlRows.map((h) => {
                  const source = citeHighlight(
                    citations,
                    h.id,
                    ctx.portalBaseUrl,
                  );
                  return {
                    id: h.id,
                    text: h.text,
                    note: h.note,
                    color: h.color,
                    locationStart: h.locationStart,
                    anchor: source.citation.anchor,
                    isFavorite: h.isFavorite,
                    createdAt: h.createdAt.toISOString(),
                    ...source,
                  };
                }),
                ...(assignedProjects !== undefined
                  ? {
                      projectIds: assignedProjects.map((row) => row.id),
                      projects: assignedProjects,
                    }
                  : {}),
              };
            }),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Document lookup failed",
          });
        }
        if (result.value === null) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Document not found",
          });
        }

        const nowMs = (ctx.nowMs ?? Date.now)();
        const snap = result.value.snapshot;
        const canEnqueueBackfill =
          ctx.principal.grantId === undefined &&
          principalHasScope(ctx.principal, "documents:write") &&
          isSpaceEntitled(
            {
              plan: ctx.principal.plan,
              trialEndsAt: ctx.principal.trialEndsAt,
            },
            nowMs,
          ) &&
          snap !== null &&
          countExternalMediaCandidates({
            documentKind: result.value.document.kind,
            documentMetadata: result.value.document.metadata,
            markdownContent: snap.markdownContent,
            sanitizedHtml: snap.sanitizedHtml,
            canonicalUrl: result.value.document.canonicalUrl,
          }) > 0;

        if (canEnqueueBackfill && snap !== null) {
          const existingRehost = parseMediaRehostState(
            result.value.document.metadata,
          );
          const skipClaim =
            existingRehost !== null &&
            existingRehost.snapshotId === snap.id &&
            (existingRehost.status === "done" ||
              (existingRehost.status === "partial" &&
                existingRehost.retryCount >= MAX_REHOST_ATTEMPTS) ||
              ((existingRehost.status === "running" ||
                (existingRehost.status === "queued" &&
                  existingRehost.dispatchConfirmed)) &&
                Date.parse(existingRehost.leaseExpiresAt) > nowMs));

          if (!skipClaim) {
            try {
              const claim = await claimSnapshotMediaRehost(ctx.spaceDb, {
                spaceId: ctx.principal.spaceId,
                documentId: result.value.document.id,
                snapshotId: snap.id,
                nowMs: ctx.nowMs,
              });
              if (claim.claimed) {
                const dispatched = await dispatchJobResult(
                  ctx.jobTransport,
                  "document.rehost_media",
                  {
                    spaceId: ctx.principal.spaceId,
                    documentId: result.value.document.id,
                    snapshotId: snap.id,
                    claimToken: claim.claimToken,
                  },
                  { retryNonce: claim.claimToken },
                );
                if (dispatched.ok) {
                  await markSnapshotMediaRehostDispatched(ctx.spaceDb, {
                    spaceId: ctx.principal.spaceId,
                    documentId: result.value.document.id,
                    claimToken: claim.claimToken,
                  });
                }
              }
            } catch (err) {
              logError("documents.get.media_rehost_enqueue_failed", {
                spaceId: ctx.principal.spaceId,
                documentId: result.value.document.id,
                snapshotId: snap.id,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }

        return result.value;
      }),

    saveUrl: scopedProcedure({ anyOf: ["documents:write", "capture:write"] })
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "capture:write",
          projectTarget: "input_project_id",
        },
        rest: { method: "POST", path: "/documents/save-url" },
        mcp: {
          tool: "documents_save_url",
          inputSchema: SaveUrlInputSchema.extend({
            readingStatus: z.enum(["inbox", "later"]).default("inbox"),
          }),
          title: "Save URL for background caching",
          description:
            "Saves a link for background caching. For agent saves, check webCopyStatus with captures_get before reading the copy.",
          readOnly: false,
        },
        scope: { anyOf: ["documents:write", "capture:write"] },
        lapsedAccess: "block",
        inputSchema: SaveUrlInputSchema,
      })
      .input(SaveUrlInputSchema)
      .mutation(async ({ ctx, input }) => {
        const canonicalUrl = tryCanonicalizeUrl(input.url);
        if (canonicalUrl === null) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Invalid URL",
          });
        }

        if (ctx.principal.grantId !== undefined) {
          if (
            input.readingStatus !== "inbox" &&
            (input.projectId === undefined || input.readingStatus !== "later")
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                "Save unfiled links to Inbox. Archive a saved link separately.",
            });
          }
          const outcome = await submitAgentCapture(
            ctx.spaceDb,
            ctx.jobTransport,
            {
              ...ctx.principal,
              grantId: ctx.principal.grantId,
            },
            {
              provider: "web_clip",
              destinationProjectId: input.projectId ?? null,
              idempotencyKey: input.idempotencyKey,
              payload: {
                kind: "web_clip",
                url: canonicalUrl,
                title: input.title ?? null,
                readingStatus: input.readingStatus,
                tags: input.tags,
                requestedProjectId: input.projectId ?? null,
                fallbackToInbox: false,
              },
            },
            { portalBaseUrl: ctx.portalBaseUrl },
          );
          return unwrapAgentCaptureOutcome(outcome);
        }

        if (!principalHasScope(ctx.principal, "documents:write")) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Missing required scope: documents:write",
          });
        }

        if (
          input.projectId !== undefined &&
          !principalHasScope(ctx.principal, "projects:write")
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Missing required scope: projects:write",
          });
        }

        type SaveUrlOutcome =
          | {
              readonly kind: "created";
              readonly document: CanonicalUrlDocumentRow;
            }
          | {
              readonly kind: "existing_retried";
              readonly document: CanonicalUrlDocumentRow;
            }
          | {
              readonly kind: "existing_unchanged";
              readonly document: CanonicalUrlDocumentRow;
            };

        const actor = {
          userId: ctx.principal.userId,
          spaceId: ctx.principal.spaceId,
        };
        const capturePayload = {
          kind: "web_clip",
          url: canonicalUrl,
          title: input.title ?? null,
          readingStatus: input.readingStatus,
          tags: input.tags,
          requestedProjectId: input.projectId ?? null,
          fallbackToInbox: input.fallbackToInbox,
        };
        const recorded = await recordCaptureEvent(ctx.spaceDb, actor, {
          provider: "web_clip",
          idempotencyKey: input.idempotencyKey ?? "",
          destinationProjectId: input.projectId ?? null,
          fallbackToInbox: input.fallbackToInbox,
          payload: capturePayload,
        });
        if (recorded.kind === "payload_conflict") {
          throw new TRPCError({
            code: "CONFLICT",
            message: recorded.message,
          });
        }
        if (recorded.kind === "project_not_found") {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: recorded.message,
          });
        }

        let activeCapture = await reclaimExistingFailedCapture(
          ctx.spaceDb,
          actor,
          recorded,
        );

        if (activeCapture.kind === "existing") {
          if (
            activeCapture.event.state !== "discarded" &&
            activeCapture.event.resultDocumentId !== null &&
            (input.idempotencyKey !== undefined ||
              input.projectId === undefined)
          ) {
            let existingDoc: Awaited<
              ReturnType<typeof getCapturedDocumentById>
            >;
            try {
              existingDoc = await getCapturedDocumentById(
                ctx.spaceDb,
                actor,
                activeCapture.event.resultDocumentId,
              );
            } catch {
              throw new TRPCError({
                code: "INTERNAL_SERVER_ERROR",
                message: "Failed to load existing Document",
              });
            }
            if (existingDoc !== null) {
              return {
                document: existingDoc,
                jobQueued: false,
                deduplicated: true,
                captureEventId: activeCapture.event.id,
                resolvedToInbox: activeCapture.event.resolvedToInbox,
              };
            }
          }
          if (input.idempotencyKey !== undefined) {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                activeCapture.event.state === "discarded" ||
                activeCapture.event.resultDocumentId === null
                  ? `Capture Event is already ${activeCapture.event.state}`
                  : "Completed capture Document was deleted",
            });
          }
          const freshRecorded = await recordCaptureEvent(ctx.spaceDb, actor, {
            provider: "web_clip",
            idempotencyKey: `web_clip:${randomUUID()}`,
            destinationProjectId: input.projectId ?? null,
            fallbackToInbox: input.fallbackToInbox,
            payload: capturePayload,
          });
          if (freshRecorded.kind === "project_not_found") {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: freshRecorded.message,
            });
          }
          if (freshRecorded.kind !== "claimed") {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Failed to claim fresh Capture Event",
            });
          }
          activeCapture = freshRecorded;
        }

        const resolvedProjectId = activeCapture.destinationProjectId;
        const resolvedToInbox = activeCapture.resolvedToInbox;

        const resolveExisting = async (
          tx: AlmetiaDb,
          existing: CanonicalUrlDocumentRow,
        ): Promise<SaveUrlOutcome> => {
          if (
            existing.fetchStatus === "failed" &&
            existing.fetchError !== "blocked_target"
          ) {
            const resetDoc = await resetFailedDocumentToPending(
              tx,
              ctx.principal.spaceId,
              existing.id,
            );
            if (resetDoc !== undefined) {
              return { kind: "existing_retried", document: resetDoc };
            }
            const latestRows = await tx
              .select(CANONICAL_URL_DOCUMENT_FIELDS)
              .from(documents)
              .where(
                and(
                  eq(documents.spaceId, ctx.principal.spaceId),
                  eq(documents.id, existing.id),
                  isNull(documents.deletedAt),
                ),
              )
              .limit(1);
            return {
              kind: "existing_unchanged",
              document: latestRows[0] ?? existing,
            };
          }
          return { kind: "existing_unchanged", document: existing };
        };

        type SaveUrlLinked = {
          readonly outcome: SaveUrlOutcome;
          readonly effectiveResolvedToInbox: boolean;
        };
        type SaveUrlNotLinked =
          | { readonly kind: "project_not_found" }
          | { readonly kind: "save_failed" };

        const saveUrlTitle = {
          title: input.title ?? canonicalUrl,
          author: null,
        };
        const saveUrlTitleCandidates = await embedDocumentTitleCandidates(
          (texts) => embedBatchTexts(texts),
          [saveUrlTitle],
        );
        let fenced: Awaited<
          ReturnType<
            typeof runFencedCaptureLinkMutation<SaveUrlLinked, SaveUrlNotLinked>
          >
        >;
        try {
          fenced = await runFencedCaptureLinkMutation<
            SaveUrlLinked,
            SaveUrlNotLinked
          >(ctx.spaceDb, actor, {
            eventId: activeCapture.event.id,
            claimToken: activeCapture.claimToken,
            mutate: async (tx) => {
              let effectiveResolvedToInbox = resolvedToInbox;
              let activeProjectId: string | null = null;
              if (resolvedProjectId !== null) {
                const activeProject = await tx
                  .select({ id: projects.id })
                  .from(projects)
                  .where(
                    and(
                      eq(projects.spaceId, ctx.principal.spaceId),
                      eq(projects.id, resolvedProjectId),
                      isNull(projects.deletedAt),
                    ),
                  )
                  .limit(1)
                  .for("share");
                if (activeProject[0] !== undefined) {
                  activeProjectId = activeProject[0].id;
                } else if (input.fallbackToInbox) {
                  effectiveResolvedToInbox = true;
                } else {
                  return {
                    link: false,
                    value: { kind: "project_not_found" },
                  };
                }
              }

              const existingMatch = await findDocumentByCanonicalUrl(
                tx,
                ctx.principal.spaceId,
                canonicalUrl,
              );
              let saveOutcome: SaveUrlOutcome | undefined;
              if (existingMatch !== undefined) {
                saveOutcome = await resolveExisting(tx, existingMatch);
              } else {
                const ytParsed = parseYouTubeVideoUrl(canonicalUrl);
                const titleSource =
                  input.title !== undefined
                    ? TITLE_SOURCE_USER
                    : TITLE_SOURCE_URL_FALLBACK;
                const insertedRows = await tx
                  .insert(documents)
                  .values({
                    spaceId: ctx.principal.spaceId,
                    kind: ytParsed.kind === "youtube_video" ? "video" : "web",
                    title: saveUrlTitle.title,
                    titleEmbedding: titleEmbeddingFor(
                      saveUrlTitleCandidates,
                      saveUrlTitle,
                    ),
                    canonicalUrl,
                    readingStatus: input.readingStatus,
                    brainStatus: "none",
                    fetchStatus: "pending",
                    metadata: {
                      titleSource,
                      ...(ytParsed.kind === "youtube_video"
                        ? {
                            provider: "youtube",
                            videoId: ytParsed.videoId,
                            hasTranscript: false,
                          }
                        : {}),
                    },
                  })
                  .onConflictDoNothing()
                  .returning(CANONICAL_URL_DOCUMENT_FIELDS);
                if (insertedRows[0] !== undefined) {
                  saveOutcome = {
                    kind: "created",
                    document: insertedRows[0],
                  };
                } else {
                  const existingRows = await tx
                    .select(CANONICAL_URL_DOCUMENT_FIELDS)
                    .from(documents)
                    .where(
                      and(
                        eq(documents.spaceId, ctx.principal.spaceId),
                        eq(documents.canonicalUrl, canonicalUrl),
                        isNull(documents.deletedAt),
                      ),
                    )
                    .limit(1);
                  if (existingRows[0] !== undefined) {
                    saveOutcome = await resolveExisting(tx, existingRows[0]);
                  }
                }
              }
              if (saveOutcome === undefined) {
                return {
                  link: false,
                  value: { kind: "save_failed" },
                };
              }
              if (activeProjectId !== null) {
                const attached = await attachDocumentToProject(
                  tx,
                  ctx.principal.spaceId,
                  activeProjectId,
                  saveOutcome.document.id,
                );
                if (attached === "project_not_found") {
                  if (input.fallbackToInbox) {
                    effectiveResolvedToInbox = true;
                    activeProjectId = null;
                  } else {
                    return {
                      link: false,
                      rollback: true,
                      value: { kind: "project_not_found" },
                    };
                  }
                }
              }
              return {
                link: true,
                reconcileDocument: saveOutcome.kind === "existing_unchanged",
                resultDocumentId: saveOutcome.document.id,
                resolvedToInbox: effectiveResolvedToInbox,
                clearDestinationProject:
                  activeProjectId === null && resolvedProjectId !== null,
                value: {
                  outcome: saveOutcome,
                  effectiveResolvedToInbox,
                },
              };
            },
          });
        } catch {
          await transitionCaptureEvent(ctx.spaceDb, actor, {
            kind: "fail",
            eventId: activeCapture.event.id,
            claimToken: activeCapture.claimToken,
            errorCode: "save_url_failed",
            errorMessage: "Failed to save URL",
            resolvedToInbox,
          });
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Failed to save URL",
          });
        }

        if (fenced.kind === "fenced_out") {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Capture Event claim is no longer active",
          });
        }
        if (fenced.kind === "not_linked") {
          if (fenced.value.kind === "project_not_found") {
            await transitionCaptureEvent(ctx.spaceDb, actor, {
              kind: "fail",
              eventId: activeCapture.event.id,
              claimToken: activeCapture.claimToken,
              errorCode: "project_not_found",
              errorMessage: "Destination Project not found",
              resolvedToInbox: false,
            });
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Destination Project not found",
            });
          }
          await transitionCaptureEvent(ctx.spaceDb, actor, {
            kind: "fail",
            eventId: activeCapture.event.id,
            claimToken: activeCapture.claimToken,
            errorCode: "save_url_failed",
            errorMessage: "Failed to save URL",
            resolvedToInbox,
          });
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Failed to save URL",
          });
        }

        const outcome = fenced.value.outcome;
        const effectiveResolvedToInbox = fenced.value.effectiveResolvedToInbox;
        switch (outcome.kind) {
          case "created": {
            const dispatched = await Effect.runPromiseExit(
              dispatchJob(ctx.jobTransport, "document.cache_url", {
                spaceId: ctx.principal.spaceId,
                documentId: outcome.document.id,
              }),
            );
            if (Exit.isSuccess(dispatched)) {
              return {
                document: outcome.document,
                jobQueued: true,
                deduplicated: false,
                captureEventId: activeCapture.event.id,
                resolvedToInbox: effectiveResolvedToInbox,
              };
            }
            const dispatchError = formatDispatchFailure(dispatched);
            const failedDoc = await markDispatchFailed(
              ctx.spaceDb,
              ctx.principal,
              outcome.document,
              dispatchError,
            );
            await transitionCaptureEvent(ctx.spaceDb, actor, {
              kind: "fail",
              eventId: activeCapture.event.id,
              claimToken: activeCapture.claimToken,
              errorCode: "dispatch_failed",
              errorMessage: dispatchError,
              resolvedToInbox: effectiveResolvedToInbox,
            });
            return {
              document: failedDoc,
              jobQueued: false,
              deduplicated: false,
              captureEventId: activeCapture.event.id,
              resolvedToInbox: effectiveResolvedToInbox,
            };
          }
          case "existing_retried": {
            const dispatched = await dispatchRetryCacheJob(
              ctx.jobTransport,
              ctx.principal.spaceId,
              outcome.document.id,
              outcome.document.fetchAttempts,
            );
            if (dispatched.jobQueued) {
              return {
                document: outcome.document,
                jobQueued: true,
                deduplicated: true,
                captureEventId: activeCapture.event.id,
                resolvedToInbox: effectiveResolvedToInbox,
              };
            }
            const failedDoc = await markDispatchFailed(
              ctx.spaceDb,
              ctx.principal,
              outcome.document,
              dispatched.error,
            );
            await transitionCaptureEvent(ctx.spaceDb, actor, {
              kind: "fail",
              eventId: activeCapture.event.id,
              claimToken: activeCapture.claimToken,
              errorCode: "dispatch_failed",
              errorMessage: dispatched.error,
              resolvedToInbox: effectiveResolvedToInbox,
            });
            return {
              document: failedDoc,
              jobQueued: false,
              deduplicated: true,
              captureEventId: activeCapture.event.id,
              resolvedToInbox: effectiveResolvedToInbox,
            };
          }
          case "existing_unchanged":
            return {
              document: outcome.document,
              jobQueued: false,
              deduplicated: true,
              captureEventId: activeCapture.event.id,
              resolvedToInbox: effectiveResolvedToInbox,
            };
          default: {
            const unhandled: never = outcome;
            return unhandled;
          }
        }
      }),

    retryCache: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/documents/retry-cache" },
        mcp: {
          tool: "documents_retry_cache",
          access: "personal",
          title: "Retry Document background cache",
          description:
            "Resets a failed Document to pending and dispatches a new cache job with a fresh idempotency key unless blocked.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: DocumentIdInputSchema,
      })
      .input(DocumentIdInputSchema)
      .mutation(async ({ ctx, input }) => {
        type RetryOutcome =
          | { readonly kind: "not_found" }
          | { readonly kind: "missing_url" }
          | { readonly kind: "blocked_target" }
          | { readonly kind: "not_failed" }
          | {
              readonly kind: "reset";
              readonly document: CanonicalUrlDocumentRow;
              readonly reclaimedCaptures: readonly ReclaimedDocumentCapture[];
            };

        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise<RetryOutcome>(async () => {
              const updated = await resetFailedDocumentToPending(
                tx,
                ctx.principal.spaceId,
                input.documentId,
              );
              if (updated !== undefined) {
                const reclaimedCaptures =
                  await reclaimFailedCapturesForDocumentInTx(
                    tx,
                    ctx.principal.spaceId,
                    updated.id,
                  );
                return {
                  kind: "reset",
                  document: updated,
                  reclaimedCaptures,
                };
              }

              const rows = await tx
                .select({
                  id: documents.id,
                  canonicalUrl: documents.canonicalUrl,
                  fetchStatus: documents.fetchStatus,
                  fetchError: documents.fetchError,
                })
                .from(documents)
                .where(
                  and(
                    eq(documents.spaceId, ctx.principal.spaceId),
                    eq(documents.id, input.documentId),
                    isNull(documents.deletedAt),
                  ),
                )
                .limit(1);
              const doc = rows[0];
              if (doc === undefined) {
                return { kind: "not_found" };
              }
              if (
                doc.canonicalUrl === null ||
                doc.canonicalUrl.trim().length === 0
              ) {
                return { kind: "missing_url" };
              }
              if (doc.fetchError === "blocked_target") {
                return { kind: "blocked_target" };
              }
              return { kind: "not_failed" };
            }),
          ),
          layer,
        );

        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Failed to retry Document cache",
          });
        }

        const outcome = result.value;
        switch (outcome.kind) {
          case "not_found":
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Document not found",
            });
          case "missing_url":
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Document has no URL to cache",
            });
          case "blocked_target":
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Blocked targets cannot be retried",
            });
          case "not_failed":
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Only failed Documents can be retried",
            });
          case "reset": {
            const dispatched = await dispatchRetryCacheJob(
              ctx.jobTransport,
              ctx.principal.spaceId,
              outcome.document.id,
              outcome.document.fetchAttempts,
            );
            if (dispatched.jobQueued) {
              return {
                document: toRetryDocumentView(outcome.document),
                jobQueued: true,
                idempotencyKey: dispatched.idempotencyKey,
              };
            }
            const failedDoc = await markDispatchFailed(
              ctx.spaceDb,
              ctx.principal,
              outcome.document,
              dispatched.error,
            );
            const actor = {
              userId: ctx.principal.userId,
              spaceId: ctx.principal.spaceId,
            };
            for (const reclaimed of outcome.reclaimedCaptures) {
              await transitionCaptureEvent(ctx.spaceDb, actor, {
                kind: "fail",
                eventId: reclaimed.eventId,
                claimToken: reclaimed.claimToken,
                errorCode: "dispatch_failed",
                errorMessage: dispatched.error,
                resolvedToInbox: reclaimed.resolvedToInbox,
              });
            }
            return {
              document: toRetryDocumentView(failedDoc),
              jobQueued: false,
              idempotencyKey: null,
            };
          }
          default: {
            const unhandled: never = outcome;
            return unhandled;
          }
        }
      }),

    archive: scopedProcedure("documents:archive")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "documents:archive",
          projectTarget: "rls",
        },
        rest: { method: "POST", path: "/documents/archive" },
        mcp: {
          tool: "documents_archive",
          title: "Mark a Document as read",
          description:
            "Move a Document to Archive. Keep reading progress, Brain State and Recall Cards unchanged.",
          readOnly: false,
          idempotent: true,
        },
        scope: "documents:archive",
        lapsedAccess: "block",
        inputSchema: DocumentIdInputSchema,
      })
      .input(DocumentIdInputSchema)
      .mutation(({ ctx, input }) =>
        withSpaceTransaction(
          ctx.spaceDb,
          sessionClaimsForPrincipal(ctx.principal),
          async (tx) => {
            const { target, previous } = await lockReaderDocument(
              tx,
              ctx.principal.spaceId,
              input.documentId,
            );
            if (
              previous === undefined ||
              previous.readingStatus === "discarded"
            ) {
              throw new TRPCError({
                code: "NOT_FOUND",
                message: "Document not found",
              });
            }
            if (previous.readingStatus !== "archived") {
              const [updated] = await tx
                .update(documents)
                .set({ readingStatus: "archived" })
                .where(target)
                .returning({ id: documents.id });
              if (updated === undefined)
                throw new TRPCError({
                  code: "NOT_FOUND",
                  message: "Document not found",
                });
            }
            return {
              document: {
                id: input.documentId,
                readingStatus: "archived",
                brainStatus: previous.brainStatus,
              },
              recallCardsEnrolled: 0,
            };
          },
        ),
      ),

    triage: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "PATCH", path: "/documents/triage" },
        mcp: {
          tool: "documents_triage",
          inputSchema: TriageDocumentInputSchema.omit({
            brainStatus: true,
          }).extend({ readingStatus: z.enum(["inbox", "later", "archived"]) }),
          access: "session",
          title: "Change the reading queue",
          description:
            "Moves a Document between Inbox, Later and Archive. Supply baseSyncSeq to reject a stale change.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: TriageDocumentInputSchema,
      })
      .input(TriageDocumentInputSchema)
      .mutation(async ({ ctx, input }) => {
        if (
          input.readingStatus === undefined &&
          input.brainStatus === undefined
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Provide readingStatus or brainStatus",
          });
        }
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(async () => {
              const { target, previous } = await lockReaderDocument(
                tx,
                ctx.principal.spaceId,
                input.documentId,
              );
              if (previous === undefined) return null;
              const [updated] = await tx
                .update(documents)
                .set({
                  readingStatus: input.readingStatus,
                  brainStatus: input.brainStatus,
                })
                .where(
                  and(
                    target,
                    eq(
                      documents.syncSeq,
                      input.baseSyncSeq ?? previous.syncSeq,
                    ),
                  ),
                )
                .returning({
                  id: documents.id,
                  syncSeq: documents.syncSeq,
                  readingStatus: documents.readingStatus,
                  brainStatus: documents.brainStatus,
                });
              if (updated === undefined) return "conflict";
              if (input.baseSyncSeq === undefined) {
                return {
                  document: {
                    id: updated.id,
                    readingStatus: updated.readingStatus,
                    brainStatus: updated.brainStatus,
                  },
                  recallCardsEnrolled: 0,
                };
              }
              return {
                document: updated,
                previousReadingStatus: previous.readingStatus,
                recallCardsEnrolled: 0,
              };
            }),
          ),
          layer,
        );

        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Triage failed",
          });
        }
        if (result.value === null) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Document not found",
          });
        }
        if (result.value === "conflict") {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "This Document changed. Check its current state and try again.",
          });
        }
        return result.value;
      }),

    updateProgress: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "PATCH", path: "/documents/progress" },
        mcp: {
          tool: "documents_update_progress",
          access: "personal",
          title: "Update Document reading progress",
          description:
            "Persists the reader scroll progress fraction between 0 and 1 for one Document in the active Space.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: DocumentProgressUpdateInputSchema,
      })
      .input(DocumentProgressUpdateInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(async () => {
              const readingProgressUnit: ReadingProgressUnit =
                input.readingProgressUnit ?? "scroll";
              const { target, previous } = await lockReaderDocument(
                tx,
                ctx.principal.spaceId,
                input.documentId,
              );
              if (previous === undefined) return null;
              const updatedRows = await tx
                .update(documents)
                .set({
                  readingProgress: input.readingProgress,
                  metadata: sql`case when jsonb_typeof(${documents.metadata}) = 'object' then ${documents.metadata} else '{}'::jsonb end || jsonb_build_object('readingProgressUnit', ${readingProgressUnit}::text)`,
                  ...(input.readingProgress > 0
                    ? { lastReadAt: new Date() }
                    : {}),
                })
                .where(target)
                .returning({
                  id: documents.id,
                  readingProgress: documents.readingProgress,
                  metadata: documents.metadata,
                  syncSeq: documents.syncSeq,
                  syncXid: documents.syncXid,
                  updatedAt: documents.updatedAt,
                });
              const updated = updatedRows[0];
              if (updated === undefined) return null;
              return {
                document: {
                  id: updated.id,
                  readingProgress: updated.readingProgress,
                  readingProgressUnit: readReadingProgressUnitFromMetadata(
                    updated.metadata,
                  ),
                  previousSyncSeq: previous.syncSeq,
                  syncSeq: updated.syncSeq,
                  syncXid: updated.syncXid,
                  updatedAt: updated.updatedAt.toISOString(),
                },
              };
            }),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Reading progress update failed",
          });
        }
        if (result.value === null) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Document not found",
          });
        }
        return result.value;
      }),

    attachTranscript: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/documents/attach-transcript" },
        mcp: {
          tool: "documents_attach_transcript",
          access: "personal",
          title: "Attach transcript to a Document",
          description:
            "Sanitizes a user-supplied .vtt, .srt, or plain-text transcript up to 2 MB, appends a new Document Snapshot preserving existing Highlight anchors, and refreshes Document-level search chunks.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: AttachTranscriptInputSchema,
      })
      .input(AttachTranscriptInputSchema)
      .mutation(({ ctx, input }) =>
        attachDocumentTranscript(ctx.spaceDb, ctx.principal, input),
      ),

    delete: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "DELETE", path: "/documents" },
        mcp: {
          tool: "documents_delete",
          title: "Delete a Document and convert its Highlights",
          description:
            "Soft-deletes a Document and converts its active Highlights into verified Standalone Highlights while preserving notes and Recall Cards.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: DocumentIdInputSchema,
      })
      .input(DocumentIdInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              deleteDocumentConvertingHighlights(
                tx,
                ctx.principal.spaceId,
                input.documentId,
              ),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Document deletion failed",
          });
        }
        if (result.value === null) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Document not found",
          });
        }
        return result.value;
      }),

    rehostMedia: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/documents/rehost-media" },
        mcp: {
          tool: "documents_rehost_media",
          access: "personal",
          title: "Rehost remote images for a Document",
          description:
            "Claims and enqueues background server-side rehosting of remote images in a Document's latest active Snapshot into private Storage.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: DocumentRehostMediaInputSchema,
      })
      .input(DocumentRehostMediaInputSchema)
      .mutation(async ({ ctx, input }): Promise<DocumentRehostMediaResult> => {
        const loaded = await withSpaceTransaction(
          ctx.spaceDb,
          sessionClaimsForPrincipal(ctx.principal),
          async (tx) => {
            const docRows = await tx
              .select({
                id: documents.id,
                kind: documents.kind,
                canonicalUrl: documents.canonicalUrl,
                metadata: documents.metadata,
              })
              .from(documents)
              .where(
                and(
                  eq(documents.spaceId, ctx.principal.spaceId),
                  eq(documents.id, input.documentId),
                  isNull(documents.deletedAt),
                ),
              )
              .limit(1);
            const doc = docRows[0];
            if (doc === undefined) return null;

            const snapRows = await tx
              .select({
                id: documentSnapshots.id,
                markdownContent: documentSnapshots.markdownContent,
                sanitizedHtml: documentSnapshots.sanitizedHtml,
              })
              .from(documentSnapshots)
              .where(
                and(
                  eq(documentSnapshots.spaceId, ctx.principal.spaceId),
                  eq(documentSnapshots.documentId, doc.id),
                  isNull(documentSnapshots.deletedAt),
                ),
              )
              .orderBy(
                desc(documentSnapshots.capturedAt),
                desc(documentSnapshots.syncSeq),
                desc(documentSnapshots.id),
              )
              .limit(1);
            return { doc, snap: snapRows[0] ?? null };
          },
        );

        if (loaded === null) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Document not found",
          });
        }
        if (loaded.snap === null) {
          return {
            queued: false,
            reason: "no_external_media",
            documentId: loaded.doc.id,
            snapshotId: null,
            externalImageCount: 0,
          };
        }

        const externalCount = countExternalMediaCandidates({
          documentKind: loaded.doc.kind,
          documentMetadata: loaded.doc.metadata,
          markdownContent: loaded.snap.markdownContent,
          sanitizedHtml: loaded.snap.sanitizedHtml,
          canonicalUrl: loaded.doc.canonicalUrl,
        });
        if (externalCount === 0) {
          return {
            queued: false,
            reason: "no_external_media",
            documentId: loaded.doc.id,
            snapshotId: loaded.snap.id,
            externalImageCount: 0,
          };
        }

        const claim = await claimSnapshotMediaRehost(ctx.spaceDb, {
          spaceId: ctx.principal.spaceId,
          documentId: loaded.doc.id,
          snapshotId: loaded.snap.id,
          force: input.force === true,
          nowMs: ctx.nowMs,
        });

        if (!claim.claimed) {
          switch (claim.reason) {
            case "space_not_entitled":
              throw new TRPCError({
                code: "PAYMENT_REQUIRED",
                message:
                  "Your Almetia trial or subscription has lapsed. Upgrade in Settings -> Billing to resume writes.",
              });
            case "space_not_found":
            case "document_not_found":
            case "snapshot_not_found":
              throw new TRPCError({
                code: "NOT_FOUND",
                message: "Document not found",
              });
            case "no_external_media":
              return {
                queued: false,
                reason: "no_external_media",
                documentId: loaded.doc.id,
                snapshotId: loaded.snap.id,
                externalImageCount: 0,
              };
            case "already_done":
              return {
                queued: false,
                reason: "already_done",
                documentId: loaded.doc.id,
                snapshotId: loaded.snap.id,
                externalImageCount: externalCount,
              };
            case "retries_exhausted":
              return {
                queued: false,
                reason: "retries_exhausted",
                documentId: loaded.doc.id,
                snapshotId: loaded.snap.id,
                externalImageCount: externalCount,
              };
            case "in_flight":
              return {
                queued: false,
                reason: "in_flight",
                documentId: loaded.doc.id,
                snapshotId: loaded.snap.id,
                externalImageCount: externalCount,
              };
            default: {
              const unhandled: never = claim.reason;
              return unhandled;
            }
          }
        }

        const dispatched = await dispatchJobResult(
          ctx.jobTransport,
          "document.rehost_media",
          {
            spaceId: ctx.principal.spaceId,
            documentId: loaded.doc.id,
            snapshotId: loaded.snap.id,
            claimToken: claim.claimToken,
          },
          { retryNonce: claim.claimToken },
        );
        if (!dispatched.ok) {
          logError("documents.rehost_media.dispatch_failed", {
            spaceId: ctx.principal.spaceId,
            documentId: loaded.doc.id,
            snapshotId: loaded.snap.id,
          });
          return {
            queued: false,
            reason: "dispatch_unavailable",
            documentId: loaded.doc.id,
            snapshotId: loaded.snap.id,
            externalImageCount: claim.externalImageCount,
          };
        }

        await markSnapshotMediaRehostDispatched(ctx.spaceDb, {
          spaceId: ctx.principal.spaceId,
          documentId: loaded.doc.id,
          claimToken: claim.claimToken,
        });

        return {
          queued: true,
          reason: claim.reusedPendingDispatch
            ? "reused_pending_dispatch"
            : "queued",
          documentId: loaded.doc.id,
          snapshotId: loaded.snap.id,
          externalImageCount: claim.externalImageCount,
        };
      }),

    refresh: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/documents/refresh" },
        mcp: {
          tool: "documents_refresh",
          access: "personal",
          title: "Refresh a web Document Snapshot",
          description:
            "Re-fetches a web Document from its canonical URL into a fresh Snapshot with cached images and diagrams.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: DocumentRefreshInputSchema,
      })
      .input(DocumentRefreshInputSchema)
      .mutation(async ({ ctx, input }): Promise<DocumentRefreshResult> => {
        const prepared = await withSpaceTransaction(
          ctx.spaceDb,
          sessionClaimsForPrincipal(ctx.principal),
          async (tx) => {
            const rows = await tx
              .select({
                id: documents.id,
                kind: documents.kind,
                canonicalUrl: documents.canonicalUrl,
                fetchStatus: documents.fetchStatus,
                fetchError: documents.fetchError,
                fetchAttempts: documents.fetchAttempts,
              })
              .from(documents)
              .where(
                and(
                  eq(documents.spaceId, ctx.principal.spaceId),
                  eq(documents.id, input.documentId),
                  isNull(documents.deletedAt),
                ),
              )
              .for("update")
              .limit(1);
            const doc = rows[0];
            if (doc === undefined) {
              return { kind: "not_found" as const };
            }
            if (doc.kind !== "web") {
              return { kind: "not_web" as const, documentId: doc.id };
            }
            if (
              doc.canonicalUrl === null ||
              doc.canonicalUrl.trim().length === 0
            ) {
              return { kind: "missing_url" as const, documentId: doc.id };
            }
            if (doc.fetchError === "blocked_target") {
              return { kind: "blocked_target" as const, documentId: doc.id };
            }
            if (doc.fetchStatus === "fetching") {
              return { kind: "already_fetching" as const, documentId: doc.id };
            }
            await tx
              .update(documents)
              .set({
                fetchStatus: "pending",
                fetchError: null,
              })
              .where(
                and(
                  eq(documents.spaceId, ctx.principal.spaceId),
                  eq(documents.id, doc.id),
                  isNull(documents.deletedAt),
                ),
              );
            return {
              kind: "ready_to_dispatch" as const,
              documentId: doc.id,
              previousStatus: doc.fetchStatus,
              previousError: doc.fetchError,
              previousAttempts: doc.fetchAttempts,
            };
          },
        );

        switch (prepared.kind) {
          case "not_found":
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Document not found",
            });
          case "missing_url":
            return {
              queued: false,
              reason: "missing_url",
              documentId: prepared.documentId,
            };
          case "not_web":
            return {
              queued: false,
              reason: "not_web",
              documentId: prepared.documentId,
            };
          case "blocked_target":
            return {
              queued: false,
              reason: "blocked_target",
              documentId: prepared.documentId,
            };
          case "already_fetching":
            return {
              queued: false,
              reason: "already_fetching",
              documentId: prepared.documentId,
            };
          case "ready_to_dispatch":
            break;
          default: {
            const unhandled: never = prepared;
            return unhandled;
          }
        }

        const dispatched = await dispatchJobResult(
          ctx.jobTransport,
          "document.cache_url",
          {
            spaceId: ctx.principal.spaceId,
            documentId: prepared.documentId,
          },
          { retryNonce: randomUUID() },
        );
        if (!dispatched.ok) {
          await withSpaceTransaction(
            ctx.spaceDb,
            sessionClaimsForPrincipal(ctx.principal),
            async (tx) => {
              await tx
                .update(documents)
                .set({
                  fetchStatus: prepared.previousStatus,
                  fetchError: prepared.previousError,
                })
                .where(
                  and(
                    eq(documents.spaceId, ctx.principal.spaceId),
                    eq(documents.id, prepared.documentId),
                    eq(documents.fetchStatus, "pending"),
                    eq(documents.fetchAttempts, prepared.previousAttempts),
                    isNull(documents.deletedAt),
                  ),
                );
            },
          );
          logError("documents.refresh.dispatch_failed", {
            spaceId: ctx.principal.spaceId,
            documentId: prepared.documentId,
          });
          return {
            queued: false,
            reason: "dispatch_unavailable",
            documentId: prepared.documentId,
          };
        }

        return {
          queued: true,
          reason: "queued",
          documentId: prepared.documentId,
        };
      }),
  }),

  ingestion: createTRPCRouter({
    importReadwise: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/ingestion/readwise" },
        mcp: {
          tool: "ingestion_import_readwise",
          access: "personal",
          title: "Import Readwise export archive",
          description:
            "Idempotently imports Readwise v2 JSON, Readwise CSV, or Reader v3 JSON into the active Space.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: ImportReadwiseInputSchema,
      })
      .input(ImportReadwiseInputSchema)
      .mutation(async ({ ctx, input }) => {
        const actor = {
          userId: ctx.principal.userId,
          spaceId: ctx.principal.spaceId,
        };
        let rawPayload: unknown = input.payload;
        let capturePayload: Record<string, unknown>;
        if (input.uploadId !== undefined) {
          capturePayload = {
            kind: "readwise",
            format: input.format,
            uploadId: input.uploadId,
          };
          const resolved = await resolveUploadOrCompletedReplay(
            ctx.spaceDb,
            actor,
            input.uploadId,
            "readwise",
            capturePayload,
            input.idempotencyKey,
          );
          if (resolved.kind === "replayed") {
            return resolved.summary;
          }
          const upload = resolved.upload;
          if (input.format === "csv") {
            rawPayload = upload.contentText;
          } else {
            try {
              rawPayload = JSON.parse(upload.contentText);
            } catch {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "Uploaded Readwise file is not valid JSON",
              });
            }
          }
        } else {
          capturePayload = {
            kind: "readwise",
            format: input.format,
            payload: input.payload,
          };
        }

        let batch: CanonicalImportBatch;
        try {
          if (input.format === "v2_json") {
            batch = parseReadwiseV2Export(rawPayload);
          } else if (input.format === "csv") {
            if (typeof rawPayload !== "string") {
              throw new Error("CSV payload must be a string");
            }
            batch = parseReadwiseCsv(rawPayload);
          } else {
            batch = parseReadwiseReaderV3(rawPayload);
          }
        } catch (err) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              err instanceof Error ? err.message : "Invalid Readwise payload",
          });
        }

        return runCapturedImport({
          spaceDb: ctx.spaceDb,
          principal: ctx.principal,
          jobTransport: ctx.jobTransport,
          provider: "readwise",
          payload: capturePayload,
          uploadId: input.uploadId ?? null,
          idempotencyKey: input.idempotencyKey,
          batch,
          errorMessage: "Readwise import failed",
        });
      }),

    importKindleClippings: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/ingestion/kindle-clippings" },
        mcp: {
          tool: "ingestion_import_kindle_clippings",
          access: "personal",
          title: "Import Kindle My Clippings.txt",
          description:
            "Parses and idempotently imports Highlights and notes from a Kindle My Clippings.txt file.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: ImportKindleClippingsInputSchema,
      })
      .input(ImportKindleClippingsInputSchema)
      .mutation(async ({ ctx, input }) => {
        const actor = {
          userId: ctx.principal.userId,
          spaceId: ctx.principal.spaceId,
        };
        let clippingsText: string;
        let capturePayload: Record<string, unknown>;
        if (input.uploadId !== undefined) {
          capturePayload = {
            kind: "kindle_clippings",
            uploadId: input.uploadId,
          };
          const resolved = await resolveUploadOrCompletedReplay(
            ctx.spaceDb,
            actor,
            input.uploadId,
            "kindle_clippings",
            capturePayload,
            input.idempotencyKey,
          );
          if (resolved.kind === "replayed") {
            return resolved.summary;
          }
          clippingsText = resolved.upload.contentText;
        } else {
          clippingsText = input.clippingsText ?? "";
          capturePayload = {
            kind: "kindle_clippings",
            clippingsText,
          };
        }
        const batch = parseKindleClippings(clippingsText);
        return runCapturedImport({
          spaceDb: ctx.spaceDb,
          principal: ctx.principal,
          provider: "kindle_clippings",
          payload: capturePayload,
          uploadId: input.uploadId ?? null,
          idempotencyKey: input.idempotencyKey,
          batch,
          errorMessage: "Kindle clippings import failed",
        });
      }),

    importKindleCloudHtml: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/ingestion/kindle-cloud" },
        mcp: {
          tool: "ingestion_import_kindle_cloud",
          access: "personal",
          title: "Import Kindle Cloud Notebook HTML",
          description:
            "Parses and idempotently imports Highlights from a local Kindle Cloud notebook HTML capture.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: ImportKindleCloudHtmlInputSchema,
      })
      .input(ImportKindleCloudHtmlInputSchema)
      .mutation(async ({ ctx, input }) => {
        const actor = {
          userId: ctx.principal.userId,
          spaceId: ctx.principal.spaceId,
        };
        let annotationsHtml: string;
        let capturePayload: Record<string, unknown>;
        if (input.uploadId !== undefined) {
          capturePayload = {
            kind: "kindle_cloud",
            asin: input.asin,
            title: input.title,
            author: input.author ?? null,
            uploadId: input.uploadId,
          };
          const resolved = await resolveUploadOrCompletedReplay(
            ctx.spaceDb,
            actor,
            input.uploadId,
            "kindle_cloud",
            capturePayload,
            input.idempotencyKey,
          );
          if (resolved.kind === "replayed") {
            return resolved.summary;
          }
          annotationsHtml = resolved.upload.contentText;
        } else {
          annotationsHtml = input.annotationsHtml ?? "";
          capturePayload = {
            kind: "kindle_cloud",
            asin: input.asin,
            title: input.title,
            author: input.author ?? null,
            annotationsHtml,
          };
        }
        const parsedHighlights = parseKindleNotebookHighlightsHtml(
          annotationsHtml,
          input.asin,
        );
        const batch: CanonicalImportBatch = {
          sourceKind: "kindle_cloud",
          sourceName: "Kindle Cloud Notebook",
          documents: [
            {
              kind: "book",
              title: input.title,
              author: input.author ?? null,
              canonicalUrl: null,
              asin: input.asin,
              externalId: `kindle:${input.asin}`,
              readingStatus: "archived",
              brainStatus: "evergreen",
              tags: [],
              htmlContent: null,
              highlights: parsedHighlights,
            },
          ],
        };
        return runCapturedImport({
          spaceDb: ctx.spaceDb,
          principal: ctx.principal,
          provider: "kindle_cloud",
          payload: capturePayload,
          uploadId: input.uploadId ?? null,
          idempotencyKey: input.idempotencyKey,
          batch,
          errorMessage: "Kindle Cloud import failed",
        });
      }),

    importAppleBooks: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/ingestion/apple-books" },
        mcp: {
          tool: "ingestion_import_apple_books",
          access: "personal",
          title: "Import Apple Books annotations",
          description:
            "Idempotently imports Apple Books highlights and notes extracted from macOS Books SQLite databases.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: ImportAppleBooksInputSchema,
      })
      .input(ImportAppleBooksInputSchema)
      .mutation(async ({ ctx, input }) => {
        const actor = {
          userId: ctx.principal.userId,
          spaceId: ctx.principal.spaceId,
        };
        let rawPayload: unknown;
        let capturePayload: Record<string, unknown>;
        if (input.uploadId !== undefined) {
          capturePayload = {
            kind: "apple_books",
            uploadId: input.uploadId,
          };
          const resolved = await resolveUploadOrCompletedReplay(
            ctx.spaceDb,
            actor,
            input.uploadId,
            "apple_books",
            capturePayload,
            input.idempotencyKey,
          );
          if (resolved.kind === "replayed") {
            return resolved.summary;
          }
          try {
            rawPayload = JSON.parse(resolved.upload.contentText);
          } catch {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Uploaded Apple Books file is not valid JSON",
            });
          }
        } else {
          rawPayload = { annotations: input.annotations ?? [] };
          capturePayload = {
            kind: "apple_books",
            annotations: input.annotations ?? [],
          };
        }
        let batch: CanonicalImportBatch;
        try {
          batch = parseAppleBooksAnnotations(
            AppleBooksImportPayloadSchema.parse(rawPayload),
          );
        } catch (err) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              err instanceof Error
                ? err.message
                : "Invalid Apple Books payload",
          });
        }
        return runCapturedImport({
          spaceDb: ctx.spaceDb,
          principal: ctx.principal,
          provider: "apple_books",
          payload: capturePayload,
          uploadId: input.uploadId ?? null,
          idempotencyKey: input.idempotencyKey,
          batch,
          errorMessage: "Apple Books import failed",
        });
      }),

    importKobo: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/ingestion/kobo" },
        mcp: {
          tool: "ingestion_import_kobo",
          access: "personal",
          title: "Import Kobo bookmarks",
          description:
            "Idempotently imports Kobo Reader highlights and annotations extracted from KoboReader.sqlite.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: ImportKoboInputSchema,
      })
      .input(ImportKoboInputSchema)
      .mutation(async ({ ctx, input }) => {
        const actor = {
          userId: ctx.principal.userId,
          spaceId: ctx.principal.spaceId,
        };
        let rawPayload: unknown;
        let capturePayload: Record<string, unknown>;
        if (input.uploadId !== undefined) {
          capturePayload = {
            kind: "kobo",
            uploadId: input.uploadId,
          };
          const resolved = await resolveUploadOrCompletedReplay(
            ctx.spaceDb,
            actor,
            input.uploadId,
            "kobo",
            capturePayload,
            input.idempotencyKey,
          );
          if (resolved.kind === "replayed") {
            return resolved.summary;
          }
          try {
            rawPayload = JSON.parse(resolved.upload.contentText);
          } catch {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Uploaded Kobo file is not valid JSON",
            });
          }
        } else {
          rawPayload = { bookmarks: input.bookmarks ?? [] };
          capturePayload = {
            kind: "kobo",
            bookmarks: input.bookmarks ?? [],
          };
        }
        let batch: CanonicalImportBatch;
        try {
          batch = parseKoboBookmarks(KoboImportPayloadSchema.parse(rawPayload));
        } catch (err) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              err instanceof Error ? err.message : "Invalid Kobo payload",
          });
        }
        return runCapturedImport({
          spaceDb: ctx.spaceDb,
          principal: ctx.principal,
          provider: "kobo",
          payload: capturePayload,
          uploadId: input.uploadId ?? null,
          idempotencyKey: input.idempotencyKey,
          batch,
          errorMessage: "Kobo import failed",
        });
      }),

    importGooglePlayBooks: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/ingestion/google-play-books" },
        mcp: {
          tool: "ingestion_import_google_play_books",
          access: "personal",
          title: "Import Google Play Books Notes",
          description:
            "Idempotently imports user-exported Google Play Books Notes (.html, .md, or base64 .docx).",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: ImportGooglePlayBooksInputSchema,
      })
      .input(ImportGooglePlayBooksInputSchema)
      .mutation(async ({ ctx, input }) => {
        const actor = {
          userId: ctx.principal.userId,
          spaceId: ctx.principal.spaceId,
        };
        let filename = input.filename;
        let contentText = input.contentText;
        let contentBase64 = input.contentBase64;
        let capturePayload: Record<string, unknown>;
        if (input.uploadId !== undefined) {
          capturePayload = {
            kind: "google_play_books",
            format: input.format,
            ...(input.filename !== undefined
              ? { filename: input.filename }
              : {}),
            uploadId: input.uploadId,
          };
          const resolved = await resolveUploadOrCompletedReplay(
            ctx.spaceDb,
            actor,
            input.uploadId,
            "google_play_books",
            capturePayload,
            input.idempotencyKey,
          );
          if (resolved.kind === "replayed") {
            return resolved.summary;
          }
          filename = filename ?? resolved.upload.filename;
          if (input.format === "docx") {
            contentBase64 = resolved.upload.contentText;
          } else {
            contentText = resolved.upload.contentText;
          }
        } else {
          capturePayload = {
            kind: "google_play_books",
            format: input.format,
            ...(filename !== undefined ? { filename } : {}),
            ...(input.format === "docx"
              ? { contentBase64: contentBase64 ?? "" }
              : { contentText: contentText ?? "" }),
          };
        }
        let batch: CanonicalImportBatch;
        try {
          batch = parseGooglePlayBooksExport({
            format: input.format,
            ...(filename !== undefined ? { filename } : {}),
            ...(input.format === "docx"
              ? { contentBase64: contentBase64 ?? "" }
              : { contentText: contentText ?? "" }),
          });
        } catch (err) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              err instanceof Error
                ? err.message
                : "Invalid Google Play Books Notes payload",
          });
        }
        return runCapturedImport({
          spaceDb: ctx.spaceDb,
          principal: ctx.principal,
          provider: "google_play_books",
          payload: capturePayload,
          uploadId: input.uploadId ?? null,
          idempotencyKey: input.idempotencyKey,
          batch,
          errorMessage: "Google Play Books import failed",
        });
      }),

    importPocket: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/ingestion/pocket" },
        mcp: {
          tool: "ingestion_import_pocket",
          access: "personal",
          title: "Import Pocket export",
          description:
            "Idempotently imports Pocket HTML or CSV exports while keeping unread items out of daily recall (ADR 0004).",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: ImportPocketInputSchema,
      })
      .input(ImportPocketInputSchema)
      .mutation(async ({ ctx, input }) => {
        const actor = {
          userId: ctx.principal.userId,
          spaceId: ctx.principal.spaceId,
        };
        let contentText = input.contentText ?? "";
        let capturePayload: Record<string, unknown>;
        if (input.uploadId !== undefined) {
          capturePayload = {
            kind: "pocket",
            format: input.format,
            uploadId: input.uploadId,
          };
          const resolved = await resolveUploadOrCompletedReplay(
            ctx.spaceDb,
            actor,
            input.uploadId,
            "pocket",
            capturePayload,
            input.idempotencyKey,
          );
          if (resolved.kind === "replayed") {
            return resolved.summary;
          }
          contentText = resolved.upload.contentText;
        } else {
          capturePayload = {
            kind: "pocket",
            format: input.format,
            contentText,
          };
        }
        let batch: CanonicalImportBatch;
        try {
          batch = parsePocketExport({
            format: input.format,
            contentText,
          });
        } catch (err) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              err instanceof Error ? err.message : "Invalid Pocket export",
          });
        }
        return runCapturedImport({
          spaceDb: ctx.spaceDb,
          principal: ctx.principal,
          provider: "pocket",
          payload: capturePayload,
          uploadId: input.uploadId ?? null,
          idempotencyKey: input.idempotencyKey,
          batch,
          errorMessage: "Pocket import failed",
        });
      }),

    importInstapaper: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/ingestion/instapaper" },
        mcp: {
          tool: "ingestion_import_instapaper",
          access: "personal",
          title: "Import Instapaper export",
          description:
            "Idempotently imports Instapaper CSV or HTML exports while preserving folder status and ADR 0004 invariants.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: ImportInstapaperInputSchema,
      })
      .input(ImportInstapaperInputSchema)
      .mutation(async ({ ctx, input }) => {
        const actor = {
          userId: ctx.principal.userId,
          spaceId: ctx.principal.spaceId,
        };
        let contentText = input.contentText ?? "";
        let capturePayload: Record<string, unknown>;
        if (input.uploadId !== undefined) {
          capturePayload = {
            kind: "instapaper",
            format: input.format,
            uploadId: input.uploadId,
          };
          const resolved = await resolveUploadOrCompletedReplay(
            ctx.spaceDb,
            actor,
            input.uploadId,
            "instapaper",
            capturePayload,
            input.idempotencyKey,
          );
          if (resolved.kind === "replayed") {
            return resolved.summary;
          }
          contentText = resolved.upload.contentText;
        } else {
          capturePayload = {
            kind: "instapaper",
            format: input.format,
            contentText,
          };
        }
        let batch: CanonicalImportBatch;
        try {
          batch = parseInstapaperExport({
            format: input.format,
            contentText,
          });
        } catch (err) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              err instanceof Error ? err.message : "Invalid Instapaper export",
          });
        }
        return runCapturedImport({
          spaceDb: ctx.spaceDb,
          principal: ctx.principal,
          provider: "instapaper",
          payload: capturePayload,
          uploadId: input.uploadId ?? null,
          idempotencyKey: input.idempotencyKey,
          batch,
          errorMessage: "Instapaper import failed",
        });
      }),

    importNewsletter: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/ingestion/newsletter" },
        mcp: {
          tool: "ingestion_import_newsletter",
          access: "personal",
          title: "Import newsletter issue",
          description:
            "Cleans and imports an HTML or plain-text newsletter into the Triage Inbox without auto-enrolling recall.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: ImportNewsletterInputSchema,
      })
      .input(ImportNewsletterInputSchema)
      .mutation(async ({ ctx, input }) => {
        const actor = {
          userId: ctx.principal.userId,
          spaceId: ctx.principal.spaceId,
        };
        let newsletterRaw: unknown;
        let capturePayload: Record<string, unknown>;
        if (input.uploadId !== undefined) {
          capturePayload = {
            kind: "newsletter",
            uploadId: input.uploadId,
            ...(input.from !== undefined ? { from: input.from } : {}),
            ...(input.to !== undefined ? { to: input.to } : {}),
            ...(input.subject !== undefined ? { subject: input.subject } : {}),
            ...(input.messageId !== undefined
              ? { messageId: input.messageId }
              : {}),
            ...(input.canonicalUrl !== undefined
              ? { canonicalUrl: input.canonicalUrl }
              : {}),
            ...(input.receivedAt !== undefined
              ? { receivedAt: input.receivedAt }
              : {}),
          };
          const resolved = await resolveUploadOrCompletedReplay(
            ctx.spaceDb,
            actor,
            input.uploadId,
            "newsletter",
            capturePayload,
            input.idempotencyKey,
          );
          if (resolved.kind === "replayed") {
            return {
              ...resolved.summary,
              strippedTrackingPixels: 0,
            };
          }
          const upload = resolved.upload;
          if (
            input.from !== undefined &&
            input.to !== undefined &&
            input.subject !== undefined
          ) {
            const isHtml = upload.contentType.toLowerCase().includes("html");
            newsletterRaw = {
              from: input.from,
              to: input.to,
              subject: input.subject,
              ...(isHtml
                ? { html: upload.contentText }
                : { text: upload.contentText }),
              messageId: input.messageId ?? null,
              canonicalUrl: input.canonicalUrl ?? null,
              receivedAt: input.receivedAt ?? null,
            };
          } else {
            try {
              newsletterRaw = JSON.parse(upload.contentText);
            } catch {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "Uploaded newsletter file is not valid JSON",
              });
            }
          }
        } else {
          const {
            uploadId: _unusedUploadId,
            idempotencyKey: _unusedKey,
            ...rest
          } = input;
          newsletterRaw = rest;
          capturePayload = {
            kind: "newsletter",
            ...rest,
          };
        }

        let parsed: ReturnType<typeof parseInboundNewsletter>;
        try {
          parsed = parseInboundNewsletter(
            InboundNewsletterPayloadSchema.parse(newsletterRaw),
          );
        } catch (err) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              err instanceof Error ? err.message : "Invalid newsletter payload",
          });
        }

        const imported = await runCapturedImport({
          spaceDb: ctx.spaceDb,
          principal: ctx.principal,
          jobTransport: ctx.jobTransport,
          provider: "newsletter",
          payload: capturePayload,
          uploadId: input.uploadId ?? null,
          idempotencyKey: input.idempotencyKey,
          batch: parsed.batch,
          errorMessage: "Newsletter import failed",
        });
        return {
          ...imported,
          inboxSlug: parsed.inboxSlug,
        };
      }),
  }),

  highlights: createTRPCRouter({
    create: scopedProcedure("highlights:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/highlights" },
        mcp: {
          tool: "highlights_create",
          access: "personal",
          title: "Create a Highlight on a Document",
          description:
            "Saves a Highlight, indexes it for hybrid search, and enrolls a Recall Card when the Document is evergreen.",
          readOnly: false,
        },
        scope: "highlights:write",
        lapsedAccess: "block",
        inputSchema: CreateHighlightInputSchema,
      })
      .input(CreateHighlightInputSchema)
      .mutation(async ({ ctx, input }) => {
        const actor = {
          userId: ctx.principal.userId,
          spaceId: ctx.principal.spaceId,
        };
        const { idempotencyKey, ...highlightInput } = input;
        const recorded = await recordCaptureEvent(ctx.spaceDb, actor, {
          provider: "highlight",
          idempotencyKey: idempotencyKey ?? `highlight:${randomUUID()}`,
          payload: { kind: "highlight", ...highlightInput },
        });
        if (recorded.kind === "payload_conflict") {
          throw new TRPCError({ code: "CONFLICT", message: recorded.message });
        }
        if (recorded.kind === "project_not_found") {
          throw new TRPCError({ code: "NOT_FOUND", message: recorded.message });
        }
        const activeCapture = await reclaimExistingFailedCapture(
          ctx.spaceDb,
          actor,
          recorded,
        );

        if (activeCapture.kind === "existing") {
          if (
            activeCapture.event.state !== "completed" ||
            activeCapture.event.resultHighlightId === null
          ) {
            throw new TRPCError({
              code: "CONFLICT",
              message: `Capture Event is already ${activeCapture.event.state}`,
            });
          }
          let existingHighlight: Awaited<
            ReturnType<typeof getCapturedHighlightById>
          >;
          try {
            existingHighlight = await getCapturedHighlightById(
              ctx.spaceDb,
              actor,
              activeCapture.event.resultHighlightId,
            );
          } catch {
            throw new TRPCError({
              code: "INTERNAL_SERVER_ERROR",
              message: "Failed to load existing Highlight",
            });
          }
          if (existingHighlight === null) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Completed capture Highlight no longer exists",
            });
          }
          return {
            highlight: existingHighlight,
            deduplicated: true,
            recallCardCreated: false,
            captureEventId: activeCapture.event.id,
          };
        }

        let outcome: Awaited<ReturnType<typeof createHighlightAndIndex>>;
        try {
          const fenced = await runFencedCaptureMutation(ctx.spaceDb, actor, {
            eventId: activeCapture.event.id,
            claimToken: activeCapture.claimToken,
            mutate: async (tx) => {
              const created = await createHighlightAndIndex(
                tx,
                ctx.principal.spaceId,
                highlightInput,
              );
              if (created.kind === "ok") {
                return {
                  complete: true,
                  value: created,
                  resultDocumentId: highlightInput.documentId,
                  resultHighlightId: created.value.highlight.id,
                };
              }
              return { complete: false, value: created };
            },
          });
          if (fenced.kind === "fenced_out") {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Capture Event claim is no longer active",
            });
          }
          outcome = fenced.value;
        } catch (error) {
          if (error instanceof TRPCError) {
            throw error;
          }
          await transitionCaptureEvent(ctx.spaceDb, actor, {
            kind: "fail",
            eventId: activeCapture.event.id,
            claimToken: activeCapture.claimToken,
            errorCode: "highlight_failed",
            errorMessage: "Highlight creation failed",
          });
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Highlight creation failed",
          });
        }
        switch (outcome.kind) {
          case "ok":
            return {
              ...outcome.value,
              captureEventId: activeCapture.event.id,
            };
          case "not_found":
            await transitionCaptureEvent(ctx.spaceDb, actor, {
              kind: "fail",
              eventId: activeCapture.event.id,
              claimToken: activeCapture.claimToken,
              errorCode: "document_not_found",
              errorMessage: outcome.message,
            });
            throw new TRPCError({
              code: "NOT_FOUND",
              message: outcome.message,
            });
          case "invalid_anchor":
            await transitionCaptureEvent(ctx.spaceDb, actor, {
              kind: "fail",
              eventId: activeCapture.event.id,
              claimToken: activeCapture.claimToken,
              errorCode: "invalid_anchor",
              errorMessage: outcome.message,
            });
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: outcome.message,
            });
          default: {
            const exhaustive: never = outcome;
            return exhaustive;
          }
        }
      }),

    createStandalone: scopedProcedure({
      anyOf: ["highlights:write", "capture:write"],
    })
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "capture:write",
          projectTarget: "input_project_id",
        },
        rest: { method: "POST", path: "/highlights/standalone" },
        mcp: {
          tool: "highlights_create_standalone",
          title: "Create a Standalone Highlight",
          description:
            "Saves a Standalone Highlight with provenance and optional attribution. Use captures_get to check an agent save.",
          readOnly: false,
        },
        scope: { anyOf: ["highlights:write", "capture:write"] },
        lapsedAccess: "block",
        inputSchema: StandaloneHighlightDoorInputSchema,
      })
      .input(StandaloneHighlightDoorInputSchema)
      .mutation(async ({ ctx, input }) => {
        const { idempotencyKey, projectId, ...standaloneInput } = input;
        if (ctx.principal.grantId !== undefined) {
          const outcome = await submitAgentCapture(
            ctx.spaceDb,
            ctx.jobTransport,
            {
              ...ctx.principal,
              grantId: ctx.principal.grantId,
            },
            {
              provider: "standalone_highlight",
              destinationProjectId: projectId ?? null,
              idempotencyKey,
              payload: { kind: "standalone_highlight", ...standaloneInput },
            },
            { portalBaseUrl: ctx.portalBaseUrl },
          );
          return unwrapAgentCaptureOutcome(outcome);
        }

        if (!principalHasScope(ctx.principal, "highlights:write")) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Missing required scope: highlights:write",
          });
        }

        if (
          projectId !== undefined &&
          !principalHasScope(ctx.principal, "projects:write")
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Missing required scope: projects:write",
          });
        }

        const actor = {
          userId: ctx.principal.userId,
          spaceId: ctx.principal.spaceId,
        };
        const recorded = await recordCaptureEvent(ctx.spaceDb, actor, {
          provider: "standalone_highlight",
          idempotencyKey:
            idempotencyKey ?? `standalone_highlight:${randomUUID()}`,
          destinationProjectId: projectId ?? null,
          fallbackToInbox: false,
          payload: {
            kind: "standalone_highlight",
            ...standaloneInput,
            ...(projectId !== undefined ? { projectId } : {}),
          },
        });
        if (recorded.kind === "payload_conflict") {
          throw new TRPCError({ code: "CONFLICT", message: recorded.message });
        }
        if (recorded.kind === "project_not_found") {
          throw new TRPCError({ code: "NOT_FOUND", message: recorded.message });
        }
        const activeCapture = await reclaimExistingFailedCapture(
          ctx.spaceDb,
          actor,
          recorded,
        );

        if (activeCapture.kind === "existing") {
          if (
            activeCapture.event.state !== "completed" ||
            activeCapture.event.resultHighlightId === null
          ) {
            throw new TRPCError({
              code: "CONFLICT",
              message: `Capture Event is already ${activeCapture.event.state}`,
            });
          }
          let existingHighlight: Awaited<
            ReturnType<typeof getCapturedHighlightById>
          >;
          try {
            existingHighlight = await getCapturedHighlightById(
              ctx.spaceDb,
              actor,
              activeCapture.event.resultHighlightId,
            );
          } catch {
            throw new TRPCError({
              code: "INTERNAL_SERVER_ERROR",
              message: "Failed to load existing Standalone Highlight",
            });
          }
          if (existingHighlight === null) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Completed capture Highlight no longer exists",
            });
          }
          return {
            highlight: existingHighlight,
            deduplicated: true,
            recallCardCreated: false as const,
            captureEventId: activeCapture.event.id,
          };
        }

        let outcome: Awaited<ReturnType<typeof createStandaloneHighlight>>;
        try {
          const fenced = await runFencedCaptureMutation(ctx.spaceDb, actor, {
            eventId: activeCapture.event.id,
            claimToken: activeCapture.claimToken,
            mutate: async (tx) => {
              if (projectId !== undefined) {
                const projRows = await tx
                  .select({ id: projects.id })
                  .from(projects)
                  .where(
                    and(
                      eq(projects.spaceId, ctx.principal.spaceId),
                      eq(projects.id, projectId),
                      isNull(projects.deletedAt),
                    ),
                  )
                  .limit(1)
                  .for("share");
                if (projRows[0] === undefined) {
                  return {
                    complete: false as const,
                    value: {
                      kind: "not_found" as const,
                      message: "Destination Project not found",
                    },
                  };
                }
              }
              const created = await createStandaloneHighlight(
                tx,
                ctx.principal.spaceId,
                standaloneInput,
              );
              if (created.kind === "ok") {
                if (projectId !== undefined) {
                  await attachHighlightToProject(
                    tx,
                    ctx.principal.spaceId,
                    projectId,
                    created.value.highlight.id,
                  );
                }
                return {
                  complete: true,
                  value: created,
                  resultHighlightId: created.value.highlight.id,
                };
              }
              return { complete: false, value: created };
            },
          });
          if (fenced.kind === "fenced_out") {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Capture Event claim is no longer active",
            });
          }
          outcome = fenced.value;
        } catch (error) {
          if (error instanceof TRPCError) {
            throw error;
          }
          await transitionCaptureEvent(ctx.spaceDb, actor, {
            kind: "fail",
            eventId: activeCapture.event.id,
            claimToken: activeCapture.claimToken,
            errorCode: "standalone_highlight_failed",
            errorMessage: "Standalone Highlight creation failed",
          });
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Standalone Highlight creation failed",
          });
        }
        if (outcome.kind === "ok") {
          return {
            ...outcome.value,
            captureEventId: activeCapture.event.id,
          };
        }
        await transitionCaptureEvent(ctx.spaceDb, actor, {
          kind: "fail",
          eventId: activeCapture.event.id,
          claimToken: activeCapture.claimToken,
          errorCode:
            outcome.kind === "conflict" ? "target_conflict" : outcome.kind,
          errorMessage: outcome.message,
        });
        return unwrapStandaloneHighlightOutcome(outcome);
      }),

    updateStandalone: scopedProcedure("highlights:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "PATCH", path: "/highlights/standalone" },
        mcp: {
          tool: "highlights_update_standalone",
          access: "personal",
          title: "Update a Standalone Highlight",
          description:
            "Updates a Standalone Highlight's text, note, color, provenance, or attribution.",
          readOnly: false,
        },
        scope: "highlights:write",
        lapsedAccess: "block",
        inputSchema: StandaloneHighlightUpdateInputSchema,
      })
      .input(StandaloneHighlightUpdateInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              updateStandaloneHighlight(tx, ctx.principal.spaceId, input),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Standalone Highlight update failed",
          });
        }
        return unwrapStandaloneHighlightOutcome(result.value);
      }),

    update: scopedProcedure("highlights:write")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "highlights:write",
          projectTarget: "rls",
        },
        rest: { method: "PATCH", path: "/highlights" },
        mcp: {
          tool: "highlights_update",
          title: "Update a Highlight",
          description:
            "Updates a Document or Standalone Highlight while keeping import identity immutable and refreshing search chunks.",
          readOnly: false,
        },
        scope: "highlights:write",
        lapsedAccess: "block",
        inputSchema: HighlightUpdateInputSchema,
      })
      .input(HighlightUpdateInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              ctx.principal.grantId === undefined
                ? updateHighlightById(tx, ctx.principal.spaceId, input)
                : updateAgentHighlight(
                    tx,
                    ctx.principal.spaceId,
                    input,
                    new Set(effectivePrincipalScopes(ctx.principal)),
                  ),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Highlight update failed",
          });
        }
        return unwrapStandaloneHighlightOutcome(result.value);
      }),

    delete: scopedProcedure("highlights:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "DELETE", path: "/highlights" },
        mcp: {
          tool: "highlights_delete",
          title: "Delete a Highlight",
          description:
            "Soft-deletes a Highlight along with its Recall Cards and Learning Enrolments so repeat imports never resurrect it.",
          readOnly: false,
        },
        scope: "highlights:write",
        lapsedAccess: "block",
        inputSchema: HighlightDeleteInputSchema,
      })
      .input(HighlightDeleteInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              deleteHighlightById(tx, ctx.principal.spaceId, input.id),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Highlight deletion failed",
          });
        }
        if (result.value === null) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Highlight not found",
          });
        }
        return result.value;
      }),

    list: scopedProcedure("highlights:read")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "highlights:read",
          projectTarget: "rls",
        },
        rest: { method: "GET", path: "/highlights" },
        mcp: {
          tool: "highlights_list",
          title: "List Highlights",
          description:
            "Lists Highlights in the active Space, newest first, optionally filtered by highlightId, documentId, projectId, origin, provenance, or query. Pass nextCursor back as cursor to read the next page.",
          readOnly: true,
        },
        scope: "highlights:read",
        lapsedAccess: "allow",
        inputSchema: ListHighlightsInputSchema,
      })
      .input(ListHighlightsInputSchema.default({ limit: 50 }))
      .query(async ({ ctx, input }) => {
        const effectiveScopes = effectivePrincipalScopes(ctx.principal);
        const scopeSet = new Set(effectiveScopes);
        const fields = {
          id: highlights.id,
          text: highlights.text,
          note: highlights.note,
          color: highlights.color,
          convertedFromDocumentId: highlights.convertedFromDocumentId,
          isFavorite: highlights.isFavorite,
          createdAt: highlights.createdAt,
        };
        const listItem = (
          row: Pick<typeof highlights.$inferSelect, keyof typeof fields>,
          { citation, appUrl }: ReturnType<typeof citeHighlight>,
        ) => ({
          id: row.id,
          documentId: citation.documentId,
          documentTitle: citation.documentTitle,
          documentAuthor: citation.documentAuthor,
          text: row.text,
          note: row.note,
          color: row.color,
          locationStart: citation.locationStart,
          provenance: citation.provenance,
          attributedTo: citation.attributedTo,
          attributedWork: citation.attributedWork,
          attributedUrl: citation.attributedUrl,
          attributedLocator: citation.attributedLocator,
          convertedFromDocumentId:
            ctx.principal.grantId === undefined &&
            scopeSet.has("documents:read")
              ? row.convertedFromDocumentId
              : null,
          anchor: citation.anchor,
          isFavorite: row.isFavorite,
          createdAt: row.createdAt.toISOString(),
          citation,
          appUrl,
        });
        if (input.projectId !== undefined && !scopeSet.has("projects:read")) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Missing required scope: projects:read",
          });
        }
        const classifiedCursor = classifyListCursor(input.cursor, input.query);
        if (classifiedCursor === "invalid") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Invalid Highlight list cursor",
          });
        }
        if (input.documentId !== undefined && !scopeSet.has("documents:read")) {
          return { highlights: [], nextCursor: null };
        }
        let ranked: { ids: string[]; nextCursor: string | null } | undefined;
        const trimmedQuery = input.query?.trim() ?? "";
        const dbLayer = makeSpaceDbLayer(ctx.spaceDb);

        if (trimmedQuery.length > 0) {
          const searchResult = await runDomainEffect(
            searchLibrary({
              userId: ctx.principal.userId,
              claims: sessionClaimsForPrincipal(ctx.principal),
              spaceId: ctx.principal.spaceId,
              scopes: effectiveScopes,
              query: trimmedQuery,
              mode: "hybrid",
              types: ["highlight"],
              readingStatuses: ["inbox", "later", "archived", "discarded"],
              ...(input.projectId !== undefined
                ? { projectIds: [input.projectId] }
                : {}),
              ...(input.highlightId !== undefined
                ? { highlightId: input.highlightId }
                : {}),
              ...(input.documentId !== undefined
                ? { documentId: input.documentId }
                : {}),
              ...(input.origin !== undefined
                ? { highlightOrigin: input.origin }
                : {}),
              ...(input.provenance !== undefined
                ? { highlightProvenance: input.provenance }
                : {}),
              limit: input.limit,
              ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
              portalBaseUrl: ctx.portalBaseUrl ?? "http://localhost:3601",
              resolveCitations: (tx, spaceId, lookup, scopes) =>
                resolveVisibleCitations(tx, spaceId, lookup, {
                  allowedScopes: scopes,
                }),
            }),
            Layer.merge(dbLayer, resolveLibraryAiLayer(ctx)),
          );
          if (!searchResult.ok) {
            if (searchResult.kind === "failure") {
              throwLibrarySearchFailure(searchResult.error);
            }
            throw new TRPCError({
              code: "INTERNAL_SERVER_ERROR",
              message: "Highlights lookup failed",
            });
          }
          const ids = searchResult.value.hits.flatMap((hit) =>
            hit.kind === "highlight" ? [hit.id] : [],
          );
          if (ids.length === 0) return { highlights: [], nextCursor: null };
          ranked = { ids, nextCursor: searchResult.value.nextCursor };
        }

        const decodedCursor =
          classifiedCursor !== null && classifiedCursor.kind === "chronological"
            ? classifiedCursor
            : null;
        const result = await runDomainEffect(
          withLibraryReadTx(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(async () => {
              const conditions = [
                eq(highlights.spaceId, ctx.principal.spaceId),
                isNull(highlights.deletedAt),
              ];
              if (ranked) conditions.push(inArray(highlights.id, ranked.ids));
              if (input.highlightId !== undefined) {
                conditions.push(eq(highlights.id, input.highlightId));
              }
              if (input.documentId !== undefined) {
                conditions.push(
                  eq(highlights.documentId, input.documentId),
                  sql`exists (select 1 from ${documents} d where d.space_id = ${ctx.principal.spaceId}::uuid
                    and d.id = ${highlights.documentId} and d.deleted_at is null)`,
                );
              }
              if (input.projectId !== undefined) {
                const visibleProject = await tx
                  .select({ id: projects.id })
                  .from(projects)
                  .where(
                    and(
                      eq(projects.spaceId, ctx.principal.spaceId),
                      eq(projects.id, input.projectId),
                      isNull(projects.deletedAt),
                    ),
                  )
                  .limit(1);
                if (visibleProject.length === 0) {
                  return {
                    page: [],
                    hasMore: false,
                    citations: await resolveVisibleCitations(
                      tx,
                      ctx.principal.spaceId,
                      {},
                    ),
                  };
                }
                const inheritedDocumentCondition =
                  ctx.principal.grantId !== undefined
                    ? sql`(${projectItems.documentId} = ${highlights.documentId} and ${highlights.documentId} in (select id from private.grant_document_ids('highlights:read') as id))`
                    : sql`(${projectItems.documentId} = ${highlights.documentId} and exists (select 1 from ${documents} d where d.space_id = ${ctx.principal.spaceId}::uuid and d.id = ${highlights.documentId} and d.deleted_at is null))`;
                conditions.push(
                  sql`exists (
                    select 1
                    from ${projectItems}
                    where ${projectItems.spaceId} = ${ctx.principal.spaceId}::uuid
                      and ${projectItems.projectId} = ${input.projectId}::uuid
                      and ${projectItems.deletedAt} is null
                      and (
                        ${projectItems.highlightId} = ${highlights.id}
                        or ${inheritedDocumentCondition}
                      )
                  )`,
                );
              }
              if (input.origin === "standalone") {
                conditions.push(isNull(highlights.documentId));
              } else if (input.origin === "document") {
                conditions.push(isNotNull(highlights.documentId));
              }
              if (input.provenance !== undefined) {
                conditions.push(eq(highlights.provenance, input.provenance));
              }
              if (decodedCursor !== null) {
                conditions.push(
                  sql`(${highlights.createdAt}, ${highlights.id}) < (${decodedCursor.createdAt}::timestamptz, ${decodedCursor.id}::uuid)`,
                );
              }
              const rows = await tx
                .select({
                  ...fields,
                  cursorCreatedAt: sql<string>`to_char(${highlights.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
                })
                .from(highlights)
                .where(and(...conditions))
                .orderBy(desc(highlights.createdAt), desc(highlights.id))
                .limit(input.limit + 1);
              const page = rows.slice(0, input.limit);
              const hasMore = rows.length > input.limit;
              const citations = await resolveVisibleCitations(
                tx,
                ctx.principal.spaceId,
                { highlightIds: page.map((row) => row.id) },
                { allowedScopes: scopeSet },
              );
              return { page, hasMore, citations };
            }),
          ),
          dbLayer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Highlights lookup failed",
          });
        }
        const { page, hasMore, citations } = result.value;
        const items = page.map((row) =>
          listItem(row, citeHighlight(citations, row.id, ctx.portalBaseUrl)),
        );
        if (ranked) {
          const byId = new Map(items.map((item) => [item.id, item]));
          return {
            highlights: ranked.ids.flatMap((id) => {
              const item = byId.get(id);
              return item === undefined ? [] : [item];
            }),
            nextCursor: ranked.nextCursor,
          };
        }
        const lastRow = page.at(-1);
        return {
          highlights: items,
          nextCursor:
            hasMore && lastRow !== undefined
              ? encodeHighlightListCursor({
                  createdAt: lastRow.cursorCreatedAt,
                  id: lastRow.id,
                })
              : null,
        };
      }),
  }),

  notes: createTRPCRouter({
    upsert: scopedProcedure("brain:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/notes" },
        mcp: {
          tool: "notes_upsert",
          access: "personal",
          title: "Create or update an Evergreen Note",
          description:
            "Upserts an Evergreen Note by noteId or slug, indexes its Markdown for hybrid search, and reconciles typed knowledge links.",
          readOnly: false,
        },
        scope: "brain:write",
        lapsedAccess: "block",
        inputSchema: UpsertNoteInputSchema,
      })
      .input(UpsertNoteInputSchema)
      .mutation(async ({ ctx, input }) => {
        const actor = {
          userId: ctx.principal.userId,
          spaceId: ctx.principal.spaceId,
        };
        const notePayload = {
          ...(input.noteId !== undefined ? { noteId: input.noteId } : {}),
          title: input.title,
          slug: input.slug,
          bodyMarkdown: input.bodyMarkdown,
          ...(input.links !== undefined ? { links: input.links } : {}),
        };
        const recorded = await recordCaptureEvent(ctx.spaceDb, actor, {
          provider: "note",
          idempotencyKey: input.idempotencyKey ?? `note:${randomUUID()}`,
          payload: { kind: "note", ...notePayload },
        });
        if (recorded.kind === "payload_conflict") {
          throw new TRPCError({ code: "CONFLICT", message: recorded.message });
        }
        if (recorded.kind === "project_not_found") {
          throw new TRPCError({ code: "NOT_FOUND", message: recorded.message });
        }

        if (recorded.kind === "existing") {
          if (
            recorded.event.state !== "completed" ||
            recorded.event.resultNoteId === null
          ) {
            throw new TRPCError({
              code: "CONFLICT",
              message: `Capture Event is already ${recorded.event.state}`,
            });
          }
          const resultNoteId = recorded.event.resultNoteId;
          let existingNote: Awaited<ReturnType<typeof getCapturedNoteById>>;
          try {
            existingNote = await getCapturedNoteById(
              ctx.spaceDb,
              actor,
              resultNoteId,
            );
          } catch {
            throw new TRPCError({
              code: "INTERNAL_SERVER_ERROR",
              message: "Failed to load existing Note",
            });
          }
          if (existingNote === null) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Completed capture Note no longer exists",
            });
          }
          return {
            note: existingNote,
            linksCreated: 0,
            captureEventId: recorded.event.id,
          };
        }

        let outcome: Awaited<ReturnType<typeof upsertEvergreenNote>>;
        try {
          const fenced = await runFencedCaptureMutation(ctx.spaceDb, actor, {
            eventId: recorded.event.id,
            claimToken: recorded.claimToken,
            mutate: async (tx) => {
              const upserted = await upsertEvergreenNote(
                tx,
                ctx.principal.spaceId,
                notePayload,
              );
              if (upserted.kind === "ok") {
                return {
                  complete: true,
                  value: upserted,
                  resultNoteId: upserted.value.note.id,
                };
              }
              return { complete: false, value: upserted };
            },
          });
          if (fenced.kind === "fenced_out") {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Capture Event claim is no longer active",
            });
          }
          outcome = fenced.value;
        } catch (error) {
          if (error instanceof TRPCError) {
            throw error;
          }
          await transitionCaptureEvent(ctx.spaceDb, actor, {
            kind: "fail",
            eventId: recorded.event.id,
            claimToken: recorded.claimToken,
            errorCode: "note_upsert_failed",
            errorMessage: "Note upsert failed",
          });
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Note upsert failed",
          });
        }

        switch (outcome.kind) {
          case "ok":
            return {
              ...outcome.value,
              captureEventId: recorded.event.id,
            };
          case "not_found":
            await transitionCaptureEvent(ctx.spaceDb, actor, {
              kind: "fail",
              eventId: recorded.event.id,
              claimToken: recorded.claimToken,
              errorCode: "target_not_found",
              errorMessage: outcome.message,
            });
            throw new TRPCError({
              code: "NOT_FOUND",
              message: outcome.message,
            });
          case "conflict":
            await transitionCaptureEvent(ctx.spaceDb, actor, {
              kind: "fail",
              eventId: recorded.event.id,
              claimToken: recorded.claimToken,
              errorCode: "slug_conflict",
              errorMessage: outcome.message,
            });
            throw new TRPCError({
              code: "CONFLICT",
              message: outcome.message,
            });
          default: {
            const exhaustive: never = outcome;
            return exhaustive;
          }
        }
      }),

    list: scopedProcedure("brain:read")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "brain:read",
          projectTarget: "rls",
        },
        rest: { method: "GET", path: "/notes" },
        mcp: {
          tool: "notes_list",
          title: "List Evergreen Notes",
          description: "Lists Evergreen Notes in the active Space.",
          readOnly: true,
        },
        scope: "brain:read",
        lapsedAccess: "allow",
        inputSchema: NoteListInputSchema,
      })
      .input(NoteListInputSchema.default({ limit: 50 }))
      .query(async ({ ctx, input }) => {
        const dbLayer = makeSpaceDbLayer(ctx.spaceDb);
        const trimmedQuery = input.query?.trim() ?? "";
        if (trimmedQuery.length > 0) {
          const searchResult = await runDomainEffect(
            searchLibrary({
              userId: ctx.principal.userId,
              claims: sessionClaimsForPrincipal(ctx.principal),
              spaceId: ctx.principal.spaceId,
              scopes: effectivePrincipalScopes(ctx.principal),
              query: trimmedQuery,
              mode: "hybrid",
              types: ["note"],
              limit: input.limit,
              portalBaseUrl: ctx.portalBaseUrl ?? "http://localhost:3601",
              resolveCitations: (tx, spaceId, lookup, scopes) =>
                resolveVisibleCitations(tx, spaceId, lookup, {
                  allowedScopes: scopes,
                }),
            }),
            Layer.merge(dbLayer, resolveLibraryAiLayer(ctx)),
          );
          if (!searchResult.ok) {
            throw new TRPCError({
              code: "INTERNAL_SERVER_ERROR",
              message: "Notes lookup failed",
            });
          }
          const matchedIds = searchResult.value.hits
            .filter((hit) => hit.kind === "note")
            .map((hit) => hit.id);
          if (matchedIds.length === 0) {
            return { notes: [] };
          }
          const hydrated = await runDomainEffect(
            withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
              Effect.promise(() =>
                hydrateNotesByIds(tx, ctx.principal.spaceId, matchedIds),
              ),
            ),
            dbLayer,
          );
          if (!hydrated.ok) {
            throw new TRPCError({
              code: "INTERNAL_SERVER_ERROR",
              message: "Notes lookup failed",
            });
          }
          return { notes: hydrated.value };
        }

        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              listNotes(tx, ctx.principal.spaceId, {
                limit: input.limit,
              }),
            ),
          ),
          dbLayer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Notes lookup failed",
          });
        }
        return { notes: result.value };
      }),

    get: scopedProcedure("brain:read")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "brain:read",
          projectTarget: "rls",
        },
        rest: { method: "GET", path: "/notes/detail" },
        mcp: {
          tool: "notes_get",
          title: "Get Evergreen Note Detail",
          description:
            "Loads one Evergreen Note with its resolved outgoing links and incoming backlinks.",
          readOnly: true,
        },
        scope: "brain:read",
        lapsedAccess: "allow",
        inputSchema: NoteGetInputSchema,
      })
      .input(NoteGetInputSchema)
      .query(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(async () => {
              const outcome = await getNoteById(
                tx,
                ctx.principal.spaceId,
                input.id,
              );
              if (outcome.kind !== "ok") {
                return outcome;
              }
              const citations = await resolveVisibleCitations(
                tx,
                ctx.principal.spaceId,
                {
                  noteIds: [outcome.value.note.id],
                },
                {
                  allowedScopes: new Set(
                    effectivePrincipalScopes(ctx.principal),
                  ),
                },
              );
              return {
                kind: "ok" as const,
                value: {
                  ...outcome.value,
                  ...citeNote(
                    citations,
                    outcome.value.note.id,
                    ctx.portalBaseUrl,
                  ),
                },
              };
            }),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Note detail lookup failed",
          });
        }
        return unwrapNoteOutcome(result.value);
      }),

    create: scopedProcedure({ anyOf: ["brain:write", "capture:write"] })
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "capture:write",
          projectTarget: "input_project_id",
        },
        rest: { method: "POST", path: "/notes/create" },
        mcp: {
          tool: "notes_create",
          title: "Create Evergreen Note",
          description:
            "Creates an Evergreen Note with typed Markdown links. Use captures_get to check an agent save.",
          readOnly: false,
        },
        scope: { anyOf: ["brain:write", "capture:write"] },
        lapsedAccess: "block",
        inputSchema: NoteCreateInputSchema,
      })
      .input(NoteCreateInputSchema)
      .mutation(async ({ ctx, input }) => {
        const { idempotencyKey, projectId, ...noteInput } = input;
        if (ctx.principal.grantId !== undefined) {
          const outcome = await submitAgentCapture(
            ctx.spaceDb,
            ctx.jobTransport,
            {
              ...ctx.principal,
              grantId: ctx.principal.grantId,
            },
            {
              provider: "note",
              destinationProjectId: projectId ?? null,
              idempotencyKey,
              payload: {
                kind: "note",
                createOnly: true,
                title: noteInput.title,
                ...(noteInput.slug !== undefined
                  ? { slug: noteInput.slug }
                  : {}),
                bodyMarkdown: noteInput.bodyMarkdown,
                ...(noteInput.links !== undefined
                  ? { links: noteInput.links }
                  : {}),
              },
            },
            { portalBaseUrl: ctx.portalBaseUrl },
          );
          return unwrapAgentCaptureOutcome(outcome);
        }

        if (!principalHasScope(ctx.principal, "brain:write")) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Missing required scope: brain:write",
          });
        }

        if (
          projectId !== undefined &&
          !principalHasScope(ctx.principal, "projects:write")
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Missing required scope: projects:write",
          });
        }

        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(async () => {
              if (projectId !== undefined) {
                const projRows = await tx
                  .select({ id: projects.id })
                  .from(projects)
                  .where(
                    and(
                      eq(projects.spaceId, ctx.principal.spaceId),
                      eq(projects.id, projectId),
                      isNull(projects.deletedAt),
                    ),
                  )
                  .limit(1)
                  .for("share");
                if (projRows[0] === undefined) {
                  return {
                    kind: "not_found" as const,
                    message: "Destination Project not found",
                  };
                }
              }
              const created = await createNote(
                tx,
                ctx.principal.spaceId,
                noteInput,
              );
              if (created.kind === "ok" && projectId !== undefined) {
                await attachNoteToProject(
                  tx,
                  ctx.principal.spaceId,
                  projectId,
                  created.value.note.id,
                );
              }
              return created;
            }),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Note creation failed",
          });
        }
        return unwrapNoteOutcome(result.value);
      }),

    update: scopedProcedure("brain:write")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "brain:write",
          projectTarget: "rls",
        },
        rest: { method: "PATCH", path: "/notes" },
        mcp: {
          tool: "notes_update",
          title: "Update Evergreen Note",
          description:
            "Updates an Evergreen Note by ID, re-indexes its Markdown chunk, and reconciles typed links.",
          readOnly: false,
        },
        scope: "brain:write",
        lapsedAccess: "block",
        inputSchema: NoteUpdateInputSchema,
      })
      .input(NoteUpdateInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              ctx.principal.grantId === undefined
                ? updateNoteById(tx, ctx.principal.spaceId, input)
                : updateAgentNote(tx, ctx.principal.spaceId, input),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Note update failed",
          });
        }
        return unwrapNoteOutcome(result.value);
      }),

    delete: scopedProcedure("brain:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "DELETE", path: "/notes" },
        mcp: {
          tool: "notes_delete",
          title: "Delete Evergreen Note",
          description:
            "Soft-deletes an Evergreen Note and cascades soft-deletes to its knowledge links, chunks, project items, and recall cards.",
          readOnly: false,
        },
        scope: "brain:write",
        lapsedAccess: "block",
        inputSchema: NoteDeleteInputSchema,
      })
      .input(NoteDeleteInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              deleteNoteById(tx, ctx.principal.spaceId, input.id),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Note deletion failed",
          });
        }
        return unwrapNoteOutcome(result.value);
      }),

    backlinks: scopedProcedure("brain:read")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "brain:read",
          projectTarget: "rls",
        },
        rest: { method: "GET", path: "/notes/backlinks" },
        mcp: {
          tool: "notes_backlinks",
          title: "List Evergreen Note Backlinks",
          description:
            "Lists Evergreen Notes citing a Document, Highlight, or Evergreen Note with relation tags and excerpts.",
          readOnly: true,
        },
        scope: "brain:read",
        lapsedAccess: "allow",
        inputSchema: NoteBacklinksInputSchema,
      })
      .input(NoteBacklinksInputSchema)
      .query(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              listNoteBacklinks(tx, ctx.principal.spaceId, input),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Note backlinks lookup failed",
          });
        }
        return unwrapNoteOutcome(result.value);
      }),
  }),

  recall: createTRPCRouter({
    dailyGet: scopedProcedure("recall:read")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "recall:read",
          projectTarget: "rls",
        },
        rest: { method: "GET", path: "/recall/daily" },
        mcp: {
          tool: "recall_daily_get",
          title: "Get Daily Recall Queue",
          description:
            "Returns due active FSRS Recall Cards in the active Space for enrolled subjects, excluding muted cards and paused Projects.",
          readOnly: true,
        },
        scope: "recall:read",
        lapsedAccess: "allow",
        inputSchema: DailyRecallInputSchema,
      })
      .input(DailyRecallInputSchema.default({ limit: 15 }))
      .query(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              getDailyRecallQueue(
                tx,
                ctx.principal.spaceId,
                input.limit,
                new Date(),
                {
                  isAgent: ctx.principal.grantId !== undefined,
                },
              ),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Daily recall query failed",
          });
        }
        return result.value;
      }),

    preview: scopedProcedure("recall:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/recall/preview" },
        mcp: {
          tool: "recall_preview",
          access: "personal",
          title: "Preview a question",
          description:
            "Suggest an editable question for a source. This leaves the source and schedule unchanged.",
          readOnly: false,
        },
        scope: "recall:read",
        lapsedAccess: "block",
        inputSchema: PreviewRecallInputSchema,
      })
      .input(PreviewRecallInputSchema)
      .mutation(async ({ ctx, input }) => {
        requireMemoriseAccess(ctx.principal, input.source, false);
        const preview = await withSpaceTransaction(
          ctx.spaceDb,
          sessionClaimsForPrincipal(ctx.principal),
          (tx) => loadMemoriseSource(tx, ctx.principal, input.source, "share"),
        );
        return suggestRecall(preview, input.mode);
      }),

    memorise: scopedProcedure("recall:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/recall/memorise" },
        mcp: {
          tool: "recall_memorise",
          access: "personal",
          title: "Add a confirmed question to Review",
          description:
            "Save one approved draft with its source. Repeat the operation ID only for the same confirmation.",
          readOnly: false,
        },
        scope: "recall:write",
        lapsedAccess: "block",
        inputSchema: MemoriseInputSchema,
      })
      .input(MemoriseInputSchema)
      .mutation(({ ctx, input }) => {
        requireMemoriseAccess(ctx.principal, input.source, true);
        return withSpaceTransaction(
          ctx.spaceDb,
          sessionClaimsForPrincipal(ctx.principal),
          (tx) => memorise(tx, ctx.principal, input),
        );
      }),

    createCard: scopedProcedure("recall:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/recall/cards" },
        mcp: {
          tool: "recall_create_card",
          access: "personal",
          title: "Create Active Recall Card",
          description:
            "Creates a Cloze or Q&A Recall Card for a Highlight or Evergreen Note and activates its Learning Enrolment.",
          readOnly: false,
        },
        scope: "recall:write",
        lapsedAccess: "block",
        inputSchema: CreateRecallCardInputSchema,
      })
      .input(CreateRecallCardInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              createRecallCard(tx, ctx.principal.spaceId, input),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Recall card creation failed",
          });
        }
        return unwrapLearningOutcome(result.value);
      }),

    submitReview: scopedProcedure("recall:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/recall/review" },
        mcp: {
          tool: "recall_submit_review",
          access: "personal",
          title: "Submit Recall Card Review",
          description:
            "Grades a Recall Card (1=Again, 2=Hard, 3=Good, 4=Easy), folds deterministic FSRS state, and appends an immutable Review Event.",
          readOnly: false,
        },
        scope: "recall:write",
        lapsedAccess: "block",
        inputSchema: RecallReviewInputSchema,
      })
      .input(RecallReviewInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              submitRecallReview(tx, ctx.principal.spaceId, input),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Review submission failed",
          });
        }
        switch (result.value.kind) {
          case "ok":
            return result.value.value;
          case "not_found":
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Recall card not found",
            });
          case "not_enrolled":
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: result.value.message,
            });
          case "conflict":
            throw new TRPCError({
              code: "CONFLICT",
              message: result.value.error.message,
            });
          default: {
            const unhandled: never = result.value;
            return unhandled;
          }
        }
      }),

    upgradeToActiveCard: scopedProcedure("recall:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/recall/upgrade" },
        mcp: {
          tool: "recall_upgrade_to_active_card",
          access: "personal",
          title: "Upgrade Highlight to Active Recall Card",
          description:
            "Creates an active Cloze or Q&A Recall Card from a Highlight, activates its Learning Enrolment, and drafts front and back with AI when omitted.",
          readOnly: false,
        },
        scope: "recall:write",
        lapsedAccess: "block",
        inputSchema: UpgradeActiveCardInputSchema,
      })
      .input(UpgradeActiveCardInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              upgradeHighlightToActiveCard(tx, ctx.principal.spaceId, input),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Card upgrade failed",
          });
        }
        if (result.value === null) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Highlight not found",
          });
        }
        return result.value;
      }),
  }),

  learning: createTRPCRouter({
    paused: scopedProcedure("recall:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "GET", path: "/learning/paused" },
        mcp: {
          tool: "learning_paused",
          access: "hidden",
          title: "Paused practice",
          description: "List paused passages and Notes in Review.",
          readOnly: true,
        },
        scope: "recall:read",
        lapsedAccess: "allow",
        inputSchema: EmptyInputSchema,
      })
      .input(EmptyInputSchema)
      .query(({ ctx }) => listPausedSubjects(ctx.spaceDb, ctx.principal)),
    setEnrolment: scopedProcedure("recall:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/learning/enrolment" },
        mcp: {
          tool: "learning_set_enrolment",
          title: "Set Learning Enrolment",
          description:
            "Enrols or pauses a Highlight or Evergreen Note in daily learning and review.",
          readOnly: false,
        },
        scope: "recall:write",
        lapsedAccess: "block",
        inputSchema: LearningSetEnrolmentInputSchema,
      })
      .input(LearningSetEnrolmentInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              setLearningEnrolment(tx, ctx.principal.spaceId, input),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Learning enrolment update failed",
          });
        }
        return unwrapLearningOutcome(result.value);
      }),

    listEnrolments: scopedProcedure("recall:read")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "recall:read",
          projectTarget: "rls",
        },
        rest: { method: "GET", path: "/learning/enrolments" },
        mcp: {
          tool: "learning_list_enrolments",
          title: "List Learning Enrolments",
          description:
            "Lists Learning Enrolments in the active Space, optionally filtered by status or Project.",
          readOnly: true,
        },
        scope: "recall:read",
        lapsedAccess: "allow",
        inputSchema: LearningListEnrolmentsInputSchema,
      })
      .input(LearningListEnrolmentsInputSchema.default({ limit: 100 }))
      .query(async ({ ctx, input }) => {
        if (
          input.projectId !== undefined &&
          (!principalHasScope(ctx.principal, "projects:read") ||
            (ctx.principal.grantId !== undefined &&
              ctx.principal.grantOperations?.includes("projects:read") !==
                true))
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Missing required scope: projects:read",
          });
        }
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              listLearningEnrolments(tx, ctx.principal.spaceId, input, {
                isAgent: ctx.principal.grantId !== undefined,
              }),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Learning enrolment lookup failed",
          });
        }
        return unwrapLearningOutcome(result.value);
      }),

    bulkPauseProject: scopedProcedure("recall:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/learning/bulk-pause-project" },
        mcp: {
          tool: "learning_bulk_pause_project",
          title: "Bulk Pause or Resume Project Enrolments",
          description:
            "Sets status across existing Learning Enrolments for Highlights and Evergreen Notes belonging to a Project.",
          readOnly: false,
        },
        scope: "recall:write",
        lapsedAccess: "block",
        inputSchema: LearningBulkPauseProjectInputSchema,
      })
      .input(LearningBulkPauseProjectInputSchema)
      .mutation(async ({ ctx, input }) => {
        if (!principalHasScope(ctx.principal, "projects:write")) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Missing required scope: projects:write",
          });
        }
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              bulkPauseProjectLearning(tx, ctx.principal.spaceId, input),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Bulk project learning update failed",
          });
        }
        return unwrapLearningOutcome(result.value);
      }),
  }),

  review: createTRPCRouter({
    practice: scopedProcedure("recall:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "GET", path: "/review/practice" },
        mcp: {
          tool: "review_practice",
          access: "personal",
          title: "Practise up to five questions",
          description:
            "Read optional questions by Project or topic. Keep answers local. Never submit these answers as grades.",
          readOnly: true,
        },
        scope: "recall:read",
        lapsedAccess: "allow",
        inputSchema: ExtraPracticeInputSchema,
      })
      .input(ExtraPracticeInputSchema)
      .query(async ({ ctx, input }) => {
        const allowed = new Set(effectivePrincipalScopes(ctx.principal));
        if (input.projectId && !allowed.has("projects:read")) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Missing required scope: projects:read",
          });
        }
        const outcome = await withSpaceTransaction(
          ctx.spaceDb,
          sessionClaimsForPrincipal(ctx.principal),
          (tx) =>
            getExtraPractice(
              tx,
              ctx.principal.spaceId,
              input,
              new Date(),
              allowed,
            ),
        );
        return unwrapLearningOutcome(outcome);
      }),

    daily: scopedProcedure("recall:read")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "recall:read",
          projectTarget: "rls",
        },
        rest: { method: "GET", path: "/review/daily" },
        mcp: {
          tool: "review_daily",
          agentInputSchema: DailyReviewQueryInputSchema.meta({
            properties: z.toJSONSchema(
              DailyReviewQueryInputSchema.omit({
                recallIndex: true,
                resumeReflect: true,
              }),
              { io: "input" },
            ).properties,
          }),
          title: "Get Daily Review Plan",
          description:
            "Returns separate Recall, Rediscover and Reflect lists. Use each citation and its appUrl to open a permitted passage.",
          readOnly: true,
        },
        scope: "recall:read",
        lapsedAccess: "allow",
        inputSchema: DailyReviewQueryInputSchema,
      })
      .input(
        DailyReviewQueryInputSchema.default({
          recallLimit: 10,
          rediscoverLimit: 10,
          reflectLimit: 3,
        }),
      )
      .query(async ({ ctx, input }) => {
        if (
          input.projectId !== undefined &&
          (!principalHasScope(ctx.principal, "projects:read") ||
            (ctx.principal.grantId !== undefined &&
              ctx.principal.grantOperations?.includes("projects:read") !==
                true))
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Missing required scope: projects:read",
          });
        }
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(async () => {
              const outcome = await getDailyReviewPlan(
                tx,
                ctx.principal.spaceId,
                input,
                new Date(),
                {
                  isAgent: ctx.principal.grantId !== undefined,
                },
              );
              if (outcome.kind !== "ok") {
                return outcome;
              }
              const plan = outcome.value;
              const highlightIds: string[] = [];
              const noteIds: string[] = [];
              for (const item of [
                ...plan.recall,
                ...plan.rediscover,
                ...plan.reflect,
              ]) {
                if (item.subject.kind === "highlight") {
                  highlightIds.push(item.subject.highlightId);
                } else {
                  noteIds.push(item.subject.noteId);
                }
              }
              const citations = await resolveVisibleCitations(
                tx,
                ctx.principal.spaceId,
                {
                  highlightIds,
                  noteIds,
                },
                {
                  allowedScopes: new Set(
                    effectivePrincipalScopes(ctx.principal),
                  ),
                },
              );
              const reviewSource = (subject: LearningSubject) => {
                if (subject.kind === "highlight") {
                  const source = citeHighlight(
                    citations,
                    subject.highlightId,
                    ctx.portalBaseUrl,
                  );
                  return { ...source, ...highlightSource(source.citation) };
                }
                const source = citeNote(
                  citations,
                  subject.noteId,
                  ctx.portalBaseUrl,
                );
                return {
                  ...source,
                  documentId: null,
                  title: source.citation.title,
                  author: null,
                };
              };
              return {
                kind: "ok" as const,
                value: {
                  ...plan,
                  recall: plan.recall.map((item) => {
                    const { title, author, ...source } = reviewSource(
                      item.subject,
                    );
                    return {
                      ...item,
                      ...source,
                      documentTitle:
                        source.citation.kind === "highlight" ? title : null,
                      documentAuthor: author,
                      noteTitle: source.citation.kind === "note" ? title : null,
                    };
                  }),
                  rediscover: plan.rediscover.flatMap((item) => {
                    const source = reviewSource(item.subject);
                    return source.appUrl === null
                      ? []
                      : [{ ...item, ...source }];
                  }),
                  reflect: plan.reflect.flatMap((item) => {
                    const source = reviewSource(item.subject);
                    return source.appUrl === null
                      ? []
                      : [{ ...item, ...source }];
                  }),
                },
              };
            }),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Daily review query failed",
          });
        }
        return unwrapLearningOutcome(result.value);
      }),

    recordEvents: scopedProcedure("recall:write")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "recall:write",
          projectTarget: "rls",
        },
        rest: { method: "POST", path: "/review/events" },
        mcp: {
          tool: "review_record_events",
          title: "Record Review Events",
          description:
            "Record each observed answer once with evidence. Retry the same event with its original clientEventId. For Agent Grants, unclear grades await confirmation in /review. Use surface 'agent' for exposure. Agents cannot submit rediscover.",
          readOnly: false,
        },
        scope: "recall:write",
        lapsedAccess: "block",
        inputSchema: RecordReviewEventsInputSchema,
      })
      .input(RecordReviewEventsInputSchema)
      .mutation(async ({ ctx, input }) => {
        const grantId = ctx.principal.grantId;
        if (grantId !== undefined) {
          for (const event of input.events) {
            if (event.mode === "recall") {
              const checked = validateAgentEvidence(event.evidence);
              if (!checked.ok) {
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: checked.message,
                });
              }
            } else if (event.mode === "rediscover") {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message:
                  "mode_not_allowed: Agents cannot record rediscover review events",
              });
            } else if (event.mode === "exposure" && event.surface !== "agent") {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message:
                  "surface_invalid: Agent exposure events require surface 'agent'",
              });
            }
          }
        }
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              recordReviewEvents(tx, ctx.principal.spaceId, input, new Date(), {
                grantId,
              }),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Review event recording failed",
          });
        }
        return result.value;
      }),

    listPendingAgentReviews: scopedProcedure("recall:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "GET", path: "/review/pending-agent-reviews" },
        mcp: {
          tool: "review_list_pending_agent_reviews",
          access: "hidden",
          title: "List Pending Agent Reviews",
          description:
            "Lists unclear agent Recall grades waiting for owner confirmation in the Space.",
          readOnly: true,
        },
        scope: "recall:read",
        lapsedAccess: "allow",
        inputSchema: ListPendingAgentReviewsInputSchema,
      })
      .input(
        ListPendingAgentReviewsInputSchema.default({
          includeExpired: false,
          limit: 50,
        }),
      )
      .query(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              listPendingAgentReviews(tx, ctx.principal.spaceId, input),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Pending agent review lookup failed",
          });
        }
        return result.value;
      }),

    resolvePendingAgentReview: scopedProcedure("recall:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: {
          method: "POST",
          path: "/review/pending-agent-reviews/resolve",
        },
        mcp: {
          tool: "review_resolve_pending_agent_review",
          title: "Resolve Pending Agent Review",
          description:
            "Accepts, adjusts (rating 1 to 4), or dismisses a pending agent Recall grade.",
          readOnly: false,
        },
        scope: "recall:write",
        lapsedAccess: "block",
        inputSchema: ResolvePendingAgentReviewInputSchema,
      })
      .input(ResolvePendingAgentReviewInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              resolvePendingAgentReview(tx, ctx.principal.spaceId, input),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Pending agent review resolution failed",
          });
        }
        switch (result.value.kind) {
          case "ok":
            return result.value.value;
          case "not_found":
            throw new TRPCError({
              code: "NOT_FOUND",
              message: result.value.message,
            });
          case "not_enrolled":
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: result.value.message,
            });
          case "conflict":
            throw new TRPCError({
              code: "CONFLICT",
              message: result.value.message,
            });
          default: {
            const unhandled: never = result.value;
            return unhandled;
          }
        }
      }),
  }),

  today: createTRPCRouter({
    summary: scopedProcedure("recall:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "GET", path: "/today/summary" },
        mcp: {
          tool: "today_summary",
          title: "Get Today Summary",
          description:
            "Returns the owner's Today dashboard: the Space-wide daily Review plan identifiers (10 Recall, 5 Rediscover, 3 Reflect) with totalDueRecall, the Inbox count and preview, Continue Reading, recent Highlights with source titles, active Projects, and recent captures.",
          readOnly: true,
        },
        scope: "recall:read",
        lapsedAccess: "allow",
        inputSchema: TodaySummaryInputSchema,
      })
      .input(TodaySummaryInputSchema.default({}))
      .query(async ({ ctx, input }) => {
        for (const scope of [
          "documents:read",
          "highlights:read",
          "projects:read",
          "capture:read",
        ] as const) {
          if (!principalHasScope(ctx.principal, scope)) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: `Missing required scope: ${scope}`,
            });
          }
        }
        try {
          return await fetchTodaySummary(
            ctx.spaceDb,
            ctx.principal,
            new Date((ctx.nowMs ?? Date.now)()),
            input,
          );
        } catch (error) {
          logError("today.summary_failed", {
            spaceId: ctx.principal.spaceId,
            error: error instanceof Error ? error.message : String(error),
          });
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Today summary query failed",
          });
        }
      }),

    quote: scopedProcedure("recall:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "GET", path: "/today/quote" },
        mcp: {
          tool: "today_quote",
          title: "Get Today Quote of the Day",
          description:
            "Returns the Space's active Quote of the Day for the current local calendar day, or null when unpinned, expired, or deleted.",
          readOnly: true,
        },
        scope: "recall:read",
        lapsedAccess: "allow",
        inputSchema: TodayQuoteQueryInputSchema,
      })
      .input(TodayQuoteQueryInputSchema.default({}))
      .query(async ({ ctx }) => {
        try {
          return await fetchTodayQuote(
            ctx.spaceDb,
            ctx.principal,
            new Date((ctx.nowMs ?? Date.now)()),
          );
        } catch (error) {
          logError("today.quote_failed", {
            spaceId: ctx.principal.spaceId,
            error: error instanceof Error ? error.message : String(error),
          });
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Today quote query failed",
          });
        }
      }),

    pinQuote: scopedProcedure("recall:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/today/quote" },
        mcp: {
          tool: "today_pin_quote",
          access: "personal",
          title: "Pin Today Quote of the Day",
          description:
            "Pins a live Highlight or Evergreen Note as the Space's Quote of the Day for the current local calendar day without modifying FSRS state.",
          readOnly: false,
          idempotent: true,
        },
        scope: "recall:write",
        lapsedAccess: "block",
        inputSchema: PinTodayQuoteInputSchema,
      })
      .input(PinTodayQuoteInputSchema)
      .mutation(async ({ ctx, input }) => {
        const outcome = await pinTodayQuote(
          ctx.spaceDb,
          ctx.principal,
          input.subject,
          new Date((ctx.nowMs ?? Date.now)()),
        );
        switch (outcome.kind) {
          case "ok":
            return { quote: outcome.value, observedAt: outcome.observedAt };
          case "not_found":
            throw new TRPCError({
              code: "NOT_FOUND",
              message: outcome.message,
            });
          default: {
            const unhandled: never = outcome;
            return unhandled;
          }
        }
      }),

    clearQuote: scopedProcedure("recall:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "DELETE", path: "/today/quote" },
        mcp: {
          tool: "today_clear_quote",
          access: "personal",
          title: "Clear Today Quote of the Day",
          description:
            "Clears the Space's active Quote of the Day without deleting or modifying the underlying Highlight or Evergreen Note.",
          readOnly: false,
          idempotent: true,
        },
        scope: "recall:write",
        lapsedAccess: "block",
        inputSchema: ClearTodayQuoteInputSchema,
      })
      .input(ClearTodayQuoteInputSchema.default({}))
      .mutation(async ({ ctx, input }) => {
        try {
          return await clearTodayQuote(ctx.spaceDb, ctx.principal, input);
        } catch (error) {
          logError("today.clear_quote_failed", {
            spaceId: ctx.principal.spaceId,
            error: error instanceof Error ? error.message : String(error),
          });
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Today quote clear failed",
          });
        }
      }),
  }),

  library: createTRPCRouter({
    search: scopedProcedure({
      anyOf: ["documents:read", "highlights:read", "brain:read"],
    })
      .meta({
        agentPolicy: {
          access: "granted",
          operation: {
            anyOf: ["documents:read", "highlights:read", "brain:read"],
          },
          projectTarget: "rls",
        },
        rest: {
          method: "GET",
          path: "/library/search",
          examples: {
            wholeScope: {
              summary: "Search within this connection",
              value: {
                query: "spaced repetition",
                mode: "hybrid",
                limit: 20,
              },
            },
            oneProject: {
              summary: "Search within one authorized Project",
              value: {
                query: '"spaced repetition"',
                types: ["document", "highlight"],
                projectIds: ["11111111-1111-4111-8111-111111111111"],
                limit: 10,
              },
            },
          },
        },
        mcp: {
          tool: "library_search",
          title: "Search Library",
          description:
            "Search the permitted library or selected Projects. Cite the returned passage using its citation and appUrl. Never infer a missing link.",
          readOnly: true,
        },
        scope: {
          anyOf: ["documents:read", "highlights:read", "brain:read"],
        },
        lapsedAccess: "allow",
        inputSchema: LibrarySearchInputSchema,
      })
      .input(LibrarySearchInputSchema)
      .query(async ({ ctx, input }) => {
        const effectiveScopes = effectivePrincipalScopes(ctx.principal);
        if (
          input.projectIds !== undefined &&
          !effectiveScopes.includes("projects:read")
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Missing required scope: projects:read",
          });
        }
        const layer = Layer.merge(
          makeSpaceDbLayer(ctx.spaceDb),
          resolveLibraryAiLayer(ctx),
        );
        const result = await runDomainEffect(
          searchLibrary({
            userId: ctx.principal.userId,
            claims: sessionClaimsForPrincipal(ctx.principal),
            spaceId: ctx.principal.spaceId,
            scopes: effectiveScopes,
            query: input.query,
            mode: input.mode,
            ...(input.types !== undefined ? { types: input.types } : {}),
            ...(input.projectIds !== undefined
              ? { projectIds: input.projectIds }
              : {}),
            readingStatuses: input.readingStatuses,
            ...(input.brainStatuses !== undefined
              ? { brainStatuses: input.brainStatuses }
              : {}),
            ...(input.highlightOrigin !== undefined
              ? { highlightOrigin: input.highlightOrigin }
              : {}),
            ...(input.highlightProvenance !== undefined
              ? { highlightProvenance: input.highlightProvenance }
              : {}),
            limit: input.limit,
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            portalBaseUrl: ctx.portalBaseUrl ?? "http://localhost:3601",
            resolveCitations: (tx, spaceId, lookup, scopes) =>
              resolveVisibleCitations(tx, spaceId, lookup, {
                allowedScopes: scopes,
              }),
          }),
          layer,
        );
        if (!result.ok) {
          if (result.kind === "failure") {
            throwLibrarySearchFailure(result.error);
          }
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Library search failed",
          });
        }
        return result.value;
      }),
  }),

  brain: createTRPCRouter({
    relatedHighlights: scopedProcedure("brain:read")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "brain:read",
          requires: "documents:read",
          projectTarget: "rls",
        },
        rest: { method: "GET", path: "/brain/related-highlights" },
        mcp: {
          tool: "brain_related_highlights",
          title: "Find related Evergreen Highlights for a Document",
          description:
            "Surfaces related Kindle, Apple Books, Kobo, and Evergreen Highlights from other Documents while reading.",
          readOnly: true,
        },
        scope: "brain:read",
        lapsedAccess: "allow",
        inputSchema: RelatedHighlightsInputSchema,
      })
      .input(RelatedHighlightsInputSchema)
      .query(async ({ ctx, input }) => {
        if (
          input.projectId !== undefined &&
          (!principalHasScope(ctx.principal, "projects:read") ||
            (ctx.principal.grantId !== undefined &&
              ctx.principal.grantOperations?.includes("projects:read") !==
                true))
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Missing required scope: projects:read",
          });
        }
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const allowedScopes = new Set(effectivePrincipalScopes(ctx.principal));
        const docContext = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(async () => {
              const docRows = await tx
                .select({
                  id: documents.id,
                  title: documents.title,
                })
                .from(documents)
                .where(
                  and(
                    eq(documents.spaceId, ctx.principal.spaceId),
                    eq(documents.id, input.documentId),
                    isNull(documents.deletedAt),
                  ),
                )
                .limit(1);
              const doc = docRows[0];
              if (doc === undefined) return null;

              const snapRows = !allowedScopes.has("source:read")
                ? []
                : await tx
                    .select({
                      markdownContent: documentSnapshots.markdownContent,
                    })
                    .from(documentSnapshots)
                    .where(
                      and(
                        eq(documentSnapshots.spaceId, ctx.principal.spaceId),
                        eq(documentSnapshots.documentId, doc.id),
                        isNull(documentSnapshots.deletedAt),
                      ),
                    )
                    .orderBy(desc(documentSnapshots.capturedAt))
                    .limit(1);

              let excerpt = snapRows[0]?.markdownContent.slice(0, 1200) ?? "";
              if (
                excerpt.trim().length === 0 &&
                allowedScopes.has("highlights:read")
              ) {
                const visibleHighlights = await tx
                  .select({ text: highlights.text })
                  .from(highlights)
                  .where(
                    and(
                      eq(highlights.spaceId, ctx.principal.spaceId),
                      eq(highlights.documentId, doc.id),
                      isNull(highlights.deletedAt),
                    ),
                  )
                  .orderBy(desc(highlights.createdAt))
                  .limit(5);
                excerpt = visibleHighlights
                  .map((row) => row.text)
                  .join(" ")
                  .slice(0, 1200);
              }

              return {
                title: doc.title,
                excerpt,
              };
            }),
          ),
          layer,
        );

        if (!docContext.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Failed to load Document context",
          });
        }
        if (docContext.value === null) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Document not found",
          });
        }

        const queryText =
          input.query && input.query.trim().length > 0
            ? input.query.trim()
            : `${docContext.value.title} ${docContext.value.excerpt}`.trim();
        const queryEmbedding = await embedQueryText(queryText.slice(0, 1500));

        const related = await runDomainEffect(
          findRelatedHighlights({
            userId: ctx.principal.userId,
            claims: sessionClaimsForPrincipal(ctx.principal),
            spaceId: ctx.principal.spaceId,
            excludeDocumentId: input.documentId,
            ...(input.projectId !== undefined
              ? { projectId: input.projectId }
              : {}),
            queryText,
            queryEmbedding,
            limit: input.limit,
          }),
          layer,
        );
        if (!related.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Related highlights search failed",
          });
        }

        const citationResult = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              resolveVisibleCitations(
                tx,
                ctx.principal.spaceId,
                {
                  highlightIds: related.value.map((item) => item.highlightId),
                },
                { allowedScopes },
              ),
            ),
          ),
          layer,
        );
        if (!citationResult.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Failed to resolve related highlight citations",
          });
        }
        const citations = citationResult.value;

        return {
          documentId: input.documentId,
          related: related.value.map((item) => {
            const source = citeHighlight(
              citations,
              item.highlightId,
              ctx.portalBaseUrl,
            );
            const { documentId, title, author } = highlightSource(
              source.citation,
            );
            return {
              highlightId: item.highlightId,
              documentId,
              documentTitle: title,
              documentAuthor: author,
              sourceKind: item.sourceKind,
              text: item.text,
              note: item.note,
              score: item.score,
              sources: item.sources,
              ...source,
            };
          }),
        };
      }),

    ghostreader: scopedProcedure("brain:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/brain/ghostreader" },
        mcp: {
          tool: "brain_ghostreader",
          title: "Ask Ghostreader for structured synthesis cards",
          description:
            "Synthesizes the active Document and related Evergreen Highlights into a validated @json-render/react card Spec.",
          readOnly: false,
        },
        scope: "brain:read",
        lapsedAccess: "block",
        inputSchema: GhostreaderInputSchema,
      })
      .input(GhostreaderInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const contextResult = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(async () => {
              const docRows = await tx
                .select({
                  id: documents.id,
                  title: documents.title,
                })
                .from(documents)
                .where(
                  and(
                    eq(documents.spaceId, ctx.principal.spaceId),
                    eq(documents.id, input.documentId),
                    isNull(documents.deletedAt),
                  ),
                )
                .limit(1);
              const doc = docRows[0];
              if (doc === undefined) return null;

              const snapRows = await tx
                .select({
                  markdownContent: documentSnapshots.markdownContent,
                })
                .from(documentSnapshots)
                .where(
                  and(
                    eq(documentSnapshots.spaceId, ctx.principal.spaceId),
                    eq(documentSnapshots.documentId, doc.id),
                    isNull(documentSnapshots.deletedAt),
                  ),
                )
                .orderBy(desc(documentSnapshots.capturedAt))
                .limit(1);

              const hlRows = await tx
                .select({ text: highlights.text })
                .from(highlights)
                .where(
                  and(
                    eq(highlights.spaceId, ctx.principal.spaceId),
                    eq(highlights.documentId, doc.id),
                    isNull(highlights.deletedAt),
                  ),
                )
                .orderBy(desc(highlights.createdAt))
                .limit(10);

              return {
                title: doc.title,
                markdown: snapRows[0]?.markdownContent ?? "",
                highlights: hlRows.map((h) => h.text),
              };
            }),
          ),
          layer,
        );

        if (!contextResult.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Failed to load Ghostreader context",
          });
        }
        if (contextResult.value === null) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Document not found",
          });
        }

        const queryText =
          `${input.prompt} ${contextResult.value.title} ${contextResult.value.markdown.slice(0, 800)}`.trim();
        let relatedHighlights: {
          readonly highlightId: string;
          readonly sourceTitle: string;
          readonly sourceKind: string | null;
          readonly text: string;
          readonly note: string | null;
        }[] = [];

        if (input.includeRelated) {
          const queryEmbedding = await embedQueryText(queryText.slice(0, 1500));
          const relatedRes = await runDomainEffect(
            findRelatedHighlights({
              userId: ctx.principal.userId,
              spaceId: ctx.principal.spaceId,
              excludeDocumentId: input.documentId,
              queryText,
              queryEmbedding,
              limit: 5,
            }),
            layer,
          );
          if (relatedRes.ok) {
            relatedHighlights = relatedRes.value.map((item) => ({
              highlightId: item.highlightId,
              sourceTitle: item.documentTitle ?? "Standalone Highlight",
              sourceKind: item.sourceKind,
              text: item.text,
              note: item.note,
            }));
          }
        }

        return askGhostreaderWithAi({
          prompt: input.prompt,
          documentTitle: contextResult.value.title,
          documentMarkdown: contextResult.value.markdown,
          documentHighlights: contextResult.value.highlights,
          relatedHighlights,
        });
      }),
  }),

  projects: createTRPCRouter({
    list: scopedProcedure("projects:read")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "projects:read",
          projectTarget: "rls",
        },
        rest: { method: "GET", path: "/projects" },
        mcp: {
          tool: "projects_list",
          title: "List Projects",
          description:
            "Lists non-deleted Projects in the active Space with member counts.",
          readOnly: true,
        },
        scope: "projects:read",
        lapsedAccess: "allow",
        inputSchema: ListProjectsInputSchema,
      })
      .input(ListProjectsInputSchema.default({ limit: 50 }))
      .query(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              listProjects(
                tx,
                ctx.principal.spaceId,
                {
                  ...input,
                  limit:
                    input.offset === undefined ? input.limit : input.limit + 1,
                },
                { isAgent: ctx.principal.grantId !== undefined },
              ),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Project list failed",
          });
        }
        if (input.offset === undefined) return { projects: result.value };
        return {
          projects: result.value.slice(0, input.limit),
          nextOffset:
            result.value.length > input.limit
              ? input.offset + input.limit
              : null,
        };
      }),

    get: scopedProcedure("projects:read")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "projects:read",
          projectTarget: "rls",
        },
        rest: { method: "GET", path: "/projects/detail" },
        mcp: {
          tool: "projects_get",
          title: "Get Project Detail",
          description:
            "Returns a Project with its active member Documents, Notes, and resolved explicit or inherited Highlights.",
          readOnly: true,
        },
        scope: "projects:read",
        lapsedAccess: "allow",
        inputSchema: ProjectIdInputSchema,
      })
      .input(ProjectIdInputSchema)
      .query(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              getProjectDetail(tx, ctx.principal.spaceId, input.id, {
                isAgent: ctx.principal.grantId !== undefined,
              }),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Project detail lookup failed",
          });
        }
        return unwrapProjectOutcome(result.value);
      }),

    create: scopedProcedure("projects:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/projects" },
        mcp: {
          tool: "projects_create",
          access: "personal",
          title: "Create Project",
          description: "Creates a new Project inside the active Space.",
          readOnly: false,
        },
        scope: "projects:write",
        lapsedAccess: "block",
        inputSchema: ProjectCreateInputSchema,
      })
      .input(ProjectCreateInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              createProject(tx, ctx.principal.spaceId, input),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Project creation failed",
          });
        }
        return { project: unwrapProjectOutcome(result.value) };
      }),

    update: scopedProcedure("projects:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "PATCH", path: "/projects" },
        mcp: {
          tool: "projects_update",
          access: "personal",
          title: "Update Project",
          description:
            "Updates a Project name, descriptionMarkdown, emailAlias, status, or learningPaused.",
          readOnly: false,
        },
        scope: "projects:write",
        lapsedAccess: "block",
        inputSchema: ProjectUpdateInputSchema,
      })
      .input(ProjectUpdateInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              updateProject(tx, ctx.principal.spaceId, input),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Project update failed",
          });
        }
        return { project: unwrapProjectOutcome(result.value) };
      }),

    setLearningPaused: scopedProcedure("projects:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "PATCH", path: "/projects/learning-paused" },
        mcp: {
          tool: "projects_set_learning_paused",
          access: "personal",
          title: "Pause or Resume Project Review Scope",
          description:
            "Sets learningPaused on a Project so its review scope is skipped without pausing shared Highlights in other Projects.",
          readOnly: false,
        },
        scope: "projects:write",
        lapsedAccess: "block",
        inputSchema: ProjectSetLearningPausedInputSchema,
      })
      .input(ProjectSetLearningPausedInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              setProjectLearningPaused(tx, ctx.principal.spaceId, input),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Project learning pause update failed",
          });
        }
        return { project: unwrapProjectOutcome(result.value) };
      }),

    delete: scopedProcedure("projects:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "DELETE", path: "/projects" },
        mcp: {
          tool: "projects_delete",
          title: "Delete Project",
          description:
            "Soft-deletes a Project and tombstones its memberships while keeping all member Documents, Highlights, and Notes intact.",
          readOnly: false,
        },
        scope: "projects:write",
        lapsedAccess: "block",
        inputSchema: ProjectIdInputSchema,
      })
      .input(ProjectIdInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              deleteProject(tx, ctx.principal.spaceId, input.id),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Project deletion failed",
          });
        }
        return unwrapProjectOutcome(result.value);
      }),

    addItems: scopedProcedure("projects:write")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "projects:write",
          projectTarget: "input_project_id",
        },
        rest: { method: "POST", path: "/projects/items" },
        mcp: {
          tool: "projects_add_items",
          title: "Add Items to Project",
          description:
            "Adds Documents, Highlights, or Notes to a Project atomically and idempotently.",
          readOnly: false,
          idempotent: true,
        },
        scope: "projects:write",
        lapsedAccess: "block",
        inputSchema: ProjectItemsChangeInputSchema,
      })
      .input(ProjectItemsChangeInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              addProjectItems(
                tx,
                ctx.principal.spaceId,
                input,
                ctx.principal.grantId === undefined,
              ),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Adding Project items failed",
          });
        }
        return unwrapProjectOutcome(result.value);
      }),

    removeItems: scopedProcedure("projects:write")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "projects:write",
          projectTarget: "input_project_id",
        },
        rest: { method: "POST", path: "/projects/items/remove" },
        mcp: {
          tool: "projects_remove_items",
          title: "Remove Items from Project",
          description:
            "Soft-deletes Project memberships for the given items without modifying the items themselves.",
          readOnly: false,
          idempotent: true,
        },
        scope: "projects:write",
        lapsedAccess: "block",
        inputSchema: ProjectItemsChangeInputSchema,
      })
      .input(ProjectItemsChangeInputSchema)
      .mutation(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              removeProjectItems(
                tx,
                ctx.principal.spaceId,
                input,
                ctx.principal.grantId === undefined,
              ),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Removing Project items failed",
          });
        }
        return unwrapProjectOutcome(result.value);
      }),

    suggestForItem: scopedProcedure("projects:read")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "projects:read",
          requires: { anyOf: ["documents:read", "highlights:read"] },
          projectTarget: "rls",
        },
        rest: { method: "GET", path: "/projects/suggestions/item" },
        mcp: {
          tool: "projects_suggest_for_item",
          title: "Suggest Projects for Item",
          description:
            "Computes on-demand cited Project routing suggestions for an active Document or Highlight with zero membership or learning mutations.",
          readOnly: true,
        },
        scope: "projects:read",
        lapsedAccess: "allow",
        inputSchema: SuggestForItemInputSchema,
      })
      .input(SuggestForItemInputSchema)
      .query(async ({ ctx, input }) => {
        const outcome = await suggestProjectsForItem(
          ctx.spaceDb,
          ctx.principal,
          input,
        );
        return unwrapRoutingOutcome(outcome);
      }),

    suggestInboxItems: scopedProcedure("projects:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "GET", path: "/projects/suggestions/inbox" },
        mcp: {
          tool: "projects_suggest_inbox_items",
          title: "Suggest Projects for Inbox Items",
          description:
            "Computes on-demand cited Project routing suggestions for active Inbox Documents, optionally scoped to one Project or batch of Document IDs.",
          readOnly: true,
        },
        scope: "projects:read",
        lapsedAccess: "allow",
        inputSchema: SuggestInboxItemsInputSchema,
      })
      .input(SuggestInboxItemsInputSchema)
      .query(async ({ ctx, input }) => {
        const outcome = await suggestInboxItemsForRouting(
          ctx.spaceDb,
          ctx.principal,
          input,
        );
        return unwrapRoutingOutcome(outcome);
      }),

    dismissSuggestion: scopedProcedure("projects:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/projects/suggestions/dismiss" },
        mcp: {
          tool: "projects_dismiss_suggestion",
          access: "personal",
          title: "Dismiss Project Suggestion",
          description:
            "Idempotently records a routing suggestion dismissal for a Document or Highlight without modifying Project memberships, reading_status, brain_status, or recall cards.",
          readOnly: false,
          idempotent: true,
        },
        scope: "projects:write",
        lapsedAccess: "block",
        inputSchema: DismissSuggestionInputSchema,
      })
      .input(DismissSuggestionInputSchema)
      .mutation(async ({ ctx, input }) => {
        const outcome = await dismissRoutingSuggestion(
          ctx.spaceDb,
          ctx.principal,
          input,
        );
        return unwrapRoutingOutcome(outcome);
      }),
  }),

  captures: createTRPCRouter({
    upload: scopedProcedure({ anyOf: ["capture:write", "documents:write"] })
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/captures/uploads" },
        mcp: {
          tool: "captures_upload",
          access: "personal",
          title: "Upload an import file",
          description:
            "Stores a UTF-8 import file up to 20 MB in Space-scoped capture_uploads and returns its uploadId.",
          readOnly: false,
        },
        scope: { anyOf: ["capture:write", "documents:write"] },
        lapsedAccess: "block",
        inputSchema: CaptureUploadCreateInputSchema,
      })
      .input(CaptureUploadCreateInputSchema)
      .mutation(async ({ ctx, input }) => {
        let outcome: Awaited<ReturnType<typeof createCaptureUpload>>;
        try {
          outcome = await createCaptureUpload(
            ctx.spaceDb,
            ctx.principal,
            input,
          );
        } catch {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Capture upload failed",
          });
        }
        switch (outcome.kind) {
          case "ok":
            return { upload: outcome.upload };
          case "bad_request":
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: outcome.message,
            });
          default: {
            const exhaustive: never = outcome;
            return exhaustive;
          }
        }
      }),

    page: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/captures/page" },
        mcp: {
          tool: "captures_page",
          access: "personal",
          title: "Capture browser page DOM and media",
          description:
            "Persists a web_clip Capture Event in page_as_seen DOM mode (up to 5 MB UTF-8 HTML plus pre-uploaded Document Media) or url_only mode and dispatches IDs-only background extraction.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: PageCaptureInputSchema,
      })
      .input(PageCaptureInputSchema)
      .mutation(async ({ ctx, input }) => {
        if (
          input.projectId !== undefined &&
          input.projectId !== null &&
          !principalHasScope(ctx.principal, "projects:write")
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Missing required scope: projects:write",
          });
        }
        const outcome = await createPageCapture(
          ctx.spaceDb,
          ctx.jobTransport,
          ctx.principal,
          input,
        );
        switch (outcome.kind) {
          case "ok":
            return outcome.result;
          case "bad_request":
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: outcome.message,
            });
          case "not_found":
            throw new TRPCError({
              code: "NOT_FOUND",
              message: outcome.message,
            });
          case "conflict":
            throw new TRPCError({
              code: "CONFLICT",
              message: outcome.message,
            });
          default: {
            const exhaustive: never = outcome;
            return exhaustive;
          }
        }
      }),

    image: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/captures/image" },
        mcp: {
          tool: "captures_image",
          access: "personal",
          title: "Capture an uploaded image Document",
          description:
            "Persists an image Capture Event and creates one image Document and Snapshot linked to ready tenant Document Media in Inbox and an optional Project.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: ImageCaptureInputSchema,
      })
      .input(ImageCaptureInputSchema)
      .mutation(async ({ ctx, input }) => {
        if (
          input.projectId !== undefined &&
          input.projectId !== null &&
          !principalHasScope(ctx.principal, "projects:write")
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Missing required scope: projects:write",
          });
        }
        const outcome = await captureImageDocument(
          ctx.spaceDb,
          ctx.principal,
          input,
        );
        switch (outcome.kind) {
          case "ok":
            return outcome.result;
          case "bad_request":
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: outcome.message,
            });
          case "not_found":
            throw new TRPCError({
              code: "NOT_FOUND",
              message: outcome.message,
            });
          case "conflict":
            throw new TRPCError({
              code: "CONFLICT",
              message: outcome.message,
            });
          default: {
            const exhaustive: never = outcome;
            return exhaustive;
          }
        }
      }),

    list: scopedProcedure("capture:read")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "capture:read",
          projectTarget: "rls",
        },
        rest: { method: "GET", path: "/captures" },
        mcp: {
          tool: "captures_list",
          title: "List Capture Events",
          description:
            "Lists visible Capture Events by state or provider. Use the event ID with captures_get to check progress.",
          readOnly: true,
        },
        scope: "capture:read",
        lapsedAccess: "allow",
        inputSchema: CaptureListInputSchema,
      })
      .input(CaptureListInputSchema.default({ limit: 50 }))
      .query(async ({ ctx, input }) => {
        try {
          const captures = await listSpaceCaptureEvents(
            ctx.spaceDb,
            ctx.principal,
            input,
            ctx.portalBaseUrl,
          );
          return { captures };
        } catch {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Capture list failed",
          });
        }
      }),

    get: scopedProcedure("capture:read")
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "capture:read",
          projectTarget: "rls",
        },
        rest: { method: "GET", path: "/captures/detail" },
        mcp: {
          tool: "captures_get",
          title: "Get Capture Event Detail",
          description:
            "Use captureEventId as id to check a save without submitting it again. Agents receive the stored state and permitted results.",
          readOnly: true,
        },
        scope: "capture:read",
        lapsedAccess: "allow",
        inputSchema: CaptureIdInputSchema,
      })
      .input(CaptureIdInputSchema)
      .query(async ({ ctx, input }) => {
        let capture: Awaited<ReturnType<typeof getSpaceCaptureEvent>>;
        try {
          capture = await getSpaceCaptureEvent(
            ctx.spaceDb,
            ctx.principal,
            input.id,
            ctx.portalBaseUrl,
          );
        } catch {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Capture detail lookup failed",
          });
        }
        if (capture === null) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Capture Event not found",
          });
        }
        return { capture };
      }),

    retry: scopedProcedure("capture:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/captures/retry" },
        mcp: {
          tool: "captures_retry",
          access: "personal",
          title: "Retry a Failed Capture Event",
          description:
            "Atomically claims a failed or lease-expired Capture Event and enqueues an IDs-only replay job.",
          readOnly: false,
        },
        scope: "capture:write",
        lapsedAccess: "block",
        inputSchema: CaptureRetryInputSchema,
      })
      .input(CaptureRetryInputSchema)
      .mutation(async ({ ctx, input }) => {
        const outcome = await retryCaptureEvent(
          ctx.spaceDb,
          ctx.principal,
          ctx.jobTransport,
          input.id,
        );
        switch (outcome.kind) {
          case "ok":
            return {
              capture: outcome.event,
              jobQueued: outcome.jobQueued,
            };
          case "not_found":
            throw new TRPCError({
              code: "NOT_FOUND",
              message: outcome.message,
            });
          case "conflict":
            throw new TRPCError({
              code: "CONFLICT",
              message: outcome.message,
            });
          default: {
            const exhaustive: never = outcome;
            return exhaustive;
          }
        }
      }),

    discard: scopedProcedure("capture:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/captures/discard" },
        mcp: {
          tool: "captures_discard",
          title: "Discard a Capture Event",
          description:
            "Marks a non-completed Capture Event as discarded so in-flight replays cannot overwrite it.",
          readOnly: false,
        },
        scope: "capture:write",
        lapsedAccess: "block",
        inputSchema: CaptureDiscardInputSchema,
      })
      .input(CaptureDiscardInputSchema)
      .mutation(async ({ ctx, input }) => {
        let outcome: Awaited<ReturnType<typeof discardSpaceCaptureEvent>>;
        try {
          outcome = await discardSpaceCaptureEvent(
            ctx.spaceDb,
            ctx.principal,
            input.id,
          );
        } catch {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Capture discard failed",
          });
        }
        switch (outcome.kind) {
          case "ok":
            return { capture: outcome.event };
          case "not_found":
            throw new TRPCError({
              code: "NOT_FOUND",
              message: outcome.message,
            });
          case "conflict":
            throw new TRPCError({
              code: "CONFLICT",
              message: outcome.message,
            });
          default: {
            const exhaustive: never = outcome;
            return exhaustive;
          }
        }
      }),
  }),

  feeds: createTRPCRouter({
    list: scopedProcedure("documents:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "GET", path: "/feeds" },
        mcp: {
          tool: "feeds_list",
          title: "List Feed Subscriptions",
          description:
            "Lists active RSS and Atom feed subscriptions for the active Space.",
          readOnly: true,
        },
        scope: "documents:read",
        lapsedAccess: "allow",
        inputSchema: FeedListInputSchema,
      })
      .input(FeedListInputSchema.default({ limit: 100 }))
      .query(async ({ ctx, input }) =>
        listFeeds(ctx.spaceDb, ctx.principal, input),
      ),

    subscribe: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/feeds" },
        mcp: {
          tool: "feeds_subscribe",
          access: "personal",
          title: "Subscribe to RSS or Atom Feed",
          description:
            "Subscribes to an RSS or Atom feed with 1-hop HTML discovery, a 100-feed Space cap, and bounded initial backfill into Inbox.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: FeedSubscribeInputSchema,
      })
      .input(FeedSubscribeInputSchema)
      .mutation(async ({ ctx, input }) => {
        if (
          input.defaultProjectId !== undefined &&
          input.defaultProjectId !== null &&
          !principalHasScope(ctx.principal, "projects:write")
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Missing required scope: projects:write",
          });
        }
        const outcome = await subscribeFeed(
          ctx.spaceDb,
          ctx.principal,
          ctx.jobTransport,
          input,
          {
            feedFetcher: ctx.feedFetcher,
            nowMs: ctx.nowMs,
          },
        );
        switch (outcome.kind) {
          case "ok":
            return {
              feed: outcome.feed,
              created: outcome.created,
              poll: outcome.poll,
            };
          case "bad_request":
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: outcome.message,
            });
          case "not_found":
            throw new TRPCError({
              code: "NOT_FOUND",
              message: outcome.message,
            });
          case "conflict":
            throw new TRPCError({
              code: "CONFLICT",
              message: outcome.message,
            });
          default: {
            const exhaustive: never = outcome;
            return exhaustive;
          }
        }
      }),

    update: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "PATCH", path: "/feeds" },
        mcp: {
          tool: "feeds_update",
          access: "personal",
          title: "Update Feed Subscription",
          description:
            "Renames a feed subscription or changes its default Project routing.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: FeedUpdateInputSchema,
      })
      .input(FeedUpdateInputSchema)
      .mutation(async ({ ctx, input }) => {
        if (
          input.defaultProjectId !== undefined &&
          input.defaultProjectId !== null &&
          !principalHasScope(ctx.principal, "projects:write")
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Missing required scope: projects:write",
          });
        }
        const outcome = await updateFeed(ctx.spaceDb, ctx.principal, input);
        switch (outcome.kind) {
          case "ok":
            return { feed: outcome.feed };
          case "not_found":
            throw new TRPCError({
              code: "NOT_FOUND",
              message: outcome.message,
            });
          default: {
            const exhaustive: never = outcome;
            return exhaustive;
          }
        }
      }),

    unsubscribe: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "DELETE", path: "/feeds" },
        mcp: {
          tool: "feeds_unsubscribe",
          title: "Unsubscribe from Feed",
          description:
            "Soft-deletes a feed subscription while keeping previously ingested Documents intact.",
          readOnly: false,
          destructive: true,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: FeedIdInputSchema,
      })
      .input(FeedIdInputSchema)
      .mutation(async ({ ctx, input }) => {
        const outcome = await unsubscribeFeed(
          ctx.spaceDb,
          ctx.principal,
          input,
        );
        switch (outcome.kind) {
          case "ok":
            return { id: outcome.id, deleted: outcome.deleted };
          case "not_found":
            throw new TRPCError({
              code: "NOT_FOUND",
              message: outcome.message,
            });
          default: {
            const exhaustive: never = outcome;
            return exhaustive;
          }
        }
      }),

    poll: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/feeds/poll" },
        mcp: {
          tool: "feeds_poll",
          access: "personal",
          title: "Poll Feed Subscription Now",
          description:
            "Polls one feed subscription immediately using conditional ETag and Last-Modified headers.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: FeedIdInputSchema,
      })
      .input(FeedIdInputSchema)
      .mutation(async ({ ctx, input }) => {
        const outcome = await pollFeed(
          ctx.spaceDb,
          ctx.principal,
          ctx.jobTransport,
          input,
          {
            feedFetcher: ctx.feedFetcher,
            nowMs: ctx.nowMs,
          },
        );
        switch (outcome.kind) {
          case "ok":
            return { poll: outcome.poll };
          case "not_found":
            throw new TRPCError({
              code: "NOT_FOUND",
              message: outcome.message,
            });
          default: {
            const exhaustive: never = outcome;
            return exhaustive;
          }
        }
      }),

    importOpml: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/feeds/import-opml" },
        mcp: {
          tool: "feeds_import_opml",
          access: "personal",
          title: "Import OPML Subscriptions",
          description:
            "Imports feeds from an OPML 2.0 document up to the 100-feed Space cap and dispatches async poll jobs.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: FeedImportOpmlInputSchema,
      })
      .input(FeedImportOpmlInputSchema)
      .mutation(async ({ ctx, input }) => {
        if (
          input.defaultProjectId !== undefined &&
          input.defaultProjectId !== null &&
          !principalHasScope(ctx.principal, "projects:write")
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Missing required scope: projects:write",
          });
        }
        const outcome = await importOpmlFeeds(
          ctx.spaceDb,
          ctx.principal,
          ctx.jobTransport,
          input,
        );
        switch (outcome.kind) {
          case "ok":
            return outcome.result;
          case "bad_request":
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: outcome.message,
            });
          case "not_found":
            throw new TRPCError({
              code: "NOT_FOUND",
              message: outcome.message,
            });
          case "conflict":
            throw new TRPCError({
              code: "CONFLICT",
              message: outcome.message,
            });
          default: {
            const exhaustive: never = outcome;
            return exhaustive;
          }
        }
      }),
  }),

  telegram: createTRPCRouter({
    status: scopedProcedure("space:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "GET", path: "/telegram/status" },
        mcp: {
          tool: "telegram_status",
          title: "Get Telegram Bot Link Status",
          description:
            "Returns whether the active Space is linked to the shared Almetia Telegram bot.",
          readOnly: true,
        },
        scope: "space:read",
        lapsedAccess: "allow",
      })
      .query(({ ctx }) =>
        getTelegramStatus(ctx.spaceDb, ctx.principal.spaceId, ctx.telegramDeps),
      ),

    createLinkToken: scopedProcedure("space:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/telegram/link-token" },
        mcp: {
          tool: "telegram_create_link_token",
          title: "Create Telegram Bot Link Token",
          description:
            "Creates a 10-minute single-use /start deep link to connect a private Telegram chat to this Space.",
          readOnly: false,
        },
        scope: "space:write",
        lapsedAccess: "block",
      })
      .mutation(({ ctx }) => {
        requireInteractiveSession(ctx.principal.kind);
        return createTelegramLinkToken(
          ctx.spaceDb,
          ctx.principal.spaceId,
          ctx.telegramDeps,
        );
      }),

    unlink: scopedProcedure("space:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "DELETE", path: "/telegram/link" },
        mcp: {
          tool: "telegram_unlink",
          title: "Unlink Telegram Bot",
          description:
            "Unlinks the connected Telegram chat from this Space and invalidates pending link tokens.",
          readOnly: false,
          destructive: true,
        },
        scope: "space:write",
        lapsedAccess: "allow",
      })
      .mutation(({ ctx }) => {
        requireInteractiveSession(ctx.principal.kind);
        return unlinkTelegramSpace(
          ctx.spaceDb,
          ctx.principal.spaceId,
          ctx.telegramDeps,
        );
      }),
  }),

  digests: createTRPCRouter({
    preview: scopedProcedure("recall:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "GET", path: "/digests/preview" },
        mcp: {
          tool: "digests_preview",
          title: "Preview Study Digest",
          description:
            "Renders a deterministic study digest preview for this Space without sending or recording exposure events.",
          readOnly: true,
          idempotent: true,
        },
        scope: "recall:read",
        lapsedAccess: "allow",
        inputSchema: DigestPreviewInputSchema,
      })
      .input(DigestPreviewInputSchema.default({}))
      .query(({ ctx, input }) =>
        previewSpaceDigest(ctx.spaceDb, ctx.principal, input, ctx.digestDeps),
      ),

    sendTest: scopedProcedure("recall:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/digests/send-test" },
        mcp: {
          tool: "digests_send_test",
          access: "personal",
          title: "Send Test Study Digest",
          description:
            "Sends an isolated test study digest over email or linked Telegram without touching scheduled delivery slots or review events.",
          readOnly: false,
          idempotent: false,
        },
        scope: "recall:write",
        lapsedAccess: "block",
        inputSchema: DigestSendTestInputSchema,
      })
      .input(DigestSendTestInputSchema.default({ channel: "email" }))
      .mutation(({ ctx, input }) =>
        sendTestSpaceDigest(ctx.spaceDb, ctx.principal, input, ctx.digestDeps),
      ),
  }),

  sync: createTRPCRouter({
    pull: scopedProcedure("space:read")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "GET", path: "/sync/pull" },
        mcp: {
          tool: "sync_pull",
          title: "Pull Space Sync Delta",
          description:
            "Returns transaction-safe paged deltas ordered by sync_xid and sync_seq below snapshot xmin.",
          readOnly: true,
        },
        scope: "space:read",
        lapsedAccess: "allow",
        inputSchema: SyncPullInputSchema,
      })
      .input(SyncPullInputSchema.default({ sinceSeq: 0, limit: 100 }))
      .query(async ({ ctx, input }) => {
        const layer = makeSpaceDbLayer(ctx.spaceDb);
        const result = await runDomainEffect(
          withSpaceTxEffect(sessionClaimsForPrincipal(ctx.principal), (tx) =>
            Effect.promise(() =>
              pullSpaceDelta(tx, ctx.principal.spaceId, {
                ...(input.sinceXid !== undefined
                  ? { sinceXid: input.sinceXid }
                  : {}),
                sinceSeq: input.sinceSeq,
                limit: input.limit,
              }),
            ),
          ),
          layer,
        );
        if (!result.ok) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Sync pull failed",
          });
        }
        return result.value;
      }),

    push: scopedProcedure({ anyOf: SYNC_PUSH_WRITE_SCOPES })
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/sync/push" },
        mcp: {
          tool: "sync_push",
          inputSchema: McpSyncPushInputSchema,
          access: "personal",
          title: "Push op-idempotent sync mutations",
          description:
            "Applies up to 100 client-keyed mutations in per-op savepoints with per-op scope checks and conflict reporting.",
          readOnly: false,
        },
        scope: { anyOf: SYNC_PUSH_WRITE_SCOPES },
        lapsedAccess: "block",
        inputSchema: SyncPushInputSchema,
      })
      .input(SyncPushInputSchema)
      .mutation(async ({ ctx, input }) =>
        pushSpaceOps(ctx.spaceDb, ctx.principal, ctx.jobTransport, input),
      ),
  }),

  media: createTRPCRouter({
    createUpload: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/media/uploads" },
        mcp: {
          tool: "media_create_upload",
          access: "personal",
          title: "Reserve Document Media upload",
          description:
            "Reserves a private Space-scoped Document Media upload and returns a short-lived signed upload URL.",
          readOnly: false,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: MediaCreateUploadInputSchema,
      })
      .input(MediaCreateUploadInputSchema)
      .mutation(async ({ ctx, input }) =>
        unwrapMediaOutcome(
          await reserveMediaUpload(
            ctx.spaceDb,
            ctx.principal,
            input,
            ctx.mediaDeps,
          ),
        ),
      ),

    finalize: scopedProcedure("documents:write")
      .meta({
        agentPolicy: { access: "owner_only" },
        rest: { method: "POST", path: "/media/finalize" },
        mcp: {
          tool: "media_finalize",
          access: "personal",
          title: "Finalize Document Media upload",
          description:
            "Verifies uploaded image bytes, enforces byte and format limits, deduplicates within the Space, and publishes ready Document Media.",
          readOnly: false,
          idempotent: true,
        },
        scope: "documents:write",
        lapsedAccess: "block",
        inputSchema: MediaFinalizeInputSchema,
      })
      .input(MediaFinalizeInputSchema)
      .mutation(async ({ ctx, input }) =>
        unwrapMediaOutcome(
          await finalizeMediaUpload(
            ctx.spaceDb,
            ctx.principal,
            input,
            ctx.mediaDeps,
          ),
        ),
      ),

    resolve: scopedProcedure({ anyOf: ["documents:read", "source:read"] })
      .meta({
        agentPolicy: {
          access: "granted",
          operation: "source:read",
          projectTarget: "rls",
        },
        rest: { method: "POST", path: "/media/resolve" },
        mcp: {
          tool: "media_resolve",
          title: "Resolve Document Media URLs",
          description:
            "Returns short-lived 600s signed download URLs for visible ready Document Media in the caller's Space or granted Projects.",
          readOnly: true,
        },
        scope: { anyOf: ["documents:read", "source:read"] },
        lapsedAccess: "allow",
        inputSchema: MediaResolveInputSchema,
      })
      .input(MediaResolveInputSchema)
      .query(async ({ ctx, input }) =>
        unwrapMediaOutcome(
          await resolveMediaUrls(
            ctx.spaceDb,
            ctx.principal,
            input,
            ctx.mediaDeps,
          ),
        ),
      ),
  }),

  extension: createTRPCRouter({
    inspect: scopedProcedure("space:read")
      .meta({
        portalOnly: true,
        reason:
          "Portal /extension/connect consent inspection requires an interactive owner JWT session",
        agentPolicy: { access: "owner_only" },
        lapsedAccess: "allow",
      })
      .input(ExtensionInspectInputSchema)
      .query(({ ctx, input }) =>
        inspectExtensionConnect(ctx.principal, input, ctx.extensionAuthDeps),
      ),

    authorize: scopedProcedure("space:write")
      .meta({
        portalOnly: true,
        reason:
          "Portal /extension/connect PKCE authorization requires an interactive owner JWT session",
        agentPolicy: { access: "owner_only" },
        lapsedAccess: "block",
      })
      .input(ExtensionAuthorizeInputSchema)
      .mutation(({ ctx, input }) =>
        authorizeExtensionConnect(
          ctx.spaceDb,
          ctx.principal,
          input,
          ctx.extensionAuthDeps,
        ),
      ),
  }),
});

function unwrapMediaOutcome<T>(outcome: MediaServiceOutcome<T>): T {
  switch (outcome.kind) {
    case "ok":
      return outcome.value;
    case "bad_request":
      throw new TRPCError({ code: "BAD_REQUEST", message: outcome.message });
    case "payment_required":
      throw new TRPCError({
        code: "PAYMENT_REQUIRED",
        message: outcome.message,
      });
    case "forbidden":
      throw new TRPCError({ code: "FORBIDDEN", message: outcome.message });
    case "not_found":
      throw new TRPCError({ code: "NOT_FOUND", message: outcome.message });
    case "conflict":
      throw new TRPCError({ code: "CONFLICT", message: outcome.message });
    case "upstream_error":
      throw new TRPCError({
        code: outcome.status === 503 ? "SERVICE_UNAVAILABLE" : "BAD_GATEWAY",
        message: outcome.message,
      });
    default: {
      const exhaustive: never = outcome;
      return exhaustive;
    }
  }
}

export type AppRouter = typeof appRouter;
