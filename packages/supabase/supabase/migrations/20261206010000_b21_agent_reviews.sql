-- B21/S1: Agent observed review evidence, pending_agent_reviews, and 9-column recall_cards FSRS update grant.

alter table public.review_events
  add column grant_id uuid,
  add column evidence jsonb;

alter table public.review_events
  add constraint review_events_space_id_id_key unique (space_id, id);

alter table public.review_events
  add constraint review_events_agent_mode_check check (
    grant_id is null
    or (mode <> 'rediscover' and (mode <> 'exposure' or surface = 'agent'))
  );

alter table public.review_events
  add constraint review_events_agent_evidence_check check (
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
  );

create index review_events_grant_idx
  on public.review_events (space_id, grant_id)
  where grant_id is not null;

alter table public.review_events
  add constraint review_events_grant_fkey foreign key (space_id, grant_id)
  references public.agent_grants (space_id, id) on delete set null (grant_id);

create table public.pending_agent_reviews (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  grant_id uuid not null,
  client_event_id uuid not null,
  card_id uuid not null,
  highlight_id uuid,
  note_id uuid,
  proposed_rating smallint not null,
  reviewed_at timestamptz not null,
  duration_ms integer,
  evidence jsonb not null,
  status text not null default 'pending',
  resolved_rating smallint,
  resolved_event_id uuid,
  resolved_at timestamptz,
  expires_at timestamptz not null default (now() + interval '30 days'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint pending_agent_reviews_pkey primary key (id),
  constraint pending_agent_reviews_client_event_key unique (space_id, client_event_id),
  constraint pending_agent_reviews_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint pending_agent_reviews_grant_fkey foreign key (space_id, grant_id) references public.agent_grants (space_id, id) on delete cascade,
  constraint pending_agent_reviews_card_fkey foreign key (space_id, card_id) references public.recall_cards (space_id, id) on delete cascade,
  constraint pending_agent_reviews_highlight_fkey foreign key (space_id, highlight_id) references public.highlights (space_id, id) on delete cascade,
  constraint pending_agent_reviews_note_fkey foreign key (space_id, note_id) references public.notes (space_id, id) on delete cascade,
  constraint pending_agent_reviews_resolved_event_fkey foreign key (space_id, resolved_event_id) references public.review_events (space_id, id) on delete set null (resolved_event_id),
  constraint pending_agent_reviews_subject_check check (num_nonnulls(highlight_id, note_id) = 1),
  constraint pending_agent_reviews_proposed_rating_check check (proposed_rating between 1 and 4),
  constraint pending_agent_reviews_duration_check check (duration_ms is null or duration_ms between 0 and 3600000),
  constraint pending_agent_reviews_evidence_check check (
    jsonb_typeof(evidence) = 'object'
    and length(trim(coalesce(evidence->>'prompt', ''))) > 0
    and length(trim(coalesce(evidence->>'userResponse', ''))) > 0
    and length(trim(coalesce(evidence->>'rationale', ''))) > 0
    and (evidence->>'confidence') = 'unclear'
  ),
  constraint pending_agent_reviews_status_check check (
    (status = 'pending' and resolved_rating is null and resolved_event_id is null and resolved_at is null)
    or (status in ('accepted', 'adjusted') and resolved_rating between 1 and 4 and resolved_event_id is not null and resolved_at is not null)
    or (status = 'dismissed' and resolved_rating is null and resolved_event_id is null and resolved_at is not null)
  ),
  constraint pending_agent_reviews_expiry_check check (expires_at > created_at)
);

create index pending_agent_reviews_space_status_idx
  on public.pending_agent_reviews (space_id, status, expires_at, created_at desc);
create index pending_agent_reviews_grant_idx
  on public.pending_agent_reviews (space_id, grant_id, created_at desc);
create index pending_agent_reviews_card_idx
  on public.pending_agent_reviews (space_id, card_id);

alter table public.pending_agent_reviews enable row level security;
alter table public.pending_agent_reviews force row level security;

create policy pending_agent_reviews_space_select on public.pending_agent_reviews
  for select to authenticated
  using (space_id in (select private.space_ids_for_user()));

create policy pending_agent_reviews_space_update on public.pending_agent_reviews
  for update to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.pending_agent_reviews from public, anon, authenticated, almetia_agent;
grant select, update on table public.pending_agent_reviews to authenticated;
grant select, insert on table public.pending_agent_reviews to almetia_agent;

create trigger pending_agent_reviews_set_updated_at
  before update on public.pending_agent_reviews
  for each row execute function util.set_updated_at();

create or replace function private.grant_recall_write_subject_created_at(
  target_highlight_id uuid,
  target_note_id uuid
)
returns timestamptz
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when target_highlight_id is not null and target_note_id is null then (
      select h.created_at
      from public.highlights h
      where h.id = target_highlight_id
        and h.deleted_at is null
        and h.space_id in (select private.space_ids_for_user())
        and h.id in (select private.grant_highlight_ids('recall:write'))
    )
    when target_note_id is not null and target_highlight_id is null then (
      select n.created_at
      from public.notes n
      where n.id = target_note_id
        and n.deleted_at is null
        and n.space_id in (select private.space_ids_for_user())
        and n.id in (select private.grant_note_ids('recall:write'))
    )
    else null
  end
$$;

create or replace function private.grant_recall_write_card_matches(
  target_space_id uuid,
  target_card_id uuid,
  target_highlight_id uuid,
  target_note_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.recall_cards rc
    where rc.id = target_card_id
      and rc.space_id = target_space_id
      and rc.deleted_at is null
      and rc.space_id in (select private.space_ids_for_user())
      and rc.highlight_id is not distinct from target_highlight_id
      and rc.note_id is not distinct from target_note_id
      and (
        rc.highlight_id in (select private.grant_highlight_ids('recall:write'))
        or rc.note_id in (select private.grant_note_ids('recall:write'))
      )
  )
$$;

revoke all on function private.grant_recall_write_subject_created_at(uuid, uuid) from public, anon, authenticated;
revoke all on function private.grant_recall_write_card_matches(uuid, uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function private.grant_recall_write_subject_created_at(uuid, uuid) to almetia_agent;
grant execute on function private.grant_recall_write_card_matches(uuid, uuid, uuid, uuid) to almetia_agent;

grant insert (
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
  grant_id,
  evidence
) on table public.review_events to almetia_agent;

create policy review_events_agent_insert on public.review_events
  for insert to almetia_agent
  with check (
    space_id in (select private.space_ids_for_user())
    and grant_id = (select private.current_grant_id())
    and mode in ('recall', 'reflect', 'exposure')
    and (mode <> 'exposure' or surface = 'agent')
    and (
      mode <> 'recall'
      or (
        evidence is not null
        and (evidence->>'confidence') = 'clear'
        and private.grant_recall_write_card_matches(space_id, card_id, highlight_id, note_id)
      )
    )
    and (
      highlight_id in (select private.grant_highlight_ids('recall:write'))
      or note_id in (select private.grant_note_ids('recall:write'))
    )
  );

create policy review_events_entitled_agent_insert on public.review_events
  as restrictive for insert to almetia_agent
  with check (private.space_is_entitled(space_id));

create trigger review_events_audit_agent_write
  after insert on public.review_events
  for each row execute function private.audit_agent_write();

grant update (
  due_at,
  stability,
  difficulty,
  elapsed_days,
  scheduled_days,
  reps,
  lapses,
  state,
  last_review_at
) on table public.recall_cards to almetia_agent;

create policy recall_cards_agent_update on public.recall_cards
  for update to almetia_agent
  using (
    space_id in (select private.space_ids_for_user())
    and deleted_at is null
    and (
      highlight_id in (select private.grant_highlight_ids('recall:write'))
      or note_id in (select private.grant_note_ids('recall:write'))
    )
  )
  with check (
    space_id in (select private.space_ids_for_user())
    and deleted_at is null
    and (
      highlight_id in (select private.grant_highlight_ids('recall:write'))
      or note_id in (select private.grant_note_ids('recall:write'))
    )
  );

create policy recall_cards_entitled_agent_update on public.recall_cards
  as restrictive for update to almetia_agent
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));

create trigger recall_cards_audit_agent_write
  after update on public.recall_cards
  for each row execute function private.audit_agent_write();

create policy pending_agent_reviews_agent_select on public.pending_agent_reviews
  for select to almetia_agent
  using (
    space_id in (select private.space_ids_for_user())
    and grant_id = (select private.current_grant_id())
    and (
      highlight_id in (select private.grant_highlight_ids('recall:read'))
      or note_id in (select private.grant_note_ids('recall:read'))
      or highlight_id in (select private.grant_highlight_ids('recall:write'))
      or note_id in (select private.grant_note_ids('recall:write'))
    )
  );

create policy pending_agent_reviews_agent_insert on public.pending_agent_reviews
  for insert to almetia_agent
  with check (
    space_id in (select private.space_ids_for_user())
    and grant_id = (select private.current_grant_id())
    and status = 'pending'
    and private.grant_recall_write_card_matches(space_id, card_id, highlight_id, note_id)
  );

create policy pending_agent_reviews_entitled_agent_insert on public.pending_agent_reviews
  as restrictive for insert to almetia_agent
  with check (private.space_is_entitled(space_id));

create policy pending_agent_reviews_entitled_owner_update on public.pending_agent_reviews
  as restrictive for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));

create trigger pending_agent_reviews_audit_agent_write
  after insert on public.pending_agent_reviews
  for each row execute function private.audit_agent_write();

create or replace function private.enforce_review_client_event_uniqueness()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  is_agent boolean := current_setting('role', true) = 'almetia_agent';
  existing_pending record;
begin
  perform pg_advisory_xact_lock(
    hashtextextended(new.space_id::text || ':' || new.client_event_id::text, 0)
  );

  if tg_table_name = 'pending_agent_reviews' then
    if exists (
      select 1
      from public.review_events re
      where re.space_id = new.space_id
        and re.client_event_id = new.client_event_id
    ) then
      raise exception 'client_event_id already exists in review_events'
        using errcode = '23505';
    end if;
    return new;
  end if;

  if tg_table_name = 'review_events' then
    select
      p.grant_id,
      p.card_id,
      p.evidence,
      p.status,
      p.resolved_event_id,
      p.expires_at
    into existing_pending
    from public.pending_agent_reviews p
    where p.space_id = new.space_id
      and p.client_event_id = new.client_event_id
    limit 1;

    if found then
      if is_agent
        or existing_pending.status <> 'pending'
        or existing_pending.resolved_event_id is not null
        or existing_pending.expires_at <= now()
        or new.mode <> 'recall'
        or new.grant_id is distinct from existing_pending.grant_id
        or new.card_id is distinct from existing_pending.card_id
        or new.evidence is distinct from existing_pending.evidence
      then
        raise exception 'client_event_id already reserved in pending_agent_reviews'
          using errcode = '23505';
      end if;
    end if;
    return new;
  end if;

  return new;
end;
$$;

revoke all on function private.enforce_review_client_event_uniqueness() from public, anon, authenticated, almetia_agent;

create trigger review_events_client_event_uniqueness
  before insert on public.review_events
  for each row execute function private.enforce_review_client_event_uniqueness();

create trigger pending_agent_reviews_client_event_uniqueness
  before insert on public.pending_agent_reviews
  for each row execute function private.enforce_review_client_event_uniqueness();
