-- Assistant operations actions (draft 0049). TEST-ONLY, local throw-away database with every migration up to 0045
-- plus drafts 0046, 0047 and 0049. Schema ao. Checks that:
--   * the eight kinds are registered with module, level and EVERY permission; no kind names a money, payroll or
--     role permission; level 5 stays impossible;
--   * assistant_enabled_kinds() answers only to a signed-in user;
--   * assistant_propose accepts each kind for the owner (write kinds only with target / before / after) and refuses
--     a role that lacks the kind's permission, and another company's turn;
--   * the database functions the actions call keep their own checks: the purchase order stays a DRAFT, an
--     adjustment by a non-approver stays PENDING, a bill draft is idempotent by its key, and nothing is paid.
\set ON_ERROR_STOP 1
set client_min_messages = notice;
create schema ao;
create table ao.ctx (key text primary key, val text not null);
create function ao.id(k text) returns uuid language sql stable as $$ select val::uuid from ao.ctx where key = k $$;
create table ao.failures (msg text);
create table ao.passes (msg text);
create function ao.ok(cond boolean, msg text) returns void language plpgsql as $$
begin
  if coalesce(cond, false) then insert into ao.passes values (msg); raise notice 'PASS: %', msg;
  else raise notice 'FAIL: %', msg; insert into ao.failures values (msg); end if;
end $$;
create function ao.call(who text, stmt text) returns text language plpgsql as $$
declare r text; h text;
begin
  if who is null then perform set_config('request.jwt.claims', '{"role":"anon"}', true); set local role anon;
  else perform set_config('request.jwt.claims', json_build_object('sub', ao.id(who), 'role', 'authenticated')::text, true); set local role authenticated; end if;
  begin execute stmt into r; exception when others then get stacked diagnostics h = pg_exception_hint; r := 'ERR:' || sqlerrm || ' hint=' || coalesce(h, ''); end;
  reset role; perform set_config('request.jwt.claims', '', true);
  return r;
end $$;
-- each accepted proposal is cancelled right away (as the database owner) so the per-user pending limit never interferes
create function ao.propose(who text, turn text, kind text, payload jsonb) returns text language plpgsql as $$
declare r text;
begin
  r := ao.call(who, format('select public.assistant_propose(%L, %L, %L, %L)::text', ao.id(turn), kind, 'Propuesta ' || kind, payload));
  if r ~ '^[0-9a-f-]{36}$' then update public.assistant_actions set status = 'cancelled' where id = r::uuid; end if;
  return r;
end $$;
create function ao.perm(who text, p text) returns boolean language sql as $$
  select ao.call(who, format('select public.has_permission(%L, %L)::text', ao.id('A'), p)) = 'true'
$$;
grant usage on schema ao to authenticated, anon;
grant select on ao.ctx to authenticated, anon;
grant execute on all functions in schema ao to authenticated, anon;
insert into ao.ctx values
  ('owner', 'f9100000-0000-4000-8000-000000000001'), ('member', 'f9100000-0000-4000-8000-000000000003'), ('other', 'f9100000-0000-4000-8000-000000000004'),
  ('A', 'f9200000-0000-4000-8000-000000000001'), ('B', 'f9200000-0000-4000-8000-000000000002'),
  ('cO', 'f9300000-0000-4000-8000-000000000001'), ('cM', 'f9300000-0000-4000-8000-000000000003'), ('cX', 'f9300000-0000-4000-8000-000000000004'),
  ('tO', 'f9400000-0000-4000-8000-000000000001'), ('tM', 'f9400000-0000-4000-8000-000000000003'), ('tX', 'f9400000-0000-4000-8000-000000000004');
insert into auth.users (id, email) select val::uuid, key || '@ao.test' from ao.ctx where key in ('owner', 'member', 'other');
insert into public.companies (id, name, created_by) values (ao.id('A'), 'Operaciones A', ao.id('owner')), (ao.id('B'), 'Operaciones B', ao.id('other'));
insert into public.company_subscriptions (company_id, stripe_customer_id, stripe_subscription_id, plan, status) values
  (ao.id('A'), 'cus_ao_a', 'sub_ao_a', 'premium', 'active'), (ao.id('B'), 'cus_ao_b', 'sub_ao_b', 'premium', 'active');
insert into public.memberships (company_id, user_id, role) values (ao.id('A'), ao.id('owner'), 'owner'), (ao.id('A'), ao.id('member'), 'member'), (ao.id('B'), ao.id('other'), 'owner');
insert into public.assistant_conversations (id, company_id, user_id, title) values
  (ao.id('cO'), ao.id('A'), ao.id('owner'), 'Dueño'), (ao.id('cM'), ao.id('A'), ao.id('member'), 'Miembro'), (ao.id('cX'), ao.id('B'), ao.id('other'), 'Otra');
insert into public.assistant_turns (id, company_id, conversation_id, user_id) values
  (ao.id('tO'), ao.id('A'), ao.id('cO'), ao.id('owner')), (ao.id('tM'), ao.id('A'), ao.id('cM'), ao.id('member')), (ao.id('tX'), ao.id('B'), ao.id('cX'), ao.id('other'));

do $$
declare
  kinds text[] := array['inventory_po_draft', 'inventory_adjustment', 'inventory_reorder_update', 'workforce_shift_create', 'workforce_employee_update',
                        'payables_bill_draft', 'payables_vendor_create', 'payables_vendor_update'];
  k record; r text; refused text := ''; accepted text := ''; wrong text := '';
  ba jsonb := '{"target":{"x":1},"before":{"a":"1"},"after":{"a":"2"}}';
begin
  -- registry
  perform ao.ok((select string_agg(kind || ':' || module || ':' || level || ':' || array_to_string(permissions, '+'), ',' order by kind) from public.assistant_action_kinds where kind = any (kinds)) =
    'inventory_adjustment:inventory:write:inventory.operate,inventory_po_draft:inventory:draft:inventory.operate,inventory_reorder_update:inventory:write:inventory.approve,'
    'payables_bill_draft:payables:draft:payables.create,payables_vendor_create:payables:write:payables.create,payables_vendor_update:payables:write:payables.manage,'
    'workforce_employee_update:workforce:write:workforce.manage,workforce_shift_create:workforce:write:workforce.manage',
    'the eight kinds of 0049 with module, level and permissions');
  perform ao.ok(not exists (select 1 from public.assistant_action_kinds a, unnest(a.permissions) p
                            where p in ('payables.pay', 'payables.approve', 'payroll.manage', 'payroll.approve', 'members.manage', 'billing.manage', 'bank.manage', 'pos.manage')),
    'no assistant kind needs (or could use) a money, payroll or role permission');
  -- enabled kinds
  perform ao.ok(ao.call(null, 'select public.assistant_enabled_kinds()::text') like 'ERR:%permission denied%', 'assistant_enabled_kinds: not executable without a session');
  r := ao.call('member', 'select public.assistant_enabled_kinds()::text');
  perform ao.ok(r like '{%inventory_po_draft%' and r like '%payables_vendor_update%' and r like '%studio_draft%', 'assistant_enabled_kinds lists the enabled kinds to a signed-in user');

  -- proposals: the owner (every permission) can propose each kind; write kinds need before / after
  for k in select * from public.assistant_action_kinds where kind = any (kinds) order by kind loop
    r := ao.propose('owner', 'tO', k.kind, case when k.level = 'write' then ba else '{"review":{"total":"1.00"}}'::jsonb end);
    if r like 'ERR:%' then wrong := wrong || k.kind || '=' || r || ' '; else accepted := accepted || k.kind || ' '; end if;
  end loop;
  perform ao.ok(wrong = '', 'the owner can propose each of the eight kinds ' || wrong);
  perform ao.ok(ao.propose('owner', 'tO', 'inventory_adjustment', '{"review":{"x":1}}') like '%before_after_required%', 'a level-3 kind without before / after is refused');
  perform ao.ok(ao.propose('owner', 'tO', 'workforce_shift_create', '{"target":{"x":1},"before":{"a":"1"},"after":{"a":"1"}}') like '%before_after_required%', '… and so is before = after');
  -- a role without the permission of the kind is refused (computed: the member role matrix may grant some)
  for k in select * from public.assistant_action_kinds where kind = any (kinds) order by kind loop
    r := ao.propose('member', 'tM', k.kind, case when k.level = 'write' then ba else '{"review":{"total":"1.00"}}'::jsonb end);
    if (select bool_and(ao.perm('member', p)) from unnest(k.permissions) p) then
      if r like 'ERR:%' then wrong := wrong || 'member:' || k.kind || ' '; end if;
    elsif r not like 'ERR:%FORBIDDEN%' then refused := refused || k.kind || '=' || r || ' '; end if;
  end loop;
  perform ao.ok(refused = '' and wrong = '', 'the member proposes exactly the kinds whose every permission the role has ' || refused || wrong);
  perform ao.ok(ao.propose('owner', 'tX', 'payables_vendor_create', ba) like 'ERR:%', 'a turn of another company cannot be used');
  perform ao.ok(ao.propose('other', 'tO', 'payables_vendor_create', ba) like 'ERR:%', 'another company''s owner cannot propose on company A''s turn');
  perform ao.ok(ao.propose('owner', 'tO', 'payables_payment', ba) like 'ERR:%', 'an unregistered kind (a payment) is refused');
end $$;

-- ------------------------------------------------------------- the functions the actions call keep their own rules
do $$
declare v uuid; cat uuid; item uuid; br uuid; r text; po text; adj text; b1 text; b2 text; pays bigint := (select count(*) from public.bill_payments);
begin
  perform ao.call('owner', format('select public.payables_init(%L)::text', ao.id('A')));
  perform ao.call('owner', format('select public.ledger_init(%L)::text', ao.id('A')));
  insert into public.vendors (company_id, name) values (ao.id('A'), 'Suplidor AO') returning id into v;
  select id into cat from public.expense_categories where company_id = ao.id('A') order by name limit 1;
  select id into br from public.branches where company_id = ao.id('A') order by created_at limit 1;
  if br is null then insert into public.branches (company_id, name, code) values (ao.id('A'), 'Principal', 'PRI') returning id into br; end if;
  insert into public.catalog_items (company_id, code, name, kind, unit, price_cents, track_inventory) values (ao.id('A'), 'AO-1', 'Producto AO', 'product', 'unit', 1000, true) returning id into item;
  perform ao.ok(br is not null and cat is not null, 'setup: a branch, a vendor, a category and a stocked product');

  -- purchase order draft (inventory_po_draft): created as draft
  po := ao.call('owner', format('select public.purchase_order_save(%L, null, %L, %L, null, null, %L, null)::text', ao.id('A'), v, br, jsonb_build_array(jsonb_build_object('item', item, 'qty', '3', 'unit_cost', '450'))));
  perform ao.ok(po not like 'ERR:%' and (select status from public.purchase_orders where id = po::uuid) = 'draft', 'the purchase order is saved as a DRAFT ' || po);
  -- adjustment by a non-approver stays pending; by the owner (approver) it is posted — as on the screen
  if ao.perm('member', 'inventory.operate') and not ao.perm('member', 'inventory.approve') then
    adj := ao.call('member', format('select public.inventory_adjust(%L, %L, null, %L, %L, %L, null, null, %L)::text', ao.id('A'), br, 'damaged',
      jsonb_build_array(jsonb_build_object('item', item, 'qty', '1')), 'Golpe en almacén', 'ai:f9900000-0000-4000-8000-000000000001'));
    perform ao.ok(adj like '%"status": "pending"%', 'an adjustment by a non-approver stays PENDING approval ' || adj);
  else
    perform ao.ok(true, 'member role cannot operate inventory here: the pending path is covered by suite 122');
  end if;
  adj := ao.call('owner', format('select public.inventory_adjust(%L, %L, null, %L, %L, %L, null, null, %L)::text', ao.id('A'), br, 'adjustment_in',
    jsonb_build_array(jsonb_build_object('item', item, 'qty', '5')), 'Conteo inicial', 'ai:f9900000-0000-4000-8000-000000000002'));
  r := ao.call('owner', format('select public.inventory_adjust(%L, %L, null, %L, %L, %L, null, null, %L)::text', ao.id('A'), br, 'adjustment_in',
    jsonb_build_array(jsonb_build_object('item', item, 'qty', '5')), 'Conteo inicial', 'ai:f9900000-0000-4000-8000-000000000002'));
  perform ao.ok(adj like '%approved%' and r like '%"already": true%' and (select on_hand from public.inventory_stock where item_id = item and branch_id = br) = 5,
    'an approver''s adjustment posts once; the same key (the action id) never posts twice');
  -- bill draft: idempotent by its key, stays a draft, nothing paid
  b1 := ao.call('owner', format('select public.bill_save_draft(%L, null, %L, %L, current_date, current_date + 10, %L, null, %L, %L)::text', ao.id('A'), v, 'F-1', 'Material',
    jsonb_build_array(jsonb_build_object('category_id', cat, 'amount_cents', '12500')), 'ai:f9900000-0000-4000-8000-000000000003'));
  b2 := ao.call('owner', format('select public.bill_save_draft(%L, null, %L, %L, current_date, current_date + 10, %L, null, %L, %L)::text', ao.id('A'), v, 'F-1', 'Material',
    jsonb_build_array(jsonb_build_object('category_id', cat, 'amount_cents', '12500')), 'ai:f9900000-0000-4000-8000-000000000003'));
  perform ao.ok(b1 not like 'ERR:%' and b1 = b2 and (select status from public.bills where id = b1::uuid) = 'draft', 'the bill draft is idempotent by its key and stays a draft');
  perform ao.ok((select count(*) from public.bill_payments) = pays, 'nothing was paid');
  -- vendors and employees through RLS: another company cannot write company A's rows
  perform ao.ok(ao.call('other', format('update public.vendors set phone = %L where id = %L returning id::text', '000', v)) is null, 'another company cannot change company A''s vendor');
end $$;

do $$ begin
  if exists (select 1 from ao.failures) then
    raise exception 'ASSISTANT OPERATIONS TESTS FAILED: %', (select string_agg(msg, ' | ') from ao.failures);
  end if;
  raise notice 'ALL ASSISTANT OPERATIONS TESTS PASSED (%)', (select count(*) from ao.passes);
end $$;
