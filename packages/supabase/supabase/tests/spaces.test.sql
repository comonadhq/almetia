begin;

select plan(60);

-- [control:pgtap-space-isolation] [criterion:RLS-1]
-- 1. All 12 public tables enforce FORCE ROW LEVEL SECURITY.
select is(
  (
    select count(*)::integer
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind = 'r'
      and c.relname in (
        'users', 'spaces', 'sources', 'documents', 'document_snapshots',
        'notes', 'tags', 'highlights', 'recall_cards', 'review_logs',
        'knowledge_links', 'chunks'
      )
      and c.relrowsecurity = true
      and c.relforcerowsecurity = true
  ),
  12,
  'all 12 public tables enable and force RLS'
);

-- 2. Private credential tables grant zero privileges to anon and authenticated.
select ok(
  not has_table_privilege('authenticated', 'private.api_tokens', 'SELECT')
  and not has_table_privilege('anon', 'private.api_tokens', 'SELECT'),
  'private.api_tokens grants no SELECT to authenticated or anon'
);
select ok(
  not has_table_privilege('authenticated', 'private.oauth_tokens', 'SELECT')
  and not has_table_privilege('authenticated', 'private.oauth_codes', 'SELECT')
  and not has_table_privilege('authenticated', 'private.oauth_clients', 'SELECT'),
  'private.oauth_* tables grant no SELECT to authenticated'
);

-- 3. [criterion:SIGNUP-1] Sign-up trigger creates 1 user + 1 Space atomically.
insert into auth.users (id, email)
values
  ('11111111-1111-4111-8111-111111111111', 'alice@almetia.test'),
  ('22222222-2222-4222-8222-222222222222', 'bob@almetia.test');

select is(
  (select count(*)::integer from public.users where id = '11111111-1111-4111-8111-111111111111'),
  1,
  'sign-up creates public.users row for Alice'
);
select is(
  (select count(*)::integer from public.spaces where owner_id = '11111111-1111-4111-8111-111111111111'),
  1,
  'sign-up creates exactly one Space for Alice'
);
select ok(
  (select inbox_slug ~ '^[0-9a-hjkmnp-tv-z]{10}$' from public.spaces where owner_id = '11111111-1111-4111-8111-111111111111'),
  'sign-up generates a valid 10-char Crockford inbox_slug'
);

-- Duplicate owner_id is rejected by unique constraint.
select throws_ok(
  $$insert into public.spaces (owner_id, inbox_slug) values ('11111111-1111-4111-8111-111111111111', '0123456789')$$,
  '23505',
  null,
  'duplicate owner_id on public.spaces fails with unique_violation'
);

-- Authenticated user cannot directly UPDATE inbox_slug, and can rotate via public.rotate_space_inbox_slug().
create temp table _alice_initial_slug as
select inbox_slug from public.spaces where owner_id = '11111111-1111-4111-8111-111111111111';
grant select on table _alice_initial_slug to authenticated;

select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select throws_ok(
  $$update public.spaces set inbox_slug = '0123456789'$$,
  '42501',
  null,
  'authenticated cannot directly update spaces.inbox_slug'
);

select ok(
  (
    select r.inbox_slug ~ '^[0-9a-hjkmnp-tv-z]{10}$'
       and r.inbox_slug <> (select inbox_slug from _alice_initial_slug)
       and r.inbox_slug_rotated_at is not null
    from public.rotate_space_inbox_slug() r
  ),
  'authenticated can rotate own Space inbox_slug via security definer function'
);

select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', '{}', true);

select throws_ok(
  $$select * from public.rotate_space_inbox_slug()$$,
  '42501',
  null,
  'empty claims cannot rotate inbox_slug'
);

reset role;

-- Bounded inbox_slug collision retry: 1 collision then success on attempt 2.
create temp sequence _slug_calls start 1;

create or replace function util.generate_inbox()
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c bigint;
  existing text;
begin
  c := nextval('pg_temp._slug_calls');
  select inbox_slug into existing from public.spaces where owner_id = '11111111-1111-4111-8111-111111111111';
  if c = 1 then
    return existing;
  end if;
  return 'abcdefghjk';
end;
$$;

insert into auth.users (id, email)
values ('33333333-3333-4333-8333-333333333333', 'carol@almetia.test');

select is(
  (select inbox_slug from public.spaces where owner_id = '33333333-3333-4333-8333-333333333333'),
  'abcdefghjk',
  'sign-up retries on inbox_slug collision and succeeds on attempt 2'
);

-- Unrecoverable collision past retry limit (3 collisions) rolls back auth.users + public.users atomically.
create or replace function util.generate_inbox()
returns text
language sql
volatile
security definer
set search_path = ''
as $$
  select inbox_slug from public.spaces where owner_id = '11111111-1111-4111-8111-111111111111'
$$;

select throws_ok(
  $$insert into auth.users (id, email) values ('44444444-4444-4444-8444-444444444444', 'dave@almetia.test')$$,
  '23505',
  null,
  '3 consecutive inbox_slug collisions fail sign-up atomically'
);

select is(
  (select count(*)::integer from public.users where id = '44444444-4444-4444-8444-444444444444'),
  0,
  'failed sign-up leaves zero orphan public.users rows'
);

-- Seed 1 row per tenant table inside Alice's Space as Alice.
select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

do $$
declare
  alice_space uuid;
  src_id uuid := 'aaaaaaaa-0001-4000-8000-000000000001';
  doc_id uuid := 'aaaaaaaa-0002-4000-8000-000000000002';
  note_id uuid := 'aaaaaaaa-0003-4000-8000-000000000003';
  hl_id uuid := 'aaaaaaaa-0004-4000-8000-000000000004';
  card_id uuid := 'aaaaaaaa-0005-4000-8000-000000000005';
begin
  select id into alice_space from public.spaces;
  insert into public.sources (id, space_id, kind, name) values (src_id, alice_space, 'kindle_cloud', 'Kindle');
  insert into public.documents (id, space_id, source_id, kind, title, reading_status, brain_status)
    values (doc_id, alice_space, src_id, 'book', 'The Odyssey', 'archived', 'evergreen');
  insert into public.document_snapshots (space_id, document_id, markdown_content, extracted_with, content_hash)
    values (alice_space, doc_id, '# Odyssey', 'defuddle', 'hash-snap-1');
  insert into public.notes (id, space_id, title, slug, body_markdown)
    values (note_id, alice_space, 'Metis', 'metis', 'Resourceful intelligence');
  insert into public.tags (space_id, name, slug)
    values (alice_space, 'Classics', 'classics');
  insert into public.highlights (id, space_id, document_id, text, content_hash)
    values (hl_id, alice_space, doc_id, 'Tell me, Muse, of the man of many turns', 'hash-hl-1');
  insert into public.recall_cards (id, space_id, highlight_id, mode, front)
    values (card_id, alice_space, hl_id, 'passive_resurface', 'Tell me, Muse');
  insert into public.review_logs (space_id, card_id, client_event_id, rating, client_reviewed_at)
    values (alice_space, card_id, 'aaaaaaaa-0006-4000-8000-000000000006', 3, '2026-11-29T12:00:00Z');
  insert into public.knowledge_links (space_id, from_type, from_id, to_type, to_id, relation)
    values (alice_space, 'note', note_id, 'highlight', hl_id, 'backlink');
  insert into public.chunks (space_id, document_id, highlight_id, content)
    values (alice_space, doc_id, hl_id, 'Tell me, Muse, of the man of many turns');
end $$;

-- Verify Alice sees her own rows (positive control).
select is((select count(*)::integer from public.spaces), 1, 'Alice reads her 1 Space');
select is((select count(*)::integer from public.sources), 1, 'Alice reads her 1 Source');
select is((select count(*)::integer from public.documents), 1, 'Alice reads her 1 Document');
select is((select count(*)::integer from public.document_snapshots), 1, 'Alice reads her 1 Snapshot');
select is((select count(*)::integer from public.notes), 1, 'Alice reads her 1 Note');
select is((select count(*)::integer from public.tags), 1, 'Alice reads her 1 Tag');
select is((select count(*)::integer from public.highlights), 1, 'Alice reads her 1 Highlight');
select is((select count(*)::integer from public.recall_cards), 1, 'Alice reads her 1 Recall Card');
select is((select count(*)::integer from public.review_logs), 1, 'Alice reads her 1 Review Log');
select is((select count(*)::integer from public.knowledge_links), 1, 'Alice reads her 1 Knowledge Link');
select is((select count(*)::integer from public.chunks), 1, 'Alice reads her 1 Chunk');

-- Capture Space IDs as postgres for cross-Space write probes.
reset role;
create temp table _probe_ids as
select
  (select id from public.spaces where owner_id = '11111111-1111-4111-8111-111111111111') as alice_space,
  (select id from public.spaces where owner_id = '22222222-2222-4222-8222-222222222222') as bob_space;
grant select on table _probe_ids to authenticated;

-- Switch to Bob: Bob reads 0 rows owned by Alice across all 11 tenant tables.
select set_config('request.jwt.claim.sub', '22222222-2222-4222-8222-222222222222', true);
select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}', true);
set local role authenticated;

select is((select count(*)::integer from public.spaces where id = (select alice_space from _probe_ids)), 0, 'Bob reads 0 Alice spaces');
select is((select count(*)::integer from public.sources), 0, 'Bob reads 0 Alice sources');
select is((select count(*)::integer from public.documents), 0, 'Bob reads 0 Alice documents');
select is((select count(*)::integer from public.document_snapshots), 0, 'Bob reads 0 Alice snapshots');
select is((select count(*)::integer from public.notes), 0, 'Bob reads 0 Alice notes');
select is((select count(*)::integer from public.tags), 0, 'Bob reads 0 Alice tags');
select is((select count(*)::integer from public.highlights), 0, 'Bob reads 0 Alice highlights');
select is((select count(*)::integer from public.recall_cards), 0, 'Bob reads 0 Alice recall_cards');
select is((select count(*)::integer from public.review_logs), 0, 'Bob reads 0 Alice review_logs');
select is((select count(*)::integer from public.knowledge_links), 0, 'Bob reads 0 Alice knowledge_links');
select is((select count(*)::integer from public.chunks), 0, 'Bob reads 0 Alice chunks');

-- Bob cannot INSERT into Alice's Space.
select throws_ok(
  $$insert into public.documents (space_id, kind, title) values ((select alice_space from _probe_ids), 'web', 'Injected')$$,
  '42501',
  null,
  'Bob INSERT into Alice Space fails RLS WITH CHECK'
);

-- Bob UPDATE / DELETE targeting Alice's Document affects 0 rows.
with upd as (
  update public.documents set title = 'Hijacked'
  where id = 'aaaaaaaa-0002-4000-8000-000000000002'
  returning id
)
select is((select count(*)::integer from upd), 0, 'Bob UPDATE on Alice document affects 0 rows');

with del as (
  delete from public.documents
  where id = 'aaaaaaaa-0002-4000-8000-000000000002'
  returning id
)
select is((select count(*)::integer from del), 0, 'Bob DELETE on Alice document affects 0 rows');

-- Alice cannot transfer her Document into Bob's Space via UPDATE space_id.
reset role;
select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select throws_ok(
  $$update public.documents set space_id = (select bob_space from _probe_ids) where id = 'aaaaaaaa-0002-4000-8000-000000000002'$$,
  '42501',
  null,
  'Alice cannot rewrite space_id to Bob Space'
);

-- Alice cannot update restricted column `plan` on spaces.
select throws_ok(
  $$update public.spaces set plan = 'pro'$$,
  '42501',
  null,
  'authenticated cannot update spaces.plan'
);

-- Empty JWT claims read 0 rows and fail writes.
reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', '{}', true);
set local role authenticated;

select is((select count(*)::integer from public.spaces), 0, 'empty claims read 0 spaces');
select is((select count(*)::integer from public.documents), 0, 'empty claims read 0 documents');
select is((select count(*)::integer from public.highlights), 0, 'empty claims read 0 highlights');
select is((select count(*)::integer from public.recall_cards), 0, 'empty claims read 0 recall_cards');
select is((select count(*)::integer from public.chunks), 0, 'empty claims read 0 chunks');

select throws_ok(
  $$insert into public.documents (space_id, kind, title) values ((select alice_space from _probe_ids), 'web', 'NoClaims')$$,
  '42501',
  null,
  'empty claims INSERT fails RLS WITH CHECK'
);

-- Positive control: verify Alice's Document title remained untouched.
reset role;
select is(
  (select title from public.documents where id = 'aaaaaaaa-0002-4000-8000-000000000002'),
  'The Odyssey',
  'Alice document remains intact after cross-Space probes'
);

-- Verify Bob's own Space write works cleanly (positive control for Bob).
select set_config('request.jwt.claim.sub', '22222222-2222-4222-8222-222222222222', true);
select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}', true);
set local role authenticated;

select lives_ok(
  $$insert into public.documents (id, space_id, kind, title) values ('bbbbbbbb-0002-4000-8000-000000000002', (select bob_space from _probe_ids), 'web', 'Bob Article')$$,
  'Bob can insert into his own Space'
);

reset role;
select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select ok(
  (
    select fetch_error is null and fetch_attempts = 0
    from public.documents
    where id = 'aaaaaaaa-0002-4000-8000-000000000002'
  ),
  'documents defaults fetch_error to null and fetch_attempts to 0'
);

select lives_ok(
  $$update public.documents set fetch_status = 'failed', fetch_error = 'blocked_target', fetch_attempts = 1 where id = 'aaaaaaaa-0002-4000-8000-000000000002'$$,
  'Alice can update fetch_error and fetch_attempts on her own Document'
);

select throws_ok(
  $$update public.documents set fetch_attempts = -1 where id = 'aaaaaaaa-0002-4000-8000-000000000002'$$,
  '23514',
  null,
  'negative fetch_attempts violates check constraint'
);

reset role;
select set_config('request.jwt.claim.sub', '22222222-2222-4222-8222-222222222222', true);
select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}', true);
set local role authenticated;

with upd as (
  update public.documents set fetch_error = 'tampered', fetch_attempts = 9
  where id = 'aaaaaaaa-0002-4000-8000-000000000002'
  returning id
)
select is((select count(*)::integer from upd), 0, 'Bob cannot update Alice fetch_error or fetch_attempts');

reset role;

select is(
  (
    select count(*)::integer
    from pg_indexes
    where schemaname = 'public'
      and indexname in (
        'sources_space_sync_xid_idx',
        'documents_space_sync_xid_idx',
        'document_snapshots_space_sync_xid_idx',
        'notes_space_sync_xid_idx',
        'tags_space_sync_xid_idx',
        'highlights_space_sync_xid_idx',
        'recall_cards_space_sync_xid_idx',
        'review_logs_space_sync_xid_idx',
        'knowledge_links_space_sync_xid_idx'
      )
  ),
  9,
  'all 9 synced tables carry composite (space_id, sync_xid, sync_seq) indexes'
);

select ok(
  (select sync_xid = pg_current_xact_id()::text::bigint from public.sources where id = 'aaaaaaaa-0001-4000-8000-000000000001')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.documents where id = 'aaaaaaaa-0002-4000-8000-000000000002')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.document_snapshots where document_id = 'aaaaaaaa-0002-4000-8000-000000000002')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.notes where id = 'aaaaaaaa-0003-4000-8000-000000000003')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.tags where slug = 'classics')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.highlights where id = 'aaaaaaaa-0004-4000-8000-000000000004')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.recall_cards where id = 'aaaaaaaa-0005-4000-8000-000000000005')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.review_logs where card_id = 'aaaaaaaa-0005-4000-8000-000000000005')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.knowledge_links where from_id = 'aaaaaaaa-0003-4000-8000-000000000003'),
  'all 9 synced tables store writer transaction id on insert'
);

alter table public.documents disable trigger documents_bump_sync_seq;
update public.documents set sync_xid = 1 where id = 'aaaaaaaa-0002-4000-8000-000000000002';
alter table public.documents enable trigger documents_bump_sync_seq;

alter table public.highlights disable trigger highlights_bump_sync_seq;
update public.highlights set sync_xid = 1 where id = 'aaaaaaaa-0004-4000-8000-000000000004';
alter table public.highlights enable trigger highlights_bump_sync_seq;

alter table public.knowledge_links disable trigger knowledge_links_bump_sync_seq;
update public.knowledge_links set sync_xid = 1 where from_id = 'aaaaaaaa-0003-4000-8000-000000000003';
alter table public.knowledge_links enable trigger knowledge_links_bump_sync_seq;

select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

update public.documents set title = 'The Odyssey Revised' where id = 'aaaaaaaa-0002-4000-8000-000000000002';
select is(
  (select sync_xid from public.documents where id = 'aaaaaaaa-0002-4000-8000-000000000002'),
  pg_current_xact_id()::text::bigint,
  'document update bumps sync_xid to current transaction id'
);

update public.highlights set note = 'Updated note' where id = 'aaaaaaaa-0004-4000-8000-000000000004';
select is(
  (select sync_xid from public.highlights where id = 'aaaaaaaa-0004-4000-8000-000000000004'),
  pg_current_xact_id()::text::bigint,
  'highlight update bumps sync_xid to current transaction id'
);

update public.knowledge_links set relation = 'supports' where from_id = 'aaaaaaaa-0003-4000-8000-000000000003';
select is(
  (select sync_xid from public.knowledge_links where from_id = 'aaaaaaaa-0003-4000-8000-000000000003'),
  pg_current_xact_id()::text::bigint,
  'knowledge_links update bumps sync_xid to current transaction id'
);

select throws_ok(
  $$insert into public.review_logs (space_id, card_id, client_event_id, rating)
    values ((select alice_space from _probe_ids), 'aaaaaaaa-0005-4000-8000-000000000005', 'aaaaaaaa-0006-4000-8000-000000000006', 4)$$,
  '23505',
  null,
  'duplicate (space_id, client_event_id) on review_logs fails with unique_violation'
);

select lives_ok(
  $$insert into public.review_logs (space_id, card_id, rating)
    values ((select alice_space from _probe_ids), 'aaaaaaaa-0005-4000-8000-000000000005', 4)$$,
  'review_logs accepts another review with default client_event_id'
);

reset role;
select set_config('request.jwt.claim.sub', '22222222-2222-4222-8222-222222222222', true);
select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}', true);
set local role authenticated;

select lives_ok(
  $$
  do $bob$
  declare
    b_space uuid := (select bob_space from _probe_ids);
  begin
    insert into public.highlights (id, space_id, document_id, text, content_hash)
      values ('bbbbbbbb-0004-4000-8000-000000000004', b_space, 'bbbbbbbb-0002-4000-8000-000000000002', 'Bob quote', 'bob-hash-1');
    insert into public.recall_cards (id, space_id, highlight_id, mode, front)
      values ('bbbbbbbb-0005-4000-8000-000000000005', b_space, 'bbbbbbbb-0004-4000-8000-000000000004', 'passive_resurface', 'Bob quote');
    insert into public.review_logs (space_id, card_id, client_event_id, rating)
      values (b_space, 'bbbbbbbb-0005-4000-8000-000000000005', 'aaaaaaaa-0006-4000-8000-000000000006', 3);
  end $bob$;
  $$,
  'another Space can reuse the same client_event_id on review_logs'
);

select * from finish();
rollback;
