export type ScoreDirection = "desc" | "asc";

export interface ScoredRankItem {
  readonly id: string;
  readonly score: number | null;
}

export interface RankedEntry {
  readonly id: string;
  readonly rank: number;
}

export type RankedList =
  | {
      readonly kind: "ordered";
      readonly source: string;
      readonly ids: readonly string[];
    }
  | {
      readonly kind: "scored";
      readonly source: string;
      readonly direction: ScoreDirection;
      readonly items: readonly ScoredRankItem[];
    };

export interface RankContribution {
  readonly source: string;
  readonly rank: number;
}

export interface FusedRow {
  readonly id: string;
  readonly score: number;
  readonly contributions: readonly RankContribution[];
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeScore(score: number | null): number | null {
  if (score === null || !Number.isFinite(score)) {
    return null;
  }
  return score === 0 ? 0 : score;
}

function compareNullableScores(
  a: number | null,
  b: number | null,
  direction: ScoreDirection,
): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  switch (direction) {
    case "desc":
      return b > a ? 1 : -1;
    case "asc":
      return a > b ? 1 : -1;
    default: {
      const unhandled: never = direction;
      return unhandled;
    }
  }
}

export function assignCompetitionRanks(
  items: readonly ScoredRankItem[],
  direction: ScoreDirection,
): readonly RankedEntry[] {
  const bestById = new Map<string, number | null>();
  for (const item of items) {
    const score = normalizeScore(item.score);
    const existing = bestById.get(item.id);
    if (
      existing === undefined ||
      compareNullableScores(score, existing, direction) < 0
    ) {
      bestById.set(item.id, score);
    }
  }

  const ordered = [...bestById.entries()].sort(
    ([idA, scoreA], [idB, scoreB]) =>
      compareNullableScores(scoreA, scoreB, direction) ||
      compareStrings(idA, idB),
  );

  const ranked: RankedEntry[] = [];
  let currentRank = 0;
  let previousScore: number | null | undefined;
  for (let index = 0; index < ordered.length; index += 1) {
    const entry = ordered[index];
    if (entry === undefined) continue;
    const [id, score] = entry;
    if (index === 0 || score !== previousScore) {
      currentRank = index + 1;
      previousScore = score;
    }
    ranked.push({ id, rank: currentRank });
  }
  return ranked;
}

function resolveListEntries(list: RankedList): readonly RankedEntry[] {
  switch (list.kind) {
    case "ordered": {
      const seen = new Set<string>();
      const ranked: RankedEntry[] = [];
      for (const id of list.ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        ranked.push({ id, rank: ranked.length + 1 });
      }
      return ranked;
    }
    case "scored":
      return assignCompetitionRanks(list.items, list.direction);
    default: {
      const unhandled: never = list;
      return unhandled;
    }
  }
}

export function compareFusedRows(a: FusedRow, b: FusedRow): number {
  return (
    compareNullableScores(
      normalizeScore(a.score),
      normalizeScore(b.score),
      "desc",
    ) || compareStrings(a.id, b.id)
  );
}

function resolveK(rawK: number | undefined): number {
  if (rawK === undefined || !Number.isFinite(rawK) || rawK < 0) {
    return 60;
  }
  return rawK;
}

function applyLimit<T>(
  rows: readonly T[],
  limit: number | undefined,
): readonly T[] {
  if (
    limit === undefined ||
    Number.isNaN(limit) ||
    limit === Number.POSITIVE_INFINITY
  ) {
    return rows;
  }
  if (limit <= 0) {
    return [];
  }
  return rows.slice(0, Math.floor(limit));
}

export function mergeFusedRows(
  left: readonly FusedRow[],
  right: readonly FusedRow[],
  options: { readonly k?: number } = {},
): readonly FusedRow[] {
  const k = resolveK(options.k);
  const contributionsById = new Map<string, RankContribution[]>();

  for (const rows of [left, right]) {
    for (const row of rows) {
      const existing = contributionsById.get(row.id);
      if (existing !== undefined) {
        existing.push(...row.contributions);
      } else {
        contributionsById.set(row.id, [...row.contributions]);
      }
    }
  }

  const merged: FusedRow[] = [];
  for (const [id, rawContributions] of contributionsById) {
    const contributions = [...rawContributions].sort(
      (a, b) => compareStrings(a.source, b.source) || a.rank - b.rank,
    );
    let score = 0;
    for (const contribution of contributions) {
      score += 1 / (k + contribution.rank);
    }
    merged.push({ id, score, contributions });
  }

  merged.sort(compareFusedRows);
  return merged;
}

export function reciprocalRankFusion(
  lists: readonly RankedList[],
  options: { readonly k?: number; readonly limit?: number } = {},
): readonly FusedRow[] {
  const k = resolveK(options.k);
  let fused: readonly FusedRow[] = [];

  for (const list of lists) {
    const single: FusedRow[] = resolveListEntries(list).map((entry) => ({
      id: entry.id,
      score: 1 / (k + entry.rank),
      contributions: [{ source: list.source, rank: entry.rank }],
    }));
    fused = mergeFusedRows(fused, single, { k });
  }

  return applyLimit(fused, options.limit);
}
