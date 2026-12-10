# Almetia Production Deployment Runbook

This runbook lists the exact commands to provision and deploy Almetia on `almetia.com`.

## 1. Domain and DNS (`almetia.com` on Cloudflare)

Domain split:

- `app.almetia.com` -> Portal web app (`apps/app`, Vercel project `comonad/almetia-app`).
- `almetia.com` -> Marketing site (`apps/web`, Vercel project `comonad/almetia-web`, `prj_VqnP6gsOiJoB70VNODHMPQZ56DCO`).
- `api.almetia.com` -> Hono API (`apps/api`, Fly.io `almetia-api` under `comonad`).
- `mail.almetia.com` -> Resend Comonad Pro outbound transactional email (`eu-west-1`, verified).
- `inbox.almetia.com` -> Resend Comonad Pro inbound newsletter receiving (`eu-west-1`, `3dc1474b-85c6-4770-85d5-5ae51e53c306`).

Active DNS-only (grey cloud) records in Cloudflare for `almetia.com`:

| Type    | Name                      | Target                                  | Proxy    |
| ------- | ------------------------- | --------------------------------------- | -------- |
| `A`     | `@`                       | `216.150.1.1` (`almetia-web` on Vercel) | DNS only |
| `CNAME` | `app`                     | `1b0d6df49f5c48d1.vercel-dns-016.com`   | DNS only |
| `A`     | `api`                     | `66.241.124.38`                         | DNS only |
| `AAAA`  | `api`                     | `2a09:8280:1::22d:c3e6:0`               | DNS only |
| `CNAME` | `_acme-challenge.api`     | `api.almetia.com.9mymk2x.flydns.net`    | DNS only |
| `TXT`   | `_fly-ownership.api`      | `app-9mymk2x`                           | DNS only |
| `TXT`   | `resend._domainkey.mail`  | Resend DKIM key (`eu-west-1`)           | DNS only |
| `CNAME` | `rsend.mail`              | `rsend-euw1.forge.rmta.net`             | DNS only |
| `CNAME` | `send.mail`               | `send.forge.rmta.net`                   | DNS only |
| `TXT`   | `_dmarc`                  | `v=DMARC1; p=none;`                     | DNS only |
| `MX`    | `mail`                    | `10 receive-euw1.forge.rmta.net`        | DNS only |
| `MX`    | `inbox`                   | `10 receive-euw1.forge.rmta.net`        | DNS only |
| `TXT`   | `resend._domainkey.inbox` | Resend DKIM key (`eu-west-1`)           | DNS only |

## 2. Supabase (Postgres, pgvector, Auth)

1. Project `almetia` lives under the `Comonad` organization (`iswhagqzjryvuxzceagf`) in `eu-west-2` with project ref `aagjyhdhupzruadpoaaq`.
2. Link the workspace and push migrations:

```bash
supabase link --workdir packages/supabase --project-ref aagjyhdhupzruadpoaaq
supabase db push --workdir packages/supabase --remote
```

3. JWKS URL: `https://aagjyhdhupzruadpoaaq.supabase.co/auth/v1/.well-known/jwks.json`.
4. Auth configuration (`[remotes.production.auth]` in `packages/supabase/supabase/config.toml`):
   - `site_url = https://app.almetia.com`, 6-digit OTP (`600s` expiry), branded Almetia HTML templates, Resend SMTP (`hello@mail.almetia.com`).
   - Google OAuth Web client in Comonad GCP project `almetia` (`dazzling-alpha-516218-m3`, published `In production`), redirect URI `https://aagjyhdhupzruadpoaaq.supabase.co/auth/v1/callback`.

## 3. Fly.io (`apps/api`, Comonad Org)

Switch `fly` CLI to the Comonad Fly account (`fly auth login`) or export `FLY_API_TOKEN` for Comonad, then run:

```bash
fly apps create almetia-api --org <COMONAD_FLY_ORG>
fly secrets set -a almetia-api \
  DATABASE_URL="<POOLED_DATABASE_URL>" \
  SUPABASE_URL="https://aagjyhdhupzruadpoaaq.supabase.co" \
  SUPABASE_SERVICE_ROLE_KEY="<SUPABASE_SERVICE_ROLE_KEY>" \
  SUPABASE_JWKS_URL="https://aagjyhdhupzruadpoaaq.supabase.co/auth/v1/.well-known/jwks.json" \
  ALMETIA_APP_URL="https://app.almetia.com" \
  AI_GATEWAY_API_KEY="<AI_GATEWAY_API_KEY>" \
  TRIGGER_SECRET_KEY="<TRIGGER_SECRET_KEY>" \
  RESEND_API_KEY="<RESEND_API_KEY>" \
  RESEND_WEBHOOK_SECRET="<RESEND_WEBHOOK_SECRET>" \
  STRIPE_SECRET_KEY="<STRIPE_SECRET_KEY>" \
  STRIPE_WEBHOOK_SECRET="<STRIPE_WEBHOOK_SECRET>" \
  STRIPE_PRICE_ID_MONTHLY="<STRIPE_PRICE_ID_MONTHLY>" \
  STRIPE_PRICE_ID_ANNUAL="<STRIPE_PRICE_ID_ANNUAL>"
fly deploy --config apps/api/fly.toml .
fly certs add api.almetia.com -a almetia-api
```

Stripe webhook endpoint (configure in the Stripe Dashboard under Developers -> Webhooks):

- Endpoint URL: `https://api.almetia.com/webhooks/stripe`
- Events: `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.payment_failed`, `invoice.paid`
- Prices: create two recurring USD prices ($10/month and $96/year) and store their IDs in `STRIPE_PRICE_ID_MONTHLY` and `STRIPE_PRICE_ID_ANNUAL`.

Verify health: `curl -fsS https://api.almetia.com/health`.

See [docs/runbooks/backups.md](./backups.md) for Supabase Pro PITR and logical `pg_dump`/`pg_restore` backup verification.

## 4. Vercel (`apps/app` and `apps/web`, Comonad Team)

- Portal: `comonad/almetia-app` (`prj_wQfwo6Ts1SCdNzzt4jXX9AlLm4pO`) linked to `comonadhq/almetia` with `rootDirectory = apps/app` on `app.almetia.com`.
- Marketing site: `comonad/almetia-web` (`prj_VqnP6gsOiJoB70VNODHMPQZ56DCO`) linked to `comonadhq/almetia` with `rootDirectory = apps/web` on `almetia.com`.

```bash
vercel deploy --prod --scope comonad --yes
vercel domains add app.almetia.com --scope comonad
```

Marketing pageviews (`apps/web` only). On the Production environment of `comonad/almetia-web`, set `NEXT_PUBLIC_PLAUSIBLE_DOMAIN=almetia.com`. Leave it unset on Preview and locally so the script stays off. The default script is `https://plausible.io/js/script.js` (events: `https://plausible.io/api/event`). Set `NEXT_PUBLIC_PLAUSIBLE_SCRIPT_SRC` only when the tracker is self-hosted. Add `almetia.com` in Plausible before expecting a dashboard.

## 5. Trigger.dev v4 (`apps/tasks`) and EAS Mobile (`apps/mobile`)

- Trigger.dev (`Comonad`): project `proj_usbktuyehwitdsfclzbx` (`apps/tasks/trigger.config.ts`).
- EAS (`@comonad/almetia`): project `f9ab3218-bd3c-4bc5-821d-5913da7424cd`, Apple Team `2NXKTJVY86`, bundle `com.almetia.app`, App Group `group.com.almetia.shared`.
- Trigger.dev deploy:

```bash
TRIGGER_ACCESS_TOKEN=<COMONAD_PAT> bun run --cwd apps/tasks deploy -- --prod
```

Set `DATABASE_URL` and `AI_GATEWAY_API_KEY` in the Trigger.dev production environment.
