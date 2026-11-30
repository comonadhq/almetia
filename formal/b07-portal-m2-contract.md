# B07 Portal M2 contract

This contract defines the acceptance criteria for the M2 portal screens in `apps/app`.

## Acceptance criteria

- [criterion:B07-UI-1] Today renders at `/`, Triage Queue renders at `/inbox`, Highlights renders at `/highlights` with race-guarded filters and `409 target_conflict` draft preservation plus an edit link, Projects render at `/projects` and `/projects/[id]` with `explicit` and `inherited` labels plus `404` recovery, reader assigns Projects and links back to `/inbox`, Search filters by Project with `createLatestRequestGuard`, all portal API requests target `/trpc` with zero `/v1` calls, and Playwright plus the raw-control scan find zero raw controls and zero serious axe violations in light and dark at 1440 px and 375 px.
