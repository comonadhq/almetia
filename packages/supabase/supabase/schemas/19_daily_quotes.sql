create table public.daily_quotes (
  space_id uuid not null,
  pinned_date text not null,
  highlight_id uuid,
  note_id uuid,
  pinned_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint daily_quotes_pkey primary key (space_id),
  constraint daily_quotes_space_id_fkey
    foreign key (space_id) references public.spaces (id) on delete cascade,
  constraint daily_quotes_highlight_fkey
    foreign key (space_id, highlight_id) references public.highlights (space_id, id) on delete cascade,
  constraint daily_quotes_note_fkey
    foreign key (space_id, note_id) references public.notes (space_id, id) on delete cascade,
  constraint daily_quotes_date_check check (
    pinned_date ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
    and (
      substring(pinned_date, 6, 2) in ('01', '03', '05', '07', '08', '10', '12')
      or (
        substring(pinned_date, 6, 2) in ('04', '06', '09', '11')
        and substring(pinned_date, 9, 2)::int <= 30
      )
      or (
        substring(pinned_date, 6, 2) = '02'
        and (
          substring(pinned_date, 9, 2)::int <= 28
          or (
            substring(pinned_date, 9, 2)::int = 29
            and (
              (substring(pinned_date, 1, 4)::int % 4 = 0 and substring(pinned_date, 1, 4)::int % 100 <> 0)
              or substring(pinned_date, 1, 4)::int % 400 = 0
            )
          )
        )
      )
    )
  ),
  constraint daily_quotes_subject_check check (
    num_nonnulls(highlight_id, note_id) = 1
  )
);

create index daily_quotes_highlight_idx
  on public.daily_quotes (space_id, highlight_id)
  where highlight_id is not null;

create index daily_quotes_note_idx
  on public.daily_quotes (space_id, note_id)
  where note_id is not null;

alter table public.daily_quotes enable row level security;
alter table public.daily_quotes force row level security;

create policy daily_quotes_space_all on public.daily_quotes
  for all to authenticated
  using (space_id in (select private.space_ids_for_user()))
  with check (space_id in (select private.space_ids_for_user()));

create policy daily_quotes_entitled_insert on public.daily_quotes
  as restrictive
  for insert to authenticated
  with check (private.space_is_entitled(space_id));

create policy daily_quotes_entitled_update on public.daily_quotes
  as restrictive
  for update to authenticated
  using (private.space_is_entitled(space_id))
  with check (private.space_is_entitled(space_id));

create policy daily_quotes_entitled_delete on public.daily_quotes
  as restrictive
  for delete to authenticated
  using (private.space_is_entitled(space_id));

revoke all on table public.daily_quotes from public, anon, authenticated, almetia_agent;
grant select, insert, update, delete on table public.daily_quotes to authenticated;

create trigger daily_quotes_set_updated_at
  before update on public.daily_quotes
  for each row execute function util.set_updated_at();
