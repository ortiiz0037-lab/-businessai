-- Two-factor authentication in the database (draft 0052). TEST-ONLY, local throw-away database with every migration
-- up to 0045 plus draft 0052. Schema mf. Checks that:
--   * a user WITH a verified factor whose session only passed the password (aal1) is a member of no company:
--     the helpers answer false, RLS hides every row, writes are refused, module functions refuse;
--   * the same user after the second factor (aal2) works exactly as before; isolation between companies unchanged;
--   * a user without a factor, or with an unverified one, is unaffected at aal1;
--   * mfa_session_status() reports factor / level to a signed-in user only; the internal check is not callable;
--   * account-level functions (ownership, leaving, deletion request, new company, invitations, employee link) and
--     employee self-service refuse a password-only session; every company/user table has the restrictive policy.
\set ON_ERROR_STOP 1
set client_min_messages = notice;
create schema mf;
create table mf.ctx (key text primary key, val text not null);
create function mf.id(k text) returns uuid language sql stable as $$ select val::uuid from mf.ctx where key = k $$;
create table mf.failures (msg text);
create table mf.passes (msg text);
create function mf.ok(cond boolean, msg text) returns void language plpgsql as $$
begin
  if coalesce(cond, false) then insert into mf.passes values (msg); raise notice 'PASS: %', msg;
  else raise notice 'FAIL: %', msg; insert into mf.failures values (msg); end if;
end $$;
-- runs a statement as a signed-in user with the given assurance level (null who = anon)
create function mf.call(who text, aal text, stmt text) returns text language plpgsql as $$
declare r text;
begin
  if who is null then perform set_config('request.jwt.claims', '{"role":"anon"}', true); set local role anon;
  else perform set_config('request.jwt.claims', json_build_object('sub', mf.id(who), 'role', 'authenticated', 'aal', aal)::text, true); set local role authenticated; end if;
  begin execute stmt into r; exception when others then r := 'ERR:' || sqlerrm; end;
  reset role; perform set_config('request.jwt.claims', '', true);
  return r;
end $$;
grant usage on schema mf to authenticated, anon;
grant select on mf.ctx to authenticated, anon;
grant execute on all functions in schema mf to authenticated, anon;
insert into mf.ctx values
  ('owner', 'f9500000-0000-4000-8000-000000000001'), ('member', 'f9500000-0000-4000-8000-000000000002'), ('pending', 'f9500000-0000-4000-8000-000000000003'),
  ('other', 'f9500000-0000-4000-8000-000000000004'), ('emp', 'f9500000-0000-4000-8000-000000000005'),
  ('E', 'f9700000-0000-4000-8000-000000000001'), ('A', 'f9600000-0000-4000-8000-000000000001'), ('B', 'f9600000-0000-4000-8000-000000000002');
insert into auth.users (id, email) select val::uuid, key || '@mf.test' from mf.ctx where key in ('owner', 'member', 'pending', 'other', 'emp');
insert into public.companies (id, name, created_by) values (mf.id('A'), 'MFA A', mf.id('owner')), (mf.id('B'), 'MFA B', mf.id('other'));
insert into public.company_subscriptions (company_id, stripe_customer_id, stripe_subscription_id, plan, status) values
  (mf.id('A'), 'cus_mf_a', 'sub_mf_a', 'premium', 'active'), (mf.id('B'), 'cus_mf_b', 'sub_mf_b', 'premium', 'active');
insert into public.memberships (company_id, user_id, role) values (mf.id('A'), mf.id('owner'), 'owner'), (mf.id('A'), mf.id('member'), 'member'),
  (mf.id('A'), mf.id('pending'), 'admin'), (mf.id('B'), mf.id('other'), 'owner'), (mf.id('A'), mf.id('emp'), 'member');
-- "emp" is a member linked to their own employee record (self-service) and also has a verified factor
insert into public.employees (id, company_id, first_name, last_name, user_id) values (mf.id('E'), mf.id('A'), 'Emp', 'MFA', mf.id('emp'));
insert into public.clients (company_id, name, status) values (mf.id('A'), 'Cliente MFA', 'active'), (mf.id('B'), 'Cliente B', 'active');
-- the owner and the other company's owner turned MFA on; "pending" started enrolling but never verified
insert into auth.mfa_factors (user_id, friendly_name, status) values (mf.id('owner'), 'Teléfono', 'verified'), (mf.id('other'), 'Teléfono', 'verified'), (mf.id('pending'), 'Teléfono', 'unverified'),
  (mf.id('emp'), 'Teléfono', 'verified');

do $$
declare A uuid := mf.id('A'); r text; q text := format('select count(*)::text from public.clients where company_id = %L', mf.id('A'));
begin
  -- with a factor, password only (aal1)
  perform mf.ok(mf.call('owner', 'aal1', format('select public.has_permission(%L, %L)::text', A, 'clients.view')) = 'false', 'aal1 with a verified factor: has_permission is false');
  perform mf.ok(mf.call('owner', 'aal1', format('select public.is_company_member(%L)::text', A)) = 'false', '… is_company_member is false');
  perform mf.ok(mf.call('owner', 'aal1', format('select public.has_company_role(%L, array[%L])::text', A, 'owner')) = 'false', '… has_company_role is false');
  perform mf.ok(mf.call('owner', 'aal1', q) = '0', '… RLS hides the company''s clients');
  perform mf.ok(mf.call('owner', 'aal1', format('insert into public.clients (company_id, name, status) values (%L, %L, %L) returning id::text', A, 'Intruso', 'active')) like 'ERR:%', '… a write is refused');
  perform mf.ok(mf.call('owner', null, q) = '0', '… and a session with no aal claim is treated as aal1');
  perform mf.ok((select count(*) from public.clients where name = 'Intruso') = 0, '… nothing was written');
  -- the same user after the second factor
  perform mf.ok(mf.call('owner', 'aal2', format('select public.has_permission(%L, %L)::text', A, 'clients.view')) = 'true', 'aal2: has_permission works as before');
  perform mf.ok(mf.call('owner', 'aal2', q) = '1', 'aal2: the company''s clients are visible');
  perform mf.ok(mf.call('owner', 'aal2', format('insert into public.clients (company_id, name, status) values (%L, %L, %L) returning name', A, 'Con MFA', 'active')) = 'Con MFA', 'aal2: writes work');
  perform mf.ok(mf.call('owner', 'aal2', format('select count(*)::text from public.clients where company_id = %L', mf.id('B'))) = '0', 'aal2: company B stays invisible (isolation unchanged)');
  perform mf.ok(mf.call('other', 'aal1', format('select count(*)::text from public.clients where company_id = %L', mf.id('B'))) = '0'
            and mf.call('other', 'aal2', format('select count(*)::text from public.clients where company_id = %L', mf.id('B'))) = '1', 'company B''s owner: the same rule for its own company');
  -- without a factor, or with an unverified one: unaffected
  perform mf.ok(mf.call('member', 'aal1', q) = '2' and mf.call('member', 'aal1', format('select public.is_company_member(%L)::text', A)) = 'true', 'no factor: aal1 works as before');
  perform mf.ok(mf.call('pending', 'aal1', q) = '2', 'an unverified factor does not lock the user out');
  -- status function and grants
  perform mf.ok(mf.call('owner', 'aal1', 'select has_factor::text || ''/'' || session_level from public.mfa_session_status()') = 'true/aal1', 'mfa_session_status: factor and level of the session (aal1)');
  perform mf.ok(mf.call('owner', 'aal2', 'select has_factor::text || ''/'' || session_level from public.mfa_session_status()') = 'true/aal2', 'mfa_session_status: aal2 after the second factor');
  perform mf.ok(mf.call('member', 'aal1', 'select has_factor::text from public.mfa_session_status()') = 'false', 'mfa_session_status: no factor');
  perform mf.ok(mf.call(null, null, 'select count(*)::text from public.mfa_session_status()') like 'ERR:%permission denied%', 'mfa_session_status: not callable without a session');
  perform mf.ok(mf.call('owner', 'aal2', 'select ba_private.mfa_ok()::text') like 'ERR:%', 'the internal check is not callable by API roles');
  perform mf.ok(not has_function_privilege('anon', 'public.has_permission(uuid, text)', 'execute'), 'the helpers keep their grants (never anon)');
  -- account-level functions that do not go through the helpers (review of every SECURITY DEFINER function
  -- callable by authenticated): a password-only session cannot use them either
  -- (each call runs first, then the state check: AND operands have no guaranteed evaluation order)
  r := mf.call('owner', 'aal1', format('select public.transfer_ownership(%L, %L)::text', A, mf.id('pending')));
  perform mf.ok(r like 'ERR:MFA_REQUIRED%' and (select role from public.memberships where company_id = A and user_id = mf.id('owner')) = 'owner', 'aal1: transfer_ownership refused (MFA_REQUIRED), owner unchanged');
  r := mf.call('emp', 'aal1', format('select public.leave_company(%L)::text', A));
  perform mf.ok(r like 'ERR:MFA_REQUIRED%' and exists (select 1 from public.memberships where company_id = A and user_id = mf.id('emp')), 'aal1: leave_company refused, membership kept');
  r := mf.call('emp', 'aal1', 'select public.account_deletion_request(''x'')::text');
  perform mf.ok(r like 'ERR:MFA_REQUIRED%' and not exists (select 1 from public.account_deletion_requests where user_id = mf.id('emp')), 'aal1: account_deletion_request refused, nothing requested');
  r := mf.call('emp', 'aal1', 'select public.create_company(''Intrusa'')::text');
  perform mf.ok(r like 'ERR:MFA_REQUIRED%' and not exists (select 1 from public.companies where name = 'Intrusa'), 'aal1: create_company refused');
  perform mf.ok(mf.call('emp', 'aal1', 'select public.claim_employee_access(repeat(''a'', 64))::text') like 'ERR:MFA_REQUIRED%', 'aal1: claim_employee_access refused');
  perform mf.ok(mf.call('emp', 'aal1', 'select public.accept_invitation(repeat(''a'', 64))::text') like 'ERR:MFA_REQUIRED%', 'aal1: accept_invitation refused');
  insert into public.account_deletion_requests (user_id, status) values (mf.id('emp'), 'pending');
  r := coalesce(mf.call('emp', 'aal1', 'select public.account_deletion_cancel()::text'), 'ok');
  perform mf.ok(r not like 'ERR:%' and (select status from public.account_deletion_requests where user_id = mf.id('emp')) = 'pending', 'aal1: account_deletion_cancel changes nothing');
  -- employee self-service (own employee row, punches, shifts, contacts…) is keyed on user_id, not on the helpers
  perform mf.ok(mf.call('emp', 'aal1', format('select public.wf_is_self(%L)::text', mf.id('E'))) = 'false', 'aal1: wf_is_self is false');
  perform mf.ok(mf.call('emp', 'aal1', 'select count(*)::text from public.employees') = '0', 'aal1: the own employee row is hidden');
  perform mf.ok(mf.call('emp', 'aal1', 'select count(*)::text from public.account_deletion_requests') = '0', 'aal1: own deletion request hidden');
  perform mf.ok(mf.call('emp', 'aal1', format('select coalesce(public.payables_role(%L), ''none'')', A)) = 'none', 'aal1: payables_role is empty');
  perform mf.ok(mf.call('emp', 'aal2', format('select public.wf_is_self(%L)::text', mf.id('E'))) = 'true'
            and mf.call('emp', 'aal2', 'select count(*)::text from public.employees') = '1'
            and mf.call('emp', 'aal2', 'select count(*)::text from public.account_deletion_requests') = '1'
            and mf.call('emp', 'aal2', format('select public.payables_role(%L)', A)) = 'member', 'aal2: self-service, own request and role visible as before');
  -- (the call runs first, then the check: AND operands have no guaranteed evaluation order)
  r := coalesce(mf.call('emp', 'aal2', 'select public.account_deletion_cancel()::text'), 'ok');
  perform mf.ok(r not like 'ERR:%' and (select status from public.account_deletion_requests where user_id = mf.id('emp')) = 'cancelled', 'aal2: account_deletion_cancel works');
  r := coalesce(mf.call('emp', 'aal2', format('select public.leave_company(%L)::text', A)), 'ok');
  perform mf.ok(r not like 'ERR:%' and not exists (select 1 from public.memberships where company_id = A and user_id = mf.id('emp')), 'aal2: leave_company works');
  -- every table that holds company or user data carries the restrictive MFA policy (defence in depth)
  perform mf.ok((select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
                 where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity
                   and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname in ('company_id', 'user_id') and not a.attisdropped)
                   and not exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname
                                     and p.policyname = 'ba_mfa_required' and p.permissive = 'RESTRICTIVE')) = 0,
            'every public table with company_id / user_id has the restrictive ba_mfa_required policy');
  perform mf.ok(mf.call('member', 'aal1', q) = '2', 'the restrictive policy leaves users without a factor unaffected');
  -- the owner turns the factor off (Supabase Auth requires aal2 for that): aal1 works again
  delete from auth.mfa_factors where user_id = mf.id('owner');
  perform mf.ok(mf.call('owner', 'aal1', q) = '2', 'after removing the factor, aal1 works again');
end $$;

do $$ begin
  if exists (select 1 from mf.failures) then
    raise exception 'MFA TESTS FAILED: %', (select string_agg(msg, ' | ') from mf.failures);
  end if;
  raise notice 'ALL MFA TESTS PASSED (%)', (select count(*) from mf.passes);
end $$;
