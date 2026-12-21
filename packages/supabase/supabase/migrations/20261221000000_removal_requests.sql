begin;
set local lock_timeout = '5s';

create table public.removal_requests (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  operation_id uuid not null,
  grant_id uuid,
  token_id uuid,
  action jsonb not null,
  impact jsonb not null,
  preview_key text,
  status text not null default 'pending',
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null default (clock_timestamp() + interval '24 hours'),
  decided_at timestamptz,
  constraint removal_requests_pkey primary key (id),
  constraint removal_requests_operation_key unique nulls not distinct (space_id,grant_id,operation_id),
  constraint removal_requests_space_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint removal_requests_grant_fkey foreign key (space_id,grant_id) references public.agent_grants (space_id,id) on delete cascade,
  constraint removal_requests_source_check check (
    (grant_id is null and token_id is null and preview_key is not null and status='approved')
    or (grant_id is not null and token_id is not null and preview_key is null)
  ),
  constraint removal_requests_outcome_check check (
    (status='pending' and decided_at is null)
    or (status in ('approved','declined','stale','revoked','expired') and decided_at is not null)
  ),
  constraint removal_requests_action_check check (
    action ? 'kind' and action->>'kind' in ('delete_document','delete_highlight','delete_note','end_learning')
    and jsonb_typeof(impact)='object' and expires_at > created_at
  )
);

create index removal_requests_pending_idx on public.removal_requests (space_id,status,created_at desc) where grant_id is not null;
alter table public.removal_requests enable row level security;
alter table public.removal_requests force row level security;
revoke all on table public.removal_requests from public,anon,authenticated,almetia_agent;
grant select,insert on public.removal_requests to authenticated;
grant update (status,decided_at) on public.removal_requests to authenticated;
grant select (id,space_id,operation_id,grant_id,action,status,expires_at) on public.removal_requests to almetia_agent;
grant insert (space_id,operation_id,grant_id,token_id,action) on public.removal_requests to almetia_agent;
create policy removal_owner on public.removal_requests for select to authenticated
  using (space_id in (select private.space_ids_for_user()));
create policy removal_receipt on public.removal_requests for insert to authenticated
  with check (grant_id is null and space_id in (select private.space_ids_for_user()));
create policy removal_decision on public.removal_requests for update to authenticated
  using (grant_id is not null and status='pending' and space_id in (select private.space_ids_for_user()))
  with check (status<>'pending' and space_id in (select private.space_ids_for_user()));
create policy removal_proposal on public.removal_requests for insert to almetia_agent
  with check (grant_id=private.current_grant_id() and space_id in (select private.space_ids_for_user())
    and token_id=(current_setting('request.jwt.claims',true)::jsonb->>'token_id')::uuid
    and status='pending' and private.space_is_entitled(space_id));
create policy removal_status on public.removal_requests for select to almetia_agent
  using (grant_id=private.current_grant_id() and space_id in (select private.space_ids_for_user())
    and exists (select 1 from private.live_agent_scope(case action->>'kind'
      when 'delete_document' then 'documents:archive' when 'delete_note' then 'brain:write'
      when 'delete_highlight' then 'highlights:write' else 'recall:write' end)));

create function util.removal_impact(tenant uuid, action jsonb) returns jsonb
language sql stable set search_path = '' as $$
  with target as (
    select (action->>'documentId')::uuid as doc,
      (coalesce(action->'subject',action)->>'highlightId')::uuid as passage,
      (coalesce(action->'subject',action)->>'noteId')::uuid as note,
      action->>'kind' <> 'end_learning' as deleting
  ), passages as (
    select h.id,h.sync_seq,h.document_id,h.converted_from_document_id
    from public.highlights h,target t where h.space_id=tenant and h.deleted_at is null
      and (h.document_id=t.doc or h.id=t.passage)
  ), subjects as (
    select 'highlight' as kind,id from passages
    union all select 'note',note from target where note is not null
    union all select 'document',doc from target where doc is not null
  ), cards as (
    select c.id,c.sync_seq from public.recall_cards c,target t
    where c.space_id=tenant and c.deleted_at is null and (c.note_id=t.note or c.highlight_id in (select id from passages))
  ), enrolments as (
    select e.id,e.sync_seq from public.learning_enrolments e,target t
    where e.space_id=tenant and e.deleted_at is null and (e.note_id=t.note or e.highlight_id in (select id from passages))
  ), revisions as (
    select concat_ws(':','document',d.id,d.sync_seq) as version from public.documents d,target t
      where d.space_id=tenant and d.id=t.doc and d.deleted_at is null
    union all select concat_ws(':','note',n.id,n.sync_seq) from public.notes n,target t
      where n.space_id=tenant and n.id=t.note and n.deleted_at is null
    union all select concat_ws(':','highlight',id,sync_seq,coalesce(document_id::text,'-'),converted_from_document_id) from passages
    union all select concat_ws(':','card',id,sync_seq) from cards
    union all select concat_ws(':','enrolment',id,sync_seq) from enrolments
    union all select concat_ws(':','grade',p.id) from public.pending_agent_reviews p
      where p.space_id=tenant and p.status='pending' and p.card_id in (select id from cards)
    union all select concat_ws(':','snapshot',s.id,s.sync_seq) from public.document_snapshots s,target t
      where s.space_id=tenant and s.document_id=t.doc and s.deleted_at is null
    union all select concat_ws(':','project',p.id,p.sync_seq) from public.project_items p,target t
      where p.space_id=tenant and t.deleting and p.deleted_at is null
        and (p.document_id=t.doc or p.note_id=t.note or p.highlight_id in (select id from passages))
    union all select concat_ws(':','link',k.id,k.sync_seq) from public.knowledge_links k,target t
      where k.space_id=tenant and t.deleting and k.deleted_at is null
        and ((k.from_type,k.from_id) in (select * from subjects) or (k.to_type,k.to_id) in (select * from subjects))
    union all select concat_ws(':','pin',q.pinned_date,extract(epoch from q.updated_at)) from public.daily_quotes q,target t
      where q.space_id=tenant and t.deleting and (q.note_id=t.note or q.highlight_id in (select id from passages))
  )
  select jsonb_build_object('highlightCount',(select count(*) from passages),'cardCount',(select count(*) from cards),
    'enrolmentCount',(select count(*) from enrolments),
    'rows',jsonb_build_array(encode(sha256(convert_to(coalesce(string_agg(version,',' order by version),''),'UTF8')),'hex')))
  from revisions
$$;
revoke all on function util.removal_impact(uuid,jsonb) from public,anon,almetia_agent;
grant execute on function util.removal_impact(uuid,jsonb) to authenticated;

create function private.lock_removal_access(tenant uuid, agent uuid, credential uuid, action jsonb)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  consent public.agent_grants%rowtype;
  doc uuid := (action->>'documentId')::uuid;
  passage uuid := (coalesce(action->'subject',action)->>'highlightId')::uuid;
  note uuid := (coalesce(action->'subject',action)->>'noteId')::uuid;
  required text[];
  scopes text[];
  deadline timestamptz;
  parent uuid;
begin
  if num_nonnulls(doc,passage,note) <> 1 or tenant not in (select private.space_ids_for_user()) then return false; end if;
  perform 1 from private.oauth_refresh_tokens
    where space_id=tenant and access_token_id=credential for share;
  select * into consent from public.agent_grants where space_id=tenant and id=agent and revoked_at is null for share;
  if not found then return false; end if;
  required := case action->>'kind'
    when 'delete_document' then array['documents:read','documents:archive']
    when 'delete_note' then array['brain:read','brain:write']
    when 'delete_highlight' then array['highlights:read','highlights:write']
    when 'end_learning' then array['recall:read','recall:write',case when note is null then 'highlights:read' else 'brain:read' end]
  end;
  if doc is not null and (action->>'includeHighlights')::boolean then
    required := required || array['highlights:read','highlights:write'];
  end if;
  if required is null or not required <@ consent.operations then return false; end if;
  if consent.api_token_id is not null then
    select t.scopes,t.expires_at into scopes,deadline from private.api_tokens t
      where t.id=credential and t.id=consent.api_token_id and t.space_id=tenant and t.revoked_at is null for share;
  else
    select t.scopes,t.expires_at into scopes,deadline from private.oauth_tokens t
      where t.id=credential and t.client_id=consent.oauth_client_id and t.space_id=tenant
        and t.user_id=auth.uid() and t.revoked_at is null
        and not exists (select 1 from private.oauth_refresh_tokens r where r.access_token_id=t.id
          and (r.consumed_at is not null or r.grant_id<>agent)) for share;
  end if;
  if not found then return false; end if;
  if 'documents:archive'=any(scopes) then scopes:=array_append(scopes,'documents:read'); end if;
  if 'highlights:write'=any(scopes) then scopes:=array_append(scopes,'highlights:read'); end if;
  if 'brain:write'=any(scopes) then scopes:=array_append(scopes,'brain:read'); end if;
  if 'recall:write'=any(scopes) then scopes:=array_append(scopes,'recall:read'); end if;
  if not required <@ scopes then return false; end if;
  if passage is not null then
    select document_id into parent from public.highlights where space_id=tenant and id=passage and deleted_at is null;
    if not found then return false; end if;
  end if;
  if doc is not null and not exists (select 1 from public.documents where id=doc and space_id=tenant
    and deleted_at is null and reading_status<>'discarded') then return false; end if;
  if note is not null and not exists (select 1 from public.notes where id=note and space_id=tenant and deleted_at is null) then return false; end if;
  if parent is not null then
    perform 1 from public.documents where id=parent and space_id=tenant
      and deleted_at is null and reading_status<>'discarded' for share;
    if not found then
      if consent.scope_kind='entire_library' then return false; end if;
      parent:=null;
    end if;
  end if;
  if consent.scope_kind='selected_projects' then
    perform 1 from public.agent_grant_projects g
      join public.projects p on p.space_id=tenant and p.id=g.project_id and p.deleted_at is null
      join public.project_items m on m.space_id=tenant and m.project_id=p.id and m.deleted_at is null
      where g.space_id=tenant and g.grant_id=agent and
        (m.document_id=coalesce(doc,parent) or m.highlight_id=passage or m.note_id=note) for share of g,p,m;
    if not found then return false; end if;
  end if;
  return least(consent.expires_at,deadline)>clock_timestamp();
end;
$$;
revoke all on function private.lock_removal_access(uuid,uuid,uuid,jsonb) from public,anon,authenticated,almetia_agent;

create function util.check_removal_access(request_id uuid) returns boolean
language sql security definer set search_path = '' as $$
  select coalesce((select private.lock_removal_access(r.space_id,r.grant_id,r.token_id,r.action)
    from public.removal_requests r where r.id=request_id and r.space_id in (select private.space_ids_for_user())
      and r.status='pending' and r.grant_id is not null),false)
$$;
revoke all on function util.check_removal_access(uuid) from public,anon,almetia_agent;
grant execute on function util.check_removal_access(uuid) to authenticated;

create function private.stage_removal_request() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.grant_id is not null then
    if new.grant_id is distinct from private.current_grant_id()
      or new.token_id is distinct from (current_setting('request.jwt.claims',true)::jsonb->>'token_id')::uuid
      or not private.lock_removal_access(new.space_id,new.grant_id,new.token_id,new.action)
    then raise exception 'Request unavailable' using errcode='42501'; end if;
    new.impact := util.removal_impact(new.space_id,new.action);
    new.expires_at := least(new.expires_at,(select expires_at from public.agent_grants where id=new.grant_id),
      (select expires_at from private.oauth_tokens where id=new.token_id),
      (select expires_at from private.api_tokens where id=new.token_id));
  end if;
  return new;
end;
$$;
revoke all on function private.stage_removal_request() from public,anon,authenticated,almetia_agent;
create trigger removal_stage before insert on public.removal_requests
  for each row execute function private.stage_removal_request();

create function private.audit_removal_request() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.agent_grant_events (space_id,grant_id,kind,table_name,row_id,operation)
  values (new.space_id,new.grant_id,'write',tg_table_name,new.id,lower(tg_op));
  return new;
end;
$$;
revoke all on function private.audit_removal_request() from public,anon,authenticated,almetia_agent;
create trigger removal_audit after insert or update on public.removal_requests
  for each row when (new.grant_id is not null) execute function private.audit_removal_request();

commit;
