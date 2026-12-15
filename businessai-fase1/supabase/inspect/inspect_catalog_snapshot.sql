-- =====================================================================
-- READ-ONLY catalog snapshot for Production (docs/PRODUCTION_MIGRATION_PLAN.md §13.4 / §13.7).
-- =====================================================================
-- One headed row ('|' separated). Only catalog counts: no table rows, no names, no code. Used
--   * before phase 3 (and after each of its steps) to compare DIFFERENCES between steps with the counts
--     measured in the local rehearsal (scripts/production/rehearse-0005-0053.sh, plan §13.5);
--   * to detect risk R13: public tables with company_id / user_id and RLS that no repository migration
--     creates. 0052 would put its restrictive MFA policy on them as well; the owner reviews them first.
-- known_tables is the list of every `create table public.*` in supabase/migrations (kept in sync by
-- tests/production-scripts.test.ts).
-- =====================================================================
with known(t) as (
  select unnest(array[
    'account_deletion_requests', 'accounting_periods', 'approval_limits', 'assistant_action_kinds',
    'assistant_actions', 'assistant_conversations', 'assistant_events', 'assistant_limits', 'assistant_messages',
    'assistant_turns', 'assistant_usage', 'bank_accounts', 'bank_connections', 'bank_events', 'bank_imports',
    'bank_line_allocations', 'bank_lines', 'bank_match_groups', 'bank_match_items', 'bank_provider_accounts',
    'bank_reconciliations', 'bank_sync_runs', 'bank_webhook_events', 'bill_attachments', 'bill_lines',
    'bill_payments', 'billing_config', 'billing_plan_features', 'billing_plans', 'bills', 'branch_members',
    'branches', 'budget_events', 'budget_lines', 'budgets', 'catalog_barcodes', 'catalog_events', 'catalog_items',
    'catalog_variants', 'client_events', 'clients', 'collection_notes', 'collection_reminders',
    'collection_settings', 'companies', 'company_profiles', 'company_subscriptions', 'crm_activities',
    'crm_client_branches', 'crm_client_tags', 'crm_contacts', 'crm_events', 'crm_opportunities',
    'crm_opportunity_documents', 'crm_pipeline_stages', 'crm_quote_conversions', 'crm_settings', 'crm_tags',
    'department_supervisors', 'departments', 'document_counters', 'document_deletion_audit', 'document_emails',
    'document_events', 'documents', 'employee_access_uses', 'employee_compensation', 'employee_contacts',
    'employee_documents', 'employee_payroll_items', 'employee_pins', 'employee_rule_overrides', 'employees',
    'expense_categories', 'fs_assumptions', 'inventory_adjustments', 'inventory_cost_history',
    'inventory_cost_layers', 'inventory_count_lines', 'inventory_counters', 'inventory_counts',
    'inventory_document_issues', 'inventory_events', 'inventory_item_settings', 'inventory_ledger_settings',
    'inventory_location_stock', 'inventory_locations', 'inventory_movements', 'inventory_receipt_lines',
    'inventory_receipts', 'inventory_reservations', 'inventory_settings', 'inventory_stock',
    'inventory_transfer_lines', 'inventory_transfers', 'invitations', 'invoice_collections', 'journal_entries',
    'journal_lines', 'labor_jurisdictions', 'labor_rule_changes', 'labor_rule_sets', 'labor_rule_versions',
    'leave_requests', 'ledger_accounts', 'ledger_counters', 'ledger_events', 'ledger_settings', 'meal_alerts',
    'memberships', 'payables_events', 'payables_settings', 'payment_promises', 'payments', 'payroll_adjustments',
    'payroll_events', 'payroll_items', 'payroll_line_items', 'payroll_lines', 'payroll_runs', 'payroll_settings',
    'payroll_tax_rules', 'permissions', 'pos_approval_codes', 'pos_cash_movements', 'pos_counters', 'pos_events',
    'pos_integrations', 'pos_item_maps', 'pos_item_taxes', 'pos_location_maps', 'pos_payment_events',
    'pos_payments', 'pos_refund_lines', 'pos_refunds', 'pos_register_users', 'pos_registers', 'pos_sale_lines',
    'pos_sales', 'pos_settings', 'pos_settlements', 'pos_shifts', 'pos_sync_events', 'pos_sync_runs',
    'pos_tax_rates', 'punch_corrections', 'purchase_order_bills', 'purchase_order_lines', 'purchase_orders',
    'receipt_captures', 'receivables_events', 'recurring_expenses', 'role_permissions', 'scheduler_runs',
    'scheduler_settings', 'shift_change_requests', 'shift_patterns', 'stripe_events', 'studio_assets',
    'studio_brand', 'studio_counters', 'studio_documents', 'studio_events', 'studio_templates', 'studio_versions',
    'team_events', 'time_clock_kiosks', 'time_punches', 'trial_claims', 'vendors', 'work_shifts',
    'workforce_events', 'workforce_settings'
  ]::text[])
),
s(n) as (select unnest(array['public', 'ba_private', 'ba_meta', 'storage', 'auth']))
select
  (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname in (select n from s) and c.relkind in ('r', 'v', 'm', 'p')) as relations,
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname in (select n from s)) as functions,
  (select count(*) from pg_policies where schemaname in (select n from s)) as policies,
  (select count(*) from pg_policies where schemaname = 'public' and permissive = 'RESTRICTIVE') as restrictive_policies,
  (select count(*) from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
     where not t.tgisinternal and n.nspname in (select n from s)) as triggers,
  (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r' and c.relname not in (select t from known)) as unknown_public_tables,
  (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity and c.relname not in (select t from known)
       and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname in ('company_id', 'user_id')
                     and not a.attisdropped)) as unknown_company_tables;
