import Link from 'next/link'
import { redirect } from 'next/navigation'
import { PageHeader, EmptyState } from '@/components/ui/page'
import { Flash } from '@/components/accounting-nav'
import { createClient } from '@/lib/supabase/server'
import { getActiveMembership } from '@/lib/active-company'
import { APP, formatters } from '@/lib/i18n/app'
import { getLocale } from '@/lib/i18n/server'
import { translator } from '@/lib/i18n/t'
import { isMissingTable } from '@/lib/optional-tables'
import { jobViews, lastAutomaticPass, runSummary, schedulerReadiness, type RunRow } from '@/lib/scheduler'
import { runSchedulerNow, setSchedulerJob } from '@/app/actions/scheduler'

export const dynamic = 'force-dynamic'

const JOB: Record<string, [string, string, string, string]> = {
  recurring_bills: ['Gastos recurrentes', 'Recurring expenses', 'Crea las facturas de suplidor de los gastos recurrentes vencidos (nunca las aprueba ni las paga).', 'Creates the vendor bills of due recurring expenses (never approves or pays them).'],
  ar_refresh: ['Seguimiento de cobros', 'Collections follow-up', 'Resuelve promesas de pago vencidas y prepara recordatorios según la configuración de cobros (el envío por correo tiene su propio interruptor).', 'Resolves due payment promises and prepares reminders per the collections settings (e-mail sending has its own switch).'],
  invoices_overdue: ['Facturas vencidas', 'Overdue invoices', 'Marca como vencidas las facturas emitidas cuya fecha de vencimiento pasó (no registra nada en contabilidad ni envía correos).', 'Marks issued invoices past their due date as overdue (posts nothing to the ledger and sends no e-mail).'],
  wf_meal_sweep: ['Alertas de comida (Personal)', 'Meal alerts (Workforce)', '', ''],
  reminder_send: ['Envío de recordatorios', 'Reminder sending', '', ''],
}
const STATUS: Record<string, [string, string]> = { ok: ['Completado', 'Done'], error: ['Error', 'Error'], paused: ['En pausa', 'Paused'], not_allowed: ['Sin permiso', 'Not allowed'] }

export default async function AutomationPage({ searchParams }: { searchParams: Promise<{ done?: string; error?: string; job?: string; summary?: string }> }) {
  const sp = await searchParams
  const locale = await getLocale()
  const tr = translator(locale)
  const f = formatters(locale)
  const en = locale === 'en' ? 1 : 0
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login?next=/settings/automation')
  const member = await getActiveMembership(supabase, user.id)
  if (!member) redirect('/onboarding')

  const { data: canManage } = await supabase.rpc('has_permission', { target: member.companyId, permission: 'company.settings.manage' })
  const header = (
    <PageHeader eyebrow={APP[locale].nav.automation} title={tr('Tareas automáticas', 'Automatic tasks')}
      description={tr('Lo que BusinessAI hace solo en segundo plano para esta empresa: puede pausar cada tarea, ejecutarla ahora y ver cada pasada. Ninguna tarea aprueba, paga ni registra pagos.',
        'What BusinessAI does on its own in the background for this company: pause each task, run it now and see every pass. No task approves, pays or records payments.')} />
  )
  if (canManage !== true) {
    return <div className="space-y-6">{header}<EmptyState icon="lock" title={tr('Sin acceso', 'No access')}
      description={tr('Solo quien administra la configuración de la empresa ve y controla las tareas automáticas.', 'Only who manages the company settings sees and controls the automatic tasks.')} /></div>
  }

  const [runsQ, settingsQ, lastQ] = await Promise.all([
    supabase.from('scheduler_runs').select('*').eq('company_id', member.companyId).order('created_at', { ascending: false }).limit(100),
    supabase.from('scheduler_settings').select('job, enabled').eq('company_id', member.companyId),
    supabase.rpc('scheduler_last_pass', { target: member.companyId }),
  ])
  const ready = schedulerReadiness()
  const yesNo = (b: boolean) => (b ? tr('Configurado', 'Configured') : tr('Falta', 'Missing'))
  const readiness = (
    <section className="card space-y-2 p-4" data-testid="automation-readiness">
      <h2 className="text-sm font-semibold">{tr('Configuración del servidor', 'Server configuration')}</h2>
      <ul className="grid gap-1 text-sm sm:grid-cols-3">
        <li data-ok={ready.cronSecret}>{tr('Clave del programador (CRON_SECRET)', 'Scheduler key (CRON_SECRET)')}: <strong>{yesNo(ready.cronSecret)}</strong></li>
        <li data-ok={ready.serviceRole}>{tr('Clave de servicio de la base de datos', 'Database service key')}: <strong>{yesNo(ready.serviceRole)}</strong></li>
        <li data-ok={ready.email}>{tr('Proveedor de correo', 'E-mail provider')}: <strong>{yesNo(ready.email)}</strong></li>
      </ul>
      <p className="text-xs text-muted">{tr('Solo se comprueba si existen (nunca se muestran). Que algo llame a la pasada con regularidad no se puede ver desde aquí: lo confirma la «última pasada automática».',
        'Only their presence is checked (never shown). Whether something calls the pass regularly cannot be seen from here: the “last automatic pass” confirms it.')}</p>
    </section>
  )

  if (isMissingTable(runsQ.error)) {
    return (
      <div className="space-y-6">{header}{readiness}
        <EmptyState icon="clock" title={tr('No activado en esta base de datos', 'Not enabled in this database')}
          description={tr('Las tareas automáticas y sus controles dependen de migraciones que aún no se han aplicado aquí. Nada se ejecuta solo hasta entonces.',
            'The automatic tasks and their controls depend on migrations not applied here yet. Nothing runs on its own until then.')} />
      </div>
    )
  }
  const controls = !isMissingTable(settingsQ.error)
  const runs = (runsQ.data ?? []) as RunRow[]
  const views = jobViews(runs, (settingsQ.data ?? []) as { job: string; enabled: boolean }[])
  const lastAuto = (!lastQ.error && typeof lastQ.data === 'string' ? lastQ.data : null) ?? lastAutomaticPass(runs)
  const summary = (sp.summary ?? '').split(',').filter(Boolean).map((x) => x.split(':'))
  const done = sp.done === 'paused' ? tr('Tarea en pausa.', 'Task paused.') : sp.done === 'resumed' ? tr('Tarea reanudada.', 'Task resumed.')
    : sp.done === 'ran' ? tr('Tareas ejecutadas: ', 'Tasks run: ') + summary.map(([j, s, n]) => `${JOB[j]?.[en] ?? j} — ${STATUS[s]?.[en] ?? s}${s === 'ok' ? ` (${n})` : ''}`).join('; ') : null
  const error = !sp.error ? null : sp.error === 'rate_limited' ? tr('Ya se ejecutó hace menos de 5 minutos. Inténtelo más tarde.', 'It already ran less than 5 minutes ago. Try again later.')
    : sp.error === 'forbidden' ? tr('Su rol no permite esta acción.', 'Your role does not allow this action.')
    : sp.error === 'in_progress' ? tr('Ya hay una ejecución en curso.', 'A run is already in progress.')
    : sp.error === 'unavailable' ? tr('Los controles aún no están disponibles en esta base de datos.', 'The controls are not available in this database yet.')
    : tr('No se pudo completar. Inténtelo de nuevo.', 'It could not be completed. Try again.')

  return (
    <div className="space-y-6">
      {header}
      <Flash done={done} error={error} />
      {readiness}
      <p className="text-sm" data-testid="automation-last-pass">{tr('Última pasada automática', 'Last automatic pass')}: <strong>{lastAuto ? f.dateTime(lastAuto) : tr('ninguna registrada', 'none recorded')}</strong></p>

      <section className="card divide-y divide-line/70" data-testid="automation-jobs">
        {views.map((v) => (
          <div key={v.job} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center" data-testid="automation-job" data-job={v.job} data-enabled={v.enabled}>
            <div className="min-w-0 flex-1">
              <p className="font-semibold">{JOB[v.job][en]} <span className={`ml-2 text-xs ${v.enabled ? 'text-success' : 'text-warning'}`}>{v.enabled ? tr('Activa', 'On') : tr('En pausa', 'Paused')}</span></p>
              <p className="text-sm text-muted">{JOB[v.job][2 + en]}</p>
              <p className="mt-1 text-xs text-muted">
                {tr('Última ejecución', 'Last run')}: {v.last ? `${f.dateTime(v.last.created_at)} · ${STATUS[v.last.status]?.[en] ?? v.last.status}${runSummary(v.last) ? ` · ${runSummary(v.last)}` : ''}` : tr('nunca', 'never')}
                {v.lastError && v.lastError !== v.last && <> · {tr('último error', 'last error')}: {f.dateTime(v.lastError.created_at)}</>}
              </p>
            </div>
            {controls && <form action={setSchedulerJob}>
              <input type="hidden" name="job" value={v.job} />
              <input type="hidden" name="enabled" value={v.enabled ? 'false' : 'true'} />
              <button type="submit" className="btn-secondary btn-sm" data-testid={`automation-toggle-${v.job}`}>{v.enabled ? tr('Pausar', 'Pause') : tr('Reanudar', 'Resume')}</button>
            </form>}
          </div>
        ))}
      </section>

      {!controls && <p className="alert-warning p-4 text-sm" data-testid="automation-no-controls">{tr('Las tareas se ejecutan, pero pausarlas o ejecutarlas ahora requiere una migración que aún no se ha aplicado en esta base de datos.',
        'The tasks run, but pausing them or running them now needs a migration not applied in this database yet.')}</p>}
      {controls && <form action={runSchedulerNow} className="card flex flex-col gap-2 p-4 sm:flex-row sm:items-center">
        <p className="flex-1 text-sm text-muted">{tr('Ejecuta ahora las tareas activas de esta empresa que su rol permite (gastos recurrentes requiere administrar gastos; cobros y facturas vencidas requieren administrar cobros). Máximo una vez cada 5 minutos. No envía correos.',
          'Runs now the active tasks of this company your role allows (recurring expenses needs expenses management; collections and overdue invoices need receivables management). At most once every 5 minutes. Sends no e-mail.')}</p>
        <button type="submit" className="btn btn-primary btn-sm" data-testid="automation-run-now">{tr('Ejecutar ahora', 'Run now')}</button>
      </form>}

      <section className="card overflow-hidden" data-testid="automation-runs">
        <h2 className="px-4 pt-4 text-sm font-semibold">{tr('Historial', 'History')}</h2>
        {runs.length === 0 ? (
          <p className="p-4 text-sm text-muted">{tr('Aún no hay pasadas registradas para esta empresa.', 'No passes recorded for this company yet.')}</p>
        ) : (
          <ul className="divide-y divide-line/70">
            {runs.slice(0, 30).map((r) => (
              <li key={r.id} className="flex flex-col gap-1 px-4 py-2 text-sm sm:flex-row sm:gap-4" data-testid="automation-run" data-status={r.status}>
                <time dateTime={r.created_at} className="w-40 shrink-0 text-xs text-muted">{f.dateTime(r.created_at)}</time>
                <span className="w-48 shrink-0 font-medium">{JOB[r.job]?.[en] ?? r.job}</span>
                <span className="w-24 shrink-0">{r.result && 'setting' in r.result ? (r.result.setting === 'paused' ? tr('Pausada', 'Paused') : tr('Reanudada', 'Resumed')) : STATUS[r.status]?.[en] ?? r.status}</span>
                <span className="min-w-0 flex-1 break-words text-xs text-muted">{r.status === 'error' ? r.error : runSummary(r)}{(r.trigger ?? 'cron') === 'manual' ? ` · ${tr('manual', 'manual')}` : ''}</span>
              </li>
            ))}
          </ul>
        )}
        <p className="px-4 pb-4 pt-2 text-xs"><Link href="/settings/activity?module=scheduler" className="underline">{tr('Ver en la actividad de la empresa', 'See in company activity')}</Link></p>
      </section>
    </div>
  )
}
