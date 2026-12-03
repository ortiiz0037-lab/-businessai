#!/usr/bin/env bash
# =====================================================================
# Verified, encrypted logical backup of the PRODUCTION database (pinned project rugqcumiuqrjbfwpuslm).
# READ-ONLY on Production: every session it opens there is read-only (default_transaction_read_only=on);
# pg_dump takes ACCESS SHARE locks only. Nothing is written to Production.
#
# A backup only counts when ALL of this passes (any failure stops the caller before any migration):
#   1. Guards: strict Production URL (lib.sh), no Staging bookkeeping in the database.
#   2. Live facts: server version; exact row count of every table of the dumped schemas; a CONTENT checksum
#      (md5 of every row, in a fixed order) of each table that exists in Production today; the migration
#      state (supabase/inspect/inspect_migration_state.sql). The Storage policies and the definer function
#      code that the rollbacks of 0007 / 0008 need are saved too.
#   3. pg_dump -Fc of public, auth, storage (+ ba_meta / ba_private once they exist).
#   4. Integrity: pg_restore --list readable, one TABLE DATA entry per live table, sha256.
#   5. RESTORE TEST (mandatory): restore into a throw-away database of a LOCAL scratch server; every table must
#      have the same row count AND every checksummed table the same content checksum as live Production.
#   6. ENCRYPTION (mandatory): one bundle (dump + counts + checksums + state + policies + functions),
#      AES-256-CBC, PBKDF2 600 000 iterations; decrypted again and its sha256 compared. Plaintext is deleted.
# This repository is PUBLIC: the log prints PASS/FAIL, table counts and checksums of FILES only — never row
# counts, data, user names or the URL. Counts and checksums of data live inside the encrypted bundle.
#
# Safety of the files it writes:
#   · plaintext (dump, bundle, counts, checksums, error logs) lives ONLY in a private temporary directory
#     (mktemp in TMPDIR, mode 700, umask 077), never in OUT_DIR;
#   · the bundle is encrypted to ….tar.enc.partial and published as ….tar.enc only after it decrypts back to the
#     same sha256, with a no-replace rename: an existing backup is never overwritten;
#   · every child (psql queries — short ones too —, pg_dump, pg_restore, openssl) runs under a SUPERVISOR
#     (a small perl process, core POSIX only) in its OWN session and process group G (setsid), and the script
#     waits for it with a read that any signal interrupts at once: INT / TERM / HUP / QUIT / PIPE are handled
#     immediately, also during short queries. The supervisor is G's parent and does not reap G until the WHOLE
#     group is confirmed gone, so while it may still be terminated neither the PID nor the group ID G can be
#     reused; only the supervisor signals, and only "-G" and its own unreaped child G (TERM every 0.5 s for
#     5 s, then KILL): no wrapper (runuser forwards TERM to its direct child only), worker or grandchild is
#     left behind. If this script dies (even SIGKILL) its supervisors see EOF and stop their groups. If /proc
#     cannot be read completely, or a group cannot be terminated, the run STOPS at once: nothing after that
#     step (encryption, publication) runs;
#   · every database session is bounded (connection, statement, lock and idle-in-transaction timeouts);
#   · one exit path: every planned exit ignores INT / TERM / HUP / QUIT / PIPE BEFORE cleaning up, and the
#     cleanup runs exactly once whatever signal arrives at whatever moment (a second signal never cuts it short
#     and never starts a second one). Its messages go to the original stdout, or to stderr when that is closed
#     or its reader is gone, so SIGPIPE / SIGQUIT with a closed stdout are still cleaned up and reported;
#   · process control is self-tested before any database connection;
#   · on every exit the cleanup removes the temporary directory, any unpublished .partial and the restored copy
#     in the scratch server — but ONLY once every child group is confirmed gone. Otherwise nothing a child may
#     still use is touched and the run ends with "CLEANUP INCOMPLETE" and the exact list of what is left
#     (process groups, temporary directory, unverified file, restore database). The cleanup is bounded in time
#     (≈ 7 s for the child group, ≤ 20 s if its supervisor does not answer, + ≈ 50 s at most for the database)
#     and is not interrupted by further signals;
#   · the restore target is NOT a free-text command: psql / pg_restore of PG_BIN are run with only
#     -h RESTORE_HOST (an existing unix-socket directory holding .s.PGSQL.RESTORE_PORT) -p RESTORE_PORT
#     -U RESTORE_USER. Every PG* variable of the environment (PGHOST, PGHOSTADDR, PGSERVICE, PGSERVICEFILE,
#     PGSYSCONFDIR, …) is removed first, so nothing can redirect a connection; and the server must confirm it
#     is reached through a unix socket (inet_server_addr() is null) on RESTORE_PORT;
#   · the throw-away database has a name unique to this run (time, PID, random) and is never pre-dropped: if it
#     exists, the run stops without touching it. It is tagged by this run, and only a database carrying this
#     run's tag is ever dropped (WITH (FORCE)), so no other database and no other server can be affected;
#   · a published backup is never replaced, never removed and never reported as missing. No other file is
#     written to OUT_DIR (the migration state lives inside the encrypted bundle).
# Run it in the postgres:17 container (--rm): even a hard kill (SIGKILL) leaves no plaintext on the host.
# Tested locally by scripts/production/rehearse-backup-signals.sh (never connects to Supabase).
#
# Usage: PRODUCTION_DB_URL=… BACKUP_PASSPHRASE=… OUT_DIR=dir LABEL=before-0005_security_baseline \
#        RESTORE_HOST=/sock [RESTORE_PORT=5432] [RESTORE_USER=postgres] [RESTORE_RUNAS="runuser -u postgres --"] \
#        [PG_BIN=/usr/lib/postgresql/17/bin] \
#        bash scripts/production/backup.sh
# =====================================================================
set -uo pipefail
set +m      # no job control
umask 077   # every file this script creates is readable by its owner only
# The traps below act ONLY in this process. A forked copy of this shell (a $(…) subshell, or a background child
# in the instant between fork and exec) inherits the traps: a signal reaching it there must not run the cleanup
# (it would remove the temporary directory or the restore database while this process goes on).
MAIN_PID=$BASHPID
# fd 3 = the original stdout: control messages (STOPPED, INTERRUPTED, CLEANUP, NOTE) can be emitted while a
# step's stdout is redirected to a file ("run … > counts.raw"); they always go to fd 3, never into that file.
# If stdout was closed from the start, fd 3 is stderr (and stdout /dev/null); a closed stdin becomes /dev/null.
{ exec 3>&1; } 2>/dev/null || { exec 3>&2; exec 1>/dev/null; }
# fd 4 = the original stderr: the fallback for control messages. A signal handler runs with the redirections of
# the command it interrupted (e.g. a query run with 2>/dev/null), so plain >&2 could send the report nowhere.
if [[ -e /proc/self/fd/2 ]]; then exec 4>&2; else exec 4>/dev/null; fi   # (not "{ exec 4>&2; } 2>/dev/null": that copies /dev/null)
{ : <&0; } 2>/dev/null || exec 0</dev/null
here=$(cd "$(dirname "$0")" && pwd)
source "$here/lib.sh"
strict_production_url "${PRODUCTION_DB_URL:-}" || exit 1
: "${OUT_DIR:?OUT_DIR is required}"; : "${LABEL:?LABEL is required}"
[[ "$LABEL" =~ ^[a-z0-9_.-]+$ ]] || { echo "ERROR: LABEL has unexpected characters"; exit 1; }
[[ -n "${BACKUP_PASSPHRASE:-}" ]] || { echo "ERROR: PRODUCTION_BACKUP_PASSPHRASE is required: a Production backup is never kept unencrypted"; exit 1; }
# libpq reads PG* environment variables (PGHOST, PGHOSTADDR, PGPORT, PGSERVICE, PGSERVICEFILE, PGSYSCONFDIR,
# PGDATABASE, PGUSER, PGOPTIONS, …) that can redirect a connection: none is kept. Every connection of this script
# is fully described by its own arguments (PRODUCTION_DB_URL, or -h/-p/-U of the scratch server).
for v in $(compgen -e); do [[ "$v" == PG[A-Z]* ]] && unset "$v" 2>/dev/null; done
for v in $(compgen -e); do [[ "$v" == PG[A-Z]* ]] && { echo "ERROR: cannot remove $v from the environment"; exit 1; }; done
# the same for perl (the supervisor): PERL5LIB, PERL5OPT, PERLLIB, … could load other code into it
for v in $(compgen -e); do [[ "$v" == PERL* ]] && unset "$v" 2>/dev/null; done
for v in $(compgen -e); do [[ "$v" == PERL* ]] && { echo "ERROR: cannot remove $v from the environment"; exit 1; }; done
# ---- the restore target: the LOCAL scratch server, reached only through its unix-socket directory
[[ -n "${RESTORE_HOST:-}" ]] || { echo "ERROR: RESTORE_HOST is required: a Production backup always gets a restore test (RESTORE_HOST = unix-socket directory of the local scratch server)"; exit 1; }
RESTORE_PORT=${RESTORE_PORT:-5432}; RESTORE_USER=${RESTORE_USER:-postgres}
[[ "$RESTORE_HOST" =~ ^/[A-Za-z0-9._/-]+$ && "$RESTORE_HOST" != *..* ]] || { echo "ERROR: RESTORE_HOST must be an absolute directory path (the unix socket of the local scratch server)"; exit 1; }
[[ "$RESTORE_PORT" =~ ^[1-9][0-9]{0,4}$ ]] && (( RESTORE_PORT <= 65535 )) || { echo "ERROR: RESTORE_PORT must be a port number"; exit 1; }
[[ "$RESTORE_USER" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || { echo "ERROR: RESTORE_USER has unexpected characters"; exit 1; }
[[ -d "$RESTORE_HOST" && -S "$RESTORE_HOST/.s.PGSQL.$RESTORE_PORT" ]] || { echo "ERROR: no unix socket .s.PGSQL.$RESTORE_PORT in RESTORE_HOST: the restore target must be the local scratch server"; exit 1; }
PG_BIN=${PG_BIN:-$(dirname "$(command -v pg_dump 2>/dev/null || echo /nonexistent/pg_dump)")}
[[ "$PG_BIN" == /* ]] || { echo "ERROR: PG_BIN must be an absolute directory"; exit 1; }
for t in psql pg_dump pg_restore; do [[ -f "$PG_BIN/$t" && -x "$PG_BIN/$t" ]] || { echo "ERROR: $t not found in PG_BIN=$PG_BIN"; exit 1; }; done
# RESTORE_PSQL is no longer a command: it is never run. A caller that still passes it must pass exactly the
# command this script builds (so a different host, option or program can never be slipped in).
if [[ -n "${RESTORE_PSQL:-}" && "$RESTORE_PSQL" != "$PG_BIN/psql -h $RESTORE_HOST -p $RESTORE_PORT -U $RESTORE_USER" ]]; then
  echo "ERROR: RESTORE_PSQL is not accepted as a command: give RESTORE_HOST / RESTORE_PORT / RESTORE_USER (or exactly \"\$PG_BIN/psql -h \$RESTORE_HOST -p \$RESTORE_PORT -U \$RESTORE_USER\")"; exit 1
fi
runas=()
if [[ -n "${RESTORE_RUNAS:-}" ]]; then
  [[ "$RESTORE_RUNAS" =~ ^runuser\ -u\ [a-z_][a-z0-9_-]{0,31}\ --$ ]] || { echo "ERROR: RESTORE_RUNAS may only be \"runuser -u <user> --\""; exit 1; }
  read -r -a runas <<<"$RESTORE_RUNAS"
fi
command -v perl >/dev/null && perl -MPOSIX -e 1 2>/dev/null || { echo "ERROR: perl (with POSIX) is required to supervise child processes safely"; exit 1; }
command -v timeout >/dev/null || { echo "ERROR: timeout (coreutils) is required to bound the cleanup"; exit 1; }
ROOT=$(cd "$here/../.." && pwd)
mkdir -p "$OUT_DIR"; chmod 700 "$OUT_DIR"

# ---- state used by the exit path. The traps are installed BEFORE anything that needs cleaning exists.
work=""; final=""; partial=""; pino=""; restore_db=""; completed=0; in_cleanup=0
sup_pid=""; sup_in=""; sup_out=""; sup_g=""; sup_line=""; lost_groups=()
# a name unique to this run (time, PID, random) and a tag proving that the database was created by this run
rnd() { od -An -N"$1" -tx1 /dev/urandom 2>/dev/null | tr -d ' \n'; }
rdb="ba_prod_restore_$(date -u +%Y%m%d%H%M%S)_${MAIN_PID}_$(rnd 4)"
rdb_tag="ba-backup $rdb $(rnd 8)"
[[ "$rdb" =~ ^ba_prod_restore_[0-9]{14}_[0-9]+_[0-9a-f]{8}$ && "$rdb_tag" =~ ^ba-backup\ ba_prod_restore_[0-9_a-f]+\ [0-9a-f]{16}$ ]] \
  || { echo "ERROR: cannot make a unique name for the throw-away database"; exit 1; }
# Every database session is bounded: connection timeout, statement timeout (long only for the row counts and
# checksums of whole tables), lock timeout and idle-in-transaction timeout; and the server checks every 2 s that the
# client is still there, so a session whose psql / pg_dump was stopped mid-query ends at once (otherwise its
# query would go on until its statement timeout). Production sessions are read-only.
RO_SHORT='-c default_transaction_read_only=on -c statement_timeout=60s -c lock_timeout=30s -c idle_in_transaction_session_timeout=120s -c client_connection_check_interval=2s'
RO_LONG_OPTS='-c default_transaction_read_only=on -c statement_timeout=1800s -c lock_timeout=30s -c idle_in_transaction_session_timeout=120s -c client_connection_check_interval=2s'
RO=(env PGOPTIONS="$RO_SHORT" PGCONNECT_TIMEOUT=15 "$PG_BIN/psql" "$PRODUCTION_DB_URL" -X -q -tA -v ON_ERROR_STOP=1)
RO_LONG=(env PGOPTIONS="$RO_LONG_OPTS" PGCONNECT_TIMEOUT=15 "$PG_BIN/psql" "$PRODUCTION_DB_URL" -X -q -tA -v ON_ERROR_STOP=1)
# the scratch server: built from validated parts only (no free-text command)
RQ_CONN=("$PG_BIN/psql" -h "$RESTORE_HOST" -p "$RESTORE_PORT" -U "$RESTORE_USER")
RQ=(env PGOPTIONS='-c statement_timeout=120s -c idle_in_transaction_session_timeout=120s -c client_connection_check_interval=2s' PGCONNECT_TIMEOUT=10 "${RQ_CONN[@]}" -X -q -v ON_ERROR_STOP=1)
RQ_LONG=(env PGOPTIONS='-c statement_timeout=1800s -c idle_in_transaction_session_timeout=120s -c client_connection_check_interval=2s' PGCONNECT_TIMEOUT=10 "${RQ_CONN[@]}" -X -q -v ON_ERROR_STOP=1)
LOCAL_SQL="select (inet_server_addr() is null and current_setting('port') = '$RESTORE_PORT')::int"

# control messages: to fd 3 (the original stdout); if that cannot be written (closed, or a reader that is gone),
# to fd 4 (the original stderr) instead, so the final report is not lost
say() { printf '%s\n' "$*" >&3 2>/dev/null || printf '%s\n' "$*" >&4 2>/dev/null; return 0; }

# >>> process control — the block between these markers is tested as is by rehearse-backup-signals.sh
# /proc can be trusted only when it is a real procfs without hidepid (which would hide other users' processes).
proc_trusted() {
  [[ -r /proc/self/stat ]] || return 1
  local mi
  mi=$(awk '$5 == "/proc" { t = ""; o = ""; for (i = 7; i < NF; i++) if ($i == "-") { t = $(i + 1); o = $(i + 3) } } END { print t "|" o }' /proc/self/mountinfo 2>/dev/null) || return 1
  [[ "${mi%%|*}" == proc ]] || return 1
  [[ ",${mi#*|}," != *,hidepid=[^0]* && ",${mi#*|}," != *,hidepid=invisible* ]] || return 1
}
# Is anything of process group $1 still alive (not a zombie)?  0 = yes · 1 = no · 2 = cannot tell.
# Read-only: used by the self-test (and the rehearsal) as an independent check of the supervisor. "Cannot tell"
# whenever the view of /proc may be incomplete: /proc untrusted, an entry that still exists but cannot be read,
# or a line in an unexpected format. A stat line is "pid (comm) state ppid pgrp …": fields after the LAST ") ".
group_alive() {
  local g=$1 d line f seen=0
  [[ "$g" =~ ^[1-9][0-9]*$ ]] || return 2
  proc_trusted || return 2
  for d in /proc/[0-9]*; do
    line=""
    read -r -d '' line 2>/dev/null < "$d/stat"
    if [[ -z "$line" ]]; then
      [[ -e "$d" ]] && return 2               # still there but unreadable: the view would be incomplete
      continue                                # the process ended meanwhile
    fi
    seen=$((seen + 1))
    [[ "$line" == *") "* ]] || return 2
    read -r -a f <<<"${line##*") "}"
    [[ "${f[0]:-}" =~ ^[A-Za-z]$ && "${f[2]:-}" =~ ^[0-9]+$ ]] || return 2
    [[ "${f[0]}" == Z || "${f[0]}" == X ]] && continue
    [[ "${f[2]}" == "$g" ]] && return 0
  done
  (( seen > 0 )) || return 2                  # we always see at least ourselves
  return 1
}
# The SUPERVISOR (perl, core POSIX only). Every long child runs under one. It forks the child, which calls
# setsid() (own session and process group: pid = pgid = G) and execs the command. The supervisor is the
# PARENT of G and does NOT reap it until the whole group is confirmed gone: while G is unreaped (alive or a
# zombie) neither the PID G nor the group ID G can be reused by any other process. Only the supervisor sends
# signals, and only to "-G" and to its own unreaped child G; this script never signals any process itself.
# Stdout protocol: "group G" first; then "rc N" (the command ended with status N and its whole group is gone),
# "stopped N" (stopped on request; group gone), "unconfirmed G" (TERM every 0.5 s for 5 s, then KILL, and
# something of G is still alive) or "noproc G" (/proc cannot be read completely: cannot tell). After
# unconfirmed / noproc it keeps G unreaped and waits: a new line = try again; EOF = this script is gone: exit.
# Stdin: any line = stop now; EOF (this script ended or was killed, even with SIGKILL) = stop now. After its final
# "rc" / "stopped" it exits only at EOF of its stdin (sup_release closes it).
# It ignores INT / TERM / HUP / QUIT / PIPE: only this script drives it (the child gets them at their default).
SUPERVISOR='
use strict; use warnings; use POSIX ();
my ($cin, $cout, @cmd) = @ARGV;
$SIG{$_} = "IGNORE" for qw(INT TERM HUP QUIT PIPE);
$| = 1;
sub tell_ { print STDOUT "$_[0]\n" }
my $g = fork();
defined $g or do { tell_("noproc 0"); exit 1 };
if ($g == 0) {
  $SIG{$_} = "DEFAULT" for qw(INT TERM HUP QUIT PIPE);
  POSIX::setsid() or POSIX::_exit(126);
  defined POSIX::dup2($cin, 0) or POSIX::_exit(126);
  defined POSIX::dup2($cout, 1) or POSIX::_exit(126);
  if (opendir(my $d, "/proc/self/fd")) { my @f = grep { /^\d+$/ && $_ > 2 } readdir $d; closedir $d; POSIX::close($_) for @f }
  { no warnings "exec"; exec { $cmd[0] } @cmd } POSIX::_exit(127);
}
POSIX::close($cin); POSIX::close($cout);
tell_("group $g");
sub stat_line { my $p = shift; open(my $f, "<", "/proc/$p/stat") or return undef; local $/; my $l = <$f>; close $f; return $l }
sub fields { my $l = shift; return () unless defined $l && length $l; my $i = rindex($l, ") "); return () if $i < 0;
  my @f = split " ", substr($l, $i + 2); return () unless @f > 2 && $f[0] =~ /^[A-Za-z]$/ && $f[2] =~ /^\d+$/; return @f }
sub group_state {   # 0 = nothing of G alive · 1 = alive · 2 = cannot tell
  opendir(my $d, "/proc") or return 2; my @p = grep { /^\d+$/ } readdir $d; closedir $d;
  my ($seen, $alive) = (0, 0);
  for my $p (@p) {
    my $l = stat_line($p);
    if (!defined $l || !length $l) { return 2 if -e "/proc/$p"; next }
    my @f = fields($l); return 2 unless @f;
    $seen++;
    next if $f[0] eq "Z" || $f[0] eq "X";
    $alive = 1 if $f[2] == $g || $p == $g;
  }
  return $seen ? $alive : 2;
}
sub leader_ended { my @f = fields(stat_line($g)); return -1 unless @f; return ($f[0] eq "Z" || $f[0] eq "X") ? 1 : 0 }
my $open = 1;
sub request { my $t = shift; return 1 unless $open; my $r = ""; vec($r, fileno(STDIN), 1) = 1;
  my $n = select($r, undef, undef, $t); return 0 unless defined $n && $n > 0;
  my $b; my $k = sysread(STDIN, $b, 256); $open = 0 unless $k; return 1 }
sub terminate {     # 0 = G is gone · 1 = still alive after TERM x10 (5 s) and KILL · 2 = cannot tell
  my $s;
  for (1 .. 10) { kill "TERM", -$g; kill "TERM", $g; $s = group_state(); return 0 if $s == 0; last if $s == 2; select(undef, undef, undef, 0.5) }
  kill "KILL", -$g; kill "KILL", $g;
  for (1 .. 4) { $s = group_state(); return 0 if $s == 0; select(undef, undef, undef, 0.25) }
  return $s == 2 ? 2 : 1;
}
my $stop = 0;
while (1) { my $e = leader_ended(); last if $e == 1; if ($e < 0 || request(0.1)) { $stop = 1; last } }
while (1) {
  my $r = (!$stop && group_state() == 0) ? 0 : terminate();
  if ($r == 0) { waitpid($g, 0); my $st = $?; tell_(($stop ? "stopped " : "rc ") . (($st & 127) ? 128 + ($st & 127) : ($st >> 8)));
    if ($open) { my $b; 1 while sysread(STDIN, $b, 256) }   # stay until released (EOF): the script reads its fds first
    exit 0 }
  tell_(($r == 2 ? "noproc " : "unconfirmed ") . $g);
  exit 0 unless $open;
  my $w = ""; vec($w, fileno(STDIN), 1) = 1; select($w, undef, undef, undef);
  my $b; $open = 0 unless sysread(STDIN, $b, 256);
  exit 0 unless $open;
  $stop = 1;
}
'
# Starts "$@" under a supervisor, registered at once (sup_pid / sup_in / sup_out; until then the coproc's own
# variables are used). Its stdin and stdout are the caller's. Sets sup_g. 0 = started · 1 = no "group" line.
sup_start() {
  local cin cout cw cr
  exec {cin}<&0 {cout}>&1
  coproc BA_SUP { exec -a ba-backup-supervisor perl -e "$SUPERVISOR" -- "$cin" "$cout" "$@" 3>&- 4>&-; }
  sup_pid=$BA_SUP_PID; cw=${BA_SUP[1]}; cr=${BA_SUP[0]}
  # own copies of the pipe ends; the coproc's own fds are closed (bash then forgets them): only sup_in keeps
  # the supervisor's stdin open, so closing it — or this script ending — is the EOF the supervisor acts on
  exec {sup_in}>&"$cw" {sup_out}<&"$cr"
  exec {cw}>&- {cr}<&- {cin}<&- {cout}>&-
  sup_read 15 && [[ "$sup_line" == "group "* ]] || return 1
  sup_g=${sup_line#group }
}
# next line of the supervisor into sup_line; $1 = timeout in seconds (empty: none — the step's own duration,
# still interrupted at once by a signal). 0 = a line · 1 = EOF · > 128 = timeout.
sup_read() {
  sup_line=""
  if [[ -n "$1" ]]; then read -r -t "$1" -u "$sup_out" sup_line; else read -r -u "$sup_out" sup_line; fi
}
# after a final "rc" / "stopped": G is reaped and gone; the supervisor waits for EOF on its stdin before it exits
# (so it can never vanish before sup_start has its fds). Close its stdin, read to EOF (bounded), close, wait.
sup_release() {
  local l r
  exec {sup_in}>&-
  while :; do read -r -t 5 -u "$sup_out" l; r=$?; (( r == 0 )) || break; done
  exec {sup_out}<&-
  (( r == 1 )) && wait "$sup_pid" 2>/dev/null   # EOF: it has ended, so this returns at once
  sup_pid=""; sup_in=""; sup_out=""; sup_g=""
}
# Stops the registered supervised child, if any, and confirms that its whole group is gone. Bounded: the
# supervisor answers within ≈ 7 s (≤ 20 s per line is allowed). 0 = nothing left · 1 = a group may be left
# (it stays registered, or is recorded in lost_groups, and the cleanup reports it).
stop_children() {
  local r
  sup_pid=${sup_pid:-${BA_SUP_PID:-}}; [[ -n "$sup_pid" ]] || return 0
  sup_in=${sup_in:-${BA_SUP[1]:-}}; sup_out=${sup_out:-${BA_SUP[0]:-}}
  printf 'stop\n' >&"$sup_in" 2>/dev/null
  while :; do
    sup_read 20; r=$?
    if (( r != 0 )); then          # the supervisor ended (or hangs) without a final answer: the group is unknown
      lost_groups+=("${sup_g:-unknown (supervisor $sup_pid)}")
      exec {sup_in}>&- {sup_out}<&- 2>/dev/null
      sup_pid=""; sup_in=""; sup_out=""; sup_g=""
      return 1
    fi
    [[ "$sup_line" == "group "* ]] && { sup_g=${sup_line#group }; continue; }
    break
  done
  case "$sup_line" in
    "rc "*|"stopped "*) sup_release; return 0;;
    "noproc "*) say "ERROR: the child processes of group $sup_g cannot be checked (/proc not fully readable)"; return 1;;
    *) say "ERROR: child processes of group $sup_g could not be terminated"; return 1;;
  esac
}
# Self-test before any database connection: a real supervised group must be seen alive (pid = pgid), then
# stopped and confirmed gone. If that cannot be confirmed it stays registered and the cleanup reports it.
check_process_control() {
  local g rc=1 i
  proc_trusted || return 1
  perl -MPOSIX -e 1 2>/dev/null || return 1
  sup_start sleep 30 </dev/null || return 1
  g=$sup_g
  for i in 1 2 3 4 5 6 7 8 9 10; do group_alive "$g"; rc=$?; (( rc != 1 )) && break; sleep 0.1; done
  stop_children || return 1
  group_alive "$g"; (( $? == 1 )) || return 1
  (( rc == 0 ))
}
# Long children: run under a supervisor; the caller's stdin / stdout are the command's (e.g. "run pg_restore …
# < dump", "run psql … > file"). Waits (interrupted at once by a signal), then returns the command's status once
# its WHOLE group is confirmed gone. Otherwise the run stops here (the caller never gets to the next step) and
# the group stays registered for the cleanup.
run() {
  sup_start "$@" || stop "cannot start a supervised child process (perl)"
  local g=$sup_g rc
  if ! sup_read ""; then
    lost_groups+=("$g"); exec {sup_in}>&- {sup_out}<&- 2>/dev/null; sup_pid=""; sup_in=""; sup_out=""; sup_g=""
    stop "the supervisor of child group $g ended unexpectedly"
  fi
  case "$sup_line" in
    "rc "*) rc=${sup_line#rc }; sup_release; return "$rc";;
    "noproc "*) stop "cannot check the child processes (/proc not fully readable)";;
    *) stop "child processes of group $g could not be terminated";;
  esac
}
# q VAR cmd… : cmd under run() (interruptible; bounded by its own timeouts); its output, without the final
# newlines, in VAR. The output passes through a private file of the temporary directory.
q() {
  local __v=$1 __rc; shift
  run "$@" > "$work/q.out"; __rc=$?
  IFS= read -r -d '' "$__v" < "$work/q.out"
  while [[ "${!__v}" == *$'\n' ]]; do printf -v "$__v" '%s' "${!__v%$'\n'}"; done   # like $(…)
  return "$__rc"
}
# <<< process control

# the published backup is OURS when OUT_DIR holds the very file (same inode) we encrypted and verified
published() { [[ -n "$final" && -n "$pino" && -e "$final" && "$(stat -c %i "$final" 2>/dev/null)" == "$pino" ]]; }
# psql on the scratch server during the cleanup (signals are ignored there): bounded by timeout
rq_bounded() { timeout -k 2 10 env PGCONNECT_TIMEOUT=5 PGOPTIONS='-c statement_timeout=8s -c client_connection_check_interval=2s' "${RQ_CONN[@]}" -X -q -v ON_ERROR_STOP=1 "$@"; }
# a scratch query with its output in $1: supervised in the run, bounded by timeout in the cleanup
rqv() {
  local __v=$1 __o __rc; shift
  if (( in_cleanup )); then __o=$(rq_bounded "$@" 2>/dev/null); __rc=$?; printf -v "$__v" '%s' "$__o"; return "$__rc"; fi
  q "$__v" "${RQ[@]}" "$@" 2>/dev/null
}
# Drops the throw-away database ONLY if it carries this run's tag, on the verified local scratch server.
# 0 = gone (or never created) · 1 = could not drop or verify · 2 = not ours (no tag of this run): never touched.
drop_restore_db() {
  local v
  rqv v -d postgres -tA -c "$LOCAL_SQL" && [[ "$v" == 1 ]] || return 1
  rqv v -d postgres -tA -c "select coalesce(shobj_description(oid, 'pg_database'), '-') from pg_database where datname = '$rdb'" || return 1
  [[ -z "$v" ]] && return 0
  [[ "$v" == "$rdb_tag" ]] || return 2
  rqv v -d postgres -c "drop database if exists \"$rdb\" with (force)" || return 1
  rqv v -d postgres -tA -c "select 1 from pg_database where datname = '$rdb'" || return 1
  [[ -z "$v" ]]
}
# ---- the exit path. Every exit after this point goes through finish(): it ignores INT TERM HUP QUIT PIPE
# FIRST, then cleans up, then exits — so no signal can cut the cleanup short. The EXIT trap is only a fallback
# (an exit the script did not plan, e.g. a shell error); cleanup() runs ONCE whoever enters it first: a signal
# that arrives before its first command makes on_signal run the whole cleanup itself, and one that arrives
# after it is ignored (in_cleanup), so every interleaving ends with exactly one complete cleanup.
finish() { trap '' INT TERM HUP QUIT PIPE; cleanup "$1"; }
cleanup() {
  [[ "$BASHPID" == "$MAIN_PID" ]] || return 0  # a forked copy never cleans up
  (( in_cleanup++ )) && return 0               # one command: the first caller does it all, once
  trap '' INT TERM HUP QUIT PIPE
  local rc=${1:-1} pending=() r gl groups=()
  stop_children                                # again: the registered group, whatever happened before
  groups=("${lost_groups[@]}"); [[ -n "$sup_pid" ]] && groups+=("$sup_g")
  if (( ${#groups[@]} )); then
    # a child may still be using these: leave them, and say exactly what is left
    gl="${groups[*]}"
    for r in "${groups[@]}"; do pending+=("child process group $r may still be running: stop it (kill -KILL -- -$r) and check it has ended"); done
    [[ -n "$work" && -e "$work" ]] && pending+=("temporary directory $work was NOT removed (it may hold UNENCRYPTED data): remove it once group $gl has ended")
    [[ -n "$partial" && -e "$partial" ]] && pending+=("unverified file $partial was NOT removed: remove it once group $gl has ended")
    [[ -n "$restore_db" ]] && pending+=("throw-away database $rdb on the local scratch server was NOT dropped: drop it once group $gl has ended")
  else
    if [[ -n "$work" ]]; then
      rm -rf "$work" 2>/dev/null
      [[ -e "$work" ]] && pending+=("temporary directory $work could not be removed (it may hold UNENCRYPTED data): remove it")
    fi
    if [[ -n "$partial" && -e "$partial" ]]; then
      rm -f "$partial" 2>/dev/null
      [[ -e "$partial" ]] && pending+=("unverified file $partial could not be removed: remove it")
    fi
    if [[ -n "$restore_db" ]]; then
      drop_restore_db; r=$?
      (( r == 1 )) && pending+=("throw-away database $rdb on the local scratch server could not be dropped or verified: drop it")
      (( r == 2 )) && pending+=("database $rdb on the scratch server does not carry this run's tag: left untouched (if it is this run's copy, created just before the interruption, drop it by hand)")
    fi
  fi
  if (( ${#pending[@]} )); then
    say "CLEANUP INCOMPLETE for '$LABEL' — left behind:"
    for r in "${pending[@]}"; do say "  - $r"; done
    if (( completed )) || published; then
      say "NOTE: the encrypted backup $(basename "$final") was verified and is kept; treat the run as failed and check $OUT_DIR"
    else
      say "No backup was kept for '$LABEL'."
    fi
    (( rc == 0 )) && rc=1
  elif (( completed )); then :
  elif published; then
    say "NOTE: the encrypted backup $(basename "$final") was verified and is kept, but this run did not finish; treat the run as failed and check $OUT_DIR"
  else
    say "CLEANUP: temporary files removed; no backup was kept for '$LABEL'"
  fi
  exit "$rc"
}
on_signal() {
  trap '' INT TERM HUP QUIT PIPE                # first: no further signal interrupts the handler
  [[ "$BASHPID" == "$MAIN_PID" ]] || exit "$2"  # a forked copy just ends (no cleanup, no message)
  (( in_cleanup )) && return 0                  # the cleanup is already running: let it finish
  say "INTERRUPTED ($1): stopping"
  finish "$2"
}
trap 'cleanup $?' EXIT
trap 'on_signal INT 130' INT
trap 'on_signal TERM 143' TERM
trap 'on_signal HUP 129' HUP
trap 'on_signal QUIT 131' QUIT
trap 'on_signal PIPE 141' PIPE                 # a closed log reader must not kill the script before its cleanup

fail=0
ok() { if [[ "$1" == "$2" ]]; then echo "PASS: $3"; else fail=1; echo "FAIL: $3"; fi; }
stop() { say "STOPPED: $*"; finish 1; }
# plaintext lives ONLY here, never in OUT_DIR (created after the traps: never left behind)
work=$(mktemp -d "${TMPDIR:-/tmp}/ba-backup-$LABEL.XXXXXX") || { work=""; stop "cannot create a private temporary directory"; }
chmod 700 "$work"
check_process_control || stop "cannot verify child-process control (/proc, setsid, perl): nothing was connected or dumped"
echo "PASS: child-process control verified"

echo "== 1. Guards (read-only)"
rqv v -d postgres -tA -c "$LOCAL_SQL" && [[ "$v" == 1 ]] || stop "the restore target is not the local scratch server (unix socket, port $RESTORE_PORT). Nothing was connected to Production."
echo "PASS: restore target = local scratch server through its unix socket (port $RESTORE_PORT)"
q marker "${RO[@]}" -c "select (to_regclass('ba_meta.environment') is not null)::int" || stop "cannot connect (read-only) to the Production database"
[[ "$marker" == 0 ]] || stop "Staging bookkeeping (ba_meta.environment) found: this is not the Production database. Nothing was dumped."
echo "PASS: pinned Production project, no Staging marker"

echo "== 2. Live facts (read-only)"
q version_num "${RO[@]}" -c "show server_version_num" || stop "cannot read the server version"
[[ "$version_num" =~ ^[0-9]{6,7}$ ]] || stop "unexpected server_version_num '$version_num'"
server_major=$(( version_num / 10000 ))   # server_version_num = major * 10000 + minor (170011 → 17)
q client_version "$PG_BIN/pg_dump" --version || stop "cannot read the pg_dump version"
[[ "$client_version" =~ ([0-9]+) ]] && client_major=${BASH_REMATCH[1]} || stop "cannot read the pg_dump version"
echo "server major: $server_major · pg_dump major: $client_major"
(( client_major >= server_major )) || stop "pg_dump $client_major is older than the server ($server_major)"
SCHEMAS=(public auth storage)
for s in ba_meta ba_private; do q v "${RO[@]}" -c "select count(*) from pg_namespace where nspname = '$s'" || stop "cannot read the schemas"; [[ "$v" == 1 ]] && SCHEMAS+=("$s"); done
in_list=$(printf "'%s'," "${SCHEMAS[@]}"); in_list=${in_list%,}
q count_sql "${RO[@]}" -c "select string_agg(format('select %L || chr(9) || count(*) from %I.%I', n.nspname || '.' || c.relname, n.nspname, c.relname), ' union all ' order by n.nspname, c.relname)
  from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r', 'p') and n.nspname in ($in_list)" || stop "cannot list the tables"
run "${RO_LONG[@]}" -c "$count_sql" > "$work/counts.raw" || stop "cannot count rows"
sort "$work/counts.raw" > "$work/counts.tsv"
# content checksum of the tables that exist in Production today (0001–0004) and of the users
SUM_TABLES="public.companies public.memberships public.company_profiles public.company_subscriptions public.clients public.documents public.payments public.document_deletion_audit public.stripe_events auth.users"
sum_sql=""
for t in $SUM_TABLES; do
  q v "${RO[@]}" -c "select to_regclass('$t') is not null" || stop "cannot read the tables"
  [[ "$v" == t ]] || continue
  sum_sql+="${sum_sql:+ union all }select '$t' || chr(9) || coalesce(md5(string_agg(x::text, chr(10) order by x::text)), 'empty') from $t x"
done
run "${RO_LONG[@]}" -c "$sum_sql" > "$work/checksums.raw" || stop "cannot checksum the business tables"
sort "$work/checksums.raw" > "$work/checksums.tsv"
run "${RO[@]}" -f "$ROOT/supabase/inspect/inspect_migration_state.sql" > "$work/migration-state.tsv" || stop "cannot read the migration state"
run "${RO[@]}" -A -F ',' -P footer=off -f "$ROOT/supabase/inspect/inspect_storage_policies.sql" > "$work/storage-policies.csv" 2>/dev/null || stop "cannot save the Storage policies"
run "${RO[@]}" -f "$ROOT/supabase/inspect/inspect_definer_functions.sql" > "$work/definer-functions.txt" 2>/dev/null || stop "cannot save the definer functions"
echo "tables: $(wc -l < "$work/counts.tsv") · content-checksummed tables: $(wc -l < "$work/checksums.tsv") · migration state saved"

echo "== 3. Dump"
stamp=$(date -u +%Y%m%dT%H%M%SZ); dump="$work/production-$LABEL-$stamp.dump"
final="$OUT_DIR/production-$LABEL-$stamp.tar.enc"; partial="$final.partial"
# never replace an existing backup, nor reuse a leftover .partial (from a hard kill): stop before dumping
[[ ! -e "$final" ]] || { f="$final"; final=""; partial=""; stop "$(basename "$f") already exists: not replaced. Nothing was dumped."; }
[[ ! -e "$partial" ]] || { f="$partial"; final=""; partial=""; stop "$(basename "$f") is left over from an interrupted run: remove it by hand. Nothing was dumped."; }
schema_args=(); for s in "${SCHEMAS[@]}"; do schema_args+=(--schema="$s"); done
run env PGOPTIONS='-c default_transaction_read_only=on -c client_connection_check_interval=2s' PGCONNECT_TIMEOUT=15 "$PG_BIN/pg_dump" "$PRODUCTION_DB_URL" --lock-wait-timeout=60s -Fc "${schema_args[@]}" -f "$dump" 2> "$work/pg_dump.err"
rc=$?; ok "$rc" 0 "pg_dump exit status"; [[ $rc -eq 0 ]] || { sed 's/postgres[^ ]*@[^ ]*/<url>/g' "$work/pg_dump.err" | head -5; stop "dump failed"; }

echo "== 4. Integrity"
run "$PG_BIN/pg_restore" --list "$dump" > "$work/toc.txt" 2>/dev/null; ok "$?" 0 "pg_restore --list reads the archive"
tables_live=$(wc -l < "$work/counts.tsv"); ok "$(grep -c ' TABLE DATA ' "$work/toc.txt")" "$tables_live" "one TABLE DATA entry per live table ($tables_live)"
sha=$(sha256sum "$dump" | cut -d' ' -f1); echo "dump sha256: $sha · size: $(stat -c %s "$dump") bytes"

echo "== 5. Restore test (local scratch server, throw-away database)"
# a name unique to this run; an existing database is NEVER dropped or modified: the run stops instead
rqv v -d postgres -tA -c "select count(*) from pg_database where datname = '$rdb'" || stop "cannot query the scratch server"
[[ "$v" == 0 ]] || stop "the throw-away database $rdb already exists on the scratch server: left untouched"
restore_db=creating                             # from here the cleanup checks it (and drops it only with this run's tag)
run "${RQ[@]}" -d postgres -c "create database \"$rdb\"" -c "comment on database \"$rdb\" is '$rdb_tag'" >/dev/null || stop "cannot create and tag the throw-away database $rdb (an existing database is never modified)"
restore_db=created
run "${RQ[@]}" -d "$rdb" >/dev/null <<'SQL'
do $$ declare r text; begin
  foreach r in array array['anon','authenticated','service_role','authenticator','supabase_admin','supabase_auth_admin','supabase_storage_admin','dashboard_user','pgsodium_keyiduser','supabase_realtime_admin'] loop
    if not exists (select 1 from pg_roles where rolname = r) then execute format('create role %I nologin', r); end if;
  end loop; end $$;
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create extension if not exists "uuid-ossp" with schema extensions;
SQL
restore_cmd=("$PG_BIN/pg_restore" --no-owner --no-acl -h "$RESTORE_HOST" -p "$RESTORE_PORT" -U "$RESTORE_USER" -d "$rdb")
run "${runas[@]}" "${restore_cmd[@]}" < "$dump" 2> "$work/restore.err"
echo "restore messages (objects that depend on Supabase internals, not data): $(grep -c 'ERROR' "$work/restore.err")"
run "${RQ_LONG[@]}" -d "$rdb" -tA -c "$count_sql" > "$work/counts-restored.raw" 2>/dev/null
sort "$work/counts-restored.raw" > "$work/counts-restored.tsv"
bad=$(diff "$work/counts.tsv" "$work/counts-restored.tsv" | grep '^[<>]' | cut -f1 | cut -c3- | sort -u)
ok "${bad:-none}" none "every table restored with the same row count ($tables_live tables)"; [[ -z "$bad" ]] || echo "    tables that differ: $(echo $bad)"
run "${RQ_LONG[@]}" -d "$rdb" -tA -c "$sum_sql" > "$work/checksums-restored.raw" 2>/dev/null
sort "$work/checksums-restored.raw" > "$work/checksums-restored.tsv"
bad=$(diff "$work/checksums.tsv" "$work/checksums-restored.tsv" | grep '^[<>]' | cut -f1 | cut -c3- | sort -u)
ok "${bad:-none}" none "business tables and users restored with the same CONTENT checksum ($(wc -l < "$work/checksums.tsv") tables)"; [[ -z "$bad" ]] || echo "    tables that differ: $(echo $bad)"
drop_restore_db || stop "cannot drop the throw-away database $rdb"
restore_db=""
[[ $fail -eq 0 ]] || stop "the restore test failed: this backup does NOT count"

echo "== 6. Encrypted bundle (AES-256-CBC, PBKDF2 600 000 iterations)"
bundle="$work/production-$LABEL-$stamp.tar"                 # plaintext: private temporary directory only
printf 'label=%s\ndump=%s\ndump_sha256=%s\ntables=%s\nserver_major=%s\ncreated_utc=%s\n' "$LABEL" "$(basename "$dump")" "$sha" "$tables_live" "$server_major" "$stamp" > "$work/manifest.txt"
tar -C "$work" -cf "$bundle" "$(basename "$dump")" counts.tsv checksums.tsv migration-state.tsv storage-policies.csv definer-functions.txt manifest.txt; ok "$?" 0 "bundle written"
bsha=$(sha256sum "$bundle" | cut -d' ' -f1)
run openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass env:BACKUP_PASSPHRASE -in "$bundle" -out "$partial"; ok "$?" 0 "encrypted"
run openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:BACKUP_PASSPHRASE -in "$partial" -out "$work/decrypted.tar"
ok "$(sha256sum "$work/decrypted.tar" 2>/dev/null | cut -d' ' -f1)" "$bsha" "decrypting gives back the same bundle (sha256)"
[[ $fail -eq 0 ]] || stop "backup verification failed: no backup was kept"
# publish without ever replacing an existing file (GNU mv -n: rename with no-replace), then CHECK the result
# instead of trusting the exit status: the .partial is gone and OUT_DIR holds the very file we verified
pino=$(stat -c %i "$partial")
mv -n "$partial" "$final"
if [[ -e "$partial" ]] || ! published; then
  stop "$(basename "$final") already exists: the existing backup was not replaced, this one was not kept"
fi
partial=""
echo "encrypted bundle: $(basename "$final") · size: $(stat -c %s "$final") bytes · sha256: $(sha256sum "$final" | cut -d' ' -f1)"
completed=1
echo "OK: Production backup '$LABEL' verified by a restore and encrypted"
finish 0
