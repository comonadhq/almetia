# Quote of the Day from Daily Review onto Today (#150)

## Criteria

- [criterion:QOTD-1] Daily Review pin click or hotkey `p` pins in place, leaves FSRS schedules unchanged, toggles off when active, and renders on Rediscover, Recall (pre-reveal and post-reveal), and Reflect cards.
- [criterion:QOTD-2] Today renders the pinned `Quote of the Day` card above `DueReviewSection` with text, attribution, valid source link, and Clear button, and omits the section when empty.
- [criterion:QOTD-3] Same-day re-pin replaces atomically (one row per Space, zero `23505` errors), and Clear deletes idempotently (zero rows).
- [criterion:QOTD-4] Next Space local calendar day and mid-day timezone shifts expire stale pins cleanly (`null`) while leaving the Highlight or Evergreen Note intact.
- [criterion:QOTD-5] Highlight or Evergreen Note soft delete clears the active pin cleanly, and Document deletion keeps converted Standalone Highlights pinned.
- [criterion:QOTD-6] Across tRPC, REST `/v1`, and `/mcp`, `today.quote`, `today.pinQuote`, `today.clearQuote`, and `today.summary` expose parity schemas and OpenAPI paths.
- [criterion:QOTD-DB-1] `public.daily_quotes` enforces `FORCE ROW LEVEL SECURITY` (27 forced-RLS tables), composite FKs (`23503`), single-target and Gregorian date checks (`23514`), restrictive lapsed RLS (`42501`), `ON DELETE CASCADE`, and zero `almetia_agent` privileges.
- [criterion:QOTD-TZ-1] `resolveSpaceCalendarDate` and `CalendarDateSchema` resolve `digest.timezone -> timezone -> UTC`, handle invalid timezone fallback and DST transitions, and reject impossible Gregorian dates.
- [criterion:QOTD-CONC-1] Concurrent `pinTodayQuote` and Highlight or Evergreen Note soft delete acquire row locks in target-first order with zero deadlocks and no stale pin.
- [criterion:QOTD-CONC-2] Concurrent same-day `pinTodayQuote` calls serialize cleanly with zero `23505` unique-constraint errors and at most one row per Space.
- [criterion:QOTD-AUTH-1] `todayScopes` reads pinned Evergreen Notes on `today.summary`, `recall:write` gates mutations, lapsed writes fail `402`, cross-Space writes fail `NOT_FOUND`, and `almetia_agent` fails `403`.
- [criterion:QOTD-RACE-1] Double-pressing `p` or clicking while a pin request is in flight issues one write without double-toggling.
- [criterion:QOTD-RACE-2] Daily Review tracks pin state by confirmed subject across Skip/Undo, disables pinning offline, and resets on `onAuthInvalidated`.
- [criterion:QOTD-ERR-1] Failed pin or initial quote-load requests on Daily Review keep confirmed state intact and surface errors without blocking review.
- [criterion:QOTD-ERR-2] Failed Clear requests on Today preserve the card and surface an alert error.
- [criterion:QOTD-A11Y-1] Pin button maintains `aria-pressed`, `aria-keyshortcuts="P"`, WCAG 2.5.3 label parity, and zero serious axe-core violations.
- [criterion:QOTD-A11Y-2] Hotkey `p` yields inside text inputs, textareas, contenteditable elements, and open `[role="option"]` popups.
- [criterion:QOTD-A11Y-3] Clearing `Quote of the Day` moves focus safely to `#today-review-heading` instead of dropping focus to `document.body`.
- [criterion:QOTD-UI-1] `resolveTodayQuoteCard` maps Document, Standalone, and Note hrefs, omits empty attribution, handles unattributed Highlights and empty-body Notes, clamps long passages, resolves `almetia-media:` URLs, and keeps `<= 1px` overflow at `375px`.
