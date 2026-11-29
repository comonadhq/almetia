# Almetia Production Deployment Runbook

This runbook lists the exact commands to provision and deploy Almetia on `almetia.com`.

## 1. Domain and DNS (`almetia.com` on Cloudflare)

Add these DNS records in Cloudflare for `almetia.com` with **Proxy status = DNS only (grey cloud)**:

| Type    | Name                  | Target                                | Proxy    |
| ------- | --------------------- | ------------------------------------- | -------- |
| `A`     | `@`                   | `216.150.1.1`                         | DNS only |
| `CNAME` | `app`                 | `1b0d6df49f5c48d1.vercel-dns-016.com` | DNS only |
| `A`     | `api`                 | `66.241.124.38`                       | DNS only |
| `AAAA`  | `api`                 | `2a09:8280:1::22d:c3e6:0`             | DNS only |
| `CNAME` | `_acme-challenge.api` | `api.almetia.com.9mymk2x.flydns.net`  | DNS only |
| `TXT`   | `_fly-ownership.api`  | `app-9mymk2x`                         | DNS only |

## 2. Supabase (Postgres, pgvector, Auth)

1. Project `almetia` lives under the `Comonad` organization (`iswhagqzjryvuxzceagf`) in `eu-west-2` with project ref `aagjyhdhupzruadpoaaq`.
2. Link the workspace and push migrations:

```bash
supabase link --workdir packages/supabase --project-ref aagjyhdhupzruadpoaaq
supabase db push --workdir packages/supabase --remote
```

3. JWKS URL: `https://aagjyhdhupzruadpoaaq.supabase.co/auth/v1/.well-known/jwks.json`.

## 3. Fly.io (`apps/api`, Comonad Org)

Switch `fly` CLI to the Comonad Fly account (`fly auth login`) or export `FLY_API_TOKEN` for Comonad, then run:

```bash
fly apps create almetia-api --org <COMONAD_FLY_ORG>
fly secrets set -a almetia-api \
  DATABASE_URL="<POOLED_DATABASE_URL>" \
  SUPABASE_JWKS_URL="https://aagjyhdhupzruadpoaaq.supabase.co/auth/v1/.well-known/jwks.json" \
  AI_GATEWAY_API_KEY="<AI_GATEWAY_API_KEY>" \
  TRIGGER_SECRET_KEY="<TRIGGER_SECRET_KEY>" \
  RESEND_API_KEY="<RESEND_API_KEY>"
fly deploy --config apps/api/fly.toml .
fly certs add api.almetia.com -a almetia-api
```

Verify health: `curl -fsS https://api.almetia.com/health`.

## 4. Vercel (`apps/app`, Comonad Team)

Project `comonad/almetia-app` is linked to `vahaah/almetia` with `rootDirectory = apps/app`:

```bash
vercel deploy --prod --scope comonad --yes
vercel domains add app.almetia.com --scope comonad
```

## 5. Trigger.dev v4 (`apps/tasks`) and EAS Mobile (`apps/mobile`)

- EAS project: `@comonad/almetia` (`f9ab3218-bd3c-4bc5-821d-5913da7424cd`), Apple Team `2NXKTJVY86`, bundle `com.almetia.app`, App Group `group.com.almetia.shared`.
- Trigger.dev deploy:

```bash
TRIGGER_PROJECT_REF=<TRIGGER_PROJECT_REF> bun run --cwd apps/tasks deploy
```

Set `DATABASE_URL` and `AI_GATEWAY_API_KEY` in the Trigger.dev production environment.
