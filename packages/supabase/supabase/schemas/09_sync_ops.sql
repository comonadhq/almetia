create table public.sync_ops (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  client_op_id text not null,
  op_kind text not null,
  payload_hash text not null,
  status text not null,
  result_json jsonb not null default '{}'::jsonb,
  applied_at timestamptz not null default now(),
  constraint sync_ops_pkey primary key (id),
  constraint sync_ops_space_client_op_uidx unique (space_id, client_op_id),
  constraint sync_ops_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint sync_ops_client_op_id_check check (char_length(btrim(client_op_id)) between 1 and 256),
  constraint sync_ops_op_kind_check check (
    op_kind in (
      'project.create',
      'project.update',
      'project.delete',
      'project.items.add',
      'project.items.remove',
      'highlight.create',
      'highlight.update',
      'highlight.delete',
      'highlight.standalone.create',
      'highlight.standalone.update',
      'document.triage',
      'document.update_progress',
      'document.delete',
      'note.upsert',
      'recall.review',
      'capture.create',
      'learning.enrolment.set',
      'learning.enrolment.bulk_pause',
      'project.learning_pause.set',
      'removal.confirm',
      'review.event.record'
    )
  ),
  constraint sync_ops_payload_hash_check check (char_length(btrim(payload_hash)) between 1 and 128),
  constraint sync_ops_status_check check (status in ('applied', 'conflict', 'rejected'))
);

create index sync_ops_space_applied_idx on public.sync_ops (space_id, applied_at desc);

alter table public.sync_ops enable row level security;
alter table public.sync_ops force row level security;

create policy sync_ops_select_own on public.sync_ops
  for select to authenticated
  using (space_id in (select private.space_ids_for_user()));

create policy sync_ops_insert_own on public.sync_ops
  for insert to authenticated
  with check (space_id in (select private.space_ids_for_user()));

revoke all on table public.sync_ops from public, anon, authenticated;
grant select, insert on table public.sync_ops to authenticated;
