-- =====================================================================
-- READ-ONLY: which repository migrations are REALLY applied (any project).
-- =====================================================================
-- Production has no record table: migrations there are pasted in the SQL
-- Editor, so ba_meta.applied_migrations (staging only) does not exist. This
-- query decides from what each migration leaves in the catalog instead.
--
-- One SELECT on system catalogs (pg_policies, pg_proc, pg_trigger,
-- pg_constraint, information_schema, storage.buckets). No table rows, no
-- writes. It works whatever is applied: tables that may not exist are only
-- looked up by name (to_regclass / to_regprocedure), never queried.
--
-- One row per migration (0001–0004 together, then 0005 … 0045):
--   status   applied | not applied | PARTIAL — review | n/a
--   evidence what was measured (counts, flags) — compare it with the
--            "applied when" column.
-- A PARTIAL row means the catalog matches neither state: STOP and review
-- before deciding any order (supabase/RUNBOOK.md §8).
-- =====================================================================
with
e as (
  select
    -- 0001–0004 (base schema)
    to_regclass('public.companies') is not null           as t_companies,
    to_regclass('public.memberships') is not null         as t_memberships,
    to_regclass('public.company_profiles') is not null    as t_profiles,
    to_regclass('public.company_subscriptions') is not null as t_subscriptions,
    to_regclass('public.clients') is not null             as t_clients,
    to_regprocedure('public.is_company_member(uuid)') is not null as f_member,
    -- 0005
    (select count(*) from pg_policies where schemaname = 'public'
       and tablename in ('clients', 'documents', 'payments') and policyname like 'ba\_%'
       and policyname <> 'ba_mfa_required') as ba_table,  -- 0052's RESTRICTIVE MFA policy is not a 0005 policy
    (select count(*) from pg_policies where schemaname = 'public'
       and tablename in ('clients', 'documents', 'payments') and policyname not like 'ba\_%') as old_table,
    -- 0006
    (select confdeltype::text from pg_constraint
      where conname = 'payments_document_id_fkey' and conrelid = to_regclass('public.payments')) as fk_del,
    -- 0007
    (select count(*) from pg_policies where schemaname = 'storage' and tablename = 'objects'
       and policyname in ('ba_company_assets_select', 'ba_company_assets_insert')) as ba_assets,
    (select count(*) from pg_policies where schemaname = 'storage' and tablename = 'objects'
       and policyname not like 'ba\_%'
       and (coalesce(qual, '') || coalesce(with_check, '')) ilike '%company-assets%') as old_assets,
    -- 0008
    case when to_regprocedure('public.can_edit_company_profile(uuid)') is null then null
         else has_function_privilege('anon', to_regprocedure('public.can_edit_company_profile(uuid)'), 'EXECUTE') end
      as anon_edit_fn,
    -- 0009
    (select public from storage.buckets where id = 'Company-signatures') as sig_public,
    (select count(*) from pg_policies where schemaname = 'storage' and tablename = 'objects'
       and policyname like 'ba\_company\_signatures\_%') as ba_sig,
    (select allowed_mime_types = array['image/png', 'image/jpeg', 'image/webp']
       from storage.buckets where id = 'Company-assets') as logo_types,
    -- 0010
    to_regclass('public.billing_plans') is not null   as t_plans,
    to_regclass('public.billing_config') is not null  as t_config,
    to_regprocedure('public.company_billing_state(uuid)') is not null as f_state,
    (select count(*) from pg_trigger where not tgisinternal
       and tgname in ('ba_enforce_billing_clients', 'ba_enforce_billing_documents', 'ba_keep_trial_consumed')) as billing_trg,
    exists (select 1 from information_schema.columns where table_schema = 'public'
              and table_name = 'company_subscriptions' and column_name = 'trial_consumed_at') as c_trial,
    -- 0011
    to_regprocedure('public.company_usage(uuid)') is not null as f_usage,
    to_regprocedure('public.company_usage_window(uuid)') is not null as f_window,
    exists (select 1 from pg_trigger where not tgisinternal and tgname = 'ba_enforce_member_limit') as member_trg,
    exists (select 1 from information_schema.columns where table_schema = 'public'
              and table_name = 'billing_config' and column_name = 'usage_warning_percent') as c_thresholds,
    -- 0014a
    to_regclass('public.permissions') is not null      as t_perm,
    to_regclass('public.role_permissions') is not null as t_roleperm,
    to_regprocedure('public.has_permission(uuid, text)') is not null as f_perm,
    exists (select 1 from information_schema.columns where table_schema = 'public'
              and table_name = 'memberships' and column_name = 'status') as c_status,
    (select count(*) from pg_policies
      where ((schemaname = 'public' and tablename in ('companies', 'memberships', 'company_profiles',
               'company_subscriptions', 'document_deletion_audit', 'clients', 'documents', 'payments'))
             or (schemaname = 'storage' and tablename = 'objects' and policyname like 'ba\_company\_%'))
        and coalesce(qual, '') || coalesce(with_check, '') like '%has_permission(%') as perm_policies,
    -- 0015
    to_regclass('public.document_counters') is not null as t_counters,
    (select count(*) from pg_trigger where not tgisinternal and tgname in
       ('ba_assign_document_number', 'ba_protect_issued_documents', 'ba_check_receipt',
        'ba_check_payment', 'ba_settle_invoice', 'ba_check_document_insert', 'ba_log_document_event')) as lifecycle_trg,
    to_regclass('public.document_events') is not null as t_events,
    exists (select 1 from pg_constraint where conname = 'documents_status_check'
              and conrelid = to_regclass('public.documents')
              and pg_get_constraintdef(oid) ilike '%accepted%') as c_quote_status,
    -- 0016
    to_regclass('public.trial_claims') is not null as t_claims,
    to_regprocedure('public.claim_trial(uuid, uuid)') is not null as f_claim,
    coalesce(pg_get_functiondef(to_regprocedure('public.enforce_billing_limits()')) like '%new.document_type <> ''receipt''%', false) as receipts_free,
    -- 0017
    to_regclass('public.billing_plan_features') is not null as t_features,
    to_regprocedure('public.company_feature(uuid, text)') is not null as f_feature,
    -- 0018 / 0019
    to_regclass('public.invitations') is not null as t_invitations,
    to_regprocedure('public.accept_invitation(text)') is not null as f_accept,
    to_regclass('public.client_events') is not null as t_client_events,
    exists (select 1 from information_schema.columns where table_schema = 'public'
              and table_name = 'documents' and column_name = 'language') as c_language,
    -- 0020
    to_regclass('public.employees') is not null as t_employees,
    to_regprocedure('public.punch(uuid, text, text)') is not null as f_punch,
    -- 0021
    to_regclass('public.time_clock_kiosks') is not null as t_kiosks,
    (select count(*) from pg_trigger where not tgisinternal and tgname = 'ba_wf_append_only') as append_only_trg,
    -- 0022
    to_regclass('public.labor_rule_sets') is not null as t_rule_sets,
    to_regclass('public.meal_alerts') is not null as t_meal_alerts,
    -- 0023
    to_regclass('public.journal_entries') is not null as t_journal,
    to_regclass('public.ledger_accounts') is not null as t_ledger_accounts,
    -- 0024
    to_regclass('public.bills') is not null as t_bills,
    to_regclass('public.vendors') is not null as t_vendors,
    -- 0025
    to_regclass('public.payment_promises') is not null as t_promises,
    to_regclass('public.collection_reminders') is not null as t_reminders,
    -- 0026
    to_regclass('public.bank_accounts') is not null as t_bank_accounts,
    to_regclass('public.bank_reconciliations') is not null as t_bank_recs,
    -- 0027
    to_regclass('public.budgets') is not null as t_budgets,
    to_regprocedure('public.fs_balance_sheet(uuid,date)') is not null as f_balance_sheet,
    -- 0028
    to_regclass('public.studio_documents') is not null as t_studio,
    to_regprocedure('public.studio_finalize(uuid,integer,jsonb)') is not null as f_studio_finalize,
    -- 0029
    to_regclass('public.assistant_actions') is not null as t_assistant,
    to_regprocedure('public.assistant_decide_action(uuid,text)') is not null as f_assistant_decide,
    -- 0030
    to_regclass('public.assistant_turns') is not null as t_assistant_turns,
    to_regprocedure('public.assistant_finish_turn(uuid,text,text,text)') is not null as f_assistant_finish_turn,
    -- 0031
    to_regprocedure('public.assistant_insights(uuid,date,date)') is not null as f_assistant_insights,
    -- 0032
    to_regprocedure('public.assistant_bank_summary(uuid,date)') is not null as f_assistant_bank_summary,
    -- 0033
    to_regclass('public.shift_patterns') is not null as t_shift_patterns,
    to_regprocedure('public.apply_rule_change(uuid)') is not null as f_apply_rule_change,
    -- 0034
    to_regclass('public.payroll_runs') is not null as t_payroll_runs,
    to_regprocedure('public.payroll_approve(uuid,integer)') is not null as f_payroll_approve,
    -- 0035
    to_regclass('public.crm_opportunities') is not null as t_crm_opportunities,
    to_regprocedure('public.crm_convert_quote(uuid,uuid,date,uuid)') is not null as f_crm_convert_quote,
    -- 0036
    to_regclass('public.employee_access_uses') is not null as t_employee_access_uses,
    to_regprocedure('public.employee_access_check(text)') is not null as f_employee_access_check,
    -- 0037
    exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'studio_documents' and column_name = 'branch_id') as c_studio_branch,
    to_regprocedure('public.studio_set_branch(uuid,uuid)') is not null as f_studio_set_branch,
    -- 0038
    exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'studio_documents' and column_name = 'bill_payment_id') as c_studio_bill_payment,
    to_regprocedure('public.studio_set_finance_link(uuid,uuid,uuid)') is not null as f_studio_finance_link,
    -- 0039
    to_regclass('public.catalog_items') is not null as t_catalog_items,
    to_regprocedure('public.catalog_save(uuid,uuid,text,text,text,text,text,bigint,numeric,boolean,integer)') is not null as f_catalog_save,
    -- 0040
    -- (0046 replaces that check with a foreign key to assistant_action_kinds; its self-check requires the
    --  0040 kinds there, so the 0046 foreign key also means 0040 is applied)
    exists (select 1 from pg_constraint where conname = 'assistant_actions_kind_check' and pg_get_constraintdef(oid) like '%studio_payment_voucher%') as k_assistant_finance,
    exists (select 1 from pg_constraint where conname = 'assistant_actions_kind_fkey' and conrelid = to_regclass('public.assistant_actions')) as k_action_kinds_fk,
    -- 0041
    exists (select 1 from pg_constraint where conname = 'studio_brand_body_font_check' and pg_get_constraintdef(oid) like '%playfair%') as c_studio_fonts,
    (exists (select 1 from pg_constraint where conname = 'assistant_actions_kind_check' and pg_get_constraintdef(oid) like '%studio_edit%')
     or exists (select 1 from pg_constraint where conname = 'assistant_actions_kind_fkey' and conrelid = to_regclass('public.assistant_actions'))) as k_studio_edit,  -- or 0046's kinds table (see 0040)
    -- 0042
    to_regclass('public.bank_connections') is not null as t_bank_connections,
    to_regclass('public.receipt_captures') is not null as t_receipt_captures,
    -- 0043
    to_regclass('public.inventory_movements') is not null as t_inventory_movements,
    to_regclass('public.purchase_orders') is not null as t_purchase_orders,
    -- 0044
    to_regclass('public.pos_sales') is not null as t_pos_sales,
    to_regclass('public.pos_shifts') is not null as t_pos_shifts,
    -- 0045
    exists (select 1 from pg_trigger where tgname = 'ba_snapshot_document_issue') as t_doc_snapshot,
    -- [phase 3 detections (0046 … 0053), Production only: begin]
    -- 0046
    to_regclass('public.assistant_action_kinds') is not null as t_action_kinds,
    exists (select 1 from pg_trigger where not tgisinternal and tgname = 'ba_assistant_action_kind_check') as g_action_kind_check,
    -- 0047
    to_regclass('public.document_emails') is not null as t_document_emails,
    exists (select 1 from information_schema.columns where table_schema = 'public'
              and table_name = 'assistant_actions' and column_name = 'confirm_digest') as c_confirm_digest,
    -- 0048
    to_regclass('public.scheduler_runs') is not null as t_scheduler_runs,
    exists (select 1 from information_schema.columns where table_schema = 'public'
              and table_name = 'collection_settings' and column_name = 'auto_send') as c_auto_send,
    -- 0049
    to_regprocedure('public.assistant_enabled_kinds()') is not null as f_enabled_kinds,
    -- 0050
    to_regclass('public.scheduler_settings') is not null as t_scheduler_settings,
    exists (select 1 from information_schema.columns where table_schema = 'public'
              and table_name = 'scheduler_runs' and column_name = 'trigger') as c_runs_trigger,
    -- 0051
    to_regclass('public.inventory_ledger_settings') is not null as t_inv_ledger_settings,
    exists (select 1 from pg_trigger where not tgisinternal and tgname = 'ba_inventory_ledger') as g_inv_ledger,
    -- 0052 (its restrictive policy must be on EVERY public company/user table with RLS: missing = 0)
    to_regprocedure('ba_private.mfa_ok()') is not null as f_mfa_ok,
    to_regprocedure('ba_private.require_mfa()') is not null as f_require_mfa,
    (select count(*) from pg_policies where schemaname = 'public' and policyname = 'ba_mfa_required') as mfa_pol,
    (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity
        and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname in ('company_id', 'user_id') and not a.attisdropped)
        and not exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname
                          and p.policyname = 'ba_mfa_required')) as mfa_missing,
    -- 0053
    to_regprocedure('ba_private.helper_trusted()') is not null as f_helper_trusted,
    to_regprocedure('ba_private.inv_on_hand(uuid,uuid,uuid,uuid)') is not null as f_inv_on_hand,
    -- [phase 3 detections: end]
    -- staging bookkeeping (absent in Production)
    to_regclass('ba_meta.applied_migrations') is not null as t_record,
    to_regclass('ba_meta.environment') is not null        as t_marker
),
r(ord, migration, applied_when, status, evidence) as (
  select 1, '0001–0004 base schema', 'all base tables and is_company_member exist',
    case when t_companies and t_memberships and t_profiles and t_subscriptions and t_clients and f_member then 'applied'
         when not (t_companies or t_memberships) then 'not applied' else 'PARTIAL — review' end,
    format('companies=%s memberships=%s company_profiles=%s company_subscriptions=%s clients=%s is_company_member=%s',
           t_companies, t_memberships, t_profiles, t_subscriptions, t_clients, f_member)
  from e
  union all
  select 2, '0005_security_baseline', 'ba_ table policies = 10 and old ones = 0',
    case when ba_table = 10 and old_table = 0 then 'applied'
         when ba_table = 0 then 'not applied' else 'PARTIAL — review' end,
    format('ba_table_policies=%s old_table_policies=%s (inspected Production: 0 / 12)', ba_table, old_table)
  from e
  union all
  select 3, '0006_payments_document_fk', 'payments_document_id_fkey ON DELETE NO ACTION (a)',
    case fk_del when 'a' then 'applied' when 'c' then 'not applied' else 'PARTIAL — review' end,
    format('confdeltype=%s (a = no action, c = cascade; inspected Production: c)', coalesce(fk_del, 'missing'))
  from e
  union all
  select 4, '0007_storage_company_assets', '2 ba_company_assets_* and 0 old company-assets policies',
    case when ba_assets = 2 and old_assets = 0 then 'applied'
         when ba_assets = 0 then 'not applied' else 'PARTIAL — review' end,
    format('ba_company_assets=%s old_company_assets_policies=%s (inspected Production: 0 / 11)', ba_assets, old_assets)
  from e
  union all
  select 5, '0008_definer_function_grants', 'anon cannot execute can_edit_company_profile',
    case when anon_edit_fn is null then 'n/a' when anon_edit_fn then 'not applied' else 'applied' end,
    format('anon_can_execute=%s (NULL = function absent; inspected Production: true)', coalesce(anon_edit_fn::text, 'NULL'))
  from e
  union all
  select 6, '0009_private_signatures', 'Company-signatures private + 3 ba_ policies + logo types limited',
    case when sig_public = false and ba_sig = 3 and logo_types then 'applied'
         when sig_public is null and ba_sig = 0 and not coalesce(logo_types, false) then 'not applied'
         else 'PARTIAL — review' end,
    format('signatures_bucket_public=%s ba_signature_policies=%s logo_types_limited=%s',
           coalesce(sig_public::text, 'no bucket'), ba_sig, coalesce(logo_types::text, 'NULL'))
  from e
  union all
  select 7, '0010_billing', 'plans + config + company_billing_state + 3 triggers + trial columns',
    case when t_plans and t_config and f_state and billing_trg = 3 and c_trial then 'applied'
         when not (t_plans or t_config or f_state or c_trial) and billing_trg = 0 then 'not applied'
         else 'PARTIAL — review' end,
    format('billing_plans=%s billing_config=%s company_billing_state=%s triggers=%s/3 trial_consumed_at=%s',
           t_plans, t_config, f_state, billing_trg, c_trial)
  from e
  union all
  select 8, '0011_usage_limits', 'company_usage + usage window + member trigger + thresholds',
    case when f_usage and f_window and member_trg and c_thresholds then 'applied'
         when not (f_usage or f_window or member_trg or c_thresholds) then 'not applied'
         else 'PARTIAL — review' end,
    format('company_usage=%s company_usage_window=%s member_trigger=%s thresholds=%s',
           f_usage, f_window, member_trg, c_thresholds)
  from e
  union all
  select 9, '0014a_permissions', 'catalog + has_permission + memberships.status + 24 policies on has_permission',
    case when t_perm and t_roleperm and f_perm and c_status and perm_policies = 24 then 'applied'
         when not (t_perm or t_roleperm or f_perm or c_status) and perm_policies = 0 then 'not applied'
         else 'PARTIAL — review' end,
    format('permissions=%s role_permissions=%s has_permission=%s memberships.status=%s policies_on_has_permission=%s/24',
           t_perm, t_roleperm, f_perm, c_status, perm_policies)
  from e
  union all
  select 10, '0015_documents_lifecycle', 'counters table + 7 triggers + accepted/rejected statuses (document_events may outlive a rollback)',
    case when t_counters and lifecycle_trg = 7 and c_quote_status then 'applied'
         when not t_counters and lifecycle_trg = 0 and not c_quote_status then 'not applied'
         else 'PARTIAL — review' end,
    format('document_counters=%s triggers=%s/7 quote_statuses=%s document_events=%s', t_counters, lifecycle_trg, c_quote_status, t_events)
  from e
  union all
  select 11, '0016_billing_hardening', 'trial_claims + claim_trial + receipts outside the quota',
    case when t_claims and f_claim and receipts_free then 'applied'
         when not (t_claims or f_claim or receipts_free) then 'not applied'
         else 'PARTIAL — review' end,
    format('trial_claims=%s claim_trial=%s receipts_outside_quota=%s', t_claims, f_claim, receipts_free)
  from e
  union all
  select 12, '0017_plan_features', 'billing_plan_features + company_feature',
    case when t_features and f_feature then 'applied'
         when not (t_features or f_feature) then 'not applied' else 'PARTIAL — review' end,
    format('billing_plan_features=%s company_feature=%s', t_features, f_feature)
  from e
  union all
  select 13, '0018_team', 'invitations + accept_invitation',
    case when t_invitations and f_accept then 'applied'
         when not (t_invitations or f_accept) then 'not applied' else 'PARTIAL — review' end,
    format('invitations=%s accept_invitation=%s', t_invitations, f_accept)
  from e
  union all
  select 14, '0019_crm', 'client_events + documents.language',
    case when t_client_events and c_language then 'applied'
         when not (t_client_events or c_language) then 'not applied' else 'PARTIAL — review' end,
    format('client_events=%s documents.language=%s', t_client_events, c_language)
  from e
  union all
  select 15, '0020_workforce', 'employees + punch()',
    case when t_employees and f_punch then 'applied'
         when not (t_employees or f_punch) then 'not applied' else 'PARTIAL — review' end,
    format('employees=%s punch=%s', t_employees, f_punch)
  from e
  union all
  select 16, '0021_workforce_kiosk', 'kiosks + 4 append-only triggers',
    case when t_kiosks and append_only_trg = 4 then 'applied'
         when not t_kiosks and append_only_trg = 0 then 'not applied' else 'PARTIAL — review' end,
    format('time_clock_kiosks=%s append_only_triggers=%s/4', t_kiosks, append_only_trg)
  from e
  union all
  select 17, '0022_workforce_rules', 'labor_rule_sets + meal_alerts',
    case when t_rule_sets and t_meal_alerts then 'applied'
         when not (t_rule_sets or t_meal_alerts) then 'not applied' else 'PARTIAL — review' end,
    format('labor_rule_sets=%s meal_alerts=%s', t_rule_sets, t_meal_alerts)
  from e
  union all
  select 18, '0023_ledger', 'ledger_accounts + journal_entries',
    case when t_journal and t_ledger_accounts then 'applied'
         when not (t_journal or t_ledger_accounts) then 'not applied' else 'PARTIAL — review' end,
    format('ledger_accounts=%s journal_entries=%s', t_ledger_accounts, t_journal)
  from e
  union all
  select 19, '0024_payables', 'vendors + bills',
    case when t_bills and t_vendors then 'applied'
         when not (t_bills or t_vendors) then 'not applied' else 'PARTIAL — review' end,
    format('vendors=%s bills=%s', t_vendors, t_bills)
  from e
  union all
  select 20, '0025_receivables', 'payment_promises + collection_reminders',
    case when t_promises and t_reminders then 'applied'
         when not (t_promises or t_reminders) then 'not applied' else 'PARTIAL — review' end,
    format('payment_promises=%s collection_reminders=%s', t_promises, t_reminders)
  from e
  union all
  select 21, '0026_bank_reconciliation', 'bank_accounts + bank_reconciliations',
    case when t_bank_accounts and t_bank_recs then 'applied'
         when not (t_bank_accounts or t_bank_recs) then 'not applied' else 'PARTIAL — review' end,
    format('bank_accounts=%s bank_reconciliations=%s', t_bank_accounts, t_bank_recs)
  from e
  union all
  select 22, '0027_statements_budgets', 'budgets + fs_balance_sheet',
    case when t_budgets and f_balance_sheet then 'applied'
         when not (t_budgets or f_balance_sheet) then 'not applied' else 'PARTIAL — review' end,
    format('budgets=%s fs_balance_sheet=%s', t_budgets, f_balance_sheet)
  from e
  union all
  select 23, '0028_document_studio', 'studio_documents + studio_finalize',
    case when t_studio and f_studio_finalize then 'applied'
         when not (t_studio or f_studio_finalize) then 'not applied' else 'PARTIAL — review' end,
    format('studio_documents=%s studio_finalize=%s', t_studio, f_studio_finalize)
  from e
  union all
  select 24, '0029_assistant', 'assistant_actions + assistant_decide_action',
    case when t_assistant and f_assistant_decide then 'applied'
         when not (t_assistant or f_assistant_decide) then 'not applied' else 'PARTIAL — review' end,
    format('assistant_actions=%s assistant_decide_action=%s', t_assistant, f_assistant_decide)
  from e
  union all
  select 25, '0030_intelligence_core', 'assistant_turns + assistant_finish_turn',
    case when t_assistant_turns and f_assistant_finish_turn then 'applied'
         when not (t_assistant_turns or f_assistant_finish_turn) then 'not applied' else 'PARTIAL — review' end,
    format('assistant_turns=%s assistant_finish_turn=%s', t_assistant_turns, f_assistant_finish_turn)
  from e
  union all
  select 26, '0031_intelligence_insights', 'assistant_insights',
    case when f_assistant_insights then 'applied' else 'not applied' end,
    format('assistant_insights=%s', f_assistant_insights)
  from e
  union all
  select 27, '0032_assistant_bank_summary', 'assistant_bank_summary',
    case when f_assistant_bank_summary then 'applied' else 'not applied' end,
    format('assistant_bank_summary=%s', f_assistant_bank_summary)
  from e
  union all
  select 28, '0033_workforce_hr', 'shift_patterns + apply_rule_change',
    case when t_shift_patterns and f_apply_rule_change then 'applied'
         when not (t_shift_patterns or f_apply_rule_change) then 'not applied' else 'PARTIAL — review' end,
    format('shift_patterns=%s apply_rule_change=%s', t_shift_patterns, f_apply_rule_change)
  from e
  union all
  select 29, '0034_payroll', 'payroll_runs + payroll_approve',
    case when t_payroll_runs and f_payroll_approve then 'applied'
         when not (t_payroll_runs or f_payroll_approve) then 'not applied' else 'PARTIAL — review' end,
    format('payroll_runs=%s payroll_approve=%s', t_payroll_runs, f_payroll_approve)
  from e
  union all
  select 30, '0035_crm', 'crm_opportunities + crm_convert_quote',
    case when t_crm_opportunities and f_crm_convert_quote then 'applied'
         when not (t_crm_opportunities or f_crm_convert_quote) then 'not applied' else 'PARTIAL — review' end,
    format('crm_opportunities=%s crm_convert_quote=%s', t_crm_opportunities, f_crm_convert_quote)
  from e
  union all
  select 31, '0036_workforce_access_check', 'employee_access_uses + employee_access_check',
    case when t_employee_access_uses and f_employee_access_check then 'applied'
         when not (t_employee_access_uses or f_employee_access_check) then 'not applied' else 'PARTIAL — review' end,
    format('employee_access_uses=%s employee_access_check=%s', t_employee_access_uses, f_employee_access_check)
  from e
  union all
  select 32, '0037_studio_branches', 'studio_documents.branch_id + studio_set_branch',
    case when c_studio_branch and f_studio_set_branch then 'applied'
         when not (c_studio_branch or f_studio_set_branch) then 'not applied' else 'PARTIAL — review' end,
    format('studio_documents.branch_id=%s studio_set_branch=%s', c_studio_branch, f_studio_set_branch)
  from e
  union all
  select 33, '0038_studio_finance', 'studio_documents.bill_payment_id + studio_set_finance_link',
    case when c_studio_bill_payment and f_studio_finance_link then 'applied'
         when not (c_studio_bill_payment or f_studio_finance_link) then 'not applied' else 'PARTIAL — review' end,
    format('studio_documents.bill_payment_id=%s studio_set_finance_link=%s', c_studio_bill_payment, f_studio_finance_link)
  from e
  union all
  select 34, '0039_catalog', 'catalog_items + catalog_save',
    case when t_catalog_items and f_catalog_save then 'applied'
         when not (t_catalog_items or f_catalog_save) then 'not applied' else 'PARTIAL — review' end,
    format('catalog_items=%s catalog_save=%s', t_catalog_items, f_catalog_save)
  from e
  union all
  select 35, '0040_assistant_finance', 'assistant_actions kinds studio_collection_letter / studio_payment_voucher',
    case when k_assistant_finance or k_action_kinds_fk then 'applied' else 'not applied' end,
    format('assistant_actions_kind_check includes studio_payment_voucher=%s', k_assistant_finance)
      || case when k_action_kinds_fk then ' (kinds table of 0046 in place)' else '' end
  from e
  union all
  select 36, '0041_studio_advanced', 'studio_brand typefaces + assistant kind studio_edit',
    case when c_studio_fonts and k_studio_edit then 'applied' when not (c_studio_fonts or k_studio_edit) then 'not applied' else 'PARTIAL — review' end,
    format('studio_brand typefaces=%s studio_edit=%s', c_studio_fonts, k_studio_edit)
  from e
  union all
  select 37, '0042_banking', 'bank_connections and receipt_captures exist',
    case when t_bank_connections and t_receipt_captures then 'applied' when not (t_bank_connections or t_receipt_captures) then 'not applied' else 'PARTIAL — review' end,
    format('bank_connections=%s receipt_captures=%s', t_bank_connections, t_receipt_captures)
  from e
  union all
  select 38, '0043_inventory', 'inventory_movements and purchase_orders exist',
    case when t_inventory_movements and t_purchase_orders then 'applied' when not (t_inventory_movements or t_purchase_orders) then 'not applied' else 'PARTIAL — review' end,
    format('inventory_movements=%s purchase_orders=%s', t_inventory_movements, t_purchase_orders)
  from e
  union all
  select 39, '0044_pos', 'pos_sales and pos_shifts exist',
    case when t_pos_sales and t_pos_shifts then 'applied' when not (t_pos_sales or t_pos_shifts) then 'not applied' else 'PARTIAL — review' end,
    format('pos_sales=%s pos_shifts=%s', t_pos_sales, t_pos_shifts)
  from e
  union all
  select 40, '0045_platform_stabilization', 'trigger ba_snapshot_document_issue exists',
    case when t_doc_snapshot then 'applied' else 'not applied' end, format('ba_snapshot_document_issue=%s', t_doc_snapshot)
  from e
  union all
  select 41, 'staging bookkeeping (ba_meta)', 'only in Staging: Production should show false/false',
    case when t_record or t_marker then 'present (staging?)' else 'absent' end,
    format('ba_meta.applied_migrations=%s ba_meta.environment=%s', t_record, t_marker)
  from e
  -- [phase 3 detections (0046 … 0053), Production only: begin]
  union all
  select 42, '0046_assistant_action_kinds', 'assistant_action_kinds and trigger ba_assistant_action_kind_check exist',
    case when t_action_kinds and g_action_kind_check then 'applied' when not (t_action_kinds or g_action_kind_check) then 'not applied' else 'PARTIAL — review' end,
    format('assistant_action_kinds=%s ba_assistant_action_kind_check=%s', t_action_kinds, g_action_kind_check)
  from e
  union all
  select 43, '0047_assistant_writes', 'document_emails and assistant_actions.confirm_digest exist',
    case when t_document_emails and c_confirm_digest then 'applied' when not (t_document_emails or c_confirm_digest) then 'not applied' else 'PARTIAL — review' end,
    format('document_emails=%s confirm_digest=%s', t_document_emails, c_confirm_digest)
  from e
  union all
  select 44, '0048_scheduler', 'scheduler_runs and collection_settings.auto_send exist',
    case when t_scheduler_runs and c_auto_send then 'applied' when not (t_scheduler_runs or c_auto_send) then 'not applied' else 'PARTIAL — review' end,
    format('scheduler_runs=%s auto_send=%s', t_scheduler_runs, c_auto_send)
  from e
  union all
  select 45, '0049_assistant_operations', 'function assistant_enabled_kinds() exists',
    case when f_enabled_kinds then 'applied' else 'not applied' end, format('assistant_enabled_kinds=%s', f_enabled_kinds)
  from e
  union all
  select 46, '0050_scheduler_controls', 'scheduler_settings and scheduler_runs.trigger exist',
    case when t_scheduler_settings and c_runs_trigger then 'applied' when not (t_scheduler_settings or c_runs_trigger) then 'not applied' else 'PARTIAL — review' end,
    format('scheduler_settings=%s scheduler_runs.trigger=%s', t_scheduler_settings, c_runs_trigger)
  from e
  union all
  select 47, '0051_inventory_ledger', 'inventory_ledger_settings and trigger ba_inventory_ledger exist',
    case when t_inv_ledger_settings and g_inv_ledger then 'applied' when not (t_inv_ledger_settings or g_inv_ledger) then 'not applied' else 'PARTIAL — review' end,
    format('inventory_ledger_settings=%s ba_inventory_ledger=%s', t_inv_ledger_settings, g_inv_ledger)
  from e
  union all
  select 48, '0052_mfa', 'mfa_ok, require_mfa and ba_mfa_required on every company/user table (missing = 0)',
    case when f_mfa_ok and f_require_mfa and mfa_pol > 0 and mfa_missing = 0 then 'applied'
         when not (f_mfa_ok or f_require_mfa) and mfa_pol = 0 then 'not applied' else 'PARTIAL — review' end,
    format('mfa_ok=%s require_mfa=%s ba_mfa_required=%s tables_missing_it=%s', f_mfa_ok, f_require_mfa, mfa_pol, mfa_missing)
  from e
  union all
  select 49, '0053_definer_helper_scope', 'ba_private.helper_trusted() and ba_private.inv_on_hand(uuid×4) exist',
    case when f_helper_trusted and f_inv_on_hand then 'applied' when not (f_helper_trusted or f_inv_on_hand) then 'not applied' else 'PARTIAL — review' end,
    format('helper_trusted=%s inv_on_hand=%s', f_helper_trusted, f_inv_on_hand)
  from e
  -- [phase 3 detections: end]
)
select migration, status, evidence, applied_when from r order by ord;
