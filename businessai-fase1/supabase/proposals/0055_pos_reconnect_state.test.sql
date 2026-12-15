-- Tests of the 0055_pos_reconnect_state PROPOSAL. TEST-ONLY: a local throw-away database built by
-- e2e/local-stack/db.sh (0001–0045 + the local seed), then 0055 applied. Never Staging or Production.
--   psql … -d <db> -f supabase/proposals/0055_pos_reconnect_state.sql
--   psql … -d <db> -f supabase/proposals/0055_pos_reconnect_state.test.sql      → ends with 'ALL 0055 TESTS PASSED'
-- Everything runs inside one transaction that is rolled back: the database is left as it was.
\set ON_ERROR_STOP 1
set client_min_messages = notice;
begin;
create schema t55;
create table t55.failures (msg text);
create function t55.ok(cond boolean, msg text) returns void language plpgsql as $$
begin
  if coalesce(cond, false) then raise notice 'PASS: %', msg; else raise notice 'FAIL: %', msg; insert into t55.failures values (msg); end if;
end $$;
-- the server's key (the test plays the server)
select public.pos_set_server_key('t55', encode(convert_to('test-key-for-the-0055-proposal-0123456789', 'UTF8'), 'base64'));
create function t55.mac(msg text) returns text language sql as $$
  select encode(ba_private.hmac_sha256(convert_to('test-key-for-the-0055-proposal-0123456789', 'UTF8'), convert_to(msg, 'UTF8')), 'hex') $$;
-- one signed call of pos_integration_reconnect_required, as the server (who null) or as a signed-in user; '' or the error
create function t55.mark(integration uuid, payload text, who uuid default null, bad_mac boolean default false, fixed_nonce uuid default null) returns text language plpgsql as $$
declare ts bigint := extract(epoch from now())::bigint; n uuid := coalesce(fixed_nonce, gen_random_uuid()); m text; msg text := ''; r jsonb;
begin
  m := t55.mac(concat_ws('|', 'pos_reconnect', 'v1', 't55', integration::text, ts::text, n::text, ba_private.sha_hex(payload)));
  if bad_mac then m := t55.mac('something else'); end if;
  if who is not null then perform set_config('request.jwt.claims', json_build_object('sub', who, 'role', 'authenticated')::text, true); set local role authenticated; end if;
  begin r := public.pos_integration_reconnect_required(integration, payload, 't55', ts, n, m); msg := r::text;
  exception when others then msg := 'ERR ' || sqlerrm; end;
  reset role; perform set_config('request.jwt.claims', '', true);
  return msg;
end $$;
create table t55.ids (k text primary key, id uuid);
insert into public.pos_integrations (company_id, provider, environment, display_name, external_account_id, settings)
values ('e2000000-0000-4000-8000-000000000001', 'square', 'test_double', 'Square', 'M-55', '{}');
insert into t55.ids select 'sq', id from public.pos_integrations where external_account_id = 'M-55';
insert into public.pos_integrations (company_id, provider, environment, display_name, external_account_id, settings)
values ('e2000000-0000-4000-8000-000000000001', 'clover', 'test_double', 'Clover', 'C-55', '{}');
insert into t55.ids select 'cl', id from public.pos_integrations where external_account_id = 'C-55';
insert into public.pos_integrations (company_id, provider, environment, display_name, external_account_id, settings, status)
values ('e2000000-0000-4000-8000-000000000001', 'square', 'test_double', 'Square old', 'M-55-OLD', '{}', 'disconnected');
insert into t55.ids select 'old', id from public.pos_integrations where external_account_id = 'M-55-OLD';
create function t55.id(k text) returns uuid language sql as $$ select id from t55.ids where ids.k = $1 $$;
create function t55.st(k text) returns text language sql as $$ select status || '/' || coalesce(error_code, '-') from public.pos_integrations where id = t55.id($1) $$;
create function t55.logs(k text) returns bigint language sql as $$ select count(*) from public.pos_events where entity = 'pos_integrations' and entity_id = t55.id($1)::text and action = 'reconnect_required' $$;

-- signature
select t55.ok(t55.mark(t55.id('sq'), '{"reason":"refresh_rejected"}', bad_mac => true) like 'ERR POS_SERVER_AUTH%' and t55.st('sq') = 'active/-', 'a wrong signature is refused; nothing changes');
select t55.ok(t55.mark(t55.id('sq'), '{"reason":"bogus"}') like 'ERR POS_RECONNECT_INVALID%', 'an unknown reason is refused');
select t55.ok(t55.mark(t55.id('sq'), 'not json') like 'ERR POS_RECONNECT_INVALID%', 'a payload that is not JSON is refused');
select t55.ok(t55.mark(t55.id('sq'), '["refresh_rejected"]') like 'ERR POS_RECONNECT_INVALID%' and t55.st('sq') = 'active/-', 'a payload that is not an object is refused; still active');
-- scope: Square only, live integrations only, managers only
select t55.ok(t55.mark(t55.id('cl'), '{"reason":"refresh_rejected"}') like 'ERR POS_PROVIDER_UNSUPPORTED%' and t55.st('cl') = 'active/-', 'another POS provider (Clover) is not changed');
select t55.ok(t55.mark(t55.id('old'), '{"reason":"refresh_rejected"}') like 'ERR POS_NOT_FOUND%' and t55.st('old') = 'disconnected/-', 'a disconnected integration is not found');
select t55.ok(t55.mark(gen_random_uuid(), '{"reason":"refresh_rejected"}') like 'ERR POS_NOT_FOUND%', 'an unknown integration is not found');
select t55.ok(t55.mark(t55.id('sq'), '{"reason":"refresh_rejected"}', 'e1000000-0000-4000-8000-000000000003') like 'ERR FORBIDDEN%', 'a signed-in member without pos.manage cannot mark it');
select t55.ok(t55.mark(t55.id('sq'), '{"reason":"refresh_rejected"}', 'e1000000-0000-4000-8000-000000000004') like 'ERR FORBIDDEN%' and t55.st('sq') = 'active/-', 'a user of another company cannot mark it');
-- the mark
select t55.ok(t55.mark(t55.id('sq'), '{"reason":"refresh_rejected"}')::jsonb = '{"status":"login_required","changed":true,"reason":"refresh_rejected"}', 'the server marks it: changed');
select t55.ok(t55.st('sq') = 'login_required/refresh_rejected', 'status login_required with the reason as error_code');
select t55.ok(t55.logs('sq') = 1 and (select details from public.pos_events where entity_id = t55.id('sq')::text and action = 'reconnect_required') = '{"reason":"refresh_rejected","previous_status":"active"}', 'one history entry with the reason and the previous status');
select t55.ok((select count(*) from public.pos_sync_runs where integration_id = t55.id('sq')) = 0, 'no sync run is faked');
select t55.ok(t55.mark(t55.id('sq'), '{"reason":"access_revoked"}')::jsonb = '{"status":"login_required","changed":false,"reason":"refresh_rejected"}' and t55.logs('sq') = 1, 'marking again is idempotent: unchanged, keeps the first reason, not logged twice');
select t55.ok(not exists (select 1 from jsonb_array_elements(
  (select public.pos_integrations_active('square', 't55', x.ts, x.n, t55.mac(concat_ws('|', 'pos_active', 'v1', 't55', 'square', x.ts::text, x.n::text))) from (select extract(epoch from now())::bigint ts, gen_random_uuid() n) x)) e
  where e ->> 'integration_id' = t55.id('sq')::text), 'while it waits, the recovery job does not poll it (pos_integrations_active)');
select t55.ok(t55.mark(t55.id('sq'), '{"reason":"refresh_rejected"}', 'e1000000-0000-4000-8000-000000000001') like '{%', 'the owner (pos.manage) may also call it (signed)');
-- replay of one signature
do $$ declare n uuid := gen_random_uuid(); begin
  perform t55.ok(t55.mark(t55.id('sq'), '{"reason":"refresh_rejected"}', fixed_nonce => n) like '{%' and t55.mark(t55.id('sq'), '{"reason":"refresh_rejected"}', fixed_nonce => n) like 'ERR POS_SERVER_AUTH%', 'a signature cannot be replayed (nonce)');
end $$;
-- leaving the state: a successful renewal (0045) or connecting the same merchant again (0044)
do $$ declare ts bigint := extract(epoch from now())::bigint; n uuid := gen_random_uuid(); p text := '{"token_ciphertext":"renewed-ciphertext-0123456789","key_version":"t1","expires_at":null}'; begin
  perform public.pos_integration_token_update(t55.id('sq'), p, 't55', ts, n, t55.mac(concat_ws('|', 'pos_token', 'v1', 't55', t55.id('sq')::text, ts::text, n::text, ba_private.sha_hex(p))));
end $$;
select t55.ok(t55.st('sq') = 'active/-', 'a successful token renewal makes it active again and clears the reason');
select t55.ok(t55.mark(t55.id('sq'), '{"reason":"access_revoked"}')::jsonb ->> 'changed' = 'true' and t55.st('sq') = 'login_required/access_revoked' and t55.logs('sq') = 2, 'a later loss of access is marked again (access_revoked)');
do $$ declare ts bigint := extract(epoch from now())::bigint; n uuid := gen_random_uuid(); u text := 'e1000000-0000-4000-8000-000000000001';
  p text := '{"provider":"square","environment":"test_double","external_account_id":"M-55","display_name":"Square","token_ciphertext":"reconnect-ciphertext-0123456789","key_version":"t1"}'; r uuid; m text; begin
  m := t55.mac(concat_ws('|', 'pos_connect', 'v1', 't55', u, 'e2000000-0000-4000-8000-000000000001', ts::text, n::text, ba_private.sha_hex(p)));
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true); set local role authenticated;
  r := public.pos_integration_connect('e2000000-0000-4000-8000-000000000001', p, 't55', ts, n, m);
  reset role; perform set_config('request.jwt.claims', '', true);
  perform t55.ok(r = t55.id('sq'), 'reconnecting the same merchant reuses the same integration (history, mappings, cursor kept)');
end $$;
select t55.ok(t55.st('sq') = 'active/-' and (select count(*) from public.pos_integrations where external_account_id = 'M-55') = 1, 'after reconnecting: active, reason cleared, no second integration');
-- grants
select t55.ok(has_function_privilege('anon', 'public.pos_integration_reconnect_required(uuid, text, text, bigint, uuid, text)', 'execute')
  and (select not exists (select 1 from aclexplode(proacl) a where a.grantee = 0) from pg_proc where proname = 'pos_integration_reconnect_required'), 'not granted to PUBLIC; executable through the API like every signed POS function (the signature is the guard)');
select t55.ok((select prosecdef and 'search_path=""' = any(proconfig) from pg_proc where proname = 'pos_integration_reconnect_required'), 'security definer with an empty search_path');

do $$ begin
  if exists (select 1 from t55.failures) then raise exception '0055 TESTS FAILED: %', (select string_agg(msg, ' | ') from t55.failures); end if;
  raise notice 'ALL 0055 TESTS PASSED';
end $$;
rollback;
