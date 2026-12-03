-- B31/S1: Non-endorsing semantic Project routing dismissals with composite Space FKs,
-- FORCE RLS, restrictive entitlement writes, and subject-plus-project almetia_agent read-only isolation.

create table public.project_routing_dismissals (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  project_id uuid not null,
  document_id uuid,
  highlight_id uuid,
  dismissed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint project_routing_dismissals_pkey primary key (id),
  constraint project_routing_dismissals_space_id_fkey
    foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint project_routing_dismissals_project_fkey
    foreign key (space_id, project_id) references public.projects (space_id, id) on delete cascade,
  constraint project_routing_dismissals_document_fkey
    foreign key (space_id, document_id) references public.documents (space_id, id) on delete cascade,
  constraint project_routing_dismissals_highlight_fkey
    foreign key (space_id, highlight_id) references public.highlights (space_id, id) on delete cascade,
  constraint project_routing_dismissals_subject_check
    check (num_nonnulls(document_id, highlight_id) = 1)
);

create unique index project_routing_dismissals_document_uidx
  on public.project_routing_dismissals (space_id, document_id, project_id)
  where document_id is not null;

create unique index project_routing_dismissals_highlight_uidx
  on public.project_routing_dismissals (space_id, highlight_id, project_id)
  where highlight_id is not null;

create index project_routing_dismissals_project_idx
  on public.project_routing_dismissals (space_id, project_id);

alter table public.project_routing_dismissals enable row level security;
alter table public.project_routing_dismissals force row level security;

create policy project_routing_dismissals_space_all on public.project_routing_dismissals
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

create policy project_routing_dismissals_entitled_insert on public.project_routing_dismissals
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));

create policy project_routing_dismissals_entitled_delete on public.project_routing_dismissals
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

create policy project_routing_dismissals_agent_select on public.project_routing_dismissals
  for select to almetia_agent
  using (
    space_id in (select private.space_ids_for_user())
    and project_id in (select private.granted_project_ids('projects:read'))
    and (
      (
        document_id is not null
        and document_id in (select private.grant_document_ids('documents:read'))
      )
      or (
        highlight_id is not null
        and highlight_id in (select private.grant_highlight_ids('highlights:read'))
      )
    )
  );

revoke all on table public.project_routing_dismissals from public, anon, authenticated, almetia_agent;
grant select, insert, delete on table public.project_routing_dismissals to authenticated;
grant select on table public.project_routing_dismissals to almetia_agent;

create or replace function private.highlight_routing_eligible(target_highlight_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.highlights h
    left join public.documents d
      on d.space_id = h.space_id
     and d.id = h.document_id
    where h.id = target_highlight_id
      and h.deleted_at is null
      and h.space_id in (select private.space_ids_for_user())
      and h.id in (select private.grant_highlight_ids('highlights:read'))
      and (
        h.document_id is null
        or (
          d.id is not null
          and d.deleted_at is null
          and d.reading_status <> 'discarded'
        )
      )
  )
$$;

revoke all on function private.highlight_routing_eligible(uuid) from public, anon, authenticated;
grant execute on function private.highlight_routing_eligible(uuid) to almetia_agent;
