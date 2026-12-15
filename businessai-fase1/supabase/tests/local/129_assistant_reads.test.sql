-- Global assistant, Phase 2: the database reads behind the new READ tools (inventory, POS, accounting,
-- payroll, team, subscription). TEST-ONLY, local throw-away database; runs AFTER 126_platform_flows on
-- the same database and reuses its companies, branches, users and flows (schema pf).
-- For every tool, the exact query it makes is run as the owner, as members scoped to one branch, as a
-- user of ANOTHER company and without a session: permissions, plan, branch scope and company isolation
-- are enforced by the database itself, so the assistant can never show more than the screens.
\set ON_ERROR_STOP 1
set client_min_messages = notice;
create schema ar;
create table ar.failures (msg text);
create function ar.ok(cond boolean, msg text) returns void language plpgsql as $$
begin
  if coalesce(cond, false) then raise notice 'PASS: %', msg;
  else raise notice 'FAIL: %', msg; insert into ar.failures values (msg); end if;
end $$;
-- run a query as a user (null = no session): its single value, or 'ERR:<message>'
create function ar.q(who text, stmt text) returns text language plpgsql as $$
declare r text;
begin
  if who is null then perform set_config('request.jwt.claims', '{"role":"anon"}', true); set local role anon;
  else perform set_config('request.jwt.claims', json_build_object('sub', pf.id(who), 'role', 'authenticated')::text, true); set local role authenticated; end if;
  begin execute stmt into r; exception when others then r := 'ERR:' || sqlerrm; end;
  reset role; perform set_config('request.jwt.claims', '', true);
  return r;
end $$;
grant usage on schema ar to authenticated, anon;
grant execute on all functions in schema ar to authenticated, anon;
create function ar.denied(r text) returns boolean language sql immutable as $$ select r is null or r = '0' or r like 'ERR:%' $$;
-- a member of company A scoped to the Ponce branch only (fresh: 126 ends the membership of member2)
insert into pf.ctx values ('ponce', 'f1000000-0000-4000-8000-0000000000b1');
insert into auth.users (id, email) values (pf.id('ponce'), 'ponce@ar.test');
insert into public.memberships (company_id, user_id, role) values (pf.id('A'), pf.id('ponce'), 'member');
insert into public.branch_members (company_id, branch_id, user_id) values (pf.id('A'), pf.id('PC'), pf.id('ponce'));

-- ===================================================================== inventory (get_inventory_status, list_stock_levels)
do $$
declare A uuid := pf.id('A'); lv text;
begin
  lv := format('select count(*)::text from public.inventory_levels(%L, null)', A);
  perform ar.ok(ar.q('owner', lv)::int > 0, 'inventory: the owner reads the stock positions');
  perform ar.ok(ar.q('owner', format('select count(*)::text from public.inventory_levels(%L, null) where avg_cost_cents is not null', A))::int > 0,
    'inventory: the owner (inventory.approve) sees the average cost → the tool shows the stock value');
  perform ar.ok(ar.q('member', format('select count(*)::text from public.inventory_levels(%L, null) where avg_cost_cents is not null', A)) = '0',
    'inventory: a member never receives the cost → the tool hides the stock value');
  perform ar.ok(ar.q('member', format('select count(*)::text from public.inventory_levels(%L, null) where branch_id <> %L', A, pf.id('SJ'))) = '0'
            and ar.q('member', lv)::int > 0, 'inventory: a member of San Juan reads San Juan only');
  perform ar.ok(ar.q('ponce', format('select count(*)::text from public.inventory_levels(%L, null) where branch_id = %L', A, pf.id('SJ'))) = '0',
    'inventory: a member of Ponce never reads San Juan');
  perform ar.ok(ar.q('ponce', format('select count(*)::text from public.inventory_levels(%L, %L)', A, pf.id('SJ'))) = '0',
    '… not even asking for that branch explicitly');
  perform ar.ok(ar.denied(ar.q('other', lv)), 'inventory: another company reads nothing');
  perform ar.ok(ar.denied(ar.q(null, lv)), 'inventory: nothing without a session');
  perform ar.ok(ar.denied(ar.q('other', format('select count(*)::text from public.inventory_replenishment_data(%L, null)', A))), 'replenishment: another company reads nothing');
  perform ar.ok(ar.q('member', format('select count(*)::text from public.inventory_replenishment_data(%L, null) where branch_id <> %L', A, pf.id('SJ'))) = '0',
    'replenishment: branch scope as in the levels');
  perform ar.ok(ar.denied(ar.q('other', format('select count(*)::text from public.catalog_items where company_id = %L', A))), 'product names: another company reads none');
end $$;

-- ===================================================================== POS (get_pos_sales_report, list_pos_shifts)
do $$
declare A uuid := pf.id('A'); rep text;
begin
  rep := format('select public.pos_report(%L, %L, %L, null)::text', A, pf.d(-30), pf.d(1));
  perform ar.ok((ar.q('owner', rep)::jsonb #>> '{totals,sales}')::int >= 1, 'POS: the owner reads the sales report of the period');
  perform ar.ok((ar.q('owner', rep)::jsonb #>> '{totals,net_cents}')::bigint = (ar.q('owner', rep)::jsonb #>> '{totals,total_cents}')::bigint - (ar.q('owner', rep)::jsonb #>> '{totals,refunded_cents}')::bigint,
    'POS: net = total − refunds (the figure the tool reports as net)');
  perform ar.ok(ar.q('ponce', format('select public.has_permission(%L, %L)::text', A, 'pos.view')) = 'true', 'POS: the Ponce member has pos.view (the branch checks below are real)');
  perform ar.ok(not exists (select 1 from jsonb_array_elements(ar.q('ponce', rep)::jsonb -> 'by_branch') b where b ->> 'branch_id' = pf.v('SJ')),
    'POS: a member of Ponce does not receive San Juan sales in the report');
  perform ar.ok(ar.q('other', rep) like 'ERR:%FORBIDDEN%', 'POS: another company is refused (FORBIDDEN)');
  perform ar.ok(ar.q(null, rep) like 'ERR:%', 'POS: refused without a session');
  perform ar.ok(ar.q('owner', format('select public.pos_report(%L, %L, %L, null)::text', A, pf.d(-500), pf.d(0))) like 'ERR:%POS_INVALID%', 'POS: more than 400 days is refused');
  perform ar.ok(ar.q('owner', format('select count(*)::text from public.pos_shifts where company_id = %L', A))::int >= 1, 'shifts: the owner reads the shifts');
  perform ar.ok(ar.q('ponce', format('select count(*)::text from public.pos_shifts where company_id = %L and branch_id = %L', A, pf.id('SJ'))) = '0', 'shifts: branch scope');
  perform ar.ok(ar.denied(ar.q('other', format('select count(*)::text from public.pos_shifts where company_id = %L', A))), 'shifts: another company reads none');
  perform ar.ok(ar.denied(ar.q('other', format('select count(*)::text from public.pos_registers where company_id = %L', A))), 'registers: another company reads none');
end $$;

-- ===================================================================== accounting (get_balance_sheet, get_trial_balance)
do $$
declare A uuid := pf.id('A'); tb text; bs text;
begin
  tb := format('select count(*)::text from public.ledger_trial_balance(%L, null)', A);
  bs := format('select count(*)::text from public.fs_balance_sheet(%L, %L::date)', A, pf.d(0));
  perform ar.ok(ar.q('owner', tb)::int > 0, 'trial balance: the owner reads the accounts');
  perform ar.ok(ar.q('owner', format('select (sum(greatest(debit_cents - credit_cents, 0)) = sum(greatest(credit_cents - debit_cents, 0)))::text from public.ledger_trial_balance(%L, null)', A)) = 'true',
    'trial balance: total debit balances = total credit balances (the tool''s "balanced")');
  perform ar.ok(ar.denied(ar.q('member', tb)), 'trial balance: a member without accounting.view reads nothing');
  perform ar.ok(ar.denied(ar.q('other', tb)), 'trial balance: another company reads nothing');
  perform ar.ok(ar.q('owner', bs)::int > 0, 'balance sheet: the owner reads it');
  perform ar.ok(ar.q('owner', format($q$select (sum(amount_cents) filter (where section in ('cash', 'current_asset', 'non_current_asset', 'accumulated_depreciation'))
      = sum(amount_cents) filter (where section not in ('cash', 'current_asset', 'non_current_asset', 'accumulated_depreciation')))::text from public.fs_balance_sheet(%L, %L::date)$q$, A, pf.d(0))) = 'true',
    'balance sheet: assets = liabilities + equity (the tool''s "balanced")');
  perform ar.ok(ar.denied(ar.q('member', bs)), 'balance sheet: a member without accounting.view reads nothing');
  perform ar.ok(ar.denied(ar.q('other', bs)), 'balance sheet: another company reads nothing');
  perform ar.ok(ar.denied(ar.q(null, bs)), 'balance sheet: nothing without a session');
  perform ar.ok(ar.denied(ar.q('other', format('select count(*)::text from public.accounting_periods where company_id = %L', A))), 'periods: another company reads none');
end $$;

-- ===================================================================== payroll (list_payroll_runs, get_payroll_run)
do $$
declare A uuid := pf.id('A'); run text; r text;
begin
  perform ar.ok(ar.q('owner', format('select available::text from public.company_feature(%L, %L)', A, 'payroll')) = 'true', 'payroll: available on the Pro plan (the tool is offered)');
  perform ar.ok(coalesce(ar.q('basic', format('select available::text from public.company_feature(%L, %L)', pf.id('C'), 'payroll')), 'false') = 'false',
    'payroll: not available without the plan (the tool is not offered)');
  run := ar.q('owner', format('select public.payroll_create_run(%L, %L, %L::date, %L::date, %L::date, %L)::text', A, 'monthly',
    date_trunc('month', public.ba_today())::date, (date_trunc('month', public.ba_today()) + interval '1 month - 1 day')::date,
    (date_trunc('month', public.ba_today()) + interval '1 month - 1 day')::date, 'ar-payroll-0001'));
  perform ar.ok(run !~ '^ERR', 'payroll: a draft run exists to be read (' || left(coalesce(run, 'null'), 60) || ')');
  r := format('select count(*)::text from public.payroll_runs where company_id = %L', A);
  perform ar.ok(ar.q('owner', r)::int >= 1, 'payroll runs: the owner reads them');
  perform ar.ok(ar.denied(ar.q('member', r)), 'payroll runs: a member without payroll.view reads none (draft runs)');
  perform ar.ok(ar.denied(ar.q('other', r)), 'payroll runs: another company reads none');
  perform ar.ok(ar.denied(ar.q(null, r)), 'payroll runs: nothing without a session');
  perform ar.ok(ar.denied(ar.q('other', format('select count(*)::text from public.payroll_lines where company_id = %L', A))), 'payroll lines: another company reads none');
end $$;

-- ===================================================================== team (list_team_members)
do $$
declare A uuid := pf.id('A'); m text; e text;
begin
  m := format('select count(*)::text from public.company_members(%L)', A);
  perform ar.ok(ar.q('owner', m) = (select count(*)::text from public.memberships where company_id = A), 'team: the owner reads every person of the company');
  perform ar.ok(ar.q('member', m) = ar.q('owner', m), 'team: a member (members.view) reads them too');
  perform ar.ok(ar.denied(ar.q('other', m)), 'team: another company reads nobody');
  perform ar.ok(ar.denied(ar.q(null, m)), 'team: nothing without a session');
  -- invitations on company B (Premium: A is at its member limit, which the database enforces: PLAN_LIMIT_MEMBERS)
  perform ar.ok(ar.q('owner', format('select public.create_invitation(%L, %L, %L)::text', A, 'nuevo@ar.test', 'member')) like 'ERR:%PLAN_LIMIT_MEMBERS%',
    'team: A cannot invite beyond its plan (reads do not change that)');
  e := ar.q('other', format('select public.create_invitation(%L, %L, %L)::text', pf.id('B'), 'nuevo@ar.test', 'member'));
  perform ar.ok(e !~ '^ERR', 'team: an invitation is pending in B');
  perform ar.ok(ar.q('other', format('select count(*)::text from public.invitations where company_id = %L and accepted_at is null and revoked_at is null', pf.id('B')))::int >= 1,
    'invitations: the owner of B (members.invite) reads them');
  perform ar.ok(ar.denied(ar.q('member', format('select count(*)::text from public.invitations where company_id = %L', A))), 'invitations: a member without members.invite reads none');
  perform ar.ok(ar.denied(ar.q('owner', format('select count(*)::text from public.invitations where company_id = %L', pf.id('B')))), 'invitations: another company (A reading B) reads none');
end $$;

-- ===================================================================== subscription (get_subscription_status)
do $$
declare A uuid := pf.id('A'); s text;
begin
  s := format('select state || %L || coalesce(plan, %L) from public.company_billing_state(%L)', ':', '-', A);
  perform ar.ok(ar.q('owner', s) = 'active:pro', 'subscription: the owner reads state and plan');
  perform ar.ok(ar.q('member', s) = 'active:pro', 'subscription: a member (billing.view) reads them too');
  perform ar.ok(coalesce(ar.q('other', s), '') !~ 'pro', 'subscription: another company does not read the plan of A');
  perform ar.ok(coalesce(ar.q(null, s), '') !~ 'pro', 'subscription: nothing without a session');
  perform ar.ok(ar.denied(ar.q('other', format('select count(*)::text from public.company_usage(%L) where used > 0', A))), 'usage: another company reads no usage of A');
end $$;

-- the model never chooses the company or the user: every read above takes the company from the caller and checks it in SQL
do $$ begin
  if exists (select 1 from ar.failures) then raise exception 'ASSISTANT READ TESTS FAILED: %', (select string_agg(msg, '; ') from ar.failures); end if;
  raise notice 'ALL ASSISTANT READ TESTS PASSED';
end $$;
