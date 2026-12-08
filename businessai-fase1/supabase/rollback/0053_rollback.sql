-- Rollback of draft 0053 (read helpers scoped to the caller's permissions): the twelve helpers and
-- ba_private.pos_available return to their previous bodies (0024, 0025, 0026, 0027, 0033, 0034, 0043, 0044);
-- ba_private.helper_trusted and ba_private.inv_on_hand are dropped. No data is touched.
begin;
CREATE OR REPLACE FUNCTION public.invoice_paid(doc uuid)
 RETURNS numeric
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select coalesce(sum(p.amount), 0) from public.payments p where p.document_id = doc and p.voided_at is null
$function$

;

CREATE OR REPLACE FUNCTION public.bill_status(bill uuid)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select b.status from public.bills b where b.id = bill
$function$

;

CREATE OR REPLACE FUNCTION public.inventory_on_hand(branch uuid, item uuid, variant uuid, location uuid DEFAULT NULL::uuid)
 RETURNS numeric
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select case when location is null
    then coalesce((select s.on_hand from public.inventory_stock s where s.branch_id = branch and s.item_id = item and s.variant_key = ba_private.inv_vkey(variant)), 0)
    else coalesce((select s.on_hand from public.inventory_location_stock s where s.branch_id = branch and s.location_key = location and s.item_id = item
                     and s.variant_key = ba_private.inv_vkey(variant)), 0) end
$function$

;

CREATE OR REPLACE FUNCTION public.ledger_base_currency(target uuid)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select s.base_currency from public.ledger_settings s where s.company_id = target
$function$

;

CREATE OR REPLACE FUNCTION public.payroll_run_published(run uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select exists (select 1 from public.payroll_runs r where r.id = run and r.status in ('approved', 'paid'))
$function$

;

CREATE OR REPLACE FUNCTION public.bank_rec_closed(rec uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select coalesce((select r.status = 'closed' from public.bank_reconciliations r where r.id = rec), false)
$function$

;

CREATE OR REPLACE FUNCTION public.category_active(category uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select coalesce((select c.status = 'active' from public.expense_categories c where c.id = category), false)
$function$

;

CREATE OR REPLACE FUNCTION public.category_in_company(category uuid, target uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select exists (select 1 from public.expense_categories c where c.id = category and c.company_id = target)
$function$

;

CREATE OR REPLACE FUNCTION public.payables_company_gone(target uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select not exists (select 1 from public.companies c where c.id = target)
$function$

;

CREATE OR REPLACE FUNCTION public.fs_class(account uuid)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$

;

CREATE OR REPLACE FUNCTION public.finance_object_bill(object_name text)
 RETURNS uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select b.id from public.bills b
  where array_length(string_to_array(object_name, '/'), 1) = 3
    and (string_to_array(object_name, '/'))[2] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and b.id = ((string_to_array(object_name, '/'))[2])::uuid
    and b.company_id = public.storage_company_id(object_name)
$function$

;

CREATE OR REPLACE FUNCTION public.hr_object_employee(object_name text)
 RETURNS uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select e.id from public.employees e
  where array_length(string_to_array(object_name, '/'), 1) = 3
    and (string_to_array(object_name, '/'))[2] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and e.id = ((string_to_array(object_name, '/'))[2])::uuid
    and e.company_id = public.storage_company_id(object_name)
$function$

;

CREATE OR REPLACE FUNCTION ba_private.pos_available(target uuid, branch uuid, item uuid, variant uuid)
 RETURNS numeric
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select public.inventory_on_hand(branch, item, variant)
       - coalesce((select sum(r.quantity) from public.inventory_reservations r where r.company_id = target and r.branch_id = branch and r.item_id = item
                     and ba_private.inv_vkey(r.variant_id) = ba_private.inv_vkey(variant) and r.status = 'active'), 0)
       - coalesce((select sum(coalesce(l.qty_prepared, l.qty_requested)) from public.inventory_transfer_lines l join public.inventory_transfers t on t.id = l.transfer_id
                     where t.from_branch_id = branch and l.item_id = item and ba_private.inv_vkey(l.variant_id) = ba_private.inv_vkey(variant) and t.status in ('approved', 'prepared')), 0)
$function$

;

drop function if exists ba_private.inv_on_hand(uuid, uuid, uuid, uuid);
drop function if exists ba_private.helper_trusted();
revoke all on function ba_private.pos_available(uuid, uuid, uuid, uuid) from public, anon, authenticated;
commit;
