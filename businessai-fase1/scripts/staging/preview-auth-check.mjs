#!/usr/bin/env node
/**
 * READ-ONLY check that the STAGING Preview signs people in against businessai-staging with a key Auth accepts.
 *   GET <STAGING_URL>/api/health/auth   (the deployment's own answer: project ref, key accepted, link host, commit)
 *   GET <STAGING_URL>/login             (meta ba-env / ba-supabase-ref)
 * Through Vercel Deployment Protection with VERCEL_AUTOMATION_BYPASS_SECRET (header only, never printed).
 * Waits (up to WAIT_MS) until the Preview serves EXPECTED_COMMIT, so the result is about the code under review.
 * Sends no email, signs nobody in, writes nothing. Prints only names, booleans, statuses, hosts and a public ref.
 */
import { fileURLToPath } from 'node:url'

export const STAGING_REF = 'wbfpvxptoujgvflljasc'
export const PRODUCTION_REF = 'rugqcumiuqrjbfwpuslm'

/** Meta tags of a page (pure). */
export function metaOf(html) {
  const get = (name) => new RegExp(`<meta[^>]*name="${name}"[^>]*content="([^"]*)"`).exec(html)?.[1]
    ?? new RegExp(`<meta[^>]*content="([^"]*)"[^>]*name="${name}"`).exec(html)?.[1] ?? null
  return { env: get('ba-env'), ref: get('ba-supabase-ref') }
}

/**
 * The verdict (pure).
 * @param {any} h   /api/health/auth body
 * @param {{env: string|null, ref: string|null}} meta
 * @param {string} expectedHost
 */
export function judge(h, meta, expectedHost) {
  const lines = []
  let ok = true
  const check = (pass, label, detail = '') => { if (!pass) ok = false; lines.push(`${pass ? 'PASS' : 'FAIL'}: ${label}${detail ? ` — ${detail}` : ''}`) }
  check(h?.supabase_project === 'staging' && h?.supabase_ref === STAGING_REF, 'sign-in uses businessai-staging', `project=${h?.supabase_project ?? '?'} ref=${h?.supabase_ref ?? '-'}`)
  check(h?.supabase_ref !== PRODUCTION_REF, 'never the Production project')
  check(h?.project_allowed === true, 'the app accepts that project for its APP_ENV', `app_env=${h?.app_env ?? '?'}`)
  check(h?.key_present === true, 'a publishable key is configured')
  check(h?.key_accepted === true, 'Supabase Auth accepts the publishable key', `GET /auth/v1/settings → ${h?.auth_status ?? 'not called'}`)
  check(h?.email_link_host === expectedHost, 'emailed links come back to the Preview', `host=${h?.email_link_host ?? '-'}`)
  check(meta.ref === STAGING_REF, 'the page itself says businessai-staging (meta ba-supabase-ref)', `ba-env=${meta.env ?? '-'} ba-supabase-ref=${meta.ref ?? '-'}`)
  lines.push(`INFO: email sign-up enabled=${h?.email_signup_enabled ?? '-'} · deployment commit=${h?.commit ?? '-'}`)
  return { ok, lines }
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {(url: string, init: RequestInit) => Promise<Response>} [fetchImpl]
 * @param {(ms: number) => Promise<void>} [sleep]
 */
export async function run(env, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const base = (env.STAGING_URL ?? '').trim().replace(/\/+$/, '')
  if (!/^https:\/\/[^/\s]+$/.test(base)) throw new Error('STAGING_URL must be an https origin')
  if (base.includes(PRODUCTION_REF)) throw new Error('refusing a Production URL')
  const headers = { 'x-vercel-protection-bypass': env.VERCEL_AUTOMATION_BYPASS_SECRET ?? '', 'x-vercel-skip-toolbar': '1' }
  const want = (env.EXPECTED_COMMIT ?? '').slice(0, 7)
  const deadline = Date.now() + Number(env.WAIT_MS ?? 900_000)
  let h = null
  let status = 0
  for (;;) {
    const res = await fetchImpl(`${base}/api/health/auth`, { headers, redirect: 'manual', cache: 'no-store' })
    status = res.status
    h = res.headers.get('content-type')?.includes('json') ? await res.json().catch(() => null) : null
    if (h && (!want || h.commit === want)) break
    if (Date.now() > deadline) break
    await sleep(20_000)
  }
  if (!h) throw new Error(`/api/health/auth did not answer JSON (HTTP ${status}${status === 401 || status === 302 ? ': Vercel protection, check the bypass secret' : status === 404 ? ': the Preview does not have this code yet' : ''})`)
  if (want && h.commit !== want) throw new Error(`the Preview still serves commit ${h.commit ?? '?'}, not ${want}`)
  const page = await fetchImpl(`${base}/login`, { headers, redirect: 'manual', cache: 'no-store' })
  const meta = metaOf(await page.text())
  // emailed links use NEXT_PUBLIC_APP_URL (the Staging domain), which may differ from the alias the check calls
  return judge(h, meta, (env.EXPECTED_LINK_HOST ?? '').trim() || new URL(base).host)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run(process.env).then(({ ok, lines }) => { for (const l of lines) console.log(l); if (!ok) process.exit(1) },
    (e) => { console.error(`preview-auth-check: ${e.message}`); process.exit(1) })
}
