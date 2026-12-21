begin;
select no_plan();

select ok((select relrowsecurity and relforcerowsecurity from pg_class where oid='public.removal_requests'::regclass),
  '[control:request-isolation] removal requests force row security');
select ok(not has_table_privilege('almetia_agent','public.removal_requests','UPDATE'), 'No agent decision');
select ok(not has_column_privilege('almetia_agent','public.removal_requests','impact','SELECT'), 'No agent impact counts');
select ok(not has_table_privilege('anon','public.removal_requests','SELECT'), 'No public information');

create temp table person as select gen_random_uuid() as owner, gen_random_uuid() as stranger, gen_random_uuid() as token,
  gen_random_uuid() as other_token, gen_random_uuid() as library, gen_random_uuid() as second, gen_random_uuid() as passage;
insert into auth.users (id,email)
select owner,'request@example.test' from person union all select stranger,'other@example.test' from person;
alter table person add column space_id uuid;
update person p set space_id=(select id from public.spaces where owner_id=p.owner);
grant select on person to authenticated,almetia_agent;
insert into private.api_tokens (id,space_id,name,token_hash,scopes)
select token,space_id,'Writer','request-token',array['highlights:read','highlights:write'] from person
union all select other_token,space_id,'Other','other-token',array['highlights:read','highlights:write'] from person;
insert into public.agent_grants (id,space_id,label,api_token_id,operations,expires_at,scope_kind)
select library,space_id,'Writer',token,array['highlights:read','highlights:write'],now()+interval '1 day','entire_library' from person
union all select second,space_id,'Other',other_token,array['highlights:read','highlights:write'],now()+interval '1 day','entire_library' from person;
insert into public.highlights (id,space_id,text,content_hash,provenance)
select passage,space_id,'Test text','request-passage','unverified' from person;

select set_config('request.jwt.claim.sub',owner::text,true),
  set_config('request.jwt.claims',jsonb_build_object('sub',owner,'role','almetia_agent','grant_id',library,'token_id',token)::text,true) from person;
set local role almetia_agent;
insert into public.removal_requests(space_id,grant_id,token_id,operation_id,action)
select space_id,library,token,gen_random_uuid(),jsonb_build_object('kind','delete_highlight','highlightId',passage) from person;
select is((select status from public.removal_requests),'pending','Proposal starts pending');
select is((select count(*) from public.highlights),1::bigint,'Proposal preserves content');
select throws_ok($$update public.removal_requests set status='approved'$$,'42501',null,'No agent approval');
select throws_ok($$select impact from public.removal_requests$$,'42501',null,'No private dependencies');
select set_config('request.jwt.claims',jsonb_build_object('sub',owner,'role','almetia_agent','grant_id',second,'token_id',other_token)::text,true) from person;
select is((select count(id) from public.removal_requests),0::bigint,'Another client cannot read the decision');
reset role;
select set_config('request.jwt.claim.sub',stranger::text,true),
  set_config('request.jwt.claims',jsonb_build_object('sub',stranger,'role','authenticated')::text,true) from person;
set local role authenticated;
select is((select count(*) from public.removal_requests),0::bigint,'Another Space cannot read requests');
reset role;
select set_config('request.jwt.claim.sub',owner::text,true),
  set_config('request.jwt.claims',jsonb_build_object('sub',owner,'role','authenticated')::text,true) from person;
set local role authenticated;
select is((select impact->>'highlightCount' from public.removal_requests),'1','Owner can inspect the impact');
select ok((select impact::text not like '%Test text%' from public.removal_requests),'Snapshot stores no passage text');
select * from finish();
rollback;
