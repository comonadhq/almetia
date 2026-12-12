import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import {
  type FusedRow,
  type RankedList,
  reciprocalRankFusion,
  type ScoredRankItem,
} from "./rrf";

const NUMERIC_SCORE_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

export const RawSignalScoreSchema = z
  .union([z.number(), z.nan(), z.string(), z.null()])
  .transform((value, ctx): number | null => {
    if (value === null) return null;
    if (typeof value === "number") {
      if (Number.isNaN(value)) return null;
      if (Number.isFinite(value)) return value;
      ctx.addIssue({
        code: "custom",
        message: "Expected finite numeric signal score",
      });
      return z.NEVER;
    }
    const trimmed = value.trim();
    if (trimmed.toLowerCase() === "nan") return null;
    if (!NUMERIC_SCORE_RE.test(trimmed)) {
      ctx.addIssue({
        code: "custom",
        message: `Expected finite numeric signal score, received ${JSON.stringify(value)}`,
      });
      return z.NEVER;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      ctx.addIssue({
        code: "custom",
        message: `Expected finite numeric signal score, received ${JSON.stringify(value)}`,
      });
      return z.NEVER;
    }
    return parsed;
  });

export function vectorDistanceScoreSql(vectorLiteral: string): SQL {
  return sql`nullif((c.embedding operator(extensions.<=>) ${vectorLiteral}::extensions.vector), 'NaN'::double precision) as signal_score`;
}

export function fuseHybridSignals(
  ftsItems: readonly ScoredRankItem[],
  vectorItems: readonly ScoredRankItem[],
  options: { readonly k?: number; readonly limit?: number } = {},
): readonly FusedRow[] {
  const rankedLists: RankedList[] = [];
  if (ftsItems.length > 0) {
    rankedLists.push({ source: "fts", direction: "desc", items: ftsItems });
  }
  if (vectorItems.length > 0) {
    rankedLists.push({
      source: "vector",
      direction: "asc",
      items: vectorItems,
    });
  }
  return reciprocalRankFusion(rankedLists, options);
}
