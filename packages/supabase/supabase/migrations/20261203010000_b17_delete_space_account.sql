create or replace function public.delete_space_account()
returns table (
  deleted_user_id uuid,
  deleted_space_id uuid,
  deleted_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := (select auth.uid());
  target_space_id uuid;
  now_ts timestamptz := now();
begin
  if caller_id is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;

  select s.id
    into target_space_id
    from public.spaces s
    where s.owner_id = caller_id
    for update;

  if target_space_id is null then
    raise exception 'Space not found' using errcode = 'P0002';
  end if;

  delete from auth.users au where au.id = caller_id;
  delete from public.users u where u.id = caller_id;

  return query select caller_id, target_space_id, now_ts;
end;
$$;

revoke all on function public.delete_space_account() from public, anon;
grant execute on function public.delete_space_account() to authenticated;
