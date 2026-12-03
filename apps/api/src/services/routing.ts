import {
  type AlmetiaDb,
  documents,
  highlights,
  projectRoutingDismissals,
  projects,
  type SpaceDb,
  withSpaceTransaction,
} from "@almetia/db";
import {
  loadRoutingSubjectSignals,
  type RawProjectRoutingCandidate,
  scoreProjectRouting,
} from "@almetia/domain-retrieval";
import { makeSpaceDbLayer, runDomainEffect } from "@almetia/runtime";
import {
  type DismissSuggestionInput,
  type DismissSuggestionOutput,
  type InboxRoutingItemSuggestions,
  isHydratedRoutingCitedSource,
  type ProjectRoutingSuggestion,
  parseRoutingTarget,
  type RoutingCitedSource,
  type SuggestForItemInput,
  type SuggestForItemOutput,
  type SuggestInboxItemsInput,
  type SuggestInboxItemsOutput,
} from "@almetia/schemas";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { sessionClaimsForPrincipal, type SpacePrincipal } from "../auth/jwks";
import { embedQueryText } from "./brain";
import { resolveVisibleCitations } from "./citations";

export type RoutingOutcome<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "bad_request"; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

export interface RoutingServiceOptions {
  readonly embedText?: (text: string) => Promise<readonly number[] | undefined>;
}

function domainFailureMessage(
  result:
    | {
        readonly ok: false;
        readonly kind: "failure";
        readonly error: { readonly message: string };
      }
    | {
        readonly ok: false;
        readonly kind: "defect";
        readonly correlationId: string;
      },
): string {
  return result.kind === "failure"
    ? result.error.message
    : "Routing query failed";
}

function defaultColdStartEmbedder():
  ((text: string) => Promise<readonly number[] | undefined>) | undefined {
  const apiKey = process.env.AI_GATEWAY_API_KEY;
  if (apiKey === undefined || apiKey.trim().length === 0) {
    return undefined;
  }
  return async (text: string) => {
    try {
      const vec = await embedQueryText(text);
      return vec.length === 1536 ? vec : undefined;
    } catch {
      return undefined;
    }
  };
}

function citedSourceKey(source: RoutingCitedSource): string {
  switch (source.kind) {
    case "document":
      return `document:${source.documentId}`;
    case "highlight":
      return `highlight:${source.highlightId}`;
    case "note":
      return `note:${source.noteId}`;
    case "project_description":
      return `project_description:${source.projectId}`;
    default: {
      const unreachable: never = source;
      return unreachable;
    }
  }
}

async function hydrateRoutingCandidateBatches(
  tx: AlmetiaDb,
  spaceId: string,
  batches: readonly {
    readonly key: string;
    readonly candidates: readonly RawProjectRoutingCandidate[];
    readonly limit: number;
  }[],
): Promise<ReadonlyMap<string, readonly ProjectRoutingSuggestion[]>> {
  const documentIds = new Set<string>();
  const highlightIds = new Set<string>();
  const noteIds = new Set<string>();

  for (const batch of batches) {
    for (const candidate of batch.candidates) {
      for (const evidence of candidate.evidence) {
        switch (evidence.kind) {
          case "document":
            documentIds.add(evidence.sourceId);
            break;
          case "highlight":
            highlightIds.add(evidence.sourceId);
            break;
          case "note":
            noteIds.add(evidence.sourceId);
            break;
          case "project_description":
            break;
          default: {
            const unreachable: never = evidence.kind;
            return unreachable;
          }
        }
      }
    }
  }

  const highlightIdList = Array.from(highlightIds);
  const [resolved, visibleHighlightRows] = await Promise.all([
    resolveVisibleCitations(tx, spaceId, {
      documentIds: Array.from(documentIds),
      highlightIds: highlightIdList,
      noteIds: Array.from(noteIds),
    }),
    highlightIdList.length > 0
      ? tx
          .select({ id: highlights.id })
          .from(highlights)
          .where(
            and(
              eq(highlights.spaceId, spaceId),
              inArray(highlights.id, highlightIdList),
              isNull(highlights.deletedAt),
            ),
          )
      : Promise.resolve([]),
  ]);

  const visibleHighlightIds = new Set(
    visibleHighlightRows.map((row) => row.id),
  );
  const output = new Map<string, readonly ProjectRoutingSuggestion[]>();

  for (const batch of batches) {
    const suggestions: ProjectRoutingSuggestion[] = [];
    for (const candidate of batch.candidates) {
      if (suggestions.length >= batch.limit) break;

      const citedSources: RoutingCitedSource[] = [];
      const seenKeys = new Set<string>();
      let topReasonSnippet: string | null = null;

      for (const evidence of candidate.evidence) {
        if (citedSources.length >= 5) break;
        let hydrated: RoutingCitedSource | null = null;

        switch (evidence.kind) {
          case "document": {
            const citation = resolved.documents.get(evidence.sourceId);
            if (
              citation !== undefined &&
              isHydratedRoutingCitedSource(citation)
            ) {
              hydrated = citation;
            }
            break;
          }
          case "note": {
            const citation = resolved.notes.get(evidence.sourceId);
            if (
              citation !== undefined &&
              isHydratedRoutingCitedSource(citation)
            ) {
              hydrated = citation;
            }
            break;
          }
          case "highlight": {
            const citation = resolved.highlights.get(evidence.sourceId);
            if (
              visibleHighlightIds.has(evidence.sourceId) &&
              citation !== undefined &&
              isHydratedRoutingCitedSource(citation)
            ) {
              hydrated = citation;
            }
            break;
          }
          case "project_description": {
            const descSource: RoutingCitedSource = {
              kind: "project_description",
              projectId: evidence.projectId,
              projectName: evidence.projectName,
              snippet: evidence.snippet,
            };
            if (isHydratedRoutingCitedSource(descSource)) {
              hydrated = descSource;
            }
            break;
          }
          default: {
            const unreachable: never = evidence.kind;
            return unreachable;
          }
        }

        if (hydrated === null) continue;
        const key = citedSourceKey(hydrated);
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        citedSources.push(hydrated);
        if (topReasonSnippet === null) {
          topReasonSnippet = evidence.snippet;
        }
      }

      if (citedSources.length === 0 || topReasonSnippet === null) {
        continue;
      }

      suggestions.push({
        projectId: candidate.projectId,
        projectName: candidate.projectName,
        score: candidate.score,
        matchMode: candidate.matchMode,
        reasonSnippet: topReasonSnippet,
        citedSources,
      });
    }
    output.set(batch.key, suggestions);
  }

  return output;
}

export async function hydrateRoutingCitations(
  tx: AlmetiaDb,
  spaceId: string,
  candidates: readonly RawProjectRoutingCandidate[],
  limit: number,
): Promise<readonly ProjectRoutingSuggestion[]> {
  if (candidates.length === 0) return [];
  const map = await hydrateRoutingCandidateBatches(tx, spaceId, [
    { key: "single", candidates, limit },
  ]);
  return map.get("single") ?? [];
}

export async function suggestProjectsForItem(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  input: SuggestForItemInput,
  options?: RoutingServiceOptions,
): Promise<RoutingOutcome<SuggestForItemOutput>> {
  const target = parseRoutingTarget(input);
  if (target === null) {
    return {
      kind: "bad_request",
      message: "Provide exactly one of documentId or highlightId",
    };
  }

  const claims = sessionClaimsForPrincipal(principal);
  const layer = makeSpaceDbLayer(spaceDb);
  const embedFn = options?.embedText ?? defaultColdStartEmbedder();

  let queryEmbedding: readonly number[] | undefined;
  if (embedFn !== undefined) {
    const signalsResult = await runDomainEffect(
      loadRoutingSubjectSignals({
        userId: principal.userId,
        claims,
        spaceId: principal.spaceId,
        target,
      }),
      layer,
    );
    if (!signalsResult.ok) {
      return { kind: "error", message: domainFailureMessage(signalsResult) };
    }
    if (signalsResult.value.status === "not_found") {
      return { kind: "not_found", message: "Item not found" };
    }
    if (signalsResult.value.status === "discarded") {
      return { kind: "ok", value: { target, suggestions: [] } };
    }
    if (
      !signalsResult.value.hasStoredEmbedding &&
      signalsResult.value.queryText.length > 0
    ) {
      try {
        queryEmbedding = await embedFn(signalsResult.value.queryText);
      } catch {
        queryEmbedding = undefined;
      }
    }
  }

  const scoredResult = await runDomainEffect(
    scoreProjectRouting({
      userId: principal.userId,
      claims,
      spaceId: principal.spaceId,
      target,
      queryEmbedding,
      limit: input.limit,
    }),
    layer,
  );

  if (!scoredResult.ok) {
    return { kind: "error", message: domainFailureMessage(scoredResult) };
  }
  if (scoredResult.value.status === "not_found") {
    return { kind: "not_found", message: "Item not found" };
  }
  if (scoredResult.value.status === "discarded") {
    return { kind: "ok", value: { target, suggestions: [] } };
  }
  const candidates = scoredResult.value.candidates;
  if (candidates.length === 0) {
    return { kind: "ok", value: { target, suggestions: [] } };
  }

  const suggestions = await withSpaceTransaction(spaceDb, claims, (tx) =>
    hydrateRoutingCitations(tx, principal.spaceId, candidates, input.limit),
  );

  return {
    kind: "ok",
    value: {
      target,
      suggestions: [...suggestions],
    },
  };
}

export async function suggestInboxItemsForRouting(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  input: SuggestInboxItemsInput,
  options?: RoutingServiceOptions,
): Promise<RoutingOutcome<SuggestInboxItemsOutput>> {
  const claims = sessionClaimsForPrincipal(principal);
  const layer = makeSpaceDbLayer(spaceDb);
  const embedFn = options?.embedText ?? defaultColdStartEmbedder();

  const initial = await withSpaceTransaction(spaceDb, claims, async (tx) => {
    if (input.projectId !== undefined) {
      const [proj] = await tx
        .select({ id: projects.id, status: projects.status })
        .from(projects)
        .where(
          and(
            eq(projects.spaceId, principal.spaceId),
            eq(projects.id, input.projectId),
            isNull(projects.deletedAt),
          ),
        )
        .limit(1);
      if (proj === undefined) {
        return { kind: "not_found" as const };
      }
      if (proj.status !== "active") {
        return { kind: "archived_project" as const };
      }
    }

    const uniqueDocIds =
      input.documentIds !== undefined
        ? Array.from(new Set(input.documentIds))
        : undefined;
    const scanLimit =
      uniqueDocIds !== undefined
        ? uniqueDocIds.length
        : input.projectId !== undefined
          ? Math.min(50, Math.max(input.limit * 4, 25))
          : Math.min(50, Math.max(input.limit * 2, 20));

    const docs = await tx
      .select({
        id: documents.id,
        title: documents.title,
        author: documents.author,
        canonicalUrl: documents.canonicalUrl,
      })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, principal.spaceId),
          eq(documents.readingStatus, "inbox"),
          isNull(documents.deletedAt),
          ...(uniqueDocIds !== undefined
            ? [inArray(documents.id, uniqueDocIds)]
            : []),
        ),
      )
      .orderBy(desc(documents.updatedAt), desc(documents.createdAt))
      .limit(scanLimit);

    return { kind: "ok" as const, docs };
  });

  if (initial.kind === "not_found") {
    return { kind: "not_found", message: "Project not found" };
  }
  if (initial.kind === "archived_project" || initial.docs.length === 0) {
    return { kind: "ok", value: { items: [] } };
  }

  const scoredDocs: {
    readonly doc: (typeof initial.docs)[number];
    readonly candidates: readonly RawProjectRoutingCandidate[];
  }[] = [];

  const limitPerItem = input.projectId !== undefined ? 1 : input.limitPerItem;

  for (const doc of initial.docs) {
    const target = { kind: "document" as const, documentId: doc.id };
    let queryEmbedding: readonly number[] | undefined;

    if (embedFn !== undefined) {
      const signalsRes = await runDomainEffect(
        loadRoutingSubjectSignals({
          userId: principal.userId,
          claims,
          spaceId: principal.spaceId,
          target,
        }),
        layer,
      );
      if (
        signalsRes.ok &&
        signalsRes.value.status === "ok" &&
        !signalsRes.value.hasStoredEmbedding &&
        signalsRes.value.queryText.length > 0
      ) {
        try {
          queryEmbedding = await embedFn(signalsRes.value.queryText);
        } catch {
          queryEmbedding = undefined;
        }
      }
    }

    const scored = await runDomainEffect(
      scoreProjectRouting({
        userId: principal.userId,
        claims,
        spaceId: principal.spaceId,
        target,
        queryEmbedding,
        projectId: input.projectId,
        limit: limitPerItem,
      }),
      layer,
    );

    if (!scored.ok) {
      return { kind: "error", message: domainFailureMessage(scored) };
    }
    if (scored.value.status === "ok" && scored.value.candidates.length > 0) {
      scoredDocs.push({ doc, candidates: scored.value.candidates });
    }
  }

  if (scoredDocs.length === 0) {
    return { kind: "ok", value: { items: [] } };
  }

  const hydratedMap = await withSpaceTransaction(spaceDb, claims, (tx) =>
    hydrateRoutingCandidateBatches(
      tx,
      principal.spaceId,
      scoredDocs.map((entry) => ({
        key: entry.doc.id,
        candidates: entry.candidates,
        limit: limitPerItem,
      })),
    ),
  );

  const items: InboxRoutingItemSuggestions[] = [];
  for (const entry of scoredDocs) {
    const suggestions = hydratedMap.get(entry.doc.id) ?? [];
    if (suggestions.length === 0) continue;
    items.push({
      documentId: entry.doc.id,
      title: entry.doc.title,
      author: entry.doc.author,
      canonicalUrl: entry.doc.canonicalUrl,
      suggestions: [...suggestions],
    });
  }

  if (input.projectId !== undefined) {
    items.sort((a, b) => {
      const scoreA = a.suggestions[0]?.score ?? 0;
      const scoreB = b.suggestions[0]?.score ?? 0;
      if (scoreB !== scoreA) return scoreB - scoreA;
      return a.documentId.localeCompare(b.documentId);
    });
  }

  const finalLimit =
    input.documentIds !== undefined ? input.documentIds.length : input.limit;

  return {
    kind: "ok",
    value: { items: items.slice(0, finalLimit) },
  };
}

export async function dismissRoutingSuggestion(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  input: DismissSuggestionInput,
): Promise<RoutingOutcome<DismissSuggestionOutput>> {
  const target = parseRoutingTarget(input);
  if (target === null) {
    return {
      kind: "bad_request",
      message: "Provide exactly one of documentId or highlightId",
    };
  }

  return withSpaceTransaction(
    spaceDb,
    sessionClaimsForPrincipal(principal),
    async (tx) => {
      const [proj] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.spaceId, principal.spaceId),
            eq(projects.id, input.projectId),
            isNull(projects.deletedAt),
          ),
        )
        .limit(1);
      if (proj === undefined) {
        return { kind: "not_found" as const, message: "Project not found" };
      }

      if (target.kind === "document") {
        const [doc] = await tx
          .select({ id: documents.id, readingStatus: documents.readingStatus })
          .from(documents)
          .where(
            and(
              eq(documents.spaceId, principal.spaceId),
              eq(documents.id, target.documentId),
              isNull(documents.deletedAt),
            ),
          )
          .limit(1);
        if (doc === undefined) {
          return { kind: "not_found" as const, message: "Document not found" };
        }
        if (doc.readingStatus === "discarded") {
          return {
            kind: "bad_request" as const,
            message:
              "Cannot dismiss routing suggestions for a discarded Document",
          };
        }
      } else {
        const [hl] = await tx
          .select({ id: highlights.id, documentId: highlights.documentId })
          .from(highlights)
          .where(
            and(
              eq(highlights.spaceId, principal.spaceId),
              eq(highlights.id, target.highlightId),
              isNull(highlights.deletedAt),
            ),
          )
          .limit(1);
        if (hl === undefined) {
          return { kind: "not_found" as const, message: "Highlight not found" };
        }
        if (hl.documentId !== null) {
          const [parentDoc] = await tx
            .select({ readingStatus: documents.readingStatus })
            .from(documents)
            .where(
              and(
                eq(documents.spaceId, principal.spaceId),
                eq(documents.id, hl.documentId),
                isNull(documents.deletedAt),
              ),
            )
            .limit(1);
          if (parentDoc?.readingStatus === "discarded") {
            return {
              kind: "bad_request" as const,
              message:
                "Cannot dismiss routing suggestions for a discarded Document",
            };
          }
        }
      }

      const inserted = await tx
        .insert(projectRoutingDismissals)
        .values({
          spaceId: principal.spaceId,
          projectId: input.projectId,
          documentId: target.kind === "document" ? target.documentId : null,
          highlightId: target.kind === "highlight" ? target.highlightId : null,
        })
        .onConflictDoNothing()
        .returning({ id: projectRoutingDismissals.id });

      return {
        kind: "ok" as const,
        value: {
          dismissed: true as const,
          alreadyDismissed: inserted.length === 0,
          projectId: input.projectId,
          target,
        },
      };
    },
  );
}
