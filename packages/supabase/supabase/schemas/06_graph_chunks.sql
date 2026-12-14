create table public.knowledge_links (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  from_type text not null,
  from_id uuid not null,
  to_type text not null,
  to_id uuid not null,
  relation text not null,
  sync_seq bigint not null default util.next_sync_seq(),
  sync_xid bigint not null default (pg_current_xact_id()::text::bigint),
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
create index knowledge_links_space_sync_xid_idx on public.knowledge_links (space_id, sync_xid, sync_seq);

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
create index chunks_space_embedding_idx
  on public.chunks (space_id, id)
  where embedding is not null and deleted_at is null;
create index chunks_space_highlight_idx
  on public.chunks (space_id, highlight_id)
  where highlight_id is not null and deleted_at is null;
create index chunks_space_note_idx
  on public.chunks (space_id, note_id)
  where note_id is not null and deleted_at is null;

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
