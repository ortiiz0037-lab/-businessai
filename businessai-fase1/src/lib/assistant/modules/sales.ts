/** Sales and receivables: invoices, business documents, payments received and receivables ageing. (SERVER ONLY; rules in src/lib/assistant/tools.ts.) */
import { fetchAllPages, complete } from '@/lib/supabase/paged'
import { z } from 'zod'
import { toCents } from '@/lib/finance/money'
import { centsToDecimal } from '@/lib/intelligence/facts'
import { def, DAY, uuid, limit, cap, money, numericToCents, monthStart, daysBetween, PR, fail, dbFail, term, out, clientNames } from '@/lib/assistant/kit'

export const invoices = def({
  name: 'list_invoices',
  description: 'Customer invoices with their real balance (total, paid, balance, days past due). status: open (balance > 0), overdue (balance > 0 and past due), paid, all. Optional client_id. total_matching and sum_balance cover every matching invoice (not only the rows shown).',
  schema: z.object({ status: z.enum(['open', 'overdue', 'paid', 'all']).optional(), client_id: uuid.optional(), limit }).strict(),
  minTier: 'P2',
  allowed: (a) => a.perms['receivables.view'],
  async run(ctx, input) {
    const st = input.status ?? 'open'
    let q = ctx.supabase.rpc('ar_invoice_balances', { target: ctx.companyId, as_of: null }, { count: 'exact' })
    if (input.client_id) q = q.eq('client_id', input.client_id)
    if (st === 'open') q = q.gt('balance_cents', 0)
    else if (st === 'overdue') q = q.gt('balance_cents', 0).gt('days_past_due', 0)
    else if (st === 'paid') q = q.lte('balance_cents', 0)
    const { data, error, count } = await q.order('days_past_due', { ascending: false }).order('issue_date', { ascending: false }).limit(cap(input.limit)); dbFail(error)
    type R = { document_id: string; client_id: string | null; document_number: string; issue_date: string; due_date: string | null; total_cents: number; paid_cents: number; balance_cents: number; days_past_due: number | null }
    const rows = (data ?? []) as R[]
    let sum: string | null = null
    if (st === 'open' || st === 'overdue') {
      const { data: s, error: e2 } = await ctx.supabase.rpc('assistant_ar_summary', { target: ctx.companyId, client: input.client_id ?? null }); dbFail(e2)
      const x = ((s ?? []) as { open_cents: string; overdue_cents: string }[])[0]
      sum = money(st === 'open' ? x?.open_cents : x?.overdue_cents)
    }
    const names = ctx.access.perms['clients.view'] ? await clientNames(ctx.supabase, ctx.companyId, rows.map((r) => r.client_id)) : new Map()
    return out({
      filter: st, as_of: ctx.today, total_matching: count ?? rows.length, shown: rows.length, sum_balance: sum,
      invoices: rows.map((r) => ({ number: r.document_number, client: r.client_id ? names.get(r.client_id) ?? null : null, issue_date: r.issue_date, due_date: r.due_date,
        total: money(r.total_cents), paid: money(r.paid_cents), balance: money(r.balance_cents), days_past_due: r.days_past_due ?? 0, link: `/receivables/invoices/${r.document_id}` })),
    }, { total_matching: 'count', shown: 'count', sum_balance: 'money', number: 'text', issue_date: 'date', due_date: 'date', total: 'money', paid: 'money', balance: 'money', days_past_due: 'count', as_of: 'date' },
    { source: 'ar_invoice_balances + assistant_ar_summary', complete: count === null ? false : true, currency: ctx.currency, as_of: ctx.today })
  },
})


export const payments = def({
  name: 'list_payments',
  description: 'Payments received from customers (voided payments excluded) between two dates (YYYY-MM-DD, default: this month, Puerto Rico calendar days). total_matching and sum cover every payment of the period.',
  schema: z.object({ from: z.string().regex(DAY).optional(), to: z.string().regex(DAY).optional(), limit }).strict(),
  minTier: 'P2',
  allowed: (a) => a.perms['payments.view'],
  async run(ctx, input) {
    const from = input.from ?? monthStart(ctx.today), to = input.to ?? ctx.today
    if (from > to || daysBetween(from, to) > 3 * 366) fail('invalid_range')
    const end = new Date(Date.parse(`${to}T00:00:00${PR}`) + 86_400_000).toISOString()
    const [{ data, error, count }, sum] = await Promise.all([
      ctx.supabase.from('payments').select('id, document_id, amount, payment_method, paid_at', { count: 'exact' }).eq('company_id', ctx.companyId).is('voided_at', null)
        .gte('paid_at', `${from}T00:00:00${PR}`).lt('paid_at', end).order('paid_at', { ascending: false }).limit(cap(input.limit)),
      ctx.supabase.rpc('assistant_collected', { target: ctx.companyId, from_date: from, to_date: to }),
    ]); dbFail(error); dbFail(sum.error)
    const rows = (data ?? []) as { id: string; document_id: string; amount: number | string; payment_method: string | null; paid_at: string }[]
    const docIds = [...new Set(rows.map((p) => p.document_id))]
    const { data: docs } = docIds.length && ctx.access.perms['documents.view'] ? await ctx.supabase.from('documents').select('id, document_number').in('id', docIds) : { data: [] }
    const num = new Map(((docs ?? []) as { id: string; document_number: string }[]).map((d) => [d.id, d.document_number]))
    const s = ((sum.data ?? []) as { payments: number; total_cents: string }[])[0]
    return out({ from, to, total_matching: s?.payments ?? count ?? rows.length, shown: rows.length, sum: money(s?.total_cents),
      payments: rows.map((p) => ({ date: new Date(Date.parse(p.paid_at) - 4 * 3_600_000).toISOString().slice(0, 10), amount: centsToDecimal(numericToCents(p.amount)), method: p.payment_method, document: num.get(p.document_id) ?? null, link: `/documents/${p.document_id}` })) },
    { total_matching: 'count', shown: 'count', sum: 'money', amount: 'money', date: 'date', from: 'date', to: 'date', document: 'text' },
    { source: 'payments + assistant_collected', complete: true, currency: ctx.currency, from, to })
  },
})


export const documents = def({
  name: 'list_documents',
  description: 'Business documents (quotes, invoices, receipts, work orders, letters…) with number, client, status, total and dates. Filters: type, status, text in number or title. total_matching counts every match.',
  schema: z.object({ type: z.enum(['quote', 'invoice', 'receipt', 'work_order', 'letter', 'payment_reminder', 'contract', 'report']).optional(),
    status: z.enum(['draft', 'sent', 'paid', 'overdue', 'cancelled']).optional(), query: z.string().max(60).optional(), limit }).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['documents.view'],
  async run(ctx, input) {
    let q = ctx.supabase.from('documents').select('id, client_id, document_type, document_number, title, status, total, issue_date, due_date', { count: 'exact' }).eq('company_id', ctx.companyId)
    if (input.type) q = q.eq('document_type', input.type)
    if (input.status) q = q.eq('status', input.status)
    const t = term(input.query)
    if (t) q = q.or(`document_number.ilike.%${t}%,title.ilike.%${t}%`)
    const { data, error, count } = await q.order('issue_date', { ascending: false }).order('created_at', { ascending: false }).limit(cap(input.limit)); dbFail(error)
    const rows = (data ?? []) as { id: string; client_id: string | null; document_type: string; document_number: string; title: string | null; status: string; total: number | string; issue_date: string; due_date: string | null }[]
    const names = ctx.access.perms['clients.view'] ? await clientNames(ctx.supabase, ctx.companyId, rows.map((r) => r.client_id)) : new Map()
    return out({ total_matching: count ?? rows.length, shown: rows.length, documents: rows.map((d) => ({ type: d.document_type, number: d.document_number, title: d.title, client: d.client_id ? names.get(d.client_id) ?? null : null,
      status: d.status, total: centsToDecimal(numericToCents(d.total)), issue_date: d.issue_date, due_date: d.due_date, link: `/documents/${d.id}` })) },
    { total_matching: 'count', shown: 'count', number: 'text', title: 'text', total: 'money', issue_date: 'date', due_date: 'date', client: 'text' }, { source: 'documents', complete: true, currency: ctx.currency })
  },
})


export const aging = def({
  name: 'get_receivables_aging',
  description: 'Accounts receivable ageing per client, computed in the database over every open invoice (0025 ar_aging): balance by age (0–30, 31–60, 61–90, over 90 days past due), overdue amount, open invoices and the oldest days past due, plus company totals. Use it for collection priorities.',
  schema: z.object({ only_overdue: z.boolean().optional(), limit }).strict(),
  minTier: 'P2',
  allowed: (a) => a.perms['receivables.view'],
  async run(ctx, input) {
    const { data, error } = await fetchAllPages((a, b) => ctx.supabase.rpc('ar_aging', { target: ctx.companyId, as_of: ctx.today }).order('overdue_cents', { ascending: false }).order('total_cents', { ascending: false }).order('client_id').range(a, b)).then(complete); dbFail(error)
    const all = (data ?? []) as { client_id: string; client_name: string; b0_30: number | string; b31_60: number | string; b61_90: number | string; b90_plus: number | string; total_cents: number | string; overdue_cents: number | string; invoices: number; oldest_days: number }[]
    const rows = input.only_overdue ? all.filter((r) => toCents(r.overdue_cents) > 0n) : all
    const sum = (k: keyof (typeof all)[number]) => money(all.reduce((n, r) => n + toCents(r[k] as string), 0n))
    const shown = rows.slice(0, cap(input.limit))
    return out({ as_of: ctx.today, clients_with_balance: all.length, total_open: sum('total_cents'), total_overdue: sum('overdue_cents'),
      buckets: { d0_30: sum('b0_30'), d31_60: sum('b31_60'), d61_90: sum('b61_90'), d90_plus: sum('b90_plus') },
      shown: shown.length, clients: shown.map((r) => ({ client: r.client_name, client_id: r.client_id, open_invoices: Number(r.invoices), balance: money(r.total_cents), overdue: money(r.overdue_cents),
        d0_30: money(r.b0_30), d31_60: money(r.b31_60), d61_90: money(r.b61_90), d90_plus: money(r.b90_plus), oldest_days_past_due: Math.max(0, Number(r.oldest_days ?? 0)), link: `/receivables/clients/${r.client_id}` })),
      link: '/receivables' },
    { as_of: 'date', clients_with_balance: 'count', total_open: 'money', total_overdue: 'money', d0_30: 'money', d31_60: 'money', d61_90: 'money', d90_plus: 'money', shown: 'count',
      client: 'text', client_id: 'text', open_invoices: 'count', balance: 'money', overdue: 'money', oldest_days_past_due: 'count' },
    { source: 'ar_aging', complete: shown.length === rows.length, as_of: ctx.today, currency: ctx.currency })
  },
})

/**
 * Recommendations: deterministic RULES over the company's real records, each
 * with its reason, its figures (typed, verifiable) and the next step. The model
 * explains and prioritises them; it never invents a signal or a figure. Only
 * the areas the user may see are evaluated (the rest are listed as not_authorized).
 */
