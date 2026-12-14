# B06 Standalone Highlights contract

This contract defines the acceptance criteria for Standalone Highlights, Snapshot text anchors, canonical highlight hashing, Document delete conversion, conflict reporting across all three doors, null-Document retrieval and recall paths, and SQLite sync rebuild.

- [criterion:B06-HASH-1] Invalid Highlight origins fail PostgreSQL `23514`, foreign Snapshot anchors fail HTTP `400`, and one shared `contentHashMaterial` function hashes Document and Standalone Highlights across connectors, doors, and SQL backfill.
- [criterion:B06-CONV-1] Deleting a Document locks the Document `FOR UPDATE`, converts all active Highlights into `verified` Standalone Highlights with copied attribution, nulls Highlight `chunks.document_id`, preserves Recall Cards and notes, and avoids unique-index collisions with matching direct Standalone Highlights.
- [criterion:B06-CONF-1] Duplicate or concurrent direct Standalone Highlight creates with changed attributes and colliding standalone updates return `409 target_conflict` with `existingHighlightId` across REST, tRPC, and MCP while leaving the stored Highlight unchanged.
- [criterion:B06-NULL-1] Indexed Standalone Highlights work with `documentId: null` across `library.search` (`evergreen` scope), `brain.relatedHighlights`, `brain.ghostreader`, and `recall.upgradeActiveCard` with zero crashes.
- [criterion:B06-SQLITE-1] Pre-B02 and post-B02 SQLite stores atomically rebuild `highlights` with nullable `document_id` and apply conversion sync deltas that update `document_id` to `null` while keeping Recall Cards readable offline.
