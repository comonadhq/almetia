# AGENTS.md

Read [CONTEXT.md](./CONTEXT.md), [docs/adr/README.md](./docs/adr/README.md), and the active plan under `docs/plans/`, when there is one, before you edit code.

## Commands

```bash
bun install
bun run lint
bun run lint:react-doctor
bun run typecheck
bun run test
bun run test:e2e:ui
bun run supabase:start
bun run supabase:reset
```

## Local test loop

- Run `bun test --changed` after each code edit to verify affected unit tests quickly during iteration.
- Run the full `bun run test` suite once before you finish a task or open a pull request.
- Local runs never replace the full suite on `merge_group` and `main`.

## Hard rules

- Tenant isolation uses `spaces` and `space_id` through `private.space_ids_for_user()` with `FORCE ROW LEVEL SECURITY` (ADR 0001).
- `effect` lives only inside `packages/domain-*` and `packages/runtime`. Client apps never import `effect` (ADR 0002).
- Electron isolates Amazon Kindle sessions locally and never sends Amazon credentials to cloud servers (ADR 0003).
- `reading_status` and `brain_status` stay separate axes. Unread `none` Documents never enter daily recall (ADR 0004).
- Every capability ships across tRPC, REST `/v1`, and stateless `/mcp` from one `.meta` registry. Trigger.dev payloads carry IDs only (ADR 0005).
- Local stacks reserve ports from base `3600` for apps and base `54920` for Supabase.

## UI SDK

- Read `packages/ui/node_modules/@ui-sdk/react/docs/llms.txt` before you build or change web UI.
- Follow the skill at `packages/ui/node_modules/@ui-sdk/core/skills/ui-sdk/SKILL.md`.
- Read only the component doc page that the task needs. Do not read compiled `dist/*.js` files.
- Never import `@ui-sdk/core/internal/*`. Import each part from its own entry, such as `@ui-sdk/react/dialog`.
- Use `render` to change a part element, never `as`.
- Name every control with its label part or `aria-label`.
- Style parts from `data-slot` and state attributes, never inline state styles.
- Import controls in `apps/app`, `apps/web`, and `apps/extension` only from `@almetia/ui`.
- Keep `@ui-sdk/core` and `@ui-sdk/react` pinned to one exact version in the root `package.json` catalog.
- Change theme values only in `packages/ui/src/tokens.ts`, then run `bun tooling/ui-tokens.ts`.
