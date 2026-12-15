import { describe, expect, it } from 'vitest'
import { factorName, mfaCode, needsSecondFactor, verifiedTotp } from '@/lib/auth/mfa'

describe('two-step verification helpers', () => {
  it('a password-only session of a user with a verified factor needs the code; nothing else does', () => {
    expect(needsSecondFactor({ currentLevel: 'aal1', nextLevel: 'aal2' })).toBe(true)
    expect(needsSecondFactor({ currentLevel: 'aal2', nextLevel: 'aal2' })).toBe(false)
    expect(needsSecondFactor({ currentLevel: 'aal1', nextLevel: 'aal1' })).toBe(false)
    expect(needsSecondFactor(null)).toBe(false)
  })
  it('only verified TOTP factors count', () => {
    expect(verifiedTotp([{ id: 'a', status: 'unverified' }, { id: 'b', status: 'verified', factor_type: 'totp' }, { id: 'c', status: 'verified', factor_type: 'phone' }]).map((f) => f.id)).toEqual(['b'])
    expect(verifiedTotp(undefined)).toEqual([])
  })
  it('codes are 6 digits (spaces and dashes ignored); names are plain text up to 40 characters', () => {
    expect(mfaCode(' 123 456 ')).toBe('123456')
    expect(mfaCode('123-456')).toBe('123456')
    expect(mfaCode('12345')).toBeNull()
    expect(mfaCode('abcdef')).toBeNull()
    expect(factorName('<b>Mi teléfono</b>')).toBe('bMi teléfono/b')
    expect(factorName('')).toBe('BusinessAI')
    expect(factorName('x'.repeat(60))).toHaveLength(40)
  })
})

describe('MFA_REQUIRED from the database', () => {
  it('recognizes the guard error and builds the step-up URL', async () => {
    const { isMfaRequired, mfaStepUrl } = await import('@/lib/auth/mfa')
    expect(isMfaRequired({ message: 'MFA_REQUIRED', code: '42501' })).toBe(true)
    expect(isMfaRequired({ message: 'FORBIDDEN' })).toBe(false)
    expect(isMfaRequired(null)).toBe(false)
    expect(mfaStepUrl('/invite?token=ab')).toBe('/login/mfa?next=%2Finvite%3Ftoken%3Dab')
  })
})
