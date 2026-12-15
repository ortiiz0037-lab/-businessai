'use client'
import { useActionState } from 'react'
import { mfaLogin } from '@/app/actions/mfa'

export function MfaLoginForm({ next, en }: { next: string; en: boolean }) {
  const [state, action, pending] = useActionState(mfaLogin, null)
  const msg = state?.error === 'code_format' ? (en ? 'The code has 6 digits.' : 'El código tiene 6 dígitos.')
    : state?.error === 'rate_limited' ? (en ? 'Too many attempts. Wait a minute and try again.' : 'Demasiados intentos. Espera un minuto e inténtalo de nuevo.')
    : state?.error ? (en ? 'That code is not valid. Check the time on your phone and try the current code.' : 'Ese código no es válido. Revisa la hora de tu teléfono y usa el código actual.') : null
  return (
    <form action={action} className="space-y-5" data-testid="mfa-login-form">
      <input type="hidden" name="next" value={next} />
      <div>
        <label htmlFor="code" className="field-label">{en ? 'Verification code' : 'Código de verificación'}</label>
        <input id="code" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" maxLength={7} required autoFocus
          className="field py-3.5 text-center font-mono text-xl tracking-[0.4em]" data-testid="mfa-login-code" aria-invalid={!!msg} />
      </div>
      {msg && <p role="alert" className="alert-danger" data-testid="mfa-login-error">{msg}</p>}
      <button type="submit" disabled={pending} className="btn-primary w-full" data-testid="mfa-login-submit">{pending ? (en ? 'Checking…' : 'Verificando…') : (en ? 'Continue' : 'Continuar')}</button>
    </form>
  )
}
