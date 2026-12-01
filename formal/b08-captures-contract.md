# B08 Capture Events contract

This contract defines the acceptance criteria for the Capture Event ledger across all 11 entry doors, RLS and column-level state locks, Inbox fallback, bounded replay with claim-token fencing, 30-day payload purge, and `/inbox` failed-captures UI.

- [criterion:B08-RLS-1] Authenticated SQL state mutations and cross-Space transitions fail PostgreSQL `42501`, cross-Space result foreign keys fail `23503`, and Space delete cascades with 0 `23502` errors.
- [criterion:B08-IDEM-1] All 11 entry doors commit `capture_events` before target writes, dedupe identical `(space_id, provider, idempotency_key)` keys, return `409` on payload digest mismatch, persist `failed` outside target rollback, and reclaim expired `processing` leases.
- [criterion:B08-FALLBACK-1] `saveUrl` with `projectId` rejects PATs without `projects:write` (`403`), attaches active and archived Projects plus repeated URLs, and routes deleted Projects to Inbox (`resolvedToInbox: true`) or `404` when `fallbackToInbox` is `false`.
- [criterion:B08-REPLAY-1] Failed captures list and retry across REST, tRPC, and MCP, enqueue IDs-only `capture.replay` jobs, fence stale claim tokens on discard, revert dispatch failures to `failed`, and return `409` on terminal retries.
- [criterion:B08-PURGE-1] `purgeCompletedCapturePayloadsTask` clears `payload` and sets `payload_purged_at` only on `completed` captures older than 30 days while keeping metadata, digest, and result pointers intact.
- [criterion:B08-UI-1] `/inbox` renders failed captures with `@almetia/ui` controls and triggers retry and discard over typed `/trpc` with 0 `/v1` calls.
