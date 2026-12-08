import { createHash, randomUUID } from "node:crypto";
import {
  escapeMarkdownImageDestination,
  type ParsedFeedDocument,
  type ParsedFeedEntry,
  type ParsedOpmlFeed,
  parseFeedDocument,
} from "@almetia/connectors";
import {
  type AlmetiaDb,
  captureEvents,
  chunks,
  documents,
  documentSnapshots,
  projectItems,
  projects,
  type SpaceDb,
  sources,
  withSpaceTransaction,
} from "@almetia/db";
import {
  canonicalizeCaptureValue,
  DEFAULT_CAPTURE_LEASE_SECONDS,
  DEFAULT_OPML_FEED_BACKFILL,
  type FeedCursor,
  type FeedPollOutcome,
  isSpaceEntitled,
  MAX_FEEDS_PER_SPACE,
  parseFeedCursor,
  sanitizeFeedRemoteMetadata,
  SpacePlanSchema,
} from "@almetia/schemas";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { chunkMarkdown } from "./chunker";
import {
  extractMarkdownImageUrls,
  FEED_ACCEPT_HEADER,
  FetchFailed,
  fetchGuardedResource,
  type GuardedResourceRequestOptions,
  type GuardedResourceResult,
  sanitize,
  sanitizeMarkdown,
} from "./extract";
import {
  type EmbedTextsFn,
  findDocumentByCanonicalUrl,
  tryCanonicalizeUrl,
} from "./persist";

export type FeedFetcherFn = (
  url: string,
  options?: GuardedResourceRequestOptions,
) => Promise<GuardedResourceResult>;

const MAX_POLL_ENTRIES_PER_RUN = 50;
const SKIPPED_HASH_BYTES = 12;
const CACHE_ACK_BATCH_SIZE = 200;
const CHUNK_INSERT_BATCH_SIZE = 200;

export function normalizeFeedUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    parsed.hash = "";
    parsed.hostname = parsed.hostname.toLowerCase();
    return parsed.toString();
  } catch {
    return null;
  }
}

export function validateHttpUrlForCache(rawUrl: string | null): string | null {
  if (rawUrl === null) return null;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return tryCanonicalizeUrl(trimmed) ?? parsed.toString();
  } catch {
    return null;
  }
}

export function computeFeedEntryIdempotencyKey(
  sourceId: string,
  entryKey: string,
): string {
  const digest = createHash("sha256")
    .update(`${sourceId}\0${entryKey}`, "utf8")
    .digest("hex")
    .slice(0, 48);
  return `rss:${digest}`;
}

export function computeFeedEntryExternalId(
  sourceId: string,
  entryKey: string,
): string {
  const digest = createHash("sha256")
    .update(`${sourceId}\0${entryKey}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `rss:${digest}`;
}

export function computeFeedEntryShortHash(entryKey: string): string {
  return createHash("sha256")
    .update(entryKey, "utf8")
    .digest("hex")
    .slice(0, 16);
}

function computeFeedEntryExclusionHex(entryKey: string): string {
  return createHash("sha256")
    .update(entryKey, "utf8")
    .digest()
    .subarray(0, SKIPPED_HASH_BYTES)
    .toString("hex");
}

function decodeSkippedEntryBlob(blob: string | null | undefined): Set<string> {
  const result = new Set<string>();
  if (blob === null || blob === undefined || blob.length === 0) return result;
  const raw = Buffer.from(blob, "base64");
  for (
    let offset = 0;
    offset + SKIPPED_HASH_BYTES <= raw.length;
    offset += SKIPPED_HASH_BYTES
  ) {
    result.add(
      raw.subarray(offset, offset + SKIPPED_HASH_BYTES).toString("hex"),
    );
  }
  return result;
}

function encodeSkippedEntryBlob(
  hexDigests: ReadonlySet<string>,
): string | null {
  if (hexDigests.size === 0) return null;
  const buffers: Buffer[] = [];
  for (const hex of hexDigests) {
    if (hex.length === SKIPPED_HASH_BYTES * 2) {
      buffers.push(Buffer.from(hex, "hex"));
    }
  }
  if (buffers.length === 0) return null;
  return Buffer.concat(buffers).toString("base64");
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderFeedMarkdownToSafeHtml(markdown: string): string {
  const paragraphs = markdown
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0)
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, "<br/>")}</p>`);
  return sanitize(paragraphs.join("\n"));
}

function escapePlainTextLineAsLiteralMarkdown(line: string): string {
  const trimmed = line.replace(/^[ \t]+/, "");
  if (trimmed.length === 0) return "";
  const len = trimmed.length;
  let out = "";
  let pendingBs = "";
  const flushBs = () => {
    if (pendingBs.length > 0) {
      out += pendingBs.replaceAll("\\", "\\\\");
      pendingBs = "";
    }
  };

  for (let i = 0; i < len; i += 1) {
    const ch = trimmed[i] ?? "";
    if (ch === "\\") {
      pendingBs += "\\";
      continue;
    }
    if (ch === "<") {
      out += `\`${pendingBs}<\``;
      pendingBs = "";
      continue;
    }
    if (ch === "&") {
      out += `\`${pendingBs}&\``;
      pendingBs = "";
      continue;
    }
    if (i === 0 && ch === "=") {
      out += "`=`";
      continue;
    }
    flushBs();
    if (
      ch === "`" ||
      ch === "*" ||
      ch === "_" ||
      ch === "[" ||
      ch === "]" ||
      ch === "!" ||
      ch === "~"
    ) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  flushBs();

  if (/^[#>+-]/.test(out)) {
    return `\\${out}`;
  }
  if (/^\d+[.)](?=[ \t]|$)/.test(out)) {
    return out.replace(/^(\d+)([.)])/, "$1\\$2");
  }
  return out;
}

function escapePlainTextAsLiteralMarkdown(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map(escapePlainTextLineAsLiteralMarkdown)
    .join("\n")
    .replace(/^(?:[ \t]*\n)+/, "")
    .replace(/(?:\n[ \t]*)+$/, "");
}

export function prepareFeedEntrySnapshotContent(entry: ParsedFeedEntry): {
  readonly cleanedMarkdown: string;
  readonly sanitizedHtml: string;
} {
  if (entry.bodyFormat === "text") {
    const rawPlainText = entry.plainTextBody ?? entry.markdownBody;
    const escapedText = escapePlainTextAsLiteralMarkdown(rawPlainText);
    const mediaPrefix = (entry.mediaImageUrls ?? [])
      .map((url) => `![](${escapeMarkdownImageDestination(url)})`)
      .join("\n\n");
    const combined =
      mediaPrefix.length > 0 && escapedText.length > 0
        ? `${mediaPrefix}\n\n${escapedText}`
        : mediaPrefix.length > 0
          ? mediaPrefix
          : escapedText;
    const cleanedMarkdown =
      combined.length > 0 ? sanitizeMarkdown(combined) : "";
    const htmlSource =
      entry.markdownBody.length > 0 ? entry.markdownBody : rawPlainText;
    return {
      cleanedMarkdown,
      sanitizedHtml:
        htmlSource.length > 0 ? renderFeedMarkdownToSafeHtml(htmlSource) : "",
    };
  }
  const cleanedMarkdown =
    entry.markdownBody.length > 0 ? sanitizeMarkdown(entry.markdownBody) : "";
  return {
    cleanedMarkdown,
    sanitizedHtml:
      cleanedMarkdown.length > 0
        ? renderFeedMarkdownToSafeHtml(cleanedMarkdown)
        : "",
  };
}

export interface MaterializeFeedEntryInput {
  readonly spaceId: string;
  readonly sourceId: string;
  readonly feedUrl: string;
  readonly entry: ParsedFeedEntry;
  readonly activeProjectId: string | null;
  readonly precomputedChunks?:
    | readonly {
        readonly chunkIndex: number;
        readonly content: string;
        readonly anchor: ReturnType<typeof chunkMarkdown>[number]["anchor"];
        readonly embedding: readonly number[] | null;
      }[]
    | undefined;
}

export type MaterializeFeedEntryResult =
  | {
      readonly kind: "created";
      readonly documentId: string;
      readonly snapshotId: string | null;
      readonly hasExternalMedia: boolean;
      readonly shouldQueueCache: boolean;
    }
  | {
      readonly kind: "matched";
      readonly documentId: string;
      readonly snapshotId: null;
      readonly hasExternalMedia: false;
      readonly shouldQueueCache: false;
    }
  | {
      readonly kind: "skipped_deleted";
      readonly documentId: null;
      readonly snapshotId: null;
      readonly hasExternalMedia: false;
      readonly shouldQueueCache: false;
    };

function isPgErrorCode(error: unknown, code: string): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 5 && current !== null && current !== undefined;
    depth += 1
  ) {
    if (typeof current !== "object") break;
    if ("code" in current && Reflect.get(current, "code") === code) {
      return true;
    }
    current = "cause" in current ? Reflect.get(current, "cause") : null;
  }
  return false;
}

export async function materializeFeedEntryDocumentInTx(
  tx: AlmetiaDb,
  input: MaterializeFeedEntryInput,
): Promise<MaterializeFeedEntryResult> {
  const canonicalUrl = validateHttpUrlForCache(input.entry.url);
  const externalId = computeFeedEntryExternalId(
    input.sourceId,
    input.entry.entryKey,
  );
  const activeFirstOrder = sql`case when ${documents.deletedAt} is null then 0 else 1 end`;

  let matched:
    { readonly id: string; readonly deletedAt: Date | null } | undefined;

  if (canonicalUrl !== null) {
    const byUrl = await findDocumentByCanonicalUrl(
      tx,
      input.spaceId,
      canonicalUrl,
      { includeDeleted: true },
    );
    if (byUrl !== undefined) {
      matched = { id: byUrl.id, deletedAt: byUrl.deletedAt };
    }
  }

  if (matched === undefined) {
    const byExt = await tx
      .select({ id: documents.id, deletedAt: documents.deletedAt })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, input.spaceId),
          eq(documents.sourceId, input.sourceId),
          eq(documents.externalId, externalId),
        ),
      )
      .orderBy(asc(activeFirstOrder), asc(documents.createdAt))
      .limit(1);
    if (byExt[0] !== undefined) {
      matched = byExt[0];
    }
  }

  if (matched !== undefined) {
    if (matched.deletedAt !== null) {
      return {
        kind: "skipped_deleted",
        documentId: null,
        snapshotId: null,
        hasExternalMedia: false,
        shouldQueueCache: false,
      };
    }
    if (input.activeProjectId !== null) {
      await tx
        .insert(projectItems)
        .values({
          spaceId: input.spaceId,
          projectId: input.activeProjectId,
          documentId: matched.id,
          highlightId: null,
          noteId: null,
        })
        .onConflictDoNothing();
    }
    return {
      kind: "matched",
      documentId: matched.id,
      snapshotId: null,
      hasExternalMedia: false,
      shouldQueueCache: false,
    };
  }

  const shouldQueueCache = input.entry.needsFullFetch && canonicalUrl !== null;
  const { cleanedMarkdown, sanitizedHtml } = prepareFeedEntrySnapshotContent(
    input.entry,
  );
  const extractedImageUrls =
    cleanedMarkdown.length > 0 ? extractMarkdownImageUrls(cleanedMarkdown) : [];
  const feedMediaUrls = shouldQueueCache ? extractedImageUrls.slice(0, 10) : [];
  const shouldQueueRehost = !shouldQueueCache && extractedImageUrls.length > 0;

  let created: { readonly id: string } | undefined;
  try {
    created = await tx.transaction(async (sp) => {
      const rows = await sp
        .insert(documents)
        .values({
          spaceId: input.spaceId,
          sourceId: input.sourceId,
          kind: "web",
          title: input.entry.title.slice(0, 500),
          author: input.entry.author ? input.entry.author.slice(0, 200) : null,
          canonicalUrl,
          externalId,
          readingStatus: "inbox",
          brainStatus: "none",
          fetchStatus: shouldQueueCache ? "pending" : "ready",
          wordCount: input.entry.wordCount,
          metadata: {
            feedEntryKey: input.entry.entryKey,
            feedUrl: input.feedUrl,
            ...(input.entry.publishedAt !== null
              ? { publishedAt: input.entry.publishedAt }
              : {}),
            ...(shouldQueueCache ? { cacheDispatchPending: true } : {}),
            ...(shouldQueueRehost ? { rehostDispatchPending: true } : {}),
            ...(feedMediaUrls.length > 0 ? { feedMediaUrls } : {}),
          },
        })
        .onConflictDoNothing()
        .returning({ id: documents.id });
      return rows[0];
    });
  } catch (err) {
    if (!isPgErrorCode(err, "23505")) {
      throw err;
    }
  }

  if (created === undefined) {
    let conflicted:
      { readonly id: string; readonly deletedAt: Date | null } | undefined;
    if (canonicalUrl !== null) {
      const byUrl = await findDocumentByCanonicalUrl(
        tx,
        input.spaceId,
        canonicalUrl,
        { includeDeleted: true },
      );
      if (byUrl !== undefined) {
        conflicted = { id: byUrl.id, deletedAt: byUrl.deletedAt };
      }
    }
    if (conflicted === undefined) {
      const byExt = await tx
        .select({ id: documents.id, deletedAt: documents.deletedAt })
        .from(documents)
        .where(
          and(
            eq(documents.spaceId, input.spaceId),
            eq(documents.sourceId, input.sourceId),
            eq(documents.externalId, externalId),
          ),
        )
        .orderBy(asc(activeFirstOrder), asc(documents.createdAt))
        .limit(1);
      if (byExt[0] !== undefined) {
        conflicted = byExt[0];
      }
    }
    if (conflicted === undefined) {
      throw new Error("Feed Document insert conflict did not resolve row");
    }
    if (conflicted.deletedAt !== null) {
      return {
        kind: "skipped_deleted",
        documentId: null,
        snapshotId: null,
        hasExternalMedia: false,
        shouldQueueCache: false,
      };
    }
    if (input.activeProjectId !== null) {
      await tx
        .insert(projectItems)
        .values({
          spaceId: input.spaceId,
          projectId: input.activeProjectId,
          documentId: conflicted.id,
          highlightId: null,
          noteId: null,
        })
        .onConflictDoNothing();
    }
    return {
      kind: "matched",
      documentId: conflicted.id,
      snapshotId: null,
      hasExternalMedia: false,
      shouldQueueCache: false,
    };
  }

  let createdSnapshotId: string | null = null;
  if (cleanedMarkdown.length > 0) {
    const contentHash = createHash("sha256")
      .update(cleanedMarkdown, "utf8")
      .digest("hex");
    const insertedSnap = await tx
      .insert(documentSnapshots)
      .values({
        spaceId: input.spaceId,
        documentId: created.id,
        markdownContent: cleanedMarkdown,
        sanitizedHtml,
        extractedWith: "rss",
        contentHash,
      })
      .returning({ id: documentSnapshots.id });
    createdSnapshotId = insertedSnap[0]?.id ?? null;

    const chunkRows =
      input.precomputedChunks !== undefined
        ? input.precomputedChunks
        : chunkMarkdown(cleanedMarkdown).map((chunk) => ({
            chunkIndex: chunk.chunkIndex,
            content: chunk.content,
            anchor: chunk.anchor,
            embedding: null,
          }));

    if (chunkRows.length > 0) {
      const values = chunkRows.map((chunk) => ({
        spaceId: input.spaceId,
        documentId: created.id,
        chunkIndex: chunk.chunkIndex,
        content: chunk.content,
        anchor: { ...chunk.anchor },
        embedding:
          chunk.embedding !== null && chunk.embedding.length === 1536
            ? [...chunk.embedding]
            : null,
      }));
      for (
        let start = 0;
        start < values.length;
        start += CHUNK_INSERT_BATCH_SIZE
      ) {
        await tx
          .insert(chunks)
          .values(values.slice(start, start + CHUNK_INSERT_BATCH_SIZE));
      }
    }
  }

  if (input.activeProjectId !== null) {
    await tx
      .insert(projectItems)
      .values({
        spaceId: input.spaceId,
        projectId: input.activeProjectId,
        documentId: created.id,
        highlightId: null,
        noteId: null,
      })
      .onConflictDoNothing();
  }

  const hasExternalMedia = shouldQueueRehost && createdSnapshotId !== null;

  return {
    kind: "created",
    documentId: created.id,
    snapshotId: createdSnapshotId,
    hasExternalMedia,
    shouldQueueCache,
  };
}

interface CaptureLookupRow {
  readonly id: string;
  readonly state: string;
  readonly result_document_id: string | null;
  readonly lease_expires_at: string | null;
}

function parseCaptureLookupRows(raw: Iterable<unknown>): CaptureLookupRow[] {
  const rows: CaptureLookupRow[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const id = Reflect.get(item, "id");
    const state = Reflect.get(item, "state");
    if (typeof id !== "string" || typeof state !== "string") continue;
    const resultDocId = Reflect.get(item, "result_document_id");
    const leaseExpiresAt = Reflect.get(item, "lease_expires_at");
    rows.push({
      id,
      state,
      result_document_id: typeof resultDocId === "string" ? resultDocId : null,
      lease_expires_at:
        typeof leaseExpiresAt === "string" ? leaseExpiresAt : null,
    });
  }
  return rows;
}

function parseCaptureIdRows(raw: Iterable<unknown>): string[] {
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const id = Reflect.get(item, "id");
    if (typeof id === "string") {
      ids.push(id);
    }
  }
  return ids;
}

export interface IngestFeedEntryWithCaptureInput {
  readonly spaceId: string;
  readonly sourceId: string;
  readonly feedUrl: string;
  readonly entry: ParsedFeedEntry;
  readonly defaultProjectId: string | null;
  readonly activeProjectId: string | null;
  readonly resolvedToInbox: boolean;
  readonly precomputedChunks?: MaterializeFeedEntryInput["precomputedChunks"];
}

export interface IngestFeedEntryWithCaptureResult {
  readonly status: "ingested" | "duplicate" | "skipped_deleted";
  readonly documentId: string | null;
  readonly snapshotId: string | null;
  readonly hasExternalMedia: boolean;
  readonly captureEventId: string;
  readonly shouldQueueCache: boolean;
}

export async function ingestFeedEntryWithCaptureInTx(
  tx: AlmetiaDb,
  input: IngestFeedEntryWithCaptureInput,
): Promise<IngestFeedEntryWithCaptureResult> {
  const idempotencyKey = computeFeedEntryIdempotencyKey(
    input.sourceId,
    input.entry.entryKey,
  );
  const payload = {
    sourceId: input.sourceId,
    feedUrl: input.feedUrl,
    entryKey: input.entry.entryKey,
    title: input.entry.title,
    url: input.entry.url,
    author: input.entry.author,
    publishedAt: input.entry.publishedAt,
    markdownBody: input.entry.markdownBody,
    ...(input.entry.bodyFormat === "text"
      ? {
          bodyFormat: "text",
          ...(input.entry.plainTextBody !== undefined
            ? { plainTextBody: input.entry.plainTextBody }
            : {}),
          ...(input.entry.mediaImageUrls !== undefined &&
          input.entry.mediaImageUrls.length > 0
            ? { mediaImageUrls: [...input.entry.mediaImageUrls] }
            : {}),
        }
      : {}),
    wordCount: input.entry.wordCount,
    needsFullFetch: input.entry.needsFullFetch,
    defaultProjectId: input.defaultProjectId,
  };
  const payloadDigest = createHash("sha256")
    .update(canonicalizeCaptureValue(payload), "utf8")
    .digest("hex");

  const rawInserted = await tx.execute(sql`
    insert into public.capture_events (
      space_id,
      provider,
      idempotency_key,
      payload_digest,
      payload,
      destination_project_id,
      fallback_to_inbox
    ) values (
      ${input.spaceId}::uuid,
      'rss'::text,
      ${idempotencyKey}::text,
      ${payloadDigest}::text,
      ${JSON.stringify(payload)}::jsonb,
      ${input.activeProjectId}::uuid,
      true::boolean
    )
    on conflict (space_id, provider, idempotency_key) do nothing
    returning
      id::text as id,
      state,
      result_document_id::text as result_document_id,
      to_char(lease_expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as lease_expires_at
  `);
  const inserted = parseCaptureLookupRows(rawInserted);

  let eventRow = inserted[0];
  const insertedFresh = eventRow !== undefined;

  if (eventRow === undefined) {
    const rawExisting = await tx.execute(sql`
      select
        id::text as id,
        state,
        result_document_id::text as result_document_id,
        to_char(lease_expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as lease_expires_at
      from public.capture_events
      where space_id = ${input.spaceId}::uuid
        and provider = 'rss'
        and idempotency_key = ${idempotencyKey}::text
      limit 1
    `);
    const existing = parseCaptureLookupRows(rawExisting);
    eventRow = existing[0];
  }

  if (eventRow === undefined) {
    throw new Error("RSS capture event insert conflict did not resolve row");
  }

  if (!insertedFresh) {
    const leaseExpired =
      eventRow.state === "processing" &&
      eventRow.lease_expires_at !== null &&
      Date.parse(eventRow.lease_expires_at) < Date.now();
    if (eventRow.state !== "received" && !leaseExpired) {
      return {
        status: "duplicate",
        documentId: eventRow.result_document_id,
        snapshotId: null,
        hasExternalMedia: false,
        captureEventId: eventRow.id,
        shouldQueueCache: false,
      };
    }
  }

  const claimToken = randomUUID();
  const rawClaimed = await tx.execute(sql`
    select id::text as id
    from public.begin_capture_processing(
      ${input.spaceId}::uuid,
      ${eventRow.id}::uuid,
      ${claimToken}::uuid,
      ${DEFAULT_CAPTURE_LEASE_SECONDS}::integer
    )
  `);
  if (parseCaptureIdRows(rawClaimed).length === 0) {
    return {
      status: "duplicate",
      documentId: eventRow.result_document_id,
      snapshotId: null,
      hasExternalMedia: false,
      captureEventId: eventRow.id,
      shouldQueueCache: false,
    };
  }

  const materialized = await materializeFeedEntryDocumentInTx(tx, {
    spaceId: input.spaceId,
    sourceId: input.sourceId,
    feedUrl: input.feedUrl,
    entry: input.entry,
    activeProjectId: input.activeProjectId,
    precomputedChunks: input.precomputedChunks,
  });

  const summary = {
    sourceId: input.sourceId,
    status: materialized.kind,
    shouldQueueCache: materialized.shouldQueueCache,
  };
  await tx.execute(sql`
    select id::text as id
    from public.complete_capture_event(
      ${input.spaceId}::uuid,
      ${eventRow.id}::uuid,
      ${claimToken}::uuid,
      ${materialized.documentId}::uuid,
      null::uuid,
      null::uuid,
      ${input.resolvedToInbox}::boolean,
      false::boolean,
      ${JSON.stringify(summary)}::jsonb
    )
  `);

  if (materialized.kind === "skipped_deleted") {
    return {
      status: "skipped_deleted",
      documentId: null,
      snapshotId: null,
      hasExternalMedia: false,
      captureEventId: eventRow.id,
      shouldQueueCache: false,
    };
  }

  return {
    status: materialized.kind === "created" ? "ingested" : "duplicate",
    documentId: materialized.documentId,
    snapshotId: materialized.snapshotId,
    hasExternalMedia: materialized.hasExternalMedia,
    captureEventId: eventRow.id,
    shouldQueueCache: materialized.shouldQueueCache,
  };
}

export interface InsertOpmlFeedSourcesResult {
  readonly feedsParsed: number;
  readonly feedsSubscribed: number;
  readonly feedsExisting: number;
  readonly feedsSkippedCap: number;
  readonly createdSourceIds: readonly string[];
}

export async function insertOpmlFeedSourcesInTx(
  tx: AlmetiaDb,
  input: {
    readonly spaceId: string;
    readonly feeds: readonly ParsedOpmlFeed[];
    readonly defaultProjectId: string | null;
  },
): Promise<InsertOpmlFeedSourcesResult> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`feeds:${input.spaceId}`}, 0))`,
  );

  const existingRows = await tx
    .select({ id: sources.id, externalId: sources.externalId })
    .from(sources)
    .where(
      and(
        eq(sources.spaceId, input.spaceId),
        eq(sources.kind, "rss"),
        isNull(sources.deletedAt),
      ),
    );

  const existingUrls = new Set<string>();
  for (const row of existingRows) {
    if (row.externalId !== null) {
      existingUrls.add(row.externalId);
    }
  }

  let activeCount = existingRows.length;
  let feedsSubscribed = 0;
  let feedsExisting = 0;
  let feedsSkippedCap = 0;
  const createdSourceIds: string[] = [];

  for (const feed of input.feeds) {
    const feedUrl = normalizeFeedUrl(feed.xmlUrl);
    if (feedUrl === null) continue;
    if (existingUrls.has(feedUrl)) {
      feedsExisting += 1;
      continue;
    }
    if (activeCount >= MAX_FEEDS_PER_SPACE) {
      feedsSkippedCap += 1;
      continue;
    }
    const safeMeta = sanitizeFeedRemoteMetadata({ siteUrl: feed.htmlUrl });
    const cursor: FeedCursor = {
      etag: null,
      lastModified: null,
      siteUrl: safeMeta.siteUrl,
      defaultProjectId: input.defaultProjectId,
      initialBackfillLimit: DEFAULT_OPML_FEED_BACKFILL,
      lastPolledAt: null,
      lastError: null,
      failureCount: 0,
    };
    const [inserted] = await tx
      .insert(sources)
      .values({
        spaceId: input.spaceId,
        kind: "rss",
        name: feed.title.slice(0, 200),
        externalId: feedUrl,
        cursor,
      })
      .returning({ id: sources.id });
    if (inserted !== undefined) {
      existingUrls.add(feedUrl);
      activeCount += 1;
      feedsSubscribed += 1;
      createdSourceIds.push(inserted.id);
    }
  }

  return {
    feedsParsed: input.feeds.length,
    feedsSubscribed,
    feedsExisting,
    feedsSkippedCap,
    createdSourceIds,
  };
}

export interface PrefetchedFeedPayload {
  readonly parsed: ParsedFeedDocument;
  readonly finalUrl: string;
  readonly etag: string | null;
  readonly lastModified: string | null;
}

export interface PollFeedSourceCoreInput {
  readonly spaceDb: SpaceDb;
  readonly spaceId: string;
  readonly ownerId: string;
  readonly sourceId: string;
  readonly feedFetcher?: FeedFetcherFn | undefined;
  readonly embedTexts?: EmbedTextsFn | undefined;
  readonly prefetchedFeed?: PrefetchedFeedPayload | undefined;
  readonly maxEntries?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export interface FeedSnapshotRehostTarget {
  readonly documentId: string;
  readonly snapshotId: string;
}

export type PollFeedSourceCoreOutcome =
  | { readonly kind: "not_found" }
  | {
      readonly kind: "ok";
      readonly outcome: FeedPollOutcome;
      readonly documentIdsToCache: readonly string[];
      readonly rehostSnapshots: readonly FeedSnapshotRehostTarget[];
    };

function formatFeedFetchError(err: unknown): string {
  if (err instanceof FetchFailed) {
    return `${err.code}: ${err.reason}`.slice(0, 500);
  }
  if (err instanceof Error) {
    return err.message.slice(0, 500);
  }
  return "Feed fetch failed";
}

async function resolveSpaceEntitlement(
  spaceDb: SpaceDb,
  spaceId: string,
  nowMs: number,
): Promise<"entitled" | "lapsed" | "missing"> {
  const rows = await spaceDb.client<
    { readonly plan: string; readonly trial_ends_at: Date | string | null }[]
  >`
    select plan, trial_ends_at
    from public.spaces
    where id = ${spaceId}
    limit 1
  `;
  const row = rows[0];
  if (row === undefined) return "missing";
  const plan = SpacePlanSchema.parse(row.plan);
  const trialEndsAt =
    row.trial_ends_at === null
      ? null
      : row.trial_ends_at instanceof Date
        ? row.trial_ends_at
        : new Date(String(row.trial_ends_at));
  return isSpaceEntitled({ plan, trialEndsAt }, nowMs) ? "entitled" : "lapsed";
}

async function listPendingCacheDocumentIdsInTx(
  tx: AlmetiaDb,
  spaceId: string,
  sourceId: string,
  legacyCursorIds: readonly string[],
): Promise<string[]> {
  const flaggedRows = await tx
    .select({ id: documents.id })
    .from(documents)
    .where(
      and(
        eq(documents.spaceId, spaceId),
        eq(documents.sourceId, sourceId),
        eq(documents.fetchStatus, "pending"),
        isNull(documents.deletedAt),
        sql`coalesce(${documents.metadata}->>'cacheDispatchPending', '') = 'true'`,
      ),
    )
    .orderBy(asc(documents.createdAt));

  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const row of flaggedRows) {
    if (!seen.has(row.id)) {
      seen.add(row.id);
      ordered.push(row.id);
    }
  }

  const remainingLegacy = Array.from(new Set(legacyCursorIds)).filter(
    (id) => !seen.has(id),
  );
  if (remainingLegacy.length > 0) {
    for (
      let start = 0;
      start < remainingLegacy.length;
      start += CACHE_ACK_BATCH_SIZE
    ) {
      const batch = remainingLegacy.slice(start, start + CACHE_ACK_BATCH_SIZE);
      const legacyRows = await tx
        .select({ id: documents.id })
        .from(documents)
        .where(
          and(
            eq(documents.spaceId, spaceId),
            inArray(documents.id, batch),
            eq(documents.fetchStatus, "pending"),
            isNull(documents.deletedAt),
          ),
        );
      for (const row of legacyRows) {
        if (!seen.has(row.id)) {
          seen.add(row.id);
          ordered.push(row.id);
        }
      }
    }
  }

  return ordered;
}

async function listPendingRehostSnapshotsInTx(
  tx: AlmetiaDb,
  spaceId: string,
  sourceId: string,
  newlyCreated: readonly FeedSnapshotRehostTarget[],
): Promise<FeedSnapshotRehostTarget[]> {
  const seenDocIds = new Set<string>();
  const ordered: FeedSnapshotRehostTarget[] = [];
  for (const target of newlyCreated) {
    if (!seenDocIds.has(target.documentId)) {
      seenDocIds.add(target.documentId);
      ordered.push(target);
    }
  }

  const rows = await tx.execute<{
    readonly document_id: string;
    readonly snapshot_id: string;
  }>(sql`
    select
      d.id::text as document_id,
      latest.id::text as snapshot_id
    from public.documents d
    join lateral (
      select s.id
      from public.document_snapshots s
      where s.space_id = d.space_id
        and s.document_id = d.id
        and s.deleted_at is null
      order by s.captured_at desc, s.sync_seq desc, s.id desc
      limit 1
    ) latest on true
    where d.space_id = ${spaceId}::uuid
      and d.source_id = ${sourceId}::uuid
      and d.deleted_at is null
      and (
        (
          d.metadata->'mediaRehost'->>'status' = 'queued'
          and coalesce(d.metadata->'mediaRehost'->>'dispatchConfirmed', 'false') = 'false'
          and latest.id::text = d.metadata->'mediaRehost'->>'snapshotId'
        )
        or (
          coalesce(d.metadata->>'rehostDispatchPending', '') = 'true'
          and d.metadata->'mediaRehost' is null
        )
      )
    order by d.created_at asc
  `);

  for (const row of rows) {
    if (!seenDocIds.has(row.document_id)) {
      seenDocIds.add(row.document_id);
      ordered.push({
        documentId: row.document_id,
        snapshotId: row.snapshot_id,
      });
    }
  }

  return ordered;
}

export async function acknowledgeFeedCacheDispatches(
  spaceDb: SpaceDb,
  input: {
    readonly spaceId: string;
    readonly ownerId: string;
    readonly sourceId: string;
    readonly dispatchedDocumentIds: readonly string[];
  },
): Promise<void> {
  if (input.dispatchedDocumentIds.length === 0) return;
  const uniqueIds = Array.from(new Set(input.dispatchedDocumentIds));
  const dispatchedSet = new Set(uniqueIds);
  await withSpaceTransaction(
    spaceDb,
    { userId: input.ownerId, role: "authenticated" },
    async (tx) => {
      for (
        let start = 0;
        start < uniqueIds.length;
        start += CACHE_ACK_BATCH_SIZE
      ) {
        const batch = uniqueIds.slice(start, start + CACHE_ACK_BATCH_SIZE);
        await tx
          .update(documents)
          .set({
            metadata: sql`coalesce(${documents.metadata}, '{}'::jsonb) - 'cacheDispatchPending'`,
          })
          .where(
            and(
              eq(documents.spaceId, input.spaceId),
              inArray(documents.id, batch),
              isNull(documents.deletedAt),
            ),
          );
      }

      const rows = await tx
        .select({ cursor: sources.cursor })
        .from(sources)
        .where(
          and(
            eq(sources.spaceId, input.spaceId),
            eq(sources.id, input.sourceId),
            isNull(sources.deletedAt),
          ),
        )
        .limit(1)
        .for("update");
      const current = rows[0];
      if (current === undefined) return;
      const liveCursor = parseFeedCursor(current.cursor);
      const priorLegacy = liveCursor.pendingCacheDocumentIds ?? [];
      if (priorLegacy.length > 0) {
        const remaining = priorLegacy.filter((id) => !dispatchedSet.has(id));
        await tx
          .update(sources)
          .set({
            cursor: sql`coalesce(${sources.cursor}, '{}'::jsonb) || ${JSON.stringify({ pendingCacheDocumentIds: remaining })}::jsonb`,
          })
          .where(
            and(
              eq(sources.spaceId, input.spaceId),
              eq(sources.id, input.sourceId),
              isNull(sources.deletedAt),
            ),
          );
      }
    },
  );
}

function sortInitialBackfillEntries(
  entries: readonly ParsedFeedEntry[],
): ParsedFeedEntry[] {
  return entries
    .map((entry, index) => {
      const parsedMs =
        entry.publishedAt !== null ? Date.parse(entry.publishedAt) : Number.NaN;
      const hasDate = Number.isFinite(parsedMs);
      return {
        entry,
        index,
        hasDate,
        publishedMs: hasDate ? parsedMs : 0,
      };
    })
    .sort((a, b) => {
      if (a.hasDate && b.hasDate && a.publishedMs !== b.publishedMs) {
        return b.publishedMs - a.publishedMs;
      }
      if (a.hasDate !== b.hasDate) {
        return a.hasDate ? -1 : 1;
      }
      return a.index - b.index;
    })
    .map((item) => item.entry);
}

export async function pollFeedSourceCore(
  input: PollFeedSourceCoreInput,
): Promise<PollFeedSourceCoreOutcome> {
  const nowValue = (input.nowMs ?? Date.now)();
  const now = new Date(nowValue);
  const nowIso = now.toISOString();

  const entitlement = await resolveSpaceEntitlement(
    input.spaceDb,
    input.spaceId,
    nowValue,
  );
  if (entitlement === "missing") {
    return { kind: "not_found" };
  }
  if (entitlement === "lapsed") {
    return {
      kind: "ok",
      outcome: {
        sourceId: input.sourceId,
        status: "skipped_lapsed",
        entriesFound: 0,
        entriesIngested: 0,
        entriesDuplicate: 0,
        cacheJobsDispatched: 0,
        error: null,
      },
      documentIdsToCache: [],
      rehostSnapshots: [],
    };
  }

  const loaded = await withSpaceTransaction(
    input.spaceDb,
    { userId: input.ownerId, role: "authenticated" },
    async (tx) => {
      const rows = await tx
        .select({
          id: sources.id,
          name: sources.name,
          externalId: sources.externalId,
          cursor: sources.cursor,
          lastSyncedAt: sources.lastSyncedAt,
        })
        .from(sources)
        .where(
          and(
            eq(sources.spaceId, input.spaceId),
            eq(sources.id, input.sourceId),
            eq(sources.kind, "rss"),
            isNull(sources.deletedAt),
          ),
        )
        .limit(1);
      return rows[0] ?? null;
    },
  );

  if (loaded === null || loaded.externalId === null) {
    return { kind: "not_found" };
  }

  const feedUrl = loaded.externalId;
  const cursor = parseFeedCursor(loaded.cursor);
  const fetcher = input.feedFetcher ?? fetchGuardedResource;

  let parsedFeed: ParsedFeedDocument;
  let nextEtag: string | null = cursor.etag ?? null;
  let nextLastModified: string | null = cursor.lastModified ?? null;

  if (input.prefetchedFeed !== undefined) {
    parsedFeed = input.prefetchedFeed.parsed;
    nextEtag = input.prefetchedFeed.etag ?? nextEtag;
    nextLastModified = input.prefetchedFeed.lastModified ?? nextLastModified;
  } else {
    try {
      const res = await fetcher(feedUrl, {
        accept: FEED_ACCEPT_HEADER,
        ifNoneMatch: cursor.etag ?? null,
        ifModifiedSince: cursor.lastModified ?? null,
        allowNotModified: true,
      });

      if (res.status === "not_modified") {
        const notModifiedResult = await withSpaceTransaction(
          input.spaceDb,
          { userId: input.ownerId, role: "authenticated" },
          async (tx) => {
            const liveRows = await tx
              .select({ cursor: sources.cursor })
              .from(sources)
              .where(
                and(
                  eq(sources.spaceId, input.spaceId),
                  eq(sources.id, input.sourceId),
                  isNull(sources.deletedAt),
                ),
              )
              .limit(1)
              .for("update");
            const liveRow = liveRows[0];
            if (liveRow === undefined) {
              return { kind: "not_found" as const };
            }
            const liveCursor = parseFeedCursor(liveRow.cursor);
            const stillPending = await listPendingCacheDocumentIdsInTx(
              tx,
              input.spaceId,
              input.sourceId,
              liveCursor.pendingCacheDocumentIds ?? [],
            );
            const pendingRehostSnapshots = await listPendingRehostSnapshotsInTx(
              tx,
              input.spaceId,
              input.sourceId,
              [],
            );
            const safeValidators = sanitizeFeedRemoteMetadata({
              etag: res.etag ?? liveCursor.etag ?? null,
              lastModified: res.lastModified ?? liveCursor.lastModified ?? null,
            });
            const pollPatch: Partial<FeedCursor> = {
              etag: safeValidators.etag,
              lastModified: safeValidators.lastModified,
              lastPolledAt: nowIso,
              lastError: null,
              failureCount: 0,
            };
            await tx
              .update(sources)
              .set({
                lastSyncedAt: now,
                cursor: sql`coalesce(${sources.cursor}, '{}'::jsonb) || ${JSON.stringify(pollPatch)}::jsonb`,
              })
              .where(
                and(
                  eq(sources.spaceId, input.spaceId),
                  eq(sources.id, input.sourceId),
                  isNull(sources.deletedAt),
                ),
              );
            return {
              kind: "ok" as const,
              stillPending,
              pendingRehostSnapshots,
            };
          },
        );
        if (notModifiedResult.kind === "not_found") {
          return { kind: "not_found" };
        }
        return {
          kind: "ok",
          outcome: {
            sourceId: input.sourceId,
            status: "not_modified",
            entriesFound: 0,
            entriesIngested: 0,
            entriesDuplicate: 0,
            cacheJobsDispatched: 0,
            error: null,
          },
          documentIdsToCache: notModifiedResult.stillPending,
          rehostSnapshots: notModifiedResult.pendingRehostSnapshots,
        };
      }

      parsedFeed = parseFeedDocument(res.body, res.finalUrl);
      nextEtag = res.etag ?? cursor.etag ?? null;
      nextLastModified = res.lastModified ?? cursor.lastModified ?? null;
    } catch (err) {
      const errorMessage = formatFeedFetchError(err);
      const errorPatch: Partial<FeedCursor> = {
        lastPolledAt: nowIso,
        lastError: errorMessage,
      };
      await withSpaceTransaction(
        input.spaceDb,
        { userId: input.ownerId, role: "authenticated" },
        async (tx) => {
          await tx
            .update(sources)
            .set({
              cursor: sql`coalesce(${sources.cursor}, '{}'::jsonb) || ${JSON.stringify(errorPatch)}::jsonb || jsonb_build_object('failureCount', coalesce((${sources.cursor}->>'failureCount')::int, 0) + 1)`,
            })
            .where(
              and(
                eq(sources.spaceId, input.spaceId),
                eq(sources.id, input.sourceId),
                isNull(sources.deletedAt),
              ),
            );
        },
      );
      return {
        kind: "ok",
        outcome: {
          sourceId: input.sourceId,
          status: "error",
          entriesFound: 0,
          entriesIngested: 0,
          entriesDuplicate: 0,
          cacheJobsDispatched: 0,
          error: errorMessage,
        },
        documentIdsToCache: [],
        rehostSnapshots: [],
      };
    }
  }

  const isInitialPoll =
    cursor.backfillCompleted !== true &&
    (cursor.initialBackfillLimit != null || loaded.lastSyncedAt === null);
  const legacySkippedHashesSet = new Set(cursor.skippedEntryHashes ?? []);
  const skippedDigestSet = decodeSkippedEntryBlob(
    cursor.skippedEntryHashesBlob,
  );
  const effectiveLimit =
    input.maxEntries ??
    (isInitialPoll && cursor.initialBackfillLimit != null
      ? cursor.initialBackfillLimit
      : MAX_POLL_ENTRIES_PER_RUN);

  const selectedEntries: ParsedFeedEntry[] = [];

  if (isInitialPoll) {
    const orderedInitialEntries = sortInitialBackfillEntries(
      parsedFeed.entries,
    );
    for (const entry of orderedInitialEntries.slice(0, effectiveLimit)) {
      selectedEntries.push(entry);
    }
  } else {
    const nonSkippedEntries: ParsedFeedEntry[] = [];
    for (const entry of parsedFeed.entries) {
      if (
        skippedDigestSet.has(computeFeedEntryExclusionHex(entry.entryKey)) ||
        legacySkippedHashesSet.has(computeFeedEntryShortHash(entry.entryKey))
      ) {
        continue;
      }
      nonSkippedEntries.push(entry);
    }

    const existingCapturedKeys = new Set<string>();
    if (nonSkippedEntries.length > 0) {
      const keysToCheck = nonSkippedEntries.map((entry) =>
        computeFeedEntryIdempotencyKey(input.sourceId, entry.entryKey),
      );
      const existingRows = await withSpaceTransaction(
        input.spaceDb,
        { userId: input.ownerId, role: "authenticated" },
        async (tx) =>
          tx
            .select({
              idempotencyKey: captureEvents.idempotencyKey,
              state: captureEvents.state,
              leaseExpiresAt: captureEvents.leaseExpiresAt,
            })
            .from(captureEvents)
            .where(
              and(
                eq(captureEvents.spaceId, input.spaceId),
                eq(captureEvents.provider, "rss"),
                inArray(captureEvents.idempotencyKey, keysToCheck),
              ),
            ),
      );
      const checkNowMs = Date.now();
      for (const row of existingRows) {
        const leaseExpired =
          row.state === "processing" &&
          row.leaseExpiresAt !== null &&
          row.leaseExpiresAt.getTime() < checkNowMs;
        if (row.state !== "received" && !leaseExpired) {
          existingCapturedKeys.add(row.idempotencyKey);
        }
      }
    }

    const unseenEntries: ParsedFeedEntry[] = [];
    for (const entry of nonSkippedEntries) {
      const key = computeFeedEntryIdempotencyKey(
        input.sourceId,
        entry.entryKey,
      );
      if (existingCapturedKeys.has(key)) {
        continue;
      }
      unseenEntries.push(entry);
    }

    for (const entry of unseenEntries.slice(0, effectiveLimit)) {
      selectedEntries.push(entry);
    }
  }

  const precomputedByKey = new Map<
    string,
    NonNullable<MaterializeFeedEntryInput["precomputedChunks"]>
  >();
  if (selectedEntries.length > 0) {
    const rawChunksByEntry: {
      readonly entryKey: string;
      readonly chunks: ReturnType<typeof chunkMarkdown>;
    }[] = [];
    const allTexts: string[] = [];

    for (const entry of selectedEntries) {
      const { cleanedMarkdown: cleaned } =
        prepareFeedEntrySnapshotContent(entry);
      if (cleaned.length === 0) continue;
      const entryChunks = chunkMarkdown(cleaned);
      if (entryChunks.length === 0) continue;
      rawChunksByEntry.push({ entryKey: entry.entryKey, chunks: entryChunks });
      for (const chunk of entryChunks) {
        allTexts.push(chunk.content);
      }
    }

    const vectors =
      allTexts.length > 0 && input.embedTexts !== undefined
        ? await input.embedTexts(allTexts)
        : allTexts.map(() => []);

    let offset = 0;
    for (const item of rawChunksByEntry) {
      const built = item.chunks.map((chunk) => {
        const vec = vectors[offset] ?? [];
        offset += 1;
        return {
          chunkIndex: chunk.chunkIndex,
          content: chunk.content,
          anchor: chunk.anchor,
          embedding: vec.length === 1536 ? vec : null,
        };
      });
      precomputedByKey.set(item.entryKey, built);
    }
  }

  const txResult = await withSpaceTransaction(
    input.spaceDb,
    { userId: input.ownerId, role: "authenticated" },
    async (tx) => {
      const liveSourceRows = await tx
        .select({ cursor: sources.cursor, lastSyncedAt: sources.lastSyncedAt })
        .from(sources)
        .where(
          and(
            eq(sources.spaceId, input.spaceId),
            eq(sources.id, input.sourceId),
            isNull(sources.deletedAt),
          ),
        )
        .limit(1)
        .for("update");
      const liveSource = liveSourceRows[0];
      if (liveSource === undefined) {
        return { kind: "not_found" as const };
      }
      const liveCursor = parseFeedCursor(liveSource.cursor);
      const liveIsInitialPoll =
        liveCursor.backfillCompleted !== true &&
        (liveCursor.initialBackfillLimit != null ||
          liveSource.lastSyncedAt === null);
      const liveSkippedDigestSet = decodeSkippedEntryBlob(
        liveCursor.skippedEntryHashesBlob,
      );
      const liveLegacySkippedSet = new Set(liveCursor.skippedEntryHashes ?? []);

      const liveSelectedEntries: ParsedFeedEntry[] = [];
      let liveSkippedCount = 0;
      let liveHasOverflow = false;

      if (liveIsInitialPoll) {
        const liveInitialLimit =
          input.maxEntries ??
          liveCursor.initialBackfillLimit ??
          MAX_POLL_ENTRIES_PER_RUN;
        const orderedInitial = sortInitialBackfillEntries(parsedFeed.entries);
        for (const entry of orderedInitial) {
          if (liveSelectedEntries.length < liveInitialLimit) {
            liveSelectedEntries.push(entry);
          } else {
            liveSkippedDigestSet.add(
              computeFeedEntryExclusionHex(entry.entryKey),
            );
          }
        }
      } else {
        const liveRegularLimit = input.maxEntries ?? MAX_POLL_ENTRIES_PER_RUN;
        const nonSkipped: ParsedFeedEntry[] = [];
        for (const entry of parsedFeed.entries) {
          if (
            liveSkippedDigestSet.has(
              computeFeedEntryExclusionHex(entry.entryKey),
            ) ||
            liveLegacySkippedSet.has(computeFeedEntryShortHash(entry.entryKey))
          ) {
            liveSkippedCount += 1;
            continue;
          }
          nonSkipped.push(entry);
        }

        const liveCapturedKeys = new Set<string>();
        if (nonSkipped.length > 0) {
          const keysToCheck = nonSkipped.map((entry) =>
            computeFeedEntryIdempotencyKey(input.sourceId, entry.entryKey),
          );
          const existingRows = await tx
            .select({
              idempotencyKey: captureEvents.idempotencyKey,
              state: captureEvents.state,
              leaseExpiresAt: captureEvents.leaseExpiresAt,
            })
            .from(captureEvents)
            .where(
              and(
                eq(captureEvents.spaceId, input.spaceId),
                eq(captureEvents.provider, "rss"),
                inArray(captureEvents.idempotencyKey, keysToCheck),
              ),
            );
          const checkNowMs = Date.now();
          for (const row of existingRows) {
            const leaseExpired =
              row.state === "processing" &&
              row.leaseExpiresAt !== null &&
              row.leaseExpiresAt.getTime() < checkNowMs;
            if (row.state !== "received" && !leaseExpired) {
              liveCapturedKeys.add(row.idempotencyKey);
            }
          }
        }

        const unseen: ParsedFeedEntry[] = [];
        for (const entry of nonSkipped) {
          const key = computeFeedEntryIdempotencyKey(
            input.sourceId,
            entry.entryKey,
          );
          if (liveCapturedKeys.has(key)) {
            liveSkippedCount += 1;
            continue;
          }
          unseen.push(entry);
        }

        liveHasOverflow = unseen.length > liveRegularLimit;
        for (const entry of unseen.slice(0, liveRegularLimit)) {
          liveSelectedEntries.push(entry);
        }
      }

      const defaultProjectId = liveCursor.defaultProjectId ?? null;

      let activeProjectId: string | null = null;
      let resolvedToInbox = false;
      if (defaultProjectId !== null) {
        const projRows = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(
              eq(projects.spaceId, input.spaceId),
              eq(projects.id, defaultProjectId),
              isNull(projects.deletedAt),
            ),
          )
          .limit(1);
        if (projRows[0] !== undefined) {
          activeProjectId = projRows[0].id;
        } else {
          resolvedToInbox = true;
        }
      }

      let entriesIngested = 0;
      let entriesDuplicate = liveSkippedCount;
      const documentIdsToCache: string[] = [];
      const rehostSnapshots: FeedSnapshotRehostTarget[] = [];

      for (const entry of liveSelectedEntries) {
        const result = await ingestFeedEntryWithCaptureInTx(tx, {
          spaceId: input.spaceId,
          sourceId: input.sourceId,
          feedUrl,
          entry,
          defaultProjectId,
          activeProjectId,
          resolvedToInbox,
          precomputedChunks: precomputedByKey.get(entry.entryKey),
        });
        if (result.status === "ingested") {
          entriesIngested += 1;
        } else {
          entriesDuplicate += 1;
        }
        if (result.shouldQueueCache && result.documentId !== null) {
          documentIdsToCache.push(result.documentId);
        } else if (
          result.hasExternalMedia &&
          result.documentId !== null &&
          result.snapshotId !== null
        ) {
          rehostSnapshots.push({
            documentId: result.documentId,
            snapshotId: result.snapshotId,
          });
        }
      }

      const mergedPendingCacheIds = await listPendingCacheDocumentIdsInTx(
        tx,
        input.spaceId,
        input.sourceId,
        [...(liveCursor.pendingCacheDocumentIds ?? []), ...documentIdsToCache],
      );
      const mergedPendingRehostSnapshots = await listPendingRehostSnapshotsInTx(
        tx,
        input.spaceId,
        input.sourceId,
        rehostSnapshots,
      );

      const safeMeta = sanitizeFeedRemoteMetadata({
        etag: liveHasOverflow ? (liveCursor.etag ?? null) : nextEtag,
        lastModified: liveHasOverflow
          ? (liveCursor.lastModified ?? null)
          : nextLastModified,
        siteUrl: parsedFeed.siteUrl ?? liveCursor.siteUrl ?? null,
      });
      const pollPatch: Partial<FeedCursor> = {
        etag: safeMeta.etag,
        lastModified: safeMeta.lastModified,
        siteUrl: safeMeta.siteUrl,
        initialBackfillLimit: null,
        backfillCompleted: true,
        lastPolledAt: nowIso,
        lastError: null,
        failureCount: 0,
        ...(liveIsInitialPoll
          ? {
              skippedEntryHashesBlob:
                encodeSkippedEntryBlob(liveSkippedDigestSet),
            }
          : {}),
      };

      await tx
        .update(sources)
        .set({
          lastSyncedAt: now,
          cursor: sql`coalesce(${sources.cursor}, '{}'::jsonb) || ${JSON.stringify(pollPatch)}::jsonb`,
        })
        .where(
          and(
            eq(sources.spaceId, input.spaceId),
            eq(sources.id, input.sourceId),
            isNull(sources.deletedAt),
          ),
        );

      return {
        kind: "ok" as const,
        entriesIngested,
        entriesDuplicate,
        documentIdsToCache: mergedPendingCacheIds,
        rehostSnapshots: mergedPendingRehostSnapshots,
      };
    },
  );

  if (txResult.kind === "not_found") {
    return { kind: "not_found" };
  }

  return {
    kind: "ok",
    outcome: {
      sourceId: input.sourceId,
      status: "ok",
      entriesFound: parsedFeed.entries.length,
      entriesIngested: txResult.entriesIngested,
      entriesDuplicate: txResult.entriesDuplicate,
      cacheJobsDispatched: 0,
      error: null,
    },
    documentIdsToCache: txResult.documentIdsToCache,
    rehostSnapshots: txResult.rehostSnapshots,
  };
}
