create table public.notes (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  title text not null,
  slug text not null,
  body_markdown text not null default '',
  sync_seq bigint not null default util.next_sync_seq(),
  sync_xid bigint not null default (pg_current_xact_id()::text::bigint),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint notes_pkey primary key (id),
  constraint notes_space_id_id_key unique (space_id, id),
  constraint notes_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade
);

create index notes_space_sync_idx on public.notes (space_id, sync_seq);
create index notes_space_sync_xid_idx on public.notes (space_id, sync_xid, sync_seq);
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
  sync_xid bigint not null default (pg_current_xact_id()::text::bigint),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint tags_pkey primary key (id),
  constraint tags_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade
);

create index tags_space_sync_idx on public.tags (space_id, sync_seq);
create index tags_space_sync_xid_idx on public.tags (space_id, sync_xid, sync_seq);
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
  document_id uuid,
  text text not null,
  note text,
  color text,
  location_start text,
  location_end text,
  chapter text,
  anchor jsonb not null default '{}',
  provenance text,
  attributed_to text,
  attributed_work text,
  attributed_url text,
  attributed_locator text,
  converted_from_document_id uuid,
  content_hash text not null,
  is_favorite boolean not null default false,
  sync_seq bigint not null default util.next_sync_seq(),
  sync_xid bigint not null default (pg_current_xact_id()::text::bigint),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint highlights_pkey primary key (id),
  constraint highlights_space_id_id_key unique (space_id, id),
  constraint highlights_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint highlights_document_fkey foreign key (space_id, document_id) references public.documents (space_id, id) on delete no action,
  constraint highlights_provenance_check check (provenance in ('unverified', 'verified', 'secondhand', 'disputed')),
  constraint highlights_origin_check check (
    (
      document_id is not null
      and provenance is null
      and converted_from_document_id is null
      and num_nonnulls(attributed_to, attributed_work, attributed_url, attributed_locator) = 0
    )
    or (
      document_id is null
      and provenance is not null
      and num_nonnulls(location_start, location_end, chapter) = 0
      and anchor = '{}'::jsonb
    )
  )
);

create index highlights_space_sync_idx on public.highlights (space_id, sync_seq);
create index highlights_space_sync_xid_idx on public.highlights (space_id, sync_xid, sync_seq);
create index highlights_space_doc_idx on public.highlights (space_id, document_id) where deleted_at is null;
create index highlights_space_provenance_idx on public.highlights (space_id, provenance) where document_id is null and deleted_at is null;
create unique index highlights_space_doc_hash_uidx
  on public.highlights (space_id, document_id, content_hash)
  where document_id is not null and deleted_at is null;
create unique index highlights_space_standalone_hash_uidx
  on public.highlights (space_id, content_hash)
  where document_id is null and converted_from_document_id is null and deleted_at is null;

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
  sync_xid bigint not null default (pg_current_xact_id()::text::bigint),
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
create index recall_cards_space_sync_xid_idx on public.recall_cards (space_id, sync_xid, sync_seq);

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
  client_event_id uuid not null default gen_random_uuid(),
  rating smallint not null,
  reviewed_at timestamptz not null default now(),
  client_reviewed_at timestamptz,
  result_snapshot jsonb,
  elapsed_days integer not null default 0,
  scheduled_days integer not null default 0,
  review_duration_ms integer,
  sync_seq bigint not null default util.next_sync_seq(),
  sync_xid bigint not null default (pg_current_xact_id()::text::bigint),
  created_at timestamptz not null default now(),
  constraint review_logs_pkey primary key (id),
  constraint review_logs_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint review_logs_card_id_fkey foreign key (card_id) references public.recall_cards (id) on delete cascade,
  constraint review_logs_rating_check check (rating between 1 and 4)
);

create unique index review_logs_space_event_uidx on public.review_logs (space_id, client_event_id);
create index review_logs_space_card_idx on public.review_logs (space_id, card_id, reviewed_at desc);
create index review_logs_space_sync_idx on public.review_logs (space_id, sync_seq);
create index review_logs_space_sync_xid_idx on public.review_logs (space_id, sync_xid, sync_seq);

alter table public.review_logs enable row level security;
alter table public.review_logs force row level security;

create policy review_logs_space_all on public.review_logs
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.review_logs from public, anon, authenticated;
grant select, insert on table public.review_logs to authenticated;
