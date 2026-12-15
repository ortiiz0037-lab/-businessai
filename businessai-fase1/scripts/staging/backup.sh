#!/usr/bin/env bash
# =====================================================================
# Logical backup of the STAGING database, verified by a real restore.
# READ-ONLY on Staging: every session it opens there is read-only
# (default_transaction_read_only=on); pg_dump only takes ACCESS SHARE locks.
#
#   1. Guards: strict staging URL (verify-lib.sh: user postgres.<staging ref>,
#      Production ref required and refused), not production-shaped, staging marker.
#   2. Live facts (read-only): server version, ba_meta.applied_migrations count
#      (EXPECT_APPLIED, REQUIRED: no default) and exact row counts of every table
#      of the dumped schemas (kept in counts-live.tsv, never printed).
#   3. pg_dump -Fc of the schemas public, ba_meta, ba_private, auth and storage
#      (the application data, its records, the users and the storage metadata).
#   4. Integrity: pg_restore --list readable, TABLE DATA entries, size, sha256.
#   5. Restore test (RESTORE_PSQL / RESTORE_HOST given): restore into a throw-away
#      database of a scratch server and compare the row count of EVERY table with
#      the live counts: any difference is a failure.
#   6. Optional encryption (BACKUP_PASSPHRASE set): AES-256-CBC, PBKDF2 600 000
#      iterations, for the dump AND for details.tar (manifest.txt + counts-live.tsv);
#      each encrypted file is decrypted again and its sha256 compared, then the
#      plaintext copies are deleted. checksums.txt (sha256sum format) lists the sha256
#      of the two encrypted files only. Without a passphrase nothing is meant to leave
#      the runner (the workflow uploads only when the key exists).
# The repository is public: prints only PASS/FAIL lines, the migration count, the
# number of tables, sizes and checksums. Never data, row counts, names of users or the URL.
#
# Usage: STAGING_DB_URL=… EXPECT_STAGING_REF=<ref> PRODUCTION_PROJECT_REF=<prod ref> OUT_DIR=dir \
#        [RESTORE_PSQL="psql -h /sock -p 5432 -U postgres"] [PG_BIN=/usr/lib/postgresql/17/bin] \
#        [BACKUP_PASSPHRASE=…] bash scripts/staging/backup.sh
# =====================================================================
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
source "$here/verify-lib.sh"
strict_staging_url "${STAGING_DB_URL:-}" "${EXPECT_STAGING_REF:-}" "${PRODUCTION_PROJECT_REF:-}" || exit 1
: "${OUT_DIR:?OUT_DIR is required}"
[[ "${EXPECT_APPLIED:-}" =~ ^[0-9]+$ ]] || { echo "ERROR: EXPECT_APPLIED (number of recorded migrations expected) is required"; exit 1; }
PG_BIN=${PG_BIN:-$(dirname "$(command -v pg_dump)")}
SCHEMAS=(public ba_meta ba_private auth storage)
mkdir -p "$OUT_DIR"; chmod 700 "$OUT_DIR"
ro() { PGOPTIONS='-c default_transaction_read_only=on' PGCONNECT_TIMEOUT=15 "$PG_BIN/psql" "$STAGING_DB_URL" -X -q -tA -v ON_ERROR_STOP=1 "$@"; }
fail=0
ok() { if [[ "$1" == "$2" ]]; then echo "PASS: $3"; else fail=1; echo "FAIL: $3 (got '$1', want '$2')"; fi; }

echo "== 1. Guards (read-only)"
fpx="$(ro -c "select (to_regprocedure('public.can_edit_company_profile(uuid)') is not null)::int + (select count(*) from pg_policies where schemaname = 'public' and policyname in ('payments_update_own_company', 'payments_delete_own_company'))::int")" \
  || { echo "ERROR: cannot connect (read-only) to the staging database"; exit 1; }
[[ "$fpx" == 0 ]] || { echo "ERROR: this database looks like PRODUCTION. Nothing was dumped."; exit 1; }
ok "$(ro -c "select coalesce((select string_agg(name, ',') from ba_meta.environment), '')")" staging "staging marker (ba_meta.environment)"
[[ $fail -eq 0 ]] || { echo "ERROR: not the staging database. Nothing was dumped."; exit 1; }

echo "== 2. Live facts (read-only)"
server_major="$(ro -c "show server_version_num" | cut -c1-2)"
client_major="$("$PG_BIN/pg_dump" --version | grep -oE '[0-9]+' | head -1)"
echo "server major: $server_major · pg_dump major: $client_major"
(( client_major >= server_major )) || { echo "ERROR: pg_dump $client_major is older than the server ($server_major)"; exit 1; }
applied="$(ro -c "select count(*) from ba_meta.applied_migrations")"
ok "$applied" "$EXPECT_APPLIED" "ba_meta.applied_migrations: $EXPECT_APPLIED recorded"
last_recorded="$(ro -c "select name from ba_meta.applied_migrations order by name desc limit 1")"
echo "last recorded: $last_recorded"
in_list=$(printf "'%s'," "${SCHEMAS[@]}"); in_list=${in_list%,}
count_sql="$(ro -c "select string_agg(format('select %L || chr(9) || count(*) from %I.%I', n.nspname || '.' || c.relname, n.nspname, c.relname), ' union all ' order by n.nspname, c.relname)
  from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r', 'p') and n.nspname in ($in_list)")"
ro -c "$count_sql" | sort > "$OUT_DIR/counts-live.tsv" || { echo "ERROR: cannot count rows"; exit 1; }
echo "tables counted: $(wc -l < "$OUT_DIR/counts-live.tsv") (row counts kept in counts-live.tsv, encrypted; not printed)"

echo "== 3. Dump"
stamp=$(date -u +%Y%m%dT%H%M%SZ); dump="$OUT_DIR/staging-${last_recorded:0:4}-$stamp.dump"
schema_args=(); for s in "${SCHEMAS[@]}"; do schema_args+=(--schema="$s"); done
PGOPTIONS='-c default_transaction_read_only=on' PGCONNECT_TIMEOUT=15 "$PG_BIN/pg_dump" "$STAGING_DB_URL" -Fc "${schema_args[@]}" -f "$dump" 2> "$OUT_DIR/pg_dump.err"
rc=$?; ok "$rc" 0 "pg_dump exit status"; [[ $rc -eq 0 ]] || { sed 's/postgres[^ ]*@[^ ]*/<url>/g' "$OUT_DIR/pg_dump.err" | head -10; exit 1; }

echo "== 4. Integrity"
"$PG_BIN/pg_restore" --list "$dump" > "$OUT_DIR/toc.txt" 2>/dev/null; ok "$?" 0 "pg_restore --list reads the archive"
tables_live=$(wc -l < "$OUT_DIR/counts-live.tsv"); data_entries=$(grep -c ' TABLE DATA ' "$OUT_DIR/toc.txt")
ok "$data_entries" "$tables_live" "one TABLE DATA entry per live table ($tables_live)"
size=$(stat -c %s "$dump"); sha=$(sha256sum "$dump" | cut -d' ' -f1)
echo "file: $(basename "$dump") · size: $size bytes · sha256: $sha"

if [[ -n "${RESTORE_PSQL:-}" ]]; then
  echo "== 5. Restore test (scratch server, throw-away database)"
  case "$RESTORE_PSQL" in *supabase*|*amazonaws*) echo "ERROR: the restore target must be a local scratch server"; exit 1;; esac
  rq() { $RESTORE_PSQL -X -q -v ON_ERROR_STOP=1 "$@"; }
  rdb=ba_backup_restore_test
  rq -d postgres -c "drop database if exists $rdb" -c "create database $rdb" >/dev/null || { echo "ERROR: cannot create the scratch database"; exit 1; }
  # what Supabase provides around the dumped schemas: its roles and the extensions schema
  rq -d "$rdb" >/dev/null <<'SQL'
do $$ declare r text; begin
  foreach r in array array['anon','authenticated','service_role','authenticator','supabase_admin','supabase_auth_admin','supabase_storage_admin','dashboard_user','pgsodium_keyiduser','supabase_realtime_admin'] loop
    if not exists (select 1 from pg_roles where rolname = r) then execute format('create role %I nologin', r); end if;
  end loop; end $$;
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create extension if not exists "uuid-ossp" with schema extensions;
SQL
  restore_cmd=("$PG_BIN/pg_restore" --no-owner --no-acl -d "$rdb")
  if [[ -n "${RESTORE_HOST:-}" ]]; then restore_cmd+=(-h "$RESTORE_HOST" -p "${RESTORE_PORT:-5432}" -U "${RESTORE_USER:-postgres}"); fi
  read -r -a runas <<<"${RESTORE_RUNAS:-}"
  "${runas[@]}" "${restore_cmd[@]}" < "$dump" 2> "$OUT_DIR/restore.err"
  restore_msgs=$(grep -c 'ERROR' "$OUT_DIR/restore.err")
  echo "restore messages (non-fatal objects that depend on Supabase internals): $restore_msgs (text not printed)"
  rcount_sql="${count_sql}"
  rq -d "$rdb" -tA -c "$rcount_sql" 2>/dev/null | sort > "$OUT_DIR/counts-restored.tsv"
  diff_lines=$(diff "$OUT_DIR/counts-live.tsv" "$OUT_DIR/counts-restored.tsv" | grep -c '^[<>]')
  ok "$diff_lines" 0 "every table restored with the same row count as live Staging ($tables_live tables)"
  # on a difference: only the names of the tables that differ (public schema), never their row counts
  [[ $diff_lines -eq 0 ]] || echo "    tables with a different count: $(join -t $'\t' -a1 -a2 -e '?' -o 0,1.2,2.2 "$OUT_DIR/counts-live.tsv" "$OUT_DIR/counts-restored.tsv" | awk -F'\t' '$2!=$3{print $1}' | head -10 | paste -sd' ')"
  ok "$(rq -d "$rdb" -tA -c "select count(*) from ba_meta.applied_migrations")" "$EXPECT_APPLIED" "restored record: $EXPECT_APPLIED migrations"
  rq -d postgres -c "drop database if exists $rdb" >/dev/null
fi

printf 'file=%s\nsize=%s\nsha256=%s\napplied=%s\ntables=%s\nserver_major=%s\n' "$(basename "$dump")" "$size" "$sha" "$applied" "$tables_live" "$server_major" > "$OUT_DIR/manifest.txt"
rm -f "$OUT_DIR/pg_dump.err"

if [[ -n "${BACKUP_PASSPHRASE:-}" ]]; then
  echo "== 6. Encryption (AES-256-CBC, PBKDF2 600 000 iterations)"
  enc() { openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass env:BACKUP_PASSPHRASE -in "$1" -out "$2"; }
  dec() { openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:BACKUP_PASSPHRASE -in "$1"; }
  enc "$dump" "$dump.enc"; ok "$?" 0 "dump encrypted"
  ok "$(dec "$dump.enc" | sha256sum | cut -d' ' -f1)" "$sha" "decrypting the dump gives back the same sha256"
  # manifest.txt + counts-live.tsv travel only inside details.tar.enc
  details="$OUT_DIR/details.tar"
  tar -C "$OUT_DIR" -cf "$details" manifest.txt counts-live.tsv; ok "$?" 0 "details archived (manifest.txt, counts-live.tsv)"
  details_sha=$(sha256sum "$details" | cut -d' ' -f1)
  enc "$details" "$details.enc"; ok "$?" 0 "details encrypted"
  ok "$(dec "$details.enc" | sha256sum | cut -d' ' -f1)" "$details_sha" "decrypting the details gives back the same sha256"
  ok "$(dec "$details.enc" | tar -tf - | paste -sd,)" "manifest.txt,counts-live.tsv" "the encrypted details hold manifest.txt and counts-live.tsv"
  rm -f "$dump" "$details" "$OUT_DIR/manifest.txt" "$OUT_DIR/counts-live.tsv" "$OUT_DIR/counts-restored.tsv" "$OUT_DIR/toc.txt" "$OUT_DIR/restore.err"   # only the encrypted copy is kept
  (cd "$OUT_DIR" && sha256sum "$(basename "$dump.enc")" details.tar.enc > checksums.txt)
  ok "$(cd "$OUT_DIR" && sha256sum -c --quiet checksums.txt >/dev/null 2>&1; echo $?)" 0 "checksums.txt matches the encrypted files"
  echo "encrypted file: $(basename "$dump.enc") · size: $(stat -c %s "$dump.enc") bytes · sha256: $(sha256sum "$dump.enc" | cut -d' ' -f1)"
  echo "encrypted details: details.tar.enc · size: $(stat -c %s "$details.enc") bytes · sha256: $(sha256sum "$details.enc" | cut -d' ' -f1)"
  plain=$(find "$OUT_DIR" -maxdepth 1 -type f ! -name '*.enc' ! -name checksums.txt | wc -l)
  ok "$plain" 0 "no plaintext file left next to the encrypted ones"
else
  echo "== 6. No BACKUP_PASSPHRASE: the plaintext dump is NOT kept outside this machine"
fi
[[ $fail -eq 0 ]] && echo "OK: staging backup verified" || echo "STOPPED: backup verification failed"
exit $fail
