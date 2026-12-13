import {
  type SpaceClaims,
  type SpaceDbService,
  withSpaceTxEffect,
} from "@almetia/runtime";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { z } from "zod";
import { capPerDocument, mmrDiversify } from "./diversify";
import { RetrievalError } from "./search";
import {
  fuseHybridCandidates,
  RawSignalScoreSchema,
  vectorScoreExprSql,
} from "./sql-score";

export interface RelatedHighlightsInput {
  readonly userId: string;
  readonly claims?: SpaceClaims;
  readonly spaceId: string;
  readonly excludeDocumentId: string;
  readonly projectId?: string | undefined;
  readonly queryText: string;
  readonly queryEmbedding?: readonly number[];
  readonly limit?: number;
  readonly maxPerDocument?: number;
}

export interface RelatedHighlightHit {
  readonly highlightId: string;
  readonly documentId: string | null;
  readonly documentTitle: string | null;
  readonly documentAuthor: string | null;
  readonly sourceKind: string | null;
  readonly text: string;
  readonly note: string | null;
  readonly content: string;
  readonly score: number;
  readonly sources: readonly string[];
}

const STOP_WORDS = new Set([
  "about",
  "after",
  "again",
  "also",
  "because",
  "been",
  "before",
  "being",
  "between",
  "could",
  "does",
  "each",
  "from",
  "have",
  "into",
  "just",
  "more",
  "most",
  "only",
  "other",
  "over",
  "some",
  "such",
  "than",
  "that",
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
  "very",
  "what",
  "when",
  "where",
  "which",
  "while",
  "with",
  "would",
  "your",
]);

export function buildOrTsQuery(text: string, maxTerms = 12): string {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 4 && !STOP_WORDS.has(token));

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    unique.push(token);
    if (unique.length >= maxTerms) break;
  }

  return unique.join(" | ");
}

const RawRelatedRowSchema = z.object({
  highlight_id: z.string(),
  document_id: z.string().nullable(),
  document_title: z.string().nullable(),
  document_author: z.string().nullable(),
  source_kind: z.string().nullable(),
  text: z.string(),
  note: z.string().nullable(),
  content: z.string(),
});

const RawRelatedScoreRowSchema = z.object({
  highlight_id: z.string(),
  fts_score: RawSignalScoreSchema,
  vector_score: RawSignalScoreSchema,
});

function formatPgVector(values: readonly number[]): string {
  const safe = values.map((v) => (Number.isFinite(v) ? v : 0));
  return `[${safe.join(",")}]`;
}

export function findRelatedHighlights(
  input: RelatedHighlightsInput,
): Effect.Effect<
  readonly RelatedHighlightHit[],
  RetrievalError,
  SpaceDbService
> {
  const limit = Math.max(1, Math.min(20, input.limit ?? 6));
  const maxPerDocument = input.maxPerDocument ?? 2;
  const candidateLimit = Math.max(limit * 4, 24);
  const orQuery = buildOrTsQuery(input.queryText);

  if (
    orQuery.length === 0 &&
    (input.queryEmbedding === undefined || input.queryEmbedding.length !== 1536)
  ) {
    return Effect.succeed([]);
  }

  return withSpaceTxEffect(
    input.claims ?? { userId: input.userId, role: "authenticated" },
    (tx) =>
      Effect.tryPromise({
        try: async () => {
          const isAgent = input.claims?.role === "almetia_agent";
          const sourceKind = isAgent ? sql`null::text` : sql`s.kind`;
          const sourceJoin = isAgent
            ? sql.empty()
            : sql`left join public.sources s on s.id = d.source_id`;
          const parentEligiblePredicate = isAgent
            ? sql`and (
                  h.document_id is null
                  or (
                    h.document_id <> ${input.excludeDocumentId}::uuid
                    and private.highlight_search_eligible(h.id, 'evergreen')
                  )
                )`
            : sql`and (
                  h.document_id is null
                  or (
                    d.id is not null
                    and d.deleted_at is null
                    and d.id <> ${input.excludeDocumentId}::uuid
                    and d.brain_status = 'evergreen'
                  )
                )`;
          const projectPredicate =
            input.projectId !== undefined
              ? sql`and exists (
                  select 1
                  from public.projects p
                  join public.project_items pi
                    on pi.space_id = p.space_id
                   and pi.project_id = p.id
                   and pi.deleted_at is null
                  where p.id = ${input.projectId}::uuid
                    and p.space_id = ${input.spaceId}::uuid
                    and p.deleted_at is null
                    and (
                      (h.document_id is not null and pi.document_id = h.document_id)
                      or pi.highlight_id = h.id
                    )
                )`
              : sql.empty();
          const vectorLiteral =
            input.queryEmbedding !== undefined &&
            input.queryEmbedding.length === 1536
              ? formatPgVector(input.queryEmbedding)
              : null;

          let ftsRows: z.infer<typeof RawRelatedRowSchema>[] = [];
          if (orQuery.length > 0) {
            const ftsRaw = await tx.execute(sql`
              select
                h.id::text as highlight_id,
                d.id::text as document_id,
                coalesce(d.title, h.attributed_work, h.attributed_to) as document_title,
                coalesce(d.author, h.attributed_to) as document_author,
                ${sourceKind} as source_kind,
                h.text as text,
                h.note as note,
                c.content as content
              from public.chunks c
              inner join public.highlights h on h.id = c.highlight_id
              left join public.documents d on d.id = h.document_id
              ${sourceJoin}
              where c.deleted_at is null
                and h.deleted_at is null
                ${parentEligiblePredicate}
                ${projectPredicate}
                and c.tsv @@ to_tsquery('english', ${orQuery})
              order by ts_rank_cd(c.tsv, to_tsquery('english', ${orQuery})) desc, c.id asc
              limit ${candidateLimit}
            `);
            ftsRows = Array.from(ftsRaw).map((row) =>
              RawRelatedRowSchema.parse(row),
            );
          }

          let vectorRows: z.infer<typeof RawRelatedRowSchema>[] = [];
          if (vectorLiteral !== null) {
            const vecRaw = await tx.execute(sql`
              select
                h.id::text as highlight_id,
                d.id::text as document_id,
                coalesce(d.title, h.attributed_work, h.attributed_to) as document_title,
                coalesce(d.author, h.attributed_to) as document_author,
                ${sourceKind} as source_kind,
                h.text as text,
                h.note as note,
                c.content as content
              from public.chunks c
              inner join public.highlights h on h.id = c.highlight_id
              left join public.documents d on d.id = h.document_id
              ${sourceJoin}
              where c.deleted_at is null
                and h.deleted_at is null
                ${parentEligiblePredicate}
                ${projectPredicate}
                and c.embedding is not null
              order by c.embedding operator(extensions.<=>) ${vectorLiteral}::extensions.vector asc, c.id asc
              limit ${candidateLimit}
            `);
            vectorRows = Array.from(vecRaw).map((row) =>
              RawRelatedRowSchema.parse(row),
            );
          }

          const byHighlightId = new Map<
            string,
            z.infer<typeof RawRelatedRowSchema>
          >();
          const ftsHighlightIds = new Set<string>();
          const vectorHighlightIds = new Set<string>();
          for (const row of ftsRows) {
            ftsHighlightIds.add(row.highlight_id);
            if (!byHighlightId.has(row.highlight_id)) {
              byHighlightId.set(row.highlight_id, row);
            }
          }
          for (const row of vectorRows) {
            vectorHighlightIds.add(row.highlight_id);
            if (!byHighlightId.has(row.highlight_id)) {
              byHighlightId.set(row.highlight_id, row);
            }
          }

          const candidateHighlightIds = [...byHighlightId.keys()];
          if (candidateHighlightIds.length === 0) {
            return [];
          }

          const highlightIdLiterals = sql.join(
            candidateHighlightIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          );
          const ftsScoreMaxSelect =
            orQuery.length > 0
              ? sql`max(case when c.tsv @@ to_tsquery('english', ${orQuery}) then ts_rank_cd(c.tsv, to_tsquery('english', ${orQuery})) else null end) as fts_score`
              : sql`null::double precision as fts_score`;
          const scoreRaw = await tx.execute(sql`
            select
              c.highlight_id::text as highlight_id,
              ${ftsScoreMaxSelect},
              min(${vectorScoreExprSql(vectorLiteral)}) as vector_score
            from public.chunks c
            where c.deleted_at is null
              and c.space_id = ${input.spaceId}::uuid
              and c.highlight_id in (${highlightIdLiterals})
            group by c.highlight_id
          `);
          const scoreRows = Array.from(scoreRaw).map((row) =>
            RawRelatedScoreRowSchema.parse(row),
          );

          const fused = fuseHybridCandidates(
            scoreRows
              .filter(
                (row) =>
                  row.fts_score !== null ||
                  ftsHighlightIds.has(row.highlight_id),
              )
              .map((row) => ({
                id: row.highlight_id,
                ftsScore: row.fts_score,
                vectorScore: row.vector_score,
              })),
            scoreRows
              .filter(
                (row) =>
                  row.vector_score !== null ||
                  vectorHighlightIds.has(row.highlight_id),
              )
              .map((row) => ({
                id: row.highlight_id,
                ftsScore: row.fts_score,
                vectorScore: row.vector_score,
              })),
            { k: 60, limit: candidateLimit },
          );

          const hydrated: RelatedHighlightHit[] = [];
          for (const item of fused) {
            const record = byHighlightId.get(item.id);
            if (record === undefined) continue;
            hydrated.push({
              highlightId: record.highlight_id,
              documentId: record.document_id,
              documentTitle: record.document_title,
              documentAuthor: record.document_author,
              sourceKind: record.source_kind,
              text: record.text,
              note: record.note,
              content: record.content,
              score: item.score,
              sources: item.contributions.map((c) => c.source),
            });
          }

          const capped = capPerDocument(hydrated, maxPerDocument);
          return mmrDiversify(capped, { lambda: 0.75, limit });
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
