---
plan: reading-memory
tier: programme
status: active
home: repo
tracker: none
delegate: off
checkpoints: report
owner-gates: [production merge, hosted migration, money, legal, accounts, secrets, client messages, destructive resets]
execute: none
reviewed: 2026-12-20
terms: [Space, Document, Snapshot, Highlight, Standalone Highlight, Evergreen Note, Project, Project Membership, Triage State, Brain State, Capture Event, Learning Enrolment, Recall Card, Review Event, Extra Practice, Agent Grant, Agent Request, Entire Library, Quote of the Day]
---

# Readers choose what to keep, practise and share

A reader finishes a Document. One sentence is worth remembering. Every journey below follows that sentence.
Start with the [web Reader](B01.md). The [connection brief](B02.md) follows.

## Context

- The Reader opens an inspector 320 px wide beside the navigation. At 375 px the expanded controls take approximately 165 px.
- Search sends a Highlight to an edit form. Citations need the original passage.
- The Reader reports a card count after promotion. The copy implies automatic practice. Promotion creates zero cards.
- Web Review offers a session skip. The mobile switch pauses a subject. Neither action ends learning.
- Mobile hides Delete on a Standalone Highlight. Its sync operation rejects a Highlight without a Document.
- OAuth requires 1 to 50 Projects. The consent form omits capture and grade permissions. A client cannot select unfiled material.
- Access tokens expire after 24 hours, even on longer grants.

## Goal

Goal. Readers find saved passages, practise what they choose and control what each assistant can access.
Decision. Can a reader predict what stays in Archive, what appears in Review and what each connected app can see or change?
Done when. All 6 journeys below pass on their target surfaces, including cancellation, retry and access loss, with zero unintended enrolments.

## Scope

- In. Today, Inbox, Later, Archive, Library, Feeds, Reader, search, Highlights, Notes, Projects, Review, import, settings and connected apps.
- In. Web first, then shared actions across mobile, the extension, the desktop companion and existing capture channels.
- In. The tRPC registry, REST `/v1`, stateless `/mcp`, OAuth, sync, permissions and the public setup guides.
- Out. New import providers, a replacement for FSRS, shared accounts and a visual change to the marketing site.
- Out. Production changes, real client connections and live user data during this planning work.

### 1. Save once and find it again

Use Today, Library and Review as the main destinations. Give Save and Search a stable place across them.
Library opens Inbox, Later, Archive, Highlights, Notes or a Project without a second navigation rail.
Keep Feeds and import near Save. Put connected apps under Settings. Preserve existing links and shortcuts.

A commuter sends a link from Share. Inbox shows the title or a pending copy and one action to open it.
A duplicate opens the existing Document at its saved position. A failed copy keeps the original URL and offers Retry.

Paste a quotation without a URL. Store the exact words as a Standalone Highlight with optional attribution. Label unknown sources honestly.
Show the saved passage immediately. Offer Add note, Memorise and Open source when available.

Clipper, feeds, imports and agent captures show the same destination and distinguish pending, complete and failed work.
A repeat with the same key returns the same Capture Event. A changed payload with that key fails before a second write.

### 2. Read and finish

Today offers Resume and the due count. Unread links go to Inbox. Library finds all accessible material, with Later and Archive filters.
A single search opens the same destination from the command menu, results, a Project and a citation.

Back returns to the original query, filters, selected row and scroll position. Direct links have a safe return route.
Use one centred column, adjustable type and a thin progress line. Put Find, appearance, details and occasional actions within reach.

At 25% with a saved place of 33%, offer "Return to 33%" once. Put "Set here" in position details.
Keep the sentence in place when details open or close. Keep text selection and draft notes intact.

"Mark as read" shows "Moved to Archive" with Undo. It always preserves Brain State.
Offer Keep and its inverse under More. Both actions leave the card count unchanged. Explain when an earlier learning choice becomes eligible.

### 3. Turn one passage into a useful question

Select text to highlight, annotate or memorise. Each path keeps one passage with its original context.
A Standalone Highlight opens its attribution. A linked passage opens the exact words. A missing anchor shows the saved text with a source warning.

Offer an editable question or a missing phrase. A draft shows the source and answer. A failed suggestion still permits manual entry.
Preview and cancel leave the schedule unchanged. Keep an existing Highlight when the reader cancels.

[criterion:DRAFT-1] Fail after card insertion. Roll back all new learning writes. Lose a successful reply and retry.
Expect one Highlight, one enrolment and one card in `learning.test.ts`.

For an unread Document with Brain State `none`, explain why daily review waits. Archiving releases only eligible selections.

Keep the existing option to revisit material without a graded card. Note links and Project assignments never start practice.

### 4. Review, continue or stop

Open on one question with progress and a source link. Put filters and shortcuts under session options.
Reveal the answer before offering Again, Hard, Good or Easy. Return from the passage to the same question.
FSRS changes only on an accepted Recall grade. Reading, Rediscover, Reflect, Skip and Extra Practice leave it unchanged.

With 11 due and a 10-card batch, show "1 more due" after ten distinct completions. Keep the Today count consistent.

[criterion:REVIEW-1] Grade nine and skip one in the same batch. Show one unseen and one skipped. Today still shows two due.

When none remain, offer Done or "Practise five more". Select up to five distinct eligible cards. Explain a smaller set.

Rank weak cards by recent misses, then due time and stable ID. Offer a Project or topic filter. Exclude retired and paused subjects.

Skip moves past one card for this session. Pause preserves the schedule. Resume restores it.
Remove from memory ends learning for the whole subject. Explain that the passage stays searchable by permitted apps.

Show the affected card count first. A new opt-in starts fresh. Keep paused subjects under Review so readers can resume them.
[criterion:END-1] Start again. Replay an old Resume and a pending grade. Neither can change the new card or its date.

### 5. Remove exactly what you mean

Offer the same actions in Reader, lists, search and Review. Name the target and the consequence before confirmation.
Deleting a Document alone keeps its passages, attribution, notes and learning. Explain which surviving passages can still appear in Review.

For deletion with passages, preview the count and commit the requested changes together. Preserve independent Notes and unrelated matching quotations.

Deleting a Highlight removes its cards, enrolment, search entries, links, Project Membership and daily pin from live views.
Deleting an Evergreen Note ends its own practice. Preserve the passages it cites.
A stale offline action cannot restore deleted text. Keep history separate from visible content. Never promise physical erasure through a library action.

### 6. Connect a personal assistant

Choose "Entire library" or "Selected Projects", then "Read only", "Full access" or "Custom".
Show the client name, destination, content scope, allowed actions, expiry and a preview before approval.
A library connection covers current and future unfiled content, Inbox, Archive and Projects in one Space. A Project connection stays narrow.

Connect to an empty library. With capture rights, save a link and Standalone Highlight without a Project. Find both by citation.
Return the actual capture state and stable ID. A Project connection requires a permitted destination. Never fall back to private Inbox for it.

Start discovery with permitted tools. Search returns concise matches, stable citations and links back to the passage. Respect separate source access.
A tutor asks one question at a time. It records an observed answer once. Unclear grades wait for the reader in Review.

For deletion or an end to practice, the client can only send an Agent Request.
Almetia shows the client, action, target, counts and expiry. Approve or decline each request in the app.
If the grant expires or the impact changes, apply nothing. Never expose an approval tool to agents.

B06 covers the following approval test.
[criterion:REQUEST-1] Propose deletion of a Document with two passages. Add a third before approval. Apply nothing.
Reissue with the correct impact. Two concurrent approvals commit once. Decline, expiry and revocation make no content change.

Settings shows each connection, its current scope, recent actions and expiry. Narrow or revoke one connection while the other keeps working.
Test zero Projects, an unfiled Standalone Highlight, a new Project, deleted content, two clients, two Spaces and a revoked request in flight.

### Interaction rules

- Give each screen one primary task. Group less frequent actions under More. Keep destructive actions separate.
- Use the existing Geist tokens and controls. Use colour with text or an icon. Keep body text still during panel and menu transitions.
- Start with 120 ms for feedback and 180 ms for sheets. Interrupt on new input. Reduced motion removes movement and delay.
- Keep visible focus, labelled controls and keyboard shortcuts. Escape or Back closes one layer and returns focus. Announce outcomes once.
- Test 375 px, 768 px and 1440 px, light and dark themes, enlarged type, keyboard, touch, offline state and a failed write.
- Walk each journey with a fresh library and a populated one. Record the first wrong turn, missed action, lost position or unexpected change.

## Lanes

- web. Surface. Files. apps/app/, packages/ui/, apps/extension/, apps/desktop/, apps/docs/.
- platform. Platform. Files. packages/schemas/, packages/db/, packages/supabase/, apps/api/, apps/tasks/.
- recall. Recall and Brain. Files. packages/domain-recall/, packages/domain-retrieval/.
- mobile. Surface and Brain. Files. apps/mobile/, packages/sqlite-sync/.

## Decisions

| # | Kind | Decision | Rejected | Door | Settled | Record |
|---|---|---|---|---|---|---|
| D1 | goal | Start with a complete web reading journey. Cover capture, memory, agents and devices in one programme. | A web-only plan | two-way | user R1 | plan |
| D2 | decision | Centre the text. Hide both sidebars in Reader. Use a slim bar and on-demand details. Preserve one-click return and reduced motion. | Persistent navigation and inspector | two-way | user R1 | plan |
| D3 | rule | Mark as read moves a Document to Archive. It preserves curation, Projects, position and existing learning choices. | Automatic promotion or deletion | two-way | user R1 | ADR 0004 D1 |
| D4 | rule | Memorise uses a chosen Highlight, Standalone Highlight or Evergreen Note. Show the question and answer before scheduling. | Automatic questions for a whole Document | two-way | user R1 | plan |
| D5 | rule | Remove from memory ends practice for a subject and retires its cards. Text, attribution and permitted search remain. | An indefinite pause or a change to sharing | one-way | user R1 | ADR 0018 D1 |
| D6 | rule | Delete a Document keeps attributed Highlights by default. Offer a separately confirmed option to delete its Highlights too. | Silent loss or compulsory individual deletion | one-way | user R1 | ADR 0018 D2 |
| D7 | decision | Offer up to five extra questions on weak material or a topic. Preserve due dates. | Treating extra practice as scheduled grades | two-way | user R1 | ADR 0008 D2 |
| D8 | decision | Start Project access with search and citations. Make capture, full text and grading independent choices. | Automatic write access | two-way | user R1 | plan |
| D9 | decision | Let each client connect to the Entire Library or selected Projects. Support personal Claude and ChatGPT connections without Project setup. | Requiring Project membership for every record | one-way | user R1 | ADR 0017 D1 |
| D10 | rule | Full access allows reading, source text, capture, edits, Project assignment, archive and observed grades. Each deletion or end to practice needs an Agent Request and owner approval in Almetia. | Direct deletion or no request path | one-way | user R2 | ADR 0017 D3 |
| D11 | decision | Keep the scope separate from Read only, Full access and Custom. Preview current rights, future additions, expiry and revocation per client. | A fixed role per client | two-way | user R3 | ADR 0017 D2 |
| D12 | rule | Only an interactive owner can resolve a request. Recheck the live grant, target version and dependencies. Reject changes to the approved impact. | Approval via a token or an agent tool | two-way | evidence | ADR 0017 D3 |

## Milestones

### M1 Read without sidebars and finish in Archive

State. now
Demo. A reader highlights a sentence, returns to the saved position and reopens the archived Document with zero new cards.
Proof. `bun run test:e2e:ui tooling/e2e/ui-smoke-web-reader.spec.ts`
Depends on. None.
Blocks.
- B01 Read and finish on the web. Lane. web. Brief. B01.md.

### M2 Connect an entire library or selected Projects

State. next
Demo. Connect two clients with different access, save an unfiled Standalone Highlight, open a cited result and revoke one client.
Proof. `bun test tooling/e2e/pilot-m6/mcp-client.test.ts`
Depends on. M1.
Blocks.
- B02 Choose and enforce content scope for each client. Lane. platform. Depends on. B01. Brief. B02.md.
- B03 Complete capture, citations, graded practice, renewal and client setup. Lane. platform. Depends on. B02. Brief. stub.

### M3 Capture and review without losing control of saved material

State. later
Demo. Save two passages, practise one, end its learning, delete the source and find only the retained text.
Depends on. M2.
Blocks.
- B04 Link capture, search, Projects and Notes to a passage. Lane. web. Depends on. B03. Brief. stub.
- B05 Preview cards and separate due work from Extra Practice. Lane. recall. Depends on. B04. Brief. stub.
- B06 End learning or delete selected content, including through approved Agent Requests. Lane. platform. Depends on. B05. Brief. stub.

### M4 Complete the same tasks on every device

State. later
Demo. Clip a passage, read on mobile, change learning offline and verify the result on web and through the permitted agent.
Depends on. M3.
Blocks.
- B07 Apply the same commands and conflict rules to offline sync and mobile. Lane. mobile. Depends on. B06. Brief. stub.
- B08 Verify capture channels, desktop, keyboard, motion and accessible recovery. Lane. web. Depends on. B07. Brief. stub.

## Not yet specified

- Measure long-library search and preview latency with the new access modes before any index changes.
- Compare client support for connection renewal and citations with the actual clients before the setup guides go live.
- Watch readers choose between Skip, Pause and Remove from memory before the final copy review.

## Premises

The [model and test notes](../../../formal/reading-memory-plan-contract.md) cover the proposed decisions, the Reader tests and two clock fixes.
B05 must test Recall at the due time. B07 must test offline edits when device clocks disagree.

- A clean Reader still needs visible controls. Reject a layout if readers must scroll up to leave or finish.
- A direct library grant reaches unfiled material. An unfiled Highlight missing from permitted search disproves this claim.
- One approved request changes one target. A replay or a changed dependency that alters more records fails the release.

## Unresolved questions

None.
