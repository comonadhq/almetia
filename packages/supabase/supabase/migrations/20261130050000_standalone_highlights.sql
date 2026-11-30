alter table public.highlights
  alter column document_id drop not null,
  add column if not exists provenance text,
  add column if not exists attributed_to text,
  add column if not exists attributed_work text,
  add column if not exists attributed_url text,
  add column if not exists attributed_locator text,
  add column if not exists converted_from_document_id uuid;

alter table public.highlights
  drop constraint if exists highlights_document_id_fkey;

alter table public.highlights
  add constraint highlights_document_fkey
  foreign key (space_id, document_id)
  references public.documents (space_id, id)
  on delete no action;

alter table public.highlights
  add constraint highlights_provenance_check
  check (provenance in ('unverified', 'verified', 'secondhand', 'disputed'));

alter table public.highlights
  add constraint highlights_origin_check
  check (
    (
      document_id is not null
      and provenance is null
      and converted_from_document_id is null
      and num_nonnulls(attributed_to, attributed_work, attributed_url, attributed_locator) = 0
    )
    or (
      document_id is null
      and provenance is not null
      and num_nonnulls(location_start, location_end, chapter) = 0
      and anchor = '{}'::jsonb
    )
  );

drop index if exists public.highlights_space_doc_hash_uidx;

update public.highlights
set content_hash = encode(
  sha256(
    convert_to(
      'document'
      || chr(31)
      || document_id::text
      || chr(31)
      || regexp_replace(
        coalesce(location_start, ''),
        E'^[\t\n\u000b\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+|[\t\n\u000b\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$',
        '',
        'g'
      )
      || chr(31)
      || lower(
        btrim(
          regexp_replace(
            text,
            E'[\t\n\u000b\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+',
            ' ',
            'g'
          )
        )
      ),
      'UTF8'
    )
  ),
  'hex'
)
where document_id is not null;

do $$
begin
  create temporary table if not exists _b06_highlight_dups (
    space_id uuid not null,
    keeper_id uuid not null,
    duplicate_id uuid not null
  ) on commit drop;

  truncate table _b06_highlight_dups;

  insert into _b06_highlight_dups (space_id, keeper_id, duplicate_id)
  with ranked as (
    select
      id,
      space_id,
      first_value(id) over (
        partition by space_id, document_id, content_hash
        order by
          (note is not null and btrim(note) <> '') desc,
          is_favorite desc,
          created_at asc,
          id asc
      ) as keeper_id,
      row_number() over (
        partition by space_id, document_id, content_hash
        order by
          (note is not null and btrim(note) <> '') desc,
          is_favorite desc,
          created_at asc,
          id asc
      ) as rn
    from public.highlights
    where document_id is not null
      and deleted_at is null
  )
  select space_id, keeper_id, id
  from ranked
  where rn > 1;

  if exists (select 1 from _b06_highlight_dups) then
    with group_rows as (
      select
        d.keeper_id,
        h.id,
        h.note,
        h.color,
        h.location_end,
        h.chapter,
        h.anchor,
        h.is_favorite,
        h.created_at
      from (
        select distinct keeper_id from _b06_highlight_dups
      ) d
      join public.highlights h
        on h.id = d.keeper_id
        or h.id in (
          select dup.duplicate_id
          from _b06_highlight_dups dup
          where dup.keeper_id = d.keeper_id
        )
    ),
    distinct_notes as (
      select
        keeper_id,
        btrim(note) as clean_note,
        min(case when id = keeper_id then 0 else 1 end) as priority,
        min(created_at) as first_seen_at
      from group_rows
      where note is not null
        and btrim(note) <> ''
      group by keeper_id, btrim(note)
    ),
    merged_notes as (
      select
        keeper_id,
        string_agg(clean_note, E'\n\n' order by priority asc, first_seen_at asc, clean_note asc) as combined_note
      from distinct_notes
      group by keeper_id
    ),
    merged_meta as (
      select
        keeper_id,
        bool_or(is_favorite) as any_favorite,
        (array_agg(color order by (id = keeper_id) desc, created_at asc, id asc) filter (where color is not null))[1] as best_color,
        (array_agg(location_end order by (id = keeper_id) desc, created_at asc, id asc) filter (where location_end is not null))[1] as best_location_end,
        (array_agg(chapter order by (id = keeper_id) desc, created_at asc, id asc) filter (where chapter is not null))[1] as best_chapter,
        (array_agg(anchor order by (id = keeper_id) desc, created_at asc, id asc) filter (where anchor <> '{}'::jsonb))[1] as best_anchor
      from group_rows
      group by keeper_id
    )
    update public.highlights k
    set
      note = coalesce(mn.combined_note, k.note),
      is_favorite = mm.any_favorite,
      color = coalesce(k.color, mm.best_color),
      location_end = coalesce(k.location_end, mm.best_location_end),
      chapter = coalesce(k.chapter, mm.best_chapter),
      anchor = case when k.anchor = '{}'::jsonb and mm.best_anchor is not null then mm.best_anchor else k.anchor end
    from merged_meta mm
    left join merged_notes mn on mn.keeper_id = mm.keeper_id
    where k.id = mm.keeper_id;

    update public.recall_cards rc
    set highlight_id = d.keeper_id
    from _b06_highlight_dups d
    where rc.highlight_id = d.duplicate_id;

    with dup_pi as (
      select
        pi.id,
        d.keeper_id,
        pi.project_id,
        exists (
          select 1
          from public.project_items existing
          where existing.space_id = pi.space_id
            and existing.project_id = pi.project_id
            and existing.highlight_id = d.keeper_id
            and existing.deleted_at is null
        ) as keeper_has_membership,
        row_number() over (
          partition by pi.space_id, d.keeper_id, pi.project_id
          order by pi.created_at asc, pi.id asc
        ) as dup_rank
      from public.project_items pi
      join _b06_highlight_dups d on d.duplicate_id = pi.highlight_id
      where pi.deleted_at is null
    )
    update public.project_items pi
    set deleted_at = now()
    from dup_pi
    where pi.id = dup_pi.id
      and (dup_pi.keeper_has_membership or dup_pi.dup_rank > 1);

    update public.project_items pi
    set highlight_id = d.keeper_id
    from _b06_highlight_dups d
    where pi.highlight_id = d.duplicate_id
      and pi.deleted_at is null;

    update public.knowledge_links kl
    set from_id = d.keeper_id
    from _b06_highlight_dups d
    where kl.from_type = 'highlight'
      and kl.from_id = d.duplicate_id;

    update public.knowledge_links kl
    set to_id = d.keeper_id
    from _b06_highlight_dups d
    where kl.to_type = 'highlight'
      and kl.to_id = d.duplicate_id;

    with adoptable_chunks as (
      select
        c.id,
        d.keeper_id,
        row_number() over (partition by d.keeper_id order by c.id asc) as rn
      from public.chunks c
      join _b06_highlight_dups d on d.duplicate_id = c.highlight_id
      where c.deleted_at is null
        and not exists (
          select 1
          from public.chunks kc
          where kc.highlight_id = d.keeper_id
            and kc.deleted_at is null
        )
    )
    update public.chunks c
    set highlight_id = ac.keeper_id
    from adoptable_chunks ac
    where c.id = ac.id
      and ac.rn = 1;

    update public.chunks c
    set content = case
      when k.note is not null and btrim(k.note) <> '' then k.text || E'\n\nNote: ' || k.note
      else k.text
    end
    from public.highlights k
    where c.highlight_id = k.id
      and c.deleted_at is null
      and k.id in (select distinct keeper_id from _b06_highlight_dups);

    update public.chunks c
    set deleted_at = now()
    from _b06_highlight_dups d
    where c.highlight_id = d.duplicate_id
      and c.deleted_at is null;

    update public.highlights h
    set deleted_at = now()
    from _b06_highlight_dups d
    where h.id = d.duplicate_id
      and h.deleted_at is null;
  end if;
end $$;

create index if not exists highlights_space_provenance_idx
  on public.highlights (space_id, provenance)
  where document_id is null and deleted_at is null;

create unique index highlights_space_doc_hash_uidx
  on public.highlights (space_id, document_id, content_hash)
  where document_id is not null and deleted_at is null;

create unique index highlights_space_standalone_hash_uidx
  on public.highlights (space_id, content_hash)
  where document_id is null and converted_from_document_id is null and deleted_at is null;
