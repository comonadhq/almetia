# Mobile Reading Patterns S3 (#193)

## Criteria

- [criterion:OPS-1] `09_sync_ops.sql` expands first via three-step forward migration before API deploy and client emission while mixed versions and rollback keep replay history and pending work intact.
- [criterion:OPS-2] `highlight.update` and `highlight.delete` enforce `highlights:write` and RLS and reject converted targets or empty patches.
- [criterion:OPS-3] Stale `highlight.update` edits return `stale_base` without overwriting newer Highlight revisions.
- [criterion:OPS-4] Conflicting `clientOpId` replays with mismatched payloads return `op_id_conflict`, and colliding Highlight edits return `target_conflict` cleanly.
- [criterion:OPS-5] Identical `highlight.update` and `highlight.delete` replays cross 100-op batch boundaries safely.
- [criterion:OPS-6] `highlight.update` after a deleted Highlight returns `not_found`.
- [criterion:OPS-7] Repeat `highlight.delete` requests return `deduplicated: true` without extra cascades.
- [criterion:OPS-8] `highlight.create` returns authoritative `id`, `syncSeq`, `syncXid`, and `updatedAt`, SQLite outbox resolves persisted dependencies across restarts, and dependents block on rejected creates or legacy revisionless replays until delta pull delivers authoritative revisions or conflict.
- [criterion:OPS-9] Deduplicated Highlights resist queued deletes, and failed dependent ops retry independently without losing sibling work.
- [criterion:ACT-1] Context links verify Document and Highlight pairs for evicted, deleted, and converted records, and deleted Highlights disappear across Reader, Highlights, Projects, Search, Review, and Quote of the Day.
- [criterion:ACT-2] Highlight card PNG capture errors or cancels fall back to attributed text and clean temp files with 0 repeated shares on retry.
- [criterion:ACT-3] Explicit Learning Enrolment changes eligibility only and leaves FSRS unchanged so only graded Recall moves FSRS.
- [criterion:NAV-1] Tablet layouts hold across 767, 768, 769, 1023, 1024, and 1025 px without losing active selection or iPhone portrait orientation lock.
- [criterion:NAV-2] Android Back dismisses modal, selection, Reader panel, overlay sidebar, detail, router, and system in strict order with accessibility focus return.
- [criterion:UX-2] Accessible roles, focus during chrome changes, VoiceOver, TalkBack, large text, themes, Reduce Motion, and the full `UX-1` journey pass.
