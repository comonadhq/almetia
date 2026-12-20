# What a connection can see and change

The reader chooses which content and actions an assistant can use.
[ADR 0017](../docs/adr/0017-each-agent-gets-a-library-scope-and-a-separate-set-of-actions.md) sets the boundaries.

## Read a passage

The owner can start with no Projects. Entire library follows new saves in one Space.
Selected Projects follows current membership. Removing the last Project closes access.
An explicit Highlight membership can survive conversion of the parent Document. Inherited access ends when the parent disappears.

An app needs the relevant read permission and source access to see full text.
The grant, the credential and the actions the app requests limit the effective rights.
The database examines the grant and the credential on each read.
The SDK tests compare results from two clients and two Spaces.

## Save and archive

A library connection can save a link to Inbox or leave a passage or Note unfiled.
A Project connection must name a permitted destination. A failed save cannot fall back to Inbox.
The worker locks the live grant and the submitting credential before it writes.
A revoked token stops its queued save even if the client has a second token.
The worker checks expiry after it acquires the locks and before it commits content.
If access ends during a fetch, the original URL remains. The worker discards the fetched text and marks the fetch as failed.

Archive changes only the reading queue. A client cannot use that command to discard a Document or change its Brain State.
The MCP registry excludes deletion, approval and changes to consent. The owner handles those actions in Almetia.

## Change access

A preview covers the chosen rights and the identities and revisions of visible items.
A membership change can replace two items without changing the count or total revision. That change requires a new preview.
Before replacement, the server examines the previous grant and the live credential. A failure leaves the original consent intact.
The client cannot reuse an old approval to restore wider access.
Settings keeps one row per connection and shows calls from its previous grants.
The OAuth transaction writes the grant and code together. Losing the response cannot create a second code for the same request.

## Bounds and verification

Run `astack check spec-drift formal/library-consent-links.json` and `astack check proof`.

[criterion:DESKTOP-SYNC] The desktop test pulls two Documents and two Highlights after import, then four of each after review.
Before each pull, the test records the PostgreSQL snapshot's `xmax` and waits for `xmin` to reach it.
An older writer can delay visibility. Later writes cannot move the target. The test sends each pull once.

[criterion:READ-POSITION] The Reader restores the saved passage when the viewport changes from desktop to phone.
The browser test checks the current and saved percentages before it simulates a scroll and a failed progress save.

[criterion:GRANT-DB-SETUP] Each database shard uses the pinned Supabase CLI to fetch its slim images.
The workflow makes no separate Docker pulls. Keep the isolated ports, all migrations and the 140-second job limit.

[criterion:GRANT-UNIT-CI] Two unit test shards share the selected files, including the grant and consent tests.
Each shard has 80 seconds for setup and tests. The required `test-unit` job compares both reports with the selection.
Missing or duplicate files fail verification. A shard that exceeds its limit fails the budget check.
GitHub measures the job duration. The consent model excludes runner timing.

The model separates reading, queued work and replacement. Each case varies the Space and membership of one target.
The model uses one active connection. A separate flag represents an unaffected second connection.
Credential expiry and revocation can occur between submission and commit. A replacement can commit once or roll back.

The fault tests widen a Project grant, expose source text, change curation during archive and ignore revocation before a save.
They also interrupt rollback, allow a stale preview and retain the former credential after replacement.
The model does not simulate PostgreSQL locks, the browser or OAuth redirects. The integration tests exercise these boundaries.

B03 covers setup and renewal with external clients. B06 covers Agent Requests and exact approval of destructive changes.

## Acceptance criteria

- [criterion:CAPTURE-1] Match a private URL and a private passage from a Project client. Return no private ID, title, link or membership.
  In `mcp-client.test.ts`, repeat with the library client. Preserve the existing ID and position. Revoke before replay and create nothing.
- [criterion:CONVERT-1] Convert two passages. Give one direct Project membership. In `grants.test.ts`, the Project client can still read only that passage.
  The library client can read both. Repeat for citations. B06 covers pending requests.
- [criterion:AUTHORITY-1] In `doors.test.ts`, test an OAuth client, a bound token and an unbound token through MCP.
  A valid archive permission cannot authorise discard, curation, deletion or resolution of a request.
- [criterion:GRANT-SCOPE] With zero Projects, grant library access and find an unfiled passage. Add a Project later. Find its passage too.
- [criterion:GRANT-SELECT] Accept 1 and 50 selected Projects. Reject 0 and 51. Remove the last membership and return zero records.
- [criterion:GRANT-MASK] Compare both clients across two Spaces. Hide source terms, counts and links until the matching rights exist.
- [criterion:GRANT-CAPTURE] Save a link and a passage without a Project. Reject the same unfiled writes under Project consent.
- [criterion:GRANT-CHANGE] Replace or revoke one grant. Reject stale credentials, stale previews and queued work. Keep the second client active.
- [criterion:GRANT-OWNER] Reject destructive calls and approval from every MCP client. Allow archive alone. Deny discard.
- [criterion:GRANT-ROLLBACK] Fail replacement between invalidation and insert. The first grant still works. Rolling back never broadens access.
