alter table public.review_logs
  add column if not exists client_event_id uuid not null default gen_random_uuid(),
  add column if not exists client_reviewed_at timestamptz,
  add column if not exists result_snapshot jsonb;

create unique index if not exists review_logs_space_event_uidx
  on public.review_logs (space_id, client_event_id);
