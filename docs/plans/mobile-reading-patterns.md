---
plan: mobile-reading-patterns
tier: standard
status: active
home: repo
tracker: ["#193"]
delegate: off
checkpoints: report
owner-gates: [production merge, hosted migration, money, legal, accounts, secrets, client messages, destructive resets]
execute: [S2]
reviewed: 2026-12-15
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
agg Reader @ apps/mobile/src/lib/reader-anchors.ts: ReaderSession, ApplyReaderIntent -> ReaderChanged
inv I1 Reader: jumps preserve savedProgress, debounced writes bind to source Document, reflow locks passage with zero writes, and Android WebView stays nonced and sandboxed
cap Local [fs-read, fs-write, clock, random] @ packages/sqlite-sync/src/store.ts: readPrefs(read), writePrefs(write), commitProgress(write), wipe(write)
cap Remote [network] @ apps/mobile/src/lib/mobile-sync.ts: pushProgress(write), openSource(read)
step resolveReader : ReaderIntent -> Eff<Local.readPrefs | Remote.openSource, InvalidInput | Unauthorized | Unavailable, ReaderChange>
step applyReader : ReaderChange -> Eff<Local.writePrefs | Local.commitProgress | Local.wipe | Remote.pushProgress, Conflict | StorageError | TransportError, ReaderSession>
flow read = resolveReader >=> applyReader
law L1 I1 jumps preserve savedProgress, passive scroll advances only, Set here rewinds immediately, and debounced writes bind to source Document   check: prop reading-s2-progress
law L2 Local preferences persist in SQLite, wipe clears preferences, and reflow preserves UTF16 passage anchor with zero writes   check: prop reading-s2-reflow
law L3 Remote openSource validates http or https only, archived Snapshots survive source changes, and cross-Snapshot re-anchoring rejects ambiguous ties   check: prop reading-s2-reanchor
map Platform => Surface: projectMarkdownToReaderText, eq iOS Swift and Android WebView map identical UTF16 selection and Highlight offsets across emoji and media slots   check: prop reading-s2-utf16
abs packages/schemas/src/reader-dual-progress.ts: hides dual-progress resume rules, callers apps/app/src/components/reader/reader-progress.ts apps/app/src/components/reader/reader-progress-rail.tsx apps/app/src/components/reader/reader-dual-progress.test.ts apps/mobile/src/lib/reader-anchors.ts, deletion spreads 4, alt separate reducers
rung R3
```

## Sessions

### S1 Capture feedback, consistent Browse rows, unified online and offline Search, and durable Offline caching

State. done
Ticket. #193 (PR #200)
Lane. integrator

### S2 Quiet Reader, shared dual-progress resume, persisted preferences, Dynamic Type, and Android WebView Reader

State. now
Depends on. S1
Exit.
- `packages/schemas/src/reader-dual-progress.ts` exports through `packages/schemas/src/index.ts` with 0 DOM imports, all 3 web callers (`reader-progress.ts`, `reader-progress-rail.tsx`, `reader-dual-progress.test.ts`) migrate, and the old file is deleted `[criterion:READ-1]`.
- Debounced writes bind to their original Document, passive scroll advances only, jumps preserve `savedProgress`, failed or delayed writes recover, and `Set here` rewinds immediately `[criterion:READ-2]`.
- Android `ReaderSurface.android.tsx` uses `projectMarkdownToReaderText` with nonced CSP, blocked navigation, and validated events `[criterion:READ-3]`. Bounded `almetia-media` slots stay outside canonical offsets with stable placeholder dimensions `[criterion:READ-4]`. Emoji, attachments, Find, TOC, and selections preserve UTF-16 offsets and reject stale ranges `[criterion:READ-5]`.
- Both platforms separate selection, scroll, span taps, and background taps with 1 action per gesture `[criterion:READ-6]`. `UIFontMetrics`, rotation, chrome, and typography reflow lock the visible passage with 0 progress writes `[criterion:READ-7]`. Source changes preserve archived copies and re-anchor only on unambiguous matches `[criterion:READ-8]`.
- At S2 boundary, expand `## Domain and effects` for S2 laws and link `READ-1` to `READ-8` in `formal/mobile-reading-patterns-s2-links.json`. Replace `.astack/proof/mobile-reading-patterns-s1.json` with `.astack/proof/mobile-reading-patterns-s2.json` and run iOS plus Android walks.
Proof. `astack check spec-drift formal/mobile-reading-patterns-s2-links.json && bun run --filter=@almetia/schemas test && bun run --filter=@almetia/app test && bun run --filter=@almetia/mobile test && bun run typecheck && bun run lint:react-doctor && astack check proof --base origin/main`

| # | Step | Wave | Lane | Files | Covers | Exit | Proof | Checkpoint |
|---|---|---|---|---|---|---|---|---|
| 1 | Move `reader-dual-progress.ts` to `@almetia/schemas`, migrate all 3 web callers and delete the old file, and add unambiguous re-anchoring plus TOC heading extraction | W1 | integrator | `packages/schemas/src/reader-dual-progress.ts`, `packages/schemas/src/reader-dual-progress.test.ts`, `packages/schemas/src/reader-text.ts`, `packages/schemas/src/reader-text.test.ts`, `packages/schemas/src/index.ts`, `apps/app/src/components/reader/reader-progress.ts`, `apps/app/src/components/reader/reader-progress-rail.tsx`, `apps/app/src/components/reader/reader-dual-progress.test.ts`, `apps/app/src/components/reader/reader-dual-progress.ts` | D3, D9 | `@almetia/schemas` exports dual-progress with 0 DOM imports, all 3 web callers pass without the old file, and cross-Snapshot equal-score ties return `unanchored` (`READ-1`, `READ-8`) | `bun run --filter=@almetia/schemas test && bun test apps/app/src/components/reader/reader-dual-progress.test.ts && bun run typecheck` | report |
| 2 | Persist per-device Reader preferences in SQLite with atomic wipe cleanup, wire Document-bound dual-progress recovery and `Open Source` validation, and measure cross-device passage drift | W2 | a | `packages/sqlite-sync/src/store.ts`, `packages/sqlite-sync/src/store.test.ts`, `apps/mobile/src/components/reader/geist-theme.ts`, `apps/mobile/src/lib/reader-anchors.ts#resolveReader`, `apps/mobile/src/lib/reader-anchors.ts#applyReader`, `apps/mobile/src/lib/reader-anchors.test.ts` | D9, D10, D12 | Preferences persist in SQLite and clear on `wipe()`, debounced writes bind to source Document, jumps keep `savedProgress`, `Set here` rewinds immediately, `Open Source` blocks non-HTTP schemes, and cross-device drift passes (`READ-2`, `READ-7`, `READ-8`) | `bun run --filter=@almetia/sqlite-sync test && bun test apps/mobile/src/lib/reader-anchors.test.ts` | report |
| 3 | Upgrade native iOS `AlmetiaReaderTextView` with `UIFontMetrics` Dynamic Type, configurable margins, reflow UTF-16 anchor lock with 0 writes, and exclusive tap routing | W2 | b | `apps/mobile/modules/almetia-reader-text/src/index.ts`, `apps/mobile/modules/almetia-reader-text/ios/AlmetiaReaderTextModule.swift`, `apps/mobile/modules/almetia-reader-text/ios/AlmetiaReaderTextView.swift`, `apps/mobile/modules/almetia-reader-text/ios/ReaderScrollRestoreState.swift`, `apps/mobile/src/lib/share-queue.test.ts` | D3, D10 | iOS scales typography via `UIFontMetrics`, applies horizontal margins, locks visible UTF-16 anchor across reflow with 0 writes, and emits one event per gesture (`READ-6`, `READ-7`) | `bun test apps/mobile/src/lib/share-queue.test.ts && bun run --filter=@almetia/mobile typecheck` | report |
| 4 | Build sandboxed Android WebView Reader (`ReaderSurface.android.tsx`) with nonced CSP, bounded `almetia-media` placeholders, UTF-16 selection/Find/TOC parity, exclusive gestures, and reflow anchor lock | W3 | integrator | `apps/mobile/src/components/reader/reader-webview-html.ts`, `apps/mobile/src/components/reader/ReaderSurface.android.tsx`, `apps/mobile/src/components/reader/ReaderSurface.tsx`, `apps/mobile/src/test/native.tsx`, `apps/mobile/src/test/reader-android-webview.test.tsx` | D3, D7 | Android WebView enforces nonced CSP and blocked navigation, keeps bounded `almetia-media` outside canonical offsets, preserves emoji/attachment UTF-16 offsets, rejects stale ranges, and locks reflow with 0 writes (`READ-3` to `READ-7`) | `bun test apps/mobile/src/test/reader-android-webview.test.tsx && bun run --filter=@almetia/mobile typecheck` | report |
| 5 | Ship quiet Reader chrome, SQLite-backed preferences sheet with margins, `ReaderTocDrawer`, `Open Source`, dual-progress `Return` and `Set here` bar, and unambiguous Highlight re-anchoring | W4 | integrator | `apps/mobile/src/components/reader/ReaderPreferencesSheet.tsx`, `apps/mobile/src/components/reader/ReaderTocDrawer.tsx`, `apps/mobile/app/document/[id].tsx`, `apps/mobile/src/test/reader-find-bar.test.tsx`, `apps/mobile/src/test/reader-s2-ui.test.tsx` | D9, D10, D12 | Quiet chrome toggles cleanly, preferences persist and clear on wipe, `Return` and `Set here` work across Documents, TOC keeps `savedProgress`, `Open Source` preserves archived Snapshots, and mounted tests pass (`READ-2`, `READ-6`, `READ-7`, `READ-8`) | `bun test apps/mobile/src/test/reader-s2-ui.test.tsx apps/mobile/src/test/reader-find-bar.test.tsx && bun run lint:react-doctor` | approve ui |
| 6 | Add S2 formal TLA+ ChangeProof and criteria matrix (`READ-1` to `READ-8`), verify D12 cross-device passage preservation, run full gates, and complete iOS plus Android walks | W5 | integrator | `formal/MobileReadingPatternsS2.tla`, `formal/MobileReadingPatternsS2.cfg`, `formal/mobile-reading-patterns-s2-contract.md`, `formal/mobile-reading-patterns-s2-links.json`, `.astack/proof/mobile-reading-patterns-s2.json`, `.astack/proof/mobile-reading-patterns-s1.json`, `docs/plans/mobile-reading-patterns.md` | D1, D3, D7, D9, D10, D12 | All 8 S2 criteria link with 0 drift, S2 ChangeProof admits all S2 laws with negative control, full serial suite and pgTAP pass, and live iOS Simulator plus Android Emulator walks pass | `astack check spec-drift formal/mobile-reading-patterns-s2-links.json && bun run test && astack check proof --base origin/main` | report |

### S3 Offline Highlight edit and delete sync ops, Highlight actions, card share, Review enrolment, Tablet shell, and Accessibility

State. next
Depends on. S2
Exit.
- `09_sync_ops.sql` expands first via forward migration before API deploy and client emission `[criterion:OPS-1]`. Mixed versions and rollback keep replay history and pending work intact.
- `highlight.update` and `highlight.delete` enforce `highlights:write` and RLS and reject converted targets or empty patches `[criterion:OPS-2]`. Stale edits return `stale_base` and hash collisions return `target_conflict` `[criterion:OPS-3]` `[criterion:OPS-4]`. Identical replays cross 100-op batches safely, updates after delete return `not_found`, and repeat deletes return `deduplicated: true` without extra cascades `[criterion:OPS-5]` `[criterion:OPS-6]` `[criterion:OPS-7]`.
- `highlight.create` returns authoritative `id`, `syncSeq`, `syncXid`, and `updatedAt`. Outbox resolves persisted dependencies from that ack across restarts. It blocks dependents on rejected creates and on legacy replays lacking revision fields until delta pull returns authoritative revisions or conflict `[criterion:OPS-8]`. Deduplicated Highlights resist queued deletes, and failed dependents retry independently `[criterion:OPS-9]`.
- Context links verify Document and Highlight pairs for evicted, deleted, and converted records `[criterion:ACT-1]`. Card PNG failure or cancel falls back to attributed text and cleans temp files with 0 repeated shares `[criterion:ACT-2]`. Explicit Learning Enrolment changes eligibility only and leaves FSRS unchanged. Only graded Recall moves FSRS `[criterion:ACT-3]`.
- Tablet layouts hold across 767, 768, 769, 1023, 1024, and 1025 px without losing selection or iPhone portrait support `[criterion:NAV-1]`. Android Back dismisses modal, selection, Reader panel, overlay sidebar, detail, router, and system in strict order with focus return `[criterion:NAV-2]`. Accessible roles, focus during chrome changes, VoiceOver, TalkBack, large text, themes, Reduce Motion, and the full `UX-1` journey pass `[criterion:UX-2]`.
- At S3 boundary, expand `## Domain and effects` for S3 laws and link all 15 S3 criteria in `formal/mobile-reading-patterns-s3-links.json`. Replace `.astack/proof/mobile-reading-patterns-s2.json` with `.astack/proof/mobile-reading-patterns-s3.json`, delete this plan in the S3 PR, and pass iOS plus Android walks.
Proof. `astack check spec-drift formal/mobile-reading-patterns-s3-links.json && bun run test && bun run test:pgtap && bun run lint:react-doctor && astack check proof --base origin/main`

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
