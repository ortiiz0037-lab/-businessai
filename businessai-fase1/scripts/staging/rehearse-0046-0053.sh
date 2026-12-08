#!/usr/bin/env bash
# =====================================================================
# LOCAL rehearsal of the next Staging step: the drafts 0046 → 0053, ONE PER RUN, on a Staging that has
# 0001–0045 (state since run #48), then both recovery paths. Never connects to Supabase: it refuses any
# non-local PSQL and works on throw-away databases of a LOCAL PostgreSQL.
#
# The drafts live in supabase/drafts/ (no Staging or Production script can see them). This rehearsal
# PROMOTES them in a temporary copy of scripts/ + supabase/ — exactly the change a promotion commit would
# make: each draft into supabase/migrations/, its rollback into supabase/rollback/00NN_rollback.sql, the
# names appended to ORDER in apply-migrations.sh — and then runs that copy of the REAL
# apply-migrations.sh with the REAL pinned staging / production refs, as staging.yml does:
#   0. Staging today: 0001–0045 through the script, staging marker, fictitious data (two companies, a
#      client, a quote); 0046–0053 held without approval.
#   1. Backup before the first step: pg_dump -Fc (the owner's §1b dump).
#   2. For each draft, in order: DRY_RUN with APPROVED_DRAFTS=<that one> lists exactly it and holds the
#      rest (nothing written); apply → only it, "up to date and verified"; confirm DRY_RUN EXPECT_NONE
#      STATUS VERIFY_0014A → verify_0014a OK, record count +1, permission matrix still 153 (no draft
#      adds permissions); its main objects exist; existing data unchanged.
#      Also: approving a LATER draft alone applies nothing (order kept); every promoted file is gated.
#   3. End state: RLS isolation, MFA (a user with a verified factor at aal1 sees nothing, at aal2 sees
#      its data; a user without a factor is unaffected), scheduler off by default.
#   4. Recovery A (rollback scripts, no module data written): 0053 → 0046 in reverse order, deleting
#      each record → catalog fingerprint identical to step 0 and 0046–0053 held again.
#   5. Recovery B (restore the step-1 dump into a new database): fingerprint and data identical.
#
#   PSQL_ADMIN="runuser -u postgres -- psql -h /sock -p 5432 -U postgres" \
#   PG_HOST=/sock PG_PORT=5432 bash scripts/staging/rehearse-0046-0053.sh
# =====================================================================
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); real_root="$here/../.."
: "${PSQL_ADMIN:?local psql command (superuser)}"; : "${PG_HOST:?local socket dir}"; PG_PORT=${PG_PORT:-5432}
case "$PSQL_ADMIN $PG_HOST" in *supabase.co*|*pooler.supabase*|*amazonaws*) echo "refusing: not a local server" >&2; exit 2;; esac
[[ "$PG_HOST" == /* ]] || { echo "refusing: PG_HOST must be a local socket directory" >&2; exit 2; }
PG_BIN=${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}
RUNAS=(); [[ "$PSQL_ADMIN" == runuser* ]] && RUNAS=(runuser -u postgres --)
STG=wbfpvxptoujgvflljasc; PROD=rugqcumiuqrjbfwpuslm   # the pinned refs of .github/workflows/staging.yml
DB=ba_rehearsal_s11
STEPS=(0046_assistant_action_kinds 0047_assistant_writes 0048_scheduler 0049_assistant_operations 0050_scheduler_controls 0051_inventory_ledger 0052_mfa 0053_definer_helper_scope)
# main objects that must exist after each step (type:name)
OBJS=("table:assistant_action_kinds"
      "table:document_emails function:assistant_decide_strong"
      "table:scheduler_runs function:scheduler_run"
      "kind:inventory_po_draft"
      "table:scheduler_settings function:scheduler_set_job"
      "table:inventory_ledger_settings function:inventory_ledger_status"
      "function:mfa_session_status policy:ba_mfa_required"
      "private:helper_trusted private:inv_on_hand")
q() { $PSQL_ADMIN -X -q -v ON_ERROR_STOP=1 "$@"; }
pass=0; fail=0
ok() { if [[ "$1" == "$2" ]]; then pass=$((pass+1)); echo "PASS: $3"; else fail=$((fail+1)); echo "FAIL: $3 (got '$1', want '$2')"; fi; }
url() { echo "postgresql://postgres.$STG@/$1?host=$PG_HOST&port=$PG_PORT"; }
WORK=$(mktemp -d); chmod 755 "$WORK"; trap 'rm -rf "$WORK"' EXIT

echo "== Promotion (temporary copy only; the repository is not changed)"
root="$WORK/repo"; mkdir -p "$root"; cp -r "$real_root/scripts" "$real_root/supabase" "$root/"; sb="$root/supabase"
promo_ok=1
for m in "${STEPS[@]}"; do
  n=${m%%_*}
  [[ -f "$real_root/supabase/drafts/$m.sql" && -f "$real_root/supabase/drafts/${n}_rollback.sql" ]] || { echo "    missing $m or its rollback"; promo_ok=0; continue; }
  [[ ! -e "$real_root/supabase/migrations/$m.sql" ]] || { echo "    $m is already in supabase/migrations"; promo_ok=0; }
  cp "$real_root/supabase/drafts/$m.sql" "$sb/migrations/$m.sql"; cp "$real_root/supabase/drafts/${n}_rollback.sql" "$sb/rollback/${n}_rollback.sql"
done
ok "$promo_ok" 1 "the eight drafts and their rollbacks exist and none is in supabase/migrations yet"
gated=0; for m in "${STEPS[@]}"; do grep -q '^-- STAGING-GATE: approval required' "$sb/migrations/$m.sql" && gated=$((gated+1)); done
ok "$gated" "${#STEPS[@]}" "every promoted draft carries the STAGING-GATE line (none could be applied without approval)"
python3 - "$root/scripts/staging/apply-migrations.sh" "${STEPS[@]}" <<'PY'
import sys, re
p, steps = sys.argv[1], sys.argv[2:]
s = open(p).read()
anchor = "  0045_platform_stabilization\n"
assert s.count(anchor) == 1, "ORDER anchor not found"
s = s.replace(anchor, anchor + "".join(f"  {m}\n" for m in steps))
open(p, "w").write(s)
PY
ok "$?" 0 "ORDER extended with 0046–0053 after 0045 (copy of apply-migrations.sh)"
mig() { local u="$1"; shift; (cd "$root" && env STAGING_DB_URL="$u" STAGING_PROJECT_REF="$STG" PRODUCTION_PROJECT_REF="$PROD" EXPECT_STAGING_REF="$STG" "$@" bash scripts/staging/apply-migrations.sh 2>&1); }
fp() { q -d "$1" -tA -f "$sb/tests/local/catalog_fingerprint.sql" | grep -v 'ba_meta'; }
fpn() { sed -E "s/\|acl=\{\"\\\\\"postgres\.$STG\\\\\"=arwdDxt\/\\\\\"postgres\.$STG\\\\\"\"\}$/|acl=/" "$1"; }

q -d postgres -c "do \$\$ begin if not exists (select 1 from pg_roles where rolname = 'postgres.$STG') then create role \"postgres.$STG\" login superuser; end if; end \$\$" >/dev/null
for d in "$DB" "${DB}_rb" "${DB}_restored"; do q -d postgres -c "drop database if exists $d" >/dev/null; done
q -d postgres -c "create database $DB" >/dev/null
q -d "$DB" -f "$sb/tests/local/00_supabase_shim.sql" >/dev/null

echo "== 0. Staging today: 0001–0045 (run #48) through the same script"
BEFORE=$(grep -l '^-- STAGING-GATE: approval required' "$real_root"/supabase/migrations/*.sql | xargs -n1 basename | sed 's/\.sql$//' | paste -sd,)
o="$(mig "$(url $DB)" APPROVED_DRAFTS=$BEFORE)"; ok "$(grep -c 'Staging database is up to date and verified' <<<"$o")" 1 "staging shape rebuilt with apply-migrations.sh"
base_records=$(q -d $DB -tA -c "select count(*) from ba_meta.applied_migrations")
ok "$base_records" 43 "43 migrations recorded (0001–0045, as Staging)"
q -d "$DB" >/dev/null <<'SQL'
insert into auth.users (id, email) values ('d1000000-0000-4000-8000-000000000001', 'qa-owner@example.test'), ('d1000000-0000-4000-8000-000000000002', 'qa-other@example.test'),
  ('d1000000-0000-4000-8000-000000000003', 'qa-member@example.test');
insert into public.companies (id, name, created_by) values ('d2000000-0000-4000-8000-000000000001', 'BusinessAI Demo (QA)', 'd1000000-0000-4000-8000-000000000001'),
  ('d2000000-0000-4000-8000-000000000002', 'Otra QA', 'd1000000-0000-4000-8000-000000000002');
insert into public.company_subscriptions (company_id, stripe_customer_id, stripe_subscription_id, plan, status) values
  ('d2000000-0000-4000-8000-000000000001', 'cus_qa_a', 'sub_qa_a', 'premium', 'active'), ('d2000000-0000-4000-8000-000000000002', 'cus_qa_b', 'sub_qa_b', 'premium', 'active');
insert into public.memberships (company_id, user_id, role) values ('d2000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000001', 'owner'),
  ('d2000000-0000-4000-8000-000000000002', 'd1000000-0000-4000-8000-000000000002', 'owner'), ('d2000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000003', 'member');
insert into public.clients (id, company_id, name, email) values ('d3000000-0000-4000-8000-000000000001', 'd2000000-0000-4000-8000-000000000001', 'Demo · Cliente', 'cliente@example.test');
insert into public.documents (id, company_id, client_id, created_by, document_type, document_number, status, subtotal, tax, total, issue_date, due_date, metadata) values
  ('d4000000-0000-4000-8000-000000000001', 'd2000000-0000-4000-8000-000000000001', 'd3000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000001', 'quote', 'DEMO-Q-0001', 'draft', 50, 0, 50, current_date, null, '{"demo": true}');
SQL
counts() { q -d "$1" -tA -c "select (select count(*) from public.companies)||'/'||(select count(*) from public.clients)||'/'||(select count(*) from public.documents)||'/'||(select count(*) from public.memberships)"; }
base_counts=$(counts $DB)
ok "$(q -d $DB -tA -c "select count(*) from public.role_permissions")" 153 "permission matrix: 153 rows at 0045"
o="$(mig "$(url $DB)" DRY_RUN=1)"
ok "$(grep -c "^Held (draft not approved.*): ${STEPS[*]}$" <<<"$o")/$(grep -c '^No pending migrations' <<<"$o")" "1/1" \
  "staging:check shape after promotion: nothing pending, 0046–0053 held (no 0001–0045 file changed)"
fp $DB > "$WORK/fp0"

echo "== 1. Backup before the first step (owner's logical dump, §1b)"
"${RUNAS[@]}" "$PG_BIN/pg_dump" -h "$PG_HOST" -p "$PG_PORT" -U postgres -Fc "$DB" > "$WORK/before-0046.dump"; ok "$?" 0 "pg_dump -Fc of the 0045 state"

echo "== 2. One draft per run, in order"
o="$(mig "$(url $DB)" APPROVED_DRAFTS=0049_assistant_operations)"
ok "$(grep -c '^→ applying' <<<"$o")" 0 "approving a later draft alone (0049) applies nothing: 0046 is held first"
o="$(mig "$(url $DB)" APPROVED_DRAFTS=0052_mfa)"
ok "$(grep -c '^→ applying' <<<"$o")" 0 "approving 0052 alone applies nothing either"
obj_ok() { # type:name ... → "ok" or the first missing one
  local db="$1"; shift; local x t n r
  for x in "$@"; do t=${x%%:*}; n=${x#*:}
    case "$t" in
      table) r=$(q -d "$db" -tA -c "select to_regclass('public.$n') is not null") ;;
      function) r=$(q -d "$db" -tA -c "select exists (select 1 from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'public' and p.proname = '$n')") ;;
      kind) r=$(q -d "$db" -tA -c "select exists (select 1 from public.assistant_action_kinds where kind = '$n')") ;;
      policy) r=$(q -d "$db" -tA -c "select count(*) > 100 from pg_policies where schemaname = 'public' and policyname = '$n'") ;;
      private) r=$(q -d "$db" -tA -c "select exists (select 1 from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'ba_private' and p.proname = '$n')") ;;
    esac
    [[ "$r" == t ]] || { echo "missing $x"; return; }
  done; echo ok
}
for i in "${!STEPS[@]}"; do
  m=${STEPS[$i]}; rest=("${STEPS[@]:$((i+1))}")
  fp $DB > "$WORK/fp_pre"
  o="$(mig "$(url $DB)" DRY_RUN=1 APPROVED_DRAFTS=$m)"
  held_ok=1; [[ ${#rest[@]} -gt 0 ]] && held_ok=$(grep -c "^Held (draft not approved.*): ${rest[*]}$" <<<"$o")
  ok "$(grep -c "^Pending: $m$" <<<"$o")/$held_ok" "1/1" "$m dry run: pending exactly $m, later drafts held"
  fp $DB > "$WORK/fp_dry"; ok "$(diff -q "$WORK/fp_pre" "$WORK/fp_dry" >/dev/null && echo same || echo changed)" same "$m dry run wrote nothing"
  o="$(mig "$(url $DB)" APPROVED_DRAFTS=$m)"
  ok "$(grep -oE 'applying [0-9a-z_]+' <<<"$o" | tr '\n' ' ')$(grep -c 'Staging database is up to date and verified' <<<"$o")" "applying $m 1" "$m applied alone: up to date and verified"
  [[ "$(grep -c 'Staging database is up to date and verified' <<<"$o")" == 1 ]] || grep -iE 'error|fail' <<<"$o" | head -5 | sed 's/^/    /'
  o="$(mig "$(url $DB)" DRY_RUN=1 EXPECT_NONE=1 STATUS=1 VERIFY_0014A=1)"
  ok "$(grep -c '^verify_0014a: OK$' <<<"$o")/$(grep -c '✓' <<<"$o")" "1/$((base_records+1+i))" "$m confirm: verify_0014a OK (read-only), $((base_records+1+i)) recorded"
  [[ "$(grep -c '^verify_0014a: OK$' <<<"$o")" == 1 ]] || grep -E 'verify_0014a|ERROR' <<<"$o" | head -5 | sed 's/^/    /'
  ok "$(q -d $DB -tA -c "select count(*) from public.role_permissions")" 153 "$m permission matrix: still 153 rows"
  read -ra want <<<"${OBJS[$i]}"; ok "$(obj_ok $DB "${want[@]}")" ok "$m main objects present (${OBJS[$i]})"
  ok "$(counts $DB)" "$base_counts" "$m existing companies / clients / documents / memberships unchanged"
done
o="$(mig "$(url $DB)" DRY_RUN=1 EXPECT_NONE=1)"; ok "$(grep -c '^No pending migrations' <<<"$o")" 1 "after 0053: nothing pending"

echo "== 3. End state"
as() { q -d $DB -tA -c "begin; select set_config('request.jwt.claims', '{\"sub\":\"$1\",\"role\":\"authenticated\",\"aal\":\"$2\"}', true); set local role authenticated; $3; rollback;" | sed -n 2p; }
ok "$(as d1000000-0000-4000-8000-000000000002 aal1 'select count(*) from public.documents')" 0 "another company's owner sees none of the demo documents (RLS)"
ok "$(as d1000000-0000-4000-8000-000000000001 aal1 'select count(*) from public.clients')" 1 "the demo owner (no factor) reads its client at aal1, as before"
q -d $DB -c "insert into auth.mfa_factors (user_id, friendly_name, status) values ('d1000000-0000-4000-8000-000000000001', 'QA', 'verified')" >/dev/null
ok "$(as d1000000-0000-4000-8000-000000000001 aal1 'select count(*) from public.clients')/$(as d1000000-0000-4000-8000-000000000001 aal2 'select count(*) from public.clients')" "0/1" \
  "MFA: with a verified factor, password-only (aal1) sees nothing, aal2 sees its client"
ok "$(as d1000000-0000-4000-8000-000000000003 aal1 'select count(*) from public.clients')" 1 "MFA: a member without a factor is unaffected"
q -d $DB -c "delete from auth.mfa_factors where user_id = 'd1000000-0000-4000-8000-000000000001'" >/dev/null
ok "$(as d1000000-0000-4000-8000-000000000002 aal2 "select coalesce(public.payables_company_gone('d2000000-0000-4000-8000-000000000001')::text, 'none')")/$(as d1000000-0000-4000-8000-000000000001 aal2 "select public.payables_company_gone('d2000000-0000-4000-8000-000000000001')")" "none/f" \
  "0053: another company's owner learns nothing from a helper given the demo company's id; its own owner gets the answer"
ok "$(q -d $DB -tA -c "select count(*) from public.scheduler_settings where enabled")" 0 "scheduler: no company has an automatic job switched on after the migration"
ok "$(counts $DB)" "$base_counts" "data unchanged at the end"

echo "== 4. Recovery A: rollbacks 0053 → 0046 (each record removed from ba_meta.applied_migrations)"
q -d postgres -c "create database ${DB}_rb template $DB" >/dev/null
rb_ok=1
for (( i=${#STEPS[@]}-1; i>=0; i-- )); do
  m=${STEPS[$i]}; f="$sb/rollback/${m%%_*}_rollback.sql"
  if out=$(q -d "${DB}_rb" -f "$f" 2>&1) && q -d "${DB}_rb" -c "delete from ba_meta.applied_migrations where name = '$m'" >/dev/null; then echo "    $m: rolled back"
  else echo "    $m: FAILED — $(head -c 300 <<<"$out")"; rb_ok=0; break; fi
done
ok "$rb_ok" 1 "every rollback ran in reverse order (no module data was written)"
fp "${DB}_rb" > "$WORK/fp_rb"
ok "$(diff -q "$WORK/fp0" "$WORK/fp_rb" >/dev/null && echo same || echo changed)" same "catalog fingerprint identical to the 0045 state"
diff "$WORK/fp0" "$WORK/fp_rb" | head -20 | sed 's/^/    diff: /'
o="$(mig "$(url ${DB}_rb)" DRY_RUN=1 STATUS=1 VERIFY_0014A=1)"
ok "$(grep -c "^Held (draft not approved.*): ${STEPS[*]}$" <<<"$o")/$(grep -c '^verify_0014a: OK$' <<<"$o")/$(grep -c '✓' <<<"$o")" "1/1/$base_records" \
  "after recovery A: 0046–0053 held again, verify_0014a OK, $base_records recorded"
ok "$(counts ${DB}_rb)" "$base_counts" "after recovery A: data unchanged"
echo "    out-of-order rollback while a later draft is applied:"
o=$(q -d "$DB" -f "$sb/rollback/0046_rollback.sql" 2>&1); ok "$?/$(grep -c 'BA0046 rollback' <<<"$o")" "3/1" "0046 rollback refuses while 0047/0049 are applied (nothing changed)"

echo "== 5. Recovery B: restore the step-1 dump into a new database"
q -d postgres -c "create database ${DB}_restored" >/dev/null
"${RUNAS[@]}" "$PG_BIN/pg_restore" -h "$PG_HOST" -p "$PG_PORT" -U postgres -d "${DB}_restored" < "$WORK/before-0046.dump" >/dev/null 2>"$WORK/restore.err"
ok "$(grep -vc 'already exists\|^pg_restore: warning\|errors ignored on restore\|^$\|^Command was\|^pg_restore: error: could not execute query\|^pg_restore: from TOC entry' "$WORK/restore.err")" 0 "pg_restore completed (only pre-existing shim objects reported)"
fp "${DB}_restored" > "$WORK/fp_restored"
ok "$(diff -q <(fpn "$WORK/fp0") <(fpn "$WORK/fp_restored") >/dev/null && echo same || echo changed)" same "restored catalog identical to the 0045 state"
diff <(fpn "$WORK/fp0") <(fpn "$WORK/fp_restored") | head -12 | sed 's/^/    diff: /'
ok "$(counts ${DB}_restored)" "$base_counts" "restored data identical"
ok "$(q -d ${DB}_restored -tA -c "select count(*) from ba_meta.applied_migrations")" "$base_records" "restored record: $base_records migrations (0046–0053 not recorded)"

for d in "$DB" "${DB}_rb" "${DB}_restored"; do q -d postgres -c "drop database if exists $d" >/dev/null; done
echo; echo "Result: $pass passed, $fail failed"; [[ $fail == 0 ]]
