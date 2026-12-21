# Which actions change a saved passage?

The Reader keeps the reading position and the choice to practise independent.
The [capture checks](capture-receipt-contract.md) follow the same Highlight from a browser to a phone and back.
The [connection checks](library-consent-contract.md) and [renewal checks](agent-renewal-contract.md) cover what an assistant can see and do.
The [passage checks](passage-navigation-contract.md) cover the return to a search result, Project or Note.

- [criterion:PLAN-READ] Archive changes only the queue. Ending practice keeps the passage. Extra Practice never grades a card.
- [criterion:PLAN-SCOPE] A library grant includes unfiled material. A Project grant loses visibility on removal of the last membership.
  No client can read a different Space or use a revoked grant.
- [criterion:PLAN-APPROVAL] An agent proposal changes no content. Only a current, exact owner approval can apply it once.

## Reader behaviour

`resolveReader` uses one Document and one action to choose the fields and expected revision.
A missing revision stops the operation. `applyReader` makes one conditional write.
On conflict, loss of the reply, an invalid response or a server failure, it reads the Document once.

If that read fails, the first error survives. Retry sends the original choice. Only a valid reply supplies Undo.

The server locks the visible Document in its Space. It compares the revision and returns the original queue in one transaction.
A progress reply advances the expected revision only when its previous revision matches. A gap protects the newer choice.
The tests compare results, first errors and call order across regrouped changes and identity steps.

In Chromium, the tests cover focus, selection, layout, saved position, archive, Undo and return to Search, Inbox or Review.
The mounted tests also cover a changed Snapshot, an unavailable refresh, a delayed write and a change of daily plan.
The API test compares Recall Card rows before and after archive through REST, tRPC and MCP.

## Duplicate passages

[criterion:CONFLICT-PAGE] A reader pastes an existing Standalone Highlight with 100 newer passages.
The first list request returns 25 passages and a cursor. The heading shows "Saved passages (25+)".
The reader selects "Edit existing Highlight". The next list request asks for the conflict ID with a limit of one.
The editor shows the original passage without loading intervening pages.

## Fixture clocks

- [criterion:CLOCK-FIXTURE] Use the date of each fixture throughout its test. Restore the clock afterwards. Preserve all assertions.

Run `bun test apps/mobile/src/test/mobile-s3-flows.test.tsx tooling/e2e/pilot-m7/index.test.ts`.
Before the fix, all four tests passed on 18 December. One failed on 19 December and two failed on 20 December.

The mobile test created a Highlight after its fixed edits. The digest card became due during a Rediscover test.
The tests now use their existing dates for creation, edits, token signatures and daily review. All four pass.

The [practice checks](recall-practice-contract.md) include the due time and the batch boundary.
The [offline checks](offline-removal-contract.md) cover changes on devices with clocks in 2024 and 2030.
The [removal checks](removal-contract.md) cover a late grade, a replacement passage and concurrent approvals.

## Bounds

One passage starts in Inbox or Later. The model varies curation, enrolment, Space, membership and grant scope.
One accepted grade represents a schedule change. Each request has one target and one possible change of impact.
The model treats expiry as loss of access. It assumes that the app authenticates the owner before approval.

`MarkRead` applies `Archive` to one state. `Remove` applies `EndPractice`. Both functions preserve the other choice.
`Lookup` tests a live grant. `Propose`, `ChangeImpact`, `Unfile`, `Revoke`, `Decline` and `Approve` test different orders of the same actions.

`Delivery` starts with one archive. The reply can arrive or disappear.
At most two progress or other device changes can precede Undo. A stale Undo leaves the current choice intact.
The model treats a revision as a counter. The application compares actual previous and next revisions, which can skip numbers.

## Verification

Run `astack check spec-drift formal/reading-memory-plan-links.json` for this contract. The current change has its own proof manifest.
CI uses the [astack 0.6.0 release](https://github.com/vahaah/astack/releases/tag/v0.6.0).
The earlier pin accepted a single negative control. The current pin runs each of the six in a separate model copy.

The negative controls change Archive, grade Extra Practice, widen a Project grant and accept a stale request.
Two more allow stale Undo or advance a receipt across another device change.
The model checks the rules above within these bounds. It cannot establish UI usability, client interoperability, database isolation or implementation correctness.

## Acceptance criteria

- [criterion:READ-FOCUS] At 375, 768 and 1440 px, the Reader has one default row. Tab reaches no hidden control.
- [criterion:READ-CONTEXT] A selection across two paragraphs keeps its exact text. Opening and closing details moves prose by at most 1 px.
- [criterion:READ-POSITION] Find, Return and an upward scroll preserve 33% saved. Only Set here can lower it to 25%.
- [criterion:READ-FINISH] Archive from Inbox and Later creates zero cards. Undo restores the original queue and leaves every existing card intact.
- [criterion:READ-RACE] Lose a response, change the queue on a second device and try Undo. The newer state wins.
- [criterion:READ-RETURN] Back restores the last query or review question. A direct link returns to Library.
