import { createHash } from "node:crypto";
import { domainToUnicode } from "node:url";
import {
  type CanonicalContentFormat,
  type CanonicalEmbeddedMedia,
  type CanonicalImportBatch,
  computeHighlightHash,
  htmlToCleanMarkdown,
  looksLikeHtmlFragment,
  normalizeBookKey,
  normalizeBookTitle,
  normalizeImportBatch,
  normalizeMixedMarkdownImages,
} from "@almetia/connectors";
import {
  type AlmetiaDb,
  chunks,
  documentMedia,
  documentMediaLinks,
  documentSnapshots,
  documents,
  highlights,
  sources,
} from "@almetia/db";
import { formatMediaRef } from "@almetia/schemas";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { parseHTML } from "linkedom";
import { chunkMarkdown, type TextChunk } from "./chunker";
import {
  canonicalizeUrl,
  EMBEDDED_MEDIA_PLACEHOLDER_SCHEMES,
  escapeMarkdownHtmlTags,
  extractHtmlImageUrls,
  extractMarkdownImageUrls,
  plainTextToSanitizedHtml,
  rewriteMarkdownImageUrls,
  sanitize,
  sanitizeMarkdown,
  sanitizePlainTextSnapshot,
  scanMarkdownImageOccurrences,
  stripUnresolvedEmbeddedImagePlaceholders,
} from "./extract";
import type { StagedEmbeddedMediaBatch } from "./media-rehost";

export interface CanonicalUrlDocumentRow {
  readonly id: string;
  readonly spaceId: string;
  readonly title: string;
  readonly canonicalUrl: string | null;
  readonly asin: string | null;
  readonly externalId: string | null;
  readonly readingStatus: string;
  readonly brainStatus: string;
  readonly fetchStatus: string;
  readonly fetchError: string | null;
  readonly fetchAttempts: number;
  readonly deletedAt: Date | null;
}

export const CANONICAL_URL_DOCUMENT_FIELDS = {
  id: documents.id,
  spaceId: documents.spaceId,
  title: documents.title,
  canonicalUrl: documents.canonicalUrl,
  asin: documents.asin,
  externalId: documents.externalId,
  readingStatus: documents.readingStatus,
  brainStatus: documents.brainStatus,
  fetchStatus: documents.fetchStatus,
  fetchError: documents.fetchError,
  fetchAttempts: documents.fetchAttempts,
  deletedAt: documents.deletedAt,
};

function isPgErrorCode(error: unknown, code: string): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("code" in error && Reflect.get(error, "code") === code) return true;
  if ("cause" in error) {
    return isPgErrorCode(Reflect.get(error, "cause"), code);
  }
  return false;
}

export function tryCanonicalizeUrl(rawUrl: string): string | null {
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
  if (asciiHost === "www.youtube.com") {
    hosts.push(
      "youtube.com",
      "m.youtube.com",
      "music.youtube.com",
      "youtu.be",
      "www.youtu.be",
      "youtube-nocookie.com",
      "www.youtube-nocookie.com",
    );
  }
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

export async function findDocumentByCanonicalUrl(
  tx: AlmetiaDb,
  spaceId: string,
  canonicalUrl: string,
  options?: { readonly includeDeleted?: boolean },
): Promise<CanonicalUrlDocumentRow | undefined> {
  const includeDeleted = options?.includeDeleted ?? false;
  const activeFirstOrder = sql`case when ${documents.deletedAt} is null then 0 else 1 end`;
  const exactWhere = includeDeleted
    ? and(
        eq(documents.spaceId, spaceId),
        eq(documents.canonicalUrl, canonicalUrl),
      )
    : and(
        eq(documents.spaceId, spaceId),
        eq(documents.canonicalUrl, canonicalUrl),
        isNull(documents.deletedAt),
      );
  const exactRows = await tx
    .select(CANONICAL_URL_DOCUMENT_FIELDS)
    .from(documents)
    .where(exactWhere)
    .orderBy(asc(activeFirstOrder), asc(documents.createdAt))
    .limit(1);
  if (exactRows[0] !== undefined) {
    return exactRows[0];
  }

  const parsedCanonical = tryCanonicalizeUrl(canonicalUrl);
  if (parsedCanonical === null) {
    return undefined;
  }

  const hostCandidates = urlHostCandidates(parsedCanonical);
  const hostExpr = sql`rtrim(lower(substring(btrim(${documents.canonicalUrl}) from '^[a-zA-Z][a-zA-Z0-9+.-]*://(?:[^/?#\\\\@]*@)?([^/?#\\\\]+)')), ':')`;
  const legacyConditions = [
    eq(documents.spaceId, spaceId),
    isNotNull(documents.canonicalUrl),
    sql`${hostExpr} in (${sql.join(
      hostCandidates.map((host) => sql`${host}`),
      sql`, `,
    )})`,
  ];
  if (!includeDeleted) {
    legacyConditions.push(isNull(documents.deletedAt));
  }
  const legacyCandidates = await tx
    .select(CANONICAL_URL_DOCUMENT_FIELDS)
    .from(documents)
    .where(and(...legacyConditions))
    .orderBy(asc(activeFirstOrder), asc(documents.createdAt));
  return legacyCandidates.find(
    (row) =>
      row.canonicalUrl !== null &&
      tryCanonicalizeUrl(row.canonicalUrl) === parsedCanonical,
  );
}

export interface ImportSummary {
  readonly sourceId: string;
  readonly documentsCreated: number;
  readonly documentsMatched: number;
  readonly highlightsCreated: number;
  readonly highlightsSkipped: number;
  readonly recallCardsCreated: number;
}

export type EmbedTextsFn = (
  texts: readonly string[],
) => Promise<readonly (readonly number[])[]>;

export const EMBEDDING_VECTOR_DIMENSIONS = 1536;
export const DOCUMENT_TITLE_EMBEDDING_MAX_CHARS = 2000;
export const SNAPSHOT_CHUNK_INSERT_BATCH_SIZE = 200;
export const SNAPSHOT_CHUNK_EMBED_BATCH_SIZE = 128;

type MaybeEmbedding = readonly number[] | null | undefined;

export function buildDocumentTitleEmbeddingText(
  title: string,
  author?: string | null,
): string {
  const trimmedTitle = title.trim();
  const trimmedAuthor = author?.trim() ?? "";
  const combined =
    trimmedAuthor.length > 0
      ? `${trimmedTitle}\n${trimmedAuthor}`
      : trimmedTitle;
  return combined.slice(0, DOCUMENT_TITLE_EMBEDDING_MAX_CHARS).trim();
}

export function validEmbeddingOrNull(vector: MaybeEmbedding): number[] | null {
  if (vector === null || vector === undefined) return null;
  if (vector.length !== EMBEDDING_VECTOR_DIMENSIONS) return null;
  if (!vector.every((value) => Number.isFinite(value))) return null;
  return [...vector];
}

export async function embedTextsInBatches(
  embedTexts: EmbedTextsFn,
  texts: readonly string[],
  batchSize = SNAPSHOT_CHUNK_EMBED_BATCH_SIZE,
): Promise<readonly MaybeEmbedding[]> {
  const vectors: MaybeEmbedding[] = [];
  for (let start = 0; start < texts.length; start += batchSize) {
    const batch = texts.slice(start, start + batchSize);
    const batchVectors = await embedTexts(batch);
    for (let index = 0; index < batch.length; index += 1) {
      vectors.push(batchVectors[index]);
    }
  }
  return vectors;
}

export interface DocumentTitleIdentity {
  readonly title: string;
  readonly author: string | null;
}

export interface TitleEmbeddingCandidate {
  readonly text: string;
  readonly vector: MaybeEmbedding;
}

export async function embedDocumentTitleCandidates(
  embedTexts: EmbedTextsFn,
  identities: readonly DocumentTitleIdentity[],
): Promise<readonly TitleEmbeddingCandidate[]> {
  const texts = Array.from(
    new Set(
      identities
        .map((identity) =>
          buildDocumentTitleEmbeddingText(identity.title, identity.author),
        )
        .filter((text) => text.length > 0),
    ),
  );
  if (texts.length === 0) return [];
  const vectors = await embedTexts(texts);
  return texts.map((text, index) => ({ text, vector: vectors[index] }));
}

export function titleEmbeddingFor(
  candidates: readonly TitleEmbeddingCandidate[],
  identity: DocumentTitleIdentity,
): number[] | null {
  const text = buildDocumentTitleEmbeddingText(identity.title, identity.author);
  const match = candidates.find((candidate) => candidate.text === text);
  return validEmbeddingOrNull(match?.vector);
}

export function titleEmbeddingUpdate(
  candidates: readonly TitleEmbeddingCandidate[],
  previous: DocumentTitleIdentity,
  next: DocumentTitleIdentity,
): { readonly titleEmbedding?: number[] | null } {
  const vector = titleEmbeddingFor(candidates, next);
  if (vector !== null) return { titleEmbedding: vector };
  const titleChanged =
    buildDocumentTitleEmbeddingText(previous.title, previous.author) !==
    buildDocumentTitleEmbeddingText(next.title, next.author);
  return titleChanged ? { titleEmbedding: null } : {};
}

export interface ReplaceDocumentSnapshotChunksInput {
  readonly spaceId: string;
  readonly documentId: string;
  readonly markdownContent: string;
  readonly chunks?: readonly TextChunk[] | undefined;
  readonly embeddings?: readonly MaybeEmbedding[] | undefined;
  readonly maxChars?: number | undefined;
  readonly overlapChars?: number | undefined;
}

export async function replaceDocumentSnapshotChunks(
  tx: AlmetiaDb,
  input: ReplaceDocumentSnapshotChunksInput,
): Promise<number> {
  await tx
    .select({ id: documents.id })
    .from(documents)
    .where(
      and(
        eq(documents.spaceId, input.spaceId),
        eq(documents.id, input.documentId),
      ),
    )
    .for("no key update");
  await tx
    .update(chunks)
    .set({ deletedAt: new Date() })
    .where(
      and(
        eq(chunks.spaceId, input.spaceId),
        eq(chunks.documentId, input.documentId),
        isNull(chunks.highlightId),
        isNull(chunks.noteId),
        isNull(chunks.deletedAt),
      ),
    );
  const textChunks =
    input.chunks ??
    chunkMarkdown(input.markdownContent, input.maxChars, input.overlapChars);
  const rows = textChunks.map((chunk, index) => ({
    spaceId: input.spaceId,
    documentId: input.documentId,
    chunkIndex: chunk.chunkIndex,
    content: chunk.content,
    anchor: { ...chunk.anchor },
    embedding: validEmbeddingOrNull(input.embeddings?.[index]),
  }));
  for (
    let start = 0;
    start < rows.length;
    start += SNAPSHOT_CHUNK_INSERT_BATCH_SIZE
  ) {
    await tx
      .insert(chunks)
      .values(rows.slice(start, start + SNAPSHOT_CHUNK_INSERT_BATCH_SIZE));
  }
  return rows.length;
}

export async function chunkAndEmbedSnapshot(
  embedTexts: EmbedTextsFn,
  markdownContent: string,
): Promise<{
  readonly chunks: readonly TextChunk[];
  readonly embeddings: readonly MaybeEmbedding[];
}> {
  const textChunks = chunkMarkdown(markdownContent);
  const embeddings = await embedTextsInBatches(
    embedTexts,
    textChunks.map((chunk) => chunk.content),
  );
  return { chunks: textChunks, embeddings };
}

function chunksMatchExpected(
  active: readonly { readonly chunkIndex: number; readonly content: string }[],
  expected: readonly TextChunk[],
): boolean {
  return (
    active.length === expected.length &&
    expected.every(
      (chunk, index) =>
        active[index]?.chunkIndex === chunk.chunkIndex &&
        active[index]?.content === chunk.content,
    )
  );
}

async function loadLatestLiveSnapshot(
  tx: AlmetiaDb,
  spaceId: string,
  documentId: string,
): Promise<{ readonly id: string; readonly markdownContent: string } | null> {
  const rows = await tx
    .select({
      id: documentSnapshots.id,
      markdownContent: documentSnapshots.markdownContent,
    })
    .from(documentSnapshots)
    .where(
      and(
        eq(documentSnapshots.spaceId, spaceId),
        eq(documentSnapshots.documentId, documentId),
        isNull(documentSnapshots.deletedAt),
      ),
    )
    .orderBy(desc(documentSnapshots.capturedAt), desc(documentSnapshots.id))
    .limit(1);
  return rows[0] ?? null;
}

interface ActiveDocumentBodyChunk {
  readonly id: string;
  readonly chunkIndex: number;
  readonly content: string;
  readonly hasEmbedding: boolean;
}

async function loadActiveDocumentBodyChunks(
  tx: AlmetiaDb,
  spaceId: string,
  documentId: string,
): Promise<readonly ActiveDocumentBodyChunk[]> {
  const rows = await tx
    .select({
      id: chunks.id,
      chunkIndex: chunks.chunkIndex,
      content: chunks.content,
      hasEmbedding: sql<boolean>`${chunks.embedding} is not null`,
    })
    .from(chunks)
    .where(
      and(
        eq(chunks.spaceId, spaceId),
        eq(chunks.documentId, documentId),
        isNull(chunks.highlightId),
        isNull(chunks.noteId),
        isNull(chunks.deletedAt),
      ),
    )
    .orderBy(asc(chunks.chunkIndex));
  return rows.map((row) => ({
    id: row.id,
    chunkIndex: row.chunkIndex,
    content: row.content,
    hasEmbedding: Boolean(row.hasEmbedding),
  }));
}

export async function repairLatestSnapshotChunks(
  tx: AlmetiaDb,
  spaceId: string,
  documentId: string,
  embedTexts: EmbedTextsFn,
): Promise<boolean> {
  const latest = await loadLatestLiveSnapshot(tx, spaceId, documentId);
  if (latest === null) return false;
  const expected = chunkMarkdown(latest.markdownContent);
  const active = await loadActiveDocumentBodyChunks(tx, spaceId, documentId);
  const textMatches = chunksMatchExpected(active, expected);
  const missingIndices = textMatches
    ? active.flatMap((row, index) => (row.hasEmbedding ? [] : [index]))
    : [];
  if (textMatches && missingIndices.length === 0) return false;

  const embeddingsByIndex = new Map<number, number[]>();
  let fullEmbeddings: readonly MaybeEmbedding[] | undefined;
  if (textMatches) {
    const missingTexts = missingIndices.map(
      (index) => expected[index]?.content ?? "",
    );
    const backfilled = await embedTextsInBatches(embedTexts, missingTexts);
    for (const [offset, chunkIdx] of missingIndices.entries()) {
      const vector = validEmbeddingOrNull(backfilled[offset]);
      if (vector !== null) embeddingsByIndex.set(chunkIdx, vector);
    }
    if (embeddingsByIndex.size === 0) return false;
  } else {
    fullEmbeddings = await embedTextsInBatches(
      embedTexts,
      expected.map((chunk) => chunk.content),
    );
  }

  const lockedDocs = await tx
    .select({ id: documents.id })
    .from(documents)
    .where(
      and(
        eq(documents.spaceId, spaceId),
        eq(documents.id, documentId),
        isNull(documents.deletedAt),
      ),
    )
    .for("no key update");
  if (lockedDocs[0] === undefined) return false;
  const currentLatest = await loadLatestLiveSnapshot(tx, spaceId, documentId);
  if (
    currentLatest === null ||
    currentLatest.id !== latest.id ||
    currentLatest.markdownContent !== latest.markdownContent
  ) {
    return false;
  }
  const currentActive = await loadActiveDocumentBodyChunks(
    tx,
    spaceId,
    documentId,
  );
  if (chunksMatchExpected(currentActive, expected)) {
    let updated = 0;
    for (const [index, row] of currentActive.entries()) {
      if (row.hasEmbedding) continue;
      const vector =
        embeddingsByIndex.get(index) ??
        validEmbeddingOrNull(fullEmbeddings?.[index]);
      if (vector === null) continue;
      await tx
        .update(chunks)
        .set({ embedding: vector })
        .where(
          and(
            eq(chunks.spaceId, spaceId),
            eq(chunks.id, row.id),
            isNull(chunks.embedding),
            isNull(chunks.deletedAt),
          ),
        );
      updated += 1;
    }
    return updated > 0;
  }
  const replacementEmbeddings =
    fullEmbeddings ??
    (await embedTextsInBatches(
      embedTexts,
      expected.map((chunk) => chunk.content),
    ));
  await replaceDocumentSnapshotChunks(tx, {
    spaceId,
    documentId,
    markdownContent: latest.markdownContent,
    chunks: expected,
    embeddings: replacementEmbeddings,
  });
  return true;
}

export interface PersistedSnapshotMediaTarget {
  readonly documentId: string;
  readonly snapshotId: string;
  readonly hasExternalMedia: boolean;
  readonly embeddedMedia: readonly CanonicalEmbeddedMedia[];
  readonly stagedMediaIds?: readonly string[] | undefined;
}

export interface PersistImportBatchOptions {
  readonly bodyFormat?: CanonicalContentFormat;
  readonly onFirstDocumentId?: (documentId: string) => void;
  readonly onDocumentId?: (documentId: string, isDeleted: boolean) => void;
  readonly onSnapshotCreated?: (target: PersistedSnapshotMediaTarget) => void;
  readonly stagedEmbeddedMedia?: StagedEmbeddedMediaBatch | undefined;
  readonly embedTexts?: EmbedTextsFn;
}

interface MatchedImportDocument {
  readonly id: string;
  readonly sourceId: string | null;
  readonly asin: string | null;
  readonly externalId: string | null;
  readonly deletedAt: Date | null;
}

function documentExternalAliasKey(
  sourceId: string,
  externalId: string,
): string {
  return `${sourceId}:${externalId}`;
}

interface MatchedImportHighlight {
  readonly id: string;
  readonly text: string;
  readonly note: string | null;
  readonly importExternalId: string | null;
  readonly importExternalIds: readonly string[];
  readonly importContentHash: string | null;
  readonly deletedAt: Date | null;
}

async function ensureImportSource(
  tx: AlmetiaDb,
  spaceId: string,
  kind: CanonicalImportBatch["sourceKind"],
  name: string,
): Promise<string> {
  const now = new Date();
  const inserted = await tx
    .insert(sources)
    .values({
      spaceId,
      kind,
      name,
      lastSyncedAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: sources.id });
  if (inserted[0] !== undefined) {
    return inserted[0].id;
  }

  const existing = await tx
    .select({ id: sources.id })
    .from(sources)
    .where(
      and(
        eq(sources.spaceId, spaceId),
        eq(sources.kind, kind),
        eq(sources.name, name),
        isNull(sources.deletedAt),
      ),
    )
    .limit(1);
  const row = existing[0];
  if (row === undefined) {
    throw new Error("Failed to resolve import Source row");
  }
  await tx
    .update(sources)
    .set({ lastSyncedAt: now })
    .where(and(eq(sources.spaceId, spaceId), eq(sources.id, row.id)));
  return row.id;
}

async function findExistingImportDocument(
  tx: AlmetiaDb,
  spaceId: string,
  sourceId: string,
  doc: CanonicalImportBatch["documents"][number],
  normalizedUrl: string | null,
): Promise<MatchedImportDocument | undefined> {
  const activeFirstOrder = sql`case when ${documents.deletedAt} is null then 0 else 1 end`;

  if (doc.asin !== null) {
    const byAsin = await tx
      .select({
        id: documents.id,
        sourceId: documents.sourceId,
        asin: documents.asin,
        externalId: documents.externalId,
        deletedAt: documents.deletedAt,
      })
      .from(documents)
      .where(and(eq(documents.spaceId, spaceId), eq(documents.asin, doc.asin)))
      .orderBy(asc(activeFirstOrder), asc(documents.createdAt))
      .limit(1);
    if (byAsin[0] !== undefined) {
      return byAsin[0];
    }
  }

  if (normalizedUrl !== null) {
    const byUrl = await findDocumentByCanonicalUrl(tx, spaceId, normalizedUrl, {
      includeDeleted: true,
    });
    if (byUrl !== undefined) {
      return {
        id: byUrl.id,
        sourceId: null,
        asin: byUrl.asin,
        externalId: byUrl.externalId,
        deletedAt: byUrl.deletedAt,
      };
    }
  }

  if (doc.externalId !== null) {
    const aliasKey = documentExternalAliasKey(sourceId, doc.externalId);
    const sameSourceIdentityOrder = sql`case
      when (${documents.sourceId} = ${sourceId}::uuid and ${documents.externalId} = ${doc.externalId})
        or ((${documents.metadata}->'importExternalIds'->>${aliasKey}) = 'true')
      then 0
      else 1
    end`;
    const byExt = await tx
      .select({
        id: documents.id,
        sourceId: documents.sourceId,
        asin: documents.asin,
        externalId: documents.externalId,
        deletedAt: documents.deletedAt,
      })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, spaceId),
          or(
            eq(documents.externalId, doc.externalId),
            sql`(${documents.metadata}->'importExternalIds'->>${aliasKey}) = 'true'`,
          ),
        ),
      )
      .orderBy(
        asc(sameSourceIdentityOrder),
        asc(activeFirstOrder),
        asc(documents.createdAt),
      )
      .limit(1);
    if (byExt[0] !== undefined) {
      return byExt[0];
    }
  }

  if (doc.kind === "book" && normalizeBookTitle(doc.title).length > 0) {
    const targetKey = normalizeBookKey(doc.title, doc.author);
    const bookRows = await tx
      .select({
        id: documents.id,
        sourceId: documents.sourceId,
        title: documents.title,
        author: documents.author,
        asin: documents.asin,
        externalId: documents.externalId,
        deletedAt: documents.deletedAt,
      })
      .from(documents)
      .where(and(eq(documents.spaceId, spaceId), eq(documents.kind, "book")))
      .orderBy(asc(activeFirstOrder), asc(documents.createdAt));
    const matchedBook = bookRows.find(
      (row) => normalizeBookKey(row.title, row.author) === targetKey,
    );
    if (matchedBook !== undefined) {
      return {
        id: matchedBook.id,
        sourceId: matchedBook.sourceId,
        asin: matchedBook.asin,
        externalId: matchedBook.externalId,
        deletedAt: matchedBook.deletedAt,
      };
    }
  }

  return undefined;
}

async function tryBackfillDocumentAsin(
  tx: AlmetiaDb,
  spaceId: string,
  documentId: string,
  asin: string,
): Promise<void> {
  const existingHolder = await tx
    .select({ id: documents.id })
    .from(documents)
    .where(
      and(
        eq(documents.spaceId, spaceId),
        eq(documents.asin, asin),
        ne(documents.id, documentId),
        isNull(documents.deletedAt),
      ),
    )
    .limit(1);
  if (existingHolder[0] !== undefined) {
    return;
  }

  try {
    await tx.transaction(async (sp) => {
      await sp
        .update(documents)
        .set({ asin })
        .where(
          and(
            eq(documents.spaceId, spaceId),
            eq(documents.id, documentId),
            isNull(documents.asin),
            isNull(documents.deletedAt),
          ),
        );
    });
  } catch (error) {
    if (!isPgErrorCode(error, "23505")) {
      throw error;
    }
  }
}

async function tryRecordDocumentExternalAlias(
  tx: AlmetiaDb,
  spaceId: string,
  matched: MatchedImportDocument,
  sourceId: string,
  externalId: string | null,
): Promise<void> {
  if (externalId === null) return;
  if (matched.sourceId === sourceId && matched.externalId === externalId) {
    return;
  }
  const aliasKey = documentExternalAliasKey(sourceId, externalId);
  await tx
    .update(documents)
    .set({
      metadata: sql`jsonb_set(
        coalesce(${documents.metadata}, '{}'::jsonb),
        '{importExternalIds}',
        coalesce(${documents.metadata}->'importExternalIds', '{}'::jsonb) || jsonb_build_object(${aliasKey}::text, true),
        true
      )`,
    })
    .where(
      and(
        eq(documents.spaceId, spaceId),
        eq(documents.id, matched.id),
        isNull(documents.deletedAt),
        sql`coalesce(${documents.metadata}->'importExternalIds'->>${aliasKey}, '') <> 'true'`,
      ),
    );
}

async function externalIdOwnedByOtherHighlight(
  tx: AlmetiaDb,
  spaceId: string,
  documentId: string,
  excludeHighlightId: string,
  importExternalId: string,
): Promise<boolean> {
  const rows = await tx
    .select({ id: highlights.id })
    .from(highlights)
    .where(
      and(
        eq(highlights.spaceId, spaceId),
        eq(highlights.documentId, documentId),
        ne(highlights.id, excludeHighlightId),
        or(
          eq(highlights.importExternalId, importExternalId),
          sql`${importExternalId}::text = any(${highlights.importExternalIds})`,
        ),
      ),
    )
    .limit(1);
  return rows[0] !== undefined;
}

async function findExistingImportHighlight(
  tx: AlmetiaDb,
  spaceId: string,
  documentId: string,
  importExternalId: string | null,
  importContentHash: string,
): Promise<MatchedImportHighlight | undefined> {
  const activeFirstOrder = sql`case when ${highlights.deletedAt} is null then 0 else 1 end`;
  const fields = {
    id: highlights.id,
    text: highlights.text,
    note: highlights.note,
    importExternalId: highlights.importExternalId,
    importExternalIds: highlights.importExternalIds,
    importContentHash: highlights.importContentHash,
    deletedAt: highlights.deletedAt,
  };

  if (importExternalId !== null) {
    const byExt = await tx
      .select(fields)
      .from(highlights)
      .where(
        and(
          eq(highlights.spaceId, spaceId),
          eq(highlights.documentId, documentId),
          or(
            eq(highlights.importExternalId, importExternalId),
            sql`${importExternalId}::text = any(${highlights.importExternalIds})`,
          ),
        ),
      )
      .orderBy(asc(activeFirstOrder), asc(highlights.createdAt))
      .limit(1);
    if (byExt[0] !== undefined) {
      return byExt[0];
    }
  }

  const byImportHash = await tx
    .select(fields)
    .from(highlights)
    .where(
      and(
        eq(highlights.spaceId, spaceId),
        eq(highlights.documentId, documentId),
        eq(highlights.importContentHash, importContentHash),
      ),
    )
    .orderBy(asc(activeFirstOrder), asc(highlights.createdAt))
    .limit(1);
  if (byImportHash[0] !== undefined) {
    return byImportHash[0];
  }

  const byLiveHash = await tx
    .select(fields)
    .from(highlights)
    .where(
      and(
        eq(highlights.spaceId, spaceId),
        eq(highlights.documentId, documentId),
        eq(highlights.contentHash, importContentHash),
      ),
    )
    .orderBy(asc(activeFirstOrder), asc(highlights.createdAt))
    .limit(1);
  return byLiveHash[0];
}

const MEDIA_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MEDIA_REF_URI_RE =
  /^almetia-media:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function extractHtmlMediaAttrIds(sanitizedHtml: string): readonly string[] {
  const { document } = parseHTML(
    `<!doctype html><html><body>${sanitizedHtml}</body></html>`,
  );
  const ids: string[] = [];
  for (const img of document.querySelectorAll("img")) {
    const dataId = img.getAttribute("data-almetia-media")?.trim();
    if (dataId !== undefined && MEDIA_UUID_RE.test(dataId)) {
      ids.push(dataId.toLowerCase());
    }
    const src = img.getAttribute("src")?.trim();
    if (src !== undefined) {
      const match = MEDIA_REF_URI_RE.exec(src);
      const id = match?.[1]?.toLowerCase();
      if (id !== undefined) ids.push(id);
    }
  }
  return ids;
}

function repairHtmlImgMediaAttributes(
  sanitizedHtml: string,
  replacementByOldId: ReadonlyMap<string, string>,
): string {
  const { document } = parseHTML(
    `<!doctype html><html><body>${sanitizedHtml}</body></html>`,
  );
  let changed = false;
  for (const img of document.querySelectorAll("img")) {
    const dataId = img.getAttribute("data-almetia-media")?.trim();
    if (dataId !== undefined && MEDIA_UUID_RE.test(dataId)) {
      const replacement = replacementByOldId.get(dataId.toLowerCase());
      if (replacement !== undefined) {
        img.setAttribute("data-almetia-media", replacement);
        changed = true;
      }
    }
    const src = img.getAttribute("src")?.trim();
    if (src !== undefined) {
      const match = MEDIA_REF_URI_RE.exec(src);
      const oldId = match?.[1]?.toLowerCase();
      if (oldId !== undefined) {
        const replacement = replacementByOldId.get(oldId);
        if (replacement !== undefined) {
          img.setAttribute("src", formatMediaRef(replacement));
          changed = true;
        }
      }
    }
  }
  return changed ? document.body.innerHTML : sanitizedHtml;
}

function extractMediaRefIds(
  markdown: string,
  sanitizedHtml?: string | null,
): readonly string[] {
  const ids: string[] = [];
  for (const occ of scanMarkdownImageOccurrences(markdown, {
    includeSchemes: ["almetia-media:"],
  })) {
    const match = MEDIA_REF_URI_RE.exec(occ.url);
    const id = match?.[1]?.toLowerCase();
    if (id !== undefined) ids.push(id);
  }
  if (sanitizedHtml !== undefined && sanitizedHtml !== null) {
    for (const id of extractHtmlMediaAttrIds(sanitizedHtml)) {
      ids.push(id);
    }
  }
  return ids;
}

interface StagedMediaEntry {
  readonly mediaId: string;
  readonly contentHash: string;
}

function sortStagedMediaEntries(
  entries: readonly StagedMediaEntry[],
): readonly StagedMediaEntry[] {
  return [...entries].sort(
    (a, b) =>
      a.contentHash.localeCompare(b.contentHash) ||
      a.mediaId.localeCompare(b.mediaId),
  );
}

function buildSnapshotContentWithStagedMedia(input: {
  readonly rawHtmlContent: string;
  readonly bodyFormat: CanonicalContentFormat;
  readonly sourceKind: CanonicalImportBatch["sourceKind"];
  readonly hasExplicitBodyFormat: boolean;
  readonly sourceBaseUrl: string | null;
  readonly embeddedMedia: readonly CanonicalEmbeddedMedia[];
  readonly stagedBatch: StagedEmbeddedMediaBatch | undefined;
  readonly hasSnapshotCallback: boolean;
}): {
  readonly sanitizedHtml: string;
  readonly markdownContent: string;
  readonly stagedMediaEntries: readonly StagedMediaEntry[] | undefined;
  readonly remainingEmbeddedMedia: readonly CanonicalEmbeddedMedia[];
} {
  const allowEmbeddedPlaceholders =
    input.embeddedMedia.length > 0 &&
    (input.stagedBatch !== undefined || input.hasSnapshotCallback);
  let snapshotContent: {
    readonly sanitizedHtml: string;
    readonly markdownContent: string;
  };
  if (input.bodyFormat === "text") {
    snapshotContent = sanitizePlainTextSnapshot(input.rawHtmlContent, {
      allowEmbeddedPlaceholders,
    });
  } else if (
    input.sourceKind === "readwise_import" &&
    !input.hasExplicitBodyFormat &&
    looksLikeHtmlFragment(input.rawHtmlContent)
  ) {
    const converted = htmlToCleanMarkdown(
      input.rawHtmlContent,
      input.sourceBaseUrl ?? undefined,
    );
    snapshotContent = {
      sanitizedHtml: sanitize(input.rawHtmlContent, input.sourceBaseUrl),
      markdownContent: sanitizeMarkdown(
        converted.length > 0
          ? escapeMarkdownHtmlTags(converted)
          : input.rawHtmlContent,
        { allowEmbeddedPlaceholders },
      ),
    };
  } else if (
    input.sourceKind === "readwise_import" &&
    !input.hasExplicitBodyFormat
  ) {
    const normalizedMixed = normalizeMixedMarkdownImages(
      input.rawHtmlContent,
      input.sourceBaseUrl ?? undefined,
    );
    const cleanedMarkdown = sanitizeMarkdown(normalizedMixed, {
      allowEmbeddedPlaceholders,
    });
    snapshotContent = {
      sanitizedHtml: plainTextToSanitizedHtml(cleanedMarkdown),
      markdownContent: cleanedMarkdown,
    };
  } else {
    snapshotContent = {
      sanitizedHtml: sanitize(input.rawHtmlContent, input.sourceBaseUrl),
      markdownContent: sanitizeMarkdown(input.rawHtmlContent, {
        allowEmbeddedPlaceholders,
      }),
    };
  }

  let { sanitizedHtml, markdownContent } = snapshotContent;
  let stagedMediaEntries: readonly StagedMediaEntry[] | undefined;
  let remainingEmbeddedMedia: readonly CanonicalEmbeddedMedia[] =
    input.embeddedMedia;

  if (input.stagedBatch !== undefined && input.embeddedMedia.length > 0) {
    const docRewrites = new Map<string, string>();
    const hashByMediaId = new Map<string, string>();
    for (const asset of input.embeddedMedia) {
      const hash = createHash("sha256").update(asset.bytes).digest("hex");
      const mediaId = input.stagedBatch.mediaIdByContentHash.get(hash);
      if (mediaId !== undefined) {
        docRewrites.set(asset.placeholderUri, formatMediaRef(mediaId));
        hashByMediaId.set(mediaId, hash);
      }
    }
    const rewrittenMd =
      docRewrites.size > 0
        ? rewriteMarkdownImageUrls(markdownContent, docRewrites, {
            includeSchemes: EMBEDDED_MEDIA_PLACEHOLDER_SCHEMES,
          })
        : markdownContent;
    markdownContent = stripUnresolvedEmbeddedImagePlaceholders(rewrittenMd);
    const activeEntries: StagedMediaEntry[] = [];
    for (const [mediaId, contentHash] of hashByMediaId.entries()) {
      if (markdownContent.includes(formatMediaRef(mediaId))) {
        activeEntries.push({ mediaId, contentHash });
      }
    }
    stagedMediaEntries = sortStagedMediaEntries(activeEntries);
    remainingEmbeddedMedia = [];
    const htmlHasPlaceholder =
      input.bodyFormat === "text" ||
      EMBEDDED_MEDIA_PLACEHOLDER_SCHEMES.some((scheme) =>
        sanitizedHtml.toLowerCase().includes(scheme),
      );
    if (htmlHasPlaceholder) {
      sanitizedHtml = sanitizePlainTextSnapshot(markdownContent).sanitizedHtml;
    }
  }

  return {
    sanitizedHtml,
    markdownContent,
    stagedMediaEntries,
    remainingEmbeddedMedia,
  };
}

async function defaultEmbedTexts(
  texts: readonly string[],
): Promise<readonly (readonly number[])[]> {
  return texts.map(() => []);
}

export async function persistImportBatch(
  tx: AlmetiaDb,
  spaceId: string,
  batch: CanonicalImportBatch,
  options?: PersistImportBatchOptions,
): Promise<ImportSummary> {
  const normalizedBatch = normalizeImportBatch(batch);
  const embedTexts = options?.embedTexts ?? defaultEmbedTexts;
  const sourceId = await ensureImportSource(
    tx,
    spaceId,
    normalizedBatch.sourceKind,
    normalizedBatch.sourceName,
  );

  let documentsCreated = 0;
  let documentsMatched = 0;
  let highlightsCreated = 0;
  let highlightsSkipped = 0;
  const recallCardsCreated = 0;
  let notifiedFirstDocument = false;
  const pendingStagedMediaLinks: {
    readonly documentId: string;
    readonly snapshotId: string;
    readonly mediaId: string;
    readonly contentHash: string;
  }[] = [];

  const lockedMatchedDocIds = new Set<string>();
  if (options?.stagedEmbeddedMedia !== undefined) {
    const preMatchedIds = new Set<string>();
    for (const doc of normalizedBatch.documents) {
      if (doc.embeddedMedia === undefined || doc.embeddedMedia.length === 0) {
        continue;
      }
      const normalizedUrl =
        doc.canonicalUrl !== null
          ? (tryCanonicalizeUrl(doc.canonicalUrl) ?? doc.canonicalUrl)
          : null;
      const preMatched = await findExistingImportDocument(
        tx,
        spaceId,
        sourceId,
        doc,
        normalizedUrl,
      );
      if (preMatched !== undefined && preMatched.deletedAt === null) {
        preMatchedIds.add(preMatched.id);
      }
    }
    const sortedMatchedDocIds = Array.from(preMatchedIds).sort((a, b) =>
      a.localeCompare(b),
    );
    for (const matchedId of sortedMatchedDocIds) {
      const lockedRows = await tx
        .select({ id: documents.id })
        .from(documents)
        .where(
          and(
            eq(documents.spaceId, spaceId),
            eq(documents.id, matchedId),
            isNull(documents.deletedAt),
          ),
        )
        .for("update");
      if (lockedRows[0] !== undefined) {
        lockedMatchedDocIds.add(matchedId);
      }
    }
  }

  for (const doc of normalizedBatch.documents) {
    const normalizedUrl =
      doc.canonicalUrl !== null
        ? (tryCanonicalizeUrl(doc.canonicalUrl) ?? doc.canonicalUrl)
        : null;

    const matched = await findExistingImportDocument(
      tx,
      spaceId,
      sourceId,
      doc,
      normalizedUrl,
    );

    let documentId: string;
    let isDeletedDocument = false;

    if (matched !== undefined) {
      documentId = matched.id;
      documentsMatched += 1;
      isDeletedDocument = matched.deletedAt !== null;
      if (!isDeletedDocument) {
        if (matched.asin === null && doc.asin !== null) {
          await tryBackfillDocumentAsin(tx, spaceId, matched.id, doc.asin);
        }
        await tryRecordDocumentExternalAlias(
          tx,
          spaceId,
          matched,
          sourceId,
          doc.externalId,
        );
        const stagedBatch = options?.stagedEmbeddedMedia;
        if (
          stagedBatch !== undefined &&
          doc.embeddedMedia !== undefined &&
          doc.embeddedMedia.length > 0
        ) {
          const candidateHashByMediaId = new Map<string, string>();
          const candidateMediaIdByHash = new Map<string, string>();
          for (const asset of doc.embeddedMedia) {
            const hash = createHash("sha256").update(asset.bytes).digest("hex");
            const mediaId = stagedBatch.mediaIdByContentHash.get(hash);
            if (mediaId !== undefined) {
              candidateHashByMediaId.set(mediaId, hash);
              candidateMediaIdByHash.set(hash, mediaId);
            }
          }
          if (candidateHashByMediaId.size > 0) {
            if (!lockedMatchedDocIds.has(matched.id)) {
              const lockedDoc = await tx
                .select({ id: documents.id })
                .from(documents)
                .where(
                  and(
                    eq(documents.spaceId, spaceId),
                    eq(documents.id, matched.id),
                    isNull(documents.deletedAt),
                  ),
                )
                .for("update");
              if (lockedDoc[0] === undefined) {
                isDeletedDocument = true;
              } else {
                lockedMatchedDocIds.add(matched.id);
              }
            }
          }
          if (!isDeletedDocument && candidateHashByMediaId.size > 0) {
            const latestSnaps = await tx
              .select({
                id: documentSnapshots.id,
                markdownContent: documentSnapshots.markdownContent,
                sanitizedHtml: documentSnapshots.sanitizedHtml,
              })
              .from(documentSnapshots)
              .where(
                and(
                  eq(documentSnapshots.spaceId, spaceId),
                  eq(documentSnapshots.documentId, matched.id),
                  isNull(documentSnapshots.deletedAt),
                ),
              )
              .orderBy(desc(documentSnapshots.capturedAt))
              .limit(1)
              .for("update");
            const latestSnap = latestSnaps[0];
            if (latestSnap !== undefined) {
              let effectiveMarkdown = latestSnap.markdownContent;
              let effectiveSanitizedHtml = latestSnap.sanitizedHtml;
              const existingRefIds = extractMediaRefIds(
                effectiveMarkdown,
                effectiveSanitizedHtml,
              );
              if (existingRefIds.length > 0) {
                const uniqueExistingRefIds = Array.from(
                  new Set(existingRefIds),
                );
                const refRows = await tx
                  .select({
                    id: documentMedia.id,
                    contentHash: documentMedia.contentHash,
                    status: documentMedia.status,
                    deletedAt: documentMedia.deletedAt,
                    isExpired: sql<boolean>`(${documentMedia.expiresAt} is not null and ${documentMedia.expiresAt} <= now())`,
                  })
                  .from(documentMedia)
                  .where(
                    and(
                      eq(documentMedia.spaceId, spaceId),
                      inArray(documentMedia.id, uniqueExistingRefIds),
                    ),
                  );
                const replacementByOldId = new Map<string, string>();
                for (const row of refRows) {
                  const isDead =
                    row.deletedAt !== null ||
                    row.status !== "ready" ||
                    row.isExpired;
                  if (!isDead || row.contentHash === null) continue;
                  const replacementId = candidateMediaIdByHash.get(
                    row.contentHash,
                  );
                  if (
                    replacementId !== undefined &&
                    replacementId.toLowerCase() !== row.id.toLowerCase()
                  ) {
                    replacementByOldId.set(row.id.toLowerCase(), replacementId);
                  }
                }
                if (replacementByOldId.size > 0) {
                  const mdRewrites = new Map<string, string>();
                  for (const occ of scanMarkdownImageOccurrences(
                    effectiveMarkdown,
                    { includeSchemes: ["almetia-media:"] },
                  )) {
                    const match = MEDIA_REF_URI_RE.exec(occ.url);
                    const oldId = match?.[1]?.toLowerCase();
                    if (oldId === undefined) continue;
                    const replacement = replacementByOldId.get(oldId);
                    if (replacement !== undefined) {
                      mdRewrites.set(occ.url, formatMediaRef(replacement));
                    }
                  }
                  const repairedMarkdown =
                    mdRewrites.size > 0
                      ? rewriteMarkdownImageUrls(
                          effectiveMarkdown,
                          mdRewrites,
                          { includeSchemes: ["almetia-media:"] },
                        )
                      : effectiveMarkdown;
                  const repairedSanitizedHtml =
                    effectiveSanitizedHtml === null
                      ? null
                      : effectiveSanitizedHtml ===
                          sanitizePlainTextSnapshot(effectiveMarkdown)
                            .sanitizedHtml
                        ? sanitizePlainTextSnapshot(repairedMarkdown)
                            .sanitizedHtml
                        : repairHtmlImgMediaAttributes(
                            effectiveSanitizedHtml,
                            replacementByOldId,
                          );
                  if (
                    repairedMarkdown !== effectiveMarkdown ||
                    repairedSanitizedHtml !== effectiveSanitizedHtml
                  ) {
                    const repairedHash = createHash("sha256")
                      .update(
                        `${repairedMarkdown}\0${repairedSanitizedHtml ?? ""}`,
                        "utf8",
                      )
                      .digest("hex");
                    await tx
                      .update(documentSnapshots)
                      .set({
                        markdownContent: repairedMarkdown,
                        sanitizedHtml: repairedSanitizedHtml,
                        contentHash: repairedHash,
                      })
                      .where(
                        and(
                          eq(documentSnapshots.spaceId, spaceId),
                          eq(documentSnapshots.id, latestSnap.id),
                          isNull(documentSnapshots.deletedAt),
                        ),
                      );
                    effectiveMarkdown = repairedMarkdown;
                    effectiveSanitizedHtml = repairedSanitizedHtml;
                  }
                }
              }

              const liveRefIdSet = new Set(
                extractMediaRefIds(effectiveMarkdown, effectiveSanitizedHtml),
              );
              const referencedEntries: StagedMediaEntry[] = [];
              for (const [
                mediaId,
                contentHash,
              ] of candidateHashByMediaId.entries()) {
                if (liveRefIdSet.has(mediaId.toLowerCase())) {
                  referencedEntries.push({ mediaId, contentHash });
                }
              }
              const sortedEntries = sortStagedMediaEntries(referencedEntries);
              if (sortedEntries.length > 0) {
                for (const entry of sortedEntries) {
                  pendingStagedMediaLinks.push({
                    documentId: matched.id,
                    snapshotId: latestSnap.id,
                    mediaId: entry.mediaId,
                    contentHash: entry.contentHash,
                  });
                }
                options?.onSnapshotCreated?.({
                  documentId: matched.id,
                  snapshotId: latestSnap.id,
                  hasExternalMedia: false,
                  embeddedMedia: [],
                  stagedMediaIds: sortedEntries.map((e) => e.mediaId),
                });
              }
            }
          }
        }
        if (!isDeletedDocument) {
          await repairLatestSnapshotChunks(tx, spaceId, matched.id, embedTexts);
        }
      }
    } else {
      const titleCandidates = await embedDocumentTitleCandidates(embedTexts, [
        { title: doc.title, author: doc.author },
      ]);
      const insertedDocs = await tx
        .insert(documents)
        .values({
          spaceId,
          sourceId,
          kind: doc.kind,
          title: doc.title,
          author: doc.author,
          titleEmbedding: titleEmbeddingFor(titleCandidates, {
            title: doc.title,
            author: doc.author,
          }),
          canonicalUrl: normalizedUrl,
          asin: doc.asin,
          externalId: doc.externalId,
          readingStatus: doc.readingStatus,
          brainStatus: doc.brainStatus,
          fetchStatus: "ready",
          ...(doc.titleSource !== undefined
            ? { metadata: { titleSource: doc.titleSource } }
            : {}),
        })
        .onConflictDoNothing()
        .returning({ id: documents.id });
      const created = insertedDocs[0];
      if (created === undefined) {
        const raced = await findExistingImportDocument(
          tx,
          spaceId,
          sourceId,
          doc,
          normalizedUrl,
        );
        if (raced === undefined) {
          throw new Error("Failed to insert or match import Document");
        }
        documentId = raced.id;
        documentsMatched += 1;
        isDeletedDocument = raced.deletedAt !== null;
        if (!isDeletedDocument) {
          if (raced.asin === null && doc.asin !== null) {
            await tryBackfillDocumentAsin(tx, spaceId, raced.id, doc.asin);
          }
          await tryRecordDocumentExternalAlias(
            tx,
            spaceId,
            raced,
            sourceId,
            doc.externalId,
          );
        }
      } else {
        documentId = created.id;
        documentsCreated += 1;

        if (doc.htmlContent !== null && doc.htmlContent.trim().length > 0) {
          const bodyFormat: CanonicalContentFormat =
            options?.bodyFormat ??
            doc.contentFormat ??
            (normalizedBatch.sourceKind === "newsletter" ? "text" : "html");
          const {
            sanitizedHtml,
            markdownContent,
            stagedMediaEntries,
            remainingEmbeddedMedia,
          } = buildSnapshotContentWithStagedMedia({
            rawHtmlContent: doc.htmlContent,
            bodyFormat,
            sourceKind: normalizedBatch.sourceKind,
            hasExplicitBodyFormat: options?.bodyFormat !== undefined,
            sourceBaseUrl: doc.canonicalUrl ?? normalizedUrl,
            embeddedMedia: doc.embeddedMedia ?? [],
            stagedBatch: options?.stagedEmbeddedMedia,
            hasSnapshotCallback: options?.onSnapshotCreated !== undefined,
          });

          const snapshotHash = createHash("sha256")
            .update(`${markdownContent}\0${sanitizedHtml}`, "utf8")
            .digest("hex");
          const insertedSnap = await tx
            .insert(documentSnapshots)
            .values({
              spaceId,
              documentId,
              markdownContent,
              sanitizedHtml,
              contentHash: snapshotHash,
              extractedWith: normalizedBatch.sourceKind,
            })
            .returning({ id: documentSnapshots.id });
          const createdSnapshotId = insertedSnap[0]?.id;
          if (createdSnapshotId !== undefined) {
            if (stagedMediaEntries !== undefined) {
              for (const entry of stagedMediaEntries) {
                pendingStagedMediaLinks.push({
                  documentId,
                  snapshotId: createdSnapshotId,
                  mediaId: entry.mediaId,
                  contentHash: entry.contentHash,
                });
              }
            }
            options?.onSnapshotCreated?.({
              documentId,
              snapshotId: createdSnapshotId,
              hasExternalMedia:
                extractMarkdownImageUrls(markdownContent).length > 0 ||
                (sanitizedHtml.length > 0 &&
                  extractHtmlImageUrls(
                    sanitizedHtml,
                    doc.canonicalUrl ?? normalizedUrl,
                  ).length > 0),
              embeddedMedia: remainingEmbeddedMedia,
              ...(stagedMediaEntries !== undefined
                ? { stagedMediaIds: stagedMediaEntries.map((e) => e.mediaId) }
                : {}),
            });
          }
          const snapshotChunks = await chunkAndEmbedSnapshot(
            embedTexts,
            markdownContent,
          );
          await replaceDocumentSnapshotChunks(tx, {
            spaceId,
            documentId,
            markdownContent,
            chunks: snapshotChunks.chunks,
            embeddings: snapshotChunks.embeddings,
          });
        }
      }
    }

    options?.onDocumentId?.(documentId, isDeletedDocument);
    if (!notifiedFirstDocument) {
      notifiedFirstDocument = true;
      options?.onFirstDocumentId?.(documentId);
    }

    if (isDeletedDocument) {
      highlightsSkipped += doc.highlights.length;
      continue;
    }

    if (doc.highlights.length > 0) {
      const activeDocLock = await tx
        .select({ id: documents.id })
        .from(documents)
        .where(
          and(
            eq(documents.spaceId, spaceId),
            eq(documents.id, documentId),
            isNull(documents.deletedAt),
          ),
        )
        .limit(1)
        .for("no key update");
      if (activeDocLock[0] === undefined) {
        highlightsSkipped += doc.highlights.length;
        continue;
      }
    }

    const chunkUpdates: {
      readonly id: string;
      readonly chunkText: string;
      readonly isExisting: boolean;
    }[] = [];

    for (const hl of doc.highlights) {
      const importExternalId = hl.externalId?.trim() || null;
      const importContentHash = computeHighlightHash(
        documentId,
        hl.text,
        hl.locationStart,
      );
      const existingHl = await findExistingImportHighlight(
        tx,
        spaceId,
        documentId,
        importExternalId,
        importContentHash,
      );

      if (existingHl !== undefined) {
        const incomingNote = hl.note?.trim() || null;
        const needsExternalIdentity =
          importExternalId !== null &&
          existingHl.importExternalId !== importExternalId &&
          !existingHl.importExternalIds.includes(importExternalId);
        const mayMutateExisting =
          needsExternalIdentity ||
          (existingHl.deletedAt === null &&
            ((incomingNote !== null &&
              (existingHl.note === null ||
                existingHl.note.trim().length === 0)) ||
              existingHl.importContentHash === null));

        if (mayMutateExisting) {
          const lockedRows = await tx
            .select({
              id: highlights.id,
              text: highlights.text,
              note: highlights.note,
              importExternalId: highlights.importExternalId,
              importExternalIds: highlights.importExternalIds,
              importContentHash: highlights.importContentHash,
              deletedAt: highlights.deletedAt,
            })
            .from(highlights)
            .where(
              and(
                eq(highlights.spaceId, spaceId),
                eq(highlights.id, existingHl.id),
              ),
            )
            .limit(1)
            .for("update");
          const locked = lockedRows[0];
          if (locked !== undefined) {
            const isActive = locked.deletedAt === null;
            const localNoteEmpty =
              locked.note === null || locked.note.trim().length === 0;
            const shouldFillNote =
              isActive && incomingNote !== null && localNoteEmpty;
            const shouldBackfillImportHash =
              isActive && locked.importContentHash === null;
            const hasNewExternalId =
              importExternalId !== null &&
              locked.importExternalId !== importExternalId &&
              !locked.importExternalIds.includes(importExternalId);

            let shouldBackfillExternalId = false;
            let shouldAppendExternalAlias = false;
            if (hasNewExternalId && importExternalId !== null) {
              const ownedElsewhere = await externalIdOwnedByOtherHighlight(
                tx,
                spaceId,
                documentId,
                locked.id,
                importExternalId,
              );
              if (!ownedElsewhere) {
                if (locked.importExternalId === null) {
                  shouldBackfillExternalId = true;
                } else {
                  shouldAppendExternalAlias = true;
                }
              }
            }

            if (
              shouldFillNote ||
              shouldBackfillExternalId ||
              shouldAppendExternalAlias ||
              shouldBackfillImportHash
            ) {
              const patch: {
                note?: string;
                importExternalId?: string;
                importExternalIds?: ReturnType<typeof sql>;
                importContentHash?: string;
              } = {};
              if (shouldFillNote && incomingNote !== null) {
                patch.note = incomingNote;
              }
              if (shouldBackfillExternalId && importExternalId !== null) {
                patch.importExternalId = importExternalId;
              }
              if (shouldAppendExternalAlias && importExternalId !== null) {
                patch.importExternalIds = sql`case
                  when ${importExternalId}::text = any(${highlights.importExternalIds})
                  then ${highlights.importExternalIds}
                  else array_append(${highlights.importExternalIds}, ${importExternalId}::text)
                end`;
              }
              if (shouldBackfillImportHash) {
                patch.importContentHash = importContentHash;
              }

              const updateWhere = isActive
                ? and(
                    eq(highlights.spaceId, spaceId),
                    eq(highlights.id, locked.id),
                    isNull(highlights.deletedAt),
                  )
                : and(
                    eq(highlights.spaceId, spaceId),
                    eq(highlights.id, locked.id),
                  );

              try {
                await tx.transaction(async (sp) => {
                  await sp.update(highlights).set(patch).where(updateWhere);
                });
              } catch (error) {
                if (!isPgErrorCode(error, "23505")) {
                  throw error;
                }
                if (shouldFillNote && incomingNote !== null) {
                  await tx
                    .update(highlights)
                    .set({ note: incomingNote })
                    .where(
                      and(
                        eq(highlights.spaceId, spaceId),
                        eq(highlights.id, locked.id),
                        isNull(highlights.deletedAt),
                      ),
                    );
                }
              }

              if (shouldFillNote && incomingNote !== null) {
                chunkUpdates.push({
                  id: locked.id,
                  chunkText: `${locked.text}\n\nNote: ${incomingNote}`,
                  isExisting: true,
                });
              }
            }
          }
        }
        highlightsSkipped += 1;
        continue;
      }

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
          contentHash: importContentHash,
          importExternalId,
          importContentHash,
        })
        .onConflictDoNothing()
        .returning({ id: highlights.id });

      const hlRow = insertedHl[0];
      if (hlRow === undefined) {
        highlightsSkipped += 1;
        continue;
      }
      highlightsCreated += 1;

      chunkUpdates.push({
        id: hlRow.id,
        chunkText: hl.note ? `${hl.text}\n\nNote: ${hl.note}` : hl.text,
        isExisting: false,
      });
    }

    if (chunkUpdates.length > 0) {
      const hlEmbeddings = await embedTexts(
        chunkUpdates.map((item) => item.chunkText),
      );
      for (const [idx, item] of chunkUpdates.entries()) {
        const embedding = hlEmbeddings[idx];
        const vector =
          embedding !== undefined && embedding.length === 1536
            ? [...embedding]
            : null;
        if (item.isExisting) {
          const updatedChunks = await tx
            .update(chunks)
            .set({
              content: item.chunkText,
              embedding: vector,
            })
            .where(
              and(
                eq(chunks.spaceId, spaceId),
                eq(chunks.highlightId, item.id),
                isNull(chunks.deletedAt),
              ),
            )
            .returning({ id: chunks.id });
          if (updatedChunks.length === 0) {
            await tx.insert(chunks).values({
              spaceId,
              documentId,
              highlightId: item.id,
              chunkIndex: 0,
              content: item.chunkText,
              embedding: vector,
            });
          }
        } else {
          await tx.insert(chunks).values({
            spaceId,
            documentId,
            highlightId: item.id,
            chunkIndex: 0,
            content: item.chunkText,
            embedding: vector,
          });
        }
      }
    }
  }

  if (pendingStagedMediaLinks.length > 0) {
    pendingStagedMediaLinks.sort(
      (a, b) =>
        a.contentHash.localeCompare(b.contentHash) ||
        a.mediaId.localeCompare(b.mediaId) ||
        a.documentId.localeCompare(b.documentId) ||
        a.snapshotId.localeCompare(b.snapshotId),
    );
    for (const link of pendingStagedMediaLinks) {
      await tx
        .insert(documentMediaLinks)
        .values({
          spaceId,
          mediaId: link.mediaId,
          documentId: link.documentId,
          snapshotId: link.snapshotId,
        })
        .onConflictDoNothing();
    }
  }

  return {
    sourceId,
    documentsCreated,
    documentsMatched,
    highlightsCreated,
    highlightsSkipped,
    recallCardsCreated,
  };
}
