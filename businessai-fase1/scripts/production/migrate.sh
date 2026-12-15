#!/usr/bin/env bash
# =====================================================================
# ONE migration on PRODUCTION (pinned project rugqcumiuqrjbfwpuslm) — called by
# .github/workflows/production-migrate.yml after the owner approved the run in the GitHub
# Environment "production" and after a verified, encrypted backup (backup.sh) of this very moment.
#
#   MODE=plan   READ-ONLY: works out the next migration from the catalog (inspect_migration_state.sql)
#               and checks it is exactly TARGET. Prints what --apply would run. Writes nothing.
#   MODE=apply  same checks, then runs supabase/migrations/TARGET.sql (one file = one transaction with
#               lock_timeout 5 s: a failure changes nothing), then verifies: TARGET now applied, every
#               later migration still not applied, nothing PARTIAL, the business tables' CONTENT checksums
#               unchanged, and the step-specific checks. A failed verification does NOT roll back
#               (rollback is a separate owner decision: supabase/RUNBOOK.md §10).
# Production has no record table: the state is read from what each migration leaves in the catalog, so
# no Staging-only object (ba_meta) is ever created here.
# Phase 2 (0010 onwards) also needs PHASE2_DECISION (owner decision on companies without a subscription,
# docs/PRODUCTION_GRACE_OPTIONS.md): "a" (apply with Stripe LIVE ready) or "b" (grace period, once its own
# migration exists and was applied) — otherwise it refuses. Postponing (option c) simply means no phase 2 run.
# Phase 3 (0053, 0046 … 0052, docs/PRODUCTION_MIGRATION_PLAN.md §13) also needs PHASE3_APPROVED=yes (a separate
# owner decision) and, for 0052_mfa, MFA_APP_READY=yes: the owner confirms that the app deployed on Production
# already asks for the second factor (otherwise 0052 would lock out users who enrolled one; risk R7).
# Env: PRODUCTION_DB_URL, TARGET, MODE, [PHASE2_DECISION], [PHASE3_APPROVED], [MFA_APP_READY], [PG_BIN].
# Prints no data, no URL.
#   SQL_TRANSPORT=https: MODE=plan only, over the read-only HTTPS endpoint (sql-https.mjs); no DB URL.
# =====================================================================
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
source "$here/lib.sh"
ROOT=$(cd "$here/../.." && pwd)
TARGET="${TARGET:-}"; MODE="${MODE:-plan}"
[[ "$MODE" == plan || "$MODE" == apply ]] || { echo "ERROR: MODE must be plan or apply"; exit 1; }
HTTPS=0
if [[ "${SQL_TRANSPORT:-psql}" == https ]]; then
  # the HTTPS transport is read-only: it can only plan, never apply
  [[ "$MODE" == plan ]] || { echo "ERROR: SQL_TRANSPORT=https can only plan (it has no write access). Nothing was done."; exit 1; }
  HTTPS=1
else
  strict_production_url "${PRODUCTION_DB_URL:-}" || exit 1
fi
grep -qx -- "$TARGET" <<<"$(prod_order)" || { echo "ERROR: '$TARGET' is not a Production migration (0005 … 0045 in ORDER, then phase 3: $PHASE3)"; exit 1; }
file="$ROOT/supabase/migrations/$TARGET.sql"; [[ -f "$file" ]] || { echo "ERROR: $TARGET.sql not found"; exit 1; }
if ! is_phase1 "$TARGET"; then
  case "${PHASE2_DECISION:-}" in
    a) ;;
    b) [[ -n "$(ls "$ROOT"/supabase/migrations/*grace*.sql 2>/dev/null)" ]] || { echo "ERROR: decision b (grace period) needs its reviewed grace migration first; none exists yet. Nothing was done."; exit 1; } ;;
    *) echo "ERROR: $TARGET is phase $(prod_phase "$TARGET"): it needs the owner's decision on companies without a subscription (PHASE2_DECISION = a or b; see docs/PRODUCTION_GRACE_OPTIONS.md). Nothing was done."; exit 1 ;;
  esac
fi
if is_phase3 "$TARGET"; then
  [[ "${PHASE3_APPROVED:-}" == yes ]] || { echo "ERROR: $TARGET is phase 3: it needs the owner's separate approval (PHASE3_APPROVED = yes; docs/PRODUCTION_MIGRATION_PLAN.md §13.8). Nothing was done."; exit 1; }
  if [[ "$TARGET" == 0052_mfa ]]; then
    [[ "${MFA_APP_READY:-}" == yes ]] || { echo "ERROR: 0052_mfa needs MFA_APP_READY = yes: the owner confirms the app deployed on Production asks for the second factor (otherwise users with an enrolled factor are locked out; supabase/inspect/inspect_mfa_factors.sql). Nothing was done."; exit 1; }
  fi
fi
if (( HTTPS )); then
  ro() { node "$here/sql-https.mjs" -tA "$@"; }
else
PG_BIN=${PG_BIN:-$(dirname "$(command -v psql)")}
ro() { PGOPTIONS='-c default_transaction_read_only=on' PGCONNECT_TIMEOUT=15 "$PG_BIN/psql" "$PRODUCTION_DB_URL" -X -q -tA -v ON_ERROR_STOP=1 "$@"; }
fi
fail=0
ok() { if [[ "$1" == "$2" ]]; then echo "PASS: $3"; else fail=1; echo "FAIL: $3 (got '$1', want '$2')"; fi; }

echo "== 1. Where Production stands (read-only)"
state="$(ro -f "$ROOT/supabase/inspect/inspect_migration_state.sql")" || { echo "ERROR: cannot read the migration state (read-only)"; exit 1; }
next="$(next_migration <<<"$state")" || { echo "$next"; echo "Nothing was done."; exit 1; }
echo "next migration in ORDER: $next"
ok "$next" "$TARGET" "the requested migration is exactly the next one"
[[ $fail -eq 0 ]] || { echo "STOPPED: $TARGET is not the next migration. Nothing was done."; exit 1; }
echo "file: $TARGET.sql · sha256 $(sha256sum "$file" | cut -c1-16) · $(wc -l < "$file") lines · phase $(prod_phase "$TARGET")"
verify_row() { ro -f "$ROOT/supabase/inspect/verify_after_migrations.sql" | tr '|' ','; }
if is_phase1 "$TARGET"; then
  # The catalog must be exactly what the previous step left (RUNBOOK §3): otherwise Production changed since
  # the inspection / the previous step, and nothing is applied.
  want_before="$(verify_before "$TARGET")"
  ok "$(verify_row)" "$want_before" "verify_after_migrations before $TARGET = $want_before (RUNBOOK §3)"
  [[ $fail -eq 0 ]] || { echo "STOPPED: the catalog is not the expected state before $TARGET. Nothing was done."; exit 1; }
fi
if [[ "$MODE" == plan ]]; then echo "PLAN ONLY — nothing was written. --apply would run exactly $TARGET.sql in one transaction."; exit 0; fi

echo "== 2. Apply $TARGET (one transaction)"
snapshot_cols && before="$(checksums)" || { echo "ERROR: cannot checksum the business tables"; exit 1; }
PGCONNECT_TIMEOUT=15 "$PG_BIN/psql" "$PRODUCTION_DB_URL" -X -q -v ON_ERROR_STOP=1 -f "$file" > /tmp/ba-prod-apply.out 2>&1
rc=$?
grep -oE 'BA[0-9a-z]+[^"]*' /tmp/ba-prod-apply.out | head -5 | sed 's/^/    /'
rm -f /tmp/ba-prod-apply.out
[[ $rc -eq 0 ]] || { echo "STOPPED: $TARGET failed (exit $rc). The transaction was rolled back: nothing changed."; exit 1; }
echo "PASS: $TARGET committed"

echo "== 3. Verify (read-only)"
state="$(ro -f "$ROOT/supabase/inspect/inspect_migration_state.sql")" || { echo "ERROR: cannot read the migration state"; exit 1; }
ok "$(awk -F'|' -v m="$TARGET" '$1==m{print $2}' <<<"$state")" applied "$TARGET detected as applied"
after_next="$(next_migration <<<"$state")"; rc=$?
ok "$rc" 0 "state is still a clean prefix of the order (nothing PARTIAL, nothing later applied): next is $after_next"
after="$(checksums)"
ok "$(diff <(echo "$before") <(echo "$after") | grep -c '^[<>]')" 0 "existing companies, members, profiles, subscriptions, clients, documents, payments and users unchanged (row count + content checksum)"
if is_phase1 "$TARGET"; then
  ok "$(verify_row)" "${VERIFY_AFTER[$TARGET]}" "verify_after_migrations after $TARGET = ${VERIFY_AFTER[$TARGET]} (RUNBOOK §3)"
fi
[[ "$TARGET" == 0014a_permissions ]] && ok "$(ro -f "$ROOT/supabase/inspect/verify_0014a.sql" | tail -1)" OK "verify_0014a"
declare -A MATRIX=([0037_studio_branches]=130 [0038_studio_finance]=130 [0039_catalog]=135 [0040_assistant_finance]=135 [0041_studio_advanced]=135 [0042_banking]=135 [0043_inventory]=143 [0044_pos]=153 [0045_platform_stabilization]=153)
if is_phase3 "$TARGET"; then
  MATRIX[$TARGET]=153
  want_kinds="${KINDS_AFTER[$TARGET]}"
  if [[ -z "$want_kinds" ]]; then
    ok "$(ro -c "select to_regclass('public.assistant_action_kinds') is null")" t "assistant action kinds: table not created yet (0046 comes later)"
  else
    ok "$(ro -c "select count(*) from public.assistant_action_kinds")" "$want_kinds" "assistant action kinds: $want_kinds rows (levels draft / write / important only, by constraint)"
  fi
fi
[[ -n "${MATRIX[$TARGET]:-}" ]] && ok "$(ro -c "select count(*) from public.role_permissions")" "${MATRIX[$TARGET]}" "permission matrix: ${MATRIX[$TARGET]} rows"
[[ $fail -eq 0 ]] && echo "OK: $TARGET applied and verified on Production" || echo "STOPPED: $TARGET verification failed. It is NOT rolled back automatically: review (supabase/RUNBOOK.md §10)."
exit $fail
