create table public.sources (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  kind text not null,
  name text not null,
  external_id text,
  cursor jsonb not null default '{}',
  last_synced_at timestamptz,
  sync_seq bigint not null default util.next_sync_seq(),
  sync_xid bigint not null default (pg_current_xact_id()::text::bigint),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint sources_pkey primary key (id),
  constraint sources_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint sources_kind_check check (
    kind in ('kindle_cloud', 'kindle_usb', 'readwise_import', 'web_clip', 'apple_books', 'kobo', 'newsletter', 'manual', 'rss', 'telegram', 'google_play_books', 'pocket', 'instapaper')
  )
);

create index sources_space_sync_idx on public.sources (space_id, sync_seq);
create index sources_space_sync_xid_idx on public.sources (space_id, sync_xid, sync_seq);
create unique index sources_space_kind_ext_uidx
  on public.sources (space_id, kind, external_id)
  where external_id is not null and deleted_at is null;
create unique index sources_space_kind_name_uidx
  on public.sources (space_id, kind, name)
  where external_id is null and deleted_at is null;

alter table public.sources enable row level security;
alter table public.sources force row level security;

create policy sources_space_all on public.sources
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.sources from public, anon;
grant select, insert, update, delete on table public.sources to authenticated;

create trigger sources_set_updated_at
  before update on public.sources
  for each row execute function util.set_updated_at();

create trigger sources_bump_sync_seq
  before update on public.sources
  for each row execute function util.bump_sync_seq();

create table public.documents (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  source_id uuid,
  kind text not null,
  title text not null,
  author text,
  canonical_url text,
  asin text,
  external_id text,
  reading_status text not null default 'inbox',
  brain_status text not null default 'none',
  fetch_status text not null default 'ready',
  fetch_error text,
  fetch_attempts integer not null default 0,
  reading_progress real not null default 0,
  last_read_at timestamptz,
  word_count integer,
  ai_summary text,
  metadata jsonb not null default '{}',
  title_tsv tsvector generated always as (
    setweight(to_tsvector('english', left(coalesce(title, ''), 65536)), 'A')
    || setweight(to_tsvector('english', left(coalesce(author, ''), 16384)), 'B')
  ) stored,
  title_embedding extensions.vector(1536),
  sync_seq bigint not null default util.next_sync_seq(),
  sync_xid bigint not null default (pg_current_xact_id()::text::bigint),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint documents_pkey primary key (id),
  constraint documents_space_id_id_key unique (space_id, id),
  constraint documents_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint documents_source_id_fkey foreign key (source_id) references public.sources (id) on delete set null,
  constraint documents_kind_check check (kind in ('book', 'web', 'pdf', 'epub', 'newsletter', 'video', 'podcast', 'image')),
  constraint documents_reading_status_check check (reading_status in ('inbox', 'later', 'archived', 'discarded')),
  constraint documents_brain_status_check check (brain_status in ('none', 'reference', 'evergreen')),
  constraint documents_fetch_status_check check (fetch_status in ('pending', 'fetching', 'ready', 'failed')),
  constraint documents_fetch_attempts_check check (fetch_attempts >= 0),
  constraint documents_progress_check check (reading_progress >= 0 and reading_progress <= 1)
);

create index documents_space_sync_idx on public.documents (space_id, sync_seq);
create index documents_space_sync_xid_idx on public.documents (space_id, sync_xid, sync_seq);
create index documents_space_triage_idx on public.documents (space_id, reading_status, brain_status) where deleted_at is null;
create index documents_fetch_stalled_idx
  on public.documents (fetch_status, updated_at)
  where fetch_status in ('pending', 'fetching') and deleted_at is null;
create unique index documents_space_url_uidx
  on public.documents (space_id, canonical_url)
  where canonical_url is not null and deleted_at is null;
create unique index documents_space_asin_uidx
  on public.documents (space_id, asin)
  where asin is not null and deleted_at is null;
create index documents_space_external_id_idx
  on public.documents (space_id, external_id, source_id)
  where external_id is not null;
create index documents_space_last_read_idx
  on public.documents (space_id, last_read_at desc)
  where last_read_at is not null and deleted_at is null;
create index documents_title_tsv_gin_idx on public.documents using gin (title_tsv);
create index documents_title_embedding_hnsw_idx
  on public.documents using hnsw (title_embedding extensions.vector_cosine_ops)
  where title_embedding is not null and deleted_at is null;
create index documents_space_title_embedding_idx
  on public.documents (space_id, id)
  where title_embedding is not null and deleted_at is null;

alter table public.documents enable row level security;
alter table public.documents force row level security;

create policy documents_space_all on public.documents
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.documents from public, anon;
grant select, insert, update, delete on table public.documents to authenticated;

create trigger documents_set_updated_at
  before update on public.documents
  for each row execute function util.set_updated_at();

create trigger documents_bump_sync_seq
  before update on public.documents
  for each row execute function util.bump_sync_seq();

create table public.document_snapshots (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  document_id uuid not null,
  markdown_content text not null,
  sanitized_html text,
  storage_key text,
  extracted_with text not null,
  content_hash text not null,
  captured_at timestamptz not null default now(),
  sync_seq bigint not null default util.next_sync_seq(),
  sync_xid bigint not null default (pg_current_xact_id()::text::bigint),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint document_snapshots_pkey primary key (id),
  constraint document_snapshots_space_id_id_key unique (space_id, id),
  constraint document_snapshots_space_doc_id_key unique (space_id, document_id, id),
  constraint document_snapshots_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint document_snapshots_document_id_fkey foreign key (document_id) references public.documents (id) on delete cascade
);

create index document_snapshots_space_doc_idx on public.document_snapshots (space_id, document_id, captured_at desc);
create index document_snapshots_space_sync_idx on public.document_snapshots (space_id, sync_seq);
create index document_snapshots_space_sync_xid_idx on public.document_snapshots (space_id, sync_xid, sync_seq);

alter table public.document_snapshots enable row level security;
alter table public.document_snapshots force row level security;

create policy document_snapshots_space_all on public.document_snapshots
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.document_snapshots from public, anon;
grant select, insert, update, delete on table public.document_snapshots to authenticated;

create trigger document_snapshots_set_updated_at
  before update on public.document_snapshots
  for each row execute function util.set_updated_at();

create trigger document_snapshots_bump_sync_seq
  before update on public.document_snapshots
  for each row execute function util.bump_sync_seq();
