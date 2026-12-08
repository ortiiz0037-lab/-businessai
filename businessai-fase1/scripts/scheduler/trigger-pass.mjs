#!/usr/bin/env node
// One scheduler pass, from outside the app: POST <app>/api/cron/run with `Authorization: Bearer <CRON_SECRET>`.
// For environments without Vercel Cron (Vercel runs crons only on PRODUCTION deployments, so Staging needs this),
// and to try a single pass by hand. Prints the HTTP status and the counts of each job — never the secret.
//
//   SCHEDULER_URL=https://staging.example.com CRON_SECRET=… EXPECT_ENV=staging node scripts/scheduler/trigger-pass.mjs
//
// Refuses: a secret shorter than 32 characters; a URL that is not https (http only for localhost); with
// EXPECT_ENV=staging, a URL whose host is one of the production hosts (PRODUCTION_HOSTS, comma-separated).
// Exit code 0 only when the pass answered 200 {ok:true}.

export const DEFAULT_PRODUCTION_HOSTS = ['mybusinessai.site', 'www.mybusinessai.site']

export function planPass(env) {
  const problems = []
  const secret = (env.CRON_SECRET ?? '').trim()
  if (Buffer.byteLength(secret) < 32) problems.push('CRON_SECRET missing or shorter than 32 characters')
  let url = null
  try { url = new URL(env.SCHEDULER_URL ?? '') } catch { problems.push('SCHEDULER_URL is not a URL') }
  if (url) {
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) problems.push('SCHEDULER_URL must be https (http only for localhost)')
    if (url.pathname !== '/' || url.search || url.hash) problems.push('SCHEDULER_URL must be the app origin only (no path)')
    const expect = (env.EXPECT_ENV ?? '').trim()
    if (!['staging', 'production', 'local'].includes(expect)) problems.push('EXPECT_ENV must be staging, production or local')
    const prodHosts = (env.PRODUCTION_HOSTS ? env.PRODUCTION_HOSTS.split(',') : DEFAULT_PRODUCTION_HOSTS).map((h) => h.trim().toLowerCase()).filter(Boolean)
    if (expect === 'staging' && prodHosts.includes(url.hostname.toLowerCase())) problems.push('EXPECT_ENV=staging but the URL is a production host')
    if (expect === 'local' && !local) problems.push('EXPECT_ENV=local but the URL is not localhost')
  }
  return { problems, endpoint: url ? new URL('/api/cron/run', url.origin).toString() : null, secret }
}

export function summarize(status, body) {
  const lines = [`HTTP ${status}`]
  if (body && typeof body === 'object') {
    lines.push(`ok: ${body.ok === true}`)
    if (body.error) lines.push(`error: ${String(body.error).slice(0, 80)}`)
    for (const j of Array.isArray(body.jobs) ? body.jobs : []) lines.push(`job ${j.job}: companies=${j.companies ?? '-'} items=${j.items} errors=${j.errors}`)
    const r = body.reminders
    if (r && typeof r === 'object') lines.push(`reminders: claimed=${r.claimed} sent=${r.sent} failed=${r.failed}${r.skipped ? ` skipped=${r.skipped}` : ''}`)
  }
  return lines
}

export async function triggerPass(env, { fetchImpl = fetch, timeoutMs = 70_000 } = {}) {
  const plan = planPass(env)
  if (plan.problems.length) return { exit: 2, lines: plan.problems.map((p) => `REFUSED: ${p}`) }
  let res
  try {
    res = await fetchImpl(plan.endpoint, { method: 'POST', headers: { authorization: `Bearer ${plan.secret}` }, signal: AbortSignal.timeout(timeoutMs) })
  } catch (e) {
    return { exit: 1, lines: [`request failed: ${e?.name === 'TimeoutError' ? 'timeout' : 'network error'}`] }
  }
  let body = null
  try { body = await res.json() } catch { /* not JSON */ }
  const lines = summarize(res.status, body)
  if (res.status === 401) lines.push('the app refused the secret: CRON_SECRET of this run and of the app differ, or the app has none')
  if (res.status === 503 && body?.error === 'not_configured') lines.push('the app has no SUPABASE_SERVICE_ROLE_KEY')
  if (res.status === 503 && body?.error === 'scheduler_unavailable') lines.push('the database has no scheduler (draft 0048 not applied)')
  return { exit: res.status === 200 && body?.ok === true ? 0 : 1, lines }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = await triggerPass(process.env)
  for (const l of r.lines) console.log(l)
  process.exit(r.exit)
}
