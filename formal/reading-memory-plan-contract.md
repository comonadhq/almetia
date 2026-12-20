# Which actions change a saved passage?

The model checks three parts of the [proposed journeys](../docs/plans/reading-memory/index.md).
The [Reader brief](../docs/plans/reading-memory/B01.md) and [consent brief](../docs/plans/reading-memory/B02.md) specify future application tests.

- [criterion:PLAN-READ] Archive changes only the queue. Ending practice keeps the passage. Extra Practice never grades a card.
- [criterion:PLAN-SCOPE] A library grant includes unfiled material. A Project grant loses visibility on removal of the last membership.
  No client can read a different Space or use a revoked grant.
- [criterion:PLAN-APPROVAL] An agent proposal changes no content. Only a current, exact owner approval can apply it once.

## Existing tests that depend on the current date

Run `bun test apps/mobile/src/test/mobile-s3-flows.test.tsx tooling/e2e/pilot-m7/index.test.ts`.
The four tests passed with a process clock of `2026-12-18T14:00:00Z`.
One failed at `2026-12-19T14:00:00Z`. Two failed at `2026-12-20T08:01:00Z`.

- The mobile test uses the current time for creation and fixed earlier times for the edit and Project assignment.
  The queue sorts by creation time. The test sees only the create in the first flush.
  Use one test clock. Cover a clock change separately and require the dependent operations to follow their parent exactly once.
- The digest test gives the card a fixed due time of `2026-12-20T08:00:00Z`.
  Daily review uses the current time. Once the card becomes due, Recall takes precedence over Rediscover for the same subject.
  Give the digest and daily review the same test clock. Exercise both sides of the due time and assert one appearance.

These failures predate implementation. A controlled clock helps diagnose them. It does not establish a passing full suite.

## Bounds

One passage starts in Inbox or Later. The model varies curation, enrolment, Space, membership and grant scope.
One accepted grade represents a schedule change. Each request has one target and one possible change of impact.
The model treats expiry as loss of access. It assumes that the app authenticates the owner before approval.

`MarkRead` applies `Archive` to one state. `Remove` applies `EndPractice`. Both functions preserve the other choice.
`Lookup` tests a live grant. `Propose`, `ChangeImpact`, `Unfile`, `Revoke`, `Decline` and `Approve` test different orders of the same actions.

## Verification

Run `astack check spec-drift formal/reading-memory-plan-links.json` and `astack check proof`.
The negative controls change Archive, grade Extra Practice, widen a Project grant and accept a stale request.
The model covers the proposed rules. It cannot establish UI usability, client interoperability, database isolation or implementation correctness.
