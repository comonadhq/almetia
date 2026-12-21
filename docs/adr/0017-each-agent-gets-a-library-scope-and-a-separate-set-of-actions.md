# 0017. Each agent gets a library scope and a separate set of actions

Status: Accepted
Date: 2026-12-20
Supersedes: none
Amends: 0010 D1, 0010 D2, 0010 D3

## Context

A reader wants a personal assistant to find a passage in Archive and save a new link to Inbox.
The reader may have no Projects. Even a selection of every current Project excludes unfiled content and future Projects.

The original OAuth and Settings forms required a Project. Neither form offered capture or grading.
The database used `private.granted_project_ids` and Project Membership for every content read.
Grant scope must stay explicit when the owner deletes the last shared Project.

## Decisions

### D1. Each client can use selected Projects or the Entire Library

The owner chooses one content scope per client. The Entire Library includes current and future live material in one Space, including unfiled content.
Existing grants stay in Project mode. An empty list never selects the Entire Library.

### D2. A separate choice determines the actions on that content

Read only starts with search and citations. Full access adds source text, capture, edits, Project assignment, archive and observed grades.
Custom exposes individual actions. The preview shows the effective rights after the intersection with client and credential limits.

### D3. A destructive request needs a separate owner decision

Only the owner in Almetia can approve a deletion or an end to learning.
A connected app can propose one change with `agent_requests_propose`. It needs read access and the corresponding write or archive action.
The app can repeat its operation ID and action to obtain the decision. It cannot see the dependency counts or approve the change.
Account administration, credential management, grant changes and permanent erasure stay with the owner.

## Domain and effects

Terms. Space, Agent Grant, Agent Request, Entire Library, Project, Project Membership, Document, Highlight, Standalone Highlight, Evergreen Note, Capture Event, Recall Card

```domain
context Platform
agg AgentGrant @ packages/schemas/src/grants.ts: GrantFacts
inv G1 AgentGrant: loss of a Project never expands access
inv G2 AgentGrant: the client and credential limit the actions and source text
step decideConsent : GrantFacts -> GrantDecision
law L1 G1 revoked and expired credentials cannot read   check: tla LibraryConsent.VisibleScope
law L2 G2 a narrower credential cannot add an operation   check: prop consent-parity
rung R4
```

## Consequences

Use `almetia_agent` for both scopes. Check a live grant, operation, Space and target on every call under forced row security.
Include unfiled records directly in library mode. Never expand a Project grant when membership disappears.
Keep each Project filter inside the permitted set. Scope direct reads, related results, counts, snippets, rankings and citations alike.

Derive the picker, preview, discovery, instructions, prompts and calls from the same capability definitions.
Full text requires `source:read` and the applicable read operation. Never label a partial selection as full access.
When the client omits its requested actions, limit the choice to Read only.
Show both the requesting app and the destination host. Explain future access, expiry and the exact changes before consent.

For a library grant with capture permission, accept a link into Inbox or an unfiled Standalone Highlight or Evergreen Note.
Check any explicit destination. Project grants require an authorised destination.
Use one Capture Event per key. Recheck the grant before the worker writes content.
A withdrawn grant cancels pending work. Never redirect refused writes into Inbox.

Use an independent consent and expiry for each client. Replace a client's grant and invalidate its former authorisations atomically.
A failed change preserves the previous consent. Revocation blocks the next request, including a renewal.
Keep the audit history. Preserve existing desktop and extension uses of personal tokens.
Apply the restrictions on destructive actions to every MCP connection, including one with an unbound personal token.
Do not expose approval over MCP. Require an interactive owner session inside Almetia.

Grant archive separately from general triage. Exclude discard, curation and changes to deletion fields from the archive action.
Do not expose a private duplicate or attach it to a shared Project during capture.

Show the requesting client, target, action, affected records and expiry in the approval view.
Bind each request to the grant, target version and exact impact. Duplicates return the same decision.
On approval, recheck the owner, grant, target, impact and expiry in the transaction that applies the change.
Reject a stale or broader request. Decline, expiry, revocation and replay cause zero further content changes.
The client sees a pending result until resolution. Audit the proposal and its outcome without copying passage text.

## Release order

The production preflight checks all migration versions before deploying workers, the API and the portal.
Use a maintenance window for agent traffic. An old API omits the OAuth token ID from database claims.

1. Apply the expansion and validation migrations. Existing grants keep their Project restrictions.
2. Pause agent requests, consent and capture submissions. Let the old workers finish pending OAuth captures.
3. Stop old workers before the policy change. The last migration checks for unfinished OAuth captures without a token ID.
4. If that check fails, finish the pending jobs with the old deployment. Keep new submissions paused.
5. Apply the policy migration. Keep agent traffic paused through the worker and API deployments.
6. Check both scopes with a disposable client. Enable the portal and reopen agent traffic after the checks pass.

Never assign a token to an old event by client name. A failed legacy event needs a new authorised submission.
For rollback, pause agent traffic and disable library grants first. Keep credential bindings and audit history.
Restore compatible policies and readers together. Keep traffic paused until Project grants pass the isolation checks.

## Alternatives considered

- Select all Projects. This misses unfiled and future material and exceeds the selection limit in larger libraries.
- Treat an empty Project list as global. Deleting the last shared Project would expand access.
- Give each assistant an unrestricted personal token. This loses the explicit consent and audit controls of an Agent Grant.
- Let a connected app delete directly. A mistaken instruction could remove several years of saved passages.
