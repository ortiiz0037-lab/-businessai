/**
 * Assistant Phase 2: read tools of inventory, POS, accounting, payroll, team and subscription.
 * Per module: who gets the tool (permissions and plan), strict schemas without company / user fields,
 * the figures are the ones the database functions returned (no invented numbers) and nothing writes.
 */
import { describe, expect, it } from 'vitest'
import { findTool, toolsFor, PERMISSION_KEYS, type Access, type ToolContext } from '@/lib/assistant/tools'
import { FactStore } from '@/lib/intelligence/facts'
import { classify } from '@/lib/intelligence/router'
import { screenFromPath } from '@/lib/assistant/prompt'
import { readFileSync } from 'node:fs'
import { inventoryValuation } from '@/lib/inventory/valuation'

const allPerms = Object.fromEntries(PERMISSION_KEYS.map((k) => [k, true])) as Access['perms']
const noPerms = Object.fromEntries(PERMISSION_KEYS.map((k) => [k, false])) as Access['perms']
const OWNER: Access = { perms: allPerms, workforce: { manages: true, supervisedDepartments: [] }, features: { employees: true, timeClock: true, payroll: true } }
const NOBODY: Access = { perms: noPerms, workforce: { manages: false, supervisedDepartments: [] }, features: { employees: false, timeClock: false, payroll: false } }
const only = (...keys: string[]): Access => ({ ...NOBODY, perms: { ...noPerms, ...Object.fromEntries(keys.map((k) => [k, true])) } })

const PHASE2 = ['get_inventory_status', 'list_stock_levels', 'get_pos_sales_report', 'list_pos_shifts', 'get_balance_sheet', 'get_trial_balance',
  'list_payroll_runs', 'get_payroll_run', 'list_team_members', 'get_subscription_status'] as const
const WRITE_METHODS = ['insert', 'update', 'upsert', 'delete']

type Res = { data: unknown; error: { message: string; code?: string } | null; count?: number }
type Op = [string, ...unknown[]]
/** Chainable stand-in for the Supabase client. A table / RPC result may depend on the filters applied (ops). */
function fake(tables: Record<string, Res | ((ops: Op[]) => Res)>, rpcs: Record<string, Res | ((args: unknown) => Res)> = {}) {
  const calls: { kind: 'from' | 'rpc'; name: string; args?: unknown; ops: Op[] }[] = []
  const chain = (call: (typeof calls)[number], resolve: () => Res): unknown => new Proxy({}, {
    get(_, prop: string) {
      if (prop === 'then') return (ok: (v: Res) => unknown, ko?: (e: unknown) => unknown) => Promise.resolve().then(resolve).then(ok, ko)
      if (prop === 'maybeSingle') return () => Promise.resolve().then(resolve).then((r) => ({ ...r, data: Array.isArray(r.data) ? r.data[0] ?? null : r.data }))
      return (...a: unknown[]) => { call.ops.push([prop, ...a]); return chain(call, resolve) }
    },
  })
  return {
    calls,
    client: {
      from: (t: string) => {
        const call = { kind: 'from' as const, name: t, ops: [] as Op[] }; calls.push(call)
        return chain(call, () => { const r = tables[t] ?? { data: [], error: null, count: 0 }; return typeof r === 'function' ? r(call.ops) : r })
      },
      rpc: (n: string, args: unknown) => {
        const call = { kind: 'rpc' as const, name: n, args, ops: [] as Op[] }; calls.push(call)
        return chain(call, () => { const r = rpcs[n] ?? { data: [], error: null }; return typeof r === 'function' ? r(args) : r })
      },
    },
  }
}
const COMPANY = '00000000-0000-4000-8000-0000000000aa'
const ctx = (access: Access, supabase: unknown, locale: 'es' | 'en' = 'es'): ToolContext => ({ supabase: supabase as ToolContext['supabase'], companyId: COMPANY, userId: 'u1',
  locale, today: '2026-11-15', turnId: '00000000-0000-4000-8000-0000000000cc', access, currency: 'USD', facts: new FactStore() })
type Out = { data: Record<string, unknown>; kinds: Record<string, string>; meta: Record<string, unknown> }
const run = (name: string, c: ToolContext, input: unknown = {}) => (findTool(name)!.run as unknown as (c: ToolContext, i: unknown) => Promise<Out>)(c, input)
/** every query / RPC of the run was scoped to the session company, and nothing wrote */
const scopedAndReadOnly = (calls: ReturnType<typeof fake>['calls']) => {
  for (const c of calls) {
    expect(c.ops.some(([m]) => WRITE_METHODS.includes(m)), `${c.name} must not write`).toBe(false)
    if (c.kind === 'rpc') expect((c.args as { target?: string }).target).toBe(COMPANY)
    else expect(c.ops).toContainEqual(['eq', 'company_id', COMPANY])
  }
}
const B1 = '11111111-1111-4111-8111-111111111111', B2 = '22222222-2222-4222-8222-222222222222'
const I1 = '33333333-3333-4333-8333-333333333333', I2 = '44444444-4444-4444-8444-444444444444'
const NOV = '00000000-0000-0000-0000-000000000000'

describe('Phase 2: who gets which read tool', () => {
  it('owner gets all ten; nobody without permissions gets any', () => {
    const owner = toolsFor(OWNER).map((t) => t.name), none = toolsFor(NOBODY).map((t) => t.name)
    for (const n of PHASE2) { expect(owner).toContain(n); expect(none).not.toContain(n) }
  })
  it.each([
    ['inventory.view', ['get_inventory_status', 'list_stock_levels']],
    ['pos.view', ['get_pos_sales_report', 'list_pos_shifts']],
    ['accounting.view', ['get_balance_sheet', 'get_trial_balance']],
    ['members.view', ['list_team_members']],
    ['billing.view', ['get_subscription_status']],
  ])('%s alone offers exactly its module', (perm, expected) => {
    expect(toolsFor(only(perm)).map((t) => t.name).filter((n) => (PHASE2 as readonly string[]).includes(n)).sort()).toEqual([...expected].sort())
  })
  it('payroll needs payroll.view AND the payroll plan feature', () => {
    const names = (a: Access) => toolsFor(a).map((t) => t.name)
    expect(names(only('payroll.view'))).not.toContain('list_payroll_runs')
    expect(names({ ...only('payroll.view'), features: { ...NOBODY.features, payroll: true } })).toEqual(expect.arrayContaining(['list_payroll_runs', 'get_payroll_run']))
    expect(names({ ...OWNER, features: { ...OWNER.features, payroll: false } })).not.toContain('get_payroll_run')
    expect(names({ ...OWNER, perms: { ...allPerms, 'payroll.view': false } })).not.toContain('list_payroll_runs')
  })
  it('schemas are strict: no company, user or branch-by-name parameters; ids are uuids', () => {
    for (const n of PHASE2) {
      const s = findTool(n)!.schema
      for (const k of ['company_id', 'companyId', 'user_id', 'userId', 'company', 'user', 'target'])
        expect(s.safeParse({ [k]: COMPANY }).success, `${n} accepts ${k}`).toBe(false)
    }
    expect(findTool('get_inventory_status')!.schema.safeParse({ branch_id: 'Ponce' }).success).toBe(false)
    expect(findTool('get_payroll_run')!.schema.safeParse({ run_id: 'NOM-1' }).success).toBe(false)
    expect(findTool('get_pos_sales_report')!.schema.safeParse({ from: '2026-11-01', to: '2026-11-15' }).success).toBe(true)
    expect(findTool('get_pos_sales_report')!.schema.safeParse({ from: '1/11/2026', to: '2026-11-15' }).success).toBe(false)
    expect(findTool('list_payroll_runs')!.schema.safeParse({ status: 'deleted' }).success).toBe(false)
  })
  it('the router and screen context reach the new modules', () => {
    expect(classify('¿cómo está el inventario?', null).tier).not.toBe('P0')
    expect(classify('ventas del punto de venta de noviembre', null).tier).toBe('P2')
    expect(classify('balanza de comprobación al cierre', null).tier).toBe('P2')
    expect(classify('¿quiénes están en mi equipo?', null).tier).not.toBe('P0')
    expect(screenFromPath('/inventory/replenishment')?.area).toBe('inventory')
    expect(screenFromPath('/pos/reports')?.area).toBe('pos')
  })
})

describe('official inventory value (owner decision): positive stock × average cost; negatives apart', () => {
  it('positive positions only; negative positions reported separately', () => {
    const v = inventoryValuation([{ on_hand: '10', avg_cost_cents: '250' }, { on_hand: '-4', avg_cost_cents: '1000' }, { on_hand: '0', avg_cost_cents: '999' }])
    expect(v).toEqual({ valueCents: 2500n, negativePositions: 1, negativeUnits: -4, negativeValueCents: -4000n })
  })
  it('exact with 3-decimal quantities and 4-decimal costs, rounded once (half away from zero)', () => {
    // 2.5 × 33.3333 + 1.125 × 0.0004 = 83.33325 + 0.00045 = 83.3337 cents → 83
    expect(inventoryValuation([{ on_hand: 2.5, avg_cost_cents: 33.3333 }, { on_hand: '1.125', avg_cost_cents: '0.0004' }]).valueCents).toBe(83n)
    // 1000 positions of 0.001 × 0.5 cents: 0.5 cents in total → 1 (a float sum per row would drift)
    expect(inventoryValuation(Array.from({ length: 1000 }, () => ({ on_hand: '0.001', avg_cost_cents: '0.5' }))).valueCents).toBe(1n)
    expect(inventoryValuation([{ on_hand: '-0.5', avg_cost_cents: '3' }]).negativeValueCents).toBe(-2n)
  })
  it('hidden cost (no inventory approval): no value, but the negative anomaly still counts', () => {
    expect(inventoryValuation([{ on_hand: '5', avg_cost_cents: null }, { on_hand: '-1', avg_cost_cents: null }]))
      .toEqual({ valueCents: null, negativePositions: 1, negativeUnits: -1, negativeValueCents: null })
    expect(inventoryValuation([]).valueCents).toBe(0n)
  })
  it('/inventory, /inventory/reports and the assistant use this one definition (no other value formula)', () => {
    for (const f of ['src/app/(app)/inventory/page.tsx', 'src/app/(app)/inventory/reports/page.tsx', 'src/lib/assistant/modules/inventory.ts']) {
      const src = readFileSync(f, 'utf8')
      expect(src, f).toMatch(/inventoryValuation\(levels|inventoryValuation\(rows/)
      expect(src, f).not.toMatch(/on_hand\)\)?\s*\*\s*Number\(\w+\.avg_cost_cents/)
    }
  })
})

describe('inventory', () => {
  const lv = [
    { branch_id: B1, item_id: I1, variant_key: NOV, on_hand: '10', reserved: '2', committed: '0', available: '8', in_transit: '0', on_order: '5', avg_cost_cents: '150.5', last_movement_at: '2026-11-10T10:00:00Z' },
    { branch_id: B1, item_id: I2, variant_key: NOV, on_hand: '-3', reserved: '0', committed: '0', available: '-3', in_transit: '0', on_order: '0', avg_cost_cents: '1000', last_movement_at: null },
    { branch_id: B2, item_id: I1, variant_key: NOV, on_hand: '0', reserved: '0', committed: '0', available: '0', in_transit: '2.5', on_order: '0', avg_cost_cents: '150.5', last_movement_at: null },
  ]
  const rp = [
    { branch_id: B1, item_id: I2, variant_key: NOV, on_hand: -3, reserved: 0, committed: 0, available: -3, in_transit: 0, on_order: 0, min_qty: 5, max_qty: 20, reorder_point: null, reorder_qty: null,
      preferred_vendor_id: null, lead_time_days: null, sold_90d: null, sale_days: null, first_sale: null, unit_cost_cents: null },
    { branch_id: B1, item_id: I1, variant_key: NOV, on_hand: 10, reserved: 2, committed: 0, available: 8, in_transit: 0, on_order: 5, min_qty: 2, max_qty: null, reorder_point: null, reorder_qty: null,
      preferred_vendor_id: null, lead_time_days: null, sold_90d: null, sale_days: null, first_sale: null, unit_cost_cents: null },
  ]
  const db = (levels: Record<string, unknown>[] = lv) => fake({
    branches: { data: [{ id: B1, name: 'San Juan' }, { id: B2, name: 'Ponce' }], error: null },
    catalog_items: { data: [{ id: I1, code: 'CEM-1', name: 'Cemento', unit: 'saco' }, { id: I2, code: 'VAR-3', name: 'Varilla', unit: 'u' }], error: null },
  }, { inventory_levels: { data: levels, error: null }, inventory_replenishment_data: { data: rp, error: null } })

  it('status: counts over every position, replenishment by the screen rule, value = Σ max(0, on hand) × avg cost', async () => {
    const f = db()
    const r = await run('get_inventory_status', ctx(OWNER, f.client))
    expect(r.data).toMatchObject({ positions: 3, out_of_stock: 2, negative_stock: 1, with_reservations: 1, in_transit_positions: 1, on_order_positions: 1,
      need_replenishment: 1, shown: 1, stock_value_visible: true })
    // 10 × 150.5 cents = 1505 cents; the negative position does not subtract
    expect(r.data.stock_value).toBe('15.05')
    // negative stock: apart, as an anomaly (−3 units, −30.00 at cost), never subtracted from the value
    expect(r.data).toMatchObject({ negative_stock: 1, negative_units: '-3', negative_at_cost: '-30.00' })
    // the assistant's value IS the official valuation of the screens
    expect(r.data.stock_value).toBe((Number(inventoryValuation(lv).valueCents) / 100).toFixed(2))
    expect(r.data.replenish).toEqual([expect.objectContaining({ product: 'Varilla', code: 'VAR-3', branch: 'San Juan', available: '-3', suggested_qty: '23', reasons: expect.stringContaining('below_minimum') })])
    expect(r.kinds).toMatchObject({ stock_value: 'money', available: 'quantity', suggested_qty: 'quantity', positions: 'count' })
    scopedAndReadOnly(f.calls)
  })
  it('status without the approval permission: no value (cost hidden by the database)', async () => {
    const r = await run('get_inventory_status', ctx(only('inventory.view'), db(lv.map((x) => ({ ...x, avg_cost_cents: null }))).client))
    expect(r.data.stock_value).toBeNull(); expect(r.data.stock_value_visible).toBe(false)
    expect(String(r.meta.note)).toMatch(/approval/)
  })
  it('a truncated level read is never presented as complete', async () => {
    const page = Array.from({ length: 1000 }, (_, i) => ({ ...lv[0], item_id: `i${i}` }))
    await expect(run('get_inventory_status', ctx(OWNER, fake({}, { inventory_levels: { data: page, error: null }, inventory_replenishment_data: { data: [], error: null } }).client)))
      .rejects.toThrow(/TRUNCATED/)
  })
  it('stock levels: quantities with decimals, filter only_low, names from the catalog', async () => {
    const f = db()
    const r = await run('list_stock_levels', ctx(OWNER, f.client), { only_low: true })
    expect(r.data).toMatchObject({ total_matching: 2, shown: 2 })
    const stock = r.data.stock as Record<string, unknown>[]
    expect(stock[0]).toMatchObject({ product: 'Varilla', on_hand: '-3', available: '-3' })
    expect(stock[1]).toMatchObject({ product: 'Cemento', branch: 'Ponce', in_transit: '2.5' })
    scopedAndReadOnly(f.calls)
  })
  it('stock search with up to 100 matching products: complete', async () => {
    const f = fake({ catalog_items: { data: [{ id: I1 }], error: null, count: 1 } }, { inventory_levels: { data: lv, error: null } })
    const r = await run('list_stock_levels', ctx(OWNER, f.client), { query: 'cemento' })
    expect(r.data).toMatchObject({ total_matching: 2, products_matching: 1, products_considered: 1, search_partial: false })
    expect(r.meta.complete).toBe(true); expect(r.meta.note).toBeUndefined()
    // the search is ordered (stable) and capped at 100 products
    const search = f.calls.find((c) => c.name === 'catalog_items' && c.ops.some(([m]) => m === 'or'))!
    expect(search.ops).toEqual(expect.arrayContaining([['order', 'code'], ['order', 'id'], ['limit', 100]]))
    scopedAndReadOnly(f.calls)
  })
  it('stock search matching MORE than 100 products: marked partial, never complete', async () => {
    const hits = Array.from({ length: 100 }, (_, i) => ({ id: i === 0 ? I1 : `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` }))
    const r = await run('list_stock_levels', ctx(OWNER, fake({ catalog_items: { data: hits, error: null, count: 137 } }, { inventory_levels: { data: lv, error: null } }).client), { query: 'a' })
    expect(r.data).toMatchObject({ products_matching: 137, products_considered: 100, search_partial: true })
    expect(r.meta.complete).toBe(false)
    expect(String(r.meta.note)).toMatch(/137 products; only the first 100 .* partial/)
    expect(r.kinds).toMatchObject({ products_matching: 'count', products_considered: 'count' })
  })
  it('without a search nothing is marked partial', async () => {
    const r = await run('list_stock_levels', ctx(OWNER, db().client), {})
    expect(r.data).toMatchObject({ products_matching: null, products_considered: null, search_partial: false })
    expect(r.meta.complete).toBe(true)
  })
})

describe('point of sale', () => {
  const report = {
    totals: { sales: 4, gross_cents: '12000', discount_cents: '500', tax_cents: '1150', total_cents: '12650', refunds: 1, refunded_cents: '2000', net_cents: '10650', voided: 1, voided_cents: '300' },
    by_branch: [{ branch_id: B1, sales: 3, total_cents: '9650' }, { branch_id: B2, sales: 1, total_cents: '3000' }],
    top_products: [{ name: 'Cemento', qty: '3.5', net_cents: '7000' }],
    payment_methods: [{ method: 'cash', count: 3, amount_cents: '9650', refunded_cents: '2000' }, { method: 'card', count: 1, amount_cents: '3000', refunded_cents: null }],
    cash_differences: [{ number: 'T-0002', difference_cents: '-150', status: 'pending_review' }],
    sync: { needs_review: 1, failed: 0 },
  }
  it('sales report: the figures of pos_report, net = total − refunds as returned', async () => {
    const f = fake({ branches: { data: [{ id: B1, name: 'San Juan' }, { id: B2, name: 'Ponce' }], error: null } }, { pos_report: { data: report, error: null } })
    const r = await run('get_pos_sales_report', ctx(only('pos.view'), f.client), { from: '2026-11-01', to: '2026-11-15' })
    expect(r.data).toMatchObject({ sales: 4, gross: '120.00', discounts: '5.00', tax: '11.50', total: '126.50', refunds: 1, refunded: '20.00', net: '106.50', voided_sales: 1, voided_amount: '3.00',
      shifts_with_cash_difference: 1, sync_needs_review: 1, sync_failed: 0 })
    expect(r.data.by_branch).toEqual([{ branch: 'San Juan', branch_sales: 3, branch_total: '96.50' }, { branch: 'Ponce', branch_sales: 1, branch_total: '30.00' }])
    expect(r.data.by_method).toEqual(expect.arrayContaining([{ method: 'card', payments: 1, amount: '30.00', method_refunded: '0.00' }]))
    expect(r.data.top_products).toEqual([{ product: 'Cemento', units: '3.5', product_net: '70.00' }])
    expect(r.data.cash_differences).toEqual([{ shift: 'T-0002', difference: '-1.50', shift_status: 'pending_review' }])
    expect(f.calls.find((c) => c.name === 'pos_report')!.args).toEqual({ target: COMPANY, p_from: '2026-11-01', p_to: '2026-11-15', branch: null })
    scopedAndReadOnly(f.calls)
  })
  it('sales report: invalid or too long ranges are refused before reading', async () => {
    const f = fake({})
    await expect(run('get_pos_sales_report', ctx(OWNER, f.client), { from: '2026-11-15', to: '2026-11-01' })).rejects.toThrow('invalid_range')
    await expect(run('get_pos_sales_report', ctx(OWNER, f.client), { from: '2025-01-01', to: '2026-11-15' })).rejects.toThrow('invalid_range')
    expect(f.calls).toHaveLength(0)
  })
  it('shifts: cash expected / counted / difference; open shifts have no difference yet', async () => {
    const f = fake({
      pos_shifts: { data: [
        { id: 's1', number: 'T-0003', register_id: 'r1', branch_id: B1, status: 'open', opened_at: '2026-11-15T12:00:00Z', closed_at: null, opening_float_cents: '5000', expected_cash_cents: null, counted_cash_cents: null, difference_cents: null },
        { id: 's2', number: 'T-0002', register_id: 'r1', branch_id: B1, status: 'pending_review', opened_at: '2026-11-14T12:00:00Z', closed_at: '2026-11-14T22:00:00Z', opening_float_cents: '5000', expected_cash_cents: '15000', counted_cash_cents: '14850', difference_cents: '-150' },
      ], error: null, count: 2 },
      pos_registers: { data: [{ id: 'r1', name: 'Caja 1' }], error: null },
      branches: { data: [{ id: B1, name: 'San Juan' }], error: null },
    })
    const r = await run('list_pos_shifts', ctx(only('pos.view'), f.client))
    expect(r.data).toMatchObject({ total_matching: 2, shown: 2 })
    expect(r.data.shifts).toEqual([
      expect.objectContaining({ shift: 'T-0003', register: 'Caja 1', branch: 'San Juan', status: 'open', closed: null, opening_float: '50.00', expected_cash: null, difference: null }),
      expect.objectContaining({ shift: 'T-0002', expected_cash: '150.00', counted_cash: '148.50', difference: '-1.50' }),
    ])
    expect(r.meta.complete).toBe(true)
    scopedAndReadOnly(f.calls)
  })
})

describe('accounting', () => {
  const bs = [
    { section: 'cash', account_id: 'a1', code: '1010', name: 'Caja', name_en: 'Cash', amount_cents: '500000' },
    { section: 'current_asset', account_id: 'a2', code: '1200', name: 'Cuentas por cobrar', name_en: null, amount_cents: '250000' },
    { section: 'current_liability', account_id: 'a3', code: '2010', name: 'Cuentas por pagar', name_en: null, amount_cents: '150000' },
    { section: 'equity', account_id: 'a4', code: '3010', name: 'Capital', name_en: null, amount_cents: '400000' },
    { section: 'current_result', account_id: null, code: null, name: null, name_en: null, amount_cents: '200000' },
  ]
  it('balance sheet: the totals of balanceTotals over fs_balance_sheet; balanced', async () => {
    const f = fake({}, { fs_balance_sheet: { data: bs, error: null } })
    const r = await run('get_balance_sheet', ctx(only('accounting.view'), f.client), { as_of: '2026-10-31' })
    expect(r.data).toMatchObject({ as_of: '2026-10-31', cash: '5000.00', current_assets: '7500.00', total_assets: '7500.00', total_liabilities: '1500.00', total_equity: '6000.00',
      total_liabilities_and_equity: '7500.00', difference: '0.00', balanced: true, ledger_empty: false })
    expect(f.calls[0].args).toEqual({ target: COMPANY, as_of: '2026-10-31' })
  })
  it('balance sheet: an unbalanced ledger is reported, not hidden', async () => {
    const r = await run('get_balance_sheet', ctx(OWNER, fake({}, { fs_balance_sheet: { data: bs.slice(0, 4), error: null } }).client))
    expect(r.data).toMatchObject({ balanced: false, difference: '2000.00', as_of: '2026-11-15' })
  })
  it('trial balance: debit / credit side per account, largest balances, periods', async () => {
    const tb = [
      { account_id: 'a1', code: '1010', name: 'Caja', name_en: 'Cash', type: 'asset', debit_cents: '700000', credit_cents: '200000', balance_cents: '500000' },
      { account_id: 'a3', code: '2010', name: 'Cuentas por pagar', name_en: 'Payables', type: 'liability', debit_cents: '0', credit_cents: '150000', balance_cents: '-150000' },
      { account_id: 'a4', code: '3010', name: 'Capital', name_en: 'Capital', type: 'equity', debit_cents: '0', credit_cents: '350000', balance_cents: '-350000' },
      { account_id: 'a5', code: '4010', name: 'Ventas', name_en: 'Sales', type: 'income', debit_cents: '10000', credit_cents: '10000', balance_cents: '0' },
    ]
    const f = fake({ accounting_periods: { data: [{ period_month: '2026-10-01', status: 'closed' }, { period_month: '2026-09-01', status: 'closed' }, { period_month: '2026-11-01', status: 'open' }], error: null } },
      { ledger_trial_balance: { data: tb, error: null } })
    const r = await run('get_trial_balance', ctx(only('accounting.view'), f.client, 'en'), { limit: 2 })
    expect(r.data).toMatchObject({ accounts: 4, total_debit_balances: '5000.00', total_credit_balances: '5000.00', balanced: true, last_closed_month: '2026-10', closed_months: 2, reopened_or_open_months: 1 })
    expect(r.data.largest_balances).toEqual([{ code: '1010', account: 'Cash', type: 'asset', balance: '5000.00' }, { code: '3010', account: 'Capital', type: 'equity', balance: '-3500.00' }])
    scopedAndReadOnly(f.calls)
  })
})

describe('payroll', () => {
  const PAYROLL: Access = { ...only('payroll.view'), features: { ...NOBODY.features, payroll: true } }
  const RUN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const runRow = (o: Record<string, unknown> = {}) => ({ id: RUN, run_type: 'regular', pay_frequency: 'biweekly', period_start: '2026-11-01', period_end: '2026-11-15', pay_date: '2026-11-20', status: 'draft',
    gross_cents: '300000', deductions_cents: '20000', taxes_cents: '30000', net_cents: '250000', employees: 2, blocking_issues: 1, prepared_at: '2026-11-15T10:00:00Z', prepared_version: 3, version: 3, ...o })
  it('runs: the stored totals per run and the totals of every PAID run of the year', async () => {
    const f = fake({ payroll_runs: (ops) => ops.some(([m, k, v]) => m === 'eq' && k === 'status' && v === 'paid')
      ? { data: [{ gross_cents: '300000', net_cents: '250000', taxes_cents: '30000', deductions_cents: '20000' }, { gross_cents: '310001', net_cents: '255001', taxes_cents: '35000', deductions_cents: '20000' }], error: null }
      : { data: [runRow(), runRow({ id: 'b', status: 'paid', prepared_version: 2, version: 4 })], error: null, count: 2 } })
    const r = await run('list_payroll_runs', ctx(PAYROLL, f.client))
    expect(r.data).toMatchObject({ year: 2026, total_matching: 2, shown: 2, paid_runs: 2, paid_gross: '6100.01', paid_net: '5050.01', paid_taxes: '650.00', paid_deductions: '400.00' })
    const runs = r.data.runs as Record<string, unknown>[]
    expect(runs[0]).toMatchObject({ gross: '3000.00', net: '2500.00', employees: 2, blocking_issues: 1, totals_current: true, link: `/payroll/runs/${RUN}` })
    expect(runs[1].totals_current).toBe(false)
    const yearFilter = f.calls.filter((c) => c.name === 'payroll_runs').every((c) => c.ops.some(([m, k, v]) => m === 'gte' && k === 'pay_date' && v === '2026-01-01'))
    expect(yearFilter).toBe(true)
    scopedAndReadOnly(f.calls)
  })
  it('one run: lines with hours from minutes and the per-line amounts', async () => {
    const f = fake({ payroll_runs: { data: [runRow()], error: null }, payroll_lines: { data: [
      { employee_name: 'Ana', employee_number: 'E1', regular_minutes: 4800, overtime_minutes: 90, leave_paid_minutes: 0, gross_cents: '160000', deductions_cents: '10000', taxes_cents: '15000', net_cents: '135000', issues: [], blocking: false },
      { employee_name: 'Luis', employee_number: null, regular_minutes: 4500, overtime_minutes: 0, leave_paid_minutes: 480, gross_cents: '140000', deductions_cents: '10000', taxes_cents: '15000', net_cents: '115000', issues: ['missing_rate'], blocking: true },
    ], error: null, count: 2 } })
    const r = await run('get_payroll_run', ctx(PAYROLL, f.client), { run_id: RUN })
    expect(r.data).toMatchObject({ status: 'draft', net: '2500.00', lines_total: 2, shown: 2 })
    expect(r.data.lines).toEqual([
      expect.objectContaining({ employee: 'Ana', regular_hours: '80.0', overtime_hours: '1.5', line_net: '1350.00', issues: null, blocking: false }),
      expect.objectContaining({ employee: 'Luis', paid_leave_hours: '8.0', issues: 'missing_rate', blocking: true }),
    ])
    expect(r.kinds).toMatchObject({ regular_hours: 'hours', line_net: 'money' })
    scopedAndReadOnly(f.calls)
  })
  it('one run of another company (or none) is not found', async () => {
    await expect(run('get_payroll_run', ctx(PAYROLL, fake({ payroll_runs: { data: [], error: null } }).client), { run_id: RUN })).rejects.toThrow('not_found')
  })
})

describe('team', () => {
  const members = [
    { user_id: 'u1', email: 'owner@example.test', role: 'owner', status: 'active', joined_at: '2026-01-01T00:00:00Z' },
    { user_id: 'u2', email: 'admin@example.test', role: 'admin', status: 'active', joined_at: '2026-02-01T00:00:00Z' },
    { user_id: 'u3', email: 'm@example.test', role: 'member', status: 'suspended', joined_at: '2026-03-01T00:00:00Z' },
  ]
  it('members by role and status; invitations for users who may invite', async () => {
    const f = fake({ invitations: { data: [{ email: 'new@example.test', role: 'member', expires_at: '2026-11-20T00:00:00Z' }], error: null } }, { company_members: { data: members, error: null } })
    const r = await run('list_team_members', ctx(only('members.view', 'members.invite'), f.client))
    expect(r.data).toMatchObject({ members: 3, owners: 1, admins: 1, regular_members: 1, active: 2, not_active: 1, pending_invitations: 1 })
    expect((r.data.people as Record<string, unknown>[])[0]).toMatchObject({ role: 'owner', is_you: true, joined: '2026-01-01' })
    scopedAndReadOnly(f.calls)
  })
  it('without members.invite the invitations are not read at all', async () => {
    const f = fake({}, { company_members: { data: members, error: null } })
    const r = await run('list_team_members', ctx(only('members.view'), f.client))
    expect(r.data.pending_invitations).toBeNull(); expect(r.data.invitations).toBeNull()
    expect(f.calls.map((c) => c.name)).toEqual(['company_members'])
    expect(String(r.meta.note)).toMatch(/invite/)
  })
  it('up to 50 pending invitations: the exact count, complete', async () => {
    const inv = Array.from({ length: 50 }, (_, i) => ({ email: `i${i}@example.test`, role: 'member', expires_at: '2026-11-20T00:00:00Z' }))
    const f = fake({ invitations: { data: inv, error: null, count: 50 } }, { company_members: { data: members, error: null } })
    const r = await run('list_team_members', ctx(only('members.view', 'members.invite'), f.client))
    expect(r.data).toMatchObject({ pending_invitations: 50, invitations_shown: 50, invitations_partial: false })
    expect(r.meta.complete).toBe(true)
    expect(f.calls.find((c) => c.name === 'invitations')!.ops).toEqual(expect.arrayContaining([['limit', 50]]))
  })
  it('MORE than 50 pending invitations: the exact total, the newest 50 listed, marked partial', async () => {
    const inv = Array.from({ length: 50 }, (_, i) => ({ email: `i${i}@example.test`, role: 'member', expires_at: '2026-11-20T00:00:00Z' }))
    const r = await run('list_team_members', ctx(only('members.view', 'members.invite'), fake({ invitations: { data: inv, error: null, count: 73 } }, { company_members: { data: members, error: null } }).client))
    expect(r.data).toMatchObject({ pending_invitations: 73, invitations_shown: 50, invitations_partial: true })
    expect((r.data.invitations as unknown[]).length).toBe(50)
    expect(r.meta.complete).toBe(false)
    expect(String(r.meta.note)).toMatch(/73 invitations are pending; only the newest 50 are listed/)
    expect(r.kinds).toMatchObject({ pending_invitations: 'count', invitations_shown: 'count' })
  })
  it('more than 50 people: the counts stay exact, the list is marked partial', async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ user_id: `u${i}`, email: `p${i}@example.test`, role: i === 0 ? 'owner' : 'member', status: 'active', joined_at: '2026-01-01T00:00:00Z' }))
    const r = await run('list_team_members', ctx(only('members.view'), fake({}, { company_members: { data: many, error: null } }).client))
    expect(r.data).toMatchObject({ members: 60, regular_members: 59, people_shown: 50 })
    expect((r.data.people as unknown[]).length).toBe(50)
    expect(r.meta.complete).toBe(false)
    expect(String(r.meta.note)).toMatch(/60 people; only the first 50/)
  })
})

describe('subscription', () => {
  const state = { state: 'trialing', plan: 'pro', plan_name: 'Pro', can_write: true, trial_eligible: false, trial_days: 14, trial_ends_at: '2026-11-30T00:00:00Z',
    current_period_start: '2026-11-16T00:00:00Z', current_period_end: '2026-11-30T00:00:00Z', cancel_at_period_end: false, cancel_at: null, last_payment_failed_at: null,
    max_clients: 500, max_documents_per_month: 1000, max_members: 5, clients_used: 12, documents_this_month: 40 }
  const usage = [{ metric: 'clients', used: 12, max_allowed: 500, percent: 2.4, level: 'ok', resets_at: null }, { metric: 'members', used: 5, max_allowed: 5, percent: 100, level: 'blocked', resets_at: null }]
  const feature = (args: unknown) => {
    const f = (args as { feature: string }).feature
    return { data: f === 'payroll' ? [{ available: false, max_allowed: null, used: 0 }] : [{ available: true, max_allowed: f === 'branches' ? 3 : null, used: f === 'branches' ? 2 : 7 }], error: null }
  }
  it('plan, state, usage and features from company_billing_state / company_usage / company_feature', async () => {
    const f = fake({}, { company_billing_state: { data: [state], error: null }, company_usage: { data: usage, error: null }, company_feature: feature })
    const r = await run('get_subscription_status', ctx(only('billing.view'), f.client))
    expect(r.data).toMatchObject({ status: 'trialing', plan: 'Pro', can_create_records: true, trial_ends: '2026-11-30', period_end: '2026-11-30', cancels_at_period_end: false, last_payment_failed: null, link: '/billing' })
    expect(r.data.usage).toEqual([{ metric: 'clients', used: 12, allowed: 500, percent: '2.4', level: 'ok' }, { metric: 'members', used: 5, allowed: 5, percent: '100.0', level: 'blocked' }])
    expect(r.data.features).toEqual([
      { feature: 'branches', available: true, feature_used: 2, feature_allowed: 3 }, { feature: 'employees', available: true, feature_used: 7, feature_allowed: null },
      { feature: 'time_clock', available: true, feature_used: 7, feature_allowed: null }, { feature: 'payroll', available: false, feature_used: 0, feature_allowed: null }])
    scopedAndReadOnly(f.calls)
  })
  it('no billing answer: data unavailable, never an invented plan', async () => {
    await expect(run('get_subscription_status', ctx(OWNER, fake({}, { company_billing_state: { data: [], error: null } }).client))).rejects.toThrow('data_unavailable')
  })
})

describe('database errors surface as errors, never as zeros', () => {
  const err = { data: null, error: { message: 'permission denied for function' } }
  it.each([
    ['get_inventory_status', {}, fake({}, { inventory_levels: err, inventory_replenishment_data: { data: [], error: null } })],
    ['get_pos_sales_report', { from: '2026-11-01', to: '2026-11-02' }, fake({}, { pos_report: err })],
    ['get_trial_balance', {}, fake({}, { ledger_trial_balance: err })],
    ['get_balance_sheet', {}, fake({}, { fs_balance_sheet: err })],
    ['list_payroll_runs', {}, fake({ payroll_runs: err })],
    ['list_team_members', {}, fake({}, { company_members: err })],
  ])('%s', async (name, input, f) => {
    await expect(run(name, ctx(OWNER, f.client), input)).rejects.toThrow()
  })
})
