import { createHash } from "node:crypto";
import {
  AppleBooksImportPayloadSchema,
  type CanonicalImportBatch,
  detectAttachmentFormat,
  extractInboxSlugFromRecipients,
  GooglePlayBooksFormatSchema,
  type InboundNewsletterPayload,
  InboundNewsletterPayloadSchema,
  InstapaperFormatSchema,
  KoboImportPayloadSchema,
  matchesEmailAllowlist,
  PocketFormatSchema,
  parseAppleBooksAnnotations,
  parseGooglePlayBooksExport,
  parseInboundNewsletter,
  parseInstapaperExport,
  parseKindleClippings,
  parseKindleNotebookHighlightsHtml,
  parseKoboBookmarks,
  parseOpmlDocument,
  parsePocketExport,
  parseReadwiseCsv,
  parseReadwiseReaderV3,
  parseReadwiseV2Export,
} from "@almetia/connectors";
import {
  type AlmetiaDb,
  bootSpaceDb,
  captureEvents,
  captureUploads,
  chunks,
  documentSnapshots,
  documents,
  highlights,
  knowledgeLinks,
  notes,
  projectItems,
  projects,
  type SpaceDb,
  withSpaceTransaction,
} from "@almetia/db";
import { embedTextsWithFallback } from "@almetia/domain-ai";
import {
  attachDocumentsToProjectInTx,
  buildEmailImportBatchWithAttachments,
  canonicalizeUrl,
  chunkMarkdown,
  type DownloadAttachmentBytesFn,
  type FetchEmailAttachmentsFn,
  fetchResendEmailAttachments,
  finalizePersistedSnapshotMedia,
  findDocumentByCanonicalUrl,
  insertOpmlFeedSourcesInTx,
  linkStagedEmbeddedMedia,
  materializeFeedEntryDocumentInTx,
  materializeTelegramTextHighlightInTx,
  materializeTelegramUrlsInTx,
  parseResendEmailAttachmentList,
  type PersistedSnapshotMediaTarget,
  persistImportBatch,
  type RehostStorageClient,
  type ResendEmailAttachmentMeta,
  resolveEmailProjectAliasInTx,
  RetryableAttachmentDownloadError,
  sanitizeMarkdown,
  type StagedEmbeddedMediaBatch,
  stageEmbeddedMediaForBatch,
  TelegramCapturePayloadSchema,
  TITLE_SOURCE_URL_FALLBACK,
  TITLE_SOURCE_USER,
} from "@almetia/domain-ingestion";
import {
  dispatchJobResult,
  JOB_SCHEMAS,
  type JobTransport,
  selectTransport,
} from "@almetia/jobs";
import { logError, logInfo } from "@almetia/logger";
import {
  type CaptureProvider,
  CaptureProviderSchema,
  collectUniqueNoteLinks,
  DEFAULT_CAPTURE_PURGE_DAYS,
  HighlightAnchorSchema,
  MAX_OPML_XML_BYTES,
  NoteLinkInputSchema,
  parseSpaceSettings,
  type PreparedHighlight,
  prepareHighlight,
  slugifyNoteTitle,
  type SpaceSettings,
  StandaloneHighlightCreateInputSchema,
  TriageStateSchema,
  USER_KNOWLEDGE_RELATIONS,
} from "@almetia/schemas";
import { schedules, schemaTask } from "@trigger.dev/sdk/v3";
import { and, asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  almetiaDbQueue,
  type CacheDocumentDeps,
  executeCacheDocumentUrl,
} from "./documents";

export interface CaptureReplayPayload {
  readonly spaceId: string;
  readonly captureEventId: string;
  readonly claimToken: string;
}

export interface ReplayResendReceivedEmail {
  readonly id: string;
  readonly from?: string | undefined;
  readonly to?: string | readonly string[] | undefined;
  readonly cc?: readonly string[] | undefined;
  readonly bcc?: readonly string[] | undefined;
  readonly received_for?: readonly string[] | undefined;
  readonly subject?: string | null | undefined;
  readonly html?: string | null | undefined;
  readonly text?: string | null | undefined;
  readonly message_id?: string | null | undefined;
  readonly created_at?: string | null | undefined;
  readonly attachments?: readonly unknown[] | undefined;
}

export type ReplayFetchReceivedEmailFn = (
  emailId: string,
) => Promise<ReplayResendReceivedEmail>;

export interface CaptureReplayDeps extends CacheDocumentDeps {
  readonly fetchReceivedEmail?: ReplayFetchReceivedEmailFn;
  readonly fetchEmailAttachments?: FetchEmailAttachmentsFn;
  readonly downloadAttachmentBytes?: DownloadAttachmentBytesFn;
  readonly resendApiKey?: string;
  readonly jobTransport?: JobTransport;
  readonly mediaStorage?: RehostStorageClient | null | undefined;
}

export type CaptureReplayResult =
  | {
      readonly outcome: "completed";
      readonly captureEventId: string;
      readonly resultDocumentId?: string | null;
      readonly resultHighlightId?: string | null;
      readonly resultNoteId?: string | null;
    }
  | {
      readonly outcome: "failed";
      readonly captureEventId: string;
      readonly errorCode: string;
      readonly errorMessage: string;
    }
  | {
      readonly outcome: "processing";
      readonly captureEventId: string;
      readonly resultDocumentId: string;
    }
  | {
      readonly outcome: "discarded";
      readonly captureEventId: string;
      readonly reason: string;
    }
  | {
      readonly outcome: "fenced_out";
      readonly captureEventId: string;
    }
  | {
      readonly outcome: "not_found";
      readonly captureEventId: string;
    };

const WebClipPayloadSchema = z.object({
  url: z.url(),
  title: z.string().min(1).max(500).nullable().optional(),
  readingStatus: TriageStateSchema.default("inbox"),
  requestedProjectId: z.uuid().nullable().optional(),
  fallbackToInbox: z.boolean().default(true),
});

const HighlightPayloadSchema = z.object({
  documentId: z.uuid(),
  text: z.string().min(1).max(20_000),
  note: z.string().max(20_000).nullable().optional(),
  color: z.string().max(32).nullable().optional(),
  locationStart: z.string().max(128).nullable().optional(),
  locationEnd: z.string().max(128).nullable().optional(),
  chapter: z.string().max(256).nullable().optional(),
  anchor: HighlightAnchorSchema.nullable().optional(),
});

const StandaloneHighlightPayloadSchema =
  StandaloneHighlightCreateInputSchema.extend({
    kind: z.literal("standalone_highlight").optional(),
  });

const NotePayloadSchema = z.object({
  noteId: z.uuid().optional(),
  createOnly: z.boolean().optional(),
  title: z.string().min(1).max(300),
  slug: z.string().min(1).max(120).optional(),
  bodyMarkdown: z.string().max(200_000).default(""),
  links: z.array(NoteLinkInputSchema).max(50).optional(),
});

const ReadwisePayloadSchema = z.object({
  format: z.enum(["v2_json", "csv", "reader_v3"]),
  payload: z.unknown().optional(),
  uploadId: z.uuid().optional(),
});

const KindleClippingsPayloadSchema = z.object({
  clippingsText: z.string().min(1).optional(),
  uploadId: z.uuid().optional(),
});

const KindleCloudPayloadSchema = z.object({
  asin: z.string().min(1),
  title: z.string().min(1),
  author: z.string().nullable().optional(),
  annotationsHtml: z.string().min(1).optional(),
  uploadId: z.uuid().optional(),
});

const RssCapturePayloadSchema = z.object({
  sourceId: z.uuid(),
  feedUrl: z.string().min(1),
  entryKey: z.string().min(1),
  title: z.string().min(1),
  url: z.string().nullable().optional(),
  author: z.string().nullable().optional(),
  publishedAt: z.string().nullable().optional(),
  markdownBody: z.string().default(""),
  wordCount: z.number().int().nonnegative().default(0),
  needsFullFetch: z.boolean().default(false),
  defaultProjectId: z.uuid().nullable().optional(),
});

const OpmlCapturePayloadSchema = z.object({
  opmlXml: z.string().min(1).optional(),
  uploadId: z.uuid().optional(),
  defaultProjectId: z.uuid().nullable().optional(),
});

const EmailRecipientsSchema = z.union([
  z.string().min(1),
  z.array(z.string().min(1)),
]);

const ResendEnvelopeEmailPayloadSchema = z.object({
  emailId: z.string().min(1),
  from: z.string().min(1),
  to: EmailRecipientsSchema,
  subject: z.string().nullable().optional(),
  html: z.string().nullable().optional(),
  text: z.string().nullable().optional(),
  messageId: z.string().nullable().optional(),
  receivedAt: z.string().nullable().optional(),
  attachments: z.array(z.unknown()).optional(),
});

const EmailPayloadSchema = z.union([
  z.object({
    newsletter: InboundNewsletterPayloadSchema,
    attachments: z.array(z.unknown()).optional(),
  }),
  ResendEnvelopeEmailPayloadSchema,
]);

const ReplayResendReceivedEmailSchema = z.object({
  id: z.string().min(1),
  from: z.string().min(1).optional(),
  to: EmailRecipientsSchema.optional(),
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional(),
  received_for: z.array(z.string()).optional(),
  subject: z.string().nullable().optional(),
  html: z.string().nullable().optional(),
  text: z.string().nullable().optional(),
  message_id: z.string().nullable().optional(),
  created_at: z.string().nullable().optional(),
  attachments: z.array(z.unknown()).optional(),
});

async function fetchResendReceivedEmailForReplay(
  emailId: string,
  apiKey: string,
): Promise<ReplayResendReceivedEmail> {
  const response = await fetch(
    `https://api.resend.com/emails/receiving/${encodeURIComponent(emailId)}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
    },
  );
  if (!response.ok) {
    throw new Error(
      `Resend Receiving API returned HTTP ${String(response.status)}`,
    );
  }
  const body: unknown = await response.json();
  return ReplayResendReceivedEmailSchema.parse(body);
}

function normalizeEmailRecipients(
  value: string | readonly string[] | undefined,
): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return [...value];
  return [];
}

const SqlUpdatedIdSchema = z.object({ id: z.string() });
const SqlPurgedCountSchema = z.object({
  purged_count: z.coerce.number().int().nonnegative(),
});

class CaptureFencedOutError extends Error {
  constructor() {
    super("Capture Event claim fenced out");
    this.name = "CaptureFencedOutError";
  }
}

class CaptureReplayRejectedError extends Error {
  readonly errorCode: string;
  constructor(errorCode: string, message: string) {
    super(message);
    this.name = "CaptureReplayRejectedError";
    this.errorCode = errorCode;
  }
}

function matchesStandaloneReplayPayload(
  existing: typeof highlights.$inferSelect,
  prepared: PreparedHighlight,
): boolean {
  return (
    existing.text === prepared.text &&
    existing.note === prepared.note &&
    existing.color === prepared.color &&
    existing.provenance === prepared.originColumns.provenance &&
    existing.attributedTo === prepared.originColumns.attributedTo &&
    existing.attributedWork === prepared.originColumns.attributedWork &&
    existing.attributedUrl === prepared.originColumns.attributedUrl &&
    existing.attributedLocator === prepared.originColumns.attributedLocator
  );
}

async function embedReplaySearchText(text: string): Promise<readonly number[]> {
  const vectors = await embedTextsWithFallback([text]);
  return vectors[0] ?? [];
}

async function resolveReplayDestinationProject(
  tx: AlmetiaDb,
  spaceId: string,
  requestedProjectId: string | null,
  fallbackToInbox: boolean,
  initialResolvedToInbox: boolean,
): Promise<{
  readonly activeProjectId: string | null;
  readonly resolvedToInbox: boolean;
}> {
  if (requestedProjectId === null) {
    return {
      activeProjectId: null,
      resolvedToInbox: initialResolvedToInbox,
    };
  }
  const projRows = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.spaceId, spaceId),
        eq(projects.id, requestedProjectId),
        isNull(projects.deletedAt),
      ),
    )
    .limit(1)
    .for("share");
  if (projRows[0] !== undefined) {
    return {
      activeProjectId: projRows[0].id,
      resolvedToInbox: initialResolvedToInbox,
    };
  }
  if (fallbackToInbox) {
    return {
      activeProjectId: null,
      resolvedToInbox: true,
    };
  }
  throw new CaptureReplayRejectedError(
    "project_not_found",
    "Destination Project not found",
  );
}

async function resolveReplayAvailableSlug(
  tx: AlmetiaDb,
  spaceId: string,
  title: string,
): Promise<string> {
  const baseSlug = slugifyNoteTitle(title);
  const existing = await tx
    .select({ slug: notes.slug })
    .from(notes)
    .where(
      and(
        eq(notes.spaceId, spaceId),
        isNull(notes.deletedAt),
        or(
          eq(notes.slug, baseSlug),
          sql`${notes.slug} like ${`${baseSlug}-%`}`,
        ),
      ),
    );
  const taken = new Set(existing.map((row) => row.slug));
  if (!taken.has(baseSlug)) return baseSlug;
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = `${baseSlug}-${String(suffix)}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw new Error("Could not allocate unique Note slug");
}

async function lookupSpaceIdentity(
  spaceDb: SpaceDb,
  spaceId: string,
): Promise<{
  readonly ownerId: string;
  readonly inboxSlugs: ReadonlySet<string>;
  readonly settings: SpaceSettings;
} | null> {
  const rows = await spaceDb.client<
    {
      readonly owner_id: string;
      readonly inbox_slug: string;
      readonly settings: unknown;
    }[]
  >`
    select owner_id, inbox_slug, settings from public.spaces where id = ${spaceId} limit 1
  `;
  const row = rows[0];
  if (row === undefined) return null;
  const historicalRows = await spaceDb.client<
    { readonly inbox_slug: string }[]
  >`
    select inbox_slug from private.space_inbox_slugs where space_id = ${spaceId}
  `;
  const inboxSlugs = new Set<string>([row.inbox_slug]);
  for (const item of historicalRows) {
    inboxSlugs.add(item.inbox_slug);
  }
  return {
    ownerId: row.owner_id,
    inboxSlugs,
    settings: parseSpaceSettings(row.settings),
  };
}

async function finishCaptureComplete(
  tx: AlmetiaDb,
  input: {
    readonly spaceId: string;
    readonly eventId: string;
    readonly claimToken: string;
    readonly resultDocumentId?: string | null;
    readonly resultHighlightId?: string | null;
    readonly resultNoteId?: string | null;
    readonly resultSummary?: Readonly<Record<string, unknown>> | null;
    readonly resolvedToInbox: boolean;
  },
): Promise<boolean> {
  const resultSummaryJson =
    input.resultSummary !== undefined && input.resultSummary !== null
      ? JSON.stringify(input.resultSummary)
      : null;
  const raw = await tx.execute(sql`
    select id::text as id
    from public.complete_capture_event(
      ${input.spaceId}::uuid,
      ${input.eventId}::uuid,
      ${input.claimToken}::uuid,
      ${input.resultDocumentId ?? null}::uuid,
      ${input.resultHighlightId ?? null}::uuid,
      ${input.resultNoteId ?? null}::uuid,
      ${input.resolvedToInbox}::boolean,
      false::boolean,
      ${resultSummaryJson}::jsonb
    )
  `);
  return z.array(SqlUpdatedIdSchema).parse(Array.from(raw)).length > 0;
}

async function finishCaptureFailed(
  tx: AlmetiaDb,
  input: {
    readonly spaceId: string;
    readonly eventId: string;
    readonly claimToken: string;
    readonly errorCode: string;
    readonly errorMessage: string;
    readonly resolvedToInbox: boolean;
  },
): Promise<boolean> {
  const raw = await tx.execute(sql`
    select id::text as id
    from public.fail_capture_event(
      ${input.spaceId}::uuid,
      ${input.eventId}::uuid,
      ${input.claimToken}::uuid,
      ${input.errorCode}::text,
      ${input.errorMessage}::text,
      ${input.resolvedToInbox}::boolean,
      false::boolean
    )
  `);
  return z.array(SqlUpdatedIdSchema).parse(Array.from(raw)).length > 0;
}

async function finishCaptureDiscarded(
  tx: AlmetiaDb,
  input: {
    readonly spaceId: string;
    readonly eventId: string;
    readonly claimToken: string;
  },
): Promise<boolean> {
  const raw = await tx.execute(sql`
    select id::text as id
    from public.discard_claimed_capture_event(
      ${input.spaceId}::uuid,
      ${input.eventId}::uuid,
      ${input.claimToken}::uuid
    )
  `);
  return z.array(SqlUpdatedIdSchema).parse(Array.from(raw)).length > 0;
}

function stripCaptureEnvelopeKind(
  payload: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(payload).filter(
      ([key]) => key !== "kind" && key !== "uploadId" && key !== "uploadSha256",
    ),
  );
}

interface ReplayLoadedUpload {
  readonly filename: string;
  readonly contentText: string;
  readonly contentType: string;
}

const UploadEnvelopeNewsletterHeaderSchema = z.object({
  from: z.string().min(1),
  to: EmailRecipientsSchema,
  subject: z.string().min(1).max(500),
  messageId: z.string().max(300).nullable().optional(),
  canonicalUrl: z.url().nullable().optional(),
  receivedAt: z.string().nullable().optional(),
});

async function parseImportBatchFromCapture(
  provider: CaptureProvider,
  payload: Readonly<Record<string, unknown>>,
  loadedUpload: ReplayLoadedUpload | null,
): Promise<CanonicalImportBatch | null> {
  switch (provider) {
    case "readwise": {
      const parsed = ReadwisePayloadSchema.parse(payload);
      const rawData: unknown =
        loadedUpload !== null
          ? parsed.format === "csv"
            ? loadedUpload.contentText
            : JSON.parse(loadedUpload.contentText)
          : parsed.payload;
      if (parsed.format === "v2_json") {
        return parseReadwiseV2Export(rawData);
      }
      if (parsed.format === "csv") {
        if (typeof rawData !== "string") {
          throw new Error("CSV payload must be a string");
        }
        return parseReadwiseCsv(rawData);
      }
      return parseReadwiseReaderV3(rawData);
    }
    case "kindle_clippings": {
      const parsed = KindleClippingsPayloadSchema.parse(payload);
      const text = loadedUpload?.contentText ?? parsed.clippingsText;
      if (text === undefined) {
        throw new Error("Missing Kindle clippings payload");
      }
      return parseKindleClippings(text);
    }
    case "kindle_cloud": {
      const parsed = KindleCloudPayloadSchema.parse(payload);
      const annotationsHtml =
        loadedUpload?.contentText ?? parsed.annotationsHtml;
      if (annotationsHtml === undefined) {
        throw new Error("Missing Kindle Cloud HTML payload");
      }
      const parsedHighlights = parseKindleNotebookHighlightsHtml(
        annotationsHtml,
        parsed.asin,
      );
      return {
        sourceKind: "kindle_cloud",
        sourceName: "Kindle Cloud Notebook",
        documents: [
          {
            kind: "book",
            title: parsed.title,
            author: parsed.author ?? null,
            canonicalUrl: null,
            asin: parsed.asin,
            externalId: `kindle:${parsed.asin}`,
            readingStatus: "archived",
            brainStatus: "evergreen",
            tags: [],
            htmlContent: null,
            highlights: parsedHighlights,
          },
        ],
      };
    }
    case "apple_books": {
      const rawData: unknown =
        loadedUpload !== null
          ? JSON.parse(loadedUpload.contentText)
          : stripCaptureEnvelopeKind(payload);
      return parseAppleBooksAnnotations(
        AppleBooksImportPayloadSchema.parse(rawData),
      );
    }
    case "kobo": {
      const rawData: unknown =
        loadedUpload !== null
          ? JSON.parse(loadedUpload.contentText)
          : stripCaptureEnvelopeKind(payload);
      return parseKoboBookmarks(KoboImportPayloadSchema.parse(rawData));
    }
    case "google_play_books": {
      const meta = z
        .object({
          format: GooglePlayBooksFormatSchema,
          filename: z.string().optional(),
          contentText: z.string().optional(),
          contentBase64: z.string().optional(),
        })
        .parse(payload);
      const filename = meta.filename ?? loadedUpload?.filename;
      if (meta.format === "docx") {
        const contentBase64 = loadedUpload?.contentText ?? meta.contentBase64;
        if (contentBase64 === undefined) {
          throw new Error("Missing Google Play Books DOCX payload");
        }
        return parseGooglePlayBooksExport({
          format: "docx",
          ...(filename !== undefined ? { filename } : {}),
          contentBase64,
        });
      }
      const contentText = loadedUpload?.contentText ?? meta.contentText;
      if (contentText === undefined) {
        throw new Error("Missing Google Play Books Notes payload");
      }
      return parseGooglePlayBooksExport({
        format: meta.format,
        ...(filename !== undefined ? { filename } : {}),
        contentText,
      });
    }
    case "pocket": {
      const meta = z
        .object({
          format: PocketFormatSchema,
          contentText: z.string().optional(),
        })
        .parse(payload);
      const contentText = loadedUpload?.contentText ?? meta.contentText;
      if (contentText === undefined) {
        throw new Error("Missing Pocket export payload");
      }
      return parsePocketExport({
        format: meta.format,
        contentText,
      });
    }
    case "instapaper": {
      const meta = z
        .object({
          format: InstapaperFormatSchema,
          contentText: z.string().optional(),
        })
        .parse(payload);
      const contentText = loadedUpload?.contentText ?? meta.contentText;
      if (contentText === undefined) {
        throw new Error("Missing Instapaper export payload");
      }
      return parseInstapaperExport({
        format: meta.format,
        contentText,
      });
    }
    case "newsletter": {
      if (loadedUpload !== null) {
        const headerParsed =
          UploadEnvelopeNewsletterHeaderSchema.safeParse(payload);
        if (headerParsed.success) {
          const isHtml = loadedUpload.contentType
            .toLowerCase()
            .includes("html");
          return parseInboundNewsletter(
            InboundNewsletterPayloadSchema.parse({
              from: headerParsed.data.from,
              to: headerParsed.data.to,
              subject: headerParsed.data.subject,
              ...(isHtml
                ? { html: loadedUpload.contentText }
                : { text: loadedUpload.contentText }),
              messageId: headerParsed.data.messageId ?? null,
              canonicalUrl: headerParsed.data.canonicalUrl ?? null,
              receivedAt: headerParsed.data.receivedAt ?? null,
            }),
          ).batch;
        }
        return parseInboundNewsletter(
          InboundNewsletterPayloadSchema.parse(
            JSON.parse(loadedUpload.contentText),
          ),
        ).batch;
      }
      return parseInboundNewsletter(
        InboundNewsletterPayloadSchema.parse(stripCaptureEnvelopeKind(payload)),
      ).batch;
    }
    case "email":
    case "web_clip":
    case "ios_share":
    case "api":
    case "highlight":
    case "standalone_highlight":
    case "note":
    case "rss":
    case "opml":
    case "telegram":
      return null;
    default: {
      const exhaustive: never = provider;
      return exhaustive;
    }
  }
}

export async function executeCaptureReplay(
  payload: CaptureReplayPayload,
  deps: CaptureReplayDeps,
): Promise<CaptureReplayResult> {
  const spaceIdentity = await lookupSpaceIdentity(
    deps.spaceDb,
    payload.spaceId,
  );
  if (spaceIdentity === null) {
    return { outcome: "not_found", captureEventId: payload.captureEventId };
  }
  const { ownerId, inboxSlugs, settings } = spaceIdentity;

  const loaded = await withSpaceTransaction(
    deps.spaceDb,
    { userId: ownerId, role: "authenticated" },
    async (tx) => {
      const rows = await tx
        .select()
        .from(captureEvents)
        .where(
          and(
            eq(captureEvents.spaceId, payload.spaceId),
            eq(captureEvents.id, payload.captureEventId),
          ),
        )
        .limit(1);
      return rows[0] ?? null;
    },
  );

  if (loaded === null) {
    return { outcome: "not_found", captureEventId: payload.captureEventId };
  }
  if (
    loaded.state !== "processing" ||
    loaded.claimToken !== payload.claimToken
  ) {
    return { outcome: "fenced_out", captureEventId: payload.captureEventId };
  }
  if (loaded.payload === null) {
    const failed = await withSpaceTransaction(
      deps.spaceDb,
      { userId: ownerId, role: "authenticated" },
      (tx) =>
        finishCaptureFailed(tx, {
          spaceId: payload.spaceId,
          eventId: payload.captureEventId,
          claimToken: payload.claimToken,
          errorCode: "payload_purged",
          errorMessage: "Capture payload is no longer available for replay",
          resolvedToInbox: loaded.resolvedToInbox,
        }),
    );
    return failed
      ? {
          outcome: "failed",
          captureEventId: payload.captureEventId,
          errorCode: "payload_purged",
          errorMessage: "Capture payload is no longer available for replay",
        }
      : { outcome: "fenced_out", captureEventId: payload.captureEventId };
  }

  const provider = CaptureProviderSchema.parse(loaded.provider);

  try {
    if (
      provider === "web_clip" ||
      provider === "ios_share" ||
      provider === "api"
    ) {
      const clip = WebClipPayloadSchema.parse(loaded.payload);
      const canonicalUrl = canonicalizeUrl(clip.url);

      const prepared = await withSpaceTransaction(
        deps.spaceDb,
        { userId: ownerId, role: "authenticated" },
        async (tx) => {
          const requestedProjectId =
            loaded.destinationProjectId ?? clip.requestedProjectId ?? null;
          let activeProjectId: string | null = null;
          let resolvedToInbox = loaded.resolvedToInbox;
          if (requestedProjectId !== null) {
            const projRows = await tx
              .select({ id: projects.id })
              .from(projects)
              .where(
                and(
                  eq(projects.spaceId, payload.spaceId),
                  eq(projects.id, requestedProjectId),
                  isNull(projects.deletedAt),
                ),
              )
              .limit(1)
              .for("share");
            if (projRows[0] !== undefined) {
              activeProjectId = projRows[0].id;
            } else if (clip.fallbackToInbox || loaded.fallbackToInbox) {
              resolvedToInbox = true;
            } else {
              throw new Error("Destination Project not found");
            }
          }

          let documentId = loaded.resultDocumentId;
          if (documentId === null) {
            documentId =
              (
                await findDocumentByCanonicalUrl(
                  tx,
                  payload.spaceId,
                  canonicalUrl,
                )
              )?.id ?? null;
            if (
              documentId !== null &&
              loaded.grantId !== null &&
              activeProjectId !== null
            ) {
              const existingMembership = await tx
                .select({ id: projectItems.id })
                .from(projectItems)
                .where(
                  and(
                    eq(projectItems.spaceId, payload.spaceId),
                    eq(projectItems.projectId, activeProjectId),
                    eq(projectItems.documentId, documentId),
                    isNull(projectItems.deletedAt),
                  ),
                )
                .limit(1);
              if (existingMembership[0] === undefined) {
                throw new CaptureReplayRejectedError(
                  "document_outside_grant",
                  "URL already exists outside the granted Project",
                );
              }
            }
          }
          if (documentId === null) {
            const [created] = await tx
              .insert(documents)
              .values({
                spaceId: payload.spaceId,
                kind: "web",
                title: clip.title ?? canonicalUrl,
                canonicalUrl,
                readingStatus: clip.readingStatus,
                brainStatus: "none",
                fetchStatus: "pending",
                metadata: {
                  titleSource:
                    clip.title !== undefined && clip.title !== null
                      ? TITLE_SOURCE_USER
                      : TITLE_SOURCE_URL_FALLBACK,
                },
              })
              .returning({ id: documents.id });
            if (created === undefined) {
              throw new Error("Failed to create Document during replay");
            }
            documentId = created.id;
          } else {
            await tx
              .update(documents)
              .set({ fetchStatus: "pending", fetchError: null })
              .where(
                and(
                  eq(documents.spaceId, payload.spaceId),
                  eq(documents.id, documentId),
                  eq(documents.fetchStatus, "failed"),
                  or(
                    isNull(documents.fetchError),
                    ne(documents.fetchError, "blocked_target"),
                  ),
                  isNull(documents.deletedAt),
                ),
              );
          }

          if (activeProjectId !== null) {
            await tx
              .insert(projectItems)
              .values({
                spaceId: payload.spaceId,
                projectId: activeProjectId,
                documentId,
                highlightId: null,
                noteId: null,
              })
              .onConflictDoNothing();
          }

          const rawLinked = await tx.execute(sql`
            select id::text as id
            from public.link_capture_event_result(
              ${payload.spaceId}::uuid,
              ${payload.captureEventId}::uuid,
              ${payload.claimToken}::uuid,
              ${documentId}::uuid,
              ${resolvedToInbox}::boolean,
              ${activeProjectId === null && loaded.destinationProjectId !== null}::boolean,
              300::integer
            )
          `);
          const stillActive =
            z.array(SqlUpdatedIdSchema).parse(Array.from(rawLinked)).length > 0;
          if (!stillActive) {
            throw new CaptureFencedOutError();
          }
          return { documentId, resolvedToInbox };
        },
      );

      const settled = await executeCacheDocumentUrl(
        { spaceId: payload.spaceId, documentId: prepared.documentId },
        deps,
      );

      const finalRow = await withSpaceTransaction(
        deps.spaceDb,
        { userId: ownerId, role: "authenticated" },
        async (tx) => {
          const rows = await tx
            .select({ state: captureEvents.state })
            .from(captureEvents)
            .where(
              and(
                eq(captureEvents.spaceId, payload.spaceId),
                eq(captureEvents.id, payload.captureEventId),
              ),
            )
            .limit(1);
          if (rows[0]?.state === "completed") {
            return "completed" as const;
          }
          if (rows[0]?.state === "discarded") {
            return "fenced_out" as const;
          }
          if (settled.status === "ready") {
            const ok = await finishCaptureComplete(tx, {
              spaceId: payload.spaceId,
              eventId: payload.captureEventId,
              claimToken: payload.claimToken,
              resultDocumentId: prepared.documentId,
              resolvedToInbox: prepared.resolvedToInbox,
            });
            return ok ? ("completed" as const) : ("fenced_out" as const);
          }
          if (settled.error === "already_fetching") {
            const docStatusRows = await tx
              .select({
                fetchStatus: documents.fetchStatus,
                fetchError: documents.fetchError,
              })
              .from(documents)
              .where(
                and(
                  eq(documents.spaceId, payload.spaceId),
                  eq(documents.id, prepared.documentId),
                  isNull(documents.deletedAt),
                ),
              )
              .limit(1);
            const currentDoc = docStatusRows[0];
            if (currentDoc?.fetchStatus === "ready") {
              const ok = await finishCaptureComplete(tx, {
                spaceId: payload.spaceId,
                eventId: payload.captureEventId,
                claimToken: payload.claimToken,
                resultDocumentId: prepared.documentId,
                resolvedToInbox: prepared.resolvedToInbox,
              });
              return ok ? ("completed" as const) : ("fenced_out" as const);
            }
            if (currentDoc?.fetchStatus === "failed") {
              const errorReason = currentDoc.fetchError ?? "fetch_failed";
              const failOk = await finishCaptureFailed(tx, {
                spaceId: payload.spaceId,
                eventId: payload.captureEventId,
                claimToken: payload.claimToken,
                errorCode: errorReason,
                errorMessage: errorReason,
                resolvedToInbox: prepared.resolvedToInbox,
              });
              return failOk ? ("failed" as const) : ("fenced_out" as const);
            }
            return "processing" as const;
          }
          const failOk = await finishCaptureFailed(tx, {
            spaceId: payload.spaceId,
            eventId: payload.captureEventId,
            claimToken: payload.claimToken,
            errorCode: settled.error,
            errorMessage: settled.error,
            resolvedToInbox: prepared.resolvedToInbox,
          });
          return failOk ? ("failed" as const) : ("fenced_out" as const);
        },
      );

      if (finalRow === "completed") {
        return {
          outcome: "completed",
          captureEventId: payload.captureEventId,
          resultDocumentId: prepared.documentId,
        };
      }
      if (finalRow === "processing") {
        return {
          outcome: "processing",
          captureEventId: payload.captureEventId,
          resultDocumentId: prepared.documentId,
        };
      }
      if (finalRow === "fenced_out") {
        return {
          outcome: "fenced_out",
          captureEventId: payload.captureEventId,
        };
      }
      return {
        outcome: "failed",
        captureEventId: payload.captureEventId,
        errorCode:
          settled.status === "failed" ? settled.error : "replay_failed",
        errorMessage:
          settled.status === "failed" ? settled.error : "Capture replay failed",
      };
    }

    if (provider === "note") {
      const noteInput = NotePayloadSchema.parse(loaded.payload);
      const searchable = `${noteInput.title}\n\n${noteInput.bodyMarkdown}`;
      const embedding = await embedReplaySearchText(searchable);
      return await withSpaceTransaction(
        deps.spaceDb,
        { userId: ownerId, role: "authenticated" },
        async (tx) => {
          const { activeProjectId, resolvedToInbox } =
            await resolveReplayDestinationProject(
              tx,
              payload.spaceId,
              loaded.destinationProjectId,
              loaded.fallbackToInbox,
              loaded.resolvedToInbox,
            );
          const createOnly =
            loaded.grantId !== null || noteInput.createOnly === true;
          let noteId: string | undefined;
          if (createOnly) {
            let resolvedSlug: string;
            if (noteInput.slug !== undefined) {
              const colliding = await tx
                .select({ id: notes.id })
                .from(notes)
                .where(
                  and(
                    eq(notes.spaceId, payload.spaceId),
                    eq(notes.slug, noteInput.slug),
                    isNull(notes.deletedAt),
                  ),
                )
                .limit(1);
              if (colliding[0] !== undefined) {
                throw new CaptureReplayRejectedError(
                  "slug_conflict",
                  "A Note with this slug already exists",
                );
              }
              resolvedSlug = noteInput.slug;
            } else {
              resolvedSlug = await resolveReplayAvailableSlug(
                tx,
                payload.spaceId,
                noteInput.title,
              );
            }
            const [inserted] = await tx
              .insert(notes)
              .values({
                spaceId: payload.spaceId,
                title: noteInput.title,
                slug: resolvedSlug,
                bodyMarkdown: noteInput.bodyMarkdown,
              })
              .returning({ id: notes.id });
            if (inserted === undefined) {
              throw new Error("Failed to replay Note capture");
            }
            noteId = inserted.id;
          } else if (noteInput.noteId !== undefined) {
            const targetSlug =
              noteInput.slug ??
              (await resolveReplayAvailableSlug(
                tx,
                payload.spaceId,
                noteInput.title,
              ));
            const byId = await tx
              .select({ id: notes.id, slug: notes.slug })
              .from(notes)
              .where(
                and(
                  eq(notes.spaceId, payload.spaceId),
                  eq(notes.id, noteInput.noteId),
                  isNull(notes.deletedAt),
                ),
              )
              .limit(1)
              .for("update");
            if (byId[0] === undefined) {
              throw new CaptureReplayRejectedError(
                "note_not_found",
                "Note not found",
              );
            }
            if (byId[0].slug !== targetSlug) {
              const colliding = await tx
                .select({ id: notes.id })
                .from(notes)
                .where(
                  and(
                    eq(notes.spaceId, payload.spaceId),
                    eq(notes.slug, targetSlug),
                    ne(notes.id, byId[0].id),
                    isNull(notes.deletedAt),
                  ),
                )
                .limit(1);
              if (colliding[0] !== undefined) {
                throw new CaptureReplayRejectedError(
                  "slug_conflict",
                  "A Note with this slug already exists",
                );
              }
            }
            await tx
              .update(notes)
              .set({
                title: noteInput.title,
                slug: targetSlug,
                bodyMarkdown: noteInput.bodyMarkdown,
              })
              .where(
                and(
                  eq(notes.spaceId, payload.spaceId),
                  eq(notes.id, byId[0].id),
                ),
              );
            noteId = byId[0].id;
          } else {
            const targetSlug =
              noteInput.slug ??
              (await resolveReplayAvailableSlug(
                tx,
                payload.spaceId,
                noteInput.title,
              ));
            const existingNotes = await tx
              .select({ id: notes.id })
              .from(notes)
              .where(
                and(
                  eq(notes.spaceId, payload.spaceId),
                  eq(notes.slug, targetSlug),
                  isNull(notes.deletedAt),
                ),
              )
              .limit(1)
              .for("update");
            noteId = existingNotes[0]?.id;
            if (noteId !== undefined) {
              await tx
                .update(notes)
                .set({
                  title: noteInput.title,
                  bodyMarkdown: noteInput.bodyMarkdown,
                })
                .where(
                  and(eq(notes.spaceId, payload.spaceId), eq(notes.id, noteId)),
                );
            } else {
              const [inserted] = await tx
                .insert(notes)
                .values({
                  spaceId: payload.spaceId,
                  title: noteInput.title,
                  slug: targetSlug,
                  bodyMarkdown: noteInput.bodyMarkdown,
                })
                .returning({ id: notes.id });
              if (inserted === undefined) {
                throw new Error("Failed to replay Note capture");
              }
              noteId = inserted.id;
            }
          }

          const lockedNote = await tx
            .select({ id: notes.id })
            .from(notes)
            .where(
              and(
                eq(notes.spaceId, payload.spaceId),
                eq(notes.id, noteId),
                isNull(notes.deletedAt),
              ),
            )
            .limit(1)
            .for("update");
          if (lockedNote[0] === undefined) {
            throw new CaptureReplayRejectedError(
              "note_not_found",
              "Note not found",
            );
          }

          const desiredLinks = collectUniqueNoteLinks(
            noteInput.bodyMarkdown,
            noteInput.links,
          );
          const docIds = Array.from(
            new Set(
              desiredLinks
                .filter((item) => item.toType === "document")
                .map((item) => item.toId),
            ),
          ).sort();
          const hlIds = Array.from(
            new Set(
              desiredLinks
                .filter((item) => item.toType === "highlight")
                .map((item) => item.toId),
            ),
          ).sort();
          const targetNoteIds = Array.from(
            new Set(
              desiredLinks
                .filter(
                  (item) => item.toType === "note" && item.toId !== noteId,
                )
                .map((item) => item.toId),
            ),
          ).sort();

          if (docIds.length > 0) {
            const foundDocs = await tx
              .select({ id: documents.id })
              .from(documents)
              .where(
                and(
                  eq(documents.spaceId, payload.spaceId),
                  inArray(documents.id, docIds),
                  isNull(documents.deletedAt),
                ),
              )
              .orderBy(asc(documents.id))
              .for("share");
            if (foundDocs.length !== docIds.length) {
              throw new CaptureReplayRejectedError(
                "target_not_found",
                "Linked target not found in this Space",
              );
            }
            if (loaded.grantId !== null) {
              if (activeProjectId === null) {
                throw new CaptureReplayRejectedError(
                  "target_outside_grant",
                  "Linked target is outside the granted Project",
                );
              }
              const scopedDocs = await tx
                .select({ documentId: projectItems.documentId })
                .from(projectItems)
                .where(
                  and(
                    eq(projectItems.spaceId, payload.spaceId),
                    eq(projectItems.projectId, activeProjectId),
                    inArray(projectItems.documentId, docIds),
                    isNull(projectItems.deletedAt),
                  ),
                );
              if (
                new Set(scopedDocs.map((r) => r.documentId)).size !==
                docIds.length
              ) {
                throw new CaptureReplayRejectedError(
                  "target_outside_grant",
                  "Linked target is outside the granted Project",
                );
              }
            }
          }
          if (hlIds.length > 0) {
            const foundHls = await tx
              .select({ id: highlights.id, documentId: highlights.documentId })
              .from(highlights)
              .where(
                and(
                  eq(highlights.spaceId, payload.spaceId),
                  inArray(highlights.id, hlIds),
                  isNull(highlights.deletedAt),
                ),
              )
              .orderBy(asc(highlights.id))
              .for("share");
            if (foundHls.length !== hlIds.length) {
              throw new CaptureReplayRejectedError(
                "target_not_found",
                "Linked target not found in this Space",
              );
            }
            if (loaded.grantId !== null) {
              if (activeProjectId === null) {
                throw new CaptureReplayRejectedError(
                  "target_outside_grant",
                  "Linked target is outside the granted Project",
                );
              }
              const projectMembers = await tx
                .select({
                  documentId: projectItems.documentId,
                  highlightId: projectItems.highlightId,
                })
                .from(projectItems)
                .where(
                  and(
                    eq(projectItems.spaceId, payload.spaceId),
                    eq(projectItems.projectId, activeProjectId),
                    isNull(projectItems.deletedAt),
                  ),
                );
              const allowedDocIds = new Set(
                projectMembers
                  .map((r) => r.documentId)
                  .filter((id): id is string => id !== null),
              );
              const allowedHlIds = new Set(
                projectMembers
                  .map((r) => r.highlightId)
                  .filter((id): id is string => id !== null),
              );
              const allScoped = foundHls.every(
                (hl) =>
                  allowedHlIds.has(hl.id) ||
                  (hl.documentId !== null && allowedDocIds.has(hl.documentId)),
              );
              if (!allScoped) {
                throw new CaptureReplayRejectedError(
                  "target_outside_grant",
                  "Linked target is outside the granted Project",
                );
              }
            }
          }
          if (targetNoteIds.length > 0) {
            const foundNotes = await tx
              .select({ id: notes.id })
              .from(notes)
              .where(
                and(
                  eq(notes.spaceId, payload.spaceId),
                  inArray(notes.id, targetNoteIds),
                  isNull(notes.deletedAt),
                ),
              )
              .orderBy(asc(notes.id))
              .for("share");
            if (foundNotes.length !== targetNoteIds.length) {
              throw new CaptureReplayRejectedError(
                "target_not_found",
                "Linked target not found in this Space",
              );
            }
            if (loaded.grantId !== null) {
              if (activeProjectId === null) {
                throw new CaptureReplayRejectedError(
                  "target_outside_grant",
                  "Linked target is outside the granted Project",
                );
              }
              const scopedNotes = await tx
                .select({ noteId: projectItems.noteId })
                .from(projectItems)
                .where(
                  and(
                    eq(projectItems.spaceId, payload.spaceId),
                    eq(projectItems.projectId, activeProjectId),
                    inArray(projectItems.noteId, targetNoteIds),
                    isNull(projectItems.deletedAt),
                  ),
                );
              if (
                new Set(scopedNotes.map((r) => r.noteId)).size !==
                targetNoteIds.length
              ) {
                throw new CaptureReplayRejectedError(
                  "target_outside_grant",
                  "Linked target is outside the granted Project",
                );
              }
            }
          }

          const existingUserLinks = await tx
            .select({
              id: knowledgeLinks.id,
              toType: knowledgeLinks.toType,
              toId: knowledgeLinks.toId,
              relation: knowledgeLinks.relation,
              deletedAt: knowledgeLinks.deletedAt,
            })
            .from(knowledgeLinks)
            .where(
              and(
                eq(knowledgeLinks.spaceId, payload.spaceId),
                eq(knowledgeLinks.fromType, "note"),
                eq(knowledgeLinks.fromId, noteId),
                inArray(knowledgeLinks.relation, [...USER_KNOWLEDGE_RELATIONS]),
              ),
            )
            .orderBy(asc(knowledgeLinks.createdAt), asc(knowledgeLinks.id))
            .for("update");

          const activeByKey = new Map<string, string[]>();
          const deletedByKey = new Map<string, string[]>();
          for (const row of existingUserLinks) {
            const key = `${row.toType}:${row.toId.toLowerCase()}:${row.relation}`;
            const bucket = row.deletedAt === null ? activeByKey : deletedByKey;
            const list = bucket.get(key);
            if (list === undefined) {
              bucket.set(key, [row.id]);
            } else {
              list.push(row.id);
            }
          }

          const desiredKeys = new Set<string>();
          const idsToSoftDelete: string[] = [];
          for (const link of desiredLinks) {
            const key = `${link.toType}:${link.toId}:${link.relation}`;
            desiredKeys.add(key);
            const activeIds = activeByKey.get(key);
            if (activeIds !== undefined && activeIds[0] !== undefined) {
              for (const extraId of activeIds.slice(1)) {
                idsToSoftDelete.push(extraId);
              }
              continue;
            }
            const deletedIds = deletedByKey.get(key);
            if (deletedIds !== undefined && deletedIds[0] !== undefined) {
              await tx
                .update(knowledgeLinks)
                .set({ deletedAt: null })
                .where(
                  and(
                    eq(knowledgeLinks.spaceId, payload.spaceId),
                    eq(knowledgeLinks.id, deletedIds[0]),
                  ),
                );
              continue;
            }
            await tx.insert(knowledgeLinks).values({
              spaceId: payload.spaceId,
              fromType: "note",
              fromId: noteId,
              toType: link.toType,
              toId: link.toId,
              relation: link.relation,
            });
          }

          for (const [key, activeIds] of activeByKey.entries()) {
            if (desiredKeys.has(key)) continue;
            for (const id of activeIds) {
              idsToSoftDelete.push(id);
            }
          }
          if (idsToSoftDelete.length > 0) {
            await tx
              .update(knowledgeLinks)
              .set({ deletedAt: new Date() })
              .where(
                and(
                  eq(knowledgeLinks.spaceId, payload.spaceId),
                  inArray(knowledgeLinks.id, idsToSoftDelete),
                  isNull(knowledgeLinks.deletedAt),
                ),
              );
          }

          const vectorValues =
            embedding.length === 1536 ? [...embedding] : null;
          const updatedChunks = await tx
            .update(chunks)
            .set({
              content: searchable,
              embedding: vectorValues,
            })
            .where(
              and(
                eq(chunks.spaceId, payload.spaceId),
                eq(chunks.noteId, noteId),
                isNull(chunks.deletedAt),
              ),
            )
            .returning({ id: chunks.id });
          if (updatedChunks.length === 0) {
            await tx.insert(chunks).values({
              spaceId: payload.spaceId,
              noteId,
              chunkIndex: 0,
              content: searchable,
              embedding: vectorValues,
            });
          }

          if (activeProjectId !== null) {
            await tx
              .insert(projectItems)
              .values({
                spaceId: payload.spaceId,
                projectId: activeProjectId,
                documentId: null,
                highlightId: null,
                noteId,
              })
              .onConflictDoNothing();
          }

          const ok = await finishCaptureComplete(tx, {
            spaceId: payload.spaceId,
            eventId: payload.captureEventId,
            claimToken: payload.claimToken,
            resultNoteId: noteId,
            resolvedToInbox,
          });
          if (!ok) {
            throw new CaptureFencedOutError();
          }
          return {
            outcome: "completed",
            captureEventId: payload.captureEventId,
            resultNoteId: noteId,
          };
        },
      );
    }

    if (provider === "highlight") {
      const hlInput = HighlightPayloadSchema.parse(loaded.payload);
      const prepared = prepareHighlight({
        kind: "document",
        documentId: hlInput.documentId,
        text: hlInput.text,
        note: hlInput.note,
        color: hlInput.color,
        locationStart: hlInput.locationStart,
        locationEnd: hlInput.locationEnd,
        chapter: hlInput.chapter,
        anchor: hlInput.anchor,
      });
      const chunkContent = prepared.note
        ? `${prepared.text}\n\nNote: ${prepared.note}`
        : prepared.text;
      const embedding = await embedReplaySearchText(chunkContent);
      return await withSpaceTransaction(
        deps.spaceDb,
        { userId: ownerId, role: "authenticated" },
        async (tx) => {
          const docRows = await tx
            .select({ id: documents.id, brainStatus: documents.brainStatus })
            .from(documents)
            .where(
              and(
                eq(documents.spaceId, payload.spaceId),
                eq(documents.id, hlInput.documentId),
                isNull(documents.deletedAt),
              ),
            )
            .limit(1)
            .for("share");
          const targetDoc = docRows[0];
          if (targetDoc === undefined) {
            throw new CaptureReplayRejectedError(
              "document_not_found",
              "Document not found",
            );
          }
          if (prepared.anchor !== null) {
            const snapRows = await tx
              .select({ id: documentSnapshots.id })
              .from(documentSnapshots)
              .where(
                and(
                  eq(documentSnapshots.spaceId, payload.spaceId),
                  eq(documentSnapshots.id, prepared.anchor.snapshotId),
                  eq(documentSnapshots.documentId, hlInput.documentId),
                  isNull(documentSnapshots.deletedAt),
                ),
              )
              .limit(1);
            if (snapRows[0] === undefined) {
              throw new CaptureReplayRejectedError(
                "invalid_anchor",
                "Anchor snapshot does not belong to this Document",
              );
            }
          }
          const { activeProjectId, resolvedToInbox } =
            await resolveReplayDestinationProject(
              tx,
              payload.spaceId,
              loaded.destinationProjectId,
              loaded.fallbackToInbox,
              loaded.resolvedToInbox,
            );
          const hash = createHash("sha256")
            .update(prepared.hashMaterial, "utf8")
            .digest("hex");
          const inserted = await tx
            .insert(highlights)
            .values({
              spaceId: payload.spaceId,
              documentId: hlInput.documentId,
              text: prepared.text,
              note: prepared.note,
              color: prepared.color,
              locationStart: prepared.locationStart,
              locationEnd: prepared.locationEnd,
              chapter: prepared.chapter,
              anchor: prepared.anchor ?? {},
              contentHash: hash,
            })
            .onConflictDoNothing()
            .returning({ id: highlights.id });
          if (inserted[0] !== undefined) {
            await tx.insert(chunks).values({
              spaceId: payload.spaceId,
              documentId: hlInput.documentId,
              highlightId: inserted[0].id,
              chunkIndex: 0,
              content: chunkContent,
              embedding: embedding.length === 1536 ? [...embedding] : null,
            });
          }
          const resultId =
            inserted[0]?.id ??
            (
              await tx
                .select({ id: highlights.id })
                .from(highlights)
                .where(
                  and(
                    eq(highlights.spaceId, payload.spaceId),
                    eq(highlights.documentId, hlInput.documentId),
                    eq(highlights.contentHash, hash),
                    isNull(highlights.deletedAt),
                  ),
                )
                .limit(1)
            )[0]?.id ??
            null;
          if (activeProjectId !== null && resultId !== null) {
            await tx
              .insert(projectItems)
              .values({
                spaceId: payload.spaceId,
                projectId: activeProjectId,
                documentId: null,
                highlightId: resultId,
                noteId: null,
              })
              .onConflictDoNothing();
          }
          const ok = await finishCaptureComplete(tx, {
            spaceId: payload.spaceId,
            eventId: payload.captureEventId,
            claimToken: payload.claimToken,
            resultDocumentId: hlInput.documentId,
            resultHighlightId: resultId,
            resolvedToInbox,
          });
          if (!ok) {
            throw new CaptureFencedOutError();
          }
          return {
            outcome: "completed",
            captureEventId: payload.captureEventId,
            resultDocumentId: hlInput.documentId,
            resultHighlightId: resultId,
          };
        },
      );
    }

    if (provider === "standalone_highlight") {
      const standalone = StandaloneHighlightPayloadSchema.parse(loaded.payload);
      const prepared = prepareHighlight({
        kind: "standalone",
        text: standalone.text,
        note: standalone.note,
        color: standalone.color,
        provenance: standalone.provenance,
        attribution: {
          attributedTo: standalone.attributedTo,
          attributedWork: standalone.attributedWork,
          attributedUrl: standalone.attributedUrl,
          attributedLocator: standalone.attributedLocator,
        },
      });
      const chunkContent = prepared.note
        ? `${prepared.text}\n\nNote: ${prepared.note}`
        : prepared.text;
      const embedding = await embedReplaySearchText(chunkContent);
      return await withSpaceTransaction(
        deps.spaceDb,
        { userId: ownerId, role: "authenticated" },
        async (tx) => {
          const { activeProjectId, resolvedToInbox } =
            await resolveReplayDestinationProject(
              tx,
              payload.spaceId,
              loaded.destinationProjectId,
              loaded.fallbackToInbox,
              loaded.resolvedToInbox,
            );
          const hash = createHash("sha256")
            .update(prepared.hashMaterial, "utf8")
            .digest("hex");
          const inserted = await tx
            .insert(highlights)
            .values({
              spaceId: payload.spaceId,
              documentId: null,
              text: prepared.text,
              note: prepared.note,
              color: prepared.color,
              provenance: prepared.originColumns.provenance,
              attributedTo: prepared.originColumns.attributedTo,
              attributedWork: prepared.originColumns.attributedWork,
              attributedUrl: prepared.originColumns.attributedUrl,
              attributedLocator: prepared.originColumns.attributedLocator,
              contentHash: hash,
            })
            .onConflictDoNothing()
            .returning({ id: highlights.id });

          let resultId: string;
          if (inserted[0] !== undefined) {
            resultId = inserted[0].id;
            await tx.insert(chunks).values({
              spaceId: payload.spaceId,
              documentId: null,
              highlightId: resultId,
              chunkIndex: 0,
              content: chunkContent,
              embedding: embedding.length === 1536 ? [...embedding] : null,
            });
          } else {
            const existingRows = await tx
              .select()
              .from(highlights)
              .where(
                and(
                  eq(highlights.spaceId, payload.spaceId),
                  isNull(highlights.documentId),
                  isNull(highlights.convertedFromDocumentId),
                  eq(highlights.contentHash, hash),
                  isNull(highlights.deletedAt),
                ),
              )
              .limit(1);
            const existing = existingRows[0];
            if (existing === undefined) {
              throw new Error(
                "Standalone Highlight insert conflict did not resolve row",
              );
            }
            if (loaded.grantId !== null) {
              if (activeProjectId === null) {
                throw new CaptureReplayRejectedError(
                  "highlight_outside_grant",
                  "Standalone Highlight already exists outside the granted Project",
                );
              }
              const existingMembership = await tx
                .select({ id: projectItems.id })
                .from(projectItems)
                .where(
                  and(
                    eq(projectItems.spaceId, payload.spaceId),
                    eq(projectItems.projectId, activeProjectId),
                    eq(projectItems.highlightId, existing.id),
                    isNull(projectItems.deletedAt),
                  ),
                )
                .limit(1);
              if (existingMembership[0] === undefined) {
                throw new CaptureReplayRejectedError(
                  "highlight_outside_grant",
                  "Standalone Highlight already exists outside the granted Project",
                );
              }
            }
            if (!matchesStandaloneReplayPayload(existing, prepared)) {
              throw new CaptureReplayRejectedError(
                "target_conflict",
                "Standalone Highlight text already exists with different metadata",
              );
            }
            resultId = existing.id;
          }
          if (activeProjectId !== null) {
            await tx
              .insert(projectItems)
              .values({
                spaceId: payload.spaceId,
                projectId: activeProjectId,
                documentId: null,
                highlightId: resultId,
                noteId: null,
              })
              .onConflictDoNothing();
          }
          const ok = await finishCaptureComplete(tx, {
            spaceId: payload.spaceId,
            eventId: payload.captureEventId,
            claimToken: payload.claimToken,
            resultHighlightId: resultId,
            resolvedToInbox,
          });
          if (!ok) {
            throw new CaptureFencedOutError();
          }
          return {
            outcome: "completed",
            captureEventId: payload.captureEventId,
            resultHighlightId: resultId,
          };
        },
      );
    }

    if (provider === "rss") {
      const rss = RssCapturePayloadSchema.parse(loaded.payload);
      const cleanedMarkdown =
        rss.markdownBody.length > 0 ? sanitizeMarkdown(rss.markdownBody) : "";
      const rawChunks =
        cleanedMarkdown.length > 0 ? chunkMarkdown(cleanedMarkdown) : [];
      const vectors =
        rawChunks.length > 0
          ? await embedTextsWithFallback(
              rawChunks.map((chunk) => chunk.content),
              { aiLayer: deps.aiLayer },
            )
          : [];
      const precomputedChunks = rawChunks.map((chunk, idx) => {
        const vec = vectors[idx] ?? [];
        return {
          chunkIndex: chunk.chunkIndex,
          content: chunk.content,
          anchor: chunk.anchor,
          embedding: vec.length === 1536 ? vec : null,
        };
      });

      const replayed = await withSpaceTransaction(
        deps.spaceDb,
        { userId: ownerId, role: "authenticated" },
        async (tx) => {
          const { activeProjectId, resolvedToInbox } =
            await resolveReplayDestinationProject(
              tx,
              payload.spaceId,
              loaded.destinationProjectId ?? rss.defaultProjectId ?? null,
              loaded.fallbackToInbox,
              loaded.resolvedToInbox,
            );
          const materialized = await materializeFeedEntryDocumentInTx(tx, {
            spaceId: payload.spaceId,
            sourceId: rss.sourceId,
            feedUrl: rss.feedUrl,
            entry: {
              entryKey: rss.entryKey,
              title: rss.title,
              url: rss.url ?? null,
              author: rss.author ?? null,
              publishedAt: rss.publishedAt ?? null,
              markdownBody: rss.markdownBody,
              wordCount: rss.wordCount,
              needsFullFetch: rss.needsFullFetch,
            },
            activeProjectId,
            precomputedChunks,
          });
          const ok = await finishCaptureComplete(tx, {
            spaceId: payload.spaceId,
            eventId: payload.captureEventId,
            claimToken: payload.claimToken,
            resultDocumentId: materialized.documentId,
            resultSummary: {
              sourceId: rss.sourceId,
              status: materialized.kind,
              shouldQueueCache: materialized.shouldQueueCache,
            },
            resolvedToInbox,
          });
          if (!ok) {
            throw new CaptureFencedOutError();
          }
          return materialized;
        },
      );

      if (replayed.shouldQueueCache && replayed.documentId !== null) {
        if (deps.jobTransport !== undefined) {
          await dispatchJobResult(deps.jobTransport, "document.cache_url", {
            spaceId: payload.spaceId,
            documentId: replayed.documentId,
          });
        } else {
          await executeCacheDocumentUrl(
            { spaceId: payload.spaceId, documentId: replayed.documentId },
            deps,
          );
        }
      } else if (
        replayed.hasExternalMedia &&
        replayed.documentId !== null &&
        replayed.snapshotId !== null &&
        deps.jobTransport !== undefined
      ) {
        const transport = deps.jobTransport;
        await finalizePersistedSnapshotMedia(deps.spaceDb, {
          spaceId: payload.spaceId,
          snapshots: [
            {
              documentId: replayed.documentId,
              snapshotId: replayed.snapshotId,
              hasExternalMedia: true,
            },
          ],
          storage: null,
          dispatchRehost: async (rehostPayload) => {
            const dispatched = await dispatchJobResult(
              transport,
              "document.rehost_media",
              rehostPayload,
              { retryNonce: rehostPayload.claimToken },
            );
            return dispatched.ok;
          },
        });
      }

      return {
        outcome: "completed",
        captureEventId: payload.captureEventId,
        resultDocumentId: replayed.documentId,
      };
    }

    if (provider === "telegram") {
      const tg = TelegramCapturePayloadSchema.parse(loaded.payload);
      if (tg.kind === "telegram_urls") {
        const prepared = await withSpaceTransaction(
          deps.spaceDb,
          { userId: ownerId, role: "authenticated" },
          async (tx) => {
            const locked = await tx
              .select({
                id: captureEvents.id,
                retryCount: captureEvents.retryCount,
              })
              .from(captureEvents)
              .where(
                and(
                  eq(captureEvents.spaceId, payload.spaceId),
                  eq(captureEvents.id, payload.captureEventId),
                  eq(captureEvents.state, "processing"),
                  eq(captureEvents.claimToken, payload.claimToken),
                ),
              )
              .limit(1);
            const activeEvent = locked[0];
            if (activeEvent === undefined) {
              throw new CaptureFencedOutError();
            }

            let activeProjectId: string | null = null;
            let resolvedToInbox = loaded.resolvedToInbox;
            if (loaded.destinationProjectId !== null) {
              const dest = await resolveReplayDestinationProject(
                tx,
                payload.spaceId,
                loaded.destinationProjectId,
                loaded.fallbackToInbox,
                loaded.resolvedToInbox,
              );
              activeProjectId = dest.activeProjectId;
              resolvedToInbox = dest.resolvedToInbox;
            } else if (tg.projectAlias !== null) {
              const aliasRes = await resolveEmailProjectAliasInTx(
                tx,
                payload.spaceId,
                tg.projectAlias,
              );
              activeProjectId = aliasRes.activeProjectId;
              resolvedToInbox =
                loaded.resolvedToInbox || aliasRes.resolvedToInbox;
            }
            const materialized = await materializeTelegramUrlsInTx(tx, {
              spaceId: payload.spaceId,
              payload: tg,
              activeProjectId,
            });
            return {
              materialized,
              retryCount: activeEvent.retryCount,
              activeProjectId,
              resolvedToInbox,
            };
          },
        );

        const retriedIds = new Set(prepared.materialized.retriedDocumentIds);
        const failedDispatchIds: string[] = [];
        for (const documentId of prepared.materialized.cacheUrlDocumentIds) {
          if (deps.jobTransport !== undefined) {
            const needsRetryNonce =
              retriedIds.has(documentId) || prepared.retryCount > 0;
            const dispatched = await dispatchJobResult(
              deps.jobTransport,
              "document.cache_url",
              {
                spaceId: payload.spaceId,
                documentId,
              },
              needsRetryNonce
                ? { retryNonce: `tg-replay:${payload.claimToken}` }
                : undefined,
            );
            if (!dispatched.ok) {
              failedDispatchIds.push(documentId);
            }
          } else {
            await executeCacheDocumentUrl(
              { spaceId: payload.spaceId, documentId },
              deps,
            );
          }
        }

        if (failedDispatchIds.length > 0) {
          const errorMessage = `Failed to enqueue document.cache_url for ${String(failedDispatchIds.length)} Document(s)`;
          const markedFailed = await withSpaceTransaction(
            deps.spaceDb,
            { userId: ownerId, role: "authenticated" },
            (tx) =>
              finishCaptureFailed(tx, {
                spaceId: payload.spaceId,
                eventId: payload.captureEventId,
                claimToken: payload.claimToken,
                errorCode: "dispatch_failed",
                errorMessage,
                resolvedToInbox: prepared.resolvedToInbox,
              }),
          );
          return markedFailed
            ? {
                outcome: "failed",
                captureEventId: payload.captureEventId,
                errorCode: "dispatch_failed",
                errorMessage,
              }
            : {
                outcome: "fenced_out",
                captureEventId: payload.captureEventId,
              };
        }

        const completed = await withSpaceTransaction(
          deps.spaceDb,
          { userId: ownerId, role: "authenticated" },
          (tx) =>
            finishCaptureComplete(tx, {
              spaceId: payload.spaceId,
              eventId: payload.captureEventId,
              claimToken: payload.claimToken,
              resultDocumentId: prepared.materialized.firstDocumentId,
              resultSummary: {
                sourceId: prepared.materialized.sourceId,
                documentsCreated: prepared.materialized.documentsCreated,
                documentsMatched: prepared.materialized.documentsMatched,
                documentIds: prepared.materialized.documentIds,
                projectId: prepared.activeProjectId,
              },
              resolvedToInbox: prepared.resolvedToInbox,
            }),
        );
        if (!completed) {
          throw new CaptureFencedOutError();
        }

        return {
          outcome: "completed",
          captureEventId: payload.captureEventId,
          resultDocumentId: prepared.materialized.firstDocumentId,
        };
      }

      const embedding = await embedReplaySearchText(tg.text);
      return await withSpaceTransaction(
        deps.spaceDb,
        { userId: ownerId, role: "authenticated" },
        async (tx) => {
          let activeProjectId: string | null = null;
          let resolvedToInbox = loaded.resolvedToInbox;
          if (loaded.destinationProjectId !== null) {
            const dest = await resolveReplayDestinationProject(
              tx,
              payload.spaceId,
              loaded.destinationProjectId,
              loaded.fallbackToInbox,
              loaded.resolvedToInbox,
            );
            activeProjectId = dest.activeProjectId;
            resolvedToInbox = dest.resolvedToInbox;
          } else if (tg.projectAlias !== null) {
            const aliasRes = await resolveEmailProjectAliasInTx(
              tx,
              payload.spaceId,
              tg.projectAlias,
            );
            activeProjectId = aliasRes.activeProjectId;
            resolvedToInbox =
              loaded.resolvedToInbox || aliasRes.resolvedToInbox;
          }
          const materialized = await materializeTelegramTextHighlightInTx(tx, {
            spaceId: payload.spaceId,
            payload: tg,
            activeProjectId,
            embedding: embedding.length === 1536 ? embedding : null,
          });
          const ok = await finishCaptureComplete(tx, {
            spaceId: payload.spaceId,
            eventId: payload.captureEventId,
            claimToken: payload.claimToken,
            resultHighlightId: materialized.highlightId,
            resultSummary: {
              highlightId: materialized.highlightId,
              created: materialized.created,
              projectId: activeProjectId,
            },
            resolvedToInbox,
          });
          if (!ok) {
            throw new CaptureFencedOutError();
          }
          return {
            outcome: "completed",
            captureEventId: payload.captureEventId,
            resultHighlightId: materialized.highlightId,
          };
        },
      );
    }

    const payloadUploadId =
      typeof loaded.payload.uploadId === "string" &&
      loaded.payload.uploadId.trim().length > 0
        ? loaded.payload.uploadId.trim()
        : null;
    const expectedUploadId = loaded.uploadId ?? payloadUploadId;
    let loadedUpload: ReplayLoadedUpload | null = null;
    if (expectedUploadId !== null) {
      if (loaded.uploadId === null) {
        throw new CaptureReplayRejectedError(
          "upload_purged",
          "Capture upload was purged and is no longer available for replay",
        );
      }
      const uploadRow = await withSpaceTransaction(
        deps.spaceDb,
        { userId: ownerId, role: "authenticated" },
        async (tx) => {
          const rows = await tx
            .select({
              filename: captureUploads.filename,
              contentText: captureUploads.contentText,
              contentType: captureUploads.contentType,
            })
            .from(captureUploads)
            .where(
              and(
                eq(captureUploads.spaceId, payload.spaceId),
                eq(captureUploads.id, expectedUploadId),
              ),
            )
            .limit(1);
          return rows[0] ?? null;
        },
      );
      if (uploadRow === null) {
        throw new CaptureReplayRejectedError(
          "upload_purged",
          "Capture upload was purged and is no longer available for replay",
        );
      }
      loadedUpload = uploadRow;
    }

    if (provider === "opml") {
      const opmlInput = OpmlCapturePayloadSchema.parse(loaded.payload);
      const xmlText = loadedUpload?.contentText ?? opmlInput.opmlXml;
      if (xmlText === undefined) {
        throw new CaptureReplayRejectedError(
          "missing_opml_payload",
          "Missing OPML XML payload for replay",
        );
      }
      if (Buffer.byteLength(xmlText, "utf8") > MAX_OPML_XML_BYTES) {
        throw new CaptureReplayRejectedError(
          "opml_payload_too_large",
          "OPML payload must be 5 MB or smaller",
        );
      }
      const parsedFeeds = parseOpmlDocument(xmlText);
      const inserted = await withSpaceTransaction(
        deps.spaceDb,
        { userId: ownerId, role: "authenticated" },
        async (tx) => {
          const { activeProjectId, resolvedToInbox } =
            await resolveReplayDestinationProject(
              tx,
              payload.spaceId,
              loaded.destinationProjectId ?? opmlInput.defaultProjectId ?? null,
              loaded.fallbackToInbox,
              loaded.resolvedToInbox,
            );
          const result = await insertOpmlFeedSourcesInTx(tx, {
            spaceId: payload.spaceId,
            feeds: parsedFeeds,
            defaultProjectId: activeProjectId,
          });
          const ok = await finishCaptureComplete(tx, {
            spaceId: payload.spaceId,
            eventId: payload.captureEventId,
            claimToken: payload.claimToken,
            resultSummary: {
              feedsParsed: result.feedsParsed,
              feedsSubscribed: result.feedsSubscribed,
              feedsExisting: result.feedsExisting,
              feedsSkippedCap: result.feedsSkippedCap,
            },
            resolvedToInbox,
          });
          if (!ok) {
            throw new CaptureFencedOutError();
          }
          return result;
        },
      );

      if (deps.jobTransport !== undefined) {
        for (const sourceId of inserted.createdSourceIds) {
          await dispatchJobResult(deps.jobTransport, "feeds.poll_source", {
            spaceId: payload.spaceId,
            sourceId,
          });
        }
      }

      return {
        outcome: "completed",
        captureEventId: payload.captureEventId,
      };
    }

    if (provider === "email") {
      const parsedEmail = EmailPayloadSchema.parse(loaded.payload);
      let newsletter: InboundNewsletterPayload;
      let resolvedAttachments: readonly ResendEmailAttachmentMeta[] = [];

      const discardBlockedEmailSender =
        async (): Promise<CaptureReplayResult> => {
          const discarded = await withSpaceTransaction(
            deps.spaceDb,
            { userId: ownerId, role: "authenticated" },
            (tx) =>
              finishCaptureDiscarded(tx, {
                spaceId: payload.spaceId,
                eventId: payload.captureEventId,
                claimToken: payload.claimToken,
              }),
          );
          return discarded
            ? {
                outcome: "discarded",
                captureEventId: payload.captureEventId,
                reason: "sender_not_allowed",
              }
            : { outcome: "fenced_out", captureEventId: payload.captureEventId };
        };

      if ("newsletter" in parsedEmail) {
        if (
          !matchesEmailAllowlist(
            parsedEmail.newsletter.from,
            settings.emailAllowlist,
          )
        ) {
          return await discardBlockedEmailSender();
        }
        newsletter = parsedEmail.newsletter;
        resolvedAttachments =
          parsedEmail.attachments !== undefined
            ? parseResendEmailAttachmentList(parsedEmail.attachments)
            : [];
      } else {
        if (!matchesEmailAllowlist(parsedEmail.from, settings.emailAllowlist)) {
          return await discardBlockedEmailSender();
        }
        const hasInlineBody = Boolean(
          parsedEmail.html?.trim() || parsedEmail.text?.trim(),
        );
        const apiKey = deps.resendApiKey ?? process.env.RESEND_API_KEY;
        const emailFetcher =
          deps.fetchReceivedEmail ??
          (apiKey !== undefined && apiKey.trim().length > 0
            ? (emailId: string) =>
                fetchResendReceivedEmailForReplay(emailId, apiKey)
            : null);

        let fetched: ReplayResendReceivedEmail | null = null;
        if (!hasInlineBody) {
          if (emailFetcher === null) {
            throw new Error(
              "Resend API key is not configured for email capture replay",
            );
          }
          fetched = await emailFetcher(parsedEmail.emailId);
        }

        const assertFetchedBelongsToSpace = (
          email: ReplayResendReceivedEmail,
        ): string[] => {
          const emailRecipients = [
            ...normalizeEmailRecipients(email.to),
            ...(email.cc ?? []),
            ...(email.bcc ?? []),
            ...(email.received_for ?? []),
          ];
          const matchedSlug = extractInboxSlugFromRecipients(
            emailRecipients,
            inboxSlugs,
          );
          if (matchedSlug === null) {
            throw new CaptureReplayRejectedError(
              "email_recipient_mismatch",
              "Fetched Resend email does not belong to this Space",
            );
          }
          return emailRecipients;
        };

        let fetchedRecipients: string[] = [];
        if (fetched !== null) {
          fetchedRecipients = assertFetchedBelongsToSpace(fetched);
          if (
            !matchesEmailAllowlist(
              fetched.from ?? parsedEmail.from,
              settings.emailAllowlist,
            )
          ) {
            return await discardBlockedEmailSender();
          }
        }

        const rawRawAttachments =
          fetched?.attachments ?? parsedEmail.attachments;
        const rawInline =
          rawRawAttachments !== undefined
            ? parseResendEmailAttachmentList(rawRawAttachments)
            : [];
        const explicitlyEmpty =
          rawRawAttachments !== undefined && rawRawAttachments.length === 0;
        const htmlForCid = fetched?.html ?? parsedEmail.html ?? null;
        const hasCidRefs = htmlForCid !== null && /cid:/i.test(htmlForCid);
        const inlineNeedsFetch = rawInline.some(
          (item) =>
            (detectAttachmentFormat(item.filename, item.content_type) !==
              null ||
              (hasCidRefs &&
                (item.content_id != null ||
                  item.content_type?.toLowerCase().startsWith("image/") ===
                    true))) &&
            item.download_url == null &&
            item.content == null,
        );
        const shouldFetchAttachments =
          !explicitlyEmpty &&
          (inlineNeedsFetch ||
            (rawInline.length === 0 && rawRawAttachments === undefined));
        resolvedAttachments = rawInline;

        const recipients =
          fetched !== null
            ? fetchedRecipients
            : normalizeEmailRecipients(parsedEmail.to);
        newsletter = {
          from: fetched?.from ?? parsedEmail.from,
          to: recipients.length > 0 ? recipients : parsedEmail.to,
          subject:
            fetched?.subject?.trim() ||
            parsedEmail.subject?.trim() ||
            "(Untitled newsletter)",
          html: fetched?.html ?? parsedEmail.html ?? null,
          text: fetched?.text ?? parsedEmail.text ?? null,
          messageId: fetched?.message_id ?? parsedEmail.messageId ?? null,
          receivedAt: fetched?.created_at ?? parsedEmail.receivedAt ?? null,
        };

        if (shouldFetchAttachments) {
          const attachmentsApiKey =
            deps.fetchReceivedEmail !== undefined
              ? undefined
              : (deps.resendApiKey ?? process.env.RESEND_API_KEY);
          const attachmentsFetcher =
            deps.fetchEmailAttachments ??
            (attachmentsApiKey !== undefined &&
            attachmentsApiKey.trim().length > 0
              ? (emailId: string) =>
                  fetchResendEmailAttachments(emailId, attachmentsApiKey)
              : null);
          if (attachmentsFetcher !== null) {
            if (fetched === null) {
              if (emailFetcher === null) {
                throw new CaptureReplayRejectedError(
                  "email_recipient_mismatch",
                  "Cannot verify Resend email ownership before fetching attachments",
                );
              }
              const verified = await emailFetcher(parsedEmail.emailId);
              assertFetchedBelongsToSpace(verified);
              if (
                !matchesEmailAllowlist(
                  verified.from ?? parsedEmail.from,
                  settings.emailAllowlist,
                )
              ) {
                return await discardBlockedEmailSender();
              }
            }
            try {
              const fetchedList = await attachmentsFetcher(parsedEmail.emailId);
              if (fetchedList.length > 0) {
                resolvedAttachments = fetchedList;
              }
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              logError("task.capture.replay.email_attachments_failed", {
                spaceId: payload.spaceId,
                captureEventId: payload.captureEventId,
                emailId: parsedEmail.emailId,
                error: message,
              });
              throw new CaptureReplayRejectedError(
                "resend_attachments_fetch_failed",
                message,
              );
            }
          }
        }
      }

      const parsedNewsletter = parseInboundNewsletter(newsletter, {
        allowedInboxSlugs: inboxSlugs,
      });
      let built: Awaited<
        ReturnType<typeof buildEmailImportBatchWithAttachments>
      >;
      try {
        built = await buildEmailImportBatchWithAttachments({
          parsedNewsletter,
          emailKey: loaded.idempotencyKey,
          attachments: resolvedAttachments,
          downloadBytes: deps.downloadAttachmentBytes,
        });
      } catch (err) {
        if (err instanceof RetryableAttachmentDownloadError) {
          throw new CaptureReplayRejectedError(
            "attachment_download_failed",
            err.message,
          );
        }
        throw err;
      }

      const allEmbeddedAssets = built.batch.documents.flatMap(
        (doc) => doc.embeddedMedia ?? [],
      );
      let stagedEmbeddedMedia: StagedEmbeddedMediaBatch | undefined;
      if (allEmbeddedAssets.length > 0) {
        const stagedOutcome = await stageEmbeddedMediaForBatch(deps.spaceDb, {
          spaceId: payload.spaceId,
          assets: allEmbeddedAssets,
          ...(deps.mediaStorage !== undefined
            ? { storage: deps.mediaStorage }
            : {}),
        });
        switch (stagedOutcome.kind) {
          case "ok":
            stagedEmbeddedMedia = stagedOutcome.staged;
            break;
          case "space_deleted":
            throw new CaptureReplayRejectedError(
              "space_deleted",
              "Space is no longer active",
            );
          case "space_not_entitled":
            throw new CaptureReplayRejectedError(
              "space_not_entitled",
              "Space plan does not allow media storage",
            );
          case "storage_error":
            throw new CaptureReplayRejectedError(
              "media_storage_upload_failed",
              stagedOutcome.message,
            );
          default: {
            const exhaustive: never = stagedOutcome;
            return exhaustive;
          }
        }
      }

      const needsPostCommitMediaLink =
        (stagedEmbeddedMedia?.uploadedCount ?? 0) > 0;
      const createdSnapshots: PersistedSnapshotMediaTarget[] = [];
      const persistedEmail = await withSpaceTransaction(
        deps.spaceDb,
        { userId: ownerId, role: "authenticated" },
        async (tx) => {
          let activeProjectId: string | null = null;
          let resolvedToInbox = loaded.resolvedToInbox;
          if (loaded.destinationProjectId !== null) {
            const dest = await resolveReplayDestinationProject(
              tx,
              payload.spaceId,
              loaded.destinationProjectId,
              loaded.fallbackToInbox,
              loaded.resolvedToInbox,
            );
            activeProjectId = dest.activeProjectId;
            resolvedToInbox = dest.resolvedToInbox;
          } else if (parsedNewsletter.projectAlias !== null) {
            const aliasResolution = await resolveEmailProjectAliasInTx(
              tx,
              payload.spaceId,
              parsedNewsletter.projectAlias,
            );
            activeProjectId = aliasResolution.activeProjectId;
            resolvedToInbox =
              loaded.resolvedToInbox || aliasResolution.resolvedToInbox;
          }

          let firstDocumentId: string | null = null;
          const activeDocumentIds: string[] = [];
          const persisted = await persistImportBatch(
            tx,
            payload.spaceId,
            built.batch,
            {
              onFirstDocumentId: (docId) => {
                firstDocumentId = docId;
              },
              onDocumentId: (docId, isDeleted) => {
                if (!isDeleted) {
                  activeDocumentIds.push(docId);
                }
              },
              onSnapshotCreated: (target) => {
                createdSnapshots.push(target);
              },
              ...(stagedEmbeddedMedia !== undefined
                ? { stagedEmbeddedMedia }
                : {}),
              embedTexts: embedTextsWithFallback,
            },
          );
          await attachDocumentsToProjectInTx(
            tx,
            payload.spaceId,
            activeProjectId,
            activeDocumentIds,
          );
          const resultSummary = {
            ...persisted,
            attachmentsExtracted: built.attachmentsExtracted,
            attachmentsSkipped: built.attachmentsSkipped,
            projectId: activeProjectId,
          };
          if (needsPostCommitMediaLink) {
            const rawLinked = await tx.execute(sql`
              select id::text as id
              from public.link_capture_event_result(
                ${payload.spaceId}::uuid,
                ${payload.captureEventId}::uuid,
                ${payload.claimToken}::uuid,
                ${firstDocumentId}::uuid,
                ${resolvedToInbox}::boolean,
                ${activeProjectId === null && loaded.destinationProjectId !== null}::boolean,
                300::integer
              )
            `);
            const stillActive =
              z.array(SqlUpdatedIdSchema).parse(Array.from(rawLinked)).length >
              0;
            if (!stillActive) {
              throw new CaptureFencedOutError();
            }
          } else {
            const ok = await finishCaptureComplete(tx, {
              spaceId: payload.spaceId,
              eventId: payload.captureEventId,
              claimToken: payload.claimToken,
              resultDocumentId: firstDocumentId,
              resultSummary,
              resolvedToInbox,
            });
            if (!ok) {
              throw new CaptureFencedOutError();
            }
          }
          return {
            firstDocumentId,
            resultSummary,
            resolvedToInbox,
          };
        },
      );

      if (needsPostCommitMediaLink) {
        const stagedLinks = createdSnapshots
          .filter((snap) => (snap.stagedMediaIds?.length ?? 0) > 0)
          .map((snap) => ({
            documentId: snap.documentId,
            snapshotId: snap.snapshotId,
            mediaIds: snap.stagedMediaIds ?? [],
          }));
        if (stagedLinks.length > 0) {
          let linkOutcome: Awaited<ReturnType<typeof linkStagedEmbeddedMedia>>;
          try {
            linkOutcome = await linkStagedEmbeddedMedia(deps.spaceDb, {
              spaceId: payload.spaceId,
              links: stagedLinks,
              captureFence: {
                eventId: payload.captureEventId,
                claimToken: payload.claimToken,
              },
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            throw new CaptureReplayRejectedError(
              "media_storage_link_failed",
              message,
            );
          }
          switch (linkOutcome.kind) {
            case "ok":
              break;
            case "fenced_out":
              throw new CaptureFencedOutError();
            case "space_deleted":
              throw new CaptureReplayRejectedError(
                "space_deleted",
                "Space is no longer active",
              );
            case "space_not_entitled":
              throw new CaptureReplayRejectedError(
                "space_not_entitled",
                "Space plan does not allow media storage",
              );
            default: {
              const exhaustive: never = linkOutcome;
              return exhaustive;
            }
          }
        }

        const completed = await withSpaceTransaction(
          deps.spaceDb,
          { userId: ownerId, role: "authenticated" },
          (tx) =>
            finishCaptureComplete(tx, {
              spaceId: payload.spaceId,
              eventId: payload.captureEventId,
              claimToken: payload.claimToken,
              resultDocumentId: persistedEmail.firstDocumentId,
              resultSummary: persistedEmail.resultSummary,
              resolvedToInbox: persistedEmail.resolvedToInbox,
            }),
        );
        if (!completed) {
          throw new CaptureFencedOutError();
        }
      }

      const externalMediaSnapshots = createdSnapshots.filter(
        (snap) => snap.hasExternalMedia,
      );
      if (externalMediaSnapshots.length > 0) {
        const transport = deps.jobTransport;
        try {
          await finalizePersistedSnapshotMedia(deps.spaceDb, {
            spaceId: payload.spaceId,
            snapshots: externalMediaSnapshots,
            ...(deps.mediaStorage !== undefined
              ? { storage: deps.mediaStorage }
              : {}),
            ...(transport !== undefined
              ? {
                  dispatchRehost: async (rehostPayload) => {
                    const dispatched = await dispatchJobResult(
                      transport,
                      "document.rehost_media",
                      rehostPayload,
                      { retryNonce: rehostPayload.claimToken },
                    );
                    return dispatched.ok;
                  },
                }
              : {}),
          });
        } catch (err) {
          logError("task.capture.replay.media_finalize_failed", {
            spaceId: payload.spaceId,
            captureEventId: payload.captureEventId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      return {
        outcome: "completed",
        captureEventId: payload.captureEventId,
        resultDocumentId: persistedEmail.firstDocumentId,
      };
    }

    const batch = await parseImportBatchFromCapture(
      provider,
      loaded.payload,
      loadedUpload,
    );
    if (batch === null) {
      throw new Error(`Unsupported capture replay provider: ${provider}`);
    }
    const createdBatchSnapshots: PersistedSnapshotMediaTarget[] = [];
    const batchOutcome = await withSpaceTransaction(
      deps.spaceDb,
      { userId: ownerId, role: "authenticated" },
      async (tx) => {
        let firstDocumentId: string | null = null;
        const persisted = await persistImportBatch(tx, payload.spaceId, batch, {
          onFirstDocumentId: (docId) => {
            firstDocumentId = docId;
          },
          onSnapshotCreated: (target) => {
            createdBatchSnapshots.push(target);
          },
          embedTexts: embedTextsWithFallback,
        });
        const ok = await finishCaptureComplete(tx, {
          spaceId: payload.spaceId,
          eventId: payload.captureEventId,
          claimToken: payload.claimToken,
          resultDocumentId: firstDocumentId,
          resultSummary: { ...persisted },
          resolvedToInbox: loaded.resolvedToInbox,
        });
        if (!ok) {
          throw new CaptureFencedOutError();
        }
        return {
          outcome: "completed" as const,
          captureEventId: payload.captureEventId,
          resultDocumentId: firstDocumentId,
        };
      },
    );
    if (createdBatchSnapshots.length > 0 && deps.jobTransport !== undefined) {
      const transport = deps.jobTransport;
      await finalizePersistedSnapshotMedia(deps.spaceDb, {
        spaceId: payload.spaceId,
        snapshots: createdBatchSnapshots,
        ...(deps.mediaStorage !== undefined
          ? { storage: deps.mediaStorage }
          : {}),
        dispatchRehost: async (rehostPayload) => {
          const dispatched = await dispatchJobResult(
            transport,
            "document.rehost_media",
            rehostPayload,
            { retryNonce: rehostPayload.claimToken },
          );
          return dispatched.ok;
        },
      });
    }
    return batchOutcome;
  } catch (err) {
    if (err instanceof CaptureFencedOutError) {
      return {
        outcome: "fenced_out",
        captureEventId: payload.captureEventId,
      };
    }
    const errorCode =
      err instanceof CaptureReplayRejectedError
        ? err.errorCode
        : "replay_failed";
    const errorMessage = err instanceof Error ? err.message : String(err);
    logError("task.capture.replay.failed", {
      spaceId: payload.spaceId,
      captureEventId: payload.captureEventId,
      provider,
      errorCode,
      error: errorMessage,
    });
    const markedFailed = await withSpaceTransaction(
      deps.spaceDb,
      { userId: ownerId, role: "authenticated" },
      (tx) =>
        finishCaptureFailed(tx, {
          spaceId: payload.spaceId,
          eventId: payload.captureEventId,
          claimToken: payload.claimToken,
          errorCode,
          errorMessage,
          resolvedToInbox: loaded.resolvedToInbox,
        }),
    );
    return markedFailed
      ? {
          outcome: "failed",
          captureEventId: payload.captureEventId,
          errorCode,
          errorMessage,
        }
      : {
          outcome: "fenced_out",
          captureEventId: payload.captureEventId,
        };
  }
}

export const replayCaptureTask = schemaTask({
  id: "capture.replay",
  queue: almetiaDbQueue,
  schema: JOB_SCHEMAS["capture.replay"],
  run: async (payload) => {
    logInfo("task.capture.replay.started", {
      spaceId: payload.spaceId,
      captureEventId: payload.captureEventId,
    });
    const databaseUrl = process.env.DATABASE_URL;
    if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
      throw new Error("DATABASE_URL is required for capture.replay task");
    }
    const transportSelection = selectTransport(process.env);
    const spaceDb = bootSpaceDb({ connectionString: databaseUrl, max: 2 });
    try {
      return await executeCaptureReplay(payload, {
        spaceDb,
        ...(transportSelection.ok
          ? { jobTransport: transportSelection.transport }
          : {}),
      });
    } finally {
      await spaceDb.close();
    }
  },
});

export async function executePurgeCompletedCapturePayloads(
  spaceDb: SpaceDb,
  olderThanDays: number = DEFAULT_CAPTURE_PURGE_DAYS,
): Promise<{ readonly purgedCount: number }> {
  const rows = await spaceDb.client`
    select private.purge_completed_capture_payloads(${olderThanDays}::integer) as purged_count
  `;
  const parsed = z.array(SqlPurgedCountSchema).parse(Array.from(rows));
  return { purgedCount: parsed[0]?.purged_count ?? 0 };
}

export const purgeCompletedCapturePayloadsTask = schedules.task({
  id: "capture.purge_completed_payloads",
  cron: "0 3 * * *",
  queue: almetiaDbQueue,
  run: async () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
      throw new Error(
        "DATABASE_URL is required for capture.purge_completed_payloads task",
      );
    }
    const spaceDb = bootSpaceDb({ connectionString: databaseUrl, max: 2 });
    try {
      const result = await executePurgeCompletedCapturePayloads(
        spaceDb,
        DEFAULT_CAPTURE_PURGE_DAYS,
      );
      logInfo("task.capture.purge_completed_payloads.done", {
        purgedCount: result.purgedCount,
      });
      return result;
    } finally {
      await spaceDb.close();
    }
  },
});

export const purgeExpiredAgentGrantEventsTask = schedules.task({
  id: "capture.purge_expired_agent_grant_events",
  cron: "15 3 * * *",
  queue: almetiaDbQueue,
  run: async () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
      throw new Error("DATABASE_URL is required to purge Agent Grant events");
    }
    const spaceDb = bootSpaceDb({ connectionString: databaseUrl, max: 2 });
    try {
      const rows = await spaceDb.client`
        select private.purge_expired_agent_grant_events()::int as purged_count
      `;
      const parsed = z.array(SqlPurgedCountSchema).parse(Array.from(rows));
      return { purgedCount: parsed[0]?.purged_count ?? 0 };
    } finally {
      await spaceDb.close();
    }
  },
});
