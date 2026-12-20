import { createHash } from "node:crypto";
import {
  type AlmetiaDb,
  type SpaceClaims,
  type SpaceTransactionOptions,
  withSpaceTransaction,
} from "@almetia/db";
import { AiService } from "@almetia/domain-ai";
import { SpaceDbService } from "@almetia/runtime";
import {
  type ApiScope,
  type BrainState,
  buildDocumentCitation,
  buildHighlightCitation,
  buildNoteCitation,
  DEFAULT_LIBRARY_READING_STATUSES,
  type DocumentCitation,
  decodeLibrarySearchCursor,
  encodeLibrarySearchCursor,
  HighlightAnchorSchema,
  visibleHighlightAnchor,
  type HighlightCitation,
  type HighlightProvenance,
  HighlightProvenanceSchema,
  type LibrarySearchCursor,
  type LibrarySearchEntityKind,
  LibrarySearchEntityKindSchema,
  type LibrarySearchHit,
  type LibrarySearchMatchedIn,
  LibrarySearchMatchedInSchema,
  type LibrarySearchMode,
  type LibrarySearchOutput,
  type NoteCitation,
  type TriageState,
} from "@almetia/schemas";
import { type SQL, sql } from "drizzle-orm";
import { type Cause, Duration, Effect, Exit, Fiber, Option } from "effect";
import { z } from "zod";
import { LibrarySearchCursorStale, RetrievalError } from "./error";
import {
  capBranchCandidates,
  extractQueryPhraseClauses,
  extractQuotedPhrases,
  hasAnySlice,
  hasPositiveSearchTerms,
  LIBRARY_BRANCH_ENTITY_CAP,
  LIBRARY_EXACT_VECTOR_MAX,
  type LibraryEntityCandidate,
  type LibraryNegatedTerm,
  type LibraryPhraseClause,
  type LibrarySlicePlan,
  normalizeSearchQuery,
  pageLibraryEntities,
  planLibrarySlices,
  positiveSearchQueryText,
  type RankedLibraryEntity,
  rankLibraryEntities,
  relaxClauseForTsv,
  relaxPositivePhrases,
  sortMatchedIn,
} from "./library-rank";
import { RawSignalScoreSchema } from "./sql-score";

const EMBEDDING_DIMENSIONS = 1536;
const DEFAULT_QUERY_EMBED_TIMEOUT_MS = 2_500;
const HNSW_CHUNK_ROW_LIMIT = 800;
const MAX_HNSW_REFILL_ROUNDS = 16;
const NOTE_PREFIX_CHARS = 48_000;
const NOTE_WINDOW_CHARS = 24_000;
const NOTE_WINDOW_STEP = 22_000;
const NOTE_TOKEN_EDGE_CHAR = "[[:alnum:]_./@+'-]";
const NOTE_TOKEN_LEADING_RE = "^[[:alnum:]_./@+'-]+";
const NOTE_TOKEN_TRAILING_RE = "[[:alnum:]_./@+'-]+$";
const SNIPPET_EXCERPT_CHARS = 240;
const PUA_ESCAPE = "\uE000";
const LT_SENTINEL = "\uE001";
const GT_SENTINEL = "\uE002";
const MARK_START_SENTINEL = "\uE003";
const MARK_STOP_SENTINEL = "\uE004";
const HEADLINE_LEADING_PREFIX = "almetiaheadlineprefix";
const HEADLINE_OPTIONS = `MaxWords=30, MinWords=12, StartSel=${MARK_START_SENTINEL}, StopSel=${MARK_STOP_SENTINEL}, MaxFragments=1`;
const LIBRARY_READ_TX: SpaceTransactionOptions = {
  isolationLevel: "repeatable read",
  accessMode: "read only",
};
const ALL_KINDS = LibrarySearchEntityKindSchema.options;

export interface LibraryCitationLookup {
  readonly documentIds: readonly string[];
  readonly highlightIds: readonly string[];
  readonly noteIds: readonly string[];
}

export interface LibraryResolvedCitations {
  readonly documents: ReadonlyMap<string, DocumentCitation>;
  readonly highlights: ReadonlyMap<string, HighlightCitation>;
  readonly notes: ReadonlyMap<string, NoteCitation>;
}

export type LibraryCitationResolver = (
  tx: AlmetiaDb,
  spaceId: string,
  request: LibraryCitationLookup,
  scopes: ReadonlySet<ApiScope>,
) => Promise<LibraryResolvedCitations>;

export interface LibrarySearchRequest {
  readonly userId: string;
  readonly claims?: SpaceClaims;
  readonly spaceId: string;
  readonly scopes: readonly ApiScope[];
  readonly query: string;
  readonly mode?: LibrarySearchMode;
  readonly types?: readonly LibrarySearchEntityKind[];
  readonly projectIds?: readonly string[];
  readonly readingStatuses?: readonly TriageState[];
  readonly brainStatuses?: readonly BrainState[];
  readonly highlightId?: string;
  readonly documentId?: string;
  readonly highlightOrigin?: "document" | "standalone";
  readonly highlightProvenance?: HighlightProvenance;
  readonly limit?: number;
  readonly cursor?: string;
  readonly portalBaseUrl?: string | null;
  readonly resolveCitations?: LibraryCitationResolver;
  readonly embedTimeoutMs?: number;
}

interface LibraryFilters {
  readonly types: readonly LibrarySearchEntityKind[];
  readonly projectIds: readonly string[] | null;
  readonly readingStatuses: readonly TriageState[];
  readonly brainStatuses: readonly BrainState[] | null;
  readonly highlightId: string | null;
  readonly documentId: string | null;
  readonly highlightOrigin: "document" | "standalone" | null;
  readonly highlightProvenance: HighlightProvenance | null;
}

export interface PreparedSearch {
  readonly claims: SpaceClaims;
  readonly spaceId: string;
  readonly scopes: ReadonlySet<ApiScope>;
  readonly scopeList: readonly ApiScope[];
  readonly query: string;
  readonly ftsQuery: string;
  readonly phrases: readonly string[];
  readonly phraseClauses: readonly LibraryPhraseClause[];
  readonly hasPositiveTerms: boolean;
  readonly requestedMode: LibrarySearchMode;
  readonly effectiveMode: LibrarySearchMode;
  readonly queryEmbedding: readonly number[] | null;
  readonly filters: LibraryFilters;
  readonly plan: LibrarySlicePlan;
  readonly limit: number;
  readonly cursor: LibrarySearchCursor | null;
  readonly portalBase: string;
  readonly resolveCitations: LibraryCitationResolver;
}

export type CandidateSet =
  | { readonly _tag: "empty" }
  | {
      readonly _tag: "lexical";
      readonly fingerprint: string;
      readonly rows: readonly RankedLibraryEntity[];
    }
  | {
      readonly _tag: "hybrid";
      readonly fingerprint: string;
      readonly candidates: readonly LibraryEntityCandidate[];
    };

export type RankedPage =
  | { readonly _tag: "empty" }
  | {
      readonly _tag: "page";
      readonly fingerprint: string;
      readonly entities: readonly RankedLibraryEntity[];
      readonly hasMore: boolean;
    };

export type LibraryBranch = "doc_title" | "doc_body" | "highlight" | "note";

export interface LibrarySliceContext {
  readonly spaceId: string;
  readonly isAgent: boolean;
  readonly scopes: ReadonlySet<ApiScope>;
  readonly plan: LibrarySlicePlan;
  readonly readingStatuses: readonly TriageState[];
  readonly brainStatuses: readonly BrainState[] | null;
  readonly highlightId?: string | null;
  readonly documentId?: string | null;
  readonly highlightOrigin: "document" | "standalone" | null;
  readonly highlightProvenance: HighlightProvenance | null;
  readonly projectIds: readonly string[] | null;
  readonly query: string;
  readonly phrases: readonly string[];
  readonly phraseClauses?: readonly LibraryPhraseClause[];
}

export interface LibraryVectorSource {
  readonly branch: LibraryBranch;
  readonly kind: LibrarySearchEntityKind;
  readonly matched: LibrarySearchMatchedIn;
  readonly from: SQL;
  readonly where: SQL;
  readonly entityId: SQL;
  readonly chunkId: SQL;
  readonly embedding: SQL;
  readonly hnswRowLimit: number;
}

function describeCause(cause: unknown): string {
  if (!(cause instanceof Error)) return String(cause);
  return cause.cause instanceof Error
    ? `${cause.message}: ${cause.cause.message}`
    : cause.message;
}

function toRetrievalError(cause: unknown): RetrievalError {
  return new RetrievalError({ message: describeCause(cause) });
}

function stale(
  reason: LibrarySearchCursorStale["reason"],
): LibrarySearchCursorStale {
  return new LibrarySearchCursorStale({
    reason,
    message: `Search cursor is stale (${reason})`,
  });
}

function uniqueSorted<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values)].sort();
}

const UuidSchema = z.uuid();

function normalizeFilters(request: LibrarySearchRequest): LibraryFilters {
  return {
    types: uniqueSorted(request.types ?? ALL_KINDS),
    projectIds:
      request.projectIds === undefined
        ? null
        : uniqueSorted(
            request.projectIds.filter((id) => UuidSchema.safeParse(id).success),
          ),
    readingStatuses: uniqueSorted(
      request.readingStatuses ?? DEFAULT_LIBRARY_READING_STATUSES,
    ),
    brainStatuses:
      request.brainStatuses === undefined
        ? null
        : uniqueSorted(request.brainStatuses),
    highlightId:
      request.highlightId !== undefined &&
      UuidSchema.safeParse(request.highlightId).success
        ? request.highlightId
        : null,
    documentId:
      request.documentId !== undefined &&
      UuidSchema.safeParse(request.documentId).success
        ? request.documentId
        : null,
    highlightOrigin: request.highlightOrigin ?? null,
    highlightProvenance: request.highlightProvenance ?? null,
  };
}

function validEmbedding(
  embeddings: readonly (readonly number[])[],
): readonly number[] | null {
  const [first] = embeddings;
  return embeddings.length === 1 &&
    first !== undefined &&
    first.length === EMBEDDING_DIMENSIONS &&
    first.every((value) => Number.isFinite(value))
    ? first
    : null;
}

export function prepareQuery(
  request: LibrarySearchRequest,
): Effect.Effect<
  PreparedSearch,
  RetrievalError | LibrarySearchCursorStale,
  AiService
> {
  return Effect.gen(function* () {
    const limit = request.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return yield* Effect.fail(
        new RetrievalError({
          message: "limit must be an integer between 1 and 100",
        }),
      );
    }
    const query = request.query.replaceAll("\0", " ").trim();
    const hasPositiveTerms = hasPositiveSearchTerms(query);
    let cursor: LibrarySearchCursor | null = null;
    if (request.cursor !== undefined) {
      cursor = hasPositiveTerms
        ? decodeLibrarySearchCursor(request.cursor)
        : null;
      if (cursor === null) return yield* Effect.fail(stale("invalid_cursor"));
    }

    const scopes = new Set(request.scopes);
    const filters = normalizeFilters(request);
    const plan = planLibrarySlices({
      scopes,
      types: filters.types,
      brainStatuses: filters.brainStatuses,
      highlightOnly:
        filters.highlightOrigin !== null ||
        filters.highlightProvenance !== null,
    });
    const requestedMode = request.mode ?? "hybrid";
    const wantsEmbedding =
      requestedMode === "hybrid" && hasPositiveTerms && hasAnySlice(plan);
    let queryEmbedding: readonly number[] | null = null;
    if (wantsEmbedding) {
      const ai = yield* AiService;
      const timeoutMs =
        request.embedTimeoutMs !== undefined && request.embedTimeoutMs > 0
          ? request.embedTimeoutMs
          : DEFAULT_QUERY_EMBED_TIMEOUT_MS;
      const embedded = yield* ai
        .embedTexts([query])
        .pipe(
          Effect.either,
          Effect.disconnect,
          Effect.timeoutOption(Duration.millis(timeoutMs)),
        );
      queryEmbedding =
        Option.isSome(embedded) && embedded.value._tag === "Right"
          ? validEmbedding(embedded.value.right)
          : null;
    }
    const effectiveMode: LibrarySearchMode =
      wantsEmbedding && queryEmbedding === null ? "lexical" : requestedMode;
    if (cursor !== null && cursor.effectiveMode !== effectiveMode) {
      return yield* Effect.fail(stale("mode_mismatch"));
    }

    const portalBase =
      typeof request.portalBaseUrl === "string"
        ? request.portalBaseUrl.replace(/\/+$/, "")
        : "";
    const phraseClauses = extractQueryPhraseClauses(query);
    return {
      claims: request.claims ?? {
        userId: request.userId,
        role: "authenticated",
      },
      spaceId: request.spaceId,
      scopes,
      scopeList: uniqueSorted([...scopes]),
      query,
      ftsQuery: normalizeSearchQuery(query),
      phrases: extractQuotedPhrases(query).filter((phrase) =>
        /[\p{L}\p{N}]/u.test(phrase),
      ),
      phraseClauses,
      hasPositiveTerms,
      requestedMode,
      effectiveMode,
      queryEmbedding,
      filters,
      plan,
      limit,
      cursor,
      portalBase,
      resolveCitations: request.resolveCitations ?? resolveLibraryCitations,
    };
  });
}

function textArray(values: readonly string[]): SQL {
  return values.length === 0
    ? sql`array[]::text[]`
    : sql`array[${sql.join(
        values.map((value) => sql`${value}`),
        sql`, `,
      )}]::text[]`;
}

function uuidArray(values: readonly string[]): SQL {
  return values.length === 0
    ? sql`array[]::uuid[]`
    : sql`array[${sql.join(
        values.map((value) => sql`${value}`),
        sql`, `,
      )}]::uuid[]`;
}

function nullableTextArray(values: readonly string[] | null): SQL {
  return values === null ? sql`null::text[]` : textArray(values);
}

function nullableText(value: string | null): SQL {
  return value === null ? sql`null::text` : sql`${value}::text`;
}

function clauseTsQuery(query: string): SQL {
  return sql`websearch_to_tsquery('english', ${query})`;
}

function tsQuery(ctx: LibrarySliceContext): SQL {
  return clauseTsQuery(ctx.query);
}

function normalizedText(expr: SQL): SQL {
  return sql`(' ' || trim(regexp_replace(lower(coalesce(${expr}, '')), '[^[:alnum:]]+', ' ', 'g')) || ' ')`;
}

function phraseFound(fields: readonly SQL[], phrase: string): SQL {
  const needle = normalizedText(sql`${phrase}::text`);
  return sql`(${sql.join(
    fields.map((field) => sql`strpos(${normalizedText(field)}, ${needle}) > 0`),
    sql` or `,
  )})`;
}

function allPhrasesInFields(
  phrases: readonly string[],
  fields: readonly SQL[],
): SQL {
  if (phrases.length === 0 || fields.length === 0) return sql`true`;
  return sql`(${sql.join(
    phrases.map((phrase) => phraseFound(fields, phrase)),
    sql` and `,
  )})`;
}

function eligibleDocumentsSet(
  readingStatuses: readonly string[] | null,
  brainStatuses: readonly string[] | null,
): SQL {
  return sql`private.library_eligible_document_ids(${nullableTextArray(readingStatuses)}, ${nullableTextArray(brainStatuses)})`;
}

function eligibleHighlightsSet(
  readingStatuses: readonly string[] | null,
  brainStatuses: readonly string[] | null,
  highlightOrigin: string | null,
  highlightProvenance: string | null,
): SQL {
  return sql`private.library_eligible_highlights(${nullableTextArray(readingStatuses)}, ${nullableTextArray(brainStatuses)}, ${nullableText(highlightOrigin)}, ${nullableText(highlightProvenance)})`;
}

function highlightChunkFields(ctx: LibrarySliceContext): readonly SQL[] {
  return ctx.isAgent
    ? [sql`eh.highlight_text`, sql`eh.highlight_note`]
    : [sql`h.text`, sql`h.note`];
}

function highlightChunkTsvExpr(ctx: LibrarySliceContext): SQL {
  const [textField, noteField] = highlightChunkFields(ctx);
  return sql`(setweight(to_tsvector('english', left(coalesce(${textField}, ''), 65536)), 'B') || setweight(to_tsvector('english', left(coalesce(${noteField}, ''), 32768)), 'B'))`;
}

function tsvMatchesClause(tsv: SQL, clause: LibraryPhraseClause): SQL {
  const origQ =
    clause.phrases.length > 0
      ? clauseTsQuery(relaxPositivePhrases(clause.query))
      : clauseTsQuery(clause.query);
  if (!clause.negatedTerms.some((neg) => neg.phrase !== null)) {
    return sql`${tsv} @@ ${origQ}`;
  }
  const relaxedQ = clauseTsQuery(relaxClauseForTsv(clause));
  return sql`(numnode(${origQ}) > 0 and (numnode(${relaxedQ}) = 0 or ${tsv} @@ ${relaxedQ}))`;
}

function windowTextAt(expr: SQL, posCol: SQL): SQL {
  const raw = sql`substr(${expr}, ${posCol}, ${NOTE_WINDOW_CHARS})`;
  const trimLeft = sql`(case
    when ${posCol} > 1 and substr(${expr}, ${posCol} - 1, 1) ~ ${NOTE_TOKEN_EDGE_CHAR}
    then regexp_replace(${raw}, ${NOTE_TOKEN_LEADING_RE}, '')
    else ${raw}
  end)`;
  return sql`(case
    when ${posCol} + ${NOTE_WINDOW_CHARS} <= char_length(${expr})
      and substr(${expr}, ${posCol} + ${NOTE_WINDOW_CHARS}, 1) ~ ${NOTE_TOKEN_EDGE_CHAR}
    then regexp_replace(${trimLeft}, ${NOTE_TOKEN_TRAILING_RE}, '')
    else ${trimLeft}
  end)`;
}

function longNoteWindowText(posCol: SQL): SQL {
  return windowTextAt(sql`n.body_markdown`, posCol);
}

function textMatchesTsQuerySafe(expr: SQL, termQ: SQL): SQL {
  const textExpr = sql`coalesce(${expr}, '')`;
  return sql`(case
    when char_length(${textExpr}) <= ${NOTE_WINDOW_CHARS}
    then to_tsvector('english', ${textExpr}) @@ ${termQ}
    else exists (
      select 1
      from generate_series(1, char_length(${textExpr}), ${NOTE_WINDOW_STEP}) as seg(pos)
      where to_tsvector('english', ${windowTextAt(textExpr, sql`seg.pos`)}) @@ ${termQ}
    )
  end)`;
}

function fieldsMatchTsQuerySafe(fields: readonly SQL[], termQ: SQL): SQL {
  return sql`(${sql.join(
    fields.map((field) => textMatchesTsQuerySafe(field, termQ)),
    sql` or `,
  )})`;
}

function longNoteTitleSlugTsv(): SQL {
  return sql`(setweight(to_tsvector('english', coalesce(n.title, '')), 'A') || setweight(to_tsvector('english', coalesce(n.slug, '')), 'B'))`;
}

function longNoteMatchesTsQuery(termQ: SQL): SQL {
  return sql`(${longNoteTitleSlugTsv()} @@ ${termQ} or exists (
    select 1
    from generate_series(1, char_length(n.body_markdown), ${NOTE_WINDOW_STEP}) as seg(pos)
    where to_tsvector('english', ${longNoteWindowText(sql`seg.pos`)}) @@ ${termQ}
  ))`;
}

function noteMatchesTsQuery(termQ: SQL): SQL {
  return sql`(case
    when char_length(n.body_markdown) <= ${NOTE_PREFIX_CHARS}
    then n.search_tsv @@ ${termQ}
    else ${longNoteMatchesTsQuery(termQ)}
  end)`;
}

function verifyClausePredicatesWithNegation(
  ctx: LibrarySliceContext,
  hasCrossNegation: boolean,
  forSingle: (clause: LibraryPhraseClause) => SQL,
  forClause: (clause: LibraryPhraseClause) => SQL,
): SQL {
  const clauses = ctx.phraseClauses ?? extractQueryPhraseClauses(ctx.query);
  const needsCheck = clauses.some(
    (clause) =>
      clause.phrases.length > 0 ||
      (hasCrossNegation && clause.negatedTerms.length > 0),
  );
  if (!needsCheck) return sql`true`;
  if (clauses.length === 1) {
    const only = clauses[0];
    return only === undefined ? sql`true` : forSingle(only);
  }
  return sql`(${sql.join(clauses.map(forClause), sql` or `)})`;
}

function documentStatus(ctx: LibrarySliceContext): SQL {
  const brain =
    ctx.brainStatuses === null
      ? sql`true`
      : sql`d.brain_status = any(${textArray(ctx.brainStatuses)})`;
  return sql`d.deleted_at is null and d.reading_status = any(${textArray(ctx.readingStatuses)}) and ${brain}`;
}

function inRequestedProjectsColumn(
  ctx: LibrarySliceContext,
  column: "document_id" | "highlight_id" | "note_id",
  valueExpr: SQL,
): SQL {
  if (ctx.projectIds === null) return sql`true`;
  const piCol =
    column === "document_id"
      ? sql`pi.document_id`
      : column === "highlight_id"
        ? sql`pi.highlight_id`
        : sql`pi.note_id`;
  return sql`coalesce(
    ${valueExpr} in (
      select ${piCol}
      from public.project_items pi
      where pi.space_id = ${ctx.spaceId}::uuid
        and pi.deleted_at is null
        and pi.project_id = any(${uuidArray(ctx.projectIds)})
        and ${piCol} is not null
    ),
    false
  )`;
}

function inRequestedProjectsHighlight(
  ctx: LibrarySliceContext,
  highlightIdExpr: SQL,
  documentIdExpr: SQL,
): SQL {
  if (ctx.projectIds === null) return sql`true`;
  return sql`(${inRequestedProjectsColumn(ctx, "highlight_id", highlightIdExpr)}
    or (${documentIdExpr} is not null and ${inRequestedProjectsColumn(ctx, "document_id", documentIdExpr)}))`;
}

function ownerHighlightVectorEligibility(ctx: LibrarySliceContext): SQL {
  const origin =
    ctx.highlightOrigin === null
      ? sql`true`
      : ctx.highlightOrigin === "document"
        ? sql`h.document_id is not null`
        : sql`h.document_id is null`;
  const provenance =
    ctx.highlightProvenance === null
      ? sql`true`
      : sql`h.provenance = ${ctx.highlightProvenance}`;
  const parentFilter = ctx.scopes.has("documents:read")
    ? documentStatus(ctx)
    : sql`d.deleted_at is null`;
  const parentDocFilter =
    ctx.documentId !== undefined && ctx.documentId !== null
      ? sql`and d.id = ${ctx.documentId}::uuid`
      : sql``;
  return sql`h.deleted_at is null
    and (h.document_id is null or coalesce(h.document_id in (
      select d.id
      from public.documents d
      where d.space_id = ${ctx.spaceId}::uuid
        ${parentDocFilter}
        and ${parentFilter}
    ), false))
    and ${origin}
    and ${provenance}`;
}

function highlightRowEligibility(
  ctx: LibrarySliceContext,
  highlightId: SQL,
): SQL {
  if (ctx.isAgent) {
    return sql`coalesce(${highlightId} in (select eh.highlight_id from ${eligibleHighlightsSet(ctx.readingStatuses, ctx.brainStatuses, ctx.highlightOrigin, ctx.highlightProvenance)} eh), false)`;
  }
  const origin =
    ctx.highlightOrigin === null
      ? sql`true`
      : ctx.highlightOrigin === "document"
        ? sql`h.document_id is not null`
        : sql`h.document_id is null`;
  const provenance =
    ctx.highlightProvenance === null
      ? sql`true`
      : sql`h.provenance = ${ctx.highlightProvenance}`;
  const parentEligible = ctx.scopes.has("documents:read")
    ? sql`(h.document_id is null or (d.id is not null and ${documentStatus(ctx)}))`
    : sql`(h.document_id is null or (d.id is not null and d.deleted_at is null))`;
  return sql`h.deleted_at is null
    and ${parentEligible}
    and ${origin} and ${provenance}`;
}

const HIGHLIGHT_PARENT_JOIN = sql`left join public.documents d on d.space_id = h.space_id and d.id = h.document_id`;

function canReadParentTitles(ctx: LibrarySliceContext): boolean {
  return ctx.scopes.has("documents:read");
}

function highlightRowsFrom(ctx: LibrarySliceContext): SQL {
  return !ctx.isAgent || canReadParentTitles(ctx)
    ? sql`public.highlights h ${HIGHLIGHT_PARENT_JOIN}`
    : sql`public.highlights h`;
}

function documentBodyFrom(): SQL {
  return sql`public.chunks c`;
}

function documentBodyWhere(ctx: LibrarySliceContext): SQL {
  const eligible = ctx.isAgent
    ? sql`coalesce(c.document_id in (select ed.document_id from ${eligibleDocumentsSet(ctx.readingStatuses, ctx.brainStatuses)} as ed(document_id)), false)`
    : sql`coalesce(c.document_id in (select d.id from public.documents d where d.space_id = ${ctx.spaceId}::uuid and ${documentStatus(ctx)}), false)`;
  return sql`c.space_id = ${ctx.spaceId}::uuid
    and c.document_id is not null and c.highlight_id is null and c.note_id is null
    and c.deleted_at is null
    and ${eligible}
    and coalesce(c.document_id in (
      select ds.document_id from public.document_snapshots ds
      where ds.space_id = ${ctx.spaceId}::uuid and ds.deleted_at is null
    ), false)
    and ${inRequestedProjectsColumn(ctx, "document_id", sql`c.document_id`)}`;
}

function documentTitleWhere(ctx: LibrarySliceContext): SQL {
  return sql`d.space_id = ${ctx.spaceId}::uuid
    and ${documentStatus(ctx)}
    and ${inRequestedProjectsColumn(ctx, "document_id", sql`d.id`)}`;
}

function highlightRowWhere(ctx: LibrarySliceContext): SQL {
  const highlightFilter =
    ctx.highlightId !== undefined && ctx.highlightId !== null
      ? sql`and h.id = ${ctx.highlightId}::uuid`
      : sql``;
  const documentFilter =
    ctx.documentId !== undefined && ctx.documentId !== null
      ? sql`and h.document_id = ${ctx.documentId}::uuid`
      : sql``;
  return sql`h.space_id = ${ctx.spaceId}::uuid
    and h.deleted_at is null
    ${highlightFilter}
    ${documentFilter}
    and ${highlightRowEligibility(ctx, sql`h.id`)}
    and ${inRequestedProjectsHighlight(ctx, sql`h.id`, sql`h.document_id`)}`;
}

function highlightChunkFtsFrom(ctx: LibrarySliceContext): SQL {
  if (!ctx.isAgent) {
    return sql`public.chunks c join public.highlights h on h.space_id = c.space_id and h.id = c.highlight_id ${HIGHLIGHT_PARENT_JOIN} cross join lateral (select ${highlightChunkTsvExpr(ctx)} as tsv offset 0) ct`;
  }
  return sql`public.chunks c join ${eligibleHighlightsSet(ctx.readingStatuses, ctx.brainStatuses, ctx.highlightOrigin, ctx.highlightProvenance)} eh on eh.highlight_id = c.highlight_id cross join lateral (select ${highlightChunkTsvExpr(ctx)} as tsv offset 0) ct`;
}

function highlightChunkWhere(
  ctx: LibrarySliceContext,
  skipEligibility = false,
): SQL {
  const readsHighlightRow = !ctx.isAgent || ctx.plan.highlight === "highlights";
  const eligibility = skipEligibility
    ? sql`true`
    : readsHighlightRow
      ? highlightRowEligibility(ctx, sql`h.id`)
      : highlightRowEligibility(ctx, sql`c.highlight_id`);
  const highlightFilter =
    ctx.highlightId !== undefined && ctx.highlightId !== null
      ? sql`and c.highlight_id = ${ctx.highlightId}::uuid`
      : sql``;
  const documentFilter =
    ctx.documentId !== undefined && ctx.documentId !== null
      ? sql`and c.document_id = ${ctx.documentId}::uuid`
      : sql``;
  return sql`c.space_id = ${ctx.spaceId}::uuid
    and c.highlight_id is not null
    and c.deleted_at is null
    ${highlightFilter}
    ${documentFilter}
    and ${eligibility}
    and ${inRequestedProjectsHighlight(ctx, sql`c.highlight_id`, sql`c.document_id`)}`;
}

function noteWhere(ctx: LibrarySliceContext): SQL {
  return sql`n.space_id = ${ctx.spaceId}::uuid
    and n.deleted_at is null
    and ${inRequestedProjectsColumn(ctx, "note_id", sql`n.id`)}`;
}

export function ftsBranches(ctx: LibrarySliceContext): readonly SQL[] {
  const q = tsQuery(ctx);
  const branches: SQL[] = [];
  if (ctx.plan.docTitle) {
    const clauses = ctx.phraseClauses ?? extractQueryPhraseClauses(ctx.query);
    const titleFields = [sql`d.title`, sql`d.author`];
    const hasNegatedPhrase = clauses.some((clause) =>
      clause.negatedTerms.some((neg) => neg.phrase !== null),
    );
    const titlePrefilter = !hasNegatedPhrase
      ? sql`d.title_tsv @@ ${q}`
      : sql`(${sql.join(
          clauses.map((clause) => tsvMatchesClause(sql`d.title_tsv`, clause)),
          sql` or `,
        )})`;
    const titleNegForClause = (clause: LibraryPhraseClause) =>
      clause.negatedTerms.some((neg) => neg.phrase !== null)
        ? docTitleNegation(clause.negatedTerms)
        : sql`true`;
    const bodyNegForClause = (clause: LibraryPhraseClause) =>
      ctx.plan.docBody && clause.negatedTerms.length > 0
        ? docBodyNegation(ctx, clause.negatedTerms, sql`d.id`)
        : sql`true`;
    branches.push(sql`
      select 'doc_title'::text as branch, 'document'::text as kind, d.id as id,
        ts_rank_cd(d.title_tsv, ${q})::float8 as score,
        array['title']::text[] as matched, null::uuid as chunk_id
      from public.documents d
      where ${documentTitleWhere(ctx)}
        and ${titlePrefilter}
        and ${verifyClausePredicatesWithNegation(
          ctx,
          ctx.plan.docBody || hasNegatedPhrase,
          (clause) =>
            sql`(${allPhrasesInFields(clause.phrases, titleFields)} and ${titleNegForClause(clause)} and ${bodyNegForClause(clause)})`,
          (clause) =>
            sql`(${tsvMatchesClause(sql`d.title_tsv`, clause)} and ${allPhrasesInFields(clause.phrases, titleFields)} and ${titleNegForClause(clause)} and ${bodyNegForClause(clause)})`,
        )}`);
  }
  if (ctx.plan.docBody) {
    const latestSnapshot = sql`(
      select ds.markdown_content from public.document_snapshots ds
      where ds.space_id = ${ctx.spaceId}::uuid and ds.document_id = c.document_id and ds.deleted_at is null
      order by ds.captured_at desc, ds.id desc
      limit 1
    )`;
    const clauses = ctx.phraseClauses ?? extractQueryPhraseClauses(ctx.query);
    const singleClause = clauses.length === 1 ? clauses[0] : undefined;
    const isSimpleSingleTerm =
      singleClause !== undefined &&
      singleClause.phrases.length === 0 &&
      singleClause.positiveUnquotedTerms.length <= 1 &&
      singleClause.negatedTerms.length === 0;
    const allScanTerms = Array.from(
      new Set(clauses.flatMap((clause) => clause.positiveScanTerms)),
    );
    if (isSimpleSingleTerm || allScanTerms.length === 0) {
      branches.push(sql`
        select 'doc_body'::text as branch, 'document'::text as kind, c.document_id as id,
          max(ts_rank_cd(c.tsv, ${q}))::float8 as score,
          array['body']::text[] as matched,
          (array_agg(c.id order by ts_rank_cd(c.tsv, ${q}) desc, c.id asc))[1] as chunk_id
        from ${documentBodyFrom()}
        where ${documentBodyWhere(ctx)}
          and c.tsv @@ ${q}
        group by c.document_id`);
    } else {
      const anyTermQ = clauseTsQuery(allScanTerms.join(" OR "));
      const emptyPositiveNegatedClause = clauses.flatMap((clause) => {
        if (clause.negatedTerms.length === 0) return [];
        if (clause.positiveScanTerms.length === 0) return [sql`true`];
        const posQ = clauseTsQuery(clause.positiveScanTerms.join(" "));
        return [sql`numnode(${posQ}) = 0`];
      });
      const whereMatch =
        emptyPositiveNegatedClause.length > 0
          ? sql`(((${sql.join(emptyPositiveNegatedClause, sql` or `)}) and c.tsv @@ ${q}) or c.tsv @@ ${anyTermQ})`
          : sql`c.tsv @@ ${anyTermQ}`;
      const chunkScore = sql`greatest(ts_rank_cd(c.tsv, ${q}), ts_rank_cd(c.tsv, ${anyTermQ}) * 0.5)`;
      const havingClauses = clauses.map((clause) => {
        const clauseQ =
          clause.phrases.length > 0
            ? clauseTsQuery(relaxPositivePhrases(clause.query))
            : clauseTsQuery(clause.query);
        const checks: SQL[] = [sql`numnode(${clauseQ}) > 0`];
        for (const term of clause.positiveUnquotedTerms) {
          const termQ = clauseTsQuery(term);
          checks.push(
            sql`(numnode(${termQ}) = 0 or bool_or(c.tsv @@ ${termQ}))`,
          );
        }
        if (clause.phrases.length > 0) {
          checks.push(allPhrasesInFields(clause.phrases, [latestSnapshot]));
          if (clause.positiveScanTerms.length > 0) {
            const scanQ = clauseTsQuery(clause.positiveScanTerms.join(" OR "));
            checks.push(sql`bool_or(c.tsv @@ ${scanQ})`);
          }
        }
        if (clause.negatedTerms.length > 0) {
          checks.push(
            docBodyNegation(ctx, clause.negatedTerms, sql`c.document_id`),
          );
          if (ctx.plan.docTitle) {
            checks.push(
              docNotExcludedByTitle(
                ctx.spaceId,
                clause.negatedTerms,
                sql`c.document_id`,
              ),
            );
          }
        }
        return checks.length === 0
          ? sql`false`
          : sql`(${sql.join(checks, sql` and `)})`;
      });
      const havingPredicate =
        havingClauses.length === 0
          ? sql`true`
          : sql`(${sql.join(havingClauses, sql` or `)})`;
      branches.push(sql`
        select 'doc_body'::text as branch, 'document'::text as kind, c.document_id as id,
          max(${chunkScore})::float8 as score,
          array['body']::text[] as matched,
          (array_agg(c.id order by ${chunkScore} desc, c.id asc))[1] as chunk_id
        from ${documentBodyFrom()}
        where ${documentBodyWhere(ctx)}
          and ${whereMatch}
        group by c.document_id
        having ${havingPredicate}`);
    }
  }
  if (ctx.plan.highlight === "highlights") {
    const parentTitle = canReadParentTitles(ctx);
    const clauses = ctx.phraseClauses ?? extractQueryPhraseClauses(ctx.query);
    const hlQ =
      ctx.phrases.length > 0
        ? clauseTsQuery(relaxPositivePhrases(ctx.query))
        : q;
    const hasNegatedPhrase = clauses.some((clause) =>
      clause.negatedTerms.some((neg) => neg.phrase !== null),
    );
    const parentTitleMatchClause = (clause: LibraryPhraseClause) =>
      parentTitle
        ? sql`(d.id is not null and d.deleted_at is null and ${tsvMatchesClause(sql`d.title_tsv`, clause)})`
        : sql`false`;
    const ownTsvPrefilter = !hasNegatedPhrase
      ? sql`h.search_tsv @@ ${hlQ}`
      : sql`(${sql.join(
          clauses.map((clause) => tsvMatchesClause(sql`h.search_tsv`, clause)),
          sql` or `,
        )})`;
    const titlePrefilter = !parentTitle
      ? sql`false`
      : !hasNegatedPhrase
        ? sql`(d.id is not null and d.deleted_at is null and d.title_tsv @@ ${hlQ})`
        : sql`(${sql.join(clauses.map(parentTitleMatchClause), sql` or `)})`;
    const hlOwnFields = [
      sql`h.text`,
      sql`h.note`,
      sql`h.chapter`,
      sql`h.attributed_work`,
      sql`h.attributed_to`,
    ];
    const parentTitleFields = [sql`d.title`, sql`d.author`];
    const parentTitleSliceForClause = (clause: LibraryPhraseClause): SQL =>
      !parentTitle
        ? sql`false`
        : sql`(${parentTitleMatchClause(clause)} and ${allPhrasesInFields(clause.phrases, parentTitleFields)})`;
    const hlNegForClause = (clause: LibraryPhraseClause): SQL => {
      if (clause.negatedTerms.length === 0) return sql`true`;
      const ownNeg = negatedChecks(clause.negatedTerms, (neg) => {
        const negQ = clauseTsQuery(neg.query);
        if (neg.phrase !== null) {
          return sql`(not ${phraseFound(hlOwnFields, neg.phrase)} and (numnode(${negQ}) = 0 or not ${fieldsMatchTsQuerySafe(hlOwnFields, negQ)}))`;
        }
        return sql`(numnode(${negQ}) = 0 or not (h.search_tsv @@ ${negQ}))`;
      });
      if (!parentTitle) return ownNeg;
      return sql`(${ownNeg} and (d.id is null or d.deleted_at is not null or ${docTitleNegation(clause.negatedTerms)}))`;
    };
    const ownSliceMatch =
      !hasNegatedPhrase && ctx.phrases.length === 0
        ? sql`(h.search_tsv @@ ${hlQ})`
        : clauses.length === 1 && clauses[0] !== undefined
          ? sql`(${tsvMatchesClause(sql`h.search_tsv`, clauses[0])} and ${allPhrasesInFields(clauses[0].phrases, hlOwnFields)})`
          : sql`(${sql.join(
              clauses.map(
                (clause) =>
                  sql`(${tsvMatchesClause(sql`h.search_tsv`, clause)} and ${allPhrasesInFields(clause.phrases, hlOwnFields)} and ${hlNegForClause(clause)})`,
              ),
              sql` or `,
            )})`;
    const titleSliceMatch = !parentTitle
      ? sql`false`
      : !hasNegatedPhrase && ctx.phrases.length === 0
        ? titlePrefilter
        : clauses.length === 1 && clauses[0] !== undefined
          ? parentTitleSliceForClause(clauses[0])
          : sql`(${sql.join(
              clauses.map(
                (clause) =>
                  sql`(${parentTitleSliceForClause(clause)} and ${hlNegForClause(clause)})`,
              ),
              sql` or `,
            )})`;
    const titleScore = parentTitle
      ? sql`case when ${titleSliceMatch} then ts_rank_cd(d.title_tsv, ${hlQ}) end`
      : sql`null::real`;
    branches.push(sql`
      select 'highlight'::text as branch, 'highlight'::text as kind, h.id as id,
        greatest(
          case when ${ownSliceMatch} then ts_rank_cd(h.search_tsv, ${hlQ}) end,
          ${titleScore}
        )::float8 as score,
        array_remove(array[
          case when ${ownSliceMatch} then 'highlight' end,
          case when ${titleSliceMatch} then 'title' end
        ], null)::text[] as matched,
        null::uuid as chunk_id
      from ${highlightRowsFrom(ctx)}
      where ${highlightRowWhere(ctx)}
        and (${ownTsvPrefilter} or ${titlePrefilter})
        and ${verifyClausePredicatesWithNegation(
          ctx,
          parentTitle || hasNegatedPhrase,
          (clause) =>
            sql`((${ownSliceMatch} or ${titleSliceMatch}) and ${hlNegForClause(clause)})`,
          (clause) =>
            sql`(((${tsvMatchesClause(sql`h.search_tsv`, clause)} and ${allPhrasesInFields(clause.phrases, hlOwnFields)}) or ${parentTitleSliceForClause(clause)}) and ${hlNegForClause(clause)})`,
        )}`);
  }
  if (ctx.plan.highlight === "chunks") {
    const clauses = ctx.phraseClauses ?? extractQueryPhraseClauses(ctx.query);
    const hlQ =
      ctx.phrases.length > 0
        ? clauseTsQuery(relaxPositivePhrases(ctx.query))
        : q;
    const chunkFields = highlightChunkFields(ctx);
    const chunkTsv = sql`ct.tsv`;
    const chunkPrefilter =
      clauses.length === 0
        ? sql`c.tsv @@ ${hlQ}`
        : sql`(${sql.join(
            clauses.map((clause) => {
              if (clause.positiveScanTerms.length === 0) {
                return clause.negatedTerms.length > 0 ? sql`true` : sql`false`;
              }
              const posQ = clauseTsQuery(clause.positiveScanTerms.join(" "));
              return clause.negatedTerms.length > 0
                ? sql`(numnode(${posQ}) = 0 or c.tsv @@ ${posQ})`
                : sql`c.tsv @@ ${posQ}`;
            }),
            sql` or `,
          )})`;
    const chunkNegForClause = (clause: LibraryPhraseClause): SQL => {
      if (clause.negatedTerms.length === 0) return sql`true`;
      return negatedChecks(clause.negatedTerms, (neg) => {
        const negQ = clauseTsQuery(neg.query);
        if (neg.phrase !== null) {
          return sql`(not ${phraseFound(chunkFields, neg.phrase)} and (numnode(${negQ}) = 0 or not ${fieldsMatchTsQuerySafe(chunkFields, negQ)}))`;
        }
        return sql`(numnode(${negQ}) = 0 or not ${fieldsMatchTsQuerySafe(chunkFields, negQ)})`;
      });
    };
    const chunkMatch =
      clauses.length === 0
        ? sql`${chunkTsv} @@ ${hlQ}`
        : sql`(${sql.join(
            clauses.map(
              (clause) =>
                sql`(${tsvMatchesClause(chunkTsv, clause)} and ${allPhrasesInFields(clause.phrases, chunkFields)} and ${chunkNegForClause(clause)})`,
            ),
            sql` or `,
          )})`;
    branches.push(sql`
      select 'highlight'::text as branch, 'highlight'::text as kind, c.highlight_id as id,
        max(ts_rank_cd(${chunkTsv}, ${hlQ}))::float8 as score,
        array['highlight']::text[] as matched,
        (array_agg(c.id order by ts_rank_cd(c.tsv, ${hlQ}) desc, c.id asc))[1] as chunk_id
      from ${highlightChunkFtsFrom(ctx)}
      where ${highlightChunkWhere(ctx, ctx.isAgent)}
        and ${chunkPrefilter}
        and ${chunkMatch}
      group by c.highlight_id`);
  }
  if (ctx.plan.note) {
    const noteFields = [sql`n.title`, sql`n.slug`, sql`n.body_markdown`];
    const noteQ =
      ctx.phrases.length > 0
        ? clauseTsQuery(relaxPositivePhrases(ctx.query))
        : q;
    const clauses = ctx.phraseClauses ?? extractQueryPhraseClauses(ctx.query);
    const allScanTerms = Array.from(
      new Set(clauses.flatMap((clause) => clause.positiveScanTerms)),
    );
    const anyNoteTermQ =
      allScanTerms.length > 0
        ? clauseTsQuery(allScanTerms.join(" OR "))
        : noteQ;
    const shortNoteNegForClause = (clause: LibraryPhraseClause): SQL =>
      negatedChecks(
        clause.negatedTerms.filter((neg) => neg.phrase !== null),
        (neg) => {
          if (neg.phrase === null) return sql`true`;
          const negQ = clauseTsQuery(neg.query);
          return sql`(not ${phraseFound(noteFields, neg.phrase)} and (numnode(${negQ}) = 0 or not ${fieldsMatchTsQuerySafe(noteFields, negQ)}))`;
        },
      );
    const hasNegatedPhrase = clauses.some((clause) =>
      clause.negatedTerms.some((neg) => neg.phrase !== null),
    );
    const longClausePredicates = clauses.map((clause) => {
      const clauseQ =
        clause.phrases.length > 0
          ? clauseTsQuery(relaxPositivePhrases(clause.query))
          : clauseTsQuery(clause.query);
      const checks: SQL[] = [sql`numnode(${clauseQ}) > 0`];
      for (const term of clause.positiveUnquotedTerms) {
        const termQ = clauseTsQuery(term);
        checks.push(
          sql`(numnode(${termQ}) = 0 or ${longNoteMatchesTsQuery(termQ)})`,
        );
      }
      if (clause.phrases.length > 0) {
        checks.push(allPhrasesInFields(clause.phrases, noteFields));
        if (clause.positiveScanTerms.length > 0) {
          const scanQ = clauseTsQuery(clause.positiveScanTerms.join(" OR "));
          checks.push(longNoteMatchesTsQuery(scanQ));
        }
      }
      for (const neg of clause.negatedTerms) {
        const negQ = clauseTsQuery(neg.query);
        if (neg.phrase !== null) {
          checks.push(
            sql`(not ${phraseFound(noteFields, neg.phrase)} and (numnode(${negQ}) = 0 or not ${fieldsMatchTsQuerySafe(noteFields, negQ)}))`,
          );
        } else {
          checks.push(
            sql`(numnode(${negQ}) = 0 or not ${longNoteMatchesTsQuery(negQ)})`,
          );
        }
      }
      return sql`(${sql.join(checks, sql` and `)})`;
    });
    const longNoteMatch =
      longClausePredicates.length === 0
        ? longNoteMatchesTsQuery(noteQ)
        : sql`(${sql.join(longClausePredicates, sql` or `)})`;
    const shortNotePrefilter = !hasNegatedPhrase
      ? sql`n.search_tsv @@ ${noteQ}`
      : sql`(${sql.join(
          clauses.map((clause) => tsvMatchesClause(sql`n.search_tsv`, clause)),
          sql` or `,
        )})`;
    const shortNoteMatch = sql`(
      ${shortNotePrefilter}
      and ${verifyClausePredicatesWithNegation(
        ctx,
        hasNegatedPhrase,
        (clause) =>
          sql`(${allPhrasesInFields(clause.phrases, noteFields)} and ${shortNoteNegForClause(clause)})`,
        (clause) =>
          sql`(${tsvMatchesClause(sql`n.search_tsv`, clause)} and ${allPhrasesInFields(clause.phrases, noteFields)} and ${shortNoteNegForClause(clause)})`,
      )}
    )`;
    const longNoteScore = sql`greatest(
      ts_rank_cd(${longNoteTitleSlugTsv()}, ${noteQ}),
      ts_rank_cd(${longNoteTitleSlugTsv()}, ${anyNoteTermQ}) * 0.5,
      coalesce((
        select max(
          greatest(
            ts_rank_cd(to_tsvector('english', ${longNoteWindowText(sql`seg.pos`)}), ${noteQ}),
            ts_rank_cd(to_tsvector('english', ${longNoteWindowText(sql`seg.pos`)}), ${anyNoteTermQ}) * 0.5
          )
        )
        from generate_series(1, char_length(n.body_markdown), ${NOTE_WINDOW_STEP}) as seg(pos)
      ), 0::real)
    )`;
    branches.push(sql`
      select 'note'::text as branch, 'note'::text as kind, n.id as id,
        (case when char_length(n.body_markdown) <= ${NOTE_PREFIX_CHARS}
          then ts_rank_cd(n.search_tsv, ${noteQ})
          else ${longNoteScore}
        end)::float8 as score,
        array['note']::text[] as matched, null::uuid as chunk_id
      from public.notes n
      where ${noteWhere(ctx)}
        and (
          (char_length(n.body_markdown) <= ${NOTE_PREFIX_CHARS} and ${shortNoteMatch})
          or (char_length(n.body_markdown) > ${NOTE_PREFIX_CHARS} and ${longNoteMatch})
        )`);
  }
  return branches;
}

function latestSnapshotSql(spaceId: string, documentIdExpr: SQL): SQL {
  return sql`(
    select ds.markdown_content from public.document_snapshots ds
    where ds.space_id = ${spaceId}::uuid and ds.document_id = ${documentIdExpr} and ds.deleted_at is null
    order by ds.captured_at desc, ds.id desc
    limit 1
  )`;
}

function negatedChecks(
  terms: readonly LibraryNegatedTerm[],
  checkTerm: (term: LibraryNegatedTerm) => SQL,
): SQL {
  if (terms.length === 0) return sql`true`;
  return sql`(${sql.join(terms.map(checkTerm), sql` and `)})`;
}

function docTitleNegation(terms: readonly LibraryNegatedTerm[]): SQL {
  return negatedChecks(terms, (neg) => {
    const negQ = clauseTsQuery(neg.query);
    if (neg.phrase !== null) {
      return sql`(not ${phraseFound([sql`d.title`, sql`d.author`], neg.phrase)} and (numnode(${negQ}) = 0 or not ${fieldsMatchTsQuerySafe([sql`d.title`, sql`d.author`], negQ)}))`;
    }
    return sql`(numnode(${negQ}) = 0 or not (d.title_tsv @@ ${negQ}))`;
  });
}

function docTitleMatchesAnyNegated(terms: readonly LibraryNegatedTerm[]): SQL {
  if (terms.length === 0) return sql`false`;
  return sql`(${sql.join(
    terms.map((neg) => {
      const negQ = clauseTsQuery(neg.query);
      if (neg.phrase !== null) {
        return sql`(${phraseFound([sql`dt.title`, sql`dt.author`], neg.phrase)} or (numnode(${negQ}) > 0 and ${fieldsMatchTsQuerySafe([sql`dt.title`, sql`dt.author`], negQ)}))`;
      }
      return sql`(numnode(${negQ}) > 0 and dt.title_tsv @@ ${negQ})`;
    }),
    sql` or `,
  )})`;
}

function docNotExcludedByTitle(
  spaceId: string,
  terms: readonly LibraryNegatedTerm[],
  documentIdExpr: SQL,
): SQL {
  if (terms.length === 0) return sql`true`;
  return sql`not coalesce(${documentIdExpr} in (
    select dt.id from public.documents dt
    where dt.space_id = ${spaceId}::uuid
      and dt.deleted_at is null
      and ${docTitleMatchesAnyNegated(terms)}
  ), false)`;
}

function docBodyNegation(
  ctx: LibrarySliceContext,
  terms: readonly LibraryNegatedTerm[],
  documentIdExpr: SQL,
): SQL {
  const latestSnapshot = latestSnapshotSql(ctx.spaceId, documentIdExpr);
  return negatedChecks(terms, (neg) => {
    const negQ = clauseTsQuery(neg.query);
    const notInChunks = sql`(numnode(${negQ}) = 0 or not coalesce(${documentIdExpr} in (
      select cn.document_id from public.chunks cn
      where cn.space_id = ${ctx.spaceId}::uuid
        and cn.document_id is not null
        and cn.highlight_id is null
        and cn.note_id is null
        and cn.deleted_at is null
        and cn.tsv @@ ${negQ}
    ), false))`;
    if (neg.phrase !== null) {
      return sql`(not ${phraseFound([latestSnapshot], neg.phrase)} and ${notInChunks})`;
    }
    return notInChunks;
  });
}

function noteNegation(terms: readonly LibraryNegatedTerm[]): SQL {
  const noteFields = [sql`n.title`, sql`n.slug`, sql`n.body_markdown`];
  return negatedChecks(terms, (neg) => {
    const negQ = clauseTsQuery(neg.query);
    if (neg.phrase !== null) {
      return sql`(not ${phraseFound(noteFields, neg.phrase)} and (numnode(${negQ}) = 0 or not ${fieldsMatchTsQuerySafe(noteFields, negQ)}))`;
    }
    return sql`(numnode(${negQ}) = 0 or not ${noteMatchesTsQuery(negQ)})`;
  });
}

function highlightNegation(
  ctx: LibrarySliceContext,
  terms: readonly LibraryNegatedTerm[],
): SQL {
  if (terms.length === 0) return sql`true`;
  if (ctx.plan.highlight === "chunks") {
    const chunkFields = highlightChunkFields(ctx);
    return negatedChecks(terms, (neg) => {
      const negQ = clauseTsQuery(neg.query);
      if (neg.phrase !== null) {
        return sql`(not ${phraseFound(chunkFields, neg.phrase)} and (numnode(${negQ}) = 0 or not ${fieldsMatchTsQuerySafe(chunkFields, negQ)}))`;
      }
      return sql`(numnode(${negQ}) = 0 or not ${fieldsMatchTsQuerySafe(chunkFields, negQ)})`;
    });
  }
  const hlFields = [
    sql`h.text`,
    sql`h.note`,
    sql`h.chapter`,
    sql`h.attributed_work`,
    sql`h.attributed_to`,
  ];
  const ownCheck = negatedChecks(terms, (neg) => {
    const negQ = clauseTsQuery(neg.query);
    if (neg.phrase !== null) {
      return sql`(not ${phraseFound(hlFields, neg.phrase)} and (numnode(${negQ}) = 0 or not ${fieldsMatchTsQuerySafe(hlFields, negQ)}))`;
    }
    return sql`(numnode(${negQ}) = 0 or not (h.search_tsv @@ ${negQ}))`;
  });
  if (!canReadParentTitles(ctx)) return ownCheck;
  return sql`(${ownCheck} and (
    h.document_id is null
    or ${docNotExcludedByTitle(ctx.spaceId, terms, sql`h.document_id`)}
  ))`;
}

function clauseDisjunctionNegation(
  clauses: readonly LibraryPhraseClause[],
  checkClause: (terms: readonly LibraryNegatedTerm[]) => SQL,
): SQL {
  if (
    clauses.length === 0 ||
    !clauses.some((clause) => clause.negatedTerms.length > 0)
  ) {
    return sql``;
  }
  return sql` and (${sql.join(
    clauses.map((clause) => {
      if (clause.negatedTerms.length > 0) {
        return checkClause(clause.negatedTerms);
      }
      const positiveQ =
        clause.phrases.length > 0
          ? clauseTsQuery(relaxPositivePhrases(clause.query))
          : clauseTsQuery(clause.query);
      return sql`numnode(${positiveQ}) > 0`;
    }),
    sql` or `,
  )})`;
}

export function libraryVectorSources(
  ctx: LibrarySliceContext,
): readonly LibraryVectorSource[] {
  const sources: LibraryVectorSource[] = [];
  const clauses = ctx.phraseClauses ?? extractQueryPhraseClauses(ctx.query);
  if (ctx.plan.docTitle) {
    const titleNeg = clauseDisjunctionNegation(clauses, (terms) =>
      ctx.plan.docBody
        ? sql`(${docTitleNegation(terms)} and ${docBodyNegation(ctx, terms, sql`d.id`)})`
        : docTitleNegation(terms),
    );
    sources.push({
      branch: "doc_title",
      kind: "document",
      matched: "title",
      from: sql`public.documents d`,
      where: sql`${documentTitleWhere(ctx)}${titleNeg}`,
      entityId: sql`d.id`,
      chunkId: sql`null::uuid`,
      embedding: sql`d.title_embedding`,
      hnswRowLimit: LIBRARY_BRANCH_ENTITY_CAP,
    });
  }
  if (ctx.plan.docBody) {
    const bodyNeg = clauseDisjunctionNegation(clauses, (terms) =>
      ctx.plan.docTitle
        ? sql`(${docBodyNegation(ctx, terms, sql`c.document_id`)} and ${docNotExcludedByTitle(ctx.spaceId, terms, sql`c.document_id`)})`
        : docBodyNegation(ctx, terms, sql`c.document_id`),
    );
    sources.push({
      branch: "doc_body",
      kind: "document",
      matched: "body",
      from: documentBodyFrom(),
      where: sql`${documentBodyWhere(ctx)}${bodyNeg}`,
      entityId: sql`c.document_id`,
      chunkId: sql`c.id`,
      embedding: sql`c.embedding`,
      hnswRowLimit: HNSW_CHUNK_ROW_LIMIT,
    });
  }
  if (ctx.plan.highlight !== null) {
    const hasNegations = clauses.some(
      (clause) => clause.negatedTerms.length > 0,
    );
    const hlNeg = clauseDisjunctionNegation(clauses, (terms) =>
      highlightNegation(ctx, terms),
    );
    const eligibleHighlightCheck =
      ctx.isAgent && ctx.plan.highlight === "chunks"
        ? hasNegations
          ? sql`coalesce(c.highlight_id in (select eh.highlight_id from ${eligibleHighlightsSet(ctx.readingStatuses, ctx.brainStatuses, ctx.highlightOrigin, ctx.highlightProvenance)} eh where true${hlNeg}), false)`
          : highlightRowEligibility(ctx, sql`c.highlight_id`)
        : sql`coalesce(c.highlight_id in (
            select h.id
            from public.highlights h
            where h.space_id = ${ctx.spaceId}::uuid
              ${ctx.highlightId !== undefined && ctx.highlightId !== null ? sql`and h.id = ${ctx.highlightId}::uuid` : sql``}
              ${ctx.documentId !== undefined && ctx.documentId !== null ? sql`and h.document_id = ${ctx.documentId}::uuid` : sql``}
              and ${ctx.isAgent ? highlightRowEligibility(ctx, sql`h.id`) : ownerHighlightVectorEligibility(ctx)}${hlNeg}
          ), false)`;
    sources.push({
      branch: "highlight",
      kind: "highlight",
      matched: "highlight",
      from: sql`public.chunks c`,
      where: sql`${highlightChunkWhere(ctx, true)} and ${eligibleHighlightCheck}`,
      entityId: sql`c.highlight_id`,
      chunkId: sql`c.id`,
      embedding: sql`c.embedding`,
      hnswRowLimit: HNSW_CHUNK_ROW_LIMIT,
    });
  }
  if (ctx.plan.note) {
    const nNeg = clauseDisjunctionNegation(clauses, (terms) =>
      noteNegation(terms),
    );
    sources.push({
      branch: "note",
      kind: "note",
      matched: "note",
      from: sql`public.chunks c`,
      where: sql`c.space_id = ${ctx.spaceId}::uuid
        and c.note_id is not null
        and c.deleted_at is null
        and coalesce(c.note_id in (
          select n.id from public.notes n
          where n.space_id = ${ctx.spaceId}::uuid
            and n.deleted_at is null${nNeg}
        ), false)
        and ${inRequestedProjectsColumn(ctx, "note_id", sql`c.note_id`)}`,
      entityId: sql`c.note_id`,
      chunkId: sql`c.id`,
      embedding: sql`c.embedding`,
      hnswRowLimit: HNSW_CHUNK_ROW_LIMIT,
    });
  }
  return sources;
}

function distance(source: LibraryVectorSource, vectorText: string): SQL {
  return sql`(${source.embedding} operator(extensions.<=>) ${vectorText}::extensions.vector)`;
}

export function vectorCountStatement(source: LibraryVectorSource): SQL {
  return sql`select count(*)::int as cnt from (
    select 1 from ${source.from}
    where ${source.where} and ${source.embedding} is not null
    limit ${LIBRARY_EXACT_VECTOR_MAX + 1}
  ) visible`;
}

function exactVectorStatement(
  source: LibraryVectorSource,
  vectorText: string,
  entityLimit = LIBRARY_BRANCH_ENTITY_CAP,
): SQL {
  return sql`select ${source.branch}::text as branch, ${source.kind}::text as kind, s.entity_id as id,
      min(s.dist)::float8 as score, array[${source.matched}::text] as matched,
      (array_agg(s.chunk_id order by s.dist asc, s.chunk_id asc))[1] as chunk_id
    from (
      select ${source.entityId} as entity_id, ${source.chunkId} as chunk_id,
        nullif(${distance(source, vectorText)}, 'NaN'::float8) as dist
      from ${source.from}
      where ${source.where} and ${source.embedding} is not null
    ) s
    where s.dist is not null
    group by s.entity_id
    order by score asc, id asc
    limit ${entityLimit}`;
}

export function hnswVectorStatement(
  source: LibraryVectorSource,
  vectorText: string,
): SQL {
  return sql`select ${source.branch}::text as branch, ${source.kind}::text as kind, ${source.entityId} as id,
      nullif(${distance(source, vectorText)}, 'NaN'::float8)::float8 as score,
      array[${source.matched}::text] as matched, ${source.chunkId} as chunk_id
    from ${source.from}
    where ${source.where} and ${source.embedding} is not null
    order by ${source.embedding} operator(extensions.<=>) ${vectorText}::extensions.vector
    limit ${source.hnswRowLimit}`;
}

const BranchRowSchema = z.object({
  branch: z.enum(["doc_title", "doc_body", "highlight", "note"]),
  kind: LibrarySearchEntityKindSchema,
  id: z.string(),
  score: RawSignalScoreSchema,
  matched: z.array(LibrarySearchMatchedInSchema),
  chunk_id: z.string().nullable(),
});
type BranchRow = z.output<typeof BranchRowSchema>;

const LexicalRowSchema = z.object({
  kind: LibrarySearchEntityKindSchema,
  id: z.string(),
  score: z.number(),
  matched: z.array(LibrarySearchMatchedInSchema),
  chunk_id: z.string().nullable(),
});

const GateRowSchema = z.object({
  digest: z.string().nullable(),
  content_state: z.string(),
  searchable: z.boolean(),
});
const CountRowSchema = z.object({ cnt: z.number() });
const IdRowSchema = z.object({ id: z.string() });

function selectRows<S extends z.ZodType>(
  tx: AlmetiaDb,
  statement: SQL,
  schema: S,
): Effect.Effect<readonly z.output<S>[], RetrievalError> {
  return Effect.tryPromise({
    try: async () =>
      Array.from(await tx.execute(statement), (row) => schema.parse(row)),
    catch: toRetrievalError,
  });
}

function runStatement(
  tx: AlmetiaDb,
  statement: SQL,
): Effect.Effect<void, RetrievalError> {
  return Effect.tryPromise({
    try: async () => {
      await tx.execute(statement);
    },
    catch: toRetrievalError,
  });
}

function fingerprintOf(prepared: PreparedSearch, digest: string): string {
  const payload = JSON.stringify({
    v: 1,
    spaceId: prepared.spaceId,
    digest,
    query: prepared.query,
    requestedMode: prepared.requestedMode,
    effectiveMode: prepared.effectiveMode,
    types: prepared.filters.types,
    projectIds: prepared.filters.projectIds,
    readingStatuses: prepared.filters.readingStatuses,
    brainStatuses: prepared.filters.brainStatuses,
    highlightId: prepared.filters.highlightId,
    documentId: prepared.filters.documentId,
    highlightOrigin: prepared.filters.highlightOrigin,
    highlightProvenance: prepared.filters.highlightProvenance,
  });
  return createHash("sha256").update(payload).digest("hex");
}

function rowCandidates(
  row: BranchRow,
  signal: LibraryEntityCandidate["signal"],
): LibraryEntityCandidate[] {
  return row.matched.map((matchedIn) => ({
    kind: row.kind,
    id: row.id,
    signal,
    score: row.score,
    matchedIn,
    chunkId: row.chunk_id,
  }));
}

function unionAll(statements: readonly SQL[]): SQL {
  return sql.join(
    statements.map((statement) => sql`(${statement})`),
    sql` union all `,
  );
}

function lexicalStatement(
  ctx: LibrarySliceContext,
  cursor: LibrarySearchCursor | null,
  limit: number,
): SQL {
  const keyset =
    cursor === null
      ? sql`true`
      : sql`(e.score < ${cursor.score}::float8 or (e.score = ${cursor.score}::float8 and (e.kind collate "C" > ${cursor.kind}::text or (e.kind = ${cursor.kind}::text and e.id > ${cursor.id}::uuid))))`;
  return sql`
    with branches as (${unionAll(ftsBranches(ctx))}),
    entities as (
      select b.kind, b.id, max(b.score) as score,
        array_agg(distinct m.slice) as matched,
        (array_agg(b.chunk_id order by b.score desc, b.chunk_id asc) filter (where b.chunk_id is not null))[1] as chunk_id
      from branches b
      cross join lateral unnest(b.matched) as m(slice)
      group by b.kind, b.id
    )
    select e.kind, e.id::text as id, e.score, e.matched, e.chunk_id::text as chunk_id
    from entities e
    where ${keyset}
    order by e.score desc, e.kind collate "C" asc, e.id asc
    limit ${limit + 1}`;
}

function hybridFtsStatement(ctx: LibrarySliceContext): SQL {
  return unionAll(
    ftsBranches(ctx).map(
      (branch) =>
        sql`select b.branch, b.kind, b.id::text as id, b.score, b.matched, b.chunk_id::text as chunk_id
          from (${branch}) b
          order by b.score desc, b.id asc
          limit ${LIBRARY_BRANCH_ENTITY_CAP}`,
    ),
  );
}

function selectBranchRows(
  tx: AlmetiaDb,
  statement: SQL,
): Effect.Effect<readonly BranchRow[], RetrievalError> {
  return selectRows(
    tx,
    sql`select v.branch, v.kind, v.id::text as id, v.score, v.matched, v.chunk_id::text as chunk_id
      from (${statement}) v`,
    BranchRowSchema,
  );
}

function refillHnswBranch(
  tx: AlmetiaDb,
  source: LibraryVectorSource,
  vectorText: string,
  initialRows: readonly BranchRow[],
): Effect.Effect<readonly BranchRow[], RetrievalError> {
  return Effect.gen(function* () {
    const collected = [...initialRows];
    const excludedIds = new Set<string>();
    const validIds = new Set<string>();
    for (const row of initialRows) {
      excludedIds.add(row.id);
      if (row.score !== null && Number.isFinite(row.score)) {
        validIds.add(row.id);
      }
    }
    let lastBatchCount = initialRows.length;
    for (
      let round = 0;
      round < MAX_HNSW_REFILL_ROUNDS &&
      lastBatchCount >= source.hnswRowLimit &&
      validIds.size < LIBRARY_BRANCH_ENTITY_CAP;
      round += 1
    ) {
      const remainingSource: LibraryVectorSource = {
        ...source,
        where: sql`(${source.where}) and not (${source.entityId} = any(${uuidArray([...excludedIds])}))`,
      };
      const countRows = yield* selectRows(
        tx,
        vectorCountStatement(remainingSource),
        CountRowSchema,
      );
      const remainingVisible = countRows[0]?.cnt ?? 0;
      if (remainingVisible === 0) break;
      if (remainingVisible <= LIBRARY_EXACT_VECTOR_MAX) {
        const exactRows = yield* selectBranchRows(
          tx,
          exactVectorStatement(
            remainingSource,
            vectorText,
            LIBRARY_BRANCH_ENTITY_CAP - validIds.size,
          ),
        );
        collected.push(...exactRows);
        break;
      }
      const nextRows = yield* selectBranchRows(
        tx,
        hnswVectorStatement(remainingSource, vectorText),
      );
      lastBatchCount = nextRows.length;
      if (nextRows.length === 0) break;
      let added = 0;
      for (const row of nextRows) {
        collected.push(row);
        if (!excludedIds.has(row.id)) {
          excludedIds.add(row.id);
          added += 1;
        }
        if (row.score !== null && Number.isFinite(row.score)) {
          validIds.add(row.id);
        }
      }
      if (added === 0) break;
    }
    return collected;
  });
}

function loadVectorCandidates(
  tx: AlmetiaDb,
  ctx: LibrarySliceContext,
  embedding: readonly number[],
): Effect.Effect<readonly LibraryEntityCandidate[], RetrievalError> {
  const vectorText = `[${embedding.join(",")}]`;
  return Effect.gen(function* () {
    const sources = libraryVectorSources(ctx);
    if (sources.length === 0) return [];
    const plans = yield* Effect.forEach(sources, (source) =>
      Effect.map(
        selectRows(tx, vectorCountStatement(source), CountRowSchema),
        (rows) => ({ source, visible: rows[0]?.cnt ?? 0 }),
      ),
    );
    const active = plans.filter((plan) => plan.visible > 0);
    if (active.length === 0) return [];
    if (active.some((plan) => plan.visible > LIBRARY_EXACT_VECTOR_MAX)) {
      yield* runStatement(tx, sql`set local hnsw.ef_search = 200`);
      yield* runStatement(
        tx,
        sql`set local hnsw.iterative_scan = 'strict_order'`,
      );
    }
    const rows = yield* selectBranchRows(
      tx,
      unionAll(
        active.map((plan) =>
          plan.visible > LIBRARY_EXACT_VECTOR_MAX
            ? hnswVectorStatement(plan.source, vectorText)
            : exactVectorStatement(plan.source, vectorText),
        ),
      ),
    );
    const candidates: LibraryEntityCandidate[] = [];
    for (const plan of active) {
      const initialBranchRows = rows.filter(
        (row) => row.branch === plan.source.branch,
      );
      const branchRows =
        plan.visible > LIBRARY_EXACT_VECTOR_MAX &&
        plan.source.branch !== "doc_title" &&
        initialBranchRows.length >= plan.source.hnswRowLimit
          ? yield* refillHnswBranch(
              tx,
              plan.source,
              vectorText,
              initialBranchRows,
            )
          : initialBranchRows;
      candidates.push(
        ...capBranchCandidates(
          branchRows.flatMap((row) => rowCandidates(row, "vector")),
          LIBRARY_BRANCH_ENTITY_CAP,
        ),
      );
    }
    return candidates;
  });
}

function sliceContext(
  prepared: PreparedSearch,
  projectIds: readonly string[] | null,
): LibrarySliceContext {
  return {
    spaceId: prepared.spaceId,
    isAgent: prepared.claims.role === "almetia_agent",
    scopes: prepared.scopes,
    plan: prepared.plan,
    readingStatuses: prepared.filters.readingStatuses,
    brainStatuses: prepared.filters.brainStatuses,
    highlightId: prepared.filters.highlightId,
    documentId: prepared.filters.documentId,
    highlightOrigin: prepared.filters.highlightOrigin,
    highlightProvenance: prepared.filters.highlightProvenance,
    projectIds,
    query: prepared.ftsQuery,
    phrases: prepared.phrases,
    phraseClauses: prepared.phraseClauses,
  };
}

function visibleRequestedProjects(
  tx: AlmetiaDb,
  prepared: PreparedSearch,
): Effect.Effect<readonly string[] | null, RetrievalError> {
  const requested = prepared.filters.projectIds;
  if (requested === null) return Effect.succeed(null);
  if (!prepared.scopes.has("projects:read") || requested.length === 0) {
    return Effect.succeed([]);
  }
  return Effect.map(
    selectRows(
      tx,
      sql`select p.id::text as id from public.projects p
        where p.space_id = ${prepared.spaceId}::uuid
          and p.deleted_at is null
          and p.id = any(${uuidArray(requested)})
        order by p.id`,
      IdRowSchema,
    ),
    (rows) => rows.map((row) => row.id),
  );
}

function visibilityDigest(prepared: PreparedSearch): SQL {
  switch (prepared.claims.role) {
    case "almetia_agent":
      return sql`private.library_visibility_digest(${textArray(prepared.scopeList)})`;
    case "authenticated":
      return sql`(
        select encode(pg_catalog.sha256(convert_to(
          'owner|' || s.id::text || '|' || ${prepared.scopeList.join(",")}::text || '|' || (
            select count(*) filter (where scoped.deleted_at is null)::text || ':' || coalesce(max(scoped.sync_seq), 0)::text
            from (
              select p.sync_seq, p.deleted_at from public.projects p where p.space_id = s.id
              union all
              select pi.sync_seq, pi.deleted_at from public.project_items pi where pi.space_id = s.id
            ) scoped
          ),
          'utf8'
        )), 'hex')
        from public.spaces s
        where s.id = ${prepared.spaceId}::uuid
      )`;
    case "anon":
      return sql`null::text`;
    default: {
      const unreachable: never = prepared.claims.role;
      return unreachable;
    }
  }
}

function contentWatermark(prepared: PreparedSearch): SQL {
  const parts: SQL[] = [];
  const readsDocuments = prepared.scopes.has("documents:read");
  const isAgent = prepared.claims.role === "almetia_agent";
  if (
    prepared.plan.docTitle ||
    (prepared.plan.highlight !== null && readsDocuments)
  ) {
    parts.push(sql`(
      select 'd:' || count(*)::text || ':' || coalesce(max(d.sync_seq), 0)::text
      from public.documents d
      where d.space_id = ${prepared.spaceId}::uuid and d.deleted_at is null
    )`);
  }
  if (prepared.plan.docBody) {
    parts.push(sql`(
      select 'b:' || count(*)::text || ':' || coalesce(max(extract(epoch from c.updated_at)), 0)::text
      from public.chunks c
      where c.space_id = ${prepared.spaceId}::uuid
        and c.document_id is not null and c.highlight_id is null and c.note_id is null
        and c.deleted_at is null
    )`);
    parts.push(sql`(
      select 's:' || count(*)::text || ':' || coalesce(max(extract(epoch from ds.captured_at)), 0)::text
      from public.document_snapshots ds
      where ds.space_id = ${prepared.spaceId}::uuid and ds.deleted_at is null
    )`);
    if (!prepared.plan.docTitle) {
      const brainFilter =
        prepared.filters.brainStatuses === null
          ? sql`true`
          : sql`d.brain_status = any(${textArray(prepared.filters.brainStatuses)})`;
      parts.push(
        isAgent
          ? sql`(
              select 'bd:' || encode(
                pg_catalog.sha256(
                  pg_catalog.convert_to(
                    coalesce(string_agg(distinct c.document_id::text, ',' order by c.document_id::text), ''),
                    'utf8'
                  )
                ),
                'hex'
              )
              from public.chunks c
              where c.space_id = ${prepared.spaceId}::uuid
                and c.document_id is not null and c.highlight_id is null and c.note_id is null
                and c.deleted_at is null
                and coalesce(
                  c.document_id in (
                    select ed.document_id
                    from ${eligibleDocumentsSet(
                      prepared.filters.readingStatuses,
                      prepared.filters.brainStatuses,
                    )} as ed(document_id)
                  ),
                  false
                )
            )`
          : sql`(
              select 'bd:' || encode(
                pg_catalog.sha256(
                  pg_catalog.convert_to(
                    coalesce(string_agg(distinct c.document_id::text, ',' order by c.document_id::text), ''),
                    'utf8'
                  )
                ),
                'hex'
              )
              from public.chunks c
              join public.documents d
                on d.space_id = c.space_id
               and d.id = c.document_id
              where c.space_id = ${prepared.spaceId}::uuid
                and c.document_id is not null and c.highlight_id is null and c.note_id is null
                and c.deleted_at is null
                and d.deleted_at is null
                and d.reading_status = any(${textArray(prepared.filters.readingStatuses)})
                and ${brainFilter}
            )`,
      );
    }
  }
  if (prepared.plan.highlight === "highlights") {
    parts.push(sql`(
      select 'h:' || count(*)::text || ':' || coalesce(max(h.sync_seq), 0)::text
      from public.highlights h
      where h.space_id = ${prepared.spaceId}::uuid and h.deleted_at is null
    )`);
    if (!readsDocuments) {
      parts.push(
        isAgent
          ? sql`(
              select 'hp:' || encode(
                pg_catalog.sha256(
                  pg_catalog.convert_to(
                    coalesce(string_agg(distinct h.id::text, ',' order by h.id::text), ''),
                    'utf8'
                  )
                ),
                'hex'
              )
              from public.highlights h
              where h.space_id = ${prepared.spaceId}::uuid
                and h.deleted_at is null
                and coalesce(
                  h.id in (
                    select eh.highlight_id
                    from ${eligibleHighlightsSet(null, null, null, null)} eh
                  ),
                  false
                )
            )`
          : sql`(
              select 'hp:' || encode(
                pg_catalog.sha256(
                  pg_catalog.convert_to(
                    coalesce(string_agg(distinct h.id::text, ',' order by h.id::text), ''),
                    'utf8'
                  )
                ),
                'hex'
              )
              from public.highlights h
              left join public.documents d
                on d.space_id = h.space_id
               and d.id = h.document_id
              where h.space_id = ${prepared.spaceId}::uuid
                and h.deleted_at is null
                and (h.document_id is null or (d.id is not null and d.deleted_at is null))
            )`,
      );
    }
    if (prepared.effectiveMode === "hybrid") {
      parts.push(sql`(
        select 'hc:' || count(*)::text || ':' || coalesce(max(extract(epoch from c.updated_at)), 0)::text
        from public.chunks c
        where c.space_id = ${prepared.spaceId}::uuid
          and c.highlight_id is not null and c.deleted_at is null
      )`);
    }
  } else if (prepared.plan.highlight === "chunks") {
    parts.push(sql`(
      select 'hc:' || count(*)::text || ':' || coalesce(max(extract(epoch from c.updated_at)), 0)::text
      from public.chunks c
      where c.space_id = ${prepared.spaceId}::uuid
        and c.highlight_id is not null and c.deleted_at is null
    )`);
    if (!readsDocuments && isAgent) {
      parts.push(sql`(
        select 'hp:' || encode(
          pg_catalog.sha256(
            pg_catalog.convert_to(
              coalesce(string_agg(distinct c.highlight_id::text, ',' order by c.highlight_id::text), ''),
              'utf8'
            )
          ),
          'hex'
        )
        from public.chunks c
        where c.space_id = ${prepared.spaceId}::uuid
          and c.highlight_id is not null
          and c.deleted_at is null
          and coalesce(
            c.highlight_id in (
              select eh.highlight_id
              from ${eligibleHighlightsSet(null, null, null, null)} eh
            ),
            false
          )
      )`);
    }
  }
  if (prepared.plan.note) {
    parts.push(sql`(
      select 'n:' || count(*)::text || ':' || coalesce(max(n.sync_seq), 0)::text
      from public.notes n
      where n.space_id = ${prepared.spaceId}::uuid and n.deleted_at is null
    )`);
    if (prepared.effectiveMode === "hybrid") {
      parts.push(sql`(
        select 'nc:' || count(*)::text || ':' || coalesce(max(extract(epoch from c.updated_at)), 0)::text
        from public.chunks c
        where c.space_id = ${prepared.spaceId}::uuid
          and c.note_id is not null and c.deleted_at is null
      )`);
    }
  }
  if (parts.length === 0) return sql`''::text`;
  return sql`concat_ws('|', ${sql.join(parts, sql`, `)})`;
}

export function loadCandidates(
  tx: AlmetiaDb,
  prepared: PreparedSearch,
): Effect.Effect<CandidateSet, RetrievalError | LibrarySearchCursorStale> {
  return Effect.gen(function* () {
    yield* runStatement(tx, sql`set local extra_float_digits = 3`);
    const positiveQuery = positiveSearchQueryText(prepared.ftsQuery);
    const [gate] = yield* selectRows(
      tx,
      sql`select
          ${visibilityDigest(prepared)} as digest,
          ${contentWatermark(prepared)} as content_state,
          (
            numnode(websearch_to_tsquery('english', ${prepared.ftsQuery})) > 0
            and numnode(websearch_to_tsquery('english', ${positiveQuery})) > 0
          ) as searchable`,
      GateRowSchema,
    );
    const digest = gate?.digest ?? null;
    if (digest === null) {
      if (prepared.cursor !== null) {
        return yield* Effect.fail(stale("inactive_visibility"));
      }
      return { _tag: "empty" };
    }
    const fingerprint = fingerprintOf(
      prepared,
      `${digest}|${gate?.content_state ?? ""}`,
    );
    if (
      prepared.cursor !== null &&
      prepared.cursor.fingerprint !== fingerprint
    ) {
      return yield* Effect.fail(stale("fingerprint_mismatch"));
    }
    if (gate?.searchable !== true || !hasAnySlice(prepared.plan)) {
      return { _tag: "empty" };
    }
    const projectIds = yield* visibleRequestedProjects(tx, prepared);
    if (projectIds !== null && projectIds.length === 0) {
      return { _tag: "empty" };
    }
    const ctx = sliceContext(prepared, projectIds);

    if (prepared.queryEmbedding === null) {
      const rows = yield* selectRows(
        tx,
        lexicalStatement(ctx, prepared.cursor, prepared.limit),
        LexicalRowSchema,
      );
      return {
        _tag: "lexical",
        fingerprint,
        rows: rows.map((row) => ({
          kind: row.kind,
          id: row.id,
          score: row.score,
          sources: ["fts"],
          matchedIn: sortMatchedIn(row.matched),
          ftsChunkId: row.chunk_id,
          vectorChunkId: null,
        })),
      };
    }

    const ftsRows = yield* selectRows(
      tx,
      hybridFtsStatement(ctx),
      BranchRowSchema,
    );
    const vectorRows = yield* loadVectorCandidates(
      tx,
      ctx,
      prepared.queryEmbedding,
    );
    return {
      _tag: "hybrid",
      fingerprint,
      candidates: [
        ...ftsRows.flatMap((row) => rowCandidates(row, "fts")),
        ...vectorRows,
      ],
    };
  });
}

export function rankEntities(
  candidates: CandidateSet,
  prepared: PreparedSearch,
): RankedPage {
  switch (candidates._tag) {
    case "empty":
      return { _tag: "empty" };
    case "lexical":
      return {
        _tag: "page",
        fingerprint: candidates.fingerprint,
        entities: candidates.rows.slice(0, prepared.limit),
        hasMore: candidates.rows.length > prepared.limit,
      };
    case "hybrid": {
      const ranked = rankLibraryEntities(candidates.candidates, {
        requireFts: prepared.phrases.length > 0,
      });
      const { page, hasMore } = pageLibraryEntities(
        ranked,
        prepared.cursor,
        prepared.limit,
      );
      return {
        _tag: "page",
        fingerprint: candidates.fingerprint,
        entities: page,
        hasMore,
      };
    }
    default: {
      const unreachable: never = candidates;
      return unreachable;
    }
  }
}

const DocumentRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  author: z.string().nullable(),
  canonical_url: z.string().nullable(),
});
const HighlightRowSchema = z.object({
  id: z.string(),
  document_id: z.string().nullable(),
  text: z.string(),
  note: z.string().nullable(),
  chapter: z.string().nullable(),
  location_start: z.string().nullable(),
  location_end: z.string().nullable(),
  anchor: z.unknown(),
  provenance: z.string().nullable(),
  attributed_to: z.string().nullable(),
  attributed_work: z.string().nullable(),
  attributed_url: z.string().nullable(),
  attributed_locator: z.string().nullable(),
});
type HighlightRow = z.output<typeof HighlightRowSchema>;
const NoteRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  slug: z.string(),
  body_markdown: z.string(),
});
const ChunkRowSchema = z.object({ id: z.string(), content: z.string() });
const ChunkParentSchema = z.object({
  highlight_id: z.string(),
  document_id: z.string(),
});
const MembershipRowSchema = z.object({
  project_id: z.string(),
  document_id: z.string().nullable(),
  highlight_id: z.string().nullable(),
  note_id: z.string().nullable(),
});
const HeadlineRowSchema = z.object({ headline: z.string() });

function loadDocuments(
  tx: AlmetiaDb,
  spaceId: string,
  ids: readonly string[],
): Effect.Effect<
  ReadonlyMap<string, z.output<typeof DocumentRowSchema>>,
  RetrievalError
> {
  if (ids.length === 0) return Effect.succeed(new Map());
  return Effect.map(
    selectRows(
      tx,
      sql`select d.id::text as id, d.title, d.author, d.canonical_url from public.documents d
        where d.space_id = ${spaceId}::uuid and d.deleted_at is null and d.id = any(${uuidArray(ids)})`,
      DocumentRowSchema,
    ),
    (rows) => new Map(rows.map((row) => [row.id, row])),
  );
}

function loadHighlights(
  tx: AlmetiaDb,
  spaceId: string,
  ids: readonly string[],
): Effect.Effect<ReadonlyMap<string, HighlightRow>, RetrievalError> {
  if (ids.length === 0) return Effect.succeed(new Map());
  return Effect.map(
    selectRows(
      tx,
      sql`select h.id::text as id, h.document_id::text as document_id, h.text, h.note, h.chapter,
          h.location_start, h.location_end, h.anchor, h.provenance, h.attributed_to,
          h.attributed_work, h.attributed_url, h.attributed_locator
        from public.highlights h
        where h.space_id = ${spaceId}::uuid and h.deleted_at is null and h.id = any(${uuidArray(ids)})`,
      HighlightRowSchema,
    ),
    (rows) => new Map(rows.map((row) => [row.id, row])),
  );
}

function loadNotes(
  tx: AlmetiaDb,
  spaceId: string,
  ids: readonly string[],
): Effect.Effect<
  ReadonlyMap<string, z.output<typeof NoteRowSchema>>,
  RetrievalError
> {
  if (ids.length === 0) return Effect.succeed(new Map());
  return Effect.map(
    selectRows(
      tx,
      sql`select n.id::text as id, n.title, n.slug, n.body_markdown from public.notes n
        where n.space_id = ${spaceId}::uuid and n.deleted_at is null and n.id = any(${uuidArray(ids)})`,
      NoteRowSchema,
    ),
    (rows) => new Map(rows.map((row) => [row.id, row])),
  );
}

function loadChunks(
  tx: AlmetiaDb,
  spaceId: string,
  ids: readonly string[],
): Effect.Effect<ReadonlyMap<string, string>, RetrievalError> {
  if (ids.length === 0) return Effect.succeed(new Map());
  return Effect.map(
    selectRows(
      tx,
      sql`select c.id::text as id, c.content from public.chunks c
        where c.space_id = ${spaceId}::uuid and c.deleted_at is null and c.id = any(${uuidArray(ids)})`,
      ChunkRowSchema,
    ),
    (rows) => new Map(rows.map((row) => [row.id, row.content])),
  );
}

function addToSetMap(
  map: Map<string, Set<string>>,
  key: string,
  value: string,
): void {
  const existing = map.get(key);
  if (existing === undefined) map.set(key, new Set([value]));
  else existing.add(value);
}

async function resolveLibraryCitations(
  tx: AlmetiaDb,
  spaceId: string,
  request: LibraryCitationLookup,
  scopes: ReadonlySet<ApiScope>,
): Promise<LibraryResolvedCitations> {
  const run = <A>(effect: Effect.Effect<A, RetrievalError>) =>
    Effect.runPromise(effect);
  const readsDocuments = scopes.has("documents:read");
  const readsHighlights = scopes.has("highlights:read");
  const readsProjects = scopes.has("projects:read");

  const visibleProjectIds = readsProjects
    ? new Set(
        (
          await run(
            selectRows(
              tx,
              sql`select p.id::text as id from public.projects p where p.space_id = ${spaceId}::uuid and p.deleted_at is null`,
              IdRowSchema,
            ),
          )
        ).map((row) => row.id),
      )
    : new Set<string>();

  const highlightRows = readsHighlights
    ? await run(loadHighlights(tx, spaceId, request.highlightIds))
    : new Map<string, HighlightRow>();
  const parentByHighlight = new Map<string, string>();
  if (readsHighlights) {
    for (const row of highlightRows.values()) {
      if (row.document_id !== null)
        parentByHighlight.set(row.id, row.document_id);
    }
  } else if (readsProjects && request.highlightIds.length > 0) {
    const parents = await run(
      selectRows(
        tx,
        sql`select distinct c.highlight_id::text as highlight_id, c.document_id::text as document_id
          from public.chunks c
          where c.space_id = ${spaceId}::uuid and c.deleted_at is null and c.document_id is not null
            and c.highlight_id = any(${uuidArray(request.highlightIds)})`,
        ChunkParentSchema,
      ),
    );
    for (const row of parents)
      parentByHighlight.set(row.highlight_id, row.document_id);
  }

  const parentIds = uniqueSorted([...parentByHighlight.values()]);
  const documentRowIds = uniqueSorted([
    ...request.documentIds,
    ...(readsHighlights ? parentIds : []),
  ]);
  const documentRows = readsDocuments
    ? await run(loadDocuments(tx, spaceId, documentRowIds))
    : new Map<string, z.output<typeof DocumentRowSchema>>();
  const noteRows = scopes.has("brain:read")
    ? await run(loadNotes(tx, spaceId, request.noteIds))
    : new Map<string, z.output<typeof NoteRowSchema>>();

  const projectsByDocument = new Map<string, Set<string>>();
  const projectsByHighlight = new Map<string, Set<string>>();
  const projectsByNote = new Map<string, Set<string>>();
  const membershipDocumentIds = uniqueSorted([
    ...request.documentIds,
    ...parentIds,
  ]);
  if (visibleProjectIds.size > 0) {
    const memberships = await run(
      selectRows(
        tx,
        sql`select pi.project_id::text as project_id, pi.document_id::text as document_id,
            pi.highlight_id::text as highlight_id, pi.note_id::text as note_id
          from public.project_items pi
          where pi.space_id = ${spaceId}::uuid and pi.deleted_at is null
            and pi.project_id = any(${uuidArray([...visibleProjectIds])})
            and (
              pi.document_id = any(${uuidArray(membershipDocumentIds)})
              or pi.highlight_id = any(${uuidArray(request.highlightIds)})
              or pi.note_id = any(${uuidArray(request.noteIds)})
            )`,
        MembershipRowSchema,
      ),
    );
    for (const row of memberships) {
      if (row.document_id !== null)
        addToSetMap(projectsByDocument, row.document_id, row.project_id);
      if (row.highlight_id !== null)
        addToSetMap(projectsByHighlight, row.highlight_id, row.project_id);
      if (row.note_id !== null)
        addToSetMap(projectsByNote, row.note_id, row.project_id);
    }
  }

  const documents = new Map<string, DocumentCitation>();
  for (const documentId of request.documentIds) {
    const row = documentRows.get(documentId);
    documents.set(
      documentId,
      buildDocumentCitation(
        {
          documentId,
          title: row?.title ?? null,
          author: row?.author ?? null,
          canonicalUrl: row?.canonical_url ?? null,
          projectIds: [...(projectsByDocument.get(documentId) ?? [])],
        },
        visibleProjectIds,
      ),
    );
  }

  const highlights = new Map<string, HighlightCitation>();
  for (const highlightId of request.highlightIds) {
    const row = highlightRows.get(highlightId);
    const parentId = parentByHighlight.get(highlightId);
    const parent =
      row === undefined || row.document_id === null
        ? undefined
        : documentRows.get(row.document_id);
    const anchor = HighlightAnchorSchema.safeParse(row?.anchor);
    const provenance = HighlightProvenanceSchema.safeParse(row?.provenance);
    highlights.set(
      highlightId,
      buildHighlightCitation(
        {
          highlightId,
          documentId: parent?.id ?? null,
          documentTitle: parent?.title ?? null,
          documentAuthor: parent?.author ?? null,
          canonicalUrl: parent?.canonical_url ?? null,
          locationStart: row?.location_start ?? null,
          locationEnd: row?.location_end ?? null,
          chapter: row?.chapter ?? null,
          anchor: anchor.success ? anchor.data : null,
          provenance: provenance.success ? provenance.data : null,
          attributedTo: row?.attributed_to ?? null,
          attributedWork: row?.attributed_work ?? null,
          attributedUrl: row?.attributed_url ?? null,
          attributedLocator: row?.attributed_locator ?? null,
          projectIds: [
            ...(projectsByHighlight.get(highlightId) ?? []),
            ...(parentId === undefined
              ? []
              : (projectsByDocument.get(parentId) ?? [])),
          ],
        },
        visibleProjectIds,
      ),
    );
  }

  const notes = new Map<string, NoteCitation>();
  for (const noteId of request.noteIds) {
    const row = noteRows.get(noteId);
    notes.set(
      noteId,
      buildNoteCitation(
        {
          noteId,
          title: row?.title ?? null,
          slug: row?.slug ?? null,
          projectIds: [...(projectsByNote.get(noteId) ?? [])],
        },
        visibleProjectIds,
      ),
    );
  }

  return { documents, highlights, notes };
}

function scopedProjectIds(
  projectIds: readonly string[],
  scopes: ReadonlySet<ApiScope>,
): string[] {
  return scopes.has("projects:read") ? uniqueSorted(projectIds) : [];
}

function scopeDocumentCitation(
  citation: DocumentCitation | undefined,
  documentId: string,
  scopes: ReadonlySet<ApiScope>,
): DocumentCitation {
  const base =
    citation ??
    buildDocumentCitation({ documentId, projectIds: [] }, new Set());
  const readsDocuments = scopes.has("documents:read");
  return {
    ...base,
    documentId,
    title: readsDocuments ? base.title : null,
    author: readsDocuments ? base.author : null,
    canonicalUrl: readsDocuments ? base.canonicalUrl : null,
    projectIds: scopedProjectIds(base.projectIds, scopes),
  };
}

function scopeHighlightCitation(
  citation: HighlightCitation | undefined,
  highlightId: string,
  scopes: ReadonlySet<ApiScope>,
): HighlightCitation {
  const base =
    citation ??
    buildHighlightCitation({ highlightId, projectIds: [] }, new Set());
  const parent = scopes.has("documents:read")
    ? base
    : {
        ...base,
        documentId: null,
        documentTitle: null,
        documentAuthor: null,
        canonicalUrl: null,
      };
  const metadata = scopes.has("highlights:read")
    ? parent
    : {
        ...parent,
        locationStart: null,
        locationEnd: null,
        chapter: null,
        anchor: null,
        provenance: null,
        attributedTo: null,
        attributedWork: null,
        attributedUrl: null,
        attributedLocator: null,
      };
  return {
    ...metadata,
    anchor: visibleHighlightAnchor(
      metadata.anchor,
      metadata.documentId,
      scopes,
    ),
    highlightId,
    projectIds: scopedProjectIds(base.projectIds, scopes),
  };
}

function scopeNoteCitation(
  citation: NoteCitation | undefined,
  noteId: string,
  scopes: ReadonlySet<ApiScope>,
): NoteCitation {
  const base =
    citation ?? buildNoteCitation({ noteId, projectIds: [] }, new Set());
  return {
    ...base,
    noteId,
    projectIds: scopedProjectIds(base.projectIds, scopes),
  };
}

function escapeSnippetHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function encodeHeadlineInput(
  text: string,
  query: string,
): { readonly encoded: string; readonly hasPrefix: boolean } {
  const escaped = text
    .replace(
      /[\uE000-\uE004]/g,
      (char) =>
        `${PUA_ESCAPE}${String.fromCharCode(0xe010 + (char.charCodeAt(0) - 0xe000))}`,
    )
    .replaceAll("<", LT_SENTINEL)
    .replaceAll(">", GT_SENTINEL);
  const hasPrefix =
    text.trimStart().startsWith("<") &&
    !query.toLowerCase().includes(HEADLINE_LEADING_PREFIX);
  return {
    encoded: hasPrefix ? `${HEADLINE_LEADING_PREFIX} ${escaped}` : escaped,
    hasPrefix,
  };
}

function decodeHeadlineOutput(rendered: string, hasPrefix: boolean): string {
  const stripped =
    hasPrefix && rendered.startsWith(`${HEADLINE_LEADING_PREFIX} `)
      ? rendered.slice(HEADLINE_LEADING_PREFIX.length + 1)
      : rendered;
  return escapeSnippetHtml(stripped)
    .replaceAll(LT_SENTINEL, "&lt;")
    .replaceAll(GT_SENTINEL, "&gt;")
    .replaceAll(MARK_START_SENTINEL, "<mark>")
    .replaceAll(MARK_STOP_SENTINEL, "</mark>")
    .replace(/\uE000([\uE010-\uE014])/g, (_match, code: string) =>
      String.fromCharCode(0xe000 + (code.charCodeAt(0) - 0xe010)),
    );
}

function excerpt(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= SNIPPET_EXCERPT_CHARS) {
    return escapeSnippetHtml(collapsed);
  }
  const cut = collapsed.slice(0, SNIPPET_EXCERPT_CHARS);
  const lastSpace = cut.lastIndexOf(" ");
  return `${escapeSnippetHtml((lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trimEnd())}…`;
}

type SnippetSource =
  | { readonly _tag: "headline"; readonly text: string }
  | { readonly _tag: "excerpt"; readonly text: string };

function snippetSource(text: string, fts: boolean): SnippetSource {
  return fts ? { _tag: "headline", text } : { _tag: "excerpt", text };
}

function joinText(parts: readonly (string | null | undefined)[]): string {
  return parts
    .filter((part): part is string => typeof part === "string" && part !== "")
    .join(" ");
}

const HEADLINE_WINDOW_THRESHOLD = 32_000;
const HEADLINE_WINDOW_RADIUS = 2_000;

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function windowTextForPhraseHeadline(
  text: string,
  phrases: readonly string[],
): string {
  if (text.length <= HEADLINE_WINDOW_THRESHOLD || phrases.length === 0) {
    return text;
  }
  for (const phrase of phrases) {
    const words = phrase.match(/[\p{L}\p{N}]+/gu);
    if (words === null || words.length === 0) continue;
    const pattern = new RegExp(
      `(^|[^\\p{L}\\p{N}])(${words.map(escapeRegexLiteral).join("[^\\p{L}\\p{N}]+")})(?=$|[^\\p{L}\\p{N}])`,
      "iu",
    );
    const match = pattern.exec(text);
    if (match === null) continue;
    const matchStart = match.index + (match[1]?.length ?? 0);
    const matchEnd = matchStart + (match[2]?.length ?? 0);
    const rawStart = Math.max(0, matchStart - HEADLINE_WINDOW_RADIUS);
    const rawEnd = Math.min(text.length, matchEnd + HEADLINE_WINDOW_RADIUS);
    let start = rawStart;
    if (start > 0) {
      while (start < matchStart && !/\s/.test(text[start] ?? "")) start += 1;
      while (start < matchStart && /\s/.test(text[start] ?? "")) start += 1;
    }
    let end = rawEnd;
    if (end < text.length) {
      while (end > matchEnd && !/\s/.test(text[end - 1] ?? "")) end -= 1;
      while (end > matchEnd && /\s/.test(text[end - 1] ?? "")) end -= 1;
      if (end <= matchEnd) end = rawEnd;
    }
    return text.slice(start, end);
  }
  return text;
}

function renderSnippets(
  tx: AlmetiaDb,
  query: string,
  phrases: readonly string[],
  phraseClauses: readonly LibraryPhraseClause[],
  sources: readonly SnippetSource[],
): Effect.Effect<readonly string[], RetrievalError> {
  const preparedHeadlines = sources.flatMap((source) =>
    source._tag === "headline"
      ? [
          encodeHeadlineInput(
            windowTextForPhraseHeadline(source.text, phrases),
            query,
          ),
        ]
      : [],
  );
  const headlineTexts = preparedHeadlines.map((entry) => entry.encoded);
  const fallbackTerms = Array.from(
    new Set(phraseClauses.flatMap((clause) => clause.positiveScanTerms)),
  );
  const fallbackQuery =
    fallbackTerms.length > 0 ? fallbackTerms.join(" OR ") : query;
  return Effect.map(
    headlineTexts.length === 0
      ? Effect.succeed([])
      : selectRows(
          tx,
          sql`select
              case
                when strpos(h.exact_headline, ${MARK_START_SENTINEL}) > 0 then h.exact_headline
                else ts_headline('english', h.body, websearch_to_tsquery('english', ${fallbackQuery}), ${HEADLINE_OPTIONS})
              end as headline
            from (
              select x.ord, x.body,
                ts_headline('english', x.body, websearch_to_tsquery('english', ${query}), ${HEADLINE_OPTIONS}) as exact_headline
              from unnest(${textArray(headlineTexts)}) with ordinality as x(body, ord)
            ) h
            order by h.ord`,
          HeadlineRowSchema,
        ),
    (headlines) => {
      let next = 0;
      return sources.map((source) => {
        switch (source._tag) {
          case "excerpt":
            return excerpt(source.text);
          case "headline": {
            const entry = preparedHeadlines[next];
            const rendered = headlines[next]?.headline;
            next += 1;
            return rendered !== undefined && entry !== undefined
              ? decodeHeadlineOutput(rendered, entry.hasPrefix)
              : escapeSnippetHtml(source.text);
          }
          default: {
            const unreachable: never = source;
            return unreachable;
          }
        }
      });
    },
  );
}

function ofKind(
  entities: readonly RankedLibraryEntity[],
  kind: LibrarySearchEntityKind,
): readonly string[] {
  return entities.filter((entity) => entity.kind === kind).map((e) => e.id);
}

export function emptyOutput(prepared: PreparedSearch): LibrarySearchOutput {
  return {
    query: prepared.query,
    requestedMode: prepared.requestedMode,
    effectiveMode: prepared.effectiveMode,
    hits: [],
    nextCursor: null,
  };
}

export function hydratePage(
  tx: AlmetiaDb,
  prepared: PreparedSearch,
  page: RankedPage,
): Effect.Effect<LibrarySearchOutput, RetrievalError> {
  if (page._tag === "empty" || page.entities.length === 0) {
    return Effect.succeed(emptyOutput(prepared));
  }
  const { scopes, spaceId } = prepared;
  const entities = page.entities;
  const readsDocuments = scopes.has("documents:read");
  const readsSource = scopes.has("source:read");
  const readsHighlights = scopes.has("highlights:read");
  const documentIds = ofKind(entities, "document");
  const highlightIds = ofKind(entities, "highlight");
  const noteIds = ofKind(entities, "note");

  return Effect.gen(function* () {
    const highlightRows = readsHighlights
      ? yield* loadHighlights(tx, spaceId, highlightIds)
      : new Map<string, HighlightRow>();
    const parentIds = readsDocuments
      ? [...highlightRows.values()].flatMap((row) =>
          row.document_id === null ? [] : [row.document_id],
        )
      : [];
    const documentRows = readsDocuments
      ? yield* loadDocuments(
          tx,
          spaceId,
          uniqueSorted([...documentIds, ...parentIds]),
        )
      : new Map<string, z.output<typeof DocumentRowSchema>>();
    const noteRows = yield* loadNotes(tx, spaceId, noteIds);
    const chunkIds = entities.flatMap((entity) => {
      const usesChunk =
        (entity.kind === "document" && readsSource) ||
        (entity.kind === "highlight" && !readsHighlights);
      const chunkId = entity.ftsChunkId ?? entity.vectorChunkId;
      return usesChunk && chunkId !== null ? [chunkId] : [];
    });
    const chunkRows = yield* loadChunks(tx, spaceId, uniqueSorted(chunkIds));

    const sources = entities.map((entity): SnippetSource => {
      const fts = entity.sources.includes("fts");
      switch (entity.kind) {
        case "document": {
          const row = documentRows.get(entity.id);
          const titleText = joinText([row?.title, row?.author]);
          if (readsSource) {
            const ftsChunk =
              entity.ftsChunkId === null
                ? undefined
                : chunkRows.get(entity.ftsChunkId);
            if (ftsChunk !== undefined) return snippetSource(ftsChunk, true);
            if (fts && titleText !== "") return snippetSource(titleText, true);
            const vectorChunk =
              entity.vectorChunkId === null
                ? undefined
                : chunkRows.get(entity.vectorChunkId);
            if (vectorChunk !== undefined)
              return snippetSource(vectorChunk, false);
          }
          return snippetSource(titleText, fts);
        }
        case "highlight": {
          if (readsHighlights) {
            const row = highlightRows.get(entity.id);
            return snippetSource(
              fts ? joinText([row?.text, row?.note]) : (row?.text ?? ""),
              fts,
            );
          }
          const chunkId = entity.ftsChunkId ?? entity.vectorChunkId;
          const chunk = chunkId === null ? undefined : chunkRows.get(chunkId);
          return snippetSource(chunk ?? "", fts && entity.ftsChunkId !== null);
        }
        case "note": {
          const row = noteRows.get(entity.id);
          const text = row === undefined ? "" : row.body_markdown || row.title;
          return snippetSource(
            fts && row !== undefined
              ? joinText([row.title, row.body_markdown])
              : text,
            fts,
          );
        }
        default: {
          const unreachable: never = entity.kind;
          return unreachable;
        }
      }
    });
    const snippets = yield* renderSnippets(
      tx,
      prepared.ftsQuery,
      prepared.phrases,
      prepared.phraseClauses,
      sources,
    );

    const resolved = yield* Effect.tryPromise({
      try: () =>
        prepared.resolveCitations(
          tx,
          spaceId,
          { documentIds, highlightIds, noteIds },
          scopes,
        ),
      catch: toRetrievalError,
    });

    const base = prepared.portalBase;
    const hits = entities.map((entity, index): LibrarySearchHit => {
      const shared = {
        id: entity.id,
        snippet: snippets[index] ?? "",
        matchedIn: [...entity.matchedIn],
        sources: [...entity.sources],
        score: entity.score,
      };
      switch (entity.kind) {
        case "document":
          return {
            kind: "document",
            ...shared,
            title: readsDocuments
              ? (documentRows.get(entity.id)?.title ?? null)
              : null,
            snippetMasked: !readsSource,
            appUrl: readsDocuments ? `${base}/documents/${entity.id}` : null,
            citation: scopeDocumentCitation(
              resolved.documents.get(entity.id),
              entity.id,
              scopes,
            ),
          };
        case "highlight": {
          const row = highlightRows.get(entity.id);
          const parent =
            row?.document_id === null || row === undefined
              ? undefined
              : documentRows.get(row.document_id);
          return {
            kind: "highlight",
            ...shared,
            title: readsHighlights
              ? (parent?.title ?? row?.attributed_work ?? null)
              : null,
            snippetMasked: false,
            appUrl: readsHighlights
              ? `${base}/highlights?edit=${encodeURIComponent(entity.id)}`
              : null,
            citation: scopeHighlightCitation(
              resolved.highlights.get(entity.id),
              entity.id,
              scopes,
            ),
          };
        }
        case "note":
          return {
            kind: "note",
            ...shared,
            title: noteRows.get(entity.id)?.title ?? null,
            snippetMasked: false,
            appUrl: scopes.has("brain:read")
              ? `${base}/notes/${entity.id}`
              : null,
            citation: scopeNoteCitation(
              resolved.notes.get(entity.id),
              entity.id,
              scopes,
            ),
          };
        default: {
          const unreachable: never = entity.kind;
          return unreachable;
        }
      }
    });

    const last = entities.at(-1);
    return {
      query: prepared.query,
      requestedMode: prepared.requestedMode,
      effectiveMode: prepared.effectiveMode,
      hits,
      nextCursor:
        page.hasMore && last !== undefined
          ? encodeLibrarySearchCursor({
              version: 1,
              fingerprint: page.fingerprint,
              effectiveMode: prepared.effectiveMode,
              score: last.score,
              kind: last.kind,
              id: last.id,
            })
          : null,
    };
  });
}

export function withLibraryReadTx<A, E>(
  claims: SpaceClaims,
  run: (tx: AlmetiaDb) => Effect.Effect<A, E>,
): Effect.Effect<A, E | RetrievalError, SpaceDbService> {
  return Effect.flatMap(SpaceDbService, (spaceDb) =>
    Effect.async<A, E | RetrievalError>((resume) => {
      let activeFiber: Fiber.RuntimeFiber<A, E> | undefined;
      let interrupted = false;
      let failure: Cause.Cause<E> | undefined;

      const txPromise = withSpaceTransaction(
        spaceDb,
        claims,
        async (tx) => {
          if (interrupted) {
            throw new Error("Library search interrupted");
          }
          const fiber = Effect.runFork(run(tx));
          activeFiber = fiber;
          const exit = await Effect.runPromise(Fiber.await(fiber));
          if (Exit.isSuccess(exit)) return exit.value;
          failure = exit.cause;
          throw new Error("Library search rolled back");
        },
        LIBRARY_READ_TX,
      );

      txPromise.then(
        (value) => {
          resume(Effect.succeed(value));
        },
        (error: unknown) => {
          const cause = failure;
          resume(
            cause === undefined
              ? Effect.fail(toRetrievalError(error))
              : Effect.failCause(cause),
          );
        },
      );

      return Effect.gen(function* () {
        interrupted = true;
        if (activeFiber !== undefined) {
          yield* Fiber.interrupt(activeFiber);
        }
        yield* Effect.promise(() => txPromise.catch(() => undefined));
      });
    }),
  );
}
