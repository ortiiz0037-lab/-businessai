import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')
const migrateYml = read('../../.github/workflows/production-migrate.yml')
const inspectYml = read('../../.github/workflows/production-inspect.yml')
const backupYml = read('../../.github/workflows/production-backup-proof.yml')
const lib = read('../scripts/production/lib.sh')
const bash = (script: string) => execFileSync('bash', ['-c', `source scripts/production/lib.sh; ${script}`], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8' }).trim()

describe('Production procedure (scripts/production)', () => {
  it('pins the Production project in code and refuses Staging or any other project', () => {
    expect(lib).toContain('PRODUCTION_REF=rugqcumiuqrjbfwpuslm')
    const g = (u: string) => bash(`strict_production_url '${u}' >/dev/null && echo accept || echo refuse`)
    expect(g('postgresql://postgres.rugqcumiuqrjbfwpuslm:x@aws-0-us-east-1.pooler.supabase.com:5432/postgres')).toBe('accept')
    expect(g('postgresql://postgres:x@db.rugqcumiuqrjbfwpuslm.supabase.co:5432/postgres')).toBe('accept')
    expect(g('postgresql://postgres.wbfpvxptoujgvflljasc:x@aws-0-us-east-1.pooler.supabase.com:5432/postgres')).toBe('refuse')
    expect(g('postgresql://postgres.other:x@host/db?ref=rugqcumiuqrjbfwpuslm')).toBe('refuse')
  })
  it('the order is the Staging ORDER from 0005 (39) then phase 3 (8): phase 1 first, 0053 after 0045, 0052 last', () => {
    const order = bash('prod_order').split('\n')
    expect(order).toHaveLength(47)
    expect(new Set(order).size).toBe(47)
    expect(order.slice(0, 5).join(' ')).toBe(bash('echo $PHASE1'))
    expect(order[38]).toBe('0045_platform_stabilization')
    expect(order.slice(39).join(' ')).toBe(bash('echo $PHASE3'))
    expect(order.slice(39)).toEqual(['0053_definer_helper_scope', '0046_assistant_action_kinds', '0047_assistant_writes', '0048_scheduler',
      '0049_assistant_operations', '0050_scheduler_controls', '0051_inventory_ledger', '0052_mfa'])
    expect(bash('prod_phase 0005_security_baseline; prod_phase 0010_billing; prod_phase 0045_platform_stabilization; prod_phase 0053_definer_helper_scope; prod_phase 0052_mfa').split('\n'))
      .toEqual(['1', '2', '2', '3', '3'])
    for (const m of order) expect(() => read(`../supabase/migrations/${m}.sql`)).not.toThrow()
  })
  it('membership checks never pipe prod_order into grep -q (SIGPIPE under pipefail would refuse valid migrations)', () => {
    for (const f of ['../scripts/production/migrate.sh', '../../.github/workflows/production-migrate.yml', '../scripts/production/inspect.sh', '../scripts/production/lib.sh']) {
      expect(read(f)).not.toMatch(/prod_order\s*\|\s*grep -q/)
    }
    expect(bash('MODE=plan TARGET=0010_billing PRODUCTION_DB_URL=postgresql://postgres.rugqcumiuqrjbfwpuslm:x@db.invalid:1/x bash scripts/production/migrate.sh 2>&1 || true'))
      .toMatch(/is phase 2: it needs the owner's decision/)
  })
  it('phase 3 needs its own approval, and 0052 the confirmation that the deployed app asks for the second factor', () => {
    const run = (env: string) => bash(`${env} MODE=plan PRODUCTION_DB_URL=postgresql://postgres.rugqcumiuqrjbfwpuslm:x@db.invalid:1/x bash scripts/production/migrate.sh 2>&1 || true`)
    expect(run('TARGET=0053_definer_helper_scope')).toMatch(/is phase 3: it needs the owner's decision/)
    expect(run('TARGET=0053_definer_helper_scope PHASE2_DECISION=a')).toMatch(/PHASE3_APPROVED/)
    expect(run('TARGET=0052_mfa PHASE2_DECISION=a PHASE3_APPROVED=yes')).toMatch(/MFA_APP_READY/)
    expect(run('TARGET=0052_mfa PHASE2_DECISION=a PHASE3_APPROVED=yes MFA_APP_READY=yes')).not.toMatch(/MFA_APP_READY = yes:/)
    expect(migrateYml).toContain('PHASE3_APPROVED: ${{ vars.PRODUCTION_PHASE3_APPROVED }}')
    expect(migrateYml).toContain('MFA_APP_READY: ${{ vars.PRODUCTION_MFA_APP_READY }}')
    expect(bash('for m in $PHASE3; do echo "$m=${KINDS_AFTER[$m]}"; done').split('\n')).toEqual([
      '0053_definer_helper_scope=', '0046_assistant_action_kinds=6', '0047_assistant_writes=11', '0048_scheduler=11',
      '0049_assistant_operations=19', '0050_scheduler_controls=19', '0051_inventory_ledger=19', '0052_mfa=19'])
  })
  it('the state inspector has one row for every migration of the order; phase-3 queries are read-only and print no counts', () => {
    const state = read('../supabase/inspect/inspect_migration_state.sql')
    for (const m of bash('prod_order').split('\n')) expect(state).toContain(`'${m}'`)
    // 0046 drops assistant_actions_kind_check, 0052 adds ba_mfa_required: the 0040 / 0041 / 0005 rows account for both
    expect(state).toMatch(/k_assistant_finance or k_action_kinds_fk/)
    expect(state).toMatch(/policyname <> 'ba_mfa_required'/)
    for (const f of ['inspect_catalog_snapshot.sql', 'inspect_mfa_factors.sql']) {
      const sql = read(`../supabase/inspect/${f}`).split('\n').filter((l) => !l.trim().startsWith('--')).join('\n')
      expect(sql).not.toMatch(/\b(insert|update|delete|alter|create|drop|grant|truncate)\b/i)
    }
    const inspect = read('../scripts/production/inspect.sh')
    expect(inspect).toContain('inspect_mfa_factors.sql')
    expect(inspect).toContain('inspect_catalog_snapshot.sql')
  })
  it('the catalog snapshot knows exactly the public tables the repository migrations create', () => {
    const files = execFileSync('ls', [new URL('../supabase/migrations', import.meta.url).pathname], { encoding: 'utf8' }).trim().split('\n')
    const created = new Set<string>()
    for (const f of files) for (const m of read(`../supabase/migrations/${f}`).matchAll(/create table (?:if not exists )?public\.([a-z_0-9]+)/gi)) created.add(m[1].toLowerCase())
    const sql = read('../supabase/inspect/inspect_catalog_snapshot.sql')
    const known = [...sql.slice(sql.indexOf('unnest(array['), sql.indexOf(']::text[]')).matchAll(/'([a-z_0-9]+)'/g)].map((m) => m[1])
    expect(new Set(known)).toEqual(created)
  })
  it('the next migration is the first not applied; anything else stops', () => {
    const rows = (applied: number, extra = '') => bash(`{ echo '0001–0004 base schema|applied'; i=0; for m in $(prod_order); do i=$((i+1)); [ $i -le ${applied} ] && s=applied || s='not applied'; echo "$m|$s"; done; echo 'staging bookkeeping (ba_meta)|absent'; ${extra} } | next_migration || true`)
    expect(rows(0)).toBe('0005_security_baseline')
    expect(rows(5)).toBe('0010_billing')
    expect(rows(39)).toBe('0053_definer_helper_scope')
    expect(rows(40)).toBe('0046_assistant_action_kinds')
    expect(rows(46)).toBe('0052_mfa')
    expect(rows(47)).toBe('none')
    expect(rows(3, "echo '0011_usage_limits|applied';")).toMatch(/^STOP/)
    expect(rows(3, "echo '0010_billing|PARTIAL — review';")).toMatch(/^STOP/)
    expect(bash(`{ echo '0001–0004 base schema|applied'; echo 'staging bookkeeping (ba_meta)|present (staging?)'; } | next_migration || true`)).toMatch(/^STOP/)
  })
  it('every Production run waits for the owner in the protected Environment, one migration per label', () => {
    for (const yml of [migrateYml, inspectYml, backupYml]) {
      expect(yml).toContain('environment: production')
      expect(yml).toContain('environments/production')
      expect(yml).toContain('select(.type == "required_reviewers")')
      expect(yml).toContain('needs: protection')
      expect(yml).not.toMatch(/workflow_dispatch|push:|schedule:/)
      const code = yml.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')
      expect(code).not.toMatch(/STRIPE|VERCEL_TOKEN|vercel/i)
    }
    expect(migrateYml).toContain("startsWith(github.event.label.name, 'production:migrate:')")
    expect(migrateYml).toMatch(/Backup BEFORE[\s\S]*Apply ONLY the requested migration[\s\S]*Backup AFTER/)
    expect(migrateYml).toMatch(/Plan \(read-only\)[\s\S]*Backup BEFORE/)
    expect(inspectYml).toContain("github.event.label.name == 'production:inspect'")
    expect(backupYml).toContain("github.event.label.name == 'production:backup-proof'")
  })
  it('Production secrets exist only as Environment secrets, read only by the approved Production jobs', () => {
    // Policy: PRODUCTION_DB_URL and PRODUCTION_BACKUP_PASSPHRASE are Environment secrets of "production" (required
    // reviewer). A repository-level copy or fallback (e.g. *_CI) is forbidden: GitHub cannot restrict a repository
    // secret to one workflow, branch or job, so any workflow on any branch of the repository could read it.
    // YAML is parsed with js-yaml, already installed in the project (dependency of eslint → @eslint/eslintrc)
    const yaml = createRequire(import.meta.url)('js-yaml') as { load: (s: string) => unknown }
    type Job = { environment?: unknown; needs?: unknown; steps?: unknown[]; [k: string]: unknown }
    type Workflow = { on?: unknown; true?: unknown; jobs?: Record<string, Job> }
    const dir = new URL('../../.github/workflows/', import.meta.url).pathname
    const files = execFileSync('ls', [dir], { encoding: 'utf8' }).trim().split('\n').filter((f) => /\.ya?ml$/.test(f))
    // the three Production workflows and the one job in each that may read the Production secrets
    const production: Record<string, string> = { 'production-backup-proof.yml': 'backup', 'production-inspect.yml': 'inspect', 'production-migrate.yml': 'migrate' }
    const prodSecret = /secrets\.(PRODUCTION_[A-Z_]+)/g
    for (const f of Object.keys(production)) expect(files, f).toContain(f)
    for (const f of files) {
      const raw = read(`../../.github/workflows/${f}`)
      const wf = yaml.load(raw) as Workflow
      const triggers = Object.keys((wf.on ?? wf.true ?? {}) as object)
      const jobs = Object.entries(wf.jobs ?? {})
      // no privileged PR trigger, no reusable workflow, no forwarding of every secret
      expect(triggers, f).not.toContain('pull_request_target')
      expect(triggers, f).not.toContain('workflow_call')
      expect(raw, f).not.toMatch(/secrets:\s*inherit|toJSON\(secrets\)/)
      for (const [id, job] of jobs) {
        const body = JSON.stringify(job)
        expect(typeof job.uses === 'string' && job.uses.startsWith('./'), `${f}:${id} calls a local reusable workflow`).toBe(false)
        const names = [...body.matchAll(prodSecret)].map((m) => m[1])
        // no repository-level fallback (e.g. PRODUCTION_DB_URL_CI): only the two Environment secrets exist
        for (const n of names) expect(['PRODUCTION_DB_URL', 'PRODUCTION_BACKUP_PASSPHRASE'], `${f}:${id}`).toContain(n)
        if (!names.length) continue
        // a job that reads them is exactly the authorised Production job, bound to the protected Environment and
        // started only after the protection job
        expect(production[f], `${f}:${id} reads Production secrets but is not an authorised Production job`).toBe(id)
        expect(job.environment, `${f}:${id}`).toBe('production')
        expect(job.needs, `${f}:${id}`).toBe('protection')
        // never printed or exported (values only reach the scripts through step env)
        for (const s of (job.steps ?? []) as { run?: string }[]) {
          expect(s.run ?? '', `${f}:${id}`).not.toMatch(/echo[^\n]*\$\{?(PRODUCTION_DB_URL|BACKUP_PASSPHRASE)\b|(PRODUCTION_DB_URL|BACKUP_PASSPHRASE)[^\n]*(GITHUB_ENV|GITHUB_OUTPUT)/)
        }
      }
      if (!(f in production)) continue
      // each Production workflow: the authorised job exists with environment: production + needs: protection, and the
      // protection job (no Environment, runs before the approval) never sees a Production secret
      const job = wf.jobs?.[production[f]]
      expect(job, `${f}: job ${production[f]}`).toBeDefined()
      expect(job?.environment, `${f}:${production[f]}`).toBe('production')
      expect(job?.needs, `${f}:${production[f]}`).toBe('protection')
      expect(JSON.stringify(job), `${f}:${production[f]}`).toMatch(/secrets\.PRODUCTION_DB_URL/)
      const protection = wf.jobs?.protection
      expect(protection, `${f}: protection job`).toBeDefined()
      expect(protection?.environment, `${f}:protection`).toBeUndefined()
      expect(JSON.stringify(protection), `${f}:protection`).not.toMatch(/PRODUCTION_DB_URL|PRODUCTION_BACKUP_PASSPHRASE/)
    }
  })
  it('the reinspection is read-only only; the backup proof is separate and needs real binaries', () => {
    const code = (y: string) => y.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')
    expect(code(inspectYml)).not.toMatch(/backup\.sh|pg_dump|pg_restore|initdb|migrate\.sh/)
    expect(code(backupYml)).toContain('bash scripts/production/backup.sh')
    expect(code(backupYml)).not.toMatch(/migrate\.sh|inspect\.sh/)
    for (const yml of [backupYml, migrateYml]) expect(yml).toContain('[ -x "$PGB/initdb" ]')
    expect(inspectYml).not.toContain('toJSON(secrets)')
    // the reinspection stores nothing: no artifact, no output file, no encryption key
    expect(code(inspectYml)).not.toMatch(/upload-artifact|BACKUP_PASSPHRASE|OUT_DIR/)
    const inspectSh = read('../scripts/production/inspect.sh')
    expect(inspectSh).not.toMatch(/OUT_DIR|openssl|tar -|> *"\$|>> *"\$/)
    // PASS/FAIL and BLOCKER lines only: no measured value, no company / subscription / plan counts in the log
    expect(inspectSh).not.toMatch(/got '|by_status|by_plan|echo "    \$c: /)
    expect(inspectSh).toContain('ok() { if [[ "$1" == "$2" ]]; then echo "PASS: $3"; else fail=1; echo "FAIL: $3"; fi; }')
  })
  it('only encrypted files leave the runner', () => {
    for (const yml of [migrateYml, backupYml]) {
      const paths = [...yml.matchAll(/path: (.+)/g)].map((m) => m[1])
      expect(paths.length).toBeGreaterThan(0)
      for (const p of paths) expect(p).toMatch(/\*\.enc$/)
    }
    const backup = read('../scripts/production/backup.sh')
    expect(backup).toContain('a Production backup is never kept unencrypted')
    expect(backup).toContain('a Production backup always gets a restore test')
  })
  it('backup.sh: plaintext only in a private temp dir, no overwrite, trapped signals, whole child groups', () => {
    const backup = read('../scripts/production/backup.sh')
    const code = backup.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')
    expect(code).toMatch(/^set \+m\b/m)
    expect(code).toMatch(/^umask 077\b/m)
    expect(code).toContain('work=$(mktemp -d "${TMPDIR:-/tmp}/ba-backup-$LABEL.XXXXXX")')
    expect(code).toContain('bundle="$work/production-$LABEL-$stamp.tar"')
    expect(code).not.toMatch(/work="\$OUT_DIR|bundle="\$OUT_DIR/)
    for (const t of ["trap 'cleanup $?' EXIT", "trap 'on_signal INT 130' INT", "trap 'on_signal TERM 143' TERM", "trap 'on_signal HUP 129' HUP", "trap 'on_signal QUIT 131' QUIT", "trap 'on_signal PIPE 141' PIPE"]) expect(code).toContain(t)
    // the traps are installed BEFORE the temporary directory exists
    expect(code.indexOf("trap 'cleanup $?' EXIT")).toBeLessThan(code.indexOf('work=$(mktemp -d'))
    // publication: no-replace rename, then the result is checked (never trusted), and the final file is never removed
    expect(code).toMatch(/mv -n "\$partial" "\$final"\nif \[\[ -e "\$partial" \]\] \|\| ! published; then/)
    expect(code).not.toMatch(/rm [^\n]*\$final/)
    expect(code).toMatch(/completed=1\necho "OK: Production backup[^\n]*\nfinish 0$/m)
    // every child — short queries too — runs supervised through run() / q()
    for (const c of ['run env PGOPTIONS=', 'run "${runas[@]}" "${restore_cmd[@]}"', 'run openssl enc -aes-256-cbc', 'run openssl enc -d', 'run "${RO_LONG[@]}" -c "$count_sql"', 'run "${RO_LONG[@]}" -c "$sum_sql"', 'q marker "${RO[@]}"', 'q client_version "$PG_BIN/pg_dump" --version', 'run "$PG_BIN/pg_restore" --list']) expect(code).toContain(c)
    expect(code).not.toMatch(/\$\((ro|rq) |\$\("\$\{R[OQ]\[@\]\}"|^\s*"\$\{R[OQ](_LONG)?\[@\]\}"/m)
    const dumps = code.split('\n').filter((l) => l.includes('"$PG_BIN/pg_dump" "$PRODUCTION_DB_URL"'))
    expect(dumps).toHaveLength(1)
    expect(dumps[0]).toMatch(/^run env /)
    expect(dumps[0]).toContain('--lock-wait-timeout=60s')
    // every database session is bounded and lets the server notice a client that is gone
    for (const o of ['statement_timeout=60s', 'lock_timeout=30s', 'idle_in_transaction_session_timeout=120s', 'client_connection_check_interval=2s']) expect(code).toMatch(new RegExp(`RO_SHORT='[^']*${o}`))
    expect(code).toMatch(/RO_LONG_OPTS='-c default_transaction_read_only=on -c statement_timeout=1800s/)
    expect(code).toMatch(/^RQ=\(env PGOPTIONS='-c statement_timeout=120s[^']*client_connection_check_interval=2s' PGCONNECT_TIMEOUT=10 "\$\{RQ_CONN\[@\]\}"/m)
    expect(code).toMatch(/^RO=\(env PGOPTIONS="\$RO_SHORT" PGCONNECT_TIMEOUT=15 /m)
    const block = backup.slice(backup.indexOf('# >>> process control'), backup.indexOf('# <<< process control'))
    // the supervisor: child in its own session (setsid), never reaped before its whole group is gone
    expect(block).toContain('POSIX::setsid() or POSIX::_exit(126);')
    expect(block).toMatch(/if \(\$r == 0\) \{ waitpid\(\$g, 0\);/)
    expect(block.match(/waitpid/g)).toHaveLength(1)
    // it only ever signals "-G" and its own unreaped child G
    for (const m of block.matchAll(/kill "(TERM|KILL)", ([^;]+);/g)) expect(m[2]).toMatch(/^-?\$g$/)
    // this script never signals any process itself: no kill outside the supervisor's perl code
    // (string literals removed first: the operator's report may tell a human to run "kill -KILL -- -G")
    const shell = code.replace(/SUPERVISOR='[\s\S]*?\n'\n/, '').replace(/"(?:[^"\\\n]|\\.)*"/g, '""').replace(/[ \t]#[ \t][^\n]*/g, '')
    expect(shell).toContain('stop_children')   // the replacement kept the code
    expect(shell).not.toMatch(/(^|[\s;&|({])kill\b/m)
    expect(code).toContain('coproc BA_SUP { exec -a ba-backup-supervisor perl -e "$SUPERVISOR" -- "$cin" "$cout" "$@" 3>&- 4>&-; }')
    // incomplete /proc = cannot tell = stop; a group that survives KILL = stop
    expect(block).toMatch(/\[\[ -e "\$d" \]\] && return 2/)
    expect(block).toContain('"noproc "*) stop "cannot check the child processes (/proc not fully readable)";;')
    expect(block).toContain('*) stop "child processes of group $g could not be terminated";;')
    expect(code).toContain('check_process_control || stop')
    // PERL* variables (PERL5OPT, PERL5LIB, …) are removed like PG*
    expect(code).toContain('for v in $(compgen -e); do [[ "$v" == PERL* ]] && unset "$v" 2>/dev/null; done')
    // the traps act only in the main process: a forked copy (subshell, or a child between fork and exec) never cleans up
    expect(code).toMatch(/^MAIN_PID=\$BASHPID$/m)
    // control messages: fd 3 (original stdout), stderr when that cannot be written; a closed stdout at start → stderr
    expect(code).toContain("say() { printf '%s\\n' \"$*\" >&3 2>/dev/null || printf '%s\\n' \"$*\" >&4 2>/dev/null; return 0; }")
    // fd 4 = the ORIGINAL stderr, copied without a 2>/dev/null around it (that would copy /dev/null)
    expect(code).toContain('if [[ -e /proc/self/fd/2 ]]; then exec 4>&2; else exec 4>/dev/null; fi')
    expect(code).not.toMatch(/^\s*\{ exec 4>&2; \} 2>/m)
    expect(code).toContain('{ exec 3>&1; } 2>/dev/null || { exec 3>&2; exec 1>/dev/null; }')
    expect(code).not.toMatch(/echo [^\n]*>&3/)
    for (const m of ['say "STOPPED: $*"', 'say "INTERRUPTED ($1): stopping"', `say "No backup was kept for '$LABEL'."`, 'treat the run as failed and check $OUT_DIR"']) expect(code).toContain(m)
    // one exit path: finish ignores the signals FIRST; cleanup runs once (guard, then counter) and always exits
    expect(code).toContain("finish() { trap '' INT TERM HUP QUIT PIPE; cleanup \"$1\"; }")
    expect(code).toMatch(/cleanup\(\) \{\n  \[\[ "\$BASHPID" == "\$MAIN_PID" \]\] \|\| return 0[^\n]*\n  \(\( in_cleanup\+\+ \)\) && return 0[^\n]*\n  trap '' INT TERM HUP QUIT PIPE\n/)
    expect(code).toMatch(/on_signal\(\) \{\n  trap '' INT TERM HUP QUIT PIPE[^\n]*\n  \[\[ "\$BASHPID" == "\$MAIN_PID" \]\] \|\| exit "\$2"[^\n]*\n  \(\( in_cleanup \)\) && return 0[^\n]*\n  say "INTERRUPTED \(\$1\): stopping"\n  finish "\$2"\n\}/)
    expect(code).toContain('stop() { say "STOPPED: $*"; finish 1; }')
    expect(shell).not.toMatch(/^\s*exit 0\b/m)   // the shell's only planned end is "finish 0"
    expect(code.indexOf('check_process_control || stop')).toBeLessThan(code.indexOf('== 1. Guards'))
  })
  it('backup.sh: no unencrypted state copy; supervised child groups; cleanup never removes what a live child may use', () => {
    const backup = read('../scripts/production/backup.sh')
    const code = backup.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')
    // 1A: nothing but the encrypted bundle is written to OUT_DIR
    expect(code).not.toMatch(/\$LABEL\.state|[^-]state\.tsv/)
    expect(code).not.toMatch(/cp [^\n]*\$OUT_DIR/)
    const block = backup.slice(backup.indexOf('# >>> process control'), backup.indexOf('# <<< process control'))
    const fn = (src: string, name: string) => src.slice(src.indexOf(`${name}() {`), src.indexOf('\n}', src.indexOf(`${name}() {`)))
    // the supervisor is registered at once; its fds are our own copies (the coproc's own are closed)
    const start = fn(block, 'sup_start')
    expect(start).toMatch(/coproc BA_SUP [^\n]*\n  sup_pid=\$BA_SUP_PID; cw=\$\{BA_SUP\[1\]\}; cr=\$\{BA_SUP\[0\]\}\n/)
    expect(start).toContain('exec {cw}>&- {cr}<&- {cin}<&- {cout}>&-')
    // stop_children falls back to the coproc's own variables if a signal comes before the registration
    expect(fn(block, 'stop_children')).toContain('sup_pid=${sup_pid:-${BA_SUP_PID:-}}')
    // the supervisor keeps running until it is released (EOF), so it can never vanish before it is registered
    expect(block).toContain('if ($open) { my $b; 1 while sysread(STDIN, $b, 256) }')
    expect(fn(block, 'sup_release')).toMatch(/exec \{sup_in\}>&-\n  while/)
    const cleanup = fn(code, 'cleanup')
    expect(cleanup).toContain('stop_children')
    // with a group left: no rm, no drop — only the exact list of what is left
    const orphanBranch = cleanup.slice(cleanup.indexOf('if (( ${#groups[@]} )); then'), cleanup.indexOf('  else\n'))
    expect(orphanBranch).not.toMatch(/\brm\b|drop_restore_db|drop database/)
    expect(orphanBranch).toContain('kill -KILL -- -$r')
    expect(orphanBranch).toContain('temporary directory $work was NOT removed')
    expect(orphanBranch).toContain('throw-away database $rdb on the local scratch server was NOT dropped')
    expect(cleanup.indexOf('CLEANUP INCOMPLETE')).toBeLessThan(cleanup.indexOf('CLEANUP: temporary files removed'))
    expect(cleanup).toMatch(/\(\( rc == 0 \)\) && rc=1\n/)
    expect(cleanup).toMatch(/\n  exit "\$rc"$/)
    expect(fn(code, 'on_signal')).toContain('finish "$2"')
  })
  it('backup.sh: the restore target is built from validated parts, PG* variables removed, unique tagged database', () => {
    const backup = read('../scripts/production/backup.sh')
    const code = backup.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')
    // I1: RESTORE_PSQL is never executed (only compared to the command this script builds)
    expect(code).not.toMatch(/read -r -a RQ|<<<"\$RESTORE_PSQL"|\beval\b/)
    expect(code).toContain('"$RESTORE_PSQL" != "$PG_BIN/psql -h $RESTORE_HOST -p $RESTORE_PORT -U $RESTORE_USER"')
    expect(code).toContain('RQ_CONN=("$PG_BIN/psql" -h "$RESTORE_HOST" -p "$RESTORE_PORT" -U "$RESTORE_USER")')
    expect(code).toContain('restore_cmd=("$PG_BIN/pg_restore" --no-owner --no-acl -h "$RESTORE_HOST" -p "$RESTORE_PORT" -U "$RESTORE_USER" -d "$rdb")')
    expect(code).toContain('for v in $(compgen -e); do [[ "$v" == PG[A-Z]* ]] && unset "$v" 2>/dev/null; done')
    expect(code).toContain('-S "$RESTORE_HOST/.s.PGSQL.$RESTORE_PORT"')
    expect(code).toContain("LOCAL_SQL=\"select (inet_server_addr() is null and current_setting('port') = '$RESTORE_PORT')::int\"")
    expect(code).toMatch(/\^runuser\\ -u\\ /)
    // validations come before any connection
    expect(code.indexOf('unset "$v"')).toBeLessThan(code.indexOf('check_process_control ||'))
    expect(code.indexOf('rqv v -d postgres -tA -c "$LOCAL_SQL" && [[ "$v" == 1 ]] || stop')).toBeLessThan(code.indexOf('q marker "${RO[@]}"'))
    // I2: unique name, no pre-drop, stop if it exists, tag checked before the only DROP … WITH (FORCE)
    expect(code).toMatch(/rdb="ba_prod_restore_\$\(date -u \+%Y%m%d%H%M%S\)_\$\{MAIN_PID\}_\$\(rnd 4\)"/)
    expect(code).not.toMatch(/drop database if exists \$rdb"|drop database if exists \$rdb\b(?! with)/)
    expect(code).toContain(`already exists on the scratch server: left untouched`)
    expect(code).toContain(`-c "comment on database \\"$rdb\\" is '$rdb_tag'"`)
    const force = code.split('\n').filter((l) => /with \(force\)/i.test(l))
    expect(force).toHaveLength(1)
    const drop = code.slice(code.indexOf('drop_restore_db() {'), code.indexOf('\n}', code.indexOf('drop_restore_db() {')))
    expect(drop.indexOf('rqv v -d postgres -tA -c "$LOCAL_SQL" && [[ "$v" == 1 ]] || return 1')).toBeGreaterThan(-1)
    expect(drop.indexOf('"$LOCAL_SQL"')).toBeLessThan(drop.indexOf('[[ "$v" == "$rdb_tag" ]] || return 2'))
    expect(drop.indexOf('[[ "$v" == "$rdb_tag" ]] || return 2')).toBeLessThan(drop.indexOf('with (force)'))
    // in the cleanup (signals ignored) scratch queries are bounded by timeout
    expect(code).toMatch(/rq_bounded\(\) \{ timeout -k 2 10 env PGCONNECT_TIMEOUT=5 PGOPTIONS='-c statement_timeout=8s/)
    expect(code.slice(code.indexOf('rqv() {'), code.indexOf('\n}', code.indexOf('rqv() {')))).toContain('if (( in_cleanup )); then __o=$(rq_bounded "$@" 2>/dev/null)')
  })
  it('the backup process-control rehearsal never leaves the empty network namespace', () => {
    const r = read('../scripts/production/rehearse-backup-signals.sh')
    expect(r).toContain('exec unshare -n env BA_T_NETNS=1 timeout -k 10 "${BA_T_MAX:-2400}" bash "$0"')
    // no check may pass for lack of a tool: dependencies and pgrep are verified first
    expect(r).toContain('BLOCKER: pgrep does not see a running test process')
    expect(r).toMatch(/\[\[ "\$ip_out" == "lo " \]\] \|\| \{ echo "BLOCKER/)
    expect(r).toContain('PRODUCTION_DB_URL="postgresql://postgres.rugqcumiuqrjbfwpuslm@no-network.invalid:5432/postgres"')
    expect(r).not.toMatch(/MODE=apply|migrate\.sh|run-local\.sh|supabase\.co/)
    // v7 coverage: supervisor, exit-path windows, foreground queries, SIGPIPE / SIGQUIT with stdout closed or gone
    for (const c of ['R10 during the termination', 'R11 the shell never calls kill', 'R12 the script was SIGKILLed', 'B26 (item 3)', 'B27 (item 3)', 'B28 (item 4)', 'B29 (item 1)', 'xcase exit-trap-entry unplanned-cleanup-entry']) expect(r).toContain(c)
  })
  it('phase 2 needs the owner decision; inspection is read-only', () => {
    const migrate = read('../scripts/production/migrate.sh')
    expect(migrate).toContain('PHASE2_DECISION')
    expect(migrate).toMatch(/is_phase1 "\$TARGET"/)
    const inspect = read('../scripts/production/inspect.sh')
    expect(inspect).toContain("default_transaction_read_only=on")
    expect(inspect).not.toMatch(/psql "\$PRODUCTION_DB_URL" -X -q -v ON_ERROR_STOP=1 -f/)
  })
  it('local-plan.sh (owner machine, no Actions) is read-only by construction', () => {
    const lp = read('../scripts/production/local-plan.sh')
    for (const v of ['MODE', 'CONFIRM_PRODUCTION', 'BACKUP_PASSPHRASE']) expect(lp).toContain(v)
    expect(lp).toMatch(/for v in MODE CONFIRM_PRODUCTION BACKUP_PASSPHRASE; do/)
    expect(lp).toContain('strict_production_url "$PRODUCTION_DB_URL" || exit 1')
    expect(lp).toContain('is_phase1 "$TARGET"')
    expect(lp).toContain('IFS= read -rs PRODUCTION_DB_URL')
    const code = lp.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
    expect(code.match(/MODE=\w+/g)).toEqual(['MODE=plan'])
    expect(code).not.toMatch(/backup\.sh|migrate\.sh|MODE=apply|echo "\$PRODUCTION_DB_URL|printf[^\n]*\$PRODUCTION_DB_URL/)
    const rehearsal = read('../scripts/production/rehearse-phase1.sh')
    expect(rehearsal).toContain('local-plan.sh took no backup and applied nothing')
  })
})
