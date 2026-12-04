#!/usr/bin/env node
/**
 * READ-ONLY diagnosis of one STAGING user's sign-in / password-recovery problem (never Production).
 *
 *   DIAG_EMAIL=<the address> node scripts/staging/auth-diagnose.mjs
 *
 * Answers, for that one account, without printing the address, any name, id, token or password hash:
 *   1. confirmed? (email_confirmed_at), banned, deleted, has a password, provider, last sign-in, last recovery request;
 *   2. did the recovery request reach Supabase Auth (POST /recover in the Auth logs of the last HOURS);
 *   3. did Auth fail to send it (errors on /recover: SMTP, rate limit…);
 *   5. why the password sign-in was refused (POST /token?grant_type=password: invalid_credentials, email_not_confirmed…).
 * Resend (point 4) is not reachable this way: see the Resend dashboard → Emails.
 *
 * Calls (Supabase Management API, all read-only):
 *   POST /v1/projects/<staging ref>/database/query/read-only      (permission database_read)
 *   GET  /v1/projects/<staging ref>/analytics/endpoints/logs.all   (permission analytics_logs_read)
 * Use a fine-grained token with ONLY those two read permissions. The address is sent as a query PARAMETER, never
 * concatenated into SQL. Every e-mail address in log lines is masked before printing.
 * Env: DIAG_EMAIL, [SUPABASE_ACCESS_TOKEN] (else a network proxy may inject it), [HOURS=24].
 */
import { fileURLToPath } from 'node:url'

export const STAGING_REF = 'wbfpvxptoujgvflljasc'
export const PRODUCTION_REF = 'rugqcumiuqrjbfwpuslm'
const API = 'https://api.supabase.com'

export const USER_SQL = `select u.id::text as id,
  (u.email_confirmed_at is not null) as confirmed,
  (u.banned_until is not null and u.banned_until > now()) as banned,
  (u.deleted_at is not null) as deleted,
  (coalesce(u.encrypted_password, '') <> '') as has_password,
  coalesce(u.raw_app_meta_data->>'provider', '') as provider,
  u.is_sso_user as sso,
  u.last_sign_in_at, u.recovery_sent_at, u.confirmation_sent_at, u.created_at
from auth.users u where lower(u.email) = lower($1)`

/** Masks every e-mail address in a text. */
export const maskEmails = (s) => String(s ?? '').replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')

function headers(env) {
  const h = { 'content-type': 'application/json' }
  if (env.SUPABASE_ACCESS_TOKEN) h.authorization = `Bearer ${env.SUPABASE_ACCESS_TOKEN}`
  return h
}

async function call(fetchImpl, url, init) {
  const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(60_000) })
  const text = await res.text()
  if (!res.ok) {
    let msg = ''
    try { msg = String(JSON.parse(text)?.message ?? '') } catch { /* not JSON */ }
    throw new Error(`HTTP ${res.status} on ${new URL(url).pathname}${msg ? `: ${maskEmails(msg).slice(0, 200)}` : ''}`)
  }
  return JSON.parse(text)
}

const rowsOf = (j) => (Array.isArray(j) ? j : Array.isArray(j?.result) ? j.result : [])

/** One Auth log line → only the fields that matter, address masked. */
export function summarizeLog(row) {
  let m = {}
  try { m = JSON.parse(row.event_message) } catch { m = { msg: row.event_message } }
  const path = String(m.path ?? '')
  return {
    time: row.timestamp ? new Date(Number(row.timestamp) / 1000).toISOString() : '',
    path: path.split('?')[0], grant: /grant_type=password/.test(path) || m.grant_type === 'password' ? 'password' : '',
    status: m.status ?? '', level: m.level ?? '',
    error: maskEmails(m.error_code ?? m.error ?? ''), msg: maskEmails(m.msg ?? '').slice(0, 160),
  }
}

/** Auth log lines of the last HOURS that concern this user or the recover / password-token endpoints. */
export function relevant(rows, userId) {
  return rows.map((r) => ({ raw: String(r.event_message ?? ''), s: summarizeLog(r) }))
    .filter(({ raw, s }) => raw.includes(userId) || s.path === '/recover' || (s.path === '/token' && s.grant === 'password'))
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {(url: string, init: RequestInit) => Promise<Response>} [fetchImpl]
 * @param {Date} [now]
 */
export async function diagnose(env = process.env, fetchImpl = fetch, now = new Date()) {
  const email = (env.DIAG_EMAIL ?? '').trim()
  if (!email || !email.includes('@')) throw new Error('DIAG_EMAIL is required (it is never printed)')
  const base = `${API}/v1/projects/${STAGING_REF}`
  if (base.includes(PRODUCTION_REF)) throw new Error('refusing Production')
  const out = []
  const users = rowsOf(await call(fetchImpl, `${base}/database/query/read-only`, { method: 'POST', headers: headers(env), body: JSON.stringify({ query: USER_SQL, parameters: [email] }) }))
  if (users.length !== 1) { out.push(`1. account: ${users.length === 0 ? 'NOT FOUND in Staging auth.users' : 'more than one match'}`); return out.join('\n') }
  const u = users[0]
  out.push(`1. account: found · confirmed=${u.confirmed} · banned=${u.banned} · deleted=${u.deleted} · has_password=${u.has_password} · provider=${u.provider || '-'} · sso=${u.sso}`)
  out.push(`   created=${u.created_at ?? '-'} · last_sign_in=${u.last_sign_in_at ?? 'never'} · last_recovery_sent=${u.recovery_sent_at ?? 'never'} · last_confirmation_sent=${u.confirmation_sent_at ?? 'never'}`)
  const hours = Math.min(Math.max(Number(env.HOURS ?? 24) || 24, 1), 72)
  const start = new Date(now.getTime() - hours * 3600_000).toISOString()
  const sql = 'select id, timestamp, event_message from auth_logs order by timestamp desc limit 1000'
  const q = new URLSearchParams({ sql, iso_timestamp_start: start, iso_timestamp_end: now.toISOString() })
  const logs = rowsOf(await call(fetchImpl, `${base}/analytics/endpoints/logs.all?${q}`, { method: 'GET', headers: headers(env) }))
  const lines = relevant(logs, String(u.id))
  const rec = lines.filter((l) => l.s.path === '/recover')
  const pw = lines.filter((l) => l.s.path === '/token' && l.s.grant === 'password')
  out.push(`2. recovery requests reaching Auth in the last ${hours} h: ${rec.length}`)
  const recErr = rec.filter((l) => Number(l.s.status) >= 400 || /error/i.test(String(l.s.level)))
  out.push(`3. recovery send errors: ${recErr.length}`)
  for (const l of recErr.slice(0, 10)) out.push(`   ${l.s.time} status=${l.s.status} error=${l.s.error || '-'} ${l.s.msg}`)
  out.push(`5. password sign-ins in the last ${hours} h: ${pw.length} (refused: ${pw.filter((l) => Number(l.s.status) >= 400).length})`)
  for (const l of pw.filter((x) => Number(x.s.status) >= 400).slice(0, 10)) out.push(`   ${l.s.time} status=${l.s.status} error=${l.s.error || '-'} ${l.s.msg}`)
  out.push('   (log lines for /recover and password /token are of the whole project; the account checks above are this user only)')
  return out.join('\n')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  diagnose().then((t) => console.log(t), (e) => { console.error(`auth-diagnose: ${maskEmails(e.message)}`); process.exit(1) })
}
