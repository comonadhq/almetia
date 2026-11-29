export interface DocumentScopedItem {
  readonly documentId: string | null;
}

export function capPerDocument<T extends DocumentScopedItem>(
  rows: readonly T[],
  maxPerDocument: number,
): T[] {
  if (maxPerDocument <= 0) return [...rows];
  const counts = new Map<string, number>();
  const kept: T[] = [];
  for (const row of rows) {
    if (row.documentId === null) {
      kept.push(row);
      continue;
    }
    const used = counts.get(row.documentId) ?? 0;
    if (used < maxPerDocument) {
      counts.set(row.documentId, used + 1);
      kept.push(row);
    }
  }
  return kept;
}

const WORD_RE = /[a-z0-9]+/g;

function tokenSet(text: string): Set<string> {
  return new Set(text.toLowerCase().match(WORD_RE) ?? []);
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  return intersection / (a.size + b.size - intersection);
}

export interface TextItem {
  readonly content: string;
}

export function mmrDiversify<T extends TextItem>(
  rows: readonly T[],
  options: { readonly lambda: number; readonly limit: number },
): T[] {
  const limit = Math.min(options.limit, rows.length);
  if (limit <= 0) return [];
  const lambda = Math.max(0, Math.min(1, options.lambda));
  const tokens = rows.map((row) => tokenSet(row.content));
  const relevance = rows.map((_, index) =>
    rows.length > 1 ? 1 - index / (rows.length - 1) : 1,
  );

  const selected: number[] = [];
  const remaining = new Set(rows.map((_, index) => index));

  while (selected.length < limit && remaining.size > 0) {
    let best = -1;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const index of remaining) {
      const tIndex = tokens[index];
      let maxSim = 0;
      for (const chosen of selected) {
        const tChosen = tokens[chosen];
        if (tIndex !== undefined && tChosen !== undefined) {
          const sim = jaccard(tIndex, tChosen);
          if (sim > maxSim) maxSim = sim;
        }
      }
      const score = lambda * (relevance[index] ?? 0) - (1 - lambda) * maxSim;
      if (score > bestScore) {
        bestScore = score;
        best = index;
      }
    }
    if (best < 0) break;
    selected.push(best);
    remaining.delete(best);
  }

  return selected
    .sort((a, b) => a - b)
    .flatMap((index) => {
      const row = rows[index];
      return row === undefined ? [] : [row];
    });
}
