/** Catalog of products and services. (SERVER ONLY; rules in src/lib/assistant/tools.ts.) */
import { z } from 'zod'
import { def, limit, cap, money, fail, term, out } from '@/lib/assistant/kit'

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

