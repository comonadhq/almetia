import {
  type AlmetiaDb,
  chunks,
  documents,
  highlights,
  notes,
  projectItems,
  projects,
} from "@almetia/db";
import {
  type ApiScope,
  buildDocumentCitation,
  buildHighlightCitation,
  buildNoteCitation,
  type Citation,
  citationAppUrl,
  type DocumentCitation,
  HighlightAnchorSchema,
  type HighlightCitation,
  HighlightProvenanceSchema,
  type NoteCitation,
  visibleHighlightAnchor,
} from "@almetia/schemas";
import { and, eq, inArray, isNotNull, isNull, or, type SQL } from "drizzle-orm";

export interface CitationLookupRequest {
  readonly documentIds?: readonly string[];
  readonly highlightIds?: readonly string[];
  readonly noteIds?: readonly string[];
}

export interface ResolvedCitations {
  readonly visibleProjectIds: ReadonlySet<string>;
  readonly documents: ReadonlyMap<string, DocumentCitation>;
  readonly highlights: ReadonlyMap<string, HighlightCitation>;
  readonly notes: ReadonlyMap<string, NoteCitation>;
  readonly appUrl: (
    citation: Citation,
    portalBaseUrl?: string,
  ) => string | null;
}

export function citeHighlight(
  citations: ResolvedCitations,
  highlightId: string,
  portalBaseUrl?: string,
) {
  const citation =
    citations.highlights.get(highlightId) ??
    buildHighlightCitation(
      { highlightId, projectIds: [] },
      citations.visibleProjectIds,
    );
  return { citation, appUrl: citations.appUrl(citation, portalBaseUrl) };
}

export function citeNote(
  citations: ResolvedCitations,
  noteId: string,
  portalBaseUrl?: string,
) {
  const citation =
    citations.notes.get(noteId) ??
    buildNoteCitation({ noteId, projectIds: [] }, citations.visibleProjectIds);
  return { citation, appUrl: citations.appUrl(citation, portalBaseUrl) };
}

export function highlightSource(citation: HighlightCitation) {
  return {
    documentId: citation.documentId,
    title:
      citation.documentTitle ??
      citation.attributedWork ??
      citation.attributedTo,
    author: citation.documentAuthor ?? citation.attributedTo,
  };
}

function addToMapSet(
  map: Map<string, Set<string>>,
  key: string,
  value: string,
): void {
  const existing = map.get(key);
  if (existing !== undefined) {
    existing.add(value);
  } else {
    map.set(key, new Set([value]));
  }
}

export interface CitationScopeOptions {
  readonly allowedScopes?: ReadonlySet<ApiScope> | undefined;
}

export async function resolveVisibleCitations(
  tx: AlmetiaDb,
  spaceId: string,
  request: CitationLookupRequest,
  options?: CitationScopeOptions,
): Promise<ResolvedCitations> {
  const requestedDocIds = Array.from(new Set(request.documentIds ?? []));
  const requestedHighlightIds = Array.from(new Set(request.highlightIds ?? []));
  const requestedNoteIds = Array.from(new Set(request.noteIds ?? []));

  if (
    requestedDocIds.length === 0 &&
    requestedHighlightIds.length === 0 &&
    requestedNoteIds.length === 0
  ) {
    return {
      visibleProjectIds: new Set(),
      documents: new Map(),
      highlights: new Map(),
      notes: new Map(),
      appUrl: () => null,
    };
  }

  const allowedScopes = options?.allowedScopes;
  const canReadProjects =
    allowedScopes === undefined || allowedScopes.has("projects:read");
  const canReadDocuments =
    allowedScopes === undefined || allowedScopes.has("documents:read");
  const canReadHighlights =
    allowedScopes === undefined || allowedScopes.has("highlights:read");
  const canReadNotes =
    allowedScopes === undefined || allowedScopes.has("brain:read");

  const [visibleProjectRows, highlightRows, chunkParentRows, noteRows] =
    await Promise.all([
      canReadProjects
        ? tx
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(eq(projects.spaceId, spaceId), isNull(projects.deletedAt)),
            )
        : Promise.resolve([]),
      canReadHighlights && requestedHighlightIds.length > 0
        ? tx
            .select({
              id: highlights.id,
              documentId: highlights.documentId,
              locationStart: highlights.locationStart,
              locationEnd: highlights.locationEnd,
              chapter: highlights.chapter,
              anchor: highlights.anchor,
              provenance: highlights.provenance,
              attributedTo: highlights.attributedTo,
              attributedWork: highlights.attributedWork,
              attributedUrl: highlights.attributedUrl,
              attributedLocator: highlights.attributedLocator,
            })
            .from(highlights)
            .where(
              and(
                eq(highlights.spaceId, spaceId),
                inArray(highlights.id, requestedHighlightIds),
                isNull(highlights.deletedAt),
              ),
            )
        : Promise.resolve([]),
      !canReadHighlights &&
      canReadNotes &&
      canReadProjects &&
      requestedHighlightIds.length > 0
        ? tx
            .selectDistinct({
              highlightId: chunks.highlightId,
              documentId: chunks.documentId,
            })
            .from(chunks)
            .where(
              and(
                eq(chunks.spaceId, spaceId),
                inArray(chunks.highlightId, requestedHighlightIds),
                isNotNull(chunks.documentId),
                isNull(chunks.deletedAt),
              ),
            )
        : Promise.resolve([]),
      canReadNotes && requestedNoteIds.length > 0
        ? tx
            .select({
              id: notes.id,
              title: notes.title,
              slug: notes.slug,
            })
            .from(notes)
            .where(
              and(
                eq(notes.spaceId, spaceId),
                inArray(notes.id, requestedNoteIds),
                isNull(notes.deletedAt),
              ),
            )
        : Promise.resolve([]),
    ]);

  const visibleProjectIds = new Set(visibleProjectRows.map((row) => row.id));
  const parentDocIdByHighlight = new Map<string, string>();
  const documentRowIds = new Set(requestedDocIds);
  const membershipDocIds = new Set(requestedDocIds);
  for (const row of highlightRows) {
    if (row.documentId !== null) {
      parentDocIdByHighlight.set(row.id, row.documentId);
      documentRowIds.add(row.documentId);
      membershipDocIds.add(row.documentId);
    }
  }
  for (const row of chunkParentRows) {
    if (row.highlightId !== null && row.documentId !== null) {
      parentDocIdByHighlight.set(row.highlightId, row.documentId);
      membershipDocIds.add(row.documentId);
    }
  }
  const uniqueDocRowIds = Array.from(documentRowIds);
  const uniqueMembershipDocIds = Array.from(membershipDocIds);
  const membershipTargetFilters: SQL[] = [];
  if (uniqueMembershipDocIds.length > 0) {
    membershipTargetFilters.push(
      inArray(projectItems.documentId, uniqueMembershipDocIds),
    );
  }
  if (requestedHighlightIds.length > 0) {
    membershipTargetFilters.push(
      inArray(projectItems.highlightId, requestedHighlightIds),
    );
  }
  if (requestedNoteIds.length > 0) {
    membershipTargetFilters.push(
      inArray(projectItems.noteId, requestedNoteIds),
    );
  }
  const membershipTargetPredicate =
    membershipTargetFilters.length === 1
      ? membershipTargetFilters[0]
      : membershipTargetFilters.length > 1
        ? or(...membershipTargetFilters)
        : undefined;

  const [documentRows, membershipRows] = await Promise.all([
    canReadDocuments && uniqueDocRowIds.length > 0
      ? tx
          .select({
            id: documents.id,
            title: documents.title,
            author: documents.author,
            canonicalUrl: documents.canonicalUrl,
          })
          .from(documents)
          .where(
            and(
              eq(documents.spaceId, spaceId),
              inArray(documents.id, uniqueDocRowIds),
              isNull(documents.deletedAt),
            ),
          )
      : Promise.resolve([]),
    visibleProjectIds.size > 0 && membershipTargetPredicate !== undefined
      ? tx
          .select({
            projectId: projectItems.projectId,
            documentId: projectItems.documentId,
            highlightId: projectItems.highlightId,
            noteId: projectItems.noteId,
          })
          .from(projectItems)
          .where(
            and(
              eq(projectItems.spaceId, spaceId),
              inArray(projectItems.projectId, Array.from(visibleProjectIds)),
              membershipTargetPredicate,
              isNull(projectItems.deletedAt),
            ),
          )
      : Promise.resolve([]),
  ]);

  const projectIdsByDocId = new Map<string, Set<string>>();
  const projectIdsByHighlightId = new Map<string, Set<string>>();
  const projectIdsByNoteId = new Map<string, Set<string>>();

  for (const row of membershipRows) {
    if (!visibleProjectIds.has(row.projectId)) continue;
    if (row.documentId !== null) {
      addToMapSet(projectIdsByDocId, row.documentId, row.projectId);
    } else if (row.highlightId !== null) {
      addToMapSet(projectIdsByHighlightId, row.highlightId, row.projectId);
    } else if (row.noteId !== null) {
      addToMapSet(projectIdsByNoteId, row.noteId, row.projectId);
    }
  }

  const docById = new Map(documentRows.map((row) => [row.id, row]));
  const highlightById = new Map(highlightRows.map((row) => [row.id, row]));
  const noteById = new Map(noteRows.map((row) => [row.id, row]));

  const documentCitations = new Map<string, DocumentCitation>();
  for (const docId of requestedDocIds) {
    const row = docById.get(docId);
    const candidateProjects = Array.from(projectIdsByDocId.get(docId) ?? []);
    documentCitations.set(
      docId,
      buildDocumentCitation(
        {
          documentId: docId,
          title: row?.title ?? null,
          author: row?.author ?? null,
          canonicalUrl: row?.canonicalUrl ?? null,
          projectIds: candidateProjects,
        },
        visibleProjectIds,
      ),
    );
  }

  const highlightCitations = new Map<string, HighlightCitation>();
  for (const highlightId of requestedHighlightIds) {
    const row = highlightById.get(highlightId);
    const parentDocId = parentDocIdByHighlight.get(highlightId) ?? null;
    const parentDoc =
      row !== undefined && row.documentId !== null
        ? docById.get(row.documentId)
        : undefined;
    const candidateProjects = new Set<string>(
      projectIdsByHighlightId.get(highlightId) ?? [],
    );
    if (parentDocId !== null) {
      for (const pid of projectIdsByDocId.get(parentDocId) ?? []) {
        candidateProjects.add(pid);
      }
    }
    const parsedAnchor =
      row !== undefined ? HighlightAnchorSchema.safeParse(row.anchor) : null;
    const parsedProvenance =
      row !== undefined
        ? HighlightProvenanceSchema.safeParse(row.provenance)
        : null;
    highlightCitations.set(
      highlightId,
      buildHighlightCitation(
        {
          highlightId,
          documentId: parentDoc?.id ?? null,
          documentTitle: parentDoc?.title ?? null,
          documentAuthor: parentDoc?.author ?? null,
          canonicalUrl: parentDoc?.canonicalUrl ?? null,
          locationStart: row?.locationStart ?? null,
          locationEnd: row?.locationEnd ?? null,
          chapter: row?.chapter ?? null,
          anchor: visibleHighlightAnchor(
            parsedAnchor?.success ? parsedAnchor.data : null,
            parentDoc?.id ?? null,
            allowedScopes,
          ),
          provenance: parsedProvenance?.success ? parsedProvenance.data : null,
          attributedTo: row?.attributedTo ?? null,
          attributedWork: row?.attributedWork ?? null,
          attributedUrl: row?.attributedUrl ?? null,
          attributedLocator: row?.attributedLocator ?? null,
          projectIds: Array.from(candidateProjects),
        },
        visibleProjectIds,
      ),
    );
  }

  const noteCitations = new Map<string, NoteCitation>();
  for (const noteId of requestedNoteIds) {
    const row = noteById.get(noteId);
    const candidateProjects = Array.from(projectIdsByNoteId.get(noteId) ?? []);
    noteCitations.set(
      noteId,
      buildNoteCitation(
        {
          noteId,
          title: row?.title ?? null,
          slug: row?.slug ?? null,
          projectIds: candidateProjects,
        },
        visibleProjectIds,
      ),
    );
  }

  return {
    visibleProjectIds,
    documents: documentCitations,
    highlights: highlightCitations,
    notes: noteCitations,
    appUrl(citation, portalBaseUrl = "http://localhost:3601") {
      const readable =
        citation.kind === "highlight"
          ? highlightById.has(citation.highlightId)
          : citation.kind === "note"
            ? noteById.has(citation.noteId)
            : docById.has(citation.documentId);
      return readable ? citationAppUrl(citation, portalBaseUrl) : null;
    },
  };
}
