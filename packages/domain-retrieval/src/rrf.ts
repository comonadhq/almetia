export interface RankedList {
  readonly source: string;
  readonly ids: readonly string[];
}

export interface FusedRow {
  readonly id: string;
  readonly score: number;
  readonly contributions: readonly {
    readonly source: string;
    readonly rank: number;
  }[];
}

export function reciprocalRankFusion(
  lists: readonly RankedList[],
  options: { readonly k?: number; readonly limit?: number } = {},
): readonly FusedRow[] {
  const k = options.k ?? 60;
  const tally = new Map<
    string,
    { score: number; contributions: { source: string; rank: number }[] }
  >();

  for (const list of lists) {
    list.ids.forEach((id, index) => {
      const rank = index + 1;
      const contribution = 1 / (k + rank);
      const existing = tally.get(id);
      if (existing !== undefined) {
        existing.score += contribution;
        existing.contributions.push({ source: list.source, rank });
      } else {
        tally.set(id, {
          score: contribution,
          contributions: [{ source: list.source, rank }],
        });
      }
    });
  }

  const fused: FusedRow[] = [];
  for (const [id, entry] of tally) {
    fused.push({
      id,
      score: entry.score,
      contributions: entry.contributions,
    });
  }
  fused.sort((a, b) => b.score - a.score);
  return options.limit !== undefined ? fused.slice(0, options.limit) : fused;
}
