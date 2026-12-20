do $$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'almetia_agent') then
    create role almetia_agent nologin noinherit;
  end if;
end
$$;

grant almetia_agent to postgres;
grant usage on schema public, util, extensions, private to almetia_agent;
revoke all on table private.api_tokens from almetia_agent;
grant usage, select on sequence util.sync_seq_counter to almetia_agent;
grant execute on function util.next_sync_seq() to almetia_agent;
grant execute on function private.space_ids_for_user(), private.space_is_entitled(uuid) to almetia_agent;

create table public.agent_grants (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  label text not null,
  api_token_id uuid,
  oauth_client_id text,
  scope_kind text not null default 'selected_projects',
  operations text[] not null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint agent_grants_pkey primary key (id),
  constraint agent_grants_space_id_id_key unique (space_id, id),
  constraint agent_grants_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint agent_grants_api_token_id_fkey foreign key (space_id, api_token_id) references private.api_tokens (space_id, id) on delete cascade,
  constraint agent_grants_oauth_client_id_fkey foreign key (oauth_client_id) references private.oauth_clients (client_id) on delete cascade,
  constraint agent_grants_credential_check check (num_nonnulls(api_token_id, oauth_client_id) = 1),
  constraint agent_grants_label_check check (char_length(label) between 1 and 120),
  constraint agent_grants_scope_check check (scope_kind in ('selected_projects', 'entire_library')),
  constraint agent_grants_operations_check check (
    cardinality(operations) > 0
    and operations <@ array[
      'space:read', 'space:write',
      'documents:read', 'documents:write', 'documents:archive',
      'highlights:read', 'highlights:write',
      'recall:read', 'recall:write',
      'brain:read', 'brain:write',
      'projects:read', 'projects:write',
      'capture:read', 'capture:write', 'source:read'
    ]::text[]
  ),
  constraint agent_grants_expiry_check check (expires_at > created_at and expires_at <= created_at + interval '365 days')
);

create unique index agent_grants_api_token_uidx
  on public.agent_grants (api_token_id)
  where api_token_id is not null and revoked_at is null;
create unique index agent_grants_oauth_client_uidx
  on public.agent_grants (space_id, oauth_client_id)
  where oauth_client_id is not null and revoked_at is null;

create index agent_grants_api_token_idx on public.agent_grants (space_id, api_token_id);
create index agent_grants_oauth_client_idx on public.agent_grants (oauth_client_id);

alter table public.agent_grants enable row level security;
alter table public.agent_grants force row level security;

create policy agent_grants_space_all on public.agent_grants
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.agent_grants from public, anon, authenticated, almetia_agent;
grant select, insert on table public.agent_grants to authenticated;
grant update (label, expires_at, revoked_at) on table public.agent_grants to authenticated;

create trigger agent_grants_set_updated_at
  before update on public.agent_grants
  for each row execute function util.set_updated_at();

create table public.agent_grant_projects (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null,
  grant_id uuid not null,
  project_id uuid not null,
  created_at timestamptz not null default now(),
  constraint agent_grant_projects_membership_key unique (space_id, grant_id, project_id),
  constraint agent_grant_projects_space_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint agent_grant_projects_grant_fkey foreign key (space_id, grant_id) references public.agent_grants (space_id, id) on delete cascade,
  constraint agent_grant_projects_project_fkey foreign key (space_id, project_id) references public.projects (space_id, id) on delete cascade
);

create index agent_grant_projects_project_idx on public.agent_grant_projects (space_id, project_id);

alter table public.agent_grant_projects enable row level security;
alter table public.agent_grant_projects force row level security;

create policy agent_grant_projects_space_all on public.agent_grant_projects
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.agent_grant_projects from public, anon, authenticated, almetia_agent;
grant select, insert, delete on table public.agent_grant_projects to authenticated;

alter table public.capture_events
  add constraint capture_events_grant_fkey foreign key (space_id, grant_id)
  references public.agent_grants (space_id, id) deferrable initially deferred;

create index capture_events_grant_idx on public.capture_events (space_id, grant_id) where grant_id is not null;

create table public.agent_grant_events (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  grant_id uuid not null,
  kind text not null,
  door text,
  outcome text,
  table_name text,
  row_id uuid,
  operation text,
  occurred_at timestamptz not null default now(),
  constraint agent_grant_events_pkey primary key (id),
  constraint agent_grant_events_grant_fkey foreign key (space_id, grant_id) references public.agent_grants (space_id, id) on delete cascade,
  constraint agent_grant_events_kind_check check (
    (
      kind = 'call'
      and door is not null
      and outcome is not null and outcome in ('allowed', 'denied')
      and num_nonnulls(table_name, row_id, operation) = 0
    )
    or (
      kind = 'write'
      and num_nonnulls(door, outcome) = 0
      and table_name is not null
      and row_id is not null
      and operation is not null and operation in ('insert', 'update')
    )
  )
);

create index agent_grant_events_grant_idx on public.agent_grant_events (space_id, grant_id, occurred_at desc);

alter table public.agent_grant_events enable row level security;
alter table public.agent_grant_events force row level security;

create policy agent_grant_events_space_select on public.agent_grant_events
  for select to authenticated
  using (space_id in (select private.space_ids_for_user()));

revoke all on table public.agent_grant_events from public, anon, authenticated, almetia_agent;
grant select on table public.agent_grant_events to authenticated;

create index agent_grant_events_occurred_idx on public.agent_grant_events (occurred_at);

create or replace function private.purge_expired_agent_grant_events()
returns bigint
language sql
volatile
security definer
set search_path = ''
as $$
  with purged as (
    delete from public.agent_grant_events where occurred_at < now() - interval '90 days'
    returning id
  )
  select count(*) from purged
$$;

revoke all on function private.purge_expired_agent_grant_events() from public, anon, authenticated, almetia_agent;

create or replace function private.current_grant_id()
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select case when current_setting('role', true) = 'almetia_agent'
    then (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'grant_id')::uuid
  end
$$;

create or replace function private.check_grant_project()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  chosen_scope text;
begin
  select scope_kind into chosen_scope from public.agent_grants
  where space_id = new.space_id and id = new.grant_id for update;
  if chosen_scope = 'entire_library' or
    (select count(*) from public.agent_grant_projects where grant_id = new.grant_id and space_id = new.space_id) >= 50 then
    raise exception 'Invalid Project selection for this grant' using errcode = '23514';
  end if;
  return new;
end;
$$;

revoke all on function private.check_grant_project() from public, anon, authenticated, almetia_agent;
create trigger agent_grant_projects_check_scope
  before insert on public.agent_grant_projects
  for each row execute function private.check_grant_project();

create or replace function private.live_agent_scope(required_operation text)
returns table (space_id uuid, scope_kind text)
language sql
rows 1
stable
security definer
set search_path = ''
as $$
  select g.space_id, g.scope_kind
  from public.agent_grants g
  cross join lateral (
    select case required_operation
      when 'documents:read' then array['documents:read','documents:archive','documents:write']
      when 'highlights:read' then array['highlights:read','highlights:write']
      when 'brain:read' then array['brain:read','brain:write']
      when 'recall:read' then array['recall:read','recall:write']
      when 'projects:read' then array['projects:read','projects:write']
      when 'capture:read' then array['capture:read','capture:write']
      else array[required_operation]
    end as scopes
  ) credential
  where g.id = private.current_grant_id()
    and g.space_id in (select private.space_ids_for_user())
    and g.revoked_at is null and g.expires_at > statement_timestamp()
    and required_operation = any(g.operations)
    and (
      exists (
        select 1 from private.api_tokens t
        where t.id = g.api_token_id and t.space_id = g.space_id
          and t.revoked_at is null and (t.expires_at is null or t.expires_at > statement_timestamp())
          and credential.scopes && t.scopes
      ) or exists (
        select 1 from private.oauth_tokens t
        where t.client_id = g.oauth_client_id and t.space_id = g.space_id
          and t.user_id = auth.uid() and t.revoked_at is null and t.expires_at > statement_timestamp()
          and credential.scopes && t.scopes
          and t.id = (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'token_id')::uuid
      )
    )
$$;

revoke all on function private.live_agent_scope(text) from public, anon, authenticated;
grant execute on function private.live_agent_scope(text) to almetia_agent;

create or replace function private.granted_project_ids(required_operation text)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select p.id
  from private.live_agent_scope(required_operation) g
  join public.projects p on p.space_id = g.space_id and p.deleted_at is null
  where g.scope_kind = 'entire_library' or exists (
    select 1 from public.agent_grant_projects gp
    where gp.space_id = p.space_id and gp.grant_id = (select private.current_grant_id()) and gp.project_id = p.id
  )
$$;

create or replace function private.grant_document_ids(required_operation text)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select d.id
  from private.live_agent_scope(required_operation) g
  join public.documents d on d.space_id = g.space_id
  where d.deleted_at is null and d.reading_status <> 'discarded'
    and (g.scope_kind = 'entire_library' or d.id in (
      select pi.document_id from public.project_items pi
      where pi.project_id in (select id from private.granted_project_ids(required_operation) as shared(id))
        and pi.deleted_at is null and pi.document_id is not null
    ))
$$;

create or replace function private.grant_highlight_ids(required_operation text)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select h.id
  from private.live_agent_scope(required_operation) g
  join public.highlights h on h.space_id = g.space_id
  where h.deleted_at is null and (
    (g.scope_kind = 'entire_library' and h.document_id is null)
    or h.document_id in (select id from private.grant_document_ids(required_operation) as shared(id))
    or (g.scope_kind = 'selected_projects' and h.id in (
      select pi.highlight_id from public.project_items pi
      where pi.project_id in (select id from private.granted_project_ids(required_operation) as shared(id))
        and pi.deleted_at is null and pi.highlight_id is not null
    ))
  )
$$;

create or replace function private.grant_note_ids(required_operation text)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select n.id
  from private.live_agent_scope(required_operation) g
  join public.notes n on n.space_id = g.space_id
  where n.deleted_at is null and (g.scope_kind = 'entire_library' or n.id in (
    select pi.note_id from public.project_items pi
    where pi.project_id in (select id from private.granted_project_ids(required_operation) as shared(id))
      and pi.deleted_at is null and pi.note_id is not null
  ))
$$;

create or replace function public.lock_capture_grant(target_event uuid, expected_claim uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  consent public.agent_grants%rowtype;
  destination uuid;
  credential uuid;
  credential_expires_at timestamptz;
begin
  select g.* into consent
  from public.capture_events ce
  join public.agent_grants g on g.id = ce.grant_id and g.space_id = ce.space_id
  where ce.id = target_event and ce.claim_token = expected_claim and ce.state = 'processing'
    and ce.space_id in (select private.space_ids_for_user()) and not ce.fallback_to_inbox
    and g.revoked_at is null and g.expires_at > clock_timestamp()
    and 'capture:write' = any(g.operations) and private.space_is_entitled(g.space_id)
  for share of g, ce;
  if not found then return null; end if;

  select destination_project_id, grant_token_id into destination, credential from public.capture_events where id = target_event;
  if consent.api_token_id is not null then
    select expires_at into credential_expires_at from private.api_tokens
    where id = consent.api_token_id and space_id = consent.space_id
      and revoked_at is null and (expires_at is null or expires_at > clock_timestamp())
      and 'capture:write' = any(scopes) for share;
  else
    select expires_at into credential_expires_at from private.oauth_tokens
    where id = credential and client_id = consent.oauth_client_id and space_id = consent.space_id and user_id = auth.uid()
      and revoked_at is null and expires_at > clock_timestamp() and 'capture:write' = any(scopes) for share;
  end if;
  if not found then return null; end if;

  if destination is not null then
    perform 1 from public.projects
    where id = destination and space_id = consent.space_id and deleted_at is null for share;
    if not found then return null; end if;
  end if;
  if consent.scope_kind = 'selected_projects' then
    perform 1 from public.agent_grant_projects
    where space_id = consent.space_id and grant_id = consent.id and project_id = destination for share;
    if not found then return null; end if;
  end if;
  if least(consent.expires_at, credential_expires_at) <= clock_timestamp() then return null; end if;
  return consent.scope_kind;
end;
$$;

revoke all on function public.lock_capture_grant(uuid, uuid) from public, anon, almetia_agent;
grant execute on function public.lock_capture_grant(uuid, uuid) to authenticated;

create or replace function private.highlight_from_unread_none_document(target_highlight_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.highlights h
    join public.documents d
      on d.space_id = h.space_id
     and d.id = h.document_id
     and d.deleted_at is null
    where h.id = target_highlight_id
      and h.deleted_at is null
      and h.space_id in (select private.space_ids_for_user())
      and (
        h.id in (select private.grant_highlight_ids('recall:read'))
        or h.id in (select private.grant_highlight_ids('highlights:read'))
      )
      and d.brain_status = 'none'
      and d.reading_status <> 'archived'
  )
$$;

create or replace function private.highlight_search_eligible(target_highlight_id uuid, search_scope text)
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
      and h.id in (select private.grant_highlight_ids('brain:read'))
      and (
        h.document_id is null
        or (
          d.id is not null
          and d.deleted_at is null
          and case search_scope
            when 'evergreen' then d.brain_status = 'evergreen'
            when 'all' then d.reading_status <> 'discarded'
            else false
          end
        )
      )
  )
$$;

create or replace function private.document_search_eligible(target_document_id uuid, search_scope text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.documents d
    where d.id = target_document_id
      and d.deleted_at is null
      and d.space_id in (select private.space_ids_for_user())
      and d.id in (select private.grant_document_ids('source:read'))
      and d.id in (select private.grant_document_ids('brain:read'))
      and case search_scope
        when 'evergreen' then d.brain_status = 'evergreen'
        when 'all' then d.reading_status <> 'discarded'
        else false
      end
  )
$$;

create or replace function private.library_eligible_document_ids(
  allowed_reading_statuses text[],
  allowed_brain_statuses text[]
)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select d.id from public.documents d
  where d.id in (select private.grant_document_ids('source:read'))
    and (d.id in (select private.grant_document_ids('documents:read'))
      or d.id in (select private.grant_document_ids('brain:read')))
    and (
      allowed_reading_statuses is null
      or d.reading_status = any(allowed_reading_statuses)
    )
    and (
      allowed_brain_statuses is null
      or d.brain_status = any(allowed_brain_statuses)
    )
$$;

create or replace function private.library_eligible_highlights(
  allowed_reading_statuses text[],
  allowed_brain_statuses text[],
  required_origin text,
  required_provenance text
)
returns table (
  highlight_id uuid,
  highlight_text text,
  highlight_note text
)
language sql
stable
security definer
set search_path = ''
as $$
  select h.id, h.text, coalesce(h.note, '')
  from public.highlights h
  left join public.documents d on d.space_id = h.space_id and d.id = h.document_id
  where (h.id in (select private.grant_highlight_ids('brain:read'))
      or h.id in (select private.grant_highlight_ids('highlights:read')))
    and (
      required_origin is null
      or (required_origin = 'document' and h.document_id is not null)
      or (required_origin = 'standalone' and h.document_id is null)
    )
    and (
      required_provenance is null
      or h.provenance = required_provenance
    )
    and (
      h.document_id is null
      or (
        d.id is not null
        and d.deleted_at is null
        and (
          d.id not in (select private.grant_document_ids('documents:read'))
          or (
            (
              allowed_reading_statuses is null
              or d.reading_status = any(allowed_reading_statuses)
            )
            and (
              allowed_brain_statuses is null
              or d.brain_status = any(allowed_brain_statuses)
            )
          )
        )
      )
    )
$$;

create or replace function private.library_visibility_digest(requested_ops text[])
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_role text := current_setting('role', true);
  v_space_id uuid;
  v_grant_id uuid;
  v_ops text[];
  v_project_pairs text;
  v_member_state text;
begin
  select s.id into v_space_id
  from public.spaces s
  where s.id in (select private.space_ids_for_user())
  limit 1;

  if v_space_id is null then
    return null;
  end if;

  if v_role = 'almetia_agent' then
    v_grant_id := private.current_grant_id();
    if v_grant_id is null then
      return null;
    end if;

    select array_agg(distinct req.op order by req.op) into v_ops
    from unnest(requested_ops) as req(op)
    where exists (select 1 from private.live_agent_scope(req.op));

    if v_ops is null then
      return null;
    end if;

    select coalesce(
      string_agg(op || ':' || pid::text, ',' order by op, pid),
      ''
    )
    into v_project_pairs
    from (
      select distinct req.op, gp.pid
      from unnest(coalesce(requested_ops, array[]::text[])) as req(op)
      cross join lateral private.granted_project_ids(req.op) as gp(pid)
    ) pairs;

    select
      count(*) filter (where pi.deleted_at is null and p.deleted_at is null)::text
      || ':'
      || coalesce(max(pi.sync_seq), 0)::text
    into v_member_state
    from public.project_items pi
    join public.projects p
      on p.space_id = pi.space_id
     and p.id = pi.project_id
    where pi.space_id = v_space_id and pi.project_id in (
      select gp.pid from unnest(v_ops) as req(op)
      cross join lateral private.granted_project_ids(req.op) as gp(pid)
    );

    return encode(
      pg_catalog.sha256(
        pg_catalog.convert_to(
          'agent|'
          || v_space_id::text
          || '|'
          || v_grant_id::text
          || '|'
          || array_to_string(
            coalesce(
              (select array_agg(o order by o) from unnest(v_ops) as o),
              array[]::text[]
            ),
            ','
          )
          || '|'
          || v_project_pairs
          || '|'
          || v_member_state,
          'utf8'
        )
      ),
      'hex'
    );
  elsif v_role = 'authenticated' then
    select
      count(*) filter (where deleted_at is null)::text
      || ':'
      || coalesce(max(sync_seq), 0)::text
    into v_member_state
    from (
      select sync_seq, deleted_at from public.projects where space_id = v_space_id
      union all
      select sync_seq, deleted_at from public.project_items where space_id = v_space_id
    ) scoped;

    return encode(
      pg_catalog.sha256(
        pg_catalog.convert_to(
          'owner|'
          || v_space_id::text
          || '|'
          || array_to_string(
            coalesce(
              (select array_agg(distinct o order by o) from unnest(coalesce(requested_ops, array[]::text[])) as o),
              array[]::text[]
            ),
            ','
          )
          || '|'
          || v_member_state,
          'utf8'
        )
      ),
      'hex'
    );
  end if;

  return null;
end;
$$;

create or replace function private.subject_paused_by_project(
  target_highlight_id uuid,
  target_note_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  with subject_projects as (
    select distinct p.id, p.learning_paused
    from public.projects p
    join public.project_items pi
      on pi.space_id = p.space_id
     and pi.project_id = p.id
     and pi.deleted_at is null
    left join public.highlights h
      on h.space_id = p.space_id
     and h.id = target_highlight_id
     and h.deleted_at is null
    left join public.documents d
      on d.space_id = h.space_id
     and d.id = h.document_id
     and d.deleted_at is null
    where p.deleted_at is null
      and p.space_id in (select private.space_ids_for_user())
      and (
        (
          target_highlight_id is not null
          and target_note_id is null
          and target_highlight_id in (select private.grant_highlight_ids('recall:read'))
          and (
            pi.highlight_id = target_highlight_id
            or (d.id is not null and pi.document_id = d.id)
          )
        )
        or (
          target_note_id is not null
          and target_highlight_id is null
          and target_note_id in (select private.grant_note_ids('recall:read'))
          and pi.note_id = target_note_id
        )
      )
  )
  select exists (select 1 from subject_projects where learning_paused)
     and not exists (select 1 from subject_projects where not learning_paused)
$$;

create or replace function private.grant_recall_highlight_links()
returns table (highlight_id uuid, document_id uuid)
language sql
stable
security definer
set search_path = ''
as $$
  select h.id, h.document_id
  from public.highlights h
  where h.deleted_at is null
    and h.space_id in (select private.space_ids_for_user())
    and h.id in (select private.grant_highlight_ids('recall:read'))
$$;

create or replace function private.record_grant_call(door_name text, call_outcome text)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  insert into public.agent_grant_events (space_id, grant_id, kind, door, outcome)
  select g.space_id, g.id, 'call', door_name, call_outcome
  from public.agent_grants g
  where g.id = private.current_grant_id()
    and g.space_id in (select private.space_ids_for_user())
$$;

create or replace function private.audit_agent_write()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  acting_grant uuid := private.current_grant_id();
begin
  if acting_grant is not null then
    insert into public.agent_grant_events (space_id, grant_id, kind, table_name, row_id, operation)
    values (new.space_id, acting_grant, 'write', tg_table_name, new.id, lower(tg_op));
  end if;
  return new;
end;
$$;

revoke all on function private.current_grant_id() from public, anon, authenticated;
revoke all on function private.granted_project_ids(text) from public, anon;
revoke all on function private.grant_document_ids(text) from public, anon;
revoke all on function private.grant_highlight_ids(text) from public, anon;
revoke all on function private.grant_note_ids(text) from public, anon;
revoke all on function private.highlight_from_unread_none_document(uuid) from public, anon, authenticated;
revoke all on function private.highlight_search_eligible(uuid, text) from public, anon, authenticated;
revoke all on function private.document_search_eligible(uuid, text) from public, anon, authenticated;
revoke all on function private.subject_paused_by_project(uuid, uuid) from public, anon, authenticated;
revoke all on function private.grant_recall_highlight_links() from public, anon, authenticated;
revoke all on function private.record_grant_call(text, text) from public, anon, authenticated;
revoke all on function private.audit_agent_write() from public, anon, authenticated;
grant execute on function private.current_grant_id() to almetia_agent;
grant execute on function private.granted_project_ids(text) to almetia_agent;
grant execute on function private.grant_document_ids(text) to almetia_agent;
grant execute on function private.grant_highlight_ids(text) to almetia_agent;
grant execute on function private.grant_note_ids(text) to almetia_agent;
grant execute on function private.highlight_from_unread_none_document(uuid) to almetia_agent;
grant execute on function private.highlight_search_eligible(uuid, text) to almetia_agent;
grant execute on function private.document_search_eligible(uuid, text) to almetia_agent;
grant execute on function private.subject_paused_by_project(uuid, uuid) to almetia_agent;
grant execute on function private.grant_recall_highlight_links() to almetia_agent;
grant execute on function private.record_grant_call(text, text) to almetia_agent;

grant select on table public.projects to almetia_agent;
create policy projects_agent_select on public.projects
  for select to almetia_agent
  using (
    space_id in (select private.space_ids_for_user())
    and id in (select private.granted_project_ids('projects:read'))
  );

grant select, insert on table public.project_items to almetia_agent;
grant update (deleted_at) on table public.project_items to almetia_agent;
create policy project_items_agent_select on public.project_items
  for select to almetia_agent
  using (
    space_id in (select private.space_ids_for_user())
    and project_id in (select private.granted_project_ids('projects:read'))
  );
create policy project_items_agent_insert on public.project_items
  for insert to almetia_agent
  with check (
    space_id in (select private.space_ids_for_user())
    and project_id in (select private.granted_project_ids('projects:write'))
    and (
      document_id in (select private.grant_document_ids('documents:read'))
      or highlight_id in (select private.grant_highlight_ids('highlights:read'))
      or note_id in (select private.grant_note_ids('brain:read'))
    )
  );
create policy project_items_agent_update on public.project_items
  for update to almetia_agent
  using (
    space_id in (select private.space_ids_for_user())
    and project_id in (select private.granted_project_ids('projects:write'))
  )
  with check (project_id in (select private.granted_project_ids('projects:write')));

grant select on table public.documents to almetia_agent;
create policy documents_agent_select on public.documents
  for select to almetia_agent
  using (
    space_id in (select private.space_ids_for_user())
    and id in (select private.grant_document_ids('documents:read'))
  );

grant update (reading_status) on public.documents to almetia_agent;
create policy documents_agent_archive on public.documents
  for update to almetia_agent
  using (
    space_id in (select private.space_ids_for_user())
    and id in (select private.grant_document_ids('documents:archive'))
    and private.space_is_entitled(space_id)
  )
  with check (reading_status = 'archived' and id in (select private.grant_document_ids('documents:archive')));

create trigger documents_audit_agent_archive
  after update of reading_status on public.documents
  for each row when (current_setting('role', true) = 'almetia_agent')
  execute function private.audit_agent_write();

grant select on table public.document_snapshots to almetia_agent;
create policy document_snapshots_agent_select on public.document_snapshots
  for select to almetia_agent
  using (
    deleted_at is null and space_id in (select private.space_ids_for_user())
    and document_id in (select private.grant_document_ids('source:read'))
    and (document_id in (select private.grant_document_ids('documents:read'))
      or document_id in (select private.grant_document_ids('brain:read')))
  );

grant select on table public.highlights to almetia_agent;
grant insert (space_id, document_id, text, note, color, location_start, location_end, chapter, anchor, content_hash)
  on table public.highlights to almetia_agent;
grant update (note, color, is_favorite) on table public.highlights to almetia_agent;
create policy highlights_agent_select on public.highlights
  for select to almetia_agent
  using (
    space_id in (select private.space_ids_for_user())
    and id in (select private.grant_highlight_ids('highlights:read'))
  );
create policy highlights_agent_insert on public.highlights
  for insert to almetia_agent
  with check (
    space_id in (select private.space_ids_for_user())
    and document_id in (select private.grant_document_ids('highlights:write'))
  );
create policy highlights_agent_update on public.highlights
  for update to almetia_agent
  using (
    space_id in (select private.space_ids_for_user())
    and id in (select private.grant_highlight_ids('highlights:write'))
  )
  with check (id in (select private.grant_highlight_ids('highlights:write')));

grant select on table public.notes to almetia_agent;
grant update (title, body_markdown) on table public.notes to almetia_agent;
create policy notes_agent_select on public.notes
  for select to almetia_agent
  using (
    space_id in (select private.space_ids_for_user())
    and id in (select private.grant_note_ids('brain:read'))
  );
create policy notes_agent_update on public.notes
  for update to almetia_agent
  using (
    space_id in (select private.space_ids_for_user())
    and id in (select private.grant_note_ids('brain:write'))
  )
  with check (id in (select private.grant_note_ids('brain:write')));

grant select on table public.chunks to almetia_agent;
create policy chunks_agent_select on public.chunks
  for select to almetia_agent
  using (
    deleted_at is null and space_id in (select private.space_ids_for_user())
    and (
      case
        when highlight_id is not null then
          highlight_id in (select private.grant_highlight_ids('brain:read'))
          or highlight_id in (select private.grant_highlight_ids('highlights:read'))
        when note_id is not null then
          note_id in (select private.grant_note_ids('brain:read'))
        else
          document_id in (select private.grant_document_ids('source:read'))
          and (
            document_id in (select private.grant_document_ids('brain:read'))
            or document_id in (select private.grant_document_ids('documents:read'))
          )
      end
    )
  );

grant select on table public.recall_cards to almetia_agent;
create policy recall_cards_agent_select on public.recall_cards
  for select to almetia_agent
  using (
    deleted_at is null and space_id in (select private.space_ids_for_user())
    and (
      highlight_id in (select private.grant_highlight_ids('recall:read'))
      or note_id in (select private.grant_note_ids('recall:read'))
    )
  );

create trigger project_items_audit_agent_write
  after insert or update on public.project_items
  for each row execute function private.audit_agent_write();

create trigger highlights_audit_agent_write
  after insert or update on public.highlights
  for each row execute function private.audit_agent_write();

create trigger notes_audit_agent_write
  after insert or update on public.notes
  for each row execute function private.audit_agent_write();

grant select on table public.knowledge_links to almetia_agent;
create policy knowledge_links_agent_select on public.knowledge_links
  for select to almetia_agent
  using (
    deleted_at is null and space_id in (select private.space_ids_for_user())
    and case from_type
      when 'document' then from_id in (select private.grant_document_ids('brain:read'))
      when 'highlight' then from_id in (select private.grant_highlight_ids('brain:read'))
      when 'note' then from_id in (select private.grant_note_ids('brain:read'))
      else false end
    and case to_type
      when 'document' then to_id in (select private.grant_document_ids('brain:read'))
      when 'highlight' then to_id in (select private.grant_highlight_ids('brain:read'))
      when 'note' then to_id in (select private.grant_note_ids('brain:read'))
      else false end
  );

grant select on table public.learning_enrolments, public.review_events to almetia_agent;

create policy learning_enrolments_agent_select on public.learning_enrolments
  for select to almetia_agent
  using (
    space_id in (select private.space_ids_for_user())
    and (
      highlight_id in (select private.grant_highlight_ids('recall:read'))
      or note_id in (select private.grant_note_ids('recall:read'))
    )
  );

create policy review_events_agent_select on public.review_events
  for select to almetia_agent
  using (
    space_id in (select private.space_ids_for_user())
    and (
      highlight_id in (select private.grant_highlight_ids('recall:read'))
      or note_id in (select private.grant_note_ids('recall:read'))
    )
  );

grant select on table public.capture_events to almetia_agent;
grant insert (space_id, grant_id, provider, idempotency_key, payload_digest, payload, destination_project_id, fallback_to_inbox)
  on table public.capture_events to almetia_agent;

create policy capture_events_agent_select on public.capture_events
  for select to almetia_agent
  using (
    space_id in (select private.space_ids_for_user())
    and grant_id = (select private.current_grant_id())
    and (
      (destination_project_id is null and exists (select 1 from private.live_agent_scope('capture:read') where scope_kind = 'entire_library'))
      or destination_project_id in (select private.granted_project_ids('capture:read'))
    )
    and (result_document_id is null or result_document_id in (select private.grant_document_ids('capture:read')))
    and (result_highlight_id is null or result_highlight_id in (select private.grant_highlight_ids('capture:read')))
    and (result_note_id is null or result_note_id in (select private.grant_note_ids('capture:read')))
  );

create policy capture_events_agent_insert on public.capture_events
  for insert to almetia_agent
  with check (
    space_id in (select private.space_ids_for_user())
    and grant_id = (select private.current_grant_id())
    and not fallback_to_inbox
    and provider in ('web_clip', 'standalone_highlight', 'note')
    and (
      (destination_project_id is null and exists (select 1 from private.live_agent_scope('capture:write') where scope_kind = 'entire_library'))
      or destination_project_id in (select private.granted_project_ids('capture:write'))
    )
  );

create trigger capture_events_audit_agent_write
  after insert or update on public.capture_events
  for each row execute function private.audit_agent_write();

create policy project_items_entitled_agent_insert on public.project_items
  as restrictive for insert to almetia_agent
  with check (private.space_is_entitled(space_id));

create policy highlights_entitled_agent_insert on public.highlights
  as restrictive for insert to almetia_agent
  with check (private.space_is_entitled(space_id));

create policy capture_events_entitled_agent_insert on public.capture_events
  as restrictive for insert to almetia_agent
  with check (private.space_is_entitled(space_id));

create policy agent_grants_entitled_grant_insert on public.agent_grants
  as restrictive for insert to authenticated
  with check (private.space_is_entitled(space_id));

create policy agent_grant_projects_entitled_grant_insert on public.agent_grant_projects
  as restrictive for insert to authenticated
  with check (private.space_is_entitled(space_id));

create policy project_items_entitled_agent_update on public.project_items
  as restrictive for update to almetia_agent
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));

create policy highlights_entitled_agent_update on public.highlights
  as restrictive for update to almetia_agent
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));

create policy notes_entitled_agent_update on public.notes
  as restrictive for update to almetia_agent
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));

create or replace function private.reindex_agent_edit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  searchable text;
  has_multi_chunks boolean;
begin
  if tg_table_name = 'notes' then
    if new.title is not distinct from old.title and new.body_markdown is not distinct from old.body_markdown then
      return new;
    end if;
    searchable := new.title || E'\n\n' || new.body_markdown;
    if new.body_markdown is not distinct from old.body_markdown then
      select exists (
        select 1
        from public.chunks
        where space_id = new.space_id
          and note_id = new.id
          and deleted_at is null
          and chunk_index > 0
      )
      into has_multi_chunks;
      if has_multi_chunks then
        update public.chunks
        set content = left(searchable, 1200), embedding = null
        where space_id = new.space_id
          and note_id = new.id
          and deleted_at is null
          and chunk_index = 0;
        return new;
      end if;
    end if;
    update public.chunks set deleted_at = now()
      where space_id = new.space_id and note_id = new.id and deleted_at is null;
    if char_length(searchable) <= 1200 then
      insert into public.chunks (space_id, note_id, chunk_index, content)
      values (new.space_id, new.id, 0, searchable);
    else
      insert into public.chunks (space_id, note_id, chunk_index, content)
      select
        new.space_id,
        new.id,
        (row_number() over (order by seg.pos) - 1)::int,
        substr(searchable, seg.pos, 1200)
      from generate_series(1, char_length(searchable), 1040) as seg(pos);
    end if;
  else
    if new.note is not distinct from old.note then
      return new;
    end if;
    searchable := new.text || coalesce(E'\n\nNote: ' || nullif(new.note, ''), '');
    update public.chunks set content = searchable, embedding = null
      where space_id = new.space_id and highlight_id = new.id and deleted_at is null;
    if not found then
      insert into public.chunks (space_id, document_id, highlight_id, content)
        values (new.space_id, new.document_id, new.id, searchable);
    end if;
  end if;
  return new;
end;
$$;
revoke all on function private.reindex_agent_edit() from public, anon, authenticated, almetia_agent;

create trigger notes_reindex_agent_edit
  after update of title, body_markdown on public.notes
  for each row when (current_setting('role', true) = 'almetia_agent')
  execute function private.reindex_agent_edit();

create trigger highlights_reindex_agent_edit
  after update of note on public.highlights
  for each row when (current_setting('role', true) = 'almetia_agent')
  execute function private.reindex_agent_edit();

create or replace function private.set_agent_chunk_embedding(
  target_kind text,
  target_id uuid,
  next_embedding extensions.vector(1536)
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if current_setting('role', true) <> 'almetia_agent' then
    raise exception 'almetia_agent role required' using errcode = '42501';
  end if;
  if target_kind = 'note' then
    if not exists (
      select 1
      from public.notes n
      where n.id = target_id
        and n.deleted_at is null
        and n.space_id in (select private.space_ids_for_user())
        and n.id in (select private.grant_note_ids('brain:write'))
        and private.space_is_entitled(n.space_id)
    ) then
      raise exception 'note write denied' using errcode = '42501';
    end if;
    update public.chunks
    set embedding = next_embedding
    where space_id in (select private.space_ids_for_user())
      and note_id = target_id
      and deleted_at is null;
  elsif target_kind = 'highlight' then
    if not exists (
      select 1
      from public.highlights h
      where h.id = target_id
        and h.deleted_at is null
        and h.space_id in (select private.space_ids_for_user())
        and h.id in (select private.grant_highlight_ids('highlights:write'))
        and private.space_is_entitled(h.space_id)
    ) then
      raise exception 'highlight write denied' using errcode = '42501';
    end if;
    update public.chunks
    set embedding = next_embedding
    where space_id in (select private.space_ids_for_user())
      and highlight_id = target_id
      and deleted_at is null;
  else
    raise exception 'unsupported target_kind: %', target_kind using errcode = '22023';
  end if;
end;
$$;
revoke all on function private.set_agent_chunk_embedding(text, uuid, extensions.vector) from public, anon, authenticated;
grant execute on function private.set_agent_chunk_embedding(text, uuid, extensions.vector) to almetia_agent;

create or replace function private.replace_agent_note_chunks(
  target_note_id uuid,
  chunk_items jsonb
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_space_id uuid;
  v_count int;
begin
  if current_setting('role', true) <> 'almetia_agent' then
    raise exception 'almetia_agent role required' using errcode = '42501';
  end if;
  select n.space_id
  into v_space_id
  from public.notes n
  where n.id = target_note_id
    and n.deleted_at is null
    and n.space_id in (select private.space_ids_for_user())
    and n.id in (select private.grant_note_ids('brain:write'))
    and private.space_is_entitled(n.space_id)
  for update;
  if v_space_id is null then
    raise exception 'note write denied' using errcode = '42501';
  end if;
  if chunk_items is null or jsonb_typeof(chunk_items) <> 'array' then
    raise exception 'chunk_items must be a JSON array' using errcode = '22023';
  end if;
  v_count := jsonb_array_length(chunk_items);
  if v_count < 1 or v_count > 50000 then
    raise exception 'chunk_items length out of range' using errcode = '22023';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(chunk_items) as elem(item)
    where jsonb_typeof(elem.item) <> 'object'
      or elem.item->>'content' is null
      or char_length(elem.item->>'content') > 48000
      or jsonb_typeof(coalesce(elem.item->'anchor', '{}'::jsonb)) <> 'object'
  ) then
    raise exception 'invalid chunk item payload' using errcode = '22023';
  end if;
  with prior as (
    select distinct on (c.content) c.content, c.embedding
    from public.chunks c
    where c.space_id = v_space_id
      and c.note_id = target_note_id
      and c.deleted_at is null
      and c.embedding is not null
    order by c.content, c.chunk_index asc
  ),
  desired as (
    select
      (elem.ord - 1)::int as chunk_index,
      elem.item->>'content' as content,
      coalesce(elem.item->'anchor', '{}'::jsonb) as anchor,
      coalesce(
        nullif(elem.item->>'embedding', '')::extensions.vector(1536),
        p.embedding
      ) as embedding
    from jsonb_array_elements(chunk_items) with ordinality as elem(item, ord)
    left join prior p on p.content = elem.item->>'content'
  ),
  kept as (
    select distinct on (c.chunk_index) c.id, c.chunk_index, d.anchor
    from public.chunks c
    join desired d
      on d.chunk_index = c.chunk_index
     and d.content = c.content
     and (
       (c.embedding is null and d.embedding is null)
       or (
         c.embedding is not null
         and d.embedding is not null
         and c.embedding operator(extensions.=) d.embedding
       )
     )
    where c.space_id = v_space_id
      and c.note_id = target_note_id
      and c.deleted_at is null
    order by c.chunk_index, c.id asc
  ),
  synced_anchors as (
    update public.chunks c
    set anchor = k.anchor
    from kept k
    where c.id = k.id
      and c.anchor is distinct from k.anchor
    returning c.id
  ),
  retired as (
    update public.chunks c
    set deleted_at = now()
    where c.space_id = v_space_id
      and c.note_id = target_note_id
      and c.deleted_at is null
      and c.id not in (select id from kept)
    returning c.id
  )
  insert into public.chunks (space_id, note_id, chunk_index, content, anchor, embedding)
  select
    v_space_id,
    target_note_id,
    d.chunk_index,
    d.content,
    d.anchor,
    d.embedding
  from desired d
  where d.chunk_index not in (select chunk_index from kept)
  order by d.chunk_index;
end;
$$;
revoke all on function private.replace_agent_note_chunks(uuid, jsonb) from public, anon, authenticated;
grant execute on function private.replace_agent_note_chunks(uuid, jsonb) to almetia_agent;

revoke all on function private.library_eligible_document_ids(text[], text[]) from public, anon, authenticated;
grant execute on function private.library_eligible_document_ids(text[], text[]) to almetia_agent;

revoke all on function private.library_eligible_highlights(text[], text[], text, text) from public, anon, authenticated;
grant execute on function private.library_eligible_highlights(text[], text[], text, text) to almetia_agent;

revoke all on function private.library_visibility_digest(text[]) from public, anon;
grant execute on function private.library_visibility_digest(text[]) to authenticated, almetia_agent;
