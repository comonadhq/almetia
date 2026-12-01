import { createHash } from "node:crypto";
import { domainToUnicode } from "node:url";
import {
  AppleBooksImportPayloadSchema,
  type CanonicalImportBatch,
  extractInboxSlugFromRecipients,
  type InboundNewsletterPayload,
  InboundNewsletterPayloadSchema,
  KoboImportPayloadSchema,
  parseAppleBooksAnnotations,
  parseInboundNewsletter,
  parseKindleClippings,
  parseKindleNotebookHighlightsHtml,
  parseKoboBookmarks,
  parseReadwiseCsv,
  parseReadwiseReaderV3,
  parseReadwiseV2Export,
} from "@almetia/connectors";
import {
  type AlmetiaDb,
  bootSpaceDb,
  captureEvents,
  chunks,
  documents,
  documentSnapshots,
  highlights,
  knowledgeLinks,
  notes,
  projectItems,
  projects,
  recallCards,
  type SpaceDb,
  sources,
  withSpaceTransaction,
} from "@almetia/db";
import { embedTextsWithFallback } from "@almetia/domain-ai";
import {
  canonicalizeUrl,
  sanitize,
  sanitizeMarkdown,
  sanitizePlainTextSnapshot,
} from "@almetia/domain-ingestion";
import { JOB_SCHEMAS } from "@almetia/jobs";
import { logError, logInfo } from "@almetia/logger";
import {
  type CaptureProvider,
  CaptureProviderSchema,
  collectUniqueNoteLinks,
  contentHashMaterial,
  DEFAULT_CAPTURE_PURGE_DAYS,
  HighlightAnchorSchema,
  NoteLinkInputSchema,
  type PreparedHighlight,
  prepareHighlight,
  StandaloneHighlightCreateInputSchema,
  TriageStateSchema,
  USER_KNOWLEDGE_RELATIONS,
} from "@almetia/schemas";
import { schedules, schemaTask } from "@trigger.dev/sdk/v3";
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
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
}

export type ReplayFetchReceivedEmailFn = (
  emailId: string,
) => Promise<ReplayResendReceivedEmail>;

export interface CaptureReplayDeps extends CacheDocumentDeps {
  readonly fetchReceivedEmail?: ReplayFetchReceivedEmailFn;
  readonly resendApiKey?: string;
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
  title: z.string().min(1).max(300),
  slug: z.string().min(1).max(120),
  bodyMarkdown: z.string().max(200_000).default(""),
  links: z.array(NoteLinkInputSchema).max(50).optional(),
});

const ReadwisePayloadSchema = z.object({
  format: z.enum(["v2_json", "csv", "reader_v3"]),
  payload: z.unknown(),
});

const KindleClippingsPayloadSchema = z.object({
  clippingsText: z.string().min(1),
});

const KindleCloudPayloadSchema = z.object({
  asin: z.string().min(1),
  title: z.string().min(1),
  author: z.string().nullable().optional(),
  annotationsHtml: z.string().min(1),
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
});

const EmailPayloadSchema = z.union([
  z.object({
    newsletter: InboundNewsletterPayloadSchema,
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

async function lookupSpaceIdentity(
  spaceDb: SpaceDb,
  spaceId: string,
): Promise<{
  readonly ownerId: string;
  readonly inboxSlugs: ReadonlySet<string>;
} | null> {
  const rows = await spaceDb.client<
    { readonly owner_id: string; readonly inbox_slug: string }[]
  >`
    select owner_id, inbox_slug from public.spaces where id = ${spaceId} limit 1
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
  return { ownerId: row.owner_id, inboxSlugs };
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
    readonly resolvedToInbox: boolean;
  },
): Promise<boolean> {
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
      false::boolean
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

function tryCanonicalizeUrl(rawUrl: string): string | null {
  try {
    return canonicalizeUrl(rawUrl);
  } catch {
    return null;
  }
}

function urlHostCandidates(canonicalUrl: string): readonly string[] {
  const parsed = new URL(canonicalUrl);
  const asciiHost = parsed.hostname.toLowerCase();
  const unicodeHost = domainToUnicode(asciiHost).toLowerCase();
  const hosts =
    unicodeHost !== asciiHost ? [asciiHost, unicodeHost] : [asciiHost];
  const defaultPort =
    parsed.protocol === "https:"
      ? "443"
      : parsed.protocol === "http:"
        ? "80"
        : "";
  const candidates = new Set<string>();
  for (const host of hosts) {
    if (parsed.port.length > 0) {
      candidates.add(`${host}:${parsed.port}`);
    } else {
      candidates.add(host);
      if (defaultPort.length > 0) {
        candidates.add(`${host}:${defaultPort}`);
      }
    }
  }
  return Array.from(candidates);
}

async function findReplayDocumentIdByCanonicalUrl(
  tx: AlmetiaDb,
  spaceId: string,
  canonicalUrl: string,
): Promise<string | undefined> {
  const exactRows = await tx
    .select({ id: documents.id })
    .from(documents)
    .where(
      and(
        eq(documents.spaceId, spaceId),
        eq(documents.canonicalUrl, canonicalUrl),
        isNull(documents.deletedAt),
      ),
    )
    .limit(1);
  if (exactRows[0] !== undefined) {
    return exactRows[0].id;
  }

  const parsedCanonical = tryCanonicalizeUrl(canonicalUrl);
  if (parsedCanonical === null) {
    return undefined;
  }

  const hostCandidates = urlHostCandidates(parsedCanonical);
  const hostExpr = sql`rtrim(lower(substring(btrim(${documents.canonicalUrl}) from '^[a-zA-Z][a-zA-Z0-9+.-]*://(?:[^/?#\\\\@]*@)?([^/?#\\\\]+)')), ':')`;
  const legacyCandidates = await tx
    .select({ id: documents.id, canonicalUrl: documents.canonicalUrl })
    .from(documents)
    .where(
      and(
        eq(documents.spaceId, spaceId),
        isNotNull(documents.canonicalUrl),
        isNull(documents.deletedAt),
        sql`${hostExpr} in (${sql.join(
          hostCandidates.map((host) => sql`${host}`),
          sql`, `,
        )})`,
      ),
    );
  return legacyCandidates.find(
    (row) =>
      row.canonicalUrl !== null &&
      tryCanonicalizeUrl(row.canonicalUrl) === parsedCanonical,
  )?.id;
}

async function findExistingReplayDocument(
  tx: AlmetiaDb,
  spaceId: string,
  doc: {
    readonly asin: string | null;
    readonly externalId: string | null;
  },
  normalizedUrl: string | null,
): Promise<string | undefined> {
  if (doc.asin !== null) {
    const byAsin = await tx
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, spaceId),
          eq(documents.asin, doc.asin),
          isNull(documents.deletedAt),
        ),
      )
      .limit(1);
    if (byAsin[0] !== undefined) return byAsin[0].id;
  }
  if (normalizedUrl !== null) {
    const byUrl = await findReplayDocumentIdByCanonicalUrl(
      tx,
      spaceId,
      normalizedUrl,
    );
    if (byUrl !== undefined) return byUrl;
  }
  if (doc.externalId !== null) {
    const byExt = await tx
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, spaceId),
          eq(documents.externalId, doc.externalId),
          isNull(documents.deletedAt),
        ),
      )
      .limit(1);
    if (byExt[0] !== undefined) return byExt[0].id;
  }
  return undefined;
}

async function persistReplayImportBatch(
  tx: AlmetiaDb,
  spaceId: string,
  batch: CanonicalImportBatch,
): Promise<string | null> {
  const existingSources = await tx
    .select({ id: sources.id })
    .from(sources)
    .where(
      and(
        eq(sources.spaceId, spaceId),
        eq(sources.kind, batch.sourceKind),
        eq(sources.name, batch.sourceName),
        isNull(sources.deletedAt),
      ),
    )
    .limit(1);

  let sourceId = existingSources[0]?.id;
  if (sourceId === undefined) {
    const [createdSource] = await tx
      .insert(sources)
      .values({
        spaceId,
        kind: batch.sourceKind,
        name: batch.sourceName,
      })
      .returning({ id: sources.id });
    if (createdSource === undefined) {
      throw new Error("Failed to create import Source during capture replay");
    }
    sourceId = createdSource.id;
  }

  let firstDocumentId: string | null = null;

  for (const doc of batch.documents) {
    const normalizedUrl =
      doc.canonicalUrl !== null ? canonicalizeUrl(doc.canonicalUrl) : null;
    let documentId = await findExistingReplayDocument(
      tx,
      spaceId,
      doc,
      normalizedUrl,
    );
    if (documentId === undefined) {
      const [created] = await tx
        .insert(documents)
        .values({
          spaceId,
          sourceId,
          kind: doc.kind,
          title: doc.title,
          author: doc.author,
          canonicalUrl: normalizedUrl,
          asin: doc.asin,
          externalId: doc.externalId,
          readingStatus: doc.readingStatus,
          brainStatus: doc.brainStatus,
          fetchStatus: "ready",
        })
        .onConflictDoNothing()
        .returning({ id: documents.id });
      if (created === undefined) {
        documentId = await findExistingReplayDocument(
          tx,
          spaceId,
          doc,
          normalizedUrl,
        );
        if (documentId === undefined) {
          throw new Error(
            "Failed to insert or match Document during capture replay",
          );
        }
      } else {
        documentId = created.id;
        if (doc.htmlContent !== null && doc.htmlContent.trim().length > 0) {
          const bodyFormat =
            doc.contentFormat ??
            (batch.sourceKind === "newsletter" ? "text" : "html");
          const { sanitizedHtml, markdownContent } =
            bodyFormat === "text"
              ? sanitizePlainTextSnapshot(doc.htmlContent)
              : {
                  sanitizedHtml: sanitize(doc.htmlContent),
                  markdownContent: sanitizeMarkdown(doc.htmlContent),
                };
          const contentHash = createHash("sha256")
            .update(`${markdownContent}\0${sanitizedHtml}`, "utf8")
            .digest("hex");
          await tx.insert(documentSnapshots).values({
            spaceId,
            documentId,
            markdownContent,
            sanitizedHtml,
            contentHash,
            extractedWith: batch.sourceKind,
          });
          const docVectors = await embedTextsWithFallback([
            `${doc.title}\n\n${markdownContent.slice(0, 6_000)}`,
          ]);
          const docEmbedding = docVectors[0];
          await tx.insert(chunks).values({
            spaceId,
            documentId,
            chunkIndex: 0,
            content: markdownContent.slice(0, 12_000),
            embedding:
              docEmbedding !== undefined && docEmbedding.length === 1536
                ? [...docEmbedding]
                : null,
          });
        }
      }
    }

    let docBrainStatus: string = doc.brainStatus;
    if (doc.highlights.length > 0) {
      const activeDocLock = await tx
        .select({
          id: documents.id,
          brainStatus: documents.brainStatus,
        })
        .from(documents)
        .where(
          and(
            eq(documents.spaceId, spaceId),
            eq(documents.id, documentId),
            isNull(documents.deletedAt),
          ),
        )
        .limit(1)
        .for("share");
      const lockedDoc = activeDocLock[0];
      if (lockedDoc === undefined) {
        continue;
      }
      docBrainStatus = lockedDoc.brainStatus;
    }

    if (firstDocumentId === null) {
      firstDocumentId = documentId;
    }

    const newHighlightRows: {
      readonly id: string;
      readonly chunkText: string;
      readonly text: string;
      readonly note: string | null;
    }[] = [];

    for (const hl of doc.highlights) {
      const hash = createHash("sha256")
        .update(
          contentHashMaterial(
            {
              kind: "document",
              documentKey: documentId,
              locationStart: hl.locationStart,
            },
            hl.text,
          ),
          "utf8",
        )
        .digest("hex");
      const insertedHl = await tx
        .insert(highlights)
        .values({
          spaceId,
          documentId,
          text: hl.text,
          note: hl.note,
          color: hl.color,
          locationStart: hl.locationStart,
          locationEnd: hl.locationEnd,
          chapter: hl.chapter,
          contentHash: hash,
        })
        .onConflictDoNothing()
        .returning({ id: highlights.id });
      const createdHl = insertedHl[0];
      if (createdHl !== undefined) {
        newHighlightRows.push({
          id: createdHl.id,
          chunkText: hl.note ? `${hl.text}\n\nNote: ${hl.note}` : hl.text,
          text: hl.text,
          note: hl.note,
        });
      }
    }

    if (newHighlightRows.length > 0) {
      const isEvergreen = docBrainStatus === "evergreen";
      const hlEmbeddings = await embedTextsWithFallback(
        newHighlightRows.map((item) => item.chunkText),
      );
      for (const [idx, hlRow] of newHighlightRows.entries()) {
        const embedding = hlEmbeddings[idx];
        await tx.insert(chunks).values({
          spaceId,
          documentId,
          highlightId: hlRow.id,
          chunkIndex: 0,
          content: hlRow.chunkText,
          embedding:
            embedding !== undefined && embedding.length === 1536
              ? [...embedding]
              : null,
        });
        if (isEvergreen) {
          await tx.insert(recallCards).values({
            spaceId,
            highlightId: hlRow.id,
            mode: "passive_resurface",
            front: hlRow.text,
            back: hlRow.note,
          });
        }
      }
    }
  }

  return firstDocumentId;
}

function stripCaptureEnvelopeKind(
  payload: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(payload).filter(([key]) => key !== "kind"),
  );
}

async function parseImportBatchFromCapture(
  provider: CaptureProvider,
  payload: Readonly<Record<string, unknown>>,
  deps: CaptureReplayDeps,
  spaceInboxSlugs: ReadonlySet<string>,
): Promise<CanonicalImportBatch | null> {
  switch (provider) {
    case "readwise": {
      const parsed = ReadwisePayloadSchema.parse(payload);
      if (parsed.format === "v2_json") {
        return parseReadwiseV2Export(parsed.payload);
      }
      if (parsed.format === "csv") {
        if (typeof parsed.payload !== "string") {
          throw new Error("CSV payload must be a string");
        }
        return parseReadwiseCsv(parsed.payload);
      }
      return parseReadwiseReaderV3(parsed.payload);
    }
    case "kindle_clippings": {
      const parsed = KindleClippingsPayloadSchema.parse(payload);
      return parseKindleClippings(parsed.clippingsText);
    }
    case "kindle_cloud": {
      const parsed = KindleCloudPayloadSchema.parse(payload);
      const parsedHighlights = parseKindleNotebookHighlightsHtml(
        parsed.annotationsHtml,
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
    case "apple_books":
      return parseAppleBooksAnnotations(
        AppleBooksImportPayloadSchema.parse(stripCaptureEnvelopeKind(payload)),
      );
    case "kobo":
      return parseKoboBookmarks(
        KoboImportPayloadSchema.parse(stripCaptureEnvelopeKind(payload)),
      );
    case "newsletter":
      return parseInboundNewsletter(
        InboundNewsletterPayloadSchema.parse(stripCaptureEnvelopeKind(payload)),
      ).batch;
    case "email": {
      const parsed = EmailPayloadSchema.parse(payload);
      if ("newsletter" in parsed) {
        return parseInboundNewsletter(parsed.newsletter).batch;
      }
      const hasInlineBody = Boolean(parsed.html?.trim() || parsed.text?.trim());
      let fetched: ReplayResendReceivedEmail | null = null;
      if (!hasInlineBody) {
        const apiKey = deps.resendApiKey ?? process.env.RESEND_API_KEY;
        const fetcher =
          deps.fetchReceivedEmail ??
          (apiKey !== undefined && apiKey.trim().length > 0
            ? (emailId: string) =>
                fetchResendReceivedEmailForReplay(emailId, apiKey)
            : null);
        if (fetcher === null) {
          throw new Error(
            "Resend API key is not configured for email capture replay",
          );
        }
        fetched = await fetcher(parsed.emailId);
      }
      const fetchedRecipients =
        fetched !== null
          ? [
              ...normalizeEmailRecipients(fetched.to),
              ...(fetched.cc ?? []),
              ...(fetched.bcc ?? []),
              ...(fetched.received_for ?? []),
            ]
          : [];
      if (fetched !== null) {
        const matchesSpaceInbox = fetchedRecipients
          .flatMap((entry) => entry.split(","))
          .some((recipient) => {
            const slug = extractInboxSlugFromRecipients(recipient);
            return slug !== null && spaceInboxSlugs.has(slug);
          });
        if (!matchesSpaceInbox) {
          throw new CaptureReplayRejectedError(
            "email_recipient_mismatch",
            "Fetched Resend email does not belong to this Space",
          );
        }
      }
      const recipients =
        fetched !== null
          ? fetchedRecipients
          : normalizeEmailRecipients(parsed.to);
      const newsletter: InboundNewsletterPayload = {
        from: fetched?.from ?? parsed.from,
        to: recipients.length > 0 ? recipients : parsed.to,
        subject:
          fetched?.subject?.trim() ||
          parsed.subject?.trim() ||
          "(Untitled newsletter)",
        html: fetched?.html ?? parsed.html ?? null,
        text: fetched?.text ?? parsed.text ?? null,
        messageId: fetched?.message_id ?? parsed.messageId ?? null,
        receivedAt: fetched?.created_at ?? parsed.receivedAt ?? null,
      };
      return parseInboundNewsletter(newsletter).batch;
    }
    case "web_clip":
    case "ios_share":
    case "api":
    case "highlight":
    case "standalone_highlight":
    case "note":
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
  const { ownerId, inboxSlugs } = spaceIdentity;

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
              (await findReplayDocumentIdByCanonicalUrl(
                tx,
                payload.spaceId,
                canonicalUrl,
              )) ?? null;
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
          let noteId: string | undefined;
          if (noteInput.noteId !== undefined) {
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
            if (byId[0].slug !== noteInput.slug) {
              const colliding = await tx
                .select({ id: notes.id })
                .from(notes)
                .where(
                  and(
                    eq(notes.spaceId, payload.spaceId),
                    eq(notes.slug, noteInput.slug),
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
                slug: noteInput.slug,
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
            const existingNotes = await tx
              .select({ id: notes.id })
              .from(notes)
              .where(
                and(
                  eq(notes.spaceId, payload.spaceId),
                  eq(notes.slug, noteInput.slug),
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
                  slug: noteInput.slug,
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
          }
          if (hlIds.length > 0) {
            const foundHls = await tx
              .select({ id: highlights.id })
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

          const ok = await finishCaptureComplete(tx, {
            spaceId: payload.spaceId,
            eventId: payload.captureEventId,
            claimToken: payload.claimToken,
            resultNoteId: noteId,
            resolvedToInbox: loaded.resolvedToInbox,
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
            if (targetDoc.brainStatus === "evergreen") {
              await tx.insert(recallCards).values({
                spaceId: payload.spaceId,
                highlightId: inserted[0].id,
                mode: "passive_resurface",
                front: prepared.text,
                back: prepared.note,
              });
            }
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
          const ok = await finishCaptureComplete(tx, {
            spaceId: payload.spaceId,
            eventId: payload.captureEventId,
            claimToken: payload.claimToken,
            resultDocumentId: hlInput.documentId,
            resultHighlightId: resultId,
            resolvedToInbox: loaded.resolvedToInbox,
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
            if (!matchesStandaloneReplayPayload(existing, prepared)) {
              throw new CaptureReplayRejectedError(
                "target_conflict",
                "Standalone Highlight text already exists with different metadata",
              );
            }
            resultId = existing.id;
          }
          const ok = await finishCaptureComplete(tx, {
            spaceId: payload.spaceId,
            eventId: payload.captureEventId,
            claimToken: payload.claimToken,
            resultHighlightId: resultId,
            resolvedToInbox: loaded.resolvedToInbox,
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

    const batch = await parseImportBatchFromCapture(
      provider,
      loaded.payload,
      deps,
      inboxSlugs,
    );
    if (batch === null) {
      throw new Error(`Unsupported capture replay provider: ${provider}`);
    }
    return await withSpaceTransaction(
      deps.spaceDb,
      { userId: ownerId, role: "authenticated" },
      async (tx) => {
        const firstDocumentId = await persistReplayImportBatch(
          tx,
          payload.spaceId,
          batch,
        );
        const ok = await finishCaptureComplete(tx, {
          spaceId: payload.spaceId,
          eventId: payload.captureEventId,
          claimToken: payload.claimToken,
          resultDocumentId: firstDocumentId,
          resolvedToInbox: loaded.resolvedToInbox,
        });
        if (!ok) {
          throw new CaptureFencedOutError();
        }
        return {
          outcome: "completed",
          captureEventId: payload.captureEventId,
          resultDocumentId: firstDocumentId,
        };
      },
    );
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
    const spaceDb = bootSpaceDb({ connectionString: databaseUrl, max: 2 });
    try {
      return await executeCaptureReplay(payload, { spaceDb });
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
