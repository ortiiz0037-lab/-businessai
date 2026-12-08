#!/usr/bin/env node
/**
 * Operator tool (never run by the app): removes the two-step verification factors of ONE user who lost their
 * device, after their identity was verified (procedure: docs/MFA.md § "Recuperación"). BusinessAI has no recovery
 * codes and no second device, so this is the only way back in.
 *
 * Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment of the operator's machine (never committed,
 * never pasted in chat). DRY RUN by default: shows the user (masked e-mail) and their factors, changes nothing.
 *
 *   node scripts/ops/mfa-reset.mjs --user-id <uuid> --ticket <support ref>
 *   node scripts/ops/mfa-reset.mjs --email <address> --ticket <support ref>
 *   node scripts/ops/mfa-reset.mjs --user-id <uuid> --ticket <ref> --apply --confirm <last 6 characters of the user id>
 *
 * Prints one SUPPORT-LOG line to keep in the support record (ticket, time, operator, user id, factors removed).
 * It does not sign the user out of open sessions: those already have the factor's level until they expire.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function parseArgs(argv) {
  const a = { apply: false }
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    if (k === '--apply') a.apply = true
    else if (['--user-id', '--email', '--ticket', '--confirm'].includes(k)) a[k.slice(2)] = argv[++i]
    else a.unknown = k
  }
  const problems = []
  if (a.unknown) problems.push(`unknown argument ${a.unknown}`)
  if (!a['user-id'] === !a.email) problems.push('give exactly one of --user-id or --email')
  if (a['user-id'] && !UUID.test(a['user-id'])) problems.push('--user-id is not a UUID')
  if (!a.ticket || !/^[\w.-]{3,64}$/.test(a.ticket)) problems.push('--ticket <support reference> is required (3–64 letters, digits, . _ -)')
  if (a.apply && !a.confirm) problems.push('--apply needs --confirm <last 6 characters of the user id>')
  return { args: a, problems }
}

export const maskEmail = (e) => { const [u, d] = String(e ?? '').split('@'); return d ? `${u.slice(0, 1)}***@${d}` : '***' }

export async function mfaReset(argv, env, { fetchImpl = fetch, now = () => new Date(), log = console.log } = {}) {
  const { args, problems } = parseArgs(argv)
  const url = (env.SUPABASE_URL ?? '').replace(/\/+$/, ''), key = env.SUPABASE_SERVICE_ROLE_KEY ?? ''
  if (!url || !key) problems.push('set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY')
  if (problems.length) { for (const p of problems) log(`REFUSED: ${p}`); return 2 }
  const h = { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' }
  const call = async (path, init = {}) => {
    const r = await fetchImpl(`${url}/auth/v1/admin${path}`, { ...init, headers: h })
    let body = null; try { body = await r.json() } catch { /* empty */ }
    return { status: r.status, body }
  }

  let userId = args['user-id'], email = null
  if (!userId) {
    const want = args.email.trim().toLowerCase()
    for (let page = 1; page <= 50 && !userId; page++) {
      const r = await call(`/users?page=${page}&per_page=1000`)
      if (r.status !== 200) { log(`FAILED: listing users answered HTTP ${r.status}`); return 1 }
      const users = r.body?.users ?? []
      const hit = users.find((u) => String(u.email ?? '').toLowerCase() === want)
      if (hit) { userId = hit.id; email = hit.email }
      if (users.length < 1000) break
    }
    if (!userId) { log('FAILED: no user with that e-mail'); return 1 }
  }
  const list = await call(`/users/${userId}/factors`)
  if (list.status !== 200 || !Array.isArray(list.body)) { log(`FAILED: listing factors answered HTTP ${list.status}`); return 1 }
  const factors = list.body
  log(`user ${userId}${email ? ` (${maskEmail(email)})` : ''}: ${factors.length} factor(s)`)
  for (const f of factors) log(`  factor ${String(f.id).slice(0, 8)}… ${f.factor_type ?? 'totp'} "${String(f.friendly_name ?? '').slice(0, 40)}" ${f.status} since ${String(f.created_at ?? '').slice(0, 10)}`)
  if (!args.apply) { log('DRY RUN: nothing changed. Re-run with --apply --confirm <last 6 characters of the user id> after verifying the identity.'); return 0 }
  if (args.confirm !== userId.slice(-6)) { log('REFUSED: --confirm does not match the last 6 characters of the user id'); return 2 }
  let removed = 0
  for (const f of factors) {
    const r = await call(`/users/${userId}/factors/${f.id}`, { method: 'DELETE' })
    if (r.status === 200) removed++; else log(`FAILED: deleting factor ${String(f.id).slice(0, 8)}… answered HTTP ${r.status}`)
  }
  const left = await call(`/users/${userId}/factors`)
  const remaining = Array.isArray(left.body) ? left.body.length : -1
  const operator = env.OPERATOR || env.USER || 'unknown'
  log(`SUPPORT-LOG ticket=${args.ticket} at=${now().toISOString()} operator=${operator} user=${userId} removed=${removed} remaining=${remaining}`)
  return remaining === 0 ? 0 : 1
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(await mfaReset(process.argv.slice(2), process.env))
