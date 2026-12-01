import { z } from "zod";
import type { SqliteReadableDatabase } from "./apple-books";
import {
  type CanonicalDocument,
  type CanonicalHighlight,
  type CanonicalImportBatch,
  computeHighlightHash,
  normalizeHighlightText,
} from "./canonical";

export const KoboBookmarkRowSchema = z.strictObject({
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
});
export type KoboBookmarkRow = z.infer<typeof KoboBookmarkRowSchema>;

export const KoboImportPayloadSchema = z.strictObject({
  bookmarks: z.array(KoboBookmarkRowSchema).max(50_000),
});

const KOBO_COLORS: Record<number, string> = {
  0: "yellow",
  1: "pink",
  2: "blue",
  3: "green",
};

export function parseKoboBookmarks(payload: unknown): CanonicalImportBatch {
  const parsed = KoboImportPayloadSchema.parse(payload);
  const byVolume = new Map<
    string,
    {
      title: string;
      author: string | null;
      highlights: CanonicalHighlight[];
      seenHashes: Set<string>;
    }
  >();

  for (const row of parsed.bookmarks) {
    const text = normalizeHighlightText(row.text);
    if (text.length === 0) continue;

    let entry = byVolume.get(row.volumeId);
    if (entry === undefined) {
      entry = {
        title: row.title.trim(),
        author: row.author?.trim() || null,
        highlights: [],
        seenHashes: new Set(),
      };
      byVolume.set(row.volumeId, entry);
    }

    const location = row.location?.trim() || null;
    const externalId = row.bookmarkId ? `kobo:${row.bookmarkId}` : null;
    const contentHash = computeHighlightHash(
      `kobo:${row.volumeId}`,
      text,
      location,
    );
    const dedupeKey = externalId ?? contentHash;
    if (entry.seenHashes.has(dedupeKey)) continue;
    entry.seenHashes.add(dedupeKey);

    entry.highlights.push({
      externalId,
      text,
      note: row.annotation?.trim() || null,
      color:
        row.color !== null && row.color !== undefined
          ? (KOBO_COLORS[row.color] ?? "yellow")
          : "yellow",
      locationStart: location,
      locationEnd: null,
      chapter: row.chapter?.trim() || null,
      tags: [],
      contentHash,
      highlightedAt: row.dateCreated ?? null,
    });
  }

  const documents: CanonicalDocument[] = [];
  for (const [volumeId, entry] of byVolume) {
    if (entry.highlights.length === 0) continue;
    documents.push({
      externalId: `kobo:${volumeId}`,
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
    sourceKind: "kobo",
    sourceName: "Kobo Reader",
    documents,
  };
}

const RawKoboSqlSchema = z.object({
  bookmark_id: z.string().nullable().optional(),
  volume_id: z.string(),
  title: z.string().nullable(),
  author: z.string().nullable(),
  text: z.string(),
  annotation: z.string().nullable(),
  chapter: z.string().nullable(),
  location: z.string().nullable(),
  color: z.number().nullable(),
  date_created: z.string().nullable(),
});

const KoboTableColumnInfoSchema = z.object({
  name: z.string(),
});

export function extractKoboRowsFromSqlite(
  koboDb: SqliteReadableDatabase,
): readonly KoboBookmarkRow[] {
  const bookmarkCols = new Set(
    koboDb
      .queryAll("PRAGMA table_info(Bookmark)")
      .map((row) => KoboTableColumnInfoSchema.parse(row).name),
  );
  const bookmarkIdSelect = bookmarkCols.has("BookmarkID")
    ? "b.BookmarkID AS bookmark_id,"
    : "NULL AS bookmark_id,";

  const rows = koboDb
    .queryAll(
      `SELECT
         ${bookmarkIdSelect}
         b.VolumeID AS volume_id,
         c.Title AS title,
         c.Attribution AS author,
         b.Text AS text,
         b.Annotation AS annotation,
         ch.Title AS chapter,
         b.StartContainerPath AS location,
         b.Color AS color,
         b.DateCreated AS date_created
       FROM Bookmark b
       LEFT JOIN content c ON c.ContentID = b.VolumeID
       LEFT JOIN content ch ON ch.ContentID = b.ContentID
       WHERE b.Hidden = 'false'
         AND b.Text IS NOT NULL
         AND LENGTH(TRIM(b.Text)) > 0`,
    )
    .map((row) => RawKoboSqlSchema.parse(row));

  return rows.map((row) => {
    const bookmarkId = row.bookmark_id?.trim() || null;
    return {
      ...(bookmarkId !== null ? { bookmarkId } : {}),
      volumeId: row.volume_id,
      title: row.title?.trim() || `Kobo Book (${row.volume_id})`,
      author: row.author?.trim() || null,
      text: row.text,
      annotation: row.annotation,
      chapter: row.chapter,
      location: row.location,
      color:
        row.color !== null && row.color >= 0 && row.color <= 4
          ? Math.trunc(row.color)
          : null,
      dateCreated: row.date_created,
    };
  });
}
