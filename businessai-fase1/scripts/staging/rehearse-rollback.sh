#!/usr/bin/env bash
# =====================================================================
# LOCAL rehearsal of the Staging rollback procedure (scripts/staging/rollback-migration.sh, started on Staging
# only by .github/workflows/staging-rollback.yml). Never connects to Supabase: it refuses any non-local PSQL
# and works on throw-away databases of a LOCAL PostgreSQL, on a temporary copy of scripts/ + supabase/.
#   0. Staging shape: 0001–0045 + 0054 + 0053 through the REAL apply-migrations.sh, staging marker, data.
#   1. Refusals, each leaving the catalog and the record identical: bad / unknown / non Staging-only target,
#      no confirmation, Production in the URL, no Production ref, wrong user, Production fingerprint, no
#      marker, target not recorded, out of order (0054 while 0053 is recorded), recorded with another sha256,
#      and a rollback that fails inside its transaction (nothing of it, nor the record deletion, is kept).
#   2. Dry run: plan printed, nothing written.
#   3. Rollback of 0053: record 45 → 44, catalog identical to before 0053, 0053 held first again, the
#      12 helpers back to their earlier bodies; no business number in the output.
#   4. Round trip: 0053 applied again with its own approval (record restored with the same sha256),
#      verify-step.sh passes comparing the business counts (snapshot) and prints none.
#   5. Reverse order to the 0045 state: 0053 then 0054 → 43 records, catalog identical to 0045.
#   6. verify-step.sh count comparison: unchanged → PASS; a changed table → FAIL naming the table, no number;
#      a missing snapshot → FAIL; none given → NOTE.
#
#   PSQL_ADMIN="runuser -u postgres -- psql -h /sock -p 5432 -U postgres" \
#   PG_HOST=/sock PG_PORT=5432 bash scripts/staging/rehearse-rollback.sh
# =====================================================================
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); real_root="$here/../.."
: "${PSQL_ADMIN:?local psql command (superuser)}"; : "${PG_HOST:?local socket dir}"; PG_PORT=${PG_PORT:-5432}
case "$PSQL_ADMIN $PG_HOST" in *supabase.co*|*pooler.supabase*|*amazonaws*) echo "refusing: not a local server" >&2; exit 2;; esac
[[ "$PG_HOST" == /* ]] || { echo "refusing: PG_HOST must be a local socket directory" >&2; exit 2; }
STG=wbfpvxptoujgvflljasc; PROD=rugqcumiuqrjbfwpuslm   # the pinned refs of the Staging workflows
DB=ba_rehearsal_rb
q() { $PSQL_ADMIN -X -q -v ON_ERROR_STOP=1 "$@"; }
pass=0; fail=0
ok() { if [[ "$1" == "$2" ]]; then pass=$((pass+1)); echo "PASS: $3"; else fail=$((fail+1)); echo "FAIL: $3 (got '$1', want '$2')"; fi; }
url() { echo "postgresql://postgres.$STG@/$1?host=$PG_HOST&port=$PG_PORT"; }
WORK=$(mktemp -d); chmod 755 "$WORK"; trap 'rm -rf "$WORK"' EXIT
root="$WORK/repo"; mkdir -p "$root"; cp -r "$real_root/scripts" "$real_root/supabase" "$root/"; sb="$root/supabase"
mig() { local u="$1"; shift; (cd "$root" && env STAGING_DB_URL="$u" STAGING_PROJECT_REF="$STG" PRODUCTION_PROJECT_REF="$PROD" EXPECT_STAGING_REF="$STG" "$@" bash scripts/staging/apply-migrations.sh 2>&1); }
# rb URL TARGET [VAR=value …]: the script as the workflow runs it (pinned refs)
rb() { local u="$1" t="$2"; shift 2; (cd "$root" && env STAGING_DB_URL="$u" STAGING_PROJECT_REF="$STG" EXPECT_STAGING_REF="$STG" PRODUCTION_PROJECT_REF="$PROD" "$@" bash scripts/staging/rollback-migration.sh "$t" 2>&1); }
fp() { q -d "$1" -tA -f "$sb/tests/local/catalog_fingerprint.sql" | grep -v 'ba_meta'; }
rec() { q -d "$1" -tA -c "select count(*) || ':' || md5(string_agg(name || sha256, ',' order by name)) from ba_meta.applied_migrations"; }
same() { diff -q "$1" "$2" >/dev/null && echo same || echo changed; }
# a business number in the output: a table name followed by a digit, or a "rows" line
leak() { grep -cE '(companies|memberships|clients|documents|payments)[^a-z]*[0-9]|^rows' <<<"$1"; }

q -d postgres -c "do \$\$ begin if not exists (select 1 from pg_roles where rolname = 'postgres.$STG') then create role \"postgres.$STG\" login superuser; end if; end \$\$" >/dev/null
q -d postgres -c "drop database if exists $DB" >/dev/null; q -d postgres -c "create database $DB" >/dev/null
q -d "$DB" -f "$sb/tests/local/00_supabase_shim.sql" >/dev/null

echo "== 0. Staging shape: 0001–0045, then 0054 and 0053 (one approval each)"
STEPS="0054_ai_spend_guard 0053_definer_helper_scope 0046_assistant_action_kinds 0047_assistant_writes 0048_scheduler 0049_assistant_operations 0050_scheduler_controls 0051_inventory_ledger 0052_mfa"
BEFORE=$(grep -l '^-- STAGING-GATE: approval required' "$sb"/migrations/*.sql | xargs -n1 basename | sed 's/\.sql$//' | grep -vxF -f <(tr ' ' '\n' <<<"$STEPS") | paste -sd,)
o="$(mig "$(url $DB)" APPROVED_DRAFTS=$BEFORE)"; ok "$(grep -c 'Staging database is up to date and verified' <<<"$o")" 1 "0001–0045 through apply-migrations.sh"
q -d "$DB" >/dev/null <<'SQL'
insert into auth.users (id, email) values ('d1000000-0000-4000-8000-000000000001', 'qa-owner@example.test'), ('d1000000-0000-4000-8000-000000000002', 'qa-other@example.test');
insert into public.companies (id, name, created_by) values ('d2000000-0000-4000-8000-000000000001', 'BusinessAI Demo (QA)', 'd1000000-0000-4000-8000-000000000001'),
  ('d2000000-0000-4000-8000-000000000002', 'Otra QA', 'd1000000-0000-4000-8000-000000000002');
insert into public.memberships (company_id, user_id, role) values ('d2000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000001', 'owner'),
  ('d2000000-0000-4000-8000-000000000002', 'd1000000-0000-4000-8000-000000000002', 'owner');
insert into public.clients (id, company_id, name, email) values ('d3000000-0000-4000-8000-000000000001', 'd2000000-0000-4000-8000-000000000001', 'Demo · Cliente', 'cliente@example.test');
SQL
fp $DB > "$WORK/fp_0045"; rec_0045="$(rec $DB)"
o="$(mig "$(url $DB)" APPROVED_DRAFTS=0054_ai_spend_guard)"; ok "$(grep -c 'up to date and verified' <<<"$o")" 1 "0054 applied"
fp $DB > "$WORK/fp_0054"; rec_0054="$(rec $DB)"
helpers_0054="$(q -d $DB -tA -c "select md5(string_agg(pg_get_functiondef(p.oid), '' order by p.proname)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'ba_private') and p.proname in ('invoice_paid','bill_status','inventory_on_hand','ledger_base_currency','payroll_run_published','bank_rec_closed','category_active','category_in_company','payables_company_gone','fs_class','finance_object_bill','hr_object_employee','pos_available')")"
o="$(mig "$(url $DB)" APPROVED_DRAFTS=0053_definer_helper_scope)"; ok "$(grep -c 'up to date and verified' <<<"$o")" 1 "0053 applied"
ok "$(q -d $DB -tA -c "select count(*) from ba_meta.applied_migrations")" 45 "45 migrations recorded (as Staging will be after E4)"
fp $DB > "$WORK/fp_0053"; rec_0053="$(rec $DB)"
unchanged() { ok "$(same "$WORK/fp_0053" <(fp $DB))/$([[ "$(rec $DB)" == "$rec_0053" ]] && echo same || echo changed)" "same/same" "$1 — nothing changed (catalog and record)"; }

echo "== 1. Refusals (nothing changed)"
o="$(rb "$(url $DB)" '' DRY_RUN=1)"; ok "$?/$(grep -c '^Nothing was changed\.$' <<<"$o")" "1/1" "no target: refused"
o="$(rb "$(url $DB)" "0053; drop table x" DRY_RUN=1)"; ok "$?/$(grep -c 'must be a migration name' <<<"$o")" "1/1" "a target that is not a migration name: refused"
o="$(rb "$(url $DB)" 0045_platform_stabilization DRY_RUN=1)"; ok "$?/$(grep -c 'not a Staging-only migration' <<<"$o")" "1/1" "0045 (in Production's ORDER) is not a Staging-only migration: refused"
o="$(rb "$(url $DB)" 0053_definer_helper_scope)"; ok "$?/$(grep -c 'CONFIRM_ROLLBACK must repeat' <<<"$o")" "1/1" "write without CONFIRM_ROLLBACK: refused"
o="$(rb "$(url $DB)" 0053_definer_helper_scope CONFIRM_ROLLBACK=0054_ai_spend_guard)"; ok "$?/$(grep -c 'CONFIRM_ROLLBACK must repeat' <<<"$o")" "1/1" "CONFIRM_ROLLBACK naming another migration: refused"
o="$(rb "$(url $DB)&x=$PROD" 0053_definer_helper_scope CONFIRM_ROLLBACK=0053_definer_helper_scope)"; ok "$?/$(grep -c 'PRODUCTION project' <<<"$o")" "1/1" "a URL that mentions the Production project: refused"
o="$(rb "$(url $DB)" 0053_definer_helper_scope CONFIRM_ROLLBACK=0053_definer_helper_scope PRODUCTION_PROJECT_REF=)"; ok "$?/$(grep -c 'PRODUCTION_PROJECT_REF is required' <<<"$o")" "1/1" "no Production ref: refused"
o="$(rb "postgresql://postgres@/$DB?host=$PG_HOST&port=$PG_PORT&x=$STG" 0053_definer_helper_scope CONFIRM_ROLLBACK=0053_definer_helper_scope)"; ok "$?/$(grep -c 'expected postgres\.' <<<"$o")" "1/1" "a user other than postgres.<staging ref>: refused"
o="$(rb "$(url $DB)" 0053_definer_helper_scope CONFIRM_ROLLBACK=0053_definer_helper_scope STAGING_PROJECT_REF=abcdefgh)"; ok "$?/$(grep -c 'not the pinned Staging project' <<<"$o")" "1/1" "STAGING_PROJECT_REF other than the pinned one: refused"
q -d $DB -c "create function public.can_edit_company_profile(uuid) returns boolean language sql as 'select true'" >/dev/null
o="$(rb "$(url $DB)" 0053_definer_helper_scope CONFIRM_ROLLBACK=0053_definer_helper_scope)"; ok "$?/$(grep -c 'looks like PRODUCTION' <<<"$o")" "1/1" "Production fingerprint (an object created outside the repository): refused"
q -d $DB -c "drop function public.can_edit_company_profile(uuid)" >/dev/null
q -d $DB -c "delete from ba_meta.environment" >/dev/null
o="$(rb "$(url $DB)" 0053_definer_helper_scope CONFIRM_ROLLBACK=0053_definer_helper_scope)"; ok "$?/$(grep -c "no ba_meta.environment 'staging' marker" <<<"$o")" "1/1" "no staging marker: refused"
q -d $DB -c "insert into ba_meta.environment (name) values ('staging')" >/dev/null
o="$(rb "$(url $DB)" 0046_assistant_action_kinds CONFIRM_ROLLBACK=0046_assistant_action_kinds)"; ok "$?/$(grep -c 'is not recorded' <<<"$o")" "1/1" "0046, not recorded: refused"
o="$(rb "$(url $DB)" 0054_ai_spend_guard CONFIRM_ROLLBACK=0054_ai_spend_guard)"; ok "$?/$(grep -c 'roll back in reverse order' <<<"$o")" "1/1" "0054 while 0053 (later in the Staging order) is recorded: refused"
real_sum=$(q -d $DB -tA -c "select sha256 from ba_meta.applied_migrations where name = '0053_definer_helper_scope'")
q -d $DB -c "update ba_meta.applied_migrations set sha256 = repeat('0', 64) where name = '0053_definer_helper_scope'" >/dev/null
o="$(rb "$(url $DB)" 0053_definer_helper_scope CONFIRM_ROLLBACK=0053_definer_helper_scope)"; ok "$?/$(grep -c 'recorded with another content' <<<"$o")" "1/1" "0053 recorded with another sha256: refused"
q -d $DB -c "update ba_meta.applied_migrations set sha256 = '$real_sum' where name = '0053_definer_helper_scope'" >/dev/null
cp "$sb/rollback/0053_rollback.sql" "$WORK/0053_rollback.sql"
sed -i 's/^commit;$/select 1 \/ 0;\ncommit;/' "$sb/rollback/0053_rollback.sql"    # fails at the very end of the rollback body
o="$(rb "$(url $DB)" 0053_definer_helper_scope CONFIRM_ROLLBACK=0053_definer_helper_scope)"; ok "$?/$(grep -c 'ROLLED BACK by PostgreSQL' <<<"$o")" "1/1" "a rollback failing inside its transaction: reported, PostgreSQL rolled it back"
cp "$WORK/0053_rollback.sql" "$sb/rollback/0053_rollback.sql"
printf 'begin;\nselect 1;\ncommit;\nbegin;\ncommit;\n' > "$sb/rollback/0099_rollback.sql"; sed -i 's/^  0052_mfa$/  0052_mfa\n  0099_two_tx/' "$root/scripts/staging/apply-migrations.sh"; echo "-- x" > "$sb/migrations/0099_two_tx.sql"
o="$(rb "$(url $DB)" 0099_two_tx DRY_RUN=1)"; ok "$?/$(grep -c 'not exactly one transaction' <<<"$o")" "1/1" "a rollback file with two transactions: refused before connecting"
rm -f "$sb/rollback/0099_rollback.sql" "$sb/migrations/0099_two_tx.sql"; sed -i '/^  0099_two_tx$/d' "$root/scripts/staging/apply-migrations.sh"
ok "$(diff -q "$real_root/scripts/staging/apply-migrations.sh" "$root/scripts/staging/apply-migrations.sh" >/dev/null && diff -q "$real_root/supabase/rollback/0053_rollback.sql" "$sb/rollback/0053_rollback.sql" >/dev/null && echo restored)" restored "the temporary copy is back to the repository's files"
unchanged "after every refusal"

echo "== 2. Dry run"
o="$(rb "$(url $DB)" 0053_definer_helper_scope DRY_RUN=1)"
ok "$?/$(grep -c '^Plan: .* records 45 → 44$' <<<"$o")/$(grep -c '^DRY RUN: checks passed; nothing was changed\.$' <<<"$o")" "0/1/1" "dry run: plan 45 → 44, nothing changed"
unchanged "after the dry run"

echo "== 3. Rollback of 0053 (one transaction: objects + record)"
o="$(rb "$(url $DB)" 0053_definer_helper_scope CONFIRM_ROLLBACK=0053_definer_helper_scope)"; rc=$?
echo "$o" | sed 's/^/    | /'
ok "$rc/$(grep -c '^FAIL' <<<"$o")/$(grep -c '^OK: 0053_definer_helper_scope rolled back and verified (record removed)$' <<<"$o")" "0/0/1" "rollback committed and every post-check PASS"
ok "$(rec $DB)" "$rec_0054" "record identical to the state before 0053 (44, same names and sha256)"
ok "$(same "$WORK/fp_0054" <(fp $DB))" same "catalog fingerprint identical to the state before 0053"
ok "$(q -d $DB -tA -c "select md5(string_agg(pg_get_functiondef(p.oid), '' order by p.proname)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'ba_private') and p.proname in ('invoice_paid','bill_status','inventory_on_hand','ledger_base_currency','payroll_run_published','bank_rec_closed','category_active','category_in_company','payables_company_gone','fs_class','finance_object_bill','hr_object_employee','pos_available')")" "$helpers_0054" "the 12 helpers and pos_available have exactly their bodies before 0053"
o2="$(mig "$(url $DB)" DRY_RUN=1)"; ok "$(grep -c "^Held (draft not approved.*): 0053_definer_helper_scope 0046" <<<"$o2")/$(grep -c '^No pending migrations' <<<"$o2")" "1/1" "apply-migrations: nothing pending, 0053 held first again (needs its own approval)"
ok "$(leak "$o")" 0 "no business number in the rollback output"
o="$(rb "$(url $DB)" 0053_definer_helper_scope CONFIRM_ROLLBACK=0053_definer_helper_scope)"; ok "$?/$(grep -c 'is not recorded' <<<"$o")" "1/1" "a second rollback of 0053: refused (already rolled back)"

echo "== 4. Round trip: 0053 applied again with its own approval, verify-step.sh with the counts snapshot"
snap="$WORK/counts-before"; (cd "$root" && source scripts/staging/verify-lib.sh && ro() { q -d $DB -tA "$@"; } && business_counts > "$snap")
o="$(mig "$(url $DB)" APPROVED_DRAFTS=0053_definer_helper_scope)"; ok "$(grep -c 'up to date and verified' <<<"$o")" 1 "0053 applied again"
ok "$(rec $DB)" "$rec_0053" "record identical to the first apply (45, same sha256)"
ok "$(same "$WORK/fp_0053" <(fp $DB))" same "catalog identical to the first apply"
o="$(cd "$root" && STAGING_DB_URL="$(url $DB)" EXPECT_STAGING_REF="$STG" PRODUCTION_PROJECT_REF="$PROD" COUNTS_BEFORE_FILE="$snap" bash scripts/staging/verify-step.sh 0053_definer_helper_scope 2>&1)"; rc=$?
ok "$rc/$(grep -c '^OK: 0053_definer_helper_scope verified (read-only)$' <<<"$o")/$(grep -c '^FAIL' <<<"$o")/$(grep -c '^PASS: business row counts unchanged' <<<"$o")" "0/1/0/1" "verify-step.sh passes and compares the counts"
ok "$(leak "$o")" 0 "no business number in the verify-step.sh output"

echo "== 5. Reverse order back to the 0045 state: 0053, then 0054"
o="$(rb "$(url $DB)" 0053_definer_helper_scope CONFIRM_ROLLBACK=0053_definer_helper_scope)"; ok "$?" 0 "0053 rolled back"
o="$(rb "$(url $DB)" 0054_ai_spend_guard CONFIRM_ROLLBACK=0054_ai_spend_guard)"; ok "$?/$(grep -c '^OK: 0054_ai_spend_guard rolled back' <<<"$o")" "0/1" "0054 rolled back (now the last one)"
ok "$(rec $DB)" "$rec_0045" "record identical to the 0045 state (43)"
ok "$(same "$WORK/fp_0045" <(fp $DB))" same "catalog fingerprint identical to the 0045 state"

echo "== 6. verify-step.sh count comparison (never prints a number)"
o="$(mig "$(url $DB)" APPROVED_DRAFTS=0054_ai_spend_guard)"
(cd "$root" && source scripts/staging/verify-lib.sh && ro() { q -d $DB -tA "$@"; } && business_counts > "$snap")
q -d $DB -c "insert into public.clients (company_id, name) values ('d2000000-0000-4000-8000-000000000002', 'Nuevo QA')" >/dev/null
o="$(cd "$root" && STAGING_DB_URL="$(url $DB)" EXPECT_STAGING_REF="$STG" PRODUCTION_PROJECT_REF="$PROD" COUNTS_BEFORE_FILE="$snap" bash scripts/staging/verify-step.sh 0054_ai_spend_guard 2>&1)"; rc=$?
ok "$rc/$(grep -c '^FAIL: business row counts changed or incomplete for: clients$' <<<"$o")/$(leak "$o")" "1/1/0" "a changed table: FAIL naming only the table, no number"
o="$(cd "$root" && STAGING_DB_URL="$(url $DB)" EXPECT_STAGING_REF="$STG" PRODUCTION_PROJECT_REF="$PROD" COUNTS_BEFORE_FILE="$WORK/missing" bash scripts/staging/verify-step.sh 0054_ai_spend_guard 2>&1)"
ok "$?/$(grep -c '^FAIL: business row counts: no snapshot' <<<"$o")" "1/1" "a missing snapshot: FAIL"
o="$(cd "$root" && STAGING_DB_URL="$(url $DB)" EXPECT_STAGING_REF="$STG" PRODUCTION_PROJECT_REF="$PROD" bash scripts/staging/verify-step.sh 0054_ai_spend_guard 2>&1)"
ok "$?/$(grep -c '^NOTE: business row counts not compared' <<<"$o")/$(leak "$o")" "0/1/0" "no snapshot given: NOTE, nothing printed"

q -d postgres -c "drop database if exists $DB" >/dev/null
echo "== Result: $pass PASS / $fail FAIL"
[[ $fail -eq 0 ]]
