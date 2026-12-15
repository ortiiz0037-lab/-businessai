import { describe, expect, it } from 'vitest'
import { diagnose, maskEmails, USER_SQL } from '../scripts/staging/auth-diagnose.mjs'

const email = 'owner@example.com'
const log = (path: string, status: number, extra: Record<string, unknown> = {}) =>
  ({ id: 'x', timestamp: String(Date.parse('2026-12-04T10:00:00Z') * 1000), event_message: JSON.stringify({ path, status, level: status >= 400 ? 'error' : 'info', ...extra }) })

describe('staging auth-diagnose.mjs (read-only)', () => {
  it('reads Staging only, with the address as a parameter, and never prints it', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    const fake = async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      if (url.includes('/database/query/read-only')) return new Response(JSON.stringify([{ id: 'u-1', confirmed: false, banned: false, deleted: false, has_password: true, provider: 'email', sso: false, last_sign_in_at: null, recovery_sent_at: null, confirmation_sent_at: '2026-12-03T00:00:00Z', created_at: '2026-12-03T00:00:00Z' }]), { status: 201 })
      return new Response(JSON.stringify({ result: [
        log('/token?grant_type=password', 400, { error_code: 'email_not_confirmed', msg: `login failed for ${email}` }),
        log('/recover', 500, { error_code: 'unexpected_failure', msg: `Error sending recovery email to ${email}: 535 auth failed` }),
      ] }), { status: 200 })
    }
    const out: string = await diagnose({ DIAG_EMAIL: email, SUPABASE_ACCESS_TOKEN: 'sbp_x' }, fake, new Date('2026-12-04T12:00:00Z'))
    expect(calls.every((c) => c.url.startsWith('https://api.supabase.com/v1/projects/wbfpvxptoujgvflljasc/'))).toBe(true)
    expect(calls[0].url).toContain('/database/query/read-only')
    const body = JSON.parse(String(calls[0].init.body))
    expect(body.parameters).toEqual([email])
    expect(body.query).toBe(USER_SQL)
    expect(USER_SQL).not.toContain(email)
    expect(calls[1].init.method).toBe('GET')
    expect(out).not.toContain(email)
    expect(out).not.toContain('u-1')
    expect(out).toContain('confirmed=false')
    expect(out).toContain('2. recovery requests reaching Auth in the last 24 h: 1')
    expect(out).toContain('3. recovery send errors: 1')
    expect(out).toContain('error=unexpected_failure')
    expect(out).toContain('error=email_not_confirmed')
  })
  it('reports a missing account and masks addresses', async () => {
    const fake = async () => new Response('[]', { status: 201 })
    expect(await diagnose({ DIAG_EMAIL: email }, fake)).toContain('NOT FOUND')
    expect(maskEmails('to a.b+c@mail.example.co failed')).toBe('to <email> failed')
    await expect(diagnose({}, fake)).rejects.toThrow(/DIAG_EMAIL/)
  })
})
