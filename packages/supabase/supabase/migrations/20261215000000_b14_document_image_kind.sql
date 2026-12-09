alter table public.documents
  add constraint documents_kind_check_next check (
    kind in ('book', 'web', 'pdf', 'epub', 'newsletter', 'video', 'podcast', 'image')
  ) not valid;
