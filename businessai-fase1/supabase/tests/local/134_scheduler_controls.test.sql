-- Scheduler controls (draft 0050, on 0048). TEST-ONLY, local throw-away database. Schema sx. Checks that:
--   * a pass marks issued invoices past their due date as overdue (once; drafts, paid, not yet due, quotes and
--     other companies untouched), logs it, posts nothing to the ledger;
--   * a company can pause a job (company.settings.manage only; logged); a paused job is skipped for that company
--     only; resuming brings it back;
--   * "run now" (scheduler_run_company): settings managers only, one company, per-module permission, pauses
--     respected, at most once every 5 minutes, never for another company; no money moved.
\set ON_ERROR_STOP 1
set client_min_messages = notice;
create schema sx;
create table sx.ctx (key text primary key, val text not null);
create function sx.id(k text) returns uuid language sql stable as $$ select val::uuid from sx.ctx where key = k $$;
create table sx.failures (msg text);
create function sx.ok(cond boolean, msg text) returns void language plpgsql as $$
begin
  if coalesce(cond, false) then raise notice 'PASS: %', msg;
  else raise notice 'FAIL: %', msg; insert into sx.failures values (msg); end if;
end $$;
create function sx.call(who text, stmt text) returns text language plpgsql as $$
declare r text;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', sx.id(who), 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin execute stmt into r; exception when others then r := 'ERR:' || sqlerrm; end;
  reset role; perform set_config('request.jwt.claims', '', true);
  return r;
end $$;
create function sx.svc(stmt text) returns text language plpgsql as $$
declare r text;
begin
  perform set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
  set local role service_role;
  begin execute stmt into r; exception when others then r := 'ERR:' || sqlerrm; end;
  reset role; perform set_config('request.jwt.claims', '', true);
  return r;
end $$;
grant usage on schema sx to authenticated, service_role;
grant select on sx.ctx to authenticated, service_role;
grant execute on all functions in schema sx to authenticated, service_role;

insert into sx.ctx values
  ('owner', 'f9100000-0000-4000-8000-000000000001'), ('admin', 'f9100000-0000-4000-8000-000000000002'), ('member', 'f9100000-0000-4000-8000-000000000003'),
  ('other', 'f9100000-0000-4000-8000-000000000004'),
  ('A', 'f9200000-0000-4000-8000-000000000001'), ('B', 'f9200000-0000-4000-8000-000000000002'),
  ('cli', 'f9500000-0000-4000-8000-000000000001'), ('cliB', 'f9500000-0000-4000-8000-000000000002'),
  ('due', 'f9600000-0000-4000-8000-000000000001'), ('due2', 'f9600000-0000-4000-8000-000000000002'), ('notdue', 'f9600000-0000-4000-8000-000000000003'),
  ('draft', 'f9600000-0000-4000-8000-000000000004'), ('quote', 'f9600000-0000-4000-8000-000000000005'), ('dueB', 'f9600000-0000-4000-8000-000000000006'),
  ('late', 'f9600000-0000-4000-8000-000000000007');
insert into auth.users (id, email) select val::uuid, key || '@sx.test' from sx.ctx where key in ('owner', 'admin', 'member', 'other');
insert into public.companies (id, name, created_by) values (sx.id('A'), 'Controles A', sx.id('owner')), (sx.id('B'), 'Controles B', sx.id('other'));
insert into public.company_subscriptions (company_id, stripe_customer_id, stripe_subscription_id, plan, status) values
  (sx.id('A'), 'cus_sx_a', 'sub_sx_a', 'premium', 'active'), (sx.id('B'), 'cus_sx_b', 'sub_sx_b', 'premium', 'active');
insert into public.memberships (company_id, user_id, role) values (sx.id('A'), sx.id('owner'), 'owner'), (sx.id('A'), sx.id('admin'), 'admin'),
  (sx.id('A'), sx.id('member'), 'member'), (sx.id('B'), sx.id('other'), 'owner');
do $$ begin
  perform sx.call('owner', format('select public.ledger_init(%L)::text', sx.id('A')));
  perform sx.call('other', format('select public.ledger_init(%L)::text', sx.id('B')));
end $$;
insert into public.clients (id, company_id, name, email, status) values
  (sx.id('cli'), sx.id('A'), 'Cliente A', 'a@cliente.test', 'active'), (sx.id('cliB'), sx.id('B'), 'Cliente B', 'b@cliente.test', 'active');
insert into public.documents (id, company_id, client_id, document_type, document_number, status, title, issue_date, due_date, subtotal, tax, total, items) values
  (sx.id('due'),    sx.id('A'), sx.id('cli'),  'invoice', 'SX-1', 'sent',  'Vencida',      public.ba_today() - 40, public.ba_today() - 10, 300, 0, 300, '[]'),
  (sx.id('due2'),   sx.id('A'), sx.id('cli'),  'invoice', 'SX-2', 'sent',  'Vencida ayer', public.ba_today() - 30, public.ba_today() - 1,  200, 0, 200, '[]'),
  (sx.id('notdue'), sx.id('A'), sx.id('cli'),  'invoice', 'SX-3', 'sent',  'Vence hoy',    public.ba_today() - 30, public.ba_today(),      100, 0, 100, '[]'),
  (sx.id('draft'),  sx.id('A'), sx.id('cli'),  'invoice', 'SX-4', 'draft', 'Borrador',     public.ba_today() - 30, public.ba_today() - 5,  100, 0, 100, '[]'),
  (sx.id('quote'),  sx.id('A'), sx.id('cli'),  'quote',   'SX-5', 'sent',  'Cotización',   public.ba_today() - 30, public.ba_today() - 5,  100, 0, 100, '[]'),
  (sx.id('dueB'),   sx.id('B'), sx.id('cliB'), 'invoice', 'SXB-1', 'sent', 'Otra',         public.ba_today() - 40, public.ba_today() - 10,  50, 0,  50, '[]');

create table sx.money (n text);
insert into sx.money select (select count(*) from public.payments) || '/' || (select count(*) from public.bill_payments) || '/' || (select count(*) from public.journal_entries where source <> 'invoice');

-- ------------------------------------------------------------- who may change the switches
do $$ begin
  perform sx.ok(sx.call('member', format('select public.scheduler_set_job(%L, %L, false)::text', sx.id('A'), 'invoices_overdue')) like 'ERR:%FORBIDDEN%', 'a member cannot pause a job');
  perform sx.ok(sx.call('other', format('select public.scheduler_set_job(%L, %L, false)::text', sx.id('A'), 'invoices_overdue')) like 'ERR:%FORBIDDEN%', 'another company cannot pause A''s jobs');
  perform sx.ok(sx.call('owner', format('select public.scheduler_set_job(%L, %L, false)::text', sx.id('A'), 'wf_meal_sweep')) like 'ERR:%INVALID_JOB%', 'only company jobs can be paused (not the global ones)');
  perform sx.ok(sx.call('owner', format('select public.scheduler_set_job(%L, %L, false)::text', sx.id('A'), 'reminder_send')) like 'ERR:%INVALID_JOB%', 'reminder sending keeps its own switch (receivables settings)');
  perform sx.ok(not has_function_privilege('anon', 'public.scheduler_set_job(uuid, text, boolean)', 'EXECUTE')
    and not has_function_privilege('anon', 'public.scheduler_run_company(uuid)', 'EXECUTE'), 'anon cannot call the controls');
  perform sx.ok(not has_function_privilege('authenticated', 'public.scheduler_run()', 'EXECUTE'), 'a user still cannot run the global pass');
  perform sx.ok(sx.call('owner', 'select count(*)::text from public.scheduler_settings') = '0', 'every job starts ON (no row needed)');
  perform sx.ok(sx.call('owner', 'insert into public.scheduler_settings (company_id, job, enabled) values (''' || sx.id('A') || ''', ''ar_refresh'', false) returning 1') like 'ERR:%permission denied%',
    'the switches cannot be written directly');
end $$;

-- ------------------------------------------------------------- a pass marks overdue invoices
create table sx.pass (job text, companies integer, items integer, errors integer);
insert into sx.pass select x.job, x.companies, x.items, x.errors
  from (select sx.svc('select json_agg(r)::text from public.scheduler_run() r') as j) s,
       json_to_recordset(s.j::json) as x(run_id uuid, job text, companies integer, items integer, errors integer);
do $$ begin
  perform sx.ok((select count(*) from sx.pass) = 4 and exists (select 1 from sx.pass where job = 'invoices_overdue'), 'a pass reports four jobs, including invoices_overdue');
  perform sx.ok((select coalesce(sum((result ->> 'invoices')::int), 0) from public.scheduler_runs where job = 'invoices_overdue' and company_id in (sx.id('A'), sx.id('B'))) = 3
      and (select count(*) from public.scheduler_runs where job = 'invoices_overdue' and company_id in (sx.id('A'), sx.id('B'))) = 2, 'three invoices of two companies became overdue');
  perform sx.ok((select string_agg(document_number || ':' || status, ',' order by document_number) from public.documents where company_id in (sx.id('A'), sx.id('B'))) = 'SX-1:overdue,SX-2:overdue,SX-3:sent,SX-4:draft,SX-5:sent,SXB-1:overdue',
    'only issued invoices past due changed (due today, draft and quote untouched): ' || (select string_agg(document_number || ':' || status, ',' order by document_number) from public.documents where company_id in (sx.id('A'), sx.id('B'))));
  perform sx.ok((select count(*) from public.receivables_events where action = 'marked_overdue' and company_id in (sx.id('A'), sx.id('B'))) = 3, 'each change is logged in the receivables history');
  perform sx.ok((select count(*) from public.scheduler_runs where job = 'invoices_overdue' and status = 'ok' and trigger = 'cron' and company_id in (sx.id('A'), sx.id('B'))) = 2, 'the run log has one row per company (trigger cron)');
end $$;
delete from sx.pass;
insert into sx.pass select x.job, x.companies, x.items, x.errors
  from (select sx.svc('select json_agg(r)::text from public.scheduler_run() r') as j) s,
       json_to_recordset(s.j::json) as x(run_id uuid, job text, companies integer, items integer, errors integer);
do $$ begin
  perform sx.ok((select count(*) from public.receivables_events where action = 'marked_overdue' and company_id in (sx.id('A'), sx.id('B'))) = 3,
    'a second pass changes nothing');
end $$;

-- ------------------------------------------------------------- pause and resume
insert into public.documents (id, company_id, client_id, document_type, document_number, status, title, issue_date, due_date, subtotal, tax, total, items) values
  (sx.id('late'), sx.id('A'), sx.id('cli'), 'invoice', 'SX-6', 'sent', 'Otra vencida', public.ba_today() - 20, public.ba_today() - 2, 80, 0, 80, '[]');
update public.documents set status = 'sent' where id = sx.id('dueB');  -- maintenance (no user): B has one past-due invoice again
do $$ begin
  perform sx.ok(sx.call('admin', format('select public.scheduler_set_job(%L, %L, false)::text', sx.id('A'), 'invoices_overdue')) = 'false', 'an admin pauses overdue marking for A');
  perform sx.ok((select count(*) from public.scheduler_runs where company_id = sx.id('A') and trigger = 'manual' and actor = sx.id('admin') and result ->> 'setting' = 'paused') = 1, 'the pause is logged with who did it');
  perform sx.ok(sx.call('admin', format('select public.scheduler_set_job(%L, %L, false)::text', sx.id('A'), 'invoices_overdue')) = 'false'
    and (select count(*) from public.scheduler_runs where company_id = sx.id('A') and result ->> 'setting' = 'paused') = 1, 'pausing again changes and logs nothing');
  perform sx.ok(sx.call('owner', 'select string_agg(job || '':'' || enabled, '','') from public.scheduler_settings') = 'invoices_overdue:false', 'the owner sees the switch');
  perform sx.ok(sx.call('member', 'select count(*)::text from public.scheduler_settings') = '0' and sx.call('other', 'select count(*)::text from public.scheduler_settings') = '0',
    'a member and another company do not see A''s switches');
end $$;
select sx.svc('select count(*)::text from public.scheduler_run()');
do $$ begin
  perform sx.ok((select status from public.documents where id = sx.id('late')) = 'sent', 'paused: A''s past-due invoice is left as is');
  perform sx.ok((select status from public.documents where id = sx.id('dueB')) = 'overdue', '… while B (not paused) is still processed');
  perform sx.ok(sx.call('owner', format('select public.scheduler_set_job(%L, %L, true)::text', sx.id('A'), 'invoices_overdue')) = 'true', 'the owner resumes it');
end $$;

-- ------------------------------------------------------------- run now for one company
do $$ begin
  perform sx.ok(sx.call('member', format('select count(*)::text from public.scheduler_run_company(%L)', sx.id('A'))) like 'ERR:%FORBIDDEN%', 'a member cannot run the jobs');
  perform sx.ok(sx.call('other', format('select count(*)::text from public.scheduler_run_company(%L)', sx.id('A'))) like 'ERR:%FORBIDDEN%', 'another company cannot run A''s jobs');
  perform sx.ok(sx.call('owner', format('select string_agg(job || '':'' || status || '':'' || items, '','' order by job) from public.scheduler_run_company(%L)', sx.id('A')))
    = 'ar_refresh:ok:0,invoices_overdue:ok:1,recurring_bills:ok:0', 'the owner runs A''s jobs now: the past-due invoice is marked');
  perform sx.ok((select status from public.documents where id = sx.id('late')) = 'overdue', '… SX-6 is overdue');
  perform sx.ok((select count(*) from public.scheduler_runs where company_id = sx.id('A') and trigger = 'manual' and result ? 'manual_run' and actor = sx.id('owner')) = 3,
    'the manual run is logged per job with who ran it');
  perform sx.ok(sx.call('admin', format('select count(*)::text from public.scheduler_run_company(%L)', sx.id('A'))) like 'ERR:%RATE_LIMITED%', 'a second run within 5 minutes is refused');
end $$;
-- five minutes later, with a job paused and without receivables.manage (a narrowed admin role, test only)
update public.scheduler_runs set created_at = created_at - interval '6 minutes' where company_id = sx.id('A');
delete from public.role_permissions where role = 'admin' and permission_key = 'receivables.manage';
do $$ begin
  perform sx.call('owner', format('select public.scheduler_set_job(%L, %L, false)::text', sx.id('A'), 'recurring_bills'));
  perform sx.ok(sx.call('admin', format('select string_agg(job || '':'' || status, '','' order by job) from public.scheduler_run_company(%L)', sx.id('A')))
    = 'ar_refresh:not_allowed,invoices_overdue:not_allowed,recurring_bills:paused', 'each job runs only if it is ON and the user has its module permission');
end $$;
insert into public.role_permissions (role, permission_key) values ('admin', 'receivables.manage');

-- ------------------------------------------------------------- isolation, log visibility, no money
do $$ begin
  perform sx.ok(sx.call('owner', format('select (public.scheduler_last_pass(%L) is not null)::text', sx.id('A'))) = 'true', 'a settings manager sees when the scheduler last ran');
  perform sx.ok(sx.call('member', format('select public.scheduler_last_pass(%L)::text', sx.id('A'))) like 'ERR:%FORBIDDEN%'
    and sx.call('other', format('select public.scheduler_last_pass(%L)::text', sx.id('A'))) like 'ERR:%FORBIDDEN%', '… a member or another company does not');
  perform sx.ok(sx.call('other', format('select count(*)::text from public.scheduler_runs where company_id = %L', sx.id('A'))) = '0', 'another company cannot read A''s run log');
  perform sx.ok(sx.call('member', 'select count(*)::text from public.scheduler_runs') = '0', 'a member cannot read the run log');
  perform sx.ok((select n from sx.money) = (select count(*) from public.payments) || '/' || (select count(*) from public.bill_payments) || '/' || (select count(*) from public.journal_entries where source <> 'invoice'),
    'no payment, bill payment or ledger entry other than the test''s own invoices was created (overdue posts nothing)');
end $$;

do $$ begin
  if exists (select 1 from sx.failures) then
    raise exception 'SCHEDULER CONTROLS TESTS FAILED: %', (select string_agg(msg, ' | ') from sx.failures);
  end if;
  raise notice 'ALL SCHEDULER CONTROLS TESTS PASSED';
end $$;
