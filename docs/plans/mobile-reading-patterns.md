---
plan: mobile-reading-patterns
tier: standard
status: active
home: repo
tracker: ["#193"]
delegate: on
checkpoints: report
owner-gates: [production merge, hosted migration, money, legal, accounts, secrets, client messages, destructive resets]
execute: [S3]
reviewed: 2026-12-17
terms: [Space, Document, Snapshot, Highlight, Standalone Highlight, Project, Project Membership, Capture Event, Learning Enrolment, Review Event, Evergreen Note, Triage State, Brain State, Sync Cursor, Document Media, Quote of the Day]
---

# Mobile readers capture, browse, search, read, highlight, and resume consistently offline and online

Unifies mobile reading patterns across iPhone, iPad, and Android in `apps/mobile`, `packages/sqlite-sync`, `packages/schemas`, and `apps/api`.
Builds on `#194` (`library.search`), `#186` (dual progress), and `#199` (daily Highlight pinning) across three sequential vertical-slice PRs (S1, S2, S3).

## Context

On `main` after PR `#197`, `apps/mobile` ships five tabs, iOS Share Extension, Android share intent, SQLite delta sync, `Paths.cache` media files, and an iOS Swift Reader.
Six product gaps block `#193`.
Capture lacks an in-app save entry, `Read now`, durable intent dedup, `capture_events` retry UI, deleted-Project notices, and offline Android image staging.
Browse rows lack uniform metadata, `NativeContextMenu`, and revision-bound triage Undo.
Search runs local `.includes()` without Snapshot bodies or `#194` `library.search`.
Reader chrome stays fixed with unpersisted settings, broken iOS Dynamic Type, and a plain-text Android fallback without Highlight spans or Find.
Document Highlights lack offline edit or delete sync ops, authoritative revision acks on create, contextual actions, and explicit Daily Review enrolment outside Review.
Tablets lack an adaptive sidebar and list-detail shell, Android lacks `BackHandler`, and screens lack `useReducedMotion`.

## Goal

Goal. Readers on iPhone, iPad, and Android capture, browse, search, read, highlight, share passages, resume offline, and enrol Highlights in Daily Review through one consistent mobile flow.
Decision. How mobile search, Android Reader rendering, offline Highlight sync ops, durable offline pins, and tablet layouts fit `#193` without overlap with `#176`, `#190`, or `#195`.
Done when. A signed-in reader completes Capture, Read now, quiet Reader, Highlight edit, card share, offline resume, search, and Review enrolment with 0 duplicates. Today mobile search skips Snapshot bodies, Android lacks Highlight spans and Find, Reader chrome stays fixed, and `sync.push` rejects `highlight.update` and `highlight.delete`.

## Scope

- In. S1 ships the shared state map, durable capture staging, `Read now`, `DocumentRow`, `NativeContextMenu` with Undo, and Settings cache controls. S1 adds `library.search`, local Project search, FTS5 fallback, `Paths.document` pins, media retry, and coalesced reconnects. S2 shares `reader-dual-progress.ts` via `packages/schemas`, persists Reader settings, and adds quiet chrome, iOS `UIFontMetrics`, TOC, Open Source, and Android WebView Reader. S3 expands `09_sync_ops.sql` for `highlight.update` and `highlight.delete`, adds Highlight actions, card PNG share, Review enrolment, tablet shell, `BackHandler`, accessibility roles, and `useReducedMotion`.
- Out. Expo upgrades, Liquid Glass, and iPhone Duo (`#176`), two-page spreads (`#190`), silent push pre-downloads (`#195`), Kindle sync (`#191`, `#196`), Tags schemas, and drag-to-highlight stay out.

## Decisions

| # | Kind | Decision | Rejected | Door | Settled | Record |
|---|---|---|---|---|---|---|
| D1 | goal | Deliver `#193` in three sequential PRs (S1 Capture, Browse, Search, Offline, S2 Reader, S3 Highlights, Sync, Tablet, Accessibility) | Single giant PR or programme tier | two-way | user R1 | plan |
| D2 | tech | Query `GET /v1/library/search` online with local Project group and fall back offline to explicit transactional SQLite FTS5, retiring `readVerifiedMobileSearchView` | Offline-only FTS5, online-only, or SQLite triggers | one-way | user R1 | ADR 0016 D1 |
| D3 | tech | Build sandboxed Android WebView Reader using `projectMarkdownToReaderText` UTF-16 offsets and move `reader-dual-progress.ts` to `packages/schemas` | Native Kotlin module, plain text fallback, or duplicate reducers | one-way | user R1 | ADR 0016 D2 |
| D4 | tech | Add idempotent `highlight.update` and `highlight.delete` ops, authoritative `highlight.create` revisions, and persistent local-ID dependency resolution | Online-only `PATCH` and `DELETE /v1/highlights` | one-way | user R1 | ADR 0016 D3 |
| D5 | decision | Ship attributed copy, OS text share, and `react-native-view-shot` plus `expo-sharing` Highlight card PNG with text fallback on error | Plain text only, offscreen WebView canvas, or drag-to-highlight | two-way | user R1 | plan |
| D6 | decision | Ship adaptive tablet sidebar and list-detail shell (768 and 1024 px) on current Expo packages without Liquid Glass | Defer all tablet layouts to `#176` or create separate tablet routes | two-way | user R1 | plan |
| D7 | rule | Verify laws in Bun tests, add jsdom mounted mobile tests (`@testing-library/react/pure`), and run iOS plus Android walks per session | Bun logic tests only or iOS-only walks | two-way | user R1 | plan |
| D8 | rule | Map folders and favourites to existing Projects and Brain State with zero new Tags schema or doors | Add `document_tags` and `highlight_tags` migrations | two-way | user R1 | plan |
| D9 | rule | Reuse `#186` dual-progress rules (`currentProgress`, `savedProgress`, forward-only passive writes, Return, Set here) in mobile Reader | Bidirectional `reading_progress` overwrites | two-way | user R1 | plan |
| D10 | tech | Store per-device Reader settings and pins in SQLite and durable media in `Paths.document` with ref counts, cleared on sign-out | Sync device settings in Postgres or keep pinned media in `Paths.cache` | two-way | user R1 | plan |
| D11 | rule | Wire `NativeContextMenu` with revision-bound Undo toast for row actions and keep screen edges clear for OS back gestures | Full-width edge swipes or duplicate inline row buttons | two-way | user R1 | plan |
| D12 | rule | Require cross-device passage preservation as an S2 release check instead of deferring drift above 2 paragraphs | Accept unapproved cross-device drift tolerance | two-way | user R2 | plan |

## Domain and effects

```domain
context Surface
agg HighlightSync @ apps/mobile/src/lib/mobile-highlight-actions.ts: MobileHighlightSession, ApplyHighlightIntent -> HighlightSessionChanged
inv I1 HighlightSync: sync_ops enforces highlights:write and rejects converted targets, dependents wait for authoritative revisions, deduplicated creates resist queued deletes, card share cleans temp files with zero repeats, and Back closes one layer at a time
cap Local [fs-read, fs-write, clock, random] @ packages/sqlite-sync/src/store.ts: readHighlightState(read), queueDependentOp(write), resolveCreateAck(write), shareCard(write), wipe(write)
cap Remote [network] @ apps/api/src/services/sync.ts: pushHighlightOp(write), setEnrolment(write)
step resolveHighlightAction : HighlightActionIntent -> Eff<Local.readHighlightState, InvalidInput | NotFound | Unauthorized, HighlightActionPlan>
step applyHighlightAction : HighlightActionPlan -> Eff<Local.queueDependentOp | Local.resolveCreateAck | Local.shareCard | Remote.pushHighlightOp | Remote.setEnrolment, Conflict | StorageError | ShareError | TransportError, MobileHighlightSession>
flow highlightFlow = resolveHighlightAction >=> applyHighlightAction
law L1 I1 highlight.update and highlight.delete enforce highlights:write, reject converted targets, detect stale_base and target_conflict, keep 100-op replay chains safe, and deduplicate repeat deletes   check: prop reading-s3-sync-ops
law L2 Local persisted dependencies resolve server id and revisions atomically on create ack, block on rejected or revisionless replay, protect deduplicated Highlights from queued deletes, and clean share temp files with zero repeats   check: prop reading-s3-outbox-deps
law L3 Remote explicit Learning Enrolment changes eligibility only without moving FSRS, and tombstones hide deleted Highlights across Reader, Search, Review, and Quote of the Day   check: prop reading-s3-enrolment-tombstones
map Platform => Surface: resolveTabletLayout and dispatchBackLayer, eq tablet breakpoints keep active selection and iPhone portrait lock while Back closes modal, selection, panel, sidebar, detail, router, and system in order   check: prop reading-s3-tablet-back
abs apps/mobile/src/lib/mobile-highlight-actions.ts: hides offline Highlight edit, delete, dependency resolution, context verification, card share fallback, and enrolment rules, callers apps/mobile/app/highlights.tsx apps/mobile/app/document/[id].tsx apps/mobile/src/components/reader/ReaderHighlightsDrawer.tsx apps/mobile/src/components/HighlightActionsMenu.tsx, deletion spreads 4, alt inline screen mutations
rung R3
```

## Sessions

### S1 Capture feedback, consistent Browse rows, unified online and offline Search, and durable Offline caching

State. done
Ticket. #193 (PR #200)
Lane. integrator

### S2 Quiet Reader, shared dual-progress resume, persisted preferences, Dynamic Type, and Android WebView Reader

State. done
Ticket. #193 (PR #201)
Lane. integrator

### S3 Offline Highlight edit and delete sync ops, Highlight actions, card share, Review enrolment, Tablet shell, and Accessibility

State. now
Depends on. S2
Exit.
- `09_sync_ops.sql` expands first via forward migration before API deploy and client emission `[criterion:OPS-1]`. Mixed versions and rollback keep replay history and pending work intact.
- `highlight.update` and `highlight.delete` enforce `highlights:write` and RLS and reject converted targets or empty patches `[criterion:OPS-2]`. Stale edits return `stale_base` and hash collisions return `target_conflict` `[criterion:OPS-3]` `[criterion:OPS-4]`. Identical replays cross 100-op batches safely, updates after delete return `not_found`, and repeat deletes return `deduplicated: true` without extra cascades `[criterion:OPS-5]` `[criterion:OPS-6]` `[criterion:OPS-7]`.
- `highlight.create` returns authoritative `id`, `syncSeq`, `syncXid`, and `updatedAt`. Outbox resolves persisted dependencies from that ack across restarts. It blocks dependents on rejected creates and on legacy replays lacking revision fields until delta pull returns authoritative revisions or conflict `[criterion:OPS-8]`. Deduplicated Highlights resist queued deletes, and failed dependents retry independently `[criterion:OPS-9]`.
- Context links verify Document and Highlight pairs for evicted, deleted, and converted records `[criterion:ACT-1]`. Card PNG failure or cancel falls back to attributed text and cleans temp files with 0 repeated shares `[criterion:ACT-2]`. Explicit Learning Enrolment changes eligibility only and leaves FSRS unchanged. Only graded Recall moves FSRS `[criterion:ACT-3]`.
- Tablet layouts hold across 767, 768, 769, 1023, 1024, and 1025 px without losing selection or iPhone portrait support `[criterion:NAV-1]`. Android Back dismisses modal, selection, Reader panel, overlay sidebar, detail, router, and system in strict order with focus return `[criterion:NAV-2]`. Accessible roles, focus during chrome changes, VoiceOver, TalkBack, large text, themes, Reduce Motion, and the full `UX-1` journey pass `[criterion:UX-2]`.
- At S3 boundary, expand `## Domain and effects` for S3 laws and link all 15 S3 criteria in `formal/mobile-reading-patterns-s3-links.json`. Replace `.astack/proof/mobile-reading-patterns-s2.json` with `.astack/proof/mobile-reading-patterns-s3.json`, delete this plan in the S3 PR, and pass iOS plus Android walks.
Proof. `astack check spec-drift formal/mobile-reading-patterns-s3-links.json && bun run test && bun run test:pgtap && bun run lint:react-doctor && astack check proof --base origin/main`

| # | Step | Wave | Lane | Files | Covers | Exit | Proof | Checkpoint |
|---|---|---|---|---|---|---|---|---|
| 1 | Expand `09_sync_ops.sql` via three-step forward migration, derive Drizzle schema, add pgTAP checks, add `highlight.update` and `highlight.delete` schemas and API handlers, and return authoritative revisions on `highlight.create` | W1 | integrator | `packages/supabase/supabase/schemas/09_sync_ops.sql`, `packages/supabase/supabase/migrations/20261218000000_s3_sync_ops_highlight_ops.sql`, `packages/supabase/supabase/migrations/20261218000001_s3_sync_ops_highlight_ops_validate.sql`, `packages/supabase/supabase/migrations/20261218000002_s3_sync_ops_highlight_ops_swap.sql`, `packages/supabase/supabase/tests/spaces.test.sql`, `packages/db/src/schema/index.generated.ts`, `packages/schemas/src/sync.ts`, `packages/schemas/src/sync.test.ts`, `apps/api/src/services/brain.ts`, `apps/api/src/services/captures.ts`, `apps/api/src/services/sync.ts`, `apps/api/src/services/sync.test.ts`, `apps/api/src/doors.test.ts`, `apps/mobile/src/lib/failed-outbox.ts` | D1, D4 | Forward migrations expand `sync_ops_op_kind_check`, Drizzle matches declarative SQL, pgTAP passes, `highlight.create` returns `id`/`syncSeq`/`syncXid`/`updatedAt`, and `highlight.update`/`highlight.delete` pass scope, RLS, converted-target, `stale_base`, `target_conflict`, 100-op replay, and repeat-delete checks (`OPS-1` to `OPS-8`) | `bun run schema:drift && bun run --filter=@almetia/schemas test && bun test apps/api/src/services/sync.test.ts apps/api/src/doors.test.ts && bun run test:pgtap` | report |
| 2 | Persist Highlight local-ID aliases and outbox dependencies in SQLite across restarts, enforce deduplicated-delete guard and revisionless-replay hold, and filter tombstones in Search and Recall | W2 | integrator | `packages/sqlite-sync/src/schema.ts`, `packages/sqlite-sync/src/store.ts`, `packages/sqlite-sync/src/sync-client.ts`, `packages/sqlite-sync/src/search-index.ts`, `packages/sqlite-sync/src/store.test.ts`, `packages/sqlite-sync/src/sync-client.test.ts` | D4 | Dependents resolve server ID and revisions atomically on create ack across restarts, block on rejected or revisionless replay, protect deduplicated Highlights from queued deletes, retry independently, overlay queued enrolments, and hide tombstones (`OPS-8`, `OPS-9`, `ACT-1`, `ACT-3`) | `bun run --filter=@almetia/sqlite-sync test && bun run typecheck` | report |
| 3 | Pin Expo SDK 58 clipboard, sharing, and view-shot packages, build mobile Highlight action and PNG card share controllers with text fallback and temp cleanup, and hide deleted Highlights across all mobile views | W3 | integrator | `package.json`, `bun.lock`, `apps/mobile/package.json`, `apps/mobile/src/lib/highlight-share.ts`, `apps/mobile/src/lib/mobile-highlight-actions.ts#resolveHighlightAction`, `apps/mobile/src/lib/mobile-highlight-actions.ts#applyHighlightAction`, `apps/mobile/src/lib/mobile-highlight-actions.test.ts`, `apps/mobile/src/lib/mobile-sync.ts`, `apps/mobile/src/lib/mobile-space-view.ts`, `apps/mobile/src/lib/mobile-parity.ts`, `apps/mobile/src/lib/mobile-review.ts`, `apps/mobile/src/lib/mobile-search.ts`, `apps/mobile/src/lib/mobile-quote.ts`, `apps/mobile/src/test/native.tsx` | D4, D5, D7, D8 | Context links verify Document and Highlight pairs, card PNG errors or cancels fall back to attributed text and clean temp files with 0 repeated shares, explicit Learning Enrolment leaves FSRS unchanged, and deleted Highlights disappear across Reader, Search, Review, and `Quote of the Day` (`ACT-1`, `ACT-2`, `ACT-3`) | `bun test apps/mobile/src/lib/mobile-highlight-actions.test.ts apps/mobile/src/lib/mobile-parity.test.ts apps/mobile/src/lib/mobile-review.test.ts apps/mobile/src/lib/mobile-search.test.ts apps/mobile/src/lib/mobile-quote.test.ts && bun run --filter=@almetia/mobile typecheck` | report |
| 4 | Wire shared Highlight action menus, card share, Project assignment, explicit Review enrolment, and verified context links across Highlights, Reader, Today, and Projects screens | W4 | integrator | `apps/mobile/src/components/HighlightActionsMenu.tsx`, `apps/mobile/src/components/HighlightShareCard.tsx`, `apps/mobile/src/components/reader/ReaderHighlightsDrawer.tsx`, `apps/mobile/app/highlights.tsx`, `apps/mobile/app/document/[id].tsx`, `apps/mobile/app/(tabs)/index.tsx`, `apps/mobile/app/projects/[id].tsx`, `apps/mobile/src/test/highlight-actions-ui.test.tsx` | D5, D7, D8 | Readers edit color and note, copy with attribution, share text or PNG card with fallback, assign Projects, enrol or pause Daily Review without moving FSRS, delete with Undo, and open verified context links (`ACT-1`, `ACT-2`, `ACT-3`) | `bun test apps/mobile/src/test/highlight-actions-ui.test.tsx apps/mobile/src/test/reader-s2-ui.test.tsx && bun run lint:react-doctor` | report |
| 5 | Ship adaptive tablet sidebar and list-detail shell, iPhone portrait lock plugin, strict Android BackHandler priority stack with focus return, `useReducedMotion`, and accessibility roles across mobile screens | W5 | integrator | `apps/mobile/app.json`, `apps/mobile/plugins/with-almetia-orientation.cjs`, `apps/mobile/plugins/with-almetia-share-extension.test.ts`, `apps/mobile/src/lib/tablet-layout.ts`, `apps/mobile/src/lib/back-layer.ts`, `apps/mobile/src/lib/use-reduced-motion.ts`, `apps/mobile/src/components/TabletShell.tsx`, `apps/mobile/src/ui/native/controls.tsx`, `apps/mobile/app/_layout.tsx`, `apps/mobile/app/(tabs)/_layout.tsx`, `apps/mobile/app/login.tsx`, `apps/mobile/src/components/reader/ReaderPreferencesSheet.tsx`, `apps/mobile/src/components/reader/ReaderFindBar.tsx`, `apps/mobile/src/components/reader/ReaderDualProgressBar.tsx`, `apps/mobile/src/components/reader/ReaderTocDrawer.tsx`, `apps/mobile/src/components/markdown/MobileMarkdownEditor.tsx`, `apps/mobile/src/test/tablet-back-a11y.test.tsx` | D6, D7, D11 | Tablet layouts hold across 767 to 1025 px without losing selection or iPhone portrait lock via `expo config --type introspect`, Android Back dismisses layers in strict order with focus return, `useReducedMotion` gates motion, and accessibility roles pass (`NAV-1`, `NAV-2`, `UX-2`) | `bun test apps/mobile/src/test/tablet-back-a11y.test.tsx apps/mobile/plugins/with-almetia-share-extension.test.ts && bun run --filter=@almetia/mobile typecheck && bun run lint:react-doctor` | report |
| 6 | Add `UX-1` full journey test, S3 formal TLA+ ChangeProof and 15-criteria links, update CI pathTestMap, delete completed plan file, run full gates, and complete iOS plus Android walks | W6 | integrator | `apps/mobile/src/test/mobile-s3-flows.test.tsx`, `formal/MobileReadingPatternsS3.tla`, `formal/MobileReadingPatternsS3.cfg`, `formal/mobile-reading-patterns-s3-contract.md`, `formal/mobile-reading-patterns-s3-links.json`, `.astack/proof/mobile-reading-patterns-s3.json`, `.astack/proof/mobile-reading-patterns-s2.json`, `tooling/ci/full-suite-inputs.json`, `docs/plans/mobile-reading-patterns.md` | D1, D4, D5, D6, D7 | All 15 S3 criteria link with 0 drift, S3 ChangeProof admits all S3 laws with negative control, full `UX-1` journey, full Bun test suite, pgTAP, and live iOS plus Android walks pass, and plan file deletes cleanly | `astack check spec-drift formal/mobile-reading-patterns-s3-links.json && bun run test && bun run test:pgtap && bun run lint:react-doctor && astack check proof --base origin/main` | report |

## Proof

- Each session branch passes `astack check spec-drift`, `bun run test`, `bun run lint`, `bun run lint:react-doctor`, `bun run typecheck`, `bun run boundaries:check`, `bun run schema:drift`, and `astack check proof --base origin/main`.
- Live iOS Simulator and Android Emulator walks verify native requirements. Walks cover S1 Android image recovery, S2 WebView selection and Dynamic Type, and S3 Back, TalkBack, VoiceOver, and tablet layouts.

## Premises

- SQLite FTS5 indexing and initial backfill finish fast on realistic libraries including 2 MiB Snapshots. Falsifier. Benchmark `search-index.test.ts` backfill on 500 Documents and one 2 MiB Snapshot. If rebuild exceeds 1,500 ms, chunk backfill off startup.
- Persistent `Paths.document` storage preserves pinned Document Media across OS cache reclamation with 0 orphan files on unpin, delete, or sign-out. Falsifier. Test cache-directory wipe, shared-file reference count across two Documents, interrupted migration recovery, and sign-out sweep returning 0 files.
- Fractional `reading_progress` preserves cross-device passage position within `#193` expectations while local semantic anchors lock single-device reflow. Falsifier. Measure passage offset drift across iPhone SE and iPad Pro widths in S2 before accepting S2.
- Dependent offline Highlight edits, deletes, Project assignments, and Learning Enrolments queue before creation ack. They resolve authoritative server ID and revision from that ack before dispatch. Falsifier. Run offline create-edit-assign-enrol-delete chains across restarts, plus rejected, deduplicated, and legacy revisionless replay cases, in `store.test.ts` and `sync-client.test.ts`.
- The `09_sync_ops.sql` migration deploys to hosted Supabase before mobile clients send `highlight.update` or `highlight.delete`. Falsifier. Verify mixed-version rejection and rollback preservation, and gate S3 merge on hosted migration approval.

## Risks

- Android WebView selection and TalkBack focus vary by OEM WebView version. Mitigation. Keep native Copy, Highlight, and Find buttons and test on Android Emulator in S2 and S3.
- Unlocking tablet orientation (`orientation: "default"` with iPhone portrait mask) can regress iPhone portrait lock if misconfigured in `app.json`. Mitigation. Inspect generated Expo iOS Info.plist and AndroidManifest config with `expo config --type introspect` in S3 tests.
- Adding `expo-network`, `expo-clipboard`, `expo-sharing`, and `react-native-view-shot` changes native binaries and needs a fresh EAS dev build. Mitigation. Pin Expo SDK 58 versions (`58.0.5`, `58.0.4`, `58.0.23`, `6.1.1`) and verify prebuild.

## Unresolved questions

None.
