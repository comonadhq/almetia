create table private.stripe_webhook_events (
  event_id text not null,
  event_type text not null,
  space_id uuid,
  stripe_created_at timestamptz,
  processed_at timestamptz not null default now(),
  outcome text not null,
  constraint stripe_webhook_events_pkey primary key (event_id),
  constraint stripe_webhook_events_space_id_fkey foreign key (space_id) references public.spaces (id) on delete set null,
  constraint stripe_webhook_events_outcome_check check (
    outcome in ('applied', 'ignored_stale', 'ignored_deleted_space', 'ignored_unhandled')
  )
);

create index stripe_webhook_events_space_idx
  on private.stripe_webhook_events (space_id, processed_at desc)
  where space_id is not null;

revoke all on table private.stripe_webhook_events from public, anon, authenticated;

-- Restrictive write policies enforce paid/trial entitlement at the Supabase boundary
-- while keeping authenticated SELECT reads and exports open for lapsed Spaces.
create policy users_entitled_update on public.users
  as restrictive
  for update to authenticated
  using (private.caller_space_is_entitled())
  with check (private.caller_space_is_entitled());

create policy spaces_entitled_update on public.spaces
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(id))
  with check (private.space_is_entitled(id));

create policy sources_entitled_insert on public.sources
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
create policy sources_entitled_update on public.sources
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
create policy sources_entitled_delete on public.sources
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

create policy documents_entitled_insert on public.documents
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
create policy documents_entitled_update on public.documents
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
create policy documents_entitled_delete on public.documents
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

create policy document_snapshots_entitled_insert on public.document_snapshots
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
create policy document_snapshots_entitled_update on public.document_snapshots
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
create policy document_snapshots_entitled_delete on public.document_snapshots
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

create policy notes_entitled_insert on public.notes
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
create policy notes_entitled_update on public.notes
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
create policy notes_entitled_delete on public.notes
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

create policy tags_entitled_insert on public.tags
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
create policy tags_entitled_update on public.tags
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
create policy tags_entitled_delete on public.tags
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

create policy highlights_entitled_insert on public.highlights
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
create policy highlights_entitled_update on public.highlights
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
create policy highlights_entitled_delete on public.highlights
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

create policy recall_cards_entitled_insert on public.recall_cards
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
create policy recall_cards_entitled_update on public.recall_cards
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
create policy recall_cards_entitled_delete on public.recall_cards
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

create policy knowledge_links_entitled_insert on public.knowledge_links
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
create policy knowledge_links_entitled_update on public.knowledge_links
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
create policy knowledge_links_entitled_delete on public.knowledge_links
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

create policy chunks_entitled_insert on public.chunks
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
create policy chunks_entitled_update on public.chunks
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
create policy chunks_entitled_delete on public.chunks
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

create policy projects_entitled_insert on public.projects
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
create policy projects_entitled_update on public.projects
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
create policy projects_entitled_delete on public.projects
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

create policy project_items_entitled_insert on public.project_items
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
create policy project_items_entitled_update on public.project_items
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
create policy project_items_entitled_delete on public.project_items
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

create policy capture_uploads_entitled_insert on public.capture_uploads
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));

create policy capture_events_entitled_insert on public.capture_events
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));

create policy sync_ops_entitled_insert on public.sync_ops
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));

create policy learning_enrolments_entitled_insert on public.learning_enrolments
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
create policy learning_enrolments_entitled_update on public.learning_enrolments
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));
create policy learning_enrolments_entitled_delete on public.learning_enrolments
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

create policy review_events_entitled_insert on public.review_events
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));
