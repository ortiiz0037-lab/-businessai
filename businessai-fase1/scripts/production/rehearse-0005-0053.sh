#!/usr/bin/env bash
# LOCAL rehearsal of the FULL Production path 0005 → 0053 on a throw-away PostgreSQL with the INSPECTED
# Production shape (0001–0004 + legacy objects) and data written by today's app (the base of scenario 53).
# Never connects to Supabase, never reads a secret. Produces evidence for docs/PRODUCTION_MIGRATION_PLAN.md §13:
#
#   A. every migration in order (0005 … 0045 as ORDER, then 0046 … 0053): applies; the content of the 8 tables that
#      hold today's data is unchanged; a catalog diff per migration (tables, columns, functions, policies, grants,
#      triggers, constraints, indexes, and the content of every pre-existing table) → per-migration CSV;
#   B. dependency map: each of 0046 … 0053 applied ALONE right after 0045 (fresh copy each time): applies or refuses;
#      then each chained prerequisite is shown to be sufficient;
#   C. order variants compared with the canonical end state (catalog + data of every table):
#        C1 0053 first (0053, 0046, 0047, 0048, 0049, 0050, 0051, 0052)
#        C2 0052 before 0046 … 0051 (expected to DIFFER: tables created later miss the MFA policy layer)
#
#   bash scripts/production/rehearse-0005-0053.sh [OUT_DIR]
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
LOCAL="$ROOT/supabase/tests/local"; MIG="$ROOT/supabase/migrations"
PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
[ -x "$PG_BIN/initdb" ] || { echo "initdb not found; set PG_BIN" >&2; exit 2; }
source "$HERE/lib.sh"
OUT="${1:-$(mktemp -d)}"; mkdir -p "$OUT"
DRAFTS_ORDER="0046_assistant_action_kinds 0047_assistant_writes 0048_scheduler 0049_assistant_operations 0050_scheduler_controls 0051_inventory_ledger 0052_mfa 0053_definer_helper_scope"

pass=0; fails=0
check() { if [[ "$1" == "$2" ]]; then echo "PASS: $3"; pass=$((pass+1)); else echo "FAIL: $3 (got '$1', want '$2')"; fails=$((fails+1)); fi; }

WORK="$(mktemp -d)"; RUNAS=()
if [ "$(id -u)" = "0" ]; then RUNAS=(runuser -u postgres --); chown postgres "$WORK"; chmod 755 "$WORK"; fi
PORT="${PGTEST_PORT:-54341}"
cleanup() { "${RUNAS[@]}" "$PG_BIN/pg_ctl" -D "$WORK/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT
"${RUNAS[@]}" "$PG_BIN/initdb" -D "$WORK/data" -U postgres -A trust >/dev/null
"${RUNAS[@]}" "$PG_BIN/pg_ctl" -D "$WORK/data" -o "-k $WORK -p $PORT -c listen_addresses=''" -l "$WORK/log" -w start >/dev/null
psqlq() { PGOPTIONS="-c client_min_messages=warning" "${RUNAS[@]}" "$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -h "$WORK" -p "$PORT" -U postgres "$@"; }
DB=prod_full
ro() { PGOPTIONS="-c default_transaction_read_only=on" "${RUNAS[@]}" "$PG_BIN/psql" -X -q -tA -v ON_ERROR_STOP=1 -h "$WORK" -p "$PORT" -U postgres -d "$DB" "$@"; }
apply() { psqlq -d "$1" -f "$MIG/$2.sql" >/dev/null 2>"$WORK/err"; }
clone() { psqlq -d postgres -c "create database $2 template $1" >/dev/null; }

SCHEMAS="'public','ba_private','ba_meta','storage','auth'"
# one line per catalog object: key <TAB> fingerprint (definition, ACL, RLS flags)
schema_snapshot() {
  DB="$1" ro <<SQL | sort
select 'rel|'||n.nspname||'.'||c.relname||chr(9)||c.relkind::text||' rls='||c.relrowsecurity||' force='||c.relforcerowsecurity||' acl='||md5(coalesce(c.relacl::text,''))
  from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ($SCHEMAS) and c.relkind in ('r','p','v','m','S')
union all select 'col|'||table_schema||'.'||table_name||'.'||column_name||chr(9)||data_type||' null='||is_nullable||' def='||md5(coalesce(column_default,''))
  from information_schema.columns where table_schema in ($SCHEMAS)
union all select 'fn|'||n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')'||chr(9)||'def='||md5(pg_get_functiondef(p.oid))||' definer='||p.prosecdef||' acl='||md5(coalesce(p.proacl::text,''))
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ($SCHEMAS) and p.prokind in ('f','p')
union all select 'pol|'||schemaname||'.'||tablename||'.'||policyname||chr(9)||md5(permissive||cmd||roles::text||coalesce(qual,'')||coalesce(with_check,''))
  from pg_policies where schemaname in ($SCHEMAS)
union all select 'trg|'||c.relname||'.'||t.tgname||chr(9)||md5(pg_get_triggerdef(t.oid)||t.tgenabled::text)
  from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where not t.tgisinternal and n.nspname in ($SCHEMAS)
union all select 'con|'||n.nspname||'.'||cl.relname||'.'||co.conname||chr(9)||md5(pg_get_constraintdef(co.oid))
  from pg_constraint co join pg_class cl on cl.oid = co.conrelid join pg_namespace n on n.oid = cl.relnamespace where n.nspname in ($SCHEMAS)
union all select 'idx|'||schemaname||'.'||indexname||chr(9)||md5(indexdef) from pg_indexes where schemaname in ($SCHEMAS)
union all select 'nsp|'||nspname||chr(9)||'acl='||md5(coalesce(nspacl::text,'')) from pg_namespace where nspname in ($SCHEMAS);
SQL
}
# row count + content hash of EVERY table (data the migrations may touch)
data_snapshot() {
  DB="$1" ro <<SQL | sort
select format('select %L || chr(9) || count(*) || '' '' || coalesce(md5(string_agg(t::text, chr(10) order by t::text)), ''empty'') from %I.%I t',
              'data|'||n.nspname||'.'||c.relname, n.nspname, c.relname)
  from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ($SCHEMAS) and c.relkind in ('r','p') order by 1
\gexec
SQL
}
snap() {   # fails loudly if the catalog part is missing (an empty snapshot would make every comparison pass)
  local s; s="$({ schema_snapshot "$1"; data_snapshot "$1"; } | sort)"
  [ "$(grep -c '^rel|' <<<"$s")" -gt 5 ] && [ "$(grep -c '^fn|' <<<"$s")" -gt 3 ] && [ "$(grep -c '^data|' <<<"$s")" -gt 5 ] || { echo "FAIL: empty snapshot of $1 (rel $(grep -c '^rel|' <<<"$s"), fn $(grep -c '^fn|' <<<"$s"), data $(grep -c '^data|' <<<"$s"))" >&2; exit 3; }
  printf '%s\n' "$s"
}
# classify the difference between two snapshots: added / changed / removed per kind
classify() {   # $1 before file, $2 after file → "kind:added/changed/removed ..." and the changed data tables
  awk -F'\t' 'NR==FNR { b[$1]=$2; next } { a[$1]=$2 }
    END {
      for (k in a) { split(k, p, "|"); if (!(k in b)) add[p[1]]++; else if (a[k] != b[k]) { chg[p[1]]++; if (p[1]=="data") dch = dch " " p[2]; if (p[1]=="fn") fch = fch " " p[2]; if (p[1]=="pol") pch = pch " " p[2]; if (p[1]=="rel") rch = rch " " p[2] } }
      for (k in b) if (!(k in a)) { split(k, p, "|"); del[p[1]]++; if (p[1]=="pol") pdel = pdel " " p[2]; if (p[1]=="fn") fdel = fdel " " p[2] }
      n = split("rel col fn pol trg con idx nsp data", K, " ")
      for (i = 1; i <= n; i++) printf "%s=+%d/~%d/-%d ", K[i], add[K[i]]+0, chg[K[i]]+0, del[K[i]]+0
      printf "\n  changed data:%s\n  changed functions:%s\n  changed/dropped policies:%s%s\n  rel flags/acl changed:%s\n  dropped functions:%s\n", dch, fch, pch, pdel, rch, fdel
    }' "$1" "$2"
}

echo "== Base: inspected Production shape (0001–0004 + legacy) with data written by today's app"
psqlq -d postgres -c "create database $DB" >/dev/null
for f in "$LOCAL/00_supabase_shim.sql" "$MIG/0001_multitenant_core.sql" "$MIG/0003_company_profile.sql" "$MIG/0004_stripe_subscriptions.sql" "$LOCAL/01_business_fixture.sql" "$LOCAL/53_production_legacy_seed.sql"; do
  psqlq -d "$DB" -f "$f" >/dev/null || { echo "FAIL: cannot build the base ($f)"; exit 1; }
done
snapshot_cols; base_sums="$(checksums)"
declare -A BASE_COLS=(); for k in "${!COLS[@]}"; do BASE_COLS[$k]="${COLS[$k]}"; done
snap "$DB" > "$OUT/snap_0004.tsv"
check "$(wc -l <<<"$base_sums" | tr -d ' ')" 8 "content checksums of the 8 tables that hold today's data"

echo "== A. One migration at a time: 0005 … 0045 (ORDER), then 0046 … 0053"
echo "migration,result,catalog_diff" > "$OUT/per_migration.csv"
: > "$OUT/per_migration.txt"
prev="$OUT/snap_0004.tsv"; steps=0; ALL="$(prod_order | sed '/^0045_platform_stabilization$/q') $DRAFTS_ORDER"
for m in $ALL; do
  [[ "$m" == 0046_assistant_action_kinds ]] && psqlq -d postgres -c "create database base_0045 template $DB" >/dev/null 2>&1   # template for B / C
  apply "$DB" "$m" || { check fail ok "$m applies ($(head -c 200 "$WORK/err"))"; break; }
  snap "$DB" > "$OUT/snap_$m.tsv"
  { echo "### $m"; classify "$prev" "$OUT/snap_$m.tsv"; } >> "$OUT/per_migration.txt"
  echo "$m,applied,\"$(classify "$prev" "$OUT/snap_$m.tsv" | head -1)\"" >> "$OUT/per_migration.csv"
  prev="$OUT/snap_$m.tsv"; steps=$((steps+1))
done
check "$steps" 47 "47 / 47 migrations applied one by one on the Production shape (39 of ORDER + 8 drafts)"
for k in "${!BASE_COLS[@]}"; do COLS[$k]="${BASE_COLS[$k]}"; done
check "$(checksums)" "$base_sums" "today's data identical after 0053 (content checksums of the 8 tables)"
check "$(ro -c 'select count(*) from public.role_permissions')" 153 "permission matrix still 153 rows after the drafts"
check "$(ro -c "select count(*) from public.assistant_action_kinds where enabled")" "$(DB=$DB ro -c "select count(*) from public.assistant_action_kinds")" "every registered action kind enabled (none of level 5 exists)"
check "$(ro -c "select count(*) from public.assistant_action_kinds where level not in ('draft','write','important')")" 0 "no action kind outside levels draft / write / important"
cp "$OUT/snap_0053_definer_helper_scope.tsv" "$OUT/final_canonical.tsv"

echo "== B. Dependency map: each draft applied ALONE on top of 0045 (fresh copy each time)"
echo "draft,alone_on_0045,message" > "$OUT/dependencies.csv"
for m in $DRAFTS_ORDER; do
  d="dep_${m%%_*}"; clone base_0045 "$d"
  if apply "$d" "$m"; then r=applies; msg=""; else r=refuses; msg="$(grep -oE 'BA00[0-9]{2}[^"]*' "$WORK/err" | head -1 | cut -c1-120)"; fi
  echo "$m,$r,\"$msg\"" >> "$OUT/dependencies.csv"; echo "   $m alone on 0045: $r ${msg:+($msg)}"
  psqlq -d postgres -c "drop database $d" >/dev/null
done
dep() { awk -F, -v m="$1" '$1==m{print $2}' "$OUT/dependencies.csv"; }
check "$(dep 0047_assistant_writes)/$(dep 0049_assistant_operations)/$(dep 0050_scheduler_controls)" refuses/refuses/refuses "0047, 0049 and 0050 refuse without their base (nothing changed)"
check "$(dep 0046_assistant_action_kinds)/$(dep 0048_scheduler)/$(dep 0051_inventory_ledger)/$(dep 0053_definer_helper_scope)" applies/applies/applies/applies "0046, 0048, 0051 and 0053 need only 0001–0045"
# the chains are sufficient
clone base_0045 chain1; ok=ok; for m in 0046_assistant_action_kinds 0047_assistant_writes 0049_assistant_operations; do apply chain1 "$m" || ok="$m fails"; done
check "$ok" ok "chain 0046 → 0047 → 0049 is sufficient"
clone base_0045 chain2; ok=ok; for m in 0048_scheduler 0050_scheduler_controls; do apply chain2 "$m" || ok="$m fails"; done
check "$ok" ok "chain 0048 → 0050 is sufficient"

echo "== C. Order variants vs the canonical end state (catalog + data of every table)"
variant() {   # $1 name, rest = order
  local name="$1"; shift; clone base_0045 "$name"; local m
  for m in "$@"; do apply "$name" "$m" || { echo "   $name: $m refused ($(grep -oE 'BA00[0-9]{2}[^"]*' "$WORK/err" | head -1 | cut -c1-100))"; return 1; }; done
  snap "$name" > "$OUT/final_$name.tsv"
}
# assistant_action_kinds.created_at is the time of apply (differs between any two runs): that table is compared
# below without that column; every other line (catalog and data of every table) must be identical
norm() { grep -v -E '^data\|public\.assistant_action_kinds'"$(printf '\t')" "$1"; }
kinds() { DB="$1" ro -c "select md5(string_agg(kind||module||level||permissions::text||enabled, ',' order by kind)) from public.assistant_action_kinds"; }
variant c1_0053_first $PHASE3
check "$PHASE3" "0053_definer_helper_scope 0046_assistant_action_kinds 0047_assistant_writes 0048_scheduler 0049_assistant_operations 0050_scheduler_controls 0051_inventory_ledger 0052_mfa" "C1 rehearses exactly the phase-3 order of scripts/production/lib.sh (PHASE3)"
d1="$(diff <(norm "$OUT/final_canonical.tsv") <(norm "$OUT/final_c1_0053_first.tsv") | grep -c '^[<>]')"
diff <(norm "$OUT/final_canonical.tsv") <(norm "$OUT/final_c1_0053_first.tsv") > "$OUT/diff_c1_0053_first.txt"
check "$d1" 0 "C1: 0053 FIRST gives exactly the canonical end state (catalog, grants, policies, functions, data)"
check "$(kinds c1_0053_first)" "$(kinds "$DB")" "C1: same action kinds, levels and permissions (created_at aside)"
if variant c2_0052_early 0052_mfa 0046_assistant_action_kinds 0047_assistant_writes 0048_scheduler 0049_assistant_operations 0050_scheduler_controls 0051_inventory_ledger 0053_definer_helper_scope; then
  diff <(norm "$OUT/final_canonical.tsv") <(norm "$OUT/final_c2_0052_early.tsv") > "$OUT/diff_c2_0052_early.txt"
  d2="$(grep -c '^[<>] pol|' "$OUT/diff_c2_0052_early.txt")"
  echo "   C2: 0052 before 0046–0051 → $d2 policy lines differ from the canonical end state"
  check "$( [ "$d2" -gt 0 ] && echo differs || echo same)" differs "C2: 0052 applied early leaves later tables without its policy layer (order constraint confirmed)"
else check refused refused "C2: 0052 before 0046–0051 is refused"; fi

echo "== D. Reverse rollbacks 0053 → 0046 on the canonical database: back to exactly the 0045 state"
ok=ok; for m in 0053 0052 0051 0050 0049 0048 0047 0046; do
  psqlq -d "$DB" -f "$ROOT/supabase/rollback/${m}_rollback.sql" >/dev/null 2>"$WORK/err" || { ok="${m}_rollback refused: $(head -c 160 "$WORK/err")"; break; }
done
check "$ok" ok "rollbacks 0053 … 0046 apply in reverse order (no data of their modules yet)"
snap "$DB" > "$OUT/after_rollbacks.tsv"
diff "$OUT/snap_0045_platform_stabilization.tsv" "$OUT/after_rollbacks.tsv" > "$OUT/diff_rollbacks_vs_0045.txt"
check "$(grep -c '^[<>]' "$OUT/diff_rollbacks_vs_0045.txt")" 0 "after the rollbacks: catalog and data identical to the 0045 state"
for k in "${!BASE_COLS[@]}"; do COLS[$k]="${BASE_COLS[$k]}"; done
check "$(checksums)" "$base_sums" "today's data still identical after apply + rollback"

echo "== Summary of what each migration changes: $OUT/per_migration.txt"
echo; echo "Full Production path rehearsal (0005 → 0053): $pass passed, $fails failed"
exit $fails
