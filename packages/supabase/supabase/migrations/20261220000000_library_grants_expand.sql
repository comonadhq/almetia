begin;
set local lock_timeout = '5s';

alter table public.agent_grants
  add column scope_kind text not null default 'selected_projects',
  add constraint agent_grants_scope_check check (scope_kind in ('selected_projects', 'entire_library')) not valid,
  add constraint agent_grants_operations_check_next check (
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
  ) not valid;

alter table public.capture_events add column grant_token_id uuid;
alter table public.capture_events alter column grant_token_id set default (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'token_id')::uuid;
alter table public.capture_events
  drop constraint capture_events_grant_fkey,
  add constraint capture_events_grant_fkey foreign key (space_id, grant_id)
    references public.agent_grants (space_id, id) deferrable initially deferred not valid;

commit;
