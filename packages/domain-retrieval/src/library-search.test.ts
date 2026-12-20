import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  bootSpaceDb,
  type SpaceClaims,
  type SpaceDb,
  withSpaceTransaction,
} from "@almetia/db";
import { AiError, AiService, FakeAiLayer } from "@almetia/domain-ai";
import { makeSpaceDbLayer } from "@almetia/runtime";
import {
  API_SCOPES,
  type ApiScope,
  decodeLibrarySearchCursor,
  encodeLibrarySearchCursor,
  type LibrarySearchEntityKind,
  type LibrarySearchHit,
  type LibrarySearchMode,
  type LibrarySearchOutput,
} from "@almetia/schemas";
import { sql } from "drizzle-orm";
import { Effect, Either, Layer } from "effect";
import { z } from "zod";
import type { LibrarySearchCursorStale, RetrievalError } from "./error";
import {
  ftsBranches,
  hnswVectorStatement,
  type LibrarySliceContext,
  libraryVectorSources,
  vectorCountStatement,
} from "./library-pipeline";
import {
  capBranchCandidates,
  extractQueryPhraseClauses,
  extractQuotedPhrases,
  hasPositiveSearchTerms,
  type LibraryEntityCandidate,
  pageLibraryEntities,
  planLibrarySlices,
  rankLibraryEntities,
  relaxClauseForTsv,
  type RankedLibraryEntity,
} from "./library-rank";
import { type LibrarySearchRequest, searchLibrary } from "./library-search";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const ALL_READ: readonly ApiScope[] = [
  "documents:read",
  "highlights:read",
  "brain:read",
  "source:read",
  "projects:read",
];

function vector(entries: Readonly<Record<number, number>>): number[] {
  return Array.from({ length: 1536 }, (_, index) => entries[index] ?? 0);
}

function vectorLiteral(values: readonly number[]): string {
  return `[${values.join(",")}]`;
}

const ZERO_TAIL_1534 = vectorLiteral(Array.from({ length: 1534 }, () => 0));
const MODES: readonly LibrarySearchMode[] = ["hybrid", "lexical"];
const ALL_KINDS: readonly LibrarySearchEntityKind[] = [
  "document",
  "highlight",
  "note",
];

interface RecordingAi {
  readonly layer: Layer.Layer<AiService>;
  readonly calls: string[][];
}

function recordingAi(
  behavior: "ok" | "fail" | "bad-dims" | "hang" | "hang-promise",
  embedding: readonly number[] = vector({ 0: 1 }),
): RecordingAi {
  const calls: string[][] = [];
  const layer = Layer.effect(
    AiService,
    Effect.map(AiService, (base) => ({
      ...base,
      embedTexts: (texts: readonly string[]) => {
        calls.push([...texts]);
        switch (behavior) {
          case "ok":
            return Effect.succeed(texts.map(() => [...embedding]));
          case "fail":
            return Effect.fail(
              new AiError({ operation: "embed", message: "gateway down" }),
            );
          case "bad-dims":
            return Effect.succeed(texts.map(() => [1, 0, 0]));
          case "hang":
            return Effect.never;
          case "hang-promise":
            return Effect.tryPromise({
              try: () => new Promise<readonly (readonly number[])[]>(() => {}),
              catch: () =>
                new AiError({ operation: "embed", message: "hung promise" }),
            });
          default: {
            const unreachable: never = behavior;
            return unreachable;
          }
        }
      },
    })),
  ).pipe(Layer.provide(FakeAiLayer));
  return { layer, calls };
}

type SearchResult = Either.Either<
  LibrarySearchOutput,
  RetrievalError | LibrarySearchCursorStale
>;

function runSearch(
  db: SpaceDb,
  request: LibrarySearchRequest,
  ai: RecordingAi = recordingAi("ok"),
): Promise<SearchResult> {
  return Effect.runPromise(
    Effect.either(
      searchLibrary(request).pipe(
        Effect.provide(Layer.merge(makeSpaceDbLayer(db), ai.layer)),
      ),
    ),
  );
}

async function searchOk(
  db: SpaceDb,
  request: LibrarySearchRequest,
  ai?: RecordingAi,
): Promise<LibrarySearchOutput> {
  const result = await runSearch(db, request, ai);
  if (Either.isLeft(result)) {
    throw new Error(
      `Expected success, got ${result.left._tag}: ${result.left.message}`,
    );
  }
  return result.right;
}

async function staleReason(
  db: SpaceDb,
  request: LibrarySearchRequest,
  ai?: RecordingAi,
): Promise<string> {
  const result = await runSearch(db, request, ai);
  if (Either.isRight(result)) return "success";
  return result.left._tag === "LibrarySearchCursorStale"
    ? result.left.reason
    : result.left._tag;
}

async function collectPages(
  db: SpaceDb,
  request: LibrarySearchRequest,
  ai?: RecordingAi,
): Promise<LibrarySearchOutput[]> {
  const pages: LibrarySearchOutput[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 500; guard += 1) {
    const page = await searchOk(
      db,
      cursor === undefined ? request : { ...request, cursor },
      ai,
    );
    pages.push(page);
    if (page.nextCursor === null) return pages;
    cursor = page.nextCursor;
  }
  throw new Error("Pagination did not terminate");
}

function hitKeys(hits: readonly LibrarySearchHit[]): string[] {
  return hits.map((hit) => `${hit.kind}:${hit.id}`);
}

function idsOf(
  output: LibrarySearchOutput,
  kind: LibrarySearchHit["kind"],
): string[] {
  return output.hits
    .filter((hit) => hit.kind === kind)
    .map((hit) => hit.id)
    .sort();
}

function hitById(output: LibrarySearchOutput, id: string): LibrarySearchHit {
  const hit = output.hits.find((candidate) => candidate.id === id);
  if (hit === undefined) throw new Error(`Missing hit ${id}`);
  return hit;
}

const IdRowSchema = z.object({ id: z.string() });

async function createOwner(
  db: SpaceDb,
): Promise<{ userId: string; spaceId: string }> {
  const userId = randomUUID();
  await db.client`insert into auth.users (id, email) values (${userId}, ${`library-${userId}@almetia.test`})`;
  const rows =
    await db.client`select id from public.spaces where owner_id = ${userId}`;
  const space = IdRowSchema.parse(rows[0]);
  return { userId, spaceId: space.id };
}

async function createGrant(
  db: SpaceDb,
  spaceId: string,
  operations: readonly ApiScope[],
  projectIds: readonly string[],
): Promise<string> {
  const tokenId = randomUUID();
  const grantId = randomUUID();
  await db.client`insert into private.api_tokens (id, space_id, name, token_hash, scopes) values
    (${tokenId}, ${spaceId}, 'Library PAT', ${createHash("sha256").update(tokenId).digest("hex")}, ${[...API_SCOPES]})`;
  await db.client`insert into public.agent_grants (id, space_id, api_token_id, label, operations, expires_at) values
    (${grantId}, ${spaceId}, ${tokenId}, 'Library Grant', ${[...operations]}, now() + interval '1 day')`;
  for (const projectId of projectIds) {
    await db.client`insert into public.agent_grant_projects (space_id, grant_id, project_id) values (${spaceId}, ${grantId}, ${projectId})`;
  }
  return grantId;
}

interface DocumentSeed {
  readonly title: string;
  readonly author?: string;
  readonly readingStatus?: string;
  readonly brainStatus?: string;
  readonly deleted?: boolean;
  readonly titleEmbedding?: readonly number[];
}

async function insertDocument(
  db: SpaceDb,
  spaceId: string,
  seed: DocumentSeed,
): Promise<string> {
  const id = randomUUID();
  const embedding =
    seed.titleEmbedding === undefined
      ? null
      : vectorLiteral(seed.titleEmbedding);
  await db.client`insert into public.documents (id, space_id, kind, title, author, reading_status, brain_status, deleted_at, title_embedding)
    values (${id}, ${spaceId}, 'web', ${seed.title}, ${seed.author ?? null}, ${seed.readingStatus ?? "inbox"}, ${seed.brainStatus ?? "none"},
      case when ${seed.deleted === true} then now() end, ${embedding}::extensions.vector)`;
  return id;
}

async function insertSnapshot(
  db: SpaceDb,
  spaceId: string,
  documentId: string,
  markdown: string,
  ageDays = 0,
): Promise<void> {
  await db.client`insert into public.document_snapshots (space_id, document_id, markdown_content, extracted_with, content_hash, captured_at)
    values (${spaceId}, ${documentId}, ${markdown}, 'defuddle', ${randomUUID()}, now() - make_interval(days => ${ageDays}))`;
}

interface ChunkSeed {
  readonly documentId?: string | null;
  readonly highlightId?: string | null;
  readonly noteId?: string | null;
  readonly content: string;
  readonly embedding?: readonly number[];
  readonly chunkIndex?: number;
}

async function insertChunk(
  db: SpaceDb,
  spaceId: string,
  seed: ChunkSeed,
): Promise<string> {
  const id = randomUUID();
  const embedding =
    seed.embedding === undefined ? null : vectorLiteral(seed.embedding);
  await db.client`insert into public.chunks (id, space_id, document_id, highlight_id, note_id, chunk_index, content, embedding)
    values (${id}, ${spaceId}, ${seed.documentId ?? null}, ${seed.highlightId ?? null}, ${seed.noteId ?? null},
      ${seed.chunkIndex ?? 0}, ${seed.content}, ${embedding}::extensions.vector)`;
  return id;
}

interface HighlightSeed {
  readonly documentId: string | null;
  readonly text: string;
  readonly note?: string;
  readonly provenance?: string;
  readonly attributedWork?: string;
}

async function insertHighlight(
  db: SpaceDb,
  spaceId: string,
  seed: HighlightSeed,
): Promise<string> {
  const id = randomUUID();
  await db.client`insert into public.highlights (id, space_id, document_id, text, note, provenance, attributed_work, content_hash)
    values (${id}, ${spaceId}, ${seed.documentId}, ${seed.text}, ${seed.note ?? null}, ${seed.provenance ?? null}, ${seed.attributedWork ?? null}, ${randomUUID()})`;
  return id;
}

async function insertNote(
  db: SpaceDb,
  spaceId: string,
  title: string,
  slug: string,
  body: string,
): Promise<string> {
  const id = randomUUID();
  await db.client`insert into public.notes (id, space_id, title, slug, body_markdown) values (${id}, ${spaceId}, ${title}, ${slug}, ${body})`;
  return id;
}

async function insertProject(
  db: SpaceDb,
  spaceId: string,
  name: string,
): Promise<string> {
  const id = randomUUID();
  await db.client`insert into public.projects (id, space_id, name) values (${id}, ${spaceId}, ${name})`;
  return id;
}

async function addItem(
  db: SpaceDb,
  spaceId: string,
  projectId: string,
  target: {
    readonly documentId?: string;
    readonly highlightId?: string;
    readonly noteId?: string;
  },
): Promise<void> {
  await db.client`insert into public.project_items (space_id, project_id, document_id, highlight_id, note_id)
    values (${spaceId}, ${projectId}, ${target.documentId ?? null}, ${target.highlightId ?? null}, ${target.noteId ?? null})`;
}

function ownerClaims(userId: string): SpaceClaims {
  return { userId, role: "authenticated" };
}

function agentClaims(userId: string, grantId: string): SpaceClaims {
  return { userId, role: "almetia_agent", grantId };
}

function candidate(
  overrides: Partial<LibraryEntityCandidate> &
    Pick<LibraryEntityCandidate, "id" | "signal" | "score">,
): LibraryEntityCandidate {
  return {
    kind: "document",
    matchedIn: "title",
    chunkId: null,
    ...overrides,
  };
}

describe("library-rank pure ranking", () => {
  test("weighted RRF uses k=60, fts=1.5 and vector=1.0 per entity", () => {
    const ranked = rankLibraryEntities(
      [
        candidate({ id: "a", signal: "fts", score: 0.9 }),
        candidate({ id: "a", signal: "vector", score: 0.2 }),
        candidate({ id: "b", signal: "fts", score: 0.5 }),
        candidate({ id: "c", signal: "vector", score: 0.05 }),
      ],
      { requireFts: false },
    );
    expect(ranked.map((entity) => [entity.id, entity.score])).toEqual([
      ["a", 1.5 / 61 + 1 / 62],
      ["b", 1.5 / 62],
      ["c", 1 / 61],
    ]);
    expect(ranked.map((entity) => entity.sources)).toEqual([
      ["fts", "vector"],
      ["fts"],
      ["vector"],
    ]);
  });

  test("competition ranks give tied scores the same rank and skip the next", () => {
    const ranked = rankLibraryEntities(
      [
        candidate({ id: "b", signal: "fts", score: 0.5 }),
        candidate({ id: "a", signal: "fts", score: 0.5 }),
        candidate({ id: "c", signal: "fts", score: 0.1 }),
      ],
      { requireFts: false },
    );
    expect(ranked.map((entity) => [entity.id, entity.score])).toEqual([
      ["a", 1.5 / 61],
      ["b", 1.5 / 61],
      ["c", 1.5 / 63],
    ]);
  });

  test("deduplicates chunks into one entity with the best chunk per signal", () => {
    const ranked = rankLibraryEntities(
      [
        candidate({
          id: "d",
          signal: "fts",
          score: 0.3,
          matchedIn: "body",
          chunkId: "c1",
        }),
        candidate({
          id: "d",
          signal: "fts",
          score: 0.7,
          matchedIn: "body",
          chunkId: "c2",
        }),
        candidate({ id: "d", signal: "fts", score: 0.1, matchedIn: "title" }),
        candidate({
          id: "d",
          signal: "vector",
          score: 0.4,
          matchedIn: "body",
          chunkId: "c3",
        }),
        candidate({
          id: "d",
          signal: "vector",
          score: 0.2,
          matchedIn: "body",
          chunkId: "c4",
        }),
        candidate({ id: "d", signal: "vector", score: null, chunkId: "c5" }),
      ],
      { requireFts: false },
    );
    expect(ranked).toEqual([
      {
        kind: "document",
        id: "d",
        score: 1.5 / 61 + 1 / 61,
        sources: ["fts", "vector"],
        matchedIn: ["title", "body"],
        ftsChunkId: "c2",
        vectorChunkId: "c4",
      },
    ]);
  });

  test("orders equal scores by kind then id and keeps the same order for any input order", () => {
    const input = [
      candidate({ id: "z", kind: "note", signal: "fts", score: 1 }),
      candidate({ id: "y", kind: "highlight", signal: "fts", score: 1 }),
      candidate({ id: "x", kind: "document", signal: "fts", score: 1 }),
      candidate({ id: "w", kind: "highlight", signal: "fts", score: 1 }),
    ];
    const expected = ["document:x", "highlight:w", "highlight:y", "note:z"];
    const forward = rankLibraryEntities(input, { requireFts: false });
    const backward = rankLibraryEntities([...input].reverse(), {
      requireFts: false,
    });
    expect(forward.map((e) => `${e.kind}:${e.id}`)).toEqual(expected);
    expect(backward).toEqual(forward);
  });

  test("quoted phrases keep only entities with an fts signal", () => {
    const ranked = rankLibraryEntities(
      [
        candidate({ id: "a", signal: "vector", score: 0.01 }),
        candidate({ id: "b", signal: "fts", score: 0.2 }),
      ],
      { requireFts: true },
    );
    expect(ranked.map((entity) => entity.id)).toEqual(["b"]);
  });

  test("pages are duplicate-free and identical across limits 1 to 50", () => {
    const candidates: LibraryEntityCandidate[] = [];
    for (let index = 0; index < 120; index += 1) {
      candidates.push(
        candidate({
          id: `id-${String(index).padStart(3, "0")}`,
          kind: index % 3 === 0 ? "note" : "document",
          signal: "fts",
          score: index % 7,
        }),
      );
    }
    const ranked = rankLibraryEntities(candidates, { requireFts: false });
    const expected = ranked.map((entity) => `${entity.kind}:${entity.id}`);
    for (let limit = 1; limit <= 50; limit += 1) {
      const seen: string[] = [];
      let after: RankedLibraryEntity | null = null;
      for (let guard = 0; guard < 200; guard += 1) {
        const {
          page,
          hasMore,
        }: {
          readonly page: readonly RankedLibraryEntity[];
          readonly hasMore: boolean;
        } = pageLibraryEntities(ranked, after, limit);
        seen.push(...page.map((entity) => `${entity.kind}:${entity.id}`));
        const last: RankedLibraryEntity | undefined = page.at(-1);
        if (!hasMore || last === undefined) break;
        after = last;
      }
      expect(seen).toEqual(expected);
    }
  });

  test("caps each branch at distinct entities after keeping the best row", () => {
    const rows: LibraryEntityCandidate[] = [];
    for (let index = 0; index < 250; index += 1) {
      rows.push(
        candidate({
          id: "big",
          signal: "vector",
          score: 0.001 + index / 1e6,
          matchedIn: "body",
          chunkId: `chunk-${index}`,
        }),
      );
    }
    for (let index = 0; index < 5; index += 1) {
      rows.push(
        candidate({
          id: `small-${index}`,
          signal: "vector",
          score: 0.5 + index / 10,
          matchedIn: "body",
          chunkId: `small-chunk-${index}`,
        }),
      );
    }
    const capped = capBranchCandidates(rows, 200);
    expect(capped.map((row) => [row.id, row.chunkId])).toEqual([
      ["big", "chunk-0"],
      ["small-0", "small-chunk-0"],
      ["small-1", "small-chunk-1"],
      ["small-2", "small-chunk-2"],
      ["small-3", "small-chunk-3"],
      ["small-4", "small-chunk-4"],
    ]);
    expect(capBranchCandidates(rows, 3).map((row) => row.id)).toEqual([
      "big",
      "small-0",
      "small-1",
    ]);
  });

  test("extracts balanced positive quoted phrases only", () => {
    expect(
      extractQuotedPhrases(
        'alpha "silver lantern" -"hidden words" "  spaced   out " "open',
      ),
    ).toEqual(["silver lantern", "spaced out"]);
    expect(extractQuotedPhrases('""')).toEqual([]);
    expect(
      extractQueryPhraseClauses(
        '"spaced repetition" "memory palace" OR "active recall" or palace',
      ).map(({ query, phrases }) => ({ query, phrases })),
    ).toEqual([
      {
        query: '"spaced repetition" "memory palace"',
        phrases: ["spaced repetition", "memory palace"],
      },
      { query: '"active recall"', phrases: ["active recall"] },
      { query: "palace", phrases: [] },
    ]);
    expect(
      extractQueryPhraseClauses(
        'OR "spaced repetition" -OR "active recall" "or" OR',
      ).map(({ query, phrases }) => ({ query, phrases })),
    ).toEqual([
      {
        query: '"spaced repetition" -OR "active recall" "or"',
        phrases: ["spaced repetition", "active recall", "or"],
      },
    ]);
  });

  test("detects positive search terms before any embedding call", () => {
    expect(hasPositiveSearchTerms("")).toBe(false);
    expect(hasPositiveSearchTerms("   ")).toBe(false);
    expect(hasPositiveSearchTerms("?! ... ,,")).toBe(false);
    expect(hasPositiveSearchTerms("-foo")).toBe(false);
    expect(hasPositiveSearchTerms('-foo -"bar baz"')).toBe(false);
    expect(hasPositiveSearchTerms("foo -bar")).toBe(true);
    expect(hasPositiveSearchTerms('"silver lantern"')).toBe(true);
    expect(hasPositiveSearchTerms("the and of")).toBe(true);
  });

  test("slice plan follows the scope admission matrix", () => {
    const plan = (scopes: readonly ApiScope[], extra = {}) =>
      planLibrarySlices({
        scopes: new Set(scopes),
        types: ALL_KINDS,
        brainStatuses: null,
        highlightOnly: false,
        ...extra,
      });
    const none = {
      docTitle: false,
      docBody: false,
      highlight: null,
      note: false,
    };
    expect(plan(["source:read"])).toEqual(none);
    expect(plan(["projects:read"])).toEqual(none);
    expect(plan(["documents:read"])).toEqual({ ...none, docTitle: true });
    expect(plan(["highlights:read", "source:read"])).toEqual({
      ...none,
      highlight: "highlights",
    });
    expect(plan(["brain:read"])).toEqual({
      ...none,
      highlight: "chunks",
      note: true,
    });
    expect(plan(["brain:read", "source:read"])).toEqual({
      ...none,
      docBody: true,
      highlight: "chunks",
      note: true,
    });
    expect(plan(["documents:read", "source:read", "highlights:read"])).toEqual({
      ...none,
      docTitle: true,
      docBody: true,
      highlight: "highlights",
    });
    expect(plan(["brain:read"], { brainStatuses: ["reference"] })).toEqual({
      ...none,
      highlight: "chunks",
    });
    expect(plan([...ALL_READ], { highlightOnly: true })).toEqual({
      ...none,
      highlight: "highlights",
    });
    expect(plan([...ALL_READ], { types: ["note"] })).toEqual({
      ...none,
      note: true,
    });
  });

  test("extractQueryPhraseClauses keeps more than 24 positive terms in positiveScanTerms", () => {
    const terms = Array.from(
      { length: 28 },
      (_, index) => `w${String(index + 1).padStart(2, "0")}`,
    );
    const clauses = extractQueryPhraseClauses(terms.join(" "));
    expect(clauses).toHaveLength(1);
    expect(clauses[0]?.positiveUnquotedTerms).toEqual(terms);
    expect(clauses[0]?.positiveScanTerms).toEqual(terms);
  });

  test("relaxClauseForTsv strips quoted negated phrases while keeping positive terms and unquoted negations", () => {
    const clauses = extractQueryPhraseClauses(
      '"edgealpha note" -excluded -"edgedelta note edgeeps" OR -"only negated"',
    );
    expect(clauses).toHaveLength(2);
    expect(clauses[0] ? relaxClauseForTsv(clauses[0]) : "").toBe(
      "edgealpha note -excluded",
    );
    expect(clauses[1] ? relaxClauseForTsv(clauses[1]) : "").toBe("");
  });
});

describe("searchLibrary [control:library-search-source-read-blind]", () => {
  let db: SpaceDb;
  let userId = "";
  let spaceId = "";
  let grantId = "";
  const bodyDocIds: string[] = [];

  beforeAll(async () => {
    db = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    ({ userId, spaceId } = await createOwner(db));
    const project = await insertProject(db, spaceId, "Blind");
    const titles = [
      "Quasar survey",
      "Quasar quasar notes",
      "Field quasar",
      "Unrelated almanac",
    ];
    for (const [index, title] of titles.entries()) {
      const id = await insertDocument(db, spaceId, {
        title,
        author: index === 0 ? "Quasar Author" : "Someone",
        titleEmbedding: vector({ 0: 1, [index + 1]: index + 1 }),
      });
      bodyDocIds.push(id);
      await addItem(db, spaceId, project, { documentId: id });
    }
    const highlight = await insertHighlight(db, spaceId, {
      documentId: bodyDocIds[0] ?? null,
      text: "A quasar highlight",
    });
    await insertChunk(db, spaceId, {
      documentId: bodyDocIds[0] ?? null,
      highlightId: highlight,
      content: "A quasar highlight",
      embedding: vector({ 0: 1, 9: 2 }),
    });
    grantId = await createGrant(
      db,
      spaceId,
      ["documents:read", "highlights:read", "brain:read", "projects:read"],
      [project],
    );
  });

  afterAll(async () => {
    await db.client`delete from auth.users where id = ${userId}`;
    await db.close();
  });

  test("hits, scores, ranks, snippets, masks and cursors ignore body chunks without source:read", async () => {
    const scopes: readonly ApiScope[] = [
      "documents:read",
      "highlights:read",
      "brain:read",
      "projects:read",
    ];
    const requests: LibrarySearchRequest[] = [];
    for (const mode of MODES) {
      for (const query of ["quasar", '"quasar survey"']) {
        requests.push({
          userId,
          spaceId,
          claims: ownerClaims(userId),
          scopes,
          query,
          mode,
          limit: 1,
        });
        requests.push({
          userId,
          spaceId,
          claims: agentClaims(userId, grantId),
          scopes,
          query,
          mode,
          limit: 2,
        });
      }
    }
    const before = await Promise.all(
      requests.map((request) => collectPages(db, request)),
    );

    for (const [index, documentId] of bodyDocIds.entries()) {
      await insertSnapshot(
        db,
        spaceId,
        documentId,
        `Quasar survey body quasar quasar ${index}`,
      );
      await insertChunk(db, spaceId, {
        documentId,
        content: `Quasar survey body quasar quasar ${index}`,
        embedding: vector({ 0: 1 }),
      });
    }

    const after = await Promise.all(
      requests.map((request) => collectPages(db, request)),
    );
    expect(after).toEqual(before);
    const firstHits = before.flatMap((pages) =>
      pages.flatMap((page) => page.hits),
    );
    expect(firstHits.length).toBeGreaterThan(0);
    for (const hit of firstHits) {
      if (hit.kind === "document") {
        expect(hit.snippetMasked).toBe(true);
        expect(hit.matchedIn).not.toContain("body");
      }
    }

    const withSource = await searchOk(db, {
      userId,
      spaceId,
      claims: ownerClaims(userId),
      scopes: [...scopes, "source:read"],
      query: "quasar",
      mode: "lexical",
      limit: 50,
    });
    const unrelated = hitById(withSource, bodyDocIds[3] ?? "");
    expect(unrelated.matchedIn).toEqual(["body"]);
    expect(unrelated.snippetMasked).toBe(false);
    expect(unrelated.snippet).toContain("<mark>");
  });
});

describe("searchLibrary [control:library-search-keyset]", () => {
  let db: SpaceDb;
  let userId = "";
  let spaceId = "";
  let grantId = "";
  const tiedIds: string[] = [];

  beforeAll(async () => {
    db = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    ({ userId, spaceId } = await createOwner(db));
    const rows = await db.client`
      insert into public.documents (space_id, kind, title)
      select ${spaceId}, 'web', 'Zephyr ledger' from generate_series(1, 201)
      returning id`;
    for (const row of rows) tiedIds.push(IdRowSchema.parse(row).id);
    tiedIds.sort();
    const project = await insertProject(db, spaceId, "Keyset");
    for (const id of tiedIds.slice(0, 3)) {
      await addItem(db, spaceId, project, { documentId: id });
    }
    grantId = await createGrant(db, spaceId, ["documents:read"], [project]);
  });

  afterAll(async () => {
    await db.client`delete from auth.users where id = ${userId}`;
    await db.close();
  });

  function base(): LibrarySearchRequest {
    return {
      userId,
      spaceId,
      scopes: ["documents:read", "projects:read"],
      query: "zephyr",
      mode: "lexical",
    };
  }

  test("201 tied entities page identically at limit 1 and 50 in lexical mode", async () => {
    const ai = recordingAi("ok");
    for (const limit of [1, 50]) {
      const pages = await collectPages(db, { ...base(), limit }, ai);
      const keys = pages.flatMap((page) => hitKeys(page.hits));
      expect(keys).toEqual(tiedIds.map((id) => `document:${id}`));
      expect(new Set(keys).size).toBe(201);
      expect(pages.at(-1)?.nextCursor).toBeNull();
      expect(pages.length).toBe(Math.ceil(201 / limit));
      for (const page of pages) {
        expect(page.requestedMode).toBe("lexical");
        expect(page.effectiveMode).toBe("lexical");
      }
    }
    expect(ai.calls).toEqual([]);
  }, 60_000);

  test("lexical and hybrid-fallback keyset pagination preserve exact float8 ties for non-dyadic Highlight and Note scores", async () => {
    const hlIds: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      const id = await insertHighlight(db, spaceId, {
        documentId: tiedIds[0] ?? null,
        text: "paginationtoken passage with weight b",
      });
      hlIds.push(id);
    }
    hlIds.sort();

    const noteIds: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const id = await insertNote(
        db,
        spaceId,
        "Note tie",
        `note-tie-${i}`,
        "notetietoken body with weight b",
      );
      noteIds.push(id);
    }
    noteIds.sort();

    for (const [mode, aiMode] of [
      ["lexical", "ok"],
      ["hybrid", "fail"],
    ] as const) {
      const ai = recordingAi(aiMode);
      const hlPages20 = await collectPages(
        db,
        {
          userId,
          spaceId,
          scopes: ALL_READ,
          query: "paginationtoken",
          types: ["highlight"],
          mode,
          limit: 20,
        },
        ai,
      );
      expect(hlPages20.flatMap((p) => idsOf(p, "highlight"))).toEqual(hlIds);

      const hlPages7 = await collectPages(
        db,
        {
          userId,
          spaceId,
          scopes: ALL_READ,
          query: "paginationtoken",
          types: ["highlight"],
          mode,
          limit: 7,
        },
        ai,
      );
      expect(hlPages7.flatMap((p) => idsOf(p, "highlight"))).toEqual(hlIds);

      const seenNotes: string[] = [];
      let cursor: string | undefined;
      for (let step = 0; step < 15; step += 1) {
        const page = await searchOk(
          db,
          {
            userId,
            spaceId,
            scopes: ALL_READ,
            query: "notetietoken",
            types: ["note"],
            mode,
            limit: 1,
            ...(cursor === undefined ? {} : { cursor }),
          },
          ai,
        );
        for (const hit of page.hits) seenNotes.push(hit.id);
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      expect(seenNotes).toEqual(noteIds);
    }
  });

  test("hybrid pages stay limit-invariant within the 200-entity branch bound", async () => {
    const ai = recordingAi("ok");
    const small = await collectPages(
      db,
      { ...base(), mode: "hybrid", limit: 7 },
      ai,
    );
    const large = await collectPages(
      db,
      { ...base(), mode: "hybrid", limit: 50 },
      ai,
    );
    const smallKeys = small.flatMap((page) => hitKeys(page.hits));
    expect(smallKeys).toEqual(large.flatMap((page) => hitKeys(page.hits)));
    expect(smallKeys).toEqual(
      tiedIds.slice(0, 200).map((id) => `document:${id}`),
    );
    expect(small.every((page) => page.effectiveMode === "hybrid")).toBe(true);
  }, 60_000);

  test("stale, mutated, cross-query and mode-shifted cursors fail closed", async () => {
    const first = await searchOk(db, { ...base(), limit: 5 });
    const cursor = first.nextCursor;
    if (cursor === null) throw new Error("Expected cursor");
    const decoded = decodeLibrarySearchCursor(cursor);
    if (decoded === null) throw new Error("Expected decodable cursor");

    expect(await staleReason(db, { ...base(), limit: 5, cursor })).toBe(
      "success",
    );
    expect(
      await staleReason(db, { ...base(), limit: 5, cursor: "not-a-cursor" }),
    ).toBe("invalid_cursor");
    expect(
      await staleReason(db, {
        ...base(),
        limit: 5,
        cursor: encodeLibrarySearchCursor({
          ...decoded,
          fingerprint: `${decoded.fingerprint}x`,
        }),
      }),
    ).toBe("fingerprint_mismatch");
    expect(
      await staleReason(db, { ...base(), query: "ledger", limit: 5, cursor }),
    ).toBe("fingerprint_mismatch");
    expect(
      await staleReason(db, {
        ...base(),
        readingStatuses: ["inbox"],
        limit: 5,
        cursor,
      }),
    ).toBe("fingerprint_mismatch");
    expect(
      await staleReason(db, { ...base(), query: "  ", limit: 5, cursor }),
    ).toBe("invalid_cursor");
    expect(
      await staleReason(
        db,
        { ...base(), mode: "hybrid", limit: 5, cursor },
        recordingAi("ok"),
      ),
    ).toBe("mode_mismatch");

    const hybridFirst = await searchOk(
      db,
      { ...base(), mode: "hybrid", limit: 5 },
      recordingAi("ok"),
    );
    const hybridCursor = hybridFirst.nextCursor;
    if (hybridCursor === null) throw new Error("Expected hybrid cursor");
    expect(
      await staleReason(
        db,
        { ...base(), mode: "hybrid", limit: 5, cursor: hybridCursor },
        recordingAi("fail"),
      ),
    ).toBe("mode_mismatch");
    expect(
      await staleReason(
        db,
        { ...base(), mode: "hybrid", limit: 5, cursor: hybridCursor },
        recordingAi("ok"),
      ),
    ).toBe("success");
  });

  test("a Project membership change invalidates an open cursor", async () => {
    const first = await searchOk(db, { ...base(), limit: 3 });
    const cursor = first.nextCursor;
    if (cursor === null) throw new Error("Expected cursor");
    const project = await insertProject(db, spaceId, "Membership edit");
    await addItem(db, spaceId, project, { documentId: tiedIds[10] ?? "" });
    expect(await staleReason(db, { ...base(), limit: 3, cursor })).toBe(
      "fingerprint_mismatch",
    );
  });

  test("inserting a matching Document between hybrid pages invalidates the open cursor instead of emitting duplicates", async () => {
    const ai = recordingAi("ok");
    const first = await searchOk(
      db,
      { ...base(), mode: "hybrid", limit: 5 },
      ai,
    );
    const cursor = first.nextCursor;
    if (cursor === null) throw new Error("Expected hybrid cursor");
    const insertedId = await insertDocument(db, spaceId, {
      title: "Zephyr ledger fresh arrival",
      titleEmbedding: vector({ 0: 1 }),
    });
    try {
      expect(
        await staleReason(
          db,
          { ...base(), mode: "hybrid", limit: 5, cursor },
          ai,
        ),
      ).toBe("fingerprint_mismatch");
    } finally {
      await db.client`delete from public.documents where id = ${insertedId}::uuid`;
    }
  });

  test("Highlight-only cursor invalidates on parent Document status, title, or soft-delete changes without leaking ungranted status", async () => {
    const ai = recordingAi("ok");
    const token = "hlparentcursor77";
    const docIds: string[] = [];
    const hlIds: string[] = [];
    const projId = await insertProject(db, spaceId, "HL Parent Cursor");
    let hlGrantId = "";
    try {
      for (let i = 0; i < 4; i += 1) {
        const docId = await insertDocument(db, spaceId, {
          title: `Parent Doc ${i}`,
          readingStatus: i === 0 ? "discarded" : "later",
          brainStatus: "evergreen",
        });
        docIds.push(docId);
        await addItem(db, spaceId, projId, { documentId: docId });
        const hlId = await insertHighlight(db, spaceId, {
          documentId: docId,
          text:
            i === 0
              ? `${token} ${token} ${token} restored champion`
              : `${token} regular item ${i}`,
        });
        hlIds.push(hlId);
        await insertChunk(db, spaceId, {
          documentId: docId,
          highlightId: hlId,
          content: `${token} item ${i}`,
          embedding: vector({ 0: i === 0 ? 1 : 0.9 - i * 0.1 }),
        });
      }
      hlGrantId = await createGrant(
        db,
        spaceId,
        ["documents:read", "highlights:read"],
        [projId],
      );

      const ownerReq = (): LibrarySearchRequest => ({
        userId,
        spaceId,
        scopes: ["documents:read", "highlights:read"],
        query: token,
        types: ["highlight"],
        mode: "hybrid",
        limit: 2,
      });
      const agentReq = (): LibrarySearchRequest => ({
        userId,
        spaceId,
        claims: agentClaims(userId, hlGrantId),
        scopes: ["documents:read", "highlights:read"],
        query: token,
        types: ["highlight"],
        mode: "hybrid",
        limit: 2,
      });
      const noDocsReq = (): LibrarySearchRequest => ({
        userId,
        spaceId,
        scopes: ["highlights:read"],
        query: token,
        types: ["highlight"],
        mode: "hybrid",
        limit: 2,
      });

      const ownerPage1 = await searchOk(db, ownerReq(), ai);
      const agentPage1 = await searchOk(db, agentReq(), ai);
      const noDocsPage1 = await searchOk(db, noDocsReq(), ai);
      if (
        ownerPage1.nextCursor === null ||
        agentPage1.nextCursor === null ||
        noDocsPage1.nextCursor === null
      ) {
        throw new Error("Expected Highlight cursors");
      }

      const restoredDoc = docIds[0] ?? "";
      await db.client`update public.documents set reading_status = 'later' where id = ${restoredDoc}::uuid`;

      expect(
        await staleReason(
          db,
          { ...ownerReq(), cursor: ownerPage1.nextCursor },
          ai,
        ),
      ).toBe("fingerprint_mismatch");
      expect(
        await staleReason(
          db,
          { ...agentReq(), cursor: agentPage1.nextCursor },
          ai,
        ),
      ).toBe("fingerprint_mismatch");
      expect(
        await staleReason(
          db,
          { ...noDocsReq(), cursor: noDocsPage1.nextCursor },
          ai,
        ),
      ).toBe("success");

      const lexicalPage1 = await searchOk(db, {
        ...ownerReq(),
        mode: "lexical",
      });
      if (lexicalPage1.nextCursor === null) {
        throw new Error("Expected lexical Highlight cursor");
      }
      await db.client`update public.documents set title = ${`Renamed ${token}`} where id = ${docIds[1] ?? ""}::uuid`;
      expect(
        await staleReason(db, {
          ...ownerReq(),
          mode: "lexical",
          cursor: lexicalPage1.nextCursor,
        }),
      ).toBe("fingerprint_mismatch");

      await db.client`update public.documents set deleted_at = now() where id = ${restoredDoc}::uuid`;
      expect(
        await staleReason(
          db,
          { ...noDocsReq(), cursor: noDocsPage1.nextCursor },
          ai,
        ),
      ).toBe("fingerprint_mismatch");
    } finally {
      if (hlGrantId !== "") {
        await db.client`delete from public.agent_grants where id = ${hlGrantId}::uuid`;
      }
      await db.client`delete from public.projects where id = ${projId}::uuid`;
      for (const hlId of hlIds) {
        await db.client`delete from public.highlights where id = ${hlId}::uuid`;
      }
      for (const docId of docIds) {
        await db.client`delete from public.documents where id = ${docId}::uuid`;
      }
    }
  });

  test("body-only cursor without documents:read invalidates when a Document crosses triage or brain eligibility", async () => {
    const ai = recordingAi("ok");
    const token = "bodyonlycursor88";
    const docIds: string[] = [];
    const projId = await insertProject(db, spaceId, "Body Only Cursor");
    let bodyGrantId = "";
    try {
      for (let i = 0; i < 4; i += 1) {
        const docId = await insertDocument(db, spaceId, {
          title: `Body Only Doc ${i}`,
          readingStatus: i === 0 ? "discarded" : "later",
          brainStatus: "evergreen",
        });
        docIds.push(docId);
        await addItem(db, spaceId, projId, { documentId: docId });
        const body =
          i === 0
            ? `${token} ${token} ${token} restored body`
            : `${token} regular body ${i}`;
        await insertSnapshot(db, spaceId, docId, body);
        await insertChunk(db, spaceId, {
          documentId: docId,
          chunkIndex: 0,
          content: body,
          embedding: vector({ 0: i === 0 ? 1 : 0.9 - i * 0.1 }),
        });
      }
      bodyGrantId = await createGrant(
        db,
        spaceId,
        ["brain:read", "source:read"],
        [projId],
      );

      const agentReq = (): LibrarySearchRequest => ({
        userId,
        spaceId,
        claims: agentClaims(userId, bodyGrantId),
        scopes: ["brain:read", "source:read"],
        query: token,
        types: ["document"],
        mode: "hybrid",
        limit: 2,
      });
      const ownerBodyOnlyReq = (): LibrarySearchRequest => ({
        userId,
        spaceId,
        scopes: ["brain:read", "source:read"],
        query: token,
        types: ["document"],
        mode: "hybrid",
        limit: 2,
      });

      const agentPage1 = await searchOk(db, agentReq(), ai);
      const ownerPage1 = await searchOk(db, ownerBodyOnlyReq(), ai);
      if (agentPage1.nextCursor === null || ownerPage1.nextCursor === null) {
        throw new Error("Expected body-only cursors");
      }

      const restoredDoc = docIds[0] ?? "";
      const swappedDoc = docIds[3] ?? "";
      await db.client`update public.documents set reading_status = 'later' where id = ${restoredDoc}::uuid`;
      await db.client`update public.documents set reading_status = 'discarded' where id = ${swappedDoc}::uuid`;

      expect(
        await staleReason(
          db,
          { ...agentReq(), cursor: agentPage1.nextCursor },
          ai,
        ),
      ).toBe("fingerprint_mismatch");
      expect(
        await staleReason(
          db,
          { ...ownerBodyOnlyReq(), cursor: ownerPage1.nextCursor },
          ai,
        ),
      ).toBe("fingerprint_mismatch");
    } finally {
      if (bodyGrantId !== "") {
        await db.client`delete from public.agent_grants where id = ${bodyGrantId}::uuid`;
      }
      await db.client`delete from public.projects where id = ${projId}::uuid`;
      for (const docId of docIds) {
        await db.client`delete from public.documents where id = ${docId}::uuid`;
      }
    }
  });

  test("explicit lexical mode never embeds and AI failure degrades hybrid to lexical", async () => {
    const lexicalAi = recordingAi("ok");
    await searchOk(db, { ...base(), limit: 3 }, lexicalAi);
    expect(lexicalAi.calls).toEqual([]);

    const failures: readonly ("fail" | "bad-dims")[] = ["fail", "bad-dims"];
    for (const behavior of failures) {
      const ai = recordingAi(behavior);
      const degraded = await searchOk(
        db,
        { ...base(), mode: "hybrid", limit: 3 },
        ai,
      );
      expect(ai.calls).toEqual([["zephyr"]]);
      expect(degraded.requestedMode).toBe("hybrid");
      expect(degraded.effectiveMode).toBe("lexical");
      expect(hitKeys(degraded.hits)).toEqual(
        tiedIds.slice(0, 3).map((id) => `document:${id}`),
      );
    }
  });

  test("an inactive Agent Grant fails closed with a cursor and returns nothing without one", async () => {
    const claims = agentClaims(userId, grantId);
    const request: LibrarySearchRequest = {
      ...base(),
      claims,
      scopes: ["documents:read"],
      limit: 1,
    };
    const first = await searchOk(db, request);
    expect(first.hits).toHaveLength(1);
    const cursor = first.nextCursor;
    if (cursor === null) throw new Error("Expected agent cursor");
    await db.client`update public.agent_grants set revoked_at = now() where id = ${grantId}`;
    expect(await staleReason(db, { ...request, cursor })).toBe(
      "inactive_visibility",
    );
    const empty = await searchOk(db, request);
    expect(empty.hits).toEqual([]);
    expect(empty.nextCursor).toBeNull();
  });

  test("rejects a limit outside 1 to 100", async () => {
    expect(await staleReason(db, { ...base(), limit: 0 })).toBe(
      "RetrievalError",
    );
    expect(await staleReason(db, { ...base(), limit: 101 })).toBe(
      "RetrievalError",
    );
    expect(await staleReason(db, { ...base(), limit: 100 })).toBe("success");
  });
});

describe("searchLibrary [control:library-search-owner-pat-scopes]", () => {
  let db: SpaceDb;
  let userId = "";
  let spaceId = "";
  const ids = {
    inbox: "",
    archived: "",
    discarded: "",
    deleted: "",
    evergreen: "",
    bodyOnly: "",
    hInbox: "",
    hDeletedParent: "",
    hDiscardedParent: "",
    hStandalone: "",
    hEvergreen: "",
    note: "",
  };
  const grants: Record<string, string> = {};

  beforeAll(async () => {
    db = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    ({ userId, spaceId } = await createOwner(db));
    ids.inbox = await insertDocument(db, spaceId, {
      title: "Nebula inbox atlas",
      author: "Inbox Author",
    });
    ids.archived = await insertDocument(db, spaceId, {
      title: "Nebula archived atlas",
      readingStatus: "archived",
    });
    ids.discarded = await insertDocument(db, spaceId, {
      title: "Nebula discarded atlas",
      readingStatus: "discarded",
    });
    ids.deleted = await insertDocument(db, spaceId, {
      title: "Nebula deleted atlas",
      deleted: true,
    });
    ids.evergreen = await insertDocument(db, spaceId, {
      title: "Nebula evergreen atlas",
      readingStatus: "later",
      brainStatus: "evergreen",
    });
    ids.bodyOnly = await insertDocument(db, spaceId, {
      title: "Quiet report",
    });
    const bodies: readonly (readonly [string, string])[] = [
      [ids.inbox, "Nebula body inbox text"],
      [ids.bodyOnly, "A nebula hidden body passage"],
    ];
    for (const [documentId, body] of bodies) {
      await insertSnapshot(db, spaceId, documentId, body);
      await insertChunk(db, spaceId, { documentId, content: body });
    }
    const highlightSeeds: readonly (readonly [
      keyof typeof ids,
      string | null,
      string,
    ])[] = [
      ["hInbox", ids.inbox, "nebula highlight on inbox"],
      ["hDeletedParent", ids.deleted, "nebula highlight deleted parent"],
      ["hDiscardedParent", ids.discarded, "nebula highlight discarded parent"],
      ["hStandalone", null, "nebula standalone proverb"],
      ["hEvergreen", ids.evergreen, "nebula highlight evergreen"],
    ];
    for (const [key, documentId, text] of highlightSeeds) {
      const id = await insertHighlight(db, spaceId, {
        documentId,
        text,
        ...(documentId === null
          ? { provenance: "verified", attributedWork: "Sayings" }
          : {}),
      });
      ids[key] = id;
      await insertChunk(db, spaceId, {
        documentId,
        highlightId: id,
        content: text,
      });
    }
    ids.note = await insertNote(
      db,
      spaceId,
      "Nebula note",
      "nebula-note",
      "Nebula thoughts",
    );
    await insertChunk(db, spaceId, {
      noteId: ids.note,
      content: "Nebula thoughts",
    });

    const everything = await insertProject(db, spaceId, "Everything");
    for (const documentId of [
      ids.inbox,
      ids.archived,
      ids.discarded,
      ids.deleted,
      ids.evergreen,
      ids.bodyOnly,
    ]) {
      await addItem(db, spaceId, everything, { documentId });
    }
    await addItem(db, spaceId, everything, { highlightId: ids.hStandalone });
    await addItem(db, spaceId, everything, { noteId: ids.note });
    for (const scopes of [
      ["documents:read", "highlights:read", "brain:read"],
      ["brain:read"],
      ["highlights:read"],
      ["brain:read", "source:read"],
    ] satisfies ApiScope[][]) {
      grants[scopes.join(",")] = await createGrant(db, spaceId, scopes, [
        everything,
      ]);
    }
  });

  afterAll(async () => {
    await db.client`delete from auth.users where id = ${userId}`;
    await db.close();
  });

  function ownerSearch(
    scopes: readonly ApiScope[],
    extra: Partial<LibrarySearchRequest> = {},
  ): Promise<LibrarySearchOutput> {
    return searchOk(db, {
      userId,
      spaceId,
      scopes,
      query: "nebula",
      mode: "lexical",
      limit: 50,
      ...extra,
    });
  }

  function agentSearch(
    scopes: readonly ApiScope[],
    extra: Partial<LibrarySearchRequest> = {},
  ): Promise<LibrarySearchOutput> {
    const grantId = grants[scopes.join(",")];
    if (grantId === undefined) throw new Error("Missing grant");
    return searchOk(db, {
      userId,
      spaceId,
      claims: agentClaims(userId, grantId),
      scopes,
      query: "nebula",
      mode: "lexical",
      limit: 50,
      ...extra,
    });
  }

  test("documents:read alone returns masked title hits for live non-discarded Documents", async () => {
    const output = await ownerSearch(["documents:read"]);
    expect(output.hits.every((hit) => hit.kind === "document")).toBe(true);
    expect(idsOf(output, "document")).toEqual(
      [ids.inbox, ids.archived, ids.evergreen].sort(),
    );
    const inbox = hitById(output, ids.inbox);
    expect(inbox).toMatchObject({
      title: "Nebula inbox atlas",
      snippetMasked: true,
      matchedIn: ["title"],
      sources: ["fts"],
      appUrl: `/documents/${ids.inbox}`,
      citation: {
        kind: "document",
        documentId: ids.inbox,
        title: "Nebula inbox atlas",
        author: "Inbox Author",
        projectIds: [],
      },
    });
    expect(inbox.snippet).toContain("<mark>Nebula</mark>");
  });

  test("Highlight links use the scoped parent and open the saved passage [control:search-passage]", async () => {
    const output = await ownerSearch(["highlights:read"]);
    expect(output.hits.every((hit) => hit.kind === "highlight")).toBe(true);
    expect(idsOf(output, "highlight")).toEqual(
      [
        ids.hInbox,
        ids.hStandalone,
        ids.hEvergreen,
        ids.hDiscardedParent,
      ].sort(),
    );
    const inbox = hitById(output, ids.hInbox);
    expect(inbox).toMatchObject({
      title: null,
      appUrl: `/highlights/${ids.hInbox}`,
      snippetMasked: false,
      citation: {
        kind: "highlight",
        documentId: null,
        documentTitle: null,
        documentAuthor: null,
        canonicalUrl: null,
      },
    });
    expect(hitById(output, ids.hStandalone)).toMatchObject({
      title: "Sayings",
      appUrl: `/highlights/${ids.hStandalone}`,
      citation: { provenance: "verified", attributedWork: "Sayings" },
    });
    const withDocuments = await ownerSearch([
      "highlights:read",
      "documents:read",
    ]);
    expect(hitById(withDocuments, ids.hInbox)).toMatchObject({
      title: "Nebula inbox atlas",
      appUrl: `/documents/${ids.inbox}?highlight=${ids.hInbox}`,
      citation: {
        documentId: ids.inbox,
        documentTitle: "Nebula inbox atlas",
        documentAuthor: "Inbox Author",
      },
    });
  });

  test("brain:read alone returns Highlight chunks and Notes without Highlight metadata", async () => {
    for (const search of [ownerSearch, agentSearch]) {
      const output = await search(["brain:read"]);
      expect(idsOf(output, "document")).toEqual([]);
      expect(idsOf(output, "highlight")).toEqual(
        [
          ids.hInbox,
          ids.hStandalone,
          ids.hEvergreen,
          ...(search === ownerSearch ? [ids.hDiscardedParent] : []),
        ].sort(),
      );
      expect(idsOf(output, "note")).toEqual([ids.note]);
      expect(hitById(output, ids.hStandalone)).toMatchObject({
        title: null,
        appUrl: null,
        snippet: "<mark>nebula</mark> standalone proverb",
        citation: {
          documentId: null,
          documentTitle: null,
          provenance: null,
          attributedWork: null,
        },
      });
      expect(hitById(output, ids.note)).toMatchObject({
        title: "Nebula note",
        appUrl: `/notes/${ids.note}`,
        citation: { kind: "note", title: "Nebula note", slug: "nebula-note" },
      });
    }
  });

  test("source:read alone and highlights:read plus source:read never return Document bodies", async () => {
    expect((await ownerSearch(["source:read"])).hits).toEqual([]);
    const highlightAndSource = await ownerSearch([
      "highlights:read",
      "source:read",
    ]);
    expect(idsOf(highlightAndSource, "document")).toEqual([]);
    expect(idsOf(highlightAndSource, "highlight")).toEqual(
      [
        ids.hInbox,
        ids.hStandalone,
        ids.hEvergreen,
        ids.hDiscardedParent,
      ].sort(),
    );
  });

  test("brain:read plus source:read returns body hits without Document metadata", async () => {
    for (const output of [
      await ownerSearch(["brain:read", "source:read"]),
      await agentSearch(["brain:read", "source:read"]),
    ]) {
      expect(idsOf(output, "document")).toEqual(
        [ids.inbox, ids.bodyOnly].sort(),
      );
      expect(hitById(output, ids.bodyOnly)).toMatchObject({
        title: null,
        appUrl: null,
        snippetMasked: false,
        matchedIn: ["body"],
        citation: {
          kind: "document",
          documentId: ids.bodyOnly,
          title: null,
          author: null,
          canonicalUrl: null,
        },
      });
    }
    const withDocuments = await ownerSearch(["documents:read", "source:read"]);
    expect(hitById(withDocuments, ids.bodyOnly)).toMatchObject({
      title: "Quiet report",
      matchedIn: ["body"],
    });
    expect(hitById(withDocuments, ids.inbox).matchedIn).toEqual([
      "title",
      "body",
    ]);
  });

  test("reading and Brain State filters apply where each record has that state", async () => {
    const scopes: ApiScope[] = [
      "documents:read",
      "highlights:read",
      "brain:read",
    ];
    for (const search of [ownerSearch, agentSearch]) {
      const discarded = await search(scopes, {
        readingStatuses: ["discarded"],
      });
      expect(idsOf(discarded, "document")).toEqual(
        search === ownerSearch ? [ids.discarded] : [],
      );
      expect(idsOf(discarded, "highlight")).toEqual(
        search === ownerSearch
          ? [ids.hDiscardedParent, ids.hStandalone].sort()
          : [ids.hStandalone],
      );
      expect(idsOf(discarded, "note")).toEqual([ids.note]);

      const evergreen = await search(scopes, { brainStatuses: ["evergreen"] });
      expect(idsOf(evergreen, "document")).toEqual([ids.evergreen]);
      expect(idsOf(evergreen, "highlight")).toEqual(
        [ids.hEvergreen, ids.hStandalone].sort(),
      );
      expect(idsOf(evergreen, "note")).toEqual([ids.note]);

      const none = await search(scopes, { brainStatuses: ["none"] });
      expect(idsOf(none, "document")).toEqual([ids.inbox, ids.archived].sort());
      expect(idsOf(none, "highlight")).toEqual(
        [ids.hInbox, ids.hStandalone].sort(),
      );
      expect(idsOf(none, "note")).toEqual([]);

      const origin = await search(scopes, { highlightOrigin: "standalone" });
      expect(hitKeys(origin.hits)).toEqual([`highlight:${ids.hStandalone}`]);
      const provenance = await search(scopes, {
        highlightProvenance: "verified",
      });
      expect(hitKeys(provenance.hits)).toEqual([
        `highlight:${ids.hStandalone}`,
      ]);
    }
  });

  test("an agent with highlights:read alone ignores parent status filters and hides parent metadata", async () => {
    const output = await agentSearch(["highlights:read"], {
      readingStatuses: ["discarded"],
    });
    expect(idsOf(output, "highlight")).toEqual(
      [ids.hInbox, ids.hStandalone, ids.hEvergreen].sort(),
    );
    expect(hitById(output, ids.hInbox)).toMatchObject({
      title: null,
      citation: { documentId: null, documentTitle: null },
    });
  });

  test("status filters never leak reading_status or brain_status of an unreadable or ungranted parent Document", async () => {
    const sharedProject = await insertProject(db, spaceId, "Shared Direct");
    const privateProject = await insertProject(db, spaceId, "Private Parent");
    const grantedArchivedDoc = await insertDocument(db, spaceId, {
      title: "Granted archived reference doc",
      readingStatus: "archived",
      brainStatus: "reference",
    });
    const grantedInboxDoc = await insertDocument(db, spaceId, {
      title: "Granted inbox none doc",
      readingStatus: "inbox",
      brainStatus: "none",
    });
    await addItem(db, spaceId, sharedProject, {
      documentId: grantedArchivedDoc,
    });
    await addItem(db, spaceId, sharedProject, {
      documentId: grantedInboxDoc,
    });
    const grantedArchivedHl = await insertHighlight(db, spaceId, {
      documentId: grantedArchivedDoc,
      text: "Granted archived p1oracle passage",
    });
    const grantedInboxHl = await insertHighlight(db, spaceId, {
      documentId: grantedInboxDoc,
      text: "Granted inbox p1oracle passage",
    });
    await insertChunk(db, spaceId, {
      documentId: grantedArchivedDoc,
      highlightId: grantedArchivedHl,
      content: "Granted archived p1oracle passage",
    });
    await insertChunk(db, spaceId, {
      documentId: grantedInboxDoc,
      highlightId: grantedInboxHl,
      content: "Granted inbox p1oracle passage",
    });

    const privateParentDoc = await insertDocument(db, spaceId, {
      title: "Secret archived reference doc",
      readingStatus: "archived",
      brainStatus: "reference",
    });
    await addItem(db, spaceId, privateProject, {
      documentId: privateParentDoc,
    });
    const directlySharedHighlight = await insertHighlight(db, spaceId, {
      documentId: privateParentDoc,
      text: "Direct shared oracleprobe passage",
    });
    await insertChunk(db, spaceId, {
      documentId: privateParentDoc,
      highlightId: directlySharedHighlight,
      content: "Direct shared oracleprobe passage",
    });
    await addItem(db, spaceId, sharedProject, {
      highlightId: directlySharedHighlight,
    });
    const discardedPrivateParent = await insertDocument(db, spaceId, {
      title: "Secret discarded parent doc",
      readingStatus: "discarded",
      brainStatus: "none",
    });
    await addItem(db, spaceId, privateProject, {
      documentId: discardedPrivateParent,
    });
    const discardedDirectlyShared = await insertHighlight(db, spaceId, {
      documentId: discardedPrivateParent,
      text: "Direct shared oracleprobe discarded passage",
    });
    await insertChunk(db, spaceId, {
      documentId: discardedPrivateParent,
      highlightId: discardedDirectlyShared,
      content: "Direct shared oracleprobe discarded passage",
    });
    await addItem(db, spaceId, sharedProject, {
      highlightId: discardedDirectlyShared,
    });

    const expectedBothDirect = [
      directlySharedHighlight,
      discardedDirectlyShared,
    ].sort();
    const expectedBothGranted = [grantedArchivedHl, grantedInboxHl].sort();
    const probes: readonly Partial<
      Pick<LibrarySearchRequest, "readingStatuses" | "brainStatuses">
    >[] = [
      { readingStatuses: ["inbox"] },
      { readingStatuses: ["archived"] },
      { readingStatuses: ["discarded"] },
      { brainStatuses: ["evergreen"] },
      { brainStatuses: ["reference"] },
      { brainStatuses: ["none"] },
    ];

    for (const scopes of [
      ["documents:read", "highlights:read", "projects:read"],
      ["highlights:read", "source:read"],
      ["highlights:read"],
      ["brain:read"],
    ] as readonly (readonly ApiScope[])[]) {
      const grant = await createGrant(db, spaceId, scopes, [sharedProject]);
      for (const overrides of probes) {
        const directRes = await searchOk(db, {
          userId,
          spaceId,
          claims: agentClaims(userId, grant),
          scopes,
          query: "oracleprobe",
          types: ["highlight"],
          mode: "lexical",
          limit: 20,
          ...overrides,
        });
        expect(idsOf(directRes, "highlight")).toEqual(expectedBothDirect);

        if (!scopes.includes("documents:read")) {
          const grantedRes = await searchOk(db, {
            userId,
            spaceId,
            claims: agentClaims(userId, grant),
            scopes,
            query: "p1oracle",
            types: ["highlight"],
            mode: "lexical",
            limit: 20,
            ...overrides,
          });
          expect(idsOf(grantedRes, "highlight")).toEqual(expectedBothGranted);
        }
      }
    }

    for (const ownerScopes of [["highlights:read"], ["brain:read"]] as const) {
      for (const overrides of probes) {
        const ownerRes = await searchOk(db, {
          userId,
          spaceId,
          scopes: ownerScopes,
          query: "p1oracle",
          types: ["highlight"],
          mode: "lexical",
          limit: 20,
          ...overrides,
        });
        expect(idsOf(ownerRes, "highlight")).toEqual(expectedBothGranted);
      }
    }
  });

  test("builds absolute portal URLs without trailing slashes", async () => {
    const output = await ownerSearch(["documents:read"], {
      portalBaseUrl: "https://app.almetia.test///",
    });
    expect(hitById(output, ids.inbox).appUrl).toBe(
      `https://app.almetia.test/documents/${ids.inbox}`,
    );
  });
});

describe("searchLibrary [control:library-search-project-no-oracle]", () => {
  let db: SpaceDb;
  let userId = "";
  let spaceId = "";
  let otherUserId = "";
  let otherProject = "";
  const projects = { a: "", b: "", c: "" };
  const docs = { a: "", b: "", c: "", abc: "" };
  let grantWithProjects = "";
  let grantWithoutProjects = "";

  beforeAll(async () => {
    db = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    ({ userId, spaceId } = await createOwner(db));
    const other = await createOwner(db);
    otherUserId = other.userId;
    otherProject = await insertProject(db, other.spaceId, "Other Space");
    projects.a = await insertProject(db, spaceId, "A");
    projects.b = await insertProject(db, spaceId, "B");
    projects.c = await insertProject(db, spaceId, "C");
    docs.a = await insertDocument(db, spaceId, { title: "Orchid alpha" });
    docs.b = await insertDocument(db, spaceId, { title: "Orchid beta" });
    docs.c = await insertDocument(db, spaceId, { title: "Orchid gamma" });
    docs.abc = await insertDocument(db, spaceId, { title: "Orchid shared" });
    await addItem(db, spaceId, projects.a, { documentId: docs.a });
    await addItem(db, spaceId, projects.b, { documentId: docs.b });
    await addItem(db, spaceId, projects.c, { documentId: docs.c });
    for (const project of [projects.a, projects.b, projects.c]) {
      await addItem(db, spaceId, project, { documentId: docs.abc });
    }
    grantWithProjects = await createGrant(
      db,
      spaceId,
      ["documents:read", "projects:read"],
      [projects.a, projects.b],
    );
    grantWithoutProjects = await createGrant(
      db,
      spaceId,
      ["documents:read"],
      [projects.a, projects.b],
    );
  });

  afterAll(async () => {
    await db.client`delete from auth.users where id in (${userId}, ${otherUserId})`;
    await db.close();
  });

  function agentSearch(
    grantId: string,
    scopes: readonly ApiScope[],
    projectIds?: readonly string[],
  ): Promise<SearchResult> {
    return runSearch(db, {
      userId,
      spaceId,
      claims: agentClaims(userId, grantId),
      scopes,
      query: "orchid",
      mode: "lexical",
      limit: 50,
      ...(projectIds === undefined ? {} : { projectIds }),
    });
  }

  function okIds(result: SearchResult): string[] {
    if (Either.isLeft(result)) throw new Error(result.left._tag);
    return idsOf(result.right, "document");
  }

  test("intersects requested Projects with granted Projects without an error oracle", async () => {
    const scopes: ApiScope[] = ["documents:read", "projects:read"];
    const search = (projectIds?: readonly string[]) =>
      agentSearch(grantWithProjects, scopes, projectIds);
    expect(okIds(await search())).toEqual([docs.a, docs.b, docs.abc].sort());
    expect(okIds(await search([projects.a]))).toEqual(
      [docs.a, docs.abc].sort(),
    );
    expect(okIds(await search([projects.a, projects.c]))).toEqual(
      [docs.a, docs.abc].sort(),
    );
    expect(okIds(await search([projects.c]))).toEqual([]);
    expect(okIds(await search([randomUUID()]))).toEqual([]);
    expect(okIds(await search([otherProject]))).toEqual([]);

    const unfiltered = await search();
    if (Either.isLeft(unfiltered)) throw new Error("Expected success");
    expect(hitById(unfiltered.right, docs.abc).citation.projectIds).toEqual(
      [projects.a, projects.b].sort(),
    );
  });

  test("without projects:read a Project filter returns nothing and citations hide Projects", async () => {
    expect(
      okIds(
        await agentSearch(
          grantWithoutProjects,
          ["documents:read"],
          [projects.a],
        ),
      ),
    ).toEqual([]);
    const unfiltered = await agentSearch(grantWithoutProjects, [
      "documents:read",
    ]);
    if (Either.isLeft(unfiltered)) throw new Error("Expected success");
    expect(hitById(unfiltered.right, docs.abc).citation.projectIds).toEqual([]);

    const owner = await searchOk(db, {
      userId,
      spaceId,
      scopes: ["documents:read"],
      query: "orchid",
      mode: "lexical",
      projectIds: [projects.a],
    });
    expect(owner.hits).toEqual([]);
    const ownerScoped = await searchOk(db, {
      userId,
      spaceId,
      scopes: ["documents:read", "projects:read"],
      query: "orchid",
      mode: "lexical",
      projectIds: [projects.c, otherProject],
    });
    expect(idsOf(ownerScoped, "document")).toEqual([docs.c, docs.abc].sort());
    expect(hitById(ownerScoped, docs.abc).citation.projectIds).toEqual(
      [projects.a, projects.b, projects.c].sort(),
    );
  });
});

describe("searchLibrary [control:library-search-phrase-fts]", () => {
  let db: SpaceDb;
  let userId = "";
  let spaceId = "";
  const ids = {
    crossChunk: "",
    superseded: "",
    reversed: "",
    separated: "",
    boundary: "",
    vectorOnly: "",
    note: "",
  };

  beforeAll(async () => {
    db = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    ({ userId, spaceId } = await createOwner(db));
    ids.crossChunk = await insertDocument(db, spaceId, {
      title: "Harbor guide",
    });
    await insertSnapshot(
      db,
      spaceId,
      ids.crossChunk,
      "Intro. The silver\nlantern harbor glows at night. End.",
    );
    await insertChunk(db, spaceId, {
      documentId: ids.crossChunk,
      content: "Intro. The silver",
      chunkIndex: 0,
    });
    await insertChunk(db, spaceId, {
      documentId: ids.crossChunk,
      content: "The silver lantern harbor glows at night. End.",
      chunkIndex: 1,
    });

    ids.superseded = await insertDocument(db, spaceId, {
      title: "Kitchen notes",
    });
    await insertSnapshot(
      db,
      spaceId,
      ids.superseded,
      "copper kettle drum song",
      2,
    );
    await insertSnapshot(
      db,
      spaceId,
      ids.superseded,
      "a different body about kettles",
    );
    await insertChunk(db, spaceId, {
      documentId: ids.superseded,
      content: "copper kettle drum song",
    });

    const misplaced: readonly (readonly ["reversed" | "separated", string])[] =
      [
        ["reversed", "harbor lantern silver"],
        ["separated", "silver old lantern harbor"],
      ];
    for (const [key, body] of misplaced) {
      ids[key] = await insertDocument(db, spaceId, { title: "Misc" });
      await insertSnapshot(db, spaceId, ids[key], body);
      await insertChunk(db, spaceId, { documentId: ids[key], content: body });
    }

    ids.boundary = await insertDocument(db, spaceId, {
      title: "Granite",
      author: "Falcon",
    });
    ids.vectorOnly = await insertDocument(db, spaceId, {
      title: "Unrelated topic",
      titleEmbedding: vector({ 0: 1 }),
    });
    ids.note = await insertNote(db, spaceId, "Velvet", "thunder-ridge", "calm");
  });

  afterAll(async () => {
    await db.client`delete from auth.users where id = ${userId}`;
    await db.close();
  });

  function request(query: string): LibrarySearchRequest {
    return {
      userId,
      spaceId,
      scopes: ALL_READ,
      query,
      limit: 50,
    };
  }

  test("blank, punctuation, stopword and negative-only queries return zero hits", async () => {
    for (const query of ["", "   ", "?! ... ,,", "-foo", '-"foo bar"']) {
      const ai = recordingAi("ok");
      const output = await searchOk(db, request(query), ai);
      expect(output).toEqual({
        query: query.trim(),
        requestedMode: "hybrid",
        effectiveMode: "hybrid",
        hits: [],
        nextCursor: null,
      });
      expect(ai.calls).toEqual([]);
    }
    for (const query of ["the and of", "the -foo", "or"]) {
      const output = await searchOk(db, request(query));
      expect(output.hits).toEqual([]);
      expect(output.nextCursor).toBeNull();
    }
    const vectorOnly = await searchOk(db, request("zebra"));
    expect(hitKeys(vectorOnly.hits)).toEqual([`document:${ids.vectorOnly}`]);
    expect(vectorOnly.hits[0]?.sources).toEqual(["vector"]);
  });

  test("quoted phrases need fts, match the latest live Snapshot and reject false spans", async () => {
    const phrase = await searchOk(db, request('"silver lantern harbor"'));
    expect(idsOf(phrase, "document")).toEqual([ids.crossChunk]);
    expect(hitById(phrase, ids.crossChunk).matchedIn).toEqual(["body"]);
    const loose = await searchOk(db, request("silver lantern harbor"));
    expect(idsOf(loose, "document")).toEqual(
      [ids.crossChunk, ids.reversed, ids.separated, ids.vectorOnly].sort(),
    );

    expect(
      idsOf(await searchOk(db, request('"copper kettle drum"')), "document"),
    ).toEqual([]);
    expect(
      idsOf(await searchOk(db, request("copper kettle drum")), "document"),
    ).toContain(ids.superseded);

    expect((await searchOk(db, request('"granite falcon"'))).hits).toEqual([]);
    expect(
      idsOf(await searchOk(db, request("granite falcon")), "document"),
    ).toContain(ids.boundary);
    expect((await searchOk(db, request('"velvet thunder"'))).hits).toEqual([]);
    expect(
      idsOf(await searchOk(db, request("velvet thunder")), "note"),
    ).toEqual([ids.note]);
    expect((await searchOk(db, request('"zebra crossing"'))).hits).toEqual([]);

    const lexicalPhrase = await searchOk(db, {
      ...request('"silver lantern harbor"'),
      mode: "lexical",
    });
    expect(idsOf(lexicalPhrase, "document")).toEqual([ids.crossChunk]);
  });

  test("quoted phrases preserve OR semantics across documents, highlights, brain-only chunks, notes, and mixed unquoted clauses", async () => {
    const orTitleDoc = await insertDocument(db, spaceId, {
      title: "Active Recall Primer",
    });
    const orUnquotedDoc = await insertDocument(db, spaceId, {
      title: "Architecture",
    });
    await insertSnapshot(
      db,
      spaceId,
      orUnquotedDoc,
      "A bright palace overlooks the bay",
    );
    await insertChunk(db, spaceId, {
      documentId: orUnquotedDoc,
      content: "A bright palace overlooks the bay",
    });
    const orHighlight = await insertHighlight(db, spaceId, {
      documentId: orUnquotedDoc,
      text: "Daily spaced repetition builds retention",
    });
    await insertChunk(db, spaceId, {
      documentId: orUnquotedDoc,
      highlightId: orHighlight,
      content: "Daily spaced repetition builds retention",
    });
    const orNote = await insertNote(
      db,
      spaceId,
      "Study note",
      "study-note",
      "Use active recall every morning",
    );

    for (const mode of MODES) {
      const eitherPhrase = await searchOk(db, {
        ...request('"silver lantern harbor" OR "active recall"'),
        mode,
      });
      expect(idsOf(eitherPhrase, "document")).toEqual(
        [ids.crossChunk, orTitleDoc].sort(),
      );
      expect(idsOf(eitherPhrase, "note")).toEqual([orNote]);

      const mixed = await searchOk(db, {
        ...request('"silver lantern harbor" OR palace'),
        mode,
      });
      expect(idsOf(mixed, "document")).toEqual(
        [ids.crossChunk, orUnquotedDoc].sort(),
      );

      const andOr = await searchOk(db, {
        ...request(
          '"silver lantern harbor" "memory palace" OR "active recall"',
        ),
        mode,
      });
      expect(idsOf(andOr, "document")).toEqual([orTitleDoc]);
      expect(idsOf(andOr, "note")).toEqual([orNote]);
    }

    const brainOnly = await searchOk(db, {
      userId,
      spaceId,
      scopes: ["brain:read"],
      query: '"spaced repetition" OR "active recall"',
      mode: "lexical",
      limit: 50,
    });
    expect(idsOf(brainOnly, "highlight")).toEqual([orHighlight]);
    expect(idsOf(brainOnly, "note")).toEqual([orNote]);

    for (const mode of MODES) {
      const mixedOrNeg = await searchOk(db, {
        ...request("velvet OR -calm"),
        mode,
      });
      expect(idsOf(mixedOrNeg, "note")).toContain(ids.note);
      const stopwordOrNeg = await searchOk(db, {
        ...request("the OR -calm"),
        mode,
      });
      expect(stopwordOrNeg.hits).toEqual([]);
    }
  });

  test("indexes and matches Note body terms and quoted phrases past char 65,536 and word position 16,383", async () => {
    const longBody = `${"filler ".repeat(26_000)}obsidian comet phrase tailword`;
    expect(longBody.length).toBeGreaterThan(180_000);
    const longNote = await insertNote(
      db,
      spaceId,
      "Long Essay",
      "long-essay",
      longBody,
    );

    for (const mode of MODES) {
      const termHit = await searchOk(db, {
        ...request("tailword"),
        mode,
      });
      expect(idsOf(termHit, "note")).toEqual([longNote]);
      expect(hitById(termHit, longNote).snippet).toContain(
        "<mark>tailword</mark>",
      );

      const phraseHit = await searchOk(db, {
        ...request('"obsidian comet phrase"'),
        mode,
      });
      expect(idsOf(phraseHit, "note")).toEqual([longNote]);
      expect(hitById(phraseHit, longNote).snippet).toContain(
        "<mark>obsidian</mark>",
      );

      const nonAdjacent = await searchOk(db, {
        ...request('"obsidian phrase"'),
        mode,
      });
      expect(idsOf(nonAdjacent, "note")).toEqual([]);
    }

    const cjkPrefix = Array.from({ length: 32_500 }, (_, idx) => {
      const a = String.fromCharCode(0x4e00 + Math.floor(idx / 190));
      const b = String.fromCharCode(0x4e00 + (idx % 190));
      const c = String.fromCharCode(0x6e00 + Math.floor(idx / 190));
      const d = String.fromCharCode(0x6e00 + (idx % 190));
      return `${a}${b}-${c}${d}`;
    }).join(" ");
    const cjkBody = `cjkheadtoken ${cjkPrefix} cjkobsidian comet tailprobe`;
    expect(cjkBody.length).toBeGreaterThan(190_000);
    expect(cjkBody.length).toBeLessThanOrEqual(200_000);
    const cjkNote = await insertNote(
      db,
      spaceId,
      "CJK Long Essay",
      "cjk-long-essay",
      cjkBody,
    );
    for (const mode of MODES) {
      const tailHit = await searchOk(db, {
        ...request("tailprobe"),
        mode,
      });
      expect(idsOf(tailHit, "note")).toEqual([cjkNote]);
      const phraseHit = await searchOk(db, {
        ...request('"cjkobsidian comet"'),
        mode,
      });
      expect(idsOf(phraseHit, "note")).toEqual([cjkNote]);
      const splitHit = await searchOk(db, {
        ...request("cjkheadtoken tailprobe"),
        mode,
      });
      expect(idsOf(splitHit, "note")).toEqual([cjkNote]);
      const excludedHit = await searchOk(db, {
        ...request("cjkheadtoken -tailprobe"),
        mode,
      });
      expect(idsOf(excludedHit, "note")).toEqual([]);
    }
  });

  test("matches quoted phrases longer than 160-char overlap across chunk boundaries and multi-chunk Document AND terms", async () => {
    const longPhrase = Array.from(
      { length: 40 },
      (_, idx) => `crossword${String(idx).padStart(2, "0")}`,
    ).join(" ");
    expect(longPhrase.length).toBeGreaterThan(350);
    const prefix = "preamble ".repeat(110);
    const suffix = "epilogue ".repeat(110);
    const fullBody = `${prefix}${longPhrase} ${suffix}`;
    const crossDoc = await insertDocument(db, spaceId, {
      title: "Long Boundary Essay",
    });
    await insertSnapshot(db, spaceId, crossDoc, fullBody);
    await insertChunk(db, spaceId, {
      documentId: crossDoc,
      chunkIndex: 0,
      content: fullBody.slice(0, 1196),
    });
    await insertChunk(db, spaceId, {
      documentId: crossDoc,
      chunkIndex: 1,
      content: fullBody.slice(1044, 2393),
    });

    const multiChunkDoc = await insertDocument(db, spaceId, {
      title: "Split Terms Essay",
    });
    const splitBody =
      "First chapter introduces astrolabe mechanics.\n\nSecond chapter concludes with sextant calibration.";
    await insertSnapshot(db, spaceId, multiChunkDoc, splitBody);
    await insertChunk(db, spaceId, {
      documentId: multiChunkDoc,
      chunkIndex: 0,
      content: "First chapter introduces astrolabe mechanics.",
    });
    await insertChunk(db, spaceId, {
      documentId: multiChunkDoc,
      chunkIndex: 1,
      content: "Second chapter concludes with sextant calibration.",
    });

    const negatedChunkDoc = await insertDocument(db, spaceId, {
      title: "Excluded Term Essay",
    });
    const negBody =
      "First chapter introduces astrolabe mechanics.\n\nSecond chapter mentions sextant and forbiddenword.";
    await insertSnapshot(db, spaceId, negatedChunkDoc, negBody);
    await insertChunk(db, spaceId, {
      documentId: negatedChunkDoc,
      chunkIndex: 0,
      content: "First chapter introduces astrolabe mechanics.",
    });
    await insertChunk(db, spaceId, {
      documentId: negatedChunkDoc,
      chunkIndex: 1,
      content: "Second chapter mentions sextant and forbiddenword.",
    });

    for (const mode of MODES) {
      const phraseHit = await searchOk(db, {
        ...request(`"${longPhrase}"`),
        mode,
      });
      expect(idsOf(phraseHit, "document")).toEqual([crossDoc]);
      expect(hitById(phraseHit, crossDoc).matchedIn).toEqual(["body"]);
      expect(hitById(phraseHit, crossDoc).snippet).toContain("<mark>");

      const splitAnd = await searchOk(db, {
        ...request("astrolabe sextant"),
        mode,
      });
      expect(idsOf(splitAnd, "document")).toEqual(
        [
          multiChunkDoc,
          negatedChunkDoc,
          ...(mode === "hybrid" ? [ids.vectorOnly] : []),
        ].sort(),
      );
      expect(hitById(splitAnd, multiChunkDoc).sources).toContain("fts");

      const splitNeg = await searchOk(db, {
        ...request("astrolabe sextant -forbiddenword"),
        mode,
      });
      expect(idsOf(splitNeg, "document")).toEqual(
        [multiChunkDoc, ...(mode === "hybrid" ? [ids.vectorOnly] : [])].sort(),
      );
      expect(hitById(splitNeg, multiChunkDoc).sources).toContain("fts");
    }
  });

  test("preserves compound tokens like hostnames, versions, emails, and paths in Document body search without false splits", async () => {
    const compoundDoc = await insertDocument(db, spaceId, {
      title: "Compound Body Essay",
    });
    const compoundBody =
      "Deploy node.js via github.com release v9.8.7 contact zed@zorbmail.com under /opt/zorbpath on zorbhost.example.com.";
    await insertSnapshot(db, spaceId, compoundDoc, compoundBody);
    await insertChunk(db, spaceId, {
      documentId: compoundDoc,
      chunkIndex: 0,
      content: compoundBody,
    });

    const decoyDoc = await insertDocument(db, spaceId, {
      title: "Split Node JS Decoy",
    });
    const decoyBody =
      "This node runs plain algorithms.\n\nA distant js helper runs separately.";
    await insertSnapshot(db, spaceId, decoyDoc, decoyBody);
    await insertChunk(db, spaceId, {
      documentId: decoyDoc,
      chunkIndex: 0,
      content: "This node runs plain algorithms.",
    });
    await insertChunk(db, spaceId, {
      documentId: decoyDoc,
      chunkIndex: 1,
      content: "A distant js helper runs separately.",
    });

    try {
      for (const token of [
        "node.js",
        "github.com",
        "v9.8.7",
        "zed@zorbmail.com",
        "/opt/zorbpath",
        "zorbhost.example.com",
      ]) {
        const res = await searchOk(db, {
          ...request(token),
          mode: "lexical",
          types: ["document"],
        });
        expect(idsOf(res, "document")).toEqual([compoundDoc]);
        expect(hitById(res, compoundDoc).matchedIn).toEqual(["body"]);
      }

      const quotedCompound = await searchOk(db, {
        ...request('"deploy node.js via"'),
        mode: "lexical",
        types: ["document"],
      });
      expect(idsOf(quotedCompound, "document")).toEqual([compoundDoc]);
    } finally {
      await db.client`delete from public.documents where id in (${compoundDoc}::uuid, ${decoyDoc}::uuid)`;
    }
  });

  test("normalizes bare dashes, repeated leading dashes, and unbalanced quotes consistently across all search slices", async () => {
    const titleDoc = await insertDocument(db, spaceId, {
      title: "Dune - Frank Herbert",
    });
    const bodyDoc = await insertDocument(db, spaceId, {
      title: "Catalog Reference",
    });
    await insertSnapshot(
      db,
      spaceId,
      bodyDoc,
      "Edition note: Dune - Frank Herbert classic.",
    );
    await insertChunk(db, spaceId, {
      documentId: bodyDoc,
      chunkIndex: 0,
      content: "Edition note: Dune - Frank Herbert classic.",
    });
    const hlId = await insertHighlight(db, spaceId, {
      documentId: null,
      text: "Dune - Frank Herbert passage",
      provenance: "verified",
    });
    const noteId = await insertNote(
      db,
      spaceId,
      "Dune - Frank Herbert",
      "dune-frank-herbert-p25",
      "Desert ecology essay.",
    );

    const negKeepDoc = await insertDocument(db, spaceId, {
      title: "Zorvakclean Title",
    });
    const negDropDoc = await insertDocument(db, spaceId, {
      title: "Zorvakclean Fendrixdrop Title",
    });
    const negKeepBody = await insertDocument(db, spaceId, {
      title: "Plain Keep Body",
    });
    await insertSnapshot(db, spaceId, negKeepBody, "Zorvakclean body text.");
    await insertChunk(db, spaceId, {
      documentId: negKeepBody,
      chunkIndex: 0,
      content: "Zorvakclean body text.",
    });
    const negDropBody = await insertDocument(db, spaceId, {
      title: "Plain Drop Body",
    });
    await insertSnapshot(
      db,
      spaceId,
      negDropBody,
      "Zorvakclean fendrixdrop body text.",
    );
    await insertChunk(db, spaceId, {
      documentId: negDropBody,
      chunkIndex: 0,
      content: "Zorvakclean fendrixdrop body text.",
    });

    const quoteTitleDoc = await insertDocument(db, spaceId, {
      title: "Openquote separated unbalword",
    });
    const quoteBodyDoc = await insertDocument(db, spaceId, {
      title: "Unbalanced Quote Body",
    });
    await insertSnapshot(
      db,
      spaceId,
      quoteBodyDoc,
      "Openquote separated unbalword.",
    );
    await insertChunk(db, spaceId, {
      documentId: quoteBodyDoc,
      chunkIndex: 0,
      content: "Openquote separated unbalword.",
    });

    try {
      const bareDash = await searchOk(db, {
        ...request("Dune - Frank Herbert"),
        mode: "lexical",
      });
      expect(bareDash.query).toBe("Dune - Frank Herbert");
      expect(idsOf(bareDash, "document")).toEqual([bodyDoc, titleDoc].sort());
      expect(idsOf(bareDash, "highlight")).toEqual([hlId]);
      expect(idsOf(bareDash, "note")).toEqual([noteId]);

      const doubleDash = await searchOk(db, {
        ...request("zorvakclean --fendrixdrop"),
        mode: "lexical",
        types: ["document"],
      });
      expect(idsOf(doubleDash, "document")).toEqual(
        [negKeepBody, negKeepDoc].sort(),
      );

      const unbalanced = await searchOk(db, {
        ...request('"openquote unbalword'),
        mode: "lexical",
        types: ["document"],
      });
      expect(idsOf(unbalanced, "document")).toEqual(
        [quoteBodyDoc, quoteTitleDoc].sort(),
      );
    } finally {
      await db.client`delete from public.highlights where id = ${hlId}::uuid`;
      await db.client`delete from public.notes where id = ${noteId}::uuid`;
      await db.client`delete from public.documents where id in (${titleDoc}::uuid, ${bodyDoc}::uuid, ${negKeepDoc}::uuid, ${negDropDoc}::uuid, ${negKeepBody}::uuid, ${negDropBody}::uuid, ${quoteTitleDoc}::uuid, ${quoteBodyDoc}::uuid)`;
    }
  });

  test("excludes negated terms and negated phrases from hybrid vector candidates while preserving source:read blindness", async () => {
    const ai = recordingAi("ok");
    const vec = vector({ 0: 1 });
    const negTitleDoc = await insertDocument(db, spaceId, {
      title: "Semantic Near Fendrixvec Title",
      titleEmbedding: vec,
    });
    const negBodyDoc = await insertDocument(db, spaceId, {
      title: "Semantic Clean Title With Banned Body",
      titleEmbedding: vec,
    });
    await insertSnapshot(
      db,
      spaceId,
      negBodyDoc,
      "Body carries fendrixvec term.",
    );
    await insertChunk(db, spaceId, {
      documentId: negBodyDoc,
      chunkIndex: 0,
      content: "Body carries fendrixvec term.",
      embedding: vec,
    });
    const negPhraseDoc = await insertDocument(db, spaceId, {
      title: "Semantic Clean Title With Banned Phrase",
      titleEmbedding: vec,
    });
    await insertSnapshot(
      db,
      spaceId,
      negPhraseDoc,
      "Body carries banned vectorphrase verbatim.",
    );
    await insertChunk(db, spaceId, {
      documentId: negPhraseDoc,
      chunkIndex: 0,
      content: "Body carries banned vectorphrase verbatim.",
      embedding: vec,
    });
    const cleanDoc = await insertDocument(db, spaceId, {
      title: "Semantic Clean Keeper",
      titleEmbedding: vec,
    });
    const negHl = await insertHighlight(db, spaceId, {
      documentId: null,
      text: "Highlight mentions fendrixvec token.",
      provenance: "verified",
    });
    await insertChunk(db, spaceId, {
      highlightId: negHl,
      content: "Highlight mentions fendrixvec token.",
      embedding: vec,
    });
    const cleanHl = await insertHighlight(db, spaceId, {
      documentId: null,
      text: "Highlight remains clean semantic match.",
      provenance: "verified",
    });
    await insertChunk(db, spaceId, {
      highlightId: cleanHl,
      content: "Highlight remains clean semantic match.",
      embedding: vec,
    });
    const negNote = await insertNote(
      db,
      spaceId,
      "Near Note Drop",
      "near-note-drop-p26",
      "Note mentions fendrixvec inside body.",
    );
    await insertChunk(db, spaceId, {
      noteId: negNote,
      content: "Near Note Drop\n\nNote mentions fendrixvec inside body.",
      embedding: vec,
    });
    const cleanNote = await insertNote(
      db,
      spaceId,
      "Near Note Keep",
      "near-note-keep-p26",
      "Note stays completely clean.",
    );
    await insertChunk(db, spaceId, {
      noteId: cleanNote,
      content: "Near Note Keep\n\nNote stays completely clean.",
      embedding: vec,
    });

    try {
      const termNeg = await searchOk(
        db,
        { ...request("zorvakvec -fendrixvec"), mode: "hybrid" },
        ai,
      );
      expect(idsOf(termNeg, "document")).not.toContain(negTitleDoc);
      expect(idsOf(termNeg, "document")).not.toContain(negBodyDoc);
      expect(idsOf(termNeg, "document")).toContain(cleanDoc);
      expect(idsOf(termNeg, "document")).toContain(negPhraseDoc);
      expect(idsOf(termNeg, "highlight")).not.toContain(negHl);
      expect(idsOf(termNeg, "highlight")).toContain(cleanHl);
      expect(idsOf(termNeg, "note")).not.toContain(negNote);
      expect(idsOf(termNeg, "note")).toContain(cleanNote);

      const phraseNeg = await searchOk(
        db,
        {
          ...request('zorvakvec -"banned vectorphrase"'),
          mode: "hybrid",
          types: ["document"],
        },
        ai,
      );
      expect(idsOf(phraseNeg, "document")).not.toContain(negPhraseDoc);
      expect(idsOf(phraseNeg, "document")).toContain(cleanDoc);

      const blindNoSource = await searchOk(
        db,
        {
          userId,
          spaceId,
          scopes: ["documents:read"],
          query: "zorvakvec -fendrixvec",
          mode: "hybrid",
          types: ["document"],
          limit: 50,
        },
        ai,
      );
      expect(idsOf(blindNoSource, "document")).not.toContain(negTitleDoc);
      expect(idsOf(blindNoSource, "document")).toContain(negBodyDoc);
      expect(idsOf(blindNoSource, "document")).toContain(cleanDoc);
    } finally {
      await db.client`delete from public.highlights where id in (${negHl}::uuid, ${cleanHl}::uuid)`;
      await db.client`delete from public.notes where id in (${negNote}::uuid, ${cleanNote}::uuid)`;
      await db.client`delete from public.documents where id in (${negTitleDoc}::uuid, ${negBodyDoc}::uuid, ${negPhraseDoc}::uuid, ${cleanDoc}::uuid)`;
    }
  });

  test("enforces distinct OR-clause exclusions on hybrid vector candidates across Documents, Highlights, and Notes", async () => {
    const ai = recordingAi("ok");
    const vec = vector({ 0: 1 });
    const excludedDoc = await insertDocument(db, spaceId, {
      title: "Moonstone",
      titleEmbedding: vec,
    });
    await insertSnapshot(
      db,
      spaceId,
      excludedDoc,
      "saffron safflower botanical record",
    );
    await insertChunk(db, spaceId, {
      documentId: excludedDoc,
      chunkIndex: 0,
      content: "saffron safflower botanical record",
      embedding: vec,
    });

    const keeperDoc = await insertDocument(db, spaceId, {
      title: "Moonstone",
      titleEmbedding: vec,
    });
    await insertSnapshot(db, spaceId, keeperDoc, "saffron clean record");
    await insertChunk(db, spaceId, {
      documentId: keeperDoc,
      chunkIndex: 0,
      content: "saffron clean record",
      embedding: vec,
    });

    const excludedHl = await insertHighlight(db, spaceId, {
      documentId: excludedDoc,
      text: "safflower petal note",
    });
    await insertChunk(db, spaceId, {
      documentId: excludedDoc,
      highlightId: excludedHl,
      content: "safflower petal note",
      embedding: vec,
    });

    const keeperHl = await insertHighlight(db, spaceId, {
      documentId: keeperDoc,
      text: "saffron petal note",
    });
    await insertChunk(db, spaceId, {
      documentId: keeperDoc,
      highlightId: keeperHl,
      content: "saffron petal note",
      embedding: vec,
    });

    const excludedNote = await insertNote(
      db,
      spaceId,
      "Moonstone",
      "moonstone-safflower-r3",
      "safflower study note",
    );
    await insertChunk(db, spaceId, {
      noteId: excludedNote,
      content: "Moonstone\n\nsafflower study note",
      embedding: vec,
    });

    const keeperNote = await insertNote(
      db,
      spaceId,
      "Moonstone",
      "moonstone-clean-r3",
      "saffron study note",
    );
    await insertChunk(db, spaceId, {
      noteId: keeperNote,
      content: "Moonstone\n\nsaffron study note",
      embedding: vec,
    });

    try {
      for (const mode of MODES) {
        const res = await searchOk(
          db,
          {
            ...request("saffron -safflower OR quokka -moonstone"),
            mode,
          },
          ai,
        );
        expect(idsOf(res, "document")).not.toContain(excludedDoc);
        expect(idsOf(res, "document")).toContain(keeperDoc);
        expect(idsOf(res, "highlight")).not.toContain(excludedHl);
        expect(idsOf(res, "highlight")).toContain(keeperHl);
        expect(idsOf(res, "note")).not.toContain(excludedNote);
        expect(idsOf(res, "note")).toContain(keeperNote);
      }

      const blindNoSource = await searchOk(
        db,
        {
          userId,
          spaceId,
          scopes: ["documents:read"],
          query: "saffron -safflower OR quokka -moonstone",
          mode: "hybrid",
          types: ["document"],
          limit: 50,
        },
        ai,
      );
      expect(idsOf(blindNoSource, "document")).toContain(excludedDoc);
      expect(idsOf(blindNoSource, "document")).toContain(keeperDoc);
    } finally {
      await db.client`delete from public.highlights where id in (${excludedHl}::uuid, ${keeperHl}::uuid)`;
      await db.client`delete from public.notes where id in (${excludedNote}::uuid, ${keeperNote}::uuid)`;
      await db.client`delete from public.documents where id in (${excludedDoc}::uuid, ${keeperDoc}::uuid)`;
    }
  });

  test("applies scope-aware entity-wide negation across Document title, body, and Highlight FTS while preserving OR clauses", async () => {
    const titleHitBodyNeg = await insertDocument(db, spaceId, {
      title: "Ftsalpha Title Only",
    });
    await insertSnapshot(
      db,
      spaceId,
      titleHitBodyNeg,
      "Body carries ftsbeta excluded term.",
    );
    await insertChunk(db, spaceId, {
      documentId: titleHitBodyNeg,
      chunkIndex: 0,
      content: "Body carries ftsbeta excluded term.",
    });

    const bodyHitTitleNeg = await insertDocument(db, spaceId, {
      title: "Ftsbeta Excluded Title",
    });
    await insertSnapshot(
      db,
      spaceId,
      bodyHitTitleNeg,
      "Body carries ftsalpha matching term.",
    );
    await insertChunk(db, spaceId, {
      documentId: bodyHitTitleNeg,
      chunkIndex: 0,
      content: "Body carries ftsalpha matching term.",
    });

    const cleanKeeper = await insertDocument(db, spaceId, {
      title: "Ftsalpha Clean Title",
    });
    await insertSnapshot(db, spaceId, cleanKeeper, "Clean body without ban.");
    await insertChunk(db, spaceId, {
      documentId: cleanKeeper,
      chunkIndex: 0,
      content: "Clean body without ban.",
    });

    const orClauseKeeper = await insertDocument(db, spaceId, {
      title: "Ftsalpha Ftsgamma Clause Title",
    });
    await insertSnapshot(
      db,
      spaceId,
      orClauseKeeper,
      "Body carries ftsbeta but second OR clause allows it.",
    );
    await insertChunk(db, spaceId, {
      documentId: orClauseKeeper,
      chunkIndex: 0,
      content: "Body carries ftsbeta but second OR clause allows it.",
    });

    const hlOnNegParent = await insertHighlight(db, spaceId, {
      documentId: bodyHitTitleNeg,
      text: "Highlight mentions ftsalpha cleanly.",
    });
    const hlWithNegText = await insertHighlight(db, spaceId, {
      documentId: cleanKeeper,
      text: "Highlight mentions ftsbeta excluded.",
    });
    const hlClean = await insertHighlight(db, spaceId, {
      documentId: cleanKeeper,
      text: "Highlight mentions ftsalpha with clean parent.",
    });

    try {
      for (const mode of MODES) {
        const res = await searchOk(db, {
          ...request("ftsalpha -ftsbeta"),
          mode,
        });
        expect(idsOf(res, "document")).not.toContain(titleHitBodyNeg);
        expect(idsOf(res, "document")).not.toContain(bodyHitTitleNeg);
        expect(idsOf(res, "document")).toContain(cleanKeeper);
        expect(idsOf(res, "highlight")).not.toContain(hlOnNegParent);
        expect(idsOf(res, "highlight")).not.toContain(hlWithNegText);
        expect(idsOf(res, "highlight")).toContain(hlClean);
      }

      const orRes = await searchOk(db, {
        ...request("ftsalpha -ftsbeta OR ftsgamma"),
        mode: "lexical",
        types: ["document"],
      });
      expect(idsOf(orRes, "document")).toContain(orClauseKeeper);
      expect(idsOf(orRes, "document")).toContain(cleanKeeper);
      expect(idsOf(orRes, "document")).not.toContain(titleHitBodyNeg);
      expect(idsOf(orRes, "document")).not.toContain(bodyHitTitleNeg);

      const noSourceRes = await searchOk(db, {
        userId,
        spaceId,
        scopes: ["documents:read"],
        query: "ftsalpha -ftsbeta",
        mode: "lexical",
        types: ["document"],
        limit: 50,
      });
      expect(idsOf(noSourceRes, "document")).toContain(titleHitBodyNeg);
      expect(idsOf(noSourceRes, "document")).toContain(cleanKeeper);

      const noDocsBodyRes = await searchOk(db, {
        userId,
        spaceId,
        scopes: ["brain:read", "source:read"],
        query: "ftsalpha -ftsbeta",
        mode: "lexical",
        types: ["document"],
        limit: 50,
      });
      expect(idsOf(noDocsBodyRes, "document")).toContain(bodyHitTitleNeg);

      const noDocsHlRes = await searchOk(db, {
        userId,
        spaceId,
        scopes: ["highlights:read"],
        query: "ftsalpha -ftsbeta",
        mode: "lexical",
        types: ["highlight"],
        limit: 50,
      });
      expect(idsOf(noDocsHlRes, "highlight")).toContain(hlOnNegParent);
      expect(idsOf(noDocsHlRes, "highlight")).not.toContain(hlWithNegText);
    } finally {
      await db.client`delete from public.highlights where id in (${hlOnNegParent}::uuid, ${hlWithNegText}::uuid, ${hlClean}::uuid)`;
      await db.client`delete from public.documents where id in (${titleHitBodyNeg}::uuid, ${bodyHitTitleNeg}::uuid, ${cleanKeeper}::uuid, ${orClauseKeeper}::uuid)`;
    }
  });

  test("degrades cleanly to lexical mode when query embedding times out", async () => {
    for (const behavior of ["hang", "hang-promise"] as const) {
      const ai = recordingAi(behavior);
      const outcome = await Promise.race([
        searchOk(
          db,
          {
            ...request("velvet"),
            mode: "hybrid",
            embedTimeoutMs: 40,
          },
          ai,
        ),
        new Promise<"timed-out">((resolve) => {
          setTimeout(() => resolve("timed-out"), 500);
        }),
      ]);
      expect(outcome).not.toBe("timed-out");
      if (outcome === "timed-out") return;
      expect(outcome.requestedMode).toBe("hybrid");
      expect(outcome.effectiveMode).toBe("lexical");
      expect(idsOf(outcome, "note")).toEqual([ids.note]);
      expect(ai.calls).toEqual([["velvet"]]);
    }
  });

  test("escapes literal HTML and <mark> tags in snippets without dropping user tags", async () => {
    const rawText = "<mark>raw</mark> and <foo> tagprobe & stars";
    const tagHighlight = await insertHighlight(db, spaceId, {
      documentId: null,
      text: rawText,
      provenance: "verified",
    });
    await insertChunk(db, spaceId, {
      highlightId: tagHighlight,
      content: rawText,
      embedding: vector({ 2: 1 }),
    });
    const ftsHit = await searchOk(db, {
      ...request("tagprobe"),
      mode: "lexical",
      types: ["highlight"],
    });
    expect(hitById(ftsHit, tagHighlight).snippet).toBe(
      "&lt;mark&gt;raw&lt;/mark&gt; and &lt;foo&gt; <mark>tagprobe</mark> &amp; stars",
    );

    const rawHit = await searchOk(db, {
      ...request("raw"),
      mode: "lexical",
      types: ["highlight"],
    });
    expect(hitById(rawHit, tagHighlight).snippet).toBe(
      "&lt;mark&gt;<mark>raw</mark>&lt;/mark&gt; and &lt;foo&gt; tagprobe &amp; stars",
    );

    const vectorHit = await searchOk(
      db,
      {
        ...request("unmatchedtagvector"),
        mode: "hybrid",
        types: ["highlight"],
      },
      recordingAi("ok", vector({ 2: 1 })),
    );
    expect(hitById(vectorHit, tagHighlight).snippet).toBe(
      "&lt;mark&gt;raw&lt;/mark&gt; and &lt;foo&gt; tagprobe &amp; stars",
    );

    const puaHighlight = await insertHighlight(db, spaceId, {
      documentId: null,
      text: "prefix \uE003fake\uE004 and puaprobe",
      provenance: "verified",
    });
    try {
      const puaHit = await searchOk(db, {
        ...request("puaprobe"),
        mode: "lexical",
        types: ["highlight"],
      });
      expect(hitById(puaHit, puaHighlight).snippet).toBe(
        "prefix \uE003fake\uE004 and <mark>puaprobe</mark>",
      );
    } finally {
      await db.client`delete from public.highlights where id = ${puaHighlight}::uuid`;
    }
  });

  test("matches and negates quoted phrases in Highlights past PostgreSQL 16,383 tsvector position clamp", async () => {
    const longText = `${"x ".repeat(9990)}clampanchor`;
    const longNoteMatch = `${"x ".repeat(9900)}clampneedle clamptarget`;
    const longNoteSplit = `${"x ".repeat(9900)}clampneedle separated clamptarget`;
    const matchingHl = await insertHighlight(db, spaceId, {
      documentId: null,
      text: longText,
      note: longNoteMatch,
      provenance: "verified",
    });
    const splitHl = await insertHighlight(db, spaceId, {
      documentId: null,
      text: longText,
      note: longNoteSplit,
      provenance: "verified",
    });
    await insertChunk(db, spaceId, {
      highlightId: matchingHl,
      content: `${longText}\n\nNote: ${longNoteMatch}`,
      embedding: vector({ 0: 1 }),
    });
    await insertChunk(db, spaceId, {
      highlightId: splitHl,
      content: `${longText}\n\nNote: ${longNoteSplit}`,
      embedding: vector({ 0: 1 }),
    });
    try {
      for (const mode of MODES) {
        const res = await searchOk(db, {
          ...request('"clampneedle clamptarget"'),
          mode,
          types: ["highlight"],
        });
        expect(idsOf(res, "highlight")).toEqual([matchingHl]);
        expect(hitById(res, matchingHl).snippet).toContain(
          "<mark>clampneedle</mark> <mark>clamptarget</mark>",
        );

        const brainOnly = await searchOk(db, {
          userId,
          spaceId,
          scopes: ["brain:read"],
          query: '"clampneedle clamptarget"',
          mode,
          types: ["highlight"],
          limit: 50,
        });
        expect(idsOf(brainOnly, "highlight")).toEqual([matchingHl]);

        const negatedNoDocs = await searchOk(db, {
          userId,
          spaceId,
          scopes: ["highlights:read"],
          query: 'clampanchor -"clampneedle clamptarget"',
          mode,
          types: ["highlight"],
          limit: 50,
        });
        if (mode === "lexical") {
          expect(idsOf(negatedNoDocs, "highlight")).toEqual([splitHl]);
        } else {
          expect(idsOf(negatedNoDocs, "highlight")).toContain(splitHl);
          expect(idsOf(negatedNoDocs, "highlight")).not.toContain(matchingHl);
        }

        const negatedBrainOnly = await searchOk(db, {
          userId,
          spaceId,
          scopes: ["brain:read"],
          query: 'clampanchor -"clampneedle clamptarget"',
          mode,
          types: ["highlight"],
          limit: 50,
        });
        if (mode === "lexical") {
          expect(idsOf(negatedBrainOnly, "highlight")).toEqual([splitHl]);
        } else {
          expect(idsOf(negatedBrainOnly, "highlight")).toContain(splitHl);
          expect(idsOf(negatedBrainOnly, "highlight")).not.toContain(
            matchingHl,
          );
        }
      }
    } finally {
      await db.client`delete from public.highlights where id in (${matchingHl}::uuid, ${splitHl}::uuid)`;
    }
  });

  test("excludes stemmed negated phrases past PostgreSQL 16,383 position clamp in Highlights and mid-length Notes across owner and agent scopes", async () => {
    const ai = recordingAi("ok");
    const vec = vector({ 0: 1 });
    const stemProject = await insertProject(db, spaceId, "Stem Neg Clamp");
    const longText = `${"x ".repeat(9990)}stemclampanchor`;
    const walkingNote = `${"x ".repeat(9900)}walking dogs`;
    const cleanNote = `${"x ".repeat(9900)}clean cats`;
    const excludedHl = await insertHighlight(db, spaceId, {
      documentId: null,
      text: longText,
      note: walkingNote,
      provenance: "verified",
    });
    const keeperHl = await insertHighlight(db, spaceId, {
      documentId: null,
      text: longText,
      note: cleanNote,
      provenance: "verified",
    });
    await insertChunk(db, spaceId, {
      highlightId: excludedHl,
      content: `${longText}\n\nNote: ${walkingNote}`,
      embedding: vec,
    });
    await insertChunk(db, spaceId, {
      highlightId: keeperHl,
      content: `${longText}\n\nNote: ${cleanNote}`,
      embedding: vec,
    });
    await addItem(db, spaceId, stemProject, { highlightId: excludedHl });
    await addItem(db, spaceId, stemProject, { highlightId: keeperHl });

    const midLenExcludedNote = await insertNote(
      db,
      spaceId,
      "Mid Length Stem Excluded",
      "mid-stem-excluded-r4",
      `${"x ".repeat(18_000)}stemclampanchor walking dogs`,
    );
    const midLenKeeperNote = await insertNote(
      db,
      spaceId,
      "Mid Length Stem Keeper",
      "mid-stem-keeper-r4",
      `${"x ".repeat(18_000)}stemclampanchor clean cats`,
    );
    await insertChunk(db, spaceId, {
      noteId: midLenExcludedNote,
      content: "stemclampanchor walking dogs",
      embedding: vec,
    });
    await insertChunk(db, spaceId, {
      noteId: midLenKeeperNote,
      content: "stemclampanchor clean cats",
      embedding: vec,
    });

    const hlAgentGrant = await createGrant(
      db,
      spaceId,
      ["highlights:read"],
      [stemProject],
    );
    const brainAgentGrant = await createGrant(
      db,
      spaceId,
      ["brain:read"],
      [stemProject],
    );

    try {
      const highlightCases: readonly {
        readonly claims?: SpaceClaims;
        readonly scopes: readonly ApiScope[];
      }[] = [
        { scopes: ["highlights:read"] },
        { scopes: ["brain:read"] },
        {
          claims: agentClaims(userId, hlAgentGrant),
          scopes: ["highlights:read"],
        },
        {
          claims: agentClaims(userId, brainAgentGrant),
          scopes: ["brain:read"],
        },
      ];
      for (const mode of MODES) {
        for (const testCase of highlightCases) {
          const res = await searchOk(
            db,
            {
              userId,
              spaceId,
              ...(testCase.claims !== undefined
                ? { claims: testCase.claims }
                : {}),
              scopes: testCase.scopes,
              query: 'stemclampanchor -"walked dogs"',
              mode,
              types: ["highlight"],
              limit: 50,
            },
            ai,
          );
          expect(idsOf(res, "highlight")).toContain(keeperHl);
          expect(idsOf(res, "highlight")).not.toContain(excludedHl);
        }

        const noteRes = await searchOk(
          db,
          {
            ...request('stemclampanchor -"walked dogs"'),
            mode,
            types: ["note"],
          },
          ai,
        );
        expect(idsOf(noteRes, "note")).toContain(midLenKeeperNote);
        expect(idsOf(noteRes, "note")).not.toContain(midLenExcludedNote);
      }
    } finally {
      await db.client`delete from public.highlights where id in (${excludedHl}::uuid, ${keeperHl}::uuid)`;
      await db.client`delete from public.notes where id in (${midLenExcludedNote}::uuid, ${midLenKeeperNote}::uuid)`;
      await db.client`delete from public.projects where id = ${stemProject}::uuid`;
    }
  });

  test("rejects Highlight cross-field phrases consistently across highlights:read and brain:read scopes", async () => {
    const crossHl = await insertHighlight(db, spaceId, {
      documentId: null,
      text: "crossanchor crossneedle",
      note: "crosstarget crosstail",
      provenance: "verified",
    });
    await insertChunk(db, spaceId, {
      highlightId: crossHl,
      content: "crossanchor crossneedle\n\nNote: crosstarget crosstail",
      embedding: vector({ 0: 1 }),
    });
    try {
      for (const scope of ["highlights:read", "brain:read"] as const) {
        for (const mode of MODES) {
          for (const boundaryQuery of [
            '"crossneedle crosstarget"',
            '"crossneedle note crosstarget"',
            '"note crosstarget"',
          ]) {
            const miss = await searchOk(db, {
              userId,
              spaceId,
              scopes: [scope],
              query: boundaryQuery,
              mode,
              types: ["highlight"],
              limit: 50,
            });
            expect(idsOf(miss, "highlight")).not.toContain(crossHl);
          }

          for (const inFieldQuery of [
            '"crossanchor crossneedle"',
            '"crosstarget crosstail"',
          ]) {
            const hit = await searchOk(db, {
              userId,
              spaceId,
              scopes: [scope],
              query: inFieldQuery,
              mode,
              types: ["highlight"],
              limit: 50,
            });
            expect(idsOf(hit, "highlight")).toEqual([crossHl]);
          }
        }
      }
    } finally {
      await db.client`delete from public.highlights where id = ${crossHl}::uuid`;
    }
  });

  test("keeps Highlight text and note boundaries exact when text contains literal Note markers", async () => {
    const ai = recordingAi("ok", vector({ 0: 1 }));
    const edgeProject = await insertProject(db, spaceId, "Highlight Edge R5");
    const literalNoNoteHl = await insertHighlight(db, spaceId, {
      documentId: null,
      text: "edgealpha\n\nNote: edgebeta",
      provenance: "verified",
    });
    const literalWithNoteHl = await insertHighlight(db, spaceId, {
      documentId: null,
      text: "edgegamma\n\nNote: edgedelta",
      note: "edgeeps",
      provenance: "verified",
    });
    const plainWithNoteHl = await insertHighlight(db, spaceId, {
      documentId: null,
      text: "edgegamma edgedelta",
      note: "edgeeps",
      provenance: "verified",
    });
    await insertChunk(db, spaceId, {
      highlightId: literalNoNoteHl,
      content: "edgealpha\n\nNote: edgebeta",
      embedding: vector({ 0: 1 }),
    });
    await insertChunk(db, spaceId, {
      highlightId: literalWithNoteHl,
      content: "edgegamma\n\nNote: edgedelta\n\nNote: edgeeps",
      embedding: vector({ 0: 1 }),
    });
    await insertChunk(db, spaceId, {
      highlightId: plainWithNoteHl,
      content: "edgegamma edgedelta\n\nNote: edgeeps",
      embedding: vector({ 0: 1 }),
    });
    await addItem(db, spaceId, edgeProject, { highlightId: literalNoNoteHl });
    await addItem(db, spaceId, edgeProject, { highlightId: literalWithNoteHl });
    await addItem(db, spaceId, edgeProject, { highlightId: plainWithNoteHl });
    const hlReadGrant = await createGrant(
      db,
      spaceId,
      ["highlights:read"],
      [edgeProject],
    );
    const brainReadGrant = await createGrant(
      db,
      spaceId,
      ["brain:read"],
      [edgeProject],
    );
    const callers: readonly {
      readonly label: string;
      readonly scopes: readonly ApiScope[];
      readonly claims?: SpaceClaims;
    }[] = [
      { label: "owner highlights:read", scopes: ["highlights:read"] },
      { label: "owner brain:read", scopes: ["brain:read"] },
      {
        label: "agent highlights:read",
        scopes: ["highlights:read"],
        claims: agentClaims(userId, hlReadGrant),
      },
      {
        label: "agent brain:read",
        scopes: ["brain:read"],
        claims: agentClaims(userId, brainReadGrant),
      },
    ];
    try {
      for (const caller of callers) {
        const runQuery = (query: string, mode: (typeof MODES)[number]) =>
          searchOk(
            db,
            {
              userId,
              spaceId,
              ...(caller.claims === undefined ? {} : { claims: caller.claims }),
              scopes: caller.scopes,
              query,
              mode,
              types: ["highlight"],
              limit: 50,
            },
            ai,
          );
        for (const mode of MODES) {
          const literalHit = await runQuery('"edgealpha note edgebeta"', mode);
          expect(idsOf(literalHit, "highlight")).toEqual([literalNoNoteHl]);

          const withNoteHit = await runQuery(
            '"edgegamma note edgedelta"',
            mode,
          );
          expect(idsOf(withNoteHit, "highlight")).toEqual([literalWithNoteHl]);

          const crossWithNote = await runQuery(
            '"edgedelta note edgeeps"',
            mode,
          );
          expect(idsOf(crossWithNote, "highlight")).toEqual([]);

          const crossPlain = await runQuery('"edgedelta edgeeps"', mode);
          expect(idsOf(crossPlain, "highlight")).toEqual([]);

          const negInsideText = await runQuery(
            'edgegamma -"edgegamma note edgedelta"',
            mode,
          );
          expect(idsOf(negInsideText, "highlight")).toContain(plainWithNoteHl);
          expect(idsOf(negInsideText, "highlight")).not.toContain(
            literalWithNoteHl,
          );

          const negCrossNote = await runQuery(
            'edgegamma -"edgedelta note edgeeps"',
            mode,
          );
          expect(idsOf(negCrossNote, "highlight")).toContain(literalWithNoteHl);
          expect(idsOf(negCrossNote, "highlight")).toContain(plainWithNoteHl);

          const negCrossPlain = await runQuery(
            'edgegamma -"edgedelta edgeeps"',
            mode,
          );
          expect(idsOf(negCrossPlain, "highlight")).toContain(
            literalWithNoteHl,
          );
          expect(idsOf(negCrossPlain, "highlight")).toContain(plainWithNoteHl);

          const negSyntheticWord = await runQuery("edgegamma -note", mode);
          expect(idsOf(negSyntheticWord, "highlight")).toContain(
            plainWithNoteHl,
          );
          expect(idsOf(negSyntheticWord, "highlight")).not.toContain(
            literalWithNoteHl,
          );
        }

        const posSyntheticWord = await runQuery("edgeeps note", "lexical");
        expect(idsOf(posSyntheticWord, "highlight")).toEqual([
          literalWithNoteHl,
        ]);

        for (const mode of MODES) {
          const phraseOrTerm = await runQuery(
            '"edgealpha note edgebeta" OR edgegamma',
            mode,
          );
          expect(idsOf(phraseOrTerm, "highlight")).toEqual(
            [literalNoNoteHl, literalWithNoteHl, plainWithNoteHl].sort(),
          );

          const termOrPhrase = await runQuery(
            'zebrafishmissing OR "edgegamma note edgedelta"',
            mode,
          );
          expect(idsOf(termOrPhrase, "highlight")).toEqual([literalWithNoteHl]);

          const phraseOrNegated = await runQuery(
            '"edgealpha note edgebeta" OR -edgeeps',
            mode,
          );
          expect(idsOf(phraseOrNegated, "highlight")).toContain(
            literalNoNoteHl,
          );
          expect(idsOf(phraseOrNegated, "highlight")).not.toContain(
            literalWithNoteHl,
          );
          expect(idsOf(phraseOrNegated, "highlight")).not.toContain(
            plainWithNoteHl,
          );
        }
      }
    } finally {
      await db.client`delete from public.agent_grants where id in (${hlReadGrant}::uuid, ${brainReadGrant}::uuid)`;
      await db.client`delete from public.highlights where id in (${literalNoNoteHl}::uuid, ${literalWithNoteHl}::uuid, ${plainWithNoteHl}::uuid)`;
      await db.client`delete from public.projects where id = ${edgeProject}::uuid`;
    }
  });

  test("matches short and long Notes identically on stopword OR clauses, boundary words, and stemmed negated phrases", async () => {
    const ai = recordingAi("ok");
    const vec = vector({ 0: 1 });
    const core = "headmark telescope article walking dogs";
    const shortNote = await insertNote(
      db,
      spaceId,
      "Short Parity Note",
      "short-parity-r3",
      core,
    );
    await insertChunk(db, spaceId, {
      noteId: shortNote,
      content: core,
      embedding: vec,
    });
    const placeWordAt = (
      current: string,
      boundaryOneBased: number,
      word: string,
      cutBeforeIndex: number,
    ): string => {
      const targetLen = boundaryOneBased - 1 - cutBeforeIndex;
      const gap = Math.max(0, targetLen - current.length);
      const pad = "pad ".repeat(Math.floor(gap / 4));
      const rem = gap - pad.length;
      return `${current}${pad}${" ".repeat(rem)}${word} `;
    };
    let longBody = "headmark ";
    longBody = placeWordAt(longBody, 22_001, "telescope", 4);
    longBody = placeWordAt(longBody, 24_001, "telescope", 4);
    longBody = placeWordAt(longBody, 47_001, "telescope", 4);
    longBody = placeWordAt(longBody, 48_001, "telescope", 4);
    longBody = `${longBody}${"pad ".repeat(200)}article walking dogs ${"pad ".repeat(200)}longtailmark`;
    expect(longBody.length).toBeGreaterThan(48_000);
    expect(longBody.slice(22_000, 22_005)).toBe("scope");
    expect(longBody.slice(24_000, 24_005)).toBe("scope");
    expect(longBody.slice(47_000, 47_005)).toBe("scope");
    expect(longBody.slice(48_000, 48_005)).toBe("scope");
    const longNote = await insertNote(
      db,
      spaceId,
      "Long Parity Note",
      "long-parity-r3",
      longBody,
    );
    await insertChunk(db, spaceId, {
      noteId: longNote,
      content: core,
      embedding: vec,
    });
    const bodyDoc = await insertDocument(db, spaceId, {
      title: "Stopword OR Body Check",
      titleEmbedding: vec,
    });
    const docBodyText = "onlyalpha article walking dogs";
    await insertSnapshot(db, spaceId, bodyDoc, docBodyText);
    await insertChunk(db, spaceId, {
      documentId: bodyDoc,
      chunkIndex: 0,
      content: docBodyText,
      embedding: vec,
    });

    try {
      const stopwordOr = await searchOk(db, {
        ...request("the OR narwhalr3missing"),
        mode: "lexical",
        types: ["note", "document"],
      });
      expect(idsOf(stopwordOr, "note")).not.toContain(shortNote);
      expect(idsOf(stopwordOr, "note")).not.toContain(longNote);
      expect(idsOf(stopwordOr, "document")).not.toContain(bodyDoc);

      const stopwordOrAnd = await searchOk(db, {
        ...request("the OR onlyalpha missingpairterm"),
        mode: "lexical",
        types: ["document"],
      });
      expect(idsOf(stopwordOrAnd, "document")).not.toContain(bodyDoc);

      const scopeSplit = await searchOk(db, {
        ...request("scope"),
        mode: "lexical",
        types: ["note"],
      });
      expect(idsOf(scopeSplit, "note")).not.toContain(shortNote);
      expect(idsOf(scopeSplit, "note")).not.toContain(longNote);

      const teleSplit = await searchOk(db, {
        ...request("tele"),
        mode: "lexical",
        types: ["note"],
      });
      expect(idsOf(teleSplit, "note")).not.toContain(shortNote);
      expect(idsOf(teleSplit, "note")).not.toContain(longNote);

      const wholeWord = await searchOk(db, {
        ...request("telescope"),
        mode: "lexical",
        types: ["note"],
      });
      expect(idsOf(wholeWord, "note")).toContain(shortNote);
      expect(idsOf(wholeWord, "note")).toContain(longNote);

      for (const mode of MODES) {
        const negScope = await searchOk(
          db,
          {
            ...request("headmark -scope"),
            mode,
            types: ["note"],
          },
          ai,
        );
        expect(idsOf(negScope, "note")).toContain(shortNote);
        expect(idsOf(negScope, "note")).toContain(longNote);

        const negTele = await searchOk(
          db,
          {
            ...request("headmark -tele"),
            mode,
            types: ["note"],
          },
          ai,
        );
        expect(idsOf(negTele, "note")).toContain(shortNote);
        expect(idsOf(negTele, "note")).toContain(longNote);

        const stemmedNegPhrase = await searchOk(
          db,
          {
            ...request('article -"walked dogs"'),
            mode,
            types: ["note", "document"],
          },
          ai,
        );
        expect(idsOf(stemmedNegPhrase, "note")).not.toContain(shortNote);
        expect(idsOf(stemmedNegPhrase, "note")).not.toContain(longNote);
        expect(idsOf(stemmedNegPhrase, "document")).not.toContain(bodyDoc);
      }

      const stopwordOrVectorNeg = await searchOk(
        db,
        {
          ...request("the OR quokka -telescope"),
          mode: "hybrid",
          types: ["note"],
        },
        ai,
      );
      expect(idsOf(stopwordOrVectorNeg, "note")).not.toContain(shortNote);
      expect(idsOf(stopwordOrVectorNeg, "note")).not.toContain(longNote);
    } finally {
      await db.client`delete from public.notes where id in (${shortNote}::uuid, ${longNote}::uuid)`;
      await db.client`delete from public.documents where id = ${bodyDoc}::uuid`;
    }
  });

  test("windows long phrase headlines around newline-separated matches without advancing past the match", async () => {
    const newlineBody = `${"leadline\n".repeat(4_500)}cobalt\nmeridian\n${"endline\n".repeat(200)}trailing space`;
    expect(newlineBody.length).toBeGreaterThan(36_000);
    const newlineNote = await insertNote(
      db,
      spaceId,
      "Newline Headline Note",
      "newline-headline-r3",
      newlineBody,
    );
    try {
      const res = await searchOk(db, {
        ...request('"cobalt meridian"'),
        mode: "lexical",
        types: ["note"],
      });
      expect(idsOf(res, "note")).toEqual([newlineNote]);
      const snippet = hitById(res, newlineNote).snippet;
      expect(snippet).toContain("<mark>cobalt</mark>");
      expect(snippet).toContain("<mark>meridian</mark>");
    } finally {
      await db.client`delete from public.notes where id = ${newlineNote}::uuid`;
    }
  });
});

describe("searchLibrary entity slots", () => {
  let db: SpaceDb;
  let userId = "";
  let spaceId = "";
  let bigDoc = "";
  const smallDocs: string[] = [];

  beforeAll(async () => {
    db = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    ({ userId, spaceId } = await createOwner(db));
    bigDoc = await insertDocument(db, spaceId, { title: "Deep sea log" });
    await insertSnapshot(db, spaceId, bigDoc, "kraken kraken kraken");
    await db.client.unsafe(
      `insert into public.chunks (space_id, document_id, chunk_index, content, embedding)
       select $1, $2, g, 'kraken kraken kraken sighting ' || g,
         (('[1,' || (g * 0.00001)::text || ']')::extensions.vector || '${ZERO_TAIL_1534}'::extensions.vector)
       from generate_series(1, 250) g`,
      [spaceId, bigDoc],
    );
    for (let index = 0; index < 5; index += 1) {
      const id = await insertDocument(db, spaceId, { title: `Shore ${index}` });
      smallDocs.push(id);
      const body = `A long shoreline story that mentions a kraken once ${index}`;
      await insertSnapshot(db, spaceId, id, body);
      await insertChunk(db, spaceId, {
        documentId: id,
        content: body,
        embedding: vector({ 0: 1, 1: 5 + index }),
      });
    }
  });

  afterAll(async () => {
    await db.client`delete from auth.users where id = ${userId}`;
    await db.close();
  });

  test("one Document with 250 matching chunks takes one entity slot in both modes", async () => {
    for (const mode of MODES) {
      const output = await searchOk(db, {
        userId,
        spaceId,
        scopes: ALL_READ,
        query: "kraken",
        mode,
        limit: 50,
      });
      expect(output.effectiveMode).toBe(mode);
      expect(hitKeys(output.hits)).toHaveLength(6);
      expect(hitKeys(output.hits)[0]).toBe(`document:${bigDoc}`);
      expect(idsOf(output, "document")).toEqual([bigDoc, ...smallDocs].sort());
    }
  });

  test("returns a second distinct Document in hybrid HNSW mode when one Document has 2,001 closer chunks", async () => {
    const skewProject = await insertProject(db, spaceId, "HNSW Skew Project");
    const skewDoc = await insertDocument(db, spaceId, {
      title: "Skewed Heavy Document",
    });
    const secondDoc = await insertDocument(db, spaceId, {
      title: "Second Distinct Document",
    });
    await addItem(db, spaceId, skewProject, { documentId: skewDoc });
    await addItem(db, spaceId, skewProject, { documentId: secondDoc });
    await insertSnapshot(db, spaceId, skewDoc, "heavy chunked archive");
    await insertSnapshot(db, spaceId, secondDoc, "second distinct archive");
    const zeros = `'${ZERO_TAIL_1534}'::extensions.vector`;
    const near = `('[1]'::extensions.vector
      || extensions.subvector(${zeros}, 1, 1 + g % 1500)
      || ('[' || (0.01 + g * 0.000001)::text || ']')::extensions.vector
      || extensions.subvector(${zeros}, 1, 1533 - g % 1500))`;
    await db.client.unsafe(
      `insert into public.chunks (space_id, document_id, chunk_index, content, embedding)
       select $1, $2, g, 'heavy chunk ' || g, ${near}
       from generate_series(1, 2001) g`,
      [spaceId, skewDoc],
    );
    await insertChunk(db, spaceId, {
      documentId: secondDoc,
      chunkIndex: 0,
      content: "second distinct archive",
      embedding: vector({ 0: 1, 1: 0.5 }),
    });
    try {
      const ai = recordingAi("ok", vector({ 0: 1 }));
      const baseReq: LibrarySearchRequest = {
        userId,
        spaceId,
        scopes: ALL_READ,
        query: "skewvectoronlyr3",
        mode: "hybrid",
        types: ["document"],
        projectIds: [skewProject],
        limit: 10,
      };
      const combined = await searchOk(db, baseReq, ai);
      expect(combined.effectiveMode).toBe("hybrid");
      expect(hitKeys(combined.hits)).toEqual([
        `document:${skewDoc}`,
        `document:${secondDoc}`,
      ]);
      expect(combined.nextCursor).toBeNull();

      const paged = await collectPages(db, { ...baseReq, limit: 1 }, ai);
      expect(paged).toHaveLength(2);
      expect(hitKeys(paged[0]?.hits ?? [])).toEqual([`document:${skewDoc}`]);
      expect(paged[0]?.nextCursor).not.toBeNull();
      expect(hitKeys(paged[1]?.hits ?? [])).toEqual([`document:${secondDoc}`]);
      expect(paged[1]?.nextCursor).toBeNull();
    } finally {
      await db.client`delete from public.documents where id in (${skewDoc}::uuid, ${secondDoc}::uuid)`;
      await db.client`delete from public.projects where id = ${skewProject}::uuid`;
    }
  }, 60_000);
});

describe("searchLibrary [control:library-search-hnsw-isolation] [control:library-search-hnsw-no-window]", () => {
  let db: SpaceDb;
  let userId = "";
  let spaceId = "";
  let otherUserId = "";
  let grantId = "";

  beforeAll(async () => {
    db = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    ({ userId, spaceId } = await createOwner(db));
    const granted = await insertProject(db, spaceId, "Granted");
    for (let index = 0; index < 4; index += 1) {
      const documentId = await insertDocument(db, spaceId, {
        title: index % 2 === 0 ? `Comet field ${index}` : `Orbit log ${index}`,
        titleEmbedding: vector({ 0: 1, 1: index + 1 }),
      });
      await addItem(db, spaceId, granted, { documentId });
      await insertSnapshot(db, spaceId, documentId, `comet trail ${index}`);
      await insertChunk(db, spaceId, {
        documentId,
        content: `comet trail ${index}`,
        embedding: vector({ 0: 1, 2: index + 0.5 }),
      });
      const highlightId = await insertHighlight(db, spaceId, {
        documentId,
        text: `Bright comet note ${index}`,
      });
      await insertChunk(db, spaceId, {
        documentId,
        highlightId,
        content: `Bright comet note ${index}`,
        embedding: vector({ 0: 1, 3: index + 2 }),
      });
    }
    const noteId = await insertNote(
      db,
      spaceId,
      "Orbital mechanics",
      "orbital-mechanics",
      "Kepler",
    );
    await addItem(db, spaceId, granted, { noteId });
    await insertChunk(db, spaceId, {
      noteId,
      content: "Kepler",
      embedding: vector({ 0: 1, 4: 1 }),
    });
    grantId = await createGrant(db, spaceId, ALL_READ, [granted]);
  });

  afterAll(async () => {
    await db.client`delete from auth.users where id in (${userId}, ${otherUserId})`;
    await db.client`vacuum analyze public.chunks, public.documents`;
    await db.close();
  }, 120_000);

  test("20,000 nearer hidden vectors leave a sparse grant bit-identical, and the HNSW branch has no WindowAgg", async () => {
    const request: LibrarySearchRequest = {
      userId,
      spaceId,
      claims: agentClaims(userId, grantId),
      scopes: ALL_READ,
      query: "comet",
      limit: 3,
    };
    const before = await collectPages(db, request);
    expect(before.flatMap((page) => page.hits).length).toBeGreaterThan(8);
    expect(
      before.flatMap((page) => page.hits).some((hit) => hit.kind === "note"),
    ).toBe(true);

    const other = await createOwner(db);
    otherUserId = other.userId;
    const zeros = `'${ZERO_TAIL_1534}'::extensions.vector`;
    const near = `('[1]'::extensions.vector
      || extensions.subvector(${zeros}, 1, 1 + g % 1500)
      || ('[' || (0.001 + (g % 7919) * 0.0000001)::text || ']')::extensions.vector
      || extensions.subvector(${zeros}, 1, 1533 - g % 1500))`;
    const otherDoc = await insertDocument(db, other.spaceId, {
      title: "Comet hidden",
    });
    const hiddenProject = await insertProject(db, spaceId, "Hidden");
    const hiddenDoc = await insertDocument(db, spaceId, {
      title: "Comet hidden here",
      titleEmbedding: vector({ 0: 1 }),
    });
    await addItem(db, spaceId, hiddenProject, { documentId: hiddenDoc });
    await insertSnapshot(db, spaceId, hiddenDoc, "comet hidden body");
    await Promise.all([
      db.client.unsafe(
        `insert into public.chunks (space_id, document_id, chunk_index, content, embedding)
         select $1, $2, g, 'comet hidden', ${near} from generate_series(1, 14000) g`,
        [other.spaceId, otherDoc],
      ),
      db.client.unsafe(
        `insert into public.documents (space_id, kind, title, title_embedding)
         select $1, 'web', 'Comet hidden ' || g, ${near} from generate_series(1, 1000) g`,
        [other.spaceId],
      ),
      db.client.unsafe(
        `insert into public.chunks (space_id, document_id, chunk_index, content, embedding)
         select $1, $2, g, 'comet hidden', ${near} from generate_series(1, 5000) g`,
        [spaceId, hiddenDoc],
      ),
    ]);
    await db.client`analyze public.chunks, public.documents, public.document_snapshots`;

    const after = await collectPages(db, request);
    expect(after).toEqual(before);

    const ownerScopes = new Set<ApiScope>(ALL_READ);
    const context: LibrarySliceContext = {
      spaceId,
      isAgent: false,
      scopes: ownerScopes,
      plan: planLibrarySlices({
        scopes: ownerScopes,
        types: ["document", "highlight", "note"],
        brainStatuses: null,
        highlightOnly: false,
      }),
      readingStatuses: ["inbox", "later", "archived"],
      brainStatuses: null,
      highlightOrigin: null,
      highlightProvenance: null,
      projectIds: null,
      query: "comet",
      phrases: [],
    };
    const bodySource = libraryVectorSources(context).find(
      (source) => source.branch === "doc_body",
    );
    if (bodySource === undefined) throw new Error("Missing body source");
    const { defaultPlan, hnswEligiblePlan } = await withSpaceTransaction(
      db,
      ownerClaims(userId),
      async (tx) => {
        const counted = await tx.execute(vectorCountStatement(bodySource));
        const count = z
          .object({ cnt: z.number() })
          .parse(Array.from(counted)[0]).cnt;
        expect(count).toBeGreaterThan(2000);
        await tx.execute(sql`set local hnsw.ef_search = 200`);
        await tx.execute(sql`set local hnsw.iterative_scan = 'strict_order'`);
        const explained = await tx.execute(
          sql`explain (format json) ${hnswVectorStatement(bodySource, vectorLiteral(vector({ 0: 1 })))}`,
        );
        await tx.execute(sql`set local enable_seqscan = off`);
        await tx.execute(sql`set local enable_sort = off`);
        const forced = await tx.execute(
          sql`explain (format json) ${hnswVectorStatement(bodySource, vectorLiteral(vector({ 0: 1 })))}`,
        );
        return {
          defaultPlan: JSON.stringify(Array.from(explained)),
          hnswEligiblePlan: JSON.stringify(Array.from(forced)),
        };
      },
    );
    expect(defaultPlan).toContain('"Node Type"');
    expect(defaultPlan).not.toContain("WindowAgg");
    expect(hnswEligiblePlan).toContain('"Node Type":"Index Scan"');
    expect(hnswEligiblePlan).toContain(
      '"Index Name":"chunks_embedding_hnsw_idx"',
    );
    expect(hnswEligiblePlan).not.toContain("WindowAgg");

    const ownerHybrid = await searchOk(db, {
      userId,
      spaceId,
      scopes: ALL_READ,
      query: "comet",
      limit: 50,
    });
    expect(ownerHybrid.effectiveMode).toBe("hybrid");
    expect(idsOf(ownerHybrid, "document")).toContain(hiddenDoc);
  }, 300_000);
});

describe("searchLibrary agent set-returning eligibility plans", () => {
  let db: SpaceDb;
  let userId = "";
  let spaceId = "";
  let grantedProjectId = "";
  let grantedDocId = "";
  let inheritedHighlightId = "";
  let brainGrantId = "";
  let brainProjectGrantId = "";
  let highlightGrantId = "";
  let bodyGrantId = "";
  let docBodyGrantId = "";

  beforeAll(async () => {
    db = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    ({ userId, spaceId } = await createOwner(db));
    const granted = await insertProject(db, spaceId, "BulkGranted");
    grantedProjectId = granted;
    const docId = await insertDocument(db, spaceId, {
      title: "Quasar Bulk Reference",
      titleEmbedding: vector({ 5: 1 }),
    });
    grantedDocId = docId;
    await addItem(db, spaceId, granted, { documentId: docId });
    await insertSnapshot(db, spaceId, docId, "quasar bulk body text");
    await insertChunk(db, spaceId, {
      documentId: docId,
      content: "quasar bulk body text",
      embedding: vector({ 5: 1 }),
    });
    inheritedHighlightId = await insertHighlight(db, spaceId, {
      documentId: docId,
      text: "Inherited quasarbeacon passage from bulk document",
    });
    await insertChunk(db, spaceId, {
      documentId: docId,
      highlightId: inheritedHighlightId,
      content: "Inherited quasarbeacon passage from bulk document",
      embedding: vector({ 5: 1, 8: 0.0005 }),
    });
    const zeros = `'${ZERO_TAIL_1534}'::extensions.vector`;
    const vecExpr = `('[0,0,0,0,0,1]'::extensions.vector
      || extensions.subvector(${zeros}, 1, 1 + (g % 1490)::int)
      || ('[' || (0.001 + (g % 7919) * 0.0001)::text || ']')::extensions.vector
      || extensions.subvector(${zeros}, 1, 1528 - (g % 1490)::int))`;
    await db.client.unsafe(
      `with inserted_h as (
        insert into public.highlights (space_id, text, note, provenance, content_hash)
        select
          $1::uuid,
          'Bulk highlight ' || g || ' about quasar astrophysics',
          case when g % 2 = 0 then 'pulsar note ' || g else 'nebula note ' || g end,
          'verified',
          md5($1::text || '-bulk-' || g::text)
        from generate_series(1, 400) g
        returning id, text, note
      ),
      numbered as (
        select id, text, note, row_number() over () as g from inserted_h
      ),
      pi_ins as (
        insert into public.project_items (space_id, project_id, highlight_id)
        select $1::uuid, $2::uuid, id from numbered
        returning highlight_id
      )
      insert into public.chunks (space_id, highlight_id, content, embedding)
      select $1::uuid, id, text || E'\\n\\nNote: ' || note, ${vecExpr}
      from numbered`,
      [spaceId, granted],
    );
    await db.client`analyze public.highlights, public.project_items, public.chunks`;
    brainGrantId = await createGrant(db, spaceId, ["brain:read"], [granted]);
    brainProjectGrantId = await createGrant(
      db,
      spaceId,
      ["brain:read", "projects:read"],
      [granted],
    );
    highlightGrantId = await createGrant(
      db,
      spaceId,
      ["highlights:read"],
      [granted],
    );
    bodyGrantId = await createGrant(
      db,
      spaceId,
      ["brain:read", "source:read"],
      [granted],
    );
    docBodyGrantId = await createGrant(
      db,
      spaceId,
      ["documents:read", "source:read", "projects:read"],
      [granted],
    );
  });

  afterAll(async () => {
    await db.client`delete from auth.users where id = ${userId}`;
    await db.close();
  }, 60_000);

  test("agent search avoids per-row eligibility calls and preserves HNSW scans [control:agent-search-plan]", async () => {
    const brainScopes = new Set<ApiScope>(["brain:read"]);
    const brainContext = (query: string): LibrarySliceContext => ({
      spaceId,
      isAgent: true,
      scopes: brainScopes,
      plan: planLibrarySlices({
        scopes: brainScopes,
        types: ["highlight"],
        brainStatuses: null,
        highlightOnly: false,
      }),
      readingStatuses: ["inbox", "later", "archived"],
      brainStatuses: null,
      highlightOrigin: null,
      highlightProvenance: null,
      projectIds: null,
      query,
      phrases: extractQuotedPhrases(query),
      phraseClauses: extractQueryPhraseClauses(query),
    });
    const bodyScopes = new Set<ApiScope>(["brain:read", "source:read"]);
    const bodyContext: LibrarySliceContext = {
      spaceId,
      isAgent: true,
      scopes: bodyScopes,
      plan: planLibrarySlices({
        scopes: bodyScopes,
        types: ["document"],
        brainStatuses: null,
        highlightOnly: false,
      }),
      readingStatuses: ["inbox", "later", "archived"],
      brainStatuses: null,
      highlightOrigin: null,
      highlightProvenance: null,
      projectIds: null,
      query: "quasar",
      phrases: [],
      phraseClauses: extractQueryPhraseClauses("quasar"),
    };
    const hlReadScopes = new Set<ApiScope>(["highlights:read"]);
    const hlReadContext: LibrarySliceContext = {
      spaceId,
      isAgent: true,
      scopes: hlReadScopes,
      plan: planLibrarySlices({
        scopes: hlReadScopes,
        types: ["highlight"],
        brainStatuses: null,
        highlightOnly: false,
      }),
      readingStatuses: ["inbox", "later", "archived"],
      brainStatuses: null,
      highlightOrigin: null,
      highlightProvenance: null,
      projectIds: null,
      query: "quasar",
      phrases: [],
      phraseClauses: extractQueryPhraseClauses("quasar"),
    };
    const vecLit = vectorLiteral(vector({ 5: 1 }));
    const brainFtsNoNeg = ftsBranches(brainContext("quasar"))[0];
    const brainFtsNeg = ftsBranches(brainContext("quasar -pulsar"))[0];
    const hlReadFts = ftsBranches(hlReadContext)[0];
    const bodyFts = ftsBranches(bodyContext)[0];
    const hlNoNegSource = libraryVectorSources(brainContext("quasar")).find(
      (source) => source.branch === "highlight",
    );
    const hlNegSource = libraryVectorSources(
      brainContext("quasar -pulsar"),
    ).find((source) => source.branch === "highlight");
    const docBodySource = libraryVectorSources(bodyContext).find(
      (source) => source.branch === "doc_body",
    );
    if (
      brainFtsNoNeg === undefined ||
      brainFtsNeg === undefined ||
      hlReadFts === undefined ||
      bodyFts === undefined ||
      hlNoNegSource === undefined ||
      hlNegSource === undefined ||
      docBodySource === undefined
    ) {
      throw new Error("Missing search branch");
    }

    interface PlanNode {
      "Node Type"?: string | undefined;
      "Function Name"?: string | undefined;
      "Actual Rows"?: number | undefined;
      "Actual Loops"?: number | undefined;
      Plans?: readonly PlanNode[] | undefined;
    }
    const PlanNodeSchema: z.ZodType<PlanNode> = z.lazy(() =>
      z.object({
        "Node Type": z.string().optional(),
        "Function Name": z.string().optional(),
        "Actual Rows": z.number().optional(),
        "Actual Loops": z.number().optional(),
        Plans: z.array(PlanNodeSchema).optional(),
      }),
    );
    const ExplainRowSchema = z.object({
      "QUERY PLAN": z.array(z.object({ Plan: PlanNodeSchema })),
    });
    const rootActualRows = (rows: Iterable<unknown>): number => {
      const parsed = z.array(ExplainRowSchema).parse(Array.from(rows));
      return parsed[0]?.["QUERY PLAN"][0]?.Plan["Actual Rows"] ?? 0;
    };
    const collectFunctionLoops = (
      rows: Iterable<unknown>,
      fnName: string,
    ): readonly number[] => {
      const parsed = z.array(ExplainRowSchema).parse(Array.from(rows));
      const loops: number[] = [];
      const visit = (node: PlanNode): void => {
        if (
          node["Node Type"] === "Function Scan" &&
          node["Function Name"] === fnName &&
          node["Actual Loops"] !== undefined
        ) {
          loops.push(node["Actual Loops"]);
        }
        for (const child of node.Plans ?? []) {
          visit(child);
        }
      };
      for (const row of parsed) {
        for (const item of row["QUERY PLAN"]) {
          visit(item.Plan);
        }
      }
      return loops;
    };

    const plans = await withSpaceTransaction(
      db,
      agentClaims(userId, brainGrantId),
      async (tx) => {
        const ftsNoNegRows = await tx.execute(
          sql`explain (analyze, format json) ${brainFtsNoNeg}`,
        );
        const ftsNegRows = await tx.execute(
          sql`explain (analyze, format json) ${brainFtsNeg}`,
        );
        await tx.execute(sql`set local hnsw.ef_search = 200`);
        await tx.execute(sql`set local hnsw.iterative_scan = 'strict_order'`);
        await tx.execute(sql`set local enable_seqscan = off`);
        await tx.execute(sql`set local enable_bitmapscan = off`);
        await tx.execute(sql`set local enable_sort = off`);
        const hlNoNegRows = await tx.execute(
          sql`explain (analyze, format json) ${hnswVectorStatement(hlNoNegSource, vecLit)}`,
        );
        const hlNegRows = await tx.execute(
          sql`explain (analyze, format json) ${hnswVectorStatement(hlNegSource, vecLit)}`,
        );
        return {
          ftsNoNeg: {
            text: JSON.stringify(Array.from(ftsNoNegRows)),
            loops: collectFunctionLoops(
              ftsNoNegRows,
              "library_eligible_highlights",
            ),
          },
          ftsNeg: {
            text: JSON.stringify(Array.from(ftsNegRows)),
            loops: collectFunctionLoops(
              ftsNegRows,
              "library_eligible_highlights",
            ),
          },
          hlNoNeg: {
            text: JSON.stringify(Array.from(hlNoNegRows)),
            rows: rootActualRows(hlNoNegRows),
            loops: collectFunctionLoops(
              hlNoNegRows,
              "library_eligible_highlights",
            ),
          },
          hlNeg: {
            text: JSON.stringify(Array.from(hlNegRows)),
            rows: rootActualRows(hlNegRows),
            loops: collectFunctionLoops(
              hlNegRows,
              "library_eligible_highlights",
            ),
          },
        };
      },
    );
    const hlReadPlan = await withSpaceTransaction(
      db,
      agentClaims(userId, highlightGrantId),
      async (tx) => {
        const rows = await tx.execute(
          sql`explain (analyze, format json) ${hlReadFts}`,
        );
        return {
          text: JSON.stringify(Array.from(rows)),
          loops: collectFunctionLoops(rows, "library_eligible_highlights"),
        };
      },
    );
    const bodyPlans = await withSpaceTransaction(
      db,
      agentClaims(userId, bodyGrantId),
      async (tx) => {
        const ftsRows = await tx.execute(
          sql`explain (analyze, format json) ${bodyFts}`,
        );
        await tx.execute(sql`set local hnsw.ef_search = 200`);
        await tx.execute(sql`set local hnsw.iterative_scan = 'strict_order'`);
        await tx.execute(sql`set local enable_seqscan = off`);
        await tx.execute(sql`set local enable_bitmapscan = off`);
        await tx.execute(sql`set local enable_sort = off`);
        const hnswRows = await tx.execute(
          sql`explain (analyze, format json) ${hnswVectorStatement(docBodySource, vecLit)}`,
        );
        return {
          fts: {
            text: JSON.stringify(Array.from(ftsRows)),
            loops: collectFunctionLoops(
              ftsRows,
              "library_eligible_document_ids",
            ),
          },
          hnsw: {
            text: JSON.stringify(Array.from(hnswRows)),
            rows: rootActualRows(hnswRows),
            loops: collectFunctionLoops(
              hnswRows,
              "library_eligible_document_ids",
            ),
          },
        };
      },
    );

    for (const item of [plans.ftsNoNeg, plans.ftsNeg, hlReadPlan]) {
      expect(item.loops).toEqual([1]);
    }
    for (const item of [plans.hlNoNeg, plans.hlNeg]) {
      expect(item.rows).toBeGreaterThan(0);
      expect(item.loops).toEqual([1]);
      expect(item.text).toContain('"Index Name":"chunks_embedding_hnsw_idx"');
      expect(item.text).not.toContain("WindowAgg");
      expect(item.text).not.toContain("Nested Loop");
    }
    expect(bodyPlans.fts.loops).toEqual([1]);
    expect(bodyPlans.hnsw.rows).toBeGreaterThan(0);
    expect(bodyPlans.hnsw.loops).toEqual([1]);
    expect(bodyPlans.hnsw.text).toContain(
      '"Index Name":"chunks_embedding_hnsw_idx"',
    );
    expect(bodyPlans.hnsw.text).not.toContain("WindowAgg");
    expect(bodyPlans.hnsw.text).not.toContain("Nested Loop");

    const brainLexicalStart = performance.now();
    const brainLexical = await searchOk(db, {
      userId,
      spaceId,
      claims: agentClaims(userId, brainGrantId),
      scopes: ["brain:read"],
      query: "quasar",
      mode: "lexical",
      types: ["highlight"],
      limit: 50,
    });
    const brainLexicalMs = performance.now() - brainLexicalStart;
    expect(brainLexical.hits).toHaveLength(50);
    expect(brainLexical.nextCursor).not.toBeNull();
    expect(brainLexicalMs).toBeLessThan(2000);

    const brainNegStart = performance.now();
    const brainNeg = await searchOk(db, {
      userId,
      spaceId,
      claims: agentClaims(userId, brainGrantId),
      scopes: ["brain:read"],
      query: "quasar -pulsar",
      mode: "hybrid",
      types: ["highlight"],
      limit: 50,
    });
    const brainNegMs = performance.now() - brainNegStart;
    expect(brainNeg.effectiveMode).toBe("hybrid");
    expect(brainNeg.hits).toHaveLength(50);
    expect(
      brainNeg.hits.every(
        (hit) => !hit.snippet.toLowerCase().includes("pulsar"),
      ),
    ).toBe(true);
    expect(brainNegMs).toBeLessThan(2000);

    const hlLexicalStart = performance.now();
    const hlLexical = await searchOk(db, {
      userId,
      spaceId,
      claims: agentClaims(userId, highlightGrantId),
      scopes: ["highlights:read"],
      query: "quasar",
      mode: "lexical",
      types: ["highlight"],
      limit: 50,
    });
    const hlLexicalMs = performance.now() - hlLexicalStart;
    expect(hlLexical.hits).toHaveLength(50);
    expect(hlLexical.nextCursor).not.toBeNull();
    expect(hlLexicalMs).toBeLessThan(2000);

    const projectScopes = new Set<ApiScope>(["brain:read", "projects:read"]);
    const projectCtx: LibrarySliceContext = {
      spaceId,
      isAgent: true,
      scopes: projectScopes,
      plan: planLibrarySlices({
        scopes: projectScopes,
        types: ["highlight"],
        brainStatuses: null,
        highlightOnly: false,
      }),
      readingStatuses: ["inbox", "later", "archived"],
      brainStatuses: null,
      highlightOrigin: null,
      highlightProvenance: null,
      projectIds: [grantedProjectId],
      query: "quasar",
      phrases: [],
      phraseClauses: extractQueryPhraseClauses("quasar"),
    };
    const projectFts = ftsBranches(projectCtx)[0];
    const projectVec = libraryVectorSources(projectCtx).find(
      (source) => source.branch === "highlight",
    );
    if (projectFts === undefined || projectVec === undefined) {
      throw new Error("Missing project-filtered Highlight branch");
    }
    const projectPlans = await withSpaceTransaction(
      db,
      agentClaims(userId, brainProjectGrantId),
      async (tx) => {
        const ftsRows = await tx.execute(
          sql`explain (analyze, format json) ${projectFts}`,
        );
        await tx.execute(sql`set local hnsw.ef_search = 200`);
        await tx.execute(sql`set local hnsw.iterative_scan = 'strict_order'`);
        await tx.execute(sql`set local enable_seqscan = off`);
        await tx.execute(sql`set local enable_bitmapscan = off`);
        await tx.execute(sql`set local enable_sort = off`);
        const hnswRows = await tx.execute(
          sql`explain (analyze, format json) ${hnswVectorStatement(projectVec, vecLit)}`,
        );
        return {
          ftsText: JSON.stringify(Array.from(ftsRows)),
          ftsLoops: collectFunctionLoops(
            ftsRows,
            "library_eligible_highlights",
          ),
          hnswText: JSON.stringify(Array.from(hnswRows)),
          hnswRows: rootActualRows(hnswRows),
          hnswLoops: collectFunctionLoops(
            hnswRows,
            "library_eligible_highlights",
          ),
        };
      },
    );
    expect(projectPlans.ftsLoops).toEqual([1]);
    expect(projectPlans.ftsText).not.toContain('"Join Type":"Semi"');
    expect(projectPlans.ftsText).not.toContain('"Node Type":"Materialize"');
    expect(projectPlans.hnswRows).toBeGreaterThan(0);
    expect(projectPlans.hnswLoops).toEqual([1]);
    expect(projectPlans.hnswText).toContain(
      '"Index Name":"chunks_embedding_hnsw_idx"',
    );
    expect(projectPlans.hnswText).not.toContain('"Join Type":"Semi"');
    expect(projectPlans.hnswText).not.toContain("Nested Loop");

    const projectSearch = await searchOk(db, {
      userId,
      spaceId,
      claims: agentClaims(userId, brainProjectGrantId),
      scopes: ["brain:read", "projects:read"],
      query: "quasarbeacon",
      mode: "lexical",
      types: ["highlight"],
      projectIds: [grantedProjectId],
      limit: 20,
    });
    expect(idsOf(projectSearch, "highlight")).toEqual([inheritedHighlightId]);

    const ownerScopes = new Set<ApiScope>(ALL_READ);
    const ownerProjectCtx: LibrarySliceContext = {
      spaceId,
      isAgent: false,
      scopes: ownerScopes,
      plan: planLibrarySlices({
        scopes: ownerScopes,
        types: ["highlight"],
        brainStatuses: null,
        highlightOnly: false,
      }),
      readingStatuses: ["inbox", "later", "archived"],
      brainStatuses: null,
      highlightOrigin: null,
      highlightProvenance: null,
      projectIds: [grantedProjectId],
      query: "quasar",
      phrases: [],
      phraseClauses: extractQueryPhraseClauses("quasar"),
    };
    const ownerProjectVec = libraryVectorSources(ownerProjectCtx).find(
      (source) => source.branch === "highlight",
    );
    if (ownerProjectVec === undefined) {
      throw new Error("Missing owner project-filtered Highlight branch");
    }
    const ownerProjectHnsw = await withSpaceTransaction(
      db,
      ownerClaims(userId),
      async (tx) => {
        await tx.execute(sql`set local hnsw.ef_search = 200`);
        await tx.execute(sql`set local hnsw.iterative_scan = 'strict_order'`);
        await tx.execute(sql`set local enable_seqscan = off`);
        await tx.execute(sql`set local enable_bitmapscan = off`);
        await tx.execute(sql`set local enable_sort = off`);
        const rows = await tx.execute(
          sql`explain (analyze, format json) ${hnswVectorStatement(ownerProjectVec, vecLit)}`,
        );
        return {
          text: JSON.stringify(Array.from(rows)),
          rows: rootActualRows(rows),
        };
      },
    );
    expect(ownerProjectHnsw.rows).toBeGreaterThan(0);
    expect(ownerProjectHnsw.text).toContain(
      '"Index Name":"chunks_embedding_hnsw_idx"',
    );
    expect(ownerProjectHnsw.text).not.toContain('"Join Filter"');
    expect(ownerProjectHnsw.text).not.toContain('"Node Type":"Materialize"');
    expect(ownerProjectHnsw.text).not.toContain("Nested Loop");
    expect(ownerProjectHnsw.text).not.toContain("WindowAgg");

    const ownerDocNegCtx = (
      projectIds: readonly string[] | null,
    ): LibrarySliceContext => ({
      spaceId,
      isAgent: false,
      scopes: ownerScopes,
      plan: planLibrarySlices({
        scopes: ownerScopes,
        types: ["document"],
        brainStatuses: null,
        highlightOnly: false,
      }),
      readingStatuses: ["inbox", "later", "archived"],
      brainStatuses: null,
      highlightOrigin: null,
      highlightProvenance: null,
      projectIds,
      query: "quasar -pulsar",
      phrases: [],
      phraseClauses: extractQueryPhraseClauses("quasar -pulsar"),
    });
    const ownerTitleNegVec = libraryVectorSources(ownerDocNegCtx(null)).find(
      (source) => source.branch === "doc_title",
    );
    const ownerBodyNegVec = libraryVectorSources(ownerDocNegCtx(null)).find(
      (source) => source.branch === "doc_body",
    );
    const ownerBodyProjectNegVec = libraryVectorSources(
      ownerDocNegCtx([grantedProjectId]),
    ).find((source) => source.branch === "doc_body");
    const ownerHlByDocVec = libraryVectorSources({
      ...ownerProjectCtx,
      projectIds: null,
      documentId: grantedDocId,
      query: "quasar -pulsar",
      phraseClauses: extractQueryPhraseClauses("quasar -pulsar"),
    }).find((source) => source.branch === "highlight");
    const ownerHlByIdVec = libraryVectorSources({
      ...ownerProjectCtx,
      projectIds: null,
      highlightId: inheritedHighlightId,
      query: "quasar -pulsar",
      phraseClauses: extractQueryPhraseClauses("quasar -pulsar"),
    }).find((source) => source.branch === "highlight");
    const agentDocScopes = new Set<ApiScope>([
      "documents:read",
      "source:read",
      "projects:read",
    ]);
    const agentBodyNegVec = libraryVectorSources({
      spaceId,
      isAgent: true,
      scopes: agentDocScopes,
      plan: planLibrarySlices({
        scopes: agentDocScopes,
        types: ["document"],
        brainStatuses: null,
        highlightOnly: false,
      }),
      readingStatuses: ["inbox", "later", "archived"],
      brainStatuses: null,
      highlightOrigin: null,
      highlightProvenance: null,
      projectIds: [grantedProjectId],
      query: "quasar -pulsar",
      phrases: [],
      phraseClauses: extractQueryPhraseClauses("quasar -pulsar"),
    }).find((source) => source.branch === "doc_body");
    if (
      ownerTitleNegVec === undefined ||
      ownerBodyNegVec === undefined ||
      ownerBodyProjectNegVec === undefined ||
      ownerHlByDocVec === undefined ||
      ownerHlByIdVec === undefined ||
      agentBodyNegVec === undefined
    ) {
      throw new Error("Missing negation or ID-filtered vector branch");
    }

    const ownerNegPlans = await withSpaceTransaction(
      db,
      ownerClaims(userId),
      async (tx) => {
        const defaultBodyRows = await tx.execute(
          sql`explain (analyze, format json) ${hnswVectorStatement(ownerBodyNegVec, vecLit)}`,
        );
        await tx.execute(sql`set local hnsw.ef_search = 200`);
        await tx.execute(sql`set local hnsw.iterative_scan = 'strict_order'`);
        await tx.execute(sql`set local enable_seqscan = off`);
        await tx.execute(sql`set local enable_bitmapscan = off`);
        await tx.execute(sql`set local enable_sort = off`);
        const forcedTitleRows = await tx.execute(
          sql`explain (analyze, format json) ${hnswVectorStatement(ownerTitleNegVec, vecLit)}`,
        );
        const forcedBodyRows = await tx.execute(
          sql`explain (analyze, format json) ${hnswVectorStatement(ownerBodyNegVec, vecLit)}`,
        );
        const forcedBodyProjRows = await tx.execute(
          sql`explain (analyze, format json) ${hnswVectorStatement(ownerBodyProjectNegVec, vecLit)}`,
        );
        const forcedHlDocRows = await tx.execute(
          sql`explain (analyze, format json) ${hnswVectorStatement(ownerHlByDocVec, vecLit)}`,
        );
        const forcedHlIdRows = await tx.execute(
          sql`explain (analyze, format json) ${hnswVectorStatement(ownerHlByIdVec, vecLit)}`,
        );
        return {
          defaultBody: {
            text: JSON.stringify(Array.from(defaultBodyRows)),
            rows: rootActualRows(defaultBodyRows),
          },
          forcedTitle: {
            text: JSON.stringify(Array.from(forcedTitleRows)),
            rows: rootActualRows(forcedTitleRows),
          },
          forcedBody: {
            text: JSON.stringify(Array.from(forcedBodyRows)),
            rows: rootActualRows(forcedBodyRows),
          },
          forcedBodyProj: {
            text: JSON.stringify(Array.from(forcedBodyProjRows)),
            rows: rootActualRows(forcedBodyProjRows),
          },
          forcedHlDoc: {
            text: JSON.stringify(Array.from(forcedHlDocRows)),
            rows: rootActualRows(forcedHlDocRows),
          },
          forcedHlId: {
            text: JSON.stringify(Array.from(forcedHlIdRows)),
            rows: rootActualRows(forcedHlIdRows),
          },
        };
      },
    );
    const agentBodyNegPlan = await withSpaceTransaction(
      db,
      agentClaims(userId, docBodyGrantId),
      async (tx) => {
        await tx.execute(sql`set local hnsw.ef_search = 200`);
        await tx.execute(sql`set local hnsw.iterative_scan = 'strict_order'`);
        await tx.execute(sql`set local enable_seqscan = off`);
        await tx.execute(sql`set local enable_bitmapscan = off`);
        await tx.execute(sql`set local enable_sort = off`);
        const rows = await tx.execute(
          sql`explain (analyze, format json) ${hnswVectorStatement(agentBodyNegVec, vecLit)}`,
        );
        return {
          text: JSON.stringify(Array.from(rows)),
          rows: rootActualRows(rows),
          loops: collectFunctionLoops(rows, "library_eligible_document_ids"),
        };
      },
    );

    expect(ownerNegPlans.defaultBody.rows).toBeGreaterThan(0);
    expect(ownerNegPlans.defaultBody.text).not.toContain('"Join Filter"');
    expect(ownerNegPlans.defaultBody.text).not.toContain(
      '"Node Type":"Materialize"',
    );
    expect(ownerNegPlans.defaultBody.text).not.toContain('"Join Type":"Anti"');
    expect(ownerNegPlans.forcedTitle.rows).toBeGreaterThan(0);
    expect(ownerNegPlans.forcedTitle.text).toContain(
      '"Index Name":"documents_title_embedding_hnsw_idx"',
    );
    expect(ownerNegPlans.forcedTitle.text).not.toContain('"Join Filter"');
    expect(ownerNegPlans.forcedTitle.text).not.toContain(
      '"Node Type":"Materialize"',
    );
    expect(ownerNegPlans.forcedTitle.text).not.toContain("Nested Loop");
    expect(ownerNegPlans.forcedTitle.text).not.toContain("WindowAgg");
    expect(ownerNegPlans.forcedTitle.text).not.toContain('"Join Type":"Anti"');
    for (const item of [
      ownerNegPlans.forcedBody,
      ownerNegPlans.forcedBodyProj,
      ownerNegPlans.forcedHlDoc,
      ownerNegPlans.forcedHlId,
      agentBodyNegPlan,
    ]) {
      expect(item.rows).toBeGreaterThan(0);
      expect(item.text).toContain('"Index Name":"chunks_embedding_hnsw_idx"');
      expect(item.text).not.toContain('"Join Filter"');
      expect(item.text).not.toContain('"Node Type":"Materialize"');
      expect(item.text).not.toContain("Nested Loop");
      expect(item.text).not.toContain("WindowAgg");
      expect(item.text).not.toContain('"Join Type":"Anti"');
    }
    expect(agentBodyNegPlan.loops).toEqual([1]);
  }, 60_000);
});
