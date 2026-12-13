# CI Budgets and Portal Unit Flake Fixes (#153, #173, #154)

## Criteria

- [criterion:BUG-153-1] `evaluateCiBudgets` treats a job with `status: "in_progress"`, a terminal `conclusion`, and valid `started_at` and `completed_at` timestamps as completed while still enforcing duration limits and rejecting jobs with a null conclusion or missing timestamps as missing.
- [criterion:BUG-173-1] Portal Reader starts loading active Projects in parallel with `documents.get` on mount and renders the Project removal control for memberships past Project 25 without intermittent wait timeouts under parallel CI load.
- [criterion:BUG-154-1] `useHotkeys` binds shortcuts synchronously on DOM commit so immediate Inbox `j`, `e`, and `k` triage navigation never drops keypresses after an asynchronous queue commit.
