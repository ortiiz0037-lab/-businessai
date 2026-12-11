/** Panel: key figures of the company and prioritised recommendations. (SERVER ONLY; rules in src/lib/assistant/tools.ts.) */
import { fetchAllPages, complete } from '@/lib/supabase/paged'
import { z } from 'zod'
import { toCents } from '@/lib/finance/money'
import { loadBalance } from '@/lib/finance/finance-page'
import { supervises, def, money, monthStart, dbFail, out } from '@/lib/assistant/kit'

export const overview = def({
  name: 'get_business_overview',
  description: 'Key figures of the active company today, computed in the database over every record: receivables (open and overdue), invoices issued and payments received this month, open payables (per currency) and cash per the posted ledger. Sections the user may not see are listed in not_authorized.',
  schema: z.object({}).strict(),
  minTier: 'P2',
  allowed: (a) => a.perms['receivables.view'] || a.perms['documents.view'] || a.perms['payments.view'] || a.perms['payables.view'] || a.perms['accounting.view'],
  async run(ctx) {
    const { supabase, companyId, access: { perms }, today } = ctx
    const ms = monthStart(today)
    const data: Record<string, unknown> = { as_of: today, currency: ctx.currency }
    const denied: string[] = []
    await Promise.all([
      (async () => {
        if (!perms['receivables.view']) return denied.push('receivables')
        const { data: r, error } = await supabase.rpc('assistant_ar_summary', { target: companyId, client: null }); dbFail(error)
        const s = ((r ?? []) as { open_count: number; open_cents: string; overdue_count: number; overdue_cents: string }[])[0]
        data.receivables = { open_invoices: s?.open_count ?? 0, open_balance: money(s?.open_cents), overdue_invoices: s?.overdue_count ?? 0, overdue_balance: money(s?.overdue_cents) }
      })(),
      (async () => {
        if (!perms['documents.view']) return denied.push('invoiced_this_month')
        const { data: r, error } = await supabase.rpc('assistant_invoiced', { target: companyId, from_date: ms, to_date: today }); dbFail(error)
        const s = ((r ?? []) as { invoices: number; total_cents: string }[])[0]
        data.invoiced_this_month = { invoices: s?.invoices ?? 0, total: money(s?.total_cents), from: ms, to: today }
      })(),
      (async () => {
        if (!perms['payments.view']) return denied.push('collected_this_month')
        const { data: r, error } = await supabase.rpc('assistant_collected', { target: companyId, from_date: ms, to_date: today }); dbFail(error)
        const s = ((r ?? []) as { payments: number; total_cents: string }[])[0]
        data.collected_this_month = { payments: s?.payments ?? 0, total: money(s?.total_cents), from: ms, to: today }
      })(),
      (async () => {
        if (!perms['payables.view']) return denied.push('payables')
        const { data: r, error } = await supabase.rpc('assistant_ap_summary', { target: companyId }); dbFail(error)
        data.payables = ((r ?? []) as { currency: string; open_count: number; open_cents: string; overdue_count: number; overdue_cents: string }[])
          .map((x) => ({ currency: x.currency, open_bills: x.open_count, open_balance: money(x.open_cents), overdue_bills: x.overdue_count, overdue_balance: money(x.overdue_cents) }))
      })(),
      (async () => {
        if (!perms['accounting.view']) return denied.push('cash')
        const { rows, error } = await loadBalance(supabase, companyId, today)
        if (error) { data.cash = { available: false }; return }
        data.cash = { available: true, balance: money(rows.filter((r) => r.section === 'cash').reduce((s, r) => s + toCents(r.amount_cents), 0n)), source: 'posted general ledger' }
      })(),
    ])
    data.not_authorized = denied
    return out(data, { open_invoices: 'count', open_balance: 'money', overdue_invoices: 'count', overdue_balance: 'money', invoices: 'count', total: 'money', payments: 'count',
      open_bills: 'count', overdue_bills: 'count', balance: 'money', as_of: 'date', from: 'date', to: 'date' },
      { source: 'assistant_ar_summary, assistant_invoiced, assistant_collected, assistant_ap_summary, fs_balance_sheet', complete: true, currency: ctx.currency, as_of: today })
  },
})


export type Signal = { key: string; area: string; priority: 'high' | 'medium' | 'low'; reason: string; figures: Record<string, unknown>; next_step: string; link: string }
export function rankSignals(signals: Signal[]): Signal[] {
  const p = { high: 0, medium: 1, low: 2 }
  return [...signals].sort((a, b) => p[a.priority] - p[b.priority] || a.key.localeCompare(b.key))
}

export const recommendations = def({
  name: 'get_recommendations',
  description: 'Prioritised recommendations for the active company computed by explicit rules over its real records (overdue receivables, broken or expired payment promises, bills due or overdue, unreconciled bank lines, overdue CRM follow-ups, pending leave requests). Each item has the rule that fired (reason), its verified figures, the suggested next step and a link. Explain WHY using the reason and figures; never add recommendations that are not here.',
  schema: z.object({}).strict(),
  minTier: 'P2',
  allowed: (a) => a.perms['receivables.view'] || a.perms['payables.view'] || a.perms['bank.view'] || a.perms['crm.view'] || supervises(a),
  async run(ctx) {
    const { supabase, companyId, access: { perms }, today } = ctx
    const es = ctx.locale !== 'en'
    const signals: Signal[] = []
    const denied: string[] = []
    const soon = new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10)
    await Promise.all([
      (async () => {
        if (!perms['receivables.view']) return denied.push('receivables')
        const { data, error } = await fetchAllPages((a, b) => supabase.rpc('ar_aging', { target: companyId, as_of: today }).order('overdue_cents', { ascending: false }).order('total_cents', { ascending: false }).order('client_id').range(a, b)).then(complete); if (error) return
        const rows = ((data ?? []) as { client_id: string; client_name: string; overdue_cents: number | string; b61_90: number | string; b90_plus: number | string; oldest_days: number }[]).filter((r) => toCents(r.overdue_cents) > 0n)
        if (!rows.length) return
        const old = rows.filter((r) => toCents(r.b61_90) + toCents(r.b90_plus) > 0n)
        signals.push({ key: 'receivables_overdue', area: 'receivables', priority: old.length ? 'high' : 'medium',
          reason: es ? 'Hay facturas vencidas sin cobrar; las de más de dos meses son las más difíciles de recuperar.' : 'There are unpaid overdue invoices; those over two months are the hardest to recover.',
          figures: { clients_overdue: rows.length, overdue_total: money(rows.reduce((n, r) => n + toCents(r.overdue_cents), 0n)), clients_over_60_days: old.length,
            top_clients: rows.slice(0, 3).map((r) => ({ client: r.client_name, client_id: r.client_id, overdue: money(r.overdue_cents), oldest_days_past_due: Math.max(0, Number(r.oldest_days ?? 0)) })) },
          next_step: es ? 'Preparar cartas de cobro (borrador en Studio, con confirmación) para los clientes principales y registrar promesas de pago.' : 'Prepare collection letters (Studio drafts, confirmed by you) for the top clients and record payment promises.',
          link: '/receivables' })
      })(),
      (async () => {
        if (!perms['receivables.view']) return
        const { data, error } = await supabase.from('payment_promises').select('id, status, promised_date', { count: 'exact' }).eq('company_id', companyId)
          .or(`status.eq.broken,and(status.eq.pending,promised_date.lt.${today})`).limit(200); if (error) return
        const rows = (data ?? []) as { status: string; promised_date: string }[]
        if (!rows.length) return
        signals.push({ key: 'promises_not_kept', area: 'receivables', priority: 'high',
          reason: es ? 'Hay promesas de pago incumplidas o vencidas sin resolver.' : 'There are broken or expired payment promises that are not resolved.',
          figures: { broken: rows.filter((r) => r.status === 'broken').length, expired_pending: rows.filter((r) => r.status === 'pending').length },
          next_step: es ? 'Contactar a esos clientes y actualizar la promesa (cumplida, nueva fecha o cancelada).' : 'Contact those clients and update the promise (kept, new date or cancelled).', link: '/receivables' })
      })(),
      (async () => {
        if (!perms['payables.view']) return denied.push('payables')
        const { data, error } = await supabase.from('bills').select('id, due_date, total_cents, paid_cents, currency').eq('company_id', companyId)
          .in('status', ['approved', 'scheduled', 'partially_paid']).not('due_date', 'is', null).lte('due_date', soon).limit(500); if (error) return
        const rows = (data ?? []) as { due_date: string; total_cents: number; paid_cents: number; currency: string }[]
        if (!rows.length) return
        const overdue = rows.filter((r) => r.due_date < today)
        const due = (xs: typeof rows) => money(xs.filter((r) => r.currency === ctx.currency).reduce((n, r) => n + BigInt(r.total_cents) - BigInt(r.paid_cents), 0n))
        signals.push({ key: 'payables_due', area: 'payables', priority: overdue.length ? 'high' : 'medium',
          reason: es ? 'Hay gastos aprobados vencidos o que vencen en la próxima semana.' : 'There are approved bills overdue or due within the next week.',
          figures: { overdue_bills: overdue.length, overdue_balance: due(overdue), due_next_7_days: rows.length - overdue.length, due_next_7_days_balance: due(rows.filter((r) => r.due_date >= today)), currency: ctx.currency },
          next_step: es ? 'Revisar el flujo de caja y programar o registrar esos pagos en Gastos (cada pago se confirma en su pantalla).' : 'Check cash and schedule or record those payments in Expenses (each payment is confirmed on its screen).',
          link: '/payables' })
      })(),
      (async () => {
        if (!perms['bank.view']) return denied.push('bank')
        const { data, error } = await supabase.rpc('assistant_bank_summary', { target: companyId, at_date: today }); if (error) return
        const rows = ((data ?? []) as { unmatched_count: number | string; unmatched_cents: string }[]).filter((r) => Number(r.unmatched_count) > 0)
        if (!rows.length) return
        signals.push({ key: 'bank_unreconciled', area: 'bank', priority: 'medium',
          reason: es ? 'Hay movimientos bancarios sin conciliar: los saldos del libro pueden no reflejar el banco.' : 'There are unreconciled bank lines: ledger balances may not match the bank.',
          figures: { accounts: rows.length, unmatched_lines: rows.reduce((n, r) => n + Number(r.unmatched_count), 0), unmatched_amount: money(rows.reduce((n, r) => n + toCents(r.unmatched_cents), 0n)) },
          next_step: es ? 'Conciliar los movimientos pendientes en Bancos.' : 'Reconcile the pending lines in Banking.', link: '/bank' })
      })(),
      (async () => {
        if (!perms['crm.view']) return denied.push('crm')
        const { count, error } = await supabase.from('crm_activities').select('id', { count: 'exact', head: true }).eq('company_id', companyId).eq('status', 'pending')
          .not('due_at', 'is', null).lt('due_at', new Date().toISOString()); if (error || !count) return
        signals.push({ key: 'crm_followups_overdue', area: 'crm', priority: 'medium',
          reason: es ? 'Hay seguimientos de clientes vencidos en el CRM.' : 'There are overdue client follow-ups in the CRM.',
          figures: { overdue_followups: count }, next_step: es ? 'Completar o reprogramar esos seguimientos.' : 'Complete or reschedule those follow-ups.', link: '/crm/activities?view=overdue' })
      })(),
      (async () => {
        if (!supervises(ctx.access)) return denied.push('workforce')
        const { count, error } = await supabase.from('leave_requests').select('id', { count: 'exact', head: true }).eq('company_id', companyId).eq('status', 'pending'); if (error || !count) return
        signals.push({ key: 'leave_requests_pending', area: 'workforce', priority: 'low',
          reason: es ? 'Hay solicitudes de ausencia esperando una decisión.' : 'There are leave requests waiting for a decision.',
          figures: { pending_requests: count }, next_step: es ? 'Aprobar o rechazar las solicitudes en Personal.' : 'Approve or reject the requests in Workforce.', link: '/workforce/requests' })
      })(),
    ])
    const ranked = rankSignals(signals)
    return out({ as_of: today, recommendations_count: ranked.length, recommendations: ranked, not_authorized: denied },
      { as_of: 'date', recommendations_count: 'count', clients_overdue: 'count', overdue_total: 'money', clients_over_60_days: 'count', client: 'text', client_id: 'text', overdue: 'money',
        oldest_days_past_due: 'count', broken: 'count', expired_pending: 'count', overdue_bills: 'count', overdue_balance: 'money', due_next_7_days: 'count', due_next_7_days_balance: 'money',
        accounts: 'count', unmatched_lines: 'count', unmatched_amount: 'money', overdue_followups: 'count', pending_requests: 'count', key: 'text', area: 'text', priority: 'text',
        reason: 'text', next_step: 'text', currency: 'text' },
      { source: 'ar_aging, payment_promises, bills, assistant_bank_summary, crm_activities, leave_requests', complete: true, as_of: today, currency: ctx.currency })
  },
})

