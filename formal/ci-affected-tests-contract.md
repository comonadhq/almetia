# Affected-only PR test selection contract

- [criterion:CI-AFFECTED-FULL] `merge_group`, `push` on `main`, `workflow_dispatch`, and changes matching `tooling/ci/full-suite-inputs.json` (lockfiles, manifests, configs, migrations, workflows, test harnesses) always run the full test suite.
- [criterion:CI-AFFECTED-GRAPH] On pull requests, changed source files select reachable unit and DB tests through the transitive workspace import graph and select Playwright UI specs through the route map.
- [criterion:CI-AFFECTED-GUARD] Any pull request changing source files that selects zero tests fails safe with exit code 1, and `AGENTS.md` documents the `bun test --changed` and full `bun run test` local loop.
