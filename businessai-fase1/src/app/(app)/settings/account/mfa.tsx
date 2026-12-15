'use client'
import { useActionState } from 'react'
import { mfaEnroll, type EnrollState } from '@/app/actions/mfa'

const ERR: Record<string, [string, string]> = {
  code_format: ['El código tiene 6 dígitos.', 'The code has 6 digits.'],
  code_invalid: ['Ese código no es válido. Usa el código actual de la aplicación.', 'That code is not valid. Use the app’s current code.'],
  enroll_failed: ['No se pudo iniciar la activación. Inténtalo de nuevo.', 'Could not start the setup. Try again.'],
  auth: ['Tu sesión expiró. Vuelve a entrar.', 'Your session expired. Sign in again.'],
}

export function MfaEnroll({ en }: { en: boolean }) {
  const tr = (es: string, e: string) => (en ? e : es)
  const [state, action, pending] = useActionState<EnrollState, FormData>(mfaEnroll, { step: 'start' })
  const error = state.error ? ERR[state.error]?.[en ? 1 : 0] ?? state.error : null
  if (state.step === 'done') return <p role="status" className="alert-success" data-testid="mfa-enabled">{tr('Verificación en dos pasos activada. La próxima vez que entres te pediremos el código.', 'Two-step verification is on. Next time you sign in we will ask for the code.')}</p>
  if (state.step === 'verify') return (
    <form action={action} className="space-y-4" data-testid="mfa-enroll-verify">
      <input type="hidden" name="op" value="verify" />
      <ol className="list-decimal space-y-1 pl-5 text-sm text-muted">
        <li>{tr('Abre tu aplicación de autenticación (Google Authenticator, Microsoft Authenticator, 1Password…).', 'Open your authenticator app (Google Authenticator, Microsoft Authenticator, 1Password…).')}</li>
        <li>{tr('Escanea el código QR o escribe la clave.', 'Scan the QR code or type the key.')}</li>
        <li>{tr('Escribe el código de 6 dígitos que muestra.', 'Type the 6-digit code it shows.')}</li>
      </ol>
      {/* eslint-disable-next-line @next/next/no-img-element -- a data: URL from Supabase Auth, not an optimizable asset */}
      {state.qr && <img src={state.qr} alt={tr('Código QR para la aplicación de autenticación', 'QR code for the authenticator app')} width={176} height={176} className="rounded-lg bg-white p-2" />}
      <p className="text-sm text-muted">{tr('Clave', 'Key')}: <code className="break-all font-mono text-fg" data-testid="mfa-secret">{state.secret}</code></p>
      <label className="block text-sm text-fg">{tr('Código', 'Code')}
        <input name="code" inputMode="numeric" autoComplete="one-time-code" maxLength={7} required className="field mt-1 h-11 w-40 text-center font-mono tracking-[0.3em]" data-testid="mfa-enroll-code" />
      </label>
      {error && <p role="alert" className="alert-danger" data-testid="mfa-enroll-error">{error}</p>}
      <button type="submit" disabled={pending} className="btn-primary min-h-11" data-testid="mfa-enroll-confirm">{tr('Activar', 'Turn on')}</button>
    </form>
  )
  return (
    <form action={action} className="space-y-3" data-testid="mfa-enroll-start">
      <input type="hidden" name="op" value="start" />
      <label className="block text-sm text-fg">{tr('Nombre del dispositivo (opcional)', 'Device name (optional)')}
        <input name="name" maxLength={40} className="field mt-1 h-11 w-full" placeholder={tr('Mi teléfono', 'My phone')} />
      </label>
      {error && <p role="alert" className="alert-danger">{error}</p>}
      <button type="submit" disabled={pending} className="btn-primary min-h-11" data-testid="mfa-enroll-begin">{tr('Activar la verificación en dos pasos', 'Turn on two-step verification')}</button>
    </form>
  )
}
