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
