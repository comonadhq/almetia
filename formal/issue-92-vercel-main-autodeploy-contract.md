# Issue 92 Vercel main auto-deploy guard contract

- [criterion:I92-POLICY] `evaluateVercelGitConfigPreflight` rejects empty config lists, missing files, malformed JSON, configs that enable `main` Git deploys, and configs that set `deploymentEnabled: false` globally while accepting `git.deploymentEnabled.main: false`.
- [criterion:I92-REPO] `apps/app/vercel.json`, `apps/web/vercel.json`, and `apps/docs/vercel.json` disable Vercel Git auto-deploys on `main`, `apps/app/vercel.json` keeps its Next.js build settings, and `tooling/ci/full-suite-inputs.json` maps `apps/*/vercel.json` to `tooling/deploy-preflight.test.ts`.
