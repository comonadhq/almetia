# B23 RSS, Atom, and OPML Feeds Contract

This contract defines the acceptance criteria for Milestone M7 block B23/S1.

- [criterion:B23-SQL-1] Given declarative PostgreSQL schema, migration, Drizzle derivation, and pgTAP tests, `sources` supports `kind = 'rss'` with narrowed `sources_space_kind_name_uidx` (`external_id is null`) so equal-name RSS feeds coexist while duplicate URLs fail `23505`, `capture_events` accepts `'rss'`/`'opml'`, `capture_uploads` accepts `'opml'`, and `almetia_agent` stays closed on `sources`.
- [criterion:B23-PARSE-1] Given RSS 2.0, Atom 1.0, OPML 2.0, HTML alternate discovery, and private SSRF fixtures, connectors parse deterministically while `fetchGuardedResource` honors conditional `ETag`/`Last-Modified`/`304` and blocks private targets.
- [criterion:B23-POLL-1] Given unified 3-door `feeds.*` procedures (`owner_only`, `documents:read`/`documents:write`, `projects:write` when `defaultProjectId` is set, `lapsedAccess: "block"` on writes) and Trigger.dev `feeds.poll_source`/`feeds.poll_scheduled`, subscriptions enforce the 100-feed advisory-locked Space cap, 10/5 backfill caps, HTTP `304` dedupe, lapsed-Space skips, `inbox`/`none` landing, optional Project attachment, and `http:`/`https:` validated `document.cache_url` dispatch.
- [criterion:B23-UI-1] Given the Portal `/import` Feeds & OPML panel built on `@almetia/ui` over `/trpc`, mounted tests, `ui-controls.test.ts`, and `react-doctor` pass with 0 raw controls and 0 `/v1` calls.
