import { describe, expect, test } from "bun:test";
import {
  encodeHighlightListCursor,
  ListHighlightsInputSchema,
} from "./highlights";
import { NoteListInputSchema } from "./notes";
import {
  classifyListCursor,
  DEFAULT_LIBRARY_READING_STATUSES,
  decodeLibrarySearchCursor,
  encodeLibrarySearchCursor,
  type LibrarySearchCursor,
  LibrarySearchCursorSchema,
  LibrarySearchFiltersSchema,
  type LibrarySearchHit,
  LibrarySearchHitSchema,
  LibrarySearchInputSchema,
  type LibrarySearchOutput,
  LibrarySearchOutputSchema,
} from "./search";

const DOC_ID = "5f0c6b8e-1d2a-4c3b-9e8f-7a6b5c4d3e2f";
const HIGHLIGHT_ID = "7d4e2c1b-3a5f-4e6d-8c9b-0a1f2e3d4c5b";
const PROJECT_ID = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";

const rankedCursor: LibrarySearchCursor = {
  version: 1,
  fingerprint: "fp_3c9a1e",
  effectiveMode: "lexical",
  score: 0.032_786_885_245_901_64,
  kind: "highlight",
  id: HIGHLIGHT_ID,
};
const encodedRanked = encodeLibrarySearchCursor(rankedCursor);
const encodedChronological = encodeHighlightListCursor({
  createdAt: "2026-12-07T12:34:56.789123Z",
  id: HIGHLIGHT_ID,
});

function base64UrlJson(value: unknown): string {
  return btoa(JSON.stringify(value))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function rawCursorWith(override: string): string {
  const json = JSON.stringify(rankedCursor).replace(
    `"score":${rankedCursor.score}`,
    `"score":${override}`,
  );
  return btoa(json)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

describe("library search cursor [criterion:LIB-SEARCH-SCHEMA-1] [control:library-search-schemas]", () => {
  test("round-trips every field exactly through base64url", () => {
    expect(encodedRanked).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeLibrarySearchCursor(encodedRanked)).toEqual(rankedCursor);
  });

  test.each([
    ["non-base64 text", "not a cursor!"],
    ["a chronological Highlight cursor", encodedChronological],
    ["an unknown version", base64UrlJson({ ...rankedCursor, version: 2 })],
    ["a non-UUID id", base64UrlJson({ ...rankedCursor, id: "doc-1" })],
    ["an unknown kind", base64UrlJson({ ...rankedCursor, kind: "chunk" })],
    [
      "an unknown mode",
      base64UrlJson({ ...rankedCursor, effectiveMode: "vector" }),
    ],
    [
      "an empty fingerprint",
      base64UrlJson({ ...rankedCursor, fingerprint: "" }),
    ],
    ["an extra key", base64UrlJson({ ...rankedCursor, offset: 40 })],
    ["an infinite score", rawCursorWith("1e999")],
    ["a string score", base64UrlJson({ ...rankedCursor, score: "0.5" })],
  ])("decode rejects %s", (_name, raw) => {
    expect(decodeLibrarySearchCursor(raw)).toBeNull();
    expect(LibrarySearchCursorSchema.safeParse(raw).success).toBe(false);
  });

  test("schema refines without transforming and caps length at 1024", () => {
    expect(LibrarySearchCursorSchema.parse(encodedRanked)).toBe(encodedRanked);
    const invalid = LibrarySearchCursorSchema.safeParse("bad");
    expect(invalid.error?.issues.map((issue) => issue.message)).toEqual([
      "Invalid search cursor",
    ]);
    const oversized = encodeLibrarySearchCursor({
      ...rankedCursor,
      fingerprint: "f".repeat(800),
    });
    expect(decodeLibrarySearchCursor(oversized)?.fingerprint).toBe(
      "f".repeat(800),
    );
    expect(LibrarySearchCursorSchema.safeParse(oversized).success).toBe(false);
  });
});

describe("library search input", () => {
  test("applies defaults and keeps blank queries for zero-hit handling", () => {
    expect(LibrarySearchInputSchema.parse({ query: "  spaced  " })).toEqual({
      query: "spaced",
      mode: "hybrid",
      readingStatuses: ["inbox", "later", "archived"],
      limit: 20,
    });
    expect(LibrarySearchInputSchema.parse({ query: "   " }).query).toBe("");
    expect(LibrarySearchFiltersSchema.parse({}).readingStatuses).toEqual([
      ...DEFAULT_LIBRARY_READING_STATUSES,
    ]);
  });

  test("parses combined filters, coerced limit, and a ranked cursor", () => {
    expect(
      LibrarySearchInputSchema.parse({
        query: "memory palace",
        mode: "lexical",
        types: ["highlight", "note"],
        projectIds: [PROJECT_ID],
        readingStatuses: ["discarded"],
        brainStatuses: ["evergreen"],
        highlightOrigin: "standalone",
        highlightProvenance: "verified",
        limit: "50",
        cursor: encodedRanked,
      }),
    ).toEqual({
      query: "memory palace",
      mode: "lexical",
      types: ["highlight", "note"],
      projectIds: [PROJECT_ID],
      readingStatuses: ["discarded"],
      brainStatuses: ["evergreen"],
      highlightOrigin: "standalone",
      highlightProvenance: "verified",
      limit: 50,
      cursor: encodedRanked,
    });
  });

  test.each([
    ["a query over 500 characters", { query: "a".repeat(501) }],
    ["a missing query", {}],
    ["limit 0", { query: "a", limit: 0 }],
    ["limit 51", { query: "a", limit: 51 }],
    ["an unknown key", { query: "a", offset: 20 }],
    ["a non-UUID Project", { query: "a", projectIds: ["project-1"] }],
    ["an unknown entity type", { query: "a", types: ["chunk"] }],
    ["a chronological cursor", { query: "a", cursor: encodedChronological }],
    ["a NUL byte inside the query", { query: "spaced\0repetition" }],
    ["a NUL-only query", { query: "\0" }],
  ])("rejects %s", (_name, input) => {
    expect(LibrarySearchInputSchema.safeParse(input).success).toBe(false);
  });

  test("rejects NUL bytes in Highlight and Note list search queries", () => {
    expect(
      ListHighlightsInputSchema.safeParse({ query: "hello\0world" }).success,
    ).toBe(false);
    expect(
      NoteListInputSchema.safeParse({ query: "hello\0world" }).success,
    ).toBe(false);
  });
});

const documentHit: LibrarySearchHit = {
  id: DOC_ID,
  kind: "document",
  title: "Spaced repetition",
  snippet: "…the <mark>spacing</mark> effect…",
  snippetMasked: false,
  matchedIn: ["title", "body"],
  sources: ["fts", "vector"],
  score: 0.04,
  appUrl: `/documents/${DOC_ID}`,
  citation: {
    kind: "document",
    documentId: DOC_ID,
    title: "Spaced repetition",
    author: null,
    canonicalUrl: "https://example.com/spaced",
    projectIds: [PROJECT_ID],
  },
};

describe("library search hits and output", () => {
  test("parses a Document hit and a page with a next cursor", () => {
    expect(LibrarySearchHitSchema.parse(documentHit)).toEqual(documentHit);
    const page: LibrarySearchOutput = {
      query: "spacing",
      requestedMode: "hybrid",
      effectiveMode: "lexical",
      hits: [documentHit],
      nextCursor: encodedRanked,
    };
    expect(LibrarySearchOutputSchema.parse(page)).toEqual(page);
  });

  test.each([
    ["a citation of another kind", { ...documentHit, kind: "highlight" }],
    ["empty matchedIn", { ...documentHit, matchedIn: [] }],
    ["empty sources", { ...documentHit, sources: [] }],
    ["an unknown signal", { ...documentHit, sources: ["ilike"] }],
  ])("hit rejects %s", (_name, hit) => {
    expect(LibrarySearchHitSchema.safeParse(hit).success).toBe(false);
  });

  test("output rejects an invalid next cursor", () => {
    expect(
      LibrarySearchOutputSchema.safeParse({
        query: "spacing",
        requestedMode: "hybrid",
        effectiveMode: "hybrid",
        hits: [],
        nextCursor: encodedChronological,
      }).success,
    ).toBe(false);
  });
});

describe("list cursor classification", () => {
  test.each([
    ["no cursor", undefined, "spacing", null],
    [
      "a chronological cursor without a query",
      encodedChronological,
      undefined,
      {
        kind: "chronological",
        createdAt: "2026-12-07T12:34:56.789123Z",
        id: HIGHLIGHT_ID,
      },
    ],
    [
      "a chronological cursor with a blank query",
      encodedChronological,
      "   ",
      {
        kind: "chronological",
        createdAt: "2026-12-07T12:34:56.789123Z",
        id: HIGHLIGHT_ID,
      },
    ],
    [
      "a ranked cursor with a query",
      encodedRanked,
      " spacing ",
      { kind: "ranked", cursor: rankedCursor },
    ],
    [
      "a chronological cursor with a query",
      encodedChronological,
      "spacing",
      "invalid",
    ],
    ["a ranked cursor without a query", encodedRanked, undefined, "invalid"],
    ["a ranked cursor with a blank query", encodedRanked, " ", "invalid"],
    ["a malformed cursor with a query", "garbage", "spacing", "invalid"],
    ["a malformed cursor without a query", "garbage", undefined, "invalid"],
  ] as const)("classifies %s", (_name, cursor, query, expected) => {
    expect(classifyListCursor(cursor, query)).toEqual(expected);
  });

  test("highlights.list input accepts both cursor kinds and rejects others", () => {
    expect(
      ListHighlightsInputSchema.parse({
        query: "spacing",
        cursor: encodedRanked,
      }).cursor,
    ).toBe(encodedRanked);
    expect(
      ListHighlightsInputSchema.parse({ cursor: encodedChronological }).cursor,
    ).toBe(encodedChronological);
    expect(
      ListHighlightsInputSchema.safeParse({ cursor: "garbage" }).success,
    ).toBe(false);
  });
});
