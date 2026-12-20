# 0010. Agent grants scope MCP clients to Projects through an agent role

Status: Accepted
Date: 2026-11-30
Supersedes: none
Amends: 0001 D2, 0005 D1
Amended by: 0015, 0017

## Context

Today each PAT and OAuth token reaches RLS as the owner of the Space, because the database client binds only `sub` and `role`.
Search and related Highlights rely on RLS alone, so a check in TypeScript cannot narrow them.
The spec asks for MCP clients that see only the Projects and operations that the user grants, with expiry, revocation and an audit log.
The design sketch on branch `sketch/almetia-pilot` compared restrictive policies on `authenticated`, security-definer read functions, and a separate role.

## Decisions

### D1. An agent session binds the `almetia_agent` role and a grant claim, and agent policies exist only on granted tables

The grant lives in `agent_grants` and `agent_grant_projects`, with operations, expiry and revocation.
SQL makes sure that the grant is live and that its token and Projects belong to the same Space.
A table with no agent policy stays closed to agents.
Each agent write records one `agent_grant_events` row.
Agents never hard delete, and they add Documents, Notes and Highlights only through a capture into a granted Project.

### D2. A token with no grant keeps whole-Space access, and each MCP OAuth consent creates or updates the grant of its client

PATs that exist before this change keep their access for the desktop companion and the clipper.
An MCP client that uses a PAT with no grant also keeps whole-Space access until the user adds a grant.
Block B19 moves MCP setup on the token screen and in the docs to OAuth or a granted PAT.
An owner JWT session keeps whole-Space access.

### D3. A Project grant shares Highlights, and full source text needs the `source:read` operation

Full source text includes Snapshots and the chunks of Documents.
The grant screen shows a preview of what the agent can read before the user saves it.

### D4. A grant with `recall:write` can submit Recall ratings that carry observed evidence

The API rejects an event with no evidence.
An event that the agent marks unclear waits for the user, and it moves FSRS only after the user accepts it.

## Domain and effects

Terms. Agent Grant, Project, Space, Review Event

None. No code exists yet. Block B19 adds the domain block when its tests declare the controls.
One law says that ids, search, related rows and counts from other Projects return nothing.
The other law says that a grant with a token of another Space fails with 23503.

## Consequences

ADR 0001 D2 changes for agent sessions, which bind `almetia_agent` in place of `authenticated`.
ADR 0005 D1 changes, because each door names an operation and its Project target, and the parity check covers both.
Reads that use the raw client and skip RLS stay outside grants, so each one needs a review.
A hosted test must show that `set local role almetia_agent` works before block B19 ships.
The sketch has no pending state for an unclear agent grade, so block B21 adds it.

## Alternatives considered

- Restrictive policies on `authenticated`. Rejected because a new table with no policy then opens to agents.
- Security-definer read functions that take the grant id. Rejected because each read then needs a second path that skips RLS.
- Revoke all PATs at the change. Rejected because the desktop and the clipper then lose access.
