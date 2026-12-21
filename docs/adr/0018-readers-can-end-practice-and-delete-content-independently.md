# 0018. Readers can end practice and delete content independently

Status: Accepted
Date: 2026-12-20
Supersedes: none
Amends: 0007 D2, 0008 D1, 0016 D3

## Context

A reader can finish a Document, keep its best sentence and stop practising an old question.
`setLearningEnrolment` currently supports active and paused. A pause preserves the schedule.
`deleteDocumentConvertingHighlights` keeps each passage and its cards. The mobile delete operation rejects a Standalone Highlight.
Using any one of those actions for all three intentions gives the reader the wrong result.

## Decisions

### D1. Ending practice retires a subject's cards and preserves the source

Remove from memory ends the Learning Enrolment for one Highlight or Evergreen Note and retires all its cards.
A later opt-in starts fresh with a new enrolment ID. Previous Review Events remain immutable and cannot update a new card.

### D2. Deleting a Document preserves Highlights unless the owner confirms their removal

Keep the existing conversion for ordinary deletion. For the additional choice, the owner confirms the exact set of dependent Highlights and their cards.
Apply the entire confirmed change in one transaction. Keep unrelated text and independent Notes.

### D3. A reader can delete an attributed passage in its own right

A Standalone Highlight supports deletion whether it began without a Document or came from a conversion.
An old operation against the parent must never delete a passage that has since changed origin.

## Domain and effects

Terms. Document, Snapshot, Highlight, Standalone Highlight, Evergreen Note, Learning Enrolment, Recall Card, Review Event, Quote of the Day, Extra Practice, Agent Request

```domain
context Platform
agg AgentRequest @ packages/schemas/src/removal.ts: RemovalFacts
inv R1 AgentRequest: ending practice preserves the source and a new enrolment ignores old operations
inv R2 AgentRequest: deletion affects exactly the confirmed identities and versions
inv R3 AgentRequest: only the interactive owner can apply a current proposal once
cap RemovalStore [network] @ apps/api/src/services/removal.ts: lock(read), commit(write)
step inspectRemoval : RemovalCommand -> Eff<RemovalStore.lock, Forbidden | Missing | Conflict, RemovalFacts>
step decideRemoval : RemovalFacts -> RemovalDecision
step applyRemoval : RemovalDecision -> Eff<RemovalStore.commit, Conflict | Unavailable, RemovalReceipt>
flow remove = inspectRemoval >=> decideRemoval >=> applyRemoval
law L1 R1 late Resume and grade cannot restore a retired card   check: prop retired-learning
law L2 R2 a change of identity at the same count blocks deletion   check: prop exact-impact
law L3 R3 one decision commits at most once   check: tla Removal.OwnerOnce
law L4 RemovalStore rollback and lost replies preserve the first result and effect order   check: prop removal-replay
rung R4
```

## Consequences

"Skip" affects this session. "Pause" keeps the schedule. "Resume" restores it.
"Remove from memory" removes the subject from every practice list, including extra questions and agent quizzes.
Keep the passage, its attribution, notes, Project links and permitted search results. Explain that connected apps can still find the text.
An explicit daily pin is independent of practice. Deleting its source subject clears the pin.

Capture, curation and Project changes create no Learning Enrolment. Archiving can release a previously chosen passage from the unread restriction.
Only accepted Recall grades change FSRS. Extra Practice, passive views and cancelled drafts never change a due date.
Reject late grades and pending decisions against retired cards. A Project pause must still respect a second active Project.

Show the counts of passages and cards before deletion. Include surviving practice in the preview for the default conversion.
Keep the Highlight ID, attribution, notes and valid dependencies on conversion. Recompute access from surviving memberships.
When the owner includes Highlights, remove them from live search, practice, Projects, links and daily pins with the Document.
Preserve independent Notes. Render a removed source as unavailable. Never merge unrelated passages because their words match.

For offline work, bind each action to its Space, subject, origin, revision and stable operation ID.
Resolve pending creates before dependent edits. Protect deduplicated captures. Replaying a completed request returns its first result.
A changed target requires a fresh preview. A cancelled or failed transaction leaves content intact.
Use the same owner commands for approved Agent Requests. A client cannot clear an enrolment by another operation.

Require a matching enrolment ID to pause or resume after retirement. End invalidates pending grades and offline Resume operations for the previous choice.
Exclude retired subjects from practice suggestions, digests about due work and agent quizzes.
Keep a saved passage available for reading and search unless the owner deletes it.

## Rollout

Apply `20261221000000_removal_requests.sql` before the API, then deploy the web app.
The migration adds a table and functions. It leaves existing cards and enrolments intact.
An owner preview lasts 15 minutes. A proposal lasts at most 24 hours and cannot outlive its grant or credential.
Store the counts and a digest of the exact dependencies. Store no passage text in the receipt.
Use one transaction for the content, decision and audit record.

For rollback, stop new proposals first. Restore the earlier portal and API together.
Keep the table and pending rows. The earlier API has no approval command.
After an upgrade, check the original expiry, credential, access and impact again. Never apply pending requests automatically.
For mobile sync, apply the three `offline_removal` migrations in order before deployment.
The first adds the new check on `sync_ops` without scanning existing rows.
The second validates the check. The third swaps the constraints under a short lock.
Check that the original constraint name now permits `removal.confirm`. Then deploy the API. Enable mobile writes last.

The phone sends the confirmed revisions or a live preview with its original expiry.
The owner transaction compares the current dependencies, including pins and pending grades that the phone cannot see.
On a conflict, the phone restores the original selection and offers a new preview with the default choice to keep passages.
An unchanged retry uses the original operation ID. A new confirmation uses a new ID.
A legacy delete without an origin still cannot delete a Standalone Highlight.

For rollback, stop new mobile writes first. Leave the expanded constraint and stored receipts in place.
Keep unsent changes on each phone. Restore the compatible API before those phones resume sync.

## Alternatives considered

- Pause forever. The next opt-in would revive the unwanted schedule.
- Delete the Highlight to stop review. The reader would lose exact wording, notes and attribution.
- Delete every dependent row automatically. A reader could lose irreplaceable passages without seeing the impact.
- Match by text on an offline retry. The same words can occur in multiple independent works.
