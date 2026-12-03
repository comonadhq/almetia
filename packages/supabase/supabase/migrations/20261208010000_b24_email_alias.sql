alter table public.projects
  add column if not exists email_alias text;

alter table public.projects
  drop constraint if exists projects_email_alias_check;

alter table public.projects
  add constraint projects_email_alias_check
    check (email_alias is null or email_alias ~ '^[a-z0-9][a-z0-9-]{0,31}$');

create unique index if not exists projects_space_email_alias_uidx
  on public.projects (space_id, email_alias)
  where email_alias is not null and deleted_at is null;
