/**
 * Operational notices for the bell in the app shell: work waiting for THIS user, computed from live rows on
 * every page load (no notification table, nothing to mark read: a notice disappears when the work is done).
 *
 * Each source is gated by the permission that lets the user act on it (has_permission), and the counts are
 * read with the user's own session, so RLS still decides what is visible. A failing source is skipped (never
 * a broken page) — a missing optional draft table (scheduler_runs) just yields no notice.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Locale } from '@/lib/i18n/app'
import { noteMissing, tableSkipped } from './optional-tables'

export type NoticeKey = 'bills_approval' | 'invoices_overdue' | 'reminders_failed' | 'inventory_approval' | 'workforce_requests' | 'assistant_actions' | 'scheduler_errors'
export type OpNotice = { key: NoticeKey; tone: 'info' | 'warning' | 'danger'; text: string; href: string; count: number }

const COPY: Record<NoticeKey, { href: string; tone: OpNotice['tone']; es: (n: number) => string; en: (n: number) => string }> = {
  bills_approval: { href: '/payables', tone: 'warning',   // counted with bill_approve's own rules (limit, self-approval)
    es: (n) => (n === 1 ? '1 factura de suplidor espera su aprobación' : `${n} facturas de suplidor esperan su aprobación`),
    en: (n) => (n === 1 ? '1 vendor bill is waiting for your approval' : `${n} vendor bills are waiting for your approval`) },
  invoices_overdue: { href: '/receivables', tone: 'danger',
    es: (n) => (n === 1 ? '1 factura de cliente está vencida' : `${n} facturas de clientes están vencidas`),
    en: (n) => (n === 1 ? '1 client invoice is overdue' : `${n} client invoices are overdue`) },
  reminders_failed: { href: '/receivables', tone: 'warning',
    es: (n) => (n === 1 ? '1 recordatorio de cobro no se pudo enviar' : `${n} recordatorios de cobro no se pudieron enviar`),
    en: (n) => (n === 1 ? '1 collection reminder could not be sent' : `${n} collection reminders could not be sent`) },
  inventory_approval: { href: '/inventory', tone: 'warning',
    es: (n) => (n === 1 ? '1 orden, ajuste o conteo de inventario espera aprobación' : `${n} órdenes, ajustes o conteos de inventario esperan aprobación`),
    en: (n) => (n === 1 ? '1 inventory order, adjustment or count is waiting for approval' : `${n} inventory orders, adjustments or counts are waiting for approval`) },
  workforce_requests: { href: '/workforce', tone: 'info',
    es: (n) => (n === 1 ? '1 solicitud del personal (licencia, ponche o turno) está pendiente' : `${n} solicitudes del personal (licencias, ponches o turnos) están pendientes`),
    en: (n) => (n === 1 ? '1 staff request (leave, punch or shift) is pending' : `${n} staff requests (leave, punches or shifts) are pending`) },
  assistant_actions: { href: '/assistant', tone: 'info',
    es: (n) => (n === 1 ? 'BusinessAI tiene 1 acción preparada esperando su confirmación' : `BusinessAI tiene ${n} acciones preparadas esperando su confirmación`),
    en: (n) => (n === 1 ? 'BusinessAI has 1 prepared action waiting for your confirmation' : `BusinessAI has ${n} prepared actions waiting for your confirmation`) },
  scheduler_errors: { href: '/settings/automation', tone: 'danger',
    es: (n) => (n === 1 ? '1 tarea automática falló en las últimas 24 horas' : `${n} tareas automáticas fallaron en las últimas 24 horas`),
    en: (n) => (n === 1 ? '1 automatic task failed in the last 24 hours' : `${n} automatic tasks failed in the last 24 hours`) },
}
const ORDER: NoticeKey[] = ['invoices_overdue', 'scheduler_errors', 'bills_approval', 'inventory_approval', 'reminders_failed', 'workforce_requests', 'assistant_actions']

/** Pure: counts → notices (zero / unknown counts produce nothing), most urgent first. */
export function buildNotices(counts: Partial<Record<NoticeKey, number | null>>, locale: Locale): OpNotice[] {
  return ORDER.flatMap((key) => {
    const n = counts[key]
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return []
    const c = COPY[key]
    return [{ key, tone: c.tone, href: c.href, count: n, text: locale === 'en' ? c.en(n) : c.es(n) }]
  })
}

/** Today in Puerto Rico (the platform's business calendar), YYYY-MM-DD. */
export function businessToday(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Puerto_Rico', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}

type Counted = PromiseLike<{ count: number | null; error: unknown }>
const counted = async (q: Counted): Promise<number | null> => { try { const { count, error } = await q; return error ? null : (count ?? 0) } catch { return null } }
const sum = (xs: (number | null)[]) => (xs.every((x) => x === null) ? null : xs.reduce<number>((a, x) => a + (x ?? 0), 0))

export type PendingBill = { total_cents: number | string; submitted_by: string | null; created_by: string | null }
/**
 * Pure: how many pending bills THIS user could approve, with bill_approve's own rules (0024): a limit of -1 forbids,
 * a non-null limit caps the total, and only the owner (or a company that allows it) approves their own bills.
 */
export function approvableBills(bills: PendingBill[], rule: { userId: string; limit: number | null; role: string | null; selfOk: boolean }): number {
  if (rule.limit === -1) return 0
  return bills.filter((b) => (rule.limit === null || Number(b.total_cents) <= rule.limit)
    && (rule.role === 'owner' || rule.selfOk || (b.submitted_by !== rule.userId && b.created_by !== rule.userId))).length
}

async function billsToApprove(supabase: SupabaseClient, companyId: string, userId: string): Promise<number | null> {
  try {
    const [lim, role, settings, bills] = await Promise.all([
      supabase.rpc('payables_approval_limit', { target: companyId }),
      supabase.rpc('payables_role', { target: companyId }),
      supabase.from('payables_settings').select('allow_self_approval').eq('company_id', companyId).maybeSingle(),
      supabase.from('bills').select('total_cents, submitted_by, created_by').eq('company_id', companyId).eq('status', 'pending_approval').limit(500),
    ])
    if (lim.error || role.error || bills.error) return null
    const limit = lim.data === null || lim.data === undefined ? null : Number(lim.data)
    return approvableBills((bills.data ?? []) as PendingBill[], { userId, limit, role: (role.data as string | null) ?? null,
      selfOk: !settings.error && (settings.data as { allow_self_approval?: boolean } | null)?.allow_self_approval === true })
  } catch { return null }
}

export async function fetchOperationalNotices(supabase: SupabaseClient, companyId: string, userId: string, locale: Locale, now = new Date()): Promise<OpNotice[]> {
  const perms = ['payables.approve', 'receivables.view', 'receivables.manage', 'inventory.approve', 'workforce.manage', 'company.settings.manage'] as const
  const allowed = new Map<string, boolean>()
  await Promise.all(perms.map(async (p) => {
    try { const { data, error } = await supabase.rpc('has_permission', { target: companyId, permission: p }); allowed.set(p, !error && data === true) } catch { allowed.set(p, false) }
  }))
  const head = (table: string) => supabase.from(table).select('id', { count: 'exact', head: true }).eq('company_id', companyId)
  const today = businessToday(now)
  const since = new Date(now.getTime() - 86_400_000).toISOString()
  const pending = <T>(on: boolean, f: () => Promise<T>) => (on ? f() : Promise.resolve(null))

  const [bills, overdue, failed, inv, wf, actions, sched] = await Promise.all([
    pending(allowed.get('payables.approve')!, () => billsToApprove(supabase, companyId, userId)),
    pending(allowed.get('receivables.view')!, () => counted(head('documents').eq('document_type', 'invoice').in('status', ['sent', 'overdue']).lt('due_date', today))),
    pending(allowed.get('receivables.manage')!, () => counted(head('collection_reminders').eq('status', 'failed'))),
    pending(allowed.get('inventory.approve')!, async () => sum(await Promise.all([
      counted(head('purchase_orders').eq('status', 'pending_approval')),
      counted(head('inventory_adjustments').eq('status', 'pending')),
      counted(head('inventory_counts').eq('status', 'submitted')),
    ]))),
    pending(allowed.get('workforce.manage')!, async () => sum(await Promise.all([
      counted(head('leave_requests').eq('status', 'pending')),
      counted(head('punch_corrections').eq('status', 'pending')),
      counted(head('shift_change_requests').eq('status', 'pending')),
    ]))),
    counted(head('assistant_actions').eq('user_id', userId).eq('status', 'proposed').gt('expires_at', now.toISOString())),
    pending(allowed.get('company.settings.manage')! && !tableSkipped('scheduler_runs'), async () => {
      try {
        const { count, error } = await head('scheduler_runs').eq('status', 'error').gte('created_at', since)
        if (error) { noteMissing('scheduler_runs', error); return null }
        return count ?? 0
      } catch { return null }
    }),
  ])
  return buildNotices({ bills_approval: bills, invoices_overdue: overdue, reminders_failed: failed, inventory_approval: inv, workforce_requests: wf,
    assistant_actions: actions, scheduler_errors: sched }, locale)
}
