-- Scheduler (draft 0048). TEST-ONLY, local throw-away database with every migration up to 0045 plus draft 0048.
-- Schema sc. Checks that:
--   * only the scheduler (no signed-in user) can run a pass, claim reminders or report a result;
--   * recurring expenses become bills once per period (a second pass creates nothing), auto_submit only submits
--     for approval (never approves or pays), and a user's «Generar» still works and still needs payables.manage;
--   * collection reminders are queued for companies with reminders on; automatic sending starts OFF, is changed
--     only with receivables.manage, claims each reminder once (lease, skip locked), cancels paid invoices,
--     records sent / failed with attempts, stops after 3 attempts;
--   * a failing company is recorded and does not stop the others; the run log is read only by who manages the
--     company settings of that company; no payment, bill payment or ledger entry is created by a pass.
\set ON_ERROR_STOP 1
set client_min_messages = notice;
create schema sc;
create table sc.ctx (key text primary key, val text not null);
create function sc.id(k text) returns uuid language sql stable as $$ select val::uuid from sc.ctx where key = k $$;
create table sc.failures (msg text);
create function sc.ok(cond boolean, msg text) returns void language plpgsql as $$
begin
  if coalesce(cond, false) then raise notice 'PASS: %', msg;
  else raise notice 'FAIL: %', msg; insert into sc.failures values (msg); end if;
end $$;
create function sc.call(who text, stmt text) returns text language plpgsql as $$
declare r text;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', sc.id(who), 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin execute stmt into r; exception when others then r := 'ERR:' || sqlerrm; end;
  reset role; perform set_config('request.jwt.claims', '', true);
  return r;
end $$;
-- the scheduler: service_role, no user
create function sc.svc(stmt text) returns text language plpgsql as $$
declare r text;
begin
  perform set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
  set local role service_role;
  begin execute stmt into r; exception when others then r := 'ERR:' || sqlerrm; end;
  reset role; perform set_config('request.jwt.claims', '', true);
  return r;
end $$;
grant usage on schema sc to authenticated, service_role;
grant select on sc.ctx to authenticated, service_role;
grant execute on all functions in schema sc to authenticated, service_role;

insert into sc.ctx values
  ('owner', 'f8100000-0000-4000-8000-000000000001'), ('member', 'f8100000-0000-4000-8000-000000000003'), ('other', 'f8100000-0000-4000-8000-000000000004'),
  ('A', 'f8200000-0000-4000-8000-000000000001'), ('B', 'f8200000-0000-4000-8000-000000000002'),
  ('venA', 'f8300000-0000-4000-8000-000000000001'), ('venB', 'f8300000-0000-4000-8000-000000000002'),
  ('cli', 'f8500000-0000-4000-8000-000000000001'), ('cliNoMail', 'f8500000-0000-4000-8000-000000000002'), ('cliB', 'f8500000-0000-4000-8000-000000000003'),
  ('inv1', 'f8600000-0000-4000-8000-000000000001'), ('inv2', 'f8600000-0000-4000-8000-000000000002'), ('inv3', 'f8600000-0000-4000-8000-000000000003'),
  ('invB', 'f8600000-0000-4000-8000-000000000004');
insert into auth.users (id, email) select val::uuid, key || '@sc.test' from sc.ctx where key in ('owner', 'member', 'other');
insert into public.companies (id, name, created_by) values (sc.id('A'), 'Programador A', sc.id('owner')), (sc.id('B'), 'Programador B', sc.id('other'));
insert into public.company_subscriptions (company_id, stripe_customer_id, stripe_subscription_id, plan, status) values
  (sc.id('A'), 'cus_sc_a', 'sub_sc_a', 'premium', 'active'), (sc.id('B'), 'cus_sc_b', 'sub_sc_b', 'premium', 'active');
insert into public.memberships (company_id, user_id, role) values (sc.id('A'), sc.id('owner'), 'owner'), (sc.id('A'), sc.id('member'), 'member'), (sc.id('B'), sc.id('other'), 'owner');
do $$ begin
  perform sc.call('owner', format('select public.ledger_init(%L)::text', sc.id('A')));
  perform sc.call('owner', format('select public.payables_init(%L)::text', sc.id('A')));
  perform sc.call('other', format('select public.ledger_init(%L)::text', sc.id('B')));
  perform sc.call('other', format('select public.payables_init(%L)::text', sc.id('B')));
end $$;
insert into public.vendors (id, company_id, name) values (sc.id('venA'), sc.id('A'), 'Renta A'), (sc.id('venB'), sc.id('B'), 'Renta B');
-- monthly rent, started 2 months + a few days ago: 3 periods are due today; auto_submit on
insert into public.recurring_expenses (company_id, vendor_id, category_id, description, amount_cents, frequency, start_date, due_days, auto_submit)
select sc.id('A'), sc.id('venA'), (select id from public.expense_categories where company_id = sc.id('A') order by name limit 1), 'Renta local', 120000, 'monthly',
       (public.ba_today() - interval '2 months')::date, 10, true;
-- company B: a weekly expense not submitted automatically
insert into public.recurring_expenses (company_id, vendor_id, category_id, description, amount_cents, frequency, start_date, due_days, auto_submit)
select sc.id('B'), sc.id('venB'), (select id from public.expense_categories where company_id = sc.id('B') order by name limit 1), 'Limpieza', 5000, 'weekly',
       public.ba_today() - 3, 0, false;

-- receivables: three open invoices of A (two clients, one without e-mail), one of B
insert into public.clients (id, company_id, name, email, status) values
  (sc.id('cli'), sc.id('A'), 'Cliente Uno', 'uno@cliente.test', 'active'), (sc.id('cliNoMail'), sc.id('A'), 'Sin Correo', null, 'active'),
  (sc.id('cliB'), sc.id('B'), 'Cliente B', 'b@cliente.test', 'active');
insert into public.documents (id, company_id, client_id, document_type, document_number, status, title, issue_date, due_date, subtotal, tax, total, items) values
  (sc.id('inv1'), sc.id('A'), sc.id('cli'), 'invoice', 'SC-1', 'sent', 'Uno', public.ba_today() - 40, public.ba_today() - 10, 300, 0, 300, '[]'),
  (sc.id('inv2'), sc.id('A'), sc.id('cli'), 'invoice', 'SC-2', 'sent', 'Dos', public.ba_today() - 40, public.ba_today() - 10, 200, 0, 200, '[]'),
  (sc.id('inv3'), sc.id('A'), sc.id('cliNoMail'), 'invoice', 'SC-3', 'sent', 'Tres', public.ba_today() - 40, public.ba_today() - 10, 100, 0, 100, '[]'),
  (sc.id('invB'), sc.id('B'), sc.id('cliB'), 'invoice', 'SCB-1', 'sent', 'Otra', public.ba_today() - 40, public.ba_today() - 10, 50, 0, 50, '[]');
do $$ begin
  -- reminders on in A at +10 days after due (= today); B leaves them off
  perform sc.call('owner', format('select public.ar_save_settings(%L, true, %L::integer[], %L, %L, %L, null, null)::text', sc.id('A'), '{10}', 'es', 'Programador A', 'cobros@a.test'));
end $$;

create table sc.money (n text);
insert into sc.money select (select count(*) from public.payments) || '/' || (select count(*) from public.bill_payments) || '/' || (select count(*) from public.journal_entries where source in ('bill', 'bill_payment', 'payroll', 'payroll_payment'));

-- ------------------------------------------------------------- only the scheduler
do $$ begin
  perform sc.ok(sc.call('owner', 'select count(*)::text from public.scheduler_run()') like 'ERR:%permission denied%', 'a user cannot run the scheduler');
  perform sc.ok(sc.call('owner', 'select count(*)::text from public.scheduler_claim_reminders(10)') like 'ERR:%permission denied%', 'a user cannot claim reminders');
  perform sc.ok(sc.call('owner', format('select public.scheduler_reminder_result(%L, true)::text', gen_random_uuid())) like 'ERR:%permission denied%', 'a user cannot report a send');
  perform sc.ok(not has_function_privilege('anon', 'public.scheduler_run()', 'EXECUTE'), 'anon cannot run it either');
  perform sc.ok(sc.call('owner', format('select count(*)::text from public.collection_settings where company_id = %L and not auto_send', sc.id('A'))) = '1',
    'automatic sending starts OFF even with reminders on');
end $$;

-- ------------------------------------------------------------- one pass
create table sc.pass (job text, companies integer, items integer, errors integer);
insert into sc.pass select x.job, x.companies, x.items, x.errors
  from (select sc.svc('select json_agg(r)::text from public.scheduler_run() r') as j) s,
       json_to_recordset(s.j::json) as x(run_id uuid, job text, companies integer, items integer, errors integer);
do $$ begin
  perform sc.ok((select count(*) from sc.pass) = 3, 'a pass reports its three jobs: ' || coalesce((select string_agg(job || '=' || items || '/' || errors, ', ') from sc.pass), 'none'));
  perform sc.ok((select items from sc.pass where job = 'recurring_bills') = 4 and (select errors from sc.pass where job = 'recurring_bills') = 0,
    'recurring: 3 monthly periods of A and 1 weekly period of B become bills');
  perform sc.ok((select count(*) from public.bills where company_id = sc.id('A') and recurring_id is not null and status = 'pending_approval' and submitted_by is null) = 3,
    'A (auto_submit): the bills are submitted for APPROVAL by the system (not approved, not paid)');
  perform sc.ok((select count(*) from public.bills where company_id = sc.id('B') and status = 'draft') = 1, 'B (no auto_submit): the bill stays a draft');
  perform sc.ok((select next_date from public.recurring_expenses where company_id = sc.id('A')) > public.ba_today(), 'the template moves to its next period');
  perform sc.ok((select count(*) from public.payables_events where company_id = sc.id('A') and action = 'submitted' and details->>'by' = 'scheduler') = 3,
    'each automatic submission is audited as done by the scheduler');
  perform sc.ok((select items from sc.pass where job = 'ar_refresh') = 3, 'collections: 3 reminders of A queued (B has reminders off)');
  perform sc.ok((select count(*) from public.collection_reminders where company_id = sc.id('A') and status = 'no_email') = 1, 'the invoice of a client without e-mail is queued as no_email');
  perform sc.ok((select count(*) from public.collection_reminders where company_id = sc.id('B')) = 0, 'nothing is queued for B');
  perform sc.ok((select count(*) from public.scheduler_runs where job = 'wf_meal_sweep' and status = 'ok') = 1, 'the workforce sweep ran');
end $$;

-- a second pass creates nothing new
delete from sc.pass;
insert into sc.pass select x.job, x.companies, x.items, x.errors
  from (select sc.svc('select json_agg(r)::text from public.scheduler_run() r') as j) s,
       json_to_recordset(s.j::json) as x(run_id uuid, job text, companies integer, items integer, errors integer);
do $$ begin
  perform sc.ok(coalesce((select items from sc.pass where job = 'recurring_bills'), 0) = 0 and (select count(*) from public.bills where recurring_id is not null) = 4,
    'a second pass creates no bill twice');
  perform sc.ok((select items from sc.pass where job = 'ar_refresh') = 0 and (select count(*) from public.collection_reminders) = 3, 'a second pass queues no reminder twice');
end $$;

-- ------------------------------------------------------------- the user path still works and still needs the permission
do $$ begin
  perform sc.ok(sc.call('member', format('select public.recurring_generate(%L)::text', sc.id('A'))) like 'ERR:%FORBIDDEN%', 'a member without payables.manage cannot generate');
  perform sc.ok(sc.call('owner', format('select public.recurring_generate(%L)::text', sc.id('A'))) = '0', 'the owner''s «Generar» still works (nothing due now)');
  perform sc.ok(sc.call('other', format('select public.recurring_generate(%L)::text', sc.id('A'))) like 'ERR:%FORBIDDEN%', 'another company cannot generate A''s bills');
end $$;

-- ------------------------------------------------------------- automatic sending
do $$ begin
  perform sc.ok(sc.svc('select count(*)::text from public.scheduler_claim_reminders(10)') = '0', 'with auto_send OFF nothing is claimed');
  perform sc.ok(sc.call('member', format('select public.ar_set_auto_send(%L, true)::text', sc.id('A'))) like 'ERR:%FORBIDDEN%', 'a member cannot turn automatic sending on');
  perform sc.ok(sc.call('other', format('select public.ar_set_auto_send(%L, true)::text', sc.id('A'))) like 'ERR:%FORBIDDEN%', 'nor another company');
  perform sc.ok(sc.call('owner', format('select public.ar_set_auto_send(%L, true)::text', sc.id('A'))) not like 'ERR:%', 'the owner turns it on');
  perform sc.ok(exists (select 1 from public.receivables_events where company_id = sc.id('A') and action = 'auto_send_on'), 'turning it on is audited');
end $$;
-- inv2 is paid meanwhile: its reminder is cancelled, not sent
select sc.call('owner', format('select public.record_payment(%L, %L, 200, null, null)::text', sc.id('A'), sc.id('inv2')));
insert into public.payments (company_id, document_id, amount, created_by)
  select sc.id('A'), sc.id('inv2'), 200, sc.id('owner') where not exists (select 1 from public.payments where document_id = sc.id('inv2'));
create table sc.claim (reminder_id uuid, document_id uuid, to_email text, document_number text, balance_cents bigint, company_name text, sender_name text);
insert into sc.claim select x.reminder_id, x.document_id, x.to_email, x.document_number, x.balance_cents, x.company_name, x.sender_name
  from (select sc.svc('select coalesce(json_agg(r), ''[]'')::text from public.scheduler_claim_reminders(10) r') as j) s,
       json_to_recordset(s.j::json) as x(reminder_id uuid, document_id uuid, to_email text, document_number text, balance_cents bigint, company_name text, sender_name text);
do $$ begin
  perform sc.ok((select count(*) from sc.claim) = 1 and (select document_number from sc.claim) = 'SC-1' and (select balance_cents from sc.claim) = 30000
    and (select to_email from sc.claim) = 'uno@cliente.test' and (select sender_name from sc.claim) = 'Programador A',
    'claim: only the open invoice with an address (SC-1, 300.00 to uno@cliente.test)');
  perform sc.ok((select status from public.collection_reminders where document_id = sc.id('inv2')) = 'cancelled', 'the reminder of the invoice paid meanwhile is cancelled');
  perform sc.ok((select status from public.collection_reminders where document_id = sc.id('inv3')) = 'no_email', 'the one without address is left for the user');
  perform sc.ok(sc.svc('select count(*)::text from public.scheduler_claim_reminders(10)') = '0', 'a claimed reminder is not claimed again by another pass (lease)');
  perform sc.ok(sc.svc(format('select public.scheduler_reminder_result(%L, false, %L)::text', (select reminder_id from sc.claim), 'http_503')) not like 'ERR:%', 'a failed send is reported');
  perform sc.ok((select status || '/' || attempts || '/' || coalesce(last_error, '') from public.collection_reminders where document_id = sc.id('inv1')) = 'failed/1/http_503', '… failed, 1 attempt, error kept');
end $$;
-- the next pass retries it, then it is sent once
delete from sc.claim;
insert into sc.claim select x.reminder_id, x.document_id, null, null, null, null, null
  from (select sc.svc('select coalesce(json_agg(r), ''[]'')::text from public.scheduler_claim_reminders(10) r') as j) s,
       json_to_recordset(s.j::json) as x(reminder_id uuid, document_id uuid);
do $$ begin
  perform sc.ok((select count(*) from sc.claim) = 1, 'a failed reminder is retried by the next pass');
  perform sc.ok(sc.svc(format('select public.scheduler_reminder_result(%L, true)::text', (select reminder_id from sc.claim))) not like 'ERR:%', 'a successful send is reported');
  perform sc.ok((select status || '/' || attempts from public.collection_reminders where document_id = sc.id('inv1')) = 'sent/2', '… sent, 2 attempts');
  perform sc.ok(sc.svc(format('select public.scheduler_reminder_result(%L, true)::text', (select reminder_id from sc.claim))) like 'ERR:%REMINDER_CLOSED%', 'a sent reminder cannot be reported again');
  perform sc.ok(sc.svc('select count(*)::text from public.scheduler_claim_reminders(10)') = '0', 'a sent reminder is never claimed again');
  perform sc.ok((select count(*) from public.receivables_events where document_id = sc.id('inv1') and action in ('reminder_sent', 'reminder_failed') and details->>'by' = 'scheduler') = 2,
    'both attempts are audited as the scheduler''s');
end $$;
-- three failed attempts: no more (a reminder already failed 3 times)
insert into public.documents (id, company_id, client_id, document_type, document_number, status, title, issue_date, due_date, subtotal, tax, total, items) values
  ('f8600000-0000-4000-8000-000000000009', sc.id('A'), sc.id('cli'), 'invoice', 'SC-9', 'sent', 'Nueve', public.ba_today() - 40, public.ba_today() - 10, 90, 0, 90, '[]');
insert into public.collection_reminders (company_id, document_id, client_id, offset_days, scheduled_for, to_email, status, attempts, last_error)
values (sc.id('A'), 'f8600000-0000-4000-8000-000000000009', sc.id('cli'), 10, public.ba_today(), 'uno@cliente.test', 'failed', 3, 'http_503');
do $$ begin
  perform sc.ok(sc.svc('select count(*)::text from public.scheduler_claim_reminders(10)') = '0', 'after 3 attempts a reminder is not claimed again');
end $$;

-- ------------------------------------------------------------- a failing company does not stop the others
create function sc.break_b() returns trigger language plpgsql as $$ begin raise exception 'SIMULATED_FAILURE'; end $$;
insert into public.recurring_expenses (company_id, vendor_id, category_id, description, amount_cents, frequency, start_date, due_days, auto_submit)
select sc.id('B'), sc.id('venB'), (select id from public.expense_categories where company_id = sc.id('B') order by name limit 1), 'Agua', 3000, 'monthly', public.ba_today(), 0, false;
insert into public.recurring_expenses (company_id, vendor_id, category_id, description, amount_cents, frequency, start_date, due_days, auto_submit)
select sc.id('A'), sc.id('venA'), (select id from public.expense_categories where company_id = sc.id('A') order by name limit 1), 'Internet', 9000, 'monthly', public.ba_today(), 0, false;
create trigger sc_break before insert on public.bills for each row when (new.company_id = 'f8200000-0000-4000-8000-000000000002') execute function sc.break_b();
delete from sc.pass;
insert into sc.pass select x.job, x.companies, x.items, x.errors
  from (select sc.svc('select json_agg(r)::text from public.scheduler_run() r') as j) s,
       json_to_recordset(s.j::json) as x(run_id uuid, job text, companies integer, items integer, errors integer);
drop trigger sc_break on public.bills;
do $$ begin
  perform sc.ok((select errors from sc.pass where job = 'recurring_bills') = 1 and (select items from sc.pass where job = 'recurring_bills') = 1,
    'one company failing (B) is recorded; the other (A) still gets its bill');
  perform sc.ok((select count(*) from public.bills where company_id = sc.id('B') and description = 'Agua') = 0
    and (select next_date from public.recurring_expenses where description = 'Agua') = public.ba_today(), '… and nothing of B''s failed job was half-done');
  perform sc.ok((select error from public.scheduler_runs where company_id = sc.id('B') and status = 'error' order by id desc limit 1) like '%SIMULATED_FAILURE%', 'the error is kept in the run log');
end $$;

-- ------------------------------------------------------------- the run log
do $$ begin
  perform sc.ok(sc.call('owner', format('select count(*)::text from public.scheduler_runs where company_id = %L', sc.id('A'))) <> '0', 'the owner reads A''s run log');
  perform sc.ok(sc.call('owner', format('select count(*)::text from public.scheduler_runs where company_id = %L', sc.id('B'))) = '0', '… not B''s');
  perform sc.ok(sc.call('member', 'select count(*)::text from public.scheduler_runs') = '0', 'a member without company.settings.manage reads none');
  perform sc.ok(sc.call('owner', 'delete from public.scheduler_runs returning 1') like 'ERR:%permission denied%', 'users cannot change the run log');
end $$;

-- ------------------------------------------------------------- no money moved
do $$ begin
  perform sc.ok((select n from sc.money) = ((select count(*) from public.payments) - 1) || '/' || (select count(*) from public.bill_payments) || '/'
      || (select count(*) from public.journal_entries where source in ('bill', 'bill_payment', 'payroll', 'payroll_payment')),
    'the scheduler created no payment, no bill payment and no expense or payroll entry (only the test''s own payment of SC-2)');
  perform sc.ok((select count(*) from public.bills where status in ('approved', 'scheduled', 'partially_paid', 'paid')) = 0, 'no bill was approved or paid');
end $$;

do $$ begin
  if exists (select 1 from sc.failures) then
    raise exception 'SCHEDULER TESTS FAILED: %', (select string_agg(msg, ' | ') from sc.failures);
  end if;
  raise notice 'ALL SCHEDULER TESTS PASSED';
end $$;
