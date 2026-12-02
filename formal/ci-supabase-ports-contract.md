# CI Supabase Non-Ephemeral Port Contract

## Acceptance Criteria

- [criterion:CI-SUPABASE-PORTS] CI throwaway Supabase stacks bind ports strictly below Linux ephemeral range `32768-60999` while keeping `packages/supabase/supabase/config.toml` at base `54920` for local development.
- [criterion:CI-SUPABASE-WORKFLOWS] Both `.github/workflows/check.yml` and `.github/workflows/production.yml` pass `--port-offset -30000` and matching `24921` and `24922` URLs to DB, pgTAP, and UI jobs.
