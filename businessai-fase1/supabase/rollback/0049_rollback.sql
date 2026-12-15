-- Rollback of draft 0049. Refuses while any action of its kinds exists (they reference the kinds; deleting
-- them would lose the audit trail of what the assistant proposed). Nothing is changed then.
begin;

do $$ begin
  if exists (select 1 from public.assistant_actions where kind in ('inventory_po_draft', 'inventory_adjustment', 'inventory_reorder_update', 'workforce_shift_create',
        'workforce_employee_update', 'payables_bill_draft', 'payables_vendor_create', 'payables_vendor_update')) then
    raise exception 'BA0049 rollback: assistant actions of the 0049 kinds exist. Nothing was changed.';
  end if;
end $$;
drop function if exists public.assistant_enabled_kinds();
delete from public.assistant_action_kinds where kind in ('inventory_po_draft', 'inventory_adjustment', 'inventory_reorder_update', 'workforce_shift_create',
  'workforce_employee_update', 'payables_bill_draft', 'payables_vendor_create', 'payables_vendor_update');

commit;
