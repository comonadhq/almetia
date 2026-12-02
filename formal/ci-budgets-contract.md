# CI duration budget enforcement contract

- [criterion:CI-BUDGETS-ENFORCE] `tooling/ci-budgets.ts` reads live workflow job durations against `tooling/ci/budgets.json`, fails on any job or matrix shard overrun, and ignores skipped jobs cleanly.
- [criterion:CI-BUDGETS-WORKFLOW] `.github/workflows/check.yml` wires the `budgets` job with `actions: read` permission into the required `check` rollup without widening any timeout.
