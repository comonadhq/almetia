# B02 offline sync contract

This contract defines the acceptance criteria for transaction-safe paged sync, outbox reply rules, and Space wipes.

## Criteria

- [criterion:SYNC-1] Each synced row stores a writer transaction id and a global sequence. `sync.pull` returns rows strictly below snapshot `xmin` in `(sync_xid, sync_seq)` order.
- [criterion:SYNC-2] Mobile and desktop clients loop pulls with `(sinceXid, sinceSeq)` until `hasMore` is false. Clients receive every committed row once with no skips or duplicates.
- [criterion:SYNC-3] Outbox flush marks non-transient 4xx replies as `failed` with a reason. Replies 401, 408, 429, and 5xx stay queued with bounded backoff. A 401 reply asks the user to sign in. Flush sends only items of the active Space.
- [criterion:SYNC-4] Mobile sign-out, mobile Space switch, and desktop Space change warn when local changes wait. Each operation wipes synced SQLite tables, database files, and session keys so zero rows remain.
