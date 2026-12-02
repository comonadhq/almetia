# Fast local hooks contract

- [criterion:CI-HOOKS-SELECTION] Local hook wrappers select only changed React packages for `react-doctor`, only changed workspace packages for `bun check` typecheck, and skip hook installation automatically in CI or non-git containers.
- [criterion:CI-HOOKS-CONFIG] `lefthook.yml` runs staged format (`stage_fixed: true`), `oxlint --deny-warnings`, and `react-doctor` on `pre-commit`, runs CI parity checks on `pre-push`, and `package.json` wires automatic hook installation via `prepare`.
