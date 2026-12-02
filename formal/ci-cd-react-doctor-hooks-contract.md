# CI/CD React Doctor and Lefthook Contract

- `[criterion:CI-HOOKS-1]`: Pre-commit runs `bun fmt --no-script` with `stage_fixed: true`, `oxlint --deny-warnings`, and `react-doctor --staged`. Pre-push runs `react-doctor --scope changed`.
- `[criterion:CD-STATIC-1]`: Both `.github/workflows/check.yml` and `.github/workflows/production.yml` run `bun run lint`, `bun run lint:react-doctor`, `bun run format:check`, `bun run boundaries:check`, and `bun run schema:drift`.
