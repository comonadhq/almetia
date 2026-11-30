# 0005. Every capability ships across tRPC, REST, and MCP from one registry and dispatches IDs-only jobs

Status: Accepted
Date: 2026-11-29
Supersedes: none
Amends: none
Amended by: 0010

## Context

Almetia serves Web, Electron, Expo, REST clients, and MCP agents from one Hono backend (`apps/api`) and executes async caching and AI enrichment on Trigger.dev v4 Cloud (`apps/tasks`). Writing separate handlers per surface creates auth and contract drift, while sending document bodies or credentials in Trigger.dev cloud payloads exposes user reading content to third-party run logs. This follows the all-doors registry proven in `cadae` and the IDs-only Trigger.dev contract proven in `nech`.

## Decisions

### D1. One annotated tRPC registry projects onto REST `/v1` and stateless Streamable HTTP `/mcp`

Every capability is authored once as a tRPC procedure with `.meta({ rest, mcp, scope })` unless listed as portal-only with an explicit reason. `apps/api` generates OpenAPI 3.1 and scope-filtered MCP tools directly from this registry and guards parity with `bun run parity:doors`.

### D2. Trigger.dev v4 task payloads carry IDs only under a shared `db` concurrency queue

`packages/jobs` defines Zod v4 schemas containing only `spaceId` and entity IDs. Secrets and encrypted tokens stay on the Hono API behind internal procedures, and every DB-touching Trigger.dev task shares one named `db` concurrency queue.

## Domain and effects

Terms. Space, Document

```domain
context Platform
cap  Auth [network] @ apps/api/src/auth/jwks.ts: verifyJwt(read)
cap  Jobs [network] @ packages/jobs/src/dispatch.ts: trigger(write)
step dispatchJob : JobPayload -> Eff<Jobs.trigger, JobError, RunId>
law  L1 Auth every registered procedure exposes matching auth rules across tRPC, REST, and MCP   check: prop parity-doors
law  L2 Jobs every Trigger payload schema rejects body or secret fields   check: prop trigger-ids-only
rung R3
```

## Consequences

Adding a new reading, recall, or second-brain capability updates Web, Desktop, Mobile, REST, and MCP together with one test suite. Trigger.dev run logs hold zero personal content or secrets. Every new procedure must declare `.meta` fields or a documented portal-only carve-out.

## Alternatives considered

- Maintain separate tRPC, REST, and MCP routers by hand. Rejected because schema drift and inconsistent scope enforcement appear quickly across surfaces.
- Pass full article HTML and API tokens in Trigger.dev payloads. Rejected because third-party job telemetry would store private reading data and secrets.
