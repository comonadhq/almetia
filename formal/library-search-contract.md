# Unified Hybrid Library Search (#194)

## Criteria

- [criterion:LIB-SEARCH-PARITY-1] Given a body phrase past 12,000 chars or across chunks on the latest Snapshot, tRPC, REST `/v1/library/search`, and real MCP SDK `library_search` return identical hits with `citation`, `appUrl`, and OpenAPI 3.1 examples while excluding superseded Snapshots.
- [criterion:LIB-SEARCH-SCOPE-1] Given all ten `#194` fixtures, narrow owner PATs, `highlights:read` plus `source:read`, and 20,000 nearer hidden vectors, zero out-of-scope records, snippets, citations, or ranking effects leak, and removing `source:read` matches zero body chunks identically.
- [criterion:LIB-SEARCH-CURSOR-1] Given 201 tied entities, membership edits, or mid-page mode shifts, keyset pages stay unique and limit-invariant, stale or mode-mismatched cursors fail `400`, and revoked or unauthorized callers fail `401` or `403` before cursor decode.
- [criterion:LIB-SEARCH-UX-1] Given quoted phrases, stopwords, list query delegation (`highlights.list`, `notes.list`), `Cmd+K`, and `/search`, quoted hits require `fts`, blank or stopword queries return zero hits, `Cmd+K` aborts stale work and restores focus, `/search` syncs `?q=` and history, and axe passes.
- [criterion:LIB-SEARCH-PERF-1] Given concurrent Snapshot writes, failed title embeds, a 20,000-vector corpus, and a 180-Document exact-vector representative library, superseded vectors retire, the HNSW statement is eligible for `Index Scan` on `chunks_embedding_hnsw_idx` with zero `WindowAgg`, and 50-sample DB p95 stays under 300 ms separate from AI time.
- [criterion:LIB-SEARCH-DB-1] Bounded stored `tsvector` GIN (`documents`, `highlights`, `notes`), `title_embedding` HNSW, `(space_id, id)` vector indexes, library RLS helpers, and `chunks_agent_select` isolate `almetia_agent` and `source:read` in PostgreSQL pgTAP.
- [criterion:LIB-SEARCH-SCHEMA-1] `LibrarySearchInputSchema`, `LibrarySearchOutputSchema`, `LibrarySearchCursorSchema` (`.refine()`), `classifyListCursor`, and `ListHighlightsInputSchema` validate strict input bounds, cursor invariants, and ranked-vs-chronological routing.
- [criterion:LIB-SEARCH-DATA-1] Overlapping 160-char full-Snapshot chunk replacement runs atomically in one transaction with idempotent retries, pre-upgrade 12k repair, and null `title_embedding` clearing on failed renames.
