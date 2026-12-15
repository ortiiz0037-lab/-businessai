'use server'
/**
 * Two-factor authentication (TOTP) with Supabase Auth MFA. Enrolment shows the secret once to its owner; the code
 * is verified by Supabase Auth, which then upgrades the session (aal2) in the user's cookies. Turning it off needs
 * an aal2 session (Supabase Auth refuses otherwise). Draft 0052 makes the database require aal2 for users with a factor.
 */
import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { factorName, mfaCode, verifiedTotp, type FactorRow } from '@/lib/auth/mfa'
import { safeNext } from '@/lib/validators'

export type EnrollState = { step: 'start' | 'verify' | 'done'; factorId?: string; qr?: string; secret?: string; uri?: string; error?: string }

export async function mfaEnroll(prev: EnrollState, formData: FormData): Promise<EnrollState> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { step: 'start', error: 'auth' }
  if (formData.get('op') === 'verify' && prev.factorId) {
    const code = mfaCode(formData.get('code'))
    if (!code) return { ...prev, error: 'code_format' }
    const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId: prev.factorId, code })
    if (error) return { ...prev, error: 'code_invalid' }
    revalidatePath('/settings/account')
    return { step: 'done' }
  }
  // start: drop any half-finished enrolment of this user, then create a new one
  const { data: list } = await supabase.auth.mfa.listFactors()
  for (const f of ((list?.all ?? []) as FactorRow[]).filter((x) => x.status !== 'verified')) await supabase.auth.mfa.unenroll({ factorId: f.id })
  const { data, error } = await supabase.auth.mfa.enroll({ factorType: 'totp', friendlyName: `${factorName(formData.get('name'))} ${Date.now().toString(36)}`, issuer: 'BusinessAI' })
  if (error || !data || data.type !== 'totp') return { step: 'start', error: 'enroll_failed' }
  return { step: 'verify', factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret, uri: data.totp.uri }
}

export async function mfaDisable(formData: FormData) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login?next=/settings/account')
  const id = String(formData.get('factor') ?? '')
  const { data: list } = await supabase.auth.mfa.listFactors()
  if (!((list?.all ?? []) as FactorRow[]).some((f) => f.id === id)) redirect('/settings/account?mfa=error')
  if (formData.get('confirm') !== 'yes') redirect('/settings/account?mfa=confirm')
  const { error } = await supabase.auth.mfa.unenroll({ factorId: id })
  revalidatePath('/settings/account')
  redirect(`/settings/account?mfa=${error ? 'error' : 'disabled'}`)
}

/** Second step of the sign-in: the 6-digit code of the user's authenticator app. */
export async function mfaLogin(_: { error?: string } | null, formData: FormData): Promise<{ error?: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')
  const code = mfaCode(formData.get('code'))
  if (!code) return { error: 'code_format' }
  const { data: list } = await supabase.auth.mfa.listFactors()
  const factor = verifiedTotp((list?.all ?? []) as FactorRow[])[0]
  if (!factor) redirect(safeNext(formData.get('next')))
  const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId: factor.id, code })
  if (error) return { error: error.status === 429 ? 'rate_limited' : 'code_invalid' }
  redirect(safeNext(formData.get('next')))
}
