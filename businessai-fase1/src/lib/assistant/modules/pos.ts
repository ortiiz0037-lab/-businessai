/**
 * Point of sale (0044): sales report and cash shifts — READ ONLY. (SERVER ONLY; rules in src/lib/assistant/tools.ts.)
 * The report is public.pos_report, the function of /pos/reports (pos.view, the user's branches, voided sales
 * excluded, refunds subtracted); shifts are read under RLS (pos.view and branch scope).
 */
import { z } from 'zod'
import { def, DAY, uuid, limit, cap, money, qty, daysBetween, fail, dbFail, out } from '@/lib/assistant/kit'

type Cents = number | string
type Report = {
  totals: { sales: number; gross_cents: Cents; discount_cents: Cents; tax_cents: Cents; total_cents: Cents; refunds: number; refunded_cents: Cents; net_cents: Cents; voided: number; voided_cents: Cents }
  by_branch: { branch_id: string; sales: number; total_cents: Cents }[]
  top_products: { name: string; qty: number | string; net_cents: Cents }[]
  payment_methods: { method: string; count: number; amount_cents: Cents; refunded_cents: Cents | null }[]
  cash_differences: { number: string; difference_cents: Cents; status: string }[]
  sync?: { needs_review: number; failed: number }
}

export const posSales = def({
  name: 'get_pos_sales_report',
  description: 'Point-of-sale report between two dates (YYYY-MM-DD, at most 400 days), computed in the database by the function of the POS reports screen (0044 pos_report) over every sale of the branches the user may see: number of sales, gross, discounts, tax, total, refunds, net (total − refunds), voided sales, totals per branch and per payment method, the 10 best-selling products, shifts closed with a cash difference and integration sync problems. Optional branch_id. Read only.',
  schema: z.object({ from: z.string().regex(DAY), to: z.string().regex(DAY), branch_id: uuid.optional() }).strict(),
  minTier: 'P2',
  allowed: (a) => a.perms['pos.view'],
  async run(ctx, input) {
    if (input.from > input.to || daysBetween(input.from, input.to) > 400) fail('invalid_range')
    const { data, error } = await ctx.supabase.rpc('pos_report', { target: ctx.companyId, p_from: input.from, p_to: input.to, branch: input.branch_id ?? null }); dbFail(error)
    const r = data as Report | null
    if (!r?.totals) fail('data_unavailable')
    const { data: br } = await ctx.supabase.from('branches').select('id, name').eq('company_id', ctx.companyId)
    const branch = new Map(((br ?? []) as { id: string; name: string }[]).map((b) => [b.id, b.name]))
    const t = r.totals
    return out({
      from: input.from, to: input.to,
      sales: Number(t.sales), gross: money(t.gross_cents), discounts: money(t.discount_cents), tax: money(t.tax_cents), total: money(t.total_cents),
      refunds: Number(t.refunds), refunded: money(t.refunded_cents), net: money(t.net_cents), voided_sales: Number(t.voided), voided_amount: money(t.voided_cents),
      by_branch: r.by_branch.map((b) => ({ branch: branch.get(b.branch_id) ?? null, branch_sales: Number(b.sales), branch_total: money(b.total_cents) })),
      by_method: r.payment_methods.map((m) => ({ method: m.method, payments: Number(m.count), amount: money(m.amount_cents), method_refunded: money(m.refunded_cents ?? 0) })),
      top_products: r.top_products.slice(0, 10).map((p) => ({ product: p.name, units: qty(p.qty), product_net: money(p.net_cents) })),
      shifts_with_cash_difference: r.cash_differences.length,
      cash_differences: r.cash_differences.slice(0, 10).map((d) => ({ shift: d.number, difference: money(d.difference_cents), shift_status: d.status })),
      sync_needs_review: Number(r.sync?.needs_review ?? 0), sync_failed: Number(r.sync?.failed ?? 0),
      link: `/pos/reports?from=${input.from}&to=${input.to}`,
    }, { from: 'date', to: 'date', sales: 'count', gross: 'money', discounts: 'money', tax: 'money', total: 'money', refunds: 'count', refunded: 'money', net: 'money', voided_sales: 'count',
      voided_amount: 'money', branch: 'text', branch_sales: 'count', branch_total: 'money', method: 'text', payments: 'count', amount: 'money', method_refunded: 'money', product: 'text',
      units: 'quantity', product_net: 'money', shifts_with_cash_difference: 'count', shift: 'text', difference: 'money', shift_status: 'text', sync_needs_review: 'count', sync_failed: 'count' },
    { source: 'pos_report (0044)', complete: true, from: input.from, to: input.to, currency: ctx.currency })
  },
})

export const posShifts = def({
  name: 'list_pos_shifts',
  description: 'Cash register shifts of the branches the user may see (0044): number, register, status (open, closed, pending_review, reviewed), opened / closed, opening float, expected and counted cash and the difference. Optional status. Read only: it never opens, closes or reviews a shift.',
  schema: z.object({ status: z.enum(['open', 'closed', 'pending_review', 'reviewed']).optional(), limit }).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['pos.view'],
  async run(ctx, input) {
    let q = ctx.supabase.from('pos_shifts').select('id, number, register_id, branch_id, status, opened_at, closed_at, opening_float_cents, expected_cash_cents, counted_cash_cents, difference_cents', { count: 'exact' })
      .eq('company_id', ctx.companyId)
    if (input.status) q = q.eq('status', input.status)
    const { data, error, count } = await q.order('opened_at', { ascending: false }).order('id').limit(cap(input.limit)); dbFail(error)
    const rows = (data ?? []) as { id: string; number: string; register_id: string; branch_id: string; status: string; opened_at: string; closed_at: string | null; opening_float_cents: Cents;
      expected_cash_cents: Cents | null; counted_cash_cents: Cents | null; difference_cents: Cents | null }[]
    const [{ data: regs }, { data: br }] = await Promise.all([
      ctx.supabase.from('pos_registers').select('id, name').eq('company_id', ctx.companyId),
      ctx.supabase.from('branches').select('id, name').eq('company_id', ctx.companyId),
    ])
    const reg = new Map(((regs ?? []) as { id: string; name: string }[]).map((x) => [x.id, x.name]))
    const branch = new Map(((br ?? []) as { id: string; name: string }[]).map((x) => [x.id, x.name]))
    const m = (c: Cents | null) => (c === null ? null : money(c))
    return out({
      total_matching: count ?? rows.length, shown: rows.length,
      shifts: rows.map((s) => ({ shift: s.number, register: reg.get(s.register_id) ?? null, branch: branch.get(s.branch_id) ?? null, status: s.status,
        opened: s.opened_at.slice(0, 10), closed: s.closed_at ? s.closed_at.slice(0, 10) : null, opening_float: money(s.opening_float_cents),
        expected_cash: m(s.expected_cash_cents), counted_cash: m(s.counted_cash_cents), difference: m(s.difference_cents) })),
      link: '/pos/shifts',
    }, { total_matching: 'count', shown: 'count', shift: 'text', register: 'text', branch: 'text', status: 'text', opened: 'date', closed: 'date', opening_float: 'money',
      expected_cash: 'money', counted_cash: 'money', difference: 'money' },
    { source: 'pos_shifts (0044)', complete: (count ?? rows.length) === rows.length, currency: ctx.currency })
  },
})
