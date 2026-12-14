# Mobile Quote of the Day from Daily Review onto Today (#150)

## Criteria

- [criterion:MQOTD-1] Mobile Daily Review pin toggle pins and unpins Highlights and Evergreen Notes via `/v1/today/quote` across Rediscover, Recall (pre-reveal and post-reveal), and Reflect with zero FSRS writes.
- [criterion:MQOTD-2] Mobile Today renders `MobileQuoteOfTheDayCard` above Daily Review with passage or note text, deduplicated attribution, typed Expo Router source links (`/document/<id>`, `/highlights`, `/notes/<id>`), and Clear control, and omits the card when empty or signed out.
- [criterion:MQOTD-3] Mobile Quote of the Day controller locks double-tap writes, orders reads and writes by server `observedAt`, reconciles buffered reads after writes, and reloads on conditional Clear `{ cleared: false }` mismatch.
- [criterion:MQOTD-4] Space midnight expiry clears stale pins locally while honoring fast-device clock-skew rechecks, and failed, offline, or lapsed (`402`) requests keep confirmed state intact with clear error feedback.
- [criterion:MQOTD-5] Mobile auth invalidation, sign-out, and Space switch clear Quote of the Day state immediately and discard in-flight responses so Space A never leaks to User B.
- [criterion:MQOTD-6] Mobile Quote of the Day UI uses Geist theme tokens exclusively with zero raw hex values and passes React Doctor, oxlint, typecheck, and EAS config checks.
