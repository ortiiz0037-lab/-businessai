/**
 * What the sign-in and password-reset forms may tell the person about a Supabase Auth error.
 * Only an ACCEPTED request may look like success: a rejected API key, a server or SMTP failure or a network error
 * must never show "we sent you a link" or "wrong password", because that hides a broken configuration.
 * No account enumeration: Supabase answers /recover with success whether or not the address has an account, and
 * reports invalid_credentials for both an unknown address and a wrong password.
 */
export type AuthErrorLike = { status?: number; code?: string; message?: string } | null | undefined

export type ResetOutcome = 'sent' | 'rate_limited' | 'failed'
export type SignInOutcome = 'invalid_credentials' | 'email_not_confirmed' | 'rate_limited' | 'unavailable'

export function resetOutcome(error: AuthErrorLike): ResetOutcome {
  if (!error) return 'sent'
  if (error.status === 429 || error.code === 'over_email_send_rate_limit' || error.code === 'over_request_rate_limit') return 'rate_limited'
  return 'failed'
}

export function signInOutcome(error: NonNullable<AuthErrorLike>): SignInOutcome {
  if (error.status === 429 || error.code === 'over_request_rate_limit') return 'rate_limited'
  if (error.code === 'invalid_credentials') return 'invalid_credentials'
  if (error.code === 'email_not_confirmed') return 'email_not_confirmed'
  // older Auth servers: 400 without a code and the classic message
  if (!error.code && error.status === 400 && /invalid login credentials/i.test(error.message ?? '')) return 'invalid_credentials'
  return 'unavailable'
}

const TEXT = {
  es: {
    sent: 'Si existe una cuenta con ese correo, te enviamos un enlace para crear una nueva contraseña.',
    rate_limited: 'Demasiados intentos. Espera unos minutos e inténtalo de nuevo.',
    resetFailed: 'No se pudo enviar el enlace en este momento. Inténtalo más tarde.',
    invalid_credentials: 'Correo o contraseña incorrectos.',
    email_not_confirmed: 'Confirma tu correo antes de iniciar sesión: abre el enlace que te enviamos.',
    unavailable: 'No se pudo iniciar sesión en este momento. Inténtalo más tarde.',
  },
  en: {
    sent: 'If an account exists for that email, we sent you a link to create a new password.',
    rate_limited: 'Too many attempts. Wait a few minutes and try again.',
    resetFailed: 'The link could not be sent right now. Please try again later.',
    invalid_credentials: 'Wrong email or password.',
    email_not_confirmed: 'Confirm your email before signing in: open the link we sent you.',
    unavailable: 'Sign-in is not available right now. Please try again later.',
  },
} as const

export function resetText(outcome: ResetOutcome, en: boolean): { message: string } | { error: string } {
  const t = TEXT[en ? 'en' : 'es']
  if (outcome === 'sent') return { message: t.sent }
  return { error: outcome === 'rate_limited' ? t.rate_limited : t.resetFailed }
}

export function signInText(outcome: SignInOutcome, en: boolean): string {
  return TEXT[en ? 'en' : 'es'][outcome]
}
