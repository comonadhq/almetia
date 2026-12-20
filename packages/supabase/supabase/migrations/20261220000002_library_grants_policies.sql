begin;
set local lock_timeout = '5s';

lock table public.capture_events in share row exclusive mode;
do $$
begin
  if exists (
    select 1 from public.capture_events ce
    join public.agent_grants g on g.space_id = ce.space_id and g.id = ce.grant_id
    where ce.state in ('received', 'processing') and ce.grant_token_id is null
      and g.oauth_client_id is not null
  ) then
    raise exception 'Drain pending OAuth captures before enforcing credential checks' using errcode = '55000';
  end if;
end;
$$;

alter table public.agent_grants drop constraint agent_grants_operations_check;
alter table public.agent_grants rename constraint agent_grants_operations_check_next to agent_grants_operations_check;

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

revoke update (deleted_at) on public.highlights from almetia_agent;

drop policy chunks_agent_select on public.chunks;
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

drop policy document_snapshots_agent_select on public.document_snapshots;
create policy document_snapshots_agent_select on public.document_snapshots
  for select to almetia_agent
  using (
    deleted_at is null and space_id in (select private.space_ids_for_user())
    and document_id in (select private.grant_document_ids('source:read'))
    and (document_id in (select private.grant_document_ids('documents:read'))
      or document_id in (select private.grant_document_ids('brain:read')))
  );

drop policy recall_cards_agent_select on public.recall_cards;
create policy recall_cards_agent_select on public.recall_cards
  for select to almetia_agent
  using (
    deleted_at is null and space_id in (select private.space_ids_for_user())
    and (
      highlight_id in (select private.grant_highlight_ids('recall:read'))
      or note_id in (select private.grant_note_ids('recall:read'))
    )
  );

drop policy knowledge_links_agent_select on public.knowledge_links;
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

drop policy capture_events_agent_select on public.capture_events;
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

drop policy capture_events_agent_insert on public.capture_events;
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

commit;
