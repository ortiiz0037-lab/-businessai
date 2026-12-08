-- Rollback of draft 0051 (perpetual inventory in the ledger). Refuses while inventory entries exist (posted entries
-- are never removed; turn it off instead) — nothing is changed then. The system accounts it created stay if they
-- were used; unused ones are removed.
begin;
do $$ begin
  if exists (select 1 from public.journal_entries where source in ('inventory', 'inventory_opening')) then
    raise exception 'BA0051 rollback: inventory entries exist in the ledger; turn inventory accounting off instead. Nothing was changed.';
  end if;
end $$;
drop trigger if exists ba_inventory_ledger on public.inventory_movements;
drop function if exists ba_private.inv_ledger_movement();
drop function if exists public.inventory_ledger_set(uuid, boolean, uuid);
drop function if exists public.inventory_ledger_status(uuid);
drop function if exists ba_private.inv_book_value(uuid);
drop function if exists ba_private.inv_ledger_balance(uuid);
drop function if exists ba_private.inv_account(uuid, text);
drop table if exists public.inventory_ledger_settings;
-- unused system accounts of 0051 (the guard refuses deleting system accounts: bypass only for these, unused)
alter table public.ledger_accounts disable trigger ba_ledger_account_guard;
delete from public.ledger_accounts a where a.system_key in ('inventory', 'cost_of_sales', 'inventory_adjustments', 'goods_received')
  and not exists (select 1 from public.journal_lines l where l.account_id = a.id);
alter table public.ledger_accounts enable trigger ba_ledger_account_guard;
alter table public.journal_entries drop constraint if exists journal_entries_source_check;
alter table public.journal_entries add constraint journal_entries_source_check
  check (source in ('manual', 'invoice', 'invoice_void', 'payment', 'reversal', 'bill', 'bill_void', 'bill_payment', 'bill_payment_void', 'payment_void',
                    'bank_adjustment', 'bank_reconciliation', 'payroll', 'payroll_void', 'payroll_payment', 'payroll_payment_void',
                    'pos_sale', 'pos_sale_void', 'pos_refund', 'pos_settlement', 'pos_cash_difference'));
commit;
