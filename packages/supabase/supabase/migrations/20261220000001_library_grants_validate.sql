begin;
set local lock_timeout = '5s';

alter table public.agent_grants
  validate constraint agent_grants_scope_check,
  validate constraint agent_grants_operations_check_next;

alter table public.capture_events validate constraint capture_events_grant_fkey;

commit;
