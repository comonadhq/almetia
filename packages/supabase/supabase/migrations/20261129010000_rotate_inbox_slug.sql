create or replace function public.rotate_space_inbox_slug()
returns table (
  id uuid,
  inbox_slug text,
  inbox_slug_rotated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := (select auth.uid());
  target_space_id uuid;
  previous_slug text;
  candidate_slug text;
  rotated_ts timestamptz;
  attempt integer := 0;
  failed_constraint text;
begin
  if caller_id is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;

  select s.id, s.inbox_slug
    into target_space_id, previous_slug
    from public.spaces s
    where s.owner_id = caller_id
    for update;

  if target_space_id is null then
    raise exception 'Space not found' using errcode = 'P0002';
  end if;

  loop
    attempt := attempt + 1;
    candidate_slug := util.generate_inbox();
    if candidate_slug = previous_slug and attempt < 3 then
      continue;
    end if;

    begin
      update public.spaces s
         set inbox_slug = candidate_slug,
             inbox_slug_rotated_at = now()
       where s.id = target_space_id
      returning s.inbox_slug_rotated_at into rotated_ts;
      exit;
    exception
      when unique_violation then
        get stacked diagnostics failed_constraint = constraint_name;
        if failed_constraint = 'spaces_inbox_slug_key' and attempt < 3 then
          continue;
        end if;
        raise;
    end;
  end loop;

  return query select target_space_id, candidate_slug, rotated_ts;
end;
$$;

revoke all on function public.rotate_space_inbox_slug() from public, anon;
grant execute on function public.rotate_space_inbox_slug() to authenticated;
