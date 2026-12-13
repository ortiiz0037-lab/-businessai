#!/usr/bin/env bash
# =====================================================================
# Read-only checks after ONE of the drafts 0037–0054 was applied to STAGING
# (label staging:migrate-00NN in .github/workflows/staging.yml).
# Writes nothing: every query runs with default_transaction_read_only=on.
#   * the permission matrix (role_permissions) has the size expected after this step
#     (130 → 130 → 135 → 135 → 135 → 135 → 143 → 153 → 153, docs/STAGING_STATUS.md §8; 0046–0053 add no
#     permission: 153 at every step, docs/STAGING_PLAN_0046_0053.md §4; nor does the Staging-only 0054);
#   * from 0046 on (and for 0054): no LATER draft (in the Staging order: 0054, 0053, 0046 … 0052) is recorded (each needs its
#     own label and approval);
#   * the main objects of this migration exist (and, for 0042, the private
#     Banking-evidence bucket with its 3 policies; for 0045, no write on the deletion
#     audit for anon / authenticated, the issue snapshot trigger and the record of the
#     revoked grants that its rollback uses);
#   * business row counts are unchanged: compared with COUNTS_BEFORE_FILE (taken before the apply by
#     the workflow, read-only) and NEVER printed (public logs: no number of companies, clients, documents,
#     payments). Only PASS / FAIL and, on a difference, the table names.
# Usage: STAGING_DB_URL=… EXPECT_STAGING_REF=<staging ref> PRODUCTION_PROJECT_REF=<prod ref> \
#        bash scripts/staging/verify-step.sh 0037_studio_branches
# A failure stops the workflow run but does NOT roll back the migration (rollback is a
# separate, owner-approved decision: docs/STAGING_STATUS.md §8 D).
# =====================================================================
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
source "$here/verify-lib.sh"
step="${1:-}"
strict_staging_url "${STAGING_DB_URL:-}" "${EXPECT_STAGING_REF:-}" "${PRODUCTION_PROJECT_REF:-}" || exit 1
ro() { PGOPTIONS='-c default_transaction_read_only=on' PGCONNECT_TIMEOUT=15 psql "$STAGING_DB_URL" -X -q -tA -v ON_ERROR_STOP=1 "$@"; }

# expected matrix size and the objects that must exist after each step
case "$step" in
  0037_studio_branches)        matrix=130; objs="column:studio_documents.branch_id function:studio_set_branch" ;;
  0038_studio_finance)         matrix=130; objs="column:studio_documents.bill_payment_id function:studio_set_finance_link" ;;
  0039_catalog)                matrix=135; objs="table:catalog_items table:catalog_events" ;;
  0040_assistant_finance)      matrix=135; objs="" ;;   # widens a check constraint: covered by inspect_migration_state
  0041_studio_advanced)        matrix=135; objs="function:studio_valid_page" ;;
  0042_banking)                matrix=135; objs="table:bank_connections table:receipt_captures" ;;
  0043_inventory)              matrix=143; objs="table:inventory_movements table:purchase_orders" ;;
  0044_pos)                    matrix=153; objs="table:pos_sales table:pos_integrations" ;;
  0045_platform_stabilization) matrix=153; objs="table:account_deletion_requests function:document_issue_snapshot" ;;
  0046_assistant_action_kinds) matrix=153; objs="table:assistant_action_kinds" ;;
  0047_assistant_writes)       matrix=153; objs="table:document_emails function:assistant_decide_strong" ;;
  0048_scheduler)              matrix=153; objs="table:scheduler_runs function:scheduler_run" ;;
  0049_assistant_operations)   matrix=153; objs="kind:inventory_po_draft" ;;
  0050_scheduler_controls)     matrix=153; objs="table:scheduler_settings function:scheduler_set_job" ;;
  0051_inventory_ledger)       matrix=153; objs="table:inventory_ledger_settings function:inventory_ledger_status" ;;
  0052_mfa)                    matrix=153; objs="function:mfa_session_status" ;;
  0053_definer_helper_scope)   matrix=153; objs="private:helper_trusted private:inv_on_hand" ;;
  0054_ai_spend_guard)         matrix=153; objs="function:ai_spend_reserve function:ai_spend_settle function:ai_spend_status private:ai_spend_resume" ;;
  *) echo "ERROR: unknown step '$step' (expected one of 0037_studio_branches … 0054_ai_spend_guard)"; exit 1 ;;
esac

fail=0
ok() { if [[ "$1" == "$2" ]]; then echo "PASS: $3"; else fail=1; echo "FAIL: $3 (got '$1', want '$2')"; fi; }
recorded="$(ro -c "select count(*) from ba_meta.applied_migrations where name = '$step'")" || { echo "ERROR: cannot read the migration record"; exit 1; }
ok "$recorded" 1 "$step is recorded in ba_meta.applied_migrations"
ok "$(ro -c "select count(*) from public.role_permissions")" "$matrix" "permission matrix: $matrix rows"
for o in $objs; do
  kind=${o%%:*}; name=${o#*:}
  case "$kind" in
    table)    q="select to_regclass('public.$name') is not null" ;;
    function) q="select exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = '$name')" ;;
    column)   q="select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = '${name%%.*}' and column_name = '${name#*.}')" ;;
    private)  q="select exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'ba_private' and p.proname = '$name')" ;;
    kind)     q="select exists (select 1 from public.assistant_action_kinds where kind = '$name')" ;;
  esac
  ok "$(ro -c "$q")" t "$kind $name exists"
done
if (( 10#${step:0:4} >= 42 )); then
  ok "$(ro -c "select coalesce((select public::text from storage.buckets where id = 'Banking-evidence'), 'missing')")" false "bucket Banking-evidence exists and is private"
  ok "$(ro -c "select count(*) from pg_policies where schemaname = 'storage' and tablename = 'objects' and (coalesce(qual, '') || coalesce(with_check, '')) ilike '%Banking-evidence%'")" 3 "Banking-evidence has its 3 storage policies"
fi
if [[ "$step" == 0045_platform_stabilization ]]; then
  ok "$(ro -c "select has_table_privilege('anon', 'public.document_deletion_audit', 'INSERT') or has_table_privilege('anon', 'public.document_deletion_audit', 'DELETE') or has_table_privilege('authenticated', 'public.document_deletion_audit', 'DELETE')")" f "deletion audit: no write for anon / authenticated"
  ok "$(ro -c "select count(*) from pg_trigger where tgname = 'ba_snapshot_document_issue'")" 1 "issue snapshot trigger present"
  ok "$(ro -c "select to_regclass('ba_private.s9_revoked_audit_grants') is not null")" t "record of the revoked audit grants present (used by its rollback)"
fi
if (( 10#${step:0:4} >= 46 )); then
  # "later" = after this step in the Staging order (ORDER then STAGING_ONLY, as staging.yml reads it), not by
  # name: 0054 then 0053 run first, before 0046–0052, so a name comparison would be wrong
  later_q=$(sed -n -e '/^ORDER=(/,/^)/p' -e '/^STAGING_ONLY=(/,/^)/p' "$here/apply-migrations.sh" | grep -oE '[0-9]{4}[a-z]?_[a-z0-9_]+' | sed -n "/^$step\$/,\$p" | tail -n +2 | sed "s/.*/'&'/" | paste -sd, -)
  ok "$([[ -z "$later_q" ]] && echo 0 || ro -c "select count(*) from ba_meta.applied_migrations where name in ($later_q)")" 0 "no later draft is recorded (each needs its own label and approval)"
fi
if [[ "$step" == 0050_scheduler_controls ]]; then
  ok "$(ro -c "select count(*) from public.scheduler_settings where enabled")" 0 "scheduler: no company has an automatic job switched on"
fi
if [[ "$step" == 0052_mfa ]]; then
  ok "$(ro -c "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname in ('company_id', 'user_id') and not a.attisdropped) and not exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname and p.policyname = 'ba_mfa_required' and p.permissive = 'RESTRICTIVE')")" 0 "every company / user table has the RESTRICTIVE ba_mfa_required policy"
fi
if [[ "$step" == 0053_definer_helper_scope ]]; then
  ok "$(ro -c "select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in ('invoice_paid','bill_status','inventory_on_hand','ledger_base_currency','payroll_run_published','bank_rec_closed','category_active','category_in_company','payables_company_gone','fs_class','finance_object_bill','hr_object_employee') and has_function_privilege('anon', p.oid, 'execute')")" 0 "no read helper is executable by anon"
  ok "$(ro -c "select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in ('invoice_paid','bill_status','inventory_on_hand','ledger_base_currency','payroll_run_published','bank_rec_closed','category_active','category_in_company','payables_company_gone','fs_class','finance_object_bill','hr_object_employee') and pg_get_functiondef(p.oid) like '%helper_trusted%'")" 12 "the 12 read helpers check the caller (helper_trusted present in each body)"
fi
if [[ "$step" == 0054_ai_spend_guard ]]; then
  # the Preview spend guard: US$4.50 cap, nothing spent or reserved, no model approved yet, only the service role
  ok "$(ro -c "select concat_ws(',', cap_nanos, spent_nanos, reserved_nanos, stopped, cardinality(allowed_models)) from ba_private.ai_spend_state s, lateral (select coalesce(sum(cost_nanos) filter (where status in ('settled','released','expired','unsafe')), 0) spent_nanos, coalesce(sum(reserved_nanos) filter (where status = 'reserved'), 0) reserved_nanos from ba_private.ai_spend_calls) c, lateral (select s.stopped_at is not null stopped) x")" "4500000000,0,0,f,0" "spend guard: cap US\$4.50, nothing spent or reserved, not stopped, no model approved yet"
  ok "$(ro -c "select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'ai_spend_%' and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))")" 0 "spend guard: no function executable by anon / authenticated"
fi
# business row counts: COMPARED with the snapshot taken (read-only, not printed) before the apply, never printed
if [[ -n "${COUNTS_BEFORE_FILE:-}" ]]; then
  compare_business_counts "$COUNTS_BEFORE_FILE" || fail=1
else
  echo "NOTE: business row counts not compared (no COUNTS_BEFORE_FILE snapshot given)"
fi
[[ $fail -eq 0 ]] && echo "OK: $step verified (read-only)" || echo "STOPPED: $step verification failed. It is NOT rolled back automatically."
exit $fail
