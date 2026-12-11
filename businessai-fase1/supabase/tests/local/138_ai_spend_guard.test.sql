-- AI spend guard of the Preview (0054). TEST-ONLY, local throw-away database with 0001–0045 + 0054 and the Staging
-- marker. Schema sg. Checks: cap 4.50 (CHECK: cannot be raised by UPDATE), worst-case reservation before the call,
-- refusal above the cap (logged), approved models only (empty list = nothing allowed), settle (real cost / release /
-- unsafe stop), expiry of stale reservations charged in full, owner-only resume and model approval, grants
-- (anon / authenticated nothing; service_role reserve / settle / status only), logged fields.
\set ON_ERROR_STOP 1
set client_min_messages = notice;
create schema sg;
create table sg.failures (msg text);
create table sg.passes (msg text);
create function sg.ok(cond boolean, msg text) returns void language plpgsql as $$
begin
  if coalesce(cond, false) then insert into sg.passes values (msg); raise notice 'PASS: %', msg;
  else raise notice 'FAIL: %', msg; insert into sg.failures values (msg); end if;
end $$;
create function sg.err(stmt text) returns text language plpgsql as $$
begin execute stmt; return 'no error'; exception when others then return sqlerrm; end $$;
-- runs a statement as a role (service_role / authenticated / anon); 'ERR:…' on error
create function sg.as_role(r text, stmt text) returns text language plpgsql as $$
declare v text;
begin
  execute format('set local role %I', r);
  begin execute stmt into v; v := coalesce(v, 'NULL'); exception when others then v := 'ERR:' || sqlerrm; end;
  reset role;
  return v;
end $$;
grant usage on schema sg to service_role, authenticated, anon;
grant execute on all functions in schema sg to service_role, authenticated, anon;
grant insert, select on sg.failures, sg.passes to service_role, authenticated, anon;

-- fixed ids
create function sg.co() returns uuid language sql immutable as $$ select 'fa000000-0000-4000-8000-000000000001'::uuid $$;
create function sg.us() returns uuid language sql immutable as $$ select 'fa100000-0000-4000-8000-000000000001'::uuid $$;
create function sg.tu() returns uuid language sql immutable as $$ select 'fa200000-0000-4000-8000-000000000001'::uuid $$;
grant execute on function sg.co(), sg.us(), sg.tu() to service_role, authenticated, anon;

-- 1. state after the migration
select sg.ok((select cap_nanos from ba_private.ai_spend_state) = 4500000000, 'cap is US$4.50 (4 500 000 000 nanos)');
select sg.ok((select allowed_models from ba_private.ai_spend_state) = '{}', 'no model is approved at creation');
select sg.ok(sg.err('update ba_private.ai_spend_state set cap_nanos = 4500000001') like '%ai_spend_state_cap_nanos_check%', 'the cap cannot be raised above US$4.50 by an UPDATE');
select sg.ok(sg.err('insert into ba_private.ai_spend_state (id) values (2)') like '%check%', 'a second state row is refused (one guard)');

-- 2. grants
select sg.ok(sg.as_role('authenticated', $q$select reason from public.ai_spend_reserve(sg.co(), sg.us(), sg.tu(), 'claude-haiku-5-5', 1000)$q$) like 'ERR:permission denied%', 'authenticated cannot reserve');
select sg.ok(sg.as_role('anon', $q$select public.ai_spend_settle(gen_random_uuid(), null, 0, 'x', 0, 0, 0, 0, null)$q$) like 'ERR:permission denied%', 'anon cannot settle');
select sg.ok(sg.as_role('authenticated', $q$select cap_nanos::text from public.ai_spend_status()$q$) like 'ERR:permission denied%', 'authenticated cannot read the status');
select sg.ok(sg.as_role('authenticated', $q$select count(*)::text from ba_private.ai_spend_calls$q$) like 'ERR:permission denied%', 'authenticated cannot read the call log');
select sg.ok(sg.as_role('service_role', $q$select ba_private.ai_spend_resume()::text$q$) like 'ERR:permission denied%', 'service_role cannot resume a stopped guard (owner only)');
select sg.ok(sg.as_role('service_role', $q$select ba_private.ai_spend_allow_models(array['claude-fable-5-2'])::text$q$) like 'ERR:permission denied%', 'service_role cannot approve models (owner only)');
select sg.ok(sg.as_role('service_role', $q$select cap_nanos::text from public.ai_spend_status()$q$) = '4500000000', 'service_role reads the status');

-- 3. no approved model: refused and logged, nothing reserved
select sg.ok(sg.as_role('service_role', $q$select reason from public.ai_spend_reserve(sg.co(), sg.us(), sg.tu(), 'claude-haiku-5-5', 1000)$q$) = 'model_not_allowed', 'a model that is not approved is refused');
select sg.ok((select count(*) from ba_private.ai_spend_calls where status = 'refused' and outcome = 'model_not_allowed' and company_id = sg.co() and user_id = sg.us() and turn_id = sg.tu() and model_requested = 'claude-haiku-5-5') = 1,
  'the refusal is logged with company, user, turn and model');
select sg.ok(sg.err($q$select ba_private.ai_spend_allow_models(array['gpt-x'])$q$) like '%AI_SPEND_INVALID%', 'only claude-* identifiers can be approved');
select ba_private.ai_spend_allow_models(array['claude-haiku-5-5', 'claude-opus-5-5']);

-- 4. reservation, then settle with the real cost
create table sg.ids (k text primary key, id uuid);
grant all on sg.ids to service_role;
insert into sg.ids select 'a', call_id from public.ai_spend_reserve(sg.co(), sg.us(), sg.tu(), 'claude-opus-5-5', 1000000000);   -- US$1.00 worst case
select sg.ok((select status from ba_private.ai_spend_calls where id = (select id from sg.ids where k = 'a')) = 'reserved', 'an approved model under the cap is reserved');
select sg.ok((select remaining_nanos from public.ai_spend_status()) = 3500000000, 'the reservation counts against the cap before the call (3.50 remaining)');
select sg.ok(public.ai_spend_settle((select id from sg.ids where k = 'a'), 'claude-opus-5-5', 50000000, 'ok', 9000, 600, 0, 9000, 'msg_1') = 'settled', 'settle with the real cost (US$0.05)');
select sg.ok((select spent_nanos from public.ai_spend_status()) = 50000000 and (select reserved_nanos from public.ai_spend_status()) = 0, 'spent 0.05, nothing reserved after the settle');
select sg.ok((select concat_ws('|', model_served, cost_nanos, input_tokens, output_tokens, cache_write_tokens, request_id, outcome) from ba_private.ai_spend_calls where id = (select id from sg.ids where k = 'a'))
  = 'claude-opus-5-5|50000000|9000|600|9000|msg_1|ok', 'the log has model served, cost, tokens, request id and result');
select sg.ok(sg.err($q$select public.ai_spend_settle((select id from sg.ids where k = 'a'), 'claude-opus-5-5', 1, 'ok', 0, 0, 0, 0, null)$q$) like '%AI_SPEND_SETTLED%', 'a call cannot be settled twice');

-- 5. a provider rejection is released (not billed)
insert into sg.ids select 'b', call_id from public.ai_spend_reserve(sg.co(), sg.us(), sg.tu(), 'claude-haiku-5-5', 200000000);
select sg.ok(public.ai_spend_settle((select id from sg.ids where k = 'b'), null, 0, 'bad_request', null, null, null, null, null) = 'released', 'a rejected request is released (cost 0)');

-- 6. the cap: worst cases that do not fit are refused, those that fit pass; exact boundary
select sg.ok((select reason from public.ai_spend_reserve(sg.co(), sg.us(), sg.tu(), 'claude-opus-5-5', 4450000001)) = 'budget_exceeded', 'a reservation 1 nano above the remaining budget is refused');
insert into sg.ids select 'c', call_id from public.ai_spend_reserve(sg.co(), sg.us(), sg.tu(), 'claude-opus-5-5', 4450000000);
select sg.ok((select status from ba_private.ai_spend_calls where id = (select id from sg.ids where k = 'c')) = 'reserved', 'a reservation of exactly the remaining budget is accepted');
select sg.ok((select reason from public.ai_spend_reserve(sg.co(), sg.us(), sg.tu(), 'claude-haiku-5-5', 1)) = 'budget_exceeded', 'with the budget fully reserved even 1 nano is refused');
select sg.ok((select count(*) from ba_private.ai_spend_calls where outcome = 'budget_exceeded' and status = 'refused' and reserved_nanos = 0) = 2, 'budget refusals are logged, nothing reserved');
select sg.ok(public.ai_spend_settle((select id from sg.ids where k = 'c'), 'claude-opus-5-5', 100000000, 'ok', 1, 1, 0, 0, null) = 'settled', 'settling frees the unused part of the reservation');
select sg.ok((select remaining_nanos from public.ai_spend_status()) = 4350000000, 'remaining = 4.50 − 0.05 − 0.10');

-- 7. stale reservations (crashed instance) are charged in full; a late settle records the real cost
insert into sg.ids select 'd', call_id from public.ai_spend_reserve(sg.co(), sg.us(), sg.tu(), 'claude-opus-5-5', 300000000);
update ba_private.ai_spend_calls set created_at = now() - interval '16 minutes' where id = (select id from sg.ids where k = 'd');
select sg.ok((select spent_nanos from public.ai_spend_status()) = 450000000, 'a reservation older than 15 minutes counts as spent in full (0.15 + 0.30)');
select sg.ok((select status || '/' || cost_nanos from ba_private.ai_spend_calls where id = (select id from sg.ids where k = 'd')) = 'expired/300000000', 'it is marked expired, charged at its reservation');
select sg.ok(public.ai_spend_settle((select id from sg.ids where k = 'd'), 'claude-opus-5-5', 20000000, 'ok', 1, 1, 0, 0, null) = 'settled', 'a late settle of an expired reservation records the real cost');

-- 8. a real cost above the reservation stops the guard until the owner resumes it
insert into sg.ids select 'e', call_id from public.ai_spend_reserve(sg.co(), sg.us(), sg.tu(), 'claude-haiku-5-5', 1000);
select sg.ok(public.ai_spend_settle((select id from sg.ids where k = 'e'), 'claude-haiku-5-5', 1001, 'ok', 1, 1, 0, 0, null) = 'unsafe', 'a cost above the reservation is UNSAFE');
select sg.ok((select stopped from public.ai_spend_status()) and (select stopped_reason from public.ai_spend_status()) = 'cost_above_reservation', 'the guard is stopped');
select sg.ok((select reason from public.ai_spend_reserve(sg.co(), sg.us(), sg.tu(), 'claude-haiku-5-5', 1000)) = 'stopped', 'while stopped every reservation is refused');
select ba_private.ai_spend_resume();
select sg.ok((select reason from public.ai_spend_reserve(sg.co(), sg.us(), sg.tu(), 'claude-haiku-5-5', 1000)) = 'ok', 'after the owner resumes it, reservations work again');
select sg.ok((select spent_nanos from public.ai_spend_status()) = 50000000 + 100000000 + 20000000 + 1001, 'the unsafe cost stays counted (spend is never forgotten)');

-- 9. invalid input
select sg.ok(sg.err($q$select * from public.ai_spend_reserve(sg.co(), sg.us(), sg.tu(), 'claude-haiku-5-5', 0)$q$) like '%AI_SPEND_INVALID%', 'a zero reservation is refused');
select sg.ok(sg.err($q$select public.ai_spend_settle(gen_random_uuid(), null, 0, 'x', 0, 0, 0, 0, null)$q$) like '%AI_SPEND_NOT_FOUND%', 'settling an unknown call is refused');
select sg.ok(sg.err($q$select public.ai_spend_settle((select id from sg.ids where k = 'a'), null, -1, 'x', 0, 0, 0, 0, null)$q$) like '%AI_SPEND_INVALID%', 'a negative cost is refused');

do $$
declare f integer := (select count(*) from sg.failures); p integer := (select count(*) from sg.passes);
begin
  if f > 0 then raise exception 'AI SPEND GUARD TESTS FAILED: % of %', f, f + p; end if;
  raise notice 'ALL AI SPEND GUARD TESTS PASSED (%)', p;
end $$;
