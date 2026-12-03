# B27 Study Digests, Exposure Isolation, and Milestone M7 Contract

- `[criterion:B27-SQL-1]` `public.digest_deliveries` enforces `FORCE ROW LEVEL SECURITY`, Space-delete cascade, unique `(space_id, digest_date, channel)`, ISO `YYYY-MM-DD` date regex, restrictive entitlement write policies, and `42501` denial for `almetia_agent` and `anon`.
- `[criterion:B27-ISOLATION-1]` Digest selection honors `maxItems` (`3..15`), optional `projectId`, HTML escaping, `4096`-char Telegram cap, and excludes unread `none` Documents. Digest `exposure` events (`surface = 'digest'`) never mutate FSRS `recall_cards` state or API/mobile `rediscover` ordering.
- `[criterion:B27-DELIVERY-1]` `recall.daily_digest` enforces two-phase `digest_deliveries` idempotency with safe retry after `failed` sends, skips lapsed/disabled/empty/null-email Spaces, and keeps `digests.sendTest` isolated from production slots across `/trpc`, `/v1`, and `/mcp`.
- `[criterion:B27-M7-E2E-1]` Portal Settings `DigestPreferencesCard` uses `@almetia/ui` over `/trpc` with 0 raw controls and 0 `/v1` calls, and `bun run test:e2e:pilot-m7` proves all five M7 blocks end-to-end.
