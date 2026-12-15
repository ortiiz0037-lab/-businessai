#!/usr/bin/env bash
# Local rehearsal of the PHASE-1 procedure exactly as the owner will run it (scripts/production/run-local.sh, which
# calls the real migrate.sh and backup.sh), against a throw-away PostgreSQL that stands in for Production: the
# INSPECTED shape with legacy data (base of scenario 53). Never connects to Supabase.
# The stand-in is reached through a URL that passes the Production guard (user postgres.<ref>, host
# db.<ref>.supabase.co) and whose libpq query parameters (host / port / user) point at the local socket.
# Checks: refusals before anything is written (no confirmation, no key, wrong order, phase 2, changed catalog,
# a backup whose restore test fails); then the 5 phase-1 steps, each with a verified encrypted backup before and
# after, the RUNBOOK §3 catalog values before and after, and existing data unchanged.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
LOCAL="$ROOT/supabase/tests/local"; MIG="$ROOT/supabase/migrations"
PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
[ -x "$PG_BIN/initdb" ] || { echo "initdb not found; set PG_BIN" >&2; exit 2; }
export PG_BIN
source "$HERE/lib.sh"

pass=0; fails=0
check() { if [[ "$1" == "$2" ]]; then echo "PASS: $3"; pass=$((pass+1)); else echo "FAIL: $3 (got '$1', want '$2')"; fails=$((fails+1)); fi; }

WORK="$(mktemp -d)"; RUNAS=()
if [ "$(id -u)" = "0" ]; then RUNAS=(runuser -u postgres --); chown postgres "$WORK"; fi
chmod 755 "$WORK"
PORT="${PGTEST_PORT:-54341}"; export SCRATCH_PORT="${SCRATCH_PORT:-54342}"
cleanup() { "${RUNAS[@]}" "$PG_BIN/pg_ctl" -D "$WORK/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT
"${RUNAS[@]}" "$PG_BIN/initdb" -D "$WORK/data" -U postgres -A trust >/dev/null
"${RUNAS[@]}" "$PG_BIN/pg_ctl" -D "$WORK/data" -o "-k $WORK -p $PORT -c listen_addresses=''" -l "$WORK/log" -w start >/dev/null
DB=prod_standin
psqlq() { PGOPTIONS="-c client_min_messages=warning" "${RUNAS[@]}" "$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -h "$WORK" -p "$PORT" -U postgres "$@"; }
ro() { PGOPTIONS="-c default_transaction_read_only=on" "${RUNAS[@]}" "$PG_BIN/psql" -X -q -tA -v ON_ERROR_STOP=1 -h "$WORK" -p "$PORT" -U postgres -d "$DB" "$@"; }
verify_now() { ro -f "$ROOT/supabase/inspect/verify_after_migrations.sql" | tr '|' ','; }
next_now() { ro -f "$ROOT/supabase/inspect/inspect_migration_state.sql" | next_migration; }

echo "== Production stand-in: inspected shape + legacy data"
psqlq -d postgres -c "create database $DB" >/dev/null
for f in "$LOCAL/00_supabase_shim.sql" "$MIG/0001_multitenant_core.sql" "$MIG/0003_company_profile.sql" "$MIG/0004_stripe_subscriptions.sql" "$LOCAL/01_business_fixture.sql" "$LOCAL/53_production_legacy_seed.sql"; do
  psqlq -d "$DB" -f "$f" >/dev/null || { echo "FAIL: cannot build the stand-in ($f)"; exit 1; }
done
p=$PRODUCTION_REF
export PRODUCTION_DB_URL="postgresql://postgres.$p:rehearsal@db.$p.supabase.co:5432/$DB?host=$WORK&port=$PORT&user=postgres"
check "$(strict_production_url "$PRODUCTION_DB_URL" >/dev/null && echo accept)" accept "the stand-in URL passes the Production guard"
check "$("$PG_BIN/psql" "$PRODUCTION_DB_URL" -X -tA -c 'select current_database()')" "$DB" "…and reaches the local stand-in only (libpq host override)"
check "$(next_now)" 0005_security_baseline "stand-in state: next is 0005"
check "$(verify_now)" "$VERIFY_BASELINE" "stand-in catalog = Production baseline of RUNBOOK §3 ($VERIFY_BASELINE)"
snapshot_cols >/dev/null; base_sums="$(checksums)"
declare -A BASE_COLS=(); for k in "${!COLS[@]}"; do BASE_COLS[$k]="${COLS[$k]}"; done

export OUT_DIR="$WORK/backups" BACKUP_PASSPHRASE="rehearsal-passphrase-0123456789"
enc_count() { ls "$OUT_DIR"/*.tar.enc 2>/dev/null | wc -l | tr -d ' '; }
run() { bash "$HERE/run-local.sh" > "$WORK/run.out" 2>&1; echo $?; }

echo "== Refusals: nothing is dumped or applied"
check "$(TARGET=0005_security_baseline MODE=apply run)" 1 "apply without CONFIRM_PRODUCTION is refused"
check "$(grep -c 'needs CONFIRM_PRODUCTION' "$WORK/run.out")" 1 "…with the reason"
check "$(BACKUP_PASSPHRASE=short TARGET=0005_security_baseline MODE=apply CONFIRM_PRODUCTION=$p run)" 1 "apply without a 16+ character backup key is refused"
check "$(TARGET=0007_storage_company_assets MODE=apply CONFIRM_PRODUCTION=$p run)" 1 "a migration that is not the next one is refused (0007 before 0005)"
check "$(grep -c 'not the next migration' "$WORK/run.out")" 1 "…by the plan"
check "$(TARGET=0010_billing MODE=plan run)" 1 "phase 2 is refused by the local wrapper"
check "$(enc_count)" 0 "no backup was taken by a refused run"
check "$(next_now)" 0005_security_baseline "nothing applied by a refused run"

echo "== A catalog that changed since the inspection stops everything"
psqlq -d "$DB" -c "create policy rehearsal_extra on public.clients for select to authenticated using (false)" >/dev/null
check "$(TARGET=0005_security_baseline MODE=apply CONFIRM_PRODUCTION=$p run)" 1 "an extra policy (catalog differs from RUNBOOK §3) stops the run"
check "$(grep -c 'not the expected state before 0005_security_baseline' "$WORK/run.out")" 1 "…before any backup or change"
check "$(enc_count)/$(next_now)" "0/0005_security_baseline" "no backup taken, nothing applied"
psqlq -d "$DB" -c "drop policy rehearsal_extra on public.clients" >/dev/null

echo "== A backup whose restore test fails stops the migration"
# (TRUNCATE revoked so the RUNBOOK §3 catalog row stays the baseline: only the restore test can catch it)
psqlq -d "$DB" -c "create extension citext" -c "create table public.rehearsal_unrestorable (v citext)" -c "insert into public.rehearsal_unrestorable values ('x')" \
  -c "revoke truncate on public.rehearsal_unrestorable from anon, authenticated" >/dev/null
check "$(verify_now)" "$VERIFY_BASELINE" "(the unrestorable table leaves the catalog row at the baseline)"
check "$(TARGET=0005_security_baseline MODE=apply CONFIRM_PRODUCTION=$p run)" 1 "a backup that does not restore identically stops the run"
check "$(grep -c 'restore test failed: this backup does NOT count' "$WORK/run.out")/$(grep -c '0005_security_baseline was NOT applied' "$WORK/run.out")" 1/1 "…and 0005 is NOT applied"
check "$(next_now)" 0005_security_baseline "state unchanged after the failed backup"
check "$(enc_count)" 0 "a backup that failed its restore test is not kept"
psqlq -d "$DB" -c "drop table public.rehearsal_unrestorable" -c "drop extension citext" >/dev/null

echo "== local-plan.sh: the owner's read-only check (inspect + plan) can never apply"
lp() { env -u BACKUP_PASSPHRASE "$@" bash "$HERE/local-plan.sh" > "$WORK/lp.out" 2>&1 </dev/null; echo $?; }
check "$(lp MODE=apply)" 1 "local-plan.sh refuses to start with MODE set"
check "$(lp CONFIRM_PRODUCTION=$p)" 1 "…with CONFIRM_PRODUCTION set"
check "$(lp BACKUP_PASSPHRASE=rehearsal-passphrase-0123456789)" 1 "…with BACKUP_PASSPHRASE set"
check "$(lp TARGET=0010_billing)" 1 "…with a phase-2 target"
check "$(lp PG_BIN=/nonexistent)" 1 "…without psql (a missing tool stops it before connecting)"
grep -q "is required" "$WORK/lp.out" || echo "FAIL: no clear message for a missing tool"
check "$(lp PRODUCTION_DB_URL=postgresql://postgres:x@db.otherproject.supabase.co:5432/postgres)" 1 "…with a URL that is not the pinned Production project"
check "$(lp)" 0 "inspect + plan of 0005 pass on the stand-in"
grep -q '^OK: Production inspected' "$WORK/lp.out" || sed -n '1,60p' "$WORK/lp.out"
check "$(grep -c '^OK: Production inspected and 0005_security_baseline planned' "$WORK/lp.out")" 1 "…and it says so"
check "$(enc_count)/$(next_now)" "0/0005_security_baseline" "local-plan.sh took no backup and applied nothing"

echo "== HTTPS transport (sql-https.mjs): same output as psql, read-only, plan only"
# a local stand-in for POST /v1/projects/<ref>/database/query/read-only, backed by the stand-in database in a
# read-only session (rehearsal only: sql-https.mjs accepts no other non-Supabase base than http://127.0.0.1:<port>)
cat > "$WORK/fake-api.mjs" <<'JS'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
const [psql, url] = process.argv.slice(2)
const path = '/v1/projects/rugqcumiuqrjbfwpuslm/database/query/read-only'
const srv = createServer((req, res) => {
  let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
    if (req.method !== 'POST' || req.url !== path) { res.writeHead(404).end('{"message":"not found"}'); return }
    try {
      const { query } = JSON.parse(b)
      const out = execFileSync(psql, [url, '-X', '-q', '-tA', '-v', 'ON_ERROR_STOP=1', '-c', `select coalesce(json_agg(t), '[]'::json) from (${query}) t`],
        { env: { ...process.env, PGOPTIONS: '-c default_transaction_read_only=on' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      res.writeHead(201, { 'content-type': 'application/json' }).end(out)
    } catch (e) { res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ message: String(e.stderr || 'failed').split('\n')[0] })) }
  })
})
srv.listen(0, '127.0.0.1', () => console.log(srv.address().port))
JS
# loopback only (the rehearsal runs with no network, e.g. under `unshare -n`, where lo starts down)
python3 -I -c 'import socket,fcntl,struct; fcntl.ioctl(socket.socket(), 0x8914, struct.pack("16sH", b"lo", 0x1|0x8|0x40))' 2>/dev/null || true
coproc FAKE { exec node "$WORK/fake-api.mjs" "$PG_BIN/psql" "$PRODUCTION_DB_URL"; }
read -r -t 20 api_port <&"${FAKE[0]}"
export SQL_HTTPS_BASE="http://127.0.0.1:$api_port"
sums_before="$(checksums)"
bash "$HERE/inspect.sh" > "$WORK/inspect-psql.out" 2>&1; r_psql=$?
SQL_TRANSPORT=https bash "$HERE/inspect.sh" > "$WORK/inspect-https.out" 2>&1; r_https=$?
check "$r_psql/$r_https" "0/0" "inspect.sh passes over psql and over HTTPS"
check "$(cmp -s "$WORK/inspect-psql.out" "$WORK/inspect-https.out" && echo same || { diff "$WORK/inspect-psql.out" "$WORK/inspect-https.out" | head -20 >&2; echo differs; })" same "…with byte-identical output"
(cd "$ROOT" && TARGET=0005_security_baseline MODE=plan bash "$HERE/migrate.sh") > "$WORK/plan-psql.out" 2>&1; r_psql=$?
(cd "$ROOT" && SQL_TRANSPORT=https TARGET=0005_security_baseline MODE=plan bash "$HERE/migrate.sh") > "$WORK/plan-https.out" 2>&1; r_https=$?
check "$r_psql/$r_https" "0/0" "plan of 0005 passes over psql and over HTTPS"
check "$(cmp -s "$WORK/plan-psql.out" "$WORK/plan-https.out" && echo same || echo differs)" same "…with byte-identical output"
check "$(SQL_TRANSPORT=https TARGET=0005_security_baseline MODE=apply CONFIRM_PRODUCTION=$p bash "$HERE/migrate.sh" >/dev/null 2>&1; echo $?)" 1 "migrate.sh refuses MODE=apply over HTTPS"
# each refusal must come from the database for the right reason (not from an unreachable server)
sh_https() { node "$HERE/sql-https.mjs" -tA -c "$1" 2>&1; echo "exit=$?"; }
check "$(sh_https 'select 1 as one, true as t, null::text as n')" "$(printf '1|t|\nexit=0')" "control: a SELECT answers through the local endpoint, formatted like psql -tA"
check "$(sh_https 'delete from public.clients' | grep -c 'HTTP 500: ERROR:  syntax error')" 1 "a DELETE cannot run through sql-https.mjs (syntax error once wrapped)"
check "$(sh_https 'select 1; delete from public.clients' | grep -c 'HTTP 500: ERROR:  syntax error')" 1 "…nor a second statement"
check "$(sh_https 'with d as (delete from public.clients returning 1) select * from d' | grep -c 'HTTP 500: ERROR:  WITH clause containing a data-modifying statement must be at the top level')" 1 "…nor a data-modifying WITH"
check "$(SQL_HTTPS_BASE=https://example.com node "$HERE/sql-https.mjs" -tA -c 'select 1' >/dev/null 2>&1; echo $?)" 1 "sql-https.mjs refuses any other host"
check "$(checksums)" "$sums_before" "the HTTPS checks changed nothing in the database"
check "$(enc_count)/$(next_now)" "0/0005_security_baseline" "…no backup, nothing applied"
unset SQL_HTTPS_BASE; kill "$FAKE_PID" 2>/dev/null; wait "$FAKE_PID" 2>/dev/null

echo "== Phase 1: plan, backup before, apply, verify, backup after — one migration at a time"
step=0
for m in $PHASE1; do
  check "$(TARGET=$m MODE=plan run)" 0 "$m: plan passes (it is the next one; catalog = $(verify_before "$m"))"
  n0=$(enc_count)
  check "$(TARGET=$m MODE=apply CONFIRM_PRODUCTION=$p run)" 0 "$m: applied through run-local.sh"
  grep -qE '^(STOPPED|FAIL)' "$WORK/run.out" && sed -n '1,80p' "$WORK/run.out"
  check "$(grep -c "PASS: verify_after_migrations after $m" "$WORK/run.out")" 1 "$m: catalog after = ${VERIFY_AFTER[$m]} (checked by migrate.sh)"
  check "$(verify_now)" "${VERIFY_AFTER[$m]}" "$m: catalog after, read independently"
  check "$(( $(enc_count) - n0 ))" 2 "$m: two new encrypted backups (before and after)"
  check "$(grep -c 'OK: Production backup' "$WORK/run.out")" 2 "$m: both backups passed the restore test and the encryption check"
  step=$((step+1))
done
check "$step" 5 "5 / 5 phase-1 steps"
check "$(next_now)" 0010_billing "after phase 1 the next migration is 0010 (phase 2, not run)"
check "$(TARGET=0010_billing MODE=apply CONFIRM_PRODUCTION=$p run)" 1 "0010 is refused by the phase-1 wrapper"
for k in "${!BASE_COLS[@]}"; do COLS[$k]="${BASE_COLS[$k]}"; done
check "$(checksums)" "$base_sums" "existing data identical to before phase 1 (row counts + content checksums, 8 tables)"

echo "== The backups themselves"
check "$(ls "$OUT_DIR" | grep -vcE '\.tar\.enc$')" 0 "only encrypted bundles are kept: no plaintext file of any kind"
first=$(ls "$OUT_DIR"/production-before-0005_security_baseline-*.tar.enc | head -1)
mkdir -p "$WORK/open"
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:BACKUP_PASSPHRASE -in "$first" | tar -C "$WORK/open" -xf - 2>/dev/null
check "$(ls "$WORK/open" | grep -c '\.dump$')" 1 "the backup before 0005 decrypts with the key and contains the dump"
check "$("$PG_BIN/pg_restore" --list "$WORK/open"/*.dump >/dev/null 2>&1 && echo readable)" readable "…which pg_restore can read"
check "$(grep -c 'migration-state\|checksums\|storage-policies\|definer-functions' <(ls "$WORK/open"))" 4 "…with the state, the checksums and what the 0007 / 0008 rollbacks need"
check "$(BACKUP_PASSPHRASE=wrong-key-wrong-key openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:BACKUP_PASSPHRASE -in "$first" >/dev/null 2>&1 && echo opened || echo refused)" refused "a wrong key cannot open it"

echo; echo "Phase-1 procedure rehearsal: $pass passed, $fails failed"
exit $fails
