begin;
set local lock_timeout = '5s';

alter table private.oauth_clients add column allow_refresh boolean not null default true;

alter table public.agent_grants
  add constraint agent_grants_client_key unique (space_id, oauth_client_id, id);

alter table private.oauth_tokens
  add constraint oauth_tokens_client_key unique (space_id, client_id, id);

alter table private.oauth_codes
  add column resource text,
  add column grant_id uuid,
  add column renewable_until timestamptz,
  add constraint oauth_codes_grant_fkey foreign key (space_id, client_id, grant_id)
    references public.agent_grants (space_id, oauth_client_id, id) on delete cascade,
  add constraint oauth_codes_renewal_check check (
    renewable_until is null or (resource is not null and grant_id is not null and renewable_until >= expires_at)
  );

create table private.oauth_refresh_tokens (
  token_hash text not null primary key,
  space_id uuid not null,
  client_id text not null,
  access_token_id uuid not null unique,
  grant_id uuid not null,
  resource text not null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default statement_timestamp(),
  constraint oauth_refresh_token_fkey foreign key (space_id, client_id, access_token_id)
    references private.oauth_tokens (space_id, client_id, id) on delete cascade,
  constraint oauth_refresh_grant_fkey foreign key (space_id, client_id, grant_id)
    references public.agent_grants (space_id, oauth_client_id, id) on delete cascade,
  constraint oauth_refresh_expiry_check check (expires_at > created_at)
);

create unique index oauth_refresh_active_idx on private.oauth_refresh_tokens (grant_id) where consumed_at is null;
create index oauth_refresh_grant_idx on private.oauth_refresh_tokens (grant_id);

revoke all on table private.oauth_refresh_tokens from public, anon, authenticated, almetia_agent;

commit;
