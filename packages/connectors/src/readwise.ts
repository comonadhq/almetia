import type { BrainState, DocumentKind, TriageState } from "@almetia/schemas";
import Papa from "papaparse";
import { z } from "zod";
import {
  type CanonicalDocument,
  type CanonicalHighlight,
  type CanonicalImportBatch,
  computeHighlightHash,
  normalizeBookKey,
  normalizeHighlightText,
} from "./canonical";

const ReadwiseTagSchema = z.object({ name: z.string() });

const ReadwiseV2HighlightSchema = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  text: z.string(),
  note: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  location: z.union([z.number(), z.string()]).nullable().optional(),
  location_type: z.string().nullable().optional(),
  highlighted_at: z.string().nullable().optional(),
  tags: z.array(ReadwiseTagSchema).optional(),
});

const ReadwiseV2BookSchema = z.object({
  user_book_id: z.union([z.number(), z.string()]),
  title: z.string(),
  author: z.string().nullable().optional(),
  category: z.string().nullable().optional(),
  asin: z.string().nullable().optional(),
  source_url: z.string().nullable().optional(),
  book_tags: z.array(ReadwiseTagSchema).optional(),
  highlights: z.array(ReadwiseV2HighlightSchema),
});

const ReadwiseV2ExportPayloadSchema = z.union([
  z.array(ReadwiseV2BookSchema),
  z.object({ results: z.array(ReadwiseV2BookSchema) }),
]);

const ReadwiseReaderV3DocSchema = z.object({
  id: z.string(),
  url: z.string().nullable().optional(),
  source_url: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  author: z.string().nullable().optional(),
  category: z.string().nullable().optional(),
  location: z.string().nullable().optional(),
  html_content: z.string().nullable().optional(),
  tags: z.record(z.string(), z.unknown()).nullable().optional(),
});

const ReadwiseReaderV3PayloadSchema = z.object({
  results: z.array(ReadwiseReaderV3DocSchema),
});

function mapReadwiseKind(category: string | null | undefined): DocumentKind {
  switch ((category ?? "").toLowerCase()) {
    case "books":
    case "book":
      return "book";
    case "pdf":
      return "pdf";
    case "epub":
      return "epub";
    case "email":
    case "newsletter":
      return "newsletter";
    case "video":
      return "video";
    case "podcasts":
    case "podcast":
      return "podcast";
    default:
      return "web";
  }
}

function mapReaderLocation(location: string | null | undefined): TriageState {
  switch ((location ?? "").toLowerCase()) {
    case "later":
      return "later";
    case "archive":
      return "archived";
    default:
      return "inbox";
  }
}

function cleanUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined || raw.trim() === "") return null;
  try {
    return new URL(raw.trim()).toString();
  } catch {
    return null;
  }
}

export function parseReadwiseV2Export(raw: unknown): CanonicalImportBatch {
  const parsed = ReadwiseV2ExportPayloadSchema.parse(raw);
  const books = Array.isArray(parsed) ? parsed : parsed.results;

  const documents: CanonicalDocument[] = books.map((book) => {
    const docKey = book.asin ?? String(book.user_book_id);
    const seenHashes = new Set<string>();
    const seenExternalIds = new Set<string>();
    const highlights: CanonicalHighlight[] = [];

    for (const hl of book.highlights) {
      const text = normalizeHighlightText(hl.text);
      if (text.length === 0) continue;
      const rawExternalId =
        hl.id !== undefined && String(hl.id).trim().length > 0
          ? `readwise:v2:${String(hl.id).trim()}`
          : null;
      if (rawExternalId !== null && seenExternalIds.has(rawExternalId)) {
        continue;
      }
      const locationStart =
        hl.location !== null && hl.location !== undefined
          ? String(hl.location)
          : null;
      const contentHash = computeHighlightHash(docKey, text, locationStart);
      if (rawExternalId === null && seenHashes.has(contentHash)) continue;
      if (rawExternalId !== null) seenExternalIds.add(rawExternalId);
      seenHashes.add(contentHash);
      highlights.push({
        externalId: rawExternalId,
        text,
        note: hl.note && hl.note.trim().length > 0 ? hl.note.trim() : null,
        color: hl.color ?? null,
        locationStart,
        locationEnd: null,
        chapter: null,
        tags: (hl.tags ?? [])
          .map((t) => t.name.trim())
          .filter((n) => n.length > 0),
        contentHash,
        highlightedAt: hl.highlighted_at ?? null,
      });
    }

    const brainStatus: BrainState =
      highlights.length > 0 ? "evergreen" : "reference";
    return {
      externalId: String(book.user_book_id),
      kind: mapReadwiseKind(book.category),
      title: book.title.trim(),
      author: book.author?.trim() ?? null,
      canonicalUrl: cleanUrl(book.source_url),
      asin: book.asin && book.asin.trim().length > 0 ? book.asin.trim() : null,
      readingStatus: "archived",
      brainStatus,
      htmlContent: null,
      tags: (book.book_tags ?? [])
        .map((t) => t.name.trim())
        .filter((n) => n.length > 0),
      highlights,
    };
  });

  return {
    sourceKind: "readwise_import",
    sourceName: "Readwise Export v2",
    documents,
  };
}

export function parseReadwiseCsv(csvText: string): CanonicalImportBatch {
  const parsed = Papa.parse<Record<string, string>>(csvText, {
    header: true,
    skipEmptyLines: true,
  });

  const grouped = new Map<
    string,
    {
      title: string;
      author: string | null;
      asin: string | null;
      highlights: CanonicalHighlight[];
      seen: Set<string>;
    }
  >();

  for (const row of parsed.data) {
    const text = normalizeHighlightText(row.Highlight ?? "");
    const title = (row["Book Title"] ?? "").trim();
    if (text.length === 0 || title.length === 0) continue;

    const authorRaw = (row["Book Author"] ?? "").trim();
    const author = authorRaw.length > 0 ? authorRaw : null;
    const asinRaw = (row["Amazon Book ID"] ?? "").trim();
    const asin = asinRaw.length > 0 ? asinRaw : null;
    const docKey = asin ?? normalizeBookKey(title, author);

    let group = grouped.get(docKey);
    if (group === undefined) {
      group = { title, author, asin, highlights: [], seen: new Set<string>() };
      grouped.set(docKey, group);
    }

    const locRaw = (row.Location ?? "").trim();
    const locationStart = locRaw.length > 0 ? locRaw : null;
    const contentHash = computeHighlightHash(docKey, text, locationStart);
    const hlIdRaw = (row["Highlight ID"] ?? row.ID ?? "").trim();
    const externalId = hlIdRaw.length > 0 ? `readwise:csv:${hlIdRaw}` : null;
    const dedupeKey = externalId ?? contentHash;
    if (group.seen.has(dedupeKey)) continue;
    group.seen.add(dedupeKey);

    const noteRaw = (row.Note ?? "").trim();
    const colorRaw = (row.Color ?? "").trim();
    const tagsRaw = (row.Tags ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t.length > 0);
    const highlightedAtRaw = (row["Highlighted at"] ?? "").trim();

    group.highlights.push({
      externalId,
      text,
      note: noteRaw.length > 0 ? noteRaw : null,
      color: colorRaw.length > 0 ? colorRaw : null,
      locationStart,
      locationEnd: null,
      chapter: null,
      tags: tagsRaw,
      contentHash,
      highlightedAt: highlightedAtRaw.length > 0 ? highlightedAtRaw : null,
    });
  }

  const documents: CanonicalDocument[] = Array.from(grouped.entries()).map(
    ([key, group]) => ({
      externalId: key,
      kind: "book",
      title: group.title,
      author: group.author,
      canonicalUrl: null,
      asin: group.asin,
      readingStatus: "archived",
      brainStatus: "evergreen",
      htmlContent: null,
      tags: [],
      highlights: group.highlights,
    }),
  );

  return {
    sourceKind: "readwise_import",
    sourceName: "Readwise CSV Export",
    documents,
  };
}

export function parseReadwiseReaderV3(raw: unknown): CanonicalImportBatch {
  const parsed = ReadwiseReaderV3PayloadSchema.parse(raw);

  const documents: CanonicalDocument[] = parsed.results.map((doc) => {
    const readingStatus = mapReaderLocation(doc.location);
    const url = cleanUrl(doc.source_url ?? doc.url);
    return {
      externalId: doc.id,
      kind: mapReadwiseKind(doc.category),
      title: (doc.title ?? url ?? doc.id).trim(),
      author: doc.author?.trim() ?? null,
      canonicalUrl: url,
      asin: null,
      readingStatus,
      brainStatus: readingStatus === "archived" ? "reference" : "none",
      htmlContent: doc.html_content ?? null,
      tags: doc.tags ? Object.keys(doc.tags) : [],
      highlights: [],
    };
  });

  return {
    sourceKind: "readwise_import",
    sourceName: "Readwise Reader v3",
    documents,
  };
}
