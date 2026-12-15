import { describe, expect, it } from 'vitest'
import { judge } from '../scripts/staging/credential-expiry.mjs'

const now = new Date('2026-12-04T00:00:00Z')
describe('credential-expiry.mjs (dates only)', () => {
  it('passes far dates, warns within 30 days, fails past or malformed dates', () => {
    expect(judge({ READ_EXPIRES: '2027-11-30' }, now)).toMatchObject({ ok: true })
    const soon = judge({ READ_EXPIRES: '2026-12-20' }, now)
    expect(soon.ok).toBe(false)
    expect(soon.lines.join('\n')).toMatch(/STAGING_SUPABASE_CONFIG_READ_TOKEN expires on 2026-12-20 \(in 16 days\)/)
    expect(judge({ WRITE_EXPIRES: '2026-12-01' }, now).lines.join('\n')).toMatch(/expired on 2026-12-01/)
    expect(judge({ RESEND_EXPIRES: '2026-02-30' }, now).ok).toBe(false)
    expect(judge({ RESEND_EXPIRES: 'soon' }, now).ok).toBe(false)
  })
  it('an unrecorded date is information, not a failure', () => {
    expect(judge({}, now)).toMatchObject({ ok: true })
    expect(judge({}, now).lines).toHaveLength(3)
  })
})
