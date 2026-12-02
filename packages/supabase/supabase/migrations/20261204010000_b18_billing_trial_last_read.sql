alter table public.spaces
  alter column plan set default 'trial',
  add column if not exists trial_ends_at timestamptz,
  add column if not exists stripe_customer_id text,
  add column if not exists stripe_subscription_id text,
  add column if not exists stripe_subscription_status text,
  add column if not exists current_period_end timestamptz;

alter table public.spaces
  drop constraint if exists spaces_stripe_subscription_status_check;

alter table public.spaces
  add constraint spaces_stripe_subscription_status_check check (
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
  );

create unique index if not exists spaces_stripe_customer_id_uidx
  on public.spaces (stripe_customer_id)
  where stripe_customer_id is not null;

create unique index if not exists spaces_stripe_subscription_id_uidx
  on public.spaces (stripe_subscription_id)
  where stripe_subscription_id is not null;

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

alter table public.documents
  add column if not exists last_read_at timestamptz;

create index if not exists documents_space_last_read_idx
  on public.documents (space_id, last_read_at desc)
  where last_read_at is not null and deleted_at is null;

create table if not exists private.stripe_webhook_events (
  event_id text not null,
  event_type text not null,
  space_id uuid,
  stripe_created_at timestamptz,
  processed_at timestamptz not null default now(),
  outcome text not null,
  constraint stripe_webhook_events_pkey primary key (event_id),
  constraint stripe_webhook_events_space_id_fkey foreign key (space_id) references public.spaces (id) on delete set null,
  constraint stripe_webhook_events_outcome_check check (
    outcome in ('applied', 'ignored_stale', 'ignored_deleted_space', 'ignored_unhandled')
  )
);

create index if not exists stripe_webhook_events_space_idx
  on private.stripe_webhook_events (space_id, processed_at desc)
  where space_id is not null;

revoke all on table private.stripe_webhook_events from public, anon, authenticated;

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
