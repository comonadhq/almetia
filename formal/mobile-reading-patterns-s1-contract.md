# Mobile Reading Patterns S1 (#193)

## Criteria

- [criterion:UX-1] Shared reading state map defines `loading`, `empty`, `offline`, `queued`, `failed`, and `synced` across phone, tablet, and Android, verified by mounted RN tests.
- [criterion:CAP-1] Capture persists one idempotency key per `(space, intent, project)` across restart while preserving distinct explicit Project saves.
- [criterion:CAP-2] Android image shares stage durable verified bytes before queued status and retain finalized media IDs across crash recovery and ack cleanup.
- [criterion:CAP-3] Android image staging accepts 10,485,760-byte files and rejects 10,485,761-byte, empty, corrupt, bad-dimension, or revoked-URI sources.
- [criterion:CAP-4] Signed-out capture drafts block unowned writes, enforce Space ownership before retry, and release once after sign-in and Space verification.
- [criterion:CAP-5] Deleted-Project Inbox fallback notice shows once per Capture Event across views and survives sync receipts missing a Document ID.
- [criterion:CAP-6] Capture retries target the original Capture Event ID and stop without creating duplicate Capture Events at the retry limit.
- [criterion:CAP-7] `Read now` opens a Document before its Snapshot arrives, polls delayed Document IDs cleanly, and handles cancel or timeout without duplicate saves.
- [criterion:SEARCH-1] Mobile search drops late responses and obsolete page chains on query, session, or Space change and rejects repeated cursors.
- [criterion:SEARCH-2] Only offline or transport failures trigger SQLite FTS5 fallback; HTTP `401`, `402`, `403`, `500`, aborts, and malformed replies surface directly.
- [criterion:SEARCH-3] SQLite FTS5 quotes operators safely, keeps punctuation-only queries empty, preserves literal `%` and `_`, and marks full tokens safely in snippets.
- [criterion:SEARCH-4] Reader and FTS5 share `captured_at DESC, id DESC` Snapshot ordering, commit rows, FTS, and cursor atomically, backfill 500 Documents plus a 2 MiB Snapshot fast, and preserve metadata after body eviction.
- [criterion:SEARCH-5] Pending triage, Project memberships, edits, deletes, and legacy outbox rows apply before paging both search sources with zero duplicate IDs while preserving local Project matches.
- [criterion:SEARCH-6] Anchored online and cached hits open identical safe routes and UTF-16 offsets, while masked, private, mismatched-citation, and unanchored hits omit raw markup and parent links.
- [criterion:SEARCH-7] Switching between `library.search` and `fts5` (including mid-page transport fallback) resets cursors and offsets cleanly.
- [criterion:CACHE-1] Durable Keep-offline pins survive 500 MiB LRU eviction across restarts and set `autoCachePaused` when capacity fills with pinned content.
- [criterion:CACHE-2] Shared Document Media paths are reference-counted across Documents and deleted only after the final live reference disappears.
- [criterion:CACHE-3] Pinning migrates media to `Paths.document` with byte-size verification before switching database references so `Paths.cache` clears keep pinned media intact.
- [criterion:CACHE-4] Interrupted media migrations and disk-full failures roll back cleanly and recover orphaned copies on startup.
- [criterion:CACHE-5] Sign-out marks recoverable purge state across both storage roots and finishes sweeping leftovers on restart if media deletion fails mid-way.
- [criterion:SYNC-1] Rapid `expo-network` reconnect bursts coalesce into one active drain, preserve work added mid-drain in one follow-up, and drop follow-ups on invalidation.
- [criterion:SYNC-2] Mid-drain disconnects resume with original idempotency keys and tuple Sync Cursor order whether failure occurs before or after server ack.
- [criterion:ROW-1] Revision-bound `UndoToast` restores matching triage (including Discard) and refuses Undo after expiry, concurrent pull revision advance, or newer triage.
- [criterion:ROW-2] `DocumentRow` and `NativeContextMenu` expose accessible offline triage, Brain State, Keep-offline, and one-tap resume actions without requiring edge swipe gestures.
- [criterion:ROW-3] Today, Inbox, Library, and Project detail views derive from one consistent projection across queued triage and failed-op rejection discard while keeping Triage State and Brain State separate.
