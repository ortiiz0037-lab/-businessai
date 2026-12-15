import { redirect } from 'next/navigation'
import { AuthCard } from '@/components/auth-card'
import { AUTH } from '@/lib/i18n/auth'
import { pageLocale } from '@/lib/i18n/server'
import { createClient } from '@/lib/supabase/server'
import { factorPending, needsSecondFactor } from '@/lib/auth/mfa'
import { safeNext } from '@/lib/validators'
import { signOut } from '@/app/actions/auth'
import { MfaLoginForm } from './form'

export default async function MfaLoginPage({ searchParams }: { searchParams: Promise<{ next?: string; lang?: string }> }) {
  const { next, lang } = await searchParams
  const locale = await pageLocale(lang)
  const en = locale === 'en'
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')
  const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
  // the cookie session may predate the factor (another device): also ask with the user's current factors
  if (!needsSecondFactor(aal) && !factorPending(user.factors, aal?.currentLevel)) redirect(safeNext(next))
  return (
    <AuthCard title={en ? 'Two-step verification' : 'Verificación en dos pasos'}
      subtitle={en ? 'Enter the 6-digit code from your authenticator app.' : 'Escribe el código de 6 dígitos de tu aplicación de autenticación.'}
      copy={AUTH[locale]} lang={locale} langHref={`/login/mfa?${new URLSearchParams({ ...(next ? { next } : {}), lang: en ? 'es' : 'en' })}`}
      footer={<form action={signOut}><button className="text-sm font-semibold text-muted underline-offset-4 hover:text-fg hover:underline">{en ? 'Use another account' : 'Usar otra cuenta'}</button></form>}>
      <MfaLoginForm next={safeNext(next)} en={en} />
    </AuthCard>
  )
}
