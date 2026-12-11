/**
 * Inventory (0043): stock levels and replenishment needs — READ ONLY. (SERVER ONLY; rules in src/lib/assistant/tools.ts.)
 * Levels come from public.inventory_levels (the function of the inventory screens: it checks inventory.view, the
 * user's branches and shows average cost only with inventory.approve), read in full pages; reorder needs use the
 * same suggest() rule as /inventory/replenishment.
 */
import { z } from 'zod'
import { complete, fetchAllPages } from '@/lib/supabase/paged'
import { normalizeRow, suggest } from '@/lib/inventory/replenishment'
import { inventoryValuation } from '@/lib/inventory/valuation'
import type { SupabaseClient } from '@supabase/supabase-js'
import { def, uuid, limit, cap, money, qty, dbFail, term, out } from '@/lib/assistant/kit'

const NO_VARIANT = '00000000-0000-0000-0000-000000000000'
type Level = { branch_id: string; item_id: string; variant_key: string; on_hand: number | string; reserved: number | string; committed: number | string; available: number | string;
  in_transit: number | string; on_order: number | string; avg_cost_cents: number | string | null; last_movement_at: string | null }

/** Names of the branches and products in the rows (RLS applies: only what the user may read). */
export async function inventoryNames(supabase: SupabaseClient, companyId: string, rows: { branch_id: string; item_id: string; variant_key: string }[]) {
  const items = [...new Set(rows.map((r) => r.item_id))].slice(0, 100)
  const variants = [...new Set(rows.map((r) => r.variant_key).filter((v) => v !== NO_VARIANT))].slice(0, 100)
  const [b, i, v] = await Promise.all([
    supabase.from('branches').select('id, name').eq('company_id', companyId),
    items.length ? supabase.from('catalog_items').select('id, code, name, unit').eq('company_id', companyId).in('id', items) : Promise.resolve({ data: [] }),
    variants.length ? supabase.from('catalog_variants').select('id, sku').eq('company_id', companyId).in('id', variants) : Promise.resolve({ data: [] }),
  ])
  const branch = new Map(((b.data ?? []) as { id: string; name: string }[]).map((x) => [x.id, x.name]))
  const item = new Map(((i.data ?? []) as { id: string; code: string; name: string; unit: string }[]).map((x) => [x.id, x]))
  const sku = new Map(((v.data ?? []) as { id: string; sku: string }[]).map((x) => [x.id, x.sku]))
  return {
    branch: (id: string) => branch.get(id) ?? null,
    product: (id: string, variant: string) => {
      const it = item.get(id)
      return { product: it ? it.name : null, code: variant !== NO_VARIANT ? sku.get(variant) ?? it?.code ?? null : it?.code ?? null, unit: it?.unit ?? null }
    },
  }
}

/** products a stock search considers at most (list_stock_levels) */
export const SEARCH_CAP = 100

const levels = (supabase: SupabaseClient, companyId: string, branch: string | undefined) =>
  fetchAllPages((a, b) => supabase.rpc('inventory_levels', { target: companyId, branch: branch ?? null }).order('branch_id').order('item_id').order('variant_key').range(a, b)).then(complete)

export const inventoryStatus = def({
  name: 'get_inventory_status',
  description: 'Inventory overview of the branches the user may see (0043 inventory_levels over EVERY stock position, the function of the inventory screens): positions, out of stock, negative stock, reserved / committed, units in transit and on order, products that need replenishment by the same rule as the replenishment screen (reorder point, minimum or 90-day sales velocity and lead time), and — only for users who approve inventory — the official stock value (positive stock × average cost, the value of the inventory screens). Negative stock is NOT subtracted from the value: it is an anomaly reported apart (positions, units and its amount at cost) that needs attention. Optional branch_id. Read only: it never moves stock.',
  schema: z.object({ branch_id: uuid.optional(), limit }).strict(),
  minTier: 'P2',
  allowed: (a) => a.perms['inventory.view'],
  async run(ctx, input) {
    const [lv, rp] = await Promise.all([
      levels(ctx.supabase, ctx.companyId, input.branch_id),
      fetchAllPages((a, b) => ctx.supabase.rpc('inventory_replenishment_data', { target: ctx.companyId, branch: input.branch_id ?? null }).order('branch_id').order('item_id').order('variant_key').range(a, b)).then(complete),
    ])
    dbFail(lv.error); dbFail(rp.error)
    const rows = (lv.data ?? []) as Level[]
    // the OFFICIAL value of /inventory and /inventory/reports (positive stock only; negative positions apart)
    const v = inventoryValuation(rows)
    const withCost = ctx.access.perms['inventory.approve'] && v.valueCents !== null
    const needs = ((rp.data ?? []) as Record<string, unknown>[]).map((r) => suggest(normalizeRow(r), new Date(`${ctx.today}T12:00:00-04:00`))).filter((s) => s.needed)
    const shown = needs.sort((a, b) => a.row.available - b.row.available).slice(0, cap(input.limit, 10))
    const names = await inventoryNames(ctx.supabase, ctx.companyId, shown.map((s) => s.row))
    return out({
      as_of: ctx.today,
      positions: rows.length,
      out_of_stock: rows.filter((r) => Number(r.available) <= 0 && Number(r.on_hand) <= 0).length,
      negative_stock: v.negativePositions,
      negative_units: qty(v.negativeUnits),
      negative_at_cost: withCost && v.negativePositions ? money(v.negativeValueCents) : null,
      with_reservations: rows.filter((r) => Number(r.reserved) + Number(r.committed) > 0).length,
      in_transit_positions: rows.filter((r) => Number(r.in_transit) > 0).length,
      on_order_positions: rows.filter((r) => Number(r.on_order) > 0).length,
      stock_value: withCost ? money(v.valueCents) : null,
      stock_value_visible: withCost,
      need_replenishment: needs.length,
      shown: shown.length,
      replenish: shown.map((s) => ({ ...names.product(s.row.item_id, s.row.variant_key), branch: names.branch(s.row.branch_id),
        available: qty(s.row.available), on_order: qty(s.row.on_order), reorder_point: s.row.reorder_point === null ? null : qty(s.row.reorder_point), suggested_qty: qty(s.qty),
        reasons: s.reasons.join(', ') })),
      link: '/inventory',
      replenishment_link: '/inventory/replenishment',
    }, { as_of: 'date', positions: 'count', out_of_stock: 'count', negative_stock: 'count', with_reservations: 'count', in_transit_positions: 'count', on_order_positions: 'count',
      stock_value: 'money', negative_units: 'quantity', negative_at_cost: 'money', need_replenishment: 'count', shown: 'count', product: 'text', code: 'text', unit: 'text', branch: 'text', available: 'quantity', on_order: 'quantity',
      reorder_point: 'quantity', suggested_qty: 'quantity', reasons: 'text', stock_value_visible: 'text' },
    { source: 'inventory_levels + inventory_replenishment_data (0043)', complete: shown.length === needs.length, as_of: ctx.today, currency: ctx.currency,
      note: withCost ? undefined : 'stock value hidden: it needs the inventory approval permission' })
  },
})

export const stockLevels = def({
  name: 'list_stock_levels',
  description: 'Stock of products per branch (0043 inventory_levels, the branches the user may see): on hand, reserved, committed, available, in transit, on order and last movement. Filter by product name or code (query), branch_id or only_low (available ≤ 0). A search considers at most 100 matching products (by code): when more match, search_partial is true and the result is partial. Read only.',
  schema: z.object({ query: z.string().max(60).optional(), branch_id: uuid.optional(), only_low: z.boolean().optional(), limit }).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['inventory.view'],
  async run(ctx, input) {
    const { data, error } = await levels(ctx.supabase, ctx.companyId, input.branch_id); dbFail(error)
    let rows = (data ?? []) as Level[]
    if (input.only_low) rows = rows.filter((r) => Number(r.available) <= 0)
    const t = term(input.query).toLowerCase()
    // products the search matched / considered: when more than SEARCH_CAP match, only the first SEARCH_CAP (by code)
    // are considered and the answer is PARTIAL — never presented as the complete stock of the search
    let matched: number | null = null, considered: number | null = null
    if (t) {
      // name / code search over the catalog (RLS), then keep the stock rows of the matches
      const { data: hits, error: he, count } = await ctx.supabase.from('catalog_items').select('id', { count: 'exact' }).eq('company_id', ctx.companyId)
        .or(`name.ilike.%${t}%,code.ilike.%${t}%`).order('code').order('id').limit(SEARCH_CAP); dbFail(he)
      const ids = new Set(((hits ?? []) as { id: string }[]).map((h) => h.id))
      considered = ids.size; matched = Math.max(count ?? ids.size, ids.size)
      rows = rows.filter((r) => ids.has(r.item_id))
    }
    const searchPartial = matched !== null && considered !== null && matched > considered
    const shown = rows.slice(0, cap(input.limit))
    const names = await inventoryNames(ctx.supabase, ctx.companyId, shown)
    return out({
      as_of: ctx.today, total_matching: rows.length, shown: shown.length,
      products_matching: matched, products_considered: considered, search_partial: searchPartial,
      stock: shown.map((r) => ({ ...names.product(r.item_id, r.variant_key), branch: names.branch(r.branch_id), on_hand: qty(r.on_hand), reserved: qty(r.reserved), committed: qty(r.committed),
        available: qty(r.available), in_transit: qty(r.in_transit), on_order: qty(r.on_order), last_movement: r.last_movement_at ? r.last_movement_at.slice(0, 10) : null })),
      link: '/inventory',
    }, { as_of: 'date', total_matching: 'count', shown: 'count', product: 'text', code: 'text', unit: 'text', branch: 'text', on_hand: 'quantity', reserved: 'quantity', committed: 'quantity',
      available: 'quantity', in_transit: 'quantity', on_order: 'quantity', last_movement: 'date', products_matching: 'count', products_considered: 'count', search_partial: 'text' },
    { source: 'inventory_levels (0043)', complete: shown.length === rows.length && !searchPartial, as_of: ctx.today,
      note: searchPartial ? `the search matched ${matched} products; only the first ${considered} (by code) were considered — results are partial, ask for a narrower search` : undefined })
  },
})
