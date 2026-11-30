alter table public.documents
  add column if not exists fetch_error text,
  add column if not exists fetch_attempts integer not null default 0;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'documents_fetch_attempts_check'
      and conrelid = 'public.documents'::regclass
  ) then
    alter table public.documents
      add constraint documents_fetch_attempts_check check (fetch_attempts >= 0);
  end if;
end $$;

create index if not exists documents_fetch_stalled_idx
  on public.documents (fetch_status, updated_at)
  where fetch_status in ('pending', 'fetching') and deleted_at is null;
