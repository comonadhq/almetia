# 0002. Effect stays inside domain and runtime packages

Status: Accepted
Date: 2026-11-29
Supersedes: none
Amends: none

## Context

Almetia combines network-heavy extraction (`defuddle`, Playwright), LLM enrichment via Vercel AI Gateway, hybrid search, and spaced repetition across a Hono API, Trigger.dev workers, Next.js web app, Electron desktop app, and Expo mobile app. Typed error channels, retry policies, failover, and Layer dependency injection simplify domain logic, but leaking `effect` into React, Next.js, or React Native bundles adds bundler weight and cognitive load to UI code. This mirrors the strict boundary proven in `meulyn`.

## Decisions

### D1. Domain and runtime packages use Effect for typed orchestration

`packages/domain-ingestion`, `packages/domain-recall`, `packages/domain-retrieval`, `packages/domain-ai`, and `packages/runtime` compose services with `effect` Layers and typed `Data.TaggedError` failures.

### D2. Client apps never import Effect

`apps/app` (Next.js), `apps/mobile` (Expo), `apps/desktop` renderer code, and `packages/ui` never import `effect`. `apps/api` and `apps/tasks` execute Effect programs at the boundary and return plain typed DTOs over tRPC, REST `/v1`, and MCP `/mcp`.

## Domain and effects

Terms. Document, Highlight, Recall Card

```domain
context Platform
cap  Runtime [env] @ packages/runtime/src/index.ts: run(read)
step runDomainEffect : EffectProgram -> Eff<Runtime.run, DomainError, PlainDto>
law  L1 Runtime client apps import zero effect modules   check: prop boundary-no-effect-in-clients
rung R2
```

## Consequences

Backend services gain composable retries, deterministic test layers, and OpenTelemetry spans, while frontend apps stay lightweight and idiomatic React. A boundary test must block `effect` imports from client packages and apps.

## Alternatives considered

- Use plain TypeScript promises and ad hoc try/catch everywhere. Rejected because AI failover, extraction retries, and dependency injection become inconsistent across workers and doors.
- Use Effect end to end including React clients. Rejected because React Native Metro and Next.js client bundles pay unnecessary complexity for UI state that TanStack Query already handles.
