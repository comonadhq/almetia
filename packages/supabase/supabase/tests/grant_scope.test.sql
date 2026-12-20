begin;
select no_plan();

create temporary table fixture as select gen_random_uuid() as owner_id, gen_random_uuid() as other_id,
  gen_random_uuid() as library, gen_random_uuid() as restricted, gen_random_uuid() as token, gen_random_uuid() as other_token,
  gen_random_uuid() as project, gen_random_uuid() as document, gen_random_uuid() as passage;

insert into auth.users (id, email)
select owner_id, 'personal@scope.test' from fixture
union all select other_id, 'unrelated@scope.test' from fixture;

alter table fixture add column space_id uuid;
update fixture f set space_id = (select id from public.spaces where owner_id = f.owner_id);
grant select on fixture to almetia_agent, authenticated;

insert into private.api_tokens (id, space_id, name, token_hash, scopes)
select token, space_id, 'Personal', 'personal-scope', array['documents:read','documents:archive','projects:read','brain:read','highlights:read','capture:read','capture:write'] from fixture
union all select other_token, space_id, 'Research', 'research-scope', array['documents:read','capture:read','capture:write'] from fixture;
insert into public.agent_grants (id, space_id, label, api_token_id, operations, expires_at, scope_kind)
select library, space_id, 'Personal', token, array['documents:read','documents:archive','projects:read','brain:read','highlights:read','capture:read','capture:write','source:read'],
  now() + interval '1 day', 'entire_library' from fixture;

insert into public.documents (space_id, id, kind, title, reading_status)
select space_id, document, 'web', 'Unfiled', 'inbox' from fixture
union all select space_id, gen_random_uuid(), 'web', 'Discarded', 'discarded' from fixture
union all select id, gen_random_uuid(), 'web', 'Other owner', 'archived' from public.spaces where owner_id = (select other_id from fixture);
insert into public.highlights (space_id, id, text, content_hash, provenance)
select space_id, passage, 'Remember this', 'standalone-before-projects', 'unverified' from fixture;
insert into public.notes (space_id, title, slug, body_markdown)
select space_id, 'Unfiled Note', 'unfiled', 'Remember this' from fixture;
insert into public.document_snapshots (space_id,document_id,markdown_content,extracted_with,content_hash)
select space_id, document, 'Private source', 'defuddle', 'source' from fixture;

select set_config('request.jwt.claim.sub', owner_id::text, true) from fixture;
select set_config('request.jwt.claims', jsonb_build_object('sub',owner_id,'role','almetia_agent','grant_id',library)::text, true) from fixture;
set local role almetia_agent;
select is((select array_agg(title) from public.documents),array['Unfiled'],'[control:library-scope] zero Projects and only live Documents in one Space');
select is((select array_agg(highlight_text) from private.library_eligible_highlights(null,null,null,null)),array['Remember this'],'search includes an unfiled passage');
select is((select array_agg(title) from public.notes),array['Unfiled Note'],'an unfiled Note is visible');
select is((select count(*)::int from public.document_snapshots),0,'source text stays hidden when the credential omits the operation');
select lives_ok($$insert into public.capture_events (space_id, grant_id, provider, idempotency_key, payload_digest, payload, fallback_to_inbox)
  select space_id, library, 'web_clip', 'new-link', 'digest', '{}', false from fixture$$,'capture without a Project works for the library');
select is((select count(*)::int from public.capture_events),1,'library clients see their own receipt at zero Projects');
select throws_ok($$update public.documents set reading_status='discarded'$$,'42501',null,'archive excludes discard');
select throws_ok($$update public.documents set brain_status='evergreen'$$,'42501',null,'archive excludes curation');
select throws_ok($$update public.highlights set deleted_at=now()$$,'42501',null,'agents cannot remove passages');
select lives_ok($$update public.documents set reading_status='archived'$$,'a granted agent can archive');
select is((select array_agg(reading_status) from public.documents),array['archived'],'archive changes the visible row');
reset role;

update private.api_tokens set scopes = array_append(scopes, 'source:read') where id = (select token from fixture);
insert into public.projects (space_id,id,name) select space_id, project, 'Created later' from fixture;
insert into public.project_items (space_id,project_id,document_id) select space_id,project,document from fixture;
insert into public.agent_grants (id, space_id, label, api_token_id, operations, expires_at)
select restricted, space_id, 'Research', other_token, array['documents:read','capture:read','capture:write'], now() + interval '1 day' from fixture;
select is((select scope_kind from public.agent_grants where id=(select restricted from fixture)), 'selected_projects','the default remains Project access');
select throws_ok($$insert into public.agent_grant_projects(space_id,grant_id,project_id) select space_id,library,project from fixture$$,
 '23514',null,'a library grant cannot carry Project links');
insert into public.agent_grant_projects(space_id,grant_id,project_id) select space_id,restricted,project from fixture;
set local role almetia_agent;
select is((select array_agg(name) from public.projects),array['Created later'],'a new Project needs no new library consent');
select is((select array_agg(markdown_content) from public.document_snapshots),array['Private source'],'the matching credential admits the Snapshot');
select is((select count(*)::int from private.library_eligible_document_ids(null,null)),1,'library source search respects discard and Space');
select set_config('request.jwt.claims', jsonb_build_object('sub',owner_id,'role','almetia_agent','grant_id',restricted)::text, true) from fixture;
select is((select count(*)::int from public.documents),1,'a legacy grant sees the shared Document');
reset role;
update private.api_tokens set scopes=array['documents:archive','capture:write'] where id=(select other_token from fixture);
set local role almetia_agent;
select is((select count(*)::int from public.documents),1,'archive implies its granted Document read');
select is((select count(*)::int from private.live_agent_scope('capture:read')),1,'capture implies access to its own receipts');
select is((select count(*)::int from private.live_agent_scope('source:read')),0,'implied reads never include source text');
select throws_ok($$insert into public.capture_events (space_id, grant_id, provider, idempotency_key, payload_digest, payload, fallback_to_inbox)
  select space_id, restricted, 'web_clip', 'not-shared', 'digest', '{}', false from fixture$$,'42501',null,'a Project grant requires its destination');
reset role;
delete from public.agent_grant_projects where grant_id=(select restricted from fixture);
set local role almetia_agent;
select is((select count(*)::int from public.documents),0,'removing the final Project never broadens access');
reset role;
update public.agent_grants set revoked_at = now() where id = (select library from fixture);
select set_config('request.jwt.claims', jsonb_build_object('sub',owner_id,'role','almetia_agent','grant_id',library)::text, true) from fixture;
set local role almetia_agent;
select is((select count(*)::int from public.documents),0,'revocation stops library reads');
select is((select count(*)::int from public.capture_events),0,'revocation closes receipts');
reset role;
insert into private.oauth_clients(client_id,name,redirect_uris) values ('grant-scope-check','Library',array['https://example.test/']);
insert into private.oauth_tokens(id,token_hash,client_id,space_id,user_id,scopes,expires_at)
select gen_random_uuid(), 'scope-'||x, 'grant-scope-check',space_id,owner_id,array['capture:read','capture:write'],now()+interval '1 day'
from fixture cross join generate_series(1,2) as x;
insert into public.agent_grants(space_id,oauth_client_id,label,operations,expires_at,scope_kind)
select space_id,'grant-scope-check','Library',array['capture:read','capture:write'],now()+interval '1 day','entire_library' from fixture;
select ok(has_table_privilege('postgres', 'private.oauth_refresh_tokens', 'select'), 'the issuer can inspect a renewal');
select ok(not has_table_privilege(role_name, 'private.oauth_refresh_tokens', 'select,insert,update,delete'),
  role_name || ' cannot read or spend a refresh token')
from unnest(array['authenticated','anon','almetia_agent']) as role_name;
select set_config('request.jwt.claims',jsonb_build_object('sub',owner_id,'role','almetia_agent',
  'grant_id',(select id from public.agent_grants where oauth_client_id='grant-scope-check'),
  'token_id',(select id from private.oauth_tokens where token_hash='scope-1'))::text,true) from fixture;
set local role almetia_agent;
insert into public.capture_events(space_id,grant_id,provider,idempotency_key,payload_digest,payload,fallback_to_inbox)
select space_id,private.current_grant_id(),'web_clip','oauth-commit','digest','{}',false from fixture;
reset role;
update public.capture_events set state='processing',claim_token=gen_random_uuid(),lease_expires_at=now()+interval '5 minutes'
where idempotency_key='oauth-commit' and space_id=(select space_id from fixture);
select is((select public.lock_capture_grant(id,claim_token) from public.capture_events where idempotency_key='oauth-commit' and space_id=(select space_id from fixture)),
  'entire_library','a queued save has the original token');
update private.oauth_tokens set revoked_at=now() where token_hash='scope-1';
select is((select public.lock_capture_grant(id,claim_token) from public.capture_events where idempotency_key='oauth-commit' and space_id=(select space_id from fixture)),
  null,'another token for the same app cannot complete a revoked save');

insert into private.oauth_clients(client_id,name,redirect_uris)
values ('other-reader','Second app',array['https://other.test/']);
insert into public.agent_grants(space_id,oauth_client_id,label,operations,expires_at,scope_kind)
select id,'grant-scope-check','Second Space',array['capture:read'],now()+interval '1 day','entire_library'
from public.spaces where owner_id=(select other_id from fixture)
union all select space_id,'other-reader','Second app',array['capture:read'],now()+interval '1 day','entire_library' from fixture;
insert into private.oauth_refresh_tokens(token_hash,space_id,client_id,access_token_id,grant_id,resource,expires_at)
select 'renew-scope',t.space_id,t.client_id,t.id,g.id,'https://api.test/mcp',g.expires_at
from private.oauth_tokens t join public.agent_grants g on g.space_id=t.space_id and g.oauth_client_id=t.client_id
where t.token_hash='scope-2';
select is((select count(*)::int from private.oauth_refresh_tokens where token_hash='renew-scope'),1,
  '[control:renewal-binding] an access token and its grant share a client and Space');
select throws_ok($$update private.oauth_refresh_tokens set grant_id=(
  select id from public.agent_grants where label='Second Space' and oauth_client_id='grant-scope-check')
  where token_hash='renew-scope'$$,'23503',null,'renewal cannot switch Spaces for the same client');
select throws_ok($$update private.oauth_refresh_tokens set client_id='other-reader',
  grant_id=(select id from public.agent_grants where oauth_client_id='other-reader')
  where token_hash='renew-scope'$$,'23503',null,'a second client cannot use the first access token');
select throws_ok($$insert into private.oauth_codes
  (code_hash,client_id,space_id,user_id,redirect_uri,code_challenge,expires_at,grant_id)
  select 'grant-mismatch','other-reader',space_id,owner_id,'https://other.test/','challenge',now()+interval '1 minute',
    (select grant_id from private.oauth_refresh_tokens where token_hash='renew-scope') from fixture$$,
  '23503',null,'a code cannot use another client grant');
select * from finish();
rollback;
