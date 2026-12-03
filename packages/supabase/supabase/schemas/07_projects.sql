create table public.projects (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  name text not null,
  description_markdown text not null default '',
  status text not null default 'active',
  learning_paused boolean not null default false,
  email_alias text,
  sync_seq bigint not null default util.next_sync_seq(),
  sync_xid bigint not null default (pg_current_xact_id()::text::bigint),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint projects_pkey primary key (id),
  constraint projects_space_id_id_key unique (space_id, id),
  constraint projects_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint projects_name_check check (char_length(btrim(name)) between 1 and 200),
  constraint projects_status_check check (status in ('active', 'archived')),
  constraint projects_email_alias_check check (email_alias is null or email_alias ~ '^[a-z0-9][a-z0-9-]{0,31}$')
);

create index projects_space_sync_idx on public.projects (space_id, sync_seq);
create index projects_space_sync_xid_idx on public.projects (space_id, sync_xid, sync_seq);
create unique index projects_space_name_uidx
  on public.projects (space_id, lower(btrim(name)))
  where deleted_at is null;
create unique index projects_space_email_alias_uidx
  on public.projects (space_id, email_alias)
  where email_alias is not null and deleted_at is null;

alter table public.projects enable row level security;
alter table public.projects force row level security;

create policy projects_space_all on public.projects
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.projects from public, anon;
grant select, insert, update, delete on table public.projects to authenticated;

create trigger projects_set_updated_at
  before update on public.projects
  for each row execute function util.set_updated_at();

create trigger projects_bump_sync_seq
  before update on public.projects
  for each row execute function util.bump_sync_seq();

create table public.project_items (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  project_id uuid not null,
  document_id uuid,
  highlight_id uuid,
  note_id uuid,
  sync_seq bigint not null default util.next_sync_seq(),
  sync_xid bigint not null default (pg_current_xact_id()::text::bigint),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint project_items_pkey primary key (id),
  constraint project_items_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint project_items_project_fkey foreign key (space_id, project_id) references public.projects (space_id, id) on delete cascade,
  constraint project_items_document_fkey foreign key (space_id, document_id) references public.documents (space_id, id) on delete cascade,
  constraint project_items_highlight_fkey foreign key (space_id, highlight_id) references public.highlights (space_id, id) on delete cascade,
  constraint project_items_note_fkey foreign key (space_id, note_id) references public.notes (space_id, id) on delete cascade,
  constraint project_items_subject_check check (num_nonnulls(document_id, highlight_id, note_id) = 1)
);

create index project_items_space_sync_idx on public.project_items (space_id, sync_seq);
create index project_items_space_sync_xid_idx on public.project_items (space_id, sync_xid, sync_seq);
create index project_items_project_idx on public.project_items (space_id, project_id) where deleted_at is null;
create unique index project_items_document_uidx
  on public.project_items (space_id, document_id, project_id)
  where document_id is not null and deleted_at is null;
create unique index project_items_highlight_uidx
  on public.project_items (space_id, highlight_id, project_id)
  where highlight_id is not null and deleted_at is null;
create unique index project_items_note_uidx
  on public.project_items (space_id, note_id, project_id)
  where note_id is not null and deleted_at is null;

alter table public.project_items enable row level security;
alter table public.project_items force row level security;

create policy project_items_space_all on public.project_items
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.project_items from public, anon;
grant select, insert, update, delete on table public.project_items to authenticated;

create trigger project_items_set_updated_at
  before update on public.project_items
  for each row execute function util.set_updated_at();

create trigger project_items_bump_sync_seq
  before update on public.project_items
  for each row execute function util.bump_sync_seq();
