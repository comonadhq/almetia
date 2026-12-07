# B05 Milestone M1 portal polish and real-browser verification contract

This contract defines the acceptance criteria for server-side 3-door Highlights paging/filtering, remaining portal polish and copy cleanup, server route metadata layouts with valid heading hierarchy, and Milestone M1 Playwright plus CI coverage.

- [criterion:B05-HIGHLIGHTS-1] 3-door `highlights.list` (`parity:doors` green) supports deterministic microsecond cursor paging past 100 tied-timestamp rows, `projectId` (explicit and inherited memberships with `projects:read` enforcement), escaped `query` search, hydrated Document title/author, and off-page `?edit=<id>` lookup.
- [criterion:B05-LAYOUT-1] `/highlights` collapses Standalone Highlight capture into a Dialog with server search/Project/origin/provenance filters and `"Load more"` paging, `/notes` drops raw slugs, `/projects/[id]` links Notes to `/notes/[id]`, `/import` wraps all 9 source tabs, and `/settings` provides section jump navigation.
- [criterion:B05-COPY-1] Portal UI renames `Ghostreader` to `Reader AI`, eliminates `capture_uploads`, `pgvector`, raw `none` `brainStatus` pills, and raw provider/source enums, exports per-route server `layout.tsx` `metadata.title`, and keeps valid `h1` to `h3` heading order.
- [criterion:B05-E2E-1] Playwright `tooling/e2e/ui-smoke-experience-m1.spec.ts` runs through `test:e2e:experience-m1` and aggregate `test:e2e:experience`, proving real-browser M1 stages with zero serious axe violations and single-shard selection in `ci-affected.test.ts` and `ci-shard.test.ts`.
