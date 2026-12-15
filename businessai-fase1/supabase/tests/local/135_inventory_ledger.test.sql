-- Perpetual inventory in the ledger (draft 0051). TEST-ONLY, local throw-away database. Schema il. Checks that:
--   * nothing is posted until someone with accounting.manage + accounting.post turns it on; members and other
--     companies cannot; the opening entry needs an account the user chose (equity / liability / asset);
--   * opening = book value (on hand × average cost) − Inventory balance; after it, book value = ledger balance;
--   * a sale posts cost of sales at the average cost; a customer return reverses it; a receipt posts to
--     goods received; adjustments / damage / revaluation post to inventory adjustments; a correction of a sale uses
--     cost of sales; transfers post nothing; every entry is balanced and posted once;
--   * after each step the reconciliation difference is 0; turning it off stops postings, on again trues up;
--   * company B is untouched; no payment is created.
\set ON_ERROR_STOP 1
set client_min_messages = notice;
create schema il;
create table il.ctx (key text primary key, val text not null);
create function il.id(k text) returns uuid language sql stable as $$ select val::uuid from il.ctx where key = k $$;
create table il.failures (msg text);
create function il.ok(cond boolean, msg text) returns void language plpgsql as $$
begin
  if coalesce(cond, false) then raise notice 'PASS: %', msg;
  else raise notice 'FAIL: %', msg; insert into il.failures values (msg); end if;
end $$;
create function il.call(who text, stmt text) returns text language plpgsql as $$
declare r text;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', il.id(who), 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin execute stmt into r; exception when others then r := 'ERR:' || sqlerrm; end;
  reset role; perform set_config('request.jwt.claims', '', true);
  return r;
end $$;
-- the internal stock function as a signed-in user (what receiving / transfers do inside their own functions)
create function il.post(who text, kind text, branch text, qty numeric, cost numeric) returns bigint language plpgsql as $$
declare r bigint;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', il.id(who), 'role', 'authenticated')::text, true);
  r := ba_private.inv_post(il.id(case when branch = 'BB' then 'B' else 'A' end), il.id(branch), null, il.id(case when branch = 'BB' then 'PB' else 'P1' end), null,
                           kind, qty, cost, 'prueba', 'manual', null, null, null, null);
  perform set_config('request.jwt.claims', '', true);
  return r;
end $$;
create function il.status(who text) returns json language plpgsql as $$
declare r text;
begin
  r := il.call(who, format('select row_to_json(s)::text from public.inventory_ledger_status(%L) s', il.id('A')));
  return case when r like 'ERR:%' then json_build_object('error', r) else r::json end;
end $$;
create function il.diff() returns bigint language sql as $$ select (il.status('owner') ->> 'difference_cents')::bigint $$;
create function il.acct(sk text) returns bigint language sql as $$
  select coalesce(sum(l.debit_cents - l.credit_cents), 0)::bigint from public.journal_lines l join public.ledger_accounts a on a.id = l.account_id
  where l.company_id = il.id('A') and a.system_key = sk $$;
grant usage on schema il to authenticated;
grant select on il.ctx to authenticated;
grant execute on all functions in schema il to authenticated;

insert into il.ctx values
  ('owner', 'fa100000-0000-4000-8000-000000000001'), ('admin', 'fa100000-0000-4000-8000-000000000002'), ('member', 'fa100000-0000-4000-8000-000000000003'),
  ('other', 'fa100000-0000-4000-8000-000000000004'),
  ('A', 'fa200000-0000-4000-8000-000000000001'), ('B', 'fa200000-0000-4000-8000-000000000002'),
  ('SJ', 'fa300000-0000-4000-8000-000000000001'), ('PC', 'fa300000-0000-4000-8000-000000000002'), ('BB', 'fa300000-0000-4000-8000-000000000003');
insert into auth.users (id, email) select val::uuid, key || '@il.test' from il.ctx where key in ('owner', 'admin', 'member', 'other');
insert into public.companies (id, name, created_by) values (il.id('A'), 'Inventario contable A', il.id('owner')), (il.id('B'), 'Inventario contable B', il.id('other'));
insert into public.company_subscriptions (company_id, stripe_customer_id, stripe_subscription_id, plan, status) values
  (il.id('A'), 'cus_il_a', 'sub_il_a', 'premium', 'active'), (il.id('B'), 'cus_il_b', 'sub_il_b', 'premium', 'active');
insert into public.memberships (company_id, user_id, role) values (il.id('A'), il.id('owner'), 'owner'), (il.id('A'), il.id('admin'), 'admin'),
  (il.id('A'), il.id('member'), 'member'), (il.id('B'), il.id('other'), 'owner');
insert into public.branches (id, company_id, name, code) values (il.id('SJ'), il.id('A'), 'San Juan', 'SJU'), (il.id('PC'), il.id('A'), 'Ponce', 'PCE'), (il.id('BB'), il.id('B'), 'Bayamón', 'BAY');
do $$
declare r text;
begin
  perform il.call('owner', format('select public.ledger_init(%L)::text', il.id('A')));
  perform il.call('other', format('select public.ledger_init(%L)::text', il.id('B')));
  r := il.call('owner', format('select id::text from public.catalog_save(%L, null, %L, %L, null, %L, %L, %s, null, true, null)', il.id('A'), 'IL-1', 'Caja de clavos', 'product', 'caja', 900));
  insert into il.ctx values ('P1', r);
  r := il.call('other', format('select id::text from public.catalog_save(%L, null, %L, %L, null, %L, %L, %s, null, true, null)', il.id('B'), 'IL-B', 'Otro', 'product', 'caja', 900));
  insert into il.ctx values ('PB', r);
end $$;

-- before: stock with value, nothing posted
select il.post('owner', 'receipt', 'SJ', 10, 400);   -- 10 × 4.00 = 40.00
select il.post('owner', 'receipt', 'SJ', 10, 500);   -- average 4.50, 90.00
select il.post('other', 'receipt', 'BB', 3, 1000);
create table il.money (n text);
insert into il.money select (select count(*) from public.payments) || '/' || (select count(*) from public.bill_payments);
do $$ begin
  perform il.ok((select count(*) from public.journal_entries where source like 'inventory%') = 0, 'OFF by default: receipts post nothing');
  perform il.ok((il.status('owner') ->> 'enabled')::boolean = false and (il.status('owner') ->> 'book_value_cents')::bigint = 9000, 'status: off, book value 90.00 (on hand × average cost)');
  perform il.ok(il.status('member') ->> 'error' like '%FORBIDDEN%', 'a member cannot read the reconciliation');
  perform il.ok(il.call('member', format('select public.inventory_ledger_set(%L, true, null)::text', il.id('A'))) like 'ERR:%FORBIDDEN%', 'a member cannot turn it on');
  perform il.ok(il.call('other', format('select public.inventory_ledger_set(%L, true, null)::text', il.id('A'))) like 'ERR:%FORBIDDEN%', 'another company cannot turn it on');
  perform il.ok(il.call('owner', format('select public.inventory_ledger_set(%L, true, null)::text', il.id('A'))) like 'ERR:%OPENING_ACCOUNT_REQUIRED%', 'with stock, an opening account must be chosen');
  perform il.ok(il.call('owner', format('select public.inventory_ledger_set(%L, true, %L)::text', il.id('A'),
    (select id from public.ledger_accounts where company_id = il.id('A') and system_key = 'sales_revenue'))) like 'ERR:%OPENING_ACCOUNT_INVALID%', 'a revenue account is refused as the opening counterpart');
  perform il.ok(il.call('owner', format('select public.inventory_ledger_set(%L, true, %L)::text', il.id('A'),
    (select id from public.ledger_accounts where company_id = il.id('B') and system_key = 'owner_equity'))) like 'ERR:%OPENING_ACCOUNT_INVALID%', 'another company''s account is refused');
  perform il.ok((select count(*) from public.journal_entries where source like 'inventory%') = 0 and not exists (select 1 from public.inventory_ledger_settings where enabled), 'refusals changed nothing');
end $$;

-- on, with the owner's equity as the opening counterpart
do $$ begin
  perform il.ok(il.call('owner', format('select public.inventory_ledger_set(%L, true, %L)::text', il.id('A'),
    (select id from public.ledger_accounts where company_id = il.id('A') and system_key = 'owner_equity'))) ~ '^[0-9a-f-]{36}$', 'the owner turns it on with an opening entry');
  perform il.ok(il.acct('inventory') = 9000 and (select total_cents from public.journal_entries where source = 'inventory_opening') = 9000, 'opening: Inventory 90.00 against equity');
  perform il.ok(il.diff() = 0, 'reconciliation: book value = Inventory balance');
  perform il.ok((select count(*) from public.ledger_accounts where company_id = il.id('A') and system_key in ('inventory', 'cost_of_sales', 'inventory_adjustments', 'goods_received')) >= 1
    and (select type from public.ledger_accounts where company_id = il.id('A') and system_key = 'inventory') = 'asset', 'system accounts created on free codes (Inventory is an asset)');
  perform il.ok((select code from public.ledger_accounts where company_id = il.id('A') and system_key = 'inventory') = '1300', 'Inventory is account 1300 (5000 «Costo de ventas» of the chart is left as is)');
  perform il.ok(il.call('owner', format('select public.inventory_ledger_set(%L, true, null)::text', il.id('A'))) is not distinct from (select last_opening_entry::text from public.inventory_ledger_settings where company_id = il.id('A')),
    'turning it on again is a no-op');
end $$;

-- movements after activation
do $$
declare r text; sale_id bigint;
begin
  r := il.call('member', format('select public.inventory_move(%L, %L, null, %L, %L::jsonb, %L, null, %L)::text', il.id('A'), il.id('SJ'), 'sale', '[{"item":"' || il.id('P1') || '","qty":"4"}]', 'Venta mostrador', 'il-sale-0001'));
  perform il.ok(r not like 'ERR:%', 'a member sells 4 (the posting needs no accounting permission of the seller)');
  perform il.ok(il.acct('cost_of_sales') = 1800 and il.acct('inventory') = 7200, 'sale: cost of sales 18.00 (4 × 4.50) out of Inventory');
  perform il.ok(il.diff() = 0, '… reconciled');
  perform il.ok((select count(*) from public.journal_entries where source = 'inventory') = 1, '… one entry');
  r := il.call('member', format('select public.inventory_move(%L, %L, null, %L, %L::jsonb, %L, null, %L)::text', il.id('A'), il.id('SJ'), 'sale', '[{"item":"' || il.id('P1') || '","qty":"4"}]', 'Venta mostrador', 'il-sale-0001'));
  perform il.ok((select count(*) from public.journal_entries where source = 'inventory') = 1, 'the same sale again (idempotent): no second entry');
  r := il.call('member', format('select public.inventory_move(%L, %L, null, %L, %L::jsonb, %L, null, %L)::text', il.id('A'), il.id('SJ'), 'customer_return', '[{"item":"' || il.id('P1') || '","qty":"1"}]', 'Devolución', 'il-ret-00001'));
  perform il.ok(il.acct('cost_of_sales') = 1350 and il.diff() = 0, 'customer return: cost of sales back by 4.50, reconciled');
  perform il.post('owner', 'receipt', 'SJ', 5, 600);
  perform il.ok(il.acct('goods_received') = -3000 and il.diff() = 0, 'receipt: Inventory +30.00 against goods received not invoiced');
  r := il.call('owner', format('select public.inventory_adjust(%L, %L, null, %L, %L::jsonb, %L, null, null, %L)::text', il.id('A'), il.id('SJ'), 'damaged', '[{"item":"' || il.id('P1') || '","qty":"2"}]', 'Cajas mojadas', 'il-dmg-00001'));
  perform il.ok(il.acct('inventory_adjustments') > 0 and il.diff() = 0, 'damaged (approved): inventory adjustments expense, reconciled');
  r := il.call('owner', format('select public.inventory_revalue(%L, %L, %L, null, %s, %L)::text', il.id('A'), il.id('SJ'), il.id('P1'), 700, 'Nuevo costo'));
  perform il.ok(r not like 'ERR:%' and il.diff() = 0, 'revaluation to 7.00: the value change is posted, reconciled');
  -- a transfer between two branches of A posts nothing
  perform il.post('owner', 'transfer_out', 'SJ', -2, null);
  perform il.post('owner', 'transfer_in', 'PC', 2, 700);
  perform il.ok((select count(*) from public.journal_entries where source = 'inventory' and description like '%#' || (select max(id) from public.inventory_movements where kind = 'transfer_in')) = 0
    and il.diff() = 0, 'a transfer posts nothing and stays reconciled');
  -- correction of the sale: back through cost of sales
  select id into sale_id from public.inventory_movements where kind = 'sale' and company_id = il.id('A') order by id limit 1;
  r := il.call('owner', format('select public.inventory_correct(%s, %L)::text', sale_id, 'Venta anulada'));
  perform il.ok(r not like 'ERR:%' and il.acct('cost_of_sales') = 1350 - 1800 and il.diff() = 0, 'correcting the sale reverses its cost of sales, reconciled');
  perform il.ok(not exists (select 1 from public.journal_entries e where e.source like 'inventory%'
      and (select sum(debit_cents) from public.journal_lines l where l.entry_id = e.id) <> (select sum(credit_cents) from public.journal_lines l where l.entry_id = e.id)),
    'every inventory entry is balanced');
end $$;

-- off: no postings; on again: the difference is trued up
do $$
declare n integer;
begin
  perform il.ok(il.call('admin', format('select coalesce(public.inventory_ledger_set(%L, false, null)::text, %L)', il.id('A'), 'off')) = 'off', 'an admin turns it off');
  select count(*) into n from public.journal_entries where source like 'inventory%';
  perform il.post('owner', 'receipt', 'SJ', 1, 800);
  perform il.ok((select count(*) from public.journal_entries where source like 'inventory%') = n and il.diff() = 800, 'off: a receipt posts nothing (the difference shows 8.00)');
  perform il.ok(il.call('owner', format('select public.inventory_ledger_set(%L, true, %L)::text', il.id('A'),
    (select id from public.ledger_accounts where company_id = il.id('A') and system_key = 'goods_received'))) ~ '^[0-9a-f-]{36}$' and il.diff() = 0,
    'on again: one true-up entry for the 8.00, reconciled');
  perform il.ok((select count(*) from public.ledger_events where company_id = il.id('A') and entity = 'inventory_ledger') = 3, 'on / off / on are in the accounting log');
end $$;

-- company B and money
do $$ begin
  perform il.ok((select count(*) from public.journal_entries where company_id = il.id('B') and source like 'inventory%') = 0, 'company B (not turned on) has no inventory entries');
  perform il.ok(il.call('other', format('select count(*)::text from public.inventory_ledger_settings where company_id = %L', il.id('A'))) = '0', 'company B cannot read A''s setting');
  perform il.ok((select n from il.money) = (select count(*) from public.payments) || '/' || (select count(*) from public.bill_payments), 'no payment was created');
  perform il.ok(not has_function_privilege('anon', 'public.inventory_ledger_set(uuid, boolean, uuid)', 'EXECUTE'), 'anon cannot call it');
end $$;

do $$ begin
  if exists (select 1 from il.failures) then
    raise exception 'INVENTORY LEDGER TESTS FAILED: %', (select string_agg(msg, ' | ') from il.failures);
  end if;
  raise notice 'ALL INVENTORY LEDGER TESTS PASSED';
end $$;
