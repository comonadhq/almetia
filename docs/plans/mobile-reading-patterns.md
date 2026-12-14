---
plan: mobile-reading-patterns
tier: standard
status: active
home: repo
tracker: ["#193"]
delegate: off
checkpoints: report
owner-gates: [production merge, hosted migration, money, legal, accounts, secrets, client messages, destructive resets]
execute: [S1]
reviewed: 2026-12-14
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
agg Space @ apps/mobile/src/lib/mobile-space-view.ts: MobileSpaceView, ApplyIntent -> ViewChanged
inv I1 Space: verified hits respect pins and eviction, pending mutations filter before paging, and sign-out recovers cleanup of both storage roots
cap Local [fs-read, fs-write, clock, random] @ apps/mobile/src/lib/mobile-space-view.ts: read(read), commit(write), wipe(write)
cap Remote [network] @ apps/mobile/src/lib/mobile-sync.ts: search(read), pull(read), media(read), push(write)
step resolveReading : ReadingIntent -> Eff<Local.read | Remote.search | Remote.pull | Remote.media, Unauthorized | InvalidInput | Unavailable, ReadingChange>
step applyReading : ReadingChange -> Eff<Local.commit | Local.wipe | Remote.push, Conflict | StorageError | TransportError, MobileSpaceView>
flow interact = resolveReading >=> applyReading
law L1 I1 Space changes drop late hits, source switches reset cursors, and revision-bound Undo never overwrites newer triage   check: prop reading-s1-state
law L2 Local rollback keeps pins and index consistent, shared media drops on final ref, and wipe recovers both storage roots   check: prop reading-s1-local
law L3 Remote one key creates one Capture Event or mutation and identity plus associativity hold for results, first error and ordered effects   check: prop reading-s1-replay
map Platform => Brain: project live deltas, eq incremental FTS on cached rows equals rebuild after eviction   check: prop reading-s1-index
map Brain => Surface: project cached hits, eq anchored remote and cached hits open the same route and UTF16 anchor   check: prop reading-s1-route
abs apps/mobile/src/lib/mobile-search.ts: hides fallback and cursor reset, callers apps/mobile/app/search.tsx apps/mobile/src/lib/mobile-space-view.ts, deletion spreads 2, alt inline screen fallback
rung R3
```

## Sessions

### S1 Capture feedback, consistent Browse rows, unified online and offline Search, and durable Offline caching

State. now
Depends on. None.
Exit.
- Shared state map defines `loading`, `empty`, `offline`, `queued`, `failed`, and `synced` across phone, tablet, and Android `[criterion:UX-1]`.
- Capture persists 1 key per intent across restart and preserves intentional Project saves `[criterion:CAP-1]`. Android images stage durably before queued status, keep finalized media IDs, accept 10,485,760 bytes, and reject 10,485,761 bytes `[criterion:CAP-2]` `[criterion:CAP-3]`. Signed-out drafts block unowned writes and auto-submit on Space switch `[criterion:CAP-4]`. Deleted-Project fallback shows once, retries obey limits on the same Capture Event, and `Read now` handles delayed IDs or Snapshots `[criterion:CAP-5]` `[criterion:CAP-6]` `[criterion:CAP-7]`.
- Search drops late responses and obsolete page chains on query, session, or Space change `[criterion:SEARCH-1]`. Only offline or transport errors trigger FTS5. Status `401`, `402`, `403`, aborts, and malformed replies surface directly `[criterion:SEARCH-2]`. FTS5 escapes syntax, keeps punctuation-only queries empty, and preserves literal `%` and `_` `[criterion:SEARCH-3]`. Reader and FTS5 share `captured_at DESC, id DESC`, commit rows, index, and cursor atomically, and keep metadata after body eviction `[criterion:SEARCH-4]`. Pending edits and deletes apply before paging both sources with 0 duplicate IDs while keeping local Project matches `[criterion:SEARCH-5]`. Masked snippets and unanchored destinations open safe routes, and source switches reset cursors `[criterion:SEARCH-6]` `[criterion:SEARCH-7]`.
- Durable pins survive 500 MiB eviction and set `autoCachePaused` when capacity fills `[criterion:CACHE-1]`. Shared media deletes only after its final live reference disappears `[criterion:CACHE-2]`. Migration to `Paths.document` verifies bytes before switching references and recovers interrupted moves or disk-full failures `[criterion:CACHE-3]` `[criterion:CACHE-4]`. Sign-out counts pending captures before confirmation, cancels late downloads, and sweeps both roots on restart `[criterion:CACHE-5]`. Reconnect bursts coalesce into 1 drain and preserve work added mid-drain `[criterion:SYNC-1]`. Mid-drain disconnects resume with original keys and cursor order before or after ack `[criterion:SYNC-2]`.
- Revision-bound Undo guards against expiry, concurrent pulls, and newer triage `[criterion:ROW-1]`. Accessible offline menus expose available actions and one-tap resume without requiring gestures `[criterion:ROW-2]`. All views derive from 1 projection after ack or rejection while keeping Triage State and Brain State separate `[criterion:ROW-3]`.
Proof. `astack check spec-drift formal/mobile-reading-patterns-s1-links.json && bun run --filter=@almetia/sqlite-sync test && bun run --filter=@almetia/mobile test && bun run lint && bun run lint:react-doctor && bun run typecheck && bun run boundaries:check`

| # | Step | Wave | Lane | Files | Covers | Exit | Proof | Checkpoint |
|---|---|---|---|---|---|---|---|---|
| 1 | Pin `expo-network` and mobile jsdom test dependencies, verify accepted ADR 0016, define the shared state map, and add mounted RN harness | W1 | integrator | `package.json`, `bun.lock`, `apps/mobile/package.json`, `docs/adr/README.md`, `docs/adr/0016-mobile-reading-preserves-offline-identity-search-scope-and-utf16-anchors.md`, `apps/mobile/src/lib/reading-states.ts`, `apps/mobile/src/test/native.tsx`, `apps/mobile/src/test/reader-find-bar.test.tsx` | D7, D10 | Discoverable `reader-find-bar.test.tsx` passes with 0 regressions across 153 existing tests (`UX-1`) | `bun run --filter=@almetia/mobile test && bun run typecheck` | report |
| 2 | Add explicit transactional SQLite FTS5 index, durable Keep-offline pins, reference-counted media paths, and `captured_at DESC, id DESC` Snapshot ordering | W2 | a | `packages/sqlite-sync/src/schema.ts`, `packages/sqlite-sync/src/store.ts`, `packages/sqlite-sync/src/search-index.ts`, `packages/sqlite-sync/src/store.test.ts`, `packages/sqlite-sync/src/search-index.test.ts` | D2, D10 | Backfill, tied Snapshots, rollback, eviction, literal `%`/`_`, punctuation-only input, capacity pause, and shared-path ref counts pass (`SEARCH-3`, `SEARCH-4`, `CACHE-1`, `CACHE-2`) | `bun run --filter=@almetia/sqlite-sync test` | report |
| 3 | Implement verified online `GET /v1/library/search` plus offline FTS5 and local Project search controller, migrate `/search`, and delete `readVerifiedMobileSearchView` | W3 | a | `apps/mobile/src/lib/mobile-space-view.ts#resolveReading`, `apps/mobile/src/lib/mobile-parity.ts`, `apps/mobile/src/lib/mobile-search.ts`, `apps/mobile/src/lib/mobile-search.test.ts`, `apps/mobile/src/lib/mobile-parity.test.ts`, `apps/mobile/app/search.tsx` | D2, D8 | All 7 search criteria pass (`SEARCH-1` to `SEARCH-7`) including page chains, pending deletes before paging, unanchored destinations, and 0 callers of `readVerifiedMobileSearchView` | `bun test apps/mobile/src/lib/mobile-search.test.ts apps/mobile/src/lib/mobile-parity.test.ts` | report |
| 4 | Upgrade capture with durable intent dedup, validated 10,485,760-byte Android image staging, `capture_events` retry UI, deleted-Project notice, and `Read now` | W3 | b | `apps/mobile/src/lib/share-capture.ts`, `apps/mobile/src/lib/share-queue.ts`, `apps/mobile/src/lib/share-intent-guard.ts`, `apps/mobile/src/lib/share-capture.test.ts`, `apps/mobile/src/lib/share-queue.test.ts`, `apps/mobile/src/lib/share-intent-guard.test.ts`, `apps/mobile/app/share.tsx` | D1 | All 7 capture criteria pass (`CAP-1` to `CAP-7`) across 10,485,760 and 10,485,761 byte edges, bad dimensions, revoked URIs, Space switches, retry caps, and delayed IDs | `bun test apps/mobile/src/lib/share-capture.test.ts apps/mobile/src/lib/share-queue.test.ts apps/mobile/src/lib/share-intent-guard.test.ts` | report |
| 5 | Migrate pinned media to `Paths.document` with verified copy and crash recovery, add Reader tap-to-retry, recover sign-out wipes across both roots, and coalesce `expo-network` reconnects | W4 | integrator | `apps/mobile/src/lib/mobile-space-view.ts#applyReading`, `apps/mobile/src/lib/mobile-sync.ts`, `apps/mobile/src/lib/sync-active-space.ts`, `apps/mobile/src/lib/sync-lifecycle.ts`, `apps/mobile/src/lib/mobile-media.ts`, `apps/mobile/src/lib/mobile-media-fs.ts`, `apps/mobile/src/lib/auth/sign-out.ts`, `apps/mobile/app/_layout.tsx`, `apps/mobile/app/document/[id].tsx`, `apps/mobile/src/components/reader/ReaderSurface.tsx`, `apps/mobile/src/lib/mobile-media.test.ts`, `apps/mobile/src/lib/mobile-sync.test.ts`, `apps/mobile/src/lib/auth/auth.test.ts` | D10 | Interrupted copies, disk-full rollback, sign-out recovery, media retry, mid-drain work, and pre/post-ack disconnects pass (`CACHE-3` to `CACHE-5`, `SYNC-1`, `SYNC-2`) | `bun test apps/mobile/src/lib/mobile-media.test.ts apps/mobile/src/lib/mobile-sync.test.ts apps/mobile/src/lib/auth/auth.test.ts` | report |
| 6 | Ship `DocumentRow`, `NativeContextMenu` with revision-bound `UndoToast`, mounted row and Undo tests, in-app `+` capture trigger, and Settings cache controls while removing duplicate row bars | W5 | integrator | `apps/mobile/src/components/DocumentRow.tsx`, `apps/mobile/src/components/UndoToast.tsx`, `apps/mobile/src/test/document-row-undo.test.tsx`, `apps/mobile/src/ui/native/controls.tsx`, `apps/mobile/src/ui/native/controls.ios.tsx`, `apps/mobile/app/(tabs)/index.tsx`, `apps/mobile/app/(tabs)/inbox.tsx`, `apps/mobile/app/(tabs)/library.tsx`, `apps/mobile/app/(tabs)/more.tsx`, `apps/mobile/app/projects/[id].tsx`, `apps/mobile/app/settings.tsx` | D1, D8, D11 | Mounted `document-row-undo.test.tsx` proves Undo expiry, concurrent pulls, offline menus, and rejection consistency across 4 tabs and Projects (`ROW-1` to `ROW-3`) | `bun test apps/mobile/src/test/document-row-undo.test.tsx && bun run --filter=@almetia/mobile test && bun run lint:react-doctor` | approve ui |
| 7 | Add S1 integrated flow tests, replace `.astack/proof/full-text-library-search.json` with S1 ChangeProof, verify spec-drift, and run iOS Simulator plus Android Emulator walks | W6 | integrator | `apps/mobile/src/test/mobile-s1-flows.test.tsx`, `formal/MobileReadingPatternsS1.tla`, `formal/MobileReadingPatternsS1.cfg`, `formal/mobile-reading-patterns-s1-contract.md`, `formal/mobile-reading-patterns-s1-links.json`, `.astack/proof/mobile-reading-patterns-s1.json`, `.astack/proof/full-text-library-search.json` | D1, D2, D7, D10, D11 | S1 matrix links all 25 S1 criteria (`SEARCH-1` to `7`, `CAP-1` to `7`, `CACHE-1` to `5`, `SYNC-1` to `2`, `ROW-1` to `3`, `UX-1`) with 0 drift, 21 packages pass serial tests, S1 ChangeProof admits all S1 laws, and iOS plus Android walks pass | `astack check spec-drift formal/mobile-reading-patterns-s1-links.json && bun run test && astack check proof --base origin/main` | report |

### S2 Quiet Reader, shared dual-progress resume, persisted preferences, Dynamic Type, and Android WebView Reader

State. next
Depends on. S1
Exit.
- `packages/schemas/src/reader-dual-progress.ts` exports through `packages/schemas/src/index.ts` with 0 DOM imports, all 3 web callers (`reader-progress.ts`, `reader-progress-rail.tsx`, `reader-dual-progress.test.ts`) migrate, and the old file is deleted `[criterion:READ-1]`.
- Debounced writes bind to their original Document, passive scroll advances only, jumps preserve `savedProgress`, failed or delayed writes recover, and `Set here` rewinds immediately `[criterion:READ-2]`.
- Android `ReaderSurface.android.tsx` uses `projectMarkdownToReaderText` with nonced CSP, blocked navigation, and validated events `[criterion:READ-3]`. Bounded `almetia-media` slots stay outside canonical offsets with stable placeholder dimensions `[criterion:READ-4]`. Emoji, attachments, Find, TOC, and selections preserve UTF-16 offsets and reject stale ranges `[criterion:READ-5]`.
- Both platforms separate selection, scroll, span taps, and background taps with 1 action per gesture `[criterion:READ-6]`. `UIFontMetrics`, rotation, chrome, and typography reflow lock the visible passage with 0 progress writes `[criterion:READ-7]`. Source changes preserve archived copies and re-anchor only on unambiguous matches `[criterion:READ-8]`.
- At S2 boundary, expand `## Domain and effects` for S2 laws and link `READ-1` to `READ-8` in `formal/mobile-reading-patterns-s2-links.json`. Replace `.astack/proof/mobile-reading-patterns-s1.json` with `.astack/proof/mobile-reading-patterns-s2.json` and run iOS plus Android walks.
Proof. `astack check spec-drift formal/mobile-reading-patterns-s2-links.json && bun run --filter=@almetia/schemas test && bun run --filter=@almetia/app test && bun run --filter=@almetia/mobile test && bun run typecheck && bun run lint:react-doctor && astack check proof --base origin/main`

### S3 Offline Highlight edit and delete sync ops, Highlight actions, card share, Review enrolment, Tablet shell, and Accessibility

State. later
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
