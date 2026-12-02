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
  grant_id uuid,
  evidence jsonb,
  sync_seq bigint not null default util.next_sync_seq(),
  sync_xid bigint not null default (pg_current_xact_id()::text::bigint),
  created_at timestamptz not null default now(),
  constraint review_events_pkey primary key (id),
  constraint review_events_space_id_id_key unique (space_id, id),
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
  constraint review_events_duration_check check (duration_ms between 0 and 3600000),
  constraint review_events_agent_mode_check check (
    grant_id is null
    or (mode <> 'rediscover' and (mode <> 'exposure' or surface = 'agent'))
  ),
  constraint review_events_agent_evidence_check check (
    grant_id is null
    or mode <> 'recall'
    or (
      evidence is not null
      and jsonb_typeof(evidence) = 'object'
      and length(trim(coalesce(evidence->>'prompt', ''))) > 0
      and length(trim(coalesce(evidence->>'userResponse', ''))) > 0
      and length(trim(coalesce(evidence->>'rationale', ''))) > 0
      and (evidence->>'confidence') in ('clear', 'unclear')
    )
  )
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
create index review_events_grant_idx
  on public.review_events (space_id, grant_id)
  where grant_id is not null;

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
