import { createHash } from "node:crypto";
import type { CanonicalImportBatch } from "@almetia/connectors";
import {
  type AlmetiaDb,
  chunks,
  documents,
  documentSnapshots,
  highlights,
  recallCards,
  sources,
} from "@almetia/db";
import { sanitize, sanitizeMarkdown } from "@almetia/domain-ingestion";
import { and, eq, isNull } from "drizzle-orm";
import { embedBatchTexts } from "./brain";

export interface ImportSummary {
  readonly sourceId: string;
  readonly documentsCreated: number;
  readonly documentsMatched: number;
  readonly highlightsCreated: number;
  readonly highlightsSkipped: number;
  readonly recallCardsCreated: number;
}

export async function persistImportBatch(
  tx: AlmetiaDb,
  spaceId: string,
  batch: CanonicalImportBatch,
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

  for (const doc of batch.documents) {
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

    if (matchedId === undefined && doc.canonicalUrl !== null) {
      const byUrl = await tx
        .select({ id: documents.id })
        .from(documents)
        .where(
          and(
            eq(documents.spaceId, spaceId),
            eq(documents.canonicalUrl, doc.canonicalUrl),
            isNull(documents.deletedAt),
          ),
        )
        .limit(1);
      matchedId = byUrl[0]?.id;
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
          canonicalUrl: doc.canonicalUrl,
          asin: doc.asin,
          externalId: doc.externalId,
          readingStatus: doc.readingStatus,
          brainStatus: doc.brainStatus,
          fetchStatus: "ready",
        })
        .returning({ id: documents.id });
      const created = insertedDocs[0];
      if (created === undefined) {
        throw new Error("Failed to insert document");
      }
      documentId = created.id;
      documentsCreated += 1;

      if (doc.htmlContent !== null && doc.htmlContent.trim().length > 0) {
        const sanitizedHtml = sanitize(doc.htmlContent);
        const markdownContent = sanitizeMarkdown(doc.htmlContent);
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
    } else {
      documentsMatched += 1;
    }

    const newHighlightRows: {
      readonly id: string;
      readonly chunkText: string;
      readonly text: string;
      readonly note: string | null;
    }[] = [];

    for (const hl of doc.highlights) {
      const existingHl = await tx
        .select({ id: highlights.id })
        .from(highlights)
        .where(
          and(
            eq(highlights.spaceId, spaceId),
            eq(highlights.documentId, documentId),
            eq(highlights.contentHash, hl.contentHash),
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
          contentHash: hl.contentHash,
        })
        .returning({ id: highlights.id });

      const hlRow = insertedHl[0];
      if (hlRow === undefined) continue;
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
