import type { BrainState, TriageState } from "@almetia/schemas";
import { DOMParser } from "linkedom";
import Papa from "papaparse";
import { z } from "zod";
import type { CanonicalDocument, CanonicalImportBatch } from "./canonical";

export const PocketFormatSchema = z.enum(["html", "csv"]);
export type PocketFormat = z.infer<typeof PocketFormatSchema>;

export const PocketImportPayloadSchema = z.strictObject({
  format: PocketFormatSchema,
  contentText: z.string(),
});
export type PocketImportPayload = z.infer<typeof PocketImportPayloadSchema>;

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

function parseTags(raw: string | null | undefined): readonly string[] {
  if (raw === null || raw === undefined) return [];
  const parts = raw
    .split(/[,|]/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .slice(0, 20);
  return [...new Set(parts)];
}

function mapPocketStatus(rawStatus: string): {
  readonly readingStatus: TriageState;
  readonly brainStatus: BrainState;
} {
  const normalized = rawStatus.trim().toLowerCase();
  if (normalized.includes("archive") || normalized === "read") {
    return { readingStatus: "archived", brainStatus: "reference" };
  }
  return { readingStatus: "inbox", brainStatus: "none" };
}

function fallbackTitleFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.hostname || url;
  } catch {
    return url;
  }
}

export function parsePocketHtml(html: string): CanonicalImportBatch {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const documents: CanonicalDocument[] = [];
  const seenUrls = new Set<string>();

  let currentSection = "unread";
  const nodes = doc.querySelectorAll("h1, h2, a");
  for (const node of nodes) {
    const tag = node.tagName.toLowerCase();
    if (tag === "h1" || tag === "h2") {
      currentSection = (node.textContent ?? "").trim().toLowerCase();
      continue;
    }
    const url = normalizeHttpUrl(node.getAttribute("href"));
    if (url === null || seenUrls.has(url)) continue;
    seenUrls.add(url);

    const rawTitle = (node.textContent ?? "").replace(/\s+/g, " ").trim();
    const usedFallbackTitle = rawTitle.length === 0;
    const title = usedFallbackTitle ? fallbackTitleFromUrl(url) : rawTitle;
    const tags = parseTags(node.getAttribute("tags"));
    const { readingStatus, brainStatus } = mapPocketStatus(currentSection);

    documents.push({
      externalId: `pocket:${url}`,
      kind: "web",
      title: title.slice(0, 500),
      ...(usedFallbackTitle ? { titleSource: "url_fallback" as const } : {}),
      author: null,
      canonicalUrl: url,
      asin: null,
      readingStatus,
      brainStatus,
      htmlContent: null,
      tags,
      highlights: [],
    });
  }

  return {
    sourceKind: "pocket",
    sourceName: "Pocket",
    documents,
  };
}

export function parsePocketCsv(csv: string): CanonicalImportBatch {
  const parsed = Papa.parse<Record<string, string>>(csv, {
    header: true,
    skipEmptyLines: true,
  });

  const documents: CanonicalDocument[] = [];
  const seenUrls = new Set<string>();

  for (const row of parsed.data) {
    const url = normalizeHttpUrl(row.url ?? row.URL);
    if (url === null || seenUrls.has(url)) continue;
    seenUrls.add(url);

    const rawTitle = (row.title ?? row.Title ?? "").replace(/\s+/g, " ").trim();
    const usedFallbackTitle = rawTitle.length === 0;
    const title = usedFallbackTitle ? fallbackTitleFromUrl(url) : rawTitle;
    const tags = parseTags(row.tags ?? row.Tags);
    const { readingStatus, brainStatus } = mapPocketStatus(
      row.status ?? row.Status ?? "unread",
    );

    documents.push({
      externalId: `pocket:${url}`,
      kind: "web",
      title: title.slice(0, 500),
      ...(usedFallbackTitle ? { titleSource: "url_fallback" as const } : {}),
      author: null,
      canonicalUrl: url,
      asin: null,
      readingStatus,
      brainStatus,
      htmlContent: null,
      tags,
      highlights: [],
    });
  }

  return {
    sourceKind: "pocket",
    sourceName: "Pocket",
    documents,
  };
}

export function parsePocketExport(raw: unknown): CanonicalImportBatch {
  const payload = PocketImportPayloadSchema.parse(raw);
  switch (payload.format) {
    case "html":
      return parsePocketHtml(payload.contentText);
    case "csv":
      return parsePocketCsv(payload.contentText);
    default: {
      const exhaustive: never = payload.format;
      return exhaustive;
    }
  }
}
