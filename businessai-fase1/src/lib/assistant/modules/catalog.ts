/** Catalog of products and services. (SERVER ONLY; rules in src/lib/assistant/tools.ts.) */
import { z } from 'zod'
import { def, uuid, limit, cap, money, fail, term, out, propose } from '@/lib/assistant/kit'
import { defineAction } from '@/lib/assistant/actions'

export const catalogSearch = def({
  name: 'search_catalog',
  description: 'Search the company catalog of products and services (0039) by code or name, optionally by kind. Returns code, name, kind, unit, price, own tax rate (null = the document rate applies) and status. Prices are reference values: a document line copies them when the user chooses the item.',
  schema: z.object({ query: z.string().max(80).optional(), kind: z.enum(['product', 'service']).optional(), include_archived: z.boolean().optional(), limit }).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['catalog.view'],
  async run(ctx, input) {
    let q = ctx.supabase.from('catalog_items').select('id, code, name, kind, unit, price_cents, tax_rate, track_inventory, status', { count: 'exact' }).eq('company_id', ctx.companyId)
    if (!input.include_archived) q = q.eq('status', 'active')
    if (input.kind) q = q.eq('kind', input.kind)
    const t = term(input.query)
    if (t) q = q.or(`name.ilike.%${t}%,code.ilike.%${t}%`)
    const { data, error, count } = await q.order('name').limit(cap(input.limit))
    if (error) fail(/does not exist|schema cache/i.test(error.message) ? 'module_not_enabled' : /permission denied|FORBIDDEN/i.test(error.message) ? 'forbidden' : 'data_unavailable')
    const rows = (data ?? []) as { id: string; code: string; name: string; kind: string; unit: string; price_cents: number; tax_rate: number | null; track_inventory: boolean; status: string }[]
    return out({ total_matching: count ?? rows.length, shown: rows.length, items: rows.map((r) => ({ code: r.code, name: r.name, kind: r.kind, unit: r.unit, price: money(r.price_cents),
      own_tax_rate: r.tax_rate === null ? null : Number(r.tax_rate).toFixed(2), tracks_stock: r.track_inventory, status: r.status, id: r.id, link: `/catalog/${r.id}` })) },
    { total_matching: 'count', shown: 'count', code: 'text', name: 'text', kind: 'text', unit: 'text', price: 'money', own_tax_rate: 'percent', status: 'text', id: 'text' },
    { source: 'catalog_items', complete: (count ?? rows.length) <= rows.length, currency: ctx.currency })
  },
})



// ------------------------------------------------------------- level 3: change a catalog item (Phase 3)
const PRICE = /^\d{1,10}(\.\d{1,2})?$/
const toPriceCents = (s: string) => { const [w, f = ''] = s.split('.'); return Number(w) * 100 + Number((f + '00').slice(0, 2)) }

export const proposeCatalogUpdate = def({
  name: 'propose_catalog_item_update',
  description: 'PROPOSE a change to a catalog item: its name, description or reference price (decimal string, e.g. "125.00"). Find the item first with search_catalog. The user sees BEFORE and AFTER and must press Confirm; documents already issued keep their own prices. Refused if the item changed meanwhile.',
  schema: z.object({ item_id: uuid, name: z.string().min(1).max(160).optional(), description: z.string().max(1000).nullable().optional(), price: z.string().regex(PRICE).optional() }).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['catalog.manage'] && a.features.assistantWrites === true,
  async run(ctx, input) {
    const { data, error } = await ctx.supabase.from('catalog_items').select('id, code, name, description, price_cents, version, status').eq('company_id', ctx.companyId).eq('id', input.item_id).maybeSingle()
    if (error) fail(/does not exist|schema cache/i.test(error.message) ? 'module_not_enabled' : 'data_unavailable')
    if (!data) fail('not_found')
    const cur = data as { id: string; code: string; name: string; description: string | null; price_cents: number; version: number; status: string }
    const before: Record<string, string | null> = {}, after: Record<string, string | null> = {}
    if (input.name !== undefined && input.name.replace(/[<>]/g, '').trim() !== cur.name) { before.name = cur.name; after.name = input.name.replace(/[<>]/g, '').trim() }
    if (input.description !== undefined) {
      const d = input.description === null ? null : input.description.replace(/[<>]/g, '').trim() || null
      if (d !== (cur.description ?? null)) { before.description = cur.description ?? null; after.description = d }
    }
    if (input.price !== undefined && toPriceCents(input.price) !== Number(cur.price_cents)) { before.price = money(cur.price_cents); after.price = money(toPriceCents(input.price)) }
    if (!Object.keys(after).length) fail('nothing_to_change')
    const summary = `${ctx.locale === 'en' ? 'Update catalog item' : 'Actualizar artículo'} ${cur.code} · ${Object.keys(after).join(', ')}`
    const id = await propose(ctx, 'catalog_item_update', summary, { target: { item_id: cur.id, code: cur.code, version: cur.version }, before, after })
    return out({ action_id: id, status: 'awaiting_user_confirmation', level: 'write', code: cur.code, before, after }, { action_id: 'text', code: 'text', price: 'money' },
      { source: 'assistant_propose', complete: true, currency: ctx.currency, note: 'Shown to the user with BEFORE / AFTER and Confirm / Cancel. Not changed yet.' })
  },
})

const CatalogPayload = z.object({
  target: z.object({ item_id: z.uuid(), code: z.string().max(40), version: z.number().int().min(0) }).strict(),
  before: z.object({ name: z.string().max(160), description: z.string().max(1000).nullable(), price: z.string().regex(PRICE) }).partial().strict(),
  after: z.object({ name: z.string().min(1).max(160), description: z.string().max(1000).nullable(), price: z.string().regex(PRICE) }).partial().strict(),
}).strict()

export const actions = [defineAction({
  kind: 'catalog_item_update', module: 'catalog', level: 'write', permissions: ['catalog.manage'], payload: CatalogPayload,
  async execute(ctx, p) {
    const { data, error } = await ctx.supabase.from('catalog_items').select('id, code, name, description, kind, unit, price_cents, tax_rate, track_inventory, version')
      .eq('company_id', ctx.companyId).eq('id', p.target.item_id).maybeSingle()
    if (error || !data) return { ok: false, error: 'not_found' }
    const cur = data as { id: string; code: string; name: string; description: string | null; kind: string; unit: string; price_cents: number; tax_rate: number | null; track_inventory: boolean; version: number }
    if (cur.version !== p.target.version) return { ok: false, error: 'changed_meanwhile' }
    // the database re-checks the version (catalog_save expected_version) and catalog.manage
    const { error: se } = await ctx.supabase.rpc('catalog_save', {
      target: ctx.companyId, item: cur.id, p_code: cur.code, p_name: p.after.name ?? cur.name,
      p_description: p.after.description !== undefined ? p.after.description : cur.description, p_kind: cur.kind, p_unit: cur.unit,
      p_price_cents: p.after.price !== undefined ? toPriceCents(p.after.price) : Number(cur.price_cents), p_tax_rate: cur.tax_rate, p_track_inventory: cur.track_inventory,
      expected_version: p.target.version,
    })
    if (se) return { ok: false, error: /CATALOG_CONFLICT/.test(se.message) ? 'changed_meanwhile' : /FORBIDDEN|permission/i.test(se.message) ? 'forbidden' : 'save_failed' }
    return { ok: true, link: `/catalog/${cur.id}`, missing: [] }
  },
})]
