import { describe, expect, it } from 'vitest'
import { maskEmail, mfaReset, parseArgs } from '../scripts/ops/mfa-reset.mjs'

const ID = 'e1000000-0000-4000-8000-0000000000ab'

describe('MFA support script (lost device)', () => {
  it('needs exactly one user, a ticket, and a confirmation to apply', () => {
    expect(parseArgs(['--user-id', ID, '--ticket', 'SUP-1']).problems).toEqual([])
    expect(parseArgs(['--ticket', 'SUP-1']).problems.join()).toMatch(/exactly one/)
    expect(parseArgs(['--user-id', ID, '--email', 'a@b.c', '--ticket', 'SUP-1']).problems.join()).toMatch(/exactly one/)
    expect(parseArgs(['--user-id', 'nope', '--ticket', 'SUP-1']).problems.join()).toMatch(/not a UUID/)
    expect(parseArgs(['--user-id', ID]).problems.join()).toMatch(/--ticket/)
    expect(parseArgs(['--user-id', ID, '--ticket', 'a b']).problems.join()).toMatch(/--ticket/)
    expect(parseArgs(['--user-id', ID, '--ticket', 'SUP-1', '--apply']).problems.join()).toMatch(/--confirm/)
    expect(parseArgs(['--user-id', ID, '--ticket', 'SUP-1', '--force']).problems.join()).toMatch(/unknown argument/)
  })

  it('masks the e-mail and refuses without credentials, calling nothing', async () => {
    expect(maskEmail('maria@example.com')).toBe('m***@example.com')
    expect(maskEmail('bad')).toBe('***')
    let calls = 0
    const out: string[] = []
    const code = await mfaReset(['--user-id', ID, '--ticket', 'SUP-1'], {}, { fetchImpl: async () => { calls++; return new Response('[]') }, log: (l: string) => out.push(l) })
    expect(code).toBe(2)
    expect(calls).toBe(0)
    expect(out.join()).toMatch(/SUPABASE_SERVICE_ROLE_KEY/)
  })
})
