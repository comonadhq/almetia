alter table public.projects
  add column if not exists learning_paused boolean not null default false;

update public.recall_cards
set note_id = null
where highlight_id is not null
  and note_id is not null;

delete from public.recall_cards
where highlight_id is null
  and note_id is null;

alter table public.recall_cards
  add constraint recall_cards_space_id_id_key unique (space_id, id);

alter table public.recall_cards
  drop constraint if exists recall_cards_highlight_id_fkey;

alter table public.recall_cards
  drop constraint if exists recall_cards_note_id_fkey;

alter table public.recall_cards
  add constraint recall_cards_highlight_fkey
    foreign key (space_id, highlight_id) references public.highlights (space_id, id) on delete cascade;

alter table public.recall_cards
  add constraint recall_cards_note_fkey
    foreign key (space_id, note_id) references public.notes (space_id, id) on delete cascade;

create table public.learning_enrolments (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  highlight_id uuid,
  note_id uuid,
  status text not null default 'active',
  enrolled_at timestamptz not null default now(),
  sync_seq bigint not null default util.next_sync_seq(),
  sync_xid bigint not null default (pg_current_xact_id()::text::bigint),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint learning_enrolments_pkey primary key (id),
  constraint learning_enrolments_space_id_id_key unique (space_id, id),
  constraint learning_enrolments_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint learning_enrolments_highlight_fkey foreign key (space_id, highlight_id) references public.highlights (space_id, id) on delete cascade,
  constraint learning_enrolments_note_fkey foreign key (space_id, note_id) references public.notes (space_id, id) on delete cascade,
  constraint learning_enrolments_subject_check check (num_nonnulls(highlight_id, note_id) = 1),
  constraint learning_enrolments_status_check check (status in ('active', 'paused'))
);

create index learning_enrolments_space_sync_idx on public.learning_enrolments (space_id, sync_seq);
create index learning_enrolments_space_sync_xid_idx on public.learning_enrolments (space_id, sync_xid, sync_seq);
create unique index learning_enrolments_highlight_uidx
  on public.learning_enrolments (space_id, highlight_id)
  where highlight_id is not null and deleted_at is null;
create unique index learning_enrolments_note_uidx
  on public.learning_enrolments (space_id, note_id)
  where note_id is not null and deleted_at is null;

alter table public.learning_enrolments enable row level security;
alter table public.learning_enrolments force row level security;

create policy learning_enrolments_space_all on public.learning_enrolments
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.learning_enrolments from public, anon;
grant select, insert, update, delete on table public.learning_enrolments to authenticated;

create trigger learning_enrolments_set_updated_at
  before update on public.learning_enrolments
  for each row execute function util.set_updated_at();

create trigger learning_enrolments_bump_sync_seq
  before update on public.learning_enrolments
  for each row execute function util.bump_sync_seq();

create table public.review_events (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  client_event_id uuid not null,
  mode text not null,
  highlight_id uuid,
  note_id uuid,
  card_id uuid,
  rating smallint,
  surface text,
  reviewed_at timestamptz not null,
  client_reviewed_at timestamptz,
  received_at timestamptz not null default now(),
  duration_ms integer,
  result_snapshot jsonb,
  sync_seq bigint not null default util.next_sync_seq(),
  sync_xid bigint not null default (pg_current_xact_id()::text::bigint),
  created_at timestamptz not null default now(),
  constraint review_events_pkey primary key (id),
  constraint review_events_client_event_key unique (space_id, client_event_id),
  constraint review_events_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint review_events_highlight_fkey foreign key (space_id, highlight_id) references public.highlights (space_id, id) on delete cascade,
  constraint review_events_note_fkey foreign key (space_id, note_id) references public.notes (space_id, id) on delete cascade,
  constraint review_events_card_fkey foreign key (space_id, card_id) references public.recall_cards (space_id, id) on delete cascade,
  constraint review_events_mode_check check (mode in ('rediscover', 'recall', 'reflect', 'exposure')),
  constraint review_events_subject_check check (num_nonnulls(highlight_id, note_id) = 1),
  constraint review_events_recall_check check (
    (mode = 'recall' and card_id is not null and rating is not null and rating between 1 and 4)
    or (mode <> 'recall' and card_id is null and rating is null)
  ),
  constraint review_events_surface_check check (
    (mode = 'exposure' and surface is not null and surface in ('widget', 'reader', 'search', 'agent', 'digest'))
    or (mode <> 'exposure' and surface is null)
  ),
  constraint review_events_duration_check check (duration_ms between 0 and 3600000)
);

create index review_events_space_sync_idx on public.review_events (space_id, sync_seq);
create index review_events_space_sync_xid_idx on public.review_events (space_id, sync_xid, sync_seq);
create index review_events_space_card_idx
  on public.review_events (space_id, card_id, reviewed_at, client_event_id)
  where card_id is not null;
create index review_events_space_subject_hl_idx
  on public.review_events (space_id, highlight_id, reviewed_at desc)
  where highlight_id is not null;
create index review_events_space_subject_note_idx
  on public.review_events (space_id, note_id, reviewed_at desc)
  where note_id is not null;

alter table public.review_events enable row level security;
alter table public.review_events force row level security;

create policy review_events_select_own on public.review_events
  for select to authenticated
  using (space_id in (select private.space_ids_for_user()));

create policy review_events_insert_own on public.review_events
  for insert to authenticated
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.review_events from public, anon, authenticated;
grant select, insert on table public.review_events to authenticated;

insert into public.learning_enrolments (space_id, highlight_id, status, enrolled_at, created_at, updated_at)
select
  rc.space_id,
  rc.highlight_id,
  case when bool_or(not rc.muted) then 'active' else 'paused' end,
  min(rc.created_at),
  min(rc.created_at),
  max(rc.updated_at)
from public.recall_cards rc
where rc.highlight_id is not null
  and rc.deleted_at is null
group by rc.space_id, rc.highlight_id
on conflict do nothing;

insert into public.learning_enrolments (space_id, note_id, status, enrolled_at, created_at, updated_at)
select
  rc.space_id,
  rc.note_id,
  case when bool_or(not rc.muted) then 'active' else 'paused' end,
  min(rc.created_at),
  min(rc.created_at),
  max(rc.updated_at)
from public.recall_cards rc
where rc.note_id is not null
  and rc.deleted_at is null
group by rc.space_id, rc.note_id
on conflict do nothing;

insert into public.review_events (
  id,
  space_id,
  client_event_id,
  mode,
  highlight_id,
  note_id,
  card_id,
  rating,
  surface,
  reviewed_at,
  client_reviewed_at,
  received_at,
  duration_ms,
  result_snapshot,
  sync_seq,
  sync_xid,
  created_at
)
select
  rl.id,
  rl.space_id,
  rl.client_event_id,
  case when rc.mode = 'passive_resurface' then 'rediscover' else 'recall' end,
  rc.highlight_id,
  rc.note_id,
  case when rc.mode = 'passive_resurface' then null else rl.card_id end,
  case when rc.mode = 'passive_resurface' then null else rl.rating end,
  null,
  rl.reviewed_at,
  rl.client_reviewed_at,
  rl.created_at,
  case
    when rl.review_duration_ms is null then null
    else least(3600000, greatest(0, rl.review_duration_ms))
  end,
  rl.result_snapshot,
  rl.sync_seq,
  rl.sync_xid,
  rl.created_at
from public.review_logs rl
join public.recall_cards rc
  on rc.id = rl.card_id
  and rc.space_id = rl.space_id
on conflict (space_id, client_event_id) do nothing;

drop table public.review_logs;

delete from public.recall_cards
where mode = 'passive_resurface';

alter table public.recall_cards
  alter column mode set default 'cloze';

alter table public.recall_cards
  drop constraint if exists recall_cards_mode_check;

alter table public.recall_cards
  add constraint recall_cards_mode_check check (mode in ('cloze', 'qa'));

alter table public.recall_cards
  drop constraint if exists recall_cards_subject_check;

alter table public.recall_cards
  add constraint recall_cards_subject_check check (num_nonnulls(highlight_id, note_id) = 1);

alter table public.sync_ops
  drop constraint if exists sync_ops_op_kind_check;

alter table public.sync_ops
  add constraint sync_ops_op_kind_check check (
    op_kind in (
      'project.create',
      'project.update',
      'project.delete',
      'project.items.add',
      'project.items.remove',
      'highlight.create',
      'highlight.standalone.create',
      'highlight.standalone.update',
      'document.triage',
      'document.update_progress',
      'document.delete',
      'note.upsert',
      'recall.review',
      'capture.create',
      'learning.enrolment.set',
      'learning.enrolment.bulk_pause',
      'project.learning_pause.set',
      'review.event.record'
    )
  );
