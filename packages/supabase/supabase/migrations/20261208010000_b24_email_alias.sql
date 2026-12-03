alter table public.projects
  add column if not exists email_alias text;

alter table public.projects
  drop constraint if exists projects_email_alias_check;

alter table public.projects
  add constraint projects_email_alias_check
    check (email_alias is null or email_alias ~ '^[a-z0-9][a-z0-9-]{0,31}$');

create unique index if not exists projects_space_email_alias_uidx
  on public.projects (space_id, email_alias)
  where email_alias is not null and deleted_at is null;

create or replace function public.discard_claimed_capture_event(
  p_space_id uuid,
  p_event_id uuid,
  p_claim_token uuid
)
returns setof public.capture_events
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not private.space_is_entitled(p_space_id) then
    raise exception 'Forbidden' using errcode = '42501';
  end if;

  return query
  update public.capture_events ce
     set state = 'discarded',
         completed_at = null,
         claim_token = null,
         lease_expires_at = null
   where ce.id = p_event_id
     and ce.space_id = p_space_id
     and ce.state = 'processing'
     and ce.claim_token = p_claim_token
  returning ce.*;
end;
$$;

revoke all on function public.discard_claimed_capture_event(uuid, uuid, uuid) from public, anon;
grant execute on function public.discard_claimed_capture_event(uuid, uuid, uuid) to authenticated;
