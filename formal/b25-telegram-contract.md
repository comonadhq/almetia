# B25 Telegram Bot Linking and Forward Capture Contract

This contract defines the acceptance criteria for Milestone M7 block B25/S1.

- [criterion:B25-SQL-1] Given `private.telegram_links`, `private.telegram_link_tokens`, and updated `spaces.test.sql` (`27` `space_id`, `31` Space E B17 rows), Space delete cascades cleanly and direct `authenticated`, `almetia_agent`, and `anon` access fails with SQLSTATE `42501`.
- [criterion:B25-LINK-1] Given `parseTelegramUpdate` and `POST /webhooks/telegram`, unset secrets return `503` and wrong secrets fail `401`. `/start <token>` links once within 10 minutes, rejects foreign already-bound chats, and non-private, unlinked, or lapsed chats return `200` (`ignored: true`).
- [criterion:B25-CAPTURE-1] Given a linked private chat forwarding a URL, plain-text passage, and `#project-alias`, `capture_events` (`provider = 'telegram'`) deduplicates by `update_id`. It writes an `inbox`/`none` Document under a `telegram` Source or an `unverified` Standalone Highlight with Project routing and green `parity:doors`, `doors.test.ts`, and `captures.ts` replay.
- [criterion:B25-UI-1] Given Settings Telegram Bot card on `@almetia/ui` over `/trpc`, mounted tests, `ui-controls.test.ts`, and `react-doctor` pass with 0 raw controls and 0 `/v1` calls.
