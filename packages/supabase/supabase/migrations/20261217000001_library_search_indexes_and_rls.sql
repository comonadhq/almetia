set local lock_timeout = '5s';

alter table public.documents
  add column if not exists title_tsv tsvector generated always as (
    setweight(to_tsvector('english', left(coalesce(title, ''), 65536)), 'A')
    || setweight(to_tsvector('english', left(coalesce(author, ''), 16384)), 'B')
  ) stored,
  add column if not exists title_embedding extensions.vector(1536);

create index if not exists documents_title_tsv_gin_idx
  on public.documents using gin (title_tsv);
create index if not exists documents_title_embedding_hnsw_idx
  on public.documents using hnsw (title_embedding extensions.vector_cosine_ops)
  where title_embedding is not null and deleted_at is null;
create index if not exists documents_space_title_embedding_idx
  on public.documents (space_id, id)
  where title_embedding is not null and deleted_at is null;

alter table public.notes
  add column if not exists search_tsv tsvector generated always as (
    setweight(to_tsvector('english', left(coalesce(title, ''), 4096)), 'A')
    || setweight(to_tsvector('english', left(coalesce(slug, ''), 1024)), 'B')
    || setweight(to_tsvector('english', left(coalesce(body_markdown, ''), 48000)), 'B')
  ) stored;

create index if not exists notes_search_tsv_gin_idx
  on public.notes using gin (search_tsv);

alter table public.highlights
  add column if not exists search_tsv tsvector generated always as (
    setweight(to_tsvector('english', left(coalesce(text, ''), 65536)), 'B')
    || setweight(to_tsvector('english', left(coalesce(note, ''), 32768)), 'B')
    || setweight(to_tsvector('english', left(coalesce(chapter, ''), 8192)), 'C')
    || setweight(to_tsvector('english', left(coalesce(attributed_work, ''), 8192)), 'B')
    || setweight(to_tsvector('english', left(coalesce(attributed_to, ''), 8192)), 'B')
  ) stored;

create index if not exists highlights_search_tsv_gin_idx
  on public.highlights using gin (search_tsv);

create index if not exists chunks_space_embedding_idx
  on public.chunks (space_id, id)
  where embedding is not null and deleted_at is null;
create index if not exists chunks_space_highlight_idx
  on public.chunks (space_id, highlight_id)
  where highlight_id is not null and deleted_at is null;
create index if not exists chunks_space_note_idx
  on public.chunks (space_id, note_id)
  where note_id is not null and deleted_at is null;

create or replace function private.library_document_eligible(
  target_document_id uuid,
  allowed_reading_statuses text[],
  allowed_brain_statuses text[]
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.documents d
    where d.id = target_document_id
      and d.deleted_at is null
      and d.space_id in (select private.space_ids_for_user())
      and exists (
        select 1
        from public.project_items pi
        where pi.space_id = d.space_id
          and pi.document_id = d.id
          and pi.deleted_at is null
          and pi.project_id in (select private.granted_project_ids('source:read'))
      )
      and exists (
        select 1
        from public.project_items pi
        where pi.space_id = d.space_id
          and pi.document_id = d.id
          and pi.deleted_at is null
          and pi.project_id in (
            select private.granted_project_ids('documents:read')
            union
            select private.granted_project_ids('brain:read')
          )
      )
      and (
        allowed_reading_statuses is null
        or d.reading_status = any(allowed_reading_statuses)
      )
      and (
        allowed_brain_statuses is null
        or d.brain_status = any(allowed_brain_statuses)
      )
  )
$$;

create or replace function private.library_eligible_document_ids(
  allowed_reading_statuses text[],
  allowed_brain_statuses text[]
)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  with user_spaces as materialized (
    select space_id from private.space_ids_for_user() as space_id
  ),
  source_projects as materialized (
    select project_id from private.granted_project_ids('source:read') as project_id
  ),
  meta_projects as materialized (
    select project_id from private.granted_project_ids('documents:read') as project_id
    union
    select project_id from private.granted_project_ids('brain:read') as project_id
  ),
  source_docs as (
    select distinct pi.space_id, pi.document_id
    from public.project_items pi
    where pi.space_id in (select space_id from user_spaces)
      and pi.project_id in (select project_id from source_projects)
      and pi.document_id is not null
      and pi.deleted_at is null
  ),
  meta_docs as (
    select distinct pi.space_id, pi.document_id
    from public.project_items pi
    where pi.space_id in (select space_id from user_spaces)
      and pi.project_id in (select project_id from meta_projects)
      and pi.document_id is not null
      and pi.deleted_at is null
  )
  select d.id
  from source_docs sd
  join meta_docs md
    on md.space_id = sd.space_id
   and md.document_id = sd.document_id
  join public.documents d
    on d.space_id = sd.space_id
   and d.id = sd.document_id
  where d.deleted_at is null
    and (
      allowed_reading_statuses is null
      or d.reading_status = any(allowed_reading_statuses)
    )
    and (
      allowed_brain_statuses is null
      or d.brain_status = any(allowed_brain_statuses)
    )
$$;

create or replace function private.library_highlight_eligible(
  target_highlight_id uuid,
  allowed_reading_statuses text[],
  allowed_brain_statuses text[],
  required_origin text,
  required_provenance text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.highlights h
    left join public.documents d
      on d.space_id = h.space_id
     and d.id = h.document_id
    where h.id = target_highlight_id
      and h.deleted_at is null
      and h.space_id in (select private.space_ids_for_user())
      and (
        exists (
          select 1
          from public.project_items pi
          where pi.space_id = h.space_id
            and pi.highlight_id = h.id
            and pi.deleted_at is null
            and pi.project_id in (
              select private.granted_project_ids('brain:read')
              union
              select private.granted_project_ids('highlights:read')
            )
        )
        or (
          h.document_id is not null
          and d.id is not null
          and d.deleted_at is null
          and exists (
            select 1
            from public.project_items pi
            where pi.space_id = d.space_id
              and pi.document_id = d.id
              and pi.deleted_at is null
              and pi.project_id in (
                select private.granted_project_ids('brain:read')
                union
                select private.granted_project_ids('highlights:read')
              )
          )
        )
      )
      and (
        required_origin is null
        or (required_origin = 'document' and h.document_id is not null)
        or (required_origin = 'standalone' and h.document_id is null)
      )
      and (
        required_provenance is null
        or h.provenance = required_provenance
      )
      and (
        h.document_id is null
        or (
          d.id is not null
          and d.deleted_at is null
          and (
            not exists (
              select 1
              from public.project_items pi
              where pi.space_id = d.space_id
                and pi.document_id = d.id
                and pi.deleted_at is null
                and pi.project_id in (select private.granted_project_ids('documents:read'))
            )
            or (
              (
                allowed_reading_statuses is null
                or d.reading_status = any(allowed_reading_statuses)
              )
              and (
                allowed_brain_statuses is null
                or d.brain_status = any(allowed_brain_statuses)
              )
            )
          )
        )
      )
  )
$$;

create or replace function private.library_eligible_highlights(
  allowed_reading_statuses text[],
  allowed_brain_statuses text[],
  required_origin text,
  required_provenance text
)
returns table (
  highlight_id uuid,
  highlight_text text,
  highlight_note text
)
language sql
stable
security definer
set search_path = ''
as $$
  with user_spaces as materialized (
    select space_id from private.space_ids_for_user() as space_id
  ),
  read_projects as materialized (
    select project_id from private.granted_project_ids('brain:read') as project_id
    union
    select project_id from private.granted_project_ids('highlights:read') as project_id
  ),
  doc_read_projects as materialized (
    select project_id from private.granted_project_ids('documents:read') as project_id
  ),
  doc_read_ids as materialized (
    select distinct pi.space_id, pi.document_id
    from public.project_items pi
    join public.documents d
      on d.space_id = pi.space_id
     and d.id = pi.document_id
     and d.deleted_at is null
    where pi.space_id in (select space_id from user_spaces)
      and pi.project_id in (select project_id from doc_read_projects)
      and pi.document_id is not null
      and pi.deleted_at is null
  ),
  read_docs as (
    select distinct pi.space_id, pi.document_id
    from public.project_items pi
    join public.documents d_inh
      on d_inh.space_id = pi.space_id
     and d_inh.id = pi.document_id
     and d_inh.deleted_at is null
    where pi.space_id in (select space_id from user_spaces)
      and pi.project_id in (select project_id from read_projects)
      and pi.document_id is not null
      and pi.deleted_at is null
  ),
  granted_highlight_ids as (
    select pi.space_id, pi.highlight_id
    from public.project_items pi
    where pi.space_id in (select space_id from user_spaces)
      and pi.project_id in (select project_id from read_projects)
      and pi.highlight_id is not null
      and pi.deleted_at is null
    union
    select h_inh.space_id, h_inh.id as highlight_id
    from read_docs rd
    join public.highlights h_inh
      on h_inh.space_id = rd.space_id
     and h_inh.document_id = rd.document_id
     and h_inh.deleted_at is null
  )
  select
    h.id as highlight_id,
    h.text as highlight_text,
    coalesce(h.note, '') as highlight_note
  from granted_highlight_ids gh
  join public.highlights h
    on h.space_id = gh.space_id
   and h.id = gh.highlight_id
  left join public.documents d
    on d.space_id = h.space_id
   and d.id = h.document_id
  where h.deleted_at is null
    and (
      required_origin is null
      or (required_origin = 'document' and h.document_id is not null)
      or (required_origin = 'standalone' and h.document_id is null)
    )
    and (
      required_provenance is null
      or h.provenance = required_provenance
    )
    and (
      h.document_id is null
      or (
        d.id is not null
        and d.deleted_at is null
        and (
          not exists (
            select 1
            from doc_read_ids dr
            where dr.space_id = d.space_id
              and dr.document_id = d.id
          )
          or (
            (
              allowed_reading_statuses is null
              or d.reading_status = any(allowed_reading_statuses)
            )
            and (
              allowed_brain_statuses is null
              or d.brain_status = any(allowed_brain_statuses)
            )
          )
        )
      )
    )
$$;

create or replace function private.library_highlight_chunk_parts(
  target_highlight_id uuid
)
returns text[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (
      select array[h.text, coalesce(h.note, '')]
      from public.highlights h
      where h.id = target_highlight_id
        and h.deleted_at is null
        and h.space_id in (select private.space_ids_for_user())
        and (
          exists (
            select 1
            from public.project_items pi
            where pi.space_id = h.space_id
              and pi.highlight_id = h.id
              and pi.deleted_at is null
              and pi.project_id in (
                select private.granted_project_ids('brain:read')
                union
                select private.granted_project_ids('highlights:read')
              )
          )
          or (
            h.document_id is not null
            and exists (
              select 1
              from public.documents dp
              join public.project_items pi
                on pi.space_id = dp.space_id
               and pi.document_id = dp.id
               and pi.deleted_at is null
              where dp.space_id = h.space_id
                and dp.id = h.document_id
                and dp.deleted_at is null
                and pi.project_id in (
                  select private.granted_project_ids('brain:read')
                  union
                  select private.granted_project_ids('highlights:read')
                )
            )
          )
        )
    ),
    array[]::text[]
  )
$$;

create or replace function private.library_visibility_digest(requested_ops text[])
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_role text := current_setting('role', true);
  v_space_id uuid;
  v_grant_id uuid;
  v_ops text[];
  v_project_pairs text;
  v_member_state text;
begin
  select s.id into v_space_id
  from public.spaces s
  where s.id in (select private.space_ids_for_user())
  limit 1;

  if v_space_id is null then
    return null;
  end if;

  if v_role = 'almetia_agent' then
    v_grant_id := private.current_grant_id();
    if v_grant_id is null then
      return null;
    end if;

    select g.operations into v_ops
    from public.agent_grants g
    left join private.api_tokens t on t.id = g.api_token_id
    where g.id = v_grant_id
      and g.space_id = v_space_id
      and g.revoked_at is null
      and g.expires_at > statement_timestamp()
      and (
        g.api_token_id is null
        or (
          t.id is not null
          and t.space_id = g.space_id
          and t.revoked_at is null
          and (t.expires_at is null or t.expires_at > statement_timestamp())
        )
      );

    if v_ops is null then
      return null;
    end if;

    select coalesce(
      string_agg(op || ':' || pid::text, ',' order by op, pid),
      ''
    )
    into v_project_pairs
    from (
      select distinct req.op, gp.pid
      from unnest(coalesce(requested_ops, array[]::text[])) as req(op)
      cross join lateral private.granted_project_ids(req.op) as gp(pid)
    ) pairs;

    select
      count(*) filter (where pi.deleted_at is null and p.deleted_at is null)::text
      || ':'
      || coalesce(max(pi.sync_seq), 0)::text
    into v_member_state
    from public.project_items pi
    join public.agent_grant_projects agp
      on agp.space_id = pi.space_id
     and agp.project_id = pi.project_id
    join public.projects p
      on p.space_id = pi.space_id
     and p.id = pi.project_id
    where agp.grant_id = v_grant_id
      and pi.space_id = v_space_id;

    return encode(
      pg_catalog.sha256(
        pg_catalog.convert_to(
          'agent|'
          || v_space_id::text
          || '|'
          || v_grant_id::text
          || '|'
          || array_to_string(
            coalesce(
              (select array_agg(o order by o) from unnest(v_ops) as o),
              array[]::text[]
            ),
            ','
          )
          || '|'
          || v_project_pairs
          || '|'
          || v_member_state,
          'utf8'
        )
      ),
      'hex'
    );
  elsif v_role = 'authenticated' then
    select
      count(*) filter (where deleted_at is null)::text
      || ':'
      || coalesce(max(sync_seq), 0)::text
    into v_member_state
    from (
      select sync_seq, deleted_at from public.projects where space_id = v_space_id
      union all
      select sync_seq, deleted_at from public.project_items where space_id = v_space_id
    ) scoped;

    return encode(
      pg_catalog.sha256(
        pg_catalog.convert_to(
          'owner|'
          || v_space_id::text
          || '|'
          || array_to_string(
            coalesce(
              (select array_agg(distinct o order by o) from unnest(coalesce(requested_ops, array[]::text[])) as o),
              array[]::text[]
            ),
            ','
          )
          || '|'
          || v_member_state,
          'utf8'
        )
      ),
      'hex'
    );
  end if;

  return null;
end;
$$;

drop policy if exists chunks_agent_select on public.chunks;
create policy chunks_agent_select on public.chunks
  for select to almetia_agent
  using (
    space_id in (select private.space_ids_for_user())
    and (
      case
        when highlight_id is not null then
          highlight_id in (select private.grant_highlight_ids('brain:read'))
          or highlight_id in (select private.grant_highlight_ids('highlights:read'))
        when note_id is not null then
          note_id in (select private.grant_note_ids('brain:read'))
        else
          document_id in (select private.grant_document_ids('source:read'))
          and (
            document_id in (select private.grant_document_ids('brain:read'))
            or document_id in (select private.grant_document_ids('documents:read'))
          )
      end
    )
  );

revoke all on function private.library_document_eligible(uuid, text[], text[]) from public, anon, authenticated;
grant execute on function private.library_document_eligible(uuid, text[], text[]) to almetia_agent;

revoke all on function private.library_eligible_document_ids(text[], text[]) from public, anon, authenticated;
grant execute on function private.library_eligible_document_ids(text[], text[]) to almetia_agent;

revoke all on function private.library_highlight_eligible(uuid, text[], text[], text, text) from public, anon, authenticated;
grant execute on function private.library_highlight_eligible(uuid, text[], text[], text, text) to almetia_agent;

revoke all on function private.library_eligible_highlights(text[], text[], text, text) from public, anon, authenticated;
grant execute on function private.library_eligible_highlights(text[], text[], text, text) to almetia_agent;

revoke all on function private.library_highlight_chunk_parts(uuid) from public, anon, authenticated;
grant execute on function private.library_highlight_chunk_parts(uuid) to almetia_agent;

revoke all on function private.library_visibility_digest(text[]) from public, anon;
grant execute on function private.library_visibility_digest(text[]) to authenticated, almetia_agent;

create or replace function private.reindex_agent_edit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  searchable text;
  has_multi_chunks boolean;
begin
  if tg_table_name = 'notes' then
    if new.title is not distinct from old.title and new.body_markdown is not distinct from old.body_markdown then
      return new;
    end if;
    searchable := new.title || E'\n\n' || new.body_markdown;
    if new.body_markdown is not distinct from old.body_markdown then
      select exists (
        select 1
        from public.chunks
        where space_id = new.space_id
          and note_id = new.id
          and deleted_at is null
          and chunk_index > 0
      )
      into has_multi_chunks;
      if has_multi_chunks then
        update public.chunks
        set content = left(searchable, 1200), embedding = null
        where space_id = new.space_id
          and note_id = new.id
          and deleted_at is null
          and chunk_index = 0;
        return new;
      end if;
    end if;
    update public.chunks set deleted_at = now()
      where space_id = new.space_id and note_id = new.id and deleted_at is null;
    if char_length(searchable) <= 1200 then
      insert into public.chunks (space_id, note_id, chunk_index, content)
      values (new.space_id, new.id, 0, searchable);
    else
      insert into public.chunks (space_id, note_id, chunk_index, content)
      select
        new.space_id,
        new.id,
        (row_number() over (order by seg.pos) - 1)::int,
        substr(searchable, seg.pos, 1200)
      from generate_series(1, char_length(searchable), 1040) as seg(pos);
    end if;
  else
    if new.note is not distinct from old.note then
      return new;
    end if;
    searchable := new.text || coalesce(E'\n\nNote: ' || nullif(new.note, ''), '');
    update public.chunks set content = searchable, embedding = null
      where space_id = new.space_id and highlight_id = new.id and deleted_at is null;
    if not found then
      insert into public.chunks (space_id, document_id, highlight_id, content)
        values (new.space_id, new.document_id, new.id, searchable);
    end if;
  end if;
  return new;
end;
$$;
revoke all on function private.reindex_agent_edit() from public, anon, authenticated, almetia_agent;

create or replace function private.replace_agent_note_chunks(
  target_note_id uuid,
  chunk_items jsonb
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_space_id uuid;
  v_count int;
begin
  if current_setting('role', true) <> 'almetia_agent' then
    raise exception 'almetia_agent role required' using errcode = '42501';
  end if;
  select n.space_id
  into v_space_id
  from public.notes n
  where n.id = target_note_id
    and n.deleted_at is null
    and n.space_id in (select private.space_ids_for_user())
    and n.id in (select private.grant_note_ids('brain:write'))
    and private.space_is_entitled(n.space_id)
  for update;
  if v_space_id is null then
    raise exception 'note write denied' using errcode = '42501';
  end if;
  if chunk_items is null or jsonb_typeof(chunk_items) <> 'array' then
    raise exception 'chunk_items must be a JSON array' using errcode = '22023';
  end if;
  v_count := jsonb_array_length(chunk_items);
  if v_count < 1 or v_count > 50000 then
    raise exception 'chunk_items length out of range' using errcode = '22023';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(chunk_items) as elem(item)
    where jsonb_typeof(elem.item) <> 'object'
      or elem.item->>'content' is null
      or char_length(elem.item->>'content') > 48000
      or jsonb_typeof(coalesce(elem.item->'anchor', '{}'::jsonb)) <> 'object'
  ) then
    raise exception 'invalid chunk item payload' using errcode = '22023';
  end if;
  with prior as (
    select distinct on (c.content) c.content, c.embedding
    from public.chunks c
    where c.space_id = v_space_id
      and c.note_id = target_note_id
      and c.deleted_at is null
      and c.embedding is not null
    order by c.content, c.chunk_index asc
  ),
  desired as (
    select
      (elem.ord - 1)::int as chunk_index,
      elem.item->>'content' as content,
      coalesce(elem.item->'anchor', '{}'::jsonb) as anchor,
      coalesce(
        nullif(elem.item->>'embedding', '')::extensions.vector(1536),
        p.embedding
      ) as embedding
    from jsonb_array_elements(chunk_items) with ordinality as elem(item, ord)
    left join prior p on p.content = elem.item->>'content'
  ),
  kept as (
    select distinct on (c.chunk_index) c.id, c.chunk_index, d.anchor
    from public.chunks c
    join desired d
      on d.chunk_index = c.chunk_index
     and d.content = c.content
     and (
       (c.embedding is null and d.embedding is null)
       or (
         c.embedding is not null
         and d.embedding is not null
         and c.embedding operator(extensions.=) d.embedding
       )
     )
    where c.space_id = v_space_id
      and c.note_id = target_note_id
      and c.deleted_at is null
    order by c.chunk_index, c.id asc
  ),
  synced_anchors as (
    update public.chunks c
    set anchor = k.anchor
    from kept k
    where c.id = k.id
      and c.anchor is distinct from k.anchor
    returning c.id
  ),
  retired as (
    update public.chunks c
    set deleted_at = now()
    where c.space_id = v_space_id
      and c.note_id = target_note_id
      and c.deleted_at is null
      and c.id not in (select id from kept)
    returning c.id
  )
  insert into public.chunks (space_id, note_id, chunk_index, content, anchor, embedding)
  select
    v_space_id,
    target_note_id,
    d.chunk_index,
    d.content,
    d.anchor,
    d.embedding
  from desired d
  where d.chunk_index not in (select chunk_index from kept)
  order by d.chunk_index;
end;
$$;
revoke all on function private.replace_agent_note_chunks(uuid, jsonb) from public, anon, authenticated;
grant execute on function private.replace_agent_note_chunks(uuid, jsonb) to almetia_agent;
