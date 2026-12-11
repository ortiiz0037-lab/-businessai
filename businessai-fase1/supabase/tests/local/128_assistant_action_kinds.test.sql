-- Assistant action registry (0046). TEST-ONLY, local throw-away database with
-- every migration up to 0046. Schema ak: the six kinds of 0041 behave exactly as
-- before (level 'draft', same permissions, same errors); the kind and its
-- permissions come from public.assistant_action_kinds; kinds of a level that is
-- not enabled yet, disabled kinds and unknown kinds are refused; every listed
-- permission is required; the registry is not reachable from the API; level 5
-- (money, collections, payroll, roles, deletions) cannot be registered.
\set ON_ERROR_STOP 1
set client_min_messages = notice;
create schema ak;
create table ak.ctx (key text primary key, val text not null);
create function ak.id(k text) returns uuid language sql stable as $$ select val::uuid from ak.ctx where key = k $$;
create table ak.failures (msg text);
create function ak.ok(cond boolean, msg text) returns void language plpgsql as $$
begin
  if coalesce(cond, false) then raise notice 'PASS: %', msg;
  else raise notice 'FAIL: %', msg; insert into ak.failures values (msg); end if;
end $$;
create function ak.call(who text, stmt text) returns text language plpgsql as $$
declare r text;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', ak.id(who), 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin execute stmt into r; exception when others then r := 'ERR:' || sqlerrm; end;
  reset role; perform set_config('request.jwt.claims', '', true);
  return r;
end $$;
create function ak.propose(who text, turn text, kind text) returns text language sql as $$
  select ak.call(who, format('select public.assistant_propose(%L, %L, %L, %L)::text', ak.id(turn), kind, 'Propuesta ' || kind, '{}'))
$$;
grant usage on schema ak to authenticated;
grant select on ak.ctx to authenticated;
grant execute on all functions in schema ak to authenticated;
insert into ak.ctx values
  ('owner', 'f6100000-0000-4000-8000-000000000001'), ('member', 'f6100000-0000-4000-8000-000000000003'), ('other', 'f6100000-0000-4000-8000-000000000004'),
  ('A', 'f6200000-0000-4000-8000-000000000001'), ('B', 'f6200000-0000-4000-8000-000000000002'),
  ('cO', 'f6300000-0000-4000-8000-000000000001'), ('cM', 'f6300000-0000-4000-8000-000000000003'), ('cX', 'f6300000-0000-4000-8000-000000000004'),
  ('tO', 'f6400000-0000-4000-8000-000000000001'), ('tM', 'f6400000-0000-4000-8000-000000000003'), ('tX', 'f6400000-0000-4000-8000-000000000004'),
  ('tDone', 'f6400000-0000-4000-8000-000000000009');
insert into auth.users (id, email) select val::uuid, key || '@ak.test' from ak.ctx where key in ('owner', 'member', 'other');
insert into public.companies (id, name, created_by) values (ak.id('A'), 'Asistente A', ak.id('owner')), (ak.id('B'), 'Asistente B', ak.id('other'));
insert into public.company_subscriptions (company_id, stripe_customer_id, stripe_subscription_id, plan, status) values
  (ak.id('A'), 'cus_ak_a', 'sub_ak_a', 'premium', 'active'), (ak.id('B'), 'cus_ak_b', 'sub_ak_b', 'premium', 'active');
insert into public.memberships (company_id, user_id, role) values (ak.id('A'), ak.id('owner'), 'owner'), (ak.id('A'), ak.id('member'), 'member'), (ak.id('B'), ak.id('other'), 'owner');
insert into public.assistant_conversations (id, company_id, user_id, title) values
  (ak.id('cO'), ak.id('A'), ak.id('owner'), 'Cobros'), (ak.id('cM'), ak.id('A'), ak.id('member'), 'Miembro'), (ak.id('cX'), ak.id('B'), ak.id('other'), 'Otra');
-- open turns as the server would start them (0030 signs this; the test inserts directly as the superuser)
insert into public.assistant_turns (id, company_id, conversation_id, user_id) values
  (ak.id('tO'), ak.id('A'), ak.id('cO'), ak.id('owner')), (ak.id('tM'), ak.id('A'), ak.id('cM'), ak.id('member')), (ak.id('tX'), ak.id('B'), ak.id('cX'), ak.id('other'));
insert into public.assistant_turns (id, company_id, conversation_id, user_id, status) values (ak.id('tDone'), ak.id('A'), ak.id('cO'), ak.id('owner'), 'completed');


do $$
declare r text;
begin
  -- the six kinds of 0041, unchanged
  perform ak.ok((select string_agg(kind || ':' || level || ':' || array_to_string(permissions, '+'), ',' order by kind) from public.assistant_action_kinds) =
    'crm_note:draft:crm.manage,crm_task:draft:crm.manage,studio_collection_letter:draft:studio.edit+documents.view,studio_draft:draft:studio.edit,studio_edit:draft:studio.edit,studio_payment_voucher:draft:studio.edit+payables.view',
    'the registry holds the six kinds of 0041 with their level and permissions');
  r := ak.propose('owner', 'tO', 'studio_draft');
  perform ak.ok(r ~ '^[0-9a-f-]{36}$', 'the owner proposes a Studio draft: ' || r);
  perform ak.ok((select level || '/' || status from public.assistant_actions where id = r::uuid) = 'draft/proposed', 'level and status come from the registry');
  perform ak.ok((select detail ->> 'level' from public.assistant_events where action_id = r::uuid and event = 'action_proposed') = 'draft', 'the audit event records kind and level');
  perform ak.ok(ak.propose('owner', 'tO', 'crm_task') ~ '^[0-9a-f-]{36}$', 'the owner proposes a CRM task');
  perform ak.ok(ak.propose('owner', 'tO', 'studio_payment_voucher') ~ '^[0-9a-f-]{36}$', 'the owner proposes a payment voucher');
  perform ak.ok(ak.propose('member', 'tM', 'studio_payment_voucher') like '%FORBIDDEN%', 'a member without payables.view cannot (EVERY permission of the kind is required)');
  perform ak.ok(ak.propose('owner', 'tO', 'pay_bill') like '%ASSISTANT_INVALID%', 'an unknown kind is refused');
  perform ak.ok(ak.propose('owner', 'tM', 'studio_draft') like '%ASSISTANT_NOT_FOUND%', 'not on another user''s turn');
  perform ak.ok(ak.propose('owner', 'tDone', 'studio_draft') like '%ASSISTANT_NOT_FOUND%', 'not on a finished turn');
  perform ak.ok(ak.propose('other', 'tO', 'studio_draft') like '%ASSISTANT_NOT_FOUND%', 'another company cannot use the turn');
  perform ak.ok(ak.call('owner', format('select public.assistant_propose(%L, %L, %L, %L)::text', ak.id('tO'), 'studio_draft', '  ', '{}')) like '%ASSISTANT_INVALID%', 'an empty summary is refused');
  perform ak.ok((select count(*) from public.assistant_actions where conversation_id = ak.id('cO') and status = 'proposed') = 3, 'three proposals pending in the conversation');
  perform ak.ok(ak.propose('owner', 'tO', 'crm_note') ~ '^[0-9a-f-]{36}$', 'a fourth pending proposal is accepted');
  perform ak.ok(ak.propose('owner', 'tO', 'crm_note') ~ '^[0-9a-f-]{36}$', 'a fifth pending proposal is accepted');
  perform ak.ok(ak.propose('owner', 'tO', 'crm_note') like '%ASSISTANT_INVALID%', 'a sixth pending proposal in the conversation is refused (limit 5)');
end $$;

-- a registered kind of a level not enabled yet (write / important), and a disabled kind
insert into public.assistant_action_kinds (kind, module, level, permissions) values ('crm_update_client', 'crm', 'write', array['crm.manage']), ('studio_send_document', 'studio', 'important', array['studio.issue']);
update public.assistant_action_kinds set enabled = false where kind = 'crm_task';
update public.assistant_actions set status = 'cancelled' where conversation_id = ak.id('cO');
do $$ begin
  perform ak.ok(ak.propose('owner', 'tO', 'crm_update_client') like '%ASSISTANT_INVALID%', 'a level-3 (write) kind is refused until its phase enables it');
  perform ak.ok(ak.propose('owner', 'tO', 'studio_send_document') like '%ASSISTANT_INVALID%', 'a level-4 (important) kind is refused until its phase enables it');
  perform ak.ok(ak.propose('owner', 'tO', 'crm_task') like '%ASSISTANT_INVALID%', 'a disabled kind is refused');
  perform ak.ok(ak.propose('owner', 'tO', 'crm_note') ~ '^[0-9a-f-]{36}$', 'the other kinds keep working');
end $$;

-- the registry itself
do $$ declare r text; begin
  begin insert into public.assistant_action_kinds (kind, module, level, permissions) values ('bank_transfer', 'finance', 'screen', array['payables.pay']); r := 'inserted';
  exception when check_violation then r := 'refused'; end;
  perform ak.ok(r = 'refused', 'level 5 (screen-only) cannot be registered: there is no such level');
  begin insert into public.assistant_action_kinds (kind, module, level, permissions) values ('crm_typo', 'crm', 'draft', array['crm.manag']); r := 'inserted';
  exception when others then r := 'refused'; end;
  perform ak.ok(r = 'refused', 'a permission that is not in the catalog is refused');
  begin insert into public.assistant_action_kinds (kind, module, level, permissions) values ('crm_none', 'crm', 'draft', array[]::text[]); r := 'inserted';
  exception when check_violation then r := 'refused'; end;
  perform ak.ok(r = 'refused', 'a kind without permissions is refused');
  begin insert into public.assistant_actions (company_id, conversation_id, user_id, kind, level, summary, payload) values (ak.id('A'), ak.id('cO'), ak.id('owner'), 'pay_bill', 'draft', 'x', '{}'); r := 'inserted';
  exception when foreign_key_violation then r := 'refused'; end;
  perform ak.ok(r = 'refused', 'an action of an unregistered kind cannot exist (foreign key)');
  begin delete from public.assistant_action_kinds where kind = 'studio_draft'; r := 'deleted';
  exception when foreign_key_violation then r := 'refused'; end;
  perform ak.ok(r = 'refused', 'a kind in use cannot be removed');
  perform ak.ok(ak.call('owner', 'select count(*)::text from public.assistant_action_kinds') like 'ERR:%permission denied%', 'signed-in users cannot read the registry');
  perform ak.ok(ak.call('owner', 'update public.assistant_action_kinds set level = ''draft'' returning kind') like 'ERR:%permission denied%', '… nor change it');
  perform ak.ok(ak.call('owner', format('insert into public.assistant_actions (company_id, conversation_id, user_id, kind, level, summary, payload) values (%L, %L, %L, %L, %L, %L, %L) returning id::text',
                ak.id('A'), ak.id('cO'), ak.id('owner'), 'studio_draft', 'draft', 'x', '{}')) like 'ERR:%', 'proposals are still not written directly');
end $$;

do $$ begin
  if exists (select 1 from ak.failures) then raise exception 'ASSISTANT ACTION KINDS TESTS FAILED: %', (select string_agg(msg, '; ') from ak.failures); end if;
  raise notice 'ALL ASSISTANT ACTION KINDS TESTS PASSED';
end $$;
