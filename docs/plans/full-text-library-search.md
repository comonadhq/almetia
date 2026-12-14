---
plan: full-text-library-search
tier: standard
status: active
home: repo
tracker: ["#194"]
delegate: off
checkpoints: report
owner-gates: [production merge, hosted migration, money, legal, accounts, secrets, client messages, destructive resets]
execute: [S1]
reviewed: 2026-12-13
terms: [Space, Document, Snapshot, Highlight, Standalone Highlight, Project, Project Membership, Agent Grant, Evergreen Note, Triage State, Brain State]
---

# Readers and agents run one unified hybrid search across authorized Projects

Almetia replaces `brain.search` and `ILIKE` filters with one Supabase hybrid search engine across tRPC, REST `/v1`, MCP, web `/search`, and `Cmd+K`.
Every query combines indexed PostgreSQL full-text search and Vercel AI SDK `pgvector` embeddings under `FORCE ROW LEVEL SECURITY` (`almetia_agent`) with token-scope and `source:read` isolation.
This ships GitHub issue `#194`, unblocks the API and agent row of `#192`, and removes duplicate search paths in one PR.

## Context

- Only `public.chunks` holds a stored `tsv` GIN index today (`packages/supabase/supabase/schemas/06_graph_chunks.sql`). Document titles sit outside `public.chunks`, Documents without a Snapshot hold zero chunks, and `packages/domain-ingestion/src/persist.ts` caps imported Snapshots at one 12,000-char chunk.
- PostgreSQL `tsvector` caps positions at 16,383 and size below 1 MiB, while transcripts allow 2 MiB (`packages/schemas/src/youtube.ts`). Body search stays on bounded overlapping chunks in `public.chunks` instead of raw `document_snapshots` `tsvector` columns.
- Ungranted owner PATs run as `authenticated` (`apps/api/src/auth/jwks.ts`), so RLS alone cannot narrow per-token read scopes. Shared helpers `document_search_eligible` and `highlight_search_eligible` also serve `related.ts` and `routing.ts`.
- `apps/api/src/rest/router.ts` (`buildOpenApiDocument`) omits parameter schemas and examples today. `apps/app/src/components/app-shell.tsx` (`Cmd+K`) filters only static commands, while `/highlights` and `/notes` use `ILIKE`.

## Goal

Goal. Readers and agents run one Supabase hybrid search across Documents, Highlights, and Evergreen Notes in allowed Projects over tRPC, REST, MCP, `/search`, and `Cmd+K`.
Decision. Can one `library.search` engine with stored `tsvector` GIN, AI SDK HNSW, multi-scope RLS, and combinable filters replace `brain.search` and `ILIKE` with zero leakage?
Done when. `bun test tooling/e2e/pilot-m6/library-search.test.ts` proves body phrase, title, Highlight, and Evergreen Note hits over REST and MCP with zero leaks and p95 under 300 ms.

## Scope

- In. Hosted SQL migration for bounded `tsvector` GIN (`documents`, `highlights`, `notes`), `title_embedding` HNSW, `(space_id, id)` vector indexes, library RLS helpers, and pgTAP.
- In. Search, filter, and cursor schemas in `packages/schemas` (`highlights.ts` included), `AgentPolicy` plus Share Preview in `grants.ts`, and `CommandStatus` plus `useAsyncOptions` in `@almetia/ui`.
- In. Unified `searchLibrary` engine, overlapping full-Snapshot chunking and repair, AI SDK `title_embedding` writes, `library.search` registration, list delegation, and caller migration before deleting `brain.search` and `search.ts`.
- In. OpenAPI 3.1 `parameters` and examples in `GET /v1/openapi.json`, `apps/docs/content/docs/api-and-mcp.mdx`, marketing updates, live `Cmd+K` search, upgraded `/search`, E2E proof, and ChangeProof.
- Out. Mobile `apps/mobile/app/search.tsx` offline SQLite search, in-Document `ReaderFindBar` (`Cmd+F`), new search boxes on `/library` or `/inbox`, and `brain.relatedHighlights` or Project routing replacement.

## Decisions

| # | Kind | Decision | Rejected | Door | Settled | Record |
|---|---|---|---|---|---|---|
| D1 | goal | Ship `#194` as one `standard` tier plan unifying global, API, MCP, `Cmd+K`, and on-page search in one PR | Separate backend and UI PRs or keeping multiple search paths | two-way | user R1 | plan |
| D2 | tech | Expose `library.search` (`GET /v1/library/search`, MCP `library_search`) as the only search door, migrate every caller first, and delete `brain.search` plus `search.ts` in the same PR | Upgrading `brain.search` in place or breaking builds mid-PR | one-way | user R3 | ADR 0015 D1 |
| D3 | rule | Admit `library.search` with `documents:read`, `highlights:read`, or `brain:read` (deny `source:read` alone), enforce token scopes plus RLS per slice and citation, require `source:read` for bodies, and intersect `projectIds` silently | RLS-only owner PATs, `highlights:read` plus `source:read` body leaks, or 403 oracles | one-way | user R1 | ADR 0015 D2 |
| D4 | rule | Default `library.search` to non-discarded records (`inbox`, `later`, `archived`, all Brain States) in caller scope while keeping existing daily recall rules (ADR 0004 and ADR 0008) unchanged | Defaulting library search to `evergreen` only | one-way | user R1 | ADR 0015 D1 |
| D5 | tech | Add bounded stored `tsvector` GIN (`left(coalesce(...), 65536)`) on `documents`, `highlights`, and `notes`, `title_embedding` HNSW on `documents`, `(space_id, id)` vector indexes, dedicated library RLS helpers, and updated `chunks_agent_select` | Unbounded `document_snapshots` `tsvector` (1 MiB Postgres limit) or editing shared `related.ts` helpers | one-way | user R3 | ADR 0015 D3 |
| D6 | tech | Run hybrid search via `UNION ALL` indexed FTS and vector branches (exact scoped scan when visible vectors <= 2,000; HNSW `strict_order` above) plus citations in one `repeatable read` tx, pure TS RRF (`k=60`, `fts=1.5`, `vector=1.0`), AI SDK `embedMany`, and FTS fallback | SQL `rank() over` RPC (`#181`), separate citation tx, or unguarded HNSW starvation | one-way | evidence | ADR 0015 D3 |
| D7 | rule | Deduplicate to one hit per entity before branch caps with best `ts_headline` snippet (masked without `source:read`), `matchedIn`, sorted visible-only `citation.projectIds`, and portal `appUrl` | Raw multi-chunk hits, one Document filling 200 slots, or hidden parent URLs | two-way | user R1 | plan |
| D8 | tech | Use opaque base64url `.refine()` keyset cursors over `(score desc, kind asc, id asc)` carrying effective mode plus query, filter, Space, and visibility fingerprint; fail `401`/`403` before decode and `400` on stale or mode shift | Numeric `offset`, `.transform()` cursors (`#149`), or silent mid-page mode shift | two-way | user R1 | plan |
| D9 | rule | Delegate non-empty `query` on `highlights.list` (matching Highlight fields plus visible parent `documents.title_tsv`) and `notes.list` (matching title, slug, and body) to `searchLibrary` with prebuilt filters, keeping existing DTOs and chronological blank lists | Keeping ad-hoc `ILIKE` paths or dropping author, attribution, or slug matching | two-way | user R3 | plan |
| D10 | rule | Keep Navigation, Actions, and Theme commands in `Cmd+K` alongside live debounced `library.search` hits and a `/search?q=...` link, upgrade `/search` with `?q=` sync and combinable filters, and leave mobile offline SQLite untouched | Stripping navigation commands from `Cmd+K` or changing mobile offline search | two-way | user R3 | plan |
| D11 | rule | Overlap body chunks (160 chars) plus latest-Snapshot phrase check on quoted queries (`"..."`), return zero hits on blank or stopword queries, emit OpenAPI 3.1 `parameters` from `.meta`, keep engine limit 100 (`library.search` 50), and keep `notes.list` cursorless | Cross-chunk phrase misses, vector hits on stopwords, or static OpenAPI YAML | two-way | user R3 | plan |
| D12 | rule | Support complete SQL keyset pagination in `lexical` mode (no 200-entity cap) and a documented 200-entity-per-branch candidate bound in `hybrid` mode | Capping `lexical` mode pagination at 200 entities | two-way | user R4 | plan |

## Domain and effects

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

## Sessions

### S1 Unified Supabase hybrid search across SQL, three doors, `Cmd+K`, `/search`, and docs

State. now
Depends on. None.
Exit.
- Given a body phrase past 12,000 chars or across chunks on the latest Snapshot, REST and MCP return the hit with `citation` and `appUrl`. `[criterion:LIB-SEARCH-PARITY-1]`
- Given all ten `#194` fixtures, narrow owner PATs, `highlights:read` plus `source:read`, and 20,000 nearer hidden vectors, zero out-of-scope data or ranking effects leak. `[criterion:LIB-SEARCH-SCOPE-1]`
- Given 201 tied entities, membership edits, or mid-page gateway shifts, pages stay unique and limit-invariant. Stale cursors fail `400`, and inactive grants fail `401` or `403`. `[criterion:LIB-SEARCH-CURSOR-1]`
- Given quoted phrases, stopwords, list queries, and `Cmd+K` plus `/search`, quoted hits need `fts`, list hits preserve author and slug search, and axe passes. `[criterion:LIB-SEARCH-UX-1]`
- Given concurrent Snapshot writes, failed title embeds, and 2,000 Documents, old vectors clear and `EXPLAIN` has zero `WindowAgg`. DB p95 stays under 300 ms within 140s shard budget. `[criterion:LIB-SEARCH-PERF-1]`
Proof. `bun test tooling/e2e/pilot-m6/library-search.test.ts`
Baseline. `tooling/e2e/pilot-m6/library-search.test.ts` is absent and `/library/search` is missing from `apps/api/src/doors.test.ts` on `main`.

| # | Step | Wave | Lane | Files | Covers | Exit | Proof | Checkpoint |
|---|---|---|---|---|---|---|---|---|
| 1 | Add bounded `tsvector` GIN (`documents`, `highlights`, `notes`), `title_embedding` HNSW, `(space_id, id)` vector indexes, library RLS helpers, migration, Drizzle schema, and pgTAP | W1 | integrator | packages/supabase/supabase/schemas/04_sources_documents.sql, packages/supabase/supabase/schemas/05_notes_highlights_recall.sql, packages/supabase/supabase/schemas/06_graph_chunks.sql, packages/supabase/supabase/schemas/12_agent_grants.sql, packages/supabase/supabase/migrations/, packages/db/src/schema/index.generated.ts, packages/supabase/supabase/tests/spaces.test.sql | D3, D5 | `schema:drift`, lock-hold rehearsal on concurrent writes plus rollback/restart, and updated pgTAP plan pass while `related.ts` helpers stay intact | `bun run schema:drift && bun run test:pgtap` | approve one-way |
| 2 | Add search schemas, `highlights.ts` cursor union, multi-scope `AgentPolicy`, Share Preview update, and `@almetia/ui` `CommandStatus` plus `useAsyncOptions` | W1 | a | packages/schemas/src/search.ts, packages/schemas/src/highlights.ts#cursor, packages/schemas/src/index.ts#search, packages/schemas/src/search.test.ts, apps/api/src/services/grants.ts#agentPolicy, apps/api/src/services/grants.test.ts, packages/ui/src/components/command.tsx, packages/ui/src/index.ts#command, packages/ui/src/components/actions.test.tsx | D3, D8, D10, D11 | Cursor `.refine()`, `classifyListCursor`, `AgentPolicy` `anyOf` + `rls`, Share Preview, and `CommandStatus` unit tests pass | `bun test packages/schemas packages/ui apps/api/src/services/grants.test.ts` | report |
| 3 | Implement `searchLibrary` engine (scoped exact vector <= 2,000, HNSW above, latest-Snapshot phrase check, same-tx citations, lexical completeness) alongside `search.ts` and prove retrieval laws | W2 | a | packages/domain-retrieval/package.json, packages/domain-retrieval/src/error.ts, packages/domain-retrieval/src/library-rank.ts, packages/domain-retrieval/src/library-pipeline.ts#prepareQuery, packages/domain-retrieval/src/library-pipeline.ts#loadCandidates, packages/domain-retrieval/src/library-pipeline.ts#rankEntities, packages/domain-retrieval/src/library-pipeline.ts#hydratePage, packages/domain-retrieval/src/library-search.ts, packages/domain-retrieval/src/index.ts#librarySearch, packages/domain-retrieval/src/related.ts, packages/domain-retrieval/src/routing.ts, packages/domain-retrieval/src/library-search.test.ts | D3, D4, D6, D7, D8, D11, D12 | Pure RRF, phrase, stopword, cursor, narrow-PAT, `highlights:read` plus `source:read`, brain-only, 20k hidden-vector exactness, and 201-tie tests pass | `bun test packages/domain-retrieval` | report |
| 4 | Add 160-char chunk overlap, atomic full-Snapshot chunk replacement plus pre-upgrade repair, image-caption chunks, and AI SDK `title_embedding` writes (null on failure) across every Document writer | W2 | b | packages/domain-ingestion/src/chunker.ts, packages/domain-ingestion/src/persist.ts#chunks, packages/domain-ingestion/src/feeds.ts#chunks, packages/domain-ingestion/src/telegram.ts#titleEmbedding, apps/tasks/src/trigger/documents.ts#titleEmbedding, apps/tasks/src/trigger/captures.ts#titleEmbedding, apps/api/src/services/captures.ts#titleEmbedding, apps/api/src/services/export.ts#titleEmbedding, apps/api/src/services/sync.ts#titleEmbedding, apps/api/src/trpc/router.ts#saveUrlTitleEmbedding | D5, D6, D11 | Snapshots over 12,000 chars, repairs, and image captions index without breaking Highlight chunks, superseded chunks retire, and failed renames null `title_embedding` | `bun test packages/domain-ingestion apps/tasks/src/trigger/documents.test.ts apps/tasks/src/trigger/captures.test.ts apps/api/src/services/export.test.ts` | report |
| 5 | Register `library.search` door, delegate list queries, run citations in same `repeatable read` tx, emit OpenAPI `parameters` and examples, assert `AgentPolicy` parity, and test API doors | W3 | integrator | apps/api/src/trpc/init.ts, apps/api/src/trpc/router.ts#librarySearch, apps/api/src/app.ts, apps/api/src/rest/router.ts#openapi, apps/api/src/services/citations.ts#tx, apps/api/src/services/notes.ts#listQuery, tooling/parity/doors.test.ts#agentPolicy, apps/api/src/doors.test.ts, apps/api/src/recall-brain.test.ts | D2, D3, D7, D9, D11, D12 | `typecheck`, `parity:doors`, narrow-PAT citations, REST array parsing, MCP `structuredContent`, and list query delegation pass while `brain.search` still compiles for W4 migration | `bun run typecheck && bun run parity:doors && bun test apps/api` | report |
| 6 | Migrate web `api.ts`, `Cmd+K`, `/search`, Share Preview copy, and `pilot-m2/portal.test.ts` from `brain.search` to `library.search` | W4 | a | apps/app/src/lib/api.ts#search, apps/app/src/components/app-shell.tsx#palette, apps/app/src/app/(portal)/search/page.tsx, apps/app/src/components/settings/agent-grant-form.tsx#preview, apps/app/src/test/app-shell.test.tsx, apps/app/src/test/portal-m2.test.tsx, apps/app/src/test/portal-polish.test.tsx, apps/app/src/test/agent-grants.test.tsx, apps/app/src/lib/api.test.ts, tooling/e2e/pilot-m2/portal.test.ts | D1, D2, D9, D10 | `Cmd+K` aborts stale work and restores focus, `/search` syncs `?q=` and history, Share Preview updates, and `typecheck` plus React Doctor pass | `bun run typecheck && bun test apps/app && bun run lint:react-doctor` | approve ui |
| 7 | Publish OpenAPI and MCP examples in docs and update marketing snippets | W4 | b | apps/docs/content/docs/api-and-mcp.mdx, apps/web/src/components/workflow-preview.tsx, apps/web/src/components/feature-sections.tsx | D2, D11 | Docs publish whole-scope and one-Project REST and MCP examples for `library.search` and docs plus web builds pass | `bun run --filter=@almetia/docs build && bun run --filter=@almetia/web typecheck` | report |
| 8 | Delete `brain.search` and `search.ts` (plus `index.ts` export), migrate remaining tests, and prove `#194` fixtures, MCP SDK, repeated-sample p95, and Playwright `Cmd+K` plus `/search` | W5 | integrator | apps/api/src/trpc/router.ts#deleteBrainSearch, packages/domain-retrieval/src/index.ts#deleteLegacy, packages/domain-retrieval/src/search.ts, packages/domain-retrieval/src/search.test.ts, packages/domain-retrieval/src/retrieval.test.ts, apps/api/src/doors.test.ts, apps/api/src/recall-brain.test.ts, apps/api/src/services/export.test.ts, tooling/e2e/pilot-m6/library-search.test.ts, tooling/e2e/pilot-m6/grants.test.ts, tooling/e2e/pilot-m6/mcp-client.test.ts, tooling/e2e/pilot-m6/index.test.ts, tooling/e2e/pilot-m2/projects.test.ts, tooling/e2e/pilot-m2/highlights.test.ts, tooling/e2e/pilot-m5/export-delete.test.ts, tooling/e2e/m1.test.ts, tooling/e2e/ui-smoke-interactions.spec.ts, tooling/e2e/ui-smoke-experience-m1.spec.ts | D1, D2, D3, D4, D7, D8, D9, D10, D12 | Zero references to `brain.search` remain, `typecheck` and `parity:doors` pass, ten `#194` fixtures plus MCP SDK, p95 under 300 ms, and Playwright axe checks pass | `bun run typecheck && bun run parity:doors && bun test tooling/e2e/pilot-m6/library-search.test.ts && bun test tooling/e2e/pilot-m6 && bun run test:e2e:ui` | report |
| 9 | Add TLA+ model, contract, links matrix, and ChangeProof manifest, and graduate ADR 0015 domain block | W6 | integrator | formal/LibrarySearch.tla, formal/LibrarySearch.cfg, formal/library-search-contract.md, formal/library-search-links.json, .astack/proof/full-text-library-search.json, docs/adr/0015-unified-hybrid-library-search-replaces-brain-search-and-scopes-by-rls.md | D2, D3, D5, D6, D8 | `astack check proof --base origin/main`, `astack check adr --base origin/main`, and `astack check spec-drift` pass with TLC zero violations | `astack check spec-drift formal/library-search-links.json && astack check proof --base origin/main` | report |

## How each step runs

- Step 1 rehearses lock-hold time, concurrent writes, interruption, rollback, and restart on populated local data (never `supabase db reset` on shared `postgres`). Hosted apply waits for owner approval of the measured lock window before merge.
- Step 6 edits web portal UI (`Cmd+K` and `/search`). Verify desktop and mobile viewports in light and dark themes with zero axe errors, abort handling, and focus recovery.
- Step 9 removes prior manifests under `.astack/proof/` per the ChangeProof base rule and adds the `domain` block to ADR 0015 once controls exist.

## Proof

- `bun test tooling/e2e/pilot-m6/library-search.test.ts`, `bun run parity:doors`, `bun run schema:drift`, `bun run test:pgtap`, `bun run lint`, `bun run lint:react-doctor`, `bun run typecheck`, `bun run test`, `bun run test:e2e:ui`, and `astack check proof --base origin/main` pass on the session branch.
- Scope controls test narrow owner PATs (`library-search-owner-pat-scopes`) and `highlights:read` plus `source:read` returning zero bodies. They also prove brain-only hydration, 20k hidden-vector parity (`library-search-hnsw-isolation`), status intersections, and silent `projectIds` (`library-search-project-no-oracle`).
- Query controls test blank, punctuation, and stopword zero-hit outputs plus cross-chunk quoted `fts` phrases (`library-search-phrase-fts`). Page controls test 201 tied entities across limits 1 and 50, membership or content edits, gateway shifts, and list parity (`library-search-list-subset`).
- Data controls test 2 MiB transcripts, pre-upgrade 12k chunk repair, superseded Snapshot retirement, image captions, and null `title_embedding` on failed renames. Door and UI controls test REST arrays, MCP `structuredContent`, `Cmd+K` abort and Escape focus, and `/search` history races.
- Latency controls verify zero `WindowAgg` (`library-search-hnsw-no-window`), 50-sample DB p95 under 300 ms separate from AI time, and full `test-db-shard` under 140s.

## Premises

- Overlapping `public.chunks` (160 chars) plus atomic repair covers 12k imports, image captions, 2 MiB transcripts, and cross-chunk phrases below Postgres limits. Falsifier. Run a 2 MiB transcript, a repaired 12k import, a superseded Snapshot, and a chunk-boundary phrase (`DATA-1`, `QUERY-2`).
- Exact scoped scans below 2,000 vectors plus HNSW `strict_order` above keep sparse grants bit-identical under 20k hidden vectors and DB p95 under 300 ms. Falsifier. Compare sparse grant pages before and after 20,000 hidden vectors and time 50 samples plus `test-db-shard` against 140s (`SCOPE-7`, `PERF-1`).
- Bounded `documents.title_tsv` (`left(..., 65536)`) serves legacy Documents with null `title_embedding`, and title updates clear stale vectors when AI fails. Falsifier. Rename a Document title during gateway failure and verify the old vector yields zero influence (`DATA-3`).

## Risks

- Adding bounded stored `tsvector` columns rewrites existing rows in `documents`, `highlights`, and `notes`. Step 1 measures exact lock-hold duration under concurrent writes before hosted approval (`DATA-4`).
- Very large single Spaces above 2,000 embedded chunks rely on HNSW `ef_search` tuning. Step 8 measures repeated p95 and recall on 50,000 chunks (`PERF-1`).
- Existing Spaces keep null `title_embedding` until re-extraction or backfill. Stored `title_tsv` serves complete lexical title recall immediately.

## Gates

None. All passing gates are recorded in the plan trail.

## Unresolved questions

None.
