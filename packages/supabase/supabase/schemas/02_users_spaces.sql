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
  plan text not null default 'beta',
  flags text[] not null default '{}',
  settings jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint spaces_pkey primary key (id),
  constraint spaces_owner_id_key unique (owner_id),
  constraint spaces_owner_id_fkey foreign key (owner_id) references public.users (id) on delete cascade,
  constraint spaces_inbox_slug_key unique (inbox_slug),
  constraint spaces_inbox_slug_check check (inbox_slug ~ '^[0-9a-hjkmnp-tv-z]{10}$'),
  constraint spaces_plan_check check (plan in ('beta', 'trial', 'core', 'pro', 'comp', 'lapsed'))
);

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
      insert into public.spaces (id, owner_id, inbox_slug)
      values (new_space_id, new.id, util.generate_inbox());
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
