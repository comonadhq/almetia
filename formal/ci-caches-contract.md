# CI caches and blobless checkout contract

- [criterion:CI-CACHE-HYGIENE] Non-proof jobs use blobless checkout while `proof` retains full blobs for `--no-lazy-fetch`, and all caches exclude secrets and `.env` files while eliminating the `supabase/setup-cli` Bun mismatch.
- [criterion:CI-CACHE-PARTITION] Workspace test suites remain disjoint and complete across `test-unit` and `test`.
