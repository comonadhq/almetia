import type { BrainState, TriageState } from "@almetia/schemas";
import { DOMParser } from "linkedom";
import Papa from "papaparse";
import { z } from "zod";
import {
  type CanonicalDocument,
  type CanonicalHighlight,
  type CanonicalImportBatch,
  computeHighlightHash,
  normalizeHighlightText,
} from "./canonical";

export const InstapaperFormatSchema = z.enum(["csv", "html"]);
export type InstapaperFormat = z.infer<typeof InstapaperFormatSchema>;

export const InstapaperImportPayloadSchema = z.strictObject({
  format: InstapaperFormatSchema,
  contentText: z.string(),
});
export type InstapaperImportPayload = z.infer<
  typeof InstapaperImportPayloadSchema
>;

function normalizeHttpUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function parseInstapaperTags(
  raw: string | null | undefined,
): readonly string[] {
  if (raw === null || raw === undefined) return [];
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.startsWith("[")) {
    try {
      const decoded: unknown = JSON.parse(trimmed);
      if (Array.isArray(decoded)) {
        const cleaned = decoded
          .filter((entry): entry is string => typeof entry === "string")
          .map((t) => t.trim())
          .filter((t) => t.length > 0)
          .slice(0, 20);
        return [...new Set(cleaned)];
      }
    } catch {
      // Fall through to comma splitting below.
    }
  }
  const parts = trimmed
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .slice(0, 20);
  return [...new Set(parts)];
}

function mapInstapaperFolder(
  rawFolder: string | null | undefined,
  hasHighlights: boolean,
): {
  readonly readingStatus: TriageState;
  readonly brainStatus: BrainState;
} {
  const normalized = (rawFolder ?? "").trim().toLowerCase();
  if (normalized === "archive" || normalized === "archived") {
    return {
      readingStatus: "archived",
      brainStatus: hasHighlights ? "evergreen" : "reference",
    };
  }
  if (normalized.length === 0 || normalized === "unread") {
    return { readingStatus: "inbox", brainStatus: "none" };
  }
  return { readingStatus: "later", brainStatus: "none" };
}

function fallbackTitleFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.hostname || url;
  } catch {
    return url;
  }
}

function toIsoTimestamp(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) return null;
    const ms = num < 10_000_000_000 ? num * 1000 : num;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

export function parseInstapaperCsv(csv: string): CanonicalImportBatch {
  const parsed = Papa.parse<Record<string, string>>(csv, {
    header: true,
    skipEmptyLines: true,
  });

  const byUrl = new Map<
    string,
    {
      title: string;
      usedFallbackTitle: boolean;
      folder: string;
      tags: Set<string>;
      highlights: CanonicalHighlight[];
      seenHashes: Set<string>;
    }
  >();

  for (const row of parsed.data) {
    const url = normalizeHttpUrl(row.URL ?? row.url);
    if (url === null) continue;

    const rawTitle = (row.Title ?? row.title ?? "").replace(/\s+/g, " ").trim();
    const folder = (row.Folder ?? row.folder ?? "Unread").trim();
    const rowTags = parseInstapaperTags(row.Tags ?? row.tags);

    let entry = byUrl.get(url);
    if (entry === undefined) {
      const usedFallbackTitle = rawTitle.length === 0;
      entry = {
        title: usedFallbackTitle ? fallbackTitleFromUrl(url) : rawTitle,
        usedFallbackTitle,
        folder,
        tags: new Set<string>(rowTags),
        highlights: [],
        seenHashes: new Set<string>(),
      };
      byUrl.set(url, entry);
    } else {
      if (entry.usedFallbackTitle && rawTitle.length > 0) {
        entry.title = rawTitle;
        entry.usedFallbackTitle = false;
      }
      for (const tag of rowTags) {
        entry.tags.add(tag);
      }
    }

    const selection = normalizeHighlightText(
      row.Selection ?? row.selection ?? "",
    );
    if (selection.length > 0) {
      const contentHash = computeHighlightHash(
        `instapaper:${url}`,
        selection,
        null,
      );
      if (!entry.seenHashes.has(contentHash)) {
        entry.seenHashes.add(contentHash);
        entry.highlights.push({
          externalId: null,
          text: selection,
          note: null,
          color: "yellow",
          locationStart: null,
          locationEnd: null,
          chapter: null,
          tags: [],
          contentHash,
          highlightedAt: toIsoTimestamp(row.Timestamp ?? row.timestamp),
        });
      }
    }
  }

  const documents: CanonicalDocument[] = [];
  for (const [url, entry] of byUrl) {
    const { readingStatus, brainStatus } = mapInstapaperFolder(
      entry.folder,
      entry.highlights.length > 0,
    );
    documents.push({
      externalId: `instapaper:${url}`,
      kind: "web",
      title: entry.title.slice(0, 500),
      ...(entry.usedFallbackTitle
        ? { titleSource: "url_fallback" as const }
        : {}),
      author: null,
      canonicalUrl: url,
      asin: null,
      readingStatus,
      brainStatus,
      htmlContent: null,
      tags: [...entry.tags].slice(0, 20),
      highlights: entry.highlights,
    });
  }

  return {
    sourceKind: "instapaper",
    sourceName: "Instapaper",
    documents,
  };
}

export function parseInstapaperHtml(html: string): CanonicalImportBatch {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const documents: CanonicalDocument[] = [];
  const seenUrls = new Set<string>();

  let currentFolder = "Unread";
  const nodes = doc.querySelectorAll("h1, h2, a");
  for (const node of nodes) {
    const tag = node.tagName.toLowerCase();
    if (tag === "h1" || tag === "h2") {
      currentFolder = (node.textContent ?? "").trim() || "Unread";
      continue;
    }
    const url = normalizeHttpUrl(node.getAttribute("href"));
    if (url === null || seenUrls.has(url)) continue;
    seenUrls.add(url);

    const rawTitle = (node.textContent ?? "").replace(/\s+/g, " ").trim();
    const usedFallbackTitle = rawTitle.length === 0;
    const title = usedFallbackTitle ? fallbackTitleFromUrl(url) : rawTitle;
    const { readingStatus, brainStatus } = mapInstapaperFolder(
      currentFolder,
      false,
    );

    documents.push({
      externalId: `instapaper:${url}`,
      kind: "web",
      title: title.slice(0, 500),
      ...(usedFallbackTitle ? { titleSource: "url_fallback" as const } : {}),
      author: null,
      canonicalUrl: url,
      asin: null,
      readingStatus,
      brainStatus,
      htmlContent: null,
      tags: [],
      highlights: [],
    });
  }

  return {
    sourceKind: "instapaper",
    sourceName: "Instapaper",
    documents,
  };
}

export function parseInstapaperExport(raw: unknown): CanonicalImportBatch {
  const payload = InstapaperImportPayloadSchema.parse(raw);
  switch (payload.format) {
    case "csv":
      return parseInstapaperCsv(payload.contentText);
    case "html":
      return parseInstapaperHtml(payload.contentText);
    default: {
      const exhaustive: never = payload.format;
      return exhaustive;
    }
  }
}
