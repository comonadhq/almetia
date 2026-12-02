# Issue 76 Recall Card fold and test timings contract

- [criterion:I76-FOLD] The shared tests compare the complete Recall Card state after 500 Review Events in canonical, reversed, and shuffled order with duplicates. They check for 500 repetitions and keep the Effect import guard. The M4 test also checks convergence for out-of-order HTTP arrivals.
- [criterion:I76-BENCH] Run the benchmark with `bun run bench:recall-fold`. It warms up the fold, then reports the median and p95 for 21 serial measurements of the 500-event fixture. It exits with status 1 if the median exceeds the budget. The default is 5 ms. Pass `-- --budget-ms 0.001` for the negative control.
- [criterion:I76-TIMINGS] The main-branch workflow merges the shard reports into `tooling/ci/test-timings.json` and uploads it as `updated-test-timings` for 14 days with read-only repository access.
