# 0015. Unified hybrid library search replaces brain.search and scopes by RLS

Status: Accepted
Date: 2026-12-13
Ticket: #194
Supersedes: none
Amends: 0004 D2, 0010 D3
Amended by: 0016

## Context

`brain.search` (`GET /v1/brain/search`, MCP `brain_search`) runs hybrid FTS and `pgvector` search over `public.chunks` only, defaults to `brain_status = 'evergreen'`, returns raw chunk hits without pagination or snippets, and omits Document titles and Documents without Snapshots (`packages/domain-retrieval/src/search.ts`, `packages/supabase/supabase/schemas/06_graph_chunks.sql`).
Meanwhile `highlights.list` and `notes.list` run separate `ILIKE` searches, and portal `Cmd+K` searches only static commands (`apps/app/src/components/app-shell.tsx`).
GitHub issue `#194` requires full-text search across Document titles, Document bodies, Highlights, and Evergreen Notes over authorized Projects in REST and MCP with `source:read` isolation, deduplication, snippets, stable pagination, and zero out-of-scope leakage.

## Decisions

### D1. One `library.search` door replaces `brain.search` and defaults to all non-discarded library records in caller scope

Almetia exposes `library.search` (`GET /v1/library/search`, MCP `library_search`) as the single search door across tRPC, REST `/v1`, MCP, web `/search`, and `Cmd+K`, migrating every caller before deleting `brain.search` and `search.ts` in the same PR.
Default `library.search` includes `inbox`, `later`, and `archived` Triage States across all Brain States (excluding `discarded` unless requested) while preserving existing daily recall rules from ADR 0004 and ADR 0008 (amending ADR 0004 D2 for search only).
Non-empty `query` calls on `highlights.list` and `notes.list` delegate to the same engine with prebuilt combinable filters instead of `ILIKE`, preserving Highlight parent-author, attribution, and Note slug search.

### D2. Multi-scope `AgentPolicy`, token-scope gating, and PostgreSQL RLS enforce per-entity search scopes and `source:read` blindness

`AgentPolicy` adds an `anyOf` operation set restricted at compile time to `projectTarget: "rls"`.
`library.search` admits callers holding `documents:read`, `highlights:read`, or `brain:read` (denying `source:read` alone), and enforces both token scopes (including narrow ungranted owner PATs across search branches and citations) and `almetia_agent` RLS per slice (`documents` under `documents:read`, Document body `chunks` under `source:read` with `documents:read` or `brain:read` and never `highlights:read` plus `source:read` alone, `highlights` under `highlights:read` and Highlight `chunks` under `highlights:read` or `brain:read`, `notes` under `brain:read`), amending ADR 0010 D3 while leaving shared `related.ts` and `routing.ts` helpers untouched.
An agent without `source:read` gets the exact same hits, ranks, and snippets as on a library with zero Document body chunks, and a brain-only agent hydrates visible Highlight chunks without exposing ungranted parent Document metadata.
Filtering by `projectIds` requires `projects:read` and intersects silently with granted Projects so ungranted IDs never leak.

### D3. Supabase hybrid search runs `UNION ALL` indexed FTS and isolated vector branches with pure TS competition RRF

`documents` (`title`, `author`), `highlights` (`text`, `note`, `chapter`, `attributed_work`, `attributed_to`), and `notes` (`title`, `slug`, `body_markdown`) add bounded stored `tsvector` GIN columns (`left(coalesce(...), 65536)` on short fields and `48000` on `notes.body_markdown` plus bounded 40,000-char overlapping tail scans and bounded overlapping Note chunks so worst-case 200,000-char multibyte Notes never exceed PostgreSQL 1 MiB `tsvector` limits while searching and verifying exact phrases across full Note text), and `documents` adds `title_embedding` (`extensions.vector(1536)` HNSW populated via Vercel AI SDK `embedMany`, cleared to null on title-rename gateway failure) under `documents:read` RLS so metadata stays separate from `source:read` bodies.
Document body FTS and vectors stay on overlapping active latest-Snapshot chunks in `public.chunks` (160-char word overlap, atomic replacement on Snapshot updates or repairs, plus latest-Snapshot phrase verification for quoted queries) so 2 MiB transcripts never fail `tsvector` limits and cross-chunk phrases match cleanly.
`searchLibrary` runs inside one read-only `repeatable read` transaction with citation hydration. Vector branches run exact scoped cosine ranking over `(space_id, id)` whenever visible embedded rows are at most 2,000 (preventing hidden-tenant HNSW starvation) and HNSW `strict_order` (`ef_search >= 200`, zero `WindowAgg`) above 2,000.
In `hybrid` mode, pure TypeScript runs entity-deduplicated competition RRF (`k = 60`, `fts = 1.5`, `vector = 1.0`) over 200 entities per branch; in `lexical` mode, SQL keyset pagination scans complete FTS matches with no 200-entity cap.
Quoted phrases require an `fts` match, blank or punctuation-only or stopword-only queries return zero hits, AI gateway failures fall back to `lexical` mode cleanly, and stale or mode-mismatched cursors fail closed (`400`).

## Domain and effects

Terms. Space, Document, Snapshot, Highlight, Standalone Highlight, Project, Project Membership, Agent Grant, Evergreen Note, Triage State, Brain State

```domain
context Brain
agg  LibrarySearch @ packages/domain-retrieval/src/library-search.ts: LibrarySearchPage, SearchLibrary -> PageServed
inv  I1 LibrarySearch: an agent without source:read gets the same hits, ranks and snippets as with zero Document body chunks
inv  I2 LibrarySearch: a page holds one hit per entity, ranks ignore pageSize and cursor, and a stale cursor fails closed
cap  SpaceDb [network] @ packages/runtime/src/index.ts: searchRead(read), chunksWrite(write)
cap  Ai [network] @ packages/domain-ai/src/service.ts: embedTexts(read)
step prepareQuery : LibrarySearchRequest -> Eff<Ai.embedTexts, never, PreparedSearch>
step loadCandidates : PreparedSearch -> Eff<SpaceDb.searchRead, RetrievalError | LibrarySearchCursorStale, CandidateSet>
step rankEntities : CandidateSet -> RankedPage
step hydratePage : RankedPage -> Eff<SpaceDb.searchRead, RetrievalError, LibrarySearchPage>
flow searchLibrary = prepareQuery >=> loadCandidates >=> rankEntities >=> hydratePage
law  L1 I1 removing source:read leaves hits, ranks and snippets equal to a library with no body chunks   check: prop library-search-source-read-blind
law  L2 I2 every page sequence is duplicate-free, limit-invariant, and a changed fingerprint returns LibrarySearchCursorStale   check: prop library-search-keyset
law  L3 SpaceDb a Snapshot reindex replaces all its chunks in one transaction and a retry yields the same chunk set   check: prop snapshot-chunks-replace
rung R3
```

## Consequences

- Every search surface (REST, MCP, tRPC, `/search`, `Cmd+K`, `/highlights`, `/notes`) shares one ranking, authorization, and filter engine with zero duplicate `ILIKE` or chunk-search paths.
- Existing external scripts calling `/v1/brain/search` or MCP `brain_search` must switch to `/v1/library/search` and `library_search`.
- Overlapping active chunks plus an atomic repair path cover long Snapshots, 2 MiB transcripts, and cross-chunk phrases without hitting PostgreSQL `tsvector` size or position caps.
- Scoped exact vector scans below 2,000 visible vectors eliminate hidden-tenant HNSW starvation while keeping large Spaces fast under HNSW.
- `brain.relatedHighlights` and Project routing stay separate and continue sharing `rrf.ts`, `sql-score.ts`, `RetrievalError`, and their existing SQL eligibility helpers.

## Alternatives considered

- Keep both `brain.search` and `library.search`. Rejected because two search doors duplicate ranking, filters, and authorization rules across callers.
- Add a stored `tsvector` column directly on `document_snapshots.markdown_content`. Rejected because PostgreSQL limits `tsvector` to 1 MiB and 16,383 positions while Almetia accepts 2 MiB transcripts, which would abort migrations or writes.
- Implement RRF and keyset slicing in one `SECURITY INVOKER` PostgreSQL RPC function using `rank() over`. Rejected because `WindowAgg` breaks HNSW early exit (`be804d64`) and duplicates `rrf.ts`.
- Return `403` when `projectIds` contains an ungranted Project ID. Rejected because distinguishing ungranted from nonexistent IDs creates an existence oracle.
