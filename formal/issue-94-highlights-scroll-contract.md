# Issue 94 Highlights clamp, AppShell scroll, and Switch thumb contract

- [criterion:I94-CLAMP] Clamped Highlights on `/` apply `line-clamp-3 break-words` to an unpadded inner `<p>` nested inside the padded `<blockquote>`, preventing line 4 text from bleeding into bottom padding, and Highlight `<blockquote>` blocks wrap unbroken tokens cleanly.
- [criterion:I94-SCROLL] `AppShell` keeps native document scroll on `<main>` (`overflow: visible`) with safe-area bottom clearance, pins desktop `<aside>` with `md:sticky md:top-0 md:h-dvh md:overflow-y-auto`, and scrolls mobile `DrawerContent` navigation and account controls inside an inner `min-h-0 flex-1 overflow-y-auto` container.
- [criterion:I94-SWITCH] `Switch` uses `border-0` and `bg-gray-alpha-200`, and `SwitchThumb` sets `ms-0` to override `@ui-sdk/core/web.css`'s `margin-inline-start: auto` on `[data-checked]` so `data-checked:translate-x-4` keeps the thumb strictly inside the track.
