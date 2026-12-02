# Deploy pipeline optimization contract

- [criterion:CI-DEPLOY-GRAPH] Production deploy targets (`api`, `web`, `app`, `docs`, `tasks`) are computed from the Turborepo dependency graph plus root/migration triggers while preserving all `deploy-preflight.ts` guards.
- [criterion:CI-DEPLOY-ISOLATION] Each production deploy job owns a dedicated non-cancelling concurrency group (`cancel-in-progress: false`), and `apps/api/Dockerfile` runs `bun install --frozen-lockfile --ignore-scripts` on pruned manifests before copying full source files.
