---
plan: quote-of-the-day
tier: standard
status: active
home: repo
tracker: ["#150"]
delegate: off
checkpoints: report
owner-gates: [production merge, hosted migration, money, legal, accounts, secrets, client messages, destructive resets]
execute: [S1]
reviewed: 2026-12-13
terms: [Space, Document, Highlight, Standalone Highlight, Evergreen Note, Learning Enrolment, Recall Card, Review Event, Agent Grant, Quote of the Day]
---

# Readers can pin a `Quote of the Day` from Daily Review onto Today

Readers find resonant Highlights and Evergreen Notes during Daily Review, then lose that focus when Today loads.
This plan adds Space-scoped `Quote of the Day` storage, three all-doors API endpoints, a Daily Review pin toggle with hotkey `p`, and a Today card.
The work ships in one session PR with `FORCE ROW LEVEL SECURITY`, FSRS neutrality, and zero raw HTML controls.

## Context

- `apps/api/src/trpc/router.ts:6361-6409` serves `today.summary` as `owner_only` with `recall:read`, `documents:read`, `highlights:read`, `projects:read`, and `capture:read`, and passes `new Date()` instead of `ctx.nowMs`.
- `packages/schemas/src/metrics.ts:368-374,408-455` resolves `spaces.settings.digest.timezone`, then `spaces.settings.timezone`, then `UTC`. Lifting `resolveLocalScheduleSlot` from `packages/domain-recall/src/digest.ts:154-192` into `packages/schemas/src/metrics.ts` avoids a package cycle.
- `apps/app/src/app/(portal)/review/page.tsx:143-207,965-976` binds `space`, `enter`, `1..4`, and `s`, leaving `p` free. `RecallCard` (`apps/app/src/components/review/recall-card.tsx:90-160`) hides its `Skip` row after reveal.
- `packages/supabase/supabase/tests/spaces.test.sql:3,6-28` asserts `plan(395)` and `26` forced-RLS tables. `tooling/schema-derive.ts:121-155` requires `text` rather than SQL `date` for `pinned_date`.
- `apps/api/src/services/brain.ts:1075-1180` and `apps/api/src/services/notes.ts:1185-1282` soft-delete Highlights and Evergreen Notes under `FOR UPDATE`, so `pinTodayQuote` must lock the target row first to prevent deadlocks and stale pins.

## Goal

Goal. A reader pins one Highlight or Evergreen Note from Daily Review so it appears on Today for that calendar day with zero FSRS change.
Decision. Does a daily pin from Daily Review onto Today keep a daily reminder visible without impact on FSRS schedules, tenant isolation, or review flow?
Done when. Zero `daily_quotes` table, API doors, or UI controls exist on `main`. Done holds when `parity:doors`, `test:pgtap`, API door and RLS tests, `@almetia/app` tests, Chromium tests, and `astack check proof` pass.

## Scope

- In. Space-scoped `public.daily_quotes` table, migration, RLS, and pgTAP coverage.
- In. Discriminated union `TodayQuoteSchema`, `quoteOfTheDay` on `TodaySummarySchema`, and `owner_only` doors (`GET /today/quote` `today_quote` `recall:read`, `POST /today/quote` `today_pin_quote` `recall:write` `idempotent: true`, `DELETE /today/quote` `today_clear_quote` `recall:write` `idempotent: true`) across tRPC, REST `/v1`, and `/mcp`.
- In. Daily Review pin toggle and `p` hotkey on Rediscover, Recall, and Reflect cards plus a Today reminder card with source links and clear button.
- Out. Multi-entry daily pin lists, pin history timelines, or automated random rotation.
- Out. Push notifications, email digests, SQLite sync cursors, and Mobile Today or home-screen widgets.
- Out. Changes to FSRS scheduling, `recall_cards`, or `learning_enrolments`.

## Decisions

| # | Kind | Decision | Rejected | Door | Settled | Record |
|---|---|---|---|---|---|---|
| D1 | goal | Ship `Quote of the Day` in one standard-tier PR (`S1`) covering DB, schemas, 3-door API, Daily Review, and Today | Quick tier with no plan file or spec review | two-way | user R1 | plan |
| D2 | rule | Compute Space calendar day on the server from `spaces.settings.digest.timezone`, then `spaces.settings.timezone`, then `UTC` via lifted `resolveLocalScheduleSlot` in `packages/schemas` | UTC-only day boundary, client timezone override, or `domain-recall` cycle | two-way | user R1 | plan |
| D3 | rule | Keep `Quote of the Day` in UI and add `Quote of the Day` (`daily_quotes`) to `CONTEXT.md` while keeping bare `quote` avoided for Highlights | Rename the feature to Daily Pin | two-way | user R1 | plan |
| D4 | tech | Store the active pin in `public.daily_quotes` keyed by `space_id` with `pinned_date text`, composite FKs to `highlights` and `notes`, single-target check, and `FORCE ROW LEVEL SECURITY` | Store pin JSON inside `spaces.settings` without FKs | one-way | user R1 | ADR 0001 D1 |
| D5 | rule | Mark `today.quote` (`recall:read`), `today.pinQuote` (`recall:write`), and `today.clearQuote` (`recall:write`) as `owner_only` with zero `almetia_agent` RLS policies | Project-scoped agent policies on a Space-wide slot | one-way | user R1 | ADR 0010 D1 |
| D6 | rule | Place the `Quote of the Day` card above `DueReviewSection` (hidden when empty) and add an in-place pin toggle with hotkey `p` on all three Daily Review cards | Place card below `DueReviewSection` and clear only on Today | two-way | user R1 | plan |
| D7 | rule | Pinning a Recall Card saves its Highlight or Evergreen Note `subject` so Today shows readable text and a source link | Copy Cloze or Q&A text | two-way | user R1 | plan |
| D8 | rule | Allow lapsed Spaces on `today.quote` and `today.summary`, and block lapsed Spaces on `today.pinQuote` and `today.clearQuote` with restrictive `private.space_is_entitled` RLS | Permit lapsed writes | two-way | user R1 | plan |
| D9 | rule | Link Document Highlights to `/documents/<id>?from=%2F`, Standalone Highlights to `/highlights?edit=<id>`, and Evergreen Notes to `/notes/<id>` | Add a custom pin route | two-way | user R1 | plan |
| D10 | tech | Keep `Quote of the Day` API-only on Web with no SQLite sync cursor or Mobile Today changes | Add a 12th SQLite sync table | two-way | user R1 | plan |

## Domain and effects

```domain
context Platform
agg  DailyQuote @ apps/api/src/services/daily-quote.ts: DailyQuoteState, DailyQuoteCommand -> DailyQuoteEvent
inv  DQ1 DailyQuote: each Space holds at most one active pin for its local day without moving FSRS
inv  DQ2 DailyQuote: expired dates, soft-deleted targets, cross-Space calls, and almetia_agent return null or error
cap  SpaceDb [network] @ apps/api/src/services/daily-quote.ts: read(read), lock(read), upsert(write), clear(write)
step resolveSpaceCalendarDate : PinDateRequest -> ResolvedPinRequest
step pinTodayQuote : ResolvedPinRequest -> Eff<SpaceDb.lock | SpaceDb.upsert, NotFoundError, TodayQuote>
step loadActiveTodayQuote : SpaceDateRequest -> Eff<SpaceDb.read, DbError, TodayQuoteOption>
step clearTodayQuote : ClearTargetRequest -> Eff<SpaceDb.clear, DbError, ClearQuoteResult>
flow pinQuoteFlow = resolveSpaceCalendarDate >=> pinTodayQuote
law  L1 DQ1 single active pin per Space and zero FSRS or enrolment writes   check: tla DailyQuote.SinglePinPerSpace
law  L2 DQ2 expiry, DST, soft-delete lock order, RLS, and owner_only doors hold   check: prop daily-quote-isolation-expiry
law  L3 SpaceDb repeated pin or clear is idempotent and soft-deleted target fails NOT_FOUND   check: prop daily-quote-idempotent
map  Platform => Surface: TodayQuote -> TodayQuoteCardModel, eq cardHrefMatchesSubjectKind   check: prop daily-quote-ui-links
rung R4
```

## Sessions

### S1 Readers pin a `Quote of the Day` from Daily Review onto Today

State. now
Depends on. None.
Exit.
- Daily Review pin click or hotkey `p` pins in place, leaves FSRS unchanged, toggles off, guards races, and yields inside inputs and popups. `[criterion:QOTD-1]` `[criterion:QOTD-RACE-1]` `[criterion:QOTD-RACE-2]` `[criterion:QOTD-A11Y-1]` `[criterion:QOTD-A11Y-2]`
- Today renders the pinned card above `DueReviewSection` with text, attribution, valid source link, `almetia-media:` URLs, overflow clamping, and accessible focus recovery on Clear. `[criterion:QOTD-2]` `[criterion:QOTD-A11Y-3]` `[criterion:QOTD-UI-1]`
- Same-day re-pin replaces atomically (1 row, 0 `23505` errors), Clear is idempotent (0 rows), and failed writes keep state intact with errors. `[criterion:QOTD-3]` `[criterion:QOTD-CONC-2]` `[criterion:QOTD-ERR-1]` `[criterion:QOTD-ERR-2]`
- Next local calendar day, DST transitions, invalid timezone fallback, and mid-day timezone shifts expire stale pins cleanly (`null`) while leaving the Highlight or Note intact. `[criterion:QOTD-4]` `[criterion:QOTD-TZ-1]`
- Highlight or Note soft delete locks target first, removes the pin with 0 deadlocks, and omits the card. Document deletion keeps converted Standalone Highlights pinned. `[criterion:QOTD-5]` `[criterion:QOTD-CONC-1]`
- Across tRPC, REST `/v1`, and `/mcp`, `todayScopes` reads Notes, `recall:write` gates mutations, lapsed writes fail `402`, cross-Space fails, and `almetia_agent` fails `403`. `[criterion:QOTD-6]` `[criterion:QOTD-AUTH-1]`
- Declarative SQL, migration, derived schema, and pgTAP pass with 27 forced-RLS tables, composite FKs, single-target check, and additive rollback. `[criterion:QOTD-DB-1]`
Proof. `bun run schema:drift && bun run test:pgtap && bun run parity:doors && bun test packages/schemas/src/today.test.ts apps/api/src/services/daily-quote.test.ts apps/api/src/doors.test.ts && bun --filter @almetia/app test && bun test tooling/ui-controls.test.ts && bun run boundaries:check && bun run lint && bun run lint:react-doctor && bun run typecheck && bunx --no-install playwright test -c tooling/e2e/playwright.config.ts tooling/e2e/ui-smoke-review.spec.ts && bun run test && astack check proof --base origin/main`
Baseline. Zero `daily_quotes` table, 0 `today.quote` doors in `apps/api/src/doors.test.ts`, and 0 `Quote of the Day` UI tests exist on `main`.

| # | Step | Wave | Lane | Files | Covers | Exit | Proof | Checkpoint |
|---|---|---|---|---|---|---|---|---|
| 1 | Add `public.daily_quotes` declarative schema, additive migration, derived Drizzle table, and pgTAP RLS plus constraint assertions | W1 | integrator | packages/supabase/supabase/schemas/19_daily_quotes.sql, packages/supabase/supabase/migrations/20261216000001_daily_quotes.sql, packages/db/src/schema/index.generated.ts, packages/supabase/supabase/tests/spaces.test.sql | D4, D5, D8 | `supabase:reset`, `schema:drift`, and `test:pgtap` pass with 27 forced-RLS tables, `23503` composite FKs, `23514` single-target and date checks, `42501` RLS and lapsed blocks, and `ON DELETE CASCADE` (`QOTD-DB-1`) | `bun run schema:derive && bun run schema:drift && bun run supabase:reset && bun run test:pgtap` | report |
| 2 | Lift `resolveLocalScheduleSlot` into `packages/schemas/src/metrics.ts`, delegate from `domain-recall`, and add `TodayQuoteSchema`, `CalendarDateSchema`, pin/clear schemas, and `resolveSpaceCalendarDate` without breaking existing `TodaySummary` callers | W1 | a | packages/schemas/src/metrics.ts, packages/domain-recall/src/digest.ts, packages/schemas/src/today.ts#resolveSpaceCalendarDate, packages/schemas/src/index.ts, packages/schemas/src/today.test.ts | D2, D3, D7 | Schema tests verify Highlight vs Note union, invalid timezone fallback, DST transitions, impossible February 31 rejection (`QOTD-TZ-1`), and repo `typecheck` stays green | `bun test packages/schemas/src/today.test.ts packages/domain-recall/src/digest.test.ts && bun run typecheck` | report |
| 3 | Add `quoteOfTheDay` to `TodaySummarySchema`, build `daily-quote.ts` with `FOR UPDATE` target locking, wire `GET`/`POST`/`DELETE /today/quote` (`today_quote`, `today_pin_quote`, `today_clear_quote`) and clock-aware `today.summary`, add soft-delete cleanup in `brain.ts` and `notes.ts`, and update Today mocks | W2 | integrator | packages/schemas/src/today.ts, `apps/api/src/services/daily-quote.ts#loadActiveTodayQuote`, `apps/api/src/services/daily-quote.ts#pinTodayQuote`, `apps/api/src/services/daily-quote.ts#clearTodayQuote`, apps/api/src/services/today.ts, apps/api/src/services/brain.ts, apps/api/src/services/notes.ts, apps/api/src/trpc/router.ts, `apps/api/src/services/daily-quote.test.ts`, apps/api/src/doors.test.ts, apps/app/src/test/today-navigation.test.tsx, apps/app/src/test/portal-m2.test.tsx, apps/app/src/test/learning-controls.test.tsx, apps/app/src/test/onboarding-billing.test.tsx, apps/app/src/test/highlights-scroll.test.tsx | D2, D4, D5, D7, D8 | `parity:doors`, OpenAPI paths, and service plus door tests verify `QOTD-1`..`QOTD-6`, `QOTD-CONC-1`, `QOTD-CONC-2`, `QOTD-TZ-1`, `QOTD-AUTH-1`, and full repo `typecheck` | `bun run parity:doors && bun test apps/api/src/services/daily-quote.test.ts apps/api/src/doors.test.ts && bun --filter @almetia/app test && bun run typecheck` | report |
| 4 | Add `resolveTodayQuoteCard`, Today `QuoteOfTheDayCard` above `DueReviewSection` with focus return on Clear, and Daily Review pin toggle plus `p` hotkey (in-flight and sequence guards, `onAuthInvalidated` reset, offline guard, persistent `RecallCard` placement, input and option yield) | W3 | b | apps/app/src/lib/api.ts, apps/app/src/lib/today-view.ts, `apps/app/src/components/today/quote-of-the-day-card.tsx`, apps/app/src/app/(portal)/page.tsx, apps/app/src/app/(portal)/review/page.tsx, apps/app/src/components/review/rediscover-card.tsx, apps/app/src/components/review/recall-card.tsx, apps/app/src/components/review/reflect-card.tsx, apps/app/src/test/today-navigation.test.tsx, apps/app/src/test/review-hotkeys.test.tsx, apps/app/src/test/review-session.test.tsx | D3, D6, D7, D9, D10 | Mounted tests prove `QOTD-RACE-1/2`, `QOTD-ERR-1/2`, `QOTD-A11Y-1/2/3`, `QOTD-UI-1`, `aria-pressed` and WCAG 2.5.3 label parity, and zero raw HTML controls | `bun --filter @almetia/app test && bun test tooling/ui-controls.test.ts` | approve ui |
| 5 | Add Playwright Chromium E2E test (`375px` and `1440px`, axe scan) for pin-to-Today-to-clear flow, author `DailyQuote` TLA+ model and ChangeProof manifest, and run full gates | W4 | integrator | tooling/e2e/ui-smoke-review.spec.ts, formal/DailyQuote.tla, formal/DailyQuote.cfg, `formal/quote-of-the-day-150-contract.md`, `formal/quote-of-the-day-150-links.json`, `.astack/proof/quote-of-the-day-150.json` | D1, D2, D4, D5, D6 | Chromium walk passes with 0 axe serious or critical violations and 0 overflow, `astack check proof` admits `DailyQuote` with negative counterexample, and all gates plus `bun run test` pass | `bun run lint && bun run lint:react-doctor && bun run typecheck && bun run boundaries:check && bunx --no-install playwright test -c tooling/e2e/playwright.config.ts tooling/e2e/ui-smoke-review.spec.ts && bun run test && astack check proof --base origin/main` | report |

## How each step runs

- Step 4 uses `approve ui` for Light and Dark desktop (`1440px`) and mobile (`375px`) screenshots of Today and Daily Review before PR review.
- Step 5 removes `.astack/proof/suggestions-label-a11y-187.json` and deletes this plan file before final merge once `CONTEXT.md` and `ChangeProof` hold all durable facts.

## Proof

- `bun run schema:drift`, `bun run test:pgtap`, `bun run parity:doors`, `bun test packages/schemas/src/today.test.ts apps/api/src/services/daily-quote.test.ts apps/api/src/doors.test.ts`, `bun --filter @almetia/app test`, `bun test tooling/ui-controls.test.ts`, `bun run boundaries:check`, `bun run lint`, `bun run lint:react-doctor`, `bun run typecheck`, `bunx --no-install playwright test -c tooling/e2e/playwright.config.ts tooling/e2e/ui-smoke-review.spec.ts`, `bun run test`, and `astack check proof --base origin/main` pass on the session branch.

## Premises

- `parseSpaceSettings` plus lifted `resolveLocalScheduleSlot` gives each Space's local calendar day without a new settings field. Falsified if `updateSpaceSettings` materializes a non-IANA `digest.timezone` or a reader expects unvalidated `settings.timezone` to override `digest.timezone`.
- Soft-delete paths for Highlights and Evergreen Notes pass only through `deleteHighlightById` and `deleteNoteById`. Falsified if another path sets `deleted_at`, mitigated by the `deleted_at is null` read filter.
- Calling `today.quote` inside `/review` `Promise.allSettled` and embedding `quoteOfTheDay` in `today.summary` stay within `recall:read` and existing `todayScopes`. Falsified if a `todayScopes` PAT fails to read a pinned Evergreen Note on `today.summary`.

## Risks

- Concurrent `pinTodayQuote` and `deleteHighlightById` or `deleteNoteById` could deadlock if lock order differs. Locking the target row `FOR UPDATE` first in both paths serializes writes cleanly.
- Switching `today.summary` from `new Date()` to `new Date((ctx.nowMs ?? Date.now)())` affects clock-injected tests. All `doors.test.ts` suites must stay green.
- Pressing `p` inside an open `Select` popup or `ReflectCard` editor could trigger a stray pin if `useHotkeys` does not yield on `[role="option"]` and editable elements. Step 4 covers both in mounted hotkey tests.

## Unresolved questions

None.
