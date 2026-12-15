-- Read helpers scoped to the caller's permissions (draft 0053). TEST-ONLY, local throw-away database with every
-- migration up to 0045 plus draft 0053 (and optionally 0046–0052). Schema hs. For each of the twelve helpers:
--   * positive: a user with the permission of the table it reads gets the real answer;
--   * negative: a user of ANOTHER company who knows the exact id gets the same answer as for an id that does not exist;
--   * negative: a member of the same company WITHOUT the permission (role matrix, branch restriction, suspended
--     membership) gets that same "not found" answer;
--   * server-side callers (no user) and the migration-defined triggers still get the real answer (protections intact).
\set ON_ERROR_STOP 1
set client_min_messages = notice;
create schema hs;
create table hs.ctx (key text primary key, val text not null);
create function hs.id(k text) returns uuid language sql stable as $$ select val::uuid from hs.ctx where key = k $$;
create table hs.failures (msg text);
create table hs.passes (msg text);
create function hs.ok(cond boolean, msg text) returns void language plpgsql as $$
begin
  if coalesce(cond, false) then insert into hs.passes values (msg); raise notice 'PASS: %', msg;
  else raise notice 'FAIL: %', msg; insert into hs.failures values (msg); end if;
end $$;
-- runs a scalar statement as a signed-in user (aal2: same as a user without a factor); returns text, 'NULL' or 'ERR:…'
create function hs.call(who text, stmt text, aal text default 'aal2') returns text language plpgsql as $$
declare r text;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', hs.id(who), 'role', 'authenticated', 'aal', aal)::text, true);
  set local role authenticated;
  begin execute stmt into r; r := coalesce(r, 'NULL'); exception when others then r := 'ERR:' || sqlerrm; end;
  reset role; perform set_config('request.jwt.claims', '', true);
  return r;
end $$;
grant usage on schema hs to authenticated, anon;
grant select on hs.ctx to authenticated, anon;
grant execute on all functions in schema hs to authenticated, anon;

insert into hs.ctx values
  ('owner', 'f9800000-0000-4000-8000-000000000001'), ('member', 'f9800000-0000-4000-8000-000000000002'),
  ('restricted', 'f9800000-0000-4000-8000-000000000003'), ('emp', 'f9800000-0000-4000-8000-000000000004'),
  ('outsider', 'f9800000-0000-4000-8000-000000000005'), ('suspended', 'f9800000-0000-4000-8000-000000000006'),
  ('admin', 'f9800000-0000-4000-8000-000000000007'),
  ('A', 'f9810000-0000-4000-8000-000000000001'), ('B', 'f9810000-0000-4000-8000-000000000002'),
  ('client', 'f9820000-0000-4000-8000-000000000001'), ('inv', 'f9820000-0000-4000-8000-000000000002'),
  ('vendor', 'f9820000-0000-4000-8000-000000000003'), ('bill', 'f9820000-0000-4000-8000-000000000004'),
  ('br1', 'f9820000-0000-4000-8000-000000000005'), ('br2', 'f9820000-0000-4000-8000-000000000006'),
  ('item', 'f9820000-0000-4000-8000-000000000007'), ('acct', 'f9820000-0000-4000-8000-000000000008'),
  ('bank', 'f9820000-0000-4000-8000-000000000009'), ('rec', 'f9820000-0000-4000-8000-00000000000a'),
  ('cat', 'f9820000-0000-4000-8000-00000000000b'), ('E', 'f9820000-0000-4000-8000-00000000000c'),
  ('run', 'f9820000-0000-4000-8000-00000000000d'), ('mbill', 'f9820000-0000-4000-8000-00000000000e'),
  ('none', 'f98fffff-0000-4000-8000-000000000000');
insert into auth.users (id, email) select val::uuid, key || '@hs.test' from hs.ctx where key in ('owner', 'member', 'restricted', 'emp', 'outsider', 'suspended', 'admin');
insert into public.companies (id, name, created_by) values (hs.id('A'), 'Scope A', hs.id('owner')), (hs.id('B'), 'Scope B', hs.id('outsider'));
insert into public.company_subscriptions (company_id, stripe_customer_id, stripe_subscription_id, plan, status) values
  (hs.id('A'), 'cus_hs_a', 'sub_hs_a', 'premium', 'active'), (hs.id('B'), 'cus_hs_b', 'sub_hs_b', 'premium', 'active');
insert into public.memberships (company_id, user_id, role, status) values
  (hs.id('A'), hs.id('owner'), 'owner', 'active'), (hs.id('A'), hs.id('admin'), 'admin', 'active'), (hs.id('A'), hs.id('member'), 'member', 'active'),
  (hs.id('A'), hs.id('restricted'), 'member', 'active'), (hs.id('A'), hs.id('emp'), 'member', 'active'),
  (hs.id('A'), hs.id('suspended'), 'admin', 'suspended'), (hs.id('B'), hs.id('outsider'), 'owner', 'active');

-- receivables: an invoice with 10 + 20 paid and 5 voided
insert into public.clients (id, company_id, name, status) values (hs.id('client'), hs.id('A'), 'Cliente Scope', 'active');
insert into public.documents (id, company_id, client_id, document_type, document_number, status, total, subtotal, issue_date)
  values (hs.id('inv'), hs.id('A'), hs.id('client'), 'invoice', 'HS-1', 'sent', 100, 100, current_date - 1);
insert into public.payments (company_id, document_id, amount, paid_at) values (hs.id('A'), hs.id('inv'), 10, now()), (hs.id('A'), hs.id('inv'), 20, now());
insert into public.payments (company_id, document_id, amount, paid_at, voided_at, void_reason) values (hs.id('A'), hs.id('inv'), 5, now(), now(), 'test');
-- ledger: base currency, one account, an expense category, a closed bank reconciliation
insert into public.ledger_settings (company_id, base_currency) values (hs.id('A'), 'USD') on conflict (company_id) do update set base_currency = 'USD';
insert into public.ledger_accounts (id, company_id, code, name, type) values (hs.id('acct'), hs.id('A'), '1019', 'Banco Scope', 'asset');
insert into public.expense_categories (id, company_id, name, account_id, status) values (hs.id('cat'), hs.id('A'), 'Oficina', hs.id('acct'), 'active');
insert into public.bank_accounts (id, company_id, name, ledger_account_id) values (hs.id('bank'), hs.id('A'), 'Operativa', hs.id('acct'));
insert into public.bank_reconciliations (id, company_id, bank_account_id, period_start, period_end, statement_opening_cents, statement_closing_cents, status)
  values (hs.id('rec'), hs.id('A'), hs.id('bank'), date '2026-01-01', date '2026-01-31', 0, 0, 'closed');
-- payables: a bill created by the owner, a draft bill created by the member
insert into public.vendors (id, company_id, name) values (hs.id('vendor'), hs.id('A'), 'Proveedor Scope');
insert into public.bills (id, company_id, vendor_id, bill_date, description, status, created_by)
  values (hs.id('bill'), hs.id('A'), hs.id('vendor'), current_date, 'Factura dueño', 'draft', hs.id('owner')),
         (hs.id('mbill'), hs.id('A'), hs.id('vendor'), current_date, 'Factura miembro', 'draft', hs.id('member'));
-- inventory: two branches with stock; "restricted" works only in branch 2
insert into public.branches (id, company_id, name, code) values (hs.id('br1'), hs.id('A'), 'Centro', 'C1'), (hs.id('br2'), hs.id('A'), 'Norte', 'N1');
insert into public.branch_members (company_id, branch_id, user_id) values (hs.id('A'), hs.id('br2'), hs.id('restricted'));
insert into public.catalog_items (id, company_id, code, name, kind, track_inventory) values (hs.id('item'), hs.id('A'), 'HS-ITEM', 'Producto', 'product', true);
insert into public.inventory_stock (company_id, branch_id, item_id, variant_key, on_hand)
  values (hs.id('A'), hs.id('br1'), hs.id('item'), '00000000-0000-0000-0000-000000000000', 7),
         (hs.id('A'), hs.id('br2'), hs.id('item'), '00000000-0000-0000-0000-000000000000', 3);
-- payroll: an approved run with a line for employee E (linked to "emp")
insert into public.employees (id, company_id, first_name, last_name, user_id) values (hs.id('E'), hs.id('A'), 'Emp', 'Scope', hs.id('emp'));
insert into public.payroll_runs (id, company_id, pay_frequency, period_start, period_end, pay_date, status)
  values (hs.id('run'), hs.id('A'), 'biweekly', date '2026-01-01', date '2026-01-14', date '2026-01-16', 'approved');
insert into public.payroll_lines (company_id, run_id, employee_id, employee_name) values (hs.id('A'), hs.id('run'), hs.id('E'), 'Emp Scope');

do $$
declare
  A uuid := hs.id('A'); N uuid := hs.id('none'); r text; r2 text; z text := '00000000-0000-0000-0000-000000000000';
  pa text := format('A/%s/x.pdf', hs.id('bill')); pe text := format('A/%s/x.pdf', hs.id('E'));
  -- each helper call, with the record's real id (%1$L) — the nonexistent one is %2$L
  q_paid text := 'select public.invoice_paid(%L)::text';
  q_bill text := 'select public.bill_status(%L)';
  q_cur text := 'select public.ledger_base_currency(%L)';
  q_run text := 'select public.payroll_run_published(%L)::text';
  q_rec text := 'select public.bank_rec_closed(%L)::text';
  q_cat text := 'select public.category_active(%L)::text';
  q_fs text := 'select public.fs_class(%L)';
  q_gone text := 'select public.payables_company_gone(%L)::text';
begin
  -- the stored storage paths use the company id as first segment
  pa := format('%s/%s/x.pdf', A, hs.id('bill')); pe := format('%s/%s/x.pdf', A, hs.id('E'));

  -- 1. invoice_paid -------------------------------------------------------------------------------------------
  perform hs.ok(hs.call('owner', format(q_paid, hs.id('inv'))) = '30.00' or hs.call('owner', format(q_paid, hs.id('inv'))) = '30', 'invoice_paid: owner (payments.view) gets the amount paid, voided payment excluded');
  perform hs.ok(hs.call('member', format(q_paid, hs.id('inv'))) in ('30', '30.00'), 'invoice_paid: member (payments.view) gets it too');
  r := hs.call('outsider', format(q_paid, hs.id('inv'))); r2 := hs.call('outsider', format(q_paid, N));
  perform hs.ok(r = 'NULL' and r = r2, 'invoice_paid: another company''s user with the exact id gets the same as for a nonexistent id (null)');
  perform hs.ok(hs.call('suspended', format(q_paid, hs.id('inv'))) = 'NULL', 'invoice_paid: a suspended admin gets null');
  perform hs.ok((select public.invoice_paid(hs.id('inv'))) = 30, 'invoice_paid: server-side caller (no user) gets the amount');

  -- 2. bill_status --------------------------------------------------------------------------------------------
  perform hs.ok(hs.call('owner', format(q_bill, hs.id('bill'))) = 'draft', 'bill_status: owner (payables.view) gets the status');
  perform hs.ok(hs.call('member', format(q_bill, hs.id('mbill'))) = 'draft', 'bill_status: member gets the status of the bill they created (payables.create)');
  perform hs.ok(hs.call('member', format(q_bill, hs.id('bill'))) = 'NULL', 'bill_status: member without payables.view gets null for a bill of another user');
  r := hs.call('outsider', format(q_bill, hs.id('bill'))); r2 := hs.call('outsider', format(q_bill, N));
  perform hs.ok(r = 'NULL' and r = r2, 'bill_status: another company''s user gets null, as for a nonexistent bill');
  perform hs.ok((select public.bill_status(hs.id('bill'))) = 'draft', 'bill_status: server-side caller gets the status');

  -- 3. inventory_on_hand --------------------------------------------------------------------------------------
  perform hs.ok(hs.call('owner', format('select public.inventory_on_hand(%L, %L, null)::int::text', hs.id('br1'), hs.id('item'))) = '7', 'inventory_on_hand: owner gets branch 1 stock');
  perform hs.ok(hs.call('member', format('select public.inventory_on_hand(%L, %L, null)::int::text', hs.id('br1'), hs.id('item'))) = '7', 'inventory_on_hand: unrestricted member (inventory.view) gets it');
  perform hs.ok(hs.call('restricted', format('select public.inventory_on_hand(%L, %L, null)::int::text', hs.id('br2'), hs.id('item'))) = '3', 'inventory_on_hand: branch-restricted member gets their own branch');
  perform hs.ok(hs.call('restricted', format('select public.inventory_on_hand(%L, %L, null)::int::text', hs.id('br1'), hs.id('item'))) = 'NULL', 'inventory_on_hand: branch-restricted member gets null for another branch');
  r := hs.call('outsider', format('select public.inventory_on_hand(%L, %L, null)::int::text', hs.id('br1'), hs.id('item')));
  r2 := hs.call('outsider', format('select public.inventory_on_hand(%L, %L, null)::int::text', N, hs.id('item')));
  perform hs.ok(r = 'NULL' and r = r2, 'inventory_on_hand: another company''s user gets null, as for a nonexistent branch');
  perform hs.ok((select public.inventory_on_hand(hs.id('br1'), hs.id('item'), null)) = 7, 'inventory_on_hand: server-side caller gets the stock');

  -- 4. ledger_base_currency -----------------------------------------------------------------------------------
  perform hs.ok(hs.call('owner', format(q_cur, A)) = 'USD', 'ledger_base_currency: owner (accounting.view) gets the currency');
  perform hs.ok(hs.call('member', format(q_cur, A)) = 'USD', 'ledger_base_currency: member (payables.create: bills are in that currency) gets it');
  r := hs.call('outsider', format(q_cur, A)); r2 := hs.call('outsider', format(q_cur, N));
  perform hs.ok(r = 'NULL' and r = r2, 'ledger_base_currency: another company''s user gets null, as for a nonexistent company');
  perform hs.ok(hs.call('suspended', format(q_cur, A)) = 'NULL', 'ledger_base_currency: a suspended admin gets null');

  -- 5. payroll_run_published ----------------------------------------------------------------------------------
  perform hs.ok(hs.call('owner', format(q_run, hs.id('run'))) = 'true', 'payroll_run_published: owner (payroll.view) gets true');
  perform hs.ok(hs.call('emp', format(q_run, hs.id('run'))) = 'true', 'payroll_run_published: the employee in the run gets true (own pay stub)');
  perform hs.ok(hs.call('member', format(q_run, hs.id('run'))) = 'false', 'payroll_run_published: a member without payroll.view and not in the run gets false');
  r := hs.call('outsider', format(q_run, hs.id('run'))); r2 := hs.call('outsider', format(q_run, N));
  perform hs.ok(r = 'false' and r = r2, 'payroll_run_published: another company''s user gets false, as for a nonexistent run');
  perform hs.ok(hs.call('emp', 'select count(*)::text from public.payroll_lines') = '1', 'payroll policy: the employee still sees their line of the published run');
  perform hs.ok(hs.call('member', 'select count(*)::text from public.payroll_lines') = '0', 'payroll policy: the member without payroll.view sees no line');

  -- 6. bank_rec_closed ----------------------------------------------------------------------------------------
  perform hs.ok(hs.call('owner', format(q_rec, hs.id('rec'))) = 'true', 'bank_rec_closed: owner (bank.view) gets true');
  perform hs.ok(hs.call('member', format(q_rec, hs.id('rec'))) = 'false', 'bank_rec_closed: member without bank permissions gets false');
  r := hs.call('outsider', format(q_rec, hs.id('rec'))); r2 := hs.call('outsider', format(q_rec, N));
  perform hs.ok(r = 'false' and r = r2, 'bank_rec_closed: another company''s user gets false, as for a nonexistent reconciliation');

  -- 7–8. expense categories -------------------------------------------------------------------------------------
  perform hs.ok(hs.call('member', format(q_cat, hs.id('cat'))) = 'true', 'category_active: member (payables.create) gets true');
  r := hs.call('outsider', format(q_cat, hs.id('cat'))); r2 := hs.call('outsider', format(q_cat, N));
  perform hs.ok(r = 'false' and r = r2, 'category_active: another company''s user gets false, as for a nonexistent category');
  perform hs.ok(hs.call('owner', format('select public.category_in_company(%L, %L)::text', hs.id('cat'), A)) = 'true', 'category_in_company: member of the company gets true');
  perform hs.ok(hs.call('outsider', format('select public.category_in_company(%L, %L)::text', hs.id('cat'), A)) = 'false', 'category_in_company: another company''s user cannot confirm a category of company A');

  -- 9. payables_company_gone ----------------------------------------------------------------------------------
  perform hs.ok(hs.call('owner', format(q_gone, A)) = 'false', 'payables_company_gone: member of the company gets false (it exists)');
  r := hs.call('outsider', format(q_gone, A)); r2 := hs.call('outsider', format(q_gone, N));
  perform hs.ok(r = 'NULL' and r = r2, 'payables_company_gone: another company''s user learns nothing (same answer for an existing and a nonexistent company)');
  perform hs.ok((select public.payables_company_gone(N)) and not (select public.payables_company_gone(A)), 'payables_company_gone: server-side caller gets the real answer');

  -- 10. fs_class ----------------------------------------------------------------------------------------------
  perform hs.ok(hs.call('owner', format(q_fs, hs.id('acct'))) = 'cash', 'fs_class: owner (accounting.view) gets the statement class');
  perform hs.ok(hs.call('member', format(q_fs, hs.id('acct'))) = 'NULL', 'fs_class: member without accounting.view gets null');
  r := hs.call('outsider', format(q_fs, hs.id('acct'))); r2 := hs.call('outsider', format(q_fs, N));
  perform hs.ok(r = 'NULL' and r = r2, 'fs_class: another company''s user gets null, as for a nonexistent account');

  -- 11–12. storage path helpers -------------------------------------------------------------------------------
  perform hs.ok(hs.call('owner', format('select public.finance_object_bill(%L)::text', pa)) = hs.id('bill')::text, 'finance_object_bill: member of the company resolves the path');
  perform hs.ok(hs.call('outsider', format('select public.finance_object_bill(%L)::text', pa)) = 'NULL', 'finance_object_bill: another company''s user cannot confirm the bill behind a path');
  perform hs.ok(hs.call('owner', format('select public.hr_object_employee(%L)::text', pe)) = hs.id('E')::text, 'hr_object_employee: member of the company resolves the path');
  perform hs.ok(hs.call('outsider', format('select public.hr_object_employee(%L)::text', pe)) = 'NULL', 'hr_object_employee: another company''s user cannot confirm the employee behind a path');

  -- role matrix: with payments / receivables / accounting permissions removed from "member", invoice_paid is null
  begin
    delete from public.role_permissions where role = 'member' and permission_key in ('payments.view', 'payments.record', 'payments.void', 'receivables.view', 'receivables.manage', 'accounting.view');
    r := hs.call('member', format(q_paid, hs.id('inv')));
    delete from public.role_permissions where role = 'member' and permission_key in ('inventory.view', 'inventory.operate', 'inventory.approve');
    r2 := hs.call('member', format('select public.inventory_on_hand(%L, %L, null)::int::text', hs.id('br1'), hs.id('item')));
    raise exception 'hs_rollback';
  exception when others then
    if sqlerrm <> 'hs_rollback' then raise; end if;
  end;
  perform hs.ok(r = 'NULL', 'invoice_paid: a role without any payments / receivables / accounting permission gets null');
  perform hs.ok(r2 = 'NULL', 'inventory_on_hand: a role without any inventory permission gets null');
  perform hs.ok((select count(*) from public.role_permissions) = 153, 'the role matrix is intact after the test (153)');

  -- password-only session of a user with a verified factor (when 0052 is applied): nothing
  if to_regprocedure('public.mfa_verified_session()') is not null then
    insert into auth.mfa_factors (user_id, friendly_name, status) values (hs.id('admin'), 'Teléfono', 'verified');
    perform hs.ok(hs.call('admin', format(q_paid, hs.id('inv')), 'aal1') = 'NULL' and hs.call('admin', format(q_paid, hs.id('inv')), 'aal2') in ('30', '30.00'),
                  'with 0052: an aal1 session gets null; the same admin after the second factor gets the amount');
  end if;

  -- grants
  perform hs.ok(not has_function_privilege('authenticated', 'ba_private.helper_trusted()', 'execute')
            and not has_function_privilege('authenticated', 'ba_private.inv_on_hand(uuid, uuid, uuid, uuid)', 'execute'), 'internal helpers are not callable by API roles');
  perform hs.ok(not has_function_privilege('anon', 'public.invoice_paid(uuid)', 'execute') and has_function_privilege('authenticated', 'public.invoice_paid(uuid)', 'execute'),
                'public helpers keep their grants (authenticated yes, anon no)');
end $$;

-- the protections that rely on these helpers still work for the signed-in user (they run inside triggers)
do $$
declare A uuid := hs.id('A'); r text;
begin
  -- the payment trigger still computes the balance: 70 left, so 80 is refused with the real remaining amount
  r := hs.call('member', format('insert into public.payments (company_id, document_id, amount, created_by) values (%L, %L, 80, %L) returning id::text', A, hs.id('inv'), hs.id('member')));
  perform hs.ok(r like 'ERR:PAYMENT_EXCEEDS_BALANCE%', 'payment trigger: overpaying is still refused for the member (' || left(r, 40) || ')');
  -- marking the invoice paid without the payments is still refused
  r := hs.call('owner', format('update public.documents set status = %L where id = %L returning status', 'paid', hs.id('inv')));
  perform hs.ok(r like 'ERR:DOCUMENT_NOT_PAID%', 'document trigger: marking paid without full payment is still refused (' || left(r, 40) || ')');
  -- paying the rest settles it (settle trigger)
  r := hs.call('member', format('insert into public.payments (company_id, document_id, amount, created_by) values (%L, %L, 70, %L) returning id::text', A, hs.id('inv'), hs.id('member')));
  perform hs.ok(r not like 'ERR:%' and (select status from public.documents where id = hs.id('inv')) = 'paid', 'settle trigger: the full payment marks the invoice paid');
  -- a bill line on the member's draft: bill_status inside the trigger still sees the draft
  r := hs.call('member', format('insert into public.bill_lines (company_id, bill_id, line_no, category_id, description, amount_cents) values (%L, %L, 1, %L, %L, 500) returning bill_id::text', A, hs.id('mbill'), hs.id('cat'), 'Papel'));
  perform hs.ok(r = hs.id('mbill')::text, 'bill line trigger (bill_status, category_in_company, category_active inside it): the member adds a line to their draft (' || left(r, 60) || ')');
  -- a new bill takes the base currency inside the trigger
  r := hs.call('member', format('insert into public.bills (company_id, vendor_id, bill_date, description) values (%L, %L, current_date, %L) returning currency', A, hs.id('vendor'), 'Otra'));
  perform hs.ok(r = 'USD', 'bill trigger: a new bill still takes the base currency (' || left(r, 60) || ')');
end $$;

do $$ begin
  if exists (select 1 from hs.failures) then raise exception 'HELPER SCOPE TESTS FAILED: %', (select string_agg(msg, ' | ') from hs.failures); end if;
  raise notice 'ALL HELPER SCOPE TESTS PASSED (% assertions)', (select count(*) from hs.passes);
end $$;
