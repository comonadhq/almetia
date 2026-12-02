create table private.api_tokens (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  name text not null,
  token_hash text not null,
  scopes text[] not null default '{}',
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz not null default now(),
  constraint api_tokens_pkey primary key (id),
  constraint api_tokens_space_id_id_key unique (space_id, id),
  constraint api_tokens_token_hash_key unique (token_hash),
  constraint api_tokens_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade
);

create index api_tokens_space_id_idx on private.api_tokens (space_id, created_at desc);

create table private.oauth_clients (
  id uuid not null default gen_random_uuid(),
  client_id text not null,
  name text not null,
  redirect_uris text[] not null,
  created_at timestamptz not null default now(),
  constraint oauth_clients_pkey primary key (id),
  constraint oauth_clients_client_id_key unique (client_id)
);

create table private.oauth_codes (
  code_hash text not null,
  client_id text not null,
  space_id uuid not null,
  user_id uuid not null,
  redirect_uri text not null,
  scopes text[] not null default '{}',
  code_challenge text not null,
  code_challenge_method text not null default 'S256',
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now(),
  constraint oauth_codes_pkey primary key (code_hash),
  constraint oauth_codes_client_id_fkey foreign key (client_id) references private.oauth_clients (client_id) on delete cascade,
  constraint oauth_codes_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint oauth_codes_user_id_fkey foreign key (user_id) references public.users (id) on delete cascade,
  constraint oauth_codes_method_check check (code_challenge_method = 'S256')
);

create table private.oauth_tokens (
  id uuid not null default gen_random_uuid(),
  token_hash text not null,
  client_id text not null,
  space_id uuid not null,
  user_id uuid not null,
  scopes text[] not null default '{}',
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  constraint oauth_tokens_pkey primary key (id),
  constraint oauth_tokens_token_hash_key unique (token_hash),
  constraint oauth_tokens_client_id_fkey foreign key (client_id) references private.oauth_clients (client_id) on delete cascade,
  constraint oauth_tokens_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint oauth_tokens_user_id_fkey foreign key (user_id) references public.users (id) on delete cascade
);

create index oauth_tokens_space_id_idx on private.oauth_tokens (space_id, created_at desc);

revoke all on table private.api_tokens from public, anon, authenticated;
revoke all on table private.oauth_clients from public, anon, authenticated;
revoke all on table private.oauth_codes from public, anon, authenticated;
revoke all on table private.oauth_tokens from public, anon, authenticated;
