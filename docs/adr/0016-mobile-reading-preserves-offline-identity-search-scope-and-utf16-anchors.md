# 0016. Mobile reading preserves offline identity, search scope, and UTF-16 anchors

Status: Accepted
Date: 2026-12-14
Ticket: #193
Supersedes: none
Amends: 0014 D2, 0015 D1
Amended by: 0018

## Context

`apps/mobile` ships five tabs, an iOS Share Extension, Android share intent, SQLite delta sync, `Paths.cache` media files, and an iOS Swift Reader (`apps/mobile/modules/almetia-reader-text/ios/AlmetiaReaderTextView.swift`).
Today mobile search runs in-memory `.includes()` over local metadata (`apps/mobile/app/search.tsx`, `apps/mobile/src/lib/mobile-parity.ts`).
It skips Snapshot bodies and `#194` `library.search`.
Android falls back to plain `<ScrollView><Text selectable>` without Highlight spans, selection actions, Find, or scroll jump (`apps/mobile/src/components/reader/ReaderSurface.tsx`).
`SYNC_PUSH_OP_KINDS` (`packages/schemas/src/sync.ts`) and `public.sync_ops` (`packages/supabase/supabase/schemas/09_sync_ops.sql`) omit `highlight.update` and `highlight.delete`.
`apps/api/src/services/brain.ts` also omits `syncSeq`, `syncXid`, and `updatedAt` from `highlight.create` acknowledgements, which breaks offline follow-up edits on pending Highlights.

## Decisions

### D1. Online mobile search calls `library.search`, offline search queries SQLite FTS5, and sign-out recovers cleanup across both storage roots

Online mobile search queries `GET /v1/library/search` (ADR 0015 D1) and renders hybrid hits with safe `<mark>` snippets and cursor pages.
It drops stale responses whenever query, session, page chain, or active Space changes, and resets pagination whenever search switches between online and offline sources.
Authorized local Project matches render in a separate Projects group beside entity hits so Project search never regresses.
On offline or transport failures, mobile search falls back to local SQLite FTS5 inside `packages/sqlite-sync/src/store.ts`, retiring `readVerifiedMobileSearchView`.
Explicit transactions commit rows, FTS5 updates, and the sync cursor together. They index Document metadata, latest live Snapshot text (`captured_at DESC, id DESC`), Highlights, and Notes.
Offline queries escape FTS5 syntax, return empty results for punctuation-only input, and preserve literal `%` and `_` matches. Pending local edits and deletes apply before slicing both remote and local pages with zero duplicate IDs.
Authorization (`401`, `403`), billing (`402`), abort, and malformed payloads never trigger offline fallback.
Durable Keep-offline Document Media copies to `Paths.document` and verifies bytes before switching SQLite references. Reference counts delete shared files only after the final live reference disappears.
SQLite `wipe()` clears synced rows, FTS5, durable pins, and per-device settings in one SQLite transaction.
Sign-out counts pending captures before confirmation and invalidates late downloads. It deletes `Paths.cache`, `Paths.document`, and staging directories, and sweeps leftover roots on restart.

### D2. Android WebView Reader and iOS Swift Reader share canonical UTF-16 projection offsets and dual progress

The pure dual-progress reducer moves from `apps/app/src/components/reader/reader-dual-progress.ts` into `packages/schemas/src/reader-dual-progress.ts` and exports through `packages/schemas/src/index.ts` with zero DOM or runtime dependencies.
All three web callers (`reader-progress.ts`, `reader-progress-rail.tsx`, `reader-dual-progress.test.ts`) migrate in the same commit, and the old file is deleted.
Debounced progress writes bind to their original Document, passive scroll advances only, jumps preserve `savedProgress`, and `Set here` persists backward rewinds immediately.
Android replaces its plain text fallback with a sandboxed `react-native-webview` HTML Reader (`ReaderSurface.android.tsx`).
It renders `projectMarkdownToReaderText` (`packages/schemas/src/reader-text.ts`) with nonced CSP, blocked external navigation, validated bridge events, and zero raw Snapshot HTML injection.
It renders bounded `almetia-media` slots outside canonical offsets with stable placeholder dimensions. It supports Highlight spans, Find, TOC jump, media retry, and `mapWebViewDomSelection` UTF-16 selection while rejecting stale ranges.
This amends ADR 0014 D2 across both mobile platforms.
iOS keeps `AlmetiaReaderTextView.swift` and adds `UIFontMetrics` Dynamic Type scale, configurable horizontal margins, scroll-anchor preservation on reflow, and distinct selection, scroll, span-tap, and background-tap events.

### D3. Offline Document Highlight edits and deletes use versioned, idempotent `sync.push` operations with persistent dependency resolution

`packages/schemas/src/sync.ts`, `09_sync_ops.sql`, `apps/api/src/services/sync.ts`, and `packages/sqlite-sync` add `highlight.update` and `highlight.delete` under `highlights:write`.
Rollout follows expand, migrate, contract order: apply and verify the `09_sync_ops.sql` forward migration first, deploy API handlers second, and enable mobile emission third.
Rollback stops client emission first, keeps pending operations queued safely, and preserves stored `sync_ops` rows and replay history.
`highlight.create` acknowledgements return authoritative `id`, `syncSeq`, `syncXid`, and `updatedAt`.
Dependent offline edits, deletes, Project assignments, and Learning Enrolments queue before creation acknowledgement and persist dependencies in SQLite across restarts.
After creation acknowledgement arrives, the outbox resolves server ID and revision atomically before dispatching dependents. If a pre-upgrade `highlight.create` replay omits revision fields, the client refuses zero or local-time fallbacks. It holds dependents until delta pull returns authoritative revisions or conflict. Failed creates block dependents, deduplicated Highlights resist queued deletes, and failed dependents retry independently.
`highlight.update` requires `id`, `baseSyncSeq`, optional `baseUpdatedAt`, and at least one nullable patch field (`note` or `color`).
It locks the scoped Highlight row, checks stale base revisions (`conflict`, `stale_base`, `serverRecord`), calls `updateHighlightById` (`apps/api/src/services/brain.ts`), preserves `target_conflict`, and returns authoritative revision fields across 100-operation batches.
`highlight.delete` calls `deleteHighlightById` and returns `applied` with `deduplicated: true` on an existing tombstone without repeating cascades. Missing rows, foreign rows, converted targets, and updates after deletion return `not_found`, and local projections hide deleted Highlights everywhere.

## Domain and effects

Terms. Space, Document, Snapshot, Highlight, Standalone Highlight, Project, Project Membership, Capture Event, Learning Enrolment, Review Event, Evergreen Note, Triage State, Brain State, Sync Cursor, Document Media, Quote of the Day

```domain
context Surface
agg Space @ apps/mobile/src/lib/mobile-space-view.ts: MobileSpaceView, ApplyIntent -> ViewChanged
inv I1 Space: verified hits respect pins and eviction, reflow preserves UTF16 anchors and resume, tombstones win and Review requires explicit enrolment
cap Local [fs-read, fs-write, clock, random, spawn] @ apps/mobile/src/lib/mobile-space-view.ts: read(read), commit(write), wipe(write), share(write)
cap Remote [network] @ apps/mobile/src/lib/mobile-sync.ts: search(read), pull(read), media(read), push(write)
step resolveReading : ReadingIntent -> Eff<Local.read | Remote.search | Remote.pull | Remote.media, Unauthorized | InvalidInput | Unavailable, ReadingChange>
step applyReading : ReadingChange -> Eff<Local.commit | Local.wipe | Local.share | Remote.push, Conflict | StorageError | ShareError | TransportError, MobileSpaceView>
flow interact = resolveReading >=> applyReading
law L1 I1 Space changes drop late hits, jumps preserve resume, Back closes one layer and deleted Highlights never enter Review   check: prop reading-state
law L2 Local rollback keeps pins and index consistent, wipe clears preferences and files, retries never repeat a share   check: prop reading-local
law L3 Remote one key creates one Capture Event or mutation and regrouping preserves results, first errors and ordered effects   check: prop reading-replay
map Platform => Brain: project live deltas, eq incremental FTS on cached rows equals rebuild after eviction   check: prop reading-index
map Brain => Surface: project cached hits, eq anchored remote and cached hits open the same route and UTF16 anchor   check: prop reading-route
abs packages/schemas/src/reader-dual-progress.ts: hides resume rules, callers apps/app/src/components/reader/reader-progress.ts apps/app/src/components/reader/reader-progress-rail.tsx apps/app/src/components/reader/reader-dual-progress.test.ts apps/mobile/src/lib/reader-anchors.ts, deletion spreads 4, alt separate reducers
rung R3
```

## Consequences

- Online mobile search matches Web, REST, and MCP ranking and authorization rules while preserving authorized local Project matches.
- Offline mobile search covers locally cached Snapshots, Highlights, and Evergreen Notes through SQLite FTS5.
- Web and Mobile share one pure dual-progress reducer and one UTF-16 Reader projection across web DOM, iOS Swift `UITextView`, and Android WebView.
- Offline Highlight create-edit-assign-enrol-delete chains resolve authoritative server IDs and revisions safely across restarts without self-inflicted conflicts or unintended deletes of deduplicated rows.
- Production must apply the `09_sync_ops.sql` migration before mobile clients send `highlight.update` or `highlight.delete`.
- Durable Keep-offline Document Media moves from OS-reclaimable `Paths.cache` into `Paths.document` with verified copy, reference-counted cleanup, and recoverable restart sweep on sign-out.

## Alternatives considered

- Maintain SQLite FTS5 with SQLite triggers instead of explicit transactional refreshes. Rejected because triggers repeat latest-Snapshot lookups per row and cannot reuse Reader text projection helpers.
- Build a native Kotlin Expo Module for Android Reader instead of a sandboxed WebView projection. Rejected because OEM selection quirks add high maintenance while `react-native-webview` and `mapWebViewDomSelection` already exist.
- Call online-only `PATCH` and `DELETE /v1/highlights` instead of `/v1/sync/push`. Rejected because `#193` requires offline Highlight edit and delete sync.
- Sync per-device Reader typography settings and Keep-offline pins in PostgreSQL. Rejected because screen size, font size, and offline storage caps belong per device.
