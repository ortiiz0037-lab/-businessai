#!/usr/bin/env bash
# =====================================================================
# READ-ONLY check of PRODUCTION from the owner's machine (no GitHub Actions): the replacement for the
# `production:inspect` / `production:plan:<migration>` labels while the GitHub Environment does not deliver its
# secrets. Two steps, both read-only, both already used by the workflows:
#   1. scripts/production/inspect.sh  — migration state, security baseline, previews (PASS/FAIL only);
#   2. scripts/production/run-local.sh MODE=plan TARGET=<next phase-1 migration> — the exact plan, no backup.
# It can NEVER apply anything: it refuses to start if MODE / CONFIRM_PRODUCTION / BACKUP_PASSPHRASE are set, and
# runs run-local.sh with MODE=plan only. Nothing is written to Production; nothing is stored on disk.
#
# From businessai-fase1/, in the PostgreSQL 17 container (any OS):
#   docker run --rm -it -v "$PWD":/w -w /w postgres:17 bash
#   apt-get update -qq && apt-get install -y -qq python3 >/dev/null     # inside the container (inspect.sh needs it)
#   bash scripts/production/local-plan.sh
# On Linux / macOS directly: bash 4+, psql 15+ and python3.
# The URL is asked for without echo (or taken from PRODUCTION_DB_URL if already exported). It is never printed.
# Env: [PRODUCTION_DB_URL], [TARGET=0005_security_baseline], [PG_BIN].
# =====================================================================
set -uo pipefail
(( BASH_VERSINFO[0] >= 4 )) || { echo "ERROR: bash 4 or later is required (use the postgres:17 container)"; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
source "$here/lib.sh"
# read-only by construction: anything that could enable an apply is refused
for v in MODE CONFIRM_PRODUCTION BACKUP_PASSPHRASE; do
  [[ -z "${!v:-}" ]] || { echo "ERROR: $v is set: this script is read-only. Unset it and run again. Nothing was done."; exit 1; }
done
TARGET=${TARGET:-0005_security_baseline}
is_phase1 "$TARGET" || { echo "ERROR: TARGET must be a phase-1 migration ($PHASE1). Nothing was done."; exit 1; }
if [[ -z "${PRODUCTION_DB_URL:-}" ]]; then
  [[ -t 0 ]] || { echo "ERROR: PRODUCTION_DB_URL is not set and there is no terminal to ask for it"; exit 1; }
  printf 'Production database URL (session pooler, not shown): ' >&2
  IFS= read -rs PRODUCTION_DB_URL; echo >&2
fi
export PRODUCTION_DB_URL
strict_production_url "$PRODUCTION_DB_URL" || exit 1
PG_BIN=${PG_BIN:-$(dirname "$(command -v psql 2>/dev/null || echo /nonexistent/psql)")}
export PG_BIN
for t in "$PG_BIN/psql" python3; do
  command -v "$t" >/dev/null || { echo "ERROR: $t is required (inside the container: apt-get install -y python3). Nothing was done."; exit 1; }
done

echo "######## 1/2 inspect (read-only)"
bash "$here/inspect.sh"; r1=$?
if (( r1 != 0 )); then echo "STOPPED: the inspection did not pass (exit $r1). Do not plan or apply any migration."; exit 1; fi
echo "######## 2/2 plan $TARGET (read-only)"
env -u MODE -u CONFIRM_PRODUCTION -u BACKUP_PASSPHRASE TARGET="$TARGET" MODE=plan bash "$here/run-local.sh"; r2=$?
if (( r2 != 0 )); then echo "STOPPED: the plan for $TARGET did not pass (exit $r2)."; exit 1; fi
echo "OK: Production inspected and $TARGET planned — read-only, nothing was written. Applying needs the owner's separate approval."
