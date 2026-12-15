#!/usr/bin/env bash
# =====================================================================
# Local rehearsal of the process control and file safety of scripts/production/backup.sh.
# NEVER connects to Supabase (Production or Staging):
#   * the whole run happens in a NEW, EMPTY network namespace (unshare -n): there is no network at all;
#   * psql / pg_dump / pg_restore are test doubles that replace any postgres:// URL by a LOCAL scratch database
#     (unix socket) built with the inspected Production shape (no real data);
#   * the URL given to backup.sh carries no password and an unresolvable host.
# Requires root (unshare, mount in a private mount namespace, runuser) and perl (core POSIX), python3, procps
# (pgrep, ps), openssl, coreutils (timeout), util-linux (setsid, unshare, runuser): it checks them first and refuses to run without
# them (a missing pgrep would make every "no process left" check pass for nothing). Run it in a throw-away
# container, e.g.:
#   docker run --rm -v "$PWD":/w -w /w postgres:17 bash -c \
#     'apt-get update -qq && apt-get install -y -qq python3 procps openssl >/dev/null && bash scripts/production/rehearse-backup-signals.sh'
# The whole run is bounded (BA_T_MAX seconds, default 2400) and every backup.sh run is bounded (120 s).
#
# Part A — the "process control" block of backup.sh, extracted AS IS (between its >>> / <<< markers):
#   group_alive (right PGID, zombies excluded, other groups never counted, incomplete /proc = error); the
#   supervisor through run / stop_children / q (descendants terminated, exit status kept, stdin / stdout passed,
#   external processes untouched, the leader kept unreaped — PID reserved — while its group is terminated, the
#   script's shell never signals anything, a SIGKILLed script still gets its groups stopped, a group that cannot
#   be terminated stops the script and STAYS registered).
# Part B — the real backup.sh against the local scratch database: success, no-overwrite, publication and
#   messages, signals during every long step, /proc unreadable, no unencrypted state file in OUT_DIR, and
#   cleanup failures: a child group that cannot be terminated (during pg_dump, during the restore, after a
#   signal) leaves the temp dir and the restore database in place and reports exactly what is left, within a
#   bounded time; a restore database without this run's tag is never dropped; FORCE ends only the sessions of
#   the throw-away database. Also: a signal while a child group is being terminated and several signals in a row
#   (INT then TERM, HUP, QUIT), QUIT and PIPE, a self-test group that cannot be terminated; the restore target
#   cannot be redirected (combined options, another program, PG* variables, a socket forwarded over TCP) and
#   each refusal happens before any connection; the throw-away database has a unique name, an existing one is
#   never dropped or modified (collision), and two backups run at the same time without interfering.
# After every case: no test process left alive, no temporary directory left, no plaintext in OUT_DIR, the
# throw-away restore database gone, no supervisor left (cases that leave things on purpose release them first, as
# an operator would). v7 also: a signal while a short foreground query runs (handled at once, its database
# session ended), SIGPIPE / SIGQUIT with stdout closed or its reader gone (cleanup done, report on stderr), and
# signals at every point of the exit path (exactly one complete cleanup). External processes (another user's, and one in this script's own group)
# are checked at the end: never touched.
# =====================================================================
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
[[ "$(id -u)" == 0 ]] || { echo "BLOCKER: run as root in a throw-away container (unshare / mount / runuser)"; exit 2; }
if [[ -z "${BA_T_NETNS:-}" ]]; then
  # fail closed: without network isolation nothing runs
  exec unshare -n env BA_T_NETNS=1 timeout -k 10 "${BA_T_MAX:-2400}" bash "$0" "$@"
fi
ip_out=$(cat /proc/net/dev 2>/dev/null | awk 'NR > 2 { sub(":", "", $1); print $1 }' | tr '\n' ' ')
[[ "$ip_out" == "lo " ]] || { echo "BLOCKER: network namespace is not empty ($ip_out)"; exit 2; }
for t in perl python3 pgrep ps openssl timeout setsid unshare runuser awk sed sha256sum tar od mount; do
  [[ -x "$(type -P "$t")" ]] || { echo "BLOCKER: '$t' is required (no check may pass for lack of a tool)"; exit 2; }
done
python3 -c 'import os' 2>/dev/null || { echo "BLOCKER: python3 does not run"; exit 2; }
perl -MPOSIX -e 1 2>/dev/null || { echo "BLOCKER: perl with POSIX does not run"; exit 2; }
PG_BIN_REAL="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
[[ -x "$PG_BIN_REAL/initdb" ]] || { echo "BLOCKER: initdb not found; set PG_BIN"; exit 2; }
BACKUP="$HERE/backup.sh"

pass=0; fails=0; skips=0
ck() { if [[ "$2" == "$3" ]]; then pass=$((pass + 1)); echo "PASS: $1"; else fails=$((fails + 1)); echo "FAIL: $1 (got '$2', want '$3')"; fi; }
skip() { skips=$((skips + 1)); echo "SKIP: $1"; }
st() { local l; l=$(sed -n 's/^.*) //p' "/proc/$1/stat" 2>/dev/null | cut -d' ' -f1); echo "${l:-gone}"; }
dead() { case "$(st "$1")" in gone|Z) echo dead;; *) echo "alive($(st "$1"))";; esac; }
pgof() { sed -n 's/^.*) //p' "/proc/$1/stat" 2>/dev/null | cut -d' ' -f3; }
# live (non-zombie) processes whose command line contains $1
live() { local p n=0 s; for p in $(pgrep -f -- "$1"); do [[ $p == $$ ]] && continue; s=$(st "$p"); [[ $s != gone && $s != Z ]] && n=$((n + 1)); done; echo "$n"; }
# live() must really see processes: otherwise every "nothing left" check would pass for nothing
bash -c 'exec -a ba-test-probe sleep 60' & PROBE=$!; sleep 0.3
[[ "$(live ba-test-probe)" == 1 ]] || { echo "BLOCKER: pgrep does not see a running test process: the checks would be false passes"; kill -KILL $PROBE; exit 2; }
kill -KILL $PROBE; wait $PROBE 2>/dev/null
[[ "$(live ba-test-probe)" == 0 ]] || { echo "BLOCKER: pgrep still sees a killed process"; exit 2; }

WORK=$(mktemp -d /tmp/ba-signals.XXXXXX); chmod 755 "$WORK"
EXT=()
MAIN_PID=$BASHPID
cleanup_all() {
  [[ "$BASHPID" == "$MAIN_PID" ]] || return 0   # same guard as backup.sh: a forked copy never cleans up
  [[ -n "${PORT:-}" ]] && runuser -u postgres -- "$PG_BIN_REAL/pg_ctl" -D "$WORK/data" -m immediate stop >/dev/null 2>&1
  for p in $(pgrep -f 'ba-test-'); do [[ $p != $$ ]] && kill -KILL "$p" 2>/dev/null; done
  [[ ${#EXT[@]} -gt 0 ]] && kill -KILL "${EXT[@]}" 2>/dev/null
  rm -rf "$WORK"
}
trap cleanup_all EXIT
trap 'echo "FAIL: the rehearsal was stopped (time limit BA_T_MAX or a signal)"; exit 124' TERM INT HUP

# ---- external processes that must never be touched: another user's (own group) and one in OUR group
setsid runuser -u postgres -- bash -c 'exec -a ba-test-external-postgres sleep 3600' & EXT+=($!)
bash -c 'exec -a ba-test-external-same-group sleep 3600' & EXT+=($!)
sleep 0.3
EXT_PG=$(pgrep -f 'ba-test-external-postgres' | head -1); EXT_SAME=${EXT[1]}

# ======================================================================================== Part A
echo "== A. process-control block of backup.sh (extracted as is)"
BLOCK=$(sed -n '/^# >>> process control/,/^# <<< process control/p' "$BACKUP"); export BLOCK
ck "the block is present in backup.sh" "$(grep -c '^proc_trusted()\|^group_alive()\|^SUPERVISOR=\|^sup_start()\|^sup_read()\|^sup_release()\|^stop_children()\|^check_process_control()\|^run()\|^q()' <<<"$BLOCK")" 10
# the same block with a test double inside the supervisor: perl's kill() refuses every signal aimed at the group
# written to $BA_T_DIR/survivor (and, with BA_T_KILL_SELFTEST=1, at a "sleep 30"), as a process stuck in the
# kernel would. Only that one line is added (checked).
KILL_DOUBLE='BEGIN { *CORE::GLOBAL::kill = sub { my ($s, @t) = @_; my $sv = ""; if (open(my $f, "<", "$ENV{BA_T_DIR}/survivor")) { $sv = <$f> // ""; chomp $sv } for my $t (@t) { my $n = abs $t; return 0 if length $sv && $n == $sv; if (($ENV{BA_T_KILL_SELFTEST} // "") eq "1" && open(my $c, "<", "/proc/$n/cmdline")) { local $/; return 0 if (<$c> // "") eq "sleep" . chr(0) . "30" . chr(0) } } return CORE::kill($s, @t) } }'
kd() { sed "/^SUPERVISOR='\$/a $KILL_DOUBLE" "$1"; }
BLOCK_KD=$(kd <(printf '%s\n' "$BLOCK")); export BLOCK_KD
ck "the kill double adds exactly one line to the block" "$(diff <(printf '%s\n' "$BLOCK") <(printf '%s\n' "$BLOCK_KD") | grep -c '^[<>]')" 1
export BA_T_DIR="$WORK"
prelude='MAIN_PID=$BASHPID; set +m; exec 3>&1 4>&2
say() { printf "%s\n" "$*" >&3 2>/dev/null || printf "%s\n" "$*" >&4 2>/dev/null; return 0; }
stop() { say "STOPPED: $*"; exit 1; }
work=$(mktemp -d "$BA_T_DIR/w.XXXXXX"); sup_pid=""; sup_in=""; sup_out=""; sup_g=""; sup_line=""; lost_groups=()'
eval "$prelude"
eval "$BLOCK"
ga() { group_alive "$@"; echo $?; }

echo "-- A1 right PGID"
setsid bash -c 'exec -a ba-test-A sleep 300 & exec -a ba-test-A sleep 300 & wait' & A=$!
setsid bash -c 'exec -a ba-test-B sleep 3600 & wait' & B=$!
for i in $(seq 50); do [[ $(ps -eo pgid= | awk -v g=$A '$1 == g' | wc -l) == 3 && "$(pgof $B)" == "$B" ]] && break; sleep 0.1; done
ck "members of group A: /proc view = ps view (3)" "$(sed -n 's/^.*) //p' /proc/[0-9]*/stat | awk -v g=$A '$3 == g && $1 != "Z"' | wc -l)" "$(ps -eo pgid= | awk -v g=$A '$1 == g' | wc -l)"
ck "leader pid = pgid" "$(pgof $A)" "$A"
ck "group_alive A / B = 0" "$(ga $A),$(ga $B)" "0,0"
ck "a pid that leads no group (external, our group) = 1" "$(ga $EXT_SAME)" 1
ck "unused pgid = 1" "$(ga 4000000)" 1
ck "invalid input '' / -1 / 0 / a = 2" "$(ga ''),$(ga -1),$(ga 0),$(ga a)" "2,2,2,2"
python3 -c '
import time
open("/proc/self/comm", "w").write("x) S 1 '"$A"' ")
time.sleep(300)' & E=$!
for i in $(seq 50); do grep -q 'x) S' /proc/$E/comm 2>/dev/null && break; sleep 0.1; done
ck "a process named 'x) S 1 $A ' is not counted in A" "$(sed -n 's/^.*) //p' /proc/[0-9]*/stat | awk -v g=$A '$3 == g && $1 != "Z"' | wc -l)" 3

echo "-- A2 zombies excluded"
rm -f "$WORK/zpid"
python3 -c '
import os, time
pid = os.fork()
if pid == 0:
    os.setsid(); os._exit(0)
open("'"$WORK"'/zpid", "w").write(str(pid)); time.sleep(300)' & ZP=$!
for i in $(seq 50); do [[ -s $WORK/zpid && $(st "$(cat "$WORK/zpid")") == Z ]] && break; sleep 0.1; done
Z=$(cat "$WORK/zpid")
ck "process $Z is a zombie" "$(st $Z)" Z
ck "group holding only a zombie = 1" "$(ga $Z)" 1
python3 -c '
import os, time
os.setsid()
if os.fork() == 0: os._exit(0)
time.sleep(300)' & L=$!; sleep 0.4
ck "live leader + zombie member = 0" "$(ga $L)" 0
builtin kill -KILL $L $ZP $E 2>/dev/null; builtin kill -KILL -- -$A 2>/dev/null

echo "-- A3 the supervisor stops only its own group"
sup_start bash -c 'exec -a ba-test-C1 sleep 300 & exec -a ba-test-C2 sleep 300 & wait' </dev/null; C=$sup_g
for i in $(seq 50); do [[ $(ps -eo pgid= | awk -v g=$C '$1 == g' | wc -l) == 3 ]] && break; sleep 0.1; done
ck "the supervised command leads its own group (pid = pgid), 3 members, the supervisor is its parent" \
  "$(pgof $C),$(ps -eo pgid= | awk -v g=$C '$1 == g' | wc -l),$(tr '\0' '\n' < /proc/$(ps -o ppid= -p $C | tr -d ' ')/cmdline | head -1)" "$C,3,ba-backup-supervisor"
stop_children; ck "stop_children succeeds and unregisters it" "$?,$sup_pid" "0,"
ck "group C empty, no supervisor left" "$(ga $C),$(live ba-backup-supervisor)" "1,0"
ck "group B, our group, external processes untouched" "$(ga $B),$(st $EXT_SAME),$(st $EXT_PG)" "0,S,S"

echo "-- A4 self-test"
check_process_control; ck "self-test on this /proc" $? 0
ck "self-test also passes with job control on (the supervisor's child calls setsid() itself)" "$(set -m; check_process_control; echo $?)" 0
ck "no supervisor and no 'sleep 30' left by the self-tests" "$(live ba-backup-supervisor),$(live '^sleep 30$')" "0,0"

echo "-- A5 run(): the main process ends, descendants stay"
run bash -c 'exec -a ba-test-d1 sleep 302 & echo $! > '"$WORK"'/d1; exit 0'; ck "R1 exit 0 kept" $? 0
ck "R1 descendant terminated" "$(dead "$(cat "$WORK/d1")")" dead
run bash -c 'exec -a ba-test-d2 sleep 303 & echo $! > '"$WORK"'/d2; exit 3'; ck "R2 exit 3 kept" $? 3
ck "R2 descendant terminated" "$(dead "$(cat "$WORK/d2")")" dead
t0=$(date +%s%N)
run bash -c '(trap "" TERM; exec -a ba-test-d3 sleep 304) & echo $! > '"$WORK"'/d3; exit 4'; rc=$?
ms=$(( ($(date +%s%N) - t0) / 1000000 ))
ck "R3 descendant ignoring TERM: exit 4 kept" $rc 4
ck "R3 descendant killed with KILL after the 5 s grace (${ms} ms)" "$(dead "$(cat "$WORK/d3")"),$(( ms >= 4500 && ms < 9000 ))" "dead,1"
run bash -c 'kill -TERM $$'; ck "R4 main killed by a signal: 143" $? 143
run true; ck "R5 nothing left: 0" $? 0
rm -f /tmp/ba-test-d6
run runuser -u postgres -- bash -c 'exec -a ba-test-d6 sleep 305 & echo $! > /tmp/ba-test-d6; exit 6'; ck "R6 through runuser: exit 6 kept" $? 6
ck "R6 the postgres user's descendant terminated" "$(dead "$(cat /tmp/ba-test-d6)")" dead; rm -f /tmp/ba-test-d6
run bash -c 'setsid bash -c "exec -a ba-test-d7 sleep 306" & echo $! > '"$WORK"'/d7; exit 0'
ck "R7 a descendant that LEFT the group (own setsid) is not ours: untouched" "$(st "$(cat "$WORK/d7")")" S
builtin kill -KILL "$(cat "$WORK/d7")"
echo data | run cat > "$WORK/r5"; ck "R5b stdin and stdout of the caller are the command's" "$(cat "$WORK/r5")" data
q v printf 'a\nb\n\n\n'; ck "R5c q(): output without the trailing newlines, status kept" "$v|$?" $'a\nb|0'
v4=0; t0=$(date +%s%N)
for i in $(seq 50); do sup_start sleep 309 </dev/null; c=$sup_g; stop_children; [[ $(dead $c) != dead ]] && v4=$((v4 + 1)); done
ms=$(( ($(date +%s%N) - t0) / 1000000 ))
ck "R8 stop right after the launch: 0/50 survive, nothing left registered (${ms} ms for 50)" "$v4,$sup_pid,$(live 'sleep 309'),$(live ba-backup-supervisor)" "0,,0,0"
# R9: the traps of a script must never run in a forked copy hit by a signal in the fork→exec window
cat > "$WORK/r9.sh" <<'EOF'
MAIN_PID=$BASHPID
cleanup() { [[ "$BASHPID" == "$MAIN_PID" ]] || return 0; echo "cleanup $BASHPID" >> "$R9LOG"; }
on_signal() { [[ "$BASHPID" == "$MAIN_PID" ]] || exit 143; echo "signal $BASHPID" >> "$R9LOG"; exit 143; }
trap cleanup EXIT; trap 'on_signal' TERM
for i in $(seq 50); do setsid sleep 310 & c=$!; kill -TERM "$c"; wait "$c" 2>/dev/null; done
echo "main $BASHPID" >> "$R9LOG"
EOF
for guard in with without; do
  : > "$WORK/r9-$guard.log"
  if [[ $guard == with ]]; then R9LOG="$WORK/r9-$guard.log" bash "$WORK/r9.sh"
  else sed 's/\[\[ "\$BASHPID" == "\$MAIN_PID" \]\] || [a-z]* [0-9]*;* *//' "$WORK/r9.sh" > "$WORK/r9-noguard.sh"; R9LOG="$WORK/r9-$guard.log" bash "$WORK/r9-noguard.sh"; fi
done
echo "    without the guard, forked copies ran the parent's traps $(grep -vc '^main' "$WORK/r9-without.log") times out of 50 instant signals"
ck "R9 with the guard: only the main process ever runs the traps (1 cleanup, from the main PID)" "$(grep -c '^cleanup' "$WORK/r9-with.log"),$(grep -c '^signal' "$WORK/r9-with.log"),$(awk '/^main/ {m = $2} /^cleanup/ {c = $2} END {print (m == c)}' "$WORK/r9-with.log")" "1,0,1"
ck "R9 no 'sleep 310' left" "$(live 'sleep 310')" 0
# R10 (item 2): while a group is being terminated its leader G is a zombie of the SUPERVISOR, never reaped:
# the PID / PGID G stays reserved (it cannot be reused) until the whole group is confirmed gone
rm -f "$WORK/r10"
( run bash -c '(trap "" TERM; exec -a ba-test-r10 sleep 300) & echo $$ > '"$WORK"'/r10; exit 0' ) & R10=$!
for i in $(seq 50); do [[ -s "$WORK/r10" && "$(st "$(cat "$WORK/r10")")" == Z ]] && break; sleep 0.1; done
G10=$(cat "$WORK/r10"); sleep 1
ck "R10 during the termination: leader $G10 is a zombie, its parent is the supervisor, its PID is still taken, the member alive" \
  "$(st "$G10"),$(tr '\0' '\n' < "/proc/$(sed -n 's/^.*) //p' "/proc/$G10/stat" | cut -d' ' -f2)/cmdline" | head -1),$(builtin kill -0 "$G10" 2>/dev/null && echo taken),$(live '^ba-test-r10')" "Z,ba-backup-supervisor,taken,1"
wait $R10; ck "R10 then the member is killed, the leader reaped, the status kept" "$?,$(live '^ba-test-r10'),$(st "$G10")" "0,0,gone"
# R11 (item 2): this script's shell never signals any process itself (only the supervisor does, to its own
# unreaped child's group): a kill() function that records every call stays unused through run / stop_children
out=$(bash -c "$prelude"'
  kill() { echo "KILL-CALLED $*"; builtin kill "$@"; }
  eval "$BLOCK"
  run bash -c "exec -a ba-test-r11 sleep 300 & exit 0"
  sup_start sleep 309 </dev/null; stop_children; check_process_control; echo "done $?"' 2>&1 | tr '\n' ' ')
ck "R11 the shell never calls kill (run, stop_children, self-test): only the supervisor signals" "$out" "done 0 "
# R12: if this script dies at once (SIGKILL: no trap at all), each supervisor sees EOF and stops its group
bash -c "$prelude; eval \"\$BLOCK\"; run bash -c 'exec -a ba-test-r12 sleep 300 & exec -a ba-test-r12 sleep 300'" & R12=$!
for i in $(seq 50); do [[ "$(live '^ba-test-r12')" == 2 ]] && break; sleep 0.1; done
ck "R12 both members are running before the SIGKILL" "$(live '^ba-test-r12')" 2
builtin kill -KILL $R12; wait $R12 2>/dev/null
for i in $(seq 100); do [[ "$(live '^ba-test-r12'),$(live ba-backup-supervisor)" == 0,0 ]] && break; sleep 0.1; done
ck "R12 the script was SIGKILLed: its supervisor stopped the group and ended" "$(live '^ba-test-r12'),$(live ba-backup-supervisor)" "0,0"
ck "after part A5: external processes and group B untouched" "$(st $EXT_SAME),$(st $EXT_PG),$(ga $B)" "S,S,0"
builtin kill -KILL -- "-$B"

echo "-- A6 /proc not completely readable → 'cannot tell' (2), never 'empty' (1)"
pbody="$prelude"'; eval "$BLOCK"'
inns() { BLOCK="$BLOCK" unshare -m bash -c "$pbody; $1" 2>&1; }
setsid bash -c 'exec -a ba-test-P sleep 300' & P=$!; sleep 0.3
ck "P1 tmpfs over /proc: group_alive 2, self-test 1" "$(inns 'mount -t tmpfs none /proc; group_alive '$P'; a=$?; check_process_control; echo "$a,$?"')" "2,1"
ck "P1 tmpfs over /proc: run() stops the script, nothing after it" "$(inns 'mount -t tmpfs none /proc; run true; echo AFTER' | tr '\n' ' ')" "STOPPED: cannot check the child processes (/proc not fully readable) "
# an incomplete view can hide processes, never invent them: "alive" stays certain, "empty" becomes "cannot tell"
ck "P2 one entry that exists but reads empty (/dev/null over /proc/<pid>/stat): unknown group 2, never 1" "$(inns 'mount --bind /dev/null /proc/'$EXT_PG'/stat; group_alive 4000000; echo $?')" 2
ck "P2 same, through run() (the supervisor's own check): stops" "$(inns 'mount --bind /dev/null /proc/'$EXT_PG'/stat; run true; echo AFTER' | tr '\n' ' ')" "STOPPED: cannot check the child processes (/proc not fully readable) "
printf 'garbage\n' > "$WORK/garbage"
ck "P3 one entry in an unexpected format: unknown group 2, never 1" "$(inns 'mount --bind '"$WORK"'/garbage /proc/'$EXT_PG'/stat; group_alive 4000000; echo $?')" 2
ck "P3 same, through run(): stops" "$(inns 'mount --bind '"$WORK"'/garbage /proc/'$EXT_PG'/stat; run true; echo AFTER' | tr '\n' ' ')" "STOPPED: cannot check the child processes (/proc not fully readable) "
if out=$(inns 'mount -t proc -o hidepid=2 proc /proc && { group_alive '$P'; echo "rc=$?"; }'); [[ "$out" == *rc=* ]]; then
  ck "P4 /proc remounted with hidepid=2: 2" "${out##*rc=}" 2
else skip "P4 hidepid: this kernel/container refuses a new proc mount ($out)"; fi
# processes that end WHILE /proc is scanned are normal: never reported as an error
( end=$((SECONDS + 4)); while (( SECONDS < end )); do for j in 1 2 3 4 5 6 7 8; do /bin/true & done; wait; done ) & SPW=$!
e0=0; e1=0; err=0
for i in $(seq 300); do group_alive $P; r=$?; (( r == 0 )) && e0=$((e0 + 1)); (( r == 2 )) && err=$((err + 1)); group_alive 4000000; r=$?; (( r == 1 )) && e1=$((e1 + 1)); (( r == 2 )) && err=$((err + 1)); done
wait $SPW
ck "P5 300 scans while ~thousands of processes start and end: live=300, empty=300, errors=0" "$e0,$e1,$err" "300,300,0"
( end=$((SECONDS + 4)); while (( SECONDS < end )); do for j in 1 2 3 4 5 6 7 8; do /bin/true & done; wait; done ) & SPW=$!
e2=0; for i in $(seq 40); do run true || e2=$((e2 + 1)); done
wait $SPW
ck "P5b 40 supervised runs while processes start and end: no false 'cannot tell'" "$e2" 0
ck "after A6: the host /proc is unaffected (group P still seen)" "$(ga $P)" 0
builtin kill -KILL -- "-$P"

echo "-- A7 a group that cannot be terminated stops the script"
unk() { BLOCK="$BLOCK_KD" bash -c "${prelude}"'; eval "$BLOCK"; '"$1" 2>&1; }
rm -f "$WORK/survivor"
t0=$(date +%s%N)
out=$(unk 'run bash -c '\''echo $$ > '"$WORK"'/survivor; exec -a ba-test-survivor sleep 300 >/dev/null 2>&1 & exit 0'\''; echo "AFTER rc=$?"' | tr '\n' ' ')
ms=$(( ($(date +%s%N) - t0) / 1000000 ))
ck "U1 run(): survivor left → STOPPED, the next step never runs (${ms} ms)" "$out" "STOPPED: child processes of group $(cat "$WORK/survivor") could not be terminated "
ck "U1 the survivor really was still alive (the double did its job); its supervisor ended with the script" "$(live ba-test-survivor),$(live ba-backup-supervisor)" "1,0"
for p in $(pgrep -f ba-test-survivor); do builtin kill -KILL "$p"; done
rm -f "$WORK/survivor"
out=$(unk 'sup_start bash -c '\''echo $$ > '"$WORK"'/survivor; exec -a ba-test-survivor sleep 300 >/dev/null 2>&1'\'' </dev/null; for i in $(seq 50); do [[ -s '"$WORK"'/survivor ]] && break; sleep 0.1; done; stop_children; echo "rc=$? registered=$sup_g"' | tr '\n' ' ')
ck "U2 stop_children(): reports the failure (rc 1) and the group STAYS registered" "$out" "ERROR: child processes of group $(cat "$WORK/survivor") could not be terminated rc=1 registered=$(cat "$WORK/survivor") "
for p in $(pgrep -f ba-test-survivor); do builtin kill -KILL "$p"; done
rm -f "$WORK/survivor"
out=$(unk 'stop() { say "STOPPED: $*"; echo "registered=$sup_g"; exit 1; }; run bash -c '\''echo $$ > '"$WORK"'/survivor; exec -a ba-test-survivor sleep 300 >/dev/null 2>&1 & exit 0'\''' | tr '\n' ' ')
ck "U3 run(): the group that could not be terminated is still registered when the script stops" "$out" "STOPPED: child processes of group $(cat "$WORK/survivor") could not be terminated registered=$(cat "$WORK/survivor") "
for p in $(pgrep -f ba-test-survivor); do builtin kill -KILL "$p"; done
ck "A7: no supervisor left" "$(live ba-backup-supervisor)" 0
rm -rf "$work"

# ======================================================================================== Part B
echo "== B. real backup.sh against a LOCAL scratch database (no network namespace exit, no Supabase)"
# loopback up inside the EMPTY namespace (still no route anywhere else): used only by the forwarded-socket case
python3 -c '
import socket, fcntl, struct
s = socket.socket(); r = fcntl.ioctl(s, 0x8913, struct.pack("16sH14s", b"lo", 0, bytes(14)))
fcntl.ioctl(s, 0x8914, struct.pack("16sH14s", b"lo", struct.unpack("16sH14s", r)[1] | 1, bytes(14)))' || { echo "BLOCKER: cannot bring up loopback in the namespace"; exit 2; }
PORT=${PGTEST_PORT:-54341}; SOCK="$WORK/sock"; mkdir -p "$SOCK" "$WORK/data" "$WORK/pglog"; chown postgres "$SOCK" "$WORK/data" "$WORK/pglog"
runuser -u postgres -- "$PG_BIN_REAL/initdb" -D "$WORK/data" -U postgres -A trust >/dev/null
runuser -u postgres -- "$PG_BIN_REAL/pg_ctl" -D "$WORK/data" -o "-k $SOCK -p $PORT -c listen_addresses=127.0.0.1" -l "$WORK/pglog/pg.log" -w start >/dev/null || { echo "BLOCKER: scratch server"; exit 2; }
Q=("$PG_BIN_REAL/psql" -X -q -tA -v ON_ERROR_STOP=1 -h "$SOCK" -p "$PORT" -U postgres)
"${Q[@]}" -d postgres -c "create database prodlike" >/dev/null
LOCAL="$ROOT/supabase/tests/local"; MIG="$ROOT/supabase/migrations"
for f in "$LOCAL/00_supabase_shim.sql" "$MIG/0001_multitenant_core.sql" "$MIG/0003_company_profile.sql" "$MIG/0004_stripe_subscriptions.sql" "$LOCAL/01_business_fixture.sql" "$LOCAL/53_production_legacy_seed.sql"; do
  PGOPTIONS="-c client_min_messages=warning" "${Q[@]}" -d prodlike -f "$f" >/dev/null || { echo "BLOCKER: cannot build the Production-shaped base ($f)"; exit 2; }
done
echo "PASS: scratch server on a unix socket, Production-shaped database (fixtures only)"

# ---- test doubles: any postgres:// URL becomes the local scratch database; hooks make steps hang etc.
BIN="$WORK/bin"; FAKE="$WORK/fake"; mkdir -p "$BIN" "$FAKE"; chmod 755 "$BIN" "$FAKE"
cat > "$BIN/_hook.sh" <<'EOF'
# shared by the test doubles. BA_T_HANG=<step> makes that step hang with a descendant (and, with
# BA_T_IGNORE_TERM=1, ignore TERM); the PID of the hanging process is written to $BA_T_DIR/hang.pid
log() { echo "$1" >> "$BA_T_DIR/calls.log"; }
# any PG* variable reaching a database tool is recorded (backup.sh must remove them all)
leak=$(compgen -e | grep '^PG[A-Z]' | grep -v '^PGCONNECT_TIMEOUT$\|^PGOPTIONS$' | tr '\n' ' ')
[[ -n "$leak" ]] && echo "PG env leaked: $leak" >> "$BA_T_DIR/calls.log"
local_url() {
  local a; T_ARGS=()
  for a in "$@"; do case "$a" in
    postgres://*|postgresql://*) T_ARGS+=("host=$BA_T_SOCK port=$BA_T_PORT user=postgres dbname=prodlike");;
    *) T_ARGS+=("$a");;
  esac; done
}
hang() {
  [[ "${BA_T_IGNORE_TERM:-0}" == 1 ]] && trap '' TERM INT
  [[ "${BA_T_UNKILLABLE:-0}" == 1 ]] && sed -n 's/^.*) //p' /proc/$$/stat | cut -d' ' -f3 > "$BA_T_DIR/survivor"
  bash -c 'exec -a ba-test-hang-desc sleep 600' &
  echo $$ > "$BA_T_DIR/hang.pid"
  if [[ -n "${BA_T_HANG_SECS:-}" ]]; then sleep "$BA_T_HANG_SECS"; exit 0; fi   # a finite hang: the step then "succeeds"
  while :; do sleep 0.2; done
}
EOF
for tool in psql pg_dump pg_restore; do
  cat > "$BIN/$tool" <<EOF
#!/bin/bash
# test double of $tool: never uses a Production URL (replaced by the local scratch database)
source "\$(dirname "\$0")/_hook.sh"
tool=$tool
EOF
done
cat >> "$BIN/psql" <<'EOF'
log "psql $([[ "$*" == *postgres://* || "$*" == *postgresql://* ]] && echo source || echo scratch) PGOPTIONS=${PGOPTIONS:-}"
[[ "${BA_T_HANG:-}" == marker && "$*" == *ba_meta.environment* ]] && hang
[[ "${BA_T_HANG:-}" == localcheck && "$*" == *inet_server_addr* ]] && hang
if [[ "${BA_T_SLEEPQ:-}" == marker && "$*" == *ba_meta.environment* ]]; then   # a REAL query that runs long on the server
  echo $$ > "$BA_T_DIR/hang.pid"
  exec "$BA_T_REAL/psql" -X -q -tA -h "$BA_T_SOCK" -p "$BA_T_PORT" -U postgres -d prodlike -c "select 'ba-test-sleepq', pg_sleep(600)"
fi
[[ "${BA_T_HANG:-}" == sums && "$*" == *"md5(string_agg"* && "$*" == *postgresql://* ]] && hang
if [[ "${BA_T_COLLIDE:-}" == 1 && "$*" == *'create database "'* ]]; then   # another creator wins the race for the name
  n=$(sed -n 's/.*create database "\([a-z0-9_]*\)".*/\1/p' <<<"$*")
  "$BA_T_REAL/psql" -X -q -h "$BA_T_SOCK" -p "$BA_T_PORT" -U postgres -d postgres -c "create database \"$n\"" -c "comment on database \"$n\" is 'another run'" >/dev/null
fi
local_url "$@"; exec "$BA_T_REAL/psql" "${T_ARGS[@]}"
EOF
cat >> "$BIN/pg_dump" <<'EOF'
[[ "$*" == "--version" ]] && exec "$BA_T_REAL/pg_dump" --version
log "pg_dump"
[[ "${BA_T_HANG:-}" == pg_dump ]] && hang
if [[ "${BA_T_DUMP:-}" == leave-descendant ]]; then bash -c 'exec -a ba-test-dump-desc sleep 600' & fi
if [[ "${BA_T_DUMP:-}" == survivor ]]; then
  sed -n 's/^.*) //p' /proc/$$/stat | cut -d' ' -f3 > "$BA_T_DIR/survivor"
  bash -c 'exec -a ba-test-survivor sleep 600' &
fi
# a descendant that ignores TERM and INT: run() needs its whole 5 s TERM phase, then KILL
[[ "${BA_T_DUMP:-}" == stubborn ]] && bash -c 'trap "" TERM INT; exec -a ba-test-stubborn sleep 600' &
echo $$ > "$BA_T_DIR/dump.pid"
local_url "$@"; exec "$BA_T_REAL/pg_dump" "${T_ARGS[@]}"
EOF
cat >> "$BIN/pg_restore" <<'EOF'
[[ "$*" == *--list* ]] && exec "$BA_T_REAL/pg_restore" "$@"
log "pg_restore"
[[ "${BA_T_HANG:-}" == pg_restore ]] && hang
[[ "${BA_T_RESTORE:-}" == skip ]] && { cat > /dev/null; exit 0; }
if [[ -n "${BA_T_BARRIER:-}" ]]; then   # both concurrent runs are inside their restore at the same moment
  for a in "$@"; do [[ "$prev" == -d ]] && echo "$a" >> "$BA_T_BARRIER/names"; prev=$a; done
  touch "$BA_T_BARRIER/$$"; for i in $(seq 300); do (( $(ls "$BA_T_BARRIER" | grep -c '^[0-9]') >= 2 )) && break; sleep 0.1; done
fi
if [[ "${BA_T_RESTORE:-}" == survivor ]]; then
  sed -n 's/^.*) //p' /proc/$$/stat | cut -d' ' -f3 > "$BA_T_DIR/survivor"
  bash -c 'exec -a ba-test-survivor sleep 600' &
fi
exec "$BA_T_REAL/pg_restore" "$@"
EOF
cat > "$FAKE/date" <<'EOF'
#!/bin/bash
[[ -n "${BA_T_STAMP:-}" && "$*" == "-u +%Y%m%dT%H%M%SZ" ]] && { echo "$BA_T_STAMP"; exit 0; }
exec /usr/bin/date "$@"
EOF
cat > "$FAKE/openssl" <<'EOF'
#!/bin/bash
source "$BA_T_BIN/_hook.sh"
[[ "${BA_T_HANG:-}" == openssl && "$*" == *-salt* ]] && hang
if [[ "${BA_T_RACE:-}" == 1 && " $* " == *" -d "* ]]; then
  for a in "$@"; do [[ "$a" == *.tar.enc.partial ]] && printf 'ANOTHER BACKUP\n' > "${a%.partial}"; done
fi
exec /usr/bin/openssl "$@"
EOF
cat > "$FAKE/mv" <<'EOF'
#!/bin/bash
case "${BA_T_MV:-}" in
  noop) exit 0;;                                   # claims success, moves nothing
  term) /usr/bin/mv "$@"; rc=$?; kill -TERM $PPID; exit $rc;;   # a signal right after publication
esac
exec /usr/bin/mv "$@"
EOF
chmod 755 "$BIN"/* "$FAKE"/*

PASS_PHRASE="rehearsal-passphrase-not-a-secret"
TMPB="$WORK/tmp"; mkdir -p "$TMPB"
# runs backup.sh with a fresh OUT_DIR; extra VAR=value arguments are passed to it. Sets OUT, OUTPUT, RC.
# The script gets its own process group (setsid) and SIGINT / SIGQUIT at their default, as from a terminal
# (bash starts a background command with both ignored, and an ignored signal can never be trapped) and
# SIGPIPE at its default (python ignores it, and the exec would pass that on).
# BA_T_SCRIPT: a test copy of backup.sh instead (kill double / exit-path hooks). BA_T_OUTMODE: closed = stdout
# closed from the start, fifo = stdout into $WORK/t/fifo (a reader the test can kill); stderr then in output.
bk_start() {
  if [[ -n "${BA_T_OUTMODE:-}" ]]; then bk_start_mode "$@"; return; fi
  OUT="$WORK/out-$1"; shift; rm -rf "$WORK/t" && mkdir -p "$WORK/t" && chmod 777 "$WORK/t"
  : > "$WORK/t/calls.log"; chmod 666 "$WORK/t/calls.log"
  setsid python3 -c 'import os, signal, sys; signal.signal(signal.SIGINT, signal.SIG_DFL); signal.signal(signal.SIGQUIT, signal.SIG_DFL); signal.signal(signal.SIGPIPE, signal.SIG_DFL); os.execvp(sys.argv[1], sys.argv[1:])' \
    env -i PATH="$FAKE:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" HOME=/root TMPDIR="$TMPB" \
    PRODUCTION_DB_URL="postgresql://postgres.rugqcumiuqrjbfwpuslm@no-network.invalid:5432/postgres" \
    BACKUP_PASSPHRASE="$PASS_PHRASE" OUT_DIR="$OUT" LABEL="before-test" PG_BIN="$BIN" \
    RESTORE_PSQL="$BIN/psql -h $SOCK -p $PORT -U postgres" RESTORE_HOST="$SOCK" RESTORE_PORT="$PORT" \
    BA_T_DIR="$WORK/t" BA_T_SOCK="$SOCK" BA_T_PORT="$PORT" BA_T_REAL="$PG_BIN_REAL" BA_T_BIN="$BIN" "$@" \
    bash "${BA_T_SCRIPT:-$BACKUP}" > "$WORK/t/output" 2>&1 &
  BK=$!
}
bk_start_mode() {
  OUT="$WORK/out-$1"; shift; rm -rf "$WORK/t" && mkdir -p "$WORK/t" && chmod 777 "$WORK/t"
  : > "$WORK/t/calls.log"; chmod 666 "$WORK/t/calls.log"
  local launch=(setsid python3 -c 'import os, signal, sys; signal.signal(signal.SIGINT, signal.SIG_DFL); signal.signal(signal.SIGQUIT, signal.SIG_DFL); signal.signal(signal.SIGPIPE, signal.SIG_DFL); os.execvp(sys.argv[1], sys.argv[1:])'
    env -i PATH="$FAKE:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" HOME=/root TMPDIR="$TMPB"
    PRODUCTION_DB_URL="postgresql://postgres.rugqcumiuqrjbfwpuslm@no-network.invalid:5432/postgres"
    BACKUP_PASSPHRASE="$PASS_PHRASE" OUT_DIR="$OUT" LABEL="before-test" PG_BIN="$BIN" RESTORE_HOST="$SOCK" RESTORE_PORT="$PORT"
    BA_T_DIR="$WORK/t" BA_T_SOCK="$SOCK" BA_T_PORT="$PORT" BA_T_REAL="$PG_BIN_REAL" BA_T_BIN="$BIN" "$@" bash "${BA_T_SCRIPT:-$BACKUP}")
  if [[ "$BA_T_OUTMODE" == closed ]]; then
    "${launch[@]}" >&- 2> "$WORK/t/output" &
  else
    mkfifo "$WORK/t/fifo"; cat "$WORK/t/fifo" > "$WORK/t/stdout" & READER=$!
    "${launch[@]}" > "$WORK/t/fifo" 2> "$WORK/t/output" &
  fi
  BK=$!
}
bk_wait() {   # bounded: 120 s, then the run is killed and the case FAILS
  local i; for i in $(seq 1200); do kill -0 $BK 2>/dev/null || break; sleep 0.1; done
  if kill -0 $BK 2>/dev/null; then
    kill -KILL -- "-$BK" 2>/dev/null; fails=$((fails + 1)); echo "FAIL: backup.sh did not end within 120 s (killed)"
    # its child groups (own sessions) and its temp dir would make every later case fail too: clear them here
    for p in $(pgrep -f "$BIN/|$FAKE/|ba-test-hang-desc|ba-test-dump-desc|ba-backup-supervisor"); do kill -KILL "$p" 2>/dev/null; done
    sleep 0.3; rm -rf "${TMPB:?}"/*; drop_scratch_dbs
  fi
  wait $BK; RC=$?; OUTPUT=$(cat "$WORK/t/output")
}
bk() { bk_start "$@"; bk_wait; }
# wait for the hanging step, then send a signal ($1) to backup.sh (INT: to its whole group, like Ctrl-C)
bk_signal_at_hang() {
  local i; for i in $(seq 600); do [[ -s "$WORK/t/hang.pid" ]] && break; sleep 0.1; done
  HANGPID=$(cat "$WORK/t/hang.pid" 2>/dev/null); sleep 0.3
  if [[ "$1" == INT ]]; then kill -INT -- "-$BK"; else kill -"$1" "$BK"; fi
  T0=$(date +%s%N); bk_wait; SIGMS=$(( ($(date +%s%N) - T0) / 1000000 ))
}
# invariants after every case
after() {
  local tag=$1 plain
  sleep 0.3
  plain=$(find "$OUT" ! -type d ! -name '*.tar.enc' ! -name 'preexisting*' 2>/dev/null | wc -l)
  ck "$tag: no test process / supervisor left, no temp dir, no plaintext in OUT_DIR, restore db gone" \
    "$(live ba-test-hang-desc),$(live ba-test-dump-desc),$(live "$BIN/"),$(live "$FAKE/"),$(ls "$TMPB" | wc -l),$plain,$(scratch_dbs | wc -l),$(live ba-test-stubborn),$(live ba-test-survivor),$(live ba-backup-supervisor),$(live ba-test-sleepq)" \
    "0,0,0,0,0,0,0,0,0,0,0"
}
has() { grep -c -- "$1" <<<"$OUTPUT"; }
scratch_dbs() { "${Q[@]}" -d postgres -c "select datname from pg_database where datname like 'ba\_prod\_restore\_%' order by 1"; }
drop_scratch_dbs() { local d; for d in $(scratch_dbs); do "${Q[@]}" -d postgres -c "drop database \"$d\" with (force)" >/dev/null; done; }

echo "-- B1 success (case 3.1)"
bk ok
ck "exit 0, OK line, self-test passed, no NOTE / CLEANUP" "$RC,$(has '^OK: Production backup'),$(has 'PASS: child-process control verified'),$(has '^NOTE:'),$(has '^CLEANUP')" "0,1,1,0,0"
enc=$(ls "$OUT"/*.tar.enc 2>/dev/null)
ck "OUT_DIR holds exactly one file, the .tar.enc, mode 600 (no .state.tsv, no other file)" "$(ls -A "$OUT" | wc -l),$(stat -c %a "$enc"),$(ls -A "$OUT" | grep -vc '\.tar\.enc$')" "1,600,0"
ck "no temporary file or directory left in TMPDIR after a normal run" "$(find "$TMPB" -mindepth 1 | wc -l)" 0
ck "the throw-away database was dropped by the run itself" "$(scratch_dbs | wc -l)" 0
ck "restore target checked first (local socket), no PG* variable ever reached a database tool" "$(has '^PASS: restore target = local scratch server'),$(grep -c 'PG env leaked' "$WORK/t/calls.log")" "1,0"
mkdir -p "$WORK/check"
BACKUP_PASSPHRASE="$PASS_PHRASE" openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:BACKUP_PASSPHRASE -in "$enc" | tar -C "$WORK/check" -xf -
ck "it decrypts, and pg_restore --list reads the dump inside" "$("$PG_BIN_REAL/pg_restore" --list "$WORK"/check/*.dump >/dev/null 2>&1; echo $?)" 0
ck "every step went through the doubles (source psql, pg_dump, pg_restore)" "$(grep -c 'psql source' "$WORK/t/calls.log" | awk '{print ($1 > 0)}'),$(grep -c '^pg_dump' "$WORK/t/calls.log"),$(grep -c '^pg_restore' "$WORK/t/calls.log")" "1,1,1"
after B1

echo "-- B2 pg_dump leaves a descendant that CAN be terminated: removed, backup still valid"
bk desc BA_T_DUMP=leave-descendant
ck "exit 0 and OK" "$RC,$(has '^OK: Production backup')" "0,1"
after B2

echo "-- B3 no overwrite: the target already exists (case 1.1)"
mkdir -p "$WORK/out-exists"; chmod 700 "$WORK/out-exists"
printf 'EXISTING BACKUP\n' > "$WORK/out-exists/production-before-test-20260101T000000Z.tar.enc"
before=$(sha256sum < "$WORK/out-exists/production-before-test-20260101T000000Z.tar.enc"); ino=$(stat -c %i "$WORK/out-exists/production-before-test-20260101T000000Z.tar.enc")
bk exists BA_T_STAMP=20260101T000000Z
ck "exit 1, 'already exists: not replaced. Nothing was dumped', pg_dump never called" "$RC,$(has 'already exists: not replaced. Nothing was dumped'),$(grep -c '^pg_dump' "$WORK/t/calls.log")" "1,1,0"
ck "the existing file is unchanged (same content, same inode)" "$(sha256sum < "$OUT/production-before-test-20260101T000000Z.tar.enc"),$(stat -c %i "$OUT/production-before-test-20260101T000000Z.tar.enc")" "$before,$ino"
after B3

echo "-- B4 a leftover .partial (case 1.3)"
mkdir -p "$WORK/out-partial"; printf 'LEFTOVER\n' > "$WORK/out-partial/production-before-test-20260101T000000Z.tar.enc.partial"
bk partial BA_T_STAMP=20260101T000000Z
ck "exit 1, 'left over', nothing dumped, the .partial kept for the owner" "$RC,$(has 'left over from an interrupted run'),$(grep -c '^pg_dump' "$WORK/t/calls.log"),$(cat "$OUT"/*.partial)" "1,1,0,LEFTOVER"
rm -f "$OUT"/*.partial
after B4

echo "-- B5 another file appears at the target during the run (case 1.2)"
bk race BA_T_RACE=1
f=$(ls "$OUT"/*.tar.enc)
ck "exit 1, 'the existing backup was not replaced', CLEANUP, the other file intact, no .partial" "$RC,$(has 'the existing backup was not replaced'),$(has '^CLEANUP:'),$(cat "$f"),$(ls "$OUT" | grep -c partial)" "1,1,1,ANOTHER BACKUP,0"
rm -f "$f"
after B5

echo "-- B6 mv claims success but moves nothing (case 1.4)"
bk mvnoop BA_T_MV=noop
ck "exit 1, stopped, no .tar.enc, no .partial" "$RC,$(has 'the existing backup was not replaced'),$(ls "$OUT" | grep -c 'tar.enc')" "1,1,0"
after B6

echo "-- B7 no unencrypted copy of the state: a pre-existing <label>.state.tsv (symlink) is never written or followed"
mkdir -p "$WORK/out-st"; chmod 700 "$WORK/out-st"
printf 'SENTINEL\n' > "$WORK/sentinel"; ln -s "$WORK/sentinel" "$WORK/out-st/before-test.state.tsv"
sentinel_before=$(sha256sum < "$WORK/sentinel")
bk st
ck "exit 0, OK, the symlink and its target are untouched" "$RC,$(has '^OK: Production backup'),$(readlink "$OUT/before-test.state.tsv"),$(sha256sum < "$WORK/sentinel")" "0,1,$WORK/sentinel,$sentinel_before"
ck "only the .tar.enc was added (the state lives inside the encrypted bundle)" "$(ls -A "$OUT" | grep -vc '^before-test\.state\.tsv$'),$(ls "$OUT"/*.tar.enc | wc -l)" "1,1"
f=$(ls "$OUT"/*.tar.enc)
ck "the state file is inside the encrypted bundle" "$(BACKUP_PASSPHRASE="$PASS_PHRASE" openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:BACKUP_PASSPHRASE -in "$f" | tar -tf - | grep -c '^migration-state\.tsv$')" 1
rm -f "$OUT/before-test.state.tsv" "$WORK/sentinel"
after B7

echo "-- B8 signal right after publication (case 3.3)"
bk mvterm BA_T_MV=term
ck "exit 143, NOTE 'verified and is kept', file kept" "$RC,$(has '^NOTE: the encrypted backup'),$(has 'no backup was kept'),$(ls "$OUT"/*.tar.enc | wc -l)" "143,1,0,1"
after B8

echo "-- B9 the restore test fails (case 3.4)"
bk restorefail BA_T_RESTORE=skip
ck "exit 1, 'restore test failed', CLEANUP, nothing kept" "$RC,$(has 'the restore test failed'),$(has '^CLEANUP:'),$(ls "$OUT" | wc -l)" "1,1,1,0"
after B9

echo "-- B10 signals during every long step (cases 2.1–2.6)"
sigcase() { # tag signal want-rc extra-env...
  local tag=$1 sig=$2 want=$3; shift 3
  bk_start "$tag" "$@"; bk_signal_at_hang "$sig"
  ck "$tag: $sig → exit $want in ${SIGMS} ms, INTERRUPTED + CLEANUP, the hanging process is dead" "$RC,$(has "INTERRUPTED ($sig)"),$(has '^CLEANUP:'),$(dead "$HANGPID")" "$want,1,1,dead"
  after "$tag"
}
sigcase S1-pg_dump TERM 143 BA_T_HANG=pg_dump
sigcase S2-pg_dump-ctrl-c INT 130 BA_T_HANG=pg_dump
sigcase S3-pg_restore-runuser TERM 143 BA_T_HANG=pg_restore RESTORE_RUNAS="runuser -u postgres --"
sigcase S4-checksums TERM 143 BA_T_HANG=sums
sigcase S5-pg_restore-ignores-TERM TERM 143 BA_T_HANG=pg_restore BA_T_IGNORE_TERM=1 RESTORE_RUNAS="runuser -u postgres --"
sigcase S6-openssl HUP 129 BA_T_HANG=openssl
sigcase S7-pg_dump-quit QUIT 131 BA_T_HANG=pg_dump
sigcase S8-pg_dump-pipe PIPE 141 BA_T_HANG=pg_dump

# the kill double: a copy of backup.sh whose supervisor gets the perl kill() double of part A (one line added)
# test copies live in $WORK/scripts/production next to a link to lib.sh, with $WORK/supabase → the repository's
mkdir -p "$WORK/scripts/production"; ln -s "$HERE/lib.sh" "$WORK/scripts/production/lib.sh"; ln -s "$ROOT/supabase" "$WORK/supabase"
chmod 755 "$WORK/scripts" "$WORK/scripts/production"
KD_SCRIPT="$WORK/scripts/production/backup-killdouble.sh"; kd "$BACKUP" > "$KD_SCRIPT"
ck "the kill-double copy differs from backup.sh by exactly that one line" "$(diff "$BACKUP" "$KD_SCRIPT" | grep -c '^[<>]'),$(diff "$BACKUP" "$KD_SCRIPT" | grep -c 'CORE::GLOBAL::kill')" "1,1"
# the exact "left behind" report: the group (with the command to stop it) and the temp dir, which must still exist
incomplete() { # tag want-rc → checks the CLEANUP INCOMPLETE report; sets G (group) and TD (temp dir)
  G=$(cat "$WORK/t/survivor" 2>/dev/null); TD=$(grep -o "temporary directory [^ ]* was NOT removed" <<<"$OUTPUT" | cut -d' ' -f3)
  sed -n '/^\(INTERRUPTED\|STOPPED\|ERROR\|CLEANUP INCOMPLETE\)/,$p' <<<"$OUTPUT" | sed 's/^/    | /'   # the report as the operator sees it
  ck "$1: exit $2, CLEANUP INCOMPLETE, never 'temporary files removed'" "$RC,$(has "^CLEANUP INCOMPLETE for 'before-test'"),$(has 'CLEANUP: temporary files removed')" "$2,1,0"
  ck "$1: the report names the group and how to stop it" "$(has "child process group $G may still be running: stop it (kill -KILL -- -$G)")" 1
  ck "$1: the temp dir is reported AND still there (not deleted under a live child), inside TMPDIR" "$([[ -n $TD && -d $TD && $TD == "$TMPB"/ba-backup-before-test.* ]] && echo kept)" kept
}
release() { # kill the surviving group(s) and remove what the script reported as left
  local p; [[ -n ${G:-} ]] && builtin kill -KILL -- "-$G" "$G" 2>/dev/null
  for p in $(pgrep -f 'ba-test-survivor|ba-test-hang-desc'); do builtin kill -KILL "$p" 2>/dev/null; done
  sleep 0.3; [[ -n ${TD:-} ]] && rm -rf "$TD"; G=""; TD=""
}

echo "-- B11 a child group that cannot be terminated (pg_dump): stop BEFORE integrity, encryption and publication"
BA_T_SCRIPT=$KD_SCRIPT; bk survivor BA_T_DUMP=survivor; BA_T_SCRIPT=""
ck "exit 1, STOPPED 'could not be terminated', no step 4, nothing encrypted or published" \
  "$RC,$(has 'STOPPED: child processes of group .* could not be terminated'),$(has '== 4\.'),$(has '^== 6\.'),$(ls "$OUT" | wc -l)" "1,1,0,0,0"
ck "the survivor really survived the script (the double worked)" "$(live ba-test-survivor)" 1
incomplete B11 1
ck "B11: 'No backup was kept', no database left to report" "$(has "^No backup was kept for 'before-test'"),$(has 'throw-away database')" "1,0"
release
after B11

echo "-- B13 a child group that cannot be terminated during the restore: the database it uses is NOT dropped"
BA_T_SCRIPT=$KD_SCRIPT; bk survivor-restore BA_T_RESTORE=survivor; BA_T_SCRIPT=""
incomplete B13 1
ck "B13: the report names the throw-away database, which still exists" \
  "$(has 'throw-away database ba_prod_restore_[0-9]*_[0-9]*_[0-9a-f]* on the local scratch server was NOT dropped'),$(scratch_dbs | wc -l)" "1,1"
ck "B13: nothing encrypted or published" "$(ls "$OUT" | wc -l)" 0
release; drop_scratch_dbs
after B13

echo "-- B14 a signal, then the child cannot be terminated: bounded, and the exact list of what is left"
BA_T_SCRIPT=$KD_SCRIPT; bk_start unkillable-signal BA_T_HANG=pg_dump BA_T_UNKILLABLE=1; bk_signal_at_hang TERM; BA_T_SCRIPT=""
ck "B14: exit 143 within 20 s (no indefinite wait), INTERRUPTED, one ERROR (the cleanup's stop of the group)" \
  "$RC,$(( SIGMS < 20000 )),$(has 'INTERRUPTED (TERM)'),$(has '^ERROR: child processes of group .* could not be terminated')" "143,1,1,1"
incomplete B14 143
ck "B14: the hanging process really is still alive (nothing was faked away)" "$(dead "$HANGPID")" "alive(S)"
release
after B14

echo "-- B15 the restore database no longer carries this run's tag: never dropped (only what this run created)"
bk_start foreign BA_T_HANG=pg_restore
for i in $(seq 600); do [[ -s "$WORK/t/hang.pid" ]] && break; sleep 0.1; done
RDB=$(scratch_dbs); "${Q[@]}" -d postgres -c "comment on database \"$RDB\" is 'someone else'" >/dev/null
bk_signal_at_hang TERM
ck "B15: exit 143, CLEANUP INCOMPLETE, 'does not carry this run's tag: left untouched'" \
  "$RC,$(has '^CLEANUP INCOMPLETE'),$(has "does not carry this run's tag: left untouched"),$(has 'CLEANUP: temporary files removed')" "143,1,1,0"
ck "B15: that database still exists; the temp dir was removed (no child was left)" \
  "$(scratch_dbs),$(ls "$TMPB" | wc -l)" "$RDB,0"
drop_scratch_dbs
after B15

echo "-- B16 FORCE ends sessions of the throw-away database only: a session on another database is untouched"
bk_start force BA_T_HANG=pg_restore
for i in $(seq 600); do [[ -s "$WORK/t/hang.pid" ]] && break; sleep 0.1; done
RDB=$(scratch_dbs)
"${Q[@]}" -d "$RDB" -c "select pg_sleep(600)" >/dev/null 2>&1 & S_IN=$!
"${Q[@]}" -d prodlike -c "select pg_sleep(600)" >/dev/null 2>&1 & S_OUT=$!
for i in $(seq 50); do [[ "$("${Q[@]}" -d postgres -c "select count(*) from pg_stat_activity where query = 'select pg_sleep(600)'")" == 2 ]] && break; sleep 0.1; done
ck "B16: both sessions are really open before the signal" "$("${Q[@]}" -d postgres -c "select string_agg(datname, ',' order by datname = 'prodlike') from pg_stat_activity where query = 'select pg_sleep(600)'")" "$RDB,prodlike"
bk_signal_at_hang TERM
sleep 0.3
ck "B16: exit 143 + CLEANUP, the database is gone despite the open session" \
  "$RC,$(has '^CLEANUP: temporary files removed'),$(scratch_dbs | wc -l)" "143,1,0"
ck "B16: its session was ended, the session on 'prodlike' still runs" "$(dead "$S_IN"),$(dead "$S_OUT")" "dead,alive(S)"
builtin kill "$S_OUT" 2>/dev/null; "${Q[@]}" -d postgres -c "select pg_terminate_backend(pid) from pg_stat_activity where datname = 'prodlike' and query like 'select pg_sleep%'" >/dev/null
wait "$S_IN" "$S_OUT" 2>/dev/null
after B16

wait_dump_ended() {   # the pg_dump leader has ended: run() is now terminating what it left in its group
  local i; for i in $(seq 600); do [[ -s "$WORK/t/dump.pid" && "$(dead "$(cat "$WORK/t/dump.pid")")" == dead ]] && break; sleep 0.1; done
  sleep 1
}

echo "-- B17 (C1) INT then TERM WHILE run() is terminating a stubborn descendant: never forgotten, killed, then cleaned"
bk_start c1-stubborn BA_T_DUMP=stubborn; wait_dump_ended
ck "B17: the stubborn descendant is alive when the signals come" "$(live ba-test-stubborn)" 1
T0=$(date +%s%N); kill -INT -- "-$BK"; sleep 0.3; kill -TERM "$BK"; bk_wait; SIGMS=$(( ($(date +%s%N) - T0) / 1000000 ))
ck "B17: exit 130 (first signal) in ${SIGMS} ms, one INTERRUPTED (INT), the TERM ignored by the handler" "$RC,$(( SIGMS < 20000 )),$(has 'INTERRUPTED (INT)'),$(has 'INTERRUPTED (TERM)')" "130,1,1,0"
ck "B17: the descendant was killed BEFORE the cleanup, which then removed everything (no INCOMPLETE)" "$(live ba-test-stubborn),$(has '^CLEANUP: temporary files removed'),$(has 'CLEANUP INCOMPLETE')" "0,1,0"
after B17

echo "-- B18 (C1) same, the group cannot be terminated, more signals during the cleanup: resources kept, exact report"
BA_T_SCRIPT=$KD_SCRIPT; bk_start c1-unkillable BA_T_DUMP=survivor; BA_T_SCRIPT=""; wait_dump_ended
T0=$(date +%s%N); kill -INT -- "-$BK"; sleep 0.3; kill -TERM "$BK"
sleep 7; kill -HUP "$BK" 2>/dev/null; kill -QUIT "$BK" 2>/dev/null; kill -TERM "$BK" 2>/dev/null   # during the cleanup
bk_wait; SIGMS=$(( ($(date +%s%N) - T0) / 1000000 ))
ck "B18: exit 130 within 30 s (${SIGMS} ms), one INTERRUPTED, no 'temporary files removed'" "$RC,$(( SIGMS < 30000 )),$(has 'INTERRUPTED'),$(has 'CLEANUP: temporary files removed')" "130,1,1,0"
incomplete B18 130
ck "B18: the survivor really is alive (nothing was faked away)" "$(live ba-test-survivor)" 1
release
after B18

echo "-- B19 the self-test group cannot be terminated: stop before any connection, report it, keep the temp dir"
BA_T_SCRIPT=$KD_SCRIPT; bk selftest BA_T_KILL_SELFTEST=1; BA_T_SCRIPT=""
G=$(grep -o 'child process group [0-9]* may still' <<<"$OUTPUT" | cut -d' ' -f4); TD=$(grep -o "temporary directory [^ ]* was NOT removed" <<<"$OUTPUT" | cut -d' ' -f3)
ck "B19: exit 1, 'cannot verify child-process control', no database tool called" "$RC,$(has 'cannot verify child-process control'),$(wc -l < "$WORK/t/calls.log")" "1,1,0"
ck "B19: CLEANUP INCOMPLETE names the self-test group ('sleep 30', still alive) and keeps the temp dir" \
  "$(has '^CLEANUP INCOMPLETE'),$(tr '\0' ' ' < "/proc/$G/cmdline" 2>/dev/null),$([[ -n $TD && -d $TD ]] && echo kept)" "1,sleep 30 ,kept"
release
after B19

echo "-- B20 (I1) the restore target cannot be redirected: every attempt is refused BEFORE any connection"
refuse() { # tag expected-message VAR=value...
  local tag=$1 msg=$2; shift 2
  bk "refuse-$tag" "$@"
  ck "B20 $tag: exit 1, '$msg', no database tool called, nothing written" "$RC,$(has "$msg"),$(wc -l < "$WORK/t/calls.log"),$(ls -A "$OUT" 2>/dev/null | wc -l)" "1,1,0,0"
  after "B20-$tag"
}
refuse combined-option "RESTORE_PSQL is not accepted as a command" RESTORE_PSQL="$BIN/psql -h $SOCK -p $PORT -U postgres -Xh evil.invalid"
refuse other-program "RESTORE_PSQL is not accepted as a command" RESTORE_PSQL="ssh evil.invalid $BIN/psql -h $SOCK -p $PORT -U postgres"
refuse conninfo "RESTORE_PSQL is not accepted as a command" RESTORE_PSQL="$BIN/psql host=evil.invalid -h $SOCK -p $PORT -U postgres"
refuse no-host "RESTORE_HOST is required" RESTORE_HOST= RESTORE_PSQL=
refuse tcp-host "RESTORE_HOST must be an absolute directory" RESTORE_HOST=evil.invalid RESTORE_PSQL=
refuse port-option "RESTORE_PORT must be a port number" RESTORE_PORT="$PORT -h evil.invalid" RESTORE_PSQL=
refuse wrong-port "no unix socket .s.PGSQL.1 in RESTORE_HOST" RESTORE_PORT=1 RESTORE_PSQL=
refuse user-option "RESTORE_USER has unexpected characters" RESTORE_USER="postgres -h evil.invalid" RESTORE_PSQL=
refuse runas-sudo 'RESTORE_RUNAS may only be' RESTORE_RUNAS="sudo -E"
refuse runas-env 'RESTORE_RUNAS may only be' RESTORE_RUNAS="runuser -u postgres -- env PGHOST=evil.invalid"
refuse pg-bin-relative "PG_BIN must be an absolute directory" PG_BIN=bin

echo "-- B21 (I1) PG* variables that would redirect connections are removed: the backup still uses only the local socket"
printf '[evil]\nhostaddr=192.0.2.1\nport=1\n' > "$WORK/evil-service.conf"
bk pgenv PGHOST=evil.invalid PGHOSTADDR=192.0.2.1 PGPORT=1 PGSERVICE=evil PGSERVICEFILE="$WORK/evil-service.conf" PGSYSCONFDIR="$WORK" \
  PGDATABASE=evil PGUSER=evil PGOPTIONS='-c default_transaction_read_only=off' PGSSLMODE=require PGTARGETSESSIONATTRS=read-write RESTORE_PSQL=
ck "B21: exit 0 and OK (with PGHOSTADDR / PGSERVICE / … set, libpq would have gone elsewhere and failed)" "$RC,$(has '^OK: Production backup')" "0,1"
ck "B21: no PG* variable reached psql / pg_dump / pg_restore" "$(grep -c 'PG env leaked' "$WORK/t/calls.log")" 0
after B21

echo "-- B22 (I1) a unix socket forwarded to TCP is refused (the server sees a TCP connection: not the local socket)"
mkdir -p "$WORK/fwd"; chmod 755 "$WORK/fwd"
cat > "$WORK/fwd.py" <<'EOF'
import os, socket, sys, threading
path, port = sys.argv[1], int(sys.argv[2])
srv = socket.socket(socket.AF_UNIX); srv.bind(path); os.chmod(path, 0o777); srv.listen(16)
def pipe(a, b):
    try:
        while True:
            d = a.recv(65536)
            if not d: break
            b.sendall(d)
    except OSError: pass
    for x in (a, b):
        try: x.shutdown(socket.SHUT_RDWR)
        except OSError: pass
while True:
    c, _ = srv.accept(); t = socket.create_connection(("127.0.0.1", port))
    for a, b in ((c, t), (t, c)): threading.Thread(target=pipe, args=(a, b), daemon=True).start()
EOF
python3 "$WORK/fwd.py" "$WORK/fwd/.s.PGSQL.$PORT" "$PORT" & FWD=$!
for i in $(seq 50); do [[ -S "$WORK/fwd/.s.PGSQL.$PORT" ]] && break; sleep 0.1; done
ck "B22: control — through the forwarder psql does reach a server, over TCP (inet_server_addr = 127.0.0.1)" \
  "$("$PG_BIN_REAL/psql" -X -tA -h "$WORK/fwd" -p "$PORT" -U postgres -d postgres -c 'select inet_server_addr()' 2>&1)" "127.0.0.1"
bk forwarded RESTORE_HOST="$WORK/fwd" RESTORE_PSQL=
ck "B22: exit 1, 'not the local scratch server', Production never contacted, nothing dumped" \
  "$RC,$(has 'the restore target is not the local scratch server'),$(grep -c 'psql source\|^pg_dump' "$WORK/t/calls.log")" "1,1,0"
kill -KILL $FWD; wait $FWD 2>/dev/null
after B22

echo "-- B23 (I2) a database with the old fixed name is never touched (no pre-drop any more)"
"${Q[@]}" -d postgres -c "create database ba_prod_restore_test" >/dev/null
"${Q[@]}" -d ba_prod_restore_test -c "create table keep(x int); insert into keep values (42)" >/dev/null
bk oldname
ck "B23: exit 0, and ba_prod_restore_test still holds its data" "$RC,$("${Q[@]}" -d ba_prod_restore_test -c 'select x from keep')" "0,42"
"${Q[@]}" -d postgres -c "drop database ba_prod_restore_test" >/dev/null
after B23

echo "-- B24 (I2) another creator takes the name first: stop, the other database is not modified, exact report"
bk collide BA_T_COLLIDE=1
RDB=$(scratch_dbs)
ck "B24: exit 1, STOPPED 'cannot create and tag', CLEANUP INCOMPLETE 'does not carry this run's tag: left untouched'" \
  "$RC,$(has 'STOPPED: cannot create and tag the throw-away database'),$(has "database $RDB on the scratch server does not carry this run's tag: left untouched")" "1,1,1"
ck "B24: the other database still exists, with ITS tag" "$("${Q[@]}" -d postgres -c "select shobj_description(oid, 'pg_database') from pg_database where datname = '$RDB'")" "another run"
ck "B24: temp dir removed (no child was left), nothing published" "$(ls "$TMPB" | wc -l),$(ls -A "$OUT" | wc -l)" "0,0"
drop_scratch_dbs
after B24

echo "-- B25 (I2) two backups at the same time: unique names, both restore at the same moment, both succeed"
mkdir -p "$WORK/barrier"; chmod 777 "$WORK/barrier"
par=()
for n in 1 2; do
  rm -rf "$WORK/tp$n"; mkdir -p "$WORK/tp$n"; chmod 777 "$WORK/tp$n"; : > "$WORK/tp$n/calls.log"; chmod 666 "$WORK/tp$n/calls.log"
  setsid env -i PATH="$FAKE:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" HOME=/root TMPDIR="$TMPB" \
    PRODUCTION_DB_URL="postgresql://postgres.rugqcumiuqrjbfwpuslm@no-network.invalid:5432/postgres" \
    BACKUP_PASSPHRASE="$PASS_PHRASE" OUT_DIR="$WORK/out-par$n" LABEL="before-test" PG_BIN="$BIN" \
    RESTORE_HOST="$SOCK" RESTORE_PORT="$PORT" BA_T_BARRIER="$WORK/barrier" \
    BA_T_DIR="$WORK/tp$n" BA_T_SOCK="$SOCK" BA_T_PORT="$PORT" BA_T_REAL="$PG_BIN_REAL" BA_T_BIN="$BIN" \
    bash "$BACKUP" > "$WORK/tp$n/output" 2>&1 & par+=($!)
done
for i in $(seq 1200); do kill -0 "${par[0]}" 2>/dev/null || kill -0 "${par[1]}" 2>/dev/null || break; sleep 0.1; done
for b in "${par[@]}"; do kill -0 "$b" 2>/dev/null && kill -KILL -- "-$b"; done
wait "${par[0]}"; R1=$?; wait "${par[1]}"; R2=$?
ck "B25: both runs exit 0 with OK" "$R1,$R2,$(grep -c '^OK: Production backup' "$WORK/tp1/output"),$(grep -c '^OK: Production backup' "$WORK/tp2/output")" "0,0,1,1"
ck "B25: both were restoring at the same moment, into two different databases" "$(ls "$WORK/barrier" | grep -c '^[0-9]'),$(sort -u "$WORK/barrier/names" | wc -l)" "2,2"
ck "B25: one encrypted backup each" "$(ls "$WORK/out-par1"/*.tar.enc | wc -l),$(ls "$WORK/out-par2"/*.tar.enc | wc -l)" "1,1"
OUT="$WORK/out-par1"; after B25

echo "-- B26 (item 3) a signal while a SHORT foreground query runs (the Staging-marker check): handled at once"
sigcase S9-marker-query TERM 143 BA_T_HANG=marker
sigcase S10-marker-query-ctrl-c INT 130 BA_T_HANG=marker
ck "B26: every Production session was opened read-only and bounded (statement / lock / idle timeouts, client check)" \
  "$(grep '^psql source' "$WORK/t/calls.log" | grep -vc 'default_transaction_read_only=on.*statement_timeout=60s.*lock_timeout=30s.*idle_in_transaction_session_timeout=120s.*client_connection_check_interval=2s')" 0

echo "-- B27 (item 3) a signal while a REAL query runs on the server: the database session is ended too"
sess() { "${Q[@]}" -d postgres -c "select count(*) from pg_stat_activity where query like 'select ''ba-test-sleepq''%'"; }
# control: a psql killed mid-query WITHOUT the client check leaves its session running on the server
PGOPTIONS='-c statement_timeout=60s' "$PG_BIN_REAL/psql" -X -q -h "$SOCK" -p "$PORT" -U postgres -d prodlike -c "select 'ba-test-sleepq', pg_sleep(600)" >/dev/null 2>&1 & CP=$!
for i in $(seq 50); do [[ "$(sess)" == 1 ]] && break; sleep 0.1; done
builtin kill -TERM $CP; wait $CP 2>/dev/null; sleep 4
ck "B27 control: without client_connection_check_interval the server session outlives its killed psql" "$(sess)" 1
"${Q[@]}" -d postgres -c "select pg_terminate_backend(pid) from pg_stat_activity where query like 'select ''ba-test-sleepq''%'" >/dev/null
for i in $(seq 50); do [[ "$(sess)" == 0 ]] && break; sleep 0.1; done
bk_start sleepq BA_T_SLEEPQ=marker
for i in $(seq 600); do [[ "$(sess)" == 1 ]] && break; sleep 0.1; done
ck "B27: the query is really running on the server when the signal comes" "$(sess)" 1
T0=$(date +%s%N); builtin kill -TERM "$BK"; bk_wait; SIGMS=$(( ($(date +%s%N) - T0) / 1000000 ))
for i in $(seq 100); do [[ "$(sess)" == 0 ]] && break; sleep 0.1; done
ck "B27: exit 143 in ${SIGMS} ms, INTERRUPTED + CLEANUP, and the server session is gone (≤ 10 s, not 600 s)" \
  "$RC,$(( SIGMS < 10000 )),$(has 'INTERRUPTED (TERM)'),$(has '^CLEANUP:'),$(sess)" "143,1,1,1,0"
after B27

echo "-- B28 (item 4) SIGQUIT / SIGPIPE with stdout closed or its reader gone: cleanup done, report on stderr"
BA_T_OUTMODE=closed; bk_start quit-closed BA_T_HANG=pg_dump; bk_signal_at_hang QUIT; BA_T_OUTMODE=""
ck "B28 stdout closed from the start + QUIT: exit 131, INTERRUPTED (QUIT) + CLEANUP on stderr, hanging process dead" \
  "$RC,$(has 'INTERRUPTED (QUIT)'),$(has '^CLEANUP: temporary files removed'),$(dead "$HANGPID")" "131,1,1,dead"
after B28-quit-closed
BA_T_OUTMODE=fifo; bk_start pipe-reader-gone BA_T_HANG=pg_dump BA_T_HANG_SECS=3; BA_T_OUTMODE=""
for i in $(seq 600); do [[ -s "$WORK/t/hang.pid" ]] && break; sleep 0.1; done
builtin kill -KILL $READER; wait $READER 2>/dev/null; bk_wait
ck "B28 stdout reader killed, then the script writes: SIGPIPE → exit 141, INTERRUPTED (PIPE) + CLEANUP on stderr" \
  "$RC,$(has 'INTERRUPTED (PIPE)'),$(has '^CLEANUP: temporary files removed')" "141,1,1"
after B28-pipe
BA_T_OUTMODE=fifo; bk_start quit-reader-gone BA_T_HANG=pg_dump; BA_T_OUTMODE=""
for i in $(seq 600); do [[ -s "$WORK/t/hang.pid" ]] && break; sleep 0.1; done
builtin kill -KILL $READER; wait $READER 2>/dev/null; bk_signal_at_hang QUIT
ck "B28 stdout reader gone + QUIT: exit 131, INTERRUPTED (QUIT) + CLEANUP still reported (on stderr)" \
  "$RC,$(has 'INTERRUPTED (QUIT)'),$(has '^CLEANUP: temporary files removed'),$(dead "$HANGPID")" "131,1,1,dead"
after B28-quit-pipe
# the same while a query whose stderr is silenced (2>/dev/null) runs: a handler runs with the redirections of
# the command it interrupted, so the report must go to the ORIGINAL stderr (fd 4), not to the current fd 2
BA_T_OUTMODE=fifo; bk_start quit-quiet-query BA_T_HANG=localcheck; BA_T_OUTMODE=""
for i in $(seq 600); do [[ -s "$WORK/t/hang.pid" ]] && break; sleep 0.1; done
builtin kill -KILL $READER; wait $READER 2>/dev/null; bk_signal_at_hang QUIT
ck "B28 stdout reader gone + QUIT during a query run with 2>/dev/null: exit 131, report on the original stderr" \
  "$RC,$(has 'INTERRUPTED (QUIT)'),$(has '^CLEANUP: temporary files removed'),$(dead "$HANGPID")" "131,1,1,dead"
after B28-quit-quiet-query

echo "-- B29 (item 1) signals at every point of the exit path: exactly ONE complete cleanup"
# test copy: a hook at each point sends a burst of signals (HUP INT QUIT PIPE TERM …) to the script itself;
# "unplanned-…" also makes the script exit unexpectedly (exit 7) after step 1, so the EXIT trap is the way in
HK_SCRIPT="$WORK/scripts/production/backup-hooks.sh"
python3 - "$BACKUP" "$HK_SCRIPT" <<'EOF'
import sys
out = []; inc = False; trapped = False
for l in open(sys.argv[1]).read().split("\n"):
    if l.startswith("finish() { trap "):
        l = l.replace("finish() { ", "finish() { ba_t_hook finish; ", 1)
    out.append(l)
    if l == "MAIN_PID=$BASHPID":
        out.append('ba_t_hook() { [[ "${BA_T_HOOK:-}" == "$1" || "${BA_T_HOOK:-}" == "unplanned-$1" ]] || return 0; [[ "$BASHPID" == "$MAIN_PID" && -z "${ba_t_fired:-}" ]] || return 0; ba_t_fired=1; ( for s in HUP INT QUIT PIPE TERM TERM INT HUP QUIT; do builtin kill -s "$s" "$MAIN_PID"; done ); }')
    elif l == "cleanup() {":
        out.append("ba_t_hook cleanup-entry"); inc = True
    elif inc and l.strip().startswith("(( in_cleanup++ ))"):
        out.append("ba_t_hook cleanup-guarded")
    elif inc and not trapped and l.strip() == "trap '' INT TERM HUP QUIT PIPE":
        out.append("ba_t_hook cleanup-trapped"); trapped = True
    elif l == 'echo "== 2. Live facts (read-only)"':
        out.append('[[ "${BA_T_HOOK:-}" == unplanned-* ]] && exit 7')
open(sys.argv[2], "w").write("\n".join(out))
EOF
ck "the hooks copy: 5 lines added, 1 changed (finish), nothing else" "$(diff "$BACKUP" "$HK_SCRIPT" | grep -c '^>'),$(diff "$BACKUP" "$HK_SCRIPT" | grep -c '^<')" "6,1"
xcase() { # tag hook want-rc want-interrupted extra-env...
  local tag=$1 hook=$2 want=$3 wi=$4; shift 4
  BA_T_SCRIPT=$HK_SCRIPT; bk "x-$tag" BA_T_HOOK="$hook" "$@"; BA_T_SCRIPT=""
  local cl; cl=$(has '^CLEANUP')
  ck "B29 $tag: exit $want, INTERRUPTED $wi time(s), exactly one CLEANUP line (complete: temporary files removed)" \
    "$([[ $RC =~ ^($want)$ ]] && echo ok || echo "rc=$RC"),$(has '^INTERRUPTED'),$cl,$(has '^CLEANUP: temporary files removed'),$(has 'CLEANUP INCOMPLETE')" "ok,$wi,1,1,0"
  after "B29-$tag"
}
xcase finish-entry finish '129|130|131|141|143' 1 BA_T_RESTORE=skip            # stop → finish → burst BEFORE its trap ''
xcase finish-cleanup-entry cleanup-entry 1 0 BA_T_RESTORE=skip                  # finish has already ignored them
xcase exit-trap-entry unplanned-cleanup-entry '129|130|131|141|143' 1           # EXIT trap → cleanup, burst before its guard
xcase exit-trap-guarded unplanned-cleanup-guarded 7 0                           # after the guard, before trap '': ignored by the handler
xcase exit-trap-trapped unplanned-cleanup-trapped 7 0                           # after trap '': ignored


echo "-- B12 /proc unreadable: backup.sh stops before connecting anywhere"
OUT="$WORK/out-noproc"; : > "$WORK/t/calls.log"
OUTPUT=$(unshare -m bash -c 'mount -t tmpfs none /proc
  env -i PATH="'"$FAKE"':/usr/sbin:/usr/bin:/sbin:/bin" HOME=/root TMPDIR="'"$TMPB"'" PRODUCTION_DB_URL="postgresql://postgres.rugqcumiuqrjbfwpuslm@no-network.invalid:5432/postgres" \
    BACKUP_PASSPHRASE=x OUT_DIR="'"$OUT"'" LABEL=before-test PG_BIN="'"$BIN"'" RESTORE_HOST="'"$SOCK"'" RESTORE_PORT='"$PORT"' BA_T_DIR="'"$WORK"'/t" bash "'"$BACKUP"'"' 2>&1); RC=$?
ck "exit 1, 'cannot verify child-process control', no database tool ever called" "$RC,$(has 'cannot verify child-process control'),$(wc -l < "$WORK/t/calls.log")" "1,1,0"
after B12

echo "== external processes (another user's own group, and one in this script's group): never touched"
ck "external postgres-user process and same-group process still alive" "$(st "$EXT_PG"),$(st "$EXT_SAME")" "S,S"

echo
echo "== RESULT: $pass passed, $fails failed, $skips skipped"
[[ $fails -eq 0 ]]
