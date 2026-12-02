create table public.users (
  id uuid not null,
  email text,
  locale text,
  timezone text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint users_pkey primary key (id),
  constraint users_id_fkey foreign key (id) references auth.users (id) on delete cascade
);

alter table public.users enable row level security;
alter table public.users force row level security;

create policy users_select_own on public.users
  for select to authenticated
  using (id = (select auth.uid()));

create policy users_update_own on public.users
  for update to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

revoke all on table public.users from public, anon, authenticated;
grant select on table public.users to authenticated;
grant update (locale, timezone) on table public.users to authenticated;

create trigger users_set_updated_at
  before update on public.users
  for each row execute function util.set_updated_at();

create table public.spaces (
  id uuid not null default gen_random_uuid(),
  owner_id uuid not null,
  name text,
  inbox_slug text not null,
  inbox_slug_rotated_at timestamptz,
  plan text not null default 'trial',
  trial_ends_at timestamptz,
  stripe_customer_id text,
  stripe_subscription_id text,
  stripe_subscription_status text,
  current_period_end timestamptz,
  flags text[] not null default '{}',
  settings jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint spaces_pkey primary key (id),
  constraint spaces_owner_id_key unique (owner_id),
  constraint spaces_owner_id_fkey foreign key (owner_id) references public.users (id) on delete cascade,
  constraint spaces_inbox_slug_key unique (inbox_slug),
  constraint spaces_inbox_slug_check check (inbox_slug ~ '^[0-9a-hjkmnp-tv-z]{10}$'),
  constraint spaces_plan_check check (plan in ('beta', 'trial', 'core', 'pro', 'comp', 'lapsed')),
  constraint spaces_stripe_subscription_status_check check (
    stripe_subscription_status is null
    or stripe_subscription_status in (
      'trialing',
      'active',
      'past_due',
      'unpaid',
      'canceled',
      'incomplete',
      'incomplete_expired',
      'paused'
    )
  )
);

create unique index spaces_stripe_customer_id_uidx
  on public.spaces (stripe_customer_id)
  where stripe_customer_id is not null;

create unique index spaces_stripe_subscription_id_uidx
  on public.spaces (stripe_subscription_id)
  where stripe_subscription_id is not null;

alter table public.spaces enable row level security;
alter table public.spaces force row level security;

create policy spaces_select_own on public.spaces
  for select to authenticated
  using (owner_id = (select auth.uid()));

create policy spaces_update_own on public.spaces
  for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

revoke all on table public.spaces from public, anon, authenticated;
grant select on table public.spaces to authenticated;
grant update (name, settings) on table public.spaces to authenticated;

create trigger spaces_set_updated_at
  before update on public.spaces
  for each row execute function util.set_updated_at();

create or replace function private.space_ids_for_user()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select s.id from public.spaces s where s.owner_id = (select auth.uid())
$$;

revoke all on function private.space_ids_for_user() from public, anon;
grant execute on function private.space_ids_for_user() to authenticated;

create or replace function private.owns_space(target_space uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.spaces s
    where s.id = target_space and s.owner_id = (select auth.uid())
  )
$$;

revoke all on function private.owns_space(uuid) from public, anon;
grant execute on function private.owns_space(uuid) to authenticated;

create or replace function private.space_is_entitled(target_space uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.spaces s
    where s.id = target_space
      and s.owner_id = (select auth.uid())
      and (
        s.plan in ('pro', 'core', 'beta', 'comp')
        or (
          s.plan = 'trial'
          and s.trial_ends_at is not null
          and s.trial_ends_at > now()
        )
      )
  )
$$;

revoke all on function private.space_is_entitled(uuid) from public, anon;
grant execute on function private.space_is_entitled(uuid) to authenticated;

create or replace function private.caller_space_is_entitled()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.spaces s
    where s.owner_id = (select auth.uid())
      and (
        s.plan in ('pro', 'core', 'beta', 'comp')
        or (
          s.plan = 'trial'
          and s.trial_ends_at is not null
          and s.trial_ends_at > now()
        )
      )
  )
$$;

revoke all on function private.caller_space_is_entitled() from public, anon;
grant execute on function private.caller_space_is_entitled() to authenticated;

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

  if not private.space_is_entitled(target_space_id) then
    raise exception 'Space subscription has lapsed' using errcode = '42501';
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
  target_stripe_customer_id text;
  target_stripe_subscription_id text;
  now_ts timestamptz := now();
begin
  if caller_id is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;

  select s.id
    into target_space_id
    from public.spaces s
    where s.owner_id = caller_id;

  if target_space_id is null then
    raise exception 'Space not found' using errcode = 'P0002';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('almetia:billing:checkout'),
    pg_catalog.hashtext(target_space_id::text)
  );

  select s.id, s.stripe_customer_id, s.stripe_subscription_id
    into target_space_id, target_stripe_customer_id, target_stripe_subscription_id
    from public.spaces s
    where s.id = target_space_id and s.owner_id = caller_id
    for update;

  if target_space_id is null then
    raise exception 'Space not found' using errcode = 'P0002';
  end if;

  if target_stripe_customer_id is not null or target_stripe_subscription_id is not null then
    raise exception 'Stripe billing cleanup required before account deletion' using errcode = '42501';
  end if;

  delete from auth.users au where au.id = caller_id;
  delete from public.users u where u.id = caller_id;

  return query select caller_id, target_space_id, now_ts;
end;
$$;

revoke all on function public.delete_space_account() from public, anon;
grant execute on function public.delete_space_account() to authenticated;

create or replace function private.delete_space_account_for_user(target_user_id uuid)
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
  target_space_id uuid;
  now_ts timestamptz := now();
begin
  if target_user_id is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;

  select s.id
    into target_space_id
    from public.spaces s
    where s.owner_id = target_user_id
    for update;

  if target_space_id is null then
    raise exception 'Space not found' using errcode = 'P0002';
  end if;

  delete from auth.users au where au.id = target_user_id;
  delete from public.users u where u.id = target_user_id;

  return query select target_user_id, target_space_id, now_ts;
end;
$$;

revoke all on function private.delete_space_account_for_user(uuid) from public, anon, authenticated;

create or replace function private.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_space_id uuid := gen_random_uuid();
  attempt integer := 0;
  failed_constraint text;
begin
  insert into public.users (id, email) values (new.id, new.email);
  loop
    attempt := attempt + 1;
    begin
      insert into public.spaces (id, owner_id, inbox_slug, plan, trial_ends_at)
      values (new_space_id, new.id, util.generate_inbox(), 'trial', now() + interval '14 days');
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
  return new;
end;
$$;

revoke all on function private.handle_new_user() from public, anon, authenticated;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function private.handle_new_user();
