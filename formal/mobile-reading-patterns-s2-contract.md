# Mobile Reading Patterns S2 (#193)

## Criteria

- [criterion:READ-1] `packages/schemas/src/reader-dual-progress.ts` exports through `packages/schemas/src/index.ts` with 0 DOM imports, all 3 web callers (`reader-progress.ts`, `reader-progress-rail.tsx`, `reader-dual-progress.test.ts`) migrate, and the old web file is deleted.
- [criterion:READ-2] Debounced writes bind to their original Document, passive scroll advances only, jumps preserve `savedProgress`, failed or delayed writes recover, and `Set here` rewinds immediately.
- [criterion:READ-3] Android `ReaderSurface.android.tsx` uses `projectMarkdownToReaderText` with per-render nonced CSP, blocked external navigation, and strict Zod-validated bridge events.
- [criterion:READ-4] Bounded `almetia-media` data URIs and placeholders stay outside canonical UTF-16 offsets with stable aspect-ratio dimensions and reject SVG or oversized bytes.
- [criterion:READ-5] Emoji, ZWJ sequences, inline and block attachments, Find matches, TOC headings, and selections preserve exact UTF-16 offsets and reject stale ranges.
- [criterion:READ-6] Both iOS and Android separate active selection, scroll, media retry, Highlight span taps, and background quiet-chrome taps with 1 action per gesture.
- [criterion:READ-7] iOS `UIFontMetrics` Dynamic Type, rotation, chrome visibility, persisted SQLite preferences with margins (cleared on `wipe()`), and typography reflow lock the visible UTF-16 passage with 0 progress writes, and cross-device passage preservation stays within 2 paragraphs across iPhone SE and iPad Pro.
- [criterion:READ-8] `Open Source` validates HTTP/HTTPS URLs only without mutating archived Snapshots, and cross-Snapshot Highlight re-anchoring returns `unanchored` on equal-score ambiguous ties.
