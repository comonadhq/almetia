begin;

select plan(455);

-- [control:pgtap-space-isolation] [criterion:RLS-1]
-- 1. All 27 public tables enforce FORCE ROW LEVEL SECURITY.
select is(
  (
    select count(*)::integer
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind = 'r'
      and c.relname in (
        'users', 'spaces', 'sources', 'documents', 'document_snapshots',
        'notes', 'tags', 'highlights', 'recall_cards', 'learning_enrolments',
        'review_events', 'knowledge_links', 'chunks', 'projects', 'project_items',
        'capture_uploads', 'capture_events', 'sync_ops',
        'agent_grants', 'agent_grant_projects', 'agent_grant_events',
        'pending_agent_reviews', 'digest_deliveries', 'project_routing_dismissals',
        'document_media', 'document_media_links', 'daily_quotes'
      )
      and c.relrowsecurity = true
      and c.relforcerowsecurity = true
  ),
  27,
  'all 27 public tables enable and force RLS'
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
select ok(
  not has_table_privilege('authenticated', 'private.space_inbox_slugs', 'SELECT')
  and not has_table_privilege('authenticated', 'private.space_inbox_slugs', 'INSERT')
  and not has_table_privilege('anon', 'private.space_inbox_slugs', 'SELECT'),
  'private.space_inbox_slugs grants zero privileges to authenticated or anon'
);
select ok(
  not has_table_privilege('anon', 'private.extension_auth_codes', 'SELECT')
  and not has_table_privilege('authenticated', 'private.extension_auth_codes', 'SELECT')
  and not has_table_privilege('authenticated', 'private.extension_auth_codes', 'INSERT')
  and not has_table_privilege('almetia_agent', 'private.extension_auth_codes', 'SELECT')
  and not has_table_privilege('almetia_agent', 'private.extension_auth_codes', 'INSERT')
  and not has_function_privilege('anon', 'private.purge_expired_extension_auth_codes(interval, timestamptz)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'private.purge_expired_extension_auth_codes(interval, timestamptz)', 'EXECUTE')
  and not has_function_privilege('almetia_agent', 'private.purge_expired_extension_auth_codes(interval, timestamptz)', 'EXECUTE'),
  'private.extension_auth_codes and purge function grant zero privileges to anon, authenticated, and almetia_agent'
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
  proj_id uuid := 'aaaaaaaa-0007-4000-8000-000000000007';
  proj_item_id uuid := 'aaaaaaaa-0008-4000-8000-000000000008';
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
    values (card_id, alice_space, hl_id, 'cloze', 'Tell me, {{c1::Muse}}');
  insert into public.learning_enrolments (id, space_id, highlight_id, status)
    values ('aaaaaaaa-0009-4000-8000-000000000009', alice_space, hl_id, 'active');
  insert into public.review_events (space_id, client_event_id, mode, highlight_id, card_id, rating, reviewed_at, client_reviewed_at)
    values (alice_space, 'aaaaaaaa-0006-4000-8000-000000000006', 'recall', hl_id, card_id, 3, '2026-11-29T12:00:00Z', '2026-11-29T12:00:00Z');
  insert into public.knowledge_links (space_id, from_type, from_id, to_type, to_id, relation)
    values (alice_space, 'note', note_id, 'highlight', hl_id, 'backlink');
  insert into public.chunks (space_id, document_id, highlight_id, content)
    values (alice_space, doc_id, hl_id, 'Tell me, Muse, of the man of many turns');
  insert into public.projects (id, space_id, name, description_markdown)
    values (proj_id, alice_space, 'Greek Epics', 'Homeric studies');
  insert into public.project_items (id, space_id, project_id, document_id)
    values (proj_item_id, alice_space, proj_id, doc_id);
  insert into public.capture_uploads (id, space_id, provider, filename, content_type, byte_size, sha256, content_text)
    values (
      'aaaaaaaa-0011-4000-8000-000000000011',
      alice_space,
      'kindle_clippings',
      'My Clippings.txt',
      'text/plain',
      14,
      encode(sha256(convert_to('seed-clippings', 'UTF8')), 'hex'),
      'seed-clippings'
    );
  insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, destination_project_id)
    values (alice_space, 'web_clip', 'seed-key-1', 'seed-digest-1', '{"kind":"web_clip","url":"https://example.com/odyssey"}'::jsonb, proj_id);
  insert into public.sync_ops (space_id, client_op_id, op_kind, payload_hash, status, result_json)
    values (alice_space, 'seed-op-1', 'project.create', 'seed-op-hash-1', 'applied', '{"status":"applied"}'::jsonb);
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
select is((select count(*)::integer from public.learning_enrolments), 1, 'Alice reads her 1 Learning Enrolment');
select is((select count(*)::integer from public.review_events), 1, 'Alice reads her 1 Review Event');
select is((select count(*)::integer from public.knowledge_links), 1, 'Alice reads her 1 Knowledge Link');
select is((select count(*)::integer from public.chunks), 1, 'Alice reads her 1 Chunk');
select is((select count(*)::integer from public.projects), 1, 'Alice reads her 1 Project');
select is((select count(*)::integer from public.project_items), 1, 'Alice reads her 1 Project Membership');
select is((select count(*)::integer from public.capture_uploads), 1, 'Alice reads her 1 Capture Upload');
select is((select count(*)::integer from public.capture_events), 1, 'Alice reads her 1 Capture Event');
select is((select count(*)::integer from public.sync_ops), 1, 'Alice reads her 1 Sync Op');

-- Capture Space IDs as postgres for cross-Space write probes.
reset role;
create temp table _probe_ids as
select
  (select id from public.spaces where owner_id = '11111111-1111-4111-8111-111111111111') as alice_space,
  (select id from public.spaces where owner_id = '22222222-2222-4222-8222-222222222222') as bob_space;
grant select on table _probe_ids to authenticated;

-- Switch to Bob: Bob reads 0 rows owned by Alice across all tenant tables.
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
select is((select count(*)::integer from public.learning_enrolments), 0, 'Bob reads 0 Alice learning_enrolments');
select is((select count(*)::integer from public.review_events), 0, 'Bob reads 0 Alice review_events');
select is((select count(*)::integer from public.knowledge_links), 0, 'Bob reads 0 Alice knowledge_links');
select is((select count(*)::integer from public.chunks), 0, 'Bob reads 0 Alice chunks');
select is((select count(*)::integer from public.projects), 0, 'Bob reads 0 Alice projects');
select is((select count(*)::integer from public.project_items), 0, 'Bob reads 0 Alice project_items');
select is((select count(*)::integer from public.capture_uploads), 0, 'Bob reads 0 Alice capture_uploads');
select is((select count(*)::integer from public.capture_events), 0, 'Bob reads 0 Alice capture_events');
select is((select count(*)::integer from public.sync_ops), 0, 'Bob reads 0 Alice sync_ops');

-- Bob cannot INSERT into Alice's Space.
select throws_ok(
  $$insert into public.documents (space_id, kind, title) values ((select alice_space from _probe_ids), 'web', 'Injected')$$,
  '42501',
  null,
  'Bob INSERT into Alice Space fails RLS WITH CHECK'
);

select throws_ok(
  $$insert into public.projects (space_id, name) values ((select alice_space from _probe_ids), 'Injected Project')$$,
  '42501',
  null,
  'Bob INSERT into Alice projects fails RLS WITH CHECK'
);

select throws_ok(
  $$insert into public.capture_uploads (space_id, provider, filename, content_type, byte_size, sha256, content_text)
    values ((select alice_space from _probe_ids), 'kindle_clippings', 'bob.txt', 'text/plain', 3, encode(sha256(convert_to('bob', 'UTF8')), 'hex'), 'bob')$$,
  '42501',
  null,
  'Bob INSERT into Alice capture_uploads fails RLS WITH CHECK'
);

select throws_ok(
  $$insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload) values ((select alice_space from _probe_ids), 'web_clip', 'bob-inject', 'd1', '{"kind":"web_clip"}'::jsonb)$$,
  '42501',
  null,
  'Bob INSERT into Alice capture_events fails RLS WITH CHECK'
);

select throws_ok(
  $$insert into public.sync_ops (space_id, client_op_id, op_kind, payload_hash, status) values ((select alice_space from _probe_ids), 'bob-op-inject', 'project.create', 'h1', 'applied')$$,
  '42501',
  null,
  'Bob INSERT into Alice sync_ops fails RLS WITH CHECK'
);

select throws_ok(
  $$insert into public.learning_enrolments (space_id, highlight_id, status) values ((select alice_space from _probe_ids), 'aaaaaaaa-0004-4000-8000-000000000004', 'active')$$,
  '42501',
  null,
  'Bob INSERT into Alice learning_enrolments fails RLS WITH CHECK'
);

select throws_ok(
  $$insert into public.review_events (space_id, client_event_id, mode, highlight_id, reviewed_at) values ((select alice_space from _probe_ids), 'bbbbbbbb-0006-4000-8000-000000000001', 'rediscover', 'aaaaaaaa-0004-4000-8000-000000000004', now())$$,
  '42501',
  null,
  'Bob INSERT into Alice review_events fails RLS WITH CHECK'
);

-- Bob UPDATE / DELETE targeting Alice's Document affects 0 rows.
with upd as (
  update public.documents set title = 'Hijacked'
  where id = 'aaaaaaaa-0002-4000-8000-000000000002'
  returning id
)
select is((select count(*)::integer from upd), 0, 'Bob UPDATE on Alice document affects 0 rows');

with upd_proj as (
  update public.projects set name = 'Hijacked Project'
  where id = 'aaaaaaaa-0007-4000-8000-000000000007'
  returning id
)
select is((select count(*)::integer from upd_proj), 0, 'Bob UPDATE on Alice project affects 0 rows');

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

select throws_ok(
  $$update public.projects set space_id = (select bob_space from _probe_ids) where id = 'aaaaaaaa-0007-4000-8000-000000000007'$$,
  '42501',
  null,
  'Alice cannot rewrite projects.space_id to Bob Space'
);

select throws_ok(
  $$update public.project_items set space_id = (select bob_space from _probe_ids) where id = 'aaaaaaaa-0008-4000-8000-000000000008'$$,
  '42501',
  null,
  'Alice cannot rewrite project_items.space_id to Bob Space'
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
select is((select count(*)::integer from public.learning_enrolments), 0, 'empty claims read 0 learning_enrolments');
select is((select count(*)::integer from public.review_events), 0, 'empty claims read 0 review_events');
select is((select count(*)::integer from public.chunks), 0, 'empty claims read 0 chunks');
select is((select count(*)::integer from public.projects), 0, 'empty claims read 0 projects');
select is((select count(*)::integer from public.project_items), 0, 'empty claims read 0 project_items');
select is((select count(*)::integer from public.capture_uploads), 0, 'empty claims read 0 capture_uploads');
select is((select count(*)::integer from public.capture_events), 0, 'empty claims read 0 capture_events');
select is((select count(*)::integer from public.sync_ops), 0, 'empty claims read 0 sync_ops');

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
        'learning_enrolments_space_sync_xid_idx',
        'review_events_space_sync_xid_idx',
        'knowledge_links_space_sync_xid_idx',
        'projects_space_sync_xid_idx',
        'project_items_space_sync_xid_idx',
        'capture_events_space_sync_xid_idx'
      )
  ),
  13,
  'all 13 synced tables carry composite (space_id, sync_xid, sync_seq) indexes'
);

select ok(
  (select sync_xid = pg_current_xact_id()::text::bigint from public.sources where id = 'aaaaaaaa-0001-4000-8000-000000000001')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.documents where id = 'aaaaaaaa-0002-4000-8000-000000000002')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.document_snapshots where document_id = 'aaaaaaaa-0002-4000-8000-000000000002')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.notes where id = 'aaaaaaaa-0003-4000-8000-000000000003')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.tags where slug = 'classics')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.highlights where id = 'aaaaaaaa-0004-4000-8000-000000000004')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.recall_cards where id = 'aaaaaaaa-0005-4000-8000-000000000005')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.learning_enrolments where id = 'aaaaaaaa-0009-4000-8000-000000000009')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.review_events where client_event_id = 'aaaaaaaa-0006-4000-8000-000000000006')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.knowledge_links where from_id = 'aaaaaaaa-0003-4000-8000-000000000003')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.projects where id = 'aaaaaaaa-0007-4000-8000-000000000007')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.project_items where id = 'aaaaaaaa-0008-4000-8000-000000000008')
  and (select sync_xid = pg_current_xact_id()::text::bigint from public.capture_events where idempotency_key = 'seed-key-1'),
  'all 13 synced tables store writer transaction id on insert'
);

alter table public.learning_enrolments disable trigger learning_enrolments_bump_sync_seq;
update public.learning_enrolments set sync_xid = 1 where id = 'aaaaaaaa-0009-4000-8000-000000000009';
alter table public.learning_enrolments enable trigger learning_enrolments_bump_sync_seq;

alter table public.documents disable trigger documents_bump_sync_seq;
update public.documents set sync_xid = 1 where id = 'aaaaaaaa-0002-4000-8000-000000000002';
alter table public.documents enable trigger documents_bump_sync_seq;

alter table public.highlights disable trigger highlights_bump_sync_seq;
update public.highlights set sync_xid = 1 where id = 'aaaaaaaa-0004-4000-8000-000000000004';
alter table public.highlights enable trigger highlights_bump_sync_seq;

alter table public.knowledge_links disable trigger knowledge_links_bump_sync_seq;
update public.knowledge_links set sync_xid = 1 where from_id = 'aaaaaaaa-0003-4000-8000-000000000003';
alter table public.knowledge_links enable trigger knowledge_links_bump_sync_seq;

alter table public.projects disable trigger projects_bump_sync_seq;
update public.projects set sync_xid = 1 where id = 'aaaaaaaa-0007-4000-8000-000000000007';
alter table public.projects enable trigger projects_bump_sync_seq;

alter table public.project_items disable trigger project_items_bump_sync_seq;
update public.project_items set sync_xid = 1 where id = 'aaaaaaaa-0008-4000-8000-000000000008';
alter table public.project_items enable trigger project_items_bump_sync_seq;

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

update public.projects set description_markdown = 'Updated studies' where id = 'aaaaaaaa-0007-4000-8000-000000000007';
select is(
  (select sync_xid from public.projects where id = 'aaaaaaaa-0007-4000-8000-000000000007'),
  pg_current_xact_id()::text::bigint,
  'projects update bumps sync_xid to current transaction id'
);

update public.project_items set deleted_at = null where id = 'aaaaaaaa-0008-4000-8000-000000000008';
select is(
  (select sync_xid from public.project_items where id = 'aaaaaaaa-0008-4000-8000-000000000008'),
  pg_current_xact_id()::text::bigint,
  'project_items update bumps sync_xid to current transaction id'
);

update public.learning_enrolments set status = 'paused' where id = 'aaaaaaaa-0009-4000-8000-000000000009';
select is(
  (select sync_xid from public.learning_enrolments where id = 'aaaaaaaa-0009-4000-8000-000000000009'),
  pg_current_xact_id()::text::bigint,
  'learning_enrolments update bumps sync_xid to current transaction id'
);
update public.learning_enrolments set status = 'active' where id = 'aaaaaaaa-0009-4000-8000-000000000009';

select ok(
  (select learning_paused = false from public.projects where id = 'aaaaaaaa-0007-4000-8000-000000000007'),
  'projects defaults learning_paused to false'
);

select throws_ok(
  $$insert into public.review_events (space_id, client_event_id, mode, highlight_id, card_id, rating, reviewed_at)
    values ((select alice_space from _probe_ids), 'aaaaaaaa-0006-4000-8000-000000000006', 'recall', 'aaaaaaaa-0004-4000-8000-000000000004', 'aaaaaaaa-0005-4000-8000-000000000005', 4, now())$$,
  '23505',
  null,
  'duplicate (space_id, client_event_id) on review_events fails with unique_violation'
);

select lives_ok(
  $$insert into public.review_events (space_id, client_event_id, mode, highlight_id, card_id, rating, reviewed_at)
    values ((select alice_space from _probe_ids), 'aaaaaaaa-0006-4000-8000-000000000007', 'recall', 'aaaaaaaa-0004-4000-8000-000000000004', 'aaaaaaaa-0005-4000-8000-000000000005', 4, now())$$,
  'review_events accepts another recall event with a distinct client_event_id'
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
      values ('bbbbbbbb-0005-4000-8000-000000000005', b_space, 'bbbbbbbb-0004-4000-8000-000000000004', 'cloze', 'Bob {{c1::quote}}');
    insert into public.review_events (space_id, client_event_id, mode, highlight_id, card_id, rating, reviewed_at)
      values (b_space, 'aaaaaaaa-0006-4000-8000-000000000006', 'recall', 'bbbbbbbb-0004-4000-8000-000000000004', 'bbbbbbbb-0005-4000-8000-000000000005', 3, now());
  end $bob$;
  $$,
  'another Space can reuse the same client_event_id on review_events'
);

select lives_ok(
  $$
  do $bob_proj$
  declare
    b_space uuid := (select bob_space from _probe_ids);
  begin
    insert into public.notes (id, space_id, title, slug, body_markdown)
      values ('bbbbbbbb-0003-4000-8000-000000000003', b_space, 'Bob Note', 'bob-note', 'Bob synthesis');
    insert into public.projects (id, space_id, name)
      values ('bbbbbbbb-0007-4000-8000-000000000007', b_space, 'Greek Epics');
  end $bob_proj$;
  $$,
  'Bob can create his own Note and Project reusing a Project name from Alice Space'
);

reset role;
select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select throws_ok(
  $$insert into public.projects (space_id, name) values ((select alice_space from _probe_ids), '  greek epics  ')$$,
  '23505',
  null,
  'duplicate trimmed case-insensitive active Project name fails with unique_violation'
);

select throws_ok(
  $$insert into public.projects (space_id, name) values ((select alice_space from _probe_ids), '   ')$$,
  '23514',
  null,
  'whitespace-only Project name violates projects_name_check'
);

select lives_ok(
  $$
  do $reuse$
  declare
    a_space uuid := (select alice_space from _probe_ids);
  begin
    update public.projects set deleted_at = now() where id = 'aaaaaaaa-0007-4000-8000-000000000007';
    insert into public.projects (id, space_id, name)
      values ('aaaaaaaa-0009-4000-8000-000000000009', a_space, 'Greek Epics');
  end $reuse$;
  $$,
  'soft-deleted Project name can be reused inside the same Space'
);

select throws_ok(
  $$insert into public.project_items (space_id, project_id) values ((select alice_space from _probe_ids), 'aaaaaaaa-0009-4000-8000-000000000009')$$,
  '23514',
  null,
  'project_items with zero subjects violates project_items_subject_check'
);

select throws_ok(
  $$insert into public.project_items (space_id, project_id, document_id, highlight_id)
    values ((select alice_space from _probe_ids), 'aaaaaaaa-0009-4000-8000-000000000009', 'aaaaaaaa-0002-4000-8000-000000000002', 'aaaaaaaa-0004-4000-8000-000000000004')$$,
  '23514',
  null,
  'project_items with two subjects violates project_items_subject_check'
);

reset role;

select throws_ok(
  $$insert into public.project_items (space_id, project_id, document_id)
    values ((select alice_space from _probe_ids), 'bbbbbbbb-0007-4000-8000-000000000007', 'aaaaaaaa-0002-4000-8000-000000000002')$$,
  '23503',
  null,
  'cross-Space project_id on project_items fails composite FK with 23503'
);

select throws_ok(
  $$insert into public.project_items (space_id, project_id, document_id)
    values ((select alice_space from _probe_ids), 'aaaaaaaa-0009-4000-8000-000000000009', 'bbbbbbbb-0002-4000-8000-000000000002')$$,
  '23503',
  null,
  'cross-Space document_id on project_items fails composite FK with 23503'
);

select throws_ok(
  $$insert into public.project_items (space_id, project_id, highlight_id)
    values ((select alice_space from _probe_ids), 'aaaaaaaa-0009-4000-8000-000000000009', 'bbbbbbbb-0004-4000-8000-000000000004')$$,
  '23503',
  null,
  'cross-Space highlight_id on project_items fails composite FK with 23503'
);

select throws_ok(
  $$insert into public.project_items (space_id, project_id, note_id)
    values ((select alice_space from _probe_ids), 'aaaaaaaa-0009-4000-8000-000000000009', 'bbbbbbbb-0003-4000-8000-000000000003')$$,
  '23503',
  null,
  'cross-Space note_id on project_items fails composite FK with 23503'
);

select throws_ok(
  $$insert into public.highlights (space_id, document_id, text, content_hash)
    values ((select alice_space from _probe_ids), 'bbbbbbbb-0002-4000-8000-000000000002', 'Cross-space highlight', 'hash-cross-hl')$$,
  '23503',
  null,
  'cross-Space document_id on highlights fails composite FK with 23503'
);

select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select lives_ok(
  $$insert into public.highlights (id, space_id, text, provenance, attributed_to, content_hash)
    values ('aaaaaaaa-0010-4000-8000-000000000010', (select alice_space from _probe_ids), 'Begin at once to live.', 'unverified', 'Seneca', 'standalone-hash-1')$$,
  'valid Standalone Highlight with provenance inserts cleanly'
);

select throws_ok(
  $$insert into public.highlights (space_id, document_id, text, provenance, content_hash)
    values ((select alice_space from _probe_ids), 'aaaaaaaa-0002-4000-8000-000000000002', 'Both origins', 'verified', 'bad-origin-1')$$,
  '23514',
  null,
  'Highlight with both document_id and provenance violates highlights_origin_check'
);

select throws_ok(
  $$insert into public.highlights (space_id, text, content_hash)
    values ((select alice_space from _probe_ids), 'Neither origin', 'bad-origin-2')$$,
  '23514',
  null,
  'Highlight with neither document_id nor provenance violates highlights_origin_check'
);

select throws_ok(
  $$insert into public.highlights (space_id, document_id, text, attributed_to, content_hash)
    values ((select alice_space from _probe_ids), 'aaaaaaaa-0002-4000-8000-000000000002', 'Doc with attr', 'Seneca', 'bad-origin-3')$$,
  '23514',
  null,
  'Document Highlight with attribution violates highlights_origin_check'
);

select throws_ok(
  $$insert into public.highlights (space_id, text, provenance, anchor, content_hash)
    values ((select alice_space from _probe_ids), 'Standalone with anchor', 'unverified', '{"exact":"x"}'::jsonb, 'bad-origin-4')$$,
  '23514',
  null,
  'Standalone Highlight with non-empty anchor violates highlights_origin_check'
);

select throws_ok(
  $$insert into public.highlights (space_id, text, provenance, content_hash)
    values ((select alice_space from _probe_ids), 'Begin at once to live.', 'verified', 'standalone-hash-1')$$,
  '23505',
  null,
  'duplicate direct Standalone Highlight content_hash fails with unique_violation'
);

select lives_ok(
  $$insert into public.highlights (space_id, text, provenance, converted_from_document_id, content_hash)
    values ((select alice_space from _probe_ids), 'Begin at once to live.', 'verified', 'aaaaaaaa-0002-4000-8000-000000000002', 'standalone-hash-1')$$,
  'converted Standalone Highlight bypasses direct standalone unique index cleanly'
);

select throws_ok(
  $$delete from public.documents where id = 'aaaaaaaa-0002-4000-8000-000000000002'$$,
  '23503',
  null,
  'direct Document delete fails with 23503 while Highlights still reference it'
);

reset role;

select is(
  encode(
    sha256(
      convert_to(
        'document' || chr(31) || 'aaaaaaaa-0002-4000-8000-000000000002' || chr(31) || '' || chr(31) || 'tell me, muse, of the man of many turns',
        'UTF8'
      )
    ),
    'hex'
  ),
  'fd434930b1f6b053ffb1a628109338fe9d08c25a025eab5f268ea6b5a3d1e7ff',
  'PostgreSQL sha256 backfill formula produces deterministic hex digest'
);

-- [control:captures-rls-42501] Capture Event state lock, ownership fencing, composite FKs, and purge.
create temp table _alice_capture_id as
select id from public.capture_events where idempotency_key = 'seed-key-1';
grant select on table _alice_capture_id to authenticated;

select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select throws_ok(
  $$update public.capture_events set state = 'completed' where id = (select id from _alice_capture_id)$$,
  '42501',
  null,
  'authenticated direct UPDATE on capture_events fails with 42501'
);

select throws_ok(
  $$delete from public.capture_events where id = (select id from _alice_capture_id)$$,
  '42501',
  null,
  'authenticated direct DELETE on capture_events fails with 42501'
);

select throws_ok(
  $$insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, state)
    values ((select alice_space from _probe_ids), 'web_clip', 'client-state-insert', 'd1', '{"kind":"web_clip"}'::jsonb, 'completed')$$,
  '42501',
  null,
  'authenticated INSERT setting capture_events.state fails with 42501'
);

select throws_ok(
  $$insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, retry_count)
    values ((select alice_space from _probe_ids), 'web_clip', 'client-retry-insert', 'd1', '{"kind":"web_clip"}'::jsonb, 4)$$,
  '42501',
  null,
  'authenticated INSERT setting capture_events.retry_count fails with 42501'
);

select throws_ok(
  $$insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
    values ((select alice_space from _probe_ids), 'web_clip', 'seed-key-1', 'seed-digest-1', '{"kind":"web_clip"}'::jsonb)$$,
  '23505',
  null,
  'duplicate (space_id, provider, idempotency_key) fails with unique_violation'
);

select throws_ok(
  $$insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
    values ((select alice_space from _probe_ids), 'web_clip', 'null-payload-key', 'd1', null)$$,
  '23514',
  null,
  'null payload on non-purged capture_events row violates payload_purge_check'
);

select throws_ok(
  $$select private.purge_completed_capture_payloads(30)$$,
  '42501',
  null,
  'authenticated cannot execute private.purge_completed_capture_payloads'
);

select ok(
  (
    select state = 'completed'
       and completed_at is not null
       and sync_xid = pg_current_xact_id()::text::bigint
    from public.complete_capture_event(
      (select alice_space from _probe_ids),
      (select id from public.begin_capture_processing(
        (select alice_space from _probe_ids),
        (select id from _alice_capture_id),
        '11111111-aaaa-4111-8111-111111111111',
        300
      )),
      '11111111-aaaa-4111-8111-111111111111',
      'aaaaaaaa-0002-4000-8000-000000000002',
      null,
      null,
      false,
      false
    )
  ),
  'owner can transition capture_events via security definer functions and bump sync_xid'
);

select is(
  (
    select count(*)::integer
    from public.fail_capture_event(
      (select alice_space from _probe_ids),
      (select id from _alice_capture_id),
      '99999999-aaaa-4999-8999-999999999999',
      'stale',
      'stale claim token'
    )
  ),
  0,
  'stale claim_token cannot transition capture_events'
);

select is(
  (
    select count(*)::integer
    from public.discard_claimed_capture_event(
      (select alice_space from _probe_ids),
      (select id from _alice_capture_id),
      '99999999-9999-4999-8999-999999999999'
    )
  ),
  0,
  'stale claim_token cannot discard claimed capture_events'
);

reset role;
select set_config('request.jwt.claim.sub', '22222222-2222-4222-8222-222222222222', true);
select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}', true);
set local role authenticated;

select throws_ok(
  $$select * from public.begin_capture_processing((select alice_space from _probe_ids), (select id from _alice_capture_id), '22222222-bbbb-4222-8222-222222222222', 300)$$,
  '42501',
  null,
  'Bob calling begin_capture_processing on Alice Space fails with 42501'
);

select throws_ok(
  $$select * from public.discard_capture_event((select alice_space from _probe_ids), (select id from _alice_capture_id))$$,
  '42501',
  null,
  'Bob calling discard_capture_event on Alice Space fails with 42501'
);

select throws_ok(
  $$select * from public.discard_claimed_capture_event((select alice_space from _probe_ids), (select id from _alice_capture_id), '11111111-aaaa-4111-8111-111111111111')$$,
  '42501',
  null,
  'Bob calling discard_claimed_capture_event on Alice Space fails with 42501'
);

reset role;

select throws_ok(
  $$insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, destination_project_id)
    values ((select alice_space from _probe_ids), 'web_clip', 'fk-proj', 'd1', '{"kind":"web_clip"}'::jsonb, 'bbbbbbbb-0007-4000-8000-000000000007')$$,
  '23503',
  null,
  'cross-Space destination_project_id on capture_events fails composite FK with 23503'
);

select throws_ok(
  $$insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, result_document_id)
    values ((select alice_space from _probe_ids), 'web_clip', 'fk-doc', 'd1', '{"kind":"web_clip"}'::jsonb, 'bbbbbbbb-0002-4000-8000-000000000002')$$,
  '23503',
  null,
  'cross-Space result_document_id on capture_events fails composite FK with 23503'
);

select throws_ok(
  $$insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, result_highlight_id)
    values ((select alice_space from _probe_ids), 'highlight', 'fk-hl', 'd1', '{"kind":"highlight"}'::jsonb, 'bbbbbbbb-0004-4000-8000-000000000004')$$,
  '23503',
  null,
  'cross-Space result_highlight_id on capture_events fails composite FK with 23503'
);

select throws_ok(
  $$insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, result_note_id)
    values ((select alice_space from _probe_ids), 'note', 'fk-note', 'd1', '{"kind":"note"}'::jsonb, 'bbbbbbbb-0003-4000-8000-000000000003')$$,
  '23503',
  null,
  'cross-Space result_note_id on capture_events fails composite FK with 23503'
);

update public.capture_events
   set completed_at = now() - interval '31 days'
 where id = (select id from _alice_capture_id);

select is(
  private.purge_completed_capture_payloads(30),
  1,
  'purge_completed_capture_payloads returns 1 purged row for 31-day completed capture'
);

select ok(
  (
    select payload is null and payload_purged_at is not null and result_document_id = 'aaaaaaaa-0002-4000-8000-000000000002'
    from public.capture_events
    where id = (select id from _alice_capture_id)
  ),
  'purge_completed_capture_payloads clears 30-day completed payload while keeping result pointers'
);

select lives_ok(
  $$
  do $carol_cascade$
  declare
    c_space uuid;
    c_proj uuid := 'cccccccc-0007-4000-8000-000000000007';
    c_doc uuid := 'cccccccc-0002-4000-8000-000000000002';
    c_hl uuid := 'cccccccc-0004-4000-8000-000000000004';
    c_note uuid := 'cccccccc-0003-4000-8000-000000000003';
    c_upload uuid := 'cccccccc-0011-4000-8000-000000000011';
  begin
    select id into c_space from public.spaces where owner_id = '33333333-3333-4333-8333-333333333333';
    insert into public.projects (id, space_id, name) values (c_proj, c_space, 'Carol Project');
    insert into public.documents (id, space_id, kind, title) values (c_doc, c_space, 'book', 'Carol Book');
    insert into public.highlights (id, space_id, document_id, text, content_hash)
      values (c_hl, c_space, c_doc, 'Carol Highlight', 'carol-hash-1');
    insert into public.notes (id, space_id, title, slug, body_markdown)
      values (c_note, c_space, 'Carol Note', 'carol-note', 'Carol body');
    insert into public.recall_cards (id, space_id, highlight_id, mode, front)
      values ('cccccccc-0005-4000-8000-000000000005', c_space, c_hl, 'cloze', 'Carol {{c1::Highlight}}');
    insert into public.learning_enrolments (space_id, highlight_id, status)
      values (c_space, c_hl, 'active');
    insert into public.review_events (space_id, client_event_id, mode, highlight_id, card_id, rating, reviewed_at)
      values (c_space, 'cccccccc-0006-4000-8000-000000000006', 'recall', c_hl, 'cccccccc-0005-4000-8000-000000000005', 3, now());
    insert into public.capture_uploads (id, space_id, provider, filename, content_type, byte_size, sha256, content_text)
      values (c_upload, c_space, 'kindle_clippings', 'carol.txt', 'text/plain', 5, encode(sha256(convert_to('carol', 'UTF8')), 'hex'), 'carol');
    insert into public.capture_events (
      space_id, provider, idempotency_key, payload_digest, payload, upload_id,
      destination_project_id, result_document_id, result_highlight_id, result_note_id
    ) values (
      c_space, 'web_clip', 'carol-cap-1', 'carol-digest', '{"kind":"web_clip"}'::jsonb, c_upload,
      c_proj, c_doc, c_hl, c_note
    );
    insert into public.sync_ops (space_id, client_op_id, op_kind, payload_hash, status)
      values (c_space, 'carol-op-1', 'project.create', 'carol-hash-1', 'applied');
    delete from public.spaces where id = c_space;
  end $carol_cascade$;
  $$,
  'Space delete cascades cleanly across documents, highlights, projects, notes, and populated capture_events FKs'
);

-- [control:sync-ops-rls-42501] Sync ops uniqueness, cross-Space reuse, status constraint, and 42501 UPDATE/DELETE lock.
select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select throws_ok(
  $$insert into public.sync_ops (space_id, client_op_id, op_kind, payload_hash, status)
    values ((select alice_space from _probe_ids), 'seed-op-1', 'project.create', 'seed-op-hash-1', 'applied')$$,
  '23505',
  null,
  'duplicate (space_id, client_op_id) on sync_ops fails with unique_violation'
);

select throws_ok(
  $$update public.sync_ops set status = 'rejected' where client_op_id = 'seed-op-1'$$,
  '42501',
  null,
  'authenticated direct UPDATE on sync_ops fails with 42501'
);

select throws_ok(
  $$delete from public.sync_ops where client_op_id = 'seed-op-1'$$,
  '42501',
  null,
  'authenticated direct DELETE on sync_ops fails with 42501'
);

select throws_ok(
  $$insert into public.sync_ops (space_id, client_op_id, op_kind, payload_hash, status)
    values ((select alice_space from _probe_ids), 'seed-op-forbid', 'project.delete', 'hash-f', 'forbidden_scope')$$,
  '23514',
  null,
  'sync_ops rejects non-terminal status forbidden_scope with check_violation'
);

reset role;
select set_config('request.jwt.claim.sub', '22222222-2222-4222-8222-222222222222', true);
select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}', true);
set local role authenticated;

select lives_ok(
  $$insert into public.sync_ops (space_id, client_op_id, op_kind, payload_hash, status)
    values ((select bob_space from _probe_ids), 'seed-op-1', 'project.create', 'bob-op-hash-1', 'applied')$$,
  'another Space can reuse the same client_op_id on sync_ops'
);

-- [control:learning-rls-sync] B13 composite FKs, constraints, and 42501 immutability on learning tables.
reset role;
select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select throws_ok(
  $$insert into public.recall_cards (space_id, highlight_id, mode, front)
    values ((select alice_space from _probe_ids), 'aaaaaaaa-0004-4000-8000-000000000004', 'passive_resurface', 'Passive')$$,
  '23514',
  null,
  'recall_cards rejects deprecated passive_resurface mode'
);

select throws_ok(
  $$insert into public.recall_cards (space_id, highlight_id, note_id, mode, front)
    values ((select alice_space from _probe_ids), 'aaaaaaaa-0004-4000-8000-000000000004', 'aaaaaaaa-0003-4000-8000-000000000003', 'cloze', 'Both')$$,
  '23514',
  null,
  'recall_cards rejects both highlight_id and note_id non-null'
);

select throws_ok(
  $$insert into public.recall_cards (space_id, highlight_id, mode, front)
    values ((select alice_space from _probe_ids), 'bbbbbbbb-0004-4000-8000-000000000004', 'cloze', 'Cross Space')$$,
  '23503',
  null,
  'recall_cards rejects cross-Space highlight_id with 23503'
);

select throws_ok(
  $$insert into public.learning_enrolments (space_id, highlight_id, status)
    values ((select alice_space from _probe_ids), 'bbbbbbbb-0004-4000-8000-000000000004', 'active')$$,
  '23503',
  null,
  'learning_enrolments rejects cross-Space highlight_id with 23503'
);

select throws_ok(
  $$insert into public.learning_enrolments (space_id, highlight_id, status)
    values ((select alice_space from _probe_ids), 'aaaaaaaa-0004-4000-8000-000000000004', 'paused')$$,
  '23505',
  null,
  'duplicate active learning_enrolments row for same highlight fails with 23505'
);

select throws_ok(
  $$insert into public.learning_enrolments (space_id, note_id, status)
    values ((select alice_space from _probe_ids), 'aaaaaaaa-0003-4000-8000-000000000003', 'invalid')$$,
  '23514',
  null,
  'learning_enrolments rejects invalid status with 23514'
);

select throws_ok(
  $$insert into public.review_events (space_id, client_event_id, mode, highlight_id, card_id, rating, reviewed_at)
    values ((select alice_space from _probe_ids), 'aaaaaaaa-0006-4000-8000-000000000099', 'recall', 'aaaaaaaa-0004-4000-8000-000000000004', 'bbbbbbbb-0005-4000-8000-000000000005', 3, now())$$,
  '23503',
  null,
  'review_events rejects cross-Space card_id with 23503'
);

select throws_ok(
  $$update public.review_events set rating = 1 where client_event_id = 'aaaaaaaa-0006-4000-8000-000000000006'$$,
  '42501',
  null,
  'authenticated direct UPDATE on review_events fails with 42501'
);

select throws_ok(
  $$delete from public.review_events where client_event_id = 'aaaaaaaa-0006-4000-8000-000000000006'$$,
  '42501',
  null,
  'authenticated direct DELETE on review_events fails with 42501'
);

select throws_ok(
  $$insert into public.review_events (space_id, client_event_id, mode, highlight_id, rating, reviewed_at)
    values ((select alice_space from _probe_ids), 'aaaaaaaa-0006-4000-8000-000000000091', 'rediscover', 'aaaaaaaa-0004-4000-8000-000000000004', 3, now())$$,
  '23514',
  null,
  'rediscover review_events rejects non-null rating with 23514'
);

select throws_ok(
  $$insert into public.review_events (space_id, client_event_id, mode, highlight_id, reviewed_at)
    values ((select alice_space from _probe_ids), 'aaaaaaaa-0006-4000-8000-000000000092', 'recall', 'aaaaaaaa-0004-4000-8000-000000000004', now())$$,
  '23514',
  null,
  'recall review_events rejects null card_id with 23514'
);

select throws_ok(
  $$insert into public.review_events (space_id, client_event_id, mode, highlight_id, card_id, reviewed_at)
    values ((select alice_space from _probe_ids), 'aaaaaaaa-0006-4000-8000-000000000094', 'recall', 'aaaaaaaa-0004-4000-8000-000000000004', 'aaaaaaaa-0005-4000-8000-000000000005', now())$$,
  '23514',
  null,
  'recall review_events rejects null rating even when card_id is set'
);

select throws_ok(
  $$insert into public.review_events (space_id, client_event_id, mode, highlight_id, reviewed_at)
    values ((select alice_space from _probe_ids), 'aaaaaaaa-0006-4000-8000-000000000093', 'exposure', 'aaaaaaaa-0004-4000-8000-000000000004', now())$$,
  '23514',
  null,
  'exposure review_events requires a valid surface'
);

select lives_ok(
  $$
  do $modes$
  declare
    a_space uuid := (select alice_space from _probe_ids);
  begin
    insert into public.review_events (space_id, client_event_id, mode, highlight_id, reviewed_at)
      values (a_space, 'aaaaaaaa-0006-4000-8000-000000000011', 'rediscover', 'aaaaaaaa-0004-4000-8000-000000000004', now());
    insert into public.review_events (space_id, client_event_id, mode, note_id, reviewed_at)
      values (a_space, 'aaaaaaaa-0006-4000-8000-000000000012', 'reflect', 'aaaaaaaa-0003-4000-8000-000000000003', now());
    insert into public.review_events (space_id, client_event_id, mode, highlight_id, surface, reviewed_at)
      values (a_space, 'aaaaaaaa-0006-4000-8000-000000000013', 'exposure', 'aaaaaaaa-0004-4000-8000-000000000004', 'widget', now());
  end $modes$;
  $$,
  'review_events accepts valid rediscover, reflect, and exposure events'
);

reset role;

-- [control:b16-repeat-imports-uploads] [criterion:B16-SQL-1]
-- B16 capture_uploads RLS/caps/FK/safe 30-day purge, sources name uniqueness, highlight import identity, and result_summary.
select is(
  (
    select count(*)::integer
    from pg_indexes
    where schemaname = 'public'
      and indexname in (
        'sources_space_kind_name_uidx',
        'documents_space_external_id_idx',
        'highlights_space_doc_import_ext_uidx',
        'highlights_space_doc_import_hash_idx',
        'capture_events_upload_id_idx'
      )
  ),
  5,
  'all 5 B16 repeat-import and upload indexes exist'
);

select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select throws_ok(
  $$update public.capture_uploads set filename = 'tampered.txt' where id = 'aaaaaaaa-0011-4000-8000-000000000011'$$,
  '42501',
  null,
  'authenticated direct UPDATE on capture_uploads fails with 42501'
);

select throws_ok(
  $$delete from public.capture_uploads where id = 'aaaaaaaa-0011-4000-8000-000000000011'$$,
  '42501',
  null,
  'authenticated direct DELETE on capture_uploads fails with 42501'
);

select throws_ok(
  $$insert into public.capture_uploads (space_id, provider, filename, content_type, byte_size, sha256, content_text)
    values ((select alice_space from _probe_ids), 'kindle_clippings', 'empty.txt', 'text/plain', 0, encode(sha256(convert_to('', 'UTF8')), 'hex'), '')$$,
  '23514',
  null,
  'empty capture_uploads row violates byte_size check constraint'
);

select throws_ok(
  $$insert into public.capture_uploads (space_id, provider, filename, content_type, byte_size, sha256, content_text)
    values ((select alice_space from _probe_ids), 'kindle_clippings', 'huge.txt', 'text/plain', 20971521, encode(sha256(convert_to('x', 'UTF8')), 'hex'), 'x')$$,
  '23514',
  null,
  'oversized (>20 MB) capture_uploads row violates byte_size check constraint'
);

select throws_ok(
  $$insert into public.capture_uploads (space_id, provider, filename, content_type, byte_size, sha256, content_text)
    values ((select alice_space from _probe_ids), 'kindle_clippings', 'mismatch.txt', 'text/plain', 99, encode(sha256(convert_to('abc', 'UTF8')), 'hex'), 'abc')$$,
  '23514',
  null,
  'capture_uploads row with byte_size != octet_length(content_text) violates check constraint'
);

select throws_ok(
  $$insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, result_summary)
    values ((select alice_space from _probe_ids), 'kindle_clippings', 'summary-inject', 'd1', '{"kind":"kindle_clippings"}'::jsonb, '{"documentsCreated":1}'::jsonb)$$,
  '42501',
  null,
  'authenticated INSERT setting capture_events.result_summary fails with 42501'
);

select throws_ok(
  $$insert into public.sources (space_id, kind, name)
    values ((select alice_space from _probe_ids), 'kindle_cloud', 'Kindle')$$,
  '23505',
  null,
  'duplicate active (space_id, kind, name) on sources fails with unique_violation'
);

select lives_ok(
  $$
  do $src_reuse$
  declare
    a_space uuid := (select alice_space from _probe_ids);
  begin
    insert into public.sources (id, space_id, kind, name, deleted_at)
      values ('aaaaaaaa-0012-4000-8000-000000000012', a_space, 'readwise_import', 'Readwise Export', now());
    insert into public.sources (id, space_id, kind, name)
      values ('aaaaaaaa-0013-4000-8000-000000000013', a_space, 'readwise_import', 'Readwise Export');
  end $src_reuse$;
  $$,
  'soft-deleted Source allows creating a new active Source with the same kind and name'
);

select throws_ok(
  $$
  do $ext_dup$
  declare
    a_space uuid := (select alice_space from _probe_ids);
  begin
    insert into public.highlights (id, space_id, document_id, text, content_hash, import_external_id, import_content_hash, deleted_at)
      values ('aaaaaaaa-0014-4000-8000-000000000014', a_space, 'aaaaaaaa-0002-4000-8000-000000000002', 'Deleted imported hl', 'del-imp-hash', 'rw:hl:999', 'del-imp-hash', now());
    insert into public.highlights (id, space_id, document_id, text, content_hash, import_external_id, import_content_hash)
      values ('aaaaaaaa-0015-4000-8000-000000000015', a_space, 'aaaaaaaa-0002-4000-8000-000000000002', 'Resurrected hl', 'res-imp-hash', 'rw:hl:999', 'del-imp-hash');
  end $ext_dup$;
  $$,
  '23505',
  null,
  'duplicate (space_id, document_id, import_external_id) fails with 23505 even when prior row is soft-deleted'
);

reset role;
select set_config('request.jwt.claim.sub', '22222222-2222-4222-8222-222222222222', true);
select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}', true);
set local role authenticated;

insert into public.capture_uploads (id, space_id, provider, filename, content_type, byte_size, sha256, content_text)
  values (
    'bbbbbbbb-0011-4000-8000-000000000011',
    (select bob_space from _probe_ids),
    'kindle_clippings',
    'bob-clippings.txt',
    'text/plain',
    13,
    encode(sha256(convert_to('bob-clippings', 'UTF8')), 'hex'),
    'bob-clippings'
  );

reset role;

select throws_ok(
  $$insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, upload_id)
    values ((select alice_space from _probe_ids), 'kindle_clippings', 'fk-upload', 'd1', '{"kind":"kindle_clippings"}'::jsonb, 'bbbbbbbb-0011-4000-8000-000000000011')$$,
  '23503',
  null,
  'cross-Space upload_id on capture_events fails composite FK with 23503'
);

select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

do $$
declare
  a_space uuid := (select alice_space from _probe_ids);
  u_old_completed uuid := 'aaaaaaaa-0021-4000-8000-000000000021';
  u_discarded uuid := 'aaaaaaaa-0022-4000-8000-000000000022';
  u_old_orphan uuid := 'aaaaaaaa-0023-4000-8000-000000000023';
  u_received uuid := 'aaaaaaaa-0024-4000-8000-000000000024';
  u_processing uuid := 'aaaaaaaa-0025-4000-8000-000000000025';
  u_failed uuid := 'aaaaaaaa-0026-4000-8000-000000000026';
  u_recent_completed uuid := 'aaaaaaaa-0027-4000-8000-000000000027';
  u_fresh_orphan uuid := 'aaaaaaaa-0028-4000-8000-000000000028';
  ev_old_completed uuid;
  ev_discarded uuid;
  ev_processing uuid;
  ev_failed uuid;
  ev_recent_completed uuid;
begin
  insert into public.capture_uploads (id, space_id, provider, filename, content_type, byte_size, sha256, content_text)
  values
    (u_old_completed, a_space, 'kindle_clippings', 'old-comp.txt', 'text/plain', 3, encode(sha256(convert_to('111', 'UTF8')), 'hex'), '111'),
    (u_discarded, a_space, 'kindle_clippings', 'disc.txt', 'text/plain', 3, encode(sha256(convert_to('222', 'UTF8')), 'hex'), '222'),
    (u_old_orphan, a_space, 'kindle_clippings', 'old-orph.txt', 'text/plain', 3, encode(sha256(convert_to('333', 'UTF8')), 'hex'), '333'),
    (u_received, a_space, 'kindle_clippings', 'recv.txt', 'text/plain', 3, encode(sha256(convert_to('444', 'UTF8')), 'hex'), '444'),
    (u_processing, a_space, 'kindle_clippings', 'proc.txt', 'text/plain', 3, encode(sha256(convert_to('555', 'UTF8')), 'hex'), '555'),
    (u_failed, a_space, 'kindle_clippings', 'fail.txt', 'text/plain', 3, encode(sha256(convert_to('666', 'UTF8')), 'hex'), '666'),
    (u_recent_completed, a_space, 'kindle_clippings', 'rec-comp.txt', 'text/plain', 3, encode(sha256(convert_to('777', 'UTF8')), 'hex'), '777'),
    (u_fresh_orphan, a_space, 'kindle_clippings', 'fresh-orph.txt', 'text/plain', 3, encode(sha256(convert_to('888', 'UTF8')), 'hex'), '888');

  insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, upload_id)
    values (a_space, 'kindle_clippings', 'b16-old-completed', 'd1', '{"kind":"kindle_clippings"}'::jsonb, u_old_completed)
    returning id into ev_old_completed;
  perform public.begin_capture_processing(a_space, ev_old_completed, '11111111-1111-4111-8111-000000000021', 300);
  perform public.complete_capture_event(
    a_space,
    ev_old_completed,
    '11111111-1111-4111-8111-000000000021',
    'aaaaaaaa-0002-4000-8000-000000000002',
    null,
    null,
    false,
    false,
    '{"sourceId":"aaaaaaaa-0001-4000-8000-000000000001","documentsCreated":1,"documentsMatched":0,"highlightsCreated":2,"highlightsSkipped":0,"recallCardsCreated":0}'::jsonb
  );

  insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, upload_id)
    values (a_space, 'kindle_clippings', 'b16-discarded', 'd2', '{"kind":"kindle_clippings"}'::jsonb, u_discarded)
    returning id into ev_discarded;
  perform public.discard_capture_event(a_space, ev_discarded);

  insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, upload_id)
    values (a_space, 'kindle_clippings', 'b16-received', 'd4', '{"kind":"kindle_clippings"}'::jsonb, u_received);

  insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, upload_id)
    values (a_space, 'kindle_clippings', 'b16-processing', 'd5', '{"kind":"kindle_clippings"}'::jsonb, u_processing)
    returning id into ev_processing;
  perform public.begin_capture_processing(a_space, ev_processing, '11111111-1111-4111-8111-000000000025', 300);

  insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, upload_id)
    values (a_space, 'kindle_clippings', 'b16-failed', 'd6', '{"kind":"kindle_clippings"}'::jsonb, u_failed)
    returning id into ev_failed;
  perform public.begin_capture_processing(a_space, ev_failed, '11111111-1111-4111-8111-000000000026', 300);
  perform public.fail_capture_event(a_space, ev_failed, '11111111-1111-4111-8111-000000000026', 'boom', 'failed import', false, false);

  insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload, upload_id)
    values (a_space, 'kindle_clippings', 'b16-recent-completed', 'd7', '{"kind":"kindle_clippings"}'::jsonb, u_recent_completed)
    returning id into ev_recent_completed;
  perform public.begin_capture_processing(a_space, ev_recent_completed, '11111111-1111-4111-8111-000000000027', 300);
  perform public.complete_capture_event(
    a_space,
    ev_recent_completed,
    '11111111-1111-4111-8111-000000000027',
    'aaaaaaaa-0002-4000-8000-000000000002',
    null,
    null,
    false,
    false,
    '{"sourceId":"aaaaaaaa-0001-4000-8000-000000000001","documentsCreated":0,"documentsMatched":1,"highlightsCreated":0,"highlightsSkipped":2,"recallCardsCreated":0}'::jsonb
  );
end $$;

select is(
  (select (result_summary->>'highlightsCreated')::integer from public.capture_events where idempotency_key = 'b16-old-completed'),
  2,
  'complete_capture_event persists result_summary jsonb'
);

reset role;

update public.capture_events
   set completed_at = now() - interval '35 days'
 where idempotency_key = 'b16-old-completed';

update public.capture_events
   set created_at = now() - interval '45 days', updated_at = now() - interval '45 days'
 where idempotency_key in ('b16-received', 'b16-processing', 'b16-failed');

update public.capture_uploads
   set created_at = now() - interval '45 days'
 where id in (
   'aaaaaaaa-0021-4000-8000-000000000021',
   'aaaaaaaa-0023-4000-8000-000000000023',
   'aaaaaaaa-0024-4000-8000-000000000024',
   'aaaaaaaa-0025-4000-8000-000000000025',
   'aaaaaaaa-0026-4000-8000-000000000026'
 );

select ok(
  private.purge_completed_capture_payloads(30) >= 4,
  'purge_completed_capture_payloads purges old completed capture plus completed, discarded, and old orphan uploads'
);

select ok(
  (
    select payload is null
       and payload_purged_at is not null
       and upload_id is null
       and (result_summary->>'highlightsCreated')::integer = 2
    from public.capture_events
    where idempotency_key = 'b16-old-completed'
  ),
  'purged completed capture clears payload and upload_id while keeping stored result_summary'
);

select ok(
  (
    select upload_id is null
    from public.capture_events
    where idempotency_key = 'b16-discarded'
  )
  and not exists (
    select 1 from public.capture_uploads
    where id in (
      'aaaaaaaa-0021-4000-8000-000000000021',
      'aaaaaaaa-0022-4000-8000-000000000022',
      'aaaaaaaa-0023-4000-8000-000000000023'
    )
  ),
  'safe 30-day purge deletes completed (>30d), discarded, and orphan (>30d) uploads and nulls upload_id'
);

select is(
  (
    select count(*)::integer
    from public.capture_uploads
    where id in (
      'aaaaaaaa-0024-4000-8000-000000000024',
      'aaaaaaaa-0025-4000-8000-000000000025',
      'aaaaaaaa-0026-4000-8000-000000000026',
      'aaaaaaaa-0027-4000-8000-000000000027',
      'aaaaaaaa-0028-4000-8000-000000000028'
    )
  ),
  5,
  'safe 30-day purge preserves uploads for received, processing, failed, recent completed, and fresh orphan captures'
);

select ok(
  (
    select upload_id = 'aaaaaaaa-0024-4000-8000-000000000024'
    from public.capture_events where idempotency_key = 'b16-received'
  )
  and (
    select upload_id = 'aaaaaaaa-0025-4000-8000-000000000025'
    from public.capture_events where idempotency_key = 'b16-processing'
  )
  and (
    select upload_id = 'aaaaaaaa-0026-4000-8000-000000000026'
    from public.capture_events where idempotency_key = 'b16-failed'
  )
  and (
    select upload_id = 'aaaaaaaa-0027-4000-8000-000000000027'
    from public.capture_events where idempotency_key = 'b16-recent-completed'
  ),
  'active, failed, and recent completed captures keep their upload_id intact after purge'
);

-- [control:b17-space-delete-cascade] [criterion:B17-CASCADE-1]
-- B17 non-superuser public.delete_space_account() and auth.users cascade across all 24 Space-linked tables.
reset role;

select ok(
  not has_function_privilege('anon', 'public.delete_space_account()', 'EXECUTE'),
  'anon cannot execute public.delete_space_account()'
);

select ok(
  has_function_privilege('authenticated', 'public.delete_space_account()', 'EXECUTE'),
  'authenticated can execute public.delete_space_account()'
);

select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', '{}', true);
set local role authenticated;

select throws_ok(
  $$select * from public.delete_space_account()$$,
  '42501',
  null,
  'empty JWT claims calling public.delete_space_account() fails with 42501'
);

reset role;

create temp table _b17_spaces (
  d_user uuid,
  d_space uuid,
  e_user uuid,
  e_space uuid,
  f_user uuid,
  f_space uuid
);
grant select on _b17_spaces to authenticated;

create temp sequence _b17_slug_seq start 1;

create or replace function util.generate_inbox()
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  return 'b17test' || lpad(nextval('pg_temp._b17_slug_seq')::text, 3, '0');
end;
$$;

do $seed_b17$
declare
  u_d uuid := 'd1700001-1111-4111-8111-111111111111';
  u_e uuid := 'e1700002-2222-4222-8222-222222222222';
  u_f uuid := 'f1700003-3333-4333-8333-333333333333';
  s_d uuid;
  s_e uuid;
  s_f uuid;
  u_id uuid;
  s_id uuid;
  src_id uuid;
  doc_id uuid;
  hl_id uuid;
  note_id uuid;
  proj_id uuid;
  card_id uuid;
  up_id uuid;
  snap_id uuid;
  media_id uuid;
  idx integer := 0;
  grant_row_id uuid;
begin
  insert into auth.users (id, email) values
    (u_d, 'b17-d@almetia.test'),
    (u_e, 'b17-e@almetia.test'),
    (u_f, 'b17-f@almetia.test');

  select id into s_d from public.spaces where owner_id = u_d;
  select id into s_e from public.spaces where owner_id = u_e;
  select id into s_f from public.spaces where owner_id = u_f;
  insert into _b17_spaces values (u_d, s_d, u_e, s_e, u_f, s_f);

  insert into private.oauth_clients (client_id, name, redirect_uris)
  values ('b17-cascade-client', 'B17 Cascade Client', array['http://localhost/cb'])
  on conflict (client_id) do nothing;

  for u_id, s_id in values (u_d, s_d), (u_e, s_e), (u_f, s_f) loop
    idx := idx + 1;
    insert into public.sources (space_id, kind, name)
      values (s_id, 'kindle_usb', 'B17 Source ' || idx)
      returning id into src_id;
    insert into public.documents (space_id, source_id, kind, title)
      values (s_id, src_id, 'book', 'B17 Book ' || idx)
      returning id into doc_id;
    insert into public.document_snapshots (space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash)
      values (s_id, doc_id, '# Book', '<p>Book</p>', 'defuddle', 'b17-snap-' || idx)
      returning id into snap_id;
    media_id := gen_random_uuid();
    insert into public.document_media (
      id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status
    ) values (
      media_id, s_id, s_id::text || '/' || media_id::text, repeat(idx::text, 64),
      'image/png', 1024, 64, 64, 'upload', 'ready'
    );
    insert into public.document_media_links (space_id, media_id, document_id, snapshot_id)
      values (s_id, media_id, doc_id, snap_id);
    insert into public.highlights (space_id, document_id, text, content_hash)
      values (s_id, doc_id, 'B17 Highlight ' || idx, 'b17-hl-hash-' || idx)
      returning id into hl_id;
    insert into public.notes (space_id, title, slug, body_markdown)
      values (s_id, 'B17 Note ' || idx, 'b17-note-' || idx, 'Body ' || idx)
      returning id into note_id;
    insert into public.tags (space_id, name, slug)
      values (s_id, 'B17 Tag ' || idx, 'b17-tag-' || idx);
    insert into public.projects (space_id, name)
      values (s_id, 'B17 Project ' || idx)
      returning id into proj_id;
    insert into public.project_items (space_id, project_id, document_id)
      values (s_id, proj_id, doc_id);
    insert into public.knowledge_links (space_id, from_type, from_id, to_type, to_id, relation)
      values (s_id, 'note', note_id, 'highlight', hl_id, 'supports');
    insert into public.chunks (space_id, document_id, highlight_id, chunk_index, content)
      values (s_id, doc_id, hl_id, 0, 'B17 chunk ' || idx);
    insert into public.recall_cards (space_id, highlight_id, mode, front, back)
      values (s_id, hl_id, 'cloze', 'B17 {{c1::card}}', 'card')
      returning id into card_id;
    insert into public.learning_enrolments (space_id, highlight_id, status)
      values (s_id, hl_id, 'active');
    insert into public.review_events (space_id, client_event_id, mode, highlight_id, card_id, rating, reviewed_at)
      values (s_id, gen_random_uuid(), 'recall', hl_id, card_id, 3, now());
    insert into public.capture_uploads (space_id, provider, filename, content_type, byte_size, sha256, content_text)
      values (s_id, 'kindle_clippings', 'b17.txt', 'text/plain', 3, encode(sha256(convert_to('b17', 'UTF8')), 'hex'), 'b17')
      returning id into up_id;
    insert into public.capture_events (
      space_id, provider, idempotency_key, payload_digest, payload, upload_id,
      destination_project_id, result_document_id, result_highlight_id, result_note_id
    ) values (
      s_id, 'kindle_clippings', 'b17-cap-' || idx, repeat('a', 64), '{"kind":"kindle_clippings"}'::jsonb, up_id,
      proj_id, doc_id, hl_id, note_id
    );
    insert into public.sync_ops (space_id, client_op_id, op_kind, payload_hash, status)
      values (s_id, 'b17-op-' || idx, 'project.create', repeat('b', 64), 'applied');
    insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (s_id, 'B17 Token ' || idx, repeat(idx::text, 64), array['space:read']);
    insert into public.agent_grants (space_id, label, api_token_id, operations, expires_at)
      select s_id, 'B19 cascade grant', id, array['projects:read'], now() + interval '1 day'
      from private.api_tokens where space_id = s_id
      returning id into grant_row_id;
    insert into public.agent_grant_projects (space_id, grant_id, project_id)
      values (s_id, grant_row_id, proj_id);
    insert into public.agent_grant_events (space_id, grant_id, kind, door, outcome)
      values (s_id, grant_row_id, 'call', 'projects.list', 'allowed');
    insert into public.pending_agent_reviews (
      space_id, grant_id, client_event_id, card_id, highlight_id, proposed_rating, reviewed_at, evidence
    ) values (
      s_id, grant_row_id, gen_random_uuid(), card_id, hl_id, 3, now(),
      '{"prompt":"What is it?","userResponse":"Close","rationale":"Uncertain phrasing","confidence":"unclear"}'::jsonb
    );
    update public.capture_events set grant_id = grant_row_id where space_id = s_id;
    insert into private.oauth_codes (code_hash, client_id, user_id, space_id, redirect_uri, code_challenge, scopes, expires_at)
      values ('b17-code-' || idx, 'b17-cascade-client', u_id, s_id, 'http://localhost/cb', repeat('c', 43), array['space:read'], now() + interval '5 minutes');
    insert into private.oauth_tokens (token_hash, client_id, user_id, space_id, scopes, expires_at)
      values ('b17-tok-' || idx, 'b17-cascade-client', u_id, s_id, array['space:read'], now() + interval '1 hour');
    insert into private.space_inbox_slugs (inbox_slug, space_id)
      values ('b17slug00' || idx, s_id);
    insert into private.stripe_webhook_events (event_id, event_type, space_id, outcome)
      values ('evt_b17_cascade_' || idx, 'checkout.session.completed', s_id, 'applied');
    insert into private.telegram_links (space_id, telegram_chat_id, telegram_username, telegram_first_name)
      values (s_id, 9000000000::bigint + idx, 'b17_tg_' || idx, 'User ' || idx);
    insert into private.telegram_link_tokens (space_id, token_hash, expires_at)
      values (s_id, encode(sha256(convert_to('b17-tg-tok-' || idx, 'UTF8')), 'hex'), now() + interval '10 minutes');
    insert into private.extension_auth_codes (
      code_hash, space_id, user_id, browser, redirect_uri, device_label, code_challenge, expires_at
    ) values (
      encode(sha256(convert_to('b17-ext-code-' || idx, 'UTF8')), 'hex'),
      s_id, u_id, 'chrome', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/',
      'Chrome Test', repeat('a', 43), now() + interval '90 seconds'
    );
    insert into public.digest_deliveries (space_id, digest_date, channel, status, item_count, sent_at)
      values (s_id, '2026-12-03', 'email', 'sent', 3, now());
    insert into public.project_routing_dismissals (space_id, project_id, document_id)
      values (s_id, proj_id, doc_id);
    insert into public.daily_quotes (space_id, pinned_date, highlight_id)
      values (s_id, '2026-12-03', hl_id);
  end loop;
end $seed_b17$;

-- Non-superuser authenticated owner deletes Space D via public.delete_space_account()
select set_config('request.jwt.claim.sub', 'd1700001-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"d1700001-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select is(
  (select deleted_space_id from public.delete_space_account()),
  (select d_space from _b17_spaces),
  'authenticated owner executes public.delete_space_account() and receives deleted_space_id'
);

select throws_ok(
  $$select * from public.delete_space_account()$$,
  'P0002',
  null,
  'repeat public.delete_space_account() after deletion fails with P0002'
);

reset role;

-- Assert 0 leftover rows for Space D across auth.users, public.users, public.spaces, and all 24 Space-linked tables
select is(
  (
    select
      (select count(*) from auth.users where id = s.d_user)
      + (select count(*) from public.users where id = s.d_user)
      + (select count(*) from public.spaces where id = s.d_space)
      + (select count(*) from public.sources where space_id = s.d_space)
      + (select count(*) from public.documents where space_id = s.d_space)
      + (select count(*) from public.document_snapshots where space_id = s.d_space)
      + (select count(*) from public.highlights where space_id = s.d_space)
      + (select count(*) from public.notes where space_id = s.d_space)
      + (select count(*) from public.tags where space_id = s.d_space)
      + (select count(*) from public.projects where space_id = s.d_space)
      + (select count(*) from public.project_items where space_id = s.d_space)
      + (select count(*) from public.knowledge_links where space_id = s.d_space)
      + (select count(*) from public.chunks where space_id = s.d_space)
      + (select count(*) from public.recall_cards where space_id = s.d_space)
      + (select count(*) from public.learning_enrolments where space_id = s.d_space)
      + (select count(*) from public.review_events where space_id = s.d_space)
      + (select count(*) from public.capture_uploads where space_id = s.d_space)
      + (select count(*) from public.capture_events where space_id = s.d_space)
      + (select count(*) from public.sync_ops where space_id = s.d_space)
      + (select count(*) from public.agent_grants where space_id = s.d_space)
      + (select count(*) from public.agent_grant_projects where space_id = s.d_space)
      + (select count(*) from public.agent_grant_events where space_id = s.d_space)
      + (select count(*) from public.pending_agent_reviews where space_id = s.d_space)
      + (select count(*) from private.api_tokens where space_id = s.d_space)
      + (select count(*) from private.oauth_codes where space_id = s.d_space)
      + (select count(*) from private.oauth_tokens where space_id = s.d_space)
      + (select count(*) from private.space_inbox_slugs where space_id = s.d_space)
      + (select count(*) from private.stripe_webhook_events where space_id = s.d_space)
      + (select count(*) from private.telegram_links where space_id = s.d_space)
      + (select count(*) from private.telegram_link_tokens where space_id = s.d_space)
      + (select count(*) from private.extension_auth_codes where space_id = s.d_space)
      + (select count(*) from public.digest_deliveries where space_id = s.d_space)
      + (select count(*) from public.project_routing_dismissals where space_id = s.d_space)
      + (select count(*) from public.document_media where space_id = s.d_space)
      + (select count(*) from public.document_media_links where space_id = s.d_space)
      + (select count(*) from public.daily_quotes where space_id = s.d_space)
    from _b17_spaces s
  )::integer,
  0,
  'public.delete_space_account() leaves 0 rows for Space D across auth.users, public.users, spaces, and all 32 Space tables'
);

-- Verify stripe_webhook_events retains deduplication event_id with space_id = null after Space D deletion
select is(
  (select count(*)::integer from private.stripe_webhook_events where event_id = 'evt_b17_cascade_1' and space_id is null),
  1,
  'deleting Space D sets private.stripe_webhook_events.space_id = null while retaining event_id for deduplication'
);

select is(
  (
    select count(*)::integer
    from private.document_media_purge_queue
    where space_id = (select d_space from _b17_spaces)
      and reason = 'space_delete'
      and status = 'pending'
  ),
  1,
  'public.delete_space_account() persists Space D media key in out-of-cascade private.document_media_purge_queue'
);

-- Delete User F via auth.users cascade (Auth Admin deleteUser path)
select lives_ok(
  $$delete from auth.users where id = (select f_user from _b17_spaces)$$,
  'deleting auth.users row for User F cascades cleanly across all 25 Space tables'
);

select is(
  (
    select
      (select count(*) from auth.users where id = s.f_user)
      + (select count(*) from public.users where id = s.f_user)
      + (select count(*) from public.spaces where id = s.f_space)
      + (select count(*) from public.sources where space_id = s.f_space)
      + (select count(*) from public.documents where space_id = s.f_space)
      + (select count(*) from public.document_snapshots where space_id = s.f_space)
      + (select count(*) from public.highlights where space_id = s.f_space)
      + (select count(*) from public.notes where space_id = s.f_space)
      + (select count(*) from public.tags where space_id = s.f_space)
      + (select count(*) from public.projects where space_id = s.f_space)
      + (select count(*) from public.project_items where space_id = s.f_space)
      + (select count(*) from public.knowledge_links where space_id = s.f_space)
      + (select count(*) from public.chunks where space_id = s.f_space)
      + (select count(*) from public.recall_cards where space_id = s.f_space)
      + (select count(*) from public.learning_enrolments where space_id = s.f_space)
      + (select count(*) from public.review_events where space_id = s.f_space)
      + (select count(*) from public.capture_uploads where space_id = s.f_space)
      + (select count(*) from public.capture_events where space_id = s.f_space)
      + (select count(*) from public.sync_ops where space_id = s.f_space)
      + (select count(*) from public.agent_grants where space_id = s.f_space)
      + (select count(*) from public.agent_grant_projects where space_id = s.f_space)
      + (select count(*) from public.agent_grant_events where space_id = s.f_space)
      + (select count(*) from public.pending_agent_reviews where space_id = s.f_space)
      + (select count(*) from private.api_tokens where space_id = s.f_space)
      + (select count(*) from private.oauth_codes where space_id = s.f_space)
      + (select count(*) from private.oauth_tokens where space_id = s.f_space)
      + (select count(*) from private.space_inbox_slugs where space_id = s.f_space)
      + (select count(*) from private.stripe_webhook_events where space_id = s.f_space)
      + (select count(*) from private.telegram_links where space_id = s.f_space)
      + (select count(*) from private.telegram_link_tokens where space_id = s.f_space)
      + (select count(*) from private.extension_auth_codes where space_id = s.f_space)
      + (select count(*) from public.digest_deliveries where space_id = s.f_space)
      + (select count(*) from public.project_routing_dismissals where space_id = s.f_space)
      + (select count(*) from public.document_media where space_id = s.f_space)
      + (select count(*) from public.document_media_links where space_id = s.f_space)
      + (select count(*) from public.daily_quotes where space_id = s.f_space)
    from _b17_spaces s
  )::integer,
  0,
  'auth.users deletion leaves 0 rows for Space F across auth.users, users, spaces, and all 32 Space tables'
);

select is(
  (
    select count(*)::integer
    from private.document_media_purge_queue
    where space_id = (select f_space from _b17_spaces)
      and reason = 'space_delete'
      and status = 'pending'
  ),
  1,
  'auth.users deletion persists Space F media key in out-of-cascade private.document_media_purge_queue'
);

-- Assert Space E keeps 100% of its rows across all 29 Space-linked tables + spaces + users + auth.users (32 tables)
select is(
  (
    select
      (select count(*) from auth.users where id = s.e_user)
      + (select count(*) from public.users where id = s.e_user)
      + (select count(*) from public.spaces where id = s.e_space)
      + (select count(*) from public.sources where space_id = s.e_space)
      + (select count(*) from public.documents where space_id = s.e_space)
      + (select count(*) from public.document_snapshots where space_id = s.e_space)
      + (select count(*) from public.highlights where space_id = s.e_space)
      + (select count(*) from public.notes where space_id = s.e_space)
      + (select count(*) from public.tags where space_id = s.e_space)
      + (select count(*) from public.projects where space_id = s.e_space)
      + (select count(*) from public.project_items where space_id = s.e_space)
      + (select count(*) from public.knowledge_links where space_id = s.e_space)
      + (select count(*) from public.chunks where space_id = s.e_space)
      + (select count(*) from public.recall_cards where space_id = s.e_space)
      + (select count(*) from public.learning_enrolments where space_id = s.e_space)
      + (select count(*) from public.review_events where space_id = s.e_space)
      + (select count(*) from public.capture_uploads where space_id = s.e_space)
      + (select count(*) from public.capture_events where space_id = s.e_space)
      + (select count(*) from public.sync_ops where space_id = s.e_space)
      + (select count(*) from public.agent_grants where space_id = s.e_space)
      + (select count(*) from public.agent_grant_projects where space_id = s.e_space)
      + (select count(*) from public.agent_grant_events where space_id = s.e_space)
      + (select count(*) from public.pending_agent_reviews where space_id = s.e_space)
      + (select count(*) from private.api_tokens where space_id = s.e_space)
      + (select count(*) from private.oauth_codes where space_id = s.e_space)
      + (select count(*) from private.oauth_tokens where space_id = s.e_space)
      + (select count(*) from private.space_inbox_slugs where space_id = s.e_space)
      + (select count(*) from private.stripe_webhook_events where space_id = s.e_space)
      + (select count(*) from private.telegram_links where space_id = s.e_space)
      + (select count(*) from private.telegram_link_tokens where space_id = s.e_space)
      + (select count(*) from private.extension_auth_codes where space_id = s.e_space)
      + (select count(*) from public.digest_deliveries where space_id = s.e_space)
      + (select count(*) from public.project_routing_dismissals where space_id = s.e_space)
      + (select count(*) from public.document_media where space_id = s.e_space)
      + (select count(*) from public.document_media_links where space_id = s.e_space)
      + (select count(*) from public.daily_quotes where space_id = s.e_space)
    from _b17_spaces s
  )::integer,
  37,
  'sibling Space E preserves all 37 rows across auth.users, users, spaces, and all 33 Space tables (including 2 inbox slugs)'
);

-- Verify dynamically that every space_id table in public and private was covered (zero untracked space tables)
select is(
  (
    select count(*)::integer
    from information_schema.columns
    where table_schema in ('public', 'private')
      and column_name = 'space_id'
  ),
  34,
  'exact count of space_id tables across public and private is 34 so cascade coverage cannot drift silently'
);

-- B18: 14-day cardless trial sign-up default, restricted billing columns, stripe_webhook_events, and documents.last_read_at
select is(
  (select s.plan from public.spaces s where s.id = (select e_space from _b17_spaces)),
  'trial',
  'private.handle_new_user() creates new Spaces with plan = trial'
);

select ok(
  (
    select s.trial_ends_at is not null
       and s.trial_ends_at between s.created_at + interval '13 days 23 hours' and s.created_at + interval '14 days 1 hour'
    from public.spaces s
    where s.id = (select e_space from _b17_spaces)
  ),
  'private.handle_new_user() sets trial_ends_at to 14 days after creation'
);

select set_config('request.jwt.claim.sub', 'e1700002-2222-4222-8222-222222222222', true);
select set_config('request.jwt.claims', '{"sub":"e1700002-2222-4222-8222-222222222222","role":"authenticated"}', true);
set local role authenticated;

select throws_ok(
  $$update public.spaces set trial_ends_at = now() + interval '365 days'$$,
  '42501',
  null,
  'authenticated cannot update spaces.trial_ends_at'
);

select throws_ok(
  $$update public.spaces set stripe_customer_id = 'cus_forged'$$,
  '42501',
  null,
  'authenticated cannot update spaces.stripe_customer_id'
);

select throws_ok(
  $$update public.spaces set stripe_subscription_id = 'sub_forged'$$,
  '42501',
  null,
  'authenticated cannot update spaces.stripe_subscription_id'
);

select throws_ok(
  $$update public.spaces set stripe_subscription_status = 'active'$$,
  '42501',
  null,
  'authenticated cannot update spaces.stripe_subscription_status'
);

select throws_ok(
  $$update public.spaces set current_period_end = now() + interval '365 days'$$,
  '42501',
  null,
  'authenticated cannot update spaces.current_period_end'
);

select throws_ok(
  $$select count(*) from private.stripe_webhook_events$$,
  '42501',
  null,
  'authenticated cannot read private.stripe_webhook_events'
);

select lives_ok(
  $$
  do $read_ts$
  declare
    target_doc uuid;
    stamped timestamptz;
  begin
    select id into target_doc from public.documents limit 1;
    if target_doc is null then
      raise exception 'expected User E document';
    end if;
    if (select last_read_at from public.documents where id = target_doc) is not null then
      raise exception 'expected null initial last_read_at';
    end if;
    update public.documents set last_read_at = now() where id = target_doc returning last_read_at into stamped;
    if stamped is null then
      raise exception 'expected non-null updated last_read_at';
    end if;
  end $read_ts$;
  $$,
  'documents.last_read_at defaults to null and authenticated owner can update it'
);

reset role;

select throws_ok(
  $$insert into private.stripe_webhook_events (event_id, event_type, outcome) values ('evt_b17_cascade_2', 'customer.subscription.updated', 'applied')$$,
  '23505',
  null,
  'private.stripe_webhook_events enforces unique event_id'
);

select throws_ok(
  $$insert into private.stripe_webhook_events (event_id, event_type, outcome) values ('evt_b18_bad_outcome', 'customer.subscription.updated', 'bogus')$$,
  '23514',
  null,
  'private.stripe_webhook_events rejects invalid outcome'
);

select throws_ok(
  $$
  do $dup_cus$
  begin
    update public.spaces set stripe_customer_id = 'cus_b18_unique' where id = (select alice_space from _probe_ids);
    update public.spaces set stripe_customer_id = 'cus_b18_unique' where id = (select bob_space from _probe_ids);
  end $dup_cus$;
  $$,
  '23505',
  null,
  'public.spaces enforces unique non-null stripe_customer_id'
);

select throws_ok(
  $$
  do $dup_sub$
  begin
    update public.spaces set stripe_subscription_id = 'sub_b18_unique' where id = (select alice_space from _probe_ids);
    update public.spaces set stripe_subscription_id = 'sub_b18_unique' where id = (select bob_space from _probe_ids);
  end $dup_sub$;
  $$,
  '23505',
  null,
  'public.spaces enforces unique non-null stripe_subscription_id'
);

select ok(
  not has_function_privilege('authenticated', 'private.delete_space_account_for_user(uuid)', 'EXECUTE'),
  'authenticated cannot execute private.delete_space_account_for_user(uuid)'
);

update public.spaces
  set stripe_customer_id = 'cus_b18_guard_rpc'
  where id = (select alice_space from _probe_ids);

select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select throws_ok(
  $$select * from public.delete_space_account()$$,
  '42501',
  null,
  'public.delete_space_account() rejects Spaces with stripe_customer_id so Stripe cleanup cannot be bypassed'
);

reset role;

update public.spaces
  set stripe_customer_id = null,
      stripe_subscription_id = 'sub_b18_guard_rpc'
  where id = (select alice_space from _probe_ids);

set local role authenticated;

select throws_ok(
  $$select * from public.delete_space_account()$$,
  '42501',
  null,
  'public.delete_space_account() rejects Spaces with stripe_subscription_id so Stripe cleanup cannot be bypassed'
);

reset role;

-- Lapsed Spaces remain readable by authenticated while direct SQL/PostgREST mutations and RPCs fail closed.
update public.spaces
  set plan = 'lapsed',
      stripe_subscription_id = null
  where id = (select alice_space from _probe_ids);

set local role authenticated;

select ok(
  (select count(*) from public.documents where space_id = (select alice_space from _probe_ids)) > 0,
  'lapsed Space still allows authenticated SELECT reads on public.documents'
);

select throws_ok(
  $$insert into public.documents (space_id, kind, title) values ((select alice_space from _probe_ids), 'web', 'Lapsed Insert Blocked')$$,
  '42501',
  null,
  'lapsed Space blocks authenticated INSERT on public.documents with 42501'
);

update public.documents
  set title = 'Lapsed Update Blocked'
  where space_id = (select alice_space from _probe_ids);

select is(
  (select count(*)::integer from public.documents where title = 'Lapsed Update Blocked'),
  0,
  'lapsed Space blocks authenticated UPDATE on public.documents (0 rows modified)'
);

select throws_ok(
  $$select * from public.rotate_space_inbox_slug()$$,
  '42501',
  null,
  'lapsed Space blocks authenticated public.rotate_space_inbox_slug() with 42501'
);

reset role;

select ok(
  (select not rolcanlogin and not rolinherit from pg_roles where rolname = 'almetia_agent'),
  'the agent role has no login and inherits no privileges'
);
select ok(
  not has_table_privilege('almetia_agent', 'public.sources', 'SELECT')
  and not has_table_privilege('almetia_agent', 'public.projects', 'INSERT')
  and not has_table_privilege('almetia_agent', 'public.learning_enrolments', 'INSERT'),
  'the agent role cannot access Sources or write Projects and Learning Enrolments'
);

-- [criterion:B19-SQL-1] [control:b19-grant-sql]
insert into auth.users (id, email) values
  ('a0190000-0000-4000-8000-000000000001', 'b19-pgtap@almetia.test'),
  ('a0190000-0000-4000-8000-000000000002', 'b19-pgtap-other@almetia.test');

create temporary table _b19 as select
  (select id from public.spaces where owner_id = 'a0190000-0000-4000-8000-000000000001') as space_id,
  (select id from public.spaces where owner_id = 'a0190000-0000-4000-8000-000000000002') as foreign_space,
  gen_random_uuid() as grant_id, gen_random_uuid() as token_id, gen_random_uuid() as foreign_token,
  gen_random_uuid() as shared_project, gen_random_uuid() as private_project, gen_random_uuid() as foreign_project,
  gen_random_uuid() as shared_document, gen_random_uuid() as private_document,
  gen_random_uuid() as shared_note, gen_random_uuid() as private_note, gen_random_uuid() as shared_highlight;

grant select on _b19 to almetia_agent, authenticated;
insert into private.api_tokens (id, space_id, name, token_hash, scopes)
select token_id, space_id, 'B19 token', 'b19-pgtap-token',
  array['projects:read','projects:write','documents:read','highlights:read','highlights:write','brain:read','brain:write','recall:read','capture:read','capture:write','source:read']
from _b19
union all select foreign_token, foreign_space, 'Foreign token', 'b19-pgtap-foreign', array['projects:read'] from _b19;
insert into private.oauth_clients (client_id, name, redirect_uris)
values ('b19-pgtap-oauth', 'B19 OAuth', array['https://example.test/callback']);

insert into public.projects (space_id, id, name)
select space_id, shared_project, 'Shared' from _b19 union all
select space_id, private_project, 'Private' from _b19 union all
select foreign_space, foreign_project, 'Foreign' from _b19;
insert into public.documents (space_id, id, kind, title)
select space_id, shared_document, 'web', 'Shared Document' from _b19 union all
select space_id, private_document, 'web', 'Private Document' from _b19;
insert into public.notes (space_id, id, title, slug, body_markdown)
select space_id, shared_note, 'Shared Note', 'b19-shared', 'Shared' from _b19 union all
select space_id, private_note, 'Private Note', 'b19-private', 'Private' from _b19;
insert into public.highlights (space_id, id, document_id, text, content_hash)
select space_id, shared_highlight, shared_document, 'Shared passage', 'b19-pgtap-highlight' from _b19;
insert into public.project_items (space_id, project_id, document_id, note_id)
select space_id, shared_project, shared_document, null::uuid from _b19 union all
select space_id, private_project, private_document, null::uuid from _b19 union all
select space_id, shared_project, null::uuid, shared_note from _b19 union all
select space_id, private_project, null::uuid, private_note from _b19;
insert into public.document_snapshots (space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash)
select space_id, shared_document, 'Full Source', '<p>Full Source</p>', 'defuddle', 'b19-snapshot' from _b19;
insert into public.chunks (space_id, document_id, highlight_id, content)
select space_id, shared_document, null::uuid, 'Full Source' from _b19 union all
select space_id, shared_document, shared_highlight, 'Shared passage' from _b19;
insert into public.knowledge_links (space_id, from_type, from_id, to_type, to_id, relation)
select space_id, 'note', shared_note, 'document', shared_document, 'supports' from _b19 union all
select space_id, 'note', shared_note, 'document', private_document, 'supports' from _b19;

select throws_ok(
  $$insert into public.agent_grants (space_id, api_token_id, label, operations, expires_at)
    select space_id, foreign_token, 'Foreign', array['projects:read'], now() + interval '1 day' from _b19$$,
  '23503', null, 'a PAT from another Space cannot bind to the grant'
);
select throws_ok(
  $$insert into public.agent_grants (space_id, api_token_id, label, operations, expires_at)
    select space_id, token_id, 'Too long', array['projects:read'], now() + interval '366 days' from _b19$$,
  '23514', null, 'expiry cannot exceed 365 days'
);
select throws_ok(
  $$insert into public.agent_grants (space_id, label, operations, expires_at)
    select space_id, 'No credential', array['projects:read'], now() + interval '1 day' from _b19$$,
  '23514', null, 'exactly one credential is required'
);
select throws_ok(
  $$insert into public.agent_grants (space_id, api_token_id, oauth_client_id, label, operations, expires_at)
    select space_id, token_id, 'b19-pgtap-oauth', 'Two credentials', array['projects:read'], now() + interval '1 day' from _b19$$,
  '23514', null, 'a grant cannot bind a PAT and an OAuth client together'
);
select throws_ok(
  $$insert into public.agent_grants (space_id, api_token_id, label, operations, expires_at)
    select space_id, token_id, 'Unknown operation', array['root:write'], now() + interval '1 day' from _b19$$,
  '23514', null, 'unknown operations violate the check'
);
insert into public.agent_grants (id, space_id, api_token_id, label, operations, expires_at)
select grant_id, space_id, token_id, 'B19 shared',
  array['projects:read','projects:write','documents:read','highlights:read','highlights:write','brain:read','brain:write','recall:read','capture:read','capture:write'],
  now() + interval '1 day' from _b19;
select throws_ok(
  $$insert into public.agent_grants (space_id, api_token_id, label, operations, expires_at)
    select space_id, token_id, 'Duplicate', array['projects:read'], now() + interval '1 day' from _b19$$,
  '23505', null, 'a second non-revoked grant cannot bind the same PAT'
);
select throws_ok(
  $$insert into public.agent_grant_projects (space_id, grant_id, project_id)
    select space_id, grant_id, foreign_project from _b19$$,
  '23503', null, 'a Project from another Space cannot bind to the grant'
);
insert into public.agent_grant_projects (space_id, grant_id, project_id)
select space_id, grant_id, shared_project from _b19;
select throws_ok(
  $$insert into public.agent_grant_projects (space_id, grant_id, project_id)
    select space_id, grant_id, shared_project from _b19$$,
  '23505', null, 'Project links are unique for a grant'
);

select set_config('request.jwt.claim.sub', 'a0190000-0000-4000-8000-000000000001', true);
select set_config('request.jwt.claims', jsonb_build_object('sub','a0190000-0000-4000-8000-000000000001','role','almetia_agent','grant_id',grant_id)::text, true) from _b19;
set local role almetia_agent;

select throws_ok($$select * from public.sources$$, '42501', null, 'Sources have no agent privileges');
select throws_ok($$select * from public.agent_grant_events$$, '42501', null, 'audit events have no agent privileges');
select throws_ok($$insert into public.projects (space_id, name) select space_id, 'Denied' from _b19$$, '42501', null, 'Projects are read-only for agents');
select throws_ok($$insert into public.learning_enrolments (space_id, highlight_id, status) select space_id, shared_highlight, 'active' from _b19$$, '42501', null, 'Learning Enrolments are read-only for agents');
select is((select count(*)::int from public.projects), 1, 'agent sees only the granted Project');
select is((select count(*)::int from public.documents), 1, 'agent sees granted Document metadata without source:read');
select is((select count(*)::int from public.document_snapshots), 0, 'Snapshots require source:read');
select is((select count(*)::int from public.chunks), 1, 'source chunks stay private and the Highlight chunk stays visible');
select is((select count(*)::int from public.knowledge_links), 1, 'both link endpoints must belong to granted Projects');
select throws_ok(
  $$insert into public.project_items (space_id, project_id, document_id) select space_id, shared_project, private_document from _b19$$,
  '42501', null, 'an agent cannot use a membership insert to make a private Document readable'
);
select lives_ok(
  $$update public.highlights set note = 'Audited note' where id = (select shared_highlight from _b19)$$,
  'an agent can update an allowed Highlight column'
);
select lives_ok(
  $$select private.set_agent_chunk_embedding('highlight', (select shared_highlight from _b19), ('[' || array_to_string(array_fill(0.01::real, array[1536]), ',') || ']')::extensions.vector(1536))$$,
  'an agent can refresh the embedding for a granted Highlight chunk'
);
select throws_ok(
  $$select private.set_agent_chunk_embedding('note', (select private_note from _b19), ('[' || array_to_string(array_fill(0.01::real, array[1536]), ',') || ']')::extensions.vector(1536))$$,
  '42501', null, 'an agent cannot write an embedding for an ungranted Note'
);
select throws_ok(
  $$insert into public.capture_events (space_id, grant_id, provider, idempotency_key, payload_digest, payload, destination_project_id, fallback_to_inbox)
    select space_id, grant_id, 'web_clip', 'b19-fallback', repeat('a', 64), '{"url":"https://example.com/fallback"}'::jsonb, shared_project, true from _b19$$,
  '42501', null, 'agent capture cannot fall back to Inbox'
);
select lives_ok(
  $$insert into public.capture_events (space_id, grant_id, provider, idempotency_key, payload_digest, payload, destination_project_id, fallback_to_inbox)
    select space_id, grant_id, 'web_clip', 'b19-capture', repeat('a', 64), '{"url":"https://example.com/capture"}'::jsonb, shared_project, false from _b19$$,
  'agent capture can target its granted Project with no Inbox fallback'
);
select lives_ok($$select private.record_grant_call('documents.list', 'denied')$$, 'agent call records the outcome');
reset role;

select is((select count(*)::int from public.agent_grant_events where grant_id = (select grant_id from _b19)), 3, 'two writes and one call are audited');
update public.agent_grants set operations = array_append(operations, 'source:read') where id = (select grant_id from _b19);
set local role almetia_agent;
select is((select count(*)::int from public.document_snapshots), 1, 'source:read opens the granted Snapshot');
select is((select count(*)::int from public.chunks), 2, 'source:read with brain:read opens the granted source chunk');
reset role;
insert into public.highlights (space_id, id, document_id, text, content_hash)
select space_id, 'a0190000-0000-4000-8000-000000000099'::uuid, private_document, 'Private unread passage', 'b19-pgtap-private-unread' from _b19;
update public.agent_grants set operations = array['recall:read', 'highlights:read'] where id = (select grant_id from _b19);
set local role almetia_agent;
select is(private.highlight_from_unread_none_document((select shared_highlight from _b19)), true, 'unread none eligibility holds without documents:read');
select is(private.highlight_from_unread_none_document('a0190000-0000-4000-8000-000000000099'::uuid), false, 'ungranted Project highlights cannot be probed for unread status');
reset role;
update public.agent_grants set operations = array['brain:read', 'highlights:read'] where id = (select grant_id from _b19);
set local role almetia_agent;
select is(private.highlight_search_eligible((select shared_highlight from _b19), 'all'), true, 'highlight search eligibility holds without documents:read');
select is(private.highlight_search_eligible('a0190000-0000-4000-8000-000000000099'::uuid, 'all'), false, 'ungranted Project highlights cannot be probed for search eligibility');
reset role;
update public.agent_grants set operations = array['brain:read', 'source:read'] where id = (select grant_id from _b19);
set local role almetia_agent;
select is(private.document_search_eligible((select shared_document from _b19), 'all'), true, 'document source chunk eligibility holds without documents:read');
select is(private.document_search_eligible((select private_document from _b19), 'all'), false, 'ungranted Project documents cannot be probed for search eligibility');
reset role;
update public.projects set learning_paused = true where id = (select shared_project from _b19);
update public.agent_grants set operations = array['recall:read', 'highlights:read'] where id = (select grant_id from _b19);
set local role almetia_agent;
select is(private.subject_paused_by_project((select shared_highlight from _b19), null), true, 'paused-Project suppression holds without projects:read');
select is(private.subject_paused_by_project('a0190000-0000-4000-8000-000000000099'::uuid, null), false, 'ungranted Project highlights cannot be probed for pause state');
reset role;
update public.agent_grants set operations = array['projects:read', 'recall:read'] where id = (select grant_id from _b19);
set local role almetia_agent;
select is(
  (select array_agg(highlight_id order by highlight_id) from private.grant_recall_highlight_links()),
  array[(select shared_highlight from _b19)],
  'recall highlight link lookup resolves only granted inherited highlights without highlights:read or documents:read'
);
reset role;
update public.spaces set plan = 'trial', trial_ends_at = now() - interval '1 day' where id = (select space_id from _b19);
set local role authenticated;
select lives_ok($$update public.agent_grants set revoked_at = now() where id = (select grant_id from _b19)$$, 'a lapsed Space can revoke its grant');
reset role;

-- B21 [criterion:B21-SQL-1]: Observed review evidence, immutable review_events, 9-column recall_cards grant, and pending_agent_reviews RLS.
create temporary table _b21 (
  user_id uuid,
  space_id uuid,
  other_space_id uuid,
  project_a uuid,
  project_b uuid,
  hl_a uuid,
  hl_b uuid,
  card_a uuid,
  card_b uuid,
  token_id uuid,
  grant_id uuid,
  pending_id uuid,
  resolved_event_id uuid
) on commit drop;
grant select on table _b21 to authenticated, almetia_agent;

do $$
declare
  u_id uuid := 'b2100001-1111-4111-8111-111111111111';
  s_id uuid;
  other_s_id uuid;
  pa uuid := 'b2100002-1111-4111-8111-111111111111';
  pb uuid := 'b2100003-1111-4111-8111-111111111111';
  ha uuid := 'b2100004-1111-4111-8111-111111111111';
  hb uuid := 'b2100005-1111-4111-8111-111111111111';
  ca uuid := 'b2100006-1111-4111-8111-111111111111';
  cb uuid := 'b2100007-1111-4111-8111-111111111111';
  tok uuid := 'b2100008-1111-4111-8111-111111111111';
  gr uuid := 'b2100009-1111-4111-8111-111111111111';
begin
  insert into auth.users (id, email) values (u_id, 'b21-pgtap@almetia.test');
  select id into s_id from public.spaces where owner_id = u_id;
  select e_space into other_s_id from _b17_spaces;
  insert into public.projects (id, space_id, name) values (pa, s_id, 'B21 A'), (pb, s_id, 'B21 B');
  insert into public.highlights (id, space_id, document_id, text, provenance, content_hash) values
    (ha, s_id, null, 'B21 Shared Recall Quote', 'verified', 'b21-hl-a'),
    (hb, s_id, null, 'B21 Private Recall Quote', 'verified', 'b21-hl-b');
  insert into public.project_items (space_id, project_id, highlight_id) values
    (s_id, pa, ha), (s_id, pb, hb);
  insert into public.learning_enrolments (space_id, highlight_id, status) values
    (s_id, ha, 'active'), (s_id, hb, 'active');
  insert into public.recall_cards (id, space_id, highlight_id, mode, front, back) values
    (ca, s_id, ha, 'qa', 'What does B21 enforce?', 'Observed evidence'),
    (cb, s_id, hb, 'qa', 'Private B question', 'Private B answer');
  insert into private.api_tokens (id, space_id, name, token_hash, scopes) values
    (tok, s_id, 'B21 PAT', repeat('e', 64), array['recall:read', 'recall:write']);
  insert into public.agent_grants (id, space_id, api_token_id, label, operations, expires_at) values
    (gr, s_id, tok, 'B21 Recall Grant', array['recall:read', 'recall:write'], now() + interval '7 days');
  insert into public.agent_grant_projects (space_id, grant_id, project_id) values (s_id, gr, pa);
  insert into _b21 (user_id, space_id, other_space_id, project_a, project_b, hl_a, hl_b, card_a, card_b, token_id, grant_id)
    values (u_id, s_id, other_s_id, pa, pb, ha, hb, ca, cb, tok, gr);
end $$;

select throws_ok(
  $$insert into public.review_events (space_id, client_event_id, mode, highlight_id, card_id, rating, reviewed_at, grant_id, evidence)
    select space_id, gen_random_uuid(), 'recall', hl_a, card_a, 3, now(), grant_id, null from _b21$$,
  '23514',
  null,
  'B21 review_events check constraint rejects agent recall without evidence'
);

select throws_ok(
  $$insert into public.pending_agent_reviews (space_id, grant_id, client_event_id, card_id, highlight_id, proposed_rating, reviewed_at, evidence)
    select other_space_id, grant_id, gen_random_uuid(), card_a, hl_a, 3, now(),
      '{"prompt":"Q","userResponse":"A","rationale":"R","confidence":"unclear"}'::jsonb from _b21$$,
  '23503',
  null,
  'B21 pending_agent_reviews composite FK rejects cross-Space grant'
);

select throws_ok(
  $$insert into public.pending_agent_reviews (space_id, grant_id, client_event_id, card_id, highlight_id, proposed_rating, reviewed_at, evidence)
    select space_id, grant_id, gen_random_uuid(), card_a, hl_a, 3, now(),
      '{"prompt":"Q","userResponse":"A","rationale":"R","confidence":"clear"}'::jsonb from _b21$$,
  '23514',
  null,
  'B21 pending_agent_reviews check constraint rejects clear confidence'
);

select set_config('request.jwt.claim.sub', 'b2100001-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"b2100001-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;
select throws_ok($$update public.review_events set rating = 4 where space_id = (select space_id from _b21)$$, '42501', null, 'authenticated cannot UPDATE immutable review_events');
select throws_ok($$delete from public.review_events where space_id = (select space_id from _b21)$$, '42501', null, 'authenticated cannot DELETE immutable review_events');
reset role;

select set_config('request.jwt.claims', '{"sub":"b2100001-1111-4111-8111-111111111111","role":"almetia_agent","grant_id":"b2100009-1111-4111-8111-111111111111"}', true);
set local role almetia_agent;

select throws_ok($$update public.review_events set rating = 4 where space_id = (select space_id from _b21)$$, '42501', null, 'almetia_agent cannot UPDATE immutable review_events');
select throws_ok($$delete from public.review_events where space_id = (select space_id from _b21)$$, '42501', null, 'almetia_agent cannot DELETE immutable review_events');

select throws_ok(
  $$insert into public.review_events (space_id, client_event_id, mode, highlight_id, card_id, rating, reviewed_at, grant_id, evidence)
    select space_id, gen_random_uuid(), 'recall', hl_a, card_a, 3, now(), grant_id,
      '{"prompt":"Q","userResponse":"A","rationale":"Unclear","confidence":"unclear"}'::jsonb from _b21$$,
  '42501',
  null,
  'almetia_agent RLS rejects direct insert of unclear recall grade into review_events'
);

select throws_ok(
  $$insert into public.review_events (space_id, client_event_id, mode, highlight_id, reviewed_at, grant_id)
    select space_id, gen_random_uuid(), 'rediscover', hl_a, now(), grant_id from _b21$$,
  '42501',
  null,
  'almetia_agent RLS rejects rediscover events'
);

select throws_ok(
  $$insert into public.review_events (space_id, client_event_id, mode, highlight_id, surface, reviewed_at, grant_id)
    select space_id, gen_random_uuid(), 'exposure', hl_a, 'reader', now(), grant_id from _b21$$,
  '42501',
  null,
  'almetia_agent RLS rejects exposure events with non-agent surface'
);

select lives_ok(
  $$insert into public.review_events (space_id, client_event_id, mode, highlight_id, card_id, rating, reviewed_at, grant_id, evidence)
    select space_id, gen_random_uuid(), 'recall', hl_a, card_a, 3, now(), grant_id,
      '{"prompt":"What does B21 enforce?","userResponse":"Observed evidence","rationale":"Exact match","confidence":"clear"}'::jsonb from _b21$$,
  'almetia_agent inserts clear evidenced recall review_events on granted Project A'
);

select lives_ok(
  $$insert into public.review_events (space_id, client_event_id, mode, highlight_id, surface, reviewed_at, grant_id)
    select space_id, gen_random_uuid(), 'exposure', hl_a, 'agent', now(), grant_id from _b21$$,
  'almetia_agent inserts exposure event with surface = agent'
);

select lives_ok(
  $$insert into public.review_events (space_id, client_event_id, mode, highlight_id, reviewed_at, grant_id)
    select space_id, gen_random_uuid(), 'reflect', hl_a, now(), grant_id from _b21$$,
  'almetia_agent inserts reflect event on granted Project A'
);

select lives_ok(
  $$update public.recall_cards set
      due_at = now() + interval '3 days',
      stability = 3.2,
      difficulty = 4.5,
      elapsed_days = 1,
      scheduled_days = 3,
      reps = 1,
      lapses = 0,
      state = 2,
      last_review_at = now()
    where id = (select card_a from _b21)$$,
  'almetia_agent updates the 9 FSRS columns on granted recall_cards'
);

select throws_ok($$update public.recall_cards set front = 'tampered' where id = (select card_a from _b21)$$, '42501', null, 'almetia_agent cannot update recall_cards.front');
select throws_ok($$update public.recall_cards set muted = true where id = (select card_a from _b21)$$, '42501', null, 'almetia_agent cannot update recall_cards.muted');
select throws_ok($$update public.recall_cards set deleted_at = now() where id = (select card_a from _b21)$$, '42501', null, 'almetia_agent cannot update recall_cards.deleted_at');

select lives_ok(
  $$with ins as (
      insert into public.pending_agent_reviews (space_id, grant_id, client_event_id, card_id, highlight_id, proposed_rating, reviewed_at, evidence)
      select space_id, grant_id, 'b2100010-1111-4111-8111-111111111111'::uuid, card_a, hl_a, 2, now(),
        '{"prompt":"What does B21 enforce?","userResponse":"Maybe evidence","rationale":"Partial answer","confidence":"unclear"}'::jsonb
      from _b21
      returning id
    )
    select count(*) from ins$$,
  'almetia_agent inserts unclear grade into pending_agent_reviews'
);

select throws_ok($$update public.pending_agent_reviews set status = 'dismissed' where space_id = (select space_id from _b21)$$, '42501', null, 'almetia_agent cannot UPDATE pending_agent_reviews');
select throws_ok($$delete from public.pending_agent_reviews where space_id = (select space_id from _b21)$$, '42501', null, 'almetia_agent cannot DELETE pending_agent_reviews');

select is(
  (select count(*)::integer from public.pending_agent_reviews where client_event_id = 'b2100010-1111-4111-8111-111111111111'::uuid and expires_at >= created_at + interval '29 days'),
  1,
  'pending_agent_reviews defaults expires_at to 30 days after creation'
);

select throws_ok(
  $$insert into public.review_events (space_id, client_event_id, mode, highlight_id, card_id, rating, reviewed_at, grant_id, evidence)
    select space_id, 'b2100010-1111-4111-8111-111111111111'::uuid, 'recall', hl_a, card_a, 3, now(), grant_id,
      '{"prompt":"Q","userResponse":"A","rationale":"R","confidence":"clear"}'::jsonb from _b21$$,
  '23505',
  null,
  'almetia_agent cannot insert review_events reusing a client_event_id reserved in pending_agent_reviews'
);

select throws_ok(
  $$insert into public.pending_agent_reviews (space_id, grant_id, client_event_id, card_id, highlight_id, proposed_rating, reviewed_at, evidence)
    select space_id, grant_id, (select client_event_id from public.review_events where space_id = _b21.space_id and mode = 'recall' limit 1), card_a, hl_a, 2, now(),
      '{"prompt":"Q","userResponse":"A","rationale":"R","confidence":"unclear"}'::jsonb from _b21$$,
  '23505',
  null,
  'almetia_agent cannot insert pending_agent_reviews reusing a client_event_id already in review_events'
);

reset role;

select is(
  (select count(*)::integer from public.agent_grant_events where grant_id = (select grant_id from _b21) and table_name in ('review_events', 'recall_cards', 'pending_agent_reviews')),
  5,
  'audit_agent_write records all 5 B21 agent writes across review_events, recall_cards, and pending_agent_reviews'
);

select set_config('request.jwt.claims', '{"sub":"b2100001-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;
select lives_ok(
  $$with ev as (
      insert into public.review_events (space_id, client_event_id, mode, highlight_id, card_id, rating, reviewed_at, grant_id, evidence)
      select space_id, client_event_id, 'recall', highlight_id, card_id, proposed_rating, reviewed_at, grant_id, evidence
      from public.pending_agent_reviews
      where client_event_id = 'b2100010-1111-4111-8111-111111111111'::uuid
      returning id
    )
    update public.pending_agent_reviews
    set status = 'accepted', resolved_rating = proposed_rating, resolved_event_id = (select id from ev), resolved_at = now()
    where client_event_id = 'b2100010-1111-4111-8111-111111111111'::uuid$$,
  'authenticated owner resolves pending_agent_reviews into immutable review_events'
);
reset role;

update public.spaces set plan = 'trial', trial_ends_at = now() - interval '1 day' where id = (select space_id from _b21);
select set_config('request.jwt.claims', '{"sub":"b2100001-1111-4111-8111-111111111111","role":"almetia_agent","grant_id":"b2100009-1111-4111-8111-111111111111"}', true);
set local role almetia_agent;
select throws_ok(
  $$insert into public.pending_agent_reviews (space_id, grant_id, client_event_id, card_id, highlight_id, proposed_rating, reviewed_at, evidence)
    select space_id, grant_id, gen_random_uuid(), card_a, hl_a, 2, now(),
      '{"prompt":"Q","userResponse":"A","rationale":"R","confidence":"unclear"}'::jsonb from _b21$$,
  '42501',
  null,
  'lapsed Space blocks almetia_agent insert into pending_agent_reviews'
);
select throws_ok(
  $$insert into public.review_events (space_id, client_event_id, mode, highlight_id, surface, reviewed_at, grant_id)
    select space_id, gen_random_uuid(), 'exposure', hl_a, 'agent', now(), grant_id from _b21$$,
  '42501',
  null,
  'lapsed Space blocks almetia_agent insert into review_events'
);
reset role;

-- B23 RSS/Atom/OPML SQL constraints and narrowed sources_space_kind_name_uidx
create temp table _b23 (space_id uuid) on commit drop;
insert into auth.users (id, email) values ('b2300001-1111-4111-8111-111111111111', 'b23-feeds@almetia.test');
insert into _b23 select id from public.spaces where owner_id = 'b2300001-1111-4111-8111-111111111111';

select lives_ok(
  $$insert into public.sources (space_id, kind, name, external_id, cursor)
    select space_id, 'rss', 'Blog', 'https://a.example.com/feed.xml', '{}'::jsonb from _b23
    union all
    select space_id, 'rss', 'Blog', 'https://b.example.com/feed.xml', '{}'::jsonb from _b23$$,
  'two active rss sources with identical names and distinct external_id URLs succeed'
);

select throws_ok(
  $$insert into public.sources (space_id, kind, name, external_id)
    select space_id, 'rss', 'Different Title', 'https://a.example.com/feed.xml' from _b23$$,
  '23505',
  null,
  'duplicate active (space_id, rss, external_id) fails with 23505'
);

select lives_ok(
  $$insert into public.capture_uploads (space_id, provider, filename, content_type, byte_size, sha256, content_text)
    select space_id, 'opml', 'feeds.opml', 'text/xml', 13, repeat('a', 64), '<opml></opml>' from _b23$$,
  'capture_uploads accepts opml provider'
);

select throws_ok(
  $$insert into public.capture_uploads (space_id, provider, filename, content_type, byte_size, sha256, content_text)
    select space_id, 'rss', 'feed.xml', 'text/xml', 11, repeat('b', 64), '<rss></rss>' from _b23$$,
  '23514',
  null,
  'capture_uploads rejects rss provider'
);

select lives_ok(
  $$insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
    select space_id, 'rss', 'b23-rss-1', repeat('c', 64), '{"feedUrl":"https://a.example.com/feed.xml"}'::jsonb from _b23
    union all
    select space_id, 'opml', 'b23-opml-1', repeat('d', 64), '{"uploadId":"test"}'::jsonb from _b23$$,
  'capture_events accepts rss and opml providers'
);

-- B24 projects.email_alias constraints and partial unique index
create temp table _b24 (space_a uuid, space_b uuid) on commit drop;
insert into auth.users (id, email) values
  ('b2400001-1111-4111-8111-111111111111', 'b24-a@almetia.test'),
  ('b2400002-1111-4111-8111-111111111111', 'b24-b@almetia.test');
insert into _b24
select
  (select id from public.spaces where owner_id = 'b2400001-1111-4111-8111-111111111111'),
  (select id from public.spaces where owner_id = 'b2400002-1111-4111-8111-111111111111');

select lives_ok(
  $$insert into public.projects (space_id, name, email_alias)
    select space_a, 'AI Research', 'ai-research' from _b24$$,
  'projects accepts valid lowercase email_alias slug'
);

select throws_ok(
  $$insert into public.projects (space_id, name, email_alias)
    select space_a, 'Bad Alias Project', 'Bad Alias!' from _b24$$,
  '23514',
  null,
  'projects rejects invalid email_alias with 23514'
);

select throws_ok(
  $$insert into public.projects (space_id, name, email_alias)
    select space_a, 'Duplicate Alias Project', 'ai-research' from _b24$$,
  '23505',
  null,
  'projects rejects duplicate active email_alias in the same Space with 23505'
);

select lives_ok(
  $$update public.projects set deleted_at = now()
    where space_id = (select space_a from _b24) and email_alias = 'ai-research';
    insert into public.projects (space_id, name, email_alias)
    select space_a, 'AI Research Reborn', 'ai-research' from _b24$$,
  'soft-deleted Project email_alias stays reusable in the same Space'
);

select lives_ok(
  $$insert into public.projects (space_id, name, email_alias)
    select space_b, 'Other Space AI', 'ai-research' from _b24$$,
  'distinct Spaces can share the same active email_alias'
);

-- B25 [criterion:B25-SQL-1]: private.telegram_links, private.telegram_link_tokens, 42501 denials, and telegram Source/Capture checks
select ok(
  not has_table_privilege('authenticated', 'private.telegram_links', 'SELECT')
  and not has_table_privilege('anon', 'private.telegram_links', 'SELECT')
  and not has_table_privilege('almetia_agent', 'private.telegram_links', 'SELECT')
  and not has_table_privilege('authenticated', 'private.telegram_link_tokens', 'SELECT')
  and not has_table_privilege('anon', 'private.telegram_link_tokens', 'SELECT')
  and not has_table_privilege('almetia_agent', 'private.telegram_link_tokens', 'SELECT'),
  'private.telegram_links and private.telegram_link_tokens grant zero privileges to authenticated, anon, and almetia_agent'
);

create temp table _b25 (space_a uuid, space_b uuid) on commit drop;
insert into auth.users (id, email) values
  ('b2500001-1111-4111-8111-111111111111', 'b25-a@almetia.test'),
  ('b2500002-1111-4111-8111-111111111111', 'b25-b@almetia.test');
insert into _b25
select
  (select id from public.spaces where owner_id = 'b2500001-1111-4111-8111-111111111111'),
  (select id from public.spaces where owner_id = 'b2500002-1111-4111-8111-111111111111');

select set_config('request.jwt.claim.sub', 'b2500001-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"b2500001-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;
select throws_ok($$select * from private.telegram_links$$, '42501', null, 'authenticated cannot read private.telegram_links');
select throws_ok($$select * from private.telegram_link_tokens$$, '42501', null, 'authenticated cannot read private.telegram_link_tokens');
reset role;

set local role almetia_agent;
select throws_ok($$select * from private.telegram_links$$, '42501', null, 'almetia_agent cannot read private.telegram_links');
select throws_ok($$select * from private.telegram_link_tokens$$, '42501', null, 'almetia_agent cannot read private.telegram_link_tokens');
reset role;

set local role anon;
select throws_ok($$select * from private.telegram_links$$, '42501', null, 'anon cannot read private.telegram_links');
select throws_ok($$select * from private.telegram_link_tokens$$, '42501', null, 'anon cannot read private.telegram_link_tokens');
reset role;

select throws_ok(
  $$insert into private.telegram_links (space_id, telegram_chat_id)
    select space_a, -1001234567890::bigint from _b25$$,
  '23514',
  null,
  'private.telegram_links rejects negative group chat IDs with 23514'
);

select lives_ok(
  $$insert into private.telegram_links (space_id, telegram_chat_id, telegram_username, telegram_first_name)
    select space_a, 777000111222::bigint, 'alice_tg', 'Alice' from _b25$$,
  'private.telegram_links accepts positive 64-bit telegram_chat_id'
);

select throws_ok(
  $$insert into private.telegram_links (space_id, telegram_chat_id)
    select space_b, 777000111222::bigint from _b25$$,
  '23505',
  null,
  'private.telegram_links blocks binding the same telegram_chat_id to another Space with 23505'
);

select throws_ok(
  $$insert into private.telegram_links (space_id, telegram_chat_id)
    select space_a, 777000111999::bigint from _b25$$,
  '23505',
  null,
  'private.telegram_links allows at most one Telegram link per Space with 23505'
);

select throws_ok(
  $$insert into private.telegram_link_tokens (space_id, token_hash, expires_at)
    select space_a, 'not-a-sha256-hex', now() + interval '10 minutes' from _b25$$,
  '23514',
  null,
  'private.telegram_link_tokens rejects non-hex token_hash with 23514'
);

select throws_ok(
  $$insert into private.telegram_link_tokens (space_id, token_hash, expires_at)
    select space_a, repeat('a', 64), now() + interval '30 minutes' from _b25$$,
  '23514',
  null,
  'private.telegram_link_tokens rejects TTL above 15 minutes with 23514'
);

select lives_ok(
  $$insert into private.telegram_link_tokens (space_id, token_hash, expires_at)
    select space_a, repeat('b', 64), now() + interval '10 minutes' from _b25$$,
  'private.telegram_link_tokens accepts valid SHA-256 token_hash with 10-minute TTL'
);

select lives_ok(
  $$insert into public.sources (space_id, kind, name)
    select space_a, 'telegram', 'Telegram Bot' from _b25;
    insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
    select space_a, 'telegram', 'tg-update-1', repeat('c', 64), '{"kind":"telegram"}'::jsonb from _b25$$,
  'public.sources and public.capture_events accept telegram kind and provider'
);

-- B27 [criterion:B27-SQL-1]: public.digest_deliveries RLS, constraints, almetia_agent denial, and lapsed write restriction
create temp table _b27 as
select
  'b2700001-1111-4111-8111-111111111111'::uuid as user_a,
  'b2700002-2222-4222-8222-222222222222'::uuid as user_b,
  null::uuid as space_a,
  null::uuid as space_b;

insert into auth.users (id, email) values
  ('b2700001-1111-4111-8111-111111111111', 'b27-a@almetia.test'),
  ('b2700002-2222-4222-8222-222222222222', 'b27-b@almetia.test');

update _b27 set
  space_a = (select id from public.spaces where owner_id = 'b2700001-1111-4111-8111-111111111111'),
  space_b = (select id from public.spaces where owner_id = 'b2700002-2222-4222-8222-222222222222');

grant select on _b27 to authenticated, anon, almetia_agent;

set local role almetia_agent;
select throws_ok(
  $$select * from public.digest_deliveries$$,
  '42501',
  null,
  'almetia_agent cannot read public.digest_deliveries'
);
reset role;

set local role anon;
select throws_ok(
  $$select * from public.digest_deliveries$$,
  '42501',
  null,
  'anon cannot read public.digest_deliveries'
);
reset role;

select set_config('request.jwt.claim.sub', 'b2700001-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"b2700001-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select lives_ok(
  $$insert into public.digest_deliveries (space_id, digest_date, channel, status, item_count)
    select space_a, '2026-12-03', 'email', 'sending', 5 from _b27;
    update public.digest_deliveries
      set status = 'sent', sent_at = now(), provider_message_id = 're_b27_1'
      where space_id = (select space_a from _b27) and digest_date = '2026-12-03' and channel = 'email'$$,
  'authenticated owner inserts sending digest_deliveries slot and updates to sent'
);

select throws_ok(
  $$insert into public.digest_deliveries (space_id, digest_date, channel, status)
    select space_a, '2026-12-03', 'email', 'sending' from _b27$$,
  '23505',
  null,
  'duplicate (space_id, digest_date, channel) in public.digest_deliveries fails with 23505'
);

select throws_ok(
  $$insert into public.digest_deliveries (space_id, digest_date, channel, status)
    select space_a, '2026-13-40', 'telegram', 'sending' from _b27$$,
  '23514',
  null,
  'invalid digest_date fails ISO regex check with 23514'
);

select throws_ok(
  $$insert into public.digest_deliveries (space_id, digest_date, channel, status)
    select space_a, '2026-12-04', 'sms', 'sending' from _b27$$,
  '23514',
  null,
  'unsupported digest channel fails with 23514'
);

select throws_ok(
  $$insert into public.digest_deliveries (space_id, digest_date, channel, status, sent_at)
    select space_a, '2026-12-04', 'telegram', 'sent', null from _b27$$,
  '23514',
  null,
  'sent status with null sent_at fails with 23514'
);

reset role;

select set_config('request.jwt.claim.sub', 'b2700002-2222-4222-8222-222222222222', true);
select set_config('request.jwt.claims', '{"sub":"b2700002-2222-4222-8222-222222222222","role":"authenticated"}', true);
set local role authenticated;

select is(
  (select count(*)::integer from public.digest_deliveries where space_id = (select space_a from _b27)),
  0,
  'cross-tenant Space B sees 0 digest_deliveries rows belonging to Space A'
);

select throws_ok(
  $$insert into public.digest_deliveries (space_id, digest_date, channel, status)
    select space_a, '2026-12-05', 'email', 'sending' from _b27$$,
  '42501',
  null,
  'cross-tenant Space B cannot insert digest_deliveries into Space A'
);

reset role;

update public.spaces set plan = 'lapsed' where id = (select space_a from _b27);

select set_config('request.jwt.claim.sub', 'b2700001-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"b2700001-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select throws_ok(
  $$insert into public.digest_deliveries (space_id, digest_date, channel, status)
    select space_a, '2026-12-06', 'email', 'sending' from _b27$$,
  '42501',
  null,
  'lapsed Space owner cannot insert public.digest_deliveries under restrictive entitlement policy'
);

reset role;

-- B30 [criterion:B30-SQL-1]: google_play_books, pocket, and instapaper source kinds and capture providers
create temp table _b30 (space_id uuid) on commit drop;
insert into auth.users (id, email) values ('b3000001-1111-4111-8111-111111111111', 'b30-adapters@almetia.test');
insert into _b30 select id from public.spaces where owner_id = 'b3000001-1111-4111-8111-111111111111';

select lives_ok(
  $$insert into public.sources (space_id, kind, name)
    select space_id, 'google_play_books', 'Google Play Books' from _b30
    union all
    select space_id, 'pocket', 'Pocket' from _b30
    union all
    select space_id, 'instapaper', 'Instapaper' from _b30$$,
  'sources accepts google_play_books, pocket, and instapaper kinds'
);

select lives_ok(
  $$insert into public.capture_uploads (space_id, provider, filename, content_type, byte_size, sha256, content_text)
    select space_id, 'google_play_books', 'notes.md', 'text/markdown', 5, repeat('1', 64), 'notes' from _b30
    union all
    select space_id, 'pocket', 'ril_export.html', 'text/html', 6, repeat('2', 64), 'pocket' from _b30
    union all
    select space_id, 'instapaper', 'instapaper.csv', 'text/csv', 10, repeat('3', 64), 'instapaper' from _b30$$,
  'capture_uploads accepts google_play_books, pocket, and instapaper providers'
);

select lives_ok(
  $$insert into public.capture_events (space_id, provider, idempotency_key, payload_digest, payload)
    select space_id, 'google_play_books', 'b30-gpb-1', repeat('4', 64), '{"kind":"google_play_books"}'::jsonb from _b30
    union all
    select space_id, 'pocket', 'b30-pocket-1', repeat('5', 64), '{"kind":"pocket"}'::jsonb from _b30
    union all
    select space_id, 'instapaper', 'b30-insta-1', repeat('6', 64), '{"kind":"instapaper"}'::jsonb from _b30$$,
  'capture_events accepts google_play_books, pocket, and instapaper providers'
);

-- B31 [criterion:B31-SQL-1]: public.project_routing_dismissals composite FKs, constraints, RLS, lapsed write block, and almetia_agent subject-plus-project isolation
create temp table _b31 (
  space_a uuid,
  space_b uuid,
  proj_granted_1 uuid,
  proj_granted_2 uuid,
  proj_ungranted uuid,
  proj_b uuid,
  doc_granted uuid,
  doc_inbox uuid,
  doc_b uuid,
  hl_granted uuid,
  hl_discarded_parent uuid,
  hl_inbox uuid,
  hl_b uuid,
  grant_id uuid
) on commit drop;

do $seed_b31$
declare
  u_a uuid := 'b3100001-1111-4111-8111-111111111111';
  u_b uuid := 'b3100002-1111-4111-8111-111111111111';
  s_a uuid;
  s_b uuid;
  p_g1 uuid;
  p_g2 uuid;
  p_u uuid;
  p_b uuid;
  d_g uuid;
  d_disc uuid;
  d_i uuid;
  d_b uuid;
  h_g uuid;
  h_disc uuid;
  h_i uuid;
  h_b uuid;
  tok_id uuid;
  g_id uuid;
begin
  insert into auth.users (id, email) values
    (u_a, 'b31-owner-a@almetia.test'),
    (u_b, 'b31-owner-b@almetia.test');
  select id into s_a from public.spaces where owner_id = u_a;
  select id into s_b from public.spaces where owner_id = u_b;

  insert into public.projects (space_id, name) values (s_a, 'B31 Granted One') returning id into p_g1;
  insert into public.projects (space_id, name) values (s_a, 'B31 Granted Two') returning id into p_g2;
  insert into public.projects (space_id, name) values (s_a, 'B31 Private') returning id into p_u;
  insert into public.projects (space_id, name) values (s_b, 'B31 Space B') returning id into p_b;

  insert into public.documents (space_id, kind, title, reading_status, brain_status)
    values (s_a, 'web', 'Granted Doc', 'archived', 'evergreen') returning id into d_g;
  insert into public.documents (space_id, kind, title, reading_status, brain_status)
    values (s_a, 'web', 'Discarded Parent Doc', 'discarded', 'none') returning id into d_disc;
  insert into public.documents (space_id, kind, title, reading_status, brain_status)
    values (s_a, 'web', 'Unassigned Inbox Doc', 'inbox', 'none') returning id into d_i;
  insert into public.documents (space_id, kind, title, reading_status, brain_status)
    values (s_b, 'web', 'Space B Doc', 'inbox', 'none') returning id into d_b;

  insert into public.highlights (space_id, document_id, text, provenance, content_hash)
    values (s_a, null, 'Granted Standalone Highlight', 'unverified', 'b31-hl-granted') returning id into h_g;
  insert into public.highlights (space_id, document_id, text, content_hash)
    values (s_a, d_disc, 'Highlight on Discarded Doc', 'b31-hl-disc-parent') returning id into h_disc;
  insert into public.highlights (space_id, document_id, text, provenance, content_hash)
    values (s_a, null, 'Unassigned Standalone Highlight', 'unverified', 'b31-hl-inbox') returning id into h_i;
  insert into public.highlights (space_id, document_id, text, provenance, content_hash)
    values (s_b, null, 'Space B Highlight', 'unverified', 'b31-hl-b') returning id into h_b;

  insert into public.project_items (space_id, project_id, document_id) values (s_a, p_g1, d_g);
  insert into public.project_items (space_id, project_id, highlight_id) values (s_a, p_g1, h_g), (s_a, p_g1, h_disc);

  insert into private.api_tokens (space_id, name, token_hash, scopes)
    values (s_a, 'b31-agent-tok', encode(sha256('b31-agent-secret'::bytea), 'hex'), array['projects:read', 'documents:read', 'highlights:read'])
    returning id into tok_id;
  insert into public.agent_grants (space_id, label, api_token_id, operations, expires_at)
    values (s_a, 'B31 Agent Grant', tok_id, array['projects:read', 'documents:read', 'highlights:read'], now() + interval '7 days')
    returning id into g_id;
  insert into public.agent_grant_projects (space_id, grant_id, project_id)
    values (s_a, g_id, p_g1), (s_a, g_id, p_g2);

  insert into _b31 values (s_a, s_b, p_g1, p_g2, p_u, p_b, d_g, d_i, d_b, h_g, h_disc, h_i, h_b, g_id);
end $seed_b31$;

grant select on table _b31 to authenticated, almetia_agent, anon;

select set_config('request.jwt.claim.sub', 'b3100001-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"b3100001-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select lives_ok(
  $$insert into public.project_routing_dismissals (space_id, project_id, document_id, highlight_id)
    select space_a, proj_granted_2, doc_granted, null::uuid from _b31
    union all
    select space_a, proj_granted_2, doc_inbox, null::uuid from _b31
    union all
    select space_a, proj_ungranted, doc_granted, null::uuid from _b31
    union all
    select space_a, proj_granted_2, null::uuid, hl_granted from _b31
    union all
    select space_a, proj_granted_2, null::uuid, hl_inbox from _b31$$,
  'authenticated owner inserts document and highlight routing dismissals'
);

select throws_ok(
  $$insert into public.project_routing_dismissals (space_id, project_id, document_id)
    select space_a, proj_granted_2, doc_granted from _b31$$,
  '23505',
  null,
  'duplicate (space_id, document_id, project_id) dismissal fails with 23505'
);

select throws_ok(
  $$insert into public.project_routing_dismissals (space_id, project_id, highlight_id)
    select space_a, proj_granted_2, hl_granted from _b31$$,
  '23505',
  null,
  'duplicate (space_id, highlight_id, project_id) dismissal fails with 23505'
);

select throws_ok(
  $$insert into public.project_routing_dismissals (space_id, project_id, document_id, highlight_id)
    select space_a, proj_granted_1, null, null from _b31$$,
  '23514',
  null,
  'dismissal with neither document_id nor highlight_id fails num_nonnulls check with 23514'
);

select throws_ok(
  $$insert into public.project_routing_dismissals (space_id, project_id, document_id, highlight_id)
    select space_a, proj_granted_1, doc_granted, hl_granted from _b31$$,
  '23514',
  null,
  'dismissal with both document_id and highlight_id fails num_nonnulls check with 23514'
);

reset role;

select throws_ok(
  $$insert into public.project_routing_dismissals (space_id, project_id, document_id)
    select space_a, proj_b, doc_granted from _b31$$,
  '23503',
  null,
  'cross-Space project_id on project_routing_dismissals fails composite FK with 23503'
);

select throws_ok(
  $$insert into public.project_routing_dismissals (space_id, project_id, document_id)
    select space_a, proj_granted_1, doc_b from _b31$$,
  '23503',
  null,
  'cross-Space document_id on project_routing_dismissals fails composite FK with 23503'
);

select throws_ok(
  $$insert into public.project_routing_dismissals (space_id, project_id, highlight_id)
    select space_a, proj_granted_1, hl_b from _b31$$,
  '23503',
  null,
  'cross-Space highlight_id on project_routing_dismissals fails composite FK with 23503'
);

select set_config('request.jwt.claim.sub', 'b3100002-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"b3100002-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select is(
  (select count(*)::integer from public.project_routing_dismissals where space_id = (select space_a from _b31)),
  0,
  'cross-tenant Space B sees 0 project_routing_dismissals belonging to Space A'
);

select throws_ok(
  $$insert into public.project_routing_dismissals (space_id, project_id, document_id)
    select space_a, proj_granted_1, doc_granted from _b31$$,
  '42501',
  null,
  'cross-tenant Space B cannot insert project_routing_dismissals into Space A'
);

reset role;
set local role anon;

select throws_ok(
  $$select * from public.project_routing_dismissals$$,
  '42501',
  null,
  'anon cannot read public.project_routing_dismissals'
);

reset role;
select set_config('request.jwt.claim.sub', 'b3100001-1111-4111-8111-111111111111', true);
select set_config(
  'request.jwt.claims',
  jsonb_build_object(
    'sub', 'b3100001-1111-4111-8111-111111111111',
    'role', 'almetia_agent',
    'grant_id', grant_id
  )::text,
  true
) from _b31;
set local role almetia_agent;

select is(
  (select count(*)::integer from public.project_routing_dismissals where space_id = (select space_a from _b31)),
  2,
  'almetia_agent sees only dismissals whose project_id AND subject are granted (hides unassigned Inbox and ungranted Project rows)'
);

select throws_ok(
  $$insert into public.project_routing_dismissals (space_id, project_id, document_id)
    select space_a, proj_granted_1, doc_granted from _b31$$,
  '42501',
  null,
  'almetia_agent cannot write public.project_routing_dismissals'
);

select is(
  (select private.highlight_routing_eligible(hl_granted) from _b31),
  true,
  'private.highlight_routing_eligible allows granted active highlight for almetia_agent'
);

select is(
  (select private.highlight_routing_eligible(hl_discarded_parent) from _b31),
  false,
  'private.highlight_routing_eligible rejects granted highlight whose parent document is discarded'
);

reset role;
update public.spaces set plan = 'lapsed' where id = (select space_a from _b31);
select set_config('request.jwt.claim.sub', 'b3100001-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"b3100001-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select throws_ok(
  $$select private.highlight_routing_eligible(hl_granted) from _b31$$,
  '42501',
  null,
  'authenticated role cannot execute private.highlight_routing_eligible'
);

select throws_ok(
  $$insert into public.project_routing_dismissals (space_id, project_id, document_id)
    select space_a, proj_granted_1, doc_inbox from _b31$$,
  '42501',
  null,
  'lapsed Space owner cannot insert public.project_routing_dismissals under restrictive entitlement policy'
);

reset role;

-- [control:b06-media-rls] [criterion:B06-SQL-1] [criterion:B06-LINK-1] [criterion:B06-LINK-2] [criterion:B06-RLS-1] [criterion:B06-RLS-2] [criterion:B06-PURGE-1] [criterion:B06-PURGE-2] [criterion:B06-PURGE-3]
select ok(
  exists (
    select 1
    from storage.buckets
    where id = 'document-media'
      and name = 'document-media'
      and public = false
      and file_size_limit = 10485760
      and allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']
  ),
  'document-media storage container is private with 10 MiB cap and exact 5 image MIME types'
);

select ok(
  not has_table_privilege('public', 'private.document_media_purge_queue', 'SELECT')
  and not has_table_privilege('anon', 'private.document_media_purge_queue', 'SELECT')
  and not has_table_privilege('authenticated', 'private.document_media_purge_queue', 'SELECT')
  and not has_table_privilege('authenticated', 'private.document_media_purge_queue', 'INSERT')
  and not has_table_privilege('almetia_agent', 'private.document_media_purge_queue', 'SELECT'),
  'private.document_media_purge_queue grants zero privileges to public, anon, authenticated, and almetia_agent'
);

select ok(
  not has_function_privilege('authenticated', 'private.expire_stale_document_media(integer, timestamptz)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'private.claim_media_purge_batch(integer, integer, timestamptz)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'private.complete_media_purge(uuid, uuid, timestamptz)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'private.fail_media_purge(uuid, uuid, text, integer, timestamptz)', 'EXECUTE')
  and not has_function_privilege('almetia_agent', 'private.claim_media_purge_batch(integer, integer, timestamptz)', 'EXECUTE'),
  'private media expiry and purge helper functions grant zero EXECUTE privileges to authenticated and almetia_agent'
);

create temp table _b06 (
  user_a uuid,
  space_a uuid,
  user_b uuid,
  space_b uuid,
  user_c uuid,
  space_c uuid,
  proj_granted uuid,
  doc_granted uuid,
  doc_shared uuid,
  doc_inbox uuid,
  doc_b uuid,
  snap_granted uuid,
  snap_shared uuid,
  media_shared uuid,
  media_unattached uuid,
  media_pending uuid,
  media_inbox uuid,
  media_b uuid,
  media_snap_only uuid,
  media_c_pending uuid,
  grant_source_read uuid,
  grant_docs_only uuid
);

do $seed_b06$
declare
  u_a uuid := 'b0600001-1111-4111-8111-111111111111';
  u_b uuid := 'b0600002-1111-4111-8111-111111111111';
  u_c uuid := 'b0600003-1111-4111-8111-111111111111';
  s_a uuid;
  s_b uuid;
  s_c uuid;
  p_granted uuid;
  d_granted uuid;
  d_shared uuid;
  d_inbox uuid;
  d_b uuid;
  sn_granted uuid;
  sn_shared uuid;
  m_shared uuid := gen_random_uuid();
  m_unattached uuid := gen_random_uuid();
  m_pending uuid := gen_random_uuid();
  m_inbox uuid := gen_random_uuid();
  m_b uuid := gen_random_uuid();
  m_snap_only uuid := gen_random_uuid();
  m_c_pending uuid := gen_random_uuid();
  tok_sr uuid;
  tok_do uuid;
  g_sr uuid;
  g_do uuid;
begin
  insert into auth.users (id, email) values
    (u_a, 'b06-a@almetia.test'),
    (u_b, 'b06-b@almetia.test'),
    (u_c, 'b06-c@almetia.test');

  select id into s_a from public.spaces where owner_id = u_a;
  select id into s_b from public.spaces where owner_id = u_b;
  select id into s_c from public.spaces where owner_id = u_c;

  insert into public.projects (space_id, name) values (s_a, 'B06 Granted Project') returning id into p_granted;
  insert into public.documents (space_id, kind, title) values (s_a, 'web', 'B06 Granted Doc') returning id into d_granted;
  insert into public.documents (space_id, kind, title) values (s_a, 'web', 'B06 Shared Doc') returning id into d_shared;
  insert into public.documents (space_id, kind, title) values (s_a, 'web', 'B06 Inbox Doc') returning id into d_inbox;
  insert into public.documents (space_id, kind, title) values (s_b, 'web', 'B06 Space B Doc') returning id into d_b;

  insert into public.project_items (space_id, project_id, document_id) values (s_a, p_granted, d_granted);

  insert into public.document_snapshots (space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash)
    values (s_a, d_granted, '# Granted', '<p>Granted</p>', 'defuddle', 'b06-snap-granted')
    returning id into sn_granted;
  insert into public.document_snapshots (space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash)
    values (s_a, d_shared, '# Shared', '<p>Shared</p>', 'defuddle', 'b06-snap-shared')
    returning id into sn_shared;

  insert into public.document_media (
    id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status, expires_at
  ) values
    (m_shared, s_a, s_a::text || '/' || m_shared::text, repeat('1', 64), 'image/png', 2048, 120, 80, 'upload', 'ready', now() + interval '24 hours'),
    (m_unattached, s_a, s_a::text || '/' || m_unattached::text, repeat('2', 64), 'image/webp', 1500, 100, 100, 'clip', 'ready', now() + interval '24 hours'),
    (m_pending, s_a, s_a::text || '/' || m_pending::text, null, 'image/jpeg', 4096, null, null, 'upload', 'pending', now() + interval '15 minutes'),
    (m_inbox, s_a, s_a::text || '/' || m_inbox::text, repeat('3', 64), 'image/gif', 1024, 50, 50, 'rehost', 'ready', now() + interval '24 hours'),
    (m_snap_only, s_a, s_a::text || '/' || m_snap_only::text, repeat('4', 64), 'image/avif', 2048, 200, 150, 'share', 'ready', now() + interval '24 hours'),
    (m_b, s_b, s_b::text || '/' || m_b::text, repeat('1', 64), 'image/png', 2048, 120, 80, 'upload', 'ready', now() + interval '24 hours'),
    (m_c_pending, s_c, s_c::text || '/' || m_c_pending::text, null, 'image/png', 512, null, null, 'upload', 'pending', now() + interval '15 minutes');

  insert into public.document_media_links (space_id, media_id, document_id, snapshot_id) values
    (s_a, m_shared, d_granted, sn_granted),
    (s_a, m_shared, d_shared, sn_shared),
    (s_a, m_inbox, d_inbox, null),
    (s_a, m_snap_only, d_shared, sn_shared),
    (s_b, m_b, d_b, null);

  insert into storage.objects (bucket_id, name, owner, metadata) values
    ('document-media', s_a::text || '/' || m_shared::text, u_a, '{"mimetype":"image/png"}'::jsonb),
    ('document-media', s_b::text || '/' || m_b::text, u_b, '{"mimetype":"image/png"}'::jsonb),
    ('document-media', 'not-a-uuid/malformed.png', null, '{"mimetype":"image/png"}'::jsonb);

  insert into private.api_tokens (space_id, name, token_hash, scopes)
    values (s_a, 'B06 source:read token', repeat('a', 64), array['space:read'])
    returning id into tok_sr;
  insert into private.api_tokens (space_id, name, token_hash, scopes)
    values (s_a, 'B06 docs-only token', repeat('b', 64), array['space:read'])
    returning id into tok_do;

  insert into public.agent_grants (space_id, label, api_token_id, operations, expires_at)
    values (s_a, 'B06 source:read grant', tok_sr, array['projects:read', 'documents:read', 'source:read'], now() + interval '1 day')
    returning id into g_sr;
  insert into public.agent_grants (space_id, label, api_token_id, operations, expires_at)
    values (s_a, 'B06 docs-only grant', tok_do, array['projects:read', 'documents:read'], now() + interval '1 day')
    returning id into g_do;

  insert into public.agent_grant_projects (space_id, grant_id, project_id) values
    (s_a, g_sr, p_granted),
    (s_a, g_do, p_granted);

  insert into _b06 values (
    u_a, s_a, u_b, s_b, u_c, s_c,
    p_granted, d_granted, d_shared, d_inbox, d_b,
    sn_granted, sn_shared,
    m_shared, m_unattached, m_pending, m_inbox, m_b, m_snap_only, m_c_pending,
    g_sr, g_do
  );
end $seed_b06$;

grant select on table _b06 to authenticated, almetia_agent;

select is(
  (select expires_at is null from public.document_media where id = (select media_shared from _b06)),
  true,
  'linking an unattached ready document_media row clears expires_at automatically'
);

select is(
  (select count(*)::integer from public.document_media where content_hash = repeat('1', 64) and deleted_at is null),
  2,
  'identical content_hash stays independent across two Spaces'
);

select throws_ok(
  $$insert into public.document_media (id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status)
    select gen_random_uuid(), space_a, 'wrong/prefix', repeat('9', 64), 'image/png', 100, 10, 10, 'upload', 'ready' from _b06$$,
  '23514',
  null,
  'document_media rejects storage_key not equal to space_id/id'
);

select throws_ok(
  $$insert into public.document_media (id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status)
    select '00000000-0000-4000-8000-000000000001'::uuid, space_a, space_a::text || '/00000000-0000-4000-8000-000000000001',
           repeat('8', 64), 'image/svg+xml', 100, 10, 10, 'upload', 'ready' from _b06$$,
  '23514',
  null,
  'document_media rejects image/svg+xml MIME type'
);

select throws_ok(
  $$insert into public.document_media (id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status)
    select '00000000-0000-4000-8000-000000000002'::uuid, space_a, space_a::text || '/00000000-0000-4000-8000-000000000002',
           repeat('7', 64), 'image/png', 100, 1, 1, 'upload', 'ready' from _b06$$,
  '23514',
  null,
  'document_media rejects 1x1 tracking pixel dimensions'
);

select throws_ok(
  $$insert into public.document_media (id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status)
    select '00000000-0000-4000-8000-000000000003'::uuid, space_a, space_a::text || '/00000000-0000-4000-8000-000000000003',
           repeat('6', 64), 'image/png', 10485761, 10, 10, 'upload', 'ready' from _b06$$,
  '23514',
  null,
  'document_media rejects byte_size above 10 MiB cap'
);

select throws_ok(
  $$insert into public.document_media (id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status)
    select '00000000-0000-4000-8000-000000000004'::uuid, space_a, space_a::text || '/00000000-0000-4000-8000-000000000004',
           null, 'image/png', 100, 10, 10, 'upload', 'ready' from _b06$$,
  '23514',
  null,
  'document_media rejects ready row with null content_hash'
);

select throws_ok(
  $$insert into public.document_media (id, space_id, storage_key, mime_type, byte_size, origin, status, expires_at)
    select '00000000-0000-4000-8000-000000000005'::uuid, space_a, space_a::text || '/00000000-0000-4000-8000-000000000005',
           'image/png', 100, 'upload', 'pending', null from _b06$$,
  '23514',
  null,
  'document_media rejects pending row with null expires_at'
);

select throws_ok(
  $$insert into public.document_media (id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status)
    select '00000000-0000-4000-8000-000000000006'::uuid, space_a, space_a::text || '/00000000-0000-4000-8000-000000000006',
           repeat('1', 64), 'image/png', 2048, 120, 80, 'upload', 'ready' from _b06$$,
  '23505',
  null,
  'document_media enforces unique live (space_id, content_hash) within one Space'
);

select throws_ok(
  $$insert into public.document_media_links (space_id, media_id, document_id, snapshot_id)
    select space_a, media_shared, doc_granted, snap_shared from _b06$$,
  '23503',
  null,
  'document_media_links rejects snapshot_id belonging to a different Document in the same Space'
);

select throws_ok(
  $$insert into public.document_media_links (space_id, media_id, document_id)
    select space_a, media_b, doc_granted from _b06$$,
  '23503',
  null,
  'document_media_links rejects cross-Space media_id via composite FK'
);

select throws_ok(
  $$insert into public.document_media_links (space_id, media_id, document_id)
    select space_a, media_pending, doc_granted from _b06$$,
  'P0002',
  null,
  'document_media_links rejects linking a pending document_media row'
);

select set_config('request.jwt.claim.sub', 'b0600001-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"b0600001-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select is(
  (select count(*)::integer from storage.objects where bucket_id = 'document-media'),
  1,
  'storage.objects RLS returns only Space A objects and does not throw on malformed non-UUID prefixes'
);

select throws_ok(
  $$insert into storage.objects (bucket_id, name) select 'document-media', space_a::text || '/direct.png' from _b06$$,
  '42501',
  null,
  'authenticated cannot insert directly into storage.objects for document-media'
);

select is(
  (select count(*)::integer from public.document_media),
  5,
  'Space A owner sees all 5 own document_media rows and 0 from other Spaces'
);

select throws_ok(
  $$insert into public.document_media (id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status)
    select '00000000-0000-4000-8000-000000000099'::uuid, space_a, space_a::text || '/00000000-0000-4000-8000-000000000099',
           repeat('9', 64), 'image/png', 256, 64, 64, 'upload', 'ready' from _b06$$,
  '42501',
  null,
  'authenticated role cannot directly insert forged ready rows into public.document_media'
);

select throws_ok(
  $$update public.document_media
       set status = 'ready', content_hash = repeat('8', 64), width = 32, height = 32, expires_at = null
     where id = (select media_pending from _b06)$$,
  '42501',
  null,
  'authenticated role cannot directly mutate pending document_media rows to ready'
);

reset role;
select set_config('request.jwt.claim.sub', 'b0600002-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"b0600002-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select is(
  (select count(*)::integer from public.document_media where space_id = (select space_a from _b06)),
  0,
  'Space B sees 0 public.document_media rows belonging to Space A'
);

select is(
  (select count(*)::integer from public.document_media_links where space_id = (select space_a from _b06)),
  0,
  'Space B sees 0 public.document_media_links rows belonging to Space A'
);

select throws_ok(
  $$insert into public.document_media_links (space_id, media_id, document_id)
    select space_a, media_shared, doc_granted from _b06$$,
  '42501',
  null,
  'Space B cannot insert into Space A public.document_media_links'
);

reset role;
set local role anon;

select throws_ok(
  $$select * from public.document_media$$,
  '42501',
  null,
  'anon cannot read public.document_media'
);

select throws_ok(
  $$select * from public.document_media_links$$,
  '42501',
  null,
  'anon cannot read public.document_media_links'
);

select is(
  (select count(*)::integer from storage.objects where bucket_id = 'document-media'),
  0,
  'anon sees 0 rows in storage.objects for document-media'
);

reset role;
select set_config('request.jwt.claim.sub', 'b0600001-1111-4111-8111-111111111111', true);
select set_config(
  'request.jwt.claims',
  jsonb_build_object(
    'sub', 'b0600001-1111-4111-8111-111111111111',
    'role', 'almetia_agent',
    'grant_id', grant_docs_only
  )::text,
  true
) from _b06;
set local role almetia_agent;

select is(
  (select count(*)::integer from public.document_media),
  0,
  'almetia_agent with documents:read but without source:read sees 0 public.document_media rows'
);

select is(
  (select count(*)::integer from public.document_media_links),
  0,
  'almetia_agent with documents:read but without source:read sees 0 public.document_media_links rows'
);

reset role;
select set_config('request.jwt.claim.sub', 'b0600001-1111-4111-8111-111111111111', true);
select set_config(
  'request.jwt.claims',
  jsonb_build_object(
    'sub', 'b0600001-1111-4111-8111-111111111111',
    'role', 'almetia_agent',
    'grant_id', grant_source_read
  )::text,
  true
) from _b06;
set local role almetia_agent;

select is(
  (select array_agg(id) from public.document_media),
  array[(select media_shared from _b06)],
  'almetia_agent with source:read sees only ready media linked to granted Documents (hides unattached, pending, and inbox media)'
);

select is(
  (select count(*)::integer from public.document_media_links),
  1,
  'almetia_agent with source:read sees only links on granted Documents'
);

select throws_ok(
  $$select * from storage.objects$$,
  '42501',
  null,
  'almetia_agent cannot query storage.objects directly'
);

select throws_ok(
  $$delete from public.document_media$$,
  '42501',
  null,
  'almetia_agent cannot delete public.document_media'
);

reset role;

update public.documents set deleted_at = now() where id = (select doc_granted from _b06);

select is(
  (select deleted_at is null from public.document_media where id = (select media_shared from _b06)),
  true,
  'soft-deleting first shared Document keeps document_media alive while second Document remains linked'
);

select is(
  (select count(*)::integer from private.document_media_purge_queue where media_id = (select media_shared from _b06)),
  0,
  'soft-deleting first shared Document does not enqueue media_shared for purge'
);

select throws_ok(
  $$insert into public.document_media_links (space_id, media_id, document_id)
    select space_a, media_unattached, doc_granted from _b06$$,
  'P0002',
  null,
  'document_media_links rejects attaching media to a soft-deleted Document'
);

update public.document_snapshots set deleted_at = now() where id = (select snap_shared from _b06);

select is(
  (
    select deleted_at is not null and retirement_reason = 'last_unlink'
    from public.document_media
    where id = (select media_snap_only from _b06)
  ),
  true,
  'soft-deleting the last Snapshot referencing media_snap_only retires it with reason last_unlink'
);

select is(
  (
    select count(*)::integer
    from private.document_media_purge_queue
    where media_id = (select media_snap_only from _b06)
      and reason = 'last_unlink'
      and status = 'pending'
  ),
  1,
  'soft-deleting the last Snapshot enqueues media_snap_only in private.document_media_purge_queue'
);

select is(
  (
    select deleted_at is not null and retirement_reason = 'last_unlink'
    from public.document_media
    where id = (select media_shared from _b06)
  ),
  true,
  'soft-deleting the last remaining Snapshot link for media_shared retires it atomically'
);

select is(
  (
    select count(*)::integer
    from private.document_media_purge_queue
    where media_id = (select media_shared from _b06)
      and reason = 'last_unlink'
      and status = 'pending'
  ),
  1,
  'last unlink enqueues media_shared into private.document_media_purge_queue'
);

select throws_ok(
  $$insert into public.document_media_links (space_id, media_id, document_id)
    select space_a, media_shared, doc_shared from _b06$$,
  'P0002',
  null,
  'document_media_links rejects linking an already-retired document_media row'
);

update public.spaces set plan = 'lapsed' where id = (select space_a from _b06);
select set_config('request.jwt.claim.sub', 'b0600001-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"b0600001-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select is(
  (select count(*)::integer from public.document_media where id = (select media_inbox from _b06)),
  1,
  'lapsed Space owner can still read own public.document_media rows'
);

select throws_ok(
  $$insert into public.document_media (id, space_id, storage_key, mime_type, byte_size, origin, status, expires_at)
    select '00000000-0000-4000-8000-000000000009'::uuid, space_a, space_a::text || '/00000000-0000-4000-8000-000000000009',
           'image/png', 256, 'upload', 'pending', now() + interval '15 minutes' from _b06$$,
  '42501',
  null,
  'lapsed Space owner cannot insert public.document_media'
);

select throws_ok(
  $$insert into public.document_media_links (space_id, media_id, document_id)
    select space_a, media_unattached, doc_inbox from _b06$$,
  '42501',
  null,
  'lapsed Space owner cannot insert public.document_media_links'
);

reset role;

select is(
  (select private.expire_stale_document_media(100, now() + interval '20 minutes')),
  2,
  'expire_stale_document_media at +20m expires both stale pending uploads without touching 24h unattached ready media'
);

select is(
  (select deleted_at is null from public.document_media where id = (select media_unattached from _b06)),
  true,
  '24h unattached ready media stays live at +20m'
);

select is(
  (select private.expire_stale_document_media(100, now() + interval '25 hours')),
  1,
  'expire_stale_document_media at +25h expires unattached ready media without touching attached media'
);

select is(
  (select deleted_at is null from public.document_media where id = (select media_inbox from _b06)),
  true,
  'attached ready media stays live after +25h expiry sweep'
);

update public.document_media
   set deleted_at = null,
       retirement_reason = null,
       expires_at = now() + interval '15 minutes'
 where id = (select media_c_pending from _b06);
delete from private.document_media_purge_queue where media_id = (select media_c_pending from _b06);

savepoint b06_space_c_rollback;
delete from auth.users where id = (select user_c from _b06);
select ok(
  exists (
    select 1
    from private.document_media_purge_queue
    where media_id = (select media_c_pending from _b06)
      and reason = 'space_delete'
      and available_at >= now() + interval '14 minutes'
      and recheck_after >= now() + interval '2 hours'
  ),
  'deleting Space C with a pending upload enqueues space_delete with available_at delayed past upload expiry and recheck_after past 2h URL window'
);
rollback to savepoint b06_space_c_rollback;
release savepoint b06_space_c_rollback;

select is(
  (select count(*)::integer from private.document_media_purge_queue where media_id = (select media_c_pending from _b06)),
  0,
  'rolling back Space C deletion also rolls back its private.document_media_purge_queue entry'
);

create temp table _b06_claimed as
select * from private.claim_media_purge_batch(2, 120, now());

select is(
  (select count(*)::integer from _b06_claimed),
  2,
  'claim_media_purge_batch claims bounded batch of 2 due purge rows'
);

select is(
  (
    select count(*)::integer
    from private.claim_media_purge_batch(100, 120, now()) c
    where c.id in (select id from _b06_claimed)
  ),
  0,
  'overlapping claim_media_purge_batch does not double-claim actively leased processing rows'
);

select is(
  (
    select private.complete_media_purge(id, gen_random_uuid(), now())
    from _b06_claimed
    order by id asc
    limit 1
  ),
  false,
  'complete_media_purge rejects a mismatched or stale lease_token'
);

select is(
  (
    select private.complete_media_purge(id, lease_token, now())
    from _b06_claimed
    order by id asc
    limit 1
  ),
  true,
  'complete_media_purge marks first claimed row as done'
);

select is(
  (
    select private.fail_media_purge(id, gen_random_uuid(), 'stale worker', 2, now())
    from _b06_claimed
    order by id desc
    limit 1
  ),
  null,
  'fail_media_purge ignores a mismatched or stale lease_token'
);

select is(
  (
    select private.fail_media_purge(id, lease_token, 'storage 503', 2, now())
    from _b06_claimed
    order by id desc
    limit 1
  ),
  'pending',
  'first fail_media_purge returns pending with exponential backoff before max_attempts'
);

select ok(
  (
    select status = 'pending' and attempts = 1 and available_at > now() + interval '25 seconds' and last_error = 'storage 503'
    from private.document_media_purge_queue
    where id = (select id from _b06_claimed order by id desc limit 1)
  ),
  'failed purge row increments attempts and schedules backoff delay'
);

create temp table _b06_reclaimed as
select * from private.claim_media_purge_batch(50, 120, now() + interval '5 minutes');

select is(
  (
    select count(*)::integer
    from _b06_reclaimed c
    where c.id = (select id from _b06_claimed order by id desc limit 1)
  ),
  1,
  'backoff-delayed purge row becomes reclaimable after backoff window elapses'
);

select is(
  (
    select private.fail_media_purge(c.id, c.lease_token, 'storage persistent 500', 2, now() + interval '5 minutes')
    from _b06_reclaimed c
    where c.id = (select id from _b06_claimed order by id desc limit 1)
    limit 1
  ),
  'failed',
  'fail_media_purge transitions row to terminal failed status at max_attempts and retains it for inspection'
);

do $b06_lease_reclaim$
declare
  s_a uuid;
  m_lease uuid := gen_random_uuid();
begin
  select space_a into s_a from _b06;
  perform private.enqueue_media_purge(s_a, m_lease, s_a::text || '/' || m_lease::text, 'rejected', now());
  perform private.claim_media_purge_batch(50, 60, now());
  create temp table _b06_lease_target (media_id uuid);
  insert into _b06_lease_target values (m_lease);
end $b06_lease_reclaim$;

select is(
  (
    select count(*)::integer
    from private.claim_media_purge_batch(50, 60, now() + interval '30 seconds') c
    where c.media_id = (select media_id from _b06_lease_target)
  ),
  0,
  'leased processing purge row is not reclaimed before leased_until elapses'
);

select is(
  (
    select count(*)::integer
    from private.claim_media_purge_batch(50, 60, now() + interval '70 seconds') c
    where c.media_id = (select media_id from _b06_lease_target)
  ),
  1,
  'abandoned processing purge row is reclaimed cleanly once leased_until elapses'
);

do $b06_cap_seed$
declare
  s_c uuid;
  d_cap uuid;
  m_exp uuid := gen_random_uuid();
  m_cur uuid;
  m_over uuid := gen_random_uuid();
  i integer;
begin
  select space_c into s_c from _b06;
  insert into public.documents (space_id, kind, title) values (s_c, 'web', 'B06 Cap Doc') returning id into d_cap;

  insert into public.document_media (id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status, expires_at)
  values (m_exp, s_c, s_c::text || '/' || m_exp::text, lpad('e', 64, 'e'), 'image/png', 128, 10, 10, 'clip', 'ready', now() - interval '1 minute');

  for i in 1..200 loop
    m_cur := gen_random_uuid();
    insert into public.document_media (id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status)
    values (m_cur, s_c, s_c::text || '/' || m_cur::text, encode(sha256(convert_to('b06-cap-' || i, 'UTF8')), 'hex'), 'image/png', 128, 10, 10, 'upload', 'ready');
    insert into public.document_media_links (space_id, media_id, document_id)
    values (s_c, m_cur, d_cap);
  end loop;

  insert into public.document_media (id, space_id, storage_key, content_hash, mime_type, byte_size, width, height, origin, status)
  values (m_over, s_c, s_c::text || '/' || m_over::text, encode(sha256(convert_to('b06-cap-201', 'UTF8')), 'hex'), 'image/png', 128, 10, 10, 'upload', 'ready');

  create temp table _b06_cap (space_c uuid, doc_cap uuid, media_expired uuid, media_over uuid);
  insert into _b06_cap values (s_c, d_cap, m_exp, m_over);
end $b06_cap_seed$;

select throws_ok(
  $$insert into public.document_media_links (space_id, media_id, document_id)
    select space_c, media_expired, doc_cap from _b06_cap$$,
  'P0002',
  null,
  'document_media_links rejects attaching an expired unattached ready media row even before cron runs'
);

select throws_ok(
  $$insert into public.document_media_links (space_id, media_id, document_id)
    select space_c, media_over, doc_cap from _b06_cap$$,
  '54000',
  null,
  'document_media_links enforces max 200 distinct media rows per Document with SQLSTATE 54000'
);

do $b09_seed$
declare
  s_a uuid;
  s_b uuid;
  tok_a uuid;
  tok_b uuid;
begin
  select id into s_a from public.spaces where owner_id = '11111111-1111-4111-8111-111111111111';
  select id into s_b from public.spaces where owner_id = '22222222-2222-4222-8222-222222222222';
  insert into private.api_tokens (space_id, name, token_hash, scopes, expires_at)
  values (s_a, 'B09 Ext A', encode(sha256(convert_to('b09-pat-a', 'UTF8')), 'hex'), array['space:read'], now() + interval '180 days')
  returning id into tok_a;
  insert into private.api_tokens (space_id, name, token_hash, scopes, expires_at)
  values (s_b, 'B09 Ext B', encode(sha256(convert_to('b09-pat-b', 'UTF8')), 'hex'), array['space:read'], now() + interval '180 days')
  returning id into tok_b;
  create temp table _b09 (
    user_a uuid,
    space_a uuid,
    tok_a uuid,
    space_b uuid,
    tok_b uuid,
    upload_failed uuid,
    upload_old uuid
  );
  insert into _b09 values (
    '11111111-1111-4111-8111-111111111111', s_a, tok_a, s_b, tok_b, gen_random_uuid(), gen_random_uuid()
  );
end $b09_seed$;

select throws_ok(
  $$insert into private.extension_auth_codes (
      code_hash, space_id, user_id, browser, redirect_uri, device_label, code_challenge, expires_at
    )
    select encode(sha256(convert_to('b09-ttl-over', 'UTF8')), 'hex'),
           space_a, user_a, 'chrome', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/',
           'Chrome', repeat('a', 43), now() + interval '121 seconds'
      from _b09$$,
  '23514',
  null,
  'private.extension_auth_codes rejects TTL exceeding 120 seconds with SQLSTATE 23514'
);

select throws_ok(
  $$insert into private.extension_auth_codes (
      code_hash, space_id, user_id, browser, redirect_uri, device_label, code_challenge, code_challenge_method, expires_at
    )
    select encode(sha256(convert_to('b09-plain-method', 'UTF8')), 'hex'),
           space_a, user_a, 'chrome', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/',
           'Chrome', repeat('a', 43), 'plain', now() + interval '60 seconds'
      from _b09$$,
  '23514',
  null,
  'private.extension_auth_codes enforces code_challenge_method = S256 with SQLSTATE 23514'
);

select throws_ok(
  $$insert into private.extension_auth_codes (
      code_hash, space_id, user_id, browser, redirect_uri, device_label, code_challenge, expires_at, minted_token_id
    )
    select encode(sha256(convert_to('b09-cross-space-tok', 'UTF8')), 'hex'),
           space_a, user_a, 'chrome', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/',
           'Chrome', repeat('a', 43), now() + interval '60 seconds', tok_b
      from _b09$$,
  '23503',
  null,
  'private.extension_auth_codes composite minted_token_id FK rejects cross-Space token references'
);

insert into private.extension_auth_codes (
  code_hash, space_id, user_id, browser, redirect_uri, device_label, code_challenge, created_at, expires_at, consumed_at, minted_token_id
)
select encode(sha256(convert_to('b09-consumed-recent', 'UTF8')), 'hex'),
       space_a, user_a, 'firefox', 'https://abc123.extensions.allizom.org/',
       'Firefox', repeat('b', 43), now() - interval '30 seconds', now() + interval '90 seconds', now() - interval '10 seconds', tok_a
  from _b09;

delete from private.api_tokens where id = (select tok_a from _b09);

select ok(
  (
    select minted_token_id is null and space_id = (select space_a from _b09)
      from private.extension_auth_codes
     where code_hash = encode(sha256(convert_to('b09-consumed-recent', 'UTF8')), 'hex')
  ),
  'deleting private.api_tokens sets minted_token_id null while keeping space_id intact'
);

insert into private.extension_auth_codes (
  code_hash, space_id, user_id, browser, redirect_uri, device_label, code_challenge, created_at, expires_at
)
select encode(sha256(convert_to('b09-active', 'UTF8')), 'hex'),
       space_a, user_a, 'edge', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/',
       'Edge', repeat('c', 43), now(), now() + interval '100 seconds'
  from _b09
union all
select encode(sha256(convert_to('b09-stale', 'UTF8')), 'hex'),
       space_a, user_a, 'chrome', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/',
       'Chrome', repeat('d', 43), now() - interval '2 hours', now() - interval '119 minutes'
  from _b09;

select is(
  private.purge_expired_extension_auth_codes(interval '1 hour', now()),
  1,
  'private.purge_expired_extension_auth_codes purges only rows expired past the 1 hour grace window'
);

select is(
  (
    select count(*)::integer
      from private.extension_auth_codes
     where space_id = (select space_a from _b09)
  ),
  2,
  'private.purge_expired_extension_auth_codes retains active and recently consumed codes inside grace window'
);

select lives_ok(
  $$insert into public.capture_uploads (id, space_id, provider, filename, content_type, byte_size, sha256, content_text)
    select upload_failed, space_a, 'web_clip', 'page.html', 'text/html', 15,
           encode(sha256(convert_to('<p>hi fail</p>!', 'UTF8')), 'hex'), '<p>hi fail</p>!'
      from _b09
    union all
    select upload_old, space_a, 'web_clip', 'old.html', 'text/html', 14,
           encode(sha256(convert_to('<p>hi old</p>!', 'UTF8')), 'hex'), '<p>hi old</p>!'
      from _b09$$,
  'public.capture_uploads accepts web_clip HTML uploads'
);

insert into public.capture_events (
  space_id, provider, idempotency_key, payload_digest, state, payload, upload_id, completed_at
)
select space_a, 'web_clip', 'b09-fail-upload', lpad('1', 64, '1'), 'failed', '{"mode":"page_as_seen"}'::jsonb, upload_failed, null
  from _b09
union all
select space_a, 'web_clip', 'b09-old-upload', lpad('2', 64, '2'), 'completed', '{"mode":"page_as_seen"}'::jsonb, upload_old, now() - interval '35 days'
  from _b09;

select private.purge_completed_capture_payloads(30);

select is(
  (select count(*)::integer from public.capture_uploads where id = (select upload_failed from _b09)),
  1,
  'purge_completed_capture_payloads retains web_clip upload referenced by failed capture_event'
);

select is(
  (select count(*)::integer from public.capture_uploads where id = (select upload_old from _b09)),
  0,
  'purge_completed_capture_payloads deletes web_clip upload referenced by completed capture_event older than 30 days'
);

-- [control:pgtap-daily-quotes] [criterion:QOTD-DB-1]
create temporary table _qotd (
  user_a uuid,
  user_b uuid,
  space_a uuid,
  space_b uuid,
  hl_a uuid,
  hl_b uuid,
  note_a uuid,
  note_b uuid
) on commit drop;
grant select on table _qotd to authenticated, almetia_agent;

do $$
declare
  ua uuid := 'd1500001-1111-4111-8111-111111111111';
  ub uuid := 'd1500002-1111-4111-8111-111111111111';
  sa uuid;
  sb uuid;
  ha uuid := 'd1500003-1111-4111-8111-111111111111';
  hb uuid := 'd1500004-1111-4111-8111-111111111111';
  na uuid := 'd1500005-1111-4111-8111-111111111111';
  nb uuid := 'd1500006-1111-4111-8111-111111111111';
begin
  insert into auth.users (id, email) values
    (ua, 'qotd-a@almetia.test'),
    (ub, 'qotd-b@almetia.test');
  select id into sa from public.spaces where owner_id = ua;
  select id into sb from public.spaces where owner_id = ub;
  insert into public.highlights (id, space_id, document_id, text, provenance, content_hash) values
    (ha, sa, null, 'Space A highlight passage', 'verified', 'qotd-hl-a'),
    (hb, sb, null, 'Space B highlight passage', 'verified', 'qotd-hl-b');
  insert into public.notes (id, space_id, title, slug, body_markdown) values
    (na, sa, 'Space A note', 'space-a-note', 'Body A'),
    (nb, sb, 'Space B note', 'space-b-note', 'Body B');
  insert into _qotd (user_a, user_b, space_a, space_b, hl_a, hl_b, note_a, note_b)
    values (ua, ub, sa, sb, ha, hb, na, nb);
end $$;

select ok(
  not has_table_privilege('anon', 'public.daily_quotes', 'SELECT')
  and not has_table_privilege('anon', 'public.daily_quotes', 'INSERT')
  and not has_table_privilege('almetia_agent', 'public.daily_quotes', 'SELECT')
  and not has_table_privilege('almetia_agent', 'public.daily_quotes', 'INSERT')
  and not has_table_privilege('almetia_agent', 'public.daily_quotes', 'UPDATE')
  and not has_table_privilege('almetia_agent', 'public.daily_quotes', 'DELETE'),
  'public.daily_quotes grants zero privileges to anon and almetia_agent'
);

select throws_ok(
  $$insert into public.daily_quotes (space_id, pinned_date, highlight_id, note_id)
    select space_a, '2026-12-13', null, null from _qotd$$,
  '23514',
  null,
  'daily_quotes rejects rows with neither highlight_id nor note_id'
);

select throws_ok(
  $$insert into public.daily_quotes (space_id, pinned_date, highlight_id, note_id)
    select space_a, '2026-12-13', hl_a, note_a from _qotd$$,
  '23514',
  null,
  'daily_quotes rejects rows with both highlight_id and note_id'
);

select throws_ok(
  $$insert into public.daily_quotes (space_id, pinned_date, highlight_id)
    select space_a, '2026-02-29', hl_a from _qotd$$,
  '23514',
  null,
  'daily_quotes rejects non-leap February 29'
);

select throws_ok(
  $$insert into public.daily_quotes (space_id, pinned_date, highlight_id)
    select space_a, '2026-04-31', hl_a from _qotd$$,
  '23514',
  null,
  'daily_quotes rejects impossible April 31'
);

select throws_ok(
  $$insert into public.daily_quotes (space_id, pinned_date, highlight_id)
    select space_a, '2026-12-13', hl_b from _qotd$$,
  '23503',
  null,
  'daily_quotes composite highlight FK rejects cross-Space highlight_id'
);

select throws_ok(
  $$insert into public.daily_quotes (space_id, pinned_date, note_id)
    select space_a, '2026-12-13', note_b from _qotd$$,
  '23503',
  null,
  'daily_quotes composite note FK rejects cross-Space note_id'
);

select set_config('request.jwt.claim.sub', 'd1500001-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"d1500001-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select lives_ok(
  $$insert into public.daily_quotes (space_id, pinned_date, highlight_id)
    select space_a, '2024-02-29', hl_a from _qotd$$,
  'authenticated owner inserts a valid leap-day Highlight pin'
);

select lives_ok(
  $$insert into public.daily_quotes (space_id, pinned_date, note_id)
    select space_a, '2026-12-13', note_a from _qotd
    on conflict (space_id) do update
      set pinned_date = excluded.pinned_date,
          highlight_id = excluded.highlight_id,
          note_id = excluded.note_id,
          pinned_at = now()$$,
  'authenticated owner upserts same-Space pin from Highlight to Note'
);

select is(
  (select count(*)::integer from public.daily_quotes where space_id = (select space_a from _qotd) and note_id = (select note_a from _qotd) and highlight_id is null),
  1,
  'daily_quotes holds one row pointing to note_a after replacement'
);

select throws_ok(
  $$insert into public.daily_quotes (space_id, pinned_date, highlight_id)
    select space_b, '2026-12-13', hl_b from _qotd$$,
  '42501',
  null,
  'authenticated user A cannot insert into Space B daily_quotes'
);
reset role;

select set_config('request.jwt.claim.sub', 'd1500002-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"d1500002-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;
select is(
  (select count(*)::integer from public.daily_quotes),
  0,
  'authenticated user B sees 0 daily_quotes rows from Space A'
);
reset role;

select set_config('request.jwt.claim.sub', 'd1500001-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"d1500001-1111-4111-8111-111111111111","role":"almetia_agent"}', true);
set local role almetia_agent;
select throws_ok(
  $$select * from public.daily_quotes$$,
  '42501',
  null,
  'almetia_agent cannot select public.daily_quotes'
);
reset role;

update public.spaces set plan = 'trial', trial_ends_at = now() - interval '1 day' where id = (select space_a from _qotd);
select set_config('request.jwt.claim.sub', 'd1500001-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"d1500001-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;
select is(
  (select count(*)::integer from public.daily_quotes where space_id = (select space_a from _qotd)),
  1,
  'lapsed Space retains read access to daily_quotes'
);
update public.daily_quotes set pinned_date = '2026-12-14' where space_id = (select space_a from _qotd);
select is(
  (select pinned_date from public.daily_quotes where space_id = (select space_a from _qotd)),
  '2026-12-13',
  'lapsed Space blocks UPDATE on daily_quotes (0 rows modified)'
);
delete from public.daily_quotes where space_id = (select space_a from _qotd);
select is(
  (select count(*)::integer from public.daily_quotes where space_id = (select space_a from _qotd)),
  1,
  'lapsed Space blocks DELETE on daily_quotes (0 rows deleted)'
);
reset role;

delete from public.daily_quotes where space_id = (select space_a from _qotd);
select set_config('request.jwt.claims', '{"sub":"d1500001-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;
select throws_ok(
  $$insert into public.daily_quotes (space_id, pinned_date, highlight_id)
    select space_a, '2026-12-13', hl_a from _qotd$$,
  '42501',
  null,
  'lapsed Space blocks INSERT into daily_quotes'
);
reset role;

update public.spaces set plan = 'pro', trial_ends_at = null where id = (select space_a from _qotd);
insert into public.daily_quotes (space_id, pinned_date, highlight_id)
select space_a, '2026-12-13', hl_a from _qotd;
delete from public.highlights where id = (select hl_a from _qotd);
select is(
  (select count(*)::integer from public.daily_quotes where space_id = (select space_a from _qotd)),
  0,
  'hard deleting a pinned Highlight cascades delete to daily_quotes'
);

insert into public.daily_quotes (space_id, pinned_date, note_id)
select space_a, '2026-12-13', note_a from _qotd;
delete from public.notes where id = (select note_a from _qotd);
select is(
  (select count(*)::integer from public.daily_quotes where space_id = (select space_a from _qotd)),
  0,
  'hard deleting a pinned Note cascades delete to daily_quotes'
);

-- [control:pgtap-library-search] [criterion:LIB-SEARCH-DB-1] Unified hybrid library search (#194): bounded tsvector GIN, title_embedding HNSW, scoped vector indexes, and RLS.
create temporary table _lib194 as select
  gen_random_uuid() as user_a,
  gen_random_uuid() as user_b,
  gen_random_uuid() as grant_id,
  gen_random_uuid() as pat_id,
  gen_random_uuid() as proj_a,
  gen_random_uuid() as proj_b,
  gen_random_uuid() as doc_a,
  gen_random_uuid() as doc_b,
  gen_random_uuid() as doc_discarded,
  gen_random_uuid() as hl_a,
  gen_random_uuid() as hl_standalone,
  gen_random_uuid() as hl_discarded,
  gen_random_uuid() as hl_private,
  gen_random_uuid() as note_a;

insert into auth.users (id, email)
select user_a, 'lib194-a@almetia.test' from _lib194
union all
select user_b, 'lib194-b@almetia.test' from _lib194;

alter table _lib194 add column space_a uuid;
alter table _lib194 add column space_b uuid;
update _lib194 set
  space_a = (select id from public.spaces where owner_id = _lib194.user_a),
  space_b = (select id from public.spaces where owner_id = _lib194.user_b);
grant select on _lib194 to almetia_agent, authenticated;

insert into private.api_tokens (id, space_id, name, token_hash, scopes)
select pat_id, space_a, 'lib194 pat', 'lib194-pgtap-pat-hash',
  array['projects:read','documents:read','source:read','highlights:read','brain:read']
from _lib194;

insert into public.projects (space_id, id, name)
select space_a, proj_a, 'Lib194 Shared' from _lib194
union all
select space_a, proj_b, 'Lib194 Private' from _lib194;

insert into public.documents (space_id, id, kind, title, author, reading_status, brain_status, title_embedding)
select space_a, doc_a, 'web', 'Astrolabe Navigation ' || repeat('filler ', 18000), 'Grace Hopper', 'inbox', 'none',
  ('[' || array_to_string(array_fill(0.02::real, array[1536]), ',') || ']')::extensions.vector(1536) from _lib194
union all
select space_a, doc_b, 'web', 'Secret Private Compass', 'Private Author', 'archived', 'evergreen', null from _lib194
union all
select space_a, doc_discarded, 'web', 'Discarded Chart', 'Discarded Author', 'discarded', 'none', null from _lib194;

insert into public.highlights (space_id, id, document_id, text, note, chapter, content_hash)
select space_a, hl_a, doc_a, 'Celestial bearing line', 'Check declination', 'Chapter Polaris', 'lib194-hl-a' from _lib194
union all
select space_a, hl_discarded, doc_discarded, 'Discarded passage', null, null, 'lib194-hl-disc' from _lib194
union all
select space_a, hl_private, doc_b, 'Private passage', null, null, 'lib194-hl-priv' from _lib194;

insert into public.highlights (space_id, id, document_id, text, note, provenance, attributed_to, attributed_work, content_hash)
select space_a, hl_standalone, null, 'Standalone meridian insight', null, 'verified', 'Polynesian Navigator', 'Star Compendium', 'lib194-hl-stand' from _lib194;

insert into public.notes (space_id, id, title, slug, body_markdown)
select space_a, note_a, 'Wayfinding Synthesis', 'wayfinding-slug-194', 'Detailed maritime synthesis body' from _lib194;

insert into public.project_items (space_id, project_id, document_id, highlight_id, note_id)
select space_a, proj_a, doc_a, null::uuid, null::uuid from _lib194
union all
select space_a, proj_a, doc_discarded, null::uuid, null::uuid from _lib194
union all
select space_a, proj_a, null::uuid, hl_standalone, null::uuid from _lib194
union all
select space_a, proj_a, null::uuid, null::uuid, note_a from _lib194
union all
select space_a, proj_b, doc_b, null::uuid, null::uuid from _lib194;

insert into public.chunks (space_id, document_id, highlight_id, note_id, content)
select space_a, doc_a, null::uuid, null::uuid, 'Body chunk for astrolabe document' from _lib194
union all
select space_a, doc_a, hl_a, null::uuid, 'Celestial bearing line' from _lib194
union all
select space_a, null::uuid, hl_standalone, null::uuid, 'Standalone meridian insight' from _lib194
union all
select space_a, null::uuid, null::uuid, note_a, 'Wayfinding Synthesis body' from _lib194
union all
select space_a, doc_b, null::uuid, null::uuid, 'Secret private body chunk' from _lib194;

insert into public.agent_grants (id, space_id, api_token_id, label, operations, expires_at)
select grant_id, space_a, pat_id, 'Lib194 Grant', array['documents:read','source:read'], now() + interval '1 day' from _lib194;

insert into public.agent_grant_projects (space_id, grant_id, project_id)
select space_a, grant_id, proj_a from _lib194;

select ok(
  exists (
    select 1 from public.documents
    where id = (select doc_a from _lib194)
      and title_tsv @@ websearch_to_tsquery('english', 'Astrolabe')
      and title_tsv @@ websearch_to_tsquery('english', 'Hopper')
      and title_embedding is not null
  ),
  'documents.title_tsv matches title and author under bounded length and stores title_embedding'
);

select ok(
  exists (
    select 1 from public.highlights
    where id = (select hl_a from _lib194)
      and search_tsv @@ websearch_to_tsquery('english', 'Polaris')
      and search_tsv @@ websearch_to_tsquery('english', 'declination')
  )
  and exists (
    select 1 from public.highlights
    where id = (select hl_standalone from _lib194)
      and search_tsv @@ websearch_to_tsquery('english', 'Compendium')
      and search_tsv @@ websearch_to_tsquery('english', 'Polynesian')
  ),
  'highlights.search_tsv matches text, note, chapter, attributed_work, and attributed_to'
);

select ok(
  exists (
    select 1 from public.notes
    where id = (select note_a from _lib194)
      and search_tsv @@ websearch_to_tsquery('english', 'wayfinding-slug-194')
      and search_tsv @@ websearch_to_tsquery('english', 'maritime')
  ),
  'notes.search_tsv matches title, slug, and body_markdown'
);

insert into public.notes (id, space_id, title, slug, body_markdown)
values (
  '19400000-0000-4000-8000-000000000099'::uuid,
  (select space_a from _lib194),
  'Long Note Tail',
  'long-note-tail-194',
  'headbeacon194 ' || (
    select string_agg(
      chr(19968 + (i / 190)) || chr(19968 + (i % 190)) || '-' || chr(28160 + (i / 190)) || chr(28160 + (i % 190)),
      ' '
    )
    from generate_series(1, 32500) as g(i)
  ) || ' tailbeacon194'
);

select ok(
  exists (
    select 1 from public.notes
    where id = '19400000-0000-4000-8000-000000000099'::uuid
      and char_length(body_markdown) > 195000
      and search_tsv @@ websearch_to_tsquery('english', 'headbeacon194')
      and not (search_tsv @@ websearch_to_tsquery('english', 'tailbeacon194'))
  ),
  'notes.search_tsv accepts a 200,000-char unique hyphenated multibyte Note without tsvector overflow and bounds the stored prefix to 48,000 chars'
);

select is(
  (
    select count(*)::integer
    from pg_indexes
    where schemaname = 'public'
      and indexname in (
        'documents_title_tsv_gin_idx',
        'documents_title_embedding_hnsw_idx',
        'documents_space_title_embedding_idx',
        'highlights_search_tsv_gin_idx',
        'notes_search_tsv_gin_idx',
        'chunks_space_embedding_idx',
        'chunks_space_highlight_idx',
        'chunks_space_note_idx'
      )
  ),
  8,
  'all 8 unified library search GIN, HNSW, and scoped btree indexes exist'
);

select ok(
  not has_function_privilege('anon', 'private.library_document_eligible(uuid, text[], text[])', 'EXECUTE')
  and not has_function_privilege('public', 'private.library_document_eligible(uuid, text[], text[])', 'EXECUTE')
  and not has_function_privilege('anon', 'private.library_eligible_document_ids(text[], text[])', 'EXECUTE')
  and not has_function_privilege('public', 'private.library_eligible_document_ids(text[], text[])', 'EXECUTE')
  and not has_function_privilege('anon', 'private.library_highlight_eligible(uuid, text[], text[], text, text)', 'EXECUTE')
  and not has_function_privilege('anon', 'private.library_eligible_highlights(text[], text[], text, text)', 'EXECUTE')
  and not has_function_privilege('public', 'private.library_eligible_highlights(text[], text[], text, text)', 'EXECUTE')
  and not has_function_privilege('anon', 'private.library_highlight_chunk_parts(uuid)', 'EXECUTE')
  and not has_function_privilege('public', 'private.library_highlight_chunk_parts(uuid)', 'EXECUTE')
  and not has_function_privilege('anon', 'private.library_visibility_digest(text[])', 'EXECUTE'),
  'library search helper functions revoke execute from anon and public'
);

select set_config('request.jwt.claim.sub', user_a::text, true) from _lib194;
select set_config('request.jwt.claims', jsonb_build_object('sub', user_a, 'role', 'almetia_agent', 'grant_id', grant_id)::text, true) from _lib194;
set local role almetia_agent;
select is(
  (select count(*)::integer from public.chunks where space_id = (select space_a from _lib194)),
  1,
  'documents:read plus source:read without brain:read sees granted Document body chunk only'
);
select is(
  private.library_document_eligible((select doc_a from _lib194), array['inbox','later','archived'], array['none','reference','evergreen']),
  true,
  'library_document_eligible admits granted active Document with documents:read plus source:read'
);
select is(
  private.library_document_eligible((select doc_b from _lib194), array['inbox','later','archived'], array['none','reference','evergreen']),
  false,
  'library_document_eligible hides ungranted Project B Document'
);
select is(
  private.library_document_eligible((select doc_discarded from _lib194), array['inbox','later','archived'], array['none','reference','evergreen']),
  false,
  'library_document_eligible filters out discarded Document when excluded'
);
select is(
  (
    select array_agg(id order by id)
    from private.library_eligible_document_ids(array['inbox','later','archived'], array['none','reference','evergreen']) as id
  ),
  (select array[doc_a] from _lib194),
  'library_eligible_document_ids returns only granted active Documents for documents:read plus source:read'
);
select is(
  private.document_search_eligible((select doc_a from _lib194), 'all'),
  false,
  'legacy document_search_eligible still requires brain:read for routing and related consumers'
);
reset role;

update public.agent_grants set operations = array['documents:read'] where id = (select grant_id from _lib194);
set local role almetia_agent;
select is(
  (select count(*)::integer from public.chunks where space_id = (select space_a from _lib194)),
  0,
  'documents:read without source:read sees 0 Document body chunks'
);
select is(
  private.library_document_eligible((select doc_a from _lib194), array['inbox','later','archived'], array['none','reference','evergreen']),
  false,
  'library_document_eligible returns false without source:read'
);
select is(
  (
    select count(*)::integer
    from private.library_eligible_document_ids(array['inbox','later','archived'], array['none','reference','evergreen'])
  ),
  0,
  'library_eligible_document_ids returns 0 rows without source:read'
);
reset role;

update public.agent_grants set operations = array['highlights:read','source:read'] where id = (select grant_id from _lib194);
set local role almetia_agent;
select is(
  (select count(*)::integer from public.chunks where space_id = (select space_a from _lib194) and highlight_id is null and note_id is null),
  0,
  'highlights:read plus source:read without documents:read or brain:read sees 0 Document body chunks'
);
select is(
  (select count(*)::integer from public.chunks where space_id = (select space_a from _lib194) and highlight_id is not null),
  2,
  'highlights:read sees granted inherited and standalone Highlight chunks'
);
select is(
  private.library_highlight_eligible((select hl_a from _lib194), array['inbox','later','archived'], array['none','reference','evergreen'], 'document', null),
  true,
  'library_highlight_eligible admits granted inherited Highlight with highlights:read'
);
select is(
  private.library_highlight_eligible((select hl_discarded from _lib194), array['inbox','later','archived'], array['none','reference','evergreen'], null, null),
  true,
  'library_highlight_eligible ignores parent status when grant lacks documents:read'
);
select is(
  private.library_highlight_eligible((select hl_private from _lib194), array['inbox','later','archived'], array['none','reference','evergreen'], null, null),
  false,
  'library_highlight_eligible hides ungranted Project B Highlight'
);
select ok(
  exists (
    select 1 from private.library_eligible_highlights(array['inbox','later','archived'], array['none','reference','evergreen'], null, null) eh
    where eh.highlight_id = (select hl_a from _lib194)
  )
  and exists (
    select 1 from private.library_eligible_highlights(array['inbox','later','archived'], array['none','reference','evergreen'], null, null) eh
    where eh.highlight_id = (select hl_discarded from _lib194)
  )
  and exists (
    select 1 from private.library_eligible_highlights(array['inbox','later','archived'], array['none','reference','evergreen'], null, null) eh
    where eh.highlight_id = (select hl_standalone from _lib194)
  )
  and not exists (
    select 1 from private.library_eligible_highlights(array['inbox','later','archived'], array['none','reference','evergreen'], null, null) eh
    where eh.highlight_id = (select hl_private from _lib194)
  ),
  'library_eligible_highlights admits granted Highlights without parent status leak and hides ungranted Project B Highlight'
);
reset role;

update public.agent_grants set operations = array['documents:read','highlights:read','source:read'] where id = (select grant_id from _lib194);
set local role almetia_agent;
select is(
  private.library_highlight_eligible((select hl_discarded from _lib194), array['inbox','later','archived'], array['none','reference','evergreen'], null, null),
  false,
  'library_highlight_eligible excludes Highlight on granted discarded parent when grant has documents:read'
);
select is(
  (
    select count(*)::integer
    from private.library_eligible_highlights(array['inbox','later','archived'], array['none','reference','evergreen'], null, null) eh
    where eh.highlight_id = (select hl_discarded from _lib194)
  ),
  0,
  'library_eligible_highlights excludes Highlight on granted discarded parent when grant has documents:read'
);
reset role;

update public.documents set reading_status = 'discarded', brain_status = 'reference' where id = (select doc_b from _lib194);
insert into public.project_items (space_id, project_id, highlight_id)
select space_a, proj_a, hl_private from _lib194;
set local role almetia_agent;
select ok(
  private.library_highlight_eligible((select hl_private from _lib194), array['inbox'], array['evergreen'], null, null)
  and private.library_highlight_eligible((select hl_private from _lib194), array['archived'], array['reference'], null, null)
  and private.library_highlight_eligible((select hl_private from _lib194), array['discarded'], array['none'], null, null),
  'library_highlight_eligible ignores ungranted parent Document reading_status, brain_status, and discarded bit for directly shared Highlights'
);
select ok(
  exists (
    select 1 from private.library_eligible_highlights(array['inbox'], array['evergreen'], null, null) eh
    where eh.highlight_id = (select hl_private from _lib194)
  )
  and exists (
    select 1 from private.library_eligible_highlights(array['archived'], array['reference'], null, null) eh
    where eh.highlight_id = (select hl_private from _lib194)
  )
  and exists (
    select 1 from private.library_eligible_highlights(array['discarded'], array['none'], null, null) eh
    where eh.highlight_id = (select hl_private from _lib194)
  ),
  'library_eligible_highlights ignores ungranted parent Document status for directly shared Highlights'
);
reset role;
update public.agent_grants set operations = array['highlights:read','source:read'] where id = (select grant_id from _lib194);
delete from public.project_items
where space_id = (select space_a from _lib194)
  and project_id = (select proj_a from _lib194)
  and highlight_id = (select hl_private from _lib194);
set local role almetia_agent;
select is(
  private.highlight_search_eligible((select hl_a from _lib194), 'all'),
  false,
  'legacy highlight_search_eligible still requires brain:read for related consumers'
);
reset role;

update public.agent_grants set operations = array['source:read'] where id = (select grant_id from _lib194);
set local role almetia_agent;
select is(
  (select count(*)::integer from public.chunks where space_id = (select space_a from _lib194)),
  0,
  'source:read alone sees 0 chunks across all entity types'
);
reset role;

update public.agent_grants set operations = array['brain:read','source:read'] where id = (select grant_id from _lib194);
create temporary table _lib194_digests (before_digest text, after_member_digest text);
grant select, insert, update on _lib194_digests to almetia_agent, authenticated;
set local role almetia_agent;
select is(
  (select count(*)::integer from public.chunks where space_id = (select space_a from _lib194)),
  4,
  'brain:read plus source:read sees granted Document body, Highlight, and Note chunks'
);
insert into _lib194_digests (before_digest)
select private.library_visibility_digest(array['brain:read','source:read']);
reset role;

insert into public.project_items (space_id, project_id, highlight_id)
select space_a, proj_a, hl_a from _lib194;
set local role almetia_agent;
update _lib194_digests set after_member_digest = private.library_visibility_digest(array['brain:read','source:read']);
select ok(
  (select before_digest is not null and length(before_digest) = 64 and after_member_digest is not null and before_digest <> after_member_digest from _lib194_digests),
  'library_visibility_digest works without projects:read and changes on Project Membership edit'
);
reset role;

update public.agent_grants set operations = array['brain:read','brain:write'] where id = (select grant_id from _lib194);
update public.highlights
set text = E'Wayfinding literal\n\nNote: inside text',
    note = 'Actual note tail'
where id = (select hl_a from _lib194);
set local role authenticated;
select throws_ok(
  $$select private.library_highlight_chunk_parts((select hl_a from _lib194))$$,
  '42501',
  null,
  'authenticated role cannot call private.library_highlight_chunk_parts'
);
select throws_ok(
  $$select * from private.library_eligible_document_ids(null, null)$$,
  '42501',
  null,
  'authenticated role cannot call private.library_eligible_document_ids'
);
select throws_ok(
  $$select * from private.library_eligible_highlights(null, null, null, null)$$,
  '42501',
  null,
  'authenticated role cannot call private.library_eligible_highlights'
);
select throws_ok(
  $$select private.replace_agent_note_chunks((select note_a from _lib194), '[{"content":"x","anchor":{},"embedding":null}]'::jsonb)$$,
  '42501',
  null,
  'authenticated role cannot call private.replace_agent_note_chunks'
);
reset role;

set local role almetia_agent;
select is(
  private.library_highlight_chunk_parts((select hl_a from _lib194)),
  array[E'Wayfinding literal\n\nNote: inside text', 'Actual note tail'],
  'library_highlight_chunk_parts returns exact text and note for a brain:read Highlight with literal Note marker'
);
select is(
  private.library_highlight_chunk_parts((select hl_private from _lib194)),
  array[]::text[],
  'library_highlight_chunk_parts returns empty array for an ungranted Highlight'
);
select ok(
  exists (
    select 1
    from private.library_eligible_highlights(null, null, null, null) eh
    where eh.highlight_id = (select hl_a from _lib194)
      and eh.highlight_text = E'Wayfinding literal\n\nNote: inside text'
      and eh.highlight_note = 'Actual note tail'
  )
  and not exists (
    select 1
    from private.library_eligible_highlights(null, null, null, null) eh
    where eh.highlight_id = (select hl_private from _lib194)
  ),
  'library_eligible_highlights returns exact text and note for granted brain:read Highlight and hides ungranted Highlight'
);
select throws_ok(
  $$select private.replace_agent_note_chunks('19400000-0000-4000-8000-000000000099'::uuid, '[{"content":"x","anchor":{},"embedding":null}]'::jsonb)$$,
  '42501',
  null,
  'replace_agent_note_chunks denies an ungranted Note'
);
select throws_ok(
  $$select private.replace_agent_note_chunks((select note_a from _lib194), '[]'::jsonb)$$,
  '22023',
  null,
  'replace_agent_note_chunks rejects an empty chunk list'
);
select lives_ok(
  $$select private.replace_agent_note_chunks(
    (select note_a from _lib194),
    jsonb_build_array(
      jsonb_build_object('content', 'Chunk zero body', 'anchor', '{"charStart":0,"charEnd":15}'::jsonb, 'embedding', '[' || array_to_string(array_fill(0.01::real, array[1536]), ',') || ']'),
      jsonb_build_object('content', 'Chunk one tail', 'anchor', '{"charStart":15,"charEnd":29}'::jsonb, 'embedding', '[' || array_to_string(array_fill(0.02::real, array[1536]), ',') || ']')
    )
  )$$,
  'replace_agent_note_chunks replaces multi-chunk Note chunks and embeddings for an authorized agent'
);
update public.notes set title = 'Wayfinding Renamed 194' where id = (select note_a from _lib194);
select ok(
  (select count(*) from public.chunks where note_id = (select note_a from _lib194) and deleted_at is null) = 2
  and exists (
    select 1 from public.chunks
    where note_id = (select note_a from _lib194)
      and deleted_at is null
      and chunk_index = 1
      and content = 'Chunk one tail'
      and embedding is not null
  ),
  'title-only agent update on a multi-chunk Note preserves chunk_index > 0 rows and embeddings'
);
reset role;

update public.agent_grants set revoked_at = now() where id = (select grant_id from _lib194);
set local role almetia_agent;
select ok(
  (select count(*) from public.chunks where space_id = (select space_a from _lib194)) = 0
  and (select count(*) from public.notes where space_id = (select space_a from _lib194)) = 0
  and private.library_highlight_chunk_parts((select hl_a from _lib194)) = array[]::text[]
  and not exists (select 1 from private.library_eligible_document_ids(null, null))
  and not exists (select 1 from private.library_eligible_highlights(null, null, null, null))
  and private.library_visibility_digest(array['brain:read','source:read']) is null,
  'revoked grant blocks all chunks, notes, eligible sets, and visibility digest immediately'
);
reset role;

select * from finish();
rollback;
