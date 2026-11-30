create or replace function util.bump_sync_seq()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.sync_seq := nextval('util.sync_seq_counter');
  new.sync_xid := pg_current_xact_id()::text::bigint;
  return new;
end;
$$;

revoke all on function util.bump_sync_seq() from public, anon, authenticated;

alter table public.sources
  add column if not exists sync_xid bigint not null default (pg_current_xact_id()::text::bigint);

alter table public.documents
  add column if not exists sync_xid bigint not null default (pg_current_xact_id()::text::bigint);

alter table public.document_snapshots
  add column if not exists sync_xid bigint not null default (pg_current_xact_id()::text::bigint);

alter table public.notes
  add column if not exists sync_xid bigint not null default (pg_current_xact_id()::text::bigint);

alter table public.tags
  add column if not exists sync_xid bigint not null default (pg_current_xact_id()::text::bigint);

alter table public.highlights
  add column if not exists sync_xid bigint not null default (pg_current_xact_id()::text::bigint);

alter table public.recall_cards
  add column if not exists sync_xid bigint not null default (pg_current_xact_id()::text::bigint);

alter table public.review_logs
  add column if not exists sync_xid bigint not null default (pg_current_xact_id()::text::bigint);

alter table public.knowledge_links
  add column if not exists sync_xid bigint not null default (pg_current_xact_id()::text::bigint);

create index if not exists sources_space_sync_xid_idx
  on public.sources (space_id, sync_xid, sync_seq);

create index if not exists documents_space_sync_xid_idx
  on public.documents (space_id, sync_xid, sync_seq);

create index if not exists document_snapshots_space_sync_xid_idx
  on public.document_snapshots (space_id, sync_xid, sync_seq);

create index if not exists notes_space_sync_xid_idx
  on public.notes (space_id, sync_xid, sync_seq);

create index if not exists tags_space_sync_xid_idx
  on public.tags (space_id, sync_xid, sync_seq);

create index if not exists highlights_space_sync_xid_idx
  on public.highlights (space_id, sync_xid, sync_seq);

create index if not exists recall_cards_space_sync_xid_idx
  on public.recall_cards (space_id, sync_xid, sync_seq);

create index if not exists review_logs_space_sync_xid_idx
  on public.review_logs (space_id, sync_xid, sync_seq);

create index if not exists knowledge_links_space_sync_xid_idx
  on public.knowledge_links (space_id, sync_xid, sync_seq);
