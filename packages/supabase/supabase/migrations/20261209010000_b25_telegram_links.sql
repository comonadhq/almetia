alter table public.sources
  drop constraint sources_kind_check;

alter table public.sources
  add constraint sources_kind_check check (
    kind in ('kindle_cloud', 'kindle_usb', 'readwise_import', 'web_clip', 'apple_books', 'kobo', 'newsletter', 'manual', 'rss', 'telegram')
  );

alter table public.capture_events
  drop constraint capture_events_provider_check;

alter table public.capture_events
  add constraint capture_events_provider_check check (
    provider in (
      'web_clip',
      'ios_share',
      'email',
      'readwise',
      'kindle_clippings',
      'kindle_cloud',
      'apple_books',
      'kobo',
      'newsletter',
      'highlight',
      'standalone_highlight',
      'note',
      'api',
      'rss',
      'opml',
      'telegram'
    )
  );

create table if not exists private.telegram_links (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  telegram_chat_id bigint not null,
  telegram_username text,
  telegram_first_name text,
  linked_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint telegram_links_pkey primary key (id),
  constraint telegram_links_space_id_key unique (space_id),
  constraint telegram_links_chat_id_key unique (telegram_chat_id),
  constraint telegram_links_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint telegram_links_chat_id_check check (telegram_chat_id > 0)
);

drop trigger if exists telegram_links_set_updated_at on private.telegram_links;
create trigger telegram_links_set_updated_at
  before update on private.telegram_links
  for each row execute function util.set_updated_at();

create table if not exists private.telegram_link_tokens (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  token_hash text not null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now(),
  constraint telegram_link_tokens_pkey primary key (id),
  constraint telegram_link_tokens_token_hash_key unique (token_hash),
  constraint telegram_link_tokens_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint telegram_link_tokens_token_hash_check check (token_hash ~ '^[0-9a-f]{64}$'),
  constraint telegram_link_tokens_expires_check check (
    expires_at > created_at and expires_at <= created_at + interval '15 minutes'
  )
);

create index if not exists telegram_link_tokens_space_created_idx
  on private.telegram_link_tokens (space_id, created_at desc);

revoke all on table private.telegram_links from public, anon, authenticated, almetia_agent;
revoke all on table private.telegram_link_tokens from public, anon, authenticated, almetia_agent;
