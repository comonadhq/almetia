import {
  type SpaceClaims,
  type SpaceDbService,
  withSpaceTxEffect,
} from "@almetia/runtime";
import { sql } from "drizzle-orm";
import { Data, Effect } from "effect";
import { z } from "zod";
import { capPerDocument, mmrDiversify } from "./diversify";
import { type RankedList, reciprocalRankFusion } from "./rrf";
import { RawSignalScoreSchema } from "./sql-score";

export class RetrievalError extends Data.TaggedError("RetrievalError")<{
  readonly message: string;
}> {}

export type SearchScope = "evergreen" | "all";

export interface HybridSearchInput {
  readonly userId: string;
  readonly claims?: SpaceClaims;
  readonly spaceId: string;
  readonly query: string;
  readonly queryEmbedding?: readonly number[];
  readonly scope?: SearchScope;
  readonly projectId?: string | undefined;
  readonly limit?: number;
  readonly maxPerDocument?: number;
}

export interface SearchHit {
  readonly chunkId: string;
  readonly documentId: string | null;
  readonly highlightId: string | null;
  readonly noteId: string | null;
  readonly title: string | null;
  readonly content: string;
  readonly score: number;
  readonly sources: readonly string[];
}

export interface HybridSearchResult {
  readonly query: string;
  readonly scope: SearchScope;
  readonly hits: readonly SearchHit[];
}

const RawChunkRowSchema = z.object({
  chunk_id: z.string(),
  document_id: z.string().nullable(),
  highlight_id: z.string().nullable(),
  note_id: z.string().nullable(),
  title: z.string().nullable(),
  content: z.string(),
  signal_score: RawSignalScoreSchema,
});

function formatPgVector(values: readonly number[]): string {
  const safe = values.map((v) => (Number.isFinite(v) ? v : 0));
  return `[${safe.join(",")}]`;
}

export function hybridSearch(
  input: HybridSearchInput,
): Effect.Effect<HybridSearchResult, RetrievalError, SpaceDbService> {
  const query = input.query.trim();
  const scope: SearchScope = input.scope ?? "evergreen";
  const limit = Math.max(1, Math.min(50, input.limit ?? 10));
  const maxPerDocument = input.maxPerDocument ?? 3;
  const candidateLimit = Math.max(limit * 4, 30);

  if (query.length === 0) {
    return Effect.succeed({ query, scope, hits: [] });
  }

  return withSpaceTxEffect(
    input.claims ?? { userId: input.userId, role: "authenticated" },
    (tx) =>
      Effect.tryPromise({
        try: async () => {
          const isAgent = input.claims?.role === "almetia_agent";
          const documentIdSelect = isAgent
            ? sql`case when c.highlight_id is not null then d.id::text else c.document_id::text end as document_id`
            : sql`c.document_id::text as document_id`;
          const scopePredicate = isAgent
            ? scope === "evergreen"
              ? sql`and (c.note_id is not null or (c.highlight_id is not null and private.highlight_search_eligible(c.highlight_id, 'evergreen')) or (c.highlight_id is null and c.document_id is not null and private.document_search_eligible(c.document_id, 'evergreen')))`
              : sql`and (c.note_id is not null or (c.highlight_id is not null and private.highlight_search_eligible(c.highlight_id, 'all')) or (c.highlight_id is null and c.document_id is not null and private.document_search_eligible(c.document_id, 'all')))`
            : scope === "evergreen"
              ? sql`and (c.note_id is not null or d.brain_status = 'evergreen' or (c.highlight_id is not null and h.document_id is null))`
              : sql`and (d.reading_status is null or d.reading_status <> 'discarded')`;

          const activeSubjectPredicate = isAgent
            ? sql`
            and (c.note_id is null or (n.id is not null and n.deleted_at is null))
          `
            : sql`
            and (c.document_id is null or (d.id is not null and d.deleted_at is null))
            and (c.highlight_id is null or (h.id is not null and h.deleted_at is null))
            and (c.note_id is null or (n.id is not null and n.deleted_at is null))
          `;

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
                      (c.document_id is not null and pi.document_id = c.document_id)
                      or (c.highlight_id is not null and pi.highlight_id = c.highlight_id)
                      or (c.note_id is not null and pi.note_id = c.note_id)
                    )
                )`
              : sql``;

          const ftsRaw = await tx.execute(sql`
          select
            c.id::text as chunk_id,
            ${documentIdSelect},
            c.highlight_id::text as highlight_id,
            c.note_id::text as note_id,
            coalesce(d.title, n.title, h.attributed_work, h.attributed_to) as title,
            c.content as content,
            ts_rank_cd(c.tsv, websearch_to_tsquery('english', ${query})) as signal_score
          from public.chunks c
          left join public.documents d on d.id = c.document_id
          left join public.highlights h on h.id = c.highlight_id
          left join public.notes n on n.id = c.note_id
          where c.deleted_at is null
            ${scopePredicate}
            ${activeSubjectPredicate}
            ${projectPredicate}
            and c.tsv @@ websearch_to_tsquery('english', ${query})
          order by ts_rank_cd(c.tsv, websearch_to_tsquery('english', ${query})) desc, c.id asc
          limit ${candidateLimit}
        `);

          const ftsRows = Array.from(ftsRaw).map((row) =>
            RawChunkRowSchema.parse(row),
          );

          let vectorRows: z.infer<typeof RawChunkRowSchema>[] = [];
          if (
            input.queryEmbedding !== undefined &&
            input.queryEmbedding.length === 1536
          ) {
            const vectorLiteral = formatPgVector(input.queryEmbedding);
            const vecRaw = await tx.execute(sql`
            select
              c.id::text as chunk_id,
              ${documentIdSelect},
              c.highlight_id::text as highlight_id,
              c.note_id::text as note_id,
              coalesce(d.title, n.title, h.attributed_work, h.attributed_to) as title,
              c.content as content,
              nullif(
                (c.embedding operator(extensions.<=>) ${vectorLiteral}::extensions.vector),
                'NaN'::double precision
              ) as signal_score
            from public.chunks c
            left join public.documents d on d.id = c.document_id
            left join public.highlights h on h.id = c.highlight_id
            left join public.notes n on n.id = c.note_id
            where c.deleted_at is null
              and c.embedding is not null
              ${scopePredicate}
              ${activeSubjectPredicate}
              ${projectPredicate}
            order by c.embedding operator(extensions.<=>) ${vectorLiteral}::extensions.vector asc, c.id asc
            limit ${candidateLimit}
          `);
            vectorRows = Array.from(vecRaw).map((row) =>
              RawChunkRowSchema.parse(row),
            );
          }

          const byId = new Map<string, z.infer<typeof RawChunkRowSchema>>();
          for (const row of ftsRows) byId.set(row.chunk_id, row);
          for (const row of vectorRows) {
            if (!byId.has(row.chunk_id)) byId.set(row.chunk_id, row);
          }

          const rankedLists: RankedList[] = [];
          if (ftsRows.length > 0) {
            rankedLists.push({
              kind: "scored",
              source: "fts",
              direction: "desc",
              items: ftsRows.map((r) => ({
                id: r.chunk_id,
                score: r.signal_score,
              })),
            });
          }
          if (vectorRows.length > 0) {
            rankedLists.push({
              kind: "scored",
              source: "vector",
              direction: "asc",
              items: vectorRows.map((r) => ({
                id: r.chunk_id,
                score: r.signal_score,
              })),
            });
          }

          const fused = reciprocalRankFusion(rankedLists, {
            k: 60,
            limit: candidateLimit,
          });

          const hydrated: SearchHit[] = [];
          for (const row of fused) {
            const record = byId.get(row.id);
            if (record === undefined) continue;
            hydrated.push({
              chunkId: record.chunk_id,
              documentId: record.document_id,
              highlightId: record.highlight_id,
              noteId: record.note_id,
              title: record.title,
              content: record.content,
              score: row.score,
              sources: row.contributions.map((c) => c.source),
            });
          }

          const capped = capPerDocument(hydrated, maxPerDocument);
          const diversified = mmrDiversify(capped, { lambda: 0.75, limit });
          return { query, scope, hits: diversified };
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
