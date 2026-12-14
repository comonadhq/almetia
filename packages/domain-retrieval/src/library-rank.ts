import type {
  ApiScope,
  BrainState,
  LibrarySearchEntityKind,
  LibrarySearchMatchedIn,
  LibrarySearchSignal,
} from "@almetia/schemas";
import { assignCompetitionRanks, type ScoreDirection } from "./rrf";

const LIBRARY_RRF_K = 60;
const LIBRARY_FTS_WEIGHT = 1.5;
const LIBRARY_VECTOR_WEIGHT = 1.0;
export const LIBRARY_BRANCH_ENTITY_CAP = 200;
export const LIBRARY_EXACT_VECTOR_MAX = 2000;

const MATCHED_IN_ORDER: readonly LibrarySearchMatchedIn[] = [
  "title",
  "body",
  "highlight",
  "note",
];
const SIGNAL_ORDER: readonly LibrarySearchSignal[] = ["fts", "vector"];

type LibraryHighlightSource = "highlights" | "chunks";

export interface LibrarySlicePlan {
  readonly docTitle: boolean;
  readonly docBody: boolean;
  readonly highlight: LibraryHighlightSource | null;
  readonly note: boolean;
}

interface LibrarySlicePlanInput {
  readonly scopes: ReadonlySet<ApiScope>;
  readonly types: readonly LibrarySearchEntityKind[];
  readonly brainStatuses: readonly BrainState[] | null;
  readonly highlightOnly: boolean;
}

export function planLibrarySlices(
  input: LibrarySlicePlanInput,
): LibrarySlicePlan {
  const has = (scope: ApiScope) => input.scopes.has(scope);
  const wants = (kind: LibrarySearchEntityKind) =>
    input.types.includes(kind) &&
    (!input.highlightOnly || kind === "highlight");
  const highlight: LibraryHighlightSource | null = !wants("highlight")
    ? null
    : has("highlights:read")
      ? "highlights"
      : has("brain:read")
        ? "chunks"
        : null;
  return {
    docTitle: wants("document") && has("documents:read"),
    docBody:
      wants("document") &&
      has("source:read") &&
      (has("documents:read") || has("brain:read")),
    highlight,
    note:
      wants("note") &&
      has("brain:read") &&
      (input.brainStatuses === null ||
        input.brainStatuses.includes("evergreen")),
  };
}

export function hasAnySlice(plan: LibrarySlicePlan): boolean {
  return plan.docTitle || plan.docBody || plan.highlight !== null || plan.note;
}

interface QueryToken {
  readonly text: string;
  readonly negated: boolean;
  readonly quoted: boolean;
}

function tokenizeQuery(query: string): readonly QueryToken[] {
  const tokens: QueryToken[] = [];
  let index = 0;
  while (index < query.length) {
    const char = query[index] ?? "";
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    let start = index;
    let negated = false;
    if (char === "-") {
      let dashEnd = index;
      while (dashEnd < query.length && query[dashEnd] === "-") {
        dashEnd += 1;
      }
      if (dashEnd >= query.length || /\s/.test(query[dashEnd] ?? "")) {
        index = dashEnd;
        continue;
      }
      negated = true;
      start = dashEnd;
    }
    if (query[start] === '"') {
      const close = query.indexOf('"', start + 1);
      if (close !== -1) {
        const inner = query.slice(start + 1, close);
        if (/[\p{L}\p{N}]/u.test(inner)) {
          tokens.push({
            text: inner,
            negated,
            quoted: true,
          });
        }
        index = close + 1;
        continue;
      }
      start += 1;
      if (start >= query.length || /\s/.test(query[start] ?? "")) {
        index = Math.max(start, index + 1);
        continue;
      }
    }
    let end = start;
    while (end < query.length && !/\s/.test(query[end] ?? "")) end += 1;
    const rawText = query.slice(start, end).replaceAll('"', "");
    if (rawText.length > 0 && /[\p{L}\p{N}]/u.test(rawText)) {
      tokens.push({ text: rawText, negated, quoted: false });
    }
    index = Math.max(end, index + 1);
  }
  return tokens;
}

function normalizePhrase(text: string): string {
  return text.trim().split(/\s+/).join(" ");
}

export interface LibraryNegatedTerm {
  readonly query: string;
  readonly phrase: string | null;
}

export interface LibraryPhraseClause {
  readonly query: string;
  readonly phrases: readonly string[];
  readonly positiveUnquotedTerms: readonly string[];
  readonly positiveScanTerms: readonly string[];
  readonly negatedTerms: readonly LibraryNegatedTerm[];
}

function formatQueryToken(token: QueryToken): string {
  const prefix = token.negated ? "-" : "";
  return token.quoted ? `${prefix}"${token.text}"` : `${prefix}${token.text}`;
}

function isOrOperator(token: QueryToken): boolean {
  return !token.quoted && !token.negated && token.text.toLowerCase() === "or";
}

function extractQuotedScanTerms(text: string): readonly string[] {
  return text
    .trim()
    .split(/\s+/)
    .map((word) => word.replaceAll('"', "").replace(/^-+/, ""))
    .filter(
      (word) =>
        word.length > 0 &&
        word.toLowerCase() !== "or" &&
        /[\p{L}\p{N}]/u.test(word),
    );
}

export function extractQueryPhraseClauses(
  query: string,
): readonly LibraryPhraseClause[] {
  const clauses: LibraryPhraseClause[] = [];
  let current: QueryToken[] = [];
  const flush = () => {
    if (current.length === 0) return;
    const phrases = current
      .filter((token) => token.quoted && !token.negated)
      .map((token) => normalizePhrase(token.text))
      .filter((phrase) => /[\p{L}\p{N}]/u.test(phrase));
    const positiveUnquotedTerms = Array.from(
      new Set(
        current
          .filter(
            (token) =>
              !token.quoted &&
              !token.negated &&
              /[\p{L}\p{N}]/u.test(token.text),
          )
          .map((token) => token.text),
      ),
    );
    const positiveScanTerms = Array.from(
      new Set(
        current
          .filter((token) => !token.negated)
          .flatMap((token) =>
            token.quoted
              ? extractQuotedScanTerms(token.text)
              : /[\p{L}\p{N}]/u.test(token.text)
                ? [token.text]
                : [],
          ),
      ),
    );
    const negatedTerms: LibraryNegatedTerm[] = [];
    for (const token of current) {
      if (!token.negated) continue;
      const normalized = normalizePhrase(token.text);
      if (!/[\p{L}\p{N}]/u.test(normalized)) continue;
      negatedTerms.push({
        query: token.quoted ? `"${token.text}"` : token.text,
        phrase: token.quoted ? normalized : null,
      });
    }
    clauses.push({
      query: current.map(formatQueryToken).join(" "),
      phrases,
      positiveUnquotedTerms,
      positiveScanTerms,
      negatedTerms,
    });
    current = [];
  };
  for (const token of tokenizeQuery(query)) {
    if (isOrOperator(token)) {
      flush();
    } else {
      current.push(token);
    }
  }
  flush();
  return clauses;
}

export function normalizeSearchQuery(query: string): string {
  return extractQueryPhraseClauses(query)
    .map((clause) => clause.query)
    .join(" OR ");
}

export function commonNegatedTerms(
  clauses: readonly LibraryPhraseClause[],
): readonly LibraryNegatedTerm[] {
  const first = clauses[0];
  if (first === undefined || first.negatedTerms.length === 0) return [];
  const keyOf = (term: LibraryNegatedTerm) =>
    `${term.phrase === null ? "t" : "p"}:${term.query.toLowerCase()}`;
  const restKeySets = clauses
    .slice(1)
    .map((clause) => new Set(clause.negatedTerms.map(keyOf)));
  const seen = new Set<string>();
  const shared: LibraryNegatedTerm[] = [];
  for (const term of first.negatedTerms) {
    const key = keyOf(term);
    if (seen.has(key)) continue;
    if (restKeySets.every((keys) => keys.has(key))) {
      seen.add(key);
      shared.push(term);
    }
  }
  return shared;
}

export function extractQuotedPhrases(query: string): readonly string[] {
  return tokenizeQuery(query)
    .filter((token) => token.quoted && !token.negated)
    .map((token) => normalizePhrase(token.text))
    .filter((phrase) => phrase.length > 0);
}

export function relaxPositivePhrases(query: string): string {
  return tokenizeQuery(query)
    .map((token) =>
      token.quoted && !token.negated
        ? extractQuotedScanTerms(token.text).join(" ")
        : formatQueryToken(token),
    )
    .filter((piece) => piece.length > 0)
    .join(" ");
}

export function positiveSearchQueryText(query: string): string {
  return tokenizeQuery(query)
    .filter((token) => !token.negated && !isOrOperator(token))
    .map(formatQueryToken)
    .join(" ");
}

export function hasPositiveSearchTerms(query: string): boolean {
  return tokenizeQuery(query).some(
    (token) =>
      !token.negated &&
      !isOrOperator(token) &&
      /[\p{L}\p{N}]/u.test(token.text),
  );
}

export interface LibraryEntityCandidate {
  readonly kind: LibrarySearchEntityKind;
  readonly id: string;
  readonly signal: LibrarySearchSignal;
  readonly score: number | null;
  readonly matchedIn: LibrarySearchMatchedIn;
  readonly chunkId: string | null;
}

export interface LibraryPagePosition {
  readonly score: number;
  readonly kind: LibrarySearchEntityKind;
  readonly id: string;
}

export interface RankedLibraryEntity extends LibraryPagePosition {
  readonly sources: readonly LibrarySearchSignal[];
  readonly matchedIn: readonly LibrarySearchMatchedIn[];
  readonly ftsChunkId: string | null;
  readonly vectorChunkId: string | null;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function signalDirection(signal: LibrarySearchSignal): ScoreDirection {
  switch (signal) {
    case "fts":
      return "desc";
    case "vector":
      return "asc";
    default: {
      const unreachable: never = signal;
      return unreachable;
    }
  }
}

function isBetter(
  score: number,
  current: number,
  direction: ScoreDirection,
): boolean {
  switch (direction) {
    case "desc":
      return score > current;
    case "asc":
      return score < current;
    default: {
      const unreachable: never = direction;
      return unreachable;
    }
  }
}

function usableScore(score: number | null): number | null {
  return score !== null && Number.isFinite(score) ? score : null;
}

function compareLibraryEntities(
  a: LibraryPagePosition,
  b: LibraryPagePosition,
): number {
  if (a.score !== b.score) return a.score > b.score ? -1 : 1;
  return compareStrings(a.kind, b.kind) || compareStrings(a.id, b.id);
}

export function capBranchCandidates(
  rows: readonly LibraryEntityCandidate[],
  cap: number,
): readonly LibraryEntityCandidate[] {
  const best = new Map<string, LibraryEntityCandidate & { score: number }>();
  for (const row of rows) {
    const score = usableScore(row.score);
    if (score === null) continue;
    const key = `${row.kind}:${row.id}`;
    const current = best.get(key);
    if (
      current === undefined ||
      isBetter(score, current.score, signalDirection(row.signal)) ||
      (score === current.score &&
        compareStrings(row.chunkId ?? "", current.chunkId ?? "") < 0)
    ) {
      best.set(key, { ...row, score });
    }
  }
  return [...best.values()]
    .sort(
      (a, b) =>
        (a.score === b.score
          ? 0
          : isBetter(a.score, b.score, signalDirection(a.signal))
            ? -1
            : 1) ||
        compareStrings(a.kind, b.kind) ||
        compareStrings(a.id, b.id),
    )
    .slice(0, cap);
}

interface EntityAccumulator {
  readonly kind: LibrarySearchEntityKind;
  readonly id: string;
  readonly matchedIn: Set<LibrarySearchMatchedIn>;
  fts: { score: number; chunkId: string | null } | null;
  vector: { score: number; chunkId: string | null } | null;
}

function pickBest(
  current: { score: number; chunkId: string | null } | null,
  score: number,
  chunkId: string | null,
  direction: ScoreDirection,
): { score: number; chunkId: string | null } {
  if (current === null || isBetter(score, current.score, direction)) {
    return { score, chunkId };
  }
  if (
    score === current.score &&
    chunkId !== null &&
    (current.chunkId === null || compareStrings(chunkId, current.chunkId) < 0)
  ) {
    return { score, chunkId };
  }
  return current;
}

export function rankLibraryEntities(
  candidates: readonly LibraryEntityCandidate[],
  options: { readonly requireFts: boolean },
): readonly RankedLibraryEntity[] {
  const entities = new Map<string, EntityAccumulator>();
  for (const row of candidates) {
    const score = usableScore(row.score);
    if (score === null) continue;
    const key = `${row.kind}:${row.id}`;
    const entity = entities.get(key) ?? {
      kind: row.kind,
      id: row.id,
      matchedIn: new Set<LibrarySearchMatchedIn>(),
      fts: null,
      vector: null,
    };
    entity.matchedIn.add(row.matchedIn);
    switch (row.signal) {
      case "fts":
        entity.fts = pickBest(entity.fts, score, row.chunkId, "desc");
        break;
      case "vector":
        entity.vector = pickBest(entity.vector, score, row.chunkId, "asc");
        break;
      default: {
        const unreachable: never = row.signal;
        return unreachable;
      }
    }
    entities.set(key, entity);
  }

  const kept = [...entities.entries()].filter(
    ([, entity]) => !options.requireFts || entity.fts !== null,
  );
  const ftsRanks = new Map(
    assignCompetitionRanks(
      kept.flatMap(([key, entity]) =>
        entity.fts === null ? [] : [{ id: key, score: entity.fts.score }],
      ),
      "desc",
    ).map((entry) => [entry.id, entry.rank]),
  );
  const vectorRanks = new Map(
    assignCompetitionRanks(
      kept.flatMap(([key, entity]) =>
        entity.vector === null ? [] : [{ id: key, score: entity.vector.score }],
      ),
      "asc",
    ).map((entry) => [entry.id, entry.rank]),
  );

  const ranked: RankedLibraryEntity[] = kept.map(([key, entity]) => {
    const ftsRank = ftsRanks.get(key);
    const vectorRank = vectorRanks.get(key);
    const score =
      (ftsRank === undefined
        ? 0
        : LIBRARY_FTS_WEIGHT / (LIBRARY_RRF_K + ftsRank)) +
      (vectorRank === undefined
        ? 0
        : LIBRARY_VECTOR_WEIGHT / (LIBRARY_RRF_K + vectorRank));
    return {
      kind: entity.kind,
      id: entity.id,
      score,
      sources: SIGNAL_ORDER.filter((signal) =>
        signal === "fts" ? entity.fts !== null : entity.vector !== null,
      ),
      matchedIn: MATCHED_IN_ORDER.filter((slice) =>
        entity.matchedIn.has(slice),
      ),
      ftsChunkId: entity.fts?.chunkId ?? null,
      vectorChunkId: entity.vector?.chunkId ?? null,
    };
  });
  return ranked.sort(compareLibraryEntities);
}

export function sortMatchedIn(
  slices: Iterable<LibrarySearchMatchedIn>,
): readonly LibrarySearchMatchedIn[] {
  const present = new Set(slices);
  return MATCHED_IN_ORDER.filter((slice) => present.has(slice));
}

export function pageLibraryEntities<T extends LibraryPagePosition>(
  ranked: readonly T[],
  after: LibraryPagePosition | null,
  limit: number,
): { readonly page: readonly T[]; readonly hasMore: boolean } {
  const start =
    after === null
      ? 0
      : ranked.findIndex((entity) => compareLibraryEntities(entity, after) > 0);
  const remaining = start === -1 ? [] : ranked.slice(start);
  return {
    page: remaining.slice(0, limit),
    hasMore: remaining.length > limit,
  };
}
