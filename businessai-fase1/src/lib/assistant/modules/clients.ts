/** Clients: search and client file. (SERVER ONLY; rules in src/lib/assistant/tools.ts.) */
import { z } from 'zod'
import { centsToDecimal } from '@/lib/intelligence/facts'
import { def, uuid, limit, cap, money, numericToCents, fail, dbFail, term, out, propose } from '@/lib/assistant/kit'
import { defineAction } from '@/lib/assistant/actions'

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



// ------------------------------------------------------------- level 3: change a client's contact data (Phase 3)
const CLIENT_FIELDS = ['business_name', 'email', 'phone', 'address', 'city', 'state', 'postal_code'] as const
type ClientField = (typeof CLIENT_FIELDS)[number]
const CLIENT_MAX: Record<ClientField, number> = { business_name: 160, email: 160, phone: 40, address: 240, city: 80, state: 80, postal_code: 20 }
const CLIENT_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const fieldValue = z.string().max(240).nullable()

export const proposeClientUpdate = def({
  name: 'propose_client_update',
  description: 'PROPOSE a change to a client\'s contact data (business name, email, phone, address, city, state, postal code). Read the client first with get_client. Only the fields you pass change; pass null to clear one. The user sees BEFORE and AFTER and must press Confirm; nothing changes until then, and the change is refused if the client was edited meanwhile. Never for names of documents already issued (they keep their own copy).',
  schema: z.object({ client_id: uuid, changes: z.object(Object.fromEntries(CLIENT_FIELDS.map((f) => [f, fieldValue.optional()])) as Record<ClientField, z.ZodOptional<typeof fieldValue>>).strict() }).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['clients.edit'] && a.features.assistantWrites === true,
  async run(ctx, input) {
    const { data, error } = await ctx.supabase.from('clients').select(`id, name, ${CLIENT_FIELDS.join(', ')}`).eq('company_id', ctx.companyId).eq('id', input.client_id).maybeSingle(); dbFail(error)
    if (!data) fail('not_found')
    const cur = data as unknown as Record<string, string | null> & { name: string }
    const before: Record<string, string | null> = {}, after: Record<string, string | null> = {}
    for (const f of CLIENT_FIELDS) {
      const raw = (input.changes as Record<string, string | null | undefined>)[f]
      if (raw === undefined) continue
      const v = raw === null ? null : raw.replace(/[<>]/g, '').trim() || null
      if (v && v.length > CLIENT_MAX[f]) fail('too_long')
      if (f === 'email' && v && !CLIENT_EMAIL.test(v)) fail('email_invalid')
      if ((cur[f] ?? null) === v) continue
      before[f] = cur[f] ?? null; after[f] = v
    }
    if (!Object.keys(after).length) fail('nothing_to_change')
    const summary = `${ctx.locale === 'en' ? 'Update client' : 'Actualizar cliente'} · ${cur.name}: ${Object.keys(after).join(', ')}`
    const id = await propose(ctx, 'client_update', summary, { target: { client_id: input.client_id, name: cur.name }, before, after })
    return out({ action_id: id, status: 'awaiting_user_confirmation', level: 'write', client: cur.name, before, after }, { action_id: 'text', client: 'text' },
      { source: 'assistant_propose', complete: true, note: 'Shown to the user with BEFORE / AFTER and Confirm / Cancel. Not changed yet.' })
  },
})

const ClientUpdatePayload = z.object({
  target: z.object({ client_id: z.uuid(), name: z.string().max(160) }).strict(),
  before: z.partialRecord(z.enum(CLIENT_FIELDS), z.string().max(240).nullable()),
  after: z.partialRecord(z.enum(CLIENT_FIELDS), z.string().max(240).nullable()),
}).strict()

export const actions = [defineAction({
  kind: 'client_update', module: 'clients', level: 'write', permissions: ['clients.edit'], payload: ClientUpdatePayload,
  async execute(ctx, p) {
    const fields = Object.keys(p.after) as ClientField[]
    if (!fields.length || fields.some((f) => !(f in p.before))) return { ok: false, error: 'invalid_payload' }
    const { data, error } = await ctx.supabase.from('clients').select(`id, ${CLIENT_FIELDS.join(', ')}`).eq('company_id', ctx.companyId).eq('id', p.target.client_id).maybeSingle()
    if (error || !data) return { ok: false, error: 'not_found' }
    const cur = data as unknown as Record<string, string | null>
    // applied only over the values the user saw: a change made meanwhile is never overwritten
    if (fields.some((f) => (cur[f] ?? null) !== (p.before[f] ?? null))) return { ok: false, error: 'changed_meanwhile' }
    const patch = Object.fromEntries(fields.map((f) => [f, p.after[f] ?? null]))
    if (patch.email && !CLIENT_EMAIL.test(String(patch.email))) return { ok: false, error: 'invalid_payload' }
    let q = ctx.supabase.from('clients').update({ ...patch, updated_at: new Date().toISOString() }).eq('company_id', ctx.companyId).eq('id', p.target.client_id)
    for (const f of fields) q = p.before[f] === null ? q.is(f, null) : q.eq(f, p.before[f] as string)
    const { data: upd, error: ue } = await q.select('id')
    if (ue) return { ok: false, error: ue.code === '42501' || /FORBIDDEN|permission/i.test(ue.message) ? 'forbidden' : 'save_failed' }
    if (!upd?.length) return { ok: false, error: 'changed_meanwhile' }
    return { ok: true, link: `/clients/${p.target.client_id}`, missing: [] }
  },
})]
