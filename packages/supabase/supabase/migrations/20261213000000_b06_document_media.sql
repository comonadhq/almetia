alter table public.document_snapshots
  add constraint document_snapshots_space_id_id_key unique (space_id, id),
  add constraint document_snapshots_space_doc_id_key unique (space_id, document_id, id);

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'document-media',
  'document-media',
  false,
  10485760,
  array['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']
)
on conflict (id) do update
set
  name = excluded.name,
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

create policy document_media_objects_read on storage.objects
  for select to authenticated
  using (
    bucket_id = 'document-media'
    and (storage.foldername(name))[1] in (
      select id::text from private.space_ids_for_user() as id
    )
  );

create table public.document_media (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  storage_key text not null,
  content_hash text,
  mime_type text not null,
  byte_size integer not null,
  width integer,
  height integer,
  origin text not null,
  source_url text,
  status text not null default 'pending',
  expires_at timestamptz,
  upload_url_expires_at timestamptz,
  pending_document_id uuid,
  pending_snapshot_id uuid,
  deduplicated_to_media_id uuid,
  retirement_reason text,
  sync_seq bigint not null default util.next_sync_seq(),
  sync_xid bigint not null default (pg_current_xact_id()::text::bigint),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint document_media_pkey primary key (id),
  constraint document_media_space_id_id_key unique (space_id, id),
  constraint document_media_space_id_fkey
    foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint document_media_pending_document_fkey
    foreign key (space_id, pending_document_id)
    references public.documents (space_id, id) on delete cascade,
  constraint document_media_pending_snapshot_fkey
    foreign key (space_id, pending_document_id, pending_snapshot_id)
    references public.document_snapshots (space_id, document_id, id)
    on delete set null (pending_snapshot_id),
  constraint document_media_dedup_target_fkey
    foreign key (space_id, deduplicated_to_media_id)
    references public.document_media (space_id, id)
    on delete set null (deduplicated_to_media_id),
  constraint document_media_storage_key_check
    check (storage_key = (space_id::text || '/' || id::text)),
  constraint document_media_mime_type_check
    check (mime_type in ('image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif')),
  constraint document_media_byte_size_check
    check (byte_size > 0 and byte_size <= 10485760),
  constraint document_media_dimensions_check
    check (
      (width is null and height is null)
      or (width > 0 and height > 0 and not (width = 1 and height = 1))
    ),
  constraint document_media_origin_check
    check (origin in ('rehost', 'upload', 'clip', 'share')),
  constraint document_media_status_check
    check (status in ('pending', 'ready')),
  constraint document_media_content_hash_check
    check (content_hash is null or content_hash ~ '^[0-9a-f]{64}$'),
  constraint document_media_ready_fields_check
    check (
      status <> 'ready'
      or (content_hash is not null and width is not null and height is not null)
    ),
  constraint document_media_pending_expiry_check
    check (
      status <> 'pending'
      or deleted_at is not null
      or expires_at is not null
    ),
  constraint document_media_pending_target_check
    check (
      (pending_snapshot_id is null or pending_document_id is not null)
      and (status = 'pending' or (pending_document_id is null and pending_snapshot_id is null))
    ),
  constraint document_media_dedup_not_self_check
    check (deduplicated_to_media_id is null or deduplicated_to_media_id <> id),
  constraint document_media_retirement_reason_check
    check (
      retirement_reason is null
      or retirement_reason in (
        'last_unlink',
        'expired_pending',
        'expired_unattached',
        'dedup_loser',
        'rejected',
        'upload_sign_failed'
      )
    )
);

create unique index document_media_space_hash_uidx
  on public.document_media (space_id, content_hash)
  where status = 'ready' and content_hash is not null and deleted_at is null;

create index document_media_space_sync_idx
  on public.document_media (space_id, sync_seq);

create index document_media_space_sync_xid_idx
  on public.document_media (space_id, sync_xid, sync_seq);

create index document_media_expires_at_idx
  on public.document_media (expires_at)
  where deleted_at is null and expires_at is not null;

create table public.document_media_links (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  media_id uuid not null,
  document_id uuid not null,
  snapshot_id uuid,
  created_at timestamptz not null default now(),
  constraint document_media_links_pkey primary key (id),
  constraint document_media_links_space_id_fkey
    foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint document_media_links_media_fkey
    foreign key (space_id, media_id) references public.document_media (space_id, id) on delete cascade,
  constraint document_media_links_document_fkey
    foreign key (space_id, document_id) references public.documents (space_id, id) on delete cascade,
  constraint document_media_links_snapshot_fkey
    foreign key (space_id, document_id, snapshot_id)
    references public.document_snapshots (space_id, document_id, id) on delete cascade
);

create unique index document_media_links_doc_null_snap_uidx
  on public.document_media_links (space_id, media_id, document_id)
  where snapshot_id is null;

create unique index document_media_links_doc_snap_uidx
  on public.document_media_links (space_id, media_id, document_id, snapshot_id)
  where snapshot_id is not null;

create index document_media_links_media_idx
  on public.document_media_links (space_id, media_id);

create index document_media_links_document_idx
  on public.document_media_links (space_id, document_id);

create index document_media_links_snapshot_idx
  on public.document_media_links (space_id, snapshot_id)
  where snapshot_id is not null;

alter table public.document_media enable row level security;
alter table public.document_media force row level security;

create policy document_media_space_all on public.document_media
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

create policy document_media_entitled_insert on public.document_media
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));

create policy document_media_entitled_update on public.document_media
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));

create policy document_media_entitled_delete on public.document_media
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

create policy document_media_agent_select on public.document_media
  for select to almetia_agent
  using (
    space_id in (select private.space_ids_for_user())
    and status = 'ready'
    and deleted_at is null
    and exists (
      select 1
      from public.document_media_links l
      where l.space_id = document_media.space_id
        and l.media_id = document_media.id
        and l.document_id in (select private.grant_document_ids('source:read'))
    )
  );

revoke all on table public.document_media from public, anon, authenticated, almetia_agent;
grant select, insert, update, delete on table public.document_media to authenticated;
grant select on table public.document_media to almetia_agent;

alter table public.document_media_links enable row level security;
alter table public.document_media_links force row level security;

create policy document_media_links_space_all on public.document_media_links
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

create policy document_media_links_entitled_insert on public.document_media_links
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));

create policy document_media_links_entitled_delete on public.document_media_links
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

create policy document_media_links_agent_select on public.document_media_links
  for select to almetia_agent
  using (
    space_id in (select private.space_ids_for_user())
    and document_id in (select private.grant_document_ids('source:read'))
  );

revoke all on table public.document_media_links from public, anon, authenticated, almetia_agent;
grant select, insert, delete on table public.document_media_links to authenticated;
grant select on table public.document_media_links to almetia_agent;

create table private.document_media_purge_queue (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  media_id uuid not null,
  storage_key text not null,
  reason text not null,
  status text not null default 'pending',
  attempts integer not null default 0,
  last_error text,
  available_at timestamptz not null default now(),
  recheck_after timestamptz,
  leased_until timestamptz,
  lease_token uuid,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint document_media_purge_queue_pkey primary key (id),
  constraint document_media_purge_queue_storage_key_check
    check (storage_key = (space_id::text || '/' || media_id::text)),
  constraint document_media_purge_queue_reason_check
    check (
      reason in (
        'last_unlink',
        'space_delete',
        'expired_pending',
        'expired_unattached',
        'dedup_loser',
        'rejected',
        'upload_sign_failed',
        'space_deleted_during_finalize'
      )
    ),
  constraint document_media_purge_queue_status_check
    check (status in ('pending', 'processing', 'done', 'failed')),
  constraint document_media_purge_queue_attempts_check
    check (attempts >= 0)
);

create unique index document_media_purge_queue_active_key_uidx
  on private.document_media_purge_queue (storage_key)
  where status in ('pending', 'processing');

create index document_media_purge_queue_poll_idx
  on private.document_media_purge_queue (status, available_at)
  where status in ('pending', 'processing');

revoke all on table private.document_media_purge_queue from public, anon, authenticated, almetia_agent;

create or replace function private.enqueue_media_purge(
  target_space_id uuid,
  target_media_id uuid,
  target_storage_key text,
  purge_reason text,
  run_after timestamptz default now(),
  recheck_after_ts timestamptz default null
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  effective_available_at timestamptz := coalesce(run_after, now());
  effective_recheck_after timestamptz := case
    when recheck_after_ts is not null and recheck_after_ts > effective_available_at
      then recheck_after_ts
    else null
  end;
begin
  insert into private.document_media_purge_queue (
    space_id,
    media_id,
    storage_key,
    reason,
    available_at,
    recheck_after
  )
  values (
    target_space_id,
    target_media_id,
    target_storage_key,
    purge_reason,
    effective_available_at,
    effective_recheck_after
  )
  on conflict (storage_key) where status in ('pending', 'processing')
  do update set
    reason = case
      when excluded.reason = 'space_delete' then 'space_delete'
      else private.document_media_purge_queue.reason
    end,
    available_at = case
      when excluded.reason = 'space_deleted_during_finalize'
        then least(private.document_media_purge_queue.available_at, excluded.available_at)
      else greatest(private.document_media_purge_queue.available_at, excluded.available_at)
    end,
    recheck_after = case
      when private.document_media_purge_queue.recheck_after is null then excluded.recheck_after
      when excluded.recheck_after is null then private.document_media_purge_queue.recheck_after
      else greatest(private.document_media_purge_queue.recheck_after, excluded.recheck_after)
    end;
end;
$$;

revoke all on function private.enqueue_media_purge(uuid, uuid, text, text, timestamptz, timestamptz)
  from public, anon, authenticated, almetia_agent;

create or replace function private.document_media_after_retire()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  effective_reason text := coalesce(
    new.retirement_reason,
    case
      when new.deduplicated_to_media_id is not null then 'dedup_loser'
      else 'last_unlink'
    end
  );
  run_after timestamptz;
  url_window_end timestamptz;
  recheck_ts timestamptz := null;
begin
  if effective_reason = 'last_unlink' and old.status = 'pending' then
    run_after := greatest(now(), coalesce(old.expires_at, now() + interval '15 minutes'));
  elsif effective_reason in ('expired_pending', 'expired_unattached') then
    run_after := least(now(), coalesce(new.deleted_at, now()));
  else
    run_after := now();
  end if;

  if effective_reason <> 'upload_sign_failed' then
    if old.status = 'pending' then
      url_window_end := coalesce(
        new.upload_url_expires_at,
        old.upload_url_expires_at,
        old.created_at + interval '2 hours 5 minutes'
      );
    else
      url_window_end := coalesce(new.upload_url_expires_at, old.upload_url_expires_at);
    end if;

    if url_window_end is not null and url_window_end > run_after then
      recheck_ts := url_window_end;
    end if;
  end if;

  perform private.enqueue_media_purge(
    new.space_id,
    new.id,
    new.storage_key,
    effective_reason,
    run_after,
    recheck_ts
  );
  return null;
end;
$$;

revoke all on function private.document_media_after_retire()
  from public, anon, authenticated, almetia_agent;

create or replace function private.document_media_before_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  run_after timestamptz;
  url_window_end timestamptz;
  recheck_ts timestamptz := null;
begin
  if old.status = 'pending' then
    url_window_end := coalesce(
      old.upload_url_expires_at,
      old.created_at + interval '2 hours 5 minutes'
    );
  else
    url_window_end := old.upload_url_expires_at;
  end if;

  if old.status = 'ready'
     and old.deleted_at is not null
     and exists (
       select 1
       from private.document_media_purge_queue q
       where q.storage_key = old.storage_key
         and q.status = 'done'
         and q.completed_at >= greatest(old.deleted_at, coalesce(url_window_end, old.deleted_at))
     )
  then
    return old;
  end if;

  if old.status = 'pending' then
    run_after := greatest(now(), coalesce(old.expires_at, now() + interval '15 minutes'));
  else
    run_after := now();
  end if;

  if url_window_end is not null and url_window_end > run_after then
    recheck_ts := url_window_end;
  end if;

  perform private.enqueue_media_purge(
    old.space_id,
    old.id,
    old.storage_key,
    'space_delete',
    run_after,
    recheck_ts
  );
  return old;
end;
$$;

revoke all on function private.document_media_before_delete()
  from public, anon, authenticated, almetia_agent;

create or replace function private.document_media_links_before_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  doc_deleted_at timestamptz;
  snap_deleted_at timestamptz;
  media_status text;
  media_deleted_at timestamptz;
  media_expires_at timestamptz;
  existing_media_count integer;
begin
  select d.deleted_at
    into doc_deleted_at
    from public.documents d
   where d.space_id = new.space_id
     and d.id = new.document_id
   for update;

  if not found then
    return new;
  end if;

  if doc_deleted_at is not null then
    raise exception 'Document is unavailable for media link' using errcode = 'P0002';
  end if;

  if new.snapshot_id is not null then
    select s.deleted_at
      into snap_deleted_at
      from public.document_snapshots s
     where s.space_id = new.space_id
       and s.document_id = new.document_id
       and s.id = new.snapshot_id
     for share;

    if not found then
      return new;
    end if;

    if snap_deleted_at is not null then
      raise exception 'Document snapshot is unavailable for media link' using errcode = 'P0002';
    end if;
  end if;

  select m.status, m.deleted_at, m.expires_at
    into media_status, media_deleted_at, media_expires_at
    from public.document_media m
   where m.space_id = new.space_id
     and m.id = new.media_id
   for update;

  if not found then
    return new;
  end if;

  if media_deleted_at is not null
     or media_status <> 'ready'
     or (media_expires_at is not null and media_expires_at <= now())
  then
    raise exception 'Document media is unavailable for link' using errcode = 'P0002';
  end if;

  if not exists (
    select 1
    from public.document_media_links l
    where l.space_id = new.space_id
      and l.document_id = new.document_id
      and l.media_id = new.media_id
  ) then
    select count(distinct l.media_id)::integer
      into existing_media_count
      from public.document_media_links l
     where l.space_id = new.space_id
       and l.document_id = new.document_id;

    if existing_media_count >= 200 then
      raise exception 'Document media limit exceeded (max 200 per Document)'
        using errcode = '54000';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function private.document_media_links_before_insert()
  from public, anon, authenticated, almetia_agent;

create or replace function private.document_media_links_after_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.document_media
     set expires_at = null
   where space_id = new.space_id
     and id = new.media_id
     and expires_at is not null;
  return null;
end;
$$;

revoke all on function private.document_media_links_after_insert()
  from public, anon, authenticated, almetia_agent;

create or replace function private.document_media_links_after_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  parent_deleted_at timestamptz;
begin
  select m.deleted_at
    into parent_deleted_at
    from public.document_media m
   where m.space_id = old.space_id
     and m.id = old.media_id
   for update;

  if not found or parent_deleted_at is not null then
    return null;
  end if;

  if not exists (
    select 1
    from public.document_media_links l
    where l.space_id = old.space_id
      and l.media_id = old.media_id
  ) then
    update public.document_media
       set deleted_at = now(),
           expires_at = null,
           retirement_reason = 'last_unlink'
     where space_id = old.space_id
       and id = old.media_id
       and deleted_at is null;
  end if;

  return null;
end;
$$;

revoke all on function private.document_media_links_after_delete()
  from public, anon, authenticated, almetia_agent;

create or replace function private.documents_retire_media_links_on_soft_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.document_media_links
   where space_id = new.space_id
     and document_id = new.id;
  return null;
end;
$$;

revoke all on function private.documents_retire_media_links_on_soft_delete()
  from public, anon, authenticated, almetia_agent;

create or replace function private.document_snapshots_retire_media_links_on_soft_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.document_media_links
   where space_id = new.space_id
     and document_id = new.document_id
     and snapshot_id = new.id;
  return null;
end;
$$;

revoke all on function private.document_snapshots_retire_media_links_on_soft_delete()
  from public, anon, authenticated, almetia_agent;

create trigger document_media_set_updated_at
  before update on public.document_media
  for each row execute function util.set_updated_at();

create trigger document_media_bump_sync_seq
  before update on public.document_media
  for each row execute function util.bump_sync_seq();

create trigger document_media_after_retire
  after update of deleted_at on public.document_media
  for each row when (old.deleted_at is null and new.deleted_at is not null)
  execute function private.document_media_after_retire();

create trigger document_media_before_delete
  before delete on public.document_media
  for each row execute function private.document_media_before_delete();

create trigger document_media_links_before_insert
  before insert on public.document_media_links
  for each row execute function private.document_media_links_before_insert();

create trigger document_media_links_after_insert
  after insert on public.document_media_links
  for each row execute function private.document_media_links_after_insert();

create trigger document_media_links_after_delete
  after delete on public.document_media_links
  for each row execute function private.document_media_links_after_delete();

create trigger documents_retire_media_links_on_soft_delete
  after update of deleted_at on public.documents
  for each row when (old.deleted_at is null and new.deleted_at is not null)
  execute function private.documents_retire_media_links_on_soft_delete();

create trigger document_snapshots_retire_media_links_on_soft_delete
  after update of deleted_at on public.document_snapshots
  for each row when (old.deleted_at is null and new.deleted_at is not null)
  execute function private.document_snapshots_retire_media_links_on_soft_delete();

create or replace function private.expire_stale_document_media(
  batch_limit integer default 100,
  now_ts timestamptz default now()
)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  capped_limit integer := greatest(1, least(coalesce(batch_limit, 100), 500));
  effective_now timestamptz := coalesce(now_ts, now());
  expired_count integer := 0;
begin
  with candidates as (
    select m.id, m.status
    from public.document_media m
    where m.deleted_at is null
      and m.expires_at is not null
      and m.expires_at <= effective_now
      and (
        m.status = 'pending'
        or (
          m.status = 'ready'
          and not exists (
            select 1
            from public.document_media_links l
            where l.space_id = m.space_id
              and l.media_id = m.id
          )
        )
      )
    order by m.expires_at asc
    for update of m skip locked
    limit capped_limit
  ),
  retired as (
    update public.document_media m
       set deleted_at = effective_now,
           expires_at = null,
           retirement_reason = case
             when c.status = 'pending' then 'expired_pending'
             else 'expired_unattached'
           end
      from candidates c
     where m.id = c.id
       and m.deleted_at is null
       and m.expires_at is not null
       and m.expires_at <= effective_now
       and (
         m.status = 'pending'
         or not exists (
           select 1
           from public.document_media_links l
           where l.space_id = m.space_id
             and l.media_id = m.id
         )
       )
    returning m.id
  )
  select count(*)::integer into expired_count from retired;

  return expired_count;
end;
$$;

revoke all on function private.expire_stale_document_media(integer, timestamptz)
  from public, anon, authenticated, almetia_agent;

create or replace function private.claim_media_purge_batch(
  batch_limit integer default 50,
  lease_seconds integer default 300,
  now_ts timestamptz default now()
)
returns table (
  id uuid,
  space_id uuid,
  media_id uuid,
  storage_key text,
  reason text,
  attempts integer,
  lease_token uuid
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  capped_limit integer := greatest(1, least(coalesce(batch_limit, 50), 200));
  capped_lease integer := greatest(30, least(coalesce(lease_seconds, 300), 3600));
  effective_now timestamptz := coalesce(now_ts, now());
begin
  return query
  with candidates as (
    select q.id
    from private.document_media_purge_queue q
    where (q.status = 'pending' and q.available_at <= effective_now)
       or (q.status = 'processing' and (q.leased_until is null or q.leased_until <= effective_now))
    order by q.available_at asc, q.created_at asc
    for update skip locked
    limit capped_limit
  ),
  claimed as (
    update private.document_media_purge_queue q
       set status = 'processing',
           leased_until = effective_now + make_interval(secs => capped_lease),
           lease_token = gen_random_uuid()
      from candidates c
     where q.id = c.id
    returning q.id, q.space_id, q.media_id, q.storage_key, q.reason, q.attempts, q.lease_token
  )
  select c.id, c.space_id, c.media_id, c.storage_key, c.reason, c.attempts, c.lease_token
  from claimed c;
end;
$$;

revoke all on function private.claim_media_purge_batch(integer, integer, timestamptz)
  from public, anon, authenticated, almetia_agent;

create or replace function private.complete_media_purge(
  target_id uuid,
  expected_lease_token uuid,
  now_ts timestamptz default now()
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  effective_now timestamptz := coalesce(now_ts, now());
begin
  update private.document_media_purge_queue
     set status = case
           when recheck_after is not null and effective_now < recheck_after then 'pending'
           else 'done'
         end,
         available_at = case
           when recheck_after is not null and effective_now < recheck_after then recheck_after
           else available_at
         end,
         completed_at = case
           when recheck_after is not null and effective_now < recheck_after then null
           else effective_now
         end,
         recheck_after = null,
         leased_until = null,
         lease_token = null,
         attempts = case
           when recheck_after is not null and effective_now < recheck_after then 0
           else attempts
         end,
         last_error = null
   where id = target_id
     and status = 'processing'
     and lease_token = expected_lease_token;
  return found;
end;
$$;

revoke all on function private.complete_media_purge(uuid, uuid, timestamptz)
  from public, anon, authenticated, almetia_agent;

create or replace function private.fail_media_purge(
  target_id uuid,
  expected_lease_token uuid,
  error_message text,
  max_attempts integer default 10,
  now_ts timestamptz default now()
)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  capped_max integer := greatest(1, coalesce(max_attempts, 10));
  effective_now timestamptz := coalesce(now_ts, now());
  next_status text;
begin
  update private.document_media_purge_queue
     set attempts = attempts + 1,
         last_error = left(coalesce(error_message, 'unknown error'), 1000),
         leased_until = null,
         lease_token = null,
         status = case
           when attempts + 1 >= capped_max then 'failed'
           else 'pending'
         end,
         available_at = case
           when attempts + 1 >= capped_max then available_at
           else effective_now + make_interval(secs => least(3600, 30 * (2 ^ least(attempts, 7))::integer))
         end
   where id = target_id
     and status = 'processing'
     and lease_token = expected_lease_token
  returning status into next_status;

  return next_status;
end;
$$;

revoke all on function private.fail_media_purge(uuid, uuid, text, integer, timestamptz)
  from public, anon, authenticated, almetia_agent;
