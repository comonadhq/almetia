# Almetia Production Deployment Runbook

This runbook lists the exact commands to provision and deploy Almetia on `almetia.com`.

## 1. Domain and DNS (`almetia.com`)

Register `almetia.com` and create these records after provisioning Vercel and Fly.io:

- `app.almetia.com` -> CNAME to Vercel (`cname.vercel-dns.com`).
- `almetia.com` -> A record to Vercel (`76.76.21.21`).
- `api.almetia.com` -> A and AAAA records from `fly ips list -a almetia-api`.

## 2. Supabase (Postgres, pgvector, Auth)

1. Project `almetia` lives under the `Comonad` organization (`iswhagqzjryvuxzceagf`) in `eu-west-2`.
2. Link the workspace and push the baseline migration:

```bash
supabase link --workdir packages/supabase --project-ref <PROJECT_REF>
supabase db push --workdir packages/supabase
```

3. Record the pooled `DATABASE_URL` and `SUPABASE_JWKS_URL` (`https://<PROJECT_REF>.supabase.co/auth/v1/.well-known/jwks.json`).

## 3. Fly.io (`apps/api`, Comonad Org)

```bash
fly apps create almetia-api --org <COMONAD_FLY_ORG>
fly secrets set -a almetia-api \
  DATABASE_URL="<POOLED_DATABASE_URL>" \
  SUPABASE_JWKS_URL="https://<PROJECT_REF>.supabase.co/auth/v1/.well-known/jwks.json" \
  AI_GATEWAY_API_KEY="<AI_GATEWAY_API_KEY>" \
  TRIGGER_SECRET_KEY="<TRIGGER_SECRET_KEY>" \
  RESEND_API_KEY="<RESEND_API_KEY>"
fly deploy --config apps/api/fly.toml .
fly certs add api.almetia.com -a almetia-api
```

Verify health: `curl -fsS https://api.almetia.com/health`.

## 4. Vercel (`apps/app`, Comonad Team)

```bash
vercel link --cwd apps/app --scope comonad --project almetia-app
vercel env add NEXT_PUBLIC_API_URL production <<< "https://api.almetia.com"
vercel deploy --prod --cwd apps/app --scope comonad
vercel domains add app.almetia.com --scope comonad
```

## 5. Trigger.dev v4 (`apps/tasks`)

```bash
TRIGGER_PROJECT_REF=<TRIGGER_PROJECT_REF> bun run --cwd apps/tasks deploy
```

Set `DATABASE_URL` and `AI_GATEWAY_API_KEY` in the Trigger.dev production environment.
