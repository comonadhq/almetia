create schema if not exists private;
create schema if not exists util;

revoke all on schema private from public, anon, authenticated;
revoke all on schema util from public, anon;
grant usage on schema util to authenticated;

create sequence if not exists util.sync_seq_counter as bigint start with 1 increment by 1;
revoke all on sequence util.sync_seq_counter from public, anon;
grant usage, select on sequence util.sync_seq_counter to authenticated;

create or replace function util.next_sync_seq()
returns bigint
language sql
volatile
security definer
set search_path = ''
as $$
  select nextval('util.sync_seq_counter')
$$;

revoke all on function util.next_sync_seq() from public, anon;
grant execute on function util.next_sync_seq() to authenticated;

create or replace function util.generate_inbox()
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  alphabet constant text := '0123456789abcdefghjkmnpqrstvwxyz';
  raw_bytes bytea := extensions.gen_random_bytes(10);
  result text := '';
  idx integer;
begin
  for idx in 0..9 loop
    result := result || substr(alphabet, (get_byte(raw_bytes, idx) % 32) + 1, 1);
  end loop;
  return result;
end;
$$;

revoke all on function util.generate_inbox() from public, anon, authenticated;

create or replace function util.set_updated_at()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function util.set_updated_at() from public, anon, authenticated;

create or replace function util.bump_sync_seq()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.sync_seq := nextval('util.sync_seq_counter');
  new.sync_xid := pg_current_xact_id()::text::bigint;
  return new;
end;
$$;

revoke all on function util.bump_sync_seq() from public, anon, authenticated;
