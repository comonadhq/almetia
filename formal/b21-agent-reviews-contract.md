# B21 Observed Agent Reviews Contract

This contract defines the acceptance criteria for Milestone M6 block B21/S1.

- [criterion:B21-SQL-1] Given PostgreSQL schema and pgTAP for `review_events`, `recall_cards`, and `pending_agent_reviews`, agent `recall` without `evidence` fails check constraints, `review_events` rejects `UPDATE` and `DELETE` (`42501`), `recall_cards` rejects non-FSRS updates (`42501`), and `spaces.test.sql` passes (`22` RLS, `25` `space_id`).
- [criterion:B21-CLEAR-1] Given an agent with `recall:write` calling `review.recordEvents`, missing `evidence` fails `400 evidence_required`, `recall.submitReview` fails `403`, and agent `rediscover` fails `400`. Clear `recall` folds FSRS idempotently, and `exposure` (`surface: "agent"`) or `reflect` leaves FSRS unchanged with `agent_grant_events` audit rows.
- [criterion:B21-PENDING-1] Given `evidence.confidence = "unclear"`, `review.recordEvents` returns `"pending_confirmation"` (`30`-day expiry), deduplicates replays across both tables, and leaves FSRS unchanged. Owner accept or adjust writes one `review_events` row and folds FSRS atomically, while dismiss, expire, or duplicate resolution never moves FSRS.
- [criterion:B21-UI-1] Given `/recall` in `apps/app`, the Pending Agent Grades queue shows evidence details and runs Accept, Adjust (1 to 4), or Dismiss over `/trpc`. Mounted tests and `test:e2e:ui` pass with 0 raw controls, 0 `/v1` calls, and 0 axe errors.
