/**
 * Two-factor authentication (TOTP, Supabase Auth MFA) — pure helpers. The factor secret never leaves Supabase Auth
 * except once, at enrolment, to be shown to its owner; the database enforces the second factor (draft 0052).
 */
export const MFA_CODE = /^\d{6}$/
export type FactorRow = { id: string; status: string; factor_type?: string; friendly_name?: string | null; created_at?: string }

/** The session must complete the second factor: it only passed the password and the user has a verified factor. */
export const needsSecondFactor = (aal: { currentLevel: string | null; nextLevel: string | null } | null | undefined) =>
  !!aal && aal.currentLevel === 'aal1' && aal.nextLevel === 'aal2'

export const verifiedTotp = (factors: FactorRow[] | null | undefined) =>
  (factors ?? []).filter((f) => f.status === 'verified' && (f.factor_type ?? 'totp') === 'totp')

/** Display name of a new factor: plain text, 1–40 characters. */
export function factorName(raw: unknown): string {
  const s = String(raw ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40)
  return s || 'BusinessAI'
}

/** Normalizes a code typed with spaces or dashes; null when it is not 6 digits. */
export function mfaCode(raw: unknown): string | null {
  const s = String(raw ?? '').replace(/[\s-]/g, '')
  return MFA_CODE.test(s) ? s : null
}

/** The database refused because this session still needs its second factor (draft 0052, ba_private.require_mfa). */
export const isMfaRequired = (error: { message?: string | null; code?: string | null } | null | undefined) =>
  !!error && String(error.message ?? '').startsWith('MFA_REQUIRED')

/** Where to send a password-only session so it completes the second factor and comes back. */
export const mfaStepUrl = (back: string) => `/login/mfa?next=${encodeURIComponent(back)}`

/**
 * Same question answered from the user's CURRENT factors (getUser(), from Supabase Auth) instead of the cookie
 * session: a session opened on another device BEFORE the user turned MFA on carries no factor in its cookie, so
 * the proxy's local check lets it through, but the database already refuses it (draft 0052).
 */
export const factorPending = (factors: { status: string }[] | null | undefined, aal: unknown) =>
  aal !== 'aal2' && (factors ?? []).some((f) => f.status === 'verified')
