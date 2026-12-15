-- =====================================================================
-- BusinessAI · Migration 0049 · Assistant actions for inventory, workforce and payables
-- =====================================================================
-- STAGING-GATE: approval required (scripts/staging/draft-gate.sh: applied only when named in APPROVED_DRAFTS)
-- STATUS: DRAFT — NOT APPLIED ANYWHERE (gated by STAGING-GATE). Requires 0046 (assistant_action_kinds) and 0047 (levels write /
-- important enabled in assistant_propose). Tested only on local databases (supabase/tests/local, scenario 59).
--
-- New kinds (module · level · every permission needed to PROPOSE; the database function each action calls
-- re-checks its own permission at execution time):
--   inventory_po_draft         inventory  draft  inventory.operate   purchase order DRAFT (never submitted / approved / received)
--   inventory_adjustment       inventory  write  inventory.operate   stock adjustment through inventory_adjust: PENDING approval
--                                                                    unless the user is an approver (as on screen); never a sale
--   inventory_reorder_update   inventory  write  inventory.approve   min / max / reorder point / reorder quantity of a product
--   workforce_shift_create     workforce  write  workforce.manage    one scheduled shift (no punches, no pay)
--   workforce_employee_update  workforce  write  workforce.manage    contact data, department, position (NEVER pay, status or rate)
--   payables_bill_draft        payables   draft  payables.create     vendor bill DRAFT (never submitted / approved / paid)
--   payables_vendor_create     payables   write  payables.create     a vendor (no bank details)
--   payables_vendor_update     payables   write  payables.manage     vendor contact data (no bank details)
-- Level 5 stays screen-only: no kind approves, pays, receives goods, closes payroll, changes pay or deletes.
-- Rollback: supabase/rollback/0049_rollback.sql (refuses while actions of these kinds exist).
-- =====================================================================

begin;

set local lock_timeout = '5s';

do $$ begin
  if to_regclass('public.assistant_action_kinds') is null or to_regclass('public.document_emails') is null then
    raise exception 'BA0049: requires the drafts 0046 (assistant_action_kinds) and 0047 (levels write / important)';
  end if;
end $$;

insert into public.assistant_action_kinds (kind, module, level, permissions) values
  ('inventory_po_draft',        'inventory', 'draft', array['inventory.operate']),
  ('inventory_adjustment',      'inventory', 'write', array['inventory.operate']),
  ('inventory_reorder_update',  'inventory', 'write', array['inventory.approve']),
  ('workforce_shift_create',    'workforce', 'write', array['workforce.manage']),
  ('workforce_employee_update', 'workforce', 'write', array['workforce.manage']),
  ('payables_bill_draft',       'payables',  'draft', array['payables.create']),
  ('payables_vendor_create',    'payables',  'write', array['payables.create']),
  ('payables_vendor_update',    'payables',  'write', array['payables.manage'])
on conflict (kind) do update set module = excluded.module, level = excluded.level, permissions = excluded.permissions, enabled = true;

-- which kinds are enabled (the app offers a proposing tool only where its kind exists); kinds and levels only
create or replace function public.assistant_enabled_kinds()
returns text[] language sql stable security definer set search_path = '' as $$
  select case when (select auth.uid()) is null then '{}'::text[]
              else coalesce((select array_agg(k.kind order by k.kind) from public.assistant_action_kinds k where k.enabled), '{}') end
$$;
revoke all on function public.assistant_enabled_kinds() from public, anon;
grant execute on function public.assistant_enabled_kinds() to authenticated, service_role;

do $$ begin
  if (select count(*) from public.assistant_action_kinds where kind in ('inventory_po_draft', 'inventory_adjustment', 'inventory_reorder_update', 'workforce_shift_create',
        'workforce_employee_update', 'payables_bill_draft', 'payables_vendor_create', 'payables_vendor_update') and enabled) <> 8 then
    raise exception 'BA0049 self-check failed: kinds';
  end if;
  -- no kind of any level may name a money / payroll / role permission (level 5 is screen-only)
  if exists (select 1 from public.assistant_action_kinds k, unnest(k.permissions) p
             where p in ('payables.pay', 'payables.approve', 'payroll.manage', 'payroll.approve', 'members.manage', 'billing.manage', 'bank.manage', 'pos.manage')) then
    raise exception 'BA0049 self-check failed: a money, payroll or role permission is registered for an assistant action';
  end if;
end $$;

commit;
