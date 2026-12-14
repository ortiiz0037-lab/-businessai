/**
 * Low-stock alerts in the bell: the shared lowStock() rule (same as /inventory, /inventory/stock and the
 * assistant), one alert per branch + product + variant, products and branches named, the alert gone once the
 * stock is back to normal, and only for users with inventory.view (the database function checks it too: e2e).
 */
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { lowStock, positionKey, suggest, normalizeRow } from '@/lib/inventory/replenishment'
import { buildNotices, fetchOperationalNotices, lowStockNotice } from '@/lib/notifications'

const Z = '00000000-0000-0000-0000-000000000000'
const SJ = 'b-sj', PC = 'b-pc', TOR = 'i-tor', CAM = 'i-cam', RED = 'v-red'
const row = (o: Partial<Record<string, unknown>>) => ({ branch_id: SJ, item_id: TOR, variant_key: Z, on_hand: 0, reserved: 0, committed: 0, available: 0, in_transit: 0, on_order: 0,
  min_qty: null, max_qty: null, reorder_point: 5, reorder_qty: 10, preferred_vendor_id: null, lead_time_days: null, sold_90d: null, sale_days: null, first_sale: null, unit_cost_cents: null, ...o })
const NOW = new Date('2026-12-14T15:00:00Z')

describe('lowStock(): the one low-stock rule', () => {
  it('is exactly suggest().needed — nothing re-implemented', () => {
    const rows = [row({ available: 2 }), row({ item_id: CAM, available: 9 }), row({ branch_id: PC, available: 5 })]
    const direct = rows.map((r) => suggest(normalizeRow(r), NOW)).filter((s) => s.needed).map((s) => positionKey(s.row))
    expect(new Set(lowStock(rows, NOW).map((s) => positionKey(s.row)))).toEqual(new Set(direct))
    expect(direct).toHaveLength(2)                                                     // 2 and 5 are at / under the point of 5; 9 is not
  })
  it('counts one alert per branch + product + variant (a repeated row never doubles it)', () => {
    const rows = [row({ available: 1 }), row({ available: 1 }), row({ branch_id: PC, available: 1 }), row({ item_id: CAM, variant_key: RED, available: 0 }), row({ item_id: CAM, variant_key: Z, available: 0 })]
    const keys = lowStock(rows, NOW).map((s) => positionKey(s.row))
    expect(keys).toHaveLength(4)
    expect(new Set(keys).size).toBe(4)
    expect(keys).toEqual(expect.arrayContaining([`${SJ}|${TOR}|${Z}`, `${PC}|${TOR}|${Z}`, `${SJ}|${CAM}|${RED}`, `${SJ}|${CAM}|${Z}`]))
  })
  it('puts the furthest below its trigger first', () => {
    const keys = lowStock([row({ available: 4 }), row({ item_id: CAM, available: 0 }), row({ branch_id: PC, available: 2 })], NOW).map((s) => s.row.item_id + '@' + s.row.branch_id)
    expect(keys).toEqual([`${CAM}@${SJ}`, `${TOR}@${PC}`, `${TOR}@${SJ}`])
  })
  it('no alert when the stock is normal, covered by incoming goods, or without a reorder rule', () => {
    expect(lowStock([row({ available: 6 })], NOW)).toEqual([])                         // above the reorder point
    expect(lowStock([row({ available: 1, on_order: 10 })], NOW)).toEqual([])           // an open purchase order covers it
    expect(lowStock([row({ available: 1, in_transit: 10 })], NOW)).toEqual([])         // a transfer in transit covers it
    expect(lowStock([row({ available: 0, reorder_point: null, min_qty: null })], NOW)).toEqual([])   // no rule: nothing to compare with
  })
  it('back to normal: the same position stops alerting once restocked', () => {
    expect(lowStock([row({ available: 3 })], NOW)).toHaveLength(1)
    expect(lowStock([row({ available: 30 })], NOW)).toHaveLength(0)
  })
})

/** fake client: has_permission, the paged replenishment rpc and the name tables (honouring .in('id', …) and the company filter) */
function fake(opts: { perms: string[]; rows?: Record<string, unknown>[]; rpcError?: boolean; company?: string }) {
  const calls: string[] = []
  const tables: Record<string, { id: string; company_id: string; [k: string]: unknown }[]> = {
    branches: [{ id: SJ, company_id: 'co-1', name: 'San Juan' }, { id: PC, company_id: 'co-1', name: 'Ponce' }],
    catalog_items: [{ id: TOR, company_id: 'co-1', name: 'Tornillo 1/4', code: 'TOR-14', unit: 'unidad' }, { id: CAM, company_id: 'co-1', name: 'Camiseta', code: 'CAM-01', unit: 'unidad' }],
    catalog_variants: [{ id: RED, company_id: 'co-1', sku: 'CAM-01-R-M' }],
  }
  const from = (t: string) => {
    let rows = tables[t] ?? []
    const b: Record<string, unknown> = {}
    b.select = () => b
    b.eq = (c: string, v: unknown) => { rows = rows.filter((r) => r[c] === v); return b }
    b.in = (c: string, v: unknown[]) => { rows = rows.filter((r) => v.includes(r[c])); return b }
    b.order = () => b; b.limit = () => b; b.lt = () => b; b.gt = () => b; b.gte = () => b
    b.then = (res: (v: unknown) => void) => { calls.push(`from:${t}`); res({ data: rows, count: rows.length, error: null }) }
    return b
  }
  const rpc = (fn: string, args: { permission?: string; target?: string }) => {
    calls.push(`rpc:${fn}${args.permission ? `:${args.permission}` : ''}`)
    if (fn === 'has_permission') return Promise.resolve({ data: opts.perms.includes(args.permission!), error: null })
    if (fn === 'inventory_replenishment_data') {
      const c = { order: () => c, range: (a: number, z: number) => Promise.resolve(opts.rpcError ? { data: null, error: { message: 'permission denied' } } : { data: (opts.rows ?? []).slice(a, z + 1), error: null }) }
      return c
    }
    return Promise.resolve({ data: null, error: null })
  }
  return { db: { from, rpc } as unknown as SupabaseClient, calls }
}

describe('the bell: inventory_low_stock notice', () => {
  it('names the products and their branches, most urgent first, and says how many more', async () => {
    const rows = [row({ available: 4 }), row({ branch_id: PC, available: 0 }), row({ item_id: CAM, variant_key: RED, available: 1 }), row({ item_id: CAM, available: 3 })]
    const { db } = fake({ perms: ['inventory.view'], rows })
    const n = await fetchOperationalNotices(db, 'co-1', 'u', 'es', NOW)
    const low = n.find((x) => x.key === 'inventory_low_stock')!
    expect(low).toMatchObject({ count: 4, tone: 'warning', href: '/inventory/replenishment' })
    expect(low.text).toBe('4 productos están por debajo de su punto de reposición: Tornillo 1/4 (TOR-14) — Ponce, Camiseta (CAM-01-R-M) — San Juan, Camiseta (CAM-01) — San Juan y 1 más')
    const en = (await fetchOperationalNotices(fake({ perms: ['inventory.view'], rows: [rows[1]] }).db, 'co-1', 'u', 'en', NOW)).find((x) => x.key === 'inventory_low_stock')!
    expect(en.text).toBe('1 product is below its reorder point: Tornillo 1/4 (TOR-14) — Ponce')
  })
  it('the same product low in two branches is two alerts, each with its branch; a repeated row is not', async () => {
    const r = await lowStockNotice(fake({ perms: ['inventory.view'], rows: [row({ available: 1 }), row({ available: 1 }), row({ branch_id: PC, available: 1 })] }).db, 'co-1', NOW)
    expect(r).toEqual({ count: 2, details: ['Tornillo 1/4 (TOR-14) — Ponce', 'Tornillo 1/4 (TOR-14) — San Juan'] })
  })
  it('one notice for the company, never one per page view or per position', async () => {
    const { db } = fake({ perms: ['inventory.view', 'inventory.approve'], rows: [row({ available: 1 }), row({ branch_id: PC, available: 1 })] })
    const first = await fetchOperationalNotices(db, 'co-1', 'u', 'es', NOW)
    const again = await fetchOperationalNotices(db, 'co-1', 'u', 'es', NOW)
    expect(first.filter((x) => x.key === 'inventory_low_stock')).toHaveLength(1)
    expect(again).toEqual(first)                                                         // computed, not accumulated
  })
  it('disappears when the stock is back to normal (nothing to mark as read)', async () => {
    expect((await fetchOperationalNotices(fake({ perms: ['inventory.view'], rows: [row({ available: 2 })] }).db, 'co-1', 'u', 'es', NOW)).map((x) => x.key)).toEqual(['inventory_low_stock'])
    expect(await fetchOperationalNotices(fake({ perms: ['inventory.view'], rows: [row({ available: 20 })] }).db, 'co-1', 'u', 'es', NOW)).toEqual([])
  })
  it('without inventory.view the stock is not even read', async () => {
    const { db, calls } = fake({ perms: ['receivables.view'], rows: [row({ available: 0 })] })
    const n = await fetchOperationalNotices(db, 'co-1', 'u', 'es', NOW)
    expect(n.some((x) => x.key === 'inventory_low_stock')).toBe(false)
    expect(calls).not.toContain('rpc:inventory_replenishment_data')
    expect(calls.filter((c) => c.startsWith('from:catalog') || c === 'from:branches')).toEqual([])
  })
  it('a refused or failed read shows no figure and does not break the bell', async () => {
    const { db } = fake({ perms: ['inventory.view'], rpcError: true })
    expect(await lowStockNotice(db, 'co-1', NOW)).toBeNull()
    expect(await fetchOperationalNotices(db, 'co-1', 'u', 'es', NOW)).toEqual([])
  })
  it('reads every page (more than 1000 positions) before counting', async () => {
    const many = Array.from({ length: 1500 }, (_, i) => row({ item_id: `i-${String(i).padStart(4, '0')}`, available: i < 1200 ? 0 : 50 }))
    const r = await lowStockNotice(fake({ perms: ['inventory.view'], rows: many }).db, 'co-1', NOW)
    expect(r?.count).toBe(1200)
  })
  it('buildNotices keeps the inventory notices together and in urgency order', () => {
    expect(buildNotices({ assistant_actions: 1, inventory_low_stock: 2, inventory_approval: 1, invoices_overdue: 1 }, 'es').map((x) => x.key))
      .toEqual(['invoices_overdue', 'inventory_approval', 'inventory_low_stock', 'assistant_actions'])
    expect(buildNotices({ inventory_low_stock: 0 }, 'es', { inventory_low_stock: ['x'] })).toEqual([])
  })
})
