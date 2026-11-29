# AGENTS.md

Read [CONTEXT.md](./CONTEXT.md), [docs/adr/README.md](./docs/adr/README.md), and the active plan under `docs/plans/` before changing code.

## Commands

```bash
bun install
bun run lint
bun run typecheck
bun run test
bun run supabase:start
bun run supabase:reset
```

## Hard rules

- Tenant isolation uses `spaces` and `space_id` via `private.space_ids_for_user()` with `FORCE ROW LEVEL SECURITY` (ADR 0001).
- `effect` lives only inside `packages/domain-*` and `packages/runtime`; client apps never import `effect` (ADR 0002).
- Electron isolates Amazon Kindle sessions locally and never sends Amazon credentials to cloud servers (ADR 0003).
- `reading_status` and `brain_status` stay separate axes; unread `none` Documents never enter daily recall (ADR 0004).
- Every capability ships across tRPC, REST `/v1`, and stateless `/mcp` from one `.meta` registry, and Trigger.dev payloads carry IDs only (ADR 0005).
- Local stacks reserve port bases `3600` (apps) and `54920` (Supabase).
