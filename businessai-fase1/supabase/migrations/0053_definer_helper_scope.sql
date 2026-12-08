-- =====================================================================
-- BusinessAI · Migration 0053 · Read helpers answer only within the caller's permissions
-- =====================================================================
-- STAGING-GATE: approval required (scripts/staging/draft-gate.sh: applied only when named in APPROVED_DRAFTS)
-- STATUS: DRAFT — NOT APPLIED ANYWHERE (gated by STAGING-GATE). Requires migrations up to 0045 (independent of 0046–0052).
-- Tested only on local databases (supabase/tests/local/137_helper_scope.test.sql, scenario 64).
--
-- Defect fixed: twelve small SECURITY DEFINER helpers, executable by every signed-in user because policies and
-- triggers use them, answered for ANY record whose exact id the caller knew, in any company:
--   invoice_paid (amount paid of an invoice), bill_status, inventory_on_hand, ledger_base_currency,
--   payroll_run_published, and — found by the same review — bank_rec_closed, category_active,
--   category_in_company, payables_company_gone, fs_class, finance_object_bill, hr_object_employee.
-- Each now answers only when the caller may see that data (the same permission as the SELECT policy of the
-- table it reads, plus the permissions of the module functions that legitimately call it). Otherwise it
-- answers exactly as for a record that does not exist (null / false), so it is not an existence oracle either.
--
-- Trusted callers keep the previous behaviour, so no protection that relies on these helpers changes:
--   * server-side code without a user (service_role: scheduler, webhooks, SQL editor; auth.uid() is null);
--   * code running inside a trigger (pg_trigger_depth() > 0): the triggers defined by the migrations, which
--     already check the company of the row being written.
-- ba_private.pos_available (POS sale) reads the stock through ba_private.inv_on_hand directly: a cashier
-- does not need inventory.view for the sale to check availability.
begin;
set local lock_timeout = '5s';

do $$ begin
  if to_regprocedure('public.invoice_paid(uuid)') is null or to_regprocedure('public.bill_status(uuid)') is null
     or to_regprocedure('public.inventory_on_hand(uuid, uuid, uuid, uuid)') is null or to_regprocedure('public.ledger_base_currency(uuid)') is null
     or to_regprocedure('public.payroll_run_published(uuid)') is null or to_regprocedure('public.bank_rec_closed(uuid)') is null
     or to_regprocedure('public.category_active(uuid)') is null or to_regprocedure('public.category_in_company(uuid, uuid)') is null
     or to_regprocedure('public.payables_company_gone(uuid)') is null or to_regprocedure('public.fs_class(uuid)') is null
     or to_regprocedure('public.finance_object_bill(text)') is null or to_regprocedure('public.hr_object_employee(text)') is null
     or to_regprocedure('ba_private.pos_available(uuid, uuid, uuid, uuid)') is null or to_regprocedure('public.inventory_branch_ok(uuid, uuid)') is null
     or to_regprocedure('public.bill_visible(uuid)') is null or to_regprocedure('public.payroll_self_in_run(uuid)') is null
     or to_regprocedure('public.account_deletion_request(text)') is null then
    raise exception 'BA0053: requires migrations up to 0045';
  end if;
end $$;

-- server-side caller without a user, or code running inside a migration-defined trigger
create or replace function ba_private.helper_trusted() returns boolean
language sql volatile security definer set search_path = '' as $$
  select (select auth.uid()) is null or pg_trigger_depth() > 0
$$;

-- previous body of inventory_on_hand, for internal callers only
create or replace function ba_private.inv_on_hand(branch uuid, item uuid, variant uuid, location uuid default null)
returns numeric language sql stable security definer set search_path = '' as $$
  select case when location is null
    then coalesce((select s.on_hand from public.inventory_stock s where s.branch_id = branch and s.item_id = item and s.variant_key = ba_private.inv_vkey(variant)), 0)
    else coalesce((select s.on_hand from public.inventory_location_stock s where s.branch_id = branch and s.location_key = location and s.item_id = item
                     and s.variant_key = ba_private.inv_vkey(variant)), 0) end
$$;

-- ------------------------------------------------------------------ the five helpers
create or replace function public.invoice_paid(doc uuid)
returns numeric language sql stable security definer set search_path = '' as $$
  select case when ba_private.helper_trusted()
                or exists (select 1 from public.documents d where d.id = doc
                           and (public.has_permission(d.company_id, 'payments.view') or public.has_permission(d.company_id, 'payments.record')
                                or public.has_permission(d.company_id, 'payments.void') or public.has_permission(d.company_id, 'receivables.view')
                                or public.has_permission(d.company_id, 'receivables.manage') or public.has_permission(d.company_id, 'accounting.view')))
         then (select coalesce(sum(p.amount), 0) from public.payments p where p.document_id = doc and p.voided_at is null) end
$$;

create or replace function public.bill_status(bill uuid)
returns text language sql stable security definer set search_path = '' as $$
  select b.status from public.bills b where b.id = bill and (ba_private.helper_trusted() or public.bill_visible(b.id))
$$;

create or replace function public.inventory_on_hand(branch uuid, item uuid, variant uuid, location uuid default null)
returns numeric language sql stable security definer set search_path = '' as $$
  select case when ba_private.helper_trusted()
                or exists (select 1 from public.branches b where b.id = branch
                           and (public.has_permission(b.company_id, 'inventory.view') or public.has_permission(b.company_id, 'inventory.operate')
                                or public.has_permission(b.company_id, 'inventory.approve'))
                           and public.inventory_branch_ok(b.company_id, b.id))
         then ba_private.inv_on_hand(branch, item, variant, location) end
$$;

create or replace function public.ledger_base_currency(target uuid)
returns text language sql stable security definer set search_path = '' as $$
  select s.base_currency from public.ledger_settings s
  where s.company_id = target
    and (ba_private.helper_trusted() or public.has_permission(target, 'accounting.view')
         or public.has_permission(target, 'payables.view') or public.has_permission(target, 'payables.create'))
$$;

create or replace function public.payroll_run_published(run uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.payroll_runs r where r.id = run and r.status in ('approved', 'paid')
                 and (ba_private.helper_trusted() or public.has_permission(r.company_id, 'payroll.view') or public.payroll_self_in_run(r.id)))
$$;

-- ------------------------------------------------------------------ same defect, found by the review
create or replace function public.bank_rec_closed(rec uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select r.status = 'closed' from public.bank_reconciliations r where r.id = rec
                   and (ba_private.helper_trusted() or public.has_permission(r.company_id, 'bank.view')
                        or public.has_permission(r.company_id, 'bank.manage') or public.has_permission(r.company_id, 'bank.reconcile'))), false)
$$;

create or replace function public.category_active(category uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select c.status = 'active' from public.expense_categories c where c.id = category
                   and (ba_private.helper_trusted() or public.has_permission(c.company_id, 'payables.view')
                        or public.has_permission(c.company_id, 'payables.create'))), false)
$$;

create or replace function public.category_in_company(category uuid, target uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.expense_categories c where c.id = category and c.company_id = target
                 and (ba_private.helper_trusted() or public.is_company_member(target)))
$$;

-- only meaningful inside the delete triggers; a signed-in user learns nothing about other companies
create or replace function public.payables_company_gone(target uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select case when ba_private.helper_trusted() then not exists (select 1 from public.companies c where c.id = target)
              when public.is_company_member(target) then false end
$$;

create or replace function public.fs_class(account uuid)
returns text language sql stable security definer set search_path = '' as $$
  select coalesce(a.statement_class,
    case a.type
      when 'asset' then case
        when a.system_key = 'cash' or a.code ~ '^10' or exists (select 1 from public.bank_accounts b where b.ledger_account_id = a.id) then 'cash'
        when a.code ~ '^1[5-9]' then 'non_current_asset' else 'current_asset' end
      when 'liability' then case when a.code ~ '^2[5-9]' then 'non_current_liability' else 'current_liability' end
      when 'equity' then case when a.system_key = 'retained_earnings' then 'retained_earnings' else 'equity' end
      when 'revenue' then case when a.code ~ '^4[5-9]' then 'other_income' else 'operating_revenue' end
      else case when a.code ~ '^5' then 'cost_of_sales' when a.code ~ '^8' then 'other_expense' when a.code ~ '^9' then 'income_tax' else 'operating_expense' end
    end)
  from public.ledger_accounts a where a.id = account
    and (ba_private.helper_trusted() or public.has_permission(a.company_id, 'accounting.view'))
$$;

create or replace function public.finance_object_bill(object_name text)
returns uuid language sql stable security definer set search_path = '' as $$
  select b.id from public.bills b
  where array_length(string_to_array(object_name, '/'), 1) = 3
    and (string_to_array(object_name, '/'))[2] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and b.id = ((string_to_array(object_name, '/'))[2])::uuid
    and b.company_id = public.storage_company_id(object_name)
    and (ba_private.helper_trusted() or public.is_company_member(b.company_id))
$$;

create or replace function public.hr_object_employee(object_name text)
returns uuid language sql stable security definer set search_path = '' as $$
  select e.id from public.employees e
  where array_length(string_to_array(object_name, '/'), 1) = 3
    and (string_to_array(object_name, '/'))[2] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and e.id = ((string_to_array(object_name, '/'))[2])::uuid
    and e.company_id = public.storage_company_id(object_name)
    and (ba_private.helper_trusted() or public.is_company_member(e.company_id))
$$;

-- POS availability: reads the stock directly (the sale already checked the cashier's POS permission)
create or replace function ba_private.pos_available(target uuid, branch uuid, item uuid, variant uuid)
returns numeric language sql stable security definer set search_path = '' as $$
  select ba_private.inv_on_hand(branch, item, variant)
       - coalesce((select sum(r.quantity) from public.inventory_reservations r where r.company_id = target and r.branch_id = branch and r.item_id = item
                     and ba_private.inv_vkey(r.variant_id) = ba_private.inv_vkey(variant) and r.status = 'active'), 0)
       - coalesce((select sum(coalesce(l.qty_prepared, l.qty_requested)) from public.inventory_transfer_lines l join public.inventory_transfers t on t.id = l.transfer_id
                     where t.from_branch_id = branch and l.item_id = item and ba_private.inv_vkey(l.variant_id) = ba_private.inv_vkey(variant) and t.status in ('approved', 'prepared')), 0)
$$;

-- grants: unchanged for the public helpers (policies and triggers run as the signed-in user); internal ones closed
revoke all on function ba_private.helper_trusted(), ba_private.inv_on_hand(uuid, uuid, uuid, uuid), ba_private.pos_available(uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
do $$
declare f text;
begin
  foreach f in array array['invoice_paid(uuid)', 'bill_status(uuid)', 'inventory_on_hand(uuid, uuid, uuid, uuid)', 'ledger_base_currency(uuid)',
    'payroll_run_published(uuid)', 'bank_rec_closed(uuid)', 'category_active(uuid)', 'category_in_company(uuid, uuid)', 'payables_company_gone(uuid)',
    'fs_class(uuid)', 'finance_object_bill(text)', 'hr_object_employee(text)'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated, service_role', f);
  end loop;
end $$;

-- ------------------------------------------------------------------ self-check
do $$
declare f text;
begin
  if has_function_privilege('authenticated', 'ba_private.helper_trusted()', 'execute')
     or has_function_privilege('authenticated', 'ba_private.inv_on_hand(uuid, uuid, uuid, uuid)', 'execute')
     or has_function_privilege('authenticated', 'ba_private.pos_available(uuid, uuid, uuid, uuid)', 'execute') then
    raise exception 'BA0053 self-check failed: internal helpers callable by API roles';
  end if;
  foreach f in array array['public.invoice_paid(uuid)', 'public.bill_status(uuid)', 'public.inventory_on_hand(uuid, uuid, uuid, uuid)',
    'public.ledger_base_currency(uuid)', 'public.payroll_run_published(uuid)', 'public.bank_rec_closed(uuid)', 'public.category_active(uuid)',
    'public.category_in_company(uuid, uuid)', 'public.payables_company_gone(uuid)', 'public.fs_class(uuid)', 'public.finance_object_bill(text)',
    'public.hr_object_employee(text)'] loop
    if has_function_privilege('anon', f, 'execute') or not has_function_privilege('authenticated', f, 'execute') then
      raise exception 'BA0053 self-check failed: grants of %', f;
    end if;
    if position('helper_trusted' in (select p.prosrc from pg_proc p where p.oid = f::regprocedure)) = 0 then
      raise exception 'BA0053 self-check failed: % is not scoped', f;
    end if;
  end loop;
end $$;

commit;
