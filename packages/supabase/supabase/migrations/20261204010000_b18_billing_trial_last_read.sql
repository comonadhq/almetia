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

create or replace function public.begin_capture_processing(
  p_space_id uuid,
  p_event_id uuid,
  p_claim_token uuid,
  p_lease_seconds integer default 300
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
     set state = 'processing',
         claim_token = p_claim_token,
         lease_expires_at = now() + make_interval(secs => greatest(1, p_lease_seconds)),
         error_code = null,
         error_message = null,
         completed_at = null
   where ce.id = p_event_id
     and ce.space_id = p_space_id
     and (
       ce.state = 'received'
       or (ce.state = 'processing' and ce.lease_expires_at is not null and ce.lease_expires_at < now())
     )
  returning ce.*;
end;
$$;

create or replace function public.link_capture_event_result(
  p_space_id uuid,
  p_event_id uuid,
  p_claim_token uuid,
  p_result_document_id uuid default null,
  p_resolved_to_inbox boolean default false,
  p_clear_destination_project boolean default false,
  p_lease_seconds integer default 300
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
     set result_document_id = coalesce(p_result_document_id, ce.result_document_id),
         resolved_to_inbox = p_resolved_to_inbox,
         destination_project_id = case when p_clear_destination_project then null else ce.destination_project_id end,
         lease_expires_at = now() + make_interval(secs => greatest(1, p_lease_seconds))
   where ce.id = p_event_id
     and ce.space_id = p_space_id
     and ce.state = 'processing'
     and ce.claim_token = p_claim_token
  returning ce.*;
end;
$$;

create or replace function public.complete_capture_event(
  p_space_id uuid,
  p_event_id uuid,
  p_claim_token uuid,
  p_result_document_id uuid default null,
  p_result_highlight_id uuid default null,
  p_result_note_id uuid default null,
  p_resolved_to_inbox boolean default false,
  p_clear_destination_project boolean default false,
  p_result_summary jsonb default null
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
     set state = 'completed',
         completed_at = now(),
         claim_token = null,
         lease_expires_at = null,
         error_code = null,
         error_message = null,
         result_document_id = coalesce(p_result_document_id, ce.result_document_id),
         result_highlight_id = coalesce(p_result_highlight_id, ce.result_highlight_id),
         result_note_id = coalesce(p_result_note_id, ce.result_note_id),
         result_summary = coalesce(p_result_summary, ce.result_summary),
         resolved_to_inbox = p_resolved_to_inbox,
         destination_project_id = case when p_clear_destination_project then null else ce.destination_project_id end
   where ce.id = p_event_id
     and ce.space_id = p_space_id
     and ce.state = 'processing'
     and ce.claim_token = p_claim_token
  returning ce.*;
end;
$$;

create or replace function public.fail_capture_event(
  p_space_id uuid,
  p_event_id uuid,
  p_claim_token uuid,
  p_error_code text,
  p_error_message text,
  p_resolved_to_inbox boolean default false,
  p_clear_destination_project boolean default false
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
     set state = 'failed',
         completed_at = null,
         claim_token = null,
         lease_expires_at = null,
         error_code = left(p_error_code, 128),
         error_message = left(p_error_message, 2000),
         resolved_to_inbox = p_resolved_to_inbox,
         destination_project_id = case when p_clear_destination_project then null else ce.destination_project_id end
   where ce.id = p_event_id
     and ce.space_id = p_space_id
     and ce.state = 'processing'
     and ce.claim_token = p_claim_token
  returning ce.*;
end;
$$;

create or replace function public.claim_capture_retry(
  p_space_id uuid,
  p_event_id uuid,
  p_claim_token uuid,
  p_max_retries integer default 5,
  p_lease_seconds integer default 300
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
     set state = 'processing',
         retry_count = ce.retry_count + 1,
         claim_token = p_claim_token,
         lease_expires_at = now() + make_interval(secs => greatest(1, p_lease_seconds)),
         error_code = null,
         error_message = null,
         completed_at = null
   where ce.id = p_event_id
     and ce.space_id = p_space_id
     and ce.retry_count < greatest(1, p_max_retries)
     and (
       ce.state = 'failed'
       or (ce.state = 'processing' and ce.lease_expires_at is not null and ce.lease_expires_at < now())
     )
  returning ce.*;
end;
$$;

create or replace function public.discard_capture_event(
  p_space_id uuid,
  p_event_id uuid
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
     and ce.state in ('received', 'processing', 'failed')
  returning ce.*;
end;
$$;

drop policy if exists users_entitled_update on public.users;
create policy users_entitled_update on public.users
  as restrictive
  for update to authenticated
  using (private.caller_space_is_entitled())
  with check (private.caller_space_is_entitled());

drop policy if exists spaces_entitled_update on public.spaces;
create policy spaces_entitled_update on public.spaces
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(id))
  with check (private.space_is_entitled(id));

drop policy if exists sources_entitled_insert on public.sources;
create policy sources_entitled_insert on public.sources
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
drop policy if exists sources_entitled_update on public.sources;
create policy sources_entitled_update on public.sources
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
drop policy if exists sources_entitled_delete on public.sources;
create policy sources_entitled_delete on public.sources
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

drop policy if exists documents_entitled_insert on public.documents;
create policy documents_entitled_insert on public.documents
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
drop policy if exists documents_entitled_update on public.documents;
create policy documents_entitled_update on public.documents
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
drop policy if exists documents_entitled_delete on public.documents;
create policy documents_entitled_delete on public.documents
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

drop policy if exists document_snapshots_entitled_insert on public.document_snapshots;
create policy document_snapshots_entitled_insert on public.document_snapshots
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
drop policy if exists document_snapshots_entitled_update on public.document_snapshots;
create policy document_snapshots_entitled_update on public.document_snapshots
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
drop policy if exists document_snapshots_entitled_delete on public.document_snapshots;
create policy document_snapshots_entitled_delete on public.document_snapshots
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

drop policy if exists notes_entitled_insert on public.notes;
create policy notes_entitled_insert on public.notes
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
drop policy if exists notes_entitled_update on public.notes;
create policy notes_entitled_update on public.notes
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
drop policy if exists notes_entitled_delete on public.notes;
create policy notes_entitled_delete on public.notes
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

drop policy if exists tags_entitled_insert on public.tags;
create policy tags_entitled_insert on public.tags
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
drop policy if exists tags_entitled_update on public.tags;
create policy tags_entitled_update on public.tags
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
drop policy if exists tags_entitled_delete on public.tags;
create policy tags_entitled_delete on public.tags
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

drop policy if exists highlights_entitled_insert on public.highlights;
create policy highlights_entitled_insert on public.highlights
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
drop policy if exists highlights_entitled_update on public.highlights;
create policy highlights_entitled_update on public.highlights
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
drop policy if exists highlights_entitled_delete on public.highlights;
create policy highlights_entitled_delete on public.highlights
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

drop policy if exists recall_cards_entitled_insert on public.recall_cards;
create policy recall_cards_entitled_insert on public.recall_cards
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
drop policy if exists recall_cards_entitled_update on public.recall_cards;
create policy recall_cards_entitled_update on public.recall_cards
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
drop policy if exists recall_cards_entitled_delete on public.recall_cards;
create policy recall_cards_entitled_delete on public.recall_cards
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

drop policy if exists knowledge_links_entitled_insert on public.knowledge_links;
create policy knowledge_links_entitled_insert on public.knowledge_links
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
drop policy if exists knowledge_links_entitled_update on public.knowledge_links;
create policy knowledge_links_entitled_update on public.knowledge_links
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
drop policy if exists knowledge_links_entitled_delete on public.knowledge_links;
create policy knowledge_links_entitled_delete on public.knowledge_links
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

drop policy if exists chunks_entitled_insert on public.chunks;
create policy chunks_entitled_insert on public.chunks
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
drop policy if exists chunks_entitled_update on public.chunks;
create policy chunks_entitled_update on public.chunks
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
drop policy if exists chunks_entitled_delete on public.chunks;
create policy chunks_entitled_delete on public.chunks
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

drop policy if exists projects_entitled_insert on public.projects;
create policy projects_entitled_insert on public.projects
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
drop policy if exists projects_entitled_update on public.projects;
create policy projects_entitled_update on public.projects
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
drop policy if exists projects_entitled_delete on public.projects;
create policy projects_entitled_delete on public.projects
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

drop policy if exists project_items_entitled_insert on public.project_items;
create policy project_items_entitled_insert on public.project_items
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
drop policy if exists project_items_entitled_update on public.project_items;
create policy project_items_entitled_update on public.project_items
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
drop policy if exists project_items_entitled_delete on public.project_items;
create policy project_items_entitled_delete on public.project_items
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

drop policy if exists capture_uploads_entitled_insert on public.capture_uploads;
create policy capture_uploads_entitled_insert on public.capture_uploads
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));

drop policy if exists capture_events_entitled_insert on public.capture_events;
create policy capture_events_entitled_insert on public.capture_events
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));

drop policy if exists sync_ops_entitled_insert on public.sync_ops;
create policy sync_ops_entitled_insert on public.sync_ops
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));

drop policy if exists learning_enrolments_entitled_insert on public.learning_enrolments;
create policy learning_enrolments_entitled_insert on public.learning_enrolments
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
drop policy if exists learning_enrolments_entitled_update on public.learning_enrolments;
create policy learning_enrolments_entitled_update on public.learning_enrolments
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
drop policy if exists learning_enrolments_entitled_delete on public.learning_enrolments;
create policy learning_enrolments_entitled_delete on public.learning_enrolments
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

drop policy if exists review_events_entitled_insert on public.review_events;
create policy review_events_entitled_insert on public.review_events
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
