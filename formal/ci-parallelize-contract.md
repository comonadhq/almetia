# CI parallelization contract

- [criterion:CI-PAR-PARTITION] Workspace test suites partition every testable package cleanly across `test-unit` and `test` with zero overlap and zero omitted packages.
- [criterion:CI-PAR-WORKFLOW] `check.yml` cancels superseded PR runs while protecting `main` and `merge_group`, runs all independent jobs in parallel, uses `!cancelled()` across folded `static` checks, and requires every job in `check`.
