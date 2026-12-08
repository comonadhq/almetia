alter table public.capture_uploads
  drop constraint capture_uploads_provider_check,
  add constraint capture_uploads_provider_check check (
    provider in (
      'web_clip',
      'readwise',
      'kindle_clippings',
      'kindle_cloud',
      'apple_books',
      'kobo',
      'newsletter',
      'opml',
      'google_play_books',
      'pocket',
      'instapaper'
    )
  );

create table private.extension_auth_codes (
  code_hash text not null,
  space_id uuid not null,
  user_id uuid not null,
  browser text not null,
  redirect_uri text not null,
  device_label text not null,
  code_challenge text not null,
  code_challenge_method text not null default 'S256',
  expires_at timestamptz not null,
  consumed_at timestamptz,
  minted_token_id uuid,
  created_at timestamptz not null default now(),
  constraint extension_auth_codes_pkey primary key (code_hash),
  constraint extension_auth_codes_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint extension_auth_codes_user_id_fkey foreign key (user_id) references public.users (id) on delete cascade,
  constraint extension_auth_codes_minted_token_fkey foreign key (space_id, minted_token_id)
    references private.api_tokens (space_id, id) on delete set null (minted_token_id),
  constraint extension_auth_codes_code_hash_check check (code_hash ~ '^[0-9a-f]{64}$'),
  constraint extension_auth_codes_browser_check check (browser in ('chrome', 'edge', 'firefox')),
  constraint extension_auth_codes_redirect_uri_check check (
    char_length(btrim(redirect_uri)) between 1 and 512
    and redirect_uri like 'https://%'
  ),
  constraint extension_auth_codes_device_label_check check (
    char_length(btrim(device_label)) between 1 and 80
  ),
  constraint extension_auth_codes_challenge_check check (code_challenge ~ '^[A-Za-z0-9_-]{43}$'),
  constraint extension_auth_codes_method_check check (code_challenge_method = 'S256'),
  constraint extension_auth_codes_expires_check check (
    expires_at > created_at and expires_at <= created_at + interval '120 seconds'
  )
);

create index extension_auth_codes_expires_idx on private.extension_auth_codes (expires_at);
create index extension_auth_codes_space_created_idx on private.extension_auth_codes (space_id, created_at desc);

revoke all on table private.extension_auth_codes from public, anon, authenticated, almetia_agent;

create or replace function private.purge_expired_extension_auth_codes(
  p_grace interval default interval '1 hour',
  p_now timestamptz default now()
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  purged_count integer := 0;
begin
  delete from private.extension_auth_codes
   where expires_at < p_now - greatest(interval '0 seconds', p_grace);

  get diagnostics purged_count = row_count;
  return purged_count;
end;
$$;

revoke all on function private.purge_expired_extension_auth_codes(interval, timestamptz)
  from public, anon, authenticated, almetia_agent;
