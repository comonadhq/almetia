# B05 Projects contract

This contract defines the acceptance criteria for Projects, Project Memberships, inherited Highlight resolution, search filtering, and sync tombstones.

- [criterion:B05-RLS-1] Cross-Space Project Membership inserts fail with 23503, RLS returns 0 rows across Spaces, and `library.search` with `projectIds` enforces `projects:read`.
- [criterion:B05-CONC-1] Concurrent duplicate Project names return 409, re-adds are idempotent, and invalid batch targets roll back atomically with 404.
- [criterion:B05-SYNC-1] Soft-deleting a membership or Project tombstones memberships for `sync.pull` and `sqlite-sync` while keeping every linked Document, Highlight, and Evergreen Note intact.
- [criterion:B05-INHERITED] Project detail resolves explicit, inherited, and `explicit_and_inherited` Highlights at read time with 0 duplicates.
