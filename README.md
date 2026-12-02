# Almetia

Almetia (`almetia.com`) is a personal reading, highlight recall, and second-brain platform across Web, Electron, Expo, and MCP.

## Commands

```bash
bun install
bun run lint
bun run typecheck
bun run test
bun run supabase:start
bun run supabase:reset
```

## Ports

Almetia reserves port bases `3600` (apps) and `54920` (Supabase) to avoid collisions with sibling repositories.

| Service                             | Port                                  |
| ----------------------------------- | ------------------------------------- |
| Web app (`apps/app`)                | `3601`                                |
| API (`apps/api`)                    | `3602`                                |
| Supabase shadow / API / DB / Studio | `54920` / `54921` / `54922` / `54923` |
| Mailpit UI / SMTP                   | `54924` / `54925`                     |

## Documentation

- [CONTEXT.md](./CONTEXT.md): domain glossary and contexts card.
- [docs/adr/README.md](./docs/adr/README.md): architecture decision records.
- [docs/plans/almetia-v1/index.md](./docs/plans/almetia-v1/index.md): active programme plan.

## License

Almetia is licensed under the GNU Affero General Public License v3.0 (`AGPL-3.0`). See [LICENSE](./LICENSE).
