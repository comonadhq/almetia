# B14 Web and mobile offline daily review contract

This contract defines the acceptance criteria for web and mobile offline Rediscover, Recall, and Reflect review sessions, explicit learning enrolment and Project pause controls, read-only iOS widget exposure deep links, and full M4 verification.

- [criterion:B14-WEB-OFFLINE-1] Given `/recall` offline on web, a reader runs Rediscover and Cloze Recall with 1 to 4 ratings. On reconnect, `sync.push` flushes each `clientEventId` once and sign-out clears IndexedDB.
- [criterion:B14-REFLECT-1] Given a Reflect question on web or mobile, a reader cites two Highlights via `@` links and submits. A `reflect` Review Event leaves FSRS unchanged, and an Evergreen Note reconciles two `knowledge_links`.
- [criterion:B14-CONTROLS-1] Given Reader, Highlights, Today, and Project views, a reader toggles `"Enrol in learning"`, flips `learning_paused`, or runs bulk-pause. Enrolment and Project review scope update through `/trpc` only with zero raw controls.
- [criterion:B14-MOBILE-1] Given Expo Recall offline, a reader runs Rediscover, Recall, and Reflect and opens the app from the read-only iOS widget deep link. SQLite shows folded Recall state, `sync.push` drains on reconnect, and the widget deep link records `exposure` only.
- [criterion:B14-E2E-1] Given `bun run test:e2e:pilot-m4` and `bun run test:e2e:ui` at 1440 px and 375 px plus live Simulator, all M4 suites pass. Runs report 0 raw controls, 0 `/v1` calls, and 0 axe errors.

## Shared Review checks

The same Review session also exercises [practice](recall-practice-contract.md) and [Quote of the Day](quote-of-the-day-150-contract.md).

- [criterion:B14-SESSION] Keep skipped cards due when a reader continues or returns from a source. Extra questions leave the schedule unchanged.
- [criterion:B14-DRAFT] Show the source and editable question before enrolment. Cancellation saves nothing. A retry creates one card.
- [criterion:B14-PIN] Show only the confirmed pin for this Space and day. Reject stale replies during refresh, offline recovery and source changes.
- [criterion:B14-FOCUS] Keep pin feedback and keyboard focus on the current action. Never advance the question on a repeated pin command.
