# Test-failure evidence log

No tests were deleted during the CI/CD speedup pass. Before removing any test file, record every fixed test failure in this log for two weeks (`2026-12-01` to `2026-12-15`).

## Rules

1. Record every fixed test failure as either `caught regression` or `change detector`.
2. After two weeks, delete only test files that acted exclusively as `change detector` failures and caught zero regressions.
3. Ban any deleted change-detector pattern in `AGENTS.md` so contributors do not reintroduce it.
4. Never delete tests for:
   - Authorization (JWT verification, API tokens, OAuth, agent grants, MCP scopes).
   - Privacy and tenant isolation (Space RLS policies, `private.space_ids_for_user()`, cross-tenant denial, secret redaction).
   - Migrations and schema parity (pgTAP tests, `schema:drift`, SQL backfill and reconciliation tests).
   - Concurrency and idempotency (sync `xid8` / `sync_seq` watermarks, replay deduplication, rate limits, conflict guards).

## Log entries

| Date       | Test file                                      | Failure symptom                                                                                   | Classification      | Protected category | Action taken                                                                                       |
| ---------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------- | ------------------ | -------------------------------------------------------------------------------------------------- |
| 2026-12-01 | `apps/api/src/services/sync.test.ts`           | `pullSpaceDelta` returned 2 of 3 capture events under concurrent cross-package DB writes          | `caught regression` | Concurrency        | Kept test; fixed `tooling/ci-shard.ts` to run DB packages serially per throwaway Postgres instance |
| 2026-12-01 | `packages/domain-recall/src/learning.test.ts`  | 500-event fold median exceeded 5 ms (6.36 ms) when 10 Turbo workers contended on 2 vCPUs          | `caught regression` | Concurrency        | Kept test; fixed `tooling/ci-workflow.ts` to cap Turbo test concurrency to CPU cores               |
| 2026-12-01 | `tooling/e2e/ui-smoke-evergreen-notes.spec.ts` | `Backlinks (1)` failed with HTTP 429 when 2 Playwright workers shared `"local"` rate-limit bucket | `caught regression` | Authorization      | Kept test and production limit; isolated per-user synthetic IP in `tooling/e2e/ui-smoke-api.ts`    |

## Two-week review checklist (after 2026-12-15)

- Review every entry recorded between `2026-12-01` and `2026-12-15`.
- Confirm zero protected-category tests appear in any deletion candidate list.
- Open a separate PR if any pure `change detector` file qualifies for removal, and ban its pattern in `AGENTS.md`.
