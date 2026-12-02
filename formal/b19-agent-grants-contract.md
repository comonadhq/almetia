# B19 Agent Grants Contract

This contract defines the acceptance criteria for Milestone M6 block B19/S1.

- [criterion:B19-SQL-1] Given PostgreSQL role `almetia_agent` and `agent_grants` tables in pgTAP, cross-Space PAT or Project binding fails `23503`, and expiry `> 365` days fails check constraints. Ungranted tables plus writes to `projects` and `learning_enrolments` fail `42501`, and `spaces.test.sql` table counts pass (`21` RLS, `24` `space_id`).
- [criterion:B19-ISOLATION-1] Given an active Agent Grant on Project A only, `almetia_agent` queries return zero Project B rows across IDs, search, related Highlights, Notes, and counts. Without `source:read`, `documents` metadata stays visible while `document_snapshots` and Document `chunks` return zero rows. Adding `source:read` opens both.
- [criterion:B19-AUDIT-1] Given agent writes and door calls, `agent_grant_events` records every write and allowed or denied call even after rollback. Lapsed Spaces block agent writes while keeping `grants.revoke` open, and revocation denies access immediately.
- [criterion:B19-OAUTH-PARITY-1] Given `DoorMeta` `agentPolicy` on every procedure, `bun run parity:doors` passes and `/mcp` hides `owner_only` and ungranted tools with RFC 9728 401 headers. Unscoped PATs keep whole-Space access, and RFC 7591 `/oauth/register`, form-encoded `/oauth/token`, and `GET`/`POST /oauth/authorize` bind grants atomically.
- [criterion:B19-UI-1] Given portal `/settings` Agent Grants management, share preview, audit timeline, revocation, and `/oauth/authorize` consent on `@almetia/ui`, mounted tests and `test:e2e:ui` pass. Runs show 0 raw controls, 0 `/v1` calls, and 0 axe errors.
