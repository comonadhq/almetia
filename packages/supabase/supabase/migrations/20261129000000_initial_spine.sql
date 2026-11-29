create extension if not exists pgcrypto with schema extensions;
create extension if not exists vector with schema extensions;
create extension if not exists pgtap with schema extensions;
create schema if not exists private;
create schema if not exists util;

revoke all on schema private from public, anon, authenticated;
revoke all on schema util from public, anon;
grant usage on schema util to authenticated;

create sequence if not exists util.sync_seq_counter as bigint start with 1 increment by 1;
revoke all on sequence util.sync_seq_counter from public, anon;
grant usage, select on sequence util.sync_seq_counter to authenticated;

create or replace function util.next_sync_seq()
returns bigint
language sql
volatile
security definer
set search_path = ''
as $$
  select nextval('util.sync_seq_counter')
$$;

revoke all on function util.next_sync_seq() from public, anon;
grant execute on function util.next_sync_seq() to authenticated;

create or replace function util.generate_inbox()
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  alphabet constant text := '0123456789abcdefghjkmnpqrstvwxyz';
  raw_bytes bytea := extensions.gen_random_bytes(10);
  result text := '';
  idx integer;
begin
  for idx in 0..9 loop
    result := result || substr(alphabet, (get_byte(raw_bytes, idx) % 32) + 1, 1);
  end loop;
  return result;
end;
$$;

revoke all on function util.generate_inbox() from public, anon, authenticated;

create or replace function util.set_updated_at()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function util.set_updated_at() from public, anon, authenticated;

create or replace function util.bump_sync_seq()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.sync_seq := nextval('util.sync_seq_counter');
  return new;
end;
$$;

revoke all on function util.bump_sync_seq() from public, anon, authenticated;
create table public.users (
  id uuid not null,
  email text,
  locale text,
  timezone text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint users_pkey primary key (id),
  constraint users_id_fkey foreign key (id) references auth.users (id) on delete cascade
);

alter table public.users enable row level security;
alter table public.users force row level security;

create policy users_select_own on public.users
  for select to authenticated
  using (id = (select auth.uid()));

create policy users_update_own on public.users
  for update to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

revoke all on table public.users from public, anon, authenticated;
grant select on table public.users to authenticated;
grant update (locale, timezone) on table public.users to authenticated;

create trigger users_set_updated_at
  before update on public.users
  for each row execute function util.set_updated_at();

create table public.spaces (
  id uuid not null default gen_random_uuid(),
  owner_id uuid not null,
  name text,
  inbox_slug text not null,
  inbox_slug_rotated_at timestamptz,
  plan text not null default 'beta',
  flags text[] not null default '{}',
  settings jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint spaces_pkey primary key (id),
  constraint spaces_owner_id_key unique (owner_id),
  constraint spaces_owner_id_fkey foreign key (owner_id) references public.users (id) on delete cascade,
  constraint spaces_inbox_slug_key unique (inbox_slug),
  constraint spaces_inbox_slug_check check (inbox_slug ~ '^[0-9a-hjkmnp-tv-z]{10}$'),
  constraint spaces_plan_check check (plan in ('beta', 'trial', 'core', 'pro', 'comp', 'lapsed'))
);

alter table public.spaces enable row level security;
alter table public.spaces force row level security;

create policy spaces_select_own on public.spaces
  for select to authenticated
  using (owner_id = (select auth.uid()));

create policy spaces_update_own on public.spaces
  for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

revoke all on table public.spaces from public, anon, authenticated;
grant select on table public.spaces to authenticated;
grant update (name, settings) on table public.spaces to authenticated;

create trigger spaces_set_updated_at
  before update on public.spaces
  for each row execute function util.set_updated_at();

create or replace function private.space_ids_for_user()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select s.id from public.spaces s where s.owner_id = (select auth.uid())
$$;

revoke all on function private.space_ids_for_user() from public, anon;
grant execute on function private.space_ids_for_user() to authenticated;

create or replace function private.owns_space(target_space uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.spaces s
    where s.id = target_space and s.owner_id = (select auth.uid())
  )
$$;

revoke all on function private.owns_space(uuid) from public, anon;
grant execute on function private.owns_space(uuid) to authenticated;

create or replace function private.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_space_id uuid := gen_random_uuid();
  attempt integer := 0;
  failed_constraint text;
begin
  insert into public.users (id, email) values (new.id, new.email);
  loop
    attempt := attempt + 1;
    begin
      insert into public.spaces (id, owner_id, inbox_slug)
      values (new_space_id, new.id, util.generate_inbox());
      exit;
    exception
      when unique_violation then
        get stacked diagnostics failed_constraint = constraint_name;
        if failed_constraint = 'spaces_inbox_slug_key' and attempt < 3 then
          continue;
        end if;
        raise;
    end;
  end loop;
  return new;
end;
$$;

revoke all on function private.handle_new_user() from public, anon, authenticated;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function private.handle_new_user();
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
create table public.sources (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  kind text not null,
  name text not null,
  external_id text,
  cursor jsonb not null default '{}',
  last_synced_at timestamptz,
  sync_seq bigint not null default util.next_sync_seq(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint sources_pkey primary key (id),
  constraint sources_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint sources_kind_check check (
    kind in ('kindle_cloud', 'kindle_usb', 'readwise_import', 'web_clip', 'apple_books', 'kobo', 'newsletter', 'manual')
  )
);

create index sources_space_sync_idx on public.sources (space_id, sync_seq);
create unique index sources_space_kind_ext_uidx
  on public.sources (space_id, kind, external_id)
  where external_id is not null and deleted_at is null;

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
  reading_progress real not null default 0,
  word_count integer,
  ai_summary text,
  metadata jsonb not null default '{}',
  sync_seq bigint not null default util.next_sync_seq(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint documents_pkey primary key (id),
  constraint documents_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint documents_source_id_fkey foreign key (source_id) references public.sources (id) on delete set null,
  constraint documents_kind_check check (kind in ('book', 'web', 'pdf', 'epub', 'newsletter', 'video', 'podcast')),
  constraint documents_reading_status_check check (reading_status in ('inbox', 'later', 'archived', 'discarded')),
  constraint documents_brain_status_check check (brain_status in ('none', 'reference', 'evergreen')),
  constraint documents_fetch_status_check check (fetch_status in ('pending', 'fetching', 'ready', 'failed')),
  constraint documents_progress_check check (reading_progress >= 0 and reading_progress <= 1)
);

create index documents_space_sync_idx on public.documents (space_id, sync_seq);
create index documents_space_triage_idx on public.documents (space_id, reading_status, brain_status) where deleted_at is null;
create unique index documents_space_url_uidx
  on public.documents (space_id, canonical_url)
  where canonical_url is not null and deleted_at is null;
create unique index documents_space_asin_uidx
  on public.documents (space_id, asin)
  where asin is not null and deleted_at is null;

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
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint document_snapshots_pkey primary key (id),
  constraint document_snapshots_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint document_snapshots_document_id_fkey foreign key (document_id) references public.documents (id) on delete cascade
);

create index document_snapshots_space_doc_idx on public.document_snapshots (space_id, document_id, captured_at desc);
create index document_snapshots_space_sync_idx on public.document_snapshots (space_id, sync_seq);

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
create table public.notes (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  title text not null,
  slug text not null,
  body_markdown text not null default '',
  sync_seq bigint not null default util.next_sync_seq(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint notes_pkey primary key (id),
  constraint notes_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade
);

create index notes_space_sync_idx on public.notes (space_id, sync_seq);
create unique index notes_space_slug_uidx on public.notes (space_id, slug) where deleted_at is null;

alter table public.notes enable row level security;
alter table public.notes force row level security;

create policy notes_space_all on public.notes
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.notes from public, anon;
grant select, insert, update, delete on table public.notes to authenticated;

create trigger notes_set_updated_at
  before update on public.notes
  for each row execute function util.set_updated_at();

create trigger notes_bump_sync_seq
  before update on public.notes
  for each row execute function util.bump_sync_seq();

create table public.tags (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  name text not null,
  slug text not null,
  color text,
  sync_seq bigint not null default util.next_sync_seq(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint tags_pkey primary key (id),
  constraint tags_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade
);

create index tags_space_sync_idx on public.tags (space_id, sync_seq);
create unique index tags_space_slug_uidx on public.tags (space_id, slug) where deleted_at is null;

alter table public.tags enable row level security;
alter table public.tags force row level security;

create policy tags_space_all on public.tags
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.tags from public, anon;
grant select, insert, update, delete on table public.tags to authenticated;

create trigger tags_set_updated_at
  before update on public.tags
  for each row execute function util.set_updated_at();

create trigger tags_bump_sync_seq
  before update on public.tags
  for each row execute function util.bump_sync_seq();

create table public.highlights (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  document_id uuid not null,
  text text not null,
  note text,
  color text,
  location_start text,
  location_end text,
  chapter text,
  anchor jsonb not null default '{}',
  content_hash text not null,
  is_favorite boolean not null default false,
  sync_seq bigint not null default util.next_sync_seq(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint highlights_pkey primary key (id),
  constraint highlights_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint highlights_document_id_fkey foreign key (document_id) references public.documents (id) on delete cascade
);

create index highlights_space_sync_idx on public.highlights (space_id, sync_seq);
create index highlights_space_doc_idx on public.highlights (space_id, document_id) where deleted_at is null;
create unique index highlights_space_doc_hash_uidx
  on public.highlights (space_id, document_id, content_hash)
  where deleted_at is null;

alter table public.highlights enable row level security;
alter table public.highlights force row level security;

create policy highlights_space_all on public.highlights
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.highlights from public, anon;
grant select, insert, update, delete on table public.highlights to authenticated;

create trigger highlights_set_updated_at
  before update on public.highlights
  for each row execute function util.set_updated_at();

create trigger highlights_bump_sync_seq
  before update on public.highlights
  for each row execute function util.bump_sync_seq();

create table public.recall_cards (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  highlight_id uuid,
  note_id uuid,
  mode text not null default 'passive_resurface',
  front text not null,
  back text,
  due_at timestamptz not null default now(),
  stability real not null default 0,
  difficulty real not null default 0,
  elapsed_days integer not null default 0,
  scheduled_days integer not null default 0,
  reps integer not null default 0,
  lapses integer not null default 0,
  state smallint not null default 0,
  last_review_at timestamptz,
  muted boolean not null default false,
  sync_seq bigint not null default util.next_sync_seq(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint recall_cards_pkey primary key (id),
  constraint recall_cards_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint recall_cards_highlight_id_fkey foreign key (highlight_id) references public.highlights (id) on delete cascade,
  constraint recall_cards_note_id_fkey foreign key (note_id) references public.notes (id) on delete cascade,
  constraint recall_cards_mode_check check (mode in ('passive_resurface', 'cloze', 'qa')),
  constraint recall_cards_state_check check (state between 0 and 3),
  constraint recall_cards_subject_check check (highlight_id is not null or note_id is not null)
);

create index recall_cards_space_due_idx on public.recall_cards (space_id, due_at) where muted = false and deleted_at is null;
create index recall_cards_space_sync_idx on public.recall_cards (space_id, sync_seq);

alter table public.recall_cards enable row level security;
alter table public.recall_cards force row level security;

create policy recall_cards_space_all on public.recall_cards
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.recall_cards from public, anon;
grant select, insert, update, delete on table public.recall_cards to authenticated;

create trigger recall_cards_set_updated_at
  before update on public.recall_cards
  for each row execute function util.set_updated_at();

create trigger recall_cards_bump_sync_seq
  before update on public.recall_cards
  for each row execute function util.bump_sync_seq();

create table public.review_logs (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  card_id uuid not null,
  rating smallint not null,
  reviewed_at timestamptz not null default now(),
  elapsed_days integer not null default 0,
  scheduled_days integer not null default 0,
  review_duration_ms integer,
  sync_seq bigint not null default util.next_sync_seq(),
  created_at timestamptz not null default now(),
  constraint review_logs_pkey primary key (id),
  constraint review_logs_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint review_logs_card_id_fkey foreign key (card_id) references public.recall_cards (id) on delete cascade,
  constraint review_logs_rating_check check (rating between 1 and 4)
);

create index review_logs_space_card_idx on public.review_logs (space_id, card_id, reviewed_at desc);
create index review_logs_space_sync_idx on public.review_logs (space_id, sync_seq);

alter table public.review_logs enable row level security;
alter table public.review_logs force row level security;

create policy review_logs_space_all on public.review_logs
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.review_logs from public, anon, authenticated;
grant select, insert on table public.review_logs to authenticated;
create table public.knowledge_links (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  from_type text not null,
  from_id uuid not null,
  to_type text not null,
  to_id uuid not null,
  relation text not null,
  sync_seq bigint not null default util.next_sync_seq(),
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint knowledge_links_pkey primary key (id),
  constraint knowledge_links_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint knowledge_links_from_type_check check (from_type in ('document', 'highlight', 'note')),
  constraint knowledge_links_to_type_check check (to_type in ('document', 'highlight', 'note')),
  constraint knowledge_links_relation_check check (relation in ('backlink', 'supports', 'contradicts', 'related_ai'))
);

create index knowledge_links_space_from_idx on public.knowledge_links (space_id, from_type, from_id) where deleted_at is null;
create index knowledge_links_space_to_idx on public.knowledge_links (space_id, to_type, to_id) where deleted_at is null;
create index knowledge_links_space_sync_idx on public.knowledge_links (space_id, sync_seq);

alter table public.knowledge_links enable row level security;
alter table public.knowledge_links force row level security;

create policy knowledge_links_space_all on public.knowledge_links
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.knowledge_links from public, anon;
grant select, insert, update, delete on table public.knowledge_links to authenticated;

create trigger knowledge_links_bump_sync_seq
  before update on public.knowledge_links
  for each row execute function util.bump_sync_seq();

create table public.chunks (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  document_id uuid,
  highlight_id uuid,
  note_id uuid,
  chunk_index integer not null default 0,
  content text not null,
  anchor jsonb not null default '{}',
  embedding extensions.vector(1536),
  tsv tsvector generated always as (to_tsvector('english', content)) stored,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint chunks_pkey primary key (id),
  constraint chunks_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint chunks_document_id_fkey foreign key (document_id) references public.documents (id) on delete cascade,
  constraint chunks_highlight_id_fkey foreign key (highlight_id) references public.highlights (id) on delete cascade,
  constraint chunks_note_id_fkey foreign key (note_id) references public.notes (id) on delete cascade,
  constraint chunks_subject_check check (document_id is not null or highlight_id is not null or note_id is not null)
);

create index chunks_space_doc_idx on public.chunks (space_id, document_id, chunk_index) where deleted_at is null;
create index chunks_tsv_gin_idx on public.chunks using gin (tsv);
create index chunks_embedding_hnsw_idx
  on public.chunks using hnsw (embedding extensions.vector_cosine_ops)
  where embedding is not null and deleted_at is null;

alter table public.chunks enable row level security;
alter table public.chunks force row level security;

create policy chunks_space_all on public.chunks
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.chunks from public, anon;
grant select, insert, update, delete on table public.chunks to authenticated;

create trigger chunks_set_updated_at
  before update on public.chunks
  for each row execute function util.set_updated_at();
