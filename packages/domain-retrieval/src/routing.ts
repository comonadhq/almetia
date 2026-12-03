import {
  type SpaceClaims,
  type SpaceDbService,
  withSpaceTxEffect,
} from "@almetia/runtime";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { z } from "zod";
import { RetrievalError } from "./search";

export type RawRoutingTarget =
  | { readonly kind: "document"; readonly documentId: string }
  | { readonly kind: "highlight"; readonly highlightId: string };

export type RawRoutingEvidenceKind =
  "document" | "highlight" | "note" | "project_description";

export type RoutingMatchMode = "hybrid" | "vector" | "fts";

export interface RawRoutingEvidence {
  readonly kind: RawRoutingEvidenceKind;
  readonly sourceId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly snippet: string;
  readonly score: number;
  readonly vectorSimilarity: number;
  readonly ftsRank: number;
  readonly distinctHits: number;
}

export interface RawProjectRoutingCandidate {
  readonly projectId: string;
  readonly projectName: string;
  readonly score: number;
  readonly matchMode: RoutingMatchMode;
  readonly reasonSnippet: string;
  readonly evidence: readonly RawRoutingEvidence[];
}

export type ScoreProjectRoutingResult =
  | { readonly status: "not_found" }
  | { readonly status: "discarded"; readonly candidates: readonly [] }
  | {
      readonly status: "ok";
      readonly candidates: readonly RawProjectRoutingCandidate[];
      readonly queryText: string;
      readonly usedEmbedding: boolean;
    };

export type RoutingSubjectSignalsResult =
  | { readonly status: "not_found" }
  | { readonly status: "discarded" }
  | {
      readonly status: "ok";
      readonly queryText: string;
      readonly hasStoredEmbedding: boolean;
    };

export interface ScoreProjectRoutingInput {
  readonly userId: string;
  readonly claims?: SpaceClaims;
  readonly spaceId: string;
  readonly target: RawRoutingTarget;
  readonly queryEmbedding?: readonly number[] | undefined;
  readonly projectId?: string | undefined;
  readonly limit?: number | undefined;
}

export interface LoadRoutingSubjectSignalsInput {
  readonly userId: string;
  readonly claims?: SpaceClaims;
  readonly spaceId: string;
  readonly target: RawRoutingTarget;
}

export const MIN_ROUTING_VECTOR_SIMILARITY = 0.25;
export const MIN_ROUTING_FTS_RANK = 0.15;
export const MIN_ROUTING_SINGLE_TERM_FTS_RANK = 0.08;
const MAX_EVIDENCE_PER_PROJECT = 5;

const ROUTING_STOP_WORDS = new Set([
  "about",
  "after",
  "again",
  "also",
  "and",
  "any",
  "are",
  "article",
  "because",
  "been",
  "before",
  "being",
  "between",
  "book",
  "but",
  "can",
  "could",
  "did",
  "does",
  "each",
  "for",
  "from",
  "guide",
  "had",
  "has",
  "have",
  "her",
  "here",
  "him",
  "his",
  "how",
  "into",
  "introduction",
  "its",
  "just",
  "more",
  "most",
  "not",
  "note",
  "notes",
  "now",
  "only",
  "other",
  "our",
  "out",
  "over",
  "overview",
  "project",
  "she",
  "some",
  "study",
  "such",
  "system",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "under",
  "use",
  "using",
  "very",
  "was",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your",
]);

export function extractRoutingTerms(
  text: string,
  maxTerms = 18,
): readonly string[] {
  const normalized = text
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ");
  const tokens = normalized
    .split(/\s+/)
    .filter(
      (token) =>
        token.length >= 3 &&
        !/^\d+$/.test(token) &&
        !ROUTING_STOP_WORDS.has(token),
    );
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    unique.push(token);
    if (unique.length >= maxTerms) break;
  }
  return unique;
}

export function buildRoutingSnippet(text: string, maxLength = 220): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) return "";
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, maxLength - 3).trimEnd()}...`;
}

export function formatValidPgVector(
  values: readonly number[] | undefined,
): string | null {
  if (values === undefined || values.length !== 1536) return null;
  let sumSq = 0;
  const safe: number[] = [];
  for (let i = 0; i < 1536; i += 1) {
    const raw = values[i] ?? 0;
    const v = Number.isFinite(raw) ? raw : 0;
    safe.push(v);
    sumSq += v * v;
  }
  if (sumSq <= 0) return null;
  return `[${safe.join(",")}]`;
}

export function parsePgVector(raw: string | null): readonly number[] | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  const parts = trimmed.slice(1, -1).split(",");
  if (parts.length !== 1536) return null;
  let sumSq = 0;
  const parsed: number[] = [];
  for (let i = 0; i < 1536; i += 1) {
    const n = Number(parts[i]);
    if (!Number.isFinite(n)) return null;
    parsed.push(n);
    sumSq += n * n;
  }
  return sumSq > 0 ? parsed : null;
}

export interface FtsFloorCheck {
  readonly ftsRank: number;
  readonly distinctHits: number;
  readonly queryTermCount: number;
  readonly exactProjectNameMatch?: boolean;
}

export function passesRoutingFtsFloor(check: FtsFloorCheck): boolean {
  if (check.queryTermCount <= 0 || check.distinctHits <= 0) return false;
  if (check.distinctHits >= 2 && check.ftsRank >= MIN_ROUTING_FTS_RANK) {
    return true;
  }
  if (
    check.queryTermCount === 1 &&
    check.distinctHits >= 1 &&
    check.ftsRank >= MIN_ROUTING_SINGLE_TERM_FTS_RANK
  ) {
    return true;
  }
  if (
    check.exactProjectNameMatch === true &&
    check.distinctHits >= 1 &&
    check.ftsRank >= MIN_ROUTING_SINGLE_TERM_FTS_RANK
  ) {
    return true;
  }
  return false;
}

export interface RawEvidenceRow {
  readonly projectId: string;
  readonly projectName: string;
  readonly kind: RawRoutingEvidenceKind;
  readonly sourceId: string;
  readonly snippet: string;
  readonly vectorSimilarity: number;
  readonly ftsRank: number;
  readonly distinctHits: number;
  readonly exactProjectNameMatch?: boolean;
}

export function rankRawRoutingCandidates(
  rows: readonly RawEvidenceRow[],
  queryTermCount: number,
  candidateLimit: number,
): readonly RawProjectRoutingCandidate[] {
  const merged = new Map<
    string,
    {
      projectId: string;
      projectName: string;
      kind: RawRoutingEvidenceKind;
      sourceId: string;
      snippet: string;
      vectorSimilarity: number;
      ftsRank: number;
      distinctHits: number;
      exactProjectNameMatch: boolean;
    }
  >();

  for (const row of rows) {
    const key = `${row.projectId}:${row.kind}:${row.sourceId}`;
    const existing = merged.get(key);
    const snippet = buildRoutingSnippet(row.snippet);
    if (snippet.length === 0) continue;
    if (existing === undefined) {
      merged.set(key, {
        projectId: row.projectId,
        projectName: row.projectName,
        kind: row.kind,
        sourceId: row.sourceId,
        snippet,
        vectorSimilarity: row.vectorSimilarity,
        ftsRank: row.ftsRank,
        distinctHits: row.distinctHits,
        exactProjectNameMatch: row.exactProjectNameMatch === true,
      });
    } else {
      if (row.vectorSimilarity > existing.vectorSimilarity) {
        existing.vectorSimilarity = row.vectorSimilarity;
        existing.snippet = snippet;
      }
      if (row.ftsRank > existing.ftsRank) {
        existing.ftsRank = row.ftsRank;
        if (existing.vectorSimilarity < MIN_ROUTING_VECTOR_SIMILARITY) {
          existing.snippet = snippet;
        }
      }
      if (row.distinctHits > existing.distinctHits) {
        existing.distinctHits = row.distinctHits;
      }
      if (row.exactProjectNameMatch === true) {
        existing.exactProjectNameMatch = true;
      }
    }
  }

  const projectsWithVector = new Set<string>();
  for (const entry of merged.values()) {
    if (entry.vectorSimilarity >= MIN_ROUTING_VECTOR_SIMILARITY) {
      projectsWithVector.add(entry.projectId);
    }
  }

  const evidenceByProject = new Map<
    string,
    { projectName: string; items: RawRoutingEvidence[] }
  >();

  for (const entry of merged.values()) {
    const hasVector = entry.vectorSimilarity >= MIN_ROUTING_VECTOR_SIMILARITY;
    const ftsQualified =
      entry.ftsRank > 0 &&
      (hasVector ||
        projectsWithVector.has(entry.projectId) ||
        passesRoutingFtsFloor({
          ftsRank: entry.ftsRank,
          distinctHits: entry.distinctHits,
          queryTermCount,
          exactProjectNameMatch: entry.exactProjectNameMatch,
        }));

    if (!hasVector && !ftsQualified) continue;

    const ftsNorm = Math.min(1, entry.ftsRank / 0.6);
    const itemScore =
      hasVector && ftsQualified
        ? 0.65 * entry.vectorSimilarity + 0.35 * ftsNorm + 0.15
        : hasVector
          ? 0.7 * entry.vectorSimilarity
          : entry.kind === "project_description"
            ? 0.45 * ftsNorm
            : 0.55 * ftsNorm;

    if (itemScore <= 0) continue;

    const bucket = evidenceByProject.get(entry.projectId) ?? {
      projectName: entry.projectName,
      items: [],
    };
    bucket.items.push({
      kind: entry.kind,
      sourceId: entry.sourceId,
      projectId: entry.projectId,
      projectName: entry.projectName,
      snippet: entry.snippet,
      score: Number(itemScore.toFixed(4)),
      vectorSimilarity: entry.vectorSimilarity,
      ftsRank: ftsQualified ? entry.ftsRank : 0,
      distinctHits: entry.distinctHits,
    });
    evidenceByProject.set(entry.projectId, bucket);
  }

  const ranked: RawProjectRoutingCandidate[] = [];
  for (const [projectId, bucket] of evidenceByProject) {
    bucket.items.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
      return a.sourceId.localeCompare(b.sourceId);
    });
    const topItems = bucket.items.slice(0, MAX_EVIDENCE_PER_PROJECT);
    const first = topItems[0];
    if (first === undefined) continue;
    const second = topItems[1];
    const third = topItems[2];
    const combinedScore =
      first.score +
      (second !== undefined ? 0.25 * second.score : 0) +
      (third !== undefined ? 0.1 * third.score : 0);

    const hasVec = topItems.some(
      (item) => item.vectorSimilarity >= MIN_ROUTING_VECTOR_SIMILARITY,
    );
    const hasFts = topItems.some((item) => item.ftsRank > 0);
    const matchMode: RoutingMatchMode =
      hasVec && hasFts ? "hybrid" : hasVec ? "vector" : "fts";

    ranked.push({
      projectId,
      projectName: bucket.projectName,
      score: Number(combinedScore.toFixed(4)),
      matchMode,
      reasonSnippet: first.snippet,
      evidence: topItems,
    });
  }

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.projectId.localeCompare(b.projectId);
  });

  return ranked.slice(0, Math.max(1, candidateLimit));
}

const DocumentSubjectRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  author: z.string().nullable(),
  reading_status: z.string(),
});

const HighlightSubjectRowSchema = z.object({
  id: z.string(),
  document_id: z.string().nullable(),
  text: z.string(),
  note: z.string().nullable(),
  chapter: z.string().nullable(),
  attributed_work: z.string().nullable(),
  attributed_to: z.string().nullable(),
  document_title: z.string().nullable(),
  document_reading_status: z.string().nullable(),
  routing_eligible: z.boolean(),
});

const TextRowSchema = z.object({
  content: z.string().nullable(),
});

const CentroidRowSchema = z.object({
  centroid: z.string().nullable(),
});

const RawChunkMatchRowSchema = z.object({
  project_id: z.string(),
  project_name: z.string(),
  document_id: z.string().nullable(),
  highlight_id: z.string().nullable(),
  note_id: z.string().nullable(),
  content: z.string(),
  vector_similarity: z.coerce.number().default(0),
  fts_rank: z.coerce.number().default(0),
  distinct_hits: z.coerce.number().int().default(0),
});

const RawProjectDescRowSchema = z.object({
  project_id: z.string(),
  project_name: z.string(),
  description_markdown: z.string(),
  fts_rank: z.coerce.number(),
  distinct_hits: z.coerce.number().int(),
});

interface LoadedSubjectContext {
  readonly status: "ok";
  readonly parentDocumentId: string | null;
  readonly queryText: string;
  readonly storedEmbedding: readonly number[] | null;
}

type SubjectLoadOutcome =
  | { readonly status: "not_found" }
  | { readonly status: "discarded" }
  | LoadedSubjectContext;

async function loadSubjectInTx(
  tx: {
    execute: (query: ReturnType<typeof sql>) => Promise<Iterable<unknown>>;
  },
  spaceId: string,
  target: RawRoutingTarget,
  isAgent: boolean,
): Promise<SubjectLoadOutcome> {
  if (target.kind === "document") {
    const docRaw = await tx.execute(sql`
      select
        d.id::text as id,
        d.title as title,
        d.author as author,
        d.reading_status as reading_status
      from public.documents d
      where d.space_id = ${spaceId}::uuid
        and d.id = ${target.documentId}::uuid
        and d.deleted_at is null
      limit 1
    `);
    const docRow = Array.from(docRaw)[0];
    if (docRow === undefined) return { status: "not_found" };
    const doc = DocumentSubjectRowSchema.parse(docRow);
    if (doc.reading_status === "discarded") return { status: "discarded" };

    const [hlRaw, chunkRaw, centroidRaw] = await Promise.all([
      tx.execute(sql`
        select coalesce(h.text, '') || ' ' || coalesce(h.note, '') as content
        from public.highlights h
        where h.space_id = ${spaceId}::uuid
          and h.document_id = ${target.documentId}::uuid
          and h.deleted_at is null
        order by h.created_at desc
        limit 5
      `),
      tx.execute(sql`
        select c.content as content
        from public.chunks c
        where c.space_id = ${spaceId}::uuid
          and c.document_id = ${target.documentId}::uuid
          and c.deleted_at is null
        order by c.chunk_index asc
        limit 6
      `),
      tx.execute(sql`
        select (avg(c.embedding))::text as centroid
        from (
          select c.embedding
          from public.chunks c
          where c.space_id = ${spaceId}::uuid
            and c.document_id = ${target.documentId}::uuid
            and c.deleted_at is null
            and c.embedding is not null
          order by c.chunk_index asc
          limit 6
        ) as c
      `),
    ]);

    const parts: string[] = [doc.title];
    if (doc.author !== null && doc.author.trim().length > 0) {
      parts.push(doc.author);
    }
    for (const row of Array.from(hlRaw)) {
      const parsed = TextRowSchema.parse(row);
      if (parsed.content !== null && parsed.content.trim().length > 0) {
        parts.push(parsed.content);
      }
    }
    for (const row of Array.from(chunkRaw)) {
      const parsed = TextRowSchema.parse(row);
      if (parsed.content !== null && parsed.content.trim().length > 0) {
        parts.push(parsed.content);
      }
    }
    const centroidRow = Array.from(centroidRaw)[0];
    const storedEmbedding =
      centroidRow !== undefined
        ? parsePgVector(CentroidRowSchema.parse(centroidRow).centroid)
        : null;

    return {
      status: "ok",
      parentDocumentId: null,
      queryText: parts.join(" ").trim(),
      storedEmbedding,
    };
  }

  const routingEligibleExpr = isAgent
    ? sql`private.highlight_routing_eligible(h.id)`
    : sql`(h.document_id is null or (d.id is not null and d.reading_status <> 'discarded'))`;

  const hlRaw = await tx.execute(sql`
    select
      h.id::text as id,
      h.document_id::text as document_id,
      h.text as text,
      h.note as note,
      h.chapter as chapter,
      h.attributed_work as attributed_work,
      h.attributed_to as attributed_to,
      d.title as document_title,
      d.reading_status as document_reading_status,
      ${routingEligibleExpr} as routing_eligible
    from public.highlights h
    left join public.documents d
      on d.space_id = h.space_id
     and d.id = h.document_id
     and d.deleted_at is null
    where h.space_id = ${spaceId}::uuid
      and h.id = ${target.highlightId}::uuid
      and h.deleted_at is null
    limit 1
  `);
  const hlRow = Array.from(hlRaw)[0];
  if (hlRow === undefined) return { status: "not_found" };
  const hl = HighlightSubjectRowSchema.parse(hlRow);
  if (!hl.routing_eligible || hl.document_reading_status === "discarded") {
    return { status: "discarded" };
  }

  const centroidRaw = await tx.execute(sql`
    select (avg(c.embedding))::text as centroid
    from public.chunks c
    where c.space_id = ${spaceId}::uuid
      and c.highlight_id = ${target.highlightId}::uuid
      and c.deleted_at is null
      and c.embedding is not null
  `);
  const centroidRow = Array.from(centroidRaw)[0];
  const storedEmbedding =
    centroidRow !== undefined
      ? parsePgVector(CentroidRowSchema.parse(centroidRow).centroid)
      : null;

  const parts: string[] = [hl.text];
  for (const field of [
    hl.note,
    hl.attributed_work,
    hl.attributed_to,
    hl.chapter,
    hl.document_title,
  ]) {
    if (field !== null && field.trim().length > 0) {
      parts.push(field);
    }
  }

  return {
    status: "ok",
    parentDocumentId: hl.document_id,
    queryText: parts.join(" ").trim(),
    storedEmbedding,
  };
}

export function loadRoutingSubjectSignals(
  input: LoadRoutingSubjectSignalsInput,
): Effect.Effect<RoutingSubjectSignalsResult, RetrievalError, SpaceDbService> {
  const isAgent = input.claims?.role === "almetia_agent";
  return withSpaceTxEffect(
    input.claims ?? { userId: input.userId, role: "authenticated" },
    (tx) =>
      Effect.tryPromise({
        try: async () => {
          const outcome = await loadSubjectInTx(
            tx,
            input.spaceId,
            input.target,
            isAgent,
          );
          if (outcome.status !== "ok") return outcome;
          return {
            status: "ok" as const,
            queryText: outcome.queryText,
            hasStoredEmbedding: outcome.storedEmbedding !== null,
          };
        },
        catch: (cause) =>
          new RetrievalError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      }),
  ).pipe(
    Effect.mapError((err) =>
      err._tag === "RetrievalError"
        ? err
        : new RetrievalError({ message: err.message }),
    ),
  );
}

function classifyChunkEvidence(row: z.infer<typeof RawChunkMatchRowSchema>): {
  readonly kind: "highlight" | "note" | "document";
  readonly sourceId: string;
} | null {
  if (row.highlight_id !== null) {
    return { kind: "highlight", sourceId: row.highlight_id };
  }
  if (row.note_id !== null) {
    return { kind: "note", sourceId: row.note_id };
  }
  if (row.document_id !== null) {
    return { kind: "document", sourceId: row.document_id };
  }
  return null;
}

export function scoreProjectRouting(
  input: ScoreProjectRoutingInput,
): Effect.Effect<ScoreProjectRoutingResult, RetrievalError, SpaceDbService> {
  const limit = Math.max(1, Math.min(10, input.limit ?? 3));
  const candidateLimit = Math.max(limit * 3, 10);

  const isAgent = input.claims?.role === "almetia_agent";

  return withSpaceTxEffect(
    input.claims ?? { userId: input.userId, role: "authenticated" },
    (tx) =>
      Effect.tryPromise({
        try: async () => {
          const subject = await loadSubjectInTx(
            tx,
            input.spaceId,
            input.target,
            isAgent,
          );
          if (subject.status === "not_found") {
            return { status: "not_found" as const };
          }
          if (subject.status === "discarded") {
            return { status: "discarded" as const, candidates: [] as const };
          }

          const vectorLiteral =
            formatValidPgVector(input.queryEmbedding) ??
            formatValidPgVector(subject.storedEmbedding ?? undefined);
          const queryTerms = extractRoutingTerms(subject.queryText, 18);
          const orQuery = queryTerms.join(" | ");
          const plainTerms = queryTerms.join(" ");

          if (vectorLiteral === null && orQuery.length === 0) {
            return {
              status: "ok" as const,
              candidates: [],
              queryText: subject.queryText,
              usedEmbedding: false,
            };
          }

          const projectFilter =
            input.projectId !== undefined
              ? sql`and p.id = ${input.projectId}::uuid`
              : sql.empty();

          const linkedExclude =
            input.target.kind === "document"
              ? sql`and not exists (
                  select 1
                  from public.project_items linked
                  where linked.space_id = p.space_id
                    and linked.project_id = p.id
                    and linked.document_id = ${input.target.documentId}::uuid
                    and linked.deleted_at is null
                )`
              : subject.parentDocumentId !== null
                ? sql`and not exists (
                    select 1
                    from public.project_items linked
                    where linked.space_id = p.space_id
                      and linked.project_id = p.id
                      and linked.deleted_at is null
                      and (
                        linked.highlight_id = ${input.target.highlightId}::uuid
                        or linked.document_id = ${subject.parentDocumentId}::uuid
                      )
                  )`
                : sql`and not exists (
                    select 1
                    from public.project_items linked
                    where linked.space_id = p.space_id
                      and linked.project_id = p.id
                      and linked.highlight_id = ${input.target.highlightId}::uuid
                      and linked.deleted_at is null
                  )`;

          const dismissedExclude =
            input.target.kind === "document"
              ? sql`and not exists (
                  select 1
                  from public.project_routing_dismissals prd
                  where prd.space_id = p.space_id
                    and prd.project_id = p.id
                    and prd.document_id = ${input.target.documentId}::uuid
                )`
              : sql`and not exists (
                  select 1
                  from public.project_routing_dismissals prd
                  where prd.space_id = p.space_id
                    and prd.project_id = p.id
                    and prd.highlight_id = ${input.target.highlightId}::uuid
                )`;

          const selfChunkExclude =
            input.target.kind === "document"
              ? sql`and (c.document_id is null or c.document_id <> ${input.target.documentId}::uuid)
                    and (h.document_id is null or h.document_id <> ${input.target.documentId}::uuid)`
              : sql`and (c.highlight_id is null or c.highlight_id <> ${input.target.highlightId}::uuid)`;

          const activeChunkPredicate = isAgent
            ? sql`and (
                (c.note_id is not null and n.id is not null and n.deleted_at is null)
                or (c.highlight_id is not null and private.highlight_search_eligible(c.highlight_id, 'all'))
                or (c.highlight_id is null and c.document_id is not null and private.document_search_eligible(c.document_id, 'all'))
              )`
            : sql`and (c.document_id is null or (d.id is not null and d.deleted_at is null and d.reading_status <> 'discarded'))
              and (c.highlight_id is null or (h.id is not null and h.deleted_at is null and (h.document_id is null or (hd.id is not null and hd.deleted_at is null and hd.reading_status <> 'discarded'))))
              and (c.note_id is null or (n.id is not null and n.deleted_at is null))`;

          const evidenceRows: RawEvidenceRow[] = [];

          if (vectorLiteral !== null) {
            const vecRaw = await tx.execute(sql`
              select
                p.id::text as project_id,
                p.name as project_name,
                c.document_id::text as document_id,
                c.highlight_id::text as highlight_id,
                c.note_id::text as note_id,
                c.content as content,
                (1 - (c.embedding operator(extensions.<=>) ${vectorLiteral}::extensions.vector)) as vector_similarity,
                0::double precision as fts_rank,
                0::integer as distinct_hits
              from public.projects p
              inner join public.project_items pi
                on pi.space_id = p.space_id
               and pi.project_id = p.id
               and pi.deleted_at is null
              inner join public.chunks c
                on c.space_id = p.space_id
               and c.deleted_at is null
               and c.embedding is not null
              left join public.documents d
                on d.space_id = c.space_id
               and d.id = c.document_id
              left join public.highlights h
                on h.space_id = c.space_id
               and h.id = c.highlight_id
              left join public.documents hd
                on hd.space_id = h.space_id
               and hd.id = h.document_id
              left join public.notes n
                on n.space_id = c.space_id
               and n.id = c.note_id
              where p.space_id = ${input.spaceId}::uuid
                and p.deleted_at is null
                and p.status = 'active'
                ${projectFilter}
                ${linkedExclude}
                ${dismissedExclude}
                ${selfChunkExclude}
                ${activeChunkPredicate}
                and (
                  (c.highlight_id is not null and (
                    pi.highlight_id = c.highlight_id
                    or (c.document_id is not null and pi.document_id = c.document_id)
                    or (h.document_id is not null and pi.document_id = h.document_id)
                  ))
                  or (c.highlight_id is null and c.note_id is not null and pi.note_id = c.note_id)
                  or (c.highlight_id is null and c.note_id is null and c.document_id is not null and pi.document_id = c.document_id)
                )
                and (1 - (c.embedding operator(extensions.<=>) ${vectorLiteral}::extensions.vector)) >= ${MIN_ROUTING_VECTOR_SIMILARITY}
              order by c.embedding operator(extensions.<=>) ${vectorLiteral}::extensions.vector asc
              limit 60
            `);

            for (const raw of Array.from(vecRaw)) {
              const row = RawChunkMatchRowSchema.parse(raw);
              const classified = classifyChunkEvidence(row);
              if (classified === null) continue;
              evidenceRows.push({
                projectId: row.project_id,
                projectName: row.project_name,
                kind: classified.kind,
                sourceId: classified.sourceId,
                snippet: row.content,
                vectorSimilarity: row.vector_similarity,
                ftsRank: 0,
                distinctHits: 0,
              });
            }
          }

          if (orQuery.length > 0) {
            const [ftsChunkRaw, descRaw] = await Promise.all([
              tx.execute(sql`
                select
                  p.id::text as project_id,
                  p.name as project_name,
                  c.document_id::text as document_id,
                  c.highlight_id::text as highlight_id,
                  c.note_id::text as note_id,
                  c.content as content,
                  0::double precision as vector_similarity,
                  ts_rank_cd(c.tsv, to_tsquery('english', ${orQuery})) as fts_rank,
                  (
                    select count(*)::integer
                    from (
                      select unnest(tsvector_to_array(c.tsv))
                      intersect
                      select unnest(tsvector_to_array(to_tsvector('english', ${plainTerms})))
                    ) as matched_lexemes
                  ) as distinct_hits
                from public.projects p
                inner join public.project_items pi
                  on pi.space_id = p.space_id
                 and pi.project_id = p.id
                 and pi.deleted_at is null
                inner join public.chunks c
                  on c.space_id = p.space_id
                 and c.deleted_at is null
                 and c.tsv @@ to_tsquery('english', ${orQuery})
                left join public.documents d
                  on d.space_id = c.space_id
                 and d.id = c.document_id
                left join public.highlights h
                  on h.space_id = c.space_id
                 and h.id = c.highlight_id
                left join public.documents hd
                  on hd.space_id = h.space_id
                 and hd.id = h.document_id
                left join public.notes n
                  on n.space_id = c.space_id
                 and n.id = c.note_id
                where p.space_id = ${input.spaceId}::uuid
                  and p.deleted_at is null
                  and p.status = 'active'
                  ${projectFilter}
                  ${linkedExclude}
                  ${dismissedExclude}
                  ${selfChunkExclude}
                  ${activeChunkPredicate}
                  and (
                    (c.highlight_id is not null and (
                      pi.highlight_id = c.highlight_id
                      or (c.document_id is not null and pi.document_id = c.document_id)
                      or (h.document_id is not null and pi.document_id = h.document_id)
                    ))
                    or (c.highlight_id is null and c.note_id is not null and pi.note_id = c.note_id)
                    or (c.highlight_id is null and c.note_id is null and c.document_id is not null and pi.document_id = c.document_id)
                  )
                order by fts_rank desc
                limit 60
              `),
              tx.execute(sql`
                select
                  p.id::text as project_id,
                  p.name as project_name,
                  p.description_markdown as description_markdown,
                  ts_rank_cd(
                    to_tsvector('english', p.name || ' ' || coalesce(p.description_markdown, '')),
                    to_tsquery('english', ${orQuery})
                  ) as fts_rank,
                  (
                    select count(*)::integer
                    from (
                      select unnest(tsvector_to_array(to_tsvector('english', p.name || ' ' || coalesce(p.description_markdown, ''))))
                      intersect
                      select unnest(tsvector_to_array(to_tsvector('english', ${plainTerms})))
                    ) as matched_lexemes
                  ) as distinct_hits
                from public.projects p
                where p.space_id = ${input.spaceId}::uuid
                  and p.deleted_at is null
                  and p.status = 'active'
                  ${projectFilter}
                  ${linkedExclude}
                  ${dismissedExclude}
                  and to_tsvector('english', p.name || ' ' || coalesce(p.description_markdown, ''))
                    @@ to_tsquery('english', ${orQuery})
                order by fts_rank desc
                limit 30
              `),
            ]);

            for (const raw of Array.from(ftsChunkRaw)) {
              const row = RawChunkMatchRowSchema.parse(raw);
              const classified = classifyChunkEvidence(row);
              if (classified === null) continue;
              evidenceRows.push({
                projectId: row.project_id,
                projectName: row.project_name,
                kind: classified.kind,
                sourceId: classified.sourceId,
                snippet: row.content,
                vectorSimilarity: 0,
                ftsRank: row.fts_rank,
                distinctHits: row.distinct_hits,
              });
            }

            const queryTermSet = new Set(queryTerms);
            for (const raw of Array.from(descRaw)) {
              const row = RawProjectDescRowSchema.parse(raw);
              const nameTerms = extractRoutingTerms(row.project_name, 6);
              const exactProjectNameMatch =
                nameTerms.length > 0 &&
                nameTerms.every((term) => queryTermSet.has(term));
              const descSnippet =
                row.description_markdown.trim().length > 0
                  ? row.description_markdown
                  : row.project_name;
              evidenceRows.push({
                projectId: row.project_id,
                projectName: row.project_name,
                kind: "project_description",
                sourceId: row.project_id,
                snippet: descSnippet,
                vectorSimilarity: 0,
                ftsRank: row.fts_rank,
                distinctHits: row.distinct_hits,
                exactProjectNameMatch,
              });
            }
          }

          const candidates = rankRawRoutingCandidates(
            evidenceRows,
            queryTerms.length,
            candidateLimit,
          );

          return {
            status: "ok" as const,
            candidates,
            queryText: subject.queryText,
            usedEmbedding: vectorLiteral !== null,
          };
        },
        catch: (cause) =>
          new RetrievalError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      }),
  ).pipe(
    Effect.mapError((err) =>
      err._tag === "RetrievalError"
        ? err
        : new RetrievalError({ message: err.message }),
    ),
  );
}
