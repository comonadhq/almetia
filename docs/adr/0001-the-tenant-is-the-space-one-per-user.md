# 0001. The tenant is the Space, one per user, enforced by RLS

Status: Accepted
Date: 2026-11-29
Supersedes: none
Amends: none
Amended by: 0010, 0011

## Context

Almetia starts as a personal reading and second-brain tool for one owner, with a planned path to multi-user Spaces later. Keying every table on `user_id` directly would force a schema-wide migration to add shared Spaces, while building full membership and role UI on day one adds dead weight and privacy risk. This decision adopts the Space pattern proven in `nech` ADR 0004.

## Decisions

### D1. Every user gets one Space row at sign-up

An insert trigger on `auth.users` creates one `users` row and one `spaces` row with a unique `owner_id` and a random rotatable `inbox_slug`. No membership, invite, or role table exists in v1.

### D2. Every tenant table leads its indexes and RLS policies with `space_id`

Every non-global table carries `space_id uuid not null references spaces(id)` as the leading column in composite indexes and enforces `FORCE ROW LEVEL SECURITY` through `private.space_ids_for_user()`, which returns `setof uuid`. Every query function takes `(db, spaceId, ...)` explicitly, and every API door runs inside a transaction that binds `request.jwt.claims` and sets `SET LOCAL ROLE authenticated`.

## Domain and effects

Terms. Space

```domain
context Platform
agg  Space @ packages/db/src/schema/spaces.ts: SpaceRow
inv  SP1 Space: every tenant row belongs to one Space visible only to authorized callers
cap  Db [env] @ packages/db/src/client.ts: query(read), exec(write)
step resolveSpaceIds : UserId -> Eff<Db.query, never, SpaceId[]>
law  L1 SP1 a second user reads zero rows from another Space   check: prop pgtap-space-isolation
rung R3
```

## Consequences

Every table, query, job payload, and API door uses one tenant identifier (`space_id`). Adding shared Spaces later requires only a membership table and updating the body of `private.space_ids_for_user()`, with zero table rewrites. Every query helper must accept `spaceId` explicitly and every new table must ship with a `pgTAP` cross-Space isolation test.

## Alternatives considered

- Key every table on `user_id` directly. Rejected because introducing shared Spaces later requires migrating every table, index, and policy.
- Build full team membership, invites, and role UI on day one. Rejected because it adds security surface and maintenance cost before any second user exists.
