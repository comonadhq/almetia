with ranked as (
  select
    id,
    first_value(id) over (
      partition by space_id, kind, name
      order by created_at asc, id asc
    ) as keeper_id,
    row_number() over (
      partition by space_id, kind, name
      order by created_at asc, id asc
    ) as rn
  from public.sources
  where deleted_at is null
),
repointed as (
  update public.documents d
     set source_id = r.keeper_id
    from ranked r
   where d.source_id = r.id
     and r.rn > 1
)
update public.sources s
   set deleted_at = now()
  from ranked r
 where s.id = r.id
   and r.rn > 1;

create unique index sources_space_kind_name_uidx
  on public.sources (space_id, kind, name)
  where deleted_at is null;

create index documents_space_external_id_idx
  on public.documents (space_id, external_id, source_id)
  where external_id is not null;

alter table public.highlights
  add column if not exists import_external_id text,
  add column if not exists import_external_ids text[] not null default '{}',
  add column if not exists import_content_hash text;

update public.highlights
   set import_content_hash = content_hash
 where document_id is not null
   and import_content_hash is null;

create unique index highlights_space_doc_import_ext_uidx
  on public.highlights (space_id, document_id, import_external_id)
  where document_id is not null and import_external_id is not null;

create index highlights_space_doc_import_ext_ids_idx
  on public.highlights using gin (import_external_ids)
  where document_id is not null and cardinality(import_external_ids) > 0;

create index highlights_space_doc_import_hash_idx
  on public.highlights (space_id, document_id, import_content_hash)
  where document_id is not null and import_content_hash is not null;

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
      'readwise',
      'kindle_clippings',
      'kindle_cloud',
      'apple_books',
      'kobo',
      'newsletter'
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

alter table public.capture_events
  add column if not exists upload_id uuid,
  add column if not exists result_summary jsonb;

alter table public.capture_events
  add constraint capture_events_upload_fkey
    foreign key (space_id, upload_id) references public.capture_uploads (space_id, id) on delete set null (upload_id);

create index capture_events_upload_id_idx
  on public.capture_events (space_id, upload_id)
  where upload_id is not null;

grant insert (upload_id) on table public.capture_events to authenticated;

drop function if exists public.complete_capture_event(uuid, uuid, uuid, uuid, uuid, uuid, boolean, boolean);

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
  if not private.owns_space(p_space_id) then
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
