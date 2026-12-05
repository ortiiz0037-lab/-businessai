import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resetOutcome, resetText, signInOutcome, signInText } from '@/lib/auth-errors'
import { authHealth } from '@/lib/auth-health'
import { judge, metaOf, run } from '../scripts/staging/preview-auth-check.mjs'

const STAGING_URL = 'https://wbfpvxptoujgvflljasc.supabase.co'
const PROD_URL = 'https://rugqcumiuqrjbfwpuslm.supabase.co'

describe('password reset: success only when Auth accepted the request', () => {
  it('no error → the generic "we sent you a link" (no enumeration)', () => {
    expect(resetOutcome(null)).toBe('sent')
    expect(resetText('sent', false)).toEqual({ message: expect.stringContaining('Si existe una cuenta') })
  })
  it('rate limit → "too many attempts"', () => {
    expect(resetOutcome({ status: 429 })).toBe('rate_limited')
    expect(resetOutcome({ status: 400, code: 'over_email_send_rate_limit' })).toBe('rate_limited')
  })
  it.each([
    [{ status: 401, message: 'Invalid API key' }],
    [{ status: 500, code: 'unexpected_failure', message: 'Error sending recovery email' }],
    [{ status: 0, message: 'fetch failed' }],
    [{ status: 403, code: 'no_authorization' }],
  ])('a rejected or failed request (%o) is an ERROR, never success', (err) => {
    expect(resetOutcome(err)).toBe('failed')
    const t = resetText('failed', false)
    expect(t).toHaveProperty('error')
    expect(JSON.stringify(t)).not.toMatch(/te enviamos/)
    expect(JSON.stringify(resetText('failed', true))).not.toMatch(/we sent/)
  })
})

describe('sign-in: "wrong email or password" only for wrong credentials', () => {
  it('invalid_credentials (and the old 400 message) → wrong credentials', () => {
    expect(signInOutcome({ status: 400, code: 'invalid_credentials' })).toBe('invalid_credentials')
    expect(signInOutcome({ status: 400, message: 'Invalid login credentials' })).toBe('invalid_credentials')
    expect(signInText('invalid_credentials', false)).toBe('Correo o contraseña incorrectos.')
  })
  it('unconfirmed address and rate limit have their own messages', () => {
    expect(signInOutcome({ status: 400, code: 'email_not_confirmed' })).toBe('email_not_confirmed')
    expect(signInOutcome({ status: 429, code: 'over_request_rate_limit' })).toBe('rate_limited')
  })
  it.each([[{ status: 401, message: 'Invalid API key' }], [{ status: 500, code: 'unexpected_failure' }], [{ status: 0 }]])(
    'a configuration or service failure (%o) is NOT reported as a wrong password', (err) => {
      expect(signInOutcome(err)).toBe('unavailable')
      expect(signInText('unavailable', false)).not.toMatch(/incorrectos/)
      expect(signInText('unavailable', true)).not.toMatch(/Wrong/)
    })
})

describe('the server actions use the classifiers', () => {
  const src = readFileSync('src/app/actions/auth.ts', 'utf8')
  it('requestPasswordReset returns resetText(resetOutcome(error)) and logs only status and code', () => {
    expect(src).toMatch(/const outcome = resetOutcome\(error\)/)
    expect(src).toMatch(/return resetText\(outcome, en\)/)
    expect(src).not.toMatch(/error\?\.status === 429\) return/)
  })
  it('signIn maps the error through signInOutcome', () => {
    expect(src).toMatch(/signInText\(outcome, locale === 'en'\)/)
    expect(src).toMatch(/console\.error\('SIGN_IN_ERROR', \{ status: error\.status, code: error\.code \}\)/)
  })
})

const okFetch = (status = 200, body: unknown = { external: { email: true }, disable_signup: false }) => {
  const calls: { url: string; init: RequestInit }[] = []
  const f = async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(JSON.stringify(body), { status }) }
  return { f, calls }
}

describe('/api/health/auth (authHealth)', () => {
  const base = { APP_ENV: 'staging', NEXT_PUBLIC_SUPABASE_URL: STAGING_URL, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_SECRETVALUE', NEXT_PUBLIC_APP_URL: 'https://staging.mybusinessai.site', VERCEL_GIT_COMMIT_SHA: 'abcdef1234567' }
  it('staging + accepted key → ok, and the key value never appears in the answer', async () => {
    const { f, calls } = okFetch()
    const h = await authHealth(base, f)
    expect(h).toMatchObject({ ok: true, supabase_project: 'staging', supabase_ref: 'wbfpvxptoujgvflljasc', key_present: true, key_accepted: true, auth_status: 200, email_signup_enabled: true, email_link_host: 'staging.mybusinessai.site', commit: 'abcdef1', app_env: 'staging' })
    expect(JSON.stringify(h)).not.toContain('SECRETVALUE')
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(`${STAGING_URL}/auth/v1/settings`)
    expect(calls[0].init.method ?? 'GET').toBe('GET')
  })
  it('a key Auth rejects → key_accepted false, not ok', async () => {
    const h = await authHealth(base, okFetch(401, { message: 'Invalid API key' }).f)
    expect(h).toMatchObject({ ok: false, key_accepted: false, auth_status: 401 })
  })
  it('the Production project outside APP_ENV=production → not allowed and Auth is never called', async () => {
    const { f, calls } = okFetch()
    const h = await authHealth({ ...base, NEXT_PUBLIC_SUPABASE_URL: PROD_URL }, f)
    expect(h).toMatchObject({ ok: false, supabase_project: 'production', project_allowed: false, key_accepted: null })
    expect(calls).toHaveLength(0)
  })
  it('missing key or network failure are reported, not thrown', async () => {
    expect(await authHealth({ ...base, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: '' }, okFetch().f)).toMatchObject({ ok: false, key_present: false, key_accepted: null })
    expect(await authHealth(base, async () => { throw new Error('down') })).toMatchObject({ ok: false, auth_status: 0, key_accepted: false })
  })
  it('the route is reachable without a session (machine route)', () => {
    expect(readFileSync('src/lib/supabase/proxy.ts', 'utf8')).toMatch(/'\/api\/health\/auth'\]/)
  })
})

describe('preview-auth-check (workflow script)', () => {
  const healthy = { commit: 'abcdef1', app_env: 'staging', supabase_ref: 'wbfpvxptoujgvflljasc', supabase_project: 'staging', project_allowed: true, key_present: true, key_accepted: true, auth_status: 200, email_signup_enabled: true, email_link_host: 'staging.mybusinessai.site', ok: true }
  const html = '<html><head><meta name="ba-env" content="staging"/><meta name="ba-supabase-ref" content="wbfpvxptoujgvflljasc"/></head></html>'
  it('reads the meta tags', () => {
    expect(metaOf(html)).toEqual({ env: 'staging', ref: 'wbfpvxptoujgvflljasc' })
  })
  it('passes a healthy staging Preview', () => {
    const r = judge(healthy, metaOf(html), 'staging.mybusinessai.site')
    expect(r.ok).toBe(true)
  })
  it('fails a rejected key, the Production project or links to another host', () => {
    expect(judge({ ...healthy, key_accepted: false, auth_status: 401 }, metaOf(html), 'staging.mybusinessai.site').lines.join('\n')).toMatch(/FAIL: Supabase Auth accepts the publishable key — GET \/auth\/v1\/settings → 401/)
    expect(judge({ ...healthy, supabase_ref: 'rugqcumiuqrjbfwpuslm', supabase_project: 'production' }, metaOf(html), 'staging.mybusinessai.site').ok).toBe(false)
    expect(judge({ ...healthy, email_link_host: 'mybusinessai.site' }, metaOf(html), 'staging.mybusinessai.site').ok).toBe(false)
  })
  it('waits for the expected commit, sends the bypass only as a header and never prints it', async () => {
    let n = 0
    const seen: RequestInit[] = []
    const f = async (url: string, init: RequestInit) => {
      seen.push(init)
      if (url.endsWith('/login')) return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
      n += 1
      return new Response(JSON.stringify({ ...healthy, commit: n < 3 ? 'oldcomm' : 'abcdef1' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const r = await run({ STAGING_URL: 'https://staging.mybusinessai.site', VERCEL_AUTOMATION_BYPASS_SECRET: 'BYPASSVALUE', EXPECTED_COMMIT: 'abcdef1234', WAIT_MS: '60000' }, f, async () => {})
    expect(n).toBe(3)
    expect(r.ok).toBe(true)
    expect((seen[0].headers as Record<string, string>)['x-vercel-protection-bypass']).toBe('BYPASSVALUE')
    expect(r.lines.join('\n')).not.toContain('BYPASSVALUE')
  })
  it('compares the link host with EXPECTED_LINK_HOST when the check calls another alias of the Preview', async () => {
    const f = async (url: string) => url.endsWith('/login')
      ? new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
      : new Response(JSON.stringify(healthy), { status: 200, headers: { 'content-type': 'application/json' } })
    const env = { STAGING_URL: 'https://businessai-git-branch.vercel.app/', EXPECTED_COMMIT: 'abcdef1' }
    expect((await run({ ...env, EXPECTED_LINK_HOST: 'staging.mybusinessai.site' }, f, async () => {})).ok).toBe(true)
    expect((await run(env, f, async () => {})).ok).toBe(false)
  })
  it('refuses a non-https or Production URL', async () => {
    await expect(run({ STAGING_URL: 'http://x' })).rejects.toThrow(/https/)
    await expect(run({ STAGING_URL: 'https://rugqcumiuqrjbfwpuslm.example' })).rejects.toThrow(/Production/)
  })
})
