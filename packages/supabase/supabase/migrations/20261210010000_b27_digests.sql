-- B27/S1: Study digest delivery idempotency ledger (`public.digest_deliveries`).

create table public.digest_deliveries (
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  digest_date text not null,
  channel text not null,
  status text not null default 'sending',
  item_count integer not null default 0,
  provider_message_id text,
  error_message text,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint digest_deliveries_pkey primary key (id),
  constraint digest_deliveries_space_date_channel_key unique (space_id, digest_date, channel),
  constraint digest_deliveries_space_id_fkey foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint digest_deliveries_date_check check (
    digest_date ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
  ),
  constraint digest_deliveries_channel_check check (channel in ('email', 'telegram')),
  constraint digest_deliveries_status_check check (status in ('sending', 'sent', 'failed')),
  constraint digest_deliveries_item_count_check check (item_count >= 0),
  constraint digest_deliveries_sent_at_check check (
    (status = 'sent' and sent_at is not null) or status <> 'sent'
  )
);

create index digest_deliveries_space_date_idx
  on public.digest_deliveries (space_id, digest_date desc);

alter table public.digest_deliveries enable row level security;
alter table public.digest_deliveries force row level security;

create policy digest_deliveries_space_all on public.digest_deliveries
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

create policy digest_deliveries_entitled_insert on public.digest_deliveries
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));

create policy digest_deliveries_entitled_update on public.digest_deliveries
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));

create policy digest_deliveries_entitled_delete on public.digest_deliveries
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

revoke all on table public.digest_deliveries from public, anon, authenticated, almetia_agent;
grant select, insert, update, delete on table public.digest_deliveries to authenticated;

create trigger digest_deliveries_set_updated_at
  before update on public.digest_deliveries
  for each row execute function util.set_updated_at();
