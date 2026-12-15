/** Payables: bills and budget status. (SERVER ONLY; rules in src/lib/assistant/tools.ts.) */
import { z } from 'zod'
import { toCents } from '@/lib/finance/money'
import type { Kind } from '@/lib/intelligence/facts'
import { def, limit, cap, money, dbFail, out } from '@/lib/assistant/kit'

export const bills = def({
  name: 'list_bills',
  description: 'Supplier bills / expenses (accounts payable) with balance. status: open (approved, scheduled or partially paid), overdue, pending_approval, draft, paid, all. For open / overdue, totals per currency cover every matching bill.',
  schema: z.object({ status: z.enum(['open', 'overdue', 'pending_approval', 'draft', 'paid', 'all']).optional(), limit }).strict(),
  minTier: 'P2',
  allowed: (a) => a.perms['payables.view'],
  async run(ctx, input) {
    const st = input.status ?? 'open'
    let q = ctx.supabase.from('bills').select('id, vendor_id, vendor_invoice_number, bill_date, due_date, description, total_cents, paid_cents, status, currency', { count: 'exact' }).eq('company_id', ctx.companyId)
    if (st === 'open' || st === 'overdue') q = q.in('status', ['approved', 'scheduled', 'partially_paid'])
    else if (st !== 'all') q = q.eq('status', st)
    if (st === 'overdue') q = q.lt('due_date', ctx.today)
    const { data, error, count } = await q.order('due_date', { ascending: true, nullsFirst: false }).limit(cap(input.limit)); dbFail(error)
    type B = { id: string; vendor_id: string; vendor_invoice_number: string | null; bill_date: string; due_date: string | null; description: string; total_cents: number; paid_cents: number; status: string; currency: string }
    const rows = (data ?? []) as B[]
    let totals: unknown[] | null = null
    if (st === 'open' || st === 'overdue') {
      const { data: s, error: e2 } = await ctx.supabase.rpc('assistant_ap_summary', { target: ctx.companyId }); dbFail(e2)
      totals = ((s ?? []) as { currency: string; open_count: number; open_cents: string; overdue_count: number; overdue_cents: string }[])
        .map((x) => ({ currency: x.currency, bills: st === 'open' ? x.open_count : x.overdue_count, balance: money(st === 'open' ? x.open_cents : x.overdue_cents) }))
    }
    const vIds = [...new Set(rows.map((b) => b.vendor_id))]
    const { data: vend } = vIds.length ? await ctx.supabase.from('vendors').select('id, name').in('id', vIds) : { data: [] }
    const vn = new Map(((vend ?? []) as { id: string; name: string }[]).map((v) => [v.id, v.name]))
    return out({ filter: st, as_of: ctx.today, total_matching: count ?? rows.length, shown: rows.length, totals_by_currency: totals,
      bills: rows.map((b) => ({ vendor: vn.get(b.vendor_id) ?? null, vendor_invoice: b.vendor_invoice_number, description: b.description, bill_date: b.bill_date, due_date: b.due_date,
        status: b.status, currency: b.currency, total: money(b.total_cents), paid: money(b.paid_cents), balance: money(toCents(b.total_cents) - toCents(b.paid_cents)), link: `/payables/${b.id}` })) },
    { total_matching: 'count', shown: 'count', bills: 'count', balance: 'money', total: 'money', paid: 'money', bill_date: 'date', due_date: 'date', vendor_invoice: 'text', as_of: 'date' },
    { source: 'bills + assistant_ap_summary', complete: count !== null, currency: ctx.currency, as_of: ctx.today })
  },
})


export const budget = def({
  name: 'get_budget_status',
  description: 'Budgets of a fiscal year and, for the published company-wide base budget, budget vs actual to date (totals and lines with alerts). Actuals come from the posted general ledger.',
  schema: z.object({ fiscal_year: z.number().int().min(2000).max(2100).optional() }).strict(),
  minTier: 'P2',
  allowed: (a) => a.perms['accounting.view'],
  async run(ctx, input) {
    const year = input.fiscal_year ?? Number(ctx.today.slice(0, 4))
    const { data, error } = await ctx.supabase.from('budgets').select('id, name, status, scenario, version, department_id').eq('company_id', ctx.companyId).eq('fiscal_year', year).limit(50); dbFail(error)
    const list = (data ?? []) as { id: string; name: string; status: string; scenario: string; version: number; department_id: string | null }[]
    const main = list.find((b) => b.status === 'published' && b.scenario === 'base' && !b.department_id)
    const kinds: Record<string, Kind> = { fiscal_year: 'count', version: 'count', budget_year: 'money', budget_to_date: 'money', actual: 'money', variance: 'money', consumed_pct: 'percent', as_of: 'date' }
    const base = { fiscal_year: year, budgets: list.map((b) => ({ name: b.name, status: b.status, scenario: b.scenario, version: b.version, company_wide: !b.department_id, link: `/finance/budgets/${b.id}` })) }
    if (!main) return out({ ...base, budget_vs_actual: null, note: 'No published company-wide base budget for this year.' }, kinds, { source: 'budgets', complete: true, currency: ctx.currency })
    const asOf = ctx.today.slice(0, 4) === String(year) ? ctx.today : `${year}-12-31`
    const { data: bva, error: e2 } = await ctx.supabase.rpc('budget_vs_actual', { budget: main.id, as_of: asOf }); dbFail(e2)
    type L = { label: string; label_en: string | null; line_type: string; budget_total_cents: number; budget_ytd_cents: number; actual_cents: number; variance_cents: number; consumed_pct: number | null; favorable: boolean | null; alert: string | null; in_total: boolean }
    const lines = (bva ?? []) as L[]
    const sum = (t: string, k: keyof L) => money(lines.filter((l) => l.in_total && l.line_type === t).reduce((s, l) => s + toCents(l[k] as number), 0n))
    const pct = (v: number | null) => (v === null || v === undefined ? null : String(Math.round(Number(v) * 10) / 10))
    return out({ ...base, as_of: asOf, budget_vs_actual: {
      budget: main.name,
      revenue: { budget_year: sum('revenue', 'budget_total_cents'), budget_to_date: sum('revenue', 'budget_ytd_cents'), actual: sum('revenue', 'actual_cents') },
      costs: { budget_year: sum('expense', 'budget_total_cents'), budget_to_date: sum('expense', 'budget_ytd_cents'), actual: sum('expense', 'actual_cents') },
      alerts: lines.filter((l) => l.alert).slice(0, 15).map((l) => ({ line: ctx.locale === 'en' ? l.label_en ?? l.label : l.label, alert: l.alert, consumed_pct: pct(l.consumed_pct), variance: money(l.variance_cents), favorable: l.favorable })),
    } }, kinds, { source: 'budget_vs_actual (posted ledger)', complete: true, currency: ctx.currency, as_of: asOf })
  },
})

