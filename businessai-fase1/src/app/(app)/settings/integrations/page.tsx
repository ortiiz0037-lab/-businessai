import { redirect } from 'next/navigation'
import { PageHeader, EmptyState } from '@/components/ui/page'
import { createClient } from '@/lib/supabase/server'
import { getActiveMembership } from '@/lib/active-company'
import { APP } from '@/lib/i18n/app'
import { getLocale } from '@/lib/i18n/server'
import { translator } from '@/lib/i18n/t'
import { INTEGRATION_NAMES, integrationReadiness, type IntegrationState } from '@/lib/integrations/readiness'

export const dynamic = 'force-dynamic'

const STATE: Record<IntegrationState, [string, string, string]> = {
  configured: ['Configurada (no verificada)', 'Configured (not verified)', 'text-success'],
  sandbox: ['Sandbox del proveedor (datos de prueba)', 'Provider sandbox (test data)', 'text-warning'],
  test_double: ['Doble de pruebas local', 'Local test double', 'text-warning'],
  missing: ['Falta configurar', 'Not configured', 'text-muted'],
  invalid: ['Configuración inválida', 'Invalid configuration', 'text-danger'],
  disabled: ['Desactivada', 'Disabled', 'text-muted'],
  not_used: ['No se usa', 'Not used', 'text-muted'],
}

/** External services: what each needs and what the app does without it. Presence only; no provider is called. */
export default async function IntegrationsPage() {
  const locale = await getLocale()
  const tr = translator(locale)
  const en = locale === 'en' ? 1 : 0
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login?next=/settings/integrations')
  const member = await getActiveMembership(supabase, user.id)
  if (!member) redirect('/onboarding')
  const { data: canManage } = await supabase.rpc('has_permission', { target: member.companyId, permission: 'company.settings.manage' })
  const header = <PageHeader eyebrow={APP[locale].nav.integrations} title={tr('Integraciones externas', 'External integrations')}
    description={tr('Qué servicio externo usa cada función, si este servidor tiene su configuración y qué hace la app sin él. Solo se comprueba que las variables existan y tengan el formato correcto: «configurada» no significa probada; nunca se muestran valores.',
      'Which external service each feature uses, whether this server has its configuration and what the app does without it. Only presence and format are checked: “configured” does not mean tested; values are never shown.')} />
  if (canManage !== true) return <div className="space-y-6">{header}<EmptyState icon="lock" title={tr('Sin acceso', 'No access')} description={tr('Solo quien administra la configuración de la empresa ve este estado.', 'Only who manages the company settings sees this status.')} /></div>
  const items = integrationReadiness()
  return (
    <div className="space-y-6">
      {header}
      <section className="card divide-y divide-line/70" data-testid="integrations-list">
        {items.map((x) => (
          <div key={x.id} className="flex flex-col gap-1 p-4" data-testid="integration" data-id={x.id} data-state={x.state}>
            <p className="font-semibold">{INTEGRATION_NAMES[x.id] ?? x.id} <span className={`ml-2 text-xs ${STATE[x.state][2]}`}>{STATE[x.state][en]}</span></p>
            <p className="text-sm">{x.unlocks[en]}</p>
            <p className="text-xs text-muted">{tr('Sin ella: ', 'Without it: ')}{x.without[en]}</p>
            {x.needs.length > 0 && <p className="text-xs">{tr('Variables del servidor que faltan o no son válidas: ', 'Server variables missing or invalid: ')}<code className="font-mono">{x.needs.join(', ')}</code> · {x.docs}</p>}
          </div>
        ))}
      </section>
      <p className="text-xs text-muted">{tr('Las variables se definen en el proveedor de hospedaje (no en esta pantalla). Ver .env.example.', 'Variables are set at the hosting provider (not on this screen). See .env.example.')}</p>
    </div>
  )
}
