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
        E'^[\\s\u00a0\ufeff\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\\s\u00a0\ufeff\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$',
        '',
        'g'
      )
      || chr(31)
      || lower(
        btrim(
          regexp_replace(
            text,
            E'[\\s\u00a0\ufeff\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+',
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

create index if not exists highlights_space_provenance_idx
  on public.highlights (space_id, provenance)
  where document_id is null and deleted_at is null;

create unique index highlights_space_doc_hash_uidx
  on public.highlights (space_id, document_id, content_hash)
  where document_id is not null and deleted_at is null;

create unique index highlights_space_standalone_hash_uidx
  on public.highlights (space_id, content_hash)
  where document_id is null and converted_from_document_id is null and deleted_at is null;
