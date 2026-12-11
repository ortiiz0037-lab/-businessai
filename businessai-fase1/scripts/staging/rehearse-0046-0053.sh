#!/usr/bin/env bash
# =====================================================================
# LOCAL rehearsal of the next Staging steps: the drafts after 0045 in the Staging order — FIRST the Staging-only
# 0054 (Preview AI spend guard; never in Production's plan), then Production's phase 3 exactly
# (0053 → 0046 → 0047 → 0048 → 0049 → 0050 → 0051 → 0052) — ONE PER RUN, on a Staging that has
# 0001–0045 (state since run #48), then both recovery paths. Never connects to Supabase: it refuses any
# non-local PSQL and works on throw-away databases of a LOCAL PostgreSQL.
#
# The nine migrations are PROMOTED in the repository (supabase/migrations/ + supabase/rollback/, names
# appended to ORDER after 0045) and each carries the STAGING-GATE line, so no Staging run applies one
# without its own approval; the Production plan (scripts/production/lib.sh prod_order) adds the eight of
# phase 3 (never 0054).
# The rehearsal works on a temporary copy of scripts/ + supabase/ + staging.yml and runs the REAL
# apply-migrations.sh with the REAL pinned staging / production refs, simulating each label of
# staging.yml step by step (SINGLE_DRAFT taken from the workflow file, SINGLE_LATER from ORDER, the
# dry-run guard "Pending == exactly it, Held == the later ones", apply, confirm, state, verify-step.sh):
#   0. Staging today: 0001–0045 through the script, staging marker, fictitious data (two companies, a
#      client, a quote); 0054, 0053, 0046–0052 held without approval.
#   1. Backup before the first step: pg_dump -Fc (the owner's §1b dump).
#   2. For each draft, in order: DRY_RUN with APPROVED_DRAFTS=<that one> lists exactly it and holds the
#      rest (nothing written); apply → only it, "up to date and verified"; confirm DRY_RUN EXPECT_NONE
#      STATUS VERIFY_0014A → verify_0014a OK, record count +1, permission matrix still 153 (no draft
#      adds permissions); its main objects exist; existing data unchanged.
#      Also: approving a LATER draft alone applies nothing (order kept); every promoted file is gated.
#   3. End state: RLS isolation, MFA (a user with a verified factor at aal1 sees nothing, at aal2 sees
#      its data; a user without a factor is unaffected), scheduler off by default.
#   4. Recovery A (rollback scripts, no module data written): 0052 → 0051 … 0046 → 0053 → 0054 (exact reverse),
#      deleting each record → catalog fingerprint identical to step 0 and 0054, 0053, 0046–0052 held again.
#      Also: 0054 rolled back alone under phase 3 (no dependents) and refused while it holds spend.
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
# the Staging order after 0045: the Staging-only 0054 (Preview AI spend guard, never in Production's plan) FIRST,
# then Production's phase 3 (PHASE3) exactly
STEPS=(0054_ai_spend_guard 0053_definer_helper_scope 0046_assistant_action_kinds 0047_assistant_writes 0048_scheduler 0049_assistant_operations 0050_scheduler_controls 0051_inventory_ledger 0052_mfa)
PHASE3_STEPS=("${STEPS[@]:1}")
# main objects that must exist after each step (type:name)
OBJS=("function:ai_spend_reserve function:ai_spend_settle function:ai_spend_status private:ai_spend_resume"
      "private:helper_trusted private:inv_on_hand"
      "table:assistant_action_kinds"
      "table:document_emails function:assistant_decide_strong"
      "table:scheduler_runs function:scheduler_run"
      "kind:inventory_po_draft"
      "table:scheduler_settings function:scheduler_set_job"
      "table:inventory_ledger_settings function:inventory_ledger_status"
      "function:mfa_session_status policy:ba_mfa_required")
q() { $PSQL_ADMIN -X -q -v ON_ERROR_STOP=1 "$@"; }
pass=0; fail=0
ok() { if [[ "$1" == "$2" ]]; then pass=$((pass+1)); echo "PASS: $3"; else fail=$((fail+1)); echo "FAIL: $3 (got '$1', want '$2')"; fi; }
url() { echo "postgresql://postgres.$STG@/$1?host=$PG_HOST&port=$PG_PORT"; }
WORK=$(mktemp -d); chmod 755 "$WORK"; trap 'rm -rf "$WORK"' EXIT

echo "== Promotion state of the repository (read-only checks; work happens on a temporary copy)"
root="$WORK/repo"; mkdir -p "$root/.github/workflows"; cp -r "$real_root/scripts" "$real_root/supabase" "$root/"; sb="$root/supabase"
YML="$real_root/../.github/workflows/staging.yml"; cp "$YML" "$root/.github/workflows/staging.yml"
promo_ok=1
for m in "${STEPS[@]}"; do
  n=${m%%_*}
  [[ -f "$sb/migrations/$m.sql" && -f "$sb/rollback/${n}_rollback.sql" ]] || { echo "    missing $m or its rollback"; promo_ok=0; }
done
ok "$promo_ok/$([[ -e "$sb/drafts" ]] && echo drafts-dir || echo none)" "1/none" "the nine migrations are in supabase/migrations, their rollbacks in supabase/rollback, supabase/drafts is gone"
gated=0; for m in "${STEPS[@]}"; do grep -q '^-- STAGING-GATE: approval required' "$sb/migrations/$m.sql" && gated=$((gated+1)); done
ok "$gated" "${#STEPS[@]}" "every promoted migration carries the STAGING-GATE line (none could be applied without approval)"
ORDER_ALL=$(sed -n -e '/^ORDER=(/,/^)/p' -e '/^STAGING_ONLY=(/,/^)/p' "$root/scripts/staging/apply-migrations.sh" | grep -oE '[0-9]{4}[a-z]?_[a-z0-9_]+')   # as staging.yml reads it
ok "$(sed -n '/^0045_platform_stabilization$/,$p' <<<"$ORDER_ALL" | tail -n +2 | paste -sd' ')" "${STEPS[*]}" "Staging order after 0045: 0054 (Staging only) → 0053 → 0046 … 0051 → 0052, nothing after"
ok "$(sed -n '/^0045_platform_stabilization$/,$p' <<<"$ORDER_ALL" | tail -n +2 | grep -vx 0054_ai_spend_guard | paste -sd' ')" "$(bash -c 'source "$1/scripts/production/lib.sh"; printf "%s " $PHASE3' _ "$root" | sed 's/ $//')" \
  "Staging order of 0046–0053 == Production's PHASE3 (scripts/production/lib.sh): Staging rehearses exactly Production's sequence"
ok "$(for m in "${STEPS[@]}"; do grep -cx "$m" <<<"$ORDER_ALL"; done | paste -sd' ')" "1 1 1 1 1 1 1 1 1" "each of 0046–0054 appears exactly once in ORDER"
ok "$(bash -c 'source "$1/scripts/production/lib.sh"; printf "%s\n" $PHASE3; prod_order' _ "$root" | grep -c '^0054')/$(grep -rlE '0054|ai_spend' "$root/scripts/production" "$real_root/../.github/workflows"/production-*.yml 2>/dev/null | wc -l)" "0/0" \
  "0054 is in no Production plan (PHASE3, prod_order), script or workflow"
ok "$(bash -c 'source "$1/scripts/production/lib.sh"; prod_order' _ "$root" | sed -n '/^0045_platform_stabilization$/,$p' | paste -sd' ')" \
  "0045_platform_stabilization 0053_definer_helper_scope 0046_assistant_action_kinds 0047_assistant_writes 0048_scheduler 0049_assistant_operations 0050_scheduler_controls 0051_inventory_ledger 0052_mfa" \
  "Production plan (prod_order): 0045, then phase 3 in the proven order (0053 first, 0052 last; gated by PHASE3_APPROVED)"
ok "$(sed -n '/^ORDER=(/,/^)/p' "$root/scripts/staging/apply-migrations.sh" | grep -oE '[0-9]{4}[a-z]?_[a-z0-9_]+' | tail -1)/$(sed -n '/^ORDER=(/,/^)/p' "$root/scripts/staging/apply-migrations.sh" | grep -c '005[0-9]_\|004[6-9]_')" "0045_platform_stabilization/0" \
  "the ORDER block (what Production reads) still ends at 0045; 0046–0053 are only in STAGING_ONLY"
mig() { local u="$1"; shift; (cd "$root" && env STAGING_DB_URL="$u" STAGING_PROJECT_REF="$STG" PRODUCTION_PROJECT_REF="$PROD" EXPECT_STAGING_REF="$STG" "$@" bash scripts/staging/apply-migrations.sh 2>&1); }
fp() { q -d "$1" -tA -f "$sb/tests/local/catalog_fingerprint.sql" | grep -v 'ba_meta'; }
fpn() { sed -E "s/\|acl=\{\"\\\\\"postgres\.$STG\\\\\"=arwdDxt\/\\\\\"postgres\.$STG\\\\\"\"\}$/|acl=/" "$1"; }

q -d postgres -c "do \$\$ begin if not exists (select 1 from pg_roles where rolname = 'postgres.$STG') then create role \"postgres.$STG\" login superuser; end if; end \$\$" >/dev/null
for d in "$DB" "${DB}_rb" "${DB}_restored"; do q -d postgres -c "drop database if exists $d" >/dev/null; done
q -d postgres -c "create database $DB" >/dev/null
q -d "$DB" -f "$sb/tests/local/00_supabase_shim.sql" >/dev/null

echo "== 0. Staging today: 0001–0045 (run #48) through the same script"
BEFORE=$(grep -l '^-- STAGING-GATE: approval required' "$sb"/migrations/*.sql | xargs -n1 basename | sed 's/\.sql$//' | grep -vxF -f <(printf '%s\n' "${STEPS[@]}") | paste -sd,)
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
fp $DB > "$WORK/fp_check_pre"; rec_pre=$(q -d $DB -tA -c "select string_agg(name || sha256, ',' order by name) from ba_meta.applied_migrations")
APPR_CHECK=$(node -e '
  const yml = require("fs").readFileSync(process.argv[1], "utf8")
  const m = /\n          APPROVED_DRAFTS: \$\{\{ (.+) \}\}/.exec(yml)
  const js = m[1].replace(/github\.event\.label\.name/g, "\"staging:check\"").replace(/github\.event_name/g, "\"pull_request\"").replace(/env\.\w+/g, "\"\"").replace(/inputs\.\w+/g, "undefined")
  process.stdout.write(String(new Function("return (" + js + ")")()))' "$root/.github/workflows/staging.yml")
ok "[$APPR_CHECK]" "[]" "staging:check approves no draft (APPROVED_DRAFTS evaluated from staging.yml is empty)"
o="$(mig "$(url $DB)" DRY_RUN=1 VERIFY_0014A=1 APPROVED_DRAFTS="$APPR_CHECK")"   # the exact command of MODE=check
ok "$(grep -c "^Held (draft not approved.*): ${STEPS[*]}$" <<<"$o")/$(grep -c '^No pending migrations' <<<"$o")/$(grep -c '^verify_0014a: OK$' <<<"$o")/$(grep -c '→ applying' <<<"$o")" "1/1/1/0" \
  "staging:check after promotion: nothing pending, exactly 0054, 0053, 0046–0052 held, verify_0014a OK, nothing applied"
fp $DB > "$WORK/fp0"
ok "$(diff -q "$WORK/fp_check_pre" "$WORK/fp0" >/dev/null && echo same || echo changed)/$([[ "$(q -d $DB -tA -c "select string_agg(name || sha256, ',' order by name) from ba_meta.applied_migrations")" == "$rec_pre" ]] && echo same || echo changed)" "same/same" \
  "staging:check wrote nothing (catalog fingerprint and the 43 records identical)"

echo "== 1. Backup before the first step (owner's logical dump, §1b)"
"${RUNAS[@]}" "$PG_BIN/pg_dump" -h "$PG_HOST" -p "$PG_PORT" -U postgres -Fc "$DB" > "$WORK/before-0046.dump"; ok "$?" 0 "pg_dump -Fc of the 0045 state"

echo "== 2. One draft per run, in order"
o="$(mig "$(url $DB)" APPROVED_DRAFTS=0049_assistant_operations)"
ok "$(grep -c '^→ applying' <<<"$o")" 0 "approving a later draft alone (0049) applies nothing: 0054 is held first"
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
# What staging.yml pins for a label (the same expression the workflow evaluates; never the label text)
pinned() { node -e '
  const yml = require("fs").readFileSync(process.argv[1], "utf8")
  const m = /\n      SINGLE_DRAFT: \$\{\{ (.+) \}\}/.exec(yml)
  const js = m[1].replace(/github\.event\.label\.name/g, JSON.stringify(process.argv[2]))
  process.stdout.write(String(new Function("return (" + js + ")")()))' "$root/.github/workflows/staging.yml" "$1"; }
# The migrate steps of staging.yml for a single-draft label, replayed locally: pin → later → gate/rollback →
# dry-run guard (Pending == exactly it, Held == the later ones) → apply → confirm → state → verify-step.sh
label_run() { # label db → prints the run log; returns non-zero where the workflow would stop
  local label="$1" db="$2" d later plan held state bad
  d=$(pinned "$label"); [[ -n "$d" ]] || { echo "ERROR: no draft is pinned for this label"; return 1; }
  grep -qx "$d" <<<"$ORDER_ALL" || { echo "ERROR: $d is not in ORDER"; return 1; }
  later=$(sed -n "/^$d\$/,\$p" <<<"$ORDER_ALL" | tail -n +2 | paste -sd' ' -)
  grep -q '^-- STAGING-GATE: approval required' "$sb/migrations/$d.sql" || { echo "ERROR: $d is not a gated draft"; return 1; }
  [[ -f "$sb/rollback/${d%%_*}_rollback.sql" ]] || { echo "ERROR: rollback of $d missing"; return 1; }
  echo "PINNED=$d"; echo "LATER=$later"
  plan="$(mig "$(url $db)" DRY_RUN=1 APPROVED_DRAFTS=$d)"
  [[ "$(grep '^Pending: ' <<<"$plan")" == "Pending: $d" ]] || { echo "STOP: the dry run does not list exactly $d; nothing applied"; return 1; }
  held="$(grep '^Held' <<<"$plan" | sed 's/^Held[^:]*: //')"
  [[ "$held" == "$later" ]] || { echo "STOP: held drafts are '$held', expected '$later'; nothing applied"; return 1; }
  echo "OK: dry run lists exactly $d"
  mig "$(url $db)" APPROVED_DRAFTS=$d || return 1
  mig "$(url $db)" DRY_RUN=1 EXPECT_NONE=1 STATUS=1 VERIFY_0014A=1 APPROVED_DRAFTS=$d || return 1
  state="$(PGOPTIONS='-c default_transaction_read_only=on' $PSQL_ADMIN -d "$db" -X -q -tA -F '|' -v ON_ERROR_STOP=1 -f "$sb/inspect/inspect_migration_state_staging.sql")"
  bad="$(grep -E '^00' <<<"$state" | awk -F'|' -v later=" $later " '{ want = index(later, " " $1 " ") ? "not applied" : "applied" } !($2 == want || ($1 == "0008_definer_function_grants" && $2 == "n/a"))')"
  [[ -z "$bad" ]] || { echo "ERROR: migration state differs from the plan:"; sed 's/^/ERROR:   /' <<<"$bad"; return 1; }
  echo "STATE_OK"
  (cd "$root" && STAGING_DB_URL="$(url $db)" EXPECT_STAGING_REF="$STG" PRODUCTION_PROJECT_REF="$PROD" bash scripts/staging/verify-step.sh "$d") || return 1
}
ok "$(for l in 0045 0054 0055 0099; do pinned "staging:migrate-$l"; echo; done | paste -sd'|')" "0045_platform_stabilization|0054_ai_spend_guard||" "labels: 0045 pins only 0045, 0054 only 0054 (Staging-only); unknown labels (0055, 0099) pin nothing"
o="$(label_run staging:migrate-0055 $DB 2>&1)"; ok "$?/$(grep -c 'no draft is pinned' <<<"$o")" "1/1" "an unknown label (staging:migrate-0055) stops before touching the database"
o="$(label_run staging:migrate-0047 $DB 2>&1)"; ok "$?/$(grep -c '^STOP: the dry run does not list exactly 0047_assistant_writes' <<<"$o")/$(grep -c '→ applying' <<<"$o")" "1/1/0" \
  "label staging:migrate-0047 out of order (0054, 0053 and 0046 not applied yet): the dry-run guard stops, nothing applied"
o="$(label_run staging:migrate-0046 $DB 2>&1)"; ok "$?/$(grep -c '^STOP: the dry run does not list exactly 0046_assistant_action_kinds' <<<"$o")/$(grep -c '→ applying' <<<"$o")" "1/1/0" \
  "label staging:migrate-0046 before 0054 and 0053: the dry-run guard stops, nothing applied"
o="$(label_run staging:migrate-0053 $DB 2>&1)"; ok "$?/$(grep -c '^STOP: the dry run does not list exactly 0053_definer_helper_scope' <<<"$o")/$(grep -c '→ applying' <<<"$o")" "1/1/0" \
  "label staging:migrate-0053 before 0054: the dry-run guard stops, nothing applied (0054 goes first)"
for i in "${!STEPS[@]}"; do
  m=${STEPS[$i]}; rest=("${STEPS[@]:$((i+1))}"); label="staging:migrate-${m%%_*}"
  fp $DB > "$WORK/fp_pre"
  o="$(mig "$(url $DB)" DRY_RUN=1 APPROVED_DRAFTS=$m)"
  held_ok=1; [[ ${#rest[@]} -gt 0 ]] && held_ok=$(grep -c "^Held (draft not approved.*): ${rest[*]}$" <<<"$o")
  ok "$(grep -c "^Pending: $m$" <<<"$o")/$held_ok" "1/1" "$m dry run: pending exactly $m, later drafts held"
  fp $DB > "$WORK/fp_dry"; ok "$(diff -q "$WORK/fp_pre" "$WORK/fp_dry" >/dev/null && echo same || echo changed)" same "$m dry run wrote nothing"
  if [[ $i -lt $((${#STEPS[@]}-1)) ]]; then  # the NEXT label, run too early, must stop at the guard
    nl="staging:migrate-${STEPS[$((i+1))]%%_*}"; o="$(label_run "$nl" $DB 2>&1)"; rc=$?
    fp $DB > "$WORK/fp_early"
    ok "$rc/$(grep -c '→ applying' <<<"$o")/$(diff -q "$WORK/fp_pre" "$WORK/fp_early" >/dev/null && echo same || echo changed)" "1/0/same" "$nl before $label: stopped by the dry-run guard, nothing written"
  fi
  o="$(label_run "$label" $DB 2>&1)"; rc=$?
  ok "$rc/$(grep '^PINNED=' <<<"$o")/$(grep '^LATER=' <<<"$o")" "0/PINNED=$m/LATER=${rest[*]}" "$label pins exactly $m; later still held: ${rest[*]:-none}"
  ok "$(grep -oE 'applying [0-9a-z_]+' <<<"$o" | tr '\n' ' ')$(grep -c 'Staging database is up to date and verified' <<<"$o")" "applying $m 1" "$label applied only $m: up to date and verified"
  ok "$(grep -c '^verify_0014a: OK$' <<<"$o")/$(grep -c '✓' <<<"$o")/$(grep -c '^STATE_OK$' <<<"$o")" "1/$((base_records+1+i))/1" "$label confirm: verify_0014a OK, $((base_records+1+i)) recorded, 0001–0045 state as planned"
  ok "$(grep -c "^OK: dry run lists exactly $m$" <<<"$o")/$(grep -c "^OK: $m verified (read-only)$" <<<"$o")/$(grep -c '^FAIL' <<<"$o")" "1/1/0" "$label verify-step.sh (read-only checks of the step) passes"
  [[ $rc == 0 ]] || grep -E '^(FAIL|ERROR|STOP)|error' <<<"$o" | head -8 | sed 's/^/    /'
  ok "$(q -d $DB -tA -c "select count(*) from ba_meta.applied_migrations where name in ($( ((${#rest[@]})) && printf "'%s'," "${rest[@]}" | sed 's/,$//' || echo "''"))")" 0 "$label: nothing after $m (in the Staging order) recorded"
  ok "$(q -d $DB -tA -c "select count(*) from public.role_permissions")" 153 "$m permission matrix: still 153 rows"
  read -ra want <<<"${OBJS[$i]}"; ok "$(obj_ok $DB "${want[@]}")" ok "$m main objects present (${OBJS[$i]})"
  ok "$(counts $DB)" "$base_counts" "$m existing companies / clients / documents / memberships unchanged"
  o="$(label_run "$label" $DB 2>&1)"; ok "$?/$(grep -c '→ applying' <<<"$o")" "1/0" "$label run again: nothing pending → the guard stops, nothing applied"
done
o="$(cd "$root" && STAGING_DB_URL="$(url $DB)" EXPECT_STAGING_REF="$STG" PRODUCTION_PROJECT_REF="$PROD" bash scripts/staging/verify-step.sh 0055_unknown 2>&1)"
ok "$?" 1 "verify-step.sh refuses an unknown step"
o="$(cd "$root" && STAGING_DB_URL="$(url $DB)&x=$PROD" EXPECT_STAGING_REF="$STG" PRODUCTION_PROJECT_REF="$PROD" bash scripts/staging/verify-step.sh 0046_assistant_action_kinds 2>&1)"
ok "$(grep -c 'PRODUCTION' <<<"$o")" 1 "verify-step.sh refuses a URL that mentions the production project"
o="$(mig "$(url $DB)" DRY_RUN=1 EXPECT_NONE=1)"; ok "$(grep -c '^No pending migrations' <<<"$o")" 1 "after 0052 (the last step): nothing pending"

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
ok "$(q -d $DB -tA -c "select concat_ws(',', cap_nanos, spent_nanos, reserved_nanos, stopped, cardinality(allowed_models), calls) from public.ai_spend_status()")" "4500000000,0,0,f,0,0" \
  "0054 under phase 3: cap US\$4.50, nothing spent or reserved, not stopped, no model approved, no call"
ok "$(q -d $DB -tA -c "select count(*) from pg_policies where schemaname = 'ba_private' and tablename like 'ai_spend_%'")/$(q -d $DB -tA -c "select has_table_privilege('authenticated', 'ba_private.ai_spend_calls', 'select')")" "0/f" \
  "0052's MFA policy does not touch the guard's tables (ba_private, no grant to users)"
ok "$(counts $DB)" "$base_counts" "data unchanged at the end"

echo "== 4. Recovery A: rollbacks in the exact reverse order 0052 → 0051 … 0046 → 0053 → 0054 (each record removed from ba_meta.applied_migrations)"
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
  "after recovery A: 0054, 0053, 0046–0052 held again, verify_0014a OK, $base_records recorded"
ok "$(counts ${DB}_rb)" "$base_counts" "after recovery A: data unchanged"
echo "    out-of-order rollback while a later draft is applied:"
o=$(q -d "$DB" -f "$sb/rollback/0046_rollback.sql" 2>&1); ok "$?/$(grep -c 'BA0046 rollback' <<<"$o")" "3/1" "0046 rollback refuses while 0047/0049 are applied (nothing changed)"
# 0054 has no dependents: rolled back alone (on a copy) while the whole phase 3 stays applied, phase 3 is intact
q -d postgres -c "drop database if exists ${DB}_g" -c "create database ${DB}_g template $DB" >/dev/null
o=$(q -d "${DB}_g" -f "$sb/rollback/0054_rollback.sql" 2>&1); rc=$?
ok "$rc/$(q -d "${DB}_g" -tA -c "select to_regclass('ba_private.ai_spend_calls') is null")/$(obj_ok "${DB}_g" ${OBJS[@]:1})" "0/t/ok" \
  "0054 rollback alone, with 0053 and 0046–0052 applied: runs, removes only the guard, phase 3 objects intact"
# with spend recorded the rollback refuses (it would reset the accumulated spend)
q -d "$DB" -c "select ba_private.ai_spend_allow_models(array['claude-haiku-5-5'])" -c "set role service_role; select allowed from public.ai_spend_reserve(gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'claude-haiku-5-5', 1000)" >/dev/null
o=$(q -d "$DB" -f "$sb/rollback/0054_rollback.sql" 2>&1); ok "$?/$(grep -c 'BA0054 rollback' <<<"$o")/$(q -d "$DB" -tA -c "select to_regclass('ba_private.ai_spend_calls') is not null")" "3/1/t" \
  "0054 rollback refuses while the guard holds a reservation or spend (nothing changed)"
q -d "$DB" -c "delete from ba_private.ai_spend_calls" -c "update ba_private.ai_spend_state set allowed_models = '{}'" >/dev/null
q -d postgres -c "drop database if exists ${DB}_g" >/dev/null

echo "== 5. Recovery B: restore the step-1 dump into a new database"
q -d postgres -c "create database ${DB}_restored" >/dev/null
"${RUNAS[@]}" "$PG_BIN/pg_restore" -h "$PG_HOST" -p "$PG_PORT" -U postgres -d "${DB}_restored" < "$WORK/before-0046.dump" >/dev/null 2>"$WORK/restore.err"
ok "$(grep -vc 'already exists\|^pg_restore: warning\|errors ignored on restore\|^$\|^Command was\|^pg_restore: error: could not execute query\|^pg_restore: from TOC entry' "$WORK/restore.err")" 0 "pg_restore completed (only pre-existing shim objects reported)"
fp "${DB}_restored" > "$WORK/fp_restored"
ok "$(diff -q <(fpn "$WORK/fp0") <(fpn "$WORK/fp_restored") >/dev/null && echo same || echo changed)" same "restored catalog identical to the 0045 state"
diff <(fpn "$WORK/fp0") <(fpn "$WORK/fp_restored") | head -12 | sed 's/^/    diff: /'
ok "$(counts ${DB}_restored)" "$base_counts" "restored data identical"
ok "$(q -d ${DB}_restored -tA -c "select count(*) from ba_meta.applied_migrations")/$(q -d ${DB}_restored -tA -c "select to_regclass('ba_private.ai_spend_state') is null")" "$base_records/t" "restored record: $base_records migrations (0046–0054 not recorded, no guard tables)"

for d in "$DB" "${DB}_rb" "${DB}_restored"; do q -d postgres -c "drop database if exists $d" >/dev/null; done
echo; echo "Result: $pass passed, $fail failed"; [[ $fail == 0 ]]
