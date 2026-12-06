# 0012. Permitted ingestion channels and exposure-only digests

Status: Accepted
Date: 2026-12-02
Supersedes: none
Amends: 0008 D2, 0009 D1
Amended by: 0014

## Context

Milestone M7 adds four asynchronous ingestion channels (RSS/Atom/OPML feeds, enhanced inbound email, linked Telegram forwards, and YouTube links) plus scheduled study digests.
Without strict channel boundaries, feed imports can flood Inbox, email attachments can pull in hosted Storage dependencies, undocumented YouTube caption scraping can violate YouTube Terms of Service, and digest deliveries can distort daily review ordering.

## Decisions

### D1. Feed subscriptions live in `sources` with conditional HTTP polling and bounded backfill

Feed subscriptions use `public.sources` (`kind = 'rss'`) with canonical feed URL in `external_id` and polling state (`etag`, `lastModified`, `lastError`, `lastPolledAt`, `failureCount`, `defaultProjectId`, `initialBackfillLimit`) inside `cursor` JSONB, serialized through Space export and restore (`ExportSourceSchema`).
`sources_space_kind_name_uidx` narrows to `where external_id is null and deleted_at is null` so distinct feeds with identical titles never collide.
Each Space is capped at `100` active feeds under a Space-scoped `pg_advisory_xact_lock`.
Polling reuses the SSRF-guarded HTTP client in `packages/domain-ingestion`, sends `If-None-Match` and `If-Modified-Since`, honors HTTP `304`, skips lapsed Spaces cleanly, and runs every `60` minutes on Trigger.dev (`almetia-db` queue, IDs-only payloads).
Subscribing to one feed backfills at most `10` entries; OPML import creates feed Sources up to the cap and dispatches IDs-only `feeds.poll_source` jobs with `5`-entry backfill caps.
Every imported feed entry writes a `capture_events` row first (`provider = 'rss'`), lands in `reading_status = 'inbox'` and `brain_status = 'none'`, and dispatches `document.cache_url` for validated `http:`/`https:` summary-only links.

### D2. Inbound email supports `+alias` Project routing, optional sender allowlist, and inline attachment extraction

Project email aliases use `<inboxSlug>+<alias>@inbox.almetia.com` where `projects.email_alias` is unique per active Space row (`where email_alias is not null and deleted_at is null`), rotates automatically with `spaces.inbox_slug`, and exports/restores via `ExportProjectSchema`.
Unknown or deleted Project aliases fall back safely to Inbox (`resolved_to_inbox = true` via `complete_capture_event`).
An empty sender allowlist (`spaces.settings.emailAllowlist` defaulted to `[]`) allows all senders for backward compatibility.
When non-empty, the allowlist extracts the RFC 5322 final `<...>` addr-spec (preventing display-name spoofing) before fetching bodies or attachments, matching exact emails or `@domain.tld`; non-matching senders receive HTTP `200` (`ignored: true`) and record a `discarded` Capture Event.
Resend Receiving attachments download via `https:` SSRF-guarded streaming (`10 MB` wire cap, max `5` files) and extract HTML, Markdown, plain text, PDF, and EPUB inline via bounded zero-dep Node `zlib` (`maxOutputLength`, max `20 MB` decompressed, EPUB max `500` entries and `5 MB`/entry rejecting traversal paths, PDF max `500` pages / `10_000` objects).

### D3. Shared Telegram bot deep links and ToS-compliant YouTube metadata plus user-supplied transcripts

Telegram runs one shared Almetia bot linked per Space through a 10-minute single-use `base64url` `/start <token>` deep link in `private.telegram_link_tokens` bound to `private.telegram_links` (unique `bigint` `telegram_chat_id` and `space_id`, closed to `authenticated` direct reads and `almetia_agent`, cascading on Space delete).
`POST /webhooks/telegram` returns `503` when `TELEGRAM_WEBHOOK_SECRET` is unset, compares SHA-256 digests with `timingSafeEqual`, ignores non-private chats (`chat.type !== 'private'`), unlinked chats, and lapsed Spaces with HTTP `200` (`ignored: true`), routes `#project-alias` tags to Projects, captures forwarded URLs as web Documents attached to a `kind = 'telegram'` Source, and captures plain-text forwards as `unverified` Standalone Highlights through `capture_events` (`provider = 'telegram'`).
YouTube canonicalizes `youtu.be`, `m.youtube.com`, `/shorts/`, and `/embed/` links (stripping `si`, `t`, `feature`, `list`, `pp` only on YouTube hosts), fetches title, author, and `https:` thumbnail through pinned `https://www.youtube.com/oembed`, marks `kind = 'video'` Documents `ready` even without a transcript, accepts up to `2 MB` sanitized pasted/uploaded `.vtt`/`.srt`/`.txt` or open-tab clipper transcripts (appending a new Snapshot while preserving Highlight anchors and replacing only Document-level chunks), and never scrapes undocumented `timedtext` endpoints.

### D4. Idempotent email and Telegram digests record `exposure` without altering FSRS or `rediscover` state

Digest preferences live in `spaces.settings.digest` (defaulted for legacy Spaces: `enabled`, `cadence`, `localSendHour` 0..23, `weeklyDay` 0..6, validated IANA `timezone`, `maxItems` 3..15, `projectId`, `channels` for Resend email and optional linked Telegram) and are returned by `space.me` alongside `space.updateSettings`.
Scheduled Trigger.dev runs dispatch IDs-only `recall.daily_digest` jobs per entitled Space, skip when 0 eligible entries or null user email, and enforce two-phase idempotency via `public.digest_deliveries` (`digest_date text` ISO `YYYY-MM-DD`, `status` `'sending' | 'sent' | 'failed'`, `unique (space_id, digest_date, channel)`).
Delivered entries record `mode = 'exposure'` with `surface = 'digest'` using deterministic UUID `client_event_id` values, and both `apps/api/src/services/learning.ts` and `apps/mobile/src/lib/mobile-review.ts` exclude `mode = 'exposure'` from `lastSeenByKey` so digests change zero FSRS scheduling and zero `rediscover` ordering.

## Domain and effects

Terms. Space, Source, Document, Snapshot, Highlight, Standalone Highlight, Project, Project Membership, Capture Event, Learning Enrolment, Review Event, Recall Card

Blocks B23 to B27 own the channel capture, attachment extraction, Telegram linking, YouTube transcript, and digest isolation laws.

## Consequences

- `sources_kind_check`, `SourceKindSchema`, `capture_events_provider_check`, `CAPTURE_PROVIDERS`, and `executeCaptureReplay` expand cleanly for `rss`, `opml`, `telegram`, and `youtube`.
- New tenant tables (`private.telegram_links`, `public.digest_deliveries`) enforce `FORCE ROW LEVEL SECURITY` (or `private` server-only isolation), cascade on `public.spaces` delete, stay closed to `almetia_agent`, and add pgTAP checks.
- Production Telegram bot credentials (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`) and hosted `supabase db push` remain explicit owner gates.

## Alternatives considered

- Separate `feed_subscriptions` table instead of `sources`. Rejected because `sources` already flows through Space export, restore, and `B31` semantic routing.
- Mandatory non-empty email allowlist and Supabase Storage blobs for attachments. Rejected because it breaks active newsletter inboxes and adds Storage provisioning.
- User-supplied BotFather tokens per Space. Rejected because it creates high setup friction and stores per-user bot secrets.
- Scraping undocumented YouTube `timedtext` endpoints. Rejected because automated scraping violates YouTube Terms of Service.
- Keeping `exposure` events inside `lastSeenByKey` in `getDailyReviewPlan`. Rejected because passive digest sends would alter daily `rediscover` selection and violate ADR 0008.
