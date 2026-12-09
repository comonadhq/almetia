alter table public.documents
  add constraint documents_kind_check_next check (
    kind in ('book', 'web', 'pdf', 'epub', 'newsletter', 'video', 'podcast', 'image')
  ) not valid;

alter table public.documents
  validate constraint documents_kind_check_next;

alter table public.documents
  drop constraint documents_kind_check;

alter table public.documents
  rename constraint documents_kind_check_next to documents_kind_check;
