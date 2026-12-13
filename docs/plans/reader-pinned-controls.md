---
plan: reader-pinned-controls
tier: standard
status: active
home: repo
tracker: ["#182"]
delegate: off
checkpoints: report
owner-gates: [production merge, hosted migration, money, legal, accounts, secrets, client messages, destructive resets]
execute: [S1]
reviewed: 2026-12-13
terms: [Document, Snapshot, Highlight, Triage State, Brain State]
---

# Readers can use pinned Reader controls and dual reading progress markers

The web Reader keeps core controls and a dual-marker progress rail fixed at the top of the viewport at every scroll position.
Scrolling up or changing typography, Find, Triage State, or Brain State preserves both the visible passage and the saved resume position.
Readers see both current scroll depth and the saved resume marker when scrolled away, and can return in one click.

## Context

Today the web Reader places document actions (`apps/app/src/app/(portal)/documents/[id]/page.tsx`) and `ReaderToolbar` (`apps/app/src/components/reader/reader-toolbar.tsx`) in normal document flow above prose.
Both scroll off screen on long Documents, forcing readers back to the top.
`useReadingProgressSync` (`apps/app/src/components/reader/reader-progress.ts`) writes every scroll position to `documents.reading_progress`, so scrolling up overwrites the saved reading position.

## Goal

Goal. Readers in the web portal reach reading progress and core controls at any scroll depth without overwriting their saved resume position.
Decision. Ship pinned web Reader controls, dual progress markers, and typography scroll anchoring in one Surface PR without schema or sync changes.
Done when. Mid-Document controls stay fixed at 1440 px and 375 px, two markers appear on upward scroll, and one click jumps back.

## Scope

- In. One sticky top dock in the web Reader for progress, Back, Find, appearance, Triage State, Brain State, Inspector, and `Refresh copy`.
- In. Dual progress markers (`currentProgress` live viewport position and `savedProgress` persisted in `documents.reading_progress`) with one-click return and explicit set-here control.
- In. Programmatic scroll suppression and visible-block anchoring during appearance reflow, plus dynamic `scroll-margin-top` clearance on Reader blocks, marks, and links.
- In. Unit tests and Playwright visual proof at 1440 px and 375 px in light and dark themes.
- Out. Native mobile Reader layouts (tracked in `#176`).
- Out. PostgreSQL migrations, new API endpoints, or SQLite sync schema changes.
- Out. Document extraction, Snapshot media rendering, and Highlight anchor storage formats.

## Decisions

| # | Kind | Decision | Rejected | Door | Settled | Record |
|---|---|---|---|---|---|---|
| D1 | goal | Plan `#182` as one standard Surface PR while PR `#185` merges in parallel | Quick tier with no plan file | two-way | user R1 | plan |
| D2 | rule | Persist `savedProgress` in `documents.reading_progress` and track live viewport scroll as the second marker | Add a second progress column across PostgreSQL, API, and SQLite sync | two-way | user R1 | plan |
| D3 | tech | Pin one sticky top dock with a full-width dual-marker progress rail along its edge and mobile overflow for `Refresh copy` | Floating bottom pill or split top and bottom bars | two-way | user R1 | plan |
| D4 | rule | Forward scroll advances `savedProgress`, backward scroll leaves it intact with symmetric 5% integer divergence return, and explicit set-here moves it backward immediately | Strictly forward-only progress or direct track click overwrite | two-way | user R1 | plan |
| D5 | rule | Anchor the topmost visible prose block (with fractional offset on tall blocks) before appearance reflow and restore offset without writing progress | Keep raw `window.scrollY` on typography edits | two-way | user R1 | plan |
| D6 | tech | Pin `ReaderFindBar` directly beneath the sticky dock with `focus({ preventScroll: true })` while Find is open | Keep Find bar in top document flow | two-way | user R1 | plan |
| D7 | rule | Suppress progress persistence across all five programmatic jumps (restore, return, Find, Highlight locate, typography anchor) without changing `savedProgress` | Persist scroll events from programmatic jumps | two-way | user R1 | plan |
| D8 | tech | Build all pinned controls from `@almetia/ui` primitives and Geist tokens at `z-20`, hide empty mobile overflow menus, and restore focus on unmounting chips | Hand-rolled ARIA toolbars or overlapping z-index layers | two-way | user R1 | plan |

## Domain and effects

```domain
context Surface
agg DualProgress @ apps/app/src/components/reader/reader-dual-progress.ts: DualReadingProgressState, DualProgressAction -> ProgressTransition
inv I1 DualProgress: Passive upward scroll never lowers savedProgress and programmatic scroll never changes savedProgress or writes
inv I2 DualProgress: Explicit setSavedHere flushes immediately, rolls back with error toast on failure, and reconciles in-flight writes
inv I3 DualProgress: Appearance reflow anchors the top visible prose block and updates scrollable state without writing progress
cap ProgressApi [network] @ apps/app/src/lib/api.ts: updateDocumentProgress(write)
step reduceDualProgress : (DualReadingProgressState, DualProgressAction) -> DualReadingProgressState
step syncReadingProgress : DualReadingProgressState -> Eff<ProgressApi.updateDocumentProgress, PersistError, void>
flow progressSyncFlow = reduceDualProgress >=> syncReadingProgress
law L1 I1 upward-and-programmatic-preserve-saved   check: prop reader-dual-progress-state
law L2 I2 explicit-resume-reconciles-and-rolls-back   check: prop reader-dual-progress-state
law L3 I3 typography-anchor-and-short-doc-guards   check: prop reader-pinned-controls-ui
law L4 ProgressApi retry-endpoints-no-duplicate-noop   check: prop reader-dual-progress-state
abs apps/app/src/components/reader/reader-dual-progress.ts: hides dual-marker rules, integer 5% divergence, and write reconciliation, callers apps/app/src/components/reader/reader-progress.ts apps/app/src/components/reader/reader-dual-progress.tsx, deletion spreads 4, alt inline conditionals in scroll handler
rung R3
```

## Sessions

### S1 Ship pinned web Reader dock, dual progress markers, and typography anchoring

State. now
Depends on. None.
Exit.
- Given a reader at 60% scroll at 1440 px or 375 px, then the sticky dock keeps core controls fixed with `<= 1px` overflow `[criterion:UI-MOBILE-1]`.
- Given a reader scrolled up from 60% to 15%, then `savedProgress` stays at 60%, zero writes fire, and both markers show `[criterion:PROG-JUMP-1]`.
- Given a reader diverged by 5 percentage points or more, then return jumps to `savedProgress` and moves focus safely `[criterion:PROG-JUMP-1]` `[criterion:UI-A11Y-1]`.
- Given failed passive writes (including 100%) or failed explicit `setSavedHere`, then state rolls back cleanly and explicit failures show `toast.error` `[criterion:PROG-FAIL-1]` `[criterion:PROG-FAIL-2]`.
- Given in-flight writes, route switches, background reloads, or non-scrollable Documents, then reconciliation drops stale updates and avoids dead controls `[criterion:PROG-RACE-1]` `[criterion:PROG-NAV-1]` `[criterion:PROG-SHORT-1]`.
- Given typography edits mid-Document (including tall blocks), then the top prose block stays within 16 px with zero progress loss `[criterion:TYPO-ANCHOR-1]`.
- Given Playwright runs at 1440 px and 375 px in light and dark themes, then zero overlaps or axe errors occur `[criterion:UI-MOBILE-1]` `[criterion:UI-A11Y-1]`.
Proof. `bun test --cwd apps/app src/test/web-reader.test.tsx && ALMETIA_UI_SCREENSHOT_DIR=/tmp/reader-182 bunx --no-install playwright test -c tooling/e2e/playwright.config.ts tooling/e2e/ui-smoke-web-reader.spec.ts`

| # | Step | Wave | Lane | Files | Covers | Exit | Proof | Checkpoint |
|---|---|---|---|---|---|---|---|---|
| 1 | Add pure dual-progress reducer and block-anchor helpers | W1 | integrator | apps/app/src/components/reader/reader-dual-progress.ts#reduceDualProgress, apps/app/src/components/reader/reader-anchors.ts | D2, D4, D5 | Pure tests verify upward/programmatic preservation, integer 5% divergence, in-flight rollback/reconciliation, short-doc transitions, and tall-block anchor math | `bun test --cwd apps/app src/components/reader/reader-dual-progress.test.ts` | report |
| 2 | Wire dual progress, immediate set-here, and 5-source scroll guard | W2 | integrator | apps/app/src/components/reader/reader-progress.ts#syncReadingProgress | D2, D4, D7 | Mounted hook suppresses writes across all 5 jump sources, flushes set-here immediately with error rollback, handles route switches and background reloads, and toggles scrollable state | `bun test --cwd apps/app src/test/web-reader.test.tsx` | report |
| 3 | Build dual progress rail and sticky dock components | W3 | integrator | apps/app/src/components/reader/reader-dual-progress.tsx, apps/app/src/components/reader/reader-sticky-dock.tsx, apps/app/src/components/reader/reader-toolbar.tsx, apps/app/src/components/reader/reader-find-bar.tsx | D3, D4, D6, D8 | Sticky dock renders both markers, clamped pins, disjoint progress/toolbar bounds, `focus({ preventScroll: true })`, conditional mobile overflow menu, and focus transfer on chip unmount | `bun test --cwd apps/app src/test/web-reader.test.tsx` | report |
| 4 | Connect Reader page, typography anchoring, and dynamic scroll clearance | W4 | integrator | apps/app/src/app/(portal)/documents/[id]/page.tsx, apps/app/src/components/reader/reader-surface.tsx | D3, D5, D6, D7 | Reader page shrinks `DocumentReaderView`, captures visible block before preference writes, wires Find/Locate scroll guards, and clears targets with dynamic `--reader-dock-height` | `bun test --cwd apps/app src/test/web-reader.test.tsx` | report |
| 5 | Prove dual markers and pinned controls in Playwright and ChangeProof | W5 | integrator | apps/app/src/test/web-reader.test.tsx, tooling/e2e/ui-smoke-web-reader.spec.ts, .astack/proof/reader-pinned-controls-182.json, formal/ | D1, D2, D3, D4, D5, D8 | Playwright screenshots at 1440 px and 375 px light and dark show pinned dock and both markers with zero overflow and zero axe errors, and `astack check proof` admits | `bun run lint && bun run lint:react-doctor && bun run typecheck && bun run test && astack check proof` | approve ui |

## How each step runs

Capture `fullPage: false` screenshots at mid-Document scroll depth at 1440x900 and 375x812 in light and dark themes.
Inspect each screenshot to verify pinned dock alignment, dual progress markers, contrast, and clear prose margins.

## Proof

- `bun run format:check && bun run lint && bun run lint:react-doctor && bun run typecheck && bun run boundaries:check && bun run test` passes on the session branch.
- `ALMETIA_UI_SCREENSHOT_DIR=<artifact-dir> bunx --no-install playwright test -c tooling/e2e/playwright.config.ts tooling/e2e/ui-smoke-web-reader.spec.ts` passes with verified light and dark scrolled screenshots at 1440 px and 375 px.
- `astack check proof` admits `.astack/proof/reader-pinned-controls-182.json`.

## Premises

- Existing `documents.reading_progress` remains the sole persisted progress column. Falsifier. Users need separate synced furthest-read and exit positions across mobile and web devices, which opens a Platform migration.
- `AppShell` keeps `overflow-x-clip` without `overflow-hidden` on ancestors of `<main>`. Falsifier. The sticky dock stops sticking in Chromium at 1440 px or 375 px.

## Risks

- Changing passive backward scroll behavior updates the legacy `web-reader.test.tsx` in-flight test. Passive backward scroll asserts zero overwrite while explicit set-here asserts reconciliation.
- `ProgressTrack` in `@almetia/ui` uses `overflow-hidden`. Placing the saved marker pin in a `relative` wrapper outside `ProgressTrack` prevents hidden overflow without changing `@almetia/ui` styling.
- `DocumentReaderView` already triggers `react-doctor` complexity warnings. Keeping dock, dual progress, and typography anchoring in dedicated modules reduces its size.

## Unresolved questions

None.
