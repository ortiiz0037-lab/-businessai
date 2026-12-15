#!/usr/bin/env bash
# Local, throw-away Postgres that validates migrations 0005/0006 against a
# reproduction of the INSPECTED schema. Never connects to Supabase.
# Usage: supabase/tests/local/run.sh   (PG_BIN=/path/to/bin to pick a version)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIG="$HERE/../../migrations"
INSPECT="$HERE/../../inspect/inspect_security_baseline.sql"
PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
[ -x "$PG_BIN/initdb" ] || { echo "initdb not found; set PG_BIN" >&2; exit 2; }

WORK="$(mktemp -d)"
RUNAS=()
if [ "$(id -u)" = "0" ]; then RUNAS=(runuser -u postgres --); chown postgres "$WORK"; chmod 755 "$WORK"; fi
PORT="${PGTEST_PORT:-54329}"
cleanup() { "${RUNAS[@]}" "$PG_BIN/pg_ctl" -D "$WORK/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT

"${RUNAS[@]}" "$PG_BIN/initdb" -D "$WORK/data" -U postgres -A trust >/dev/null
"${RUNAS[@]}" "$PG_BIN/pg_ctl" -D "$WORK/data" -o "-k $WORK -p $PORT -c listen_addresses=''" -l "$WORK/log" -w start >/dev/null
echo "Local server: $("${RUNAS[@]}" "$PG_BIN/postgres" --version)"

psqlq() { PGOPTIONS="-c client_min_messages=warning" "${RUNAS[@]}" psql -X -q -v ON_ERROR_STOP=1 -h "$WORK" -p "$PORT" -U postgres "$@"; }
suite() { # $1 db, $2 file -> prints output, returns psql status
  PGOPTIONS="-c client_min_messages=notice" "${RUNAS[@]}" psql -X -q -v ON_ERROR_STOP=1 -h "$WORK" -p "$PORT" -U postgres -d "$1" -f "$2" 2>&1
}

base() { # inspected state: shim + 0001/0003/0004 + inspected business tables/policies/grants
  psqlq -d postgres -c "create database $1" >/dev/null
  for f in "$HERE/00_supabase_shim.sql" "$MIG/0001_multitenant_core.sql" "$MIG/0003_company_profile.sql" \
           "$MIG/0004_stripe_subscriptions.sql" "$HERE/01_business_fixture.sql"; do
    psqlq -d "$1" -f "$f" >/dev/null
  done
}
count() { psqlq -d "$1" -tAc "$2"; }
all_policies="select count(*) from pg_policies"

pass=0; fail=0
check() { if [ "$1" = "$2" ]; then echo "PASS: $3"; pass=$((pass+1)); else echo "FAIL: $3 (got '$1', want '$2')"; fail=$((fail+1)); fi; }
run_suite() { # $1 db, $2 file, $3 marker, $4 label
  local out; if out="$(suite "$1" "$2")"; then :; else echo "$out" | grep -E 'FAIL|ERROR' | head -3; fi
  echo "$out" | grep -oE '(PASS|FAIL): .*' | sed 's/^/    /' || true
  check "$(grep -c "$3" <<<"$out")" 1 "$4: $(grep -c 'PASS:' <<<"$out") assertions"
}

echo "== Scenario 0: the local fixture reproduces the inspected database"
base s0
PGOPTIONS="-c default_transaction_read_only=on" "${RUNAS[@]}" psql -X -q -tA -v ON_ERROR_STOP=1 -h "$WORK" -p "$PORT" -U postgres -d s0 -f "$INSPECT" > "$WORK/s0.json"
if out="$(python3 -I "$HERE/compare_fixture.py" "$WORK/s0.json" "${EXPECT:-$HERE/inspected_expectations.json}")"; then
  echo "$out" | sed 's/^/    /'; check ok ok "fixture matches the inspection"; else echo "$out"; check mismatch ok "fixture matches the inspection"; fi

echo "== Scenario 1: 0005 then 0007 on the inspected state (each re-applied), then the RLS suite"
base s1
idx_before="$(count s1 "select count(*) from pg_indexes where schemaname='public'")"
psqlq -d s1 -f "$MIG/0005_security_baseline.sql" >/dev/null && check ok ok "0005 applies on the inspected state"
psqlq -d s1 -f "$MIG/0005_security_baseline.sql" >/dev/null && check ok ok "0005 re-applies cleanly (idempotent)"
check "$(count s1 "select count(*) from pg_policies where policyname like 'ba\_%'")" 10 "0005: 10 canonical table policies (clients 4, documents 4, payments 2)"
check "$(count s1 "select count(*) from pg_policies where schemaname='storage'")" 11 "0005 leaves storage untouched (11 policies)"
psqlq -d s1 -f "$MIG/0007_storage_company_assets.sql" >/dev/null && check ok ok "0007 applies"
psqlq -d s1 -f "$MIG/0007_storage_company_assets.sql" >/dev/null && check ok ok "0007 re-applies cleanly (idempotent)"
check "$(count s1 "select count(*) from pg_policies where schemaname='storage'")" 2 "0007: storage has exactly the 2 canonical policies"
check "$(count s1 "select count(*) from pg_indexes where schemaname='public'")" "$idx_before" "no index added (all tenant indexes already exist)"
check "$(count s1 "select count(*) from pg_policies where schemaname='public' and tablename in ('companies','memberships','company_profiles','company_subscriptions')")" 7 "policies on other tables untouched (7)"
run_suite s1 "$HERE/10_rls_business.test.sql" 'ALL RLS TESTS PASSED' "RLS suite"
run_suite s1 "$HERE/20_fk_before_0006.test.sql" 'cascade (hole confirmed)' "without 0006: cascade hole reproduced"
PGOPTIONS="-c default_transaction_read_only=on" "${RUNAS[@]}" psql -X -q -tA -v ON_ERROR_STOP=1 -h "$WORK" -p "$PORT" -U postgres -d s1 \
  -f "$HERE/../../inspect/inspect_relationship_integrity.sql" >/dev/null && check ok ok "integrity query runs read-only"

echo "== Scenario 2: a policy that was not in the inspection makes 0005 abort with zero changes"
base s2
psqlq -d s2 -c "create policy payments_extra on public.payments for update to authenticated using (true)" >/dev/null
before="$(count s2 "$all_policies")"
if psqlq -d s2 -f "$MIG/0005_security_baseline.sql" >"$WORK/s2.out" 2>&1; then check applied aborted "guard aborts"; else
  grep -q "public.payments:payments_extra" "$WORK/s2.out" && check aborted aborted "guard aborts and names public.payments:payments_extra"; fi
check "$(count s2 "$all_policies")" "$before" "no policy dropped or created (rolled back)"
check "$(count s2 "select has_table_privilege('anon','public.payments','TRUNCATE')::text")" true "privileges unchanged (rolled back)"

echo "== Scenario 3: a storage policy that ignores bucket_id makes 0007 abort"
base s3
psqlq -d s3 -c "create policy any_upload on storage.objects for insert to authenticated with check (true)" >/dev/null
if psqlq -d s3 -f "$MIG/0007_storage_company_assets.sql" >"$WORK/s3.out" 2>&1; then check applied aborted "storage guard"; else
  grep -q "storage.objects:any_upload" "$WORK/s3.out" && check aborted aborted "storage guard aborts and names the policy"; fi
check "$(count s3 "select count(*) from pg_policies where schemaname='storage'")" 12 "storage policies unchanged (rolled back)"

echo "== Scenario 4: a missing column makes 0005 abort"
base s4
psqlq -d s4 -c "alter table public.payments drop column created_by" >/dev/null
if psqlq -d s4 -f "$MIG/0005_security_baseline.sql" >"$WORK/s4.out" 2>&1; then check applied aborted "precondition"; else
  grep -q "payments.created_by" "$WORK/s4.out" && check aborted aborted "precondition aborts and names payments.created_by"; fi

echo "== Scenario 5: 0005 + 0007 + 0006"
base s5
psqlq -d s5 -f "$MIG/0005_security_baseline.sql" >/dev/null
psqlq -d s5 -f "$MIG/0007_storage_company_assets.sql" >/dev/null
psqlq -d s5 -f "$MIG/0006_payments_document_fk.sql" >/dev/null && check ok ok "0006 applies"
psqlq -d s5 -f "$MIG/0006_payments_document_fk.sql" >/dev/null && check ok ok "0006 re-applies cleanly (idempotent)"
run_suite s5 "$HERE/10_rls_business.test.sql" 'ALL RLS TESTS PASSED' "RLS suite with 0006"
run_suite s5 "$HERE/21_fk_after_0006.test.sql" 'ALL FK TESTS PASSED' "FK suite with 0006"

echo "== Scenario 6: control — the RLS suite FAILS on the inspected state (no 0005)"
base s6
check "$(count s6 "select (has_table_privilege('anon','public.payments','TRUNCATE') and has_table_privilege('authenticated','public.payments','DELETE'))::text")" true "control: today anon can TRUNCATE and authenticated can DELETE payments"
if suite s6 "$HERE/10_rls_business.test.sql" >"$WORK/s6.out"; then check passed failed "suite detects today's gaps"; else
  check failed failed "suite detects today's gaps (first: $(grep -oE 'FAIL: [^"]*' "$WORK/s6.out" | head -1 | sed 's/ *$//'))"; fi

echo "== Scenario 7: 0008 — anon loses EXECUTE on can_edit_company_profile, authenticated keeps it"
base s7
psqlq -d s7 -f "$MIG/0008_definer_function_grants.sql" >/dev/null && check ok ok "0008 applies"
psqlq -d s7 -f "$MIG/0008_definer_function_grants.sql" >/dev/null && check ok ok "0008 re-applies cleanly"
check "$(count s7 "select has_function_privilege('anon','public.can_edit_company_profile(uuid)','EXECUTE')::text || ',' || has_function_privilege('authenticated','public.can_edit_company_profile(uuid)','EXECUTE')::text")" "false,true" "anon: no EXECUTE; authenticated: EXECUTE"

echo "== Scenario 8: full safe order, then full rollback → back to the inspected state"
base s8
for m in 0005_security_baseline 0007_storage_company_assets 0009_private_signatures 0006_payments_document_fk 0008_definer_function_grants; do
  psqlq -d s8 -f "$MIG/$m.sql" >/dev/null || { check failed ok "apply $m"; }
done
check "$(count s8 "select count(*) from pg_policies where policyname like 'ba\_%'")" 15 "all five applied (10 table + 2 logo + 3 signature policies)"
check "$(PGOPTIONS="-c default_transaction_read_only=on" "${RUNAS[@]}" psql -X -q -tA -F, -h "$WORK" -p "$PORT" -U postgres -d s8 -f "$HERE/../../inspect/verify_after_migrations.sql")" \
  "10,0,2,0,f,0,2,3,t,t,t,f" "verify_after_migrations.sql shows the expected end state"
for r in 0008 0006 0009 0007 0005; do
  psqlq -d s8 -f "$HERE/../../rollback/${r}_rollback.sql" >/dev/null && check ok ok "rollback $r"
done
PGOPTIONS="-c default_transaction_read_only=on" "${RUNAS[@]}" psql -X -q -tA -v ON_ERROR_STOP=1 -h "$WORK" -p "$PORT" -U postgres -d s8 -f "$INSPECT" > "$WORK/s8.json"
python3 -I -c "import json,sys; d=json.load(open(sys.argv[1])); d['storage_objects_policy_count']=2; json.dump(d,open(sys.argv[2],'w'))" \
  "$HERE/inspected_expectations.json" "$WORK/expect_rollback.json"
chmod a+r "$WORK/expect_rollback.json" "$WORK/s8.json"
if out="$(python3 -I "$HERE/compare_fixture.py" "$WORK/s8.json" "$WORK/expect_rollback.json")"; then
  echo "$out" | sed 's/^/    /'; check ok ok "after rollback the database matches the inspection (storage: the 2 live policies)"
else echo "$out"; check mismatch ok "after rollback the database matches the inspection"; fi

echo "== Scenario 10: 0009 — private signatures bucket, then signature RLS suite"
base s10
for m in 0005_security_baseline 0007_storage_company_assets; do psqlq -d s10 -f "$MIG/$m.sql" >/dev/null; done
psqlq -d s10 -f "$MIG/0009_private_signatures.sql" >/dev/null && check ok ok "0009 applies"
psqlq -d s10 -f "$MIG/0009_private_signatures.sql" >/dev/null && check ok ok "0009 re-applies cleanly (idempotent)"
psqlq -d s10 -f "$MIG/0007_storage_company_assets.sql" >/dev/null && check ok ok "0007 re-applied after 0009 leaves signature policies alone"
check "$(count s10 "select count(*) from pg_policies where policyname like 'ba\_company\_signatures\_%'")" 3 "3 signature policies survive 0007"
run_suite s10 "$HERE/10_rls_business.test.sql" 'ALL RLS TESTS PASSED' "RLS suite with 0009"
run_suite s10 "$HERE/30_private_signatures.test.sql" 'ALL SIGNATURE TESTS PASSED' "signature suite"

echo "== Scenario 11: 0009 refuses to adopt an existing PUBLIC Company-signatures bucket"
base s11
psqlq -d s11 -c "insert into storage.buckets (id, name, public) values ('Company-signatures', 'Company-signatures', true)" >/dev/null
if psqlq -d s11 -f "$MIG/0009_private_signatures.sql" >"$WORK/s11.out" 2>&1; then check applied aborted "public bucket guard"; else
  grep -q "exists but is PUBLIC" "$WORK/s11.out" && check aborted aborted "0009 aborts: bucket exists but is public"; fi
check "$(count s11 "select count(*) from pg_policies where policyname like 'ba\_company\_signatures\_%'")" 0 "nothing changed (rolled back)"

echo "== Scenario 12: application compatibility at every step of the safe order"
STAGES=(base 0005_security_baseline 0007_storage_company_assets 0009_private_signatures 0006_payments_document_fk 0008_definer_function_grants 0010_billing 0011_usage_limits 0014a_permissions)
: > "$WORK/compat.txt"
for k in "${!STAGES[@]}"; do
  db="c$k"; base "$db"
  for ((j=1; j<=k; j++)); do psqlq -d "$db" -f "$MIG/${STAGES[$j]}.sql" >/dev/null; done
  psqlq -d "$db" -f "$HERE/40_app_compat.sql" | sed "s/^/${STAGES[$k]%%_*}|/" >> "$WORK/compat.txt"
done
python3 -I - "$WORK/compat.txt" > "$WORK/compat_matrix.txt" <<'PY'
import sys
rows, stages = {}, []
for line in open(sys.argv[1]):
    stage, op, outcome = line.rstrip("\n").split("|", 2)
    if stage not in stages: stages.append(stage)
    rows.setdefault(op, {})[stage] = outcome
w = max(len(o) for o in rows)
print("operation".ljust(w), *[s.ljust(10) for s in stages])
for op, r in rows.items():
    print(op.ljust(w), *[r.get(s, "-").ljust(10) for s in stages])
PY
sed 's/^/    /' "$WORK/compat_matrix.txt"
if [ -n "${COMPAT_WRITE:-}" ]; then cp "$WORK/compat_matrix.txt" "$HERE/app_compat_expected.txt"; fi
if diff -u "$HERE/app_compat_expected.txt" "$WORK/compat_matrix.txt" > "$WORK/compat.diff"; then
  check ok ok "app compatibility matrix matches the expected outcomes"
else cat "$WORK/compat.diff"; check different ok "app compatibility matrix matches the expected outcomes"; fi
# 0014a must not change any application operation: its column equals 0011's.
check "$(awk 'NR > 1 { if ($(NF-1) != $NF) d++ } END { print d + 0 }' "$WORK/compat_matrix.txt")" 0 \
  "app compatibility: every operation has the same outcome after 0014a as after 0011"

snapshot() { # $1 db, $2 out — inspection output without the timestamp
  PGOPTIONS="-c default_transaction_read_only=on" "${RUNAS[@]}" psql -X -q -tA -v ON_ERROR_STOP=1 -h "$WORK" -p "$PORT" -U postgres -d "$1" -f "$INSPECT" \
    | python3 -I -c "import json,sys; d=json.load(sys.stdin); d.pop('inspected_at',None); print(json.dumps(d,sort_keys=True,indent=1))" > "$2"
}

echo "== Scenario 13: each rollback, in reverse order, restores exactly the state before its migration"
ORDER=(0005 0007 0009 0006 0008 0010 0011)
declare -A FILE=([0005]=0005_security_baseline [0007]=0007_storage_company_assets [0009]=0009_private_signatures \
                 [0006]=0006_payments_document_fk [0008]=0008_definer_function_grants [0010]=0010_billing [0011]=0011_usage_limits)
base r13
snapshot r13 "$WORK/snap_0.json"
verify() { PGOPTIONS="-c default_transaction_read_only=on" "${RUNAS[@]}" psql -X -q -tA -F, -h "$WORK" -p "$PORT" -U postgres -d "$1" -f "$HERE/../../inspect/verify_after_migrations.sql"; }
# Expected verify_after_migrations.sql output after each step (same values as RUNBOOK §3).
declare -A VEXP=(
  [base]="0,12,4,2,t,12,11,0,,,f,t"
  [0005]="10,0,2,0,f,0,11,0,,,f,t"
  [0007]="10,0,2,0,f,0,2,0,,,f,t"
  [0009]="10,0,2,0,f,0,2,3,t,t,f,t"
  [0006]="10,0,2,0,f,0,2,3,t,t,t,t"
  [0008]="10,0,2,0,f,0,2,3,t,t,t,f"
  [0010]="10,0,2,0,f,0,2,3,t,t,t,f"
  [0011]="10,0,2,0,f,0,2,3,t,t,t,f"
)
check "$(verify r13)" "${VEXP[base]}" "verify before any migration = ${VEXP[base]}"
for i in "${!ORDER[@]}"; do
  psqlq -d r13 -f "$MIG/${FILE[${ORDER[$i]}]}.sql" >/dev/null
  snapshot r13 "$WORK/snap_$((i+1)).json"
  check "$(verify r13)" "${VEXP[${ORDER[$i]}]}" "verify after ${ORDER[$i]} = ${VEXP[${ORDER[$i]}]}"
done
for ((i=${#ORDER[@]}-1; i>=0; i--)); do
  m="${ORDER[$i]}"
  psqlq -d r13 -f "$HERE/../../rollback/${m}_rollback.sql" >/dev/null || { check failed ok "rollback $m runs"; continue; }
  snapshot r13 "$WORK/after_rb.json"
  # Documented, intentional differences: 0007_rollback does not recreate the 9
  # dead storage policies; 0009_rollback keeps the Company-signatures bucket.
  rolled="${rolled:-} $m"
  if python3 -I - "$m" "$WORK/snap_$i.json" "$WORK/after_rb.json" "$rolled" > "$WORK/rb.diff" <<'PY'
import json, sys
m, fa, fb, rolled = sys.argv[1:5]
rolled = rolled.split()
a, b = json.load(open(fa)), json.load(open(fb))
def norm(d):
    d = dict(d)
    if "0007" in rolled:
        d["rls_policies"] = [p for p in d["rls_policies"] or []
            if not (p["table"] == "storage.objects"
                    and "'Company-assets'" not in ((p["using"] or "") + (p["with_check"] or "")))]
    if "0009" in rolled:
        d["storage_buckets"] = [x for x in d["storage_buckets"] or [] if x["id"] != "Company-signatures"]
    return d
if norm(a) != norm(b):
    for k in a:
        if norm(a)[k] != norm(b).get(k): print("differs in", k)
    sys.exit(1)
PY
  then
    note=""
    [[ " $rolled " == *" 0009 "* ]] && note=" [kept by design: Company-signatures bucket]"
    [[ " $rolled " == *" 0007 "* ]] && note="$note [not restored by design: 9 dead storage policies]"
    check ok ok "rollback $m → identical to the state before $m$note"
  else cat "$WORK/rb.diff"; check different ok "rollback $m → identical to the state before $m"; fi
done

echo "== Scenario 14: dependencies — each migration alone, and the reverse order"
for m in 0005 0007 0009 0006 0008 0010; do
  base "d$m"
  psqlq -d "d$m" -f "$MIG/${FILE[$m]}.sql" >/dev/null && check ok ok "$m applies alone on the inspected state" || check failed ok "$m applies alone"
done
base drev
ok_all=ok; for m in 0010 0011 0008 0006 0009 0007 0005; do psqlq -d drev -f "$MIG/${FILE[$m]}.sql" >/dev/null || ok_all="failed at $m"; done
check "$ok_all" ok "other order 0010→0011→0008→0006→0009→0007→0005 also applies (only 0011 needs 0010)"
base d0011
if psqlq -d d0011 -f "$MIG/0011_usage_limits.sql" >"$WORK/d0011.out" 2>&1; then check applied aborted "0011 without 0010"; else
  grep -q "BA0011: migration 0010" "$WORK/d0011.out" && check aborted aborted "0011 without 0010 aborts with a clear message (nothing changed)"; fi
snapshot drev "$WORK/rev.json"
if diff -q "$WORK/snap_7.json" "$WORK/rev.json" >/dev/null; then check ok ok "same end state as the safe order"; else { diff "$WORK/snap_7.json" "$WORK/rev.json" || true; } | head -20; check different ok "same end state as the safe order"; fi
base doo
for m in 0007 0009; do psqlq -d doo -f "$MIG/${FILE[$m]}.sql" >/dev/null; done
if psqlq -d doo -f "$HERE/../../rollback/0007_rollback.sql" >"$WORK/doo.out" 2>&1; then
  check "$(count doo "select count(*) from pg_policies where policyname like 'ba\_company\_signatures\_%'")" 3 "out-of-order: rollback 0007 while 0009 is applied keeps signatures working"
else grep -m1 ERROR "$WORK/doo.out"; check failed ok "out-of-order: rollback 0007 while 0009 is applied"; fi

ALL_MIGS=(0005_security_baseline 0007_storage_company_assets 0009_private_signatures 0006_payments_document_fk 0008_definer_function_grants 0010_billing 0011_usage_limits)

echo "== Scenario 15: billing (0010) on the inspected state with all migrations"
base b15
for m in "${ALL_MIGS[@]}"; do psqlq -d b15 -f "$MIG/$m.sql" >/dev/null; done
psqlq -d b15 -f "$MIG/0010_billing.sql" >/dev/null && check ok ok "0010 re-applies cleanly (idempotent)"
run_suite b15 "$HERE/10_rls_business.test.sql" 'ALL RLS TESTS PASSED' "RLS suite with 0010"
run_suite b15 "$HERE/50_billing.test.sql" 'ALL BILLING TESTS PASSED' "billing suite"
psqlq -d b15 -f "$MIG/0011_usage_limits.sql" >/dev/null && check ok ok "0011 re-applies cleanly (idempotent)"
run_suite b15 "$HERE/60_usage.test.sql" 'ALL USAGE TESTS PASSED' "usage limits suite"

echo "== Scenario 16: STAGING from scratch — repository migrations only (0001→0010)"
psqlq -d postgres -c "create database stg" >/dev/null
for f in "$HERE/00_supabase_shim.sql" "$MIG/0001_multitenant_core.sql" "$MIG/0002_business_tables.sql" \
         "$MIG/0003_company_profile.sql" "$MIG/0004_stripe_subscriptions.sql"; do psqlq -d stg -f "$f" >/dev/null; done
ok_all=ok; for m in "${ALL_MIGS[@]}"; do psqlq -d stg -f "$MIG/$m.sql" >/dev/null || ok_all="failed at $m"; done
check "$ok_all" ok "staging: every migration applies on a database built only from the repository"
check "$(PGOPTIONS="-c default_transaction_read_only=on" "${RUNAS[@]}" psql -X -q -tA -F, -h "$WORK" -p "$PORT" -U postgres -d stg -f "$HERE/../../inspect/verify_after_migrations.sql")" \
  "10,0,2,0,f,0,2,3,t,t,t," "staging: verify = production end state (can_edit_company_profile does not exist in staging → empty)"
run_suite stg "$HERE/10_rls_business.test.sql" 'ALL RLS TESTS PASSED' "staging: RLS suite"
run_suite stg "$HERE/30_private_signatures.test.sql" 'ALL SIGNATURE TESTS PASSED' "staging: signature suite"
run_suite stg "$HERE/50_billing.test.sql" 'ALL BILLING TESTS PASSED' "staging: billing suite"
run_suite stg "$HERE/60_usage.test.sql" 'ALL USAGE TESTS PASSED' "staging: usage limits suite"
run_suite stg "$HERE/21_fk_after_0006.test.sql" 'ALL FK TESTS PASSED' "staging: FK suite"
base p16; snapshot p16 "$WORK/p16a.json"
psqlq -d p16 -f "$MIG/0002_business_tables.sql" >/dev/null
snapshot p16 "$WORK/p16b.json"
if diff -q "$WORK/p16a.json" "$WORK/p16b.json" >/dev/null; then check ok ok "0002 is a no-op on the production (inspected) database"; else { diff "$WORK/p16a.json" "$WORK/p16b.json" || true; } | head; check different ok "0002 is a no-op on production"; fi

echo "== Scenario 17: staging:migrate steps (scripts/staging/apply-migrations.sh) on an empty staging-like database"
MREF=stagingreftest0000001
psqlq -d postgres -c "create role \"postgres.$MREF\" login superuser" -c "create database mig" -c "create database prodlike" >/dev/null
psqlq -d mig -f "$HERE/00_supabase_shim.sql" >/dev/null
MURL="postgresql://postgres.$MREF@/mig?host=$WORK&port=$PORT"
mig() { (cd "$HERE/../.." && env STAGING_DB_URL="$1" STAGING_PROJECT_REF="$MREF" PRODUCTION_PROJECT_REF=prodreftest0000000001 \
  EXPECT_STAGING_REF="${PIN:-$MREF}" "${@:2}" bash ../scripts/staging/apply-migrations.sh 2>&1); }
o="$(PIN=otherref mig "$MURL" DRY_RUN=1 || true)"; check "$(grep -c 'not the pinned staging project' <<<"$o")" 1 "migrate: a different pinned ref is refused"
o="$(mig "postgresql://postgres.$MREF@/mig?host=$WORK&port=$PORT&x=prodreftest0000000001" DRY_RUN=1 || true)"; check "$(grep -c 'PRODUCTION' <<<"$o")" 1 "migrate: production ref in the URL is refused"
o="$(mig "postgresql://postgres@/mig?host=$WORK&port=$PORT&a=$MREF" DRY_RUN=1 || true)"; check "$(grep -c 'user/host is not the staging project' <<<"$o")" 1 "migrate: a user without the staging ref is refused"
o="$(mig "$MURL" DRY_RUN=1)"; check "$(grep -c 'Pending: 0001_multitenant_core.* 0011_usage_limits 0014a_permissions$' <<<"$o")/$(grep -c 'Held (draft not approved.*): 0015_documents_lifecycle 0016_billing_hardening 0017_plan_features 0018_team 0019_crm 0020_workforce 0021_workforce_kiosk 0022_workforce_rules 0023_ledger 0024_payables 0025_receivables 0026_bank_reconciliation 0027_statements_budgets 0028_document_studio 0029_assistant 0030_intelligence_core 0031_intelligence_insights 0032_assistant_bank_summary 0033_workforce_hr 0034_payroll 0035_crm 0036_workforce_access_check 0037_studio_branches 0038_studio_finance 0039_catalog 0040_assistant_finance 0041_studio_advanced 0042_banking 0043_inventory 0044_pos 0045_platform_stabilization 0054_ai_spend_guard 0053_definer_helper_scope 0046_assistant_action_kinds 0047_assistant_writes 0048_scheduler 0049_assistant_operations 0050_scheduler_controls 0051_inventory_ledger 0052_mfa$' <<<"$o")" "1/1" \
  "migrate plan: lists 0001…0011 and 0014a; the gated drafts 0015 and 0016 are HELD; writes nothing"
check "$(psqlq -d mig -tA -c "select count(*) from pg_tables where schemaname='public'")" 0 "migrate plan: no table created"
o="$(mig "$MURL" DRY_RUN=1 VERIFY_0014A=1)"; check "$(grep -c 'verify_0014a: 0014a_permissions not recorded yet' <<<"$o")" 1 "verify_0014a: skipped while 0014a is not recorded"
o="$(mig "$MURL")"; check "$(grep -c 'Staging database is up to date and verified' <<<"$o")" 1 "migrate apply (I12): a label run applies 12 migrations and NOT the drafts"
check "$(grep -oE 'applying [0-9a-z_]+' <<<"$o" | tail -3 | tr '\n' ' ')/$(psqlq -d mig -tA -c "select to_regclass('public.document_counters') is null")" "applying 0010_billing applying 0011_usage_limits applying 0014a_permissions /t" \
  "migrate apply: 0014a_permissions runs after 0011; nothing of 0015 exists"
o="$(mig "$MURL" DRY_RUN=1 EXPECT_NONE=1 STATUS=1)"; check "$(grep -c '✓' <<<"$o")/$(grep -c 'No pending migrations' <<<"$o")/$(grep -c '^Held' <<<"$o")" "12/1/1" "migrate confirm: nothing runnable pending, 12 recorded, drafts listed as held"
check "$(psqlq -d mig -tA -c "select count(*) from ba_meta.applied_migrations where name = '0014a_permissions'")" 1 "migrate: the record stores the identifier 0014a_permissions"
o="$(mig "$MURL" APPROVED_DRAFTS=0015)"; check "$(grep -c '^→ applying' <<<"$o")" 0 "migrate: a partial name approves nothing"
o="$(mig "$MURL" APPROVED_DRAFTS=0015_documents_lifecycle)"
check "$(grep -oE 'applying [0-9a-z_]+' <<<"$o" | tr '\n' ' ')/$(grep -c 'Held.*: 0016_billing_hardening 0017_plan_features 0018_team 0019_crm 0020_workforce 0021_workforce_kiosk 0022_workforce_rules 0023_ledger 0024_payables 0025_receivables 0026_bank_reconciliation 0027_statements_budgets 0028_document_studio 0029_assistant 0030_intelligence_core 0031_intelligence_insights 0032_assistant_bank_summary 0033_workforce_hr 0034_payroll 0035_crm 0036_workforce_access_check 0037_studio_branches 0038_studio_finance 0039_catalog 0040_assistant_finance 0041_studio_advanced 0042_banking 0043_inventory 0044_pos 0045_platform_stabilization 0054_ai_spend_guard 0053_definer_helper_scope 0046_assistant_action_kinds 0047_assistant_writes 0048_scheduler 0049_assistant_operations 0050_scheduler_controls 0051_inventory_ledger 0052_mfa$' <<<"$o")" "applying 0015_documents_lifecycle /1" "migrate with APPROVED_DRAFTS=0015: applies 0015 only; 0016 still held"
o="$(mig "$MURL" APPROVED_DRAFTS=0016_billing_hardening,0017_plan_features,0018_team,0019_crm,0020_workforce,0021_workforce_kiosk,0022_workforce_rules,0023_ledger,0024_payables,0025_receivables,0026_bank_reconciliation,0027_statements_budgets,0028_document_studio,0029_assistant,0030_intelligence_core,0031_intelligence_insights,0032_assistant_bank_summary,0033_workforce_hr,0034_payroll,0035_crm,0036_workforce_access_check,0037_studio_branches,0038_studio_finance,0039_catalog,0040_assistant_finance,0041_studio_advanced,0042_banking,0043_inventory,0044_pos,0045_platform_stabilization)"; check "$(grep -oE 'applying [0-9a-z_]+' <<<"$o" | tr '\n' ' ')" "applying 0016_billing_hardening applying 0017_plan_features applying 0018_team applying 0019_crm applying 0020_workforce applying 0021_workforce_kiosk applying 0022_workforce_rules applying 0023_ledger applying 0024_payables applying 0025_receivables applying 0026_bank_reconciliation applying 0027_statements_budgets applying 0028_document_studio applying 0029_assistant applying 0030_intelligence_core applying 0031_intelligence_insights applying 0032_assistant_bank_summary applying 0033_workforce_hr applying 0034_payroll applying 0035_crm applying 0036_workforce_access_check applying 0037_studio_branches applying 0038_studio_finance applying 0039_catalog applying 0040_assistant_finance applying 0041_studio_advanced applying 0042_banking applying 0043_inventory applying 0044_pos applying 0045_platform_stabilization " "migrate with APPROVED_DRAFTS=0016…0019: applies them"
o="$(mig "$MURL" DRY_RUN=1 EXPECT_NONE=1 STATUS=1)"; check "$(grep -c '✓' <<<"$o")/$(grep -c 'No pending migrations' <<<"$o")/$(grep -c '^Held' <<<"$o")" "43/1/1" "migrate confirm: 43 recorded, nothing pending; only the promoted 0046–0053 held (not approved)"
# The migration committed but its record was lost (e.g. the connection dropped
# between the two steps): the next run re-applies it — idempotent — and every
# later one, INCLUDING the approved drafts (same content), with no new approval.
psqlq -d mig -c "delete from ba_meta.applied_migrations where name = '0014a_permissions'" >/dev/null
o="$(mig "$MURL" DRY_RUN=1)"; check "$(grep -c 'Pending: 0014a_permissions 0015_documents_lifecycle 0016_billing_hardening 0017_plan_features 0018_team 0019_crm 0020_workforce 0021_workforce_kiosk 0022_workforce_rules 0023_ledger 0024_payables 0025_receivables 0026_bank_reconciliation 0027_statements_budgets 0028_document_studio 0029_assistant 0030_intelligence_core 0031_intelligence_insights 0032_assistant_bank_summary 0033_workforce_hr 0034_payroll 0035_crm 0036_workforce_access_check 0037_studio_branches 0038_studio_finance 0039_catalog 0040_assistant_finance 0041_studio_advanced 0042_banking 0043_inventory 0044_pos 0045_platform_stabilization$' <<<"$o")/$(grep -c '^Held' <<<"$o")" "1/1" "lost record: 0014a shows as pending with 0015 … 0045 after it (already approved content: not held); 0046–0053 held (never approved)"
o="$(mig "$MURL")"; check "$(grep -c 'Staging database is up to date and verified' <<<"$o")" 1 "lost record: re-run re-applies 0014a, 0015 and 0016 idempotently and verifies"
check "$(psqlq -d mig -tA -c "select count(*) from ba_meta.applied_migrations")/$(psqlq -d mig -tA -c "select count(*) from public.role_permissions")" "43/153" "lost record: 43 recorded again; matrix 135 rows (admin still without billing.manage; + 9 accounting rows of 0023, + 13 payables rows of 0024, + 6 receivables rows of 0025, + 8 bank rows of 0026, + 3 budget rows of 0027, + 12 studio rows of 0028, + 5 assistant rows of 0029, + 5 payroll rows of 0034, + 12 CRM rows of 0035, + 5 catalog rows of 0039, + 8 inventory rows of 0043, + 10 POS rows of 0044)"
# T5: read-only SQL verification of 0014a (staging:check and the migrate confirmation).
fp_mig() { "${RUNAS[@]}" psql -X -q -tA -h "$WORK" -p "$PORT" -U postgres -d mig -f "$HERE/catalog_fingerprint.sql" -c "select count(*) from public.role_permissions" -c "select count(*) from ba_meta.applied_migrations"; }
fp_mig > "$WORK/v_before.txt"
o="$(mig "$MURL" DRY_RUN=1 EXPECT_NONE=1 STATUS=1 VERIFY_0014A=1)"; check "$(grep -c '^verify_0014a: OK$' <<<"$o")" 1 "verify_0014a: OK on the migrated database"
check "$(grep -c '^storage_policy: ba_company_[a-z_]* | [A-Z]* | authenticated | repository$' <<<"$o")/$(grep -c '^storage_policy: ba_finance_attachments_[a-z]* | [A-Z]* | authenticated | allowed: limited to bucket Finance-attachments$' <<<"$o")/$(grep -c '^storage_policy: ba_studio_assets_[a-z]* | [A-Z]* | authenticated | allowed: limited to bucket Studio-assets$' <<<"$o")/$(grep -c '^storage_policy: ba_hr_documents_[a-z]* | [A-Z]* | authenticated | allowed: limited to bucket HR-documents$' <<<"$o")/$(grep -c '^storage_policy: ba_banking_evidence_[a-z]* | [A-Z]* | authenticated | allowed: limited to bucket Banking-evidence$' <<<"$o")/$(grep -c '^storage_policy: ' <<<"$o")" "5/3/2/3/3/16" \
  "staging:check lists every storage.objects policy with its R3 verdict (5 repository policies + 3 of 0024 limited to Finance-attachments + 2 of 0028 limited to Studio-assets + 3 of 0033 limited to HR-documents + 3 of 0042 limited to Banking-evidence)"
fp_mig > "$WORK/v_after.txt"
check "$(diff -q "$WORK/v_before.txt" "$WORK/v_after.txt" >/dev/null && echo same || echo changed)" same "verify_0014a: catalog, matrix and record unchanged (read-only)"
check "$(PGOPTIONS="-c default_transaction_read_only=on" "${RUNAS[@]}" psql -X -q -h "$WORK" -p "$PORT" -U postgres -d mig -c "begin transaction read only" -c "create table public.v_probe(i int)" 2>&1 | grep -c 'read-only transaction')" 1 \
  "verify_0014a: its session refuses any write (read-only transaction)"
psqlq -d mig -c "delete from public.role_permissions where role = 'member' and permission_key = 'clients.view'" \
  -c "grant execute on function public.has_permission(uuid, text) to anon" \
  -c "alter policy ba_clients_select on public.clients using (public.is_company_member(company_id))" >/dev/null
o="$(mig "$MURL" DRY_RUN=1 VERIFY_0014A=1 || true)"
check "$(grep -c '0014a verification failed' <<<"$o")/$(grep -o 'member:clients.view missing\|has_permission(uuid,text) grants wrong\|public.clients:ba_clients_select' <<<"$o" | sort -u | wc -l)" "1/3" \
  "verify_0014a: detects a changed matrix, an anon grant and an old-style policy, and fails"
psqlq -d prodlike -c "create table public.companies(id int); insert into public.companies values (1)" >/dev/null
o="$(mig "postgresql://postgres.$MREF@/prodlike?host=$WORK&port=$PORT" DRY_RUN=1 || true)"; check "$(grep -c 'production?' <<<"$o")" 1 "migrate: unmarked database with data is refused"

echo "== Scenario 18: 0014a permission foundation (E3) — behaviour identical before and after"
P14=0014a_permissions
stg_db() { # $1 db → staging-like database built only from the repository, up to 0011
  psqlq -d postgres -c "create database $1" >/dev/null
  for f in "$HERE/00_supabase_shim.sql" "$MIG/0001_multitenant_core.sql" "$MIG/0002_business_tables.sql" \
           "$MIG/0003_company_profile.sql" "$MIG/0004_stripe_subscriptions.sql"; do psqlq -d "$1" -f "$f" >/dev/null; done
  for m in "${ALL_MIGS[@]}"; do psqlq -d "$1" -f "$MIG/$m.sql" >/dev/null; done
}
matrix() { psqlq -d "$1" -f "$HERE/72_permission_matrix.sql" > "$2"; }
fingerprint() { PGOPTIONS="-c default_transaction_read_only=on" "${RUNAS[@]}" psql -X -q -tA -h "$WORK" -p "$PORT" -U postgres -d "$1" -f "$HERE/catalog_fingerprint.sql" > "$2"; }
same_matrix() { # $1 file, $2 label — compared with the committed expected matrix
  if diff -u "$HERE/permission_matrix_expected.txt" "$1" > "$WORK/matrix.diff"; then check ok ok "$2"; else head -20 "$WORK/matrix.diff"; check different ok "$2"; fi
}
# Before 0014a (the contract) — and the probe really discriminates between roles.
stg_db e18a; matrix e18a "$WORK/m_before.txt"
[ -n "${MATRIX_WRITE:-}" ] && cp "$WORK/m_before.txt" "$HERE/permission_matrix_expected.txt"
same_matrix "$WORK/m_before.txt" "matrix before 0014a = permission_matrix_expected.txt ($(wc -l < "$WORK/m_before.txt") operations × actors)"
check "$(grep -cE '^(aa\|delete client A\|rows=1|ma\|delete client A\|rows=0|ma\|insert storage logo A\|error 42501|ob\|select clients A/B\|0/1|x\|select documents A/B\|0/0|anon\|select clients A/B\|error 42501)$' "$WORK/m_before.txt")" 6 \
  "matrix discriminates: admin deletes, member cannot, member no logo, other company/no company/anon see nothing"
# After 0014a, applied twice (idempotent).
stg_db e18b
psqlq -d e18b -f "$MIG/$P14.sql" >/dev/null && check ok ok "0014a applies on a staging-like database"
psqlq -d e18b -f "$MIG/$P14.sql" >/dev/null && check ok ok "0014a re-applies cleanly (idempotent)"
matrix e18b "$WORK/m_after.txt"
same_matrix "$WORK/m_after.txt" "matrix after 0014a (applied twice) is IDENTICAL to before"
# Existing memberships become active; nobody loses access.
stg_db e18c
psqlq -d e18c -c "insert into auth.users (id) values ('2a000000-0000-4000-8000-000000000001'), ('2a000000-0000-4000-8000-000000000002'), ('2a000000-0000-4000-8000-000000000003');
  insert into public.companies (id, name, created_by) values ('2c000000-0000-4000-8000-000000000001', 'Existente', '2a000000-0000-4000-8000-000000000001');
  insert into public.company_subscriptions (company_id, stripe_customer_id, stripe_subscription_id, plan, status) values ('2c000000-0000-4000-8000-000000000001', 'cus_e', 'sub_e', 'premium', 'active');
  insert into public.memberships (company_id, user_id, role) values ('2c000000-0000-4000-8000-000000000001', '2a000000-0000-4000-8000-000000000001', 'owner'),
    ('2c000000-0000-4000-8000-000000000001', '2a000000-0000-4000-8000-000000000002', 'admin'), ('2c000000-0000-4000-8000-000000000001', '2a000000-0000-4000-8000-000000000003', 'member');" >/dev/null
psqlq -d e18c -f "$MIG/$P14.sql" >/dev/null
check "$(count e18c "select count(*) || '/' || count(*) filter (where status = 'active') from public.memberships")" "3/3" "existing memberships: all 3 kept and active"
# Existing suites still pass with 0014a: RLS, signatures, billing, usage limits, FKs.
stg_db e18d; psqlq -d e18d -f "$MIG/$P14.sql" >/dev/null
run_suite e18d "$HERE/10_rls_business.test.sql" 'ALL RLS TESTS PASSED' "with 0014a: RLS suite"
run_suite e18d "$HERE/30_private_signatures.test.sql" 'ALL SIGNATURE TESTS PASSED' "with 0014a: signature suite"
run_suite e18d "$HERE/50_billing.test.sql" 'ALL BILLING TESTS PASSED' "with 0014a: billing suite"
run_suite e18d "$HERE/60_usage.test.sql" 'ALL USAGE TESTS PASSED' "with 0014a: usage limits suite"
run_suite e18d "$HERE/21_fk_after_0006.test.sql" 'ALL FK TESTS PASSED' "with 0014a: FK suite"
check "$(PGOPTIONS="-c default_transaction_read_only=on" "${RUNAS[@]}" psql -X -q -tA -F, -h "$WORK" -p "$PORT" -U postgres -d e18d -f "$HERE/../../inspect/verify_after_migrations.sql")" \
  "10,0,2,0,f,0,2,3,t,t,t," "with 0014a: verify_after_migrations unchanged (staging:migrate expectation still holds)"
stg_db e18e; psqlq -d e18e -f "$MIG/$P14.sql" >/dev/null
run_suite e18e "$HERE/73_permission_foundation.test.sql" 'ALL PERMISSION TESTS PASSED' "permission foundation suite"
# Production path (inspected database + 0005…0011): same behaviour too.
base p18; for m in "${ALL_MIGS[@]}"; do psqlq -d p18 -f "$MIG/$m.sql" >/dev/null; done
matrix p18 "$WORK/m_prod_before.txt"
# Known, pre-existing differences between environments (not caused by 0014a):
# production revoked DELETE on document_deletion_audit (6 actors) and anon's
# SELECT on it; staging did not (those statements match no row there).
# Everything else is the same.
prod_diff="$(diff "$HERE/permission_matrix_expected.txt" "$WORK/m_prod_before.txt" | grep '^>' || true)"
check "$(grep -c . <<<"$prod_diff")/$(grep -v -e '|delete deletion audit A|error 42501$' -e '^> anon|select document_deletion_audit A/B|error 42501$' <<<"$prod_diff" | grep -c . || true)" "7/0" \
  "production path before 0014a: same as staging except the deletion-audit grants revoked in production (DELETE ×6 actors, anon SELECT)"
base p18b; for m in "${ALL_MIGS[@]}"; do psqlq -d p18b -f "$MIG/$m.sql" >/dev/null; done
psqlq -d p18b -f "$MIG/$P14.sql" >/dev/null && check ok ok "production path: 0014a applies on the inspected database"
check "$(PGOPTIONS="-c default_transaction_read_only=on" "${RUNAS[@]}" psql -X -q -tA -h "$WORK" -p "$PORT" -U postgres -d p18b -c "begin transaction read only" -f "$HERE/../../inspect/verify_0014a.sql" -c "rollback")" OK \
  "production path: verify_0014a.sql answers OK (read-only)"
matrix p18b "$WORK/m_prod_after.txt"
if diff -u "$WORK/m_prod_before.txt" "$WORK/m_prod_after.txt" > "$WORK/prod.diff"; then check ok ok "production path: matrix after 0014a is IDENTICAL to before"
else head -20 "$WORK/prod.diff"; check different ok "production path: matrix after 0014a is IDENTICAL to before"; fi
# Rollback restores the schema exactly; refused once a membership is suspended.
stg_db e18r; fingerprint e18r "$WORK/fp_before.txt"
psqlq -d e18r -f "$MIG/$P14.sql" >/dev/null
fingerprint e18r "$WORK/fp_mid.txt"
check "$(diff "$WORK/fp_before.txt" "$WORK/fp_mid.txt" >/dev/null && echo same || echo changed)" changed "fingerprint detects the 0014a changes"
psqlq -d e18r -f "$HERE/../../rollback/0014a_rollback.sql" >/dev/null && check ok ok "0014a rollback runs"
fingerprint e18r "$WORK/fp_after.txt"
if diff -u "$WORK/fp_before.txt" "$WORK/fp_after.txt" > "$WORK/fp.diff"; then check ok ok "after rollback the catalog is identical to before 0014a"; else head -20 "$WORK/fp.diff"; check different ok "rollback restores the catalog"; fi
matrix e18r "$WORK/m_rb.txt"; same_matrix "$WORK/m_rb.txt" "after rollback the matrix is still the expected one"
# Rollback after applying 0014a TWICE: the second run converges to the same
# catalog as the first, and the rollback still restores the initial one.
stg_db e18t; fingerprint e18t "$WORK/fp2_initial.txt"
psqlq -d e18t -f "$MIG/$P14.sql" >/dev/null && check ok ok "double apply: first 0014a run"
fingerprint e18t "$WORK/fp2_first.txt"
psqlq -d e18t -f "$MIG/$P14.sql" >/dev/null && check ok ok "double apply: second 0014a run"
fingerprint e18t "$WORK/fp2_second.txt"
if diff -u "$WORK/fp2_first.txt" "$WORK/fp2_second.txt" > "$WORK/fp2_12.diff"; then check ok ok "double apply: catalog after the 2nd run IDENTICAL to after the 1st"
else head -20 "$WORK/fp2_12.diff"; check different ok "double apply: catalog after the 2nd run IDENTICAL to after the 1st"; fi
check "$(count e18t "select (select count(*) from public.permissions) || '/' || (select count(*) from public.role_permissions)")" "18/49" \
  "double apply: catalog still 18 permissions and 49 matrix rows"
psqlq -d e18t -f "$HERE/../../rollback/0014a_rollback.sql" >/dev/null && check ok ok "double apply: 0014a rollback runs"
fingerprint e18t "$WORK/fp2_final.txt"
if diff -u "$WORK/fp2_initial.txt" "$WORK/fp2_final.txt" > "$WORK/fp2_rb.diff"; then check ok ok "double apply + rollback: catalog IDENTICAL to the initial one (policies, functions, grants, tables, columns)"
else head -20 "$WORK/fp2_rb.diff"; check different ok "double apply + rollback: catalog IDENTICAL to the initial one"; fi
check "$(grep -cE '^policy\|(public\.(companies|memberships|company_profiles|company_subscriptions|document_deletion_audit|clients|documents|payments)|storage\.objects\|ba_company_(assets|signatures)_)' "$WORK/fp2_final.txt")/$(grep -c 'has_permission' "$WORK/fp2_final.txt")" "24/0" \
  "double apply + rollback: the 24 tenant policies are back and none uses has_permission"
check "$(grep -cE '^function\|(is_company_member\(uuid\)|has_company_role\(uuid,text\[\]\))\|' "$WORK/fp2_final.txt")/$(grep -cE '^(function\|has_permission\(|table\|(permissions|role_permissions)\||column\|memberships\.status\||constraint\|memberships\|memberships_status_check)' "$WORK/fp2_final.txt")" "2/0" \
  "double apply + rollback: original helpers present; has_permission, catalog tables, status column and constraint gone"
matrix e18t "$WORK/m_rb2.txt"; same_matrix "$WORK/m_rb2.txt" "double apply + rollback: behaviour matrix is the expected one"
if [ -n "${FP_OUT:-}" ]; then mkdir -p "$FP_OUT"; cp "$WORK"/fp2_*.txt "$FP_OUT"/; fi
stg_db e18s; psqlq -d e18s -f "$MIG/$P14.sql" >/dev/null
psqlq -d e18s -c "insert into auth.users (id) values ('3a000000-0000-4000-8000-000000000001');
  insert into public.companies (id, name, created_by) values ('3c000000-0000-4000-8000-000000000001', 'Suspendida', '3a000000-0000-4000-8000-000000000001');
  insert into public.memberships (company_id, user_id, role, status) values ('3c000000-0000-4000-8000-000000000001', '3a000000-0000-4000-8000-000000000001', 'owner', 'suspended');" >/dev/null
if psqlq -d e18s -f "$HERE/../../rollback/0014a_rollback.sql" >"$WORK/e18s.out" 2>&1; then check ran refused "rollback with a suspended membership"; else
  grep -q "suspended memberships exist" "$WORK/e18s.out" && check refused refused "rollback refuses while a membership is suspended (nothing changed)"; fi
check "$(count e18s "select count(*) from public.permissions")" 18 "refused rollback left 0014a in place"
# Atomicity: a failure anywhere leaves NOTHING applied.
stg_db e18f; fingerprint e18f "$WORK/fp_f0.txt"
psqlq -d e18f -c "create policy clients_extra on public.clients for select to authenticated using (true)" >/dev/null
fingerprint e18f "$WORK/fp_f1.txt"
if psqlq -d e18f -f "$MIG/$P14.sql" >"$WORK/e18f.out" 2>&1; then check applied aborted "unknown policy guard"; else
  grep -q "public.clients:clients_extra" "$WORK/e18f.out" && check aborted aborted "0014a aborts on a policy it does not know and names it"; fi
fingerprint e18f "$WORK/fp_f2.txt"
check "$(diff -q "$WORK/fp_f1.txt" "$WORK/fp_f2.txt" >/dev/null && echo same || echo changed)" same "guard abort: nothing changed"
stg_db e18l; fingerprint e18l "$WORK/fp_l1.txt"
# Lock payments: 0014a has already rewritten companies, memberships, profiles,
# clients and documents when it reaches payments, then times out → all undone.
"${RUNAS[@]}" psql -X -q -h "$WORK" -p "$PORT" -U postgres -d e18l \
  -c "begin; lock table public.payments in access exclusive mode; select pg_sleep(15); commit;" >/dev/null 2>&1 &
holder=$!
sleep 1
if psqlq -d e18l -f "$MIG/$P14.sql" >"$WORK/e18l.out" 2>&1; then check applied aborted "mid-migration lock timeout"; else
  grep -q "lock timeout" "$WORK/e18l.out" && check aborted aborted "0014a fails mid-way on a lock timeout"; fi
kill $holder 2>/dev/null || true; wait $holder 2>/dev/null || true
fingerprint e18l "$WORK/fp_l2.txt"
check "$(diff -q "$WORK/fp_l1.txt" "$WORK/fp_l2.txt" >/dev/null && echo same || echo changed)" same "mid-migration failure: nothing changed (no partial policies, no status column)"

echo "== Scenario 19: demo company data (staging:demo) fits the real schema; removal leaves nothing"
stg_db e19; psqlq -d e19 -f "$MIG/$P14.sql" >/dev/null   # like staging today: 0001–0011 + 0014a
psqlq -d e19 -c "insert into auth.users (id, email) values ('e1900000-0000-4000-8000-000000000001', 'other@local.test');
  insert into public.companies (id, name, created_by) values ('e1900000-0000-4000-8000-0000000000c1', 'Otra empresa', 'e1900000-0000-4000-8000-000000000001');
  insert into public.memberships (company_id, user_id, role) values ('e1900000-0000-4000-8000-0000000000c1', 'e1900000-0000-4000-8000-000000000001', 'owner');" >/dev/null
node "$HERE/demo_seed_sql.mjs" > "$WORK/demo_seed.sql"
counts="$(tail -1 "$WORK/demo_seed.sql" | sed 's/^-- counts: //')"
psqlq -d e19 -f "$WORK/demo_seed.sql" >/dev/null && check ok ok "demo seed inserts into the real schema (constraints, triggers, FKs)"
check "$(count e19 "select (select count(*) from public.clients where company_id = 'd2000000-0000-4000-8000-000000000001') || ' ' || (select count(*) from public.documents where company_id = 'd2000000-0000-4000-8000-000000000001') || ' ' || (select count(*) from public.payments where company_id = 'd2000000-0000-4000-8000-000000000001')")" "$counts" \
  "demo seed: every generated client, document and payment stored ($counts)"
check "$(count e19 "select count(*) from public.clients where company_id = 'd2000000-0000-4000-8000-000000000001' and name not like 'Demo · %'")/$(count e19 "select count(*) from public.documents where company_id = 'd2000000-0000-4000-8000-000000000001' and (document_number not like 'DEMO-%' or metadata->>'source' <> 'businessai-demo-qa')")" "0/0" \
  "demo seed: every row is identified as demo"
cat > "$WORK/demo_rls.sql" <<'SQL'
begin;
select set_config('request.jwt.claims', '{"sub":"d1000000-0000-4000-8000-000000000002","role":"authenticated"}', true) \gset ignored_
set local role authenticated;
select (select count(*) from public.documents) || '/' || (select count(*) from public.companies) || '/' ||
       public.has_permission('d2000000-0000-4000-8000-000000000001', 'payments.view');
rollback;
SQL
check "$("${RUNAS[@]}" psql -X -q -tA -v ON_ERROR_STOP=1 -h "$WORK" -p "$PORT" -U postgres -d e19 -f - < "$WORK/demo_rls.sql" 2>&1 | grep -E '^[0-9]+/[0-9]+/(true|false)$')" "$(echo "$counts" | cut -d' ' -f2)/1/true" \
  "demo seed: the tester (admin) sees exactly the demo company and its documents through RLS"
# Removal: the same order as demo-company.mjs "remove".
for t in payments document_deletion_audit documents clients company_profiles company_subscriptions memberships; do
  psqlq -d e19 -c "delete from public.$t where company_id = 'd2000000-0000-4000-8000-000000000001'" >/dev/null
done
psqlq -d e19 -c "delete from public.companies where id = 'd2000000-0000-4000-8000-000000000001' and name = 'BusinessAI Demo (QA)'" \
  -c "delete from auth.users where id = 'd1000000-0000-4000-8000-000000000001'" >/dev/null && check ok ok "demo removal runs in the script's order"
check "$(count e19 "select (select count(*) from public.companies where name = 'BusinessAI Demo (QA)') + (select count(*) from public.clients where name like 'Demo · %') + (select count(*) from public.documents where document_number like 'DEMO-%') + (select count(*) from public.payments where reference like 'DEMO-%')")/$(count e19 "select count(*) from public.companies where id = 'e1900000-0000-4000-8000-0000000000c1'")" "0/1" \
  "demo removal leaves no demo row and does not touch other companies"

echo "== Scenario 20: R3 — 0014a stops on storage.objects policies that could reach the company buckets"
STOR="$HERE/../../inspect/inspect_storage_policies.sql"
VER="$HERE/../../inspect/verify_0014a.sql"
ro() { PGOPTIONS="-c default_transaction_read_only=on" "${RUNAS[@]}" psql -X -q -tA -v ON_ERROR_STOP=1 -h "$WORK" -p "$PORT" -U postgres -d "$1" \
  -c "begin transaction read only" -f "$2" -c "rollback"; }
r3_stop() { # $1 db, $2 policy, $3 create statement, $4 expected verdict, $5 label
  stg_db "$1"; psqlq -d "$1" -c "$3" >/dev/null
  check "$(ro "$1" "$STOR" | grep -c "^$2|.*|$4")" 1 "$5: the read-only inspection marks it '$4'"
  fingerprint "$1" "$WORK/$1_a.txt"
  if psqlq -d "$1" -f "$MIG/$P14.sql" >"$WORK/$1.out" 2>&1; then check applied stopped "$5: 0014a stops"; else
    grep -q 'storage.objects policies that could reach the company buckets were found; nothing was changed' "$WORK/$1.out" \
      && grep -qF "$2 [" "$WORK/$1.out" && check stopped stopped "$5: 0014a stops and names $2"; fi
  fingerprint "$1" "$WORK/$1_b.txt"
  check "$(diff -q "$WORK/$1_a.txt" "$WORK/$1_b.txt" >/dev/null && echo same || echo changed)/$(count "$1" "select count(*) from pg_policies where schemaname = 'storage' and policyname = '$2'")" "same/1" \
    "$5: nothing changed and the policy was NOT dropped"
}
r3_stop r3a sig_read_all "create policy sig_read_all on storage.objects for select to authenticated using (bucket_id = 'Company-signatures')" \
  'block: mentions Company-assets or Company-signatures' "another policy on Company-signatures"
r3_stop r3b assets_lower "create policy assets_lower on storage.objects for select to authenticated using (lower(bucket_id) = 'company-assets')" \
  'block: mentions Company-assets or Company-signatures' "a policy on Company-assets written in another case"
r3_stop r3c read_everything "create policy read_everything on storage.objects for select to authenticated using (true)" \
  'block: not limited by bucket' "using (true) for authenticated (every bucket)"
r3_stop r3d upload_anything "create policy upload_anything on storage.objects for insert to authenticated with check (auth.uid() is not null)" \
  'block: not limited by bucket' "an INSERT policy that does not filter by bucket"
r3_stop r3e avatars_or_all "create policy avatars_or_all on storage.objects for select to anon using (bucket_id = 'avatars' or true)" \
  'block: not limited by bucket' "a bucket filter defeated by OR"
r3_stop r3f not_x "create policy not_x on storage.objects for select to authenticated using (bucket_id <> 'avatars')" \
  'block: not limited by bucket' "bucket_id <> 'avatars' (every other bucket)"
r3_stop r3g insert_no_check "create policy insert_no_check on storage.objects for insert to authenticated" \
  'block: no condition' "an INSERT policy with no condition"
r3_stop r3h avatars_move "create policy avatars_move on storage.objects for update to authenticated using (bucket_id = 'avatars') with check (true)" \
  'block: not limited by bucket' "an UPDATE that may move a file into any bucket (with check true)"
r3_stop r3i restrictive_all "create policy restrictive_all on storage.objects as restrictive for select to authenticated using (owner is not null)" \
  'block: not limited by bucket' "a RESTRICTIVE policy on every bucket (would change company-bucket behaviour)"
# Policies limited to other buckets: 0014a applies, keeps them unchanged and lists them.
stg_db r3ok
psqlq -d r3ok -c "create policy avatars_read on storage.objects for select to authenticated using (bucket_id = 'avatars' and name like 'public/%')" \
  -c "create policy media_upload on storage.objects for insert to authenticated with check (bucket_id in ('media', 'docs') and owner = auth.uid())" \
  -c "create policy avatars_mine on storage.objects for update to authenticated using (owner = auth.uid() and bucket_id = 'avatars')" >/dev/null
before_q="$(count r3ok "select string_agg(policyname || coalesce(qual, '') || coalesce(with_check, ''), '|' order by policyname) from pg_policies where schemaname = 'storage' and policyname in ('avatars_read', 'media_upload', 'avatars_mine')")"
check "$(ro r3ok "$STOR" | grep -c '|allowed: limited to bucket ')" 3 "other buckets: the inspection marks the 3 policies 'allowed'"
if PGOPTIONS="-c client_min_messages=warning" "${RUNAS[@]}" psql -X -q -v ON_ERROR_STOP=1 -h "$WORK" -p "$PORT" -U postgres -d r3ok -f "$MIG/$P14.sql" >"$WORK/r3ok.out" 2>&1; then
  check ok ok "other buckets: 0014a applies"; else head -5 "$WORK/r3ok.out"; check failed ok "other buckets: 0014a applies"; fi
check "$(grep -c 'storage.objects policies of other buckets kept unchanged: avatars_mine (allowed: limited to bucket avatars), avatars_read (allowed: limited to bucket avatars), media_upload (allowed: limited to bucket docs, media)' "$WORK/r3ok.out")" 1 \
  "other buckets: 0014a lists them in a warning"
check "$(count r3ok "select string_agg(policyname || coalesce(qual, '') || coalesce(with_check, ''), '|' order by policyname) from pg_policies where schemaname = 'storage' and policyname in ('avatars_read', 'media_upload', 'avatars_mine')")" "$before_q" \
  "other buckets: the 3 policies are unchanged"
check "$(ro r3ok "$VER")" OK "other buckets: verify_0014a answers OK"
matrix r3ok "$WORK/m_r3ok.txt"; same_matrix "$WORK/m_r3ok.txt" "other buckets: behaviour matrix identical to before 0014a"
o="$(ro r3ok "$STOR")"; check "$(grep -c '|repository|' <<<"$o")/$(grep -c '|allowed: ' <<<"$o")/$(grep -c '|block: ' <<<"$o")" "5/3/0" \
  "inspection after 0014a: 5 repository, 3 allowed, 0 blocked"
# Detected AFTER 0014a (e.g. a policy added later in the Dashboard): verify_0014a fails, read-only.
psqlq -d r3ok -c "create policy late_all on storage.objects for select to authenticated using (true)" \
  -c "create policy late_sig on storage.objects for delete to authenticated using (bucket_id = 'Company-signatures')" \
  -c "create policy clients_late on public.clients for select to authenticated using (true)" >/dev/null
fingerprint r3ok "$WORK/r3v_a.txt"
v="$(ro r3ok "$VER")"
check "$(grep -o 'storage.objects policy late_all \[PERMISSIVE SELECT to authenticated\] block: not limited by bucket\|storage.objects policy late_sig \[PERMISSIVE DELETE to authenticated\] block: mentions Company-assets or Company-signatures\|tenant table: public.clients:clients_late' <<<"$v" | sort -u | wc -l)" 3 \
  "verify_0014a detects later storage policies (every bucket / Company-signatures) and an unknown tenant policy"
fingerprint r3ok "$WORK/r3v_b.txt"
check "$(diff -q "$WORK/r3v_a.txt" "$WORK/r3v_b.txt" >/dev/null && echo same || echo changed)" same "verify_0014a and the inspection changed nothing (read-only)"
# Re-applying 0014a now stops (the late policies) — still nothing dropped.
if psqlq -d r3ok -f "$MIG/$P14.sql" >"$WORK/r3re.out" 2>&1; then check applied stopped "re-apply with late policies"; else
  grep -q 'public.clients:clients_late' "$WORK/r3re.out" && check stopped stopped "re-apply with an unknown policy stops (tenant guard first)"; fi
psqlq -d r3ok -c "drop policy clients_late on public.clients" >/dev/null
if psqlq -d r3ok -f "$MIG/$P14.sql" >"$WORK/r3re2.out" 2>&1; then check applied stopped "re-apply with late storage policies"; else
  grep -qF 'late_all [' "$WORK/r3re2.out" && grep -qF 'late_sig [' "$WORK/r3re2.out" && check stopped stopped "re-apply with late storage policies stops and names both"; fi
check "$(count r3ok "select count(*) from pg_policies where schemaname = 'storage' and policyname in ('late_all', 'late_sig')")" 2 "re-apply: the late policies were not dropped"
# Production path: the inspected database (before any migration) and after 0005…0011.
base r3p0
o="$(ro r3p0 "$STOR")"; check "$(grep -c '|block: ' <<<"$o")/$(grep -c '|allowed: \||repository|' <<<"$o")" "11/0" \
  "production shape BEFORE 0007: the inspection blocks all 11 old storage policies (0007 removes them)"
base r3p1; for m in "${ALL_MIGS[@]}"; do psqlq -d r3p1 -f "$MIG/$m.sql" >/dev/null; done
check "$(ro r3p1 "$STOR" | grep -c '|block: ')/$(ro r3p1 "$STOR" | grep -c '|repository|')" "0/5" "production path after 0005…0011: 0 blocked, 5 repository policies"
psqlq -d r3p1 -f "$MIG/$P14.sql" >/dev/null && check ok ok "production path: 0014a (with the R3 guard) applies"

echo "== Scenario 21: read-only Production inspections — 0007 preview, real migration state, 0010/0011 impact"
P7="$HERE/../../inspect/inspect_0007_preview.sql"; MS="$HERE/../../inspect/inspect_migration_state.sql"; IMP="$HERE/../../inspect/inspect_0010_impact.sql"
st() { ro "$1" "$MS" | cut -d'|' -f1,2 | tr '\n' ';'; }
# Inspected production shape: nothing of 0005…0014a applied; 0007 would drop exactly the 11 policies.
base i0; fingerprint i0 "$WORK/i0_a.txt"
o="$(ro i0 "$P7")"
check "$(grep -c '^summary|totals|.*dropped=11, guard_failures=0, kept_non_ba=0, ba=0, stop=0 ' <<<"$o")" 1 "0007 preview on the inspected shape: dropped=11, guard_failures=0, stop=0"
check "$(grep -c '^policy|.*|t|t|dropped by 0007$' <<<"$o")/$(grep -c '^bucket|Company-assets|.*ok: the real logo bucket' <<<"$o")" "11/1" "0007 preview: each of the 11 policies 'dropped by 0007'; Company-assets found"
check "$(st i0)" "0001–0004 base schema|applied;0005_security_baseline|not applied;0006_payments_document_fk|not applied;0007_storage_company_assets|not applied;0008_definer_function_grants|not applied;0009_private_signatures|not applied;0010_billing|not applied;0011_usage_limits|not applied;0014a_permissions|not applied;0015_documents_lifecycle|not applied;0016_billing_hardening|not applied;0017_plan_features|not applied;0018_team|not applied;0019_crm|not applied;0020_workforce|not applied;0021_workforce_kiosk|not applied;0022_workforce_rules|not applied;0023_ledger|not applied;0024_payables|not applied;0025_receivables|not applied;0026_bank_reconciliation|not applied;0027_statements_budgets|not applied;0028_document_studio|not applied;0029_assistant|not applied;0030_intelligence_core|not applied;0031_intelligence_insights|not applied;0032_assistant_bank_summary|not applied;0033_workforce_hr|not applied;0034_payroll|not applied;0035_crm|not applied;0036_workforce_access_check|not applied;0037_studio_branches|not applied;0038_studio_finance|not applied;0039_catalog|not applied;0040_assistant_finance|not applied;0041_studio_advanced|not applied;0042_banking|not applied;0043_inventory|not applied;0044_pos|not applied;0045_platform_stabilization|not applied;staging bookkeeping (ba_meta)|absent;0046_assistant_action_kinds|not applied;0047_assistant_writes|not applied;0048_scheduler|not applied;0049_assistant_operations|not applied;0050_scheduler_controls|not applied;0051_inventory_ledger|not applied;0052_mfa|not applied;0053_definer_helper_scope|not applied;" \
  "migration state on the inspected shape: base applied, 0005…0053 not applied, no ba_meta"
o="$(ro i0 "$IMP")"; check "$(cut -d'|' -f1-5 <<<"$o")" "0|0|0|0|0" "0010 impact query runs on the inspected shape (no companies in the fixture)"
fingerprint i0 "$WORK/i0_b.txt"
check "$(diff -q "$WORK/i0_a.txt" "$WORK/i0_b.txt" >/dev/null && echo same || echo changed)" same "the three inspections changed nothing (read-only transaction)"
# The 0007 preview's drop condition is 0007's: apply 0007 and compare.
base i0d; dropped="$(ro i0d "$P7" | grep -c '^policy|.*dropped by 0007$')"
psqlq -d i0d -f "$MIG/0007_storage_company_assets.sql" >/dev/null
check "$dropped/$(count i0d "select count(*) from pg_policies where schemaname = 'storage' and policyname not like 'ba\_%'")/$(count i0d "select count(*) from pg_policies where schemaname = 'storage' and policyname like 'ba\_company\_assets\_%'")" "11/0/2" \
  "preview = reality: the 11 previewed policies are exactly the ones 0007 dropped; 2 ba_ created"
# STOP cases the preview must show.
base i0s; psqlq -d i0s -c "insert into storage.buckets (id, name, public) values ('company-assets', 'company-assets', false)" \
  -c "create policy everything on storage.objects for select to authenticated using (true)" >/dev/null
o="$(ro i0s "$P7")"
check "$(grep -c '^bucket|company-assets|.*STOP: same name as Company-assets in another case' <<<"$o")/$(grep -c '^policy|everything|SELECT|.*STOP: no bucket_id, 0007 aborts' <<<"$o")/$(grep -c 'stop=2 ' <<<"$o")" "1/1/1" \
  "0007 preview: STOP on a 'company-assets' bucket and on a policy without bucket_id"
# Full production path (0005…0011 + 0014a + 0015 + 0016): everything applied.
base i1; for m in "${ALL_MIGS[@]}" "$P14" 0015_documents_lifecycle 0016_billing_hardening 0017_plan_features 0018_team 0019_crm 0020_workforce 0021_workforce_kiosk 0022_workforce_rules 0023_ledger 0024_payables 0025_receivables 0026_bank_reconciliation 0027_statements_budgets 0028_document_studio 0029_assistant 0030_intelligence_core 0031_intelligence_insights 0032_assistant_bank_summary 0033_workforce_hr 0034_payroll 0035_crm 0036_workforce_access_check 0037_studio_branches 0038_studio_finance 0039_catalog 0040_assistant_finance 0041_studio_advanced 0042_banking 0043_inventory 0044_pos 0045_platform_stabilization; do psqlq -d i1 -f "$MIG/$m.sql" >/dev/null; done
check "$(st i1)" "0001–0004 base schema|applied;0005_security_baseline|applied;0006_payments_document_fk|applied;0007_storage_company_assets|applied;0008_definer_function_grants|applied;0009_private_signatures|applied;0010_billing|applied;0011_usage_limits|applied;0014a_permissions|applied;0015_documents_lifecycle|applied;0016_billing_hardening|applied;0017_plan_features|applied;0018_team|applied;0019_crm|applied;0020_workforce|applied;0021_workforce_kiosk|applied;0022_workforce_rules|applied;0023_ledger|applied;0024_payables|applied;0025_receivables|applied;0026_bank_reconciliation|applied;0027_statements_budgets|applied;0028_document_studio|applied;0029_assistant|applied;0030_intelligence_core|applied;0031_intelligence_insights|applied;0032_assistant_bank_summary|applied;0033_workforce_hr|applied;0034_payroll|applied;0035_crm|applied;0036_workforce_access_check|applied;0037_studio_branches|applied;0038_studio_finance|applied;0039_catalog|applied;0040_assistant_finance|applied;0041_studio_advanced|applied;0042_banking|applied;0043_inventory|applied;0044_pos|applied;0045_platform_stabilization|applied;staging bookkeeping (ba_meta)|absent;0046_assistant_action_kinds|not applied;0047_assistant_writes|not applied;0048_scheduler|not applied;0049_assistant_operations|not applied;0050_scheduler_controls|not applied;0051_inventory_ledger|not applied;0052_mfa|not applied;0053_definer_helper_scope|not applied;" \
  "migration state after the full production path (0005 … 0045): every one 'applied'; phase 3 (0046 … 0053) 'not applied'"
check "$(ro i1 "$P7" | grep -c 'dropped=0, guard_failures=0, kept_non_ba=0, ba=16, stop=0 ')" 1 "0007 preview after everything: nothing left to drop, 16 ba_ policies (5 company buckets + 3 Finance-attachments of 0024 + 2 Studio-assets of 0028 + 3 HR-documents of 0033 + 3 Banking-evidence of 0042)"
# Partial states are reported, not guessed.
base i2; psqlq -d i2 -f "$MIG/0010_billing.sql" >/dev/null
check "$(ro i2 "$MS" | grep -c '^0010_billing|applied|')/$(ro i2 "$MS" | grep -c '^0011_usage_limits|not applied|')" "1/1" "migration state: 0010 alone → 0010 applied, 0011 not applied"
psqlq -d i2 -c "drop trigger ba_enforce_billing_documents on public.documents" >/dev/null
check "$(ro i2 "$MS" | grep -c '^0010_billing|PARTIAL — review|.*triggers=2/3')" 1 "migration state: a missing 0010 trigger shows PARTIAL — review"
# 0010/0011 impact on existing companies (counts only).
base i3
psqlq -d i3 -c "insert into auth.users (id) select ('4a000000-0000-4000-8000-00000000000' || g)::uuid from generate_series(1, 6) g;
  insert into public.companies (id, name, created_by) values
    ('4c000000-0000-4000-8000-000000000001', 'Sin suscripción', '4a000000-0000-4000-8000-000000000001'),
    ('4c000000-0000-4000-8000-000000000002', 'Pro activa', '4a000000-0000-4000-8000-000000000002'),
    ('4c000000-0000-4000-8000-000000000003', 'Cancelada', '4a000000-0000-4000-8000-000000000003');
  insert into public.memberships (company_id, user_id, role) values
    ('4c000000-0000-4000-8000-000000000001', '4a000000-0000-4000-8000-000000000001', 'owner'),
    ('4c000000-0000-4000-8000-000000000002', '4a000000-0000-4000-8000-000000000002', 'owner'),
    ('4c000000-0000-4000-8000-000000000002', '4a000000-0000-4000-8000-000000000004', 'admin'),
    ('4c000000-0000-4000-8000-000000000002', '4a000000-0000-4000-8000-000000000005', 'member'),
    ('4c000000-0000-4000-8000-000000000002', '4a000000-0000-4000-8000-000000000006', 'member'),
    ('4c000000-0000-4000-8000-000000000003', '4a000000-0000-4000-8000-000000000003', 'owner');
  insert into public.company_subscriptions (company_id, stripe_customer_id, stripe_subscription_id, plan, status) values
    ('4c000000-0000-4000-8000-000000000002', 'cus_i3b', 'sub_i3b', 'pro', 'active'),
    ('4c000000-0000-4000-8000-000000000003', 'cus_i3c', 'sub_i3c', 'basic', 'canceled');" >/dev/null
check "$(ro i3 "$IMP")" "3|1|2|1|1|active:1, canceled:1, no row:1|basic:1, no row:1, pro:1|0|0|0|1|1" \
  "0010 impact: 3 companies, 1 can create, 2 blocked (1 without Stripe subscription, 1 canceled); 1 over the Pro member limit"

echo "== Scenario 22: 0015 document lifecycle — numbering, statuses, no deletion of issued documents, payments, receipts, owner billing"
P15=0015_documents_lifecycle
stg_db l22a; psqlq -d l22a -f "$MIG/$P14.sql" >/dev/null; fingerprint l22a "$WORK/fp15_before.txt"
stg_db l22m0; psqlq -d l22m0 -f "$MIG/$P14.sql" >/dev/null; matrix l22m0 "$WORK/m15_before.txt"
psqlq -d l22a -f "$MIG/$P15.sql" >/dev/null && check ok ok "0015 applies after 0014a"
psqlq -d l22a -f "$MIG/$P15.sql" >/dev/null && check ok ok "0015 re-applies cleanly (idempotent)"
check "$(ro l22a "$VER")" OK "verify_0014a answers OK after 0015 (owner-only billing, documents.void)"
stg_db l22m1; psqlq -d l22m1 -f "$MIG/$P14.sql" >/dev/null; psqlq -d l22m1 -f "$MIG/$P15.sql" >/dev/null; matrix l22m1 "$WORK/m15_after.txt"
diff "$WORK/m15_before.txt" "$WORK/m15_after.txt" | grep '^[<>]' | sed 's/^/    matrix change: /' || true
check "$(diff "$WORK/m15_before.txt" "$WORK/m15_after.txt" | grep '^[<>]' | grep -vc '^[<>] \(oa\|aa\|ma\)|insert payment A' || true)" 0 \
  "behaviour matrix after 0015: the only change is that company A members cannot pay its DRAFT invoice; outsiders get the same errors as before"
stg_db l22b; psqlq -d l22b -f "$MIG/$P14.sql" >/dev/null; psqlq -d l22b -f "$MIG/$P15.sql" >/dev/null
run_suite l22b "$HERE/74_documents_lifecycle.test.sql" 'ALL LIFECYCLE TESTS PASSED' "lifecycle suite"
run_suite l22b "$HERE/10_rls_business.test.sql" 'ALL RLS TESTS PASSED' "with 0015: RLS suite"
run_suite l22b "$HERE/30_private_signatures.test.sql" 'ALL SIGNATURE TESTS PASSED' "with 0015: signature suite"
run_suite l22b "$HERE/50_billing.test.sql" 'ALL BILLING TESTS PASSED' "with 0015: billing suite"
run_suite l22b "$HERE/60_usage.test.sql" 'ALL USAGE TESTS PASSED' "with 0015: usage limits suite"
# Rollback: back to the exact 0014a catalog.
psqlq -d l22a -f "$HERE/../../rollback/0015_rollback.sql" >/dev/null && check ok ok "0015 rollback runs"
fingerprint l22a "$WORK/fp15_after.txt"
if diff -u "$WORK/fp15_before.txt" "$WORK/fp15_after.txt" > "$WORK/fp15.diff"; then check ok ok "after the 0015 rollback the catalog is identical to 0014a"
else head -20 "$WORK/fp15.diff"; check different ok "after the 0015 rollback the catalog is identical to 0014a"; fi
check "$(ro l22a "$VER")" OK "verify_0014a answers OK after the 0015 rollback"
# Production path: inspected database + 0005…0011 + 0014a + 0015.
base p22; for m in "${ALL_MIGS[@]}" "$P14" "$P15"; do psqlq -d p22 -f "$MIG/$m.sql" >/dev/null; done
check "$(ro p22 "$VER")/$(ro p22 "$STOR" | grep -c '|block: ')" "OK/0" "production path: 0015 applies; verify_0014a OK; no blocked storage policy"
# Concurrent payments (I4) and repeated submissions (I5): two real sessions.
source "$HERE/75_payment_race.sh"
stg_db l22r; psqlq -d l22r -f "$MIG/$P14.sql" >/dev/null; psqlq -d l22r -f "$MIG/$P15.sql" >/dev/null
check "$(race l22r 'read committed' 60 60)" "1|60|sent|PAYMENT_EXCEEDS_BALANCE," "I4 READ COMMITTED: two payments of 60 on 100 → one accepted, the other PAYMENT_EXCEEDS_BALANCE"
check "$(race l22r 'repeatable read' 60 60)" "1|60|sent|could not serialize access due to concurrent update," "I4 REPEATABLE READ: one accepted, the other fails with a serialization error (no overpayment)"
check "$(race l22r 'serializable' 60 60)" "1|60|sent|could not serialize access due to concurrent update," "I4 SERIALIZABLE: one accepted, the other fails (no overpayment)"
check "$(race l22r 'repeatable read' 60 40)" "1|60|sent|could not serialize access due to concurrent update," "REPEATABLE READ 60 + 40: the late one must retry (never a stale balance)"
check "$(race l22r 'read committed' 60 40)" "2|100|paid|" "READ COMMITTED 60 + 40: both accepted and the invoice is paid"
check "$(race l22r 'read committed' 30 30 dup-key-0001 dup-key-0001)" "1|30|sent|payments_idempotency_uidx," "I5: the same form submitted twice at once stores one payment"
# Rollback with real data: documents, numbers, payments and history stay; a re-apply continues.
stg_db l22d; psqlq -d l22d -f "$MIG/$P14.sql" >/dev/null; psqlq -d l22d -f "$MIG/$P15.sql" >/dev/null; race l22d 'read committed' 60 40 >/dev/null
psqlq -d l22d -f "$HERE/../../rollback/0015_rollback.sql" >/dev/null 2>&1 && check ok ok "0015 rollback runs with documents, payments and history"
check "$(count l22d "select (select count(*) from public.payments)||'/'||(select status from public.documents where id='7d000000-0000-4000-8000-000000000001')||'/'||(to_regclass('public.document_events') is not null)||'/'||(select count(*) from public.document_events)")" "2/paid/true/2" \
  "after the rollback: payments, the paid status and the history (kept because not empty) are intact"
psqlq -d l22d -f "$MIG/$P15.sql" >/dev/null && check ok ok "0015 re-applies after the rollback (history table reused)"
check "$(count l22d "select count(*) from public.document_events")" 2 "the history survives rollback + re-apply"
# Refused rollback while a quote is accepted.
stg_db l22c; psqlq -d l22c -f "$MIG/$P14.sql" >/dev/null; psqlq -d l22c -f "$MIG/$P15.sql" >/dev/null
psqlq -d l22c -c "insert into auth.users (id) values ('6a000000-0000-4000-8000-000000000001');
  insert into public.companies (id, name, created_by) values ('6c000000-0000-4000-8000-000000000001', 'Aceptada', '6a000000-0000-4000-8000-000000000001');
  insert into public.documents (company_id, document_type, status) values ('6c000000-0000-4000-8000-000000000001', 'quote', 'accepted');" >/dev/null
if psqlq -d l22c -f "$HERE/../../rollback/0015_rollback.sql" >"$WORK/l22c.out" 2>&1; then check ran refused "0015 rollback with an accepted quote"; else
  grep -q "accepted/rejected quotes exist" "$WORK/l22c.out" && check refused refused "0015 rollback refuses while a quote is accepted (nothing changed)"; fi

echo "== Scenario 23: 0016 billing hardening — one trial per person, receipts outside the quota"
P16=0016_billing_hardening
stg_db l23a; fingerprint l23a "$WORK/fp16_before.txt"
psqlq -d l23a -f "$MIG/$P16.sql" >/dev/null && check ok ok "0016 applies on 0011 (without 0014a/0015)"
psqlq -d l23a -f "$MIG/$P16.sql" >/dev/null && check ok ok "0016 re-applies cleanly (idempotent)"
run_suite l23a "$HERE/76_billing_hardening.test.sql" 'ALL BILLING HARDENING TESTS PASSED' "0016 suite (without 0015)"
stg_db l23b; for m in "$P14" "$P15" "$P16"; do psqlq -d l23b -f "$MIG/$m.sql" >/dev/null; done
run_suite l23b "$HERE/76_billing_hardening.test.sql" 'ALL BILLING HARDENING TESTS PASSED' "0016 suite (with 0014a + 0015)"
stg_db l23c; for m in "$P14" "$P15" "$P16"; do psqlq -d l23c -f "$MIG/$m.sql" >/dev/null; done
run_suite l23c "$HERE/74_documents_lifecycle.test.sql" 'ALL LIFECYCLE TESTS PASSED' "with 0016: lifecycle suite"
run_suite l23c "$HERE/10_rls_business.test.sql" 'ALL RLS TESTS PASSED' "with 0016: RLS suite"
run_suite l23c "$HERE/50_billing.test.sql" 'ALL BILLING TESTS PASSED' "with 0016: billing suite"
run_suite l23c "$HERE/60_usage.test.sql" 'ALL USAGE TESTS PASSED' "with 0016: usage limits suite"
stg_db l23e; psqlq -d l23e -f "$MIG/$P16.sql" >/dev/null
psqlq -d l23e -f "$HERE/../../rollback/0016_rollback.sql" >/dev/null && check ok ok "0016 rollback runs"
fingerprint l23e "$WORK/fp16_after.txt"
if diff -u "$WORK/fp16_before.txt" "$WORK/fp16_after.txt" > "$WORK/fp16.diff"; then check ok ok "after the 0016 rollback the catalog is identical to 0011"
else head -20 "$WORK/fp16.diff"; check different ok "after the 0016 rollback the catalog is identical to 0011"; fi
psqlq -d l23a -f "$HERE/../../rollback/0016_rollback.sql" >/dev/null && check ok ok "0016 rollback runs with claims and receipts present"
check "$(count l23a "select count(*) from public.documents where document_type = 'receipt'")" 1 "the rollback keeps the receipts"
base p23; for m in "${ALL_MIGS[@]}" "$P14" "$P15" "$P16"; do psqlq -d p23 -f "$MIG/$m.sql" >/dev/null; done
check "$(ro p23 "$VER")" OK "production path: 0005…0011 + 0014a + 0015 + 0016 apply; verify_0014a OK"
check "$(ro p23 "$MS" | cut -d'|' -f1,2 | grep -c '|applied$')" 11 "migration state after the production path: every row (0001–0004 … 0016) 'applied'"
check "$(ro l23e "$MS" | grep -E '^001[56]_' | cut -d'|' -f1,2 | tr '\n' ';')" "0015_documents_lifecycle|not applied;0016_billing_hardening|not applied;" "migration state after the 0016 rollback (no 0015 there): 0015 and 0016 'not applied'"

echo "== Scenario 24: 0017 plan features — deny by default, approved limits, rollback"
P17=0017_plan_features
stg_db l24a; for m in "$P14" "$P15" "$P16"; do psqlq -d l24a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l24a "$WORK/fp17_before.txt"
psqlq -d l24a -f "$MIG/$P17.sql" >/dev/null && check ok ok "0017 applies after 0016"
psqlq -d l24a -f "$MIG/$P17.sql" >/dev/null && check ok ok "0017 re-applies cleanly (idempotent)"
stg_db l24b; psqlq -d l24b -f "$MIG/$P17.sql" >/dev/null && check ok ok "0017 applies on 0011 alone"
run_suite l24a "$HERE/77_plan_features.test.sql" 'ALL PLAN FEATURE TESTS PASSED' "plan features suite"
stg_db l24c; for m in "$P14" "$P15" "$P16" "$P17"; do psqlq -d l24c -f "$MIG/$m.sql" >/dev/null; done
psqlq -d l24c -f "$HERE/../../rollback/0017_rollback.sql" >/dev/null && check ok ok "0017 rollback runs"
fingerprint l24c "$WORK/fp17_after.txt"
if diff -u "$WORK/fp17_before.txt" "$WORK/fp17_after.txt" > "$WORK/fp17.diff"; then check ok ok "after the 0017 rollback the catalog is identical to 0016"
else head -20 "$WORK/fp17.diff"; check different ok "after the 0017 rollback the catalog is identical to 0016"; fi

echo "== Scenario 25: 0018 team + 0019 CRM — invitations, roles, attacks, archive, history, rollbacks"
P18=0018_team; P19=0019_crm
stg_db l25a; for m in "$P14" "$P15" "$P16" "$P17"; do psqlq -d l25a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l25a "$WORK/fp18_before.txt"
for m in "$P18" "$P18" "$P19" "$P19"; do psqlq -d l25a -f "$MIG/$m.sql" >/dev/null; done && check ok ok "0018 and 0019 apply and re-apply cleanly"
check "$(ro l25a "$VER")" OK "verify_0014a answers OK with 0018 and 0019 (permission matrix extended)"
run_suite l25a "$HERE/78_team.test.sql" 'ALL TEAM TESTS PASSED' "team suite (invitations, roles, attacks)"
run_suite l25a "$HERE/79_crm.test.sql" 'ALL CRM TESTS PASSED' "CRM suite (archive, history, language)"
run_suite l25a "$HERE/77_plan_features.test.sql" 'ALL PLAN FEATURE TESTS PASSED' "with 0018/0019: plan features suite"
stg_db l25b; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19"; do psqlq -d l25b -f "$MIG/$m.sql" >/dev/null; done
run_suite l25b "$HERE/10_rls_business.test.sql" 'ALL RLS TESTS PASSED' "with 0018/0019: RLS suite"
run_suite l25b "$HERE/50_billing.test.sql" 'ALL BILLING TESTS PASSED' "with 0018/0019: billing suite"
run_suite l25b "$HERE/60_usage.test.sql" 'ALL USAGE TESTS PASSED' "with 0018/0019: usage limits suite"
stg_db l25c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19"; do psqlq -d l25c -f "$MIG/$m.sql" >/dev/null; done
psqlq -d l25c -f "$HERE/../../rollback/0019_rollback.sql" >/dev/null && psqlq -d l25c -f "$HERE/../../rollback/0018_rollback.sql" >/dev/null && check ok ok "0019 then 0018 rollbacks run"
fingerprint l25c "$WORK/fp18_after.txt"
if diff -u "$WORK/fp18_before.txt" "$WORK/fp18_after.txt" > "$WORK/fp18.diff"; then check ok ok "after the 0019 + 0018 rollbacks the catalog is identical to 0017"
else head -20 "$WORK/fp18.diff"; check different ok "after the 0019 + 0018 rollbacks the catalog is identical to 0017"; fi
# Refusals with live data (the 0018/0019 suites left a pending invitation? archived clients?)
psqlq -d l25a -c "update public.clients set archived_at = now() where id = (select id from public.clients limit 1)" >/dev/null
if psqlq -d l25a -f "$HERE/../../rollback/0019_rollback.sql" >"$WORK/l25a.out" 2>&1; then check ran refused "0019 rollback with an archived client"; else
  grep -q "archived clients exist" "$WORK/l25a.out" && check refused refused "0019 rollback refuses while a client is archived (nothing changed)"; fi
psqlq -d l25a -c "insert into public.invitations (company_id, email, role, token_hash, expires_at) select id, 'p@example.test', 'member', repeat('b', 64), now() + interval '1 day' from public.companies limit 1" >/dev/null
if psqlq -d l25a -f "$HERE/../../rollback/0018_rollback.sql" >"$WORK/l25a2.out" 2>&1; then check ran refused "0018 rollback with a pending invitation"; else
  grep -q "pending invitations exist" "$WORK/l25a2.out" && check refused refused "0018 rollback refuses while an invitation is pending (nothing changed)"; fi
check "$(count l25a "select (to_regprocedure('public.accept_invitation(text)') is not null)::text")" true "after the refusals 0018 is intact"

echo "== Scenario 26: 0020 workforce — employees, time clock, corrections, leave, shifts, concurrency, rollback"
P20=0020_workforce
stg_db l26a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19"; do psqlq -d l26a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l26a "$WORK/fp20_before.txt"
psqlq -d l26a -f "$MIG/$P20.sql" >/dev/null && psqlq -d l26a -f "$MIG/$P20.sql" >/dev/null && check ok ok "0020 applies and re-applies cleanly"
check "$(ro l26a "$VER")" OK "verify_0014a answers OK with 0020 (workforce.manage owner + admin)"
run_suite l26a "$HERE/80_workforce.test.sql" 'ALL WORKFORCE TESTS PASSED' "workforce suite (plans, isolation, clock, corrections, leave, shifts)"
run_suite l26a "$HERE/78_team.test.sql" 'ALL TEAM TESTS PASSED' "with 0020: team suite"
source "$HERE/81_workforce_race.sh"
stg_db l26r; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20"; do psqlq -d l26r -f "$MIG/$m.sql" >/dev/null; done
check "$(wf_race_punch l26r)" "1|1|PUNCH_SEQUENCE" "two simultaneous taps on Entrada: one punch, the other refused (PUNCH_SEQUENCE)"
check "$(wf_race_hire l26r)" "1|3|PLAN_LIMIT_EMPLOYEES" "two simultaneous hires at 2 of 3 (Basic): one fits, the other PLAN_LIMIT_EMPLOYEES"
stg_db l26c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20"; do psqlq -d l26c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l26c -f "$HERE/../../rollback/0020_rollback.sql" >"$WORK/l26c.out" 2>&1; then check ok ok "0020 rollback runs without workforce data"; else head -3 "$WORK/l26c.out"; check failed ok "0020 rollback runs without workforce data"; fi
fingerprint l26c "$WORK/fp20_after.txt"
if diff -u "$WORK/fp20_before.txt" "$WORK/fp20_after.txt" > "$WORK/fp20.diff"; then check ok ok "after the 0020 rollback the catalog is identical to 0019"
else head -20 "$WORK/fp20.diff"; check different ok "after the 0020 rollback the catalog is identical to 0019"; fi
if psqlq -d l26r -f "$HERE/../../rollback/0020_rollback.sql" >"$WORK/l26r.out" 2>&1; then check ran refused "0020 rollback with attendance data"; else
  grep -q "workforce data exists" "$WORK/l26r.out" && check refused refused "0020 rollback refuses while attendance data exists (nothing changed)"; fi
check "$(count l26r "select count(*) from public.employees")" 3 "the workforce records are intact after the refused rollback"

echo "== Scenario 27: 0021 kiosk PIN mode, append-only evidence, supervisor scope, plan limits under concurrency"
P21=0021_workforce_kiosk
stg_db l27a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20"; do psqlq -d l27a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l27a "$WORK/fp21_before.txt"
psqlq -d l27a -f "$MIG/$P21.sql" >/dev/null && psqlq -d l27a -f "$MIG/$P21.sql" >/dev/null && check ok ok "0021 applies and re-applies cleanly"
check "$(ro l27a "$VER")" OK "verify_0014a answers OK with 0021"
run_suite l27a "$HERE/82_workforce_kiosk.test.sql" 'ALL KIOSK TESTS PASSED' "kiosk / PIN / append-only / supervisor scope suite"
stg_db l27b; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21"; do psqlq -d l27b -f "$MIG/$m.sql" >/dev/null; done
run_suite l27b "$HERE/80_workforce.test.sql" 'ALL WORKFORCE TESTS PASSED' "with 0021: workforce suite"
run_suite l27b "$HERE/78_team.test.sql" 'ALL TEAM TESTS PASSED' "with 0021: team suite"
stg_db l27r; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21"; do psqlq -d l27r -f "$MIG/$m.sql" >/dev/null; done
check "$(wf_race_punch l27r)" "1|1|PUNCH_SEQUENCE" "with 0021: two simultaneous taps → one punch"
for spec in "basic 3" "pro 25" "premium 100"; do
  set -- $spec
  check "$(wf_race_limit l27r "$1" "$2" hire)" "1|$2|PLAN_LIMIT_EMPLOYEES" "$1 ($2): two simultaneous hires at $(( $2 - 1 )) → exactly $2 active"
  check "$(wf_race_limit l27r "$1" "$2" reactivate)" "1|$2|PLAN_LIMIT_EMPLOYEES" "$1 ($2): two simultaneous reactivations at $(( $2 - 1 )) → exactly $2 active"
done
stg_db l27c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21"; do psqlq -d l27c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l27c -f "$HERE/../../rollback/0021_rollback.sql" >"$WORK/l27c.out" 2>&1; then check ok ok "0021 rollback runs without kiosk punches"; else head -3 "$WORK/l27c.out"; check failed ok "0021 rollback runs without kiosk punches"; fi
fingerprint l27c "$WORK/fp21_after.txt"
if diff -u "$WORK/fp21_before.txt" "$WORK/fp21_after.txt" > "$WORK/fp21.diff"; then check ok ok "after the 0021 rollback the catalog is identical to 0020"
else head -20 "$WORK/fp21.diff"; check different ok "after the 0021 rollback the catalog is identical to 0020"; fi
if psqlq -d l27a -f "$HERE/../../rollback/0021_rollback.sql" >"$WORK/l27a.out" 2>&1; then check ran refused "0021 rollback with kiosk punches"; else
  grep -q "punches made at kiosks exist" "$WORK/l27a.out" && check refused refused "0021 rollback refuses while kiosk punches exist (nothing changed)"; fi
check "$(count l27a "select count(*) from pg_trigger where tgname = 'ba_wf_append_only'")" 4 "after the refusal the evidence protection is intact"

echo "== Scenario 28: 0022 rules per employee / group, jurisdictions, meal alerts"
P22=0022_workforce_rules
stg_db l28a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21"; do psqlq -d l28a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l28a "$WORK/fp22_before.txt"
psqlq -d l28a -f "$MIG/$P22.sql" >/dev/null && psqlq -d l28a -f "$MIG/$P22.sql" >/dev/null && check ok ok "0022 applies and re-applies cleanly"
for m in "$P20" "$P21" "$P22"; do psqlq -d l28a -f "$MIG/$m.sql" >/dev/null; done && check ok ok "lost-record cascade: 0020, 0021 and 0022 re-apply in order"
run_suite l28a "$HERE/83_workforce_rules.test.sql" 'ALL RULES TESTS PASSED' "rules / jurisdictions / meal alerts suite"
stg_db l28b; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22"; do psqlq -d l28b -f "$MIG/$m.sql" >/dev/null; done
run_suite l28b "$HERE/80_workforce.test.sql" 'ALL WORKFORCE TESTS PASSED' "with 0022: workforce suite"
run_suite l28b "$HERE/82_workforce_kiosk.test.sql" 'ALL KIOSK TESTS PASSED' "with 0022: kiosk suite (6-digit PIN)"
stg_db l28c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22"; do psqlq -d l28c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l28c -f "$HERE/../../rollback/0022_rollback.sql" >"$WORK/l28c.out" 2>&1; then check ok ok "0022 rollback runs without alerts or groups in use"; else head -3 "$WORK/l28c.out"; check failed ok "0022 rollback runs without alerts or groups in use"; fi
fingerprint l28c "$WORK/fp22_after.txt"
if diff -u "$WORK/fp22_before.txt" "$WORK/fp22_after.txt" > "$WORK/fp22.diff"; then check ok ok "after the 0022 rollback the catalog is identical to 0021"
else head -20 "$WORK/fp22.diff"; check different ok "after the 0022 rollback the catalog is identical to 0021"; fi
if psqlq -d l28a -f "$HERE/../../rollback/0022_rollback.sql" >"$WORK/l28a.out" 2>&1; then check ran refused "0022 rollback with meal alerts"; else
  grep -q "meal alerts exist" "$WORK/l28a.out" && check refused refused "0022 rollback refuses while meal alerts exist (nothing changed)"; fi

echo "== Scenario 29: 0023 double-entry ledger — posting, immutability, reversals, periods, concurrency, rollback"
P23=0023_ledger
stg_db l29a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22"; do psqlq -d l29a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l29a "$WORK/fp23_before.txt"
psqlq -d l29a -f "$MIG/$P23.sql" >/dev/null && psqlq -d l29a -f "$MIG/$P23.sql" >/dev/null && check ok ok "0023 applies and re-applies cleanly"
for m in "$P15" "$P20" "$P21" "$P22" "$P23"; do psqlq -d l29a -f "$MIG/$m.sql" >/dev/null; done && check ok ok "lost-record cascade: 0015 … 0023 re-apply in order"
check "$(ro l29a "$VER")" OK "verify_0014a answers OK with 0023 (accounting permissions)"
run_suite l29a "$HERE/84_ledger.test.sql" 'ALL LEDGER TESTS PASSED' "ledger suite (chart, posting, partial payments, voids, reversals, periods, isolation, import)"
stg_db l29b; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23"; do psqlq -d l29b -f "$MIG/$m.sql" >/dev/null; done
stg_db l29d; for m in "$P14" "$P15" "$P23"; do psqlq -d l29d -f "$MIG/$m.sql" >/dev/null; done
run_suite l29d "$HERE/74_documents_lifecycle.test.sql" 'ALL LIFECYCLE TESTS PASSED' "0014a + 0015 + 0023: documents lifecycle suite (invoices post to the ledger)"
check "$(count l29d "select (select count(*) from public.journal_entries) > 0 and (select count(*) from public.ledger_integrity(c.id) i where i.unbalanced_entries > 0 or i.debit_cents <> i.credit_cents) = 0 from public.companies c limit 1")" t "the lifecycle documents posted balanced entries"
run_suite l29b "$HERE/80_workforce.test.sql" 'ALL WORKFORCE TESTS PASSED' "with 0023: workforce suite"
source "$HERE/85_ledger_race.sh"
stg_db l29r; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23"; do psqlq -d l29r -f "$MIG/$m.sql" >/dev/null; done
check "$(lg_race_issue l29r)" "2|1|" "the same draft issued twice at once: one entry"
check "$(lg_race_pay l29r 60 60)" "1|1|PAYMENT_EXCEEDS_BALANCE,|4000/4000/0" "two payments of 60 on 100 at once: one posted, receivable = open balance"
check "$(lg_race_pay l29r 60 40)" "2|2||0/0/0" "60 + 40 at once: two payment entries, receivable 0"
check "$(lg_race_pay l29r 30 30 dup-key-0001 dup-key-0001)" "1|1|payments_idempotency_uidx,|7000/7000/0" "the same payment submitted twice at once: one payment, one entry"
check "$(lg_race_manual_idem l29r)" "2|1|" "the same manual entry (same key) twice at once: one entry"
check "$(lg_race_numbers l29r)" "2|2||1,2" "two entries at once: consecutive numbers, no gap"
check "$(lg_race_reverse l29r)" "1|1|ENTRY_ALREADY_REVERSED," "the same entry reversed twice at once: one reversal"
check "$(lg_race_close l29r 'read committed')" "1|0|PERIOD_CLOSED,|0" "READ COMMITTED: closing a month while posting into it — nothing lands in the closed month"
check "$(lg_race_close l29r 'repeatable read')" "1|0|could not serialize access due to concurrent update,|0" "REPEATABLE READ: the late posting fails to serialize instead of landing in the closed month"
stg_db l29c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23"; do psqlq -d l29c -f "$MIG/$m.sql" >/dev/null; done
psqlq -d l29c -c "insert into auth.users (id) values ('e1000000-0000-4000-8000-0000000000ff');
  insert into public.companies (id, name, created_by) values ('e2000000-0000-4000-8000-0000000000ff', 'Solo catálogo', 'e1000000-0000-4000-8000-0000000000ff');
  select public.ledger_ensure_chart('e2000000-0000-4000-8000-0000000000ff');" >/dev/null
if psqlq -d l29c -f "$HERE/../../rollback/0023_rollback.sql" >"$WORK/l29c.out" 2>&1; then check ok ok "0023 rollback runs with only a default chart (no entries)"; else head -3 "$WORK/l29c.out"; check failed ok "0023 rollback runs with only a default chart (no entries)"; fi
psqlq -d l29c -c "delete from public.companies where id = 'e2000000-0000-4000-8000-0000000000ff'; delete from auth.users where id = 'e1000000-0000-4000-8000-0000000000ff'" >/dev/null
fingerprint l29c "$WORK/fp23_after.txt"
if diff -u "$WORK/fp23_before.txt" "$WORK/fp23_after.txt" > "$WORK/fp23.diff"; then check ok ok "after the 0023 rollback the catalog is identical to 0022"
else head -20 "$WORK/fp23.diff"; check different ok "after the 0023 rollback the catalog is identical to 0022"; fi
check "$(count l29c "select count(*) from public.permissions where key like 'accounting.%'")" 0 "the rollback removes the accounting permissions"
if psqlq -d l29a -f "$HERE/../../rollback/0023_rollback.sql" >"$WORK/l29a.out" 2>&1; then check ran refused "0023 rollback with journal entries"; else
  grep -q "journal entries exist" "$WORK/l29a.out" && check refused refused "0023 rollback refuses while journal entries exist (nothing changed)"; fi
check "$(count l29a "select (to_regclass('public.journal_entries') is not null)::text || '/' || (select count(*) > 0 from public.journal_entries)::text")" "true/true" "after the refusal the ledger is intact"

echo "== Scenario 30: 0024 payables — vendors, bills, approvals, payments, attachments, recurring, concurrency, rollback"
P24=0024_payables
stg_db l30a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23"; do psqlq -d l30a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l30a "$WORK/fp24_before.txt"
psqlq -d l30a -f "$MIG/$P24.sql" >/dev/null && psqlq -d l30a -f "$MIG/$P24.sql" >/dev/null && check ok ok "0024 applies and re-applies cleanly"
for m in "$P15" "$P20" "$P21" "$P22" "$P23" "$P24"; do psqlq -d l30a -f "$MIG/$m.sql" >/dev/null; done && check ok ok "lost-record cascade: 0015 … 0024 re-apply in order"
check "$(ro l30a "$VER")" OK "verify_0014a answers OK with 0024 (payables permissions; storage policies limited to Finance-attachments)"
run_suite l30a "$HERE/86_payables.test.sql" 'ALL PAYABLES TESTS PASSED' "payables suite (vendors, drafts, approvals and limits, payments, voids, attachments, recurring, reports, isolation)"
stg_db l30b; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24"; do psqlq -d l30b -f "$MIG/$m.sql" >/dev/null; done
run_suite l30b "$HERE/84_ledger.test.sql" 'ALL LEDGER TESTS PASSED' "with 0024: ledger suite"
stg_db l30d; for m in "$P14" "$P15" "$P23" "$P24"; do psqlq -d l30d -f "$MIG/$m.sql" >/dev/null; done
run_suite l30d "$HERE/74_documents_lifecycle.test.sql" 'ALL LIFECYCLE TESTS PASSED' "0014a + 0015 + 0023 + 0024: documents lifecycle suite"
source "$HERE/87_payables_race.sh"
stg_db l30r; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24"; do psqlq -d l30r -f "$MIG/$m.sql" >/dev/null; done
check "$(pb_race_approve l30r)" "1|1|BILL_TRANSITION,|approved/0" "the same bill approved twice at once: one entry"
check "$(pb_race_pay l30r 6000 6000)" "1|1|PAYMENT_EXCEEDS_BALANCE,|partially_paid/6000|4000/4000" "two payments of 60 on 100 at once: one refused; payable = open balance"
check "$(pb_race_pay l30r 6000 4000)" "2|2||paid/10000|0/0" "60 + 40 at once: both, paid, payable 0"
check "$(pb_race_pay l30r 3000 3000 dup-pay-0001 dup-pay-0001)" "2|1||partially_paid/3000|7000/7000" "the same vendor payment submitted twice at once: one payment, one entry"
check "$(pb_race_void_pay l30r)" "1|0|BILL_NOT_PAYABLE,|voided/0|0/0" "voiding while paying: the payment is refused, nothing posted"
check "$(pb_race_recurring l30r)" "2|6/6" "two recurring generations at once: one bill per period"
stg_db l30c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24"; do psqlq -d l30c -f "$MIG/$m.sql" >/dev/null; done
psqlq -d l30c -c "insert into auth.users (id) values ('e1000000-0000-4000-8000-0000000000fe');
  insert into public.companies (id, name, created_by) values ('e2000000-0000-4000-8000-0000000000fe', 'Solo inicio', 'e1000000-0000-4000-8000-0000000000fe');
  select public.payables_ensure('e2000000-0000-4000-8000-0000000000fe');" >/dev/null
if psqlq -d l30c -f "$HERE/../../rollback/0024_rollback.sql" >"$WORK/l30c.out" 2>&1; then check ok ok "0024 rollback runs with only defaults (no vendors or bills)"; else head -3 "$WORK/l30c.out"; check failed ok "0024 rollback runs with only defaults (no vendors or bills)"; fi
psqlq -d l30c -c "delete from public.companies where id = 'e2000000-0000-4000-8000-0000000000fe'; delete from auth.users where id = 'e1000000-0000-4000-8000-0000000000fe'" >/dev/null
fingerprint l30c "$WORK/fp24_after.txt"
if diff -u "$WORK/fp24_before.txt" "$WORK/fp24_after.txt" > "$WORK/fp24.diff"; then check ok ok "after the 0024 rollback the catalog is identical to 0023 (source constraint and line trigger restored)"
else head -20 "$WORK/fp24.diff"; check different ok "after the 0024 rollback the catalog is identical to 0023 (source constraint and line trigger restored)"; fi
check "$(count l30c "select count(*) from public.permissions where key like 'payables.%'")/$(count l30c "select coalesce((select (not public)::text from storage.buckets where id = 'Finance-attachments'), 'absent') || '/' || (select count(*) from pg_policies where tablename = 'objects' and policyname like 'ba_finance_attachments_%')")" "0/true/0" \
  "the rollback removes the payables permissions; the empty bucket is KEPT, private and without policies (no direct bucket delete)"
if psqlq -d l30a -f "$HERE/../../rollback/0024_rollback.sql" >"$WORK/l30a.out" 2>&1; then check ran refused "0024 rollback with bills"; else
  grep -q "vendors, bills or recurring expenses exist" "$WORK/l30a.out" && check refused refused "0024 rollback refuses while vendors or bills exist (nothing changed)"; fi
check "$(count l30a "select (to_regclass('public.bills') is not null)::text || '/' || (select count(*) > 0 from public.bills)::text")" "true/true" "after the refusal the payables are intact"

echo "== Scenario 31: 0025 receivables — aging, payment voids, collections, promises, reminders, concurrency, rollback"
P25=0025_receivables
stg_db l31a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24"; do psqlq -d l31a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l31a "$WORK/fp25_before.txt"
psqlq -d l31a -f "$MIG/$P25.sql" >/dev/null && psqlq -d l31a -f "$MIG/$P25.sql" >/dev/null && check ok ok "0025 applies and re-applies cleanly"
for m in "$P15" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25"; do psqlq -d l31a -f "$MIG/$m.sql" >/dev/null; done && check ok ok "lost-record cascade: 0015 … 0025 re-apply in order (0025 replaces the 0015/0023 payment sums again)"
check "$(ro l31a "$VER")" OK "verify_0014a answers OK with 0025 (receivables permissions)"
run_suite l31a "$HERE/88_receivables.test.sql" 'ALL RECEIVABLES TESTS PASSED' "receivables suite (aging, statuses, payment voids, notes, promises, reminders, report, isolation)"
stg_db l31b; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25"; do psqlq -d l31b -f "$MIG/$m.sql" >/dev/null; done
run_suite l31b "$HERE/84_ledger.test.sql" 'ALL LEDGER TESTS PASSED' "with 0025: ledger suite"
run_suite l31b "$HERE/86_payables.test.sql" 'ALL PAYABLES TESTS PASSED' "with 0025: payables suite"
stg_db l31d; for m in "$P14" "$P15" "$P23" "$P24" "$P25"; do psqlq -d l31d -f "$MIG/$m.sql" >/dev/null; done
run_suite l31d "$HERE/74_documents_lifecycle.test.sql" 'ALL LIFECYCLE TESTS PASSED' "0014a + 0015 + 0023 … 0025: documents lifecycle suite (payments are evidence)"
source "$HERE/89_receivables_race.sh"
stg_db l31r; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25"; do psqlq -d l31r -f "$MIG/$m.sql" >/dev/null; done
check "$(ar_race_double_void l31r)" "1|PAYMENT_ALREADY_VOIDED,|overdue|0/1|10000=10000|1" "the same payment voided twice at once: one reversal"
check "$(ar_race_void_pay l31r)" "2||paid|1/1|0=0" "voiding a payment while a new one arrives: both serialised, never negative"
check "$(ar_race_overpay l31r)" "1|PAYMENT_EXCEEDS_BALANCE,|sent|1/0|4000=4000" "two payments of 60 on 100 at once: one refused, receivable = open balance"
check "$(ar_race_promise l31r)" "2||paid|2/0|0=0|kept/1" "two payments completing a promise at once: kept once"
check "$(ar_race_refresh l31r)" "2|1" "two reminder refreshes at once: one reminder"
stg_db l31c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25"; do psqlq -d l31c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l31c -f "$HERE/../../rollback/0025_rollback.sql" >"$WORK/l31c.out" 2>&1; then check ok ok "0025 rollback runs without collection records"; else head -3 "$WORK/l31c.out"; check failed ok "0025 rollback runs without collection records"; fi
fingerprint l31c "$WORK/fp25_after.txt"
if diff -u "$WORK/fp25_before.txt" "$WORK/fp25_after.txt" > "$WORK/fp25.diff"; then check ok ok "after the 0025 rollback the catalog is identical to 0024 (0015/0023 functions restored)"
else head -20 "$WORK/fp25.diff"; check different ok "after the 0025 rollback the catalog is identical to 0024 (0015/0023 functions restored)"; fi
if psqlq -d l31a -f "$HERE/../../rollback/0025_rollback.sql" >"$WORK/l31a.out" 2>&1; then check ran refused "0025 rollback with voided payments"; else
  grep -q "voided payments exist" "$WORK/l31a.out" && check refused refused "0025 rollback refuses while voided payments exist (nothing changed)"; fi
check "$(count l31a "select (to_regprocedure('public.payment_void(uuid,text)') is not null)::text")" true "after the refusal 0025 is intact"

echo "== Scenario 32: 0026 bank reconciliation — accounts, import, matching, reconciliation, concurrency, rollback"
P26=0026_bank_reconciliation
stg_db l32a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25"; do psqlq -d l32a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l32a "$WORK/fp26_before.txt"
psqlq -d l32a -f "$MIG/$P26.sql" >/dev/null && psqlq -d l32a -f "$MIG/$P26.sql" >/dev/null && check ok ok "0026 applies and re-applies cleanly"
for m in "$P15" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26"; do psqlq -d l32a -f "$MIG/$m.sql" >/dev/null; done && check ok ok "lost-record cascade: 0015 … 0026 re-apply in order"
check "$(ro l32a "$VER")" OK "verify_0014a answers OK with 0026 (bank permissions)"
run_suite l32a "$HERE/90_bank.test.sql" 'ALL BANK TESTS PASSED' "bank suite (accounts, import and duplicates, suggestions, matching, postings, reconciliation, close/reopen, isolation)"
stg_db l32b; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26"; do psqlq -d l32b -f "$MIG/$m.sql" >/dev/null; done
run_suite l32b "$HERE/84_ledger.test.sql" 'ALL LEDGER TESTS PASSED' "with 0026: ledger suite"
run_suite l32b "$HERE/86_payables.test.sql" 'ALL PAYABLES TESTS PASSED' "with 0026: payables suite"
run_suite l32b "$HERE/88_receivables.test.sql" 'ALL RECEIVABLES TESTS PASSED' "with 0026: receivables suite"
stg_db l32d; for m in "$P14" "$P15" "$P23" "$P24" "$P25" "$P26"; do psqlq -d l32d -f "$MIG/$m.sql" >/dev/null; done
run_suite l32d "$HERE/74_documents_lifecycle.test.sql" 'ALL LIFECYCLE TESTS PASSED' "0014a + 0015 + 0023 … 0026: documents lifecycle suite"
source "$HERE/91_bank_race.sh"
stg_db l32r; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26"; do psqlq -d l32r -f "$MIG/$m.sql" >/dev/null; done
check "$(bk_race_import l32r)" "2||1/2" "the same statement imported twice at once: one import, no duplicated lines"
check "$(bk_race_match l32r)" "1|BANK_LINE_NOT_AVAILABLE|1" "one bank line matched to two book lines at once: one match"
check "$(bk_race_auto l32r)" "2|2/2" "two auto-matches at once: no duplicated groups"
check "$(bk_race_close_unmatch l32r)" "1|BANK_LINE_RECONCILED,|closed/2" "closing while a match is undone: serialised, the closed period stays complete"
check "$(bk_race_create l32r)" "1|RECONCILIATION_OVERLAP,|1" "two reconciliations of the same period at once: one"
stg_db l32c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26"; do psqlq -d l32c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l32c -f "$HERE/../../rollback/0026_rollback.sql" >"$WORK/l32c.out" 2>&1; then check ok ok "0026 rollback runs without bank data"; else head -3 "$WORK/l32c.out"; check failed ok "0026 rollback runs without bank data"; fi
fingerprint l32c "$WORK/fp26_after.txt"
if diff -u "$WORK/fp26_before.txt" "$WORK/fp26_after.txt" > "$WORK/fp26.diff"; then check ok ok "after the 0026 rollback the catalog is identical to 0025 (ledger_post_payment restored)"
else head -20 "$WORK/fp26.diff"; check different ok "after the 0026 rollback the catalog is identical to 0025 (ledger_post_payment restored)"; fi
if psqlq -d l32r -f "$HERE/../../rollback/0026_rollback.sql" >"$WORK/l32r.out" 2>&1; then check ran refused "0026 rollback with bank data"; else
  grep -q "bank accounts or bank records exist" "$WORK/l32r.out" && check refused refused "0026 rollback refuses while bank data exists (nothing changed)"; fi
check "$(count l32r "select (select count(*) from public.bank_accounts)::text || '/' || (select count(*) from public.bank_reconciliations)::text")" "1/1" "after the refusal the bank account and its reconciliation are intact"

echo "== Scenario 33: 0027 financial statements, budgets, budget vs actual, concurrency, rollback"
P27=0027_statements_budgets
stg_db l33a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26"; do psqlq -d l33a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l33a "$WORK/fp27_before.txt"
psqlq -d l33a -f "$MIG/$P27.sql" >/dev/null && psqlq -d l33a -f "$MIG/$P27.sql" >/dev/null && check ok ok "0027 applies and re-applies cleanly"
for m in "$P15" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27"; do psqlq -d l33a -f "$MIG/$m.sql" >/dev/null; done && check ok ok "lost-record cascade: 0015 … 0027 re-apply in order"
check "$(ro l33a "$VER")" OK "verify_0014a answers OK with 0027 (budget permissions)"
run_suite l33a "$HERE/92_statements.test.sql" 'ALL STATEMENTS TESTS PASSED' "statements and budgets suite (income statement, balance sheet, cash flow, quality, budgets, versions, vs actual, isolation)"
stg_db l33b; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27"; do psqlq -d l33b -f "$MIG/$m.sql" >/dev/null; done
run_suite l33b "$HERE/84_ledger.test.sql" 'ALL LEDGER TESTS PASSED' "with 0027: ledger suite"
run_suite l33b "$HERE/86_payables.test.sql" 'ALL PAYABLES TESTS PASSED' "with 0027: payables suite"
run_suite l33b "$HERE/88_receivables.test.sql" 'ALL RECEIVABLES TESTS PASSED' "with 0027: receivables suite"
run_suite l33b "$HERE/90_bank.test.sql" 'ALL BANK TESTS PASSED' "with 0027: bank suite"
source "$HERE/93_budget_race.sh"
stg_db l33r; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27"; do psqlq -d l33r -f "$MIG/$m.sql" >/dev/null; done
check "$(bg_race_version l33r)" "1|BUDGET_DRAFT_EXISTS,|1" "two new versions of a budget at once: one draft"
check "$(bg_race_publish l33r)" "2||1" "two versions published at once: exactly one published"
check "$(bg_race_edit_approve l33r)" "1|BUDGET_LOCKED,|approved/100000" "editing a draft while it is approved: the edit is refused, nothing changes"
check "$(bg_race_lines_approve l33r)" "1|BUDGET_LOCKED,|approved/12/1" "saving a 12-month line while the budget is approved: refused as a whole, no half-saved line"
stg_db l33c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27"; do psqlq -d l33c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l33c -f "$HERE/../../rollback/0027_rollback.sql" >"$WORK/l33c.out" 2>&1; then check ok ok "0027 rollback runs without budgets"; else head -3 "$WORK/l33c.out"; check failed ok "0027 rollback runs without budgets"; fi
fingerprint l33c "$WORK/fp27_after.txt"
if diff -u "$WORK/fp27_before.txt" "$WORK/fp27_after.txt" > "$WORK/fp27.diff"; then check ok ok "after the 0027 rollback the catalog is identical to 0026"
else head -20 "$WORK/fp27.diff"; check different ok "after the 0027 rollback the catalog is identical to 0026"; fi
if psqlq -d l33r -f "$HERE/../../rollback/0027_rollback.sql" >"$WORK/l33r.out" 2>&1; then check ran refused "0027 rollback with budgets"; else
  grep -q "budgets, budget history or assumptions exist" "$WORK/l33r.out" && check refused refused "0027 rollback refuses while budgets exist (nothing changed)"; fi
check "$(count l33r "select (select count(*) > 0 from public.budgets)::text || '/' || (to_regprocedure('public.fs_balance_sheet(uuid,date)') is not null)::text")" "true/true" "after the refusal 0027 and its budgets are intact"

echo "== Scenario 34: 0028 Document Studio — documents, versions, issuing, templates, brand, images, concurrency, rollback"
P28=0028_document_studio
stg_db l34a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27"; do psqlq -d l34a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l34a "$WORK/fp28_before.txt"
psqlq -d l34a -f "$MIG/$P28.sql" >/dev/null && psqlq -d l34a -f "$MIG/$P28.sql" >/dev/null && check ok ok "0028 applies and re-applies cleanly"
for m in "$P15" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28"; do psqlq -d l34a -f "$MIG/$m.sql" >/dev/null; done && check ok ok "lost-record cascade: 0015 … 0028 re-apply in order"
check "$(ro l34a "$VER")" OK "verify_0014a answers OK with 0028 (studio permissions)"
check "$(count l34a "select (select public from storage.buckets where id = 'Studio-assets')::text || '/' || (select count(*) from pg_policies where tablename = 'objects' and policyname like 'ba_studio_assets_%')")" "false/2" "Studio-assets is a private bucket with 2 company-scoped policies"
run_suite l34a "$HERE/94_studio.test.sql" 'ALL STUDIO TESTS PASSED' "Document Studio suite (content validation, references, versions, conflicts, live data, issuing, numbering, immutability, templates, brand, images, isolation, cascade)"
stg_db l34b; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28"; do psqlq -d l34b -f "$MIG/$m.sql" >/dev/null; done
run_suite l34b "$HERE/84_ledger.test.sql" 'ALL LEDGER TESTS PASSED' "with 0028: ledger suite"
run_suite l34b "$HERE/88_receivables.test.sql" 'ALL RECEIVABLES TESTS PASSED' "with 0028: receivables suite"
run_suite l34b "$HERE/92_statements.test.sql" 'ALL STATEMENTS TESTS PASSED' "with 0028: statements and budgets suite"
source "$HERE/95_studio_race.sh"
stg_db l34r; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28"; do psqlq -d l34r -f "$MIG/$m.sql" >/dev/null; done
check "$(sr_race_numbers l34r)" "2||2/0001,0002" "two documents issued at once: two consecutive numbers, no duplicate"
check "$(sr_race_save l34r)" "1|STUDIO_CONFLICT,|2/A/2" "two people save the same draft version: one saves, the other gets a conflict"
check "$(sr_race_save_issue l34r)" "1|STUDIO_LOCKED,|final/Hola" "saving while the draft is issued: the save is refused, the issued copy is the approved version"
stg_db l34c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28"; do psqlq -d l34c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l34c -f "$HERE/../../rollback/0028_rollback.sql" >"$WORK/l34c.out" 2>&1; then check ok ok "0028 rollback runs without studio data"; else head -3 "$WORK/l34c.out"; check failed ok "0028 rollback runs without studio data"; fi
fingerprint l34c "$WORK/fp28_after.txt"
if diff -u "$WORK/fp28_before.txt" "$WORK/fp28_after.txt" > "$WORK/fp28.diff"; then check ok ok "after the 0028 rollback the catalog is identical to 0027"
else head -20 "$WORK/fp28.diff"; check different ok "after the 0028 rollback the catalog is identical to 0027"; fi
check "$(count l34c "select coalesce((select (not public)::text from storage.buckets where id = 'Studio-assets'), 'absent') || '/' || (select count(*) from pg_policies where tablename = 'objects' and policyname like 'ba_studio_assets_%') || '/' || (select count(*) from public.permissions where key like 'studio.%')")" "true/0/0" \
  "the 0028 rollback removes the studio permissions; the bucket is KEPT, private and without policies"
if psqlq -d l34r -f "$HERE/../../rollback/0028_rollback.sql" >"$WORK/l34r.out" 2>&1; then check ran refused "0028 rollback with studio documents"; else
  grep -q "studio documents, templates, brand settings, images or history exist" "$WORK/l34r.out" && check refused refused "0028 rollback refuses while studio documents exist (nothing changed)"; fi
check "$(count l34r "select (select count(*) > 0 from public.studio_documents)::text || '/' || (to_regprocedure('public.studio_finalize(uuid,integer,jsonb)') is not null)::text")" "true/true" "after the refusal 0028 and its documents are intact"

echo "== Scenario 35: 0029 BusinessAI Assistant — private conversations, confirmed actions, limits, audit, concurrency, rollback"
P29=0029_assistant
stg_db l35a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28"; do psqlq -d l35a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l35a "$WORK/fp29_before.txt"
psqlq -d l35a -f "$MIG/$P29.sql" >/dev/null && psqlq -d l35a -f "$MIG/$P29.sql" >/dev/null && check ok ok "0029 applies and re-applies cleanly"
for m in "$P15" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29"; do psqlq -d l35a -f "$MIG/$m.sql" >/dev/null; done && check ok ok "lost-record cascade: 0015 … 0029 re-apply in order"
check "$(ro l35a "$VER")" OK "verify_0014a answers OK with 0029 (assistant permissions)"
run_suite l35a "$HERE/96_assistant.test.sql" 'ALL ASSISTANT TESTS PASSED' "Assistant suite (plan and permissions, private conversations, append-only messages, confirmed actions, audit without text, limits, isolation, cascade)"
stg_db l35b; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29"; do psqlq -d l35b -f "$MIG/$m.sql" >/dev/null; done
run_suite l35b "$HERE/94_studio.test.sql" 'ALL STUDIO TESTS PASSED' "with 0029: Document Studio suite"
run_suite l35b "$HERE/92_statements.test.sql" 'ALL STATEMENTS TESTS PASSED' "with 0029: statements and budgets suite"
source "$HERE/97_assistant_race.sh"
stg_db l35r; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29"; do psqlq -d l35r -f "$MIG/$m.sql" >/dev/null; done
check "$(ar_race_confirm l35r)" "1|ASSISTANT_ALREADY_DECIDED,|confirmed/1" "the same action confirmed twice at once: one confirmation, the other refused"
check "$(ar_race_quota l35r)" "1/1/30" "two requests at once with one left in the quota: exactly one is counted"
stg_db l35c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29"; do psqlq -d l35c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l35c -f "$HERE/../../rollback/0029_rollback.sql" >"$WORK/l35c.out" 2>&1; then check ok ok "0029 rollback runs without assistant data"; else head -3 "$WORK/l35c.out"; check failed ok "0029 rollback runs without assistant data"; fi
fingerprint l35c "$WORK/fp29_after.txt"
if diff -u "$WORK/fp29_before.txt" "$WORK/fp29_after.txt" > "$WORK/fp29.diff"; then check ok ok "after the 0029 rollback the catalog is identical to 0028"
else head -20 "$WORK/fp29.diff"; check different ok "after the 0029 rollback the catalog is identical to 0028"; fi
check "$(count l35c "select count(*) from public.permissions where key like 'assistant.%'")" "0" "the 0029 rollback removes the assistant permissions"
if psqlq -d l35r -f "$HERE/../../rollback/0029_rollback.sql" >"$WORK/l35r.out" 2>&1; then check ran refused "0029 rollback with assistant data"; else
  grep -q "assistant conversations, actions, usage or audit events exist" "$WORK/l35r.out" && check refused refused "0029 rollback refuses while conversations exist (nothing changed)"; fi
check "$(count l35r "select (select count(*) > 0 from public.assistant_conversations)::text || '/' || (to_regprocedure('public.assistant_decide_action(uuid,text)') is not null)::text")" "true/true" "after the refusal 0029 and its conversations are intact"

echo "== Scenario 36: 0030 Intelligence Engine core — server signatures, turns, budgets, idempotent actions, aggregates, concurrency, rollback"
P30=0030_intelligence_core
stg_db l36a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29"; do psqlq -d l36a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l36a "$WORK/fp30_before.txt"
psqlq -d l36a -f "$MIG/$P30.sql" >/dev/null && psqlq -d l36a -f "$MIG/$P30.sql" >/dev/null && check ok ok "0030 applies and re-applies cleanly"
for m in "$P15" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30"; do psqlq -d l36a -f "$MIG/$m.sql" >/dev/null; done && check ok ok "lost-record cascade: 0015 … 0030 re-apply in order"
check "$(ro l36a "$VER")" OK "verify_0014a answers OK with 0030 (no new permissions)"
check "$(count l36a "select has_function_privilege('authenticated', 'public.assistant_log(uuid, uuid, text, jsonb, uuid)', 'EXECUTE')::text || '/' || has_function_privilege('authenticated', 'public.assistant_consume(uuid)', 'EXECUTE')::text || '/' || public.assistant_server_ready()::text")" "false/false/false" "0030 closes the forging functions and starts closed (no server key)"
run_suite l36a "$HERE/98_intelligence.test.sql" 'ALL INTELLIGENCE TESTS PASSED' "Intelligence suite (no forging, closed by default, HMAC, replay, stale, key rotation, turns, usage on failure, budget alerts, burst limits, idempotent decisions, leases, retries, aggregates in exact cents, access map, isolation, cascade)"
stg_db l36b; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30"; do psqlq -d l36b -f "$MIG/$m.sql" >/dev/null; done
run_suite l36b "$HERE/94_studio.test.sql" 'ALL STUDIO TESTS PASSED' "with 0030: Document Studio suite"
run_suite l36b "$HERE/92_statements.test.sql" 'ALL STATEMENTS TESTS PASSED' "with 0030: statements and budgets suite"
run_suite l36b "$HERE/88_receivables.test.sql" 'ALL RECEIVABLES TESTS PASSED' "with 0030: receivables suite"
source "$HERE/99_intelligence_race.sh"
stg_db l36r; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30"; do psqlq -d l36r -f "$MIG/$m.sql" >/dev/null; done
check "$(ir_race_finish l36r)" "1|ASSISTANT_ALREADY_DECIDED,|1/1000" "the same turn finished twice at once: one answer, usage counted once"
check "$(ir_race_claim l36r)" "1|ASSISTANT_ACTION_BUSY,|executing/1" "a confirmed action taken by two workers at once: one execution"
check "$(ir_race_quota l36r)" "1/1/100" "two turns at once with one request left: exactly one starts"
stg_db l36c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30"; do psqlq -d l36c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l36c -f "$HERE/../../rollback/0030_rollback.sql" >"$WORK/l36c.out" 2>&1; then check ok ok "0030 rollback runs without new data"; else head -3 "$WORK/l36c.out"; check failed ok "0030 rollback runs without new data"; fi
fingerprint l36c "$WORK/fp30_after.txt"
if diff -u "$WORK/fp30_before.txt" "$WORK/fp30_after.txt" > "$WORK/fp30.diff"; then check ok ok "after the 0030 rollback the catalog is identical to 0029"
else head -30 "$WORK/fp30.diff"; check different ok "after the 0030 rollback the catalog is identical to 0029"; fi
if psqlq -d l36r -f "$HERE/../../rollback/0030_rollback.sql" >"$WORK/l36r.out" 2>&1; then check ran refused "0030 rollback with turns"; else
  grep -q "assistant turns, server keys, costs or new-style actions exist" "$WORK/l36r.out" && check refused refused "0030 rollback refuses while turns exist (nothing changed)"; fi
check "$(count l36r "select (select count(*) > 0 from public.assistant_turns)::text || '/' || (to_regprocedure('public.assistant_finish_turn(uuid,text,text,text)') is not null)::text")" "true/true" "after the refusal 0030 and its turns are intact"

echo "== Scenario 37: 0031 Intelligence Center — read-only insights for assistant.audit, rollback"
P31=0031_intelligence_insights
stg_db l37a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30"; do psqlq -d l37a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l37a "$WORK/fp31_before.txt"
psqlq -d l37a -f "$MIG/$P31.sql" >/dev/null && psqlq -d l37a -f "$MIG/$P31.sql" >/dev/null && check ok ok "0031 applies and re-applies cleanly"
check "$(ro l37a "$VER")" OK "verify_0014a answers OK with 0031"
run_suite l37a "$HERE/100_insights.test.sql" 'ALL INSIGHTS TESTS PASSED' "Insights suite (aggregates per status, model, tier, user, events and tools; exact cost; audit only; isolation; no text; bounded period)"
stg_db l37b; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31"; do psqlq -d l37b -f "$MIG/$m.sql" >/dev/null; done
run_suite l37b "$HERE/98_intelligence.test.sql" 'ALL INTELLIGENCE TESTS PASSED' "with 0031: Intelligence suite"
stg_db l37c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31"; do psqlq -d l37c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l37c -f "$HERE/../../rollback/0031_rollback.sql" >"$WORK/l37c.out" 2>&1; then check ok ok "0031 rollback runs"; else head -3 "$WORK/l37c.out"; check failed ok "0031 rollback runs"; fi
fingerprint l37c "$WORK/fp31_after.txt"
if diff -u "$WORK/fp31_before.txt" "$WORK/fp31_after.txt" > "$WORK/fp31.diff"; then check ok ok "after the 0031 rollback the catalog is identical to 0030"
else head -20 "$WORK/fp31.diff"; check different ok "after the 0031 rollback the catalog is identical to 0030"; fi

echo "== Scenario 38: 0032 bank summary for the assistant — bank.view, ledger balance only with accounting.view, isolation, rollback"
P32=0032_assistant_bank_summary
stg_db l38a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31"; do psqlq -d l38a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l38a "$WORK/fp32_before.txt"
psqlq -d l38a -f "$MIG/$P32.sql" >/dev/null && psqlq -d l38a -f "$MIG/$P32.sql" >/dev/null && check ok ok "0032 applies and re-applies cleanly"
check "$(ro l38a "$VER")" OK "verify_0014a answers OK with 0032"
run_suite l38a "$HERE/101_bank_summary.test.sql" 'ALL BANK SUMMARY TESTS PASSED' "Bank summary suite (exact unmatched totals, ledger balance gated by accounting.view, bank.view required, isolation, as-of date, no anon)"
stg_db l38b; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32"; do psqlq -d l38b -f "$MIG/$m.sql" >/dev/null; done
run_suite l38b "$HERE/98_intelligence.test.sql" 'ALL INTELLIGENCE TESTS PASSED' "with 0032: Intelligence suite"
stg_db l38c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32"; do psqlq -d l38c -f "$MIG/$m.sql" >/dev/null; done
run_suite l38c "$HERE/100_insights.test.sql" 'ALL INSIGHTS TESTS PASSED' "with 0032: Insights suite"
stg_db l38d; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32"; do psqlq -d l38d -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l38d -f "$HERE/../../rollback/0032_rollback.sql" >"$WORK/l38d.out" 2>&1; then check ok ok "0032 rollback runs"; else head -3 "$WORK/l38d.out"; check failed ok "0032 rollback runs"; fi
fingerprint l38d "$WORK/fp32_after.txt"
if diff -u "$WORK/fp32_before.txt" "$WORK/fp32_after.txt" > "$WORK/fp32.diff"; then check ok ok "after the 0032 rollback the catalog is identical to 0031"
else head -20 "$WORK/fp32.diff"; check different ok "after the 0032 rollback the catalog is identical to 0031"; fi

echo "== Scenario 39: 0033 Workforce / HR — status, archive, supervisors, documents, patterns, shift changes, rule versions, alerts, concurrency, rollback"
P33=0033_workforce_hr
stg_db l39a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32"; do psqlq -d l39a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l39a "$WORK/fp33_before.txt"
psqlq -d l39a -f "$MIG/$P33.sql" >/dev/null && psqlq -d l39a -f "$MIG/$P33.sql" >/dev/null && check ok ok "0033 applies and re-applies cleanly"
check "$(ro l39a "$VER")" OK "verify_0014a answers OK with 0033"
run_suite l39a "$HERE/102_workforce_hr.test.sql" 'ALL WORKFORCE HR TESTS PASSED' "Workforce HR suite (roles, direct supervisors, isolation, private contacts and documents, archive, plan limits, patterns, shift changes, conflicts, missing punches, rule proposals and versions, exceptions, alerts, sweep, leave)"
for t in "80_workforce:ALL WORKFORCE TESTS PASSED" "82_workforce_kiosk:ALL KIOSK TESTS PASSED" "83_workforce_rules:ALL RULES TESTS PASSED" "94_studio:ALL STUDIO TESTS PASSED" "98_intelligence:ALL INTELLIGENCE TESTS PASSED"; do
  db="l39_${t%%_*}"; stg_db "$db"; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33"; do psqlq -d "$db" -f "$MIG/$m.sql" >/dev/null; done
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0033: ${t%%:*} suite"
done
source "$HERE/103_workforce_hr_race.sh"
stg_db l39r; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33"; do psqlq -d l39r -f "$MIG/$m.sql" >/dev/null; done
check "$(hr_race_apply l39r)" "1|1|RULE_CHANGE_NOT_PENDING" "the same rule change applied twice at once: applied once, one version"
check "$(hr_race_overlap l39r)" "1|1|SHIFT_OVERLAP" "two overlapping shifts scheduled at once: one shift, the other SHIFT_OVERLAP"
check "$(hr_race_generate l39r)" "2|14/14" "a pattern generated twice at once: each shift exactly once"
check "$(hr_race_decide l39r)" "1|approved/0|SHIFT_CHANGE_NOT_PENDING" "approve and reject the same shift change at once: one decision"
check "$(hr_race_leave l39r)" "1|1|LEAVE_OVERLAP" "two overlapping leave requests at once: one request"
stg_db l39c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33"; do psqlq -d l39c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l39c -f "$HERE/../../rollback/0033_rollback.sql" >"$WORK/l39c.out" 2>&1; then check ok ok "0033 rollback runs without HR data"; else head -3 "$WORK/l39c.out"; check failed ok "0033 rollback runs without HR data"; fi
check "$(count l39c "select coalesce((select (not public)::text from storage.buckets where id = 'HR-documents'), 'absent') || '/' || (select count(*) from pg_policies where tablename = 'objects' and policyname like 'ba_hr_documents_%')")" "true/0" \
  "the 0033 rollback KEEPS the HR-documents bucket, private and without policies"
fingerprint l39c "$WORK/fp33_after.txt"
if diff -u "$WORK/fp33_before.txt" "$WORK/fp33_after.txt" > "$WORK/fp33.diff"; then check ok ok "after the 0033 rollback the catalog is identical to 0032"
else head -20 "$WORK/fp33.diff"; check different ok "after the 0033 rollback the catalog is identical to 0032"; fi
if psqlq -d l39r -f "$HERE/../../rollback/0033_rollback.sql" >"$WORK/l39r.out" 2>&1; then check ran refused "0033 rollback with HR data"; else
  grep -q "BA0033 rollback" "$WORK/l39r.out" && check refused refused "0033 rollback refuses while HR data exists (nothing changed)"; fi
check "$(count l39r "select (to_regclass('public.shift_patterns') is not null)::text")" "true" "after the refusal 0033 is intact"

echo "== Scenario 40: 0034 payroll — private pay, Workforce hours, exact cents, approval, ledger, payment, reversal, taxes disabled, concurrency, rollback"
P34=0034_payroll
stg_db l40a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33"; do psqlq -d l40a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l40a "$WORK/fp34_before.txt"
psqlq -d l40a -f "$MIG/$P34.sql" >/dev/null && psqlq -d l40a -f "$MIG/$P34.sql" >/dev/null && check ok ok "0034 applies and re-applies cleanly"
check "$(ro l40a "$VER")" OK "verify_0014a answers OK with 0034 (payroll permissions)"
run_suite l40a "$HERE/104_payroll.test.sql" 'ALL PAYROLL TESTS PASSED' "Payroll suite (pay history and privacy, plan, items, periods, hours verified against the clock, exact cents, paid leave, approval of the previewed version, ledger accrual / payment / reversal, corrections, locks, audit, taxes disabled, overnight split)"
for t in "84_ledger:ALL LEDGER TESTS PASSED" "86_payables:ALL PAYABLES TESTS PASSED" "80_workforce:ALL WORKFORCE TESTS PASSED" "102_workforce_hr:ALL WORKFORCE HR TESTS PASSED" "94_studio:ALL STUDIO TESTS PASSED"; do
  db="l40_${t%%_*}"; stg_db "$db"; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34"; do psqlq -d "$db" -f "$MIG/$m.sql" >/dev/null; done
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0034: ${t%%:*} suite"
done
source "$HERE/105_payroll_race.sh"
stg_db l40r; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34"; do psqlq -d l40r -f "$MIG/$m.sql" >/dev/null; done
check "$(py_race_approve l40r)" "1|1|PAYROLL_ALREADY_APPROVED" "the same run approved twice at once: one approval, one ledger entry"
check "$(py_race_pay l40r)" "1|1|PAYROLL_ALREADY_PAID" "the payment recorded twice at once: one payment entry"
check "$(py_race_create l40r)" "1|1|PAYROLL_PERIOD_EXISTS" "the same period created twice at once: one run"
check "$(py_race_prepare_approve l40r)" "1|draft|PAYROLL_PREVIEW_STALE" "re-prepare and approve at once: the stale approval is refused"
stg_db l40c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34"; do psqlq -d l40c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l40c -f "$HERE/../../rollback/0034_rollback.sql" >"$WORK/l40c.out" 2>&1; then check ok ok "0034 rollback runs without payroll data"; else head -3 "$WORK/l40c.out"; check failed ok "0034 rollback runs without payroll data"; fi
fingerprint l40c "$WORK/fp34_after.txt"
if diff -u "$WORK/fp34_before.txt" "$WORK/fp34_after.txt" > "$WORK/fp34.diff"; then check ok ok "after the 0034 rollback the catalog is identical to 0033"
else head -20 "$WORK/fp34.diff"; check different ok "after the 0034 rollback the catalog is identical to 0033"; fi
if psqlq -d l40r -f "$HERE/../../rollback/0034_rollback.sql" >"$WORK/l40r.out" 2>&1; then check ran refused "0034 rollback with payroll data"; else
  grep -q "BA0034 rollback" "$WORK/l40r.out" && check refused refused "0034 rollback refuses while payroll data exists (nothing changed)"; fi
check "$(count l40r "select (to_regclass('public.payroll_runs') is not null)::text")" "true" "after the refusal 0034 is intact"

echo "== Scenario 41: 0035 CRM — clients and contacts, duplicates, tags, pipeline, opportunities, activities, quote → invoice, receivables, branches, assistant, concurrency, rollback"
P35=0035_crm
stg_db l41a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34"; do psqlq -d l41a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l41a "$WORK/fp35_before.txt"
psqlq -d l41a -f "$MIG/$P35.sql" >/dev/null && psqlq -d l41a -f "$MIG/$P35.sql" >/dev/null && check ok ok "0035 applies and re-applies cleanly"
check "$(ro l41a "$VER")" OK "verify_0014a answers OK with 0035 (CRM permissions)"
run_suite l41a "$HERE/106_crm.test.sql" 'ALL CRM 0035 TESTS PASSED' "CRM 0035 suite (permissions, CRM client fields and value history, duplicates, contacts, tags, pipeline totals, visibility, stages, activities, quote → draft invoice without posting, receivables read, archived clients, branches and scoping, assistant kinds)"
for t in "79_crm:ALL CRM TESTS PASSED" "74_documents_lifecycle:ALL LIFECYCLE TESTS PASSED" "84_ledger:ALL LEDGER TESTS PASSED" "88_receivables:ALL RECEIVABLES TESTS PASSED" "94_studio:ALL STUDIO TESTS PASSED" "98_intelligence:ALL INTELLIGENCE TESTS PASSED" "102_workforce_hr:ALL WORKFORCE HR TESTS PASSED" "104_payroll:ALL PAYROLL TESTS PASSED"; do
  db="l41_${t%%_*}"; stg_db "$db"; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35"; do psqlq -d "$db" -f "$MIG/$m.sql" >/dev/null; done
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0035: ${t%%:*} suite"
done
source "$HERE/107_crm_race.sh"
stg_db l41r; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35"; do psqlq -d l41r -f "$MIG/$m.sql" >/dev/null; done
check "$(cr_race_convert l41r)" "1|1|CRM_QUOTE_ALREADY_CONVERTED" "the same quote converted twice at once: one invoice"
check "$(cr_race_create l41r)" "2|1" "the same opportunity form submitted twice at once: one opportunity, both answered"
check "$(cr_race_move l41r)" "1|won:2|CRM_STALE" "two moves from the same version at once: one applies, the other is stale"
check "$(cr_race_activity l41r)" "2|1" "the same activity submitted twice at once: one activity"
stg_db l41c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35"; do psqlq -d l41c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l41c -f "$HERE/../../rollback/0035_rollback.sql" >"$WORK/l41c.out" 2>&1; then check ok ok "0035 rollback runs without CRM data"; else head -3 "$WORK/l41c.out"; check failed ok "0035 rollback runs without CRM data"; fi
fingerprint l41c "$WORK/fp35_after.txt"
if diff -u "$WORK/fp35_before.txt" "$WORK/fp35_after.txt" > "$WORK/fp35.diff"; then check ok ok "after the 0035 rollback the catalog is identical to 0034"
else head -20 "$WORK/fp35.diff"; check different ok "after the 0035 rollback the catalog is identical to 0034"; fi
if psqlq -d l41r -f "$HERE/../../rollback/0035_rollback.sql" >"$WORK/l41r.out" 2>&1; then check ran refused "0035 rollback with CRM data"; else
  grep -q "BA0035 rollback" "$WORK/l41r.out" && check refused refused "0035 rollback refuses while CRM data exists (nothing changed)"; fi
check "$(count l41r "select (to_regclass('public.crm_opportunities') is not null)::text")" "true" "after the refusal 0035 is intact"

echo "== Scenario 42: 0036 employee access link — check before consuming, replaced vs used links, same account twice, concurrency, rollback"
P36=0036_workforce_access_check
stg_db l42a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35"; do psqlq -d l42a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l42a "$WORK/fp36_before.txt"
psqlq -d l42a -f "$MIG/$P36.sql" >/dev/null && psqlq -d l42a -f "$MIG/$P36.sql" >/dev/null && check ok ok "0036 applies and re-applies cleanly"
check "$(ro l42a "$VER")" OK "verify_0014a answers OK with 0036"
run_suite l42a "$HERE/108_workforce_access.test.sql" 'ALL WORKFORCE ACCESS TESTS PASSED' "employee access suite (the reported «Acceso no válido» reproduced; read-only check; replaced, used, expired, other account; right user, employee and company; revoke)"
for t in "80_workforce:ALL WORKFORCE TESTS PASSED" "102_workforce_hr:ALL WORKFORCE HR TESTS PASSED" "104_payroll:ALL PAYROLL TESTS PASSED"; do
  db="l42_${t%%_*}"; stg_db "$db"; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36"; do psqlq -d "$db" -f "$MIG/$m.sql" >/dev/null; done
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0036: ${t%%:*} suite"
done
# Hosted-Supabase Storage protection (protect_delete trigger, reproduced by 00_supabase_storage_protect.sql):
# the 102 suite must pass on it too, deleting files the way the Storage API does (flag + role + claims),
# and must FAIL if the HR delete policy were permissive (a platform error is never taken as RLS proof).
stg_db l42h; psqlq -d l42h -f "$HERE/00_supabase_storage_protect.sql" >/dev/null; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36"; do psqlq -d l42h -f "$MIG/$m.sql" >/dev/null; done
check "$(count l42h "select count(*) from pg_trigger where tgname in ('protect_objects_delete', 'protect_buckets_delete') and not tgisinternal")" 2 "hosted-like database: Supabase's protect_delete triggers installed"
run_suite l42h "$HERE/102_workforce_hr.test.sql" 'ALL WORKFORCE HR TESTS PASSED' "with the hosted Storage protection: 102_workforce_hr suite"
stg_db l42m; psqlq -d l42m -f "$HERE/00_supabase_storage_protect.sql" >/dev/null; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36"; do psqlq -d l42m -f "$MIG/$m.sql" >/dev/null; done
psqlq -d l42m -c "drop policy ba_hr_documents_delete on storage.objects; create policy ba_hr_documents_delete on storage.objects for delete to authenticated using (bucket_id = 'HR-documents' and public.wf_manages(public.storage_company_id(name)))" >/dev/null
out42m="$(suite l42m "$HERE/102_workforce_hr.test.sql" || true)"
check "$(grep -c "FAIL: through the Storage API: RLS refuses to delete a registered document's file" <<<"$out42m")/$(grep -c 'ALL WORKFORCE HR TESTS PASSED' <<<"$out42m")" "1/0" \
  "mutation (test database only): a permissive HR delete policy is caught by the 102 suite"
# two taps at once on «Vincular y ponchar» (two sessions of the same account): one link, both answered, one event
stg_db l42r; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36"; do psqlq -d l42r -f "$MIG/$m.sql" >/dev/null; done
psqlq -d l42r -c "insert into auth.users (id, email) values ('e1000000-0000-4000-8000-0000000000b1', 'own@race.test'), ('e1000000-0000-4000-8000-0000000000b2', 'juan@race.test');
  insert into public.companies (id, name, created_by) values ('e2000000-0000-4000-8000-0000000000b1', 'Race', 'e1000000-0000-4000-8000-0000000000b1');
  insert into public.company_subscriptions (company_id, stripe_customer_id, stripe_subscription_id, plan, status) values ('e2000000-0000-4000-8000-0000000000b1', 'cus_r', 'sub_r', 'pro', 'active');
  insert into public.memberships (company_id, user_id, role) values ('e2000000-0000-4000-8000-0000000000b1', 'e1000000-0000-4000-8000-0000000000b1', 'owner');
  insert into public.employees (id, company_id, first_name, last_name, email) values ('e5000000-0000-4000-8000-0000000000b1', 'e2000000-0000-4000-8000-0000000000b1', 'Juan', 'Race', 'juan@race.test');" >/dev/null
tok="$(psqlq -d l42r -tA -c "select set_config('request.jwt.claims', '{\"sub\":\"e1000000-0000-4000-8000-0000000000b1\",\"role\":\"authenticated\"}', false); set role authenticated; select public.create_employee_access('e5000000-0000-4000-8000-0000000000b1');" | tail -1)"
claim36() { psqlq -d l42r -tA -c "select set_config('request.jwt.claims', '{\"sub\":\"e1000000-0000-4000-8000-0000000000b2\",\"role\":\"authenticated\"}', false); set role authenticated; select public.claim_employee_access('$tok');" 2>&1 | tail -1; }
claim36 > "$WORK/r36a" & claim36 > "$WORK/r36b" & wait
check "$(cat "$WORK/r36a" "$WORK/r36b" | grep -c '^e5000000-0000-4000-8000-0000000000b1$')|$(count l42r "select count(*) from public.employees where user_id = 'e1000000-0000-4000-8000-0000000000b2'")|$(count l42r "select count(*) from public.workforce_events where action = 'access_linked'")" "2|1|1" \
  "two taps at once: both answered with the employee (no «Acceso no válido»), one link, one event"
stg_db l42c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35"; do psqlq -d l42c -f "$MIG/$m.sql" >/dev/null; done
psqlq -d l42c -f "$MIG/$P36.sql" >/dev/null
if psqlq -d l42c -f "$HERE/../../rollback/0036_rollback.sql" >"$WORK/l42c.out" 2>&1; then check ok ok "0036 rollback runs"; else head -3 "$WORK/l42c.out"; check failed ok "0036 rollback runs"; fi
fingerprint l42c "$WORK/fp36_after.txt"
if diff -u "$WORK/fp36_before.txt" "$WORK/fp36_after.txt" > "$WORK/fp36.diff"; then check ok ok "after the 0036 rollback the catalog is identical to 0035"
else head -20 "$WORK/fp36.diff"; check different ok "after the 0036 rollback the catalog is identical to 0035"; fi

echo "== Scenario 43: rollbacks 0024 / 0028 / 0033 on the hosted Storage protection — buckets kept, no direct delete, re-apply, guards"
UPTO24=("$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24")
UPTO28=("${UPTO24[@]}" "$P25" "$P26" "$P27" "$P28")
UPTO33=("${UPTO28[@]}" "$P29" "$P30" "$P31" "$P32" "$P33")
hosted_db() { local db="$1"; shift; stg_db "$db"; psqlq -d "$db" -f "$HERE/00_supabase_storage_protect.sql" >/dev/null; for m in "$@"; do psqlq -d "$db" -f "$MIG/$m.sql" >/dev/null; done; }
rb() { psqlq -d "$1" -f "$HERE/../../rollback/$2_rollback.sql" >"$WORK/$1.rb" 2>&1; }       # $1 db, $2 0024|0028|0033
bucket_state() { count "$1" "select coalesce((select (not public)::text from storage.buckets where id = '$2'), 'absent') || '/' || (select count(*) from pg_policies where tablename = 'objects' and policyname like '$3') || '/' || (select count(*) from storage.objects where bucket_id = '$2')"; }
for spec in "0024:Finance-attachments:ba_finance_attachments_%:UPTO24:$P24:bills" "0028:Studio-assets:ba_studio_assets_%:UPTO28:$P28:studio_documents" "0033:HR-documents:ba_hr_documents_%:UPTO33:$P33:shift_patterns"; do
  IFS=: read -r n bucket pol upto mig tbl <<<"$spec"; declare -n mlist="$upto"
  db="l43_$n"; hosted_db "$db" "${mlist[@]}"
  # the platform refuses a direct bucket delete here (what the old rollbacks did)
  e="$(psqlq -d "$db" -c "begin; delete from storage.buckets where id = '$bucket'; rollback;" 2>&1 || true)"
  check "$(grep -c 'Direct deletion from storage tables is not allowed' <<<"$e")" 1 "$n: on the hosted protection a direct DELETE on storage.buckets is refused (why the old rollback could not run)"
  if rb "$db" "$n"; then check ok ok "$n rollback completes on the hosted Storage protection"; else head -3 "$WORK/$db.rb"; check failed ok "$n rollback completes on the hosted Storage protection"; fi
  check "$(bucket_state "$db" "$bucket" "$pol")/$(count "$db" "select (to_regclass('public.$tbl') is null)::text")" "true/0/0/true" "$n rollback: module removed; bucket $bucket KEPT private, empty, without policies"
  psqlq -d "$db" -f "$MIG/$mig.sql" >/dev/null && check ok ok "$n re-applies after its rollback (the kept bucket is reused)"
  check "$(bucket_state "$db" "$bucket" "$pol")/$(count "$db" "select (to_regclass('public.$tbl') is not null)::text")" "true/$( [ "$n" = 0028 ] && echo 2 || echo 3 )/0/true" "$n re-applied: tables and the bucket's policies are back, bucket still private"
  # refusals: a file in the bucket; a public bucket (each leaves everything as it was)
  db="l43_${n}f"; hosted_db "$db" "${mlist[@]}"
  psqlq -d "$db" -c "insert into storage.objects (bucket_id, name) values ('$bucket', 'e2000000-0000-4000-8000-000000000001/x/file.pdf')" >/dev/null
  if rb "$db" "$n"; then check ran refused "$n rollback with a file"; else grep -q "BA$n rollback: .*file" "$WORK/$db.rb" && check refused refused "$n rollback refuses while files exist in $bucket"; fi
  check "$(count "$db" "select count(*) from storage.objects where bucket_id = '$bucket'")/$(count "$db" "select (to_regclass('public.$tbl') is not null)::text")" "1/true" "$n: after the refusal the file and the module are intact"
  db="l43_${n}p"; hosted_db "$db" "${mlist[@]}"
  psqlq -d "$db" -c "update storage.buckets set public = true where id = '$bucket'" >/dev/null
  if rb "$db" "$n"; then check ran refused "$n rollback with a public bucket"; else grep -q "BA$n rollback: bucket $bucket is public" "$WORK/$db.rb" && check refused refused "$n rollback refuses while $bucket is public"; fi
  check "$(count "$db" "select (to_regclass('public.$tbl') is not null)::text")" "true" "$n: after the refusal the module is intact"
  unset -n mlist
done
# 0024: the company's own configuration and history are never dropped silently
p43() { local db="l43_24$1"; hosted_db "$db" "${UPTO24[@]}"
  psqlq -d "$db" -c "insert into auth.users (id) values ('e1000000-0000-4000-8000-0000000000fd');
    insert into public.companies (id, name, created_by) values ('e2000000-0000-4000-8000-0000000000fd', 'Config', 'e1000000-0000-4000-8000-0000000000fd');
    select public.payables_ensure('e2000000-0000-4000-8000-0000000000fd');" >/dev/null
  [ -n "$2" ] && psqlq -d "$db" -c "$2" >/dev/null
  echo "$db"; }
db="$(p43 init "")"
if rb "$db" 0024; then check ok ok "0024 rollback: a module that was only initialised (5 default categories, default limits, init history) is removed"; else head -3 "$WORK/$db.rb"; check failed ok "0024 rollback with only the initialisation"; fi
for c in "custom:insert into public.expense_categories (company_id, name, account_id) select 'e2000000-0000-4000-8000-0000000000fd', 'Gasolina', account_id from public.expense_categories limit 1:custom, renamed or archived expense categories" \
         "renamed:update public.expense_categories set name = 'Alquiler local' where name = 'Alquiler':custom, renamed or archived expense categories" \
         "archived:update public.expense_categories set status = 'archived' where name = 'Alquiler':custom, renamed or archived expense categories" \
         "limit:update public.approval_limits set max_cents = 50000 where role = 'admin':approval limits were customised" \
         "member:insert into public.approval_limits (company_id, role, max_cents) values ('e2000000-0000-4000-8000-0000000000fd', 'member', 10000):approval limits were customised" \
         "self:update public.payables_settings set allow_self_approval = true:payables settings were customised" \
         "history:insert into public.vendors (company_id, name) values ('e2000000-0000-4000-8000-0000000000fd', 'Proveedor borrado'); delete from public.vendors where name = 'Proveedor borrado':payables history exists beyond the initialisation" \
         "settings:insert into public.payables_events (company_id, entity, entity_id, action) values ('e2000000-0000-4000-8000-0000000000fd', 'payables_settings', 'x', 'updated'):payables history exists beyond the initialisation"; do
  IFS=: read -r k sql msg <<<"$c"; db="$(p43 "$k" "$sql")"
  if rb "$db" 0024; then check ran refused "0024 rollback with $k"; else grep -q "BA0024 rollback: $msg" "$WORK/$db.rb" && check refused refused "0024 rollback refuses ($k): $msg"; fi
  check "$(count "$db" "select (to_regclass('public.payables_events') is not null)::text || '/' || ((select count(*) from public.expense_categories) >= 5)::text || '/' || ((select count(*) from public.payables_events) >= 6)::text || '/' || (select count(*) from storage.buckets where id = 'Finance-attachments')")" "true/true/true/1" \
    "0024 ($k): after the refusal the categories, history and bucket are intact"
done

echo "== Scenario 44: 0037 Document Studio branches — set on drafts, scoping, merge data, snapshot, numbering {SUC}, rollback"
P37=0037_studio_branches
stg_db l44a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36"; do psqlq -d l44a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l44a "$WORK/fp37_before.txt"
psqlq -d l44a -f "$MIG/$P37.sql" >/dev/null && psqlq -d l44a -f "$MIG/$P37.sql" >/dev/null && check ok ok "0037 applies and re-applies cleanly"
check "$(ro l44a "$VER")" OK "verify_0014a answers OK with 0037"
run_suite l44a "$HERE/110_studio_branches.test.sql" 'ALL STUDIO BRANCH TESTS PASSED' "Studio branches suite (draft only, same company, active, branch scoping, merge data, snapshot, {SUC} numbering, locked when issued, history)"
for t in "94_studio:ALL STUDIO TESTS PASSED" "106_crm:ALL CRM 0035 TESTS PASSED"; do
  db="l44_${t%%_*}"; stg_db "$db"; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37"; do psqlq -d "$db" -f "$MIG/$m.sql" >/dev/null; done
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0037: ${t%%:*} suite"
done
stg_db l44c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36"; do psqlq -d l44c -f "$MIG/$m.sql" >/dev/null; done; psqlq -d l44c -f "$MIG/$P37.sql" >/dev/null
if psqlq -d l44c -f "$HERE/../../rollback/0037_rollback.sql" >"$WORK/l44c.out" 2>&1; then check ok ok "0037 rollback runs without branch data"; else head -3 "$WORK/l44c.out"; check failed ok "0037 rollback runs without branch data"; fi
fingerprint l44c "$WORK/fp37_after.txt"
if diff -u "$WORK/fp37_before.txt" "$WORK/fp37_after.txt" > "$WORK/fp37.diff"; then check ok ok "after the 0037 rollback the catalog is identical to 0036"
else head -20 "$WORK/fp37.diff"; check different ok "after the 0037 rollback the catalog is identical to 0036"; fi
if psqlq -d l44a -f "$HERE/../../rollback/0037_rollback.sql" >"$WORK/l44a.out" 2>&1; then check ran refused "0037 rollback with branch data"; else
  grep -q "BA0037 rollback" "$WORK/l44a.out" && check refused refused "0037 rollback refuses while Studio documents have a branch (nothing changed)"; fi
check "$(count l44a "select (to_regprocedure('public.studio_set_branch(uuid,uuid)') is not null)::text")" "true" "after the refusal 0037 is intact"

echo "== Scenario 45: 0038 Document Studio collections and payments — letters, vouchers, expense links, ageing, traceability, no new money, rollback"
P38=0038_studio_finance
stg_db l45a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37"; do psqlq -d l45a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l45a "$WORK/fp38_before.txt"
psqlq -d l45a -f "$MIG/$P38.sql" >/dev/null && psqlq -d l45a -f "$MIG/$P38.sql" >/dev/null && check ok ok "0038 applies and re-applies cleanly"
check "$(ro l45a "$VER")" OK "verify_0014a answers OK with 0038"
run_suite l45a "$HERE/112_studio_finance.test.sql" 'ALL STUDIO FINANCE TESTS PASSED' "Studio finance suite (collection letter CC, payment voucher CP, expense links, ageing, permissions, traceability, no new financial records)"
for t in "94_studio:ALL STUDIO TESTS PASSED" "110_studio_branches:ALL STUDIO BRANCH TESTS PASSED" "86_payables:ALL PAYABLES TESTS PASSED" "88_receivables:ALL RECEIVABLES TESTS PASSED"; do
  db="l45_${t%%_*}"; stg_db "$db"; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38"; do psqlq -d "$db" -f "$MIG/$m.sql" >/dev/null; done
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0038: ${t%%:*} suite"
done
stg_db l45c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37"; do psqlq -d l45c -f "$MIG/$m.sql" >/dev/null; done; psqlq -d l45c -f "$MIG/$P38.sql" >/dev/null
if psqlq -d l45c -f "$HERE/../../rollback/0038_rollback.sql" >"$WORK/l45c.out" 2>&1; then check ok ok "0038 rollback runs without Studio finance data"; else head -3 "$WORK/l45c.out"; check failed ok "0038 rollback runs without Studio finance data"; fi
fingerprint l45c "$WORK/fp38_after.txt"
if diff -u "$WORK/fp38_before.txt" "$WORK/fp38_after.txt" > "$WORK/fp38.diff"; then check ok ok "after the 0038 rollback the catalog is identical to 0037"
else head -20 "$WORK/fp38.diff"; check different ok "after the 0038 rollback the catalog is identical to 0037"; fi
if psqlq -d l45a -f "$HERE/../../rollback/0038_rollback.sql" >"$WORK/l45a.out" 2>&1; then check ran refused "0038 rollback with data"; else
  grep -q "BA0038 rollback" "$WORK/l45a.out" && check refused refused "0038 rollback refuses while letters, vouchers or expense links exist (nothing changed)"; fi
check "$(count l45a "select (to_regprocedure('public.studio_set_finance_link(uuid,uuid,uuid)') is not null)::text")" "true" "after the refusal 0038 is intact"
stg_db l45d; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38"; do psqlq -d l45d -f "$MIG/$m.sql" >/dev/null; done
psqlq -d l45d -c "insert into auth.users (id, email) values ('fd000000-0000-4000-8000-0000000000a1', 'aging@l45d.test'); insert into public.companies (id, name, created_by) values ('fd000000-0000-4000-8000-000000000001', 'Antiguedad', 'fd000000-0000-4000-8000-0000000000a1'); insert into public.studio_templates (company_id, kind, name, content) values ('fd000000-0000-4000-8000-000000000001', 'account_statement', 'Con antiguedad', '{\"v\": 1, \"blocks\": [{\"type\": \"aging\"}]}')" >/dev/null
if psqlq -d l45d -f "$HERE/../../rollback/0038_rollback.sql" >"$WORK/l45d.out" 2>&1; then check ran refused "0038 rollback with an ageing block"; else
  grep -q "BA0038 rollback" "$WORK/l45d.out" && check refused refused "0038 rollback refuses while a template uses the new expense/ageing blocks (the 0028 validator would reject it)"; fi

echo "== Scenario 46: 0039 catalog of products and services — codes, prices in cents, versions, archive, history, permissions, rollback"
P39=0039_catalog
stg_db l46a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38"; do psqlq -d l46a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l46a "$WORK/fp39_before.txt"
psqlq -d l46a -f "$MIG/$P39.sql" >/dev/null && psqlq -d l46a -f "$MIG/$P39.sql" >/dev/null && check ok ok "0039 applies and re-applies cleanly"
check "$(ro l46a "$VER")" OK "verify_0014a answers OK with 0039"
run_suite l46a "$HERE/114_catalog.test.sql" 'ALL CATALOG TESTS PASSED' "catalog suite (codes, cents, own tax rate, optimistic version, archive / restore, history, members read only, other companies, no direct writes, no deletes)"
for t in "94_studio:ALL STUDIO TESTS PASSED" "112_studio_finance:ALL STUDIO FINANCE TESTS PASSED"; do
  db="l46_${t%%_*}"; stg_db "$db"; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39"; do psqlq -d "$db" -f "$MIG/$m.sql" >/dev/null; done
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0039: ${t%%:*} suite"
done
stg_db l46c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39"; do psqlq -d l46c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l46c -f "$HERE/../../rollback/0039_rollback.sql" >"$WORK/l46c.out" 2>&1; then check ok ok "0039 rollback runs on an empty catalog"; else head -3 "$WORK/l46c.out"; check failed ok "0039 rollback runs on an empty catalog"; fi
fingerprint l46c "$WORK/fp39_after.txt"
if diff -u "$WORK/fp39_before.txt" "$WORK/fp39_after.txt" > "$WORK/fp39.diff"; then check ok ok "after the 0039 rollback the catalog is identical to 0038"
else head -20 "$WORK/fp39.diff"; check different ok "after the 0039 rollback the catalog is identical to 0038"; fi
if psqlq -d l46a -f "$HERE/../../rollback/0039_rollback.sql" >"$WORK/l46a.out" 2>&1; then check ran refused "0039 rollback with items"; else
  grep -q "BA0039 rollback" "$WORK/l46a.out" && check refused refused "0039 rollback refuses while the catalog has items (nothing changed)"; fi
check "$(count l46a "select count(*) from public.catalog_items")" "2" "after the refusal every item is still there"

echo "== Scenario 47: 0040 assistant S4 — Studio finance proposals (collection letter, payment voucher), permissions, rollback"
P40=0040_assistant_finance
stg_db l47a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39"; do psqlq -d l47a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l47a "$WORK/fp40_before.txt"
psqlq -d l47a -f "$MIG/$P40.sql" >/dev/null && psqlq -d l47a -f "$MIG/$P40.sql" >/dev/null && check ok ok "0040 applies and re-applies cleanly"
check "$(ro l47a "$VER")" OK "verify_0014a answers OK with 0040"
run_suite l47a "$HERE/116_assistant_finance.test.sql" 'ALL ASSISTANT FINANCE TESTS PASSED' "assistant finance proposals suite (own open turn, Studio + module permissions, unknown kinds refused, drafts only, no money written)"
for t in "98_intelligence:ALL INTELLIGENCE TESTS PASSED" "106_crm:ALL CRM 0035 TESTS PASSED"; do
  db="l47_${t%%_*}"; stg_db "$db"; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40"; do psqlq -d "$db" -f "$MIG/$m.sql" >/dev/null; done
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0040: ${t%%:*} suite"
done
stg_db l47c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40"; do psqlq -d l47c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l47c -f "$HERE/../../rollback/0040_rollback.sql" >"$WORK/l47c.out" 2>&1; then check ok ok "0040 rollback runs without its proposals"; else head -3 "$WORK/l47c.out"; check failed ok "0040 rollback runs without its proposals"; fi
fingerprint l47c "$WORK/fp40_after.txt"
if diff -u "$WORK/fp40_before.txt" "$WORK/fp40_after.txt" > "$WORK/fp40.diff"; then check ok ok "after the 0040 rollback the catalog is identical to 0039"
else head -20 "$WORK/fp40.diff"; check different ok "after the 0040 rollback the catalog is identical to 0039"; fi
if psqlq -d l47a -f "$HERE/../../rollback/0040_rollback.sql" >"$WORK/l47a.out" 2>&1; then check ran refused "0040 rollback with proposals"; else
  grep -q "BA0040 rollback" "$WORK/l47a.out" && check refused refused "0040 rollback refuses while its proposals exist (nothing changed)"; fi

echo "== Scenario 48: 0041 advanced Document Studio — typefaces, formatting as content, versions, assistant draft edits, rollback"
P41=0041_studio_advanced
stg_db l48a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40"; do psqlq -d l48a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l48a "$WORK/fp41_before.txt"
psqlq -d l48a -f "$MIG/$P41.sql" >/dev/null && psqlq -d l48a -f "$MIG/$P41.sql" >/dev/null && check ok ok "0041 applies and re-applies cleanly"
check "$(ro l48a "$VER")" OK "verify_0014a answers OK with 0041"
run_suite l48a "$HERE/118_studio_advanced.test.sql" 'ALL STUDIO ADVANCED TESTS PASSED' "Studio advanced suite (nine typefaces in documents and identity, formatting stored as content, versions, assistant draft-edit proposals, no money written)"
for t in "94_studio:ALL STUDIO TESTS PASSED" "110_studio_branches:ALL STUDIO BRANCH TESTS PASSED" "112_studio_finance:ALL STUDIO FINANCE TESTS PASSED" "116_assistant_finance:ALL ASSISTANT FINANCE TESTS PASSED"; do
  db="l48_${t%%_*}"; stg_db "$db"; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41"; do psqlq -d "$db" -f "$MIG/$m.sql" >/dev/null; done
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0041: ${t%%:*} suite"
done
stg_db l48c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41"; do psqlq -d l48c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l48c -f "$HERE/../../rollback/0041_rollback.sql" >"$WORK/l48c.out" 2>&1; then check ok ok "0041 rollback runs while nothing uses it"; else head -3 "$WORK/l48c.out"; check failed ok "0041 rollback runs while nothing uses it"; fi
fingerprint l48c "$WORK/fp41_after.txt"
if diff -u "$WORK/fp41_before.txt" "$WORK/fp41_after.txt" > "$WORK/fp41.diff"; then check ok ok "after the 0041 rollback the catalog is identical to 0040"
else head -20 "$WORK/fp41.diff"; check different ok "after the 0041 rollback the catalog is identical to 0040"; fi
if psqlq -d l48a -f "$HERE/../../rollback/0041_rollback.sql" >"$WORK/l48a.out" 2>&1; then check ran refused "0041 rollback while new typefaces are used"; else
  grep -q "BA0041 rollback" "$WORK/l48a.out" && check refused refused "0041 rollback refuses while documents use the new typefaces (nothing changed)"; fi

echo "== Scenario 49: 0042 banking — connections, signed syncs and webhooks, deposits applied to invoices, receipts, branches, rollback"
P42=0042_banking
stg_db l49a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41"; do psqlq -d l49a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l49a "$WORK/fp42_before.txt"
psqlq -d l49a -f "$MIG/$P42.sql" >/dev/null && psqlq -d l49a -f "$MIG/$P42.sql" >/dev/null && check ok ok "0042 applies and re-applies cleanly"
check "$(ro l49a "$VER")" OK "verify_0014a answers OK with 0042"
run_suite l49a "$HERE/120_banking.test.sql" 'ALL BANKING TESTS PASSED' "Banking suite (encrypted provider tokens, signed idempotent syncs and webhooks, deposits split / partial / several per invoice with human decisions and no duplicates, branches, receipt captures in a private bucket, isolation)"
for t in "90_bank:ALL BANK TESTS PASSED" "86_payables:ALL PAYABLES TESTS PASSED" "88_receivables:ALL RECEIVABLES TESTS PASSED" "101_bank_summary:ALL BANK SUMMARY TESTS PASSED"; do
  db="l49_${t%%_*}"; stg_db "$db"; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42"; do psqlq -d "$db" -f "$MIG/$m.sql" >/dev/null; done
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0042: ${t%%:*} suite"
done
stg_db l49c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42"; do psqlq -d l49c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l49c -f "$HERE/../../rollback/0042_rollback.sql" >"$WORK/l49c.out" 2>&1; then check ok ok "0042 rollback runs while nothing uses it"; else head -3 "$WORK/l49c.out"; check failed ok "0042 rollback runs while nothing uses it"; fi
fingerprint l49c "$WORK/fp42_after.txt"
if diff -u "$WORK/fp42_before.txt" "$WORK/fp42_after.txt" > "$WORK/fp42.diff"; then check ok ok "after the 0042 rollback the catalog is identical to 0041"
else head -20 "$WORK/fp42.diff"; check different ok "after the 0042 rollback the catalog is identical to 0041"; fi
if psqlq -d l49a -f "$HERE/../../rollback/0042_rollback.sql" >"$WORK/l49a.out" 2>&1; then check ran refused "0042 rollback while banking data exists"; else
  grep -q "BA0042 rollback" "$WORK/l49a.out" && check refused refused "0042 rollback refuses while connections, deposit applications or receipts exist (nothing changed)"; fi

echo "== Scenario 50: 0043 inventory — barcodes, movement ledger, purchasing, transfers, counts, valuation, replenishment, races, rollback"
P43=0043_inventory
stg_db l50a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42"; do psqlq -d l50a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l50a "$WORK/fp43_before.txt"
psqlq -d l50a -f "$MIG/$P43.sql" >/dev/null && psqlq -d l50a -f "$MIG/$P43.sql" >/dev/null && check ok ok "0043 applies and re-applies cleanly"
check "$(ro l50a "$VER")" OK "verify_0014a answers OK with 0043"
run_suite l50a "$HERE/122_inventory.test.sql" 'ALL INVENTORY TESTS PASSED' "Inventory suite (check digits, one code per product, lookup, ledger without negatives, idempotency, approvals, corrections, purchase orders with partial receipts and the vendor bill, transfers in transit, counts, reservations, average and FIFO cost, revaluation, replenishment data, branch scope, isolation)"
for t in "114_catalog:ALL CATALOG TESTS PASSED" "86_payables:ALL PAYABLES TESTS PASSED" "120_banking:ALL BANKING TESTS PASSED" "112_studio_finance:ALL STUDIO FINANCE TESTS PASSED"; do
  db="l50_${t%%_*}"; stg_db "$db"; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42" "$P43"; do psqlq -d "$db" -f "$MIG/$m.sql" >/dev/null; done
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0043: ${t%%:*} suite"
done
source "$HERE/123_inventory_race.sh"
stg_db l50r; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42" "$P43"; do psqlq -d l50r -f "$MIG/$m.sql" >/dev/null; done
check "$(iv_race_sales l50r)" "1|INVENTORY_INSUFFICIENT,|4.000" "two sales of 6 against 10 at once: one refused, stock 4 (never negative)"
check "$(iv_race_same_request l50r)" "2||7.000|1" "the same sale submitted twice at once: one movement"
check "$(iv_race_barcode l50r)" "1|BARCODE_TAKEN,|1" "the same barcode given to two products at once: one owner"
check "$(iv_race_transfer l50r)" "1|TRANSFER_TRANSITION_INVALID,|6.000" "the same transfer dispatched twice at once: stock leaves once"
check "$(iv_race_receive l50r)" "1|PO_OVER_RECEIPT,|4.000" "two deliveries of 4 on an order of 5 at once: one refused"
stg_db l50c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42" "$P43"; do psqlq -d l50c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l50c -f "$HERE/../../rollback/0043_rollback.sql" >"$WORK/l50c.out" 2>&1; then check ok ok "0043 rollback runs while nothing uses it"; else head -3 "$WORK/l50c.out"; check failed ok "0043 rollback runs while nothing uses it"; fi
fingerprint l50c "$WORK/fp43_after.txt"
if diff -u "$WORK/fp43_before.txt" "$WORK/fp43_after.txt" > "$WORK/fp43.diff"; then check ok ok "after the 0043 rollback the catalog is identical to 0042"
else head -20 "$WORK/fp43.diff"; check different ok "after the 0043 rollback the catalog is identical to 0042"; fi
if psqlq -d l50a -f "$HERE/../../rollback/0043_rollback.sql" >"$WORK/l50a.out" 2>&1; then check ran refused "0043 rollback while inventory data exists"; else
  grep -q "BA0043 rollback" "$WORK/l50a.out" && check refused refused "0043 rollback refuses while stock movements, orders or barcodes exist (nothing changed)"; fi

echo "== Scenario 51: 0044 point of sale — registers, shifts, sales, discounts, voids, refunds, integrations, settlements, reports, races, rollback"
P44=0044_pos
stg_db l51a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42" "$P43"; do psqlq -d l51a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l51a "$WORK/fp44_before.txt"
psqlq -d l51a -f "$MIG/$P44.sql" >/dev/null && psqlq -d l51a -f "$MIG/$P44.sql" >/dev/null && check ok ok "0044 applies and re-applies cleanly"
check "$(ro l51a "$VER")" OK "verify_0014a answers OK with 0044"
run_suite l51a "$HERE/124_pos.test.sql" 'ALL POS TESTS PASSED' "POS suite (server pricing and taxes, shifts and the drawer, approvals and supervisor codes, stock once per line, voids and refunds as compensations, ledger, immutability, signed webhooks and syncs, out-of-order and duplicate events, validation before stock, CSV, settlements reconciled with the bank, reports, branch scope, isolation)"
for t in "122_inventory:ALL INVENTORY TESTS PASSED" "120_banking:ALL BANKING TESTS PASSED" "114_catalog:ALL CATALOG TESTS PASSED" "84_ledger:ALL LEDGER TESTS PASSED" "86_payables:ALL PAYABLES TESTS PASSED" "112_studio_finance:ALL STUDIO FINANCE TESTS PASSED" "118_studio_advanced:ALL STUDIO ADVANCED TESTS PASSED" "98_intelligence:ALL INTELLIGENCE TESTS PASSED" "101_bank_summary:ALL BANK SUMMARY TESTS PASSED" "116_assistant_finance:ALL ASSISTANT FINANCE TESTS PASSED"; do
  db="l51_${t%%_*}"; stg_db "$db"; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42" "$P43" "$P44"; do psqlq -d "$db" -f "$MIG/$m.sql" >/dev/null; done
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0044: ${t%%:*} suite"
done
source "$HERE/125_pos_race.sh"
stg_db l51r; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42" "$P43" "$P44"; do psqlq -d l51r -f "$MIG/$m.sql" >/dev/null; done
check "$(ps_race_sales l51r)" "1|POS_STOCK_UNAVAILABLE,|4.000" "two cashiers sell 6 of the last 10 at once: one refused, stock 4 (never negative)"
check "$(ps_race_same_sale l51r)" "2||7.000|1" "the same sale submitted twice at once: one sale, one outflow"
check "$(ps_race_refund l51r)" "1|POS_REFUND_NOT_ALLOWED,|10.000|1" "two full refunds of the same sale at once: one refund"
check "$(ps_race_external l51r)" "2||8.000|1" "the same provider order from a webhook and a sync at once: one sale, one outflow"
check "$(ps_race_shift l51r)" "1|POS_SHIFT_ALREADY_OPEN,|1" "two shifts opened on the same register at once: one"
stg_db l51c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42" "$P43" "$P44"; do psqlq -d l51c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l51c -f "$HERE/../../rollback/0044_rollback.sql" >"$WORK/l51c.out" 2>&1; then check ok ok "0044 rollback runs while nothing uses it"; else head -3 "$WORK/l51c.out"; check failed ok "0044 rollback runs while nothing uses it"; fi
fingerprint l51c "$WORK/fp44_after.txt"
if diff -u "$WORK/fp44_before.txt" "$WORK/fp44_after.txt" > "$WORK/fp44.diff"; then check ok ok "after the 0044 rollback the catalog is identical to 0043"
else head -20 "$WORK/fp44.diff"; check different ok "after the 0044 rollback the catalog is identical to 0043"; fi
stg_db l51d; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42" "$P43" "$P44"; do psqlq -d l51d -f "$MIG/$m.sql" >/dev/null; done; ps_race_setup l51d
if psqlq -d l51d -f "$HERE/../../rollback/0044_rollback.sql" >"$WORK/l51d.out" 2>&1; then check ran refused "0044 rollback while POS data exists"; else
  grep -q "BA0044 rollback" "$WORK/l51d.out" && check refused refused "0044 rollback refuses while registers, shifts, sales or integrations exist (nothing changed)"; fi

echo "== Scenario 52: S9 whole platform 0001–0045 — every current module suite together, cross-module flows, multi-tenant sweep, 0045 rollback"
P45=0045_platform_stabilization
stg_db l52a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42" "$P43" "$P44"; do psqlq -d l52a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l52a "$WORK/fp45_before.txt"
psqlq -d l52a -f "$MIG/$P45.sql" >/dev/null && psqlq -d l52a -f "$MIG/$P45.sql" >/dev/null && check ok ok "0045 applies and re-applies cleanly"
check "$(ro l52a "$VER")" OK "verify_0014a answers OK with 0045"
run_suite l52a "$HERE/126_platform_flows.test.sql" 'ALL PLATFORM FLOW TESTS PASSED' "Platform flows (sign-up → company → issued invoice with its snapshot → ledger; product → POS sale → refund; purchase → receipt → POS → bill → bank; invoice → deposit → reconciliation; plan limits; statements from the ledger; multi-tenant sweep over every table; branch scope)"
stg_db l52p; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42" "$P43" "$P44" "$P45"; do psqlq -d l52p -f "$MIG/$m.sql" >/dev/null; done
run_suite l52p "$HERE/127_pagination.test.sql" 'ALL PAGINATION TESTS PASSED' "Page boundaries (999 / 1 000 / 1 001 / 2 500 rows) of the paged reads: receivables, aging, ledger activity in its own order, inventory levels — no row lost or repeated, totals identical"
# every current module suite on the complete stack (stage-bound suites are run in their own scenarios:
# 73 / 74 count permissions at their stage, 96 is the 0029 assistant before 0030, 20 / 21 / 30 / 50 / 60 chain earlier files)
for t in "10_rls_business:ALL RLS TESTS PASSED" "76_billing_hardening:ALL BILLING HARDENING TESTS PASSED" "77_plan_features:ALL PLAN FEATURE TESTS PASSED" "78_team:ALL TEAM TESTS PASSED" \
         "79_crm:ALL CRM TESTS PASSED" "80_workforce:ALL WORKFORCE TESTS PASSED" "82_workforce_kiosk:ALL KIOSK TESTS PASSED" "83_workforce_rules:ALL RULES TESTS PASSED" \
         "84_ledger:ALL LEDGER TESTS PASSED" "86_payables:ALL PAYABLES TESTS PASSED" "88_receivables:ALL RECEIVABLES TESTS PASSED" "90_bank:ALL BANK TESTS PASSED" \
         "92_statements:ALL STATEMENTS TESTS PASSED" "94_studio:ALL STUDIO TESTS PASSED" "98_intelligence:ALL INTELLIGENCE TESTS PASSED" "100_insights:ALL INSIGHTS TESTS PASSED" \
         "101_bank_summary:ALL BANK SUMMARY TESTS PASSED" "102_workforce_hr:ALL WORKFORCE HR TESTS PASSED" "104_payroll:ALL PAYROLL TESTS PASSED" "106_crm:ALL CRM 0035 TESTS PASSED" \
         "108_workforce_access:ALL WORKFORCE ACCESS TESTS PASSED" "110_studio_branches:ALL STUDIO BRANCH TESTS PASSED" "112_studio_finance:ALL STUDIO FINANCE TESTS PASSED" \
         "114_catalog:ALL CATALOG TESTS PASSED" "116_assistant_finance:ALL ASSISTANT FINANCE TESTS PASSED" "118_studio_advanced:ALL STUDIO ADVANCED TESTS PASSED" \
         "120_banking:ALL BANKING TESTS PASSED" "122_inventory:ALL INVENTORY TESTS PASSED" "124_pos:ALL POS TESTS PASSED"; do
  db="l52_${t%%_*}"; stg_db "$db"; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42" "$P43" "$P44" "$P45"; do psqlq -d "$db" -f "$MIG/$m.sql" >/dev/null; done
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0001–0045: ${t%%:*} suite"
done
stg_db l52c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42" "$P43" "$P44" "$P45"; do psqlq -d l52c -f "$MIG/$m.sql" >/dev/null; done
if psqlq -d l52c -f "$HERE/../../rollback/0045_rollback.sql" >"$WORK/l52c.out" 2>&1; then check ok ok "0045 rollback runs"; else head -3 "$WORK/l52c.out"; check failed ok "0045 rollback runs"; fi
fingerprint l52c "$WORK/fp45_after.txt"
if diff -u "$WORK/fp45_before.txt" "$WORK/fp45_after.txt" > "$WORK/fp45.diff"; then check ok ok "after the 0045 rollback the catalog is identical to 0044"
else head -20 "$WORK/fp45.diff"; check different ok "after the 0045 rollback the catalog is identical to 0044"; fi
if psqlq -d l52a -f "$HERE/../../rollback/0045_rollback.sql" >"$WORK/l52a.out" 2>&1; then check ran refused "0045 rollback while an account deletion request is pending"; else
  grep -q "BA0045 rollback" "$WORK/l52a.out" && check refused refused "0045 rollback refuses while an account deletion request is pending (nothing changed)"; fi

echo "== Scenario 53: PRODUCTION rehearsal — the inspected production shape with legacy data, 0005 → 0045 in ORDER"
# The path a Production migration would take (docs/PRODUCTION_MIGRATION_PLAN.md): the inspected schema (old policies,
# grants, can_edit_company_profile), data written by the current app, then every migration in apply-migrations.sh ORDER.
PROD_ORDER=$(sed -n '/^ORDER=(/,/^)/p' "$HERE/../../../scripts/staging/apply-migrations.sh" | grep -oE '[0-9]{4}[a-z]?_[a-z0-9_]+' | sed -n '/^0005_security_baseline$/,$p')
base p53
psqlq -d p53 -f "$HERE/53_production_legacy_seed.sql" >/dev/null && check ok ok "legacy data of the current app loaded on the inspected shape"
legacy="select (select count(*) from public.companies)||'/'||(select count(*) from public.memberships)||'/'||(select count(*) from public.clients)||'/'||(select count(*) from public.documents)||'/'||(select count(*) from public.payments)||'/'||(select sum(total) from public.documents)||'/'||(select string_agg(document_number, ',' order by document_number) from public.documents)"
legacy_before="$(count p53 "$legacy")"
applied_all=ok
for m in $PROD_ORDER; do psqlq -d p53 -f "$MIG/$m.sql" >/dev/null || { applied_all="failed at $m"; break; }; done
check "$applied_all" ok "all $(wc -w <<<"$PROD_ORDER") migrations 0005 → 0045 apply on the production shape with data, in ORDER"
check "$(ro p53 "$HERE/../../inspect/inspect_migration_state.sql" | grep -E '^00([0-3][0-9]|4[0-5])' | grep -vc '|applied|')" 0 "every migration 0005–0045 detected as applied (0008 included: the production function exists)"
check "$(ro p53 "$HERE/../../inspect/inspect_migration_state.sql" | grep -E '^00(4[6-9]|5[0-3])_' | grep -c '|not applied|')" 8 "0046–0053 detected as not applied (phase 3 not run)"
check "$(ro p53 "$VER")" OK "verify_0014a answers OK on the migrated production shape"
check "$(count p53 'select count(*) from public.role_permissions')" 153 "permission matrix: 153 rows (as Staging after 0045)"
check "$(count p53 "$legacy")" "$legacy_before" "legacy companies, members, clients, documents, payments, totals and numbers unchanged"
check "$(count p53 "select count(*) from public.payments where created_by is not null")" 1 "the legacy payment keeps who recorded it"
reapply=ok; for m in $PROD_ORDER; do psqlq -d p53 -f "$MIG/$m.sql" >/dev/null || { reapply="failed at $m"; break; }; done
check "$reapply" ok "re-running the whole sequence changes nothing (each migration is idempotent: a retry is safe)"
# company without a subscription (RUNBOOK §9.0): can read, cannot create clients; with an active one it can
# all output (stderr arrives before the buffered stdout); the caller picks what it needs
asuser() { psqlq -d p53 -tA -c "begin; set local role authenticated; select set_config('request.jwt.claims', '{\"sub\":\"$1\",\"role\":\"authenticated\"}', true) is not null; $2; rollback;" 2>&1 || true; }
check "$(asuser c5300000-0000-4000-8000-000000000003 "select 'docs=' || count(*) from public.documents" | grep -o 'docs=[0-9]*')" docs=1 "a company without subscription still reads its documents"
check "$(asuser c5300000-0000-4000-8000-000000000003 "insert into public.clients (company_id, name) values ('c5310000-0000-4000-8000-000000000002', 'Nuevo') returning 'inserted'" | grep -o 'BILLING_INACTIVE\|inserted')" BILLING_INACTIVE "… and cannot create clients until it subscribes (the §9.0 decision)"
check "$(asuser c5300000-0000-4000-8000-000000000001 "insert into public.clients (company_id, name) values ('c5310000-0000-4000-8000-000000000001', 'Nuevo') returning 'inserted'" | grep -o 'BILLING_INACTIVE\|inserted')" inserted "a company with an active subscription keeps creating clients"
check "$(asuser c5300000-0000-4000-8000-000000000003 "select 'seen=' || count(*) from public.clients where company_id = 'c5310000-0000-4000-8000-000000000001'" | grep -o 'seen=[0-9]*')" seen=0 "isolation: the other company sees none of its clients"
run_suite p53 "$HERE/10_rls_business.test.sql" 'ALL RLS TESTS PASSED' "RLS suite on the migrated production shape"
run_suite p53 "$HERE/126_platform_flows.test.sql" 'ALL PLATFORM FLOW TESTS PASSED' "platform flows on the migrated production shape (alongside the legacy companies)"

echo "== Scenario 54: global assistant Phase 1 — 0046 action registry (LOCAL DRAFT in supabase/drafts: in no staging / production script)"
P46=0046_assistant_action_kinds; DRAFTS="$MIG"; RBK="$HERE/../../rollback"   # 0046–0053: promoted (gated) into supabase/migrations + supabase/rollback
check "$(grep -cx "  0046_[a-z0-9_]*" "$HERE/../../../scripts/staging/apply-migrations.sh")/$(bash -c 'source "$1/scripts/production/lib.sh"; prod_order' _ "$HERE/../../.." | grep -c "^0046")/$(bash -c 'source "$1/scripts/production/lib.sh"; is_phase3 "$(prod_order | grep "^0046")" && echo 3' _ "$HERE/../../..")/$(ls "$MIG" | grep -c '^0046')/$(ls "$RBK" | grep -c '^0046_rollback')" 1/1/3/1/1 "0046 is in Staging ORDER once (gated: applied only when approved), in the Production order once as phase 3 (gated by PHASE3_APPROVED), in supabase/migrations with its rollback"
stg_db l54a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42" "$P43" "$P44" "$P45"; do psqlq -d l54a -f "$MIG/$m.sql" >/dev/null; done; fingerprint l54a "$WORK/fp46_before.txt"
psqlq -d l54a -f "$DRAFTS/$P46.sql" >/dev/null && psqlq -d l54a -f "$DRAFTS/$P46.sql" >/dev/null && check ok ok "0046 applies and re-applies cleanly on 0001–0045"
check "$(ro l54a "$VER")" OK "verify_0014a answers OK with 0046"
run_suite l54a "$HERE/128_assistant_action_kinds.test.sql" 'ALL ASSISTANT ACTION KINDS TESTS PASSED' "Action registry (six kinds of 0041 unchanged; level, permissions and kind from the registry; write / important / disabled / unknown kinds refused; level 5 cannot be registered; not reachable from the API)"
# (106_crm is not repeated here: one of its assertions reads the CHECK constraint of 0035 by name, which 0046 replaces
#  by a foreign key on purpose; proposing CRM notes / tasks with 0046 is asserted by suite 128 and the CRM e2e)
for t in "98_intelligence:ALL INTELLIGENCE TESTS PASSED" "116_assistant_finance:ALL ASSISTANT FINANCE TESTS PASSED" "118_studio_advanced:ALL STUDIO ADVANCED TESTS PASSED" \
         "126_platform_flows:ALL PLATFORM FLOW TESTS PASSED"; do
  db="l54_${t%%_*}"; stg_db "$db"; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42" "$P43" "$P44" "$P45"; do psqlq -d "$db" -f "$MIG/$m.sql" >/dev/null; done; psqlq -d "$db" -f "$DRAFTS/$P46.sql" >/dev/null
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0001–0046: ${t%%:*} suite (unchanged behaviour)"
done
stg_db l54c; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42" "$P43" "$P44" "$P45"; do psqlq -d l54c -f "$MIG/$m.sql" >/dev/null; done; psqlq -d l54c -f "$DRAFTS/$P46.sql" >/dev/null
if psqlq -d l54c -f "$RBK/0046_rollback.sql" >"$WORK/l54c.out" 2>&1; then check ok ok "0046 rollback runs"; else head -3 "$WORK/l54c.out"; check failed ok "0046 rollback runs"; fi
fingerprint l54c "$WORK/fp46_after.txt"
if diff -u "$WORK/fp46_before.txt" "$WORK/fp46_after.txt" > "$WORK/fp46.diff"; then check ok ok "after the 0046 rollback the catalog is identical to 0045"
else head -20 "$WORK/fp46.diff"; check different ok "after the 0046 rollback the catalog is identical to 0045"; fi
psqlq -d l54c -f "$DRAFTS/$P46.sql" >/dev/null && check ok ok "0046 applies again after its rollback"
# l54a: suite 128 left a 'write' kind registered; an action of it makes the rollback refuse
psqlq -d l54a -c "insert into public.assistant_actions (company_id, conversation_id, user_id, kind, level, summary, payload) select company_id, id, user_id, 'crm_update_client', 'write', 'x', '{}' from public.assistant_conversations limit 1" >/dev/null
if psqlq -d l54a -f "$RBK/0046_rollback.sql" >"$WORK/l54a.out" 2>&1; then check ran refused "0046 rollback while a write-level action exists"; else
  grep -q "BA0046 rollback" "$WORK/l54a.out" && check refused refused "0046 rollback refuses while an action of a kind registered after 0046 exists (nothing changed)"; fi
check "$(count l54a "select count(*) from public.assistant_action_kinds")" 8 "… and the registry is still there"

echo "== Scenario 55: global assistant Phase 2 — the reads of the new tools (inventory, POS, accounting, payroll, team, subscription) on 0001–0045"
# no migration: the tools use functions already in 0001–0045 (the schema of Staging); 129 runs on the data of the platform flows (126)
stg_db l55; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42" "$P43" "$P44" "$P45"; do psqlq -d l55 -f "$MIG/$m.sql" >/dev/null; done
run_suite l55 "$HERE/126_platform_flows.test.sql" 'ALL PLATFORM FLOW TESTS PASSED' "platform flows (the data the assistant reads)"
run_suite l55 "$HERE/129_assistant_reads.test.sql" 'ALL ASSISTANT READ TESTS PASSED' "Assistant reads per module: owner, member scoped to one branch, another company and no session — permissions, plan, branch scope and isolation enforced by the database"

echo "== Scenario 56: global assistant Phases 3 and 4 — 0047 levels write / important, reinforced confirmation, document e-mail log (LOCAL DRAFT)"
P47=0047_assistant_writes
check "$(grep -cx "  0047_[a-z0-9_]*" "$HERE/../../../scripts/staging/apply-migrations.sh")/$(bash -c 'source "$1/scripts/production/lib.sh"; prod_order' _ "$HERE/../../.." | grep -c "^0047")/$(bash -c 'source "$1/scripts/production/lib.sh"; is_phase3 "$(prod_order | grep "^0047")" && echo 3' _ "$HERE/../../..")/$(ls "$MIG" | grep -c '^0047')/$(ls "$RBK" | grep -c '^0047_rollback')" 1/1/3/1/1 "0047 is in Staging ORDER once (gated: applied only when approved), in the Production order once as phase 3 (gated by PHASE3_APPROVED), in supabase/migrations with its rollback"
l56() { stg_db "$1"; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42" "$P43" "$P44" "$P45"; do psqlq -d "$1" -f "$MIG/$m.sql" >/dev/null; done; psqlq -d "$1" -f "$DRAFTS/$P46.sql" >/dev/null; }
l56 l56a; fingerprint l56a "$WORK/fp47_before.txt"
psqlq -d l56a -f "$DRAFTS/$P47.sql" >/dev/null && psqlq -d l56a -f "$DRAFTS/$P47.sql" >/dev/null && check ok ok "0047 applies and re-applies cleanly on 0001–0046"
check "$(ro l56a "$VER")" OK "verify_0014a answers OK with 0047"
run_suite l56a "$HERE/130_assistant_writes.test.sql" 'ALL ASSISTANT WRITES TESTS PASSED' "Levels 3 / 4: before / after required, review + 10-minute expiry + SHA-256 digest, plain decision cannot confirm level 4, reinforced decision (digest, owner, idempotent, expiry, audit), e-mail log (issued only, once, per user, daily limit, isolation, read-only)"
for t in "98_intelligence:ALL INTELLIGENCE TESTS PASSED" "116_assistant_finance:ALL ASSISTANT FINANCE TESTS PASSED" "118_studio_advanced:ALL STUDIO ADVANCED TESTS PASSED" \
         "126_platform_flows:ALL PLATFORM FLOW TESTS PASSED"; do
  # (128 is not repeated: it asserts that write / important are NOT enabled, which 0047 changes on purpose; 130 covers them)
  db="l56_${t%%_*}"; l56 "$db"; psqlq -d "$db" -f "$DRAFTS/$P47.sql" >/dev/null
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0001–0047: ${t%%:*} suite"
done
l56 l56c; psqlq -d l56c -f "$DRAFTS/$P47.sql" >/dev/null
if psqlq -d l56c -f "$RBK/0047_rollback.sql" >"$WORK/l56c.out" 2>&1; then check ok ok "0047 rollback runs"; else head -3 "$WORK/l56c.out"; check failed ok "0047 rollback runs"; fi
fingerprint l56c "$WORK/fp47_after.txt"
if diff -u "$WORK/fp47_before.txt" "$WORK/fp47_after.txt" > "$WORK/fp47.diff"; then check ok ok "after the 0047 rollback the catalog is identical to 0046"
else head -20 "$WORK/fp47.diff"; check different ok "after the 0047 rollback the catalog is identical to 0046"; fi
psqlq -d l56c -f "$DRAFTS/$P47.sql" >/dev/null && check ok ok "0047 applies again after its rollback"
# l56a: suite 130 left write / important actions and e-mail log rows: the rollback must refuse
if psqlq -d l56a -f "$RBK/0047_rollback.sql" >"$WORK/l56a.out" 2>&1; then check ran refused "0047 rollback while level 3 / 4 actions exist"; else
  grep -q "BA0047 rollback" "$WORK/l56a.out" && check refused refused "0047 rollback refuses while level 3 / 4 actions or sent e-mails exist (nothing changed)"; fi
check "$(count l56a "select count(*) from public.document_emails")" 20 "… and the e-mail log is intact (1 + 19 up to the daily limit; the 21st was refused)"

echo "== Scenario 57: scheduler — 0048 recurring bills, collection follow-up, opt-in automatic reminders (LOCAL DRAFT)"
P48=0048_scheduler
check "$(grep -cx "  0048_[a-z0-9_]*" "$HERE/../../../scripts/staging/apply-migrations.sh")/$(bash -c 'source "$1/scripts/production/lib.sh"; prod_order' _ "$HERE/../../.." | grep -c "^0048")/$(bash -c 'source "$1/scripts/production/lib.sh"; is_phase3 "$(prod_order | grep "^0048")" && echo 3' _ "$HERE/../../..")/$(ls "$MIG" | grep -c '^0048')/$(ls "$RBK" | grep -c '^0048_rollback')" 1/1/3/1/1 "0048 is in Staging ORDER once (gated: applied only when approved), in the Production order once as phase 3 (gated by PHASE3_APPROVED), in supabase/migrations with its rollback"
l57() { l56 "$1"; psqlq -d "$1" -f "$DRAFTS/$P47.sql" >/dev/null; }
l57 l57a; fingerprint l57a "$WORK/fp48_before.txt"
psqlq -d l57a -f "$DRAFTS/$P48.sql" >/dev/null && psqlq -d l57a -f "$DRAFTS/$P48.sql" >/dev/null && check ok ok "0048 applies and re-applies cleanly on 0001–0047"
check "$(ro l57a "$VER")" OK "verify_0014a answers OK with 0048"
run_suite l57a "$HERE/131_scheduler.test.sql" 'ALL SCHEDULER TESTS PASSED' "Scheduler only (service_role, no user), recurring bills submitted never approved / paid, idempotent passes, reminders queued, auto-send OFF by default + permission + audit, lease / retry / 3-attempt cap, per-company isolation of failures, run-log RLS, no money moved"
for t in "116_assistant_finance:ALL ASSISTANT FINANCE TESTS PASSED" "126_platform_flows:ALL PLATFORM FLOW TESTS PASSED" "130_assistant_writes:ALL ASSISTANT WRITES TESTS PASSED"; do
  db="l57_${t%%_*}"; l57 "$db"; psqlq -d "$db" -f "$DRAFTS/$P48.sql" >/dev/null
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0001–0048: ${t%%:*} suite"
done
l57 l57c; psqlq -d l57c -f "$DRAFTS/$P48.sql" >/dev/null
if psqlq -d l57c -f "$RBK/0048_rollback.sql" >"$WORK/l57c.out" 2>&1; then check ok ok "0048 rollback runs"; else head -3 "$WORK/l57c.out"; check failed ok "0048 rollback runs"; fi
fingerprint l57c "$WORK/fp48_after.txt"
if diff -u "$WORK/fp48_before.txt" "$WORK/fp48_after.txt" > "$WORK/fp48.diff"; then check ok ok "after the 0048 rollback the catalog is identical to 0047"
else head -20 "$WORK/fp48.diff"; check different ok "after the 0048 rollback the catalog is identical to 0047"; fi
psqlq -d l57c -f "$DRAFTS/$P48.sql" >/dev/null && check ok ok "0048 applies again after its rollback"
# l57a: suite 131 left companies with collection settings; turn automatic sending ON for one: the rollback must refuse
psqlq -d l57a -c "update public.collection_settings set auto_send = true where company_id = (select company_id from public.collection_settings order by company_id limit 1)" >/dev/null
check "$(count l57a "select count(*) > 0 from public.collection_settings where auto_send")" t "setup: automatic sending is ON for a company"
if psqlq -d l57a -f "$RBK/0048_rollback.sql" >"$WORK/l57r.out" 2>&1; then check ran refused "0048 rollback while automatic sending is ON"; else
  grep -q "BA0048 rollback" "$WORK/l57r.out" && check refused refused "0048 rollback refuses while automatic sending is ON (nothing changed)"; fi
check "$(count l57a "select count(*) from pg_proc where proname = 'scheduler_run'")" 1 "… and the scheduler is intact"

echo "== Scenario 58: security surface without a session — reviewed anonymous functions, junk calls, owner-rights views, PUBLIC execute"
stg_db l58a; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42" "$P43" "$P44" "$P45"; do psqlq -d l58a -f "$MIG/$m.sql" >/dev/null; done
run_suite l58a "$HERE/132_security_surface.test.sql" 'ALL SECURITY SURFACE TESTS PASSED' "with 0001–0045: the anonymous SECURITY DEFINER surface is exactly the reviewed list, junk calls return nothing and write nothing, no owner-rights views, no other PUBLIC execute"
l57 l58b; psqlq -d l58b -f "$DRAFTS/$P48.sql" >/dev/null
run_suite l58b "$HERE/132_security_surface.test.sql" 'ALL SECURITY SURFACE TESTS PASSED' "with the local drafts 0046–0048: the same surface (the drafts expose nothing new without a session)"

echo "== Scenario 59: assistant operations — 0049 inventory / workforce / payables kinds (LOCAL DRAFT)"
P49=0049_assistant_operations
check "$(grep -cx "  0049_[a-z0-9_]*" "$HERE/../../../scripts/staging/apply-migrations.sh")/$(bash -c 'source "$1/scripts/production/lib.sh"; prod_order' _ "$HERE/../../.." | grep -c "^0049")/$(bash -c 'source "$1/scripts/production/lib.sh"; is_phase3 "$(prod_order | grep "^0049")" && echo 3' _ "$HERE/../../..")/$(ls "$MIG" | grep -c '^0049')/$(ls "$RBK" | grep -c '^0049_rollback')" 1/1/3/1/1 "0049 is in Staging ORDER once (gated: applied only when approved), in the Production order once as phase 3 (gated by PHASE3_APPROVED), in supabase/migrations with its rollback"
l57 l59a; fingerprint l59a "$WORK/fp49_before.txt"
psqlq -d l59a -f "$DRAFTS/$P49.sql" >/dev/null && psqlq -d l59a -f "$DRAFTS/$P49.sql" >/dev/null && check ok ok "0049 applies and re-applies cleanly on 0001–0047"
check "$(ro l59a "$VER")" OK "verify_0014a answers OK with 0049"
run_suite l59a "$HERE/133_assistant_operations.test.sql" 'ALL ASSISTANT OPERATIONS TESTS PASSED' "Inventory / workforce / payables kinds: per-permission proposals, before / after, drafts stay drafts, adjustments pending for non-approvers and idempotent, no money / payroll / role permission, cross-company refused"
l57 l59b; psqlq -d l59b -f "$DRAFTS/$P49.sql" >/dev/null
run_suite l59b "$HERE/130_assistant_writes.test.sql" 'ALL ASSISTANT WRITES TESTS PASSED' "with 0001–0047 + 0049: the level 3 / 4 suite is unchanged"
l57 l59c; psqlq -d l59c -f "$DRAFTS/$P49.sql" >/dev/null
if psqlq -d l59c -f "$RBK/0049_rollback.sql" >"$WORK/l59c.out" 2>&1; then check ok ok "0049 rollback runs"; else head -3 "$WORK/l59c.out"; check failed ok "0049 rollback runs"; fi
fingerprint l59c "$WORK/fp49_after.txt"
if diff -u "$WORK/fp49_before.txt" "$WORK/fp49_after.txt" > "$WORK/fp49.diff"; then check ok ok "after the 0049 rollback the catalog is identical to 0047"
else head -20 "$WORK/fp49.diff"; check different ok "after the 0049 rollback the catalog is identical to 0047"; fi
psqlq -d l59c -f "$DRAFTS/$P49.sql" >/dev/null && check ok ok "0049 applies again after its rollback"
if psqlq -d l59a -f "$RBK/0049_rollback.sql" >"$WORK/l59a.out" 2>&1; then check ran refused "0049 rollback while operations actions exist"; else
  grep -q "BA0049 rollback" "$WORK/l59a.out" && check refused refused "0049 rollback refuses while actions of its kinds exist (nothing changed)"; fi
check "$(count l59a "select count(*) from public.assistant_action_kinds where kind like 'inventory\_%' or kind like 'payables\_%' or kind like 'workforce\_%'")" 8 "… and the 8 kinds are intact"
l57 l59d; psqlq -d l59d -f "$DRAFTS/$P48.sql" >/dev/null; psqlq -d l59d -f "$DRAFTS/$P49.sql" >/dev/null
run_suite l59d "$HERE/132_security_surface.test.sql" 'ALL SECURITY SURFACE TESTS PASSED' "with the local drafts 0046–0049: the same surface without a session"

echo "== Scenario 60: scheduler controls — 0050 pauses, run now, overdue invoices (LOCAL DRAFT)"
P50=0050_scheduler_controls
check "$(grep -cx "  0050_[a-z0-9_]*" "$HERE/../../../scripts/staging/apply-migrations.sh")/$(bash -c 'source "$1/scripts/production/lib.sh"; prod_order' _ "$HERE/../../.." | grep -c "^0050")/$(bash -c 'source "$1/scripts/production/lib.sh"; is_phase3 "$(prod_order | grep "^0050")" && echo 3' _ "$HERE/../../..")/$(ls "$MIG" | grep -c '^0050')/$(ls "$RBK" | grep -c '^0050_rollback')" 1/1/3/1/1 "0050 is in Staging ORDER once (gated: applied only when approved), in the Production order once as phase 3 (gated by PHASE3_APPROVED), in supabase/migrations with its rollback"
l60() { l57 "$1"; psqlq -d "$1" -f "$DRAFTS/$P48.sql" >/dev/null; }
l60 l60a; fingerprint l60a "$WORK/fp50_before.txt"
psqlq -d l60a -f "$DRAFTS/$P50.sql" >/dev/null && psqlq -d l60a -f "$DRAFTS/$P50.sql" >/dev/null && check ok ok "0050 applies and re-applies cleanly on 0001–0048"
check "$(ro l60a "$VER")" OK "verify_0014a answers OK with 0050"
run_suite l60a "$HERE/134_scheduler_controls.test.sql" 'ALL SCHEDULER CONTROLS TESTS PASSED' "Overdue invoices marked once (only issued + past due, logged, nothing posted), per-company pauses (settings managers, logged), run now (per-module permission, pauses, 5-minute limit, isolation), no money moved"
# (131 is not repeated: it asserts the three jobs of 0048; 0050 adds a fourth on purpose and 134 covers it)
for t in "126_platform_flows:ALL PLATFORM FLOW TESTS PASSED" "130_assistant_writes:ALL ASSISTANT WRITES TESTS PASSED"; do
  db="l60_${t%%_*}"; l60 "$db"; psqlq -d "$db" -f "$DRAFTS/$P50.sql" >/dev/null
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0001–0048 + 0050: ${t%%:*} suite"
done
l60 l60c; psqlq -d l60c -f "$DRAFTS/$P50.sql" >/dev/null
if psqlq -d l60c -f "$RBK/0050_rollback.sql" >"$WORK/l60c.out" 2>&1; then check ok ok "0050 rollback runs"; else head -3 "$WORK/l60c.out"; check failed ok "0050 rollback runs"; fi
fingerprint l60c "$WORK/fp50_after.txt"
if diff -u "$WORK/fp50_before.txt" "$WORK/fp50_after.txt" > "$WORK/fp50.diff"; then check ok ok "after the 0050 rollback the catalog is identical to 0048"
else head -20 "$WORK/fp50.diff"; check different ok "after the 0050 rollback the catalog is identical to 0048"; fi
psqlq -d l60c -f "$DRAFTS/$P50.sql" >/dev/null && check ok ok "0050 applies again after its rollback"
# l60a: suite 134 left overdue invoices and manual log rows: the rollback keeps the invoices' real state
psqlq -d l60a -f "$RBK/0050_rollback.sql" >/dev/null 2>&1 && check "$(count l60a "select count(*) from public.documents where status = 'overdue'")" 4 "0050 rollback after use: overdue invoices stay overdue (their real state)"
l60 l60d; psqlq -d l60d -f "$DRAFTS/$P49.sql" >/dev/null; psqlq -d l60d -f "$DRAFTS/$P50.sql" >/dev/null
run_suite l60d "$HERE/132_security_surface.test.sql" 'ALL SECURITY SURFACE TESTS PASSED' "with the local drafts 0046–0050: the same surface without a session"

echo "== Scenario 61: perpetual inventory in the ledger — 0051 cost of sales, OFF by default (LOCAL DRAFT)"
P51=0051_inventory_ledger
check "$(grep -cx "  0051_[a-z0-9_]*" "$HERE/../../../scripts/staging/apply-migrations.sh")/$(bash -c 'source "$1/scripts/production/lib.sh"; prod_order' _ "$HERE/../../.." | grep -c "^0051")/$(bash -c 'source "$1/scripts/production/lib.sh"; is_phase3 "$(prod_order | grep "^0051")" && echo 3' _ "$HERE/../../..")/$(ls "$MIG" | grep -c '^0051')/$(ls "$RBK" | grep -c '^0051_rollback')" 1/1/3/1/1 "0051 is in Staging ORDER once (gated: applied only when approved), in the Production order once as phase 3 (gated by PHASE3_APPROVED), in supabase/migrations with its rollback"
l61() { stg_db "$1"; for m in "$P14" "$P15" "$P16" "$P17" "$P18" "$P19" "$P20" "$P21" "$P22" "$P23" "$P24" "$P25" "$P26" "$P27" "$P28" "$P29" "$P30" "$P31" "$P32" "$P33" "$P34" "$P35" "$P36" "$P37" "$P38" "$P39" "$P40" "$P41" "$P42" "$P43" "$P44" "$P45"; do psqlq -d "$1" -f "$MIG/$m.sql" >/dev/null; done; }
l61 l61a; fingerprint l61a "$WORK/fp51_before.txt"
psqlq -d l61a -f "$DRAFTS/$P51.sql" >/dev/null && psqlq -d l61a -f "$DRAFTS/$P51.sql" >/dev/null && check ok ok "0051 applies and re-applies cleanly on 0001–0045"
check "$(ro l61a "$VER")" OK "verify_0014a answers OK with 0051"
run_suite l61a "$HERE/135_inventory_ledger.test.sql" 'ALL INVENTORY LEDGER TESTS PASSED' "OFF by default; on only by accounting managers with an opening account they choose; sales → cost of sales, receipts → goods received, shrinkage / revaluation → adjustments, transfers → nothing; reconciled after each step; off / on true-up; isolation; no money moved"
# the inventory and POS suites with 0051 applied but OFF: nothing they assert changes
for t in "122_inventory:ALL INVENTORY TESTS PASSED" "124_pos:ALL POS TESTS PASSED"; do
  db="l61_${t%%_*}"; l61 "$db"; psqlq -d "$db" -f "$DRAFTS/$P51.sql" >/dev/null
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0001–0045 + 0051 (off): ${t%%:*} suite"
done
l61 l61c; psqlq -d l61c -f "$DRAFTS/$P51.sql" >/dev/null
if psqlq -d l61c -f "$RBK/0051_rollback.sql" >"$WORK/l61c.out" 2>&1; then check ok ok "0051 rollback runs"; else head -3 "$WORK/l61c.out"; check failed ok "0051 rollback runs"; fi
fingerprint l61c "$WORK/fp51_after.txt"
if diff -u "$WORK/fp51_before.txt" "$WORK/fp51_after.txt" > "$WORK/fp51.diff"; then check ok ok "after the 0051 rollback the catalog is identical to 0045"
else head -20 "$WORK/fp51.diff"; check different ok "after the 0051 rollback the catalog is identical to 0045"; fi
psqlq -d l61c -f "$DRAFTS/$P51.sql" >/dev/null && check ok ok "0051 applies again after its rollback"
if psqlq -d l61a -f "$RBK/0051_rollback.sql" >"$WORK/l61a.out" 2>&1; then check ran refused "0051 rollback while inventory entries exist"; else
  grep -q "BA0051 rollback" "$WORK/l61a.out" && check refused refused "0051 rollback refuses while inventory entries exist (nothing changed)"; fi
run_suite l61a "$HERE/132_security_surface.test.sql" 'ALL SECURITY SURFACE TESTS PASSED' "with 0051: the same surface without a session"

echo "== Scenario 62: the local drafts 0046–0051 together — in order, re-applied, suites, reverse rollback (LOCAL DRAFTS)"
CHAIN=("$P46" "$P47" "$P48" "$P49" "$P50" "$P51")
l62() { l61 "$1"; for d in "${CHAIN[@]}"; do psqlq -d "$1" -f "$DRAFTS/$d.sql" >/dev/null || return 1; done; }
l61 l62a; fingerprint l62a "$WORK/fp62_45.txt"
ok62=ok; for d in "${CHAIN[@]}"; do psqlq -d l62a -f "$DRAFTS/$d.sql" >/dev/null || { ok62="$d failed"; break; }; fingerprint l62a "$WORK/fp62_${d%%_*}.txt"; done
check "$ok62" ok "0046 → 0051 apply in order on 0001–0045"
for d in "${CHAIN[@]}"; do psqlq -d l62a -f "$DRAFTS/$d.sql" >/dev/null || ok62="$d re-apply failed"; done
check "$ok62" ok "all six re-apply cleanly on top of each other"
fingerprint l62a "$WORK/fp62_again.txt"
if diff -q "$WORK/fp62_0051.txt" "$WORK/fp62_again.txt" >/dev/null; then check ok ok "re-applying all six changes nothing in the catalog"; else check different ok "re-applying all six changes nothing in the catalog"; fi
check "$(ro l62a "$VER")" OK "verify_0014a answers OK with 0046–0051"
# out-of-order rollbacks refuse while a later draft that builds on them is applied (nothing changed)
for pair in "0048:0050" "0047:0049" "0046:0047"; do r=${pair%%:*}
  if psqlq -d l62a -f "$RBK/${r}_rollback.sql" >"$WORK/l62oo.out" 2>&1; then check ran refused "$r rollback with ${pair#*:} applied"; else
    grep -q "BA$r rollback: draft" "$WORK/l62oo.out" && check refused refused "$r rollback refuses while ${pair#*:} is applied"; fi
done
fingerprint l62a "$WORK/fp62_after_refusals.txt"
if diff -q "$WORK/fp62_0051.txt" "$WORK/fp62_after_refusals.txt" >/dev/null; then check ok ok "the refused rollbacks changed nothing"; else check different ok "the refused rollbacks changed nothing"; fi
# reverse rollback on a clean chain: each step leaves the catalog exactly as before that draft
prev=("$WORK/fp62_0050.txt" "$WORK/fp62_0049.txt" "$WORK/fp62_0048.txt" "$WORK/fp62_0047.txt" "$WORK/fp62_0046.txt" "$WORK/fp62_45.txt")
i=0; for r in 0051 0050 0049 0048 0047 0046; do
  if psqlq -d l62a -f "$RBK/${r}_rollback.sql" >"$WORK/l62rb.out" 2>&1; then fingerprint l62a "$WORK/fp62_rb$r.txt"
    if diff -q "${prev[$i]}" "$WORK/fp62_rb$r.txt" >/dev/null; then check ok ok "reverse rollback $r: catalog identical to before $r"; else diff "${prev[$i]}" "$WORK/fp62_rb$r.txt" | head -10; check different ok "reverse rollback $r: catalog identical to before $r"; fi
  else head -3 "$WORK/l62rb.out"; check failed ok "reverse rollback $r runs"; fi
  i=$((i+1)); done
# the suites of every draft (and the platform / security sweeps) with all six applied, each on its own database
for t in "126_platform_flows:ALL PLATFORM FLOW TESTS PASSED" "130_assistant_writes:ALL ASSISTANT WRITES TESTS PASSED" "133_assistant_operations:ALL ASSISTANT OPERATIONS TESTS PASSED" \
         "134_scheduler_controls:ALL SCHEDULER CONTROLS TESTS PASSED" "135_inventory_ledger:ALL INVENTORY LEDGER TESTS PASSED" "122_inventory:ALL INVENTORY TESTS PASSED" \
         "124_pos:ALL POS TESTS PASSED" "132_security_surface:ALL SECURITY SURFACE TESTS PASSED"; do
  db="l62_${t%%_*}"; l62 "$db" || check failed ok "chain for ${t%%:*}"
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0046–0051 together: ${t%%:*} suite"
done

echo "== Scenario 63: two-step verification in the database — 0052 (LOCAL DRAFT)"
P52=0052_mfa
check "$(grep -cx "  0052_[a-z0-9_]*" "$HERE/../../../scripts/staging/apply-migrations.sh")/$(bash -c 'source "$1/scripts/production/lib.sh"; prod_order' _ "$HERE/../../.." | grep -c "^0052")/$(bash -c 'source "$1/scripts/production/lib.sh"; is_phase3 "$(prod_order | grep "^0052")" && echo 3' _ "$HERE/../../..")/$(ls "$MIG" | grep -c '^0052')/$(ls "$RBK" | grep -c '^0052_rollback')" 1/1/3/1/1 "0052 is in Staging ORDER once (gated: applied only when approved), in the Production order once as phase 3 (gated by PHASE3_APPROVED), in supabase/migrations with its rollback"
check "$(for f in $(ls "$DRAFTS"/00{46,47,48,49,50,51,52}_*.sql); do grep -q '^-- STAGING-GATE: approval required' "$f" && echo g; done | grep -c g)" 7 "every draft 0046–0052 carries the STAGING-GATE line (none applied without approval once promoted)"
l61 l63a; fingerprint l63a "$WORK/fp52_before.txt"; va52=$(verify l63a)
psqlq -d l63a -f "$DRAFTS/$P52.sql" >/dev/null && psqlq -d l63a -f "$DRAFTS/$P52.sql" >/dev/null && check ok ok "0052 applies and re-applies cleanly on 0001–0045"
check "$(ro l63a "$VER")" OK "verify_0014a answers OK with 0052 (its restrictive policy is accepted only in its exact form)"
check "$(verify l63a)" "$va52" "verify_after_migrations unchanged by 0052 (policy counters count permissive policies; apply-migrations.sh compares it)"
# the 0014a check still flags any OTHER extra policy on a tenant table, restrictive or not
psqlq -d l63a -c "create policy ba_mfa_required_x on public.clients as restrictive for all to authenticated using (true)" >/dev/null
check "$(ro l63a "$VER" | grep -c 'ba_mfa_required_x')" 1 "verify_0014a still flags another restrictive policy on a tenant table"
psqlq -d l63a -c "drop policy ba_mfa_required_x on public.clients" >/dev/null
run_suite l63a "$HERE/136_mfa.test.sql" 'ALL MFA TESTS PASSED' "A password-only session of a user with a verified factor is a member of no company (helpers false, RLS hides rows, writes refused); aal2 as before; no / unverified factor unaffected; isolation; grants"
for t in "126_platform_flows:ALL PLATFORM FLOW TESTS PASSED" "132_security_surface:ALL SECURITY SURFACE TESTS PASSED"; do
  db="l63_${t%%_*}"; l61 "$db"; psqlq -d "$db" -f "$DRAFTS/$P52.sql" >/dev/null
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0001–0045 + 0052 (no user has a factor): ${t%%:*} suite"
done
# on top of the whole chain 0046–0051
l62 l63c && psqlq -d l63c -f "$DRAFTS/$P52.sql" >/dev/null && check ok ok "0052 applies on top of 0046–0051"
run_suite l63c "$HERE/136_mfa.test.sql" 'ALL MFA TESTS PASSED' "with 0046–0052 together: 136_mfa suite"
l62 l63d; psqlq -d l63d -f "$DRAFTS/$P52.sql" >/dev/null
run_suite l63d "$HERE/133_assistant_operations.test.sql" 'ALL ASSISTANT OPERATIONS TESTS PASSED' "with 0046–0052 together: 133_assistant_operations suite"
l61 l63r; psqlq -d l63r -f "$DRAFTS/$P52.sql" >/dev/null
if psqlq -d l63r -f "$RBK/0052_rollback.sql" >"$WORK/l63r.out" 2>&1; then check ok ok "0052 rollback runs"; else head -3 "$WORK/l63r.out"; check failed ok "0052 rollback runs"; fi
fingerprint l63r "$WORK/fp52_after.txt"
if diff -u "$WORK/fp52_before.txt" "$WORK/fp52_after.txt" > "$WORK/fp52.diff"; then check ok ok "after the 0052 rollback the catalog is identical to 0045"
else head -20 "$WORK/fp52.diff"; check different ok "after the 0052 rollback the catalog is identical to 0045"; fi
psqlq -d l63r -f "$DRAFTS/$P52.sql" >/dev/null && check ok ok "0052 applies again after its rollback"

echo "== Scenario 64: read helpers scoped to the caller's permissions — 0053 (LOCAL DRAFT)"
P53=0053_definer_helper_scope
check "$(grep -cx "  0053_[a-z0-9_]*" "$HERE/../../../scripts/staging/apply-migrations.sh")/$(bash -c 'source "$1/scripts/production/lib.sh"; prod_order' _ "$HERE/../../.." | grep -c "^0053")/$(bash -c 'source "$1/scripts/production/lib.sh"; is_phase3 "$(prod_order | grep "^0053")" && echo 3' _ "$HERE/../../..")/$(ls "$MIG" | grep -c '^0053')/$(ls "$RBK" | grep -c '^0053_rollback')" 1/1/3/1/1 "0053 is in Staging ORDER once (gated: applied only when approved), in the Production order once as phase 3 (gated by PHASE3_APPROVED), in supabase/migrations with its rollback"
check "$(grep -c '^-- STAGING-GATE: approval required' "$DRAFTS/$P53.sql")" 1 "0053 carries the STAGING-GATE line"
l61 l64a; fingerprint l64a "$WORK/fp53_before.txt"; va53=$(verify l64a)
psqlq -d l64a -f "$DRAFTS/$P53.sql" >/dev/null && psqlq -d l64a -f "$DRAFTS/$P53.sql" >/dev/null && check ok ok "0053 applies and re-applies cleanly on 0001–0045"
check "$(ro l64a "$VER")" OK "verify_0014a answers OK with 0053"
check "$(verify l64a)" "$va53" "verify_after_migrations unchanged by 0053"
run_suite l64a "$HERE/137_helper_scope.test.sql" 'ALL HELPER SCOPE TESTS PASSED' "12 helpers: real answer with the permission; another company's user and a member without the permission get the 'not found' answer; triggers and server callers unchanged"
# the module suites that use these helpers, with 0053 applied: same results as without it
for t in "86_payables:ALL PAYABLES TESTS PASSED" "88_receivables:ALL RECEIVABLES TESTS PASSED" "90_bank:ALL BANK TESTS PASSED" "92_statements:ALL STATEMENTS TESTS PASSED" \
         "102_workforce_hr:ALL WORKFORCE HR TESTS PASSED" "104_payroll:ALL PAYROLL TESTS PASSED" "120_banking:ALL BANKING TESTS PASSED" "122_inventory:ALL INVENTORY TESTS PASSED" \
         "124_pos:ALL POS TESTS PASSED" "126_platform_flows:ALL PLATFORM FLOW TESTS PASSED" "132_security_surface:ALL SECURITY SURFACE TESTS PASSED"; do
  db="l64_${t%%_*}"; l61 "$db"; psqlq -d "$db" -f "$DRAFTS/$P53.sql" >/dev/null
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0001–0045 + 0053: ${t%%:*} suite"
done
# on top of the whole chain 0046–0052
l62 l64c && psqlq -d l64c -f "$DRAFTS/0052_mfa.sql" >/dev/null && psqlq -d l64c -f "$DRAFTS/$P53.sql" >/dev/null && check ok ok "0053 applies on top of 0046–0052"
run_suite l64c "$HERE/137_helper_scope.test.sql" 'ALL HELPER SCOPE TESTS PASSED' "with 0046–0053 together: 137 suite (includes the aal1 session of a user with a factor)"
for t in "135_inventory_ledger:ALL INVENTORY LEDGER TESTS PASSED" "136_mfa:ALL MFA TESTS PASSED"; do
  db="l64_${t%%_*}"; l62 "$db"; psqlq -d "$db" -f "$DRAFTS/0052_mfa.sql" >/dev/null; psqlq -d "$db" -f "$DRAFTS/$P53.sql" >/dev/null
  run_suite "$db" "$HERE/${t%%:*}.test.sql" "${t#*:}" "with 0046–0053 together: ${t%%:*} suite"
done
l61 l64r; psqlq -d l64r -f "$DRAFTS/$P53.sql" >/dev/null
if psqlq -d l64r -f "$RBK/0053_rollback.sql" >"$WORK/l64r.out" 2>&1; then check ok ok "0053 rollback runs"; else head -3 "$WORK/l64r.out"; check failed ok "0053 rollback runs"; fi
fingerprint l64r "$WORK/fp53_after.txt"
if diff -u "$WORK/fp53_before.txt" "$WORK/fp53_after.txt" > "$WORK/fp53.diff"; then check ok ok "after the 0053 rollback the catalog is identical to 0045"
else head -20 "$WORK/fp53.diff"; check different ok "after the 0053 rollback the catalog is identical to 0045"; fi
psqlq -d l64r -f "$DRAFTS/$P53.sql" >/dev/null && check ok ok "0053 applies again after its rollback"

echo "== Scenario 65: Preview AI spend guard — 0054 (LOCAL DRAFT, STAGING ONLY)"
P54=0054_ai_spend_guard
check "$(grep -cx "  0054_[a-z0-9_]*" "$HERE/../../../scripts/staging/apply-migrations.sh")/$(bash -c 'source "$1/scripts/production/lib.sh"; prod_order' _ "$HERE/../../.." | grep -c "^0054")/$(ls "$MIG" | grep -c '^0054')/$(ls "$RBK" | grep -c '^0054_rollback')" 1/0/1/1 "0054 is in the Staging order once (gated), NEVER in the Production order, in supabase/migrations with its rollback"
mark() { psqlq -d "$1" -c "create schema if not exists ba_meta; create table if not exists ba_meta.environment (name text primary key check (name = 'staging')); insert into ba_meta.environment values ('staging') on conflict do nothing" >/dev/null; }
# without the Staging marker (a Production-like database): refused, nothing created
l61 l65p
if psqlq -d l65p -f "$DRAFTS/$P54.sql" >"$WORK/l65p.out" 2>&1; then check applied refused "0054 refuses a database without the Staging marker"; else check "$(grep -c 'BA0054: Staging only' "$WORK/l65p.out")" 1 "0054 refuses a database without the Staging marker"; fi
check "$(psqlq -d l65p -tA -c "select to_regclass('ba_private.ai_spend_state') is null and to_regprocedure('public.ai_spend_reserve(uuid,uuid,uuid,text,bigint)') is null")" t "after the refusal nothing of 0054 exists"
# on 0001–0045 + marker
l61 l65a; mark l65a; fingerprint l65a "$WORK/fp54_before.txt"; va54=$(verify l65a)
psqlq -d l65a -f "$DRAFTS/$P54.sql" >/dev/null && psqlq -d l65a -f "$DRAFTS/$P54.sql" >/dev/null && check ok ok "0054 applies and re-applies cleanly on 0001–0045 + Staging marker"
check "$(verify l65a)" "$va54" "verify_after_migrations unchanged by 0054"
run_suite l65a "$HERE/138_ai_spend_guard.test.sql" 'ALL AI SPEND GUARD TESTS PASSED' "US\$4.50 cap (cannot be raised), approved models, reserve/settle/release, expiry, unsafe stop, service role only"
# concurrency: 40 sessions at once, each reserving US$0.30 of Opus → exactly 15 fit in US$4.50
l61 l65k; mark l65k; psqlq -d l65k -f "$DRAFTS/$P54.sql" >/dev/null
psqlq -d l65k -c "select ba_private.ai_spend_allow_models(array['claude-opus-5-5'])" >/dev/null
for i in $(seq 1 40); do
  ( psqlq -d l65k -tA -c "set role service_role; select allowed from public.ai_spend_reserve(gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'claude-opus-5-5', 300000000)" > "$WORK/l65k.$i" 2>&1 ) &
done; wait
check "$(cat "$WORK"/l65k.* | grep -c '^t$')/$(cat "$WORK"/l65k.* | grep -c '^f$')" 15/25 "40 concurrent reservations of US\$0.30: exactly 15 accepted, 25 refused"
check "$(psqlq -d l65k -tA -c "select concat_ws(',', spent_nanos, reserved_nanos, remaining_nanos, calls) from public.ai_spend_status()")" 0,4500000000,0,40 "never above the cap: US\$4.50 reserved, nothing left, every attempt logged"
# the rollback refuses while there is recorded spend; a clean rollback restores the 0045 catalog exactly
if psqlq -d l65k -f "$RBK/0054_rollback.sql" >"$WORK/l65k.out" 2>&1; then check ran refused "0054 rollback refuses while spend is recorded"; else check refused refused "0054 rollback refuses while spend is recorded"; fi
l61 l65r; mark l65r; psqlq -d l65r -f "$DRAFTS/$P54.sql" >/dev/null
if psqlq -d l65r -f "$RBK/0054_rollback.sql" >"$WORK/l65r.out" 2>&1; then check ok ok "0054 rollback runs"; else head -3 "$WORK/l65r.out"; check failed ok "0054 rollback runs"; fi
fingerprint l65r "$WORK/fp54_after.txt"
if diff -u "$WORK/fp54_before.txt" "$WORK/fp54_after.txt" > "$WORK/fp54.diff"; then check ok ok "after the 0054 rollback the catalog is identical to 0045 + marker"
else head -20 "$WORK/fp54.diff"; check different ok "after the 0054 rollback the catalog is identical to 0045 + marker"; fi
psqlq -d l65r -f "$DRAFTS/$P54.sql" >/dev/null && check ok ok "0054 applies again after its rollback"
# its place in the Staging order: FIRST after 0045; then 0053, 0046 … 0052 apply on top of it unchanged
l61 l65c; mark l65c; psqlq -d l65c -f "$DRAFTS/$P54.sql" >/dev/null
ph3=ok; for d in 0053_definer_helper_scope "${CHAIN[@]}" 0052_mfa; do psqlq -d l65c -f "$DRAFTS/$d.sql" >/dev/null || { ph3="failed at $d"; break; }; done
check "$ph3" ok "0053, 0046 … 0052 apply on top of 0054 (the Staging order: 0054 first)"
run_suite l65c "$HERE/138_ai_spend_guard.test.sql" 'ALL AI SPEND GUARD TESTS PASSED' "with 0054 + 0053 + 0046–0052: 138 suite"
run_suite l65c "$HERE/137_helper_scope.test.sql" 'ALL HELPER SCOPE TESTS PASSED' "with 0054 + 0053 + 0046–0052: 137 suite (0053 unaffected by 0054)"
run_suite l65c "$HERE/136_mfa.test.sql" 'ALL MFA TESTS PASSED' "with 0054 + 0053 + 0046–0052: 136_mfa suite (0052 unaffected by 0054)"
check "$(psqlq -d l65c -tA -c "select count(*) from pg_policies where schemaname = 'ba_private' and tablename like 'ai_spend_%'")" 0 "0052's MFA policy does not touch the guard's tables (ba_private)"
# here the suites left spend recorded: the rollback refuses (it would reset the accumulated spend)
if psqlq -d l65c -f "$RBK/0054_rollback.sql" >/dev/null 2>&1; then check ran refused "with spend recorded under phase 3, the 0054 rollback refuses"; else check refused refused "with spend recorded under phase 3, the 0054 rollback refuses"; fi
# 0054 has no dependents: with nothing recorded it is rolled back alone under the whole phase 3, phase 3 intact
l61 l65e; mark l65e; psqlq -d l65e -f "$DRAFTS/$P54.sql" >/dev/null
for d in 0053_definer_helper_scope "${CHAIN[@]}" 0052_mfa; do psqlq -d l65e -f "$DRAFTS/$d.sql" >/dev/null; done
if psqlq -d l65e -f "$RBK/0054_rollback.sql" >"$WORK/l65e.out" 2>&1; then check ok ok "0054 rollback alone runs with 0053, 0046–0052 applied"; else head -3 "$WORK/l65e.out"; check failed ok "0054 rollback alone runs with 0053, 0046–0052 applied"; fi
check "$(psqlq -d l65e -tA -c "select to_regclass('ba_private.ai_spend_calls') is null and to_regclass('public.assistant_action_kinds') is not null and to_regclass('public.scheduler_runs') is not null and exists (select 1 from pg_proc where proname = 'mfa_session_status')")" t "after it: guard gone, phase-3 objects intact"
run_suite l65e "$HERE/137_helper_scope.test.sql" 'ALL HELPER SCOPE TESTS PASSED' "after removing 0054 alone: 137 suite still passes"
# the reverse of the Staging order: phase 3 rolled back, then 0054 → the 0045 + marker catalog
l61 l65d; mark l65d; psqlq -d l65d -f "$DRAFTS/$P54.sql" >/dev/null
for d in 0053_definer_helper_scope "${CHAIN[@]}" 0052_mfa; do psqlq -d l65d -f "$DRAFTS/$d.sql" >/dev/null; done
rbs=ok; for n in 0052 0051 0050 0049 0048 0047 0046 0053 0054; do psqlq -d l65d -f "$RBK/${n}_rollback.sql" >/dev/null 2>&1 || { rbs="failed at $n"; break; }; done
check "$rbs" ok "rollbacks in the reverse Staging order 0052 → … → 0046 → 0053 → 0054 all run"
fingerprint l65d "$WORK/fp54_rev.txt"
if diff -u "$WORK/fp54_before.txt" "$WORK/fp54_rev.txt" > "$WORK/fp54r.diff"; then check ok ok "after the full reverse rollback the catalog is identical to 0045 + marker"
else head -20 "$WORK/fp54r.diff"; check different ok "after the full reverse rollback the catalog is identical to 0045 + marker"; fi

echo "== Scenario 9: a busy table makes 0005 fail fast (lock_timeout) with zero changes"
base s9
"${RUNAS[@]}" psql -X -q -h "$WORK" -p "$PORT" -U postgres -d s9 \
  -c "begin; lock table public.payments in access share mode; select pg_sleep(20); commit;" >/dev/null 2>&1 &
holder=$!
sleep 1
start=$(date +%s)
if psqlq -d s9 -f "$MIG/0005_security_baseline.sql" >"$WORK/s9.out" 2>&1; then check applied aborted "lock timeout"; else
  grep -q "lock timeout" "$WORK/s9.out" && check aborted aborted "0005 aborts on lock timeout after $(( $(date +%s) - start ))s instead of waiting"; fi
check "$(count s9 "select count(*) from pg_policies where policyname like 'ba\_%'")" 0 "nothing changed (rolled back)"
kill $holder 2>/dev/null || true; wait $holder 2>/dev/null || true

echo; echo "Result: $pass passed, $fail failed"
[ "$fail" = 0 ]
