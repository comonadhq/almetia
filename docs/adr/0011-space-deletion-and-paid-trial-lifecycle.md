# 0011. Space deletion cascades user auth and new Spaces start a 14-day cardless trial

Status: Accepted
Date: 2026-12-01
Supersedes: none
Amends: 0001 D1

## Context

Under ADR 0001, each user owns one Space.
Deleting only `public.spaces` leaves `auth.users` active, which breaks the next sign-in and leaves personal auth data behind.
The paid pilot costs 10 USD a month or 96 USD a year on Stripe. `spaces.plan` already lists `beta`, `trial`, `core`, `pro`, `comp`, and `lapsed`, but new sign-ups still default to `beta`.

## Decisions

### D1. Space deletion requires an interactive owner JWT and removes `auth.users`, `public.users`, and `public.spaces`

PAT and OAuth principals cannot delete a Space and receive `403`.
The owner must submit an exact typed confirmation phrase (`DELETE MY SPACE`).
The API cancels any active Stripe plan on the Space first and aborts before database deletion if Stripe fails.
When `SUPABASE_SERVICE_ROLE_KEY` is configured, the API deletes `auth.users` first so Postgres cascades `auth.users`, `public.users`, `public.spaces`, and all tenant tables atomically with zero stranded auth rows.
In local environments with no service role key, `public.delete_space_account()` removes `public.users` and cascades every Space-owned table.

### D2. New Spaces start a 14-day cardless `trial` and lapsed Spaces stay readable and exportable

`private.handle_new_user()` creates each new Space with `plan = 'trial'` and `trial_ends_at = now() + interval '14 days'`.
Existing `beta` and `comp` Spaces keep full access, and a `past_due` plan stays active during Stripe retries until `unpaid` or canceled.
Billing columns on `spaces` (`plan`, `trial_ends_at`, `stripe_customer_id`, `stripe_subscription_id`, `current_period_end`) stay denied to `authenticated` updates, and `/webhooks/stripe` deduplicates events atomically in `private.stripe_webhook_events`.
When a trial or Stripe plan lapses, interactive doors (`tRPC`, `REST`, `MCP`, `POST /oauth/authorize`) return HTTP `402` (`PAYMENT_REQUIRED`) on writes, `sync.push`, and Ghostreader.
Inbound email webhooks return `200` (`ignored: true`) for lapsed Spaces so Resend does not retry for hours.
Reads, `space.listTokens`, `sync.pull`, export, Space deletion, token revocation, metrics, and billing doors remain open.

## Domain and effects

Terms. Space, Project, Highlight, Evergreen Note

Block B17 owns the export, restore, and Space deletion laws.
Block B18 owns the Stripe webhook, trial lifecycle, and entitlement gate laws.

## Consequences

Every new tenant table must cascade cleanly on `public.spaces` deletion and pass pgTAP zero-row checks.
Every door declares an explicit `lapsedAccess` policy enforced by `parity:doors`, and `sqlite-sync` keeps outbox items with HTTP `402` queued until renewal.
Live Stripe credentials and `SUPABASE_SERVICE_ROLE_KEY` remain owner-gated Fly.io secrets.

## Alternatives considered

- Delete only `public.spaces` and recreate an empty Space on next sign-in. Rejected because personal auth records stay stored after a deletion request.
- Delete `public.spaces` before `auth.users`. Rejected because an Auth Admin failure then strands an auth user with permanent `401`.
- Return HTTP `402` to Resend inbound webhooks on lapsed Spaces. Rejected because Svix retries failed responses for hours.
- Require credit-card entry in Stripe Checkout on day 0. Rejected because it adds sign-up friction and blocks onboarding without live credentials.
