import { z } from "zod";
import type { ApiScope } from "./grants";
import {
  type HighlightAnchor,
  HighlightAnchorSchema,
  type HighlightProvenance,
  HighlightProvenanceSchema,
} from "./highlights";

export const DocumentCitationSchema = z.strictObject({
  kind: z.literal("document"),
  documentId: z.uuid(),
  title: z.string().nullable(),
  author: z.string().nullable(),
  canonicalUrl: z.string().nullable(),
  projectIds: z.array(z.uuid()),
});
export type DocumentCitation = z.infer<typeof DocumentCitationSchema>;

export const HighlightCitationSchema = z.strictObject({
  kind: z.literal("highlight"),
  highlightId: z.uuid(),
  documentId: z.uuid().nullable(),
  documentTitle: z.string().nullable(),
  documentAuthor: z.string().nullable(),
  canonicalUrl: z.string().nullable(),
  locationStart: z.string().nullable(),
  locationEnd: z.string().nullable(),
  chapter: z.string().nullable(),
  anchor: HighlightAnchorSchema.nullable(),
  provenance: HighlightProvenanceSchema.nullable(),
  attributedTo: z.string().nullable(),
  attributedWork: z.string().nullable(),
  attributedUrl: z.string().nullable(),
  attributedLocator: z.string().nullable(),
  projectIds: z.array(z.uuid()),
});
export type HighlightCitation = z.infer<typeof HighlightCitationSchema>;

export const NoteCitationSchema = z.strictObject({
  kind: z.literal("note"),
  noteId: z.uuid(),
  title: z.string().nullable(),
  slug: z.string().nullable(),
  projectIds: z.array(z.uuid()),
});
export type NoteCitation = z.infer<typeof NoteCitationSchema>;

export const CitationSchema = z.discriminatedUnion("kind", [
  DocumentCitationSchema,
  HighlightCitationSchema,
  NoteCitationSchema,
]);
export type Citation = z.infer<typeof CitationSchema>;

export function citationAppUrl(
  citation: Citation,
  portalBaseUrl: string,
): string {
  const base = portalBaseUrl.replace(/\/+$/, "");
  switch (citation.kind) {
    case "document":
      return `${base}/documents/${citation.documentId}`;
    case "highlight":
      return citation.documentId === null
        ? `${base}/highlights/${citation.highlightId}`
        : `${base}/documents/${citation.documentId}?highlight=${citation.highlightId}`;
    case "note":
      return `${base}/notes/${citation.noteId}`;
    default: {
      const unreachable: never = citation;
      return unreachable;
    }
  }
}

export function filterVisibleProjectIds(
  candidateProjectIds: readonly string[],
  visibleProjectIds: ReadonlySet<string>,
): string[] {
  const unique = new Set<string>();
  for (const projectId of candidateProjectIds) {
    if (visibleProjectIds.has(projectId)) {
      unique.add(projectId);
    }
  }
  return Array.from(unique).sort();
}

export interface DocumentCitationInput {
  readonly documentId: string;
  readonly title?: string | null | undefined;
  readonly author?: string | null | undefined;
  readonly canonicalUrl?: string | null | undefined;
  readonly projectIds: readonly string[];
}

export function buildDocumentCitation(
  input: DocumentCitationInput,
  visibleProjectIds: ReadonlySet<string>,
): DocumentCitation {
  return {
    kind: "document",
    documentId: input.documentId,
    title: input.title ?? null,
    author: input.author ?? null,
    canonicalUrl: input.canonicalUrl ?? null,
    projectIds: filterVisibleProjectIds(input.projectIds, visibleProjectIds),
  };
}

export function visibleHighlightAnchor(
  anchor: HighlightAnchor | null,
  documentId: string | null,
  scopes: ReadonlySet<ApiScope> | undefined,
): HighlightAnchor | null {
  if (anchor === null || documentId === null) return null;
  if (scopes === undefined) return anchor;
  if (!scopes.has("documents:read")) return null;
  return scopes.has("source:read")
    ? anchor
    : { ...anchor, prefix: "", suffix: "" };
}

export interface HighlightCitationInput {
  readonly highlightId: string;
  readonly documentId?: string | null | undefined;
  readonly documentTitle?: string | null | undefined;
  readonly documentAuthor?: string | null | undefined;
  readonly canonicalUrl?: string | null | undefined;
  readonly locationStart?: string | null | undefined;
  readonly locationEnd?: string | null | undefined;
  readonly chapter?: string | null | undefined;
  readonly anchor?: HighlightAnchor | null | undefined;
  readonly provenance?: HighlightProvenance | null | undefined;
  readonly attributedTo?: string | null | undefined;
  readonly attributedWork?: string | null | undefined;
  readonly attributedUrl?: string | null | undefined;
  readonly attributedLocator?: string | null | undefined;
  readonly projectIds: readonly string[];
}

export function buildHighlightCitation(
  input: HighlightCitationInput,
  visibleProjectIds: ReadonlySet<string>,
): HighlightCitation {
  return {
    kind: "highlight",
    highlightId: input.highlightId,
    documentId: input.documentId ?? null,
    documentTitle: input.documentTitle ?? null,
    documentAuthor: input.documentAuthor ?? null,
    canonicalUrl: input.canonicalUrl ?? null,
    locationStart: input.locationStart ?? null,
    locationEnd: input.locationEnd ?? null,
    chapter: input.chapter ?? null,
    anchor: input.anchor ?? null,
    provenance: input.provenance ?? null,
    attributedTo: input.attributedTo ?? null,
    attributedWork: input.attributedWork ?? null,
    attributedUrl: input.attributedUrl ?? null,
    attributedLocator: input.attributedLocator ?? null,
    projectIds: filterVisibleProjectIds(input.projectIds, visibleProjectIds),
  };
}

export interface NoteCitationInput {
  readonly noteId: string;
  readonly title?: string | null | undefined;
  readonly slug?: string | null | undefined;
  readonly projectIds: readonly string[];
}

export function buildNoteCitation(
  input: NoteCitationInput,
  visibleProjectIds: ReadonlySet<string>,
): NoteCitation {
  return {
    kind: "note",
    noteId: input.noteId,
    title: input.title ?? null,
    slug: input.slug ?? null,
    projectIds: filterVisibleProjectIds(input.projectIds, visibleProjectIds),
  };
}

export function scopeCitation(
  citation: Citation,
  visibleProjectIds: ReadonlySet<string>,
): Citation {
  const projectIds = filterVisibleProjectIds(
    citation.projectIds,
    visibleProjectIds,
  );
  switch (citation.kind) {
    case "document":
      return { ...citation, projectIds };
    case "highlight":
      return { ...citation, projectIds };
    case "note":
      return { ...citation, projectIds };
    default: {
      const unreachable: never = citation;
      return unreachable;
    }
  }
}
