# CI/CD Baseline

This baseline covers up to 150 completed runs per workflow in `vahaah/almetia` at commit `0facb6a30cbc82de205f3c329261a8a0ce39f300` (2026-12-01T19:22:56.008Z).
Cancelled runs are excluded from timings and reported as a share of total completed runs.
Runner cost uses GitHub hosted 2-core Linux private-repository pricing ($0.008 per minute).

## Reproduction commands

```bash
gh api repos/vahaah/almetia/actions/workflows --jq '.workflows[] | {id, name, path}'
gh api "repos/vahaah/almetia/actions/workflows/434986150/runs?status=completed&per_page=100"
gh api "repos/vahaah/almetia/actions/workflows/434986151/runs?status=completed&per_page=100"
bun tooling/ci-baseline.ts --repo vahaah/almetia --limit 150 --json docs/ci/baseline.json --markdown docs/ci/baseline.md
```

## Workflow `check` (`.github/workflows/check.yml`)

- Completed runs sampled: 138 (`pull_request`: 113, `push`: 25).
- Cancelled share: 2/138 (1.4%).

### Slice: `all non-cancelled` (n=136)

- Wall-clock duration: p50 301.0 s (5.02 min), p95 404.0 s (6.73 min).
- Runner-minutes per run: p50 9.00 min ($0.072), p95 11.50 min ($0.092), mean 8.22 min.
- Critical path: `test -> check`.

| Job      | Samples | Waiting p50 / p95 (s) | Setup p50 / p95 (s) | Running p50 / p95 (s) | Total p50 / p95 (s) |
| -------- | ------: | --------------------: | ------------------: | --------------------: | ------------------: |
| `test`   |     136 |             3.0 / 4.0 |       164.0 / 227.0 |         115.5 / 171.0 |       294.5 / 394.0 |
| `static` |     136 |             3.0 / 4.0 |         21.0 / 26.0 |          91.5 / 134.0 |       120.5 / 161.0 |
| `build`  |     136 |             3.0 / 4.0 |         22.0 / 28.0 |           62.0 / 86.0 |        91.5 / 116.0 |
| `proof`  |     108 |             3.0 / 4.0 |         23.0 / 28.0 |            8.0 / 12.0 |         37.5 / 46.0 |
| `check`  |     136 |             3.0 / 4.0 |           0.0 / 1.0 |             0.0 / 2.0 |           6.0 / 9.0 |

#### Slowest job per-step durations: `test`

| Step                                              | Bucket  | Samples | p50 (s) | p95 (s) |
| ------------------------------------------------- | ------- | ------: | ------: | ------: |
| `Set up job`                                      | setup   |     130 |     2.0 |     3.0 |
| `Run actions/checkout@v4`                         | setup   |     130 |     1.0 |     5.0 |
| `Run supabase/setup-cli@v2`                       | setup   |     130 |     6.0 |     8.0 |
| `Run oven-sh/setup-bun@v2`                        | setup   |     130 |     2.0 |     3.0 |
| `Install dependencies`                            | setup   |     130 |    17.0 |    21.0 |
| `Start local Supabase`                            | setup   |     130 |   109.0 |   134.0 |
| `Test suite, pgTAP, schema drift, and boundaries` | running |     130 |    25.5 |    43.0 |
| `Install Playwright Chromium`                     | setup   |      95 |    26.0 |   142.0 |
| `UI axe smoke`                                    | running |      95 |   109.0 |   142.0 |
| `Post Run oven-sh/setup-bun@v2`                   | setup   |     129 |     0.0 |     1.0 |
| `Post Run supabase/setup-cli@v2`                  | setup   |     130 |     1.0 |     3.0 |
| `Post Run actions/checkout@v4`                    | setup   |     130 |     0.0 |     1.0 |
| `Complete job`                                    | setup   |     130 |     0.0 |     1.0 |

### Slice: `event=pull_request` (n=111)

- Wall-clock duration: p50 298.0 s (4.97 min), p95 404.0 s (6.73 min).
- Runner-minutes per run: p50 9.00 min ($0.072), p95 11.50 min ($0.092), mean 8.30 min.
- Critical path: `test -> check`.

| Job      | Samples | Waiting p50 / p95 (s) | Setup p50 / p95 (s) | Running p50 / p95 (s) | Total p50 / p95 (s) |
| -------- | ------: | --------------------: | ------------------: | --------------------: | ------------------: |
| `test`   |     111 |             3.0 / 4.0 |       164.0 / 202.0 |         116.0 / 177.0 |       291.0 / 394.0 |
| `static` |     111 |             3.0 / 4.0 |         22.0 / 26.0 |          91.0 / 134.0 |       122.0 / 161.0 |
| `build`  |     111 |             3.0 / 4.0 |         22.0 / 28.0 |           63.0 / 87.0 |        93.0 / 116.0 |
| `proof`  |      90 |             3.0 / 5.0 |         23.0 / 28.0 |            8.0 / 12.0 |         38.0 / 46.0 |
| `check`  |     111 |             3.0 / 4.0 |           0.0 / 1.0 |             0.0 / 2.0 |           6.0 / 9.0 |

### Slice: `event=push` (n=25)

- Wall-clock duration: p50 303.0 s (5.05 min), p95 371.0 s (6.18 min).
- Runner-minutes per run: p50 9.00 min ($0.072), p95 11.40 min ($0.091), mean 7.83 min.
- Critical path: `test -> check`.

| Job      | Samples | Waiting p50 / p95 (s) | Setup p50 / p95 (s) | Running p50 / p95 (s) | Total p50 / p95 (s) |
| -------- | ------: | --------------------: | ------------------: | --------------------: | ------------------: |
| `test`   |      25 |             3.0 / 4.0 |       162.0 / 231.0 |         115.0 / 160.0 |       296.0 / 365.0 |
| `static` |      25 |             3.0 / 3.0 |         21.0 / 25.0 |          93.0 / 124.0 |       120.0 / 161.0 |
| `build`  |      25 |             3.0 / 4.0 |         21.0 / 26.0 |           59.0 / 81.0 |        85.0 / 112.0 |
| `proof`  |      18 |             3.0 / 4.0 |         21.5 / 29.0 |            9.0 / 12.0 |         36.5 / 47.0 |
| `check`  |      25 |             3.0 / 4.0 |           0.0 / 1.0 |             0.0 / 3.0 |           6.0 / 9.0 |

## Workflow `production` (`.github/workflows/production.yml`)

- Completed runs sampled: 27 (`push`: 25, `workflow_dispatch`: 2).
- Cancelled share: 0/27 (0.0%).

### Slice: `all non-cancelled` (n=27)

- Wall-clock duration: p50 432.0 s (7.20 min), p95 504.0 s (8.40 min).
- Runner-minutes per run: p50 12.40 min ($0.099), p95 14.30 min ($0.114), mean 11.15 min.
- Critical path: `test -> gates -> preflight-schema -> deploy-tasks -> deploy-api -> deploy-app`.

| Job                | Samples | Waiting p50 / p95 (s) | Setup p50 / p95 (s) | Running p50 / p95 (s) | Total p50 / p95 (s) |
| ------------------ | ------: | --------------------: | ------------------: | --------------------: | ------------------: |
| `test`             |      27 |             3.0 / 4.0 |       137.0 / 171.0 |           23.0 / 40.0 |       168.0 / 206.0 |
| `static`           |      27 |             3.0 / 4.0 |         22.0 / 29.0 |          83.0 / 132.0 |       110.0 / 159.0 |
| `deploy-api`       |      21 |             3.0 / 4.0 |         27.0 / 30.0 |           60.0 / 69.0 |        92.0 / 102.0 |
| `build`            |      27 |             3.0 / 4.0 |         22.0 / 27.0 |           63.0 / 88.0 |        89.0 / 119.0 |
| `deploy-tasks`     |      20 |             3.0 / 3.0 |         22.0 / 34.0 |           57.0 / 68.0 |        85.0 / 114.0 |
| `deploy-app`       |      20 |             3.0 / 4.0 |         22.0 / 26.0 |           45.5 / 57.0 |         73.0 / 85.0 |
| `deploy-docs`      |      22 |             3.0 / 4.0 |         22.0 / 25.0 |           40.0 / 48.0 |         68.5 / 76.0 |
| `deploy-web`       |      22 |             3.0 / 3.0 |         21.5 / 25.0 |           33.0 / 39.0 |         61.0 / 66.0 |
| `preflight-schema` |      19 |             3.0 / 4.0 |         23.0 / 27.0 |             1.0 / 2.0 |         29.0 / 35.0 |
| `changes`          |      27 |             3.0 / 4.0 |           3.0 / 8.0 |             0.0 / 1.0 |          9.0 / 16.0 |
| `gates`            |      26 |             3.0 / 4.0 |           0.0 / 1.0 |             0.0 / 2.0 |           6.0 / 8.0 |

#### Slowest job per-step durations: `test`

| Step                                              | Bucket  | Samples | p50 (s) | p95 (s) |
| ------------------------------------------------- | ------- | ------: | ------: | ------: |
| `Set up job`                                      | setup   |      26 |     2.0 |     3.0 |
| `Run actions/checkout@v4`                         | setup   |      26 |     2.0 |     5.0 |
| `Run supabase/setup-cli@v2`                       | setup   |      26 |     6.0 |     9.0 |
| `Run oven-sh/setup-bun@v2`                        | setup   |      26 |     1.0 |     3.0 |
| `Install dependencies`                            | setup   |      26 |    16.0 |    21.0 |
| `Start local Supabase`                            | setup   |      26 |   108.5 |   138.0 |
| `Test suite, pgTAP, schema drift, and boundaries` | running |      26 |    23.0 |    40.0 |
| `Post Run oven-sh/setup-bun@v2`                   | setup   |      26 |     0.0 |     1.0 |
| `Post Run supabase/setup-cli@v2`                  | setup   |      26 |     1.0 |     2.0 |
| `Post Run actions/checkout@v4`                    | setup   |      26 |     0.0 |     1.0 |
| `Complete job`                                    | setup   |      26 |     0.0 |     1.0 |

### Slice: `event=push` (n=25)

- Wall-clock duration: p50 432.0 s (7.20 min), p95 504.0 s (8.40 min).
- Runner-minutes per run: p50 12.40 min ($0.099), p95 14.30 min ($0.114), mean 11.10 min.
- Critical path: `test -> gates -> preflight-schema -> deploy-tasks -> deploy-api -> deploy-app`.

| Job                | Samples | Waiting p50 / p95 (s) | Setup p50 / p95 (s) | Running p50 / p95 (s) | Total p50 / p95 (s) |
| ------------------ | ------: | --------------------: | ------------------: | --------------------: | ------------------: |
| `test`             |      25 |             3.0 / 4.0 |       136.0 / 171.0 |           23.0 / 40.0 |       168.0 / 206.0 |
| `static`           |      25 |             3.0 / 4.0 |         22.0 / 29.0 |          85.0 / 132.0 |       111.0 / 159.0 |
| `deploy-api`       |      19 |             3.0 / 4.0 |         27.0 / 32.0 |           60.0 / 69.0 |        92.0 / 102.0 |
| `build`            |      25 |             3.0 / 4.0 |         22.0 / 27.0 |           63.0 / 88.0 |        89.0 / 119.0 |
| `deploy-tasks`     |      18 |            3.0 / 18.0 |         22.5 / 43.0 |           57.0 / 73.0 |        86.0 / 122.0 |
| `deploy-app`       |      18 |             3.0 / 4.0 |         22.0 / 28.0 |           48.5 / 58.0 |         75.0 / 89.0 |
| `deploy-docs`      |      20 |             3.0 / 4.0 |         22.0 / 25.0 |           41.5 / 48.0 |         69.0 / 76.0 |
| `deploy-web`       |      20 |             3.0 / 3.0 |         22.0 / 25.0 |           33.0 / 39.0 |         61.0 / 66.0 |
| `preflight-schema` |      18 |             3.0 / 4.0 |         22.5 / 27.0 |             1.0 / 2.0 |         28.5 / 35.0 |
| `changes`          |      25 |             3.0 / 4.0 |           3.0 / 8.0 |             0.0 / 1.0 |          9.0 / 16.0 |
| `gates`            |      24 |             3.0 / 4.0 |           0.0 / 1.0 |             0.0 / 2.0 |           6.0 / 8.0 |

### Slice: `event=workflow_dispatch` (n=2)

- Wall-clock duration: p50 427.0 s (7.12 min), p95 459.0 s (7.65 min).
- Runner-minutes per run: p50 11.90 min ($0.095), p95 12.30 min ($0.098), mean 11.86 min.
- Critical path: `test -> gates -> preflight-schema -> deploy-tasks -> deploy-api -> deploy-app`.

| Job                | Samples | Waiting p50 / p95 (s) | Setup p50 / p95 (s) | Running p50 / p95 (s) | Total p50 / p95 (s) |
| ------------------ | ------: | --------------------: | ------------------: | --------------------: | ------------------: |
| `test`             |       2 |             3.0 / 3.0 |       143.5 / 147.0 |           17.5 / 23.0 |       166.5 / 175.0 |
| `static`           |       2 |             3.0 / 3.0 |         21.5 / 23.0 |           73.0 / 77.0 |       100.0 / 105.0 |
| `deploy-api`       |       2 |             3.0 / 3.0 |         16.0 / 23.0 |           67.0 / 82.0 |        91.0 / 115.0 |
| `build`            |       2 |             3.5 / 4.0 |         20.0 / 21.0 |           58.0 / 66.0 |         85.0 / 91.0 |
| `deploy-tasks`     |       2 |             2.5 / 3.0 |         21.5 / 22.0 |           55.0 / 59.0 |         82.5 / 85.0 |
| `deploy-app`       |       2 |             3.0 / 3.0 |         22.0 / 23.0 |           37.5 / 39.0 |         65.5 / 67.0 |
| `deploy-docs`      |       2 |             2.5 / 3.0 |         21.0 / 22.0 |           34.0 / 39.0 |         60.0 / 65.0 |
| `deploy-web`       |       2 |             2.5 / 3.0 |         19.0 / 19.0 |           34.5 / 36.0 |         59.0 / 61.0 |
| `preflight-schema` |       1 |             3.0 / 3.0 |         23.0 / 23.0 |             1.0 / 1.0 |         31.0 / 31.0 |
| `changes`          |       2 |             4.0 / 4.0 |           4.5 / 6.0 |             0.5 / 1.0 |         12.5 / 14.0 |
| `gates`            |       2 |             2.5 / 3.0 |           0.0 / 0.0 |             0.0 / 0.0 |           5.0 / 5.0 |

## Cache hit rates

Sampled 15 recent passing PR runs (60 jobs) of `check`.

| Cache                                   | Hits | Misses | Hit rate | Notes                                                                                           |
| --------------------------------------- | ---: | -----: | -------: | ----------------------------------------------------------------------------------------------- |
| `oven-sh/setup-bun` binary cache        |   60 |      0 |   100.0% | Restores Bun 1.4.4 binary (~48 MB) across jobs.                                                 |
| `supabase/setup-cli` internal Bun cache |    0 |     15 |     0.0% | Mismatches Bun 1.4.4 vs 1.3.10 and re-downloads on every test job.                              |
| `node_modules` and Bun install cache    |    0 |     60 |     0.0% | Not configured; every job runs cold `bun install --frozen-lockfile` (16-22 s).                  |
| Turborepo `.turbo` task cache           |    0 |    705 |     0.0% | Not configured locally or remotely in CI.                                                       |
| Next.js `.next/cache`                   |    0 |     60 |     0.0% | Not configured; `apps/app`, `apps/web`, and `apps/docs` rebuild cold (`apps/app` twice per PR). |
| Playwright Chromium browser cache       |    0 |     15 |     0.0% | Not configured; downloads Chromium, FFmpeg, headless shell, and OS deps every run (26 s p50).   |
| Supabase Docker images                  |    0 |     15 |     0.0% | Not configured; pulls 10 Supabase images plus `pg_prove` every run (109.5 s p50).               |

## Derived stage budgets and measured floors

GitHub hosted private runners supply 2 vCPUs with cold Docker daemons. Budgets below keep the standard targets where achievable and record measured infrastructure floors where Docker or browser execution dominates.

| Stage                            | Baseline p50 / p95                 | Target budget                 | Cause or floor                                                   |
| -------------------------------- | ---------------------------------- | ----------------------------- | ---------------------------------------------------------------- |
| PR wall-clock result             | 298.0 s / 404.0 s                  | median <= 120 s, p95 <= 180 s | Standard budget after parallelism, caching, and `bun check`      |
| Waiting for a runner             | 3.0 s / 4.0 s                      | <= 5 s                        | Already meets strict budget on `ubuntu-24.04`                    |
| Non-Docker job setup             | 21.0 s / 28.0 s                    | <= 15 s                       | Strict budget with Bun and `node_modules` cache                  |
| Supabase DB boot (Postgres only) | 109.5 s / 134.0 s (10 images)      | <= 45 s floor                 | Uncached `supabase/postgres` pull on hosted 2-core runner        |
| Lint (`oxlint` + `manypkg`)      | 1.0 s / 1.0 s                      | <= 5 s (<= 1 s strict)        | Already meets strict budget                                      |
| Format (`bun fmt`)               | 0.0 s / 1.0 s                      | <= 1 s                        | Already meets strict budget                                      |
| Typecheck                        | 87.0 s / 123.0 s (`tsc`)           | <= 10 s                       | Switch from `tsc` to `bun check` + `.turbo` cache                |
| Unit and DB test shards          | 26.0 s / 43.0 s                    | <= 30 s per shard             | Duration-balanced shards + parallel `bun test`                   |
| Playwright UI axe smoke          | 110.0 s / 142.0 s (+ 26 s install) | <= 95 s floor                 | Measured floor for Chromium + Next.js + 56 axe checks on 2 cores |
| Local hooks (`lefthook`)         | pre-commit only                    | <= 9 s                        | Pre-commit and pre-push on changed files                         |
