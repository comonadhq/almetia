import { createHash } from "node:crypto";
import {
  type BrainState,
  contentHashMaterial,
  type DocumentKind,
  normalizeHighlightText,
  type SourceKind,
  type TriageState,
} from "@almetia/schemas";

export interface CanonicalHighlight {
  readonly externalId?: string | null;
  readonly text: string;
  readonly note: string | null;
  readonly color: string | null;
  readonly locationStart: string | null;
  readonly locationEnd: string | null;
  readonly chapter: string | null;
  readonly tags: readonly string[];
  readonly contentHash: string;
  readonly highlightedAt: string | null;
}

export type CanonicalContentFormat = "html" | "text";

export interface CanonicalEmbeddedMedia {
  readonly placeholderUri: string;
  readonly bytes: Uint8Array;
  readonly sourceUrl?: string | null;
}

export interface CanonicalDocument {
  readonly externalId: string | null;
  readonly kind: DocumentKind;
  readonly title: string;
  readonly titleSource?: "url_fallback";
  readonly author: string | null;
  readonly canonicalUrl: string | null;
  readonly asin: string | null;
  readonly readingStatus: TriageState;
  readonly brainStatus: BrainState;
  readonly htmlContent: string | null;
  readonly contentFormat?: CanonicalContentFormat;
  readonly embeddedMedia?: readonly CanonicalEmbeddedMedia[];
  readonly tags: readonly string[];
  readonly highlights: readonly CanonicalHighlight[];
}

export interface CanonicalImportBatch {
  readonly sourceKind: SourceKind;
  readonly sourceName: string;
  readonly documents: readonly CanonicalDocument[];
}

export { normalizeHighlightText };

function normalizeBookSegment(value: string): string {
  return value
    .replace(/^\uFEFF/, "")
    .normalize("NFKC")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeBookTitle(title: string): string {
  return normalizeBookSegment(title);
}

export function normalizeBookAuthor(author: string | null | undefined): string {
  if (author === null || author === undefined) return "";
  let cleaned = author
    .replace(/^\uFEFF/, "")
    .trim()
    .replace(/^by:\s*/i, "");
  if (!/[;&]|\band\b/i.test(cleaned)) {
    const commaParts = cleaned.split(",").map((part) => part.trim());
    if (
      commaParts.length === 2 &&
      commaParts[0] !== undefined &&
      commaParts[1] !== undefined &&
      commaParts[0].length > 0 &&
      commaParts[1].length > 0
    ) {
      cleaned = `${commaParts[1]} ${commaParts[0]}`;
    }
  }
  return normalizeBookSegment(cleaned);
}

export function normalizeBookKey(
  title: string,
  author: string | null | undefined,
): string {
  return `${normalizeBookTitle(title)}::${normalizeBookAuthor(author)}`;
}

export function normalizeImportBatch(
  batch: CanonicalImportBatch,
): CanonicalImportBatch {
  return {
    sourceKind: batch.sourceKind,
    sourceName: batch.sourceName.trim(),
    documents: batch.documents.map((doc) => {
      const seenKeys = new Set<string>();
      const highlights: CanonicalHighlight[] = [];
      for (const hl of doc.highlights) {
        const text = normalizeHighlightText(hl.text);
        if (text.length === 0) continue;
        const externalId = hl.externalId?.trim() || null;
        const locationStart = hl.locationStart?.trim() || null;
        const dedupeKey =
          externalId !== null ? `ext:${externalId}` : `hash:${hl.contentHash}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        highlights.push({
          ...hl,
          externalId,
          text,
          note: hl.note?.trim() || null,
          color: hl.color?.trim() || null,
          locationStart,
          locationEnd: hl.locationEnd?.trim() || null,
          chapter: hl.chapter?.trim() || null,
        });
      }
      return {
        ...doc,
        title: doc.title.trim(),
        author: doc.author?.trim() || null,
        asin: doc.asin?.trim() || null,
        externalId: doc.externalId?.trim() || null,
        highlights,
      };
    }),
  };
}

export function computeHighlightHash(
  documentKey: string,
  text: string,
  locationStart: string | null,
): string {
  return createHash("sha256")
    .update(
      contentHashMaterial(
        { kind: "document", documentKey, locationStart },
        text,
      ),
      "utf8",
    )
    .digest("hex");
}
