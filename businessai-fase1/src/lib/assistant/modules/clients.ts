/** Clients: search and client file. (SERVER ONLY; rules in src/lib/assistant/tools.ts.) */
import { z } from 'zod'
import { centsToDecimal } from '@/lib/intelligence/facts'
import { def, uuid, limit, cap, money, numericToCents, fail, dbFail, term, out } from '@/lib/assistant/kit'

export const clients = def({
  name: 'search_clients',
  description: 'Find clients by name, business name or e-mail (empty query: most recent). Returns id, name, contact and status.',
  schema: z.object({ query: z.string().max(80).optional(), include_inactive: z.boolean().optional(), limit }).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['clients.view'],
  async run(ctx, input) {
    let q = ctx.supabase.from('clients').select('id, name, business_name, email, phone, city, status', { count: 'exact' }).eq('company_id', ctx.companyId)
    const t = term(input.query)
    if (t) q = q.or(`name.ilike.%${t}%,business_name.ilike.%${t}%,email.ilike.%${t}%`)
    if (!input.include_inactive) q = q.eq('status', 'active')
    const { data, error, count } = await q.order('created_at', { ascending: false }).limit(cap(input.limit)); dbFail(error)
    const rows = (data ?? []) as { id: string; name: string; business_name: string | null; email: string | null; phone: string | null; city: string | null; status: string }[]
    return out({ total_matching: count ?? rows.length, shown: rows.length, clients: rows.map((c) => ({ id: c.id, name: c.name, business_name: c.business_name, email: c.email, phone: c.phone, city: c.city, status: c.status, link: `/clients/${c.id}` })) },
      { total_matching: 'count', shown: 'count', name: 'text', business_name: 'text', email: 'text', phone: 'text', city: 'text', id: 'text' }, { source: 'clients', complete: true })
  },
})


export const client = def({
  name: 'get_client',
  description: 'One client: contact data, open balance and overdue invoices (if the user may see receivables) and recent documents (if the user may see documents).',
  schema: z.object({ client_id: uuid }).strict(),
  minTier: 'P2',
  allowed: (a) => a.perms['clients.view'],
  async run(ctx, input) {
    const { data, error } = await ctx.supabase.from('clients').select('id, name, business_name, email, phone, address, city, state, postal_code, status').eq('company_id', ctx.companyId).eq('id', input.client_id).maybeSingle(); dbFail(error)
    if (!data) fail('not_found')
    const res: Record<string, unknown> = { client: { ...data, link: `/clients/${input.client_id}` }, as_of: ctx.today }
    if (ctx.access.perms['receivables.view']) {
      const [{ data: s, error: e1 }, { data: od, error: e2 }] = await Promise.all([
        ctx.supabase.rpc('assistant_ar_summary', { target: ctx.companyId, client: input.client_id }),
        ctx.supabase.rpc('ar_invoice_balances', { target: ctx.companyId, as_of: null }).eq('client_id', input.client_id).gt('balance_cents', 0).gt('days_past_due', 0).order('days_past_due', { ascending: false }).limit(10),
      ]); dbFail(e1); dbFail(e2)
      const x = ((s ?? []) as { open_count: number; open_cents: string; overdue_count: number; overdue_cents: string }[])[0]
      res.receivables = { open_invoices: x?.open_count ?? 0, open_balance: money(x?.open_cents), overdue_invoices: x?.overdue_count ?? 0, overdue_balance: money(x?.overdue_cents),
        overdue: ((od ?? []) as { document_number: string; balance_cents: number; due_date: string | null; days_past_due: number }[]).map((r) => ({ number: r.document_number, balance: money(r.balance_cents), due_date: r.due_date, days_past_due: r.days_past_due })) }
    } else res.receivables = 'not_authorized'
    if (ctx.access.perms['documents.view']) {
      const { data: docs } = await ctx.supabase.from('documents').select('id, document_type, document_number, status, total, issue_date').eq('company_id', ctx.companyId).eq('client_id', input.client_id).order('issue_date', { ascending: false }).limit(10)
      res.recent_documents = ((docs ?? []) as { id: string; document_type: string; document_number: string; status: string; total: number | string; issue_date: string }[])
        .map((d) => ({ type: d.document_type, number: d.document_number, status: d.status, total: centsToDecimal(numericToCents(d.total)), issue_date: d.issue_date, link: `/documents/${d.id}` }))
    } else res.recent_documents = 'not_authorized'
    return out(res, { open_invoices: 'count', open_balance: 'money', overdue_invoices: 'count', overdue_balance: 'money', balance: 'money', total: 'money', due_date: 'date', issue_date: 'date',
      days_past_due: 'count', number: 'text', postal_code: 'text', phone: 'text', address: 'text', id: 'text', email: 'text', as_of: 'date' }, { source: 'clients, assistant_ar_summary, documents', complete: true, currency: ctx.currency, as_of: ctx.today })
  },
})

