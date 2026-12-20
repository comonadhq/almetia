create table public.capture_uploads (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  provider text not null,
  filename text not null,
  content_type text not null,
  byte_size integer not null,
  sha256 text not null,
  content_text text not null,
  created_at timestamptz not null default now(),
  constraint capture_uploads_pkey primary key (id),
  constraint capture_uploads_space_id_id_key unique (space_id, id),
  constraint capture_uploads_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint capture_uploads_provider_check check (
    provider in (
      'web_clip',
      'readwise',
      'kindle_clippings',
      'kindle_cloud',
      'apple_books',
      'kobo',
      'newsletter',
      'opml',
      'google_play_books',
      'pocket',
      'instapaper'
    )
  ),
  constraint capture_uploads_filename_check check (char_length(btrim(filename)) between 1 and 255),
  constraint capture_uploads_content_type_check check (char_length(btrim(content_type)) between 1 and 128),
  constraint capture_uploads_byte_size_check check (
    byte_size between 1 and 20971520
    and octet_length(content_text) between 1 and 20971520
    and octet_length(content_text) = byte_size
  ),
  constraint capture_uploads_sha256_check check (sha256 ~ '^[0-9a-f]{64}$')
);

create index capture_uploads_space_created_idx on public.capture_uploads (space_id, created_at desc);
create index capture_uploads_created_idx on public.capture_uploads (created_at);

alter table public.capture_uploads enable row level security;
alter table public.capture_uploads force row level security;

create policy capture_uploads_select_own on public.capture_uploads
  for select to authenticated
  using (space_id in (select private.space_ids_for_user()));

create policy capture_uploads_insert_own on public.capture_uploads
  for insert to authenticated
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.capture_uploads from public, anon, authenticated;
grant select, insert on table public.capture_uploads to authenticated;

create table public.capture_events (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  grant_id uuid,
  grant_token_id uuid default (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'token_id')::uuid,
  provider text not null,
  idempotency_key text not null,
  payload_digest text not null,
  state text not null default 'received',
  payload jsonb,
  payload_purged_at timestamptz,
  upload_id uuid,
  destination_project_id uuid,
  fallback_to_inbox boolean not null default true,
  resolved_to_inbox boolean not null default false,
  result_document_id uuid,
  result_highlight_id uuid,
  result_note_id uuid,
  result_summary jsonb,
  error_code text,
  error_message text,
  retry_count integer not null default 0,
  claim_token uuid,
  lease_expires_at timestamptz,
  sync_seq bigint not null default util.next_sync_seq(),
  sync_xid bigint not null default (pg_current_xact_id()::text::bigint),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint capture_events_pkey primary key (id),
  constraint capture_events_space_id_id_key unique (space_id, id),
  constraint capture_events_space_provider_key_uidx unique (space_id, provider, idempotency_key),
  constraint capture_events_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint capture_events_upload_fkey foreign key (space_id, upload_id) references public.capture_uploads (space_id, id) on delete set null (upload_id),
  constraint capture_events_destination_project_fkey foreign key (space_id, destination_project_id) references public.projects (space_id, id) on delete set null (destination_project_id),
  constraint capture_events_result_document_fkey foreign key (space_id, result_document_id) references public.documents (space_id, id) on delete set null (result_document_id),
  constraint capture_events_result_highlight_fkey foreign key (space_id, result_highlight_id) references public.highlights (space_id, id) on delete set null (result_highlight_id),
  constraint capture_events_result_note_fkey foreign key (space_id, result_note_id) references public.notes (space_id, id) on delete set null (result_note_id),
  constraint capture_events_provider_check check (
    provider in (
      'web_clip',
      'ios_share',
      'email',
      'readwise',
      'kindle_clippings',
      'kindle_cloud',
      'apple_books',
      'kobo',
      'newsletter',
      'highlight',
      'standalone_highlight',
      'note',
      'api',
      'rss',
      'opml',
      'telegram',
      'google_play_books',
      'pocket',
      'instapaper'
    )
  ),
  constraint capture_events_idempotency_key_check check (char_length(btrim(idempotency_key)) between 1 and 256),
  constraint capture_events_payload_digest_check check (char_length(btrim(payload_digest)) between 1 and 128),
  constraint capture_events_state_check check (state in ('received', 'processing', 'completed', 'failed', 'discarded')),
  constraint capture_events_retry_count_check check (retry_count >= 0),
  constraint capture_events_payload_purge_check check (
    (payload_purged_at is not null and state = 'completed' and payload is null)
    or (payload_purged_at is null and payload is not null)
  ),
  constraint capture_events_completed_at_check check (
    (state = 'completed' and completed_at is not null)
    or (state <> 'completed' and completed_at is null)
  )
);

create index capture_events_space_sync_idx on public.capture_events (space_id, sync_seq);
create index capture_events_space_sync_xid_idx on public.capture_events (space_id, sync_xid, sync_seq);
create index capture_events_space_state_idx on public.capture_events (space_id, state, updated_at desc);
create index capture_events_purge_idx on public.capture_events (completed_at)
  where state = 'completed' and payload_purged_at is null;
create index capture_events_upload_id_idx on public.capture_events (space_id, upload_id)
  where upload_id is not null;

alter table public.capture_events enable row level security;
alter table public.capture_events force row level security;

create policy capture_events_select_own on public.capture_events
  for select to authenticated
  using (space_id in (select private.space_ids_for_user()));

create policy capture_events_insert_own on public.capture_events
  for insert to authenticated
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.capture_events from public, anon, authenticated;
grant select on table public.capture_events to authenticated;
grant insert (
  space_id,
  provider,
  idempotency_key,
  payload_digest,
  payload,
  upload_id,
  destination_project_id,
  fallback_to_inbox
) on table public.capture_events to authenticated;

create trigger capture_events_set_updated_at
  before update on public.capture_events
  for each row execute function util.set_updated_at();

create trigger capture_events_bump_sync_seq
  before update on public.capture_events
  for each row execute function util.bump_sync_seq();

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

revoke all on function public.begin_capture_processing(uuid, uuid, uuid, integer) from public, anon;
grant execute on function public.begin_capture_processing(uuid, uuid, uuid, integer) to authenticated;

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

revoke all on function public.link_capture_event_result(uuid, uuid, uuid, uuid, boolean, boolean, integer) from public, anon;
grant execute on function public.link_capture_event_result(uuid, uuid, uuid, uuid, boolean, boolean, integer) to authenticated;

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

revoke all on function public.complete_capture_event(uuid, uuid, uuid, uuid, uuid, uuid, boolean, boolean, jsonb) from public, anon;
grant execute on function public.complete_capture_event(uuid, uuid, uuid, uuid, uuid, uuid, boolean, boolean, jsonb) to authenticated;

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

revoke all on function public.fail_capture_event(uuid, uuid, uuid, text, text, boolean, boolean) from public, anon;
grant execute on function public.fail_capture_event(uuid, uuid, uuid, text, text, boolean, boolean) to authenticated;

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

revoke all on function public.claim_capture_retry(uuid, uuid, uuid, integer, integer) from public, anon;
grant execute on function public.claim_capture_retry(uuid, uuid, uuid, integer, integer) to authenticated;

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

revoke all on function public.discard_capture_event(uuid, uuid) from public, anon;
grant execute on function public.discard_capture_event(uuid, uuid) to authenticated;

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

create or replace function private.purge_completed_capture_payloads(
  p_older_than_days integer default 30
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  cutoff timestamptz := now() - make_interval(days => greatest(1, p_older_than_days));
  purged_events integer := 0;
  purged_uploads integer := 0;
begin
  update public.capture_events ce
     set payload = null,
         payload_purged_at = now()
   where ce.state = 'completed'
     and ce.payload_purged_at is null
     and ce.completed_at is not null
     and ce.completed_at < cutoff;

  get diagnostics purged_events = row_count;

  delete from public.capture_uploads cu
   where not exists (
     select 1
       from public.capture_events ce
      where ce.space_id = cu.space_id
        and ce.upload_id = cu.id
        and (
          ce.state in ('received', 'processing', 'failed')
          or (
            ce.state = 'completed'
            and ce.payload_purged_at is null
            and (ce.completed_at is null or ce.completed_at >= cutoff)
          )
        )
   )
     and (
       exists (
         select 1
           from public.capture_events ce
          where ce.space_id = cu.space_id
            and ce.upload_id = cu.id
            and (
              ce.state = 'discarded'
              or (ce.state = 'completed' and (ce.payload_purged_at is not null or ce.completed_at < cutoff))
            )
       )
       or cu.created_at < cutoff
     );

  get diagnostics purged_uploads = row_count;
  return purged_events + purged_uploads;
end;
$$;

revoke all on function private.purge_completed_capture_payloads(integer) from public, anon, authenticated;

create table private.space_inbox_slugs (
  space_id uuid not null,
  inbox_slug text not null,
  recorded_at timestamptz not null default now(),
  constraint space_inbox_slugs_pkey primary key (space_id, inbox_slug),
  constraint space_inbox_slugs_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade
);

revoke all on table private.space_inbox_slugs from public, anon, authenticated;

create or replace function private.record_space_inbox_slug()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into private.space_inbox_slugs (space_id, inbox_slug)
  values (new.id, new.inbox_slug)
  on conflict (space_id, inbox_slug) do nothing;
  return new;
end;
$$;

revoke all on function private.record_space_inbox_slug() from public, anon, authenticated;

create trigger trg_spaces_record_inbox_slug
  after insert or update of inbox_slug on public.spaces
  for each row
  execute function private.record_space_inbox_slug();

insert into private.space_inbox_slugs (space_id, inbox_slug)
select id, inbox_slug from public.spaces
on conflict (space_id, inbox_slug) do nothing;
