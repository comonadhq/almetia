import { createHash } from "node:crypto";
import type {
  BrainState,
  DocumentKind,
  SourceKind,
  TriageState,
} from "@almetia/schemas";

export interface CanonicalHighlight {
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

export interface CanonicalDocument {
  readonly externalId: string | null;
  readonly kind: DocumentKind;
  readonly title: string;
  readonly author: string | null;
  readonly canonicalUrl: string | null;
  readonly asin: string | null;
  readonly readingStatus: TriageState;
  readonly brainStatus: BrainState;
  readonly htmlContent: string | null;
  readonly contentFormat?: CanonicalContentFormat;
  readonly tags: readonly string[];
  readonly highlights: readonly CanonicalHighlight[];
}

export interface CanonicalImportBatch {
  readonly sourceKind: SourceKind;
  readonly sourceName: string;
  readonly documents: readonly CanonicalDocument[];
}

export function normalizeHighlightText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function computeHighlightHash(
  documentKey: string,
  text: string,
  locationStart: string | null,
): string {
  const normalized = normalizeHighlightText(text).toLowerCase();
  return createHash("sha256")
    .update(`${documentKey}\0${locationStart ?? ""}\0${normalized}`, "utf8")
    .digest("hex");
}
