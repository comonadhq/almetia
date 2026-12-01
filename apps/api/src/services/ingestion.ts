import { createHash } from "node:crypto";
import { domainToUnicode } from "node:url";
import {
  type CanonicalContentFormat,
  type CanonicalImportBatch,
  computeHighlightHash,
} from "@almetia/connectors";
import {
  type AlmetiaDb,
  chunks,
  documents,
  documentSnapshots,
  highlights,
  recallCards,
  sources,
} from "@almetia/db";
import {
  canonicalizeUrl,
  sanitize,
  sanitizeMarkdown,
  sanitizePlainTextSnapshot,
} from "@almetia/domain-ingestion";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { embedBatchTexts } from "./brain";

export interface CanonicalUrlDocumentRow {
  readonly id: string;
  readonly spaceId: string;
  readonly title: string;
  readonly canonicalUrl: string | null;
  readonly readingStatus: string;
  readonly brainStatus: string;
  readonly fetchStatus: string;
  readonly fetchError: string | null;
  readonly fetchAttempts: number;
}

export const CANONICAL_URL_DOCUMENT_FIELDS = {
  id: documents.id,
  spaceId: documents.spaceId,
  title: documents.title,
  canonicalUrl: documents.canonicalUrl,
  readingStatus: documents.readingStatus,
  brainStatus: documents.brainStatus,
  fetchStatus: documents.fetchStatus,
  fetchError: documents.fetchError,
  fetchAttempts: documents.fetchAttempts,
};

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
): Promise<CanonicalUrlDocumentRow | undefined> {
  const exactRows = await tx
    .select(CANONICAL_URL_DOCUMENT_FIELDS)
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
    return exactRows[0];
  }

  const parsedCanonical = tryCanonicalizeUrl(canonicalUrl);
  if (parsedCanonical === null) {
    return undefined;
  }

  const hostCandidates = urlHostCandidates(parsedCanonical);
  const hostExpr = sql`rtrim(lower(substring(btrim(${documents.canonicalUrl}) from '^[a-zA-Z][a-zA-Z0-9+.-]*://(?:[^/?#\\\\@]*@)?([^/?#\\\\]+)')), ':')`;
  const legacyCandidates = await tx
    .select(CANONICAL_URL_DOCUMENT_FIELDS)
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

export interface PersistImportBatchOptions {
  readonly bodyFormat?: CanonicalContentFormat;
  readonly onFirstDocumentId?: (documentId: string) => void;
}

export async function persistImportBatch(
  tx: AlmetiaDb,
  spaceId: string,
  batch: CanonicalImportBatch,
  options?: PersistImportBatchOptions,
): Promise<ImportSummary> {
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
    const insertedSources = await tx
      .insert(sources)
      .values({
        spaceId,
        kind: batch.sourceKind,
        name: batch.sourceName,
        lastSyncedAt: new Date(),
      })
      .returning({ id: sources.id });
    const created = insertedSources[0];
    if (created === undefined) {
      throw new Error("Failed to create source row");
    }
    sourceId = created.id;
  } else {
    await tx
      .update(sources)
      .set({ lastSyncedAt: new Date() })
      .where(eq(sources.id, sourceId));
  }

  let documentsCreated = 0;
  let documentsMatched = 0;
  let highlightsCreated = 0;
  let highlightsSkipped = 0;
  let recallCardsCreated = 0;
  let notifiedFirstDocument = false;

  for (const doc of batch.documents) {
    const normalizedUrl =
      doc.canonicalUrl !== null
        ? (tryCanonicalizeUrl(doc.canonicalUrl) ?? doc.canonicalUrl)
        : null;
    let matchedId: string | undefined;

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
      matchedId = byAsin[0]?.id;
    }

    if (matchedId === undefined && normalizedUrl !== null) {
      const byUrl = await findDocumentByCanonicalUrl(
        tx,
        spaceId,
        normalizedUrl,
      );
      matchedId = byUrl?.id;
    }

    if (matchedId === undefined && doc.externalId !== null) {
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
      matchedId = byExt[0]?.id;
    }

    let documentId = matchedId;
    if (documentId === undefined) {
      const insertedDocs = await tx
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
      const created = insertedDocs[0];
      if (created === undefined) {
        let racedId: string | undefined;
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
          racedId = byAsin[0]?.id;
        }
        if (racedId === undefined && normalizedUrl !== null) {
          racedId = (
            await findDocumentByCanonicalUrl(tx, spaceId, normalizedUrl)
          )?.id;
        }
        if (racedId === undefined) {
          throw new Error("Failed to insert document");
        }
        documentId = racedId;
        documentsMatched += 1;
      } else {
        documentId = created.id;
        documentsCreated += 1;

        if (doc.htmlContent !== null && doc.htmlContent.trim().length > 0) {
          const bodyFormat: CanonicalContentFormat =
            options?.bodyFormat ??
            doc.contentFormat ??
            (batch.sourceKind === "newsletter" ? "text" : "html");
          const snapshotContent =
            bodyFormat === "text"
              ? sanitizePlainTextSnapshot(doc.htmlContent)
              : {
                  sanitizedHtml: sanitize(doc.htmlContent),
                  markdownContent: sanitizeMarkdown(doc.htmlContent),
                };
          const { sanitizedHtml, markdownContent } = snapshotContent;
          const snapshotHash = createHash("sha256")
            .update(`${markdownContent}\0${sanitizedHtml}`, "utf8")
            .digest("hex");
          await tx.insert(documentSnapshots).values({
            spaceId,
            documentId,
            markdownContent,
            sanitizedHtml,
            contentHash: snapshotHash,
            extractedWith: batch.sourceKind,
          });
          const docVectors = await embedBatchTexts([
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
    } else {
      documentsMatched += 1;
    }

    if (!notifiedFirstDocument) {
      notifiedFirstDocument = true;
      options?.onFirstDocumentId?.(documentId);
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
        .for("share");
      if (activeDocLock[0] === undefined) {
        continue;
      }
    }

    const newHighlightRows: {
      readonly id: string;
      readonly chunkText: string;
      readonly text: string;
      readonly note: string | null;
    }[] = [];

    for (const hl of doc.highlights) {
      const contentHash = computeHighlightHash(
        documentId,
        hl.text,
        hl.locationStart,
      );
      const existingHl = await tx
        .select({ id: highlights.id })
        .from(highlights)
        .where(
          and(
            eq(highlights.spaceId, spaceId),
            eq(highlights.documentId, documentId),
            eq(highlights.contentHash, contentHash),
            isNull(highlights.deletedAt),
          ),
        )
        .limit(1);

      if (existingHl[0] !== undefined) {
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
          contentHash,
        })
        .onConflictDoNothing()
        .returning({ id: highlights.id });

      const hlRow = insertedHl[0];
      if (hlRow === undefined) {
        highlightsSkipped += 1;
        continue;
      }
      highlightsCreated += 1;

      newHighlightRows.push({
        id: hlRow.id,
        chunkText: hl.note ? `${hl.text}\n\nNote: ${hl.note}` : hl.text,
        text: hl.text,
        note: hl.note,
      });
    }

    const hlEmbeddings = await embedBatchTexts(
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

      if (doc.brainStatus === "evergreen") {
        await tx.insert(recallCards).values({
          spaceId,
          highlightId: hlRow.id,
          mode: "passive_resurface",
          front: hlRow.text,
          back: hlRow.note,
        });
        recallCardsCreated += 1;
      }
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

export async function enrollDocumentHighlightsForRecall(
  tx: AlmetiaDb,
  spaceId: string,
  documentId: string,
): Promise<number> {
  const docHighlights = await tx
    .select({ id: highlights.id, text: highlights.text, note: highlights.note })
    .from(highlights)
    .where(
      and(
        eq(highlights.spaceId, spaceId),
        eq(highlights.documentId, documentId),
        isNull(highlights.deletedAt),
      ),
    );

  let created = 0;
  for (const hl of docHighlights) {
    const existingCard = await tx
      .select({ id: recallCards.id })
      .from(recallCards)
      .where(
        and(
          eq(recallCards.spaceId, spaceId),
          eq(recallCards.highlightId, hl.id),
          isNull(recallCards.deletedAt),
        ),
      )
      .limit(1);
    if (existingCard[0] !== undefined) continue;

    await tx.insert(recallCards).values({
      spaceId,
      highlightId: hl.id,
      mode: "passive_resurface",
      front: hl.text,
      back: hl.note,
    });
    created += 1;
  }

  return created;
}
