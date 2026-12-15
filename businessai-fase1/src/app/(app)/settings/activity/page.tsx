import Link from 'next/link'
import { redirect } from 'next/navigation'
import { PageHeader, EmptyState } from '@/components/ui/page'
import { createClient } from '@/lib/supabase/server'
import { getActiveMembership } from '@/lib/active-company'
import { ACTIVITY_MODULES, fetchActivity } from '@/lib/activity'
import { APP, formatters } from '@/lib/i18n/app'
import { getLocale } from '@/lib/i18n/server'
import { translator } from '@/lib/i18n/t'

export const dynamic = 'force-dynamic'

const MODULE_LABEL: Record<string, [string, string]> = {
  clients: ['Clientes', 'Clients'], crm: ['CRM', 'CRM'], documents: ['Documentos', 'Documents'], studio: ['Document Studio', 'Document Studio'],
  catalog: ['Catálogo', 'Catalog'], inventory: ['Inventario', 'Inventory'], pos: ['Punto de venta', 'Point of sale'], receivables: ['Por cobrar', 'Receivables'],
  payables: ['Gastos', 'Expenses'], bank: ['Bancos', 'Banking'], accounting: ['Contabilidad', 'Accounting'], budgets: ['Presupuestos', 'Budgets'],
  workforce: ['Personal', 'Workforce'], payroll: ['Nómina', 'Payroll'], team: ['Equipo', 'Team'], assistant: ['Asistente', 'Assistant'],
  scheduler: ['Tareas automáticas', 'Automatic tasks'],
}

type Member = { user_id: string; email: string | null }

export default async function ActivityPage({ searchParams }: { searchParams: Promise<{ module?: string; before?: string }> }) {
  const params = await searchParams
  const locale = await getLocale()
  const tr = translator(locale)
  const f = formatters(locale)
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login?next=/settings/activity')
  const member = await getActiveMembership(supabase, user.id)
  if (!member) redirect('/onboarding')

  const mod = params.module && ACTIVITY_MODULES.includes(params.module) ? params.module : null
  const [{ rows, next }, { data: membersData }] = await Promise.all([
    fetchActivity(supabase, member.companyId, { module: mod, before: params.before ?? null, limit: 50 }),
    supabase.rpc('company_members', { target: member.companyId }),
  ])
  const who = new Map(((membersData ?? []) as Member[]).map((m) => [m.user_id, m.email]))
  const label = (m: string) => (MODULE_LABEL[m] ? MODULE_LABEL[m][locale === 'en' ? 1 : 0] : m)
  const qs = (extra: Record<string, string | null>) => {
    const u = new URLSearchParams()
    for (const [k, v] of Object.entries({ module: mod, ...extra })) if (v) u.set(k, v)
    const s = u.toString()
    return s ? `?${s}` : ''
  }

  return (
    <div className="space-y-6">
      <PageHeader eyebrow={APP[locale].nav.activity} title={tr('Actividad de la empresa', 'Company activity')}
        description={tr('Lo que se hizo en cada módulo, del más reciente al más antiguo. Solo ve los módulos que su rol le permite ver; esta vista no cambia nada.',
          'What was done in each module, newest first. You only see the modules your role lets you see; this view changes nothing.')} />

      <form method="get" className="card flex flex-col gap-3 p-4 sm:flex-row sm:items-end" data-testid="activity-filter">
        <label className="flex flex-col gap-1 text-sm">
          <span className="field-label">{tr('Módulo', 'Module')}</span>
          <select name="module" defaultValue={mod ?? ''} className="field">
            <option value="">{tr('Todos', 'All')}</option>
            {ACTIVITY_MODULES.map((m) => <option key={m} value={m}>{label(m)}</option>)}
          </select>
        </label>
        <button type="submit" className="btn-secondary">{tr('Filtrar', 'Filter')}</button>
      </form>

      <section className="card overflow-hidden" data-testid="activity-list">
        {rows.length === 0 ? (
          <EmptyState icon="clipboard" title={tr('Sin actividad para mostrar', 'No activity to show')}
            description={tr('No hay eventos en los módulos que su rol puede ver.', 'There are no events in the modules your role can see.')} />
        ) : (
          <ul className="divide-y divide-line/70">
            {rows.map((r) => (
              <li key={r.id} className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-center sm:gap-4" data-module={r.module} data-testid="activity-row">
                <time dateTime={r.at} className="w-40 shrink-0 text-xs text-muted">{f.dateTime(r.at)}</time>
                <Link href={r.href} className="w-36 shrink-0 text-sm font-semibold text-fg hover:underline">{label(r.module)}</Link>
                <span className="min-w-0 flex-1 text-sm">
                  <span className="font-mono text-xs text-muted">{r.entity}</span>{' · '}
                  <span className="font-medium">{r.action}</span>
                  {r.ref && <span className="ml-2 break-all text-xs text-muted">{r.ref}</span>}
                </span>
                <span className="shrink-0 text-xs text-muted">{r.actor ? (who.get(r.actor) ?? tr('Usuario', 'User')) : tr('Sistema', 'System')}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
      {next && (
        <div className="flex justify-end">
          <Link href={`/settings/activity${qs({ before: next })}`} className="btn-secondary" data-testid="activity-more">{tr('Más antiguos', 'Older')}</Link>
        </div>
      )}
    </div>
  )
}
