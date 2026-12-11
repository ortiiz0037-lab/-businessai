-- =====================================================================
-- BusinessAI · Migration 0051 · Perpetual inventory in the ledger (cost of sales) — OFF by default
-- =====================================================================
-- STAGING-GATE: approval required (scripts/staging/draft-gate.sh: applied only when named in APPROVED_DRAFTS)
-- STATUS: DRAFT — NOT APPLIED ANYWHERE (gated by STAGING-GATE). Requires 0043 (inventory), 0044 (POS / journal sources) and 0023
-- (ledger). Tested only on local databases (supabase/tests/local/135_inventory_ledger.test.sql, scenario 61).
--
-- Nothing changes for a company until someone with accounting.manage AND accounting.post turns it on, on screen
-- (docs/INVENTORY.md §4: an owner / accountant decision). This draft does not choose any tax or valuation
-- criterion for the company beyond what the inventory module already computes:
--   * valuation: the weighted average the inventory module already keeps per branch (0043). FIFO is NOT offered for
--     posting: 0043 re-prices the FIFO layers on a revaluation without recording the FIFO value change, so a FIFO
--     ledger could not be kept exact. Amount of each movement = its avg_cost_cents (signed, integer cents).
--   * accounts (system accounts created on a free code, never renaming or re-using the company's own):
--       inventory              ~1300 asset      Inventario
--       cost_of_sales          ~5010 expense    Costo de ventas (inventario)
--       inventory_adjustments  ~5100 expense    Ajustes de inventario (mermas, conteos, revaluaciones)
--       goods_received         ~2050 liability  Mercancía recibida por facturar
--   * postings (one entry per movement, idempotency key inventory:<movement id>):
--       sale / customer_return            Cost of sales      ↔ Inventory
--       receipt / vendor_return           Inventory          ↔ Goods received not invoiced
--       adjustments, damaged, lost, unsellable, counts, openings after activation, revaluation
--                                         Inventory adjustments ↔ Inventory
--       correction                        the account of the movement it corrects (a sale correction → cost of sales)
--       transfer_out / transfer_in        nothing (the same Inventory account)
--     Date: the movement's day in the company zone; a closed period or a future day posts on today (never reopens).
--   * Turning it on posts ONE opening entry: Inventory = the book value (on hand × average cost) − what the Inventory
--     account already holds, against an account the user CHOOSES (equity, liability or asset). Turning it off stops
--     new postings; nothing posted is changed. Turning it on again trues up the difference the same way.
--   * Purchases: vendor bills keep posting to their category's account. For merchandise, the company maps that
--     expense category to the «Goods received not invoiced» account (screen /payables/categories), so receipt + bill
--     net to zero there; the page says so. This draft does not change any category by itself.
-- Rollback: supabase/rollback/0051_rollback.sql (refuses while inventory entries exist).
-- =====================================================================

begin;

set local lock_timeout = '5s';

do $$ begin
  if to_regclass('public.inventory_movements') is null or to_regprocedure('public.ledger_post(uuid, date, text, text, text, uuid, jsonb, text, uuid, text)') is null
     or to_regprocedure('ba_private.pos_account(uuid, text)') is null then
    raise exception 'BA0051: requires 0023 (ledger), 0043 (inventory) and 0044 (POS)';
  end if;
end $$;

alter table public.journal_entries drop constraint if exists journal_entries_source_check;
alter table public.journal_entries add constraint journal_entries_source_check
  check (source in ('manual', 'invoice', 'invoice_void', 'payment', 'reversal', 'bill', 'bill_void', 'bill_payment', 'bill_payment_void', 'payment_void',
                    'bank_adjustment', 'bank_reconciliation', 'payroll', 'payroll_void', 'payroll_payment', 'payroll_payment_void',
                    'pos_sale', 'pos_sale_void', 'pos_refund', 'pos_settlement', 'pos_cash_difference', 'inventory', 'inventory_opening'));

create table if not exists public.inventory_ledger_settings (
  company_id uuid primary key references public.companies(id) on delete cascade,
  enabled boolean not null default false,
  method text not null default 'average' check (method = 'average'),
  activated_at timestamptz,
  changed_by uuid references auth.users(id) on delete set null,
  changed_at timestamptz not null default now(),
  last_opening_entry uuid
);
alter table public.inventory_ledger_settings enable row level security;
revoke all on public.inventory_ledger_settings from public, anon, authenticated;
grant select on public.inventory_ledger_settings to authenticated;
grant all on public.inventory_ledger_settings to service_role;
drop policy if exists ba_inventory_ledger_settings_select on public.inventory_ledger_settings;
create policy ba_inventory_ledger_settings_select on public.inventory_ledger_settings for select to authenticated
  using (public.has_permission(company_id, 'accounting.view'));

-- system accounts of inventory accounting (created once per company, on a free code)
create or replace function ba_private.inv_account(target uuid, sk text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare a uuid; c integer; nm text; nm_en text; ty text; base integer;
begin
  perform public.ledger_ensure_chart(target);
  select id into a from public.ledger_accounts where company_id = target and system_key = sk;
  if a is not null then return a; end if;
  case sk
    when 'inventory' then base := 1300; nm := 'Inventario'; nm_en := 'Inventory'; ty := 'asset';
    when 'cost_of_sales' then base := 5010; nm := 'Costo de ventas (inventario)'; nm_en := 'Cost of sales (inventory)'; ty := 'expense';
    when 'inventory_adjustments' then base := 5100; nm := 'Ajustes de inventario'; nm_en := 'Inventory adjustments'; ty := 'expense';
    when 'goods_received' then base := 2050; nm := 'Mercancía recibida por facturar'; nm_en := 'Goods received not invoiced'; ty := 'liability';
    else raise exception 'LEDGER_ACCOUNT_MISSING' using errcode = 'P0001', hint = sk;
  end case;
  perform pg_advisory_xact_lock(hashtextextended('ba_inv_acct:' || target::text, 0));
  select id into a from public.ledger_accounts where company_id = target and system_key = sk;
  if a is not null then return a; end if;
  c := base;
  while exists (select 1 from public.ledger_accounts where company_id = target and code = c::text) loop c := c + 1; end loop;
  insert into public.ledger_accounts (company_id, code, name, name_en, type, system_key, description)
  values (target, c::text, nm, nm_en, ty, sk, 'Creada por el inventario contable (0051).') returning id into a;
  return a;
end $$;
revoke all on function ba_private.inv_account(uuid, text) from public, anon, authenticated;

-- book value of the inventory under weighted average (what /inventory shows), in cents
create or replace function ba_private.inv_book_value(target uuid)
returns bigint language sql stable security definer set search_path = '' as $$
  select coalesce(sum(round(s.on_hand * s.avg_cost_cents)), 0)::bigint from public.inventory_stock s where s.company_id = target
$$;
create or replace function ba_private.inv_ledger_balance(target uuid)
returns bigint language sql stable security definer set search_path = '' as $$
  select coalesce(sum(l.debit_cents - l.credit_cents), 0)::bigint
  from public.journal_lines l join public.ledger_accounts a on a.id = l.account_id
  where l.company_id = target and a.system_key = 'inventory'
$$;
revoke all on function ba_private.inv_book_value(uuid), ba_private.inv_ledger_balance(uuid) from public, anon, authenticated;

-- the entry of one movement (called by the trigger; nothing when the company has not turned it on)
create or replace function ba_private.inv_ledger_movement()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  amt bigint := coalesce(new.avg_cost_cents, 0);
  k text := new.kind;
  other text;
  on_date date;
  inv uuid; oth uuid;
begin
  if not exists (select 1 from public.inventory_ledger_settings s where s.company_id = new.company_id and s.enabled) then return null; end if;
  if amt = 0 or k in ('transfer_out', 'transfer_in') then return null; end if;
  if k = 'correction' then select m.kind into k from public.inventory_movements m where m.id = new.corrects_id; end if;
  other := case when k in ('sale', 'customer_return') then 'cost_of_sales'
                when k in ('receipt', 'vendor_return') then 'goods_received'
                when k in ('transfer_out', 'transfer_in') then null
                else 'inventory_adjustments' end;
  if other is null then return null; end if;
  inv := ba_private.inv_account(new.company_id, 'inventory');
  oth := ba_private.inv_account(new.company_id, other);
  on_date := (new.occurred_at at time zone 'America/Puerto_Rico')::date;
  if on_date > public.ba_today() or public.ledger_period_closed(new.company_id, on_date) then on_date := public.ba_today(); end if;
  perform public.ledger_post(new.company_id, on_date,
    left(case new.kind when 'sale' then 'Costo de venta' when 'customer_return' then 'Devolución de cliente (costo)' when 'receipt' then 'Recepción de mercancía'
           when 'vendor_return' then 'Devolución a proveedor' when 'revaluation' then 'Revaluación de inventario' when 'correction' then 'Corrección de inventario'
           else 'Ajuste de inventario' end || ' #' || new.id, 300),
    'INV-' || new.id, 'inventory', null,
    jsonb_build_array(
      jsonb_build_object('account', inv, 'debit', greatest(amt, 0)::text, 'credit', greatest(-amt, 0)::text, 'memo', left(coalesce(new.reason, ''), 200)),
      jsonb_build_object('account', oth, 'debit', greatest(-amt, 0)::text, 'credit', greatest(amt, 0)::text)),
    'inventory:' || new.id);
  return null;
end $$;
revoke all on function ba_private.inv_ledger_movement() from public, anon, authenticated;
drop trigger if exists ba_inventory_ledger on public.inventory_movements;
create trigger ba_inventory_ledger after insert on public.inventory_movements for each row execute function ba_private.inv_ledger_movement();

-- turn it on (with the opening / true-up entry against the account the user chose) or off
create or replace function public.inventory_ledger_set(target uuid, p_enabled boolean, opening_account uuid default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := (select auth.uid());
  s public.inventory_ledger_settings;
  diff bigint; inv uuid; acc public.ledger_accounts; eid uuid;
begin
  if uid is null or not public.has_permission(target, 'accounting.manage') or not public.has_permission(target, 'accounting.post') then
    raise exception 'FORBIDDEN' using errcode = 'P0001';
  end if;
  if p_enabled is null then raise exception 'INVALID' using errcode = 'P0001'; end if;
  perform pg_advisory_xact_lock(hashtextextended('ba_inv_ledger:' || target::text, 0));
  insert into public.inventory_ledger_settings (company_id) values (target) on conflict do nothing;
  select * into s from public.inventory_ledger_settings where company_id = target for update;
  if s.enabled = p_enabled then return s.last_opening_entry; end if;
  if not p_enabled then
    update public.inventory_ledger_settings set enabled = false, changed_by = uid, changed_at = now() where company_id = target;
    perform public.ledger_log(target, 'inventory_ledger', target::text, 'disabled', '{}');
    return null;
  end if;
  -- on: every stock movement is serialised per item; the company lock above serialises the switch itself
  inv := ba_private.inv_account(target, 'inventory');
  diff := ba_private.inv_book_value(target) - ba_private.inv_ledger_balance(target);
  if diff <> 0 then
    if opening_account is null then raise exception 'OPENING_ACCOUNT_REQUIRED' using errcode = 'P0001', hint = diff::text; end if;
    select * into acc from public.ledger_accounts where id = opening_account and company_id = target;
    if acc.id is null or acc.status <> 'active' or acc.type not in ('equity', 'liability', 'asset') or acc.id = inv then
      raise exception 'OPENING_ACCOUNT_INVALID' using errcode = 'P0001';
    end if;
    eid := public.ledger_post(target, public.ba_today(), 'Saldo inicial de inventario (costo promedio)', 'INV-OPEN', 'inventory_opening', null,
      jsonb_build_array(
        jsonb_build_object('account', inv, 'debit', greatest(diff, 0)::text, 'credit', greatest(-diff, 0)::text),
        jsonb_build_object('account', acc.id, 'debit', greatest(-diff, 0)::text, 'credit', greatest(diff, 0)::text)),
      'inventory_opening:' || gen_random_uuid());
  end if;
  update public.inventory_ledger_settings set enabled = true, activated_at = now(), changed_by = uid, changed_at = now(),
    last_opening_entry = coalesce(eid, last_opening_entry) where company_id = target;
  perform public.ledger_log(target, 'inventory_ledger', target::text, 'enabled', jsonb_build_object('opening_cents', diff, 'entry', eid, 'method', 'average'));
  return eid;
end $$;
revoke all on function public.inventory_ledger_set(uuid, boolean, uuid) from public, anon;
grant execute on function public.inventory_ledger_set(uuid, boolean, uuid) to authenticated;

-- reconciliation: the inventory module's book value against the Inventory account (accounting.view)
create or replace function public.inventory_ledger_status(target uuid)
returns table (enabled boolean, method text, activated_at timestamptz, book_value_cents bigint, ledger_balance_cents bigint, difference_cents bigint,
               cost_of_sales_cents bigint, adjustments_cents bigint)
language plpgsql stable security definer set search_path = '' as $$
begin
  if (select auth.uid()) is null or not public.has_permission(target, 'accounting.view') or not public.has_permission(target, 'inventory.approve') then
    raise exception 'FORBIDDEN' using errcode = 'P0001';
  end if;
  return query
  select coalesce(s.enabled, false), coalesce(s.method, 'average'), s.activated_at, ba_private.inv_book_value(target), ba_private.inv_ledger_balance(target),
         ba_private.inv_book_value(target) - ba_private.inv_ledger_balance(target),
         (select coalesce(sum(l.debit_cents - l.credit_cents), 0)::bigint from public.journal_lines l join public.ledger_accounts a on a.id = l.account_id
           where l.company_id = target and a.system_key = 'cost_of_sales'),
         (select coalesce(sum(l.debit_cents - l.credit_cents), 0)::bigint from public.journal_lines l join public.ledger_accounts a on a.id = l.account_id
           where l.company_id = target and a.system_key = 'inventory_adjustments')
  from (select 1) x left join public.inventory_ledger_settings s on s.company_id = target;
end $$;
revoke all on function public.inventory_ledger_status(uuid) from public, anon;
grant execute on function public.inventory_ledger_status(uuid) to authenticated;

do $$ begin
  if has_function_privilege('anon', 'public.inventory_ledger_set(uuid, boolean, uuid)', 'execute')
     or has_function_privilege('anon', 'public.inventory_ledger_status(uuid)', 'execute')
     or has_function_privilege('authenticated', 'ba_private.inv_account(uuid, text)', 'execute') then
    raise exception 'BA0051 self-check failed: grants';
  end if;
  if exists (select 1 from public.inventory_ledger_settings where enabled) and not exists (select 1 from public.inventory_ledger_settings where changed_by is not null) then
    raise exception 'BA0051 self-check failed: enabled without a user';
  end if;
end $$;

commit;
