alter table public.documents
  drop constraint documents_kind_check;

alter table public.documents
  rename constraint documents_kind_check_next to documents_kind_check;
