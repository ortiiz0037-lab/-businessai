#!/usr/bin/env bash
# =====================================================================
# Rolls back ONE Staging-only migration (0054, 0053, 0046 … 0052) on STAGING and removes its record from
# ba_meta.applied_migrations, in ONE transaction (both happen or neither does).
# Started only by .github/workflows/staging-rollback.yml (owner-only labels) or by the local rehearsal.
#
# Usage: STAGING_DB_URL=… STAGING_PROJECT_REF=<ref> EXPECT_STAGING_REF=<ref> PRODUCTION_PROJECT_REF=<prod ref> \
#          [DRY_RUN=1 | CONFIRM_ROLLBACK=<target>] bash scripts/staging/rollback-migration.sh <target>
#   DRY_RUN=1                    checks everything and prints the plan; writes nothing.
#   CONFIRM_ROLLBACK=<target>    required to write; must repeat the target exactly.
#
# Refuses (nothing changed) when:
#   * the URL is not exactly the pinned Staging project, or looks like Production (ref, user, fingerprint),
#     or the database has no ba_meta.environment 'staging' marker;
#   * the target is not a Staging-only migration (scripts/staging/apply-migrations.sh STAGING_ONLY);
#   * its migration or rollback file is missing, or the rollback is not ONE transaction (one begin; one
#     commit; ending with commit;);
#   * the target is not recorded, or was recorded with a different content (sha256) than the file here;
#   * a LATER migration of the Staging order is recorded (strict reverse order: roll that one back first).
# After the commit, read-only checks (PASS / FAIL only, no business numbers printed — the logs are public):
#   record removed and the record count is one less; apply-migrations' dry run shows nothing pending and
#   the target as the first held draft; the permission matrix is 153; the target's own objects are gone;
#   business row counts identical before and after (compared, never printed).
# A failed post-check does NOT undo the rollback: restore from the encrypted backup (docs/STAGING_PLAN_0046_0053.md §6).
# =====================================================================
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); root="$here/../.."
source "$here/verify-lib.sh"
target="${1:-}"
die() { echo "ERROR: $*"; echo "Nothing was changed."; exit 1; }

# --- 1. target and files (no connection yet) ----------------------------------------------------------
[[ "$target" =~ ^[0-9]{4}_[a-z0-9_]+$ ]] || die "the target must be a migration name like 0053_definer_helper_scope"
staging_only="$(sed -n '/^STAGING_ONLY=(/,/^)/p' "$here/apply-migrations.sh" | grep -oE '^ +[0-9]{4}[a-z]?_[a-z0-9_]+' | tr -d ' ')"
grep -qx "$target" <<<"$staging_only" || die "$target is not a Staging-only migration (only: $(paste -sd' ' - <<<"$staging_only"))"
mig="$root/supabase/migrations/$target.sql"; rb="$root/supabase/rollback/${target%%_*}_rollback.sql"
[[ -f "$mig" ]] || die "missing migration file $target.sql"
[[ -f "$rb" ]] || die "missing rollback file ${target%%_*}_rollback.sql"
[[ "$(grep -c '^begin;$' "$rb")" == 1 && "$(grep -c '^commit;$' "$rb")" == 1 && "$(grep -v '^[[:space:]]*$' "$rb" | tail -1)" == "commit;" ]] \
  || die "the rollback file is not exactly one transaction (one begin;, one commit;, ending with commit;)"
sum="$(sha256sum "$mig" | cut -d' ' -f1)"
# later = after the target in the Staging order (ORDER then STAGING_ONLY): those must not be recorded
order="$(sed -n -e '/^ORDER=(/,/^)/p' -e '/^STAGING_ONLY=(/,/^)/p' "$here/apply-migrations.sh" | grep -oE '^ +[0-9]{4}[a-z]?_[a-z0-9_]+' | tr -d ' ')"
later="$(sed -n "/^$target\$/,\$p" <<<"$order" | tail -n +2)"
later_q="$(sed "s/.*/'&'/" <<<"$later" | paste -sd, -)"
if [[ "${DRY_RUN:-}" != 1 ]]; then
  [[ "${CONFIRM_ROLLBACK:-}" == "$target" ]] || die "CONFIRM_ROLLBACK must repeat the target ($target) to write; use DRY_RUN=1 for the plan"
fi

# --- 2. project guards -----------------------------------------------------------------------------------
strict_staging_url "${STAGING_DB_URL:-}" "${EXPECT_STAGING_REF:-}" "${PRODUCTION_PROJECT_REF:-}" || die "refused by the Staging URL guard"
[[ "${STAGING_PROJECT_REF:-}" == "$EXPECT_STAGING_REF" ]] || die "STAGING_PROJECT_REF is not the pinned Staging project"
ro() { PGOPTIONS='-c default_transaction_read_only=on' PGCONNECT_TIMEOUT=15 psql "$STAGING_DB_URL" -X -q -tA -v ON_ERROR_STOP=1 "$@"; }
fp="$(ro -c "select (to_regprocedure('public.can_edit_company_profile(uuid)') is not null)::int
  + (select count(*) from pg_policies where schemaname = 'public' and policyname in ('payments_update_own_company', 'payments_delete_own_company'))::int")" \
  || die "cannot connect to the Staging database"
[[ "$fp" == 0 ]] || die "this database looks like PRODUCTION (objects created outside the repository found)"
marker="$(ro -c "select case when to_regclass('ba_meta.environment') is null then '' else (select coalesce(string_agg(name, ','), '') from ba_meta.environment) end")" \
  || die "cannot read the environment marker"
[[ "$marker" == staging ]] || die "the database has no ba_meta.environment 'staging' marker"
echo "PASS: Staging project, not Production, marker staging"

# --- 3. record checks ------------------------------------------------------------------------------------
recorded="$(ro -c "select coalesce((select sha256 from ba_meta.applied_migrations where name = '$target'), '')")" || die "cannot read the migration record"
[[ -n "$recorded" ]] || die "$target is not recorded in ba_meta.applied_migrations (nothing to roll back)"
[[ "$recorded" =~ ^[0-9a-f]{64}$ && "$recorded" == "$sum" ]] || die "$target was recorded with another content than supabase/migrations/$target.sql here"
n_later="$([[ -z "$later_q" ]] && echo 0 || ro -c "select count(*) from ba_meta.applied_migrations where name in ($later_q)")" || die "cannot read the migration record"
[[ "$n_later" == 0 ]] || die "a later migration of the Staging order is recorded: roll back in reverse order (the last applied first)"
n_before="$(ro -c "select count(*) from ba_meta.applied_migrations")" || die "cannot read the migration record"
echo "PASS: $target recorded with the content of the file here; no later migration recorded"
echo "Plan: run supabase/rollback/${target%%_*}_rollback.sql and remove the record of $target in ONE transaction; records $n_before → $((n_before - 1))"
if [[ "${DRY_RUN:-}" == 1 ]]; then echo "DRY RUN: checks passed; nothing was changed."; exit 0; fi

# --- 4. the rollback and the record, one transaction -----------------------------------------------------
snap="$(mktemp)"; trap 'rm -f "$snap"' EXIT
( umask 077; business_counts > "$snap" ) && [[ -s "$snap" ]] || die "cannot read the business row counts before the rollback"
body="$(grep -v -e '^begin;$' -e '^commit;$' "$rb")"
out="$( { printf 'begin;\nset local lock_timeout = %s;\n' "'5s'"
          printf '%s\n' "$body"
          printf "do \$ba\$ begin\n  delete from ba_meta.applied_migrations where name = '%s' and sha256 = '%s';\n  if not found then raise exception 'BA-ROLLBACK: the record of %s changed during the rollback'; end if;\nend \$ba\$;\ncommit;\n" "$target" "$sum" "$target"
        } | PGOPTIONS='-c client_min_messages=warning' PGCONNECT_TIMEOUT=15 psql "$STAGING_DB_URL" -X -q -v ON_ERROR_STOP=1 2>&1)"
rc=$?
if [[ $rc -ne 0 ]]; then
  echo "ERROR: the rollback transaction failed (psql exit $rc) and was ROLLED BACK by PostgreSQL:"
  grep -E 'ERROR|BA-' <<<"$out" | head -5
  echo "Nothing was changed."; exit 1
fi
echo "OK: rollback of $target committed (migration objects and record removed together)"

# --- 5. read-only checks after the commit ---------------------------------------------------------------
fail=0
ok() { if [[ "$1" == "$2" ]]; then echo "PASS: $3"; else fail=1; echo "FAIL: $3"; fi; }
ok "$(ro -c "select count(*) from ba_meta.applied_migrations where name = '$target'")" 0 "$target is no longer recorded"
ok "$(ro -c "select count(*) from ba_meta.applied_migrations")" "$((n_before - 1))" "the record has one migration less ($((n_before - 1)))"
plan="$(APPROVED_DRAFTS= DRY_RUN=1 bash "$here/apply-migrations.sh" 2>&1)"
ok "$(grep -c '^No pending migrations\.$' <<<"$plan")" 1 "apply-migrations dry run: nothing pending"
ok "$(grep '^Held' <<<"$plan" | sed 's/^Held[^:]*: //' | cut -d' ' -f1)" "$target" "apply-migrations dry run: $target is the first held draft again"
ok "$(ro -c "select count(*) from public.role_permissions")" 153 "permission matrix: 153 rows"
case "$target" in
  0054_ai_spend_guard)          gone="public:ai_spend_reserve public:ai_spend_settle public:ai_spend_status private:ai_spend_resume" ;;
  0053_definer_helper_scope)    gone="private:helper_trusted private:inv_on_hand" ;;
  0046_assistant_action_kinds)  gone="table:assistant_action_kinds" ;;
  0047_assistant_writes)        gone="table:document_emails public:assistant_decide_strong" ;;
  0048_scheduler)               gone="table:scheduler_runs public:scheduler_run" ;;
  0049_assistant_operations)    gone="kind:inventory_po_draft" ;;
  0050_scheduler_controls)      gone="table:scheduler_settings public:scheduler_set_job" ;;
  0051_inventory_ledger)        gone="table:inventory_ledger_settings public:inventory_ledger_status" ;;
  0052_mfa)                     gone="public:mfa_session_status" ;;
esac
for o in $gone; do
  kind=${o%%:*}; name=${o#*:}
  case "$kind" in
    table)   q="select to_regclass('public.$name') is null" ;;
    public)  q="select not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = '$name')" ;;
    private) q="select not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'ba_private' and p.proname = '$name')" ;;
    kind)    q="select to_regclass('public.assistant_action_kinds') is null or not exists (select 1 from public.assistant_action_kinds where kind = '$name')" ;;
  esac
  ok "$(ro -c "$q")" t "$kind $name removed"
done
if [[ "$target" == 0053_definer_helper_scope ]]; then
  ok "$(ro -c "select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.prokind = 'f' and pg_get_functiondef(p.oid) like '%helper_trusted%'")" 0 "no public function still calls helper_trusted"
fi
compare_business_counts "$snap" || fail=1
[[ $fail -eq 0 ]] && echo "OK: $target rolled back and verified (record removed)" \
  || echo "STOPPED: post-checks failed after the rollback was committed. Restore from the encrypted backup (docs/STAGING_PLAN_0046_0053.md §6)."
exit $fail
