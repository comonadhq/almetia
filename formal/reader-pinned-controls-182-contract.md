# Pinned Web Reader Controls and Dual Progress Markers (#182)

## Criteria

- [criterion:PROG-FAIL-1] Failed passive progress writes keep `persistedProgress` intact, suppress passive error toasts, avoid retry loops without user input, and allow endpoint retries (`0` and `1`) on the next scroll.
- [criterion:PROG-FAIL-2] Explicit `setSavedHere` flushes immediately without passive debounce and rolls back `savedProgress` with `toast.error` on write failure.
- [criterion:PROG-RACE-1] Passive upward scroll during an in-flight forward write preserves `savedProgress`, while explicit `setSavedHere` reconciles after resolution and skips no-op writes after rejection.
- [criterion:PROG-NAV-1] Route switches cancel timers and drop late writes and errors, while background refreshes on the same `documentId` never reset progress or re-scroll.
- [criterion:PROG-JUMP-1] Programmatic jumps (restore, jump-to-saved, Find match, Highlight locate, typography reflow) update `currentProgress` without changing `savedProgress` or writing progress, and compute symmetric 5% divergence in integer percent.
- [criterion:PROG-SHORT-1] Short non-scrollable Documents preserve `savedProgress`, emit zero writes, hide return and set-here controls, and arm cleanly when typography reflow makes the Document scrollable.
- [criterion:TYPO-ANCHOR-1] Appearance edits capture the topmost visible prose block (including fractional offset on tall blocks) before reflow and restore viewport offset without writing progress.
- [criterion:UI-MOBILE-1] At 1440 px and 375 px in light and dark themes, the sticky dock stays pinned with `<= 1px` overflow, collapsible controls toolbar, disjoint progress and toolbar bounds, clamped pin bounds, conditional mobile overflow menu, and dynamic `--reader-dock-clearance` scroll margins.
- [criterion:UI-A11Y-1] The sticky dock stays at `z-20` below `z-40` selection popovers, preserves all Reader ARIA contracts, transfers focus safely when divergence chips unmount, and passes axe-core with zero serious violations.
