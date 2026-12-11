'use server'
import { cookies, headers } from 'next/headers'
import { getLocale } from '@/lib/i18n/server'
import { resolveAppOrigin } from '@/lib/app-origin'
import { resetOutcome, resetText, signInOutcome, signInText } from '@/lib/auth-errors'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { needsSecondFactor } from '@/lib/auth/mfa'
import { SELECTED_PLAN_COOKIE, isPlanKey } from '@/lib/billing/catalog'
import { fieldErrors, newPasswordSchema, resetRequestSchema, safeNext, signInSchema, signUpSchema, type FormState } from '@/lib/validators'

export async function signUp(_: FormState, formData: FormData): Promise<FormState> {
  const locale = await getLocale()
  const en = locale === 'en'
  const parsed = signUpSchema.safeParse(Object.fromEntries(formData))
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error, locale) }
  const { fullName, email, password } = parsed.data
  const supabase = await createClient()
  // Where to continue after confirming the email (e.g. a team invitation).
  const next = safeNext(formData.get('next'), '/onboarding')
  const origin = await appOrigin()
  const { data, error } = await supabase.auth.signUp({
    email, password,
    options: { data: { full_name: fullName }, ...(origin ? { emailRedirectTo: `${origin}/auth/confirm?next=${encodeURIComponent(next)}` } : {}) },
  })
  if (error) {
    // status and code only (no email): e.g. SMTP not configured, email send rate limit, invalid address
    if (error.status !== 429) console.error('SIGN_UP_ERROR', { status: error.status, code: error.code })
    if (error.status === 429) return { error: en ? 'Too many attempts. Wait a few minutes and try again.' : 'Demasiados intentos. Espera unos minutos e inténtalo de nuevo.' }
    return { error: en ? 'The account could not be created. Check the details and try again.' : 'No se pudo crear la cuenta. Revisa los datos e inténtalo de nuevo.' }
  }
  // Plan chosen on /precios: kept until the company is created (then /billing selects it).
  const plan = formData.get('plan')
  if (isPlanKey(plan)) {
    ;(await cookies()).set(SELECTED_PLAN_COOKIE, plan, {
      httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/', maxAge: 7 * 86_400,
    })
  }
  if (data.session) redirect(next)
  return { message: en ? 'We sent you an email to confirm your account. Open it to continue.' : 'Te enviamos un correo para confirmar tu cuenta. Ábrelo para continuar.' }
}

export async function signIn(_: FormState, formData: FormData): Promise<FormState> {
  const locale = await getLocale()
  const parsed = signInSchema.safeParse(Object.fromEntries(formData))
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error, locale) }
  const supabase = await createClient()
  const { error } = await supabase.auth.signInWithPassword(parsed.data)
  if (error) {
    const outcome = signInOutcome(error)
    // status and code only (no email): e.g. a rejected API key, an Auth outage
    if (outcome === 'unavailable') console.error('SIGN_IN_ERROR', { status: error.status, code: error.code })
    return { error: signInText(outcome, locale === 'en') }
  }
  // a user with a second factor continues to the code step (the database refuses company data until then, draft 0052)
  const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
  if (needsSecondFactor(aal)) redirect(`/login/mfa?next=${encodeURIComponent(safeNext(formData.get('next')))}`)
  redirect(safeNext(formData.get('next')))
}

export async function signOut(formData?: FormData) {
  const supabase = await createClient()
  await supabase.auth.signOut()
  // e.g. an employee link opened with the wrong account: back to sign-in, then to the link
  const next = formData instanceof FormData ? safeNext(formData.get('next'), '') : ''
  redirect(next ? `/login?next=${encodeURIComponent(next)}` : '/login')
}

/** Public URL of this deployment (NEXT_PUBLIC_APP_URL, else the request host). */
async function appOrigin(): Promise<string | null> {
  const h = await headers()
  return resolveAppOrigin(process.env, h.get('host'))
}

/**
 * Sends the password-reset email. The answer is the same whether the email
 * has an account or not (no account enumeration).
 */
export async function requestPasswordReset(_: FormState, formData: FormData): Promise<FormState> {
  const locale = await getLocale()
  const en = locale === 'en'
  const parsed = resetRequestSchema.safeParse(Object.fromEntries(formData))
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error, locale) }
  const origin = await appOrigin()
  if (!origin) {
    console.error('PASSWORD_RESET_ORIGIN_MISSING: set NEXT_PUBLIC_APP_URL')
    return { error: en ? 'The link could not be sent right now. Please try again later.' : 'No se pudo enviar el enlace en este momento. Inténtalo más tarde.' }
  }
  const supabase = await createClient()
  const { error } = await supabase.auth.resetPasswordForEmail(parsed.data.email, {
    redirectTo: `${origin}/auth/confirm?next=/reset-password`,
  })
  // Success only when Auth ACCEPTED the request (it answers the same with or without an account): a rejected key,
  // an Auth or SMTP failure must not read "we sent you a link".
  const outcome = resetOutcome(error)
  if (error && outcome === 'failed') console.error('PASSWORD_RESET_REQUEST_ERROR', { status: error.status, code: error.code })
  return resetText(outcome, en)
}

/** Sets a new password for the user who opened the reset link (session required). */
export async function updatePassword(_: FormState, formData: FormData): Promise<FormState> {
  const locale = await getLocale()
  const en = locale === 'en'
  const parsed = newPasswordSchema.safeParse(Object.fromEntries(formData))
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error, locale) }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: en ? 'The link has expired. Request a new one from “Forgot your password?”.' : 'El enlace expiró. Solicita uno nuevo desde «¿Olvidaste tu contraseña?».' }
  const { error } = await supabase.auth.updateUser({ password: parsed.data.password })
  if (error) {
    console.error('PASSWORD_UPDATE_ERROR', { status: error.status, code: error.code })
    if (error.code === 'same_password') return { error: en ? 'The new password must be different from the previous one.' : 'La nueva contraseña debe ser distinta de la anterior.' }
    return { error: en ? 'The password could not be changed. Please try again.' : 'No se pudo cambiar la contraseña. Inténtalo de nuevo.' }
  }
  // The recovery link opened a session only to change the password: close it and return to sign-in, so the
  // person proves the new password works (and a shared device is not left signed in).
  await supabase.auth.signOut()
  redirect(en ? '/login?reset=done&lang=en' : '/login?reset=done')
}
