import { z } from "zod";
import {
  type CanonicalDocument,
  type CanonicalHighlight,
  type CanonicalImportBatch,
  computeHighlightHash,
  normalizeHighlightText,
} from "./canonical";

export const AppleBooksAnnotationRowSchema = z.strictObject({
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
});
export type AppleBooksAnnotationRow = z.infer<
  typeof AppleBooksAnnotationRowSchema
>;

export const AppleBooksImportPayloadSchema = z.strictObject({
  annotations: z.array(AppleBooksAnnotationRowSchema).max(50_000),
});

const APPLE_BOOKS_COLORS: Record<number, string> = {
  0: "underline",
  1: "green",
  2: "blue",
  3: "yellow",
  4: "pink",
  5: "purple",
};

const APPLE_EPOCH_OFFSET_SEC = 978_307_200;

export function convertAppleCoreDataTimestamp(
  secondsSince2001: number | null | undefined,
): string | null {
  if (
    secondsSince2001 === null ||
    secondsSince2001 === undefined ||
    !Number.isFinite(secondsSince2001)
  ) {
    return null;
  }
  return new Date(
    (secondsSince2001 + APPLE_EPOCH_OFFSET_SEC) * 1000,
  ).toISOString();
}

export function parseAppleBooksAnnotations(
  payload: unknown,
): CanonicalImportBatch {
  const parsed = AppleBooksImportPayloadSchema.parse(payload);
  const byAsset = new Map<
    string,
    {
      title: string;
      author: string | null;
      highlights: CanonicalHighlight[];
      seenHashes: Set<string>;
    }
  >();

  for (const row of parsed.annotations) {
    const text = normalizeHighlightText(row.selectedText);
    if (text.length === 0) continue;

    let entry = byAsset.get(row.assetId);
    if (entry === undefined) {
      entry = {
        title: row.title.trim(),
        author: row.author?.trim() || null,
        highlights: [],
        seenHashes: new Set(),
      };
      byAsset.set(row.assetId, entry);
    }

    const location = row.location?.trim() || null;
    const externalId = row.annotationId
      ? `apple_books:${row.annotationId}`
      : null;
    const contentHash = computeHighlightHash(
      `apple_books:${row.assetId}`,
      text,
      location,
    );
    const dedupeKey = externalId ?? contentHash;
    if (entry.seenHashes.has(dedupeKey)) continue;
    entry.seenHashes.add(dedupeKey);

    entry.highlights.push({
      externalId,
      text,
      note: row.note?.trim() || null,
      color:
        row.style !== null && row.style !== undefined
          ? (APPLE_BOOKS_COLORS[row.style] ?? "yellow")
          : "yellow",
      locationStart: location,
      locationEnd: null,
      chapter: row.chapter?.trim() || null,
      tags: [],
      contentHash,
      highlightedAt: row.createdAt ?? null,
    });
  }

  const documents: CanonicalDocument[] = [];
  for (const [assetId, entry] of byAsset) {
    if (entry.highlights.length === 0) continue;
    documents.push({
      externalId: `apple_books:${assetId}`,
      kind: "book",
      title: entry.title,
      author: entry.author,
      canonicalUrl: null,
      asin: null,
      readingStatus: "archived",
      brainStatus: "evergreen",
      htmlContent: null,
      tags: [],
      highlights: entry.highlights,
    });
  }

  return {
    sourceKind: "apple_books",
    sourceName: "Apple Books",
    documents,
  };
}

export interface SqliteReadableDatabase {
  readonly queryAll: (sql: string) => readonly Record<string, unknown>[];
}

const RawAppleAnnotationSqlSchema = z.object({
  annotation_id: z.string().nullable().optional(),
  asset_id: z.string(),
  selected_text: z.string(),
  note: z.string().nullable(),
  chapter: z.string().nullable(),
  location: z.string().nullable(),
  style: z.number().nullable(),
  creation_date: z.number().nullable(),
});

const TableColumnInfoSchema = z.object({
  name: z.string(),
});

const RawAppleLibrarySqlSchema = z.object({
  asset_id: z.string(),
  title: z.string().nullable(),
  author: z.string().nullable(),
});

export function extractAppleBooksRowsFromSqlite(
  annotationDb: SqliteReadableDatabase,
  libraryDb: SqliteReadableDatabase,
): readonly AppleBooksAnnotationRow[] {
  const libraryRows = libraryDb
    .queryAll(
      `SELECT ZASSETID AS asset_id, ZTITLE AS title, ZAUTHOR AS author
       FROM ZBKLIBRARYASSET
       WHERE ZASSETID IS NOT NULL`,
    )
    .map((row) => RawAppleLibrarySqlSchema.parse(row));

  const bookByAsset = new Map<
    string,
    { title: string; author: string | null }
  >();
  for (const book of libraryRows) {
    bookByAsset.set(book.asset_id, {
      title: book.title?.trim() || `Apple Books (${book.asset_id})`,
      author: book.author?.trim() || null,
    });
  }

  const annotationCols = new Set(
    annotationDb
      .queryAll("PRAGMA table_info(ZAEANNOTATION)")
      .map((row) => TableColumnInfoSchema.parse(row).name),
  );
  const annotationIdSelect = annotationCols.has("ZANNOTATIONUUID")
    ? "ZANNOTATIONUUID AS annotation_id,"
    : "NULL AS annotation_id,";

  const annotationRows = annotationDb
    .queryAll(
      `SELECT
         ${annotationIdSelect}
         ZANNOTATIONASSETID AS asset_id,
         ZANNOTATIONSELECTEDTEXT AS selected_text,
         ZANNOTATIONNOTE AS note,
         ZFUTUREPROOFING5 AS chapter,
         ZANNOTATIONLOCATION AS location,
         ZANNOTATIONSTYLE AS style,
         ZANNOTATIONCREATIONDATE AS creation_date
       FROM ZAEANNOTATION
       WHERE ZANNOTATIONDELETED = 0
         AND ZANNOTATIONSELECTEDTEXT IS NOT NULL
         AND LENGTH(TRIM(ZANNOTATIONSELECTEDTEXT)) > 0`,
    )
    .map((row) => RawAppleAnnotationSqlSchema.parse(row));

  return annotationRows.map((row) => {
    const book = bookByAsset.get(row.asset_id);
    const style =
      row.style !== null && row.style >= 0 && row.style <= 5
        ? Math.trunc(row.style)
        : null;
    const annotationId = row.annotation_id?.trim() || null;
    return {
      ...(annotationId !== null ? { annotationId } : {}),
      assetId: row.asset_id,
      title: book?.title ?? `Apple Books (${row.asset_id})`,
      author: book?.author ?? null,
      selectedText: row.selected_text,
      note: row.note,
      chapter: row.chapter,
      location: row.location,
      style,
      createdAt: convertAppleCoreDataTimestamp(row.creation_date),
    };
  });
}
